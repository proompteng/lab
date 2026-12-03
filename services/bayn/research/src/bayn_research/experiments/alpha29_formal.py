"""Replay the canonical ALPHA-29 family through Bayn's formal development and shadow runners."""

from __future__ import annotations

import argparse
import hashlib
import json
import subprocess
from datetime import datetime, timedelta
from decimal import Decimal, localcontext
from pathlib import Path
from tempfile import TemporaryDirectory

import numpy as np
import torch

from bayn_research.experiments.alpha29_benchmark import path_sha256
from bayn_research.experiments.alpha29_statarb import (
    CPU_THREADS,
    EXPERIMENT_ID,
    GRID,
    NAME_CAP,
    PRIMARY,
    SYMBOLS,
    VARIANCE_CAP,
    Study,
    check_calendar,
)
from bayn_research.experiments.layout import EXPERIMENTS_DIR, committed_study_bytes
from bayn_research.experiments.ledger import canonical_json_dumps
from bayn_research.experiments.run_alpha29 import SOURCES, equity_panel
from bayn_research.playground.dev_pack import ROOT, open_pack, sha256_file
from bayn_research.playground.evaluate import BORROW, COSTS, EMBARGO, PURGE
from bayn_research.validation.cpcv import ANNUAL_SESSIONS
from bayn_research.validation.portfolio import OpeningReplay, performance

REGISTRY = EXPERIMENTS_DIR / "studies" / "alpha29" / "cohort.json"
INCUMBENTS = ("B0", "Macro V3")
SCALE = 1_000_000


def _shadow_input(dates: np.ndarray, returns: np.ndarray, *, admitted: bool) -> dict:
    check_calendar(dates, full=True)
    if returns.shape != (len(dates), 3) or not np.isfinite(returns).all() or (returns <= -1).any():
        raise ValueError("shadow return streams must be finite and share the development calendar")
    owners = (("B0SLEEVE",), ("MACROV3SLEEVE",), SYMBOLS)
    ids = (*INCUMBENTS, EXPERIMENT_ID)
    streams = np.rint(returns * SCALE).astype(np.int64)
    base = np.rint(returns[:, :2].mean(axis=1) * SCALE).astype(np.int64)
    config = {
        "initialWealthMicros": "100000000000",
        "initialPeakMicros": "100000000000",
        "maxDrawdownMicros": "150000",
        "maxStepLossMicros": "50000",
        "maxLeverageMicros": "1000000",
        "maxStepCostMicros": "1000000",
        "aggregateExperimentCapMicros": "25000",
        "shadowMicroCapMicros": "25000",
        "floorScoreMicros": "100000",
        "learningRateMicros": "500000",
        "decay": {"returnBoundMicros": "100000", "betMicros": "2000000", "thresholdMultiplier": "2"},
        "sleeves": [
            {
                "sleeveId": sleeve_id,
                "manifestGen": 0,
                "ownedSymbols": list(symbols),
                "initialScoreMicros": "1000000",
                "maxWeightMicros": str(cap),
            }
            for sleeve_id, symbols, cap in zip(ids, owners, (500_000, 500_000, 25_000), strict=True)
        ],
    }
    incumbent_actions = [
        action
        for sleeve_id in INCUMBENTS
        for action in (
            {"_tag": "ApplyEvidence", "sleeveId": sleeve_id, "evidenceGen": 0},
            {"_tag": "QualifyPaper", "sleeveId": sleeve_id},
            {"_tag": "PromoteShadow", "sleeveId": sleeve_id, "killEpoch": 0},
        )
    ]
    sessions = []
    for t, day in enumerate(dates):
        actions = incumbent_actions if t == 0 else []
        if admitted and t == PRIMARY.window + 2:
            actions = [{"_tag": "AuthorizeMicroExperiment", "sleeveId": EXPERIMENT_ID, "killEpoch": 0}]
        decay = (*streams[t, :2], streams[t, 2] - base[t])
        sessions.append(
            {
                "sessionDate": str(day),
                "actions": actions,
                "marketAvailable": True,
                "carryReturnMicros": "0",
                "realizedCostMicros": "0",
                "observations": [
                    {
                        "sleeveId": sleeve_id,
                        "returnMicros": str(value),
                        "decayDiffMicros": str(diff),
                        "manifestGen": 0,
                        "hasPendingExposure": False,
                    }
                    for sleeve_id, value, diff in zip(ids, streams[t], decay, strict=True)
                ],
            }
        )
    return {"schemaVersion": "bayn.shadow-compounding-replay.v1", "config": config, "sessions": sessions}


