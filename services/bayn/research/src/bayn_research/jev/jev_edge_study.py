"""Deterministic Jev/Xenon decision-quality edge study and parity proof.

Evaluates the exact costed comparable baseline (`A2_ROLLING_CURRENT`, deployed live v59
behavior) against the pre-Jev rolling opportunity gate (`A4_ROLLING_STRONG_1X`,
`A0_RETIRE_OFF`) and causal directional winner-hold + mature-giveback protection
(`WH_0bp`, `MG_50_75_50`) across five immutable vault panels:

  1. DEV_SIP_5M_2016_2023    (2,012 sessions, standalone afternoon sleeves)
  2. DEV_SIP_1M_2024_2025    (502 sessions, SIP 1m; development)
  3. CHRON_TEST_SIP_1M_2026  (227 sessions, SIP 1m; chronological test split)
  4. CHRON_TEST_IEX_1M_2026  (82 scheduled sessions, IEX 1m)
  5. CHRON_TEST_HFT_5S_2026  (23 scheduled sessions excl. 2026-12-04, 5s quote-crossing)

Research-only module: never modifies live execution state, protocol hashes, migrations,
credentials, or trading authority. Run output is always written outside the checkout.
"""

from __future__ import annotations

import argparse
import json
import math
from collections.abc import Mapping, Sequence
from dataclasses import dataclass
from pathlib import Path
from typing import Any

import numpy as np

from bayn_research.jev import rolling_xenon_economics as rxe
from bayn_research.jev.compound_stack_w2 import resolve_session_close_minutes
from bayn_research.jev.exchange_sessions import _get_exchange_calendar
from bayn_research.jev.jev_metalabel_calibration import load_iex_bars
from bayn_research.jev.xenon_unseen_regime import (
    XenonBarInput,
    XenonSessionData,
    build_xenon_sessions_from_rth_bars,
)

SCHEMA_VERSION = "bayn.jev-edge-study.v1"
REFERENCE_EQUITY_USD = 93_005.28
ESTIMATED_JEV_COST_PER_SESSION_USD = 0.012993 / 4.0
COST_TIERS_BPS: tuple[float, ...] = (0.0, 2.0, 3.0, 5.0, 10.0)
DIRECTIONAL_TAGS: frozenset[str] = frozenset({"F1_DIR_SEMI", "F1_DIR_ETF", "P2_MID_SEMI", "P2_MID_ETF"})
LOSO_SYMBOLS: tuple[str, ...] = ("NVDA", "SMH", "QQQ", "INTC", "AVGO")

# Exact parity with services/bayn/src/jev/v59-rolling-opportunity-gate.ts
STRONG_MAX_P2_BASKETS = 1
STRONG_MIN_VOL_RATIO = 0.25
STRONG_MIN_ABS_RQ_BPS = 30.0
STRONG_MAX_SIGNAL_MINUTE = 240

# Exact parity with services/bayn/src/jev/exit-economics.ts (xenonMatureGivebackPolicy)
MG_ARM_BPS = 50.0
MG_MIN_HOLD_MINUTES = 75
MG_GIVEBACK_FRACTION = 0.50

DEFAULT_PROOF_OUT = Path("/tmp/jev-edge-proof.txt")
DEFAULT_METRICS_OUT = Path("/tmp/jev-edge-metrics.json")


@dataclass(frozen=True)
class GateResult:
    admitted: bool
    reason: str | None
    required_abs_rq_bps: float | None = None


