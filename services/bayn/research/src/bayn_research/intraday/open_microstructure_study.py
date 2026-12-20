"""Reproducible Discovery -> Freeze -> Independent Validation CLI study runner.

Evaluates the pre-frozen 8-arm 1m/5m opening-microstructure family strictly separating
Discovery (<=2021-06-30) from Independent Validation (>=2021-07-01), writes a canonical
freeze receipt before opening Validation, scores both splits through
`bayn_research.harness.evaluator`, runs adversarial stresses and clean-room causality
checks, and writes digest-verified JSON + Markdown summaries outside Git.
"""

from __future__ import annotations

import argparse
import hashlib
import json
from collections.abc import Sequence
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

from bayn_research.harness._storage import canonical

from .open_microstructure import (
    CORE_5M_SHA256,
    DISCOVERY_END_DATE,
    NAV_USD,
    OPEN_1M_SHA256,
    PRE_FROZEN_ARMS,
    VALIDATION_START_DATE,
    ArmResult,
    ArmSpec,
    DevPanel,
    compute_opportunity_ceiling,
    evaluate_family_with_harness,
    family_sha256,
    load_dev_panel,
    replay_arm,
    run_arm_adversarial_stresses,
    slice_panel,
    verify_strict_causality,
)

# Cumulative effective trials accounting for prior Discovery X-ray scans plus the 8 pre-frozen arms.
DEFAULT_N_EFF = 32


