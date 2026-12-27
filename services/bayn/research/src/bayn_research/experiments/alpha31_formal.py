"""Use the existing TypeScript recursive and shadow CLIs; keep daily paths private."""

from __future__ import annotations

import json
import math
import subprocess
from collections.abc import Mapping
from datetime import UTC, datetime, timedelta
from pathlib import Path

import numpy as np

from bayn_research.data.etf_regime import ETFS, SECTORS
from bayn_research.experiments.discovery import opening_paths
from bayn_research.experiments.ledger import canonical_json_dumps
from bayn_research.models.alpha31_etf_vol_dispersion import A_DEADBAND, B_HOLDINGS, SHY, TRIALS
from bayn_research.playground.dev_pack import ROOT, check_dates
from bayn_research.validation.portfolio import PortfolioPath

DISCOVERY_FEES = (0, 5, 10)

SCALE = 1_000_000
EXPERIMENT = 25_000
# Actual static ownership sets cannot even promote both incumbents in one inventory.
B0_SYMBOLS = ("QQQ", "SMH")
MACRO_SYMBOLS = tuple(s for s in ETFS if s != "TIP")
INCUMBENTS = ("B0", "Macro V3")
SHADOW_CLI = ROOT.parent / "tools" / "run-meta-allocator-shadow.ts"
RECURSIVE_CLI = ROOT.parent / "tools" / "run-recursive-discovery.ts"


def _write(path: Path, value: object) -> None:
    with path.open("x", encoding="utf-8") as handle:
        handle.write(canonical_json_dumps(value) + "\n")


def _run(command: Path, *arguments: str | Path) -> dict:
    completed = subprocess.run(
        ["bun", str(command), *map(str, arguments)], cwd=ROOT.parents[2], check=True, capture_output=True, text=True
    )
    return json.loads(completed.stdout)


def _micros(value: float) -> str:
    return str(round(SCALE * value))


def carry_returns(bars: np.ndarray) -> np.ndarray:
    shy = bars[:, SHY, 3]
    if not np.isfinite(shy).all() or (shy <= 0).any():
        raise ValueError("SHY requires a complete carry reference")
    return np.r_[0.0, shy[1:] / shy[:-1] - 1]


def holdings(trial: str) -> tuple[str, ...]:
    return (*SECTORS, "SHY") if trial.startswith("31a-") else B_HOLDINGS


def _shadow_payload(
    dates: np.ndarray,
    baseline: np.ndarray,
    carry: np.ndarray,
    candidate: tuple[str, np.ndarray] | None,
    *,
    actual_ownership: bool,
) -> dict:
    check_dates(dates)
    ids = INCUMBENTS if candidate is None else (*INCUMBENTS, candidate[0])
    series = baseline if candidate is None else np.column_stack((baseline, candidate[1]))
    if series.shape != (len(dates), len(ids)) or not np.isfinite(series).all() or (series <= -1).any():
        raise ValueError("unaligned or invalid shadow returns")
    if carry.shape != (len(dates),) or not np.isfinite(carry).all() or (carry <= -1).any():
        raise ValueError("unaligned or invalid SHY carry")
    # Returns-only attribution uses one real representative Macro symbol in a separate inventory.
    macro = MACRO_SYMBOLS if actual_ownership else ("DIA",)
    rosters = (B0_SYMBOLS, macro) if candidate is None else (B0_SYMBOLS, macro, holdings(candidate[0]))
    sleeves = [
        {
            "sleeveId": key,
            "manifestGen": 0,
            "ownedSymbols": roster,
            "initialScoreMicros": str(SCALE),
            "maxWeightMicros": str(500_000 if key in INCUMBENTS else EXPERIMENT),
        }
        for key, roster in zip(ids, rosters, strict=True)
    ]
    config = {
        "initialWealthMicros": "100000000000",
        "initialPeakMicros": "100000000000",
        "maxDrawdownMicros": "150000",
        "maxStepLossMicros": "50000",
        "maxLeverageMicros": str(SCALE),
        "maxStepCostMicros": "1000000",
        "aggregateExperimentCapMicros": "50000",
        "shadowMicroCapMicros": str(EXPERIMENT),
        "floorScoreMicros": "100000",
        "learningRateMicros": "500000",
        "decay": {"returnBoundMicros": "50000", "betMicros": "10000000", "thresholdMultiplier": "2"},
        "sleeves": sleeves,
    }
    actions = [
        {"_tag": tag, "sleeveId": key, **fields}
        for key in INCUMBENTS
        for tag, fields in (
            ("ApplyEvidence", {"evidenceGen": 0}),
            ("QualifyPaper", {}),
            ("PromoteShadow", {"killEpoch": 0}),
        )
    ]
    if candidate is not None:
        actions.append({"_tag": "AuthorizeMicroExperiment", "sleeveId": candidate[0], "killEpoch": 0})
    sessions = [
        {
            "sessionDate": day,
            "actions": actions if t == 0 else [],
            "marketAvailable": True,
            "carryReturnMicros": _micros(shy),
            "realizedCostMicros": "0",
            "observations": [
                {
                    "sleeveId": key,
                    "manifestGen": 0,
                    "hasPendingExposure": False,
                    # Retrospective returns supply no prospective e-process evidence.
                    "decayDiffMicros": "0",
                    "returnMicros": _micros(value),
                }
                for key, value in zip(ids, values, strict=True)
            ],
        }
        for t, (day, shy, values) in enumerate(zip(dates.tolist(), carry, series, strict=True))
    ]
    return {"schemaVersion": "bayn.shadow-compounding-replay.v1", "config": config, "sessions": sessions}


