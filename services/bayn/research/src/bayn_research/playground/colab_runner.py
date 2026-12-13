"""Chunked, digest-bound Colab transport with one scoped runtime and verified cleanup."""

from __future__ import annotations

import asyncio
import base64
import hashlib
import inspect
import io
import json
import math
import os
import re
import shutil
import signal
import time
import uuid
import zipfile
from collections.abc import Awaitable, Callable, Iterator, Mapping, Sequence
from contextlib import suppress
from dataclasses import dataclass
from datetime import timedelta
from pathlib import Path, PurePosixPath
from tempfile import TemporaryDirectory, TemporaryFile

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
DEFAULT_DETACHED_TIMEOUT_SECONDS = 1800.0
DEFAULT_POLL_INTERVAL_SECONDS = 15.0
DEFAULT_READBACK_CHUNK_BYTES = 24 * 1024
MIN_READBACK_CHUNK_BYTES = 8 * 1024
DEFAULT_MAX_OUTPUT_BYTES = 32 * 1024 * 1024
DEFAULT_MAX_HELPER_SESSIONS = 3
DEFAULT_MAX_POLL_ERRORS = 6
RECOVERABLE_EXECUTE_ERRORS = frozenset(
    {"colab_upstream_error", "colab_upstream_timeout", "DEADLINE_EXCEEDED", "UNAVAILABLE"}
)
_DETACHED_JSON_PREFIX = "BAYN_DETACHED_JSON:"
_DETACHED_CHUNK_PREFIX = "BAYN_CHUNK_B64:"
_DETACHED_CLAIM_SCHEMA = "bayn.colab.run-claim.v1"
_DETACHED_SPEC_SCHEMA = "bayn.colab.run-spec.v1"
_DETACHED_STARTED_SCHEMA = "bayn.colab.run-started.v1"
_DETACHED_RESULT_SCHEMA = "bayn.colab.run-result.v1"
ToolCall = Callable[[str, dict], Awaitable[dict]]
Execute = Callable[[str], Awaitable[dict]]
Workload = Callable[[Execute], Awaitable[dict]]
RUNTIME = re.compile(r"runtimes/[a-z0-9][a-z0-9-]{0,62}")
SESSION_ID = re.compile(r"[A-Za-z0-9][A-Za-z0-9._-]{0,127}")
RUN_ID = re.compile(r"[a-z0-9][a-z0-9_-]{7,63}")
SHA256_HEX = re.compile(r"[0-9a-f]{64}")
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
    if re.search(r"\bHTTP 502\b|\bbad gateway\b", text, re.I):
        return "colab_upstream_error"
    if re.search(r"\bHTTP 503\b|\bservice unavailable\b", text, re.I):
        return "UNAVAILABLE"
    if re.search(r"\bHTTP 504\b|\bgateway timeout\b", text, re.I):
        return "DEADLINE_EXCEEDED"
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


def _verify_payload_receipt(payload: Payload, raw: str) -> dict:
    if not isinstance(raw, str) or not raw.strip():
        raise ColabFailure("colab_receipt_missing")
    try:
        receipt = json.loads(raw.strip().splitlines()[-1])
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


async def _upload_payload_chunks(
    payload: Payload,
    execute: Execute,
    *,
    sleep: Callable[[float], Awaitable[None]] = asyncio.sleep,
) -> None:
    chunk_count = payload.chunk_count
    for index, code in enumerate(payload.chunks(), start=1):
        await execute(code)
        if (
            payload.chunk_pause_seconds
            and payload.chunk_pause_every < chunk_count
            and index % payload.chunk_pause_every == 0
        ):
            await sleep(payload.chunk_pause_seconds)


def _payload_workload(payload: Payload, *, sleep: Callable[[float], Awaitable[None]] = asyncio.sleep) -> Workload:
    async def run(execute: Execute) -> dict:
        await _upload_payload_chunks(payload, execute, sleep=sleep)
        result = await execute(payload.launcher())
        return _verify_payload_receipt(payload, result.get("stdout", ""))

    return run


_DETACHED_RUNNER_SOURCE = """\
import hashlib, json, os, signal, stat, subprocess, sys, time
from pathlib import Path


def _atomic_write(state_dir, name, payload):
    tmp = state_dir / f"{name}.tmp.{os.getpid()}"
    raw = json.dumps(payload, sort_keys=True, allow_nan=False).encode("utf-8")
    with open(tmp, "wb") as handle:
        handle.write(raw)
        handle.flush()
        os.fsync(handle.fileno())
    os.replace(tmp, state_dir / name)


def _tail(path, limit=4000):
    if not path.is_file():
        return ""
    with path.open("rb") as handle:
        size = os.fstat(handle.fileno()).st_size
        handle.seek(max(0, size - limit))
        return handle.read(limit).decode("utf-8", errors="replace")


def _file_info(path):
    fd = os.open(str(path), os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0))
    with os.fdopen(fd, "rb") as handle:
        st = os.fstat(handle.fileno())
        if not stat.S_ISREG(st.st_mode):
            raise ValueError("not a regular file")
        digest = hashlib.file_digest(handle, "sha256").hexdigest()
    return {"size": st.st_size, "sha256": digest}


def main():
    spec = json.loads(Path(sys.argv[1]).read_text(encoding="utf-8"))
    state_dir = Path(spec["state_dir"])
    work_dir = Path(spec["work_dir"])
    work_root = work_dir.resolve()
    outputs = list(spec["outputs"])
    max_run_seconds = float(spec["max_run_seconds"])
    started_at = time.time()
    t0 = time.monotonic()

    stale = [name for name in outputs if (work_dir / name).exists() or (work_dir / name).is_symlink()]
    if stale:
        _atomic_write(
            state_dir,
            "done.json",
            {
                "schema": "bayn.colab.run-result.v1",
                "run_id": spec["run_id"],
                "input_sha256": spec["input_sha256"],
                "spec_sha256": spec["spec_sha256"],
                "exit_code": None,
                "timed_out": False,
                "error": "stale_output_before_start:" + ",".join(stale),
                "started_at": started_at,
                "finished_at": time.time(),
                "elapsed_seconds": round(time.monotonic() - t0, 6),
                "files": {},
                "stdout": {"size": 0, "sha256": hashlib.sha256(b"").hexdigest()},
                "stdout_tail": "",
                "stderr_tail": "",
            },
        )
        return

    stdout_path = state_dir / "stdout.log"
    stderr_path = state_dir / "stderr.log"
    exit_code = None
    timed_out = False
    error = None
    files = {}
    try:
        with stdout_path.open("wb") as out_f, stderr_path.open("wb") as err_f:
            child = subprocess.Popen(
                [sys.executable, "-u", str(state_dir / "task.py")],
                cwd=str(work_dir),
                stdin=subprocess.DEVNULL,
                stdout=out_f,
                stderr=err_f,
                start_new_session=True,
            )
            try:
                exit_code = child.wait(timeout=max_run_seconds)
            except subprocess.TimeoutExpired:
                timed_out = True
                exit_code = 124
                error = f"timeout_after_{max_run_seconds}s"
                try:
                    os.killpg(child.pid, signal.SIGTERM)
                except ProcessLookupError:
                    pass
                grace = min(2.0, max(0.2, max_run_seconds / 2.0))
                try:
                    child.wait(timeout=grace)
                except subprocess.TimeoutExpired:
                    try:
                        os.killpg(child.pid, signal.SIGKILL)
                    except ProcessLookupError:
                        pass
                    try:
                        child.wait(timeout=2.0)
                    except subprocess.TimeoutExpired:
                        pass
    except Exception as exc:
        error = f"runner_error:{type(exc).__name__}:{exc}"

    if not timed_out and error is None and exit_code == 0:
        for name in outputs:
            target = work_dir / name
            if target.is_symlink() or not target.is_file():
                error = f"missing_output:{name}"
                files = {}
                break
            if not target.resolve().is_relative_to(work_root):
                error = f"invalid_output_path:{name}"
                files = {}
                break
            try:
                files[name] = _file_info(target)
            except (OSError, ValueError):
                error = f"invalid_output:{name}"
                files = {}
                break

    stdout_info = (
        _file_info(stdout_path)
        if stdout_path.is_file()
        else {"size": 0, "sha256": hashlib.sha256(b"").hexdigest()}
    )
    _atomic_write(
        state_dir,
        "done.json",
        {
            "schema": "bayn.colab.run-result.v1",
            "run_id": spec["run_id"],
            "input_sha256": spec["input_sha256"],
            "spec_sha256": spec["spec_sha256"],
            "exit_code": exit_code,
            "timed_out": timed_out,
            "error": error,
            "started_at": started_at,
            "finished_at": time.time(),
            "elapsed_seconds": round(time.monotonic() - t0, 6),
            "files": files,
            "stdout": stdout_info,
            "stdout_tail": _tail(stdout_path),
            "stderr_tail": _tail(stderr_path),
        },
    )


if __name__ == "__main__":
    main()
"""


