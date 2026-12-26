"""Execution-aware, strictly causal exit challenger research engine for Bayn Jev.

Research-only module evaluating whether modifying exit rules (stop width, target scaling,
R-multiple ratchets, close-anchored trailing stops, partial scale-outs, stall/time-decay exits,
breadth/VWAP/QQQ signal exits, or same-symbol opposite-proposal recycling) improves realizable
net profit per session at fixed capital ($93,005.28) relative to the incumbent unchoked 1.5x
session-hold exit and simple time controls.

Key anti-leakage and execution invariants:
- Strictly chronological bar simulation: open stop-gap -> scheduled time/signal exit ->
  open target-gap -> intrabar stop before target -> partial target -> full target ->
  completed-bar holding deadline -> causal end-of-bar updates applied strictly from m + 1.
- Three explicit execution cost modes:
    * ``flat_symmetric_bar``: symmetric slippage per side, touch target fill (parity control).
    * ``quote_spread_aware``: marketable fills pay min(cap, observed_5s_spread)/2 + slippage;
      resting limit targets require strict penny trade-through and pay zero spread crossing.
    * ``displayed_liquidity_quote``: ``quote_spread_aware`` plus entry share capping at the
      causal displayed top-of-book size (fail-closed on quote-covered dates with missing quote).
- Strict two-phase commitment (``_PendingEntry`` -> ``_OpenPosition``), effective-dated
  SEC/CAT/TAF fees, 150% short collateral, Reg-T 4x BP mode, post-stop cooldown, daily halt,
  unconditional ``META < 2022-06-09`` masking, and authoritative ``09:30 ET`` bar-0 requirement.
- Built-in cutoff perturbation audit (``verify_exit_causality``).
- Never submits orders, reads credentials, accesses databases, or mutates live state.
"""

from __future__ import annotations

import argparse
import csv
import gzip
import hashlib
import json
import math
from collections import Counter, defaultdict
from collections.abc import Callable, Mapping, Sequence
from dataclasses import asdict, dataclass, replace
from datetime import datetime
from decimal import Decimal
from pathlib import Path
from typing import Any, Literal
from zoneinfo import ZoneInfo

import numpy as np

from bayn_research.jev.compound_stack_w2 import (
    _make_model_multiplier,
    _quantize_penny,
    filter_v54_proposals,
    precompute_causal_breadth,
    precompute_flow_exhaustion,
    resolve_session_close_minutes,
)
from bayn_research.jev.hft_ofi_microstructure import (
    HftOfiGatePolicy,
    _compute_cscv_pbo_metric,
    _extract_window_lists,
    _paired_sign_flip_p,
    _parse_utc_ms,
    _session_open_utc_ms,
    evaluate_hft_ofi_gate,
    evaluate_overlay_multiplier,
    load_proposal_evaluated_at_ms,
)
from bayn_research.jev.jev_metalabel_calibration import (
    BPS_SCALE,
    CHOP_BULL_SPLIT_DATE,
    DEFAULT_SHORT_COLLATERAL_RATIO,
    IncompleteExit,
    JevProposalRecord,
    MinuteBar,
    _dec,
    _floor_div_shares,
    calculate_effective_regulatory_fees,
    compute_cscv_pbo,
    fit_walk_forward_models,
    is_symbol_masked,
    load_iex_bars,
    load_jev_receipts,
    run_block_bootstrap,
)
from bayn_research.jev.regt_scaling_stress import load_targeted_hft_5s_panels

SCHEMA_VERSION = "bayn.jev-exit-challenger.v1"
DEFAULT_CURRENT_CAPITAL_USD = 93_005.28
NY_TZ = ZoneInfo("America/New_York")

ExecutionCostMode = Literal["flat_symmetric_bar", "quote_spread_aware", "displayed_liquidity_quote"]
IncompleteExitPolicy = Literal["raise", "mark_incomplete"]
ExitFamily = Literal[
    "baseline",
    "time_control",
    "target_scale",
    "r_ratchet",
    "r_trail",
    "partial_runner",
    "stall_decay",
    "signal_exit",
    "matched_risk_stop",
    "reversal_recycle",
]

VALID_EXECUTION_MODES: frozenset[str] = frozenset(
    {"flat_symmetric_bar", "quote_spread_aware", "displayed_liquidity_quote"}
)
VALID_EXIT_FAMILIES: frozenset[str] = frozenset(
    {
        "baseline",
        "time_control",
        "target_scale",
        "r_ratchet",
        "r_trail",
        "partial_runner",
        "stall_decay",
        "signal_exit",
        "matched_risk_stop",
        "reversal_recycle",
    }
)
PASSIVE_TARGET_REASONS: frozenset[str] = frozenset({"TARGET", "TARGET_GAP", "PARTIAL_TGT"})

SIP_SINGLE_NAME_SYMBOLS: frozenset[str] = frozenset(
    {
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
    }
)


