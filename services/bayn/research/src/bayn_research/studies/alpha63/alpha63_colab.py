"""Run one registered CUDA workload across reconnectable, scoped Colab calls."""

from __future__ import annotations

import asyncio
import base64
import hashlib
import json
import os
import signal
from datetime import timedelta
from itertools import product
from time import monotonic

from mcp import ClientSession, StdioServerParameters
from mcp.client.stdio import stdio_client
from mcp.shared.exceptions import McpError

from bayn_research.experiments.run_alpha42 import PAGE_BYTES, allocate
from bayn_research.experiments.run_alpha44 import STATUS, accept_readback, launcher
from bayn_research.playground.colab_runner import (
    AUTO_ACCELERATORS,
    AUTO_SHAPES,
    CHUNK_BYTES,
    ColabFailure,
    _colab_status,
    _mcp_failure,
)

RECONNECTABLE = {"create_session", "delete_session", "delete_runtime", "list_runtimes", "list_runtime_specs"}


async def resume_execution(call, name, args, *, sleep=asyncio.sleep):
    """Reattach an ambiguous execute response without allocating a second runtime."""
    delays = iter((15, 30, 60))
    while True:
        try:
            return await call(name, args)
        except ColabFailure as error:
            if name != "execute_code" or error.code != "colab_tool_error" or (delay := next(delays, None)) is None:
                raise
            print(
                f"Colab returned an opaque execute error; reattaching to the same execution after {delay}s", flush=True
            )
            await sleep(delay)


async def bridge_request(server, name, args):
    # The remote kernel is addressed by session and execution IDs, not by this
    # bridge process. Use a fresh connection so a rollout cannot strand cleanup.
    failure, reply = None, None
    try:
        async with stdio_client(server) as (reader, writer), ClientSession(reader, writer) as session:
            try:
                await session.initialize()
                reply = await session.call_tool(name, args, read_timeout_seconds=timedelta(seconds=665))
            except McpError as error:
                failure = _mcp_failure(error)
                if error.error.message == "Connection closed":
                    failure = ColabFailure("colab_upstream_error", name)
            except (EOFError, OSError, TimeoutError):
                failure = ColabFailure("colab_upstream_error", name)
    except* (EOFError, OSError, TimeoutError):
        failure = ColabFailure("colab_upstream_error", name)

    if reply is not None and reply.isError:
        failure = ColabFailure(_colab_status(str(reply.structuredContent or reply.content)))
    if failure:
        if name in RECONNECTABLE and failure.code == "colab_tool_error":
            raise ColabFailure("colab_upstream_error", name) from None
        raise failure from None
    if reply is None:
        raise ColabFailure("colab_tool_response_invalid")
    data = reply.structuredContent
    if data is None and len(reply.content) == 1 and reply.content[0].type == "text":
        data = json.loads(reply.content[0].text)
    if not isinstance(data, dict):
        raise ColabFailure("colab_tool_response_invalid")
    if name == "execute_code" and (error := data.get("executionError")):
        raise ColabFailure("colab_execution_failed", f"{error.get('name')}: {error.get('value')}")
    if name == "execute_code" and data.get("outputTruncated"):
        raise ColabFailure("colab_output_truncated")
    return data


