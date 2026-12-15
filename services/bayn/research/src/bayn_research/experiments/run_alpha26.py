"""Prepare verified US equity/XBRL inputs and run ALPHA-26 in a scoped Colab runtime."""

from __future__ import annotations

import argparse
import asyncio
import base64
import gzip
import hashlib
import io
import json
import subprocess
import zipfile
from collections.abc import Mapping
from pathlib import Path

import numpy as np

from bayn_research.data.dev_cube import CANONICAL_DEV_CUTOFF
from bayn_research.experiments.alpha26_eval import STOCK_COUNT, load_panel, score
from bayn_research.experiments.discovery import discovery_paths
from bayn_research.experiments.layout import EXPERIMENTS_DIR
from bayn_research.kernels.xbrl_factor_ops import align_factors, fetch_company_facts, load_company_facts
from bayn_research.models.xbrl_multifactor_gpu import REBALANCE, TRIAL_NAMES
from bayn_research.playground.colab_runner import (
    MAX_ARCHIVE_BYTES,
    ColabFailure,
    Payload,
    run_workload_on_bridge,
)
from bayn_research.playground.dev_pack import ROOT, load_daily, open_pack, sha256_file

SOURCE = Path(__file__).resolve().parents[1]
MODULES = (
    "experiments/alpha26_eval.py",
    "kernels/gpu_ops.py",
    "kernels/xbrl_factor_ops.py",
    "models/xbrl_multifactor_gpu.py",
    "validation/cpcv.py",
    "validation/portfolio.py",
)
RESULT_LIMIT = 16 * 1024 * 1024
UPLOAD_CHUNK = 160 * 1024
RESULT_CHUNK = 24 * 1024
HYPOTHESIS = "Filed-date quality, accruals and accounting surprises add net log-growth beyond B0 and Macro V3."


def json_bytes(value: dict) -> bytes:
    return (json.dumps(value, sort_keys=True, separators=(",", ":"), allow_nan=False) + "\n").encode()


def prepare(pack_path: Path, roster: Mapping[str, list[str]], sec: Path, output: Path) -> dict:
    pack = open_pack(pack_path, pack_path.name)
    if pack.manifest["kind"] != "archive":
        raise ValueError("ALPHA-26 requires the registered SIP development pack, not a fixture")
    data = load_daily(pack)
    mask = data["stock_mask"]
    symbols, dates = data["equity_symbols"][mask], data["equity_dates"]
    registered = json.loads((EXPERIMENTS_DIR / "studies/alpha18b/sec-nlp-full-scoring-receipt.json").read_bytes())[
        "universe"
    ]
    by_name = {symbol: sector for sector, group in roster.items() for symbol in group}
    if (
        symbols.tolist() != registered
        or len(symbols) != STOCK_COUNT
        or len(roster) != 11
        or sum(map(len, roster.values())) != STOCK_COUNT
        or set(by_name) != set(registered)
    ):
        raise ValueError("Sectors and stock columns must match the full reviewed 138-stock SIP roster exactly")
    fetch_company_facts(registered, sec)
    hashes = {}
    factors = []
    fact_count = 0
    for symbol in symbols:
        path = sec / f"{symbol}.json.gz"
        entities = load_company_facts(path)
        hashes[str(symbol)] = sha256_file(path)
        fact_count += sum(map(len, entities.values()))
        factors.append(align_factors(dates, entities))
    with output.open("xb") as stream:
        np.savez_compressed(
            stream,
            dates=dates,
            symbols=symbols,
            sector=np.asarray([by_name[s] for s in symbols]),
            bars=data["equity_bars"][:, mask, :4],
            baseline=data["baseline"],
            factors=np.stack(factors, axis=1),
        )
    digest = sha256_file(output)
    load_panel(output, digest, CANONICAL_DEV_CUTOFF)
    return {
        "pack_sha256": pack.sha256,
        "panel_sha256": digest,
        "sector_map_sha256": hashlib.sha256(json_bytes(dict(roster))).hexdigest(),
        "admitted_vintages": fact_count,
        "sec_issuer_manifest_sha256": hashlib.sha256(json_bytes(hashes)).hexdigest(),
        "symbols": len(symbols),
        "sessions": len(dates),
        "last_session": str(dates[-1]),
    }


