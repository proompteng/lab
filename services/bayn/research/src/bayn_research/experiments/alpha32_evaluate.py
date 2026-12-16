"""Connect ALPHA-32's verified native paths to the unchanged canonical and formal evaluators."""

from __future__ import annotations

import argparse
import gzip
import json
import math
import os
import subprocess
import sys
from datetime import UTC, datetime
from pathlib import Path

import numpy as np

from bayn_research.data.alpha32_sip import digest, load_tape
from bayn_research.experiments import alpha32_protocol as protocol
from bayn_research.experiments.alpha32_colab import source_sha256
from bayn_research.experiments.alpha32_native import run
from bayn_research.experiments.discovery import discovery_paths
from bayn_research.kernels.alpha32_liquidity import features, tensor_inputs
from bayn_research.playground.dev_pack import load_daily, open_pack

ROOT = Path(__file__).resolve().parents[6]
DISCOVERY = ("bun", ROOT / "services/bayn/tools/run-recursive-discovery.ts")
SHADOW = ("bun", ROOT / "services/bayn/tools/run-meta-allocator-shadow.ts")


def now() -> str:
    return datetime.now(UTC).isoformat(timespec="milliseconds").replace("+00:00", "Z")


def read(path: Path) -> dict:
    return json.loads(path.read_bytes())


def save(path: Path, data) -> None:
    with path.open("x") as handle:
        handle.write(json.dumps(data, indent=2, allow_nan=False) + "\n")


def call(command, *args) -> dict:
    return json.loads(subprocess.check_output([*command, *args], cwd=ROOT))


def register(work: Path) -> None:
    work.mkdir(mode=0o700, exist_ok=True)
    cohort = {
        "cohortId": "alpha32-dev-v1",
        "memberIds": list(protocol.TRIALS),
        "alphaNumerator": 1,
        "alphaDenominator": 40,
    }
    path = work / "cohort.json"
    save(path, {"cohort": cohort, "committedAt": now()})
    save(work / "registration.json", call(DISCOVERY, "--register-cohort", path, work / "registry.json"))


def formal(
    work: Path, results: Path, stage: dict, source_sha: str, daily: dict, gross: np.ndarray, turnover: np.ndarray
) -> dict:
    tape = load_tape(work / "equity.npz")
    each_adv = [
        np.median(day[day > 0][: protocol.HISTORY]) for day in tape.dv.T if len(day[day > 0]) >= protocol.HISTORY
    ]
    cohort = read(work / "cohort.json")["cohort"]
    registration = read(work / "registration.json")
    if cohort["memberIds"] != list(protocol.TRIALS):
        raise ValueError("registered recursive cohort differs from the native trials")
    output = results / "formal"
    output.mkdir(mode=0o700)
    receipts = {}
    born = now()
    for i, (name, trial) in enumerate(protocol.TRIALS.items()):
        manifest = {
            "schemaVersion": "bayn.recursive-candidate-manifest.v1",
            "candidateId": name,
            "cohortId": cohort["cohortId"],
            "cohortDigest": registration["cohortDigest"],
            "generation": 1,
            "family": "intraday-liquidity",
            "universe": list(protocol.STOCKS),
            "parameters": {
                "signal": trial.signal,
                "executionClock": trial.clock,
                "priorObservedSessions": protocol.HISTORY,
                "diagonalVarianceShareCapBps": int(protocol.VARIANCE_CAP * 10_000),
                "strategySourceSha256": source_sha,
                "canonicalPackSha256": stage["pack"],
            },
            # Charge the 5 bp base fee and 0.5 bp stress once on actual trades.
            "oneWaySlippageBps": 5.5,
            "impactCoeffBps": 10,
            "targetAumUsd": 100_000,
            "referenceAdvUsd": float(min(each_adv)),
            "cohortAlphaNumerator": cohort["alphaNumerator"],
            "cohortAlphaDenominator": cohort["alphaDenominator"],
            "bornAt": born,
        }
        base = daily["baseline"]
        path = output / f"{name}.input.json"
        save(
            path,
            {
                "manifest": manifest,
                "registeredCohort": cohort,
                **discovery_paths(gross, turnover, i),
                "incumbentSleeveReturns": base.T.tolist(),
                "incumbentPortfolioReturns": base.mean(axis=1).tolist(),
                "totalTrialsEvaluated": len(protocol.TRIALS),
                "cpcvDesign": {"testGroups": 3, "purgeBars": protocol.PURGE, "embargoBars": protocol.EMBARGO},
            },
        )
        value = call(DISCOVERY, path, "--registry", work / "registry.json")
        if value["grantsLiveCapitalAuthority"] or value["cpcvPbo"]["splitCount"] != 20:
            raise ValueError("unexpected formal discovery contract")
        receipts[name] = value
    return receipts


