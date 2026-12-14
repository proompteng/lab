"""Prepare the registered development panel and run ALPHA-30 without accessing the holdout."""

from __future__ import annotations

import argparse
import asyncio
import base64
import hashlib
import io
import json
import subprocess
import sys
import zipfile
from pathlib import Path

import numpy as np

from bayn_research.data.dev_cube import CANONICAL_DEV_CUTOFF
from bayn_research.experiments.alpha30_filings import FEATURES, cache_filings, event_panel, load_filings
from bayn_research.experiments.alpha30_panel import CUTOFF, SECTORS, STOCKS, Panel, load_panel
from bayn_research.experiments.layout import EXPERIMENTS_DIR
from bayn_research.kernels.xbrl_factor_ops import load_company_facts
from bayn_research.playground.colab_runner import (
    ALLOCATION_REJECTIONS,
    CHUNK_BYTES,
    CHUNK_PAUSE_EVERY,
    MAX_ARCHIVE_BYTES,
    ColabFailure,
    Payload,
    run_workload_on_bridge,
)
from bayn_research.playground.dev_pack import load_daily, open_pack, sha256_file

EXPERIMENT = "ALPHA-30"
SOURCE = Path(__file__).resolve().parents[1]
MODULES = (
    "experiments/alpha30_eval.py",
    "experiments/alpha30_panel.py",
    "kernels/gpu_ops.py",
    "kernels/pead_ops.py",
    "validation/cpcv.py",
    "validation/portfolio.py",
)
PANEL_NAME = "panel.npz"
DOWNLOAD_BYTES = 24 * 1024
MAX_RESULT_BYTES = 4 * 1024 * 1024
CHUNK_PAUSE_SECONDS = 5


def json_bytes(data) -> bytes:
    return (json.dumps(data, sort_keys=True, separators=(",", ":"), allow_nan=False) + "\n").encode()


def universe() -> tuple[str, ...]:
    path = EXPERIMENTS_DIR / "studies/alpha18b/sec-nlp-full-scoring-receipt.json"
    return tuple(json.loads(path.read_bytes())["universe"])


def daily_stocks(path: Path) -> tuple[str, np.ndarray, np.ndarray, np.ndarray]:
    pack = open_pack(path, path.name)
    if (
        pack.manifest["kind"] != "archive"
        or pack.manifest["max_date"] != CANONICAL_DEV_CUTOFF
        or CUTOFF != CANONICAL_DEV_CUTOFF
    ):
        raise ValueError("ALPHA-30 requires the registered archive development pack")
    data = load_daily(pack)
    stocks = data["stock_mask"]
    if tuple(data["equity_symbols"][stocks]) != universe():
        raise ValueError("ALPHA-30 requires the exact 138-stock development roster")
    return pack.sha256, data["equity_dates"], data["equity_bars"][:, stocks], data["baseline"]


