"""Causal afternoon power-hour cross-sectional reversion policy and replay engine.

Pure Python standard-library research module implementing a non-overlapping closing
liquidity-transition sleeve (default: ``close - 60m -> close - 5m``, i.e. 15:00-15:55 ET
on regular 390-minute sessions) using Bayn v4's multi-horizon volatility-normalized
composite computed strictly from completed IEX bars and executed on SIP bars with
exact Q4-2026 regulatory fees and prior-bar volume participation caps.

No live execution, broker, database, or network side effects.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import math
import random
from collections import defaultdict
from collections.abc import Mapping, Sequence
from dataclasses import asdict, dataclass, replace
from datetime import date as calendar_date
from pathlib import Path
from typing import Any

from bayn_research.jev.additive_frontier import MICROS_PER_DOLLAR, calculate_session_fees_micros

V52_SINGLE_NAME_EQUITIES: tuple[str, ...] = (
    "AAPL",
    "AMD",
    "AMZN",
    "AVGO",
    "COHR",
    "GOOGL",
    "INTC",
    "META",
    "MRVL",
    "MSFT",
    "MU",
    "NFLX",
    "NVDA",
    "TSLA",
)
SEMICONDUCTOR_CLUSTER: tuple[str, ...] = ("AMD", "AVGO", "COHR", "INTC", "MRVL", "MU", "NVDA")
MEGACAP_TECH_CLUSTER: tuple[str, ...] = ("AAPL", "AMZN", "GOOGL", "META", "MSFT", "NFLX", "TSLA")

DEFAULT_ACCOUNT_EQUITY_USD = 92_905.77
_BPS_SCALE = 10_000.0
_TRADING_DAYS_PER_YEAR = 252.0
_EXCLUDED_SETUPS = frozenset({"BASE_BREAKDOWN", "ORB30_BREAKDOWN_SHORT"})


@dataclass(frozen=True, slots=True)
class PowerHourPolicy:
    """Immutable, hash-bound configuration for the afternoon power-hour sleeve."""

    schema_version: str = "bayn.jev-afternoon-power-hour-policy.v1"
    universe_symbols: tuple[str, ...] = V52_SINGLE_NAME_EQUITIES
    entry_lead_minutes_before_close: int = 60
    flatten_lead_minutes_before_close: int = 5
    minimum_session_minutes: int = 390
    fixed_entry_minute_from_open: int | None = None
    pairs_per_side: int = 2
    cluster_neutral: bool = False
    weight_prev_close: float = 0.4
    weight_prev2_close: float = 0.3
    weight_session_open: float = 0.3
    trailing_range_sessions: int = 10
    min_trailing_sessions: int = 1
    vol_floor: float = 0.005
    gross_equity_multiplier: float = 1.50
    max_gross_usd: float = 180_000.0
    max_symbol_weight: float = 0.50
    max_symbol_usd: float = 117_000.0
    protective_stop_bps: float | None = 250.0
    prior_volume_participation_cap: float = 0.15
    prior_volume_lookback_minutes: int = 5
    entry_bar_volume_cap: float = 0.25
    slippage_bps_per_side: float = 2.0
    entry_delay_minutes: int = 0

    def __post_init__(self) -> None:
        if not self.schema_version:
            raise ValueError("schema_version must be non-empty")
        if len(self.universe_symbols) < 2 or len(set(self.universe_symbols)) != len(self.universe_symbols):
            raise ValueError("universe_symbols must contain at least 2 unique symbols")
        if self.entry_lead_minutes_before_close <= self.flatten_lead_minutes_before_close:
            raise ValueError("entry_lead_minutes_before_close must exceed flatten_lead_minutes_before_close")
        if self.flatten_lead_minutes_before_close < 1:
            raise ValueError("flatten_lead_minutes_before_close must be >= 1")
        if self.minimum_session_minutes < 30:
            raise ValueError("minimum_session_minutes must be >= 30")
        if self.fixed_entry_minute_from_open is not None and self.fixed_entry_minute_from_open < 1:
            raise ValueError("fixed_entry_minute_from_open must be >= 1 when set")
        if self.pairs_per_side < 1:
            raise ValueError("pairs_per_side must be >= 1")
        if self.cluster_neutral and self.pairs_per_side % 2 != 0:
            raise ValueError("cluster_neutral requires an even pairs_per_side")
        weights = (self.weight_prev_close, self.weight_prev2_close, self.weight_session_open)
        if any(not math.isfinite(w) or w < 0.0 for w in weights) or sum(weights) <= 0.0:
            raise ValueError("composite weights must be finite, non-negative, and sum > 0")
        if self.trailing_range_sessions < 1 or self.min_trailing_sessions < 1:
            raise ValueError("trailing session counts must be >= 1")
        if self.min_trailing_sessions > self.trailing_range_sessions:
            raise ValueError("min_trailing_sessions cannot exceed trailing_range_sessions")
        if not math.isfinite(self.vol_floor) or self.vol_floor <= 0.0:
            raise ValueError("vol_floor must be positive and finite")
        if not math.isfinite(self.gross_equity_multiplier) or self.gross_equity_multiplier <= 0.0:
            raise ValueError("gross_equity_multiplier must be positive and finite")
        if not math.isfinite(self.max_gross_usd) or self.max_gross_usd <= 0.0:
            raise ValueError("max_gross_usd must be positive and finite")
        if not math.isfinite(self.max_symbol_weight) or not (0.0 < self.max_symbol_weight <= 1.0):
            raise ValueError("max_symbol_weight must be in (0, 1]")
        if not math.isfinite(self.max_symbol_usd) or self.max_symbol_usd <= 0.0:
            raise ValueError("max_symbol_usd must be positive and finite")
        if self.protective_stop_bps is not None and (
            not math.isfinite(self.protective_stop_bps) or self.protective_stop_bps <= 0.0
        ):
            raise ValueError("protective_stop_bps must be positive and finite when set")
        if not (0.0 < self.prior_volume_participation_cap <= 1.0):
            raise ValueError("prior_volume_participation_cap must be in (0, 1]")
        if self.prior_volume_lookback_minutes < 1:
            raise ValueError("prior_volume_lookback_minutes must be >= 1")
        if not (0.0 < self.entry_bar_volume_cap <= 1.0):
            raise ValueError("entry_bar_volume_cap must be in (0, 1]")
        if not math.isfinite(self.slippage_bps_per_side) or self.slippage_bps_per_side < 0.0:
            raise ValueError("slippage_bps_per_side must be finite and non-negative")
        if self.entry_delay_minutes < 0:
            raise ValueError("entry_delay_minutes must be >= 0")

    def canonical_dict(self) -> dict[str, Any]:
        payload = asdict(self)
        payload["universe_symbols"] = list(self.universe_symbols)
        return payload

    def policy_hash(self) -> str:
        encoded = json.dumps(self.canonical_dict(), sort_keys=True, separators=(",", ":")).encode("utf-8")
        return hashlib.sha256(encoded).hexdigest()


POWER_HOUR_V52_SCALE_POLICY = PowerHourPolicy(gross_equity_multiplier=1.50)
POWER_HOUR_V6_SCALE_POLICY = PowerHourPolicy(gross_equity_multiplier=1.95, max_gross_usd=180_000.0)
POWER_HOUR_CLUSTER_NEUTRAL_POLICY = PowerHourPolicy(
    gross_equity_multiplier=1.95,
    max_gross_usd=180_000.0,
    cluster_neutral=True,
)
POWER_HOUR_EARLY_CLOSE_ENABLED_POLICY = PowerHourPolicy(
    gross_equity_multiplier=1.95,
    max_gross_usd=180_000.0,
    minimum_session_minutes=210,
)
V4_1330_CONTROL_POLICY = PowerHourPolicy(
    gross_equity_multiplier=1.50,
    fixed_entry_minute_from_open=240,
)


@dataclass(frozen=True, slots=True)
class Bar1m:
    """One-minute regular-session bar keyed by minute index from 09:30 America/New_York."""

    open: float
    high: float
    low: float
    close: float
    volume: float


@dataclass(frozen=True, slots=True)
class SessionTape:
    """Single trading session of aligned IEX (signal) and SIP (execution) 1m bars."""

    date: str
    opening_equity: float
    recorded_pnl: float
    session_minutes: int
    iex_bars: Mapping[str, Mapping[int, Bar1m]]
    sip_bars: Mapping[str, Mapping[int, Bar1m]]


@dataclass(frozen=True, slots=True)
class LegTarget:
    """Strictly causal order target generated from completed bars <= entry_minute - 1."""

    symbol: str
    side: int  # +1 long, -1 short
    score: float
    ref_price: float
    target_notional: float
    planned_shares: int


@dataclass(frozen=True, slots=True)
class SimulatedLeg:
    """Realized simulation outcome for a single power-hour leg."""

    date: str
    symbol: str
    side: int
    score: float
    entry_minute: int
    exit_minute: int
    shares: int
    entry_price: float
    exit_price: float
    gross_pnl: float
    fees: float
    net_pnl: float
    exit_reason: str  # "STOP" | "GAP_STOP" | "TIME"
    notional: float


@dataclass(frozen=True, slots=True)
class SessionResult:
    """Daily simulation result for one session."""

    date: str
    session_minutes: int
    entry_minute: int | None
    exit_minute: int | None
    net_pnl: float
    gross_pnl: float
    fees: float
    gross_notional: float
    net_notional: float
    legs: tuple[SimulatedLeg, ...]
    skipped_reason: str | None = None


@dataclass(frozen=True, slots=True)
class ReplaySummary:
    """Aggregate metrics across a chronological sequence of sessions."""

    policy_hash: str
    sessions: int
    active_sessions: int
    total_legs: int
    total_net_pnl: float
    total_gross_pnl: float
    total_fees: float
    mean_daily_pnl: float
    mean_active_pnl: float
    ex_best_day_mean_pnl: float
    worst_day_pnl: float
    worst_day_date: str | None
    best_day_pnl: float
    best_day_date: str | None
    daily_std_pnl: float
    annualized_sharpe: float
    max_drawdown: float
    win_rate_all: float
    win_rate_active: float
    long_net_pnl: float
    short_net_pnl: float
    avg_gross_notional: float
    daily_results: tuple[SessionResult, ...]
    monthly_pnl: dict[str, dict[str, float]]
    symbol_pnl: dict[str, dict[str, float]]


@dataclass(frozen=True, slots=True)
class HistoricalSymbolState:
    """Causal prior-session summary for one symbol (strictly from dates < current_date)."""

    last_close: float | None
    prev2_close: float | None
    trailing_range: float | None
    trailing_count: int


def calculate_q4_2026_equity_fees(
    shares: int,
    sell_notional: float,
    *,
    session_date: str = "2026-11-10",
) -> float:
    """Return effective-dated US equity regulatory fees matching ``fees.ts`` via ``additive_frontier``.

    Delegates to ``calculate_session_fees_micros`` (SEC 0.206 bps on sells, TAF $0 in Q4 2026
    and $0.000195/sell-share capped at $9.79/order otherwise, CAT $0.000003/share both sides,
    each rounded up to the nearest cent per session).
    """
    if shares <= 0 or sell_notional < 0.0:
        return 0.0
    fees = calculate_session_fees_micros(
        session_date=session_date,
        sell_notional_micros=round(sell_notional * MICROS_PER_DOLLAR),
        total_shares_both_sides=2 * shares,
        sell_order_shares=(shares,),
    )
    return fees["total_micros"] / MICROS_PER_DOLLAR


def scheduled_nyse_session_minutes(date_str: str) -> int:
    """Return scheduled NYSE regular session duration independently of bar coverage.

    Early-close sessions (13:00 ET, 210 minutes) cover the Friday after Thanksgiving
    (4th Thursday of November), July 3 when July 4 falls Tue-Fri, and December 24
    on weekdays. All other trading dates return 390 minutes.
    """
    d = calendar_date.fromisoformat(date_str)
    wd = d.weekday()  # Mon=0 .. Fri=4
    # Day after 4th Thursday of November (4th Thursday is in days 22..28, Friday in 23..29).
    if d.month == 11 and wd == 4 and 23 <= d.day <= 29:
        return 210
    if d.month == 7 and d.day == 3 and wd in (0, 1, 2, 3):
        return 210
    if d.month == 12 and d.day == 24 and wd in (0, 1, 2, 3, 4):
        return 210
    return 390


def resolve_session_window(session_minutes: int, policy: PowerHourPolicy) -> tuple[int, int] | None:
    """Resolve ``(entry_minute, exit_minute)`` indices respecting early closes and flatten lead.

    Minute index ``m`` denotes the 1m bar starting at ``09:30 + m`` ET. On a 390-minute regular
    session with ``entry_lead=60`` and ``flatten_lead=5``, this returns ``(330, 384)`` so entry
    executes at ``15:00`` open and flattens at the close of bar ``384`` (``15:55:00`` ET).
    On a 210-minute early close with ``minimum_session_minutes=210``, it returns ``(150, 204)``
    (``12:00`` entry, ``12:55:00`` flatten).
    """
    if session_minutes < policy.minimum_session_minutes:
        return None
    entry_minute = (
        policy.fixed_entry_minute_from_open
        if policy.fixed_entry_minute_from_open is not None
        else session_minutes - policy.entry_lead_minutes_before_close
    )
    exit_minute = session_minutes - policy.flatten_lead_minutes_before_close - 1
    if entry_minute < 1 or exit_minute <= entry_minute:
        return None
    if entry_minute + policy.entry_delay_minutes > exit_minute:
        return None
    return entry_minute, exit_minute


def _first_iex_open(bars: Mapping[int, Bar1m], max_minute: int) -> float | None:
    for m in range(max_minute + 1):
        bar = bars.get(m)
        if bar is not None and math.isfinite(bar.open) and bar.open > 0.0:
            return bar.open
    return None


def _last_iex_close(bars: Mapping[int, Bar1m], max_minute: int) -> float | None:
    for m in range(max_minute, -1, -1):
        bar = bars.get(m)
        if bar is not None and math.isfinite(bar.close) and bar.close > 0.0:
            return bar.close
    return None


def _session_iex_range(bars: Mapping[int, Bar1m], session_minutes: int) -> float | None:
    first_open = _first_iex_open(bars, session_minutes - 1)
    if first_open is None or first_open <= 0.0:
        return None
    high = -math.inf
    low = math.inf
    for m in range(session_minutes):
        bar = bars.get(m)
        if bar is None:
            continue
        if math.isfinite(bar.high) and bar.high > high:
            high = bar.high
        if math.isfinite(bar.low) and bar.low < low:
            low = bar.low
    if not (math.isfinite(high) and math.isfinite(low) and high >= low):
        return None
    return (high - low) / first_open


def _build_symbol_history(
    closes: Sequence[float],
    ranges: Sequence[float],
    policy: PowerHourPolicy,
) -> HistoricalSymbolState:
    last_close = closes[-1] if len(closes) >= 1 else None
    prev2_close = closes[-2] if len(closes) >= 2 else None
    window = ranges[-policy.trailing_range_sessions :]
    trailing_range = sum(window) / len(window) if len(window) >= policy.min_trailing_sessions else None
    return HistoricalSymbolState(
        last_close=last_close,
        prev2_close=prev2_close,
        trailing_range=trailing_range,
        trailing_count=len(window),
    )


def _prior_average_volume(
    session: SessionTape,
    symbol: str,
    decision_minute: int,
    lookback_minutes: int,
) -> float:
    bars = session.sip_bars.get(symbol)
    if not bars:
        bars = session.iex_bars.get(symbol, {})
    start_m = max(0, decision_minute - lookback_minutes + 1)
    count = decision_minute - start_m + 1
    if count <= 0:
        return 0.0
    total = 0.0
    for m in range(start_m, decision_minute + 1):
        bar = bars.get(m)
        if bar is not None and math.isfinite(bar.volume) and bar.volume > 0.0:
            total += bar.volume
    return total / count


def select_power_hour_targets(
    session: SessionTape,
    history: Mapping[str, HistoricalSymbolState],
    entry_minute: int,
    policy: PowerHourPolicy,
) -> list[LegTarget]:
    """Select dollar-neutral reversal legs strictly from bars <= entry_minute - 1."""
    decision_minute = entry_minute - 1
    if decision_minute < 0:
        return []

    scored: dict[str, tuple[float, float]] = {}
    for symbol in policy.universe_symbols:
        state = history.get(symbol)
        if state is None or state.last_close is None or state.prev2_close is None or state.trailing_range is None:
            continue
        if state.last_close <= 0.0 or state.prev2_close <= 0.0:
            continue
        iex_bars = session.iex_bars.get(symbol)
        if not iex_bars:
            continue
        first_open = _first_iex_open(iex_bars, decision_minute)
        ref_close = _last_iex_close(iex_bars, decision_minute)
        if first_open is None or ref_close is None or first_open <= 0.0 or ref_close <= 0.0:
            continue
        r1 = (ref_close - state.last_close) / state.last_close
        r2 = (ref_close - state.prev2_close) / state.prev2_close
        ro = (ref_close - first_open) / first_open
        vol_denom = max(state.trailing_range, policy.vol_floor)
        score = (
            policy.weight_prev_close * r1 + policy.weight_prev2_close * r2 + policy.weight_session_open * ro
        ) / vol_denom
        if math.isfinite(score):
            scored[symbol] = (score, ref_close)

    longs: list[tuple[str, float, float]] = []
    shorts: list[tuple[str, float, float]] = []
    if policy.cluster_neutral:
        per_cluster = policy.pairs_per_side // 2
        for cluster in (SEMICONDUCTOR_CLUSTER, MEGACAP_TECH_CLUSTER):
            ranked = sorted(
                ((scored[sym][0], sym, scored[sym][1]) for sym in cluster if sym in scored),
                key=lambda item: (item[0], item[1]),
            )
            if len(ranked) < 2 * per_cluster:
                continue
            for score, sym, px in ranked[:per_cluster]:
                longs.append((sym, score, px))
            for score, sym, px in ranked[-per_cluster:]:
                shorts.append((sym, score, px))
    else:
        ranked = sorted(
            ((scored[sym][0], sym, scored[sym][1]) for sym in policy.universe_symbols if sym in scored),
            key=lambda item: (item[0], item[1]),
        )
        if len(ranked) < 2 * policy.pairs_per_side:
            return []
        for score, sym, px in ranked[: policy.pairs_per_side]:
            longs.append((sym, score, px))
        for score, sym, px in ranked[-policy.pairs_per_side :]:
            shorts.append((sym, score, px))

    if not longs or not shorts:
        return []

    equity = session.opening_equity
    target_gross = min(equity * policy.gross_equity_multiplier, policy.max_gross_usd)
    side_usd = target_gross / 2.0
    max_leg_usd = min(equity * policy.max_symbol_weight, policy.max_symbol_usd)

    targets: list[LegTarget] = []
    for side, chosen in ((1, longs), (-1, shorts)):
        leg_usd = min(side_usd / len(chosen), max_leg_usd)
        for symbol, score, ref_px in chosen:
            prior_vol = _prior_average_volume(session, symbol, decision_minute, policy.prior_volume_lookback_minutes)
            vol_cap_shares = int(prior_vol * policy.prior_volume_participation_cap)
            notional_shares = int(leg_usd // ref_px)
            planned_shares = min(notional_shares, vol_cap_shares)
            targets.append(
                LegTarget(
                    symbol=symbol,
                    side=side,
                    score=score,
                    ref_price=ref_px,
                    target_notional=leg_usd,
                    planned_shares=planned_shares,
                )
            )
    return targets


def simulate_session(
    session: SessionTape,
    history: Mapping[str, HistoricalSymbolState],
    policy: PowerHourPolicy,
) -> SessionResult:
    """Execute one session causally from IEX signal targets onto SIP 1m bars."""
    window = resolve_session_window(session.session_minutes, policy)
    if window is None:
        return SessionResult(
            date=session.date,
            session_minutes=session.session_minutes,
            entry_minute=None,
            exit_minute=None,
            net_pnl=0.0,
            gross_pnl=0.0,
            fees=0.0,
            gross_notional=0.0,
            net_notional=0.0,
            legs=(),
            skipped_reason="EARLY_CLOSE_OR_INVALID_WINDOW",
        )

    entry_minute, exit_minute = window
    exec_entry_minute = entry_minute + policy.entry_delay_minutes
    targets = select_power_hour_targets(session, history, entry_minute, policy)
    if not targets:
        return SessionResult(
            date=session.date,
            session_minutes=session.session_minutes,
            entry_minute=entry_minute,
            exit_minute=exit_minute,
            net_pnl=0.0,
            gross_pnl=0.0,
            fees=0.0,
            gross_notional=0.0,
            net_notional=0.0,
            legs=(),
            skipped_reason="INSUFFICIENT_HISTORY_OR_SIGNALS",
        )

    slip = policy.slippage_bps_per_side / _BPS_SCALE
    target_gross = min(session.opening_equity * policy.gross_equity_multiplier, policy.max_gross_usd)
    max_leg_usd = min(session.opening_equity * policy.max_symbol_weight, policy.max_symbol_usd)
    gross_used = 0.0
    raw_legs: list[tuple[LegTarget, int, int, float, float, float, str]] = []
    sell_notional_micros = 0
    total_shares_both_sides = 0
    sell_order_shares: list[int] = []

    for target in targets:
        if target.planned_shares <= 0:
            continue
        bars = session.sip_bars.get(target.symbol)
        if not bars:
            continue
        entry_bar = bars.get(exec_entry_minute)
        if entry_bar is None or not math.isfinite(entry_bar.open) or entry_bar.open <= 0.0 or entry_bar.volume <= 0.0:
            continue
        side = target.side
        entry_price = entry_bar.open * (1.0 + side * slip)
        if not math.isfinite(entry_price) or entry_price <= 0.0:
            continue
        remaining_gross = max(0.0, target_gross - gross_used)
        leg_cap_usd = min(target.target_notional, max_leg_usd, remaining_gross)
        exec_cap_shares = int(leg_cap_usd // entry_price)
        shares = min(target.planned_shares, int(entry_bar.volume * policy.entry_bar_volume_cap), exec_cap_shares)
        if shares <= 0:
            continue

        exit_price: float | None = None
        actual_exit_minute = exit_minute
        exit_reason = "TIME"

        if policy.protective_stop_bps is not None:
            stop_price = entry_price * (1.0 - side * policy.protective_stop_bps / _BPS_SCALE)
            for m in range(exec_entry_minute, exit_minute + 1):
                bar = bars.get(m)
                if bar is None or not math.isfinite(bar.open):
                    continue
                if (side == 1 and bar.open <= stop_price) or (side == -1 and bar.open >= stop_price):
                    exit_price = bar.open * (1.0 - side * slip)
                    actual_exit_minute = m
                    exit_reason = "GAP_STOP"
                    break
                if (side == 1 and bar.low <= stop_price) or (side == -1 and bar.high >= stop_price):
                    exit_price = stop_price * (1.0 - side * slip)
                    actual_exit_minute = m
                    exit_reason = "STOP"
                    break

        if exit_price is None:
            # Causal flatten: try scheduled exit_minute, else strictly forward up to session close (never backdate).
            for xm in range(exit_minute, session.session_minutes):
                bar = bars.get(xm)
                if bar is not None and math.isfinite(bar.close) and bar.close > 0.0:
                    exit_price = bar.close * (1.0 - side * slip)
                    actual_exit_minute = xm
                    exit_reason = "TIME" if xm == exit_minute else "TIME_DELAYED"
                    break
            if exit_price is None:
                raise ValueError(
                    f"Missing flatten bar for {target.symbol} on {session.date} at/after minute {exit_minute}"
                )

        gross_pnl = side * (exit_price - entry_price) * shares
        sell_notional = (entry_price if side == -1 else exit_price) * shares
        notional = shares * entry_price
        gross_used += notional
        sell_notional_micros += round(sell_notional * MICROS_PER_DOLLAR)
        total_shares_both_sides += 2 * shares
        sell_order_shares.append(shares)
        raw_legs.append((target, actual_exit_minute, shares, entry_price, exit_price, gross_pnl, exit_reason))

    if raw_legs:
        session_fees_usd = (
            calculate_session_fees_micros(
                session_date=session.date,
                sell_notional_micros=sell_notional_micros,
                total_shares_both_sides=total_shares_both_sides,
                sell_order_shares=sell_order_shares,
            )["total_micros"]
            / MICROS_PER_DOLLAR
        )
    else:
        session_fees_usd = 0.0

    legs: list[SimulatedLeg] = []
    allocated_fees = 0.0
    total_gross_notional = sum(shares * entry_price for _, _, shares, entry_price, _, _, _ in raw_legs)
    for idx, (target, actual_exit_minute, shares, entry_price, exit_price, gross_pnl, exit_reason) in enumerate(
        raw_legs
    ):
        notional = shares * entry_price
        if idx == len(raw_legs) - 1:
            leg_fees = session_fees_usd - allocated_fees
        else:
            leg_fees = (session_fees_usd * notional / total_gross_notional) if total_gross_notional > 0.0 else 0.0
            allocated_fees += leg_fees
        legs.append(
            SimulatedLeg(
                date=session.date,
                symbol=target.symbol,
                side=target.side,
                score=target.score,
                entry_minute=exec_entry_minute,
                exit_minute=actual_exit_minute,
                shares=shares,
                entry_price=entry_price,
                exit_price=exit_price,
                gross_pnl=gross_pnl,
                fees=leg_fees,
                net_pnl=gross_pnl - leg_fees,
                exit_reason=exit_reason,
                notional=notional,
            )
        )

    total_gross = sum(leg.gross_pnl for leg in legs)
    total_net = total_gross - session_fees_usd
    gross_notional = sum(leg.notional for leg in legs)
    net_notional = sum(leg.side * leg.notional for leg in legs)
    return SessionResult(
        date=session.date,
        session_minutes=session.session_minutes,
        entry_minute=exec_entry_minute,
        exit_minute=exit_minute,
        net_pnl=total_net,
        gross_pnl=total_gross,
        fees=session_fees_usd,
        gross_notional=gross_notional,
        net_notional=net_notional,
        legs=tuple(legs),
        skipped_reason=None if legs else "NO_FILLABLE_LEGS",
    )


def summarize_results(results: Sequence[SessionResult], policy_hash: str) -> ReplaySummary:
    """Compute chronological portfolio statistics over a sequence of session results."""
    n = len(results)
    if n == 0:
        return ReplaySummary(
            policy_hash=policy_hash,
            sessions=0,
            active_sessions=0,
            total_legs=0,
            total_net_pnl=0.0,
            total_gross_pnl=0.0,
            total_fees=0.0,
            mean_daily_pnl=0.0,
            mean_active_pnl=0.0,
            ex_best_day_mean_pnl=0.0,
            worst_day_pnl=0.0,
            worst_day_date=None,
            best_day_pnl=0.0,
            best_day_date=None,
            daily_std_pnl=0.0,
            annualized_sharpe=0.0,
            max_drawdown=0.0,
            win_rate_all=0.0,
            win_rate_active=0.0,
            long_net_pnl=0.0,
            short_net_pnl=0.0,
            avg_gross_notional=0.0,
            daily_results=(),
            monthly_pnl={},
            symbol_pnl={},
        )

    pnls = [r.net_pnl for r in results]
    active = [r for r in results if r.legs]
    total_net = sum(pnls)
    total_gross = sum(r.gross_pnl for r in results)
    total_fees = sum(r.fees for r in results)
    mean_daily = total_net / n
    mean_active = sum(r.net_pnl for r in active) / len(active) if active else 0.0
    best_res = max(results, key=lambda r: r.net_pnl)
    worst_res = min(results, key=lambda r: r.net_pnl)
    ex_best_mean = (total_net - best_res.net_pnl) / (n - 1) if n > 1 else 0.0

    if n > 1:
        variance = sum((x - mean_daily) ** 2 for x in pnls) / (n - 1)
        std_daily = math.sqrt(variance)
    else:
        std_daily = 0.0
    sharpe = (mean_daily / std_daily * math.sqrt(_TRADING_DAYS_PER_YEAR)) if std_daily > 0.0 else 0.0

    equity = 0.0
    peak = 0.0
    max_dd = 0.0
    for pnl in pnls:
        equity += pnl
        if equity > peak:
            peak = equity
        dd = peak - equity
        if dd > max_dd:
            max_dd = dd

    long_pnl = 0.0
    short_pnl = 0.0
    total_legs = 0
    monthly_acc: dict[str, dict[str, float]] = defaultdict(lambda: {"sessions": 0.0, "net_pnl": 0.0, "wins": 0.0})
    symbol_acc: dict[str, dict[str, float]] = defaultdict(lambda: {"legs": 0.0, "net_pnl": 0.0})

    for r in results:
        ym = r.date[:7]
        monthly_acc[ym]["sessions"] += 1.0
        monthly_acc[ym]["net_pnl"] += r.net_pnl
        if r.net_pnl > 0.0:
            monthly_acc[ym]["wins"] += 1.0
        for leg in r.legs:
            total_legs += 1
            if leg.side == 1:
                long_pnl += leg.net_pnl
            else:
                short_pnl += leg.net_pnl
            symbol_acc[leg.symbol]["legs"] += 1.0
            symbol_acc[leg.symbol]["net_pnl"] += leg.net_pnl

    monthly_out = {
        ym: {
            "sessions": int(v["sessions"]),
            "net_pnl": round(v["net_pnl"], 2),
            "mean_daily_pnl": round(v["net_pnl"] / v["sessions"], 2),
            "win_rate": round(v["wins"] / v["sessions"], 4),
        }
        for ym, v in sorted(monthly_acc.items())
    }
    symbol_out = {
        sym: {"legs": int(v["legs"]), "net_pnl": round(v["net_pnl"], 2)}
        for sym, v in sorted(symbol_acc.items(), key=lambda kv: (-kv[1]["net_pnl"], kv[0]))
    }

    return ReplaySummary(
        policy_hash=policy_hash,
        sessions=n,
        active_sessions=len(active),
        total_legs=total_legs,
        total_net_pnl=total_net,
        total_gross_pnl=total_gross,
        total_fees=total_fees,
        mean_daily_pnl=mean_daily,
        mean_active_pnl=mean_active,
        ex_best_day_mean_pnl=ex_best_mean,
        worst_day_pnl=worst_res.net_pnl,
        worst_day_date=worst_res.date,
        best_day_pnl=best_res.net_pnl,
        best_day_date=best_res.date,
        daily_std_pnl=std_daily,
        annualized_sharpe=sharpe,
        max_drawdown=max_dd,
        win_rate_all=sum(1 for x in pnls if x > 0.0) / n,
        win_rate_active=(sum(1 for r in active if r.net_pnl > 0.0) / len(active)) if active else 0.0,
        long_net_pnl=long_pnl,
        short_net_pnl=short_pnl,
        avg_gross_notional=(sum(r.gross_notional for r in active) / len(active)) if active else 0.0,
        daily_results=tuple(results),
        monthly_pnl=monthly_out,
        symbol_pnl=symbol_out,
    )


def simulate_bundle(sessions: Sequence[SessionTape], policy: PowerHourPolicy) -> ReplaySummary:
    """Run strictly chronological replay across sessions, updating history only after each session."""
    ordered = sorted(sessions, key=lambda s: s.date)
    closes_by_sym: dict[str, list[float]] = {sym: [] for sym in policy.universe_symbols}
    ranges_by_sym: dict[str, list[float]] = {sym: [] for sym in policy.universe_symbols}

    results: list[SessionResult] = []
    for session in ordered:
        history = {
            sym: _build_symbol_history(closes_by_sym[sym], ranges_by_sym[sym], policy)
            for sym in policy.universe_symbols
        }
        results.append(simulate_session(session, history, policy))

        # Update causal history strictly after simulating the session.
        for sym in policy.universe_symbols:
            bars = session.iex_bars.get(sym)
            if not bars:
                continue
            last_close = _last_iex_close(bars, session.session_minutes - 1)
            day_range = _session_iex_range(bars, session.session_minutes)
            if last_close is not None and day_range is not None:
                closes_by_sym[sym].append(last_close)
                ranges_by_sym[sym].append(day_range)

    return summarize_results(results, policy.policy_hash())


def simulate_v52_morning_signals(
    sessions_by_date: Mapping[str, SessionTape],
    signals_rows: Sequence[Sequence[Any]],
    *,
    max_entry_minute: int = 150,
    slippage_bps: float = 2.0,
) -> dict[str, float]:
    """Stateful causal replay of historical Jev proposals under v52 morning rules.

    Enforces 4 slots, 50% max symbol weight, 45bp risk budget, 150% gross, 100% net,
    15m post-stop same-symbol same-side cooldown, BE20 ratchet, 1.5x target extension,
    45m max hold, v52 structural alpha filters, and short 90% displayed bid-depth gate.
    """
    by_date: dict[str, list[Sequence[Any]]] = defaultdict(list)
    for row in signals_rows:
        by_date[str(row[0])].append(row)

    slip = slippage_bps / _BPS_SCALE
    daily_pnl: dict[str, float] = {}
    for date_str, session in sorted(sessions_by_date.items()):
        daily_pnl[date_str] = 0.0
        if session.session_minutes < 390:
            # v52 240-minute pre-close cutoff blocks all entries on 210m early closes.
            continue
        flatten_m = session.session_minutes - 6
        day_rows = sorted(by_date.get(date_str, []), key=lambda r: (float(r[1]), str(r[2])))
        eq = session.opening_equity
        open_pos: list[tuple[int, str, int, float]] = []
        cooldown: dict[tuple[str, int], int] = {}
        pnl_sum = 0.0
        sell_notional_micros = 0
        total_shares_both_sides = 0
        sell_order_shares: list[int] = []

        for r in day_rows:
            mins = float(r[1])
            if mins >= max_entry_minute:
                continue
            sym = str(r[2])
            side = int(r[3])
            setup = str(r[4])
            ref = float(r[5])
            stop = float(r[6])
            tgt = float(r[7])
            mod_rr = float(r[8])
            bid_sh = float(r[14]) if r[14] is not None else 0.0

            if setup in _EXCLUDED_SETUPS or ref <= 0.0:
                continue
            stop_dist = abs(ref - stop)
            tgt_dist = abs(tgt - ref)
            stop_bps = stop_dist / ref * _BPS_SCALE
            tgt_bps = tgt_dist / ref * _BPS_SCALE
            if tgt_bps < 10.0 or (0.25 <= mod_rr < 0.50) or (stop_bps >= 75.0 and mod_rr < 0.50):
                continue

            entry_m = int(mins) + 1
            if entry_m > flatten_m:
                continue
            open_pos = [p for p in open_pos if p[0] >= entry_m]
            if len(open_pos) >= 4 or any(p[1] == sym for p in open_pos):
                continue
            if cooldown.get((sym, side), -1) > entry_m:
                continue

            bars = session.sip_bars.get(sym)
            if not bars:
                continue
            eb = bars.get(entry_m)
            if eb is None or not math.isfinite(eb.open) or eb.open <= 0.0 or eb.volume <= 0.0:
                continue
            if stop_dist <= 0.0 or tgt_dist <= 0.0:
                continue

            notional = min(eq * 0.50, eq * 0.0045 / (stop_dist / ref))
            cur_gross = sum(p[3] for p in open_pos)
            cur_net = sum(p[2] * p[3] for p in open_pos)
            if cur_gross + notional > eq * 1.50:
                notional = max(0.0, eq * 1.50 - cur_gross)
            if abs(cur_net + side * notional) > eq * 1.00:
                continue

            entry_px = eb.open * (1.0 + side * slip)
            if not math.isfinite(entry_px) or entry_px <= 0.0:
                continue
            prior_vol = _prior_average_volume(session, sym, entry_m - 1, 5)
            exec_cap_shares = int(min(eq * 0.50, max(0.0, eq * 1.50 - cur_gross)) // entry_px)
            shares = min(int(notional // ref), int(prior_vol * 0.15), int(eb.volume * 0.25), exec_cap_shares)
            if shares <= 0 or abs(cur_net + side * shares * entry_px) > eq * 1.00:
                continue
            # Matches alpha-gates.ts::evaluateShortDisplayedBidDepthGate: reject nonpositive/missing depth.
            if side == -1 and (not math.isfinite(bid_sh) or bid_sh <= 0.0 or bid_sh * 10_000 < shares * 9_000):
                continue

            cur_stop = entry_px - side * stop_dist
            eff_tgt = entry_px + side * (tgt_dist * 1.5)
            deadline_m = min(entry_m + 44, flatten_m)
            peak = entry_px
            exit_px: float | None = None
            exit_m = deadline_m
            stopped = False

            for m in range(entry_m, deadline_m + 1):
                bar = bars.get(m)
                if bar is None or not math.isfinite(bar.open):
                    continue
                if (side == 1 and bar.open <= cur_stop) or (side == -1 and bar.open >= cur_stop):
                    exit_px = bar.open * (1.0 - side * slip)
                    exit_m = m
                    stopped = True
                    break
                if (side == 1 and bar.low <= cur_stop) or (side == -1 and bar.high >= cur_stop):
                    exit_px = cur_stop * (1.0 - side * slip)
                    exit_m = m
                    stopped = True
                    break
                if (side == 1 and bar.high >= eff_tgt) or (side == -1 and bar.low <= eff_tgt):
                    exit_px = eff_tgt
                    exit_m = m
                    break
                peak = max(peak, bar.high) if side == 1 else min(peak, bar.low)
                if side * (peak - entry_px) / entry_px * _BPS_SCALE >= 20.0:
                    cur_stop = max(cur_stop, entry_px) if side == 1 else min(cur_stop, entry_px)

            if exit_px is None:
                # Causal flatten: try deadline_m, else strictly forward to session close (never backdate).
                for xm in range(deadline_m, session.session_minutes):
                    bar = bars.get(xm)
                    if bar is not None and math.isfinite(bar.close) and bar.close > 0.0:
                        exit_px = bar.close * (1.0 - side * slip)
                        exit_m = xm
                        break
                if exit_px is None:
                    raise ValueError(f"Missing flatten bar for {sym} on {date_str} at/after minute {deadline_m}")

            sell_notional = (entry_px if side == -1 else exit_px) * shares
            pnl_sum += side * (exit_px - entry_px) * shares
            sell_notional_micros += round(sell_notional * MICROS_PER_DOLLAR)
            total_shares_both_sides += 2 * shares
            sell_order_shares.append(shares)
            open_pos.append((exit_m, sym, side, shares * entry_px))
            if stopped:
                cooldown[(sym, side)] = exit_m + 15

        if sell_order_shares:
            session_fees = (
                calculate_session_fees_micros(
                    session_date=date_str,
                    sell_notional_micros=sell_notional_micros,
                    total_shares_both_sides=total_shares_both_sides,
                    sell_order_shares=sell_order_shares,
                )["total_micros"]
                / MICROS_PER_DOLLAR
            )
            pnl_sum -= session_fees
        daily_pnl[date_str] = pnl_sum
    return daily_pnl


def _percentile(sorted_vals: Sequence[float], q: float) -> float:
    idx = (len(sorted_vals) - 1) * q
    lo = math.floor(idx)
    hi = math.ceil(idx)
    if lo == hi:
        return sorted_vals[lo]
    frac = idx - lo
    return sorted_vals[lo] * (1.0 - frac) + sorted_vals[hi] * frac


def bootstrap_daily_mean(
    daily_pnls: Sequence[float],
    *,
    draws: int = 10_000,
    seed: int = 20261220,
) -> dict[str, float]:
    """Deterministic day-block bootstrap of the daily mean P&L."""
    n = len(daily_pnls)
    if n == 0 or draws <= 0:
        return {"mean": 0.0, "prob_positive": 0.0, "ci95_low": 0.0, "ci95_high": 0.0}
    rng = random.Random(seed)
    means = [sum(rng.choices(daily_pnls, k=n)) / n for _ in range(draws)]
    means.sort()
    return {
        "mean": sum(daily_pnls) / n,
        "prob_positive": sum(1 for x in means if x > 0.0) / draws,
        "ci95_low": _percentile(means, 0.025),
        "ci95_high": _percentile(means, 0.975),
    }


def bootstrap_paired_delta(
    candidate_pnls: Sequence[float],
    control_pnls: Sequence[float],
    *,
    draws: int = 10_000,
    seed: int = 20261220,
) -> dict[str, float]:
    """Deterministic paired day-block bootstrap of ``candidate - control`` daily P&L."""
    if len(candidate_pnls) != len(control_pnls):
        raise ValueError("candidate_pnls and control_pnls must have identical length")
    deltas = [c - b for c, b in zip(candidate_pnls, control_pnls, strict=True)]
    res = bootstrap_daily_mean(deltas, draws=draws, seed=seed)
    res["total_delta"] = sum(deltas)
    return res


def _parse_bar_map(raw: Mapping[str, Mapping[str, Sequence[float]]]) -> tuple[dict[str, dict[int, Bar1m]], int]:
    out: dict[str, dict[int, Bar1m]] = {}
    max_len = 0
    for sym, minute_map in raw.items():
        parsed: dict[int, Bar1m] = {}
        for m_str, vals in minute_map.items():
            m = int(m_str)
            if 0 <= m < 390 and len(vals) >= 5:
                parsed[m] = Bar1m(float(vals[0]), float(vals[1]), float(vals[2]), float(vals[3]), float(vals[4]))
                if m + 1 > max_len:
                    max_len = m + 1
        out[sym] = parsed
    return out, max_len


def load_jevdata_bundle(
    data_dir: Path,
    *,
    default_equity: float = DEFAULT_ACCOUNT_EQUITY_USD,
    session_minutes_by_date: Mapping[str, int] | None = None,
) -> tuple[list[SessionTape], dict[str, tuple[float, float]], list[list[Any]]]:
    """Load private ``/tmp/jevdata`` directory into typed ``SessionTape`` objects."""
    sessions_path = data_dir / "sessions.json"
    sessions_meta: dict[str, tuple[float, float]] = {}
    if sessions_path.exists():
        raw_meta = json.loads(sessions_path.read_text(encoding="utf-8"))
        for d, pair in raw_meta.items():
            sessions_meta[str(d)] = (float(pair[0]), float(pair[1]))

    iex_dir = data_dir / "iex"
    sip_dir = data_dir / "sip"
    dates = sorted({p.stem for p in sip_dir.glob("*.json")} | {p.stem for p in iex_dir.glob("*.json")})
    tapes: list[SessionTape] = []
    for d in dates:
        iex_path = iex_dir / f"{d}.json"
        sip_path = sip_dir / f"{d}.json"
        iex_raw = json.loads(iex_path.read_text(encoding="utf-8")) if iex_path.exists() else {}
        sip_raw = json.loads(sip_path.read_text(encoding="utf-8")) if sip_path.exists() else {}
        iex_bars, _ = _parse_bar_map(iex_raw)
        sip_bars, _ = _parse_bar_map(sip_raw)
        eq, rec_pnl = sessions_meta.get(d, (default_equity, 0.0))
        sess_mins = (
            session_minutes_by_date[d]
            if session_minutes_by_date is not None and d in session_minutes_by_date
            else scheduled_nyse_session_minutes(d)
        )
        tapes.append(
            SessionTape(
                date=d,
                opening_equity=eq,
                recorded_pnl=rec_pnl,
                session_minutes=sess_mins,
                iex_bars=iex_bars,
                sip_bars=sip_bars,
            )
        )

    signals_path = data_dir / "signals.json"
    signals_rows: list[list[Any]] = []
    if signals_path.exists():
        signals_rows = json.loads(signals_path.read_text(encoding="utf-8"))
    return tapes, sessions_meta, signals_rows


def _compact_summary(summary: ReplaySummary, *, include_breakdowns: bool = False) -> dict[str, Any]:
    t_stat = (
        summary.mean_daily_pnl / (summary.daily_std_pnl / math.sqrt(summary.sessions))
        if summary.sessions > 1 and summary.daily_std_pnl > 0.0
        else 0.0
    )
    out: dict[str, Any] = {
        "policy_hash": summary.policy_hash,
        "sessions": summary.sessions,
        "active_sessions": summary.active_sessions,
        "total_legs": summary.total_legs,
        "total_net_pnl": round(summary.total_net_pnl, 2),
        "total_fees": round(summary.total_fees, 2),
        "mean_daily_pnl": round(summary.mean_daily_pnl, 2),
        "ex_best_day_mean_pnl": round(summary.ex_best_day_mean_pnl, 2),
        "worst_day_pnl": round(summary.worst_day_pnl, 2),
        "worst_day_date": summary.worst_day_date,
        "best_day_pnl": round(summary.best_day_pnl, 2),
        "best_day_date": summary.best_day_date,
        "t_stat": round(t_stat, 2),
        "annualized_sharpe": round(summary.annualized_sharpe, 2),
        "max_drawdown": round(summary.max_drawdown, 2),
        "win_rate_all": round(summary.win_rate_all, 4),
        "long_net_pnl": round(summary.long_net_pnl, 2),
        "short_net_pnl": round(summary.short_net_pnl, 2),
        "avg_gross_notional": round(summary.avg_gross_notional, 2),
    }
    if include_breakdowns:
        out["monthly_pnl"] = summary.monthly_pnl
        out["symbol_pnl"] = summary.symbol_pnl
    return out


def build_evaluation_report(
    tapes: Sequence[SessionTape],
    sessions_meta: Mapping[str, tuple[float, float]],
    signals_rows: Sequence[Sequence[Any]],
    *,
    dev_end: str | None = "2026-11-13",
) -> dict[str, Any]:
    """Build deterministic DEV/OOS/ALL evaluation, stress matrix, and attribution report."""
    variants: list[tuple[str, PowerHourPolicy]] = [
        ("ctrl_v4_1330_150x", V4_1330_CONTROL_POLICY),
        ("ph_v52_150x_2bp", POWER_HOUR_V52_SCALE_POLICY),
        ("ph_v6_195x_2bp", POWER_HOUR_V6_SCALE_POLICY),
        ("ph_v6_195x_3bp", replace(POWER_HOUR_V6_SCALE_POLICY, slippage_bps_per_side=3.0)),
        ("ph_v6_195x_5bp", replace(POWER_HOUR_V6_SCALE_POLICY, slippage_bps_per_side=5.0)),
        ("ph_v6_195x_delay1m", replace(POWER_HOUR_V6_SCALE_POLICY, entry_delay_minutes=1)),
        ("ph_v6_195x_delay2m", replace(POWER_HOUR_V6_SCALE_POLICY, entry_delay_minutes=2)),
        ("ph_v6_195x_delay5m", replace(POWER_HOUR_V6_SCALE_POLICY, entry_delay_minutes=5)),
        ("ph_v6_195x_cap10pct", replace(POWER_HOUR_V6_SCALE_POLICY, prior_volume_participation_cap=0.10)),
        ("ph_v6_cluster_neutral", POWER_HOUR_CLUSTER_NEUTRAL_POLICY),
        ("ph_v6_early_close_enabled", POWER_HOUR_EARLY_CLOSE_ENABLED_POLICY),
    ]

    full_summaries = {name: simulate_bundle(tapes, pol) for name, pol in variants}
    out_variants: dict[str, Any] = {}
    for name, summ in full_summaries.items():
        entry: dict[str, Any] = {
            "all": _compact_summary(summ, include_breakdowns=(name in {"ph_v52_150x_2bp", "ph_v6_195x_2bp"})),
            "bootstrap_all": {
                k: round(v, 4 if k == "prob_positive" else 2)
                for k, v in bootstrap_daily_mean([r.net_pnl for r in summ.daily_results]).items()
            },
        }
        if dev_end is not None:
            dev_res = [r for r in summ.daily_results if r.date <= dev_end]
            oos_res = [r for r in summ.daily_results if r.date > dev_end]
            if dev_res:
                entry["dev"] = _compact_summary(summarize_results(dev_res, summ.policy_hash))
            if oos_res:
                entry["oos"] = _compact_summary(summarize_results(oos_res, summ.policy_hash))
        out_variants[name] = entry

    paired = bootstrap_paired_delta(
        [r.net_pnl for r in full_summaries["ph_v52_150x_2bp"].daily_results],
        [r.net_pnl for r in full_summaries["ctrl_v4_1330_150x"].daily_results],
    )
    recorded_total = sum(v[1] for v in sessions_meta.values()) if sessions_meta else 0.0
    ph_v6_total = full_summaries["ph_v6_195x_2bp"].total_net_pnl
    ph_v52_total = full_summaries["ph_v52_150x_2bp"].total_net_pnl

    report: dict[str, Any] = {
        "schema_version": "bayn.jev-afternoon-power-hour-report.v1",
        "date_range": [tapes[0].date, tapes[-1].date] if tapes else [],
        "equity_sessions": len(tapes),
        "calendar_dates": len(sessions_meta),
        "dev_end": dev_end,
        "recorded_paper_net_usd": round(recorded_total, 2),
        "delta_vs_recorded_paper": {
            "ph_v52_150x_2bp": round(ph_v52_total - recorded_total, 2),
            "ph_v6_195x_2bp": round(ph_v6_total - recorded_total, 2),
        },
        "paired_bootstrap_ph150_minus_v4_1330": {
            k: round(v, 4 if k == "prob_positive" else 2) for k, v in paired.items()
        },
        "variants": out_variants,
    }

    if signals_rows:
        v44_tapes = {t.date: t for t in tapes if t.date >= "2026-11-24"}
        if v44_tapes:
            am_by_day = simulate_v52_morning_signals(v44_tapes, signals_rows, max_entry_minute=150)
            ph150_map = {r.date: r.net_pnl for r in full_summaries["ph_v52_150x_2bp"].daily_results}
            ph195_map = {r.date: r.net_pnl for r in full_summaries["ph_v6_195x_2bp"].daily_results}
            dates_v44 = sorted(v44_tapes.keys())
            am_tot = sum(am_by_day[d] for d in dates_v44)
            ph150_tot = sum(ph150_map.get(d, 0.0) for d in dates_v44)
            ph195_tot = sum(ph195_map.get(d, 0.0) for d in dates_v44)
            rec_tot = sum(sessions_meta.get(d, (0.0, 0.0))[1] for d in dates_v44)
            n_v44 = len(dates_v44)
            report["combined_v52_am_plus_power_hour"] = {
                "dates": [dates_v44[0], dates_v44[-1]],
                "sessions": n_v44,
                "recorded_paper_total": round(rec_tot, 2),
                "v52_am_total": round(am_tot, 2),
                "v52_am_per_day": round(am_tot / n_v44, 2),
                "ph_v52_150x_total": round(ph150_tot, 2),
                "ph_v6_195x_total": round(ph195_tot, 2),
                "combined_150x_total": round(am_tot + ph150_tot, 2),
                "combined_150x_per_day": round((am_tot + ph150_tot) / n_v44, 2),
                "combined_195x_total": round(am_tot + ph195_tot, 2),
                "combined_195x_per_day": round((am_tot + ph195_tot) / n_v44, 2),
            }

    return report


def main(argv: Sequence[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Evaluate causal afternoon power-hour reversion policy.")
    parser.add_argument("--data-dir", type=Path, required=True, help="Path to private jevdata directory.")
    parser.add_argument("--dev-end", default="2026-11-13", help="Inclusive ISO date ending DEV split (or 'none').")
    parser.add_argument("--default-equity", type=float, default=DEFAULT_ACCOUNT_EQUITY_USD)
    parser.add_argument("--json-out", type=Path, default=None, help="Optional output path outside Git.")
    args = parser.parse_args(argv)

    dev_end = None if str(args.dev_end).lower() == "none" else str(args.dev_end)
    tapes, sessions_meta, signals_rows = load_jevdata_bundle(args.data_dir, default_equity=args.default_equity)
    report = build_evaluation_report(tapes, sessions_meta, signals_rows, dev_end=dev_end)
    rendered = json.dumps(report, indent=2, sort_keys=True) + "\n"
    if args.json_out is not None:
        args.json_out.write_text(rendered, encoding="utf-8")
    else:
        print(rendered, end="")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
