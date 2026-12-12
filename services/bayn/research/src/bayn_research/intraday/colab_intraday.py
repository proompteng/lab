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
from contextlib import asynccontextmanager
from datetime import timedelta
from pathlib import Path
from tempfile import TemporaryFile
from typing import BinaryIO

from mcp import ClientSession, StdioServerParameters
from mcp.client.stdio import stdio_client
from mcp.shared.exceptions import McpError

from bayn_research.playground.colab_runner import (
    MAX_CHUNK_BYTES,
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
RETRY_AFTER = re.compile(r"""retry[-_]?after(?:seconds)?['"]?\s*[:=]\s*['"]?(\d+(?:\.\d+)?)""", re.I)
PAYLOAD_REJECTED = re.compile(r"\b413\b|(?:payload|request|message|code)[ _-](?:too[ _-]large|rejected)", re.I)

_PROBE = """
import base64, hashlib, json, subprocess, sys, tempfile, zipfile
from pathlib import Path
import torch
if not torch.cuda.is_available():
    raise RuntimeError("CUDA unavailable")
root = Path(tempfile.mkdtemp(prefix="bayn-intraday-"))
bundle = root / "study.zip"
print(torch.cuda.get_device_name(0))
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
    with zipfile.ZipFile(bundle, "w", compression=zipfile.ZIP_DEFLATED, compresslevel=1) as archive:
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
                    if not npz.namelist() or not all(k.endswith(".npy") for k in npz.namelist()):
                        raise ValueError(f"invalid NPZ: {name}")
                stream.seek(0)
                with archive.open(name, "w", force_zip64=True) as target:
                    shutil.copyfileobj(stream, target, 1024 * 1024)
                hashes[name] = digest
    return hashes


async def _upload(execute: Execute, stream: BinaryIO, size: int) -> int:
    offset = 0
    while raw := stream.read(size):
        encoded = base64.b64encode(raw).decode("ascii")
        mode = "wb" if offset == 0 else "r+b"
        try:
            await execute(
                f"with bundle.open({mode!r}) as f:\n"
                f"    _ = f.seek({offset})\n"
                f"    _ = f.write(base64.b64decode({encoded!r}, validate=True))\n"
            )
        except ColabFailure as exc:
            if exc.code != "payload_too_large" or len(raw) <= MIN_CHUNK_BYTES:
                raise
            size = max(MIN_CHUNK_BYTES, len(raw) // 2)
            stream.seek(offset)
        else:
            offset += len(raw)
    return size


async def _download(execute: Execute, name: str, destination: Path) -> str:
    reply = await execute(f"""
path = root / {name!r}
with path.open("rb") as f:
    print(json.dumps([path.stat().st_size, sha(path), base64.b64encode(f.read({DOWNLOAD_BYTES})).decode("ascii")]))
""")
    size, expected, encoded = json.loads(reply["stdout"])
    digest = hashlib.sha256()
    with TemporaryFile() as data:
        while True:
            raw = base64.b64decode(encoded, validate=True)
            if len(raw) != min(DOWNLOAD_BYTES, size - data.tell()):
                raise ColabFailure("colab_download_digest", name)
            digest.update(raw)
            data.write(raw)
            if data.tell() == size:
                break
            reply = await execute(
                f"with (root / {name!r}).open('rb') as f:\n"
                f"    _ = f.seek({data.tell()})\n"
                f"    print(base64.b64encode(f.read({DOWNLOAD_BYTES})).decode('ascii'))"
            )
            encoded = reply["stdout"].strip()
        if digest.hexdigest() != expected:
            raise ColabFailure("colab_download_digest", name)
        data.seek(0)
        with destination.open("xb") as target:
            shutil.copyfileobj(data, target)
    return expected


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
        bundle.seek(0)
        args = list(argv) if argv is not None else list(hashes)[1:]

        async def work(execute: Execute) -> dict:
            device = (await execute(_PROBE)).get("stdout", "").strip()
            if not device:
                raise ColabFailure("colab_missing_device_proof")
            size = await _upload(execute, bundle, chunk_bytes)
            verified = await execute(f"""
def sha(path):
    with path.open("rb") as f:
        return hashlib.file_digest(f, "sha256").hexdigest()
if sha(bundle) != {digest!r}:
    raise ValueError("archive SHA-256 mismatch")
with zipfile.ZipFile(bundle) as archive:
    archive.extractall(root)
print(json.dumps({{name: sha(root / name) for name in {list(hashes)!r}}}))
""")
            if json.loads(verified["stdout"]) != hashes:
                raise ColabFailure("colab_remote_digest_mismatch")
            result = await execute(f"""
cmd = [sys.executable, "-u", str(root / {script.name!r}), *{args!r}]
process = subprocess.run(cmd, cwd=root, capture_output=True, text=True)
print(process.stdout, end="")
print(process.stderr, file=sys.stderr, end="")
process.check_returncode()
""")
            outputs = {name: await _download(execute, name, dest) for name, dest in fetch}
            return {
                "device": device,
                "bundle_sha256": digest,
                "files": hashes,
                "outputs": outputs,
                "chunk_bytes": size,
                "stdout": result.get("stdout", ""),
                "stderr": result.get("stderr", ""),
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
