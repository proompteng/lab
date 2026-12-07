"""Stage registered dev inputs and run ALPHA-47 on one detached Colab CUDA worker."""

import argparse
import asyncio
import base64
import hashlib
import io
import json
import os
import signal
import subprocess
import zipfile
from datetime import timedelta
from pathlib import Path

from mcp import ClientSession, StdioServerParameters
from mcp.client.stdio import stdio_client
from mcp.shared.exceptions import McpError

from bayn_research.data.alpha34_equities import DEV_END
from bayn_research.data.alpha44 import load_panel
from bayn_research.experiments.alpha42_eval import write_json
from bayn_research.experiments.alpha47_protocol import COHORT, LABELS, MEMBERS, PRIMARY, STUDY_SCHEMA, registration
from bayn_research.experiments.layout import EXPERIMENTS_DIR, source_commit
from bayn_research.experiments.run_alpha42 import LEASE_MINUTES, PAGE_BYTES, STATUS_CELL, allocate
from bayn_research.experiments.run_alpha44 import PACKAGE, SOURCES, SRC
from bayn_research.playground.colab_runner import (
    AUTO_ACCELERATORS,
    AUTO_SHAPES,
    CHUNK_BYTES,
    ColabFailure,
    Payload,
    _colab_status,
    _mcp_failure,
)
from bayn_research.playground.dev_pack import ROOT, sha256_file

REGISTRATION = EXPERIMENTS_DIR / "studies" / "alpha47" / "preregistration.json"
WORKER_SOURCES = (
    *SOURCES,
    "experiments/alpha42_eval.py",
    "experiments/alpha47_protocol.py",
    "experiments/alpha47_worker.py",
    "models/alpha42_cuda.py",
    "models/alpha47_cuda.py",
)
OUTPUTS = ("canonical.json", "gpu.json", "phases.npz", "checkpoint.npz", "progress.log")
MAX_RESULT = 4 * 1024**2
STATUS = STATUS_CELL.replace("alpha42_worker", "alpha47_worker")
UPLOAD_CHUNKS_PER_CELL = 3  # 3 x 180 KiB base64-encoded plus write statements stays below 786 KiB.


def bundle(inputs, registry):
    reg = REGISTRATION.read_bytes()
    if json.loads(reg) != registration():
        raise ValueError("preregistration does not match the executable ALPHA-47 protocol")
    (record,) = json.loads((registry / "registry.json").read_bytes())["records"]
    if (
        record["cohort"]["cohortId"] != COHORT
        or record["cohort"]["memberIds"] != list(MEMBERS)
        or record["committedAt"] >= (registry / "born-at.txt").read_text().strip()
    ):
        raise ValueError("register the complete formal cohort before ALPHA-47 scoring")
    binding = json.loads((inputs / "inputs.json").read_bytes())
    load_panel(inputs / "panel.npz", binding["panel_sha256"])
    if sha256_file(inputs / "calendar.parquet") != binding["calendar_sha256"]:
        raise ValueError("calendar witness changed after preparation")
    commit = source_commit(
        [Path(__file__), PACKAGE / "experiments/run_alpha42.py", *(PACKAGE / p for p in WORKER_SOURCES)],
        registration_path=REGISTRATION,
    )
    members = {
        "panel.npz": (inputs / "panel.npz").read_bytes(),
        "calendar.parquet": (inputs / "calendar.parquet").read_bytes(),
        "preregistration.json": reg,
        "source.commit": subprocess.check_output(["git", "cat-file", "commit", commit], cwd=ROOT),
    }
    sources = hashlib.sha256()
    for path in WORKER_SOURCES:
        name = f"{SRC}/bayn_research/{path}"
        content = members[name] = (PACKAGE / path).read_bytes()
        sources.update(name.encode() + b"\0" + hashlib.sha256(content).digest())
    raw = io.BytesIO()
    with zipfile.ZipFile(raw, "w") as zip_file:
        for name, content in members.items():
            zip_file.writestr(zipfile.ZipInfo(name), content, zipfile.ZIP_DEFLATED)
    packed = raw.getvalue()
    if CHUNK_BYTES != 180 * 1024 or len(packed) > 12 * 1024**2:
        raise ValueError("ALPHA-47 requires bounded equity-only 180 KiB transfers")
    binding.update(
        source_commit=commit,
        source_bundle_sha256=sources.hexdigest(),
        preregistration_sha256=hashlib.sha256(reg).hexdigest(),
        registry_sha256=sha256_file(registry / "registry.json"),
        formal_birth_sha256=sha256_file(registry / "born-at.txt"),
    )
    return Payload(packed, hashlib.sha256(packed).hexdigest(), DEV_END, 1), binding, list(members)