def _shadow_input(dates: np.ndarray, base: np.ndarray, name: str | None, candidate: np.ndarray) -> dict:
    ids = ["B0", "Macro V3"] + ([] if name is None else [name])
    # Distinct accounting identities for aggregate returns; the incumbent ETF positions can overlap.
    owners = [["B0"], ["MACROV3"], list(protocol.STOCKS)]
    returns = base if name is None else np.column_stack([base, candidate])
    protocol.check_dev_dates(dates, full=True)
    if not np.isfinite(returns).all() or np.max(np.abs(returns)) > 1:
        raise ValueError("shadow returns exceed the preregistered unit bound")
    micro = np.rint(returns * 1_000_000).astype(np.int64).astype(str)
    config = {
        "initialWealthMicros": "100000000000",
        "initialPeakMicros": "100000000000",
        "maxDrawdownMicros": "150000",
        "maxStepLossMicros": "50000",
        "maxLeverageMicros": "1000000",
        "maxStepCostMicros": "0",
        "aggregateExperimentCapMicros": "50000",
        "shadowMicroCapMicros": "25000",
        "floorScoreMicros": "100000",
        "learningRateMicros": "500000",
        "decay": {"returnBoundMicros": "1000000", "betMicros": "500000", "thresholdMultiplier": "2"},
        "sleeves": [
            {
                "sleeveId": sleeve,
                "manifestGen": 0,
                "ownedSymbols": owners[i],
                "initialScoreMicros": "1000000",
                "maxWeightMicros": "1000000" if i < 2 else "25000",
            }
            for i, sleeve in enumerate(ids)
        ],
    }
    sessions = []
    for i, day in enumerate(dates):
        actions = []
        if i == 0:
            for sleeve in ids[:2]:
                actions.extend(
                    (
                        {"_tag": "ApplyEvidence", "sleeveId": sleeve, "evidenceGen": 0},
                        {"_tag": "QualifyPaper", "sleeveId": sleeve},
                        {"_tag": "PromoteShadow", "sleeveId": sleeve, "killEpoch": 0},
                    )
                )
            if name is not None:
                actions.append({"_tag": "AuthorizeMicroExperiment", "sleeveId": name, "killEpoch": 0})
        sessions.append(
            {
                "sessionDate": str(day),
                "actions": actions,
                "marketAvailable": True,
                "carryReturnMicros": "0",
                "realizedCostMicros": "0",
                "observations": [
                    {
                        "sleeveId": sleeve,
                        "returnMicros": str(value),
                        "decayDiffMicros": str(value),
                        "manifestGen": 0,
                        "hasPendingExposure": False,
                    }
                    for sleeve, value in zip(ids, micro[i], strict=True)
                ],
            }
        )
    return {"schemaVersion": "bayn.shadow-compounding-replay.v1", "config": config, "sessions": sessions}


def shadow(work: Path, dates: np.ndarray, base: np.ndarray, selected: str, candidate: np.ndarray) -> dict:
    replays = {}
    for tag, name in (("incumbents", None), ("with_alpha32", selected)):
        path = work / f"shadow-{tag}.input.json"
        save(path, _shadow_input(dates, base, name, candidate))
        output = call(SHADOW, "--input", path)
        if output["grantsLiveCapitalAuthority"] or [s["sessionDate"] for s in output["snapshots"]] != dates.tolist():
            raise ValueError("shadow receipt does not cover the exact development calendar")
        replays[tag] = output
    before, after = (
        int(replays[tag]["snapshots"][-1]["closingWealthMicros"]) for tag in ("incumbents", "with_alpha32")
    )
    if min(before, after) <= 0:
        raise ValueError("nonpositive final wealth has no log-growth ratio")
    allocated = [int(s["openingPlan"]["experimentWeightMicros"]) for s in replays["with_alpha32"]["snapshots"]]
    return {
        "incumbents_wealth_micros": str(before),
        "with_alpha32_wealth_micros": str(after),
        "wealth_difference_micros": str(after - before),
        "marginal_log_growth": math.log1p((after - before) / before),
        "nonzero_candidate_sessions": sum(weight > 0 for weight in allocated),
        "max_candidate_weight_micros": max(allocated),
        **replays,
    }


def encoding_error(work: Path) -> dict:
    import torch

    torch.set_num_threads(4)
    tape = load_tape(work / "equity.npz")
    compact = features(*tensor_inputs(tape, "cpu")).numpy()
    with np.load(work / "exact-features.npz", allow_pickle=False) as reference:
        exact = features(
            *tensor_inputs(tape, "cpu", exact=(reference["moves"], reference["dollars"], reference["tail"]))
        ).numpy()
    quantiles = (0.5, 0.95, 0.99, 1)
    errors = np.abs(compact - exact).reshape(-1, 3, 6)
    by_clock_feature = np.nanquantile(errors, quantiles, axis=0)
    return {"quantiles": quantiles, "absolute_errors_by_clock_feature": by_clock_feature.tolist()}


