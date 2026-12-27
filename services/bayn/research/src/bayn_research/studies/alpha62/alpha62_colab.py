"""Stage, bind and operate exactly one owned ALPHA-62 Colab CUDA lease."""

from __future__ import annotations

import argparse
import asyncio
import base64
import hashlib
import io
import json
import os
import signal
import time
import zipfile
from dataclasses import replace
from datetime import timedelta
from pathlib import Path

from mcp import ClientSession, StdioServerParameters
from mcp.client.stdio import stdio_client
from mcp.shared.exceptions import McpError

from bayn_research.data.alpha32_sip import digest
from bayn_research.experiments.alpha39_colab import SPEC_ORDER
from bayn_research.experiments.layout import preregistration_path
from bayn_research.experiments.run_alpha42 import PAGE_BYTES, allocate, source_commit
from bayn_research.experiments.run_alpha44 import PACKAGE, SOURCES, SRC, STATUS, Study, accept_readback, launcher
from bayn_research.playground.colab_runner import CHUNK_BYTES, ColabFailure, Payload, _colab_status, _mcp_failure
from bayn_research.studies.alpha62.alpha62_protocol import (
    ACTIVATION_REPEAT,
    ARCHIVE_SHA,
    ARMS,
    ENCODER_REPEAT,
    EXPERIMENT,
    FUSION_REPEAT,
    INPUT_HASHES,
    LAST,
    PRIMARY,
    REPEAT,
    RESULT_LIMIT,
    WAIT_LIMIT,
    WAIT_SECONDS,
    WARMUP,
    registration,
    registration_bytes,
    registration_document,
)
from bayn_research.studies.alpha62.alpha62_sip import load, prepare

REGISTRATION = preregistration_path(EXPERIMENT)
OUTPUTS = ("canonical.json", "gpu.json", "paths.npz", "progress.log", "nvidia.csv", "tensor.csv")
MODULE = "studies/alpha62"
STUDY = Study(
    experiment=EXPERIMENT,
    primary=PRIMARY,
    labels=ARMS,
    warmup=WARMUP,
    protocol=registration,
    registration_path=REGISTRATION,
    runner_path=Path(__file__),
    sources=(
        "__init__.py",
        "studies/__init__.py",
        *SOURCES,
        "data/alpha32_sip.py",
        "experiments/alpha32_protocol.py",
        "kernels/batched_spd.py",
        *(
            f"{MODULE}/{name}.py"
            for name in (
                "__init__",
                "alpha62_sip",
                "alpha62_protocol",
                "alpha62_fit",
                "alpha62_telemetry",
                "alpha62_worker",
                "alpha62_microstructure",
            )
        ),
    ),
    worker_module="bayn_research.studies.alpha62.alpha62_worker",
    outputs=OUTPUTS,
    max_result_bytes=RESULT_LIMIT,
    result_compression=zipfile.ZIP_LZMA,
)
ACTIVATION_PROFILE = replace(
    STUDY,
    experiment=ACTIVATION_REPEAT,
    sources=(*STUDY.sources, f"{MODULE}/alpha62_activation_profile.py"),
    worker_module="bayn_research.studies.alpha62.alpha62_activation_profile",
    outputs=("gpu.json", "progress.log", "tensor.csv"),
)
FUSION_PROFILE = replace(ACTIVATION_PROFILE, experiment=FUSION_REPEAT)
ENCODER_PROFILE = replace(ACTIVATION_PROFILE, experiment=ENCODER_REPEAT)
EXECUTE_SPACING_SECONDS = 12


def colab_bridge_server():
    settings = ("COLAB_MCP_GATEWAY_URL", "COLAB_MCP_TOKEN_PATH")
    env = {name: value for name in settings if (value := os.getenv(name)) is not None}
    return StdioServerParameters(command="/usr/local/bin/colab-mcp-bridge", env=env)


def pace_execution(call, *, monotonic=time.monotonic, sleep=asyncio.sleep):
    """Leave headroom below six execute requests in the gateway's 62-second rolling window."""
    next_execute = 0.0

    async def paced(name, args):
        nonlocal next_execute
        if name == "execute_code":
            if (delay := next_execute - monotonic()) > 0:
                await sleep(delay)
            next_execute = monotonic() + EXECUTE_SPACING_SECONDS
        return await call(name, args)

    return paced


def bridge_failure(error: McpError | str) -> ColabFailure:
    if isinstance(error, McpError):
        message, code = error.error.message, _mcp_failure(error).code
    else:
        message, code = error, _colab_status(error)
    # The bridge can return HTTP/connection failures as generic MCP errors without an upstream status.
    if code in {"colab_tool_error", "colab_upstream_error"}:
        if "Unable to connect. Is the computer able to access the url?" in message:
            code = "UNAVAILABLE"
        elif "Colab returned HTTP 429" in message:
            code = "RATE_LIMITED"
    return ColabFailure(code)


