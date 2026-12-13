"""Prepare the closed dev panel and run one scoped, GPU-only ALPHA-38 Colab study."""

from __future__ import annotations

import argparse
import asyncio
import base64
import hashlib
import io
import json
import subprocess
import sys
import time
import zipfile
from pathlib import Path

import numpy as np

from bayn_research.data.alpha38 import DEV_END, ETFS, N_STOCKS, align_accounting, check_cpcv, check_dates, load_panel
from bayn_research.data.xbrl_payout import sector_roster
from bayn_research.experiments.alpha38_colab import bridge, device_matches
from bayn_research.experiments.alpha38_worker import ARTIFACT_ARCHIVE
from bayn_research.experiments.layout import EXPERIMENTS_DIR, archived_revision, committed_study_bytes
from bayn_research.playground.colab_runner import ColabFailure, Execute, Payload
from bayn_research.playground.dev_pack import ROOT, open_pack, sha256_file

REMOTE_SOURCES = (
    "__init__.py",
    "data/alpha38.py",
    "data/dev_cube.py",
    "data/etf_regime.py",
    "experiments/alpha38_gpu.py",
    "experiments/alpha38_remote.py",
    "experiments/alpha38_worker.py",
    "experiments/layout.py",
    "research_paths.py",
    "experiments/ledger.py",
    "experiments/ontology_bridge.py",
    "experiments/store.py",
    "models/alpha38_master_factorvae.py",
    "playground/cli.py",
    "playground/context.py",
    "playground/demo.py",
    "playground/dev_pack.py",
    "playground/evaluate.py",
    "playground/store.py",
    "validation/cpcv.py",
    "validation/portfolio.py",
)
CHECKED_FILES = ("canonical.json", "returns.npz", "checkpoints.pt", "gpu.json")
CHUNK_BYTES, CHUNK_PAUSE_EVERY, CHUNK_PAUSE_SECONDS = 184_320, 6, 5
READBACK_CHUNKS = (36_000, 18_000, 12_000, 9_000)


def write_json(path: Path, value: dict) -> None:
    with path.open("x", encoding="utf-8") as handle:
        json.dump(value, handle, indent=2, allow_nan=False)
        handle.write("\n")


def prepare(pack_path: Path, sector_manifest: Path, facts: Path, work: Path) -> dict:
    pack = open_pack(pack_path, pack_path.name)
    if pack.manifest["kind"] != "archive" or pack.manifest["max_date"] != DEV_END:
        raise ValueError("ALPHA-38 admits only the registered development pack")
    roster = sector_roster(sector_manifest)
    with np.load(pack.path / "daily.npz", allow_pickle=False) as daily:
        dates = daily["equity_dates"]
        check_dates(dates)
        names = tuple(daily["equity_symbols"])
        mask = daily["stock_mask"]
        stocks, etfs = tuple(daily["equity_symbols"][mask]), tuple(daily["equity_symbols"][~mask])
        if stocks != tuple(roster) or etfs != ETFS:
            raise ValueError("canonical dev stock or ETF roster changed")
        symbols = stocks + etfs
        bars = daily["equity_bars"][:, [names.index(name) for name in symbols]]
        baseline = daily["baseline"]
    accounting = align_accounting(facts, dates, stocks)
    panel_path = work / "panel.npz"
    with panel_path.open("xb") as stream:
        np.savez_compressed(
            stream,
            dates=dates,
            symbols=np.asarray(symbols),
            sectors=np.asarray(list(roster.values())),
            bars=bars,
            baseline=baseline,
            accounting=accounting,
        )
    load_panel(panel_path)
    receipt = {
        "pack_sha256": pack.sha256,
        "panel_sha256": sha256_file(panel_path),
        "facts_sha256": sha256_file(facts),
        "sector_manifest_sha256": sha256_file(sector_manifest),
        "max_date": str(dates[-1]),
        "sessions": len(dates),
        "stocks": len(stocks),
        "etfs": len(etfs),
        "crypto": 0,
        "sealed_looks": 0,
        "accounting_observations": np.isfinite(accounting).sum(axis=(0, 1)).tolist(),
    }
    write_json(work / "input.json", receipt)
    return receipt


