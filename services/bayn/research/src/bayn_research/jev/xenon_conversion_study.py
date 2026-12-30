"""Reproducible multi-panel evaluation of Bayn V60 signal-to-PnL conversion policy.

Evaluates the 0-DOF ``opening_core_winner_hold_v1`` conversion bundle against the
current V60 baseline strictly inside unchanged V60 risk budgets:
  - Per-order executable stop-limit risk budget: 70bp (1x) / 210bp (3x)
  - Aggregate open executable stop-limit risk:  375bp (1x) / 1,125bp (3x)
  - Gross / Net / Per-symbol caps: 2.5x / 1.667x / 1.5x (1x) and 3.0x / 3.0x / 1.5x (3x)
  - Reg-T DTBP 4.0x equity, 150% short collateral, 20bp stop-limit collar, $3,000 min notional
  - Causal session reentry (``POST_WIN_SAME_ONLY_AND_MAX_2``) + 15m post-stop side cooldown
  - Unconditional ``META < 2022-06-09`` masking

Research-only module: never modifies live protocol hashes, order submission, migrations,
or cluster state. Outputs stay strictly outside the checkout (default ``/tmp/``).
"""

from __future__ import annotations

import argparse
import json
import math
import sys
from collections import defaultdict
from collections.abc import Mapping, Sequence
from dataclasses import asdict, dataclass, replace
from pathlib import Path
from typing import Any

import numpy as np

from bayn_research.jev import rolling_xenon_economics as rxe
from bayn_research.jev import xenon_unseen_regime as xur
from bayn_research.jev.hft_ofi_microstructure import HftQuoteBucket5s, HftTradeBucket5s
from bayn_research.jev.jev_metalabel_calibration import load_iex_bars

SCHEMA_VERSION = "bayn.xenon-conversion-study.v1"
DEFAULT_EQUITY_USD = 93_005.28
META_TICKER_CUTOFF_DATE = "2022-06-09"
COST_TIERS_BPS: tuple[float, ...] = (0.0, 2.0, 3.0, 5.0, 10.0)
HEADLINE_COST_BPS = 3.0
STOP_COLLAR_BPS = 20.0
MIN_ORDER_NOTIONAL_USD = 3_000.0
MAX_CONCURRENT_POSITIONS = 4
BP_MULTIPLIER = 4.0
SHORT_COLLATERAL_RATIO = 1.5
HFT_LATENCY_MS = 20_000
HFT_MISSING_QUOTE_DATE = "2026-12-04"

DEFAULT_BUNDLE_DIR = Path("/var/cache/agents-shared/bayn/jev-compound-v1")
DEFAULT_HFT_DIR = Path("/var/cache/agents-shared/bayn/jev-hft-pack-v1")
DEFAULT_OUT_JSON = Path("/tmp/xenon-conversion-metrics.json")
DEFAULT_OUT_MD = Path("/tmp/xenon-conversion-report.md")

ALL_PANELS: tuple[str, ...] = (
    "DEV_SIP_5M_2016_2023",
    "DEV_SIP_1M_2024_2025",
    "CHRON_SIP_1M_2026",
    "CHRON_IEX_1M_2026",
    "CHRON_HFT_5S_2026",
)


@dataclass(frozen=True)
class ConversionArmSpec:
    arm_id: str
    description: str
    enable_p2: bool
    enable_w1b_etf: bool
    enable_w1b_drop: bool
    winner_hold_check_minute: int | None
    risk_mult: float
    unclamped_10bp: bool = False


ARMS: tuple[ConversionArmSpec, ...] = (
    ConversionArmSpec(
        arm_id="B0_V60_BASE_1X",
        description="V60 baseline 1x (rolling P2_MID, F3_W1B rebalance, fixed 119m pre-noon hold)",
        enable_p2=True,
        enable_w1b_etf=True,
        enable_w1b_drop=True,
        winner_hold_check_minute=None,
        risk_mult=1.0,
    ),
    ConversionArmSpec(
        arm_id="A1_RETIRE_P2_1X",
        description="1x + retire rolling midday P2_MID",
        enable_p2=False,
        enable_w1b_etf=True,
        enable_w1b_drop=True,
        winner_hold_check_minute=None,
        risk_mult=1.0,
    ),
    ConversionArmSpec(
        arm_id="A2_RETIRE_P2_W1B_1X",
        description="1x + retire P2_MID and 10:00 ET F3_W1B rebalance",
        enable_p2=False,
        enable_w1b_etf=False,
        enable_w1b_drop=False,
        winner_hold_check_minute=None,
        risk_mult=1.0,
    ),
    ConversionArmSpec(
        arm_id="A3_OPENING_CORE_WH119_1X",
        description="1x opening_core_winner_hold_v1 (retire P2_MID + F3_W1B + 119m Winner-Hold)",
        enable_p2=False,
        enable_w1b_etf=False,
        enable_w1b_drop=False,
        winner_hold_check_minute=119,
        risk_mult=1.0,
    ),
    ConversionArmSpec(
        arm_id="B0_V60_BASE_3X",
        description="V60 baseline 3x (rolling P2_MID, F3_W1B rebalance, fixed 119m pre-noon hold)",
        enable_p2=True,
        enable_w1b_etf=True,
        enable_w1b_drop=True,
        winner_hold_check_minute=None,
        risk_mult=3.0,
    ),
    ConversionArmSpec(
        arm_id="A3_OPENING_CORE_WH119_3X",
        description="3x opening_core_winner_hold_v1 (retire P2_MID + F3_W1B + 119m Winner-Hold)",
        enable_p2=False,
        enable_w1b_etf=False,
        enable_w1b_drop=False,
        winner_hold_check_minute=119,
        risk_mult=3.0,
    ),
)


