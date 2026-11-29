"""Run ALPHA-39 on one owned Colab session through the scoped MCP bridge."""

from __future__ import annotations

import argparse
import asyncio
import base64
import json
import os
import re
import signal
import time
import uuid
from collections.abc import Awaitable, Callable
from datetime import timedelta
from pathlib import Path

from mcp import ClientSession, StdioServerParameters
from mcp.client.stdio import stdio_client
from mcp.shared.exceptions import McpError

from bayn_research.data.alpha28 import file_sha
from bayn_research.playground.colab_runner import (
    RUNTIME,
    ColabFailure,
    ToolCall,
    _colab_status,
    _list_names,
    _mcp_failure,
)

LEASE_MINUTES = 60
CHUNK_BYTES = 184_320
CHUNK_PAUSE_EVERY = 6
CHUNK_PAUSE_SECONDS = 5
SPEC_ORDER = (
    ("H100", "SHAPE_STANDARD"),
    ("G4", "SHAPE_STANDARD"),
    ("A100", "SHAPE_HIGHMEM"),
    ("A100", "SHAPE_STANDARD"),
    ("L4", "SHAPE_STANDARD"),
    ("T4", "SHAPE_HIGHMEM"),
    ("T4", "SHAPE_STANDARD"),
)
ALLOCATION_REJECTED = {"FAILED_PRECONDITION", "RESOURCE_EXHAUSTED", "colab_capacity_rejected", "RATE_LIMITED"}
UNKNOWN_OUTCOME = {"DEADLINE_EXCEEDED", "UNAVAILABLE", "colab_upstream_timeout", "colab_runtime_creation_unconfirmed"}
Execute = Callable[[str], Awaitable[dict]]


def _matches_accelerator(accelerator: str, device_name: str | None, vram_bytes: int | None) -> bool:
    assigned = device_name or ""
    if accelerator == "G4":  # Colab's allocation alias is not the CUDA device name.
        return "Blackwell" in assigned and vram_bytes is not None and vram_bytes >= 90 * 1024**3
    return accelerator in assigned


async def retry(call: ToolCall, method: str, args: dict, sleep=asyncio.sleep) -> dict:
    rate_delays = iter((15, 30, 60))
    timeout_delays = iter((1, 2, 4, 8))
    unknown_create = False
    while True:
        try:
            return await call(method, args)
        except ColabFailure as exc:
            if exc.code == "RATE_LIMITED" or (method == "execute_code" and exc.code == "RESOURCE_EXHAUSTED"):
                delay = next(rate_delays, None)
            elif exc.code in UNKNOWN_OUTCOME:
                unknown_create |= method == "create_runtime"
                delay = next(timeout_delays, None)
            else:
                delay = None
            if delay is None:
                if unknown_create and exc.code in ALLOCATION_REJECTED | UNKNOWN_OUTCOME:
                    raise ColabFailure("colab_runtime_creation_unconfirmed") from exc
                raise
            await sleep(delay)