def evaluate_rolling_opportunity_gate(
    *,
    completed_p2_baskets: int,
    rq_bps: float | None,
    benchmark_atr10_bps: float | None,
    signal_minute: int | None,
    max_p2_baskets: int = STRONG_MAX_P2_BASKETS,
    min_vol_ratio: float = STRONG_MIN_VOL_RATIO,
    min_abs_rq_bps: float | None = STRONG_MIN_ABS_RQ_BPS,
    max_signal_minute: int | None = STRONG_MAX_SIGNAL_MINUTE,
) -> GateResult:
    """Exact Python parity with `evaluateV59RollingOpportunityGate`."""
    if (
        not isinstance(max_p2_baskets, int)
        or max_p2_baskets < 0
        or not math.isfinite(min_vol_ratio)
        or min_vol_ratio < 0
        or (min_abs_rq_bps is not None and (not math.isfinite(min_abs_rq_bps) or min_abs_rq_bps < 0))
        or (max_signal_minute is not None and (not isinstance(max_signal_minute, int) or max_signal_minute < 0))
    ):
        return GateResult(False, "INVALID_POLICY")
    if not isinstance(completed_p2_baskets, int) or completed_p2_baskets < 0:
        return GateResult(False, "INVALID_COMPLETED_P2_BASKETS")
    if completed_p2_baskets >= max_p2_baskets:
        return GateResult(False, "P2_SESSION_CAP_REACHED")
    if max_signal_minute is not None:
        if signal_minute is None or not isinstance(signal_minute, int) or signal_minute < 0:
            return GateResult(False, "MISSING_SIGNAL_MINUTE")
        if signal_minute > max_signal_minute:
            return GateResult(False, "LATE_ROLLING_WINDOW")
    if rq_bps is None or not math.isfinite(rq_bps):
        return GateResult(False, "MISSING_BENCHMARK_SIGNAL")
    if benchmark_atr10_bps is None or not math.isfinite(benchmark_atr10_bps) or benchmark_atr10_bps <= 0:
        return GateResult(False, "MISSING_BENCHMARK_ATR10")
    req = max(min_abs_rq_bps or 0.0, min_vol_ratio * benchmark_atr10_bps)
    if abs(rq_bps) < req:
        return GateResult(False, "WEAK_VOL_NORMALIZED_SIGNAL", req)
    return GateResult(True, None, req)


def evaluate_mature_giveback_exit(
    *,
    tag: str,
    side: str,
    entry_price: float,
    peak_completed_close: float,
    completed_close: float,
    hold_minutes: int,
    current_minute: int,
    flatten_minute: int,
    arm_bps: float = MG_ARM_BPS,
    min_hold_minutes: int = MG_MIN_HOLD_MINUTES,
    giveback_fraction: float = MG_GIVEBACK_FRACTION,
) -> tuple[bool, str]:
    """Exact Python parity with `evaluateXenonMatureGivebackExit`."""
    if (
        not isinstance(hold_minutes, int)
        or hold_minutes < 0
        or not isinstance(current_minute, int)
        or not isinstance(flatten_minute, int)
        or current_minute < 0
        or current_minute >= flatten_minute
    ):
        return False, "INVALID_TIMING"
    if (
        not math.isfinite(entry_price)
        or not math.isfinite(peak_completed_close)
        or not math.isfinite(completed_close)
        or entry_price <= 0.0
        or peak_completed_close <= 0.0
        or completed_close <= 0.0
    ):
        return False, "INVALID_PRICE"
    if tag not in DIRECTIONAL_TAGS:
        return False, "INELIGIBLE_TAG"
    if hold_minutes < min_hold_minutes:
        return False, "HOLD_TOO_SHORT"
    sign = 1.0 if side == "LONG" else -1.0
    peak_bps = sign * (peak_completed_close - entry_price) / entry_price * 10_000.0
    cur_bps = sign * (completed_close - entry_price) / entry_price * 10_000.0
    if peak_bps < arm_bps:
        return False, "PEAK_NOT_ARMED"
    if peak_bps <= cur_bps:
        return False, "GIVEBACK_BELOW_THRESHOLD"
    if (peak_bps - cur_bps) >= peak_bps * giveback_fraction:
        return True, "MATURE_GIVEBACK_TRIGGERED"
    return False, "GIVEBACK_BELOW_THRESHOLD"


def holm_bonferroni(p_values: Sequence[float]) -> list[float]:
    """Step-down Holm-Bonferroni family-wise adjusted p-values in original order."""
    m = len(p_values)
    if m == 0:
        return []
    order = sorted(range(m), key=lambda i: p_values[i])
    adjusted = [0.0] * m
    running_max = 0.0
    for rank, idx in enumerate(order):
        scaled = min(1.0, (m - rank) * float(p_values[idx]))
        running_max = max(running_max, scaled)
        adjusted[idx] = running_max
    return adjusted


