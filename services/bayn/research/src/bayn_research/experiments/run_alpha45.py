"""Prepare and execute the preregistered ALPHA-45 study on one detached Colab CUDA worker."""

from __future__ import annotations

import argparse
import asyncio
import io
import json
import time
import zipfile
from pathlib import Path

from bayn_research.data.alpha45 import fetch_accounting, prepare, read_panel
from bayn_research.experiments.alpha39_colab import UNKNOWN_OUTCOME, bridge, read_remote, write_remote
from bayn_research.experiments.alpha42_eval import write_json
from bayn_research.experiments.alpha42_formal import _matches_accelerator
from bayn_research.experiments.alpha45_protocol import LABELS, registration
from bayn_research.experiments.layout import EXPERIMENTS_DIR, source_commit
from bayn_research.experiments.run_alpha42 import PACKAGE, SOURCE_ROOT, SOURCES
from bayn_research.models.alpha42_features import BOOTSTRAP_DRAWS, SEEDS
from bayn_research.playground.colab_runner import (
    AUTO_ACCELERATORS,
    AUTO_SHAPES,
    CHUNK_BYTES,
    ColabFailure,
    _accelerator_rank,
    _shape_rank,
)
from bayn_research.playground.dev_pack import sha256_file

REGISTRATION = EXPERIMENTS_DIR / "studies" / "alpha45" / "preregistration.json"
WORKER_SOURCES = (
    *SOURCES,
    "data/alpha45.py",
    "experiments/alpha45_gpu.py",
    "experiments/alpha45_protocol.py",
    "models/alpha45_cuda.py",
)
FILES = ("canonical.json", "gpu.json", "checkpoint.npz", "returns.npz", "progress.log")
POLL_SECONDS = 60
CAPACITY_WAIT_SECONDS = 150


def worker_source() -> bytes:
    raw = io.BytesIO()
    with zipfile.ZipFile(raw, mode="w") as archive:
        for name in WORKER_SOURCES:
            path = (SOURCE_ROOT / "bayn_research" / name).as_posix()
            archive.writestr(zipfile.ZipInfo(path), (PACKAGE / name).read_bytes(), compress_type=zipfile.ZIP_DEFLATED)
    return raw.getvalue()


def stage(inputs: Path, registry: Path, output: Path) -> dict:
    if json.loads(REGISTRATION.read_bytes()) != json.loads(json.dumps(registration())):
        raise ValueError("ALPHA-45 preregistration must match the executable experiment")
    commit = source_commit(
        [
            Path(__file__),
            PACKAGE / "experiments/alpha39_colab.py",
            *(PACKAGE / name for name in WORKER_SOURCES),
        ],
        registration_path=REGISTRATION,
    )
    data = json.loads((inputs / "inputs.json").read_bytes())
    panel = inputs / "panel.npz"
    read_panel(panel, data["panel_sha256"])
    if CHUNK_BYTES != 180 * 1024 or panel.stat().st_size > 12 * 1024**2:
        raise ValueError("ALPHA-45 requires bounded, 180 KiB equity-only transfers")
    worker = output / "worker.zip"
    worker.write_bytes(worker_source())
    return data | {
        "source_commit": commit,
        "source_bundle_sha256": sha256_file(worker),
        "preregistration_sha256": sha256_file(REGISTRATION),
        "formal_registry_sha256": sha256_file(registry / "registry.json"),
        "formal_birth_sha256": sha256_file(registry / "born-at.txt"),
    }


def launch_cell(binding: dict) -> str:
    worker = f"""
import importlib.util, subprocess, sys, zipfile
from pathlib import Path
root = Path('/tmp/work')
sys.path.insert(0, str(root / {SOURCE_ROOT.as_posix()!r}))
if importlib.util.find_spec('psycopg') is None:
    deps = root / 'deps'
    subprocess.run([sys.executable, '-m', 'pip', '-q', 'install', '--target', str(deps),
                    'psycopg[binary]==3.2.12'], check=True)
    sys.path.insert(0, str(deps))
from bayn_research.experiments.alpha45_gpu import run
run(root, {binding!r})
with zipfile.ZipFile(root / 'result.zip', 'w', compression=zipfile.ZIP_DEFLATED) as bundle:
    for name in {FILES!r}:
        bundle.write(root / name, name)
"""
    return f"""
import zipfile
with zipfile.ZipFile('worker.zip') as bundle:
    bundle.extractall()
env = dict(os.environ, CUBLAS_WORKSPACE_CONFIG=':4096:8', OPENBLAS_NUM_THREADS='1', OMP_NUM_THREADS='2')
with open('progress.log', 'wb') as log:
    job = subprocess.Popen([sys.executable, '-I', '-u', '-c', {worker!r}], env=env,
                           stdout=log, stderr=subprocess.STDOUT, start_new_session=True)
print(json.dumps(dict(pid=job.pid)))
"""


STATUS = """
code = job.poll()
with open('progress.log', 'rb') as stream:
    stream.seek(max(0, stream.seek(0, 2) - 2000))
    tail = stream.read().decode(errors='replace')
print(json.dumps(dict(status=code, tail=tail)))
"""


def gpu_order() -> tuple[tuple[str, str], ...]:
    return tuple(
        sorted(
            ((accelerator, shape) for accelerator in AUTO_ACCELERATORS for shape in AUTO_SHAPES),
            key=lambda pair: (_accelerator_rank(pair[0]), _shape_rank(pair[1])),
        )
    )


