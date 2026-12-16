"""Pass the ALPHA-41 CUDA return matrix to the two authoritative Bayn formal tools."""

from __future__ import annotations

import argparse
import datetime as dt
import json
import math
import subprocess
from pathlib import Path

import numpy as np

from bayn_research.experiments.alpha41_spec import COSTS, EMBARGO, LABELS, PRIMARY, PURGE, TRIALS, WARMUP
from bayn_research.experiments.discovery import discovery_paths
from bayn_research.models.alpha41_panel import read_panel
from bayn_research.playground.dev_pack import ROOT, sha256_file

COHORT = "alpha41-dev-research"
IDS = tuple(f"ALPHA-41-{i + 1:02}" for i in range(len(LABELS)))
RECURSIVE = "tools/run-recursive-discovery.ts"
ALLOCATOR = "tools/run-meta-allocator-shadow.ts"


def save(path: Path, value: dict) -> None:
    with path.open("x") as handle:
        json.dump(value, handle, separators=(",", ":"), allow_nan=False)
        handle.write("\n")


def stamp() -> str:
    return dt.datetime.now(dt.UTC).isoformat(timespec="milliseconds").replace("+00:00", "Z")


def cli(tool: str, *args) -> bytes:
    return subprocess.check_output(["bun", "--no-install", tool, *map(str, args)], cwd=ROOT.parent)


def register(directory: Path) -> dict:
    directory.mkdir(mode=0o700)
    request, registry = directory / "request.json", directory / "registry.json"
    save(
        request,
        {
            "cohort": {"cohortId": COHORT, "memberIds": IDS, "alphaNumerator": 1, "alphaDenominator": 40},
            "committedAt": stamp(),
            "lifetimeAlphaNumerator": 1,
            "lifetimeAlphaDenominator": 40,
        },
    )
    record = json.loads(cli(RECURSIVE, "--register-cohort", request, registry))
    born_at = stamp()
    if record["committedAt"] >= born_at:
        raise ValueError("ALPHA-41 formal registration must predate model birth")
    save(directory / "birth.json", {"born_at": born_at})
    return {"registry_sha256": sha256_file(registry), "cohort_digest": record["cohortDigest"]}


def shadow_input(dates, baseline, shy, symbols, candidate=None) -> dict:
    def sleeve(name, ownership, score, cap):
        return {
            "sleeveId": name,
            "ownedSymbols": ownership,
            "initialScoreMicros": str(score),
            "maxWeightMicros": str(cap),
            "manifestGen": 0,
        }

    def action(name, kind, **extra):
        return {"_tag": kind, "sleeveId": name, **extra}

    def obs(name, value):
        micros = str(round(float(value) * 1_000_000))
        return {
            "sleeveId": name,
            "manifestGen": 0,
            "returnMicros": micros,
            "decayDiffMicros": micros,
            "hasPendingExposure": False,
        }

    incumbents = ("B0", "Macro V3")
    # Ownership markers separate notional sleeves; they do not replace the incumbent returns.
    sleeves = [sleeve("B0", ["QQQ", "SMH"], 2_000_000, 250_000), sleeve("Macro V3", ["TLT"], 1_000_000, 650_000)]
    if candidate is not None:
        sleeves.append(sleeve("ALPHA-41", symbols, 1_000_000, 25_000))
    rows = []
    for i, day in enumerate(dates):
        actions = []
        if i == 0:
            for name in incumbents:
                actions.extend(
                    [
                        action(name, "ApplyEvidence", evidenceGen=0),
                        action(name, "QualifyPaper"),
                        action(name, "PromoteShadow", killEpoch=0),
                    ]
                )
        observations = [obs(name, value) for name, value in zip(incumbents, baseline[i], strict=True)]
        if candidate is not None:
            observations.append(obs("ALPHA-41", candidate[i]))
            if i == 1:
                actions.append(action("ALPHA-41", "AuthorizeMicroExperiment", killEpoch=0))
        rows.append(
            {
                "sessionDate": str(day),
                "marketAvailable": True,
                "actions": actions,
                "observations": observations,
                "realizedCostMicros": "0",
                "carryReturnMicros": str(round(float(shy[i]) * 1_000_000)),
            }
        )
    return {
        "schemaVersion": "bayn.shadow-compounding-replay.v1",
        "config": {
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
            "decay": {"returnBoundMicros": "200000", "betMicros": "100000", "thresholdMultiplier": "2"},
            "sleeves": sleeves,
        },
        "sessions": rows,
    }


