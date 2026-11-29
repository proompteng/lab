"""Own a single ALPHA-37 bridge lease with exact GPU spec order and verified cleanup."""

from __future__ import annotations

import asyncio
import base64
import hashlib
import json
import os
import re
import signal
import time
import uuid
from collections.abc import Awaitable, Callable, Sequence
from datetime import timedelta
from pathlib import Path
from typing import Protocol

from mcp import ClientSession, StdioServerParameters
from mcp.client.stdio import stdio_client
from mcp.shared.exceptions import McpError

from bayn_research.playground.colab_runner import (
    RUNTIME,
    ColabFailure,
    Payload,
    ToolCall,
    _colab_status,
    _list_names,
    _mcp_failure,
)

SPECS = (
    ("H100", "SHAPE_STANDARD"),
    ("G4", "SHAPE_STANDARD"),
    ("A100", "SHAPE_HIGHMEM"),
    ("A100", "SHAPE_STANDARD"),
    ("L4", "SHAPE_STANDARD"),
    ("T4", "SHAPE_HIGHMEM"),
    ("T4", "SHAPE_STANDARD"),
)
LEASE_MINUTES = 60
CAPACITY_ROUND_PAUSE = 150
MAX_WORKER_SECONDS = 50 * 60
# The deployed transport can lose an observation after about five minutes,
# before Colab's own 600-second observation ceiling.
MIN_LONG_OBSERVATION_SECONDS = 240
COLAB_SOURCE_ROOT = "services/bayn/research/src"
UPLOAD_CHUNK, CHUNK_PAUSE_EVERY, CHUNK_PAUSE_SECONDS = 184320, 6, 5
RATE_LIMIT_DELAYS = (15, 30, 60)
CAPACITY = {"FAILED_PRECONDITION", "RESOURCE_EXHAUSTED", "RATE_LIMITED", "colab_runtime_limit_reached"}
UNCERTAIN = {
    "colab_upstream_error",
    "colab_upstream_timeout",
    "colab_runtime_creation_unconfirmed",
    "DEADLINE_EXCEEDED",
    "UNAVAILABLE",
    "colab_tool_error",
}
READBACK_CHUNK = 24 * 1024
RESULT_LIMIT = 8 * 1024 * 1024


class Execute(Protocol):
    async def __call__(self, code: str, *, long_running: bool = False) -> dict: ...


