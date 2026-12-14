"""Run the formal recursive and matched shadow allocator development diagnostics for ALPHA-33."""

from __future__ import annotations

import argparse
import hashlib
import json
import subprocess
from datetime import UTC, datetime
from decimal import Decimal, localcontext
from pathlib import Path

import numpy as np

from bayn_research.experiments import alpha33_supply_chain_leadlag_gpu as model
from bayn_research.experiments import alpha33_workload as work
from bayn_research.experiments.run_alpha33 import REGISTRATION, ROOT, read_registration, write_json
from bayn_research.playground.dev_pack import sha256_file
from bayn_research.validation.portfolio import OpeningReplay

INCUMBENTS = ("B0", "Macro V3")
CANDIDATE = "ALPHA-33"


def run_ts(tool: str, *args: Path | str) -> subprocess.CompletedProcess:
    return subprocess.run(
        ["bun", "--no-install", f"services/bayn/tools/{tool}.ts", *map(str, args)],
        cwd=ROOT,
        capture_output=True,
        check=False,
    )


def checked_output(result: subprocess.CompletedProcess, filename: Path) -> dict:
    if result.returncode:
        raise RuntimeError(result.stderr.decode())
    with filename.open("xb") as handle:
        handle.write(result.stdout)
    return json.loads(result.stdout)


def recursive(
    registration: dict, canonical: dict, returns_at_zero_bps: np.ndarray, base: np.ndarray, output: Path
) -> dict:
    formal = registration["formal"]
    cohort = formal["cohort"]
    registry_path = output / "registry.json"
    committed_path = output / "cohort-commit.json"
    if not registry_path.exists():
        proposal = output / "cohort.json"
        write_json(proposal, {"cohort": cohort, "committedAt": formal["cohort_committed_at"]})
        checked_output(
            run_ts("run-recursive-discovery", "--register-cohort", proposal, registry_path),
            committed_path,
        )
    prereg_commit = canonical["git_commit"]
    birth_seconds = int(
        subprocess.check_output(["git", "show", "-s", "--format=%ct", prereg_commit], cwd=ROOT, text=True)
    )
    born = datetime.fromtimestamp(birth_seconds, UTC).isoformat(timespec="milliseconds").replace("+00:00", "Z")
    committed = json.loads(committed_path.read_bytes())
    if committed["committedAt"] >= born or committed["cohort"] != cohort:
        raise ValueError("formal cohort must match the preregistration and precede the frozen strategy commit")
    signal, cadence, neutrality = model.GRID[model.PRIMARY]
    birth = {
        "schemaVersion": "bayn.recursive-candidate-manifest.v1",
        "candidateId": model.PRIMARY,
        "cohortId": cohort["cohortId"],
        "cohortDigest": committed["cohortDigest"],
        "generation": 1,
        "family": "cross-firm-spillover",
        "universe": list(model.SYMBOLS),
        "parameters": {
            "signal": signal,
            "neutrality": neutrality,
            "refitEverySessions": cadence,
            "registrationSha256": sha256_file(REGISTRATION),
            "strategySourceSha256": registration["strategy_sha256"],
            "packSha256": registration["data"]["pack_sha256"],
        },
        "oneWaySlippageBps": formal["one_way_slippage_bps"],
        "impactCoeffBps": formal["impact_coefficient_bps"],
        "targetAumUsd": formal["target_aum_usd"],
        "referenceAdvUsd": registration["data"]["reference_adv_usd"],
        "cohortAlphaNumerator": cohort["alphaNumerator"],
        "cohortAlphaDenominator": cohort["alphaDenominator"],
        "bornAt": born,
    }
    inputs = {
        "manifest": birth,
        "registeredCohort": cohort,
        # The recursive model imposes its own costs. Zero-bp replay still includes actual short borrow.
        "candidateReturns": returns_at_zero_bps[work.PRIMARY_INDEX].tolist(),
        "familyReturnMatrix": returns_at_zero_bps.tolist(),
        "incumbentSleeveReturns": base.T.tolist(),
        "incumbentPortfolioReturns": base.mean(axis=1).tolist(),
        "totalTrialsEvaluated": len(work.TRIAL_IDS),
        "cpcvDesign": {"testGroups": work.TEST_GROUPS, "purgeBars": work.PURGE, "embargoBars": work.EMBARGO},
        # All rows are pre-birth development history, not prospective selector observations.
    }
    path = output / "recursive-input.json"
    write_json(path, inputs)
    return checked_output(
        run_ts("run-recursive-discovery", path, "--registry", registry_path), output / "recursive.json"
    )