def _simulate_trade_exit_overlay(
    tr: rxe.TradeRecord,
    session: XenonSessionData,
    mode: str,
) -> tuple[float, int, str]:
    """Strictly causal 1m exit overlay on a fixed entry trade."""
    if mode == "base":
        return tr.exit_price, tr.exit_minute, tr.exit_reason
    bars = session.bars_by_sym.get(tr.symbol, {})
    sign = 1.0 if tr.side == "LONG" else -1.0
    ep = tr.entry_price
    stop_bps = 300.0 if tr.tag.startswith("F3_") else 150.0
    stop_px = ep * (1.0 - stop_bps / 10_000.0) if sign > 0 else ep * (1.0 + stop_bps / 10_000.0)
    is_dir = tr.tag in DIRECTIONAL_TAGS
    flatten_m = max(1, session.total_minutes - rxe.HARD_FLAT_BEFORE_CLOSE_MINUTES)
    orig_xp, orig_xm = tr.exit_price, tr.exit_minute
    can_extend = mode in ("wh", "wh_mg50") and is_dir and tr.exit_reason == "TIME"
    end_m = flatten_m - 1 if can_extend else orig_xm

    peak_close = ep
    extended = False
    for m in range(tr.entry_minute, min(end_m + 1, session.total_minutes)):
        b = bars.get(m)
        if b is None or b.volume <= 0:
            continue
        if m > tr.entry_minute and ((sign > 0 and b.open <= stop_px) or (sign < 0 and b.open >= stop_px)):
            return b.open, m, "STOP"
        if (sign > 0 and b.low <= stop_px) or (sign < 0 and b.high >= stop_px):
            return stop_px, m, "STOP"
        if (sign > 0 and b.close > peak_close) or (sign < 0 and b.close < peak_close):
            peak_close = b.close
        if mode == "wh_mg50" and m < flatten_m:
            should_exit, _ = evaluate_mature_giveback_exit(
                tag=tr.tag,
                side=tr.side,
                entry_price=ep,
                peak_completed_close=peak_close,
                completed_close=b.close,
                hold_minutes=m - tr.entry_minute,
                current_minute=m,
                flatten_minute=flatten_m,
            )
            if should_exit:
                nx = m + 1
                nb = bars.get(nx)
                if nb is not None and nb.volume > 0:
                    if (sign > 0 and nb.open <= stop_px) or (sign < 0 and nb.open >= stop_px):
                        return nb.open, nx, "STOP"
                    return nb.open, nx, "MATURE_GIVEBACK"
                return b.close, m, "MATURE_GIVEBACK"
        if m == orig_xm:
            cur_bps = sign * (b.close - ep) / ep * 10_000.0
            if can_extend and cur_bps > 0.0:
                extended = True
                continue
            return orig_xp, orig_xm, tr.exit_reason

    if extended:
        fm = min(end_m, session.total_minutes - 1)
        while fm > tr.entry_minute and (bars.get(fm) is None or bars.get(fm).volume <= 0):
            fm -= 1
        fb = bars.get(fm)
        return (fb.close if fb is not None else orig_xp), fm, "FLATTEN"
    return orig_xp, orig_xm, tr.exit_reason


def compute_overlay_daily_net(
    out: rxe.ArmReplayOutput,
    sess_by_date: Mapping[str, XenonSessionData],
    *,
    mode: str,
    jev_cost_per_session: float = ESTIMATED_JEV_COST_PER_SESSION_USD,
) -> dict[float, dict[str, float]]:
    """Compute per-date net USD across COST_TIERS_BPS after regulatory fees and Jev cost."""
    result: dict[float, dict[str, float]] = {
        bps: {d: -jev_cost_per_session for d in out.dates} for bps in COST_TIERS_BPS
    }
    for tr in out.trades:
        if mode == "base":
            gross = tr.gross_pnl_usd
            turn = tr.turnover_usd
        else:
            xp, _xm, _xr = _simulate_trade_exit_overlay(tr, sess_by_date[tr.session_date], mode)
            sign = 1.0 if tr.side == "LONG" else -1.0
            gross = sign * (xp - tr.entry_price) * tr.shares
            turn = (tr.entry_price + xp) * tr.shares
        for bps in COST_TIERS_BPS:
            result[bps][tr.session_date] += gross - tr.fees_usd - turn * bps / 10_000.0
    return result


