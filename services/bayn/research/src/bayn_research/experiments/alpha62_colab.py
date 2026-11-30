"""Stage, bind and operate exactly one owned ALPHA-62 Colab CUDA lease."""

from __future__ import annotations

import argparse
import asyncio
import base64
import hashlib
import io
import json
import signal
import time
import zipfile
from datetime import timedelta
from pathlib import Path

from mcp import ClientSession, StdioServerParameters
from mcp.client.stdio import stdio_client
from mcp.shared.exceptions import McpError

from bayn_research.data.alpha32_sip import digest
from bayn_research.data.alpha62_sip import load, prepare
from bayn_research.experiments.alpha39_colab import SPEC_ORDER
from bayn_research.experiments.alpha62_protocol import (
    ARCHIVE_SHA,
    ARMS,
    EXPERIMENT,
    INPUT_HASHES,
    LAST,
    PRIMARY,
    REPEAT,
    RESULT_LIMIT,
    WAIT_LIMIT,
    WAIT_SECONDS,
    WARMUP,
    compute_registration,
    registration,
)
from bayn_research.experiments.run_alpha42 import PAGE_BYTES, allocate, source_commit
from bayn_research.experiments.run_alpha44 import PACKAGE, ROOT, SOURCES, SRC, STATUS, Study, accept_readback, launcher
from bayn_research.playground.colab_runner import CHUNK_BYTES, ColabFailure, Payload, _colab_status, _mcp_failure

REGISTRATION = ROOT / "experiments/preregistrations/alpha62_protocol.json"
COMPUTE_ANNEX = ROOT / "experiments/preregistrations/alpha62_cuda_graph.json"
OUTPUTS = ("canonical.json", "gpu.json", "paths.npz", "progress.log", "nvidia.csv", "tensor.csv")
STUDY = Study(
    experiment=EXPERIMENT,
    primary=PRIMARY,
    labels=ARMS,
    warmup=WARMUP,
    protocol=registration,
    registration_path=REGISTRATION,
    runner_path=Path(__file__),
    sources=(
        *SOURCES,
        "data/alpha32_sip.py",
        "data/alpha62_sip.py",
        "experiments/alpha32_protocol.py",
        "experiments/alpha62_protocol.py",
        "experiments/alpha62_fit.py",
        "experiments/alpha62_telemetry.py",
        "experiments/alpha62_worker.py",
        "models/alpha62_microstructure.py",
    ),
    worker_module="bayn_research.experiments.alpha62_worker",
    outputs=OUTPUTS,
    max_result_bytes=RESULT_LIMIT,
    result_compression=zipfile.ZIP_LZMA,
)


def bind(work):
    reg = REGISTRATION.read_bytes()
    if registration() != json.loads(reg):
        raise ValueError("checked-in preregistration differs from the executable protocol")
    annex = COMPUTE_ANNEX.read_bytes()
    if compute_registration() != json.loads(annex):
        raise ValueError("checked-in compute annex differs from the registered repeat")
    load(work)
    sd = hashlib.sha256()
    members = {}
    for name in STUDY.sources:
        path = f"{SRC}/bayn_research/{name}"
        raw = (PACKAGE / name).read_bytes()
        sd.update(path.encode() + b"\0" + hashlib.sha256(raw).digest())
        members[path] = raw
    commit = source_commit(
        [
            Path(__file__),
            REGISTRATION,
            COMPUTE_ANNEX,
            *(PACKAGE / name for name in STUDY.sources),
            PACKAGE / "experiments/run_alpha42.py",
            PACKAGE / "experiments/run_alpha44.py",
            PACKAGE / "playground/colab_runner.py",
        ]
    )
    input_hashes = {name: digest(work / name) for name in ("equity.npz", "companions.npz")}
    if input_hashes != INPUT_HASHES:
        raise ValueError("compute repeat must use the original development payload bytes")
    binding = {
        "source_commit": commit,
        "source_bundle_sha256": sd.hexdigest(),
        "preregistration_sha256": hashlib.sha256(reg).hexdigest(),
        "archive_sha256": ARCHIVE_SHA,
        "input_sha256": input_hashes,
        "execution_repeat": REPEAT,
        "execution_annex_sha256": hashlib.sha256(annex).hexdigest(),
    }
    members["compute-annex.json"] = annex
    return binding, reg, members


def bundle(work):
    binding, reg, members = bind(work)
    buffer = io.BytesIO()
    with zipfile.ZipFile(buffer, "w") as archive:
        for key, raw in members.items():
            archive.writestr(zipfile.ZipInfo(key), raw, zipfile.ZIP_DEFLATED)
        archive.writestr(zipfile.ZipInfo("preregistration.json"), reg)
        for key, digest_ in binding["input_sha256"].items():
            raw = (work / key).read_bytes()
            if hashlib.sha256(raw).hexdigest() != digest_:
                raise ValueError(f"input changed while building Colab payload: {key}")
            archive.writestr(zipfile.ZipInfo(key), raw)
    payload = buffer.getvalue()
    if not 0 < len(payload) <= 20 * 1024**2:
        raise ValueError("registered SIP payload must fit within 20 MiB")
    names = [*members, "preregistration.json", *binding["input_sha256"]]
    return Payload(payload, hashlib.sha256(payload).hexdigest(), LAST, 1), binding, names


