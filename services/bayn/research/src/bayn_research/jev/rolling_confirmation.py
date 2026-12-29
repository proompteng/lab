"""Bounded causal counterfactual for cost-aware Rolling Xenon continuation confirmation.

Tests whether selectively admitting confirmed rolling ``P2_MID`` legs (instead of retiring every
rolling leg via ``L1_RETIRE_P2`` or admitting every raw rolling signal via ``B0_V59_LIVE``) adds
durable cost-adjusted edge after explicit regulatory fees and 2/3/5 bp per-side sensitivities.

Strictly causal & research-only:
  - Uses only trailing complete bars at indices ``<= decision_minute`` (zero lookahead).
  - Reuses the existing pure Xenon planner, risk/bracket checker, pricing helpers, and exit
    settlement from ``bayn_research.jev.joint_v59_replay`` / ``xenon_unseen_regime``.
  - Does NOT modify live TypeScript, ``joint_v59_replay.py``, policies, or capital authority.
  - All CLI outputs stay outside the checkout (default ``/tmp/rolling-confirmation*``).
"""

from __future__ import annotations

import argparse
import hashlib
import json
import math
from collections import Counter, defaultdict
from collections.abc import Mapping, Sequence
from dataclasses import asdict, dataclass
from pathlib import Path
from typing import Any, Literal, Protocol

import numpy as np

from bayn_research.jev.compound_stack_w2 import resolve_session_close_minutes
from bayn_research.jev.hft_ofi_microstructure import EXPECTED_COMPOUND_MANIFEST_SHA256, _sha256_file
from bayn_research.jev.jev_edge_study import holm_bonferroni
from bayn_research.jev.jev_metalabel_calibration import load_iex_bars
from bayn_research.jev.joint_v59_replay import (
    DEFAULT_COMPOUND_VAULT,
    ESTIMATED_JEV_COST_PER_SESSION_USD,
    GRACE_ANTI_CHASE_MAX_DRIFT_BPS,
    META_BY_SYM,
    META_TICKER_CUTOFF_DATE,
    MIN_ORDER_NOTIONAL_USD,
    REFERENCE_EQUITY_USD,
    SHORT_COLLATERAL_RATIO,
    ContenderSpec,
    JointReplayResult,
    JointTradeRecord,
    _check_portfolio_and_bracket_risk,
    _daily_net_series,
    _entry_limit_price,
    _finalize_position_exit,
    _stop_limit_price,
    replay_joint_1m,
    summarize_result,
)
from bayn_research.jev.rolling_xenon_economics import (
    HFT_ENTRY_LIMIT_OFFSET_BPS,
    ROLLING_LOOKBACK_MINUTES,
    WARMUP_SESSIONS,
    _bar_closes_volumes,
    _is_valid_minute_bar,
    _validate_strictly_increasing_sessions,
    circular_block_bootstrap_ci,
    is_rolling_xenon_minute,
    load_sip_1m_sessions_range,
    paired_block_sign_flip_p,
)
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
    build_xenon_sessions_from_rth_bars,
    load_sip_1m_pre2026_sessions,
)

SCHEMA_VERSION = "bayn.rolling-confirmation.v1"
SENSITIVITY_COST_BPS: tuple[float, ...] = (2.0, 3.0, 5.0)
HEADLINE_COST_BPS = 3.0
BOOTSTRAP_SEED = 20261229
# IWM is already in XENON_CANDIDATE_SYMBOLS; add SPY from the same vault for breadth confirmation.
VAULT_SYMBOLS_WITH_BREADTH: tuple[str, ...] = (*XENON_CANDIDATE_SYMBOLS, "SPY")
MAX_GRACE_MINUTES = 2
MIN_ER_BARS = 20

DEFAULT_OUT_JSON = Path("/tmp/rolling-confirmation-metrics.json")
DEFAULT_OUT_MD = Path("/tmp/rolling-confirmation.md")
DEFAULT_PANELS: tuple[str, ...] = (
    "DEV_SIP_1M_2024_2025",
    "CHRON_SIP_1M_2026",
    "CHRON_IEX_1M_2026",
)

BreadthMode = Literal["none", "spy_only", "spy_or_iwm", "spy_and_iwm"]

JOINT_REPLAY_HOOK_INTERFACE_DOC = """Minimal hook integration into joint_v59_replay.replay_joint_1m (~10 lines):

1. Add optional keyword-only parameter:
       rolling_confirmation_hook: RollingConfirmationHook | None = None
2. Track two per-session counters alongside `rolling_baskets`:
       admitted_p2_legs = 0
       admitted_p2_entry_notional_usd = 0.0
3. At rolling window origin (`is_roll_window` check, before `planner.on_bar`):
       if rolling_confirmation_hook is not None:
           dec = rolling_confirmation_hook(JointRollingHookContext(
               session=sess, decision_minute=m, origin_minute=m, order=None,
               completed_p2_baskets=rolling_baskets,
               admitted_p2_legs=admitted_p2_legs,
               admitted_p2_entry_notional_usd=admitted_p2_entry_notional_usd,
               benchmark_atr10_bps=q_atr,
           ))
           if not dec.admitted:
               if is_scored and dec.rejection_reason:
                   binding[f"rolling_confirm_{dec.rejection_reason}"] += 1
               continue
4. At `P2_ROLLING` grace-queue dispatch (after `sig_b` validation, before order submission):
       if rolling_confirmation_hook is not None and slv == "P2_ROLLING":
           dec = rolling_confirmation_hook(JointRollingHookContext(
               session=sess, decision_minute=m, origin_minute=orig_m, order=o,
               completed_p2_baskets=rolling_baskets,
               admitted_p2_legs=admitted_p2_legs,
               admitted_p2_entry_notional_usd=admitted_p2_entry_notional_usd,
               benchmark_atr10_bps=q_atr,
           ))
           if not dec.admitted:
               if is_scored and dec.rejection_reason:
                   binding[f"rolling_confirm_{dec.rejection_reason}"] += 1
               continue
5. Increment `admitted_p2_legs += 1` and `admitted_p2_entry_notional_usd += sh * ent_px` after fill.
"""


@dataclass(frozen=True)
class RollingConfirmationPolicy:
    """Typed, immutable policy for bounded causal rolling continuation confirmation."""

    variant_id: str
    description: str
    max_p2_baskets: int = 1
    max_p2_legs_per_session: int = 3
    max_rolling_entry_notional_usd: float | None = REFERENCE_EQUITY_USD
    max_signal_minute: int | None = 240
    min_vol_ratio: float = 0.25
    min_abs_rq_bps: float = 30.0
    require_grace_sign_match: bool = True
    min_grace_persistence_ratio: float = 0.60
    max_grace_adverse_drift_bps: float = GRACE_ANTI_CHASE_MAX_DRIFT_BPS
    breadth_mode: BreadthMode = "none"
    min_breadth_bps: float = 0.0
    min_qqq_er_30m: float | None = None
    require_symbol_alignment: bool = False
    min_symbol_30m_bps: float = 0.0
    require_qqq_vwap_alignment: bool = False
    assumed_slippage_bps_per_side: float = HEADLINE_COST_BPS
    regulatory_fee_bps: float = 0.35
    continuation_capture_coeff: float = 0.25
    breadth_bonus_bps: float = 4.0
    min_net_score_bps: float = 0.0
    passthrough: bool = False