_DETACHED_SPAWNER_SOURCE = """\
import json, pathlib, subprocess, sys

with open(sys.argv[2], "ab") as log:
    proc = subprocess.Popen(
        [sys.executable, "-u", sys.argv[1], sys.argv[3]],
        cwd=sys.argv[4],
        stdin=subprocess.DEVNULL,
        stdout=log,
        stderr=subprocess.STDOUT,
        start_new_session=True,
        close_fds=True,
    )
try:
    starttime = pathlib.Path(f"/proc/{proc.pid}/stat").read_text("ascii").rsplit(")", 1)[1].split()[19]
except (OSError, IndexError):
    starttime = None
print(json.dumps([proc.pid, starttime]))
"""


def _validate_run_id(run_id: str | None) -> str:
    value = uuid.uuid4().hex if run_id is None else run_id
    if not isinstance(value, str) or not RUN_ID.fullmatch(value):
        raise ValueError("run_id must be 8..64 lowercase alphanumeric, dash, or underscore characters")
    return value


def _validate_sha256(value: str, label: str = "input_sha256") -> str:
    if not isinstance(value, str) or not SHA256_HEX.fullmatch(value):
        raise ValueError(f"{label} must be a 64-character lowercase hex SHA-256 digest")
    return value


def _validate_posix_dir(value: str, label: str) -> str:
    if not isinstance(value, str) or not value.startswith("/") or "\x00" in value or "\\" in value:
        raise ValueError(f"{label} must be an absolute POSIX directory path")
    parsed = PurePosixPath(value)
    if any(part == ".." for part in parsed.parts):
        raise ValueError(f"{label} must not contain parent traversals")
    return str(parsed)


def _validate_outputs(outputs: Sequence[str]) -> tuple[str, ...]:
    validated: list[str] = []
    seen: set[str] = set()
    for name in outputs:
        if not isinstance(name, str) or not name or name.startswith("/") or "\x00" in name or "\\" in name:
            raise ValueError(f"invalid output path: {name!r}")
        parts = PurePosixPath(name).parts
        if not parts or any(part in ("", ".", "..") for part in parts) or "/".join(parts) != name:
            raise ValueError(f"invalid output path: {name!r}")
        if name in seen:
            raise ValueError(f"duplicate output path: {name!r}")
        seen.add(name)
        validated.append(name)
    return tuple(validated)


def _validate_fetch(fetch: Mapping[str, Path] | None, outputs: tuple[str, ...]) -> dict[str, Path]:
    if not fetch:
        return {}
    allowed = set(outputs)
    result: dict[str, Path] = {}
    destinations: set[Path] = set()
    for name, dest in fetch.items():
        if name not in allowed:
            raise ValueError(f"fetch target {name!r} must be listed in outputs")
        if not isinstance(dest, Path):
            raise ValueError(f"fetch destination for {name!r} must be a Path")
        if dest.exists() or dest.is_symlink() or not dest.parent.is_dir():
            raise ValueError(f"fetch destination for {name!r} must be a new file inside an existing directory")
        resolved = dest.resolve()
        if resolved in destinations:
            raise ValueError("fetch destinations must be distinct")
        destinations.add(resolved)
        result[name] = dest
    return result


def _validate_session_for_runtime(runtime: str, session: str) -> str:
    prefix = runtime + "/sessions/"
    if (
        not isinstance(session, str)
        or not session.startswith(prefix)
        or not SESSION_ID.fullmatch(session[len(prefix) :])
        or ".." in session[len(prefix) :]
    ):
        raise ColabFailure("colab_session_response_invalid")
    return session


def _validate_positive_bound(value: float, label: str, *, minimum: float, maximum: float | None = None) -> float:
    if isinstance(value, bool) or not isinstance(value, int | float) or not math.isfinite(value):
        raise ValueError(f"{label} must be a finite number")
    numeric = float(value)
    if numeric < minimum or (maximum is not None and numeric > maximum):
        bound = f"{minimum}..{maximum}" if maximum is not None else f">= {minimum}"
        raise ValueError(f"{label} must be {bound}")
    return numeric


def _detached_spec_sha256(
    run_id: str,
    input_sha256: str,
    code_sha256: str,
    outputs: tuple[str, ...],
    work_dir: str,
) -> str:
    canonical = json.dumps(
        {
            "schema": _DETACHED_SPEC_SCHEMA,
            "run_id": run_id,
            "input_sha256": input_sha256,
            "code_sha256": code_sha256,
            "outputs": list(outputs),
            "work_dir": work_dir,
        },
        sort_keys=True,
        separators=(",", ":"),
    ).encode("utf-8")
    return hashlib.sha256(canonical).hexdigest()


