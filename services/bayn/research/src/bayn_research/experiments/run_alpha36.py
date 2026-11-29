"""Prepare and run the equity-only ALPHA-36 workload on the authorized Colab bridge."""

from __future__ import annotations

import argparse
import asyncio
import base64
import hashlib
import io
import json
import os
import random
import signal
import textwrap
import zipfile
from datetime import timedelta
from pathlib import Path

import numpy as np
from mcp import ClientSession, StdioServerParameters
from mcp.client.stdio import stdio_client
from mcp.shared.exceptions import McpError

from bayn_research.experiments.alpha36_gpu import read_panel
from bayn_research.experiments.alpha36_pca import DEV_END, GRID, SECTORS, SYMBOLS, check_calendar
from bayn_research.playground.colab_runner import (
    ALLOCATION_REJECTIONS,
    CHUNK_BYTES,
    ColabFailure,
    Execute,
    Payload,
    _colab_status,
    _list_names,
    _mcp_failure,
    _run_attempt,
)
from bayn_research.playground.dev_pack import ROOT, open_pack, sha256_file

PREREGISTRATION = ROOT / "experiments/reports/alpha36-preregistration.md"
SOURCES = (
    "experiments/alpha36_gpu.py",
    "experiments/alpha36_pca.py",
    "kernels/cost_aware_mpc.py",
    "validation/cpcv.py",
)
READ_BYTES = 9_000
GPU_PRIORITY = (
    ("H100", "SHAPE_STANDARD"),
    ("G4", "SHAPE_STANDARD"),
    ("A100", "SHAPE_HIGHMEM"),
    ("A100", "SHAPE_STANDARD"),
    ("L4", "SHAPE_STANDARD"),
    ("T4", "SHAPE_HIGHMEM"),
)


def prepare(pack_path: Path, output: Path) -> dict:
    pack = open_pack(pack_path, pack_path.name)
    if pack.manifest["kind"] != "archive":
        raise ValueError("the study requires the registered archive pack")
    with np.load(pack.path / "daily.npz", allow_pickle=False) as daily:
        dates = daily["equity_dates"]
        check_calendar(dates, full=True)
        mask = daily["stock_mask"]
        symbols = daily["equity_symbols"][mask]
        if tuple(symbols) != SYMBOLS:
            raise ValueError("the pack does not contain the registered SP100+ equity roster")
        marks = daily["equity_bars"][:, mask][:, :, (0, 3)]
        baseline = daily["baseline"]
    with zipfile.ZipFile(output, "x", compression=zipfile.ZIP_LZMA) as archive:
        for key, array in {
            "dates": dates,
            "symbols": symbols,
            "marks": np.asfortranarray(marks),
            "baseline": baseline,
        }.items():
            with archive.open(key + ".npy", "w") as member:
                np.save(member, array, allow_pickle=False)
    read_panel(output)
    return {"pack_sha256": pack.sha256, "panel_sha256": sha256_file(output)}


def _payload(panel: Path) -> Payload:
    if CHUNK_BYTES != 180 * 1024:
        raise RuntimeError("ALPHA-36 requires the 180 KiB Colab chunk default")
    read_panel(panel)
    raw = io.BytesIO()
    with zipfile.ZipFile(raw, "w") as archive:
        archive.write(panel, "panel.npz")
        for rel in SOURCES:
            archive.write(ROOT / "src/bayn_research" / rel, f"bayn_research/{rel}", zipfile.ZIP_DEFLATED)
    blob = raw.getvalue()
    return Payload(
        blob,
        hashlib.sha256(blob).hexdigest(),
        DEV_END,
        1,
        chunk_bytes=CHUNK_BYTES,
        chunk_pause_every=6,
        chunk_pause_seconds=5,
    )


async def _remote(execute: Execute, program: str):
    command = "import json, traceback\ntry:\n" + textwrap.indent(program.strip(), "    ")
    command += "\nexcept Exception:\n    print(json.dumps({'error': traceback.format_exc(limit=7)}))\n"
    reply = await execute(command)
    last = json.loads(reply["stdout"].strip().splitlines()[-1])
    if isinstance(last, dict) and "error" in last:
        raise ColabFailure("colab_alpha36_compute_failed", last["error"])
    return last


async def _read(execute: Execute, name: str, size: int, digest: str) -> bytes:
    if not 0 < size <= 8 * 1024 * 1024:
        raise ColabFailure("colab_alpha36_output_size", name)
    chunks = []
    for i in range(0, size, READ_BYTES):
        reply = await execute(
            f"with (out / {name!r}).open('rb') as f:\n"
            f"    _ = f.seek({i})\n"
            f"    print(base64.b64encode(f.read({READ_BYTES})).decode())"
        )
        chunks.append(base64.b64decode(reply["stdout"].strip(), validate=True))
        if len(chunks) % 6 == 0 and i + READ_BYTES < size:
            await asyncio.sleep(5)
    data = b"".join(chunks)
    if len(data) != size or hashlib.sha256(data).hexdigest() != digest:
        raise ColabFailure("colab_alpha36_sha256_mismatch", name)
    return data


