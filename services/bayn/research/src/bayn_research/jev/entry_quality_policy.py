"""Standalone, protocol-invariant Jev entry quality selection policy and causal replay engine.

Pure-stdlib research module. Never submits orders, reads credentials, accesses databases,
or modifies live execution state.

Design notes:
- Uses protocol-invariant raw geometry (`raw_rr = plan_target_bps / plan_stop_bps`) rather than
  version-dependent `modeledRR` (whose slippage deduction varies across protocol versions).
- Strictly causal two-phase replay:
  1. Decision-time selection commits the top-ranked pre-decision eligible candidate using ONLY
     decision-time state and portfolio headroom (never inspecting future execution bars).
  2. Execution processes only that committed candidate on the subsequent full minute open
     (`floor(t) + 1 + entry_delay_bars`) with adverse slippage, nonzero bar volume, and
     downward-only clamping from execution-time risk/notional/participation limits.
- Exit handling enforces stop-before-target on ambiguous bars, gap-through stop fills at bar
  open, causal BE ratchet armed strictly after bar completion, post-stop cooldown on ALL
  protective stop exits (including `BE_STOP` and `BE_STOP_GAP`), and explicit handling when
  the scheduled time-exit bar is missing or zero-volume (never backdating exits).
"""

from __future__ import annotations

import argparse
import base64
import gzip
import hashlib
import json
import math
import random
from collections import Counter, defaultdict
from collections.abc import Mapping, Sequence
from dataclasses import asdict, dataclass
from decimal import Decimal
from pathlib import Path
from typing import Any, Literal

DEFAULT_STARTING_EQUITY_USD = 100_000.0
DEFAULT_SHORT_COLLATERAL_RATIO = 1.5
EXCLUDED_BREAKDOWN_SETUPS: tuple[str, ...] = ("BASE_BREAKDOWN", "ORB30_BREAKDOWN_SHORT")

# Matches services/bayn/src/jev/portfolio-risk-allocator.ts
SYMBOL_CLUSTERS: dict[str, str] = {
    "AMD": "SEMICONDUCTORS",
    "AVGO": "SEMICONDUCTORS",
    "COHR": "SEMICONDUCTORS",
    "CRDO": "SEMICONDUCTORS",
    "INTC": "SEMICONDUCTORS",
    "LITE": "SEMICONDUCTORS",
    "MRVL": "SEMICONDUCTORS",
    "MU": "SEMICONDUCTORS",
    "NVDA": "SEMICONDUCTORS",
    "SMH": "SEMICONDUCTORS",
    "SNDK": "SEMICONDUCTORS",
    "WDC": "SEMICONDUCTORS",
    "AAPL": "MEGACAP_TECH",
    "AMZN": "MEGACAP_TECH",
    "GOOGL": "MEGACAP_TECH",
    "META": "MEGACAP_TECH",
    "MSFT": "MEGACAP_TECH",
    "NFLX": "MEGACAP_TECH",
    "TSLA": "MEGACAP_TECH",
    "IWM": "BROAD_INDEX",
    "QQQ": "BROAD_INDEX",
    "SPY": "BROAD_INDEX",
}

# Matches services/bayn/src/strategy/execution-model/fees.ts
SEC_SELL_BPS = 0.206
CAT_PER_SHARE_USD = 0.000003
TAF_SELL_PER_SHARE_USD = 0.000195
TAF_MAX_PER_ORDER_USD = 9.79

BPS_SCALE = 10_000.0
BPS_SCALE_DEC = Decimal("10000")
BAR_PRICE_SCALE = 10_000.0
CASH_EPSILON_USD = 1e-9


def _dec(value: float) -> Decimal:
    return Decimal(str(value))


