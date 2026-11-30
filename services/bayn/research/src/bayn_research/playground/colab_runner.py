"""Chunked, digest-bound Colab transport with one scoped runtime and verified cleanup."""

from __future__ import annotations

import asyncio
import base64
import hashlib
import inspect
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

CHUNK_BYTES = 180 * 1024  # Colab execute_code rejects >=786 KiB raw; 180 KiB (~240 KiB Base64) succeeds reliably.
MAX_CHUNK_BYTES = (4 * 1024 * 1024 - 16 * 1024) * 3 // 4  # Gateway 4 MiB ceiling; opt in only if upstream allows it.
CHUNK_PAUSE_EVERY = 24
CHUNK_PAUSE_SECONDS = 5
DEFAULT_LEASE_MINUTES = 30
MAX_LEASE_MINUTES = 60
DEFAULT_CAPACITY_RETRY_INTERVAL = 90.0
AUTO_ACCELERATORS = ("H100", "G4", "A100", "L4", "T4")
AUTO_SHAPES = ("SHAPE_HIGHMEM", "SHAPE_STANDARD")
PREMIUM_ACCELERATORS = {"H100", "G4", "A100"}
ALLOCATION_REJECTIONS = {"FAILED_PRECONDITION", "RESOURCE_EXHAUSTED"}
CAPACITY_REJECTIONS = {*ALLOCATION_REJECTIONS, "colab_runtime_limit_reached"}
_SLOT_LIMIT_REACHED = object()


def _accelerator_rank(accelerator: str) -> tuple[int, str]:
    upper = accelerator.upper()
    for index, token in enumerate(("B200", "H200", "H100", "G4", "BLACKWELL", "A100", "L4", "T4")):
        if token in upper:
            return (index, upper)
    return (len(AUTO_ACCELERATORS) + 10, upper)


def _is_premium_accelerator(accelerator: str) -> bool:
    upper = accelerator.upper()
    return any(token in upper for token in ("B200", "H200", "H100", "G4", "BLACKWELL", "A100"))


def _shape_rank(shape: str) -> tuple[int, str]:
    try:
        return (AUTO_SHAPES.index(shape), shape)
    except ValueError:
        return (len(AUTO_SHAPES), shape)


MAX_ARCHIVE_BYTES = 32 * 1024 * 1024
MAX_EXTRA_BYTES = 64 * 1024 * 1024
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
    has_extra: bool = False
    chunk_bytes: int | None = None
    chunk_pause_every: int = CHUNK_PAUSE_EVERY
    chunk_pause_seconds: int = CHUNK_PAUSE_SECONDS

    def __post_init__(self) -> None:
        if self.chunk_bytes is not None and (
            type(self.chunk_bytes) is not int or not 1 <= self.chunk_bytes <= MAX_CHUNK_BYTES
        ):
            raise ValueError(f"Colab chunk size must be 1..{MAX_CHUNK_BYTES} bytes")
        if type(self.chunk_pause_every) is not int or self.chunk_pause_every < 1:
            raise ValueError("Colab chunk pause interval must be a positive chunk count")
        if type(self.chunk_pause_seconds) is not int or not 0 <= self.chunk_pause_seconds <= 60:
            raise ValueError("Colab chunk pause must be 0..60 seconds")

    @property
    def remote_path(self) -> str:
        return f"/tmp/bayn-{self.sha256}.zip"

    @property
    def chunk_count(self) -> int:
        size = self.chunk_bytes or CHUNK_BYTES
        return (len(self.packed) + size - 1) // size

    def chunks(self, *, chunk_bytes: int | None = None) -> Iterator[str]:
        size = self.chunk_bytes or CHUNK_BYTES if chunk_bytes is None else chunk_bytes
        if type(size) is not int or not 1 <= size <= MAX_CHUNK_BYTES:
            raise ValueError(f"Colab chunk size must be 1..{MAX_CHUNK_BYTES} bytes")
        for start in range(0, len(self.packed), size):
            chunk = base64.b64encode(self.packed[start : start + size]).decode("ascii")
            # Absolute writes make a repeated execution safe even after a lost response.
            mode = "w+b" if start == 0 else "r+b"
            yield (
                "from base64 import b64decode\n"
                f"with open({self.remote_path!r}, {mode!r}) as f:\n"
                f"    f.seek({start})\n"
                f"    _ = f.write(b64decode({chunk!r}))\n"
            )

    def launcher(self) -> str:
        members = ["daily.npz", "program.py", "worker.py"]
        if self.has_extra:
            members.insert(1, "extra.npz")
        source = f"""\
import hashlib, io, zipfile
from datetime import date
from pathlib import Path
import numpy as np

raw = Path({self.remote_path!r}).read_bytes()
if hashlib.sha256(raw).hexdigest() != {self.sha256!r}:
    raise ValueError("Bayn dev payload SHA-256 mismatch")
with zipfile.ZipFile(io.BytesIO(raw)) as bundle:
    if sorted(bundle.namelist()) != {members!r}:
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
        if {self.has_extra!r}:
            extra = env["_load_extra"](bundle.read("extra.npz"), max(ends), {MAX_EXTRA_BYTES})
            daily = dict(daily)
            daily["extra"] = extra
        env["benchmark"](daily, bundle.read("program.py").decode("utf-8"), {self.repetitions}, {self.sha256!r})
"""
        if len(source.encode()) >= 3_000:
            raise ValueError("Colab launcher must fit in 3 KB")
        return source