async def run_workload(
    workload: Callable[[Execute], Awaitable[dict]],
    call: ToolCall,
    *,
    specs: Sequence[tuple[str, str]] = SPECS,
    resume_runtime: str | None = None,
    sleep=asyncio.sleep,
    monotonic=time.monotonic,
) -> dict:
    async def retry(name: str, args: dict, *, reattach_until: float | None = None) -> dict:
        throttles, transient = iter(RATE_LIMIT_DELAYS), iter((1, 2, 4))
        unsure = False
        while True:
            sent_at = monotonic()
            try:
                return await call(name, args)
            except ColabFailure as failure:
                code = failure.code
                if name == "create_runtime" and unsure and code in CAPACITY:
                    raise ColabFailure("colab_runtime_creation_unconfirmed", code) from failure
                if (
                    reattach_until is not None
                    and code in UNCERTAIN
                    and monotonic() - sent_at >= MIN_LONG_OBSERVATION_SECONDS
                    and monotonic() < reattach_until
                ):
                    # The MCP observation expired. The upstream execution ID is
                    # still live; repeat the same request to attach, not rerun.
                    print(f"ALPHA-37 reattaching to the same CUDA execution after {code}", flush=True)
                    transient = iter((1, 2, 4))
                    continue
                if code == "RATE_LIMITED":
                    delay = next(throttles, None)
                elif code in UNCERTAIN or code == "colab_runtime_count_unavailable":
                    unsure = True
                    delay = next(transient, None)
                else:
                    raise
                if delay is None:
                    if name == "create_runtime" and unsure:
                        raise ColabFailure("colab_runtime_creation_unconfirmed", code) from failure
                    raise
                print(f"ALPHA-37 {name}: {code}; retrying the same request in {delay}s", flush=True)
                await sleep(delay)

    async def attempt_gpu(spec: dict, existing: str | None = None) -> tuple[dict, str | None]:
        accelerator, shape = spec["accelerator"], spec["shape"]
        expires = int(time.time()) + LEASE_MINUTES * 60
        rid = f"bayn-exp-{expires}-{uuid.uuid4().hex[:16]}"
        if existing is not None:
            match = re.search(r"(bayn-exp-(\d+)-[0-9a-f]{16})$", existing)
            if match is None or not RUNTIME.fullmatch(existing):
                raise ColabFailure("colab_resume_name_invalid")
            rid, expires = match[1], int(match[2])
        reattach_until = monotonic() + expires - time.time() - 3 * 60
        runtime, session = existing, None
        rejected = None
        cleanup = {}
        if existing is None:
            print(f"ALPHA-37 requesting {accelerator} {shape} for {LEASE_MINUTES} minutes", flush=True)
        else:
            print(f"ALPHA-37 reattaching to owned {accelerator} {shape} lease without reallocating", flush=True)

        def owned(name: str) -> bool:
            return bool(RUNTIME.fullmatch(name) and name.endswith((f"/{rid}", f"-{rid}")))

        async def finalize():
            session_error = None
            if session is not None:
                try:
                    await retry("delete_session", {"name": session})
                    cleanup["delete_session"] = "acknowledged"
                except ColabFailure as failure:
                    if failure.code != "NOT_FOUND":
                        session_error = failure
                    cleanup["delete_session"] = failure.code
            if runtime is not None:
                await retry("delete_runtime", {"name": runtime, "allowMissing": True})
                cleanup["delete_runtime"] = "acknowledged"
            for attempt in range(5):
                names = _list_names(await retry("list_runtimes", {}))
                if not names:
                    cleanup["runtimes_after_cleanup"] = names
                    print(f"ALPHA-37 cleanup: {cleanup}", flush=True)
                    if session_error is not None:
                        raise session_error
                    return
                for name in names:
                    if owned(name):
                        await retry("delete_runtime", {"name": name, "allowMissing": True})
                        cleanup["delete_runtime"] = "acknowledged"
                await sleep(0.5 * 2**attempt)
            raise ColabFailure("colab_cleanup_unconfirmed", f"owned lease {runtime or rid}; list not empty")

        try:
            try:
                assigned = (
                    {"name": existing, "runtimeSpec": spec}
                    if existing is not None
                    else await retry(
                        "create_runtime",
                        {
                            "runtime": {"runtimeSpec": spec},
                            "runtimeId": rid,
                            "requestId": str(uuid.uuid4()),
                        },
                    )
                )
            except ColabFailure as failure:
                if failure.code not in CAPACITY:
                    raise
                rejected = failure.code
            else:
                candidate = assigned.get("name")
                if not isinstance(candidate, str) or not owned(candidate):
                    raise ColabFailure("colab_runtime_response_invalid")
                runtime = candidate
                if assigned.get("runtimeSpec", spec) != spec:
                    raise ColabFailure("colab_runtime_spec_mismatch")
                session = runtime + "/sessions/alpha37"
                if existing is None:
                    opened = await retry("create_session", {"parent": runtime, "sessionId": "alpha37"})
                    if opened.get("name") != session:
                        raise ColabFailure("colab_session_response_invalid")
                else:
                    opened = (await retry("list_sessions", {"parent": runtime})).get("sessions", [])
                    if opened != [{"name": session}]:
                        raise ColabFailure("colab_resume_session_mismatch")

                async def execute(code: str, *, long_running: bool = False) -> dict:
                    response = await retry(
                        "execute_code",
                        {
                            "session": session,
                            "executionId": str(uuid.uuid4()),
                            "code": code,
                        },
                        reattach_until=reattach_until if long_running else None,
                    )
                    error = response.get("executionError")
                    if response.get("outputTruncated"):
                        raise ColabFailure("colab_output_truncated")
                    if error:
                        msg = error.get("name", "") if isinstance(error, dict) else ""
                        raise ColabFailure("colab_execution_failed", msg)
                    return response

                result = await workload(execute)
        finally:
            task = asyncio.create_task(finalize())
            try:
                await asyncio.shield(task)
            except asyncio.CancelledError:
                await task
                raise
            except ColabFailure as failure:
                raise ColabFailure("colab_cleanup_unconfirmed", f"{runtime or rid}: {failure.code}") from failure
        if rejected is not None:
            return cleanup, rejected
        return {**result, **cleanup}, None

    active = _list_names(await retry("list_runtimes", {}))
    if resume_runtime is not None:
        if active != [resume_runtime]:
            raise ColabFailure("colab_resume_owned_inventory_mismatch")
        assigned = await retry("get_runtime", {"name": resume_runtime})
        spec = assigned.get("runtimeSpec", {})
        if (
            assigned.get("name") != resume_runtime
            or spec.get("variant") != "VARIANT_GPU"
            or (spec.get("accelerator"), spec.get("shape")) not in specs
        ):
            raise ColabFailure("colab_resume_runtime_spec_mismatch")
        result, rejected = await attempt_gpu(spec, existing=resume_runtime)
        if rejected:
            raise ColabFailure("colab_resume_failed", rejected)
        return {
            **result,
            "runtime_spec": spec,
            "lease_minutes": LEASE_MINUTES,
            "prior_attempts": [],
            "resumed_transfer": True,
        }
    if active:
        raise ColabFailure("colab_runtimes_active", "reconcile existing owned runtimes before starting ALPHA-37")
    eligibility = (await retry("list_runtime_specs", {})).get("runtimeSpecs")
    if not isinstance(eligibility, list) or not all(isinstance(row, dict) for row in eligibility):
        raise ColabFailure("colab_runtime_specs_invalid")
    attempts = []
    for accelerator, shape in specs:
        spec = {"accelerator": accelerator, "shape": shape, "variant": "VARIANT_GPU"}
        if not any(row.get("eligible") is True and row.get("key") == spec for row in eligibility):
            attempts.append({**spec, "status": "ineligible"})
            continue
        if any(row["status"] in CAPACITY for row in attempts):
            await sleep(3)
        result, rejected = await attempt_gpu(spec)
        if rejected is not None:
            attempts.append({**spec, "status": rejected})
            print(f"ALPHA-37 {accelerator} {shape} allocation rejected: {rejected}", flush=True)
            continue
        return {**result, "runtime_spec": spec, "lease_minutes": LEASE_MINUTES, "prior_attempts": attempts}
    raise ColabFailure("colab_accelerator_unavailable", json.dumps(attempts))