def launcher(payload, binding, members):
    worker = f"""\
import importlib.util, subprocess, sys, zipfile
from pathlib import Path
root = Path("/tmp/work")
sys.path.insert(0, str(root / {SRC!r}))
if importlib.util.find_spec("psycopg") is None:
    deps = root / "deps"
    subprocess.run([sys.executable, "-m", "pip", "-q", "install", "--target", str(deps),
                    "psycopg[binary]==3.2.12"], check=True)
    sys.path.insert(0, str(deps))
from bayn_research.experiments.alpha47_worker import run
run(root, {binding!r})
with zipfile.ZipFile(root / "result.zip", "w", compression=zipfile.ZIP_DEFLATED) as archive:
    for name in {OUTPUTS!r}:
        archive.write(root / name, name)
"""
    return f"""\
import hashlib, json, os, subprocess, sys, zipfile
from pathlib import Path
study_root = Path("/tmp/work")
if "alpha47_worker" not in globals():
    raw = Path({payload.remote_path!r})
    with raw.open("rb") as stream:
        if hashlib.file_digest(stream, "sha256").hexdigest() != {payload.sha256!r}:
            raise ValueError("ALPHA-47 payload SHA-256 mismatch")
    study_root.mkdir(mode=0o700, exist_ok=True)
    with zipfile.ZipFile(raw) as archive:
        if sorted(archive.namelist()) != {sorted(members)!r}:
            raise ValueError("unexpected ALPHA-47 payload member")
        archive.extractall(study_root)
    raw.unlink()
    env = dict(os.environ, CUBLAS_WORKSPACE_CONFIG=":4096:8", OPENBLAS_NUM_THREADS="1", OMP_NUM_THREADS="2")
    with (study_root / "progress.log").open("wb") as log:
        alpha47_worker = subprocess.Popen(
            [sys.executable, "-I", "-u", "-c", {worker!r}], cwd=study_root, env=env, stdout=log,
            stderr=subprocess.STDOUT, start_new_session=True,
        )
print(json.dumps({{"pid": alpha47_worker.pid}}))
"""


def unpack(raw, output, binding, transport):
    if hashlib.sha256(raw).hexdigest() != transport["result_sha256"] or transport["runtimes_after_cleanup"] != []:
        raise ValueError("ALPHA-47 result checksum or cleanup mismatch")
    with zipfile.ZipFile(io.BytesIO(raw)) as archive:
        if (
            sorted(archive.namelist()) != sorted(OUTPUTS)
            or sum(member.file_size for member in archive.infolist()) > MAX_RESULT
        ):
            raise ValueError("unexpected ALPHA-47 result ZIP")
        files = {name: archive.read(name) for name in OUTPUTS}
    gpu = json.loads(files["gpu.json"])
    if (
        gpu["schema"] != STUDY_SCHEMA
        or gpu["binding"] != binding
        or gpu["arms"] != list(LABELS)
        or gpu["primary"] != PRIMARY
        or gpu["authority_state"] != "OBSERVE"
        or gpu["sealed_looks"] != 0
        or gpu["crypto_observations"] != 0
        or not gpu["cuda"]
    ):
        raise ValueError("readback does not bind the registered CUDA study")
    output.mkdir(mode=0o700)
    for name, data in files.items():
        (output / name).write_bytes(data)
    write_json(output / "transport.json", transport | {"files": {name: sha256_file(output / name) for name in OUTPUTS}})
    print(f"Verified ALPHA-47 on {gpu['device']} and an empty Colab runtime inventory", flush=True)