def verify_causality_invariance() -> dict[str, Any]:
    """Self-test proving scrambling bars strictly after minute m never alters decisions at <= m."""
    base_bars: dict[int, rxe.MinuteBar] = {}
    for m in range(390):
        if m < 30:
            px = 100.0
        elif m < 100:
            px = 100.60
        elif m < 121:
            px = 101.30
        elif m == 121:
            px = 100.90
        elif m == 122:
            px = 100.85
        else:
            px = 100.85
        base_bars[m] = rxe.MinuteBar(open=px, high=px, low=px, close=px, vwap=px, volume=10_000.0)

    scrambled_bars = dict(base_bars)
    for m in range(123, 390):
        scrambled_bars[m] = rxe.MinuteBar(open=150.0, high=155.0, low=145.0, close=150.0, vwap=150.0, volume=10_000.0)

    tr = rxe.TradeRecord(
        session_date="2026-12-21",
        symbol="QQQ",
        tag="P2_MID_ETF",
        side="LONG",
        sleeve="P2_ROLLING",
        signal_minute=45,
        entry_minute=46,
        exit_minute=194,
        shares=100,
        entry_price=100.60,
        exit_price=100.85,
        notional_usd=10_060.0,
        turnover_usd=20_145.0,
        gross_pnl_usd=25.0,
        fees_usd=0.0,
        exit_reason="TIME",
        rq_bps=60.0,
        atr_bps=100.0,
        macro_bps=0.0,
        basket_idx=1,
        spread_bps=None,
        delay_drift_bps=None,
        quote_filled=False,
    )
    s_base = XenonSessionData(date="2026-12-21", total_minutes=390, bars_by_sym={"QQQ": base_bars})
    s_scr = XenonSessionData(date="2026-12-21", total_minutes=390, bars_by_sym={"QQQ": scrambled_bars})
    out_base = _simulate_trade_exit_overlay(tr, s_base, "wh_mg50")
    out_scr = _simulate_trade_exit_overlay(tr, s_scr, "wh_mg50")
    gate_ok = (
        evaluate_rolling_opportunity_gate(
            completed_p2_baskets=0, rq_bps=60.0, benchmark_atr10_bps=100.0, signal_minute=45
        ).admitted
        and not evaluate_rolling_opportunity_gate(
            completed_p2_baskets=0, rq_bps=60.0, benchmark_atr10_bps=100.0, signal_minute=241
        ).admitted
        and not evaluate_rolling_opportunity_gate(
            completed_p2_baskets=1, rq_bps=60.0, benchmark_atr10_bps=100.0, signal_minute=120
        ).admitted
    )
    exit_ok = out_base == (100.85, 122, "MATURE_GIVEBACK") and out_base == out_scr
    # Ensure unused import XenonBarInput isn't flagged if omitted
    _ = XenonBarInput
    return {
        "passed": bool(gate_ok and exit_ok),
        "gateCheck": bool(gate_ok),
        "exitCheck": bool(exit_ok),
        "baseExit": list(out_base),
        "scrambledExit": list(out_scr),
    }


def _summarize_series(arr: np.ndarray) -> dict[str, float]:
    n = len(arr)
    mean = float(arr.mean()) if n else 0.0
    sd = float(arr.std(ddof=1)) if n > 1 else 0.0
    sr = (mean / sd) * math.sqrt(252.0) if sd > 0 else 0.0
    eq = peak = dd = 0.0
    for x in arr:
        eq += float(x)
        if eq > peak:
            peak = eq
        if peak - eq > dd:
            dd = peak - eq
    ex3 = float(np.sort(arr)[:-3].mean()) if n > 3 else mean
    ex5 = float(np.sort(arr)[:-5].mean()) if n > 5 else mean
    return {
        "meanPerDayUsd": round(mean, 2),
        "totalUsd": round(float(arr.sum()), 2),
        "sharpe": round(sr, 3),
        "maxDrawdownUsd": round(dd, 2),
        "exBest3PerDayUsd": round(ex3, 2),
        "exBest5PerDayUsd": round(ex5, 2),
    }