@dataclass(frozen=True)
class RollingConfirmationObservation:
    """Strictly causal decision-time features extracted from complete bars <= decision_minute."""

    session_date: str
    decision_minute: int
    origin_minute: int
    symbol: str
    side: Literal["LONG", "SHORT"]
    base_half_spread_bps: float
    completed_p2_baskets: int
    admitted_p2_legs: int
    admitted_p2_entry_notional_usd: float
    planned_leg_notional_usd: float
    orig_rq_bps: float | None
    curr_rq_bps: float | None
    cum_rq_from_origin_lb_bps: float | None
    benchmark_atr10_bps: float | None
    spy_30m_bps: float | None
    iwm_30m_bps: float | None
    qqq_er_30m: float | None
    symbol_30m_bps: float | None
    qqq_close_vs_vwap_bps: float | None
    grace_adverse_drift_bps: float | None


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
    completed_p2_baskets: int
    admitted_p2_legs: int
    admitted_p2_entry_notional_usd: float
    benchmark_atr10_bps: float | None
    planned_leg_notional_override_usd: float | None = None


class RollingConfirmationHook(Protocol):
    """Protocol for an optional rolling-confirmation admission hook in joint replay."""

    def __call__(self, ctx: JointRollingHookContext) -> RollingConfirmationDecision: ...


# Fixed prespecified variants (zero post-hoc threshold tuning).
PASSTHROUGH_PARITY_POLICY = RollingConfirmationPolicy(
    variant_id="PARITY_B0_PASSTHROUGH",
    description="Passthrough parity control matching B0_V59_LIVE rolling behavior",
    max_p2_baskets=999,
    max_p2_legs_per_session=999,
    max_rolling_entry_notional_usd=None,
    max_signal_minute=None,
    min_vol_ratio=0.0,
    min_abs_rq_bps=0.0,
    require_grace_sign_match=False,
    min_grace_persistence_ratio=0.0,
    passthrough=True,
)

PRESPECIFIED_VARIANTS: tuple[RollingConfirmationPolicy, ...] = (
    RollingConfirmationPolicy(
        variant_id="RC1_GRACE_PERSIST_COST",
        description="1 basket/3 legs, <=1x equity entry cap, m<=240, grace sign+60% persist, cost-aware score",
        max_p2_baskets=1,
        max_p2_legs_per_session=3,
        max_rolling_entry_notional_usd=REFERENCE_EQUITY_USD,
        max_signal_minute=240,
        min_vol_ratio=0.25,
        min_abs_rq_bps=30.0,
        require_grace_sign_match=True,
        min_grace_persistence_ratio=0.60,
        breadth_mode="none",
    ),
    RollingConfirmationPolicy(
        variant_id="RC2_SPY_IWM_BREADTH",
        description="RC1 + SPY and IWM 30m breadth confirmation (>=5bp aligned)",
        max_p2_baskets=1,
        max_p2_legs_per_session=3,
        max_rolling_entry_notional_usd=REFERENCE_EQUITY_USD,
        max_signal_minute=240,
        min_vol_ratio=0.25,
        min_abs_rq_bps=30.0,
        require_grace_sign_match=True,
        min_grace_persistence_ratio=0.60,
        breadth_mode="spy_and_iwm",
        min_breadth_bps=5.0,
    ),
    RollingConfirmationPolicy(
        variant_id="RC3_BREADTH_PATH_VWAP",
        description="RC1 + 65% persist + SPY|IWM breadth>=5bp + QQQ ER30>=0.25 + symbol 30m + QQQ VWAP",
        max_p2_baskets=1,
        max_p2_legs_per_session=3,
        max_rolling_entry_notional_usd=REFERENCE_EQUITY_USD,
        max_signal_minute=240,
        min_vol_ratio=0.25,
        min_abs_rq_bps=30.0,
        require_grace_sign_match=True,
        min_grace_persistence_ratio=0.65,
        breadth_mode="spy_or_iwm",
        min_breadth_bps=5.0,
        min_qqq_er_30m=0.25,
        require_symbol_alignment=True,
        min_symbol_30m_bps=0.0,
        require_qqq_vwap_alignment=True,
    ),
    RollingConfirmationPolicy(
        variant_id="RC4_HIGH_CONVICTION_TIGHT_TURNOVER",
        description="1 basket/2 legs, <=0.65x equity cap, |rq|>=max(40,0.30*ATR), 70% persist, SPY&IWM>=10bp, ER>=0.30",
        max_p2_baskets=1,
        max_p2_legs_per_session=2,
        max_rolling_entry_notional_usd=round(0.65 * REFERENCE_EQUITY_USD, 2),
        max_signal_minute=240,
        min_vol_ratio=0.30,
        min_abs_rq_bps=40.0,
        require_grace_sign_match=True,
        min_grace_persistence_ratio=0.70,
        breadth_mode="spy_and_iwm",
        min_breadth_bps=10.0,
        min_qqq_er_30m=0.30,
        require_symbol_alignment=True,
        min_symbol_30m_bps=5.0,
        min_net_score_bps=2.0,
    ),
)


# ---------------------------------------------------------------------------
# Strictly causal feature extraction & deterministic cost-aware scoring
# ---------------------------------------------------------------------------


def _causal_return_bps(
    bars: Mapping[int, Any] | None,
    start_minute: int,
    end_minute: int,
    cutoff_minute: int,
) -> float | None:
    if bars is None or start_minute < 0 or end_minute < 0:
        return None
    if start_minute > cutoff_minute or end_minute > cutoff_minute:
        return None
    b_start = bars.get(start_minute)
    b_end = bars.get(end_minute)
    if not (_is_valid_minute_bar(b_start) and _is_valid_minute_bar(b_end)):
        return None
    if b_start.close <= 0.0:
        return None
    return (b_end.close / b_start.close - 1.0) * 10_000.0


def _causal_efficiency_ratio(
    bars: Mapping[int, Any] | None,
    start_minute: int,
    end_minute: int,
    cutoff_minute: int,
) -> float | None:
    if bars is None or start_minute < 0 or end_minute <= start_minute or end_minute > cutoff_minute:
        return None
    if not (_is_valid_minute_bar(bars.get(start_minute)) and _is_valid_minute_bar(bars.get(end_minute))):
        return None
    closes: list[float] = []
    for k in range(start_minute, end_minute + 1):
        bk = bars.get(k)
        if _is_valid_minute_bar(bk):
            closes.append(bk.close)
    if len(closes) < MIN_ER_BARS:
        return None
    net = abs(closes[-1] - closes[0])
    path = sum(abs(closes[i] - closes[i - 1]) for i in range(1, len(closes)))
    if path <= 1e-12:
        return 0.0
    return min(1.0, max(0.0, net / path))


def _causal_close_vs_vwap_bps(
    bars: Mapping[int, Any] | None,
    decision_minute: int,
) -> float | None:
    if bars is None or decision_minute < 0:
        return None
    bm = bars.get(decision_minute)
    if not _is_valid_minute_bar(bm):
        return None
    pv_sum = 0.0
    v_sum = 0.0
    for k in range(0, decision_minute + 1):
        bk = bars.get(k)
        if (
            _is_valid_minute_bar(bk)
            and math.isfinite(bk.volume)
            and bk.volume > 0.0
            and math.isfinite(bk.vwap)
            and bk.vwap > 0.0
        ):
            pv_sum += bk.vwap * bk.volume
            v_sum += bk.volume
    if v_sum <= 0.0:
        return None
    vwap = pv_sum / v_sum
    if vwap <= 0.0:
        return None
    return (bm.close / vwap - 1.0) * 10_000.0