def _sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as fh:
        for chunk in iter(lambda: fh.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def _canonical_sha256(payload: Any) -> str:
    encoded = json.dumps(payload, sort_keys=True, separators=(",", ":")).encode("utf-8")
    return hashlib.sha256(encoded).hexdigest()


@dataclass(frozen=True)
class MinuteQuoteSnapshot:
    """Earliest causal 5-second top-of-book snapshot inside a 1-minute regular-session bar."""

    spread_bps: float
    bid_size: int
    ask_size: int
    bucket_start_ms: int
    first_bid: float
    first_ask: float

    def __post_init__(self) -> None:
        if not math.isfinite(self.spread_bps) or self.spread_bps < 0.0:
            raise ValueError(f"spread_bps must be finite and non-negative, got {self.spread_bps!r}")
        if self.bid_size < 0 or self.ask_size < 0:
            raise ValueError("displayed quote sizes must be non-negative")


@dataclass(frozen=True)
class ExitExecutionConfig:
    """Portfolio envelope, capital, and execution-cost settings for exit challenger replay."""

    starting_equity_usd: float = DEFAULT_CURRENT_CAPITAL_USD
    execution_mode: ExecutionCostMode = "flat_symmetric_bar"
    slippage_bps_per_side: float = 2.0
    entry_delay_bars: int = 0
    max_participation_rate: float = 0.25
    max_spread_bps_cap: float = 250.0
    strict_target_trade_through: bool = True
    tick_usd: float = 0.01
    max_concurrent_positions: int = 4
    max_gross_weight: float = 1.80
    max_net_weight: float = 1.00
    max_position_weight: float = 1.00
    max_open_risk_bps: float = 400.0
    max_same_dir_per_cluster: int = 2
    risk_budget_bps: float = 100.0
    hard_halt_drawdown_bps: float = 400.0
    post_stop_cooldown_minutes: float = 15.0
    min_plan_stop_bps: float = 15.0
    min_effective_stop_bps: float = 15.0
    short_collateral_ratio: float = DEFAULT_SHORT_COLLATERAL_RATIO
    buying_power_multiplier: float | None = None
    incomplete_exit_policy: IncompleteExitPolicy = "mark_incomplete"

    def __post_init__(self) -> None:
        if not math.isfinite(self.starting_equity_usd) or self.starting_equity_usd <= 0.0:
            raise ValueError("starting_equity_usd must be finite and positive")
        if self.execution_mode not in VALID_EXECUTION_MODES:
            raise ValueError(f"Unsupported execution_mode: {self.execution_mode!r}")
        if not math.isfinite(self.slippage_bps_per_side) or self.slippage_bps_per_side < 0.0:
            raise ValueError("slippage_bps_per_side must be finite and non-negative")
        if self.entry_delay_bars < 0:
            raise ValueError("entry_delay_bars must be non-negative")
        if not (0.0 < self.max_participation_rate <= 1.0):
            raise ValueError("max_participation_rate must lie in (0, 1]")
        if not math.isfinite(self.max_spread_bps_cap) or self.max_spread_bps_cap < 0.0:
            raise ValueError("max_spread_bps_cap must be finite and non-negative")
        if not math.isfinite(self.tick_usd) or self.tick_usd <= 0.0:
            raise ValueError("tick_usd must be finite and positive")
        if self.max_concurrent_positions < 1:
            raise ValueError("max_concurrent_positions must be >= 1")
        if self.max_gross_weight <= 0.0 or self.max_net_weight < 0.0 or self.max_position_weight <= 0.0:
            raise ValueError("portfolio weight caps must be positive")
        if self.max_open_risk_bps <= 0.0 or self.risk_budget_bps <= 0.0 or self.hard_halt_drawdown_bps <= 0.0:
            raise ValueError("risk budget, open-risk cap, and hard halt must be positive")
        if self.short_collateral_ratio <= 1.0:
            raise ValueError("short_collateral_ratio must be > 1.0")
        if self.buying_power_multiplier is not None and self.buying_power_multiplier <= 0.0:
            raise ValueError("buying_power_multiplier must be positive when set")
        if self.incomplete_exit_policy not in ("raise", "mark_incomplete"):
            raise ValueError(f"Unsupported incomplete_exit_policy: {self.incomplete_exit_policy!r}")

    @classmethod
    def v6_envelope(
        cls,
        *,
        starting_equity_usd: float = DEFAULT_CURRENT_CAPITAL_USD,
        execution_mode: ExecutionCostMode = "flat_symmetric_bar",
        slippage_bps_per_side: float = 2.0,
        entry_delay_bars: int = 0,
    ) -> ExitExecutionConfig:
        """Live v55/v56 1.8x cash + 150% short collateral envelope."""
        return cls(
            starting_equity_usd=starting_equity_usd,
            execution_mode=execution_mode,
            slippage_bps_per_side=slippage_bps_per_side,
            entry_delay_bars=entry_delay_bars,
            max_gross_weight=1.80,
            max_net_weight=1.00,
            max_position_weight=1.00,
            max_open_risk_bps=400.0,
            risk_budget_bps=100.0,
            buying_power_multiplier=None,
        )

    @classmethod
    def v7_capped_envelope(
        cls,
        *,
        starting_equity_usd: float = DEFAULT_CURRENT_CAPITAL_USD,
        execution_mode: ExecutionCostMode = "flat_symmetric_bar",
        slippage_bps_per_side: float = 2.0,
        entry_delay_bars: int = 0,
    ) -> ExitExecutionConfig:
        """Certified V7_2.5X_CAPPED Reg-T 4x buying-power envelope (#17494)."""
        return cls(
            starting_equity_usd=starting_equity_usd,
            execution_mode=execution_mode,
            slippage_bps_per_side=slippage_bps_per_side,
            entry_delay_bars=entry_delay_bars,
            max_gross_weight=2.50,
            max_net_weight=1.667,
            max_position_weight=1.50,
            max_open_risk_bps=375.0,
            risk_budget_bps=166.67,
            buying_power_multiplier=4.0,
        )


@dataclass(frozen=True)
class ExitChallengerPolicy:
    """Immutable, hash-bound exit decision specification."""

    policy_id: str
    family: ExitFamily
    use_stop: bool = True
    stop_width_multiplier: float = 1.0
    target_multiplier: float | None = 1.5
    max_holding_minutes: int = 385
    flatten_minute: int = 385
    be_fixed_trigger_bps: float | None = None
    be_fixed_buffer_bps: float = 5.0
    r_ratchet_tiers: tuple[tuple[float, float], ...] = ()
    r_trail_trigger: float | None = None
    r_trail_distance: float | None = None
    partial_target_multiplier: float | None = None
    partial_fraction: float = 0.5
    partial_move_to_be: bool = False
    stall_exit_minutes: int | None = None
    stall_min_r: float = 0.0
    stall_tighten_minutes: int | None = None
    stall_tighten_remaining_risk_r: float = 0.5
    breadth_flip_exit_bps: int | None = 2_500
    vwap_exit_min_age_minutes: int | None = None
    benchmark_adverse_exit_bps: float | None = None
    opposite_proposal_exit: bool = False
    schema_version: str = SCHEMA_VERSION

    def __post_init__(self) -> None:
        if self.schema_version != SCHEMA_VERSION:
            raise ValueError(f"Unsupported schema_version: {self.schema_version!r}")
        if not self.policy_id or not self.policy_id.strip():
            raise ValueError("policy_id must be non-empty")
        if self.family not in VALID_EXIT_FAMILIES:
            raise ValueError(f"Unsupported exit family: {self.family!r}")
        if not math.isfinite(self.stop_width_multiplier) or self.stop_width_multiplier <= 0.0:
            raise ValueError("stop_width_multiplier must be finite and positive")
        if self.target_multiplier is not None and (
            not math.isfinite(self.target_multiplier) or self.target_multiplier <= 0.0
        ):
            raise ValueError("target_multiplier must be positive when set")
        if self.max_holding_minutes < 1 or self.max_holding_minutes > 390:
            raise ValueError("max_holding_minutes must be in [1, 390]")
        if self.flatten_minute < 1 or self.flatten_minute > 390:
            raise ValueError("flatten_minute must be in [1, 390]")
        if self.be_fixed_trigger_bps is not None and (
            not math.isfinite(self.be_fixed_trigger_bps) or self.be_fixed_trigger_bps <= 0.0
        ):
            raise ValueError("be_fixed_trigger_bps must be positive when set")
        if not math.isfinite(self.be_fixed_buffer_bps) or self.be_fixed_buffer_bps < 0.0:
            raise ValueError("be_fixed_buffer_bps must be finite and non-negative")
        prev_trig: float | None = None
        prev_lock: float | None = None
        for trig_r, lock_r in self.r_ratchet_tiers:
            if not (math.isfinite(trig_r) and math.isfinite(lock_r)):
                raise ValueError("r_ratchet_tiers entries must be finite")
            if trig_r <= 0.0 or lock_r >= trig_r:
                raise ValueError("each ratchet tier must have trigger_r > 0 and lock_r < trigger_r")
            if prev_trig is not None and trig_r <= prev_trig:
                raise ValueError("r_ratchet_tiers trigger_r values must be strictly increasing")
            if prev_lock is not None and lock_r <= prev_lock:
                raise ValueError("r_ratchet_tiers lock_r values must be strictly increasing")
            prev_trig = trig_r
            prev_lock = lock_r
        if (self.r_trail_trigger is None) != (self.r_trail_distance is None):
            raise ValueError("r_trail_trigger and r_trail_distance must both be set or both be None")
        if self.r_trail_trigger is not None and self.r_trail_distance is not None:
            if not (math.isfinite(self.r_trail_trigger) and self.r_trail_trigger > 0.0):
                raise ValueError("r_trail_trigger must be positive")
            if not (math.isfinite(self.r_trail_distance) and self.r_trail_distance > 0.0):
                raise ValueError("r_trail_distance must be positive")
            if self.r_trail_distance > self.r_trail_trigger:
                raise ValueError("r_trail_distance must not exceed r_trail_trigger")
        if self.partial_target_multiplier is not None:
            if not (math.isfinite(self.partial_target_multiplier) and self.partial_target_multiplier > 0.0):
                raise ValueError("partial_target_multiplier must be positive")
            if not (0.0 < self.partial_fraction < 1.0):
                raise ValueError("partial_fraction must lie strictly in (0, 1)")
        if self.stall_exit_minutes is not None and self.stall_exit_minutes < 1:
            raise ValueError("stall_exit_minutes must be >= 1")
        if self.stall_tighten_minutes is not None:
            if self.stall_tighten_minutes < 1:
                raise ValueError("stall_tighten_minutes must be >= 1")
            if not (0.0 <= self.stall_tighten_remaining_risk_r < 1.0):
                raise ValueError("stall_tighten_remaining_risk_r must lie in [0, 1)")
        if self.vwap_exit_min_age_minutes is not None and self.vwap_exit_min_age_minutes < 1:
            raise ValueError("vwap_exit_min_age_minutes must be >= 1")
        if self.benchmark_adverse_exit_bps is not None and (
            not math.isfinite(self.benchmark_adverse_exit_bps) or self.benchmark_adverse_exit_bps <= 0.0
        ):
            raise ValueError("benchmark_adverse_exit_bps must be positive when set")

    def canonical_dict(self) -> dict[str, Any]:
        payload = asdict(self)
        payload["r_ratchet_tiers"] = [list(pair) for pair in self.r_ratchet_tiers]
        return payload

    def policy_hash(self) -> str:
        return _canonical_sha256(self.canonical_dict())


def default_challenger_policies() -> tuple[ExitChallengerPolicy, ...]:
    """Curated, minimal-redundancy panel of incumbent, controls, and exit challengers."""
    return (
        ExitChallengerPolicy(
            policy_id="BASE_unchoked_1.5x",
            family="baseline",
            target_multiplier=1.5,
            max_holding_minutes=385,
            breadth_flip_exit_bps=2_500,
        ),
        ExitChallengerPolicy(
            policy_id="BASE_noflip_1.5x",
            family="baseline",
            target_multiplier=1.5,
            max_holding_minutes=385,
            breadth_flip_exit_bps=None,
        ),
        ExitChallengerPolicy(
            policy_id="LEGACY_v54_BE20_45m",
            family="baseline",
            target_multiplier=1.5,
            max_holding_minutes=45,
            be_fixed_trigger_bps=20.0,
            be_fixed_buffer_bps=5.0,
            breadth_flip_exit_bps=2_500,
        ),
        ExitChallengerPolicy(
            policy_id="CTRL_time_only_30m",
            family="time_control",
            use_stop=False,
            target_multiplier=None,
            max_holding_minutes=30,
            breadth_flip_exit_bps=None,
        ),
        ExitChallengerPolicy(
            policy_id="CTRL_time_only_60m",
            family="time_control",
            use_stop=False,
            target_multiplier=None,
            max_holding_minutes=60,
            breadth_flip_exit_bps=None,
        ),
        ExitChallengerPolicy(
            policy_id="CTRL_time_only_eod",
            family="time_control",
            use_stop=False,
            target_multiplier=None,
            max_holding_minutes=385,
            breadth_flip_exit_bps=None,
        ),
        ExitChallengerPolicy(
            policy_id="CTRL_stop_time_60m",
            family="time_control",
            use_stop=True,
            target_multiplier=None,
            max_holding_minutes=60,
            breadth_flip_exit_bps=2_500,
        ),
        ExitChallengerPolicy(
            policy_id="CTRL_stop_time_eod",
            family="time_control",
            use_stop=True,
            target_multiplier=None,
            max_holding_minutes=385,
            breadth_flip_exit_bps=2_500,
        ),
        ExitChallengerPolicy(
            policy_id="TGT_1.0x",
            family="target_scale",
            target_multiplier=1.0,
        ),
        ExitChallengerPolicy(
            policy_id="TGT_1.75x",
            family="target_scale",
            target_multiplier=1.75,
        ),
        ExitChallengerPolicy(
            policy_id="TGT_2.0x",
            family="target_scale",
            target_multiplier=2.0,
        ),
        ExitChallengerPolicy(
            policy_id="HOLD_45m_1.5x",
            family="time_control",
            target_multiplier=1.5,
            max_holding_minutes=45,
        ),
        ExitChallengerPolicy(
            policy_id="RBE_0.75R_0R_1.5x",
            family="r_ratchet",
            target_multiplier=1.5,
            r_ratchet_tiers=((0.75, 0.0),),
        ),
        ExitChallengerPolicy(
            policy_id="RBE_1.0R_0R_1.5x",
            family="r_ratchet",
            target_multiplier=1.5,
            r_ratchet_tiers=((1.0, 0.0),),
        ),
        ExitChallengerPolicy(
            policy_id="RBE_1.0R_0R_1.75x",
            family="r_ratchet",
            target_multiplier=1.75,
            r_ratchet_tiers=((1.0, 0.0),),
        ),
        ExitChallengerPolicy(
            policy_id="RBE_1.0R_0.25R_2.0x",
            family="r_ratchet",
            target_multiplier=2.0,
            r_ratchet_tiers=((1.0, 0.25),),
        ),
        ExitChallengerPolicy(
            policy_id="RTRAIL_1.0R_0.75R_uncapped",
            family="r_trail",
            target_multiplier=None,
            r_trail_trigger=1.0,
            r_trail_distance=0.75,
        ),
        ExitChallengerPolicy(
            policy_id="PART_50_1.0x_BE_2.0x",
            family="partial_runner",
            target_multiplier=2.0,
            partial_target_multiplier=1.0,
            partial_fraction=0.5,
            partial_move_to_be=True,
        ),
        ExitChallengerPolicy(
            policy_id="STALL_30m_0R_exit",
            family="stall_decay",
            target_multiplier=1.5,
            stall_exit_minutes=30,
            stall_min_r=0.0,
        ),
        ExitChallengerPolicy(
            policy_id="STALL_30m_tighten_0.5R",
            family="stall_decay",
            target_multiplier=1.5,
            stall_tighten_minutes=30,
            stall_min_r=0.0,
            stall_tighten_remaining_risk_r=0.5,
        ),
        ExitChallengerPolicy(
            policy_id="VWAP_exit_10m",
            family="signal_exit",
            target_multiplier=1.5,
            vwap_exit_min_age_minutes=10,
        ),
        ExitChallengerPolicy(
            policy_id="QQQ_adv_25bp",
            family="signal_exit",
            target_multiplier=1.5,
            benchmark_adverse_exit_bps=25.0,
        ),
        ExitChallengerPolicy(
            policy_id="STOP_1.25x_matched_risk",
            family="matched_risk_stop",
            stop_width_multiplier=1.25,
            target_multiplier=1.5,
        ),
        ExitChallengerPolicy(
            policy_id="REV_same_sym_exit",
            family="reversal_recycle",
            target_multiplier=1.5,
            opposite_proposal_exit=True,
        ),
    )


def load_minute_entry_exit_quotes(
    hft_dir: Path,
    symbols: frozenset[str] | set[str],
    dates: frozenset[str] | set[str],
) -> tuple[dict[tuple[str, str, int], MinuteQuoteSnapshot], set[str]]:
    """Stream 5s quote archive and retain the earliest causal snapshot per ``(symbol, date, minute)``."""
    quotes: dict[tuple[str, str, int], MinuteQuoteSnapshot] = {}
    quote_dates: set[str] = set()
    open_ms_cache: dict[str, int] = {}

    q_path = hft_dir / "hft_5s_quotes_ofi_20261111_20261218.tsv.gz"
    with gzip.open(q_path, "rt", encoding="utf-8") as fh:
        header = fh.readline().rstrip("\n").split("\t")
        idx = {col: pos for pos, col in enumerate(header)}
        i_sym = idx["symbol"]
        i_ts = idx["bucket_5s_utc"]
        i_sp = idx["med_spread_bps"]
        i_bsz = idx["last_bid_sz"]
        i_asz = idx["last_ask_sz"]
        i_fb = idx["first_bid"]
        i_fa = idx["first_ask"]

        for line in fh:
            cols = line.rstrip("\n").split("\t")
            ts = cols[i_ts]
            session_date = ts[:10]
            quote_dates.add(session_date)
            if session_date not in dates:
                continue
            sym = cols[i_sym]
            if sym not in symbols:
                continue
            open_ms = open_ms_cache.get(session_date)
            if open_ms is None:
                open_ms = _session_open_utc_ms(session_date)
                open_ms_cache[session_date] = open_ms
            bucket_ms = _parse_utc_ms(ts)
            minute = (bucket_ms - open_ms) // 60_000
            if not (0 <= minute < 390):
                continue
            key = (sym, session_date, minute)
            prev = quotes.get(key)
            if prev is None or bucket_ms < prev.bucket_start_ms:
                quotes[key] = MinuteQuoteSnapshot(
                    spread_bps=max(0.0, float(cols[i_sp])),
                    bid_size=max(0, int(cols[i_bsz])),
                    ask_size=max(0, int(cols[i_asz])),
                    bucket_start_ms=bucket_ms,
                    first_bid=float(cols[i_fb]),
                    first_ask=float(cols[i_fa]),
                )
    return quotes, quote_dates


def precompute_symbol_cum_vwap(
    rth_bars: Mapping[tuple[str, str], Mapping[int, MinuteBar]],
    dates: frozenset[str] | set[str],
) -> dict[tuple[str, str, int], tuple[float, float]]:
    """Compute strictly causal cumulative regular-session ``(close, vwap)`` per completed bar."""
    out: dict[tuple[str, str, int], tuple[float, float]] = {}
    for (symbol, session_date), bars in rth_bars.items():
        if session_date not in dates:
            continue
        pv = 0.0
        vv = 0.0
        for m in range(390):
            bar = bars.get(m)
            if bar is None:
                continue
            if bar.volume > 0.0:
                pv += bar.vwap * bar.volume
                vv += bar.volume
            out[(symbol, session_date, m)] = (bar.close, pv / vv if vv > 0.0 else bar.close)
    return out


def build_opposite_proposal_minutes(
    proposals_by_date: Mapping[str, Sequence[JevProposalRecord]],
    dates: Sequence[str],
) -> dict[tuple[str, str, int], tuple[float, ...]]:
    """Index sorted ``decision_minute`` timestamps per ``(symbol, session_date, direction)``."""
    raw: dict[tuple[str, str, int], list[float]] = defaultdict(list)
    for d in dates:
        for p in proposals_by_date.get(d, ()):
            raw[(p.symbol, d, p.direction)].append(p.decision_minute)
    return {key: tuple(sorted(vals)) for key, vals in raw.items()}


@dataclass(frozen=True)
class ExitLeg:
    """Single realized exit slice inside a simulated trade."""

    fraction: float
    exit_minute: int
    exit_price_usd: float
    reason: str
    is_stop: bool
    cost_bps: float
    quote_covered: bool


@dataclass(frozen=True)
class ExitTradeResult:
    """Complete execution-aware trade record for an exit challenger simulation."""

    session_date: str
    decision_minute: float
    entry_minute: int
    exit_minute: int
    symbol: str
    direction: int
    cluster: str
    setup: str
    shares: int
    requested_shares: int
    displayed_liq_capped: bool
    fill_price_usd: float
    vwap_exit_price_usd: float
    notional_usd: float
    risk_usd: float
    gross_pnl_usd: float
    fees_usd: float
    net_pnl_usd: float
    multiplier: float
    entry_cost_bps: float
    exit_cost_bps: float
    entry_quote_covered: bool
    exit_quote_covered: bool
    mfe_r: float
    mae_r: float
    exit_reason: str
    is_stop: bool
    legs: tuple[ExitLeg, ...]
    interior_missing_bars: int = 0


def _resolve_marketable_cost_bps(
    symbol: str,
    session_date: str,
    minute: int,
    cfg: ExitExecutionConfig,
    minute_quotes: Mapping[tuple[str, str, int], MinuteQuoteSnapshot] | None,
) -> tuple[float, bool]:
    if cfg.execution_mode == "flat_symmetric_bar" or minute_quotes is None:
        return cfg.slippage_bps_per_side, False
    snap = minute_quotes.get((symbol, session_date, minute))
    if snap is None:
        return cfg.slippage_bps_per_side, False
    spread_charge = min(cfg.max_spread_bps_cap, max(0.0, snap.spread_bps)) * 0.5
    return spread_charge + cfg.slippage_bps_per_side, True


def _compute_target_price(
    entry_proxy: float,
    original_target: float,
    direction: int,
    multiplier: float,
    tick_usd: float,
) -> float:
    tgt_dist = abs(original_target - entry_proxy) * multiplier
    raw_ext = entry_proxy + direction * tgt_dist
    quant_ext = _quantize_penny(raw_ext, "DOWN" if direction == 1 else "UP", tick_usd)
    if multiplier < 1.0:
        return quant_ext
    if direction == 1:
        return quant_ext if quant_ext > original_target else original_target
    return quant_ext if (0.0 < quant_ext < original_target) else original_target


def simulate_exit_challenger_trade(
    proposal: JevProposalRecord,
    bars: Mapping[int, MinuteBar] | None,
    policy: ExitChallengerPolicy,
    cfg: ExitExecutionConfig,
    *,
    requested_shares: int = 1,
    multiplier: float = 1.0,
    breadth_by_date_minute: Mapping[tuple[str, int], Any] | None = None,
    symbol_cum_vwap: Mapping[tuple[str, str, int], tuple[float, float]] | None = None,
    rth_bars: Mapping[tuple[str, str], Mapping[int, MinuteBar]] | None = None,
    minute_quotes: Mapping[tuple[str, str, int], MinuteQuoteSnapshot] | None = None,
    quote_covered_dates: frozenset[str] | set[str] | None = None,
    opposite_signal_minutes: Sequence[float] = (),
    session_close_minute: int = 390,
) -> tuple[ExitTradeResult | None, str | None]:
    """Simulate a single proposal causally under ``policy`` and ``cfg``.

    Returns ``(trade, None)`` on clean completion, ``(None, skip_reason)`` when entry cannot
    execute, or ``(incomplete_sentinel, "INCOMPLETE_EXIT")`` when an entered trade fails to
    resolve before session close.
    """
    if bars is None:
        return None, "MISSING_ENTRY_BAR"
    m_ent = proposal.entry_minute
    entry_bar = bars.get(m_ent)
    if entry_bar is None:
        return None, "MISSING_ENTRY_BAR"
    if entry_bar.volume <= 0.0:
        return None, "ZERO_VOLUME_ENTRY_BAR"

    d_sign = proposal.direction
    if d_sign not in (-1, 1):
        return None, "INVALID_DIRECTION"

    is_q_covered_date = quote_covered_dates is not None and proposal.session_date in quote_covered_dates
    entry_quote = (
        minute_quotes.get((proposal.symbol, proposal.session_date, m_ent))
        if (minute_quotes is not None and cfg.execution_mode != "flat_symmetric_bar")
        else None
    )
    if cfg.execution_mode == "displayed_liquidity_quote" and is_q_covered_date and entry_quote is None:
        return None, "MISSING_ENTRY_QUOTE"

    entry_cost_bps, entry_q_cov = _resolve_marketable_cost_bps(
        proposal.symbol, proposal.session_date, m_ent, cfg, minute_quotes
    )
    fill_in = entry_bar.open * (1.0 + d_sign * entry_cost_bps / BPS_SCALE)
    if fill_in <= 0.0:
        return None, "INVALID_ENTRY_PRICE"

    plan_stop_dec = abs(_dec(proposal.entry_proxy_usd) - _dec(proposal.stop_price_usd)) * _dec(
        policy.stop_width_multiplier
    )
    init_stop_dec = _dec(proposal.entry_proxy_usd) - d_sign * plan_stop_dec
    init_stop = float(init_stop_dec)
    eff_stop_dec = (_dec(fill_in) - init_stop_dec) if d_sign == 1 else (init_stop_dec - _dec(fill_in))
    eff_stop_bps = float(eff_stop_dec * Decimal(10_000) / _dec(fill_in))
    if eff_stop_dec <= 0 or eff_stop_bps < cfg.min_effective_stop_bps:
        return None, "EFFECTIVE_STOP_FLOOR"

    sizing_stop_dec = max(plan_stop_dec, eff_stop_dec)
    r_unit = float(sizing_stop_dec)

    ext_tgt: float | None = None
    if policy.target_multiplier is not None:
        ext_tgt = _compute_target_price(
            proposal.entry_proxy_usd,
            proposal.target_price_usd,
            d_sign,
            policy.target_multiplier,
            cfg.tick_usd,
        )
        if (d_sign == 1 and fill_in >= ext_tgt) or (d_sign == -1 and fill_in <= ext_tgt):
            return None, "ALREADY_PAST_TARGET"

    part_tgt: float | None = None
    if policy.partial_target_multiplier is not None:
        cand_part = _compute_target_price(
            proposal.entry_proxy_usd,
            proposal.target_price_usd,
            d_sign,
            policy.partial_target_multiplier,
            cfg.tick_usd,
        )
        if d_sign * (cand_part - fill_in) > 0.0 and (ext_tgt is None or d_sign * (ext_tgt - cand_part) > 0.0):
            part_tgt = cand_part

    shares = requested_shares
    displayed_liq_capped = False
    if cfg.execution_mode == "displayed_liquidity_quote" and entry_quote is not None:
        disp_avail = entry_quote.ask_size if d_sign == 1 else entry_quote.bid_size
        if disp_avail < shares:
            shares = disp_avail
            displayed_liq_capped = True
        if shares < 1:
            return None, "DISPLAYED_LIQUIDITY_ZERO"

    effective_flatten_min = min(policy.flatten_minute, session_close_minute - 5)
    effective_max_session_min = max(effective_flatten_min, session_close_minute - 1)
    max_hold = min(policy.max_holding_minutes, effective_flatten_min)
    end_min = min(m_ent + max_hold, effective_flatten_min)

    cur_stop = init_stop if policy.use_stop else (0.0 if d_sign == 1 else 1e18)
    ratcheted = False
    ratcheted_reason = "TRAIL_STOP" if policy.r_trail_trigger is not None else "BE_STOP"
    ratcheted_gap_reason = "TRAIL_STOP_GAP" if policy.r_trail_trigger is not None else "BE_STOP_GAP"
    peak_fav = fill_in
    peak_close = fill_in
    mfe_r = 0.0
    mae_r = 0.0

    signal_exit_due = False
    signal_exit_reason = "TIME"
    rem_frac = 1.0
    legs: list[ExitLeg] = []
    interior_missing = 0

    quote_aware = cfg.execution_mode != "flat_symmetric_bar"
    strict_touch = quote_aware and cfg.strict_target_trade_through
    resting_slip_bps = 0.0 if quote_aware else cfg.slippage_bps_per_side

    qqq_entry_close: float | None = None
    if policy.benchmark_adverse_exit_bps is not None and rth_bars is not None:
        qbars = rth_bars.get(("QQQ", proposal.session_date))
        if qbars is not None:
            for lm in range(m_ent - 1, -1, -1):
                qb = qbars.get(lm)
                if qb is not None and qb.volume > 0.0 and qb.close > 0.0:
                    qqq_entry_close = qb.close
                    break

    def _add_marketable_leg(frac: float, exit_m: int, raw_px: float, reason: str, is_stop: bool) -> None:
        cost_bps, q_cov = _resolve_marketable_cost_bps(
            proposal.symbol, proposal.session_date, exit_m, cfg, minute_quotes
        )
        px = raw_px * (1.0 - d_sign * cost_bps / BPS_SCALE)
        legs.append(ExitLeg(frac, exit_m, px, reason, is_stop, cost_bps, q_cov))

    def _add_passive_target_leg(frac: float, exit_m: int, target_px: float, reason: str) -> None:
        px = target_px * (1.0 - d_sign * resting_slip_bps / BPS_SCALE)
        legs.append(ExitLeg(frac, exit_m, px, reason, False, resting_slip_bps, quote_aware))

    for m in range(m_ent, end_min + 1):
        bar = bars.get(m)
        if bar is None or bar.volume <= 0.0:
            if m < end_min:
                interior_missing += 1
            continue

        # 1) Stop-gap at post-entry bar open takes precedence over timed/signal exits.
        if (
            m > m_ent
            and policy.use_stop
            and ((d_sign == 1 and bar.open <= cur_stop) or (d_sign == -1 and bar.open >= cur_stop))
        ):
            _add_marketable_leg(rem_frac, m, bar.open, ratcheted_gap_reason if ratcheted else "STOP_GAP", True)
            rem_frac = 0.0
            break

        # 2) Scheduled holding/flatten exit or causal signal exit at bar open.
        if m > m_ent and (m == end_min or signal_exit_due):
            reason = signal_exit_reason if (signal_exit_due and m < end_min) else "TIME"
            _add_marketable_leg(rem_frac, m, bar.open, reason, False)
            rem_frac = 0.0
            break

        # 3) Post-entry open gap-through target.
        if (
            m > m_ent
            and ext_tgt is not None
            and ((d_sign == 1 and bar.open >= ext_tgt) or (d_sign == -1 and bar.open <= ext_tgt))
        ):
            _add_passive_target_leg(rem_frac, m, ext_tgt, "TARGET_GAP")
            rem_frac = 0.0
            break

        # 4) Intrabar stop strictly before target on ambiguous bars.
        if policy.use_stop and ((d_sign == 1 and bar.low <= cur_stop) or (d_sign == -1 and bar.high >= cur_stop)):
            raw_px = (
                bar.open
                if ((d_sign == 1 and bar.open <= cur_stop) or (d_sign == -1 and bar.open >= cur_stop))
                else cur_stop
            )
            _add_marketable_leg(rem_frac, m, raw_px, ratcheted_reason if ratcheted else "STOP", True)
            rem_frac = 0.0
            break

        # Track completed-bar MFE/MAE before exit checks on target or time.
        fav_px = bar.high if d_sign == 1 else bar.low
        adv_px = bar.low if d_sign == 1 else bar.high
        bar_mfe_r = d_sign * (fav_px - fill_in) / r_unit
        bar_mae_r = d_sign * (fill_in - adv_px) / r_unit
        if bar_mfe_r > mfe_r:
            mfe_r = bar_mfe_r
        if bar_mae_r > mae_r:
            mae_r = bar_mae_r

        # 4b) Partial scale-out target (strict trade-through in quote-aware modes).
        if part_tgt is not None and rem_frac > (1.0 - policy.partial_fraction) + 1e-9:
            hit_part = (
                (bar.high >= part_tgt + cfg.tick_usd - 1e-12)
                if (d_sign == 1 and strict_touch)
                else (bar.low <= part_tgt - cfg.tick_usd + 1e-12)
                if (d_sign == -1 and strict_touch)
                else (bar.high >= part_tgt)
                if d_sign == 1
                else (bar.low <= part_tgt)
            )
            if hit_part:
                take = min(rem_frac, policy.partial_fraction)
                _add_passive_target_leg(take, m, part_tgt, "PARTIAL_TGT")
                rem_frac -= take
                if rem_frac <= 1e-9:
                    rem_frac = 0.0
                    break

        # 5) Full resting target (strict trade-through in quote-aware modes).
        if ext_tgt is not None:
            hit_full = (
                (bar.high >= ext_tgt + cfg.tick_usd - 1e-12)
                if (d_sign == 1 and strict_touch)
                else (bar.low <= ext_tgt - cfg.tick_usd + 1e-12)
                if (d_sign == -1 and strict_touch)
                else (bar.high >= ext_tgt)
                if d_sign == 1
                else (bar.low <= ext_tgt)
            )
            if hit_full:
                _add_passive_target_leg(rem_frac, m, ext_tgt, "TARGET")
                rem_frac = 0.0
                break

        # 5b) Completed-bar holding deadline (matches exit-economics.ts).
        if m + 1 >= end_min:
            _add_marketable_leg(rem_frac, m, bar.close, "TIME", False)
            rem_frac = 0.0
            break

        # 6) Causal end-of-bar updates (apply strictly from bar m + 1 onward).
        if (d_sign == 1 and fav_px > peak_fav) or (d_sign == -1 and fav_px < peak_fav):
            peak_fav = fav_px
        if (d_sign == 1 and bar.close > peak_close) or (d_sign == -1 and bar.close < peak_close):
            peak_close = bar.close

        if policy.use_stop:
            if policy.partial_move_to_be and rem_frac < 1.0 - 1e-9:
                be_px = _quantize_penny(fill_in, "UP" if d_sign == 1 else "DOWN", cfg.tick_usd)
                if d_sign * (be_px - cur_stop) > 0.0 and d_sign * (bar.close - be_px) > 0.0:
                    cur_stop = be_px
                    ratcheted = True

            if policy.be_fixed_trigger_bps is not None and not ratcheted:
                fav_bps = d_sign * (peak_fav - fill_in) / fill_in * BPS_SCALE
                if fav_bps >= policy.be_fixed_trigger_bps:
                    raw_be = fill_in * (1.0 + d_sign * policy.be_fixed_buffer_bps / BPS_SCALE)
                    cand = _quantize_penny(raw_be, "UP" if d_sign == 1 else "DOWN", cfg.tick_usd)
                    if d_sign * (cand - cur_stop) > 0.0 and d_sign * (bar.close - cand) > 0.0:
                        cur_stop = cand
                        ratcheted = True

            if policy.r_ratchet_tiers:
                mfe_close_r = d_sign * (peak_close - fill_in) / r_unit
                for trig_r, lock_r in policy.r_ratchet_tiers:
                    if mfe_close_r >= trig_r:
                        raw_cand = fill_in + d_sign * lock_r * r_unit
                        cand = _quantize_penny(raw_cand, "UP" if d_sign == 1 else "DOWN", cfg.tick_usd)
                        if d_sign * (cand - cur_stop) > 0.0 and d_sign * (bar.close - cand) > 0.0:
                            cur_stop = cand
                            ratcheted = True

            if policy.r_trail_trigger is not None and policy.r_trail_distance is not None:
                mfe_close_r = d_sign * (peak_close - fill_in) / r_unit
                if mfe_close_r >= policy.r_trail_trigger:
                    raw_cand = peak_close - d_sign * policy.r_trail_distance * r_unit
                    if raw_cand > 0.0:
                        cand = _quantize_penny(raw_cand, "DOWN" if d_sign == 1 else "UP", cfg.tick_usd)
                        if cand > 0.0 and d_sign * (cand - cur_stop) > 0.0 and d_sign * (bar.close - cand) > 0.0:
                            cur_stop = cand
                            ratcheted = True

        age = m - m_ent + 1
        cur_close_r = d_sign * (bar.close - fill_in) / r_unit

        if (
            policy.use_stop
            and policy.stall_tighten_minutes is not None
            and age >= policy.stall_tighten_minutes
            and cur_close_r < policy.stall_min_r
        ):
            raw_cand = fill_in - d_sign * policy.stall_tighten_remaining_risk_r * r_unit
            cand = _quantize_penny(raw_cand, "UP" if d_sign == 1 else "DOWN", cfg.tick_usd)
            if d_sign * (cand - cur_stop) > 0.0 and d_sign * (bar.close - cand) > 0.0:
                cur_stop = cand
                ratcheted = True

        if (
            not signal_exit_due
            and policy.stall_exit_minutes is not None
            and age >= policy.stall_exit_minutes
            and cur_close_r < policy.stall_min_r
        ):
            signal_exit_due = True
            signal_exit_reason = "STALL_EXIT"

        if not signal_exit_due and policy.breadth_flip_exit_bps is not None and breadth_by_date_minute is not None:
            snap = breadth_by_date_minute.get((proposal.session_date, m))
            if snap is not None and snap.sufficient:
                aligned = snap.aligned_bps(d_sign)
                if aligned is not None and aligned < policy.breadth_flip_exit_bps:
                    signal_exit_due = True
                    signal_exit_reason = "REGIME_FLIP"

        if (
            not signal_exit_due
            and policy.vwap_exit_min_age_minutes is not None
            and symbol_cum_vwap is not None
            and age >= policy.vwap_exit_min_age_minutes
        ):
            cv = symbol_cum_vwap.get((proposal.symbol, proposal.session_date, m))
            if cv is not None and d_sign * (cv[0] - cv[1]) < 0.0:
                signal_exit_due = True
                signal_exit_reason = "VWAP_EXIT"

        if (
            not signal_exit_due
            and policy.benchmark_adverse_exit_bps is not None
            and qqq_entry_close is not None
            and rth_bars is not None
        ):
            qb = rth_bars.get(("QQQ", proposal.session_date), {}).get(m)
            if qb is not None and qb.volume > 0.0:
                q_ret_bps = d_sign * (qb.close - qqq_entry_close) / qqq_entry_close * BPS_SCALE
                if q_ret_bps < -policy.benchmark_adverse_exit_bps:
                    signal_exit_due = True
                    signal_exit_reason = "QQQ_ADVERSE"

        if not signal_exit_due and policy.opposite_proposal_exit and opposite_signal_minutes:
            bar_end_t = float(m + 1)
            for dec_t in opposite_signal_minutes:
                if proposal.decision_minute < dec_t <= bar_end_t:
                    signal_exit_due = True
                    signal_exit_reason = "OPP_PROPOSAL_EXIT"
                    break
                if dec_t > bar_end_t:
                    break

    if rem_frac > 1e-9:
        for fm in range(end_min + 1, effective_max_session_min + 1):
            bar = bars.get(fm)
            if bar is None or bar.volume <= 0.0:
                continue
            if policy.use_stop and ((d_sign == 1 and bar.open <= cur_stop) or (d_sign == -1 and bar.open >= cur_stop)):
                _add_marketable_leg(rem_frac, fm, bar.open, ratcheted_gap_reason if ratcheted else "STOP_GAP", True)
            else:
                _add_marketable_leg(rem_frac, fm, bar.open, "TIME_DELAYED", False)
            rem_frac = 0.0
            break

    if rem_frac > 1e-9 or not legs:
        return (
            ExitTradeResult(
                session_date=proposal.session_date,
                decision_minute=proposal.decision_minute,
                entry_minute=m_ent,
                exit_minute=m_ent,
                symbol=proposal.symbol,
                direction=d_sign,
                cluster=proposal.cluster,
                setup=proposal.setup,
                shares=shares,
                requested_shares=requested_shares,
                displayed_liq_capped=displayed_liq_capped,
                fill_price_usd=fill_in,
                vwap_exit_price_usd=fill_in,
                notional_usd=shares * fill_in,
                risk_usd=shares * r_unit,
                gross_pnl_usd=0.0,
                fees_usd=0.0,
                net_pnl_usd=0.0,
                multiplier=multiplier,
                entry_cost_bps=entry_cost_bps,
                exit_cost_bps=0.0,
                entry_quote_covered=entry_q_cov,
                exit_quote_covered=False,
                mfe_r=mfe_r,
                mae_r=mae_r,
                exit_reason="INCOMPLETE_EXIT",
                is_stop=False,
                legs=tuple(legs),
                interior_missing_bars=interior_missing,
            ),
            "INCOMPLETE_EXIT",
        )

    total_frac = sum(lg.fraction for lg in legs)
    vwap_exit_px = sum(lg.fraction * lg.exit_price_usd for lg in legs) / total_frac
    weighted_exit_cost_bps = sum(lg.fraction * lg.cost_bps for lg in legs) / total_frac
    final_leg = legs[-1]
    exit_m = max(lg.exit_minute for lg in legs)
    notional_in = shares * fill_in
    notional_out = shares * vwap_exit_px
    gross_pnl = d_sign * (vwap_exit_px - fill_in) * shares
    fees = calculate_effective_regulatory_fees(shares, notional_in, notional_out, d_sign, proposal.session_date)
    net_pnl = gross_pnl - fees

    return (
        ExitTradeResult(
            session_date=proposal.session_date,
            decision_minute=proposal.decision_minute,
            entry_minute=m_ent,
            exit_minute=exit_m,
            symbol=proposal.symbol,
            direction=d_sign,
            cluster=proposal.cluster,
            setup=proposal.setup,
            shares=shares,
            requested_shares=requested_shares,
            displayed_liq_capped=displayed_liq_capped,
            fill_price_usd=fill_in,
            vwap_exit_price_usd=vwap_exit_px,
            notional_usd=notional_in,
            risk_usd=shares * r_unit,
            gross_pnl_usd=gross_pnl,
            fees_usd=fees,
            net_pnl_usd=net_pnl,
            multiplier=multiplier,
            entry_cost_bps=entry_cost_bps,
            exit_cost_bps=weighted_exit_cost_bps,
            entry_quote_covered=entry_q_cov,
            exit_quote_covered=all(lg.quote_covered for lg in legs),
            mfe_r=mfe_r,
            mae_r=mae_r,
            exit_reason=final_leg.reason,
            is_stop=final_leg.is_stop,
            legs=tuple(legs),
            interior_missing_bars=interior_missing,
        ),
        None,
    )


@dataclass(frozen=True)
class ExitPortfolioReplayResult:
    """Aggregated portfolio replay metrics for one ``(policy, execution_config)`` pair."""

    policy_id: str
    policy_hash: str
    execution_mode: ExecutionCostMode
    complete: bool
    total_pnl_usd: float
    mean_daily_pnl_usd: float
    sharpe: float
    sortino: float
    max_drawdown_usd: float
    trade_count: int
    win_rate: float
    positive_days: int
    negative_days: int
    idle_days: int
    best_day_pnl_usd: float
    worst_day_pnl_usd: float
    ex_best_day_mean_usd: float
    peak_gross_usd: float
    peak_bp_utilization_pct: float
    displayed_liq_capped_trades: int
    entry_quote_covered_trades: int
    exit_quote_covered_trades: int
    mean_entry_cost_bps: float
    mean_exit_cost_bps: float
    median_hold_minutes: float
    exit_reason_counts: dict[str, int]
    symbol_pnl_usd: dict[str, float]
    daily_pnl: dict[str, float]
    trades: tuple[ExitTradeResult, ...]
    incomplete_exits: tuple[IncompleteExit, ...]
    skip_counts: dict[str, int]


@dataclass(frozen=True)
class _OpenPos:
    symbol: str
    direction: int
    cluster: str
    notional_usd: float
    risk_usd: float
    release_minute: float
    trade: ExitTradeResult | None


@dataclass(frozen=True)
class _PendingEnt:
    proposal: JevProposalRecord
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
    prior_bar_volume: float
    multiplier: float


def _compute_headroom(
    direction: int,
    open_positions: Sequence[_OpenPos],
    pending_entries: Sequence[_PendingEnt],
    eq: float,
    cash: float,
    day_peak: float,
    cfg: ExitExecutionConfig,
    risk_multiplier: float,
) -> tuple[float, float, float]:
    held_gross = sum(p.notional_usd for p in open_positions) + sum(pe.notional_usd for pe in pending_entries)
    open_net = sum(p.direction * p.notional_usd for p in open_positions)
    same_dir_pending = sum(pe.notional_usd for pe in pending_entries if pe.direction == direction)
    held_risk = sum(p.risk_usd for p in open_positions) + sum(pe.risk_usd for pe in pending_entries)

    short_collat = sum(cfg.short_collateral_ratio * p.notional_usd for p in open_positions if p.direction == -1) + sum(
        cfg.short_collateral_ratio * pe.notional_usd for pe in pending_entries if pe.direction == -1
    )

    if cfg.buying_power_multiplier is not None:
        long_not = sum(p.notional_usd for p in open_positions if p.direction == 1) + sum(
            pe.notional_usd for pe in pending_entries if pe.direction == 1
        )
        bp_used = long_not + short_collat
        avail_bp = max(0.0, eq * cfg.buying_power_multiplier - bp_used)
        funding_notional = avail_bp if direction == 1 else (avail_bp / cfg.short_collateral_ratio)
    else:
        pending_funding_used = sum(
            pe.notional_usd if pe.direction == 1 else (cfg.short_collateral_ratio - 1.0) * pe.notional_usd
            for pe in pending_entries
        )
        open_short_collat = sum(
            cfg.short_collateral_ratio * p.notional_usd for p in open_positions if p.direction == -1
        )
        available_cash = cash - open_short_collat - pending_funding_used
        bp_used = held_gross - sum(p.notional_usd for p in open_positions if p.direction == -1) + short_collat
        funding_notional = (
            0.0
            if available_cash <= 0.0
            else (available_cash / (cfg.short_collateral_ratio - 1.0) if direction == -1 else available_cash)
        )

    rem_gross = max(0.0, eq * cfg.max_gross_weight - held_gross)
    rem_net = (
        max(0.0, eq * cfg.max_net_weight - open_net - same_dir_pending)
        if direction == 1
        else max(0.0, eq * cfg.max_net_weight + open_net - same_dir_pending)
    )
    rem_risk = max(0.0, eq * (cfg.max_open_risk_bps / BPS_SCALE) - held_risk)
    dd_bps = (day_peak - eq) / day_peak * BPS_SCALE if day_peak > 0.0 else 0.0
    throttle = max(0.0, 1.0 - dd_bps / cfg.hard_halt_drawdown_bps)
    trade_risk_budget = min(eq * (cfg.risk_budget_bps / BPS_SCALE) * throttle * risk_multiplier, rem_risk)
    notional_cap = min(eq * cfg.max_position_weight, rem_gross, rem_net, funding_notional)
    return trade_risk_budget, notional_cap, bp_used


def _settle_open(
    cur_t: float,
    open_positions: list[_OpenPos],
    eq: float,
    cash: float,
    day_peak: float,
    halted: bool,
    day_pnl: float,
    last_stop_complete_min: dict[tuple[str, int], float],
    hard_halt_drawdown_bps: float,
) -> tuple[list[_OpenPos], float, float, float, bool, float]:
    closing = [p for p in open_positions if p.release_minute <= cur_t]
    remaining = [p for p in open_positions if p.release_minute > cur_t]
    for pos in sorted(closing, key=lambda x: x.release_minute):
        trade = pos.trade
        if trade is None:
            continue
        cash += (trade.notional_usd if trade.direction == 1 else -trade.notional_usd) + trade.net_pnl_usd
        eq += trade.net_pnl_usd
        day_pnl += trade.net_pnl_usd
        if eq > day_peak:
            day_peak = eq
        if day_peak > 0.0 and (day_peak - eq) / day_peak * BPS_SCALE >= hard_halt_drawdown_bps:
            halted = True
        if trade.is_stop:
            last_stop_complete_min[(trade.symbol, trade.direction)] = pos.release_minute
    return remaining, eq, cash, day_peak, halted, day_pnl


def replay_exit_challenger_portfolio(
    proposals_by_date: Mapping[str, Sequence[JevProposalRecord]],
    eval_dates: Sequence[str],
    rth_bars: Mapping[tuple[str, str], Mapping[int, MinuteBar]],
    multiplier_fn: Callable[[str, JevProposalRecord], float],
    policy: ExitChallengerPolicy,
    cfg: ExitExecutionConfig,
    *,
    flow_exhaustion_admitted: Mapping[tuple[str, str], bool] | None = None,
    enable_flow_exhaustion_gate: bool = False,
    breadth_by_date_minute: Mapping[tuple[str, int], Any] | None = None,
    enable_breadth_gate: bool = False,
    breadth_entry_min_bps: int = 3_000,
    symbol_cum_vwap: Mapping[tuple[str, str, int], tuple[float, float]] | None = None,
    minute_quotes: Mapping[tuple[str, str, int], MinuteQuoteSnapshot] | None = None,
    quote_covered_dates: frozenset[str] | set[str] | None = None,
    opposite_signal_index: Mapping[tuple[str, str, int], tuple[float, ...]] | None = None,
    exclude_symbol: str | None = None,
    only_direction: int | None = None,
    session_close_minutes_by_date: Mapping[str, int] | None = None,
) -> ExitPortfolioReplayResult:
    """Strict two-phase causal portfolio replay for an exit challenger policy."""
    daily_pnl: dict[str, float] = {}
    all_trades: list[ExitTradeResult] = []
    incomplete_exits: list[IncompleteExit] = []
    skip_counts: Counter[str] = Counter()
    reason_counts: Counter[str] = Counter()
    symbol_pnl: dict[str, float] = defaultdict(float)

    peak_gross_usd = 0.0
    peak_bp_used_usd = 0.0

    def _track_util(open_pos: Sequence[_OpenPos]) -> None:
        nonlocal peak_gross_usd, peak_bp_used_usd
        gross = sum(p.notional_usd for p in open_pos)
        long_not = sum(p.notional_usd for p in open_pos if p.direction == 1)
        short_collat = sum(cfg.short_collateral_ratio * p.notional_usd for p in open_pos if p.direction == -1)
        bp_used = long_not + short_collat
        if gross > peak_gross_usd:
            peak_gross_usd = gross
        if bp_used > peak_bp_used_usd:
            peak_bp_used_usd = bp_used

    opp_index = (
        opposite_signal_index
        if opposite_signal_index is not None
        else (build_opposite_proposal_minutes(proposals_by_date, eval_dates) if policy.opposite_proposal_exit else {})
    )

    for session_date in eval_dates:
        eq = cfg.starting_equity_usd
        cash = cfg.starting_equity_usd
        day_peak = cfg.starting_equity_usd
        halted = False
        day_net = 0.0
        open_positions: list[_OpenPos] = []
        pending_entries: list[_PendingEnt] = []
        last_stop_complete_min: dict[tuple[str, int], float] = {}
        sess_close_m = (
            session_close_minutes_by_date.get(session_date, 390) if session_close_minutes_by_date is not None else 390
        )

        by_t: dict[float, list[JevProposalRecord]] = defaultdict(list)
        for p in proposals_by_date.get(session_date, ()):
            if exclude_symbol is not None and p.symbol == exclude_symbol:
                continue
            if only_direction is not None and p.direction != only_direction:
                continue
            by_t[p.decision_minute].append(p)

        def _execute_due_pending(
            up_to_t: float,
            _sd: str = session_date,
            _cmin: int = sess_close_m,
            _last_stop: dict[tuple[str, int], float] = last_stop_complete_min,
        ) -> None:
            nonlocal open_positions, pending_entries, eq, cash, day_peak, halted, day_net
            while True:
                due = [pe for pe in pending_entries if pe.entry_minute <= up_to_t]
                if not due:
                    break
                next_exec_t = min(pe.entry_minute for pe in due)
                open_positions, eq, cash, day_peak, halted, day_net = _settle_open(
                    float(next_exec_t),
                    open_positions,
                    eq,
                    cash,
                    day_peak,
                    halted,
                    day_net,
                    _last_stop,
                    cfg.hard_halt_drawdown_bps,
                )
                batch = [pe for pe in pending_entries if pe.entry_minute == next_exec_t]
                pending_entries = [pe for pe in pending_entries if pe.entry_minute != next_exec_t]
                for pe in batch:
                    if halted:
                        skip_counts["HALTED_BEFORE_EXEC"] += 1
                        continue
                    bars = rth_bars.get((pe.symbol, _sd))
                    entry_bar = bars.get(pe.entry_minute) if bars is not None else None
                    if entry_bar is None:
                        skip_counts["MISSING_ENTRY_BAR"] += 1
                        continue
                    if entry_bar.volume <= 0.0:
                        skip_counts["ZERO_VOLUME_ENTRY_BAR"] += 1
                        continue
                    entry_cost_bps, _ = _resolve_marketable_cost_bps(
                        pe.symbol, _sd, pe.entry_minute, cfg, minute_quotes
                    )
                    est_fill_in = entry_bar.open * (1.0 + pe.direction * entry_cost_bps / BPS_SCALE)
                    plan_stop_dec = abs(_dec(pe.proposal.entry_proxy_usd) - _dec(pe.proposal.stop_price_usd)) * _dec(
                        policy.stop_width_multiplier
                    )
                    init_stop_dec = _dec(pe.proposal.entry_proxy_usd) - pe.direction * plan_stop_dec
                    eff_stop_dec = (
                        (_dec(est_fill_in) - init_stop_dec)
                        if pe.direction == 1
                        else (init_stop_dec - _dec(est_fill_in))
                    )
                    if eff_stop_dec <= 0:
                        skip_counts["EFFECTIVE_STOP_FLOOR"] += 1
                        continue
                    sizing_stop_dec = max(plan_stop_dec, eff_stop_dec)
                    max_part_shares = math.floor(pe.prior_bar_volume * cfg.max_participation_rate)
                    req_shares = min(
                        pe.planned_shares,
                        _floor_div_shares(min(pe.trade_risk_budget, pe.risk_usd), sizing_stop_dec),
                        _floor_div_shares(min(pe.trade_notional_cap, pe.notional_usd), est_fill_in),
                        max_part_shares,
                    )
                    if req_shares < 1:
                        skip_counts["EXEC_NO_CAPACITY"] += 1
                        continue

                    exec_proposal = (
                        pe.proposal
                        if pe.proposal.entry_minute == pe.entry_minute
                        else replace(pe.proposal, entry_minute=pe.entry_minute)
                    )
                    opp_mins = opp_index.get((pe.symbol, _sd, -pe.direction), ())
                    trade, skip_reason = simulate_exit_challenger_trade(
                        exec_proposal,
                        bars,
                        policy,
                        cfg,
                        requested_shares=req_shares,
                        multiplier=pe.multiplier,
                        breadth_by_date_minute=breadth_by_date_minute,
                        symbol_cum_vwap=symbol_cum_vwap,
                        rth_bars=rth_bars,
                        minute_quotes=minute_quotes,
                        quote_covered_dates=quote_covered_dates,
                        opposite_signal_minutes=opp_mins,
                        session_close_minute=_cmin,
                    )
                    if trade is None:
                        skip_counts[skip_reason or "EXEC_SKIPPED"] += 1
                        continue
                    if skip_reason == "INCOMPLETE_EXIT":
                        skip_counts["INCOMPLETE_EXIT"] += 1
                        if cfg.incomplete_exit_policy == "raise":
                            raise ValueError(f"Incomplete exit for {pe.symbol} on {_sd} entry_m={pe.entry_minute}")
                        cash += -trade.notional_usd if pe.direction == 1 else trade.notional_usd
                        incomplete_exits.append(
                            IncompleteExit(
                                session_date=_sd,
                                decision_minute=pe.decision_minute,
                                entry_minute=trade.entry_minute,
                                symbol=pe.symbol,
                                direction=pe.direction,
                                shares=trade.shares,
                                fill_price_usd=trade.fill_price_usd,
                                notional_usd=trade.notional_usd,
                            )
                        )
                        open_positions.append(
                            _OpenPos(
                                symbol=pe.symbol,
                                direction=pe.direction,
                                cluster=pe.cluster,
                                notional_usd=trade.notional_usd,
                                risk_usd=trade.risk_usd,
                                release_minute=math.inf,
                                trade=None,
                            )
                        )
                        _track_util(open_positions)
                        continue

                    cash += -trade.notional_usd if pe.direction == 1 else trade.notional_usd
                    open_positions.append(
                        _OpenPos(
                            symbol=pe.symbol,
                            direction=pe.direction,
                            cluster=pe.cluster,
                            notional_usd=trade.notional_usd,
                            risk_usd=trade.risk_usd,
                            release_minute=float(trade.exit_minute + 1),
                            trade=trade,
                        )
                    )
                    _track_util(open_positions)
                    all_trades.append(trade)
                    reason_counts[trade.exit_reason] += 1
                    symbol_pnl[trade.symbol] += trade.net_pnl_usd

        for cur_t in sorted(by_t.keys()):
            _execute_due_pending(cur_t)
            open_positions, eq, cash, day_peak, halted, day_net = _settle_open(
                cur_t,
                open_positions,
                eq,
                cash,
                day_peak,
                halted,
                day_net,
                last_stop_complete_min,
                cfg.hard_halt_drawdown_bps,
            )
            if halted:
                skip_counts["DAY_HALTED"] += 1
                continue
            if len(open_positions) + len(pending_entries) >= cfg.max_concurrent_positions:
                skip_counts["MAX_CONCURRENT_POSITIONS"] += 1
                continue

            last_completed_m = math.floor(cur_t) - 1
            ranked: list[tuple[tuple[float, float, float, str, str], float, JevProposalRecord]] = []
            for p in by_t[cur_t]:
                if p.stop_bps < cfg.min_plan_stop_bps:
                    skip_counts["PLAN_STOP_FLOOR"] += 1
                    continue
                if any(pos.symbol == p.symbol for pos in open_positions) or any(
                    pe.symbol == p.symbol for pe in pending_entries
                ):
                    skip_counts["SYMBOL_ALREADY_HELD"] += 1
                    continue
                cluster_dir_count = sum(
                    1 for pos in open_positions if pos.cluster == p.cluster and pos.direction == p.direction
                ) + sum(1 for pe in pending_entries if pe.cluster == p.cluster and pe.direction == p.direction)
                if cluster_dir_count >= cfg.max_same_dir_per_cluster:
                    skip_counts["CLUSTER_DIRECTION_CAP"] += 1
                    continue
                last_stop = last_stop_complete_min.get((p.symbol, p.direction))
                if last_stop is not None and cur_t - last_stop < cfg.post_stop_cooldown_minutes:
                    skip_counts["POST_STOP_COOLDOWN"] += 1
                    continue
                delayed_entry_m = math.floor(p.decision_minute) + 1 + cfg.entry_delay_bars
                if delayed_entry_m >= min(policy.flatten_minute, sess_close_m - 5):
                    skip_counts["PAST_FLATTEN_CUTOFF"] += 1
                    continue
                if (
                    enable_flow_exhaustion_gate
                    and flow_exhaustion_admitted is not None
                    and not flow_exhaustion_admitted.get((session_date, p.proposal_id), False)
                ):
                    skip_counts["FLOW_EXHAUSTION_VETO"] += 1
                    continue
                if enable_breadth_gate and breadth_by_date_minute is not None:
                    snap = breadth_by_date_minute.get((session_date, last_completed_m))
                    if snap is None or not snap.sufficient:
                        skip_counts["BREADTH_INSUFFICIENT"] += 1
                        continue
                    aligned = snap.aligned_bps(p.direction)
                    if aligned is None or aligned < breadth_entry_min_bps:
                        skip_counts["BREADTH_ADVERSE"] += 1
                        continue
                mult = multiplier_fn(session_date, p)
                if not math.isfinite(mult) or mult <= 0.0:
                    skip_counts["META_VETO"] += 1
                    continue
                if p.composite_rank is not None:
                    rr_term = min(2.0, p.modeled_rr if p.modeled_rr is not None else p.raw_rr)
                    base_score = p.composite_rank * rr_term
                else:
                    base_score = p.p_min2 * min(2.0, p.raw_rr)
                ranked.append(((mult * base_score, p.p_min2, -p.stop_bps, p.symbol, p.proposal_id), mult, p))

            if not ranked:
                continue
            ranked.sort(key=lambda item: (-item[0][0], -item[0][1], item[0][2], item[0][3], item[0][4]))

            for _, mult, p in ranked:
                if len(open_positions) + len(pending_entries) >= cfg.max_concurrent_positions:
                    break
                if any(pos.symbol == p.symbol for pos in open_positions) or any(
                    pe.symbol == p.symbol for pe in pending_entries
                ):
                    continue
                cluster_dir_count = sum(
                    1 for pos in open_positions if pos.cluster == p.cluster and pos.direction == p.direction
                ) + sum(1 for pe in pending_entries if pe.cluster == p.cluster and pe.direction == p.direction)
                if cluster_dir_count >= cfg.max_same_dir_per_cluster:
                    continue

                trade_risk_budget, notional_cap, _bp_used = _compute_headroom(
                    p.direction,
                    open_positions,
                    pending_entries,
                    eq,
                    cash,
                    day_peak,
                    cfg,
                    mult,
                )
                if trade_risk_budget <= 0.0 or notional_cap <= 0.0:
                    skip_counts["NO_HEADROOM"] += 1
                    continue
                plan_stop_dec = abs(_dec(p.entry_proxy_usd) - _dec(p.stop_price_usd)) * _dec(
                    policy.stop_width_multiplier
                )
                if plan_stop_dec <= 0:
                    continue
                max_part_shares = math.floor(p.prior_bar_volume * cfg.max_participation_rate)
                planned_shares = min(
                    _floor_div_shares(trade_risk_budget, plan_stop_dec),
                    _floor_div_shares(notional_cap, p.entry_proxy_usd),
                    max_part_shares,
                )
                if planned_shares < 1:
                    skip_counts["PLANNED_SHARES_ZERO"] += 1
                    continue
                pending_entries.append(
                    _PendingEnt(
                        proposal=p,
                        decision_minute=cur_t,
                        entry_minute=math.floor(p.decision_minute) + 1 + cfg.entry_delay_bars,
                        symbol=p.symbol,
                        direction=p.direction,
                        cluster=p.cluster,
                        planned_shares=planned_shares,
                        notional_usd=planned_shares * p.entry_proxy_usd,
                        risk_usd=planned_shares * float(plan_stop_dec),
                        trade_risk_budget=trade_risk_budget,
                        trade_notional_cap=notional_cap,
                        prior_bar_volume=p.prior_bar_volume,
                        multiplier=mult,
                    )
                )

        _execute_due_pending(math.inf)
        open_positions, eq, cash, day_peak, halted, day_net = _settle_open(
            math.inf,
            open_positions,
            eq,
            cash,
            day_peak,
            halted,
            day_net,
            last_stop_complete_min,
            cfg.hard_halt_drawdown_bps,
        )
        for pos in open_positions:
            if pos.trade is not None:
                incomplete_exits.append(
                    IncompleteExit(
                        session_date=session_date,
                        decision_minute=pos.trade.decision_minute,
                        entry_minute=pos.trade.entry_minute,
                        symbol=pos.symbol,
                        direction=pos.direction,
                        shares=pos.trade.shares,
                        fill_price_usd=pos.trade.fill_price_usd,
                        notional_usd=pos.trade.notional_usd,
                    )
                )
        daily_pnl[session_date] = day_net

    vals = np.array([daily_pnl[d] for d in eval_dates], dtype=float)
    equity_curve = np.insert(np.cumsum(vals), 0, 0.0)
    max_dd = float(np.max(np.maximum.accumulate(equity_curve) - equity_curve)) if len(equity_curve) else 0.0
    std = float(np.std(vals, ddof=1)) if len(vals) > 1 else 0.0
    mean_daily = float(np.mean(vals)) if len(vals) else 0.0
    sharpe = float(mean_daily / std * math.sqrt(252.0)) if std > 0.0 else 0.0
    downside = np.minimum(0.0, vals)
    dd_std = math.sqrt(float(np.mean(downside * downside))) if len(vals) else 0.0
    sortino = float(mean_daily / dd_std * math.sqrt(252.0)) if dd_std > 0.0 else 0.0
    total_pnl = float(np.sum(vals))
    best_day = float(np.max(vals)) if len(vals) else 0.0
    worst_day = float(np.min(vals)) if len(vals) else 0.0
    ex_best_mean = (total_pnl - best_day) / (len(vals) - 1) if len(vals) > 1 else 0.0
    win_rate = float(np.mean([t.net_pnl_usd > 0.0 for t in all_trades])) if all_trades else 0.0
    bp_cap = cfg.starting_equity_usd * (cfg.buying_power_multiplier or 4.0)
    peak_bp_util = (peak_bp_used_usd / bp_cap * 100.0) if bp_cap > 0.0 else 0.0

    return ExitPortfolioReplayResult(
        policy_id=policy.policy_id,
        policy_hash=policy.policy_hash(),
        execution_mode=cfg.execution_mode,
        complete=len(incomplete_exits) == 0,
        total_pnl_usd=total_pnl,
        mean_daily_pnl_usd=mean_daily,
        sharpe=sharpe,
        sortino=sortino,
        max_drawdown_usd=max_dd,
        trade_count=len(all_trades),
        win_rate=win_rate,
        positive_days=int(np.sum(vals > 0.0)),
        negative_days=int(np.sum(vals < 0.0)),
        idle_days=int(np.sum(vals == 0.0)),
        best_day_pnl_usd=best_day,
        worst_day_pnl_usd=worst_day,
        ex_best_day_mean_usd=ex_best_mean,
        peak_gross_usd=peak_gross_usd,
        peak_bp_utilization_pct=peak_bp_util,
        displayed_liq_capped_trades=sum(1 for t in all_trades if t.displayed_liq_capped),
        entry_quote_covered_trades=sum(1 for t in all_trades if t.entry_quote_covered),
        exit_quote_covered_trades=sum(1 for t in all_trades if t.exit_quote_covered),
        mean_entry_cost_bps=float(np.mean([t.entry_cost_bps for t in all_trades])) if all_trades else 0.0,
        mean_exit_cost_bps=float(np.mean([t.exit_cost_bps for t in all_trades])) if all_trades else 0.0,
        median_hold_minutes=float(np.median([t.exit_minute - t.entry_minute for t in all_trades]))
        if all_trades
        else 0.0,
        exit_reason_counts=dict(reason_counts),
        symbol_pnl_usd={k: float(v) for k, v in sorted(symbol_pnl.items())},
        daily_pnl=daily_pnl,
        trades=tuple(all_trades),
        incomplete_exits=tuple(incomplete_exits),
        skip_counts=dict(skip_counts),
    )


def verify_exit_causality(
    proposals_by_date: Mapping[str, Sequence[JevProposalRecord]],
    eval_dates: Sequence[str],
    rth_bars: Mapping[tuple[str, str], Mapping[int, MinuteBar]],
    multiplier_fn: Callable[[str, JevProposalRecord], float],
    policy: ExitChallengerPolicy,
    cfg: ExitExecutionConfig,
    *,
    cutoff_minutes: Sequence[int] = (30, 60, 120),
    flow_exhaustion_admitted: Mapping[tuple[str, str], bool] | None = None,
    enable_flow_exhaustion_gate: bool = False,
    enable_breadth_gate: bool = False,
    minute_quotes: Mapping[tuple[str, str, int], MinuteQuoteSnapshot] | None = None,
    quote_covered_dates: frozenset[str] | set[str] | None = None,
    session_close_minutes_by_date: Mapping[str, int] | None = None,
) -> dict[str, Any]:
    """Perturbation audit proving future bars/quotes never leak into pre-cutoff entries or exits."""
    dates_set = set(eval_dates)
    orig_breadth = precompute_causal_breadth(rth_bars, eval_dates) if enable_breadth_gate else None
    orig_vwap = (
        precompute_symbol_cum_vwap(rth_bars, dates_set) if policy.vwap_exit_min_age_minutes is not None else None
    )
    orig_res = replay_exit_challenger_portfolio(
        proposals_by_date,
        eval_dates,
        rth_bars,
        multiplier_fn,
        policy,
        cfg,
        flow_exhaustion_admitted=flow_exhaustion_admitted,
        enable_flow_exhaustion_gate=enable_flow_exhaustion_gate,
        breadth_by_date_minute=orig_breadth,
        enable_breadth_gate=enable_breadth_gate,
        symbol_cum_vwap=orig_vwap,
        minute_quotes=minute_quotes,
        quote_covered_dates=quote_covered_dates,
        session_close_minutes_by_date=session_close_minutes_by_date,
    )

    mismatches: list[str] = []
    checked_trades = 0
    for cut_m in cutoff_minutes:
        mutated_bars: dict[tuple[str, str], dict[int, MinuteBar]] = {}
        for key, bm in rth_bars.items():
            if key[1] not in dates_set:
                mutated_bars[key] = dict(bm)
                continue
            new_bm: dict[int, MinuteBar] = {}
            for m, b in bm.items():
                if m >= cut_m:
                    new_bm[m] = MinuteBar(
                        open=b.open * 1.45,
                        high=b.high * 1.60,
                        low=max(0.01, b.low * 0.50),
                        close=b.close * 1.35,
                        volume=max(1.0, b.volume * 0.1),
                        vwap=b.vwap * 1.40,
                    )
                else:
                    new_bm[m] = b
            mutated_bars[key] = new_bm

        mutated_quotes: dict[tuple[str, str, int], MinuteQuoteSnapshot] | None = None
        if minute_quotes is not None:
            mutated_quotes = {}
            for (sym, d, m), q in minute_quotes.items():
                if d in dates_set and m >= cut_m:
                    mutated_quotes[(sym, d, m)] = replace(q, spread_bps=220.0, bid_size=1, ask_size=1)
                else:
                    mutated_quotes[(sym, d, m)] = q

        mut_breadth = precompute_causal_breadth(mutated_bars, eval_dates) if enable_breadth_gate else None
        mut_vwap = (
            precompute_symbol_cum_vwap(mutated_bars, dates_set)
            if policy.vwap_exit_min_age_minutes is not None
            else None
        )
        mut_res = replay_exit_challenger_portfolio(
            proposals_by_date,
            eval_dates,
            mutated_bars,
            multiplier_fn,
            policy,
            cfg,
            flow_exhaustion_admitted=flow_exhaustion_admitted,
            enable_flow_exhaustion_gate=enable_flow_exhaustion_gate,
            breadth_by_date_minute=mut_breadth,
            enable_breadth_gate=enable_breadth_gate,
            symbol_cum_vwap=mut_vwap,
            minute_quotes=mutated_quotes,
            quote_covered_dates=quote_covered_dates,
            session_close_minutes_by_date=session_close_minutes_by_date,
        )

        # Every trade resolved strictly before cut_m must be bit-for-bit identical.
        orig_pre = [t for t in orig_res.trades if t.exit_minute < cut_m]
        mut_pre = [t for t in mut_res.trades if t.exit_minute < cut_m]
        checked_trades += len(orig_pre)
        if len(orig_pre) != len(mut_pre):
            mismatches.append(f"cut={cut_m}: trade count {len(orig_pre)} != {len(mut_pre)}")
            continue
        for ot, mt in zip(orig_pre, mut_pre, strict=True):
            sig_o = (
                ot.session_date,
                ot.symbol,
                ot.direction,
                ot.entry_minute,
                ot.exit_minute,
                ot.shares,
                round(ot.fill_price_usd, 8),
                round(ot.vwap_exit_price_usd, 8),
                ot.exit_reason,
                round(ot.net_pnl_usd, 8),
            )
            sig_m = (
                mt.session_date,
                mt.symbol,
                mt.direction,
                mt.entry_minute,
                mt.exit_minute,
                mt.shares,
                round(mt.fill_price_usd, 8),
                round(mt.vwap_exit_price_usd, 8),
                mt.exit_reason,
                round(mt.net_pnl_usd, 8),
            )
            if sig_o != sig_m:
                mismatches.append(f"cut={cut_m}: {sig_o} != {sig_m}")

    return {
        "passed": len(mismatches) == 0,
        "cutoffsChecked": list(cutoff_minutes),
        "preCutoffTradesChecked": checked_trades,
        "mismatches": mismatches[:10],
    }


@dataclass(frozen=True)
class LiveRoundTrip:
    """Reconstructed realized PAPER equity round-trip from broker fills."""

    session_date: str
    symbol: str
    direction: int
    shares: int
    entry_minute: float
    exit_minute: float
    hold_minutes: float
    entry_price_usd: float
    exit_price_usd: float
    exit_order_type: str
    gross_pnl_usd: float
    fees_usd: float
    net_pnl_usd: float
    return_bps: float


def reconstruct_live_equity_round_trips(fills_path: Path, orders_path: Path) -> list[LiveRoundTrip]:
    """Reconstruct flat-to-flat equity round-trips from ``fills_live.tsv.gz`` and ``orders_live.tsv.gz``."""
    with gzip.open(orders_path, "rt", encoding="utf-8") as fh:
        orders = {row["broker_order_id"]: row for row in csv.DictReader(fh, delimiter="\t")}

    grouped: dict[tuple[str, str], list[tuple[datetime, float, str, float, float, str]]] = defaultdict(list)
    with gzip.open(fills_path, "rt", encoding="utf-8") as fh:
        for row in csv.DictReader(fh, delimiter="\t"):
            symbol = row["symbol"].strip()
            if "/" in symbol:
                continue
            dt_ny = datetime.fromisoformat(row["source_timestamp"].replace("Z", "+00:00")).astimezone(NY_TZ)
            session_date = dt_ny.date().isoformat()
            minute = (dt_ny.hour - 9) * 60 + (dt_ny.minute - 30) + dt_ny.second / 60.0
            qty = int(row["quantity_atoms"]) / 1e9
            px = int(row["price_atoms"]) / 1e9
            order = orders.get(row["broker_order_id"], {})
            grouped[(session_date, symbol)].append((dt_ny, minute, row["side"], qty, px, order.get("order_type", "?")))

    round_trips: list[LiveRoundTrip] = []
    for (session_date, symbol), events in sorted(grouped.items()):
        events.sort(key=lambda item: item[0])
        pos = 0.0
        ent_side = 1
        ent_m = 0.0
        ent_qty = 0.0
        ent_not = 0.0
        ext_qty = 0.0
        ext_not = 0.0
        ext_m = 0.0
        ext_otype = "?"

        for _dt, m, side, qty, px, otype in events:
            dq = qty if side == "BUY" else -qty
            if abs(pos) < 1e-6:
                ent_side = 1 if dq > 0.0 else -1
                ent_m = m
                ent_qty = qty
                ent_not = qty * px
                ext_qty = 0.0
                ext_not = 0.0
            elif (pos > 0.0 and dq > 0.0) or (pos < 0.0 and dq < 0.0):
                ent_qty += qty
                ent_not += qty * px
            else:
                ext_qty += qty
                ext_not += qty * px
                ext_m = m
                ext_otype = otype
            pos += dq
            if abs(pos) < 1e-6 and ent_qty > 0.0 and ext_qty > 0.0:
                ent_px = ent_not / ent_qty
                ext_px = ext_not / ext_qty
                shares = round(ent_qty)
                gross = ent_side * (ext_px - ent_px) * ent_qty
                fees = calculate_effective_regulatory_fees(shares, ent_not, ext_not, ent_side, session_date)
                ret_bps = ent_side * (ext_px - ent_px) / ent_px * BPS_SCALE
                round_trips.append(
                    LiveRoundTrip(
                        session_date=session_date,
                        symbol=symbol,
                        direction=ent_side,
                        shares=shares,
                        entry_minute=ent_m,
                        exit_minute=ext_m,
                        hold_minutes=max(0.0, ext_m - ent_m),
                        entry_price_usd=ent_px,
                        exit_price_usd=ext_px,
                        exit_order_type=ext_otype,
                        gross_pnl_usd=gross,
                        fees_usd=fees,
                        net_pnl_usd=gross - fees,
                        return_bps=ret_bps,
                    )
                )
                ent_qty = 0.0
    return round_trips


def evaluate_live_fills_vs_time_controls(
    round_trips: Sequence[LiveRoundTrip],
    rth_bars: Mapping[tuple[str, str], Mapping[int, MinuteBar]],
    *,
    horizons: Sequence[int] = (5, 15, 30, 45, 60, 120, 385),
    slip_bps: float = 2.0,
) -> dict[str, Any]:
    """Compare realized PAPER equity exits against simple fixed-time controls on identical entries."""
    if not round_trips:
        return {"roundTrips": 0, "dates": 0, "horizons": {}}

    dates = sorted({rt.session_date for rt in round_trips})
    close_mins = resolve_session_close_minutes(dates)
    slip = slip_bps / BPS_SCALE

    by_exit_type: dict[str, dict[str, Any]] = {}
    for ot in sorted({rt.exit_order_type for rt in round_trips}):
        sub = [rt for rt in round_trips if rt.exit_order_type == ot]
        by_exit_type[ot] = {
            "count": len(sub),
            "netPnlUsd": round(sum(r.net_pnl_usd for r in sub), 2),
            "meanReturnBps": round(float(np.mean([r.return_bps for r in sub])), 2),
            "medianHoldMinutes": round(float(np.median([r.hold_minutes for r in sub])), 2),
        }

    horizon_stats: dict[str, dict[str, Any]] = {}
    for h in horizons:
        pnls: list[float] = []
        bps_vals: list[float] = []
        for rt in round_trips:
            bars = rth_bars.get((rt.symbol, rt.session_date))
            if not bars:
                continue
            cmin = close_mins.get(rt.session_date, 390)
            flatten_m = min(385, cmin - 5)
            start_m = math.floor(rt.entry_minute) + 1
            target_m = min(start_m + h, flatten_m) if h < 385 else flatten_m
            bar = bars.get(target_m)
            if bar is None or bar.volume <= 0.0:
                for fm in range(target_m, cmin):
                    fb = bars.get(fm)
                    if fb is not None and fb.volume > 0.0:
                        bar = fb
                        break
            if bar is None or bar.volume <= 0.0:
                continue
            px_out = bar.open * (1.0 - rt.direction * slip)
            gross = rt.direction * (px_out - rt.entry_price_usd) * rt.shares
            fees = calculate_effective_regulatory_fees(
                rt.shares,
                rt.entry_price_usd * rt.shares,
                px_out * rt.shares,
                rt.direction,
                rt.session_date,
            )
            pnls.append(gross - fees)
            bps_vals.append(rt.direction * (px_out - rt.entry_price_usd) / rt.entry_price_usd * BPS_SCALE)
        horizon_stats[f"{h}m"] = {
            "covered": len(pnls),
            "total": len(round_trips),
            "totalNetUsd": round(float(sum(pnls)), 2),
            "meanReturnBps": round(float(np.mean(bps_vals)), 2) if bps_vals else 0.0,
        }

    return {
        "roundTrips": len(round_trips),
        "dates": len(dates),
        "dateRange": [dates[0], dates[-1]],
        "realizedGrossUsd": round(sum(r.gross_pnl_usd for r in round_trips), 2),
        "realizedNetUsd": round(sum(r.net_pnl_usd for r in round_trips), 2),
        "realizedMeanReturnBps": round(float(np.mean([r.return_bps for r in round_trips])), 2),
        "realizedMedianHoldMinutes": round(float(np.median([r.hold_minutes for r in round_trips])), 2),
        "byExitOrderType": by_exit_type,
        "timeControls": horizon_stats,
        "evidenceClass": "REALIZED_PAPER_FILLS_VS_MODELED_TIME_CONTROL",
    }


def evaluate_sip_orb30_exit_transfer(
    sip_1m_path: Path,
    policies: Sequence[ExitChallengerPolicy],
    *,
    symbols: frozenset[str] = SIP_SINGLE_NAME_SYMBOLS,
    slip_bps: float = 2.0,
    min_orb_range_bps: float = 30.0,
    max_orb_range_bps: float = 180.0,
    min_stop_bps: float = 15.0,
) -> dict[str, Any]:
    """Evaluate out-of-time exit transfer on causal 3-year Consolidated SIP 1m ORB30 entries."""
    bars_by_ds: dict[tuple[str, str], dict[int, tuple[float, float, float, float, float]]] = defaultdict(dict)
    with gzip.open(sip_1m_path, "rt", encoding="utf-8") as fh:
        for line in fh:
            parts = line.rstrip("\n").split("\t")
            sym = parts[0]
            if sym not in symbols:
                continue
            ts = parts[1]
            session_date = ts[:10]
            if is_symbol_masked(sym, session_date):
                continue
            dt_ny = datetime.fromisoformat(ts.replace("Z", "+00:00")).astimezone(NY_TZ)
            m = (dt_ny.hour - 9) * 60 + (dt_ny.minute - 30)
            if 0 <= m < 390:
                bars_by_ds[(sym, session_date)][m] = (
                    float(parts[2]),
                    float(parts[3]),
                    float(parts[4]),
                    float(parts[5]),
                    float(parts[6]),
                )

    entries: list[tuple[str, str, int, int, float, float, float]] = []
    for (sym, d), bm in sorted(bars_by_ds.items()):
        # Require authoritative 09:30 ET bar 0 (zero bar-0 backfilling).
        if 0 not in bm or bm[0][0] <= 0.0 or bm[0][4] <= 0.0:
            continue
        or_bars = [bm[k] for k in range(30) if k in bm and bm[k][4] > 0.0]
        if len(or_bars) < 20:
            continue
        or_hi = max(b[1] for b in or_bars)
        or_lo = min(b[2] for b in or_bars)
        or_mid = 0.5 * (or_hi + or_lo)
        if or_mid <= 0.0:
            continue
        rng_bps = (or_hi - or_lo) / or_mid * BPS_SCALE
        if not (min_orb_range_bps <= rng_bps <= max_orb_range_bps):
            continue
        for m in range(30, 150):
            bar = bm.get(m)
            if bar is None or bar[4] <= 0.0:
                continue
            if bar[3] > or_hi:
                direction = 1
                stop_px = or_mid
                tgt_1x = bar[3] + (bar[3] - stop_px)
            elif bar[3] < or_lo:
                direction = -1
                stop_px = or_mid
                tgt_1x = bar[3] - (stop_px - bar[3])
            else:
                continue
            nxt = bm.get(m + 1)
            if nxt is not None and nxt[4] > 0.0:
                entries.append((d, sym, m + 1, direction, bar[3], stop_px, tgt_1x))
            break

    slip = slip_bps / BPS_SCALE
    transfer_dates = sorted({e[0] for e in entries})
    results: dict[str, dict[str, Any]] = {}

    for pol in policies:
        if pol.opposite_proposal_exit or pol.vwap_exit_min_age_minutes is not None:
            continue
        if pol.benchmark_adverse_exit_bps is not None or pol.partial_target_multiplier is not None:
            continue
        if pol.stall_exit_minutes is not None or pol.stall_tighten_minutes is not None:
            continue
        all_r: list[float] = []
        by_yr: dict[str, list[float]] = defaultdict(list)
        for d, sym, m_ent, d_sign, ref_px, raw_stop_px, tgt_1x in entries:
            bm = bars_by_ds[(sym, d)]
            eb = bm[m_ent]
            fill_in = eb[0] * (1.0 + d_sign * slip)
            stop_dist = abs(ref_px - raw_stop_px) * pol.stop_width_multiplier
            stop_px = ref_px - d_sign * stop_dist
            r_unit = d_sign * (fill_in - stop_px)
            if r_unit <= 0.0 or r_unit / fill_in * BPS_SCALE < min_stop_bps:
                continue
            ext_tgt = (
                ref_px + d_sign * abs(tgt_1x - ref_px) * pol.target_multiplier
                if pol.target_multiplier is not None
                else None
            )
            if ext_tgt is not None and d_sign * (ext_tgt - fill_in) <= 0.0:
                continue
            end_m = min(m_ent + pol.max_holding_minutes, pol.flatten_minute)
            cur_stop = stop_px if pol.use_stop else (0.0 if d_sign == 1 else 1e18)
            peak_fav = fill_in
            peak_cl = fill_in
            ex_px: float | None = None
            for m in range(m_ent, end_m + 1):
                bar = bm.get(m)
                if bar is None or bar[4] <= 0.0:
                    continue
                o, h, lo, c, _v = bar
                if m > m_ent and pol.use_stop and ((d_sign == 1 and o <= cur_stop) or (d_sign == -1 and o >= cur_stop)):
                    ex_px = o * (1.0 - d_sign * slip)
                    break
                if m > m_ent and m == end_m:
                    ex_px = o * (1.0 - d_sign * slip)
                    break
                if (
                    m > m_ent
                    and ext_tgt is not None
                    and ((d_sign == 1 and o >= ext_tgt) or (d_sign == -1 and o <= ext_tgt))
                ):
                    ex_px = ext_tgt * (1.0 - d_sign * slip)
                    break
                if pol.use_stop and ((d_sign == 1 and lo <= cur_stop) or (d_sign == -1 and h >= cur_stop)):
                    raw = o if ((d_sign == 1 and o <= cur_stop) or (d_sign == -1 and o >= cur_stop)) else cur_stop
                    ex_px = raw * (1.0 - d_sign * slip)
                    break
                if ext_tgt is not None and ((d_sign == 1 and h >= ext_tgt) or (d_sign == -1 and lo <= ext_tgt)):
                    ex_px = ext_tgt * (1.0 - d_sign * slip)
                    break
                if m + 1 >= end_m:
                    ex_px = c * (1.0 - d_sign * slip)
                    break
                fav = h if d_sign == 1 else lo
                if (d_sign == 1 and fav > peak_fav) or (d_sign == -1 and fav < peak_fav):
                    peak_fav = fav
                if (d_sign == 1 and c > peak_cl) or (d_sign == -1 and c < peak_cl):
                    peak_cl = c
                if pol.use_stop:
                    if (
                        pol.be_fixed_trigger_bps is not None
                        and d_sign * (peak_fav - fill_in) / fill_in * BPS_SCALE >= pol.be_fixed_trigger_bps
                    ):
                        cand = fill_in * (1.0 + d_sign * pol.be_fixed_buffer_bps / BPS_SCALE)
                        if d_sign * (cand - cur_stop) > 0.0 and d_sign * (c - cand) > 0.0:
                            cur_stop = cand
                    if pol.r_ratchet_tiers:
                        mfe_r = d_sign * (peak_cl - fill_in) / r_unit
                        for tr, lr in pol.r_ratchet_tiers:
                            if mfe_r >= tr:
                                cand = fill_in + d_sign * lr * r_unit
                                if d_sign * (cand - cur_stop) > 0.0 and d_sign * (c - cand) > 0.0:
                                    cur_stop = cand
                    if (
                        pol.r_trail_trigger is not None
                        and pol.r_trail_distance is not None
                        and d_sign * (peak_cl - fill_in) / r_unit >= pol.r_trail_trigger
                    ):
                        cand = peak_cl - d_sign * pol.r_trail_distance * r_unit
                        if cand > 0.0 and d_sign * (cand - cur_stop) > 0.0 and d_sign * (c - cand) > 0.0:
                            cur_stop = cand
            if ex_px is None:
                for fm in range(end_m + 1, 390):
                    fb = bm.get(fm)
                    if fb is not None and fb[4] > 0.0:
                        ex_px = fb[0] * (1.0 - d_sign * slip)
                        break
            if ex_px is None:
                continue
            net_r = d_sign * (ex_px - fill_in) / r_unit
            all_r.append(net_r)
            by_yr[d[:4]].append(net_r)
        if all_r:
            results[pol.policy_id] = {
                "count": len(all_r),
                "meanR": round(float(np.mean(all_r)), 4),
                "winRate": round(float(np.mean([x > 0.0 for x in all_r])), 4),
                "byYearMeanR": {y: round(float(np.mean(vals)), 4) for y, vals in sorted(by_yr.items())},
            }

    return {
        "entries": len(entries),
        "dates": len(transfer_dates),
        "dateRange": [transfer_dates[0], transfer_dates[-1]] if transfer_dates else [],
        "slippageBpsPerSide": slip_bps,
        "policies": results,
        "evidenceClass": "DERIVED_SIP_ORB30_TRANSFER_PROXY",
    }


def compare_against_incumbent(
    candidate: ExitPortfolioReplayResult,
    incumbent: ExitPortfolioReplayResult,
    eval_dates: Sequence[str],
    *,
    chop_bull_split_date: str = CHOP_BULL_SPLIT_DATE,
    min_loso_daily_usd: float | None = None,
    cost_stress_daily_usd: Mapping[str, float] | None = None,
    latency_stress_daily_usd: Mapping[str, float] | None = None,
    quote_spread_delta_daily_usd: float | None = None,
    displayed_liq_delta_daily_usd: float | None = None,
    cscv_groups: int = 8,
) -> dict[str, Any]:
    """Compute paired statistical comparison and shadow-promotion gate vs incumbent."""
    cand_vals = np.array([candidate.daily_pnl.get(d, 0.0) for d in eval_dates], dtype=float)
    inc_vals = np.array([incumbent.daily_pnl.get(d, 0.0) for d in eval_dates], dtype=float)
    diffs = cand_vals - inc_vals

    chop_dates = [d for d in eval_dates if d < chop_bull_split_date]
    bull_dates = [d for d in eval_dates if d >= chop_bull_split_date]
    chop_mean = float(np.mean([candidate.daily_pnl.get(d, 0.0) for d in chop_dates])) if chop_dates else 0.0
    bull_mean = float(np.mean([candidate.daily_pnl.get(d, 0.0) for d in bull_dates])) if bull_dates else 0.0

    n_days = max(1, len(eval_dates))
    long_pnl = sum(t.net_pnl_usd for t in candidate.trades if t.direction == 1)
    short_pnl = sum(t.net_pnl_usd for t in candidate.trades if t.direction == -1)
    nvda_pnl = candidate.symbol_pnl_usd.get("NVDA", 0.0)
    ex_nvda_daily = (candidate.total_pnl_usd - nvda_pnl) / n_days
    nvda_share_pct = (nvda_pnl / candidate.total_pnl_usd * 100.0) if abs(candidate.total_pnl_usd) > 1e-6 else 0.0

    is_self = candidate.policy_id == incumbent.policy_id
    boot = (
        {"meanDeltaDailyUsd": 0.0, "pPositive": 0.0, "ci95LowUsd": 0.0, "ci95HighUsd": 0.0, "draws": 0.0}
        if is_self
        else run_block_bootstrap(cand_vals, inc_vals, n_draws=10_000, seed=42)
    )
    perm_p = 1.0 if is_self else _paired_sign_flip_p(diffs, n_draws=10_000, seed=42)
    pbo_sharpe = (
        None if is_self else compute_cscv_pbo({"inc": inc_vals, "cand": cand_vals}, groups=cscv_groups).get("pbo")
    )
    pbo_mean = (
        None if is_self else _compute_cscv_pbo_metric({"inc": inc_vals, "cand": cand_vals}, "mean", groups=cscv_groups)
    )
    pbo_sortino = (
        None
        if is_self
        else _compute_cscv_pbo_metric({"inc": inc_vals, "cand": cand_vals}, "sortino", groups=cscv_groups)
    )

    gate_checks = {
        "beatsFlat": float(np.mean(diffs)) > 0.0,
        "beatsQuoteSpread": (quote_spread_delta_daily_usd is not None and quote_spread_delta_daily_usd > 0.0),
        "beatsDisplayedLiquidity": (displayed_liq_delta_daily_usd is not None and displayed_liq_delta_daily_usd > 0.0),
        "positiveMinLoso": (min_loso_daily_usd is not None and min_loso_daily_usd > 0.0),
        "permPLt005": perm_p < 0.05,
        "pboMeanLt05": (pbo_mean is not None and pbo_mean < 0.5),
        "positive5bp": (cost_stress_daily_usd is not None and cost_stress_daily_usd.get("5", -1.0) > 0.0),
        "positivePlus1Bar": (latency_stress_daily_usd is not None and latency_stress_daily_usd.get("1", -1.0) > 0.0),
    }
    promote_shadow = (not is_self) and all(gate_checks.values())

    return {
        "policyId": candidate.policy_id,
        "policyHash": candidate.policy_hash,
        "executionMode": candidate.execution_mode,
        "meanDailyUsd": round(candidate.mean_daily_pnl_usd, 2),
        "deltaDailyUsd": round(float(np.mean(diffs)), 2),
        "totalPnlUsd": round(candidate.total_pnl_usd, 2),
        "sharpe": round(candidate.sharpe, 2),
        "sortino": round(candidate.sortino, 2),
        "maxDrawdownUsd": round(candidate.max_drawdown_usd, 2),
        "tradeCount": candidate.trade_count,
        "winRate": round(candidate.win_rate, 4),
        "chopDailyUsd": round(chop_mean, 2),
        "bullDailyUsd": round(bull_mean, 2),
        "longDailyUsd": round(long_pnl / n_days, 2),
        "shortDailyUsd": round(short_pnl / n_days, 2),
        "nvdaSharePct": round(nvda_share_pct, 1),
        "exNvdaDailyUsd": round(ex_nvda_daily, 2),
        "exBestDayMeanUsd": round(candidate.ex_best_day_mean_usd, 2),
        "meanEntryCostBps": round(candidate.mean_entry_cost_bps, 2),
        "meanExitCostBps": round(candidate.mean_exit_cost_bps, 2),
        "medianHoldMinutes": round(candidate.median_hold_minutes, 1),
        "displayedLiqCappedTrades": candidate.displayed_liq_capped_trades,
        "exitReasonCounts": candidate.exit_reason_counts,
        "minLosoDailyUsd": round(min_loso_daily_usd, 2) if min_loso_daily_usd is not None else None,
        "bootstrap": {k: round(v, 4) for k, v in boot.items()},
        "permPValue": round(perm_p, 4),
        "cscvPbo": {
            "mean": round(pbo_mean, 4) if pbo_mean is not None else None,
            "sortino": round(pbo_sortino, 4) if pbo_sortino is not None else None,
            "sharpe": round(pbo_sharpe, 4) if pbo_sharpe is not None else None,
        },
        "costStressDailyUsd": {k: round(v, 2) for k, v in cost_stress_daily_usd.items()}
        if cost_stress_daily_usd is not None
        else None,
        "latencyStressDailyUsd": {k: round(v, 2) for k, v in latency_stress_daily_usd.items()}
        if latency_stress_daily_usd is not None
        else None,
        "quoteSpreadDeltaDailyUsd": round(quote_spread_delta_daily_usd, 2)
        if quote_spread_delta_daily_usd is not None
        else None,
        "displayedLiqDeltaDailyUsd": round(displayed_liq_delta_daily_usd, 2)
        if displayed_liq_delta_daily_usd is not None
        else None,
        "gateChecks": gate_checks,
        "shadowDecision": "PROMOTE_SHADOW_READY" if promote_shadow else "HOLD_INCUMBENT_1_5X",
    }


def verify_exit_study_vaults(bundle_dir: Path, hft_dir: Path) -> dict[str, Any]:
    """Verify SHA-256 digests of every mounted vault file referenced by this study."""
    compound_manifest_path = bundle_dir / "MANIFEST.json"
    hft_manifest_path = hft_dir / "MANIFEST.json"
    c_manifest = json.loads(compound_manifest_path.read_text(encoding="utf-8"))
    h_manifest = json.loads(hft_manifest_path.read_text(encoding="utf-8"))

    c_expected = {e["path"]: e["sha256"] for e in c_manifest.get("files", ())}
    h_expected = {e["path"]: e["sha256"] for e in h_manifest.get("files", ())}

    checked: dict[str, str] = {}
    for rel in (
        "live-ch/iex_1m_bars_20260824_20261218.tsv.gz",
        "live-pg/jev_completed_receipts.tsv.gz",
        "live-pg/fills_live.tsv.gz",
        "live-pg/orders_live.tsv.gz",
        "sip-multiyear/alpaca_sip_1m_rth_bayn21_20240102_20261125.tsv.gz",
    ):
        actual = _sha256_file(bundle_dir / rel)
        if actual != c_expected.get(rel):
            raise ValueError(f"compound vault SHA mismatch for {rel}: {actual} != {c_expected.get(rel)}")
        checked[f"jev-compound-v1/{rel}"] = actual

    for rel in ("hft_5s_quotes_ofi_20261111_20261218.tsv.gz", "hft_5s_trades_20261111_20261218.tsv.gz"):
        actual = _sha256_file(hft_dir / rel)
        if actual != h_expected.get(rel):
            raise ValueError(f"hft vault SHA mismatch for {rel}: {actual} != {h_expected.get(rel)}")
        checked[f"jev-hft-pack-v1/{rel}"] = actual

    return {
        "compoundManifestSha256": _sha256_file(compound_manifest_path),
        "hftManifestSha256": _sha256_file(hft_manifest_path),
        "verifiedFiles": checked,
    }


def _render_markdown_summary(report: Mapping[str, Any]) -> str:
    lines = [
        "# Bayn Jev Execution-Aware Exit Challenger Report",
        "",
        f"- Schema: `{report['schemaVersion']}`",
        f"- Fixed Capital: `${report['equityUsd']:,.2f}`",
        f"- Overall Verdict: **`{report['overallVerdict']}`**",
        f"- Causality Audit Passed: `{report['causalityAudit']['passed']}` "
        f"({report['causalityAudit']['preCutoffTradesChecked']} pre-cutoff trades checked)",
        "",
        "## Execution-Aware Comparison (23 HFT Quote-Covered Dates, 2026-11-16..2026-12-18)",
        "",
        "| Cohort | Policy | Flat 2bp $/d | Quote-Spread $/d | Displayed-Liq+Spread $/d | Flat SR | Liq SR |",
        "|---|---|---:|---:|---:|---:|---:|",
    ]
    for cohort_name, cdata in report["cohorts"].items():
        if "hftQuoteComparison" not in cdata:
            continue
        for row in cdata["hftQuoteComparison"]:
            lines.append(
                f"| {cohort_name} | `{row['policyId']}` | {row['flatMeanDailyUsd']:+.2f} "
                f"| {row['quoteSpreadMeanDailyUsd']:+.2f} | {row['displayedLiqMeanDailyUsd']:+.2f} "
                f"| {row['flatSharpe']:+.2f} | {row['displayedLiqSharpe']:+.2f} |"
            )

    lines.extend(
        [
            "",
            "## 34-Session OOS Replay (Flat 2bp, Matched Risk & Capital)",
            "",
            "| Cohort | Policy | Mean $/d | Delta $/d | SR | MaxDD | exNVDA $/d | Perm p | PBO(mean) | Decision |",
            "|---|---|---:|---:|---:|---:|---:|---:|---:|---|",
        ]
    )
    for cohort_name, cdata in report["cohorts"].items():
        for row in cdata["comparisons"]:
            pbo_m = row["cscvPbo"]["mean"]
            pbo_str = "n/a" if pbo_m is None else f"{pbo_m:.2f}"
            lines.append(
                f"| {cohort_name} | `{row['policyId']}` | {row['meanDailyUsd']:+.2f} | {row['deltaDailyUsd']:+.2f} "
                f"| {row['sharpe']:+.2f} | ${row['maxDrawdownUsd']:.0f} | {row['exNvdaDailyUsd']:+.2f} "
                f"| {row['permPValue']:.3f} | {pbo_str} | `{row['shadowDecision']}` |"
            )

    lf = report["liveFillsVsTimeControls"]
    lines.extend(
        [
            "",
            "## Realized Live PAPER Fills vs Fixed-Time Controls",
            "",
            f"- {lf['roundTrips']} equity round-trips across {lf['dates']} dates "
            f"({lf['dateRange'][0]}..{lf['dateRange'][1]})",
            f"- Realized net: `${lf['realizedNetUsd']:+.2f}` ({lf['realizedMeanReturnBps']:+.2f} bp mean, "
            f"{lf['realizedMedianHoldMinutes']:.1f}m median hold)",
            "- Time controls: "
            + ", ".join(
                f"{k}: {v['meanReturnBps']:+.2f}bp (${v['totalNetUsd']:+.0f})" for k, v in lf["timeControls"].items()
            ),
            "",
            "## 3-Year Consolidated SIP 1m ORB30 Out-of-Time Transfer",
            "",
            f"- {report['sipOrb30Transfer']['entries']} causal entries across "
            f"{report['sipOrb30Transfer']['dates']} dates",
            "",
            "| Policy | Mean R | Win Rate | 2024 R | 2025 R | 2026 R |",
            "|---|---:|---:|---:|---:|---:|",
        ]
    )
    for pid, stats in report["sipOrb30Transfer"]["policies"].items():
        yrs = stats["byYearMeanR"]
        lines.append(
            f"| `{pid}` | {stats['meanR']:+.4f} | {stats['winRate']:.3f} "
            f"| {yrs.get('2024', 0.0):+.4f} | {yrs.get('2025', 0.0):+.4f} | {yrs.get('2026', 0.0):+.4f} |"
        )
    lines.append("")
    lines.append("_Note: Replayed and SIP results are modeled offline estimates, never actual fills._")
    return "\n".join(lines) + "\n"


def run_exit_challenger_study(
    bundle_dir: Path,
    hft_dir: Path,
    *,
    equity_usd: float = DEFAULT_CURRENT_CAPITAL_USD,
    warmup_sessions: int = 5,
    confirmation_floor: float = 0.70,
    policies: Sequence[ExitChallengerPolicy] | None = None,
) -> dict[str, Any]:
    """Run the full multi-cohort execution-aware exit challenger study on real Bayn vaults."""
    vault_digests = verify_exit_study_vaults(bundle_dir, hft_dir)
    pol_list = tuple(policies) if policies is not None else default_challenger_policies()
    incumbent_pol = next((p for p in pol_list if p.policy_id == "BASE_unchoked_1.5x"), pol_list[0])

    rth_bars, pre_bars, prev_rth_close, qqq_cum_vwap = load_iex_bars(
        bundle_dir / "live-ch/iex_1m_bars_20260824_20261218.tsv.gz"
    )
    receipts_path = bundle_dir / "live-pg/jev_completed_receipts.tsv.gz"
    all_proposals = load_jev_receipts(receipts_path, rth_bars, pre_bars, prev_rth_close, qqq_cum_vwap)
    min_d, max_d = min(all_proposals), max(all_proposals)
    all_dates = sorted({d for (_s, d) in rth_bars if min_d <= d <= max_d})
    v54_props = filter_v54_proposals(all_proposals, all_dates, confirmation_floor=confirmation_floor)
    cal_fit = fit_walk_forward_models(
        all_proposals, rth_bars, all_dates, warmup_sessions=warmup_sessions, feature_set="cal_only"
    )
    eval_dates = sorted(cal_fit.models_by_date.keys())
    eval_dates_set = set(eval_dates)

    flow_adm = precompute_flow_exhaustion(v54_props, rth_bars, all_dates)
    breadth = precompute_causal_breadth(rth_bars, all_dates)
    sym_vwap = precompute_symbol_cum_vwap(rth_bars, eval_dates_set)
    close_mins = resolve_session_close_minutes(eval_dates)
    base_mult_fn = _make_model_multiplier(cal_fit.models_by_date)
    opp_index = build_opposite_proposal_minutes(v54_props, eval_dates)

    # Load 5s HFT OFI decisions (for v56 cohort) and earliest-per-minute entry/exit quotes.
    eval_ts_map = load_proposal_evaluated_at_ms(receipts_path)
    needed_eval_ms: dict[tuple[str, str], list[int]] = defaultdict(list)
    v54_syms: set[str] = set()
    for d in eval_dates:
        for p in v54_props.get(d, ()):
            v54_syms.add(p.symbol)
            ts = eval_ts_map.get((d, p.proposal_id))
            if ts is not None:
                needed_eval_ms[(p.symbol, d)].append(ts[0])
    q_panels, t_panels, q_dates = load_targeted_hft_5s_panels(hft_dir, needed_eval_ms)
    ofi_pol = HftOfiGatePolicy(missing_data_behavior="neutral_passthrough")
    ofi_decisions = {}
    for d in eval_dates:
        if d not in q_dates:
            continue
        for p in v54_props.get(d, ()):
            ts = eval_ts_map.get((d, p.proposal_id))
            if ts is not None:
                ql, tl = _extract_window_lists(
                    p.symbol, d, ts[0], q_panels.get((p.symbol, d), {}), t_panels.get((p.symbol, d), {})
                )
                ofi_decisions[(d, p.proposal_id)] = evaluate_hft_ofi_gate(p.symbol, p.direction, ts[0], ql, tl, ofi_pol)

    def ofi_mult_fn(sd: str, prop: JevProposalRecord) -> float:
        return evaluate_overlay_multiplier(
            base_mult_fn(sd, prop), prop.direction, ofi_decisions.get((sd, prop.proposal_id)), "ALL3_ANYNEG"
        )

    minute_quotes, quote_dates = load_minute_entry_exit_quotes(hft_dir, v54_syms, eval_dates_set)
    hft_eval_dates = [d for d in eval_dates if d in quote_dates]

    # Top candidates evaluated across HFT quote/liquidity modes + full LOSO/cost/latency stress.
    stress_ids = {
        "BASE_unchoked_1.5x",
        "TGT_1.75x",
        "TGT_2.0x",
        "RBE_0.75R_0R_1.5x",
        "RBE_1.0R_0R_1.5x",
        "RBE_1.0R_0R_1.75x",
        "RBE_1.0R_0.25R_2.0x",
        "REV_same_sym_exit",
    }

    cohorts_cfg = [
        ("v55_s4_v6_1.8x", base_mult_fn, ExitExecutionConfig.v6_envelope(starting_equity_usd=equity_usd), True),
        (
            "v56_s4_ofi_v7_2.5x",
            ofi_mult_fn,
            ExitExecutionConfig.v7_capped_envelope(starting_equity_usd=equity_usd),
            True,
        ),
        ("v54_raw_control", lambda _d, _p: 1.0, ExitExecutionConfig.v6_envelope(starting_equity_usd=equity_usd), False),
    ]

    cohorts_out: dict[str, Any] = {}
    any_promoted = False

    for cohort_name, mfn, base_cfg, use_gates in cohorts_cfg:
        flat_results: dict[str, ExitPortfolioReplayResult] = {}
        for pol in pol_list:
            flat_results[pol.policy_id] = replay_exit_challenger_portfolio(
                v54_props,
                eval_dates,
                rth_bars,
                mfn,
                pol,
                base_cfg,
                flow_exhaustion_admitted=flow_adm,
                enable_flow_exhaustion_gate=use_gates,
                breadth_by_date_minute=breadth,
                enable_breadth_gate=use_gates,
                symbol_cum_vwap=sym_vwap,
                opposite_signal_index=opp_index,
                session_close_minutes_by_date=close_mins,
            )

        inc_flat = flat_results[incumbent_pol.policy_id]
        hft_comp: list[dict[str, Any]] = []
        qs_deltas: dict[str, float] = {}
        dl_deltas: dict[str, float] = {}

        if use_gates and hft_eval_dates:
            hft_inc_flat = replay_exit_challenger_portfolio(
                v54_props,
                hft_eval_dates,
                rth_bars,
                mfn,
                incumbent_pol,
                base_cfg,
                flow_exhaustion_admitted=flow_adm,
                enable_flow_exhaustion_gate=True,
                breadth_by_date_minute=breadth,
                enable_breadth_gate=True,
                symbol_cum_vwap=sym_vwap,
                opposite_signal_index=opp_index,
                session_close_minutes_by_date=close_mins,
            )
            cfg_qs = replace(base_cfg, execution_mode="quote_spread_aware")
            cfg_dl = replace(base_cfg, execution_mode="displayed_liquidity_quote")
            hft_inc_qs = replay_exit_challenger_portfolio(
                v54_props,
                hft_eval_dates,
                rth_bars,
                mfn,
                incumbent_pol,
                cfg_qs,
                flow_exhaustion_admitted=flow_adm,
                enable_flow_exhaustion_gate=True,
                breadth_by_date_minute=breadth,
                enable_breadth_gate=True,
                symbol_cum_vwap=sym_vwap,
                minute_quotes=minute_quotes,
                quote_covered_dates=quote_dates,
                opposite_signal_index=opp_index,
                session_close_minutes_by_date=close_mins,
            )
            hft_inc_dl = replay_exit_challenger_portfolio(
                v54_props,
                hft_eval_dates,
                rth_bars,
                mfn,
                incumbent_pol,
                cfg_dl,
                flow_exhaustion_admitted=flow_adm,
                enable_flow_exhaustion_gate=True,
                breadth_by_date_minute=breadth,
                enable_breadth_gate=True,
                symbol_cum_vwap=sym_vwap,
                minute_quotes=minute_quotes,
                quote_covered_dates=quote_dates,
                opposite_signal_index=opp_index,
                session_close_minutes_by_date=close_mins,
            )
            for pol in pol_list:
                if pol.policy_id not in stress_ids:
                    continue
                rf = (
                    hft_inc_flat
                    if pol.policy_id == incumbent_pol.policy_id
                    else replay_exit_challenger_portfolio(
                        v54_props,
                        hft_eval_dates,
                        rth_bars,
                        mfn,
                        pol,
                        base_cfg,
                        flow_exhaustion_admitted=flow_adm,
                        enable_flow_exhaustion_gate=True,
                        breadth_by_date_minute=breadth,
                        enable_breadth_gate=True,
                        symbol_cum_vwap=sym_vwap,
                        opposite_signal_index=opp_index,
                        session_close_minutes_by_date=close_mins,
                    )
                )
                rqs = (
                    hft_inc_qs
                    if pol.policy_id == incumbent_pol.policy_id
                    else replay_exit_challenger_portfolio(
                        v54_props,
                        hft_eval_dates,
                        rth_bars,
                        mfn,
                        pol,
                        cfg_qs,
                        flow_exhaustion_admitted=flow_adm,
                        enable_flow_exhaustion_gate=True,
                        breadth_by_date_minute=breadth,
                        enable_breadth_gate=True,
                        symbol_cum_vwap=sym_vwap,
                        minute_quotes=minute_quotes,
                        quote_covered_dates=quote_dates,
                        opposite_signal_index=opp_index,
                        session_close_minutes_by_date=close_mins,
                    )
                )
                rdl = (
                    hft_inc_dl
                    if pol.policy_id == incumbent_pol.policy_id
                    else replay_exit_challenger_portfolio(
                        v54_props,
                        hft_eval_dates,
                        rth_bars,
                        mfn,
                        pol,
                        cfg_dl,
                        flow_exhaustion_admitted=flow_adm,
                        enable_flow_exhaustion_gate=True,
                        breadth_by_date_minute=breadth,
                        enable_breadth_gate=True,
                        symbol_cum_vwap=sym_vwap,
                        minute_quotes=minute_quotes,
                        quote_covered_dates=quote_dates,
                        opposite_signal_index=opp_index,
                        session_close_minutes_by_date=close_mins,
                    )
                )
                qs_deltas[pol.policy_id] = rqs.mean_daily_pnl_usd - hft_inc_qs.mean_daily_pnl_usd
                dl_deltas[pol.policy_id] = rdl.mean_daily_pnl_usd - hft_inc_dl.mean_daily_pnl_usd
                hft_comp.append(
                    {
                        "policyId": pol.policy_id,
                        "flatMeanDailyUsd": round(rf.mean_daily_pnl_usd, 2),
                        "flatSharpe": round(rf.sharpe, 2),
                        "quoteSpreadMeanDailyUsd": round(rqs.mean_daily_pnl_usd, 2),
                        "quoteSpreadSharpe": round(rqs.sharpe, 2),
                        "displayedLiqMeanDailyUsd": round(rdl.mean_daily_pnl_usd, 2),
                        "displayedLiqSharpe": round(rdl.sharpe, 2),
                        "displayedLiqCappedTrades": rdl.displayed_liq_capped_trades,
                        "meanEntryCostBps": round(rdl.mean_entry_cost_bps, 2),
                        "meanExitCostBps": round(rdl.mean_exit_cost_bps, 2),
                    }
                )

        comparisons: list[dict[str, Any]] = []
        for pol in pol_list:
            cand = flat_results[pol.policy_id]
            min_loso: float | None = None
            cost_stress: dict[str, float] | None = None
            lat_stress: dict[str, float] | None = None
            if pol.policy_id in stress_ids:
                traded_syms = sorted(cand.symbol_pnl_usd.keys())
                loso_vals = [
                    replay_exit_challenger_portfolio(
                        v54_props,
                        eval_dates,
                        rth_bars,
                        mfn,
                        pol,
                        base_cfg,
                        flow_exhaustion_admitted=flow_adm,
                        enable_flow_exhaustion_gate=use_gates,
                        breadth_by_date_minute=breadth,
                        enable_breadth_gate=use_gates,
                        symbol_cum_vwap=sym_vwap,
                        opposite_signal_index=opp_index,
                        exclude_symbol=ex_s,
                        session_close_minutes_by_date=close_mins,
                    ).mean_daily_pnl_usd
                    for ex_s in traded_syms
                ]
                min_loso = min(loso_vals) if loso_vals else None
                cost_stress = {
                    str(int(bps)): replay_exit_challenger_portfolio(
                        v54_props,
                        eval_dates,
                        rth_bars,
                        mfn,
                        pol,
                        replace(base_cfg, slippage_bps_per_side=bps),
                        flow_exhaustion_admitted=flow_adm,
                        enable_flow_exhaustion_gate=use_gates,
                        breadth_by_date_minute=breadth,
                        enable_breadth_gate=use_gates,
                        symbol_cum_vwap=sym_vwap,
                        opposite_signal_index=opp_index,
                        session_close_minutes_by_date=close_mins,
                    ).mean_daily_pnl_usd
                    for bps in (2.0, 3.0, 5.0, 10.0)
                }
                lat_stress = {
                    str(lag): replay_exit_challenger_portfolio(
                        v54_props,
                        eval_dates,
                        rth_bars,
                        mfn,
                        pol,
                        replace(base_cfg, entry_delay_bars=lag),
                        flow_exhaustion_admitted=flow_adm,
                        enable_flow_exhaustion_gate=use_gates,
                        breadth_by_date_minute=breadth,
                        enable_breadth_gate=use_gates,
                        symbol_cum_vwap=sym_vwap,
                        opposite_signal_index=opp_index,
                        session_close_minutes_by_date=close_mins,
                    ).mean_daily_pnl_usd
                    for lag in (0, 1, 2)
                }
            comp = compare_against_incumbent(
                cand,
                inc_flat,
                eval_dates,
                min_loso_daily_usd=min_loso,
                cost_stress_daily_usd=cost_stress,
                latency_stress_daily_usd=lat_stress,
                quote_spread_delta_daily_usd=qs_deltas.get(pol.policy_id),
                displayed_liq_delta_daily_usd=dl_deltas.get(pol.policy_id),
            )
            if use_gates and comp["shadowDecision"] == "PROMOTE_SHADOW_READY":
                any_promoted = True
            comparisons.append(comp)

        cohorts_out[cohort_name] = {
            "evalDates": len(eval_dates),
            "hftQuoteDates": len(hft_eval_dates) if use_gates else 0,
            "incumbentSkipCounts": inc_flat.skip_counts,
            "comparisons": comparisons,
            **({"hftQuoteComparison": hft_comp} if hft_comp else {}),
        }

    # Built-in causality perturbation audit on real data (quote-spread mode).
    causality_audit = verify_exit_causality(
        v54_props,
        hft_eval_dates,
        rth_bars,
        base_mult_fn,
        incumbent_pol,
        ExitExecutionConfig.v6_envelope(starting_equity_usd=equity_usd, execution_mode="quote_spread_aware"),
        cutoff_minutes=(30, 60, 120),
        flow_exhaustion_admitted=flow_adm,
        enable_flow_exhaustion_gate=True,
        enable_breadth_gate=True,
        minute_quotes=minute_quotes,
        quote_covered_dates=quote_dates,
        session_close_minutes_by_date=close_mins,
    )

    live_rts = reconstruct_live_equity_round_trips(
        bundle_dir / "live-pg/fills_live.tsv.gz",
        bundle_dir / "live-pg/orders_live.tsv.gz",
    )
    live_fills_eval = evaluate_live_fills_vs_time_controls(live_rts, rth_bars)

    sip_transfer = evaluate_sip_orb30_exit_transfer(
        bundle_dir / "sip-multiyear/alpaca_sip_1m_rth_bayn21_20240102_20261125.tsv.gz",
        pol_list,
    )

    return {
        "schemaVersion": SCHEMA_VERSION,
        "equityUsd": equity_usd,
        "evalDates": len(eval_dates),
        "evalDateRange": [eval_dates[0], eval_dates[-1]] if eval_dates else [],
        "hftQuoteDates": len(hft_eval_dates),
        "hftQuoteDateRange": [hft_eval_dates[0], hft_eval_dates[-1]] if hft_eval_dates else [],
        "vaultDigests": vault_digests,
        "overallVerdict": "PROMOTE_SHADOW_READY" if any_promoted else "HOLD_INCUMBENT_1_5X",
        "causalityAudit": causality_audit,
        "cohorts": cohorts_out,
        "liveFillsVsTimeControls": live_fills_eval,
        "sipOrb30Transfer": sip_transfer,
        "note": (
            "Replayed Jev proposals and SIP ORB30 transfer metrics are offline modeled estimates, not actual fills."
        ),
    }


def main(argv: Sequence[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--bundle-dir", type=Path, required=True)
    parser.add_argument("--hft-dir", type=Path, required=True)
    parser.add_argument("--equity-usd", type=float, default=DEFAULT_CURRENT_CAPITAL_USD)
    parser.add_argument("--output-json", type=Path, required=True)
    parser.add_argument("--output-md", type=Path, required=True)
    args = parser.parse_args(argv)

    report = run_exit_challenger_study(args.bundle_dir, args.hft_dir, equity_usd=args.equity_usd)
    args.output_json.parent.mkdir(parents=True, exist_ok=True)
    args.output_md.parent.mkdir(parents=True, exist_ok=True)
    args.output_json.write_text(json.dumps(report, indent=2, sort_keys=True) + "\n", encoding="utf-8")
    args.output_md.write_text(_render_markdown_summary(report), encoding="utf-8")
    print(
        f"exit_challenger complete: verdict={report['overallVerdict']} "
        f"causality_passed={report['causalityAudit']['passed']} "
        f"json={args.output_json} md={args.output_md}"
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
