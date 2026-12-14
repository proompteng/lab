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
from collections.abc import Awaitable, Callable
from datetime import timedelta
from pathlib import Path

import numpy as np
from mcp import ClientSession, StdioServerParameters
from mcp.client.stdio import stdio_client
from mcp.shared.exceptions import McpError

from bayn_research.experiments.alpha36_gpu import read_panel
from bayn_research.experiments.alpha36_pca import DEV_END, GRID, SECTORS, SYMBOLS, check_calendar
from bayn_research.experiments.layout import EXPERIMENTS_DIR
from bayn_research.playground.colab_runner import (
    ALLOCATION_REJECTIONS,
    CHUNK_BYTES,
    ColabFailure,
    Execute,
    Payload,
    ToolCall,
    _accelerator_rank,
    _colab_status,
    _list_names,
    _mcp_failure,
    _run_attempt,
    _shape_rank,
)
from bayn_research.playground.dev_pack import ROOT, open_pack, sha256_file

PREREGISTRATION = EXPERIMENTS_DIR / "studies/alpha36/preregistration.md"
SOURCES = (
    "experiments/alpha36_gpu.py",
    "experiments/alpha36_pca.py",
    "kernels/cost_aware_mpc.py",
    "validation/cpcv.py",
)
READBACK_CHUNKS = (144_000, 72_000, 36_000, 18_000, 12_000, 9_000)
ALLOCATION_PAUSE_SECONDS = 180
SLOT_WAIT_SECONDS = 60 * 60
WORKER_POLL_SECONDS = 50
WORKER_WAIT_SECONDS = 55 * 60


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
        archive.writestr("bayn_research/__init__.py", "")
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


async def _readback_chunk(execute: Execute) -> int:
    # The upload limit is independent of the notebook's output cap. Check real
    # base64 throughput before giving most of the lease to the CUDA worker.
    for size in READBACK_CHUNKS:
        expected = base64.b64encode(hashlib.shake_256(b"ALPHA-36 readback").digest(size)).decode()
        try:
            reply = await execute(
                "import base64, hashlib\n"
                f"print(base64.b64encode(hashlib.shake_256(b'ALPHA-36 readback').digest({size})).decode())"
            )
        except ColabFailure as exc:
            if str(exc) not in {"colab_execution_failed", "colab_tool_error"}:
                raise
            continue
        if reply.get("stdout", "").strip() == expected:
            return size
    raise ColabFailure("colab_alpha36_readback_unavailable")


async def _read(execute: Execute, path: Path, size: int, digest: str, *, chunk_bytes: int) -> bytes:
    if not 0 < size <= 8 * 1024 * 1024:
        raise ColabFailure("colab_alpha36_output_size", path.name)
    chunks = []
    for i in range(0, size, chunk_bytes):
        code = (
            "import base64\n"
            f"with open({str(path)!r}, 'rb') as f:\n"
            f"    _ = f.seek({i})\n"
            f"    print(base64.b64encode(f.read({chunk_bytes})).decode())"
        )
        try:
            reply = await execute(code)
        except ColabFailure as exc:
            if exc.code != "colab_tool_error":
                raise
            # A byte-range read is safe to replay; this does not restart training.
            await asyncio.sleep(1)
            reply = await execute(code)
        chunks.append(base64.b64decode(reply["stdout"].strip(), validate=True))
        if len(chunks) % 6 == 0 and i + chunk_bytes < size:
            await asyncio.sleep(5)
    data = b"".join(chunks)
    if len(data) != size or hashlib.sha256(data).hexdigest() != digest:
        raise ColabFailure("colab_alpha36_sha256_mismatch", path.name)
    return data


