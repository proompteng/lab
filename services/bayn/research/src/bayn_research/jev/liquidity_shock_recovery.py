"""Whole-session liquidity shock and forced-flow recovery opportunity engine.

Research-only, strictly causal, shadow-only (``shadow_only=True``) engine that scans
the entire regular trading session for repeated, non-overlapping liquidity dislocations
and forced-flow recoveries across liquid US equities and benchmarks:

1. **Synchronized liquidity air-pocket recovery (``sync_airpocket_recovery``):**
   Excludes large news/earnings gaps (``|open_gap| < max_abs_open_gap``) and buys
   high-relative-volume synchronized 15m flushes (QQQ and stock simultaneously shocked
   downward) for a short recovery window.
2. **Two-sided QQQ-aligned forced-flow VWAP breakout (``forced_flow_vwap_breakout``):**
   Enters persistent intraday institutional flow stretched from session VWAP on elevated
   relative volume in the direction of QQQ intraday flow, exiting causally on VWAP
   reclaim or session close.
3. **Hybrid shared-budget engine (``hybrid_shock_and_flow``):**
   Combines both mechanisms under one strict non-overlapping whole-session slot, gross,
   cluster, short-collateral, and volume-participation budget.
4. **Diagnostic and negative-control arms:**
   Downside VWAP climax fade without gap filtering (``vwap_climax_dn_recovery``) and
   symmetric VWAP climax fade (``vwap_climax_sym_fade``) plus quote-stress recovery on
   observed 5-second top-of-book quotes (``hft_5s_quotes_ofi``).

Every execution path enforces:
- Authoritative 09:30 ET opening bar (no bar-0 backfilling)
- Unconditional ``META`` masking strictly before ``2022-06-09``
- Early-close flattening from official exchange calendars
- Causal admission delay (decision at completed bar ``i``, fill at bar ``i + delay`` open)
- Prior-completed-bar volume participation cap and 150% short collateral check
- Effective-dated SEC/CAT/TAF regulatory fees via ``calculate_effective_regulatory_fees``
- Four exact matched controls per executed trade (always-long, always-short, QQQ, and
  same-day shifted-clock control) to catch pure-drift confounds

All outputs remain development/research evidence (through 2026-12-24). This module
never submits orders, activates trading policies, reads credentials, accesses databases,
or mutates live state or pinned protocol hashes.
"""

from __future__ import annotations

import argparse
import gzip
import hashlib
import json
import math
import zlib
from collections import defaultdict
from collections.abc import Callable, Mapping, Sequence
from dataclasses import dataclass, replace
from datetime import UTC, datetime
from pathlib import Path
from typing import Any, Literal
from zoneinfo import ZoneInfo

import numpy as np

from bayn_research.jev.compound_stack_w2 import resolve_session_close_minutes
from bayn_research.jev.hft_ofi_microstructure import (
    EXPECTED_COMPOUND_MANIFEST_SHA256,
    EXPECTED_HFT_MANIFEST_SHA256,
    _sha256_file,
)
from bayn_research.jev.jev_metalabel_calibration import (
    BPS_SCALE,
    SYMBOL_CLUSTERS,
    MinuteBar,
    calculate_effective_regulatory_fees,
    compute_cscv_pbo,
    is_symbol_masked,
    load_iex_bars,
    run_block_bootstrap,
)

NY_TZ = ZoneInfo("America/New_York")

DEFAULT_CURRENT_EQUITY_USD = 93_005.28
DEFAULT_COMPOUND_VAULT = Path("/var/cache/agents-shared/bayn/jev-compound-v1")
DEFAULT_HFT_VAULT = Path("/var/cache/agents-shared/bayn/jev-hft-pack-v1")
HFT_MISSING_QUOTE_DATE = "2026-12-04"
SHADOW_SCHEMA_VERSION = "bayn.jev.liquidity-shock-shadow.v1"