def warmup_reference_adv(bars: np.ndarray) -> tuple[float, int]:
    dollars = bars[..., 3] * bars[..., 4]
    observed = np.isfinite(dollars).any(axis=0)
    if not observed.any():
        raise ValueError("No warmup observations for the formal liquidity scenario")
    reference = float(np.quantile(np.nanmedian(dollars[:, observed], axis=0), 0.10))
    if not math.isfinite(reference) or reference <= 0:
        raise ValueError("Warmup observations do not support a positive reference ADV")
    # Pre-IPO names remain in the cohort; they cannot provide historical volume they did not have.
    return reference, int(observed.sum())


def evaluate(inputs: Path, gpu: Path, registration: Path, output: Path) -> dict:
    output.mkdir(mode=0o700)
    evidence = json.loads((gpu / "sweep.json").read_bytes())
    manifest = evidence["input_manifest"]
    panel = read_panel(inputs / "panel.npz", manifest["panel_sha256"])
    paths_file = gpu / "paths.npz"
    digest = sha256_file(paths_file)
    if (
        evidence["sealed_looks"] != 0
        or evidence["compute"]["cpu_training_or_sweep_fallback"]
        or evidence["transport"]["runtimes_after_cleanup"] != []
        or evidence["artifact_sha256"]["paths.npz"] != digest
    ):
        raise ValueError("Formal calls require readback-verified zero-holdout CUDA paths")
    dates = panel["dates"][WARMUP:]
    with np.load(paths_file, allow_pickle=False) as paths:
        returns, carry, turnover = paths["returns"], paths["carry"], paths["daily_turnover"]
        if (
            not np.array_equal(paths["dates"], dates)
            or not np.array_equal(paths["symbols"], panel["symbols"])
            or paths["arms"].tolist() != list(LABELS)
            or returns.shape != (len(dates), len(LABELS), len(COSTS))
            or carry.shape != dates.shape
            or not np.isfinite(carry).all()
            or not np.isfinite(returns).all()
        ):
            raise ValueError("ALPHA-41 formal calendar, roster, arm order or return path mismatch")
    registry = registration / "registry.json"
    (record,) = json.loads(registry.read_bytes())["records"]
    born = json.loads((registration / "birth.json").read_bytes())["born_at"]
    cohort = record["cohort"]
    if cohort["cohortId"] != COHORT or tuple(cohort["memberIds"]) != IDS or record["committedAt"] >= born:
        raise ValueError("Expected the twelve preregistered ALPHA-41 candidates")

    reference_adv, observed_adv_symbols = warmup_reference_adv(panel["bars"][:WARMUP])
    scenario = {"oneWaySlippageBps": 5, "impactCoeffBps": 10, "targetAumUsd": 250_000, "referenceAdvUsd": reference_adv}
    family = returns[..., COSTS.index(0)].T
    baseline = panel["baseline"][WARMUP:]
    symbols = panel["symbols"].tolist()
    dispositions = {}
    for i, label in enumerate(LABELS):
        candidate_id = IDS[i]
        control = TRIALS[i].control
        birth = {
            "schemaVersion": "bayn.recursive-candidate-manifest.v1",
            "candidateId": candidate_id,
            "cohortId": COHORT,
            "cohortDigest": record["cohortDigest"],
            "generation": 1,
            "family": "fundamental-xbrl",
            "universe": symbols,
            "parameters": {
                # Required manifest fields are formal scenario metadata, not live order instructions.
                "lookbackSessions": control.cadence,
                "bandMultiplierBps": 10_000,
                "rebalanceDeadbandBps": round(control.deadband * 10_000),
                "stopAtrMultipleBps": 1,
                "collarFloorBps": 1,
                "collarCapBps": 1,
                "volTargetBps": round(control.annual_vol * 10_000),
            },
            **scenario,
            "cohortAlphaNumerator": cohort["alphaNumerator"],
            "cohortAlphaDenominator": cohort["alphaDenominator"],
            "bornAt": born,
            "evaluationMode": "retrospective-only",
        }
        request = output / f"{candidate_id}.input.json"
        save(
            request,
            {
                "manifest": birth,
                "registeredCohort": cohort,
                **discovery_paths(family, turnover, i),
                "incumbentSleeveReturns": baseline.T.tolist(),
                "incumbentPortfolioReturns": baseline.mean(axis=1).tolist(),
                "totalTrialsEvaluated": len(LABELS),
                "cpcvDesign": {"testGroups": 3, "purgeBars": PURGE, "embargoBars": EMBARGO},
            },
        )
        raw = cli(RECURSIVE, request, "--registry", registry)
        (output / f"{candidate_id}.json").write_bytes(raw)
        dispositions[label] = json.loads(raw)

    shy_marks = panel["shy"][WARMUP - 1 :, 1]
    shy_returns = shy_marks[1:] / shy_marks[:-1] - 1
    reports = {}
    for mode, series in (("control", None), ("treatment", carry)):
        request = output / f"allocator-{mode}.input.json"
        save(request, shadow_input(dates, baseline, shy_returns, symbols, series))
        raw = cli(ALLOCATOR, "--input", request)
        (output / f"allocator-{mode}.json").write_bytes(raw)
        reports[mode] = json.loads(raw)["snapshots"]
    control, treatment = reports["control"], reports["treatment"]
    if len(control) != len(dates) or len(treatment) != len(dates):
        raise ValueError("Formal shadow did not replay the full evaluated calendar")
    w0, w1 = (int(rows[-1]["closingWealthMicros"]) for rows in (control, treatment))
    lift = math.log1p((w1 - w0) / w0)
    summary = {
        "schema": "bayn.alpha41.formal-evidence.v1",
        "source_commit": manifest["source_commit"],
        "formal_adapter_sha256": sha256_file(Path(__file__)),
        "checkpoint_sha256": digest,
        "registry_sha256": sha256_file(registry),
        "cohort_digest": record["cohortDigest"],
        "recursive": {
            "scenario": scenario,
            "warmup_symbols_with_adv": observed_adv_symbols,
            "outcomes": dispositions,
            "prospective_observations_supplied": False,
        },
        "shadow": {
            "selected": PRIMARY,
            "sessions": len(dates),
            "control_terminal_wealth_micros": str(w0),
            "treatment_terminal_wealth_micros": str(w1),
            "candidate_allocated_sessions": sum(
                int(row["openingPlan"]["experimentWeightMicros"]) > 0 for row in treatment
            ),
            "marginal_log_growth": lift,
            "marginal_annual_log_growth_bp": lift * 252 / len(dates) * 10_000,
            "grants_live_capital_authority": False,
        },
    }
    save(output / "formal.json", summary)
    return {"cohort_digest": summary["cohort_digest"], "shadow": summary["shadow"]}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    sp = parser.add_subparsers(dest="command", required=True)
    sp.add_parser("register").add_argument("destination", type=Path)
    execution = sp.add_parser("evaluate")
    for name in ("inputs", "gpu", "registration", "destination"):
        execution.add_argument(name, type=Path)
    args = parser.parse_args()
    if args.command == "register":
        result = register(args.destination.resolve())
    else:
        result = evaluate(*(getattr(args, name).resolve() for name in ("inputs", "gpu", "registration", "destination")))
    print(json.dumps(result, indent=2, allow_nan=False))