def shadow_replay(dates, base, candidate, config, *, treatment: bool) -> dict:
    # Both incumbents can hold QQQ and SMH. These are virtual sleeve-return identifiers, not actual inventory.
    sleeves = (*INCUMBENTS, CANDIDATE)
    instruments = ("BAYN.B0", "BAYN.MACROV3", "BAYN.ALPHA33")
    scores = (*config["incumbent_initial_scores_micros"], config["candidate_initial_score_micros"])
    caps = (*config["incumbent_max_weights_micros"], config["candidate_max_weight_micros"])
    definitions = [
        {
            "sleeveId": sleeve,
            "manifestGen": 0,
            "ownedSymbols": [instrument],
            "initialScoreMicros": str(score),
            "maxWeightMicros": str(cap),
        }
        for sleeve, instrument, score, cap in zip(sleeves, instruments, scores, caps, strict=True)
    ]
    common = {
        "initialWealthMicros": "100000000000",
        "initialPeakMicros": "100000000000",
        "maxDrawdownMicros": str(config["max_drawdown_micros"]),
        "maxStepLossMicros": str(config["max_step_loss_micros"]),
        "maxLeverageMicros": str(config["max_leverage_micros"]),
        "maxStepCostMicros": str(config["max_step_cost_micros"]),
        "aggregateExperimentCapMicros": str(config["aggregate_experiment_cap_micros"]),
        "shadowMicroCapMicros": str(config["candidate_max_weight_micros"]),
        "floorScoreMicros": str(config["floor_score_micros"]),
        "learningRateMicros": str(config["learning_rate_micros"]),
        "decay": {
            "returnBoundMicros": str(config["decay_return_bound_micros"]),
            "betMicros": str(config["decay_bet_micros"]),
            "thresholdMultiplier": str(config["decay_threshold_multiplier"]),
        },
        "sleeves": definitions,
    }
    sessions = []
    for i, session in enumerate(dates):
        actions = []
        if i == 0:
            for sleeve in INCUMBENTS:
                actions.extend(
                    [
                        {"_tag": "ApplyEvidence", "sleeveId": sleeve, "evidenceGen": 0},
                        {"_tag": "QualifyPaper", "sleeveId": sleeve},
                        {"_tag": "PromoteShadow", "sleeveId": sleeve, "killEpoch": 0},
                    ]
                )
        if treatment and i == model.WARMUP + 1:
            actions.append({"_tag": "AuthorizeMicroExperiment", "sleeveId": CANDIDATE, "killEpoch": 0})
        raw_returns = (*base[i], candidate[i])
        diffs = (*base[i], candidate[i] - base[i].mean() if i > model.WARMUP else 0.0)
        sessions.append(
            {
                "sessionDate": str(session),
                "actions": actions,
                "marketAvailable": True,
                "carryReturnMicros": "0",  # Matched zero-yield cash; this is not a SHY return replay.
                "realizedCostMicros": "0",  # All sleeve returns include their own observed 5 bp fees.
                "observations": [
                    {
                        "sleeveId": sleeve,
                        "returnMicros": str(round(ret * 1_000_000)),
                        "decayDiffMicros": str(round(diff * 1_000_000)),
                        "manifestGen": 0,
                        "hasPendingExposure": False,
                    }
                    for sleeve, ret, diff in zip(sleeves, raw_returns, diffs, strict=True)
                ],
            }
        )
    return {"schemaVersion": "bayn.shadow-compounding-replay.v1", "config": common, "sessions": sessions}


