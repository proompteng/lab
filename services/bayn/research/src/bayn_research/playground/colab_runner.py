"""Chunked, digest-bound Colab transport with one scoped runtime and verified cleanup."""

from __future__ import annotations

import asyncio
import base64
import hashlib
import io
import json
import os
import re
import signal
import time
import uuid
import zipfile
from collections.abc import Awaitable, Callable, Iterator
from contextlib import suppress
from dataclasses import dataclass
from datetime import timedelta
from itertools import chain
from pathlib import Path

from mcp import ClientSession, StdioServerParameters
from mcp.client.stdio import stdio_client
from mcp.shared.exceptions import McpError

from bayn_research.data.dev_cube import CANONICAL_DEV_CUTOFF
from bayn_research.playground.dev_pack import DAILY_KEYS, DevPack, load_daily

CHUNK_BYTES = 96 * 1024  # Base64 + JSON stays below the gateway's 256 KiB request ceiling.
MAX_CHUNK_BYTES = 160 * 1024
LEASE_SECONDS = 30 * 60
MAX_ARCHIVE_BYTES = 32 * 1024 * 1024
MAX_PROGRAM_BYTES = 128 * 1024
ToolCall = Callable[[str, dict], Awaitable[dict]]
Execute = Callable[[str], Awaitable[dict]]
Workload = Callable[[Execute], Awaitable[dict]]
RUNTIME = re.compile(r"runtimes/[a-z0-9][a-z0-9-]{0,62}")
SMOKE_PROGRAM = """\
def run(daily, device):
    import torch
    close = torch.as_tensor(daily["equity_bars"][..., 3].copy(), dtype=torch.float64, device=device)
    returns = torch.diff(close, dim=0) / close[:-1]
    features = returns.flatten().repeat((1024 * 1024 + returns.numel() - 1) // returns.numel())
    matrix = features[:1024 * 1024].reshape(1024, 1024)
    return matrix @ matrix.T
"""


class ColabFailure(RuntimeError):
    def __init__(self, code: str, message: str = "") -> None:
        self.code = code
        super().__init__(f"{code}: {message}" if message else code)


@dataclass(frozen=True)
class Payload:
    packed: bytes
    sha256: str
    max_date: str
    repetitions: int

    @property
    def remote_path(self) -> str:
        return f"/tmp/bayn-{self.sha256}.zip"

    def chunks(self, *, chunk_bytes: int = CHUNK_BYTES) -> Iterator[str]:
        if not 0 < chunk_bytes <= MAX_CHUNK_BYTES:
            raise ValueError("invalid Colab chunk size")
        for start in range(0, len(self.packed), chunk_bytes):
            chunk = base64.b64encode(self.packed[start : start + chunk_bytes]).decode("ascii")
            # Absolute writes make a repeated execution safe even after a lost response.
            mode = "w+b" if start == 0 else "r+b"
            yield (
                "from base64 import b64decode\n"
                f"with open({self.remote_path!r}, {mode!r}) as f:\n"
                f"    f.seek({start})\n"
                f"    _ = f.write(b64decode({chunk!r}))\n"
            )

    def launcher(self) -> str:
        source = f"""\
import hashlib, io, zipfile
from datetime import date
from pathlib import Path
import numpy as np

raw = Path({self.remote_path!r}).read_bytes()
if hashlib.sha256(raw).hexdigest() != {self.sha256!r}:
    raise ValueError("Bayn dev payload SHA-256 mismatch")
with zipfile.ZipFile(io.BytesIO(raw)) as bundle:
    if sorted(bundle.namelist()) != ["daily.npz", "program.py", "worker.py"]:
        raise ValueError("unexpected Bayn payload members")
    with np.load(io.BytesIO(bundle.read("daily.npz")), allow_pickle=False) as daily:
        if sorted(daily.files) != {sorted(DAILY_KEYS)!r}:
            raise ValueError("unexpected Bayn daily members")
        def admit(value):
            if not isinstance(value, str) or date.fromisoformat(value).isoformat() != value:
                raise ValueError("invalid Bayn session date")
            if value > {CANONICAL_DEV_CUTOFF!r}:
                raise ValueError("Bayn dev cutoff exceeded")
            return value
        ends = []
        for key in ("equity_dates", "crypto_dates"):
            days = daily[key]
            if days.ndim != 1 or days.dtype.kind != "U" or not len(days):
                raise ValueError("invalid Bayn calendar")
            checked = [admit(day) for day in days]
            if checked != sorted(set(checked)):
                raise ValueError("unordered Bayn calendar")
            ends.append(checked[-1])
        if admit(daily["max_date"].item()) != max(ends) or max(ends) != {self.max_date!r}:
            raise ValueError("Bayn max_date differs from the verified calendars")
        env = {{"__name__": "bayn_colab_worker"}}
        exec(compile(bundle.read("worker.py"), "bayn_colab_worker.py", "exec"), env)
        env["benchmark"](daily, bundle.read("program.py").decode("utf-8"), {self.repetitions}, {self.sha256!r})
"""
        if len(source.encode()) >= 3_000:
            raise ValueError("Colab launcher must fit in 3 KB")
        return source