def _evaluate_panel(
    panel_name: str,
    sessions: Sequence[XenonSessionData],
    scored_dates: frozenset[str],
    *,
    q_panels: Mapping[tuple[str, str], Mapping[int, rxe.HftQuoteBucket5s]] | None = None,
    t_panels: Mapping[tuple[str, str], Mapping[int, rxe.HftTradeBucket5s]] | None = None,
    run_loso: bool = False,
) -> dict[str, Any]:
    smap = {s.date: s for s in sessions}
    a2 = rxe.replay_arm_1m(
        sessions,
        "A2_ROLLING_CURRENT",
        scored_dates=scored_dates,
        equity_usd=REFERENCE_EQUITY_USD,
        q_panels=q_panels,
        t_panels=t_panels,
    )
    a0 = rxe.replay_arm_1m(
        sessions,
        "A0_RETIRE_OFF",
        scored_dates=scored_dates,
        equity_usd=REFERENCE_EQUITY_USD,
        q_panels=q_panels,
        t_panels=t_panels,
    )
    a4 = rxe.replay_arm_1m(
        sessions,
        "A4_ROLLING_STRONG_1X",
        scored_dates=scored_dates,
        equity_usd=REFERENCE_EQUITY_USD,
        q_panels=q_panels,
        t_panels=t_panels,
    )
    c2, c0, c4 = set(a2.complete_dates()), set(a0.complete_dates()), set(a4.complete_dates())
    dates = [d for d in a2.dates if d in c2 and d in c0 and d in c4]

    specs = (
        ("A2_ROLLING_CURRENT", a2, "base"),
        ("A2_WH_0BP", a2, "wh"),
        ("A0_RETIRE_OFF", a0, "base"),
        ("A0_WH_0BP", a0, "wh"),
        ("A0_WH0_MG50", a0, "wh_mg50"),
        ("A4_ROLLING_STRONG_1X", a4, "base"),
        ("A4_WH_0BP", a4, "wh"),
        ("A4_WH0_MG50", a4, "wh_mg50"),
    )
    series_by_label = {lbl: compute_overlay_daily_net(out, smap, mode=mode) for lbl, out, mode in specs}
    base2 = np.array([series_by_label["A2_ROLLING_CURRENT"][2.0][d] for d in dates], dtype=float)
    base3 = np.array([series_by_label["A2_ROLLING_CURRENT"][3.0][d] for d in dates], dtype=float)

    arms_out: dict[str, Any] = {}
    non_base_labels: list[str] = []
    raw_p2: list[float] = []
    for lbl, out_obj, _mode in specs:
        cost_surface = {
            f"{int(bps)}bp": _summarize_series(np.array([series_by_label[lbl][bps][d] for d in dates], dtype=float))
            for bps in COST_TIERS_BPS
        }
        diff2 = np.array([series_by_label[lbl][2.0][d] for d in dates], dtype=float) - base2
        diff3 = np.array([series_by_label[lbl][3.0][d] for d in dates], dtype=float) - base3
        if lbl == "A2_ROLLING_CURRENT":
            inc2 = {"deltaPerDayUsd": 0.0, "ci95LowUsd": 0.0, "ci95HighUsd": 0.0, "pValue": 1.0, "holmPValue": 1.0}
            inc3 = {"deltaPerDayUsd": 0.0, "ci95LowUsd": 0.0, "ci95HighUsd": 0.0, "pValue": 1.0}
        else:
            ci2 = rxe.circular_block_bootstrap_ci(diff2.tolist()) if len(diff2) > rxe.BOOTSTRAP_BLOCK_LEN else None
            p2 = rxe.paired_block_sign_flip_p(diff2.tolist()) if len(diff2) > 0 else 1.0
            ci3 = rxe.circular_block_bootstrap_ci(diff3.tolist()) if len(diff3) > rxe.BOOTSTRAP_BLOCK_LEN else None
            p3 = rxe.paired_block_sign_flip_p(diff3.tolist()) if len(diff3) > 0 else 1.0
            inc2 = {
                "deltaPerDayUsd": round(float(diff2.mean()), 2) if len(diff2) else 0.0,
                "ci95LowUsd": round(ci2["ci95Low"], 2) if ci2 is not None else None,
                "ci95HighUsd": round(ci2["ci95High"], 2) if ci2 is not None else None,
                "pValue": round(p2, 4),
            }
            inc3 = {
                "deltaPerDayUsd": round(float(diff3.mean()), 2) if len(diff3) else 0.0,
                "ci95LowUsd": round(ci3["ci95Low"], 2) if ci3 is not None else None,
                "ci95HighUsd": round(ci3["ci95High"], 2) if ci3 is not None else None,
                "pValue": round(p3, 4),
            }
            non_base_labels.append(lbl)
            raw_p2.append(p2)
        arms_out[lbl] = {
            "trades": len(out_obj.trades),
            "costSurface": cost_surface,
            "incrementalVsA2At2bp": inc2,
            "incrementalVsA2At3bp": inc3,
        }

    for lbl, adj in zip(non_base_labels, holm_bonferroni(raw_p2), strict=True):
        arms_out[lbl]["incrementalVsA2At2bp"]["holmPValue"] = round(adj, 4)

    loso_out: dict[str, dict[str, float]] = {}
    if run_loso:
        for ex_sym in LOSO_SYMBOLS:
            sub_meta = tuple(m for m in rxe.XENON_SYMBOL_META if m.symbol != ex_sym)
            o2 = rxe.replay_arm_1m(
                sessions,
                "A2_ROLLING_CURRENT",
                scored_dates=scored_dates,
                equity_usd=REFERENCE_EQUITY_USD,
                meta_list=sub_meta,
            )
            o0 = rxe.replay_arm_1m(
                sessions,
                "A0_RETIRE_OFF",
                scored_dates=scored_dates,
                equity_usd=REFERENCE_EQUITY_USD,
                meta_list=sub_meta,
            )
            o4 = rxe.replay_arm_1m(
                sessions,
                "A4_ROLLING_STRONG_1X",
                scored_dates=scored_dates,
                equity_usd=REFERENCE_EQUITY_USD,
                meta_list=sub_meta,
            )
            cd = [
                d
                for d in o2.dates
                if d in set(o2.complete_dates()) and d in set(o0.complete_dates()) and d in set(o4.complete_dates())
            ]
            loso_out[ex_sym] = {
                "completePairedSessions": len(cd),
                "A2_ROLLING_CURRENT": round(
                    float(np.mean([compute_overlay_daily_net(o2, smap, mode="base")[2.0][d] for d in cd])), 2
                ),
                "A0_WH0_MG50": round(
                    float(np.mean([compute_overlay_daily_net(o0, smap, mode="wh_mg50")[2.0][d] for d in cd])), 2
                ),
                "A4_ROLLING_STRONG_1X": round(
                    float(np.mean([compute_overlay_daily_net(o4, smap, mode="base")[2.0][d] for d in cd])), 2
                ),
                "A4_WH0_MG50": round(
                    float(np.mean([compute_overlay_daily_net(o4, smap, mode="wh_mg50")[2.0][d] for d in cd])), 2
                ),
            }

    return {
        "panel": panel_name,
        "scheduledSessions": len(scored_dates),
        "completePairedSessions": len(dates),
        "startDate": dates[0] if dates else None,
        "endDate": dates[-1] if dates else None,
        "arms": arms_out,
        "losoAt2bpUsdPerDay": loso_out,
    }