def payload_for(work: Path) -> tuple[Payload, dict]:
    panel = work / "panel.npz"
    load_panel(panel)
    admission = json.loads((work / "input.json").read_bytes())
    if admission["panel_sha256"] != sha256_file(panel):
        raise ValueError("ALPHA-38 changed after dev admission")
    repo = ROOT.parents[2]
    paths = [ROOT / "src" / "bayn_research" / name for name in REMOTE_SOURCES]
    strategy = ROOT / "scripts" / "alpha38-strategy.py"
    prereg = EXPERIMENTS_DIR / "studies" / "alpha38" / "preregistration.md"
    launchers = [
        ROOT / "src" / "bayn_research" / "experiments" / name for name in ("run_alpha38.py", "alpha38_colab.py")
    ]
    for path in (*paths, strategy, prereg, *launchers):
        committed = committed_study_bytes(archived_revision() if path == prereg else "HEAD", path)
        if committed != path.read_bytes():
            raise ValueError(f"commit exact preregistered source before provisioning: {path.name}")
    revision = subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=repo, text=True).strip()
    admission["git_commit"] = revision
    admission["preregistration_sha256"] = sha256_file(prereg)
    raw_commit = subprocess.check_output(["git", "cat-file", "commit", revision], cwd=repo)
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w") as bundle:
        bundle.writestr(zipfile.ZipInfo("panel.npz"), panel.read_bytes())
        bundle.writestr(zipfile.ZipInfo("commit"), raw_commit)
        bundle.writestr(zipfile.ZipInfo("alpha38-strategy.py"), strategy.read_bytes())
        for name, path in zip(REMOTE_SOURCES, paths, strict=True):
            bundle.writestr(zipfile.ZipInfo("src/bayn_research/" + name), path.read_bytes(), zipfile.ZIP_DEFLATED)
    raw = buf.getvalue()
    return Payload(
        raw,
        hashlib.sha256(raw).hexdigest(),
        DEV_END,
        1,
        chunk_bytes=CHUNK_BYTES,
        chunk_pause_every=CHUNK_PAUSE_EVERY,
        chunk_pause_seconds=CHUNK_PAUSE_SECONDS,
    ), admission


def _json_result(response: dict):
    return json.loads(response["stdout"].strip().splitlines()[-1])


async def _study(execute: Execute, remote_work: str) -> dict:
    source = (
        "import json, sys\nfrom pathlib import Path\n"
        f"study_work = Path({remote_work!r})\n"
        "sys.path.insert(0, str(study_work / 'src'))\n"
        "from bayn_research.experiments.alpha38_worker import observe\n"
        "print(json.dumps(observe(study_work)))"
    )
    interrupted = 0
    expected_pid = None
    while True:
        try:
            result = _json_result(await execute(source))
        except ColabFailure as exc:
            if exc.code != "colab_execution_interrupted" or interrupted >= 3:
                raise
            interrupted += 1
            await asyncio.sleep(15)
            continue
        interrupted = 0
        if result["state"] == "completed":
            return result
        if result["state"] == "failed":
            raise ColabFailure("colab_alpha38_worker_failed", result["error"])
        if (
            result["state"] != "running"
            or type(result["pid"]) is not int
            or result["pid"] <= 0
            or (expected_pid is not None and result["pid"] != expected_pid)
        ):
            raise ColabFailure("colab_alpha38_worker_observation_invalid")
        expected_pid = result["pid"]
        progress = result.get("progress", {})
        complete = progress.get("completed_paths", 0)
        seconds = progress.get("cuda_seconds", 0)
        print(
            f"ALPHA-38 CUDA worker still running; {complete}/21 paths, {seconds:.1f} CUDA seconds",
            file=sys.stderr,
            flush=True,
        )