def _load_extra(raw: bytes, cutoff: str, max_bytes: int) -> dict:
    """Load numeric session-major tensors. This same source runs inside the Colab launcher."""
    import io
    import re
    import zipfile
    from datetime import date
    from math import prod

    import numpy as np
    from numpy.lib import format as npy

    if len(raw) > max_bytes:
        raise ValueError("Colab extra NPZ exceeds the 64 MiB transfer limit")
    try:
        with zipfile.ZipFile(io.BytesIO(raw)) as archive:
            members = archive.infolist()
            by_name = {entry.filename: entry for entry in members}
            if (
                len(by_name) != len(members)
                or len(by_name) < 2
                or "dates.npy" not in by_name
                or any(
                    not re.fullmatch(r"[a-zA-Z][a-zA-Z0-9_]*\.npy", entry.orig_filename)
                    or entry.compress_type not in (zipfile.ZIP_STORED, zipfile.ZIP_DEFLATED)
                    for entry in members
                )
            ):
                raise ValueError("Colab extra NPZ needs unique named tensors and a dates.npy calendar")
            if sum(entry.file_size for entry in members) > 256 * 1024 * 1024:
                raise ValueError("Colab extra NPZ exceeds 256 MiB when expanded")

            def read_array(name, kinds, *, sessions=None):
                entry = by_name[name]
                with archive.open(entry) as stream:
                    version = npy.read_magic(stream)
                    if version not in ((1, 0), (2, 0)):
                        raise ValueError(f"unsupported NPY version in Colab extra NPZ: {name}")
                    header = npy.read_array_header_1_0 if version == (1, 0) else npy.read_array_header_2_0
                    shape, fortran, dtype = header(stream)
                    size = prod(shape) * dtype.itemsize
                    if (
                        not shape
                        or any(dimension <= 0 for dimension in shape)
                        or dtype.kind not in kinds
                        or size <= 0
                        or size != entry.file_size - stream.tell()
                        or (len(shape) != 1 if sessions is None else shape[0] != sessions)
                    ):
                        raise ValueError(f"invalid shape, dtype, or byte length in Colab extra NPZ: {name}")
                    values = stream.read(size)
                    return np.frombuffer(values, dtype=dtype).reshape(shape, order="F" if fortran else "C")

            dates = read_array("dates.npy", "U")
            previous = ""
            for day in dates:
                if date.fromisoformat(day).isoformat() != day or day <= previous:
                    raise ValueError("Colab extra NPZ dates must be unique, increasing YYYY-MM-DD session dates")
                if day > cutoff:
                    raise ValueError("Colab extra NPZ exceeds the verified dev cutoff")
                previous = day
            # Inspect the calendar before reading any tensor. Each tensor is indexed by that calendar.
            return {"dates": dates} | {
                name[:-4]: read_array(name, "biufc", sessions=len(dates)) for name in by_name if name != "dates.npy"
            }
    except (EOFError, zipfile.BadZipFile) as exc:
        raise ValueError("invalid Colab extra NPZ") from exc


