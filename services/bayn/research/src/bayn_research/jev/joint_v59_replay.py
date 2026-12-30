"""Independent end-to-end joint replay and falsification harness for Bayn Jev/Xenon v59.

Runs entry gates, entry execution/fill feasibility, sizing/allocation, v56/V7/#17765 portfolio
risk and bracket-risk checks, inline exits (STOP, MAX_HOLD, P2_EXIT, F3_W1B_DROP, WH_0bp,
MG_50_75_50, EPL_RAT_50_75_50), post-stop cooldown, and session reentry inside ONE strictly causal
chronological loop (no post-hoc overlays).

Panels are kept strictly separated:
  - Historical DEV:         DEV_SIP_5M_2016_2023, DEV_SIP_1M_2024_2025
  - Chronological Test/OOS: CHRON_SIP_1M_2026, CHRON_IEX_1M_2026, CHRON_HFT_5S_2026
  - Live PAPER Diagnostic:  DIAG_DEC21_24_1S, DIAG_DEC28_1S

All outputs stay private outside the checkout (default /tmp/joint*.{md,json,tsv}).
Research-only module: never modifies live protocol hashes, order submission, migrations, or cluster state.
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
from concurrent.futures import ProcessPoolExecutor
from dataclasses import asdict, dataclass, replace
from multiprocessing import get_context
from pathlib import Path
from typing import Any, Literal

import numpy as np

from bayn_research.jev import rolling_xenon_economics as rxe
from bayn_research.jev.compound_stack_w2 import resolve_session_close_minutes
from bayn_research.jev.executable_profit_lock_study import (
    DEFAULT_EPL_POLICY,
    QUANTITY_SCALE,
    ExecutableProfitLockPolicy,
    QuoteTracePoint,
    _iso_to_ms,
    _iso_to_ns,
    _verify_sha256sums,
    evaluate_executable_profit_lock,
)
from bayn_research.jev.hft_ofi_microstructure import (
    HftQuoteBucket5s,
    HftTradeBucket5s,
    _session_open_utc_ms,
)
from bayn_research.jev.iex_starvation_recovery import (
    DEFAULT_CONSOLIDATED_ADV_USD_M,
    EXCLUDED_SPARSE_IEX_SYMBOLS,
    MEGA_CAP_ADV_TIER_SYMBOLS,
    ShortLiquidityGateV2Observation,
    evaluate_short_liquidity_gate_v2,
)
from bayn_research.jev.jev_edge_study import (
    evaluate_mature_giveback_exit,
    evaluate_rolling_opportunity_gate,
    holm_bonferroni,
)
from bayn_research.jev.jev_metalabel_calibration import load_iex_bars
from bayn_research.jev.xenon_unseen_regime import (
    DEFAULT_XENON_V2D_POLICY,
    PRENOON_XENON_V2C_POLICY,
    XENON_CANDIDATE_SYMBOLS,
    XENON_SYMBOL_META,
    XenonBarInput,
    XenonIntradayCorePlanner,
    XenonOpenPosition,
    XenonPlannedEnterOrder,
    XenonPlannedExitOrder,
    XenonSessionData,
    XenonSessionStartInput,
    XenonSymbolMeta,
    _compute_session_end,
    _stop_bps_for_tag,
    build_xenon_sessions_from_rth_bars,
    load_sip_1m_pre2026_sessions,
)

SCHEMA_VERSION = "bayn.joint-v59-replay.v2"
REFERENCE_EQUITY_USD = 93_005.28
ESTIMATED_JEV_BILL_4D_USD = 0.012993
ESTIMATED_JEV_COST_PER_SESSION_USD = ESTIMATED_JEV_BILL_4D_USD / 4.0
COST_TIERS_BPS: tuple[float, ...] = (0.0, 2.0, 3.0, 5.0, 10.0)
HEADLINE_COST_BPS = 3.0
SHORT_COLLATERAL_RATIO = 1.5
DIRECTIONAL_TAGS: frozenset[str] = frozenset({"F1_DIR_SEMI", "F1_DIR_ETF", "P2_MID_SEMI", "P2_MID_ETF"})
OPENING_F1_F3_TAGS: frozenset[str] = frozenset(
    {
        "F1_MEGA_HEDGE",
        "F1_DIR_SEMI",
        "F1_DIR_ETF",
        "F3_W1A_L",
        "F3_W1A_S",
        "F3_W1B_ETF",
    }
)
META_TICKER_CUTOFF_DATE = "2022-06-09"
LOSO_SYMBOLS: tuple[str, ...] = ("NVDA", "SMH", "QQQ", "INTC", "AVGO")

# Exact v56PortfolioRiskPolicy + bayn.execution-risk-policy.v7 limits (unchanged approved risk)
V56_MAX_CONCURRENT_POSITIONS = 4
V56_MAX_GROSS_WEIGHT = 2.50
V56_MAX_NET_WEIGHT = 1.667
V56_MAX_PER_POSITION_WEIGHT = 1.50
V56_MAX_AGGREGATE_OPEN_RISK_BPS = 375.0
V56_MAX_SAME_DIR_PER_CLUSTER = 2
V56_HARD_HALT_DRAWDOWN_BPS = 400.0
V7_MAX_GROSS_USD = 232_264.0
V7_MAX_NET_USD = 154_873.0
V7_MAX_ORDER_USD = 139_358.0
V7_MAX_DAILY_LOSS_USD = 4_000.0
V7_MAX_DRAWDOWN_USD = 10_000.0
PROTECTIVE_STOP_LIMIT_SLIPPAGE_BPS = 20.0
GRACE_ANTI_CHASE_MAX_DRIFT_BPS = 25.0
MIN_ORDER_NOTIONAL_USD = 3_000.0

SYM_TO_IDX: dict[str, int] = {s: i for i, s in enumerate(XENON_CANDIDATE_SYMBOLS)}
META_BY_SYM: dict[str, XenonSymbolMeta] = {m.symbol: m for m in XENON_SYMBOL_META}
CLUSTER_BY_SYM: dict[str, str] = {m.symbol: m.cluster for m in XENON_SYMBOL_META}

DEFAULT_COMPOUND_VAULT = Path("/var/cache/agents-shared/bayn/jev-compound-v1")
DEFAULT_HFT_VAULT = Path("/var/cache/agents-shared/bayn/jev-hft-pack-v1")
DEFAULT_CURRENT_DIR = Path("/tmp/bayn-current")
DEFAULT_SESSION_DIR = Path("/tmp/bayn-session")
DEFAULT_CONFIRMED_DIR = Path("/tmp/bayn-confirmed")
DEFAULT_OUT_JSON = Path("/tmp/joint-metrics.json")
DEFAULT_OUT_MD = Path("/tmp/joint.md")
DEFAULT_OUT_PER_DATE = Path("/tmp/joint-per-date.tsv")

ALL_PANELS: tuple[str, ...] = (
    "DEV_SIP_5M_2016_2023",
    "DEV_SIP_1M_2024_2025",
    "CHRON_SIP_1M_2026",
    "CHRON_IEX_1M_2026",
    "CHRON_HFT_5S_2026",
    "DIAG_DEC21_24_1S",
    "DIAG_DEC28_1S",
    "DIAG_DEC28_CONFIRMED",
)

RollingGateKind = Literal["current", "retire_off", "strong_1x", "fixed_m180", "p2_single_leg", "custom"]
EntryExecutionKind = Literal["clamped_touch", "unclamped_10bp", "unclamped_10bp_wide_20bp"]
ExitPolicyKind = Literal["base", "wh_0bp", "mg_50_75_50", "wh_mg_50_75_50", "epl_50_75_50", "wh_epl_50_75_50"]
ReentryPolicyKind = Literal["off", "post_win_same_max2"]
SizingPolicyKind = Literal["xenon_waterfall", "alloc_edge_cash_qp", "alloc_edge_pure_qp", "rolling_signal_strength"]
ExtraSleeveKind = Literal["none", "ovid_a2"]
RiskAccountingKind = Literal["current_17765", "fixed_17776"]
OpeningFillPolicyKind = Literal["normal", "no_opening_fills"]

VALID_ROLLING_GATES: frozenset[str] = frozenset(
    {"current", "retire_off", "strong_1x", "fixed_m180", "p2_single_leg", "custom"}
)
VALID_ENTRY_EXECUTIONS: frozenset[str] = frozenset({"clamped_touch", "unclamped_10bp", "unclamped_10bp_wide_20bp"})
VALID_EXIT_POLICIES: frozenset[str] = frozenset(
    {"base", "wh_0bp", "mg_50_75_50", "wh_mg_50_75_50", "epl_50_75_50", "wh_epl_50_75_50"}
)
VALID_REENTRY_POLICIES: frozenset[str] = frozenset({"off", "post_win_same_max2"})
VALID_SIZING_POLICIES: frozenset[str] = frozenset(
    {"xenon_waterfall", "alloc_edge_cash_qp", "alloc_edge_pure_qp", "rolling_signal_strength"}
)
VALID_EXTRA_SLEEVES: frozenset[str] = frozenset({"none", "ovid_a2"})
VALID_RISK_ACCOUNTING_FIXES: frozenset[str] = frozenset({"current_17765", "fixed_17776"})
VALID_OPENING_FILL_POLICIES: frozenset[str] = frozenset({"normal", "no_opening_fills"})
_CONTENDER_SPEC_ALLOWED_KEYS: frozenset[str] = frozenset(
    {
        "id",
        "description",
        "rolling_gate",
        "rollingGate",
        "entry_execution",
        "entryExecution",
        "exit_policy",
        "exitPolicy",
        "reentry_policy",
        "reentryPolicy",
        "sizing_policy",
        "sizingPolicy",
        "extra_sleeves",
        "extraSleeves",
        "risk_accounting_fix",
        "riskAccountingFix",
        "opening_fill_policy",
        "openingFillPolicy",
        "confirm_grace_move",
        "confirmGraceMove",
        "custom_max_p2_baskets",
        "customMaxP2Baskets",
        "custom_min_rq_bps",
        "customMinRqBps",
        "custom_min_vol_ratio",
        "customMinVolRatio",
        "custom_max_signal_minute",
        "customMaxSignalMinute",
        "simultaneous_batch",
        "simultaneousBatch",
        "p2_single_leg",
        "p2SingleLeg",
        "bp_multiplier",
        "bpMultiplier",
        "source",
    }
)


def _is_opening_f1_f3_entry(sleeve: str, tag: str) -> bool:
    return sleeve == "OPENING" and (tag in OPENING_F1_F3_TAGS or tag.startswith(("F1_", "F3_")))


@dataclass(frozen=True)
class RollingConfirmationDecision:
    """Deterministic admission and cost-aware score output."""

    admitted: bool
    rejection_reason: str | None
    net_score_bps: float
    expected_edge_bps: float
    cost_hurdle_bps: float
    required_abs_rq_bps: float | None
    grace_persistence_ratio: float | None
    is_grace: bool


@dataclass(frozen=True)
class JointRollingHookContext:
    """Minimal context passed from a replay loop to a RollingConfirmationHook."""

    session: XenonSessionData
    decision_minute: int
    origin_minute: int
    order: XenonPlannedEnterOrder | None
    completed_p2_baskets: int  # Distinct filled origins other than the current basket.
    admitted_p2_legs: int
    admitted_p2_entry_notional_usd: float
    benchmark_atr10_bps: float | None
    planned_leg_notional_override_usd: float | None = None


@dataclass(frozen=True)
class RollingConfirmationHook:
    evaluate: Callable[[JointRollingHookContext], RollingConfirmationDecision]
    max_rolling_entry_notional_usd: float | None


@dataclass(frozen=True)
class ContenderSpec:
    """JSON-serializable contender specification for joint replay."""

    id: str
    description: str
    rolling_gate: RollingGateKind = "current"
    entry_execution: EntryExecutionKind = "clamped_touch"
    exit_policy: ExitPolicyKind = "base"
    reentry_policy: ReentryPolicyKind = "off"
    sizing_policy: SizingPolicyKind = "xenon_waterfall"
    extra_sleeves: ExtraSleeveKind = "none"
    risk_accounting_fix: RiskAccountingKind = "current_17765"
    # Optional custom rolling-gate overrides (used when rolling_gate == "custom")
    custom_max_p2_baskets: int | None = None
    custom_min_rq_bps: float | None = None
    custom_min_vol_ratio: float | None = None
    custom_max_signal_minute: int | None = None
    # Execution cadence toggle (False = production sequential 1-order/min + grace=2)
    simultaneous_batch: bool = False
    p2_single_leg: bool = False
    # Buying-power multiple on equity (live Account #1 Reg-T DTBP is 4.0x; 1.0x = strict cash comparator)
    bp_multiplier: float = 4.0
    # Custom source reference (e.g. main, PR #17769, #17782, operator)
    source: str = "builtin"
    # Explicit opt-in stress policy suppressing F1/F3 OPENING fills only
    opening_fill_policy: OpeningFillPolicyKind = "normal"
    # Opt in to the delayed entry rule shipped after the frozen baseline.
    confirm_grace_move: bool = False

    def __post_init__(self) -> None:
        if not isinstance(self.id, str) or not self.id.strip() or self.id != self.id.strip():
            raise ValueError(f"Invalid ContenderSpec id={self.id!r}; expected non-empty stripped string")
        if not isinstance(self.description, str):
            raise ValueError(f"Invalid description={self.description!r}; expected str")
        if not isinstance(self.source, str):
            raise ValueError(f"Invalid source={self.source!r}; expected str")

        for field_name, value, valid in (
            ("rolling_gate", self.rolling_gate, VALID_ROLLING_GATES),
            ("entry_execution", self.entry_execution, VALID_ENTRY_EXECUTIONS),
            ("exit_policy", self.exit_policy, VALID_EXIT_POLICIES),
            ("reentry_policy", self.reentry_policy, VALID_REENTRY_POLICIES),
            ("sizing_policy", self.sizing_policy, VALID_SIZING_POLICIES),
            ("extra_sleeves", self.extra_sleeves, VALID_EXTRA_SLEEVES),
            ("risk_accounting_fix", self.risk_accounting_fix, VALID_RISK_ACCOUNTING_FIXES),
            ("opening_fill_policy", self.opening_fill_policy, VALID_OPENING_FILL_POLICIES),
        ):
            if not isinstance(value, str) or value not in valid:
                raise ValueError(f"Invalid {field_name}={value!r}; expected one of {sorted(valid)}")

        if not isinstance(self.simultaneous_batch, bool):
            raise ValueError(f"Invalid simultaneous_batch={self.simultaneous_batch!r}; expected bool")
        if not isinstance(self.p2_single_leg, bool):
            raise ValueError(f"Invalid p2_single_leg={self.p2_single_leg!r}; expected bool")
        if not isinstance(self.confirm_grace_move, bool):
            raise ValueError(f"Invalid confirm_grace_move={self.confirm_grace_move!r}; expected bool")
        if (
            isinstance(self.bp_multiplier, bool)
            or not isinstance(self.bp_multiplier, (int, float))
            or not math.isfinite(self.bp_multiplier)
            or self.bp_multiplier <= 0.0
        ):
            raise ValueError(f"Invalid bp_multiplier={self.bp_multiplier!r}; expected finite number > 0")

        for int_field, int_val in (
            ("custom_max_p2_baskets", self.custom_max_p2_baskets),
            ("custom_max_signal_minute", self.custom_max_signal_minute),
        ):
            if int_val is not None and (isinstance(int_val, bool) or not isinstance(int_val, int) or int_val < 0):
                raise ValueError(f"Invalid {int_field}={int_val!r}; expected non-negative int or None")

        for num_field, num_val in (
            ("custom_min_rq_bps", self.custom_min_rq_bps),
            ("custom_min_vol_ratio", self.custom_min_vol_ratio),
        ):
            if num_val is not None and (
                isinstance(num_val, bool)
                or not isinstance(num_val, (int, float))
                or not math.isfinite(num_val)
                or num_val < 0.0
            ):
                raise ValueError(f"Invalid {num_field}={num_val!r}; expected finite non-negative number or None")

        if (
            self.opening_fill_policy != "normal"
            or self.confirm_grace_move
            or self.sizing_policy == "rolling_signal_strength"
        ) and self.id in PINNED_BUILTIN_CONTENDER_IDS:
            raise ValueError(f"Contender id {self.id!r} is reserved for pinned builtin contenders")

    @staticmethod
    def from_dict(data: Mapping[str, Any]) -> ContenderSpec:
        if not isinstance(data, Mapping):
            raise ValueError(f"Expected Mapping for ContenderSpec, got {type(data).__name__}")
        unknown = sorted(k for k in data if k not in _CONTENDER_SPEC_ALLOWED_KEYS)
        if unknown:
            raise ValueError(f"Unknown ContenderSpec keys: {unknown}")

        def _get_field(snake: str, camel: str, default: Any = None) -> Any:
            has_snake = snake in data
            has_camel = camel in data
            if has_snake and has_camel:
                raise ValueError(f"Conflicting ContenderSpec keys: {snake!r} and {camel!r}")
            if has_snake:
                return data[snake]
            if has_camel:
                return data[camel]
            return default

        if "id" not in data:
            raise ValueError("Missing required ContenderSpec key: 'id'")
        raw_id = data["id"]
        if not isinstance(raw_id, str):
            raise ValueError(f"Invalid ContenderSpec id={raw_id!r}; expected str")

        raw_desc = data.get("description", raw_id)
        if not isinstance(raw_desc, str):
            raise ValueError(f"Invalid description={raw_desc!r}; expected str")
        raw_source = data.get("source", "external")
        if not isinstance(raw_source, str):
            raise ValueError(f"Invalid source={raw_source!r}; expected str")

        raw_sim = _get_field("simultaneous_batch", "simultaneousBatch", False)
        if not isinstance(raw_sim, bool):
            raise ValueError(f"Invalid simultaneous_batch={raw_sim!r}; expected bool")
        raw_single = _get_field("p2_single_leg", "p2SingleLeg", False)
        if not isinstance(raw_single, bool):
            raise ValueError(f"Invalid p2_single_leg={raw_single!r}; expected bool")
        raw_bp = _get_field("bp_multiplier", "bpMultiplier", 4.0)
        if isinstance(raw_bp, bool) or not isinstance(raw_bp, (int, float)):
            raise ValueError(f"Invalid bp_multiplier={raw_bp!r}; expected finite number > 0")

        return ContenderSpec(
            id=raw_id,
            description=raw_desc,
            rolling_gate=_get_field("rolling_gate", "rollingGate", "current"),
            entry_execution=_get_field("entry_execution", "entryExecution", "clamped_touch"),
            exit_policy=_get_field("exit_policy", "exitPolicy", "base"),
            reentry_policy=_get_field("reentry_policy", "reentryPolicy", "off"),
            sizing_policy=_get_field("sizing_policy", "sizingPolicy", "xenon_waterfall"),
            extra_sleeves=_get_field("extra_sleeves", "extraSleeves", "none"),
            risk_accounting_fix=_get_field("risk_accounting_fix", "riskAccountingFix", "current_17765"),
            custom_max_p2_baskets=_get_field("custom_max_p2_baskets", "customMaxP2Baskets", None),
            custom_min_rq_bps=_get_field("custom_min_rq_bps", "customMinRqBps", None),
            custom_min_vol_ratio=_get_field("custom_min_vol_ratio", "customMinVolRatio", None),
            custom_max_signal_minute=_get_field("custom_max_signal_minute", "customMaxSignalMinute", None),
            simultaneous_batch=raw_sim,
            p2_single_leg=raw_single,
            bp_multiplier=float(raw_bp),
            source=raw_source,
            opening_fill_policy=_get_field("opening_fill_policy", "openingFillPolicy", "normal"),
            confirm_grace_move=_get_field("confirm_grace_move", "confirmGraceMove", False),
        )


def builtin_contenders() -> list[ContenderSpec]:
    """Frozen baseline, isolated main levers, open-PR contenders, and joint stacks."""
    return [
        # Baseline (production parity: 4x Reg-T DTBP capped by v56/V7/#17765)
        ContenderSpec(
            id="B0_V59_LIVE",
            description="Frozen v59: rolling P2, clamped touch, base exits, seq 1-ord/m grace=2, 4x DTBP",
            rolling_gate="current",
            entry_execution="clamped_touch",
            exit_policy="base",
            reentry_policy="off",
            sizing_policy="xenon_waterfall",
            bp_multiplier=4.0,
            source="main (deployed c6311bfd / v59)",
        ),
        ContenderSpec(
            id="B0_CASH_1X",
            description="Strict 1x cash + 1.5x short collateral comparator (zero Reg-T DTBP)",
            rolling_gate="current",
            entry_execution="clamped_touch",
            exit_policy="base",
            bp_multiplier=1.0,
            source="reference bound (1x cash)",
        ),
        ContenderSpec(
            id="B0_SIM_UPPER",
            description="v59 reference with simultaneous multi-leg entry (upper-bound comparator only)",
            rolling_gate="current",
            entry_execution="clamped_touch",
            exit_policy="base",
            simultaneous_batch=True,
            bp_multiplier=4.0,
            source="reference bound",
        ),
        # Isolated levers already on main
        ContenderSpec(
            id="L1_RETIRE_P2",
            description="Retire rolling P2_MID (v2c_prenoon opening only)",
            rolling_gate="retire_off",
            source="main (#17769 retireRollingV59OpportunityGatePolicy)",
        ),
        ContenderSpec(
            id="L1_STRONG_P2",
            description="Strong rolling P2 gate: max 1 basket, m<=240, |rq|>=max(30, 0.25*ATR10)",
            rolling_gate="strong_1x",
            source="main (#17769 strongRollingV59OpportunityGatePolicy)",
        ),
        ContenderSpec(
            id="L1_FIXED_P2",
            description="Fixed single P2_MID window at m=180 (non-rolling)",
            rolling_gate="fixed_m180",
            source="main (v2d_2phase fixed)",
        ),
        ContenderSpec(
            id="L1_P2_SINGLE_LEG",
            description="Rolling P2 capped to 1 unhedged leg per window",
            rolling_gate="p2_single_leg",
            p2_single_leg=True,
            source="main (v59P2SingleLegSelectionPolicy)",
        ),
        ContenderSpec(
            id="L2_UNCLAMP_10BP",
            description="Unclamped tight-quote entry keeping full 10bp offset across dispatch latency",
            entry_execution="unclamped_10bp",
            source="main (#17782 v59MarketableTightTradeAnchoredEntryPolicy)",
        ),
        ContenderSpec(
            id="L3_WH",
            description="Directional winner-hold extension to flatten if profitable at time exit",
            exit_policy="wh_0bp",
            source="main (xenonDirectionalWinnerHoldPolicy)",
        ),
        ContenderSpec(
            id="L3_MG50",
            description="Mature giveback bar exit (50bp arm, 75m min hold, 50% giveback)",
            exit_policy="mg_50_75_50",
            source="main (#17769 xenonMatureGivebackPolicy)",
        ),
        ContenderSpec(
            id="L3_EPL50",
            description="Spread-guarded sustained-peak executable profit-lock stop (50bp/75m/50%)",
            exit_policy="epl_50_75_50",
            source="main (#17780 xenonExecutableProfitLockPolicy)",
        ),
        ContenderSpec(
            id="L4_REENTRY",
            description="Post-win same-side max-2 session reentry gate",
            reentry_policy="post_win_same_max2",
            source="main (defaultSessionReentryPolicy)",
        ),
        # Open PR contenders
        ContenderSpec(
            id="PR17781_ALLOC_M3",
            description="AllocEdge Cash-as-Option-0 QP marginal allocation (shadow PR #17781)",
            sizing_policy="alloc_edge_cash_qp",
            source="PR #17781 (codex/bayn5-1228-allocedge)",
        ),
        ContenderSpec(
            id="PR17779_OVID_A2",
            description="OVID A2 opening sleeve added to v59 baseline inside V7 caps",
            extra_sleeves="ovid_a2",
            source="PR #17779 (codex/bayn5-1228-universeedge)",
        ),
        ContenderSpec(
            id="PR17776_RISKFIX",
            description="Bracket-risk accounting fix: max(dayStartEquity, lastEquity) anchor",
            risk_accounting_fix="fixed_17776",
            source="PR #17776 (codex/bayn5-1228-riskproof)",
        ),
        # Joint stacks (explicit interaction measurement)
        ContenderSpec(
            id="J1_STRONG_UNCLAMP",
            description="Strong rolling P2 + unclamped tight-quote 10bp entry",
            rolling_gate="strong_1x",
            entry_execution="unclamped_10bp",
            source="joint (#17769 + #17782)",
        ),
        ContenderSpec(
            id="J2_RETIRE_UNCLAMP",
            description="Retire rolling P2 + unclamped tight-quote 10bp entry",
            rolling_gate="retire_off",
            entry_execution="unclamped_10bp",
            source="joint (#17769 retire + #17782)",
        ),
        ContenderSpec(
            id="J3_RETIRE_UNCLAMP_EPL",
            description="Retire rolling P2 + unclamped 10bp + EPL50",
            rolling_gate="retire_off",
            entry_execution="unclamped_10bp",
            exit_policy="epl_50_75_50",
            source="joint (#17769 + #17782 + #17780)",
        ),
        ContenderSpec(
            id="J4_STRONG_UNCLAMP_EPL",
            description="Strong rolling P2 + unclamped 10bp + EPL50",
            rolling_gate="strong_1x",
            entry_execution="unclamped_10bp",
            exit_policy="epl_50_75_50",
            source="joint (#17769 + #17782 + #17780)",
        ),
        ContenderSpec(
            id="J5_RETIRE_UNCLAMP_WH_MG",
            description="Retire rolling P2 + unclamped 10bp + WH + MG50",
            rolling_gate="retire_off",
            entry_execution="unclamped_10bp",
            exit_policy="wh_mg_50_75_50",
            source="joint (#17769 + #17782)",
        ),
        ContenderSpec(
            id="J6_RETIRE_OVID_UNCLAMP",
            description="Retire rolling P2 + OVID A2 + unclamped 10bp (within unchanged V7 caps)",
            rolling_gate="retire_off",
            entry_execution="unclamped_10bp",
            extra_sleeves="ovid_a2",
            source="joint (#17769 + #17779 + #17782)",
        ),
        ContenderSpec(
            id="J7_ALLOC_M3_RETIRE_UNCLAMP",
            description="AllocEdge M3 QP + retire rolling P2 + unclamped 10bp",
            rolling_gate="retire_off",
            entry_execution="unclamped_10bp",
            sizing_policy="alloc_edge_cash_qp",
            source="joint (#17781 + #17769 + #17782)",
        ),
        ContenderSpec(
            id="J8_FULL_STACK_STRONG",
            description="Strong rolling P2 + unclamped 10bp + EPL50 + reentry + riskfix",
            rolling_gate="strong_1x",
            entry_execution="unclamped_10bp",
            exit_policy="epl_50_75_50",
            reentry_policy="post_win_same_max2",
            risk_accounting_fix="fixed_17776",
            source="joint (#17769 + #17782 + #17780 + reentry + #17776)",
        ),
        ContenderSpec(
            id="J9_FULL_STACK_RETIRE_OVID_EPL",
            description="Retire rolling P2 + OVID A2 + unclamped 10bp + EPL50 + riskfix",
            rolling_gate="retire_off",
            entry_execution="unclamped_10bp",
            exit_policy="epl_50_75_50",
            extra_sleeves="ovid_a2",
            risk_accounting_fix="fixed_17776",
            source="joint (#17769 + #17779 + #17782 + #17780 + #17776)",
        ),
        ContenderSpec(
            id="J10_RETIRE_UNCLAMP_WH",
            description="Retire rolling P2 + unclamped 10bp + directional WH (no MG50)",
            rolling_gate="retire_off",
            entry_execution="unclamped_10bp",
            exit_policy="wh_0bp",
            source="joint (#17769 retire + #17782 + WH)",
        ),
        ContenderSpec(
            id="J11_STRONG_UNCLAMP_WH",
            description="Strong rolling P2 + unclamped 10bp + directional WH (no MG50)",
            rolling_gate="strong_1x",
            entry_execution="unclamped_10bp",
            exit_policy="wh_0bp",
            source="joint (#17769 strong + #17782 + WH)",
        ),
        ContenderSpec(
            id="J12_STRONG_UNCLAMP_WH_MG",
            description="Strong rolling P2 + unclamped 10bp + directional WH + MG50",
            rolling_gate="strong_1x",
            entry_execution="unclamped_10bp",
            exit_policy="wh_mg_50_75_50",
            source="joint (#17769 strong + #17782 + WH + MG50)",
        ),
        ContenderSpec(
            id="PR17789_EXEC_T10_W20",
            description="Unclamped 10bp tight + 20bp wide active-tape limit offset (PR #17789)",
            entry_execution="unclamped_10bp_wide_20bp",
            source="PR #17789 (codex/bayn3-1229-execution)",
        ),
        ContenderSpec(
            id="J13_RETIRE_PR17789_WH",
            description="Retire rolling P2 + PR #17789 (t10/w20) + directional WH",
            rolling_gate="retire_off",
            entry_execution="unclamped_10bp_wide_20bp",
            exit_policy="wh_0bp",
            source="joint (#17769 retire + #17789 + WH)",
        ),
        ContenderSpec(
            id="J14_RETIRE_PR17789_WH_MG",
            description="Retire rolling P2 + PR #17789 (t10/w20) + directional WH + MG50",
            rolling_gate="retire_off",
            entry_execution="unclamped_10bp_wide_20bp",
            exit_policy="wh_mg_50_75_50",
            source="joint (#17769 retire + #17789 + WH + MG50)",
        ),
        ContenderSpec(
            id="J15_STRONG_PR17789",
            description="Strong rolling P2 + PR #17789 (t10/w20)",
            rolling_gate="strong_1x",
            entry_execution="unclamped_10bp_wide_20bp",
            source="joint (#17769 strong + #17789)",
        ),
    ]


PINNED_BUILTIN_CONTENDER_IDS: frozenset[str] = frozenset(c.id for c in builtin_contenders())


def load_contenders(path_arg: str | None) -> list[ContenderSpec]:
    if path_arg is None:
        return builtin_contenders()
    p = Path(path_arg)
    specs: list[ContenderSpec] = []
    if p.is_dir():
        for fp in sorted(p.glob("*.json")):
            raw = json.loads(fp.read_text("utf-8"))
            if isinstance(raw, list):
                specs.extend(ContenderSpec.from_dict(item) for item in raw)
            else:
                specs.append(ContenderSpec.from_dict(raw))
    elif p.is_file():
        raw = json.loads(p.read_text("utf-8"))
        if isinstance(raw, list):
            specs.extend(ContenderSpec.from_dict(item) for item in raw)
        else:
            specs.append(ContenderSpec.from_dict(raw))
    else:
        raise FileNotFoundError(f"Contenders path not found: {p}")
    _validate_contenders(specs)
    return specs


def _validate_contenders(specs: Sequence[ContenderSpec]) -> None:
    if not specs:
        raise ValueError("At least one contender is required")
    pinned = {c.id: c for c in builtin_contenders()}
    seen: set[str] = set()
    for spec in specs:
        if spec.id in seen:
            raise ValueError(f"Duplicate ContenderSpec id: {spec.id!r}")
        seen.add(spec.id)
        reference = pinned.get(spec.id)
        if reference and spec != replace(reference, description=spec.description, source=spec.source):
            raise ValueError(f"Cannot change the policy of pinned contender {spec.id!r}")


def _validate_hft_latency(latency_ms: int) -> None:
    if isinstance(latency_ms, bool) or not isinstance(latency_ms, int) or latency_ms < 0:
        raise ValueError("HFT latency must be a non-negative integer in milliseconds")


# ---------------------------------------------------------------------------
# Exact integer helpers for pricing, EPL, and AllocEdge M3 QP
# ---------------------------------------------------------------------------


def _quantize_price(price: float, side: Literal["LONG", "SHORT"], direction: Literal["DOWN", "UP"]) -> float:
    _ = side
    if not math.isfinite(price) or price <= 0.0:
        return 0.0
    inc = 0.01 if price >= 1.0 else 0.0001
    if direction == "DOWN":
        return math.floor(price / inc + 1e-12) * inc
    return math.ceil(price / inc - 1e-12) * inc


def _stop_limit_price(stop_px: float, side: Literal["LONG", "SHORT"]) -> float:
    slip = PROTECTIVE_STOP_LIMIT_SLIPPAGE_BPS / 10_000.0
    if side == "LONG":
        return _quantize_price(stop_px * (1.0 - slip), side, "DOWN")
    return _quantize_price(stop_px * (1.0 + slip), side, "UP")


def _entry_limit_price(
    anchor_px: float,
    side: Literal["LONG", "SHORT"],
    offset_bps: float = rxe.HFT_ENTRY_LIMIT_OFFSET_BPS,
) -> float:
    off = offset_bps / 10_000.0
    if side == "LONG":
        return _quantize_price(anchor_px * (1.0 + off), side, "DOWN")
    return _quantize_price(anchor_px * (1.0 - off), side, "UP")


def _causal_shrunk_cov(
    hist_closes: Sequence[Sequence[float]],
    hist_ranges: Sequence[Sequence[float]],
    symbols: Sequence[str],
    *,
    shrinkage: float = 0.25,
    atr_floor_bps: float = 50.0,
) -> tuple[np.ndarray, np.ndarray]:
    k = len(symbols)
    if k == 0:
        return np.zeros((0, 0), dtype=float), np.zeros(0, dtype=float)
    idxs = [SYM_TO_IDX[s] for s in symbols]
    atrs: list[float] = []
    for idx in idxs:
        vals = [
            float(row[idx])
            for row in hist_ranges[-10:]
            if idx < len(row) and math.isfinite(float(row[idx])) and float(row[idx]) > 20.0
        ]
        atr_bps = float(np.median(vals)) if vals else 240.0
        atrs.append(max(atr_bps, atr_floor_bps) / 10_000.0)
    atr_vec = np.array(atrs, dtype=float)
    tail = hist_closes[-20:]
    rets = np.empty((0, k), dtype=float)
    if len(tail) >= 6 and all(max(idxs) < len(r) for r in tail):
        arr = np.array([[float(r[idx]) for idx in idxs] for r in tail], dtype=float)
        with np.errstate(divide="ignore", invalid="ignore"):
            raw = np.diff(arr, axis=0) / np.maximum(arr[:-1], 1e-6)
        ok = np.all(np.isfinite(raw), axis=1) & np.all(arr[:-1] > 0.0, axis=1)
        rets = raw[ok]
    if len(rets) >= 5:
        sc = np.cov(rets, rowvar=False, ddof=1)
        if k == 1:
            sc = np.array([[float(sc)]], dtype=float)
        stds = np.sqrt(np.maximum(np.diag(sc), 1e-12))
        corr = np.clip(np.where(np.isfinite(sc / np.outer(stds, stds)), sc / np.outer(stds, stds), 0.0), -0.98, 0.98)
        np.fill_diagonal(corr, 1.0)
        corr = 0.5 * (corr + corr.T)
        corr_s = (1.0 - shrinkage) * corr + shrinkage * np.eye(k, dtype=float)
        cov = np.outer(atr_vec, atr_vec) * corr_s
    else:
        cov = np.diag(atr_vec**2)
    cov = 0.5 * (cov + cov.T)
    eigvals, eigvecs = np.linalg.eigh(cov)
    if float(np.min(eigvals)) < 1e-10:
        cov = (eigvecs * np.maximum(eigvals, 1e-10)) @ eigvecs.T
        cov = 0.5 * (cov + cov.T)
    return cov, atr_vec


def _project_weighted_box_simplex(v: np.ndarray, weights: np.ndarray, upper: np.ndarray, budget: float) -> np.ndarray:
    w = np.clip(v, 0.0, upper)
    if float(weights @ w) <= budget + 1e-12:
        return w
    pos = weights > 0.0
    if not np.any(pos):
        return np.zeros_like(v)
    lo = 0.0
    hi = max(0.0, float(np.max(v[pos] / weights[pos])))
    while float(weights @ np.clip(v - hi * weights, 0.0, upper)) > budget and hi < 1e18:
        hi = hi * 2.0 if hi > 0.0 else 1.0
    for _ in range(60):
        mid = 0.5 * (lo + hi)
        if float(weights @ np.clip(v - mid * weights, 0.0, upper)) > budget:
            lo = mid
        else:
            hi = mid
    return np.clip(v - hi * weights, 0.0, upper)


def _alloc_edge_qp_notionals(
    orders: Sequence[XenonPlannedEnterOrder],
    hist_closes: Sequence[Sequence[float]],
    hist_ranges: Sequence[Sequence[float]],
    *,
    budget_usd: float,
    max_risk_usd: float,
    cash_hurdle: bool,
) -> list[float]:
    """Faithful AllocEdge QP sizing matching PR #17781 (`alloc_edge_study.py`)."""
    k = len(orders)
    if k == 0 or budget_usd <= 0.0:
        return [0.0] * k
    syms = [o.symbol for o in orders]
    sides = np.array([1.0 if o.side == "LONG" else -1.0 for o in orders], dtype=float)
    caps = np.array([max(0.0, o.notional_usd) for o in orders], dtype=float)
    bw = np.array([1.0 if o.side == "LONG" else SHORT_COLLATERAL_RATIO for o in orders], dtype=float)
    stop_fracs = np.array([_stop_bps_for_tag(DEFAULT_XENON_V2D_POLICY, o.tag) / 10_000.0 for o in orders], dtype=float)
    cov, atr_vec = _causal_shrunk_cov(hist_closes, hist_ranges, syms)
    signed_cov = np.outer(sides, sides) * cov
    signed_cov = 0.5 * (signed_cov + signed_cov.T)
    mu_raw = 0.35 * atr_vec
    if cash_hurdle:
        rt_cost = np.array(
            [2.0 * (META_BY_SYM[s].base_half_spread_bps + 2.0) / 10_000.0 for s in syms],
            dtype=float,
        )
        mu_net = mu_raw - rt_cost
        gamma = 12.0
    else:
        mu_net = mu_raw
        gamma = 18.0
    active = (mu_net > 0.0) & (caps >= MIN_ORDER_NOTIONAL_USD)
    if not np.any(active):
        return [0.0] * k
    idxs = np.flatnonzero(active)
    scale = max(budget_usd, 1.0)
    mu_s = mu_net[idxs]
    sig_s = 0.5 * (signed_cov[np.ix_(idxs, idxs)] + signed_cov[np.ix_(idxs, idxs)].T)
    cap_u = caps[idxs] / scale
    bw_s = bw[idxs]
    sf_s = np.maximum(stop_fracs[idxs], 0.0)
    lim_r = max(0.0, max_risk_usd / scale)
    eig_max = float(np.max(np.linalg.eigvalsh(sig_s)))
    step = 0.85 / max(eig_max * gamma, 1e-9)
    w = np.zeros(len(idxs), dtype=float)
    for _ in range(400):
        z = w + step * (mu_s - gamma * (sig_s @ w))
        for _dyk in range(12):
            z = _project_weighted_box_simplex(z, bw_s, cap_u, 1.0)
            dot = float(sf_s @ z)
            if dot > lim_r + 1e-12 and float(sf_s @ sf_s) > 1e-24:
                z = z - ((dot - lim_r) / float(sf_s @ sf_s)) * sf_s
        w_next = _project_weighted_box_simplex(z, bw_s, cap_u, 1.0)
        if float(np.max(np.abs(w_next - w))) < 1e-9:
            w = w_next
            break
        w = w_next
    w = np.clip(w, 0.0, cap_u)
    if float(bw_s @ w) > 1.0:
        w = w / float(bw_s @ w)
    if float(sf_s @ w) > lim_r > 0.0:
        w = w * (lim_r / float(sf_s @ w))
    out = [0.0] * k
    for j, idx in enumerate(idxs):
        val = float(w[j] * scale)
        out[int(idx)] = val if val >= MIN_ORDER_NOTIONAL_USD else 0.0
    return out