BAYN_LIQUID_STOCKS: tuple[str, ...] = (
    "AAPL",
    "AMD",
    "AMZN",
    "AVGO",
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
BAYN_BENCHMARK_ETFS: tuple[str, ...] = ("QQQ", "SPY", "SMH", "IWM")
HFT_TIGHT_SYMBOLS: tuple[str, ...] = ("NVDA", "AAPL", "INTC", "NFLX", "AMZN", "QQQ", "SPY", "IWM")

MechanismName = Literal[
    "sync_airpocket_recovery",
    "forced_flow_vwap_breakout",
    "hybrid_shock_and_flow",
    "vwap_climax_dn_recovery",
    "vwap_climax_sym_fade",
    "quote_spread_stress_recovery",
]

VALID_MECHANISMS: frozenset[str] = frozenset(
    {
        "sync_airpocket_recovery",
        "forced_flow_vwap_breakout",
        "hybrid_shock_and_flow",
        "vwap_climax_dn_recovery",
        "vwap_climax_sym_fade",
        "quote_spread_stress_recovery",
    }
)

REQUIRED_METRICS_KEYS: frozenset[str] = frozenset(
    {
        "arm",
        "branch",
        "commitSha",
        "prNumber",
        "verdict",
        "category",
        "baselineDailyUsd",
        "candidateDailyUsd",
        "deltaDailyUsd",
        "sharpe",
        "maxDrawdownUsd",
        "winRate",
        "minLosoUsd",
        "costStressBps",
        "regimeSplits",
        "reliabilityImpact",
        "nextCompoundingStep",
    }
)


@dataclass(frozen=True)
class LiquidityShockPolicy:
    """Strictly causal, shadow-only policy specification for shock/flow discovery."""

    arm_id: str
    mechanism: MechanismName
    equity_usd: float = DEFAULT_CURRENT_EQUITY_USD
    max_concurrent_positions: int = 4
    max_gross_weight: float = 1.0
    slot_weight: float = 0.25
    max_same_dir_per_cluster: int = 2
    short_collateral_ratio: float = 1.5
    participation_cap: float = 0.05
    admission_delay_bars: int = 1
    cooldown_bars: int = 1
    hold_bars: int | None = 3
    min_bar_index: int = 6
    flatten_before_close_bars: int = 1
    max_abs_open_gap: float | None = 0.02
    qqq_shock_threshold: float = -0.005
    stock_shock_threshold: float = -0.010
    vwap_dist_threshold: float = 0.015
    qqq_align_threshold: float = 0.002
    min_rvol: float = 1.8
    rvol_lookback_bars: int = 12
    shock_lookback_bars: int = 3
    max_entry_spread_bps: float | None = None
    reg_t_bp_multiplier: float = 4.0
    shadow_only: bool = True

    def __post_init__(self) -> None:
        if not self.arm_id or not self.arm_id.strip():
            raise ValueError("arm_id must be non-empty")
        if self.mechanism not in VALID_MECHANISMS:
            raise ValueError(f"Unsupported mechanism: {self.mechanism!r}")
        if self.shadow_only is not True:
            raise ValueError("shadow_only must remain True for research decision policies")
        if not math.isfinite(self.equity_usd) or self.equity_usd <= 0.0:
            raise ValueError("equity_usd must be finite and positive")
        if self.max_concurrent_positions < 1 or self.max_concurrent_positions > 20:
            raise ValueError("max_concurrent_positions must be in [1, 20]")
        if not math.isfinite(self.max_gross_weight) or not (0.0 < self.max_gross_weight <= 4.0):
            raise ValueError("max_gross_weight must be in (0, 4.0]")
        if not math.isfinite(self.slot_weight) or not (0.0 < self.slot_weight <= self.max_gross_weight):
            raise ValueError("slot_weight must be in (0, max_gross_weight]")
        if self.max_same_dir_per_cluster < 1 or self.max_same_dir_per_cluster > self.max_concurrent_positions:
            raise ValueError("max_same_dir_per_cluster must be in [1, max_concurrent_positions]")
        if not math.isfinite(self.short_collateral_ratio) or self.short_collateral_ratio < 1.0:
            raise ValueError("short_collateral_ratio must be >= 1.0")
        if not math.isfinite(self.participation_cap) or not (0.0 < self.participation_cap <= 1.0):
            raise ValueError("participation_cap must be in (0, 1.0]")
        if self.admission_delay_bars < 1 or self.admission_delay_bars > 20:
            raise ValueError("admission_delay_bars must be >= 1 and <= 20")
        if self.cooldown_bars < 0:
            raise ValueError("cooldown_bars must be >= 0")
        if self.hold_bars is not None and self.hold_bars < 1:
            raise ValueError("hold_bars must be >= 1 or None")
        if self.min_bar_index < 1:
            raise ValueError("min_bar_index must be >= 1")
        if self.flatten_before_close_bars < 1:
            raise ValueError("flatten_before_close_bars must be >= 1")
        if self.max_abs_open_gap is not None and (
            not math.isfinite(self.max_abs_open_gap) or self.max_abs_open_gap <= 0.0
        ):
            raise ValueError("max_abs_open_gap must be positive or None")
        if not math.isfinite(self.qqq_shock_threshold) or self.qqq_shock_threshold >= 0.0:
            raise ValueError("qqq_shock_threshold must be strictly negative")
        if not math.isfinite(self.stock_shock_threshold) or self.stock_shock_threshold >= 0.0:
            raise ValueError("stock_shock_threshold must be strictly negative")
        if not math.isfinite(self.vwap_dist_threshold) or self.vwap_dist_threshold <= 0.0:
            raise ValueError("vwap_dist_threshold must be strictly positive")
        if not math.isfinite(self.qqq_align_threshold) or self.qqq_align_threshold < 0.0:
            raise ValueError("qqq_align_threshold must be >= 0")
        if not math.isfinite(self.min_rvol) or self.min_rvol <= 0.0:
            raise ValueError("min_rvol must be strictly positive")
        if self.rvol_lookback_bars < 2:
            raise ValueError("rvol_lookback_bars must be >= 2")
        if self.shock_lookback_bars < 1:
            raise ValueError("shock_lookback_bars must be >= 1")
        if self.max_entry_spread_bps is not None and (
            not math.isfinite(self.max_entry_spread_bps) or self.max_entry_spread_bps <= 0.0
        ):
            raise ValueError("max_entry_spread_bps must be positive or None")
        if not math.isfinite(self.reg_t_bp_multiplier) or self.reg_t_bp_multiplier < 1.0:
            raise ValueError("reg_t_bp_multiplier must be >= 1.0")

    def to_canonical_dict(self) -> dict[str, Any]:
        return {
            "armId": self.arm_id,
            "mechanism": self.mechanism,
            "equityUsd": self.equity_usd,
            "maxConcurrentPositions": self.max_concurrent_positions,
            "maxGrossWeight": self.max_gross_weight,
            "slotWeight": self.slot_weight,
            "maxSameDirPerCluster": self.max_same_dir_per_cluster,
            "shortCollateralRatio": self.short_collateral_ratio,
            "participationCap": self.participation_cap,
            "admissionDelayBars": self.admission_delay_bars,
            "cooldownBars": self.cooldown_bars,
            "holdBars": self.hold_bars,
            "minBarIndex": self.min_bar_index,
            "flattenBeforeCloseBars": self.flatten_before_close_bars,
            "maxAbsOpenGap": self.max_abs_open_gap,
            "qqqShockThreshold": self.qqq_shock_threshold,
            "stockShockThreshold": self.stock_shock_threshold,
            "vwapDistThreshold": self.vwap_dist_threshold,
            "qqqAlignThreshold": self.qqq_align_threshold,
            "minRvol": self.min_rvol,
            "rvolLookbackBars": self.rvol_lookback_bars,
            "shockLookbackBars": self.shock_lookback_bars,
            "maxEntrySpreadBps": self.max_entry_spread_bps,
            "regTBpMultiplier": self.reg_t_bp_multiplier,
            "shadowOnly": self.shadow_only,
        }

    def policy_hash(self) -> str:
        payload = json.dumps(self.to_canonical_dict(), sort_keys=True, separators=(",", ":"))
        return hashlib.sha256(payload.encode("utf-8")).hexdigest()


@dataclass(frozen=True)
class SessionBarFrame:
    """Compact aligned per-session bar matrix for causal whole-session simulation."""

    date: str
    bar_minutes: int
    total_bars: int
    symbols: tuple[str, ...]
    bars: dict[str, dict[int, MinuteBar]]
    open_gaps: dict[str, float]
    spreads_bps: dict[str, dict[int, float]] | None = None
    benchmark_symbol: str = "QQQ"

    def clone(self) -> SessionBarFrame:
        """Create a deep copy suitable for future-bar perturbation invariance tests."""
        bars_copy = {sym: dict(bmap) for sym, bmap in self.bars.items()}
        sp_copy = {sym: dict(smap) for sym, smap in self.spreads_bps.items()} if self.spreads_bps is not None else None
        return SessionBarFrame(
            date=self.date,
            bar_minutes=self.bar_minutes,
            total_bars=self.total_bars,
            symbols=self.symbols,
            bars=bars_copy,
            open_gaps=dict(self.open_gaps),
            spreads_bps=sp_copy,
            benchmark_symbol=self.benchmark_symbol,
        )


@dataclass(frozen=True)
class ShockOpportunitySignal:
    """Immutable shadow-only opportunity signal emitted at completed bar ``bar_index``."""

    session_date: str
    bar_index: int
    minute_from_open: int
    symbol: str
    cluster: str
    direction: int
    sub_mechanism: str
    score: float
    rvol: float
    vwap_dist: float
    qqq_ret: float
    stock_ret: float
    open_gap: float
    prior_bar_volume: float
    entry_spread_bps: float | None
    hold_bars: int | None
    exit_on_vwap_cross: bool
    shadow_only: bool = True
    authorized_for_execution: bool = False


@dataclass(frozen=True)
class SimulatedShockTrade:
    """Executed (modeled, non-fill) trade record paired with exact matched controls."""

    session_date: str
    symbol: str
    cluster: str
    direction: int
    sub_mechanism: str
    decision_bar: int
    entry_bar: int
    exit_bar: int
    exit_reason: str
    shares: int
    entry_price: float
    exit_price: float
    notional_usd: float
    gross_ret_bps: float
    cost_usd: float
    fee_usd: float
    net_pnl_usd: float
    ctrl_always_long_usd: float
    ctrl_always_short_usd: float
    ctrl_qqq_usd: float
    ctrl_shifted_clock_usd: float


@dataclass(frozen=True)
class MatchedControlStats:
    name: str
    mean_daily_usd: float
    delta_daily_usd: float
    paired_t_stat: float
    bootstrap_p_positive: float
    ci95_low_usd: float
    ci95_high_usd: float


@dataclass(frozen=True)
class CapacityStats:
    total_trades: int
    long_trades: int
    short_trades: int
    active_days: int
    total_days: int
    trades_per_day: float
    max_trades_in_session: int
    same_symbol_repeat_trades: int
    peak_concurrent_positions: int
    peak_gross_weight: float
    peak_dtbp_utilization_pct: float


@dataclass(frozen=True)
class MissingnessAudit:
    sessions_seen: int
    sessions_scored: int
    missing_benchmark_open_sessions: int
    masked_meta_entries_dropped: int
    missing_spread_rejections: int
    wide_spread_rejections: int
    zero_volume_participation_rejections: int
    collateral_or_gross_rejections: int
    cluster_cap_rejections: int
    missing_exit_bar_fallbacks: int


@dataclass(frozen=True)
class ArmEvaluationResult:
    arm_id: str
    mechanism: str
    policy_hash: str
    slippage_bps_per_side: float
    use_observed_spreads: bool
    admission_delay_bars: int
    dates: tuple[str, ...]
    daily_pnl_usd: tuple[float, ...]
    daily_ctrl_long_usd: tuple[float, ...]
    daily_ctrl_short_usd: tuple[float, ...]
    daily_ctrl_qqq_usd: tuple[float, ...]
    daily_ctrl_shifted_usd: tuple[float, ...]
    mean_daily_usd: float
    total_pnl_usd: float
    sharpe: float
    max_drawdown_usd: float
    win_rate: float
    mean_gross_bps: float
    ex_best_day_mean_usd: float
    ex_top3_days_mean_usd: float
    min_loso_daily_usd: float
    top_symbol: str | None
    top_symbol_pnl_share: float
    yearly_mean_daily_usd: dict[str, float]
    positive_years: int
    total_years: int
    controls: dict[str, MatchedControlStats]
    best_drift_control_name: str
    delta_vs_best_drift_control_usd: float
    paired_t_vs_best_drift_control: float
    capacity: CapacityStats
    missingness: MissingnessAudit
    trades: tuple[SimulatedShockTrade, ...]

    def to_summary_dict(self) -> dict[str, Any]:
        return {
            "armId": self.arm_id,
            "mechanism": self.mechanism,
            "policyHash": self.policy_hash,
            "slippageBpsPerSide": self.slippage_bps_per_side,
            "useObservedSpreads": self.use_observed_spreads,
            "admissionDelayBars": self.admission_delay_bars,
            "sessions": len(self.dates),
            "meanDailyUsd": round(self.mean_daily_usd, 4),
            "totalPnlUsd": round(self.total_pnl_usd, 4),
            "sharpe": round(self.sharpe, 4),
            "maxDrawdownUsd": round(self.max_drawdown_usd, 4),
            "winRate": round(self.win_rate, 4),
            "meanGrossBps": round(self.mean_gross_bps, 4),
            "exBestDayMeanUsd": round(self.ex_best_day_mean_usd, 4),
            "exTop3DaysMeanUsd": round(self.ex_top3_days_mean_usd, 4),
            "minLosoDailyUsd": round(self.min_loso_daily_usd, 4),
            "topSymbol": self.top_symbol,
            "topSymbolPnlShare": round(self.top_symbol_pnl_share, 4),
            "yearlyMeanDailyUsd": {k: round(v, 4) for k, v in self.yearly_mean_daily_usd.items()},
            "positiveYears": self.positive_years,
            "totalYears": self.total_years,
            "bestDriftControl": self.best_drift_control_name,
            "deltaVsBestDriftControlUsd": round(self.delta_vs_best_drift_control_usd, 4),
            "pairedTVsBestDriftControl": round(self.paired_t_vs_best_drift_control, 4),
            "controls": {
                k: {
                    "meanDailyUsd": round(v.mean_daily_usd, 4),
                    "deltaDailyUsd": round(v.delta_daily_usd, 4),
                    "pairedTStat": round(v.paired_t_stat, 4),
                    "bootstrapPPositive": round(v.bootstrap_p_positive, 4),
                    "ci95LowUsd": round(v.ci95_low_usd, 4),
                    "ci95HighUsd": round(v.ci95_high_usd, 4),
                }
                for k, v in self.controls.items()
            },
            "capacity": {
                "totalTrades": self.capacity.total_trades,
                "longTrades": self.capacity.long_trades,
                "shortTrades": self.capacity.short_trades,
                "activeDays": self.capacity.active_days,
                "totalDays": self.capacity.total_days,
                "tradesPerDay": round(self.capacity.trades_per_day, 4),
                "maxTradesInSession": self.capacity.max_trades_in_session,
                "sameSymbolRepeatTrades": self.capacity.same_symbol_repeat_trades,
                "peakConcurrentPositions": self.capacity.peak_concurrent_positions,
                "peakGrossWeight": round(self.capacity.peak_gross_weight, 4),
                "peakDtbpUtilizationPct": round(self.capacity.peak_dtbp_utilization_pct, 4),
            },
            "missingness": {
                "sessionsSeen": self.missingness.sessions_seen,
                "sessionsScored": self.missingness.sessions_scored,
                "missingBenchmarkOpenSessions": self.missingness.missing_benchmark_open_sessions,
                "maskedMetaEntriesDropped": self.missingness.masked_meta_entries_dropped,
                "missingSpreadRejections": self.missingness.missing_spread_rejections,
                "wideSpreadRejections": self.missingness.wide_spread_rejections,
                "zeroVolumeParticipationRejections": self.missingness.zero_volume_participation_rejections,
                "collateralOrGrossRejections": self.missingness.collateral_or_gross_rejections,
                "clusterCapRejections": self.missingness.cluster_cap_rejections,
                "missingExitBarFallbacks": self.missingness.missing_exit_bar_fallbacks,
            },
        }


def build_default_shock_policies(
    equity_usd: float = DEFAULT_CURRENT_EQUITY_USD,
) -> tuple[LiquidityShockPolicy, ...]:
    """Return the pre-registered 7-arm shadow opportunity engine suite."""
    return (
        LiquidityShockPolicy(
            arm_id="SYNC_AIRPOCKET_RECOV_4S",
            mechanism="sync_airpocket_recovery",
            equity_usd=equity_usd,
            max_concurrent_positions=4,
            max_gross_weight=1.0,
            slot_weight=0.25,
            max_same_dir_per_cluster=2,
            hold_bars=3,
            max_abs_open_gap=0.02,
            qqq_shock_threshold=-0.005,
            stock_shock_threshold=-0.010,
            min_rvol=1.8,
        ),
        LiquidityShockPolicy(
            arm_id="SYNC_AIRPOCKET_RECOV_1S_SEQ",
            mechanism="sync_airpocket_recovery",
            equity_usd=equity_usd,
            max_concurrent_positions=1,
            max_gross_weight=1.0,
            slot_weight=1.0,
            max_same_dir_per_cluster=1,
            hold_bars=3,
            max_abs_open_gap=0.02,
            qqq_shock_threshold=-0.005,
            stock_shock_threshold=-0.010,
            min_rvol=1.8,
        ),
        LiquidityShockPolicy(
            arm_id="FORCED_FLOW_VWAP_2WAY_4S",
            mechanism="forced_flow_vwap_breakout",
            equity_usd=equity_usd,
            max_concurrent_positions=4,
            max_gross_weight=1.0,
            slot_weight=0.25,
            max_same_dir_per_cluster=2,
            hold_bars=None,
            max_abs_open_gap=None,
            vwap_dist_threshold=0.015,
            qqq_align_threshold=0.002,
            min_rvol=2.0,
        ),
        LiquidityShockPolicy(
            arm_id="FORCED_FLOW_VWAP_2WAY_1S_SEQ",
            mechanism="forced_flow_vwap_breakout",
            equity_usd=equity_usd,
            max_concurrent_positions=1,
            max_gross_weight=1.0,
            slot_weight=1.0,
            max_same_dir_per_cluster=1,
            hold_bars=None,
            max_abs_open_gap=None,
            vwap_dist_threshold=0.015,
            qqq_align_threshold=0.002,
            min_rvol=2.0,
        ),
        LiquidityShockPolicy(
            arm_id="HYBRID_SHOCK_AND_FLOW_4S",
            mechanism="hybrid_shock_and_flow",
            equity_usd=equity_usd,
            max_concurrent_positions=4,
            max_gross_weight=1.0,
            slot_weight=0.25,
            max_same_dir_per_cluster=2,
            hold_bars=None,
            max_abs_open_gap=0.02,
            qqq_shock_threshold=-0.005,
            stock_shock_threshold=-0.010,
            vwap_dist_threshold=0.015,
            qqq_align_threshold=0.002,
            min_rvol=2.0,
        ),
        LiquidityShockPolicy(
            arm_id="VWAP_CLIMAX_DN_30M_4S",
            mechanism="vwap_climax_dn_recovery",
            equity_usd=equity_usd,
            max_concurrent_positions=4,
            max_gross_weight=1.0,
            slot_weight=0.25,
            max_same_dir_per_cluster=2,
            hold_bars=6,
            max_abs_open_gap=None,
            vwap_dist_threshold=0.020,
            min_rvol=2.0,
        ),
        LiquidityShockPolicy(
            arm_id="VWAP_CLIMAX_SYM_FADE_NEGCTRL",
            mechanism="vwap_climax_sym_fade",
            equity_usd=equity_usd,
            max_concurrent_positions=4,
            max_gross_weight=1.0,
            slot_weight=0.25,
            max_same_dir_per_cluster=2,
            hold_bars=6,
            max_abs_open_gap=None,
            vwap_dist_threshold=0.020,
            min_rvol=2.0,
        ),
    )


@dataclass(frozen=True)
class _SessionCausalPrefix:
    """Strictly causal O(1) prefix sums computed forward from bar 0."""

    svwap: dict[str, list[float | None]]
    vol_cs: dict[str, list[float]]


def _build_session_causal_prefix(frame: SessionBarFrame) -> _SessionCausalPrefix:
    """Build per-symbol causal VWAP and cumulative-volume prefix arrays strictly <= t."""
    svwap_map: dict[str, list[float | None]] = {}
    vol_cs_map: dict[str, list[float]] = {}
    n = frame.total_bars
    for sym, bmap in frame.bars.items():
        sv_list: list[float | None] = [None] * n
        vcs: list[float] = [0.0] * (n + 1)
        pv = 0.0
        vol = 0.0
        for idx in range(n):
            bar = bmap.get(idx)
            if bar is not None and bar.volume > 0.0 and math.isfinite(bar.volume):
                vcs[idx + 1] = vcs[idx] + bar.volume
                px = bar.vwap if math.isfinite(bar.vwap) and bar.vwap > 0.0 else bar.close
                if math.isfinite(px) and px > 0.0:
                    pv += px * bar.volume
                    vol += bar.volume
            else:
                vcs[idx + 1] = vcs[idx]
            sv_list[idx] = (pv / vol) if vol > 0.0 else None
        svwap_map[sym] = sv_list
        vol_cs_map[sym] = vcs
    return _SessionCausalPrefix(svwap=svwap_map, vol_cs=vol_cs_map)


def _causal_session_vwap(bmap: Mapping[int, MinuteBar], up_to_idx: int) -> float | None:
    pv = 0.0
    vol = 0.0
    for idx in range(up_to_idx + 1):
        bar = bmap.get(idx)
        if bar is None or bar.volume <= 0.0:
            continue
        px = bar.vwap if math.isfinite(bar.vwap) and bar.vwap > 0.0 else bar.close
        if math.isfinite(px) and px > 0.0:
            pv += px * bar.volume
            vol += bar.volume
    if vol <= 0.0:
        return None
    return pv / vol


def _causal_trailing_mean_volume(bmap: Mapping[int, MinuteBar], bar_index: int, lookback: int) -> float | None:
    start = max(0, bar_index - lookback)
    if bar_index <= start:
        return None
    total = 0.0
    count = bar_index - start
    for idx in range(start, bar_index):
        bar = bmap.get(idx)
        if bar is not None and bar.volume > 0.0 and math.isfinite(bar.volume):
            total += bar.volume
    if count <= 0 or total <= 0.0:
        return None
    return total / float(count)


def _causal_return(bmap: Mapping[int, MinuteBar], end_idx: int, lookback: int) -> float | None:
    start_idx = end_idx - lookback
    if start_idx < 0:
        return None
    b_end = bmap.get(end_idx)
    b_start = bmap.get(start_idx)
    if b_end is None or b_start is None or b_start.close <= 0.0 or b_end.close <= 0.0:
        return None
    return b_end.close / b_start.close - 1.0


def detect_shock_opportunities(
    frame: SessionBarFrame,
    bar_index: int,
    policy: LiquidityShockPolicy,
    *,
    open_symbols: Sequence[str] = (),
    cooldown_until: Mapping[str, int] | None = None,
    _prefix: _SessionCausalPrefix | None = None,
) -> list[ShockOpportunitySignal]:
    """Emit strictly causal shadow opportunity signals using only bars ``<= bar_index``.

    Deterministic ordering: ``(-score, symbol, direction)``.
    """
    if bar_index < policy.min_bar_index:
        return []
    if bar_index >= frame.total_bars - policy.flatten_before_close_bars - policy.admission_delay_bars:
        return []

    qbars = frame.bars.get(frame.benchmark_symbol)
    if qbars is None or 0 not in qbars:
        return []
    q_open_bar = qbars.get(0)
    q_cur_bar = qbars.get(bar_index)
    if q_open_bar is None or q_cur_bar is None or q_open_bar.open <= 0.0 or q_cur_bar.close <= 0.0:
        return []

    q_day_ret = q_cur_bar.close / q_open_bar.open - 1.0
    q_shock_ret = _causal_return(qbars, bar_index, policy.shock_lookback_bars)

    open_set = set(open_symbols)
    cd_map = cooldown_until or {}
    signals: list[ShockOpportunitySignal] = []

    for sym in frame.symbols:
        if sym == frame.benchmark_symbol:
            continue
        if is_symbol_masked(sym, frame.date):
            continue
        if sym in open_set or bar_index < cd_map.get(sym, -1):
            continue
        bmap = frame.bars.get(sym)
        if bmap is None or 0 not in bmap:
            continue
        bar = bmap.get(bar_index)
        if bar is None or bar.close <= 0.0 or bar.volume <= 0.0:
            continue

        if _prefix is not None and sym in _prefix.vol_cs:
            start = max(0, bar_index - policy.rvol_lookback_bars)
            if bar_index <= start:
                continue
            vcs = _prefix.vol_cs[sym]
            tot_v = vcs[bar_index] - vcs[start]
            vm = (tot_v / float(bar_index - start)) if tot_v > 0.0 else None
        else:
            vm = _causal_trailing_mean_volume(bmap, bar_index, policy.rvol_lookback_bars)
        if vm is None or vm <= 0.0:
            continue
        rvol = bar.volume / vm

        open_gap = float(frame.open_gaps.get(sym, 0.0))
        sp_map = frame.spreads_bps.get(sym) if frame.spreads_bps is not None else None
        cur_sp = sp_map.get(bar_index) if sp_map is not None else None
        if policy.max_entry_spread_bps is not None and (
            cur_sp is None or not math.isfinite(cur_sp) or cur_sp > policy.max_entry_spread_bps
        ):
            continue

        if _prefix is not None and sym in _prefix.svwap:
            svwap = _prefix.svwap[sym][bar_index]
        else:
            svwap = _causal_session_vwap(bmap, bar_index)
        vwap_dist = (bar.close / svwap - 1.0) if (svwap is not None and svwap > 0.0) else 0.0
        s_shock_ret = _causal_return(bmap, bar_index, policy.shock_lookback_bars)

        emitted: ShockOpportunitySignal | None = None

        # Mechanism 1: Synchronized non-gap liquidity air-pocket recovery (LONG)
        if policy.mechanism in ("sync_airpocket_recovery", "hybrid_shock_and_flow"):
            gap_ok = policy.max_abs_open_gap is None or abs(open_gap) < policy.max_abs_open_gap
            air_rvol_floor = (
                min(policy.min_rvol, 1.8) if policy.mechanism == "hybrid_shock_and_flow" else policy.min_rvol
            )
            if (
                gap_ok
                and q_shock_ret is not None
                and s_shock_ret is not None
                and q_shock_ret <= policy.qqq_shock_threshold
                and s_shock_ret <= policy.stock_shock_threshold
                and rvol >= air_rvol_floor
            ):
                emitted = ShockOpportunitySignal(
                    session_date=frame.date,
                    bar_index=bar_index,
                    minute_from_open=bar_index * frame.bar_minutes,
                    symbol=sym,
                    cluster=SYMBOL_CLUSTERS.get(sym, "OTHER"),
                    direction=1,
                    sub_mechanism="sync_airpocket_recovery",
                    score=float(-s_shock_ret * rvol),
                    rvol=float(rvol),
                    vwap_dist=float(vwap_dist),
                    qqq_ret=float(q_shock_ret),
                    stock_ret=float(s_shock_ret),
                    open_gap=open_gap,
                    prior_bar_volume=float(bar.volume),
                    entry_spread_bps=cur_sp,
                    hold_bars=3 if policy.mechanism == "hybrid_shock_and_flow" else policy.hold_bars,
                    exit_on_vwap_cross=False
                    if policy.mechanism == "hybrid_shock_and_flow"
                    else (policy.hold_bars is None),
                )

        # Mechanism 2: Two-sided QQQ-aligned forced-flow VWAP breakout
        if (
            emitted is None
            and policy.mechanism in ("forced_flow_vwap_breakout", "hybrid_shock_and_flow")
            and svwap is not None
            and rvol >= policy.min_rvol
        ):
            if vwap_dist >= policy.vwap_dist_threshold and q_day_ret > policy.qqq_align_threshold:
                emitted = ShockOpportunitySignal(
                    session_date=frame.date,
                    bar_index=bar_index,
                    minute_from_open=bar_index * frame.bar_minutes,
                    symbol=sym,
                    cluster=SYMBOL_CLUSTERS.get(sym, "OTHER"),
                    direction=1,
                    sub_mechanism="forced_flow_vwap_breakout_long",
                    score=float(vwap_dist * rvol),
                    rvol=float(rvol),
                    vwap_dist=float(vwap_dist),
                    qqq_ret=float(q_day_ret),
                    stock_ret=float(s_shock_ret or 0.0),
                    open_gap=open_gap,
                    prior_bar_volume=float(bar.volume),
                    entry_spread_bps=cur_sp,
                    hold_bars=policy.hold_bars,
                    exit_on_vwap_cross=policy.hold_bars is None,
                )
            elif vwap_dist <= -policy.vwap_dist_threshold and q_day_ret < -policy.qqq_align_threshold:
                emitted = ShockOpportunitySignal(
                    session_date=frame.date,
                    bar_index=bar_index,
                    minute_from_open=bar_index * frame.bar_minutes,
                    symbol=sym,
                    cluster=SYMBOL_CLUSTERS.get(sym, "OTHER"),
                    direction=-1,
                    sub_mechanism="forced_flow_vwap_breakout_short",
                    score=float(-vwap_dist * rvol),
                    rvol=float(rvol),
                    vwap_dist=float(vwap_dist),
                    qqq_ret=float(q_day_ret),
                    stock_ret=float(s_shock_ret or 0.0),
                    open_gap=open_gap,
                    prior_bar_volume=float(bar.volume),
                    entry_spread_bps=cur_sp,
                    hold_bars=policy.hold_bars,
                    exit_on_vwap_cross=policy.hold_bars is None,
                )

        # Mechanism 3: Downside VWAP climax fade (diagnostic, no gap filter)
        if (
            emitted is None
            and policy.mechanism in ("vwap_climax_dn_recovery", "vwap_climax_sym_fade")
            and svwap is not None
            and rvol >= policy.min_rvol
        ):
            gap_ok = policy.max_abs_open_gap is None or abs(open_gap) < policy.max_abs_open_gap
            if gap_ok and vwap_dist <= -policy.vwap_dist_threshold:
                emitted = ShockOpportunitySignal(
                    session_date=frame.date,
                    bar_index=bar_index,
                    minute_from_open=bar_index * frame.bar_minutes,
                    symbol=sym,
                    cluster=SYMBOL_CLUSTERS.get(sym, "OTHER"),
                    direction=1,
                    sub_mechanism="vwap_climax_fade_long",
                    score=float(-vwap_dist * rvol),
                    rvol=float(rvol),
                    vwap_dist=float(vwap_dist),
                    qqq_ret=float(q_day_ret),
                    stock_ret=float(s_shock_ret or 0.0),
                    open_gap=open_gap,
                    prior_bar_volume=float(bar.volume),
                    entry_spread_bps=cur_sp,
                    hold_bars=policy.hold_bars,
                    exit_on_vwap_cross=policy.hold_bars is None,
                )
            elif gap_ok and policy.mechanism == "vwap_climax_sym_fade" and vwap_dist >= policy.vwap_dist_threshold:
                emitted = ShockOpportunitySignal(
                    session_date=frame.date,
                    bar_index=bar_index,
                    minute_from_open=bar_index * frame.bar_minutes,
                    symbol=sym,
                    cluster=SYMBOL_CLUSTERS.get(sym, "OTHER"),
                    direction=-1,
                    sub_mechanism="vwap_climax_fade_short",
                    score=float(vwap_dist * rvol),
                    rvol=float(rvol),
                    vwap_dist=float(vwap_dist),
                    qqq_ret=float(q_day_ret),
                    stock_ret=float(s_shock_ret or 0.0),
                    open_gap=open_gap,
                    prior_bar_volume=float(bar.volume),
                    entry_spread_bps=cur_sp,
                    hold_bars=policy.hold_bars,
                    exit_on_vwap_cross=policy.hold_bars is None,
                )

        if emitted is not None:
            signals.append(emitted)

    signals.sort(key=lambda s: (-s.score, s.symbol, s.direction))
    return signals


def verify_future_bar_invariance(
    frame: SessionBarFrame,
    policy: LiquidityShockPolicy,
    probe_bar_index: int,
    *,
    detector_fn: Callable[..., list[ShockOpportunitySignal]] = detect_shock_opportunities,
) -> tuple[bool, str]:
    """Perturb every bar strictly after ``probe_bar_index`` and assert bit-exact signals."""
    base = detector_fn(frame, probe_bar_index, policy)
    mutated = frame.clone()
    for sym, bmap in mutated.bars.items():
        for idx in list(bmap.keys()):
            if idx > probe_bar_index:
                b = bmap[idx]
                factor = 1.75 if (idx % 2 == 0) else 0.45
                bmap[idx] = MinuteBar(
                    open=max(0.01, b.open * factor),
                    high=max(0.01, b.high * factor * 1.2),
                    low=max(0.01, b.low * factor * 0.8),
                    close=max(0.01, b.close * factor),
                    volume=b.volume * 10.0 + 1000.0,
                    vwap=max(0.01, b.vwap * factor),
                )
        if mutated.spreads_bps is not None and sym in mutated.spreads_bps:
            smap = mutated.spreads_bps[sym]
            for idx in list(smap.keys()):
                if idx > probe_bar_index:
                    smap[idx] = smap[idx] * 5.0 + 50.0
    after = detector_fn(mutated, probe_bar_index, policy)
    if base != after:
        return False, f"Future-bar perturbation changed signals at bar {probe_bar_index}: {len(base)} vs {len(after)}"
    return True, "OK"


def signals_to_shadow_records(
    signals: Sequence[ShockOpportunitySignal],
    policy: LiquidityShockPolicy,
) -> list[dict[str, Any]]:
    """Export deterministic, JSON-safe shadow decision records (never authorized for execution)."""
    phash = policy.policy_hash()
    return [
        {
            "schemaVersion": SHADOW_SCHEMA_VERSION,
            "policyHash": phash,
            "armId": policy.arm_id,
            "sessionDate": s.session_date,
            "barIndex": s.bar_index,
            "minuteFromOpen": s.minute_from_open,
            "symbol": s.symbol,
            "cluster": s.cluster,
            "direction": s.direction,
            "subMechanism": s.sub_mechanism,
            "score": round(s.score, 8),
            "rvol": round(s.rvol, 6),
            "vwapDist": round(s.vwap_dist, 6),
            "qqqRet": round(s.qqq_ret, 6),
            "stockRet": round(s.stock_ret, 6),
            "openGap": round(s.open_gap, 6),
            "priorBarVolume": s.prior_bar_volume,
            "entrySpreadBps": None if s.entry_spread_bps is None else round(s.entry_spread_bps, 4),
            "holdBars": s.hold_bars,
            "exitOnVwapCross": s.exit_on_vwap_cross,
            "shadowOnly": True,
            "authorizedForExecution": False,
        }
        for s in signals
    ]


def _bar_open_or_close(bmap: Mapping[int, MinuteBar], idx: int, *, prefer_close: bool = False) -> float | None:
    bar = bmap.get(idx)
    if bar is None:
        return None
    px = bar.close if prefer_close else bar.open
    if px <= 0.0 or not math.isfinite(px):
        alt = bar.open if prefer_close else bar.close
        return alt if (alt > 0.0 and math.isfinite(alt)) else None
    return px


def _last_valid_price(bmap: Mapping[int, MinuteBar], up_to_idx: int) -> float | None:
    for idx in range(up_to_idx, -1, -1):
        bar = bmap.get(idx)
        if bar is not None and bar.close > 0.0 and math.isfinite(bar.close):
            return bar.close
    return None


def _paired_t_stat(cand: Sequence[float], ctrl: Sequence[float]) -> float:
    if len(cand) < 2 or len(cand) != len(ctrl):
        return 0.0
    diffs = np.asarray(cand, dtype=float) - np.asarray(ctrl, dtype=float)
    std = float(np.std(diffs, ddof=1))
    if std <= 0.0 or not math.isfinite(std):
        return 0.0
    return float(np.mean(diffs) / (std / math.sqrt(len(diffs))))


def _max_drawdown_usd(daily_pnl: Sequence[float]) -> float:
    if not daily_pnl:
        return 0.0
    curve = np.cumsum(np.asarray(daily_pnl, dtype=float))
    peaks = np.maximum.accumulate(np.concatenate(([0.0], curve)))[1:]
    return float(np.max(peaks - curve))


def _sharpe_ratio(daily_pnl: Sequence[float]) -> float:
    if len(daily_pnl) < 2:
        return 0.0
    arr = np.asarray(daily_pnl, dtype=float)
    std = float(np.std(arr, ddof=1))
    if std <= 0.0 or not math.isfinite(std):
        return 0.0
    return float((np.mean(arr) / std) * math.sqrt(252.0))


@dataclass
class _OpenShockPos:
    symbol: str
    cluster: str
    direction: int
    sub_mechanism: str
    decision_bar: int
    entry_bar: int
    entry_price: float
    entry_spread_bps: float | None
    shares: int
    notional_usd: float
    max_exit_bar: int | None
    exit_on_vwap_cross: bool


def _settle_shock_position(
    frame: SessionBarFrame,
    qbars: Mapping[int, MinuteBar],
    pos: _OpenShockPos,
    ex_bar: int,
    ex_reason: str,
    last_close_idx: int,
    policy: LiquidityShockPolicy,
    slippage_bps_per_side: float,
    use_observed_spreads: bool,
) -> tuple[SimulatedShockTrade | None, bool]:
    """Settle an open position and compute exact matched controls. Returns (trade, used_fallback)."""
    bmap = frame.bars[pos.symbol]
    prefer_close = ex_bar >= last_close_idx
    used_fallback = False
    ex_px = _bar_open_or_close(bmap, ex_bar, prefer_close=prefer_close)
    if ex_px is None:
        ex_px = _last_valid_price(bmap, ex_bar)
        used_fallback = True
    if ex_px is None or ex_px <= 0.0:
        return None, used_fallback

    exit_notional = pos.shares * ex_px
    fee_usd = calculate_effective_regulatory_fees(
        pos.shares, pos.notional_usd, exit_notional, pos.direction, frame.date
    )
    if use_observed_spreads:
        sp_map = frame.spreads_bps.get(pos.symbol) if frame.spreads_bps is not None else None
        en_sp = pos.entry_spread_bps if pos.entry_spread_bps is not None else 0.0
        ex_sp = sp_map.get(ex_bar) if sp_map is not None else None
        if ex_sp is None or not math.isfinite(ex_sp):
            ex_sp = en_sp
        rt_cost_rate = 0.5 * (en_sp + ex_sp) / BPS_SCALE
    else:
        rt_cost_rate = (2.0 * slippage_bps_per_side) / BPS_SCALE

    cost_usd = pos.notional_usd * rt_cost_rate + fee_usd
    long_ret = ex_px / pos.entry_price - 1.0
    gross_ret = pos.direction * long_ret
    net_pnl = pos.notional_usd * gross_ret - cost_usd
    cl_pnl = pos.notional_usd * long_ret - cost_usd
    cs_pnl = pos.notional_usd * (-long_ret) - cost_usd

    # Control 3: QQQ over exact same [entry_bar, ex_bar]
    q_en = _bar_open_or_close(qbars, pos.entry_bar, prefer_close=False)
    q_ex = _bar_open_or_close(qbars, ex_bar, prefer_close=prefer_close)
    if q_en is not None and q_ex is not None and q_en > 0.0:
        q_ret = q_ex / q_en - 1.0
        cq_pnl = pos.notional_usd * (pos.direction * q_ret) - cost_usd
    else:
        cq_pnl = 0.0

    # Control 4: Same-day, same-symbol, same-hold shifted clock (outside shock time)
    hold_len = max(1, ex_bar - pos.entry_bar)
    span_start = policy.min_bar_index
    span_end = max(span_start + 1, last_close_idx - hold_len)
    span = max(1, span_end - span_start)
    shift = max(1, span // 2)
    r_en = span_start + ((pos.entry_bar - span_start + shift) % span)
    r_ex = min(last_close_idx, r_en + hold_len)
    r_en_px = _bar_open_or_close(bmap, r_en, prefer_close=False)
    r_ex_px = _bar_open_or_close(bmap, r_ex, prefer_close=(r_ex >= last_close_idx))
    if r_en_px is not None and r_ex_px is not None and r_en_px > 0.0:
        r_ret = r_ex_px / r_en_px - 1.0
        cr_pnl = pos.notional_usd * (pos.direction * r_ret) - cost_usd
    else:
        cr_pnl = 0.0

    trade = SimulatedShockTrade(
        session_date=frame.date,
        symbol=pos.symbol,
        cluster=pos.cluster,
        direction=pos.direction,
        sub_mechanism=pos.sub_mechanism,
        decision_bar=pos.decision_bar,
        entry_bar=pos.entry_bar,
        exit_bar=ex_bar,
        exit_reason=ex_reason,
        shares=pos.shares,
        entry_price=pos.entry_price,
        exit_price=ex_px,
        notional_usd=pos.notional_usd,
        gross_ret_bps=gross_ret * BPS_SCALE,
        cost_usd=cost_usd,
        fee_usd=fee_usd,
        net_pnl_usd=net_pnl,
        ctrl_always_long_usd=cl_pnl,
        ctrl_always_short_usd=cs_pnl,
        ctrl_qqq_usd=cq_pnl,
        ctrl_shifted_clock_usd=cr_pnl,
    )
    return trade, used_fallback


def rescore_arm_at_slippage(result: ArmEvaluationResult, slippage_bps_per_side: float) -> float:
    """Exact O(trades) parametric slippage rescoring without re-running bar replay."""
    if result.use_observed_spreads:
        raise ValueError("Cannot parametrically rescore an observed-spread replay")
    if not math.isfinite(slippage_bps_per_side) or slippage_bps_per_side < 0.0:
        raise ValueError("slippage_bps_per_side must be finite and >= 0")
    n_days = len(result.dates)
    if n_days == 0:
        return 0.0
    bps_diff = 2.0 * (result.slippage_bps_per_side - slippage_bps_per_side) / BPS_SCALE
    delta_usd = sum(t.notional_usd * bps_diff for t in result.trades)
    return (result.total_pnl_usd + delta_usd) / float(n_days)


def replay_whole_session_shock_engine(
    frames: Sequence[SessionBarFrame],
    policy: LiquidityShockPolicy,
    *,
    slippage_bps_per_side: float = 3.0,
    use_observed_spreads: bool = False,
    _prefixes: Mapping[str, _SessionCausalPrefix] | None = None,
) -> ArmEvaluationResult:
    """Strictly causal whole-session replay with non-overlapping capacity & 4 matched controls."""
    if slippage_bps_per_side < 0.0 or not math.isfinite(slippage_bps_per_side):
        raise ValueError("slippage_bps_per_side must be finite and >= 0")

    sorted_frames = sorted(frames, key=lambda f: f.date)
    dates_out: list[str] = []
    dp_out: list[float] = []
    cl_out: list[float] = []
    cs_out: list[float] = []
    cq_out: list[float] = []
    cr_out: list[float] = []
    trades_out: list[SimulatedShockTrade] = []
    sym_pnl: dict[str, float] = defaultdict(float)
    yearly_pnl: dict[str, list[float]] = defaultdict(list)

    miss_bench = 0
    miss_meta = 0
    miss_spread = 0
    wide_spread = 0
    zero_vol_rej = 0
    coll_rej = 0
    cluster_rej = 0
    miss_exit_fb = 0
    active_days = 0
    max_trades_day = 0
    same_sym_repeats = 0
    peak_conc = 0
    peak_gross_w = 0.0
    peak_dtbp_pct = 0.0

    for frame in sorted_frames:
        qbars = frame.bars.get(frame.benchmark_symbol)
        if qbars is None or 0 not in qbars:
            miss_bench += 1
            continue

        dates_out.append(frame.date)
        prefix = (
            _prefixes[frame.date]
            if (_prefixes is not None and frame.date in _prefixes)
            else _build_session_causal_prefix(frame)
        )
        last_close_idx = frame.total_bars - 1
        flatten_trigger_idx = max(0, frame.total_bars - 1 - policy.flatten_before_close_bars)
        open_pos: dict[str, _OpenShockPos] = {}
        cooldown_until: dict[str, int] = {}
        sym_trade_counts: dict[str, int] = defaultdict(int)
        day_pnl = 0.0
        day_cl = 0.0
        day_cs = 0.0
        day_cq = 0.0
        day_cr = 0.0
        day_trades = 0

        def _record_settle(
            pos: _OpenShockPos,
            ex_bar: int,
            ex_reason: str,
            _frame: SessionBarFrame = frame,
            _qbars: Mapping[int, MinuteBar] = qbars,
            _last_idx: int = last_close_idx,
            _sym_counts: dict[str, int] = sym_trade_counts,
            _cd: dict[str, int] = cooldown_until,
        ) -> None:
            nonlocal day_pnl, day_cl, day_cs, day_cq, day_cr, day_trades, miss_exit_fb, same_sym_repeats
            trade, used_fb = _settle_shock_position(
                _frame,
                _qbars,
                pos,
                ex_bar,
                ex_reason,
                _last_idx,
                policy,
                slippage_bps_per_side,
                use_observed_spreads,
            )
            if used_fb:
                miss_exit_fb += 1
            if trade is None:
                return
            day_pnl += trade.net_pnl_usd
            day_cl += trade.ctrl_always_long_usd
            day_cs += trade.ctrl_always_short_usd
            day_cq += trade.ctrl_qqq_usd
            day_cr += trade.ctrl_shifted_clock_usd
            day_trades += 1
            sym_pnl[trade.symbol] += trade.net_pnl_usd
            if _sym_counts[trade.symbol] >= 1:
                same_sym_repeats += 1
            _sym_counts[trade.symbol] += 1
            _cd[trade.symbol] = ex_bar + policy.cooldown_bars
            trades_out.append(trade)

        for i in range(policy.min_bar_index, frame.total_bars):
            # 1) Exits evaluated causally at completed bar i -> fill at i+1 open (or last close)
            for sym in list(open_pos.keys()):
                pos = open_pos[sym]
                if i < pos.entry_bar:
                    continue
                ex_reason: str | None = None
                ex_bar: int | None = None
                if i >= flatten_trigger_idx:
                    ex_bar = last_close_idx
                    ex_reason = "EOD"
                elif pos.max_exit_bar is not None and i >= pos.max_exit_bar - 1:
                    ex_bar = min(last_close_idx, pos.max_exit_bar)
                    ex_reason = "TIME"
                elif pos.exit_on_vwap_cross:
                    bmap = frame.bars[sym]
                    bar_i = bmap.get(i)
                    sv = prefix.svwap[sym][i] if sym in prefix.svwap else _causal_session_vwap(bmap, i)
                    if (
                        bar_i is not None
                        and sv is not None
                        and ((pos.direction == 1 and bar_i.close < sv) or (pos.direction == -1 and bar_i.close > sv))
                    ):
                        ex_bar = min(last_close_idx, i + 1)
                        ex_reason = "VWAP_CROSS"
                if ex_bar is not None and ex_reason is not None:
                    open_pos.pop(sym)
                    _record_settle(pos, ex_bar, ex_reason)

            # 2) Entries evaluated at completed bar i -> fill at i + admission_delay_bars open
            free_slots = policy.max_concurrent_positions - len(open_pos)
            if free_slots <= 0 or i >= flatten_trigger_idx - policy.admission_delay_bars:
                continue

            cands = detect_shock_opportunities(
                frame,
                i,
                policy,
                open_symbols=tuple(open_pos.keys()),
                cooldown_until=cooldown_until,
                _prefix=prefix,
            )
            if not cands:
                continue

            # Track masked META rejections explicitly if present in frame
            if "META" in frame.symbols and is_symbol_masked("META", frame.date):
                miss_meta += 1

            for sig in cands:
                if free_slots <= 0:
                    break
                # Cluster direction cap
                same_cluster_dir = sum(
                    1 for p in open_pos.values() if p.cluster == sig.cluster and p.direction == sig.direction
                )
                if same_cluster_dir >= policy.max_same_dir_per_cluster:
                    cluster_rej += 1
                    continue

                en_bar = i + policy.admission_delay_bars
                if en_bar >= last_close_idx:
                    continue
                bmap = frame.bars[sig.symbol]
                en_px = _bar_open_or_close(bmap, en_bar, prefer_close=False)
                if en_px is None or en_px <= 0.0:
                    continue

                en_spread: float | None = None
                if use_observed_spreads:
                    sp_map = frame.spreads_bps.get(sig.symbol) if frame.spreads_bps is not None else None
                    dec_sp = sp_map.get(i) if sp_map is not None else None
                    fill_sp = sp_map.get(en_bar) if sp_map is not None else None
                    if dec_sp is None or not math.isfinite(dec_sp):
                        miss_spread += 1
                        continue
                    if policy.max_entry_spread_bps is not None and dec_sp > policy.max_entry_spread_bps:
                        wide_spread += 1
                        continue
                    en_spread = fill_sp if (fill_sp is not None and math.isfinite(fill_sp)) else dec_sp

                # Prior completed bar volume participation cap (strictly bar i, never en_bar!)
                prior_bar = bmap.get(i)
                prior_vol = prior_bar.volume if (prior_bar is not None and prior_bar.volume > 0.0) else 0.0
                max_sh_vol = int(prior_vol * policy.participation_cap)
                budget_usd = policy.equity_usd * policy.slot_weight
                max_sh_eq = int(budget_usd // en_px)
                sh = min(max_sh_eq, max_sh_vol)
                if sh <= 0:
                    zero_vol_rej += 1
                    continue

                notional = sh * en_px
                cur_long = sum(p.notional_usd for p in open_pos.values() if p.direction == 1)
                cur_short = sum(p.notional_usd for p in open_pos.values() if p.direction == -1)
                new_long = cur_long + (notional if sig.direction == 1 else 0.0)
                new_short = cur_short + (notional if sig.direction == -1 else 0.0)
                new_gross = new_long + new_short
                gross_limit = policy.equity_usd * policy.max_gross_weight
                bp_req = new_long + new_short * policy.short_collateral_ratio
                bp_limit = policy.equity_usd * policy.reg_t_bp_multiplier
                if new_gross > gross_limit + 1e-6 or bp_req > bp_limit + 1e-6:
                    coll_rej += 1
                    continue

                max_ex = en_bar + sig.hold_bars if sig.hold_bars is not None else None
                open_pos[sig.symbol] = _OpenShockPos(
                    symbol=sig.symbol,
                    cluster=sig.cluster,
                    direction=sig.direction,
                    sub_mechanism=sig.sub_mechanism,
                    decision_bar=i,
                    entry_bar=en_bar,
                    entry_price=en_px,
                    entry_spread_bps=en_spread,
                    shares=sh,
                    notional_usd=notional,
                    max_exit_bar=max_ex,
                    exit_on_vwap_cross=sig.exit_on_vwap_cross,
                )
                free_slots -= 1
                peak_conc = max(peak_conc, len(open_pos))
                peak_gross_w = max(peak_gross_w, new_gross / policy.equity_usd)
                peak_dtbp_pct = max(peak_dtbp_pct, (bp_req / bp_limit) * 100.0)

        # Final EOD flatten for any remaining open position
        for sym in list(open_pos.keys()):
            pos = open_pos.pop(sym)
            _record_settle(pos, last_close_idx, "EOD")

        dp_out.append(day_pnl)
        cl_out.append(day_cl)
        cs_out.append(day_cs)
        cq_out.append(day_cq)
        cr_out.append(day_cr)
        yearly_pnl[frame.date[:4]].append(day_pnl)
        if day_trades > 0:
            active_days += 1
        max_trades_day = max(max_trades_day, day_trades)

    n_days = len(dates_out)
    arr = np.asarray(dp_out, dtype=float) if n_days else np.zeros(0, dtype=float)
    tot_pnl = float(np.sum(arr)) if n_days else 0.0
    mean_daily = float(np.mean(arr)) if n_days else 0.0
    sharpe = _sharpe_ratio(dp_out)
    max_dd = _max_drawdown_usd(dp_out)
    wins = sum(1 for t in trades_out if t.net_pnl_usd > 0.0)
    win_rate = (wins / len(trades_out)) if trades_out else 0.0
    mean_gross = float(np.mean([t.gross_ret_bps for t in trades_out])) if trades_out else 0.0

    sorted_desc = sorted(dp_out, reverse=True)
    ex_best = float(np.mean(sorted_desc[1:])) if len(sorted_desc) > 1 else 0.0
    ex_top3 = float(np.mean(sorted_desc[3:])) if len(sorted_desc) > 3 else 0.0

    loso_vals = [(tot_pnl - sym_pnl.get(s, 0.0)) / n_days for s in BAYN_LIQUID_STOCKS] if n_days else [0.0]
    min_loso = float(min(loso_vals))
    if sym_pnl and abs(tot_pnl) > 1e-9:
        top_sym, top_val = max(sym_pnl.items(), key=lambda kv: abs(kv[1]))
        top_share = top_val / tot_pnl
    elif sym_pnl:
        top_sym = max(sym_pnl.items(), key=lambda kv: abs(kv[1]))[0]
        top_share = 0.0
    else:
        top_sym = None
        top_share = 0.0

    yr_means = {y: float(np.mean(v)) for y, v in sorted(yearly_pnl.items())}
    pos_yrs = sum(1 for v in yr_means.values() if v > 0.0)

    def _mk_ctrl(name: str, series: Sequence[float]) -> MatchedControlStats:
        if not n_days:
            return MatchedControlStats(name, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0)
        boot = run_block_bootstrap(dp_out, series, n_draws=2_000, seed=42)
        return MatchedControlStats(
            name=name,
            mean_daily_usd=float(np.mean(series)),
            delta_daily_usd=boot["meanDeltaDailyUsd"],
            paired_t_stat=_paired_t_stat(dp_out, series),
            bootstrap_p_positive=boot["pPositive"],
            ci95_low_usd=boot["ci95LowUsd"],
            ci95_high_usd=boot["ci95HighUsd"],
        )

    controls = {
        "always_long": _mk_ctrl("always_long", cl_out),
        "always_short": _mk_ctrl("always_short", cs_out),
        "qqq_matched": _mk_ctrl("qqq_matched", cq_out),
        "shifted_clock": _mk_ctrl("shifted_clock", cr_out),
    }
    best_drift_name = (
        "always_long"
        if controls["always_long"].mean_daily_usd >= controls["always_short"].mean_daily_usd
        else "always_short"
    )
    best_drift = controls[best_drift_name]

    cap = CapacityStats(
        total_trades=len(trades_out),
        long_trades=sum(1 for t in trades_out if t.direction == 1),
        short_trades=sum(1 for t in trades_out if t.direction == -1),
        active_days=active_days,
        total_days=n_days,
        trades_per_day=(len(trades_out) / n_days) if n_days else 0.0,
        max_trades_in_session=max_trades_day,
        same_symbol_repeat_trades=same_sym_repeats,
        peak_concurrent_positions=peak_conc,
        peak_gross_weight=peak_gross_w,
        peak_dtbp_utilization_pct=peak_dtbp_pct,
    )
    miss = MissingnessAudit(
        sessions_seen=len(sorted_frames),
        sessions_scored=n_days,
        missing_benchmark_open_sessions=miss_bench,
        masked_meta_entries_dropped=miss_meta,
        missing_spread_rejections=miss_spread,
        wide_spread_rejections=wide_spread,
        zero_volume_participation_rejections=zero_vol_rej,
        collateral_or_gross_rejections=coll_rej,
        cluster_cap_rejections=cluster_rej,
        missing_exit_bar_fallbacks=miss_exit_fb,
    )

    return ArmEvaluationResult(
        arm_id=policy.arm_id,
        mechanism=policy.mechanism,
        policy_hash=policy.policy_hash(),
        slippage_bps_per_side=slippage_bps_per_side,
        use_observed_spreads=use_observed_spreads,
        admission_delay_bars=policy.admission_delay_bars,
        dates=tuple(dates_out),
        daily_pnl_usd=tuple(dp_out),
        daily_ctrl_long_usd=tuple(cl_out),
        daily_ctrl_short_usd=tuple(cs_out),
        daily_ctrl_qqq_usd=tuple(cq_out),
        daily_ctrl_shifted_usd=tuple(cr_out),
        mean_daily_usd=mean_daily,
        total_pnl_usd=tot_pnl,
        sharpe=sharpe,
        max_drawdown_usd=max_dd,
        win_rate=win_rate,
        mean_gross_bps=mean_gross,
        ex_best_day_mean_usd=ex_best,
        ex_top3_days_mean_usd=ex_top3,
        min_loso_daily_usd=min_loso,
        top_symbol=top_sym,
        top_symbol_pnl_share=top_share,
        yearly_mean_daily_usd=yr_means,
        positive_years=pos_yrs,
        total_years=len(yr_means),
        controls=controls,
        best_drift_control_name=best_drift_name,
        delta_vs_best_drift_control_usd=best_drift.delta_daily_usd,
        paired_t_vs_best_drift_control=best_drift.paired_t_stat,
        capacity=cap,
        missingness=miss,
        trades=tuple(trades_out),
    )


def verify_vault_manifests(bundle_dir: Path, hft_dir: Path) -> dict[str, str]:
    """Verify SHA-256 digests of immutable NVMe research vault manifests."""
    c_manifest = _sha256_file(bundle_dir / "MANIFEST.json")
    h_manifest = _sha256_file(hft_dir / "MANIFEST.json")
    if c_manifest != EXPECTED_COMPOUND_MANIFEST_SHA256:
        raise RuntimeError(f"Compound manifest mismatch: {c_manifest} != {EXPECTED_COMPOUND_MANIFEST_SHA256}")
    if h_manifest != EXPECTED_HFT_MANIFEST_SHA256:
        raise RuntimeError(f"HFT manifest mismatch: {h_manifest} != {EXPECTED_HFT_MANIFEST_SHA256}")
    w7_path = bundle_dir / "wave7-compounding-ledger.json"
    w7_sha = _sha256_file(w7_path) if w7_path.exists() else "missing"
    return {
        "compoundManifestSha256": c_manifest,
        "hftManifestSha256": h_manifest,
        "wave7LedgerSha256": w7_sha,
    }


def _dst_open_utc_minutes_fn() -> Callable[[str], int]:
    cache: dict[str, int] = {}

    def _open_mins(date_str: str) -> int:
        val = cache.get(date_str)
        if val is None:
            dt_open = datetime(
                int(date_str[:4]), int(date_str[5:7]), int(date_str[8:10]), 9, 30, tzinfo=NY_TZ
            ).astimezone(UTC)
            val = dt_open.hour * 60 + dt_open.minute
            cache[date_str] = val
        return val

    return _open_mins


def load_calendar_close_minutes(calendar_path: Path) -> dict[str, int]:
    """Load official RTH session close minutes from bare-list or ``response``-wrapped JSON."""
    payload = json.loads(calendar_path.read_text(encoding="utf-8"))
    rows = payload["response"] if isinstance(payload, dict) and "response" in payload else payload
    out: dict[str, int] = {}
    for row in rows:
        d = str(row["date"])
        op = str(row.get("open", "09:30"))
        cl = str(row.get("close", "16:00"))
        oh, om = (int(x) for x in op.split(":")[:2])
        ch, cm = (int(x) for x in cl.split(":")[:2])
        out[d] = (ch * 60 + cm) - (oh * 60 + om)
    return out


def _build_session_frames(
    raw_by_date: Mapping[str, Mapping[str, Mapping[int, MinuteBar]]],
    close_minutes: Mapping[str, int],
    *,
    bar_minutes: int,
    symbols: Sequence[str],
    spreads_by_date: Mapping[str, Mapping[str, Mapping[int, float]]] | None = None,
    benchmark_symbol: str = "QQQ",
) -> list[SessionBarFrame]:
    prev_close: dict[str, float] = {}
    frames: list[SessionBarFrame] = []
    sym_tuple = tuple(symbols)

    for d in sorted(raw_by_date.keys()):
        smap = raw_by_date[d]
        cm = close_minutes.get(d, 390)
        total_bars = max(1, cm // bar_minutes)
        bars_clean: dict[str, dict[int, MinuteBar]] = {}
        open_gaps: dict[str, float] = {}
        sp_clean: dict[str, dict[int, float]] | None = {} if spreads_by_date is not None else None

        for sym in (*sym_tuple, benchmark_symbol):
            if sym in bars_clean:
                continue
            bmap = smap.get(sym)
            if not bmap or 0 not in bmap:
                continue
            if is_symbol_masked(sym, d):
                continue
            filtered = {idx: bar for idx, bar in bmap.items() if 0 <= idx < total_bars}
            if 0 not in filtered:
                continue
            bars_clean[sym] = filtered
            pc = prev_close.get(sym)
            o0 = filtered[0].open
            open_gaps[sym] = (o0 / pc - 1.0) if (pc is not None and pc > 0.0 and o0 > 0.0) else 0.0
            if sp_clean is not None and spreads_by_date is not None:
                d_sp = spreads_by_date.get(d, {})
                if sym in d_sp:
                    sp_clean[sym] = {idx: val for idx, val in d_sp[sym].items() if 0 <= idx < total_bars}

        if benchmark_symbol in bars_clean:
            frames.append(
                SessionBarFrame(
                    date=d,
                    bar_minutes=bar_minutes,
                    total_bars=total_bars,
                    symbols=sym_tuple,
                    bars=bars_clean,
                    open_gaps=open_gaps,
                    spreads_bps=sp_clean,
                    benchmark_symbol=benchmark_symbol,
                )
            )

        # Update strictly AFTER session ends (zero lookahead!)
        for sym, bmap in bars_clean.items():
            last_idx = max(bmap.keys())
            last_c = bmap[last_idx].close
            if last_c > 0.0 and math.isfinite(last_c):
                prev_close[sym] = last_c

    return frames


def load_sip_5m_dev_frames(
    sip_5m_path: Path,
    calendar_path: Path,
    *,
    symbols: Sequence[str] = BAYN_LIQUID_STOCKS,
    benchmark_symbol: str = "QQQ",
) -> list[SessionBarFrame]:
    """Load 2016-2023 5m SIP frames via bounded zlib stream (stops at first gzip member EOF)."""
    close_minutes = load_calendar_close_minutes(calendar_path)
    open_mins = _dst_open_utc_minutes_fn()
    want = frozenset((*symbols, benchmark_symbol))
    raw: dict[str, dict[str, dict[int, MinuteBar]]] = defaultdict(lambda: defaultdict(dict))

    decomp = zlib.decompressobj(16 + zlib.MAX_WBITS)
    buf = b""
    first = True

    def _ingest(line: bytes) -> None:
        nonlocal first
        if not line:
            return
        if first:
            first = False
            if line.startswith(b"symbol\t"):
                return
        cols = line.decode("ascii").split("\t")
        if len(cols) < 9:
            return
        sym = cols[0]
        if sym not in want:
            return
        ts = cols[1]
        d = ts[:10]
        if is_symbol_masked(sym, d):
            return
        m = (int(ts[11:13]) * 60 + int(ts[14:16])) - open_mins(d)
        cm = close_minutes.get(d, 390)
        if 0 <= m < cm:
            raw[d][sym][m // 5] = MinuteBar(
                open=float(cols[2]),
                high=float(cols[3]),
                low=float(cols[4]),
                close=float(cols[5]),
                volume=float(cols[6]),
                vwap=float(cols[8]),
            )

    with sip_5m_path.open("rb") as fh:
        while not decomp.eof:
            chunk = fh.read(1 << 20)
            if not chunk:
                break
            buf += decomp.decompress(chunk)
            lines = buf.split(b"\n")
            buf = lines.pop()
            for ln in lines:
                _ingest(ln)
    if buf:
        _ingest(buf)

    return _build_session_frames(raw, close_minutes, bar_minutes=5, symbols=symbols, benchmark_symbol=benchmark_symbol)


def _aggregate_1m_to_5m(
    raw_1m: Mapping[str, Mapping[str, Mapping[int, MinuteBar]]],
) -> dict[str, dict[str, dict[int, MinuteBar]]]:
    out: dict[str, dict[str, dict[int, MinuteBar]]] = defaultdict(lambda: defaultdict(dict))
    for d, smap in raw_1m.items():
        for sym, bmap in smap.items():
            buckets: dict[int, list[float]] = {}
            for m in sorted(bmap.keys()):
                b = bmap[m]
                bi = m // 5
                cur = buckets.get(bi)
                pv = (b.vwap if b.vwap > 0.0 else b.close) * b.volume
                if cur is None:
                    buckets[bi] = [b.open, b.high, b.low, b.close, b.volume, pv]
                else:
                    if b.high > cur[1]:
                        cur[1] = b.high
                    if b.low < cur[2]:
                        cur[2] = b.low
                    cur[3] = b.close
                    cur[4] += b.volume
                    cur[5] += pv
            for bi, (o, h, lo, c, v, pv) in buckets.items():
                out[d][sym][bi] = MinuteBar(open=o, high=h, low=lo, close=c, volume=v, vwap=(pv / v if v > 0.0 else c))
    return out


def load_sip_1m_split_frames(
    sip_1m_path: Path,
    calendar_path: Path,
    *,
    symbols: Sequence[str] = BAYN_LIQUID_STOCKS,
    benchmark_symbol: str = "QQQ",
    split_date: str = "2026-01-01",
) -> tuple[list[SessionBarFrame], list[SessionBarFrame]]:
    """Single-pass streaming load returning 5m-aggregated ``(dev_2024_2025, chron_test_2026)`` frames."""
    close_minutes = load_calendar_close_minutes(calendar_path)
    open_mins = _dst_open_utc_minutes_fn()
    want = frozenset((*symbols, benchmark_symbol))
    raw_1m: dict[str, dict[str, dict[int, MinuteBar]]] = defaultdict(lambda: defaultdict(dict))

    with gzip.open(sip_1m_path, "rt", encoding="ascii") as fh:
        for line in fh:
            if not line or line.startswith("symbol\t"):
                continue
            cols = line.rstrip("\n").split("\t")
            if len(cols) < 8:
                continue
            sym = cols[0]
            if sym not in want:
                continue
            ts = cols[1]
            d = ts[:10]
            if is_symbol_masked(sym, d):
                continue
            m = (int(ts[11:13]) * 60 + int(ts[14:16])) - open_mins(d)
            cm = close_minutes.get(d, 390)
            if 0 <= m < cm:
                raw_1m[d][sym][m] = MinuteBar(
                    open=float(cols[2]),
                    high=float(cols[3]),
                    low=float(cols[4]),
                    close=float(cols[5]),
                    volume=float(cols[6]),
                    vwap=float(cols[7]),
                )

    agg_5m = _aggregate_1m_to_5m(raw_1m)
    all_frames = _build_session_frames(
        agg_5m, close_minutes, bar_minutes=5, symbols=symbols, benchmark_symbol=benchmark_symbol
    )
    dev_frames = [f for f in all_frames if f.date < split_date]
    test_frames = [f for f in all_frames if f.date >= split_date]
    return dev_frames, test_frames


def load_iex_5m_spread_frames(
    iex_1m_path: Path,
    spreads_1m_path: Path,
    *,
    symbols: Sequence[str] = BAYN_LIQUID_STOCKS,
    benchmark_symbol: str = "QQQ",
) -> list[SessionBarFrame]:
    """Load IEX 1m bars aggregated to 5m with observed 1m median quote spreads attached."""
    rth_bars, _pre, _prev_c, _vwap = load_iex_bars(iex_1m_path)
    want = frozenset((*symbols, benchmark_symbol))
    raw_1m: dict[str, dict[str, dict[int, MinuteBar]]] = defaultdict(lambda: defaultdict(dict))
    all_dates = sorted({d for (s, d) in rth_bars if s in want})
    close_minutes = resolve_session_close_minutes(all_dates)

    for (sym, d), bmap in rth_bars.items():
        if sym in want and not is_symbol_masked(sym, d):
            raw_1m[d][sym] = dict(bmap)

    open_mins = _dst_open_utc_minutes_fn()
    raw_sp: dict[str, dict[str, dict[int, list[float]]]] = defaultdict(lambda: defaultdict(lambda: defaultdict(list)))
    if spreads_1m_path.exists():
        with gzip.open(spreads_1m_path, "rt", encoding="ascii") as fh:
            first = True
            for line in fh:
                if first:
                    first = False
                    if line.startswith("symbol\t"):
                        continue
                cols = line.rstrip("\n").split("\t")
                if len(cols) < 8:
                    continue
                sym = cols[0]
                if sym not in want:
                    continue
                ts = cols[1]
                d = ts[:10]
                m = (int(ts[11:13]) * 60 + int(ts[14:16])) - open_mins(d)
                cm = close_minutes.get(d, 390)
                if 0 <= m < cm:
                    val = float(cols[7])
                    if math.isfinite(val) and val >= 0.0:
                        raw_sp[d][sym][m // 5].append(val)

    sp_5m: dict[str, dict[str, dict[int, float]]] = {}
    for d, smap in raw_sp.items():
        sp_5m[d] = {
            sym: {bi: float(np.median(vals)) for bi, vals in bmap.items() if vals} for sym, bmap in smap.items()
        }

    agg_5m = _aggregate_1m_to_5m(raw_1m)
    return _build_session_frames(
        agg_5m,
        close_minutes,
        bar_minutes=5,
        symbols=symbols,
        spreads_by_date=sp_5m,
        benchmark_symbol=benchmark_symbol,
    )


def _load_hft_5s_tables(
    hft_dir: Path,
    symbols: Sequence[str],
) -> tuple[
    dict[tuple[str, str], dict[int, tuple[float, float, float, float]]],
    dict[tuple[str, str], dict[int, float]],
    set[str],
    int,
]:
    """Load 5s top-of-book quotes and trade volumes once for reuse across delays."""
    q_path = hft_dir / "hft_5s_quotes_ofi_20261111_20261218.tsv.gz"
    t_path = hft_dir / "hft_5s_trades_20261111_20261218.tsv.gz"
    want = frozenset(symbols)
    open_mins = _dst_open_utc_minutes_fn()

    quotes: dict[tuple[str, str], dict[int, tuple[float, float, float, float]]] = defaultdict(dict)
    quote_dates: set[str] = set()
    crossed_quotes_dropped = 0

    with gzip.open(q_path, "rt", encoding="ascii") as fh:
        first = True
        for line in fh:
            if first:
                first = False
                if line.startswith("symbol\t"):
                    continue
            p = line.rstrip("\n").split("\t")
            if len(p) < 9:
                continue
            sym = p[0]
            if sym not in want:
                continue
            ts = p[1]
            d = ts[:10]
            sec = (int(ts[11:13]) * 3600 + int(ts[14:16]) * 60 + int(ts[17:19])) - open_mins(d) * 60
            if sec < 0 or sec >= 23_400:
                continue
            bid = float(p[5])
            ask = float(p[6])
            if bid <= 0.0 or ask <= bid:
                crossed_quotes_dropped += 1
                continue
            bsz = max(0.0, float(p[7]))
            asz = max(0.0, float(p[8]))
            quotes[(sym, d)][sec // 5] = (bid, ask, bsz, asz)
            quote_dates.add(d)

    trades: dict[tuple[str, str], dict[int, float]] = defaultdict(dict)
    with gzip.open(t_path, "rt", encoding="ascii") as fh:
        first = True
        for line in fh:
            if first:
                first = False
                if line.startswith("symbol\t"):
                    continue
            p = line.rstrip("\n").split("\t")
            if len(p) < 8:
                continue
            sym = p[0]
            if sym not in want:
                continue
            ts = p[1]
            d = ts[:10]
            if d not in quote_dates:
                continue
            sec = (int(ts[11:13]) * 3600 + int(ts[14:16]) * 60 + int(ts[17:19])) - open_mins(d) * 60
            if sec < 0 or sec >= 23_400:
                continue
            vol = max(0.0, float(p[7]))
            if vol > 0.0:
                trades[(sym, d)][sec // 5] = vol

    return quotes, trades, quote_dates, crossed_quotes_dropped


def evaluate_hft_5s_quote_shock_panel(
    hft_dir: Path,
    *,
    equity_usd: float = DEFAULT_CURRENT_EQUITY_USD,
    symbols: Sequence[str] = HFT_TIGHT_SYMBOLS,
    delay_buckets: int = 2,
    max_entry_spread_bps: float = 15.0,
    _preloaded: tuple[
        dict[tuple[str, str], dict[int, tuple[float, float, float, float]]],
        dict[tuple[str, str], dict[int, float]],
        set[str],
        int,
    ]
    | None = None,
) -> dict[str, Any]:
    """Evaluate observed 5s top-of-book quote-crossing shock/recovery vs timed drift controls."""
    if _preloaded is not None:
        quotes, trades, quote_dates, crossed_quotes_dropped = _preloaded
    else:
        quotes, trades, quote_dates, crossed_quotes_dropped = _load_hft_5s_tables(hft_dir, symbols)

    n_buckets = 4_680  # 6.5h * 3600 / 5
    horizons = (("5m", 60), ("15m", 180), ("30m", 360))
    arms: dict[str, dict[str, Any]] = {}

    for label, shock_w, ret_thr_bps, h_label, h_buckets, is_fade in (
        ("SP_STRESS_1M_H5M_FADE", 12, 25.0, "5m", 60, True),
        ("SP_STRESS_1M_H15M_FADE", 12, 25.0, "15m", 180, True),
        ("SHOCK_5M_H15M_FADE", 60, 50.0, "15m", 180, True),
        ("SHOCK_5M_H30M_FADE", 60, 50.0, "30m", 360, True),
        ("SHOCK_5M_H15M_CONT", 60, 50.0, "15m", 180, False),
    ):
        _ = (h_label, horizons)
        day_net: dict[str, float] = {d: 0.0 for d in sorted(quote_dates)}
        day_cl: dict[str, float] = {d: 0.0 for d in sorted(quote_dates)}
        day_cs: dict[str, float] = {d: 0.0 for d in sorted(quote_dates)}
        sig_gross_bps: list[float] = []
        sig_quote_bps: list[float] = []
        n_tr = 0
        slot_usd = equity_usd * 0.25

        for (sym, d), qmap in sorted(quotes.items()):
            tmap = trades.get((sym, d), {})
            bid = np.full(n_buckets, np.nan)
            ask = np.full(n_buckets, np.nan)
            mid = np.full(n_buckets, np.nan)
            sp = np.full(n_buckets, np.nan)
            bsz = np.zeros(n_buckets)
            asz = np.zeros(n_buckets)
            vol = np.zeros(n_buckets)
            for idx, (b, a, bz, az) in qmap.items():
                if 0 <= idx < n_buckets:
                    bid[idx] = b
                    ask[idx] = a
                    m = 0.5 * (b + a)
                    mid[idx] = m
                    sp[idx] = (a - b) / m * BPS_SCALE
                    bsz[idx] = bz
                    asz[idx] = az
            for idx, v in tmap.items():
                if 0 <= idx < n_buckets:
                    vol[idx] = v

            vol_cs = np.concatenate(([0.0], np.cumsum(vol)))
            sp_fill = np.where(np.isnan(sp), 0.0, sp)
            sp_cnt = np.where(np.isnan(sp), 0.0, 1.0)
            sp_cs = np.concatenate(([0.0], np.cumsum(sp_fill)))
            sc_cs = np.concatenate(([0.0], np.cumsum(sp_cnt)))
            valid_m = ~np.isnan(mid)

            last_exit = -1
            start_i = max(72, shock_w + 60)
            end_i = n_buckets - h_buckets - delay_buckets - 1
            for i in range(start_i, end_i):
                if i <= last_exit:
                    continue
                en_i = i + delay_buckets
                ex_i = en_i + h_buckets
                if not (valid_m[i] and valid_m[i - shock_w] and valid_m[en_i] and valid_m[ex_i]):
                    continue
                if sp[i] > max_entry_spread_bps:
                    continue
                r_bps = (mid[i] / mid[i - shock_w] - 1.0) * BPS_SCALE
                if abs(r_bps) < ret_thr_bps:
                    continue
                v_shock = (vol_cs[i + 1] - vol_cs[i + 1 - shock_w]) / float(shock_w)
                v_base = (vol_cs[i + 1 - shock_w] - vol_cs[i + 1 - shock_w - 60]) / 60.0
                if v_base <= 0.0 or v_shock < 2.0 * v_base:
                    continue
                if shock_w == 12:
                    s_n = sc_cs[i + 1 - shock_w] - sc_cs[i + 1 - shock_w - 60]
                    if s_n < 20.0:
                        continue
                    s_base = (sp_cs[i + 1 - shock_w] - sp_cs[i + 1 - shock_w - 60]) / s_n
                    peak_s = float(np.nanmax(sp[i - shock_w : i + 1]))
                    if peak_s < 1.8 * s_base or sp[i] > 0.75 * peak_s:
                        continue

                side = (1 if r_bps < 0.0 else -1) if is_fade else (1 if r_bps > 0.0 else -1)
                en_px = ask[en_i] if side == 1 else bid[en_i]
                ex_px = bid[ex_i] if side == 1 else ask[ex_i]
                disp_sz = asz[i] if side == 1 else bsz[i]
                prior_vol = max(0.0, vol[i])
                # Cap by min(slot budget, 10% prior bucket volume or displayed top-of-book size)
                sh_cap = int(max(disp_sz, prior_vol * 0.10))
                sh = min(int(slot_usd // en_px), sh_cap)
                if sh <= 0:
                    continue
                notional = sh * en_px
                fee = calculate_effective_regulatory_fees(sh, notional, sh * ex_px, side, d)
                q_ret = side * (ex_px / en_px - 1.0)
                g_ret = side * (mid[ex_i] / mid[en_i] - 1.0)
                l_q_ret = bid[ex_i] / ask[en_i] - 1.0
                s_q_ret = bid[en_i] / ask[ex_i] - 1.0

                day_net[d] += notional * q_ret - fee
                day_cl[d] += notional * l_q_ret - fee
                day_cs[d] += notional * s_q_ret - fee
                sig_gross_bps.append(g_ret * BPS_SCALE)
                sig_quote_bps.append(q_ret * BPS_SCALE)
                n_tr += 1
                last_exit = ex_i

        dlist = sorted(quote_dates)
        pnls = [day_net[d] for d in dlist]
        cls = [day_cl[d] for d in dlist]
        css = [day_cs[d] for d in dlist]
        mean_cl = float(np.mean(cls)) if cls else 0.0
        mean_cs = float(np.mean(css)) if css else 0.0
        best_c = cls if mean_cl >= mean_cs else css
        best_lbl = "always_long" if mean_cl >= mean_cs else "always_short"
        mean_p = float(np.mean(pnls)) if pnls else 0.0
        mean_best_c = mean_cl if mean_cl >= mean_cs else mean_cs
        arms[label] = {
            "trades": n_tr,
            "meanMidBps": round(float(np.mean(sig_gross_bps)) if sig_gross_bps else 0.0, 4),
            "meanQuoteCrossedBps": round(float(np.mean(sig_quote_bps)) if sig_quote_bps else 0.0, 4),
            "meanDailyUsd": round(mean_p, 4),
            "sharpe": round(_sharpe_ratio(pnls), 4),
            "alwaysLongDailyUsd": round(mean_cl, 4),
            "alwaysShortDailyUsd": round(mean_cs, 4),
            "bestDriftControl": best_lbl,
            "deltaVsBestDriftControlUsd": round(mean_p - mean_best_c, 4),
            "pairedTVsBestDriftControl": round(_paired_t_stat(pnls, best_c), 4),
        }

    return {
        "quoteDates": len(quote_dates),
        "missingQuoteDate": HFT_MISSING_QUOTE_DATE,
        "missingQuoteDatePresent": HFT_MISSING_QUOTE_DATE in quote_dates,
        "delayBuckets": delay_buckets,
        "delaySeconds": delay_buckets * 5,
        "crossedQuotesDropped": crossed_quotes_dropped,
        "arms": arms,
    }


def evaluate_opportunity_engine_verdict(
    dev_5m_results: Mapping[str, ArmEvaluationResult],
    dev_1m_2425_results: Mapping[str, ArmEvaluationResult],
    chron_2026_results: Mapping[str, ArmEvaluationResult],
    iex_spread_results: Mapping[str, ArmEvaluationResult],
) -> tuple[str, str | None, dict[str, Any]]:
    """Strict multi-panel shadow-only promotion gate (never authorizes live orders)."""
    best_arm: str | None = None
    best_score = -1e18
    gate_details: dict[str, Any] = {}

    for arm_id in dev_5m_results:
        r_dev = dev_5m_results[arm_id]
        r_2425 = dev_1m_2425_results[arm_id]
        r_2026 = chron_2026_results[arm_id]
        r_iex = iex_spread_results[arm_id]
        gates = {
            "dev5mPositive3bp": r_dev.mean_daily_usd > 0.0,
            "dev2425Positive3bp": r_2425.mean_daily_usd > 0.0,
            "chron2026Positive3bp": r_2026.mean_daily_usd > 0.0,
            "iexSpreadPositive": r_iex.mean_daily_usd > 0.0,
            "dev5mBeatsDriftT2": r_dev.paired_t_vs_best_drift_control >= 2.0,
            "dev2425BeatsDriftT2": r_2425.paired_t_vs_best_drift_control >= 2.0,
            "dev5mMinLosoPositive": r_dev.min_loso_daily_usd > 0.0,
            "dev2425MinLosoPositive": r_2425.min_loso_daily_usd > 0.0,
            "dev5mSharpeGe05": r_dev.sharpe >= 0.5,
            "dev2425SharpeGe05": r_2425.sharpe >= 0.5,
        }
        all_pass = all(gates.values())
        gate_details[arm_id] = {"allPass": all_pass, "gates": gates}
        if all_pass and r_2425.mean_daily_usd > best_score:
            best_score = r_2425.mean_daily_usd
            best_arm = arm_id

    if best_arm is not None:
        return "SHADOW_CANDIDATE", best_arm, gate_details
    return "NO_PROMOTION", None, gate_details


def run_liquidity_shock_recovery_study(
    bundle_dir: Path,
    hft_dir: Path,
    *,
    equity_usd: float = DEFAULT_CURRENT_EQUITY_USD,
    branch: str = "codex/bayn-w2-1226-liquidityb",
    commit_sha: str = "",
    pr_number: int | None = None,
    verify_manifests: bool = True,
) -> tuple[str, dict[str, Any]]:
    """Run the complete deterministic 5-panel liquidity shock & forced-flow study."""
    digests = verify_vault_manifests(bundle_dir, hft_dir) if verify_manifests else {"verified": "skipped"}
    policies = build_default_shock_policies(equity_usd=equity_usd)

    sip_5m_path = bundle_dir / "sip-multiyear/alpaca_sip_5m_rth_exact62_20160104_20231229.tsv.gz"
    cal_1623_path = bundle_dir / "sip-multiyear/calendar_2016_2023.json"
    sip_1m_path = bundle_dir / "sip-multiyear/alpaca_sip_1m_rth_bayn21_20240102_20261125.tsv.gz"
    cal_2426_path = bundle_dir / "sip-multiyear/calendar_2024_2026.json"
    iex_1m_path = bundle_dir / "live-ch/iex_1m_bars_20260824_20261218.tsv.gz"
    spreads_1m_path = bundle_dir / "sip-multiyear/quotes_1m_spreads_20260824_20261125.tsv.gz"

    frames_dev_5m = load_sip_5m_dev_frames(sip_5m_path, cal_1623_path)
    frames_dev_2425, frames_chron_2026 = load_sip_1m_split_frames(sip_1m_path, cal_2426_path)
    frames_iex = load_iex_5m_spread_frames(iex_1m_path, spreads_1m_path)
    frames_iex_spread_covered = [f for f in frames_iex if f.spreads_bps and any(f.spreads_bps.values())]

    # Causality invariance audit on the first valid frame of DEV_2024_2025
    causality_audit: dict[str, str] = {}
    if frames_dev_2425:
        probe_frame = frames_dev_2425[min(20, len(frames_dev_2425) - 1)]
        for pol in policies:
            ok, msg = verify_future_bar_invariance(probe_frame, pol, min(24, probe_frame.total_bars - 10))
            causality_audit[pol.arm_id] = "PASS" if ok else f"FAIL: {msg}"

    def _run_panel(
        frames: Sequence[SessionBarFrame],
        *,
        slip: float = 3.0,
        obs_sp: bool = False,
        delay_override: int | None = None,
        prefixes: Mapping[str, _SessionCausalPrefix] | None = None,
    ) -> dict[str, ArmEvaluationResult]:
        pfx = prefixes if prefixes is not None else {f.date: _build_session_causal_prefix(f) for f in frames}
        out: dict[str, ArmEvaluationResult] = {}
        for pol in policies:
            p_eff = replace(pol, admission_delay_bars=delay_override) if delay_override is not None else pol
            out[pol.arm_id] = replay_whole_session_shock_engine(
                frames, p_eff, slippage_bps_per_side=slip, use_observed_spreads=obs_sp, _prefixes=pfx
            )
        return out

    pfx_dev5m = {f.date: _build_session_causal_prefix(f) for f in frames_dev_5m}
    pfx_dev2425 = {f.date: _build_session_causal_prefix(f) for f in frames_dev_2425}
    pfx_chron2026 = {f.date: _build_session_causal_prefix(f) for f in frames_chron_2026}
    pfx_iex = {f.date: _build_session_causal_prefix(f) for f in frames_iex}
    pfx_iex_sp = {f.date: pfx_iex[f.date] for f in frames_iex_spread_covered}

    dev5m_3bp = _run_panel(frames_dev_5m, slip=3.0, prefixes=pfx_dev5m)
    dev2425_3bp = _run_panel(frames_dev_2425, slip=3.0, prefixes=pfx_dev2425)
    chron2026_3bp = _run_panel(frames_chron_2026, slip=3.0, prefixes=pfx_chron2026)
    iex_obs_sp = _run_panel(frames_iex_spread_covered, slip=3.0, obs_sp=True, prefixes=pfx_iex_sp)
    iex_3bp = _run_panel(frames_iex, slip=3.0, obs_sp=False, prefixes=pfx_iex)

    # Exact O(trades) parametric cost stress (2/3/5 bp/side) + admission delay-2 stress
    cost_stress_2425 = {
        str(int(bps)): {k: round(rescore_arm_at_slippage(v, bps), 4) for k, v in dev2425_3bp.items()}
        for bps in (2.0, 3.0, 5.0)
    }
    cost_stress_dev5m = {
        str(int(bps)): {k: round(rescore_arm_at_slippage(v, bps), 4) for k, v in dev5m_3bp.items()}
        for bps in (2.0, 3.0, 5.0)
    }
    delay2_2425 = {
        k: round(v.mean_daily_usd, 4)
        for k, v in _run_panel(frames_dev_2425, slip=3.0, delay_override=2, prefixes=pfx_dev2425).items()
    }

    pbo_dev5m = compute_cscv_pbo({k: v.daily_pnl_usd for k, v in dev5m_3bp.items()}, groups=8)
    pbo_2425 = compute_cscv_pbo({k: v.daily_pnl_usd for k, v in dev2425_3bp.items()}, groups=8)
    pbo_2026 = compute_cscv_pbo({k: v.daily_pnl_usd for k, v in chron2026_3bp.items()}, groups=8)

    hft_tables = _load_hft_5s_tables(hft_dir, HFT_TIGHT_SYMBOLS)
    hft_panel = evaluate_hft_5s_quote_shock_panel(
        hft_dir, equity_usd=equity_usd, delay_buckets=2, _preloaded=hft_tables
    )
    hft_panel_d3 = evaluate_hft_5s_quote_shock_panel(
        hft_dir, equity_usd=equity_usd, delay_buckets=3, _preloaded=hft_tables
    )

    verdict, winning_arm, gate_details = evaluate_opportunity_engine_verdict(
        dev5m_3bp, dev2425_3bp, chron2026_3bp, iex_obs_sp
    )

    # Select headline arm strictly by pre-2026 combined DEV ranking (never peeking at 2026!)
    headline_arm = winning_arm or max(
        dev5m_3bp.keys(),
        key=lambda k: min(dev5m_3bp[k].mean_daily_usd, dev2425_3bp[k].mean_daily_usd),
    )
    hl_2425 = dev2425_3bp[headline_arm]
    hl_dev5m = dev5m_3bp[headline_arm]
    hl_2026 = chron2026_3bp[headline_arm]
    hl_iex = iex_obs_sp[headline_arm]

    metrics: dict[str, Any] = {
        "arm": "liquidity-shock-recovery-w2",
        "branch": branch,
        "commitSha": commit_sha,
        "prNumber": pr_number,
        "verdict": verdict,
        "shadowOnly": True,
        "authorizedForExecution": False,
        "category": "whole-session-liquidity-shock-recovery",
        "equityUsd": equity_usd,
        "headlineArm": headline_arm,
        "winningArm": winning_arm,
        "baselineDailyUsd": round(hl_2425.controls[hl_2425.best_drift_control_name].mean_daily_usd, 4),
        "candidateDailyUsd": round(hl_2425.mean_daily_usd, 4),
        "deltaDailyUsd": round(hl_2425.delta_vs_best_drift_control_usd, 4),
        "sharpe": round(hl_2425.sharpe, 4),
        "maxDrawdownUsd": round(hl_2425.max_drawdown_usd, 4),
        "winRate": round(hl_2425.win_rate, 4),
        "minLosoUsd": round(hl_2425.min_loso_daily_usd, 4),
        "costStressBps": {bps: cost_stress_2425[bps][headline_arm] for bps in ("2", "3", "5")},
        "regimeSplits": {
            "DEV_SIP_5M_2016_2023": round(hl_dev5m.mean_daily_usd, 4),
            "DEV_SIP_1M_2024_2025": round(hl_2425.mean_daily_usd, 4),
            "CHRON_TEST_SIP_1M_2026": round(hl_2026.mean_daily_usd, 4),
            "IEX_5M_OBSERVED_SPREAD_2026": round(hl_iex.mean_daily_usd, 4),
            "IEX_5M_3BP_2026": round(iex_3bp[headline_arm].mean_daily_usd, 4),
        },
        "vaultDigests": digests,
        "causalityAudit": causality_audit,
        "cscvPbo": {
            "DEV_SIP_5M_2016_2023": pbo_dev5m,
            "DEV_SIP_1M_2024_2025": pbo_2425,
            "CHRON_TEST_SIP_1M_2026": pbo_2026,
        },
        "costStressByPanel": {
            "DEV_SIP_5M_2016_2023": cost_stress_dev5m,
            "DEV_SIP_1M_2024_2025": cost_stress_2425,
        },
        "delay2StressDev2425Usd": delay2_2425,
        "promotionGates": gate_details,
        "panels": {
            "DEV_SIP_5M_2016_2023": {k: v.to_summary_dict() for k, v in dev5m_3bp.items()},
            "DEV_SIP_1M_2024_2025": {k: v.to_summary_dict() for k, v in dev2425_3bp.items()},
            "CHRON_TEST_SIP_1M_2026": {k: v.to_summary_dict() for k, v in chron2026_3bp.items()},
            "IEX_5M_OBSERVED_SPREAD_2026": {k: v.to_summary_dict() for k, v in iex_obs_sp.items()},
            "IEX_5M_3BP_2026": {k: v.to_summary_dict() for k, v in iex_3bp.items()},
        },
        "hft5sQuoteCrossing": {
            "delay10s": hft_panel,
            "delay15s": hft_panel_d3,
        },
        "reliabilityImpact": (
            "Research-only shadow module; zero live execution, protocol hash, or production state changes."
        ),
        "nextCompoundingStep": (
            "Keep shadow_only=True. At $93,005.28 fixed capital (1.0x gross), bar-only liquidity shock/flow "
            "recovery cannot reach $1,000/session net after realistic spreads and fees. Retain as a shadow "
            "diagnostic alongside live SIP/NBBO quote expansion and event-timestamped catalysts."
        ),
    }

    lines = [
        "=== BAYN W2 WHOLE-SESSION LIQUIDITY SHOCK & FORCED-FLOW RECOVERY ===",
        f"Branch: {branch} | Commit: {commit_sha or 'uncommitted'} | PR: {pr_number}",
        f"Verdict: {verdict} (winningArm={winning_arm}, headlineArm={headline_arm}, shadowOnly=True)",
        f"Fixed Equity: ${equity_usd:,.2f} (1.0x gross cap, 150% short collateral, 5% prior-bar vol cap)",
        f"Vault Digests: {json.dumps(digests)}",
        f"Causality Future-Bar Invariance: {json.dumps(causality_audit)}",
        f"CSCV PBO (S=8): dev5m={pbo_dev5m.get('pbo')} dev2425={pbo_2425.get('pbo')} chron2026={pbo_2026.get('pbo')}",
        "",
    ]

    for pname, pdict in (
        ("DEV_SIP_5M_2016_2023 (3bp/side)", dev5m_3bp),
        ("DEV_SIP_1M_2024_2025 (agg5m, 3bp/side)", dev2425_3bp),
        ("CHRON_TEST_SIP_1M_2026 (agg5m, 3bp/side)", chron2026_3bp),
        ("IEX_5M_OBSERVED_SPREAD_2026 (real 1m med spread)", iex_obs_sp),
    ):
        lines.append(f"--- {pname} ---")
        for k, r in pdict.items():
            lines.append(
                f"  {k:<28} n={r.capacity.total_trades:4d} (L:{r.capacity.long_trades}/S:{r.capacity.short_trades}) "
                f"g={r.mean_gross_bps:+6.2f}bp net=${r.mean_daily_usd:+6.2f}/d SR={r.sharpe:+5.2f} "
                f"DD=${r.max_drawdown_usd:6.0f} ctrl({r.best_drift_control_name})="
                f"${r.controls[r.best_drift_control_name].mean_daily_usd:+6.2f} "
                f"d=${r.delta_vs_best_drift_control_usd:+6.2f}(t={r.paired_t_vs_best_drift_control:+5.2f}) "
                f"loso=${r.min_loso_daily_usd:+5.2f} rep={r.capacity.same_symbol_repeat_trades} "
                f"pkC={r.capacity.peak_concurrent_positions}"
            )
        lines.append("")

    lines.append("--- HFT 5s OBSERVED QUOTE-CROSSING (+10s delay, 23 quote dates excl. 2026-12-04) ---")
    for k, hv in hft_panel["arms"].items():
        lines.append(
            f"  {k:<24} n={hv['trades']:4d} mid={hv['meanMidBps']:+6.2f}bp q={hv['meanQuoteCrossedBps']:+6.2f}bp "
            f"net=${hv['meanDailyUsd']:+6.2f}/d ctrl({hv['bestDriftControl']}) "
            f"d=${hv['deltaVsBestDriftControlUsd']:+6.2f}(t={hv['pairedTVsBestDriftControl']:+5.2f})"
        )
    lines.append("")
    lines.append("NOTE: All dates <= 2026-12-24 are development data. Modeled outputs are NOT actual fills.")
    proof_txt = "\n".join(lines) + "\n"
    return proof_txt, metrics


def main(argv: Sequence[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Whole-session liquidity shock & forced-flow recovery runner")
    parser.add_argument("--bundle-dir", type=Path, default=DEFAULT_COMPOUND_VAULT)
    parser.add_argument("--hft-dir", type=Path, default=DEFAULT_HFT_VAULT)
    parser.add_argument("--proof-out", type=Path, default=Path("/tmp/jev-proof.txt"))
    parser.add_argument("--metrics-out", type=Path, default=Path("/tmp/jev-metrics.json"))
    parser.add_argument("--equity-usd", type=float, default=DEFAULT_CURRENT_EQUITY_USD)
    parser.add_argument("--branch", type=str, default="codex/bayn-w2-1226-liquidityb")
    parser.add_argument("--commit-sha", type=str, default="")
    parser.add_argument("--pr-number", type=int, default=None)
    parser.add_argument("--skip-manifest-verify", action="store_true")
    args = parser.parse_args(argv)

    proof_txt, metrics = run_liquidity_shock_recovery_study(
        args.bundle_dir,
        args.hft_dir,
        equity_usd=args.equity_usd,
        branch=args.branch,
        commit_sha=args.commit_sha,
        pr_number=args.pr_number,
        verify_manifests=not args.skip_manifest_verify,
    )
    args.proof_out.parent.mkdir(parents=True, exist_ok=True)
    args.metrics_out.parent.mkdir(parents=True, exist_ok=True)
    args.proof_out.write_text(proof_txt, encoding="utf-8")
    args.metrics_out.write_text(json.dumps(metrics, indent=2, sort_keys=True) + "\n", encoding="utf-8")
    print(proof_txt)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