async def run_bridge(
    payload: Payload,
    output: Path,
    *,
    specs=SPECS,
    resume_runtime: str | None = None,
    uploaded: int = 0,
    recover_result: bool = False,
) -> dict:
    if not 0 <= uploaded < payload.chunk_count or (uploaded and resume_runtime is None):
        raise ValueError("provide the number of acknowledged slices for the exact owned lease")
    if recover_result and (not resume_runtime or uploaded):
        raise ValueError("result recovery requires the exact owned lease and does not use upload slices")

    async def launch(execute: Execute) -> dict:
        if uploaded:
            size = uploaded * UPLOAD_CHUNK
            prefix = hashlib.sha256(payload.packed[:size]).hexdigest()
            await execute(f"""
import hashlib
from pathlib import Path
if 'worker_result' in globals():
    raise ValueError('CUDA already ran; reconcile its execution, not its upload')
resume_target = Path({payload.remote_path!r})
for partial in Path('/tmp').glob('bayn-*.zip'):
    with partial.open('rb') as stream:
        data = stream.read({size})
    if hashlib.sha256(data).hexdigest() == {prefix!r}:
        resume_target.write_bytes(data)
        break
else:
    raise ValueError('acknowledged upload prefix did not match the admitted payload')
""")
            print(f"ALPHA-37 verified and resumed {uploaded}/{payload.chunk_count} owned upload slices", flush=True)
        for i, chunk in enumerate(payload.chunks(), start=1):
            if i <= uploaded:
                continue
            await execute(chunk)
            if i < payload.chunk_count and i % CHUNK_PAUSE_EVERY == 0:
                print(f"ALPHA-37 uploaded {i}/{payload.chunk_count} verified slices", flush=True)
                await asyncio.sleep(CHUNK_PAUSE_SECONDS)
        print("ALPHA-37 submitted one persistent CUDA execution for all fits, folds and bootstrap draws", flush=True)
        response = await execute(
            f"""
import hashlib, importlib.util, json, os, subprocess, sys, tempfile, zipfile
from base64 import b64encode
from pathlib import Path
if 'worker_result' not in globals():
    bundle = Path({payload.remote_path!r})
    if hashlib.sha256(bundle.read_bytes()).hexdigest() != {payload.sha256!r}:
        raise ValueError('bundle digest mismatch')
    base = Path(tempfile.mkdtemp(prefix='bayn-alpha37-'))
    with zipfile.ZipFile(bundle) as package:
        package.extractall(base)
    if importlib.util.find_spec('psycopg') is None:
        pip = [sys.executable, '-m', 'pip', 'install', '-q', 'psycopg[binary]==3.3.2']
        subprocess.run(pip, check=True, timeout=120)
    log = base / 'gpu.log'
    with log.open('xb') as output:
        try:
            finished = subprocess.run(
                [sys.executable, '-u', '-m', 'bayn_research.experiments.alpha37_cuda', str(base)],
                cwd=base, stdout=output, stderr=subprocess.STDOUT, timeout={MAX_WORKER_SECONDS},
                env={{**os.environ, 'PYTHONPATH': str(base / {COLAB_SOURCE_ROOT!r}),
                      'CUBLAS_WORKSPACE_CONFIG': ':4096:8'}},
            )
            worker_result = {{'exit_code': finished.returncode}}
        except subprocess.TimeoutExpired:
            worker_result = {{'exit_code': 124, 'error': 'CUDA worker reached its lease reserve'}}
    bundle.unlink()
    if worker_result['exit_code'] == 0:
        evidence = base / 'evidence.zip'
        with evidence.open('rb') as stream:
            digest = hashlib.file_digest(stream, 'sha256').hexdigest()
        worker_result.update(bytes=evidence.stat().st_size, sha256=digest)
    else:
        worker_result['lines'] = log.read_text().splitlines()[-8:]
print(json.dumps(worker_result))
""",
            long_running=True,
        )
        return json.loads(response["stdout"])

    async def workload(execute: Execute) -> dict:
        if recover_result:
            response = await execute(
                """
import json
from base64 import b64encode
if 'worker_result' not in globals():
    raise ValueError('no CUDA result in this kernel; do not start another execution')
evidence = base / 'evidence.zip'
print(json.dumps({**worker_result, 'bundle_sha256': bundle.stem.removeprefix('bayn-')}))
""",
                long_running=True,
            )
            metadata = json.loads(response["stdout"])
        else:
            metadata = await launch(execute)
        if metadata["exit_code"] != 0:
            raise ColabFailure("colab_alpha37_execution_failed", "\n".join(metadata["lines"]))
        size, expected = metadata["bytes"], metadata["sha256"]
        if type(size) is not int or not 0 < size <= RESULT_LIMIT or not re.fullmatch(r"[0-9a-f]{64}", expected):
            raise ColabFailure("colab_alpha37_evidence_metadata_invalid")
        partial = output.with_suffix(".partial")
        digest = hashlib.sha256()
        with partial.open("xb") as stream:
            i, offset, read_size = 0, 0, READBACK_CHUNK
            while offset < size:
                try:
                    part = await execute(f"""
with evidence.open('rb') as stream:
    stream.seek({offset})
    print(b64encode(stream.read({read_size})).decode('ascii'))
""")
                except ColabFailure as error:
                    if error.code != "colab_output_truncated" or read_size == 9_000:
                        raise
                    read_size = 9_000
                    continue
                raw = base64.b64decode(part["stdout"].strip(), validate=True)
                if len(raw) != min(size - offset, read_size):
                    raise ColabFailure("colab_alpha37_readback_length_mismatch")
                digest.update(raw)
                stream.write(raw)
                i += 1
                offset += len(raw)
                if i % CHUNK_PAUSE_EVERY == 0 and offset < size:
                    await asyncio.sleep(CHUNK_PAUSE_SECONDS)
        if digest.hexdigest() != expected:
            raise ColabFailure("colab_alpha37_readback_sha256_mismatch")
        partial.rename(output)
        return {
            "evidence_sha256": expected,
            "evidence_bytes": size,
            "bundle_sha256": metadata["bundle_sha256"] if recover_result else payload.sha256,
            "chunk_bytes": UPLOAD_CHUNK,
            "chunk_pause_every": CHUNK_PAUSE_EVERY,
            "chunk_pause_seconds": CHUNK_PAUSE_SECONDS,
            "upload_chunks": payload.chunk_count,
            "recovered_result": recover_result,
        }

    if output.exists() or output.with_suffix(".partial").exists():
        raise ValueError("use a new ALPHA-37 evidence path")
    bridge = StdioServerParameters(command="/usr/local/bin/colab-mcp-bridge", env=dict(os.environ))
    receipt, failure = None, None
    async with stdio_client(bridge) as (r, w), ClientSession(r, w) as client:

        async def call(name, args):
            try:
                response = await client.call_tool(name, args, read_timeout_seconds=timedelta(seconds=665))
            except McpError as error:
                if error.error.code == 408:
                    raise ColabFailure("DEADLINE_EXCEEDED") from None
                raise _mcp_failure(error) from None
            data = response.structuredContent
            if data is None and len(response.content) == 1 and response.content[0].type == "text":
                value = response.content[0].text
                try:
                    data = json.loads(value)
                except ValueError:
                    if response.isError:
                        raise ColabFailure(_colab_status(value)) from None
            if response.isError:
                message = str(data) if data is not None else str(response.content)
                code = _colab_status(message)
                reason = "upstream: Precondition check failed" if "precondition check failed" in message.lower() else ""
                raise ColabFailure(code, reason)
            if not isinstance(data, dict):
                raise ColabFailure("colab_tool_response_invalid")
            return data

        await client.initialize()
        loop = asyncio.get_running_loop()
        owner = asyncio.current_task()
        if owner is None:
            raise RuntimeError("Colab lease must have an owner task")
        loop.add_signal_handler(signal.SIGTERM, owner.cancel)
        try:
            while receipt is None:
                try:
                    receipt = await run_workload(workload, call, specs=specs, resume_runtime=resume_runtime)
                except ColabFailure as error:
                    if error.code != "colab_accelerator_unavailable":
                        raise
                    print(
                        f"ALPHA-37 no GPU assigned; retrying the ordered specs in {CAPACITY_ROUND_PAUSE}s", flush=True
                    )
                    await asyncio.sleep(CAPACITY_ROUND_PAUSE)
        except asyncio.CancelledError:
            owner.uncancel()
            failure = ColabFailure("colab_interrupted")
        except (ColabFailure, OSError, ValueError) as error:
            failure = error
        finally:
            loop.remove_signal_handler(signal.SIGTERM)
    if failure is not None:
        raise failure
    if receipt is None:
        raise ColabFailure("colab_missing_receipt")
    return receipt