def evaluate(work: Path, *, cpu_diagnostic: bool = False) -> None:
    stage = read(work / "staging.json")
    source_sha = source_sha256()
    if digest(work / "equity.npz") != stage["payload_sha256"]:
        raise ValueError("staged payload digest changed")
    results = work
    colab = None
    if cpu_diagnostic:
        results = work / "galactic-cpu-diagnostic"
        results.mkdir(mode=0o700)
        run(work / "equity.npz", results, device="cpu")
    else:
        colab = read(work / "colab.json")
        if (
            colab["runtimes_after_cleanup"] != []
            or colab["payload_sha256"] != stage["payload_sha256"]
            or colab["strategy_source_sha256"] != source_sha
            or any(digest(work / name) != colab["outputs"][name] for name in ("native.json", "checkpoint.npz"))
        ):
            raise ValueError("Colab receipts do not bind the registered study, input and cleanup")
    native = read(results / "native.json")
    if (
        native["backend"] != ("cpu" if cpu_diagnostic else "cuda")
        or set(native["trials"]) != set(protocol.TRIALS)
        or native["sealed_looks"] != 0
    ):
        raise ValueError("native receipts do not bind the requested backend, trial set and sealed counter")
    selected = native["selected"]
    source = Path(__file__).with_name("alpha32_canonical.py")
    pack = open_pack(work / stage["pack"], stage["pack"])
    daily = load_daily(pack)
    dates = daily["equity_dates"]
    protocol.check_dev_dates(dates, full=True)
    with np.load(results / "checkpoint.npz", allow_pickle=False) as checkpoint:
        if checkpoint["names"].tolist() != list(protocol.TRIALS) or not np.array_equal(checkpoint["dates"], dates):
            raise ValueError("native paths differ from the formal roster or calendar")
        paths = checkpoint["net5"]
        gross, turnover = checkpoint["gross"], checkpoint["daily_turnover"]
        if gross.shape != paths.shape:
            raise ValueError("Zero-fee trials must align with the native five-bp paths")
    if paths.shape != (len(protocol.TRIALS), len(dates)) or not np.isfinite(paths).all() or (paths <= -1).any():
        raise ValueError("invalid native five-bp paths")
    # The CLI imports only the strategy file. No checkpoint or native features are passed to it.
    subprocess.run(
        [
            sys.executable,
            "-m",
            "bayn_research.playground.cli",
            "evaluate",
            "--pack",
            pack.path,
            "--strategy",
            source,
            "--selected",
            selected,
            "--symbols",
            *protocol.STOCKS,
            "--experiment-id",
            protocol.EXPERIMENT,
            "--hypothesis",
            protocol.HYPOTHESIS,
            "--cpcv-test-groups",
            "3",
            "--phase-period",
            str(protocol.MAX_HOLD),
            "--defer-unquoted",
            "--output",
            results / "canonical.json",
        ],
        cwd=ROOT,
        check=True,
        env={**os.environ, "OMP_NUM_THREADS": "2", "OPENBLAS_NUM_THREADS": "1"},
    )
    recursive = formal(work, results, stage, source_sha, daily, gross, turnover)
    shadow_replay = shadow(results, dates, daily["baseline"], selected, paths[list(protocol.TRIALS).index(selected)])
    save(results / "recursive.json", recursive)
    save(results / "shadow.json", shadow_replay)
    evidence = {
        "study_source_sha256": source_sha,
        "source_commit": subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=ROOT, text=True).strip(),
        "backend": native["backend"],
        "staging": stage,
        "cohort": read(work / "registration.json"),
        "native": native,
        "colab": colab,
        "encoding_error": encoding_error(work),
        "recursive": recursive,
        "shadow": shadow_replay,
        "canonical_sha256": digest(results / "canonical.json"),
        "checkpoint_sha256": digest(results / "checkpoint.npz"),
    }
    with (
        (results / "formal-evidence.json.gz").open("xb") as handle,
        gzip.GzipFile(fileobj=handle, mode="wb", mtime=0) as out,
    ):
        out.write(json.dumps(evidence, separators=(",", ":"), allow_nan=False).encode() + b"\n")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("action", choices=("register", "evaluate", "cpu-diagnostic"))
    parser.add_argument("work", type=Path)
    args = parser.parse_args()
    if args.action == "register":
        register(args.work.resolve())
    else:
        evaluate(args.work.resolve(), cpu_diagnostic=args.action == "cpu-diagnostic")