def eligible_gpu_specs(specs: list[dict]) -> list[dict]:
    """Select all eligible GPU specs in the mandatory H100 -> G4 -> A100 -> L4 -> T4 fleet order."""
    seen: set[tuple[str, str, str]] = set()
    selected: list[dict] = []
    for row in specs:
        if row.get("eligible") is not True:
            continue
        key = row.get("key")
        if not isinstance(key, dict) or key.get("variant") != "VARIANT_GPU":
            continue
        accelerator = str(key.get("accelerator") or "")
        shape = str(key.get("shape") or "")
        if not accelerator or accelerator.upper() == "NONE":
            continue
        identity = (accelerator, shape, "VARIANT_GPU")
        if identity in seen:
            continue
        seen.add(identity)
        selected.append({"accelerator": accelerator, "shape": shape, "variant": "VARIANT_GPU"})
    return sorted(
        selected,
        key=lambda spec: (_accelerator_rank(spec["accelerator"]), _shape_rank(spec["shape"]), spec["accelerator"]),
    )


async def _wait_for_gpu(
    specs: list[dict],
    attempt: Callable[[dict], Awaitable[dict | None]],
    *,
    sleep: Callable[[float], Awaitable[None]] = asyncio.sleep,
) -> tuple[dict, dict]:
    if not specs:
        raise ColabFailure("colab_accelerator_unavailable", "no approved GPU spec is eligible")
    clock = asyncio.get_running_loop().time
    deadline = clock() + SLOT_WAIT_SECONDS
    attempted = False
    while True:
        for spec in specs:
            if attempted:
                if clock() + ALLOCATION_PAUSE_SECONDS >= deadline:
                    raise ColabFailure("colab_accelerator_unavailable", "no GPU slot opened during the allocation wait")
                print(f"ALPHA-36 waiting {ALLOCATION_PAUSE_SECONDS}s before the next allocation", flush=True)
                await sleep(ALLOCATION_PAUSE_SECONDS)
            attempted = True
            try:
                receipt = await attempt(spec)
            except ColabFailure as exc:
                if exc.code != "colab_alpha36_slot_busy":
                    raise
                # A shared slot limit applies to all shapes; resume from the top of the ranked list.
                break
            if receipt is not None:
                return receipt, spec


async def _retry_tool(call: ToolCall, name: str, args: dict, *, sleep: Callable[[float], Awaitable[None]]) -> dict:
    uncertain_create = False
    for attempt in range(4):
        try:
            return await call(name, args)
        except ColabFailure as exc:
            if name == "create_runtime" and exc.code in ALLOCATION_REJECTIONS and uncertain_create:
                raise ColabFailure("colab_runtime_creation_unconfirmed") from exc
            # The gateway can return an opaque tool error during kernel startup.
            # create_session with the same ID reuses the opened session if its response was lost.
            opening_session = name == "create_session"
            retryable = exc.code in {
                "RATE_LIMITED",
                "UNAVAILABLE",
                "DEADLINE_EXCEEDED",
                "colab_upstream_timeout",
                "colab_upstream_error",
                "colab_runtime_creation_unconfirmed",
            } or (opening_session and exc.code == "colab_tool_error")
            if attempt == 3 or not retryable:
                raise
            uncertain_create = uncertain_create or (name == "create_runtime" and exc.code != "RATE_LIMITED")
            delay = 15 if exc.code == "RATE_LIMITED" else 5 if opening_session else 1
            if opening_session:
                print(f"ALPHA-36 retrying the same session on the allocated GPU after {exc.code}", flush=True)
            await sleep(delay * 2**attempt)
    raise AssertionError("unreachable retry state")


