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
import signal
import time
import uuid
import zipfile
from collections.abc import Awaitable, Callable, Iterator, Sequence
from contextlib import suppress
from dataclasses import dataclass
from datetime import timedelta
from itertools import chain
from pathlib import Path, PurePosixPath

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
DEFAULT_JOB_TIMEOUT_SECONDS = 1200.0
JOB_LEASE_HEADROOM_SECONDS = 300.0
DEFAULT_POLL_INTERVAL_SECONDS = 15.0
MAX_JOB_OUTPUT_BYTES = 32 * 1024 * 1024
DEFAULT_MAX_HELPER_SESSIONS = 3
MAX_JOB_POLL_ERRORS = 6
RECOVERABLE_EXECUTE_ERRORS = frozenset(
    {"colab_upstream_error", "colab_upstream_timeout", "DEADLINE_EXCEEDED", "UNAVAILABLE"}
)
_JOB_MARKER = "BAYN_JOB_JSON:"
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


_JOB_RUNNER_SOURCE = """\
import hashlib, json, os, signal, stat, subprocess, sys, time
from pathlib import Path
def _tail(path, limit=4000):
    if not path.is_file(): return ""
    with path.open("rb") as f:
        f.seek(max(0, os.fstat(f.fileno()).st_size - limit))
        return f.read(limit).decode("utf-8", errors="replace")
spec = json.loads(Path(sys.argv[1]).read_text(encoding="utf-8"))
state_dir, work_dir = Path(spec["state_dir"]), Path(spec["work_dir"])
root, outputs, limit = work_dir.resolve(), list(spec["outputs"]), float(spec["max_run_seconds"])
started_at, t0 = time.time(), time.monotonic()
out_p, err_p = state_dir / "stdout.log", state_dir / "stderr.log"
stale = [n for n in outputs if (work_dir / n).exists() or (work_dir / n).is_symlink()]
exit_code, timed_out, error, files = None, False, None, {}
def pgid_alive(pgid):
    try: os.killpg(pgid, 0)
    except ProcessLookupError: return False
    if not Path("/proc").is_dir(): return True
    for p in Path("/proc").iterdir():
        if not p.name.isdigit(): continue
        try:
            s = (p / "stat").read_text().rsplit(")", 1)[1].split()
            if int(s[2]) == pgid and s[0] not in ("Z", "X"): return True
        except (OSError, IndexError, ValueError): pass
    return False
if stale: error = "stale_output_before_start:" + ",".join(stale)
else:
    try:
        env = dict(os.environ)
        env["PYTHONPATH"] = str(work_dir) + (os.pathsep + env["PYTHONPATH"] if env.get("PYTHONPATH") else "")
        with out_p.open("wb") as out_f, err_p.open("wb") as err_f:
            child = subprocess.Popen(
                [sys.executable, "-u", str(state_dir / "task.py")],
                cwd=str(work_dir), env=env, stdin=subprocess.DEVNULL,
                stdout=out_f, stderr=err_f, start_new_session=True,
            )
            try: exit_code = child.wait(timeout=limit)
            except subprocess.TimeoutExpired:
                timed_out, exit_code, error = True, 124, f"timeout_after_{limit}s"
                grace = min(2.0, max(0.2, limit / 2.0))
                try: os.killpg(child.pid, signal.SIGTERM)
                except ProcessLookupError: pass
                end = time.monotonic() + grace
                try: child.wait(timeout=grace)
                except subprocess.TimeoutExpired: pass
                while pgid_alive(child.pid):
                    if time.monotonic() >= end:
                        try: os.killpg(child.pid, signal.SIGKILL)
                        except ProcessLookupError: pass
                        try: child.wait(timeout=2.0)
                        except subprocess.TimeoutExpired: pass
                        kill_end = time.monotonic() + 2.0
                        while time.monotonic() < kill_end and pgid_alive(child.pid):
                            time.sleep(0.02)
                        break
                    time.sleep(0.02)
    except Exception as exc: error = f"runner_error:{type(exc).__name__}:{exc}"
if not timed_out and error is None and exit_code == 0:
    for n in outputs:
        target = work_dir / n
        if target.is_symlink() or not target.is_file() or not target.resolve().is_relative_to(root):
            error, files = f"missing_output:{n}", {}; break
        try:
            fd = os.open(str(target), os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0))
            with os.fdopen(fd, "rb") as f:
                st = os.fstat(f.fileno())
                if not stat.S_ISREG(st.st_mode): raise ValueError("not a regular file")
                files[n] = {"size": st.st_size, "sha256": hashlib.file_digest(f, "sha256").hexdigest()}
        except (OSError, ValueError): error, files = f"invalid_output:{n}", {}; break
tmp = state_dir / f"done.json.tmp.{os.getpid()}"
done = {
    "schema": "bayn.colab.run-result.v1", "run_id": spec["run_id"],
    "input_sha256": spec["input_sha256"], "spec_sha256": spec["spec_sha256"],
    "exit_code": exit_code, "timed_out": timed_out, "error": error,
    "started_at": started_at, "finished_at": time.time(), "elapsed_seconds": round(time.monotonic() - t0, 6),
    "files": files, "stdout_tail": _tail(out_p), "stderr_tail": _tail(err_p),
}
with open(tmp, "wb") as f:
    f.write(json.dumps(done, sort_keys=True, allow_nan=False).encode()); f.flush(); os.fsync(f.fileno())
os.replace(tmp, state_dir / "done.json")
"""


