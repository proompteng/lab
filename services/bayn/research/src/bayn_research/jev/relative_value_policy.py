"""Strictly causal laddered semiconductor laggard convergence policy and evaluator.

Matches the TypeScript module ``services/bayn/src/jev/relative-value-policy.ts`` in policy
schema, rolling OLS beta estimation, intraday residual lag definition, laddered tranche state
machine, prior-bar participation capping, early-close flattening, and exact Alpaca regulatory fees.

No network, broker, database, or deployment client code lives here.
"""

from __future__ import annotations

import argparse
import datetime
import hashlib
import json
import math
from collections.abc import Mapping, Sequence
from dataclasses import asdict, dataclass
from pathlib import Path
from typing import Literal

import numpy as np

POLICY_SCHEMA_VERSION = "bayn.jev-relative-value-policy.v1"
DEFAULT_SEMI_UNIVERSE: tuple[str, ...] = ("AMD", "AVGO", "COHR", "INTC", "MRVL", "MU", "NVDA")
DEFAULT_SEMI_HEDGE_SYMBOL = "SMH"

# Exact Alpaca brokerage fee constants matching `intradayExecutionModel.fees`.
CAT_PER_SHARE_USD = 0.000_003
SEC_SELL_BPS = 0.206
TAF_SELL_PER_SHARE_USD = 0.000_195
TAF_SELL_MAX_PER_ORDER_USD = 9.79

# Baseline realized PAPER record over 68 sessions (Sep 22 - Dec 18, 2026).
BASELINE_PAPER_68D_TOTAL_USD = -7_151.61
BASELINE_PAPER_68D_SESSIONS = 68
BASELINE_PAPER_68D_AVG_USD = BASELINE_PAPER_68D_TOTAL_USD / BASELINE_PAPER_68D_SESSIONS

HedgeMode = Literal["smh", "peers"]
SignalMode = Literal["laggard", "leader", "equal_weight_placebo"]
FeedName = Literal["iex", "sip"]


@dataclass(frozen=True, slots=True)
class RelativeValuePolicy:
    """Validated immutable configuration for laddered sector-relative convergence."""

    schema_version: str
    id: str
    research_only: bool
    universe: tuple[str, ...]
    hedge_symbol: str
    beta_lookback_days: int
    warmup_days: int
    beta_bar_interval_minutes: int
    beta_min: float
    beta_max: float
    entry_thresholds_bps: tuple[float, ...]
    exit_threshold_bps: float
    min_hold_minutes: int
    max_hold_minutes: int
    start_minute: int
    entry_cutoff_minutes_before_close: int
    step_minutes: int
    execution_delay_minutes: int
    active_full_utilization: bool
    distinct_symbols_across_tranches: bool
    max_gross_notional_usd: float
    max_symbol_notional_usd: float
    max_net_notional_usd: float
    max_participation_rate: float

    def __post_init__(self) -> None:
        if self.schema_version != POLICY_SCHEMA_VERSION:
            raise ValueError(f"Unsupported schema_version: {self.schema_version!r}")
        if not self.id or len(self.id) > 80:
            raise ValueError("id must be non-empty and <= 80 characters")
        if len(self.universe) < 2 or len(set(self.universe)) != len(self.universe):
            raise ValueError("universe must contain at least 2 unique symbols")
        if self.hedge_symbol in self.universe:
            raise ValueError("hedge_symbol must not appear inside universe")
        if not (1 <= self.beta_lookback_days <= 60):
            raise ValueError("beta_lookback_days must be in [1, 60]")
        if not (0 <= self.warmup_days <= 60):
            raise ValueError("warmup_days must be in [0, 60]")
        if not (1 <= self.beta_bar_interval_minutes <= 60):
            raise ValueError("beta_bar_interval_minutes must be in [1, 60]")
        if not (0 < self.beta_min <= self.beta_max <= 5):
            raise ValueError("beta bounds must satisfy 0 < beta_min <= beta_max <= 5")
        if not (1 <= len(self.entry_thresholds_bps) <= 8):
            raise ValueError("entry_thresholds_bps must have 1..8 entries")
        if any(t <= 0 or not math.isfinite(t) for t in self.entry_thresholds_bps):
            raise ValueError("entry_thresholds_bps entries must be positive and finite")
        for idx in range(1, len(self.entry_thresholds_bps)):
            if self.entry_thresholds_bps[idx] < self.entry_thresholds_bps[idx - 1]:
                raise ValueError("entry_thresholds_bps must be monotonically non-decreasing")
        if self.exit_threshold_bps >= self.entry_thresholds_bps[0]:
            raise ValueError("exit_threshold_bps must be strictly below the lowest entry threshold")
        if not (0 <= self.min_hold_minutes <= self.max_hold_minutes <= 390):
            raise ValueError("hold minutes must satisfy 0 <= min_hold <= max_hold <= 390")
        if not (0 <= self.start_minute <= 120):
            raise ValueError("start_minute must be in [0, 120]")
        if not (1 <= self.entry_cutoff_minutes_before_close <= 120):
            raise ValueError("entry_cutoff_minutes_before_close must be in [1, 120]")
        if not (1 <= self.step_minutes <= 60):
            raise ValueError("step_minutes must be in [1, 60]")
        if (
            not isinstance(self.execution_delay_minutes, int)
            or isinstance(self.execution_delay_minutes, bool)
            or not (1 <= self.execution_delay_minutes <= 15)
        ):
            raise ValueError("execution_delay_minutes must be an integer in [1, 15]")
        if self.max_gross_notional_usd <= 0:
            raise ValueError("max_gross_notional_usd must be positive")
        if not (0 < self.max_symbol_notional_usd <= self.max_gross_notional_usd):
            raise ValueError("max_symbol_notional_usd must be in (0, max_gross_notional_usd]")
        if not (0 <= self.max_net_notional_usd <= self.max_gross_notional_usd):
            raise ValueError("max_net_notional_usd must be in [0, max_gross_notional_usd]")
        if not (0 < self.max_participation_rate <= 1):
            raise ValueError("max_participation_rate must be in (0, 1]")
        if self.distinct_symbols_across_tranches and len(self.entry_thresholds_bps) > len(self.universe):
            raise ValueError("cannot require distinct symbols across more tranches than universe size")

    def canonical_dict(self) -> dict[str, object]:
        """Return camelCase canonical representation matching the TypeScript schema."""
        return {
            "schemaVersion": self.schema_version,
            "id": self.id,
            "researchOnly": self.research_only,
            "universe": list(self.universe),
            "hedgeSymbol": self.hedge_symbol,
            "betaLookbackDays": self.beta_lookback_days,
            "warmupDays": self.warmup_days,
            "betaBarIntervalMinutes": self.beta_bar_interval_minutes,
            "betaMin": self.beta_min,
            "betaMax": self.beta_max,
            "entryThresholdsBps": list(self.entry_thresholds_bps),
            "exitThresholdBps": self.exit_threshold_bps,
            "minHoldMinutes": self.min_hold_minutes,
            "maxHoldMinutes": self.max_hold_minutes,
            "startMinute": self.start_minute,
            "entryCutoffMinutesBeforeClose": self.entry_cutoff_minutes_before_close,
            "stepMinutes": self.step_minutes,
            "executionDelayMinutes": self.execution_delay_minutes,
            "activeFullUtilization": self.active_full_utilization,
            "distinctSymbolsAcrossTranches": self.distinct_symbols_across_tranches,
            "maxGrossNotionalUsd": self.max_gross_notional_usd,
            "maxSymbolNotionalUsd": self.max_symbol_notional_usd,
            "maxNetNotionalUsd": self.max_net_notional_usd,
            "maxParticipationRate": self.max_participation_rate,
        }

    def policy_hash(self) -> str:
        """Compute deterministic SHA-256 matching TypeScript's ``canonicalHashV1Result``."""
        normalized = _normalize_canonical_json_numbers(self.canonical_dict())
        payload = json.dumps(normalized, sort_keys=True, separators=(",", ":")).encode("utf-8")
        return hashlib.sha256(payload).hexdigest()