# ---------------------------------------------------------------------------
# OVID A2 extra-sleeve causal tracker (matching PR #17779)
# ---------------------------------------------------------------------------


class _OvidHistoryTracker:
    """Strictly causal trailing history for OVID A2 (`A2_OVID_CAND17_C0_Z125_STP250`)."""

    def __init__(self, symbols: Sequence[str]) -> None:
        self.symbols = tuple(symbols)
        self.prev_open: dict[str, float] = {}
        self.prev_close: dict[str, float] = {}
        self.ranges: dict[str, list[float]] = {s: [] for s in self.symbols}
        self.on_rets: dict[str, list[float]] = {s: [] for s in self.symbols}
        self.id_rets: dict[str, list[float]] = {s: [] for s in self.symbols}

    def plan_entries(
        self,
        sess: XenonSessionData,
        equity_usd: float,
    ) -> list[XenonPlannedEnterOrder]:
        if equity_usd <= 0.0:
            return []
        flatten_m = max(5, sess.total_minutes - 5)
        hold_m = max(1, flatten_m - 6)
        scored: list[tuple[float, str, Literal["LONG", "SHORT"], float, float, float]] = []
        for sym in self.symbols:
            if sym == "META" and sess.date < META_TICKER_CUTOFF_DATE:
                continue
            po = self.prev_open.get(sym)
            pc = self.prev_close.get(sym)
            b0 = sess.bars_by_sym.get(sym, {}).get(0)
            b5 = sess.bars_by_sym.get(sym, {}).get(5)
            if po is None or pc is None or po <= 0.0 or pc <= 0.0:
                continue
            if not rxe._is_valid_minute_bar(b0) or not rxe._is_valid_minute_bar(b5):
                continue
            r_hist = self.ranges[sym][-14:]
            if len(r_hist) < 5:
                continue
            atr14 = float(np.mean(r_hist))
            if atr14 <= 0.002:
                continue
            on_ret = b0.close / pc - 1.0
            id_ret = pc / po - 1.0
            div = (on_ret - id_ret) / atr14
            if abs(div) < 1.25:
                continue
            side: Literal["LONG", "SHORT"] = "LONG" if div > 0.0 else "SHORT"
            stop_px = round(b5.close * (1.0 - (1.0 if side == "LONG" else -1.0) * 0.025), 4)
            scored.append((abs(div), sym, side, b5.close, stop_px, atr14))
        scored.sort(key=lambda x: (-x[0], x[1]))
        orders: list[XenonPlannedEnterOrder] = []
        cluster_counts: Counter[tuple[str, str]] = Counter()
        for _, sym, side, _ref_px, stop_px, _atr in scored:
            if len(orders) >= V56_MAX_CONCURRENT_POSITIONS:
                break
            cl = CLUSTER_BY_SYM.get(sym, "OTHER")
            if cluster_counts[(cl, side)] >= V56_MAX_SAME_DIR_PER_CLUSTER:
                continue
            cluster_counts[(cl, side)] += 1
            # Size to 167bp risk budget / 250bp stop = 0.668x equity, capped at V7 limits.
            raw_notional = min(equity_usd * 0.0167 / 0.025, V7_MAX_ORDER_USD)
            if raw_notional < MIN_ORDER_NOTIONAL_USD:
                continue
            orders.append(
                XenonPlannedEnterOrder(
                    symbol=sym,
                    side=side,
                    notional_usd=raw_notional,
                    stop_price=stop_px,
                    max_hold_minutes=hold_m,
                    tag="OVID_A2",
                )
            )
        return orders

    def on_session_end(self, sess: XenonSessionData) -> None:
        for sym in self.symbols:
            if sym == "META" and sess.date < META_TICKER_CUTOFF_DATE:
                continue
            bmap = sess.bars_by_sym.get(sym, {})
            if not bmap:
                continue
            mins = sorted(bmap.keys())
            first = bmap[mins[0]]
            last = bmap[mins[-1]]
            if not (rxe._is_valid_minute_bar(first) and rxe._is_valid_minute_bar(last)):
                continue
            hi = max(b.high for b in bmap.values() if rxe._is_valid_minute_bar(b))
            lo = min(b.low for b in bmap.values() if rxe._is_valid_minute_bar(b))
            prev_c = self.prev_close.get(sym)
            tr = (
                (hi - lo) / max(prev_c, 1e-6)
                if prev_c is not None and prev_c > 0
                else (hi - lo) / max(first.open, 1e-6)
            )
            self.ranges[sym].append(max(0.0, tr))
            if prev_c is not None and prev_c > 0:
                self.on_rets[sym].append(first.open / prev_c - 1.0)
            self.id_rets[sym].append(last.close / max(first.open, 1e-6) - 1.0)
            self.prev_open[sym] = first.open
            self.prev_close[sym] = last.close