def _shadow_audit(report: dict, dates: np.ndarray) -> dict:
    snapshots = report["snapshots"]
    if (
        report["schemaVersion"] != "bayn.shadow-compounding-report.v1"
        or report["grantsLiveCapitalAuthority"] is not False
        or [s["sessionDate"] for s in snapshots] != dates.tolist()
    ):
        raise ValueError("shadow report violates the research-only replay contract")
    capital = snapshots[0]["openingWealthMicros"]
    previous = None
    weights = []
    for snapshot in snapshots:
        if (
            snapshot["previousReceiptSha256"] != previous
            or snapshot["openingWealthMicros"] != capital
            or snapshot["grantsLiveCapitalAuthority"] is not False
        ):
            raise ValueError("broken shadow receipt chain")
        capital, previous = snapshot["closingWealthMicros"], snapshot["sha256"]
        allocations = snapshot["openingPlan"]["sleeveWeights"]
        weights.append(next((int(row["weightMicros"]) for row in allocations if row["sleeveId"] == CANDIDATE), 0))
    last = snapshots[-1]
    candidate = next(row for row in last["sleeves"] if row["sleeveId"] == CANDIDATE)
    return {
        "closing_wealth_micros": capital,
        "last_receipt_sha256": previous,
        "candidate_funded_sessions": sum(w > 0 for w in weights),
        "candidate_max_open_weight_micros": max(weights),
        "candidate_final_lifecycle": candidate["lifecycle"],
        "candidate_final_decay_alarm": candidate["decayAlarm"],
        "barrier_premises_met_sessions": sum(s["barrierPremisesMet"] for s in snapshots),
        "barrier_survived_sessions": sum(s["survivedBarrier"] for s in snapshots),
    }


def shadow(dates, base, candidate, config, output: Path) -> dict:
    paired = {}
    for label, treatment in (("control", False), ("plus-alpha33", True)):
        inputs = shadow_replay(dates, base, candidate, config, treatment=treatment)
        path = output / f"shadow-{label}-input.json"
        write_json(path, inputs)
        report = checked_output(run_ts("run-meta-allocator-shadow", "--input", path), output / f"shadow-{label}.json")
        paired[label] = _shadow_audit(report, dates)

    # Verify the inference boundary against the actual ownership gate, not only virtual identifiers.
    ownership = shadow_replay(dates[:1], base[:1], candidate[:1], config, treatment=False)
    ownership["config"]["sleeves"][0]["ownedSymbols"] = ["QQQ", "SMH"]
    ownership["config"]["sleeves"][1]["ownedSymbols"] = ["QQQ", "SMH"]
    path = output / "shadow-overlap-input.json"
    write_json(path, ownership)
    rejection = run_ts("run-meta-allocator-shadow", "--input", path)
    if rejection.returncode == 0 or "Symbol QQQ already owned by B0" not in rejection.stderr.decode():
        raise ValueError("shadow allocator did not reject the known incumbent QQQ overlap")

    control, treated = paired["control"], paired["plus-alpha33"]
    if (
        control["candidate_max_open_weight_micros"] != 0
        or not 0 < treated["candidate_max_open_weight_micros"] <= config["candidate_max_weight_micros"]
    ):
        raise ValueError("the paired shadow runs did not isolate the registered micro-allocation")
    num, den = treated["closing_wealth_micros"], control["closing_wealth_micros"]
    with localcontext() as ctx:
        ctx.prec = 50
        delta = (Decimal(num) / Decimal(den)).ln()
        annual_log_bps = delta * 252 * 10_000 / len(dates)
    return {
        "mode": "virtual sleeve returns, zero-yield carry; literal incumbent QQQ overlap rejected",
        "control": control,
        "plus-alpha33": treated,
        "exact_wealth_ratio": {"numerator_micros": num, "denominator_micros": den},
        "cumulative_log_growth_lift": str(delta),
        "annualized_log_growth_lift_bps": str(annual_log_bps),
        "grants_live_capital_authority": False,
    }