def strategy(packet: Path, digest: str) -> dict:
    """Fresh builders for the canonical evaluation, bound to the same XBRL archive."""
    import torch

    torch.set_num_threads(2)
    torch.use_deterministic_algorithms(True)
    panel = load_panel(packet, digest, CANONICAL_DEV_CUTOFF)
    symbol_order = tuple(panel.symbols)
    reference, reference_engine = None, None

    def builder(name):
        def build(dates, symbols, bars, train):
            nonlocal reference, reference_engine
            if symbols != symbol_order or not np.array_equal(dates, panel.dates):
                raise ValueError("canonical evaluator calendars or symbols do not match the XBRL packet")
            ohlc = bars[..., :4]
            if reference is None:
                if not np.array_equal(ohlc, panel.bars, equal_nan=True):
                    raise ValueError("canonical evaluator OHLC differs from the bound XBRL packet")
                reference = bars
                reference_engine = panel.engine("cpu")
            engine = reference_engine
            if reference is not bars:
                # Causality probes must rebuild the model with the perturbed market path.
                from dataclasses import replace

                engine = replace(panel, bars=ohlc).engine("cpu")
            return engine.build(name, train)

        return build

    return {name: builder(name) for name in TRIAL_NAMES}


def recursive_diagnostics(
    pack_path: Path, result: Path, registry: Path, born_at: str, directory: Path, *, cpu_diagnostic: bool = False
) -> dict:
    """Run the existing Lean-conformant CLI without feeding it any prospective evidence."""
    evaluation = json.loads(gzip.decompress(result.read_bytes()))["evaluation"]
    pack = open_pack(pack_path, pack_path.name)
    data = load_daily(pack)
    symbols, dates = data["equity_symbols"][data["stock_mask"]], data["equity_dates"]
    device = "cpu" if cpu_diagnostic else "cuda"
    if (
        evaluation["compute"]["device"] != device
        or (not cpu_diagnostic and evaluation["runtimes_after_cleanup"] != [])
        or evaluation["symbols"] != symbols.tolist()
        or evaluation["dates"] != [str(dates[0]), str(dates[-1])]
        or evaluation["sealed_looks"] != 0
    ):
        raise ValueError("Recursive input must match the scored device and verified US equity tape")
    (record,) = json.loads(registry.read_bytes())["records"]
    cohort = record["cohort"]
    if tuple(cohort["memberIds"]) != TRIAL_NAMES or record["committedAt"] >= born_at:
        raise ValueError("Recursive evidence requires the full preregistered ALPHA-26 cohort")
    trials = evaluation["trials"]
    # Historical ADV is a conservative capacity scenario, not a liquidity promise or order size.
    bars = data["equity_bars"][:, data["stock_mask"]]
    dollar_volume = bars[..., 3] * bars[..., 4]
    reference_adv = float(np.quantile(np.nanmedian(dollar_volume, axis=0), 0.10))
    baseline = data["baseline"]
    family = [trials[name]["returns_0bp_after_borrow"] for name in TRIAL_NAMES]
    turnover = [trials[name]["turnover_0bp"] for name in TRIAL_NAMES]
    scenario = {"oneWaySlippageBps": 5, "impactCoeffBps": 10, "targetAumUsd": 250_000, "referenceAdvUsd": reference_adv}
    results = {}
    for i, name in enumerate(TRIAL_NAMES):
        request = {
            "manifest": {
                "schemaVersion": "bayn.recursive-candidate-manifest.v1",
                "candidateId": name,
                "cohortId": cohort["cohortId"],
                "cohortDigest": record["cohortDigest"],
                "generation": 1,
                "family": "fundamental-xbrl",
                "universe": symbols.tolist(),
                # The generic discovery manifest requires these fields. Only lookback binds a
                # research parameter here; the remaining policy fields do not configure this model.
                "parameters": {
                    "lookbackSessions": REBALANCE,
                    "bandMultiplierBps": 10_000,
                    "rebalanceDeadbandBps": 1,
                    "stopAtrMultipleBps": 1,
                    "collarFloorBps": 1,
                    "collarCapBps": 1,
                    "volTargetBps": 1,
                },
                **scenario,
                "cohortAlphaNumerator": cohort["alphaNumerator"],
                "cohortAlphaDenominator": cohort["alphaDenominator"],
                "bornAt": born_at,
            },
            "registeredCohort": cohort,
            **discovery_paths(family, turnover, i),
            "incumbentSleeveReturns": baseline.T.tolist(),
            "incumbentPortfolioReturns": baseline.mean(axis=1).tolist(),
            "totalTrialsEvaluated": len(family),
        }
        path = directory / f"{name}.input.json"
        with path.open("xb") as stream:
            stream.write(json_bytes(request))
        raw = subprocess.check_output(
            ["bun", "tools/run-recursive-discovery.ts", str(path), "--registry", str(registry)],
            cwd=ROOT.parent,
        )
        results[name] = json.loads(raw)
    return {
        "source_device": device,
        "scenario": scenario,
        "cohort_digest": record["cohortDigest"],
        "evaluation": results,
    }


