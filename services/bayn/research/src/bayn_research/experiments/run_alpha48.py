"""Bind and run ALPHA-48 on a scoped, 60-minute detached Colab CUDA lease."""

import argparse
import asyncio
import hashlib
import json
import time
import zipfile
from pathlib import Path

from bayn_research.data.alpha39 import COUNT, json_bytes
from bayn_research.data.alpha44 import fetch_facts
from bayn_research.data.alpha48 import SUPPLEMENT, load_inputs, stage_market
from bayn_research.experiments.alpha39_colab import (
    UNKNOWN_OUTCOME,
    _matches_accelerator,
    bridge,
    read_remote,
    write_remote,
)
from bayn_research.experiments.alpha42_eval import write_json
from bayn_research.experiments.alpha42_formal import register
from bayn_research.experiments.alpha48_protocol import COHORT, LABELS, MEMBERS, PHASES, registration
from bayn_research.experiments.layout import EXPERIMENTS_DIR, archived_revision, committed_study_bytes
from bayn_research.experiments.run_alpha39 import REPO, _git, _write_worker_archive
from bayn_research.models.alpha42_features import BOOTSTRAP_DRAWS, SEEDS
from bayn_research.playground.colab_runner import (
    AUTO_ACCELERATORS,
    AUTO_SHAPES,
    CHUNK_BYTES,
    ColabFailure,
    _accelerator_rank,
    _shape_rank,
)
from bayn_research.playground.dev_pack import ROOT, sha256_file

REGISTRATION = EXPERIMENTS_DIR / "studies" / "alpha48" / "preregistration.json"
PACKETS = ("worker.zip", "study.zip", SUPPLEMENT)
FILES = ("gpu.json", "canonical.json", "checkpoint.npz", "returns.npz", "progress.log")
SOURCE = "src/lab/services/bayn/research/src"
POLL_SECONDS = 60
WAIT_SECONDS = 150


def stage(pack: Path, facts: Path, work: Path):
    commit = _git("rev-parse", "HEAD").decode().strip()
    rel_src = (ROOT / "src").relative_to(REPO)
    if (
        json.loads(REGISTRATION.read_bytes()) != json.loads(json.dumps(registration()))
        or committed_study_bytes(archived_revision(), REGISTRATION) != REGISTRATION.read_bytes()
        or _git("status", "--porcelain", "--", str(rel_src))
    ):
        raise ValueError("commit the ALPHA-48 preregistration and worker before scoring")
    manifest = stage_market(pack, facts, work)
    facts_digest = hashlib.sha256(json_bytes(manifest.pop("facts_sha256"))).hexdigest()
    _write_worker_archive(commit, work / "worker.zip")
    binding = manifest | {
        "source_commit": commit,
        "worker_sha256": sha256_file(work / "worker.zip"),
        "preregistration_sha256": sha256_file(REGISTRATION),
        "original_vintages_digest": facts_digest,
        "registry_sha256": sha256_file(work / "registry" / "registry.json"),
        "birth_sha256": sha256_file(work / "registry" / "born-at.txt"),
    }
    load_inputs(work, binding)
    write_json(work / "binding.json", binding)


def gpu_order():
    return tuple(
        sorted(
            ((accel, shape) for accel in AUTO_ACCELERATORS for shape in AUTO_SHAPES),
            key=lambda item: (_accelerator_rank(item[0]), _shape_rank(item[1])),
        )
    )


async def allocate(workload, *, sleep=asyncio.sleep):
    while True:
        try:
            return await bridge(
                workload, spec_order=gpu_order(), session_id="alpha48", capacity_retry_seconds=WAIT_SECONDS
            )
        except ColabFailure as error:
            if error.code not in {"alpha39_no_gpu_allocated", "colab_runtime_limit_reached", "colab_runtimes_active"}:
                raise
            print(f"{error.code}; checking the scoped runtime inventory again in {WAIT_SECONDS}s", flush=True)
            await sleep(WAIT_SECONDS)