async def allocate(workload, *, sleep=asyncio.sleep):
    rejected = 0
    while True:
        try:
            transport = await bridge(
                workload, spec_order=gpu_order(), session_id="alpha45", capacity_retry_seconds=CAPACITY_WAIT_SECONDS
            )
            return transport | {"previous_allocation_cycles": rejected}
        except ColabFailure as error:
            if error.code not in {"alpha39_no_gpu_allocated", "colab_runtime_limit_reached"}:
                raise
            rejected += 1
            print(f"{error.code}; retrying the eligible ladder in {CAPACITY_WAIT_SECONDS}s", flush=True)
            await sleep(CAPACITY_WAIT_SECONDS)


async def run_colab(inputs: Path, registry: Path, output: Path):
    output.mkdir(mode=0o700)
    binding = stage(inputs, registry, output)
    write_json(output / "binding.json", binding)

    async def workload(raw, spec):
        due = 0.0

        async def execute(code):
            # Honor the bridge's six execute_code calls/minute without queueing large cells.
            nonlocal due
            await asyncio.sleep(max(0, due - time.monotonic()))
            due = time.monotonic() + 10.25
            return await raw(code)

        async def ask(code):
            return json.loads((await execute(code))["stdout"])

        device = await ask("""
import base64, hashlib, json, os, subprocess, sys
from pathlib import Path
import torch
print(json.dumps(dict(name=torch.cuda.get_device_name() if torch.cuda.is_available() else None,
                      cuda=torch.version.cuda, torch=str(torch.__version__), hip=torch.version.hip)))
""")
        print(f"Colab assigned {spec}: {device}", flush=True)
        if not device["cuda"] or device["hip"] or not _matches_accelerator(spec["accelerator"], device["name"] or ""):
            # Shared transport proceeds to the next spec for a rejected CUDA capability.
            raise ColabFailure("alpha39_native_bf16_unavailable", "assigned GPU is not the requested NVIDIA tier")
        await execute("root = Path('/tmp/work'); root.mkdir(mode=0o700, exist_ok=True); os.chdir(root)")
        for path in (output / "worker.zip", inputs / "panel.npz"):
            print(f"Transferring {path.name} ({path.stat().st_size} bytes)", flush=True)
            await write_remote(execute, path, path.name)
        pid = (await ask(launch_cell(binding)))["pid"]
        if type(pid) is not int or pid <= 0:
            raise ColabFailure("colab_receipt_invalid", "detached CUDA worker PID")
        print(f"Detached CUDA worker PID {pid}; observing every {POLL_SECONDS}s", flush=True)
        tail = None
        while True:
            await asyncio.sleep(POLL_SECONDS)
            try:
                status = await ask(STATUS)
            except ColabFailure as error:
                if error.code not in UNKNOWN_OUTCOME | {"RATE_LIMITED", "RESOURCE_EXHAUSTED"}:
                    raise
                print(f"Observation failed ({error.code}); continuing to observe detached PID {pid}", flush=True)
                continue
            if status["tail"] and status["tail"] != tail:
                tail = status["tail"]
                print(tail.strip(), flush=True)
            if status["status"] is not None:
                if status["status"] != 0:
                    raise ColabFailure("colab_execution_failed", f"worker exit {status['status']}: {tail}")
                break
        receipt = await ask(
            "with open('result.zip', 'rb') as f:\n"
            "    print(json.dumps([os.fstat(f.fileno()).st_size, hashlib.file_digest(f, 'sha256').hexdigest()]))"
        )
        result = await read_remote(execute, output, "result.zip", receipt)
        return {
            "pid": pid,
            "device": device,
            "chunk_bytes": CHUNK_BYTES,
            "poll_seconds": POLL_SECONDS,
            "result": result,
        }

    transport = await allocate(workload)
    with zipfile.ZipFile(output / "result.zip") as bundle:
        if sorted(bundle.namelist()) != sorted(FILES):
            raise ValueError("unexpected ALPHA-45 result members")
        bundle.extractall(output)
    gpu = json.loads((output / "gpu.json").read_bytes())
    if (
        gpu["binding"] != binding
        or gpu["arms"] != list(LABELS)
        or gpu["members"] != [*SEEDS, "ensemble"]
        or gpu["cuda"] != transport["device"]["cuda"]
        or gpu["device"] != transport["device"]["name"]
        or len(gpu["folds"]) != 20
        or gpu["bootstrap"]["draws"] != BOOTSTRAP_DRAWS
        or any(gpu[k] != 0 for k in ("sealed_looks", "crypto_observations", "macro_inputs", "risk_feature_inputs"))
    ):
        raise ValueError("Colab readback does not bind the preregistered study")
    transport["files"] = {name: sha256_file(output / name) for name in FILES}
    write_json(output / "transport.json", transport)
    print(f"Verified complete CUDA results from {gpu['device']} and empty runtime inventory", flush=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="command", required=True)
    fetch = commands.add_parser("fetch-accounting")
    fetch.add_argument("directory", type=Path)
    prep = commands.add_parser("prepare")
    launch = commands.add_parser("colab")
    for sub, names in ((prep, ("pack", "accounting", "output")), (launch, ("inputs", "registry", "output"))):
        for name in names:
            sub.add_argument(name, type=Path)
    args = parser.parse_args()
    if args.command == "fetch-accounting":
        fetch_accounting(args.directory)
    elif args.command == "prepare":
        print(json.dumps(prepare(args.pack, args.accounting, args.output), indent=2))
    else:
        asyncio.run(run_colab(args.inputs, args.registry, args.output))


if __name__ == "__main__":
    main()