def _job_spec_sha256(run_id: str, input_sha256: str, code_sha256: str, outputs: tuple[str, ...], work_dir: str) -> str:
    raw = json.dumps(
        {
            "run_id": run_id,
            "input_sha256": input_sha256,
            "code_sha256": code_sha256,
            "outputs": list(outputs),
            "work_dir": work_dir,
        },
        sort_keys=True,
        separators=(",", ":"),
    ).encode("utf-8")
    return hashlib.sha256(raw).hexdigest()


def _job_launch_code(spec: dict, code: str, code_sha256: str) -> str:
    task_b64 = base64.b64encode(code.encode("utf-8")).decode("ascii")
    runner_b64 = base64.b64encode(_JOB_RUNNER_SOURCE.encode("utf-8")).decode("ascii")
    spawner = (
        "import json, pathlib, subprocess, sys\n"
        "with open(sys.argv[2], 'ab') as log:\n"
        "    p = subprocess.Popen([sys.executable, '-u', sys.argv[1], sys.argv[3]], cwd=sys.argv[4], "
        "stdin=subprocess.DEVNULL, stdout=log, stderr=subprocess.STDOUT, start_new_session=True, close_fds=True)\n"
        "try: st = pathlib.Path(f'/proc/{p.pid}/stat').read_text('ascii').rsplit(')', 1)[1].split()[19]\n"
        "except (OSError, IndexError): st = None\n"
        "print(json.dumps([p.pid, st]))\n"
    )
    return f"""\
import base64, hashlib, json, os, subprocess, sys, time
from pathlib import Path
spec = {spec!r}
state_dir, work_dir, outputs = Path(spec["state_dir"]), Path(spec["work_dir"]), spec["outputs"]
done_p, started_p, launch_p = state_dir / "done.json", state_dir / "started.json", state_dir / "launch.json"
def _emit(data): print({_JOB_MARKER!r} + json.dumps(data, sort_keys=True, allow_nan=False), flush=True)
def _existing():
    for state, path, key in (
        ("done", done_p, "result"),
        ("running", started_p, "started"),
        ("starting", launch_p, "claim"),
    ):
        if path.exists():
            try: _emit({{"state": state, key: json.loads(path.read_text(encoding="utf-8"))}})
            except (OSError, ValueError): _emit({{"state": "corrupt", "file": path.name}})
            return True
    return False
state_dir.mkdir(mode=0o700, parents=True, exist_ok=True)
if not _existing():
    work_dir.mkdir(mode=0o700, parents=True, exist_ok=True)
    stale = [n for n in outputs if (work_dir / n).exists() or (work_dir / n).is_symlink()]
    if stale: _emit({{"state": "stale_output", "files": stale}})
    else:
        try: fd = os.open(str(launch_p), os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600)
        except FileExistsError: _existing()
        else:
            with os.fdopen(fd, "wb") as f:
                f.write(json.dumps(spec, sort_keys=True, allow_nan=False).encode()); f.flush(); os.fsync(f.fileno())
            task = base64.b64decode({task_b64!r}, validate=True)
            if hashlib.sha256(task).hexdigest() != {code_sha256!r}: raise ValueError("task code SHA-256 mismatch")
            (state_dir / "task.py").write_bytes(task)
            (state_dir / "runner.py").write_bytes(base64.b64decode({runner_b64!r}, validate=True))
            cmd = [
                sys.executable, "-c", {spawner!r}, str(state_dir / "runner.py"),
                str(state_dir / "runner.log"), str(launch_p), str(work_dir),
            ]
            out = subprocess.run(cmd, check=True, capture_output=True, text=True, timeout=30).stdout.strip()
            pid, pid_st = json.loads(out.splitlines()[-1])
            started = {{
                "run_id": spec["run_id"], "input_sha256": spec["input_sha256"], "spec_sha256": spec["spec_sha256"],
                "pid": pid, "pid_starttime": pid_st, "started_at": time.time(),
            }}
            tmp = state_dir / f"started.json.tmp.{{os.getpid()}}"
            with open(tmp, "wb") as f:
                f.write(json.dumps(started, sort_keys=True, allow_nan=False).encode()); f.flush(); os.fsync(f.fileno())
            os.replace(tmp, started_p)
            _emit({{"state": "running", "started": started}})
"""