def payload_for(pack: DevPack, program: str | None = None, *, repetitions: int = 3) -> Payload:
    source = (pack.path / "daily.npz").read_bytes()
    daily = load_daily(pack, payload=source)
    if program is None and pack.manifest["kind"] != "synthetic":
        raise ValueError("provide --program for a real dev pack; the built-in smoke requires --synthetic")
    program = SMOKE_PROGRAM if program is None else program
    if len(program.encode()) > MAX_PROGRAM_BYTES or not 1 <= repetitions <= 10:
        raise ValueError("Colab program must be <=128 KiB and request 1..10 timed repetitions")
    compile(program, "<colab-program>", "exec")
    packed = io.BytesIO()
    with zipfile.ZipFile(packed, "w") as bundle:
        # The verified NPZ is already compressed. Transfer its original bytes.
        bundle.writestr(zipfile.ZipInfo("daily.npz"), source)
        for name, data_bytes in (
            ("program.py", program.encode()),
            ("worker.py", Path(__file__).with_name("colab_payload.py").read_bytes()),
        ):
            entry = zipfile.ZipInfo(name)
            bundle.writestr(entry, data_bytes, compress_type=zipfile.ZIP_DEFLATED)
    raw = packed.getvalue()
    if len(raw) > MAX_ARCHIVE_BYTES:
        raise ValueError("Colab transfer exceeds the 32 MiB dev payload limit")
    return Payload(raw, hashlib.sha256(raw).hexdigest(), str(daily["max_date"].item()), repetitions)


def _colab_status(text: str) -> str:
    if re.search(r"\bHTTP 429\b", text):
        return "RATE_LIMITED"
    status = re.search(
        r"\b(colab_[a-z_]{1,64}|DEADLINE_EXCEEDED|UNAVAILABLE|RESOURCE_EXHAUSTED|FAILED_PRECONDITION|"
        r"PERMISSION_DENIED|NOT_FOUND|RATE_LIMITED)\b",
        text,
    )
    if status:
        return status[0]
    if re.search(
        r"precondition check failed|quota exceeded|usage limit|cannot assign|no available (?:gpu|runtime|backend)",
        text,
        re.I,
    ):
        return "FAILED_PRECONDITION"
    return "colab_tool_error"


def emit_payload(payload: Payload, directory: Path) -> dict:
    directory.mkdir(mode=0o700)
    transfers = []
    for index, code in enumerate(payload.chunks()):
        name = f"chunk-{index:04d}.py"
        (directory / name).write_text(code, encoding="ascii")
        transfers.append(name)
    launcher = payload.launcher()
    (directory / "launcher.py").write_text(launcher, encoding="ascii")
    receipt = {
        "payload_sha256": payload.sha256,
        "max_date": payload.max_date,
        "launcher": "launcher.py",
        "launcher_bytes": len(launcher.encode()),
        "chunks": transfers,
    }
    (directory / "manifest.json").write_text(json.dumps(receipt, indent=2) + "\n", encoding="ascii")
    return receipt


def _list_names(result: dict) -> list[str]:
    if set(result) - {"runtimes", "nextPageToken", "next_page_token", "unreachable"} or any(
        result.get(key) for key in ("nextPageToken", "next_page_token", "unreachable")
    ):
        raise ColabFailure("colab_runtime_list_incomplete")
    rows = result.get("runtimes", [])
    if not isinstance(rows, list) or not all(
        isinstance(row, dict) and isinstance(row.get("name"), str) and RUNTIME.fullmatch(row["name"]) for row in rows
    ):
        raise ColabFailure("colab_runtime_list_invalid")
    return [row["name"] for row in rows]