def extract_rolling_confirmation_observation(
    session: XenonSessionData,
    *,
    decision_minute: int,
    origin_minute: int,
    symbol: str,
    side: Literal["LONG", "SHORT"],
    base_half_spread_bps: float,
    completed_p2_baskets: int,
    admitted_p2_legs: int,
    admitted_p2_entry_notional_usd: float,
    planned_leg_notional_usd: float,
    benchmark_atr10_bps: float | None,
    lookback_minutes: int = ROLLING_LOOKBACK_MINUTES,
) -> RollingConfirmationObservation:
    """Extract trailing-only features strictly from bars at indices ``<= decision_minute``."""
    cutoff = decision_minute
    qqq_bars = session.bars_by_sym.get("QQQ")
    spy_bars = session.bars_by_sym.get("SPY")
    iwm_bars = session.bars_by_sym.get("IWM")
    sym_bars = session.bars_by_sym.get(symbol)

    orig_lb = origin_minute - lookback_minutes
    curr_lb = decision_minute - lookback_minutes

    orig_rq = _causal_return_bps(qqq_bars, orig_lb, origin_minute, cutoff)
    curr_rq = _causal_return_bps(qqq_bars, curr_lb, decision_minute, cutoff)
    cum_rq = _causal_return_bps(qqq_bars, orig_lb, decision_minute, cutoff)
    spy_30m = _causal_return_bps(spy_bars, curr_lb, decision_minute, cutoff)
    iwm_30m = _causal_return_bps(iwm_bars, curr_lb, decision_minute, cutoff)
    sym_30m = _causal_return_bps(sym_bars, curr_lb, decision_minute, cutoff)
    qqq_er = _causal_efficiency_ratio(qqq_bars, curr_lb, decision_minute, cutoff)
    qqq_vs_vwap = _causal_close_vs_vwap_bps(qqq_bars, cutoff)

    if decision_minute == origin_minute:
        grace_drift: float | None = 0.0
    elif decision_minute > origin_minute:
        ret = _causal_return_bps(sym_bars, origin_minute, decision_minute, cutoff)
        side_sign = 1.0 if side == "LONG" else -1.0
        grace_drift = side_sign * ret if ret is not None else None
    else:
        grace_drift = None

    return RollingConfirmationObservation(
        session_date=session.date,
        decision_minute=decision_minute,
        origin_minute=origin_minute,
        symbol=symbol,
        side=side,
        base_half_spread_bps=base_half_spread_bps,
        completed_p2_baskets=completed_p2_baskets,
        admitted_p2_legs=admitted_p2_legs,
        admitted_p2_entry_notional_usd=admitted_p2_entry_notional_usd,
        planned_leg_notional_usd=planned_leg_notional_usd,
        orig_rq_bps=orig_rq,
        curr_rq_bps=curr_rq,
        cum_rq_from_origin_lb_bps=cum_rq,
        benchmark_atr10_bps=benchmark_atr10_bps,
        spy_30m_bps=spy_30m,
        iwm_30m_bps=iwm_30m,
        qqq_er_30m=qqq_er,
        symbol_30m_bps=sym_30m,
        qqq_close_vs_vwap_bps=qqq_vs_vwap,
        grace_adverse_drift_bps=grace_drift,
    )


def _is_valid_policy(policy: RollingConfirmationPolicy) -> bool:
    if (
        not isinstance(policy.max_p2_baskets, int)
        or policy.max_p2_baskets < 0
        or not isinstance(policy.max_p2_legs_per_session, int)
        or policy.max_p2_legs_per_session < 0
    ):
        return False
    if policy.max_rolling_entry_notional_usd is not None and (
        not math.isfinite(policy.max_rolling_entry_notional_usd) or policy.max_rolling_entry_notional_usd < 0.0
    ):
        return False
    if policy.max_signal_minute is not None and (
        not isinstance(policy.max_signal_minute, int) or policy.max_signal_minute < 0
    ):
        return False
    if policy.min_qqq_er_30m is not None and (
        not math.isfinite(policy.min_qqq_er_30m) or not (0.0 <= policy.min_qqq_er_30m <= 1.0)
    ):
        return False
    finite_nonneg = (
        policy.min_vol_ratio,
        policy.min_abs_rq_bps,
        policy.min_grace_persistence_ratio,
        policy.max_grace_adverse_drift_bps,
        policy.min_breadth_bps,
        policy.min_symbol_30m_bps,
        policy.assumed_slippage_bps_per_side,
        policy.regulatory_fee_bps,
        policy.continuation_capture_coeff,
        policy.breadth_bonus_bps,
    )
    if any(not math.isfinite(v) or v < 0.0 for v in finite_nonneg):
        return False
    return math.isfinite(policy.min_net_score_bps)