def _detached_launch_code(
    *,
    state_dir: str,
    work_dir: str,
    run_id: str,
    input_sha256: str,
    code_sha256: str,
    spec_sha256: str,
    outputs: tuple[str, ...],
    max_run_seconds: float,
    code: str,
) -> str:
    task_b64 = base64.b64encode(code.encode("utf-8")).decode("ascii")
    runner_b64 = base64.b64encode(_DETACHED_RUNNER_SOURCE.encode("utf-8")).decode("ascii")
    return f"""\
import base64, hashlib, json, os, subprocess, sys, time
from pathlib import Path

state_dir = Path({state_dir!r})
work_dir = Path({work_dir!r})
run_id = {run_id!r}
input_sha256 = {input_sha256!r}
code_sha256 = {code_sha256!r}
spec_sha256 = {spec_sha256!r}
outputs = {list(outputs)!r}
max_run_seconds = {max_run_seconds!r}
done_path = state_dir / "done.json"
started_path = state_dir / "started.json"
claim_path = state_dir / "launch.claim"


def _emit(payload):
    print({_DETACHED_JSON_PREFIX!r} + json.dumps(payload, sort_keys=True, allow_nan=False), flush=True)


def _read_json(path):
    try:
        return json.loads(path.read_text(encoding="utf-8")), None
    except (OSError, ValueError):
        return None, path.name


def _atomic_write(path, payload):
    tmp = state_dir / f"{{path.name}}.tmp.{{os.getpid()}}"
    raw = json.dumps(payload, sort_keys=True, allow_nan=False).encode("utf-8")
    with open(tmp, "wb") as handle:
        handle.write(raw)
        handle.flush()
        os.fsync(handle.fileno())
    os.replace(tmp, path)


def _emit_existing():
    if done_path.exists():
        data, err = _read_json(done_path)
        _emit({{"state": "corrupt", "file": err}} if err else {{"state": "done", "result": data}})
        return True
    if started_path.exists():
        data, err = _read_json(started_path)
        _emit({{"state": "corrupt", "file": err}} if err else {{"state": "running", "started": data}})
        return True
    if claim_path.exists():
        data, err = _read_json(claim_path)
        _emit({{"state": "corrupt", "file": err}} if err else {{"state": "starting", "claim": data}})
        return True
    return False


state_dir.mkdir(mode=0o700, parents=True, exist_ok=True)
if not _emit_existing():
    work_dir.mkdir(mode=0o700, parents=True, exist_ok=True)
    stale = [name for name in outputs if (work_dir / name).exists() or (work_dir / name).is_symlink()]
    if stale:
        _emit({{"state": "stale_output", "files": stale}})
    else:
        claim = {{
            "schema": {_DETACHED_CLAIM_SCHEMA!r},
            "run_id": run_id,
            "input_sha256": input_sha256,
            "spec_sha256": spec_sha256,
            "claimed_at": time.time(),
        }}
        try:
            fd = os.open(str(claim_path), os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600)
        except FileExistsError:
            _emit_existing()
        else:
            raw_claim = json.dumps(claim, sort_keys=True, allow_nan=False).encode("utf-8")
            with os.fdopen(fd, "wb") as handle:
                handle.write(raw_claim)
                handle.flush()
                os.fsync(handle.fileno())
            task_bytes = base64.b64decode({task_b64!r}, validate=True)
            if hashlib.sha256(task_bytes).hexdigest() != code_sha256:
                raise ValueError("task code SHA-256 mismatch")
            (state_dir / "task.py").write_bytes(task_bytes)
            (state_dir / "runner.py").write_bytes(base64.b64decode({runner_b64!r}, validate=True))
            _atomic_write(
                state_dir / "spec.json",
                {{
                    "schema": {_DETACHED_SPEC_SCHEMA!r},
                    "run_id": run_id,
                    "input_sha256": input_sha256,
                    "code_sha256": code_sha256,
                    "spec_sha256": spec_sha256,
                    "state_dir": str(state_dir),
                    "work_dir": str(work_dir),
                    "outputs": outputs,
                    "max_run_seconds": max_run_seconds,
                }},
            )
            spawned = subprocess.run(
                [
                    sys.executable,
                    "-c",
                    {_DETACHED_SPAWNER_SOURCE!r},
                    str(state_dir / "runner.py"),
                    str(state_dir / "runner.log"),
                    str(state_dir / "spec.json"),
                    str(work_dir),
                ],
                check=True,
                capture_output=True,
                text=True,
                timeout=30,
            )
            pid, pid_starttime = json.loads(spawned.stdout.strip().splitlines()[-1])
            started = {{
                "schema": {_DETACHED_STARTED_SCHEMA!r},
                "run_id": run_id,
                "input_sha256": input_sha256,
                "spec_sha256": spec_sha256,
                "pid": pid,
                "pid_starttime": pid_starttime,
                "started_at": time.time(),
            }}
            _atomic_write(started_path, started)
            _emit({{"state": "running", "started": started}})
"""


def _detached_status_code(state_dir: str, work_dir: str, outputs: tuple[str, ...]) -> str:
    return f"""\
import hashlib, json, os, stat
from pathlib import Path

state_dir = Path({state_dir!r})
work_dir = Path({work_dir!r})
expected_outputs = {list(outputs)!r}
done_path = state_dir / "done.json"
started_path = state_dir / "started.json"
claim_path = state_dir / "launch.claim"


def _emit(payload):
    print({_DETACHED_JSON_PREFIX!r} + json.dumps(payload, sort_keys=True, allow_nan=False), flush=True)


def _read_json(path):
    try:
        return json.loads(path.read_text(encoding="utf-8")), None
    except (OSError, ValueError):
        return None, path.name


def _pid_alive(pid, expected_start):
    if type(pid) is not int or pid <= 0:
        return False
    proc_stat = Path(f"/proc/{{pid}}/stat")
    if proc_stat.exists():
        try:
            rest = proc_stat.read_text(encoding="ascii").rsplit(")", 1)[1].split()
            if rest[0] == "Z":
                return False
            if expected_start is not None and rest[19] != expected_start:
                return False
            return True
        except (OSError, IndexError):
            return False
    try:
        os.kill(pid, 0)
        return True
    except ProcessLookupError:
        return False
    except PermissionError:
        return True


def _verify_outputs():
    verified = {{}}
    work_root = work_dir.resolve()
    for name in expected_outputs:
        target = work_dir / name
        if target.is_symlink() or not target.is_file() or not target.resolve().is_relative_to(work_root):
            verified[name] = None
            continue
        try:
            fd = os.open(str(target), os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0))
            with os.fdopen(fd, "rb") as handle:
                st = os.fstat(handle.fileno())
                if not stat.S_ISREG(st.st_mode):
                    verified[name] = None
                    continue
                verified[name] = {{"size": st.st_size, "sha256": hashlib.file_digest(handle, "sha256").hexdigest()}}
        except OSError:
            verified[name] = None
    return verified


def _emit_done():
    record, err = _read_json(done_path)
    if err or not isinstance(record, dict):
        _emit({{"state": "corrupt", "file": "done.json"}})
        return
    ok = record.get("exit_code") == 0 and record.get("timed_out") is False and record.get("error") is None
    _emit({{"state": "done", "result": record, "verified_files": _verify_outputs() if ok else {{}}}})


if done_path.exists():
    _emit_done()
elif started_path.exists():
    started, err = _read_json(started_path)
    if err or not isinstance(started, dict):
        _emit({{"state": "corrupt", "file": "started.json"}})
    elif _pid_alive(started.get("pid"), started.get("pid_starttime")):
        _emit({{"state": "running", "started": started}})
    elif done_path.exists():
        _emit_done()
    else:
        _emit({{"state": "lost", "started": started}})
elif claim_path.exists():
    claim, err = _read_json(claim_path)
    if err or not isinstance(claim, dict):
        _emit({{"state": "corrupt", "file": "launch.claim"}})
    else:
        _emit({{"state": "starting", "claim": claim}})
else:
    _emit({{"state": "not_started"}})
"""