def launch_cell(binding, precision):
    child = f"""
import hashlib, importlib.util, subprocess, sys, zipfile
from pathlib import Path
root = Path('/tmp/work')
worker = root / 'worker.zip'
with worker.open('rb') as stream:
    assert hashlib.file_digest(stream, 'sha256').hexdigest() == {binding["worker_sha256"]!r}
with zipfile.ZipFile(worker) as bundle:
    bundle.extractall(root)
deps = root / 'deps'
subprocess.run([sys.executable, '-m', 'pip', 'install', '-q', '--no-deps', '--target', str(deps),
                'transformers==4.57.3', 'tokenizers==0.22.1', 'huggingface-hub==0.36.0',
                'psycopg==3.2.10', 'psycopg-binary==3.2.10'], check=True)
sys.path[:0] = [str(root / {SOURCE!r}), str(deps)]
from bayn_research.experiments.alpha48_gpu import run
run(root, {binding!r}, {precision!r})
with zipfile.ZipFile(root / 'result.zip', 'w', compression=zipfile.ZIP_DEFLATED) as bundle:
    for name in {FILES!r}:
        bundle.write(root / name, name)
"""
    return f"""
env = dict(os.environ, CUBLAS_WORKSPACE_CONFIG=':4096:8', OPENBLAS_NUM_THREADS='1',
           OMP_NUM_THREADS='2', TOKENIZERS_PARALLELISM='false')
with open('/tmp/work/progress.log', 'wb') as log:
    job = subprocess.Popen([sys.executable, '-I', '-u', '-c', {child!r}], env=env,
                           stdout=log, stderr=subprocess.STDOUT, start_new_session=True)
print(json.dumps(dict(pid=job.pid)))
"""


STATUS = """
with open('/tmp/work/progress.log', 'rb') as log:
    size = log.seek(0, 2)
    log.seek(max(0, size - 2000))
    tail = log.read().decode(errors='replace')
print(json.dumps(dict(pid=job.pid, status=job.poll(), tail=tail)))
"""


async def launch(work: Path):
    binding = json.loads((work / "binding.json").read_bytes())
    for name, key in zip(PACKETS, ("worker_sha256", "sec_pack_sha256", "supplement_sha256"), strict=True):
        if sha256_file(work / name) != binding[key]:
            raise ValueError(f"changed staged input: {name}")
    if CHUNK_BYTES != 180 * 1024:
        raise ValueError("ALPHA-48 requires the 180 KiB upload chunk ceiling")
    output = work / "cuda"
    output.mkdir(mode=0o700)

    async def workload(raw, spec):
        due = 0.0

        async def execute(code):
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
present = torch.cuda.is_available()
print(json.dumps(dict(name=torch.cuda.get_device_name() if present else None,
                      cuda=torch.version.cuda, torch=str(torch.__version__), hip=torch.version.hip,
                      vram_bytes=torch.cuda.get_device_properties(0).total_memory if present else None,
                      bf16=present and torch.cuda.is_bf16_supported(including_emulation=False))))