def _normalize_canonical_json_numbers(value: object) -> object:
    """Serialize integral floats as ints to match JavaScript ``JSON.stringify`` / ``canonicalHashV1Result``."""
    if isinstance(value, bool):
        return value
    if isinstance(value, float):
        if not math.isfinite(value):
            raise ValueError(f"Non-finite float in canonical JSON: {value!r}")
        if value.is_integer():
            return int(value)
        return value
    if isinstance(value, list):
        return [_normalize_canonical_json_numbers(item) for item in value]
    if isinstance(value, dict):
        return {k: _normalize_canonical_json_numbers(v) for k, v in value.items()}
    return value


def _make_v52_semi_policy(
    *,
    policy_id: str,
    research_only: bool = False,
    entry_thresholds_bps: tuple[float, ...],
    max_hold_minutes: int = 180,
    distinct_symbols_across_tranches: bool = False,
    max_gross_notional_usd: float = 180_000.0,
    max_symbol_notional_usd: float = 117_000.0,
    max_net_notional_usd: float = 100_000.0,
) -> RelativeValuePolicy:
    return RelativeValuePolicy(
        schema_version=POLICY_SCHEMA_VERSION,
        id=policy_id,
        research_only=research_only,
        universe=DEFAULT_SEMI_UNIVERSE,
        hedge_symbol=DEFAULT_SEMI_HEDGE_SYMBOL,
        beta_lookback_days=10,
        warmup_days=5,
        beta_bar_interval_minutes=15,
        beta_min=0.3,
        beta_max=2.5,
        entry_thresholds_bps=entry_thresholds_bps,
        exit_threshold_bps=0.0,
        min_hold_minutes=10,
        max_hold_minutes=max_hold_minutes,
        start_minute=5,
        entry_cutoff_minutes_before_close=10,
        step_minutes=1,
        execution_delay_minutes=1,
        active_full_utilization=True,
        distinct_symbols_across_tranches=distinct_symbols_across_tranches,
        max_gross_notional_usd=max_gross_notional_usd,
        max_symbol_notional_usd=max_symbol_notional_usd,
        max_net_notional_usd=max_net_notional_usd,
        max_participation_rate=0.25,
    )


V52_SEMI_LAGGARD_CONVERGENCE_POLICY = _make_v52_semi_policy(
    policy_id="v52-semi-laggard-ladder-140-160-180",
    entry_thresholds_bps=(140.0, 160.0, 180.0),
)

V52_SEMI_LAGGARD_BROAD_LADDER_POLICY = _make_v52_semi_policy(
    policy_id="v52-semi-laggard-ladder-120-150-180",
    entry_thresholds_bps=(120.0, 150.0, 180.0),
)

V52_SEMI_LAGGARD_TWO_SLOT_SESSION_POLICY = _make_v52_semi_policy(
    policy_id="v52-semi-laggard-2slot-160-session",
    entry_thresholds_bps=(160.0, 160.0),
    max_hold_minutes=385,
    distinct_symbols_across_tranches=True,
)

REGT_INTRADAY_MARGIN_SEMI_LAGGARD_POLICY = _make_v52_semi_policy(
    policy_id="regt-360k-semi-laggard-ladder-140-160-180",
    research_only=True,
    entry_thresholds_bps=(140.0, 160.0, 180.0),
    max_gross_notional_usd=360_000.0,
    max_symbol_notional_usd=220_000.0,
    max_net_notional_usd=120_000.0,
)

POLICY_PRESETS: dict[str, RelativeValuePolicy] = {
    "primary": V52_SEMI_LAGGARD_CONVERGENCE_POLICY,
    "broad": V52_SEMI_LAGGARD_BROAD_LADDER_POLICY,
    "two-slot": V52_SEMI_LAGGARD_TWO_SLOT_SESSION_POLICY,
    "regt-360k": REGT_INTRADAY_MARGIN_SEMI_LAGGARD_POLICY,
}


@dataclass(frozen=True, slots=True)
class CleanFeedSession:
    """One trading session loaded strictly causally (no prior-day bar-0 backfill)."""

    date: str
    session_length: int
    opens: dict[str, list[float | None]]
    closes: dict[str, list[float | None]]
    volumes: dict[str, list[float]]
    first_open: dict[str, float | None]


@dataclass(frozen=True, slots=True)
class FillRecord:
    """Single executed share delta fill."""

    minute: int
    symbol: str
    delta_shares: int
    price_usd: float
    notional_usd: float
    regulatory_fee_usd: float
    slippage_usd: float
    reason: Literal["rebalance", "eod_flatten"]