async def run_workload(
    workload: Workload,
    call: ToolCall,
    *,
    accelerator: str = "L4",
    sleep: Callable[[float], Awaitable[None]] = asyncio.sleep,
) -> dict:
    executes = 0

    async def retry(name: str, args: dict) -> dict:
        nonlocal executes
        delayed = 0
        for attempt in range(5):
            if name == "execute_code":
                if executes and executes % 6 == 0:
                    await sleep(12)
                executes += 1
            try:
                return await call(name, args)
            except ColabFailure as exc:
                if name == "execute_code" and exc.code in {
                    "colab_upstream_error",
                    "RATE_LIMITED",
                    "RESOURCE_EXHAUSTED",
                }:
                    if delayed == 3 or attempt == 4:
                        raise
                    await sleep(15 * 2**delayed)
                    delayed += 1
                    continue
                if name == "create_runtime" and exc.code in {"RATE_LIMITED", "RESOURCE_EXHAUSTED"}:
                    raise
                if (
                    exc.code
                    not in {
                        "colab_upstream_error",
                        "colab_upstream_timeout",
                        "colab_runtime_creation_unconfirmed",
                        "DEADLINE_EXCEEDED",
                        "UNAVAILABLE",
                        "RESOURCE_EXHAUSTED",
                    }
                    or attempt == 4
                ):
                    raise
                await sleep(0.5 * 2**attempt)
        raise RuntimeError("unreachable retry state")

    if _list_names(await retry("list_runtimes", {})):
        raise ColabFailure("colab_runtimes_active", "delete this AgentRun's earlier runtimes before starting another")
    spec = {"accelerator": accelerator, "shape": "SHAPE_STANDARD", "variant": "VARIANT_GPU"}
    specs = (await retry("list_runtime_specs", {})).get("runtimeSpecs", [])
    if not any(row.get("eligible") and row.get("key") == spec for row in specs):
        raise ColabFailure("colab_accelerator_unavailable", accelerator)
    # The gateway can expire this opt-in lease even if SIGKILL or eviction prevents the finalizer from running.
    runtime_id = f"bayn-exp-{int(time.time()) + LEASE_SECONDS}-{uuid.uuid4().hex[:16]}"
    request = {"runtime": {"runtimeSpec": spec}, "runtimeId": runtime_id, "requestId": str(uuid.uuid4())}
    runtime, session = None, None
    receipt = None

    async def cleanup() -> None:
        # Runtime deletion also terminates a session whose explicit deletion failed.
        if session:
            with suppress(ColabFailure):
                await retry("delete_session", {"name": session})
        if runtime:
            await retry("delete_runtime", {"name": runtime, "allowMissing": True})
        for attempt in range(5):
            names = _list_names(await retry("list_runtimes", {}))
            if not names:
                return
            for name in names:
                if name == runtime or name.endswith("/" + runtime_id) or name.endswith("-" + runtime_id):
                    await retry("delete_runtime", {"name": name, "allowMissing": True})
            await sleep(0.5 * 2**attempt)
        if _list_names(await retry("list_runtimes", {})):
            raise ColabFailure(
                "colab_cleanup_unconfirmed", "list_runtimes is not empty; delete remaining owned runtime"
            )

    try:
        try:
            created = await retry("create_runtime", request)
        except ColabFailure as exc:
            if exc.code in {"FAILED_PRECONDITION", "RATE_LIMITED", "RESOURCE_EXHAUSTED", "colab_runtime_limit_reached"}:
                raise ColabFailure("colab_capacity_rejected", exc.code) from None
            raise
        candidate = created.get("name")
        if (
            not isinstance(candidate, str)
            or not RUNTIME.fullmatch(candidate)
            or not (candidate.endswith("/" + runtime_id) or candidate.endswith("-" + runtime_id))
        ):
            raise ColabFailure("colab_runtime_response_invalid")
        runtime = candidate
        session = runtime + "/sessions/bayn"
        opened = await retry("create_session", {"parent": runtime, "sessionId": "bayn"})
        if opened.get("name") != session:
            raise ColabFailure("colab_session_response_invalid")

        async def execute(code: str) -> dict:
            result = await retry("execute_code", {"session": session, "executionId": str(uuid.uuid4()), "code": code})
            error = result.get("executionError")
            if error or result.get("outputTruncated"):
                raise ColabFailure(
                    "colab_execution_failed", str(error.get("name", "")) if isinstance(error, dict) else ""
                )
            return result

        receipt = await workload(execute)
    finally:
        cleanup_task = asyncio.create_task(cleanup())
        try:
            await asyncio.shield(cleanup_task)
        except asyncio.CancelledError:
            await cleanup_task
            raise
        except ColabFailure as exc:
            raise ColabFailure("colab_cleanup_unconfirmed", f"{runtime or runtime_id}; {exc.code}") from None
    return {**receipt, "runtimes_after_cleanup": []}


