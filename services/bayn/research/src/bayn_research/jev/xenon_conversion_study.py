"""Compare hypothetical opening and rolling Xenon baskets on frozen price archives.

The Python planner approximates signals before Jev selection. It cannot reproduce
broker fills, ingestion times or the active TypeScript protocol. Quote samples
use only completed five-second buckets. Report unresolved positions separately.
"""

from __future__ import annotations

import argparse
import json
import math
import sys
from collections import Counter, defaultdict
from collections.abc import Mapping, Sequence
from copy import copy
from dataclasses import asdict, dataclass, replace
from decimal import Decimal
from enum import StrEnum
from pathlib import Path
from typing import Any

import numpy as np

from bayn_research.jev import rolling_xenon_economics as rxe
from bayn_research.jev import xenon_unseen_regime as xur
from bayn_research.jev.hft_ofi_microstructure import HftQuoteBucket5s, HftTradeBucket5s
from bayn_research.jev.jev_metalabel_calibration import load_iex_bars

SCHEMA_VERSION = "bayn.xenon-conversion-study.v2"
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
EXIT_LEAD_MS = 30_000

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


class ReentryRule(StrEnum):
    COSTED = "post_win_after_fees_and_3bp"
    FEES_ONLY = "post_win_after_fees"
    FIRST_ONLY = "first_round_trip_only"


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
    reentry_rule: ReentryRule = ReentryRule.COSTED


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


REENTRY_ARMS = tuple(
    replace(
        base,
        arm_id=f"{name}_{int(base.risk_mult)}X",
        description=description,
        reentry_rule=rule,
    )
    for base in ARMS
    if base.arm_id.startswith("B0_")
    for name, description, rule in (
        ("R1_FEE_NET", "Allow a second same-side trade after a win net of fees", ReentryRule.FEES_ONLY),
        ("R2_FIRST_ONLY", "Allow only the first filled trade per symbol each session", ReentryRule.FIRST_ONLY),
    )
)


def _clears_reentry_costs(
    side: str, shares: int, entry: float, exit_price: float, fee: float, rule: ReentryRule
) -> bool:
    if rule == ReentryRule.FIRST_ONLY:
        return False
    # A cash breakeven must not become a win through binary price subtraction.
    start, end = Decimal(str(entry)), Decimal(str(exit_price))
    gain = (end - start if side == "LONG" else start - end) * shares
    cost = Decimal(str(fee))
    if rule == ReentryRule.COSTED:
        cost += (start + end) * shares * Decimal("0.0003")
    return gain > cost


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
    coverage: Mapping[str, int]
    entries: tuple[EntrySnapshot, ...]
    unresolved_dates: tuple[str, ...]
    missing_quote_dates: tuple[str, ...]
    equity_usd: float
    max_planned_order_usd: int | None
    capped_attempts: int


def _get_session_bar(sess: xur.XenonSessionData, symbol: str, minute: int) -> Any | None:
    if symbol == "META" and sess.date < META_TICKER_CUTOFF_DATE:
        return None
    return sess.bars_by_sym.get(symbol, {}).get(minute)


@dataclass(frozen=True)
class EntrySnapshot:
    session_date: str
    symbol: str
    side: str
    minute: int
    shares: int
    entry_price: float
    limit_price: float
    tag: str


def _valid_book(q: HftQuoteBucket5s | None) -> bool:
    return bool(q and 0 < q.last_bid_micros <= q.last_ask_micros and min(q.last_bid_size, q.last_ask_size) > 0)


def _touch(q: HftQuoteBucket5s | None, *, buy: bool, shares: int, phase: str) -> float | str:
    if q is None or not _valid_book(q):
        return phase + "_QUOTE_MISSING"
    if shares > (q.last_ask_size if buy else q.last_bid_size):
        return phase + "_DEPTH"
    return (q.last_ask_micros if buy else q.last_bid_micros) / 1e6


def _tick_price(price: float, *, up: bool) -> float:
    units = 1e4 if price < 1 else 1e2
    q = round(price * units, 8)
    return (math.ceil(q) if up else math.floor(q)) / units


def _entry_limit(
    side: str, book: HftQuoteBucket5s | None, trade: HftTradeBucket5s | None, allow_slip: bool
) -> float | None:
    if book is None or not _valid_book(book):
        return None
    buy = side == "LONG"
    bid, ask = book.last_bid_micros, book.last_ask_micros
    if (ask - bid) * 20_000 <= 5 * (ask + bid):
        px = (ask if buy else bid) / 1e6
        if not allow_slip:
            return _tick_price(px, up=not buy)
    elif trade is not None and trade.close_micros > 0:
        px = trade.close_micros / 1e6
    else:
        return None
    return _tick_price(px * (1.001 if buy else 0.999), up=not buy)