def _shadow_comparison(control: dict, admitted: dict, dates: np.ndarray) -> dict:
    before, after = (report["snapshots"] for report in (control, admitted))
    if any([row["sessionDate"] for row in snapshots] != dates.tolist() for snapshots in (before, after)):
        raise ValueError("shadow counterfactual calendars differ")
    if any(
        a["openingPlan"] != b["openingPlan"] or a["closingWealthMicros"] != b["closingWealthMicros"]
        for a, b in zip(before[: PRIMARY.window + 2], after[: PRIMARY.window + 2], strict=True)
    ):
        raise ValueError("shadow counterfactual changed before candidate admission")
    fraction = []
    for row in after:
        weights = {sleeve["sleeveId"]: int(sleeve["weightMicros"]) for sleeve in row["openingPlan"]["sleeveWeights"]}
        fraction.append(weights.get(EXPERIMENT_ID, 0))
    w0, w1 = (Decimal(rows[-1]["closingWealthMicros"]) for rows in (before, after))
    if min(w0, w1) <= 0 or not any(fraction) or max(fraction) > 25_000:
        raise ValueError("shadow replay needs positive terminal wealth and actual capped candidate allocations")
    with localcontext() as context:
        context.prec = 40
        lift = (w1 / w0).ln()
    return {
        "terminal_wealth_micros_without": str(w0),
        "terminal_wealth_micros_with": str(w1),
        "exact_wealth_ratio": f"{w1}/{w0}",
        "marginal_cumulative_log_growth": str(lift),
        "admitted_weight_sessions": sum(value > 0 for value in fraction),
        "max_candidate_weight_micros": max(fraction),
        "final_candidate_lifecycle": next(
            s["lifecycle"] for s in after[-1]["sleeves"] if s["sleeveId"] == EXPERIMENT_ID
        ),
        "without": control["cumulativeLogGrowth"],
        "with": admitted["cumulativeLogGrowth"],
    }


def _manifest(pack_sha: str, strategy_sha: str, record: dict) -> dict:
    row = record["cohort"]
    born = datetime.fromisoformat(record["committedAt"]) + timedelta(milliseconds=1)
    return {
        "schemaVersion": "bayn.recursive-candidate-manifest.v1",
        "candidateId": EXPERIMENT_ID,
        "cohortId": row["cohortId"],
        "cohortDigest": record["cohortDigest"],
        "generation": 1,
        "family": "equity-residual-pca",
        "universe": list(SYMBOLS),
        "parameters": {
            "lookbackSessions": PRIMARY.window,
            "eigenfactorCount": PRIMARY.k,
            "factorMode": "sector_plus_pca" if PRIMARY.sector_plus else "pca",
            "entryScoreHundredths": int(100 * PRIMARY.entry),
            "strategySourceSha256": strategy_sha,
            "packSha256": pack_sha,
        },
        "oneWaySlippageBps": 5,
        "impactCoeffBps": 10,
        "targetAumUsd": 250_000,
        "referenceAdvUsd": 50_000_000,
        "cohortAlphaNumerator": row["alphaNumerator"],
        "cohortAlphaDenominator": row["alphaDenominator"],
        "bornAt": born.isoformat(timespec="milliseconds").replace("+00:00", "Z"),
    }


def _write_json(path: Path, data: dict) -> None:
    with path.open("x", encoding="utf-8") as stream:
        stream.write(canonical_json_dumps(data) + "\n")


def _bun_result(tool: str, *args: Path | str) -> bytes:
    return subprocess.check_output(["bun", "--no-install", str(ROOT.parent / "tools" / tool), *map(str, args)])