def _job_status_code(state_dir: str, work_dir: str, outputs: tuple[str, ...]) -> str:
    return f"""\
import hashlib, json, os, stat
from pathlib import Path
state_dir, work_dir, outputs = Path({state_dir!r}), Path({work_dir!r}), {list(outputs)!r}
done_p, started_p, launch_p = state_dir / "done.json", state_dir / "started.json", state_dir / "launch.json"
def _emit(data): print({_JOB_MARKER!r} + json.dumps(data, sort_keys=True, allow_nan=False), flush=True)
def _load(path):
    try: return json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError): return None
def _alive(pid, expected_st):
    if type(pid) is not int or pid <= 0: return False
    pstat = Path(f"/proc/{{pid}}/stat")
    if pstat.exists():
        try:
            rest = pstat.read_text(encoding="ascii").rsplit(")", 1)[1].split()
            return rest[0] != "Z" and (expected_st is None or rest[19] == expected_st)
        except (OSError, IndexError): return False
    try: os.kill(pid, 0); return True
    except ProcessLookupError: return False
    except PermissionError: return True
def _verify():
    res, root = {{}}, work_dir.resolve()
    for n in outputs:
        t = work_dir / n
        if t.is_symlink() or not t.is_file() or not t.resolve().is_relative_to(root): res[n] = None; continue
        try:
            fd = os.open(str(t), os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0))
            with os.fdopen(fd, "rb") as f:
                st = os.fstat(f.fileno())
                if stat.S_ISREG(st.st_mode):
                    res[n] = {{"size": st.st_size, "sha256": hashlib.file_digest(f, "sha256").hexdigest()}}
                else:
                    res[n] = None
        except OSError: res[n] = None
    return res
def _emit_done():
    rec = _load(done_p)
    if not isinstance(rec, dict): _emit({{"state": "corrupt", "file": "done.json"}}); return
    ok = rec.get("exit_code") == 0 and rec.get("timed_out") is False and rec.get("error") is None
    _emit({{"state": "done", "result": rec, "verified_files": _verify() if ok else {{}}}})
if done_p.exists(): _emit_done()
elif started_p.exists():
    started = _load(started_p)
    if not isinstance(started, dict): _emit({{"state": "corrupt", "file": "started.json"}})
    elif _alive(started.get("pid"), started.get("pid_starttime")): _emit({{"state": "running", "started": started}})
    elif done_p.exists(): _emit_done()
    else: _emit({{"state": "lost", "started": started}})
elif launch_p.exists():
    claim = _load(launch_p)
    if isinstance(claim, dict): _emit({{"state": "starting", "claim": claim}})
    else: _emit({{"state": "corrupt", "file": "launch.json"}})
else: _emit({{"state": "not_started"}})
"""