def _shadow(dates, baseline, carry, path, candidate=None) -> dict:
    _write(path, _shadow_payload(dates, baseline, carry, candidate, actual_ownership=False))
    report = _run(SHADOW_CLI, "--input", path)
    if (
        report.get("schemaVersion") != "bayn.shadow-compounding-report.v1"
        or report.get("grantsLiveCapitalAuthority") is not False
        or [row["sessionDate"] for row in report["snapshots"]] != dates.tolist()
    ):
        raise ValueError("unexpected formal shadow receipt")
    return report


def incumbent_projection(dates: np.ndarray, bars: np.ndarray, baseline: np.ndarray, work: Path) -> np.ndarray:
    carry = carry_returns(bars)
    report = _shadow(dates, baseline, carry, work / "shadow-incumbent-input.json")
    _write(work / "shadow-incumbent.json", report)
    rows = []
    for t, snapshot in enumerate(report["snapshots"]):
        plan = snapshot["openingPlan"]
        cap = int(plan["effectiveCapMicros"])
        mixed = int(plan["residualCarryWeightMicros"]) * float(_micros(carry[t]))
        for sleeve, value in zip(INCUMBENTS, baseline[t], strict=True):
            weight = next((int(row["weightMicros"]) for row in plan["sleeveWeights"] if row["sleeveId"] == sleeve), 0)
            mixed += weight * float(_micros(value))
        rows.append(
            (int(snapshot["portfolioReturnMicros"]) / SCALE, min(EXPERIMENT, cap) / SCALE, mixed / max(cap, 1) / SCALE)
        )
    return np.asarray(rows)


def shadow_lift(
    dates: np.ndarray, baseline: np.ndarray, bars: np.ndarray, candidates: Mapping[str, np.ndarray], work: Path
) -> dict:
    carry = carry_returns(bars)
    actual_path = work / "shadow-actual-rosters-input.json"
    _write(actual_path, _shadow_payload(dates, baseline, carry, None, actual_ownership=True))
    try:
        _run(SHADOW_CLI, "--input", actual_path)
    except subprocess.CalledProcessError as error:
        rejection = error.stderr.strip()
        if "already owned by" not in rejection:
            raise
    else:
        raise ValueError("expected the advisor to reject overlapping incumbent ownership")
    incumbent = json.loads((work / "shadow-incumbent.json").read_bytes())
    snapshots = incumbent["snapshots"]
    incumbent_wealth = int(snapshots[-1]["closingWealthMicros"])
    if [row["sessionDate"] for row in snapshots] != dates.tolist() or incumbent_wealth <= 0:
        raise ValueError("shadow incumbent evidence does not match the admitted calendar")

    def drawdown(report):
        return max(1 - int(row["closingWealthMicros"]) / int(row["closingPeakMicros"]) for row in report["snapshots"])

    incumbent_drawdown = drawdown(incumbent)
    results = {}
    for key, series in candidates.items():
        report = _shadow(dates, baseline, carry, work / f"shadow-{key}-input.json", (key, series))
        _write(work / f"shadow-{key}.json", report)
        wealth = int(report["snapshots"][-1]["closingWealthMicros"])
        if wealth <= 0:
            raise ValueError("non-positive terminal shadow NAV")
        risk = [int(row["openingPlan"]["experimentWeightMicros"]) for row in report["snapshots"]]
        results[key] = {
            "terminal_wealth_micros": str(wealth),
            "marginal_log_growth": math.log1p((wealth - incumbent_wealth) / incumbent_wealth),
            "drawdown_improvement": incumbent_drawdown - drawdown(report),
            "days_with_experiment_weight": sum(weight > 0 for weight in risk),
            "max_experiment_weight_micros": max(risk),
            "barrier_breaches": sum(not row["survivedBarrier"] for row in report["snapshots"]),
            "vs_static_50_50": report["cumulativeLogGrowth"]["advisoryMinusStatic5050"],
        }
    return {
        "grants_live_capital_authority": False,
        "ownership_rejection": rejection,
        "scope": "returns-only attribution with independent inventory labels",
        "incumbent_terminal_wealth_micros": str(incumbent_wealth),
        "incumbent_max_drawdown": incumbent_drawdown,
        "trials": results,
    }