def _bundle(packet: Path, digest: str) -> Payload:
    load_panel(packet, digest, CANONICAL_DEV_CUTOFF)
    output = io.BytesIO()
    with zipfile.ZipFile(output, "w") as bundle:
        # Allowlist the executable modules. No credentials, repository history, metadata about
        # the sealed interval, ETF/crypto prices, intraday data or full filings are transferred.
        for name in MODULES:
            bundle.writestr(
                zipfile.ZipInfo(f"bayn_research/{name}"), (SOURCE / name).read_bytes(), zipfile.ZIP_DEFLATED
            )
        bundle.writestr(zipfile.ZipInfo("panel.npz"), packet.read_bytes())
    packed = output.getvalue()
    if len(packed) > MAX_ARCHIVE_BYTES:
        raise ValueError("ALPHA-26 payload exceeds the Colab dev limit")
    return Payload(packed, hashlib.sha256(packed).hexdigest(), CANONICAL_DEV_CUTOFF, 1)


def _launcher(bundle: Payload, panel_sha256: str) -> str:
    return f"""\
import gzip, hashlib, json, os, sys, zipfile
from pathlib import Path
root = Path('/tmp/alpha26-{bundle.sha256}')
root.mkdir(mode=0o700, exist_ok=True)
source = Path({bundle.remote_path!r})
if hashlib.file_digest(source.open('rb'), 'sha256').hexdigest() != {bundle.sha256!r}:
    raise ValueError('ALPHA-26 transfer SHA-256 mismatch')
with zipfile.ZipFile(source) as z:
    if sorted(z.namelist()) != {sorted(["panel.npz", *[f"bayn_research/{name}" for name in MODULES]])!r}:
        raise ValueError('Unexpected packet members')
    z.extractall(root)
sys.path.insert(0, str(root))
os.environ['CUBLAS_WORKSPACE_CONFIG'] = ':4096:8'
# Verify the actual calendars and packet before importing any code that can use CUDA.
import numpy as np
from datetime import date
with np.load(root / 'panel.npz', allow_pickle=False) as tape:
    sessions = tape['dates']
    if sessions.shape != ({2012},) or not all(
        isinstance(day, str) and date.fromisoformat(day).isoformat() == day
        and day <= {bundle.max_date!r} for day in sessions
    ):
        raise ValueError('ALPHA-26 non-development session')
from bayn_research.experiments.alpha26_eval import load_panel, score
panel = load_panel(root / 'panel.npz', {panel_sha256!r}, {bundle.max_date!r})
evaluation, artifacts = score(panel, 'cuda')
evaluation['panel_sha256'] = {panel_sha256!r}
evaluation['payload_sha256'] = {bundle.sha256!r}
raw = gzip.compress(json.dumps({{'evaluation': evaluation, 'artifacts': artifacts}},
                               sort_keys=True, separators=(',', ':'), allow_nan=False).encode(), mtime=0)
(root / 'result.json.gz').write_bytes(raw)
print(json.dumps({{'bytes': len(raw), 'sha256': hashlib.sha256(raw).hexdigest()}}))
"""