def _parse_job_json(result: dict) -> dict:
    for line in reversed(str(result.get("stdout") or "").splitlines()):
        if line.startswith(_JOB_MARKER):
            try:
                parsed = json.loads(line[len(_JOB_MARKER) :])
            except ValueError:
                break
            if isinstance(parsed, dict):
                return parsed
            break
    raise ColabFailure("colab_run_state_invalid")


def _check_binding(record: object, *, run_id: str, input_sha256: str, spec_sha256: str) -> dict:
    if (
        not isinstance(record, dict)
        or record.get("run_id") != run_id
        or record.get("input_sha256") != input_sha256
        or record.get("spec_sha256") != spec_sha256
    ):
        raise ColabFailure("colab_stale_state", f"remote state does not match run {run_id}")
    return record


async def run_job(
    code: str,
    call: ToolCall | None = None,
    *,
    input_sha256: str,
    run_id: str | None = None,
    outputs: Sequence[str] = (),
    prepare: Callable[[Execute], Awaitable[None]] | None = None,
    on_complete: Callable[[Execute, dict], Awaitable[dict | None]] | None = None,
    work_dir: str | None = None,
    state_root: str = "/tmp",
    accelerator: str = "L4",
    lease_minutes: int = DEFAULT_LEASE_MINUTES,
    max_run_seconds: float | None = None,
    poll_interval_seconds: float = DEFAULT_POLL_INTERVAL_SECONDS,
    max_helper_sessions: int = DEFAULT_MAX_HELPER_SESSIONS,
    wait_for_capacity_seconds: float = 0,
    capacity_retry_interval: float = DEFAULT_CAPACITY_RETRY_INTERVAL,
    sleep: Callable[[float], Awaitable[None]] = asyncio.sleep,
    clock: Callable[[], float] = time.monotonic,
) -> dict:
    """Run one bounded non-restarting job with atomic status/checksums, 502 helper recovery, and verified cleanup."""
    if not isinstance(code, str) or not code.strip() or len(code.encode("utf-8")) > MAX_PROGRAM_BYTES:
        raise ValueError("Colab job code must be nonempty Python source <=128 KiB")
    compile(code, "<colab-job>", "exec")
    rid = uuid.uuid4().hex if run_id is None else run_id
    if not isinstance(rid, str) or not RUN_ID.fullmatch(rid):
        raise ValueError("run_id must be 8..64 lowercase alphanumeric, dash, or underscore characters")
    if not isinstance(input_sha256, str) or not SHA256_HEX.fullmatch(input_sha256):
        raise ValueError("input_sha256 must be a 64-character lowercase hex SHA-256 digest")
    outs = tuple(outputs)
    if len(set(outs)) != len(outs) or any(
        not isinstance(n, str)
        or not n
        or n.startswith("/")
        or "\x00" in n
        or "\\" in n
        or any(p in ("", ".", "..") for p in PurePosixPath(n).parts)
        or "/".join(PurePosixPath(n).parts) != n
        for n in outs
    ):
        raise ValueError("outputs must be unique relative POSIX paths without parent traversals")
    for label, path in (("state_root", state_root), ("work_dir", work_dir)):
        if path is not None and (
            not isinstance(path, str)
            or not path.startswith("/")
            or "\x00" in path
            or "\\" in path
            or ".." in PurePosixPath(path).parts
        ):
            raise ValueError(f"{label} must be an absolute POSIX directory path")
    state_dir = str(PurePosixPath(state_root) / f"bayn-run-{rid}")
    resolved_work = str(PurePosixPath(state_dir) / "work") if work_dir is None else str(PurePosixPath(work_dir))
    if resolved_work == state_dir:
        raise ValueError("work_dir must be distinct from the run state directory")
    if type(lease_minutes) is not int or not 1 <= lease_minutes <= MAX_LEASE_MINUTES:
        raise ValueError("Colab lease must be 1..60 minutes")
    if (
        isinstance(poll_interval_seconds, bool)
        or not isinstance(poll_interval_seconds, int | float)
        or not math.isfinite(poll_interval_seconds)
        or float(poll_interval_seconds) < 0.01
    ):
        raise ValueError("poll_interval_seconds must be >= 0.01")
    poll_s = float(poll_interval_seconds)
    poll_grace = min(60.0, max(5.0, poll_s * 2.0))
    lease_seconds = lease_minutes * 60.0
    max_allowed_run = lease_seconds - poll_grace - min(JOB_LEASE_HEADROOM_SECONDS, lease_seconds / 2.0)
    if max_allowed_run < 0.1:
        raise ValueError(
            f"lease_minutes={lease_minutes} leaves insufficient headroom for poll_interval_seconds={poll_s}"
        )
    if max_run_seconds is None:
        timeout_s = min(DEFAULT_JOB_TIMEOUT_SECONDS, max_allowed_run)
    elif (
        isinstance(max_run_seconds, bool)
        or not isinstance(max_run_seconds, int | float)
        or not math.isfinite(max_run_seconds)
        or not 0.1 <= float(max_run_seconds) <= max_allowed_run
    ):
        raise ValueError(f"max_run_seconds must be 0.1..{max_allowed_run:.1f} for lease_minutes={lease_minutes}")
    else:
        timeout_s = float(max_run_seconds)
    if type(max_helper_sessions) is not int or not 1 <= max_helper_sessions <= 10:
        raise ValueError("max_helper_sessions must be 1..10")

    code_sha = hashlib.sha256(code.encode("utf-8")).hexdigest()
    spec_sha = _job_spec_sha256(rid, input_sha256, code_sha, outs, resolved_work)
    spec = {
        "run_id": rid,
        "input_sha256": input_sha256,
        "spec_sha256": spec_sha,
        "state_dir": state_dir,
        "work_dir": resolved_work,
        "outputs": list(outs),
        "max_run_seconds": timeout_s,
    }
    launch_code, status_code = _job_launch_code(spec, code, code_sha), _job_status_code(state_dir, resolved_work, outs)

    async def execute_on_transport(transport: ToolCall) -> dict:
        async def session_workload(execute: Execute, runtime: str, session: str, helper_sessions: list[str]) -> dict:
            if prepare is not None:
                await prepare(execute)
            active_session: str | None = session
            using_helper, helper_opens, started_mono, waited = False, 0, clock(), 0.0

            def _check_reply(reply: dict) -> dict:
                if reply.get("outputTruncated"):
                    raise ColabFailure("colab_output_truncated")
                if error := reply.get("executionError"):
                    raise ColabFailure(
                        "colab_execution_failed", str(error.get("name", "")) if isinstance(error, dict) else ""
                    )
                return reply

            async def _run_short(short_code: str, *, prefer_helper: bool = False) -> dict:
                nonlocal active_session, using_helper, helper_opens, waited
                if prefer_helper and not using_helper:
                    active_session, using_helper = None, True
                rate_delays, short_delays = iter((15.0, 30.0, 60.0)), iter((0.5, 1.0, 2.0, 4.0, 8.0, 15.0))
                errors, exec_id = 0, None
                while True:
                    runtime_only = active_session is None
                    if runtime_only:
                        if helper_opens >= max_helper_sessions:
                            raise ColabFailure("colab_helper_session_limit_reached")
                        args = {"runtime": runtime, "code": short_code}
                    else:
                        exec_id = exec_id or str(uuid.uuid4())
                        args = {"session": active_session, "executionId": exec_id, "code": short_code}
                    try:
                        reply = await transport("execute_code", args)
                    except ColabFailure as exc:
                        if exc.code == "RATE_LIMITED":
                            if (delay := next(rate_delays, None)) is None:
                                raise
                            await sleep(delay)
                            waited += delay
                            continue
                        if exc.code not in RECOVERABLE_EXECUTE_ERRORS:
                            raise
                        errors += 1
                        if runtime_only:
                            helper_opens += 1
                        else:
                            failed = active_session
                            active_session, exec_id = None, None
                            if using_helper and failed is not None:
                                with suppress(ColabFailure):
                                    await transport("delete_session", {"name": failed})
                                    if failed in helper_sessions:
                                        helper_sessions.remove(failed)
                            using_helper = True
                        if errors > MAX_JOB_POLL_ERRORS or helper_opens >= max_helper_sessions:
                            raise
                        delay = min(poll_s, next(short_delays, poll_s))
                        await sleep(delay)
                        waited += delay
                        continue
                    if runtime_only and (returned := reply.get("session")) is not None:
                        prefix = runtime + "/sessions/"
                        if (
                            not isinstance(returned, str)
                            or not returned.startswith(prefix)
                            or not SESSION_ID.fullmatch(returned[len(prefix) :])
                            or ".." in returned[len(prefix) :]
                        ):
                            raise ColabFailure("colab_session_response_invalid")
                        helper_opens += 1
                        active_session, using_helper = returned, True
                        if returned not in helper_sessions:
                            helper_sessions.append(returned)
                    return _check_reply(reply)

            # Launch once on primary; retry only HTTP 429 with the same executionId. Never replay after 502.
            launch_args, launch_rates = (
                {"session": session, "executionId": str(uuid.uuid4()), "code": launch_code},
                iter((15.0, 30.0, 60.0)),
            )
            while True:
                started_mono, waited = clock(), 0.0
                try:
                    launch_reply = _check_reply(await transport("execute_code", launch_args))
                except ColabFailure as exc:
                    if exc.code == "RATE_LIMITED":
                        if (delay := next(launch_rates, None)) is None:
                            raise
                        await sleep(delay)
                        continue
                    if exc.code not in RECOVERABLE_EXECUTE_ERRORS:
                        raise
                    status = _parse_job_json(await _run_short(status_code, prefer_helper=True))
                    if status.get("state") == "not_started":
                        confirm = min(poll_s, 2.0)
                        await sleep(confirm)
                        waited += confirm
                        status = _parse_job_json(await _run_short(status_code))
                        if status.get("state") == "not_started":
                            raise ColabFailure("colab_launch_unconfirmed", "remote state was not created") from None
                    break
                status = _parse_job_json(launch_reply)
                if status.get("state") == "stale_output":
                    raise ColabFailure("colab_stale_output", f"pre-existing outputs: {status.get('files')}")
                if status.get("state") == "done":
                    status = _parse_job_json(await _run_short(status_code))
                break

            deadline = timeout_s + poll_grace
            polls, starting_polls = 0, 0
            while (state := status.get("state")) != "done":
                if state == "corrupt":
                    raise ColabFailure("colab_stale_state", f"corrupt {status.get('file', 'state')}")
                if state == "not_started":
                    raise ColabFailure("colab_launch_unconfirmed", "run state disappeared before completion")
                if state == "lost":
                    meta = _check_binding(
                        status.get("started"), run_id=rid, input_sha256=input_sha256, spec_sha256=spec_sha
                    )
                    raise ColabFailure("colab_worker_exited_without_result", f"pid={meta.get('pid')}")
                if state == "starting":
                    _check_binding(status.get("claim"), run_id=rid, input_sha256=input_sha256, spec_sha256=spec_sha)
                    starting_polls += 1
                    if starting_polls > 3:
                        raise ColabFailure("colab_launch_incomplete", "launch never produced started.json")
                elif state == "running":
                    _check_binding(status.get("started"), run_id=rid, input_sha256=input_sha256, spec_sha256=spec_sha)
                    starting_polls = 0
                else:
                    raise ColabFailure("colab_run_state_invalid")
                elapsed = max(waited, clock() - started_mono)
                if elapsed >= deadline:
                    raise ColabFailure("colab_run_timeout", f"exceeded {timeout_s}s run bound")
                step = min(poll_s, deadline - elapsed)
                await sleep(step)
                waited += step
                polls += 1
                status = _parse_job_json(await _run_short(status_code))

            rec = _check_binding(status.get("result"), run_id=rid, input_sha256=input_sha256, spec_sha256=spec_sha)
            if rec.get("schema") != "bayn.colab.run-result.v1" or type(rec.get("timed_out")) is not bool:
                raise ColabFailure("colab_stale_state")
            if rec["timed_out"]:
                raise ColabFailure("colab_run_timeout", str(rec.get("error") or ""))
            if (err := rec.get("error")) is not None:
                if isinstance(err, str) and err.startswith("stale_output_before_start:"):
                    raise ColabFailure("colab_stale_output", err)
                if isinstance(err, str) and err.startswith(("missing_output:", "invalid_output")):
                    raise ColabFailure("colab_output_missing", err)
                raise ColabFailure("colab_execution_failed", str(err))
            if type(rec.get("exit_code")) is not int:
                raise ColabFailure("colab_run_state_invalid")
            if rec["exit_code"] != 0:
                tail = str(rec.get("stderr_tail") or rec.get("stdout_tail") or "")[-500:]
                raise ColabFailure(
                    "colab_execution_failed", f"exit_code={rec['exit_code']}" + (f": {tail}" if tail else "")
                )
            files, live_files = rec.get("files"), status.get("verified_files")
            if (
                not isinstance(files, dict)
                or not isinstance(live_files, dict)
                or set(files) != set(outs)
                or set(live_files) != set(outs)
            ):
                raise ColabFailure("colab_run_state_invalid", "output manifest mismatch")
            checked: dict[str, dict[str, int | str]] = {}
            for n in outs:
                fmeta, live = files[n], live_files[n]
                if (
                    not isinstance(fmeta, dict)
                    or type(fmeta.get("size")) is not int
                    or not 0 <= fmeta["size"] <= MAX_JOB_OUTPUT_BYTES
                    or not isinstance(fmeta.get("sha256"), str)
                    or not SHA256_HEX.fullmatch(fmeta["sha256"])
                ):
                    raise ColabFailure("colab_run_state_invalid", n)
                if live is None:
                    raise ColabFailure("colab_output_missing", n)
                if live != fmeta:
                    raise ColabFailure("colab_output_checksum_mismatch", n)
                checked[n] = {"size": fmeta["size"], "sha256": fmeta["sha256"]}

            receipt = {
                "schema": "bayn.colab.run-result.v1",
                "run_id": rid,
                "input_sha256": input_sha256,
                "code_sha256": code_sha,
                "spec_sha256": spec_sha,
                "exit_code": 0,
                "timed_out": False,
                "elapsed_seconds": rec.get("elapsed_seconds"),
                "files": checked,
                "stdout_tail": rec.get("stdout_tail", ""),
                "stderr_tail": rec.get("stderr_tail", ""),
                "recovered_via_helper_session": bool(using_helper or helper_opens),
                "helper_sessions_used": helper_opens,
                "polls": polls,
            }
            if on_complete is not None and (extra := await on_complete(_run_short, receipt)) is not None:
                receipt["completed"] = extra
            return receipt

        async def _unused(_execute: Execute) -> dict:
            raise AssertionError("session_workload must be invoked")

        return await run_workload(
            _unused,
            transport,
            accelerator=accelerator,
            lease_minutes=lease_minutes,
            wait_for_capacity_seconds=wait_for_capacity_seconds,
            capacity_retry_interval=capacity_retry_interval,
            sleep=sleep,
            _session_workload=session_workload,
        )

    return await (execute_on_transport(call) if call is not None else _with_bridge(execute_on_transport))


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
    _session_workload: Callable[[Execute, str, str, list[str]], Awaitable[dict]] | None = None,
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
                _session_workload=_session_workload,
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

        receipt = (
            await _session_workload(execute, runtime, session, helper_sessions)
            if _session_workload is not None
            else await workload(execute)
        )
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


async def _with_bridge(runner: Callable[[ToolCall], Awaitable[dict]]) -> dict:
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
    return await _with_bridge(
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