def payload_for(
    pack: DevPack,
    program: str | None = None,
    *,
    repetitions: int = 3,
    extra_npz: Path | None = None,
    chunk_bytes: int | None = None,
    chunk_pause_every: int = CHUNK_PAUSE_EVERY,
    chunk_pause_seconds: int = CHUNK_PAUSE_SECONDS,
) -> Payload:
    source = (pack.path / "daily.npz").read_bytes()
    daily = load_daily(pack, payload=source)
    if program is None and pack.manifest["kind"] != "synthetic":
        raise ValueError("provide --program for a real dev pack; the built-in smoke requires --synthetic")
    program = SMOKE_PROGRAM if program is None else program
    if len(program.encode()) > MAX_PROGRAM_BYTES or not 1 <= repetitions <= 10:
        raise ValueError("Colab program must be <=128 KiB and request 1..10 timed repetitions")
    compile(program, "<colab-program>", "exec")
    max_date = str(daily["max_date"].item())
    worker = Path(__file__).with_name("colab_payload.py").read_bytes()
    extra = None
    if extra_npz is not None:
        with extra_npz.open("rb") as handle:
            extra = handle.read(MAX_EXTRA_BYTES + 1)
        _load_extra(extra, max_date, MAX_EXTRA_BYTES)
        worker += b"\n\n" + inspect.getsource(_load_extra).encode("utf-8")
    packed = io.BytesIO()
    with zipfile.ZipFile(packed, "w") as bundle:
        # The verified NPZ is already compressed. Transfer its original bytes.
        bundle.writestr(zipfile.ZipInfo("daily.npz"), source)
        for name, data_bytes in (
            ("program.py", program.encode()),
            ("worker.py", worker),
        ):
            entry = zipfile.ZipInfo(name)
            bundle.writestr(entry, data_bytes, compress_type=zipfile.ZIP_DEFLATED)
    if packed.tell() > MAX_ARCHIVE_BYTES:
        raise ValueError("Colab transfer exceeds the 32 MiB dev payload limit")
    if extra is not None:
        with zipfile.ZipFile(packed, "a") as bundle:
            bundle.writestr(zipfile.ZipInfo("extra.npz"), extra)
    raw = packed.getvalue()
    return Payload(
        raw,
        hashlib.sha256(raw).hexdigest(),
        max_date,
        repetitions,
        has_extra=extra is not None,
        chunk_bytes=chunk_bytes,
        chunk_pause_every=chunk_pause_every,
        chunk_pause_seconds=chunk_pause_seconds,
    )


def _colab_status(text: str) -> str:
    status = re.search(
        r"\b(colab_[a-z_]{1,64}|DEADLINE_EXCEEDED|UNAVAILABLE|RESOURCE_EXHAUSTED|FAILED_PRECONDITION|"
        r"PERMISSION_DENIED|NOT_FOUND|RATE_LIMITED)\b",
        text,
    )
    if status:
        return status[0]
    if re.search(r"HTTP 429|too many requests|rate limit(?:ed| exceeded)", text, re.I):
        return "RATE_LIMITED"
    if re.search(r"quota exceeded|usage limit|insufficient compute units", text, re.I):
        return "RESOURCE_EXHAUSTED"
    if re.search(r"precondition check failed|cannot assign|no available (?:gpu|runtime|backend)", text, re.I):
        return "FAILED_PRECONDITION"
    return "colab_tool_error"


def _mcp_failure(exc: McpError) -> ColabFailure:
    data = exc.error.data
    if isinstance(data, dict):
        code = _colab_status(str(data.get("code")))
        if code == "colab_runtime_creation_unconfirmed":
            return ColabFailure(code)
        upstream = _colab_status(str(data.get("errorCode")))
        if upstream != "colab_tool_error":
            return ColabFailure(upstream)
        if code != "colab_tool_error":
            if code == "colab_upstream_error" and _colab_status(exc.error.message) == "RATE_LIMITED":
                return ColabFailure("RATE_LIMITED")
            return ColabFailure(code)
    return ColabFailure(_colab_status(exc.error.message))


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
        "chunk_pause_every": payload.chunk_pause_every,
        "chunk_pause_seconds": payload.chunk_pause_seconds,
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


def _payload_workload(payload: Payload, *, sleep: Callable[[float], Awaitable[None]] = asyncio.sleep) -> Workload:
    async def run(execute: Execute) -> dict:
        chunk_count = payload.chunk_count
        result: dict = {}
        for index, code in enumerate(chain(payload.chunks(), (payload.launcher(),)), start=1):
            result = await execute(code)
            if (
                payload.chunk_pause_seconds
                and payload.chunk_pause_every < chunk_count
                and index <= chunk_count
                and index % payload.chunk_pause_every == 0
            ):
                await sleep(payload.chunk_pause_seconds)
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

    return run


