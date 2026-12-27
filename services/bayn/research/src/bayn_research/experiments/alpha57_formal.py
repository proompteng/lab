"""Verify ALPHA-57 evidence, compare with the registered ALPHA-50 paths and publish private receipts."""

import argparse
import hashlib
import json
import math
import re
from dataclasses import dataclass
from functools import partial
from pathlib import Path

import numpy as np

from bayn_research.experiments.alpha42_formal import register, shadow_input
from bayn_research.experiments.alpha44_formal import (
    formal_replays,
    pooled_daily_turnover,
    read_json,
    run_shadow,
    write_json,
)
from bayn_research.experiments.alpha44_protocol import COSTS
from bayn_research.experiments.alpha49_formal import verify_audit
from bayn_research.experiments.alpha49_protocol import MAX_PBO
from bayn_research.experiments.alpha50_formal import (
    development_gates,
    native_prefix_passes,
    policy_parameters,
    verify_fold_evidence,
    verify_phase_totals,
    verify_primary_surfaces,
)
from bayn_research.experiments.alpha50_protocol import ARMS, LABELS, PRIMARY, PRIMARY_INDEX
from bayn_research.experiments.alpha54_formal import (
    pearson,
    publish_index,
    registered_alpha50_surface,
    verify_admission,
)
from bayn_research.experiments.alpha57_protocol import (
    ALPHA50_CLUSTER_MAX_RETURN_ERROR,
    ALPHA50_INDEX,
    CLUSTERS,
    COHORT,
    CUDA_SCHEMA,
    EXPERIMENT,
    HORIZON,
    MEMBER_IDS,
    POLL_SECONDS,
    WARMUP,
    WIDTH,
    extra_pivots,
)
from bayn_research.experiments.run_alpha57 import ALPHA57
from bayn_research.models.alpha42_features import CADENCE, RESIDUAL_NAMES, RISK_NAMES, TUG_NAMES
from bayn_research.models.alpha42_features import COSTS as FOLD_COSTS
from bayn_research.models.alpha42_features import WARMUP as ALPHA50_WARMUP
from bayn_research.playground.dev_pack import sha256_file
from bayn_research.validation.cpcv import deflated_sharpe_ratio
from bayn_research.validation.portfolio import performance

FIVE = COSTS.index(5)
FEATURE_COUNT = len(RESIDUAL_NAMES + RISK_NAMES + TUG_NAMES)


@dataclass(frozen=True)
class PhaseEvidence:
    arm_zero_fee: np.ndarray
    primary: np.ndarray
    rebuilt_alpha50: np.ndarray
    turnover_5bp: np.ndarray
    matched_turnover: np.ndarray
    cpcv: dict
    all_active: bool
    distinct: bool