# ---------------------------------------------------------------------------
# Joint replay trade & result structures
# ---------------------------------------------------------------------------


@dataclass(frozen=True)
class JointTradeRecord:
    session_date: str
    symbol: str
    tag: str
    side: Literal["LONG", "SHORT"]
    sleeve: str
    signal_minute: int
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
    peak_fav_bps: float
    realized_bps: float
    giveback_bps: float
    spread_bps: float | None = None
    delay_drift_bps: float | None = None
    quote_filled: bool = False


@dataclass
class JointReplayResult:
    contender_id: str
    panel: str
    dates: tuple[str, ...]
    incomplete_sessions: tuple[str, ...]
    daily_gross: dict[str, float]
    daily_fees: dict[str, float]
    daily_turnover: dict[str, float]
    daily_trades: dict[str, int]
    daily_peak_gross_util: dict[str, float]
    daily_peak_risk_util: dict[str, float]
    daily_peak_bp_util: dict[str, float]
    trades: tuple[JointTradeRecord, ...]
    binding_counts: dict[str, int]
    entry_attempts: int
    entry_fills: int
    unpriced_exits: int
    opening_fill_policy: OpeningFillPolicyKind = "normal"
    confirm_grace_move: bool = False
    sizing_policy: SizingPolicyKind = "xenon_waterfall"


# ---------------------------------------------------------------------------
# HFT quote selection helpers with parameterized latency
# ---------------------------------------------------------------------------