def score_rolling_continuation(
    obs: RollingConfirmationObservation,
    policy: RollingConfirmationPolicy,
) -> RollingConfirmationDecision:
    """Deterministic, typed, cost-aware continuation scoring function for rolling P2_MID legs."""
    is_grace = obs.decision_minute > obs.origin_minute
    cost_hurdle = 2.0 * (max(0.0, obs.base_half_spread_bps) + max(0.0, policy.assumed_slippage_bps_per_side)) + max(
        0.0, policy.regulatory_fee_bps
    )

    def _reject(
        reason: str,
        *,
        req_abs_rq: float | None = None,
        pers: float | None = None,
        edge: float = 0.0,
    ) -> RollingConfirmationDecision:
        return RollingConfirmationDecision(
            admitted=False,
            rejection_reason=reason,
            net_score_bps=edge - cost_hurdle,
            expected_edge_bps=edge,
            cost_hurdle_bps=cost_hurdle,
            required_abs_rq_bps=req_abs_rq,
            grace_persistence_ratio=pers,
            is_grace=is_grace,
        )

    if not _is_valid_policy(policy):
        return _reject("INVALID_POLICY")
    if (
        obs.origin_minute < 0
        or obs.decision_minute < obs.origin_minute
        or (obs.decision_minute - obs.origin_minute) > MAX_GRACE_MINUTES
    ):
        return _reject("INVALID_GRACE_WINDOW")

    side_sign = 1.0 if obs.side == "LONG" else -1.0
    if policy.passthrough:
        pers_diag: float | None = None
        if (
            obs.orig_rq_bps is not None
            and math.isfinite(obs.orig_rq_bps)
            and abs(obs.orig_rq_bps) > 0.0
            and obs.curr_rq_bps is not None
            and math.isfinite(obs.curr_rq_bps)
        ):
            pers_diag = (side_sign * obs.curr_rq_bps) / abs(obs.orig_rq_bps)
        return RollingConfirmationDecision(
            admitted=True,
            rejection_reason=None,
            net_score_bps=0.0,
            expected_edge_bps=cost_hurdle,
            cost_hurdle_bps=cost_hurdle,
            required_abs_rq_bps=None,
            grace_persistence_ratio=pers_diag,
            is_grace=is_grace,
        )

    # Turnover & session caps.
    if obs.completed_p2_baskets >= policy.max_p2_baskets:
        return _reject("P2_SESSION_CAP_REACHED")
    if obs.admitted_p2_legs >= policy.max_p2_legs_per_session:
        return _reject("P2_LEG_CAP_REACHED")
    if policy.max_rolling_entry_notional_usd is not None:
        if (
            not math.isfinite(obs.admitted_p2_entry_notional_usd)
            or not math.isfinite(obs.planned_leg_notional_usd)
            or obs.admitted_p2_entry_notional_usd < 0.0
            or obs.planned_leg_notional_usd < 0.0
        ):
            return _reject("INVALID_POLICY")
        if obs.admitted_p2_entry_notional_usd + obs.planned_leg_notional_usd > (
            policy.max_rolling_entry_notional_usd + 1e-6
        ):
            return _reject("P2_TURNOVER_CAP_REACHED")

    # Origin window timing & volatility-normalized benchmark signal.
    if policy.max_signal_minute is not None and obs.origin_minute > policy.max_signal_minute:
        return _reject("LATE_ROLLING_WINDOW")
    if obs.orig_rq_bps is None or not math.isfinite(obs.orig_rq_bps):
        return _reject("MISSING_BENCHMARK_SIGNAL")
    if obs.benchmark_atr10_bps is None or not math.isfinite(obs.benchmark_atr10_bps) or obs.benchmark_atr10_bps <= 0.0:
        return _reject("MISSING_BENCHMARK_ATR10")
    signed_orig_rq = side_sign * obs.orig_rq_bps
    if signed_orig_rq <= 0.0:
        return _reject("ORIGIN_SIGN_MISMATCH")
    req_abs_rq = max(policy.min_abs_rq_bps, policy.min_vol_ratio * obs.benchmark_atr10_bps)
    if abs(obs.orig_rq_bps) < req_abs_rq:
        return _reject("WEAK_VOL_NORMALIZED_SIGNAL", req_abs_rq=req_abs_rq)

    # Grace-tick checks: anti-chase, benchmark sign & persistence.
    persistence_ratio = 1.0
    signed_curr_rq = signed_orig_rq
    if is_grace:
        if obs.grace_adverse_drift_bps is None or not math.isfinite(obs.grace_adverse_drift_bps):
            return _reject("MISSING_GRACE_DRIFT", req_abs_rq=req_abs_rq)
        if obs.grace_adverse_drift_bps > policy.max_grace_adverse_drift_bps:
            return _reject("GRACE_ANTI_CHASE", req_abs_rq=req_abs_rq)
        if (
            obs.curr_rq_bps is None
            or not math.isfinite(obs.curr_rq_bps)
            or obs.cum_rq_from_origin_lb_bps is None
            or not math.isfinite(obs.cum_rq_from_origin_lb_bps)
        ):
            return _reject("MISSING_GRACE_BENCHMARK", req_abs_rq=req_abs_rq)
        signed_curr_rq = side_sign * obs.curr_rq_bps
        signed_cum_rq = side_sign * obs.cum_rq_from_origin_lb_bps
        persistence_ratio = signed_curr_rq / abs(obs.orig_rq_bps)
        if policy.require_grace_sign_match and (signed_curr_rq <= 0.0 or signed_cum_rq <= 0.0):
            return _reject("GRACE_SIGN_REVERSAL", req_abs_rq=req_abs_rq, pers=persistence_ratio)
        if persistence_ratio < policy.min_grace_persistence_ratio:
            return _reject("GRACE_PERSISTENCE_DECAY", req_abs_rq=req_abs_rq, pers=persistence_ratio)

    # Optional SPY / IWM breadth confirmation (fail-closed when required bars are missing).
    spy_ok = (
        obs.spy_30m_bps is not None
        and math.isfinite(obs.spy_30m_bps)
        and (side_sign * obs.spy_30m_bps >= policy.min_breadth_bps)
    )
    iwm_ok = (
        obs.iwm_30m_bps is not None
        and math.isfinite(obs.iwm_30m_bps)
        and (side_sign * obs.iwm_30m_bps >= policy.min_breadth_bps)
    )
    spy_present = obs.spy_30m_bps is not None and math.isfinite(obs.spy_30m_bps)
    iwm_present = obs.iwm_30m_bps is not None and math.isfinite(obs.iwm_30m_bps)
    if policy.breadth_mode == "spy_only":
        if not spy_present:
            return _reject("MISSING_BREADTH_BAR", req_abs_rq=req_abs_rq, pers=persistence_ratio)
        if not spy_ok:
            return _reject("BREADTH_UNCONFIRMED", req_abs_rq=req_abs_rq, pers=persistence_ratio)
    elif policy.breadth_mode == "spy_and_iwm":
        if not (spy_present and iwm_present):
            return _reject("MISSING_BREADTH_BAR", req_abs_rq=req_abs_rq, pers=persistence_ratio)
        if not (spy_ok and iwm_ok):
            return _reject("BREADTH_UNCONFIRMED", req_abs_rq=req_abs_rq, pers=persistence_ratio)
    elif policy.breadth_mode == "spy_or_iwm":
        if not (spy_present or iwm_present):
            return _reject("MISSING_BREADTH_BAR", req_abs_rq=req_abs_rq, pers=persistence_ratio)
        if not (spy_ok or iwm_ok):
            return _reject("BREADTH_UNCONFIRMED", req_abs_rq=req_abs_rq, pers=persistence_ratio)

    # Optional structural confirmations.
    if policy.min_qqq_er_30m is not None:
        if obs.qqq_er_30m is None or not math.isfinite(obs.qqq_er_30m):
            return _reject("MISSING_PATH_EFFICIENCY", req_abs_rq=req_abs_rq, pers=persistence_ratio)
        if obs.qqq_er_30m < policy.min_qqq_er_30m:
            return _reject("CHOPPY_BENCHMARK_PATH", req_abs_rq=req_abs_rq, pers=persistence_ratio)
    if policy.require_symbol_alignment:
        if obs.symbol_30m_bps is None or not math.isfinite(obs.symbol_30m_bps):
            return _reject("MISSING_SYMBOL_30M", req_abs_rq=req_abs_rq, pers=persistence_ratio)
        if side_sign * obs.symbol_30m_bps < policy.min_symbol_30m_bps:
            return _reject("SYMBOL_DIVERGENCE", req_abs_rq=req_abs_rq, pers=persistence_ratio)
    if policy.require_qqq_vwap_alignment:
        if obs.qqq_close_vs_vwap_bps is None or not math.isfinite(obs.qqq_close_vs_vwap_bps):
            return _reject("MISSING_VWAP_ALIGNMENT", req_abs_rq=req_abs_rq, pers=persistence_ratio)
        if side_sign * obs.qqq_close_vs_vwap_bps <= 0.0:
            return _reject("BELOW_SESSION_VWAP", req_abs_rq=req_abs_rq, pers=persistence_ratio)

    # Deterministic cost-aware continuation score.
    effective_rq = min(signed_orig_rq, signed_curr_rq)
    path_mult = (
        0.5 + 0.5 * min(1.0, max(0.0, obs.qqq_er_30m))
        if (obs.qqq_er_30m is not None and math.isfinite(obs.qqq_er_30m))
        else 0.75
    )
    pers_mult = min(1.0, max(0.0, persistence_ratio))
    both_breadth_ok = spy_ok and iwm_ok
    expected_edge = policy.continuation_capture_coeff * effective_rq * path_mult * pers_mult + (
        policy.breadth_bonus_bps if both_breadth_ok else 0.0
    )
    net_score = expected_edge - cost_hurdle
    if net_score < policy.min_net_score_bps:
        return _reject("BELOW_COST_HURDLE", req_abs_rq=req_abs_rq, pers=persistence_ratio, edge=expected_edge)
    return RollingConfirmationDecision(
        admitted=True,
        rejection_reason=None,
        net_score_bps=net_score,
        expected_edge_bps=expected_edge,
        cost_hurdle_bps=cost_hurdle,
        required_abs_rq_bps=req_abs_rq,
        grace_persistence_ratio=persistence_ratio,
        is_grace=is_grace,
    )


