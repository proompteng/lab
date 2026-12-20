"""Strictly causal three-sleeve TWAP intraday portfolio engine for Bayn Jev research.

Pure Python standard-library offline research module. Zero broker, database,
network, credential, or live-protocol side effects. Can run on any fresh
bar-only directory containing ``iex/YYYY-MM-DD.json`` and ``sip/YYYY-MM-DD.json``
without ``sessions.json``, ``paper.json``, or ``signals.json``.

Architecture (all sleeves dollar-neutral inside v53's 4-position / 1.80x gross /
$180k sandbox / max-2-per-cluster / 3% daily-halt envelope):
1. ``MORNING_FLOW_REVERSION`` (09:32 ET -> 11:23-11:27 ET, warmup >= 6 sessions,
   also runs on half-days): short-term 2d+open momentum minus skip-1d weekly 5d
   reversion, cross-sectionally z-scored and ATR10-normalized.
2. ``MIDDAY_EU_CLOSE_REVERSION`` (11:30 ET -> 13:55-13:59 ET, full sessions
   >= 385m, warmup >= 2): reversion of the 11:00-11:30 ET European-close rush.
3. ``POWER_HOUR_REVERSION`` (15:00 ET -> 15:51-15:55 ET, full sessions >= 385m,
   warmup >= 3): closing liquidity transition reversion using the multi-horizon
   v4 composite (0.4*prev1 + 0.3*prev2 + 0.3*open) normalized by ATR10.

Execution hardening:
- Causal liquidity-aware inverse-ATR waterfill allocator (uses only trailing
  10-session median 1m SIP dollar volume and 10-session range ATR).
- 5-minute TWAP slicing (5 equal integer-share 1m slices at SIP opens) so each
  slice stays inside displayed top-of-book depth.
- Minute-by-minute intrabar ATR-bounded protective stops checked from the first
  filled slice onward; stops triggered during entry cancel remaining slices.
- Exact Q3/Q4 2026 Alpaca regulatory fees matching
  ``services/bayn/src/strategy/execution-model/fees.ts``.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import math
import random
import statistics
from collections.abc import Mapping, Sequence
from dataclasses import asdict, dataclass, replace
from datetime import date as calendar_date
from pathlib import Path
from typing import Any

SCHEMA_VERSION = "bayn.jev.three-sleeve-twap-portfolio-policy.v1"
DEFAULT_EQUITY_USD = 92_905.77
MAX_SANDBOX_GROSS_USD = 180_000.0
MAX_SANDBOX_SINGLE_USD = 117_000.0
MAX_V53_SYMBOL_WEIGHT = 0.80

V53_SINGLE_NAME_EQUITIES: tuple[str, ...] = (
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

V53_CLUSTERS: dict[str, str] = {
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
    "IWM": "BROAD_INDEX",
    "QQQ": "BROAD_INDEX",
    "SMH": "SEMICONDUCTORS",
}

# Exact Q3/Q4 2026 Alpaca fee schedule constants (services/bayn/src/strategy/execution-model/fees.ts)
SEC_SELL_BPS = 0.206
CAT_PER_SHARE_USD = 0.000003
TAF_PRE_Q4_PER_SHARE_USD = 0.000195
TAF_PRE_Q4_MAX_ORDER_USD = 9.79
TAF_Q4_EFFECTIVE_DATE = "2026-10-01"

MORNING_SLEEVE = "MORNING_FLOW_REVERSION"
MIDDAY_SLEEVE = "MIDDAY_EU_CLOSE_REVERSION"
POWER_HOUR_SLEEVE = "POWER_HOUR_REVERSION"

DEPTH_STRESS_MODES = frozenset({"none", "p50", "p25", "walk"})
FULL_SESSION_MIN_MINUTES = 385


def _is_finite_pos(value: float) -> bool:
    return math.isfinite(value) and value > 0.0


def _ceil_to_cent(value: float) -> float:
    if value <= 0.0:
        return 0.0
    return math.ceil(value * 100.0 - 1e-12) / 100.0


def calculate_regulatory_fees_usd(
    session_date: str,
    sell_notional_usd: float,
    total_shares_both_sides: int,
    sell_order_shares: Sequence[int] = (),
) -> float:
    """Calculate exact Q3/Q4 2026 Alpaca regulatory fees in USD with cent ceilings."""
    if sell_notional_usd < 0.0 or not math.isfinite(sell_notional_usd):
        raise ValueError("sell_notional_usd must be finite and >= 0")
    if total_shares_both_sides < 0:
        raise ValueError("total_shares_both_sides must be >= 0")
    sec_usd = _ceil_to_cent(sell_notional_usd * (SEC_SELL_BPS / 10_000.0))
    cat_usd = _ceil_to_cent(total_shares_both_sides * CAT_PER_SHARE_USD)
    if session_date >= TAF_Q4_EFFECTIVE_DATE:
        taf_usd = 0.0
    else:
        taf_usd = sum(
            min(TAF_PRE_Q4_MAX_ORDER_USD, _ceil_to_cent(int(sh) * TAF_PRE_Q4_PER_SHARE_USD))
            for sh in sell_order_shares
            if sh > 0
        )
    return round(sec_usd + cat_usd + taf_usd, 2)


@dataclass(frozen=True, slots=True)
class ThreeSleeveTwapPolicy:
    """Immutable, validated, hash-bound policy for the three-sleeve TWAP portfolio."""

    schema_version: str = SCHEMA_VERSION
    universe_symbols: tuple[str, ...] = V53_SINGLE_NAME_EQUITIES
    gross_multiplier: float = 1.80
    max_sandbox_gross_usd: float = MAX_SANDBOX_GROSS_USD
    max_symbol_weight: float = MAX_V53_SYMBOL_WEIGHT
    max_sandbox_single_usd: float = MAX_SANDBOX_SINGLE_USD
    pairs_per_side: int = 2
    max_same_direction_per_cluster: int = 2
    twap_slices: int = 5
    atr_lookback_days: int = 10
    atr_floor: float = 0.005
    stop_atr_mult: float = 1.0
    min_stop_bps: float = 150.0
    max_stop_bps: float = 500.0
    daily_halt_bps: float = 300.0
    liquidity_dv_fraction: float = 0.0010
    min_depth_floor_usd: float = 4_000.0
    morning_enabled: bool = True
    morning_decision_minute: int = 2
    morning_exit_minute: int = 113
    morning_min_warmup_days: int = 6
    midday_enabled: bool = True
    midday_decision_minute: int = 120
    midday_exit_minute: int = 265
    midday_lookback_minutes: int = 30
    midday_min_warmup_days: int = 2
    power_hour_enabled: bool = True
    power_hour_entry_lead_minutes: int = 60
    power_hour_exit_lead_minutes: int = 9
    power_hour_min_warmup_days: int = 3
    minimum_full_session_minutes: int = FULL_SESSION_MIN_MINUTES
    prior_volume_lookback_minutes: int = 5

    def __post_init__(self) -> None:
        if self.schema_version != SCHEMA_VERSION:
            raise ValueError(f"Unsupported schema_version: {self.schema_version!r}")
        if len(self.universe_symbols) < 2 or len(set(self.universe_symbols)) != len(self.universe_symbols):
            raise ValueError("universe_symbols must contain at least 2 unique symbols")
        if not _is_finite_pos(self.gross_multiplier):
            raise ValueError("gross_multiplier must be finite and > 0")
        if not _is_finite_pos(self.max_sandbox_gross_usd):
            raise ValueError("max_sandbox_gross_usd must be finite and > 0")
        if not math.isfinite(self.max_symbol_weight) or not (0.0 < self.max_symbol_weight <= 1.0):
            raise ValueError("max_symbol_weight must be in (0, 1]")
        if not _is_finite_pos(self.max_sandbox_single_usd):
            raise ValueError("max_sandbox_single_usd must be finite and > 0")
        if self.pairs_per_side < 1 or 2 * self.pairs_per_side > len(self.universe_symbols):
            raise ValueError("pairs_per_side must satisfy 1 <= 2*pairs_per_side <= len(universe_symbols)")
        if self.max_same_direction_per_cluster < 1:
            raise ValueError("max_same_direction_per_cluster must be >= 1")
        if self.twap_slices < 1 or self.twap_slices > 15:
            raise ValueError("twap_slices must be in [1, 15]")
        if self.atr_lookback_days < 1:
            raise ValueError("atr_lookback_days must be >= 1")
        if not _is_finite_pos(self.atr_floor):
            raise ValueError("atr_floor must be finite and > 0")
        if self.stop_atr_mult <= 0.0 or not math.isfinite(self.stop_atr_mult):
            raise ValueError("stop_atr_mult must be finite and > 0")
        if not (0.0 < self.min_stop_bps <= self.max_stop_bps):
            raise ValueError("min_stop_bps must be > 0 and <= max_stop_bps")
        if self.daily_halt_bps <= 0.0 or not math.isfinite(self.daily_halt_bps):
            raise ValueError("daily_halt_bps must be finite and > 0")
        if self.liquidity_dv_fraction <= 0.0 or not math.isfinite(self.liquidity_dv_fraction):
            raise ValueError("liquidity_dv_fraction must be finite and > 0")
        if self.min_depth_floor_usd < 0.0 or not math.isfinite(self.min_depth_floor_usd):
            raise ValueError("min_depth_floor_usd must be finite and >= 0")
        if self.morning_decision_minute < 1 or self.morning_exit_minute <= self.morning_decision_minute:
            raise ValueError("morning_exit_minute must exceed morning_decision_minute >= 1")
        if self.midday_decision_minute < self.midday_lookback_minutes + 1:
            raise ValueError("midday_decision_minute must exceed midday_lookback_minutes")
        if self.midday_exit_minute <= self.midday_decision_minute:
            raise ValueError("midday_exit_minute must exceed midday_decision_minute")
        if self.midday_lookback_minutes < 1:
            raise ValueError("midday_lookback_minutes must be >= 1")
        if self.power_hour_entry_lead_minutes <= self.power_hour_exit_lead_minutes:
            raise ValueError("power_hour_entry_lead_minutes must exceed power_hour_exit_lead_minutes")
        if self.power_hour_exit_lead_minutes < 1:
            raise ValueError("power_hour_exit_lead_minutes must be >= 1")
        if self.power_hour_exit_lead_minutes < self.twap_slices:
            raise ValueError("power_hour_exit_lead_minutes must be >= twap_slices to finish before close")
        if self.minimum_full_session_minutes < 210:
            raise ValueError("minimum_full_session_minutes must be >= 210")
        if self.prior_volume_lookback_minutes < 1:
            raise ValueError("prior_volume_lookback_minutes must be >= 1")

    def canonical_dict(self) -> dict[str, Any]:
        payload = asdict(self)
        payload["universe_symbols"] = list(self.universe_symbols)
        return payload

    def policy_hash(self) -> str:
        encoded = json.dumps(self.canonical_dict(), sort_keys=True, separators=(",", ":")).encode("utf-8")
        return hashlib.sha256(encoded).hexdigest()


V53_THREE_SLEEVE_TWAP5_POLICY = ThreeSleeveTwapPolicy()
LIKE_RISK_1X_POLICY = replace(V53_THREE_SLEEVE_TWAP5_POLICY, gross_multiplier=1.00)
LIKE_RISK_15X_POLICY = replace(V53_THREE_SLEEVE_TWAP5_POLICY, gross_multiplier=1.50)
ONE_SHOT_TWAP1_CONTROL_POLICY = replace(V53_THREE_SLEEVE_TWAP5_POLICY, twap_slices=1, power_hour_exit_lead_minutes=5)

POLICY_PRESETS: dict[str, ThreeSleeveTwapPolicy] = {
    "v53-twap5-1.8x": V53_THREE_SLEEVE_TWAP5_POLICY,
    "like-risk-1.0x": LIKE_RISK_1X_POLICY,
    "like-risk-1.5x": LIKE_RISK_15X_POLICY,
    "oneshot-twap1-1.8x": ONE_SHOT_TWAP1_CONTROL_POLICY,
}


@dataclass(frozen=True, slots=True)
class ExecutionModelConfig:
    """Execution friction, latency, participation, and stress configuration."""

    slip_bps: float = 2.0
    stop_slip_bps: float = 3.0
    latency_minutes: int = 0
    participation_cap: float = 0.05
    default_equity_usd: float = DEFAULT_EQUITY_USD
    depth_stress_mode: str = "none"
    walk_impact_bps_per_excess_depth: float = 2.0
    include_trade_details: bool = True

    def __post_init__(self) -> None:
        if self.slip_bps < 0.0 or not math.isfinite(self.slip_bps):
            raise ValueError("slip_bps must be finite and >= 0")
        if self.stop_slip_bps < 0.0 or not math.isfinite(self.stop_slip_bps):
            raise ValueError("stop_slip_bps must be finite and >= 0")
        if self.latency_minutes < 0:
            raise ValueError("latency_minutes must be >= 0")
        if not (0.0 < self.participation_cap <= 1.0):
            raise ValueError("participation_cap must be in (0, 1]")
        if not _is_finite_pos(self.default_equity_usd):
            raise ValueError("default_equity_usd must be finite and > 0")
        if self.depth_stress_mode not in DEPTH_STRESS_MODES:
            raise ValueError(f"Unsupported depth_stress_mode: {self.depth_stress_mode!r}")
        if self.walk_impact_bps_per_excess_depth < 0.0 or not math.isfinite(self.walk_impact_bps_per_excess_depth):
            raise ValueError("walk_impact_bps_per_excess_depth must be finite and >= 0")


@dataclass(frozen=True, slots=True)
class Bar1m:
    """One-minute regular-session bar keyed by minute index from 09:30 ET."""

    open: float
    high: float
    low: float
    close: float
    volume: float

    def is_valid(self) -> bool:
        return (
            math.isfinite(self.open)
            and self.open > 0.0
            and math.isfinite(self.high)
            and self.high > 0.0
            and math.isfinite(self.low)
            and self.low > 0.0
            and math.isfinite(self.close)
            and self.close > 0.0
            and math.isfinite(self.volume)
            and self.volume >= 0.0
        )


@dataclass(frozen=True, slots=True)
class SessionTape:
    """Single chronological trading session of aligned IEX and SIP 1m bars."""

    date: str
    opening_equity_usd: float
    session_minutes: int
    iex_bars: Mapping[str, Mapping[int, Bar1m]]
    sip_bars: Mapping[str, Mapping[int, Bar1m]]


@dataclass(frozen=True, slots=True)
class TradeRecord:
    """Complete trade execution record for auditability and quote replay."""

    date: str
    sleeve: str
    symbol: str
    side: int
    decision_minute: int
    entry_start_minute: int
    entry_end_minute: int
    exit_start_minute: int
    exit_end_minute: int
    slices_filled: int
    shares: int
    avg_entry_price: float
    avg_exit_price: float
    entry_notional_usd: float
    stop_distance_bps: float
    stopped_out: bool
    stop_minute: int | None
    gross_pnl_usd: float
    slip_cost_usd: float
    net_before_fees_usd: float


@dataclass(frozen=True, slots=True)
class DailyResult:
    """Daily mark-to-flat portfolio outcome on a single chronological session."""

    date: str
    opening_equity_usd: float
    session_minutes: int
    halted: bool
    trades_count: int
    gross_pnl_usd: float
    slip_cost_usd: float
    fees_usd: float
    net_pnl_usd: float
    sleeve_net_before_fees_usd: dict[str, float]
    trades: tuple[TradeRecord, ...]


@dataclass(frozen=True, slots=True)
class ReplaySummary:
    """Full chronological replay output with daily series and trade ledger."""

    policy_hash: str
    daily_results: tuple[DailyResult, ...]
    total_trades: int
    stopped_trades: int
    halted_days: int
    max_slice_to_depth_ratio: float | None
    mean_gross_utilization_pct: float


def _parse_bars_map(raw: Mapping[str, Any]) -> dict[str, dict[int, Bar1m]]:
    out: dict[str, dict[int, Bar1m]] = {}
    for sym, minute_map in raw.items():
        parsed: dict[int, Bar1m] = {}
        for k, vals in minute_map.items():
            if len(vals) != 5:
                continue
            bar = Bar1m(float(vals[0]), float(vals[1]), float(vals[2]), float(vals[3]), float(vals[4]))
            if bar.is_valid():
                parsed[int(k)] = bar
        out[sym] = parsed
    return out


def scheduled_nyse_session_minutes(date_str: str) -> int:
    """Return scheduled NYSE regular session duration independently of bar coverage.

    Early-close sessions (13:00 ET, 210 minutes) cover the Friday after Thanksgiving
    (4th Thursday of November), July 3 when July 4 falls Tue-Fri, and December 24
    on weekdays. All other trading dates return 390 minutes.
    """
    d = calendar_date.fromisoformat(date_str)
    wd = d.weekday()  # Mon=0 .. Fri=4
    if d.month == 11 and wd == 4 and 23 <= d.day <= 29:
        return 210
    if d.month == 7 and d.day == 3 and wd in (0, 1, 2, 3):
        return 210
    if d.month == 12 and d.day == 24 and wd in (0, 1, 2, 3, 4):
        return 210
    return 390


def load_jevdata_tapes(
    data_dir: str | Path,
    default_equity_usd: float = DEFAULT_EQUITY_USD,
) -> list[SessionTape]:
    """Load chronological SessionTape objects from ``iex/`` and ``sip/``.

    Works on fresh unseen bar-only directories without ``sessions.json``,
    ``paper.json``, or ``signals.json``. When ``sessions.json`` is present, uses
    its session list and fixed opening equity.
    """
    root = Path(data_dir)
    iex_dir = root / "iex"
    sip_dir = root / "sip"
    if not iex_dir.is_dir() or not sip_dir.is_dir():
        raise FileNotFoundError(f"Expected iex/ and sip/ directories under {root}")

    sessions_path = root / "sessions.json"
    if sessions_path.is_file():
        sessions_raw = json.loads(sessions_path.read_text(encoding="utf-8"))
        dates = sorted(sessions_raw.keys())
        equity_by_date = {
            d: float(sessions_raw[d][0])
            if isinstance(sessions_raw[d], list) and sessions_raw[d]
            else default_equity_usd
            for d in dates
        }
    else:
        dates = sorted(p.stem for p in sip_dir.glob("*.json"))
        equity_by_date = {d: float(default_equity_usd) for d in dates}

    tapes: list[SessionTape] = []
    for d in dates:
        iex_path = iex_dir / f"{d}.json"
        sip_path = sip_dir / f"{d}.json"
        if not iex_path.is_file() or not sip_path.is_file():
            raise FileNotFoundError(f"Missing bar file for {d}: {iex_path} / {sip_path}")
        iex_bars = _parse_bars_map(json.loads(iex_path.read_text(encoding="utf-8")))
        sip_bars = _parse_bars_map(json.loads(sip_path.read_text(encoding="utf-8")))
        sess_mins = scheduled_nyse_session_minutes(d)
        tapes.append(
            SessionTape(
                date=d,
                opening_equity_usd=equity_by_date[d],
                session_minutes=sess_mins,
                iex_bars=iex_bars,
                sip_bars=sip_bars,
            )
        )
    return tapes


def build_empirical_depth_tables(
    data_dir: str | Path,
    tapes: Sequence[SessionTape],
    symbols: Sequence[str] = V53_SINGLE_NAME_EQUITIES,
    min_depth_floor_usd: float = 4_000.0,
) -> tuple[dict[str, float], dict[str, float]]:
    """Build P50 and P25 top-of-book displayed depth tables from ``signals.json``.

    Symbols with fewer than 10 quote samples fall back to a labeled proxy using
    the median (P50 depth / 1m SIP dollar volume) ratio across well-sampled
    single names. Only used for stress testing, never as a causal trading input.
    """
    sig_path = Path(data_dir) / "signals.json"
    if not sig_path.is_file():
        return {}, {}
    sigs = json.loads(sig_path.read_text(encoding="utf-8"))
    samples: dict[str, list[float]] = {s: [] for s in symbols}
    for row in sigs:
        if len(row) <= 20:
            continue
        sym = row[2]
        quotes = row[20]
        if sym not in samples or not quotes or len(quotes) < 2 or not quotes[1]:
            continue
        _, bid, ask, bsz, asz = quotes[1]
        if bid > 0.0 and ask > 0.0 and bsz > 0 and asz > 0:
            samples[sym].append(min(float(bsz), float(asz)) * 0.5 * (float(bid) + float(ask)))

    med_1m_dv: dict[str, float] = {}
    for sym in symbols:
        dvs: list[float] = []
        for tape in tapes:
            smap = tape.sip_bars.get(sym, {})
            for bar in smap.values():
                if bar.close > 0.0 and bar.volume > 0.0:
                    dvs.append(bar.close * bar.volume)
        med_1m_dv[sym] = statistics.median(dvs) if dvs else 0.0

    ratios: list[float] = []
    for sym in symbols:
        if len(samples[sym]) >= 10 and med_1m_dv[sym] > 0.0:
            ratios.append(statistics.median(samples[sym]) / med_1m_dv[sym])
    if not ratios:
        return {}, {}
    proxy_ratio = statistics.median(ratios)

    def _pct(vals: Sequence[float], q: float) -> float:
        svals = sorted(vals)
        pos = (len(svals) - 1) * q
        lo = math.floor(pos)
        hi = math.ceil(pos)
        if lo == hi:
            return svals[lo]
        frac = pos - lo
        return svals[lo] * (1.0 - frac) + svals[hi] * frac

    p50: dict[str, float] = {}
    p25: dict[str, float] = {}
    for sym in symbols:
        if len(samples[sym]) >= 10:
            p50[sym] = _pct(samples[sym], 0.50)
            p25[sym] = _pct(samples[sym], 0.25)
        else:
            est = max(min_depth_floor_usd, proxy_ratio * med_1m_dv[sym])
            p50[sym] = est
            p25[sym] = 0.60 * est
    return p50, p25


def _iex_close_at_or_before(bars: Mapping[int, Bar1m], minute: int) -> float | None:
    """Strictly causal IEX close at or before ``minute`` (never reads > minute)."""
    bar = bars.get(minute)
    if bar is not None:
        return bar.close
    best_m = -1
    best_c: float | None = None
    for m, b in bars.items():
        if m <= minute and m > best_m:
            best_m = m
            best_c = b.close
    return best_c


def _iex_open_at_zero(bars: Mapping[int, Bar1m]) -> float | None:
    bar = bars.get(0)
    if bar is not None:
        return bar.open
    return None


def _prior_sip_volume(bars: Mapping[int, Bar1m], decision_minute: int, lookback_minutes: int) -> float:
    """Sum SIP share volume strictly before ``decision_minute``."""
    start = max(0, decision_minute - lookback_minutes)
    total = 0.0
    for m in range(start, decision_minute):
        bar = bars.get(m)
        if bar is not None and bar.volume > 0.0:
            total += bar.volume
    return total


def _cross_sectional_zscore(raw: Mapping[str, float]) -> dict[str, float]:
    if not raw:
        return {}
    vals = list(raw.values())
    mean = sum(vals) / len(vals)
    var = sum((v - mean) ** 2 for v in vals) / len(vals)
    std = math.sqrt(var)
    if not math.isfinite(std) or std < 1e-12:
        return {k: 0.0 for k in raw}
    return {k: (v - mean) / std for k, v in raw.items()}


class _CausalMarketHistory:
    """Stores strictly completed prior-session statistics only."""

    def __init__(self, symbols: Sequence[str], atr_lookback: int, atr_floor: float) -> None:
        self._symbols = tuple(symbols)
        self._atr_lookback = atr_lookback
        self._atr_floor = atr_floor
        self._closes: list[dict[str, float | None]] = []
        self._ranges: list[dict[str, float | None]] = []
        self._med_dvs: list[dict[str, float | None]] = []

    @property
    def completed_sessions(self) -> int:
        return len(self._closes)

    def close_lag(self, sym: str, lag: int) -> float | None:
        """Return close from ``lag`` sessions ago (lag=1 is yesterday)."""
        idx = len(self._closes) - lag
        if idx < 0 or idx >= len(self._closes):
            return None
        return self._closes[idx].get(sym)

    def atr(self, sym: str) -> float | None:
        window = self._ranges[-self._atr_lookback :]
        vals = [r[sym] for r in window if sym in r and r[sym] is not None]
        if not vals:
            return None
        return max(self._atr_floor, sum(vals) / len(vals))

    def trailing_median_1m_dv(self, sym: str) -> float | None:
        window = self._med_dvs[-self._atr_lookback :]
        vals = [d[sym] for d in window if sym in d and d[sym] is not None]
        if not vals:
            return None
        return float(statistics.median(vals))

    def record_completed_session(self, tape: SessionTape) -> None:
        c_row: dict[str, float | None] = {}
        r_row: dict[str, float | None] = {}
        dv_row: dict[str, float | None] = {}
        sess_len = tape.session_minutes
        for sym in self._symbols:
            imap = tape.iex_bars.get(sym, {})
            c_row[sym] = _iex_close_at_or_before(imap, sess_len - 1) if sess_len > 0 else None
            op0 = _iex_open_at_zero(imap)
            if op0 is not None and op0 > 0.0:
                his = [b.high for m, b in imap.items() if 0 <= m < sess_len]
                los = [b.low for m, b in imap.items() if 0 <= m < sess_len]
                if his and los:
                    r_row[sym] = (max(his) - min(los)) / op0
                else:
                    r_row[sym] = None
            else:
                r_row[sym] = None

            smap = tape.sip_bars.get(sym, {})
            dvs = [b.close * b.volume for m, b in smap.items() if 0 <= m < sess_len and b.volume >= 0.0]
            dv_row[sym] = float(statistics.median(dvs)) if dvs else None

        self._closes.append(c_row)
        self._ranges.append(r_row)
        self._med_dvs.append(dv_row)


def _score_morning_flow_reversion(
    tape: SessionTape,
    history: _CausalMarketHistory,
    symbols: Sequence[str],
    decision_minute: int,
) -> dict[str, float]:
    """2d+open momentum minus skip-1d weekly 5d reversion, cross-sectionally z-scored."""
    st_raw: dict[str, float] = {}
    mt_raw: dict[str, float] = {}
    for sym in symbols:
        imap = tape.iex_bars.get(sym, {})
        px = _iex_close_at_or_before(imap, decision_minute - 1)
        c2 = history.close_lag(sym, 2)
        c6 = history.close_lag(sym, 6)
        atr = history.atr(sym)
        if px is None or c2 is None or c6 is None or atr is None or c2 <= 0.0 or c6 <= 0.0:
            continue
        st_raw[sym] = (px / c2 - 1.0) / atr
        mt_raw[sym] = (c2 / c6 - 1.0) / atr
    if not st_raw:
        return {}
    st_z = _cross_sectional_zscore(st_raw)
    mt_z = _cross_sectional_zscore(mt_raw)
    return {sym: st_z[sym] - mt_z[sym] for sym in st_raw}


def _score_midday_eu_close_reversion(
    tape: SessionTape,
    history: _CausalMarketHistory,
    symbols: Sequence[str],
    decision_minute: int,
    lookback_minutes: int,
) -> dict[str, float]:
    """Negative ATR-normalized trailing lookback return ending at decision_minute - 1."""
    scores: dict[str, float] = {}
    for sym in symbols:
        imap = tape.iex_bars.get(sym, {})
        px_now = _iex_close_at_or_before(imap, decision_minute - 1)
        px_prev = _iex_close_at_or_before(imap, decision_minute - 1 - lookback_minutes)
        atr = history.atr(sym)
        if px_now is None or px_prev is None or atr is None or px_prev <= 0.0:
            continue
        scores[sym] = -(px_now / px_prev - 1.0) / atr
    return scores


def _score_power_hour_reversion(
    tape: SessionTape,
    history: _CausalMarketHistory,
    symbols: Sequence[str],
    decision_minute: int,
) -> dict[str, float]:
    """Negative ATR-normalized v4 multi-horizon composite (0.4*prev1 + 0.3*prev2 + 0.3*open)."""
    scores: dict[str, float] = {}
    for sym in symbols:
        imap = tape.iex_bars.get(sym, {})
        px = _iex_close_at_or_before(imap, decision_minute - 1)
        op0 = _iex_open_at_zero(imap)
        c1 = history.close_lag(sym, 1)
        c2 = history.close_lag(sym, 2)
        atr = history.atr(sym)
        if px is None or op0 is None or c1 is None or c2 is None or atr is None:
            continue
        if op0 <= 0.0 or c1 <= 0.0 or c2 <= 0.0:
            continue
        comp = 0.4 * (px / c1 - 1.0) + 0.3 * (px / c2 - 1.0) + 0.3 * (px / op0 - 1.0)
        scores[sym] = -comp / atr
    return scores


def select_cluster_capped_pairs(
    candidates: Sequence[tuple[str, float, float, float]],
    pairs_per_side: int,
    max_same_direction_per_cluster: int,
) -> tuple[list[tuple[str, float, float, float]], list[tuple[str, float, float, float]]]:
    """Select top ``pairs_per_side`` longs and bottom shorts respecting cluster caps."""
    if len(candidates) < 2 * pairs_per_side:
        return [], []
    ordered = sorted(candidates, key=lambda x: (-x[1], x[0]))
    longs: list[tuple[str, float, float, float]] = []
    shorts: list[tuple[str, float, float, float]] = []
    used: set[str] = set()
    cluster_long: dict[str, int] = {}
    cluster_short: dict[str, int] = {}
    for item in ordered:
        sym = item[0]
        cl = V53_CLUSTERS.get(sym, "OTHER")
        if cluster_long.get(cl, 0) >= max_same_direction_per_cluster:
            continue
        longs.append(item)
        used.add(sym)
        cluster_long[cl] = cluster_long.get(cl, 0) + 1
        if len(longs) == pairs_per_side:
            break
    for item in reversed(ordered):
        sym = item[0]
        if sym in used:
            continue
        cl = V53_CLUSTERS.get(sym, "OTHER")
        if cluster_short.get(cl, 0) >= max_same_direction_per_cluster:
            continue
        shorts.append(item)
        used.add(sym)
        cluster_short[cl] = cluster_short.get(cl, 0) + 1
        if len(shorts) == pairs_per_side:
            break
    if len(longs) < pairs_per_side or len(shorts) < pairs_per_side:
        return [], []
    return longs, shorts


def allocate_side_waterfill(
    symbols: Sequence[str],
    atrs: Mapping[str, float],
    trailing_dvs: Mapping[str, float | None],
    side_target_usd: float,
    equity_usd: float,
    policy: ThreeSleeveTwapPolicy,
    *,
    extra_caps_usd: Mapping[str, float] | None = None,
) -> dict[str, float]:
    """Inverse-ATR risk-parity allocation with causal liquidity-depth waterfilling."""
    if not symbols or side_target_usd <= 0.0:
        return {}
    raw = {s: 1.0 / max(policy.atr_floor, atrs[s]) for s in symbols}
    raw_sum = sum(raw.values())
    weights = {s: (raw[s] / raw_sum) * side_target_usd for s in symbols}
    single_cap = min(policy.max_sandbox_single_usd, equity_usd * policy.max_symbol_weight)
    caps: dict[str, float] = {}
    for s in symbols:
        tdv = trailing_dvs.get(s)
        base_dv_cap = (
            max(policy.min_depth_floor_usd, policy.liquidity_dv_fraction * tdv)
            if tdv is not None and math.isfinite(tdv)
            else max(policy.min_depth_floor_usd, 10_000.0)
        )
        sym_cap = min(single_cap, base_dv_cap * policy.twap_slices)
        if extra_caps_usd is not None and s in extra_caps_usd:
            sym_cap = min(sym_cap, max(0.0, extra_caps_usd[s]))
        caps[s] = sym_cap

    weights = {s: 0.0 for s in symbols}
    remaining = min(side_target_usd, sum(caps.values()))
    while remaining > 1e-6:
        uncapped = [s for s in symbols if weights[s] < caps[s] - 1e-6]
        if not uncapped:
            break
        u_raw = sum(raw[s] for s in uncapped)
        if u_raw <= 0.0:
            break
        allocated_this_round = 0.0
        for s in uncapped:
            add = remaining * (raw[s] / u_raw)
            take = min(caps[s] - weights[s], add)
            weights[s] += take
            allocated_this_round += take
        if allocated_this_round <= 1e-9:
            break
        remaining -= allocated_this_round
    return weights


def _split_shares(total_shares: int, slices: int) -> list[int]:
    base, rem = divmod(total_shares, slices)
    return [base + (1 if idx < rem else 0) for idx in range(slices)]


def _first_valid_sip_bar(
    bars: Mapping[int, Bar1m],
    start_minute: int,
    session_minutes: int,
) -> tuple[int, Bar1m] | None:
    """Return first valid SIP bar at or after ``start_minute`` through session end."""
    for m in range(start_minute, session_minutes):
        bar = bars.get(m)
        if bar is not None and bar.is_valid():
            return m, bar
    return None


@dataclass(slots=True)
class _ActiveLegState:
    symbol: str
    side: int
    target_notional_usd: float
    ref_price: float
    prior_5m_vol: float
    stop_dist: float
    slice_shares: list[int]
    sip_bars: Mapping[int, Bar1m]
    exit_slices: list[int] | None = None
    exit_slice_idx: int = 0
    pos_shares: int = 0
    total_entry_filled: int = 0
    entry_cost_raw: float = 0.0
    entry_cost_fill: float = 0.0
    exit_cost_fill: float = 0.0
    slices_filled: int = 0
    entry_end_minute: int = 0
    exit_start_actual: int = 0
    exit_end_actual: int = 0
    first_exit_set: bool = False
    stopped_out: bool = False
    stop_minute: int | None = None
    liquidating: bool = False
    liquidating_from: int = 0
    gross_pnl_usd: float = 0.0
    slip_cost_usd: float = 0.0
    sell_notional_usd: float = 0.0
    total_shares_both: int = 0
    sell_order_shares: list[int] | None = None
    max_slice_ratio: float | None = None
    last_bar: Bar1m | None = None
    done: bool = False


def _execute_sleeve_twap(
    *,
    date_str: str,
    sleeve_name: str,
    leg_specs: Sequence[tuple[int, str, float, float, float, float, Mapping[int, Bar1m]]],
    decision_minute: int,
    entry_start_minute: int,
    exit_start_minute: int,
    session_minutes: int,
    realized_day_net_before_fees: float,
    equity_usd: float,
    policy: ThreeSleeveTwapPolicy,
    config: ExecutionModelConfig,
    active_depth_table: Mapping[str, float] | None = None,
    walk_ref_depth_table: Mapping[str, float] | None,
) -> tuple[list[TradeRecord], float, int, list[int], float | None, bool]:
    """Simulate all legs of a sleeve synchronously minute-by-minute.

    Each entry in ``leg_specs`` is
    ``(side, symbol, target_notional_usd, ref_price, prior_5m_vol, atr_value, sip_bars)``.
    Participation and optional depth caps must already be applied to
    ``target_notional_usd`` prior to long/short dollar-neutral matching.
    """
    legs: list[_ActiveLegState] = []
    for side, sym, target_n, ref_px, pv, atr_val, sip_bars in leg_specs:
        max_vol_shares = int(config.participation_cap * pv * (policy.twap_slices / 5.0))
        total_target_shares = min(int(target_n // ref_px), max_vol_shares)
        if total_target_shares <= 0:
            continue
        stop_dist = min(
            policy.max_stop_bps / 10_000.0,
            max(policy.min_stop_bps / 10_000.0, policy.stop_atr_mult * atr_val),
        )
        legs.append(
            _ActiveLegState(
                symbol=sym,
                side=side,
                target_notional_usd=target_n,
                ref_price=ref_px,
                prior_5m_vol=pv,
                stop_dist=stop_dist,
                slice_shares=_split_shares(total_target_shares, policy.twap_slices),
                sip_bars=sip_bars,
                entry_end_minute=entry_start_minute,
                exit_start_actual=exit_start_minute,
                exit_end_actual=exit_start_minute,
                sell_order_shares=[],
            )
        )
    if not legs:
        return [], 0.0, 0, [], None, False

    def _effective_slip(sym: str, notional_slice: float, base_bps: float | None = None) -> float:
        slip = config.slip_bps if base_bps is None else base_bps
        if config.depth_stress_mode == "walk" and walk_ref_depth_table and sym in walk_ref_depth_table:
            ref_d = walk_ref_depth_table[sym]
            if ref_d > 0.0:
                excess = max(0.0, notional_slice / ref_d - 1.0)
                return slip + config.walk_impact_bps_per_excess_depth * excess
        return slip

    def _record_slice_ratio(sym: str, slice_notional: float) -> None:
        nonlocal max_slice_ratio
        if walk_ref_depth_table and sym in walk_ref_depth_table:
            ref_d = walk_ref_depth_table[sym]
            if ref_d > 0.0:
                ratio = slice_notional / ref_d
                max_slice_ratio = ratio if max_slice_ratio is None else max(max_slice_ratio, ratio)

    def _close_protective(leg: _ActiveLegState, raw_px: float, minute: int) -> None:
        sh_out = leg.pos_shares
        if (
            sh_out > 0
            and config.depth_stress_mode in ("p50", "p25")
            and active_depth_table
            and leg.symbol in active_depth_table
        ):
            max_depth_sh = int(active_depth_table[leg.symbol] // raw_px) if raw_px > 0.0 else 0
            sh_out = min(sh_out, max_depth_sh)
        if sh_out > 0:
            slice_notional = sh_out * raw_px
            _record_slice_ratio(leg.symbol, slice_notional)
            eff_slip = _effective_slip(leg.symbol, slice_notional, base_bps=config.stop_slip_bps)
            _close_shares(leg, sh_out, raw_px, eff_slip, minute)
        if leg.pos_shares > 0:
            leg.liquidating = True
            leg.liquidating_from = max(leg.liquidating_from, minute + 1)

    def _close_shares(leg: _ActiveLegState, sh_out: int, raw_px: float, slip_bps: float, minute: int) -> None:
        raw_avg_ep = leg.entry_cost_raw / leg.total_entry_filled
        fill_exit = raw_px * (1.0 - leg.side * slip_bps / 10_000.0)
        leg.gross_pnl_usd += leg.side * (raw_px - raw_avg_ep) * sh_out
        leg.slip_cost_usd += abs(raw_px - fill_exit) * sh_out
        leg.exit_cost_fill += fill_exit * sh_out
        if not leg.first_exit_set:
            leg.exit_start_actual = minute
            leg.first_exit_set = True
        leg.exit_end_actual = minute
        if leg.side == 1:
            leg.sell_notional_usd += fill_exit * sh_out
            assert leg.sell_order_shares is not None
            leg.sell_order_shares.append(sh_out)
        leg.total_shares_both += sh_out
        leg.pos_shares -= sh_out
        if leg.pos_shares == 0:
            leg.done = True

    halt_threshold = -equity_usd * (policy.daily_halt_bps / 10_000.0)
    halted = False
    max_slice_ratio: float | None = None

    def _check_and_handle_halt(minute: int, field: str) -> bool:
        if not any(leg.pos_shares > 0 for leg in legs):
            return False
        mtm_net = realized_day_net_before_fees
        for leg in legs:
            mtm_net += leg.gross_pnl_usd - leg.slip_cost_usd
            if leg.pos_shares > 0:
                mark_bar = leg.sip_bars.get(minute)
                if mark_bar is not None and mark_bar.is_valid():
                    mark_px = mark_bar.open if field == "open" else mark_bar.close
                elif leg.last_bar is not None:
                    mark_px = leg.last_bar.close
                else:
                    continue
                raw_avg_ep = leg.entry_cost_raw / leg.total_entry_filled
                mtm_net += leg.side * (mark_px - raw_avg_ep) * leg.pos_shares
        if mtm_net > halt_threshold:
            return False
        for leg in legs:
            if leg.pos_shares <= 0:
                leg.done = True
                continue
            cur_bar = leg.sip_bars.get(minute)
            if cur_bar is not None and cur_bar.is_valid():
                liq_px = cur_bar.open if field == "open" else cur_bar.close
                _close_protective(leg, liq_px, minute)
            else:
                resolved = _first_valid_sip_bar(leg.sip_bars, minute, session_minutes)
                if resolved is None:
                    raise ValueError(
                        f"Unavailable halt exit bar for {leg.symbol} on {date_str} at/after minute {minute}"
                    )
                actual_m, rbar = resolved
                _close_protective(leg, rbar.open, actual_m)
        return True

    for m in range(entry_start_minute, session_minutes):
        if all(leg.done for leg in legs):
            break

        # Pass 1: refresh bars and check existing position stops at open BEFORE adding new slices
        active_bars: dict[int, Bar1m] = {}
        for idx, leg in enumerate(legs):
            if leg.done:
                continue
            bar = leg.sip_bars.get(m)
            if bar is None or not bar.is_valid():
                if not halted and m >= entry_start_minute + policy.twap_slices - 1 and leg.total_entry_filled == 0:
                    raise ValueError(
                        f"Unavailable entry bars for {leg.symbol} on {date_str} "
                        f"during minutes {entry_start_minute}..{m}"
                    )
                continue
            leg.last_bar = bar
            active_bars[idx] = bar
            op = bar.open
            if leg.pos_shares > 0:
                if leg.liquidating:
                    if m >= leg.liquidating_from:
                        _close_protective(leg, op, m)
                    continue
                avg_fill_ep = leg.entry_cost_fill / leg.total_entry_filled
                stop_px = avg_fill_ep * (1.0 - leg.side * leg.stop_dist)
                gap_hit = (op <= stop_px) if leg.side == 1 else (op >= stop_px)
                if gap_hit:
                    _close_protective(leg, op, m)
                    leg.stopped_out = True
                    leg.stop_minute = m

        # Contemporaneous portfolio halt check at bar open before adding new entry slices
        if not halted and _check_and_handle_halt(m, "open"):
            halted = True
            if all(leg.done for leg in legs):
                break
            continue

        # Pass 2: execute scheduled entry/exit TWAP slices and intrabar protective stops
        for idx, leg in enumerate(legs):
            if leg.done or leg.liquidating or halted or idx not in active_bars:
                continue
            bar = active_bars[idx]
            op = bar.open

            # Scheduled entry TWAP slice
            if (
                not halted
                and not leg.stopped_out
                and (m - entry_start_minute) < policy.twap_slices
                and m < exit_start_minute
            ):
                add_sh = leg.slice_shares[m - entry_start_minute]
                if add_sh > 0:
                    remaining_budget = max(0.0, leg.target_notional_usd - max(leg.entry_cost_raw, leg.entry_cost_fill))
                    prelim_slip = _effective_slip(leg.symbol, add_sh * op)
                    unit_notional = op * (1.0 + max(0.0, leg.side * prelim_slip / 10_000.0))
                    max_budget_sh = int(remaining_budget // unit_notional) if unit_notional > 0.0 else 0
                    add_sh = min(add_sh, max_budget_sh)
                if (
                    add_sh > 0
                    and config.depth_stress_mode in ("p50", "p25")
                    and active_depth_table
                    and leg.symbol in active_depth_table
                ):
                    max_depth_sh = int(active_depth_table[leg.symbol] // op) if op > 0.0 else 0
                    add_sh = min(add_sh, max_depth_sh)
                if add_sh > 0:
                    slice_notional = add_sh * op
                    if walk_ref_depth_table and leg.symbol in walk_ref_depth_table:
                        ref_d = walk_ref_depth_table[leg.symbol]
                        if ref_d > 0.0:
                            ratio = slice_notional / ref_d
                            max_slice_ratio = ratio if max_slice_ratio is None else max(max_slice_ratio, ratio)
                    eff_slip = _effective_slip(leg.symbol, slice_notional)
                    fill_px = op * (1.0 + leg.side * eff_slip / 10_000.0)
                    leg.entry_cost_raw += op * add_sh
                    leg.entry_cost_fill += fill_px * add_sh
                    leg.slip_cost_usd += abs(fill_px - op) * add_sh
                    leg.pos_shares += add_sh
                    leg.total_entry_filled += add_sh
                    leg.slices_filled += 1
                    leg.entry_end_minute = m
                    if leg.side == -1:
                        leg.sell_notional_usd += fill_px * add_sh
                        assert leg.sell_order_shares is not None
                        leg.sell_order_shares.append(add_sh)
                    leg.total_shares_both += add_sh

            if leg.total_entry_filled == 0 and m >= entry_start_minute + policy.twap_slices - 1:
                if not halted:
                    raise ValueError(
                        f"Unavailable entry bars for {leg.symbol} on {date_str} "
                        f"during minutes {entry_start_minute}..{m}"
                    )
                leg.done = True
                continue

            # Scheduled exit TWAP slice (existing open-gap stops already checked in Pass 1)
            if leg.pos_shares > 0 and m >= exit_start_minute:
                if leg.exit_slices is None:
                    leg.exit_slices = _split_shares(leg.pos_shares, policy.twap_slices)
                sh_out = 0
                if leg.exit_slice_idx < policy.twap_slices and m >= exit_start_minute + leg.exit_slice_idx:
                    sh_out = min(leg.pos_shares, leg.exit_slices[leg.exit_slice_idx])
                    leg.exit_slice_idx += 1
                    while leg.exit_slice_idx < policy.twap_slices and leg.exit_slices[leg.exit_slice_idx] == 0:
                        leg.exit_slice_idx += 1
                    # Once the final scheduled slice index is reached, drain remaining residual shares
                    if leg.exit_slice_idx >= policy.twap_slices:
                        sh_out = leg.pos_shares
                elif leg.exit_slice_idx >= policy.twap_slices:
                    # Continue unwinding any depth-capped residual on subsequent minutes
                    sh_out = leg.pos_shares
                if (
                    sh_out > 0
                    and config.depth_stress_mode in ("p50", "p25")
                    and active_depth_table
                    and leg.symbol in active_depth_table
                ):
                    max_depth_sh = int(active_depth_table[leg.symbol] // op) if op > 0.0 else 0
                    sh_out = min(sh_out, max_depth_sh)
                if sh_out > 0:
                    slice_notional = sh_out * op
                    if walk_ref_depth_table and leg.symbol in walk_ref_depth_table:
                        ref_d = walk_ref_depth_table[leg.symbol]
                        if ref_d > 0.0:
                            ratio = slice_notional / ref_d
                            max_slice_ratio = ratio if max_slice_ratio is None else max(max_slice_ratio, ratio)
                    eff_slip = _effective_slip(leg.symbol, slice_notional)
                    _close_shares(leg, sh_out, op, eff_slip, m)

            # Intrabar protective stop remains active on ALL remaining shares through the final exit slice
            if leg.pos_shares > 0:
                avg_fill_ep = leg.entry_cost_fill / leg.total_entry_filled
                stop_px = avg_fill_ep * (1.0 - leg.side * leg.stop_dist)
                hit = (bar.low <= stop_px) if leg.side == 1 else (bar.high >= stop_px)
                if hit:
                    raw_exit = min(stop_px, op) if leg.side == 1 else max(stop_px, op)
                    _close_protective(leg, raw_exit, m)
                    leg.stopped_out = True
                    leg.stop_minute = m

        # Contemporaneous portfolio halt check at bar close
        if not halted and _check_and_handle_halt(m, "close"):
            halted = True
            if all(leg.done for leg in legs):
                break

    # Fail closed if any leg could not exit by session end (never fabricate historical fills)
    for leg in legs:
        if leg.pos_shares > 0:
            raise ValueError(f"Unavailable exit bar for {leg.symbol} on {date_str} at/after minute {exit_start_minute}")

    trades: list[TradeRecord] = []
    sell_notional_total = 0.0
    total_shares_both = 0
    sell_order_shares: list[int] = []
    for leg in legs:
        if leg.total_entry_filled == 0:
            continue
        net_before_fees = leg.gross_pnl_usd - leg.slip_cost_usd
        avg_entry_price = leg.entry_cost_fill / leg.total_entry_filled
        avg_exit_price = leg.exit_cost_fill / leg.total_entry_filled
        trades.append(
            TradeRecord(
                date=date_str,
                sleeve=sleeve_name,
                symbol=leg.symbol,
                side=leg.side,
                decision_minute=decision_minute,
                entry_start_minute=entry_start_minute,
                entry_end_minute=leg.entry_end_minute,
                exit_start_minute=leg.exit_start_actual,
                exit_end_minute=leg.exit_end_actual,
                slices_filled=leg.slices_filled,
                shares=leg.total_entry_filled,
                avg_entry_price=round(avg_entry_price, 6),
                avg_exit_price=round(avg_exit_price, 6),
                entry_notional_usd=round(leg.entry_cost_fill, 2),
                stop_distance_bps=round(leg.stop_dist * 10_000.0, 2),
                stopped_out=leg.stopped_out,
                stop_minute=leg.stop_minute,
                gross_pnl_usd=round(leg.gross_pnl_usd, 4),
                slip_cost_usd=round(leg.slip_cost_usd, 4),
                net_before_fees_usd=round(net_before_fees, 4),
            )
        )
        sell_notional_total += leg.sell_notional_usd
        total_shares_both += leg.total_shares_both
        assert leg.sell_order_shares is not None
        sell_order_shares.extend(leg.sell_order_shares)
    return trades, sell_notional_total, total_shares_both, sell_order_shares, max_slice_ratio, halted


def _sleeve_schedule(
    session_minutes: int,
    completed_sessions: int,
    policy: ThreeSleeveTwapPolicy,
) -> list[tuple[str, int, int]]:
    schedule: list[tuple[str, int, int]] = []
    if policy.morning_enabled and completed_sessions >= policy.morning_min_warmup_days:
        schedule.append((MORNING_SLEEVE, policy.morning_decision_minute, policy.morning_exit_minute))
    if (
        policy.midday_enabled
        and session_minutes >= policy.minimum_full_session_minutes
        and completed_sessions >= policy.midday_min_warmup_days
    ):
        schedule.append((MIDDAY_SLEEVE, policy.midday_decision_minute, policy.midday_exit_minute))
    if (
        policy.power_hour_enabled
        and session_minutes >= policy.minimum_full_session_minutes
        and completed_sessions >= policy.power_hour_min_warmup_days
    ):
        md = session_minutes - policy.power_hour_entry_lead_minutes
        mx = session_minutes - policy.power_hour_exit_lead_minutes
        schedule.append((POWER_HOUR_SLEEVE, md, mx))
    return schedule


def run_replay(
    tapes: Sequence[SessionTape],
    policy: ThreeSleeveTwapPolicy = V53_THREE_SLEEVE_TWAP5_POLICY,
    config: ExecutionModelConfig | None = None,
    *,
    allowed_symbols: Sequence[str] | None = None,
    p50_depth_table: Mapping[str, float] | None = None,
    p25_depth_table: Mapping[str, float] | None = None,
) -> ReplaySummary:
    """Run a strict chronological zero-lookahead replay over ``tapes``."""
    cfg = config if config is not None else ExecutionModelConfig()
    universe = tuple(allowed_symbols) if allowed_symbols is not None else policy.universe_symbols
    history = _CausalMarketHistory(universe, policy.atr_lookback_days, policy.atr_floor)
    active_depth_table = (
        p50_depth_table
        if cfg.depth_stress_mode == "p50"
        else p25_depth_table
        if cfg.depth_stress_mode == "p25"
        else None
    )

    daily_results: list[DailyResult] = []
    total_trades = 0
    stopped_trades = 0
    halted_days = 0
    max_slice_ratio: float | None = None
    gross_utils: list[float] = []

    for tape in tapes:
        equity = tape.opening_equity_usd if _is_finite_pos(tape.opening_equity_usd) else cfg.default_equity_usd
        sess_mins = tape.session_minutes
        day_trades: list[TradeRecord] = []
        sleeve_nets: dict[str, float] = {
            MORNING_SLEEVE: 0.0,
            MIDDAY_SLEEVE: 0.0,
            POWER_HOUR_SLEEVE: 0.0,
        }
        day_gross = 0.0
        day_slip = 0.0
        day_net_before_fees = 0.0
        sell_notional = 0.0
        total_shares_both = 0
        sell_order_shares: list[int] = []
        halted = False
        next_available_minute = 0

        for sleeve_name, md, mx in _sleeve_schedule(sess_mins, history.completed_sessions, policy):
            if halted:
                break
            entry_start = md + cfg.latency_minutes
            if md < next_available_minute or entry_start < next_available_minute:
                continue
            if md < 1 or mx <= entry_start + policy.twap_slices - 1 or mx + policy.twap_slices - 1 >= sess_mins:
                continue
            if sleeve_name == MORNING_SLEEVE:
                scores = _score_morning_flow_reversion(tape, history, universe, md)
            elif sleeve_name == MIDDAY_SLEEVE:
                scores = _score_midday_eu_close_reversion(tape, history, universe, md, policy.midday_lookback_minutes)
            else:
                scores = _score_power_hour_reversion(tape, history, universe, md)

            cands: list[tuple[str, float, float, float]] = []
            for sym in universe:
                sc = scores.get(sym)
                atr = history.atr(sym)
                ref_px = _iex_close_at_or_before(tape.iex_bars.get(sym, {}), md - 1)
                pv = _prior_sip_volume(tape.sip_bars.get(sym, {}), md, policy.prior_volume_lookback_minutes)
                if sc is None or atr is None or ref_px is None or not math.isfinite(sc) or ref_px <= 0.0 or pv <= 0.0:
                    continue
                cands.append((sym, sc, ref_px, pv))

            longs, shorts = select_cluster_capped_pairs(
                cands,
                policy.pairs_per_side,
                policy.max_same_direction_per_cluster,
            )
            if not longs or not shorts:
                continue

            target_gross = min(equity * policy.gross_multiplier, policy.max_sandbox_gross_usd)
            half_gross = target_gross / 2.0
            atrs_map = {sym: history.atr(sym) or policy.atr_floor for sym in universe}
            dvs_map = {sym: history.trailing_median_1m_dv(sym) for sym in universe}
            extra_caps: dict[str, float] = {}
            for sym, _, ref_px, pv in (*longs, *shorts):
                part_cap_sh = int(cfg.participation_cap * pv * (policy.twap_slices / 5.0))
                sym_extra = part_cap_sh * ref_px
                if cfg.depth_stress_mode in ("p50", "p25") and active_depth_table and sym in active_depth_table:
                    sym_extra = min(sym_extra, active_depth_table[sym] * policy.twap_slices)
                extra_caps[sym] = sym_extra
            wl = allocate_side_waterfill(
                [x[0] for x in longs],
                atrs_map,
                dvs_map,
                half_gross,
                equity,
                policy,
                extra_caps_usd=extra_caps,
            )
            ws = allocate_side_waterfill(
                [x[0] for x in shorts],
                atrs_map,
                dvs_map,
                half_gross,
                equity,
                policy,
                extra_caps_usd=extra_caps,
            )
            sum_l = sum(wl.values())
            sum_s = sum(ws.values())
            matched_side = min(sum_l, sum_s)
            if matched_side <= 0.0:
                continue
            wl = {s: v * (matched_side / sum_l) for s, v in wl.items()}
            ws = {s: v * (matched_side / sum_s) for s, v in ws.items()}

            leg_specs: list[tuple[int, str, float, float, float, float, Mapping[int, Bar1m]]] = []
            for side, items, weights in ((1, longs, wl), (-1, shorts, ws)):
                for sym, _, ref_px, pv in items:
                    leg_specs.append((side, sym, weights[sym], ref_px, pv, atrs_map[sym], tape.sip_bars.get(sym, {})))

            sleeve_trades, sn_usd, sh_both, s_orders, s_ratio, sleeve_halted = _execute_sleeve_twap(
                date_str=tape.date,
                sleeve_name=sleeve_name,
                leg_specs=leg_specs,
                decision_minute=md,
                entry_start_minute=entry_start,
                exit_start_minute=mx,
                session_minutes=sess_mins,
                realized_day_net_before_fees=day_net_before_fees,
                equity_usd=equity,
                policy=policy,
                config=cfg,
                active_depth_table=active_depth_table,
                walk_ref_depth_table=p50_depth_table,
            )
            if s_ratio is not None:
                max_slice_ratio = s_ratio if max_slice_ratio is None else max(max_slice_ratio, s_ratio)
            sleeve_gross_deployed = 0.0
            for trade in sleeve_trades:
                day_trades.append(trade)
                total_trades += 1
                if trade.stopped_out:
                    stopped_trades += 1
                sleeve_gross_deployed += trade.entry_notional_usd
                day_gross += trade.gross_pnl_usd
                day_slip += trade.slip_cost_usd
                day_net_before_fees += trade.net_before_fees_usd
                sleeve_nets[sleeve_name] += trade.net_before_fees_usd
            sell_notional += sn_usd
            total_shares_both += sh_both
            sell_order_shares.extend(s_orders)

            if target_gross > 0.0 and sleeve_gross_deployed > 0.0:
                gross_utils.append(sleeve_gross_deployed / target_gross)

            if sleeve_trades:
                next_available_minute = max(
                    next_available_minute,
                    max(t.exit_end_minute + 1 for t in sleeve_trades),
                )

            if sleeve_halted or day_net_before_fees <= -equity * (policy.daily_halt_bps / 10_000.0):
                halted = True
                halted_days += 1

        fees_usd = calculate_regulatory_fees_usd(tape.date, sell_notional, total_shares_both, sell_order_shares)
        net_pnl_usd = day_net_before_fees - fees_usd
        daily_results.append(
            DailyResult(
                date=tape.date,
                opening_equity_usd=equity,
                session_minutes=sess_mins,
                halted=halted,
                trades_count=len(day_trades),
                gross_pnl_usd=round(day_gross, 4),
                slip_cost_usd=round(day_slip, 4),
                fees_usd=round(fees_usd, 2),
                net_pnl_usd=round(net_pnl_usd, 4),
                sleeve_net_before_fees_usd={k: round(v, 4) for k, v in sleeve_nets.items()},
                trades=tuple(day_trades) if cfg.include_trade_details else (),
            )
        )
        history.record_completed_session(tape)

    mean_util = (sum(gross_utils) / len(gross_utils) * 100.0) if gross_utils else 0.0
    return ReplaySummary(
        policy_hash=policy.policy_hash(),
        daily_results=tuple(daily_results),
        total_trades=total_trades,
        stopped_trades=stopped_trades,
        halted_days=halted_days,
        max_slice_to_depth_ratio=round(max_slice_ratio, 4) if max_slice_ratio is not None else None,
        mean_gross_utilization_pct=round(mean_util, 2),
    )


def _max_drawdown(vals: Sequence[float]) -> float:
    equity = 0.0
    peak = 0.0
    dd = 0.0
    for v in vals:
        equity += v
        if equity > peak:
            peak = equity
        cur = peak - equity
        if cur > dd:
            dd = cur
    return dd


def _sharpe_ann(vals: Sequence[float]) -> float:
    if len(vals) < 2:
        return 0.0
    mean = sum(vals) / len(vals)
    var = sum((v - mean) ** 2 for v in vals) / len(vals)
    std = math.sqrt(var)
    if std <= 0.0:
        return 0.0
    return (mean / std) * math.sqrt(252.0)


def bootstrap_daily_mean_ci(
    vals: Sequence[float],
    *,
    iterations: int = 2_000,
    seed: int = 20261220,
) -> tuple[float, float]:
    """Deterministic percentile 95% bootstrap CI of the daily mean."""
    if not vals:
        return 0.0, 0.0
    rng = random.Random(seed)
    n = len(vals)
    means = sorted(sum(vals[rng.randrange(n)] for _ in range(n)) / n for _ in range(iterations))
    lo = means[int(0.025 * iterations)]
    hi = means[min(iterations - 1, int(0.975 * iterations))]
    return round(lo, 2), round(hi, 2)


def sign_flip_p_value(
    vals: Sequence[float],
    *,
    iterations: int = 5_000,
    seed: int = 20261220,
) -> float:
    """One-sided Monte Carlo sign-flip permutation p-value for H0: mean <= 0."""
    if not vals:
        return 1.0
    obs = sum(vals) / len(vals)
    rng = random.Random(seed)
    exceed = 0
    for _ in range(iterations):
        s = sum(v if rng.random() < 0.5 else -v for v in vals) / len(vals)
        if s >= obs:
            exceed += 1
    return round((exceed + 1) / (iterations + 1), 6)


def _resolve_period_date_sets(daily_results: Sequence[DailyResult]) -> tuple[set[str], set[str]]:
    first_dates = {r.date for r in daily_results if r.date <= "2026-09-21"}
    last_dates = {r.date for r in daily_results if r.date >= "2026-09-22"}
    if first_dates and last_dates:
        return first_dates, last_dates
    dates = [r.date for r in daily_results]
    half = len(dates) // 2
    return set(dates[:half]), set(dates[half:])


def summarize_periods(
    daily_results: Sequence[DailyResult],
    recent14_dates: Sequence[str] | None = None,
) -> dict[str, Any]:
    """Compute matched period statistics keeping every eligible day in denominator."""
    vals = [r.net_pnl_usd for r in daily_results]
    dmap = {r.date: r.net_pnl_usd for r in daily_results}

    def _stats(sub_vals: Sequence[float]) -> dict[str, Any]:
        if not sub_vals:
            return {"days": 0, "total_usd": 0.0, "per_day_usd": 0.0, "sharpe": 0.0, "max_dd_usd": 0.0}
        tot = sum(sub_vals)
        wins = sum(1 for v in sub_vals if v > 0.0)
        return {
            "days": len(sub_vals),
            "total_usd": round(tot, 2),
            "per_day_usd": round(tot / len(sub_vals), 2),
            "sharpe": round(_sharpe_ann(sub_vals), 2),
            "max_dd_usd": round(_max_drawdown(sub_vals), 2),
            "worst_day_usd": round(min(sub_vals), 2),
            "best_day_usd": round(max(sub_vals), 2),
            "win_rate_pct": round(wins / len(sub_vals) * 100.0, 1),
        }

    first_dates, last_dates = _resolve_period_date_sets(daily_results)
    first_57 = [r.net_pnl_usd for r in daily_results if r.date in first_dates]
    last_63 = [r.net_pnl_usd for r in daily_results if r.date in last_dates]

    monthly: dict[str, list[float]] = {}
    for r in daily_results:
        monthly.setdefault(r.date[:7], []).append(r.net_pnl_usd)
    monthly_means = {mo: round(sum(vs) / len(vs), 2) for mo, vs in sorted(monthly.items())}
    positive_months = sum(1 for v in monthly_means.values() if v > 0.0)

    ci_lo, ci_hi = bootstrap_daily_mean_ci(vals)
    out: dict[str, Any] = {
        "all": _stats(vals),
        "first_period": _stats(first_57),
        "last_period": _stats(last_63),
        "monthly_per_day_usd": monthly_means,
        "positive_months": f"{positive_months}/{len(monthly_means)}",
        "bootstrap_95ci_per_day_usd": [ci_lo, ci_hi],
        "sign_flip_p_value": sign_flip_p_value(vals),
    }
    if recent14_dates:
        matched_dates = [d for d in recent14_dates if d in dmap]
        if matched_dates:
            out["recent_14_jev"] = _stats([dmap[d] for d in matched_dates])
    return out


def verify_zero_lookahead(
    tapes: Sequence[SessionTape],
    policy: ThreeSleeveTwapPolicy = V53_THREE_SLEEVE_TWAP5_POLICY,
    config: ExecutionModelConfig | None = None,
) -> dict[str, Any]:
    """Perturb future bars strictly after decision minute and assert bit-exact invariance."""
    cfg = config if config is not None else ExecutionModelConfig(include_trade_details=True)
    if len(tapes) < 10:
        return {"passed": True, "checked_sessions": 0}
    base = run_replay(tapes, policy, cfg)
    probe_indices = sorted({len(tapes) // 3, (2 * len(tapes)) // 3, len(tapes) - 2})

    for idx in probe_indices:
        probe_tape = tapes[idx]
        # Perturb all IEX bars at or after the morning decision minute and all subsequent sessions
        perturbed_iex: dict[str, dict[int, Bar1m]] = {}
        for sym, smap in probe_tape.iex_bars.items():
            perturbed_iex[sym] = {
                m: (
                    Bar1m(b.open * 3.0, b.high * 3.0, b.low * 3.0, b.close * 3.0, b.volume * 5.0)
                    if m >= policy.morning_decision_minute
                    else b
                )
                for m, b in smap.items()
            }
        modified_probe = SessionTape(
            date=probe_tape.date,
            opening_equity_usd=probe_tape.opening_equity_usd,
            session_minutes=probe_tape.session_minutes,
            iex_bars=perturbed_iex,
            sip_bars=probe_tape.sip_bars,
        )
        # Truncate future sessions strictly after idx
        prefix = [*tapes[:idx], modified_probe]
        alt = run_replay(prefix, policy, cfg)
        for p_idx in range(idx):
            if alt.daily_results[p_idx].net_pnl_usd != base.daily_results[p_idx].net_pnl_usd:
                return {"passed": False, "failed_prior_session": tapes[p_idx].date}
        base_morn = [(t.symbol, t.side, t.shares) for t in base.daily_results[idx].trades if t.sleeve == MORNING_SLEEVE]
        alt_morn = [(t.symbol, t.side, t.shares) for t in alt.daily_results[idx].trades if t.sleeve == MORNING_SLEEVE]
        if base_morn != alt_morn:
            return {"passed": False, "failed_morning_selection": probe_tape.date}
    return {"passed": True, "checked_sessions": len(probe_indices)}


def _load_recent14_jev(data_dir: Path, observed_dates: set[str] | None = None) -> tuple[list[str], float]:
    paper_path = data_dir / "paper.json"
    if not paper_path.is_file():
        return [], 0.0
    paper = json.loads(paper_path.read_text(encoding="utf-8"))
    jdates = sorted(
        d
        for d in paper
        if isinstance(paper[d], list)
        and str(paper[d][0]).startswith("bayn.jev.")
        and (observed_dates is None or d in observed_dates)
    )
    last14 = jdates[-14:]
    total = sum(float(paper[d][1]) for d in last14)
    return last14, round(total, 2)


def run_full_evaluation(
    data_dir: str | Path,
    *,
    profile: str = "v53-twap5-1.8x",
    include_trade_details: bool = True,
    include_stress_suite: bool = True,
) -> dict[str, Any]:
    """Run complete chronological evaluation, stress matrix, and causality check."""
    root = Path(data_dir)
    if profile not in POLICY_PRESETS:
        raise ValueError(f"Unknown profile: {profile!r}")
    policy = POLICY_PRESETS[profile]
    tapes = load_jevdata_tapes(root)
    recent14, paper_recent14_total = _load_recent14_jev(root, observed_dates={t.date for t in tapes})
    p50_depth, p25_depth = build_empirical_depth_tables(
        root, tapes, policy.universe_symbols, policy.min_depth_floor_usd
    )

    base_cfg = ExecutionModelConfig(include_trade_details=include_trade_details)
    primary = run_replay(tapes, policy, base_cfg, p50_depth_table=p50_depth, p25_depth_table=p25_depth)
    primary_periods = summarize_periods(primary.daily_results, recent14 or None)

    first_dates, last_dates = _resolve_period_date_sets(primary.daily_results)
    sleeve_attr: dict[str, dict[str, float]] = {}
    for sl_name in (MORNING_SLEEVE, MIDDAY_SLEEVE, POWER_HOUR_SLEEVE):
        s_vals = [r.sleeve_net_before_fees_usd.get(sl_name, 0.0) for r in primary.daily_results]
        s_h1 = [r.sleeve_net_before_fees_usd.get(sl_name, 0.0) for r in primary.daily_results if r.date in first_dates]
        s_h2 = [r.sleeve_net_before_fees_usd.get(sl_name, 0.0) for r in primary.daily_results if r.date in last_dates]
        by_date = {r.date: r.sleeve_net_before_fees_usd.get(sl_name, 0.0) for r in primary.daily_results}
        s_r14 = [by_date[d] for d in recent14 if d in by_date]
        sleeve_attr[sl_name] = {
            "all_per_day_usd": round(sum(s_vals) / len(s_vals), 2) if s_vals else 0.0,
            "first_per_day_usd": round(sum(s_h1) / len(s_h1), 2) if s_h1 else 0.0,
            "last_per_day_usd": round(sum(s_h2) / len(s_h2), 2) if s_h2 else 0.0,
            "recent14_per_day_usd": round(sum(s_r14) / len(s_r14), 2) if s_r14 else 0.0,
            "sharpe": round(_sharpe_ann(s_vals), 2),
        }

    report: dict[str, Any] = {
        "schema_version": SCHEMA_VERSION,
        "profile": profile,
        "policy_hash": policy.policy_hash(),
        "policy": policy.canonical_dict(),
        "data_summary": {
            "sessions": len(tapes),
            "start_date": tapes[0].date if tapes else None,
            "end_date": tapes[-1].date if tapes else None,
            "fixed_equity_usd": DEFAULT_EQUITY_USD,
            "recent_14_jev_dates": recent14,
            "recent_14_paper_total_usd": paper_recent14_total,
            "recent_14_paper_per_day_usd": round(paper_recent14_total / len(recent14), 3) if recent14 else 0.0,
            "target_10x_per_day_usd": round(paper_recent14_total * 10.0 / len(recent14), 2) if recent14 else 347.15,
        },
        "primary": {
            "periods": primary_periods,
            "total_trades": primary.total_trades,
            "stopped_trades": primary.stopped_trades,
            "halted_days": primary.halted_days,
            "mean_gross_utilization_pct": primary.mean_gross_utilization_pct,
            "max_slice_to_p50_depth_ratio": primary.max_slice_to_depth_ratio,
            "sleeve_attribution_before_fees": sleeve_attr,
        },
        "zero_lookahead_check": verify_zero_lookahead(tapes, policy, ExecutionModelConfig(include_trade_details=True)),
        "daily_net": [
            {
                "date": r.date,
                "session_minutes": r.session_minutes,
                "halted": r.halted,
                "trades_count": r.trades_count,
                "gross_pnl_usd": r.gross_pnl_usd,
                "slip_cost_usd": r.slip_cost_usd,
                "fees_usd": r.fees_usd,
                "net_pnl_usd": r.net_pnl_usd,
                "sleeve_net_before_fees_usd": r.sleeve_net_before_fees_usd,
            }
            for r in primary.daily_results
        ],
    }
    if include_trade_details:
        report["trades"] = [asdict(t) for r in primary.daily_results for t in r.trades]

    if include_stress_suite:
        fast_cfg = ExecutionModelConfig(include_trade_details=False)

        def _row(
            pol: ThreeSleeveTwapPolicy, c: ExecutionModelConfig, allowed: Sequence[str] | None = None
        ) -> dict[str, Any]:
            res = run_replay(
                tapes,
                pol,
                c,
                allowed_symbols=allowed,
                p50_depth_table=p50_depth,
                p25_depth_table=p25_depth,
            )
            sp = summarize_periods(res.daily_results, recent14 or None)
            return {
                "all_per_day_usd": sp["all"]["per_day_usd"],
                "first_per_day_usd": sp["first_period"]["per_day_usd"],
                "last_per_day_usd": sp["last_period"]["per_day_usd"],
                "recent14_per_day_usd": sp.get("recent_14_jev", {}).get("per_day_usd"),
                "sharpe": sp["all"]["sharpe"],
                "max_dd_usd": sp["all"]["max_dd_usd"],
                "worst_day_usd": sp["all"]["worst_day_usd"],
                "positive_months": sp["positive_months"],
                "max_slice_to_depth_ratio": res.max_slice_to_depth_ratio,
            }

        like_risk_ladder = {
            "1.0x": _row(LIKE_RISK_1X_POLICY, fast_cfg),
            "1.5x": _row(LIKE_RISK_15X_POLICY, fast_cfg),
            "1.8x": _row(V53_THREE_SLEEVE_TWAP5_POLICY, fast_cfg),
        }
        if p50_depth and p25_depth:
            depth_stress: dict[str, Any] = {
                "status": "available",
                "twap5_none": _row(policy, fast_cfg),
                "twap5_p50_cap": _row(policy, replace(fast_cfg, depth_stress_mode="p50")),
                "twap5_p25_cap": _row(policy, replace(fast_cfg, depth_stress_mode="p25")),
                "twap5_walk_book": _row(policy, replace(fast_cfg, depth_stress_mode="walk")),
                "oneshot_twap1_none": _row(ONE_SHOT_TWAP1_CONTROL_POLICY, fast_cfg),
                "oneshot_twap1_p50_cap": _row(
                    ONE_SHOT_TWAP1_CONTROL_POLICY, replace(fast_cfg, depth_stress_mode="p50")
                ),
            }
        else:
            depth_stress = {
                "status": "unavailable",
                "reason": "signals.json quote depth data absent",
                "twap5_none": _row(policy, fast_cfg),
                "oneshot_twap1_none": _row(ONE_SHOT_TWAP1_CONTROL_POLICY, fast_cfg),
            }
        slippage_stress = {
            f"{bp}bp_side": _row(policy, replace(fast_cfg, slip_bps=float(bp))) for bp in (0, 2, 3, 5, 8)
        }
        latency_stress = {f"+{lat}m": _row(policy, replace(fast_cfg, latency_minutes=lat)) for lat in (0, 1, 2, 3)}
        loso: dict[str, float] = {}
        for drop_sym in policy.universe_symbols:
            subset = tuple(s for s in policy.universe_symbols if s != drop_sym)
            loso[drop_sym] = _row(policy, fast_cfg, allowed=subset)["all_per_day_usd"]
        worst_sym = min(loso, key=lambda s: loso[s])
        drop_thin = _row(
            policy,
            fast_cfg,
            allowed=tuple(s for s in policy.universe_symbols if s not in ("COHR", "NFLX")),
        )
        report["stress_suite"] = {
            "like_risk_ladder": like_risk_ladder,
            "depth_stress": depth_stress,
            "slippage_stress": slippage_stress,
            "latency_stress": latency_stress,
            "loso_min_symbol": worst_sym,
            "loso_min_all_per_day_usd": loso[worst_sym],
            "loso_by_symbol": loso,
            "drop_thin_cohr_nflx": drop_thin,
            "p50_depth_table_usd": {k: round(v, 2) for k, v in sorted(p50_depth.items())},
        }
    return report


def main(argv: Sequence[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Causal three-sleeve TWAP Bayn Jev portfolio replay.")
    parser.add_argument(
        "--data-dir", required=True, help="Directory with iex/, sip/ (and optional sessions/paper/signals)."
    )
    parser.add_argument("--profile", choices=tuple(POLICY_PRESETS.keys()), default="v53-twap5-1.8x")
    parser.add_argument("--json", action="store_true", help="Emit structured JSON report.")
    parser.add_argument("--no-trades", action="store_true", help="Omit per-trade ledger from JSON output.")
    parser.add_argument("--no-stress", action="store_true", help="Skip stress matrix for fast bar-only run.")
    args = parser.parse_args(argv)

    report = run_full_evaluation(
        args.data_dir,
        profile=args.profile,
        include_trade_details=not args.no_trades,
        include_stress_suite=not args.no_stress,
    )
    if args.json:
        print(json.dumps(report, indent=2, sort_keys=True))
    else:
        p = report["primary"]["periods"]
        print(
            f"PASS profile={report['profile']} policy={report['policy_hash'][:12]} "
            f"sessions={report['data_summary']['sessions']} "
            f"all={p['all']['per_day_usd']:+.2f}/d "
            f"first={p['first_period']['per_day_usd']:+.2f}/d "
            f"last={p['last_period']['per_day_usd']:+.2f}/d "
            f"sharpe={p['all']['sharpe']:+.2f} max_dd=${p['all']['max_dd_usd']:.2f}"
        )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
