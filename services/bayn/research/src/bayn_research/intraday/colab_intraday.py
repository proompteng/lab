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
import zipfile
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
RETRY_AFTER = re.compile(r"""retry[-_]?after(?:seconds)?['"]?\s*[:=]\s*['"]?(\d+(?:\.\d+)?)""", re.I)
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
    fd = os.open(str(path), os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0))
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


def _admitted(call: ToolCall, accelerator: str, sleep: Callable[[float], Awaitable[None]]) -> ToolCall:
    async def request(name: str, args: dict) -> dict:
        delays = iter((15, 30, 60))
        while True:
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
                if name == "list_runtime_specs" and accelerator == "L4":
                    # Keep the shared lease manager's ranking and cleanup between rejected allocations.
                    return {
                        "runtimeSpecs": [
                            row
                            for row in data.get("runtimeSpecs", [])
                            if row.get("eligible") is True and row["key"]["accelerator"] in ("L4", "T4")
                        ]
                    }
                if name == "execute_code" and data.get("outputTruncated") and not data.get("executionError"):
                    raise ColabFailure("colab_output_truncated")
                return data

            if error.code == "colab_runtime_creation_unconfirmed":
                raise ColabFailure(error.code) from None
            if name == "execute_code" and PAYLOAD_REJECTED.search(detail):
                raise ColabFailure("payload_too_large") from None
            hint = RETRY_AFTER.search(detail)
            if (
                not hint
                and "RATE_LIMITED" not in detail
                and error.code != "RATE_LIMITED"
                and not (name == "execute_code" and error.code == "RESOURCE_EXHAUSTED")
            ):
                raise ColabFailure(error.code) from None
            delay = next(delays, None)
            if delay is None:
                raise ColabFailure("colab_rate_limit_exhausted") from None
            await sleep(max(1.0, float(hint[1])) if hint else delay)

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
        for name in ("__init__.py", "dataset.py", "gates.py", "fills.py", "freeze.py"):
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


