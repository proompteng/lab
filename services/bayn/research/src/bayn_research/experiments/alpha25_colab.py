"""Transfer the verified equity-only pack and run one scoped Colab GPU study."""

from __future__ import annotations

import argparse
import asyncio
import base64
import hashlib
import io
import json
import zipfile
from collections.abc import Awaitable, Callable
from pathlib import Path

from bayn_research.experiments.alpha25_data import load_payload, load_ranges, prepare_payload
from bayn_research.playground.colab_runner import ColabFailure, ToolCall, run_scoped_gpu, with_colab_bridge
from bayn_research.playground.dev_pack import sha256_file

UPLOAD_BYTES = 184 * 1024  # Base64 + JSON stays below the 256 KiB gateway limit.
MAX_UPLOAD_BYTES = 2_949_120  # Base64 + JSON fits the versioned 4 MiB gateway.
BURST_CALLS, BURST_DELAY = 6, 12
RATE_BACKOFF = (15, 30, 60)
DOWNLOAD_BYTES = 24 * 1024  # One short stdout line; avoid the execution output truncation.
Execute = Callable[[str], Awaitable[dict]]
PACKAGE = Path(__file__).resolve().parents[1]
OUTPUTS = ("study.json", "folds.npz", "models.npz")


async def execute_checked(execute: Execute, code: str) -> str:
    result = await execute(code)
    if error := result.get("executionError"):
        raise ColabFailure("alpha25_execution", f"{error.get('name')}: {error.get('value')}")
    if result.get("outputTruncated"):
        raise ColabFailure("alpha25_output_truncated")
    return result.get("stdout", "").strip()


async def upload(execute: Execute, source: io.BufferedIOBase, name: str, digest: str, *, chunk_bytes: int) -> None:
    offset = 0
    while block := source.read(chunk_bytes):
        chunk = base64.b64encode(block).decode("ascii")
        mode = "wb" if offset == 0 else "r+b"
        await execute_checked(
            execute,
            f"with open({name!r}, {mode!r}) as f:\n"
            f"    _ = f.seek({offset})\n"
            f"    _ = f.write(base64.b64decode({chunk!r}))\n",
        )
        offset += len(block)
    await execute_checked(
        execute, f"assert hashlib.file_digest(open({name!r}, 'rb'), 'sha256').hexdigest() == {digest!r}"
    )


async def download(execute: Execute, source: str, target: Path) -> str:
    size, digest = json.loads(
        await execute_checked(
            execute,
            f"with open({source!r}, 'rb') as f:\n"
            "    print(json.dumps([os.fstat(f.fileno()).st_size, hashlib.file_digest(f, 'sha256').hexdigest()]))",
        )
    )
    stream = target.open("xb")
    try:
        with stream:
            for offset in range(0, size, DOWNLOAD_BYTES):
                b64 = await execute_checked(
                    execute,
                    f"with open({source!r}, 'rb') as f:\n"
                    f"    _ = f.seek({offset})\n"
                    f"    print(base64.b64encode(f.read({DOWNLOAD_BYTES})).decode('ascii'))",
                )
                stream.write(base64.b64decode(b64, validate=True))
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
    payload: Path, ranges: Path, output: Path, *, chunk_bytes: int = UPLOAD_BYTES, lease_minutes: int = 30
) -> dict:
    if not 1 <= chunk_bytes <= MAX_UPLOAD_BYTES or not 1 <= lease_minutes <= 75:
        raise ValueError("invalid Colab transport limits")
    load_ranges(ranges, load_payload(payload)["dates"])
    digest = sha256_file(payload)

    async def on_bridge(call: ToolCall) -> dict:
        started = False

        async def study(raw_execute: Execute) -> dict:
            nonlocal started
            started = True
            calls = 0

            async def execute(code: str) -> dict:
                nonlocal calls
                if calls and calls % BURST_CALLS == 0:
                    await asyncio.sleep(BURST_DELAY)
                result = await raw_execute(code)
                calls += 1
                if calls % 60 == 0:
                    print(f"Colab transport: {calls} admitted requests", flush=True)
                return result

            await execute_checked(execute, "import base64, hashlib, json, os, sys, zipfile")
            with payload.open("rb") as handle:
                await upload(execute, handle, "equity.npz", digest, chunk_bytes=chunk_bytes)
            source = worker_source(ranges)
            source_digest = hashlib.sha256(source).hexdigest()
            await upload(execute, io.BytesIO(source), "study.zip", source_digest, chunk_bytes=chunk_bytes)
            await execute_checked(
                execute,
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
                "run(Path('equity.npz'), Path('alpha25-source/ranges.npz'), Path('.'))\n",
            )
            fetched = {name: await download(execute, name, output / name) for name in OUTPUTS}
            return {"worker_bundle_sha256": source_digest, **fetched}

        failures = []
        for accelerator in ("A100", "L4", "T4"):
            try:
                result = await run_scoped_gpu(
                    call,
                    study,
                    accelerator=accelerator,
                    execute_backoff=RATE_BACKOFF,
                    provision_once=True,
                    lease_seconds=60 * lease_minutes,
                )
            except ColabFailure as exc:
                if started or exc.code in {"colab_cleanup_unconfirmed", "colab_runtimes_active"}:
                    raise
                failure = f"{accelerator}: {exc}"
                failures.append(failure)
                print(f"Colab provisioning: {failure}", flush=True)
            else:
                return {
                    "accelerator": accelerator,
                    "unavailable_accelerators": failures,
                    "runtimes_after_cleanup": [],
                    "input_sha256": digest,
                    "ranges_sha256": sha256_file(ranges),
                    **result,
                }
        raise ColabFailure("alpha25_gpu_unavailable", "; ".join(failures))

    return await with_colab_bridge(on_bridge)


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--pack", type=Path, required=True)
    parser.add_argument("--output", type=Path, required=True, help="new private output directory")
    parser.add_argument(
        "--chunk-bytes", type=int, default=UPLOAD_BYTES, help="use 2949120 only with the deployed 4 MiB gateway"
    )
    parser.add_argument("--lease-minutes", type=int, default=30)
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