async def run(
    call: ToolCall,
    workload: Callable[[Execute, dict], Awaitable[dict]],
    *,
    sleep=asyncio.sleep,
    progress: Callable[[str], None] = print,
    spec_order: tuple[tuple[str, str], ...] = SPEC_ORDER,
    session_id: str = "alpha39",
    capacity_retry_seconds: float | None = None,
) -> dict:
    async def invoke(method, args):
        return await retry(call, method, args, sleep)

    async def require_empty():
        while names := _list_names(await invoke("list_runtimes", {})):
            if len(names) < 2 or capacity_retry_seconds is None:
                raise ColabFailure("colab_runtimes_active", "refusing to reuse or delete an unverified runtime")
            progress(f"Colab slots occupied; checking again after {capacity_retry_seconds}s")
            await sleep(capacity_retry_seconds)

    await require_empty()
    specs = (await invoke("list_runtime_specs", {}))["runtimeSpecs"]
    failures = []
    last_attempt = False
    for accelerator, shape in spec_order:
        spec = {"accelerator": accelerator, "shape": shape, "variant": "VARIANT_GPU"}
        if not any(row.get("key") == spec and row.get("eligible") is True for row in specs):
            failures.append([accelerator, shape, "not_eligible"])
            continue
        if last_attempt:
            await sleep(3)
        if capacity_retry_seconds is not None:
            await require_empty()
        last_attempt = True
        progress(f"allocating {accelerator}/{shape} for {LEASE_MINUTES} minutes")
        deadline = time.monotonic() + LEASE_MINUTES * 60
        identifier = f"bayn-exp-{int(time.time()) + LEASE_MINUTES * 60}-{uuid.uuid4().hex[:16]}"
        runtime = session = None
        receipt = None
        attempted_session = False
        session_deleted = False
        session_delete_error = None
        runtime_deleted = False

        def owns(name: str, identifier=identifier) -> bool:
            return bool(RUNTIME.fullmatch(name)) and (
                name.endswith("/" + identifier) or name.endswith("-" + identifier)
            )

        async def cleanup(attempted_session, session, runtime, identifier, owns) -> None:
            nonlocal session_deleted, session_delete_error, runtime_deleted
            if attempted_session:
                try:
                    await invoke("delete_session", {"name": session})
                    session_deleted = True
                except ColabFailure as exc:
                    session_delete_error = exc.code
            if runtime:
                await invoke("delete_runtime", {"name": runtime, "allowMissing": True})
                runtime_deleted = True
            names = _list_names(await invoke("list_runtimes", {}))
            for name in names:
                if owns(name):
                    await invoke("delete_runtime", {"name": name, "allowMissing": True})
                    runtime_deleted = True
            if names and _list_names(await invoke("list_runtimes", {})):
                raise ColabFailure("colab_cleanup_unconfirmed", identifier)
            if session_delete_error is not None:
                if not runtime_deleted:
                    raise ColabFailure("colab_delete_session_unconfirmed", session_delete_error)
                # A session cannot survive deletion of its runtime. Retain the error separately from teardown proof.
                progress(f"Session delete returned {session_delete_error}; verified parent runtime removal")
                session_deleted = True

        try:
            try:
                req = {"runtime": {"runtimeSpec": spec}, "runtimeId": identifier, "requestId": str(uuid.uuid4())}
                row = await invoke("create_runtime", req)
            except ColabFailure as exc:
                if exc.code == "colab_runtime_creation_unconfirmed" and capacity_retry_seconds is not None:
                    # Reattachment with the same request ID failed. Allow the gateway's unobserved
                    # reservation to settle, then reconcile this runtime before requesting another.
                    progress(f"Rechecking unconfirmed {accelerator}/{shape} allocation in {capacity_retry_seconds}s")
                    await sleep(capacity_retry_seconds)
                    matches = [name for name in _list_names(await invoke("list_runtimes", {})) if owns(name)]
                    if len(matches) > 1:
                        raise ColabFailure("colab_runtime_response_invalid") from exc
                    if not matches:
                        failures.append([accelerator, shape, exc.code])
                        continue
                    row = {"name": matches[0]}
                elif exc.code in ALLOCATION_REJECTED:
                    progress(f"allocation rejected {accelerator}/{shape}: {exc.code}")
                    failures.append([accelerator, shape, exc.code])
                    continue
                else:
                    raise
            name = row.get("name")
            if not isinstance(name, str) or not owns(name):
                raise ColabFailure("colab_runtime_response_invalid")
            runtime = name
            session = runtime + "/sessions/" + session_id
            attempted_session = True
            opened = await invoke("create_session", {"parent": runtime, "sessionId": session_id})
            if opened.get("name") != session:
                raise ColabFailure("colab_session_response_invalid")

            async def execute(code: str, session=session) -> dict:
                result = await invoke(
                    "execute_code", {"session": session, "executionId": str(uuid.uuid4()), "code": code}
                )
                if result.get("executionError"):
                    error = result["executionError"]
                    raise ColabFailure("colab_execution_failed", f"{error.get('name')}: {error.get('value')}")
                if result.get("outputTruncated"):
                    raise ColabFailure("colab_output_truncated")
                return result

            # Leave a minute for cleanup before the gateway expires the scoped lease.
            async with asyncio.timeout(max(1, deadline - time.monotonic() - 60)):
                receipt = await workload(execute, spec)
        except ColabFailure as exc:
            if exc.code != "alpha39_native_bf16_unavailable":
                raise
            failures.append([accelerator, shape, exc.code])
            progress(f"capability rejected {accelerator}/{shape}: {exc.code}")
        finally:
            task = asyncio.create_task(cleanup(attempted_session, session, runtime, identifier, owns))
            try:
                await asyncio.shield(task)
            except asyncio.CancelledError:
                await task
                raise
        if receipt is not None:
            return {
                **receipt,
                "runtime_spec": spec,
                "failed_allocations": failures,
                "lease_minutes": LEASE_MINUTES,
                "session_deleted": session_deleted,
                "session_delete_error": session_delete_error,
                "runtime_deleted": runtime_deleted,
                "runtimes_after_cleanup": [],
            }
    raise ColabFailure("alpha39_no_gpu_allocated", json.dumps(failures))


