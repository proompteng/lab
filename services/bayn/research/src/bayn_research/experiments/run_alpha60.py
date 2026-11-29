"""Prepare the verified ALPHA-60 inputs and run the detached 60-minute Colab study."""

import argparse
import asyncio
import base64
import hashlib
import json
import os
import signal
import sys
import zipfile
from dataclasses import replace
from datetime import timedelta
from pathlib import Path
from time import monotonic, time

from mcp import ClientSession, StdioServerParameters
from mcp.client.stdio import stdio_client
from mcp.shared.exceptions import McpError

from bayn_research.data.alpha44 import fetch_facts
from bayn_research.experiments.alpha60_inputs import load_market, prepare
from bayn_research.experiments.alpha60_protocol import (
    EXPERIMENT,
    LABELS,
    POLL_SECONDS,
    PRIMARY,
    RESULT_BYTES,
    RETRY_SECONDS,
    SAFETY_MINUTES,
    WARMUP,
    WORKER_SECONDS,
    registration,
)
from bayn_research.experiments.run_alpha42 import PAGE_BYTES, allocate
from bayn_research.experiments.run_alpha44 import (
    OUTPUTS,
    STATUS,
    accept_manual,
    accept_readback,
    bundle,
    emit,
    launcher,
)
from bayn_research.experiments.run_alpha50 import ALPHA50
from bayn_research.playground.colab_runner import CHUNK_BYTES, ColabFailure, _colab_status, _mcp_failure
from bayn_research.playground.dev_pack import ROOT

ALPHA60 = replace(
    ALPHA50,
    experiment=EXPERIMENT,
    primary=PRIMARY,
    labels=LABELS,
    warmup=WARMUP,
    protocol=registration,
    registration_path=ALPHA50.registration_path.with_name("alpha60.json"),
    runner_path=Path(__file__),
    local_sources=(ROOT / "scripts" / "alpha14-inputs.ts",),
    sources=tuple(
        sorted(
            (
                *ALPHA50.sources,
                "experiments/alpha54_protocol.py",
                "experiments/alpha55_protocol.py",
                "experiments/alpha56_protocol.py",
                "experiments/alpha60_features.py",
                "experiments/alpha60_inputs.py",
                "experiments/alpha60_protocol.py",
                "experiments/alpha60_training.py",
                "experiments/alpha60_worker.py",
                "models/alpha55_beta_neutral.py",
                "models/alpha56_sleeve5.py",
                "models/alpha60_st_transformer.py",
            )
        )
    ),
    worker_module="bayn_research.experiments.alpha60_worker",
    outputs=OUTPUTS,
    max_result_bytes=RESULT_BYTES + 1,
    result_page_bytes=CHUNK_BYTES,
    result_compression=zipfile.ZIP_LZMA,
    slot_wait_seconds=RETRY_SECONDS,
    max_wait_seconds=sys.maxsize,
    rank_all_gpu_specs=True,
    extra_inputs=(("filings.npz", "filings_sha256"),),
    panel_loader=load_market,
)