def _risk_summary(weights: np.ndarray, study: Study, trial) -> dict:
    fit = study.fit(trial)
    sector_net = np.column_stack([weights[:, study.sector == sector].sum(axis=1) for sector in np.unique(study.sector)])
    risk = (weights * fit.gk_vol) ** 2
    total = risk.sum(axis=1)
    share = np.divide(risk.max(axis=1), total, out=np.zeros_like(total), where=(total > 0))
    maxima = {
        "gross": float(np.abs(weights).sum(axis=1).max()),
        "absolute_name_weight": float(np.abs(weights).max()),
        "variance_share": float(share.max()),
        "absolute_dollar_net": float(np.abs(weights.sum(axis=1)).max()),
        "absolute_beta_net": float(np.abs((weights * fit.beta).sum(axis=1)).max()),
        "absolute_sector_net": float(np.abs(sector_net).max()),
    }
    if (
        not np.isfinite(list(maxima.values())).all()
        or maxima["gross"] > 1 + 1e-12
        or maxima["absolute_name_weight"] > NAME_CAP + 1e-12
        or maxima["variance_share"] > VARIANCE_CAP + 1e-12
        or max(maxima["absolute_dollar_net"], maxima["absolute_beta_net"], maxima["absolute_sector_net"]) > 1e-10
        or np.any((weights != 0) & ~fit.eligible)
    ):
        raise ValueError(f"{trial.label} violated a target risk or fit-admission constraint")
    return maxima