async def run_colab(packet: Path, digest: str, result: Path) -> dict:
    payload = _bundle(packet, digest)
    launcher = _launcher(payload, digest)
    root = f"/tmp/alpha26-{payload.sha256}"

    async def job(execute):
        calls = 0

        async def paced(code):
            nonlocal calls
            # Colab rate-limits a burst of seven execute calls. Leave room for retries.
            if calls and calls % 6 == 0:
                await asyncio.sleep(12)
            calls += 1
            return await execute(code)

        for code in payload.chunks(chunk_bytes=UPLOAD_CHUNK):
            await paced(code)
        descriptor = json.loads((await paced(launcher))["stdout"].strip().splitlines()[-1])
        size = descriptor["bytes"]
        if not isinstance(size, int) or not 0 < size <= RESULT_LIMIT:
            raise ColabFailure("colab_receipt_invalid", "ALPHA-26 readback size")
        raw = bytearray()
        for start in range(0, size, RESULT_CHUNK):
            page = await paced(
                "from base64 import b64encode\n"
                f"with open({root + '/result.json.gz'!r}, 'rb') as f:\n"
                f"    _ = f.seek({start})\n"
                f"    print(b64encode(f.read({RESULT_CHUNK})).decode('ascii'))\n"
            )
            chunk = base64.b64decode(page["stdout"].strip(), validate=True)
            if len(chunk) != min(size - start, RESULT_CHUNK):
                raise ColabFailure("colab_receipt_invalid", "short ALPHA-26 result page")
            raw.extend(chunk)
        if hashlib.sha256(raw).hexdigest() != descriptor["sha256"]:
            raise ColabFailure("colab_receipt_invalid", "ALPHA-26 output SHA-256 mismatch")
        value = json.loads(gzip.decompress(raw))
        evaluation = value["evaluation"]
        if (
            evaluation["schema"] != "bayn.alpha26.gpu-evaluation.v1"
            or evaluation["payload_sha256"] != payload.sha256
            or evaluation["panel_sha256"] != digest
            or evaluation["compute"]["device"] != "cuda"
            or evaluation["dates"][-1] != CANONICAL_DEV_CUTOFF
            or tuple(sorted(evaluation["trials"])) != tuple(sorted(TRIAL_NAMES))
            or not all(row["bitwise_equal"] for row in evaluation["causality"])
        ):
            raise ColabFailure("colab_receipt_invalid", "ALPHA-26 proof does not match request")
        return value

    value = None
    # Use L4 directly on this gateway and retry the same tier if admission is temporarily full.
    for accelerator in ("L4", "T4"):
        for attempt in range(2):
            try:
                value = await run_workload_on_bridge(job, accelerator=accelerator)
                break
            except ColabFailure as exc:
                if exc.code == "colab_runtime_limit_reached" and attempt == 0:
                    await asyncio.sleep(65)
                elif accelerator == "L4" and exc.code in {
                    "colab_accelerator_unavailable",
                    "FAILED_PRECONDITION",
                    "RESOURCE_EXHAUSTED",
                }:
                    break
                else:
                    raise
        if value is not None:
            break
    if value is None:
        raise AssertionError("accelerator selection did not terminate")
    value["evaluation"]["runtimes_after_cleanup"] = value.pop("runtimes_after_cleanup")
    with result.open("xb") as stream:
        stream.write(gzip.compress(json_bytes(value), mtime=0))
    return {"gpu": value["evaluation"]["compute"], "sha256": sha256_file(result), "runtimes_after_cleanup": []}


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="command", required=True)
    prep = commands.add_parser("prepare")
    prep.add_argument("pack", type=Path)
    prep.add_argument("sectors", type=Path)
    prep.add_argument("sec", type=Path)
    prep.add_argument("output", type=Path)
    recursive = commands.add_parser("recursive")
    recursive.add_argument("pack", type=Path)
    recursive.add_argument("study_result", type=Path)
    recursive.add_argument("registry", type=Path)
    recursive.add_argument("born_at")
    recursive.add_argument("directory", type=Path)
    recursive.add_argument("--cpu-diagnostic", action="store_true", help="label a separate CPU-only diagnostic")
    for name in ("gpu", "cpu-diagnostic"):
        run = commands.add_parser(name)
        run.add_argument("packet", type=Path)
        run.add_argument("sha256")
        run.add_argument("output", type=Path)
    args = parser.parse_args()
    if args.command == "prepare":
        result = prepare(args.pack, json.loads(args.sectors.read_bytes()), args.sec, args.output)
    elif args.command == "gpu":
        result = asyncio.run(run_colab(args.packet, args.sha256, args.output))
    elif args.command == "recursive":
        args.directory.mkdir(mode=0o700)
        result = recursive_diagnostics(
            args.pack,
            args.study_result,
            args.registry.resolve(),
            args.born_at,
            args.directory.resolve(),
            cpu_diagnostic=args.cpu_diagnostic,
        )
    else:
        evaluation, artifacts = score(load_panel(args.packet, args.sha256, CANONICAL_DEV_CUTOFF), "cpu")
        with args.output.open("xb") as stream:
            stream.write(gzip.compress(json_bytes({"evaluation": evaluation, "artifacts": artifacts}), mtime=0))
        result = {"cpu": evaluation["compute"], "sha256": sha256_file(args.output)}
    print(json.dumps(result, indent=2))


if __name__ == "__main__":
    main()