async def _readback_chunk(execute: Execute) -> int:
    # Probe only text output size. This keeps exact checkpoint and return bytes
    # transferable within the lease, even when the gateway paces all executions.
    for size in READBACK_CHUNKS:
        chars = 4 * ((size + 2) // 3)
        try:
            result = await execute(f"print('A' * {chars})")
        except ColabFailure as exc:
            if exc.code != "colab_output_truncated":
                raise
        else:
            if result.get("stdout", "").strip() == "A" * chars:
                return size
    raise ColabFailure("colab_alpha38_readback_unavailable")


def _unpack_readback(output: Path, packed: bytes, receipt: dict) -> dict:
    transport = receipt["archive"]
    if len(packed) != transport["bytes"] or hashlib.sha256(packed).hexdigest() != transport["sha256"]:
        raise ColabFailure("colab_alpha38_readback_mismatch", ARTIFACT_ARCHIVE)
    meta = receipt["readbacks"]
    with zipfile.ZipFile(io.BytesIO(packed)) as archive:
        if set(meta) != set(CHECKED_FILES) or sorted(archive.namelist()) != sorted(CHECKED_FILES):
            raise ColabFailure("colab_alpha38_readback_missing")
        for name in CHECKED_FILES:
            expected = meta[name]
            size = expected["bytes"]
            if type(size) is not int or not 0 < size <= 2_000_000 or archive.getinfo(name).file_size != size:
                raise ColabFailure("colab_alpha38_readback_size", name)
            raw = archive.read(name)
            if len(raw) != size or hashlib.sha256(raw).hexdigest() != expected["sha256"]:
                raise ColabFailure("colab_alpha38_readback_mismatch", name)
            with (output / name).open("xb") as stream:
                stream.write(raw)
    return meta


async def colab(work: Path) -> dict:
    payload, admission = payload_for(work)
    output = work / "colab"
    output.mkdir(mode=0o700)
    attempts: list[dict] = []
    started = time.monotonic()
    admission["payload_sha256"] = payload.sha256
    remote_work = f"/tmp/alpha38-{payload.sha256}/services/bayn/research"

    async def workload(execute) -> dict:
        await execute(
            "import importlib.util, subprocess, sys\n"
            "if importlib.util.find_spec('psycopg') is None:\n"
            "    subprocess.run([sys.executable, '-m', 'pip', '--quiet', 'install', "
            "'psycopg[binary]==3.2.13'], check=True)\n"
        )
        for count, source in enumerate(payload.chunks(), 1):
            await execute(source)
            if count % CHUNK_PAUSE_EVERY == 0 and count < payload.chunk_count:
                print(f"ALPHA-38 uploaded {count}/{payload.chunk_count}", file=sys.stderr, flush=True)
                await asyncio.sleep(CHUNK_PAUSE_SECONDS)
        await execute(f"""
import base64, hashlib, io, zipfile
from pathlib import Path
bundle = Path({payload.remote_path!r}).read_bytes()
if hashlib.sha256(bundle).hexdigest() != {payload.sha256!r}:
    raise ValueError("ALPHA-38 payload SHA-256 mismatch")
work = Path({remote_work!r})
with zipfile.ZipFile(io.BytesIO(bundle)) as source:
    source.extractall(work)
sys.path.insert(0, str(work / 'src'))
admission = {admission!r}
if hashlib.sha256((work / 'panel.npz').read_bytes()).hexdigest() != admission['panel_sha256']:
    raise ValueError('ALPHA-38 tensor does not match admitted bytes')
(work / 'admission.json').write_text(json.dumps(admission), encoding='utf-8')
""")
        readback_chunk = await _readback_chunk(execute)
        print(f"ALPHA-38 verified readback chunk: {readback_chunk} bytes", file=sys.stderr, flush=True)
        before = time.monotonic()
        print("ALPHA-38 single CUDA worker execution started", file=sys.stderr, flush=True)
        result = await _study(execute, remote_work)
        print(f"ALPHA-38 CUDA study returned after {time.monotonic() - before:.1f}s", file=sys.stderr, flush=True)
        size = result["archive"]["bytes"]
        if type(size) is not int or not 0 < size <= 2_000_000:
            raise ColabFailure("colab_alpha38_readback_size", ARTIFACT_ARCHIVE)
        packed = bytearray()
        for start in range(0, size, readback_chunk):
            response = await execute(f"""
import base64
from pathlib import Path
with (Path({remote_work!r}) / {ARTIFACT_ARCHIVE!r}).open('rb') as f:
    f.seek({start})
    print(base64.b64encode(f.read({readback_chunk})).decode())
""")
            packed.extend(base64.b64decode(response["stdout"].strip(), validate=True))
        meta = _unpack_readback(output, bytes(packed), result)
        check_cpcv(json.loads((output / "canonical.json").read_bytes()))
        gpu = json.loads((output / "gpu.json").read_bytes())
        if (
            any(gpu.get(key) != expected for key, expected in admission.items())
            or gpu["stocks"] != N_STOCKS
            or gpu["etfs"] != len(ETFS)
            or gpu["crypto"] != 0
            or gpu["sealed_looks"] != 0
            or gpu["cpcv_splits"] != 20
            or gpu["bootstrap"]["draws"] != 20_000
            or gpu["checkpoint"]["parity"] is not True
            or gpu["checkpoint"]["sha256"] != meta["checkpoints.pt"]["sha256"]
        ):
            raise ColabFailure("colab_alpha38_invalid_receipt")
        return {
            "gpu": gpu,
            "readbacks": meta,
            "readback_archive": result["archive"],
            "readback_chunk_bytes": readback_chunk,
        }

    try:
        receipt = await bridge(workload, attempts)
        if not device_matches(receipt["runtime_spec"]["accelerator"], receipt["gpu"]["device_name"]):
            raise ColabFailure("colab_gpu_receipt_device")
    except (Exception, asyncio.CancelledError) as exc:
        write_json(output / "failure.json", {"attempts": attempts, "failure": str(exc), "sealed_looks": 0})
        raise
    receipt.update(
        attempts=attempts,
        chunk_bytes=CHUNK_BYTES,
        chunk_pause_every=CHUNK_PAUSE_EVERY,
        chunk_pause_seconds=CHUNK_PAUSE_SECONDS,
        payload_bytes=len(payload.packed),
        upload_chunks=payload.chunk_count,
        wall_seconds=time.monotonic() - started,
    )
    write_json(output / "lease.json", receipt)
    return receipt


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    sub = parser.add_subparsers(dest="step", required=True)
    prep = sub.add_parser("prepare")
    for name in ("pack", "sector_manifest", "facts", "work"):
        prep.add_argument(name, type=Path)
    for name in ("colab", "formal", "publish"):
        sub.add_parser(name).add_argument("work", type=Path)
    args = parser.parse_args()
    if args.step == "prepare":
        result = prepare(args.pack, args.sector_manifest, args.facts, args.work)
    elif args.step == "colab":
        result = asyncio.run(colab(args.work))
    else:
        from bayn_research.experiments.alpha38_deliver import formal, publish

        result = (formal if args.step == "formal" else publish)(args.work)
    print(json.dumps(result, indent=2, allow_nan=False))


if __name__ == "__main__":
    main()