async def run_colab(work: Path, output: Path):
    if output.exists():
        raise ValueError("refusing to replace a prior ALPHA-62 run")
    payload, binding, members = bundle(work)
    print(
        f"Registered commit {binding['source_commit']}; {len(payload.packed)} bytes / {payload.chunk_count} chunks",
        flush=True,
    )
    raw = bytearray()
    teardown = {}

    async def workload(execute):
        # Quota pacing and deadline reattachment are handled by the shared allocator.
        uploaded = time.monotonic()
        for ix, code in enumerate(payload.chunks(), 1):
            await execute(code)
            if ix % 6 == 0 or ix == payload.chunk_count:
                print(f"Uploaded {ix}/{payload.chunk_count} chunks", flush=True)
        info = json.loads((await execute(launcher(payload, binding, members, STUDY)))["stdout"])
        pid = info["pid"]
        print(
            f"Detached Colab PID {pid}. The launcher verified the exact payload SHA-256. Checking every 60s.",
            flush=True,
        )
        previous = None
        while True:
            await asyncio.sleep(60)
            desc = json.loads((await execute(STATUS))["stdout"])
            if desc["returncode"] == 0:
                break
            progress = desc["progress"]
            if desc["returncode"] is not None:
                raise ColabFailure("colab_execution_failed", f"worker exited {desc['returncode']}: {progress}")
            if progress != previous:
                print(progress, flush=True)
                previous = progress

        size = desc["bytes"]
        if type(size) is not int or not 0 < size < RESULT_LIMIT:
            raise ValueError(f"unexpected compact result byte count: {size}")
        start = time.monotonic()
        page = 64 * 1024
        while (offset := len(raw)) < size:
            try:
                response = await execute(
                    "from base64 import b64encode\n"
                    "with (study_root / 'result.zip').open('rb') as f:\n"
                    f"    _ = f.seek({offset})\n"
                    f"    p = b64encode(f.read({page})).decode()\n"
                    "    for i in range(0, len(p), 16384): print(p[i:i+16384])"
                )
            except ColabFailure as error:
                if error.code != "colab_output_truncated" or page <= PAGE_BYTES:
                    raise
                page = max(PAGE_BYTES, 3 * page // 5)
                continue
            block = base64.b64decode("".join(response["stdout"].splitlines()), validate=True)
            if len(block) != min(size - offset, page):
                raise ValueError("compact result page has the wrong length")
            raw.extend(block)
        if hashlib.sha256(raw).hexdigest() != desc["sha256"]:
            raise ValueError("compact result failed SHA-256 readback")
        return {
            "payload_sha256": payload.sha256,
            "payload_bytes": len(payload.packed),
            "result_sha256": desc["sha256"],
            "result_bytes": size,
            "download_seconds": time.monotonic() - start,
            "chunk_bytes": CHUNK_BYTES,
            "upload_chunks": payload.chunk_count,
            "lease_workload_seconds": time.monotonic() - uploaded,
            "worker_pid": pid,
            "poll_seconds": 60,
        }

    server = StdioServerParameters(command="/usr/local/bin/colab-mcp-bridge")
    receipt, failure = None, None
    async with stdio_client(server) as (source, sink), ClientSession(source, sink) as client:

        async def call(name, args):
            try:
                result = await client.call_tool(name, args, read_timeout_seconds=timedelta(seconds=665))
            except McpError as exc:
                raise _mcp_failure(exc) from None
            if result.isError:
                raise ColabFailure(_colab_status(str(result.structuredContent or result.content)))
            response = result.structuredContent
            if response is None and len(result.content) == 1 and result.content[0].type == "text":
                response = json.loads(result.content[0].text)
            if not isinstance(response, dict):
                raise ColabFailure("colab_tool_response_invalid")
            if name == "execute_code" and response.get("outputTruncated"):
                raise ColabFailure("colab_output_truncated")
            if name in ("delete_session", "delete_runtime"):
                teardown[name] = args["name"]
            return response

        loop, task = asyncio.get_running_loop(), asyncio.current_task()
        if task is None:
            raise RuntimeError("Colab transport needs an owning task")
        loop.add_signal_handler(signal.SIGTERM, task.cancel)
        try:
            await client.initialize()
            receipt = await allocate(
                workload,
                call,
                courtesy_seconds=WAIT_SECONDS,
                allowed_specs=set(SPEC_ORDER),
                max_wait_seconds=WAIT_LIMIT,
            )
        except asyncio.CancelledError:
            failure = ColabFailure("colab_interrupted")
        except (ColabFailure, OSError, ValueError, McpError) as exc:
            failure = exc
        finally:
            loop.remove_signal_handler(signal.SIGTERM)
    if failure:
        raise failure
    if receipt is None or "delete_runtime" not in teardown:
        raise ColabFailure("colab_cleanup_unconfirmed")
    receipt["teardown"] = teardown
    return accept_readback(raw, {"binding": binding, "payload_sha256": payload.sha256}, receipt, output, study=STUDY)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("command", choices=("prepare", "run"))
    parser.add_argument("work", type=Path)
    opt = parser.parse_args()
    work = opt.work.resolve()
    if opt.command == "prepare":
        prepare(work)
    else:
        asyncio.run(run_colab(work, work / "cuda"))


if __name__ == "__main__":
    main()