def benchmark_workload(payload: Payload) -> Workload:
    async def benchmark(execute: Execute) -> dict:
        for code in chain(payload.chunks(), (payload.launcher(),)):
            result = await execute(code)
        out = result.get("stdout")
        if not isinstance(out, str) or not out.strip():
            raise ColabFailure("colab_receipt_missing")
        try:
            receipt = json.loads(out.strip().splitlines()[-1])
        except ValueError:
            raise ColabFailure("colab_receipt_invalid") from None
        if (
            not isinstance(receipt, dict)
            or receipt.get("schema") != "bayn.playground.colab-receipt.v1"
            or receipt.get("payload_sha256") != payload.sha256
            or receipt.get("max_date") != payload.max_date
            or receipt.get("parity_pass") is not True
        ):
            raise ColabFailure("colab_receipt_invalid")
        return receipt

    return benchmark


async def run_payload(
    payload: Payload,
    call: ToolCall,
    *,
    accelerator: str = "L4",
    sleep: Callable[[float], Awaitable[None]] = asyncio.sleep,
) -> dict:
    return await run_workload(benchmark_workload(payload), call, accelerator=accelerator, sleep=sleep)


async def run_on_bridge(payload: Payload, *, accelerator: str = "L4") -> dict:
    return await run_workload_on_bridge(benchmark_workload(payload), accelerator=accelerator)


async def run_workload_on_bridge(workload: Workload, *, accelerator: str) -> dict:
    # The existing stdio bridge refreshes the projected identity; no tokens enter Colab.
    server = StdioServerParameters(command="/usr/local/bin/colab-mcp-bridge", env=dict(os.environ))
    failure = None
    receipt = None
    async with stdio_client(server) as (receive, send), ClientSession(receive, send) as session:

        async def call(name: str, args: dict) -> dict:
            try:
                result = await session.call_tool(name, args, read_timeout_seconds=timedelta(seconds=665))
            except McpError as exc:
                data = exc.error.data
                code = data.get("code") if isinstance(data, dict) else None
                reason = _colab_status(exc.error.message)
                raise ColabFailure(reason if reason != "colab_tool_error" else str(code or "colab_mcp_error")) from None
            data = result.structuredContent
            if data is None and len(result.content) == 1 and result.content[0].type == "text":
                try:
                    data = json.loads(result.content[0].text)
                except ValueError:
                    if result.isError:
                        raise ColabFailure(_colab_status(result.content[0].text)) from None
            if result.isError:
                value = data.get("error", data) if isinstance(data, dict) else data
                raise ColabFailure(_colab_status(str(value)))
            if not isinstance(data, dict):
                raise ColabFailure("colab_tool_response_invalid")
            return data

        loop = asyncio.get_running_loop()
        task = asyncio.current_task()
        if task is None:
            raise RuntimeError("Colab bridge requires an owned asyncio task")
        loop.add_signal_handler(signal.SIGTERM, task.cancel)
        try:
            await session.initialize()
            receipt = await run_workload(workload, call, accelerator=accelerator)
        except asyncio.CancelledError:
            failure = ColabFailure("colab_interrupted")
        except ColabFailure as exc:
            # Leave the SDK task groups normally so the CLI can display the typed failure.
            failure = exc
        except McpError as exc:
            failure = ColabFailure(_colab_status(exc.error.message))
        finally:
            loop.remove_signal_handler(signal.SIGTERM)
    if failure:
        raise failure
    if receipt is None:
        raise ColabFailure("colab_receipt_missing")
    return receipt
