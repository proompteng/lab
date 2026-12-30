"""Evaluate the ALPHA-35 CUDA checkpoint through the two unchanged formal CLIs."""

from __future__ import annotations

import argparse
import datetime as dt
import json
import math
import subprocess
from pathlib import Path

import numpy as np

from bayn_research.experiments.alpha35_eval import COSTS, EMBARGO, LABELS, PRIMARY, PURGE, TRIALS, load_panel
from bayn_research.experiments.alpha35_worker import evidence_bytes
from bayn_research.experiments.discovery import discovery_paths
from bayn_research.experiments.run_alpha35 import read_equities
from bayn_research.playground.dev_pack import ROOT, open_pack, sha256_file

COHORT = "alpha35-dev-research"
CID = tuple(f"ALPHA-35-{i + 1:02}" for i in range(len(LABELS)))
FORMAL_RECURSIVE = "tools/run-recursive-discovery.ts"
FORMAL_SHADOW = "tools/run-meta-allocator-shadow.ts"


def _now() -> str:
    return dt.datetime.now(dt.UTC).isoformat(timespec="milliseconds").replace("+00:00", "Z")


def _write(path: Path, value: dict) -> None:
    with path.open("xb") as stream:
        stream.write(evidence_bytes(value))


def registry(directory: Path) -> dict:
    directory.mkdir(mode=0o700)
    request = directory / "cohort.json"
    file = directory / "registry.json"
    _write(
        request,
        {
            "cohort": {"cohortId": COHORT, "memberIds": CID, "alphaNumerator": 1, "alphaDenominator": 40},
            "committedAt": _now(),
            "lifetimeAlphaNumerator": 1,
            "lifetimeAlphaDenominator": 40,
        },
    )
    raw = subprocess.check_output(
        ["bun", "--no-install", FORMAL_RECURSIVE, "--register-cohort", str(request), str(file)], cwd=ROOT.parent
    )
    born_at = _now()
    if born_at <= json.loads(raw)["committedAt"]:
        raise ValueError("Birth must follow cohort registration")
    _write(directory / "birth.json", {"born_at": born_at})
    return {"registry_sha256": sha256_file(file), "registered": json.loads(raw)}


def _obs(name, value) -> dict:
    micros = str(round(float(value) * 1_000_000))
    return {
        "sleeveId": name,
        "manifestGen": 0,
        "returnMicros": micros,
        "decayDiffMicros": micros,
        "hasPendingExposure": False,
    }


def shadow_input(dates, baseline, carry, symbols, candidate=None) -> dict:
    def sleeve(name, ownership, score, cap):
        return {
            "sleeveId": name,
            "ownedSymbols": ownership,
            "initialScoreMicros": score,
            "maxWeightMicros": cap,
            "manifestGen": 0,
        }

    # Ownership markers partition notional sleeves, not the underlying ETF holdings of either comparator.
    sleeves = [
        sleeve("B0", ["QQQ", "SMH"], "2000000", "250000"),
        sleeve("Macro V3", ["TLT"], "1000000", "650000"),
    ]
    if candidate is not None:
        sleeves.append(sleeve("ALPHA-35", symbols, "1000000", "25000"))
    sessions = []
    for index, (day, (b0, macro), shy) in enumerate(zip(dates, baseline, carry, strict=True)):
        actions = []
        if index == 0:
            for name in ("B0", "Macro V3"):
                actions.extend(
                    [
                        {"_tag": "ApplyEvidence", "sleeveId": name, "evidenceGen": 0},
                        {"_tag": "QualifyPaper", "sleeveId": name},
                        {"_tag": "PromoteShadow", "sleeveId": name, "killEpoch": 0},
                    ]
                )
        observations = [_obs("B0", b0), _obs("Macro V3", macro)]
        if candidate is not None:
            observations.append(_obs("ALPHA-35", candidate[index]))
            if index == 253:  # First possible execution after the 252 close-to-close risk warm-up.
                actions.append({"_tag": "AuthorizeMicroExperiment", "sleeveId": "ALPHA-35", "killEpoch": 0})
        sessions.append(
            {
                "sessionDate": str(day),
                "marketAvailable": True,
                "actions": actions,
                "observations": observations,
                "realizedCostMicros": "0",
                "carryReturnMicros": str(round(float(shy) * 1_000_000)),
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
            "decay": {"returnBoundMicros": "200000", "betMicros": "1000000", "thresholdMultiplier": "2"},
            "sleeves": sleeves,
        },
        "sessions": sessions,
    }