async def run_colab(inputs, registry, output):
    if output.exists():
        raise ValueError("ALPHA-47 output already exists")
    payload, binding, members = bundle(inputs, registry)
    raw = bytearray()

    async def workload(execute):
        # Leave room for the scoped bridge's session and runtime finalizers.
        async with asyncio.timeout((LEASE_MINUTES - 2) * 60):
            chunks = tuple(payload.chunks())
            for start in range(0, len(chunks), UPLOAD_CHUNKS_PER_CELL):
                end = min(start + UPLOAD_CHUNKS_PER_CELL, len(chunks))
                await execute("".join(chunks[start:end]))
                i = end
                if i % 6 == 0 or i == payload.chunk_count:
                    print(f"ALPHA-47 uploaded {i}/{payload.chunk_count} dev chunks", flush=True)
            pid = json.loads((await execute(launcher(payload, binding, members)))["stdout"])["pid"]
            if type(pid) is not int or pid <= 0:
                raise ColabFailure("colab_receipt_invalid", "missing detached process")
            print(f"ALPHA-47 detached PID {pid}; observing every 60s", flush=True)
            previous = None
            while True:
                await asyncio.sleep(60)
                try:
                    status = json.loads((await execute(STATUS))["stdout"])
                except ColabFailure as error:
                    if error.code not in {"UNAVAILABLE", "DEADLINE_EXCEEDED", "colab_upstream_timeout", "RATE_LIMITED"}:
                        raise
                    print(f"Continuing to observe PID {pid} after {error.code}", flush=True)
                    continue
                if status["returncode"] == 0:
                    break
                progress = status["progress"]
                if status["returncode"] is not None:
                    raise ColabFailure(
                        "colab_execution_failed", f"ALPHA-47 worker exit {status['returncode']}: {progress}"
                    )
                if progress != previous:
                    print(progress, flush=True)
                    previous = progress
            size = status["bytes"]
            if type(size) is not int or not 0 < size <= MAX_RESULT:
                raise ColabFailure("colab_receipt_invalid", "unexpected ZIP size")
            print(f"ALPHA-47 PID {pid} finished; verifying {size} result bytes before deleting its runtime", flush=True)
            for offset in range(0, size, PAGE_BYTES):
                reply = await execute(
                    "from base64 import b64encode\n"
                    "with (study_root / 'result.zip').open('rb') as f:\n"
                    f"    _ = f.seek({offset})\n"
                    f"    print(b64encode(f.read({PAGE_BYTES})).decode('ascii'))\n"
                )
                page = base64.b64decode(reply["stdout"].strip(), validate=True)
                if len(page) != min(PAGE_BYTES, size - offset):
                    raise ColabFailure("colab_receipt_invalid", "readback page size")
                raw.extend(page)
            if hashlib.sha256(raw).hexdigest() != status["sha256"]:
                raise ColabFailure("colab_receipt_invalid", "result checksum mismatch")
            return {
                "pid": pid,
                "chunk_bytes": CHUNK_BYTES,
                "poll_seconds": 60,
                "payload_sha256": payload.sha256,
                "result_sha256": status["sha256"],
            }

    server = StdioServerParameters(command="/usr/local/bin/colab-mcp-bridge", env=dict(os.environ))
    failure = None
    async with stdio_client(server) as (read, write), ClientSession(read, write) as client:

        async def call(name, args):
            try:
                result = await client.call_tool(name, args, read_timeout_seconds=timedelta(seconds=665))
            except McpError as error:
                raise _mcp_failure(error) from None
            if result.isError:
                raise ColabFailure(_colab_status(str(result.structuredContent or result.content)))
            data = result.structuredContent
            if data is None and len(result.content) == 1 and result.content[0].type == "text":
                data = json.loads(result.content[0].text)
            if not isinstance(data, dict):
                raise ColabFailure("colab_tool_response_invalid")
            return data

        owner, loop = asyncio.current_task(), asyncio.get_running_loop()
        loop.add_signal_handler(signal.SIGTERM, owner.cancel)
        try:
            await client.initialize()
            transport = await allocate(
                workload,
                call,
                courtesy_seconds=150,
                allowed_specs={(gpu, shape) for gpu in AUTO_ACCELERATORS for shape in AUTO_SHAPES},
            )
        except (ColabFailure, ValueError, TimeoutError) as error:
            failure = error
        except asyncio.CancelledError:
            failure = ColabFailure("colab_interrupted")
        finally:
            loop.remove_signal_handler(signal.SIGTERM)
    if failure is not None:
        raise failure
    unpack(raw, output, binding, transport)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ("inputs", "registry", "output"):
        parser.add_argument(name, type=lambda path: Path(path).resolve())
    args = parser.parse_args()
    asyncio.run(run_colab(args.inputs, args.registry, args.output))


if __name__ == "__main__":
    main()
