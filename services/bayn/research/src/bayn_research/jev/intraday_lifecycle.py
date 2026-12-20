"""Strictly causal three-phase dollar-neutral intraday lifecycle policy and replay engine.

Pure Python standard-library research module implementing three non-overlapping 45-minute
dollar-neutral sleeves across the 14 v53 single-name equities (7 SEMICONDUCTORS, 7 MEGACAP_TECH):

1. ``OPENING_INVENTORY_REVERSION`` (09:35-10:20 ET, ``entry_minute=5``, ``exit_minute=50``):
   Fades prior-session intraday return normalized by trailing 10-session range volatility.
2. ``MID_MORNING_CONTINUATION`` (10:30-11:15 ET, ``entry_minute=60``, ``exit_minute=105``):
   Follows an equal blend of prior-session intraday return and two-day return through 10:29 ET.
3. ``POWER_HOUR_REBALANCE`` (15:10-15:55 ET, ``entry_minute=340``, ``exit_minute=session_minutes-5``):
   Fades multi-horizon volatility-normalized extension through 15:09 ET on regular sessions only.

All signals use strictly completed IEX 1-minute bars (``t <= entry_minute - 1``) with within-day
causal forward-fill. Execution uses SIP 1-minute bars with adverse slippage, gap-through stop
fills, prior-bar volume participation caps (zero future volume leakage), effective-dated Alpaca
regulatory fees matching ``services/bayn/src/strategy/execution-model/fees.ts``, and v53 risk caps.

Zero live order, broker, database, credential, or network side effects.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import math
import random
import subprocess
from collections import defaultdict
from collections.abc import Mapping, Sequence
from dataclasses import asdict, dataclass, replace
from pathlib import Path
from typing import Any

SCHEMA_VERSION = "bayn.jev-intraday-lifecycle-policy.v1"
DEPLOYED_SOURCE_SHA = "7d2968758b2f3a1e5887a3c5b12f24d7d8254c39"
EARLY_CLOSE_DATES: frozenset[str] = frozenset({"2026-11-27", "2026-12-24"})
DEFAULT_FIXED_EQUITY_USD = 92_905.77
TARGET_NET_PER_DAY_USD = 347.15
RECENT_14_PAPER_NET_USD = 486.01

SINGLE_NAME_SYMBOLS: tuple[str, ...] = (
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

CLUSTER_BY_SYMBOL: dict[str, str] = {
    "AMD": "SEMICONDUCTORS",
    "AVGO": "SEMICONDUCTORS",
    "COHR": "SEMICONDUCTORS",
    "INTC": "SEMICONDUCTORS",
    "MRVL": "SEMICONDUCTORS",
    "MU": "SEMICONDUCTORS",
    "NVDA": "SEMICONDUCTORS",
    "AAPL": "MEGACAP_TECH",
    "AMZN": "MEGACAP_TECH",
    "GOOGL": "MEGACAP_TECH",
    "META": "MEGACAP_TECH",
    "MSFT": "MEGACAP_TECH",
    "NFLX": "MEGACAP_TECH",
    "TSLA": "MEGACAP_TECH",
}

MICROS = 1_000_000
CENT_MICROS = 10_000
BPS = 10_000
SEC_SELL_NUMERATOR = 206
SEC_SELL_DENOMINATOR = 10_000_000
TAF_SELL_PER_SHARE_MICROS = 195
TAF_MAX_PER_ORDER_MICROS = 9_790_000
CAT_PER_SHARE_MICROS = 3

SLEEVE_OPENING = "OPENING_INVENTORY_REVERSION"
SLEEVE_MID_MORNING = "MID_MORNING_CONTINUATION"
SLEEVE_POWER_HOUR = "POWER_HOUR_REBALANCE"

STRESS_SYMBOL_SLIPPAGE_BPS: dict[str, float] = {
    "COHR": 6.0,
    "MRVL": 4.0,
    "AVGO": 3.0,
    "NFLX": 3.0,
}


def _ceil_div(numerator: int, denominator: int) -> int:
    if numerator <= 0:
        return 0
    return (numerator + denominator - 1) // denominator


def _round_up_cent_micros(numerator: int, denominator: int) -> int:
    if numerator <= 0:
        return 0
    return _ceil_div(numerator, denominator * CENT_MICROS) * CENT_MICROS


def _price_to_micros(price: float) -> int:
    return round(price * MICROS)


def _minute_to_et_str(minute_from_open: int) -> str:
    total_minutes = 9 * 60 + 30 + minute_from_open
    return f"{total_minutes // 60:02d}:{total_minutes % 60:02d} ET"


def _canonical_sha256(payload: Any) -> str:
    encoded = json.dumps(payload, sort_keys=True, separators=(",", ":")).encode("utf-8")
    return hashlib.sha256(encoded).hexdigest()


def calculate_leg_fees_usd(
    entry_price: float,
    exit_price: float,
    shares: int,
    side: int,
    session_date: str,
) -> float:
    """Compute effective-dated Alpaca equity regulatory fees using integer microdollar ceiling.

    Matches ``services/bayn/src/strategy/execution-model/fees.ts`` (SEC 0.206 bps on sell,
    TAF $0.000195/sh capped at $9.79/order outside Q4 2026 and $0.00 during 2026-10-01..2026-12-31,
    CAT $0.000003/sh on both legs), conservatively rounded up to the nearest cent per leg so
    individual trade fees sum exactly to session and total fees.
    """
    if shares <= 0:
        return 0.0
    sell_price = exit_price if side > 0 else entry_price
    sell_notional_micros = _price_to_micros(sell_price) * shares
    sec_micros = _round_up_cent_micros(sell_notional_micros * SEC_SELL_NUMERATOR, SEC_SELL_DENOMINATOR)

    if "2026-10-01" <= session_date < "2027-01-01":
        taf_micros = 0
    else:
        taf_raw_micros = min(shares * TAF_SELL_PER_SHARE_MICROS, TAF_MAX_PER_ORDER_MICROS)
        taf_micros = _ceil_div(taf_raw_micros, CENT_MICROS) * CENT_MICROS

    cat_micros = _ceil_div(2 * shares * CAT_PER_SHARE_MICROS, CENT_MICROS) * CENT_MICROS
    return (sec_micros + taf_micros + cat_micros) / MICROS


@dataclass(frozen=True, slots=True)
class IntradayLifecyclePolicy:
    """Immutable, hash-bound configuration for the three-phase intraday lifecycle strategy."""

    schema_version: str = SCHEMA_VERSION
    universe_symbols: tuple[str, ...] = SINGLE_NAME_SYMBOLS
    pairs_per_side: int = 2
    warmup_sessions: int = 2
    trailing_range_sessions: int = 10
    vol_floor: float = 0.005
    vol_fallback: float = 0.02
    opening_enabled: bool = True
    opening_entry_minute: int = 5
    opening_hold_minutes: int = 45
    mid_morning_enabled: bool = True
    mid_morning_entry_minute: int = 60
    mid_morning_hold_minutes: int = 45
    power_hour_enabled: bool = True
    power_hour_entry_minute: int = 340
    power_hour_flatten_lead_minutes: int = 5
    power_hour_min_session_minutes: int = 385
    power_hour_weight_prev_close: float = 0.4
    power_hour_weight_prev2_close: float = 0.3
    power_hour_weight_session_open: float = 0.3
    gross_equity_multiplier: float = 1.80
    max_gross_usd: float = 180_000.0
    max_abs_net_usd: float = 100_000.0
    max_symbol_weight: float = 0.80
    max_symbol_usd: float = 117_000.0
    max_positions: int = 4
    max_same_dir_per_cluster: int = 2
    protective_stop_bps: float = 165.0
    daily_loss_halt_pct: float = 0.03
    max_daily_loss_usd: float = 5_000.0

    def __post_init__(self) -> None:
        if self.schema_version != SCHEMA_VERSION:
            raise ValueError(f"Unsupported schema_version: {self.schema_version!r}")
        if len(self.universe_symbols) < 4 or len(set(self.universe_symbols)) != len(self.universe_symbols):
            raise ValueError("universe_symbols must contain at least 4 unique symbols")
        for sym in self.universe_symbols:
            if sym not in CLUSTER_BY_SYMBOL:
                raise ValueError(f"Unknown cluster for symbol: {sym!r}")
        if self.pairs_per_side < 1 or 2 * self.pairs_per_side > self.max_positions:
            raise ValueError("pairs_per_side must satisfy 1 <= 2 * pairs_per_side <= max_positions")
        if self.pairs_per_side > self.max_same_dir_per_cluster:
            raise ValueError("pairs_per_side cannot exceed max_same_dir_per_cluster")
        if self.warmup_sessions < 2:
            raise ValueError("warmup_sessions must be >= 2 for two-day lookbacks")
        if self.trailing_range_sessions < 1:
            raise ValueError("trailing_range_sessions must be >= 1")
        if not (math.isfinite(self.vol_floor) and self.vol_floor > 0.0):
            raise ValueError("vol_floor must be finite and positive")
        if not (math.isfinite(self.vol_fallback) and self.vol_fallback >= self.vol_floor):
            raise ValueError("vol_fallback must be finite and >= vol_floor")
        if self.opening_entry_minute < 1 or self.opening_hold_minutes < 1:
            raise ValueError("opening entry and hold minutes must be >= 1")
        if self.mid_morning_entry_minute < 1 or self.mid_morning_hold_minutes < 1:
            raise ValueError("mid_morning entry and hold minutes must be >= 1")
        if self.opening_entry_minute + self.opening_hold_minutes > self.mid_morning_entry_minute:
            raise ValueError("opening sleeve must exit at or before mid_morning sleeve entry")
        if self.mid_morning_entry_minute + self.mid_morning_hold_minutes > self.power_hour_entry_minute:
            raise ValueError("mid_morning sleeve must exit at or before power_hour sleeve entry")
        if self.power_hour_flatten_lead_minutes < 1:
            raise ValueError("power_hour_flatten_lead_minutes must be >= 1")
        if self.power_hour_min_session_minutes <= self.power_hour_entry_minute + self.power_hour_flatten_lead_minutes:
            raise ValueError("power_hour_min_session_minutes must leave room for hold and flatten lead")
        weights = (
            self.power_hour_weight_prev_close,
            self.power_hour_weight_prev2_close,
            self.power_hour_weight_session_open,
        )
        if any(not math.isfinite(w) or w < 0.0 for w in weights) or sum(weights) <= 0.0:
            raise ValueError("power_hour weights must be finite, non-negative, and sum > 0")
        if not (0.0 < self.gross_equity_multiplier <= 2.0):
            raise ValueError("gross_equity_multiplier must be in (0, 2.0]")
        if self.max_gross_usd <= 0.0 or self.max_abs_net_usd < 0.0 or self.max_symbol_usd <= 0.0:
            raise ValueError("dollar caps must be valid positive/non-negative values")
        if not (0.0 < self.max_symbol_weight <= 1.0):
            raise ValueError("max_symbol_weight must be in (0, 1]")
        if not (math.isfinite(self.protective_stop_bps) and self.protective_stop_bps > 0.0):
            raise ValueError("protective_stop_bps must be finite and positive")
        if not (0.0 < self.daily_loss_halt_pct <= 1.0) or self.max_daily_loss_usd <= 0.0:
            raise ValueError("daily loss halt bounds must be positive")

    def canonical_dict(self) -> dict[str, Any]:
        payload = asdict(self)
        payload["universe_symbols"] = list(self.universe_symbols)
        return payload

    def policy_hash(self) -> str:
        return _canonical_sha256(self.canonical_dict())


@dataclass(frozen=True, slots=True)
class LifecycleExecutionConfig:
    """Execution assumptions for bar-based replay and stress testing."""

    fixed_equity_usd: float = DEFAULT_FIXED_EQUITY_USD
    signal_feed: str = "iex"
    slippage_bps_per_side: float = 2.0
    symbol_slippage_bps: tuple[tuple[str, float], ...] = ()
    entry_delay_minutes: int = 0
    prior_1m_participation_cap: float = 0.25
    prior_5m_participation_cap: float = 0.15
    side_filter: int = 0
    excluded_symbols: tuple[str, ...] = ()

    def __post_init__(self) -> None:
        if not (math.isfinite(self.fixed_equity_usd) and self.fixed_equity_usd > 0.0):
            raise ValueError("fixed_equity_usd must be finite and positive")
        if self.signal_feed not in ("iex", "sip"):
            raise ValueError("signal_feed must be 'iex' or 'sip'")
        if not (math.isfinite(self.slippage_bps_per_side) and self.slippage_bps_per_side >= 0.0):
            raise ValueError("slippage_bps_per_side must be finite and non-negative")
        for sym, slip in self.symbol_slippage_bps:
            if not sym or not (math.isfinite(slip) and slip >= 0.0):
                raise ValueError(f"invalid symbol slippage override: {(sym, slip)!r}")
        if self.entry_delay_minutes < 0:
            raise ValueError("entry_delay_minutes must be >= 0")
        if not (0.0 < self.prior_1m_participation_cap <= 1.0):
            raise ValueError("prior_1m_participation_cap must be in (0, 1]")
        if not (0.0 < self.prior_5m_participation_cap <= 1.0):
            raise ValueError("prior_5m_participation_cap must be in (0, 1]")
        if self.side_filter not in (-1, 0, 1):
            raise ValueError("side_filter must be -1, 0, or 1")

    def slippage_for_symbol(self, symbol: str) -> float:
        for sym, slip in self.symbol_slippage_bps:
            if sym == symbol:
                return slip
        return self.slippage_bps_per_side


@dataclass(frozen=True, slots=True)
class Bar1m:
    """Single 1-minute regular-session bar."""

    open: float
    high: float
    low: float
    close: float
    volume: float

    def is_valid_price(self) -> bool:
        return (
            math.isfinite(self.open)
            and math.isfinite(self.high)
            and math.isfinite(self.low)
            and math.isfinite(self.close)
            and self.open > 0.0
            and self.high > 0.0
            and self.low > 0.0
            and self.close > 0.0
        )


@dataclass(frozen=True, slots=True)
class BarSession:
    """Single trading session of aligned IEX and SIP 1-minute bars."""

    date: str
    session_minutes: int
    iex_bars: Mapping[str, Mapping[int, Bar1m]]
    sip_bars: Mapping[str, Mapping[int, Bar1m]]


@dataclass(frozen=True, slots=True)
class SimulatedTrade:
    """Realized trade detail for a single leg."""

    date: str
    sleeve: str
    symbol: str
    cluster: str
    side: int
    signal_minute: int
    entry_minute: int
    exit_minute: int
    entry_time_et: str
    exit_time_et: str
    shares: int
    entry_price: float
    exit_price: float
    notional_usd: float
    gross_pnl_usd: float
    fees_usd: float
    net_pnl_usd: float
    exit_reason: str
    stopped: bool
    participation_capped: bool


@dataclass(frozen=True, slots=True)
class SessionSummary:
    """Daily replay summary for one session."""

    date: str
    session_minutes: int
    trade_count: int
    halted: bool
    gross_pnl_usd: float
    fees_usd: float
    net_pnl_usd: float
    opening_net_usd: float
    mid_morning_net_usd: float
    power_hour_net_usd: float
    max_concurrent_positions: int
    peak_gross_notional_usd: float
    peak_abs_net_notional_usd: float


@dataclass(frozen=True, slots=True)
class PeriodStats:
    """Summary statistics over a chronological slice of sessions."""

    label: str
    days: int
    active_days: int
    total_net_usd: float
    mean_daily_usd: float
    median_daily_usd: float
    std_daily_usd: float
    sharpe_ann: float
    max_drawdown_usd: float
    win_rate: float


@dataclass(frozen=True, slots=True)
class ReplayReport:
    """Complete output of a lifecycle replay run."""

    policy_hash: str
    fixed_equity_usd: float
    signal_feed: str
    total_days: int
    total_trades: int
    halt_days: int
    capped_legs: int
    total_gross_usd: float
    total_fees_usd: float
    total_net_usd: float
    mean_daily_usd: float
    sharpe_ann: float
    max_drawdown_usd: float
    monthly_mean_usd: dict[str, float]
    full_stats: PeriodStats
    early57_stats: PeriodStats
    late63_stats: PeriodStats
    recent14_stats: PeriodStats | None
    dec14_18_stats: PeriodStats | None
    daily: tuple[SessionSummary, ...]
    trades: tuple[SimulatedTrade, ...]


def _parse_bar_map(raw_bars: Mapping[str, Any]) -> dict[int, Bar1m]:
    parsed: dict[int, Bar1m] = {}
    for minute_key, row in raw_bars.items():
        if len(row) < 5:
            continue
        m = int(minute_key)
        bar = Bar1m(float(row[0]), float(row[1]), float(row[2]), float(row[3]), float(row[4]))
        if m >= 0 and bar.is_valid_price() and math.isfinite(bar.volume) and bar.volume >= 0.0:
            parsed[m] = bar
    return parsed


def load_bar_sessions(
    data_dir: str | Path,
    symbols: Sequence[str] = SINGLE_NAME_SYMBOLS,
    *,
    early_close_dates: frozenset[str] = EARLY_CLOSE_DATES,
) -> list[BarSession]:
    """Load chronological bar-only sessions from ``iex/`` and ``sip/`` JSON files.

    Session duration is derived from the NYSE schedule (210m for ``early_close_dates``,
    390m for regular sessions) rather than the last observed bar so incomplete tail data
    cannot masquerade as an early market close. Does not read ``sessions.json``,
    ``paper.json``, or ``signals.json``.
    """
    root = Path(data_dir)
    iex_dir = root / "iex"
    sip_dir = root / "sip"
    if not iex_dir.is_dir() or not sip_dir.is_dir():
        raise ValueError(f"Expected iex/ and sip/ directories under {root}")

    iex_dates = {p.stem for p in iex_dir.glob("*.json")}
    sip_dates = {p.stem for p in sip_dir.glob("*.json")}
    if iex_dates != sip_dates:
        only_iex = sorted(iex_dates - sip_dates)
        only_sip = sorted(sip_dates - iex_dates)
        raise ValueError(f"Unmatched feed dates between iex/ and sip/: only_iex={only_iex}, only_sip={only_sip}")
    common_dates = sorted(iex_dates)
    if not common_dates:
        raise ValueError(f"No matching YYYY-MM-DD.json sessions found in {iex_dir} and {sip_dir}")

    sessions: list[BarSession] = []
    for dt in common_dates:
        raw_iex = json.loads((iex_dir / f"{dt}.json").read_text(encoding="utf-8"))
        raw_sip = json.loads((sip_dir / f"{dt}.json").read_text(encoding="utf-8"))
        iex_bars: dict[str, dict[int, Bar1m]] = {}
        sip_bars: dict[str, dict[int, Bar1m]] = {}
        for sym in symbols:
            iex_bars[sym] = _parse_bar_map(raw_iex.get(sym, {}))
            sip_bars[sym] = _parse_bar_map(raw_sip.get(sym, {}))
        scheduled_minutes = 210 if dt in early_close_dates else 390
        sessions.append(
            BarSession(
                date=dt,
                session_minutes=scheduled_minutes,
                iex_bars=iex_bars,
                sip_bars=sip_bars,
            )
        )
    return sessions


def load_recent14_jev_dates(data_dir: str | Path) -> tuple[str, ...] | None:
    """Optionally load matched recent-14 Jev evaluation dates from ``paper.json`` (post-hoc only)."""
    paper_path = Path(data_dir) / "paper.json"
    if not paper_path.is_file():
        return None
    raw = json.loads(paper_path.read_text(encoding="utf-8"))
    jev_dates = sorted(dt for dt, val in raw.items() if isinstance(val, list) and str(val[0]).startswith("bayn.jev."))
    if len(jev_dates) < 14:
        return tuple(jev_dates)
    return tuple(jev_dates[-14:])


def _daily_ohlc_range(bars: Mapping[int, Bar1m]) -> tuple[float, float, float] | None:
    if not bars:
        return None
    keys = sorted(bars)
    first_bar = bars[keys[0]]
    last_bar = bars[keys[-1]]
    high_val = max(bars[k].high for k in keys)
    low_val = min(bars[k].low for k in keys)
    if first_bar.open <= 0.0:
        return None
    day_range = (high_val - low_val) / first_bar.open
    return (first_bar.open, last_bar.close, day_range)


def _causal_close_at(bars: Mapping[int, Bar1m], minute: int) -> float | None:
    """Return latest completed bar close at or before ``minute`` within the same session."""
    if minute in bars:
        return bars[minute].close
    latest_m = -1
    for m in bars:
        if latest_m < m <= minute:
            latest_m = m
    return bars[latest_m].close if latest_m >= 0 else None


def _compute_period_stats(label: str, values: Sequence[float]) -> PeriodStats:
    n = len(values)
    if n == 0:
        return PeriodStats(label, 0, 0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0)
    total = sum(values)
    mean = total / n
    s_vals = sorted(values)
    median = s_vals[n // 2] if n % 2 == 1 else 0.5 * (s_vals[n // 2 - 1] + s_vals[n // 2])
    variance = sum((v - mean) ** 2 for v in values) / (n - 1) if n > 1 else 0.0
    std = math.sqrt(variance)
    sharpe = (mean / std) * math.sqrt(252.0) if std > 1e-12 else 0.0
    peak = 0.0
    running = 0.0
    max_dd = 0.0
    for v in values:
        running += v
        if running > peak:
            peak = running
        dd = peak - running
        if dd > max_dd:
            max_dd = dd
    active = sum(1 for v in values if abs(v) > 1e-9)
    wins = sum(1 for v in values if v > 0.0)
    return PeriodStats(
        label=label,
        days=n,
        active_days=active,
        total_net_usd=round(total, 2),
        mean_daily_usd=round(mean, 2),
        median_daily_usd=round(median, 2),
        std_daily_usd=round(std, 2),
        sharpe_ann=round(sharpe, 2),
        max_drawdown_usd=round(max_dd, 2),
        win_rate=round(wins / n, 4),
    )


def _leg_entry_capacity(
    session: BarSession,
    symbol: str,
    side: int,
    entry_minute: int,
    exit_minute: int,
    target_notional_usd: float,
    config: LifecycleExecutionConfig,
) -> tuple[float, int, int] | None:
    if entry_minute < 1 or exit_minute <= entry_minute or exit_minute >= session.session_minutes:
        return None
    sym_bars = session.sip_bars.get(symbol, {})
    entry_bar = sym_bars.get(entry_minute)
    prior_bar = sym_bars.get(entry_minute - 1)
    if entry_bar is None or prior_bar is None or prior_bar.volume <= 0.0:
        return None
    prior_5m_vol = sum(sym_bars[m].volume for m in range(max(0, entry_minute - 5), entry_minute) if m in sym_bars)
    if prior_5m_vol <= 0.0:
        return None
    slip_bps = config.slippage_for_symbol(symbol)
    entry_fill = entry_bar.open * (1.0 + side * slip_bps * 1e-4)
    if entry_fill <= 0.0:
        return None
    target_shares = int(target_notional_usd / entry_fill)
    cap_shares = min(
        int(config.prior_1m_participation_cap * prior_bar.volume),
        int(config.prior_5m_participation_cap * prior_5m_vol),
    )
    if cap_shares <= 0 or target_shares <= 0:
        return None
    return entry_fill, target_shares, cap_shares


def _simulate_leg(
    session: BarSession,
    sleeve: str,
    symbol: str,
    side: int,
    signal_minute: int,
    entry_minute: int,
    exit_minute: int,
    target_notional_usd: float,
    policy: IntradayLifecyclePolicy,
    config: LifecycleExecutionConfig,
    *,
    allocated_shares: int | None = None,
    precomputed_entry_fill: float | None = None,
    precomputed_target_shares: int | None = None,
) -> SimulatedTrade | None:
    if allocated_shares is not None and precomputed_entry_fill is not None and precomputed_target_shares is not None:
        entry_fill = precomputed_entry_fill
        target_shares = precomputed_target_shares
        shares = allocated_shares
    else:
        cap_info = _leg_entry_capacity(session, symbol, side, entry_minute, exit_minute, target_notional_usd, config)
        if cap_info is None:
            return None
        entry_fill, target_shares, cap_shares = cap_info
        shares = min(target_shares, cap_shares)
    if shares <= 0:
        return None
    capped = shares < target_shares
    sym_bars = session.sip_bars.get(symbol, {})
    slip_bps = config.slippage_for_symbol(symbol)

    stop_price = entry_fill * (1.0 - side * policy.protective_stop_bps * 1e-4)
    exit_raw: float | None = None
    actual_exit_minute = exit_minute
    exit_reason = "TIME"
    stopped = False

    for mm in range(entry_minute, exit_minute):
        bar = sym_bars.get(mm)
        if bar is None:
            raise ValueError(f"Missing execution bar for open position {symbol} on {session.date} at minute {mm}")
        if side > 0:
            if bar.open <= stop_price:
                exit_raw = bar.open
                actual_exit_minute = mm
                exit_reason = "GAP_STOP"
                stopped = True
                break
            if bar.low <= stop_price:
                exit_raw = stop_price
                actual_exit_minute = mm
                exit_reason = "STOP"
                stopped = True
                break
        else:
            if bar.open >= stop_price:
                exit_raw = bar.open
                actual_exit_minute = mm
                exit_reason = "GAP_STOP"
                stopped = True
                break
            if bar.high >= stop_price:
                exit_raw = stop_price
                actual_exit_minute = mm
                exit_reason = "STOP"
                stopped = True
                break

    if exit_raw is None:
        exit_bar = sym_bars.get(exit_minute)
        if exit_bar is None:
            raise ValueError(
                f"Missing exit bar for entered position {symbol} on {session.date} at minute {exit_minute}"
            )
        exit_raw = exit_bar.open

    exit_fill = exit_raw * (1.0 - side * slip_bps * 1e-4)
    gross_pnl = side * (exit_fill - entry_fill) * shares
    fees = calculate_leg_fees_usd(entry_fill, exit_fill, shares, side, session.date)
    net_pnl = gross_pnl - fees
    return SimulatedTrade(
        date=session.date,
        sleeve=sleeve,
        symbol=symbol,
        cluster=CLUSTER_BY_SYMBOL[symbol],
        side=side,
        signal_minute=signal_minute,
        entry_minute=entry_minute,
        exit_minute=actual_exit_minute,
        entry_time_et=_minute_to_et_str(entry_minute),
        exit_time_et=_minute_to_et_str(actual_exit_minute),
        shares=shares,
        entry_price=round(entry_fill, 6),
        exit_price=round(exit_fill, 6),
        notional_usd=round(entry_fill * shares, 2),
        gross_pnl_usd=round(gross_pnl, 4),
        fees_usd=round(fees, 4),
        net_pnl_usd=round(net_pnl, 4),
        exit_reason=exit_reason,
        stopped=stopped,
        participation_capped=capped,
    )


def _select_dollar_neutral_pairs(
    scores: list[tuple[float, str]],
    pairs_per_side: int,
    *,
    reversion: bool,
    max_same_dir_per_cluster: int,
) -> tuple[list[str], list[str]] | None:
    if len(scores) < 2 * pairs_per_side:
        return None
    scores.sort(key=lambda item: (item[0], item[1]))
    long_order = scores if reversion else list(reversed(scores))
    short_order = list(reversed(scores)) if reversion else scores

    longs: list[str] = []
    long_clusters: dict[str, int] = defaultdict(int)
    for _, sym in long_order:
        cl = CLUSTER_BY_SYMBOL[sym]
        if long_clusters[cl] < max_same_dir_per_cluster:
            longs.append(sym)
            long_clusters[cl] += 1
            if len(longs) == pairs_per_side:
                break

    long_set = set(longs)
    shorts: list[str] = []
    short_clusters: dict[str, int] = defaultdict(int)
    for _, sym in short_order:
        if sym in long_set:
            continue
        cl = CLUSTER_BY_SYMBOL[sym]
        if short_clusters[cl] < max_same_dir_per_cluster:
            shorts.append(sym)
            short_clusters[cl] += 1
            if len(shorts) == pairs_per_side:
                break

    if len(longs) < pairs_per_side or len(shorts) < pairs_per_side:
        return None
    return longs, shorts


def _trailing_volatility(
    daily_ranges: Sequence[Mapping[str, float]],
    day_idx: int,
    symbol: str,
    policy: IntradayLifecyclePolicy,
) -> float:
    start = max(0, day_idx - policy.trailing_range_sessions)
    vals = [daily_ranges[i][symbol] for i in range(start, day_idx) if symbol in daily_ranges[i]]
    if not vals:
        return policy.vol_fallback
    return max(sum(vals) / len(vals), policy.vol_floor)


def _select_sleeve_pairs(
    sleeve_name: str,
    day_idx: int,
    sig_bars_map: Mapping[str, Mapping[int, Bar1m]],
    active_symbols: Sequence[str],
    daily_open: Sequence[Mapping[str, float]],
    daily_close: Sequence[Mapping[str, float]],
    daily_range: Sequence[Mapping[str, float]],
    policy: IntradayLifecyclePolicy,
) -> tuple[list[str], list[str]] | None:
    if day_idx < policy.warmup_sessions:
        return None
    prev1_o = daily_open[day_idx - 1]
    prev1_c = daily_close[day_idx - 1]
    prev2_c = daily_close[day_idx - 2]
    scores: list[tuple[float, str]] = []

    if sleeve_name == SLEEVE_OPENING:
        reversion = True
        for sym in active_symbols:
            if sym in prev1_o and sym in prev1_c and prev1_o[sym] > 0.0:
                vol = _trailing_volatility(daily_range, day_idx, sym, policy)
                scores.append(((prev1_c[sym] / prev1_o[sym] - 1.0) / vol, sym))
    elif sleeve_name == SLEEVE_MID_MORNING:
        reversion = False
        sig_m2 = policy.mid_morning_entry_minute - 1
        for sym in active_symbols:
            if sym not in prev1_o or sym not in prev1_c or sym not in prev2_c:
                continue
            c_now = _causal_close_at(sig_bars_map.get(sym, {}), sig_m2)
            if c_now is None or prev1_o[sym] <= 0.0 or prev2_c[sym] <= 0.0:
                continue
            vol = _trailing_volatility(daily_range, day_idx, sym, policy)
            blend = 0.5 * (prev1_c[sym] / prev1_o[sym] - 1.0) + 0.5 * (c_now / prev2_c[sym] - 1.0)
            scores.append((blend / vol, sym))
    elif sleeve_name == SLEEVE_POWER_HOUR:
        reversion = True
        sig_m3 = policy.power_hour_entry_minute - 1
        for sym in active_symbols:
            if sym not in prev1_c or sym not in prev2_c:
                continue
            sym_sig = sig_bars_map.get(sym, {})
            c_now = _causal_close_at(sym_sig, sig_m3)
            open_bar = sym_sig.get(0)
            open0 = open_bar.open if open_bar is not None else None
            if c_now is None or open0 is None or open0 <= 0.0 or prev1_c[sym] <= 0.0 or prev2_c[sym] <= 0.0:
                continue
            vol = _trailing_volatility(daily_range, day_idx, sym, policy)
            ext = (
                policy.power_hour_weight_prev_close * (c_now / prev1_c[sym] - 1.0)
                + policy.power_hour_weight_prev2_close * (c_now / prev2_c[sym] - 1.0)
                + policy.power_hour_weight_session_open * (c_now / open0 - 1.0)
            )
            scores.append((ext / vol, sym))
    else:
        raise ValueError(f"Unknown sleeve: {sleeve_name!r}")

    return _select_dollar_neutral_pairs(
        scores,
        policy.pairs_per_side,
        reversion=reversion,
        max_same_dir_per_cluster=policy.max_same_dir_per_cluster,
    )


def run_lifecycle_replay(
    sessions: Sequence[BarSession],
    policy: IntradayLifecyclePolicy | None = None,
    config: LifecycleExecutionConfig | None = None,
    *,
    recent14_dates: Sequence[str] | None = None,
) -> ReplayReport:
    """Run chronological, strictly causal replay of the three-phase intraday lifecycle strategy."""
    pol = policy if policy is not None else IntradayLifecyclePolicy()
    cfg = config if config is not None else LifecycleExecutionConfig()

    excluded = set(cfg.excluded_symbols)
    active_symbols = [sym for sym in pol.universe_symbols if sym not in excluded]
    eq = cfg.fixed_equity_usd
    max_gross_usd = min(eq * pol.gross_equity_multiplier, pol.max_gross_usd)
    max_symbol_usd = min(eq * pol.max_symbol_weight, pol.max_symbol_usd)
    daily_halt_usd = min(eq * pol.daily_loss_halt_pct, pol.max_daily_loss_usd)
    target_leg_notional = min(max_symbol_usd, max_gross_usd / (2.0 * pol.pairs_per_side))

    sig_key = "iex_bars" if cfg.signal_feed == "iex" else "sip_bars"
    daily_open: list[dict[str, float]] = []
    daily_close: list[dict[str, float]] = []
    daily_range: list[dict[str, float]] = []

    session_summaries: list[SessionSummary] = []
    all_trades: list[SimulatedTrade] = []
    halt_days = 0
    capped_legs = 0

    for d_idx, session in enumerate(sessions):
        sig_bars_map: Mapping[str, Mapping[int, Bar1m]] = getattr(session, sig_key)
        end_m = session.session_minutes - pol.power_hour_flatten_lead_minutes
        day_gross = 0.0
        day_fees = 0.0
        day_net = 0.0
        s1_net = 0.0
        s2_net = 0.0
        s3_net = 0.0
        day_trades = 0
        halted = False
        max_conc = 0
        peak_gross = 0.0
        peak_abs_net = 0.0

        def _execute_basket(
            sleeve_name: str,
            longs: Sequence[str],
            shorts: Sequence[str],
            signal_minute: int,
            base_entry_m: int,
            base_exit_m: int,
            *,
            _sess: BarSession = session,
        ) -> float:
            nonlocal day_gross, day_fees, day_net, day_trades, capped_legs
            nonlocal max_conc, peak_gross, peak_abs_net
            em = base_entry_m + cfg.entry_delay_minutes
            xm = min(base_exit_m + cfg.entry_delay_minutes, _sess.session_minutes - 2)
            if em >= xm:
                return 0.0
            long_plans: list[tuple[str, float, int, int]] = []
            short_plans: list[tuple[str, float, int, int]] = []
            for side, syms_group, dest in ((1, longs, long_plans), (-1, shorts, short_plans)):
                if cfg.side_filter != 0 and side != cfg.side_filter:
                    continue
                for sym in syms_group:
                    cap_info = _leg_entry_capacity(_sess, sym, side, em, xm, target_leg_notional, cfg)
                    if cap_info is not None:
                        dest.append((sym, cap_info[0], cap_info[1], cap_info[2]))

            allocated: list[tuple[int, str, float, int, int]] = []
            if cfg.side_filter == 0:
                if len(long_plans) != len(longs) or len(short_plans) != len(shorts):
                    return 0.0
                any_vol_capped = any(csh < tsh for _, _, tsh, csh in long_plans + short_plans)
                if not any_vol_capped:
                    for side, plans in ((1, long_plans), (-1, short_plans)):
                        for sym, ep, tsh, _ in plans:
                            if tsh <= 0:
                                return 0.0
                            allocated.append((side, sym, ep, tsh, tsh))
                else:
                    long_cap_notl = sum(ep * min(tsh, csh) for _, ep, tsh, csh in long_plans)
                    short_cap_notl = sum(ep * min(tsh, csh) for _, ep, tsh, csh in short_plans)
                    balanced_side_notl = min(long_cap_notl, short_cap_notl)
                    if balanced_side_notl <= 0.0:
                        return 0.0
                    for side, plans, side_cap in ((1, long_plans, long_cap_notl), (-1, short_plans, short_cap_notl)):
                        for sym, ep, tsh, csh in plans:
                            leg_cap_notl = ep * min(tsh, csh)
                            leg_target_notl = balanced_side_notl * (leg_cap_notl / side_cap)
                            sh = min(csh, tsh, int(leg_target_notl / ep))
                            if sh <= 0:
                                return 0.0
                            allocated.append((side, sym, ep, tsh, sh))
                long_notl = sum(ep * sh for side, _, ep, _, sh in allocated if side > 0)
                short_notl = sum(ep * sh for side, _, ep, _, sh in allocated if side < 0)
                rounding_tol = sum(ep for _, _, ep, _, _ in allocated)
                if abs(long_notl - short_notl) > rounding_tol:
                    return 0.0
            else:
                for side, plans in ((1, long_plans), (-1, short_plans)):
                    for sym, ep, tsh, csh in plans:
                        sh = min(tsh, csh)
                        if sh > 0:
                            allocated.append((side, sym, ep, tsh, sh))

            basket_trades: list[SimulatedTrade] = []
            for side, sym, ep, tsh, sh in allocated:
                trade = _simulate_leg(
                    _sess,
                    sleeve_name,
                    sym,
                    side,
                    signal_minute,
                    em,
                    xm,
                    target_leg_notional,
                    pol,
                    cfg,
                    allocated_shares=sh,
                    precomputed_entry_fill=ep,
                    precomputed_target_shares=tsh,
                )
                if trade is not None:
                    basket_trades.append(trade)
            if not basket_trades:
                return 0.0
            b_gross = sum(t.notional_usd for t in basket_trades)
            b_net_notl = sum(t.side * t.notional_usd for t in basket_trades)
            if abs(b_net_notl) > pol.max_abs_net_usd + 1e-6:
                raise ValueError(f"Basket net notional {b_net_notl} breached cap {pol.max_abs_net_usd}")
            max_conc = max(max_conc, len(basket_trades))
            peak_gross = max(peak_gross, b_gross)
            peak_abs_net = max(peak_abs_net, abs(b_net_notl))
            b_pnl_gross = sum(t.gross_pnl_usd for t in basket_trades)
            b_fees = sum(t.fees_usd for t in basket_trades)
            b_pnl_net = sum(t.net_pnl_usd for t in basket_trades)
            capped_legs += sum(1 for t in basket_trades if t.participation_capped)
            day_gross += b_pnl_gross
            day_fees += b_fees
            day_net += b_pnl_net
            day_trades += len(basket_trades)
            all_trades.extend(basket_trades)
            return b_pnl_net

        if d_idx >= pol.warmup_sessions:
            # Sleeve 1: Opening prior-day intraday inventory reversion
            s1_exit = pol.opening_entry_minute + pol.opening_hold_minutes
            if pol.opening_enabled and s1_exit <= end_m + 1:
                sel_1 = _select_sleeve_pairs(
                    SLEEVE_OPENING,
                    d_idx,
                    sig_bars_map,
                    active_symbols,
                    daily_open,
                    daily_close,
                    daily_range,
                    pol,
                )
                if sel_1 is not None:
                    s1_net = _execute_basket(
                        SLEEVE_OPENING,
                        sel_1[0],
                        sel_1[1],
                        pol.opening_entry_minute - 1,
                        pol.opening_entry_minute,
                        s1_exit,
                    )

            if day_net <= -daily_halt_usd:
                halted = True

            # Sleeve 2: Mid-morning multi-day continuation
            s2_exit = pol.mid_morning_entry_minute + pol.mid_morning_hold_minutes
            if not halted and pol.mid_morning_enabled and s2_exit <= end_m + 1:
                sig_m2 = pol.mid_morning_entry_minute - 1
                sel_2 = _select_sleeve_pairs(
                    SLEEVE_MID_MORNING,
                    d_idx,
                    sig_bars_map,
                    active_symbols,
                    daily_open,
                    daily_close,
                    daily_range,
                    pol,
                )
                if sel_2 is not None:
                    s2_net = _execute_basket(
                        SLEEVE_MID_MORNING,
                        sel_2[0],
                        sel_2[1],
                        sig_m2,
                        pol.mid_morning_entry_minute,
                        s2_exit,
                    )

            if day_net <= -daily_halt_usd:
                halted = True

            # Sleeve 3: Power-hour closing rebalance reversion (regular sessions only)
            if not halted and pol.power_hour_enabled and session.session_minutes >= pol.power_hour_min_session_minutes:
                sig_m3 = pol.power_hour_entry_minute - 1
                sel_3 = _select_sleeve_pairs(
                    SLEEVE_POWER_HOUR,
                    d_idx,
                    sig_bars_map,
                    active_symbols,
                    daily_open,
                    daily_close,
                    daily_range,
                    pol,
                )
                if sel_3 is not None:
                    s3_net = _execute_basket(
                        SLEEVE_POWER_HOUR,
                        sel_3[0],
                        sel_3[1],
                        sig_m3,
                        pol.power_hour_entry_minute,
                        end_m,
                    )

        if halted:
            halt_days += 1

        session_summaries.append(
            SessionSummary(
                date=session.date,
                session_minutes=session.session_minutes,
                trade_count=day_trades,
                halted=halted,
                gross_pnl_usd=round(day_gross, 4),
                fees_usd=round(day_fees, 4),
                net_pnl_usd=round(day_net, 4),
                opening_net_usd=round(s1_net, 4),
                mid_morning_net_usd=round(s2_net, 4),
                power_hour_net_usd=round(s3_net, 4),
                max_concurrent_positions=max_conc,
                peak_gross_notional_usd=round(peak_gross, 2),
                peak_abs_net_notional_usd=round(peak_abs_net, 2),
            )
        )

        # Record completed-day signal statistics strictly AFTER session trading completes.
        cur_open: dict[str, float] = {}
        cur_close: dict[str, float] = {}
        cur_range: dict[str, float] = {}
        for sym in pol.universe_symbols:
            ohlc = _daily_ohlc_range(sig_bars_map.get(sym, {}))
            if ohlc is not None:
                cur_open[sym], cur_close[sym], cur_range[sym] = ohlc
        daily_open.append(cur_open)
        daily_close.append(cur_close)
        daily_range.append(cur_range)

    all_daily_vals = [s.net_pnl_usd for s in session_summaries]
    full_stats = _compute_period_stats("full", all_daily_vals)
    early57_stats = _compute_period_stats("early57", all_daily_vals[:57])
    late63_stats = _compute_period_stats("late63", all_daily_vals[57:])

    recent14_stats: PeriodStats | None = None
    if recent14_dates:
        r14_set = set(recent14_dates)
        r14_vals = [s.net_pnl_usd for s in session_summaries if s.date in r14_set]
        if r14_vals:
            recent14_stats = _compute_period_stats("recent14_jev", r14_vals)

    d1418_vals = [s.net_pnl_usd for s in session_summaries if "2026-12-14" <= s.date <= "2026-12-18"]
    dec14_18_stats = _compute_period_stats("dec14_18", d1418_vals) if d1418_vals else None

    monthly_buckets: dict[str, list[float]] = defaultdict(list)
    for s in session_summaries:
        monthly_buckets[s.date[:7]].append(s.net_pnl_usd)
    monthly_mean = {m: round(sum(vs) / len(vs), 2) for m, vs in sorted(monthly_buckets.items())}

    return ReplayReport(
        policy_hash=pol.policy_hash(),
        fixed_equity_usd=eq,
        signal_feed=cfg.signal_feed,
        total_days=len(session_summaries),
        total_trades=len(all_trades),
        halt_days=halt_days,
        capped_legs=capped_legs,
        total_gross_usd=round(sum(s.gross_pnl_usd for s in session_summaries), 2),
        total_fees_usd=round(sum(s.fees_usd for s in session_summaries), 2),
        total_net_usd=full_stats.total_net_usd,
        mean_daily_usd=full_stats.mean_daily_usd,
        sharpe_ann=full_stats.sharpe_ann,
        max_drawdown_usd=full_stats.max_drawdown_usd,
        monthly_mean_usd=monthly_mean,
        full_stats=full_stats,
        early57_stats=early57_stats,
        late63_stats=late63_stats,
        recent14_stats=recent14_stats,
        dec14_18_stats=dec14_18_stats,
        daily=tuple(session_summaries),
        trades=tuple(all_trades),
    )


def _mutate_future_session(
    session: BarSession,
    cutoff_minute: int,
    scale: float = 1.75,
    volume_scale: float = 0.01,
) -> BarSession:
    """Multiply prices and volumes at minutes >= cutoff_minute to verify zero lookahead leakage."""

    def _scale_map(bar_map: Mapping[str, Mapping[int, Bar1m]]) -> dict[str, dict[int, Bar1m]]:
        out: dict[str, dict[int, Bar1m]] = {}
        for sym, bars in bar_map.items():
            out[sym] = {
                m: (
                    Bar1m(b.open * scale, b.high * scale, b.low * scale, b.close * scale, b.volume * volume_scale)
                    if m >= cutoff_minute
                    else b
                )
                for m, b in bars.items()
            }
        return out

    return BarSession(
        date=session.date,
        session_minutes=session.session_minutes,
        iex_bars=_scale_map(session.iex_bars),
        sip_bars=_scale_map(session.sip_bars),
    )


def run_causality_perturbation_check(
    sessions: Sequence[BarSession],
    policy: IntradayLifecyclePolicy,
    config: LifecycleExecutionConfig,
) -> dict[str, Any]:
    """Verify future bar/volume mutations cause zero change in signal selections or shares."""
    if len(sessions) <= policy.warmup_sessions:
        return {"passed": True, "checked_sleeves": 0, "mismatches": 0}
    target_idx = min(len(sessions) - 1, max(policy.warmup_sessions + 5, len(sessions) // 2))
    target_session = sessions[target_idx]
    target_date = target_session.date
    sig_key = "iex_bars" if config.signal_feed == "iex" else "sip_bars"
    excluded = set(config.excluded_symbols)
    active_symbols = [sym for sym in policy.universe_symbols if sym not in excluded]

    daily_open: list[dict[str, float]] = []
    daily_close: list[dict[str, float]] = []
    daily_range: list[dict[str, float]] = []
    for sess in sessions[:target_idx]:
        s_map: Mapping[str, Mapping[int, Bar1m]] = getattr(sess, sig_key)
        co: dict[str, float] = {}
        cc: dict[str, float] = {}
        cr: dict[str, float] = {}
        for sym in policy.universe_symbols:
            ohlc = _daily_ohlc_range(s_map.get(sym, {}))
            if ohlc is not None:
                co[sym], cc[sym], cr[sym] = ohlc
        daily_open.append(co)
        daily_close.append(cc)
        daily_range.append(cr)

    base_sig_map: Mapping[str, Mapping[int, Bar1m]] = getattr(target_session, sig_key)
    mismatches = 0
    checked = 0

    for sleeve_name, entry_m in (
        (SLEEVE_OPENING, policy.opening_entry_minute),
        (SLEEVE_MID_MORNING, policy.mid_morning_entry_minute),
        (SLEEVE_POWER_HOUR, policy.power_hour_entry_minute),
    ):
        # Signal invariance: compare pre-execution pair selections directly so fill affordability
        # (e.g. 1-share rounding under low equity) or cross-sleeve halts never mask or invent leaks.
        base_sel = _select_sleeve_pairs(
            sleeve_name, target_idx, base_sig_map, active_symbols, daily_open, daily_close, daily_range, policy
        )
        pert_target = _mutate_future_session(target_session, entry_m, scale=1.75, volume_scale=0.01)
        pert_sig_map: Mapping[str, Mapping[int, Bar1m]] = getattr(pert_target, sig_key)
        pert_sel = _select_sleeve_pairs(
            sleeve_name, target_idx, pert_sig_map, active_symbols, daily_open, daily_close, daily_range, policy
        )
        if pert_sel != base_sel:
            mismatches += 1

        # Share invariance: isolate the sleeve and mutate prices/volumes strictly after actual entry.
        iso_pol = replace(
            policy,
            opening_enabled=(sleeve_name == SLEEVE_OPENING and policy.opening_enabled),
            mid_morning_enabled=(sleeve_name == SLEEVE_MID_MORNING and policy.mid_morning_enabled),
            power_hour_enabled=(sleeve_name == SLEEVE_POWER_HOUR and policy.power_hour_enabled),
        )
        base_iso = run_lifecycle_replay(sessions, iso_pol, config)
        base_legs = sorted(
            (t.symbol, t.side, t.shares, t.entry_minute)
            for t in base_iso.trades
            if t.date == target_date and t.sleeve == sleeve_name
        )
        actual_entry_m = entry_m + config.entry_delay_minutes
        perturbed_after_open = list(sessions)
        perturbed_after_open[target_idx] = _mutate_future_session(
            target_session, actual_entry_m + 1, scale=1.75, volume_scale=0.01
        )
        pert_sh = run_lifecycle_replay(perturbed_after_open, iso_pol, config)
        pert_legs_sh = sorted(
            (t.symbol, t.side, t.shares, t.entry_minute)
            for t in pert_sh.trades
            if t.date == target_date and t.sleeve == sleeve_name
        )
        if pert_legs_sh != base_legs:
            mismatches += 1
        checked += 1

    return {
        "passed": mismatches == 0,
        "target_date": target_date,
        "checked_sleeves": checked,
        "mismatches": mismatches,
    }


def _bootstrap_daily_mean(values: Sequence[float], *, draws: int = 10_000, seed: int = 42) -> dict[str, float]:
    n = len(values)
    if n == 0:
        return {"p_positive": 0.0, "p_ge_target": 0.0, "ci95_low": 0.0, "ci95_high": 0.0}
    rng = random.Random(seed)
    means: list[float] = []
    pos = 0
    ge_target = 0
    for _ in range(draws):
        sample_mean = sum(values[rng.randrange(n)] for _ in range(n)) / n
        means.append(sample_mean)
        if sample_mean > 0.0:
            pos += 1
        if sample_mean >= TARGET_NET_PER_DAY_USD:
            ge_target += 1
    means.sort()
    return {
        "p_positive": round(pos / draws, 5),
        "p_ge_target": round(ge_target / draws, 4),
        "ci95_low": round(means[int(0.025 * draws)], 2),
        "ci95_high": round(means[int(0.975 * draws)], 2),
    }


def _compact_arm(rep: ReplayReport) -> dict[str, Any]:
    return {
        "mean_daily_usd": rep.mean_daily_usd,
        "total_net_usd": rep.total_net_usd,
        "sharpe_ann": rep.sharpe_ann,
        "max_drawdown_usd": rep.max_drawdown_usd,
        "halt_days": rep.halt_days,
        "capped_legs": rep.capped_legs,
        "early57_mean_usd": rep.early57_stats.mean_daily_usd,
        "late63_mean_usd": rep.late63_stats.mean_daily_usd,
        "recent14_mean_usd": rep.recent14_stats.mean_daily_usd if rep.recent14_stats else None,
        "dec14_18_mean_usd": rep.dec14_18_stats.mean_daily_usd if rep.dec14_18_stats else None,
        "monthly_mean_usd": rep.monthly_mean_usd,
    }


def run_stress_and_robustness_suite(
    sessions: Sequence[BarSession],
    policy: IntradayLifecyclePolicy,
    recent14_dates: Sequence[str] | None = None,
    *,
    base_config: LifecycleExecutionConfig | None = None,
) -> dict[str, Any]:
    """Run like-risk, slippage, latency, liquidity, side, sleeve, LOSO, and bootstrap audits."""
    base_cfg = base_config if base_config is not None else LifecycleExecutionConfig()
    base = run_lifecycle_replay(sessions, policy, base_cfg, recent14_dates=recent14_dates)
    penalized = tuple(sorted(STRESS_SYMBOL_SLIPPAGE_BPS.items()))

    arms = {
        "base_iex_180": _compact_arm(base),
        "sip_signal_parity": _compact_arm(
            run_lifecycle_replay(sessions, policy, replace(base_cfg, signal_feed="sip"), recent14_dates=recent14_dates)
        ),
        "like_risk_150": _compact_arm(
            run_lifecycle_replay(
                sessions,
                replace(policy, gross_equity_multiplier=1.50),
                base_cfg,
                recent14_dates=recent14_dates,
            )
        ),
        "morning_only_s1_s2": _compact_arm(
            run_lifecycle_replay(
                sessions,
                replace(policy, power_hour_enabled=False),
                base_cfg,
                recent14_dates=recent14_dates,
            )
        ),
        "slippage_4bp_per_side": _compact_arm(
            run_lifecycle_replay(
                sessions,
                policy,
                replace(base_cfg, slippage_bps_per_side=4.0),
                recent14_dates=recent14_dates,
            )
        ),
        "slippage_6bp_per_side": _compact_arm(
            run_lifecycle_replay(
                sessions,
                policy,
                replace(base_cfg, slippage_bps_per_side=6.0),
                recent14_dates=recent14_dates,
            )
        ),
        "delay_plus_1m": _compact_arm(
            run_lifecycle_replay(
                sessions,
                policy,
                replace(base_cfg, entry_delay_minutes=1),
                recent14_dates=recent14_dates,
            )
        ),
        "delay_plus_2m": _compact_arm(
            run_lifecycle_replay(
                sessions,
                policy,
                replace(base_cfg, entry_delay_minutes=2),
                recent14_dates=recent14_dates,
            )
        ),
        "participation_5pct": _compact_arm(
            run_lifecycle_replay(
                sessions,
                policy,
                replace(base_cfg, prior_1m_participation_cap=0.05, prior_5m_participation_cap=0.05),
                recent14_dates=recent14_dates,
            )
        ),
        "participation_2pct": _compact_arm(
            run_lifecycle_replay(
                sessions,
                policy,
                replace(base_cfg, prior_1m_participation_cap=0.02, prior_5m_participation_cap=0.02),
                recent14_dates=recent14_dates,
            )
        ),
        "symbol_spread_penalized_5pct": _compact_arm(
            run_lifecycle_replay(
                sessions,
                policy,
                replace(
                    base_cfg,
                    symbol_slippage_bps=penalized,
                    prior_1m_participation_cap=0.05,
                    prior_5m_participation_cap=0.05,
                ),
                recent14_dates=recent14_dates,
            )
        ),
        "long_only": _compact_arm(
            run_lifecycle_replay(
                sessions,
                policy,
                replace(base_cfg, side_filter=1),
                recent14_dates=recent14_dates,
            )
        ),
        "short_only": _compact_arm(
            run_lifecycle_replay(
                sessions,
                policy,
                replace(base_cfg, side_filter=-1),
                recent14_dates=recent14_dates,
            )
        ),
    }

    s1_vals = [d.opening_net_usd for d in base.daily]
    s2_vals = [d.mid_morning_net_usd for d in base.daily]
    s3_vals = [d.power_hour_net_usd for d in base.daily]
    sleeves = {
        SLEEVE_OPENING: asdict(_compute_period_stats(SLEEVE_OPENING, s1_vals)),
        SLEEVE_MID_MORNING: asdict(_compute_period_stats(SLEEVE_MID_MORNING, s2_vals)),
        SLEEVE_POWER_HOUR: asdict(_compute_period_stats(SLEEVE_POWER_HOUR, s3_vals)),
    }

    base_excluded = set(base_cfg.excluded_symbols)
    loso: list[dict[str, Any]] = []
    for sym in policy.universe_symbols:
        if sym in base_excluded:
            continue
        rep_drop = run_lifecycle_replay(
            sessions,
            policy,
            replace(base_cfg, excluded_symbols=tuple(sorted(base_excluded | {sym}))),
            recent14_dates=recent14_dates,
        )
        loso.append({"dropped_symbol": sym, "mean_daily_usd": rep_drop.mean_daily_usd})
    loso.sort(key=lambda item: item["mean_daily_usd"])

    daily_vals = [d.net_pnl_usd for d in base.daily]
    sorted_vals = sorted(daily_vals)
    total = sum(daily_vals)
    n = len(daily_vals)
    ex_best = {
        "ex_best_1_daily_usd": round((total - sorted_vals[-1]) / max(1, n - 1), 2) if n > 1 else 0.0,
        "ex_best_3_daily_usd": round((total - sum(sorted_vals[-3:])) / max(1, n - 3), 2) if n > 3 else 0.0,
        "ex_best_5_daily_usd": round((total - sum(sorted_vals[-5:])) / max(1, n - 5), 2) if n > 5 else 0.0,
    }

    return {
        "arms": arms,
        "sleeves": sleeves,
        "loso": loso,
        "ex_best_days": ex_best,
        "bootstrap_10k": _bootstrap_daily_mean(daily_vals, draws=10_000, seed=42),
        "causality_check": run_causality_perturbation_check(sessions, policy, base_cfg),
    }


def _resolve_result_commit_sha() -> str:
    """Resolve current git HEAD SHA when running inside a checkout, or 'UNKNOWN' otherwise."""
    try:
        proc = subprocess.run(
            ["git", "rev-parse", "HEAD"],
            check=False,
            capture_output=True,
            text=True,
            cwd=Path(__file__).resolve().parent,
        )
    except OSError:
        return "UNKNOWN"
    sha = proc.stdout.strip() if proc.returncode == 0 else ""
    return sha if len(sha) == 40 and all(ch in "0123456789abcdef" for ch in sha) else "UNKNOWN"


def build_json_payload(
    data_dir: str | Path,
    *,
    policy: IntradayLifecyclePolicy | None = None,
    config: LifecycleExecutionConfig | None = None,
    skip_stress: bool = False,
    result_commit_sha: str | None = None,
) -> dict[str, Any]:
    """Load data, execute chronological replay, and assemble the structured JSON payload."""
    pol = policy if policy is not None else IntradayLifecyclePolicy()
    cfg = config if config is not None else LifecycleExecutionConfig()
    sessions = load_bar_sessions(data_dir, pol.universe_symbols)
    recent14_dates = load_recent14_jev_dates(data_dir)
    report = run_lifecycle_replay(sessions, pol, cfg, recent14_dates=recent14_dates)
    stress = (
        run_stress_and_robustness_suite(sessions, pol, recent14_dates, base_config=cfg) if not skip_stress else None
    )

    target_met = report.mean_daily_usd >= TARGET_NET_PER_DAY_USD
    causality_ok = True if stress is None else bool(stress["causality_check"]["passed"])
    status = "PASS" if target_met and causality_ok else "ISSUES"
    resolved_result_sha = result_commit_sha if result_commit_sha is not None else _resolve_result_commit_sha()

    return {
        "status": status,
        "hashes": {
            "deployed_source_sha": DEPLOYED_SOURCE_SHA,
            "result_commit_sha": resolved_result_sha,
            "policy_hash": report.policy_hash,
        },
        "policy": pol.canonical_dict(),
        "execution_config": {
            "fixed_equity_usd": cfg.fixed_equity_usd,
            "signal_feed": cfg.signal_feed,
            "slippage_bps_per_side": cfg.slippage_bps_per_side,
            "symbol_slippage_bps": {sym: slip for sym, slip in cfg.symbol_slippage_bps},
            "entry_delay_minutes": cfg.entry_delay_minutes,
            "prior_1m_participation_cap": cfg.prior_1m_participation_cap,
            "prior_5m_participation_cap": cfg.prior_5m_participation_cap,
            "side_filter": cfg.side_filter,
            "excluded_symbols": list(cfg.excluded_symbols),
        },
        "benchmark_target": {
            "recent_14_paper_total_usd": RECENT_14_PAPER_NET_USD,
            "recent_14_paper_daily_usd": round(RECENT_14_PAPER_NET_USD / 14.0, 3),
            "target_10x_daily_usd": TARGET_NET_PER_DAY_USD,
            "achieved_multiple_vs_recent14_paper": round(report.mean_daily_usd / (RECENT_14_PAPER_NET_USD / 14.0), 2),
        },
        "summary": {
            "total_days": report.total_days,
            "total_trades": report.total_trades,
            "halt_days": report.halt_days,
            "capped_legs": report.capped_legs,
            "total_gross_usd": report.total_gross_usd,
            "total_fees_usd": report.total_fees_usd,
            "total_net_usd": report.total_net_usd,
            "mean_daily_usd": report.mean_daily_usd,
            "sharpe_ann": report.sharpe_ann,
            "max_drawdown_usd": report.max_drawdown_usd,
            "monthly_mean_usd": report.monthly_mean_usd,
            "full": asdict(report.full_stats),
            "early57": asdict(report.early57_stats),
            "late63": asdict(report.late63_stats),
            "recent14_jev": asdict(report.recent14_stats) if report.recent14_stats else None,
            "dec14_18": asdict(report.dec14_18_stats) if report.dec14_18_stats else None,
        },
        "stress_suite": stress,
        "daily": [asdict(s) for s in report.daily],
        "trades": [asdict(t) for t in report.trades],
    }


def main(argv: Sequence[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Bayn Jev three-phase intraday lifecycle replay")
    parser.add_argument("--data-dir", required=True, help="Path containing iex/ and sip/ minute bar directories")
    parser.add_argument("--json-out", help="Optional path to write JSON output")
    parser.add_argument("--skip-stress", action="store_true", help="Skip robustness and stress suite")
    parser.add_argument("--result-commit-sha", help="Explicit git revision to record as result_commit_sha")
    args = parser.parse_args(argv)

    payload = build_json_payload(
        args.data_dir,
        skip_stress=args.skip_stress,
        result_commit_sha=args.result_commit_sha,
    )
    rendered = json.dumps(payload, indent=2, sort_keys=True)
    if args.json_out:
        out_path = Path(args.json_out)
        out_path.write_text(rendered + "\n", encoding="utf-8")
    else:
        print(rendered)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
