"""Reproducible Discovery -> Freeze -> Independent Validation CLI study runner.

Evaluates the pre-frozen v50-sized 1m/5m opening-microstructure family (strictly 18bp
portfolio stop risk, max 20% weight, <=45m hold) separating Discovery (<=2021-06-30) from
Independent Validation (>=2021-07-01), writes an immutable create-only freeze receipt before
opening Validation, scores both splits through `bayn_research.harness.evaluator`, reports
unconstrained diagnostics separately (never eligible for selection or freeze), runs
adversarial stresses and clean-room causality checks, and writes digest-verified JSON +
Markdown summaries outside Git.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import math
from collections.abc import Callable, Mapping, Sequence
from dataclasses import asdict
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

from bayn_research.harness._storage import canonical
from bayn_research.intraday.dataset import session_date

from .open_microstructure import (
    DISCOVERY_END_DATE,
    HARNESS_RT_BPS,
    MAX_HOLD_MINUTES,
    MAX_SLOT_WEIGHT,
    MIN_EFFECTIVE_STOP_BPS,
    NAV_USD,
    UNCONSTRAINED_DIAGNOSTIC_ARMS,
    V50_ELIGIBLE_ARMS,
    V50_RISK_BUDGET_BPS,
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
    validate_selection_eligible_arm,
    verify_strict_causality,
)

# Cumulative effective trials accounting for prior Discovery X-ray scans plus the 8 pre-frozen arms.
DEFAULT_N_EFF = 32
DEFAULT_ANALYSIS_KIND = "post_review_v50_sizing_reanalysis"
_FREEZE_SEMANTIC_KEYS = (
    "schema",
    "analysis_kind",
    "validation_previously_observed",
    "dataset_digests",
    "split_bounds",
    "study_parameters",
    "family_sha256",
    "arms",
    "discovery_result_sha256",
    "discovery_range",
    "validation_range",
    "locked_arm",
    "locked_arm_spec",
    "discovery_gate_passed",
    "selection_evaluations",
)

PanelLoader = Callable[[str, str], DevPanel]


def _default_dev_loader(path: str, catalog_name: str) -> DevPanel:
    return load_dev_panel(path, catalog_name)


def _select_discovery_winner(
    discovery_results: dict[str, ArmResult],
    discovery_stresses: dict[str, dict[str, dict[str, float | int | None]]],
) -> tuple[str, bool, dict[str, Any]]:
    """Select one locked v50-eligible candidate strictly from Discovery metrics."""
    if not discovery_results:
        raise ValueError("cannot select from an empty arm family")

    evaluations: dict[str, dict[str, Any]] = {}
    passing: list[tuple[float, str]] = []
    fallback: list[tuple[float, str]] = []

    for name, res in discovery_results.items():
        validate_selection_eligible_arm(res.arm)
        t1 = res.tier_metrics["1"]
        sr1_raw = t1["sharpe"]
        sr1 = float(sr1_raw) if isinstance(sr1_raw, (int, float)) else 0.0
        trades = int(res.daily_trades.sum())
        pos_years = sum(
            1
            for y in res.by_year.values()
            if isinstance(y["mean_daily_net_1bp_usd"], (int, float)) and float(y["mean_daily_net_1bp_usd"]) > 0.0
        )
        n_years = len(res.by_year)
        lat_raw = discovery_stresses[name]["latency_plus_1bar"]["sharpe"]
        lat_ok = isinstance(lat_raw, (int, float))
        lat_sr = float(lat_raw) if lat_ok else 0.0
        passed = (
            trades >= 40
            and res.complete_net_available
            and isinstance(sr1_raw, (int, float))
            and pos_years >= max(1, (2 * n_years + 2) // 3)
            and lat_ok
            and lat_sr >= 0.0
        )
        evaluations[name] = {
            "trades": trades,
            "complete_net_available": res.complete_net_available,
            "positive_years_1bp": f"{pos_years}/{n_years}",
            "latency_plus_1bar_sharpe_1bp": round(lat_sr, 4) if lat_ok else None,
            "discovery_sharpe_1bp_side": round(sr1, 4) if isinstance(sr1_raw, (int, float)) else None,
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


def _verify_readback(path: Path, expected_bytes: bytes) -> tuple[bytes, str]:
    """Read back persisted bytes and verify exact content + SHA-256 against expected bytes."""
    persisted = path.read_bytes()
    expected_sha = hashlib.sha256(expected_bytes).hexdigest()
    persisted_sha = hashlib.sha256(persisted).hexdigest()
    if persisted != expected_bytes or persisted_sha != expected_sha:
        raise OSError(
            f"readback verification failed for {path}: expected sha256={expected_sha}, got sha256={persisted_sha}"
        )
    return persisted, persisted_sha


def _write_and_verify_artifact(path: Path, payload: bytes, *, exclusive: bool = False) -> tuple[bytes, str]:
    """Write artifact bytes (optionally create-only) and verify persisted bytes by readback."""
    mode = "xb" if exclusive else "wb"
    with path.open(mode) as stream:
        stream.write(payload)
    return _verify_readback(path, payload)


def _normalize_trial_dispersion(
    dispersion: Mapping[float, float] | None,
) -> dict[float, float] | None:
    """Validate optional per-cost-tier trial daily Sharpe dispersion mapping."""
    if dispersion is None:
        return None
    if not isinstance(dispersion, Mapping):
        raise ValueError("invalid discovery_trial_daily_sharpe_std: expected mapping keyed by HARNESS_RT_BPS")
    expected_keys = set(HARNESS_RT_BPS)
    actual_keys = set(dispersion.keys())
    if actual_keys != expected_keys or any(isinstance(k, bool) for k in dispersion):
        raise ValueError(
            f"invalid discovery_trial_daily_sharpe_std: expected exact tier keys {sorted(expected_keys)}, "
            f"got {sorted(str(k) for k in actual_keys)}"
        )
    normalized: dict[float, float] = {}
    for bp in HARNESS_RT_BPS:
        raw = dispersion[bp]
        if isinstance(raw, bool) or not isinstance(raw, (int, float)):
            raise ValueError(f"invalid discovery_trial_daily_sharpe_std[{bp!r}]: expected non-bool finite float >= 0")
        val = float(raw)
        if not math.isfinite(val) or val < 0.0:
            raise ValueError(f"invalid discovery_trial_daily_sharpe_std[{bp!r}]: expected finite value >= 0, got {val}")
        normalized[float(bp)] = val
    return normalized


def _write_or_verify_freeze(freeze_path: Path, freeze_doc: dict[str, Any]) -> tuple[bytes, str, dict[str, Any], bool]:
    """Create freeze.json atomically or verify idempotent equality; never overwrite a different decision."""
    if freeze_path.exists():
        existing_bytes = freeze_path.read_bytes()
        try:
            existing_doc = json.loads(existing_bytes)
        except json.JSONDecodeError as exc:
            raise FileExistsError(f"existing {freeze_path} is not valid JSON; refusing to overwrite") from exc
        if not isinstance(existing_doc, dict):
            raise FileExistsError(f"existing {freeze_path} is not a JSON object; refusing to overwrite")
        frozen_at = existing_doc.get("frozen_at_utc")
        if not isinstance(frozen_at, str) or not frozen_at.strip():
            raise FileExistsError(f"existing {freeze_path} lacks valid frozen_at_utc; refusing to overwrite")
        existing_sem = {k: existing_doc.get(k) for k in _FREEZE_SEMANTIC_KEYS}
        new_sem = {k: freeze_doc.get(k) for k in _FREEZE_SEMANTIC_KEYS}
        if existing_sem != new_sem:
            diff_keys = sorted(k for k in _FREEZE_SEMANTIC_KEYS if existing_sem[k] != new_sem[k])
            raise FileExistsError(
                f"existing {freeze_path} binds a different decision "
                f"(locked_arm={existing_doc.get('locked_arm')!r} vs {freeze_doc.get('locked_arm')!r}; "
                f"differing_fields={diff_keys}); refusing to overwrite"
            )
        verified_bytes, freeze_sha = _verify_readback(freeze_path, existing_bytes)
        return verified_bytes, freeze_sha, existing_doc, True

    freeze_bytes = canonical(freeze_doc)
    verified_bytes, freeze_sha = _write_and_verify_artifact(freeze_path, freeze_bytes, exclusive=True)
    authoritative_doc = json.loads(verified_bytes)
    return verified_bytes, freeze_sha, authoritative_doc, False


def _fmt_opt(val: Any, fmt: str, fallback: str = "n/a") -> str:
    return format(val, fmt) if isinstance(val, (int, float)) and not isinstance(val, bool) else fallback


def _format_arm_row(name: str, res: ArmResult, harness_tier: dict[str, Any] | None) -> str:
    m1 = res.tier_metrics["1"]
    m2 = res.tier_metrics["2"]
    m5 = res.tier_metrics["5"]
    dsr_str = "-"
    rw_str = "-"
    if harness_tier is not None and name in harness_tier["arms"]:
        dsr_val = harness_tier["arms"][name]["dsr"]
        rw_val = harness_tier["arms"][name]["romano_wolf_p_vs_cash"]
        dsr_str = _fmt_opt(dsr_val, ".3f")
        rw_str = _fmt_opt(rw_val, ".3f")
    gbp_str = _fmt_opt(res.summary_dict()["gross_bps_per_rt"], "+.1f")
    return (
        f"| `{name}` | {int(res.daily_trades.sum())} | {int((res.daily_trades > 0).sum())} | "
        f"{gbp_str} | {_fmt_opt(m1['mean_daily_net_usd'], '+.2f')} | {_fmt_opt(m2['mean_daily_net_usd'], '+.2f')} | "
        f"{_fmt_opt(m5['mean_daily_net_usd'], '+.2f')} | {_fmt_opt(m1['sharpe'], '+.2f')} | "
        f"{_fmt_opt(m1['max_drawdown_usd'], '.0f')} | {_fmt_opt(m1['days_ge_500'], 'd')} | "
        f"{_fmt_opt(m1['days_gt_1000'], 'd')} | {_fmt_opt(m1['best_1d_usd'], '+.0f')} | {dsr_str} | {rw_str} |"
    )


def _build_incomplete_pricing_audit(
    split_name: str,
    dates: tuple[str, ...],
    results: Mapping[str, ArmResult],
) -> dict[str, Any]:
    """Summarize pricing completeness, affected sessions/symbols, causes, and events across all arms."""
    total_sessions = len(dates)
    incomplete_mask_any = [False] * total_sessions
    unpriced_arms: list[str] = []
    affected_sessions: set[str] = set()
    affected_symbols: set[str] = set()
    causes: dict[str, int] = {}
    reasons: dict[str, int] = {}
    per_arm: dict[str, dict[str, Any]] = {}
    events: list[dict[str, Any]] = []

    for name, res in results.items():
        cov = res.coverage_summary()
        per_arm[name] = cov
        if not res.complete_net_available or res.unpriced_exit_count > 0:
            unpriced_arms.append(name)
        for i in range(total_sessions):
            if bool(res.unpriced_session_mask[i]):
                incomplete_mask_any[i] = True
        for rec in res.unpriced_exits:
            affected_sessions.add(rec.session_date)
            affected_symbols.add(rec.symbol)
            causes[rec.first_missing_cause] = causes.get(rec.first_missing_cause, 0) + 1
            reasons[rec.reason] = reasons.get(rec.reason, 0) + 1
            events.append({"arm": name, **asdict(rec)})

    events.sort(
        key=lambda ev: (
            str(ev["session_date"]),
            str(ev["arm"]),
            str(ev["symbol"]),
            int(ev["entry_bar"]),
        )
    )
    incomplete_sessions_any = sum(1 for flag in incomplete_mask_any if flag)
    complete_sessions_all = total_sessions - incomplete_sessions_any
    return {
        "split": split_name,
        "complete": len(unpriced_arms) == 0 and incomplete_sessions_any == 0,
        "total_arms": len(results),
        "complete_arms": len(results) - len(unpriced_arms),
        "unpriced_arms": sorted(unpriced_arms),
        "total_sessions": total_sessions,
        "complete_sessions_all_arms": complete_sessions_all,
        "incomplete_sessions_any_arm": incomplete_sessions_any,
        "complete_session_coverage_pct_all_arms": round(100.0 * complete_sessions_all / max(total_sessions, 1), 4),
        "affected_sessions": sorted(affected_sessions),
        "affected_symbols": sorted(affected_symbols),
        "total_unpriced_exits": len(events),
        "causes": dict(sorted(causes.items())),
        "reasons": dict(sorted(reasons.items())),
        "per_arm": per_arm,
        "events": events,
    }


def _render_incomplete_audit_md(audit: dict[str, Any], label: str) -> list[str]:
    lines = [
        "",
        f"## Incomplete Pricing Audit — {label} (INTERPRETATION PROHIBITED)",
        "",
        "> **WARNING**: Partial pricing detected. No rows, dates, or arms were dropped; no gaps were "
        "filled; harness inference on this split is **barred**.",
        "",
        f"- **Arms complete / total**: `{audit['complete_arms']} / {audit['total_arms']}`",
        f"- **Unpriced arms**: `{', '.join(audit['unpriced_arms']) if audit['unpriced_arms'] else 'none'}`",
        f"- **Session coverage (all arms complete)**: `{audit['complete_sessions_all_arms']} / "
        f"{audit['total_sessions']}` (`{audit['complete_session_coverage_pct_all_arms']:.4f}%`)",
        f"- **Affected sessions**: `{', '.join(audit['affected_sessions']) if audit['affected_sessions'] else 'none'}`",
        f"- **Affected symbols**: `{', '.join(audit['affected_symbols']) if audit['affected_symbols'] else 'none'}`",
        f"- **Root causes**: `{json.dumps(audit['causes'], sort_keys=True)}`",
        f"- **Unpriced reasons**: `{json.dumps(audit['reasons'], sort_keys=True)}`",
        "",
        "| Session | Arm | Symbol | Side | Entry Bar | Deadline "
        "| First Missing Bar | Cause | Reason | Missing Hold Bars |",
        "| --- | --- | --- | ---: | ---: | ---: | ---: | --- | --- | ---: |",
    ]
    for ev in audit["events"]:
        first_bar = "n/a" if ev["first_missing_hold_bar"] is None else str(ev["first_missing_hold_bar"])
        lines.append(
            f"| `{ev['session_date']}` | `{ev['arm']}` | `{ev['symbol']}` | {ev['side']:+d} | "
            f"{ev['entry_bar']} | {ev['deadline_bar']} | {first_bar} | `{ev['first_missing_cause']}` | "
            f"`{ev['reason']}` | {ev['missing_bars_during_hold']} |"
        )
    return lines


def _render_summary_markdown(
    report: dict[str, Any],
    arms: Sequence[ArmSpec],
    disc_res: dict[str, ArmResult],
    val_res: dict[str, ArmResult],
    unconstrained_arms: Sequence[ArmSpec],
    unconstrained_disc: dict[str, ArmResult],
    unconstrained_val: dict[str, ArmResult],
) -> str:
    freeze_doc = report["freeze"]
    locked_display = "None — NOT LOCKED" if freeze_doc is None else f"`{freeze_doc['locked_arm']}`"
    gate_display = "False" if freeze_doc is None else str(freeze_doc["discovery_gate_passed"])
    lines: list[str] = [
        "# Bayn 1m Opening-Microstructure Study (`@openalpha`)",
        "",
        f"- **Generated (UTC)**: `{report['generated_at_utc']}`",
        f"- **Status**: `{report['status']}`",
        f"- **Verdict**: `{report['verdict']}`",
        f"- **Inference Allowed**: `{report['inference_allowed']}`",
        f"- **Interpretation Prohibited**: `{report['interpretation_prohibited']}`",
        f"- **Analysis Kind**: `{report['analysis_kind']}` "
        f"(validation previously observed: `{report['validation_previously_observed']}`)",
        f"- **Selection-Eligible Family SHA-256**: `{report['family_sha256']}`",
        f"- **Discovery Split**: `{report['discovery']['start_date']}` .. `{report['discovery']['end_date']}` "
        f"({report['discovery']['sessions']} sessions)",
        f"- **Validation Split**: `{report['validation']['start_date']}` .. "
        f"`{report['validation']['end_date']}` ({report['validation']['sessions']} sessions; "
        f"ran: `{report['validation']['ran']}`)",
        f"- **Locked v50-Eligible Arm (from Discovery ONLY)**: {locked_display} "
        f"(discovery gate passed: `{gate_display}`)",
        f"- **META Pre-Cutover Masking**: `open-1m` masked "
        f"`{report['datasets']['open_1m']['meta_masked_sessions']}` sessions; "
        f"`core-5m` masked `{report['datasets']['core_5m']['meta_masked_sessions']}` sessions (`< 2022-06-09`)",
        f"- **v50 Limits (selection-eligible arms)**: NAV `${NAV_USD:,.0f}`, 1 capital slot, "
        f"20% max weight (`${NAV_USD * 0.20:,.2f}`), `{V50_RISK_BUDGET_BPS:.0f}bp` portfolio stop risk "
        f"(`${NAV_USD * V50_RISK_BUDGET_BPS / 1e4:,.2f}`), max 45m hold, no leverage, 0 overnight.",
    ]

    if report["status"] != "COMPLETE":
        inc = report["incomplete_pricing_audit"]
        if inc.get("discovery") is not None and not inc["discovery"]["complete"]:
            lines.extend(_render_incomplete_audit_md(inc["discovery"], "Discovery"))
        if inc.get("validation") is not None and not inc["validation"]["complete"]:
            lines.extend(_render_incomplete_audit_md(inc["validation"], "Validation"))

    lines.extend(
        [
            "",
            "## Opportunity Ceiling (Hindsight Oracle, 1 Slot x 20% NAV x 45m Hold)",
            "",
            "| Split | Panel | 1-Trade 0bp Mean | >=$500 | >$1,000 | 1-Trade Net (1bp/s) Mean | "
            "v50 18bp/150bp-stop >=$500 | 2-Trade Net >=$500 | Unlim Net Mean |",
            "| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |",
        ]
    )
    oc_splits: list[tuple[str, str]] = [("discovery", "Discovery")]
    if report["validation"]["ran"]:
        oc_splits.append(("validation", "Validation"))
    for split_key, label in oc_splits:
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

    val_label = (
        "Validation Split (Re-analysis, previously observed, ZERO retuning)"
        if report["validation_previously_observed"]
        else "Independent Validation Split (ZERO retuning)"
    )
    split_sections: list[tuple[str, str, dict[str, ArmResult]]] = [
        (
            "discovery",
            f"Discovery Split — v50-Eligible Arms ({report['discovery']['start_date']} .. "
            f"{report['discovery']['end_date']})",
            disc_res,
        )
    ]
    if report["validation"]["ran"]:
        split_sections.append(
            (
                "validation",
                f"{val_label} — v50-Eligible Arms ({report['validation']['start_date']} .. "
                f"{report['validation']['end_date']})",
                val_res,
            )
        )
    else:
        lines.extend(
            [
                "",
                "## Validation Split",
                "",
                "Validation was **NOT RUN** because Discovery pricing is incomplete; no arm was locked or selected.",
            ]
        )

    for split_key, title, results_map in split_sections:
        h_obj = report[split_key]["harness"]
        ht = h_obj["tiers"]["2bp_rt"] if h_obj is not None else None
        lines.extend(["", f"## {title}", ""])
        if ht is not None:
            lines.append(
                f"Harness `2bp_rt` (`1bp/side`, `n_eff={h_obj['n_eff']}`): "
                f"PBO=`{ht['pbo']}`, White RC p vs cash=`{ht['white_p_vs_cash']}`, "
                f"SPY SR=`{ht['spy_sharpe']}`, QQQ SR=`{ht['qqq_sharpe']}`."
            )
        else:
            barred_reason = report[split_key].get("harness_barred_reason", "unavailable")
            lines.append(f"Harness inference **BARRED** (`{barred_reason}`); partial-evidence inference prohibited.")
        lines.extend(header)
        for arm in arms:
            lines.append(_format_arm_row(arm.name, results_map[arm.name], ht))

    if unconstrained_arms:
        lines.extend(
            [
                "",
                "## Unconstrained Slot-Cap Diagnostics (NOT ELIGIBLE FOR SELECTION OR FREEZE)",
                "",
                "Prior `risk_budget_bps=None` diagnostics retained separately to quantify the v50 "
                "18bp stop-risk sizing constraint only. Excluded from selection, freeze, and harness inference.",
                *header,
            ]
        )
        diag_splits = [("DISC", unconstrained_disc)]
        if report["validation"]["ran"]:
            diag_splits.append(("VAL", unconstrained_val))
        for split_tag, results_map in diag_splits:
            for arm in unconstrained_arms:
                row = _format_arm_row(f"{split_tag}:{arm.name}", results_map[arm.name], None)
                lines.append(row)

    if report["validation"]["ran"] and freeze_doc is not None:
        locked = freeze_doc["locked_arm"]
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
                f"| `{scen}` | {vals['trades']} | {_fmt_opt(vals['mean_daily_net_usd'], '+.2f')} | "
                f"{_fmt_opt(vals['total_net_usd'], '+.2f')} | {_fmt_opt(vals['sharpe'], '+.2f')} | "
                f"{_fmt_opt(vals['max_drawdown_usd'], '.0f')} | {_fmt_opt(vals['days_ge_500'], 'd')} | "
                f"{_fmt_opt(vals['days_gt_1000'], 'd')} |"
            )

    lines.extend(
        [
            "",
            "## Causality & Data Integrity",
            "",
            f"- All causality checks passed: `{report['causality_all_passed']}`",
            "- All selection-eligible arms complete net (zero unpriced exits): "
            f"`{report['all_complete_net_available']}`",
            "- `v47` control placeholder unavailable in pod (`reference='cash'`): `True`",
            "",
        ]
    )
    return "\n".join(lines)


def run_study(
    *,
    open_1m_path: str,
    core_5m_path: str,
    out_dir: str | Path,
    discovery_end: str = DISCOVERY_END_DATE,
    validation_start: str = VALIDATION_START_DATE,
    n_eff: int = DEFAULT_N_EFF,
    seed: int = 49,
    verify_causality: bool = True,
    arms: Sequence[ArmSpec] = V50_ELIGIBLE_ARMS,
    unconstrained_diagnostic_arms: Sequence[ArmSpec] = UNCONSTRAINED_DIAGNOSTIC_ARMS,
    analysis_kind: str = DEFAULT_ANALYSIS_KIND,
    validation_previously_observed: bool = True,
    discovery_trial_daily_sharpe_std: Mapping[float, float] | None = None,
    panel_loader: PanelLoader | None = None,
) -> dict[str, Any]:
    """Execute the Discovery -> immutable Freeze -> Validation study and persist artifacts."""
    session_date(discovery_end)
    session_date(validation_start)
    if discovery_end >= validation_start:
        raise ValueError(
            f"overlapping split bounds: discovery_end ({discovery_end}) must be < validation_start ({validation_start})"
        )
    if not arms:
        raise ValueError("require at least one selection-eligible arm")
    if type(n_eff) is not int or n_eff < len(arms):
        raise ValueError(f"n_eff ({n_eff}) must be an int >= number of selection-eligible arms ({len(arms)})")
    normalized_disc_std = _normalize_trial_dispersion(discovery_trial_daily_sharpe_std)
    if len(arms) == 1 and n_eff > 1 and normalized_disc_std is None:
        raise ValueError(
            "singleton family with n_eff > 1 requires discovery_trial_daily_sharpe_std across all "
            "HARNESS_RT_BPS tiers (or set n_eff=1)"
        )
    arm_names = [arm.name for arm in arms]
    if len(set(arm_names)) != len(arm_names):
        raise ValueError("selection-eligible arm names must be unique")
    diag_names = [arm.name for arm in unconstrained_diagnostic_arms]
    if len(set(diag_names)) != len(diag_names):
        raise ValueError("unconstrained diagnostic arm names must be unique")
    for arm in arms:
        validate_selection_eligible_arm(arm)
    if any(arm.eligible_for_selection for arm in unconstrained_diagnostic_arms):
        raise ValueError("unconstrained_diagnostic_arms must all have eligible_for_selection=False")

    out_path = Path(out_dir)
    out_path.mkdir(parents=True, exist_ok=True)

    loader = _default_dev_loader if panel_loader is None else panel_loader
    panel_1m = loader(open_1m_path, "open-1m-2019-2022")
    panel_5m = loader(core_5m_path, "core-5m-2019-2022")
    if panel_1m.dates != panel_5m.dates:
        raise ValueError("open-1m and core-5m panels must share identical XNYS dates")

    disc_1m = slice_panel(panel_1m, end_date=discovery_end)
    disc_5m = slice_panel(panel_5m, end_date=discovery_end)
    val_1m = slice_panel(panel_1m, start_date=validation_start)
    val_5m = slice_panel(panel_5m, start_date=validation_start)
    if disc_5m.dates[-1] >= val_5m.dates[0] or not set(disc_5m.dates).isdisjoint(val_5m.dates):
        raise ValueError("discovery and validation slices overlap")

    def panel_for(arm: ArmSpec, split_1m: DevPanel, split_5m: DevPanel) -> DevPanel:
        return split_1m if arm.panel == "open-1m" else split_5m

    # --- Phase 1: DISCOVERY ONLY (selection-eligible v50 arms) ---
    disc_results: dict[str, ArmResult] = {}
    disc_stresses: dict[str, dict[str, dict[str, float | int | None]]] = {}
    for arm in arms:
        p = panel_for(arm, disc_1m, disc_5m)
        disc_results[arm.name] = replay_arm(p, arm)
        disc_stresses[arm.name] = run_arm_adversarial_stresses(p, arm, seed=seed)

    disc_oc = {
        "open_1m": compute_opportunity_ceiling(disc_1m),
        "core_5m": compute_opportunity_ceiling(disc_5m),
    }
    disc_audit = _build_incomplete_pricing_audit("discovery", disc_5m.dates, disc_results)
    fam_hash = family_sha256(arms)
    run_generated_at = datetime.now(UTC).isoformat()

    disc_harness: dict[str, Any] | None = None
    disc_harness_barred_reason: str | None = None
    locked_arm: str | None = None
    gate_passed = False
    freeze_sha: str | None = None
    authoritative_freeze_doc: dict[str, Any] | None = None
    freeze_reused = False

    val_results: dict[str, ArmResult] = {}
    val_stresses: dict[str, dict[str, dict[str, float | int | None]]] = {}
    val_harness: dict[str, Any] | None = None
    val_harness_barred_reason: str | None = None
    val_oc: dict[str, Any] | None = None
    val_audit: dict[str, Any] | None = None
    validation_ran = False

    unconstrained_disc: dict[str, ArmResult] = {}
    unconstrained_val: dict[str, ArmResult] = {}

    if not disc_audit["complete"]:
        # --- Case A: Discovery incomplete -> DO NOT run inference, DO NOT lock, DO NOT run Validation ---
        freeze_path = out_path / "freeze.json"
        if freeze_path.exists():
            raise FileExistsError(
                f"existing {freeze_path} cannot coexist with incomplete discovery pricing; refusing to overwrite"
            )
        disc_harness_barred_reason = "incomplete_pricing_in_discovery"
        for arm in unconstrained_diagnostic_arms:
            unconstrained_disc[arm.name] = replay_arm(panel_for(arm, disc_1m, disc_5m), arm)
        status = "INCOMPLETE_DISCOVERY"
        verdict = "NO_PROMOTION_INCOMPLETE_DISCOVERY_PRICING"
        inference_allowed = False
        interpretation_prohibited = True
        active_audit = disc_audit
    else:
        # --- Case B: Discovery complete -> run harness inference & immutable freeze ---
        disc_harness = evaluate_family_with_harness(
            disc_5m.dates,
            [disc_results[a.name] for a in arms],
            disc_5m,
            n_eff=n_eff,
            trial_daily_sharpe_std=normalized_disc_std,
            seed=seed,
        )

        # --- Phase 2: IMMUTABLE CREATE-ONLY FREEZE BEFORE OPENING VALIDATION ---
        locked_arm, gate_passed, gate_evals = _select_discovery_winner(disc_results, disc_stresses)
        arms_serialized = [asdict(arm) for arm in arms]
        locked_arm_spec = asdict(next(arm for arm in arms if arm.name == locked_arm))
        dataset_digests = {"open_1m": panel_1m.sha256, "core_5m": panel_5m.sha256}
        split_bounds = {"discovery_end": discovery_end, "validation_start": validation_start}
        study_parameters = {
            "nav_usd": NAV_USD,
            "max_slot_weight": MAX_SLOT_WEIGHT,
            "v50_risk_budget_bps": V50_RISK_BUDGET_BPS,
            "max_hold_minutes": MAX_HOLD_MINUTES,
            "min_effective_stop_bps": MIN_EFFECTIVE_STOP_BPS,
            "n_eff": n_eff,
            "seed": seed,
            "discovery_trial_daily_sharpe_std": None
            if normalized_disc_std is None
            else {f"{bp:g}": val for bp, val in normalized_disc_std.items()},
            "harness_reference": "cash",
            "harness_groups": 10,
            "harness_purge": 5,
            "harness_embargo": 5,
        }
        disc_harness_deterministic = {k: v for k, v in disc_harness.items() if k != "elapsed_seconds"}
        disc_payload = {
            "analysis_kind": analysis_kind,
            "validation_previously_observed": validation_previously_observed,
            "dataset_digests": dataset_digests,
            "split_bounds": split_bounds,
            "study_parameters": study_parameters,
            "family_sha256": fam_hash,
            "arms": {k: v.summary_dict() for k, v in disc_results.items()},
            "stresses": disc_stresses,
            "harness": disc_harness_deterministic,
            "opportunity_ceiling": disc_oc,
            "selection_evaluations": gate_evals,
        }
        disc_hash = hashlib.sha256(canonical(disc_payload)).hexdigest()
        freeze_doc = {
            "schema": "bayn.open-microstructure.freeze.v3",
            "analysis_kind": analysis_kind,
            "validation_previously_observed": validation_previously_observed,
            "frozen_at_utc": run_generated_at,
            "dataset_digests": dataset_digests,
            "split_bounds": split_bounds,
            "study_parameters": study_parameters,
            "family_sha256": fam_hash,
            "arms": arms_serialized,
            "discovery_result_sha256": disc_hash,
            "discovery_range": [disc_5m.dates[0], disc_5m.dates[-1]],
            "validation_range": [val_5m.dates[0], val_5m.dates[-1]],
            "locked_arm": locked_arm,
            "locked_arm_spec": locked_arm_spec,
            "discovery_gate_passed": gate_passed,
            "selection_evaluations": gate_evals,
        }
        _, freeze_sha, authoritative_freeze_doc, freeze_reused = _write_or_verify_freeze(
            out_path / "freeze.json", freeze_doc
        )

        # --- Phase 3: VALIDATION (ZERO RETUNING; labeled if previously observed) ---
        validation_ran = True
        for arm in arms:
            p = panel_for(arm, val_1m, val_5m)
            val_results[arm.name] = replay_arm(p, arm)
            val_stresses[arm.name] = run_arm_adversarial_stresses(p, arm, seed=seed)

        val_oc = {
            "open_1m": compute_opportunity_ceiling(val_1m),
            "core_5m": compute_opportunity_ceiling(val_5m),
        }
        val_audit = _build_incomplete_pricing_audit("validation", val_5m.dates, val_results)

        for arm in unconstrained_diagnostic_arms:
            unconstrained_disc[arm.name] = replay_arm(panel_for(arm, disc_1m, disc_5m), arm)
            unconstrained_val[arm.name] = replay_arm(panel_for(arm, val_1m, val_5m), arm)

        if not val_audit["complete"]:
            # --- Case B1: Validation incomplete -> preserve lock, bar Validation inference ---
            val_harness_barred_reason = "incomplete_pricing_in_validation"
            status = "INCOMPLETE_VALIDATION"
            verdict = "NO_PROMOTION_INCOMPLETE_VALIDATION_PRICING"
            inference_allowed = False
            interpretation_prohibited = True
            active_audit = val_audit
        else:
            # --- Case B2: Both Discovery and Validation complete ---
            val_harness = evaluate_family_with_harness(
                val_5m.dates,
                [val_results[a.name] for a in arms],
                val_5m,
                n_eff=n_eff,
                trial_daily_sharpe_std=disc_harness["trial_daily_sharpe_std_by_tier"],
                seed=seed,
            )
            status = "COMPLETE"
            verdict = "COMPLETE_NO_AUTO_PROMOTION"
            inference_allowed = True
            interpretation_prohibited = False
            active_audit = None

    # --- Phase 4: CLEAN-ROOM CAUSALITY PROOFS ---
    causality_checks: list[dict[str, Any]] = []
    if verify_causality:
        if not validation_ran:
            # Never open Validation dates when Discovery pricing failed.
            if disc_1m.num_sessions > 40:
                c_1m = slice_panel(disc_1m, start_date=disc_1m.dates[-30])
                c_5m = slice_panel(disc_5m, start_date=disc_5m.dates[-30])
            else:
                c_1m = disc_1m
                c_5m = disc_5m
        elif panel_1m.num_sessions > 40 and panel_1m.dates[0] <= "2022-06-01" and panel_1m.dates[-1] >= "2022-07-15":
            c_1m = slice_panel(panel_1m, start_date="2022-06-01", end_date="2022-07-15")
            c_5m = slice_panel(panel_5m, start_date="2022-06-01", end_date="2022-07-15")
        else:
            c_1m = panel_1m
            c_5m = panel_5m
        for arm in arms:
            p_chk = c_1m if arm.panel == "open-1m" else c_5m
            causality_checks.append(verify_strict_causality(p_chk, arm))

    all_complete = bool(disc_audit["complete"] and (val_audit is not None and val_audit["complete"]))
    causality_ok = all(c["passed"] for c in causality_checks) if verify_causality else False

    report: dict[str, Any] = {
        "schema": "bayn.open-microstructure.study-report.v3",
        "status": status,
        "verdict": verdict,
        "inference_allowed": inference_allowed,
        "interpretation_prohibited": interpretation_prohibited,
        "analysis_kind": analysis_kind,
        "validation_previously_observed": validation_previously_observed,
        "generated_at_utc": run_generated_at,
        "family_sha256": fam_hash,
        "freeze_sha256": freeze_sha,
        "freeze_reused_idempotent": freeze_reused,
        "datasets": {
            "open_1m": {
                "catalog_name": "open-1m-2019-2022",
                "sha256": panel_1m.sha256,
                "sessions": panel_1m.num_sessions,
                "symbols": list(panel_1m.symbols),
                "meta_masked_sessions": panel_1m.meta_masked_sessions,
            },
            "core_5m": {
                "catalog_name": "core-5m-2019-2022",
                "sha256": panel_5m.sha256,
                "sessions": panel_5m.num_sessions,
                "symbols": list(panel_5m.symbols),
                "meta_masked_sessions": panel_5m.meta_masked_sessions,
            },
        },
        "freeze": authoritative_freeze_doc,
        "incomplete_pricing_audit": {
            "discovery": disc_audit,
            "validation": val_audit,
        },
        "discovery": {
            "sessions": disc_5m.num_sessions,
            "start_date": disc_5m.dates[0],
            "end_date": disc_5m.dates[-1],
            "complete": disc_audit["complete"],
            "arms": {k: v.summary_dict() for k, v in disc_results.items()},
            "harness": disc_harness,
            "harness_barred_reason": disc_harness_barred_reason,
            "opportunity_ceiling": disc_oc,
            "stresses": disc_stresses,
        },
        "validation": {
            "ran": validation_ran,
            "sessions": val_5m.num_sessions,
            "start_date": val_5m.dates[0],
            "end_date": val_5m.dates[-1],
            "complete": None if val_audit is None else val_audit["complete"],
            "arms": {k: v.summary_dict() for k, v in val_results.items()} if validation_ran else None,
            "harness": val_harness,
            "harness_barred_reason": val_harness_barred_reason,
            "opportunity_ceiling": val_oc,
            "stresses": val_stresses if validation_ran else None,
        },
        "unconstrained_diagnostics": {
            "label": "DIAGNOSTIC_ONLY_NOT_ELIGIBLE_FOR_SELECTION",
            "discovery": {k: v.summary_dict() for k, v in unconstrained_disc.items()},
            "validation": {k: v.summary_dict() for k, v in unconstrained_val.items()} if validation_ran else None,
        },
        "causality_checks": causality_checks,
        "causality_all_passed": causality_ok,
        "all_complete_net_available": all_complete,
    }

    report_bytes = canonical(report)
    _, report_sha = _write_and_verify_artifact(out_path / "study_results.json", report_bytes)

    md = _render_summary_markdown(
        report,
        arms,
        disc_results,
        val_results,
        unconstrained_diagnostic_arms,
        unconstrained_disc,
        unconstrained_val,
    )
    md_bytes = md.encode("utf-8")
    _, md_sha = _write_and_verify_artifact(out_path / "summary.md", md_bytes)

    return {
        "out_dir": str(out_path),
        "status": status,
        "verdict": verdict,
        "inference_allowed": inference_allowed,
        "interpretation_prohibited": interpretation_prohibited,
        "validation_ran": validation_ran,
        "analysis_kind": analysis_kind,
        "validation_previously_observed": validation_previously_observed,
        "locked_arm": locked_arm,
        "discovery_gate_passed": gate_passed,
        "causality_all_passed": causality_ok,
        "all_complete_net_available": all_complete,
        "unpriced_arms": [] if active_audit is None else active_audit["unpriced_arms"],
        "affected_sessions": [] if active_audit is None else active_audit["affected_sessions"],
        "affected_symbols": [] if active_audit is None else active_audit["affected_symbols"],
        "unpriced_causes": {} if active_audit is None else active_audit["causes"],
        "freeze_reused_idempotent": freeze_reused,
        "freeze_sha256": freeze_sha,
        "study_results_sha256": report_sha,
        "summary_md_sha256": md_sha,
    }


def main(argv: Sequence[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Run v50-sized 1m opening-microstructure DEV study.")
    parser.add_argument("--open-1m", default="/workspace/bayn-dev/open-1m-2019-2022.npz")
    parser.add_argument("--core-5m", default="/workspace/bayn-dev/core-5m-2019-2022.npz")
    parser.add_argument("--out-dir", default="/workspace/bayn-dev/results")
    parser.add_argument("--discovery-end", default=DISCOVERY_END_DATE)
    parser.add_argument("--validation-start", default=VALIDATION_START_DATE)
    parser.add_argument("--n-eff", type=int, default=DEFAULT_N_EFF)
    parser.add_argument("--seed", type=int, default=49)
    parser.add_argument("--skip-causality", action="store_true")
    parser.add_argument("--skip-unconstrained-diagnostics", action="store_true")
    parser.add_argument("--analysis-kind", default=DEFAULT_ANALYSIS_KIND)
    parser.add_argument("--fresh-validation", action="store_true")
    args = parser.parse_args(argv)

    result = run_study(
        open_1m_path=args.open_1m,
        core_5m_path=args.core_5m,
        out_dir=args.out_dir,
        discovery_end=args.discovery_end,
        validation_start=args.validation_start,
        n_eff=args.n_eff,
        seed=args.seed,
        verify_causality=not args.skip_causality,
        unconstrained_diagnostic_arms=() if args.skip_unconstrained_diagnostics else UNCONSTRAINED_DIAGNOSTIC_ARMS,
        analysis_kind=args.analysis_kind,
        validation_previously_observed=not args.fresh_validation,
    )
    print(json.dumps(result, indent=2, sort_keys=True))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