def _detached_readback_code(work_dir: str, name: str, offset: int, size: int) -> str:
    return f"""\
import base64, os, stat
from pathlib import Path

work_dir = Path({work_dir!r})
target = work_dir / {name!r}
if target.is_symlink() or not target.resolve().is_relative_to(work_dir.resolve()):
    raise ValueError("invalid output path")
fd = os.open(str(target), os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0))
with os.fdopen(fd, "rb") as handle:
    if not stat.S_ISREG(os.fstat(handle.fileno()).st_mode):
        raise ValueError("not a regular file")
    handle.seek({offset})
    print({_DETACHED_CHUNK_PREFIX!r} + base64.b64encode(handle.read({size})).decode("ascii"), flush=True)
"""


def _detached_stop_code(pid: int, pid_starttime: str | None) -> str:
    return f"""\
import os, signal
from pathlib import Path

pid = {pid!r}
expected_start = {pid_starttime!r}
proc_stat = Path(f"/proc/{{pid}}/stat")
alive = True
if proc_stat.exists():
    try:
        rest = proc_stat.read_text(encoding="ascii").rsplit(")", 1)[1].split()
        alive = rest[0] != "Z" and (expected_start is None or rest[19] == expected_start)
    except (OSError, IndexError):
        alive = False
if alive:
    try:
        os.killpg(pid, signal.SIGTERM)
    except ProcessLookupError:
        pass
"""


def _parse_detached_json(result: dict) -> dict:
    out = result.get("stdout")
    if not isinstance(out, str):
        raise ColabFailure("colab_run_state_invalid")
    for line in reversed(out.splitlines()):
        if line.startswith(_DETACHED_JSON_PREFIX):
            try:
                parsed = json.loads(line[len(_DETACHED_JSON_PREFIX) :])
            except ValueError:
                raise ColabFailure("colab_run_state_invalid") from None
            if isinstance(parsed, dict):
                return parsed
            raise ColabFailure("colab_run_state_invalid")
    raise ColabFailure("colab_run_state_invalid")


def _parse_detached_chunk(result: dict) -> bytes:
    out = result.get("stdout")
    if not isinstance(out, str):
        raise ColabFailure("colab_output_checksum_mismatch", "missing chunk output")
    for line in reversed(out.splitlines()):
        if line.startswith(_DETACHED_CHUNK_PREFIX):
            try:
                return base64.b64decode(line[len(_DETACHED_CHUNK_PREFIX) :].strip(), validate=True)
            except ValueError:
                raise ColabFailure("colab_output_checksum_mismatch", "invalid chunk base64") from None
    raise ColabFailure("colab_output_checksum_mismatch", "missing chunk marker")


def _verify_state_binding(
    record: object,
    *,
    schema: str,
    run_id: str,
    input_sha256: str,
    spec_sha256: str,
) -> dict:
    if (
        not isinstance(record, dict)
        or record.get("schema") != schema
        or record.get("run_id") != run_id
        or record.get("input_sha256") != input_sha256
        or record.get("spec_sha256") != spec_sha256
    ):
        raise ColabFailure("colab_stale_state", f"remote state does not match run {run_id}")
    return record


def _verify_completed_result(
    status: dict,
    *,
    run_id: str,
    input_sha256: str,
    spec_sha256: str,
    outputs: tuple[str, ...],
    max_output_bytes: int,
) -> tuple[dict, dict[str, dict[str, int | str]]]:
    record = _verify_state_binding(
        status.get("result"),
        schema=_DETACHED_RESULT_SCHEMA,
        run_id=run_id,
        input_sha256=input_sha256,
        spec_sha256=spec_sha256,
    )
    timed_out = record.get("timed_out")
    if type(timed_out) is not bool:
        raise ColabFailure("colab_run_state_invalid")
    if timed_out:
        raise ColabFailure("colab_run_timeout", str(record.get("error") or ""))
    error = record.get("error")
    if error is not None:
        if isinstance(error, str) and error.startswith("stale_output_before_start:"):
            raise ColabFailure("colab_stale_output", error)
        if isinstance(error, str) and error.startswith(("missing_output:", "invalid_output")):
            raise ColabFailure("colab_output_missing", error)
        raise ColabFailure("colab_execution_failed", str(error))
    exit_code = record.get("exit_code")
    if type(exit_code) is not int:
        raise ColabFailure("colab_run_state_invalid")
    if exit_code != 0:
        tail = str(record.get("stderr_tail") or record.get("stdout_tail") or "")[-500:]
        detail = f"exit_code={exit_code}: {tail}" if tail else f"exit_code={exit_code}"
        raise ColabFailure("colab_execution_failed", detail)
    files = record.get("files")
    verified_files = status.get("verified_files")
    if (
        not isinstance(files, dict)
        or not isinstance(verified_files, dict)
        or set(files) != set(outputs)
        or set(verified_files) != set(outputs)
    ):
        raise ColabFailure("colab_run_state_invalid", "output manifest mismatch")
    checked: dict[str, dict[str, int | str]] = {}
    for name in outputs:
        recorded = files[name]
        live = verified_files[name]
        if (
            not isinstance(recorded, dict)
            or type(recorded.get("size")) is not int
            or not 0 <= recorded["size"] <= max_output_bytes
            or not isinstance(recorded.get("sha256"), str)
            or not SHA256_HEX.fullmatch(recorded["sha256"])
        ):
            raise ColabFailure("colab_run_state_invalid", name)
        if live is None:
            raise ColabFailure("colab_output_missing", name)
        if live != recorded:
            raise ColabFailure("colab_output_checksum_mismatch", name)
        checked[name] = {"size": recorded["size"], "sha256": recorded["sha256"]}
    return record, checked


