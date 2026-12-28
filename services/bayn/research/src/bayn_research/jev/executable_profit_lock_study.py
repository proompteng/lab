"""Deterministic multi-panel research proof for executable winner retention.

Evaluates the spread-guarded, sustained-peak, mature resting stop-limit profit lock
(`bayn.xenon-executable-profit-lock-policy.v1`) against:
  - BASE (unchanged exits)
  - BAR_MG50 (active bar-based mature giveback: 50bp arm, 75m hold, 50% giveback)
  - Q_V5_UNGUARDED (unguarded 30bp arm, 75m hold, 50% giveback with delay)
  - REM60_ACTIVE (remaining-time <=60m, 50bp arm, 50% giveback)
  - EPL_RAT_50_75_50 (frozen `xenonExecutableProfitLockPolicy`)
  - EPL_RAT_30_75_50 (30bp arm sensitivity)

Panels:
  1. DEV_SIP_5M_2016_2023   (2,010 complete sessions, standalone rolling)
  2. DEV_SIP_1M_2024_2025   (474 complete sessions, A2_ROLLING_CURRENT)
  3. CHRON_TEST_SIP_1M_2026 (227 complete sessions, A2_ROLLING_CURRENT)
  4. CHRON_TEST_HFT_5S_2026 (11 complete SIP+HFT5s overlap sessions, apples-to-apples IEX 5s)
  5. DEV_DEC21_24_1S_ACTUAL (4 sessions incl. zero-trade Dec 21-22, 7 actual v59 RTs)
  6. DIAG_DEC28_1S_ACTUAL   (optional diagnostic only, never included in promotion gates)

Research-only module: never modifies live protocol hashes, order submission, migrations,
or cluster state. Outputs stay strictly outside the checkout and omit raw quotes/account IDs.
"""

from __future__ import annotations

import argparse
import csv
import gzip
import hashlib
import json
import math
from collections import defaultdict, deque
from collections.abc import Mapping, Sequence
from dataclasses import dataclass
from datetime import UTC, datetime
from pathlib import Path
from typing import Any, Literal

import numpy as np

from bayn_research.jev.rolling_xenon_economics import (
    DEFAULT_COMPOUND_VAULT,
    DEFAULT_HFT_VAULT,
    WARMUP_SESSIONS,
    TradeRecord,
    _is_valid_minute_bar,
    _select_hft_quote,
    _session_open_utc_ms,
    calculate_historical_regulatory_fees,
    circular_block_bootstrap_ci,
    is_rolling_xenon_minute,
    load_hft_5s_panels_for_dates,
    load_sip_1m_sessions_range,
    load_sip_5m_dev_sessions,
    max_drawdown_usd,
    paired_block_sign_flip_p,
    replay_arm_1m,
    verify_vaults,
)
from bayn_research.jev.xenon_unseen_regime import XENON_CANDIDATE_SYMBOLS, load_sip_1m_pre2026_sessions

EQUITY_USD = 93_005.28
BPS_SCALE = 10_000
QUANTITY_SCALE = 1_000_000_000
MIN_STOP_SEPARATION_MICROS = 10_000
COST_TIERS_BPS: tuple[float, ...] = (0.0, 2.0, 3.0, 5.0)
RAT_SLIPPAGE_STRESS_BPS: tuple[float, ...] = (0.0, 2.0, 5.0, 10.0)
DIR_TAGS: frozenset[str] = frozenset({"F1_DIR_SEMI", "F1_DIR_ETF", "P2_MID_SEMI", "P2_MID_ETF"})
BOOTSTRAP_DRAWS = 5_000
BOOTSTRAP_BLOCK_LEN = 5
BOOTSTRAP_SEED = 20261228
DEFAULT_EQUITY_MICROS_TICK_THRESHOLD = 1_000_000


@dataclass(frozen=True)
class ExecutableProfitLockPolicy:
    arm_bps: int = 50
    minimum_hold_minutes: int = 75
    giveback_bps_of_peak: int = 5_000
    maximum_spread_bps: int = 15
    minimum_sustained_peak_seconds: int = 15
    minimum_market_separation_bps: int = 10
    maximum_quote_age_ms: int = 10_000
    maximum_sustained_gap_seconds: int = 10


DEFAULT_EPL_POLICY = ExecutableProfitLockPolicy()
SENSITIVITY_EPL_30_POLICY = ExecutableProfitLockPolicy(arm_bps=30)


@dataclass(frozen=True)
class QuoteTracePoint:
    tick_ns: int
    event_ns: int
    ingest_ns: int
    price_micros: int
    opposite_price_micros: int | None
    displayed_shares: int
    still_displayed: bool = True


@dataclass(frozen=True)
class ProfitLockTraceResult:
    samples: int
    tight_samples: int
    rejected_wide_spread_samples: int
    missing_spread_samples: int
    sustained_peak_gross_micros: int | None
    armed_tick_ns: int | None
    armed_stop_micros: int | None
    final_stop_micros: int | None
    ratchet_update_count: int
    triggered_tick_ns: int | None
    triggered_stop_micros: int | None
    triggered_fill_micros: int | None
    triggered_full_size_confirmed: bool | None
    triggered_gross_micros: int | None