def prepare(pack: Path, sector_path: Path, sec: Path, packet: Path) -> dict:
    registered = universe()
    dev_sha, dates, bars, incumbents = daily_stocks(pack)
    sector_map = json.loads(sector_path.read_bytes())
    by_symbol = {s: name for name, symbols in sector_map.items() for s in symbols}
    if len(sector_map) != SECTORS or sum(map(len, sector_map.values())) != STOCKS or set(by_symbol) != set(registered):
        raise ValueError("Sectors must match the registered SIP manifest and contain each stock exactly once")
    cache_filings(registered, sec)
    hashes, features, event_codes = {}, [], []
    n_vintages, n_filings = 0, 0
    for symbol in registered:
        facts_path, filings_path = sec / f"{symbol}.facts.json.gz", sec / f"{symbol}.filings.json.gz"
        entities, filings = load_company_facts(facts_path), load_filings(filings_path)
        if any(filing.symbol != symbol for filing in filings):
            raise ValueError(f"ALPHA-30 expected filings for {symbol}")
        n_vintages += sum(map(len, entities.values()))
        n_filings += len(filings)
        hashes[symbol] = [sha256_file(facts_path), sha256_file(filings_path)]
        signal, codes = event_panel(dates, entities, filings)
        features.append(signal)
        event_codes.append(codes)
    events, codes = np.stack(features, axis=1), np.stack(event_codes, axis=1)
    with packet.open("xb") as stream:
        np.savez_compressed(
            stream,
            dates=dates,
            symbols=np.asarray(registered),
            sectors=np.asarray([by_symbol[s] for s in registered]),
            bars=bars[..., :4],
            events=events,
            codes=codes,
            incumbents=incumbents,
        )
    digest = sha256_file(packet)
    load_panel(packet, digest, registered)
    availability = np.isfinite(events)
    return {
        "pack_sha256": dev_sha,
        "panel_sha256": digest,
        "sector_map_sha256": hashlib.sha256(json_bytes(sector_map)).hexdigest(),
        "sec_issuer_manifest_sha256": hashlib.sha256(json_bytes(hashes)).hexdigest(),
        "stock_count": len(registered),
        "session_count": len(dates),
        "admitted_vintages": n_vintages,
        "admitted_original_filings_including_warmup": n_filings,
        "original_events": int((codes != 0).sum()),
        "non_session_events": int((codes == 1).sum()),
        "feature_coverage": {
            name: {"events": int(available.sum()), "stocks": int(available.any(axis=0).sum())}
            for name, available in zip(FEATURES, np.moveaxis(availability, -1, 0), strict=True)
        },
    }


def _bundle(packet: Path, digest: str) -> Payload:
    load_panel(packet, digest, universe())
    compact = io.BytesIO()
    with zipfile.ZipFile(compact, "w") as archive:
        for name in MODULES:
            archive.writestr(
                zipfile.ZipInfo(f"bayn_research/{name}"), (SOURCE / name).read_bytes(), zipfile.ZIP_DEFLATED
            )
        archive.writestr(zipfile.ZipInfo(PANEL_NAME), packet.read_bytes())
    packed = compact.getvalue()
    if len(packed) > MAX_ARCHIVE_BYTES:
        raise ValueError("ALPHA-30 bundle exceeds the Colab development transfer limit")
    return Payload(
        packed,
        hashlib.sha256(packed).hexdigest(),
        CANONICAL_DEV_CUTOFF,
        3,
        chunk_bytes=CHUNK_BYTES,
        chunk_pause_every=CHUNK_PAUSE_EVERY,
        chunk_pause_seconds=CHUNK_PAUSE_SECONDS,
    )


def _launcher(payload: Payload, digest: str, remote: str) -> str:
    members = sorted([PANEL_NAME, *(f"bayn_research/{name}" for name in MODULES)])
    return f"""\
import hashlib, json, os, sys, zipfile
from pathlib import Path
root = Path({remote!r})
root.mkdir(mode=0o700, exist_ok=True)
source = Path({payload.remote_path!r})
with source.open('rb') as stream:
    if hashlib.file_digest(stream, 'sha256').hexdigest() != {payload.sha256!r}:
        raise ValueError('ALPHA-30 payload SHA-256 mismatch')
with zipfile.ZipFile(source) as archive:
    if sorted(archive.namelist()) != {members!r}:
        raise ValueError('Unexpected ALPHA-30 transfer members')
    archive.extractall(root)
sys.path.insert(0, str(root))
os.environ['CUBLAS_WORKSPACE_CONFIG'] = ':4096:8'
os.environ['OMP_NUM_THREADS'] = '4'
from bayn_research.experiments.alpha30_panel import load_panel
panel = load_panel(root / {PANEL_NAME!r}, {digest!r}, {universe()!r})
from bayn_research.experiments.alpha30_eval import score
output = root / 'study.zip'
score(panel, output, repetitions={payload.repetitions})
with output.open('rb') as stream:
    print(json.dumps({{'size': output.stat().st_size, 'sha256': hashlib.file_digest(stream, 'sha256').hexdigest()}}))
"""