async def _compute_study(
    execute: Execute,
    payload: Payload,
    panel_sha: str,
    prereg: str,
    *,
    sleep: Callable[[float], Awaitable[None]] = asyncio.sleep,
) -> tuple[Path, dict]:
    root = Path(payload.remote_path).with_suffix(".study")
    worker = f"""
import hashlib, json, os, sys, zipfile
from pathlib import Path

os.environ['CUBLAS_WORKSPACE_CONFIG'] = ':4096:8'
root = Path(__file__).resolve().parent

def compute():
    packet = Path({payload.remote_path!r})
    if hashlib.sha256(packet.read_bytes()).hexdigest() != {payload.sha256!r}:
        raise ValueError('payload digest mismatch')
    with zipfile.ZipFile(packet) as z:
        z.extractall(root)
    panel = root / 'panel.npz'
    if hashlib.sha256(panel.read_bytes()).hexdigest() != {panel_sha!r}:
        raise ValueError('equity panel digest mismatch')
    sys.path.insert(0, str(root))
    from bayn_research.experiments.alpha36_gpu import LiveStudy
    out = root / 'result'
    out.mkdir()
    study = LiveStudy(panel)
    if study.marks.device.type != 'cuda' or len(study.dates) != 2012:
        raise ValueError('expected the entire 2012-session CUDA study')
    parity = study.benchmark()
    for start, end in ((0, 5), (5, 9), (9, 13), (13, 17), (17, 21)):
        if study.walk(start, end) != list(range(start, end)):
            raise ValueError(f'unexpected CPCV fold indices in batch {{start}}:{{end}}')
    sectors = {list(SECTORS)!r}
    for offset in range(0, len(sectors), 3):
        batch = sectors[offset : offset + 3]
        if study.omit(batch) != batch:
            raise ValueError(f'unexpected sector omissions in batch {{batch}}')
    study.finish(out, {prereg!r}, parity)
    return {{'files': {{
        p.name: [p.stat().st_size, hashlib.sha256(p.read_bytes()).hexdigest()] for p in out.iterdir()
    }}}}

try:
    status = compute()
except Exception as exc:
    status = {{'error': f'{{type(exc).__name__}}: {{exc}}'[:1500]}}
temporary = root / 'status.tmp'
temporary.write_text(json.dumps(status))
temporary.replace(root / 'status.json')
"""
    # A notebook cell can be interrupted by upstream even while its runtime is healthy.
    # Keep one CUDA process, own its outputs in a fresh directory, and acknowledge each status in a short cell.
    started = await _remote(
        execute,
        f"""
import fcntl, subprocess, sys
from pathlib import Path
root = Path({str(root)!r})
pid_file = root / 'worker.pid'
if not root.exists():
    root.mkdir(mode=0o700)
    script = root / 'worker.py'
    script.write_text({worker!r})
    with (root / 'worker.log').open('xb') as log:
        fcntl.flock(log, fcntl.LOCK_EX | fcntl.LOCK_NB)
        worker = subprocess.Popen(
            [sys.executable, '-u', str(script)], cwd=root, start_new_session=True,
            stdin=subprocess.DEVNULL, stdout=log, stderr=subprocess.STDOUT,
        )
    pid_file.write_text(str(worker.pid))
print(json.dumps({{'pid': int(pid_file.read_text())}}))
""",
    )
    if not isinstance(started, dict) or type(started.get("pid")) is not int or started["pid"] <= 0:
        raise ColabFailure("colab_alpha36_worker_not_started")
    print(f"ALPHA-36 started one detached CUDA worker; polling every {WORKER_POLL_SECONDS}s", flush=True)
    try:
        async with asyncio.timeout(WORKER_WAIT_SECONDS):
            while True:
                await sleep(WORKER_POLL_SECONDS)
                status = await _remote(
                    execute,
                    f"""
import fcntl
from pathlib import Path
root = Path({str(root)!r})
status = root / 'status.json'
with (root / 'worker.log').open('rb') as log:
    try:
        fcntl.flock(log, fcntl.LOCK_SH | fcntl.LOCK_NB)
    except BlockingIOError:
        running = True
    else:
        running = False
if status.is_file():
    print(status.read_text())
elif running:
    print(json.dumps({{'running': True}}))
else:
    raise RuntimeError('detached CUDA worker exited before recording a result')
""",
                )
                if status == {"running": True}:
                    continue
                files = status.get("files") if isinstance(status, dict) else None
                if not isinstance(files, dict) or set(files) != {"checkpoint.npz", "gpu.json"}:
                    raise ColabFailure("colab_alpha36_missing_artifacts")
                return root / "result", files
    except TimeoutError as exc:
        raise ColabFailure("colab_alpha36_worker_deadline") from exc