def make_rolling_confirmation_hook(policy: RollingConfirmationPolicy) -> RollingConfirmationHook:
    """Build a reusable RollingConfirmationHook for standalone or joint_v59_replay integration."""

    def _hook(ctx: JointRollingHookContext) -> RollingConfirmationDecision:
        if ctx.order is None:
            orig_rq = _causal_return_bps(
                ctx.session.bars_by_sym.get("QQQ"),
                ctx.origin_minute - ROLLING_LOOKBACK_MINUTES,
                ctx.origin_minute,
                ctx.decision_minute,
            )
            if orig_rq is None or not math.isfinite(orig_rq) or orig_rq == 0.0:
                if policy.passthrough:
                    return score_rolling_continuation(
                        extract_rolling_confirmation_observation(
                            ctx.session,
                            decision_minute=ctx.decision_minute,
                            origin_minute=ctx.origin_minute,
                            symbol="QQQ",
                            side="LONG",
                            base_half_spread_bps=META_BY_SYM["QQQ"].base_half_spread_bps,
                            completed_p2_baskets=ctx.completed_p2_baskets,
                            admitted_p2_legs=ctx.admitted_p2_legs,
                            admitted_p2_entry_notional_usd=ctx.admitted_p2_entry_notional_usd,
                            planned_leg_notional_usd=0.0,
                            benchmark_atr10_bps=ctx.benchmark_atr10_bps,
                        ),
                        policy,
                    )
                if ctx.completed_p2_baskets >= policy.max_p2_baskets:
                    reason = "P2_SESSION_CAP_REACHED"
                elif ctx.admitted_p2_legs >= policy.max_p2_legs_per_session:
                    reason = "P2_LEG_CAP_REACHED"
                elif policy.max_signal_minute is not None and ctx.origin_minute > policy.max_signal_minute:
                    reason = "LATE_ROLLING_WINDOW"
                else:
                    reason = "MISSING_BENCHMARK_SIGNAL"
                hurdle = 2.0 * (META_BY_SYM["QQQ"].base_half_spread_bps + policy.assumed_slippage_bps_per_side) + (
                    policy.regulatory_fee_bps
                )
                return RollingConfirmationDecision(
                    admitted=False,
                    rejection_reason=reason,
                    net_score_bps=-hurdle,
                    expected_edge_bps=0.0,
                    cost_hurdle_bps=hurdle,
                    required_abs_rq_bps=None,
                    grace_persistence_ratio=None,
                    is_grace=ctx.decision_minute > ctx.origin_minute,
                )
            side: Literal["LONG", "SHORT"] = "LONG" if orig_rq > 0.0 else "SHORT"
            obs = extract_rolling_confirmation_observation(
                ctx.session,
                decision_minute=ctx.decision_minute,
                origin_minute=ctx.origin_minute,
                symbol="QQQ",
                side=side,
                base_half_spread_bps=META_BY_SYM["QQQ"].base_half_spread_bps,
                completed_p2_baskets=ctx.completed_p2_baskets,
                admitted_p2_legs=ctx.admitted_p2_legs,
                admitted_p2_entry_notional_usd=ctx.admitted_p2_entry_notional_usd,
                planned_leg_notional_usd=0.0,
                benchmark_atr10_bps=ctx.benchmark_atr10_bps,
            )
            return score_rolling_continuation(obs, policy)

        order = ctx.order
        meta = META_BY_SYM.get(order.symbol)
        half_spread = meta.base_half_spread_bps if meta is not None else 2.0
        planned_notional = (
            ctx.planned_leg_notional_override_usd
            if ctx.planned_leg_notional_override_usd is not None
            else order.notional_usd
        )
        obs = extract_rolling_confirmation_observation(
            ctx.session,
            decision_minute=ctx.decision_minute,
            origin_minute=ctx.origin_minute,
            symbol=order.symbol,
            side=order.side,
            base_half_spread_bps=half_spread,
            completed_p2_baskets=ctx.completed_p2_baskets,
            admitted_p2_legs=ctx.admitted_p2_legs,
            admitted_p2_entry_notional_usd=ctx.admitted_p2_entry_notional_usd,
            planned_leg_notional_usd=planned_notional,
            benchmark_atr10_bps=ctx.benchmark_atr10_bps,
        )
        return score_rolling_continuation(obs, policy)

    return _hook


# ---------------------------------------------------------------------------
# Compact paired chronological 1m evaluator (reusing existing planner/risk)
# ---------------------------------------------------------------------------