async def run_workload(
    workload: Workload,
    call: ToolCall,
    *,
    accelerator: str = "L4",
    lease_minutes: int = DEFAULT_LEASE_MINUTES,
    pace_opaque_execute_errors: bool = False,
    wait_for_capacity_seconds: float = 0,
    capacity_retry_interval: float = DEFAULT_CAPACITY_RETRY_INTERVAL,
    sleep: Callable[[float], Awaitable[None]] = asyncio.sleep,
) -> dict:
    if type(lease_minutes) is not int or not 1 <= lease_minutes <= MAX_LEASE_MINUTES:
        raise ValueError("Colab lease must be 1..60 minutes")
    if isinstance(wait_for_capacity_seconds, bool) or wait_for_capacity_seconds < 0:
        raise ValueError("wait_for_capacity_seconds must be >= 0")
    if isinstance(capacity_retry_interval, bool) or capacity_retry_interval < 1.0:
        raise ValueError("capacity_retry_interval must be >= 1.0 seconds")

    async def retry(name: str, args: dict) -> dict:
        short_delays = iter((0.5, 1.0, 2.0, 4.0))
        rate_limit_delays = iter((15.0, 30.0, 60.0))
        retried = False
        while True:
            try:
                return await call(name, args)
            except ColabFailure as exc:
                if name == "create_runtime" and retried and exc.code in CAPACITY_REJECTIONS:
                    # A definite rejection of a retry says nothing about an earlier unconfirmed creation.
                    raise ColabFailure("colab_runtime_creation_unconfirmed") from exc
                # A large upload on an older gateway can report throttling as an opaque execute error.
                opaque_throttle = (
                    pace_opaque_execute_errors and name == "execute_code" and exc.code == "colab_upstream_error"
                )
                if exc.code == "RATE_LIMITED" or opaque_throttle:
                    delay = next(rate_limit_delays, None)
                elif exc.code in {
                    "colab_upstream_error",
                    "colab_upstream_timeout",
                    "colab_runtime_creation_unconfirmed",
                    "DEADLINE_EXCEEDED",
                    "UNAVAILABLE",
                }:
                    delay = next(short_delays, None)
                else:
                    raise
                if delay is None:
                    raise
                retried = True
                await sleep(delay)

    async def retry_rate_limit_only(name: str, args: dict) -> dict:
        rate_limit_delays = iter((15.0, 30.0, 60.0))
        while True:
            try:
                return await call(name, args)
            except ColabFailure as exc:
                if exc.code != "RATE_LIMITED":
                    raise
                delay = next(rate_limit_delays, None)
                if delay is None:
                    raise
                await sleep(delay)

    if _list_names(await retry("list_runtimes", {})):
        raise ColabFailure("colab_runtimes_active", "delete this AgentRun's earlier runtimes before starting another")
    auto = accelerator == "auto"
    preferences = AUTO_ACCELERATORS if auto else (accelerator,)
    started = time.monotonic()
    waited = 0.0
    while True:
        specs = (await retry("list_runtime_specs", {})).get("runtimeSpecs", [])
        if not isinstance(specs, list) or not all(isinstance(row, dict) for row in specs):
            raise ColabFailure("colab_runtime_specs_invalid")
        eligible_gpu_keys = [
            key
            for row in specs
            if row.get("eligible") is True
            and isinstance((key := row.get("key")), dict)
            and key.get("variant") == "VARIANT_GPU"
            and isinstance(key.get("accelerator"), str)
            and isinstance(key.get("shape"), str)
        ]
        if auto:
            ranked = sorted(
                eligible_gpu_keys,
                key=lambda key: (_accelerator_rank(key["accelerator"]), _shape_rank(key["shape"])),
            )
            candidates = [(key["accelerator"], key) for key in ranked]
        else:
            matched = sorted(
                [key for key in eligible_gpu_keys if key["accelerator"] == accelerator],
                key=lambda key: _shape_rank(key["shape"]),
            )
            candidates = [(key["accelerator"], key) for key in matched]

        elapsed = max(waited, time.monotonic() - started)
        can_wait = wait_for_capacity_seconds > 0 and elapsed < wait_for_capacity_seconds
        for index, (target, spec) in enumerate(candidates):
            allow_fallback = auto or can_wait or index < len(candidates) - 1
            create = retry_rate_limit_only if auto and _is_premium_accelerator(target) else retry
            receipt = await _run_attempt(
                workload,
                retry,
                spec,
                create=create,
                lease_minutes=lease_minutes,
                auto=allow_fallback,
                allow_capacity_wait=can_wait,
                sleep=sleep,
            )
            if receipt is _SLOT_LIMIT_REACHED:
                # Gateway concurrent-runtime quota applies across all GPU specs; wait before retrying.
                break
            if isinstance(receipt, dict):
                return {
                    **receipt,
                    "accelerator": target,
                    "lease_minutes": lease_minutes,
                    "runtimes_after_cleanup": [],
                }
            if index < len(candidates) - 1:
                await sleep(2.0)

        elapsed = max(waited, time.monotonic() - started)
        remaining = wait_for_capacity_seconds - elapsed
        if not candidates or remaining <= 0:
            raise ColabFailure("colab_accelerator_unavailable", ", ".join(preferences))
        pause = min(capacity_retry_interval, remaining)
        await sleep(pause)
        waited += pause