async def launch(inputs, output):
    if output.exists():
        raise ValueError("ALPHA-60 output already exists")
    payload, binding, members = bundle(inputs, study=ALPHA60)
    result = bytearray()
    expiry = None

    async def work(execute):
        if expiry is None:
            raise ColabFailure("colab_receipt_invalid", "missing owned lease expiry")
        # Reserve 10 minutes plus a cleanup cushion; transfer delays count against this deadline.
        deadline = expiry - SAFETY_MINUTES * 60 - 20
        try:
            async with asyncio.timeout_at(asyncio.get_running_loop().time() + deadline - time()):
                for i, cell in enumerate(payload.chunks(), 1):
                    await execute(cell)
                    if i % 6 == 0 or i == payload.chunk_count:
                        print(f"Uploaded {i}/{payload.chunk_count} verified dev chunks", flush=True)
                budget = int(min(WORKER_SECONDS, deadline - time() - 90))
                if budget < 900:
                    raise ColabFailure("alpha60_lease_budget", f"only {budget}s left for the worker")
                code = f'import os\nos.environ["ALPHA60_WORKER_SECONDS"] = "{budget}"\n'
                start = await execute(code + launcher(payload, binding, members, ALPHA60))
                pid = json.loads(start["stdout"])["pid"]
                if type(pid) is not int or pid <= 0:
                    raise ColabFailure("colab_receipt_invalid", "detached worker PID")
                print(f"Detached CUDA worker PID {pid}; budget {budget}s; polling every {POLL_SECONDS}s", flush=True)

                previous = None
                while True:
                    await asyncio.sleep(POLL_SECONDS)
                    status = json.loads((await execute(STATUS))["stdout"])
                    if status["returncode"] == 0:
                        break
                    if status["returncode"] is not None:
                        raise ColabFailure("colab_execution_failed", status["progress"])
                    if status["progress"] != previous:
                        print(status["progress"], flush=True)
                        previous = status["progress"]
                size = status["bytes"]
                if type(size) is not int or not 0 < size <= RESULT_BYTES:
                    raise ColabFailure("colab_receipt_invalid", "compact result.zip size")
                started = monotonic()
                page_bytes = CHUNK_BYTES
                while (offset := len(result)) < size:
                    try:
                        reply = await execute(
                            "from base64 import b64encode\n"
                            "with (study_root / 'result.zip').open('rb') as f:\n"
                            f"    _ = f.seek({offset})\n"
                            f"    page = b64encode(f.read({page_bytes})).decode('ascii')\n"
                            "    for i in range(0, len(page), 16384): print(page[i:i+16384])\n"
                        )
                    except ColabFailure as exc:
                        if exc.code != "colab_output_truncated" or page_bytes <= PAGE_BYTES:
                            raise
                        page_bytes = max(PAGE_BYTES, page_bytes * 3 // 5)
                        continue
                    chunk = base64.b64decode("".join(reply["stdout"].splitlines()), validate=True)
                    if len(chunk) != min(page_bytes, size - offset):
                        raise ColabFailure("colab_receipt_invalid", "result ZIP page length")
                    result.extend(chunk)
                if hashlib.sha256(result).hexdigest() != status["sha256"]:
                    raise ColabFailure("colab_receipt_invalid", "result ZIP SHA-256")
                return {
                    "payload_sha256": payload.sha256,
                    "result_sha256": status["sha256"],
                    "result_bytes": size,
                    "chunk_bytes": CHUNK_BYTES,
                    "poll_seconds": POLL_SECONDS,
                    "worker_pid": pid,
                    "worker_budget_seconds": budget,
                    "lease_seconds_left_after_readback": round(expiry - time(), 3),
                    "download_seconds": round(monotonic() - started, 3),
                }
        except TimeoutError as exc:
            raise ColabFailure("alpha60_lease_budget", "reserved lease margin reached") from exc

    error = None
    server = StdioServerParameters(command="/usr/local/bin/colab-mcp-bridge", env=dict(os.environ))
    async with stdio_client(server) as (reader, writer), ClientSession(reader, writer) as session:

        async def call(name, args):
            nonlocal expiry
            if name == "create_runtime":
                expiry = int(args["runtimeId"].split("-")[2])
            try:
                reply = await session.call_tool(name, args, read_timeout_seconds=timedelta(seconds=665))
            except McpError as exc:
                raise _mcp_failure(exc) from None
            if reply.isError:
                raise ColabFailure(_colab_status(str(reply.structuredContent or reply.content)))
            data = reply.structuredContent
            if data is None and len(reply.content) == 1 and reply.content[0].type == "text":
                data = json.loads(reply.content[0].text)
            if not isinstance(data, dict):
                raise ColabFailure("colab_tool_response_invalid")
            if name == "execute_code" and (failure := data.get("executionError")):
                raise ColabFailure("colab_execution_failed", f"{failure['name']}: {failure['value']}")
            if name == "execute_code" and data.get("outputTruncated"):
                raise ColabFailure("colab_output_truncated")
            return data

        loop, task = asyncio.get_running_loop(), asyncio.current_task()
        loop.add_signal_handler(signal.SIGTERM, task.cancel)
        try:
            await session.initialize()
            receipt = await allocate(
                work, call, courtesy_seconds=ALPHA60.slot_wait_seconds, max_wait_seconds=ALPHA60.max_wait_seconds
            )
        except ColabFailure as exc:
            error = exc
        finally:
            loop.remove_signal_handler(signal.SIGTERM)
    if error is not None:
        raise error
    return accept_readback(
        result, {"binding": binding, "payload_sha256": payload.sha256}, receipt, output, study=ALPHA60
    )


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    commands = {
        "fetch-facts": (("directory",), fetch_facts),
        "prepare": (("market", "facts", "output"), prepare),
        "gpu": (("inputs", "output"), lambda *args: asyncio.run(launch(*args))),
        "emit": (("inputs", "output"), lambda *args: emit(*args, study=ALPHA60)),
        "accept": (("emitted", "result", "transport", "output"), lambda *args: accept_manual(*args, study=ALPHA60)),
    }
    sub = parser.add_subparsers(dest="command", required=True)
    for name, (fields, _) in commands.items():
        command = sub.add_parser(name)
        for field in fields:
            command.add_argument(field, type=lambda path: Path(path).resolve())
    args = parser.parse_args()
    fields, action = commands[args.command]
    try:
        result = action(*(getattr(args, field) for field in fields))
    except (ColabFailure, ValueError, OSError) as error:
        parser.exit(1, f"{EXPERIMENT}: {error}\n")
    if result is not None:
        print(json.dumps(result, indent=2, allow_nan=False))


if __name__ == "__main__":
    main()