def _hft_pre_submission_anchor(
    *,
    sym: str,
    side: Literal["LONG", "SHORT"],
    sig_minute: int,
    notional_usd: float,
    sess_date: str,
    open_ms: int,
    q_panels: Mapping[tuple[str, str], Mapping[int, HftQuoteBucket5s]],
    t_panels: Mapping[tuple[str, str], Mapping[int, HftTradeBucket5s]],
    signal_close: float,
    prior_1m_vol: float,
    entry_execution: EntryExecutionKind,
    anchor_delay_ms: int = rxe.HFT_ANCHOR_DELAY_MS,
) -> tuple[float, int, float, bool] | str:
    """Return (limit_px, requested_shares, anchor_px, wide_recovered) or rejection reason."""
    end_ms = open_ms + (sig_minute + 1) * 60_000
    anchor_ms = end_ms + anchor_delay_ms
    qp = q_panels.get((sym, sess_date))
    q = rxe._select_hft_quote(qp, anchor_ms, max_stale_ms=10_000)
    if q is None:
        return "hft-missing-anchor-quote"
    bid = q.last_bid_micros / 1_000_000.0
    ask = q.last_ask_micros / 1_000_000.0
    if bid <= 0.0 or ask < bid:
        return "hft-invalid-anchor-quote"
    mid = 0.5 * (bid + ask)
    spread_bps = ((ask - bid) / mid) * 10_000.0 if mid > 0.0 else math.inf
    is_long = side == "LONG"
    wide_recovered = False
    if spread_bps <= rxe.HFT_MAX_SPREAD_BPS:
        if q.last_bid_size <= 0 or q.last_ask_size <= 0:
            return "hft-invalid-anchor-quote"
        anchor_px = ask if is_long else bid
        if entry_execution == "clamped_touch":
            # Current live v59 clamping: tight quotes (<=5bp) clamp limit to displayed touch.
            limit_px = _quantize_price(anchor_px, side, "DOWN" if is_long else "UP")
        else:
            # Unclamped #17782 shadow policy: keep full 10bp offset past displayed touch.
            limit_px = _entry_limit_price(anchor_px, side, rxe.HFT_ENTRY_LIMIT_OFFSET_BPS)
    elif spread_bps <= 250.0:
        # Live v59XenonTradeAnchoredEntryPolicy (TradeAnchoredEntryPolicyV2) active-tape bypass.
        if sym not in MEGA_CAP_ADV_TIER_SYMBOLS or sym in EXCLUDED_SPARSE_IEX_SYMBOLS:
            return "spread_cap"
        tp = t_panels.get((sym, sess_date))
        tb = rxe._select_hft_trade(tp, anchor_ms, max_stale_ms=30_000)
        if tb is None or tb.close_micros <= 0:
            return "hft-stale-trade"
        trade_px = tb.close_micros / 1_000_000.0
        if signal_close <= 0.0 or (abs(trade_px - signal_close) / signal_close) * 10_000.0 > 25.0:
            return "trade_close_drift_25bp"
        if prior_1m_vol < 100.0:
            return "prior_1m_vol_below_100"
        if (
            tb.volume_shares < 1
            or tb.high_micros < tb.low_micros
            or ((tb.high_micros - tb.low_micros) / tb.close_micros) * 10_000.0 > 35.0
        ):
            return "trade_5s_range_35bp"
        anchor_px = trade_px
        wide_offset_bps = 20.0 if entry_execution == "unclamped_10bp_wide_20bp" else rxe.HFT_ENTRY_LIMIT_OFFSET_BPS
        raw_lim = _entry_limit_price(trade_px, side, wide_offset_bps)
        # Match trade-anchored-entry.ts:659-678 wide-branch clamping to displayed touch.
        if is_long and ask >= trade_px and raw_lim > ask:
            limit_px = _quantize_price(ask, side, "DOWN")
        elif (not is_long) and bid <= trade_px and raw_lim < bid:
            limit_px = _quantize_price(bid, side, "UP")
        else:
            limit_px = raw_lim
        wide_recovered = True
    else:
        return "spread_cap_250bp"
    if limit_px <= 0.0:
        return "hft-invalid-limit"
    requested = int(notional_usd // limit_px)
    if requested < 1:
        return "min_notional"
    return (limit_px, requested, anchor_px, wide_recovered)


def _hft_execute_order(
    *,
    sym: str,
    side: Literal["LONG", "SHORT"],
    sig_minute: int,
    signal_close: float,
    prior_1m_vol: float,
    limit_px: float,
    requested: int,
    sess_date: str,
    open_ms: int,
    q_panels: Mapping[tuple[str, str], Mapping[int, HftQuoteBucket5s]],
    t_panels: Mapping[tuple[str, str], Mapping[int, HftTradeBucket5s]],
    latency_ms: int,
    entry_execution: EntryExecutionKind,
    wide_recovered: bool = False,
) -> tuple[int, float, float | None, float | None] | str:
    end_ms = open_ms + (sig_minute + 1) * 60_000
    exec_ms = end_ms + latency_ms
    qp = q_panels.get((sym, sess_date))
    tp = t_panels.get((sym, sess_date))
    eq = rxe._select_hft_quote(qp, exec_ms, max_stale_ms=15_000)
    is_long = side == "LONG"

    if wide_recovered:
        # Causal 5s trade-tape fill over [exec_ms, exec_ms + 15_000] (no straddling/future buckets).
        expire_ms = exec_ms + 15_000
        filled_shares = 0
        notional_sum = 0.0
        for bucket_ms in sorted(tp or {}):
            if bucket_ms < exec_ms:
                continue
            if bucket_ms + 5_000 > expire_ms:
                break
            tb = (tp or {})[bucket_ms]
            if tb.volume_shares < 1 or tb.close_micros <= 0:
                continue
            hi = tb.high_micros / 1_000_000.0
            lo = tb.low_micros / 1_000_000.0
            close_px = tb.close_micros / 1_000_000.0
            vol = int(tb.volume_shares)
            if is_long:
                if lo > limit_px:
                    continue
                px = min(limit_px, close_px) if 0.0 < close_px <= limit_px else limit_px
                elig = vol if hi <= limit_px else max(1, vol // 2)
            else:
                if hi < limit_px:
                    continue
                px = max(limit_px, close_px) if close_px >= limit_px else limit_px
                elig = vol if lo >= limit_px else max(1, vol // 2)
            take = min(requested - filled_shares, elig)
            if take <= 0:
                continue
            notional_sum += take * px
            filled_shares += take
            if filled_shares >= requested:
                break
        if filled_shares < 1:
            return "missed_wide_limit_15s"
        exec_px = notional_sum / filled_shares
        spread_bps: float | None = None
        if eq is not None:
            e_bid = eq.last_bid_micros / 1_000_000.0
            e_ask = eq.last_ask_micros / 1_000_000.0
            e_mid = 0.5 * (e_bid + e_ask)
            spread_bps = ((e_ask - e_bid) / e_mid) * 10_000.0 if e_mid > 0.0 else None
        drift_bps = ((1.0 if is_long else -1.0) * (exec_px - signal_close) / signal_close) * 10_000.0
        if not is_long:
            last_t = rxe._select_hft_trade(tp, exec_ms, max_stale_ms=30_000)
            if last_t is None:
                return "short_liquidity"
            adv_m = DEFAULT_CONSOLIDATED_ADV_USD_M.get(sym, 0.0)
            dec = evaluate_short_liquidity_gate_v2(
                ShortLiquidityGateV2Observation(
                    symbol=sym,
                    side="SHORT",
                    planned_shares=requested,
                    planned_notional_micros=round(requested * limit_px * 1_000_000),
                    displayed_iex_bid_shares=eq.last_bid_size if eq is not None else 0,
                    prior_1m_volume_shares=max(0, int(prior_1m_vol)),
                    consolidated_adv_usd_micros=round(adv_m * 1_000_000 * 1_000_000),
                    trade_price_micros=last_t.close_micros,
                    trade_age_ms=max(0, exec_ms - (last_t.bucket_start_ms + 5_000)),
                    completed_bar_close_micros=round(signal_close * 1_000_000),
                )
            )
            if not dec.admitted:
                return "short_liquidity"
        return (filled_shares, exec_px, spread_bps, drift_bps)

    if eq is None:
        return "hft-missing-exec-quote"
    e_bid = eq.last_bid_micros / 1_000_000.0
    e_ask = eq.last_ask_micros / 1_000_000.0
    e_mid = 0.5 * (e_bid + e_ask)
    exec_px = e_ask if is_long else e_bid
    spread_bps = ((e_ask - e_bid) / e_mid) * 10_000.0 if e_mid > 0.0 else None
    drift_bps = ((1.0 if is_long else -1.0) * (exec_px - signal_close) / signal_close) * 10_000.0
    if is_long and exec_px > limit_px:
        return "touch_clamp_miss" if entry_execution == "clamped_touch" else "missed_limit_10bp"
    if (not is_long) and exec_px < limit_px:
        return "touch_clamp_miss" if entry_execution == "clamped_touch" else "missed_limit_10bp"
    disp_depth = eq.last_ask_size if is_long else eq.last_bid_size
    if disp_depth < 1:
        return "zero_depth"
    if not is_long:
        last_t = rxe._select_hft_trade(tp, exec_ms, max_stale_ms=30_000)
        if last_t is None:
            return "short_liquidity"
        adv_m = DEFAULT_CONSOLIDATED_ADV_USD_M.get(sym, 0.0)
        dec = evaluate_short_liquidity_gate_v2(
            ShortLiquidityGateV2Observation(
                symbol=sym,
                side="SHORT",
                planned_shares=requested,
                planned_notional_micros=round(requested * limit_px * 1_000_000),
                displayed_iex_bid_shares=eq.last_bid_size,
                prior_1m_volume_shares=max(0, int(prior_1m_vol)),
                consolidated_adv_usd_micros=round(adv_m * 1_000_000 * 1_000_000),
                trade_price_micros=last_t.close_micros,
                trade_age_ms=max(0, exec_ms - (last_t.bucket_start_ms + 5_000)),
                completed_bar_close_micros=round(signal_close * 1_000_000),
            )
        )
        if not dec.admitted:
            return "short_liquidity"
    return (min(requested, int(disp_depth)), exec_px, spread_bps, drift_bps)


# ---------------------------------------------------------------------------
# Portfolio risk, bracket-risk, and buying-power checker (exact v56/V7/#17765)
# ---------------------------------------------------------------------------


def _check_portfolio_and_bracket_risk(
    *,
    order_sym: str,
    order_side: Literal["LONG", "SHORT"],
    shares: int,
    limit_px: float,
    stop_limit_px: float,
    open_pos: Mapping[str, Mapping[str, Any]],
    current_marks: Mapping[str, float],
    equity_usd: float,
    realized_pnl_usd: float,
    day_start_equity_usd: float,
    last_equity_usd: float,
    peak_equity_usd: float,
    risk_accounting_fix: RiskAccountingKind,
    bp_multiplier: float = 4.0,
) -> tuple[int, str | None, float, float, float]:
    """Clamp requested shares to v56PortfolioRiskPolicy + V7 + #17765/#17776 limits.

    Matches `xenon-orders.ts:479` (`shares = min(requested, availableShares)`).
    Returns (admitted_shares, binding_reason, next_gross, next_risk, next_bp_used).
    `binding_reason` is non-None whenever the order is clamped or rejected.
    """
    if shares < 1:
        return 0, "min_notional", 0.0, 0.0, 0.0
    if len(open_pos) >= V56_MAX_CONCURRENT_POSITIONS:
        return 0, "max_positions", 0.0, 0.0, 0.0
    if order_sym in open_pos:
        return 0, "symbol_open", 0.0, 0.0, 0.0
    cl = CLUSTER_BY_SYM.get(order_sym, "OTHER")
    same_dir_cl = sum(
        1 for s, p in open_pos.items() if CLUSTER_BY_SYM.get(s, "OTHER") == cl and p["side"] == order_side
    )
    if same_dir_cl >= V56_MAX_SAME_DIR_PER_CLUSTER:
        return 0, "cluster_cap", 0.0, 0.0, 0.0

    per_share_bp = limit_px * (1.0 if order_side == "LONG" else SHORT_COLLATERAL_RATIO)
    per_share_risk = max(0.0, (limit_px - stop_limit_px) if order_side == "LONG" else (stop_limit_px - limit_px))
    if limit_px <= 0.0 or per_share_risk <= 0.0:
        return 0, "invalid_bracket", 0.0, 0.0, 0.0

    held_gross = 0.0
    held_net = 0.0
    held_bp = 0.0
    held_bracket_risk = 0.0
    unrealized_pnl = 0.0
    for s, p in open_pos.items():
        mark = current_marks.get(s, p["entry_px"])
        mv = p["shares"] * mark
        held_gross += mv
        if p["side"] == "LONG":
            held_net += mv
            held_bp += mv
            unrealized_pnl += (mark - p["entry_px"]) * p["shares"]
            held_bracket_risk += max(0.0, (mark - p["stop_limit"]) * p["shares"])
        else:
            held_net -= mv
            held_bp += SHORT_COLLATERAL_RATIO * mv
            unrealized_pnl += (p["entry_px"] - mark) * p["shares"]
            held_bracket_risk += max(0.0, (p["stop_limit"] - mark) * p["shares"])

    bp_limit = max(0.0, bp_multiplier * equity_usd)
    gross_limit = min(V7_MAX_GROSS_USD, V56_MAX_GROSS_WEIGHT * equity_usd)
    net_limit = min(V7_MAX_NET_USD, V56_MAX_NET_WEIGHT * equity_usd)
    order_limit = min(V7_MAX_ORDER_USD, V56_MAX_PER_POSITION_WEIGHT * equity_usd)

    bp_headroom = max(0.0, bp_limit - held_bp)
    gross_headroom = max(0.0, gross_limit - held_gross)
    net_headroom = max(0.0, (net_limit - held_net) if order_side == "LONG" else (net_limit + held_net))

    cur_equity = day_start_equity_usd + realized_pnl_usd + unrealized_pnl
    open_budget = (V56_MAX_AGGREGATE_OPEN_RISK_BPS / 10_000.0) * cur_equity
    if risk_accounting_fix == "fixed_17776":
        # PR #17776 jevBracketRiskBudgets: winning-day unrealized gains expand headroom above floor
        daily_anchor = max(day_start_equity_usd, last_equity_usd)
        daily_budget = V7_MAX_DAILY_LOSS_USD + (cur_equity - daily_anchor)
    else:
        incurred_loss = max(0.0, day_start_equity_usd - cur_equity, last_equity_usd - cur_equity)
        daily_budget = V7_MAX_DAILY_LOSS_USD - incurred_loss
    dd_limit = min(V7_MAX_DRAWDOWN_USD, (V56_HARD_HALT_DRAWDOWN_BPS / 10_000.0) * peak_equity_usd)
    dd_budget = dd_limit - max(0.0, peak_equity_usd - cur_equity)

    caps: list[tuple[int, str]] = [
        (math.floor(order_limit / limit_px), "max_order_cap"),
        (math.floor(bp_headroom / per_share_bp), "cash_bp"),
        (math.floor(gross_headroom / limit_px), "gross_cap"),
        (math.floor(net_headroom / limit_px), "net_cap"),
        (math.floor(max(0.0, open_budget - held_bracket_risk) / per_share_risk), "open_risk"),
        (math.floor(max(0.0, daily_budget - held_bracket_risk) / per_share_risk), "daily_loss_budget"),
        (math.floor(max(0.0, dd_budget - held_bracket_risk) / per_share_risk), "drawdown_halt"),
    ]
    max_shares, tightest_reason = min(caps, key=lambda item: item[0])
    admitted = min(shares, max(0, max_shares))
    binding_reason = tightest_reason if admitted < shares else None
    if admitted < 1:
        return 0, tightest_reason, held_gross, held_bracket_risk, held_bp

    new_notional = admitted * limit_px
    next_gross = held_gross + new_notional
    next_bp = held_bp + admitted * per_share_bp
    projected_risk = held_bracket_risk + admitted * per_share_risk
    return admitted, binding_reason, next_gross, projected_risk, next_bp


# ---------------------------------------------------------------------------
# True inline chronological joint replay loop (1m SIP/IEX + optional 5s HFT)
# ---------------------------------------------------------------------------


def _eval_rolling_gate(
    spec: ContenderSpec, *, completed_baskets: int, rq_bps: float | None, atr_bps: float | None, minute: int
) -> tuple[bool, str | None]:
    if spec.rolling_gate == "retire_off":
        return False, "rolling_gate_retire"
    if spec.rolling_gate == "fixed_m180":
        return (minute == 180 and completed_baskets < 1), (None if minute == 180 else "rolling_gate_fixed")
    if spec.rolling_gate == "strong_1x":
        res = evaluate_rolling_opportunity_gate(
            completed_p2_baskets=completed_baskets,
            rq_bps=rq_bps,
            benchmark_atr10_bps=atr_bps,
            signal_minute=minute,
        )
        return res.admitted, (None if res.admitted else f"rolling_gate_{res.reason}")
    if spec.rolling_gate == "custom":
        res = evaluate_rolling_opportunity_gate(
            completed_p2_baskets=completed_baskets,
            rq_bps=rq_bps,
            benchmark_atr10_bps=atr_bps,
            signal_minute=minute,
            max_p2_baskets=spec.custom_max_p2_baskets if spec.custom_max_p2_baskets is not None else 99,
            min_vol_ratio=spec.custom_min_vol_ratio if spec.custom_min_vol_ratio is not None else 0.0,
            min_abs_rq_bps=spec.custom_min_rq_bps,
            max_signal_minute=spec.custom_max_signal_minute,
        )
        return res.admitted, (None if res.admitted else f"rolling_gate_{res.reason}")
    return True, None


def _bar_epl_stop_update(
    pos: dict[str, Any],
    close_px: float,
    minute: int,
    policy: ExecutableProfitLockPolicy,
) -> tuple[float | None, bool]:
    """Causal bar-level proxy of EPL50 ratchet stop (exact parity with executable_profit_lock_study)."""
    side_s = 1.0 if pos["side"] == "LONG" else -1.0
    ep = pos["entry_px"]
    hold_m = (minute + 1) - pos["entry_min"]
    if hold_m < policy.minimum_hold_minutes:
        return pos.get("epl_stop"), False
    peak_fav = side_s * (pos["peak_close"] - ep)
    if peak_fav <= 0.0 or peak_fav * 10_000.0 < ep * policy.arm_bps:
        return pos.get("epl_stop"), False
    retain = (10_000 - policy.giveback_bps_of_peak) / 10_000.0
    raw_stop = ep + side_s * peak_fav * retain
    cand = _quantize_price(raw_stop, pos["side"], "DOWN" if side_s > 0 else "UP")
    init_stop = pos["stop"]
    cur_epl = pos.get("epl_stop")
    if cand <= 0.0:
        return cur_epl, False
    if side_s * (cand - init_stop) <= 0.0:
        return cur_epl, False
    if cur_epl is not None and side_s * (cand - cur_epl) <= 0.0:
        return cur_epl, False
    sep = side_s * (close_px - cand)
    if sep < 0.01 or sep * 10_000.0 < close_px * policy.minimum_market_separation_bps:
        return cur_epl, False
    return cand, True


def _finalize_position_exit(
    *,
    sym: str,
    pos: dict[str, Any],
    exit_px: float,
    exit_reason: str,
    exit_min: int,
    sess_date: str,
    is_scored: bool,
    open_pos: dict[str, dict[str, Any]],
    closed_rt_by_sym: dict[str, list[tuple[str, float]]],
    stopped_sides: set[tuple[str, str]],
    session_trades: list[JointTradeRecord],
) -> tuple[float, float, float]:
    """Atomically settle an exited position, update stop cooldown, and remove it from open_pos."""
    side_sign = 1.0 if pos["side"] == "LONG" else -1.0
    sh = int(pos["shares"])
    ent_n = pos["entry_px"] * sh
    ext_n = exit_px * sh
    g = side_sign * (exit_px - pos["entry_px"]) * sh
    turn = ent_n + ext_n
    fees = rxe.calculate_effective_regulatory_fees(sh, ent_n, ext_n, int(side_sign), sess_date)
    net_est = g - fees - turn * (HEADLINE_COST_BPS / 10_000.0)
    closed_rt_by_sym[sym].append((pos["side"], net_est))
    if exit_reason in ("STOP", "EPL_STOP"):
        stopped_sides.add((sym, pos["side"]))
    peak_fav_bps = side_sign * (pos["peak_close"] - pos["entry_px"]) / pos["entry_px"] * 10_000.0
    real_bps = side_sign * (exit_px - pos["entry_px"]) / pos["entry_px"] * 10_000.0
    if is_scored:
        session_trades.append(
            JointTradeRecord(
                session_date=sess_date,
                symbol=sym,
                tag=pos["tag"],
                side=pos["side"],
                sleeve=pos["sleeve"],
                signal_minute=pos["sig_m"],
                entry_minute=pos["entry_min"],
                exit_minute=exit_min,
                shares=sh,
                entry_price=pos["entry_px"],
                exit_price=exit_px,
                notional_usd=ent_n,
                turnover_usd=turn,
                gross_pnl_usd=g,
                fees_usd=fees,
                exit_reason=exit_reason,
                peak_fav_bps=peak_fav_bps,
                realized_bps=real_bps,
                giveback_bps=max(0.0, peak_fav_bps - real_bps),
                spread_bps=pos["spread_bps"],
                delay_drift_bps=pos["delay_drift_bps"],
                quote_filled=pos["quote_filled"],
            )
        )
    del open_pos[sym]
    return g, fees, turn


def _size_rolling_by_strength(
    orders: Sequence[XenonPlannedEnterOrder],
    symbol_index: Mapping[str, int],
    lookback: Sequence[float | None],
    current: Sequence[float | None],
    atr_bps: Sequence[float],
) -> list[XenonPlannedEnterOrder]:
    """Scale a rolling basket once at origin, up to its existing size at the strong-signal threshold."""
    benchmarks = [o for o in orders if o.tag == "P2_MID_ETF"]
    if len(benchmarks) != 1 or any(o.side != benchmarks[0].side for o in orders):
        return []
    benchmark = benchmarks[0]
    idx = symbol_index.get(benchmark.symbol)
    if idx is None:
        return []
    start, end, atr = lookback[idx], current[idx], atr_bps[idx]
    if start is None or end is None or not all(math.isfinite(x) and x > 0 for x in (start, end, atr)):
        return []
    move = (end / start - 1) * 10_000 * (1 if benchmark.side == "LONG" else -1)
    full_size_bps = max(rxe.STRONG_MIN_RQ_BPS, rxe.STRONG_ATR_MULT * atr)
    if move >= full_size_bps:
        return list(orders)
    if move <= 0:
        return []
    fraction = move / full_size_bps
    # Leave released risk unused, including when a sibling falls below the order minimum.
    return [
        replace(o, notional_usd=target)
        for o in orders
        if (target := math.floor(o.notional_usd * fraction * 100) / 100) >= MIN_ORDER_NOTIONAL_USD
    ]


def _rolling_close_atoms(price: float) -> int | None:
    """Match scaledNumber(close, ..., 1e9) at the PAPER entry boundary."""
    scaled = price * 1_000_000_000
    if not math.isfinite(scaled) or scaled <= 0 or scaled >= 2**53:
        return None
    atoms = round(scaled)
    if atoms <= 0 or abs(scaled - atoms) > max(1e-9, math.ulp(1.0) * scaled * 4):
        return None
    return atoms


def _confirms_grace_move(start: float, end: float, side: str, minimum_bps: float) -> bool:
    base, current = _rolling_close_atoms(start), _rolling_close_atoms(end)
    if base is None or current is None:
        return False
    move = current - base if side == "LONG" else base - current
    numerator, denominator = minimum_bps.as_integer_ratio()
    return move * 10_000 * denominator >= base * numerator


def replay_joint_1m(
    sessions: Sequence[XenonSessionData],
    spec: ContenderSpec,
    *,
    panel_name: str,
    scored_dates: frozenset[str] | None = None,
    equity_usd: float = REFERENCE_EQUITY_USD,
    meta_list: Sequence[XenonSymbolMeta] = XENON_SYMBOL_META,
    q_panels: Mapping[tuple[str, str], Mapping[int, HftQuoteBucket5s]] | None = None,
    t_panels: Mapping[tuple[str, str], Mapping[int, HftTradeBucket5s]] | None = None,
    hft_latency_ms: int = rxe.HFT_LATENCY_MS,
    rolling_confirmation: RollingConfirmationHook | None = None,
) -> JointReplayResult:
    """Strictly causal inline chronological joint replay on 1m (+ optional 5s HFT) panels."""
    _validate_hft_latency(hft_latency_ms)
    rxe._validate_strictly_increasing_sessions(sessions)
    if rolling_confirmation is not None and any(spec.id == control.id for control in builtin_contenders()):
        raise ValueError("Rolling confirmation requires a separate contender id")
    if (q_panels is None) != (t_panels is None):
        raise ValueError("HFT replay requires both quote and trade panels")
    use_hft = q_panels is not None and t_panels is not None
    if spec.opening_fill_policy not in VALID_OPENING_FILL_POLICIES:
        raise ValueError(
            f"Invalid opening_fill_policy={spec.opening_fill_policy!r}; expected one of "
            f"{sorted(VALID_OPENING_FILL_POLICIES)}"
        )
    suppress_opening_fills = spec.opening_fill_policy == "no_opening_fills"
    scored_set = scored_dates if scored_dates is not None else frozenset(s.date for s in sessions)

    pol = PRENOON_XENON_V2C_POLICY if spec.rolling_gate == "retire_off" else DEFAULT_XENON_V2D_POLICY
    planner = XenonIntradayCorePlanner(pol)
    ovid_tracker = _OvidHistoryTracker([m.symbol for m in meta_list]) if spec.extra_sleeves == "ovid_a2" else None
    sym_names = [m.symbol for m in meta_list]
    sym_idx = {s: i for i, s in enumerate(sym_names)}
    q_idx = sym_idx.get("QQQ")
    history_length = max(pol.atr_lookback_sessions, pol.dvol_lookback_sessions)
    incomplete_through = -1

    prev_day = None
    trades: list[JointTradeRecord] = []
    daily_gross: dict[str, float] = {}
    daily_fees: dict[str, float] = {}
    daily_turnover: dict[str, float] = {}
    daily_trades: dict[str, int] = {}
    daily_peak_gross: dict[str, float] = {}
    daily_peak_risk: dict[str, float] = {}
    daily_peak_bp: dict[str, float] = {}
    binding: Counter[str] = Counter()
    incomplete_sessions: list[str] = []
    scored_order: list[str] = []
    entry_attempts = 0
    entry_fills = 0
    unpriced_exits = 0

    uses_wh = spec.exit_policy in ("wh_0bp", "wh_mg_50_75_50", "wh_epl_50_75_50")
    uses_mg = spec.exit_policy in ("mg_50_75_50", "wh_mg_50_75_50")
    uses_epl = spec.exit_policy in ("epl_50_75_50", "wh_epl_50_75_50")
    use_reentry = spec.reentry_policy == "post_win_same_max2"
    p2_single_leg_mode = spec.p2_single_leg or spec.rolling_gate == "p2_single_leg"

    for index, sess in enumerate(sessions):
        is_scored = sess.date in scored_set
        missing_candidate = any(
            (not sess.bars_by_sym.get(sym)) and not (sym == "META" and sess.date < META_TICKER_CUTOFF_DATE)
            for sym in sym_names
        )
        if missing_candidate:
            incomplete_through = index + history_length
        session_incomplete = index <= incomplete_through
        if is_scored and session_incomplete:
            binding["missing_candidate_session" if missing_candidate else "missing_candidate_history"] += 1
        if is_scored and use_hft:
            if any(not q_panels.get((s, sess.date)) for s in sym_names):
                session_incomplete = True
                binding["missing_hft_quote_session"] += 1
            if any(not t_panels.get((s, sess.date)) for s in sym_names):
                session_incomplete = True
                binding["missing_hft_trade_session"] += 1

        open_ms = _session_open_utc_ms(sess.date) if use_hft else 0
        total_m = sess.total_minutes
        flatten_m = max(1, total_m - pol.hard_flat_before_close_minutes)
        phase_close = min(pol.p2_mid_exit_minute, flatten_m - 5)

        planner.on_session_start(
            XenonSessionStartInput(
                date=sess.date,
                equity_usd=equity_usd,
                total_minutes=total_m,
                flatten_before_close_minutes=pol.hard_flat_before_close_minutes,
                symbols=meta_list,
                has_prev_day=(prev_day is not None),
                prev_day=prev_day,
            )
        )

        # Sequential grace state: pending basket orders waiting for 1-order/min dispatch (m, m+1, m+2)
        grace_queue: list[dict[str, Any]] = []
        open_pos: dict[str, dict[str, Any]] = {}
        stopped_sides: set[tuple[str, str]] = set()
        closed_rt_by_sym: dict[str, list[tuple[str, float]]] = defaultdict(list)
        counted_p2_origins: set[int] = set()
        rolling_baskets = 0
        rolling_legs = 0
        rolling_entry_notional = 0.0
        realized_pnl_usd = 0.0
        day_g = 0.0
        day_f = 0.0
        day_t = 0.0
        peak_gross = 0.0
        peak_risk = 0.0
        peak_bp = 0.0
        peak_equity = equity_usd
        session_trades: list[JointTradeRecord] = []
        atr_today = planner._atr10_bps(len(sym_names))
        q_atr = atr_today[q_idx] if q_idx is not None else 240.0

        o0 = [sess.bars_by_sym.get(s, {}).get(0).open if 0 in sess.bars_by_sym.get(s, {}) else None for s in sym_names]
        c0 = [sess.bars_by_sym.get(s, {}).get(0).close if 0 in sess.bars_by_sym.get(s, {}) else None for s in sym_names]
        val0 = [o is not None and c is not None for o, c in zip(o0, c0, strict=True)]

        for m in range(total_m):
            decision_ms = open_ms + (m + 1) * 60_000
            current_marks: dict[str, float] = {}
            for s in open_pos:
                bm = sess.bars_by_sym.get(s, {}).get(m)
                if rxe._is_valid_minute_bar(bm):
                    current_marks[s] = bm.close

            # 1. Process inline exits on open positions.
            for sym in list(open_pos.keys()):
                pos = open_pos[sym]
                if "release_ms" in pos:
                    if decision_ms >= pos["release_ms"]:
                        pending = pos.pop("pending_hft_exit", None)
                        if pending is not None and q_panels is not None:
                            side_s = 1.0 if pos["side"] == "LONG" else -1.0
                            eq = rxe._select_hft_quote(
                                q_panels.get((sym, sess.date)),
                                pending["ex_ms"],
                                max_stale_ms=30_000,
                            )
                            exit_depth = (eq.last_bid_size if side_s > 0 else eq.last_ask_size) if eq is not None else 0
                            if eq is not None and exit_depth >= pos["shares"]:
                                ex_px = (eq.last_bid_micros if side_s > 0 else eq.last_ask_micros) / 1e6
                                g, fees, turn = _finalize_position_exit(
                                    sym=sym,
                                    pos=pos,
                                    exit_px=ex_px,
                                    exit_reason=pending["exit_reason"],
                                    exit_min=pending["exit_minute"],
                                    sess_date=sess.date,
                                    is_scored=is_scored,
                                    open_pos=open_pos,
                                    closed_rt_by_sym=closed_rt_by_sym,
                                    stopped_sides=stopped_sides,
                                    session_trades=session_trades,
                                )
                                realized_pnl_usd += g - fees
                                day_g += g
                                day_f += fees
                                day_t += turn
                            else:
                                unpriced_exits += 1
                                session_incomplete = True
                                binding["hft_unpriced_exit"] += 1
                                pos["release_ms"] = math.inf
                        else:
                            del open_pos[sym]
                    continue
                if m < pos["entry_min"]:
                    continue
                b = sess.bars_by_sym.get(sym, {}).get(m)
                if not rxe._is_valid_minute_bar(b):
                    session_incomplete = True
                    if is_scored:
                        binding["missing_active_position_bar"] += 1
                    continue
                side_s = 1.0 if pos["side"] == "LONG" else -1.0
                active_stop = pos["stop"]
                epl_stop = pos.get("epl_stop")
                if epl_stop is not None and side_s * (epl_stop - active_stop) > 0:
                    active_stop = epl_stop
                    using_epl_stop = True
                else:
                    using_epl_stop = False

                exit_px: float | None = None
                exit_reason: str | None = None
                stop_trigger_ms: int | None = None

                if use_hft and is_scored and m == pos["entry_min"]:
                    if pos["pending_exit"] is not None:
                        exit_px = b.open
                        exit_reason = str(pos["pending_exit"])
                    else:
                        tp = t_panels.get((sym, sess.date)) if t_panels is not None else None
                        if tp:
                            min_end_ms = open_ms + (m + 1) * 60_000
                            start_scan = ((int(pos["entry_exec_ms"]) + 4_999) // 5_000) * 5_000
                            for b_ms in range(start_scan, min_end_ms, 5_000):
                                tb = tp.get(b_ms)
                                if tb is None:
                                    continue
                                if (side_s > 0 and tb.low_micros / 1e6 <= active_stop) or (
                                    side_s < 0 and tb.high_micros / 1e6 >= active_stop
                                ):
                                    exit_px = active_stop
                                    exit_reason = "EPL_STOP" if using_epl_stop else "STOP"
                                    stop_trigger_ms = b_ms + 5_000
                                    break
                        if exit_px is None and m >= pos["max_exit"]:
                            exit_px = b.close
                            exit_reason = "TIME" if m < flatten_m else "FLATTEN"
                elif pos["pending_exit"] is not None:
                    exit_px = b.open
                    exit_reason = str(pos["pending_exit"])
                elif side_s > 0 and b.low <= active_stop:
                    exit_px = min(b.open, active_stop)
                    exit_reason = "EPL_STOP" if using_epl_stop else "STOP"
                elif side_s < 0 and b.high >= active_stop:
                    exit_px = max(b.open, active_stop)
                    exit_reason = "EPL_STOP" if using_epl_stop else "STOP"

                # Update peak completed close causally after surviving intrabar checks
                if exit_px is None:
                    if side_s * (b.close - pos["peak_close"]) > 0:
                        pos["peak_close"] = b.close
                    if side_s * (b.high if side_s > 0 else b.low) - side_s * pos["peak_high_fav"] > 0:
                        pos["peak_high_fav"] = b.high if side_s > 0 else b.low

                    # Inline MG50 check (fires next-bar open)
                    if uses_mg and pos["tag"] in DIRECTIONAL_TAGS and m < flatten_m:
                        should_mg, _ = evaluate_mature_giveback_exit(
                            tag=pos["tag"],
                            side=pos["side"],
                            entry_price=pos["entry_px"],
                            peak_completed_close=pos["peak_close"],
                            completed_close=b.close,
                            hold_minutes=(m + 1) - pos["entry_min"],
                            current_minute=m,
                            flatten_minute=flatten_m,
                        )
                        if should_mg:
                            pos["pending_exit"] = "MATURE_GIVEBACK"

                    # Inline EPL50 stop ratchet update (applies strictly from m+1 onward)
                    if uses_epl and pos["tag"] in DIRECTIONAL_TAGS and m < flatten_m:
                        new_epl, _ = _bar_epl_stop_update(pos, b.close, m, DEFAULT_EPL_POLICY)
                        if new_epl is not None:
                            pos["epl_stop"] = new_epl

                    # Nominal time exit / WH extension
                    if m >= pos["max_exit"] or m >= flatten_m:
                        cur_bps = side_s * (b.close - pos["entry_px"]) / pos["entry_px"] * 10_000.0
                        if (
                            uses_wh
                            and not pos["wh_extended"]
                            and pos["tag"] in DIRECTIONAL_TAGS
                            and m < flatten_m
                            and cur_bps > 0.0
                        ):
                            pos["wh_extended"] = True
                            pos["max_exit"] = flatten_m
                        else:
                            exit_px = b.close
                            exit_reason = "TIME" if m < flatten_m else "FLATTEN"

                if exit_px is not None and exit_reason is not None:
                    if use_hft and is_scored:
                        if stop_trigger_ms is not None:
                            ex_ms = stop_trigger_ms + hft_latency_ms
                        elif exit_reason in ("STOP", "EPL_STOP", "TIME", "FLATTEN"):
                            ex_ms = decision_ms + hft_latency_ms
                        else:
                            ex_ms = open_ms + m * 60_000 + hft_latency_ms
                        if ex_ms > decision_ms:
                            pos["release_ms"] = ex_ms
                            pos["pending_hft_exit"] = {
                                "ex_ms": ex_ms,
                                "exit_reason": exit_reason,
                                "exit_minute": m,
                            }
                            continue
                        eq = rxe._select_hft_quote(q_panels.get((sym, sess.date)), ex_ms, max_stale_ms=30_000)
                        exit_depth = (eq.last_bid_size if side_s > 0 else eq.last_ask_size) if eq is not None else 0
                        if eq is not None and exit_depth >= pos["shares"]:
                            exit_px = (eq.last_bid_micros if side_s > 0 else eq.last_ask_micros) / 1e6
                        else:
                            unpriced_exits += 1
                            session_incomplete = True
                            binding["hft_unpriced_exit"] += 1
                            pos["release_ms"] = math.inf
                            continue
                    g, fees, turn = _finalize_position_exit(
                        sym=sym,
                        pos=pos,
                        exit_px=exit_px,
                        exit_reason=exit_reason,
                        exit_min=m,
                        sess_date=sess.date,
                        is_scored=is_scored,
                        open_pos=open_pos,
                        closed_rt_by_sym=closed_rt_by_sym,
                        stopped_sides=stopped_sides,
                        session_trades=session_trades,
                    )
                    realized_pnl_usd += g - fees
                    day_g += g
                    day_f += fees
                    day_t += turn

            # Update intraday equity peak & utilization metrics
            unreal = sum(
                ((current_marks.get(s, p["entry_px"]) - p["entry_px"]) * (1.0 if p["side"] == "LONG" else -1.0))
                * p["shares"]
                for s, p in open_pos.items()
            )
            cur_eq = equity_usd + realized_pnl_usd + unreal
            if cur_eq > peak_equity:
                peak_equity = cur_eq
            if open_pos:
                g_now = sum(p["shares"] * current_marks.get(s, p["entry_px"]) for s, p in open_pos.items())
                bp_now = sum(
                    p["shares"]
                    * current_marks.get(s, p["entry_px"])
                    * (1.0 if p["side"] == "LONG" else SHORT_COLLATERAL_RATIO)
                    for s, p in open_pos.items()
                )
                r_now = sum(
                    max(
                        0.0,
                        (current_marks.get(s, p["entry_px"]) - p["stop_limit"])
                        if p["side"] == "LONG"
                        else (p["stop_limit"] - current_marks.get(s, p["entry_px"])),
                    )
                    * p["shares"]
                    for s, p in open_pos.items()
                )
                peak_gross = max(peak_gross, g_now / equity_usd)
                peak_bp = max(peak_bp, bp_now / equity_usd)
                peak_risk = max(peak_risk, r_now / equity_usd * 10_000.0)

            # 2. Check phase-close exit latch (P2_MID).
            if m == phase_close and open_pos:
                for pos in open_pos.values():
                    if pos["sleeve"] == "P2_ROLLING" and not pos["wh_extended"] and "release_ms" not in pos:
                        pos["pending_exit"] = "P2_EXIT"

            # 3. Expire stale grace-queue items (>2 minutes past originating minute)
            grace_queue = [item for item in grace_queue if m - item["origin_m"] <= 2]

            # 4. Generate new signals at decision minutes.
            new_orders: list[tuple[XenonPlannedEnterOrder, str, int]] = []
            if m in (0, 1, 29):
                cm, vm, val_m = rxe._bar_closes_volumes(sess, sym_names, m)
                pos_list = [
                    XenonOpenPosition(s, p["side"], p["shares"], cm[sym_idx[s]] or p["entry_px"])
                    for s, p in open_pos.items()
                ]
                if m in (0, 1):
                    planned = planner.on_bar(
                        m,
                        XenonBarInput(
                            total_minutes=total_m,
                            positions=pos_list,
                            o0=o0,
                            c0=c0,
                            cm=cm,
                            vm=vm,
                            val0=val0,
                            val_m=val_m,
                        ),
                    )
                else:
                    c029: list[list[float | None]] = []
                    for s in sym_names:
                        bmap = sess.bars_by_sym.get(s, {})
                        prev_c: float | None = None
                        row: list[float | None] = []
                        for k in range(30):
                            if k in bmap:
                                prev_c = bmap[k].close
                            row.append(prev_c)
                        c029.append(row)
                    planned = planner.on_bar(
                        29,
                        XenonBarInput(
                            total_minutes=total_m,
                            positions=pos_list,
                            o0=o0,
                            cm=cm,
                            vm=vm,
                            closes0to29=c029,
                            val0=val0,
                            val_m=val_m,
                        ),
                    )
                enters: list[XenonPlannedEnterOrder] = []
                for o in planned:
                    if isinstance(o, XenonPlannedExitOrder):
                        if o.symbol in open_pos and "release_ms" not in open_pos[o.symbol]:
                            open_pos[o.symbol]["pending_exit"] = o.tag
                    else:
                        enters.append(o)
                if enters and spec.sizing_policy in ("alloc_edge_cash_qp", "alloc_edge_pure_qp"):
                    allocs = _alloc_edge_qp_notionals(
                        enters,
                        planner._hist_closes,
                        planner._hist_ranges,
                        budget_usd=0.92 * equity_usd,
                        max_risk_usd=(V56_MAX_AGGREGATE_OPEN_RISK_BPS / 10_000.0) * equity_usd,
                        cash_hurdle=(spec.sizing_policy == "alloc_edge_cash_qp"),
                    )
                    enters = [
                        XenonPlannedEnterOrder(
                            symbol=o.symbol,
                            side=o.side,
                            notional_usd=al,
                            stop_price=o.stop_price,
                            max_hold_minutes=o.max_hold_minutes,
                            tag=o.tag,
                        )
                        for o, al in zip(enters, allocs, strict=True)
                        if al >= MIN_ORDER_NOTIONAL_USD
                    ]
                for o in enters:
                    new_orders.append((o, "OPENING", m))

            # OVID A2 extra sleeve fires at m=5 (causal from prev day + bar 0..5)
            if m == 5 and ovid_tracker is not None:
                for ov_o in ovid_tracker.plan_entries(sess, equity_usd):
                    new_orders.append((ov_o, "OVID_A2", m))

            # Rolling P2_MID window check
            is_roll_window = rxe.is_rolling_xenon_minute(m, total_m)
            if (
                (is_roll_window or (spec.rolling_gate == "fixed_m180" and m == 180))
                and not open_pos
                and not grace_queue
            ):
                cm, vm, val_m = rxe._bar_closes_volumes(sess, sym_names, m)
                lb = m - rxe.ROLLING_LOOKBACK_MINUTES
                if lb >= 0:
                    c_lb, _v_lb, _val_lb = rxe._bar_closes_volumes(sess, sym_names, lb)
                    rq_val = (
                        (cm[q_idx] / c_lb[q_idx] - 1.0) * 10_000.0
                        if (q_idx is not None and c_lb[q_idx] is not None and cm[q_idx] is not None and c_lb[q_idx] > 0)
                        else None
                    )
                    admitted_p2, gate_reason = _eval_rolling_gate(
                        spec,
                        completed_baskets=rolling_baskets,
                        rq_bps=rq_val,
                        atr_bps=q_atr,
                        minute=m,
                    )
                    if admitted_p2 and rolling_confirmation is not None:
                        window = rolling_confirmation.evaluate(
                            JointRollingHookContext(
                                sess, m, m, None, rolling_baskets, rolling_legs, rolling_entry_notional, q_atr
                            )
                        )
                        admitted_p2 = window.admitted
                        if window.rejection_reason:
                            gate_reason = f"rolling_confirm_{window.rejection_reason}"
                    if not admitted_p2:
                        if is_scored and gate_reason:
                            binding[gate_reason] += 1
                    else:
                        if spec.rolling_gate != "fixed_m180":
                            planner._p2_done = False
                            tmp_pol = type(pol)(**{**pol.__dict__, "p2_mid_entry_minute": m})
                            object.__setattr__(planner, "policy", tmp_pol)
                        planned_p2 = planner.on_bar(
                            m,
                            XenonBarInput(
                                total_minutes=total_m,
                                positions=[],
                                cm=cm,
                                vm=vm,
                                c150=c_lb,
                                val_m=val_m,
                                val150=_val_lb,
                            ),
                        )
                        if spec.rolling_gate != "fixed_m180":
                            object.__setattr__(planner, "policy", pol)
                        p2_enters = [o for o in planned_p2 if isinstance(o, XenonPlannedEnterOrder)]
                        if p2_enters and spec.sizing_policy == "rolling_signal_strength":
                            scaled = _size_rolling_by_strength(p2_enters, sym_idx, c_lb, cm, atr_today)
                            if is_scored and scaled != p2_enters:
                                binding["rolling_strength_reduced" if scaled else "rolling_strength_skipped"] += 1
                            p2_enters = scaled
                        if p2_enters and spec.sizing_policy in ("alloc_edge_cash_qp", "alloc_edge_pure_qp"):
                            allocs = _alloc_edge_qp_notionals(
                                p2_enters,
                                planner._hist_closes,
                                planner._hist_ranges,
                                budget_usd=0.92 * equity_usd,
                                max_risk_usd=(V56_MAX_AGGREGATE_OPEN_RISK_BPS / 10_000.0) * equity_usd,
                                cash_hurdle=(spec.sizing_policy == "alloc_edge_cash_qp"),
                            )
                            p2_enters = [
                                XenonPlannedEnterOrder(
                                    symbol=o.symbol,
                                    side=o.side,
                                    notional_usd=al,
                                    stop_price=o.stop_price,
                                    max_hold_minutes=o.max_hold_minutes,
                                    tag=o.tag,
                                )
                                for o, al in zip(p2_enters, allocs, strict=True)
                                if al >= MIN_ORDER_NOTIONAL_USD
                            ]
                        if p2_enters:
                            for o in p2_enters:
                                new_orders.append((o, "P2_ROLLING", m))

            # Queue new orders (clear old grace queue only if same minute originates a fresh basket)
            if new_orders:
                for o, slv, orig_m in new_orders:
                    sig_bar = sess.bars_by_sym.get(o.symbol, {}).get(orig_m)
                    orig_close = sig_bar.close if rxe._is_valid_minute_bar(sig_bar) else None
                    grace_queue.append(
                        {"order": o, "sleeve": slv, "origin_m": orig_m, "orig_close": orig_close, "rq": None}
                    )

            if not grace_queue:
                continue

            # 5. Dispatch orders from grace queue (production: 1 order/min; upper-bound: simultaneous).
            submitted_this_min = 0
            remaining_queue: list[dict[str, Any]] = []
            for item in grace_queue:
                o: XenonPlannedEnterOrder = item["order"]
                slv: str = item["sleeve"]
                orig_m: int = item["origin_m"]
                orig_close: float | None = item["orig_close"]
                if p2_single_leg_mode and slv == "P2_ROLLING" and orig_m in counted_p2_origins:
                    if is_scored:
                        binding["p2_single_leg_cap"] += 1
                    continue
                if not spec.simultaneous_batch and submitted_this_min >= 1:
                    remaining_queue.append(item)
                    continue
                if o.symbol in open_pos:
                    if is_scored:
                        binding["symbol_open"] += 1
                    continue
                if m + 1 >= flatten_m:
                    if is_scored:
                        binding["near_flatten"] += 1
                    continue
                if (o.symbol, o.side) in stopped_sides:
                    if is_scored:
                        binding["stop_cooldown"] += 1
                    continue
                if use_reentry and closed_rt_by_sym.get(o.symbol):
                    rts = closed_rt_by_sym[o.symbol]
                    last_side, last_net = rts[-1]
                    if len(rts) >= 2 or last_net <= 0.0 or last_side != o.side:
                        if is_scored:
                            binding["reentry_gate"] += 1
                        continue

                sig_b = sess.bars_by_sym.get(o.symbol, {}).get(m)
                if not rxe._is_valid_minute_bar(sig_b):
                    if is_scored:
                        binding["missing_signal_bar"] += 1
                    if not use_hft:
                        session_incomplete = True
                    continue

                if spec.confirm_grace_move and slv == "P2_ROLLING" and m > orig_m:
                    # Keep the lookback fixed at the originating checkpoint. Never consult the fill bar.
                    anchor = sess.bars_by_sym[o.symbol].get(orig_m - rxe.ROLLING_LOOKBACK_MINUTES)
                    if not rxe._is_valid_minute_bar(anchor):
                        if is_scored:
                            binding["grace_missing_lookback"] += 1
                        continue
                    if not _confirms_grace_move(anchor.close, sig_b.close, o.side, pol.p2_mid_min_return_bps):
                        if is_scored:
                            binding["grace_move_unconfirmed"] += 1
                        continue

                # Grace anti-chase guard (25bp drift from originating bar close)
                side_s = 1.0 if o.side == "LONG" else -1.0
                if m > orig_m and orig_close is not None and orig_close > 0.0:
                    adverse_drift_bps = side_s * (sig_b.close - orig_close) / orig_close * 10_000.0
                    if adverse_drift_bps > GRACE_ANTI_CHASE_MAX_DRIFT_BPS:
                        if is_scored:
                            binding["grace_anti_chase"] += 1
                        continue

                spread_bps: float | None = None
                drift_bps: float | None = None
                quote_filled = False
                wide_recovered = False
                # Keep the 10bp tight-quote limit in 1m panels (no spread classification);
                # _hft_pre_submission_anchor applies the conditional 20bp wide-recovery limit in HFT 5s.
                limit_px = _entry_limit_price(sig_b.close, o.side, rxe.HFT_ENTRY_LIMIT_OFFSET_BPS)
                if use_hft and is_scored:
                    entry_attempts += 1
                    anc = _hft_pre_submission_anchor(
                        sym=o.symbol,
                        side=o.side,
                        sig_minute=m,
                        notional_usd=o.notional_usd,
                        sess_date=sess.date,
                        open_ms=open_ms,
                        q_panels=q_panels,
                        t_panels=t_panels,
                        signal_close=sig_b.close,
                        prior_1m_vol=sig_b.volume,
                        entry_execution=spec.entry_execution,
                    )
                    if isinstance(anc, str):
                        binding[anc] += 1
                        continue
                    limit_px, requested, _anchor_px, wide_recovered = anc
                else:
                    # Match xenon-parity-shadow.ts plannedShares: size whole shares at the entry limit.
                    requested = int(o.notional_usd // limit_px) if limit_px > 0.0 else 0
                    if requested < 1:
                        if is_scored:
                            binding["min_notional"] += 1
                        continue

                if slv == "P2_ROLLING" and rolling_confirmation is not None:
                    cap = rolling_confirmation.max_rolling_entry_notional_usd
                    remaining = None if cap is None else max(0.0, cap - rolling_entry_notional)
                    # A short can execute above its limit. The existing bracket rejects fills at or
                    # above the stop, so reserve up to that known bound before observing the next tick.
                    price_bound = limit_px if side_s > 0 else max(limit_px, o.stop_price)
                    planned = None
                    if remaining is not None and remaining >= MIN_ORDER_NOTIONAL_USD:
                        planned = min(requested * price_bound, remaining)
                    leg = rolling_confirmation.evaluate(
                        JointRollingHookContext(
                            session=sess,
                            decision_minute=m,
                            origin_minute=orig_m,
                            order=o,
                            completed_p2_baskets=len(counted_p2_origins - {orig_m}),
                            admitted_p2_legs=rolling_legs,
                            admitted_p2_entry_notional_usd=rolling_entry_notional,
                            benchmark_atr10_bps=q_atr,
                            planned_leg_notional_override_usd=planned,
                        )
                    )
                    if not leg.admitted:
                        if is_scored and leg.rejection_reason:
                            binding[f"rolling_confirm_{leg.rejection_reason}"] += 1
                        continue
                    if remaining is not None and requested * price_bound > remaining:
                        requested = int(remaining // price_bound) if price_bound > 0.0 else 0
                        if requested < 1 or requested * limit_px < MIN_ORDER_NOTIONAL_USD:
                            if is_scored:
                                binding["rolling_confirm_P2_TURNOVER_CAP_REACHED"] += 1
                            continue
                        if is_scored:
                            binding["clamped_rolling_turnover_cap"] += 1

                stop_limit_px = _stop_limit_price(o.stop_price, o.side)
                if (side_s > 0 and stop_limit_px >= limit_px) or (side_s < 0 and stop_limit_px <= limit_px):
                    if is_scored:
                        binding["invalid_bracket"] += 1
                    continue

                # Exact v56/V7/#17765 portfolio & bracket-risk gate with share clamping (xenon-orders.ts:479)
                clamped_shares, risk_reason, next_g, next_r, next_bp = _check_portfolio_and_bracket_risk(
                    order_sym=o.symbol,
                    order_side=o.side,
                    shares=requested,
                    limit_px=limit_px,
                    stop_limit_px=stop_limit_px,
                    open_pos=open_pos,
                    current_marks=current_marks,
                    equity_usd=equity_usd,
                    realized_pnl_usd=realized_pnl_usd,
                    day_start_equity_usd=equity_usd,
                    last_equity_usd=equity_usd,
                    peak_equity_usd=peak_equity,
                    risk_accounting_fix=spec.risk_accounting_fix,
                    bp_multiplier=spec.bp_multiplier,
                )
                if clamped_shares < 1:
                    if is_scored and risk_reason:
                        binding[risk_reason] += 1
                    continue
                if clamped_shares < requested and is_scored and risk_reason:
                    binding[f"clamped_{risk_reason}"] += 1
                requested = clamped_shares

                submitted_this_min += 1
                if suppress_opening_fills and _is_opening_f1_f3_entry(slv, o.tag):
                    if not use_hft and is_scored:
                        entry_attempts += 1
                    if is_scored:
                        binding["opening_fill_suppressed"] += 1
                    continue
                nb = sess.bars_by_sym.get(o.symbol, {}).get(m + 1)
                if not rxe._is_valid_minute_bar(nb):
                    session_incomplete = True
                    if is_scored:
                        binding["missing_next_open"] += 1
                    continue
                if use_hft and is_scored:
                    fill_res = _hft_execute_order(
                        sym=o.symbol,
                        side=o.side,
                        sig_minute=m,
                        signal_close=sig_b.close,
                        prior_1m_vol=sig_b.volume,
                        limit_px=limit_px,
                        requested=requested,
                        sess_date=sess.date,
                        open_ms=open_ms,
                        q_panels=q_panels,
                        t_panels=t_panels,
                        latency_ms=hft_latency_ms,
                        entry_execution=spec.entry_execution,
                        wide_recovered=wide_recovered,
                    )
                    if isinstance(fill_res, str):
                        binding[fill_res] += 1
                        if fill_res == "hft-missing-exec-quote":
                            session_incomplete = True
                        continue
                    sh, ent_px, spread_bps, drift_bps = fill_res
                    if wide_recovered:
                        binding["wide_iex_recovered"] += 1
                    entry_fills += 1
                    quote_filled = True
                else:
                    if not use_hft and is_scored:
                        entry_attempts += 1
                    # Enforce order limit on 1m next-open fills (never fill beyond limit_px).
                    if (side_s > 0 and nb.open > limit_px) or (side_s < 0 and nb.open < limit_px):
                        if is_scored:
                            binding["missed_limit_1m_open"] += 1
                        continue
                    if not use_hft and is_scored:
                        entry_fills += 1
                    sh = requested
                    ent_px = nb.open

                if (side_s > 0 and ent_px <= o.stop_price) or (side_s < 0 and ent_px >= o.stop_price):
                    if is_scored:
                        binding["invalid_bracket"] += 1
                    continue

                max_ex = min(m + 1 + o.max_hold_minutes, phase_close if slv == "P2_ROLLING" else flatten_m)
                open_pos[o.symbol] = {
                    "tag": o.tag,
                    "side": o.side,
                    "sleeve": slv,
                    "shares": sh,
                    "entry_min": m + 1,
                    "entry_exec_ms": open_ms + (m + 1) * 60_000 + hft_latency_ms if use_hft else 0,
                    "sig_m": m,
                    "entry_px": ent_px,
                    "stop": o.stop_price,
                    "stop_limit": stop_limit_px,
                    "epl_stop": None,
                    "peak_close": ent_px,
                    "peak_high_fav": ent_px,
                    "wh_extended": False,
                    "max_exit": max_ex,
                    "pending_exit": None,
                    "spread_bps": spread_bps,
                    "delay_drift_bps": drift_bps,
                    "quote_filled": quote_filled,
                }
                peak_gross = max(peak_gross, next_g / equity_usd)
                peak_bp = max(peak_bp, next_bp / equity_usd)
                peak_risk = max(peak_risk, next_r / equity_usd * 10_000.0)
                if slv == "P2_ROLLING":
                    rolling_legs += 1
                    rolling_entry_notional += sh * ent_px
                    if orig_m not in counted_p2_origins:
                        counted_p2_origins.add(orig_m)
                        rolling_baskets += 1
            grace_queue = remaining_queue

        if open_pos:
            session_incomplete = True
            if is_scored:
                binding["unclosed_eod"] += len(open_pos)

        if session_incomplete and is_scored:
            incomplete_sessions.append(sess.date)

        if is_scored:
            scored_order.append(sess.date)
            if session_incomplete:
                daily_gross[sess.date] = 0.0
                daily_fees[sess.date] = 0.0
                daily_turnover[sess.date] = 0.0
                daily_trades[sess.date] = 0
                daily_peak_gross[sess.date] = 0.0
                daily_peak_risk[sess.date] = 0.0
                daily_peak_bp[sess.date] = 0.0
            else:
                trades.extend(session_trades)
                daily_gross[sess.date] = day_g
                daily_fees[sess.date] = day_f
                daily_turnover[sess.date] = day_t
                daily_trades[sess.date] = len(session_trades)
                daily_peak_gross[sess.date] = peak_gross
                daily_peak_risk[sess.date] = peak_risk
                daily_peak_bp[sess.date] = peak_bp

        end_in, prev_day = _compute_session_end(sess, meta_list)
        planner.on_session_end(end_in)
        if ovid_tracker is not None:
            ovid_tracker.on_session_end(sess)

    return JointReplayResult(
        contender_id=spec.id,
        panel=panel_name,
        dates=tuple(scored_order),
        incomplete_sessions=tuple(incomplete_sessions),
        daily_gross=daily_gross,
        daily_fees=daily_fees,
        daily_turnover=daily_turnover,
        daily_trades=daily_trades,
        daily_peak_gross_util=daily_peak_gross,
        daily_peak_risk_util=daily_peak_risk,
        daily_peak_bp_util=daily_peak_bp,
        trades=tuple(trades),
        binding_counts=dict(sorted(binding.items())),
        entry_attempts=entry_attempts,
        entry_fills=entry_fills,
        unpriced_exits=unpriced_exits,
        opening_fill_policy=spec.opening_fill_policy,
        confirm_grace_move=spec.confirm_grace_move,
        sizing_policy=spec.sizing_policy,
    )


# ---------------------------------------------------------------------------
# Summary statistics, concentration, stress, and interaction delta
# ---------------------------------------------------------------------------


def _daily_net_series(
    res: JointReplayResult, bps_per_side: float, jev_cost: float = ESTIMATED_JEV_COST_PER_SESSION_USD
) -> dict[str, float]:
    inc = set(res.incomplete_sessions)
    return {
        d: (res.daily_gross[d] - res.daily_fees[d] - res.daily_turnover[d] * (bps_per_side / 10_000.0) - jev_cost)
        for d in res.dates
        if d not in inc
    }


def summarize_result(
    res: JointReplayResult,
    base: JointReplayResult | None = None,
    *,
    headline_bps: float = HEADLINE_COST_BPS,
) -> dict[str, Any]:
    inc = set(res.incomplete_sessions)
    complete_dates = [d for d in res.dates if d not in inc]
    n_elig = len(res.dates)
    n_comp = len(complete_dates)
    if base is not None:
        base_inc = set(base.incomplete_sessions)
        paired_dates = [d for d in res.dates if d not in inc and d not in base_inc and d in base.daily_gross]
    else:
        paired_dates = complete_dates

    cost_stats: dict[str, dict[str, float]] = {}
    for bps in COST_TIERS_BPS:
        smap = _daily_net_series(res, bps)
        arr = np.array([smap[d] for d in complete_dates], dtype=float) if complete_dates else np.zeros(0)
        mean = float(arr.mean()) if len(arr) else 0.0
        sd = float(arr.std(ddof=1)) if len(arr) > 1 else 0.0
        sr = (mean / sd) * math.sqrt(252.0) if sd > 1e-9 else 0.0
        cost_stats[str(int(bps))] = {
            "meanPerDayUsd": round(mean, 2),
            "totalUsd": round(float(arr.sum()), 2),
            "sharpe": round(sr, 3),
        }

    hmap = _daily_net_series(res, headline_bps)
    arr = np.array([hmap[d] for d in complete_dates], dtype=float) if complete_dates else np.zeros(0)
    worst_day = float(arr.min()) if len(arr) else 0.0
    by_return = np.sort(arr)
    dd = rxe.max_drawdown_usd(arr.tolist()) if len(arr) else 0.0
    traded_days = sum(1 for d in complete_dates if res.daily_trades[d] > 0)
    mean_turn = float(np.mean([res.daily_turnover[d] for d in complete_dates])) if complete_dates else 0.0
    mean_gross = float(np.mean([res.daily_gross[d] for d in complete_dates])) if complete_dates else 0.0
    mean_fees = float(np.mean([res.daily_fees[d] for d in complete_dates])) if complete_dates else 0.0
    p95_gross_u = (
        float(np.percentile([res.daily_peak_gross_util[d] for d in complete_dates], 95)) if complete_dates else 0.0
    )
    p95_risk_u = (
        float(np.percentile([res.daily_peak_risk_util[d] for d in complete_dates], 95)) if complete_dates else 0.0
    )
    p95_bp_u = float(np.percentile([res.daily_peak_bp_util[d] for d in complete_dates], 95)) if complete_dates else 0.0

    # Symbol concentration & LOSO min (at headline cost)
    sym_pnl: dict[str, float] = defaultdict(float)
    for t in res.trades:
        sym_pnl[t.symbol] += t.gross_pnl_usd - t.fees_usd - t.turnover_usd * (headline_bps / 10_000.0)
    total_net = float(arr.sum())
    top_sym, top_sym_usd = max(sym_pnl.items(), key=lambda kv: abs(kv[1]), default=("NONE", 0.0))
    loso_min = min((total_net - sym_pnl.get(s, 0.0)) / max(n_comp, 1) for s in LOSO_SYMBOLS) if n_comp > 0 else 0.0

    # Sleeve & direction decomposition
    sleeve_pnl: dict[str, float] = defaultdict(float)
    sleeve_cnt: Counter[str] = Counter()
    sleeve_turn: dict[str, float] = defaultdict(float)
    dir_pnl: dict[str, float] = defaultdict(float)
    dir_cnt: Counter[str] = Counter()
    for t in res.trades:
        tn = t.gross_pnl_usd - t.fees_usd - t.turnover_usd * (headline_bps / 10_000.0)
        sleeve_pnl[t.sleeve] += tn
        sleeve_cnt[t.sleeve] += 1
        sleeve_turn[t.sleeve] += t.turnover_usd
        dir_pnl[t.side] += tn
        dir_cnt[t.side] += 1

    # Giveback stats on completed trades
    mean_gb = float(np.mean([t.giveback_bps for t in res.trades])) if res.trades else 0.0
    p90_gb = float(np.percentile([t.giveback_bps for t in res.trades], 90)) if res.trades else 0.0

    paired_delta: dict[str, Any] | None = None
    if base is not None and paired_dates:
        bmap = _daily_net_series(base, headline_bps)
        diffs = [hmap[d] - bmap[d] for d in paired_dates]
        d_mean = float(np.mean(diffs))
        ci_res = rxe.circular_block_bootstrap_ci(diffs, seed=20261229)
        p_flip = rxe.paired_block_sign_flip_p(diffs, seed=20261229)
        base_mean = float(np.mean([bmap[d] for d in paired_dates]))
        cand_mean = float(np.mean([hmap[d] for d in paired_dates]))
        paired_delta = {
            "pairedDays": len(paired_dates),
            "baseMeanPerDayUsd": round(base_mean, 2),
            "candMeanPerDayUsd": round(cand_mean, 2),
            "deltaMeanPerDayUsd": round(d_mean, 2),
            "ci95LoUsd": round(ci_res["ci95Low"], 2) if ci_res is not None else None,
            "ci95HiUsd": round(ci_res["ci95High"], 2) if ci_res is not None else None,
            "pPositive": round(ci_res["pPositive"], 4) if ci_res is not None else None,
            "pSignFlip": round(p_flip, 4),
            # Never emit a multiple on a nonpositive base!
            "multipleVsBase": round(cand_mean / base_mean, 3) if base_mean > 0.0 else None,
        }

    coverage = {
        "contenderId": res.contender_id,
        "panel": res.panel,
        "openingFillPolicy": res.opening_fill_policy,
        "confirmGraceMove": res.confirm_grace_move,
        "sizingPolicy": res.sizing_policy,
        "eligibleSessions": n_elig,
        "completeSessions": n_comp,
        "incompleteSessions": len(res.incomplete_sessions),
        "entryAttempts": res.entry_attempts,
        "entryFills": res.entry_fills,
        "fillRate": round(res.entry_fills / res.entry_attempts, 4) if res.entry_attempts > 0 else None,
        "unpricedExits": res.unpriced_exits,
        "bindingCounts": res.binding_counts,
    }
    economics = {
        "tradedSessions": traded_days,
        "trades": len(res.trades),
        "meanGrossPerDayUsd": round(mean_gross, 2),
        "meanFeesPerDayUsd": round(mean_fees, 2),
        "meanTurnoverPerDayUsd": round(mean_turn, 2),
        "costGrid": cost_stats,
        "maxDrawdownUsdAt3bp": round(dd, 2),
        "worstDayUsdAt3bp": round(worst_day, 2),
        "exBest3PerDayUsdAt3bp": round(float(by_return[:-3].mean()), 2) if n_comp > 3 else None,
        "exBest5PerDayUsdAt3bp": round(float(by_return[:-5].mean()), 2) if n_comp > 5 else None,
        "topSymbol": top_sym,
        "topSymbolUsdAt3bp": round(top_sym_usd, 2),
        "losoMinPerDayUsdAt3bp": round(loso_min, 2),
        "p95GrossUtil": round(p95_gross_u, 3),
        "p95BpUtil": round(p95_bp_u, 3),
        "p95RiskUtilBps": round(p95_risk_u, 1),
        "meanGivebackBps": round(mean_gb, 2),
        "p90GivebackBps": round(p90_gb, 2),
        "sleeveBreakdownAt3bp": {
            k: {
                "trades": int(sleeve_cnt[k]),
                "netPerDayUsd": round(sleeve_pnl[k] / max(n_comp, 1), 2),
                "turnoverPerDayUsd": round(sleeve_turn[k] / max(n_comp, 1), 2),
            }
            for k in sorted(sleeve_pnl)
        },
        "directionBreakdownAt3bp": {
            k: {"trades": int(dir_cnt[k]), "netPerDayUsd": round(dir_pnl[k] / max(n_comp, 1), 2)}
            for k in sorted(dir_pnl)
        },
        "pairedDeltaAt3bp": paired_delta,
    }
    # An unpriceable session is neither an idle day nor a breakeven observation.
    return coverage | (economics if n_comp else dict.fromkeys(economics))


def compute_interaction_deltas(
    panel_results: Mapping[str, JointReplayResult],
    *,
    headline_bps: float = HEADLINE_COST_BPS,
) -> dict[str, dict[str, Any]]:
    """Compute Interaction = Joint_Net - (Base + sum(Isolated_Deltas)) on shared complete dates."""
    base = panel_results.get("B0_V59_LIVE")
    if (
        base is None
        or base.opening_fill_policy != "normal"
        or base.confirm_grace_move
        or base.sizing_policy != "xenon_waterfall"
    ):
        return {}
    base_series = _daily_net_series(base, headline_bps)

    recipes = {
        "J1_STRONG_UNCLAMP": ["L1_STRONG_P2", "L2_UNCLAMP_10BP"],
        "J2_RETIRE_UNCLAMP": ["L1_RETIRE_P2", "L2_UNCLAMP_10BP"],
        "J3_RETIRE_UNCLAMP_EPL": ["L1_RETIRE_P2", "L2_UNCLAMP_10BP", "L3_EPL50"],
        "J4_STRONG_UNCLAMP_EPL": ["L1_STRONG_P2", "L2_UNCLAMP_10BP", "L3_EPL50"],
        "J5_RETIRE_UNCLAMP_WH_MG": ["L1_RETIRE_P2", "L2_UNCLAMP_10BP", "L3_WH", "L3_MG50"],
        "J6_RETIRE_OVID_UNCLAMP": ["L1_RETIRE_P2", "PR17779_OVID_A2", "L2_UNCLAMP_10BP"],
        "J7_ALLOC_M3_RETIRE_UNCLAMP": ["PR17781_ALLOC_M3", "L1_RETIRE_P2", "L2_UNCLAMP_10BP"],
        "J8_FULL_STACK_STRONG": ["L1_STRONG_P2", "L2_UNCLAMP_10BP", "L3_EPL50", "L4_REENTRY", "PR17776_RISKFIX"],
        "J9_FULL_STACK_RETIRE_OVID_EPL": [
            "L1_RETIRE_P2",
            "PR17779_OVID_A2",
            "L2_UNCLAMP_10BP",
            "L3_EPL50",
            "PR17776_RISKFIX",
        ],
        "J10_RETIRE_UNCLAMP_WH": ["L1_RETIRE_P2", "L2_UNCLAMP_10BP", "L3_WH"],
        "J11_STRONG_UNCLAMP_WH": ["L1_STRONG_P2", "L2_UNCLAMP_10BP", "L3_WH"],
        "J12_STRONG_UNCLAMP_WH_MG": ["L1_STRONG_P2", "L2_UNCLAMP_10BP", "L3_WH", "L3_MG50"],
        "J13_RETIRE_PR17789_WH": ["L1_RETIRE_P2", "PR17789_EXEC_T10_W20", "L3_WH"],
        "J14_RETIRE_PR17789_WH_MG": ["L1_RETIRE_P2", "PR17789_EXEC_T10_W20", "L3_WH", "L3_MG50"],
        "J15_STRONG_PR17789": ["L1_STRONG_P2", "PR17789_EXEC_T10_W20"],
    }
    out: dict[str, dict[str, Any]] = {}
    for jid, parts in recipes.items():
        joint = panel_results.get(jid)
        if joint is None or any(panel_results.get(p) is None for p in parts):
            continue
        joint_series = _daily_net_series(joint, headline_bps)
        part_series = [_daily_net_series(panel_results[p], headline_bps) for p in parts]
        common_dates = [
            d for d in base.dates if d in base_series and d in joint_series and all(d in ps for ps in part_series)
        ]
        if not common_dates:
            continue
        base_mean = float(np.mean([base_series[d] for d in common_dates]))
        joint_mean = float(np.mean([joint_series[d] for d in common_dates]))
        joint_delta = joint_mean - base_mean
        sum_iso = sum(float(np.mean([ps[d] - base_series[d] for d in common_dates])) for ps in part_series)
        out[jid] = {
            "parts": parts,
            "pairedDays": len(common_dates),
            "baseMeanPerDayUsd": round(base_mean, 2),
            "sumIsolatedDeltasUsd": round(sum_iso, 2),
            "additiveExpectationUsd": round(base_mean + sum_iso, 2),
            "jointDeltaUsd": round(joint_delta, 2),
            "jointActualUsd": round(joint_mean, 2),
            "interactionDeltaUsd": round(joint_delta - sum_iso, 2),
        }
    return out


# ---------------------------------------------------------------------------
# Diagnostic live-PAPER panels: Dec 21-24 (/tmp/bayn-current) & Dec 28 (/tmp/bayn-session)
# ---------------------------------------------------------------------------


def eval_dec21_24_diagnostic(current_dir: Path) -> dict[str, Any]:
    """Reconcile Dec 21-24 mixed v59 PAPER sessions and test EPL50 & unclamped entry on 1s quotes."""
    _verify_sha256sums(current_dir)
    paper_rows = list(csv.DictReader((current_dir / "paper.csv").open(encoding="utf-8")))
    order_rows = list(csv.DictReader((current_dir / "orders.csv").open(encoding="utf-8")))
    bound_rows = json.loads((current_dir / "scratch/bound-answers.json").read_text("utf-8"))

    # Reconstruct actual round trips from paper.csv
    inv: dict[str, float] = defaultdict(float)
    open_rt: dict[str, dict[str, Any]] = {}
    rts: list[dict[str, Any]] = []
    for row in paper_rows:
        sym = row["symbol"]
        qty = float(row["shares"])
        px = float(row["price_usd"])
        signed = qty if row["side"] == "BUY" else -qty
        prev = inv[sym]
        nxt = round(prev + signed, 6)
        t = row["fill_utc"]
        if prev == 0.0:
            open_rt[sym] = {
                "day": t[:10],
                "sym": sym,
                "side": "LONG" if signed > 0 else "SHORT",
                "entries": [(qty, px, t)],
                "exits": [],
            }
        elif (prev > 0 and signed > 0) or (prev < 0 and signed < 0):
            open_rt[sym]["entries"].append((qty, px, t))
        else:
            open_rt[sym]["exits"].append((qty, px, t))
            if nxt == 0.0:
                rts.append(open_rt.pop(sym))
        inv[sym] = nxt

    dates = ["2026-12-21", "2026-12-22", "2026-12-23", "2026-12-24"]
    base_gross = {d: 0.0 for d in dates}
    epl_gross = {d: 0.0 for d in dates}
    epl_details: list[dict[str, Any]] = []
    for rt in rts:
        day, sym, side = rt["day"], rt["sym"], rt["side"]
        long = side == "LONG"
        sign = 1 if long else -1
        qty = round(sum(q for q, _, _ in rt["entries"]))
        cost_m = round(sum(q * p for q, p, _ in rt["entries"]) * 1_000_000)
        exit_m = round(sum(q * p for q, p, _ in rt["exits"]) * 1_000_000)
        act_g = sign * (exit_m - cost_m) / 1e6
        base_gross[day] += act_g
        t_in = max(_iso_to_ms(t) for _, _, t in rt["entries"])
        t_out = min(_iso_to_ms(t) for _, _, t in rt["exits"])
        by_tick: dict[int, tuple[int, int, int, int, int, int]] = {}
        with (current_dir / f"scratch/price-tape/{day}-{sym}-quotes.tsv").open(encoding="utf-8") as fh:
            for line in fh:
                p = line.rstrip("\n").split("\t")
                _, ev_ms, ing_ms = int(p[0]), int(p[1]), int(p[2])
                bid_m, bsz = round(float(p[3]) * 1_000_000), int(float(p[4]))
                ask_m, asz = round(float(p[5]) * 1_000_000), int(float(p[6]))
                if ing_ms <= t_in or ing_ms >= t_out or ev_ms <= t_in or ev_ms > ing_ms:
                    continue
                t1 = ((ing_ms + 999) // 1_000) * 1_000
                if t1 <= t_in or t1 >= t_out:
                    continue
                prev = by_tick.get(t1)
                if prev is None or (ing_ms, ev_ms) >= (prev[1], prev[0]):
                    by_tick[t1] = (ev_ms, ing_ms, bid_m, bsz, ask_m, asz)
        pts = [
            QuoteTracePoint(
                tick_ns=t1 * 1_000_000,
                event_ns=v[0] * 1_000_000,
                ingest_ns=v[1] * 1_000_000,
                price_micros=v[2] if long else v[4],
                opposite_price_micros=v[4] if long else v[2],
                displayed_shares=v[3] if long else v[5],
            )
            for t1, v in sorted(by_tick.items())
            if (t1 - v[0]) <= 10_000 and v[2] > 0 and v[4] >= v[2] and v[3] > 0 and v[5] > 0
        ]
        res = evaluate_executable_profit_lock(
            side=side,
            entry_notional_micros=cost_m,
            quantity_atoms=qty * QUANTITY_SCALE,
            entry_completed_ns=t_in * 1_000_000,
            first_exit_ns=t_out * 1_000_000,
            quotes=pts,
            policy=DEFAULT_EPL_POLICY,
        )
        new_g = act_g
        if res is not None and res.triggered_fill_micros is not None:
            exit_val = (res.triggered_fill_micros * qty) / 1e6
            new_g = sign * (res.triggered_fill_micros * qty - cost_m) / 1e6 - exit_val * 0.0002
        epl_gross[day] += new_g
        epl_details.append(
            {
                "date": day,
                "symbol": sym,
                "side": side,
                "shares": qty,
                "actualGrossUsd": round(act_g, 2),
                "epl50GrossUsd": round(new_g, 2),
                "deltaGrossUsd": round(new_g - act_g, 2),
                "armed": res.armed_tick_ns is not None if res else False,
                "triggered": res.triggered_tick_ns is not None if res else False,
                "rejectedWideStubs": res.rejected_wide_spread_samples if res else 0,
            }
        )

    # Check posted fees from CurrentJev.md reconciliation ($4.12) & inference ($0.012993)
    posted_fees_usd = 4.12
    total_gross = sum(base_gross.values())
    total_net = total_gross - posted_fees_usd - ESTIMATED_JEV_BILL_4D_USD
    order_outcomes = Counter(r["terminal_outcome"] for r in order_rows)
    intent_rows = [r for r in bound_rows if r.get("intent")]
    return {
        "panel": "DIAG_DEC21_24_1S",
        "diagnosticOnly": True,
        "eligibleSessions": 4,
        "dates": dates,
        "validJevAnswers": len(bound_rows),
        "intentCount": len(intent_rows),
        "orderOutcomes": dict(order_outcomes),
        "roundTrips": len(rts),
        "actualGrossUsd": round(total_gross, 2),
        "postedFeesUsd": posted_fees_usd,
        "inferenceUsd": ESTIMATED_JEV_BILL_4D_USD,
        "actualNetUsd": round(total_net, 2),
        "actualNetPerDayUsd": round(total_net / 4.0, 2),
        "exBestWinnerNetUsd": round(total_net - max(d["actualGrossUsd"] for d in epl_details), 2),
        "perDateGrossUsd": {d: round(base_gross[d], 2) for d in dates},
        "epl50GrossUsd": round(sum(epl_gross.values()), 2),
        "epl50DeltaGrossPerDayUsd": round((sum(epl_gross.values()) - total_gross) / 4.0, 2),
        "trades": epl_details,
    }


def eval_dec28_diagnostic(session_dir: Path) -> dict[str, Any]:
    """Reconcile Dec 28 PAPER session (6 trades, 33 fills, $513.06 gross) and risk-gap latencies."""
    _verify_sha256sums(session_dir)
    fills: dict[str, dict[str, Any]] = defaultdict(lambda: {"buys": [], "sells": [], "sym": ""})
    for row in csv.DictReader((session_dir / "fills.psv").open(encoding="utf-8"), delimiter="|"):
        n = row["n"]
        fills[n]["sym"] = row["symbol"]
        rec = (int(row["qty_atoms"]), int(row["price_atoms"]), _iso_to_ns(row["at"]))
        (fills[n]["buys"] if row["side"] == "BUY" else fills[n]["sells"]).append(rec)

    risk_gaps = list(csv.DictReader((session_dir / "risk-gap.psv").open(encoding="utf-8"), delimiter="|"))
    flat_row = next(csv.DictReader((session_dir / "flat.psv").open(encoding="utf-8"), delimiter="|"))
    quotes_by_sym: dict[str, list[tuple[int, int, int, int, int, int]]] = defaultdict(list)
    with gzip.open(session_dir / "iex.tsv.gz", "rt", encoding="utf-8") as fh:
        for line in fh:
            p = line.rstrip("\n").split("\t")
            quotes_by_sym[p[0]].append((int(p[1]), int(p[2]), int(p[3]), int(p[4]), int(p[5]), int(p[6])))

    tot_act = 0.0
    tot_epl = 0.0
    per_trade: list[dict[str, Any]] = []
    for n in sorted(fills.keys(), key=int):
        tr = fills[n]
        sym = tr["sym"]
        qty_atoms = sum(q for q, _, _ in tr["buys"])
        qty_shares = qty_atoms // QUANTITY_SCALE
        cost_m = sum((q * p) // 1_000_000_000_000 for q, p, _ in tr["buys"])
        exit_m = sum((q * p) // 1_000_000_000_000 for q, p, _ in tr["sells"])
        act_g = (exit_m - cost_m) / 1e6
        tot_act += act_g
        start_ns = max(t for _, _, t in tr["buys"])
        end_ns = min(t for _, _, t in tr["sells"])
        by_sec: dict[int, tuple[int, int, int, int, int, int]] = {}
        for ev, ing, bid, ask, bs, as_ in quotes_by_sym[sym]:
            if ing <= start_ns or ing >= end_ns or ev <= start_ns or ev > ing:
                continue
            t1 = ((ing + 999_999_999) // 1_000_000_000) * 1_000_000_000
            if t1 >= end_ns:
                continue
            prev = by_sec.get(t1)
            if prev is None or (ing, ev) >= (prev[1], prev[0]):
                by_sec[t1] = (ev, ing, bid, ask, bs, as_)
        pts = [
            QuoteTracePoint(
                tick_ns=t1,
                event_ns=v[0],
                ingest_ns=v[1],
                price_micros=v[2],
                opposite_price_micros=v[3],
                displayed_shares=v[4],
            )
            for t1, v in sorted(by_sec.items())
            if (t1 - v[0]) <= 10_000_000_000 and v[2] > 0 and v[3] >= v[2] and v[4] > 0 and v[5] > 0
        ]
        res = evaluate_executable_profit_lock(
            side="LONG",
            entry_notional_micros=cost_m,
            quantity_atoms=qty_atoms,
            entry_completed_ns=start_ns,
            first_exit_ns=end_ns,
            quotes=pts,
            policy=DEFAULT_EPL_POLICY,
        )
        new_g = act_g
        if res is not None and res.triggered_fill_micros is not None:
            exit_val = (res.triggered_fill_micros * qty_shares) / 1e6
            new_g = (res.triggered_fill_micros * qty_shares - cost_m) / 1e6 - exit_val * 0.0002
        tot_epl += new_g
        rg = next((r for r in risk_gaps if r["n"] == n), {})
        per_trade.append(
            {
                "n": n,
                "symbol": sym,
                "shares": qty_shares,
                "actualGrossUsd": round(act_g, 2),
                "epl50GrossUsd": round(new_g, 2),
                "deltaGrossUsd": round(new_g - act_g, 2),
                "stopToFlatSec": float(rg["stop_to_flat"]) if rg.get("stop_to_flat") else None,
                "armed": res.armed_tick_ns is not None if res else False,
                "triggered": res.triggered_tick_ns is not None if res else False,
                "fullSizeConfirmed": res.triggered_full_size_confirmed if res else None,
                "rejectedWideSamples": res.rejected_wide_spread_samples if res else 0,
            }
        )
    return {
        "panel": "DIAG_DEC28_1S",
        "diagnosticOnly": True,
        "includedInPromotionGates": False,
        "flatStatus": flat_row["status"],
        "fillsCount": int(flat_row["fills"]),
        "actualGrossUsd": round(tot_act, 2),
        "flatReportedGrossUsd": round(float(flat_row["gross_usd"]), 2),
        "epl50GrossUsd": round(tot_epl, 2),
        "epl50DeltaGrossUsd": round(tot_epl - tot_act, 2),
        "maxStopToFlatSec": max(float(r["stop_to_flat"]) for r in risk_gaps),
        "minStopToFlatSec": min(float(r["stop_to_flat"]) for r in risk_gaps),
        "trades": per_trade,
    }


def eval_bayn_confirmed_diagnostic(confirmed_dir: Path) -> dict[str, Any]:
    """Parse verified 5-date control ledger and Dec 28 bound Jev answers from /tmp/bayn-confirmed."""
    ready_path = confirmed_dir / "READY"
    if not ready_path.is_file():
        raise FileNotFoundError(f"Missing READY marker in {confirmed_dir}")
    _verify_sha256sums(confirmed_dir)

    control_rows: list[dict[str, Any]] = []
    with (confirmed_dir / "control.csv").open(encoding="utf-8") as fh:
        for row in csv.DictReader(fh):
            control_rows.append(
                {
                    "date": row["date"],
                    "protocol": row["protocol"],
                    "cycles": int(row["cycles"]),
                    "fills": int(row["fills"]),
                    "grossUsd": float(row["gross_usd"]),
                    "chargesUsd": float(row["charges_usd"]),
                    "requests": int(row["requests"]),
                    "inferenceEstimateUsd": float(row["inference_estimate_usd"]),
                    "netUsd": float(row["net_usd"]),
                    "turnoverUsd": float(row["turnover_usd"]),
                }
            )
    n_days = len(control_rows)
    total_net = sum(r["netUsd"] for r in control_rows)
    expected = {f"2026-12-{day}" for day in (21, 22, 23, 24, 28)}
    if n_days != len(expected) or {r["date"] for r in control_rows} != expected:
        raise ValueError("Confirmed ledger must cover each of Dec 21-24 and 28 exactly once")
    if not all(math.isfinite(r["netUsd"]) for r in control_rows):
        raise ValueError("Confirmed ledger contains non-finite net returns")
    avg_net = total_net / n_days
    curr_rows = [r for r in control_rows if r["protocol"] == "f6b0f64f3302"]
    curr_total = sum(r["netUsd"] for r in curr_rows)
    curr_avg = curr_total / len(curr_rows) if curr_rows else None

    bound_answers = json.loads((confirmed_dir / "scratch/bound-answers.json").read_text(encoding="utf-8"))
    bound_count = sum(1 for r in bound_answers if r.get("binding") == "bound")
    unbound_count = sum(1 for r in bound_answers if r.get("binding") != "bound")
    intent_count = sum(1 for r in bound_answers if r.get("intent") is True)

    decision_rows = [
        json.loads(line)
        for line in (confirmed_dir / "decision.jsonl").read_text(encoding="utf-8").splitlines()
        if line.strip()
    ]
    b2s = sorted(
        r["sample"] - r["bar"] for r in decision_rows if r.get("sample") is not None and r.get("bar") is not None
    )
    s2d = sorted(
        r["dec"] - r["sample"] for r in decision_rows if r.get("dec") is not None and r.get("sample") is not None
    )

    def _pct(vals: list[int], q: float) -> float | None:
        if not vals:
            return None
        idx = min(len(vals) - 1, max(0, round(q * (len(vals) - 1))))
        return round(float(vals[idx]), 1)

    market_meta = json.loads((confirmed_dir / "current/market.json").read_text(encoding="utf-8"))
    market_digests = {entry["file"]: entry["sha256"] for entry in market_meta}

    return {
        "panel": "DIAG_DEC28_CONFIRMED",
        "diagnosticOnly": True,
        "includedInPromotionGates": False,
        "eligibleSessions": n_days,
        "controlRows": control_rows,
        "total5dNetUsd": round(total_net, 9),
        "avg5dNetPerDayUsd": round(avg_net, 9),
        "reference3xMixedPerDayUsd": round(3.0 * avg_net, 10) if avg_net > 0 else None,
        "currentProtocol": "f6b0f64f3302",
        "currentProtocolSessions": len(curr_rows),
        "currentProtocolTotalNetUsd": round(curr_total, 9),
        "currentProtocolAvgNetPerDayUsd": round(curr_avg, 9) if curr_avg is not None else None,
        "currentProtocolMultipleValid": bool(curr_avg is not None and curr_avg > 0),
        "dec28JevAnswersTotal": len(bound_answers),
        "dec28JevBoundCount": bound_count,
        "dec28JevUnboundCount": unbound_count,
        "dec28IntentCount": intent_count,
        "dec28DecisionRows": len(decision_rows),
        "dec28BarToSampleMsP50": _pct(b2s, 0.5),
        "dec28BarToSampleMsP95": _pct(b2s, 0.95),
        "dec28SampleToDecisionMsP50": _pct(s2d, 0.5),
        "dec28SampleToDecisionMsP95": _pct(s2d, 0.95),
        "marketTapeDigests": market_digests,
    }


# ---------------------------------------------------------------------------
# Causality self-test & markdown report renderer
# ---------------------------------------------------------------------------


def verify_causality_invariance(
    sessions: Sequence[XenonSessionData],
    *,
    spec: ContenderSpec | None = None,
) -> dict[str, Any]:
    """Scramble all bars strictly after minute 120 on one session and verify decisions <= 120 match."""
    if len(sessions) < 25:
        return {"passed": False, "reason": "insufficient sessions"}
    sample = sessions[:26]
    active_spec = spec or ContenderSpec(
        id="CAUSAL_TEST", description="causality", rolling_gate="strong_1x", exit_policy="epl_50_75_50"
    )
    base_res = replay_joint_1m(sample, active_spec, panel_name="CAUSALITY")
    # Perturb last session bars strictly after minute 120
    last = sample[-1]
    perturbed_bars: dict[str, dict[int, rxe.MinuteBar]] = {}
    for sym, bmap in last.bars_by_sym.items():
        nb: dict[int, rxe.MinuteBar] = {}
        for m, b in bmap.items():
            if m > 120:
                nb[m] = rxe.MinuteBar(
                    open=b.open * 1.5,
                    high=b.high * 1.6,
                    low=b.low * 1.4,
                    close=b.close * 1.5,
                    vwap=b.vwap * 1.5,
                    volume=b.volume * 2.0,
                )
            else:
                nb[m] = b
        perturbed_bars[sym] = nb
    pert_sessions = [
        *sample[:-1],
        XenonSessionData(date=last.date, total_minutes=last.total_minutes, bars_by_sym=perturbed_bars),
    ]
    pert_res = replay_joint_1m(pert_sessions, active_spec, panel_name="CAUSALITY")
    b_early = sorted(
        (t.symbol, t.side, t.entry_minute, t.entry_price, t.shares)
        for t in base_res.trades
        if t.session_date == last.date and t.entry_minute <= 120
    )
    p_early = sorted(
        (t.symbol, t.side, t.entry_minute, t.entry_price, t.shares)
        for t in pert_res.trades
        if t.session_date == last.date and t.entry_minute <= 120
    )
    return {"passed": b_early == p_early, "checkedDate": last.date, "earlyEntriesCount": len(b_early)}


def render_joint_markdown(report: Mapping[str, Any]) -> str:
    check = report.get("causalityCheck", {})
    if check.get("skipped", not check):
        status = "SKIPPED"
    elif check.get("passed") is False:
        status = "FAIL"
    elif check.get("passed") is not True or not check.get("earlyEntriesCount"):
        status = "INCONCLUSIVE"
    else:
        status = "PASS"
    lines: list[str] = [
        "# Bayn Jev/Xenon v59 Joint Replay & Falsification Control Sheet",
        "",
        f"- **Schema**: `{report['schemaVersion']}`",
        (
            "- **Replay assumptions**: `$93,005.28`, per-contender buying power, "
            "`1.5x` short collateral, `v56PortfolioRiskPolicy` (`4` pos, `2.5x` gross, `1.667x` net, "
            "`375bp` open risk, `2`/cluster/dir, `400bp` DD halt), `bayn.execution-risk-policy.v7` + "
            "`#17765` bracket-risk fence (`$232,264` gross, `$154,873` net, `$139,358` order, "
            "`$4,000` daily loss, `$10,000` DD)."
        ),
        f"- **Causality Self-Test** (DEV reference only) `{status}` "
        f"(`{check.get('checkedDate', 'unavailable')}`, "
        f"early entries `{check.get('earlyEntriesCount', 'unavailable')}`)",
        "",
        "## 1. Contender Interface & Controls (Drop-In Ready)",
        "",
        "Feed contenders as JSON file(s) matching `ContenderSpec` to `/tmp/bayn-contenders/` and rerun:",
        "",
        "```bash",
        "cd services/bayn/research && PYTHONPATH=src python3 -m bayn_research.jev.joint_v59_replay \\",
        "  --contenders /tmp/bayn-contenders \\",
        "  --panels DEV_SIP_1M_2024_2025,CHRON_SIP_1M_2026,CHRON_HFT_5S_2026 \\",
        "  --out-json /tmp/joint-metrics.json --out-md /tmp/joint.md --out-per-date /tmp/joint-per-date.tsv",
        "```",
        "",
        "Minimal contender JSON schema:",
        "",
        "```json",
        json.dumps(
            {
                "id": "MY_CONTENDER",
                "description": "Short hypothesis statement",
                "rolling_gate": "current | retire_off | strong_1x | fixed_m180 | p2_single_leg | custom",
                "entry_execution": "clamped_touch | unclamped_10bp | unclamped_10bp_wide_20bp",
                "exit_policy": "base | wh_0bp | mg_50_75_50 | wh_mg_50_75_50 | epl_50_75_50 | wh_epl_50_75_50",
                "reentry_policy": "off | post_win_same_max2",
                "sizing_policy": "xenon_waterfall | alloc_edge_cash_qp | alloc_edge_pure_qp | rolling_signal_strength",
                "extra_sleeves": "none | ovid_a2",
                "risk_accounting_fix": "current_17765 | fixed_17776",
                "opening_fill_policy": "normal | no_opening_fills",
                "confirm_grace_move": "bool (default false) checks delayed legs against the original 30m anchor",
                "source": "PR # or branch",
            },
            indent=2,
        ),
        "```",
        "",
        "Frozen controls & falsification gates:",
        (
            "- `B0_V59_LIVE` is the frozen v59 control before grace confirmation (sequential 1-order/min, grace=2, "
            "25bp anti-chase, clamped touch, base exits, `#17765` bracket-risk)."
        ),
        (
            "- Each return uses that contender's complete dates. Paired deltas use common complete dates "
            "(including idle and loss days), "
            "after effective-dated SEC/CAT/TAF fees + Jev bill + `0/2/3/5/10 bp/side` cost grid."
        ),
        (
            "- Panels strictly separated: **Historical DEV** (`2016-2023`, `2024-2025`), "
            "**Chronological Test** (`2026 SIP 1m`, `2026 IEX 1m`, `2026 HFT 5s`), "
            "**Diagnostic Only** (`Dec 21-24`, `Dec 28`)."
        ),
        (
            "- Reject any candidate that relies on additive stacking of isolated effects, "
            "future leakage, missing-data drops, or a single winner day/symbol."
        ),
        "",
    ]

    # Diagnostics section
    if report.get("unavailablePanels"):
        lines.extend(["Requested panels without input data: " + ", ".join(report["unavailablePanels"]), ""])
    if report.get("diagnostics"):
        lines.append("## 2. Live PAPER Reconciliation & Diagnostics (NOT Promotion Evidence)")
        lines.append("")
        d21 = report["diagnostics"].get("DIAG_DEC21_24_1S")
        if d21:
            lines.append(
                f"- **Dec 21-24**: `{d21['roundTrips']}` trips across {d21['eligibleSessions']} eligible dates, "
                f"`{d21['validJevAnswers']}` Jev answers, `{d21['intentCount']}` intents, "
                f"orders `{d21['orderOutcomes']}`. Actual gross `${d21['actualGrossUsd']:.2f}`, "
                f"fees `${d21['postedFeesUsd']:.2f}`, inference `${d21['inferenceUsd']:.6f}` -> "
                f"**net `${d21['actualNetUsd']:.2f}` (`${d21['actualNetPerDayUsd']:.2f}/d`)**. "
                f"Ex-best winner: **`${d21['exBestWinnerNetUsd']:.2f}`**. "
                f"EPL50 quote trace delta gross: `${d21['epl50DeltaGrossPerDayUsd']:+.2f}/d`."
            )
        d28 = report["diagnostics"].get("DIAG_DEC28_1S")
        if d28:
            lines.append(
                f"- **Dec 28**: `{d28['flatStatus']}`, `{d28['fillsCount']}` fills, `{len(d28['trades'])}` trades. "
                f"Actual gross **`${d28['actualGrossUsd']:.2f}`** (flat.psv `${d28['flatReportedGrossUsd']:.2f}`). "
                f"Stop-to-flat risk gap: **`{d28['minStopToFlatSec']:.2f}s`-`{d28['maxStopToFlatSec']:.2f}s`**. "
                f"EPL50 quote trace delta gross: **`${d28['epl50DeltaGrossUsd']:+.2f}`**."
            )
        dc = report["diagnostics"].get("DIAG_DEC28_CONFIRMED")
        if dc:
            ref_3x = dc["reference3xMixedPerDayUsd"]
            ref_3x_str = f"${ref_3x:.10f}/d" if ref_3x is not None else "unavailable"
            cur_avg = dc["currentProtocolAvgNetPerDayUsd"]
            cur_avg_str = f"${cur_avg:.5f}/d" if cur_avg is not None else "unavailable"
            lines.append(
                f"- **5-Date Ledger & Dec 28 Bound Answers**: "
                f"`{dc['eligibleSessions']}` sessions net **`${dc['total5dNetUsd']:.9f}`** "
                f"(`${dc['avg5dNetPerDayUsd']:.3f}/d`, 3x ref `{ref_3x_str}`), "
                f"Dec 28 protocol `{dc['currentProtocol']}` (`{dc['currentProtocolSessions']}`d): "
                f"**`{cur_avg_str}`** "
                f"(multiple valid: `{dc['currentProtocolMultipleValid']}`). "
                f"Dec 28 Jev answers: `{dc['dec28JevAnswersTotal']}` (`{dc['dec28JevBoundCount']}` bound, "
                f"`{dc['dec28JevUnboundCount']}` unbound no-decision, `{dc['dec28IntentCount']}` intents); "
                f"bar-to-sample p50/p95 `{dc['dec28BarToSampleMsP50']}/{dc['dec28BarToSampleMsP95']}` ms, "
                f"sample-to-decision p50/p95 "
                f"`{dc['dec28SampleToDecisionMsP50']}/{dc['dec28SampleToDecisionMsP95']}` ms."
            )
        lines.append("")

    # Main panels
    lines.append("## 3. Joint Replay Matrix Across Panels (Net USD/Session)")
    lines.append("")
    for pname, pdata in report.get("panels", {}).items():
        if pname == "DEV_SIP_5M_2016_2023":
            lines.append(f"### `{pname}` (Historical DEV, standalone afternoon sleeves)")
            lines.append("| Variant | Complete/Total | Trades | Gross $/d | Net@3bp $/d | SR@3bp | Pos Years |")
            lines.append("|---|---:|---:|---:|---:|---:|---:|")
            for vid, v in pdata.items():
                comp = v["completeSessions"]
                if not comp:
                    lines.append(f"| `{vid}` | 0/{v['sessions']} | No complete sessions |" + " — |" * 4)
                    continue
                g_d = v["grossUsd"] / comp
                n_d = v["netUsdAt3bp"] / comp
                lines.append(
                    f"| `{vid}` | {v['completeSessions']}/{v['sessions']} | {v['trades']} | "
                    f"{g_d:+.2f} | {n_d:+.2f} | {v['netSharpeAt3bp']:+.3f} | {v['positiveYears']} |"
                )
            lines.append("")
            continue
        lines.append(f"### `{pname}`")
        summaries = pdata.get("summaries", {})
        if not summaries:
            lines.append("_No data_")
            lines.append("")
            continue
        lines.append(
            "| Contender | Comp/Elig | Tr | Fill% | Net@0 | Net@2 | Net@3 | Net@5 "
            "| d@3 vs B0 | pFlip | SR@3 | DD@3 | exB3 | LOSOmin | p95BP | p95Rbp |"
        )
        lines.append("|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|")
        for cid, s in summaries.items():
            cg = s["costGrid"]
            pd = s.get("pairedDeltaAt3bp")
            d_str = f"{pd['deltaMeanPerDayUsd']:+.2f}" if pd else "-"
            p_str = f"{pd['pSignFlip']:.4f}" if pd else "-"
            f_str = f"{s['fillRate'] * 100:.1f}%" if s["fillRate"] is not None else "-"
            cid_label = f"{cid} [{s['openingFillPolicy']}]" if s.get("openingFillPolicy", "normal") != "normal" else cid
            if s.get("confirmGraceMove"):
                cid_label += " [grace confirmed]"
            if s.get("sizingPolicy") == "rolling_signal_strength":
                cid_label += " [signal sized]"
            if not s["completeSessions"]:
                lines.append(
                    f"| `{cid_label}` | 0/{s['eligibleSessions']} | No complete sessions | {f_str} |" + " — |" * 12
                )
                continue
            ex3 = s["exBest3PerDayUsdAt3bp"]
            ex3_str = f"{ex3:+.2f}" if ex3 is not None else "—"
            lines.append(
                f"| `{cid_label}` | {s['completeSessions']}/{s['eligibleSessions']} | {s['trades']} | {f_str} | "
                f"{cg['0']['meanPerDayUsd']:+.2f} | {cg['2']['meanPerDayUsd']:+.2f} | "
                f"**{cg['3']['meanPerDayUsd']:+.2f}** | {cg['5']['meanPerDayUsd']:+.2f} | "
                f"{d_str} | {p_str} | {cg['3']['sharpe']:+.2f} | {s['maxDrawdownUsdAt3bp']:.0f} | "
                f"{ex3_str} | {s['losoMinPerDayUsdAt3bp']:+.2f} | "
                f"{s['p95BpUtil'] * 100:.1f}% | {s['p95RiskUtilBps']:.0f} |"
            )
        lines.append("")
        # Binding constraints & sleeve breakdown for B0
        b0 = summaries.get("B0_V59_LIVE")
        if b0 and b0["completeSessions"]:
            lines.append(f"**B0_V59_LIVE Binding Constraints (`{pname}`)**: `{b0['bindingCounts']}`")
            lines.append(
                f"**B0_V59_LIVE Sleeves @3bp**: `{b0['sleeveBreakdownAt3bp']}` | "
                f"**Directions**: `{b0['directionBreakdownAt3bp']}` | "
                f"**Giveback mean/p90 bp**: `{b0['meanGivebackBps']}/{b0['p90GivebackBps']}`"
            )
            lines.append("")
        # Interaction deltas
        inters = pdata.get("interactions", {})
        if inters:
            lines.append(f"**Interaction Deltas (`{pname}`, Joint - Additive)**:")
            lines.append(
                "| Joint Stack | Sum Isolated d | Additive Exp | Joint Actual | Joint d | Interaction (Joint-Sum) |"
            )
            lines.append("|---|---:|---:|---:|---:|---:|")
            for jid, iv in inters.items():
                lines.append(
                    f"| `{jid}` | {iv['sumIsolatedDeltasUsd']:+.2f} | {iv['additiveExpectationUsd']:+.2f} | "
                    f"{iv['jointActualUsd']:+.2f} | {iv['jointDeltaUsd']:+.2f} | **{iv['interactionDeltaUsd']:+.2f}** |"
                )
            lines.append("")

    return "\n".join(lines) + "\n"


def _write_per_date_tsv(results: Sequence[JointReplayResult], out_path: Path) -> None:
    out_path.parent.mkdir(parents=True, exist_ok=True)
    with out_path.open("w", encoding="utf-8", newline="") as fh:
        w = csv.writer(fh, delimiter="\t")
        w.writerow(
            [
                "panel",
                "contender_id",
                "date",
                "complete",
                "trades",
                "gross_usd",
                "fees_usd",
                "turnover_usd",
                "net_2bp",
                "net_3bp",
                "net_5bp",
                "peak_gross_util",
                "peak_bp_util",
                "peak_risk_bps",
            ]
        )
        for res in results:
            inc = set(res.incomplete_sessions)
            for d in res.dates:
                if d in inc:
                    w.writerow([res.panel, res.contender_id, d, "0", *([""] * 10)])
                    continue
                g = res.daily_gross[d]
                f = res.daily_fees[d]
                t = res.daily_turnover[d]
                w.writerow(
                    [
                        res.panel,
                        res.contender_id,
                        d,
                        "1",
                        res.daily_trades[d],
                        f"{g:.4f}",
                        f"{f:.4f}",
                        f"{t:.4f}",
                        f"{g - f - t * 0.0002 - ESTIMATED_JEV_COST_PER_SESSION_USD:.4f}",
                        f"{g - f - t * 0.0003 - ESTIMATED_JEV_COST_PER_SESSION_USD:.4f}",
                        f"{g - f - t * 0.0005 - ESTIMATED_JEV_COST_PER_SESSION_USD:.4f}",
                        f"{res.daily_peak_gross_util[d]:.4f}",
                        f"{res.daily_peak_bp_util[d]:.4f}",
                        f"{res.daily_peak_risk_util[d]:.2f}",
                    ]
                )


_FORK_PANEL_CTX: dict[str, Any] = {}


def _fork_worker(spec: ContenderSpec) -> JointReplayResult:
    ctx = _FORK_PANEL_CTX
    return replay_joint_1m(
        ctx["sessions"],
        spec,
        panel_name=ctx["panel_name"],
        scored_dates=ctx["scored_dates"],
        q_panels=ctx["q_panels"],
        t_panels=ctx["t_panels"],
        hft_latency_ms=ctx["hft_latency_ms"],
    )


def _run_panel_contenders(
    sessions: Sequence[XenonSessionData],
    contenders: Sequence[ContenderSpec],
    *,
    panel_name: str,
    scored_dates: frozenset[str],
    q_panels: Mapping[tuple[str, str], Mapping[int, HftQuoteBucket5s]] | None = None,
    t_panels: Mapping[tuple[str, str], Mapping[int, HftTradeBucket5s]] | None = None,
    hft_latency_ms: int = rxe.HFT_LATENCY_MS,
) -> list[JointReplayResult]:
    if len(contenders) <= 1:
        return [
            replay_joint_1m(
                sessions,
                spec,
                panel_name=panel_name,
                scored_dates=scored_dates,
                q_panels=q_panels,
                t_panels=t_panels,
                hft_latency_ms=hft_latency_ms,
            )
            for spec in contenders
        ]
    _FORK_PANEL_CTX.clear()
    _FORK_PANEL_CTX.update(
        sessions=sessions,
        panel_name=panel_name,
        scored_dates=scored_dates,
        q_panels=q_panels,
        t_panels=t_panels,
        hft_latency_ms=hft_latency_ms,
    )
    max_workers = min(len(contenders), 16)
    try:
        with ProcessPoolExecutor(max_workers=max_workers, mp_context=get_context("fork")) as ex:
            results = list(ex.map(_fork_worker, contenders))
    finally:
        _FORK_PANEL_CTX.clear()
    return results


def run_joint_study(
    *,
    contenders: Sequence[ContenderSpec],
    panels: Sequence[str],
    compound_vault: Path = DEFAULT_COMPOUND_VAULT,
    hft_vault: Path = DEFAULT_HFT_VAULT,
    current_dir: Path = DEFAULT_CURRENT_DIR,
    session_dir: Path = DEFAULT_SESSION_DIR,
    confirmed_dir: Path = DEFAULT_CONFIRMED_DIR,
    hft_latency_ms: int = rxe.HFT_LATENCY_MS,
) -> tuple[dict[str, Any], list[JointReplayResult]]:
    want = set(panels)
    if not want or len(want) != len(panels) or want.difference(ALL_PANELS):
        raise ValueError(f"Select one or more distinct known panels from {ALL_PANELS}, got {panels}")
    _validate_contenders(contenders)
    _validate_hft_latency(hft_latency_ms)
    digests = rxe.verify_vaults(compound_vault, hft_vault)
    panel_outputs: dict[str, Any] = {}
    all_results: list[JointReplayResult] = []
    diagnostics: dict[str, Any] = {}
    causality: dict[str, Any] = {"passed": None, "skipped": True}

    # Diagnostic live-PAPER panels
    if "DIAG_DEC21_24_1S" in want and current_dir.is_dir():
        diagnostics["DIAG_DEC21_24_1S"] = eval_dec21_24_diagnostic(current_dir)
    if "DIAG_DEC28_1S" in want and session_dir.is_dir():
        diagnostics["DIAG_DEC28_1S"] = eval_dec28_diagnostic(session_dir)
    if "DIAG_DEC28_CONFIRMED" in want and (confirmed_dir / "READY").is_file():
        diagnostics["DIAG_DEC28_CONFIRMED"] = eval_bayn_confirmed_diagnostic(confirmed_dir)

    sip_5m_path = compound_vault / "sip-multiyear/alpaca_sip_5m_rth_exact62_20160104_20231229.tsv.gz"
    cal_5m_path = compound_vault / "sip-multiyear/calendar_2016_2023.json"
    sip_1m_path = compound_vault / "sip-multiyear/alpaca_sip_1m_rth_bayn21_20240102_20261125.tsv.gz"
    cal_1m_path = compound_vault / "sip-multiyear/calendar_2024_2026.json"
    iex_1m_path = compound_vault / "live-ch/iex_1m_bars_20260824_20261218.tsv.gz"

    # 2016-2023 SIP 5m DEV standalone
    if "DEV_SIP_5M_2016_2023" in want:
        sip5m = rxe.load_sip_5m_dev_sessions(sip_5m_path, cal_5m_path)
        panel_outputs["DEV_SIP_5M_2016_2023"] = {
            v: rxe.replay_5m_standalone(
                sip5m, variant=v, cost_bps_per_side=HEADLINE_COST_BPS, equity_usd=REFERENCE_EQUITY_USD
            )
            for v in ("rolling", "fixed")
        }

    # Shared SIP 1m loader for 2024-2025 DEV and 2026 CHRON
    need_dev_1m = "DEV_SIP_1M_2024_2025" in want
    need_chron_1m = "CHRON_SIP_1M_2026" in want
    if need_dev_1m or need_chron_1m:
        pre2026 = load_sip_1m_pre2026_sessions(sip_1m_path, cal_1m_path)
        if need_dev_1m:
            scored_dev = frozenset(s.date for s in pre2026[rxe.WARMUP_SESSIONS :])
            causality = verify_causality_invariance(pre2026)
            p_res = _run_panel_contenders(
                pre2026,
                contenders,
                panel_name="DEV_SIP_1M_2024_2025",
                scored_dates=scored_dev,
            )
            all_results.extend(p_res)
            base_r = next((r for r in p_res if r.contender_id == "B0_V59_LIVE"), None)
            summaries = {r.contender_id: summarize_result(r, base_r) for r in p_res}
            # Holm-Bonferroni across challengers vs B0
            cids = [cid for cid in summaries if cid != "B0_V59_LIVE" and summaries[cid].get("pairedDeltaAt3bp")]
            if cids:
                adj = holm_bonferroni([summaries[cid]["pairedDeltaAt3bp"]["pSignFlip"] for cid in cids])
                for cid, pa in zip(cids, adj, strict=True):
                    summaries[cid]["pairedDeltaAt3bp"]["pHolm"] = round(pa, 4)
            panel_outputs["DEV_SIP_1M_2024_2025"] = {
                "summaries": summaries,
                "interactions": compute_interaction_deltas({r.contender_id: r for r in p_res}),
            }

        if need_chron_1m:
            sip_2026 = rxe.load_sip_1m_sessions_range(
                sip_1m_path,
                cal_1m_path,
                start_date_inclusive="2026-01-01",
                end_date_exclusive="2027-01-01",
            )
            combined_2026 = [*pre2026[-40:], *sip_2026]
            scored_2026 = frozenset(s.date for s in sip_2026)
            p_res = _run_panel_contenders(
                combined_2026,
                contenders,
                panel_name="CHRON_SIP_1M_2026",
                scored_dates=scored_2026,
            )
            all_results.extend(p_res)
            base_r = next((r for r in p_res if r.contender_id == "B0_V59_LIVE"), None)
            summaries = {r.contender_id: summarize_result(r, base_r) for r in p_res}
            cids = [cid for cid in summaries if cid != "B0_V59_LIVE" and summaries[cid].get("pairedDeltaAt3bp")]
            if cids:
                adj = holm_bonferroni([summaries[cid]["pairedDeltaAt3bp"]["pSignFlip"] for cid in cids])
                for cid, pa in zip(cids, adj, strict=True):
                    summaries[cid]["pairedDeltaAt3bp"]["pHolm"] = round(pa, 4)
            panel_outputs["CHRON_SIP_1M_2026"] = {
                "summaries": summaries,
                "interactions": compute_interaction_deltas({r.contender_id: r for r in p_res}),
            }

    # Shared IEX 1m loader for CHRON_IEX_1M_2026 and CHRON_HFT_5S_2026
    need_iex = "CHRON_IEX_1M_2026" in want
    need_hft = "CHRON_HFT_5S_2026" in want
    if need_iex or need_hft:
        iex_rth, _iex_pre, _iex_prev, _iex_gap = load_iex_bars(iex_1m_path)
        iex_dates = sorted({d for (_sym, d) in iex_rth})
        close_map = resolve_session_close_minutes(iex_dates)
        iex_sessions = build_xenon_sessions_from_rth_bars(iex_rth, close_map)
        if need_iex:
            scored_iex = frozenset(s.date for s in iex_sessions[rxe.WARMUP_SESSIONS :])
            p_res = _run_panel_contenders(
                iex_sessions,
                contenders,
                panel_name="CHRON_IEX_1M_2026",
                scored_dates=scored_iex,
            )
            all_results.extend(p_res)
            base_r = next((r for r in p_res if r.contender_id == "B0_V59_LIVE"), None)
            summaries = {r.contender_id: summarize_result(r, base_r) for r in p_res}
            panel_outputs["CHRON_IEX_1M_2026"] = {
                "summaries": summaries,
                "interactions": compute_interaction_deltas({r.contender_id: r for r in p_res}),
            }
        if need_hft:
            hft_dates = sorted(
                s.date
                for s in iex_sessions
                if "2026-11-16" <= s.date <= "2026-12-18" and s.date != rxe.HFT_MISSING_QUOTE_DATE
            )
            scored_hft = frozenset(hft_dates)
            q_panels, t_panels = rxe.load_hft_5s_panels_for_dates(hft_vault, XENON_CANDIDATE_SYMBOLS, scored_hft)
            p_res = _run_panel_contenders(
                iex_sessions,
                contenders,
                panel_name="CHRON_HFT_5S_2026",
                scored_dates=scored_hft,
                q_panels=q_panels,
                t_panels=t_panels,
                hft_latency_ms=hft_latency_ms,
            )
            all_results.extend(p_res)
            base_r = next((r for r in p_res if r.contender_id == "B0_V59_LIVE"), None)
            summaries = {r.contender_id: summarize_result(r, base_r) for r in p_res}
            panel_outputs["CHRON_HFT_5S_2026"] = {
                "summaries": summaries,
                "interactions": compute_interaction_deltas({r.contender_id: r for r in p_res}),
            }

    report: dict[str, Any] = {
        "schemaVersion": SCHEMA_VERSION,
        "unavailablePanels": sorted(want - panel_outputs.keys() - diagnostics.keys()),
        "referenceEquityUsd": REFERENCE_EQUITY_USD,
        "headlineCostBps": HEADLINE_COST_BPS,
        "hftLatencyMs": hft_latency_ms,
        "vaultDigests": digests,
        "causalityCheck": causality,
        "contenders": [asdict(c) for c in contenders],
        "diagnostics": diagnostics,
        "panels": panel_outputs,
    }
    return report, all_results


def _sha256_bytes(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def main(argv: Sequence[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Bayn Jev/Xenon v59 joint replay & falsification harness")
    parser.add_argument("--contenders", default=None, help="JSON file or directory of ContenderSpec JSONs")
    parser.add_argument("--panels", default=",".join(ALL_PANELS), help="Comma-separated panel names")
    parser.add_argument("--compound-vault", type=Path, default=DEFAULT_COMPOUND_VAULT)
    parser.add_argument("--hft-vault", type=Path, default=DEFAULT_HFT_VAULT)
    parser.add_argument("--current-dir", type=Path, default=DEFAULT_CURRENT_DIR)
    parser.add_argument("--session-dir", type=Path, default=DEFAULT_SESSION_DIR)
    parser.add_argument("--confirmed-dir", type=Path, default=DEFAULT_CONFIRMED_DIR)
    parser.add_argument("--hft-latency-ms", type=int, default=rxe.HFT_LATENCY_MS)
    parser.add_argument("--out-json", type=Path, default=DEFAULT_OUT_JSON)
    parser.add_argument("--out-md", type=Path, default=DEFAULT_OUT_MD)
    parser.add_argument("--out-per-date", type=Path, default=DEFAULT_OUT_PER_DATE)
    args = parser.parse_args(argv)

    contenders = load_contenders(args.contenders)
    panels = [p.strip() for p in args.panels.split(",")]
    report, results = run_joint_study(
        contenders=contenders,
        panels=panels,
        compound_vault=args.compound_vault,
        hft_vault=args.hft_vault,
        current_dir=args.current_dir,
        session_dir=args.session_dir,
        confirmed_dir=args.confirmed_dir,
        hft_latency_ms=args.hft_latency_ms,
    )
    json_bytes = (json.dumps(report, indent=2, sort_keys=True, allow_nan=False) + "\n").encode("utf-8")
    args.out_json.parent.mkdir(parents=True, exist_ok=True)
    args.out_json.write_bytes(json_bytes)
    args.out_md.parent.mkdir(parents=True, exist_ok=True)
    args.out_md.write_text(render_joint_markdown(report), encoding="utf-8")
    _write_per_date_tsv(results, args.out_per_date)
    print(f"WROTE {args.out_json} sha256={_sha256_bytes(json_bytes)}")
    print(f"WROTE {args.out_md}")
    print(f"WROTE {args.out_per_date} ({len(results)} panel-contender series)")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