def run(pack_path: Path, evaluation: Path, output: Path) -> dict:
    if output.exists():
        raise ValueError("formal output directory must be new")
    pack = open_pack(pack_path, pack_path.name)
    dates, bars, baseline = equity_panel(pack)
    canonical = json.loads(evaluation.read_bytes())
    registration = canonical["preregistration"]
    hashes = registration["trial_path_sha256"]
    if (
        pack.manifest["kind"] != "archive"
        or canonical["experiment_id"] != EXPERIMENT_ID
        or registration["pack_sha256"] != pack.sha256
        or registration["selected"] != PRIMARY.label
        or registration["cpcv_test_groups"] != 3
        or registration["missing_quote_policy"] != "defer the whole rebalance to the next fully quoted open"
        or set(hashes) != {trial.label for trial in GRID}
        or not canonical["dev_gates"]["causality"]
    ):
        raise ValueError("expected the exact causal ALPHA-29 canonical evaluation")
    torch.set_num_threads(CPU_THREADS)
    study = Study(bars, device="cpu")
    tape = OpeningReplay(dates, bars)
    family, summary = {}, {}
    eligible = np.zeros(len(SYMBOLS), dtype=bool)
    targeted = eligible.copy()
    selected = None
    for trial in GRID:
        weights, events = study.build(trial)
        if path_sha256((weights, events)) != hashes[trial.label]:
            raise ValueError(f"canonical replay path mismatch: {trial.label}")
        path = tape.run(
            weights, COSTS, annual_borrow=BORROW, long_only=None, rebalance_mask=events, defer_unquoted=True
        )
        family[trial.label] = path.returns[0].tolist()
        if trial == PRIMARY:
            selected = path.returns[COSTS.index(5)]
            for bp, realized in zip(COSTS, path.returns, strict=True):
                if any(
                    value != canonical["cost_surface"][str(bp)][name]
                    for name, value in performance(realized, ANNUAL_SESSIONS).items()
                ):
                    raise ValueError("formal inputs did not reproduce the canonical selected replay")
        eligible |= study.fit(trial).eligible.any(axis=0)
        targeted |= (weights != 0).any(axis=0)
        summary[trial.label] = {
            "5bp_sharpe": performance(path.returns[COSTS.index(5)], ANNUAL_SESSIONS)["sharpe"],
            "10bp_sharpe": performance(path.returns[COSTS.index(10)], ANNUAL_SESSIONS)["sharpe"],
            "nonzero_target_rows": int(np.count_nonzero(weights.any(axis=1))),
            "stale_holding_sessions_5bp": int(path.stale_holding_days[COSTS.index(5)].sum()),
            "risk_maxima": _risk_summary(weights, study, trial),
        }
    if selected is None or not eligible.all():
        raise ValueError("not all ALPHA-29 stocks reached a valid fit or primary is missing")
    src = ROOT / "src" / "bayn_research"
    strategy_files = (ROOT / "scripts" / "alpha29-strategy.py", *(src / rel for rel in SOURCES))
    strategy_binding = {p.relative_to(ROOT).as_posix(): sha256_file(p) for p in strategy_files}
    if strategy_binding["scripts/alpha29-strategy.py"] != registration["strategy_sha256"]:
        raise ValueError("canonical evaluation uses different ALPHA-29 strategy source")
    for path, digest in strategy_binding.items():
        rel = (ROOT / path).relative_to(ROOT.parents[2])
        committed_source = subprocess.check_output(["git", "show", f"{canonical['git_commit']}:{rel}"], cwd=ROOT)
        if hashlib.sha256(committed_source).hexdigest() != digest:
            raise ValueError(f"strategy source changed after canonical evaluation: {rel}")
    strategy_sha = hashlib.sha256(canonical_json_dumps(strategy_binding).encode()).hexdigest()
    committed = committed_study_bytes(canonical["git_commit"], REGISTRY, cwd=ROOT)
    if committed != REGISTRY.read_bytes():
        raise ValueError("formal replay must use the same committed registry as the canonical evaluation")
    record = json.loads(committed)["records"][0]
    discovery = {
        "manifest": _manifest(pack.sha256, strategy_sha, record),
        "registeredCohort": record["cohort"],
        "candidateReturns": family[PRIMARY.label],
        "familyReturnMatrix": list(family.values()),
        "incumbentSleeveReturns": baseline.T.tolist(),
        "incumbentPortfolioReturns": baseline.mean(axis=1).tolist(),
        "totalTrialsEvaluated": len(GRID),
        "cpcvDesign": {"testGroups": 3, "purgeBars": PURGE, "embargoBars": EMBARGO},
    }

    with TemporaryDirectory(prefix="bayn-alpha29-formal-") as directory:
        work = Path(directory)
        request = work / "discovery.json"
        _write_json(request, discovery)
        formal = _bun_result("run-recursive-discovery.ts", request, "--registry", REGISTRY)
        reports = []
        for admitted in (False, True):
            shadow_in = work / f"shadow-{admitted}.json"
            _write_json(shadow_in, _shadow_input(dates, np.column_stack((baseline, selected)), admitted=admitted))
            reports.append(_bun_result("run-meta-allocator-shadow.ts", "--input", shadow_in))
        if any(json.loads(raw)["grantsLiveCapitalAuthority"] is not False for raw in (formal, *reports)):
            raise ValueError("formal replays must not grant capital authority")
        paired = _shadow_comparison(json.loads(reports[0]), json.loads(reports[1]), dates)

    output.mkdir(mode=0o700)
    (output / "recursive-discovery.json").write_bytes(formal)
    for label, raw in zip(("without", "with"), reports, strict=True):
        (output / f"shadow-{label}.json").write_bytes(raw)
    diagnostics = {
        "canonical_sha256": sha256_file(evaluation),
        "pack_sha256": pack.sha256,
        "source_sha256": strategy_binding,
        "sealed_looks": 0,
        "sessions": len(dates),
        "stocks_ever_eligible": int(eligible.sum()),
        "stocks_ever_targeted": int(targeted.sum()),
        "rtx_unquoted_sessions": dates[~tape.quoted[:, SYMBOLS.index("RTX")]].tolist(),
        "trial_summary": summary,
        "shadow": paired,
    }
    _write_json(output / "replay-diagnostics.json", diagnostics)
    return diagnostics


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("pack", type=Path)
    parser.add_argument("evaluation", type=Path)
    parser.add_argument("output", type=Path)
    args = parser.parse_args()
    print(canonical_json_dumps(run(args.pack, args.evaluation, args.output)))