def eligible_gpu_specs(specs: list[dict]) -> list[dict]:
    """Select only eligible GPUs in the fleet order approved for ALPHA-36."""
    eligible = [row.get("key") for row in specs if row.get("eligible") is True]
    ordered = [{"accelerator": gpu, "shape": shape, "variant": "VARIANT_GPU"} for gpu, shape in GPU_PRIORITY]
    return [spec for spec in ordered if spec in eligible]


async def colab(panel: Path, output: Path) -> dict:
    if output.exists():
        raise ValueError("Colab output must be a new directory")
    prereg = sha256_file(PREREGISTRATION)
    payload = _payload(panel)
    panel_sha = sha256_file(panel)
    artifacts: dict[str, bytes] = {}

    async def workload(execute: Execute) -> dict:
        for i, code in enumerate(payload.chunks(), 1):
            await execute(code)
            if i % payload.chunk_pause_every == 0:
                await asyncio.sleep(payload.chunk_pause_seconds)
        ready = await _remote(
            execute,
            f"""
import base64, hashlib, os, sys, tempfile, zipfile
from pathlib import Path
os.environ['CUBLAS_WORKSPACE_CONFIG'] = ':4096:8'
packet = Path({payload.remote_path!r})
if hashlib.sha256(packet.read_bytes()).hexdigest() != {payload.sha256!r}:
    raise ValueError('payload digest mismatch')
work = tempfile.TemporaryDirectory()
root = Path(work.name)
with zipfile.ZipFile(packet) as z:
    z.extractall(root)
panel = root / 'panel.npz'
if hashlib.sha256(panel.read_bytes()).hexdigest() != {panel_sha!r}:
    raise ValueError('equity panel digest mismatch')
sys.path.insert(0, work.name)
from bayn_research.experiments.alpha36_gpu import LiveStudy
out = root / 'result'
out.mkdir()
study = LiveStudy(panel)
print(json.dumps({{'device': study.marks.device.type, 'sessions': len(study.dates)}}))
""",
        )
        if ready != {"device": "cuda", "sessions": 2012}:
            raise ColabFailure("colab_alpha36_not_cuda")
        parity = await _remote(execute, "parity = study.benchmark()\nprint(json.dumps(parity))")
        print(f"ALPHA-36 CUDA parity: {json.dumps(parity)}", flush=True)
        for start, end in ((0, 5), (5, 9), (9, 13), (13, 17), (17, 21)):
            observed = await _remote(execute, f"print(json.dumps(study.walk({start}, {end})))")
            if observed != list(range(start, end)):
                raise ColabFailure("colab_alpha36_fold_mismatch")
            print(f"ALPHA-36 CUDA walks verified: through {end - 1}/20", flush=True)
        sectors = list(SECTORS)
        for offset in range(0, len(sectors), 3):
            batch = sectors[offset : offset + 3]
            if await _remote(execute, f"print(json.dumps(study.omit({batch!r})))") != batch:
                raise ColabFailure("colab_alpha36_omission_mismatch")
            print(f"ALPHA-36 CUDA omissions verified: {', '.join(batch)}", flush=True)
        files = await _remote(
            execute,
            f"""
study.finish(out, {prereg!r}, parity)
print(json.dumps({{
    p.name: [p.stat().st_size, hashlib.sha256(p.read_bytes()).hexdigest()] for p in out.iterdir()
}}))
""",
        )
        if set(files) != {"checkpoint.npz", "gpu.json"}:
            raise ColabFailure("colab_alpha36_missing_artifacts")
        for name, (size, digest) in sorted(files.items()):
            artifacts[name] = await _read(execute, name, size, digest)
        gpu = json.loads(artifacts["gpu.json"])
        if not (
            gpu["parity"]["parity_pass"]
            and gpu["sessions"] == 2012
            and gpu["trials"] == len(GRID)
            and gpu["cpcv_folds"] == 20
            and gpu["bootstrap"]["draws"] == 20_000
            and gpu["prereg_sha256"] == prereg
            and gpu["max_date"] == DEV_END
            and gpu["sealed_looks"] == 0
        ):
            raise ColabFailure("colab_alpha36_invalid_receipt")
        return {"device_name": gpu["device_name"], "files": files}

    async def jittered(delay: float) -> None:
        await asyncio.sleep(delay * random.uniform(0.8, 1.2))

    rejections = []
    server = StdioServerParameters(command="/usr/local/bin/colab-mcp-bridge", env=dict(os.environ))
    main_task = asyncio.current_task()
    if main_task is None:
        raise RuntimeError("Colab bridge requires an owned asyncio task")
    loop = asyncio.get_running_loop()
    loop.add_signal_handler(signal.SIGTERM, main_task.cancel)
    try:
        async with stdio_client(server) as (receive, send), ClientSession(receive, send) as session:
            await session.initialize()

            async def call(name: str, arguments: dict) -> dict:
                try:
                    result = await session.call_tool(name, arguments, read_timeout_seconds=timedelta(seconds=665))
                except McpError as exc:
                    failure = _mcp_failure(exc)
                else:
                    data = result.structuredContent
                    if data is None and len(result.content) == 1 and result.content[0].type == "text":
                        try:
                            data = json.loads(result.content[0].text)
                        except ValueError:
                            data = result.content[0].text
                    if not result.isError and isinstance(data, dict):
                        return data
                    value = data.get("error", data) if isinstance(data, dict) else data
                    failure = ColabFailure(_colab_status(str(value)))
                raise failure from None

            async def retry(name: str, args: dict) -> dict:
                uncertain_create = False
                for attempt in range(4):
                    try:
                        return await call(name, args)
                    except ColabFailure as exc:
                        if name == "create_runtime" and exc.code in ALLOCATION_REJECTIONS and uncertain_create:
                            raise ColabFailure("colab_runtime_creation_unconfirmed") from exc
                        retryable = {
                            "RATE_LIMITED",
                            "UNAVAILABLE",
                            "DEADLINE_EXCEEDED",
                            "colab_upstream_timeout",
                            "colab_upstream_error",
                            "colab_runtime_creation_unconfirmed",
                        }
                        if attempt == 3 or exc.code not in retryable:
                            raise
                        uncertain_create = uncertain_create or (name == "create_runtime" and exc.code != "RATE_LIMITED")
                        await jittered((15 if exc.code == "RATE_LIMITED" else 1) * 2**attempt)
                raise AssertionError("unreachable retry state")

            if _list_names(await retry("list_runtimes", {})):
                raise ColabFailure("colab_runtimes_active", "reconcile the owned runtime before a new allocation")
            specs = (await retry("list_runtime_specs", {}))["runtimeSpecs"]
            for spec in eligible_gpu_specs(specs):
                if rejections:
                    await asyncio.sleep(3)

                async def create(name: str, args: dict) -> dict:
                    try:
                        return await retry(name, args)
                    except ColabFailure as exc:
                        if exc.code in ALLOCATION_REJECTIONS:
                            rejected = args["runtime"]["runtimeSpec"] | {"code": exc.code}
                            rejections.append(rejected)
                            print(f"ALPHA-36 allocation rejected: {json.dumps(rejected)}", flush=True)
                        raise

                print(f"ALPHA-36 requesting Colab {spec['accelerator']} {spec['shape']}", flush=True)
                transport = await _run_attempt(
                    workload, retry, spec, create=create, lease_minutes=60, auto=True, sleep=jittered
                )
                if transport is not None:
                    transport.update(runtime_spec=spec, lease_minutes=60, runtimes_after_cleanup=[])
                    break
            else:
                raise ColabFailure(
                    "colab_accelerator_unavailable", "no authorized GPU allocated: " + json.dumps(rejections)
                )
    except* ColabFailure as failures:

        def leaf(group: BaseExceptionGroup) -> ColabFailure:
            first = group.exceptions[0]
            return leaf(first) if isinstance(first, BaseExceptionGroup) else first

        raise leaf(failures) from None
    finally:
        loop.remove_signal_handler(signal.SIGTERM)
    if transport["runtimes_after_cleanup"] != [] or not transport["device_name"]:
        raise ColabFailure("colab_alpha36_device_or_cleanup_mismatch")
    receipt = transport | {
        "allocation_rejections": rejections,
        "fallback_pause_seconds": 3,
        "payload_sha256": payload.sha256,
        "panel_sha256": panel_sha,
        "chunk_bytes": CHUNK_BYTES,
        "upload_calls": payload.chunk_count,
        "chunk_pause_every": payload.chunk_pause_every,
        "chunk_pause_seconds": payload.chunk_pause_seconds,
    }
    output.mkdir(mode=0o700)
    for name, blob in artifacts.items():
        (output / name).write_bytes(blob)
    (output / "transport.json").write_text(json.dumps(receipt, indent=2, allow_nan=False) + "\n")
    return receipt


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    modes = parser.add_subparsers(dest="command", required=True)
    for name, first in (("prepare", "pack"), ("colab", "panel")):
        command = modes.add_parser(name)
        command.add_argument(first, type=Path)
        command.add_argument("output", type=Path)
    args = parser.parse_args()
    try:
        result = (
            prepare(args.pack, args.output)
            if args.command == "prepare"
            else asyncio.run(colab(args.panel, args.output))
        )
    except ColabFailure as exc:
        parser.exit(1, f"ALPHA-36: {exc}\n")
    print(json.dumps(result, indent=2, allow_nan=False))


if __name__ == "__main__":
    main()