async def _download_outputs(
    execute: Execute,
    fetch: Sequence[tuple[str, Path]],
    *,
    inline: dict | None = None,
) -> dict[str, str]:
    """Verify and publish one or more outputs using bounded batched pages."""
    if not fetch:
        return {}
    names = [name for name, _ in fetch]
    page_bytes = DOWNLOAD_BYTES

    if inline is None:
        while True:
            try:
                reply = await execute(f"""\
import hashlib, os, stat
{_OPEN_OUTPUT}
_meta = {{}}
_order = []
for _name in {names!r}:
    _f, _sz = _open_output(_name)
    try:
        _meta[_name] = [_sz, hashlib.file_digest(_f, "sha256").hexdigest(), ""]
    finally:
        _f.close()
    _order.append((_sz, _name))
_rem = {page_bytes}
for _sz, _name in sorted(_order):
    if _sz == 0 or _rem <= 0:
        continue
    _take = min(_sz, _rem)
    _f, _cur_sz = _open_output(_name)
    try:
        _raw = _f.read(_take)
    finally:
        _f.close()
    if _cur_sz != _sz or len(_raw) != _take:
        raise ValueError(f"output changed during readback: {{_name}}")
    _meta[_name][2] = base64.b64encode(_raw).decode("ascii")
    _rem -= _take
print(json.dumps(_meta))
""")
            except ColabFailure as exc:
                if exc.code != "colab_output_truncated" or page_bytes <= MIN_DOWNLOAD_BYTES:
                    raise
                page_bytes = max(MIN_DOWNLOAD_BYTES, page_bytes // 2)
                continue
            try:
                inline = json.loads(reply.get("stdout", ""))
            except ValueError:
                raise ColabFailure("colab_download_digest", names[0]) from None
            break

    if not isinstance(inline, dict) or set(inline) != set(names):
        raise ColabFailure("colab_download_digest", "output manifest mismatch")

    sizes: dict[str, int] = {}
    expected_hashes: dict[str, str] = {}
    digests = {}
    offsets: dict[str, int] = {}

    with ExitStack() as stack:
        temps: dict[str, BinaryIO] = {}
        for name, _ in fetch:
            entry = inline[name]
            if (
                not isinstance(entry, list)
                or len(entry) != 3
                or type(entry[0]) is not int
                or entry[0] < 0
                or not isinstance(entry[1], str)
                or not SHA256_HEX.fullmatch(entry[1])
                or not isinstance(entry[2], str)
            ):
                raise ColabFailure("colab_download_digest", name)
            size, expected, encoded = entry
            try:
                raw = base64.b64decode(encoded, validate=True)
            except ValueError:
                raise ColabFailure("colab_download_digest", name) from None
            if len(raw) > size:
                raise ColabFailure("colab_download_digest", name)
            tmp = stack.enter_context(TemporaryFile())
            digest = hashlib.sha256()
            if raw:
                digest.update(raw)
                tmp.write(raw)
            if len(raw) == size and digest.hexdigest() != expected:
                raise ColabFailure("colab_download_digest", name)
            sizes[name] = size
            expected_hashes[name] = expected
            digests[name] = digest
            offsets[name] = len(raw)
            temps[name] = tmp

        while pending := [name for name in names if offsets[name] < sizes[name]]:
            plan: list[tuple[str, int, int]] = []
            rem = page_bytes
            for name in pending:
                if rem <= 0:
                    break
                take = min(rem, sizes[name] - offsets[name])
                plan.append((name, offsets[name], take))
                rem -= take
            try:
                reply = await execute(f"""\
import os, stat
{_OPEN_OUTPUT}
_chunks = []
for _name, _off, _take in {plan!r}:
    _f, _ = _open_output(_name)
    try:
        _ = _f.seek(_off)
        _chunks.append(base64.b64encode(_f.read(_take)).decode("ascii"))
    finally:
        _f.close()
print(json.dumps(_chunks))
""")
            except ColabFailure as exc:
                if exc.code != "colab_output_truncated" or page_bytes <= MIN_DOWNLOAD_BYTES:
                    raise
                page_bytes = max(MIN_DOWNLOAD_BYTES, page_bytes // 2)
                continue
            try:
                chunks = json.loads(reply.get("stdout", ""))
            except ValueError:
                raise ColabFailure("colab_download_digest", plan[0][0]) from None
            if not isinstance(chunks, list) or len(chunks) != len(plan) or not all(isinstance(c, str) for c in chunks):
                raise ColabFailure("colab_download_digest", plan[0][0])
            for (name, _off, take), encoded in zip(plan, chunks, strict=True):
                try:
                    raw = base64.b64decode(encoded, validate=True)
                except ValueError:
                    raise ColabFailure("colab_download_digest", name) from None
                if len(raw) != take:
                    raise ColabFailure("colab_download_digest", name)
                digests[name].update(raw)
                temps[name].write(raw)
                offsets[name] += len(raw)
                if offsets[name] == sizes[name] and digests[name].hexdigest() != expected_hashes[name]:
                    raise ColabFailure("colab_download_digest", name)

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

    return expected_hashes


async def _download(execute: Execute, name: str, destination: Path) -> str:
    return (await _download_outputs(execute, [(name, destination)]))[name]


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
) -> dict:
    """Pass the verified NPZ basenames as argv by default. Fetch named outputs before releasing the lease."""
    if not inputs or script.suffix != ".py" or accelerator not in ("L4", "auto"):
        raise ValueError("expected a Python script, one or more inputs and accelerator L4 or auto")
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
        bundle.seek(0)
        digest = hashlib.file_digest(bundle, "sha256").hexdigest()
        bundle_size = bundle.tell()
        bundle.seek(0)
        args = list(argv) if argv is not None else list(hashes)[1:]
        fetch_names = [name for name, _ in fetch]

        async def work(execute: Execute) -> dict:
            device, size = await _upload_and_verify(execute, bundle, bundle_size, chunk_bytes, digest, hashes)
            if not fetch:
                result = await execute(f"""\
if globals().get("_ran"):
    raise RuntimeError("compute already executed")
_ran = True
cmd = [sys.executable, "-u", str(root / {script.name!r}), *{args!r}]
process = subprocess.run(cmd, cwd=root, capture_output=True, text=True)
print(process.stdout, end="")
print(process.stderr, file=sys.stderr, end="")
process.check_returncode()
""")
                stdout = result.get("stdout", "")
                stderr = result.get("stderr", "")
                outputs: dict[str, str] = {}
            else:
                result = await execute(f"""\
if globals().get("_ran"):
    raise RuntimeError("compute already executed")
_ran = True
cmd = [sys.executable, "-u", str(root / {script.name!r}), *{args!r}]
process = subprocess.run(cmd, cwd=root, capture_output=True, text=True)
print(process.stderr, file=sys.stderr, end="")
if process.returncode != 0:
    print(process.stdout, end="")
    process.check_returncode()
{_OPEN_OUTPUT}
_meta = {{}}
_order = []
for _name in {fetch_names!r}:
    _f, _sz = _open_output(_name)
    try:
        _meta[_name] = [_sz, hashlib.file_digest(_f, "sha256").hexdigest(), ""]
    finally:
        _f.close()
    _order.append((_sz, _name))
_payload = {{"stdout": process.stdout, "outputs": _meta}}
_budget = {INLINE_STDOUT_BYTES} - len(json.dumps(_payload)) - 1 - len(process.stderr.encode("utf-8"))
for _sz, _name in sorted(_order):
    if _sz == 0 or _budget < 4:
        continue
    _take = min(_sz, (_budget // 4) * 3)
    if _take <= 0:
        continue
    _f, _cur_sz = _open_output(_name)
    try:
        _raw = _f.read(_take)
    finally:
        _f.close()
    if _cur_sz != _sz or len(_raw) != _take:
        raise ValueError(f"output changed during readback: {{_name}}")
    _enc = base64.b64encode(_raw).decode("ascii")
    _meta[_name][2] = _enc
    _budget -= len(_enc)
print(json.dumps(_payload))
""")
                try:
                    payload = json.loads(result.get("stdout", ""))
                except ValueError:
                    raise ColabFailure("colab_tool_response_invalid") from None
                if (
                    not isinstance(payload, dict)
                    or not isinstance(payload.get("stdout"), str)
                    or not isinstance(payload.get("outputs"), dict)
                ):
                    raise ColabFailure("colab_tool_response_invalid")
                stdout = payload["stdout"]
                stderr = result.get("stderr", "")
                outputs = await _download_outputs(execute, fetch, inline=payload["outputs"])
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
            # run_workload owns the try/finally: shield deletion of the session and runtime and verify an empty list.
            return await run_workload(
                work,
                _admitted(transport, accelerator, sleep),
                accelerator="auto",
                lease_minutes=lease_minutes,
                pace_opaque_execute_errors=True,
                sleep=sleep,
            )

        if call is not None:
            return await run(call)
        async with _bridge() as transport:
            return await run(transport)