async def run_payload(
    payload: Payload,
    call: ToolCall,
    *,
    accelerator: str = "L4",
    lease_minutes: int = DEFAULT_LEASE_MINUTES,
    wait_for_capacity_seconds: float = 0,
    capacity_retry_interval: float = DEFAULT_CAPACITY_RETRY_INTERVAL,
    sleep: Callable[[float], Awaitable[None]] = asyncio.sleep,
) -> dict:
    return await run_workload(
        _payload_workload(payload, sleep=sleep),
        call,
        accelerator=accelerator,
        lease_minutes=lease_minutes,
        wait_for_capacity_seconds=wait_for_capacity_seconds,
        capacity_retry_interval=capacity_retry_interval,
        sleep=sleep,
    )


async def _run_attempt(
    workload: Workload,
    retry: ToolCall,
    spec: dict,
    *,
    create: ToolCall,
    lease_minutes: int,
    auto: bool,
    allow_capacity_wait: bool = False,
    sleep: Callable[[float], Awaitable[None]],
) -> dict | object | None:
    # The gateway can expire this opt-in lease even if SIGKILL or eviction prevents the finalizer from running.
    runtime_id = f"bayn-exp-{int(time.time()) + lease_minutes * 60}-{uuid.uuid4().hex[:16]}"
    request = {"runtime": {"runtimeSpec": spec}, "runtimeId": runtime_id, "requestId": str(uuid.uuid4())}
    runtime, session = None, None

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
            created = await create("create_runtime", request)
        except ColabFailure as exc:
            if allow_capacity_wait and exc.code == "colab_runtime_limit_reached":
                return _SLOT_LIMIT_REACHED
            if auto and exc.code in ALLOCATION_REJECTIONS:
                # Only a definite allocation rejection can fall back, and only after cleanup verification.
                return None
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
    return receipt


async def run_workload_on_bridge(
    workload: Workload,
    *,
    accelerator: str = "L4",
    lease_minutes: int = DEFAULT_LEASE_MINUTES,
    pace_opaque_execute_errors: bool = False,
    wait_for_capacity_seconds: float = 0,
    capacity_retry_interval: float = DEFAULT_CAPACITY_RETRY_INTERVAL,
) -> dict:
    # The existing stdio bridge refreshes the projected identity; no tokens enter Colab.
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
            receipt = await run_workload(
                workload,
                call,
                accelerator=accelerator,
                lease_minutes=lease_minutes,
                pace_opaque_execute_errors=pace_opaque_execute_errors,
                wait_for_capacity_seconds=wait_for_capacity_seconds,
                capacity_retry_interval=capacity_retry_interval,
            )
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


async def run_on_bridge(
    payload: Payload,
    *,
    accelerator: str = "L4",
    lease_minutes: int = DEFAULT_LEASE_MINUTES,
    wait_for_capacity_seconds: float = 0,
    capacity_retry_interval: float = DEFAULT_CAPACITY_RETRY_INTERVAL,
) -> dict:
    return await run_workload_on_bridge(
        _payload_workload(payload),
        accelerator=accelerator,
        lease_minutes=lease_minutes,
        wait_for_capacity_seconds=wait_for_capacity_seconds,
        capacity_retry_interval=capacity_retry_interval,
    )