def replay_rolling_confirmation_1m(
    sessions: Sequence[XenonSessionData],
    policy: RollingConfirmationPolicy,
    *,
    panel_name: str,
    scored_dates: frozenset[str] | None = None,
    equity_usd: float = REFERENCE_EQUITY_USD,
    meta_list: Sequence[XenonSymbolMeta] = XENON_SYMBOL_META,
) -> JointReplayResult:
    """Strictly causal 1m replay applying ``policy`` to rolling ``P2_MID`` origins & grace legs.

    Reuses ``XenonIntradayCorePlanner``, ``_check_portfolio_and_bracket_risk``, ``_entry_limit_price``,
    ``_stop_limit_price``, and ``_finalize_position_exit`` directly with base exits and unchanged
    v56/V7/#17765 risk controls (4x DTBP, 1.5x short collateral, post-stop cooldown, 1 order/min, grace=2).
    """
    _validate_strictly_increasing_sessions(sessions)
    scored_set = scored_dates if scored_dates is not None else frozenset(s.date for s in sessions)
    is_retire = (not policy.passthrough) and policy.max_p2_baskets == 0
    pol = PRENOON_XENON_V2C_POLICY if is_retire else DEFAULT_XENON_V2D_POLICY
    planner = XenonIntradayCorePlanner(pol)
    hook = make_rolling_confirmation_hook(policy)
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

        grace_queue: list[dict[str, Any]] = []
        open_pos: dict[str, dict[str, Any]] = {}
        stopped_sides: set[tuple[str, str]] = set()
        closed_rt_by_sym: dict[str, list[tuple[str, float]]] = defaultdict(list)
        counted_p2_origins: set[int] = set()
        rolling_baskets = 0
        admitted_p2_legs = 0
        admitted_p2_entry_notional = 0.0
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
            current_marks: dict[str, float] = {}
            for s in open_pos:
                bm = sess.bars_by_sym.get(s, {}).get(m)
                if _is_valid_minute_bar(bm):
                    current_marks[s] = bm.close

            # 1. Process base inline exits on open positions.
            for sym in list(open_pos.keys()):
                pos = open_pos[sym]
                if m < pos["entry_min"]:
                    continue
                b = sess.bars_by_sym.get(sym, {}).get(m)
                if not _is_valid_minute_bar(b):
                    session_incomplete = True
                    if is_scored:
                        binding["missing_active_position_bar"] += 1
                    continue
                side_s = 1.0 if pos["side"] == "LONG" else -1.0
                active_stop = pos["stop"]
                exit_px: float | None = None
                exit_reason: str | None = None
                if pos["pending_exit"] is not None:
                    exit_px = b.open
                    exit_reason = str(pos["pending_exit"])
                elif side_s > 0 and b.low <= active_stop:
                    exit_px = min(b.open, active_stop)
                    exit_reason = "STOP"
                elif side_s < 0 and b.high >= active_stop:
                    exit_px = max(b.open, active_stop)
                    exit_reason = "STOP"

                if exit_px is None:
                    if side_s * (b.close - pos["peak_close"]) > 0:
                        pos["peak_close"] = b.close
                    if side_s * (b.high if side_s > 0 else b.low) - side_s * pos["peak_high_fav"] > 0:
                        pos["peak_high_fav"] = b.high if side_s > 0 else b.low
                    if m >= pos["max_exit"] or m >= flatten_m:
                        exit_px = b.close
                        exit_reason = "TIME" if m < flatten_m else "FLATTEN"

                if exit_px is not None and exit_reason is not None:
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

            # Update intraday equity peak & utilization metrics.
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

            # 2. Phase-close exit latch (P2_MID).
            if m == phase_close and open_pos:
                for pos in open_pos.values():
                    if pos["sleeve"] == "P2_ROLLING" and not pos["wh_extended"]:
                        pos["pending_exit"] = "P2_EXIT"

            # 3. Expire stale grace-queue items (>2 minutes past originating minute).
            grace_queue = [item for item in grace_queue if m - item["origin_m"] <= MAX_GRACE_MINUTES]

            # 4. Generate opening signals (unchanged from B0_V59_LIVE).
            new_orders: list[tuple[XenonPlannedEnterOrder, str, int]] = []
            if m in (0, 1, 29):
                cm, vm, val_m = _bar_closes_volumes(sess, sym_names, m)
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
                for o in planned:
                    if isinstance(o, XenonPlannedExitOrder):
                        if o.symbol in open_pos:
                            open_pos[o.symbol]["pending_exit"] = o.tag
                    else:
                        new_orders.append((o, "OPENING", m))

            # Rolling P2_MID window check with confirmation hook.
            if is_rolling_xenon_minute(m, total_m) and not open_pos and not grace_queue:
                cm, vm, val_m = _bar_closes_volumes(sess, sym_names, m)
                lb = m - ROLLING_LOOKBACK_MINUTES
                if lb >= 0:
                    c_lb, _v_lb, _val_lb = _bar_closes_volumes(sess, sym_names, lb)
                    if is_retire:
                        if is_scored:
                            binding["rolling_gate_retire"] += 1
                    else:
                        win_dec = hook(
                            JointRollingHookContext(
                                session=sess,
                                decision_minute=m,
                                origin_minute=m,
                                order=None,
                                completed_p2_baskets=rolling_baskets,
                                admitted_p2_legs=admitted_p2_legs,
                                admitted_p2_entry_notional_usd=admitted_p2_entry_notional,
                                benchmark_atr10_bps=q_atr,
                            )
                        )
                        if not win_dec.admitted:
                            if is_scored and win_dec.rejection_reason:
                                binding[f"rolling_confirm_{win_dec.rejection_reason}"] += 1
                        else:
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
                            object.__setattr__(planner, "policy", pol)
                            for o in planned_p2:
                                if isinstance(o, XenonPlannedEnterOrder):
                                    new_orders.append((o, "P2_ROLLING", m))

            if new_orders:
                for o, slv, orig_m in new_orders:
                    sig_bar = sess.bars_by_sym.get(o.symbol, {}).get(orig_m)
                    orig_close = sig_bar.close if _is_valid_minute_bar(sig_bar) else None
                    grace_queue.append({"order": o, "sleeve": slv, "origin_m": orig_m, "orig_close": orig_close})

            if not grace_queue:
                continue

            # 5. Dispatch orders sequentially (1 order/min, grace=2).
            submitted_this_min = 0
            remaining_queue: list[dict[str, Any]] = []
            for item in grace_queue:
                o: XenonPlannedEnterOrder = item["order"]
                slv: str = item["sleeve"]
                orig_m: int = item["origin_m"]
                orig_close: float | None = item["orig_close"]
                if submitted_this_min >= 1:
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

                sig_b = sess.bars_by_sym.get(o.symbol, {}).get(m)
                if not _is_valid_minute_bar(sig_b):
                    if is_scored:
                        binding["missing_signal_bar"] += 1
                    session_incomplete = True
                    continue

                side_s = 1.0 if o.side == "LONG" else -1.0
                if m > orig_m and orig_close is not None and orig_close > 0.0:
                    adverse_drift_bps = side_s * (sig_b.close - orig_close) / orig_close * 10_000.0
                    if adverse_drift_bps > GRACE_ANTI_CHASE_MAX_DRIFT_BPS:
                        if is_scored:
                            binding["grace_anti_chase"] += 1
                        continue

                limit_px = _entry_limit_price(sig_b.close, o.side, HFT_ENTRY_LIMIT_OFFSET_BPS)
                requested = int(o.notional_usd // limit_px) if limit_px > 0.0 else 0
                if requested < 1:
                    if is_scored:
                        binding["min_notional"] += 1
                    continue

                # Rolling confirmation hook + bounded rolling entry-notional cap.
                if slv == "P2_ROLLING":
                    override_notional: float | None = None
                    if not policy.passthrough and policy.max_rolling_entry_notional_usd is not None:
                        rem_budget = max(0.0, policy.max_rolling_entry_notional_usd - admitted_p2_entry_notional)
                        if rem_budget >= MIN_ORDER_NOTIONAL_USD:
                            override_notional = min(requested * limit_px, rem_budget)
                    leg_dec = hook(
                        JointRollingHookContext(
                            session=sess,
                            decision_minute=m,
                            origin_minute=orig_m,
                            order=o,
                            completed_p2_baskets=rolling_baskets,
                            admitted_p2_legs=admitted_p2_legs,
                            admitted_p2_entry_notional_usd=admitted_p2_entry_notional,
                            benchmark_atr10_bps=q_atr,
                            planned_leg_notional_override_usd=override_notional,
                        )
                    )
                    if not leg_dec.admitted:
                        if is_scored and leg_dec.rejection_reason:
                            binding[f"rolling_confirm_{leg_dec.rejection_reason}"] += 1
                        continue
                    if not policy.passthrough and policy.max_rolling_entry_notional_usd is not None:
                        rem_budget = max(0.0, policy.max_rolling_entry_notional_usd - admitted_p2_entry_notional)
                        if requested * limit_px > rem_budget + 1e-6:
                            capped_turn = int(rem_budget // limit_px) if limit_px > 0.0 else 0
                            if capped_turn < 1 or capped_turn * limit_px < MIN_ORDER_NOTIONAL_USD:
                                if is_scored:
                                    binding["rolling_confirm_P2_TURNOVER_CAP_REACHED"] += 1
                                continue
                            requested = capped_turn
                            if is_scored:
                                binding["clamped_rolling_turnover_cap"] += 1

                stop_limit_px = _stop_limit_price(o.stop_price, o.side)
                if (side_s > 0 and stop_limit_px >= limit_px) or (side_s < 0 and stop_limit_px <= limit_px):
                    if is_scored:
                        binding["invalid_bracket"] += 1
                    continue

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
                    risk_accounting_fix="current_17765",
                    bp_multiplier=4.0,
                )
                if clamped_shares < 1:
                    if is_scored and risk_reason:
                        binding[risk_reason] += 1
                    continue
                if clamped_shares < requested and is_scored and risk_reason:
                    binding[f"clamped_{risk_reason}"] += 1
                requested = clamped_shares

                submitted_this_min += 1
                nb = sess.bars_by_sym.get(o.symbol, {}).get(m + 1)
                if not _is_valid_minute_bar(nb):
                    session_incomplete = True
                    if is_scored:
                        binding["missing_next_open"] += 1
                    continue
                if is_scored:
                    entry_attempts += 1
                if (side_s > 0 and nb.open > limit_px) or (side_s < 0 and nb.open < limit_px):
                    if is_scored:
                        binding["missed_limit_1m_open"] += 1
                    continue
                if is_scored:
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
                    "entry_exec_ms": 0,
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
                    "spread_bps": None,
                    "delay_drift_bps": None,
                    "quote_filled": False,
                }
                peak_gross = max(peak_gross, next_g / equity_usd)
                peak_bp = max(peak_bp, next_bp / equity_usd)
                peak_risk = max(peak_risk, next_r / equity_usd * 10_000.0)
                if slv == "P2_ROLLING":
                    admitted_p2_legs += 1
                    admitted_p2_entry_notional += sh * ent_px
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

    return JointReplayResult(
        contender_id=policy.variant_id,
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
        unpriced_exits=0,
    )