def execute(equities: Path, canonical_path: Path, output: Path) -> dict:
    registration = read_registration(equities)
    canonical = json.loads(canonical_path.read_bytes())
    prereg = canonical["preregistration"]
    if (
        canonical["experiment_id"] != "ALPHA-33"
        or canonical["verdict"] != "NO_PROMOTION"
        or canonical["max_date"] != model.LAST
        or canonical["pack_kind"] != "archive"
        or prereg["pack_sha256"] != registration["data"]["pack_sha256"]
        or prereg["strategy_sha256"] != registration["strategy_sha256"]
        or prereg["symbols"] != list(model.SYMBOLS)
        or prereg["selected"] != model.PRIMARY
        or sorted(prereg["trial_path_sha256"]) != registration["trial_ids"]
        or prereg["cpcv_test_groups"] != work.TEST_GROUPS
        or prereg["phase_period"] != model.GRID[model.PRIMARY][1]
        or prereg["cost_bps"] != registration["fixed"]["cost_bps"]
        or not prereg.get("missing_quote_policy")
    ):
        raise ValueError("formal replay requires the exact registered canonical development evaluation")
    dates, symbols, bars, base = work.read_equities(equities)
    groups = model.sector_columns(symbols)
    panel = model.features(bars, groups)
    train = np.ones(len(dates), dtype=bool)
    tape = OpeningReplay(dates, bars[..., :4])
    graphs = {cadence: model.fit_graph(panel, train, cadence, "cpu") for cadence in (10, 21)}
    family = work.family(tape, panel, groups, graphs, (0, 5))
    weights, mask = family.selected
    path_sha = hashlib.sha256(weights.tobytes() + mask.tobytes()).hexdigest()
    if path_sha != prereg["trial_path_sha256"][model.PRIMARY]:
        raise ValueError("formal input failed to reproduce the canonical target path")
    formal = recursive(registration, canonical, family.returns[0], base, output)
    selected = family.returns[1, work.PRIMARY_INDEX]
    if abs((work.annualized_sharpe(selected) or 0) - canonical["cost_surface"]["5"]["sharpe"]) > 1e-12:
        raise ValueError("formal shadow inputs disagree with canonical net 5 bp path")
    rtx_gap = (dates >= "2020-03-31") & (dates < "2020-04-06")
    orders = tape.run(
        weights,
        (5,),
        annual_borrow=work.BORROW,
        long_only=None,
        rebalance_mask=mask,
        defer_unquoted=True,
        record_order_units=True,
    )
    if orders.order_units is None:
        raise ValueError("execution audit did not return shares")
    rtx = symbols.index("RTX")
    stale_during_gap = rtx_gap & orders.stale_holding_days[0]
    if np.any(orders.order_units[0, rtx_gap, rtx] != 0) or np.any(orders.order_units[0, stale_during_gap] != 0):
        raise ValueError("the selected book traded through an unquoted RTX holding")
    return {
        "recursive_verdict": formal["verdict"],
        "canonical_weights_sha256": path_sha,
        "shadow": shadow(dates, base, selected, registration["shadow"], output),
        "rtx_quote_gap": {
            "sessions": dates[rtx_gap].tolist(),
            "stale_hold_sessions": int(orders.stale_holding_days[0, rtx_gap].sum()),
            "rebalance_requests": [str(dates[i + 1]) for i in np.flatnonzero(mask[:-1] & rtx_gap[1:])],
            "rtx_orders_during_gap": 0,
            "portfolio_orders_on_stale_days_during_gap": 0,
        },
    }


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("equities", type=Path)
    parser.add_argument("canonical", type=Path)
    parser.add_argument("output", type=Path)
    args = parser.parse_args()
    result = execute(args.equities.resolve(), args.canonical.resolve(), args.output.resolve())
    write_json(args.output / "formal-summary.json", result)


if __name__ == "__main__":
    main()