def checked_registration():
    document = json.loads(REGISTRATION.read_bytes())
    if document != registration_document():
        raise ValueError("checked-in preregistration differs from the executable protocol")
    return document


def bind(work, *, study=STUDY):
    document = checked_registration()
    repeat = REPEAT if study is STUDY else study.experiment
    reg = registration_bytes(document["study"])
    annex = registration_bytes(document["execution_annexes"][repeat])
    load(work)
    sd = hashlib.sha256()
    members = {}
    for name in study.sources:
        path = f"{SRC}/bayn_research/{name}"
        raw = (PACKAGE / name).read_bytes()
        sd.update(path.encode() + b"\0" + hashlib.sha256(raw).digest())
        members[path] = raw
    commit = source_commit(
        [
            Path(__file__),
            *(PACKAGE / name for name in study.sources),
            PACKAGE / "experiments/layout.py",
            PACKAGE / "experiments/run_alpha42.py",
            PACKAGE / "experiments/run_alpha44.py",
            PACKAGE / "playground/colab_runner.py",
        ],
        registration_path=REGISTRATION,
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
        "execution_repeat": repeat,
        "execution_annex_sha256": hashlib.sha256(annex).hexdigest(),
    }
    members["compute-annex.json"] = annex
    return binding, reg, members


def bundle(work, *, study=STUDY):
    binding, reg, members = bind(work, study=study)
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


async def run_colab(work: Path, output: Path, *, study=STUDY, capacity_wait_seconds=WAIT_LIMIT):
    if output.exists():
        raise ValueError("refusing to replace a prior ALPHA-62 run")
    if not 0 < capacity_wait_seconds <= WAIT_LIMIT:
        raise ValueError("capacity wait must be within the registered 45-minute bound")
    payload, binding, members = bundle(work, study=study)
    print(
        f"Registered commit {binding['source_commit']}; {len(payload.packed)} bytes / {payload.chunk_count} chunks",
        flush=True,
    )
    raw = bytearray()
    teardown = {}

    async def workload(execute):
        # Absolute chunk writes and the shared allocator's execution IDs make retries idempotent.
        uploaded = time.monotonic()
        for ix, code in enumerate(payload.chunks(), 1):
            await execute(code)
            if ix % 6 == 0 or ix == payload.chunk_count:
                print(f"Uploaded {ix}/{payload.chunk_count} chunks", flush=True)
        info = json.loads((await execute(launcher(payload, binding, members, study)))["stdout"])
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

    server = colab_bridge_server()
    receipt, failure = None, None
    async with stdio_client(server) as (source, sink), ClientSession(source, sink) as client:

        async def call(name, args):
            try:
                result = await client.call_tool(name, args, read_timeout_seconds=timedelta(seconds=665))
            except McpError as exc:
                raise bridge_failure(exc) from None
            if result.isError:
                raise bridge_failure(str(result.structuredContent or result.content))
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
                pace_execution(call),
                courtesy_seconds=WAIT_SECONDS,
                allowed_specs={
                    spec for spec in SPEC_ORDER if study not in (FUSION_PROFILE, ENCODER_PROFILE) or spec[0] != "T4"
                },
                max_wait_seconds=capacity_wait_seconds,
            )
        except asyncio.CancelledError:
            failure = ColabFailure("colab_interrupted")
        except (ColabFailure, OSError, ValueError, McpError) as exc:
            failure = exc
        finally:
            loop.remove_signal_handler(signal.SIGTERM)
    if failure:
        raise failure
    if receipt is None or teardown.get("delete_session") != f"{teardown.get('delete_runtime')}/sessions/bayn":
        raise ColabFailure("colab_cleanup_unconfirmed")
    receipt["teardown"] = teardown
    return accept_readback(raw, {"binding": binding, "payload_sha256": payload.sha256}, receipt, output, study=study)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "command", choices=("prepare", "run", "activation-profile", "portfolio-profile", "encoder-profile")
    )
    parser.add_argument("work", type=Path)
    opt = parser.parse_args()
    work = opt.work.resolve()
    if opt.command == "prepare":
        prepare(work)
    elif opt.command == "run":
        asyncio.run(run_colab(work, work / "cuda"))
    elif opt.command == "activation-profile":
        asyncio.run(run_colab(work, work / "activation-profile", study=ACTIVATION_PROFILE))
    elif opt.command == "portfolio-profile":
        asyncio.run(run_colab(work, work / "portfolio-profile", study=FUSION_PROFILE))
    else:
        asyncio.run(run_colab(work, work / "encoder-profile", study=ENCODER_PROFILE))


if __name__ == "__main__":
    main()
