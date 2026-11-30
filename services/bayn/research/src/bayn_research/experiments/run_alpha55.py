"""Admit the exact ALPHA-50 dev panel and run one detached Colab CUDA worker."""

import argparse
import asyncio
import base64
import hashlib
import json
from dataclasses import replace
from itertools import product
from pathlib import Path

from mcp.shared.exceptions import McpError

from bayn_research.data.alpha44 import fetch_facts
from bayn_research.experiments import run_alpha44
from bayn_research.experiments.alpha39_colab import _matches_accelerator, bridge
from bayn_research.experiments.alpha55_protocol import (
    DAILY_SHA256,
    EXPERIMENT,
    LEASE_WAIT_MINUTES,
    PANEL_SHA256,
    POLL_SECONDS,
    RESULT_LIMIT_BYTES,
    SLOT_WAIT_SECONDS,
    registration,
)
from bayn_research.experiments.run_alpha42 import PAGE_BYTES
from bayn_research.experiments.run_alpha50 import ALPHA50
from bayn_research.playground.colab_runner import (
    AUTO_ACCELERATORS,
    AUTO_SHAPES,
    CHUNK_BYTES,
    CHUNK_PAUSE_EVERY,
    CHUNK_PAUSE_SECONDS,
    ColabFailure,
    _accelerator_rank,
    _shape_rank,
)
from bayn_research.playground.dev_pack import open_pack

SPEC_ORDER = tuple(
    sorted(product(AUTO_ACCELERATORS, AUTO_SHAPES), key=lambda spec: (_accelerator_rank(spec[0]), _shape_rank(spec[1])))
)
ALPHA55 = replace(
    ALPHA50,
    experiment=EXPERIMENT,
    protocol=registration,
    registration_path=ALPHA50.registration_path.parents[1] / "alpha55" / "preregistration.json",
    runner_path=Path(__file__),
    sources=tuple(
        sorted(
            (
                *ALPHA50.sources,
                "experiments/alpha55_protocol.py",
                "experiments/alpha55_worker.py",
                "models/alpha55_beta_neutral.py",
            )
        )
    ),
    worker_module="bayn_research.experiments.alpha55_worker",
    max_result_bytes=RESULT_LIMIT_BYTES,
)
CUDA_PROBE = """\
import json, torch
cuda = torch.cuda.is_available() and bool(torch.version.cuda) and not torch.version.hip
print(json.dumps({
    'name': torch.cuda.get_device_name(0) if cuda else None,
    'vram_bytes': torch.cuda.get_device_properties(0).total_memory if cuda else None,
    'cuda': torch.version.cuda if cuda else None,
}))
"""


def verify_panel_binding(binding):
    if binding["daily_sha256"] != DAILY_SHA256 or binding["panel_sha256"] != PANEL_SHA256:
        raise ValueError("ALPHA-55 requires the exact registered ALPHA-50 daily and equity/XBRL panel digests")


def prepare(pack: Path, facts: Path, output: Path) -> dict:
    admitted = open_pack(pack, pack.name)
    if admitted.manifest["files"]["daily.npz"] != DAILY_SHA256:
        raise ValueError("ALPHA-55 requires the registered ALPHA-50 daily archive")
    binding = run_alpha44.prepare_inputs(pack, facts, output, study=ALPHA55)
    verify_panel_binding(binding)
    return binding


def verify_result_size(size):
    if type(size) is not int or not 0 < size < RESULT_LIMIT_BYTES:
        raise ColabFailure("colab_receipt_invalid", f"result.zip must be less than {RESULT_LIMIT_BYTES} bytes")


async def acquire(workload, *, sleep=asyncio.sleep):
    try:
        async with asyncio.timeout(LEASE_WAIT_MINUTES * 60) as wait:

            async def admitted(execute, spec):
                device = json.loads((await execute(CUDA_PROBE))["stdout"])
                if not device["cuda"] or not _matches_accelerator(
                    spec["accelerator"], device["name"], device["vram_bytes"]
                ):
                    # The scoped bridge cleans the rejected lease before trying the next GPU.
                    raise ColabFailure("alpha39_native_bf16_unavailable")
                print(f"Admitted {spec['accelerator']}/{spec['shape']}: {device['name']}", flush=True)
                wait.reschedule(None)  # The admitted runtime has its own lease.
                return await workload(execute)

            while True:
                try:
                    try:
                        return await bridge(
                            admitted,
                            spec_order=SPEC_ORDER,
                            session_id="alpha55",
                            capacity_retry_seconds=SLOT_WAIT_SECONDS,
                        )
                    except* McpError as failure:
                        # Raw grouped MCP errors come from bridge initialization, before allocation.
                        if failure.subgroup(
                            lambda e: isinstance(e, McpError) and e.error.message != "Connection closed"
                        ):
                            raise
                        reason = "Colab bridge closed during initialization"
                except ColabFailure as exc:
                    if exc.code not in {"alpha39_no_gpu_allocated", "colab_runtime_limit_reached"}:
                        raise
                    reason = str(exc)
                print(f"{reason}; retrying the GPU ladder after {SLOT_WAIT_SECONDS}s", flush=True)
                await sleep(SLOT_WAIT_SECONDS)
    except TimeoutError as exc:
        if not wait.expired():
            raise
        raise ColabFailure("alpha55_gpu_lease_wait_expired", f"{LEASE_WAIT_MINUTES} minutes") from exc