@dataclass(frozen=True, slots=True)
class SessionResult:
    """Per-session causal simulation outcome."""

    date: str
    session_length: int
    flatten_minute: int
    gross_pnl_usd: float
    slippage_usd: float
    regulatory_fees_usd: float
    net_pnl_usd: float
    turnover_usd: float
    rotations: int
    max_gross_notional_usd: float
    max_net_notional_usd: float
    max_symbol_notional_usd: float
    max_participation_rate: float
    ending_shares: dict[str, int]
    fills: tuple[FillRecord, ...]


@dataclass(frozen=True, slots=True)
class BacktestSummary:
    """Aggregate chronological performance and stress summary."""

    eval_sessions: int
    equity_calendar_sessions: int
    recorded_calendar_sessions: int
    total_gross_usd: float
    total_slippage_usd: float
    total_reg_fees_usd: float
    total_net_usd: float
    avg_net_per_eval_day: float
    avg_net_per_equity_day: float
    avg_net_per_recorded_day: float
    delta_vs_paper_per_day: float
    median_net_usd: float
    ex_best_1_avg_usd: float
    ex_best_3_avg_usd: float
    worst_day_usd: float
    best_day_usd: float
    win_rate: float
    annualized_sharpe: float
    max_drawdown_usd: float
    avg_turnover_usd: float
    avg_rotations: float
    max_gross_notional_usd: float
    max_net_notional_usd: float
    max_symbol_notional_usd: float
    max_participation_rate: float
    quarter_means_usd: tuple[float, ...]
    positive_quarters: int
    is_mean_usd: float
    oos_mean_usd: float
    bootstrap_p_positive: float
    bootstrap_ci95_low_usd: float
    bootstrap_ci95_high_usd: float


def alpaca_regulatory_fees_usd(delta_shares: int, price_usd: float) -> float:
    """Exact Alpaca regulatory fees for a single symbol order (negative ``delta_shares`` = sell)."""
    abs_shares = abs(delta_shares)
    if abs_shares == 0 or not math.isfinite(price_usd) or price_usd <= 0:
        return 0.0
    cat = abs_shares * CAT_PER_SHARE_USD
    if delta_shares < 0:
        sec = abs_shares * price_usd * (SEC_SELL_BPS / 10_000.0)
        taf = min(TAF_SELL_MAX_PER_ORDER_USD, abs_shares * TAF_SELL_PER_SHARE_USD)
        return cat + sec + taf
    return cat


def _clamp(value: float, lo: float, hi: float) -> float:
    return min(hi, max(lo, value))


def scheduled_us_equity_session_length_minutes(date_str: str) -> int:
    """Return scheduled NYSE equity session length (210m on scheduled early-close dates, else 390m)."""
    dt = datetime.date.fromisoformat(date_str)
    if dt.month == 11 and dt.weekday() == 4:
        first_thu = 1 + ((3 - datetime.date(dt.year, 11, 1).weekday()) % 7)
        if dt.day == first_thu + 22:
            return 210
    if dt.month == 12 and dt.day == 24 and dt.weekday() < 5:
        return 210
    if dt.month == 7 and dt.day == 3 and dt.weekday() < 4:
        return 210
    return 390


def load_clean_feed_sessions(
    data_dir: Path,
    feed: FeedName,
    symbols: Sequence[str],
    *,
    dates: Sequence[str] | None = None,
    session_lengths: Mapping[str, int] | None = None,
) -> list[CleanFeedSession]:
    """Load raw 1m bar JSON files with strictly causal within-day signal close forward fill.

    Scheduled session length is determined from ``session_lengths`` (when provided for a date) or
    ``scheduled_us_equity_session_length_minutes(date)`` rather than inferred from observed bars,
    so truncated captures preserve missing trailing bars instead of silently masquerading as early
    closes. Bar 0 is never backfilled from prior sessions. Missing bar opens stay ``None`` so
    execution never fabricates fill prices on unobserved bars, while closes forward-fill
    within-session after the first observed bar. Each symbol's ``first_open`` is the open price of
    the first observed bar in that session.
    """
    sip_dir = data_dir / "sip"
    feed_dir = data_dir / feed
    all_dates = sorted(p.stem for p in sip_dir.glob("*.json")) if dates is None else sorted(dates)

    sessions: list[CleanFeedSession] = []
    for date in all_dates:
        sip_raw = json.loads((sip_dir / f"{date}.json").read_text(encoding="utf-8"))
        feed_raw = sip_raw if feed == "sip" else json.loads((feed_dir / f"{date}.json").read_text(encoding="utf-8"))
        session_length = (
            session_lengths[date]
            if (session_lengths is not None and date in session_lengths)
            else scheduled_us_equity_session_length_minutes(date)
        )
        if session_length < 2:
            raise ValueError(f"Scheduled session_length must be >= 2 for {date}, got {session_length}")
        for source_name, raw_map in (("sip", sip_raw), (feed, feed_raw)):
            for sym_key, sym_bars in raw_map.items():
                for k_str in sym_bars:
                    idx = int(k_str)
                    if idx < 0 or idx >= session_length:
                        raise ValueError(
                            f"Bar index {idx} for {sym_key} on {date} ({source_name}) outside [0, {session_length - 1}]"
                        )

        opens: dict[str, list[float | None]] = {}
        closes: dict[str, list[float | None]] = {}
        volumes: dict[str, list[float]] = {}
        first_open: dict[str, float | None] = {}

        for sym in symbols:
            o_arr: list[float | None] = [None] * session_length
            c_arr: list[float | None] = [None] * session_length
            v_arr: list[float] = [0.0] * session_length
            for k_str, bar in feed_raw.get(sym, {}).items():
                m = int(k_str)
                o_arr[m] = float(bar[0])
                c_arr[m] = float(bar[3])
                v_arr[m] = float(bar[4])

            seen = False
            f_open: float | None = None
            for m in range(session_length):
                if c_arr[m] is not None:
                    if not seen:
                        f_open = o_arr[m]
                        seen = True
                elif seen:
                    c_arr[m] = c_arr[m - 1]

            opens[sym] = o_arr
            closes[sym] = c_arr
            volumes[sym] = v_arr
            first_open[sym] = f_open

        sessions.append(
            CleanFeedSession(
                date=date,
                session_length=session_length,
                opens=opens,
                closes=closes,
                volumes=volumes,
                first_open=first_open,
            )
        )
    return sessions