def _paired_sensitivity_delta(
    cand: JointReplayResult,
    ref: JointReplayResult,
    cost_bps: float,
) -> dict[str, Any] | None:
    c_inc = set(cand.incomplete_sessions)
    r_inc = set(ref.incomplete_sessions)
    paired_dates = [d for d in cand.dates if d not in c_inc and d not in r_inc and d in ref.daily_gross]
    if not paired_dates:
        return None
    cmap = _daily_net_series(cand, cost_bps)
    rmap = _daily_net_series(ref, cost_bps)
    diffs = [cmap[d] - rmap[d] for d in paired_dates]
    ci_res = circular_block_bootstrap_ci(diffs, seed=BOOTSTRAP_SEED)
    p_flip = paired_block_sign_flip_p(diffs, seed=BOOTSTRAP_SEED)
    ref_mean = float(np.mean([rmap[d] for d in paired_dates]))
    cand_mean = float(np.mean([cmap[d] for d in paired_dates]))
    return {
        "pairedDays": len(paired_dates),
        "refMeanPerDayUsd": round(ref_mean, 2),
        "candMeanPerDayUsd": round(cand_mean, 2),
        "deltaMeanPerDayUsd": round(float(np.mean(diffs)), 2),
        "ci95LoUsd": round(ci_res["ci95Low"], 2) if ci_res is not None else None,
        "ci95HiUsd": round(ci_res["ci95High"], 2) if ci_res is not None else None,
        "pPositive": round(ci_res["pPositive"], 4) if ci_res is not None else None,
        "pSignFlip": round(p_flip, 4),
    }


def _rolling_turnover_usd(res: JointReplayResult) -> float:
    return sum(t.turnover_usd for t in res.trades if t.sleeve == "P2_ROLLING")


def evaluate_variants_paired(
    sessions: Sequence[XenonSessionData],
    *,
    panel_name: str,
    variants: Sequence[RollingConfirmationPolicy] = PRESPECIFIED_VARIANTS,
    scored_dates: frozenset[str] | None = None,
    equity_usd: float = REFERENCE_EQUITY_USD,
    meta_list: Sequence[XenonSymbolMeta] = XENON_SYMBOL_META,
) -> dict[str, Any]:
    """Run frozen controls via ``replay_joint_1m`` and paired confirmation variants chronologically."""
    controls = (
        ContenderSpec(
            id="B0_V59_LIVE",
            description="Frozen live v59 parity baseline",
            rolling_gate="current",
            source="joint_v59_replay",
        ),
        ContenderSpec(
            id="L1_RETIRE_P2",
            description="Retire all rolling P2_MID legs",
            rolling_gate="retire_off",
            source="joint_v59_replay",
        ),
        ContenderSpec(
            id="L1_STRONG_P2",
            description="Strong rolling P2 gate (1x, m<=240, |rq|>=max(30,0.25*ATR10))",
            rolling_gate="strong_1x",
            source="joint_v59_replay",
        ),
    )
    variant_ids = [policy.variant_id for policy in variants]
    if len(set(variant_ids)) != len(variant_ids) or set(variant_ids).intersection(spec.id for spec in controls):
        raise ValueError("Each variant must have a distinct id outside the control ids")

    control_results = {
        spec.id: replay_joint_1m(
            sessions,
            spec,
            panel_name=panel_name,
            scored_dates=scored_dates,
            equity_usd=equity_usd,
            meta_list=meta_list,
        )
        for spec in controls
    }
    base_b0 = control_results["B0_V59_LIVE"]
    base_retire = control_results["L1_RETIRE_P2"]
    b0_roll_turn = _rolling_turnover_usd(base_b0) if len(base_b0.dates) > len(base_b0.incomplete_sessions) else 0.0

    variant_results = {
        pol.variant_id: replay_rolling_confirmation_1m(
            sessions,
            pol,
            panel_name=panel_name,
            scored_dates=scored_dates,
            equity_usd=equity_usd,
            meta_list=meta_list,
        )
        for pol in variants
    }

    all_results: dict[str, JointReplayResult] = {**control_results, **variant_results}
    summaries: dict[str, dict[str, Any]] = {}
    for cid, res in all_results.items():
        s = summarize_result(res, base_b0)
        roll_turn = _rolling_turnover_usd(res)
        s["rollingTurnoverUsd"] = round(roll_turn, 2)
        s["rollingTurnoverRatioVsB0"] = round(roll_turn / b0_roll_turn, 4) if b0_roll_turn > 0.0 else None
        if not s["completeSessions"]:
            # A panel without a complete session has coverage counts but no realized performance.
            counts = {
                "contenderId",
                "panel",
                "completeSessions",
                "eligibleSessions",
                "incompleteSessions",
                "unpricedExits",
                "bindingCounts",
                "entryAttempts",
                "entryFills",
            }
            s = {key: value if key in counts else None for key, value in s.items()}
        s["sensitivityCostDeltas"] = {
            str(int(bps)): {
                "vsB0": _paired_sensitivity_delta(res, base_b0, bps),
                "vsRetireP2": _paired_sensitivity_delta(res, base_retire, bps),
            }
            for bps in SENSITIVITY_COST_BPS
        }
        summaries[cid] = s

    # Holm-Bonferroni adjustment across candidate variants at 2, 3, 5 bp/side.
    for bps_key in (str(int(b)) for b in SENSITIVITY_COST_BPS):
        for ref_key in ("vsB0", "vsRetireP2"):
            valid_vids = [
                vid for vid in variant_ids if summaries[vid]["sensitivityCostDeltas"][bps_key].get(ref_key) is not None
            ]
            if not valid_vids:
                continue
            adj = holm_bonferroni(
                [summaries[vid]["sensitivityCostDeltas"][bps_key][ref_key]["pSignFlip"] for vid in valid_vids]
            )
            for vid, pa in zip(valid_vids, adj, strict=True):
                summaries[vid]["sensitivityCostDeltas"][bps_key][ref_key]["pHolm"] = round(pa, 4)

    return {
        "panel": panel_name,
        "jevCostPerSessionUsd": ESTIMATED_JEV_COST_PER_SESSION_USD,
        "sensitivityCostBps": list(SENSITIVITY_COST_BPS),
        "variants": [asdict(v) for v in variants],
        "summaries": summaries,
    }


# ---------------------------------------------------------------------------
# Fail-closed vault verification & CLI
# ---------------------------------------------------------------------------


def _verify_compound_vault_files(compound_vault: Path, required_rel_paths: Sequence[str]) -> dict[str, str]:
    manifest_path = compound_vault / "MANIFEST.json"
    if not manifest_path.is_file():
        raise ValueError(f"Missing compound MANIFEST.json: {manifest_path}")
    manifest_sha = _sha256_file(manifest_path)
    if manifest_sha != EXPECTED_COMPOUND_MANIFEST_SHA256:
        raise ValueError(f"Compound MANIFEST SHA-256 mismatch: {manifest_sha} != {EXPECTED_COMPOUND_MANIFEST_SHA256}")
    expected = {e["path"]: e["sha256"] for e in json.loads(manifest_path.read_text("utf-8")).get("files", ())}
    digests: dict[str, str] = {"jev-compound-v1/MANIFEST.json": manifest_sha}
    for rel in required_rel_paths:
        fpath = compound_vault / rel
        if not fpath.is_file():
            raise ValueError(f"Missing required compound file: {fpath}")
        actual = _sha256_file(fpath)
        if actual != expected.get(rel):
            raise ValueError(f"{rel} SHA-256 mismatch: {actual} != {expected.get(rel)}")
        digests[rel] = actual
    return digests