def verify_phases(paths, dates, gpu, canonical):
    turnover, all_active = verify_phase_totals(paths, dates)
    zero = paths["phase_zero_primary"]
    primary, family = paths["pooled_primary"], paths["pooled_zero_fee"]
    matched, rebuilt = paths["matched_primary_turnover"], paths["rebuilt_alpha50_5bp"]
    stats, digests = paths["pooled_daily_sharpe"], paths["pooled_5bp_digests"]
    if (
        primary.shape != (len(COSTS), len(dates))
        or zero.shape != primary.shape
        or family.shape != (len(ARMS), len(dates))
        or rebuilt.shape != (len(dates) - (ALPHA50_WARMUP - WARMUP),)
        or any(
            v.dtype != np.float64 or not np.isfinite(v).all() or (v <= -1).any()
            for v in (zero, primary, family, rebuilt)
        )
        or matched.shape != (CADENCE, len(COSTS))
        or not (np.isfinite(matched) & (matched >= 0)).all()
        or stats.shape != (len(FOLD_COSTS), len(ARMS))
        or digests.shape != (len(ARMS),)
        or any(not re.fullmatch(r"[0-9a-f]{64}", digest) for digest in digests)
        or digests[PRIMARY_INDEX] != hashlib.sha256(primary[FIVE].tobytes()).hexdigest()
        or family[PRIMARY_INDEX].tobytes() != primary[COSTS.index(0)].tobytes()
    ):
        raise ValueError("CUDA receipt does not bind the compact phase, fee and comparison evidence")
    verify_primary_surfaces(zero, primary, canonical)
    cpcv = verify_fold_evidence(
        paths, dates, gpu, canonical, audit=partial(verify_audit, warmup=WARMUP, label_sessions=HORIZON)
    )
    metrics = gpu["arm_metrics"]
    if set(metrics) != set(LABELS) or any(set(row) != set(map(str, COSTS)) for row in metrics.values()):
        raise ValueError("missing phase-pooled arm or cost metrics")
    retained = [(metrics[label]["0"], performance(net, 252)) for label, net in zip(LABELS, family, strict=True)] + [
        (metrics[PRIMARY][str(bp)], performance(net, 252)) for bp, net in zip(COSTS, primary, strict=True)
    ]
    for observed, expected in retained:
        if set(observed) != set(expected) or any(
            (other := observed[key]) != value
            and (value is None or other is None or not math.isclose(other, value, abs_tol=1e-12))
            for key, value in expected.items()
        ):
            raise ValueError("arm performance scalars disagree with the exact retained returns")
    for i, bp in enumerate(FOLD_COSTS):
        observed = np.asarray([metrics[label][str(bp)]["sharpe"] for label in LABELS], dtype=float) / math.sqrt(252)
        if not np.allclose(stats[i], observed, rtol=1e-12, atol=1e-12, equal_nan=True):
            raise ValueError("daily Sharpe dispersion disagrees with the phase-pooled arm metrics")
        dispersion = float(stats[i].std(ddof=1)) if np.isfinite(stats[i]).all() else 0.0
        cpcv[str(bp)]["dsr"], _ = deflated_sharpe_ratio(primary[COSTS.index(bp)], len(ARMS), dispersion)
    return PhaseEvidence(
        family,
        primary,
        rebuilt,
        turnover,
        matched.mean(axis=0),
        cpcv,
        all_active,
        len(set(digests)) == len(ARMS),
    )


def shadow_comparison(panel, primary, peer, output):
    """Hold dates, bases, carry and policy parameters fixed across four independent replays."""
    dates = panel.dates[ALPHA50_WARMUP:]
    base = panel.baseline[ALPHA50_WARMUP:]
    shy = panel.shy[ALPHA50_WARMUP:, 3]
    carry = np.r_[0, shy[1:] / shy[:-1] - 1]
    overlay = (("ALPHA-50", peer),)
    scenarios = {
        "matched-control": (None, ()),
        "matched-alpha50": (None, overlay),
        "matched-alpha57": (primary, ()),
        "matched-joint": (primary, overlay),
    }
    terminal, allocations = {}, {}
    for mode, (candidate, additional) in scenarios.items():
        inputs = shadow_input(dates, base, carry, candidate, experiment=EXPERIMENT, additional=additional)
        replay = run_shadow(output, mode, inputs)
        terminal[mode] = int(replay[-1]["closingWealthMicros"])
        allocations[mode] = {
            sleeve["sleeveId"]: sum(
                any(
                    entry["sleeveId"] == sleeve["sleeveId"] and int(entry["weightMicros"]) > 0
                    for entry in row["openingPlan"]["sleeveWeights"]
                )
                for row in replay
            )
            for sleeve in inputs["config"]["sleeves"][2:]
        }
    scale = 252 * 10_000 / len(dates)
    control, alpha50, alpha57, joint = terminal.values()
    return {
        "terminal_wealth_micros": {mode: str(wealth) for mode, wealth in terminal.items()},
        "allocated_sessions": allocations,
        "alpha50_vs_control_bp_per_year": math.log(alpha50 / control) * scale,
        "alpha57_vs_control_bp_per_year": math.log(alpha57 / control) * scale,
        "joint_vs_control_bp_per_year": math.log(joint / control) * scale,
        "alpha57_incremental_over_alpha50_bp_per_year": math.log(joint / alpha50) * scale,
    }


