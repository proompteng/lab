"""Build the equity-only transport and run ALPHA-34 on a scoped Colab GPU."""

import argparse
import asyncio
import base64
import hashlib
import io
import json
import zipfile
from pathlib import Path

import numpy as np

from bayn_research.data.alpha34_equities import DEV_END, SECTOR_MANIFEST_SHA256, STOCKS, SYMBOLS, load_panel
from bayn_research.playground.colab_runner import (
    ALLOCATION_REJECTIONS,
    MAX_CHUNK_BYTES,
    ColabFailure,
    Execute,
    Payload,
    run_workload_on_bridge,
)
from bayn_research.playground.dev_pack import ROOT, open_pack, sha256_file

SOURCE_FILES = (
    "data/alpha34_equities.py",
    "experiments/alpha34_bab_semibeta.py",
    "kernels/bab_semibeta_ops.py",
    "validation/cpcv.py",
    "validation/portfolio.py",
)
DOWNLOAD_BYTES = 12 * 1024
OUTPUT_LIMIT = 512 * 1024
CHECKPOINT = "checkpoint.npz"
REPORT = "colab.json"


def _write_json(path: Path, value: dict) -> None:
    with path.open("x", encoding="utf-8") as stream:
        stream.write(json.dumps(value, sort_keys=True, indent=2, allow_nan=False) + "\n")


def prepare(pack_path: Path, output: Path) -> dict:
    pack = open_pack(pack_path, pack_path.name)
    if pack.manifest["kind"] != "archive" or pack.manifest["max_date"] != DEV_END:
        raise ValueError("ALPHA-34 requires the verified registered dev archive")
    with np.load(pack.path / "daily.npz", allow_pickle=False) as data:
        symbols = data["equity_symbols"].tolist()
        if tuple(np.asarray(symbols)[data["stock_mask"]]) != STOCKS:
            raise ValueError("ALPHA-34 requires the full registered 138-stock roster")
        ix = [symbols.index(symbol) for symbol in SYMBOLS]
        dates, baseline = data["equity_dates"], data["baseline"]
        marks = np.ascontiguousarray(data["equity_bars"][:, ix][..., (0, 3)])
    with output.open("xb") as stream:
        np.savez_compressed(stream, dates=dates, symbols=np.asarray(SYMBOLS), marks=marks, baseline=baseline)
    load_panel(output)
    return {
        "pack_sha256": pack.sha256,
        "panel_sha256": sha256_file(output),
        "sector_manifest_sha256": SECTOR_MANIFEST_SHA256,
        "sessions": len(dates),
        "unquoted_sessions": {
            symbol: int(missing)
            for symbol, missing in zip(SYMBOLS, np.isnan(marks[..., 0]).sum(0), strict=True)
            if missing
        },
    }


def _payload(panel: Path) -> Payload:
    raw = panel.read_bytes()
    load_panel(io.BytesIO(raw))
    buffer = io.BytesIO()
    with zipfile.ZipFile(buffer, "w") as bundle:
        bundle.writestr(zipfile.ZipInfo("bayn_research/__init__.py"), b"")
        bundle.writestr(zipfile.ZipInfo("equity.npz"), raw)
        for path in SOURCE_FILES:
            name = f"bayn_research/{path}"
            bundle.writestr(zipfile.ZipInfo(name), (ROOT / "src" / name).read_bytes(), zipfile.ZIP_DEFLATED)
    packed = buffer.getvalue()
    return Payload(packed, hashlib.sha256(packed).hexdigest(), DEV_END, 1, chunk_bytes=MAX_CHUNK_BYTES)


async def _upload(execute: Execute, payload: Payload) -> tuple[tuple[str, ...], int, str | None]:
    calls = 0
    try:
        for code in payload.chunks(chunk_bytes=MAX_CHUNK_BYTES):
            calls += 1
            await execute(code)
    except ColabFailure as error:
        if error.code not in {"colab_tool_error", "UNAVAILABLE"} or len(payload.packed) < 768 * 1024:
            raise
        # The upstream rejected a gateway-sized write. Shard this input within the same owned
        # session; separate digest paths cannot race an unconfirmed write to the parent archive.
        width = (len(payload.packed) + 2) // 3
        parts = []
        for offset in range(0, len(payload.packed), width):
            raw = payload.packed[offset : offset + width]
            part = Payload(raw, hashlib.sha256(raw).hexdigest(), DEV_END, 1, chunk_bytes=MAX_CHUNK_BYTES)
            for code in part.chunks(chunk_bytes=MAX_CHUNK_BYTES):
                calls += 1
                await execute(code)
            parts.append(part.remote_path)
        return tuple(parts), calls, error.code
    return (payload.remote_path,), calls, None


