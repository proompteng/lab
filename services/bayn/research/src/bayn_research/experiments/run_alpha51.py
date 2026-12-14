"""Admit the registered ALPHA-51 data and launch one detached Colab CUDA worker."""

from __future__ import annotations

import argparse
import asyncio
import json
from itertools import product
from pathlib import Path
from tempfile import TemporaryDirectory

import numpy as np
from mcp.shared.exceptions import McpError

from bayn_research.data import alpha39, alpha44
from bayn_research.data.alpha34_equities import STOCKS
from bayn_research.experiments import run_alpha44
from bayn_research.experiments.alpha39_colab import _matches_accelerator, bridge, read_remote, write_remote
from bayn_research.experiments.alpha42_eval import write_json
from bayn_research.experiments.alpha51_protocol import (
    COURTESY_SECONDS,
    DAILY_SHA256,
    EXPERIMENT,
    LABELS,
    POLL_SECONDS,
    PRIMARY,
    SEC_SHA256,
    registration,
)
from bayn_research.experiments.layout import EXPERIMENTS_DIR
from bayn_research.experiments.run_alpha49 import ALPHA49
from bayn_research.models.alpha42_features import WARMUP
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
    sorted(product(AUTO_ACCELERATORS, AUTO_SHAPES), key=lambda pair: (_accelerator_rank(pair[0]), _shape_rank(pair[1])))
)
ALPHA51 = run_alpha44.Study(
    experiment=EXPERIMENT,
    primary=PRIMARY,
    labels=LABELS,
    warmup=WARMUP,
    protocol=registration,
    registration_path=EXPERIMENTS_DIR / "studies" / "alpha51" / "preregistration.json",
    runner_path=Path(__file__),
    sources=tuple(
        sorted(
            (
                *ALPHA49.sources,
                "data/alpha28.py",
                "data/alpha39.py",
                "data/alpha43.py",
                "data/xbrl_payout.py",
                "experiments/alpha39_gpu.py",
                "experiments/alpha39_protocol.py",
                "experiments/alpha43_gpu.py",
                "experiments/alpha43_protocol.py",
                "experiments/alpha51_protocol.py",
                "experiments/alpha51_worker.py",
                "kernels/alpha39_ops.py",
                "models/alpha39_sec_gat.py",
                "models/alpha43_ensemble.py",
                "models/alpha51_book.py",
            )
        )
    ),
    worker_module="bayn_research.experiments.alpha51_worker",
    outputs=ALPHA49.outputs,
)


def check_sec(panel, path):
    filings = alpha39.read_pack(path, SEC_SHA256)
    if (
        tuple(filings.symbols) != STOCKS
        or not np.array_equal(filings.dates, panel.dates)
        or not np.array_equal(filings.bars, panel.stocks, equal_nan=True)
        or not np.array_equal(filings.baseline, panel.baseline)
    ):
        raise ValueError("registered SEC corpus and market panels disagree")


def prepare(pack, facts, sec, output):
    admitted = open_pack(pack, pack.name)
    if admitted.manifest["files"]["daily.npz"] != DAILY_SHA256:
        raise ValueError("expected the pinned ALPHA-51 development daily archive")
    binding = run_alpha44.prepare_inputs(pack, facts, output, study=ALPHA51)
    check_sec(alpha44.load_panel(output / "panel.npz", binding["panel_sha256"], warmup=WARMUP), sec)
    binding["sec_sha256"] = SEC_SHA256
    write_json(output / "inputs.json", binding)
    return binding


async def acquire(workload, *, sleep=asyncio.sleep):
    while True:
        try:
            try:
                return await bridge(
                    workload, spec_order=SPEC_ORDER, session_id="alpha51", capacity_retry_seconds=COURTESY_SECONDS
                )
            except* McpError as failure:
                # The bridge wraps tool-call errors. A raw MCP disconnect here is from initialize,
                # before this attempt could create a runtime or start the worker.
                if failure.subgroup(lambda e: isinstance(e, McpError) and e.error.message != "Connection closed"):
                    raise
                reason = "Colab bridge closed during initialization"
        except ColabFailure as exc:
            if exc.code not in {"alpha39_no_gpu_allocated", "colab_runtime_limit_reached"}:
                raise
            reason = str(exc)
        print(f"{reason}; retrying the GPU ladder after {COURTESY_SECONDS}s", flush=True)
        await sleep(COURTESY_SECONDS)


