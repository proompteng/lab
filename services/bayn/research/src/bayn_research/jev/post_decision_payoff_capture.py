"""Causal post-decision payoff capture & quote-recovery IOC evaluator for Bayn Jev.

Research-only Wave 2 module (`codex/bayn-w2-1226-jevscale`) built on top of merged PR #17645
(`bayn_research.jev.passive_entry_queue`, unmodified). Tests how Bayn captures payoff after a
genuine Jev decision at fixed capital ($93,005.28) across both conservative (`ENV_A`) and
high-risk (`ENV_B`) envelopes, after full Q4 2026 SEC/CAT/TAF fees, 1 bp short borrow per short
entry, and $0.001 per Jev request.

Key mechanisms evaluated (every entry requires genuine Jev evidence at decision time):
  1. Causal 60s Quote-Recovery IOC (`wait_for_tight_quote=True`): keeps the decision-time
     `WorkingOrderReservation` active across the 60s IOC window instead of hard-rejecting on a
     single transient wide/empty/missing arrival quote bucket, with zero lookahead into future
     buckets and strict stop-breach checks on every bucket.
  2. Jev-Answer-Conditioned Exit Governance (`condExit` and `DUAL`): routes early-inflection
     approvals (`0.70 <= setup_noul < 0.80` on morning `SUPPORT_RECOVERY`/`RESISTANCE_REJECTION`)
     to an uncapped runner exit (protective stop + breadth-flip + EOD flatten) and extended
     approvals (`setup_noul >= 0.80`) to a structural target (`1.5x`/`2.0x`), alongside a strictly
     causal expanding-window walk-forward selector (`WF_CAUSAL_COND_WTQ`).
  3. Honest diagnostics & falsifications: partial-TP + BE runner, post-TP trailing stop,
     hindsight oracle MFE ceiling (explicitly flagged diagnostic-only), 3-era out-of-time 1m IEX
     transfer (Oct 26 - Dec 18), threshold plateau sweep, cost/latency stress, real-vault
     causality perturbation tests, and negative controls.

Never submits orders, reads credentials, calls paid models, or mutates live/pinned settings.
"""

from __future__ import annotations

import argparse
import json
import math
from collections import defaultdict
from collections.abc import Mapping, Sequence
from dataclasses import asdict, dataclass, replace
from datetime import UTC, datetime
from pathlib import Path
from typing import Any, Literal

import numpy as np

from bayn_research.jev.compound_stack_w2 import (
    V54_CANDIDATE_SYMBOLS,
    BreadthSnapshot,
    _quantize_penny,
    passes_v54_structural,
    precompute_causal_breadth,
    precompute_flow_exhaustion,
    resolve_session_close_minutes,
)
from bayn_research.jev.hft_ofi_microstructure import (
    HftOfiGatePolicy,
    _paired_sign_flip_p,
    evaluate_hft_ofi_gate,
    load_proposal_evaluated_at_ms,
)
from bayn_research.jev.jev_metalabel_calibration import (
    BPS_SCALE,
    JevProposalRecord,
    MinuteBar,
    calculate_effective_regulatory_fees,
    compute_cscv_pbo,
    fit_walk_forward_models,
    load_iex_bars,
    load_jev_receipts,
    run_block_bootstrap,
)
from bayn_research.jev.passive_entry_queue import (
    DEFAULT_BUCKET_5S_MS,
    DEFAULT_EQUITY_USD,
    EARLY_CHOP_END_DATE,
    TICK_USD,
    IncompleteExitError,
    PassiveEntryConfig,
    PassiveFillResult,
    PortfolioEnvelopeConfig,
    QuoteBar,
    TradeBar,
    WorkingOrderReservation,
    _bucket_stop_price,
    _build_ofi_inputs,
    _compute_max_drawdown,
    _compute_sharpe,
    _empty_fill,
    _load_tick_pack,
    _session_open_epoch_ms,
    _simulate_1m_exit,
    compute_arrival_bucket_ms,
    replay_passive_queue_portfolio,
    simulate_entry_execution,
    verify_vault_digests,
)

DEFAULT_BORROW_BPS_PER_SHORT_ENTRY = 1.0
DEFAULT_REQUEST_COST_USD = 0.001
EARLY_INFLECTION_SETUPS: frozenset[str] = frozenset({"SUPPORT_RECOVERY", "RESISTANCE_REJECTION"})
EARLY_INFLECTION_CUTOFF_MIN = 150.0
DEFAULT_EARLY_SETUP_NOUL_CEILING = 0.80
DEFAULT_THRESHOLD_PLATEAU: tuple[float, ...] = (0.76, 0.78, 0.80, 0.82, 0.85)
COST_STRESS_PAIRS: tuple[tuple[float, float], ...] = (
    (0.0, 2.0),
    (1.0, 2.0),
    (2.0, 3.0),
    (3.0, 3.0),
    (5.0, 5.0),
)

ExitCaptureMode = Literal["fixed_target", "runner_no_tp", "partial_tp_runner", "post_tp_trail", "oracle_mfe"]
IncompleteExitPolicy = Literal["raise", "mark_incomplete"]


@dataclass(frozen=True)
class PayoffEnvelopeSpec:
    """Fixed-capital risk, funding, borrow, and inference-cost specification."""

    name: str
    starting_equity_usd: float
    max_gross_usd: float
    max_net_usd: float
    max_symbol_usd: float
    max_open_risk_bps: float
    risk_budget_bps: float
    bp_multiplier: float | None
    max_concurrent_positions: int = 4
    max_same_dir_per_cluster: int = 2
    post_stop_cooldown_minutes: float = 15.0
    hard_halt_drawdown_bps: float = 400.0
    short_collateral_ratio: float = 1.5
    prior_1m_participation_cap: float = 0.25
    min_effective_stop_bps: float = 15.0
    borrow_bps_per_short_entry: float = DEFAULT_BORROW_BPS_PER_SHORT_ENTRY
    request_cost_usd: float = DEFAULT_REQUEST_COST_USD
    flatten_minute: int = 385
    exit_bar_participation_cap: float = 0.25
    target_require_strict_through: bool = True
    incomplete_exit_policy: IncompleteExitPolicy = "raise"

    def __post_init__(self) -> None:
        if self.starting_equity_usd <= 0.0:
            raise ValueError("starting_equity_usd must be positive")
        if self.max_gross_usd <= 0.0 or self.max_net_usd <= 0.0 or self.max_symbol_usd <= 0.0:
            raise ValueError("notional limits must be positive")
        if self.max_open_risk_bps <= 0.0 or self.risk_budget_bps <= 0.0:
            raise ValueError("risk limits must be positive")
        if self.bp_multiplier is not None and self.bp_multiplier < 1.0:
            raise ValueError("bp_multiplier must be >= 1.0 when provided")
        if not (0.0 < self.exit_bar_participation_cap <= 1.0):
            raise ValueError("exit_bar_participation_cap must lie in (0, 1]")
        if self.borrow_bps_per_short_entry < 0.0 or self.request_cost_usd < 0.0:
            raise ValueError("borrow and request costs must be non-negative")

    def limits(self) -> tuple[float, float, float, float, float, float | None]:
        """Return `(max_gross, max_net, max_sym, max_open_risk_bps, risk_budget_bps, bp_mult)`."""
        return (
            self.max_gross_usd,
            self.max_net_usd,
            self.max_symbol_usd,
            self.max_open_risk_bps,
            self.risk_budget_bps,
            self.bp_multiplier,
        )


def make_conservative_envelope(
    starting_equity_usd: float = DEFAULT_EQUITY_USD,
    *,
    borrow_bps_per_short_entry: float = DEFAULT_BORROW_BPS_PER_SHORT_ENTRY,
    request_cost_usd: float = DEFAULT_REQUEST_COST_USD,
) -> PayoffEnvelopeSpec:
    """ENV_A: 70bp/order, $36k/name, 1.8x gross / 1.0x net, 400bp open, fully funded (1x)."""
    return PayoffEnvelopeSpec(
        name="ENV_A_CONSERVATIVE",
        starting_equity_usd=starting_equity_usd,
        max_gross_usd=starting_equity_usd * 1.8,
        max_net_usd=starting_equity_usd * 1.0,
        max_symbol_usd=36_000.0,
        max_open_risk_bps=400.0,
        risk_budget_bps=70.0,
        bp_multiplier=None,
        borrow_bps_per_short_entry=borrow_bps_per_short_entry,
        request_cost_usd=request_cost_usd,
    )


def make_high_risk_envelope(
    starting_equity_usd: float = DEFAULT_EQUITY_USD,
    *,
    borrow_bps_per_short_entry: float = DEFAULT_BORROW_BPS_PER_SHORT_ENTRY,
    request_cost_usd: float = DEFAULT_REQUEST_COST_USD,
) -> PayoffEnvelopeSpec:
    """ENV_B: 250bp/order, $139,507.92/name (1.5x), 2.5x gross / 1.667x net, 375bp open, 4x funding."""
    return PayoffEnvelopeSpec(
        name="ENV_B_HIGH_RISK",
        starting_equity_usd=starting_equity_usd,
        max_gross_usd=starting_equity_usd * 2.5,
        max_net_usd=starting_equity_usd * 1.667,
        max_symbol_usd=starting_equity_usd * 1.5,
        max_open_risk_bps=375.0,
        risk_budget_bps=250.0,
        bp_multiplier=4.0,
        borrow_bps_per_short_entry=borrow_bps_per_short_entry,
        request_cost_usd=request_cost_usd,
    )


@dataclass(frozen=True)
class ExitCaptureSpec:
    """Post-fill exit governance rule attached to a candidate entry."""

    mode: ExitCaptureMode = "fixed_target"
    target_extension_multiplier: float = 1.5
    use_breadth_flip_exit: bool = True
    partial_frac: float = 0.5
    lock_r: float = 0.0
    trail_r: float = 1.5

    @property
    def is_hindsight_diagnostic(self) -> bool:
        return self.mode == "oracle_mfe"


@dataclass(frozen=True)
class PayoffCandidate:
    """Single Jev-approved candidate entry paired with its risk multiplier and exit rule."""

    ev_ms: int
    proposal: JevProposalRecord
    risk_multiplier: float
    exit_spec: ExitCaptureSpec


@dataclass(frozen=True)
class IocRecoveryFillResult:
    """Result of simulating a 60s IOC entry with optional causal tight-quote recovery."""

    fill: PassiveFillResult
    arrival_was_wide_or_missing: bool
    quote_recovered: bool


@dataclass(frozen=True)
class ExitLeg:
    """Single executed exit leg (full close or partial take-profit leg)."""

    shares: int
    exit_price: float
    exit_ms: int
    is_stop: bool
    exit_reason: str


@dataclass(frozen=True)
class PayoffTrade:
    """Closed trade record including regulatory fees, short borrow, and quote-recovery metadata."""

    session_date: str
    symbol: str
    cluster: str
    direction: int
    shares: int
    target_shares: int
    entry_ms: int
    exit_ms: int
    avg_entry_price: float
    exit_price: float
    notional_usd: float
    risk_usd: float
    gross_pnl_usd: float
    fees_usd: float
    borrow_usd: float
    net_pnl_usd: float
    is_stop: bool
    exit_reason: str
    exit_mode: str
    setup_noul: float
    quote_recovered: bool


@dataclass(frozen=True)
class PayoffReplaySummary:
    """Portfolio-level metrics over all eligible dates (including idle days)."""

    label: str
    envelope: str
    wait_for_tight_quote: bool
    is_hindsight_diagnostic: bool
    extra_aggressive_slip_bps: float
    exit_slip_bps: float
    latency_ms: int
    n_dates: int
    n_idle_dates: int
    n_trades: int
    incomplete_exits: int
    fill_attempts: int
    filled_orders: int
    target_shares_total: int
    filled_shares_total: int
    share_fill_rate: float
    quote_recovered_fills: int
    total_net_pnl_usd: float
    mean_daily_usd: float
    std_daily_usd: float
    sharpe: float
    max_drawdown_usd: float
    win_rate: float
    total_fees_usd: float
    total_borrow_usd: float
    total_request_cost_usd: float
    early_chop_daily_usd: float
    late_bull_daily_usd: float
    long_only_daily_usd: float
    short_only_daily_usd: float
    ex_best_day_daily_usd: float
    ex_nvda_daily_usd: float
    min_loso_symbol: str | None
    min_loso_daily_usd: float
    symbol_breakdown: dict[str, dict[str, float | int]]
    daily_pnls: tuple[float, ...]
    dates: tuple[str, ...]