def _validate_detached_request(
    *,
    code: str,
    input_sha256: str,
    run_id: str | None,
    outputs: Sequence[str],
    fetch: Mapping[str, Path] | None,
    work_dir: str | None,
    state_root: str,
    max_run_seconds: float,
    poll_interval_seconds: float,
    readback_chunk_bytes: int,
    max_output_bytes: int,
    max_helper_sessions: int,
    max_poll_errors: int,
) -> tuple[str, str, str, tuple[str, ...], dict[str, Path], str, str, str, float, float]:
    if not isinstance(code, str) or not code.strip():
        raise ValueError("Colab detached code must be nonempty Python source")
    encoded = code.encode("utf-8")
    if len(encoded) > MAX_PROGRAM_BYTES:
        raise ValueError("Colab detached code must be <=128 KiB")
    compile(code, "<colab-detached-task>", "exec")
    validated_run_id = _validate_run_id(run_id)
    validated_input = _validate_sha256(input_sha256)
    validated_outputs = _validate_outputs(outputs)
    validated_fetch = _validate_fetch(fetch, validated_outputs)
    validated_root = _validate_posix_dir(state_root, "state_root")
    state_dir = str(PurePosixPath(validated_root) / f"bayn-run-{validated_run_id}")
    validated_work = (
        str(PurePosixPath(state_dir) / "work") if work_dir is None else _validate_posix_dir(work_dir, "work_dir")
    )
    if validated_work == state_dir:
        raise ValueError("work_dir must be distinct from the run state directory")
    validated_timeout = _validate_positive_bound(
        max_run_seconds, "max_run_seconds", minimum=0.1, maximum=MAX_LEASE_MINUTES * 60
    )
    validated_poll = _validate_positive_bound(poll_interval_seconds, "poll_interval_seconds", minimum=0.01)
    if type(readback_chunk_bytes) is not int or not MIN_READBACK_CHUNK_BYTES <= readback_chunk_bytes <= CHUNK_BYTES:
        raise ValueError(f"readback_chunk_bytes must be {MIN_READBACK_CHUNK_BYTES}..{CHUNK_BYTES}")
    if type(max_output_bytes) is not int or max_output_bytes < 1:
        raise ValueError("max_output_bytes must be a positive integer")
    if type(max_helper_sessions) is not int or not 1 <= max_helper_sessions <= 10:
        raise ValueError("max_helper_sessions must be 1..10")
    if type(max_poll_errors) is not int or not 1 <= max_poll_errors <= 20:
        raise ValueError("max_poll_errors must be 1..20")
    code_sha256 = hashlib.sha256(encoded).hexdigest()
    spec_sha256 = _detached_spec_sha256(
        validated_run_id, validated_input, code_sha256, validated_outputs, validated_work
    )
    return (
        validated_run_id,
        validated_input,
        code_sha256,
        validated_outputs,
        validated_fetch,
        state_dir,
        validated_work,
        spec_sha256,
        validated_timeout,
        validated_poll,
    )