def _floor_div_shares(budget: float, unit: Decimal | float) -> int:
    if budget <= 0.0:
        return 0
    denom = unit if isinstance(unit, Decimal) else _dec(unit)
    if denom <= 0:
        return 0
    return int(_dec(budget) // denom)


UnknownShortBidDepthPolicy = Literal["fail_closed", "allow_unverified"]
IncompleteExitPolicy = Literal["raise", "mark_incomplete"]
PolicyMode = Literal["cushion_regime", "v52_control"]

STOP_EXIT_REASONS: frozenset[str] = frozenset({"STOP", "STOP_GAP", "BE_STOP", "BE_STOP_GAP"})


class IncompleteExitCoverageError(ValueError):
    """Raised when a required scheduled time-exit bar is missing or has zero volume."""


@dataclass(frozen=True)
class JevEntryCandidate:
    """Recorded pre-decision Jev entry candidate."""

    session_date: str
    minutes_after_open: float
    symbol: str
    direction: int
    setup: str
    entry_proxy_usd: float
    stop_usd: float
    profit_target_usd: float
    modeled_rr: float
    composite: float
    setup_noul: float
    stop_noul: float
    regime: str
    spread_bps: float
    displayed_bid_shares: float
    protocol_version: str

    def __post_init__(self) -> None:
        if self.direction not in (-1, 1):
            raise ValueError(f"direction must be +1 or -1, got {self.direction!r}")
        if self.entry_proxy_usd <= 0.0:
            raise ValueError(f"entry_proxy_usd must be positive, got {self.entry_proxy_usd!r}")

    @classmethod
    def from_tape_row(cls, row: Sequence[Any]) -> JevEntryCandidate:
        if len(row) != 16:
            raise ValueError(f"Expected 16-element tape signal row, got {len(row)}")
        return cls(
            session_date=str(row[0]),
            minutes_after_open=float(row[1]),
            symbol=str(row[2]),
            direction=int(row[3]),
            setup=str(row[4]),
            entry_proxy_usd=float(row[5]),
            stop_usd=float(row[6]),
            profit_target_usd=float(row[7]),
            modeled_rr=float(row[8]),
            composite=float(row[9]),
            setup_noul=float(row[10]),
            stop_noul=float(row[11]),
            regime=str(row[12]),
            spread_bps=float(row[13]),
            displayed_bid_shares=float(row[14]),
            protocol_version=str(row[15]),
        )

    @property
    def plan_stop_distance_usd(self) -> float:
        return abs(self.entry_proxy_usd - self.stop_usd)

    @property
    def plan_target_distance_usd(self) -> float:
        return abs(self.profit_target_usd - self.entry_proxy_usd)

    @property
    def plan_stop_bps_dec(self) -> Decimal:
        entry = _dec(self.entry_proxy_usd)
        return abs(entry - _dec(self.stop_usd)) * BPS_SCALE_DEC / entry

    @property
    def plan_target_bps_dec(self) -> Decimal:
        entry = _dec(self.entry_proxy_usd)
        return abs(_dec(self.profit_target_usd) - entry) * BPS_SCALE_DEC / entry

    @property
    def raw_rr_dec(self) -> Decimal:
        stop_dist = abs(_dec(self.entry_proxy_usd) - _dec(self.stop_usd))
        if stop_dist <= 0:
            return Decimal("0")
        return abs(_dec(self.profit_target_usd) - _dec(self.entry_proxy_usd)) / stop_dist

    @property
    def plan_stop_bps(self) -> float:
        return float(self.plan_stop_bps_dec)

    @property
    def plan_target_bps(self) -> float:
        return float(self.plan_target_bps_dec)

    @property
    def raw_rr(self) -> float:
        return float(self.raw_rr_dec)

    @property
    def min_noul(self) -> float:
        return min(self.setup_noul, self.stop_noul)

    @property
    def cluster(self) -> str:
        return SYMBOL_CLUSTERS.get(self.symbol, "OTHER")


@dataclass(frozen=True)
class JevEntryQualityPolicy:
    """Real-time, pre-decision Jev entry quality selection and ordering policy."""

    policy_mode: PolicyMode
    name: str
    excluded_setups: tuple[str, ...] = EXCLUDED_BREAKDOWN_SETUPS
    min_target_bps: float = 10.0
    min_stop_bps: float = 30.0
    max_stop_bps: float = 120.0
    morning_cutoff_minutes: float = 150.0
    morning_low_raw_rr_max_exclusive: float = 0.55
    morning_high_raw_rr_min_inclusive: float = 1.00
    afternoon_cutoff_minutes: float = 330.0
    afternoon_low_raw_rr_max_exclusive: float = 0.35
    v52_dead_zone_min_inclusive: float = 0.25
    v52_dead_zone_max_exclusive: float = 0.50
    v52_wide_stop_bps: float = 75.0
    v52_wide_stop_min_rr: float = 0.50
    min_short_bid_depth_coverage_bps: float = 9_000.0

    def __post_init__(self) -> None:
        if self.policy_mode not in ("cushion_regime", "v52_control"):
            raise ValueError(f"Unsupported policy_mode: {self.policy_mode!r}")
        if self.min_target_bps < 0.0:
            raise ValueError("min_target_bps must be non-negative")
        if self.min_stop_bps < 0.0 or self.max_stop_bps <= self.min_stop_bps:
            raise ValueError("Require 0 <= min_stop_bps < max_stop_bps")
        if self.morning_cutoff_minutes < 0.0 or self.afternoon_cutoff_minutes < self.morning_cutoff_minutes:
            raise ValueError("Require 0 <= morning_cutoff_minutes <= afternoon_cutoff_minutes")
        if self.morning_low_raw_rr_max_exclusive < 0.0:
            raise ValueError("morning_low_raw_rr_max_exclusive must be non-negative")
        if self.morning_high_raw_rr_min_inclusive < self.morning_low_raw_rr_max_exclusive:
            raise ValueError("morning_high_raw_rr_min_inclusive must be >= morning_low_raw_rr_max_exclusive")
        if self.afternoon_low_raw_rr_max_exclusive < 0.0:
            raise ValueError("afternoon_low_raw_rr_max_exclusive must be non-negative")
        if not (0.0 <= self.v52_dead_zone_min_inclusive < self.v52_dead_zone_max_exclusive):
            raise ValueError("Require 0 <= v52_dead_zone_min_inclusive < v52_dead_zone_max_exclusive")
        if not (0.0 < self.min_short_bid_depth_coverage_bps <= BPS_SCALE):
            raise ValueError("min_short_bid_depth_coverage_bps must lie in (0, 10000]")

    def canonical_hash(self) -> str:
        payload = json.dumps(asdict(self), sort_keys=True, separators=(",", ":"))
        return hashlib.sha256(payload.encode("utf-8")).hexdigest()


CUSHION_REGIME_ENTRY_QUALITY_POLICY = JevEntryQualityPolicy(
    policy_mode="cushion_regime",
    name="cushion-regime-entry-quality-v1",
    excluded_setups=EXCLUDED_BREAKDOWN_SETUPS,
    min_target_bps=10.0,
    min_stop_bps=30.0,
    max_stop_bps=120.0,
    morning_cutoff_minutes=150.0,
    morning_low_raw_rr_max_exclusive=0.55,
    morning_high_raw_rr_min_inclusive=1.00,
    afternoon_cutoff_minutes=330.0,
    afternoon_low_raw_rr_max_exclusive=0.35,
    min_short_bid_depth_coverage_bps=9_000.0,
)

MORNING_CUSHION_REGIME_ENTRY_QUALITY_POLICY = JevEntryQualityPolicy(
    policy_mode="cushion_regime",
    name="morning-cushion-regime-entry-quality-v1",
    excluded_setups=EXCLUDED_BREAKDOWN_SETUPS,
    min_target_bps=10.0,
    min_stop_bps=30.0,
    max_stop_bps=120.0,
    morning_cutoff_minutes=150.0,
    morning_low_raw_rr_max_exclusive=0.55,
    morning_high_raw_rr_min_inclusive=1.00,
    afternoon_cutoff_minutes=150.0,
    afternoon_low_raw_rr_max_exclusive=0.0,
    min_short_bid_depth_coverage_bps=9_000.0,
)

# Matches services/bayn/src/jev/intraday-alpha-filter.ts (v52TimedCooldownIntradayAlphaFilterPolicy).
V52_MORNING_CONTROL_POLICY = JevEntryQualityPolicy(
    policy_mode="v52_control",
    name="v52-morning-control",
    excluded_setups=EXCLUDED_BREAKDOWN_SETUPS,
    min_target_bps=10.0,
    morning_cutoff_minutes=150.0,
    v52_dead_zone_min_inclusive=0.25,
    v52_dead_zone_max_exclusive=0.50,
    v52_wide_stop_bps=75.0,
    v52_wide_stop_min_rr=0.50,
    min_short_bid_depth_coverage_bps=9_000.0,
)

POLICY_REGISTRY: dict[str, JevEntryQualityPolicy] = {
    "cushion_regime": CUSHION_REGIME_ENTRY_QUALITY_POLICY,
    "morning_cushion_regime": MORNING_CUSHION_REGIME_ENTRY_QUALITY_POLICY,
    "v52_control": V52_MORNING_CONTROL_POLICY,
}


@dataclass(frozen=True)
class JevEntryQualityDecision:
    """Evaluation output for a single pre-decision candidate."""

    candidate: JevEntryCandidate
    admitted: bool
    rejection_reasons: tuple[str, ...]
    plan_stop_bps: float
    plan_target_bps: float
    raw_rr: float
    session_bucket: str
    rank_key: tuple[Any, ...]


@dataclass(frozen=True)
class ReplayConfig:
    """Portfolio and execution settings for strictly causal 1-minute bar replay."""

    starting_equity_usd: float = DEFAULT_STARTING_EQUITY_USD
    slippage_bps_per_side: float = 2.0
    entry_delay_bars: int = 0
    max_participation_rate: float = 0.25
    target_extension_multiplier: float = 1.5
    be_trigger_bps: float = 20.0
    be_buffer_bps: float = 5.0
    max_holding_minutes: int = 45
    flatten_minute: int = 385
    max_concurrent_positions: int = 4
    max_gross_weight: float = 1.50
    max_net_weight: float = 1.00
    max_open_risk_bps: float = 180.0
    max_position_weight: float = 0.50
    max_same_dir_per_cluster: int = 2
    risk_budget_bps: float = 45.0
    hard_halt_drawdown_bps: float = 180.0
    post_stop_cooldown_minutes: float = 15.0
    min_plan_stop_bps: float = 15.0
    min_effective_stop_bps: float = 15.0
    include_taf: bool = True
    compound_daily_equity: bool = False
    enforce_funding_cap: bool = True
    short_collateral_ratio: float = DEFAULT_SHORT_COLLATERAL_RATIO
    unknown_short_bid_depth_policy: UnknownShortBidDepthPolicy = "fail_closed"
    incomplete_exit_policy: IncompleteExitPolicy = "raise"

    def __post_init__(self) -> None:
        if self.starting_equity_usd <= 0.0:
            raise ValueError(f"starting_equity_usd must be positive, got {self.starting_equity_usd!r}")
        if self.slippage_bps_per_side < 0.0:
            raise ValueError("slippage_bps_per_side must be non-negative")
        if self.entry_delay_bars < 0:
            raise ValueError("entry_delay_bars must be non-negative")
        if not (0.0 < self.max_participation_rate <= 1.0):
            raise ValueError("max_participation_rate must lie in (0, 1]")
        if self.max_holding_minutes < 0:
            raise ValueError("max_holding_minutes must be non-negative")
        if self.max_concurrent_positions < 1:
            raise ValueError("max_concurrent_positions must be >= 1")
        if self.hard_halt_drawdown_bps <= 0.0:
            raise ValueError("hard_halt_drawdown_bps must be positive")
        if self.short_collateral_ratio <= 1.0:
            raise ValueError(f"short_collateral_ratio must be > 1.0, got {self.short_collateral_ratio!r}")
        if self.unknown_short_bid_depth_policy not in ("fail_closed", "allow_unverified"):
            raise ValueError(f"Unsupported unknown_short_bid_depth_policy: {self.unknown_short_bid_depth_policy!r}")
        if self.incomplete_exit_policy not in ("raise", "mark_incomplete"):
            raise ValueError(f"Unsupported incomplete_exit_policy: {self.incomplete_exit_policy!r}")


@dataclass(frozen=True)
class IncompleteExit:
    """Record of an entered trade whose required scheduled exit bar was unavailable."""

    session_date: str
    decision_minute: float
    entry_minute: int
    required_exit_minute: int
    last_observed_minute: int
    last_observed_close: float
    symbol: str
    direction: int
    shares: int
    entry_price: float
    notional_usd: float
    reason: str


@dataclass(frozen=True)
class SimulatedTrade:
    """Closed trade receipt produced by the causal replay engine."""

    session_date: str
    decision_minute: float
    entry_minute: int
    exit_minute: int
    symbol: str
    direction: int
    cluster: str
    setup: str
    shares: int
    entry_price: float
    exit_price: float
    notional_usd: float
    risk_usd: float
    gross_pnl_usd: float
    fees_usd: float
    net_pnl_usd: float
    exit_reason: str
    is_stop: bool
    interior_missing_bars: int = 0
    short_bid_depth_unverified: bool = False


@dataclass(frozen=True)
class ReplaySummary:
    """Aggregate summary across every requested date (including idle dates)."""

    complete: bool
    total_pnl_usd: float
    mean_daily_pnl_usd: float
    worst_day_pnl_usd: float
    best_day_pnl_usd: float
    mean_ex_best_day_pnl_usd: float
    max_drawdown_usd: float
    trade_count: int
    win_rate: float
    positive_days: int
    negative_days: int
    idle_days: int
    daily_pnl: dict[str, float]
    trades: tuple[SimulatedTrade, ...]
    incomplete_exits: tuple[IncompleteExit, ...]
    skip_counts: dict[str, int]
    missing_entry_bar_count: int
    unverified_short_depth_trades: int
    trades_with_interior_gaps: int


@dataclass(frozen=True)
class _OpenPosition:
    symbol: str
    direction: int
    cluster: str
    notional_usd: float
    risk_usd: float
    release_minute: float
    trade: SimulatedTrade | None


@dataclass(frozen=True)
class _PendingEntry:
    decision: JevEntryQualityDecision
    decision_minute: float
    entry_minute: int
    symbol: str
    direction: int
    cluster: str
    planned_shares: int
    notional_usd: float
    risk_usd: float
    trade_risk_budget: float
    trade_notional_cap: float
    short_depth_unverified: bool


def _compute_headroom(
    direction: int,
    open_positions: Sequence[_OpenPosition],
    pending_entries: Sequence[_PendingEntry],
    eq: float,
    cash: float,
    day_peak: float,
    cfg: ReplayConfig,
) -> tuple[float, float, float]:
    held_gross = sum(p.notional_usd for p in open_positions) + sum(pe.notional_usd for pe in pending_entries)
    open_net = sum(p.direction * p.notional_usd for p in open_positions)
    # Never credit unfilled opposite-side pending reservations as net-exposure offsets.
    same_dir_pending = sum(pe.notional_usd for pe in pending_entries if pe.direction == direction)
    held_risk = sum(p.risk_usd for p in open_positions) + sum(pe.risk_usd for pe in pending_entries)
    open_short_collateral = sum(
        cfg.short_collateral_ratio * p.notional_usd for p in open_positions if p.direction == -1
    )
    pending_funding_used = sum(
        pe.notional_usd if pe.direction == 1 else (cfg.short_collateral_ratio - 1.0) * pe.notional_usd
        for pe in pending_entries
    )
    available_cash = cash - open_short_collateral - pending_funding_used

    rem_gross = max(0.0, eq * cfg.max_gross_weight - held_gross)
    rem_net = (
        max(0.0, eq * cfg.max_net_weight - open_net - same_dir_pending)
        if direction == 1
        else max(0.0, eq * cfg.max_net_weight + open_net - same_dir_pending)
    )
    rem_risk = max(0.0, eq * (cfg.max_open_risk_bps / BPS_SCALE) - held_risk)

    dd_bps = (day_peak - eq) / day_peak * BPS_SCALE if day_peak > 0.0 else 0.0
    throttle = max(0.0, 1.0 - dd_bps / cfg.hard_halt_drawdown_bps)
    trade_risk_budget = min(eq * (cfg.risk_budget_bps / BPS_SCALE) * throttle, rem_risk)
    trade_notional_cap = min(eq * cfg.max_position_weight, rem_gross, rem_net)
    if cfg.enforce_funding_cap:
        if available_cash <= 0.0:
            funding_notional = 0.0
        elif direction == -1:
            # Short proceeds stay in ledger cash and fund part of segregated collateral.
            funding_notional = available_cash / (cfg.short_collateral_ratio - 1.0)
        else:
            funding_notional = available_cash
        trade_notional_cap = min(trade_notional_cap, funding_notional)
    return trade_risk_budget, trade_notional_cap, available_cash


def _settle_positions(
    cur_t: float,
    open_positions: list[_OpenPosition],
    eq: float,
    cash: float,
    day_peak: float,
    halted: bool,
    day_pnl: float,
    last_stop_complete_min: dict[tuple[str, int], int],
    hard_halt_drawdown_bps: float,
) -> tuple[list[_OpenPosition], float, float, float, bool, float]:
    # Capital, slot, and cooldown release ONLY once exit bar is complete (exit_minute + 1 <= cur_t).
    # Incomplete exits carry release_minute = inf and never release early.
    closing = [p for p in open_positions if p.release_minute <= cur_t]
    remaining = [p for p in open_positions if p.release_minute > cur_t]
    for pos in sorted(closing, key=lambda x: x.release_minute):
        trade = pos.trade
        if trade is None:
            continue
        if trade.direction == 1:
            cash += trade.notional_usd + trade.net_pnl_usd
        else:
            cash += -trade.notional_usd + trade.net_pnl_usd
        eq += trade.net_pnl_usd
        day_pnl += trade.net_pnl_usd
        if eq > day_peak:
            day_peak = eq
        if day_peak > 0.0 and (day_peak - eq) / day_peak * BPS_SCALE >= hard_halt_drawdown_bps:
            halted = True
        if trade.is_stop:
            last_stop_complete_min[(trade.symbol, trade.direction)] = trade.exit_minute + 1
    return remaining, eq, cash, day_peak, halted, day_pnl


def _compute_rank_key(candidate: JevEntryCandidate, policy: JevEntryQualityPolicy) -> tuple[Any, ...]:
    if policy.policy_mode == "v52_control":
        comp_term = candidate.composite * min(candidate.modeled_rr, 2.0) if candidate.composite > 0.0 else 0.0
        return (comp_term, candidate.min_noul, -candidate.plan_stop_bps, candidate.symbol)
    comp_term = candidate.composite * min(candidate.raw_rr, 2.0) if candidate.composite > 0.0 else 0.0
    asym = 1.0 if candidate.raw_rr >= 1.0 else 0.0
    return (
        comp_term,
        candidate.min_noul,
        asym,
        min(candidate.raw_rr, 2.0),
        candidate.plan_stop_bps,
        candidate.symbol,
    )


def evaluate_entry_quality(
    candidate: JevEntryCandidate,
    policy: JevEntryQualityPolicy = CUSHION_REGIME_ENTRY_QUALITY_POLICY,
) -> JevEntryQualityDecision:
    """Evaluate a single pre-decision candidate against the entry quality policy."""
    stop_bps_dec = candidate.plan_stop_bps_dec
    target_bps_dec = candidate.plan_target_bps_dec
    raw_rr_dec = candidate.raw_rr_dec
    stop_bps = float(stop_bps_dec)
    target_bps = float(target_bps_dec)
    raw_rr = float(raw_rr_dec)
    t_min = candidate.minutes_after_open
    reasons: list[str] = []

    if t_min < policy.morning_cutoff_minutes:
        session_bucket = "MORNING"
    elif t_min < policy.afternoon_cutoff_minutes:
        session_bucket = "AFTERNOON"
    else:
        session_bucket = "CLOSED"

    if candidate.setup in policy.excluded_setups:
        reasons.append("SETUP_EXCLUDED")
    if target_bps_dec < _dec(policy.min_target_bps):
        reasons.append("TARGET_BELOW_MINIMUM")

    if policy.policy_mode == "v52_control":
        if t_min >= policy.morning_cutoff_minutes:
            reasons.append("PAST_MORNING_CUTOFF")
        if (
            _dec(policy.v52_dead_zone_min_inclusive)
            <= _dec(candidate.modeled_rr)
            < _dec(policy.v52_dead_zone_max_exclusive)
        ):
            reasons.append("MODELED_RR_DEAD_ZONE")
        if stop_bps_dec >= _dec(policy.v52_wide_stop_bps) and _dec(candidate.modeled_rr) < _dec(
            policy.v52_wide_stop_min_rr
        ):
            reasons.append("WIDE_STOP_LOW_MODELED_RR")
    else:
        if stop_bps_dec < _dec(policy.min_stop_bps):
            reasons.append("STOP_BELOW_CUSHION_MINIMUM")
        elif stop_bps_dec >= _dec(policy.max_stop_bps):
            reasons.append("STOP_ABOVE_CUSHION_MAXIMUM")

        if session_bucket == "MORNING":
            in_low = raw_rr_dec < _dec(policy.morning_low_raw_rr_max_exclusive)
            in_high = raw_rr_dec >= _dec(policy.morning_high_raw_rr_min_inclusive)
            if not (in_low or in_high):
                reasons.append("MORNING_RAW_RR_DEAD_ZONE")
        elif session_bucket == "AFTERNOON":
            if raw_rr_dec >= _dec(policy.afternoon_low_raw_rr_max_exclusive):
                reasons.append("AFTERNOON_RAW_RR_ABOVE_MAX")
        else:
            reasons.append("PAST_ENTRY_CUTOFF")

    return JevEntryQualityDecision(
        candidate=candidate,
        admitted=len(reasons) == 0,
        rejection_reasons=tuple(reasons),
        plan_stop_bps=stop_bps,
        plan_target_bps=target_bps,
        raw_rr=raw_rr,
        session_bucket=session_bucket,
        rank_key=_compute_rank_key(candidate, policy),
    )


def select_and_order_entries(
    candidates: Sequence[JevEntryCandidate],
    policy: JevEntryQualityPolicy = CUSHION_REGIME_ENTRY_QUALITY_POLICY,
    limit: int = 1,
) -> list[JevEntryQualityDecision]:
    """Filter and deterministically rank simultaneous pre-decision candidates."""
    if limit <= 0:
        return []
    admitted = [d for c in candidates if (d := evaluate_entry_quality(c, policy)).admitted]
    admitted.sort(key=lambda decision: decision.rank_key, reverse=True)
    return admitted[:limit]


def calculate_regulatory_fees(
    shares: int,
    buy_notional_usd: float,
    sell_notional_usd: float,
    include_taf: bool = True,
) -> float:
    """Calculate SEC, CAT, and optional FINRA TAF regulatory fees for an equity round trip."""
    if shares <= 0:
        return 0.0
    sec_fee = max(0.0, sell_notional_usd) * (SEC_SELL_BPS / BPS_SCALE)
    cat_fee = shares * CAT_PER_SHARE_USD * 2.0
    taf_fee = min(TAF_MAX_PER_ORDER_USD, shares * TAF_SELL_PER_SHARE_USD) if include_taf else 0.0
    return sec_fee + cat_fee + taf_fee


def _execute_pending_entry(
    pe: _PendingEntry,
    day: str,
    bars: Mapping[str, Mapping[str, Sequence[float]]],
    cfg: ReplayConfig,
    skip_counts: Counter[str],
    incomplete_exits: list[IncompleteExit],
) -> tuple[_OpenPosition | None, SimulatedTrade | None, float, bool, bool, bool]:
    """Execute a committed pending entry at its scheduled bar.

    Returns ``(open_position, completed_trade, cash_delta, missing_entry_bar, unverified_short, has_interior_gap)``.
    """
    cand = pe.decision.candidate
    sym = pe.symbol
    direction = pe.direction
    cluster = pe.cluster
    m_ent = pe.entry_minute

    bmap = bars.get(f"{day}_{sym}", {})
    eb = bmap.get(str(m_ent))
    if eb is None:
        skip_counts["MISSING_ENTRY_BAR"] += 1
        return None, None, 0.0, True, False, False
    if eb[4] <= 0:
        skip_counts["ZERO_VOLUME_ENTRY_BAR"] += 1
        return None, None, 0.0, False, False, False

    open_price = float(eb[0]) / BAR_PRICE_SCALE
    fill_in = open_price * (1.0 + direction * cfg.slippage_bps_per_side / BPS_SCALE)

    eff_stop_dec = (_dec(fill_in) - _dec(cand.stop_usd)) if direction == 1 else (_dec(cand.stop_usd) - _dec(fill_in))
    if eff_stop_dec <= 0 or (eff_stop_dec * BPS_SCALE_DEC / _dec(fill_in)) < _dec(cfg.min_effective_stop_bps):
        skip_counts["EFFECTIVE_STOP_FLOOR"] += 1
        return None, None, 0.0, False, False, False

    orig_tgt_dist = cand.plan_target_distance_usd
    ext_tgt = cand.entry_proxy_usd + direction * orig_tgt_dist * cfg.target_extension_multiplier
    if (direction == 1 and fill_in >= ext_tgt) or (direction == -1 and fill_in <= ext_tgt):
        skip_counts["ALREADY_PAST_TARGET"] += 1
        return None, None, 0.0, False, False, False

    # Execution-time checks only clamp downward within the pending entry's reservation.
    plan_stop_dec = abs(_dec(cand.entry_proxy_usd) - _dec(cand.stop_usd))
    sizing_stop_dec = max(plan_stop_dec, eff_stop_dec)
    sizing_stop = float(sizing_stop_dec)
    exec_shares = min(
        pe.planned_shares,
        _floor_div_shares(min(pe.trade_risk_budget, pe.risk_usd), sizing_stop_dec),
        _floor_div_shares(min(pe.trade_notional_cap, pe.notional_usd), fill_in),
    )
    if exec_shares < 1:
        skip_counts["EXEC_NO_CAPACITY"] += 1
        return None, None, 0.0, False, False, False
    max_part_shares = math.floor(float(eb[4]) * cfg.max_participation_rate)
    shares = min(exec_shares, max_part_shares)
    if shares < 1:
        skip_counts["PARTICIPATION_CAP_ZERO"] += 1
        return None, None, 0.0, False, False, False

    # Phase 3: exit walk with zero-volume bar rejection, deadline-open time exits, and stop-before-target.
    cur_stop = cand.stop_usd
    be_armed = False
    end_min = min(m_ent + cfg.max_holding_minutes, cfg.flatten_minute)
    exit_price: float | None = None
    exit_minute = m_ent
    exit_reason = "TIME"
    interior_missing_bars = 0
    last_bar = eb
    last_m = m_ent

    for m in range(m_ent, end_min + 1):
        bar = bmap.get(str(m))
        if bar is None or bar[4] <= 0:
            interior_missing_bars += 1
            continue
        last_bar = bar
        last_m = m
        bo = float(bar[0]) / BAR_PRICE_SCALE
        bh = float(bar[1]) / BAR_PRICE_SCALE
        bl = float(bar[2]) / BAR_PRICE_SCALE

        # Scheduled holding/flatten exits execute at the deadline bar's open before intrabar movement.
        if m == end_min and m > m_ent:
            exit_price = bo * (1.0 - direction * cfg.slippage_bps_per_side / BPS_SCALE)
            exit_minute = m
            exit_reason = "TIME"
            break

        if m > m_ent:
            if (direction == 1 and bo <= cur_stop) or (direction == -1 and bo >= cur_stop):
                exit_price = bo * (1.0 - direction * cfg.slippage_bps_per_side / BPS_SCALE)
                exit_minute = m
                exit_reason = "BE_STOP_GAP" if be_armed else "STOP_GAP"
                break
            if (direction == 1 and bo >= ext_tgt) or (direction == -1 and bo <= ext_tgt):
                exit_price = ext_tgt * (1.0 - direction * cfg.slippage_bps_per_side / BPS_SCALE)
                exit_minute = m
                exit_reason = "TARGET_GAP"
                break

        hit_stop = (direction == 1 and bl <= cur_stop) or (direction == -1 and bh >= cur_stop)
        hit_tgt = (direction == 1 and bh >= ext_tgt) or (direction == -1 and bl <= ext_tgt)
        # Conservative stop-before-target ordering on ambiguous bars.
        if hit_stop:
            exit_price = cur_stop * (1.0 - direction * cfg.slippage_bps_per_side / BPS_SCALE)
            exit_minute = m
            exit_reason = "BE_STOP" if be_armed else "STOP"
            break
        if hit_tgt:
            exit_price = ext_tgt * (1.0 - direction * cfg.slippage_bps_per_side / BPS_SCALE)
            exit_minute = m
            exit_reason = "TARGET"
            break

        # Causal BE ratchet: armed only after bar completes, active on subsequent bars.
        if cfg.be_trigger_bps > 0.0 and not be_armed:
            fav_bps = (bh - fill_in) / fill_in * BPS_SCALE if direction == 1 else (fill_in - bl) / fill_in * BPS_SCALE
            if fav_bps >= cfg.be_trigger_bps:
                be_armed = True
                be_stop = fill_in * (1.0 + direction * cfg.be_buffer_bps / BPS_SCALE)
                if (direction == 1 and be_stop > cur_stop) or (direction == -1 and be_stop < cur_stop):
                    cur_stop = be_stop

    notional = fill_in * shares
    reserved_risk = sizing_stop * shares
    cash_delta = -notional if direction == 1 else notional

    if exit_price is None:
        if end_min == m_ent:
            end_close = float(eb[3]) / BAR_PRICE_SCALE
            exit_price = end_close * (1.0 - direction * cfg.slippage_bps_per_side / BPS_SCALE)
            exit_minute = end_min
            exit_reason = "TIME"
        else:
            end_bar = bmap.get(str(end_min))
            inc_reason = "MISSING_TIME_EXIT_BAR" if end_bar is None else "ZERO_VOLUME_TIME_EXIT_BAR"
            inc = IncompleteExit(
                session_date=day,
                decision_minute=pe.decision_minute,
                entry_minute=m_ent,
                required_exit_minute=end_min,
                last_observed_minute=last_m,
                last_observed_close=float(last_bar[3]) / BAR_PRICE_SCALE,
                symbol=sym,
                direction=direction,
                shares=shares,
                entry_price=fill_in,
                notional_usd=notional,
                reason=inc_reason,
            )
            if cfg.incomplete_exit_policy == "raise":
                raise IncompleteExitCoverageError(
                    f"Incomplete exit coverage for {day} {sym}: {inc_reason} "
                    f"(entry_minute={m_ent}, required_exit_minute={end_min}, last_observed_minute={last_m})"
                )
            incomplete_exits.append(inc)
            skip_counts["INCOMPLETE_EXIT_COVERAGE"] += 1
            return (
                _OpenPosition(
                    symbol=sym,
                    direction=direction,
                    cluster=cluster,
                    notional_usd=notional,
                    risk_usd=reserved_risk,
                    release_minute=float("inf"),
                    trade=None,
                ),
                None,
                cash_delta,
                False,
                False,
                False,
            )

    gross_pnl = direction * (exit_price - fill_in) * shares
    buy_notional = (fill_in if direction == 1 else exit_price) * shares
    sell_notional = (exit_price if direction == 1 else fill_in) * shares
    fees = calculate_regulatory_fees(shares, buy_notional, sell_notional, include_taf=cfg.include_taf)
    net_pnl = gross_pnl - fees
    is_stop = exit_reason in STOP_EXIT_REASONS

    trade = SimulatedTrade(
        session_date=day,
        decision_minute=pe.decision_minute,
        entry_minute=m_ent,
        exit_minute=exit_minute,
        symbol=sym,
        direction=direction,
        cluster=cluster,
        setup=cand.setup,
        shares=shares,
        entry_price=fill_in,
        exit_price=exit_price,
        notional_usd=notional,
        risk_usd=reserved_risk,
        gross_pnl_usd=gross_pnl,
        fees_usd=fees,
        net_pnl_usd=net_pnl,
        exit_reason=exit_reason,
        is_stop=is_stop,
        interior_missing_bars=interior_missing_bars,
        short_bid_depth_unverified=pe.short_depth_unverified,
    )
    pos = _OpenPosition(
        symbol=sym,
        direction=direction,
        cluster=cluster,
        notional_usd=notional,
        risk_usd=reserved_risk,
        release_minute=float(exit_minute + 1),
        trade=trade,
    )
    return pos, trade, cash_delta, False, pe.short_depth_unverified, interior_missing_bars > 0


def replay_tape_chronological(
    days: Sequence[str],
    signals: Sequence[Sequence[Any] | JevEntryCandidate],
    bars: Mapping[str, Mapping[str, Sequence[float]]],
    policy: JevEntryQualityPolicy,
    config: ReplayConfig | None = None,
) -> ReplaySummary:
    """Run a strictly causal two-phase chronological replay across every requested session date."""
    cfg = ReplayConfig() if config is None else config
    sigs_by_day: dict[str, list[JevEntryCandidate]] = defaultdict(list)
    for item in signals:
        cand = item if isinstance(item, JevEntryCandidate) else JevEntryCandidate.from_tape_row(item)
        sigs_by_day[cand.session_date].append(cand)

    daily_pnl: dict[str, float] = {}
    all_trades: list[SimulatedTrade] = []
    incomplete_exits: list[IncompleteExit] = []
    skip_counts: Counter[str] = Counter()
    missing_entry_bar_count = 0
    unverified_short_depth_trades = 0
    trades_with_interior_gaps = 0

    cum_eq = cfg.starting_equity_usd
    peak_eq = cfg.starting_equity_usd
    max_drawdown = 0.0

    for day in days:
        day_sigs = sorted(sigs_by_day.get(day, ()), key=lambda c: (c.minutes_after_open, c.symbol))
        groups: list[list[JevEntryCandidate]] = []
        for cand in day_sigs:
            if groups and abs(cand.minutes_after_open - groups[-1][0].minutes_after_open) < 1e-6:
                groups[-1].append(cand)
            else:
                groups.append([cand])

        eq = cum_eq if cfg.compound_daily_equity else cfg.starting_equity_usd
        cash = eq
        day_peak = eq
        halted = False
        open_positions: list[_OpenPosition] = []
        pending_entries: list[_PendingEntry] = []
        last_stop_complete_min: dict[tuple[str, int], int] = {}
        day_pnl = 0.0

        def _drain_pending_up_to(
            cur_t: float,
            _day: str = day,
            _stop_times: dict[tuple[str, int], int] = last_stop_complete_min,
        ) -> None:
            nonlocal open_positions, pending_entries, eq, cash, day_peak, halted, day_pnl
            nonlocal missing_entry_bar_count, unverified_short_depth_trades, trades_with_interior_gaps
            due = [pe for pe in pending_entries if (pe.entry_minute + 1) <= cur_t]
            pending_entries = [pe for pe in pending_entries if (pe.entry_minute + 1) > cur_t]
            due.sort(key=lambda pe: (pe.entry_minute, pe.decision_minute, pe.symbol))
            for pe in due:
                open_positions, eq, cash, day_peak, halted, day_pnl = _settle_positions(
                    float(pe.entry_minute),
                    open_positions,
                    eq,
                    cash,
                    day_peak,
                    halted,
                    day_pnl,
                    _stop_times,
                    cfg.hard_halt_drawdown_bps,
                )
                if halted:
                    skip_counts["HALTED"] += 1
                    continue
                pos, trade, cash_delta, miss_bar, unv_short, has_gap = _execute_pending_entry(
                    pe, _day, bars, cfg, skip_counts, incomplete_exits
                )
                cash += cash_delta
                if miss_bar:
                    missing_entry_bar_count += 1
                if unv_short:
                    unverified_short_depth_trades += 1
                if has_gap:
                    trades_with_interior_gaps += 1
                if pos is not None:
                    open_positions.append(pos)
                if trade is not None:
                    all_trades.append(trade)

        for grp in groups:
            t_cur = grp[0].minutes_after_open
            m_dec = math.floor(t_cur)
            _drain_pending_up_to(t_cur)
            open_positions, eq, cash, day_peak, halted, day_pnl = _settle_positions(
                t_cur,
                open_positions,
                eq,
                cash,
                day_peak,
                halted,
                day_pnl,
                last_stop_complete_min,
                cfg.hard_halt_drawdown_bps,
            )
            if halted:
                skip_counts["HALTED"] += len(grp)
                continue

            # Phase 1: strictly pre-decision filtering, ranking, sizing, and reservation.
            # Never inspect future execution bars when choosing among simultaneous or overlapping candidates.
            decisions: list[JevEntryQualityDecision] = []
            for cand in grp:
                dec = evaluate_entry_quality(cand, policy)
                if not dec.admitted:
                    for reason in dec.rejection_reasons:
                        skip_counts[reason] += 1
                    continue
                decisions.append(dec)
            decisions.sort(key=lambda d: d.rank_key, reverse=True)

            for dec in decisions:
                cand = dec.candidate
                sym = cand.symbol
                direction = cand.direction
                cluster = cand.cluster

                if any(p.symbol == sym for p in open_positions) or any(pe.symbol == sym for pe in pending_entries):
                    skip_counts["SYMBOL_ALREADY_OPEN"] += 1
                    continue
                if len(open_positions) + len(pending_entries) >= cfg.max_concurrent_positions:
                    skip_counts["MAX_POSITIONS"] += 1
                    continue
                last_stop = last_stop_complete_min.get((sym, direction))
                if last_stop is not None and (t_cur - last_stop) < cfg.post_stop_cooldown_minutes:
                    skip_counts["POST_STOP_COOLDOWN"] += 1
                    continue
                same_cluster_dir = sum(
                    1 for p in open_positions if p.cluster == cluster and p.direction == direction
                ) + sum(1 for pe in pending_entries if pe.cluster == cluster and pe.direction == direction)
                if same_cluster_dir >= cfg.max_same_dir_per_cluster:
                    skip_counts["CLUSTER_CAP"] += 1
                    continue

                m_ent = m_dec + 1 + cfg.entry_delay_bars
                if m_ent >= cfg.flatten_minute:
                    skip_counts["PAST_FLATTEN"] += 1
                    continue
                if cand.plan_stop_bps_dec < _dec(cfg.min_plan_stop_bps):
                    skip_counts["PLAN_STOP_FLOOR"] += 1
                    continue

                trade_risk_budget, trade_notional_cap, available_cash = _compute_headroom(
                    direction, open_positions, pending_entries, eq, cash, day_peak, cfg
                )
                if cfg.enforce_funding_cap:
                    if available_cash < -CASH_EPSILON_USD:
                        skip_counts["COLLATERAL_DEFICIT"] += 1
                        continue
                    if available_cash <= 0.0:
                        skip_counts["NO_FREE_CASH"] += 1
                        continue

                plan_stop_dec = abs(_dec(cand.entry_proxy_usd) - _dec(cand.stop_usd))
                plan_stop_dist = float(plan_stop_dec)
                planned_shares = min(
                    _floor_div_shares(trade_risk_budget, plan_stop_dec),
                    _floor_div_shares(trade_notional_cap, cand.entry_proxy_usd),
                )
                if planned_shares < 1:
                    skip_counts["NO_CAPACITY"] += 1
                    continue

                short_depth_unverified = False
                if direction == -1:
                    if cand.displayed_bid_shares <= 0.0:
                        if cfg.unknown_short_bid_depth_policy == "fail_closed":
                            skip_counts["SHORT_BID_DEPTH_UNKNOWN"] += 1
                            continue
                        short_depth_unverified = True
                    else:
                        if (
                            cand.displayed_bid_shares * BPS_SCALE
                            < planned_shares * policy.min_short_bid_depth_coverage_bps
                        ):
                            skip_counts["SHORT_BID_DEPTH_INSUFFICIENT"] += 1
                            continue
                        planned_shares = min(planned_shares, math.floor(cand.displayed_bid_shares))
                        if planned_shares < 1:
                            skip_counts["SHORT_BID_DEPTH_ZERO"] += 1
                            continue

                # Reserve decision-time capacity until execution bar m_ent completes.
                pending_entries.append(
                    _PendingEntry(
                        decision=dec,
                        decision_minute=t_cur,
                        entry_minute=m_ent,
                        symbol=sym,
                        direction=direction,
                        cluster=cluster,
                        planned_shares=planned_shares,
                        notional_usd=planned_shares * cand.entry_proxy_usd,
                        risk_usd=planned_shares * plan_stop_dist,
                        trade_risk_budget=trade_risk_budget,
                        trade_notional_cap=trade_notional_cap,
                        short_depth_unverified=short_depth_unverified,
                    )
                )
                break

        # Drain any pending entries scheduled before session end.
        _drain_pending_up_to(float("inf"))
        # Do not fabricate P&L for incomplete open positions at end of day.
        open_positions = [p for p in open_positions if p.trade is not None]
        open_positions, eq, cash, day_peak, halted, day_pnl = _settle_positions(
            float("inf"),
            open_positions,
            eq,
            cash,
            day_peak,
            halted,
            day_pnl,
            last_stop_complete_min,
            cfg.hard_halt_drawdown_bps,
        )
        daily_pnl[day] = day_pnl
        cum_eq += day_pnl
        if cum_eq > peak_eq:
            peak_eq = cum_eq
        max_drawdown = max(max_drawdown, peak_eq - cum_eq)

    vals = [daily_pnl[d] for d in days]
    n_days = len(days)
    total_pnl = sum(vals)
    mean_daily = total_pnl / n_days if n_days > 0 else 0.0
    worst_day = min(vals) if vals else 0.0
    best_day = max(vals) if vals else 0.0
    mean_ex_best = (total_pnl - best_day) / (n_days - 1) if n_days > 1 else 0.0
    wins = sum(1 for t in all_trades if t.net_pnl_usd > 0.0)
    win_rate = wins / len(all_trades) if all_trades else 0.0
    pos_days = sum(1 for v in vals if v > 0.0)
    neg_days = sum(1 for v in vals if v < 0.0)
    idle_days = sum(1 for v in vals if v == 0.0)

    return ReplaySummary(
        complete=len(incomplete_exits) == 0,
        total_pnl_usd=total_pnl,
        mean_daily_pnl_usd=mean_daily,
        worst_day_pnl_usd=worst_day,
        best_day_pnl_usd=best_day,
        mean_ex_best_day_pnl_usd=mean_ex_best,
        max_drawdown_usd=max_drawdown,
        trade_count=len(all_trades),
        win_rate=win_rate,
        positive_days=pos_days,
        negative_days=neg_days,
        idle_days=idle_days,
        daily_pnl=daily_pnl,
        trades=tuple(all_trades),
        incomplete_exits=tuple(incomplete_exits),
        skip_counts=dict(skip_counts),
        missing_entry_bar_count=missing_entry_bar_count,
        unverified_short_depth_trades=unverified_short_depth_trades,
        trades_with_interior_gaps=trades_with_interior_gaps,
    )


def _collect_tape_chunks(obj: Any, out: dict[int, str]) -> None:
    if isinstance(obj, dict):
        for key, value in obj.items():
            if isinstance(key, str) and key.startswith("jevTape") and key[7:].isdigit() and isinstance(value, str):
                idx = int(key[7:])
                if idx in out:
                    if out[idx] != value:
                        raise ValueError(f"Conflicting duplicate tape chunk key: jevTape{idx}")
                    continue
                out[idx] = value
            else:
                _collect_tape_chunks(value, out)
    elif isinstance(obj, list):
        for item in obj:
            _collect_tape_chunks(item, out)


def load_tape_from_run_json(run_json_path: str | Path) -> tuple[dict[str, Any], str]:
    """Load, concatenate, gunzip, and SHA-256 hash an embedded Jev tape without printing raw data."""
    with Path(run_json_path).open("r", encoding="utf-8") as fh:
        payload = json.load(fh)
    chunks: dict[int, str] = {}
    if isinstance(payload, dict):
        for root_key in ("parameters", "inputs"):
            if root_key in payload:
                _collect_tape_chunks(payload[root_key], chunks)
                if chunks:
                    break
    if not chunks:
        _collect_tape_chunks(payload, chunks)
    if not chunks:
        raise ValueError(f"No jevTape* chunks found in {run_json_path}")
    ordered_keys = sorted(chunks.keys())
    expected_keys = list(range(len(ordered_keys)))
    if ordered_keys != expected_keys:
        raise ValueError(f"Non-contiguous jevTape chunk indices: {ordered_keys}")
    encoded = "".join(chunks[k] for k in ordered_keys)
    raw_bytes = gzip.decompress(base64.b64decode(encoded))
    digest = hashlib.sha256(raw_bytes).hexdigest()
    data = json.loads(raw_bytes)
    return data, digest


def load_tape(input_path: str | Path, expected_sha256: str | None = None) -> tuple[dict[str, Any], str]:
    """Load a Jev replay tape from either a direct tape JSON or a chunked run JSON envelope."""
    path = Path(input_path)
    raw_bytes = path.read_bytes()
    payload = json.loads(raw_bytes)
    if isinstance(payload, dict) and {"days", "signals", "bars"}.issubset(payload.keys()):
        data = payload
        digest = hashlib.sha256(raw_bytes).hexdigest()
    else:
        data, digest = load_tape_from_run_json(path)
    if expected_sha256 is not None and digest != expected_sha256:
        raise ValueError(f"Tape SHA-256 mismatch: expected {expected_sha256}, got {digest}")
    return data, digest


def bootstrap_daily_delta(
    challenger_daily: Mapping[str, float],
    control_daily: Mapping[str, float],
    days: Sequence[str],
    n_draws: int = 20_000,
    seed: int = 20261220,
) -> dict[str, float]:
    """Paired day-block bootstrap of total incremental P&L (challenger - control)."""
    deltas = [challenger_daily[d] - control_daily[d] for d in days]
    n_days = len(deltas)
    if n_days == 0 or n_draws <= 0:
        return {"total_delta": 0.0, "prob_positive": 0.0, "ci95_low": 0.0, "ci95_high": 0.0}
    rng = random.Random(seed)
    samples = [sum(rng.choice(deltas) for _ in range(n_days)) for _ in range(n_draws)]
    samples.sort()
    prob_pos = sum(1 for x in samples if x > 0.0) / n_draws
    lo_idx = int(0.025 * n_draws)
    hi_idx = min(n_draws - 1, int(0.975 * n_draws))
    return {
        "total_delta": sum(deltas),
        "prob_positive": prob_pos,
        "ci95_low": samples[lo_idx],
        "ci95_high": samples[hi_idx],
    }


def _summary_to_dict(
    summary: ReplaySummary,
    policy: JevEntryQualityPolicy,
    tape_sha256: str,
) -> dict[str, Any]:
    return {
        "policy": policy.name,
        "policy_hash": policy.canonical_hash(),
        "tape_sha256": tape_sha256,
        "complete": summary.complete,
        "total_pnl_usd": round(summary.total_pnl_usd, 6),
        "mean_daily_pnl_usd": round(summary.mean_daily_pnl_usd, 6),
        "worst_day_pnl_usd": round(summary.worst_day_pnl_usd, 6),
        "best_day_pnl_usd": round(summary.best_day_pnl_usd, 6),
        "mean_ex_best_day_pnl_usd": round(summary.mean_ex_best_day_pnl_usd, 6),
        "max_drawdown_usd": round(summary.max_drawdown_usd, 6),
        "trade_count": summary.trade_count,
        "win_rate": round(summary.win_rate, 6),
        "positive_days": summary.positive_days,
        "negative_days": summary.negative_days,
        "idle_days": summary.idle_days,
        "missing_entry_bar_count": summary.missing_entry_bar_count,
        "incomplete_exit_count": len(summary.incomplete_exits),
        "unverified_short_depth_trades": summary.unverified_short_depth_trades,
        "trades_with_interior_gaps": summary.trades_with_interior_gaps,
        "skip_counts": summary.skip_counts,
        "daily_pnl": {d: round(v, 6) for d, v in summary.daily_pnl.items()},
    }


def main(argv: Sequence[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Run causal Jev entry quality replay on a JSON tape.")
    parser.add_argument("--input-json", required=True, help="Path to direct tape JSON or chunked run JSON.")
    parser.add_argument("--expected-sha256", default=None, help="Optional expected SHA-256 digest of tape bytes.")
    parser.add_argument(
        "--policy",
        choices=tuple(POLICY_REGISTRY.keys()),
        default="cushion_regime",
        help="Entry quality policy preset to evaluate.",
    )
    parser.add_argument("--starting-equity", type=float, default=DEFAULT_STARTING_EQUITY_USD)
    parser.add_argument("--slippage-bps", type=float, default=2.0)
    parser.add_argument("--entry-delay-bars", type=int, default=0)
    parser.add_argument("--max-participation-rate", type=float, default=0.25)
    parser.add_argument(
        "--unknown-short-depth",
        choices=("fail_closed", "allow_unverified"),
        default="fail_closed",
        help="Handling for shorts with displayed_bid_shares <= 0.",
    )
    parser.add_argument(
        "--incomplete-exit-policy",
        choices=("raise", "mark_incomplete"),
        default="raise",
        help="Handling when a required scheduled time-exit bar is unavailable.",
    )
    parser.add_argument("--no-taf", action="store_true", help="Exclude FINRA TAF sell fee.")
    parser.add_argument("--compound-daily-equity", action="store_true", help="Carry equity across sessions.")
    parser.add_argument("--output-json", default=None, help="Optional output path for JSON summary.")
    args = parser.parse_args(argv)

    data, tape_sha = load_tape(args.input_json, expected_sha256=args.expected_sha256)
    policy = POLICY_REGISTRY[args.policy]
    config = ReplayConfig(
        starting_equity_usd=args.starting_equity,
        slippage_bps_per_side=args.slippage_bps,
        entry_delay_bars=args.entry_delay_bars,
        max_participation_rate=args.max_participation_rate,
        include_taf=not args.no_taf,
        compound_daily_equity=args.compound_daily_equity,
        unknown_short_bid_depth_policy=args.unknown_short_depth,
        incomplete_exit_policy=args.incomplete_exit_policy,
    )
    summary = replay_tape_chronological(
        days=[str(d) for d in data["days"]],
        signals=data["signals"],
        bars=data["bars"],
        policy=policy,
        config=config,
    )
    payload = json.dumps(_summary_to_dict(summary, policy, tape_sha), indent=2, sort_keys=True) + "\n"
    if args.output_json is not None:
        out_path = Path(args.output_json)
        out_path.parent.mkdir(parents=True, exist_ok=True)
        out_path.write_text(payload, encoding="utf-8")
    else:
        print(payload, end="")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