def _ceil_div_signed(numerator: int, denominator: int) -> int:
    if denominator <= 0:
        raise ValueError("denominator must be strictly positive")
    return -((-numerator) // denominator)


def _quantize_equity_price_micros(price_micros: int, direction: Literal["DOWN", "UP"]) -> int:
    if price_micros <= 0:
        return 0
    inc = 10_000 if price_micros >= DEFAULT_EQUITY_MICROS_TICK_THRESHOLD else 100
    if direction == "DOWN":
        return (price_micros // inc) * inc
    return ((price_micros + inc - 1) // inc) * inc


def is_tight_two_sided_quote_micros(bid_micros: int, ask_micros: int, maximum_spread_bps: int) -> bool:
    """Exact integer parity mirror of TS `isTightTwoSidedQuoteMicros`."""
    if bid_micros <= 0 or ask_micros < bid_micros or maximum_spread_bps < 0:
        return False
    return (ask_micros - bid_micros) * 20_000 <= maximum_spread_bps * (ask_micros + bid_micros)


def evaluate_executable_profit_lock(
    *,
    side: Literal["LONG", "SHORT"],
    entry_notional_micros: int,
    quantity_atoms: int,
    entry_completed_ns: int,
    first_exit_ns: int,
    quotes: Sequence[QuoteTracePoint],
    policy: ExecutableProfitLockPolicy = DEFAULT_EPL_POLICY,
    cutoff_ns: int | None = None,
    initial_stop_micros: int | None = None,
) -> ProfitLockTraceResult | None:
    """Exact integer-micros parity mirror of TS `evaluateExecutableProfitLockQuoteTrace`."""
    if entry_notional_micros <= 0 or quantity_atoms <= 0 or entry_completed_ns >= first_exit_ns:
        return None
    if cutoff_ns is not None and (cutoff_ns < entry_completed_ns or cutoff_ns > first_exit_ns):
        return None
    if initial_stop_micros is not None and initial_stop_micros <= 0:
        return None

    long = side == "LONG"
    sign = 1 if long else -1
    age_ns = policy.maximum_quote_age_ms * 1_000_000
    min_hold_ns = policy.minimum_hold_minutes * 60 * 1_000_000_000
    sustained_span_ns = policy.minimum_sustained_peak_seconds * 1_000_000_000
    max_gap_ns = policy.maximum_sustained_gap_seconds * 1_000_000_000
    retain_bps = BPS_SCALE - policy.giveback_bps_of_peak

    prev_tick_ns = entry_completed_ns
    last_tight_tick_ns: int | None = None
    window: deque[tuple[int, int]] = deque()
    tight_samples = 0
    rejected_wide = 0
    missing_spread = 0
    sustained_peak_gross: int | None = None
    active_stop: int | None = None
    armed_tick: int | None = None
    armed_stop: int | None = None
    ratchet_updates = 0
    trig_tick: int | None = None
    trig_stop: int | None = None
    trig_fill: int | None = None
    trig_full: bool | None = None
    trig_gross: int | None = None

    for q in quotes:
        if q.price_micros <= 0 or q.displayed_shares <= 0:
            return None
        if q.opposite_price_micros is not None and q.opposite_price_micros <= 0:
            return None
        if (
            q.tick_ns <= prev_tick_ns
            or q.tick_ns >= first_exit_ns
            or q.event_ns <= entry_completed_ns
            or q.event_ns > q.ingest_ns
            or q.ingest_ns > q.tick_ns
            or (q.tick_ns - q.event_ns) > age_ns
        ):
            return None
        prev_tick_ns = q.tick_ns

        if q.opposite_price_micros is None:
            missing_spread += 1
            continue
        bid_m = q.price_micros if long else q.opposite_price_micros
        ask_m = q.opposite_price_micros if long else q.price_micros
        if bid_m > ask_m:
            return None
        if not is_tight_two_sided_quote_micros(bid_m, ask_m, policy.maximum_spread_bps):
            rejected_wide += 1
            continue

        tight_samples += 1
        if cutoff_ns is not None and q.tick_ns >= cutoff_ns:
            continue

        full_confirmed = (q.displayed_shares * QUANTITY_SCALE >= quantity_atoms) and q.still_displayed

        if active_stop is not None:
            crossed = (q.price_micros <= active_stop) if long else (q.price_micros >= active_stop)
            if crossed:
                fill_m = min(q.price_micros, active_stop) if long else max(q.price_micros, active_stop)
                exit_val = (fill_m * quantity_atoms) // QUANTITY_SCALE
                trig_tick = q.tick_ns
                trig_stop = active_stop
                trig_fill = fill_m
                trig_full = full_confirmed
                trig_gross = sign * (exit_val - entry_notional_micros)
                break

        exit_val = (q.price_micros * quantity_atoms) // QUANTITY_SCALE
        gross = sign * (exit_val - entry_notional_micros)
        if last_tight_tick_ns is not None and (q.tick_ns - last_tight_tick_ns) > max_gap_ns:
            window.clear()
        last_tight_tick_ns = q.tick_ns
        window.append((q.tick_ns, gross))
        while len(window) >= 2 and (q.tick_ns - window[1][0]) >= sustained_span_ns:
            window.popleft()
        if len(window) >= 2 and (q.tick_ns - window[0][0]) >= sustained_span_ns:
            floor_gross = min(g for _, g in window)
            if sustained_peak_gross is None or floor_gross > sustained_peak_gross:
                sustained_peak_gross = floor_gross

        if (
            sustained_peak_gross is not None
            and (q.tick_ns - entry_completed_ns) >= min_hold_ns
            and sustained_peak_gross > 0
            and sustained_peak_gross * BPS_SCALE >= entry_notional_micros * policy.arm_bps
        ):
            locked_gross = (sustained_peak_gross * retain_bps) // BPS_SCALE
            target_notional = entry_notional_micros + sign * locked_gross
            if target_notional > 0:
                raw_stop = (
                    (target_notional * QUANTITY_SCALE) // quantity_atoms
                    if long
                    else _ceil_div_signed(target_notional * QUANTITY_SCALE, quantity_atoms)
                )
                cand_stop = _quantize_equity_price_micros(raw_stop, "DOWN" if long else "UP")
                beats_init = initial_stop_micros is None or sign * (cand_stop - initial_stop_micros) > 0
                beats_active = active_stop is None or sign * (cand_stop - active_stop) > 0
                sep = sign * (q.price_micros - cand_stop)
                separated = (
                    sep >= MIN_STOP_SEPARATION_MICROS
                    and sep * BPS_SCALE >= q.price_micros * policy.minimum_market_separation_bps
                )
                if cand_stop > 0 and beats_init and beats_active and separated:
                    active_stop = cand_stop
                    ratchet_updates += 1
                    if armed_tick is None:
                        armed_tick = q.tick_ns
                        armed_stop = cand_stop

    return ProfitLockTraceResult(
        samples=len(quotes),
        tight_samples=tight_samples,
        rejected_wide_spread_samples=rejected_wide,
        missing_spread_samples=missing_spread,
        sustained_peak_gross_micros=sustained_peak_gross,
        armed_tick_ns=armed_tick,
        armed_stop_micros=armed_stop,
        final_stop_micros=active_stop,
        ratchet_update_count=ratchet_updates,
        triggered_tick_ns=trig_tick,
        triggered_stop_micros=trig_stop,
        triggered_fill_micros=trig_fill,
        triggered_full_size_confirmed=trig_full,
        triggered_gross_micros=trig_gross,
    )


def _sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as fh:
        for chunk in iter(lambda: fh.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def _verify_sha256sums(directory: Path) -> int:
    sums_path = directory / "SHA256SUMS"
    if not sums_path.is_file():
        raise FileNotFoundError(f"Missing SHA256SUMS in {directory}")
    count = 0
    for line in sums_path.read_text(encoding="utf-8").splitlines():
        line = line.strip()
        if not line:
            continue
        expected, rel = line.split(None, 1)
        rel = rel.lstrip("*")
        target = directory / rel
        if not target.is_file():
            raise FileNotFoundError(f"Manifest entry missing: {target}")
        actual = _sha256_file(target)
        if actual != expected:
            raise ValueError(f"SHA-256 mismatch for {target}: expected {expected}, got {actual}")
        count += 1
    return count


def _iso_to_ns(ts: str) -> int:
    if "." in ts:
        base, frac = ts[:-1].split(".", 1)
    else:
        base, frac = ts[:-1], "0"
    dt = datetime.strptime(base, "%Y-%m-%dT%H:%M:%S").replace(tzinfo=UTC)
    return int(dt.timestamp()) * 1_000_000_000 + int(frac.ljust(9, "0")[:9])


def _iso_to_ms(ts: str) -> int:
    return _iso_to_ns(ts) // 1_000_000


def _summarize_arm(
    dates: Sequence[str],
    base_net_by_date: Mapping[str, float],
    cand_net_by_date: Mapping[str, float],
    *,
    gross_by_date: Mapping[str, float],
    turnover_by_date: Mapping[str, float],
    fees_by_date: Mapping[str, float],
    triggers: int,
    armed: int = 0,
    cost_bps_headline: float = 2.0,
) -> dict[str, Any]:
    b_arr = [base_net_by_date[d] for d in dates]
    c_arr = [cand_net_by_date[d] for d in dates]
    diff = [c - b for c, b in zip(c_arr, b_arr, strict=True)]
    mean_c = float(np.mean(c_arr)) if c_arr else 0.0
    mean_b = float(np.mean(b_arr)) if b_arr else 0.0
    mean_d = float(np.mean(diff)) if diff else 0.0
    std_d = float(np.std(diff)) if len(diff) > 1 else 0.0
    sr_d = (mean_d / std_d * math.sqrt(252.0)) if std_d > 0.0 else 0.0
    dd_base = max_drawdown_usd(b_arr)
    dd_cand = max_drawdown_usd(c_arr)
    ci_dict = (
        circular_block_bootstrap_ci(
            diff,
            n_draws=BOOTSTRAP_DRAWS,
            block_len=BOOTSTRAP_BLOCK_LEN,
            seed=BOOTSTRAP_SEED,
        )
        if len(diff) >= BOOTSTRAP_BLOCK_LEN
        else None
    )
    ci_lo = ci_dict["ci95Low"] if ci_dict is not None else None
    ci_hi = ci_dict["ci95High"] if ci_dict is not None else None
    p_val = (
        paired_block_sign_flip_p(
            diff,
            n_draws=BOOTSTRAP_DRAWS,
            block_len=BOOTSTRAP_BLOCK_LEN,
            seed=BOOTSTRAP_SEED,
        )
        if len(diff) >= BOOTSTRAP_BLOCK_LEN and any(x != 0.0 for x in diff)
        else 1.0
    )
    sorted_d = sorted(diff, reverse=True)
    ex_top5 = float(np.sum(sorted_d[5:])) if len(sorted_d) > 5 else 0.0
    cost_surface: dict[str, float] = {}
    for tier in COST_TIERS_BPS:
        tier_vals = [
            gross_by_date[d] - fees_by_date[d] - turnover_by_date[d] * (tier / float(BPS_SCALE)) for d in dates
        ]
        cost_surface[f"{tier:g}bp"] = round(float(np.mean(tier_vals)) if tier_vals else 0.0, 2)
    return {
        "days": len(dates),
        "armed": armed,
        "triggers": triggers,
        "baselineDailyUsd": round(mean_b, 2),
        "candidateDailyUsd": round(mean_c, 2),
        "deltaDailyUsd": round(mean_d, 2),
        "headlineCostBps": cost_bps_headline,
        "deltaSharpe": round(sr_d, 3),
        "maxDrawdownDeltaUsd": round(dd_cand - dd_base, 2),
        "ci95LowUsd": round(float(ci_lo), 2) if ci_lo is not None else None,
        "ci95HighUsd": round(float(ci_hi), 2) if ci_hi is not None else None,
        "pairedSignFlipP": round(float(p_val), 4),
        "exTop5DeltaTotalUsd": round(ex_top5, 2),
        "positiveDays": sum(1 for x in diff if x > 0.0),
        "changedDays": sum(1 for x in diff if x != 0.0),
        "costSurfacePerDayUsd": cost_surface,
    }


def _eval_bar_panel(
    panel_name: str,
    dates: list[str],
    trades: Sequence[tuple[str, str, int, int, int, int, float, float, int, float, str, str]],
    bars_lookup: Mapping[str, Mapping[str, Mapping[int, Any]]],
    *,
    bar_step: int,
) -> dict[str, Any]:
    """Evaluate baseline vs bar-based exits across 1m or 5m SIP panels."""

    def run_arm(
        mode: str,
        arm_bps: int,
        thresh_m: int,
        gb_frac: float,
        extra_stop_slip_bps: float = 0.0,
    ) -> dict[str, Any]:
        g_by = {d: 0.0 for d in dates}
        t_by = {d: 0.0 for d in dates}
        f_by = {d: 0.0 for d in dates}
        triggers = 0
        armed = 0
        for dt, _sym, sign, em, xm, max_ex, epx, xpx, sh, fees, tag, exit_reason in trades:
            if dt not in g_by:
                continue
            bg = sign * (xpx - epx) * sh
            bt = (epx + xpx) * sh
            if mode == "base" or tag not in DIR_TAGS:
                g_by[dt] += bg
                t_by[dt] += bt
                f_by[dt] += fees
                continue
            bars = bars_lookup[dt][_sym]
            pk = 0.0
            rf: float | None = None
            was_armed = False
            npx: float | None = None
            xm_end = xm + bar_step if exit_reason in ("TIME", "FLATTEN", "STOP") else xm
            for m in range(em, xm_end, bar_step):
                b = bars.get(m)
                if b is None or b.close <= 0.0:
                    continue
                if mode == "ratchet" and rf is not None:
                    fpx = epx * (1.0 + sign * rf / float(BPS_SCALE))
                    if (sign == 1 and b.open <= fpx) or (sign == -1 and b.open >= fpx):
                        npx = b.open * (1.0 - sign * extra_stop_slip_bps / float(BPS_SCALE))
                        break
                    if (sign == 1 and b.low <= fpx) or (sign == -1 and b.high >= fpx):
                        npx = fpx * (1.0 - sign * extra_stop_slip_bps / float(BPS_SCALE))
                        break
                if m >= xm:
                    break
                ret = sign * (b.close / epx - 1.0) * float(BPS_SCALE)
                if ret > pk:
                    pk = ret
                hold_m = (m + bar_step) - em
                rem_m = max_ex - (m + bar_step)
                mature = (rem_m <= thresh_m and hold_m >= 45) if mode == "rem_active" else (hold_m >= thresh_m)
                if not mature or pk < float(arm_bps):
                    continue
                if mode == "ratchet":
                    cf = pk * (1.0 - gb_frac)
                    if ret - cf >= 10.0 and (rf is None or cf > rf):
                        rf = cf
                        was_armed = True
                else:
                    if (pk - ret) >= pk * gb_frac:
                        nb = bars.get(m + bar_step)
                        npx = nb.open if nb is not None and nb.open > 0.0 else xpx
                        break
            if was_armed:
                armed += 1
            if npx is None:
                g_by[dt] += bg
                t_by[dt] += bt
                f_by[dt] += fees
            else:
                triggers += 1
                g_by[dt] += sign * (npx - epx) * sh
                t_by[dt] += (epx + npx) * sh
                f_by[dt] += fees
        n2 = {d: g_by[d] - f_by[d] - t_by[d] * 0.0002 for d in dates}
        return {"gross": g_by, "turnover": t_by, "fees": f_by, "net2": n2, "triggers": triggers, "armed": armed}

    base = run_arm("base", 999_999, 999, 0.5)
    arms_spec = [
        ("BASE", "base", 999_999, 999, 0.5, 0.0),
        ("BAR_MG50_75m_50", "active", 50, 75, 0.5, 0.0),
        ("Q_V5_30_75m_50_BAR", "active", 30, 75, 0.5, 0.0),
        ("REM60_50_50_ACTIVE", "rem_active", 50, 60, 0.5, 0.0),
        ("BAR_PROXY_RAT_50_75_50", "ratchet", 50, 75, 0.5, 0.0),
        ("BAR_PROXY_RAT_30_75_50", "ratchet", 30, 75, 0.5, 0.0),
    ]
    arms_out: dict[str, Any] = {}
    for name, mode, arm_b, thr, gb, slip in arms_spec:
        res = base if name == "BASE" else run_arm(mode, arm_b, thr, gb, slip)
        arms_out[name] = _summarize_arm(
            dates,
            base["net2"],
            res["net2"],
            gross_by_date=res["gross"],
            turnover_by_date=res["turnover"],
            fees_by_date=res["fees"],
            triggers=res["triggers"],
            armed=res["armed"],
        )
    stress_out: dict[str, float] = {}
    for extra in RAT_SLIPPAGE_STRESS_BPS:
        res_s = run_arm("ratchet", 50, 75, 0.5, extra)
        delta_s = float(np.mean([res_s["net2"][d] - base["net2"][d] for d in dates])) if dates else 0.0
        stress_out[f"+{extra:g}bp"] = round(delta_s, 2)
    return {
        "panel": panel_name,
        "basis": "UNGUARDED_BAR_CLOSE_RATCHET_PROXY",
        "limitations": (
            "OHLC bar panels lack two-sided quote spread and 15s sustained-peak evidence; "
            "BAR_PROXY_RAT_* arms are unguarded bar-close proxies, not the guarded EPL quote policy."
        ),
        "completeDays": len(dates),
        "trades": len(trades),
        "arms": arms_out,
        "barProxy50StopSlippageStressDeltaPerDayUsd": stress_out,
    }


def _collect_5m_rolling_trades(
    sessions: Sequence[Any],
) -> tuple[list[str], list[tuple[str, str, int, int, int, int, float, float, int, float, str, str]]]:
    dates: list[str] = []
    trades: list[tuple[str, str, int, int, int, int, float, float, int, float, str, str]] = []
    for sess in sessions:
        total_m = sess.total_minutes
        flatten_m = max(5, total_m - 5)
        phase_close = min(325, flatten_m - 5)
        open_pos: dict[str, dict[str, Any]] = {}
        stopped_sides: set[tuple[str, int]] = set()
        inc = False
        sess_trades: list[tuple[str, str, int, int, int, int, float, float, int, float, str, str]] = []
        for m in range(0, total_m, 5):
            for sym in list(open_pos.keys()):
                pos = open_pos[sym]
                if m < pos["entry_m"]:
                    continue
                b = sess.bars_by_sym.get(sym, {}).get(m)
                if not _is_valid_minute_bar(b):
                    inc = True
                    continue
                s = int(pos["dir"])
                ex: float | None = None
                hit_stop = False
                if s == 1 and b.low <= pos["stop"]:
                    ex = min(b.open, pos["stop"])
                    hit_stop = True
                elif s == -1 and b.high >= pos["stop"]:
                    ex = max(b.open, pos["stop"])
                    hit_stop = True
                elif m >= pos["max_ex"]:
                    ex = b.close
                if ex is not None:
                    if hit_stop:
                        stopped_sides.add((sym, s))
                    sh = int(pos["shares"])
                    fees = calculate_historical_regulatory_fees(sh, pos["ent_px"] * sh, ex * sh, s, sess.date)
                    sess_trades.append(
                        (
                            sess.date,
                            sym,
                            s,
                            int(pos["entry_m"]),
                            m,
                            int(pos["max_ex"]),
                            float(pos["ent_px"]),
                            float(ex),
                            sh,
                            float(fees),
                            "P2_MID_SEMI" if sym != "QQQ" else "P2_MID_ETF",
                            "STOP" if hit_stop else ("FLATTEN" if m >= flatten_m else "TIME"),
                        )
                    )
                    del open_pos[sym]
            if is_rolling_xenon_minute(m, flatten_m) and m + 5 < phase_close:
                qbars = sess.bars_by_sym.get("QQQ", {})
                if m in qbars and (m - 30) in qbars and qbars[m - 30].close > 0:
                    rq = (qbars[m].close / qbars[m - 30].close - 1.0) * 10_000.0
                    if abs(rq) >= 15.0:
                        d = 1 if rq > 0 else -1
                        cands = []
                        for sym in ("NVDA", "SMH", "AMD", "AVGO", "INTC", "MU", "MRVL"):
                            sb = sess.bars_by_sym.get(sym, {})
                            if m in sb and (m - 30) in sb and sb[m - 30].close > 0:
                                rs = (sb[m].close / sb[m - 30].close - 1.0) * 10_000.0
                                cands.append((d * (rs - rq), sym))
                        cands.sort(reverse=True)
                        picks = [cands[0][1], "SMH", "QQQ"] if cands else []
                        seen: set[str] = set()
                        for sym in picks:
                            if sym in seen or sym in open_pos or (sym, d) in stopped_sides:
                                continue
                            seen.add(sym)
                            nb = sess.bars_by_sym.get(sym, {}).get(m + 5)
                            cb = sess.bars_by_sym.get(sym, {}).get(m)
                            if not _is_valid_minute_bar(nb) or not _is_valid_minute_bar(cb):
                                continue
                            ent_px = nb.open
                            stop_px = cb.close * (1.0 - d * 0.015)
                            sh = int((EQUITY_USD * 0.30) // ent_px)
                            if sh < 1:
                                continue
                            open_pos[sym] = {
                                "dir": d,
                                "entry_m": m + 5,
                                "ent_px": ent_px,
                                "stop": stop_px,
                                "shares": sh,
                                "max_ex": min(m + 5 + 145, phase_close),
                            }
        if not inc and not open_pos:
            dates.append(sess.date)
            trades.extend(sess_trades)
    return dates, trades


def _convert_1m_trades(
    sessions: Sequence[Any],
    out_trades: Sequence[TradeRecord],
    dates: Sequence[str],
) -> list[tuple[str, str, int, int, int, int, float, float, int, float, str, str]]:
    smap = {s.date: s for s in sessions}
    dset = set(dates)
    converted: list[tuple[str, str, int, int, int, int, float, float, int, float, str, str]] = []
    for tr in out_trades:
        if tr.session_date not in dset:
            continue
        sess = smap[tr.session_date]
        flatten_m = sess.total_minutes - 5
        phase_close = min(329, flatten_m - 5)
        nom_exit = (
            min(tr.entry_minute + 149, phase_close)
            if tr.sleeve == "P2_ROLLING"
            else min(tr.entry_minute + 119, flatten_m)
        )
        converted.append(
            (
                tr.session_date,
                tr.symbol,
                1 if tr.side == "LONG" else -1,
                tr.entry_minute,
                tr.exit_minute,
                nom_exit,
                tr.entry_price,
                tr.exit_price,
                tr.shares,
                tr.fees_usd,
                tr.tag,
                tr.exit_reason,
            )
        )
    return converted


def _resolve_hft_exit_ms(open_ms: int, exit_minute: int, exit_reason: str) -> int:
    """Resolve HFT baseline/cutoff clock from replay_arm_1m's recorded exit minute and reason.

    TIME and FLATTEN exits fill at bar `exit_minute` close (`exit_minute + 1`), whereas open-filled
    exits (pending rebalance/phase exits) and intrabar stops anchor conservatively at `exit_minute` open.
    """
    if exit_reason in ("TIME", "FLATTEN"):
        return open_ms + (exit_minute + 1) * 60_000
    return open_ms + exit_minute * 60_000


def _eval_hft_5s_panel(
    sessions: Sequence[Any],
    scored_dates: frozenset[str],
    hft_dir: Path,
) -> dict[str, Any]:
    out = replay_arm_1m(sessions, "A2_ROLLING_CURRENT", scored_dates=scored_dates, equity_usd=EQUITY_USD)
    sip_dates = sorted(out.complete_dates())
    q_panels, t_panels = load_hft_5s_panels_for_dates(hft_dir, XENON_CANDIDATE_SYMBOLS, frozenset(sip_dates))
    smap = {s.date: s for s in sessions}

    raw_timelines: list[tuple[TradeRecord, int, int, float, list[QuoteTracePoint], dict[int, int]]] = []
    incomplete_hft_dates: set[str] = set()
    for tr in out.trades:
        if tr.session_date not in sip_dates:
            continue
        open_ms = _session_open_utc_ms(tr.session_date)
        # In rolling_xenon_economics.replay_arm_1m, entry_minute already indexes the fill bar open
        # (ent_px = nb.open, entry_min = m + 1).
        entry_ms = open_ms + tr.entry_minute * 60_000
        exit_ms = _resolve_hft_exit_ms(open_ms, tr.exit_minute, tr.exit_reason)
        sess = smap[tr.session_date]
        flatten_m = sess.total_minutes - 5
        phase_close = min(329, flatten_m - 5)
        nom_exit_m = (
            min(tr.entry_minute + 149, phase_close)
            if tr.sleeve == "P2_ROLLING"
            else min(tr.entry_minute + 119, flatten_m)
        )
        qp = q_panels.get((tr.symbol, tr.session_date), {})
        tp = t_panels.get((tr.symbol, tr.session_date), {})
        is_long = tr.side == "LONG"
        bq = _select_hft_quote(qp, exit_ms, max_stale_ms=30_000)
        if bq is None:
            incomplete_hft_dates.add(tr.session_date)
            continue
        base_iex_px = (bq.last_bid_micros if is_long else bq.last_ask_micros) / 1e6
        pts: list[QuoteTracePoint] = []
        t_extremes: dict[int, int] = {}
        for bms in sorted(qp.keys()):
            ts_end_ms = bms + 5_000
            if ts_end_ms <= entry_ms or ts_end_ms >= exit_ms:
                continue
            q = qp[bms]
            if q.last_bid_micros <= 0 or q.last_ask_micros < q.last_bid_micros:
                continue
            if q.last_bid_size <= 0 or q.last_ask_size <= 0:
                continue
            pts.append(
                QuoteTracePoint(
                    tick_ns=ts_end_ms * 1_000_000,
                    event_ns=ts_end_ms * 1_000_000,
                    ingest_ns=ts_end_ms * 1_000_000,
                    price_micros=q.last_bid_micros if is_long else q.last_ask_micros,
                    opposite_price_micros=q.last_ask_micros if is_long else q.last_bid_micros,
                    displayed_shares=int(q.last_bid_size if is_long else q.last_ask_size),
                )
            )
            tb = tp.get(bms)
            if tb is not None:
                t_extremes[ts_end_ms * 1_000_000] = tb.low_micros if is_long else tb.high_micros
        raw_timelines.append((tr, entry_ms * 1_000_000, nom_exit_m, base_iex_px, pts, t_extremes))

    dates = [d for d in sip_dates if d not in incomplete_hft_dates]
    valid_dates = set(dates)
    timelines = [row for row in raw_timelines if row[0].session_date in valid_dates]

    def run_epl(policy: ExecutableProfitLockPolicy | None, name: str) -> dict[str, Any]:
        g_by = {d: 0.0 for d in dates}
        t_by = {d: 0.0 for d in dates}
        f_by = {d: 0.0 for d in dates}
        triggers = 0
        armed = 0
        for tr, entry_ns, _nom_m, base_px, pts, _t_ext in timelines:
            sign = 1 if tr.side == "LONG" else -1
            if policy is None or tr.tag not in DIR_TAGS:
                g_by[tr.session_date] += sign * (base_px - tr.entry_price) * tr.shares
                t_by[tr.session_date] += (tr.entry_price + base_px) * tr.shares
                f_by[tr.session_date] += tr.fees_usd
                continue
            res = evaluate_executable_profit_lock(
                side=tr.side,
                entry_notional_micros=round(tr.entry_price * tr.shares * 1_000_000),
                quantity_atoms=tr.shares * QUANTITY_SCALE,
                entry_completed_ns=entry_ns,
                first_exit_ns=(pts[-1].tick_ns + 1_000_000_000) if pts else (entry_ns + 60_000_000_000),
                quotes=pts,
                policy=policy,
            )
            if res is not None and res.armed_tick_ns is not None:
                armed += 1
            if res is not None and res.triggered_fill_micros is not None:
                triggers += 1
                fpx = res.triggered_fill_micros / 1e6
                g_by[tr.session_date] += sign * (fpx - tr.entry_price) * tr.shares
                t_by[tr.session_date] += (tr.entry_price + fpx) * tr.shares
                f_by[tr.session_date] += tr.fees_usd
            else:
                g_by[tr.session_date] += sign * (base_px - tr.entry_price) * tr.shares
                t_by[tr.session_date] += (tr.entry_price + base_px) * tr.shares
                f_by[tr.session_date] += tr.fees_usd
        n2 = {d: g_by[d] - f_by[d] - t_by[d] * 0.0002 for d in dates}
        return {"gross": g_by, "turnover": t_by, "fees": f_by, "net2": n2, "triggers": triggers, "armed": armed}

    def run_v5_unguarded() -> dict[str, Any]:
        g_by = {d: 0.0 for d in dates}
        t_by = {d: 0.0 for d in dates}
        f_by = {d: 0.0 for d in dates}
        triggers = 0
        for tr, entry_ns, _nom_m, base_px, pts, _t_ext in timelines:
            sign = 1 if tr.side == "LONG" else -1
            if tr.tag not in DIR_TAGS:
                g_by[tr.session_date] += sign * (base_px - tr.entry_price) * tr.shares
                t_by[tr.session_date] += (tr.entry_price + base_px) * tr.shares
                f_by[tr.session_date] += tr.fees_usd
                continue
            cost_m = round(tr.entry_price * tr.shares * 1_000_000)
            pk_g: int | None = None
            fpx: float | None = None
            for q in pts:
                g = sign * (q.price_micros * tr.shares - cost_m)
                if pk_g is None or g > pk_g:
                    pk_g = g
                if (
                    (q.tick_ns - entry_ns) >= 75 * 60 * 1_000_000_000
                    and pk_g * BPS_SCALE >= cost_m * 30
                    and (pk_g - g) * BPS_SCALE >= pk_g * 5_000
                ):
                    tgt_ns = q.tick_ns + 20_000_000_000
                    fq = next((p2 for p2 in pts if p2.tick_ns >= tgt_ns), None)
                    fpx = (fq.price_micros / 1e6) if fq is not None else base_px
                    break
            if fpx is None:
                g_by[tr.session_date] += sign * (base_px - tr.entry_price) * tr.shares
                t_by[tr.session_date] += (tr.entry_price + base_px) * tr.shares
            else:
                triggers += 1
                g_by[tr.session_date] += sign * (fpx - tr.entry_price) * tr.shares
                t_by[tr.session_date] += (tr.entry_price + fpx) * tr.shares
            f_by[tr.session_date] += tr.fees_usd
        n2 = {d: g_by[d] - f_by[d] - t_by[d] * 0.0002 for d in dates}
        return {"gross": g_by, "turnover": t_by, "fees": f_by, "net2": n2, "triggers": triggers, "armed": 0}

    base = run_epl(None, "BASE")
    v5 = run_v5_unguarded()
    epl50 = run_epl(DEFAULT_EPL_POLICY, "EPL_RAT_50_75_50")
    epl30 = run_epl(SENSITIVITY_EPL_30_POLICY, "EPL_RAT_30_75_50")
    return {
        "panel": "CHRON_TEST_HFT_5S_2026",
        "completeDays": len(dates),
        "incompleteSessionsCount": len(incomplete_hft_dates),
        "incompleteSessions": sorted(incomplete_hft_dates),
        "trades": len(timelines),
        "basis": "APPLES_TO_APPLES_IEX_5S_EXIT_VS_IEX_5S_EXIT",
        "arms": {
            "BASE": _summarize_arm(
                dates,
                base["net2"],
                base["net2"],
                gross_by_date=base["gross"],
                turnover_by_date=base["turnover"],
                fees_by_date=base["fees"],
                triggers=0,
            ),
            "Q_V5_UNGUARDED_D20S": _summarize_arm(
                dates,
                base["net2"],
                v5["net2"],
                gross_by_date=v5["gross"],
                turnover_by_date=v5["turnover"],
                fees_by_date=v5["fees"],
                triggers=v5["triggers"],
            ),
            "EPL_RAT_50_75_50": _summarize_arm(
                dates,
                base["net2"],
                epl50["net2"],
                gross_by_date=epl50["gross"],
                turnover_by_date=epl50["turnover"],
                fees_by_date=epl50["fees"],
                triggers=epl50["triggers"],
                armed=epl50["armed"],
            ),
            "EPL_RAT_30_75_50": _summarize_arm(
                dates,
                base["net2"],
                epl30["net2"],
                gross_by_date=epl30["gross"],
                turnover_by_date=epl30["turnover"],
                fees_by_date=epl30["fees"],
                triggers=epl30["triggers"],
                armed=epl30["armed"],
            ),
        },
    }


def _eval_dec21_24_panel(current_dir: Path) -> dict[str, Any]:
    _verify_sha256sums(current_dir)
    paper_path = current_dir / "paper.csv"
    with paper_path.open(encoding="utf-8") as fh:
        fills = list(csv.DictReader(fh))
    inv: dict[str, float] = defaultdict(float)
    open_rt: dict[str, dict[str, Any]] = {}
    rts: list[dict[str, Any]] = []
    for row in fills:
        sym = row["symbol"]
        qty = float(row["shares"])
        px = float(row["price_usd"])
        side = row["side"]
        t = row["fill_utc"]
        signed = qty if side == "BUY" else -qty
        prev = inv[sym]
        nxt = round(prev + signed, 6)
        if prev == 0.0:
            open_rt[sym] = {
                "day": t[:10],
                "sym": sym,
                "side": "LONG" if signed > 0 else "SHORT",
                "entries": [(qty, px, t)],
                "exits": [],
            }
        elif (prev > 0 and signed > 0) or (prev < 0 and signed < 0):
            open_rt[sym]["entries"].append((qty, px, t))
        else:
            open_rt[sym]["exits"].append((qty, px, t))
            if nxt == 0.0:
                rts.append(open_rt.pop(sym))
        inv[sym] = nxt

    dates = ["2026-12-21", "2026-12-22", "2026-12-23", "2026-12-24"]
    base_gross = {d: 0.0 for d in dates}
    epl_gross = {d: 0.0 for d in dates}
    epl_triggers = 0
    epl_armed = 0
    trade_summaries: list[dict[str, Any]] = []
    for rt in rts:
        day, sym, side = rt["day"], rt["sym"], rt["side"]
        long = side == "LONG"
        sign = 1 if long else -1
        qty = round(sum(q for q, _, _ in rt["entries"]))
        cost_micros = round(sum(q * p for q, p, _ in rt["entries"]) * 1_000_000)
        exit_micros = round(sum(q * p for q, p, _ in rt["exits"]) * 1_000_000)
        act_gross = sign * (exit_micros - cost_micros) / 1e6
        base_gross[day] += act_gross
        t_in_ms = max(_iso_to_ms(t) for _, _, t in rt["entries"])
        t_out_ms = min(_iso_to_ms(t) for _, _, t in rt["exits"])
        by_tick: dict[int, tuple[int, int, int, int, int, int]] = {}
        qpath = current_dir / f"scratch/price-tape/{day}-{sym}-quotes.tsv"
        with qpath.open(encoding="utf-8") as fh:
            for line in fh:
                p = line.rstrip("\n").split("\t")
                _ts_ms, ev_ms, ing_ms = int(p[0]), int(p[1]), int(p[2])
                bid_m, bsz = round(float(p[3]) * 1_000_000), int(float(p[4]))
                ask_m, asz = round(float(p[5]) * 1_000_000), int(float(p[6]))
                if ing_ms <= t_in_ms or ing_ms >= t_out_ms or ev_ms <= t_in_ms or ev_ms > ing_ms:
                    continue
                tick_ms = ((ing_ms + 999) // 1_000) * 1_000
                if tick_ms <= t_in_ms or tick_ms >= t_out_ms:
                    continue
                prev = by_tick.get(tick_ms)
                if prev is None or (ing_ms, ev_ms) >= (prev[1], prev[0]):
                    by_tick[tick_ms] = (ev_ms, ing_ms, bid_m, bsz, ask_m, asz)
        pts: list[QuoteTracePoint] = []
        for tick_ms in sorted(by_tick):
            ev_ms, ing_ms, bid_m, bsz, ask_m, asz = by_tick[tick_ms]
            if (tick_ms - ev_ms) > 10_000:
                continue
            if bid_m <= 0 or ask_m < bid_m or bsz <= 0 or asz <= 0:
                continue
            pts.append(
                QuoteTracePoint(
                    tick_ns=tick_ms * 1_000_000,
                    event_ns=ev_ms * 1_000_000,
                    ingest_ns=ing_ms * 1_000_000,
                    price_micros=bid_m if long else ask_m,
                    opposite_price_micros=ask_m if long else bid_m,
                    displayed_shares=bsz if long else asz,
                )
            )
        res = evaluate_executable_profit_lock(
            side=side,
            entry_notional_micros=cost_micros,
            quantity_atoms=qty * QUANTITY_SCALE,
            entry_completed_ns=t_in_ms * 1_000_000,
            first_exit_ns=t_out_ms * 1_000_000,
            quotes=pts,
            policy=DEFAULT_EPL_POLICY,
        )
        new_gross = act_gross
        if res is not None and res.armed_tick_ns is not None:
            epl_armed += 1
        if res is not None and res.triggered_fill_micros is not None:
            epl_triggers += 1
            exit_val = (res.triggered_fill_micros * qty) / 1e6
            new_gross = sign * (res.triggered_fill_micros * qty - cost_micros) / 1e6 - exit_val * 0.0002
        epl_gross[day] += new_gross
        trade_summaries.append(
            {
                "date": day,
                "symbol": sym,
                "side": side,
                "actualGrossUsd": round(act_gross, 2),
                "eplGrossUsd": round(new_gross, 2),
                "rejectedWideStubs": res.rejected_wide_spread_samples if res else 0,
                "armed": res.armed_tick_ns is not None if res else False,
                "triggered": res.triggered_tick_ns is not None if res else False,
            }
        )
    return {
        "panel": "DEV_DEC21_24_1S_ACTUAL",
        "completeDays": 4,
        "trades": len(rts),
        "actualGrossPerDayUsd": round(sum(base_gross.values()) / 4.0, 2),
        "epl50GrossPerDayUsd": round(sum(epl_gross.values()) / 4.0, 2),
        "epl50DeltaGrossPerDayUsd": round((sum(epl_gross.values()) - sum(base_gross.values())) / 4.0, 2),
        "epl50Armed": epl_armed,
        "epl50Triggered": epl_triggers,
        "tradeSummaries": trade_summaries,
        "note": "Mixed Dec 21-24 protocols; 2bp extra exit drag charged on modified exits; dev/diagnostic only.",
    }


def _eval_dec28_diagnostic(session_dir: Path) -> dict[str, Any]:
    _verify_sha256sums(session_dir)
    fills: dict[str, dict[str, Any]] = defaultdict(lambda: {"buys": [], "sells": [], "sym": ""})
    with (session_dir / "fills.psv").open(encoding="utf-8") as fh:
        for row in csv.DictReader(fh, delimiter="|"):
            n = row["n"]
            fills[n]["sym"] = row["symbol"]
            rec = (int(row["qty_atoms"]), int(row["price_atoms"]), _iso_to_ns(row["at"]))
            if row["side"] == "BUY":
                fills[n]["buys"].append(rec)
            else:
                fills[n]["sells"].append(rec)

    quotes_by_sym: dict[str, list[tuple[int, int, int, int, int, int]]] = defaultdict(list)
    with gzip.open(session_dir / "iex.tsv.gz", "rt", encoding="utf-8") as fh:
        for line in fh:
            p = line.rstrip("\n").split("\t")
            quotes_by_sym[p[0]].append((int(p[1]), int(p[2]), int(p[3]), int(p[4]), int(p[5]), int(p[6])))

    tot_act = 0.0
    tot_epl = 0.0
    per_trade: list[dict[str, Any]] = []
    for n in sorted(fills.keys(), key=int):
        tr = fills[n]
        sym = tr["sym"]
        qty_atoms = sum(q for q, _, _ in tr["buys"])
        qty_shares = qty_atoms // QUANTITY_SCALE
        cost_m = sum((q * p) // 1_000_000_000_000 for q, p, _ in tr["buys"])
        exit_m = sum((q * p) // 1_000_000_000_000 for q, p, _ in tr["sells"])
        act_gross = (exit_m - cost_m) / 1e6
        tot_act += act_gross
        start_ns = max(t for _, _, t in tr["buys"])
        end_ns = min(t for _, _, t in tr["sells"])

        by_sec: dict[int, tuple[int, int, int, int, int, int]] = {}
        for ev, ing, bid, ask, bs, as_ in quotes_by_sym[sym]:
            if ing <= start_ns or ing >= end_ns or ev <= start_ns or ev > ing:
                continue
            t1 = ((ing + 999_999_999) // 1_000_000_000) * 1_000_000_000
            if t1 >= end_ns:
                continue
            prev = by_sec.get(t1)
            if prev is None or (ing, ev) >= (prev[1], prev[0]):
                by_sec[t1] = (ev, ing, bid, ask, bs, as_)
        pts = [
            QuoteTracePoint(
                tick_ns=t1,
                event_ns=val[0],
                ingest_ns=val[1],
                price_micros=val[2],
                opposite_price_micros=val[3],
                displayed_shares=val[4],
            )
            for t1, val in sorted(by_sec.items())
            if (t1 - val[0]) <= 10_000_000_000 and val[2] > 0 and val[3] >= val[2] and val[4] > 0 and val[5] > 0
        ]
        res = evaluate_executable_profit_lock(
            side="LONG",
            entry_notional_micros=cost_m,
            quantity_atoms=qty_atoms,
            entry_completed_ns=start_ns,
            first_exit_ns=end_ns,
            quotes=pts,
            policy=DEFAULT_EPL_POLICY,
        )
        new_gross = act_gross
        if res is not None and res.triggered_fill_micros is not None:
            exit_val = (res.triggered_fill_micros * qty_shares) / 1e6
            new_gross = (res.triggered_fill_micros * qty_shares - cost_m) / 1e6 - exit_val * 0.0002
        tot_epl += new_gross
        per_trade.append(
            {
                "trade": n,
                "symbol": sym,
                "shares": qty_shares,
                "actualGrossUsd": round(act_gross, 2),
                "eplGrossUsd": round(new_gross, 2),
                "rejectedWideSamples": res.rejected_wide_spread_samples if res else 0,
                "armed": res.armed_tick_ns is not None if res else False,
                "triggered": res.triggered_tick_ns is not None if res else False,
                "triggeredFullSizeConfirmed": res.triggered_full_size_confirmed if res else None,
            }
        )
    return {
        "panel": "DIAG_DEC28_1S_ACTUAL",
        "diagnosticOnly": True,
        "includedInPromotionGates": False,
        "actualGrossUsd": round(tot_act, 2),
        "epl50GrossUsd": round(tot_epl, 2),
        "epl50DeltaGrossUsd": round(tot_epl - tot_act, 2),
        "trades": per_trade,
    }


def _render_markdown(metrics: Mapping[str, Any]) -> str:
    lines = [
        "# Executable Winner Retention Study (`xenon-executable-profit-lock.v1`)",
        "",
        f"- **Verdict**: `{metrics['verdict']}` (`grantsLiveCapitalAuthority: false`)",
        f"- **Reference equity**: `${metrics['equityUsd']:,.2f}`",
        (
            "- **Policy**: `50bp` arm, `75m` min hold, `50%` peak giveback, "
            "`<=15bp` two-sided spread guard, `>=15s` sustained peak, "
            "`>=10bp` & `>=$0.01` market separation."
        ),
        (
            "- **Basis note**: SIP OHLC panels use unguarded bar-close ratchet proxies "
            "(`BAR_PROXY_RAT_*`); HFT 5s, Dec 21-24 1s, and Dec 28 1s run the guarded quote evaluator (`EPL_RAT_*`)."
        ),
        "",
        "## Multi-Panel Summary (+2bp/side headline)",
        "",
        "| Panel | Days | Trades | Arm | Net $/d | Delta vs Base $/d | SR(d) | Triggered |",
        "|---|---:|---:|---|---:|---:|---:|---:|",
    ]
    for panel_key in (
        "DEV_SIP_5M_2016_2023",
        "DEV_SIP_1M_2024_2025",
        "CHRON_TEST_SIP_1M_2026",
        "CHRON_TEST_HFT_5S_2026",
    ):
        p = metrics["panels"][panel_key]
        for arm_name, a in p["arms"].items():
            lines.append(
                f"| {panel_key} | {p['completeDays']} | {p['trades']} | {arm_name} | "
                f"${a['candidateDailyUsd']:+.2f} | ${a['deltaDailyUsd']:+.2f} | "
                f"{a['deltaSharpe']:+.3f} | {a['triggers']} |"
            )
    d21 = metrics["panels"].get("DEV_DEC21_24_1S_ACTUAL")
    if d21 is not None:
        lines.extend(
            [
                "",
                "## Dec 21-24 1s IEX PAPER Panel (Dev Only, Mixed Protocols)",
                (
                    f"- Actual gross/d: `${d21['actualGrossPerDayUsd']:+.2f}` -> "
                    f"EPL50 gross/d: `${d21['epl50GrossPerDayUsd']:+.2f}` "
                    f"(delta `${d21['epl50DeltaGrossPerDayUsd']:+.2f}/d`, "
                    f"armed={d21['epl50Armed']}, triggered={d21['epl50Triggered']})."
                ),
            ]
        )
    d28 = metrics.get("diagnosticDec28")
    if d28 is not None:
        lines.extend(
            [
                "",
                "## Dec 28 Diagnostic Only (Excluded from Promotion Gates)",
                (
                    f"- Actual gross: `${d28['actualGrossUsd']:+.2f}` -> "
                    f"EPL50 gross: `${d28['epl50GrossUsd']:+.2f}` "
                    f"(delta `${d28['epl50DeltaGrossUsd']:+.2f}`)."
                ),
            ]
        )
    return "\n".join(lines) + "\n"


def run_study(
    *,
    bundle_dir: Path = DEFAULT_COMPOUND_VAULT,
    hft_dir: Path = DEFAULT_HFT_VAULT,
    current_dir: Path | None = None,
    session_dir: Path | None = None,
) -> dict[str, Any]:
    digests = verify_vaults(bundle_dir, hft_dir)
    sip_5m_path = bundle_dir / "sip-multiyear/alpaca_sip_5m_rth_exact62_20160104_20231229.tsv.gz"
    cal_1623_path = bundle_dir / "sip-multiyear/calendar_2016_2023.json"
    sip_1m_path = bundle_dir / "sip-multiyear/alpaca_sip_1m_rth_bayn21_20240102_20261125.tsv.gz"
    cal_2426_path = bundle_dir / "sip-multiyear/calendar_2024_2026.json"

    s_5m = load_sip_5m_dev_sessions(sip_5m_path, cal_1623_path)
    dates_5m, trades_5m = _collect_5m_rolling_trades(s_5m)
    panel_5m = _eval_bar_panel(
        "DEV_SIP_5M_2016_2023",
        dates_5m,
        trades_5m,
        {s.date: s.bars_by_sym for s in s_5m},
        bar_step=5,
    )

    s_dev_1m = load_sip_1m_pre2026_sessions(sip_1m_path, cal_2426_path, end_date_exclusive="2026-01-01")
    out_dev_1m = replay_arm_1m(s_dev_1m, "A2_ROLLING_CURRENT", equity_usd=EQUITY_USD)
    dates_dev_1m = list(out_dev_1m.complete_dates())
    panel_dev_1m = _eval_bar_panel(
        "DEV_SIP_1M_2024_2025",
        dates_dev_1m,
        _convert_1m_trades(s_dev_1m, out_dev_1m.trades, dates_dev_1m),
        {s.date: s.bars_by_sym for s in s_dev_1m},
        bar_step=1,
    )

    s_test_raw = load_sip_1m_sessions_range(
        sip_1m_path, cal_2426_path, start_date_inclusive="2026-01-01", end_date_exclusive="2027-01-01"
    )
    s_test_1m = [*s_dev_1m[-WARMUP_SESSIONS:], *s_test_raw]
    test_dates = frozenset(s.date for s in s_test_raw)
    out_test_1m = replay_arm_1m(s_test_1m, "A2_ROLLING_CURRENT", scored_dates=test_dates, equity_usd=EQUITY_USD)
    dates_test_1m = list(out_test_1m.complete_dates())
    panel_test_1m = _eval_bar_panel(
        "CHRON_TEST_SIP_1M_2026",
        dates_test_1m,
        _convert_1m_trades(s_test_1m, out_test_1m.trades, dates_test_1m),
        {s.date: s.bars_by_sym for s in s_test_1m},
        bar_step=1,
    )

    hft_sip_dates = frozenset(s.date for s in s_test_raw if s.date >= "2026-11-11")
    panel_hft = _eval_hft_5s_panel(s_test_1m, hft_sip_dates, hft_dir)

    panels: dict[str, Any] = {
        "DEV_SIP_5M_2016_2023": panel_5m,
        "DEV_SIP_1M_2024_2025": panel_dev_1m,
        "CHRON_TEST_SIP_1M_2026": panel_test_1m,
        "CHRON_TEST_HFT_5S_2026": panel_hft,
    }
    if current_dir is not None and current_dir.is_dir():
        panels["DEV_DEC21_24_1S_ACTUAL"] = _eval_dec21_24_panel(current_dir)

    result: dict[str, Any] = {
        "schemaVersion": "bayn.executable-profit-lock-study.v1",
        "policyId": "xenon-executable-profit-lock.v1",
        "grantsLiveCapitalAuthority": False,
        "verdict": "SHADOW_CANDIDATE_NOT_5X_LIVE",
        "equityUsd": EQUITY_USD,
        "vaultDigests": digests,
        "panels": panels,
    }
    if session_dir is not None and session_dir.is_dir():
        result["diagnosticDec28"] = _eval_dec28_diagnostic(session_dir)
    return result


def main(argv: Sequence[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Run deterministic executable profit-lock multi-panel study.")
    parser.add_argument("--bundle-dir", type=Path, default=DEFAULT_COMPOUND_VAULT)
    parser.add_argument("--hft-dir", type=Path, default=DEFAULT_HFT_VAULT)
    parser.add_argument("--current-dir", type=Path, default=None)
    parser.add_argument("--session-dir", type=Path, default=None)
    parser.add_argument("--out-dir", type=Path, required=True)
    args = parser.parse_args(argv)

    args.out_dir.mkdir(parents=True, exist_ok=True)
    metrics = run_study(
        bundle_dir=args.bundle_dir,
        hft_dir=args.hft_dir,
        current_dir=args.current_dir,
        session_dir=args.session_dir,
    )
    (args.out_dir / "metrics.json").write_text(json.dumps(metrics, indent=2, sort_keys=True) + "\n", encoding="utf-8")
    (args.out_dir / "summary.md").write_text(_render_markdown(metrics), encoding="utf-8")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