async def write_remote(execute: Execute, path: Path, name: str) -> None:
    with path.open("rb") as stream:
        offset = 0
        while chunk := stream.read(CHUNK_BYTES):
            raw = base64.b64encode(chunk).decode("ascii")
            mode = "wb" if offset == 0 else "r+b"
            code = (
                f"with open({name!r}, {mode!r}) as f:\n"
                f"    _ = f.seek({offset})\n    _ = f.write(base64.b64decode({raw!r}))"
            )
            await execute(code)
            offset += len(chunk)
    await execute(
        f"with open({name!r}, 'rb') as f:\n"
        f"    assert hashlib.file_digest(f, 'sha256').hexdigest() == {file_sha(path)!r}"
    )


async def read_remote(execute: Execute, directory: Path, name: str, receipt: list) -> dict:
    size, digest = receipt
    if type(size) is not int or not 0 < size <= 4 * 1024**2 or not re.fullmatch(r"[a-f0-9]{64}", digest):
        raise ColabFailure("alpha39_bad_artifact_manifest", name)
    out = directory / name
    try:
        with out.open("xb") as stream:
            for offset in range(0, size, 15_360):
                page = await execute(
                    f"with open({name!r}, 'rb') as f:\n"
                    f"    _ = f.seek({offset})\n    print(base64.b64encode(f.read(15360)).decode())"
                )
                stream.write(base64.b64decode(page["stdout"].strip(), validate=True))
        if out.stat().st_size != size or file_sha(out) != digest:
            raise ColabFailure("alpha39_artifact_readback_mismatch", name)
    except BaseException:
        out.unlink(missing_ok=True)
        raise
    return {"bytes": size, "sha256": digest}


async def bridge(workload, *, spec_order=SPEC_ORDER, session_id="alpha39", capacity_retry_seconds=None):
    server = StdioServerParameters(command="/usr/local/bin/colab-mcp-bridge", env=dict(os.environ))
    failure = None
    receipt = None
    async with stdio_client(server) as (receive, send), ClientSession(receive, send) as session:

        async def call(name: str, args: dict) -> dict:
            try:
                result = await session.call_tool(name, args, read_timeout_seconds=timedelta(seconds=665))
            except McpError as exc:
                raise _mcp_failure(exc) from None
            data = result.structuredContent
            if data is None and len(result.content) == 1 and result.content[0].type == "text":
                try:
                    data = json.loads(result.content[0].text)
                except ValueError:
                    if result.isError:
                        raise ColabFailure(_colab_status(result.content[0].text)) from None
            if result.isError:
                raise ColabFailure(_colab_status(str(data.get("error", data) if isinstance(data, dict) else data)))
            if not isinstance(data, dict):
                raise ColabFailure("colab_tool_response_invalid")
            return data

        task = asyncio.current_task()
        loop = asyncio.get_running_loop()
        loop.add_signal_handler(signal.SIGTERM, task.cancel)
        try:
            await session.initialize()
            receipt = await run(
                call,
                workload,
                progress=lambda msg: print(msg, flush=True),
                spec_order=spec_order,
                session_id=session_id,
                capacity_retry_seconds=capacity_retry_seconds,
            )
        except (ColabFailure, OSError, ValueError, TimeoutError) as exc:
            failure = exc
        finally:
            loop.remove_signal_handler(signal.SIGTERM)
    if failure:
        raise failure
    return receipt


