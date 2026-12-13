"""Run a standalone study in an owned Colab lease, without a daily pack or credentials in the worker."""

from __future__ import annotations

import asyncio
import base64
import hashlib
import json
import os
import re
import shutil
import signal
import time
import zipfile
from collections import deque
from collections.abc import Awaitable, Callable, Sequence
from contextlib import ExitStack, asynccontextmanager
from datetime import timedelta
from pathlib import Path
from tempfile import TemporaryFile
from typing import BinaryIO

from mcp import ClientSession, StdioServerParameters
from mcp.client.stdio import stdio_client
from mcp.shared.exceptions import McpError

from bayn_research.playground.colab_runner import (
    MAX_CHUNK_BYTES,
    SHA256_HEX,
    ColabFailure,
    Execute,
    ToolCall,
    _colab_status,
    _mcp_failure,
    run_workload,
)

from .dataset import verified_file

CHUNK_BYTES = 256 * 1024
DOWNLOAD_BYTES = 512 * 1024
MIN_CHUNK_BYTES = 128 * 1024
MIN_DOWNLOAD_BYTES = 24 * 1024
INLINE_STDOUT_BYTES = 4 * ((DOWNLOAD_BYTES + 2) // 3)
# Match live gateway rolling execute_code quota (7 starts per 62s) with a 0.5s boundary guard for clock/RPC jitter.
EXECUTE_WINDOW_LIMIT = 7
EXECUTE_WINDOW_SECONDS = 62.5
MIN_ADAPTIVE_EXECUTE_LIMIT = 4
ADAPTIVE_RECOVERY_WINDOWS = 3
_WINDOW_EPSILON = 1e-9
RETRY_AFTER = re.compile(r"""retry[-_]?after(?:[-_]?seconds)?['"]?\s*[:=]\s*['"]?(\d+(?:\.\d+)?)""", re.I)
PAYLOAD_REJECTED = re.compile(r"\b413\b|(?:payload|request|message|code)[ _-](?:too[ _-]large|rejected)", re.I)

_PROBE_HEADER = """\
import base64, hashlib, json, os, stat, subprocess, sys, tempfile, zipfile
from pathlib import Path
import torch
if not torch.cuda.is_available():
    raise RuntimeError("CUDA unavailable")
if "root" not in globals():
    root = Path(tempfile.mkdtemp(prefix="bayn-intraday-"))
    bundle = root / "study.zip"
"""

_OPEN_OUTPUT = """\
def _open_output(name):
    path = root / name
    if path.is_symlink():
        raise ValueError(f"symlink output rejected: {name}")
    fd = os.open(
        str(path),
        os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0),
    )
    f = os.fdopen(fd, "rb")
    try:
        st = os.fstat(f.fileno())
        if not stat.S_ISREG(st.st_mode) or not path.resolve().is_relative_to(root.resolve()):
            raise ValueError(f"invalid output: {name}")
        return f, st.st_size
    except BaseException:
        f.close()
        raise
"""


@asynccontextmanager
async def _bridge():
    server = StdioServerParameters(command="colab-mcp-bridge", env=dict(os.environ))
    failure = None
    async with stdio_client(server) as (reader, writer), ClientSession(reader, writer) as session:

        async def call(name: str, args: dict) -> dict:
            reply = await session.call_tool(name, args, read_timeout_seconds=timedelta(seconds=960))
            data = reply.structuredContent
            if data is None and len(reply.content) == 1 and reply.content[0].type == "text":
                data = reply.content[0].text
                if not reply.isError:
                    try:
                        data = json.loads(data)
                    except ValueError:
                        raise ColabFailure("colab_tool_response_invalid") from None
            if reply.isError:
                raise ColabFailure(_colab_status(str(data)), str(data))
            if not isinstance(data, dict):
                raise ColabFailure("colab_tool_response_invalid")
            return data

        loop, task = asyncio.get_running_loop(), asyncio.current_task()
        loop.add_signal_handler(signal.SIGTERM, task.cancel)
        try:
            await session.initialize()
            yield call
        except ColabFailure as exc:
            # Exit the SDK task group normally to preserve a typed failure rather than an ExceptionGroup.
            failure = exc
        finally:
            loop.remove_signal_handler(signal.SIGTERM)
    if failure:
        raise failure


class _ExecutePacer:
    """Rolling-window execute_code pacer scoped to one run_colab lease."""

    def __init__(
        self,
        sleep: Callable[[float], Awaitable[None]],
        clock: Callable[[], float],
        *,
        limit: int = EXECUTE_WINDOW_LIMIT,
        window_seconds: float = EXECUTE_WINDOW_SECONDS,
        min_adaptive_limit: int = MIN_ADAPTIVE_EXECUTE_LIMIT,
        recovery_windows: int = ADAPTIVE_RECOVERY_WINDOWS,
    ) -> None:
        self._raw_sleep = sleep
        self._clock = clock
        self._virtual_shift = 0.0
        self._advance_unclocked_sleep = sleep is not asyncio.sleep and clock is time.monotonic
        self.max_limit = limit
        self.limit = limit
        self.window_seconds = window_seconds
        self.min_adaptive_limit = min_adaptive_limit
        self.recovery_windows = recovery_windows
        self._timestamps: deque[float] = deque()
        self._clean_calls = 0

    def now(self) -> float:
        return self._clock() + self._virtual_shift

    async def sleep(self, seconds: float) -> None:
        if seconds <= 0:
            return
        before = self._clock()
        await self._raw_sleep(seconds)
        if self._advance_unclocked_sleep:
            elapsed = max(0.0, self._clock() - before)
            if elapsed < seconds:
                self._virtual_shift += seconds - elapsed

    def _prune(self, current: float) -> None:
        while self._timestamps and current - self._timestamps[0] + _WINDOW_EPSILON >= self.window_seconds:
            self._timestamps.popleft()

    async def wait_for_slot(self) -> None:
        while True:
            current = self.now()
            self._prune(current)
            if len(self._timestamps) < self.limit:
                return
            wait = self._timestamps[0] + self.window_seconds - current
            if wait <= _WINDOW_EPSILON:
                self._timestamps.popleft()
                continue
            await self.sleep(wait)

    def backoff_delay(self, fallback: float) -> float:
        current = self.now()
        self._prune(current)
        if len(self._timestamps) >= self.min_adaptive_limit:
            remaining = self._timestamps[0] + self.window_seconds - current
            if remaining > 0:
                return max(1.0, remaining)
        return fallback

    def note_throttle(self) -> None:
        current = self.now()
        self._prune(current)
        self._clean_calls = 0
        in_window = len(self._timestamps)
        if self.min_adaptive_limit <= in_window < self.limit:
            self.limit = in_window

    def record(self, started_at: float) -> None:
        self._timestamps.append(started_at)
        self._prune(self.now())
        if self.limit < self.max_limit:
            self._clean_calls += 1
            if self._clean_calls >= self.limit * self.recovery_windows:
                self.limit += 1
                self._clean_calls = 0


def _admitted(call: ToolCall, accelerator: str, pacer: _ExecutePacer) -> ToolCall:
    async def request(name: str, args: dict) -> dict:
        is_exec = name == "execute_code"
        if is_exec:
            await pacer.wait_for_slot()
        delays = iter((15, 30, 60))
        first_throttle = True
        while True:
            started_at = pacer.now() if is_exec else 0.0
            try:
                data = await call(name, args)
            except McpError as exc:
                error = _mcp_failure(exc)
                detail = f"{exc.error.message} {exc.error.data}"
            except ColabFailure as exc:
                error, detail = exc, str(exc)
            except (OSError, EOFError):
                raise ColabFailure("colab_upstream_error") from None
            else:
                if is_exec:
                    pacer.record(started_at)
                if name == "list_runtime_specs" and accelerator == "L4":
                    # Keep the shared lease manager's ranking and cleanup between rejected allocations.
                    return {
                        "runtimeSpecs": [
                            row
                            for row in data.get("runtimeSpecs", [])
                            if row.get("eligible") is True and row["key"]["accelerator"] in ("L4", "T4")
                        ]
                    }
                if is_exec and data.get("outputTruncated") and not data.get("executionError"):
                    raise ColabFailure("colab_output_truncated")
                return data

            if error.code == "colab_runtime_creation_unconfirmed":
                raise ColabFailure(error.code) from None
            if is_exec and PAYLOAD_REJECTED.search(detail):
                raise ColabFailure("payload_too_large") from None
            hint = RETRY_AFTER.search(detail)
            if (
                not hint
                and "RATE_LIMITED" not in detail
                and error.code != "RATE_LIMITED"
                and not (is_exec and error.code == "RESOURCE_EXHAUSTED")
            ):
                raise ColabFailure(error.code) from None
            delay = next(delays, None)
            if delay is None:
                raise ColabFailure("colab_rate_limit_exhausted") from None
            if hint:
                wait = max(1.0, float(hint[1]))
            elif is_exec and first_throttle:
                wait = pacer.backoff_delay(delay)
            else:
                wait = delay
            if is_exec and first_throttle:
                pacer.note_throttle()
            first_throttle = False
            await pacer.sleep(wait)

    return request


def _pack(bundle: BinaryIO, script: Path, inputs: Sequence[tuple[str | Path, str]]) -> dict[str, str]:
    """One seekable archive saves a round trip per small file. Only the scoring modules travel."""
    source = script.read_bytes()
    compile(source, script.name, "exec")
    hashes = {script.name: hashlib.sha256(source).hexdigest()}
    # Fixed ZIP timestamps make the bundle digest independent of the upload time.
    with zipfile.ZipFile(bundle, "w", compression=zipfile.ZIP_DEFLATED, compresslevel=6) as archive:
        archive.writestr(zipfile.ZipInfo(script.name), source, compress_type=zipfile.ZIP_DEFLATED)
        archive.writestr(zipfile.ZipInfo("bayn_research/__init__.py"), b"")
        for name in ("__init__.py", "dataset.py", "gates.py", "fills.py", "freeze.py", "quotes.py"):
            archive.writestr(
                zipfile.ZipInfo(f"bayn_research/intraday/{name}"),
                Path(__file__).with_name(name).read_bytes(),
                compress_type=zipfile.ZIP_DEFLATED,
            )
        for path, expected in inputs:
            name = Path(path).name
            if not name.endswith(".npz") or name in hashes or not expected:
                raise ValueError("provide distinct NPZ basenames with pinned SHA-256 digests")
            with verified_file(path, expected) as (stream, digest):
                with zipfile.ZipFile(stream) as npz:
                    entries = npz.infolist()
                    if not entries or not all(entry.filename.endswith(".npy") for entry in entries):
                        raise ValueError(f"invalid NPZ: {name}")
                    already_compressed = all(entry.compress_type != zipfile.ZIP_STORED for entry in entries)
                stream.seek(0)
                info = zipfile.ZipInfo(name)
                info.compress_type = zipfile.ZIP_STORED if already_compressed else zipfile.ZIP_DEFLATED
                with archive.open(info, "w", force_zip64=True) as target:
                    shutil.copyfileobj(stream, target, 1024 * 1024)
                hashes[name] = digest
    return hashes


async def _upload_and_verify(
    execute: Execute,
    stream: BinaryIO,
    total_size: int,
    size: int,
    digest: str,
    hashes: dict[str, str],
) -> tuple[str, int]:
    """Fold CUDA probing into chunk 0 and remote hash/extract verification into the final chunk."""
    stream.seek(0)
    offset = 0
    device = ""
    names = list(hashes)
    while raw := stream.read(size):
        is_first = offset == 0
        is_last = offset + len(raw) == total_size
        encoded = base64.b64encode(raw).decode("ascii")
        mode = "wb" if is_first else "r+b"
        parts = []
        if is_first:
            parts.append(_PROBE_HEADER)
        parts.append(
            f"with bundle.open({mode!r}) as f:\n"
            f"    _ = f.seek({offset})\n"
            f"    _ = f.write(base64.b64decode({encoded!r}, validate=True))\n"
        )
        if is_last:
            parts.append(
                "def sha(path):\n"
                "    with path.open('rb') as f:\n"
                "        return hashlib.file_digest(f, 'sha256').hexdigest()\n"
                f"if sha(bundle) != {digest!r}:\n"
                '    raise ValueError("archive SHA-256 mismatch")\n'
                "with zipfile.ZipFile(bundle) as archive:\n"
                "    archive.extractall(root)\n"
                "_ran = False\n"
            )
        if is_first and is_last:
            parts.append(
                f'print(json.dumps({{"device": torch.cuda.get_device_name(0), '
                f'"files": {{n: sha(root / n) for n in {names!r}}}}}))\n'
            )
        elif is_first:
            parts.append('print(json.dumps({"device": torch.cuda.get_device_name(0)}))\n')
        elif is_last:
            parts.append(f'print(json.dumps({{"files": {{n: sha(root / n) for n in {names!r}}}}}))\n')
        try:
            reply = await execute("".join(parts))
        except ColabFailure as exc:
            if exc.code != "payload_too_large" or len(raw) <= MIN_CHUNK_BYTES:
                raise
            size = max(MIN_CHUNK_BYTES, len(raw) // 2)
            stream.seek(offset)
            continue
        if is_first or is_last:
            try:
                payload = json.loads(reply.get("stdout", ""))
            except ValueError:
                raise ColabFailure("colab_tool_response_invalid") from None
            if not isinstance(payload, dict):
                raise ColabFailure("colab_tool_response_invalid")
            if is_first:
                raw_device = payload.get("device")
                if not isinstance(raw_device, str) or not raw_device.strip():
                    raise ColabFailure("colab_missing_device_proof")
                device = raw_device.strip()
            if is_last and payload.get("files") != hashes:
                raise ColabFailure("colab_remote_digest_mismatch")
        offset += len(raw)
    if offset != total_size or not device:
        raise ColabFailure("colab_remote_digest_mismatch")
    return device, size


def _compute_code(script_name: str, args: Sequence[str], fetch_names: Sequence[str]) -> str:
    prefix = (
        'if globals().get("_ran"):\n'
        '    raise RuntimeError("compute already executed")\n'
        "_ran = True\n"
        f'cmd = [sys.executable, "-u", str(root / {script_name!r}), *{args!r}]\n'
        "process = subprocess.run(cmd, cwd=root, capture_output=True, text=True)\n"
        'print(process.stderr, file=sys.stderr, end="")\n'
    )
    if not fetch_names:
        return prefix + 'print(process.stdout, end="")\nprocess.check_returncode()\n'
    return (
        prefix
        + f"""\
if process.returncode != 0:
    print(process.stdout, end="")
    process.check_returncode()
{_OPEN_OUTPUT}
_meta = {{}}
_order = []
for _name in {list(fetch_names)!r}:
    _f, _sz = _open_output(_name)
    try:
        _meta[_name] = [_sz, hashlib.file_digest(_f, "sha256").hexdigest(), ""]
    finally:
        _f.close()
    _order.append((_sz, _name))
_stderr_bytes = len(process.stderr.encode("utf-8"))
_payload = {{"stdout": process.stdout, "outputs": _meta}}
_budget = {INLINE_STDOUT_BYTES} - len(json.dumps(_payload, ensure_ascii=False).encode("utf-8")) - 1 - _stderr_bytes
_stdout_bytes = None
if _budget < 0:
    _stdout_bytes = process.stdout.encode("utf-8")
    _payload = {{
        "stdout": None,
        "stdout_stream": [len(_stdout_bytes), hashlib.sha256(_stdout_bytes).hexdigest(), ""],
        "outputs": _meta,
    }}
    _budget = {INLINE_STDOUT_BYTES} - len(json.dumps(_payload, ensure_ascii=False).encode("utf-8")) - 1 - _stderr_bytes
    _order.append((len(_stdout_bytes), None))
for _sz, _name in sorted(_order, key=lambda item: (item[0], item[1] is None, item[1] or "")):
    if _sz == 0 or _budget < 4:
        continue
    _take = min(_sz, (_budget // 4) * 3)
    if _take <= 0:
        continue
    if _name is None:
        _raw = _stdout_bytes[:_take]
    else:
        _f, _cur_sz = _open_output(_name)
        try:
            _raw = _f.read(_take)
        finally:
            _f.close()
        if _cur_sz != _sz or len(_raw) != _take:
            raise ValueError(f"output changed during readback: {{_name}}")
    _enc = base64.b64encode(_raw).decode("ascii")
    if _name is None:
        _payload["stdout_stream"][2] = _enc
    else:
        _meta[_name][2] = _enc
    _budget -= len(_enc)
print(json.dumps(_payload, ensure_ascii=False))
"""
    )


async def _download_outputs(
    execute: Execute,
    fetch: Sequence[tuple[str, Path]],
    inline: dict,
    *,
    stdout_stream: object = None,
) -> tuple[dict[str, str], str | None]:
    """Verify inline prefixes, page any remaining bytes in bounded batches, and publish exclusively."""
    names = [name for name, _ in fetch]
    if not isinstance(inline, dict) or set(inline) != set(names):
        raise ColabFailure("colab_download_digest", "output manifest mismatch")

    entries: list[tuple[str | None, object]] = [(name, inline[name]) for name in names]
    if stdout_stream is not None:
        entries.append((None, stdout_stream))

    sizes: dict[str | None, int] = {}
    expected_hashes: dict[str | None, str] = {}
    digests = {}
    offsets: dict[str | None, int] = {}
    page_bytes = DOWNLOAD_BYTES

    with ExitStack() as stack:
        temps: dict[str | None, BinaryIO] = {}
        for key, entry in entries:
            label = "stdout" if key is None else key
            if (
                not isinstance(entry, list)
                or len(entry) != 3
                or type(entry[0]) is not int
                or entry[0] < 0
                or not isinstance(entry[1], str)
                or not SHA256_HEX.fullmatch(entry[1])
                or not isinstance(entry[2], str)
            ):
                raise ColabFailure("colab_download_digest", label)
            size, expected, encoded = entry
            try:
                raw = base64.b64decode(encoded, validate=True)
            except ValueError:
                raise ColabFailure("colab_download_digest", label) from None
            if len(raw) > size:
                raise ColabFailure("colab_download_digest", label)
            tmp = stack.enter_context(TemporaryFile())
            digest = hashlib.sha256()
            if raw:
                digest.update(raw)
                tmp.write(raw)
            if len(raw) == size and digest.hexdigest() != expected:
                raise ColabFailure("colab_download_digest", label)
            sizes[key] = size
            expected_hashes[key] = expected
            digests[key] = digest
            offsets[key] = len(raw)
            temps[key] = tmp

        keys = [key for key, _ in entries]
        while pending := [key for key in keys if offsets[key] < sizes[key]]:
            plan: list[tuple[str | None, int, int]] = []
            rem = page_bytes
            for key in pending:
                if rem <= 0:
                    break
                take = min(rem, sizes[key] - offsets[key])
                plan.append((key, offsets[key], take))
                rem -= take
            try:
                reply = await execute(f"""\
_chunks = []
for _name, _off, _take in {plan!r}:
    if _name is None:
        _raw = _stdout_bytes[_off : _off + _take]
    else:
        _f, _ = _open_output(_name)
        try:
            _ = _f.seek(_off)
            _raw = _f.read(_take)
        finally:
            _f.close()
    _chunks.append(base64.b64encode(_raw).decode("ascii"))
print(json.dumps(_chunks))
""")
            except ColabFailure as exc:
                if exc.code != "colab_output_truncated" or page_bytes <= MIN_DOWNLOAD_BYTES:
                    raise
                page_bytes = max(MIN_DOWNLOAD_BYTES, page_bytes // 2)
                continue
            first_label = "stdout" if plan[0][0] is None else plan[0][0]
            try:
                chunks = json.loads(reply.get("stdout", ""))
            except ValueError:
                raise ColabFailure("colab_download_digest", first_label) from None
            if not isinstance(chunks, list) or len(chunks) != len(plan) or not all(isinstance(c, str) for c in chunks):
                raise ColabFailure("colab_download_digest", first_label)
            for (key, _off, take), encoded in zip(plan, chunks, strict=True):
                label = "stdout" if key is None else key
                try:
                    raw = base64.b64decode(encoded, validate=True)
                except ValueError:
                    raise ColabFailure("colab_download_digest", label) from None
                if len(raw) != take:
                    raise ColabFailure("colab_download_digest", label)
                digests[key].update(raw)
                temps[key].write(raw)
                offsets[key] += len(raw)
                if offsets[key] == sizes[key] and digests[key].hexdigest() != expected_hashes[key]:
                    raise ColabFailure("colab_download_digest", label)

        spilled_stdout: str | None = None
        if stdout_stream is not None:
            temps[None].seek(0)
            try:
                spilled_stdout = temps[None].read().decode("utf-8")
            except UnicodeDecodeError:
                raise ColabFailure("colab_download_digest", "stdout") from None

        written: list[Path] = []
        try:
            for name, destination in fetch:
                temps[name].seek(0)
                with destination.open("xb") as target:
                    written.append(destination)
                    shutil.copyfileobj(temps[name], target)
        except BaseException:
            for path in written:
                path.unlink(missing_ok=True)
            raise

    return {name: expected_hashes[name] for name in names}, spilled_stdout


async def run_colab(
    script: Path,
    inputs: Sequence[tuple[str | Path, str]],
    *,
    call: ToolCall | None = None,
    accelerator: str = "L4",
    chunk_bytes: int = CHUNK_BYTES,
    lease_minutes: int = 60,
    argv: Sequence[str] | None = None,
    fetch: Sequence[tuple[str, Path]] = (),
    sleep: Callable[[float], Awaitable[None]] = asyncio.sleep,
    clock: Callable[[], float] = time.monotonic,
) -> dict:
    """Pass the verified NPZ basenames as argv by default. Fetch named outputs before releasing the lease."""
    if not inputs or script.suffix != ".py" or accelerator not in ("L4", "T4", "auto"):
        raise ValueError("expected a Python script, one or more inputs and accelerator L4, T4 or auto")
    if not MIN_CHUNK_BYTES <= chunk_bytes <= MAX_CHUNK_BYTES:
        raise ValueError(f"chunk_bytes must be {MIN_CHUNK_BYTES}..{MAX_CHUNK_BYTES}")
    if len(set(name for name, _ in fetch)) != len(fetch) or len(set(dest for _, dest in fetch)) != len(fetch):
        raise ValueError("fetch names and destinations must be unique")
    for name, destination in fetch:
        if (
            not name
            or name != Path(name).name
            or name == ".."
            or destination.exists()
            or not destination.parent.is_dir()
        ):
            raise ValueError("fetch needs an output basename and a fresh destination")
    with TemporaryFile() as bundle:
        hashes = _pack(bundle, script, inputs)
        bundle_size = bundle.seek(0, os.SEEK_END)
        bundle.seek(0)
        digest = hashlib.file_digest(bundle, "sha256").hexdigest()
        bundle.seek(0)
        args = list(argv) if argv is not None else list(hashes)[1:]
        fetch_names = [name for name, _ in fetch]

        async def work(execute: Execute) -> dict:
            device, size = await _upload_and_verify(execute, bundle, bundle_size, chunk_bytes, digest, hashes)
            result = await execute(_compute_code(script.name, args, fetch_names))
            stderr = result.get("stderr", "")
            if not fetch:
                stdout = result.get("stdout", "")
                outputs: dict[str, str] = {}
            else:
                try:
                    payload = json.loads(result.get("stdout", ""))
                except ValueError:
                    raise ColabFailure("colab_tool_response_invalid") from None
                if not isinstance(payload, dict) or not isinstance(payload.get("outputs"), dict):
                    raise ColabFailure("colab_tool_response_invalid")
                raw_stdout = payload.get("stdout")
                has_stream = "stdout_stream" in payload
                if isinstance(raw_stdout, str) and not has_stream:
                    outputs, _ = await _download_outputs(execute, fetch, payload["outputs"])
                    stdout = raw_stdout
                elif raw_stdout is None and has_stream:
                    outputs, spilled = await _download_outputs(
                        execute, fetch, payload["outputs"], stdout_stream=payload["stdout_stream"]
                    )
                    assert spilled is not None
                    stdout = spilled
                else:
                    raise ColabFailure("colab_tool_response_invalid")
            return {
                "device": device,
                "bundle_sha256": digest,
                "files": hashes,
                "outputs": outputs,
                "chunk_bytes": size,
                "stdout": stdout,
                "stderr": stderr,
            }

        async def run(transport: ToolCall) -> dict:
            pacer = _ExecutePacer(sleep, clock)
            # run_workload owns the try/finally: shield deletion of the session and runtime and verify an empty list.
            return await run_workload(
                work,
                _admitted(transport, accelerator, pacer),
                accelerator="T4" if accelerator == "T4" else "auto",
                lease_minutes=lease_minutes,
                pace_opaque_execute_errors=True,
                sleep=pacer.sleep,
            )

        if call is not None:
            return await run(call)
        async with _bridge() as transport:
            return await run(transport)
