"""Lease exactly one owned Colab session; retry only idempotent tool requests."""

from __future__ import annotations

import asyncio
import json
import os
import random
import signal
import sys
import time
import uuid
from collections.abc import Awaitable, Callable
from datetime import timedelta
from http import HTTPStatus
from time import monotonic

from mcp import ClientSession, StdioServerParameters
from mcp.client.stdio import stdio_client
from mcp.shared.exceptions import McpError

from bayn_research.playground.colab_runner import (
    ALLOCATION_REJECTIONS,
    RUNTIME,
    ColabFailure,
    ToolCall,
    Workload,
    _colab_status,
    _list_names,
    _mcp_failure,
)

PREFERENCES = (
    ("H100", "SHAPE_STANDARD"),
    ("G4", "SHAPE_STANDARD"),
    ("A100", "SHAPE_HIGHMEM"),
    ("A100", "SHAPE_STANDARD"),
    ("L4", "SHAPE_STANDARD"),
    ("T4", "SHAPE_HIGHMEM"),
    ("T4", "SHAPE_STANDARD"),
)
TERMINAL_ALLOCATION = {*ALLOCATION_REJECTIONS, "colab_accelerator_unavailable", "colab_capacity_rejected"}
OBSERVATION_FAILURES = {
    "DEADLINE_EXCEEDED",
    "UNAVAILABLE",
    "colab_upstream_timeout",
    "colab_runtime_creation_unconfirmed",
}
LEASE_MINUTES = 60
CREATE_INTERVAL = 60
CAPACITY_PAUSE = 120
CAPACITY_WAIT = {"RATE_LIMITED", "colab_runtime_limit_reached"}


def device_matches(accelerator: str, device: str) -> bool:
    expected = ("RTX PRO 6000", "BLACKWELL") if accelerator == "G4" else (accelerator,)
    return all(label in device.upper() for label in expected)


async def bridge(workload: Workload, attempts: list[dict]) -> dict:
    server = StdioServerParameters(command="/usr/local/bin/colab-mcp-bridge", env=dict(os.environ))
    failure = None
    receipt = None
    async with stdio_client(server) as (receive, send), ClientSession(receive, send) as session:

        async def call(name: str, args: dict) -> dict:
            try:
                response = await session.call_tool(name, args, read_timeout_seconds=timedelta(seconds=665))
            except McpError as exc:
                if exc.error.code == HTTPStatus.REQUEST_TIMEOUT:
                    raise ColabFailure("DEADLINE_EXCEEDED") from None
                raise _mcp_failure(exc) from None
            data = response.structuredContent
            if data is None and len(response.content) == 1 and response.content[0].type == "text":
                try:
                    data = json.loads(response.content[0].text)
                except ValueError:
                    if response.isError:
                        raise ColabFailure(_colab_status(response.content[0].text)) from None
            if response.isError:
                raise ColabFailure(_colab_status(str(data)))
            if not isinstance(data, dict):
                raise ColabFailure("colab_response_invalid", name)
            return data

        loop = asyncio.get_running_loop()
        task = asyncio.current_task()
        if task is None:
            raise RuntimeError("Colab GPU work requires an owned task")
        loop.add_signal_handler(signal.SIGTERM, task.cancel)
        try:
            await session.initialize()
            receipt = await run(workload, call, attempts, lease_minutes=LEASE_MINUTES)
        except (Exception, asyncio.CancelledError) as exc:
            # Exit the MCP SDK task groups normally after the lease finalizer finishes.
            failure = exc
        finally:
            loop.remove_signal_handler(signal.SIGTERM)
    if failure is not None:
        raise failure
    if receipt is None:
        raise ColabFailure("colab_receipt_missing")
    return receipt


async def run(workload: Workload, call: ToolCall, attempts: list[dict], *, lease_minutes: int) -> dict:
    next_create = 0.0

    async def pace_create() -> None:
        nonlocal next_create
        delay = next_create - monotonic()
        if delay > 0:
            await asyncio.sleep(delay)
        next_create = monotonic() + CREATE_INTERVAL

    async def retry(tool: str, args: dict) -> dict:
        throttles = iter((15, 30, 60))
        detached = 0
        while True:
            try:
                return await call(tool, args)
            except ColabFailure as exc:
                if tool == "create_runtime" and detached and exc.code in TERMINAL_ALLOCATION | CAPACITY_WAIT:
                    raise ColabFailure("colab_runtime_creation_unconfirmed") from exc
                if tool == "create_runtime" and exc.code in CAPACITY_WAIT:
                    # The request was not admitted. Give the highest tier a fresh attempt next round.
                    raise
                if exc.code == "RATE_LIMITED" or (
                    tool == "execute_code" and exc.code in {"RESOURCE_EXHAUSTED", "colab_upstream_error"}
                ):
                    delay = next(throttles, None)
                    if delay is None:
                        raise
                    await asyncio.sleep(random.uniform(0.8, 1.2) * delay)
                elif exc.code in OBSERVATION_FAILURES and detached < (5 if tool == "execute_code" else 2):
                    detached += 1
                    if tool == "create_runtime":
                        await pace_create()
                    else:
                        if tool == "execute_code":
                            print("ALPHA-38 reattaching to the same Colab execution", file=sys.stderr, flush=True)
                        await asyncio.sleep(1)
                else:
                    raise

    round_number = 0
    while True:
        round_number += 1
        receipt = await _round(workload, retry, pace_create, attempts, lease_minutes, round_number)
        if receipt is not None:
            return receipt
        print(
            f"ALPHA-38 round {round_number}: no capacity; retrying highest eligible after {CAPACITY_PAUSE}s",
            file=sys.stderr,
            flush=True,
        )
        await asyncio.sleep(CAPACITY_PAUSE)


