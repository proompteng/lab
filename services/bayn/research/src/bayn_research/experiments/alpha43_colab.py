"""Launch the registered ALPHA-43 workload in one detached Colab GPU worker."""

from __future__ import annotations

import argparse
import asyncio
import json
import time
from pathlib import Path

from bayn_research.data.alpha28 import file_sha
from bayn_research.experiments.alpha39_colab import (
    CHUNK_BYTES,
    SPEC_ORDER,
    _matches_accelerator,
    bridge,
    read_remote,
    write_remote,
)
from bayn_research.experiments.alpha43_protocol import encoder_precision
from bayn_research.playground.colab_runner import ColabFailure

INPUTS = ("worker.zip", "study.zip", "alpha43.npz")
ARTIFACTS = ("encoding.json", "checkpoint.npz", "gpu.json", "canonical.json")
POLL_SECONDS = 60
CAPACITY_RETRY_SECONDS = 150


async def launch(work: Path) -> dict:
    registration = json.loads((work / "launch.json").read_bytes())
    for name in INPUTS:
        if file_sha(work / name) != registration["inputs"][name]:
            raise ValueError(f"staged {name} differs from preregistration")
    output = work / "cuda"
    output.mkdir(mode=0o700)

    async def workload(raw, spec):
        calls = 0

        async def execute(code):
            nonlocal calls
            answer = await raw(code)
            calls += 1
            if calls % 6 == 0:
                await asyncio.sleep(5)
            return answer

        def parsed(out):
            return json.loads(out["stdout"].strip())

        device = parsed(
            await execute("""
import base64, hashlib, json, os, subprocess, sys
from pathlib import Path
import torch
print(json.dumps({
    'name': torch.cuda.get_device_name() if torch.cuda.is_available() else None,
    'vram_bytes': torch.cuda.get_device_properties(0).total_memory if torch.cuda.is_available() else None,
    'native_bf16': torch.cuda.is_available() and torch.cuda.is_bf16_supported(including_emulation=False),
    'torch': str(torch.__version__), 'cuda': torch.version.cuda,
}))
""")
        )
        print(f"Colab assigned {spec['accelerator']}/{spec['shape']}: {device}", flush=True)
        precision = encoder_precision(spec["accelerator"], device["native_bf16"])
        if precision is None or not _matches_accelerator(spec["accelerator"], device["name"], device["vram_bytes"]):
            # Reuse the shared transport's narrow hardware-rejection path.
            raise ColabFailure("alpha39_native_bf16_unavailable")
        print(f"Admitted {precision} CUDA filing encoders", flush=True)
        await execute("root = Path('/tmp/work'); root.mkdir(mode=0o700); os.chdir(root)")
        for name in INPUTS:
            print(f"Uploading {name} ({(work / name).stat().st_size} bytes)", flush=True)
            await write_remote(execute, work / name, name)

        args = [
            registration["commit"],
            registration["inputs"]["study.zip"],
            registration["inputs"]["alpha43.npz"],
            registration["pack_sha256"],
            precision,
        ]
        reply = parsed(
            await execute(f"""
import zipfile
with zipfile.ZipFile('worker.zip') as z:
    z.extractall(root)
env = dict(os.environ, PYTHONPATH=str(root / 'src') + ':' + str(root / 'deps'),
           CUBLAS_WORKSPACE_CONFIG=':4096:8', TOKENIZERS_PARALLELISM='false',
           OPENBLAS_NUM_THREADS='1', OMP_NUM_THREADS='2')
launch = '''
import subprocess, sys
subprocess.run([sys.executable, '-m', 'pip', 'install', '-q', '--target', '/tmp/work/deps', '--no-deps',
                'transformers==4.57.3', 'tokenizers==0.22.1', 'huggingface-hub==0.36.0',
                'psycopg[binary]==3.2.10', 'psycopg-binary==3.2.10'], check=True)
subprocess.run([sys.executable, '-u', '-m', 'bayn_research.experiments.alpha43_gpu', *sys.argv[1:]], check=True)
'''
with open('worker.log', 'wb') as log:
    job = subprocess.Popen([sys.executable, '-u', '-c', launch, *{args!r}], stdout=log,
                           stderr=subprocess.STDOUT, env=env, start_new_session=True)
print(json.dumps({{'pid': job.pid}}))
""")
        )
        pid = reply["pid"]
        print(f"Detached CUDA worker pid={pid}", flush=True)
        while True:
            await asyncio.sleep(POLL_SECONDS)
            status = parsed(
                await execute(f"""
assert job.pid == {pid!r}
with open('worker.log', 'rb') as f:
    f.seek(max(0, os.fstat(f.fileno()).st_size - 2000))
    tail = f.read().decode(errors='replace')
print(json.dumps({{'status': job.poll(), 'log_tail': tail}}))
""")
            )
            print(status["log_tail"].splitlines()[-1:] or ["worker still starting"], flush=True)
            if status["status"] is not None:
                if status["status"] != 0:
                    raise ColabFailure("alpha43_worker_failed", status["log_tail"])
                break

        index = parsed(
            await execute(f"""
print(json.dumps({{n: [Path(n).stat().st_size, hashlib.sha256(Path(n).read_bytes()).hexdigest()]
                   for n in {ARTIFACTS!r}}}))
""")
        )
        if set(index) != set(ARTIFACTS):
            raise ColabFailure("alpha43_bad_artifact_manifest")
        files = {name: await read_remote(execute, output, name, index[name]) for name in ARTIFACTS}
        return {
            "commit": registration["commit"],
            "pack_sha256": registration["pack_sha256"],
            "inputs": registration["inputs"],
            "device": device,
            "encoder_precision": precision,
            "chunk_bytes": CHUNK_BYTES,
            "worker_pid": pid,
            "worker_start_new_session": True,
            "poll_seconds": POLL_SECONDS,
            "execution_calls": calls,
            "artifacts": files,
        }

    attempts = []
    exhausted_cycles = 0
    while True:
        try:
            result = await bridge(workload, spec_order=SPEC_ORDER, session_id="alpha43")
            break
        except ColabFailure as exc:
            if exc.code == "colab_runtime_limit_reached":
                print(f"Colab slots occupied; checking again after {CAPACITY_RETRY_SECONDS}s", flush=True)
                await asyncio.sleep(CAPACITY_RETRY_SECONDS)
                continue
            if exc.code != "alpha39_no_gpu_allocated":
                raise
            exhausted_cycles += 1
            if exhausted_cycles == 3:
                raise
            attempts.append(str(exc))
            print(f"No usable GPU in the registered order; retrying after {CAPACITY_RETRY_SECONDS}s", flush=True)
            await asyncio.sleep(CAPACITY_RETRY_SECONDS)
    result["previous_allocation_cycles"] = attempts
    result["received_at_epoch"] = int(time.time())
    with (output / "transport.json").open("x") as stream:
        json.dump(result, stream, allow_nan=False, indent=2)
        stream.write("\n")
    return result


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("work", type=Path)
    print(json.dumps(asyncio.run(launch(parser.parse_args().work)), indent=2))