async def _run_remote(execute: Execute, payload: Payload, accelerator: str) -> dict:
    parts, upload_calls, transport_error = await _upload(execute, payload)

    reply = await execute(f"""
import base64, hashlib, io, json, sys, tempfile, traceback, zipfile
from pathlib import Path
try:
    raw = b"".join(Path(name).read_bytes() for name in {parts!r})
    if hashlib.sha256(raw).hexdigest() != {payload.sha256!r}:
        raise ValueError("ALPHA-34 transfer SHA-256 mismatch")
    with tempfile.TemporaryDirectory() as directory:
        with zipfile.ZipFile(io.BytesIO(raw)) as source:
            source.extractall(directory)
        sys.path.insert(0, directory)
        from bayn_research.data.alpha34_equities import load_panel
        panel = load_panel(Path(directory, "equity.npz"))
        import torch
        if not torch.cuda.is_available() or {accelerator!r} not in torch.cuda.get_device_name():
            raise ValueError("Colab did not assign the requested {accelerator}")
        from bayn_research.experiments.alpha34_bab_semibeta import evaluate_cuda
        checkpoint = Path(directory, {CHECKPOINT!r})
        report = evaluate_cuda(panel, checkpoint)
        output = io.BytesIO()
        with zipfile.ZipFile(output, "w") as bundle:
            bundle.writestr({CHECKPOINT!r}, checkpoint.read_bytes())
            bundle.writestr({REPORT!r}, json.dumps(report, allow_nan=False))
    result_bytes = output.getvalue()
    print(json.dumps({{"size": len(result_bytes), "sha256": hashlib.sha256(result_bytes).hexdigest()}}))
except Exception:
    print(json.dumps({{"failure": traceback.format_exc(limit=8)}}))
""")
    meta = json.loads(reply["stdout"].strip().splitlines()[-1])
    if "failure" in meta:
        raise ColabFailure("alpha34_compute_failed", meta["failure"])
    size = meta["size"]
    if type(size) is not int or not 0 < size <= OUTPUT_LIMIT:
        raise ColabFailure("alpha34_checkpoint_size")
    returned = bytearray()
    for offset in range(0, size, DOWNLOAD_BYTES):
        chunk = await execute(f"print(base64.b64encode(result_bytes[{offset}:{offset + DOWNLOAD_BYTES}]).decode())")
        returned.extend(base64.b64decode(chunk["stdout"].strip(), validate=True))
    if len(returned) != size or hashlib.sha256(returned).hexdigest() != meta["sha256"]:
        raise ColabFailure("alpha34_checkpoint_transfer_sha256")
    with zipfile.ZipFile(io.BytesIO(returned)) as bundle:
        if bundle.namelist() != [CHECKPOINT, REPORT]:
            raise ColabFailure("alpha34_checkpoint_members")
        report = json.loads(bundle.read(REPORT))
        report.update(upload_chunks=len(parts) if transport_error else upload_calls, upload_calls=upload_calls)
        report["max_chunk_attempt_error"] = transport_error
        return {"checkpoint": bundle.read(CHECKPOINT), "report": report}


async def colab(panel: Path, output: Path) -> dict:
    if output.exists():
        raise ValueError("ALPHA-34 requires a new Colab output directory")
    payload = _payload(panel)
    entered = False
    fallback = None
    for accelerator in ("L4", "T4"):

        async def workload(execute, requested=accelerator):
            nonlocal entered
            entered = True
            return await _run_remote(execute, payload, requested)

        try:
            observed = await run_workload_on_bridge(workload, accelerator=accelerator, pace_opaque_execute_errors=True)
        except ColabFailure as exc:
            if accelerator != "L4" or entered or exc.code not in ALLOCATION_REJECTIONS:
                raise
            fallback = exc.code
        else:
            break

    if observed["runtimes_after_cleanup"] != [] or observed["accelerator"] != accelerator:
        raise ColabFailure("alpha34_runtime_cleanup_unconfirmed")
    report, raw = observed["report"], observed["checkpoint"]
    report.update(
        accelerator=accelerator,
        l4_allocation_rejection=fallback,
        runtimes_after_cleanup=[],
        panel_sha256=sha256_file(panel),
        payload_sha256=payload.sha256,
        checkpoint_sha256=hashlib.sha256(raw).hexdigest(),
        chunk_bytes=MAX_CHUNK_BYTES,
        upload_bytes=len(payload.packed),
    )
    output.mkdir()
    (output / CHECKPOINT).write_bytes(raw)
    _write_json(output / REPORT, report)
    return {key: report[key] for key in ("device", "upload_chunks", "timing", "parity", "runtimes_after_cleanup")}


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="command", required=True)
    for command, source in (("prepare", "pack"), ("colab", "panel")):
        args_parser = commands.add_parser(command)
        args_parser.add_argument(source, type=Path)
        args_parser.add_argument("output", type=Path)
    args = parser.parse_args()
    try:
        result = (
            prepare(args.pack, args.output)
            if args.command == "prepare"
            else asyncio.run(colab(args.panel, args.output))
        )
    except (OSError, RuntimeError, ValueError) as exc:
        parser.exit(1, f"ALPHA-34: {exc}\n")
    print(json.dumps(result, sort_keys=True, allow_nan=False))


if __name__ == "__main__":
    main()