async def launch(inputs: Path, output: Path):
    if output.exists():
        raise ValueError("ALPHA-55 output already exists")
    payload, binding, members = run_alpha44.bundle(inputs, study=ALPHA55)
    verify_panel_binding(binding)
    raw = bytearray()

    async def workload(execute):
        for i, chunk in enumerate(payload.chunks(), start=1):
            await execute(chunk)
            if i % CHUNK_PAUSE_EVERY == 0:
                print(f"Uploaded {i}/{payload.chunk_count} dev/source chunks", flush=True)
                await asyncio.sleep(CHUNK_PAUSE_SECONDS)
        # The launcher verifies the whole input digest before starting the detached process.
        started = json.loads((await execute(run_alpha44.launcher(payload, binding, members, ALPHA55)))["stdout"])
        pid = started["pid"]
        if type(pid) is not int or pid <= 0:
            raise ColabFailure("colab_receipt_invalid", "detached worker PID")
        print(f"Detached CUDA worker PID {pid}; polling every {POLL_SECONDS}s", flush=True)
        previous = None
        while True:
            await asyncio.sleep(POLL_SECONDS)
            status = json.loads((await execute(run_alpha44.STATUS))["stdout"])
            if status["returncode"] == 0:
                break
            if status["returncode"] is not None:
                raise ColabFailure(
                    "colab_execution_failed", f"worker exited {status['returncode']}: {status['progress']}"
                )
            if status["progress"] != previous:
                previous = status["progress"]
                print(previous, flush=True)
        size = status["bytes"]
        verify_result_size(size)
        print(f"Reading {size} bytes from the detached CUDA worker", flush=True)
        for offset in range(0, size, PAGE_BYTES):
            page = await execute(
                "from base64 import b64encode\n"
                "with (study_root / 'result.zip').open('rb') as f:\n"
                f"    _ = f.seek({offset})\n"
                f"    print(b64encode(f.read({PAGE_BYTES})).decode('ascii'))"
            )
            chunk = base64.b64decode(page["stdout"].strip(), validate=True)
            if len(chunk) != min(PAGE_BYTES, size - offset):
                raise ColabFailure("colab_receipt_invalid", "readback page length")
            raw.extend(chunk)
        if hashlib.sha256(raw).hexdigest() != status["sha256"]:
            raise ColabFailure("colab_receipt_invalid", "result ZIP SHA-256")
        return {
            "payload_sha256": payload.sha256,
            "result_sha256": status["sha256"],
            "result_bytes": size,
            "chunk_bytes": CHUNK_BYTES,
            "worker_pid": pid,
        }

    receipt = await acquire(workload)
    return run_alpha44.accept_readback(
        raw, {"binding": binding, "payload_sha256": payload.sha256}, receipt, output, study=ALPHA55
    )


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    commands = {
        "fetch-facts": (("directory",), fetch_facts),
        "prepare": (("pack", "facts", "output"), prepare),
        "gpu": (("inputs", "output"), lambda *args: asyncio.run(launch(*args))),
    }
    sub = parser.add_subparsers(dest="command", required=True)
    for name, (fields, _) in commands.items():
        command = sub.add_parser(name)
        for field in fields:
            command.add_argument(field, type=lambda path: Path(path).resolve())
    args = parser.parse_args()
    fields, execute = commands[args.command]
    try:
        result = execute(*(getattr(args, field) for field in fields))
    except (ColabFailure, ValueError, OSError) as exc:
        parser.exit(1, f"{EXPERIMENT}: {exc}\n")
    if result is not None:
        print(json.dumps(result, indent=2, allow_nan=False))


if __name__ == "__main__":
    main()