def render_markdown_report(report: Mapping[str, Any]) -> str:
    lines: list[str] = [
        "# Rolling Xenon Confirmation Counterfactual",
        "",
        f"- Schema `{report['schemaVersion']}`",
        (
            f"- **Capital & Risk Envelope (UNCHANGED)**: `${report['referenceEquityUsd']:,.2f}`, "
            "`v56PortfolioRiskPolicy` + `bayn.execution-risk-policy.v7` + `#17765` bracket-risk fence."
        ),
        ("- **Costs**: Effective-dated SEC/TAF/CAT fees + modeled Jev bill + `2 / 3 / 5 bp/side` sensitivities."),
        "",
    ]
    for pname, pdata in report.get("panels", {}).items():
        lines.append(f"## Panel `{pname}`")
        lines.append("")
        lines.append(
            "| Arm | Comp/Elig | Tr | RollTurn/B0 | Net@2 | Net@3 | Net@5 "
            "| d@3 vs B0 (pHolm) | d@3 vs Retire (pHolm) | DD@3 | p95BP | p95Rbp |"
        )
        lines.append("|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|")
        for cid, s in pdata.get("summaries", {}).items():
            if not s["completeSessions"]:
                lines.append(f"| `{cid}` | 0/{s['eligibleSessions']} | No complete sessions |" + " — |" * 9)
                continue
            cg = s["costGrid"]
            rt_ratio = f"{s['rollingTurnoverRatioVsB0']:.2f}x" if s.get("rollingTurnoverRatioVsB0") is not None else "-"
            d_b0 = s["sensitivityCostDeltas"]["3"]["vsB0"]
            d_ret = s["sensitivityCostDeltas"]["3"]["vsRetireP2"]
            b0_str = (
                f"{d_b0['deltaMeanPerDayUsd']:+.2f} ({d_b0.get('pHolm', d_b0['pSignFlip']):.4f})"
                if d_b0 is not None
                else "-"
            )
            ret_str = (
                f"{d_ret['deltaMeanPerDayUsd']:+.2f} ({d_ret.get('pHolm', d_ret['pSignFlip']):.4f})"
                if d_ret is not None
                else "-"
            )
            lines.append(
                f"| `{cid}` | {s['completeSessions']}/{s['eligibleSessions']} | {s['trades']} | {rt_ratio} | "
                f"{cg['2']['meanPerDayUsd']:+.2f} | **{cg['3']['meanPerDayUsd']:+.2f}** | "
                f"{cg['5']['meanPerDayUsd']:+.2f} | {b0_str} | {ret_str} | "
                f"{s['maxDrawdownUsdAt3bp']:.0f} | {s['p95BpUtil'] * 100:.1f}% | {s['p95RiskUtilBps']:.0f} |"
            )
        lines.append("")
    return "\n".join(lines) + "\n"


def run_study(
    *,
    panels: Sequence[str],
    compound_vault: Path = DEFAULT_COMPOUND_VAULT,
    variants: Sequence[RollingConfirmationPolicy] = PRESPECIFIED_VARIANTS,
) -> dict[str, Any]:
    want = set(panels)
    if not want or len(want) != len(panels) or want.difference(DEFAULT_PANELS):
        raise ValueError(f"Choose distinct, supported panels from {DEFAULT_PANELS}")
    required_files: list[str] = []
    if want & {"DEV_SIP_1M_2024_2025", "CHRON_SIP_1M_2026"}:
        required_files.extend(
            [
                "sip-multiyear/alpaca_sip_1m_rth_bayn21_20240102_20261125.tsv.gz",
                "sip-multiyear/calendar_2024_2026.json",
            ]
        )
    if "CHRON_IEX_1M_2026" in want:
        required_files.append("live-ch/iex_1m_bars_20260824_20261218.tsv.gz")
    digests = _verify_compound_vault_files(compound_vault, required_files)

    panel_outputs: dict[str, Any] = {}
    sip_1m_path = compound_vault / "sip-multiyear/alpaca_sip_1m_rth_bayn21_20240102_20261125.tsv.gz"
    cal_1m_path = compound_vault / "sip-multiyear/calendar_2024_2026.json"
    iex_1m_path = compound_vault / "live-ch/iex_1m_bars_20260824_20261218.tsv.gz"

    if want & {"DEV_SIP_1M_2024_2025", "CHRON_SIP_1M_2026"}:
        pre2026 = load_sip_1m_pre2026_sessions(sip_1m_path, cal_1m_path, symbols=VAULT_SYMBOLS_WITH_BREADTH)
        if "DEV_SIP_1M_2024_2025" in want:
            scored_dev = frozenset(s.date for s in pre2026[WARMUP_SESSIONS:])
            panel_outputs["DEV_SIP_1M_2024_2025"] = evaluate_variants_paired(
                pre2026,
                panel_name="DEV_SIP_1M_2024_2025",
                variants=variants,
                scored_dates=scored_dev,
            )
        if "CHRON_SIP_1M_2026" in want:
            sip_2026 = load_sip_1m_sessions_range(
                sip_1m_path,
                cal_1m_path,
                symbols=VAULT_SYMBOLS_WITH_BREADTH,
                start_date_inclusive="2026-01-01",
                end_date_exclusive="2027-01-01",
            )
            combined_2026 = [*pre2026[-40:], *sip_2026]
            scored_2026 = frozenset(s.date for s in sip_2026)
            panel_outputs["CHRON_SIP_1M_2026"] = evaluate_variants_paired(
                combined_2026,
                panel_name="CHRON_SIP_1M_2026",
                variants=variants,
                scored_dates=scored_2026,
            )

    if "CHRON_IEX_1M_2026" in want:
        iex_rth, _iex_pre, _iex_prev, _iex_gap = load_iex_bars(iex_1m_path)
        iex_dates = sorted({d for (_sym, d) in iex_rth})
        close_map = resolve_session_close_minutes(iex_dates)
        iex_sessions = build_xenon_sessions_from_rth_bars(iex_rth, close_map, symbols=VAULT_SYMBOLS_WITH_BREADTH)
        scored_iex = frozenset(s.date for s in iex_sessions[WARMUP_SESSIONS:])
        panel_outputs["CHRON_IEX_1M_2026"] = evaluate_variants_paired(
            iex_sessions,
            panel_name="CHRON_IEX_1M_2026",
            variants=variants,
            scored_dates=scored_iex,
        )

    return {
        "schemaVersion": SCHEMA_VERSION,
        "referenceEquityUsd": REFERENCE_EQUITY_USD,
        "headlineCostBps": HEADLINE_COST_BPS,
        "sensitivityCostBps": list(SENSITIVITY_COST_BPS),
        "vaultDigests": digests,
        "jointHookInterface": JOINT_REPLAY_HOOK_INTERFACE_DOC,
        "panels": panel_outputs,
    }


def main(argv: Sequence[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        description="Bounded causal Rolling Xenon continuation confirmation counterfactual"
    )
    parser.add_argument("--compound-vault", type=Path, default=DEFAULT_COMPOUND_VAULT)
    parser.add_argument("--panels", default=",".join(DEFAULT_PANELS))
    parser.add_argument("--out-json", type=Path, default=DEFAULT_OUT_JSON)
    parser.add_argument("--out-md", type=Path, default=DEFAULT_OUT_MD)
    args = parser.parse_args(argv)

    panels = [p.strip() for p in args.panels.split(",") if p.strip()]
    report = run_study(panels=panels, compound_vault=args.compound_vault)
    json_bytes = (json.dumps(report, indent=2, sort_keys=True) + "\n").encode("utf-8")
    args.out_json.parent.mkdir(parents=True, exist_ok=True)
    args.out_json.write_bytes(json_bytes)
    args.out_md.parent.mkdir(parents=True, exist_ok=True)
    args.out_md.write_text(render_markdown_report(report), encoding="utf-8")
    digest = hashlib.sha256(json_bytes).hexdigest()
    print(f"WROTE {args.out_json} sha256={digest}")
    print(f"WROTE {args.out_md}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