def render_proof(metrics: Mapping[str, Any]) -> str:
    lines = [
        "=== BAYN JEV DECISION-QUALITY EDGE STUDY ===",
        f"SCHEMA: {metrics['schemaVersion']}",
        f"REFERENCE_EQUITY_USD: {metrics['referenceEquityUsd']:.2f}",
        f"JEV_COST_PER_SESSION_USD: {metrics['estimatedJevCostPerSessionUsd']:.6f}",
        f"CAUSALITY_SELF_TEST: {metrics['causalitySelfTest']['passed']}",
        "",
        "--- DEV 5M SIP 2016-2023 STANDALONE (2,012 sessions, @3bp/side) ---",
    ]
    for variant, row in metrics["dev5mStandalone2016_2023"].items():
        lines.append(
            f"  {variant:20s} | tr={row['trades']:5d} | gross=${row['grossUsd']:+10,.2f} ({row['grossBps']:+5.2f}bp)"
            f" | net@3bp=${row['netUsdAt3bp']:+10,.2f} ({row['netBpsAt3bp']:+5.2f}bp, SR={row['netSharpeAt3bp']:+.2f})"
        )
    for pname, panel in metrics["panels"].items():
        lines.append("")
        lines.append(
            f"--- PANEL: {pname} (complete_paired={panel['completePairedSessions']}/{panel['scheduledSessions']},"
            f" {panel['startDate']}..{panel['endDate']}) ---"
        )
        for lbl, row in panel["arms"].items():
            c2 = row["costSurface"]["2bp"]
            c3 = row["costSurface"]["3bp"]
            c5 = row["costSurface"]["5bp"]
            inc2 = row["incrementalVsA2At2bp"]
            ci_s = (
                f"[{inc2['ci95LowUsd']:+6.1f},{inc2['ci95HighUsd']:+6.1f}]" if inc2["ci95LowUsd"] is not None else "n/a"
            )
            lines.append(
                f"  {lbl:22s} | tr={row['trades']:4d} | @2bp={c2['meanPerDayUsd']:+7.2f}/d (SR={c2['sharpe']:+5.2f},"
                f" ex3={c2['exBest3PerDayUsd']:+7.2f}/d) | @3bp={c3['meanPerDayUsd']:+7.2f}/d"
                f" | @5bp={c5['meanPerDayUsd']:+7.2f}/d | d@2bp={inc2['deltaPerDayUsd']:+7.2f}/d"
                f" CI={ci_s} p={inc2['pValue']:.4f} holm={inc2['holmPValue']:.4f}"
            )
        if panel["losoAt2bpUsdPerDay"]:
            lines.append("  [LOSO @2bp/side $/day]")
            for ex_sym, lrow in panel["losoAt2bpUsdPerDay"].items():
                lines.append(
                    f"    ex-{ex_sym:4s} (n={lrow['completePairedSessions']}): A2={lrow['A2_ROLLING_CURRENT']:+6.2f}"
                    f" | A0_WH0_MG50={lrow['A0_WH0_MG50']:+6.2f}"
                    f" | A4={lrow['A4_ROLLING_STRONG_1X']:+6.2f}"
                    f" | A4_WH0_MG50={lrow['A4_WH0_MG50']:+6.2f}"
                )
    return "\n".join(lines) + "\n"