@dataclass(frozen=True)
class ConversionTrade:
    session_date: str
    symbol: str
    tag: str
    side: str
    entry_minute: int
    exit_minute: int
    shares: int
    entry_price: float
    exit_price: float
    notional_usd: float
    turnover_usd: float
    gross_pnl_usd: float
    fees_usd: float
    exit_reason: str
    extended: bool


@dataclass(frozen=True)
class ConversionReplayResult:
    panel: str
    arm_id: str
    dates: tuple[str, ...]
    trades: tuple[ConversionTrade, ...]
    hft_fills: int
    hft_attempts: int


def _get_session_bar(sess: xur.XenonSessionData, symbol: str, minute: int) -> Any | None:
    if symbol == "META" and sess.date < META_TICKER_CUTOFF_DATE:
        return None
    return sess.bars_by_sym.get(symbol, {}).get(minute)


def simulate_conversion_arm(
    sessions: Sequence[xur.XenonSessionData],
    spec: ConversionArmSpec,
    *,
    panel_name: str,
    is_5m: bool = False,
    scored_dates: frozenset[str] | None = None,
    q_panels: Mapping[tuple[str, str], Mapping[int, HftQuoteBucket5s]] | None = None,
    t_panels: Mapping[tuple[str, str], Mapping[int, HftTradeBucket5s]] | None = None,
    equity_usd: float = DEFAULT_EQUITY_USD,
) -> ConversionReplayResult:
    """Run strictly causal sequential replay for one conversion arm under exact V60 risk budgets."""
    syms = list(xur.XENON_CANDIDATE_SYMBOLS)
    meta_list = list(xur.XENON_SYMBOL_META)
    step = 5 if is_5m else 1
    m_open_sig = 0 if is_5m else 1
    m_w1b_sig = 25 if is_5m else 29
    hold_m_init = spec.winner_hold_check_minute if spec.winner_hold_check_minute is not None else 119

    policy = replace(
        xur.DEFAULT_XENON_V2D_POLICY,
        enable_p2_mid=spec.enable_p2,
        pre_noon_hold_minutes=hold_m_init,
        maximum_holding_minutes=385 if spec.winner_hold_check_minute is not None else (149 if spec.enable_p2 else 119),
    )
    planner = xur.XenonIntradayCorePlanner(policy)

    is_triple = spec.risk_mult >= 3.0
    max_gross = (3.0 if is_triple else 2.5) * equity_usd
    max_net = (3.0 if is_triple else 1.667) * equity_usd
    max_per_sym = 1.5 * equity_usd
    per_order_risk_budget = (70.0 * spec.risk_mult / 10_000.0) * equity_usd
    agg_risk_budget = (375.0 * spec.risk_mult / 10_000.0) * equity_usd
    bp_total = BP_MULTIPLIER * equity_usd

    use_hft = q_panels is not None and t_panels is not None and not is_5m
    hft_fills = 0
    hft_attempts = 0
    trades: list[ConversionTrade] = []
    scored_set = scored_dates if scored_dates is not None else frozenset(s.date for s in sessions)
    output_dates = tuple(s.date for s in sessions if s.date in scored_set)

    for sess in sessions:
        total_m = sess.total_minutes
        flatten_m = total_m - 5
        is_scored = sess.date in scored_set

        has_prev = len(planner._hist_closes) > 0
        prev_day = (
            xur.XenonPrevDaySummary(close=planner._hist_closes[-1], range_bps=planner._hist_ranges[-1])
            if has_prev
            else None
        )
        planner.on_session_start(
            xur.XenonSessionStartInput(
                date=sess.date,
                equity_usd=equity_usd,
                total_minutes=total_m,
                flatten_before_close_minutes=5,
                symbols=meta_list,
                has_prev_day=has_prev,
                prev_day=prev_day,
            )
        )

        open_pos: dict[str, dict[str, Any]] = {}
        reentry_hist: dict[str, list[tuple[str, float]]] = defaultdict(list)
        stop_cd_until: dict[tuple[str, str], int] = {}

        def can_reenter(
            sym: str,
            side: str,
            cur_m: int,
            _reentry_hist: dict[str, list[tuple[str, float]]] = reentry_hist,
            _stop_cd_until: dict[tuple[str, str], int] = stop_cd_until,
        ) -> bool:
            if cur_m < _stop_cd_until.get((sym, side), -1):
                return False
            hist = _reentry_hist[sym]
            if len(hist) >= 2:
                return False
            return not (hist and (hist[-1][1] <= 0.0 or hist[-1][0] != side))

        def open_risk_usd(
            cur_m: int,
            _sess: xur.XenonSessionData = sess,
            _open_pos: dict[str, dict[str, Any]] = open_pos,
        ) -> float:
            total = 0.0
            for pos in _open_pos.values():
                bar = _get_session_bar(_sess, pos["sym"], cur_m)
                mark = bar.close if bar is not None else pos["entry_px"]
                if pos["side"] == "LONG":
                    total += max(0.0, mark - pos["stop_lim"]) * pos["shares"]
                else:
                    total += max(0.0, pos["stop_lim"] - mark) * pos["shares"]
            return total

        def close_pos(
            sym: str,
            exit_m: int,
            exit_px: float,
            reason: str,
            _sess: xur.XenonSessionData = sess,
            _is_scored: bool = is_scored,
            _open_pos: dict[str, dict[str, Any]] = open_pos,
            _reentry_hist: dict[str, list[tuple[str, float]]] = reentry_hist,
            _stop_cd_until: dict[tuple[str, str], int] = stop_cd_until,
        ) -> None:
            pos = _open_pos.pop(sym)
            sgn = 1.0 if pos["side"] == "LONG" else -1.0
            gross = sgn * (exit_px - pos["entry_px"]) * pos["shares"]
            turnover = pos["shares"] * (pos["entry_px"] + exit_px)
            fee = rxe.calculate_historical_regulatory_fees(
                pos["shares"],
                pos["notional"],
                pos["shares"] * exit_px,
                1 if sgn > 0 else -1,
                _sess.date,
            )
            net3 = gross - turnover * 3e-4 - fee
            if _is_scored:
                trades.append(
                    ConversionTrade(
                        session_date=_sess.date,
                        symbol=sym,
                        tag=pos["tag"],
                        side=pos["side"],
                        entry_minute=pos["entry_m"],
                        exit_minute=exit_m,
                        shares=pos["shares"],
                        entry_price=pos["entry_px"],
                        exit_price=exit_px,
                        notional_usd=pos["notional"],
                        turnover_usd=turnover,
                        gross_pnl_usd=gross,
                        fees_usd=fee,
                        exit_reason=reason,
                        extended=bool(pos["extended"]),
                    )
                )
            _reentry_hist[sym].append((pos["side"], net3))
            if reason.startswith("STOP"):
                _stop_cd_until[(sym, pos["side"])] = exit_m + 15

        def try_enter(
            order: xur.XenonPlannedEnterOrder,
            fill_m: int,
            _sess: xur.XenonSessionData = sess,
            _is_scored: bool = is_scored,
            _flatten_m: int = flatten_m,
            _open_pos: dict[str, dict[str, Any]] = open_pos,
        ) -> bool:
            nonlocal hft_fills, hft_attempts
            sym = order.symbol
            if sym in _open_pos or len(_open_pos) >= MAX_CONCURRENT_POSITIONS:
                return False
            if not can_reenter(sym, order.side, fill_m):
                return False
            bar = _get_session_bar(_sess, sym, fill_m)
            if bar is None or bar.open <= 0:
                return False
            entry_px = float(bar.open)
            sgn = 1.0 if order.side == "LONG" else -1.0

            if use_hft and _is_scored and q_panels is not None and t_panels is not None:
                hft_attempts += 1
                qb = q_panels.get((sym, _sess.date))
                tb = t_panels.get((sym, _sess.date))
                if not qb:
                    return False
                open_ms = rxe._session_open_utc_ms(_sess.date)
                obs_ms = open_ms + fill_m * 60_000
                sub_ms = obs_ms + HFT_LATENCY_MS
                q_obs = qb.get(obs_ms - 5_000) or qb.get(obs_ms)
                q_sub = qb.get(sub_ms) or qb.get(sub_ms + 5_000)
                if q_obs is None or q_sub is None:
                    return False
                obid = q_obs.last_bid_micros / 1e6
                oask = q_obs.last_ask_micros / 1e6
                sbid = (q_sub.first_bid_micros or q_sub.last_bid_micros) / 1e6
                sask = (q_sub.first_ask_micros or q_sub.last_ask_micros) / 1e6
                if obid <= 0 or oask <= 0 or sbid <= 0 or sask <= 0:
                    return False
                obs_spread = (oask - obid) / (0.5 * (oask + obid)) * 10_000.0
                if obs_spread <= 5.0:
                    if spec.unclamped_10bp:
                        lim = oask * (1.0 + 10e-4) if sgn > 0 else obid * (1.0 - 10e-4)
                    else:
                        lim = oask if sgn > 0 else obid
                else:
                    t_obs = (tb.get(obs_ms - 5_000) or tb.get(obs_ms - 10_000)) if tb else None
                    if t_obs is None or t_obs.close_micros <= 0:
                        return False
                    tpx = t_obs.close_micros / 1e6
                    lim = tpx * (1.0 + 10e-4) if sgn > 0 else tpx * (1.0 - 10e-4)
                if sgn > 0:
                    if sask > lim:
                        return False
                    entry_px = sask
                else:
                    if sbid < lim:
                        return False
                    entry_px = sbid
                hft_fills += 1

            stop_bps = 300.0 if order.tag.startswith("F3_W1A") else 150.0
            stop_px = entry_px * (1.0 - sgn * (stop_bps / 10_000.0))
            stop_lim = stop_px * (1.0 - sgn * (STOP_COLLAR_BPS / 10_000.0))
            per_sh_risk = abs(entry_px - stop_lim)
            if per_sh_risk <= 0.0:
                return False

            rem_risk = max(0.0, agg_risk_budget - open_risk_usd(fill_m - step))
            eff_risk = min(per_order_risk_budget, rem_risk)
            cur_gross = sum(p["notional"] for p in _open_pos.values())
            cur_net = sum((1.0 if p["side"] == "LONG" else -1.0) * p["notional"] for p in _open_pos.values())
            cur_bp = sum(
                (SHORT_COLLATERAL_RATIO if p["side"] == "SHORT" else 1.0) * p["notional"] for p in _open_pos.values()
            )
            rem_gross = max(0.0, max_gross - cur_gross)
            rem_net = max(0.0, max_net - cur_net) if order.side == "LONG" else max(0.0, max_net + cur_net)
            side_bp_ratio = SHORT_COLLATERAL_RATIO if order.side == "SHORT" else 1.0
            rem_bp_notl = max(0.0, (bp_total - cur_bp) / side_bp_ratio)
            max_notl = min(order.notional_usd * spec.risk_mult, rem_gross, rem_net, rem_bp_notl, max_per_sym)
            shares = min(int(eff_risk // per_sh_risk), int(max_notl // entry_px))
            if shares <= 0 or shares * entry_px < MIN_ORDER_NOTIONAL_USD:
                return False

            hold_m = order.max_hold_minutes
            if order.tag.startswith("F1_") or order.tag.startswith("F3_W1A"):
                hold_m = hold_m_init
            _open_pos[sym] = {
                "sym": sym,
                "tag": order.tag,
                "side": order.side,
                "entry_m": fill_m,
                "entry_px": entry_px,
                "shares": shares,
                "notional": shares * entry_px,
                "stop_px": stop_px,
                "stop_lim": stop_lim,
                "max_exit_m": min(fill_m + hold_m, _flatten_m),
                "extended": False,
            }
            return True

        pending_orders: list[tuple[int, list[xur.XenonPlannedEnterOrder]]] = []
        for m in range(0, total_m, step):
            if pending_orders:
                still: list[tuple[int, list[xur.XenonPlannedEnterOrder]]] = []
                filled_this_bar = False
                for orig_m, q_orders in pending_orders:
                    if m - orig_m > 2 * step:
                        continue
                    rem: list[xur.XenonPlannedEnterOrder] = []
                    for order in q_orders:
                        if order.symbol in open_pos:
                            continue
                        if not filled_this_bar:
                            if order.tag.startswith("F3_W1A"):
                                imb = sum(
                                    1 if p["side"] == "LONG" else -1
                                    for p in open_pos.values()
                                    if p["tag"].startswith("F3_W1A")
                                )
                                is_last = m - orig_m >= 2 * step
                                if imb != 0:
                                    need = "SHORT" if imb > 0 else "LONG"
                                    if order.side != need:
                                        rem.append(order)
                                        continue
                                elif is_last:
                                    continue
                            if try_enter(order, m):
                                filled_this_bar = True
                                continue
                        rem.append(order)
                    if rem and m - orig_m < 2 * step:
                        still.append((orig_m, rem))
                pending_orders = still

            for sym in list(open_pos.keys()):
                pos = open_pos[sym]
                bar = _get_session_bar(sess, sym, m)
                if bar is None:
                    continue
                sgn = 1.0 if pos["side"] == "LONG" else -1.0
                if (sgn > 0 and bar.low <= pos["stop_px"]) or (sgn < 0 and bar.high >= pos["stop_px"]):
                    gapped = (sgn > 0 and bar.open <= pos["stop_px"]) or (sgn < 0 and bar.open >= pos["stop_px"])
                    exit_px = (
                        (min(bar.open, pos["stop_px"]) if sgn > 0 else max(bar.open, pos["stop_px"]))
                        if gapped
                        else pos["stop_px"]
                    )
                    close_pos(sym, m, float(exit_px), "STOP_EXT" if pos["extended"] else "STOP")
                    continue
                if m >= flatten_m - step:
                    close_pos(sym, m, float(bar.close), "FLATTEN_EXT" if pos["extended"] else "FLATTEN")
                    continue
                if m >= pos["max_exit_m"]:
                    if (
                        spec.winner_hold_check_minute is not None
                        and not pos["extended"]
                        and (pos["tag"].startswith("F1_") or pos["tag"].startswith("F3_W1A"))
                        and sgn * (bar.close - pos["entry_px"]) > 0.0
                    ):
                        pos["extended"] = True
                        pos["max_exit_m"] = flatten_m
                        continue
                    close_pos(sym, m, float(bar.close), "TIME")
                    continue
                if pos["tag"].startswith("P2_") and m >= min(329, flatten_m - 5):
                    close_pos(sym, m, float(bar.close), "P2_EXIT")
                    continue

            if m == 0:
                o0 = [b.open if (b := _get_session_bar(sess, s, 0)) is not None else None for s in syms]
                c0 = [b.close if (b := _get_session_bar(sess, s, 0)) is not None else None for s in syms]
                v0 = [_get_session_bar(sess, s, 0) is not None for s in syms]
                planner.on_bar(0, xur.XenonBarInput(total_minutes=total_m, positions=[], o0=o0, c0=c0, val0=v0))

            if m == m_open_sig and not open_pos:
                o0 = [b.open if (b := _get_session_bar(sess, s, 0)) is not None else None for s in syms]
                cm = [b.close if (b := _get_session_bar(sess, s, m)) is not None else None for s in syms]
                vm = [b.volume if (b := _get_session_bar(sess, s, m)) is not None else 0.0 for s in syms]
                v0 = [_get_session_bar(sess, s, 0) is not None for s in syms]
                valm = [_get_session_bar(sess, s, m) is not None for s in syms]
                ords = planner.on_bar(
                    1,
                    xur.XenonBarInput(total_minutes=total_m, positions=[], o0=o0, cm=cm, vm=vm, val0=v0, val_m=valm),
                )
                enters = [o for o in ords if isinstance(o, xur.XenonPlannedEnterOrder)]
                if enters:
                    pending_orders.append((m + step, enters))

            elif m == m_w1b_sig and (spec.enable_w1b_etf or spec.enable_w1b_drop):
                o0 = [b.open if (b := _get_session_bar(sess, s, 0)) is not None else None for s in syms]
                vm = [b.volume if (b := _get_session_bar(sess, s, m)) is not None else 0.0 for s in syms]
                v0 = [_get_session_bar(sess, s, 0) is not None for s in syms]
                valm = [_get_session_bar(sess, s, m) is not None for s in syms]
                c029: list[list[float | None]] = []
                for s in syms:
                    row: list[float | None] = []
                    last: float | None = None
                    for t in range(30):
                        mt = (t // 5) * 5 if is_5m else t
                        bar_t = _get_session_bar(sess, s, mt)
                        if bar_t is not None:
                            last = bar_t.close
                        row.append(last)
                    c029.append(row)
                pos_list = [
                    xur.XenonOpenPosition(
                        p["sym"],
                        p["side"],
                        p["shares"],
                        b.close if (b := _get_session_bar(sess, p["sym"], m)) is not None else p["entry_px"],
                    )
                    for p in open_pos.values()
                ]
                ords = planner.on_bar(
                    29,
                    xur.XenonBarInput(
                        total_minutes=total_m,
                        positions=pos_list,
                        o0=o0,
                        closes0to29=c029,
                        vm=vm,
                        val0=v0,
                        val_m=valm,
                    ),
                )
                for ord_item in ords:
                    if isinstance(ord_item, xur.XenonPlannedExitOrder) and ord_item.tag == "F3_W1B_DROP":
                        if spec.enable_w1b_drop and ord_item.symbol in open_pos:
                            b_next = _get_session_bar(sess, ord_item.symbol, m + step)
                            b_cur = _get_session_bar(sess, ord_item.symbol, m)
                            if b_next is not None:
                                close_pos(ord_item.symbol, m + step, float(b_next.open), "F3_W1B_DROP")
                            elif b_cur is not None:
                                close_pos(ord_item.symbol, m + step, float(b_cur.close), "F3_W1B_DROP")
                    elif (
                        isinstance(ord_item, xur.XenonPlannedEnterOrder)
                        and ord_item.tag == "F3_W1B_ETF"
                        and spec.enable_w1b_etf
                    ):
                        pending_orders.append((m + step, [ord_item]))

            elif spec.enable_p2 and not open_pos and m >= 45 and m < min(329, flatten_m - 30) and m % 15 == 0:
                cm = [b.close if (b := _get_session_bar(sess, s, m)) is not None else None for s in syms]
                vm = [b.volume if (b := _get_session_bar(sess, s, m)) is not None else 0.0 for s in syms]
                c150 = [b.close if (b := _get_session_bar(sess, s, m - 30)) is not None else None for s in syms]
                valm = [_get_session_bar(sess, s, m) is not None for s in syms]
                val150 = [_get_session_bar(sess, s, m - 30) is not None for s in syms]
                planner._p2_done = False
                ords = planner.on_bar(
                    180,
                    xur.XenonBarInput(
                        total_minutes=total_m,
                        positions=[],
                        cm=cm,
                        vm=vm,
                        c150=c150,
                        val_m=valm,
                        val150=val150,
                    ),
                )
                enters = [o for o in ords if isinstance(o, xur.XenonPlannedEnterOrder)]
                if enters:
                    pending_orders.append((m + step, enters))

        for sym in list(open_pos.keys()):
            if sym == "META" and sess.date < META_TICKER_CUTOFF_DATE:
                open_pos.pop(sym)
                continue
            bars = sess.bars_by_sym.get(sym, {})
            if bars:
                last_m = max(bars.keys())
                close_pos(sym, last_m, float(bars[last_m].close), "EOD")
            else:
                open_pos.pop(sym)

        eod_c: list[float | None] = []
        eod_r: list[float | None] = []
        eod_v: list[float | None] = []
        for s in syms:
            if s == "META" and sess.date < META_TICKER_CUTOFF_DATE:
                eod_c.append(None)
                eod_r.append(None)
                eod_v.append(None)
                continue
            bars = sess.bars_by_sym.get(s, {})
            if bars:
                hi = max(b.high for b in bars.values())
                lo = min(b.low for b in bars.values())
                lb = bars[max(bars.keys())]
                eod_c.append(lb.close)
                eod_r.append((hi - lo) / lb.close * 10_000.0 if lb.close > 0 else None)
                eod_v.append(sum(b.volume for b in bars.values()))
            else:
                eod_c.append(None)
                eod_r.append(None)
                eod_v.append(None)
        planner.on_session_end(xur.XenonSessionEndInput(closes=eod_c, range_bps=eod_r, volumes=eod_v))

    return ConversionReplayResult(
        panel=panel_name,
        arm_id=spec.arm_id,
        dates=output_dates,
        trades=tuple(trades),
        hft_fills=hft_fills,
        hft_attempts=hft_attempts,
    )


def daily_net_series(result: ConversionReplayResult, cost_bps_per_side: float) -> list[float]:
    by_day: dict[str, float] = defaultdict(float)
    rate = cost_bps_per_side * 1e-4
    for trade in result.trades:
        by_day[trade.session_date] += trade.gross_pnl_usd - trade.turnover_usd * rate - trade.fees_usd
    return [float(by_day.get(dt, 0.0)) for dt in result.dates]


def summarize_replay(
    result: ConversionReplayResult,
    baseline: ConversionReplayResult | None = None,
    *,
    headline_bps: float = HEADLINE_COST_BPS,
) -> dict[str, Any]:
    n_days = max(len(result.dates), 1)
    costs: dict[str, dict[str, float]] = {}
    for bps in COST_TIERS_BPS:
        series = daily_net_series(result, bps)
        arr = np.asarray(series, dtype=float)
        mean_d = float(np.mean(arr)) if arr.size else 0.0
        std_d = float(np.std(arr, ddof=1)) if arr.size > 1 else 0.0
        sharpe = (mean_d / std_d * math.sqrt(252.0)) if std_d > 0.0 else 0.0
        max_dd = float(rxe.max_drawdown_usd(series))
        costs[str(int(bps))] = {
            "meanDailyUsd": round(mean_d, 2),
            "totalUsd": round(float(np.sum(arr)), 2),
            "sharpe": round(sharpe, 3),
            "maxDrawdownUsd": round(max_dd, 2),
        }

    headline_series = daily_net_series(result, headline_bps)
    by_year: dict[str, list[float]] = defaultdict(list)
    for dt, val in zip(result.dates, headline_series, strict=True):
        by_year[dt[:4]].append(val)
    yearly_headline = {yr: round(float(np.mean(vals)), 2) for yr, vals in sorted(by_year.items())}
    positive_years = sum(1 for vals in by_year.values() if sum(vals) > 0.0)

    by_symbol: dict[str, float] = defaultdict(float)
    rate = headline_bps * 1e-4
    for trade in result.trades:
        by_symbol[trade.symbol] += trade.gross_pnl_usd - trade.turnover_usd * rate - trade.fees_usd
    total_headline = sum(headline_series)
    loso_min = (
        round(min((total_headline - sym_pnl) / n_days for sym_pnl in by_symbol.values()), 2)
        if by_symbol
        else 0.0
    )

    paired_delta: dict[str, float] | None = None
    if baseline is not None and baseline.dates == result.dates:
        base_series = daily_net_series(baseline, headline_bps)
        diffs = [a - b for a, b in zip(headline_series, base_series, strict=True)]
        p_val = float(rxe.paired_block_sign_flip_p(diffs, block_len=5, n_draws=5000, seed=42))
        paired_delta = {
            "baselineArmId": baseline.arm_id,
            "deltaDailyUsd": round(float(np.mean(diffs)), 2),
            "signFlipPValue": round(p_val, 4),
        }

    return {
        "panel": result.panel,
        "armId": result.arm_id,
        "sessions": len(result.dates),
        "trades": len(result.trades),
        "hftFills": result.hft_fills,
        "hftAttempts": result.hft_attempts,
        "costs": costs,
        "yearlyHeadlineUsdPerDay": yearly_headline,
        "positiveYears": f"{positive_years}/{len(by_year)}",
        "losoMinDailyUsdAt3bp": loso_min,
        "pairedDeltaAt3bp": paired_delta,
    }


def verify_causality_invariance(sessions: Sequence[xur.XenonSessionData]) -> dict[str, Any]:
    """Perturb bars strictly after (target_date, cutoff) and confirm earlier trades are invariant."""
    if not sessions:
        return {"ok": False, "error": "empty sessions", "cutoffs": {}}
    spec = ARMS[3]  # A3_OPENING_CORE_WH119_1X
    target_idx = len(sessions) // 2
    target_date = sessions[target_idx].date
    baseline = simulate_conversion_arm(sessions, spec, panel_name="CAUSALITY_BASE")
    results: dict[str, Any] = {"ok": True, "targetDate": target_date, "cutoffs": {}}
    for cutoff in (60, 150):
        perturbed: list[xur.XenonSessionData] = []
        for idx, sess in enumerate(sessions):
            if idx < target_idx:
                perturbed.append(sess)
                continue
            new_bars: dict[str, dict[int, Any]] = {}
            for sym, bars in sess.bars_by_sym.items():
                new_sym: dict[int, Any] = {}
                for m, bar in bars.items():
                    if idx > target_idx or m > cutoff:
                        new_sym[m] = replace(
                            bar,
                            open=bar.open * 1.5,
                            high=bar.high * 1.6,
                            low=bar.low * 0.5,
                            close=bar.close * 1.4,
                        )
                    else:
                        new_sym[m] = bar
                new_bars[sym] = new_sym
            perturbed.append(replace(sess, bars_by_sym=new_bars))
        check = simulate_conversion_arm(perturbed, spec, panel_name=f"CAUSALITY_CUT_{cutoff}")
        base_prefix = [
            asdict(t)
            for t in baseline.trades
            if t.session_date < target_date
            or (t.session_date == target_date and t.entry_minute <= cutoff and t.exit_minute <= cutoff)
        ]
        check_prefix = [
            asdict(t)
            for t in check.trades
            if t.session_date < target_date
            or (t.session_date == target_date and t.entry_minute <= cutoff and t.exit_minute <= cutoff)
        ]
        matched = base_prefix == check_prefix
        results["cutoffs"][str(cutoff)] = {
            "prefixTrades": len(base_prefix),
            "targetDatePrefixTrades": sum(1 for t in base_prefix if t["session_date"] == target_date),
            "matched": matched,
        }
        if not matched:
            results["ok"] = False
    return results


def _load_panel(
    panel_name: str,
    bundle_dir: Path,
    hft_dir: Path,
) -> tuple[
    list[xur.XenonSessionData],
    bool,
    frozenset[str] | None,
    dict[tuple[str, str], dict[int, HftQuoteBucket5s]] | None,
    dict[tuple[str, str], dict[int, HftTradeBucket5s]] | None,
]:
    sip_1m = bundle_dir / "sip-multiyear/alpaca_sip_1m_rth_bayn21_20240102_20261125.tsv.gz"
    cal_2426 = bundle_dir / "sip-multiyear/calendar_2024_2026.json"
    sip_5m = bundle_dir / "sip-multiyear/alpaca_sip_5m_rth_exact62_20160104_20231229.tsv.gz"
    cal_1623 = bundle_dir / "sip-multiyear/calendar_2016_2023.json"
    iex_1m = bundle_dir / "live-ch/iex_1m_bars_20260824_20261218.tsv.gz"

    if panel_name == "DEV_SIP_5M_2016_2023":
        return rxe.load_sip_5m_dev_sessions(sip_5m, cal_1623), True, None, None, None
    if panel_name == "DEV_SIP_1M_2024_2025":
        sess = rxe.load_sip_1m_sessions_range(
            sip_1m, cal_2426, start_date_inclusive="2024-01-02", end_date_exclusive="2026-01-01"
        )
        return sess, False, None, None, None
    if panel_name == "CHRON_SIP_1M_2026":
        sess = rxe.load_sip_1m_sessions_range(
            sip_1m, cal_2426, start_date_inclusive="2025-11-15", end_date_exclusive="2027-01-01"
        )
        scored = frozenset(s.date for s in sess if s.date >= "2026-01-01")
        return sess, False, scored, None, None

    rth_iex, _, _, _ = load_iex_bars(iex_1m)
    iex_dates = sorted({d for (_, d) in rth_iex})
    close_mins = rxe.resolve_session_close_minutes(iex_dates)
    iex_sessions = xur.build_xenon_sessions_from_rth_bars(
        rth_iex, close_mins, symbols=xur.XENON_CANDIDATE_SYMBOLS
    )
    if panel_name == "CHRON_IEX_1M_2026":
        scored = frozenset(s.date for s in iex_sessions[10:])
        return iex_sessions, False, scored, None, None
    if panel_name == "CHRON_HFT_5S_2026":
        hft_dates = sorted(
            s.date for s in iex_sessions if "2026-11-16" <= s.date <= "2026-12-18" and s.date != HFT_MISSING_QUOTE_DATE
        )
        scored = frozenset(hft_dates)
        q_panels, t_panels = rxe.load_hft_5s_panels_for_dates(hft_dir, xur.XENON_CANDIDATE_SYMBOLS, scored)
        return iex_sessions, False, scored, q_panels, t_panels
    raise ValueError(f"Unknown panel: {panel_name}")


def render_markdown_report(report: Mapping[str, Any]) -> str:
    lines = [
        "# Bayn V60 Intraday Signal-to-PnL Conversion Study",
        "",
        f"- Schema: `{report['schemaVersion']}`",
        f"- Reference Equity: `${report['equityUsd']:,.2f}`",
        f"- Headline Cost Tier: `{int(report['headlineCostBps'])} bp/side` + effective-dated SEC/CAT/TAF fees",
        "",
    ]
    if "causalitySelfTest" in report:
        lines.append(f"- Causality Self-Test: `{'PASS' if report['causalitySelfTest']['ok'] else 'FAIL'}`")
        lines.append("")
    for panel_name, rows in report["panels"].items():
        lines.append(f"## {panel_name}")
        lines.append("")
        lines.append(
            "| Arm | Days | Trades | 0bp/d | 2bp/d (SR) | 3bp/d (SR) | MaxDD@3bp | "
            "5bp/d | +Yrs | LOSO Min | Delta@3bp (p) |"
        )
        lines.append("|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|")
        for row in rows:
            c0 = row["costs"]["0"]
            c2 = row["costs"]["2"]
            c3 = row["costs"]["3"]
            c5 = row["costs"]["5"]
            delta = row["pairedDeltaAt3bp"]
            delta_s = f"{delta['deltaDailyUsd']:+.2f} ({delta['signFlipPValue']:.4f})" if delta else "-"
            lines.append(
                f"| `{row['armId']}` | {row['sessions']} | {row['trades']} | "
                f"${c0['meanDailyUsd']:+.2f} | ${c2['meanDailyUsd']:+.2f} ({c2['sharpe']:+.2f}) | "
                f"${c3['meanDailyUsd']:+.2f} ({c3['sharpe']:+.2f}) | ${c3['maxDrawdownUsd']:,.0f} | "
                f"${c5['meanDailyUsd']:+.2f} | {row['positiveYears']} | "
                f"${row['losoMinDailyUsdAt3bp']:+.2f} | {delta_s} |"
            )
        lines.append("")
    return "\n".join(lines)


def main(argv: Sequence[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--panels", default="all", help="Comma-separated panel names or 'all'.")
    parser.add_argument("--bundle-dir", type=Path, default=DEFAULT_BUNDLE_DIR)
    parser.add_argument("--hft-dir", type=Path, default=DEFAULT_HFT_DIR)
    parser.add_argument("--out-json", type=Path, default=DEFAULT_OUT_JSON)
    parser.add_argument("--out-md", type=Path, default=DEFAULT_OUT_MD)
    parser.add_argument("--equity-usd", type=float, default=DEFAULT_EQUITY_USD)
    parser.add_argument("--causality-self-test", action="store_true")
    args = parser.parse_args(argv)

    panel_list = list(ALL_PANELS) if args.panels == "all" else [p.strip() for p in args.panels.split(",") if p.strip()]
    report: dict[str, Any] = {
        "schemaVersion": SCHEMA_VERSION,
        "equityUsd": args.equity_usd,
        "headlineCostBps": HEADLINE_COST_BPS,
        "panels": {},
    }

    causality_sessions: list[xur.XenonSessionData] | None = None
    for panel_name in panel_list:
        sessions, is_5m, scored, q_panels, t_panels = _load_panel(panel_name, args.bundle_dir, args.hft_dir)
        if args.causality_self_test and causality_sessions is None and not is_5m and len(sessions) >= 15:
            causality_sessions = sessions[:15]
        results_by_id: dict[str, ConversionReplayResult] = {}
        rows: list[dict[str, Any]] = []
        for spec in ARMS:
            res = simulate_conversion_arm(
                sessions,
                spec,
                panel_name=panel_name,
                is_5m=is_5m,
                scored_dates=scored,
                q_panels=q_panels,
                t_panels=t_panels,
                equity_usd=args.equity_usd,
            )
            results_by_id[spec.arm_id] = res
            base_id = "B0_V60_BASE_3X" if spec.risk_mult >= 3.0 else "B0_V60_BASE_1X"
            baseline = None if spec.arm_id == base_id else results_by_id.get(base_id)
            rows.append(summarize_replay(res, baseline))
        report["panels"][panel_name] = rows

    if args.causality_self_test:
        if causality_sessions is None:
            raise RuntimeError("Causality self-test requires at least one 1m panel with >= 15 sessions.")
        causality = verify_causality_invariance(causality_sessions)
        report["causalitySelfTest"] = causality
        if not causality["ok"]:
            sys.stderr.write("CAUSALITY_SELF_TEST=FAIL\n")
            return 2

    args.out_json.parent.mkdir(parents=True, exist_ok=True)
    args.out_md.parent.mkdir(parents=True, exist_ok=True)
    args.out_json.write_text(json.dumps(report, indent=2, sort_keys=True) + "\n", encoding="utf-8")
    md_text = render_markdown_report(report)
    args.out_md.write_text(md_text, encoding="utf-8")
    sys.stdout.write(md_text)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