def recursive(dates, baseline, bars, volume, paths: Mapping[str, PortfolioPath], work: Path, commit: str) -> dict:
    check_dates(dates)
    if tuple(paths) != TRIALS or not all(p.returns[0].shape == dates.shape for p in paths.values()):
        raise ValueError("recursive discovery requires every registered trial on the dev calendar")
    committed_at = subprocess.check_output(
        ["git", "show", "-s", "--format=%cI", commit], cwd=ROOT.parents[2], text=True
    ).strip()
    registered_at = datetime.fromisoformat(committed_at).astimezone(UTC)
    cohort = {
        "cohortId": "alpha-31-etf-vol-dispersion-dev-v1",
        "memberIds": list(TRIALS),
        "alphaNumerator": 1,
        "alphaDenominator": 40,
    }
    cohort_path, registry = work / "cohort.json", work / "registry.json"
    _write(
        cohort_path,
        {"cohort": cohort, "committedAt": registered_at.isoformat(timespec="milliseconds").replace("+00:00", "Z")},
    )
    _run(RECURSIVE_CLI, "--register-cohort", cohort_path, registry)
    [record] = json.loads(registry.read_bytes())["records"]
    adv = np.nanmedian(bars[..., 3] * volume, axis=0)
    results = {}
    for i, key in enumerate(TRIALS):
        universe = holdings(key)
        reference_adv = min(float(adv[ETFS.index(s)]) for s in universe)
        manifest = {
            "schemaVersion": "bayn.recursive-candidate-manifest.v1",
            "candidateId": key,
            "cohortId": cohort["cohortId"],
            "cohortDigest": record["cohortDigest"],
            "generation": 1,
            "family": "volatility-managed-trend",
            "universe": universe,
            # Required by the generic manifest; stops and caps here are metadata, not a second rule.
            "parameters": {
                "lookbackSessions": 252,
                "bandMultiplierBps": 10_000,
                "rebalanceDeadbandBps": round(A_DEADBAND * 10_000) if key.startswith("31a-") else 1,
                "stopAtrMultipleBps": 15_000,
                "collarFloorBps": 50,
                "collarCapBps": 150,
                "volTargetBps": 1_500,
            },
            "oneWaySlippageBps": 5,
            "impactCoeffBps": 15,
            "targetAumUsd": 250_000,
            "referenceAdvUsd": reference_adv,
            "cohortAlphaNumerator": 1,
            "cohortAlphaDenominator": 40,
            "bornAt": (registered_at + timedelta(seconds=1)).isoformat(timespec="milliseconds").replace("+00:00", "Z"),
        }
        payload = {
            "manifest": manifest,
            "registeredCohort": cohort,
            "cpcvDesign": {"testGroups": 3, "purgeBars": 20, "embargoBars": 5},
            **opening_paths(list(paths.values()), DISCOVERY_FEES, i),
            "incumbentSleeveReturns": baseline.T.tolist(),
            "incumbentPortfolioReturns": baseline.mean(axis=1).tolist(),
            "totalTrialsEvaluated": len(TRIALS),
        }
        path = work / f"recursive-{key}-input.json"
        _write(path, payload)
        results[key] = _run(RECURSIVE_CLI, path, "--registry", registry)
    return {"cohort": record, "development_sessions": len(dates), "candidates": results}