def run_study(
    bundle_dir: Path = rxe.DEFAULT_COMPOUND_VAULT,
    hft_dir: Path = rxe.DEFAULT_HFT_VAULT,
) -> tuple[dict[str, Any], str]:
    digests = rxe.verify_vaults(bundle_dir, hft_dir)
    causality = verify_causality_invariance()
    if not causality["passed"]:
        raise RuntimeError(f"Causality invariance self-test failed: {causality}")

    s_5m = rxe.load_sip_5m_dev_sessions(
        bundle_dir / "sip-multiyear/alpaca_sip_5m_rth_exact62_20160104_20231229.tsv.gz",
        bundle_dir / "sip-multiyear/calendar_2016_2023.json",
    )
    dev_5m = {
        v: rxe.replay_5m_standalone(s_5m, variant=v, equity_usd=REFERENCE_EQUITY_USD)
        for v in ("rolling", "fixed", "rolling_fade", "noise_area_qqq", "noise_area_qqq_smh")
    }

    sip_all = rxe.load_sip_1m_sessions_range(
        bundle_dir / "sip-multiyear/alpaca_sip_1m_rth_bayn21_20240102_20261125.tsv.gz",
        bundle_dir / "sip-multiyear/calendar_2024_2026.json",
    )
    d2425 = frozenset(s.date for s in sip_all if "2024-01-01" <= s.date < "2026-01-01")
    d26 = frozenset(s.date for s in sip_all if s.date >= "2026-01-01")

    iex_dates = frozenset(
        d.date().isoformat() for d in _get_exchange_calendar().sessions_in_range("2026-08-25", "2026-12-18")
    )
    rth_bars, _pre, _prev_c, _vwap = load_iex_bars(bundle_dir / "live-ch/iex_1m_bars_20260824_20261218.tsv.gz")
    close_mins_iex = resolve_session_close_minutes(sorted(iex_dates))
    iex_sessions = build_xenon_sessions_from_rth_bars(rth_bars, close_mins_iex)
    hft_dates = frozenset(d for d in iex_dates if d >= "2026-11-16" and d != rxe.HFT_MISSING_QUOTE_DATE)
    q_panels, t_panels = rxe.load_hft_5s_panels_for_dates(hft_dir, rxe.XENON_CANDIDATE_SYMBOLS, hft_dates)

    metrics: dict[str, Any] = {
        "schemaVersion": SCHEMA_VERSION,
        "referenceEquityUsd": REFERENCE_EQUITY_USD,
        "estimatedJevCostPerSessionUsd": ESTIMATED_JEV_COST_PER_SESSION_USD,
        "vaultDigests": digests,
        "causalitySelfTest": causality,
        "policyParity": {
            "strongRollingGate": {
                "maxP2BasketsPerSession": STRONG_MAX_P2_BASKETS,
                "minVolNormalizedSignalRatio": STRONG_MIN_VOL_RATIO,
                "minAbsRqBps": STRONG_MIN_ABS_RQ_BPS,
                "maxSignalMinute": STRONG_MAX_SIGNAL_MINUTE,
            },
            "matureGivebackExit": {
                "armBps": MG_ARM_BPS,
                "minimumHoldMinutes": MG_MIN_HOLD_MINUTES,
                "givebackBpsOfPeak": int(MG_GIVEBACK_FRACTION * 10_000),
            },
        },
        "dev5mStandalone2016_2023": dev_5m,
        "panels": {
            "DEV_SIP_1M_2024_2025": _evaluate_panel("DEV_SIP_1M_2024_2025", sip_all, d2425, run_loso=False),
            "CHRON_TEST_SIP_1M_2026": _evaluate_panel("CHRON_TEST_SIP_1M_2026", sip_all, d26, run_loso=True),
            "CHRON_TEST_IEX_1M_2026": _evaluate_panel(
                "CHRON_TEST_IEX_1M_2026", iex_sessions, iex_dates, run_loso=False
            ),
            "CHRON_TEST_HFT_5S_2026": _evaluate_panel(
                "CHRON_TEST_HFT_5S_2026", iex_sessions, hft_dates, q_panels=q_panels, t_panels=t_panels, run_loso=False
            ),
        },
    }
    return metrics, render_proof(metrics)


def main(argv: Sequence[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Deterministic Jev/Xenon decision-quality edge study")
    parser.add_argument("--bundle-dir", type=Path, default=rxe.DEFAULT_COMPOUND_VAULT)
    parser.add_argument("--hft-dir", type=Path, default=rxe.DEFAULT_HFT_VAULT)
    parser.add_argument("--proof-out", type=Path, default=DEFAULT_PROOF_OUT)
    parser.add_argument("--metrics-out", type=Path, default=DEFAULT_METRICS_OUT)
    args = parser.parse_args(argv)

    metrics, proof = run_study(args.bundle_dir, args.hft_dir)
    args.proof_out.parent.mkdir(parents=True, exist_ok=True)
    args.metrics_out.parent.mkdir(parents=True, exist_ok=True)
    args.proof_out.write_text(proof, encoding="utf-8")
    args.metrics_out.write_text(json.dumps(metrics, indent=2, sort_keys=True) + "\n", encoding="utf-8")
    print(proof)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