async def colab(panel: Path, output: Path) -> dict:
    partial = output.with_name(output.name + ".partial")
    if output.exists() or partial.exists():
        raise ValueError("Both the Colab output and its partial staging directory must be new")
    prereg = sha256_file(PREREGISTRATION)
    payload = _payload(panel)
    panel_sha = sha256_file(panel)

    async def workload(execute: Execute) -> dict:
        for i, code in enumerate(payload.chunks(), 1):
            await execute(code)
            if i % payload.chunk_pause_every == 0:
                await asyncio.sleep(payload.chunk_pause_seconds)
        readback_chunk = await _readback_chunk(execute)
        print(f"ALPHA-36 verified {readback_chunk:,}-byte Colab result chunks", flush=True)
        output_root, files = await _compute_study(execute, payload, panel_sha, prereg)
        stats = await _read(execute, output_root / "gpu.json", *files["gpu.json"], chunk_bytes=readback_chunk)
        gpu = json.loads(stats)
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
        partial.mkdir(mode=0o700)
        (partial / "gpu.json").write_bytes(stats)
        (partial / "worker-files.json").write_text(json.dumps(files, indent=2) + "\n")
        print("ALPHA-36 verified the GPU receipt; downloading the exact CUDA checkpoint", flush=True)
        checkpoint = await _read(
            execute, output_root / "checkpoint.npz", *files["checkpoint.npz"], chunk_bytes=readback_chunk
        )
        (partial / "checkpoint.npz").write_bytes(checkpoint)
        return {"device_name": gpu["device_name"], "files": files, "readback_chunk_bytes": readback_chunk}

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
                return await _retry_tool(call, name, args, sleep=jittered)

            if _list_names(await retry("list_runtimes", {})):
                raise ColabFailure("colab_runtimes_active", "reconcile the owned runtime before a new allocation")
            specs = (await retry("list_runtime_specs", {}))["runtimeSpecs"]

            async def attempt(spec: dict) -> dict | None:
                async def create(name: str, args: dict) -> dict:
                    try:
                        return await retry(name, args)
                    except ColabFailure as exc:
                        slot_busy = exc.code in {"GATEWAY_RUNTIME_LIMIT", "colab_runtime_limit_reached"}
                        if slot_busy or exc.code in ALLOCATION_REJECTIONS:
                            rejected = args["runtime"]["runtimeSpec"] | {"code": exc.code}
                            rejections.append(rejected)
                            print(f"ALPHA-36 allocation rejected: {json.dumps(rejected)}", flush=True)
                        if slot_busy:
                            raise ColabFailure("colab_alpha36_slot_busy") from exc
                        raise

                print(f"ALPHA-36 requesting Colab {spec['accelerator']} {spec['shape']}", flush=True)
                return await _run_attempt(
                    workload, retry, spec, create=create, lease_minutes=60, auto=True, sleep=jittered
                )

            transport, spec = await _wait_for_gpu(eligible_gpu_specs(specs), attempt)
            transport.update(runtime_spec=spec, lease_minutes=60, runtimes_after_cleanup=[])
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
        "fallback_pause_seconds": ALLOCATION_PAUSE_SECONDS,
        "payload_sha256": payload.sha256,
        "panel_sha256": panel_sha,
        "chunk_bytes": CHUNK_BYTES,
        "upload_calls": payload.chunk_count,
        "chunk_pause_every": payload.chunk_pause_every,
        "chunk_pause_seconds": payload.chunk_pause_seconds,
        "execution_mode": "detached-single-worker",
        "worker_poll_seconds": WORKER_POLL_SECONDS,
    }
    (partial / "transport.json").write_text(json.dumps(receipt, indent=2, allow_nan=False) + "\n")
    (partial / "worker-files.json").unlink()
    partial.rename(output)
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