""")
        if (
            not device["cuda"]
            or device["hip"]
            or not _matches_accelerator(spec["accelerator"], device["name"], device["vram_bytes"])
        ):
            # Shared bridge falls through to the next eligible tier only for a definite capability rejection.
            raise ColabFailure("alpha39_native_bf16_unavailable", "requested NVIDIA GPU tier was not assigned")
        precision = "bfloat16" if device["bf16"] else "float32"
        print(f"Colab assigned {spec['accelerator']}/{spec['shape']}: {device['name']} ({precision})", flush=True)
        await execute("root = Path('/tmp/work'); root.mkdir(mode=0o700, exist_ok=True); os.chdir(root)")
        for name in PACKETS:
            path = work / name
            print(f"Sending verified {name} ({path.stat().st_size} bytes)", flush=True)
            await write_remote(execute, path, name)
        pid = (await ask(launch_cell(binding, precision)))["pid"]
        if type(pid) is not int or pid <= 0:
            raise ColabFailure("colab_receipt_invalid", "invalid detached worker PID")
        print(f"Detached worker PID {pid}; observing it every {POLL_SECONDS}s", flush=True)
        previous = None
        while True:
            await asyncio.sleep(POLL_SECONDS)
            try:
                status = await ask(STATUS)
            except ColabFailure as error:
                if error.code not in UNKNOWN_OUTCOME | {"colab_upstream_error", "RATE_LIMITED", "RESOURCE_EXHAUSTED"}:
                    raise
                print(f"Observation {error.code}; re-polling the same PID {pid}", flush=True)
                continue
            if status["pid"] != pid:
                raise ColabFailure("colab_receipt_invalid", "detached worker identity changed")
            tail = status["tail"]
            if tail and tail != previous:
                print(tail.strip(), flush=True)
                previous = tail
            if status["status"] is not None:
                if status["status"] != 0:
                    raise ColabFailure("colab_execution_failed", f"worker exit {status['status']}: {tail}")
                break
        manifest = await ask(
            "with open('result.zip', 'rb') as f:\n"
            "    print(json.dumps([os.fstat(f.fileno()).st_size, hashlib.file_digest(f, 'sha256').hexdigest()]))"
        )
        readback = await read_remote(execute, output, "result.zip", manifest)
        return {
            "device": device,
            "precision": precision,
            "detached_pid": pid,
            "poll_seconds": POLL_SECONDS,
            "chunk_bytes": CHUNK_BYTES,
            "result": readback,
        }

    transport = await allocate(workload)
    with zipfile.ZipFile(output / "result.zip") as bundle:
        if sorted(bundle.namelist()) != sorted(FILES):
            raise ValueError("unexpected ALPHA-48 artifact members")
        bundle.extractall(output)
    gpu = json.loads((output / "gpu.json").read_bytes())
    if (
        gpu["binding"] != binding
        or gpu["device"] != transport["device"]["name"]
        or gpu["cuda"] != transport["device"]["cuda"]
        or gpu["encoding"]["precision"] != transport["precision"]
        or gpu["encoding"]["filings"] != COUNT
        or gpu["arms"] != list(LABELS)
        or gpu["seeds"] != list(SEEDS)
        or gpu["phases"] != list(PHASES)
        or gpu["policies"] != 30
        or len(gpu["folds"]) != 20
        or gpu["bootstrap"]["draws"] != BOOTSTRAP_DRAWS
        or not gpu["risk_inputs"]
        or any(gpu[key] != 0 for key in ("sealed_looks", "crypto_observations", "macro_inputs"))
        or transport["runtimes_after_cleanup"] != []
        or not (transport["session_deleted"] and transport["runtime_deleted"])
    ):
        raise ValueError("Colab receipt is incomplete or mismatched to the preregistered workload")
    transport["files"] = {name: sha256_file(output / name) for name in FILES}
    write_json(output / "transport.json", transport)
    print("Verified detached CUDA readback, session/runtime deletion, and empty scoped inventory", flush=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    sub = parser.add_subparsers(dest="command", required=True)
    for command in ("fetch-facts", "register", "launch"):
        sub.add_parser(command).add_argument("path", type=Path)
    prep = sub.add_parser("stage")
    for arg in ("pack", "facts", "work"):
        prep.add_argument(arg, type=Path)
    args = parser.parse_args()
    if args.command == "fetch-facts":
        fetch_facts(args.path)
    elif args.command == "register":
        register(args.path, cohort_id=COHORT, member_ids=MEMBERS)
    elif args.command == "stage":
        stage(args.pack, args.facts, args.work)
    else:
        asyncio.run(launch(args.path))


if __name__ == "__main__":
    main()