def direct_comparison(panel, phases, gpu, output):
    dates = panel.dates[ALPHA50_WARMUP:]
    peer, peer_turnover, evidence = registered_alpha50_surface(dates)
    primary = phases.primary[:, ALPHA50_WARMUP - WARMUP :]
    costs = {}
    for j, bp in enumerate(COSTS):
        control, treatment = performance(peer[j], 252), performance(primary[j], 252)
        delta = {
            key: None if control[key] is None or treatment[key] is None else treatment[key] - control[key]
            for key in ("sharpe", "maxDrawdown")
        }
        costs[str(bp)] = {
            "alpha50": control | {"turnover": peer_turnover[j]},
            "alpha57": treatment | {"turnover": phases.matched_turnover[j]},
            "alpha57_minus_alpha50": delta | {"turnover": phases.matched_turnover[j] - peer_turnover[j]},
        }
    error = float(np.max(np.abs(phases.rebuilt_alpha50 - peer[FIVE])))
    shares = gpu["matched_cluster_gross_share"]
    if set(shares) != {"alpha50_rebuilt", "alpha57"} or any(
        set(row) != set(CLUSTERS) or any(not 0 <= value <= 1 for value in row.values()) for row in shares.values()
    ):
        raise ValueError("invalid cluster concentration evidence")
    certified = error <= ALPHA50_CLUSTER_MAX_RETURN_ERROR
    return {
        "dates": [str(dates[0]), str(dates[-1])],
        "sessions": len(dates),
        "cost_surface": costs,
        "alpha50_return_index": ALPHA50_INDEX,
        "alpha50_return_evidence": evidence,
        "rho_alpha50_5bp": pearson(primary[FIVE], peer[FIVE]),
        "cluster_gross_share": shares,
        "alpha50_rebuild_max_abs_daily_return_error_5bp": error,
        "cluster_comparison_validated": certified,
        "cluster_alpha57_minus_alpha50": (
            {name: shares["alpha57"][name] - shares["alpha50_rebuilt"][name] for name in CLUSTERS}
            if certified
            else None
        ),
        "shadow": shadow_comparison(panel, primary[FIVE], peer[FIVE], output),
    }


def count_causality(gpu, canonical):
    rows = (gpu, *gpu["extra_causality"], *gpu["folds"])

    def passed(row, key):
        entry = row["causality"][key]
        history = entry["prefix_sha256"]
        return (
            entry["bitwise_prefix"] is True
            and len(history) == 2
            and history[0] == history[1]
            and bool(re.fullmatch(r"[0-9a-f]{64}", history[0]))
        )

    return {
        "canonical_price": sum(row["bitwise_equal_prefix"] for row in canonical["causality"]),
        "native_price_and_spy": sum(passed(row, "future_prices_and_spy") for row in rows),
        "native_original_filings": sum(passed(row, "future_original_filings") for row in rows),
        "precision_price": sum(row["bitwise_prefix"] and row["suffix_changed"] for row in gpu["covariance_probes"]),
        "native_targets_respond": len(rows) == 23 and native_prefix_passes(rows),
    }