def estimate_causal_sector_betas(
    prior_sessions_closes: Sequence[Mapping[str, Sequence[float | None]]],
    policy: RelativeValuePolicy,
) -> dict[str, float]:
    """Estimate strictly causal rolling OLS sector betas from prior completed sessions only.

    Uses ``cov(r_i, r_b, ddof=1) / (var(r_b, ddof=0) + 1e-6)`` clipped to ``[beta_min, beta_max]``
    for exact numerical parity with the TypeScript module.
    """
    window = prior_sessions_closes[-policy.beta_lookback_days :]
    interval = policy.beta_bar_interval_minutes
    all_syms = (*policy.universe, policy.hedge_symbol)
    rows: list[list[float]] = []

    for session in window:
        bench = session.get(policy.hedge_symbol)
        if bench is None:
            continue
        max_len = len(bench)
        for m in range(interval, max_len, interval):
            row: list[float] = []
            valid = True
            for sym in all_syms:
                series = session.get(sym)
                if series is None or m >= len(series):
                    valid = False
                    break
                prev = series[m - interval]
                curr = series[m]
                if prev is None or curr is None or prev <= 0 or curr <= 0:
                    valid = False
                    break
                if not (math.isfinite(prev) and math.isfinite(curr)):
                    valid = False
                    break
                row.append(math.log(curr / prev) * 10_000.0)
            if valid:
                rows.append(row)

    if len(rows) < 2:
        return {sym: 1.0 for sym in policy.universe}

    mat = np.asarray(rows, dtype=np.float64)
    b_col = len(policy.universe)
    b_vec = mat[:, b_col]
    var_b = float(np.var(b_vec, ddof=0)) + 1e-6

    betas: dict[str, float] = {}
    for idx, sym in enumerate(policy.universe):
        cov_sb = float(np.cov(mat[:, idx], b_vec, ddof=1)[0, 1])
        betas[sym] = _clamp(cov_sb / var_b, policy.beta_min, policy.beta_max)
    return betas


def compute_intraday_sector_residuals_bps(
    signal_bar_close: Mapping[str, float | None],
    session_first_open: Mapping[str, float | None],
    betas: Mapping[str, float],
    policy: RelativeValuePolicy,
    signal_mode: SignalMode = "laggard",
) -> dict[str, float]:
    """Compute intraday beta-adjusted residual lag in bps relative to today's first observed open."""
    result: dict[str, float] = {}
    b_close = signal_bar_close.get(policy.hedge_symbol)
    b_open = session_first_open.get(policy.hedge_symbol)
    if b_close is None or b_open is None or b_close <= 0 or b_open <= 0:
        return result

    rb = math.log(b_close / b_open) * 10_000.0
    for sym in policy.universe:
        s_close = signal_bar_close.get(sym)
        s_open = session_first_open.get(sym)
        if s_close is None or s_open is None or s_close <= 0 or s_open <= 0:
            continue
        beta = betas.get(sym, 1.0)
        rs = math.log(s_close / s_open) * 10_000.0
        raw_lag = -(rs - beta * rb)
        result[sym] = -raw_lag if signal_mode == "leader" else raw_lag
    return result


def compute_target_weights(
    active_slots: Sequence[tuple[str, int, float]],
    betas: Mapping[str, float],
    policy: RelativeValuePolicy,
    hedge_mode: HedgeMode = "smh",
) -> dict[str, float]:
    """Build beta-neutral portfolio weights for active tranches with per-symbol cap scaling."""
    weights: dict[str, float] = {sym: 0.0 for sym in (*policy.universe, policy.hedge_symbol)}
    if not active_slots:
        return weights

    denom = len(active_slots) if policy.active_full_utilization else len(policy.entry_thresholds_bps)
    held = {sym for sym, _, _ in active_slots}

    for sym, _, bi in active_slots:
        if hedge_mode == "smh":
            weights[sym] += (1.0 / (1.0 + bi)) / denom
            weights[policy.hedge_symbol] -= (bi / (1.0 + bi)) / denom
        else:
            peers = [p for p in policy.universe if p not in held]
            if not peers:
                continue
            avg_peer_beta = sum(betas.get(p, 1.0) for p in peers) / len(peers)
            ratio = bi / max(0.3, avg_peer_beta)
            weights[sym] += (1.0 / (1.0 + ratio)) / denom
            peer_w = -(ratio / (1.0 + ratio)) / (denom * len(peers))
            for peer in peers:
                weights[peer] += peer_w

    max_abs_w = max((abs(v) for v in weights.values()), default=0.0)
    if policy.max_gross_notional_usd * max_abs_w > policy.max_symbol_notional_usd and max_abs_w > 0:
        scale = policy.max_symbol_notional_usd / (policy.max_gross_notional_usd * max_abs_w)
        for sym in weights:
            weights[sym] *= scale
    return weights