def _select_discovery_winner(
    discovery_results: dict[str, ArmResult],
    discovery_stresses: dict[str, dict[str, dict[str, float | int | None]]],
) -> tuple[str, bool, dict[str, Any]]:
    """Select one locked candidate strictly from Discovery metrics before inspecting Validation."""
    evaluations: dict[str, dict[str, Any]] = {}
    passing: list[tuple[float, str]] = []
    fallback: list[tuple[float, str]] = []

    for name, res in discovery_results.items():
        t1 = res.tier_metrics["1"]
        sr1 = float(t1["sharpe"] or 0.0)
        trades = int(res.daily_trades.sum())
        pos_years = sum(1 for y in res.by_year.values() if float(y["mean_daily_net_1bp_usd"]) > 0.0)
        n_years = len(res.by_year)
        lat_sr = float(discovery_stresses[name]["latency_plus_1bar"]["sharpe"] or 0.0)
        passed = (
            trades >= 40
            and res.complete_net_available
            and pos_years >= max(1, (2 * n_years + 2) // 3)
            and lat_sr >= 0.0
        )
        evaluations[name] = {
            "trades": trades,
            "complete_net_available": res.complete_net_available,
            "positive_years_1bp": f"{pos_years}/{n_years}",
            "latency_plus_1bar_sharpe_1bp": round(lat_sr, 4),
            "discovery_sharpe_1bp_side": round(sr1, 4),
            "gate_passed": passed,
        }
        fallback.append((sr1, name))
        if passed:
            passing.append((sr1, name))

    if passing:
        passing.sort(key=lambda item: (-item[0], item[1]))
        return passing[0][1], True, evaluations
    fallback.sort(key=lambda item: (-item[0], item[1]))
    return fallback[0][1], False, evaluations


def _format_arm_row(name: str, res: ArmResult, harness_tier: dict[str, Any] | None) -> str:
    m1 = res.tier_metrics["1"]
    m2 = res.tier_metrics["2"]
    m5 = res.tier_metrics["5"]
    dsr_str = "-"
    rw_str = "-"
    if harness_tier is not None and name in harness_tier["arms"]:
        dsr_val = harness_tier["arms"][name]["dsr"]
        rw_val = harness_tier["arms"][name]["romano_wolf_p_vs_cash"]
        dsr_str = f"{dsr_val:.3f}" if dsr_val is not None else "n/a"
        rw_str = f"{rw_val:.3f}" if rw_val is not None else "n/a"
    gbp = res.summary_dict()["gross_bps_per_rt"]
    gbp_str = f"{gbp:+.1f}" if gbp is not None else "n/a"
    return (
        f"| `{name}` | {int(res.daily_trades.sum())} | {int((res.daily_trades > 0).sum())} | "
        f"{gbp_str} | {m1['mean_daily_net_usd']:+.2f} | {m2['mean_daily_net_usd']:+.2f} | "
        f"{m5['mean_daily_net_usd']:+.2f} | {m1['sharpe']:+.2f} | {m1['max_drawdown_usd']:.0f} | "
        f"{m1['days_ge_500']} | {m1['days_gt_1000']} | {m1['best_1d_usd']:+.0f} | {dsr_str} | {rw_str} |"
    )


def _render_summary_markdown(
    report: dict[str, Any], disc_res: dict[str, ArmResult], val_res: dict[str, ArmResult]
) -> str:
    lines: list[str] = [
        "# Bayn 1m Opening-Microstructure Study (`@openalpha`)",
        "",
        f"- **Generated (UTC)**: `{report['generated_at_utc']}`",
        f"- **Family SHA-256**: `{report['family_sha256']}`",
        f"- **Discovery Split**: `{report['discovery']['start_date']}` .. `{report['discovery']['end_date']}` "
        f"({report['discovery']['sessions']} sessions)",
        f"- **Independent Validation Split**: `{report['validation']['start_date']}` .. "
        f"`{report['validation']['end_date']}` ({report['validation']['sessions']} sessions)",
        f"- **Locked Arm (from Discovery ONLY)**: `{report['freeze']['locked_arm']}` "
        f"(discovery gate passed: `{report['freeze']['discovery_gate_passed']}`)",
        f"- **META Pre-Cutover Masking**: `open-1m` masked "
        f"`{report['datasets']['open_1m']['meta_masked_sessions']}` sessions; "
        f"`core-5m` masked `{report['datasets']['core_5m']['meta_masked_sessions']}` sessions (`< 2022-06-09`)",
        f"- **Limits**: NAV `${NAV_USD:,.0f}`, 1 capital slot, 20% max weight (`${NAV_USD * 0.20:,.2f}`), "
        "max 45m hold, no leverage, 0 overnight.",
        "",
        "## Opportunity Ceiling (Hindsight Oracle, 1 Slot x 20% NAV x 45m Hold)",
        "",
        "| Split | Panel | 1-Trade 0bp Mean | >=$500 | >$1,000 | 1-Trade Net (1bp/s) Mean | "
        "v50 18bp/150bp-stop >=$500 | 2-Trade Net >=$500 | Unlim Net Mean |",
        "| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |",
    ]
    for split_key, label in (("discovery", "Discovery"), ("validation", "Validation")):
        for panel_key in ("open_1m", "core_5m"):
            oc = report[split_key]["opportunity_ceiling"][panel_key]
            g1 = oc["single_trade_0bp_gross"]
            n1 = oc["single_trade_net"]
            v150 = oc["single_trade_v50_18bp_risk_150bp_stop_net"]
            n2 = oc["two_trade_nonoverlap_net"]
            nu = oc["unlimited_nonoverlap_net"]
            lines.append(
                f"| {label} | `{panel_key}` | ${g1['mean_usd']:.0f} | "
                f"{g1['days_ge_500']} ({g1['pct_days_ge_500']:.1f}%) | "
                f"{g1['days_gt_1000']} ({g1['pct_days_gt_1000']:.1f}%) | ${n1['mean_usd']:.0f} | "
                f"{v150['days_ge_500']} ({v150['pct_days_ge_500']:.1f}%) | "
                f"{n2['days_ge_500']} ({n2['pct_days_ge_500']:.1f}%) | ${nu['mean_usd']:.0f} |"
            )

    header = [
        "",
        "| Arm | Trades | Act Days | Gross bp/RT | $/d 1bp | $/d 2bp | $/d 5bp | SR 1bp | "
        "MDD$ | >=$500 | >$1k | Best$ | DSR(2bpRT) | RW p |",
        "| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |",
    ]

    for split_key, title, results_map in (
        ("discovery", "Discovery Split (2019-01-02 .. 2021-06-30)", disc_res),
        ("validation", "Independent Validation Split (2021-07-01 .. 2022-12-30, ZERO Retuning)", val_res),
    ):
        ht = report[split_key]["harness"]["tiers"]["2bp_rt"]
        lines.extend(
            [
                "",
                f"## {title}",
                "",
                f"Harness `2bp_rt` (`1bp/side`, `n_eff={report[split_key]['harness']['n_eff']}`): "
                f"PBO=`{ht['pbo']}`, White RC p vs cash=`{ht['white_p_vs_cash']}`, "
                f"SPY SR=`{ht['spy_sharpe']}`, QQQ SR=`{ht['qqq_sharpe']}`.",
                *header,
            ]
        )
        for arm in PRE_FROZEN_ARMS:
            lines.append(_format_arm_row(arm.name, results_map[arm.name], ht))

    locked = report["freeze"]["locked_arm"]
    lines.extend(
        [
            "",
            f"## Adversarial Stress Suite — Locked Arm `{locked}` (Validation, 1bp/side unless noted)",
            "",
            "| Scenario | Trades | $/day Net | Total Net | Sharpe | MDD$ | >=$500 | >$1k |",
            "| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |",
        ]
    )
    for scen, vals in report["validation"]["stresses"][locked].items():
        lines.append(
            f"| `{scen}` | {vals['trades']} | {vals['mean_daily_net_usd']:+.2f} | "
            f"{vals['total_net_usd']:+.2f} | {vals['sharpe']:+.2f} | {vals['max_drawdown_usd']:.0f} | "
            f"{vals['days_ge_500']} | {vals['days_gt_1000']} |"
        )

    lines.extend(
        [
            "",
            "## Causality & Data Integrity",
            "",
            f"- All causality checks passed: `{report['causality_all_passed']}`",
            f"- All arms complete net (zero unpriced exits): `{report['all_complete_net_available']}`",
            "- `v47` control placeholder unavailable in pod (`reference='cash'`): `True`",
            "",
        ]
    )
    return "\n".join(lines)


def run_study(
    *,
    open_1m_path: str,
    open_1m_sha256: str | None,
    core_5m_path: str,
    core_5m_sha256: str | None,
    out_dir: str | Path,
    discovery_end: str = DISCOVERY_END_DATE,
    validation_start: str = VALIDATION_START_DATE,
    n_eff: int = DEFAULT_N_EFF,
    seed: int = 49,
    verify_causality: bool = True,
    arms: Sequence[ArmSpec] = PRE_FROZEN_ARMS,
) -> dict[str, Any]:
    """Execute the full Discovery -> Freeze -> Independent Validation study and persist artifacts."""
    out_path = Path(out_dir)
    out_path.mkdir(parents=True, exist_ok=True)

    panel_1m = load_dev_panel(open_1m_path, open_1m_sha256, bar_minutes=1)
    panel_5m = load_dev_panel(core_5m_path, core_5m_sha256, bar_minutes=5)
    if panel_1m.dates != panel_5m.dates:
        raise ValueError("open-1m and core-5m panels must share identical XNYS dates")

    disc_1m = slice_panel(panel_1m, end_date=discovery_end)
    disc_5m = slice_panel(panel_5m, end_date=discovery_end)
    val_1m = slice_panel(panel_1m, start_date=validation_start)
    val_5m = slice_panel(panel_5m, start_date=validation_start)

    def panel_for(arm: ArmSpec, split_1m: DevPanel, split_5m: DevPanel) -> DevPanel:
        return split_1m if arm.panel == "open-1m" else split_5m

    # --- Phase 1: DISCOVERY ONLY ---
    disc_results: dict[str, ArmResult] = {}
    disc_stresses: dict[str, dict[str, dict[str, float | int | None]]] = {}
    for arm in arms:
        p = panel_for(arm, disc_1m, disc_5m)
        disc_results[arm.name] = replay_arm(p, arm)
        disc_stresses[arm.name] = run_arm_adversarial_stresses(p, arm, seed=seed)

    disc_harness = evaluate_family_with_harness(
        disc_5m.dates,
        [disc_results[a.name] for a in arms],
        disc_5m,
        n_eff=n_eff,
        seed=seed,
    )
    disc_oc = {
        "open_1m": compute_opportunity_ceiling(disc_1m),
        "core_5m": compute_opportunity_ceiling(disc_5m),
    }

    # --- Phase 2: FREEZE ONE DECISION BEFORE OPENING VALIDATION ---
    locked_arm, gate_passed, gate_evals = _select_discovery_winner(disc_results, disc_stresses)
    fam_hash = family_sha256(arms)
    disc_payload = {
        "family_sha256": fam_hash,
        "arms": {k: v.summary_dict() for k, v in disc_results.items()},
        "harness": disc_harness,
        "opportunity_ceiling": disc_oc,
        "selection_evaluations": gate_evals,
    }
    disc_hash = hashlib.sha256(canonical(disc_payload)).hexdigest()
    frozen_at = datetime.now(UTC).isoformat()
    freeze_doc = {
        "schema": "bayn.open-microstructure.freeze.v1",
        "frozen_at_utc": frozen_at,
        "family_sha256": fam_hash,
        "discovery_result_sha256": disc_hash,
        "discovery_range": [disc_5m.dates[0], disc_5m.dates[-1]],
        "validation_range": [val_5m.dates[0], val_5m.dates[-1]],
        "locked_arm": locked_arm,
        "discovery_gate_passed": gate_passed,
        "selection_evaluations": gate_evals,
    }
    freeze_bytes = canonical(freeze_doc)
    (out_path / "freeze.json").write_bytes(freeze_bytes)

    # --- Phase 3: ONE-SHOT INDEPENDENT VALIDATION (ZERO RETUNING) ---
    val_results: dict[str, ArmResult] = {}
    val_stresses: dict[str, dict[str, dict[str, float | int | None]]] = {}
    for arm in arms:
        p = panel_for(arm, val_1m, val_5m)
        val_results[arm.name] = replay_arm(p, arm)
        val_stresses[arm.name] = run_arm_adversarial_stresses(p, arm, seed=seed)

    val_harness = evaluate_family_with_harness(
        val_5m.dates,
        [val_results[a.name] for a in arms],
        val_5m,
        n_eff=n_eff,
        trial_daily_sharpe_std=disc_harness["trial_daily_sharpe_std_by_tier"],
        seed=seed,
    )
    val_oc = {
        "open_1m": compute_opportunity_ceiling(val_1m),
        "core_5m": compute_opportunity_ceiling(val_5m),
    }

    # --- Phase 4: CLEAN-ROOM CAUSALITY PROOFS ---
    causality_checks: list[dict[str, Any]] = []
    if verify_causality:
        # Use a contiguous representative window (up to 40 sessions) spanning META cutover / early close
        # so multi-day + intraday shock/NaN mutation proofs run cleanly without multi-GB copies.
        if panel_1m.num_sessions > 40 and panel_1m.dates[0] <= "2022-06-01" and panel_1m.dates[-1] >= "2022-07-15":
            c_1m = slice_panel(panel_1m, start_date="2022-06-01", end_date="2022-07-15")
            c_5m = slice_panel(panel_5m, start_date="2022-06-01", end_date="2022-07-15")
        else:
            c_1m = panel_1m
            c_5m = panel_5m
        for arm in arms:
            p_chk = c_1m if arm.panel == "open-1m" else c_5m
            causality_checks.append(verify_strict_causality(p_chk, arm))

    all_complete = all(r.complete_net_available for r in disc_results.values()) and all(
        r.complete_net_available for r in val_results.values()
    )
    causality_ok = all(c["passed"] for c in causality_checks) if verify_causality else False

    report: dict[str, Any] = {
        "schema": "bayn.open-microstructure.study-report.v1",
        "generated_at_utc": frozen_at,
        "family_sha256": fam_hash,
        "freeze_sha256": hashlib.sha256(freeze_bytes).hexdigest(),
        "datasets": {
            "open_1m": {
                "sha256": panel_1m.sha256,
                "sessions": panel_1m.num_sessions,
                "symbols": list(panel_1m.symbols),
                "meta_masked_sessions": panel_1m.meta_masked_sessions,
            },
            "core_5m": {
                "sha256": panel_5m.sha256,
                "sessions": panel_5m.num_sessions,
                "symbols": list(panel_5m.symbols),
                "meta_masked_sessions": panel_5m.meta_masked_sessions,
            },
        },
        "freeze": freeze_doc,
        "discovery": {
            "sessions": disc_5m.num_sessions,
            "start_date": disc_5m.dates[0],
            "end_date": disc_5m.dates[-1],
            "arms": {k: v.summary_dict() for k, v in disc_results.items()},
            "harness": disc_harness,
            "opportunity_ceiling": disc_oc,
            "stresses": disc_stresses,
        },
        "validation": {
            "sessions": val_5m.num_sessions,
            "start_date": val_5m.dates[0],
            "end_date": val_5m.dates[-1],
            "arms": {k: v.summary_dict() for k, v in val_results.items()},
            "harness": val_harness,
            "opportunity_ceiling": val_oc,
            "stresses": val_stresses,
        },
        "causality_checks": causality_checks,
        "causality_all_passed": causality_ok,
        "all_complete_net_available": all_complete,
    }

    report_bytes = canonical(report)
    (out_path / "study_results.json").write_bytes(report_bytes)
    report_sha = hashlib.sha256(report_bytes).hexdigest()

    md = _render_summary_markdown(report, disc_results, val_results)
    md_bytes = md.encode("utf-8")
    (out_path / "summary.md").write_bytes(md_bytes)
    md_sha = hashlib.sha256(md_bytes).hexdigest()

    return {
        "out_dir": str(out_path),
        "locked_arm": locked_arm,
        "discovery_gate_passed": gate_passed,
        "causality_all_passed": causality_ok,
        "all_complete_net_available": all_complete,
        "freeze_sha256": report["freeze_sha256"],
        "study_results_sha256": report_sha,
        "summary_md_sha256": md_sha,
    }


def main(argv: Sequence[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Run 1m opening-microstructure DEV study.")
    parser.add_argument("--open-1m", default="/workspace/bayn-dev/open-1m-2019-2022.npz")
    parser.add_argument("--open-1m-sha256", default=OPEN_1M_SHA256)
    parser.add_argument("--core-5m", default="/workspace/bayn-dev/core-5m-2019-2022.npz")
    parser.add_argument("--core-5m-sha256", default=CORE_5M_SHA256)
    parser.add_argument("--out-dir", default="/workspace/bayn-dev/results")
    parser.add_argument("--discovery-end", default=DISCOVERY_END_DATE)
    parser.add_argument("--validation-start", default=VALIDATION_START_DATE)
    parser.add_argument("--n-eff", type=int, default=DEFAULT_N_EFF)
    parser.add_argument("--seed", type=int, default=49)
    parser.add_argument("--skip-causality", action="store_true")
    args = parser.parse_args(argv)

    result = run_study(
        open_1m_path=args.open_1m,
        open_1m_sha256=args.open_1m_sha256 or None,
        core_5m_path=args.core_5m,
        core_5m_sha256=args.core_5m_sha256 or None,
        out_dir=args.out_dir,
        discovery_end=args.discovery_end,
        validation_start=args.validation_start,
        n_eff=args.n_eff,
        seed=args.seed,
        verify_causality=not args.skip_causality,
    )
    print(json.dumps(result, indent=2, sort_keys=True))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
