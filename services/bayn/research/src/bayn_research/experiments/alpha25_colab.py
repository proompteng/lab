"""Transfer the verified equity-only pack and run one scoped Colab GPU study."""

from __future__ import annotations

import argparse
import asyncio
import base64
import hashlib
import io
import json
import zipfile
from pathlib import Path

from bayn_research.experiments.alpha25_data import load_payload, load_ranges, prepare_payload
from bayn_research.playground.colab_runner import (
    CHUNK_BYTES,
    CHUNK_PAUSE_EVERY,
    DEFAULT_LEASE_MINUTES,
    MAX_CHUNK_BYTES,
    MAX_LEASE_MINUTES,
    ColabFailure,
    Execute,
    run_workload_on_bridge,
)
from bayn_research.playground.dev_pack import sha256_file

BURST_DELAY = 12
DOWNLOAD_BYTES = 24 * 1024  # One short stdout line; avoid the execution output truncation.
PACKAGE = Path(__file__).resolve().parents[1]
OUTPUTS = ("study.json", "folds.npz", "models.npz")


async def upload(execute: Execute, source: io.BufferedIOBase, name: str, digest: str, *, chunk_bytes: int) -> None:
    offset = 0
    while block := source.read(chunk_bytes):
        chunk = base64.b64encode(block).decode("ascii")
        mode = "wb" if offset == 0 else "r+b"
        await execute(
            f"with open({name!r}, {mode!r}) as f:\n"
            f"    _ = f.seek({offset})\n"
            f"    _ = f.write(base64.b64decode({chunk!r}))\n",
        )
        offset += len(block)
    await execute(f"assert hashlib.file_digest(open({name!r}, 'rb'), 'sha256').hexdigest() == {digest!r}")


async def download(execute: Execute, source: str, target: Path) -> str:
    reply = await execute(
        f"with open({source!r}, 'rb') as f:\n"
        "    print(json.dumps([os.fstat(f.fileno()).st_size, hashlib.file_digest(f, 'sha256').hexdigest()]))"
    )
    size, digest = json.loads(reply["stdout"])
    stream = target.open("xb")
    try:
        with stream:
            for offset in range(0, size, DOWNLOAD_BYTES):
                reply = await execute(
                    f"with open({source!r}, 'rb') as f:\n"
                    f"    _ = f.seek({offset})\n"
                    f"    print(base64.b64encode(f.read({DOWNLOAD_BYTES})).decode('ascii'))"
                )
                stream.write(base64.b64decode(reply["stdout"].strip(), validate=True))
        if target.stat().st_size != size or sha256_file(target) != digest:
            raise ColabFailure("alpha25_download_digest", source)
    except BaseException:
        target.unlink(missing_ok=True)
        raise
    return digest


def worker_source(ranges: Path) -> bytes:
    stream = io.BytesIO()
    # Namespace package on the worker: don't import the production or playground entrypoints.
    names = (
        "experiments/alpha25_data.py",
        "experiments/alpha25_gpu.py",
        "experiments/alpha25_replay.py",
        "kernels/intraday_loggrowth_ops.py",
        "kernels/gpu_ops.py",
        "kernels/microstructure_ops.py",
        "models/intraday_deep_loggrowth.py",
        "validation/cpcv.py",
        "validation/portfolio.py",
    )
    members = [(f"bayn_research/{name}", PACKAGE / name) for name in names]
    with zipfile.ZipFile(stream, "w") as archive:
        for name, path in [*members, ("ranges.npz", ranges)]:
            # Fixed ZIP metadata keeps build timestamps out of the payload.
            archive.writestr(zipfile.ZipInfo(name), path.read_bytes(), compress_type=zipfile.ZIP_DEFLATED)
    return stream.getvalue()


async def run_colab(
    payload: Path,
    ranges: Path,
    output: Path,
    *,
    chunk_bytes: int = CHUNK_BYTES,
    lease_minutes: int = DEFAULT_LEASE_MINUTES,
) -> dict:
    if not 1 <= chunk_bytes <= MAX_CHUNK_BYTES or not 1 <= lease_minutes <= MAX_LEASE_MINUTES:
        raise ValueError("invalid Colab transport limits")
    load_ranges(ranges, load_payload(payload)["dates"])
    digest = sha256_file(payload)

    async def study(raw_execute: Execute) -> dict:
        calls = 0

        async def execute(code: str) -> dict:
            nonlocal calls
            if calls and calls % CHUNK_PAUSE_EVERY == 0:
                await asyncio.sleep(BURST_DELAY)
            result = await raw_execute(code)
            calls += 1
            if calls % 60 == 0:
                print(f"Colab transport: {calls} admitted requests", flush=True)
            return result

        await execute("import base64, hashlib, json, os, sys, zipfile")
        with payload.open("rb") as handle:
            await upload(execute, handle, "equity.npz", digest, chunk_bytes=chunk_bytes)
        source = worker_source(ranges)
        source_digest = hashlib.sha256(source).hexdigest()
        await upload(execute, io.BytesIO(source), "study.zip", source_digest, chunk_bytes=chunk_bytes)
        await execute(
            "with zipfile.ZipFile('study.zip') as archive:\n"
            "    archive.extractall('alpha25-source')\n"
            "sys.path.insert(0, 'alpha25-source')\n"
            "os.environ['CUBLAS_WORKSPACE_CONFIG'] = ':4096:8'\n"
            "from pathlib import Path\n"
            "import numpy as np\n"
            "from bayn_research.experiments.alpha25_data import check_calendar\n"
            "with np.load('equity.npz', allow_pickle=False) as tape:\n"
            "    check_calendar(tape['dates'])\n"
            "from bayn_research.experiments.alpha25_gpu import run\n"
            "run(Path('equity.npz'), Path('alpha25-source/ranges.npz'), Path('.'))\n"
        )
        fetched = {name: await download(execute, name, output / name) for name in OUTPUTS}
        return {
            "worker_bundle_sha256": source_digest,
            "input_sha256": digest,
            "ranges_sha256": sha256_file(ranges),
            **fetched,
        }

    return await run_workload_on_bridge(
        study, accelerator="auto", lease_minutes=lease_minutes, pace_opaque_execute_errors=True
    )


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--pack", type=Path, required=True)
    parser.add_argument("--output", type=Path, required=True, help="new private output directory")
    parser.add_argument(
        "--chunk-bytes", type=int, default=CHUNK_BYTES, help="use 2949120 only with the deployed 4 MiB gateway"
    )
    parser.add_argument("--lease-minutes", type=int, default=DEFAULT_LEASE_MINUTES)
    args = parser.parse_args()
    args.output.mkdir(mode=0o700)
    payload = args.output / "equity.npz"
    ranges = args.output / "ranges.npz"
    prepare_payload(args.pack, payload, ranges)
    result = asyncio.run(
        run_colab(payload, ranges, args.output, chunk_bytes=args.chunk_bytes, lease_minutes=args.lease_minutes)
    )
    (args.output / "colab.json").write_text(json.dumps(result, indent=2) + "\n")


if __name__ == "__main__":
    main()