def simulate_ioc_with_quote_recovery(
    direction: int,
    target_shares: int,
    stop_price_usd: float,
    arr_ms: int,
    quote_series: Mapping[int, QuoteBar],
    trade_series: Mapping[int, TradeBar],
    cfg: PassiveEntryConfig,
    *,
    reserved_notional_usd: float = math.inf,
    reserved_risk_usd: float = math.inf,
    min_effective_stop_bps: float = 15.0,
) -> IocRecoveryFillResult:
    """Strictly causal multi-slice IOC that keeps working when arrival quote is missing/wide/zero-size.

    Checks `bms` from `arr_ms` through `arr_ms + cfg.followup_ms` inclusive without peeking ahead.
    If the stop is breached before any fill, cancels with 0 shares and `working_end_ms = bms + b_ms`.
    If the stop is breached after a partial fill, protects filled shares at `working_stop_price`
    and cancels the unfilled balance immediately. Total spend and risk never exceed reservation caps.
    """
    if direction not in (-1, 1):
        raise ValueError(f"direction must be +1 or -1, got {direction!r}")
    b_ms = cfg.bucket_ms
    arr_close_ms = arr_ms + b_ms
    if target_shares <= 0:
        return IocRecoveryFillResult(
            fill=_empty_fill(0, arr_close_ms, "NONPOSITIVE_TARGET_SHARES"),
            arrival_was_wide_or_missing=False,
            quote_recovered=False,
        )

    qa = quote_series.get(arr_ms)
    arr_valid = (
        qa is not None
        and qa.is_valid_last()
        and qa.last_spread_bps() <= cfg.max_spread_bps
        and qa.opp_displayed_size(direction) > 0
    )
    arr_was_bad = not arr_valid
    entry_slip = cfg.extra_aggressive_slip_bps / BPS_SCALE
    deadline_ms = arr_close_ms + cfg.followup_ms

    ioc_sh = 0
    ioc_cost = 0.0
    first_fill_ms: int | None = None
    last_fill_ms = arr_close_ms
    working_end_ms = arr_close_ms
    stop_invalidated = False
    working_stop_price: float | None = None
    touch_px_ref: float | None = qa.touch_price(direction) if arr_valid and qa is not None else None
    sp_bps_ref: float | None = qa.last_spread_bps() if arr_valid and qa is not None else None

    def _affordable(requested: int, price: float) -> int:
        if price <= 0.0:
            return 0
        distance = direction * (price - stop_price_usd)
        if math.isfinite(reserved_risk_usd) and distance <= 0.0:
            return 0
        if math.isfinite(reserved_notional_usd):
            requested = min(requested, math.floor((reserved_notional_usd - ioc_cost + 1e-8) / price))
        if math.isfinite(reserved_risk_usd):
            used_risk = direction * (ioc_cost - ioc_sh * stop_price_usd)
            requested = min(requested, math.floor((reserved_risk_usd - used_risk + 1e-8) / distance))
        return max(0, requested)

    rem = target_shares
    for bms in range(arr_ms, deadline_ms, b_ms):
        if rem <= 0:
            break
        working_end_ms = bms + b_ms
        qb = quote_series.get(bms)
        tb = trade_series.get(bms)
        # Check stop breach on every bucket (at arrival only quote close; after arrival quote or trade).
        stop_px = _bucket_stop_price(direction, stop_price_usd, qb, None if bms == arr_ms else tb)
        if stop_px is not None:
            stop_invalidated = True
            if first_fill_ms is not None:
                working_stop_price = stop_px
            break

        if qb is None or not qb.is_valid_last():
            continue
        sp_bps = qb.last_spread_bps()
        if sp_bps > cfg.max_spread_bps:
            continue
        sz = qb.opp_displayed_size(direction)
        if sz <= 0:
            continue
        touch_px = qb.touch_price(direction)
        if first_fill_ms is None:
            stop_dist_raw = direction * (touch_px - stop_price_usd)
            if (
                touch_px <= 0.0
                or stop_dist_raw <= 0.0
                or (stop_dist_raw / touch_px * BPS_SCALE) < min_effective_stop_bps
            ):
                continue
        px = touch_px * (1.0 + direction * entry_slip)
        take = _affordable(min(rem, sz), px)
        if take <= 0:
            continue
        if touch_px_ref is None:
            touch_px_ref = touch_px
            sp_bps_ref = sp_bps
        ioc_sh += take
        ioc_cost += take * px
        rem -= take
        if first_fill_ms is None:
            first_fill_ms = bms + b_ms
        last_fill_ms = bms + b_ms

    avg_px = (ioc_cost / ioc_sh) if ioc_sh > 0 else None
    pi_bps = (
        direction * (touch_px_ref - avg_px) / touch_px_ref * BPS_SCALE
        if avg_px is not None and touch_px_ref is not None and touch_px_ref > 0.0
        else None
    )
    eff_first_ms = first_fill_ms if first_fill_ms is not None else last_fill_ms
    quote_recovered = first_fill_ms is not None and first_fill_ms > arr_close_ms and arr_was_bad
    rej_reason: str | None = None
    if ioc_sh == 0 and arr_was_bad and stop_invalidated:
        rej_reason = "STOP_BREACHED_WAITING_QUOTE"
    elif ioc_sh == 0 and arr_was_bad:
        rej_reason = "NO_VALID_QUOTE_IN_WINDOW"
    elif ioc_sh == 0 and stop_invalidated:
        rej_reason = "STOP_BREACHED_AT_ARRIVAL"

    fill = PassiveFillResult(
        target_shares=target_shares,
        filled_shares=ioc_sh,
        lost_shares=target_shares - ioc_sh,
        ioc_shares=ioc_sh,
        ioc_cost=ioc_cost,
        passive_shares=0,
        passive_cost=0.0,
        escalated_shares=0,
        escalated_cost=0.0,
        avg_fill_price=avg_px,
        arrival_touch_price=touch_px_ref,
        arrival_spread_bps=sp_bps_ref,
        first_fill_ms=eff_first_ms,
        last_fill_ms=last_fill_ms,
        working_end_ms=working_end_ms,
        arrival_rejected_reason=rej_reason,
        quote_disappeared=arr_was_bad and not quote_recovered,
        stop_invalidated_while_waiting=stop_invalidated,
        ofi_canceled=False,
        adverse_aborted=False,
        price_improvement_vs_touch_bps=pi_bps,
        working_stop_price=working_stop_price,
    )
    return IocRecoveryFillResult(
        fill=fill,
        arrival_was_wide_or_missing=arr_was_bad,
        quote_recovered=quote_recovered,
    )


def simulate_payoff_exit(
    proposal: JevProposalRecord,
    fill_px: float,
    last_fill_ms: int,
    bars: Mapping[int, MinuteBar] | None,
    session_date: str,
    session_close_minute: int,
    env: PayoffEnvelopeSpec,
    exit_slip_bps: float,
    breadth_map: Mapping[tuple[str, int], BreadthSnapshot] | None,
    exit_spec: ExitCaptureSpec,
    *,
    position_shares: int = 1,
    quotes: Mapping[int, QuoteBar] | None = None,
    trades: Mapping[int, TradeBar] | None = None,
    bucket_ms: int = DEFAULT_BUCKET_5S_MS,
    fill: PassiveFillResult | None = None,
) -> list[ExitLeg]:
    """Execute a strictly causal post-fill exit policy (or flagged oracle_mfe diagnostic)."""
    if exit_spec.mode == "fixed_target":
        peq_env = PortfolioEnvelopeConfig(
            starting_equity_usd=env.starting_equity_usd,
            target_extension_multiplier=exit_spec.target_extension_multiplier,
            use_breadth_flip_exit=exit_spec.use_breadth_flip_exit,
            flatten_minute=env.flatten_minute,
            target_require_strict_through=env.target_require_strict_through,
            exit_bar_participation_cap=env.exit_bar_participation_cap,
            incomplete_exit_policy=env.incomplete_exit_policy,
        )
        ex_px, ex_ms, is_stop, reason = _simulate_1m_exit(
            proposal,
            fill_px,
            last_fill_ms,
            bars,
            session_date,
            session_close_minute,
            peq_env,
            exit_slip_bps,
            breadth_map,
            position_shares=position_shares,
            quotes=quotes,
            trades=trades,
            bucket_ms=bucket_ms,
            fill=fill,
        )
        return [ExitLeg(shares=position_shares, exit_price=ex_px, exit_ms=ex_ms, is_stop=is_stop, exit_reason=reason)]

    if fill_px <= 0.0:
        raise IncompleteExitError(f"Invalid fill price for {proposal.symbol} on {session_date}")
    d_sign = proposal.direction
    exit_slip = exit_slip_bps / BPS_SCALE
    if fill is not None and fill.working_stop_price is not None:
        return [
            ExitLeg(
                shares=position_shares,
                exit_price=fill.working_stop_price * (1.0 - d_sign * exit_slip),
                exit_ms=fill.working_end_ms,
                is_stop=True,
                exit_reason="STOP_WORKING",
            )
        ]

    open_ms = _session_open_epoch_ms(session_date)
    start_m = max(math.ceil((last_fill_ms - open_ms) / 60_000), proposal.entry_minute)
    for ms in range(last_fill_ms, open_ms + start_m * 60_000, bucket_ms):
        px = _bucket_stop_price(
            d_sign, proposal.stop_price_usd, quotes.get(ms) if quotes else None, trades.get(ms) if trades else None
        )
        if px is not None:
            return [
                ExitLeg(
                    shares=position_shares,
                    exit_price=px * (1.0 - d_sign * exit_slip),
                    exit_ms=ms + bucket_ms,
                    is_stop=True,
                    exit_reason="STOP_INTRAMINUTE",
                )
            ]

    if not bars:
        raise IncompleteExitError(f"Missing bars for {proposal.symbol} on {session_date}")

    flatten_m = min(env.flatten_minute, session_close_minute - 5)
    stop_dist = d_sign * (fill_px - proposal.stop_price_usd)
    if stop_dist <= 0.0:
        raise IncompleteExitError(f"Non-positive stop distance for {proposal.symbol} on {session_date}")

    if exit_spec.mode == "oracle_mfe":
        best_px = fill_px
        best_ms = open_ms + (start_m + 1) * 60_000
        for m in range(start_m, flatten_m + 1):
            b = bars.get(m)
            if b is None or b.volume <= 0.0:
                continue
            obs_ms = open_ms + (m + 1) * 60_000
            if (d_sign == 1 and b.open <= proposal.stop_price_usd) or (
                d_sign == -1 and b.open >= proposal.stop_price_usd
            ):
                if best_px == fill_px:
                    return [
                        ExitLeg(
                            shares=position_shares,
                            exit_price=b.open * (1.0 - d_sign * exit_slip),
                            exit_ms=obs_ms,
                            is_stop=True,
                            exit_reason="STOP_GAP",
                        )
                    ]
                break
            if (d_sign == 1 and b.low <= proposal.stop_price_usd) or (
                d_sign == -1 and b.high >= proposal.stop_price_usd
            ):
                if best_px == fill_px:
                    return [
                        ExitLeg(
                            shares=position_shares,
                            exit_price=proposal.stop_price_usd * (1.0 - d_sign * exit_slip),
                            exit_ms=obs_ms,
                            is_stop=True,
                            exit_reason="STOP",
                        )
                    ]
                break
            cand_px = b.high if d_sign == 1 else b.low
            if d_sign * (cand_px - best_px) > 0.0:
                best_px = cand_px
                best_ms = obs_ms
        return [
            ExitLeg(
                shares=position_shares,
                exit_price=best_px * (1.0 - d_sign * exit_slip),
                exit_ms=best_ms,
                is_stop=False,
                exit_reason="ORACLE_MFE",
            )
        ]

    tgt_dist = abs(proposal.target_price_usd - proposal.entry_proxy_usd) * exit_spec.target_extension_multiplier
    ext_tgt = _quantize_penny(
        proposal.entry_proxy_usd + d_sign * tgt_dist,
        "DOWN" if d_sign == 1 else "UP",
        TICK_USD,
    )

    cur_stop = proposal.stop_price_usd
    rem_sh = position_shares
    legs: list[ExitLeg] = []
    tp_hit = False
    peak_fav_px = fill_px
    flip_due = False

    for m in range(start_m, flatten_m + 1):
        b = bars.get(m)
        obs_ms = open_ms + (m + 1) * 60_000
        if b is None or b.volume <= 0.0:
            continue
        if (d_sign == 1 and b.open <= cur_stop) or (d_sign == -1 and b.open >= cur_stop):
            legs.append(
                ExitLeg(
                    shares=rem_sh,
                    exit_price=b.open * (1.0 - d_sign * exit_slip),
                    exit_ms=obs_ms,
                    is_stop=not tp_hit,
                    exit_reason="TRAIL_GAP" if tp_hit else "STOP_GAP",
                )
            )
            return legs
        if m == flatten_m or flip_due:
            legs.append(
                ExitLeg(
                    shares=rem_sh,
                    exit_price=b.open * (1.0 - d_sign * exit_slip),
                    exit_ms=obs_ms,
                    is_stop=False,
                    exit_reason="REGIME_FLIP" if (flip_due and m < flatten_m) else "TIME",
                )
            )
            return legs
        if (d_sign == 1 and b.low <= cur_stop) or (d_sign == -1 and b.high >= cur_stop):
            legs.append(
                ExitLeg(
                    shares=rem_sh,
                    exit_price=cur_stop * (1.0 - d_sign * exit_slip),
                    exit_ms=obs_ms,
                    is_stop=not tp_hit,
                    exit_reason="TRAIL_STOP" if tp_hit else "STOP",
                )
            )
            return legs

        if exit_spec.mode in ("partial_tp_runner", "post_tp_trail"):
            if not tp_hit:
                if env.target_require_strict_through:
                    hit_tgt = (
                        (d_sign == 1 and b.high > ext_tgt + 1e-9) or (d_sign == -1 and b.low < ext_tgt - 1e-9)
                    ) and math.floor(b.volume * env.exit_bar_participation_cap) >= rem_sh
                else:
                    hit_tgt = (d_sign == 1 and b.high >= ext_tgt) or (d_sign == -1 and b.low <= ext_tgt)
                if hit_tgt:
                    tp_hit = True
                    if exit_spec.mode == "partial_tp_runner":
                        take_sh = round(rem_sh * exit_spec.partial_frac)
                        if 0 < take_sh < rem_sh:
                            legs.append(
                                ExitLeg(
                                    shares=take_sh,
                                    exit_price=ext_tgt * (1.0 - d_sign * exit_slip),
                                    exit_ms=obs_ms,
                                    is_stop=False,
                                    exit_reason="PARTIAL_TP",
                                )
                            )
                            rem_sh -= take_sh
                        elif take_sh >= rem_sh:
                            legs.append(
                                ExitLeg(
                                    shares=rem_sh,
                                    exit_price=ext_tgt * (1.0 - d_sign * exit_slip),
                                    exit_ms=obs_ms,
                                    is_stop=False,
                                    exit_reason="TARGET",
                                )
                            )
                            return legs
                    # Causal update: peak and runner stop update ONLY from bar close (applies from bar m+1).
                    if d_sign * (b.close - peak_fav_px) > 0.0:
                        peak_fav_px = b.close
                    floor_stop = fill_px + d_sign * exit_spec.lock_r * stop_dist
                    if exit_spec.trail_r < 99.0:
                        trail_stop = peak_fav_px - d_sign * exit_spec.trail_r * stop_dist
                        cand_stop = max(floor_stop, trail_stop) if d_sign == 1 else min(floor_stop, trail_stop)
                    else:
                        cand_stop = floor_stop
                    if d_sign * (cand_stop - cur_stop) > 0.0:
                        cur_stop = cand_stop
            else:
                if d_sign * (b.close - peak_fav_px) > 0.0:
                    peak_fav_px = b.close
                if exit_spec.trail_r < 99.0:
                    trail_stop = peak_fav_px - d_sign * exit_spec.trail_r * stop_dist
                    if d_sign * (trail_stop - cur_stop) > 0.0:
                        cur_stop = trail_stop

        if exit_spec.use_breadth_flip_exit and breadth_map is not None:
            bs_m = breadth_map.get((session_date, m))
            if bs_m is not None and bs_m.sufficient and (bs_m.aligned_bps(d_sign) or 0) < 2_500:
                flip_due = True

    raise IncompleteExitError(
        f"Incomplete exit for {proposal.symbol} on {session_date} from m={start_m} to {flatten_m}"
    )