async def _round(
    workload: Workload,
    retry: ToolCall,
    pace_create: Callable[[], Awaitable[None]],
    attempts: list[dict],
    lease_minutes: int,
    round_number: int,
) -> dict | None:
    if _list_names(await retry("list_runtimes", {})):
        raise ColabFailure("colab_runtimes_active", "an owned runtime is still allocated; reconcile it first")
    rows = (await retry("list_runtime_specs", {})).get("runtimeSpecs")
    if not isinstance(rows, list) or not all(isinstance(row, dict) for row in rows):
        raise ColabFailure("colab_runtime_specs_invalid")
    eligible = False
    for accelerator, shape in PREFERENCES:
        spec = {"accelerator": accelerator, "shape": shape, "variant": "VARIANT_GPU"}
        state = {
            "round": round_number,
            "spec": spec,
            "eligible": any(row.get("key") == spec and row.get("eligible") is True for row in rows),
        }
        attempts.append(state)
        if not state["eligible"]:
            continue
        eligible = True
        await pace_create()
        rid = f"bayn-exp-{int(time.time()) + lease_minutes * 60}-{uuid.uuid4().hex[:16]}"
        create = {"runtime": {"runtimeSpec": spec}, "runtimeId": rid, "requestId": str(uuid.uuid4())}
        state["requested_runtime_id"] = rid
        runtime, kernel = None, None
        print(f"ALPHA-38 requesting {accelerator}/{shape} ({lease_minutes}m)", file=sys.stderr, flush=True)

        async def cleanup(runtime: str | None, kernel: str | None, rid: str, state: dict) -> None:
            session_error = None
            if kernel:
                try:
                    await retry("delete_session", {"name": kernel})
                    state["delete_session"] = "confirmed"
                except ColabFailure as exc:
                    session_error = exc
                    state["delete_session"] = exc.code
            if runtime:
                await retry("delete_runtime", {"name": runtime, "allowMissing": True})
                state["delete_runtime"] = "confirmed"
            for attempt in range(5):
                names = _list_names(await retry("list_runtimes", {}))
                state["runtimes_after_cleanup"] = names
                if not names:
                    if session_error:
                        raise session_error
                    return
                for name in names:
                    if name.endswith(("/" + rid, "-" + rid)):
                        await retry("delete_runtime", {"name": name, "allowMissing": True})
                        state["delete_runtime"] = "confirmed"
                await asyncio.sleep(0.5 * 2**attempt)
            raise ColabFailure("colab_runtime_still_listed")

        try:
            try:
                info = await retry("create_runtime", create)
            except ColabFailure as exc:
                state["allocation_error"] = exc.code
                print(f"ALPHA-38 {accelerator}/{shape}: {exc.code}", file=sys.stderr, flush=True)
                if exc.code in CAPACITY_WAIT:
                    return None
                if exc.code not in TERMINAL_ALLOCATION:
                    raise
                continue
            candidate = info.get("name")
            if (
                not isinstance(candidate, str)
                or not RUNTIME.fullmatch(candidate)
                or not candidate.endswith(("/" + rid, "-" + rid))
            ):
                raise ColabFailure("colab_runtime_response_invalid")
            runtime = candidate
            state["runtime"] = runtime
            expected = runtime + "/sessions/alpha38"
            opened = await retry("create_session", {"parent": runtime, "sessionId": "alpha38"})
            if opened.get("name") != expected:
                raise ColabFailure("colab_session_response_invalid")
            kernel = expected

            async def execute(code: str, *, session_name: str = expected) -> dict:
                result = await retry(
                    "execute_code", {"session": session_name, "executionId": str(uuid.uuid4()), "code": code}
                )
                error = result.get("executionError")
                if error:
                    raise ColabFailure("colab_execution_failed", str(error)[:2_000])
                if result.get("outputTruncated"):
                    raise ColabFailure("colab_output_truncated")
                return result

            device = json.loads(
                (
                    await execute(
                        "import os, json; os.environ['CUBLAS_WORKSPACE_CONFIG']=':4096:8'\n"
                        "import torch\n"
                        "if not torch.cuda.is_available(): raise RuntimeError('ALPHA-38 requires CUDA')\n"
                        "print(json.dumps(torch.cuda.get_device_name()))"
                    )
                )["stdout"]
                .strip()
                .splitlines()[-1]
            )
            if not device_matches(accelerator, device):
                raise ColabFailure("colab_wrong_accelerator", f"{accelerator}: {device}")
            receipt = await workload(execute)
        finally:
            cleanup_task = asyncio.create_task(cleanup(runtime, kernel, rid, state))
            try:
                await asyncio.shield(cleanup_task)
            except asyncio.CancelledError:
                await cleanup_task
                raise
            except ColabFailure as exc:
                raise ColabFailure("colab_cleanup_unconfirmed", f"{runtime or rid}; {exc.code}") from exc
        if state.get("delete_session") != "confirmed" or state.get("runtimes_after_cleanup") != []:
            raise ColabFailure("colab_cleanup_unconfirmed")
        return {**receipt, "runtime_spec": spec, "lease_minutes": lease_minutes, "runtimes_after_cleanup": []}
    if not eligible:
        raise ColabFailure("colab_accelerator_unavailable", "no registered GPU specifications are eligible")
    return None