async def run_detached(
    call: ToolCall,
    *,
    runtime: str,
    session: str,
    code: str,
    input_sha256: str,
    run_id: str | None = None,
    outputs: Sequence[str] = (),
    fetch: Mapping[str, Path] | None = None,
    work_dir: str | None = None,
    state_root: str = "/tmp",
    max_run_seconds: float = DEFAULT_DETACHED_TIMEOUT_SECONDS,
    poll_interval_seconds: float = DEFAULT_POLL_INTERVAL_SECONDS,
    readback_chunk_bytes: int = DEFAULT_READBACK_CHUNK_BYTES,
    max_output_bytes: int = DEFAULT_MAX_OUTPUT_BYTES,
    max_helper_sessions: int = DEFAULT_MAX_HELPER_SESSIONS,
    max_poll_errors: int = DEFAULT_MAX_POLL_ERRORS,
    helper_sessions: list[str] | None = None,
    sleep: Callable[[float], Awaitable[None]] = asyncio.sleep,
    clock: Callable[[], float] = time.monotonic,
) -> dict:
    """Launch once in run-scoped state, poll with short commands, and recover 502s via runtime-only helper sessions."""
    if not isinstance(runtime, str) or not RUNTIME.fullmatch(runtime):
        raise ValueError("runtime must match runtimes/<id>")
    _validate_session_for_runtime(runtime, session)
    (
        validated_run_id,
        validated_input,
        code_sha256,
        validated_outputs,
        validated_fetch,
        state_dir,
        validated_work,
        spec_sha256,
        validated_timeout,
        validated_poll,
    ) = _validate_detached_request(
        code=code,
        input_sha256=input_sha256,
        run_id=run_id,
        outputs=outputs,
        fetch=fetch,
        work_dir=work_dir,
        state_root=state_root,
        max_run_seconds=max_run_seconds,
        poll_interval_seconds=poll_interval_seconds,
        readback_chunk_bytes=readback_chunk_bytes,
        max_output_bytes=max_output_bytes,
        max_helper_sessions=max_helper_sessions,
        max_poll_errors=max_poll_errors,
    )
    launch_code = _detached_launch_code(
        state_dir=state_dir,
        work_dir=validated_work,
        run_id=validated_run_id,
        input_sha256=validated_input,
        code_sha256=code_sha256,
        spec_sha256=spec_sha256,
        outputs=validated_outputs,
        max_run_seconds=validated_timeout,
        code=code,
    )
    status_code = _detached_status_code(state_dir, validated_work, validated_outputs)

    opened_helpers: list[str] = []
    active_session: str | None = session
    using_helper = False
    helper_opens = 0
    started_mono = clock()
    waited = 0.0

    def _track_helper(name: str) -> None:
        if name not in opened_helpers:
            opened_helpers.append(name)
        if helper_sessions is not None and name not in helper_sessions:
            helper_sessions.append(name)

    async def _close_helper(name: str) -> None:
        try:
            await call("delete_session", {"name": name})
        except ColabFailure:
            return
        if name in opened_helpers:
            opened_helpers.remove(name)
        if helper_sessions is not None and name in helper_sessions:
            helper_sessions.remove(name)

    def _check_execute_reply(result: dict) -> dict:
        if result.get("outputTruncated"):
            raise ColabFailure("colab_output_truncated")
        error = result.get("executionError")
        if error:
            raise ColabFailure("colab_execution_failed", str(error.get("name", "")) if isinstance(error, dict) else "")
        return result

    async def _run_short_readonly(short_code: str, *, prefer_helper: bool = False) -> dict:
        nonlocal active_session, using_helper, helper_opens, waited
        if prefer_helper and not using_helper:
            active_session = None
            using_helper = True
        rate_delays = iter((15.0, 30.0, 60.0))
        short_delays = iter((0.5, 1.0, 2.0, 4.0, 8.0, 15.0))
        errors = 0
        session_exec_id: str | None = None
        while True:
            using_runtime_target = active_session is None
            if using_runtime_target:
                if helper_opens >= max_helper_sessions:
                    raise ColabFailure("colab_helper_session_limit_reached")
                args = {"runtime": runtime, "code": short_code}
            else:
                if session_exec_id is None:
                    session_exec_id = str(uuid.uuid4())
                args = {"session": active_session, "executionId": session_exec_id, "code": short_code}
            try:
                reply = await call("execute_code", args)
            except ColabFailure as exc:
                if exc.code == "RATE_LIMITED":
                    delay = next(rate_delays, None)
                    if delay is None:
                        raise
                    await sleep(delay)
                    waited += delay
                    continue
                if exc.code not in RECOVERABLE_EXECUTE_ERRORS:
                    raise
                errors += 1
                if using_runtime_target:
                    helper_opens += 1
                else:
                    failed_session = active_session
                    active_session = None
                    session_exec_id = None
                    if using_helper and failed_session is not None:
                        await _close_helper(failed_session)
                    using_helper = True
                if errors > max_poll_errors or helper_opens >= max_helper_sessions:
                    raise
                delay = min(validated_poll, next(short_delays, validated_poll))
                await sleep(delay)
                waited += delay
                continue
            if using_runtime_target:
                returned_session = reply.get("session")
                if returned_session is not None:
                    validated_helper = _validate_session_for_runtime(runtime, returned_session)
                    helper_opens += 1
                    active_session = validated_helper
                    using_helper = True
                    _track_helper(validated_helper)
            return _check_execute_reply(reply)

    try:
        # Phase 1: launch ONCE on the primary session. Retry only definite HTTP 429 rate limits with the same
        # executionId. On any 502/timeout/unavailable, never replay launch; probe remote state via a helper session.
        launch_args = {"session": session, "executionId": str(uuid.uuid4()), "code": launch_code}
        launch_rate_delays = iter((15.0, 30.0, 60.0))
        status: dict | None = None
        while True:
            started_mono = clock()
            waited = 0.0
            try:
                launch_reply = _check_execute_reply(await call("execute_code", launch_args))
            except ColabFailure as exc:
                if exc.code == "RATE_LIMITED":
                    delay = next(launch_rate_delays, None)
                    if delay is None:
                        raise
                    await sleep(delay)
                    continue
                if exc.code not in RECOVERABLE_EXECUTE_ERRORS:
                    raise
                # Launch outcome is ambiguous (e.g. HTTP 502 after start): inspect disk via a runtime-only helper.
                status = _parse_detached_json(await _run_short_readonly(status_code, prefer_helper=True))
                if status.get("state") == "not_started":
                    confirm = min(validated_poll, 2.0)
                    await sleep(confirm)
                    waited += confirm
                    status = _parse_detached_json(await _run_short_readonly(status_code))
                    if status.get("state") == "not_started":
                        raise ColabFailure(
                            "colab_launch_unconfirmed",
                            "launch failed with transport error and remote state was not created",
                        ) from None
                break
            status = _parse_detached_json(launch_reply)
            if status.get("state") == "stale_output":
                raise ColabFailure("colab_stale_output", f"pre-existing outputs: {status.get('files')}")
            if status.get("state") == "done":
                # Always run a status check so live on-disk checksums are verified against done.json.
                status = _parse_detached_json(await _run_short_readonly(status_code))
            break

        # Phase 2: bounded polling using short stateless commands.
        poll_grace = min(60.0, max(validated_poll * 2.0, min(10.0, validated_timeout)))
        client_deadline = validated_timeout + poll_grace
        polls = 0
        starting_polls = 0
        last_pid: int | None = None
        last_pid_starttime: str | None = None

        while True:
            state = status.get("state")
            if state == "done":
                break
            if state == "corrupt":
                raise ColabFailure("colab_stale_state", f"corrupt {status.get('file', 'state')}")
            if state == "not_started":
                raise ColabFailure("colab_launch_unconfirmed", "run state disappeared before completion")
            if state == "lost":
                started_meta = _verify_state_binding(
                    status.get("started"),
                    schema=_DETACHED_STARTED_SCHEMA,
                    run_id=validated_run_id,
                    input_sha256=validated_input,
                    spec_sha256=spec_sha256,
                )
                raise ColabFailure("colab_worker_exited_without_result", f"pid={started_meta.get('pid')}")
            if state == "starting":
                _verify_state_binding(
                    status.get("claim"),
                    schema=_DETACHED_CLAIM_SCHEMA,
                    run_id=validated_run_id,
                    input_sha256=validated_input,
                    spec_sha256=spec_sha256,
                )
                starting_polls += 1
                if starting_polls > 3:
                    raise ColabFailure("colab_launch_incomplete", "launch claim never produced started.json")
            elif state == "running":
                started_meta = _verify_state_binding(
                    status.get("started"),
                    schema=_DETACHED_STARTED_SCHEMA,
                    run_id=validated_run_id,
                    input_sha256=validated_input,
                    spec_sha256=spec_sha256,
                )
                if type(started_meta.get("pid")) is int and started_meta["pid"] > 0:
                    last_pid = started_meta["pid"]
                    pid_st = started_meta.get("pid_starttime")
                    last_pid_starttime = pid_st if isinstance(pid_st, str) else None
                starting_polls = 0
            else:
                raise ColabFailure("colab_run_state_invalid")

            elapsed = max(waited, clock() - started_mono)
            if elapsed >= client_deadline:
                if last_pid is not None:
                    with suppress(ColabFailure):
                        await _run_short_readonly(_detached_stop_code(last_pid, last_pid_starttime))
                raise ColabFailure("colab_run_timeout", f"exceeded {validated_timeout}s run bound")
            step = min(validated_poll, client_deadline - elapsed)
            await sleep(step)
            waited += step
            polls += 1
            status = _parse_detached_json(await _run_short_readonly(status_code))

        # Phase 3: validate atomic completion, exit status, and exact on-disk file checksums.
        record, verified_files = _verify_completed_result(
            status,
            run_id=validated_run_id,
            input_sha256=validated_input,
            spec_sha256=spec_sha256,
            outputs=validated_outputs,
            max_output_bytes=max_output_bytes,
        )

        # Phase 4: verified chunked readback of requested outputs (resilient to 502 via helper sessions).
        fetched_paths: dict[str, str] = {}
        for name, dest in validated_fetch.items():
            meta = verified_files[name]
            expected_size = int(meta["size"])
            expected_sha = str(meta["sha256"])
            digest = hashlib.sha256()
            chunk_size = readback_chunk_bytes
            with TemporaryFile() as spool:
                offset = 0
                while offset < expected_size:
                    want = min(chunk_size, expected_size - offset)
                    try:
                        reply = await _run_short_readonly(_detached_readback_code(validated_work, name, offset, want))
                    except ColabFailure as exc:
                        if exc.code == "colab_output_truncated" and chunk_size > MIN_READBACK_CHUNK_BYTES:
                            chunk_size = max(MIN_READBACK_CHUNK_BYTES, chunk_size // 2)
                            continue
                        raise
                    raw = _parse_detached_chunk(reply)
                    if len(raw) != want:
                        raise ColabFailure("colab_output_checksum_mismatch", f"{name}: length mismatch")
                    digest.update(raw)
                    spool.write(raw)
                    offset += len(raw)
                if digest.hexdigest() != expected_sha:
                    raise ColabFailure("colab_output_checksum_mismatch", f"{name}: sha256 mismatch")
                spool.seek(0)
                try:
                    with dest.open("xb") as target:
                        shutil.copyfileobj(spool, target)
                except BaseException:
                    dest.unlink(missing_ok=True)
                    raise
            fetched_paths[name] = str(dest)

        return {
            "schema": _DETACHED_RESULT_SCHEMA,
            "run_id": validated_run_id,
            "input_sha256": validated_input,
            "code_sha256": code_sha256,
            "spec_sha256": spec_sha256,
            "exit_code": 0,
            "timed_out": False,
            "elapsed_seconds": record.get("elapsed_seconds"),
            "files": verified_files,
            "fetched": fetched_paths,
            "stdout": record.get("stdout"),
            "stdout_tail": record.get("stdout_tail", ""),
            "stderr_tail": record.get("stderr_tail", ""),
            "recovered_via_helper_session": bool(opened_helpers or using_helper),
            "helper_sessions_used": len(opened_helpers),
            "polls": polls,
        }
    finally:
        if helper_sessions is None:
            for helper in reversed(list(opened_helpers)):
                await _close_helper(helper)


async def _run_allocated(
    workload: Workload,
    call: ToolCall,
    *,
    accelerator: str = "L4",
    lease_minutes: int = DEFAULT_LEASE_MINUTES,
    pace_opaque_execute_errors: bool = False,
    wait_for_capacity_seconds: float = 0,
    capacity_retry_interval: float = DEFAULT_CAPACITY_RETRY_INTERVAL,
    sleep: Callable[[float], Awaitable[None]] = asyncio.sleep,
    session_workload: Callable[[Execute, str, str, list[str]], Awaitable[dict]] | None = None,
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
                _session_workload=session_workload,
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
    return await _run_allocated(
        workload,
        call,
        accelerator=accelerator,
        lease_minutes=lease_minutes,
        pace_opaque_execute_errors=pace_opaque_execute_errors,
        wait_for_capacity_seconds=wait_for_capacity_seconds,
        capacity_retry_interval=capacity_retry_interval,
        sleep=sleep,
    )


async def run_job(
    code: str,
    call: ToolCall,
    *,
    input_sha256: str,
    run_id: str | None = None,
    outputs: Sequence[str] = (),
    fetch: Mapping[str, Path] | None = None,
    prepare: Callable[[Execute], Awaitable[None]] | None = None,
    work_dir: str | None = None,
    state_root: str = "/tmp",
    accelerator: str = "L4",
    lease_minutes: int = DEFAULT_LEASE_MINUTES,
    max_run_seconds: float = DEFAULT_DETACHED_TIMEOUT_SECONDS,
    poll_interval_seconds: float = DEFAULT_POLL_INTERVAL_SECONDS,
    readback_chunk_bytes: int = DEFAULT_READBACK_CHUNK_BYTES,
    max_output_bytes: int = DEFAULT_MAX_OUTPUT_BYTES,
    max_helper_sessions: int = DEFAULT_MAX_HELPER_SESSIONS,
    max_poll_errors: int = DEFAULT_MAX_POLL_ERRORS,
    pace_opaque_execute_errors: bool = False,
    wait_for_capacity_seconds: float = 0,
    capacity_retry_interval: float = DEFAULT_CAPACITY_RETRY_INTERVAL,
    sleep: Callable[[float], Awaitable[None]] = asyncio.sleep,
    clock: Callable[[], float] = time.monotonic,
) -> dict:
    """Allocate one scoped runtime, run one bounded non-restarting job with 502 helper recovery, and verify cleanup."""
    validated_run_id, *_ = _validate_detached_request(
        code=code,
        input_sha256=input_sha256,
        run_id=run_id,
        outputs=outputs,
        fetch=fetch,
        work_dir=work_dir,
        state_root=state_root,
        max_run_seconds=max_run_seconds,
        poll_interval_seconds=poll_interval_seconds,
        readback_chunk_bytes=readback_chunk_bytes,
        max_output_bytes=max_output_bytes,
        max_helper_sessions=max_helper_sessions,
        max_poll_errors=max_poll_errors,
    )

    async def _unused(_execute: Execute) -> dict:
        raise AssertionError("session_workload must be invoked")

    async def _session_workload(execute: Execute, runtime: str, session: str, helper_sessions: list[str]) -> dict:
        if prepare is not None:
            await prepare(execute)
        return await run_detached(
            call,
            runtime=runtime,
            session=session,
            code=code,
            input_sha256=input_sha256,
            run_id=validated_run_id,
            outputs=outputs,
            fetch=fetch,
            work_dir=work_dir,
            state_root=state_root,
            max_run_seconds=max_run_seconds,
            poll_interval_seconds=poll_interval_seconds,
            readback_chunk_bytes=readback_chunk_bytes,
            max_output_bytes=max_output_bytes,
            max_helper_sessions=max_helper_sessions,
            max_poll_errors=max_poll_errors,
            helper_sessions=helper_sessions,
            sleep=sleep,
            clock=clock,
        )

    return await _run_allocated(
        _unused,
        call,
        accelerator=accelerator,
        lease_minutes=lease_minutes,
        pace_opaque_execute_errors=pace_opaque_execute_errors,
        wait_for_capacity_seconds=wait_for_capacity_seconds,
        capacity_retry_interval=capacity_retry_interval,
        sleep=sleep,
        session_workload=_session_workload,
    )


def _detached_payload_task(payload: Payload) -> str:
    launcher = payload.launcher()
    return (
        "import io, json\n"
        "from contextlib import redirect_stdout\n"
        "from pathlib import Path\n"
        "_buf = io.StringIO()\n"
        "with redirect_stdout(_buf):\n"
        f"    exec(compile({launcher!r}, 'bayn_colab_launcher.py', 'exec'), {{}})\n"
        "_out = _buf.getvalue().strip()\n"
        "if not _out:\n"
        "    raise RuntimeError('Colab launcher produced no receipt')\n"
        "_receipt = json.loads(_out.splitlines()[-1])\n"
        "Path('receipt.json').write_text(json.dumps(_receipt, sort_keys=True, allow_nan=False), encoding='utf-8')\n"
        "print(json.dumps(_receipt, sort_keys=True, allow_nan=False))\n"
    )


async def run_payload(
    payload: Payload,
    call: ToolCall,
    *,
    accelerator: str = "L4",
    lease_minutes: int = DEFAULT_LEASE_MINUTES,
    wait_for_capacity_seconds: float = 0,
    capacity_retry_interval: float = DEFAULT_CAPACITY_RETRY_INTERVAL,
    detached: bool = False,
    max_run_seconds: float = DEFAULT_DETACHED_TIMEOUT_SECONDS,
    poll_interval_seconds: float = DEFAULT_POLL_INTERVAL_SECONDS,
    state_root: str = "/tmp",
    sleep: Callable[[float], Awaitable[None]] = asyncio.sleep,
    clock: Callable[[], float] = time.monotonic,
) -> dict:
    if not detached:
        return await run_workload(
            _payload_workload(payload, sleep=sleep),
            call,
            accelerator=accelerator,
            lease_minutes=lease_minutes,
            wait_for_capacity_seconds=wait_for_capacity_seconds,
            capacity_retry_interval=capacity_retry_interval,
            sleep=sleep,
        )

    async def prepare(execute: Execute) -> None:
        await _upload_payload_chunks(payload, execute, sleep=sleep)

    with TemporaryDirectory(prefix="bayn-colab-receipt-") as tmp_dir:
        receipt_path = Path(tmp_dir) / "receipt.json"
        job = await run_job(
            _detached_payload_task(payload),
            call,
            input_sha256=payload.sha256,
            outputs=("receipt.json",),
            fetch={"receipt.json": receipt_path},
            prepare=prepare,
            state_root=state_root,
            accelerator=accelerator,
            lease_minutes=lease_minutes,
            max_run_seconds=max_run_seconds,
            poll_interval_seconds=poll_interval_seconds,
            wait_for_capacity_seconds=wait_for_capacity_seconds,
            capacity_retry_interval=capacity_retry_interval,
            sleep=sleep,
            clock=clock,
        )
        receipt = _verify_payload_receipt(payload, receipt_path.read_text(encoding="utf-8"))
        return {
            **receipt,
            "accelerator": job["accelerator"],
            "lease_minutes": job["lease_minutes"],
            "runtimes_after_cleanup": job["runtimes_after_cleanup"],
            "run_id": job["run_id"],
            "recovered_via_helper_session": job["recovered_via_helper_session"],
        }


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
    _session_workload: Callable[[Execute, str, str, list[str]], Awaitable[dict]] | None = None,
) -> dict | object | None:
    # The gateway can expire this opt-in lease even if SIGKILL or eviction prevents the finalizer from running.
    runtime_id = f"bayn-exp-{int(time.time()) + lease_minutes * 60}-{uuid.uuid4().hex[:16]}"
    request = {"runtime": {"runtimeSpec": spec}, "runtimeId": runtime_id, "requestId": str(uuid.uuid4())}
    runtime, session = None, None
    helper_sessions: list[str] = []

    async def cleanup() -> None:
        # Runtime deletion also terminates a session whose explicit deletion failed.
        for helper in reversed(list(helper_sessions)):
            with suppress(ColabFailure):
                await retry("delete_session", {"name": helper})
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

        if _session_workload is not None:
            receipt = await _session_workload(execute, runtime, session, helper_sessions)
        else:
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


async def _run_on_bridge_transport(runner: Callable[[ToolCall], Awaitable[dict]]) -> dict:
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
            receipt = await runner(call)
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


async def run_workload_on_bridge(
    workload: Workload,
    *,
    accelerator: str = "L4",
    lease_minutes: int = DEFAULT_LEASE_MINUTES,
    pace_opaque_execute_errors: bool = False,
    wait_for_capacity_seconds: float = 0,
    capacity_retry_interval: float = DEFAULT_CAPACITY_RETRY_INTERVAL,
) -> dict:
    return await _run_on_bridge_transport(
        lambda call: run_workload(
            workload,
            call,
            accelerator=accelerator,
            lease_minutes=lease_minutes,
            pace_opaque_execute_errors=pace_opaque_execute_errors,
            wait_for_capacity_seconds=wait_for_capacity_seconds,
            capacity_retry_interval=capacity_retry_interval,
        )
    )


async def run_job_on_bridge(
    code: str,
    *,
    input_sha256: str,
    run_id: str | None = None,
    outputs: Sequence[str] = (),
    fetch: Mapping[str, Path] | None = None,
    prepare: Callable[[Execute], Awaitable[None]] | None = None,
    work_dir: str | None = None,
    state_root: str = "/tmp",
    accelerator: str = "L4",
    lease_minutes: int = DEFAULT_LEASE_MINUTES,
    max_run_seconds: float = DEFAULT_DETACHED_TIMEOUT_SECONDS,
    poll_interval_seconds: float = DEFAULT_POLL_INTERVAL_SECONDS,
    readback_chunk_bytes: int = DEFAULT_READBACK_CHUNK_BYTES,
    max_output_bytes: int = DEFAULT_MAX_OUTPUT_BYTES,
    max_helper_sessions: int = DEFAULT_MAX_HELPER_SESSIONS,
    max_poll_errors: int = DEFAULT_MAX_POLL_ERRORS,
    pace_opaque_execute_errors: bool = False,
    wait_for_capacity_seconds: float = 0,
    capacity_retry_interval: float = DEFAULT_CAPACITY_RETRY_INTERVAL,
) -> dict:
    return await _run_on_bridge_transport(
        lambda call: run_job(
            code,
            call,
            input_sha256=input_sha256,
            run_id=run_id,
            outputs=outputs,
            fetch=fetch,
            prepare=prepare,
            work_dir=work_dir,
            state_root=state_root,
            accelerator=accelerator,
            lease_minutes=lease_minutes,
            max_run_seconds=max_run_seconds,
            poll_interval_seconds=poll_interval_seconds,
            readback_chunk_bytes=readback_chunk_bytes,
            max_output_bytes=max_output_bytes,
            max_helper_sessions=max_helper_sessions,
            max_poll_errors=max_poll_errors,
            pace_opaque_execute_errors=pace_opaque_execute_errors,
            wait_for_capacity_seconds=wait_for_capacity_seconds,
            capacity_retry_interval=capacity_retry_interval,
        )
    )


async def run_on_bridge(
    payload: Payload,
    *,
    accelerator: str = "L4",
    lease_minutes: int = DEFAULT_LEASE_MINUTES,
    wait_for_capacity_seconds: float = 0,
    capacity_retry_interval: float = DEFAULT_CAPACITY_RETRY_INTERVAL,
    detached: bool = False,
    max_run_seconds: float = DEFAULT_DETACHED_TIMEOUT_SECONDS,
    poll_interval_seconds: float = DEFAULT_POLL_INTERVAL_SECONDS,
) -> dict:
    if not detached:
        return await run_workload_on_bridge(
            _payload_workload(payload),
            accelerator=accelerator,
            lease_minutes=lease_minutes,
            wait_for_capacity_seconds=wait_for_capacity_seconds,
            capacity_retry_interval=capacity_retry_interval,
        )
    return await _run_on_bridge_transport(
        lambda call: run_payload(
            payload,
            call,
            accelerator=accelerator,
            lease_minutes=lease_minutes,
            wait_for_capacity_seconds=wait_for_capacity_seconds,
            capacity_retry_interval=capacity_retry_interval,
            detached=True,
            max_run_seconds=max_run_seconds,
            poll_interval_seconds=poll_interval_seconds,
        )
    )