async def launch(work: Path, *, wait_for_inputs: bool) -> dict:
    ready = work / "launch.json"
    if not wait_for_inputs and not ready.is_file():
        raise ValueError("stage and register the CUDA inputs first")
    out = work / "cuda"
    out.mkdir(mode=0o700)

    async def workload(raw: Execute, spec: dict) -> dict:
        calls = 0

        async def execute(code: str) -> dict:
            nonlocal calls
            calls += 1
            reply = await raw(code)
            if calls % CHUNK_PAUSE_EVERY == 0:
                await asyncio.sleep(CHUNK_PAUSE_SECONDS)
            return reply

        hardware = await execute(
            "import base64, hashlib, json, os, subprocess, sys, torch\n"
            "from pathlib import Path\n"
            "print(json.dumps(dict(device_name=torch.cuda.get_device_name() if torch.cuda.is_available() else None, "
            "vram_bytes=torch.cuda.get_device_properties(0).total_memory if torch.cuda.is_available() else None, "
            "torch=torch.__version__, cuda=torch.version.cuda, bf16=torch.cuda.is_available() "
            "and torch.cuda.is_bf16_supported(including_emulation=False))))"
        )
        device = json.loads(hardware["stdout"].strip().splitlines()[-1])
        print(f"Colab assigned {spec}: {device}", flush=True)
        if not device["bf16"] or not _matches_accelerator(
            spec["accelerator"], device["device_name"], device["vram_bytes"]
        ):
            raise ColabFailure("alpha39_native_bf16_unavailable")
        # Install into a private path; do not replace Colab PyTorch/Triton. Run during local staging.
        await execute(
            "packages_log = open('/tmp/alpha39-packages.log', 'w')\n"
            "packages = subprocess.Popen([sys.executable, '-m', 'pip', 'install', '-q', '--target', "
            "'/tmp/alpha39-deps', '--no-deps', 'transformers==4.57.3', 'tokenizers==0.22.1', "
            "'huggingface-hub==0.36.0', 'psycopg[binary]==3.2.10', 'psycopg-binary==3.2.10'], "
            "stdout=packages_log, stderr=subprocess.STDOUT)"
        )
        while wait_for_inputs and not ready.is_file():
            await asyncio.sleep(2)
        registration = json.loads(ready.read_bytes())
        for local, remote, key in (
            ("worker.zip", "worker.zip", "source_sha256"),
            ("study.zip", "study.zip", "input_sha256"),
        ):
            if file_sha(work / local) != registration[key]:
                raise ValueError(f"staged {local} differs from the registered input")
            print(f"Uploading {local} ({(work / local).stat().st_size} bytes)", flush=True)
            await write_remote(execute, work / local, remote)
        print("Starting the full ALPHA-39 CUDA workload", flush=True)
        files = {}
        for phase, names in (
            ("encode", ("encoding.json",)),
            ("score", ("gpu.json", "checkpoint.npz", "family.npz")),
            ("canonical", ("canonical.json",)),
        ):
            reply = await execute(f"""
import zipfile
assert packages.wait(timeout=90) == 0, Path('/tmp/alpha39-packages.log').read_text()[-3000:]
root = Path('/tmp/alpha39')
if not root.exists():
    root.mkdir()
    with zipfile.ZipFile('worker.zip') as z:
        z.extractall(root)
os.environ['CUBLAS_WORKSPACE_CONFIG'] = ':4096:8'
os.environ['TOKENIZERS_PARALLELISM'] = 'false'
os.environ['PYTHONPATH'] = str(root / 'src') + ':/tmp/alpha39-deps'
log = Path('alpha39-{phase}.log')
with log.open('w') as f:
    job = subprocess.Popen(
        [sys.executable, '-m', 'bayn_research.experiments.alpha39_gpu',
         {phase!r}, {registration["input_sha256"]!r}, {registration["commit"]!r}],
        stdout=f, stderr=subprocess.STDOUT)
print(json.dumps({{'pid': job.pid}}))
""")
            pid = json.loads(reply["stdout"].strip())["pid"]
            while True:
                await asyncio.sleep(20)
                reply = await execute(f"""
assert job.pid == {pid!r}
rc = job.poll()
print(json.dumps({{'returncode': rc, 'log': log.read_text()[-4000:] if rc else ''}}))
""")
                status = json.loads(reply["stdout"].strip())
                if status["returncode"] is not None:
                    if status["returncode"] != 0:
                        raise ColabFailure("alpha39_gpu_stage_failed", f"{phase}: {status['log']}")
                    break
            print(f"CUDA {phase} complete", flush=True)
            index = await execute(
                f"print(json.dumps({{name:[Path(name).stat().st_size, "
                f"hashlib.sha256(Path(name).read_bytes()).hexdigest()] for name in {names!r}}}))"
            )
            for name, meta in json.loads(index["stdout"].strip()).items():
                if name not in names:
                    raise ColabFailure("alpha39_bad_artifact_manifest", name)
                files[name] = await read_remote(execute, out, name, meta)
            if not set(names) <= files.keys():
                raise ColabFailure("alpha39_bad_artifact_manifest", phase)
        return {
            **device,
            "input_sha256": registration["input_sha256"],
            "source_sha256": registration["source_sha256"],
            "git_commit": registration["commit"],
            "chunk_bytes": CHUNK_BYTES,
            "chunk_pause_every": CHUNK_PAUSE_EVERY,
            "chunk_pause_seconds": CHUNK_PAUSE_SECONDS,
            "execute_calls": calls,
            "artifacts": files,
        }

    receipt = await bridge(workload)
    (out / "transport.json").write_text(json.dumps(receipt, indent=2, allow_nan=False) + "\n")
    return receipt


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("work", type=Path)
    parser.add_argument("--wait-for-inputs", action="store_true")
    args = parser.parse_args()
    print(json.dumps(asyncio.run(launch(args.work, wait_for_inputs=args.wait_for_inputs)), indent=2))


if __name__ == "__main__":
    main()