def simulate_relative_value_session(
    *,
    date: str,
    policy: RelativeValuePolicy,
    betas: Mapping[str, float],
    signal_closes: Mapping[str, Sequence[float | None]],
    signal_first_open: Mapping[str, float | None],
    exec_opens: Mapping[str, Sequence[float | None]],
    exec_volumes: Mapping[str, Sequence[float]],
    session_length: int,
    slippage_bps_per_side: float,
    hedge_mode: HedgeMode = "smh",
    signal_mode: SignalMode = "laggard",
    execution_delay_minutes: int | None = None,
) -> SessionResult:
    """Simulate one trading session strictly causally on completed 1-minute bars."""
    if signal_mode == "equal_weight_placebo" and hedge_mode != "smh":
        raise ValueError('equal_weight_placebo signal mode only supports hedge_mode="smh"')
    delay = policy.execution_delay_minutes if execution_delay_minutes is None else execution_delay_minutes
    if not isinstance(delay, int) or isinstance(delay, bool) or delay < 1:
        raise ValueError(f"execution_delay_minutes must be a positive integer, got {delay!r}")
    all_syms = (*policy.universe, policy.hedge_symbol)
    flatten_minute = max(0, session_length - 2)
    num_tranches = len(policy.entry_thresholds_bps)
    slots: list[tuple[str, int, float] | None] = [None] * num_tranches
    slot_filled_minute: list[int | None] = [None] * num_tranches
    exiting_symbols: set[str] = set()
    shares: dict[str, int] = {sym: 0 for sym in all_syms}

    gross_cash_flow = 0.0
    slippage_usd = 0.0
    regulatory_fees_usd = 0.0
    turnover_usd = 0.0
    rotations = 0
    max_gross = 0.0
    max_net = 0.0
    max_sym = 0.0
    max_part = 0.0
    pending_orders: list[tuple[int, dict[str, float]]] = []
    active_retry_weights: dict[str, float] | None = None
    fills: list[FillRecord] = []

    def update_exposure_maxima(positions: Mapping[str, int], prices: Mapping[str, float]) -> None:
        nonlocal max_gross, max_net, max_sym
        gross_notional = 0.0
        net_notional = 0.0
        sym_max_notional = 0.0
        for sym in all_syms:
            pos = positions[sym]
            if pos == 0:
                continue
            px = prices.get(sym)
            if px is None or not math.isfinite(px) or px <= 0:
                continue
            pos_notional = pos * px
            gross_notional += abs(pos_notional)
            net_notional += pos_notional
            if abs(pos_notional) > sym_max_notional:
                sym_max_notional = abs(pos_notional)
        max_gross = max(max_gross, gross_notional)
        max_net = max(max_net, abs(net_notional))
        max_sym = max(max_sym, sym_max_notional)

    def mark_open_positions(minute: int) -> None:
        if minute < 0 or minute >= session_length:
            return
        if not any(shares[sym] != 0 for sym in all_syms):
            return
        prices: dict[str, float] = {}
        for sym in all_syms:
            if shares[sym] == 0:
                continue
            series = exec_opens.get(sym)
            px = None if (series is None or minute >= len(series)) else series[minute]
            if px is not None and math.isfinite(px) and px > 0:
                prices[sym] = px
        update_exposure_maxima(shares, prices)

    def portfolio_within_limits(positions: Mapping[str, int], prices: Mapping[str, float]) -> bool:
        gross_notional = 0.0
        net_notional = 0.0
        for sym in all_syms:
            pos = positions[sym]
            if pos == 0:
                continue
            notional = pos * prices[sym]
            if abs(notional) > policy.max_symbol_notional_usd + 1e-6:
                return False
            gross_notional += abs(notional)
            net_notional += notional
        return (
            gross_notional <= policy.max_gross_notional_usd + 1e-6
            and abs(net_notional) <= policy.max_net_notional_usd + 1e-6
        )

    def apply_target_weights(
        target_weights: Mapping[str, float],
        fill_minute: int,
        reason: Literal["rebalance", "eod_flatten"],
    ) -> bool:
        nonlocal gross_cash_flow, slippage_usd, regulatory_fees_usd, turnover_usd, max_part

        prices: dict[str, float] = {}
        for sym in all_syms:
            relevant = (
                shares[sym] != 0 if reason == "eod_flatten" else (shares[sym] != 0 or target_weights.get(sym, 0.0) != 0)
            )
            if not relevant:
                continue
            series = exec_opens.get(sym)
            px = None if (series is None or fill_minute >= len(series)) else series[fill_minute]
            if px is None or not math.isfinite(px) or px <= 0:
                if reason == "eod_flatten":
                    raise RuntimeError(
                        f"Missing execution price for held symbol {sym} at flatten minute {fill_minute} on {date}"
                    )
                return False
            prices[sym] = px

        if reason == "eod_flatten":
            update_exposure_maxima(shares, prices)

        deltas: dict[str, int] = {}
        next_shares: dict[str, int] = {}
        fully_reached_target = True
        any_change = False

        if reason == "eod_flatten":
            for sym in all_syms:
                cur_sh = shares[sym]
                deltas[sym] = -cur_sh
                next_shares[sym] = 0
                if cur_sh != 0:
                    any_change = True
        else:
            desired_shares: dict[str, int] = {}
            reduce_deltas: dict[str, int] = {}
            open_deltas: dict[str, int] = {}
            any_open = False

            for sym in all_syms:
                cur_sh = shares[sym]
                px = prices.get(sym)
                if px is None:
                    desired_shares[sym] = cur_sh
                    reduce_deltas[sym] = 0
                    open_deltas[sym] = 0
                    continue
                target_sh = math.trunc(target_weights.get(sym, 0.0) * policy.max_gross_notional_usd / px)
                desired_shares[sym] = target_sh
                raw_delta = target_sh - cur_sh
                prev_idx = max(0, fill_minute - 1)
                vol_series = exec_volumes.get(sym)
                prev_vol = vol_series[prev_idx] if (vol_series is not None and prev_idx < len(vol_series)) else 0.0
                cap = (
                    math.floor(policy.max_participation_rate * prev_vol)
                    if (prev_vol > 0 and math.isfinite(prev_vol))
                    else 0
                )
                capped_delta = (cap if raw_delta > 0 else -cap) if abs(raw_delta) > cap else raw_delta

                red = 0
                opn = 0
                if cur_sh == 0:
                    opn = capped_delta
                elif (capped_delta > 0 and cur_sh < 0) or (capped_delta < 0 and cur_sh > 0):
                    if abs(capped_delta) <= abs(cur_sh):
                        red = capped_delta
                    else:
                        red = -cur_sh
                        opn = capped_delta + cur_sh
                else:
                    opn = capped_delta
                reduce_deltas[sym] = red
                open_deltas[sym] = opn
                if opn != 0:
                    any_open = True

            base_shares = {sym: shares[sym] + reduce_deltas[sym] for sym in all_syms}
            alpha = 0.0
            if any_open:
                full_shares = {sym: base_shares[sym] + open_deltas[sym] for sym in all_syms}
                if portfolio_within_limits(full_shares, prices):
                    alpha = 1.0
                elif portfolio_within_limits(base_shares, prices):
                    lo = 0.0
                    hi = 1.0
                    for _ in range(32):
                        mid = 0.5 * (lo + hi)
                        cand = {sym: base_shares[sym] + math.trunc(mid * open_deltas[sym]) for sym in all_syms}
                        if portfolio_within_limits(cand, prices):
                            lo = mid
                        else:
                            hi = mid
                    alpha = lo

            for sym in all_syms:
                applied_open = (
                    open_deltas[sym] if alpha == 1.0 else (0 if alpha == 0.0 else math.trunc(alpha * open_deltas[sym]))
                )
                delta = reduce_deltas[sym] + applied_open
                nxt = shares[sym] + delta
                deltas[sym] = delta
                next_shares[sym] = nxt
                if delta != 0:
                    any_change = True
                if nxt != desired_shares[sym]:
                    fully_reached_target = False

        if not any_change:
            return fully_reached_target

        for sym in all_syms:
            delta = deltas[sym]
            pos = next_shares[sym]
            if delta != 0:
                px = prices[sym]
                notional = abs(delta) * px
                reg_fee = alpaca_regulatory_fees_usd(delta, px)
                slip = notional * (slippage_bps_per_side / 10_000.0)
                gross_cash_flow -= delta * px
                turnover_usd += notional
                regulatory_fees_usd += reg_fee
                slippage_usd += slip
                vol_series = exec_volumes.get(sym)
                fill_vol = (
                    vol_series[fill_minute] if (vol_series is not None and fill_minute < len(vol_series)) else 0.0
                )
                if fill_vol > 0:
                    part = abs(delta) / fill_vol
                    if part > max_part:
                        max_part = part
                fills.append(
                    FillRecord(
                        minute=fill_minute,
                        symbol=sym,
                        delta_shares=delta,
                        price_usd=px,
                        notional_usd=notional,
                        regulatory_fee_usd=reg_fee,
                        slippage_usd=slip,
                        reason=reason,
                    )
                )
            shares[sym] = pos

        if reason == "rebalance":
            update_exposure_maxima(shares, prices)

        return fully_reached_target

    end_minute = session_length - policy.entry_cutoff_minutes_before_close
    loop_end = max(policy.start_minute, flatten_minute)
    for m in range(policy.start_minute, loop_end):
        # Execute scheduled delayed orders when the simulation clock reaches their fill minute.
        while pending_orders and pending_orders[0][0] <= m:
            active_retry_weights = pending_orders.pop(0)[1]
        if active_retry_weights is not None and apply_target_weights(active_retry_weights, m, "rebalance"):
            active_retry_weights = None

        for k in range(num_tranches):
            sk = slots[k]
            if sk is not None and slot_filled_minute[k] is None and m >= sk[1] + delay and shares[sk[0]] > 0:
                slot_filled_minute[k] = m
        for sym in list(exiting_symbols):
            if shares[sym] <= 0:
                exiting_symbols.discard(sym)

        # Mark open inventory strictly at the current simulation minute open.
        mark_open_positions(m)

        if (m - policy.start_minute) % policy.step_minutes != 0:
            continue

        allow_new_entries = m < end_minute
        fill_minute = m + delay
        bar_close: dict[str, float | None] = {
            sym: (signal_closes[sym][m] if (sym in signal_closes and m < len(signal_closes[sym])) else None)
            for sym in all_syms
        }
        lags = compute_intraday_sector_residuals_bps(bar_close, signal_first_open, betas, policy, signal_mode)
        eligible = [sym for sym in policy.universe if sym in lags]

        if signal_mode == "equal_weight_placebo":
            if m == policy.start_minute and allow_new_entries and eligible:
                pw: dict[str, float] = {sym: 0.0 for sym in all_syms}
                for sym in eligible:
                    bi = betas.get(sym, 1.0)
                    pw[sym] += 1.0 / (1.0 + bi)
                    pw[policy.hedge_symbol] -= bi / (1.0 + bi)
                sum_abs = sum(abs(v) for v in pw.values())
                if sum_abs > 0:
                    rotations += 1
                    if fill_minute < flatten_minute:
                        pending_orders.append((fill_minute, {k: v / sum_abs for k, v in pw.items()}))
            continue

        changed = False
        for k, threshold in enumerate(policy.entry_thresholds_bps):
            cur = slots[k]
            exited_this_bar = False
            if cur is not None:
                sym_cur, ent_m, _ = cur
                filled_at = slot_filled_minute[k]
                cur_lag = lags.get(sym_cur)
                convergence_exit = (
                    filled_at is not None
                    and m - filled_at >= policy.min_hold_minutes
                    and cur_lag is not None
                    and cur_lag <= policy.exit_threshold_bps
                )
                max_hold_exit = (
                    (m - filled_at >= policy.max_hold_minutes)
                    if filled_at is not None
                    else (m - ent_m >= policy.max_hold_minutes)
                )
                if convergence_exit or max_hold_exit:
                    slots[k] = None
                    slot_filled_minute[k] = None
                    changed = True
                    exited_this_bar = True
                    if not any(s is not None and s[0] == sym_cur for s in slots) and shares[sym_cur] > 0:
                        exiting_symbols.add(sym_cur)

            if allow_new_entries and not exited_this_bar and slots[k] is None and eligible:
                if policy.distinct_symbols_across_tranches:
                    taken = {s[0] for s in slots if s is not None}
                    candidates = [sym for sym in eligible if sym not in exiting_symbols and sym not in taken]
                else:
                    candidates = [sym for sym in eligible if sym not in exiting_symbols]
                if not candidates:
                    continue
                # Deterministic tie-break matching TS ascending lexicographical order.
                best_sym = min(candidates, key=lambda sym: (-lags[sym], sym))
                if lags[best_sym] >= threshold:
                    slots[k] = (best_sym, m, betas.get(best_sym, 1.0))
                    slot_filled_minute[k] = None
                    changed = True
                    rotations += 1

        if changed and fill_minute < flatten_minute:
            active = [s for s in slots if s is not None]
            pending_orders.append((fill_minute, compute_target_weights(active, betas, policy, hedge_mode)))

    apply_target_weights({}, flatten_minute, "eod_flatten")

    return SessionResult(
        date=date,
        session_length=session_length,
        flatten_minute=flatten_minute,
        gross_pnl_usd=gross_cash_flow,
        slippage_usd=slippage_usd,
        regulatory_fees_usd=regulatory_fees_usd,
        net_pnl_usd=gross_cash_flow - slippage_usd - regulatory_fees_usd,
        turnover_usd=turnover_usd,
        rotations=rotations,
        max_gross_notional_usd=max_gross,
        max_net_notional_usd=max_net,
        max_symbol_notional_usd=max_sym,
        max_participation_rate=max_part,
        ending_shares=shares,
        fills=tuple(fills),
    )