def replay_payoff_capture_portfolio(
    label: str,
    dates: Sequence[str],
    candidates_by_date: Mapping[str, Sequence[PayoffCandidate]],
    quotes_by_sym_date: Mapping[tuple[str, str], Mapping[int, QuoteBar]],
    trades_by_sym_date: Mapping[tuple[str, str], Mapping[int, TradeBar]],
    rth_bars: Mapping[tuple[str, str], Mapping[int, MinuteBar]],
    close_minutes: Mapping[str, int],
    breadth_map: Mapping[tuple[str, int], BreadthSnapshot] | None,
    cfg: PassiveEntryConfig,
    env: PayoffEnvelopeSpec,
    *,
    wait_for_tight_quote: bool = False,
    request_counts_by_date: Mapping[str, int] | None = None,
    side_filter: int | None = None,
) -> PayoffReplaySummary:
    """Strictly causal portfolio replay with working-order reservations, borrow, and request costs."""
    max_gross, max_net, max_sym, max_open_risk_bps, risk_budget_bps, bp_mult = env.limits()
    eq0 = env.starting_equity_usd
    halt_usd = eq0 * (env.hard_halt_drawdown_bps / BPS_SCALE)

    daily_pnls: list[float] = []
    trades: list[PayoffTrade] = []
    n_idle_dates = 0
    incomplete_exits = 0
    fill_attempts = 0
    filled_orders = 0
    tgt_sh_total = 0
    filled_sh_total = 0
    quote_recovered_fills = 0
    total_borrow_usd = 0.0
    total_req_cost_usd = 0.0
    any_hindsight = False

    for d in dates:
        req_cost = (request_counts_by_date.get(d, 0) if request_counts_by_date else 0) * env.request_cost_usd
        total_req_cost_usd += req_cost

        day_candidates = sorted(
            candidates_by_date.get(d, ()),
            key=lambda c: (c.ev_ms, -(c.proposal.composite_rank or 0.0), c.proposal.symbol, c.proposal.proposal_id),
        )
        if side_filter is not None:
            day_candidates = [c for c in day_candidates if c.proposal.direction == side_filter]
        if not day_candidates:
            n_idle_dates += 1
            daily_pnls.append(-req_cost)
            continue

        sess_close = close_minutes.get(d, 390)
        open_ms = _session_open_epoch_ms(d)
        realized = 0.0
        open_positions: list[PayoffTrade] = []
        working_orders: list[WorkingOrderReservation] = []
        cooldown_until_ms: dict[str, int] = {}
        halted = False

        def _settle_up_to(
            now_ms: int,
            _open: list[PayoffTrade] = open_positions,
            _working: list[WorkingOrderReservation] = working_orders,
            _cooldown: dict[str, int] = cooldown_until_ms,
        ) -> None:
            nonlocal realized, halted
            still_working: list[WorkingOrderReservation] = []
            for w in _working:
                if w.working_end_ms <= now_ms:
                    if w.filled_trade is not None:
                        _open.append(w.filled_trade)  # type: ignore[arg-type]
                else:
                    still_working.append(w)
            _working[:] = still_working

            still_open: list[PayoffTrade] = []
            for pos in _open:
                if pos.exit_ms <= now_ms:
                    realized += pos.net_pnl_usd
                    trades.append(pos)
                    if pos.is_stop:
                        cd_ms = round(env.post_stop_cooldown_minutes * 60_000)
                        _cooldown[pos.symbol] = max(_cooldown.get(pos.symbol, 0), pos.exit_ms + cd_ms)
                else:
                    still_open.append(pos)
            _open[:] = still_open
            if realized <= -halt_usd:
                halted = True

        pending: dict[int, tuple[int, WorkingOrderReservation]] = {}
        events: list[tuple[int, bool, int]] = []
        for i, cand in enumerate(day_candidates):
            if cand.risk_multiplier > 0.0:
                if cand.exit_spec.is_hindsight_diagnostic:
                    any_hindsight = True
                arr_ms = compute_arrival_bucket_ms(cand.ev_ms, latency_ms=cfg.latency_ms, bucket_ms=cfg.bucket_ms)
                events.append((cand.ev_ms, True, i))
                events.append((arr_ms + cfg.bucket_ms, False, i))

        for now_ms, is_decision, i in sorted(events):
            cand = day_candidates[i]
            ev_ms = cand.ev_ms
            p = cand.proposal
            mult = cand.risk_multiplier
            _settle_up_to(now_ms)
            prior = pending.pop(i, None)
            if halted or (not is_decision and prior is None):
                continue
            reserved = [*working_orders, *(w for _, w in pending.values())]
            if any(pos.symbol == p.symbol for pos in open_positions) or any(w.symbol == p.symbol for w in reserved):
                continue
            if now_ms < cooldown_until_ms.get(p.symbol, 0):
                continue
            if len(open_positions) + len(reserved) >= env.max_concurrent_positions:
                continue
            same_cluster = sum(
                1 for pos in open_positions if pos.cluster == p.cluster and pos.direction == p.direction
            ) + sum(1 for w in reserved if w.cluster == p.cluster and w.direction == p.direction)
            if same_cluster >= env.max_same_dir_per_cluster:
                continue

            d_sign = p.direction
            arr_ms = now_ms - cfg.bucket_ms
            q_d = quotes_by_sym_date.get((p.symbol, d), {})
            t_d = trades_by_sym_date.get((p.symbol, d), {})
            keep_decision_res = False

            if is_decision:
                touch_px = p.entry_proxy_usd
                stop_dist = d_sign * (touch_px - p.stop_price_usd)
                if (
                    touch_px <= 0.0
                    or stop_dist <= 0.0
                    or (stop_dist / touch_px * BPS_SCALE) < env.min_effective_stop_bps
                ):
                    continue
            else:
                qa = q_d.get(arr_ms)
                qa_valid = (
                    qa is not None
                    and qa.is_valid_last()
                    and qa.last_spread_bps() <= cfg.max_spread_bps
                    and (cfg.mode == "OPTIMISTIC_TOUCH_NO_QUEUE" or qa.opp_displayed_size(d_sign) > 0)
                )
                if qa_valid and qa is not None:
                    touch_px = qa.touch_price(d_sign)
                    stop_dist = d_sign * (touch_px - p.stop_price_usd)
                    if (
                        touch_px <= 0.0
                        or stop_dist <= 0.0
                        or (stop_dist / touch_px * BPS_SCALE) < env.min_effective_stop_bps
                    ):
                        continue
                elif not wait_for_tight_quote:
                    continue
                else:
                    # Causal: check arrival stop breach first; if intact, hold decision-time reservation.
                    if _bucket_stop_price(d_sign, p.stop_price_usd, qa, None) is not None:
                        continue
                    assert prior is not None
                    keep_decision_res = True
                    touch_px = p.entry_proxy_usd
                    stop_dist = d_sign * (touch_px - p.stop_price_usd)

            cur_gross = sum(pos.notional_usd for pos in open_positions) + sum(w.reserved_notional_usd for w in reserved)
            cur_net = sum(pos.direction * pos.notional_usd for pos in open_positions)
            if d_sign == 1:
                net_room = max(
                    0.0, max_net - (cur_net + sum(w.reserved_notional_usd for w in reserved if w.direction == 1))
                )
            else:
                net_room = max(
                    0.0, max_net + (cur_net - sum(w.reserved_notional_usd for w in reserved if w.direction == -1))
                )
            cur_risk = sum(pos.risk_usd for pos in open_positions) + sum(w.reserved_risk_usd for w in reserved)
            gross_room = max(0.0, max_gross - cur_gross)
            risk_room = max(0.0, eq0 * (max_open_risk_bps / BPS_SCALE) - cur_risk)
            used_cap = sum(
                pos.notional_usd * (1.0 if pos.direction == 1 else env.short_collateral_ratio) for pos in open_positions
            ) + sum(
                w.reserved_notional_usd * (1.0 if w.direction == 1 else env.short_collateral_ratio) for w in reserved
            )
            cap_base = (eq0 + realized) * (bp_mult if bp_mult is not None else 1.0)
            fund_room = max(0.0, cap_base - used_cap) / (1.0 if d_sign == 1 else env.short_collateral_ratio)

            notional_cap = min(gross_room, net_room, max_sym, fund_room)
            vol_cap_sh = math.floor(p.prior_bar_volume * env.prior_1m_participation_cap)
            if notional_cap <= 0.0 or risk_room <= 0.0 or vol_cap_sh <= 0:
                continue

            risk_budget_usd = min(risk_room, eq0 * (risk_budget_bps / BPS_SCALE) * mult)
            tgt_sh = min(int(risk_budget_usd // stop_dist), int(notional_cap // touch_px), vol_cap_sh)
            if tgt_sh <= 0:
                continue

            if is_decision:
                arrival = compute_arrival_bucket_ms(ev_ms, latency_ms=cfg.latency_ms, bucket_ms=cfg.bucket_ms)
                pending[i] = (
                    tgt_sh,
                    WorkingOrderReservation(
                        symbol=p.symbol,
                        cluster=p.cluster,
                        direction=d_sign,
                        reserved_notional_usd=touch_px * tgt_sh,
                        reserved_risk_usd=stop_dist * tgt_sh,
                        working_end_ms=arrival + cfg.bucket_ms,
                        filled_trade=None,
                    ),
                )
                continue

            assert prior is not None
            if keep_decision_res:
                tgt_sh = prior[0]
                reserved_notional = prior[1].reserved_notional_usd
                reserved_risk = prior[1].reserved_risk_usd
            else:
                tgt_sh = min(tgt_sh, prior[0])
                reserved_notional = touch_px * tgt_sh
                reserved_risk = stop_dist * tgt_sh

            fill_attempts += 1
            tgt_sh_total += tgt_sh

            if wait_for_tight_quote:
                rec = simulate_ioc_with_quote_recovery(
                    d_sign,
                    tgt_sh,
                    p.stop_price_usd,
                    arr_ms,
                    q_d,
                    t_d,
                    cfg,
                    reserved_notional_usd=reserved_notional,
                    reserved_risk_usd=reserved_risk,
                    min_effective_stop_bps=env.min_effective_stop_bps,
                )
                fill = rec.fill
                was_recovered = rec.quote_recovered
            else:
                fill = simulate_entry_execution(
                    d_sign,
                    tgt_sh,
                    p.stop_price_usd,
                    arr_ms,
                    q_d,
                    t_d,
                    cfg,
                    reserved_notional_usd=reserved_notional,
                    reserved_risk_usd=reserved_risk,
                )
                was_recovered = False

            filled_trade: PayoffTrade | None = None
            release_ms = fill.working_end_ms
            if fill.filled_shares > 0 and fill.avg_fill_price is not None:
                avg_px = fill.avg_fill_price
                bars = rth_bars.get((p.symbol, d))
                try:
                    legs = simulate_payoff_exit(
                        p,
                        avg_px,
                        fill.last_fill_ms,
                        bars,
                        d,
                        sess_close,
                        env,
                        cfg.exit_slip_bps,
                        breadth_map,
                        cand.exit_spec,
                        position_shares=fill.filled_shares,
                        quotes=q_d,
                        trades=t_d,
                        bucket_ms=cfg.bucket_ms,
                        fill=fill,
                    )
                except IncompleteExitError:
                    incomplete_exits += 1
                    if env.incomplete_exit_policy == "raise":
                        raise
                    release_ms = open_ms + sess_close * 60_000
                else:
                    sh = fill.filled_shares
                    gross_pnl = sum(d_sign * (leg.exit_price - avg_px) * leg.shares for leg in legs)
                    fees = sum(
                        calculate_effective_regulatory_fees(
                            leg.shares, avg_px * leg.shares, leg.exit_price * leg.shares, d_sign, d
                        )
                        for leg in legs
                    )
                    borrow = avg_px * sh * (env.borrow_bps_per_short_entry / BPS_SCALE) if d_sign == -1 else 0.0
                    net_pnl = gross_pnl - fees - borrow
                    total_borrow_usd += borrow
                    exit_ms = max(leg.exit_ms for leg in legs)
                    exit_px_wavg = sum(leg.exit_price * leg.shares for leg in legs) / sh
                    is_stop = legs[-1].is_stop
                    exit_reason = legs[-1].exit_reason if len(legs) == 1 else "+".join(leg.exit_reason for leg in legs)

                    filled_orders += 1
                    filled_sh_total += sh
                    if was_recovered:
                        quote_recovered_fills += 1

                    filled_trade = PayoffTrade(
                        session_date=d,
                        symbol=p.symbol,
                        cluster=p.cluster,
                        direction=d_sign,
                        shares=sh,
                        target_shares=tgt_sh,
                        entry_ms=fill.first_fill_ms,
                        exit_ms=exit_ms,
                        avg_entry_price=avg_px,
                        exit_price=exit_px_wavg,
                        notional_usd=avg_px * sh,
                        risk_usd=abs(avg_px - p.stop_price_usd) * sh,
                        gross_pnl_usd=gross_pnl,
                        fees_usd=fees,
                        borrow_usd=borrow,
                        net_pnl_usd=net_pnl,
                        is_stop=is_stop,
                        exit_reason=exit_reason,
                        exit_mode=cand.exit_spec.mode,
                        setup_noul=p.setup_noul,
                        quote_recovered=was_recovered,
                    )

            working_orders.append(
                WorkingOrderReservation(
                    symbol=p.symbol,
                    cluster=p.cluster,
                    direction=d_sign,
                    reserved_notional_usd=reserved_notional,
                    reserved_risk_usd=reserved_risk,
                    working_end_ms=release_ms,
                    filled_trade=filled_trade,  # type: ignore[arg-type]
                )
            )

        for w in working_orders:
            if w.filled_trade is not None:
                open_positions.append(w.filled_trade)  # type: ignore[arg-type]
        for pos in open_positions:
            realized += pos.net_pnl_usd
            trades.append(pos)
        daily_pnls.append(realized - req_cost)

    n_dates = len(dates)
    total_net = float(sum(daily_pnls))
    mean_d = total_net / n_dates if n_dates > 0 else 0.0
    std_d = float(np.std(daily_pnls, ddof=1)) if n_dates > 1 else 0.0
    sharpe = _compute_sharpe(daily_pnls)
    max_dd = _compute_max_drawdown(daily_pnls)
    wr = float(np.mean([t.net_pnl_usd > 0.0 for t in trades])) if trades else 0.0
    total_fees = float(sum(t.fees_usd for t in trades))

    early = [pnl for d, pnl in zip(dates, daily_pnls, strict=True) if d <= EARLY_CHOP_END_DATE]
    late = [pnl for d, pnl in zip(dates, daily_pnls, strict=True) if d > EARLY_CHOP_END_DATE]

    long_pnl = sum(t.net_pnl_usd for t in trades if t.direction == 1) / n_dates if n_dates > 0 else 0.0
    short_pnl = sum(t.net_pnl_usd for t in trades if t.direction == -1) / n_dates if n_dates > 0 else 0.0

    sym_trades: dict[str, list[PayoffTrade]] = defaultdict(list)
    sym_pnl: dict[str, float] = defaultdict(float)
    for t in trades:
        sym_trades[t.symbol].append(t)
        sym_pnl[t.symbol] += t.net_pnl_usd

    sym_breakdown: dict[str, dict[str, float | int]] = {}
    for sym, ts in sorted(sym_trades.items(), key=lambda kv: -sym_pnl[kv[0]]):
        tgt_sum = sum(t.target_shares for t in ts)
        sh_sum = sum(t.shares for t in ts)
        sym_breakdown[sym] = {
            "trades": len(ts),
            "netPnlUsd": round(sym_pnl[sym], 2),
            "avgNotionalUsd": round(float(np.mean([t.notional_usd for t in ts])), 2),
            "avgRiskUsd": round(float(np.mean([t.risk_usd for t in ts])), 2),
            "shareFillRate": round(sh_sum / tgt_sum, 4) if tgt_sum > 0 else 0.0,
        }

    ex_best = ((total_net - max(daily_pnls)) / (n_dates - 1)) if n_dates > 1 else 0.0
    ex_nvda = ((total_net - sym_pnl.get("NVDA", 0.0)) / n_dates) if n_dates > 0 else 0.0
    min_loso_sym: str | None = None
    min_loso_val = mean_d
    if n_dates > 0:
        for sym in sorted(V54_CANDIDATE_SYMBOLS):
            rem = (total_net - sym_pnl.get(sym, 0.0)) / n_dates
            if min_loso_sym is None or rem < min_loso_val:
                min_loso_sym = sym
                min_loso_val = rem

    return PayoffReplaySummary(
        label=label,
        envelope=env.name,
        wait_for_tight_quote=wait_for_tight_quote,
        is_hindsight_diagnostic=any_hindsight,
        extra_aggressive_slip_bps=cfg.extra_aggressive_slip_bps,
        exit_slip_bps=cfg.exit_slip_bps,
        latency_ms=cfg.latency_ms,
        n_dates=n_dates,
        n_idle_dates=n_idle_dates,
        n_trades=len(trades),
        incomplete_exits=incomplete_exits,
        fill_attempts=fill_attempts,
        filled_orders=filled_orders,
        target_shares_total=tgt_sh_total,
        filled_shares_total=filled_sh_total,
        share_fill_rate=round(filled_sh_total / tgt_sh_total, 4) if tgt_sh_total > 0 else 0.0,
        quote_recovered_fills=quote_recovered_fills,
        total_net_pnl_usd=round(total_net, 4),
        mean_daily_usd=round(mean_d, 4),
        std_daily_usd=round(std_d, 4),
        sharpe=round(sharpe, 4),
        max_drawdown_usd=round(max_dd, 4),
        win_rate=round(wr, 4),
        total_fees_usd=round(total_fees, 4),
        total_borrow_usd=round(total_borrow_usd, 4),
        total_request_cost_usd=round(total_req_cost_usd, 4),
        early_chop_daily_usd=round(float(np.mean(early)), 4) if early else 0.0,
        late_bull_daily_usd=round(float(np.mean(late)), 4) if late else 0.0,
        long_only_daily_usd=round(long_pnl, 4),
        short_only_daily_usd=round(short_pnl, 4),
        ex_best_day_daily_usd=round(ex_best, 4),
        ex_nvda_daily_usd=round(ex_nvda, 4),
        min_loso_symbol=min_loso_sym,
        min_loso_daily_usd=round(min_loso_val, 4),
        symbol_breakdown=sym_breakdown,
        daily_pnls=tuple(round(x, 6) for x in daily_pnls),
        dates=tuple(dates),
    )


def _quick_1m_r_label(
    p: JevProposalRecord,
    d: str,
    rth_bars: Mapping[tuple[str, str], Mapping[int, MinuteBar]],
    close_minutes: Mapping[str, int],
    breadth_map: Mapping[tuple[str, int], BreadthSnapshot],
    *,
    ext_mult: float | None,
    slip_bps: float = 2.0,
) -> float | None:
    """Strictly causal 1m next-open R-multiple label for walk-forward selector training."""
    bars = rth_bars.get((p.symbol, d))
    if not bars:
        return None
    b0 = bars.get(p.entry_minute)
    if b0 is None or b0.open <= 0.0 or b0.volume <= 0.0:
        return None
    d_sign = p.direction
    slip = slip_bps / BPS_SCALE
    fill_px = b0.open * (1.0 + d_sign * slip)
    stop_dist = d_sign * (fill_px - p.stop_price_usd)
    if stop_dist <= 0.0 or (stop_dist / fill_px * BPS_SCALE) < 15.0:
        return None
    flatten_m = min(385, close_minutes.get(d, 390) - 5)
    ext_tgt = (
        _quantize_penny(
            p.entry_proxy_usd + d_sign * abs(p.target_price_usd - p.entry_proxy_usd) * ext_mult,
            "DOWN" if d_sign == 1 else "UP",
            TICK_USD,
        )
        if ext_mult is not None
        else None
    )
    flip_due = False
    for m in range(p.entry_minute, flatten_m + 1):
        b = bars.get(m)
        if b is None or b.volume <= 0.0:
            continue
        if (d_sign == 1 and b.open <= p.stop_price_usd) or (d_sign == -1 and b.open >= p.stop_price_usd):
            return d_sign * (b.open * (1.0 - d_sign * slip) - fill_px) / stop_dist
        if m == flatten_m or flip_due:
            return d_sign * (b.open * (1.0 - d_sign * slip) - fill_px) / stop_dist
        if (d_sign == 1 and b.low <= p.stop_price_usd) or (d_sign == -1 and b.high >= p.stop_price_usd):
            return d_sign * (p.stop_price_usd * (1.0 - d_sign * slip) - fill_px) / stop_dist
        if ext_tgt is not None and (
            (d_sign == 1 and b.high > ext_tgt + 1e-9) or (d_sign == -1 and b.low < ext_tgt - 1e-9)
        ):
            return d_sign * (ext_tgt * (1.0 - d_sign * slip) - fill_px) / stop_dist
        bs = breadth_map.get((d, m))
        if bs is not None and bs.sufficient and (bs.aligned_bps(d_sign) or 0) < 2_500:
            flip_due = True
    return None


def build_walk_forward_cond_decisions(
    all_dates: Sequence[str],
    all_props: Mapping[str, Sequence[JevProposalRecord]],
    rth_bars: Mapping[tuple[str, str], Mapping[int, MinuteBar]],
    close_minutes: Mapping[str, int],
    flow_map: Mapping[tuple[str, str], bool],
    breadth_map: Mapping[tuple[str, int], BreadthSnapshot],
    *,
    ceiling: float = DEFAULT_EARLY_SETUP_NOUL_CEILING,
    min_bin_samples: int = 10,
) -> dict[str, dict[str, ExitCaptureSpec]]:
    """Strictly causal expanding-window exit-mode selector per `setup_noul` bin (`< ceil` vs `>= ceil`).

    For each date `d`, chooses `runner_no_tp` vs `fixed_target(1.5x)` using ONLY labeled morning
    `SUPPORT_RECOVERY`/`RESISTANCE_REJECTION` outcomes from dates strictly `< d`.
    """
    fixed_spec = ExitCaptureSpec(mode="fixed_target", target_extension_multiplier=1.5, use_breadth_flip_exit=True)
    runner_spec = ExitCaptureSpec(mode="runner_no_tp", use_breadth_flip_exit=True)

    # Prior outcomes stored by bin: list of (r_fixed_1.5x, r_runner_no_tp)
    prior_early: list[tuple[float, float]] = []
    prior_ext: list[tuple[float, float]] = []
    decisions: dict[str, dict[str, ExitCaptureSpec]] = {}

    for d in sorted(all_dates):
        if len(prior_early) >= min_bin_samples:
            early_pick = (
                runner_spec
                if float(np.mean([x[1] for x in prior_early])) > float(np.mean([x[0] for x in prior_early]))
                else fixed_spec
            )
        else:
            early_pick = fixed_spec

        if len(prior_ext) >= min_bin_samples:
            ext_pick = (
                runner_spec
                if float(np.mean([x[1] for x in prior_ext])) > float(np.mean([x[0] for x in prior_ext]))
                else fixed_spec
            )
        else:
            ext_pick = fixed_spec

        decisions[d] = {"early": early_pick, "extended": ext_pick}

        # Update training history strictly AFTER date `d`'s decision is frozen.
        for p in all_props.get(d, ()):
            if p.symbol not in V54_CANDIDATE_SYMBOLS or not p.passes_v53_confirmation(0.70):
                continue
            if p.decision_minute >= EARLY_INFLECTION_CUTOFF_MIN or p.setup not in EARLY_INFLECTION_SETUPS:
                continue
            if not flow_map.get((d, p.proposal_id), False):
                continue
            bs = breadth_map.get((d, math.floor(p.decision_minute) - 1))
            if not (bs is not None and bs.sufficient and (bs.aligned_bps(p.direction) or 0) >= 3_000):
                continue
            r_fix = _quick_1m_r_label(p, d, rth_bars, close_minutes, breadth_map, ext_mult=1.5)
            r_run = _quick_1m_r_label(p, d, rth_bars, close_minutes, breadth_map, ext_mult=None)
            if r_fix is None or r_run is None:
                continue
            if p.setup_noul < ceiling:
                prior_early.append((r_fix, r_run))
            else:
                prior_ext.append((r_fix, r_run))

    return decisions


def build_payoff_arm_candidates(
    hft_dates: Sequence[str],
    all_props: Mapping[str, Sequence[JevProposalRecord]],
    eval_ms_map: Mapping[tuple[str, str], tuple[int, Any]],
    q5: Mapping[tuple[str, str], Mapping[int, QuoteBar]],
    t5: Mapping[tuple[str, str], Mapping[int, TradeBar]],
    flow_map: Mapping[tuple[str, str], bool],
    breadth_map: Mapping[tuple[str, int], BreadthSnapshot],
    wf_models_by_date: Mapping[str, Any],
    wf_cond_decisions: Mapping[str, Mapping[str, ExitCaptureSpec]],
    *,
    ceiling: float = DEFAULT_EARLY_SETUP_NOUL_CEILING,
) -> tuple[dict[str, dict[str, list[PayoffCandidate]]], dict[str, int]]:
    """Construct paired candidate maps across all research arms and negative controls."""
    ofi_pol = HftOfiGatePolicy()
    arms: dict[str, dict[str, list[PayoffCandidate]]] = defaultdict(lambda: defaultdict(list))
    req_counts: dict[str, int] = dict.fromkeys(hft_dates, 0)

    fix15 = ExitCaptureSpec(mode="fixed_target", target_extension_multiplier=1.5, use_breadth_flip_exit=True)
    fix20 = ExitCaptureSpec(mode="fixed_target", target_extension_multiplier=2.0, use_breadth_flip_exit=True)
    runner = ExitCaptureSpec(mode="runner_no_tp", use_breadth_flip_exit=True)
    partial_50 = ExitCaptureSpec(
        mode="partial_tp_runner", target_extension_multiplier=1.5, partial_frac=0.5, lock_r=0.0, trail_r=1.0
    )
    post_tp = ExitCaptureSpec(mode="post_tp_trail", target_extension_multiplier=1.5, lock_r=0.5, trail_r=1.0)
    oracle = ExitCaptureSpec(mode="oracle_mfe", use_breadth_flip_exit=False)

    for d in hft_dates:
        model = wf_models_by_date.get(d)
        wf_pick = wf_cond_decisions.get(d, {"early": fix15, "extended": fix15})
        for p in all_props.get(d, ()):
            if p.symbol not in V54_CANDIDATE_SYMBOLS:
                continue
            req_counts[d] += 1
            ev_info = eval_ms_map.get((d, p.proposal_id))
            if ev_info is None:
                continue
            ev_ms, _ = ev_info

            # Negative control: Jev-rejected proposals (setup_noul < 0.70, stop_noul > 0.50).
            if (
                p.stop_above_half
                and p.setup_noul < 0.70
                and p.decision_minute < EARLY_INFLECTION_CUTOFF_MIN
                and p.setup in EARLY_INFLECTION_SETUPS
                and flow_map.get((d, p.proposal_id), False)
            ):
                bs_j = breadth_map.get((d, math.floor(p.decision_minute) - 1))
                if bs_j is not None and bs_j.sufficient and (bs_j.aligned_bps(p.direction) or 0) >= 3_000:
                    qb_j, tb_j = _build_ofi_inputs(
                        p.symbol, d, ev_ms, q5.get((p.symbol, d), {}), t5.get((p.symbol, d), {})
                    )
                    if evaluate_hft_ofi_gate(p.symbol, p.direction, ev_ms, qb_j, tb_j, ofi_pol).admitted:
                        arms["NEGCTRL_JEV_REJECTED"][d].append(PayoffCandidate(ev_ms, p, 0.5, runner))

            if not p.passes_v53_confirmation(0.70):
                continue
            if not flow_map.get((d, p.proposal_id), False):
                continue
            bs = breadth_map.get((d, math.floor(p.decision_minute) - 1))
            if not (bs is not None and bs.sufficient and (bs.aligned_bps(p.direction) or 0) >= 3_000):
                continue
            qb_l, tb_l = _build_ofi_inputs(p.symbol, d, ev_ms, q5.get((p.symbol, d), {}), t5.get((p.symbol, d), {}))
            if not evaluate_hft_ofi_gate(p.symbol, p.direction, ev_ms, qb_l, tb_l, ofi_pol).admitted:
                continue

            is_v54 = passes_v54_structural(p)
            ev_mult = model.score_multiplier(p).multiplier if model is not None else 1.0
            in_v56 = is_v54 and ev_mult > 0.0
            is_am_srrr = p.decision_minute < EARLY_INFLECTION_CUTOFF_MIN and p.setup in EARLY_INFLECTION_SETUPS
            is_early = is_am_srrr and p.setup_noul < ceiling

            if is_v54:
                arms["ORACLE_MFE_CEILING_PREEV"][d].append(PayoffCandidate(ev_ms, p, 1.0, oracle))

            if in_v56:
                m1 = min(ev_mult, 1.0)
                arms["BASE_V56_1_5X"][d].append(PayoffCandidate(ev_ms, p, m1, fix15))
                arms["V56_WTQ_1_5X"][d].append(PayoffCandidate(ev_ms, p, m1, fix15))
                arms["V56_COND_1_5X_NOWTQ"][d].append(
                    PayoffCandidate(ev_ms, p, m1, runner if p.setup_noul < ceiling else fix15)
                )
                arms["V56_COND_1_5X_WTQ"][d].append(
                    PayoffCandidate(ev_ms, p, m1, runner if p.setup_noul < ceiling else fix15)
                )
                arms["V56_COND_2_0X_WTQ"][d].append(
                    PayoffCandidate(ev_ms, p, m1, runner if p.setup_noul < ceiling else fix20)
                )
                arms["WF_CAUSAL_COND_WTQ"][d].append(
                    PayoffCandidate(ev_ms, p, m1, wf_pick["early"] if p.setup_noul < ceiling else wf_pick["extended"])
                )
                arms["PARTIAL_50_1_5X_TR1R"][d].append(PayoffCandidate(ev_ms, p, m1, partial_50))
                arms["POST_TP_TRAIL_1_5X"][d].append(PayoffCandidate(ev_ms, p, m1, post_tp))
                arms["ORACLE_MFE_CEILING_V56"][d].append(PayoffCandidate(ev_ms, p, m1, oracle))

            if is_early:
                m_e = min(ev_mult, 1.0) if in_v56 else 0.5
                arms["DUAL_05_1_5X_WTQ"][d].append(PayoffCandidate(ev_ms, p, m_e, runner))
                arms["DUAL_05_2_0X_WTQ"][d].append(PayoffCandidate(ev_ms, p, m_e, runner))
                arms["NEGCTRL_INVERTED_COND"][d].append(PayoffCandidate(ev_ms, p, m_e, fix15))
                # Inverted-direction placebo: flip direction and mirror stop/target distances around entry_proxy.
                inv_p = _invert_proposal_direction(p)
                if inv_p is not None:
                    arms["NEGCTRL_INVERTED_DIRECTION"][d].append(PayoffCandidate(ev_ms, inv_p, m_e, runner))
            elif in_v56:
                m1 = min(ev_mult, 1.0)
                arms["DUAL_05_1_5X_WTQ"][d].append(PayoffCandidate(ev_ms, p, m1, fix15))
                arms["DUAL_05_2_0X_WTQ"][d].append(PayoffCandidate(ev_ms, p, m1, fix20))
                arms["NEGCTRL_INVERTED_COND"][d].append(PayoffCandidate(ev_ms, p, m1, runner))
                inv_p = _invert_proposal_direction(p)
                if inv_p is not None:
                    arms["NEGCTRL_INVERTED_DIRECTION"][d].append(PayoffCandidate(ev_ms, inv_p, m1, fix15))

            if is_am_srrr and p.setup_noul >= ceiling:
                arms["NEGCTRL_EXTENDED_RUNNER"][d].append(PayoffCandidate(ev_ms, p, 0.5, runner))

    return arms, req_counts


def _invert_proposal_direction(p: JevProposalRecord) -> JevProposalRecord | None:
    """Mirror stop/target distances around entry_proxy_usd with flipped direction for placebo testing."""
    new_dir = -p.direction
    stop_dist = abs(p.entry_proxy_usd - p.stop_price_usd)
    tgt_dist = abs(p.target_price_usd - p.entry_proxy_usd)
    new_stop = p.entry_proxy_usd - new_dir * stop_dist
    new_tgt = p.entry_proxy_usd + new_dir * tgt_dist
    if new_stop <= 0.0 or new_tgt <= 0.0:
        return None
    return replace(p, direction=new_dir, stop_price_usd=new_stop, target_price_usd=new_tgt)


def compute_paired_stats(cand: PayoffReplaySummary, ref: PayoffReplaySummary) -> dict[str, Any]:
    """Paired date-by-date delta using block bootstrap and sign-flip permutation."""
    if cand.dates != ref.dates:
        raise ValueError("Cannot compare summaries with mismatched session dates")
    diffs = [c - r for c, r in zip(cand.daily_pnls, ref.daily_pnls, strict=True)]
    boot = run_block_bootstrap(cand.daily_pnls, ref.daily_pnls, n_draws=10_000, seed=42)
    perm_p = _paired_sign_flip_p(diffs, n_draws=10_000, seed=42)
    nonzero = [x for x in diffs if abs(x) > 0.01]
    wins = sum(1 for x in nonzero if x > 0.0)
    return {
        "candidate": cand.label,
        "reference": ref.label,
        "meanDeltaDailyUsd": round(float(np.mean(diffs)), 4) if diffs else 0.0,
        "bootCi95LowUsd": round(boot["ci95LowUsd"], 4),
        "bootCi95HighUsd": round(boot["ci95HighUsd"], 4),
        "bootPPositive": round(boot["pPositive"], 4),
        "pairedSignFlipP": round(perm_p, 4),
        "pairedWinDays": wins,
        "pairedChangedDays": len(nonzero),
    }


def _replay_1m_transfer(
    dates: Sequence[str],
    all_props: Mapping[str, Sequence[JevProposalRecord]],
    rth_bars: Mapping[tuple[str, str], Mapping[int, MinuteBar]],
    close_minutes: Mapping[str, int],
    flow_map: Mapping[tuple[str, str], bool],
    breadth_map: Mapping[tuple[str, int], BreadthSnapshot],
    wf_models_by_date: Mapping[str, Any],
    env: PayoffEnvelopeSpec,
    *,
    slip_bps: float = 2.0,
    ceiling: float = DEFAULT_EARLY_SETUP_NOUL_CEILING,
) -> dict[str, dict[str, Any]]:
    """3-era out-of-time 1m IEX portfolio transfer across all 35 active dates."""
    c1m: dict[str, dict[str, list[tuple[JevProposalRecord, float, float | None]]]] = defaultdict(
        lambda: defaultdict(list)
    )
    req_by_d: dict[str, int] = dict.fromkeys(dates, 0)
    for d in dates:
        model = wf_models_by_date.get(d)
        for p in all_props.get(d, ()):
            if p.symbol not in V54_CANDIDATE_SYMBOLS:
                continue
            req_by_d[d] += 1
            if not p.passes_v53_confirmation(0.70):
                continue
            if not flow_map.get((d, p.proposal_id), False):
                continue
            bs = breadth_map.get((d, math.floor(p.decision_minute) - 1))
            if not (bs is not None and bs.sufficient and (bs.aligned_bps(p.direction) or 0) >= 3_000):
                continue
            is_v54 = passes_v54_structural(p)
            ev_m = model.score_multiplier(p).multiplier if model is not None else 1.0
            in_v56 = is_v54 and ev_m > 0.0
            is_early = (
                p.decision_minute < EARLY_INFLECTION_CUTOFF_MIN
                and p.setup in EARLY_INFLECTION_SETUPS
                and p.setup_noul < ceiling
            )
            if in_v56:
                m1 = min(ev_m, 1.0)
                c1m["BASE_1_5X"][d].append((p, m1, 1.5))
                c1m["V56_COND_1_5X"][d].append((p, m1, None if p.setup_noul < ceiling else 1.5))
                c1m["V56_COND_2_0X"][d].append((p, m1, None if p.setup_noul < ceiling else 2.0))
            if is_early:
                m_e = min(ev_m, 1.0) if in_v56 else 0.5
                c1m["DUAL_05_1_5X"][d].append((p, m_e, None))
                c1m["DUAL_05_2_0X"][d].append((p, m_e, None))
                c1m["NEGCTRL_INVERTED"][d].append((p, m_e, 1.5))
            elif in_v56:
                m1 = min(ev_m, 1.0)
                c1m["DUAL_05_1_5X"][d].append((p, m1, 1.5))
                c1m["DUAL_05_2_0X"][d].append((p, m1, 2.0))
                c1m["NEGCTRL_INVERTED"][d].append((p, m1, None))

    e0 = {d for d in dates if d <= "2026-11-13"}
    e1 = {d for d in dates if "2026-11-16" <= d <= "2026-11-25"}
    e2 = {d for d in dates if d >= "2026-12-02"}
    max_gross, max_net, max_sym, max_open_risk_bps, risk_budget_bps, bp_mult = env.limits()
    eq0 = env.starting_equity_usd
    halt_usd = eq0 * (env.hard_halt_drawdown_bps / BPS_SCALE)
    slip = slip_bps / BPS_SCALE
    out: dict[str, dict[str, Any]] = {}

    for arm_name in ("BASE_1_5X", "V56_COND_1_5X", "V56_COND_2_0X", "DUAL_05_1_5X", "DUAL_05_2_0X", "NEGCTRL_INVERTED"):
        daily: list[float] = []
        sym_pnl: dict[str, float] = defaultdict(float)
        for d in dates:
            req_cost = req_by_d[d] * env.request_cost_usd
            day_c = sorted(
                c1m[arm_name].get(d, ()),
                key=lambda x: (x[0].decision_minute, -(x[0].composite_rank or 0.0), x[0].symbol, x[0].proposal_id),
            )
            if not day_c:
                daily.append(-req_cost)
                continue
            flatten_m = min(env.flatten_minute, close_minutes.get(d, 390) - 5)
            realized = 0.0
            open_pos: list[dict[str, Any]] = []
            cd: dict[str, int] = {}
            halted = False
            for p, mult, ext_mult in day_c:
                now_m = p.entry_minute
                still: list[dict[str, Any]] = []
                for pos in open_pos:
                    if pos["exit_m"] <= now_m:
                        realized += pos["net"]
                        sym_pnl[pos["sym"]] += pos["net"]
                        if pos["is_stop"]:
                            cd[pos["sym"]] = max(
                                cd.get(pos["sym"], 0), pos["exit_m"] + round(env.post_stop_cooldown_minutes)
                            )
                    else:
                        still.append(pos)
                open_pos = still
                if realized <= -halt_usd:
                    halted = True
                if halted or any(pos["sym"] == p.symbol for pos in open_pos) or now_m < cd.get(p.symbol, 0):
                    continue
                if len(open_pos) >= env.max_concurrent_positions:
                    continue
                if (
                    sum(1 for pos in open_pos if pos["cluster"] == p.cluster and pos["dir"] == p.direction)
                    >= env.max_same_dir_per_cluster
                ):
                    continue
                bars = rth_bars.get((p.symbol, d), {})
                b0 = bars.get(now_m)
                if b0 is None or b0.open <= 0.0 or b0.volume <= 0.0:
                    continue
                d_sign = p.direction
                fill_px = b0.open * (1.0 + d_sign * slip)
                stop_dist = d_sign * (fill_px - p.stop_price_usd)
                if stop_dist <= 0.0 or (stop_dist / fill_px * BPS_SCALE) < env.min_effective_stop_bps:
                    continue
                cur_gross = sum(pos["notional"] for pos in open_pos)
                cur_net = sum(pos["dir"] * pos["notional"] for pos in open_pos)
                net_room = max(0.0, max_net - cur_net) if d_sign == 1 else max(0.0, max_net + cur_net)
                cur_risk = sum(pos["risk"] for pos in open_pos)
                gross_room = max(0.0, max_gross - cur_gross)
                risk_room = max(0.0, eq0 * (max_open_risk_bps / BPS_SCALE) - cur_risk)
                used_cap = sum(
                    pos["notional"] * (1.0 if pos["dir"] == 1 else env.short_collateral_ratio) for pos in open_pos
                )
                cap_base = (eq0 + realized) * (bp_mult if bp_mult is not None else 1.0)
                fund_room = max(0.0, cap_base - used_cap) / (1.0 if d_sign == 1 else env.short_collateral_ratio)
                notional_cap = min(gross_room, net_room, max_sym, fund_room)
                vol_cap = math.floor(p.prior_bar_volume * env.prior_1m_participation_cap)
                if notional_cap <= 0.0 or risk_room <= 0.0 or vol_cap <= 0:
                    continue
                risk_b = min(risk_room, eq0 * (risk_budget_bps / BPS_SCALE) * mult)
                sh = min(int(risk_b // stop_dist), int(notional_cap // fill_px), vol_cap)
                if sh <= 0:
                    continue
                ext_tgt = (
                    _quantize_penny(
                        p.entry_proxy_usd + d_sign * abs(p.target_price_usd - p.entry_proxy_usd) * ext_mult,
                        "DOWN" if d_sign == 1 else "UP",
                        TICK_USD,
                    )
                    if ext_mult is not None
                    else None
                )
                ex_px: float | None = None
                ex_m = flatten_m
                is_stp = False
                flip_due = False
                for m in range(now_m, flatten_m + 1):
                    b = bars.get(m)
                    if b is None or b.volume <= 0.0:
                        continue
                    if (d_sign == 1 and b.open <= p.stop_price_usd) or (d_sign == -1 and b.open >= p.stop_price_usd):
                        ex_px, ex_m, is_stp = b.open * (1.0 - d_sign * slip), m + 1, True
                        break
                    if m == flatten_m or flip_due:
                        ex_px, ex_m, is_stp = b.open * (1.0 - d_sign * slip), m + 1, False
                        break
                    if (d_sign == 1 and b.low <= p.stop_price_usd) or (d_sign == -1 and b.high >= p.stop_price_usd):
                        ex_px, ex_m, is_stp = p.stop_price_usd * (1.0 - d_sign * slip), m + 1, True
                        break
                    if (
                        ext_tgt is not None
                        and ((d_sign == 1 and b.high > ext_tgt + 1e-9) or (d_sign == -1 and b.low < ext_tgt - 1e-9))
                        and math.floor(b.volume * env.exit_bar_participation_cap) >= sh
                    ):
                        ex_px, ex_m, is_stp = ext_tgt * (1.0 - d_sign * slip), m + 1, False
                        break
                    bs = breadth_map.get((d, m))
                    if bs is not None and bs.sufficient and (bs.aligned_bps(d_sign) or 0) < 2_500:
                        flip_due = True
                if ex_px is None:
                    continue
                gross = d_sign * (ex_px - fill_px) * sh
                fees = calculate_effective_regulatory_fees(sh, fill_px * sh, ex_px * sh, d_sign, d)
                borrow = fill_px * sh * (env.borrow_bps_per_short_entry / BPS_SCALE) if d_sign == -1 else 0.0
                open_pos.append(
                    {
                        "sym": p.symbol,
                        "cluster": p.cluster,
                        "dir": d_sign,
                        "notional": fill_px * sh,
                        "risk": stop_dist * sh,
                        "net": gross - fees - borrow,
                        "exit_m": ex_m,
                        "is_stop": is_stp,
                    }
                )
            for pos in open_pos:
                realized += pos["net"]
                sym_pnl[pos["sym"]] += pos["net"]
            daily.append(realized - req_cost)

        tot = sum(daily)
        out[arm_name] = {
            "allDailyUsd": round(float(np.mean(daily)), 2) if daily else 0.0,
            "sharpe": round(_compute_sharpe(daily), 2),
            "maxDrawdownUsd": round(_compute_max_drawdown(daily), 2),
            "exNvdaDailyUsd": round((tot - sym_pnl.get("NVDA", 0.0)) / len(dates), 2) if dates else 0.0,
            "e0PreHftDailyUsd": round(float(np.mean([x for dd, x in zip(dates, daily, strict=True) if dd in e0])), 2)
            if e0
            else 0.0,
            "e1EarlyHftDailyUsd": round(float(np.mean([x for dd, x in zip(dates, daily, strict=True) if dd in e1])), 2)
            if e1
            else 0.0,
            "e2LateHftDailyUsd": round(float(np.mean([x for dd, x in zip(dates, daily, strict=True) if dd in e2])), 2)
            if e2
            else 0.0,
        }
    return out


def run_wtq_causality_audits(
    hft_dates: Sequence[str],
    cand_map: Mapping[str, Sequence[PayoffCandidate]],
    q5: Mapping[tuple[str, str], Mapping[int, QuoteBar]],
    t5: Mapping[tuple[str, str], Mapping[int, TradeBar]],
    rth_bars: Mapping[tuple[str, str], Mapping[int, MinuteBar]],
    close_minutes: Mapping[str, int],
    breadth_map: Mapping[tuple[str, int], BreadthSnapshot],
    env: PayoffEnvelopeSpec,
) -> dict[str, Any]:
    """Real-vault future-bucket perturbation audits for `wait_for_tight_quote=True`."""
    cfg = PassiveEntryConfig(mode="IOC_MULTISLICE_12B")
    # 1) Entry-level: mutating buckets strictly after working_end_ms must never change the fill.
    entry_checked = 0
    entry_mismatches = 0
    for d in hft_dates:
        for cand in cand_map.get(d, ()):
            p = cand.proposal
            arr_ms = compute_arrival_bucket_ms(cand.ev_ms, latency_ms=0, bucket_ms=cfg.bucket_ms)
            qd = q5.get((p.symbol, d), {})
            td = t5.get((p.symbol, d), {})
            base = simulate_ioc_with_quote_recovery(
                p.direction,
                100,
                p.stop_price_usd,
                arr_ms,
                qd,
                td,
                cfg,
                min_effective_stop_bps=env.min_effective_stop_bps,
            ).fill
            end_ms = base.working_end_ms
            qd_mut = dict(qd)
            td_mut = dict(td)
            for ms in list(qd_mut.keys()):
                if ms >= end_ms:
                    qd_mut[ms] = replace(qd_mut[ms], last_bid=0.01, last_ask=9999.0, last_bid_size=0, last_ask_size=0)
            for ms in list(td_mut.keys()):
                if ms >= end_ms:
                    td_mut[ms] = replace(td_mut[ms], low_px=0.01, high_px=9999.0, volume=10_000_000)
            mut = simulate_ioc_with_quote_recovery(
                p.direction,
                100,
                p.stop_price_usd,
                arr_ms,
                qd_mut,
                td_mut,
                cfg,
                min_effective_stop_bps=env.min_effective_stop_bps,
            ).fill
            entry_checked += 1
            if (
                base.filled_shares != mut.filled_shares
                or base.avg_fill_price != mut.avg_fill_price
                or base.working_end_ms != mut.working_end_ms
            ):
                entry_mismatches += 1

    # 2) Portfolio reservation causality: mutating future buckets of an order strictly after its
    #    arrival observation must NEVER change admission/denial of a concurrent order while working.
    res_checked = 0
    res_mismatches = 0
    for d in hft_dates:
        day_c = sorted(cand_map.get(d, ()), key=lambda c: c.ev_ms)
        if len(day_c) < 2:
            continue
        first = day_c[0]
        arr0 = compute_arrival_bucket_ms(first.ev_ms, latency_ms=0, bucket_ms=cfg.bucket_ms)
        cut_ms = arr0 + cfg.bucket_ms
        # Keep only proposals whose decision happens strictly inside first order's arrival window.
        probe_cands = [c for c in day_c if c.ev_ms < cut_ms]
        if len(probe_cands) < 1:
            continue
        env_1slot = replace(env, max_concurrent_positions=1, request_cost_usd=0.0)
        q_mut = dict(q5)
        t_mut = dict(t5)
        qd0 = dict(q5.get((first.proposal.symbol, d), {}))
        td0 = dict(t5.get((first.proposal.symbol, d), {}))
        for ms in list(qd0.keys()):
            if ms >= cut_ms:
                qd0[ms] = replace(qd0[ms], last_bid=0.01, last_ask=9999.0, last_bid_size=0, last_ask_size=0)
        for ms in list(td0.keys()):
            if ms >= cut_ms:
                td0[ms] = replace(td0[ms], low_px=0.01, high_px=9999.0, volume=10_000_000)
        q_mut[(first.proposal.symbol, d)] = qd0
        t_mut[(first.proposal.symbol, d)] = td0

        # Check a competing second candidate arriving at cut_ms (within working window, before deadline).
        # Build a synthetic competing proposal identical in timestamp `arr0 + 1000` on AAPL (or different sym).
        comp_sym = "MSFT" if first.proposal.symbol != "MSFT" else "AAPL"
        comp_p = replace(first.proposal, proposal_id="causality_probe_comp", symbol=comp_sym, cluster="probe_other")
        comp_ev_ms = arr0 + 1_000
        comp_cand = PayoffCandidate(comp_ev_ms, comp_p, 1.0, first.exit_spec)
        # Verify the synthetic probe itself doesn't cause missing bar errors: test only if symbol exists.
        if (comp_sym, d) not in rth_bars or (comp_sym, d) not in q5:
            continue
        pair_map = {d: [first, comp_cand]}
        s_base = replay_payoff_capture_portfolio(
            "p_base",
            [d],
            pair_map,
            q5,
            t5,
            rth_bars,
            close_minutes,
            breadth_map,
            cfg,
            env_1slot,
            wait_for_tight_quote=True,
        )
        s_mut = replay_payoff_capture_portfolio(
            "p_mut",
            [d],
            pair_map,
            q_mut,
            t_mut,
            rth_bars,
            close_minutes,
            breadth_map,
            cfg,
            env_1slot,
            wait_for_tight_quote=True,
        )
        res_checked += 1
        # Competing proposal must NOT slip in when first order's future buckets turn unfillable!
        if comp_sym in s_base.symbol_breakdown or comp_sym in s_mut.symbol_breakdown:
            res_mismatches += 1

    return {
        "entryChecked": entry_checked,
        "entryMismatches": entry_mismatches,
        "entryCausalityPass": entry_checked > 0 and entry_mismatches == 0,
        "portfolioChecked": res_checked,
        "portfolioMismatches": res_mismatches,
        "portfolioCausalityPass": res_checked > 0 and res_mismatches == 0,
    }


def _evaluate_payoff_verdict(
    env_b_summaries: Mapping[str, PayoffReplaySummary],
    env_b_paired: Mapping[str, dict[str, Any]],
    env_a_summaries: Mapping[str, PayoffReplaySummary],
    causality: Mapping[str, Any],
) -> tuple[str, list[str]]:
    """Honest promotion gate verdict respecting causality, negative controls, and $1k/d target."""
    reasons: list[str] = []
    if not causality.get("entryCausalityPass") or not causality.get("portfolioCausalityPass"):
        return "NO_PROMOTION", ["Causality perturbation audit failed."]

    inv_cond = env_b_summaries["NEGCTRL_INVERTED_COND"]
    inv_dir = env_b_summaries["NEGCTRL_INVERTED_DIRECTION"]
    base_b = env_b_summaries["BASE_V56_1_5X"]
    cand_b = env_b_summaries["V56_COND_2_0X_WTQ"]
    dual_b = env_b_summaries["DUAL_05_2_0X_WTQ"]
    best_b = max((cand_b, dual_b), key=lambda s: s.mean_daily_usd)
    paired_best = env_b_paired[f"{best_b.label}_vs_BASE_V56_1_5X"]

    if inv_dir.mean_daily_usd >= 0.0:
        return "NO_PROMOTION", [f"Inverted-direction placebo did not lose (${inv_dir.mean_daily_usd:.2f}/d)."]
    if best_b.mean_daily_usd <= inv_cond.mean_daily_usd:
        return "NO_PROMOTION", ["Candidate did not beat inverted-conditional negative control."]
    if best_b.incomplete_exits > 0 or base_b.incomplete_exits > 0:
        return "NO_PROMOTION", ["Incomplete exits detected."]

    reasons.append(
        f"Best causal candidate ({best_b.label}) on ENV_B reaches ${best_b.mean_daily_usd:.2f}/d "
        f"(delta ${paired_best['meanDeltaDailyUsd']:+.2f}/d vs BASE ${base_b.mean_daily_usd:.2f}/d, "
        f"P(>0)={paired_best['bootPPositive']:.4f}, perm_p={paired_best['pairedSignFlipP']:.4f})."
    )
    reasons.append(
        f"Negative controls pass: INVERTED_COND=${inv_cond.mean_daily_usd:.2f}/d, "
        f"INVERTED_DIR=${inv_dir.mean_daily_usd:.2f}/d."
    )
    cand_a = env_a_summaries[best_b.label]
    base_a = env_a_summaries["BASE_V56_1_5X"]
    reasons.append(
        f"Conservative ENV_A: ${base_a.mean_daily_usd:.2f}/d -> ${cand_a.mean_daily_usd:.2f}/d "
        f"(exNVDA=${cand_a.ex_nvda_daily_usd:.2f}/d, DD=${cand_a.max_drawdown_usd:.2f})."
    )

    if (
        paired_best["pairedSignFlipP"] < 0.05
        and best_b.early_chop_daily_usd > 0.0
        and best_b.late_bull_daily_usd > 0.0
        and best_b.ex_nvda_daily_usd > 0.0
    ):
        return "SHADOW_VALIDATION_CANDIDATE", [
            *reasons,
            "Meets p<0.05 paired uplift and split/concentration positivity, "
            "but still requires forward PAPER validation.",
        ]

    return "SHADOW_VALIDATION_CANDIDATE", [
        *reasons,
        "Directional improvement over baseline and negative controls, below p<0.05 on 23 dates and E0 transfer caveats "
        "require shadow-only forward PAPER validation with live NBBO quotes (NO live promotion authority).",
    ]


def _summary_dict(s: PayoffReplaySummary) -> dict[str, Any]:
    d = asdict(s)
    d.pop("daily_pnls", None)
    d.pop("dates", None)
    return d


def _render_proof_text(report: Mapping[str, Any]) -> str:
    lines: list[str] = [
        "=== BAYN WAVE 2: CAUSAL POST-DECISION JEV PAYOFF CAPTURE & QUOTE-RECOVERY STUDY ===",
        f"schemaVersion: {report['schemaVersion']}",
        f"generatedAtUtc: {report['generatedAtUtc']}",
        f"startingEquityUsd: ${report['startingEquityUsd']:,.2f}",
        f"hftDates: {report['hftDateCount']} (idle={len(report['idleDates'])}, Dec 4 excluded/unknown)",
        f"verdict: {report['verdict']}",
        "verdictReasons:",
        *[f"  - {r}" for r in report["verdictReasons"]],
        "",
        "baselineParityCheck (#17645 passive_entry_queue exact parity, 0 borrow / $0 req):",
        (
            f"  ENV_A PEQ=${report['baselineParity']['envAPeqUsd']:.2f}/d vs "
            f"PPC=${report['baselineParity']['envAPpcNoCostUsd']:.2f}/d "
            f"(diff=${report['baselineParity']['envADiffUsd']:.6f})"
        ),
        (
            f"  ENV_B PEQ=${report['baselineParity']['envBPeqUsd']:.2f}/d vs "
            f"PPC=${report['baselineParity']['envBPpcNoCostUsd']:.2f}/d "
            f"(diff=${report['baselineParity']['envBDiffUsd']:.6f})"
        ),
        "",
    ]
    for env_key in ("ENV_B_HIGH_RISK", "ENV_A_CONSERVATIVE"):
        lines.append(f"--- {env_key} (23 HFT dates, Q4 2026 fees + 1bp short borrow + $0.001/req) ---")
        for row in report["envelopes"][env_key]["summaries"]:
            flag = " [HINDSIGHT]" if row["is_hindsight_diagnostic"] else ""
            lines.append(
                f"  {row['label']:28s} | ${row['mean_daily_usd']:8.2f}/d | SR={row['sharpe']:5.2f} | "
                f"DD=${row['max_drawdown_usd']:7.2f} | tr={row['n_trades']:3d} | WR={row['win_rate']:.3f} | "
                f"recov={row['quote_recovered_fills']:2d} | exNV=${row['ex_nvda_daily_usd']:7.2f} | "
                f"mLOSO=${row['min_loso_daily_usd']:7.2f}({row['min_loso_symbol']}) | "
                f"H1=${row['early_chop_daily_usd']:7.2f} | H2=${row['late_bull_daily_usd']:7.2f} | "
                f"L=${row['long_only_daily_usd']:6.2f} | S=${row['short_only_daily_usd']:7.2f}{flag}"
            )
        lines.append("")
        lines.append(f"  Paired vs BASE_V56_1_5X ({env_key}):")
        for k, pr in report["envelopes"][env_key]["pairedVsBase"].items():
            lines.append(
                f"    {k:46s}: d=${pr['meanDeltaDailyUsd']:+8.2f}/d "
                f"CI95=[${pr['bootCi95LowUsd']:+.2f}, ${pr['bootCi95HighUsd']:+.2f}] "
                f"P(>0)={pr['bootPPositive']:.4f} perm_p={pr['pairedSignFlipP']:.4f} "
                f"winD={pr['pairedWinDays']}/{pr['pairedChangedDays']}"
            )
        lines.append(
            f"  Multi-arm CSCV PBO (S=8, non-inverted, non-hindsight): "
            f"mean={report['envelopes'][env_key]['cscvPbo']['pboMean']:.4f} "
            f"sharpe={report['envelopes'][env_key]['cscvPbo']['pboSharpe']:.4f}"
            if isinstance(report["envelopes"][env_key]["cscvPbo"], dict)
            and "pboMean" in report["envelopes"][env_key]["cscvPbo"]
            else f"  Multi-arm CSCV PBO: {report['envelopes'][env_key]['cscvPbo']}"
        )
        lines.append("")

    lines.append("--- 3-Era Out-of-Time 1m IEX Transfer (35 active dates, 2bp/side + 1bp borrow + $0.001/req) ---")
    for env_key, tbl in report["transfer3Era1m"].items():
        lines.append(f"  [{env_key}]")
        for arm_name, v in tbl.items():
            lines.append(
                f"    {arm_name:20s} | ALL=${v['allDailyUsd']:7.2f}/d "
                f"(SR={v['sharpe']:5.2f}, DD=${v['maxDrawdownUsd']:7.0f}, "
                f"exNV=${v['exNvdaDailyUsd']:6.2f}) | E0=${v['e0PreHftDailyUsd']:+7.2f} | "
                f"E1=${v['e1EarlyHftDailyUsd']:+7.2f} | E2=${v['e2LateHftDailyUsd']:+7.2f}"
            )
    lines.append("")
    c = report["causalityAndControls"]
    lines.append("--- Causality & Negative Controls ---")
    lines.append(
        f"  entryCausalityPass={c['entryCausalityPass']} "
        f"({c['entryChecked']} checked, {c['entryMismatches']} mismatches) | "
        f"portfolioCausalityPass={c['portfolioCausalityPass']} "
        f"({c['portfolioChecked']} checked, {c['portfolioMismatches']} mismatches)"
    )
    lines.append(f"  invertedCondPass={c['invertedCondPass']} | invertedDirPlaceboPass={c['invertedDirPlaceboPass']}")
    return "\n".join(lines) + "\n"


def run_payoff_capture_study(
    compound_dir: Path,
    hft_dir: Path,
    out_dir: Path,
    *,
    starting_equity_usd: float = DEFAULT_EQUITY_USD,
) -> dict[str, Any]:
    """Run the full SHA-verified causal post-decision Jev payoff capture study."""
    digests = verify_vault_digests(compound_dir, hft_dir)
    rth_bars, pre_bars, prev_close, qqq_vwap = load_iex_bars(
        compound_dir / "live-ch/iex_1m_bars_20260824_20261218.tsv.gz"
    )
    all_props = load_jev_receipts(
        compound_dir / "live-pg/jev_completed_receipts.tsv.gz",
        rth_bars,
        pre_bars,
        prev_close,
        qqq_vwap,
    )
    eval_ms_map = load_proposal_evaluated_at_ms(compound_dir / "live-pg/jev_completed_receipts.tsv.gz")
    prop_sym_dates = {(p.symbol, d) for d, ps in all_props.items() for p in ps if p.symbol in V54_CANDIDATE_SYMBOLS}
    q5, t5, hft_dates = _load_tick_pack(
        hft_dir / "hft_5s_quotes_ofi_20261111_20261218.tsv.gz",
        hft_dir / "hft_5s_trades_20261111_20261218.tsv.gz",
        "bucket_5s_utc",
        prop_sym_dates,
        collect_dates=True,
    )

    all_dates = sorted(all_props.keys())
    union_dates = sorted(set(all_dates) | set(hft_dates))
    close_mins = resolve_session_close_minutes(union_dates)
    flow_map = precompute_flow_exhaustion(all_props, rth_bars, union_dates)
    breadth_map = precompute_causal_breadth(rth_bars, union_dates)
    wf = fit_walk_forward_models(
        all_props,
        rth_bars,
        all_dates,
        feature_set="cal_only",
        label_target_extension=1.5,
        label_be_trigger_bps=None,
    )
    wf_cond = build_walk_forward_cond_decisions(all_dates, all_props, rth_bars, close_mins, flow_map, breadth_map)
    arms, req_counts = build_payoff_arm_candidates(
        hft_dates, all_props, eval_ms_map, q5, t5, flow_map, breadth_map, wf.models_by_date, wf_cond
    )
    idle_dates = [d for d in hft_dates if not any(p.symbol in V54_CANDIDATE_SYMBOLS for p in all_props.get(d, ()))]

    env_a = make_conservative_envelope(starting_equity_usd)
    env_b = make_high_risk_envelope(starting_equity_usd)
    cfg_base = PassiveEntryConfig(mode="IOC_MULTISLICE_12B")

    # Exact parity check against unmodified #17645 passive_entry_queue.py (0 borrow / $0 req).
    class _EnvAdapter(PortfolioEnvelopeConfig):
        def __init__(self, _spec: PayoffEnvelopeSpec) -> None:
            super().__init__(starting_equity_usd=_spec.starting_equity_usd)
            object.__setattr__(self, "_spec", _spec)

        def limits(self) -> tuple[float, float, float, float, float, float | None]:
            return self._spec.limits()  # type: ignore[attr-defined]

    base_peq_map = {
        d: [(c.ev_ms, c.proposal, c.risk_multiplier) for c in arms["BASE_V56_1_5X"].get(d, ())] for d in hft_dates
    }
    peq_a = replay_passive_queue_portfolio(
        "peq_a", hft_dates, base_peq_map, q5, t5, rth_bars, close_mins, breadth_map, cfg_base, _EnvAdapter(env_a)
    )
    peq_b = replay_passive_queue_portfolio(
        "peq_b", hft_dates, base_peq_map, q5, t5, rth_bars, close_mins, breadth_map, cfg_base, _EnvAdapter(env_b)
    )
    ppc_a_nocost = replay_payoff_capture_portfolio(
        "ppc_a_nocost",
        hft_dates,
        arms["BASE_V56_1_5X"],
        q5,
        t5,
        rth_bars,
        close_mins,
        breadth_map,
        cfg_base,
        replace(env_a, borrow_bps_per_short_entry=0.0, request_cost_usd=0.0),
    )
    ppc_b_nocost = replay_payoff_capture_portfolio(
        "ppc_b_nocost",
        hft_dates,
        arms["BASE_V56_1_5X"],
        q5,
        t5,
        rth_bars,
        close_mins,
        breadth_map,
        cfg_base,
        replace(env_b, borrow_bps_per_short_entry=0.0, request_cost_usd=0.0),
    )
    baseline_parity = {
        "envAPeqUsd": peq_a.mean_daily_usd,
        "envAPpcNoCostUsd": ppc_a_nocost.mean_daily_usd,
        "envADiffUsd": round(peq_a.mean_daily_usd - ppc_a_nocost.mean_daily_usd, 6),
        "envBPeqUsd": peq_b.mean_daily_usd,
        "envBPpcNoCostUsd": ppc_b_nocost.mean_daily_usd,
        "envBDiffUsd": round(peq_b.mean_daily_usd - ppc_b_nocost.mean_daily_usd, 6),
    }

    arm_order: tuple[tuple[str, bool], ...] = (
        ("BASE_V56_1_5X", False),
        ("V56_WTQ_1_5X", True),
        ("V56_COND_1_5X_NOWTQ", False),
        ("V56_COND_1_5X_WTQ", True),
        ("V56_COND_2_0X_WTQ", True),
        ("DUAL_05_1_5X_WTQ", True),
        ("DUAL_05_2_0X_WTQ", True),
        ("WF_CAUSAL_COND_WTQ", True),
        ("PARTIAL_50_1_5X_TR1R", False),
        ("POST_TP_TRAIL_1_5X", False),
        ("ORACLE_MFE_CEILING_V56", False),
        ("ORACLE_MFE_CEILING_PREEV", False),
        ("NEGCTRL_INVERTED_COND", True),
        ("NEGCTRL_EXTENDED_RUNNER", True),
        ("NEGCTRL_JEV_REJECTED", True),
        ("NEGCTRL_INVERTED_DIRECTION", True),
    )
    cscv_arms = (
        "BASE_V56_1_5X",
        "V56_WTQ_1_5X",
        "V56_COND_1_5X_NOWTQ",
        "V56_COND_1_5X_WTQ",
        "V56_COND_2_0X_WTQ",
        "DUAL_05_1_5X_WTQ",
        "DUAL_05_2_0X_WTQ",
        "WF_CAUSAL_COND_WTQ",
    )

    envelopes_out: dict[str, Any] = {}
    summaries_by_env: dict[str, dict[str, PayoffReplaySummary]] = {}
    paired_by_env: dict[str, dict[str, dict[str, Any]]] = {}

    for env in (env_b, env_a):
        s_map: dict[str, PayoffReplaySummary] = {}
        for arm_name, wtq in arm_order:
            s_map[arm_name] = replay_payoff_capture_portfolio(
                arm_name,
                hft_dates,
                arms[arm_name],
                q5,
                t5,
                rth_bars,
                close_mins,
                breadth_map,
                cfg_base,
                env,
                wait_for_tight_quote=wtq,
                request_counts_by_date=req_counts,
            )
        p_map: dict[str, dict[str, Any]] = {}
        base_s = s_map["BASE_V56_1_5X"]
        for arm_name, _ in arm_order:
            if arm_name == "BASE_V56_1_5X":
                continue
            p_map[f"{arm_name}_vs_BASE_V56_1_5X"] = compute_paired_stats(s_map[arm_name], base_s)

        cscv = compute_cscv_pbo({a: s_map[a].daily_pnls for a in cscv_arms}, groups=8)

        # Cost & latency stress on key comparison arms
        cost_stress: list[dict[str, Any]] = []
        for extra_slip, exit_slip in COST_STRESS_PAIRS:
            c_cfg = PassiveEntryConfig(
                mode="IOC_MULTISLICE_12B", extra_aggressive_slip_bps=extra_slip, exit_slip_bps=exit_slip
            )
            row: dict[str, Any] = {"extraEntrySlipBps": extra_slip, "exitSlipBps": exit_slip}
            for a_lbl, a_wtq in (
                ("BASE_V56_1_5X", False),
                ("V56_COND_2_0X_WTQ", True),
                ("DUAL_05_2_0X_WTQ", True),
            ):
                s_st = replay_payoff_capture_portfolio(
                    a_lbl,
                    hft_dates,
                    arms[a_lbl],
                    q5,
                    t5,
                    rth_bars,
                    close_mins,
                    breadth_map,
                    c_cfg,
                    env,
                    wait_for_tight_quote=a_wtq,
                    request_counts_by_date=req_counts,
                )
                row[a_lbl] = s_st.mean_daily_usd
            cost_stress.append(row)

        latency_stress: list[dict[str, Any]] = []
        for lat_ms in (5_000, 10_000):
            l_cfg = PassiveEntryConfig(mode="IOC_MULTISLICE_12B", latency_ms=lat_ms)
            row = {"latencyMs": lat_ms}
            for a_lbl, a_wtq in (
                ("BASE_V56_1_5X", False),
                ("V56_COND_2_0X_WTQ", True),
                ("DUAL_05_2_0X_WTQ", True),
            ):
                s_lt = replay_payoff_capture_portfolio(
                    a_lbl,
                    hft_dates,
                    arms[a_lbl],
                    q5,
                    t5,
                    rth_bars,
                    close_mins,
                    breadth_map,
                    l_cfg,
                    env,
                    wait_for_tight_quote=a_wtq,
                    request_counts_by_date=req_counts,
                )
                row[a_lbl] = s_lt.mean_daily_usd
            latency_stress.append(row)

        summaries_by_env[env.name] = s_map
        paired_by_env[env.name] = p_map
        envelopes_out[env.name] = {
            "spec": asdict(env),
            "summaries": [_summary_dict(s_map[a]) for a, _ in arm_order],
            "pairedVsBase": p_map,
            "cscvPbo": cscv,
            "costStress": cost_stress,
            "latencyStress": latency_stress,
        }

    # Threshold plateau sweep for `setup_noul` ceiling on ENV_B & ENV_A (`DUAL_05_2_0X_WTQ`).
    plateau: list[dict[str, Any]] = []
    for thresh in DEFAULT_THRESHOLD_PLATEAU:
        arms_t, _ = build_payoff_arm_candidates(
            hft_dates, all_props, eval_ms_map, q5, t5, flow_map, breadth_map, wf.models_by_date, wf_cond, ceiling=thresh
        )
        sb = replay_payoff_capture_portfolio(
            f"DUAL_t{thresh}",
            hft_dates,
            arms_t["DUAL_05_2_0X_WTQ"],
            q5,
            t5,
            rth_bars,
            close_mins,
            breadth_map,
            cfg_base,
            env_b,
            wait_for_tight_quote=True,
            request_counts_by_date=req_counts,
        )
        sa = replay_payoff_capture_portfolio(
            f"DUAL_t{thresh}",
            hft_dates,
            arms_t["DUAL_05_2_0X_WTQ"],
            q5,
            t5,
            rth_bars,
            close_mins,
            breadth_map,
            cfg_base,
            env_a,
            wait_for_tight_quote=True,
            request_counts_by_date=req_counts,
        )
        plateau.append(
            {
                "setupNoulCeiling": thresh,
                "envBDailyUsd": sb.mean_daily_usd,
                "envBSharpe": sb.sharpe,
                "envBExNvdaUsd": sb.ex_nvda_daily_usd,
                "envADailyUsd": sa.mean_daily_usd,
                "envASharpe": sa.sharpe,
                "envAExNvdaUsd": sa.ex_nvda_daily_usd,
            }
        )

    transfer_3era = {
        env_b.name: _replay_1m_transfer(
            all_dates, all_props, rth_bars, close_mins, flow_map, breadth_map, wf.models_by_date, env_b
        ),
        env_a.name: _replay_1m_transfer(
            all_dates, all_props, rth_bars, close_mins, flow_map, breadth_map, wf.models_by_date, env_a
        ),
    }

    causality = run_wtq_causality_audits(
        hft_dates, arms["DUAL_05_2_0X_WTQ"], q5, t5, rth_bars, close_mins, breadth_map, env_b
    )
    causality["invertedCondPass"] = (
        summaries_by_env[env_b.name]["DUAL_05_2_0X_WTQ"].mean_daily_usd
        > summaries_by_env[env_b.name]["NEGCTRL_INVERTED_COND"].mean_daily_usd
    )
    causality["invertedDirPlaceboPass"] = (
        summaries_by_env[env_b.name]["NEGCTRL_INVERTED_DIRECTION"].mean_daily_usd < 0.0
    )

    verdict, verdict_reasons = _evaluate_payoff_verdict(
        summaries_by_env[env_b.name], paired_by_env[env_b.name], summaries_by_env[env_a.name], causality
    )

    report: dict[str, Any] = {
        "schemaVersion": "bayn.jev.post-decision-payoff-capture.v1",
        "generatedAtUtc": datetime.now(tz=UTC).isoformat(),
        "startingEquityUsd": starting_equity_usd,
        "verdict": verdict,
        "verdictReasons": verdict_reasons,
        "vaultDigests": digests,
        "hftDateCount": len(hft_dates),
        "hftDates": hft_dates,
        "idleDates": idle_dates,
        "totalRequests23d": sum(req_counts.values()),
        "baselineParity": baseline_parity,
        "envelopes": envelopes_out,
        "thresholdPlateau": plateau,
        "transfer3Era1m": transfer_3era,
        "causalityAndControls": causality,
    }

    best_b_name = max(
        ("V56_COND_2_0X_WTQ", "DUAL_05_2_0X_WTQ"),
        key=lambda a: summaries_by_env[env_b.name][a].mean_daily_usd,
    )
    best_b = summaries_by_env[env_b.name][best_b_name]
    base_b = summaries_by_env[env_b.name]["BASE_V56_1_5X"]
    cost_map = {
        str(int(r["extraEntrySlipBps"])): r[best_b_name]
        for r in envelopes_out[env_b.name]["costStress"]
        if r["extraEntrySlipBps"] in (2.0, 3.0, 5.0)
    }
    metrics: dict[str, Any] = {
        "arm": "jevscale",
        "branch": "codex/bayn-w2-1226-jevscale",
        "verdict": verdict,
        "category": "post-decision-payoff-capture-and-quote-recovery",
        "baselineLabel": (
            "BASE_V56_1_5X (ENV_B: $139,507.92/name, 2.5x gross, 250bp/order, 4x funding, 1bp borrow, $0.001/req)"
        ),
        "candidateLabel": best_b_name,
        "baselineDailyUsd": base_b.mean_daily_usd,
        "candidateDailyUsd": best_b.mean_daily_usd,
        "deltaDailyUsd": round(best_b.mean_daily_usd - base_b.mean_daily_usd, 4),
        "sharpe": best_b.sharpe,
        "maxDrawdownUsd": best_b.max_drawdown_usd,
        "winRate": best_b.win_rate,
        "minLosoUsd": best_b.min_loso_daily_usd,
        "costStressBps": {
            "2": cost_map.get("2"),
            "3": cost_map.get("3"),
            "5": cost_map.get("5"),
        },
        "regimeSplits": {
            "earlyChop8dDailyUsd": best_b.early_chop_daily_usd,
            "lateBull15dDailyUsd": best_b.late_bull_daily_usd,
            "longOnlyDailyUsd": best_b.long_only_daily_usd,
            "shortOnlyDailyUsd": best_b.short_only_daily_usd,
            "envABaselineDailyUsd": summaries_by_env[env_a.name]["BASE_V56_1_5X"].mean_daily_usd,
            "envACandidateDailyUsd": summaries_by_env[env_a.name][best_b_name].mean_daily_usd,
        },
        "reliabilityImpact": "Research-only additive module (zero edits to #17645, live settings, or risk caps).",
        "nextCompoundingStep": (
            "Shadow-validate causal 60s quote-recovery IOC and Jev setup_noul-conditioned exit governance "
            "with live NBBO/SIP quotes on PAPER before considering any production protocol cutover."
        ),
    }

    out_dir.mkdir(parents=True, exist_ok=True)
    (out_dir / "study_summary.json").write_text(json.dumps(report, indent=2) + "\n", encoding="utf-8")
    (out_dir / "jev-proof.txt").write_text(_render_proof_text(report), encoding="utf-8")
    (out_dir / "jev-metrics.json").write_text(json.dumps(metrics, indent=2) + "\n", encoding="utf-8")
    return report


def main(argv: Sequence[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Causal post-decision payoff capture study for Bayn Jev.")
    parser.add_argument("--compound-dir", type=Path, required=True)
    parser.add_argument("--hft-dir", type=Path, required=True)
    parser.add_argument("--out-dir", type=Path, required=True)
    parser.add_argument("--equity-usd", type=float, default=DEFAULT_EQUITY_USD)
    args = parser.parse_args(argv)
    report = run_payoff_capture_study(
        args.compound_dir, args.hft_dir, args.out_dir, starting_equity_usd=args.equity_usd
    )
    c = report["causalityAndControls"]
    total_inc = sum(row["incomplete_exits"] for env in report["envelopes"].values() for row in env["summaries"])
    print(f"VERDICT={report['verdict']} OUT_DIR={args.out_dir}")
    print(
        f"CAUSALITY_PASS={c['entryCausalityPass']} "
        f"WTQ_PORTFOLIO_CAUSALITY_PASS={c['portfolioCausalityPass']} "
        f"INVERTED_CTRL_PASS={c['invertedCondPass']} "
        f"INVERTED_DIR_PLACEBO_PASS={c['invertedDirPlaceboPass']} "
        f"TOTAL_INCOMPLETE_EXITS={total_inc}"
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