async def run_colab(packet: Path, digest: str, output: Path) -> dict:
    if output.exists():
        raise FileExistsError(f"ALPHA-30 checkpoint already exists: {output}")
    payload = _bundle(packet, digest)
    remote = f"/tmp/bayn-alpha30-{payload.sha256}"
    launcher = _launcher(payload, digest, remote)
    result = None
    workload_started = False

    async def study(execute):
        nonlocal result, workload_started
        workload_started = True
        calls = 0

        async def paced(code):
            nonlocal calls
            if calls and calls % payload.chunk_pause_every == 0:
                await asyncio.sleep(payload.chunk_pause_seconds)
            calls += 1
            return await execute(code)

        for chunk in payload.chunks():
            await paced(chunk)
        reply = await paced(
            "try:\n"
            + "".join("    " + line + "\n" for line in launcher.splitlines())
            + "except Exception:\n    import traceback\n    print(json.dumps({'error': traceback.format_exc(limit=7)}))"
        )
        descriptor = json.loads(reply["stdout"].strip().splitlines()[-1])
        if "error" in descriptor:
            raise ColabFailure("alpha30_worker_failed", descriptor["error"])
        size, checksum = descriptor["size"], descriptor["sha256"]
        if type(size) is not int or not 0 < size <= MAX_RESULT_BYTES:
            raise ColabFailure("alpha30_result_invalid", "invalid readback size")
        data = bytearray()
        for offset in range(0, size, DOWNLOAD_BYTES):
            reply = await paced(
                f"with open({remote + '/study.zip'!r}, 'rb') as result:\n"
                f"    _ = result.seek({offset})\n"
                f"    from base64 import b64encode\n"
                f"    print(b64encode(result.read({DOWNLOAD_BYTES})).decode('ascii'))"
            )
            block = base64.b64decode(reply["stdout"].strip(), validate=True)
            if len(block) != min(DOWNLOAD_BYTES, size - offset):
                raise ColabFailure("alpha30_result_invalid", "short readback")
            data.extend(block)
        if hashlib.sha256(data).hexdigest() != checksum:
            raise ColabFailure("alpha30_result_invalid", "GPU output SHA-256 mismatch")
        with zipfile.ZipFile(io.BytesIO(data)) as archive:
            if sorted(archive.namelist()) != ["checkpoints.npz", "study.json"]:
                raise ColabFailure("alpha30_result_invalid", "unexpected study files")
            summary = json.loads(archive.read("study.json"))
        if (
            summary["schema"] != "bayn.alpha30.gpu-study.v1"
            or tuple(summary["symbols"]) != universe()
            or summary["sealed_looks"] != 0
            or summary["dates"][-1] != CANONICAL_DEV_CUTOFF
            or summary["cpcv"]["splits"] != 20
        ):
            raise ColabFailure("alpha30_result_invalid", "GPU output does not match the development study")
        result = data
        return {
            "payload_sha256": payload.sha256,
            "panel_sha256": digest,
            "gpu_study_sha256": checksum,
            "upload_chunk_bytes": payload.chunk_bytes,
            "chunk_pause_every": payload.chunk_pause_every,
            "chunk_pause_seconds": payload.chunk_pause_seconds,
            "upload_calls": payload.chunk_count,
            "admitted_execute_calls": calls,
            "gpu_study_bytes": size,
            "device": summary["benchmark"]["device"],
        }

    # The bridge owns the runtime/session in a shielded try/finally, including cancellation and
    # definite create rejection. Never probe A100, or retry a workload on an ambiguous failure.
    fallback_reason = None
    try:
        receipt = await run_workload_on_bridge(study, accelerator="L4", pace_opaque_execute_errors=True)
    except ColabFailure as exc:
        if workload_started or exc.code not in ALLOCATION_REJECTIONS | {"colab_accelerator_unavailable"}:
            raise
        fallback_reason = exc.code
        try:
            receipt = await run_workload_on_bridge(study, accelerator="T4", pace_opaque_execute_errors=True)
        except ColabFailure as fallback:
            raise ColabFailure(fallback.code, f"L4 {fallback_reason}; T4 {fallback}") from fallback
    if result is None or receipt["runtimes_after_cleanup"] != [] or receipt["accelerator"] not in receipt["device"]:
        raise ColabFailure("alpha30_result_invalid", "missing CUDA model or verified runtime cleanup")
    with output.open("xb") as stream:
        stream.write(result)
    return {**receipt, "l4_definite_rejection": fallback_reason}