def simulate_relative_value_backtest(
    signal_sessions: Sequence[CleanFeedSession],
    exec_sessions: Sequence[CleanFeedSession],
    policy: RelativeValuePolicy,
    *,
    slippage_bps_per_side: float = 2.0,
    hedge_mode: HedgeMode = "smh",
    signal_mode: SignalMode = "laggard",
    execution_delay_minutes: int | None = None,
    eval_start: str | None = None,
    eval_end: str | None = None,
) -> list[SessionResult]:
    """Run strictly chronological backtest over aligned signal and execution sessions."""
    if len(signal_sessions) != len(exec_sessions):
        raise ValueError("signal_sessions and exec_sessions must have identical length")
    for s_day, e_day in zip(signal_sessions, exec_sessions, strict=True):
        if s_day.date != e_day.date:
            raise ValueError(f"Mismatched session dates: {s_day.date} vs {e_day.date}")

    results: list[SessionResult] = []
    for d in range(policy.warmup_days, len(signal_sessions)):
        sig = signal_sessions[d]
        if eval_start is not None and sig.date < eval_start:
            continue
        if eval_end is not None and sig.date > eval_end:
            continue
        prior_closes = [signal_sessions[k].closes for k in range(max(0, d - policy.beta_lookback_days), d)]
        betas = estimate_causal_sector_betas(prior_closes, policy)
        exc = exec_sessions[d]
        results.append(
            simulate_relative_value_session(
                date=sig.date,
                policy=policy,
                betas=betas,
                signal_closes=sig.closes,
                signal_first_open=sig.first_open,
                exec_opens=exc.opens,
                exec_volumes=exc.volumes,
                session_length=exc.session_length,
                slippage_bps_per_side=slippage_bps_per_side,
                hedge_mode=hedge_mode,
                signal_mode=signal_mode,
                execution_delay_minutes=execution_delay_minutes,
            )
        )
    return results