def evaluate(market, inputs, cuda, registry, output):
    gpu, canonical, panel = verify_admission(
        market,
        inputs,
        cuda,
        study=ALPHA57,
        schema=CUDA_SCHEMA,
        width=WIDTH,
        feature_count=FEATURE_COUNT,
        filing_pivots=extra_pivots,
    )
    transport = read_json(cuda / "transport.json")
    if (
        gpu["width"] != WIDTH
        or gpu["horizon"] != HORIZON
        or transport["poll_seconds"] != POLL_SECONDS
        or type(transport["worker_pid"]) is not int
        or transport["worker_pid"] <= 0
    ):
        raise ValueError("missing H40 policy shape or detached workload evidence")
    with np.load(cuda / "phases.npz", allow_pickle=False) as paths:
        daily_turnover = pooled_daily_turnover(paths)
        phases = verify_phases(paths, panel.dates[WARMUP:], gpu, canonical)
    formal = formal_replays(
        panel,
        phases.arm_zero_fee,
        phases.primary[FIVE],
        registry,
        output,
        gpu["binding"],
        study=ALPHA57,
        daily_turnover=daily_turnover,
        cohort_id=COHORT,
        member_ids=MEMBER_IDS,
        policy_parameters=policy_parameters(),
    )
    comparison = direct_comparison(panel, phases, gpu, output)
    causality = count_causality(gpu, canonical)
    metrics, cpcv = gpu["arm_metrics"], phases.cpcv
    gates = development_gates(gpu, canonical, metrics, cpcv, formal, active=phases.all_active, distinct=phases.distinct)
    gates.update(
        phase_pooled_pbo=all(row["pbo"] is not None and row["pbo"] < MAX_PBO for row in cpcv.values()),
        native_bitwise_price_and_filing_prefix=(
            causality["native_targets_respond"]
            and causality["canonical_price"]
            == causality["native_price_and_spy"]
            == causality["native_original_filings"]
            == 23
            and causality["precision_price"] == len(gpu["covariance_probes"]) == 3
        ),
        positive_joint_incremental_log_growth=comparison["shadow"]["alpha57_incremental_over_alpha50_bp_per_year"] > 0,
    )
    deltas = [comparison["cost_surface"][str(bp)]["alpha57_minus_alpha50"] for bp in FOLD_COSTS]
    cluster_deltas = comparison["cluster_alpha57_minus_alpha50"]
    turnover_ceiling = ALPHA57.protocol()["comparisons"]["full_traded_nav_per_year_below"]
    hypothesis_checks = {
        "higher_matched_sharpe_both_costs": all(
            change["sharpe"] is not None and change["sharpe"] > 0 for change in deltas
        ),
        "lower_matched_drawdown_both_costs": all(change["maxDrawdown"] < 0 for change in deltas),
        "lower_matched_turnover_both_costs": all(change["turnover"] < 0 for change in deltas),
        "full_review_turnover_below_target": bool(phases.turnover_5bp[PRIMARY_INDEX] < turnover_ceiling),
        "less_total_target_gross_in_named_clusters": None
        if cluster_deltas is None
        else sum(cluster_deltas.values()) < 0,
        "all_canonical_gates": all(canonical["dev_gates"].values()),
    }
    summary = {
        "schema": "bayn.research.alpha57.formal.v1",
        "authority_state": "OBSERVE",
        "sealed_looks": 0,
        "verdict": "NO_PROMOTION",
        "source_commit": gpu["binding"]["source_commit"],
        "canonical_sha256": gpu["canonical_sha256"],
        "cuda_sha256": sha256_file(cuda / "gpu.json"),
        **formal,
        "phase_pooled_development": metrics,
        "phase_pooled_cpcv": cpcv,
        "annualized_mean_phase_turnover_5bp": phases.turnover_5bp.tolist(),
        "causality_probes": causality,
        "comparison": comparison,
        "gates": gates,
        "hypothesis_checks": hypothesis_checks,
    }
    write_json(output / "formal.json", summary)
    return summary


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    sub = parser.add_subparsers(dest="command", required=True)
    commands = {
        "register": (("registry",), partial(register, cohort_id=COHORT, member_ids=MEMBER_IDS)),
        "evaluate": (("market", "inputs", "cuda", "registry", "output"), evaluate),
        "publish": (("inputs", "cuda", "registry", "formal", "output"), partial(publish_index, study=ALPHA57)),
    }
    for name, (fields, _) in commands.items():
        child = sub.add_parser(name)
        for field in fields:
            child.add_argument(field, type=lambda path: Path(path).resolve())
    args = parser.parse_args()
    fields, execute = commands[args.command]
    if (result := execute(*(getattr(args, field) for field in fields))) is not None:
        print(json.dumps(result, indent=2, allow_nan=False))


if __name__ == "__main__":
    main()