def strategy(packet: Path, digest: str) -> dict:
    """Bridge the same fixed-weight kernels to the read-only canonical evaluator."""
    from dataclasses import replace

    import torch

    from bayn_research.experiments.alpha30_eval import TRIAL_NAMES, build
    from bayn_research.kernels.pead_ops import TRIALS, target_changes

    panel = load_panel(packet, digest, universe())
    torch.set_num_threads(4)
    reference_bars, reference = None, None

    def weights(trial_index):
        def builder(dates, symbols, bars, train_mask):
            nonlocal reference_bars, reference
            if tuple(symbols) != tuple(panel.symbols) or not np.array_equal(dates, panel.dates):
                raise ValueError("canonical evaluator calendar or roster differs from the verified equity packet")
            # There is no fitted state or training label. Rebuild when the canonical evaluator
            # supplies shocked prices. The reference cache only applies to its immutable input object.
            ohlc = bars[..., :4]
            if reference_bars is None:
                if not np.array_equal(ohlc, panel.bars, equal_nan=True):
                    raise ValueError("canonical evaluator OHLC differs from the verified equity packet")
                all_targets, *_ = build(panel, "cpu")
                reference = all_targets.numpy(), target_changes(all_targets).numpy()
                reference_bars = bars
            if bars is reference_bars:
                return reference[0][trial_index], reference[1][trial_index]
            shocked: Panel = replace(panel, bars=ohlc)
            targets, *_ = build(shocked, "cpu", (TRIALS[trial_index],))
            return targets[0].numpy(), target_changes(targets)[0].numpy()

        return builder

    return {name: weights(i) for i, name in enumerate(TRIAL_NAMES)}


def canonical(pack: Path, packet: Path, digest: str, output: Path) -> None:
    from bayn_research.experiments.alpha30_eval import HYPOTHESIS, PHASES, PRIMARY

    adapter = output.with_name("alpha30_strategy.py")
    with adapter.open("x", encoding="utf-8") as stream:
        stream.write(
            "from pathlib import Path\n"
            "from bayn_research.experiments.run_alpha30 import strategy\n"
            f"TRIALS = strategy(Path(__file__).with_name({packet.name!r}), {digest!r})\n"
        )
    if packet.resolve().parent != adapter.resolve().parent:
        raise ValueError("Keep the packet and canonical receipt in the same private directory")
    subprocess.run(
        [
            sys.executable,
            "-m",
            "bayn_research.playground.cli",
            "evaluate",
            "--pack",
            str(pack),
            "--strategy",
            str(adapter),
            "--symbols",
            *universe(),
            "--selected",
            PRIMARY.name,
            "--experiment-id",
            EXPERIMENT,
            "--hypothesis",
            HYPOTHESIS,
            "--cpcv-test-groups",
            "3",
            "--phase-period",
            str(PHASES),
            "--defer-unquoted",
            "--output",
            str(output),
        ],
        check=True,
    )


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="command", required=True)
    prep = commands.add_parser("prepare")
    for name in ("pack", "sectors", "sec", "packet"):
        prep.add_argument(name, type=Path)
    for command in ("gpu", "canonical"):
        runner = commands.add_parser(command)
        if command == "canonical":
            runner.add_argument("pack", type=Path)
        runner.add_argument("packet", type=Path)
        runner.add_argument("digest")
        runner.add_argument("output", type=Path)
    args = parser.parse_args()
    if args.command == "prepare":
        print(json.dumps(prepare(args.pack, args.sectors, args.sec, args.packet), indent=2))
    elif args.command == "gpu":
        print(json.dumps(asyncio.run(run_colab(args.packet, args.digest, args.output)), indent=2))
    else:
        canonical(args.pack, args.packet, args.digest, args.output)


if __name__ == "__main__":
    main()