def summarize_backtest(
    results: Sequence[SessionResult],
    *,
    equity_calendar_sessions: int | None = None,
    recorded_calendar_sessions: int | None = None,
    bootstrap_draws: int = 10_000,
    bootstrap_seed: int = 42,
    is_split_count: int = 33,
) -> BacktestSummary:
    """Compute comprehensive risk-adjusted and robustness statistics over session results."""
    n = len(results)
    if n == 0:
        raise ValueError("cannot summarize empty backtest results")

    net = np.asarray([r.net_pnl_usd for r in results], dtype=np.float64)
    gross = np.asarray([r.gross_pnl_usd for r in results], dtype=np.float64)
    slip = np.asarray([r.slippage_usd for r in results], dtype=np.float64)
    rf = np.asarray([r.regulatory_fees_usd for r in results], dtype=np.float64)
    to = np.asarray([r.turnover_usd for r in results], dtype=np.float64)
    rots = np.asarray([r.rotations for r in results], dtype=np.float64)

    eq_days = n if equity_calendar_sessions is None else max(n, equity_calendar_sessions)
    rec_days = eq_days if recorded_calendar_sessions is None else max(eq_days, recorded_calendar_sessions)

    total_net = float(np.sum(net))
    avg_net = float(np.mean(net))
    std_net = float(np.std(net, ddof=0))
    sharpe = (avg_net / std_net * math.sqrt(252.0)) if std_net > 0 else 0.0

    cum = np.insert(np.cumsum(net), 0, 0.0)
    peaks = np.maximum.accumulate(cum)
    max_dd = float(np.max(peaks - cum))

    sorted_net = np.sort(net)
    ex1 = float((total_net - sorted_net[-1]) / (n - 1)) if n > 1 else avg_net
    ex3 = float((total_net - float(np.sum(sorted_net[-3:]))) / (n - 3)) if n > 3 else avg_net

    q_count = 4 if n >= 4 else 1
    chunks = np.array_split(net, q_count)
    quarter_means = tuple(float(np.mean(c)) for c in chunks)
    positive_quarters = sum(1 for q in quarter_means if q > 0)

    split = min(max(1, is_split_count), n)
    is_mean = float(np.mean(net[:split]))
    oos_mean = float(np.mean(net[split:])) if split < n else float("nan")

    rng = np.random.default_rng(bootstrap_seed)
    idx = rng.integers(0, n, size=(bootstrap_draws, n))
    boot_means = np.mean(net[idx], axis=1)
    p_pos = float(np.mean(boot_means > 0.0))
    ci_lo, ci_hi = np.percentile(boot_means, [2.5, 97.5])

    return BacktestSummary(
        eval_sessions=n,
        equity_calendar_sessions=eq_days,
        recorded_calendar_sessions=rec_days,
        total_gross_usd=float(np.sum(gross)),
        total_slippage_usd=float(np.sum(slip)),
        total_reg_fees_usd=float(np.sum(rf)),
        total_net_usd=total_net,
        avg_net_per_eval_day=avg_net,
        avg_net_per_equity_day=total_net / eq_days,
        avg_net_per_recorded_day=total_net / rec_days,
        delta_vs_paper_per_day=avg_net - BASELINE_PAPER_68D_AVG_USD,
        median_net_usd=float(np.median(net)),
        ex_best_1_avg_usd=ex1,
        ex_best_3_avg_usd=ex3,
        worst_day_usd=float(np.min(net)),
        best_day_usd=float(np.max(net)),
        win_rate=float(np.mean(net > 0.0)),
        annualized_sharpe=sharpe,
        max_drawdown_usd=max_dd,
        avg_turnover_usd=float(np.mean(to)),
        avg_rotations=float(np.mean(rots)),
        max_gross_notional_usd=max(r.max_gross_notional_usd for r in results),
        max_net_notional_usd=max(r.max_net_notional_usd for r in results),
        max_symbol_notional_usd=max(r.max_symbol_notional_usd for r in results),
        max_participation_rate=max(r.max_participation_rate for r in results),
        quarter_means_usd=quarter_means,
        positive_quarters=positive_quarters,
        is_mean_usd=is_mean,
        oos_mean_usd=oos_mean,
        bootstrap_p_positive=p_pos,
        bootstrap_ci95_low_usd=float(ci_lo),
        bootstrap_ci95_high_usd=float(ci_hi),
    )


