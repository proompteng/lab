"""Strictly causal multi-sleeve Jev reversal and failed-breakout research engine.

Pure Python standard library implementation with exact integer-microdollar arithmetic
matching ``services/bayn/src/jev/reversal-policy.ts``. Contains zero live order or
execution authority. No raw datasets or run outputs belong in Git.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import math
import random
from dataclasses import dataclass
from pathlib import Path
from typing import Any

BPS = 10_000
MICROS = 1_000_000
CENT_MICROS = 10_000
SEC_SELL_NUMERATOR = 206
SEC_SELL_DENOMINATOR = 10_000_000 * CENT_MICROS
TAF_SELL_PER_SHARE_MICROS = 195
TAF_MAX_PER_ORDER_MICROS = 9_790_000
CAT_PER_SHARE_MICROS = 3

PAPER_68D_NET_USD = -7151.61
PAPER_68D_SESSIONS = 68
TARGET_PER_DAY_USD = 1000.0

V52_CANDIDATE_SYMBOLS: tuple[str, ...] = (
    "AAPL",
    "AMD",
    "AMZN",
    "AVGO",
    "COHR",
    "GOOGL",
    "INTC",
    "IWM",
    "META",
    "MRVL",
    "MSFT",
    "MU",
    "NFLX",
    "NVDA",
    "QQQ",
    "SMH",
    "TSLA",
)

CLUSTER_BY_SYMBOL: dict[str, str] = {
    "AMD": "SEMICONDUCTORS",
    "AVGO": "SEMICONDUCTORS",
    "COHR": "SEMICONDUCTORS",
    "INTC": "SEMICONDUCTORS",
    "MRVL": "SEMICONDUCTORS",
    "MU": "SEMICONDUCTORS",
    "NVDA": "SEMICONDUCTORS",
    "SMH": "SEMICONDUCTORS",
    "AAPL": "MEGACAP_TECH",
    "AMZN": "MEGACAP_TECH",
    "GOOGL": "MEGACAP_TECH",
    "META": "MEGACAP_TECH",
    "MSFT": "MEGACAP_TECH",
    "NFLX": "MEGACAP_TECH",
    "TSLA": "MEGACAP_TECH",
    "IWM": "BROAD_INDEX",
    "QQQ": "BROAD_INDEX",
}


def _ceil_div(numerator: int, denominator: int) -> int:
    if numerator <= 0:
        return 0
    return (numerator + denominator - 1) // denominator


def _price_to_micros(price: float) -> int:
    return round(price * MICROS)


def _canonical_hash(payload: Any) -> str:
    encoded = json.dumps(payload, sort_keys=True, separators=(",", ":")).encode("utf-8")
    return hashlib.sha256(encoded).hexdigest()


@dataclass(frozen=True)
class OpeningGapPolicy:
    enabled: bool = True
    pairs_per_side: int = 2
    min_valid_symbols: int = 10
    entry_minute: int = 2
    exit_minute: int = 15
    max_gross_weight_bps: int = 15_000
    max_per_position_weight_bps: int = 3_750
    protective_stop_bps: int | None = None


@dataclass(frozen=True)
class FailedBreakoutSweepPolicy:
    enabled: bool = True
    lookback_minutes: int = 60
    min_bar_range_bps: int = 20
    min_wick_ratio_bps: int = 3_500
    min_cross_symbol_breadth: int = 2
    hold_minutes: int = 30
    last_signal_minute: int = 308
    post_exit_cooldown_minutes: int = 15
    max_gross_weight_bps: int = 15_000
    max_per_position_weight_bps: int = 3_750
    protective_stop_bps: int | None = None


@dataclass(frozen=True)
class EodOverextensionPolicy:
    enabled: bool = True
    observation_minute: int = 120
    signal_minute: int = 339
    min_session_exit_minute: int = 380
    pairs_per_side: int = 2
    min_valid_symbols: int = 10
    max_gross_weight_bps: int = 15_000
    max_per_position_weight_bps: int = 3_750
    protective_stop_bps: int | None = None


@dataclass(frozen=True)
class ReversalPolicy:
    schema_version: str = "bayn.jev-reversal-policy.v1"
    max_concurrent_positions: int = 4
    max_net_directional_weight_bps: int = 10_000
    max_same_direction_per_cluster: int = 2
    max_prior_5m_volume_participation_bps: int = 1_500
    slippage_bps_per_side: int = 2
    opening_gap: OpeningGapPolicy = OpeningGapPolicy()
    failed_breakout_sweep: FailedBreakoutSweepPolicy = FailedBreakoutSweepPolicy()
    eod_overextension: EodOverextensionPolicy = EodOverextensionPolicy()

    def to_wire_dict(self) -> dict[str, Any]:
        return {
            "schemaVersion": self.schema_version,
            "maxConcurrentPositions": self.max_concurrent_positions,
            "maxNetDirectionalWeightBps": self.max_net_directional_weight_bps,
            "maxSameDirectionPerCluster": self.max_same_direction_per_cluster,
            "maxPrior5mVolumeParticipationBps": self.max_prior_5m_volume_participation_bps,
            "slippageBpsPerSide": self.slippage_bps_per_side,
            "openingGap": {
                "enabled": self.opening_gap.enabled,
                "pairsPerSide": self.opening_gap.pairs_per_side,
                "minValidSymbols": self.opening_gap.min_valid_symbols,
                "entryMinute": self.opening_gap.entry_minute,
                "exitMinute": self.opening_gap.exit_minute,
                "maxGrossWeightBps": self.opening_gap.max_gross_weight_bps,
                "maxPerPositionWeightBps": self.opening_gap.max_per_position_weight_bps,
                "protectiveStopBps": self.opening_gap.protective_stop_bps,
            },
            "failedBreakoutSweep": {
                "enabled": self.failed_breakout_sweep.enabled,
                "lookbackMinutes": self.failed_breakout_sweep.lookback_minutes,
                "minBarRangeBps": self.failed_breakout_sweep.min_bar_range_bps,
                "minWickRatioBps": self.failed_breakout_sweep.min_wick_ratio_bps,
                "minCrossSymbolBreadth": self.failed_breakout_sweep.min_cross_symbol_breadth,
                "holdMinutes": self.failed_breakout_sweep.hold_minutes,
                "lastSignalMinute": self.failed_breakout_sweep.last_signal_minute,
                "postExitCooldownMinutes": self.failed_breakout_sweep.post_exit_cooldown_minutes,
                "maxGrossWeightBps": self.failed_breakout_sweep.max_gross_weight_bps,
                "maxPerPositionWeightBps": self.failed_breakout_sweep.max_per_position_weight_bps,
                "protectiveStopBps": self.failed_breakout_sweep.protective_stop_bps,
            },
            "eodOverextension": {
                "enabled": self.eod_overextension.enabled,
                "observationMinute": self.eod_overextension.observation_minute,
                "signalMinute": self.eod_overextension.signal_minute,
                "minSessionExitMinute": self.eod_overextension.min_session_exit_minute,
                "pairsPerSide": self.eod_overextension.pairs_per_side,
                "minValidSymbols": self.eod_overextension.min_valid_symbols,
                "maxGrossWeightBps": self.eod_overextension.max_gross_weight_bps,
                "maxPerPositionWeightBps": self.eod_overextension.max_per_position_weight_bps,
                "protectiveStopBps": self.eod_overextension.protective_stop_bps,
            },
        }

    def policy_hash(self) -> str:
        return _canonical_hash(self.to_wire_dict())


V52_STRICT_REVERSAL_POLICY = ReversalPolicy()

MARKET_NEUTRAL_200_REVERSAL_POLICY = ReversalPolicy(
    opening_gap=OpeningGapPolicy(max_gross_weight_bps=20_000, max_per_position_weight_bps=5_000),
    eod_overextension=EodOverextensionPolicy(max_gross_weight_bps=20_000, max_per_position_weight_bps=5_000),
)

MARKET_NEUTRAL_OPEN_CLOSE_POLICY = ReversalPolicy(
    failed_breakout_sweep=FailedBreakoutSweepPolicy(enabled=False),
)

POLICIES: dict[str, ReversalPolicy] = {
    "v52_strict": V52_STRICT_REVERSAL_POLICY,
    "mn_200": MARKET_NEUTRAL_200_REVERSAL_POLICY,
    "mn_open_close": MARKET_NEUTRAL_OPEN_CLOSE_POLICY,
}


@dataclass(frozen=True)
class MinuteBar:
    minute: int
    open_micros: int
    high_micros: int
    low_micros: int
    close_micros: int
    volume: int


@dataclass(frozen=True)
class Candidate:
    sleeve: str
    symbol: str
    side: str
    signal_minute: int
    entry_minute: int
    max_exit_minute: int
    score_num: int
    score_den: int


@dataclass(frozen=True)
class TradeReceipt:
    sleeve: str
    symbol: str
    side: str
    signal_minute: int
    open_minute: int
    exit_minute: int
    shares: int
    entry_price_micros: int
    exit_price_micros: int
    stop_price_micros: int | None
    exit_reason: str
    gross_pnl_micros: int


@dataclass(frozen=True)
class FeeBreakdown:
    sec_micros: int
    taf_micros: int
    cat_micros: int
    total_micros: int


@dataclass(frozen=True)
class SessionResult:
    date: str
    policy_hash: str
    opening_equity_micros: int
    closing_equity_micros: int
    gross_pnl_micros: int
    fees: FeeBreakdown
    net_pnl_micros: int
    sleeve_gross_micros: dict[str, int]
    sleeve_trades: dict[str, int]
    trades: tuple[TradeReceipt, ...]
    receipt_hash: str


def apply_adverse_slippage(price_micros: int, action: str, slip_bps: int) -> int:
    if action == "BUY":
        return _ceil_div(price_micros * (BPS + slip_bps), BPS)
    return (price_micros * (BPS - slip_bps)) // BPS


def compute_stop_price_micros(entry_micros: int, side: str, stop_bps: int) -> int:
    if side == "LONG":
        return (entry_micros * (BPS - stop_bps)) // BPS
    return _ceil_div(entry_micros * (BPS + stop_bps), BPS)


def calculate_exact_equity_fees_micros(
    date: str,
    sell_notional_micros: int,
    sell_order_shares: list[int],
    total_shares: int,
) -> FeeBreakdown:
    sec = _ceil_div(sell_notional_micros * SEC_SELL_NUMERATOR, SEC_SELL_DENOMINATOR) * CENT_MICROS
    is_q4_2026 = "2026-10-01" <= date < "2027-01-01"
    taf = 0
    if not is_q4_2026:
        raw_taf = sum(
            min(sh * TAF_SELL_PER_SHARE_MICROS, TAF_MAX_PER_ORDER_MICROS) for sh in sell_order_shares if sh > 0
        )
        taf = _ceil_div(raw_taf, CENT_MICROS) * CENT_MICROS if raw_taf > 0 else 0
    cat = _ceil_div(total_shares * CAT_PER_SHARE_MICROS, CENT_MICROS) * CENT_MICROS if total_shares > 0 else 0
    return FeeBreakdown(sec_micros=sec, taf_micros=taf, cat_micros=cat, total_micros=sec + taf + cat)


def _compare_rational_asc(a_num: int, a_den: int, b_num: int, b_den: int) -> int:
    lhs = a_num * b_den
    rhs = b_num * a_den
    return -1 if lhs < rhs else (1 if lhs > rhs else 0)


def _rational_key(num: int, den: int) -> float:
    return num / den if den > 0 else 0.0


def _sort_candidates_exact(rows: list[tuple[str, int, int]], descending: bool = False) -> list[tuple[str, int, int]]:
    from functools import cmp_to_key

    def cmp(a: tuple[str, int, int], b: tuple[str, int, int]) -> int:
        c = (
            _compare_rational_asc(b[1], b[2], a[1], a[2])
            if descending
            else _compare_rational_asc(a[1], a[2], b[1], b[2])
        )
        if c != 0:
            return c
        return -1 if a[0] < b[0] else (1 if a[0] > b[0] else 0)

    return sorted(rows, key=cmp_to_key(cmp))


def _pick_balanced_pairs(
    ranked: list[tuple[str, int, int]],
    pairs_per_side: int,
    max_per_cluster: int,
    sleeve: str,
    signal_minute: int,
    entry_minute: int,
    max_exit_minute: int,
) -> list[Candidate]:
    longs: list[Candidate] = []
    shorts: list[Candidate] = []
    chosen: set[str] = set()
    for side, desc, bucket in (("LONG", False, longs), ("SHORT", True, shorts)):
        used: dict[str, int] = {}
        for sym, num, den in _sort_candidates_exact(ranked, descending=desc):
            if sym in chosen:
                continue
            cluster = CLUSTER_BY_SYMBOL.get(sym, sym)
            if used.get(cluster, 0) >= max_per_cluster:
                continue
            bucket.append(Candidate(sleeve, sym, side, signal_minute, entry_minute, max_exit_minute, num, den))
            chosen.add(sym)
            used[cluster] = used.get(cluster, 0) + 1
            if len(bucket) >= pairs_per_side:
                break
    if len(longs) < pairs_per_side or len(shorts) < pairs_per_side:
        return []
    return longs + shorts


def select_opening_gap_candidates(
    prior_close_by_symbol: dict[str, int],
    trigger_bars: dict[str, dict[int, MinuteBar]],
    eod_exit_minute: int,
    policy: ReversalPolicy,
    extra_delay_minutes: int = 0,
) -> list[Candidate]:
    cfg = policy.opening_gap
    if not cfg.enabled:
        return []
    entry_minute = cfg.entry_minute + extra_delay_minutes
    max_exit_minute = min(cfg.exit_minute, eod_exit_minute)
    if entry_minute >= max_exit_minute:
        return []
    ranked: list[tuple[str, int, int]] = []
    for sym, bars in trigger_bars.items():
        prev_close = prior_close_by_symbol.get(sym)
        bar0 = bars.get(0)
        if prev_close is None or prev_close <= 0 or bar0 is None:
            continue
        ranked.append((sym, bar0.open_micros - prev_close, prev_close))
    if len(ranked) < cfg.min_valid_symbols:
        return []
    return _pick_balanced_pairs(
        ranked,
        cfg.pairs_per_side,
        policy.max_same_direction_per_cluster,
        "OPENING_GAP_OVERSHOOT",
        0,
        entry_minute,
        max_exit_minute,
    )


def select_failed_breakout_sweep_candidates(
    signal_minute: int,
    trigger_bars: dict[str, dict[int, MinuteBar]],
    eod_exit_minute: int,
    policy: ReversalPolicy,
    extra_delay_minutes: int = 0,
) -> list[Candidate]:
    cfg = policy.failed_breakout_sweep
    if not cfg.enabled:
        return []
    last_signal = min(cfg.last_signal_minute, eod_exit_minute - cfg.hold_minutes - 1)
    if signal_minute < cfg.lookback_minutes or signal_minute > last_signal:
        return []
    entry_minute = signal_minute + 1 + extra_delay_minutes
    if entry_minute >= eod_exit_minute:
        return []

    long_sweeps: list[tuple[str, int, int, int]] = []
    short_sweeps: list[tuple[str, int, int, int]] = []
    for sym, bars in trigger_bars.items():
        cur = bars.get(signal_minute)
        if cur is None:
            continue
        prior_high: int | None = None
        prior_low: int | None = None
        for k in range(signal_minute - cfg.lookback_minutes, signal_minute):
            p = bars.get(k)
            if p is None:
                continue
            prior_high = p.high_micros if prior_high is None else max(prior_high, p.high_micros)
            prior_low = p.low_micros if prior_low is None else min(prior_low, p.low_micros)
        if prior_high is None or prior_low is None:
            continue
        rng = cur.high_micros - cur.low_micros
        if rng <= 0 or cur.open_micros <= 0:
            continue
        body_lo = min(cur.open_micros, cur.close_micros)
        body_hi = max(cur.open_micros, cur.close_micros)
        if cur.low_micros < prior_low and cur.close_micros > prior_low:
            long_sweeps.append((sym, cur.open_micros, rng, body_lo - cur.low_micros))
        if cur.high_micros > prior_high and cur.close_micros < prior_high:
            short_sweeps.append((sym, cur.open_micros, rng, cur.high_micros - body_hi))

    max_exit = min(eod_exit_minute, entry_minute + cfg.hold_minutes - 1)
    qualified_by_sym: dict[str, list[tuple[str, int, int, str, int]]] = {}
    for side, sweeps in (("LONG", long_sweeps), ("SHORT", short_sweeps)):
        if len(sweeps) < cfg.min_cross_symbol_breadth:
            continue
        for sym, op, rng, wick in sweeps:
            if rng * BPS < op * cfg.min_bar_range_bps:
                continue
            if wick * BPS < rng * cfg.min_wick_ratio_bps:
                continue
            qualified_by_sym.setdefault(sym, []).append((sym, rng, op, side, wick))

    raw_admitted: list[tuple[str, int, int, str]] = []
    for sym_sweeps in qualified_by_sym.values():
        if len(sym_sweeps) == 1:
            sym, rng, op, side, _ = sym_sweeps[0]
            raw_admitted.append((sym, rng, op, side))
        elif len(sym_sweeps) == 2 and sym_sweeps[0][4] != sym_sweeps[1][4]:
            winner = sym_sweeps[0] if sym_sweeps[0][4] > sym_sweeps[1][4] else sym_sweeps[1]
            raw_admitted.append((winner[0], winner[1], winner[2], winner[3]))

    from functools import cmp_to_key

    def cmp(a: tuple[str, int, int, str], b: tuple[str, int, int, str]) -> int:
        c = _compare_rational_asc(a[1], a[2], b[1], b[2])
        if c != 0:
            return c
        return -1 if a[0] < b[0] else (1 if a[0] > b[0] else 0)

    return [
        Candidate("FAILED_BREAKOUT_SWEEP", sym, side, signal_minute, entry_minute, max_exit, rng, op)
        for sym, rng, op, side in sorted(raw_admitted, key=cmp_to_key(cmp))
    ]


def select_eod_overextension_candidates(
    trigger_bars: dict[str, dict[int, MinuteBar]],
    eod_exit_minute: int,
    policy: ReversalPolicy,
    extra_delay_minutes: int = 0,
) -> list[Candidate]:
    cfg = policy.eod_overextension
    if not cfg.enabled or eod_exit_minute < cfg.min_session_exit_minute:
        return []
    entry_minute = cfg.signal_minute + 1 + extra_delay_minutes
    if entry_minute >= eod_exit_minute:
        return []
    ranked: list[tuple[str, int, int]] = []
    for sym, bars in trigger_bars.items():
        b0 = bars.get(0)
        bobs = bars.get(cfg.observation_minute)
        if b0 is None or bobs is None or b0.open_micros <= 0:
            continue
        ranked.append((sym, bobs.close_micros - b0.open_micros, b0.open_micros))
    if len(ranked) < cfg.min_valid_symbols:
        return []
    return _pick_balanced_pairs(
        ranked,
        cfg.pairs_per_side,
        policy.max_same_direction_per_cluster,
        "EOD_OVEREXTENSION",
        cfg.signal_minute,
        entry_minute,
        eod_exit_minute,
    )


def _prior_5m_avg_volume(bars: dict[int, MinuteBar], entry_minute: int) -> int:
    start = max(0, entry_minute - 5)
    vals = [bars[k].volume for k in range(start, entry_minute) if k in bars]
    if not vals:
        return 0
    return sum(vals) // len(vals)


def _sleeve_limits(policy: ReversalPolicy, sleeve: str) -> tuple[int, int, int | None]:
    if sleeve == "OPENING_GAP_OVERSHOOT":
        c = policy.opening_gap
        return c.max_gross_weight_bps, c.max_per_position_weight_bps, c.protective_stop_bps
    if sleeve == "FAILED_BREAKOUT_SWEEP":
        c = policy.failed_breakout_sweep
        return c.max_gross_weight_bps, c.max_per_position_weight_bps, c.protective_stop_bps
    c = policy.eod_overextension
    return c.max_gross_weight_bps, c.max_per_position_weight_bps, c.protective_stop_bps


def simulate_session(
    date: str,
    opening_equity_micros: int,
    eod_exit_minute: int,
    prior_close_by_symbol: dict[str, int],
    trigger_bars: dict[str, dict[int, MinuteBar]],
    execution_bars: dict[str, dict[int, MinuteBar]],
    policy: ReversalPolicy = V52_STRICT_REVERSAL_POLICY,
    extra_delay_minutes: int = 0,
) -> SessionResult:
    if opening_equity_micros <= 0:
        raise ValueError("opening_equity_micros must be positive")
    slip = policy.slippage_bps_per_side
    eq = opening_equity_micros
    gross_pnl = 0
    sell_notional = 0
    sell_order_shares: list[int] = []
    total_shares = 0
    open_positions: list[dict[str, Any]] = []
    trades: list[TradeReceipt] = []
    next_avail: dict[str, int] = {}
    sleeve_gross = {"OPENING_GAP_OVERSHOOT": 0, "FAILED_BREAKOUT_SWEEP": 0, "EOD_OVEREXTENSION": 0}
    sleeve_trades = {"OPENING_GAP_OVERSHOOT": 0, "FAILED_BREAKOUT_SWEEP": 0, "EOD_OVEREXTENSION": 0}

    def try_enter(cand: Candidate) -> None:
        nonlocal sell_notional, total_shares
        if cand.entry_minute >= eod_exit_minute:
            return
        if len(open_positions) >= policy.max_concurrent_positions:
            return
        if any(p["symbol"] == cand.symbol for p in open_positions):
            return
        cluster = CLUSTER_BY_SYMBOL.get(cand.symbol, cand.symbol)
        if (
            sum(
                1
                for p in open_positions
                if CLUSTER_BY_SYMBOL.get(p["symbol"], p["symbol"]) == cluster and p["side"] == cand.side
            )
            >= policy.max_same_direction_per_cluster
        ):
            return
        exec_bars = execution_bars.get(cand.symbol)
        if exec_bars is None:
            return
        entry_bar = exec_bars.get(cand.entry_minute)
        if entry_bar is None:
            return
        # Size strictly from completed prior bars (no lookahead into entry bar's closing volume).
        prior_vol = _prior_5m_avg_volume(exec_bars, cand.entry_minute)
        if prior_vol <= 0:
            return

        entry_action = "BUY" if cand.side == "LONG" else "SELL"
        entry_px = apply_adverse_slippage(entry_bar.open_micros, entry_action, slip)
        if entry_px <= 0:
            return

        gross_bps, pos_bps, stop_bps = _sleeve_limits(policy, cand.sleeve)
        cur_gross = sum(p["notional"] for p in open_positions)
        cur_net = sum(p["notional"] if p["side"] == "LONG" else -p["notional"] for p in open_positions)
        rem_gross = (eq * gross_bps) // BPS - cur_gross
        rem_net = (eq * policy.max_net_directional_weight_bps) // BPS + (-cur_net if cand.side == "LONG" else cur_net)
        if rem_gross <= 0 or rem_net <= 0:
            return
        pos_cap = (eq * pos_bps) // BPS
        max_notional = min(pos_cap, rem_gross, rem_net)
        sh_not = max_notional // entry_px
        sh_prior = (prior_vol * policy.max_prior_5m_volume_participation_bps) // BPS
        shares = min(sh_not, sh_prior)
        if shares < 1:
            return

        notional = shares * entry_px
        stop_px = None if stop_bps is None else compute_stop_price_micros(entry_px, cand.side, stop_bps)
        total_shares += shares
        if cand.side == "SHORT":
            sell_notional += notional
            sell_order_shares.append(shares)
        open_positions.append(
            {
                "sleeve": cand.sleeve,
                "symbol": cand.symbol,
                "side": cand.side,
                "signal_minute": cand.signal_minute,
                "open_minute": cand.entry_minute,
                "max_exit_minute": min(cand.max_exit_minute, eod_exit_minute),
                "shares": shares,
                "entry_px": entry_px,
                "stop_px": stop_px,
                "notional": notional,
            }
        )

    pending_entries: dict[int, list[Candidate]] = {}

    def schedule_entry(cand: Candidate) -> None:
        if cand.entry_minute >= eod_exit_minute:
            return
        pending_entries.setdefault(cand.entry_minute, []).append(cand)

    for minute in range(0, eod_exit_minute + 1):
        # 1. Admit scheduled entries at bar `minute` open using strictly prior-bar equity and book state.
        for cand in pending_entries.pop(minute, ()):
            if cand.sleeve == "FAILED_BREAKOUT_SWEEP" and cand.signal_minute < next_avail.get(cand.symbol, 0):
                continue
            try_enter(cand)

        # 2. Evaluate exits for open positions on bar `minute`.
        still_open: list[dict[str, Any]] = []
        for pos in open_positions:
            if minute < pos["open_minute"]:
                still_open.append(pos)
                continue
            bar = execution_bars.get(pos["symbol"], {}).get(minute)
            if bar is None:
                still_open.append(pos)
                continue
            exit_px: int | None = None
            exit_reason: str | None = None
            stop_px = pos["stop_px"]
            if pos["side"] == "LONG":
                if stop_px is not None and bar.open_micros <= stop_px:
                    exit_px = apply_adverse_slippage(bar.open_micros, "SELL", slip)
                    exit_reason = "STOP"
                elif stop_px is not None and bar.low_micros <= stop_px:
                    exit_px = apply_adverse_slippage(stop_px, "SELL", slip)
                    exit_reason = "STOP"
                elif minute >= eod_exit_minute:
                    exit_px = apply_adverse_slippage(bar.close_micros, "SELL", slip)
                    exit_reason = "EOD"
                elif minute >= pos["max_exit_minute"]:
                    exit_px = apply_adverse_slippage(bar.close_micros, "SELL", slip)
                    exit_reason = "TIME"
            else:
                if stop_px is not None and bar.open_micros >= stop_px:
                    exit_px = apply_adverse_slippage(bar.open_micros, "BUY", slip)
                    exit_reason = "STOP"
                elif stop_px is not None and bar.high_micros >= stop_px:
                    exit_px = apply_adverse_slippage(stop_px, "BUY", slip)
                    exit_reason = "STOP"
                elif minute >= eod_exit_minute:
                    exit_px = apply_adverse_slippage(bar.close_micros, "BUY", slip)
                    exit_reason = "EOD"
                elif minute >= pos["max_exit_minute"]:
                    exit_px = apply_adverse_slippage(bar.close_micros, "BUY", slip)
                    exit_reason = "TIME"

            if exit_px is not None and exit_reason is not None:
                pnl = (
                    (exit_px - pos["entry_px"]) * pos["shares"]
                    if pos["side"] == "LONG"
                    else (pos["entry_px"] - exit_px) * pos["shares"]
                )
                gross_pnl += pnl
                eq += pnl
                total_shares += pos["shares"]
                if pos["side"] == "LONG":
                    sell_notional += exit_px * pos["shares"]
                    sell_order_shares.append(pos["shares"])
                sleeve_gross[pos["sleeve"]] += pnl
                sleeve_trades[pos["sleeve"]] += 1
                next_avail[pos["symbol"]] = max(
                    next_avail.get(pos["symbol"], 0),
                    minute + policy.failed_breakout_sweep.post_exit_cooldown_minutes,
                )
                trades.append(
                    TradeReceipt(
                        sleeve=pos["sleeve"],
                        symbol=pos["symbol"],
                        side=pos["side"],
                        signal_minute=pos["signal_minute"],
                        open_minute=pos["open_minute"],
                        exit_minute=minute,
                        shares=pos["shares"],
                        entry_price_micros=pos["entry_px"],
                        exit_price_micros=exit_px,
                        stop_price_micros=stop_px,
                        exit_reason=exit_reason,
                        gross_pnl_micros=pnl,
                    )
                )
            else:
                still_open.append(pos)
        open_positions = still_open

        if minute == 0:
            for cand in select_opening_gap_candidates(
                prior_close_by_symbol, trigger_bars, eod_exit_minute, policy, extra_delay_minutes
            ):
                schedule_entry(cand)

        for cand in select_failed_breakout_sweep_candidates(
            minute, trigger_bars, eod_exit_minute, policy, extra_delay_minutes
        ):
            if minute < next_avail.get(cand.symbol, 0):
                continue
            schedule_entry(cand)

        if minute == policy.eod_overextension.signal_minute:
            for cand in select_eod_overextension_candidates(trigger_bars, eod_exit_minute, policy, extra_delay_minutes):
                schedule_entry(cand)

    if open_positions:
        unclosed = ", ".join(p["symbol"] for p in open_positions)
        raise ValueError(f"Session {date} ended with unclosed positions: {unclosed}")

    fees = calculate_exact_equity_fees_micros(date, sell_notional, sell_order_shares, total_shares)
    net_pnl = gross_pnl - fees.total_micros
    closing_eq = opening_equity_micros + net_pnl
    policy_hash = policy.policy_hash()
    trades_payload = [
        {
            "sleeve": t.sleeve,
            "symbol": t.symbol,
            "side": t.side,
            "signalMinute": t.signal_minute,
            "openMinute": t.open_minute,
            "exitMinute": t.exit_minute,
            "shares": str(t.shares),
            "entryPriceMicros": str(t.entry_price_micros),
            "exitPriceMicros": str(t.exit_price_micros),
            "stopPriceMicros": None if t.stop_price_micros is None else str(t.stop_price_micros),
            "exitReason": t.exit_reason,
            "grossPnlMicros": str(t.gross_pnl_micros),
        }
        for t in trades
    ]
    material = {
        "schemaVersion": "bayn.jev-reversal-session-receipt.v1",
        "date": date,
        "policyHash": policy_hash,
        "openingEquityMicros": str(opening_equity_micros),
        "closingEquityMicros": str(closing_eq),
        "grossPnlMicros": str(gross_pnl),
        "feeMicros": str(fees.total_micros),
        "netPnlMicros": str(net_pnl),
        "secFeeMicros": str(fees.sec_micros),
        "tafFeeMicros": str(fees.taf_micros),
        "catFeeMicros": str(fees.cat_micros),
        "tradeCount": len(trades),
        "trades": trades_payload,
    }
    receipt_hash = _canonical_hash(material)
    return SessionResult(
        date=date,
        policy_hash=policy_hash,
        opening_equity_micros=opening_equity_micros,
        closing_equity_micros=closing_eq,
        gross_pnl_micros=gross_pnl,
        fees=fees,
        net_pnl_micros=net_pnl,
        sleeve_gross_micros=sleeve_gross,
        sleeve_trades=sleeve_trades,
        trades=tuple(trades),
        receipt_hash=receipt_hash,
    )


def _load_feed_day(path: Path) -> dict[str, dict[int, MinuteBar]]:
    raw = json.loads(path.read_text(encoding="utf-8"))
    out: dict[str, dict[int, MinuteBar]] = {}
    for sym, bars in raw.items():
        if sym not in V52_CANDIDATE_SYMBOLS:
            continue
        sym_bars: dict[int, MinuteBar] = {}
        for m_str, vals in bars.items():
            m = int(m_str)
            o, h, lo, c, v = vals
            if o <= 0 or h <= 0 or lo <= 0 or c <= 0 or v < 0:
                continue
            sym_bars[m] = MinuteBar(
                minute=m,
                open_micros=_price_to_micros(o),
                high_micros=_price_to_micros(h),
                low_micros=_price_to_micros(lo),
                close_micros=_price_to_micros(c),
                volume=round(v),
            )
        out[sym] = sym_bars
    return out


def _last_close_by_symbol(day_bars: dict[str, dict[int, MinuteBar]]) -> dict[str, int]:
    out: dict[str, int] = {}
    for sym, bars in day_bars.items():
        if bars:
            last_m = max(bars)
            out[sym] = bars[last_m].close_micros
    return out


def _infer_eod_exit_minute(exec_bars: dict[str, dict[int, MinuteBar]]) -> int:
    max_m = max((max(b) for b in exec_bars.values() if b), default=389)
    return 205 if max_m < 250 else 385


def _sharpe(daily: list[float]) -> float:
    n = len(daily)
    if n < 2:
        return 0.0
    mean = sum(daily) / n
    var = sum((x - mean) ** 2 for x in daily) / (n - 1)
    std = math.sqrt(var)
    return 0.0 if std == 0.0 else (mean / std) * math.sqrt(252.0)


def _max_drawdown(daily: list[float]) -> float:
    peak = 0.0
    cum = 0.0
    max_dd = 0.0
    for x in daily:
        cum += x
        if cum > peak:
            peak = cum
        dd = peak - cum
        if dd > max_dd:
            max_dd = dd
    return max_dd


def _corr(a: list[float], b: list[float]) -> float:
    n = len(a)
    if n < 2:
        return 0.0
    ma = sum(a) / n
    mb = sum(b) / n
    cov = sum((x - ma) * (y - mb) for x, y in zip(a, b, strict=True))
    va = sum((x - ma) ** 2 for x in a)
    vb = sum((y - mb) ** 2 for y in b)
    if va <= 0.0 or vb <= 0.0:
        return 0.0
    return cov / math.sqrt(va * vb)


def bootstrap_daily_summary(daily: list[float], draws: int = 10_000, seed: int = 42) -> dict[str, float]:
    n = len(daily)
    if n == 0:
        return {"mean_per_day": 0.0, "ci95_low": 0.0, "ci95_high": 0.0, "prob_positive": 0.0, "sign_flip_p2": 1.0}
    rng = random.Random(seed)
    obs = sum(daily) / n
    boot = sorted(sum(daily[rng.randrange(n)] for _ in range(n)) / n for _ in range(draws))
    lo = boot[int(0.025 * (draws - 1))]
    hi = boot[int(0.975 * (draws - 1))]
    prob_pos = sum(1 for x in boot if x > 0.0) / draws
    extreme = 0
    for _ in range(draws):
        pm = sum(x if rng.random() < 0.5 else -x for x in daily) / n
        if abs(pm) >= abs(obs) - 1e-12:
            extreme += 1
    return {
        "mean_per_day": round(obs, 4),
        "ci95_low": round(lo, 4),
        "ci95_high": round(hi, 4),
        "prob_positive": round(prob_pos, 6),
        "sign_flip_p2": round(extreme / draws, 6),
    }


def run_reversal_backtest(
    data_dir: Path,
    policy: ReversalPolicy = V52_STRICT_REVERSAL_POLICY,
    dates: list[str] | None = None,
    trigger_feed: str = "iex",
    extra_delay_minutes: int = 0,
    compound: bool = False,
    bootstrap_draws: int = 10_000,
    default_opening_equity_usd: float = 92_958.59,
) -> dict[str, Any]:
    sessions_path = data_dir / "sessions.json"
    sessions_map: dict[str, list[float]] = (
        json.loads(sessions_path.read_text(encoding="utf-8")) if sessions_path.exists() else {}
    )
    sip_dir = data_dir / "sip"
    trig_dir = data_dir / trigger_feed
    available_dates = sorted(p.stem for p in sip_dir.glob("*.json"))
    if dates is None:
        run_dates = available_dates
    else:
        avail_set = set(available_dates)
        run_dates = [d for d in sorted(dates) if d in avail_set]

    # Cache last closes by date so each selected session always resolves its true preceding available session.
    last_close_cache: dict[str, dict[str, int]] = {}
    results: list[SessionResult] = []
    comp_eq_micros = _price_to_micros(
        sessions_map[run_dates[0]][0] if (run_dates and run_dates[0] in sessions_map) else default_opening_equity_usd
    )
    for d in run_dates:
        earlier = [x for x in available_dates if x < d]
        if earlier:
            prev_date = earlier[-1]
            if prev_date not in last_close_cache:
                last_close_cache[prev_date] = _last_close_by_symbol(_load_feed_day(trig_dir / f"{prev_date}.json"))
            prior_close_by_symbol = last_close_cache[prev_date]
        else:
            prior_close_by_symbol = {}
        trig_bars = _load_feed_day(trig_dir / f"{d}.json")
        last_close_cache[d] = _last_close_by_symbol(trig_bars)
        exec_bars = _load_feed_day(sip_dir / f"{d}.json")
        eod_m = _infer_eod_exit_minute(exec_bars)
        op_eq = (
            comp_eq_micros
            if compound
            else _price_to_micros(sessions_map[d][0] if d in sessions_map else default_opening_equity_usd)
        )
        res = simulate_session(
            date=d,
            opening_equity_micros=op_eq,
            eod_exit_minute=eod_m,
            prior_close_by_symbol=prior_close_by_symbol,
            trigger_bars=trig_bars,
            execution_bars=exec_bars,
            policy=policy,
            extra_delay_minutes=extra_delay_minutes,
        )
        results.append(res)
        if compound:
            comp_eq_micros += res.net_pnl_micros

    daily_net = [r.net_pnl_micros / MICROS for r in results]
    total_net = sum(daily_net)
    n_days = len(daily_net)
    per_day = total_net / n_days if n_days else 0.0
    sorted_daily = sorted(daily_net)
    median_day = (
        sorted_daily[n_days // 2]
        if n_days % 2 == 1
        else (sorted_daily[n_days // 2 - 1] + sorted_daily[n_days // 2]) / 2.0
        if n_days
        else 0.0
    )
    paper_per_day = PAPER_68D_NET_USD / PAPER_68D_SESSIONS
    monthly: dict[str, dict[str, Any]] = {}
    for r in results:
        ym = r.date[:7]
        m_entry = monthly.setdefault(ym, {"days": 0, "positive_days": 0, "net_usd": 0.0})
        val = r.net_pnl_micros / MICROS
        m_entry["days"] += 1
        m_entry["net_usd"] = round(m_entry["net_usd"] + val, 2)
        if val > 0:
            m_entry["positive_days"] += 1

    sA = [r.sleeve_gross_micros["OPENING_GAP_OVERSHOOT"] / MICROS for r in results]
    sB = [r.sleeve_gross_micros["FAILED_BREAKOUT_SWEEP"] / MICROS for r in results]
    sC = [r.sleeve_gross_micros["EOD_OVEREXTENSION"] / MICROS for r in results]
    total_fees = sum(r.fees.total_micros for r in results) / MICROS

    payload = {
        "policy_hash": policy.policy_hash(),
        "trigger_feed": trigger_feed,
        "slippage_bps_per_side": policy.slippage_bps_per_side,
        "extra_delay_minutes": extra_delay_minutes,
        "compound": compound,
        "days": n_days,
        "date_range": [run_dates[0], run_dates[-1]] if run_dates else [],
        "total_net_usd": round(total_net, 2),
        "net_per_day_usd": round(per_day, 2),
        "median_day_usd": round(median_day, 2),
        "sharpe_annualized": round(_sharpe(daily_net), 3),
        "max_drawdown_usd": round(_max_drawdown(daily_net), 2),
        "positive_days": sum(1 for x in daily_net if x > 0),
        "total_fees_usd": round(total_fees, 2),
        "trades": {
            "total": sum(len(r.trades) for r in results),
            "OPENING_GAP_OVERSHOOT": sum(r.sleeve_trades["OPENING_GAP_OVERSHOOT"] for r in results),
            "FAILED_BREAKOUT_SWEEP": sum(r.sleeve_trades["FAILED_BREAKOUT_SWEEP"] for r in results),
            "EOD_OVEREXTENSION": sum(r.sleeve_trades["EOD_OVEREXTENSION"] for r in results),
        },
        "sleeve_gross_per_day_usd": {
            "OPENING_GAP_OVERSHOOT": round(sum(sA) / n_days, 2) if n_days else 0.0,
            "FAILED_BREAKOUT_SWEEP": round(sum(sB) / n_days, 2) if n_days else 0.0,
            "EOD_OVEREXTENSION": round(sum(sC) / n_days, 2) if n_days else 0.0,
        },
        "sleeve_correlations": {
            "A_B": round(_corr(sA, sB), 4),
            "A_C": round(_corr(sA, sC), 4),
            "B_C": round(_corr(sB, sC), 4),
        },
        "bootstrap": bootstrap_daily_summary(daily_net, draws=bootstrap_draws, seed=42),
        "monthly": monthly,
        "delta_vs_paper_68d_per_day_usd": round(per_day - paper_per_day, 2),
        "gap_vs_1000_target_per_day_usd": round(per_day - TARGET_PER_DAY_USD, 2),
        "daily_net_usd": [{"date": r.date, "net_usd": round(r.net_pnl_micros / MICROS, 2)} for r in results],
    }
    payload["summary_sha256"] = _canonical_hash(payload)
    return payload


def run_self_test() -> dict[str, Any]:
    checks: dict[str, bool] = {}

    # 1. Exact Q4 2026 vs Sep 2026 fee check
    f_q4 = calculate_exact_equity_fees_micros("2026-12-01", 100_000 * MICROS, [500], 1_000)
    f_sep = calculate_exact_equity_fees_micros("2026-09-25", 100_000 * MICROS, [500], 1_000)
    checks["exact_q4_vs_sep_fees"] = (
        f_q4.sec_micros == 2_060_000
        and f_q4.taf_micros == 0
        and f_q4.cat_micros == 10_000
        and f_sep.taf_micros == 100_000
    )

    # 2. Solo-sweep adverse-selection rejection (breadth=1 rejected, breadth>=2 admitted)
    def make_bar(m: int, o: int, h: int, lo: int, c: int, v: int = 10_000) -> MinuteBar:
        return MinuteBar(m, o, h, lo, c, v)

    base_bars: dict[str, dict[int, MinuteBar]] = {}
    for sym in ("NVDA", "AMD"):
        b: dict[int, MinuteBar] = {k: make_bar(k, 100_000_000, 100_100_000, 99_900_000, 100_000_000) for k in range(60)}
        # bar 60 sweeps below 99.90 to 99.60 and closes back at 99.95 (range 45bp, lower wick 78%)
        b[60] = make_bar(60, 99_950_000, 100_050_000, 99_600_000, 99_950_000)
        b[61] = make_bar(61, 100_000_000, 100_500_000, 99_950_000, 100_400_000)
        base_bars[sym] = b

    solo = select_failed_breakout_sweep_candidates(60, {"NVDA": base_bars["NVDA"]}, 385, V52_STRICT_REVERSAL_POLICY)
    dual = select_failed_breakout_sweep_candidates(60, base_bars, 385, V52_STRICT_REVERSAL_POLICY)
    checks["solo_sweep_rejected_breadth2_admitted"] = len(solo) == 0 and len(dual) == 2

    # 3. Zero-lookahead future perturbation invariance on bar 60
    perturbed = {sym: dict(bars) for sym, bars in base_bars.items()}
    perturbed["NVDA"][61] = make_bar(61, 50_000_000, 50_100_000, 49_000_000, 49_500_000)
    perturbed["AMD"][120] = make_bar(120, 200_000_000, 201_000_000, 199_000_000, 200_500_000)
    dual_p = select_failed_breakout_sweep_candidates(60, perturbed, 385, V52_STRICT_REVERSAL_POLICY)
    checks["zero_lookahead_future_perturbation"] = dual == dual_p

    # 4. Half-day safety (Sleeve C skipped when eod_exit_minute < 380)
    half_bars: dict[str, dict[int, MinuteBar]] = {}
    for idx, sym in enumerate(V52_CANDIDATE_SYMBOLS[:12]):
        half_bars[sym] = {
            0: make_bar(0, 100_000_000, 100_100_000, 99_900_000, 100_000_000),
            120: make_bar(120, 100_000_000, 100_100_000, 99_900_000, (100 + idx) * MICROS),
        }
    eod_half = select_eod_overextension_candidates(half_bars, 205, V52_STRICT_REVERSAL_POLICY)
    eod_full = select_eod_overextension_candidates(half_bars, 385, V52_STRICT_REVERSAL_POLICY)
    checks["half_day_skips_eod_sleeve"] = len(eod_half) == 0 and len(eod_full) == 4

    # 5. Deterministic session replay + strictly causal prior-5m volume sizing (no entry-bar vol lookahead)
    exec_bars: dict[str, dict[int, MinuteBar]] = {}
    for sym in ("NVDA", "AMD"):
        b = dict(base_bars[sym])
        # Entry bar 61 has low volume (1_000), while prior 5m avg (bars 56..60) is 10_000 -> 15% cap = 1_500,
        # notional cap = $37,500 / $100.02 = 374 shares. Perturbing bar 61's volume must NOT change open fill!
        b[61] = make_bar(61, 100_000_000, 100_200_000, 99_900_000, 100_100_000, v=1_000)
        for k in range(62, 92):
            b[k] = make_bar(k, 100_100_000, 100_600_000, 100_000_000, 100_500_000, v=10_000)
        exec_bars[sym] = b
    exec_bars_vol_pert = {sym: dict(bars) for sym, bars in exec_bars.items()}
    exec_bars_vol_pert["NVDA"][61] = make_bar(61, 100_000_000, 100_200_000, 99_900_000, 100_100_000, v=100)
    r1 = simulate_session("2026-12-01", 100_000 * MICROS, 385, {}, base_bars, exec_bars, V52_STRICT_REVERSAL_POLICY)
    r2 = simulate_session(
        "2026-12-01", 100_000 * MICROS, 385, {}, base_bars, exec_bars_vol_pert, V52_STRICT_REVERSAL_POLICY
    )
    checks["deterministic_receipt_and_causal_vol_cap"] = (
        r1.receipt_hash == r2.receipt_hash and len(r1.trades) == 2 and all(t.shares == 374 for t in r1.trades)
    )

    all_pass = all(checks.values())
    return {"passed": all_pass, "checks": checks}


def main() -> None:
    parser = argparse.ArgumentParser(description="Causal multi-sleeve Jev reversal strategy backtester")
    parser.add_argument("--data-dir", type=Path, default=Path("/tmp/jevdata"))
    parser.add_argument("--policy", choices=sorted(POLICIES), default="v52_strict")
    parser.add_argument("--split", choices=("dev", "val", "all"), default="all")
    parser.add_argument("--dates", nargs="*", default=None)
    parser.add_argument("--trigger-feed", choices=("iex", "sip"), default="iex")
    parser.add_argument("--slippage-bps", type=int, default=None)
    parser.add_argument("--extra-delay", type=int, default=0)
    parser.add_argument("--compound", action="store_true")
    parser.add_argument("--bootstrap-draws", type=int, default=10_000)
    parser.add_argument("--self-test", action="store_true")
    args = parser.parse_args()

    if args.self_test:
        st = run_self_test()
        print(json.dumps(st, indent=2, sort_keys=True))
        if not st["passed"]:
            raise SystemExit(1)
        if not args.data_dir.exists():
            return

    pol = POLICIES[args.policy]
    if args.slippage_bps is not None:
        pol = ReversalPolicy(
            schema_version=pol.schema_version,
            max_concurrent_positions=pol.max_concurrent_positions,
            max_net_directional_weight_bps=pol.max_net_directional_weight_bps,
            max_same_direction_per_cluster=pol.max_same_direction_per_cluster,
            max_prior_5m_volume_participation_bps=pol.max_prior_5m_volume_participation_bps,
            slippage_bps_per_side=args.slippage_bps,
            opening_gap=pol.opening_gap,
            failed_breakout_sweep=pol.failed_breakout_sweep,
            eod_overextension=pol.eod_overextension,
        )

    dates = args.dates
    if dates is None and args.split != "all":
        all_d = sorted(p.stem for p in (args.data_dir / "sip").glob("*.json"))
        dates = (
            [d for d in all_d if d <= "2026-11-19"] if args.split == "dev" else [d for d in all_d if d > "2026-11-19"]
        )

    out = run_reversal_backtest(
        data_dir=args.data_dir,
        policy=pol,
        dates=dates,
        trigger_feed=args.trigger_feed,
        extra_delay_minutes=args.extra_delay,
        compound=args.compound,
        bootstrap_draws=args.bootstrap_draws,
    )
    print(json.dumps(out, indent=2, sort_keys=True))


if __name__ == "__main__":
    main()