async def launch(inputs: Path, sec: Path, output: Path):
    if output.exists():
        raise ValueError("ALPHA-51 output already exists")
    payload, binding, members = run_alpha44.bundle(inputs, study=ALPHA51)
    if binding["daily_sha256"] != DAILY_SHA256 or binding["sec_sha256"] != SEC_SHA256:
        raise ValueError("staged inputs differ from the registered development data")
    check_sec(alpha44.load_panel(inputs / "panel.npz", binding["panel_sha256"], warmup=WARMUP), sec)
    output.parent.mkdir(parents=True, exist_ok=True)
    with TemporaryDirectory(dir=output.parent) as directory:
        staged = Path(directory)
        corpus = staged / "study.zip"
        corpus.write_bytes(sec.read_bytes())
        alpha39.read_pack(corpus, SEC_SHA256)

        async def workload(raw, spec):
            calls = 0

            async def execute(code):
                nonlocal calls
                result = await raw(code)
                calls += 1
                if calls % CHUNK_PAUSE_EVERY == 0:
                    await asyncio.sleep(CHUNK_PAUSE_SECONDS)
                return result

            device = json.loads(
                (
                    await execute("""
import base64, hashlib, json, os
from pathlib import Path
import torch
cuda = torch.cuda.is_available() and bool(torch.version.cuda) and not torch.version.hip
print(json.dumps({
    'name': torch.cuda.get_device_name(0) if cuda else None,
    'vram_bytes': torch.cuda.get_device_properties(0).total_memory if cuda else None,
    'native_bf16': torch.cuda.is_bf16_supported(including_emulation=False) if cuda else False,
    'cuda': torch.version.cuda if cuda else None,
}))
""")
                )["stdout"]
            )
            if not device["cuda"] or not _matches_accelerator(
                spec["accelerator"], device["name"], device["vram_bytes"]
            ):
                # The scoped bridge cleans the rejected allocation and tries the next eligible tier.
                raise ColabFailure("alpha39_native_bf16_unavailable")
            print(f"Admitted {spec['accelerator']}/{spec['shape']}: {device['name']}", flush=True)
            await execute("""
root = Path('/tmp/work')
root.mkdir(mode=0o700)
os.chdir(root)
os.environ.update(TOKENIZERS_PARALLELISM='false', OPENBLAS_NUM_THREADS='2', OMP_NUM_THREADS='2')
""")
            print(f"Transferring {payload.chunk_count} equity/source chunks and the verified SEC corpus", flush=True)
            for chunk in payload.chunks():
                await execute(chunk)
            await write_remote(execute, corpus, corpus.name)
            command = run_alpha44.launcher(payload, binding, members, ALPHA51)
            pid = json.loads((await execute(command))["stdout"])["pid"]
            if type(pid) is not int or pid <= 0:
                raise ColabFailure("colab_receipt_invalid", "detached ALPHA-51 worker PID")
            print(f"Detached CUDA worker PID {pid}; polling every {POLL_SECONDS}s", flush=True)
            last = None
            while True:
                await asyncio.sleep(POLL_SECONDS)
                status = json.loads((await execute(run_alpha44.STATUS))["stdout"])
                if status["returncode"] == 0:
                    break
                if status["returncode"] is not None:
                    raise ColabFailure("colab_execution_failed", f"ALPHA-51 worker: {status['progress']}")
                if status["progress"] != last:
                    print(status["progress"], flush=True)
                    last = status["progress"]
            print("CUDA worker finished; reading back the checksummed result", flush=True)
            await read_remote(execute, staged, "result.zip", [status["bytes"], status["sha256"]])
            return {
                "device": device,
                "payload_sha256": payload.sha256,
                "sec_sha256": SEC_SHA256,
                "result_sha256": status["sha256"],
                "chunk_bytes": CHUNK_BYTES,
                "worker_pid": pid,
                "worker_start_new_session": True,
                "poll_seconds": POLL_SECONDS,
            }

        receipt = await acquire(workload)
        return run_alpha44.accept_readback(
            (staged / "result.zip").read_bytes(),
            {"binding": binding, "payload_sha256": payload.sha256},
            receipt,
            output,
            study=ALPHA51,
        )


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    sub = parser.add_subparsers(dest="command", required=True)
    commands = {
        "fetch-facts": (("directory",), alpha44.fetch_facts),
        "prepare": (("pack", "facts", "sec", "output"), prepare),
        "gpu": (("inputs", "sec", "output"), lambda *args: asyncio.run(launch(*args))),
    }
    for name, (fields, _) in commands.items():
        child = sub.add_parser(name)
        for field in fields:
            child.add_argument(field, type=lambda value: Path(value).resolve())
    args = parser.parse_args()
    fields, run = commands[args.command]
    try:
        result = run(*(getattr(args, field) for field in fields))
    except (ColabFailure, OSError, TimeoutError, ValueError) as exc:
        parser.exit(1, f"{EXPERIMENT}: {exc}\n")
    if result is not None:
        print(json.dumps(result, indent=2, allow_nan=False))


if __name__ == "__main__":
    main()
