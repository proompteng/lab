"""Transfer the scoped ALPHA-32 study, with L4-first allocation and verified cleanup."""

from __future__ import annotations

import argparse
import asyncio
import base64
import hashlib
import json
import zipfile
from pathlib import Path

from bayn_research.data.alpha32_sip import digest, load_tape
from bayn_research.experiments.alpha25_colab import download
from bayn_research.playground.colab_runner import MAX_CHUNK_BYTES, ColabFailure, Execute, run_workload_on_bridge

PACKAGE = Path(__file__).resolve().parents[1]
MODULES = (
    "data/alpha32_sip.py",
    "experiments/alpha32_protocol.py",
    "experiments/alpha32_strategy.py",
    "experiments/alpha32_canonical.py",
    "experiments/alpha32_replay.py",
    "experiments/alpha32_native.py",
    "kernels/alpha32_liquidity.py",
    "kernels/alpha32_triton.py",
    "validation/cpcv.py",
    "validation/portfolio.py",
)


def bundle(work: Path) -> Path:
    payload = work / "equity.npz"
    load_tape(payload)
    path = work / "colab-input.zip"
    with zipfile.ZipFile(path, "w") as archive:
        archive.writestr(zipfile.ZipInfo("equity.npz"), payload.read_bytes())
        for name in MODULES:
            archive.writestr(
                zipfile.ZipInfo(f"bayn_research/{name}"),
                (PACKAGE / name).read_bytes(),
                compress_type=zipfile.ZIP_DEFLATED,
            )
    return path


def source_sha256() -> str:
    hash_ = hashlib.sha256()
    for name in MODULES:
        hash_.update(name.encode())
        hash_.update(bytes.fromhex(digest(PACKAGE / name)))
    return hash_.hexdigest()


def chunk_code(block: bytes, offset: int) -> str:
    # Base85 retains the 3 MiB raw chunks without crossing a decimal 4 MB code envelope.
    packed = base64.b85encode(block).decode("ascii")
    lines = "\n".join(f"        {packed[i : i + 65536]!r}" for i in range(0, len(packed), 65536))
    mode = "wb" if offset == 0 else "r+b"
    return (
        f"with open('colab-input.zip', {mode!r}) as stream:\n"
        f"    _ = stream.seek({offset})\n"
        f"    _ = stream.write(base64.b85decode(\n{lines}\n    ))\n"
    )


async def run_colab(work: Path, *, chunk_bytes: int) -> dict:
    if chunk_bytes != MAX_CHUNK_BYTES:
        raise ValueError("ALPHA-32 requires the 4 MiB gateway transport")
    if any((work / name).exists() for name in ("native.json", "checkpoint.npz", "colab.json", "result.zip")):
        raise ValueError("ALPHA-32 will not replace existing Colab outputs")
    source = bundle(work)
    sha = digest(source)
    source_sha = source_sha256()
    entered_workload = False

    async def workload(execute: Execute) -> dict:
        nonlocal entered_workload
        entered_workload = True
        calls = 0

        async def send(code: str) -> dict:
            nonlocal calls
            result = await execute(code)
            calls += 1
            return result

        # Establish the kernel with a small request before sending any market bytes.
        ready = await send("import base64, hashlib, json, os, sys, traceback, zipfile; print('ALPHA32_READY')")
        if ready["stdout"].strip() != "ALPHA32_READY":
            raise ColabFailure("alpha32_worker_not_ready")

        async def upload_request(code: str) -> dict:
            # The bridge can flatten a transient Google tool error into colab_tool_error.
            # Uploads overwrite fixed offsets and can be retried. Never retry scoring this way.
            delays = iter((5, 15))
            while True:
                try:
                    return await send(code)
                except ColabFailure as exc:
                    delay = next(delays, None)
                    if exc.code != "colab_tool_error" or delay is None:
                        raise
                    await asyncio.sleep(delay)

        print(f"ALPHA-32 transfer: {(source.stat().st_size + chunk_bytes - 1) // chunk_bytes} chunks", flush=True)
        with source.open("rb") as handle:
            offset = 0
            while block := handle.read(chunk_bytes):
                await upload_request(chunk_code(block, offset))
                offset += len(block)
        status = await send(
            "from pathlib import Path\n"
            "with open('colab-input.zip', 'rb') as stream:\n"
            f"    assert hashlib.file_digest(stream, 'sha256').hexdigest() == {sha!r}\n"
            "with zipfile.ZipFile('colab-input.zip') as archive:\n"
            "    archive.extractall('alpha32-worker')\n"
            "sys.path.insert(0, 'alpha32-worker')\n"
            "try:\n"
            "    from bayn_research.experiments.alpha32_native import run\n"
            "    run(Path('alpha32-worker/equity.npz'), Path('.'))\n"
            "except Exception:\n"
            "    traceback.print_exc(file=sys.stdout)\n"
            "else:\n"
            "    with zipfile.ZipFile('result.zip', 'w', compression=zipfile.ZIP_DEFLATED) as archive:\n"
            "        for name in ('native.json', 'checkpoint.npz'):\n"
            "            archive.write(name)\n"
            "    print('ALPHA32_COMPLETE')\n"
        )
        stdout = status["stdout"]
        if stdout.strip().splitlines()[-1:] != ["ALPHA32_COMPLETE"]:
            raise ColabFailure("alpha32_gpu_study_failed", stdout[-1600:])
        fetched = await download(send, "result.zip", work / "result.zip")
        receipts = {}
        with zipfile.ZipFile(work / "result.zip") as archive:
            if sorted(archive.namelist()) != ["checkpoint.npz", "native.json"]:
                raise ColabFailure("alpha32_invalid_artifacts")
            for name in archive.namelist():
                contents = archive.read(name)
                with (work / name).open("xb") as target:
                    target.write(contents)
                receipts[name] = hashlib.sha256(contents).hexdigest()
        return {
            "bundle_sha256": sha,
            "strategy_source_sha256": source_sha,
            "payload_sha256": digest(work / "equity.npz"),
            "result_zip_sha256": fetched,
            "outputs": receipts,
            "chunk_bytes": chunk_bytes,
            "encoding": "base85",
            "upload_chunks": (source.stat().st_size + chunk_bytes - 1) // chunk_bytes,
            "successful_execute_calls": calls,
        }

    try:
        return await run_workload_on_bridge(workload, accelerator="L4", pace_opaque_execute_errors=True)
    except ColabFailure as exc:
        # RATE_LIMITED, a timeout, an ineligible spec and a worker error are not allocation rejections.
        if entered_workload or exc.code not in {"FAILED_PRECONDITION", "RESOURCE_EXHAUSTED"}:
            raise
        print(f"Colab L4 allocation rejected ({exc.code}); attempting T4", flush=True)
        result = await run_workload_on_bridge(workload, accelerator="T4", pace_opaque_execute_errors=True)
        return {**result, "l4_allocation_rejection": exc.code}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("work", type=Path)
    args = parser.parse_args()
    receipt = asyncio.run(run_colab(args.work, chunk_bytes=MAX_CHUNK_BYTES))
    if receipt["runtimes_after_cleanup"] != []:
        raise ColabFailure("colab_cleanup_unconfirmed")
    (args.work / "colab.json").write_text(json.dumps(receipt, indent=2) + "\n")