def _confirms_rolling(
    session: xur.XenonSessionData,
    order: xur.XenonPlannedEnterOrder,
    first_minute: int,
    fill_minute: int,
    step: int,
    minimum_bps: float,
) -> bool:
    if not order.tag.startswith("P2_MID_") or first_minute == fill_minute:
        return True
    anchor = _get_session_bar(session, order.symbol, first_minute - step - 30)
    current = _get_session_bar(session, order.symbol, fill_minute - step)
    if anchor is None or current is None or not (anchor.close > 0 and current.close > 0):
        return False
    start = round(anchor.close * 1e9)
    move = round(current.close * 1e9) - start
    return (move if order.side == "LONG" else -move) * 10_000 >= start * minimum_bps


def _fee_scenario(shares: int, sell_price: float) -> float:
    # One non-waived July 2026 Bayn fee schedule per isolated pair. Round each charge up to cents.
    sale = shares * round(sell_price * 1_000_000)
    sec_cents = (sale * 206 + 10**11 - 1) // 10**11
    taf_cents = (min(9_790_000, shares * 195) + 9_999) // 10_000
    cat_cents = (shares * 6 + 9_999) // 10_000
    return (sec_cents + taf_cents + cat_cents) / 100


def _validate_sizing(equity_usd: float, max_planned_order_usd: int | None) -> None:
    if not math.isfinite(equity_usd) or equity_usd <= 0:
        raise ValueError("Expected positive finite reference equity")
    if max_planned_order_usd is not None and (type(max_planned_order_usd) is not int or max_planned_order_usd <= 0):
        raise ValueError("Expected a positive whole-dollar planned order cap")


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
    max_planned_order_usd: int | None = None,
) -> ConversionReplayResult:
    """Replay the pre-selection signal sequence at constant reference equity."""
    _validate_sizing(equity_usd, max_planned_order_usd)
    if (q_panels is None) != (t_panels is None) or (is_5m and q_panels is not None):
        raise ValueError("Quote replay needs both five-second archives and a one-minute panel")
    dates = [d.date for d in sessions]
    if (
        not dates
        or dates != sorted(set(dates))
        or (scored_dates is not None and (not scored_dates or not scored_dates.issubset(dates)))
    ):
        raise ValueError("Require unique chronological sessions containing all scored dates")
    coverage: Counter[str] = Counter()
    entries: list[EntrySnapshot] = []
    unresolved: set[str] = set()
    missing_quotes: set[str] = set()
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
    capped_attempts = 0
    hft_attempts = 0
    trades: list[ConversionTrade] = []
    scored_set = scored_dates if scored_dates is not None else frozenset(s.date for s in sessions)
    output_dates = tuple(s.date for s in sessions if s.date in scored_set)

    def replay_day(sess: xur.XenonSessionData) -> None:
        total_m = sess.total_minutes
        flatten_m = total_m - 5
        is_scored = sess.date in scored_set

        use_quotes = use_hft and is_scored
        open_ms = rxe._session_open_utc_ms(sess.date)
        if use_quotes and q_panels is not None and not any(q_panels.get((s, sess.date)) for s in syms):
            missing_quotes.add(sess.date)
        submitted = False
        basket_opening = False
        opening_fills: set[str] = set()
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
        # Absent until the first close. None blocks any further entry for this symbol.
        reentry_side: dict[str, str | None] = {}
        stop_cd_until: dict[tuple[str, str], int] = {}

        def can_reenter(
            sym: str,
            side: str,
            cur_m: int,
        ) -> bool:
            if cur_m < stop_cd_until.get((sym, side), -1):
                return False
            return sym not in reentry_side or reentry_side[sym] == side

        def open_risk_usd(
            cur_m: int,
        ) -> float:
            total = 0.0
            for pos in open_pos.values():
                bar = _get_session_bar(sess, pos["sym"], cur_m)
                if bar is None or not bar.close > 0:
                    return math.inf
                mark = bar.close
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
        ) -> None:
            pos = open_pos.pop(sym)
            sgn = 1.0 if pos["side"] == "LONG" else -1.0
            gross = sgn * (exit_px - pos["entry_px"]) * pos["shares"]
            turnover = pos["shares"] * (pos["entry_px"] + exit_px)
            fee = _fee_scenario(pos["shares"], exit_px if sgn > 0 else pos["entry_px"])
            if is_scored:
                trades.append(
                    ConversionTrade(
                        session_date=sess.date,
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
            can_repeat = sym not in reentry_side and _clears_reentry_costs(
                pos["side"], pos["shares"], pos["entry_px"], exit_px, fee, spec.reentry_rule
            )
            reentry_side[sym] = pos["side"] if can_repeat else None
            if reason.startswith("STOP"):
                stop_cd_until[(sym, pos["side"])] = exit_m + 15

        def unpriced(symbol: str, reason: str) -> None:
            open_pos.pop(symbol)
            if is_scored:
                unresolved.add(sess.date)
                coverage[reason] += 1

        def book_at(symbol: str, elapsed_ms: int) -> HftQuoteBucket5s | None:
            if q_panels is None:
                return None
            return q_panels.get((symbol, sess.date), {}).get(open_ms + elapsed_ms - 5_000)

        def quote_minute(sym: str, minute: int, scheduled: str | None) -> None:
            # A sampled order stays open until its own price bucket completes, including
            # when a stop is triggered on the last interval of the previous minute.
            assert t_panels is not None
            pos = open_pos[sym]
            ticks = t_panels.get((sym, sess.date), {})
            buy = pos["side"] == "SHORT"
            sign = -1 if buy else 1
            if scheduled and pos["exit_ms"] is None:
                pos["exit_ms"] = minute * 60_000 + HFT_LATENCY_MS
                pos["exit_reason"] = scheduled
            start = max(minute * 60_000, pos["entry_ms"])
            saw_trade = False
            for now in range(start, (minute + 1) * 60_000, 5000):
                stopping = pos["exit_reason"] in ("STOP", "STOP_EXT")
                if pos["exit_ms"] == now:
                    mark = _touch(
                        book_at(sym, now), buy=buy, shares=pos["shares"], phase="STOP" if stopping else "EXIT"
                    )
                    if isinstance(mark, str):
                        unpriced(sym, mark)
                    elif stopping and sign * (mark - pos["stop_lim"]) < 0:
                        unpriced(sym, "STOP_LIMIT_GAP")
                    else:
                        close_pos(sym, minute, mark, pos["exit_reason"])
                    return
                if stopping:
                    continue
                if pos["check_ms"] == now and pos["exit_ms"] is None:
                    mark = _touch(book_at(sym, now), buy=buy, shares=pos["shares"], phase="CHECK")
                    if (
                        spec.winner_hold_check_minute is not None
                        and pos["tag"].startswith(("F1_", "F3_W1A_"))
                        and isinstance(mark, float)
                        and sign * (mark - pos["entry_px"]) > 0
                    ):
                        pos["extended"] = True
                    else:
                        pos["exit_ms"] = now + HFT_LATENCY_MS
                        pos["exit_reason"] = "TIME"
                trade = ticks.get(open_ms + now)
                if trade is None:
                    continue
                saw_trade = True
                if not 0 < trade.low_micros <= trade.high_micros:
                    unpriced(sym, "MONITORING_GAP")
                    return
                extreme = trade.high_micros if buy else trade.low_micros
                # The trigger becomes known at the end of this 5s bucket. Use the
                # following bucket for the mark, without delaying an earlier exit.
                triggered = sign * (extreme / 1e6 - pos["stop_px"]) <= 0
                if triggered and (pos["exit_ms"] is None or now + 10_000 <= pos["exit_ms"]):
                    pos["exit_ms"] = now + 10_000
                    pos["exit_reason"] = "STOP_EXT" if pos["extended"] else "STOP"
            if _get_session_bar(sess, sym, minute) is None or (not saw_trade and start == minute * 60_000):
                unpriced(sym, "MONITORING_GAP")

        def try_enter(
            order: xur.XenonPlannedEnterOrder,
            fill_m: int,
            first_m: int,
        ) -> bool:
            nonlocal hft_fills, hft_attempts, submitted, capped_attempts
            sym = order.symbol
            if (
                sym in open_pos
                or len(open_pos) >= MAX_CONCURRENT_POSITIONS
                or sess.date in unresolved
                or fill_m >= flatten_m
                or not can_reenter(sym, order.side, fill_m)
            ):
                return False
            if not _confirms_rolling(sess, order, first_m, fill_m, step, policy.p2_mid_min_return_bps):
                if is_scored:
                    coverage["REVERSED_SIGNAL"] += 1
                return False
            prior = _get_session_bar(sess, sym, fill_m - step)
            if prior is None or not math.isfinite(prior.close) or prior.close <= 0:
                return False
            if not math.isfinite(order.stop_price) or order.stop_price <= 0 or not math.isfinite(order.notional_usd):
                if is_scored:
                    coverage["INVALID_BRACKET"] += 1
                return False
            buy = order.side == "LONG"
            sgn = 1 if buy else -1
            at_ms = fill_m * 60_000
            if use_quotes:
                hft_attempts += 1
                assert t_panels is not None
                last = t_panels.get((sym, sess.date), {}).get(open_ms + at_ms - 5000)
                limit = _entry_limit(order.side, book_at(sym, at_ms), last, spec.unclamped_10bp)
                if limit is None:
                    coverage["ANCHOR_MISSING"] += 1
                    return False
            else:
                limit = _tick_price(prior.close * (1 + sgn * 0.001), up=not buy)
            reserve = max(prior.close, limit)
            stop_px = _tick_price(order.stop_price, up=not buy)
            stop_lim = _tick_price(stop_px * (1 - sgn * STOP_COLLAR_BPS / 10_000), up=not buy)
            per_sh_risk = (limit - stop_lim) * sgn
            if min(limit, stop_px, stop_lim) <= 0 or (limit - stop_px) * sgn <= 0 or per_sh_risk <= 0:
                return False

            rem_risk = max(0.0, agg_risk_budget - open_risk_usd(fill_m - step))
            eff_risk = min(per_order_risk_budget, rem_risk)
            cur_gross = sum(p["notional"] for p in open_pos.values())
            cur_net = sum((1.0 if p["side"] == "LONG" else -1.0) * p["notional"] for p in open_pos.values())
            cur_bp = sum(
                (SHORT_COLLATERAL_RATIO if p["side"] == "SHORT" else 1.0) * p["notional"] for p in open_pos.values()
            )
            rem_gross = max(0.0, max_gross - cur_gross)
            rem_net = max(0.0, max_net - cur_net) if order.side == "LONG" else max(0.0, max_net + cur_net)
            side_bp_ratio = SHORT_COLLATERAL_RATIO if order.side == "SHORT" else 1.0
            rem_bp_notl = max(0.0, (bp_total - cur_bp) / side_bp_ratio)
            max_notl = min(order.notional_usd * spec.risk_mult, rem_gross, rem_net, rem_bp_notl, max_per_sym)
            shares = min(math.floor(eff_risk / per_sh_risk), math.floor(max_notl / reserve))
            # Reserve at the completed close or limit, whichever is higher. Never use
            # a favorable next open or displayed size at arrival to expand the order.
            if max_planned_order_usd is not None and max_notl > max_planned_order_usd:
                allowed = int(Decimal(max_planned_order_usd) // Decimal(str(reserve)))
                if allowed < shares:
                    shares = allowed
                    if is_scored:
                        capped_attempts += 1
            if shares <= 0 or shares * reserve < MIN_ORDER_NOTIONAL_USD:
                return False
            submitted = True
            if use_quotes:
                mark = _touch(book_at(sym, at_ms + HFT_LATENCY_MS), buy=buy, shares=shares, phase="ENTRY")
                if isinstance(mark, str):
                    coverage[mark] += 1
                    return False
                entry_px = mark
            else:
                bar = _get_session_bar(sess, sym, fill_m)
                if bar is None or not math.isfinite(bar.open) or bar.open <= 0:
                    if is_scored:
                        coverage["ENTRY_BAR_MISSING"] += 1
                    return False
                entry_px = bar.open
            if (entry_px - limit) * sgn > 0:
                if is_scored:
                    coverage["LIMIT_MISS"] += 1
                return False
            if (entry_px - stop_px) * sgn <= 0:
                if is_scored:
                    coverage["INVALID_BRACKET"] += 1
                return False
            if use_quotes:
                hft_fills += 1
            if order.tag.startswith(("F1_", "F3_W1A_")):
                opening_fills.add(sym)
            if is_scored:
                entries.append(EntrySnapshot(sess.date, sym, order.side, fill_m, shares, entry_px, limit, order.tag))
            hold_m = order.max_hold_minutes
            if order.tag.startswith("F1_") or order.tag.startswith("F3_W1A"):
                hold_m = hold_m_init
            open_pos[sym] = {
                "sym": sym,
                "tag": order.tag,
                "side": order.side,
                "entry_m": fill_m,
                "entry_px": entry_px,
                "shares": shares,
                "notional": shares * entry_px,
                "stop_px": stop_px,
                "stop_lim": stop_lim,
                "entry_ms": at_ms + (HFT_LATENCY_MS if use_quotes else 0),
                "check_ms": at_ms + hold_m * 60_000 + (HFT_LATENCY_MS if use_quotes else 0) - EXIT_LEAD_MS,
                "rotate_m": None,
                "exit_ms": None,
                "exit_reason": None,
                "extended": False,
            }
            return True

        pending_orders: list[tuple[int, list[xur.XenonPlannedEnterOrder]]] = []
        for m in range(0, flatten_m + 1, step):
            submitted = False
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
                            entered = try_enter(order, m, orig_m)
                            filled_this_bar = submitted
                            if entered:
                                continue
                        rem.append(order)
                    if rem and m - orig_m < 2 * step:
                        still.append((orig_m, rem))
                pending_orders = still

            for sym in list(open_pos):
                pos = open_pos[sym]
                long = pos["side"] == "LONG"
                sign = 1 if long else -1
                check = pos["check_ms"]
                bar = _get_session_bar(sess, sym, m)
                phase_end = pos["tag"].startswith("P2_") and m >= min(policy.p2_mid_exit_minute + 1, flatten_m - 4)
                scheduled = None
                if m >= flatten_m:
                    scheduled = "FLATTEN_EXT" if pos["extended"] else "FLATTEN"
                elif basket_opening and m == m_open_sig + 4 * step and opening_fills == {sym}:
                    scheduled = "UNMATCHED_OPENING"
                elif m == pos["rotate_m"]:
                    scheduled = "F3_W1B_DROP"
                elif phase_end:
                    scheduled = "P2_EXIT"
                if use_quotes:
                    quote_minute(sym, m, scheduled)
                    continue

                # Round the checkpoint down to a bar boundary. The decision uses only
                # the previous completed close, before reading the next execution price.
                if not scheduled and not pos["extended"] and m == (check // (step * 60_000)) * step:
                    prior = _get_session_bar(sess, sym, m - step)
                    if (
                        spec.winner_hold_check_minute is not None
                        and pos["tag"].startswith(("F1_", "F3_W1A_"))
                        and prior is not None
                        and sign * (prior.close - pos["entry_px"]) > 0
                    ):
                        pos["extended"] = True
                    else:
                        scheduled = "TIME"
                if bar is None or not math.isfinite(bar.open) or bar.open <= 0:
                    unpriced(sym, "EXIT_BAR_MISSING" if scheduled else "MONITORING_GAP")
                elif scheduled:
                    close_pos(sym, m, float(bar.open), scheduled)
                elif not 0 < bar.low <= bar.open <= bar.high:
                    unpriced(sym, "MONITORING_GAP")
                elif sign * ((bar.low if long else bar.high) - pos["stop_px"]) <= 0:
                    mark = min(bar.open, pos["stop_px"]) if long else max(bar.open, pos["stop_px"])
                    if sign * (mark - pos["stop_lim"]) < 0:
                        unpriced(sym, "STOP_LIMIT_GAP")
                    else:
                        close_pos(sym, m, float(mark), "STOP_EXT" if pos["extended"] else "STOP")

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
                basket_opening = len({o.symbol for o in enters}) > 1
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
                            open_pos[ord_item.symbol]["rotate_m"] = m + step
                    elif (
                        isinstance(ord_item, xur.XenonPlannedEnterOrder)
                        and ord_item.tag == "F3_W1B_ETF"
                        and spec.enable_w1b_etf
                    ):
                        pending_orders.append((m + step, [ord_item]))

            elif spec.enable_p2 and not open_pos and rxe.is_rolling_xenon_minute(m, total_m):
                cm = [b.close if (b := _get_session_bar(sess, s, m)) is not None else None for s in syms]
                vm = [b.volume if (b := _get_session_bar(sess, s, m)) is not None else 0.0 for s in syms]
                c150 = [b.close if (b := _get_session_bar(sess, s, m - 30)) is not None else None for s in syms]
                valm = [_get_session_bar(sess, s, m) is not None for s in syms]
                val150 = [_get_session_bar(sess, s, m - 30) is not None for s in syms]
                # The research planner emits one P2 window. Evaluate each actual window
                # from the same completed history, including on early closes.
                rolling = copy(planner)
                rolling.policy = replace(policy, p2_mid_entry_minute=m)
                ords = rolling.on_bar(
                    m,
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

        for sym in list(open_pos):
            unpriced(sym, "MISSING_FLATTEN")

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

    for session in sessions:
        replay_day(session)

    if len(entries) != len(trades) + sum(
        coverage[x]
        for x in {
            "EXIT_QUOTE_MISSING",
            "EXIT_BAR_MISSING",
            "EXIT_DEPTH",
            "MONITORING_GAP",
            "STOP_LIMIT_GAP",
            "STOP_QUOTE_MISSING",
            "STOP_DEPTH",
            "MISSING_FLATTEN",
        }
    ):
        raise RuntimeError("Entry and exit coverage do not reconcile")
    return ConversionReplayResult(
        panel=panel_name,
        arm_id=spec.arm_id,
        dates=output_dates,
        trades=tuple(trades),
        hft_fills=hft_fills,
        hft_attempts=hft_attempts,
        coverage=dict(coverage),
        entries=tuple(entries),
        unresolved_dates=tuple(sorted(unresolved)),
        missing_quote_dates=tuple(sorted(missing_quotes)),
        equity_usd=equity_usd,
        max_planned_order_usd=max_planned_order_usd,
        capped_attempts=capped_attempts,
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
) -> dict[str, Any]:
    headline_bps = HEADLINE_COST_BPS
    n_days = len(result.dates)
    summary: dict[str, Any] = {
        "panel": result.panel,
        "armId": result.arm_id,
        "sessions": n_days,
        "trades": len(result.trades),
        "entries": len(result.entries),
        "hftFills": result.hft_fills,
        "hftAttempts": result.hft_attempts,
        "coverage": dict(result.coverage),
        "unresolvedDates": list(result.unresolved_dates),
        "missingQuoteDates": list(result.missing_quote_dates),
        "scope": "PRICED_PAIRS_ONLY" if result.trades else "NO_PRICED_PAIRS",
    }
    if result.max_planned_order_usd is not None:
        summary["maxPlannedOrderUsd"] = result.max_planned_order_usd
        summary["cappedAttempts"] = result.capped_attempts
    if not result.trades:
        return {**summary, "costs": {}, "pairedDeltaAt3bp": None}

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
        round(min((total_headline - sym_pnl) / n_days for sym_pnl in by_symbol.values()), 2) if by_symbol else 0.0
    )

    paired_delta: dict[str, float] | None = None
    if (
        baseline is not None
        and baseline.panel == result.panel
        and baseline.dates == result.dates
        and baseline.equity_usd == result.equity_usd
        and baseline.max_planned_order_usd == result.max_planned_order_usd
        and baseline.trades
        and not (
            baseline.unresolved_dates
            or result.unresolved_dates
            or result.missing_quote_dates
            or baseline.missing_quote_dates
        )
    ):
        base_series = daily_net_series(baseline, headline_bps)
        diffs = [a - b for a, b in zip(headline_series, base_series, strict=True)]
        p_val = float(rxe.paired_block_sign_flip_p(diffs, block_len=5, n_draws=5000, seed=42))
        paired_delta = {
            "baselineArmId": baseline.arm_id,
            "deltaDailyUsd": round(float(np.mean(diffs)), 2),
            "signFlipPValue": round(p_val, 4),
        }

    return {
        **summary,
        "costs": costs,
        "yearlyHeadlineUsdPerDay": yearly_headline,
        "positiveYears": f"{positive_years}/{len(by_year)}",
        "losoMinDailyUsdAt3bp": loso_min,
        "pairedDeltaAt3bp": paired_delta,
    }


def verify_causality_invariance(
    sessions: Sequence[xur.XenonSessionData],
    *,
    equity_usd: float = DEFAULT_EQUITY_USD,
    max_planned_order_usd: int | None = None,
) -> dict[str, Any]:
    """Perturb bars strictly after (target_date, cutoff) and confirm earlier trades are invariant."""
    if not sessions:
        return {"ok": False, "error": "empty sessions", "cutoffs": {}}
    spec = ARMS[3]  # A3_OPENING_CORE_WH119_1X

    def replay(rows: Sequence[xur.XenonSessionData], name: str) -> ConversionReplayResult:
        return simulate_conversion_arm(
            rows, spec, panel_name=name, equity_usd=equity_usd, max_planned_order_usd=max_planned_order_usd
        )

    baseline = replay(sessions, "CAUSALITY_BASE")
    active = {x.session_date for x in baseline.entries if x.minute <= 60}
    indices = [i for i, s in enumerate(sessions) if s.date in active]
    if not indices:
        return {"ok": False, "error": "No opening decisions to perturb", "cutoffs": {}}
    target_idx = indices[len(indices) // 2]
    target_date = sessions[target_idx].date
    results: dict[str, Any] = {"ok": True, "targetDate": target_date, "cutoffs": {}}
    for cutoff in (5, 60, 150):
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
        check = replay(perturbed, f"CAUSALITY_CUT_{cutoff}")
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

        def entries_through(data: ConversionReplayResult, minute: int = cutoff) -> list[EntrySnapshot]:
            return [
                x
                for x in data.entries
                if x.session_date < target_date or (x.session_date == target_date and x.minute <= minute)
            ]

        early = entries_through(baseline)
        matched = base_prefix == check_prefix and early == entries_through(check)
        results["cutoffs"][str(cutoff)] = {
            "prefixEntries": len(early),
            "targetDatePrefixEntries": sum(x.session_date == target_date for x in early),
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
    iex_sessions = xur.build_xenon_sessions_from_rth_bars(rth_iex, close_mins, symbols=xur.XENON_CANDIDATE_SYMBOLS)
    if panel_name == "CHRON_IEX_1M_2026":
        scored = frozenset(s.date for s in iex_sessions[10:])
        return iex_sessions, False, scored, None, None
    if panel_name == "CHRON_HFT_5S_2026":
        hft_dates = sorted(s.date for s in iex_sessions if "2026-11-16" <= s.date <= "2026-12-18")
        scored = frozenset(hft_dates)
        q_panels, t_panels = rxe.load_hft_5s_panels_for_dates(hft_dir, xur.XENON_CANDIDATE_SYMBOLS, scored)
        return iex_sessions, False, scored, q_panels, t_panels
    raise ValueError(f"Unknown panel: {panel_name}")


def render_markdown_report(report: Mapping[str, Any]) -> str:
    lines = [
        "# Opening and rolling order replay",
        "",
        f"The offline study uses {report['schemaVersion']} and a fixed ${report['equityUsd']:,.2f} reference balance. "
        "B0 approximates the opening and rolling planner before Jev selection. A1 removes rolling entries. "
        "A2 also skips the morning rotation. A3 holds a profitable opening leg through the flatten deadline "
        "if its mark qualifies at the first scheduled exit. The 1x and 3x scenarios use different size targets.",
        "",
        "Each cost column shows dollars per session across the full panel, including warmup and missing days, "
        "for entries with a priced exit. Every pair pays the modeled 2026-07-01 fees. The column heading adds "
        "basis points per side. B0 and A1-A3 use 3 bp for reentry. The drawdown column uses fixed equity and 3 bp.",
        "",
        "Unresolved positions leave unknown exposure and block later entries that day. The table counts dates with "
        "unresolved positions or no quotes. The JSON lists the reasons. Paired daily differences are withheld "
        "when either scenario lacks exit or day coverage.",
        "",
        "Bar runs use next opens, a 10 bp entry limit, and the prior completed close at the checkpoint rounded "
        "down to a bar boundary. The five-minute panel coarsens the opening signal and grace periods. "
        "The quote study samples the last completed five-second bucket, with 20 seconds of modeled delay and "
        "full displayed size at entry and exit. Stop marks use the bucket after the trigger and respect the limit.",
        "",
        "These inspected samples overlap. Arrival timestamps, impact, queue priority, partial fills, short "
        "availability, borrow, capital depletion and operating costs could change the outcome.",
        "",
    ]
    if "reentryComparisons" in report:
        lines.extend(
            [
                "B0 and A1 through A3 require a same-side win after fees and 3 bp per side before a second trade. "
                "R1 uses fees alone for that decision. R2 allows one filled trade per symbol per session. "
                "Both replay every subsequent decision at the same risk size as B0. Reported costs are unchanged.",
                "",
            ]
        )
    if "maxPlannedOrderUsd" in report:
        lines.extend(
            [
                f"Limit planned orders to ${report['maxPlannedOrderUsd']:,} using the greater of the prior close "
                "and the order limit. A short sale can execute above that price. The JSON counts every attempt "
                "where sizing reduced shares, including retries and orders that missed the minimum or lacked depth.",
                "",
            ]
        )
    if "causalitySelfTest" in report:
        result = report["causalitySelfTest"]
        status = "passed" if result["ok"] else "failed"
        lines.extend([f"The future-bar perturbation check {status} on {result['targetDate']}.", ""])
    for panel_name, rows in report["panels"].items():
        lines.extend(
            [
                f"## {panel_name}",
                "",
                "| Variant | Days | Pairs / entries | Unresolved days | Days without quotes | "
                "0 bp | 2 bp | 3 bp | 5 bp | Drawdown ($) | Change vs B0 at 3 bp |",
                "| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |",
            ]
        )
        for row in rows:
            c = row["costs"]
            change = row["pairedDeltaAt3bp"]
            cells = [
                row["armId"],
                str(row["sessions"]),
                f"{row['trades']} / {row['entries']}",
                str(len(row["unresolvedDates"])),
                str(len(row["missingQuoteDates"])) if panel_name == "CHRON_HFT_5S_2026" else "—",
                *(f"{c[key]['meanDailyUsd']:+.2f}" if c else "n/a" for key in ("0", "2", "3", "5")),
                f"{c['3']['maxDrawdownUsd']:,.2f}" if c else "n/a",
                f"{change['deltaDailyUsd']:+.2f}" if change else "—",
            ]
            lines.append("| " + " | ".join(cells) + " |")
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
    parser.add_argument(
        "--max-planned-order-usd",
        type=int,
        help="Cap reserved notional per order in whole USD before checking fill prices or size.",
    )
    parser.add_argument(
        "--compare-reentry",
        action="store_true",
        help="Also replay B0 with a fee-only prior win or one filled round trip per symbol and session.",
    )
    parser.add_argument("--causality-self-test", action="store_true")
    args = parser.parse_args(argv)

    panel_list = list(ALL_PANELS) if args.panels == "all" else [p.strip() for p in args.panels.split(",") if p.strip()]
    if not panel_list or len(set(panel_list)) != len(panel_list) or not set(panel_list).issubset(ALL_PANELS):
        raise ValueError("Expected distinct named panels")
    _validate_sizing(args.equity_usd, args.max_planned_order_usd)
    if args.out_json.resolve() == args.out_md.resolve():
        raise ValueError("JSON and Markdown need separate destinations")
    report: dict[str, Any] = {
        "schemaVersion": SCHEMA_VERSION,
        "inputDigests": rxe.verify_vaults(args.bundle_dir, args.hft_dir),
        "strategyStatus": "OFFLINE_ONLY",
        "feeScenario": "2026-07-01 per isolated pair",
        "exitExecutionLeadMs": EXIT_LEAD_MS,
        "quoteLatencyMs": HFT_LATENCY_MS,
        "equityUsd": args.equity_usd,
        "headlineCostBps": HEADLINE_COST_BPS,
        "panels": {},
    }

    if args.max_planned_order_usd is not None:
        report["maxPlannedOrderUsd"] = args.max_planned_order_usd

    arms = ARMS
    if args.compare_reentry:
        arms += REENTRY_ARMS
        report["reentryComparisons"] = {arm.arm_id: arm.reentry_rule for arm in REENTRY_ARMS}

    causality_sessions: list[xur.XenonSessionData] | None = None
    for panel_name in panel_list:
        sessions, is_5m, scored, q_panels, t_panels = _load_panel(panel_name, args.bundle_dir, args.hft_dir)
        if args.causality_self_test and causality_sessions is None and not is_5m and len(sessions) >= 15:
            causality_sessions = sessions[:15]
        results_by_id: dict[str, ConversionReplayResult] = {}
        rows: list[dict[str, Any]] = []
        for spec in arms:
            res = simulate_conversion_arm(
                sessions,
                spec,
                panel_name=panel_name,
                is_5m=is_5m,
                scored_dates=scored,
                q_panels=q_panels,
                t_panels=t_panels,
                equity_usd=args.equity_usd,
                max_planned_order_usd=args.max_planned_order_usd,
            )
            results_by_id[spec.arm_id] = res
            base_id = "B0_V60_BASE_3X" if spec.risk_mult >= 3.0 else "B0_V60_BASE_1X"
            baseline = None if spec.arm_id == base_id else results_by_id.get(base_id)
            rows.append(summarize_replay(res, baseline))
        report["panels"][panel_name] = rows

    if args.causality_self_test:
        if causality_sessions is None:
            raise RuntimeError("Causality self-test requires at least one 1m panel with >= 15 sessions.")
        causality = verify_causality_invariance(
            causality_sessions, equity_usd=args.equity_usd, max_planned_order_usd=args.max_planned_order_usd
        )
        report["causalitySelfTest"] = causality
        if not causality["ok"]:
            sys.stderr.write("CAUSALITY_SELF_TEST=FAIL\n")
            return 2

    args.out_json.parent.mkdir(parents=True, exist_ok=True)
    args.out_md.parent.mkdir(parents=True, exist_ok=True)
    args.out_json.write_text(json.dumps(report, indent=2, sort_keys=True, allow_nan=False) + "\n", encoding="utf-8")
    md_text = render_markdown_report(report)
    args.out_md.write_text(md_text, encoding="utf-8")
    sys.stdout.write(md_text)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