def evaluate(pack_path: Path, inputs: Path, outputs: Path, registered: Path, directory: Path) -> dict:
    directory.mkdir(mode=0o700)
    evidence = json.loads((outputs / "evaluation.json").read_bytes())
    pack = open_pack(pack_path, evidence["input_manifest"]["pack_sha256"])
    panel = load_panel(inputs / "panel.npz", evidence["input_manifest"]["panel_sha256"])
    if evidence["sealed_looks"] != 0 or evidence["transport"]["runtimes_after_cleanup"] != []:
        raise ValueError("Expected verified dev-only CUDA evidence")
    checkpoint_path = outputs / "checkpoint.npz"
    checkpoint_sha = sha256_file(checkpoint_path)
    if checkpoint_sha != evidence["files"]["checkpoint.npz"]:
        raise ValueError("ALPHA-35 CUDA checkpoint SHA-256 mismatch")
    with np.load(checkpoint_path, allow_pickle=False) as checkpoint:
        if (
            not np.array_equal(checkpoint["dates"], panel.dates)
            or checkpoint["symbols"].tolist() != list(panel.symbols)
            or checkpoint["base_returns"].shape != (len(panel.dates), len(LABELS), len(COSTS))
        ):
            raise ValueError("CUDA checkpoint does not bind the development calendar and equity roster")
        paths = checkpoint["base_returns"]
        turnover = checkpoint["daily_turnover"]
        carry_paths = checkpoint["shy_carry_returns"]

    (record,) = json.loads((registered / "registry.json").read_bytes())["records"]
    born = json.loads((registered / "birth.json").read_bytes())["born_at"]
    cohort = record["cohort"]
    if tuple(cohort["memberIds"]) != CID or record["committedAt"] >= born:
        raise ValueError("Formal scans require the preregistered twelve-member development cohort")
    data = read_equities(pack)
    if not np.array_equal(panel.dates, data["equity_dates"]) or not np.array_equal(panel.baseline, data["baseline"]):
        raise ValueError("Formal inputs do not match the canonical benchmark tape")
    bars = data["equity_bars"][:, data["stock_mask"]]
    reference_adv = float(np.quantile(np.nanmedian(bars[..., 3] * bars[..., 4], axis=0), 0.10))
    scenario = {"oneWaySlippageBps": 5, "impactCoeffBps": 10, "targetAumUsd": 250_000, "referenceAdvUsd": reference_adv}
    family = paths[..., COSTS.index(0)].T
    outcomes = {}
    for i, (label, candidate_id) in enumerate(zip(LABELS, CID, strict=True)):
        manifest = {
            "schemaVersion": "bayn.recursive-candidate-manifest.v1",
            "candidateId": candidate_id,
            "cohortId": COHORT,
            "cohortDigest": record["cohortDigest"],
            "generation": 1,
            "family": "fundamental-xbrl",
            "universe": panel.symbols,
            # These required fields describe the development scenario, not live exit or order instructions.
            "parameters": {
                "lookbackSessions": TRIALS[i][2],
                "bandMultiplierBps": 10_000,
                "rebalanceDeadbandBps": 1,
                "stopAtrMultipleBps": 1,
                "collarFloorBps": 1,
                "collarCapBps": 1,
                "volTargetBps": 900,
            },
            **scenario,
            "cohortAlphaNumerator": cohort["alphaNumerator"],
            "cohortAlphaDenominator": cohort["alphaDenominator"],
            "bornAt": born,
        }
        path = directory / f"{candidate_id}.input.json"
        _write(
            path,
            {
                "manifest": manifest,
                "registeredCohort": cohort,
                **discovery_paths(family, turnover, i),
                "incumbentSleeveReturns": panel.baseline.T.tolist(),
                "incumbentPortfolioReturns": panel.baseline.mean(axis=1).tolist(),
                "totalTrialsEvaluated": len(LABELS),
                "cpcvDesign": {"testGroups": 3, "purgeBars": PURGE, "embargoBars": EMBARGO},
            },
        )
        raw = subprocess.check_output(
            ["bun", "--no-install", FORMAL_RECURSIVE, str(path), "--registry", str(registered / "registry.json")],
            cwd=ROOT.parent,
        )
        outcomes[label] = json.loads(raw)
        (directory / f"{candidate_id}.json").write_bytes(raw)

    primary = LABELS.index(PRIMARY)
    carry = np.r_[0, panel.shy[1:, 1] / panel.shy[:-1, 1] - 1]
    reports = {}
    for mode, candidate in (("control", None), ("treatment", carry_paths[:, primary])):
        path = directory / f"shadow-{mode}.input.json"
        _write(path, shadow_input(panel.dates, panel.baseline, carry, panel.symbols, candidate))
        raw = subprocess.check_output(["bun", "--no-install", FORMAL_SHADOW, "--input", str(path)], cwd=ROOT.parent)
        (directory / f"shadow-{mode}.json").write_bytes(raw)
        reports[mode] = json.loads(raw)
    control, treatment = (reports[mode]["snapshots"] for mode in ("control", "treatment"))
    if len(control) != len(panel.dates) or len(treatment) != len(panel.dates):
        raise ValueError("Formal shadow lost development sessions")
    control_micros = int(control[-1]["closingWealthMicros"])
    treatment_micros = int(treatment[-1]["closingWealthMicros"])
    log_lift = math.log1p((treatment_micros - control_micros) / control_micros)
    summary = {
        "source_commit": evidence["input_manifest"]["source_commit"],
        "checkpoint_sha256": checkpoint_sha,
        "registry_sha256": sha256_file(registered / "registry.json"),
        "cohort_digest": record["cohortDigest"],
        "recursive": {"scenario": scenario, "outcomes": outcomes},
        "shadow": {
            "selected": PRIMARY,
            "sessions": len(control),
            "control_terminal_wealth_micros": str(control_micros),
            "treatment_terminal_wealth_micros": str(treatment_micros),
            "candidate_allocated_sessions": sum(
                int(row["openingPlan"]["experimentWeightMicros"]) > 0 for row in treatment
            ),
            "marginal_log_growth": log_lift,
            "marginal_annual_log_growth_bp": log_lift * 252 / len(panel.dates) * 10_000,
            "grants_live_capital_authority": False,
        },
    }
    _write(directory / "formal-eval.json", summary)
    return {"cohort_digest": summary["cohort_digest"], "shadow": summary["shadow"]}


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    sub = parser.add_subparsers(dest="command", required=True)
    prep = sub.add_parser("register")
    prep.add_argument("directory", type=Path)
    formal = sub.add_parser("evaluate")
    for name in ("pack", "inputs", "outputs", "registered", "destination"):
        formal.add_argument(name, type=Path)
    args = parser.parse_args()
    if args.command == "register":
        summary = registry(args.directory.resolve())
    else:
        summary = evaluate(args.pack, args.inputs, args.outputs, args.registered.resolve(), args.destination.resolve())
    print(json.dumps(summary, indent=2))


if __name__ == "__main__":
    main()