async def read_result(execute, status, *, page_bytes, max_bytes):
    size, digest = status["bytes"], status["sha256"]
    if type(size) is not int or not 0 < size < max_bytes:
        raise ColabFailure("colab_receipt_invalid", "result ZIP size")
    raw = bytearray()
    while (offset := len(raw)) < size:
        try:
            reply = await execute(
                "from base64 import b64encode\n"
                "with (study_root / 'result.zip').open('rb') as f:\n"
                f"    _ = f.seek({offset})\n"
                f"    page = b64encode(f.read({page_bytes})).decode('ascii')\n"
                "    for i in range(0, len(page), 16384): print(page[i:i+16384])\n"
            )
        except ColabFailure as error:
            if error.code != "colab_output_truncated" or page_bytes <= PAGE_BYTES:
                raise
            page_bytes = max(PAGE_BYTES, page_bytes * 3 // 5)
            continue
        chunk = base64.b64decode("".join(reply["stdout"].splitlines()), validate=True)
        if len(chunk) != min(page_bytes, size - offset):
            raise ColabFailure("colab_receipt_invalid", "readback page length")
        raw.extend(chunk)
    if hashlib.sha256(raw).hexdigest() != digest:
        raise ColabFailure("colab_receipt_invalid", "readback SHA-256")
    return bytes(raw)


async def run_colab(payload, binding, members, output, *, study, sleep=asyncio.sleep, request=bridge_request):
    spool = output.with_name(output.name + ".verified-readback")
    if output.exists() or spool.exists():
        raise ValueError("existing ALPHA-63 output or verified readback; reconcile before allocating")
    manifest = {"binding": binding, "payload_sha256": payload.sha256}
    server = StdioServerParameters(command="/usr/local/bin/colab-mcp-bridge", env=dict(os.environ))

    async def call(name, args):
        async def send(method, params):
            return await request(server, method, params)

        return await resume_execution(send, name, args, sleep=sleep)

    async def work(execute):
        for index, cell in enumerate(payload.chunks(), 1):
            await execute(cell)
            if index % 6 == 0 or index == payload.chunk_count:
                print(f"Uploaded {index}/{payload.chunk_count} verified dev chunks", flush=True)
        pid = json.loads((await execute(launcher(payload, binding, members, study)))["stdout"])["pid"]
        if type(pid) is not int or pid <= 0:
            raise ColabFailure("colab_receipt_invalid", "detached worker PID")
        print(f"Detached ALPHA-63 worker PID {pid}; polling at 60s", flush=True)
        previous = None
        while True:
            await sleep(60)
            status = json.loads((await execute(STATUS))["stdout"])
            if status["returncode"] == 0:
                break
            if status["returncode"] is not None:
                raise ColabFailure(
                    "colab_execution_failed", f"worker exited {status['returncode']}: {status['progress']}"
                )
            if status["progress"] != previous:
                print(status["progress"], flush=True)
                previous = status["progress"]

        started = monotonic()
        raw = await read_result(execute, status, page_bytes=study.result_page_bytes, max_bytes=study.max_result_bytes)
        verified = {
            "payload_sha256": payload.sha256,
            "result_sha256": status["sha256"],
            "result_bytes": len(raw),
            "download_seconds": round(monotonic() - started, 3),
            "chunk_bytes": CHUNK_BYTES,
            "worker_pid": pid,
            "poll_seconds": 60,
        }
        # Keep the exact checked bytes even if the subsequent cleanup acknowledgement fails.
        spool.mkdir(mode=0o700)
        (spool / "result.zip").write_bytes(raw)
        (spool / "manifest.json").write_text(json.dumps(manifest), encoding="utf-8")
        (spool / "readback.json").write_text(json.dumps(verified), encoding="utf-8")
        return verified

    loop, task = asyncio.get_running_loop(), asyncio.current_task()
    if task is None:
        raise RuntimeError("Colab transport has no owning task")
    loop.add_signal_handler(signal.SIGTERM, task.cancel)
    try:
        receipt = await allocate(
            work,
            call,
            sleep=sleep,
            courtesy_seconds=study.slot_wait_seconds,
            allowed_specs=set(product(AUTO_ACCELERATORS, AUTO_SHAPES)),
            max_wait_seconds=study.max_wait_seconds,
        )
    except asyncio.CancelledError:
        raise ColabFailure("colab_interrupted") from None
    finally:
        loop.remove_signal_handler(signal.SIGTERM)
    admitted = accept_readback((spool / "result.zip").read_bytes(), manifest, receipt, output, study=study)
    for name in ("result.zip", "manifest.json", "readback.json"):
        (spool / name).unlink()
    spool.rmdir()
    return admitted