def run_loso_audit(
    signal_sessions: Sequence[CleanFeedSession],
    exec_sessions: Sequence[CleanFeedSession],
    policy: RelativeValuePolicy,
    *,
    slippage_bps_per_side: float = 2.0,
    eval_start: str | None = None,
    eval_end: str | None = None,
) -> dict[str, BacktestSummary]:
    """Leave-one-symbol-out sensitivity audit across the full policy universe."""
    out: dict[str, BacktestSummary] = {}
    for drop_sym in policy.universe:
        sub_universe = tuple(s for s in policy.universe if s != drop_sym)
        base = asdict(policy)
        base["universe"] = sub_universe
        base["id"] = f"{policy.id}-drop-{drop_sym.lower()}"
        sub_policy = RelativeValuePolicy(**base)
        res = simulate_relative_value_backtest(
            signal_sessions,
            exec_sessions,
            sub_policy,
            slippage_bps_per_side=slippage_bps_per_side,
            eval_start=eval_start,
            eval_end=eval_end,
        )
        out[drop_sym] = summarize_backtest(res)
    return out


def main(argv: Sequence[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Evaluate Jev intraday relative-value convergence policy.")
    parser.add_argument("--data-dir", type=Path, required=True, help="Path containing iex/, sip/, and sessions.json")
    parser.add_argument("--preset", choices=sorted(POLICY_PRESETS.keys()), default="primary")
    parser.add_argument("--signal-feed", choices=("iex", "sip"), default="iex")
    parser.add_argument("--slippage-bps", type=float, default=2.0)
    parser.add_argument("--delay-minutes", type=int, default=1)
    parser.add_argument("--hedge-mode", choices=("smh", "peers"), default="smh")
    parser.add_argument("--signal-mode", choices=("laggard", "leader", "equal_weight_placebo"), default="laggard")
    parser.add_argument("--eval-start", type=str, default=None)
    parser.add_argument("--eval-end", type=str, default=None)
    parser.add_argument("--show-daily", action="store_true")
    args = parser.parse_args(argv)

    policy = POLICY_PRESETS[args.preset]
    all_syms = (*policy.universe, policy.hedge_symbol)
    sip_sessions = load_clean_feed_sessions(args.data_dir, "sip", all_syms)
    sig_sessions = (
        sip_sessions if args.signal_feed == "sip" else load_clean_feed_sessions(args.data_dir, "iex", all_syms)
    )
    sessions_json_path = args.data_dir / "sessions.json"
    recorded_count = (
        len(json.loads(sessions_json_path.read_text(encoding="utf-8")))
        if sessions_json_path.exists()
        else len(sip_sessions)
    )

    results = simulate_relative_value_backtest(
        sig_sessions,
        sip_sessions,
        policy,
        slippage_bps_per_side=args.slippage_bps,
        hedge_mode=args.hedge_mode,
        signal_mode=args.signal_mode,
        execution_delay_minutes=args.delay_minutes,
        eval_start=args.eval_start,
        eval_end=args.eval_end,
    )
    summary = summarize_backtest(
        results,
        equity_calendar_sessions=len(sip_sessions)
        if (args.eval_start is None and args.eval_end is None)
        else len(results),
        recorded_calendar_sessions=recorded_count
        if (args.eval_start is None and args.eval_end is None)
        else len(results),
    )

    print(f"Policy: {policy.id} (hash={policy.policy_hash()})")
    print(
        f"Config: feed={args.signal_feed}->sip delay={args.delay_minutes}m "
        f"slip={args.slippage_bps:.2f}bp/side hedge={args.hedge_mode} mode={args.signal_mode}"
    )
    print(
        f"Total Net: ${summary.total_net_usd:+,.2f} over {summary.eval_sessions} eval days "
        f"(Gross=${summary.total_gross_usd:+,.2f}, Slip=${summary.total_slippage_usd:,.2f}, "
        f"RegFees=${summary.total_reg_fees_usd:,.2f})"
    )
    print(
        f"Avg/eval: ${summary.avg_net_per_eval_day:+,.2f}/d | "
        f"Avg/eq({summary.equity_calendar_sessions}): ${summary.avg_net_per_equity_day:+,.2f}/d | "
        f"Avg/rec({summary.recorded_calendar_sessions}): ${summary.avg_net_per_recorded_day:+,.2f}/d | "
        f"Delta vs PAPER(-$105.17/d): ${summary.delta_vs_paper_per_day:+,.2f}/d"
    )
    print(
        f"Med=${summary.median_net_usd:+,.2f} Ex1=${summary.ex_best_1_avg_usd:+,.2f} "
        f"Ex3=${summary.ex_best_3_avg_usd:+,.2f} SR={summary.annualized_sharpe:+.2f} "
        f"Win={100.0 * summary.win_rate:.1f}% DD=${summary.max_drawdown_usd:,.2f} "
        f"Worst=${summary.worst_day_usd:+,.2f} Best=${summary.best_day_usd:+,.2f}"
    )
    q_str = ", ".join(f"${q:+.0f}" for q in summary.quarter_means_usd)
    print(f"Quarters ({summary.positive_quarters}/{len(summary.quarter_means_usd)}): [{q_str}]")
    print(
        f"Bootstrap 95% CI: [${summary.bootstrap_ci95_low_usd:+,.2f}, ${summary.bootstrap_ci95_high_usd:+,.2f}] "
        f"P(>0)={100.0 * summary.bootstrap_p_positive:.2f}%"
    )
    print(
        f"Risk: MaxGross=${summary.max_gross_notional_usd:,.0f} MaxNet=${summary.max_net_notional_usd:,.0f} "
        f"MaxSym=${summary.max_symbol_notional_usd:,.0f} MaxPart={100.0 * summary.max_participation_rate:.2f}%"
    )
    if args.show_daily:
        for r in results:
            print(
                f"  {r.date}: gross=${r.gross_pnl_usd:+8.2f} slip=${r.slippage_usd:6.2f} "
                f"reg=${r.regulatory_fees_usd:5.2f} net=${r.net_pnl_usd:+8.2f} rot={r.rotations:2d}"
            )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
