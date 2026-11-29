"""Stage the ALPHA-29 equity-only panel and execute its CUDA workload on the owned Colab bridge."""

from __future__ import annotations

import argparse
import asyncio
import base64
import hashlib
import io
import json
import zipfile
from pathlib import Path

import numpy as np

from bayn_research.experiments.alpha29_statarb import DEV_END, SYMBOLS, check_calendar, check_ohlc, read_panel
from bayn_research.experiments.ledger import canonical_json_dumps
from bayn_research.playground.colab_runner import (
    MAX_CHUNK_BYTES,
    ColabFailure,
    Execute,
    Payload,
    run_workload_on_bridge,
)
from bayn_research.playground.dev_pack import ROOT, open_pack, sha256_file

SOURCES = (
    "experiments/alpha29_benchmark.py",
    "experiments/alpha29_statarb.py",
    "kernels/residual_pca_ops.py",
)
MAX_CHECKPOINT_BYTES = 96 * 1024
READBACK_CHUNK = 9_000
# These codes are specific to GPU allocation/eligibility, not an unknown outcome or a compute error.
DEFINITE_UNAVAILABLE = {"colab_accelerator_unavailable", "colab_capacity_rejected"}


def prepare(pack_path: Path, output: Path) -> dict:
    pack = open_pack(pack_path, pack_path.name)
    if pack.manifest["kind"] != "archive":
        raise ValueError("ALPHA-29 requires the registered archive dev pack")
    with np.load(pack.path / "daily.npz", allow_pickle=False) as daily:
        dates = daily["equity_dates"]
        check_calendar(dates, full=True)
        symbols = daily["equity_symbols"]
        mask = daily["stock_mask"]
        if mask.dtype != np.bool_ or mask.shape != symbols.shape or tuple(symbols[mask]) != SYMBOLS:
            raise ValueError("archive does not contain the 138 registered US stocks in order")
        ohlc = np.ascontiguousarray(daily["equity_bars"][:, mask, :4])
    check_ohlc(ohlc, len(dates), len(SYMBOLS))
    with output.open("xb") as stream:
        np.savez_compressed(stream, dates=dates, symbols=np.asarray(SYMBOLS), ohlc=ohlc)
    return {"pack_sha256": pack.sha256, "panel_sha256": sha256_file(output)}


def payload_for(panel: Path) -> tuple[Payload, str]:
    packet = panel.read_bytes()
    read_panel(io.BytesIO(packet))
    source = ROOT / "src" / "bayn_research"
    packed = io.BytesIO()
    with zipfile.ZipFile(packed, "w") as bundle:
        bundle.writestr(zipfile.ZipInfo("panel.npz"), packet)
        for relative in SOURCES:
            bundle.writestr(
                zipfile.ZipInfo("bayn_research/" + relative), (source / relative).read_bytes(), zipfile.ZIP_DEFLATED
            )
    raw = packed.getvalue()
    payload = Payload(raw, hashlib.sha256(raw).hexdigest(), DEV_END, 1, chunk_bytes=MAX_CHUNK_BYTES)
    return payload, hashlib.sha256(packet).hexdigest()


def _launcher(payload: Payload) -> str:
    return f"""
import base64, hashlib, io, json, sys, tempfile, traceback, zipfile
from pathlib import Path

try:
    raw = Path({payload.remote_path!r}).read_bytes()
    if hashlib.sha256(raw).hexdigest() != {payload.sha256!r}:
        raise ValueError("ALPHA-29 payload SHA-256 mismatch")
    with tempfile.TemporaryDirectory() as temp:
        with zipfile.ZipFile(io.BytesIO(raw)) as bundle:
            bundle.extractall(temp)
        sys.path.insert(0, temp)
        from bayn_research.experiments.alpha29_benchmark import benchmark
        panel = Path(temp, "panel.npz")
        out = Path(temp, "checkpoint.npz")
        receipt = benchmark(panel, out)
        checkpoint = out.read_bytes()
        receipt.update(checkpoint_bytes=len(checkpoint), checkpoint_sha256=hashlib.sha256(checkpoint).hexdigest(),
                       panel_sha256=hashlib.sha256(panel.read_bytes()).hexdigest(), payload_sha256={payload.sha256!r})
    print(json.dumps(receipt, allow_nan=False))
except Exception:
    print(json.dumps({{"failed": traceback.format_exc(limit=5)}}))
"""


async def colab(panel: Path, output: Path) -> dict:
    if output.exists():
        raise ValueError("ALPHA-29 requires a new Colab output directory")
    payload, panel_sha256 = payload_for(panel)
    checkpoint = b""
    rejected = None

    async def workload(execute: Execute) -> dict:
        nonlocal checkpoint
        for source in payload.chunks():
            await execute(source)
        result = await execute(_launcher(payload))
        receipt = json.loads(result["stdout"].strip().splitlines()[-1])
        if "failed" in receipt:
            raise ColabFailure("colab_alpha29_compute_failed", receipt["failed"])
        if (
            receipt["payload_sha256"] != payload.sha256
            or receipt["panel_sha256"] != panel_sha256
            or receipt["max_date"] != DEV_END
            or receipt["stock_count"] != len(SYMBOLS)
            or not receipt["parity"]["pass"]
            or not 0 < receipt["checkpoint_bytes"] <= MAX_CHECKPOINT_BYTES
        ):
            raise ColabFailure("colab_alpha29_invalid_receipt")
        parts = []
        for offset in range(0, receipt["checkpoint_bytes"], READBACK_CHUNK):
            result = await execute(f"print(base64.b64encode(checkpoint[{offset}:{offset + READBACK_CHUNK}]).decode())")
            parts.append(base64.b64decode(result["stdout"].strip(), validate=True))
        checkpoint = b"".join(parts)
        if (
            len(checkpoint) != receipt["checkpoint_bytes"]
            or hashlib.sha256(checkpoint).hexdigest() != receipt["checkpoint_sha256"]
        ):
            raise ColabFailure("colab_alpha29_invalid_checkpoint")
        return receipt

    try:
        receipt = await run_workload_on_bridge(workload, accelerator="L4", pace_opaque_execute_errors=True)
    except ColabFailure as exc:
        if exc.code not in DEFINITE_UNAVAILABLE:
            raise
        rejected = exc.code
        receipt = await run_workload_on_bridge(workload, accelerator="T4", pace_opaque_execute_errors=True)
    if receipt["runtimes_after_cleanup"] != [] or receipt["accelerator"] not in receipt["device"]:
        raise ColabFailure("colab_alpha29_device_or_cleanup_mismatch")
    receipt.update(
        chunk_bytes=payload.chunk_bytes,
        upload_calls=payload.chunk_count,
        payload_bytes=len(payload.packed),
        l4_rejection=rejected,
    )
    output.mkdir(mode=0o700)
    (output / "checkpoint.npz").write_bytes(checkpoint)
    (output / "cuda-receipt.json").write_text(canonical_json_dumps(receipt) + "\n", encoding="utf-8")
    return receipt


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="command", required=True)
    prep = commands.add_parser("prepare")
    prep.add_argument("pack", type=Path)
    prep.add_argument("panel", type=Path)
    gpu = commands.add_parser("colab")
    gpu.add_argument("panel", type=Path)
    gpu.add_argument("output", type=Path)
    args = parser.parse_args()
    result = (
        prepare(args.pack, args.panel) if args.command == "prepare" else asyncio.run(colab(args.panel, args.output))
    )
    print(canonical_json_dumps(result))


if __name__ == "__main__":
    main()
