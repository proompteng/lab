"""Honest passive entry, FIFO queue-priority, and adverse-selection evaluator for Bayn Jev.

Research-only module built for Wave 2 (`codex/bayn-w2-1226-jevqueue`) to test whether passive
entry or price-improvement execution can improve sustainable intraday net P&L on Bayn Jev at
fixed capital ($93,005.28) across the immutable `jev-compound-v1` and `jev-hft-pack-v1` vaults.

Core execution realism invariants:
  - Strictly post-decision clock: arrival bucket `((ev_ms + latency_ms) // bucket_ms + 1) * bucket_ms`.
  - Rejects missing, non-positive, crossed, zero-size, stale, or wide arrival quotes.
  - Cancels resting passive legs immediately when quotes disappear/cross/zero-size, when the quote
    invalidates the protective stop, or when a strictly completed prior bucket triggers OFI cancel.
  - Strict FIFO queue depletion: touch without trade-through depletes `Q_ahead` using opposing
    tick-signed volume (`downtick_vol` for BUY, `uptick_vol` for SELL); strict trade-through fills
    up to `floor(bucket_vol * max_bucket_participation)`.
  - Zero-extra-slippage displayed touch (0 bp) is the honest primary aggressive baseline, paired
    with live calibrated trade-VWAP (+0.66 bp) and a 0/1/2/3/5 bp stress grid.
  - Two-phase portfolio commitment: no fallback to candidate #2 when a committed entry loses fills.
  - Every eligible quote date (including zero-receipt idle days) counts once in daily statistics.
  - Never submits orders, reads credentials, calls paid models, or mutates live/pinned settings.
"""

from __future__ import annotations

import argparse
import csv
import gzip
import hashlib
import json
import math
from collections import Counter, defaultdict
from collections.abc import Mapping, Sequence
from dataclasses import asdict, dataclass, replace
from datetime import UTC, datetime
from pathlib import Path
from typing import Any, Literal
from zoneinfo import ZoneInfo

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
    EXPECTED_COMPOUND_MANIFEST_SHA256,
    EXPECTED_HFT_MANIFEST_SHA256,
    HftOfiGatePolicy,
    HftQuoteBucket5s,
    HftTradeBucket5s,
    _paired_sign_flip_p,
    _parse_utc_ms,
    evaluate_hft_ofi_gate,
    load_proposal_evaluated_at_ms,
)
from bayn_research.jev.jev_metalabel_calibration import (
    BPS_SCALE,
    JevProposalRecord,
    MinuteBar,
    calculate_effective_regulatory_fees,
    fit_walk_forward_models,
    load_iex_bars,
    load_jev_receipts,
    run_block_bootstrap,
)


class IncompleteExitError(RuntimeError):
    """Raised when no valid exit bar is available and incomplete_exit_policy='raise'."""


NY_TZ = ZoneInfo("America/New_York")
DEFAULT_EQUITY_USD = 93_005.28
EXPECTED_WAVE7_LEDGER_SHA256 = "678f42577f659abd49f297b8f5e2ed9460065af9e2bc49a0c6a2a60f1dffafb0"
LIVE_ALPACA_VS_5S_VWAP_BPS = 0.66
EARLY_CHOP_END_DATE = "2026-11-25"
DEFAULT_BUCKET_5S_MS = 5_000
DEFAULT_BUCKET_1S_MS = 1_000
TICK_USD = 0.01

CONSUMED_COMPOUND_FILES: tuple[str, ...] = (
    "live-ch/iex_1m_bars_20260824_20261218.tsv.gz",
    "live-pg/jev_completed_receipts.tsv.gz",
    "live-pg/orders_live.tsv.gz",
)
CONSUMED_HFT_FILES: tuple[str, ...] = (
    "hft_5s_quotes_ofi_20261111_20261218.tsv.gz",
    "hft_5s_trades_20261111_20261218.tsv.gz",
    "hft_1s_quotes_open_close_20261124_20261218.tsv.gz",
    "hft_1s_trades_open_close_20261124_20261218.tsv.gz",
)

PassiveExecutionMode = Literal[
    "IOC_1SHOT_TOUCH",
    "IOC_MULTISLICE_3B",
    "PASSIVE_JOIN_FIFO",
    "PASSIVE_PENNY_IMPROVE",
    "PASSIVE_MID_STRICT",
    "PASSIVE_RETRACE_5BP",
    "PASSIVE_JOIN_ESC_IOC",
    "HYBRID_IOC1_PASS_JOIN",
    "HYBRID_IOC1_PASS_MID",
    "OPTIMISTIC_TOUCH_NO_QUEUE",
]
EnvelopeKind = Literal["conservative_v6", "v7_2_5x_capped"]
ExitHorizonKind = Literal["unchoked_1_5x_session", "v53_45m_be20"]
IncompleteExitPolicy = Literal["raise", "mark_incomplete"]


@dataclass(frozen=True)
class QuoteBar:
    """Top-of-book quote summary for a single discrete tick bucket (5s or 1s)."""

    bucket_start_ms: int
    first_bid: float
    first_ask: float
    last_bid: float
    last_ask: float
    last_bid_size: int
    last_ask_size: int
    med_spread_bps: float
    cks_ofi: int

    def is_valid_first(self) -> bool:
        return self.first_bid > 0.0 and self.first_ask > self.first_bid

    def is_valid_last(self) -> bool:
        return self.last_bid > 0.0 and self.last_ask > self.last_bid

    def first_mid(self) -> float:
        return 0.5 * (self.first_bid + self.first_ask)

    def first_spread_bps(self) -> float:
        mid = self.first_mid()
        return (self.first_ask - self.first_bid) / mid * BPS_SCALE if mid > 0.0 else math.inf

    def touch_price(self, direction: int) -> float:
        return self.first_ask if direction == 1 else self.first_bid

    def opp_displayed_size(self, direction: int) -> int:
        return max(0, self.last_ask_size if direction == 1 else self.last_bid_size)

    def same_displayed_size(self, direction: int) -> int:
        return max(0, self.last_bid_size if direction == 1 else self.last_ask_size)


@dataclass(frozen=True)
class TradeBar:
    """Trade summary for a single discrete tick bucket (5s or 1s)."""

    bucket_start_ms: int
    open_px: float
    high_px: float
    low_px: float
    close_px: float
    volume: int
    vwap: float
    uptick_vol: int
    downtick_vol: int


@dataclass(frozen=True)
class PassiveEntryConfig:
    """Execution parameters for causal entry simulation."""

    mode: PassiveExecutionMode
    bucket_ms: int = DEFAULT_BUCKET_5S_MS
    wait_secs: int = 60
    latency_ms: int = 0
    max_spread_bps: float = 15.0
    extra_aggressive_slip_bps: float = 0.0
    exit_slip_bps: float = 2.0
    max_bucket_participation: float = 0.25
    extra_queue_shares: int = 0
    queue_multiplier: float = 1.0
    adverse_abort_bps: float | None = None
    enable_causal_ofi_cancel: bool = False
    require_live_quote_each_bucket: bool = True
    max_quote_age_ms: int = 15_000
    multislice_buckets: int = 3
    retrace_bps: float = 5.0
    tick_usd: float = TICK_USD

    def __post_init__(self) -> None:
        if self.bucket_ms <= 0:
            raise ValueError("bucket_ms must be positive")
        if self.wait_secs < 0:
            raise ValueError("wait_secs must be non-negative")
        if self.latency_ms < 0:
            raise ValueError("latency_ms must be non-negative")
        if self.max_spread_bps <= 0.0:
            raise ValueError("max_spread_bps must be positive")
        if self.extra_aggressive_slip_bps < 0.0 or self.exit_slip_bps < 0.0:
            raise ValueError("slippage bps must be non-negative")
        if not (0.0 < self.max_bucket_participation <= 1.0):
            raise ValueError("max_bucket_participation must lie in (0, 1]")
        if self.extra_queue_shares < 0 or self.queue_multiplier < 0.0:
            raise ValueError("queue parameters must be non-negative")
        if self.adverse_abort_bps is not None and self.adverse_abort_bps < 0.0:
            raise ValueError("adverse_abort_bps must be non-negative when set")
        if self.max_quote_age_ms < 0:
            raise ValueError("max_quote_age_ms must be non-negative")
        if self.multislice_buckets < 1:
            raise ValueError("multislice_buckets must be >= 1")


@dataclass(frozen=True)
class PortfolioEnvelopeConfig:
    """Fixed-capital risk, funding, and exit-horizon configuration."""

    starting_equity_usd: float = DEFAULT_EQUITY_USD
    envelope: EnvelopeKind = "conservative_v6"
    exit_horizon: ExitHorizonKind = "unchoked_1_5x_session"
    use_breadth_flip_exit: bool = True
    max_concurrent_positions: int = 4
    max_same_dir_per_cluster: int = 2
    post_stop_cooldown_minutes: float = 15.0
    hard_halt_drawdown_bps: float = 400.0
    short_collateral_ratio: float = 1.5
    prior_1m_participation_cap: float = 0.25
    min_effective_stop_bps: float = 15.0
    target_extension_multiplier: float = 1.5
    be_trigger_bps: float = 20.0
    be_buffer_bps: float = 5.0
    be_max_holding_minutes: int = 45
    flatten_minute: int = 385
    incomplete_exit_policy: IncompleteExitPolicy = "raise"

    def limits(self) -> tuple[float, float, float, float, float, float | None]:
        """Return `(max_gross, max_net, max_sym, max_open_risk_bps, risk_budget_bps, bp_mult)`."""
        eq = self.starting_equity_usd
        if self.envelope == "v7_2_5x_capped":
            return (eq * 2.5, eq * 1.667, eq * 1.5, 375.0, 100.0, 4.0)
        if self.envelope == "conservative_v6":
            return (eq * 1.8, eq * 1.0, eq * 1.0, 400.0, 100.0, None)
        raise ValueError(f"Unsupported envelope: {self.envelope!r}")


@dataclass(frozen=True)
class PassiveFillResult:
    """Detailed outcome of simulating a single entry execution."""

    target_shares: int
    filled_shares: int
    lost_shares: int
    ioc_shares: int
    ioc_cost: float
    passive_shares: int
    passive_cost: float
    escalated_shares: int
    escalated_cost: float
    avg_fill_price: float | None
    arrival_touch_price: float | None
    arrival_spread_bps: float | None
    last_fill_ms: int
    arrival_rejected_reason: str | None
    quote_disappeared: bool
    stop_invalidated_while_waiting: bool
    ofi_canceled: bool
    adverse_aborted: bool
    price_improvement_vs_touch_bps: float | None


@dataclass(frozen=True)
class AdverseSelectionMetrics:
    """Un-displaced single-proposal passive vs aggressive decomposition."""

    cohort: str
    mode: str
    resolution: str
    wait_secs: int
    total_proposals: int
    valid_arrival_quotes: int
    quote_disappeared_arrival: int
    evaluated_count: int
    filled_count: int
    unfilled_count: int
    fill_rate: float
    quote_disappeared_during_wait: int
    aggressive_touch_mean_bps: float | None
    aggressive_vwap_mean_bps: float | None
    unconditional_passive_bps: float | None
    filled_passive_mean_bps: float | None
    filled_aggr_mean_bps: float | None
    unfilled_aggr_mean_bps: float | None
    adverse_selection_bps: float | None
    adverse_selection_welch_t: float | None
    missed_winner_cost_bps: float | None
    price_improvement_vs_touch_bps: float | None
    price_improvement_vs_vwap_bps: float | None
    arrival_spread_med_bps: float | None
    arrival_spread_le_5bp_pct: float | None
    post_arrival_drift_bps: dict[str, float]


@dataclass(frozen=True)
class PortfolioTrade:
    """Closed trade record from portfolio replay."""

    session_date: str
    symbol: str
    cluster: str
    direction: int
    shares: int
    ioc_shares: int
    passive_shares: int
    escalated_shares: int
    entry_ms: int
    exit_ms: int
    avg_entry_price: float
    exit_price: float
    arrival_touch_price: float
    notional_usd: float
    risk_usd: float
    gross_pnl_usd: float
    fees_usd: float
    net_pnl_usd: float
    ioc_leg_pnl_usd: float
    passive_leg_pnl_usd: float
    escalated_leg_pnl_usd: float
    is_stop: bool
    exit_reason: str


@dataclass(frozen=True)
class PortfolioReplaySummary:
    """Portfolio-level metrics over all eligible dates (including idle days)."""

    label: str
    mode: str
    envelope: str
    exit_horizon: str
    extra_aggressive_slip_bps: float
    exit_slip_bps: float
    wait_secs: int
    latency_ms: int
    extra_queue_shares: int
    queue_multiplier: float
    enable_causal_ofi_cancel: bool
    n_dates: int
    n_idle_dates: int
    n_trades: int
    incomplete_exits: int
    fill_attempts: int
    filled_orders: int
    order_fill_rate: float
    target_shares_total: int
    filled_shares_total: int
    share_fill_rate: float
    passive_shares_total: int
    ioc_shares_total: int
    escalated_shares_total: int
    quote_disappeared_count: int
    stop_invalidated_count: int
    ofi_canceled_count: int
    adverse_aborted_count: int
    total_net_pnl_usd: float
    mean_daily_usd: float
    std_daily_usd: float
    sharpe: float
    max_drawdown_usd: float
    win_rate: float
    total_fees_usd: float
    price_improvement_usd: float
    ioc_leg_daily_usd: float
    passive_leg_daily_usd: float
    escalated_leg_daily_usd: float
    passive_filled_trades: int
    passive_filled_win_rate: float | None
    ioc_only_trades: int
    ioc_only_win_rate: float | None
    early_chop_daily_usd: float
    late_bull_daily_usd: float
    long_only_daily_usd: float
    short_only_daily_usd: float
    ex_best_day_daily_usd: float
    drop_nvda_daily_usd: float
    min_loso_symbol: str | None
    min_loso_daily_usd: float
    daily_pnls: tuple[float, ...]
    dates: tuple[str, ...]


def _sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as fh:
        for chunk in iter(lambda: fh.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def verify_vault_digests(compound_dir: Path, hft_dir: Path) -> dict[str, str]:
    """Verify SHA-256 digests for all immutable vault manifests and consumed archives."""
    c_manifest_path = compound_dir / "MANIFEST.json"
    c_ledger_path = compound_dir / "wave7-compounding-ledger.json"
    h_manifest_path = hft_dir / "MANIFEST.json"

    c_manifest_sha = _sha256_file(c_manifest_path)
    c_ledger_sha = _sha256_file(c_ledger_path)
    h_manifest_sha = _sha256_file(h_manifest_path)

    if c_manifest_sha != EXPECTED_COMPOUND_MANIFEST_SHA256:
        raise ValueError(f"compound MANIFEST mismatch: {c_manifest_sha} != {EXPECTED_COMPOUND_MANIFEST_SHA256}")
    if c_ledger_sha != EXPECTED_WAVE7_LEDGER_SHA256:
        raise ValueError(f"wave7 ledger mismatch: {c_ledger_sha} != {EXPECTED_WAVE7_LEDGER_SHA256}")
    if h_manifest_sha != EXPECTED_HFT_MANIFEST_SHA256:
        raise ValueError(f"hft MANIFEST mismatch: {h_manifest_sha} != {EXPECTED_HFT_MANIFEST_SHA256}")

    digests: dict[str, str] = {
        "jev-compound-v1/MANIFEST.json": c_manifest_sha,
        "jev-compound-v1/wave7-compounding-ledger.json": c_ledger_sha,
        "jev-hft-pack-v1/MANIFEST.json": h_manifest_sha,
    }

    c_manifest = json.loads(c_manifest_path.read_text(encoding="utf-8"))
    c_expected = {e["path"]: e["sha256"] for e in c_manifest.get("files", ())}
    for rel in CONSUMED_COMPOUND_FILES:
        actual = _sha256_file(compound_dir / rel)
        if actual != c_expected.get(rel):
            raise ValueError(f"{rel} SHA-256 mismatch: {actual} != {c_expected.get(rel)}")
        digests[f"jev-compound-v1/{rel}"] = actual

    h_manifest = json.loads(h_manifest_path.read_text(encoding="utf-8"))
    h_expected = {e["path"]: e["sha256"] for e in h_manifest.get("files", ())}
    for rel in CONSUMED_HFT_FILES:
        actual = _sha256_file(hft_dir / rel)
        if actual != h_expected.get(rel):
            raise ValueError(f"{rel} SHA-256 mismatch: {actual} != {h_expected.get(rel)}")
        digests[f"jev-hft-pack-v1/{rel}"] = actual

    return digests


def compute_arrival_bucket_ms(
    evaluated_at_ms: int,
    *,
    latency_ms: int = 0,
    bucket_ms: int = DEFAULT_BUCKET_5S_MS,
) -> int:
    """Return the first strictly post-decision bucket start timestamp."""
    if bucket_ms <= 0:
        raise ValueError("bucket_ms must be positive")
    if latency_ms < 0:
        raise ValueError("latency_ms must be non-negative")
    return ((evaluated_at_ms + latency_ms) // bucket_ms + 1) * bucket_ms


def _empty_fill(target_shares: int, arr_ms: int, reason: str | None) -> PassiveFillResult:
    return PassiveFillResult(
        target_shares=target_shares,
        filled_shares=0,
        lost_shares=target_shares,
        ioc_shares=0,
        ioc_cost=0.0,
        passive_shares=0,
        passive_cost=0.0,
        escalated_shares=0,
        escalated_cost=0.0,
        avg_fill_price=None,
        arrival_touch_price=None,
        arrival_spread_bps=None,
        last_fill_ms=arr_ms,
        arrival_rejected_reason=reason,
        quote_disappeared=False,
        stop_invalidated_while_waiting=False,
        ofi_canceled=False,
        adverse_aborted=False,
        price_improvement_vs_touch_bps=None,
    )


def _compute_passive_limit_and_queue(
    mode: PassiveExecutionMode,
    direction: int,
    qa: QuoteBar,
    cfg: PassiveEntryConfig,
) -> tuple[float, int]:
    """Compute limit price and initial FIFO queue-ahead shares for a passive leg."""
    fb, fa = qa.first_bid, qa.first_ask
    same_sz = qa.same_displayed_size(direction)
    base_q = round(same_sz * cfg.queue_multiplier) + cfg.extra_queue_shares

    if mode in ("PASSIVE_JOIN_FIFO", "PASSIVE_JOIN_ESC_IOC", "HYBRID_IOC1_PASS_JOIN"):
        lim = fb if direction == 1 else fa
        return lim, base_q
    if mode == "PASSIVE_PENNY_IMPROVE":
        if fa - fb >= 2.0 * cfg.tick_usd - 1e-9:
            lim = round(fb + cfg.tick_usd, 2) if direction == 1 else round(fa - cfg.tick_usd, 2)
            return lim, cfg.extra_queue_shares
        lim = fb if direction == 1 else fa
        return lim, base_q
    if mode in ("PASSIVE_MID_STRICT", "HYBRID_IOC1_PASS_MID"):
        lim = _quantize_penny(qa.first_mid(), "DOWN" if direction == 1 else "UP", cfg.tick_usd)
        return lim, cfg.extra_queue_shares
    if mode == "PASSIVE_RETRACE_5BP":
        raw_lim = qa.first_mid() * (1.0 - direction * cfg.retrace_bps / BPS_SCALE)
        lim = _quantize_penny(raw_lim, "DOWN" if direction == 1 else "UP", cfg.tick_usd)
        return lim, cfg.extra_queue_shares
    if mode == "OPTIMISTIC_TOUCH_NO_QUEUE":
        lim = fb if direction == 1 else fa
        return lim, 0
    raise ValueError(f"Mode {mode!r} does not place a passive leg")


def _stop_breached_by_quote(direction: int, qb: QuoteBar, stop_price_usd: float) -> bool:
    if direction == 1:
        return qb.first_bid <= stop_price_usd
    return qb.first_ask >= stop_price_usd


def simulate_entry_execution(
    direction: int,
    target_shares: int,
    stop_price_usd: float,
    arr_ms: int,
    quote_series: Mapping[int, QuoteBar],
    trade_series: Mapping[int, TradeBar],
    cfg: PassiveEntryConfig,
) -> PassiveFillResult:
    """Strictly causal discrete-bucket entry simulator (aggressive, passive FIFO, or hybrid)."""
    if direction not in (-1, 1):
        raise ValueError(f"direction must be +1 or -1, got {direction!r}")
    if target_shares <= 0:
        return _empty_fill(0, arr_ms, "NONPOSITIVE_TARGET_SHARES")

    qa = quote_series.get(arr_ms)
    if qa is None:
        return _empty_fill(target_shares, arr_ms, "MISSING_ARRIVAL_QUOTE")
    if not qa.is_valid_first():
        return _empty_fill(target_shares, arr_ms, "INVALID_OR_CROSSED_ARRIVAL_QUOTE")
    sp_bps = qa.first_spread_bps()
    if sp_bps > cfg.max_spread_bps:
        return _empty_fill(target_shares, arr_ms, "ARRIVAL_SPREAD_EXCEEDS_CAP")
    disp_sz = qa.opp_displayed_size(direction)
    if cfg.mode != "OPTIMISTIC_TOUCH_NO_QUEUE" and disp_sz <= 0:
        return _empty_fill(target_shares, arr_ms, "ZERO_ARRIVAL_DISPLAYED_SIZE")

    touch_px = qa.touch_price(direction)
    mid_arr = qa.first_mid()
    entry_slip = cfg.extra_aggressive_slip_bps / BPS_SCALE
    b_ms = cfg.bucket_ms
    n_wait_buckets = (cfg.wait_secs * 1_000) // b_ms

    ioc_sh = 0
    ioc_cost = 0.0
    pass_sh = 0
    pass_cost = 0.0
    esc_sh = 0
    esc_cost = 0.0
    last_fill_ms = arr_ms
    quote_disappeared = False
    stop_invalidated = False
    ofi_canceled = False
    adverse_aborted = False

    def _run_passive_leg(
        rem_sh: int,
        lim_px: float,
        q_ahead_init: int,
        start_ms: int,
        allow_esc: bool,
    ) -> int:
        nonlocal pass_sh, pass_cost, esc_sh, esc_cost, last_fill_ms
        nonlocal quote_disappeared, stop_invalidated, ofi_canceled, adverse_aborted
        rem_q = max(0, q_ahead_init)
        cur = rem_sh
        last_valid_quote_ms = arr_ms
        abort_ms = start_ms + n_wait_buckets * b_ms
        is_optimistic = cfg.mode == "OPTIMISTIC_TOUCH_NO_QUEUE"

        for k in range(n_wait_buckets):
            if cur <= 0:
                break
            bms = start_ms + k * b_ms

            # Causal OFI cancel checks ONLY strictly completed prior bucket (bms - b_ms).
            if cfg.enable_causal_ofi_cancel and k > 0 and not is_optimistic:
                pq = quote_series.get(bms - b_ms)
                pt = trade_series.get(bms - b_ms)
                if pq is not None:
                    al_ofi = direction * pq.cks_ofi
                    al_imb = direction * ((pt.uptick_vol - pt.downtick_vol) if pt is not None else 0)
                    if al_ofi < 0 and al_imb < 0:
                        ofi_canceled = True
                        abort_ms = bms
                        break

            qb = quote_series.get(bms)
            if not is_optimistic:
                if qb is None or not qb.is_valid_first() or qb.opp_displayed_size(direction) <= 0:
                    if cfg.require_live_quote_each_bucket:
                        quote_disappeared = True
                        abort_ms = bms
                        break
                    if (bms - last_valid_quote_ms) > cfg.max_quote_age_ms:
                        quote_disappeared = True
                        abort_ms = bms
                        break
                else:
                    last_valid_quote_ms = bms
                    if _stop_breached_by_quote(direction, qb, stop_price_usd):
                        stop_invalidated = True
                        return cur
                    if cfg.adverse_abort_bps is not None and k > 0:
                        adv_drift = direction * (qb.first_mid() - mid_arr) / mid_arr * BPS_SCALE
                        if adv_drift > cfg.adverse_abort_bps + 1e-12:
                            adverse_aborted = True
                            abort_ms = bms
                            break

            tb = trade_series.get(bms)
            if tb is None or tb.volume <= 0:
                continue

            if is_optimistic:
                touched = (direction == 1 and tb.low_px <= lim_px + 1e-9) or (
                    direction == -1 and tb.high_px >= lim_px - 1e-9
                )
                if touched:
                    pass_sh += cur
                    pass_cost += cur * lim_px
                    cur = 0
                    last_fill_ms = bms + b_ms
                continue

            bcap = math.floor(tb.volume * cfg.max_bucket_participation)
            if bcap <= 0:
                continue

            strict_through = (direction == 1 and tb.low_px < lim_px - 1e-9) or (
                direction == -1 and tb.high_px > lim_px + 1e-9
            )
            touched = (direction == 1 and tb.low_px <= lim_px + 1e-9) or (
                direction == -1 and tb.high_px >= lim_px - 1e-9
            )
            avail = 0
            if strict_through:
                avail = bcap
            elif touched:
                opp_vol = tb.downtick_vol if direction == 1 else tb.uptick_vol
                if opp_vol > rem_q:
                    avail = min(bcap, opp_vol - rem_q)
                    rem_q = 0
                else:
                    rem_q -= opp_vol
            if avail > 0:
                take = min(cur, avail)
                pass_sh += take
                pass_cost += take * lim_px
                cur -= take
                last_fill_ms = bms + b_ms

        if cur > 0 and allow_esc and not stop_invalidated:
            qe = quote_series.get(abort_ms)
            if qe is not None and qe.is_valid_first():
                esp = qe.first_spread_bps()
                esz = qe.opp_displayed_size(direction)
                if esp <= cfg.max_spread_bps and esz > 0:
                    take = min(cur, esz)
                    epx = qe.touch_price(direction) * (1.0 + direction * entry_slip)
                    esc_sh += take
                    esc_cost += take * epx
                    cur -= take
                    last_fill_ms = abort_ms
        return cur

    mode = cfg.mode
    if mode == "IOC_1SHOT_TOUCH":
        take = min(target_shares, disp_sz)
        ioc_sh = take
        ioc_cost = take * touch_px * (1.0 + direction * entry_slip)
    elif mode == "IOC_MULTISLICE_3B":
        rem = target_shares
        for k in range(cfg.multislice_buckets):
            if rem <= 0:
                break
            bms = arr_ms + k * b_ms
            qb = quote_series.get(bms)
            if qb is None or not qb.is_valid_first() or qb.first_spread_bps() > cfg.max_spread_bps:
                continue
            sz = qb.opp_displayed_size(direction)
            if sz <= 0:
                continue
            take = min(rem, sz)
            px = qb.touch_price(direction) * (1.0 + direction * entry_slip)
            ioc_sh += take
            ioc_cost += take * px
            rem -= take
            last_fill_ms = bms
    elif mode in (
        "PASSIVE_JOIN_FIFO",
        "PASSIVE_PENNY_IMPROVE",
        "PASSIVE_MID_STRICT",
        "PASSIVE_RETRACE_5BP",
        "OPTIMISTIC_TOUCH_NO_QUEUE",
    ):
        lim, q_ahead = _compute_passive_limit_and_queue(mode, direction, qa, cfg)
        _run_passive_leg(target_shares, lim, q_ahead, arr_ms, allow_esc=False)
    elif mode == "PASSIVE_JOIN_ESC_IOC":
        lim, q_ahead = _compute_passive_limit_and_queue(mode, direction, qa, cfg)
        _run_passive_leg(target_shares, lim, q_ahead, arr_ms, allow_esc=True)
    elif mode in ("HYBRID_IOC1_PASS_JOIN", "HYBRID_IOC1_PASS_MID"):
        take = min(target_shares, disp_sz)
        ioc_sh = take
        ioc_cost = take * touch_px * (1.0 + direction * entry_slip)
        rem = target_shares - ioc_sh
        if rem > 0:
            lim, q_ahead = _compute_passive_limit_and_queue(mode, direction, qa, cfg)
            _run_passive_leg(rem, lim, q_ahead, arr_ms + b_ms, allow_esc=False)
    else:
        raise ValueError(f"Unsupported PassiveExecutionMode: {mode!r}")

    filled_sh = ioc_sh + pass_sh + esc_sh
    avg_px = (ioc_cost + pass_cost + esc_cost) / filled_sh if filled_sh > 0 else None
    pi_bps = (direction * (touch_px - avg_px) / touch_px * BPS_SCALE) if avg_px is not None else None
    return PassiveFillResult(
        target_shares=target_shares,
        filled_shares=filled_sh,
        lost_shares=target_shares - filled_sh,
        ioc_shares=ioc_sh,
        ioc_cost=ioc_cost,
        passive_shares=pass_sh,
        passive_cost=pass_cost,
        escalated_shares=esc_sh,
        escalated_cost=esc_cost,
        avg_fill_price=avg_px,
        arrival_touch_price=touch_px,
        arrival_spread_bps=sp_bps,
        last_fill_ms=last_fill_ms,
        arrival_rejected_reason=None,
        quote_disappeared=quote_disappeared,
        stop_invalidated_while_waiting=stop_invalidated,
        ofi_canceled=ofi_canceled,
        adverse_aborted=adverse_aborted,
        price_improvement_vs_touch_bps=pi_bps,
    )


def _simulate_1m_exit(
    proposal: JevProposalRecord,
    fill_px: float,
    last_fill_ms: int,
    bars: Mapping[int, MinuteBar] | None,
    session_date: str,
    session_close_minute: int,
    env: PortfolioEnvelopeConfig,
    exit_slip_bps: float,
    breadth_map: Mapping[tuple[str, int], BreadthSnapshot] | None,
) -> tuple[float, int, bool, str] | None:
    """Strictly causal 1m exit simulator supporting unchoked 1.5x session-hold and 45m BE20."""
    if bars is None or fill_px <= 0.0:
        return None
    d_sign = proposal.direction
    eff_stop_bps = d_sign * (fill_px - proposal.stop_price_usd) / fill_px * BPS_SCALE
    if eff_stop_bps < env.min_effective_stop_bps:
        return None

    tgt_dist = abs(proposal.target_price_usd - proposal.entry_proxy_usd) * env.target_extension_multiplier
    ext_tgt = _quantize_penny(
        proposal.entry_proxy_usd + d_sign * tgt_dist,
        "DOWN" if d_sign == 1 else "UP",
        TICK_USD,
    )
    if (d_sign == 1 and fill_px >= ext_tgt) or (d_sign == -1 and fill_px <= ext_tgt):
        return None

    dt_fill = datetime.fromtimestamp(last_fill_ms / 1_000.0, tz=UTC).astimezone(NY_TZ)
    fill_min = (dt_fill.hour - 9) * 60 + (dt_fill.minute - 30)
    start_m = max(fill_min + 1, proposal.entry_minute)
    flatten_m = min(env.flatten_minute, session_close_minute - 5)
    hold_45m_be20 = env.exit_horizon == "v53_45m_be20"
    end_m = min(start_m + env.be_max_holding_minutes, flatten_m) if hold_45m_be20 else flatten_m

    cur_stop = proposal.stop_price_usd
    ratcheted = False
    flip_due = False
    exit_slip = exit_slip_bps / BPS_SCALE

    for m in range(start_m, end_m + 1):
        b = bars.get(m)
        if b is None or b.volume <= 0.0:
            continue
        if (d_sign == 1 and b.open <= cur_stop) or (d_sign == -1 and b.open >= cur_stop):
            px = b.open * (1.0 - d_sign * exit_slip)
            return px, m, True, ("BE_STOP_GAP" if ratcheted else "STOP_GAP")
        if m == end_m or flip_due:
            px = b.open * (1.0 - d_sign * exit_slip)
            return px, m, False, ("REGIME_FLIP" if flip_due and m < end_m else "TIME")
        if (d_sign == 1 and b.low <= cur_stop) or (d_sign == -1 and b.high >= cur_stop):
            px = cur_stop * (1.0 - d_sign * exit_slip)
            return px, m, True, ("BE_STOP" if ratcheted else "STOP")
        if (d_sign == 1 and b.high >= ext_tgt) or (d_sign == -1 and b.low <= ext_tgt):
            return ext_tgt, m, False, "TARGET"
        if hold_45m_be20 and not ratcheted:
            fav_bps = d_sign * ((b.high if d_sign == 1 else b.low) - fill_px) / fill_px * BPS_SCALE
            if fav_bps >= env.be_trigger_bps:
                ratcheted = True
                cur_stop = fill_px * (1.0 + d_sign * env.be_buffer_bps / BPS_SCALE)
        if env.use_breadth_flip_exit and breadth_map is not None:
            bs_m = breadth_map.get((session_date, m))
            if bs_m is not None and bs_m.sufficient and (bs_m.aligned_bps(d_sign) or 0) < 2_500:
                flip_due = True

    if env.incomplete_exit_policy == "raise":
        raise IncompleteExitError(
            f"Incomplete exit for {proposal.symbol} on {session_date} from m={start_m} to {end_m}"
        )
    return None


def _welch_t_stat(a: Sequence[float], b: Sequence[float]) -> float | None:
    if len(a) < 2 or len(b) < 2:
        return None
    va = float(np.var(a, ddof=1))
    vb = float(np.var(b, ddof=1))
    denom = math.sqrt(va / len(a) + vb / len(b))
    if denom <= 0.0:
        return None
    return (float(np.mean(a)) - float(np.mean(b))) / denom


def evaluate_adverse_selection_cohort(
    cohort_name: str,
    items: Sequence[tuple[str, JevProposalRecord, int]],
    quotes_by_sym_date: Mapping[tuple[str, str], Mapping[int, QuoteBar]],
    trades_by_sym_date: Mapping[tuple[str, str], Mapping[int, TradeBar]],
    rth_bars: Mapping[tuple[str, str], Mapping[int, MinuteBar]],
    close_minutes: Mapping[str, int],
    cfg: PassiveEntryConfig,
    env: PortfolioEnvelopeConfig | None = None,
    *,
    resolution: str = "5s",
    drift_horizons_secs: Sequence[int] = (5, 15, 30, 60, 120, 300),
) -> AdverseSelectionMetrics:
    """Measure fill rate, quote disappearance, price improvement, and adverse selection on a cohort."""
    eff_env = env or PortfolioEnvelopeConfig(incomplete_exit_policy="mark_incomplete")
    # Single-proposal diagnostic uses target_shares=100 for realistic queue-depth interaction.
    probe_shares = 100
    spreads: list[float] = []
    drifts: dict[int, list[float]] = {h: [] for h in drift_horizons_secs}
    aggr_t_rets: list[float] = []
    aggr_v_rets: list[float] = []
    filled_pass_rets: list[float] = []
    filled_aggr_rets: list[float] = []
    unfilled_aggr_rets: list[float] = []
    pi_touch_list: list[float] = []
    pi_vwap_list: list[float] = []
    valid_arr = 0
    miss_arr = 0
    q_dis_wait = 0

    for session_date, p, ev_ms in items:
        arr_ms = compute_arrival_bucket_ms(ev_ms, latency_ms=cfg.latency_ms, bucket_ms=cfg.bucket_ms)
        q_d = quotes_by_sym_date.get((p.symbol, session_date), {})
        t_d = trades_by_sym_date.get((p.symbol, session_date), {})
        qa = q_d.get(arr_ms)
        if qa is None or not qa.is_valid_first():
            miss_arr += 1
            continue
        valid_arr += 1
        mid_arr = qa.first_mid()
        sp_bps = qa.first_spread_bps()
        spreads.append(sp_bps)
        if sp_bps > cfg.max_spread_bps:
            continue

        d_sign = p.direction
        touch_px = qa.touch_price(d_sign)
        ta = t_d.get(arr_ms)
        if ta is not None and ta.volume > 0 and ta.vwap > 0.0:
            vwap_px = ta.vwap * (1.0 + d_sign * LIVE_ALPACA_VS_5S_VWAP_BPS / BPS_SCALE)
        else:
            vwap_px = touch_px

        bars = rth_bars.get((p.symbol, session_date))
        sess_close = close_minutes.get(session_date, 390)
        ex_t = _simulate_1m_exit(p, touch_px, arr_ms, bars, session_date, sess_close, eff_env, cfg.exit_slip_bps, None)
        ex_v = _simulate_1m_exit(p, vwap_px, arr_ms, bars, session_date, sess_close, eff_env, cfg.exit_slip_bps, None)
        if ex_t is None or ex_v is None:
            continue

        aggr_t_ret = d_sign * (ex_t[0] - touch_px) / touch_px * BPS_SCALE
        aggr_v_ret = d_sign * (ex_v[0] - vwap_px) / vwap_px * BPS_SCALE
        aggr_t_rets.append(aggr_t_ret)
        aggr_v_rets.append(aggr_v_ret)

        for h in drift_horizons_secs:
            tms = arr_ms + h * 1_000
            tb = t_d.get(tms)
            px = tb.vwap if (tb is not None and tb.volume > 0 and tb.vwap > 0.0) else None
            if px is None:
                qb2 = q_d.get(tms)
                if qb2 is not None and qb2.is_valid_last():
                    px = 0.5 * (qb2.last_bid + qb2.last_ask)
            if px is not None:
                drifts[h].append(d_sign * (px - mid_arr) / mid_arr * BPS_SCALE)

        fill = simulate_entry_execution(d_sign, probe_shares, p.stop_price_usd, arr_ms, q_d, t_d, cfg)
        if fill.quote_disappeared:
            q_dis_wait += 1
        if fill.filled_shares > 0 and fill.avg_fill_price is not None:
            ex_p = _simulate_1m_exit(
                p,
                fill.avg_fill_price,
                fill.last_fill_ms,
                bars,
                session_date,
                sess_close,
                eff_env,
                cfg.exit_slip_bps,
                None,
            )
            if ex_p is not None:
                p_ret = d_sign * (ex_p[0] - fill.avg_fill_price) / fill.avg_fill_price * BPS_SCALE
                filled_pass_rets.append(p_ret)
                filled_aggr_rets.append(aggr_t_ret)
                pi_touch_list.append(d_sign * (touch_px - fill.avg_fill_price) / touch_px * BPS_SCALE)
                pi_vwap_list.append(d_sign * (vwap_px - fill.avg_fill_price) / vwap_px * BPS_SCALE)
            else:
                unfilled_aggr_rets.append(aggr_t_ret)
        else:
            unfilled_aggr_rets.append(aggr_t_ret)

    nf = len(filled_pass_rets)
    nu = len(unfilled_aggr_rets)
    nt = nf + nu
    fill_rate = nf / nt if nt > 0 else 0.0
    f_aggr = float(np.mean(filled_aggr_rets)) if nf > 0 else None
    u_aggr = float(np.mean(unfilled_aggr_rets)) if nu > 0 else None
    adv_sel = (f_aggr - u_aggr) if (f_aggr is not None and u_aggr is not None) else None
    missed_cost = ((1.0 - fill_rate) * u_aggr) if u_aggr is not None else None
    return AdverseSelectionMetrics(
        cohort=cohort_name,
        mode=cfg.mode,
        resolution=resolution,
        wait_secs=cfg.wait_secs,
        total_proposals=len(items),
        valid_arrival_quotes=valid_arr,
        quote_disappeared_arrival=miss_arr,
        evaluated_count=nt,
        filled_count=nf,
        unfilled_count=nu,
        fill_rate=fill_rate,
        quote_disappeared_during_wait=q_dis_wait,
        aggressive_touch_mean_bps=float(np.mean(aggr_t_rets)) if aggr_t_rets else None,
        aggressive_vwap_mean_bps=float(np.mean(aggr_v_rets)) if aggr_v_rets else None,
        unconditional_passive_bps=(sum(filled_pass_rets) / nt) if nt > 0 else None,
        filled_passive_mean_bps=float(np.mean(filled_pass_rets)) if nf > 0 else None,
        filled_aggr_mean_bps=f_aggr,
        unfilled_aggr_mean_bps=u_aggr,
        adverse_selection_bps=adv_sel,
        adverse_selection_welch_t=_welch_t_stat(filled_aggr_rets, unfilled_aggr_rets),
        missed_winner_cost_bps=missed_cost,
        price_improvement_vs_touch_bps=float(np.mean(pi_touch_list)) if pi_touch_list else None,
        price_improvement_vs_vwap_bps=float(np.mean(pi_vwap_list)) if pi_vwap_list else None,
        arrival_spread_med_bps=float(np.median(spreads)) if spreads else None,
        arrival_spread_le_5bp_pct=float(np.mean(np.asarray(spreads) <= 5.0) * 100.0) if spreads else None,
        post_arrival_drift_bps={f"+{h}s": round(float(np.mean(v)), 4) for h, v in drifts.items() if v},
    )


def evaluate_1s_open_window_cohort(
    cohort_name: str,
    items: Sequence[tuple[str, JevProposalRecord, int]],
    q1_by_sym_date: Mapping[tuple[str, str], Mapping[int, QuoteBar]],
    t1_by_sym_date: Mapping[tuple[str, str], Mapping[int, TradeBar]],
    rth_bars: Mapping[tuple[str, str], Mapping[int, MinuteBar]],
    close_minutes: Mapping[str, int],
    *,
    wait_secs: int = 60,
    max_spread_bps: float = 15.0,
) -> dict[str, Any]:
    """Evaluate 1-second opening window (09:30-10:15 ET) quote sparsity and FIFO adverse selection."""
    eff_env = PortfolioEnvelopeConfig(incomplete_exit_policy="mark_incomplete")
    # Filter to open window (< 44m from 09:30 ET) and measure quote sparsity in the 60s wait window.
    open_items = [(d, p, ev_ms) for d, p, ev_ms in items if p.decision_minute < 44.0]
    sparse_windows = 0
    valid_q = 0
    for d, p, ev_ms in open_items:
        arr_ms = compute_arrival_bucket_ms(ev_ms, bucket_ms=DEFAULT_BUCKET_1S_MS)
        qd = q1_by_sym_date.get((p.symbol, d), {})
        if arr_ms not in qd or not qd[arr_ms].is_valid_first():
            continue
        valid_q += 1
        missing_secs = sum(1 for k in range(wait_secs) if (arr_ms + k * 1_000) not in qd)
        if missing_secs >= wait_secs // 2:
            sparse_windows += 1

    results: dict[str, Any] = {
        "cohort": cohort_name,
        "totalOpenProposals": len(open_items),
        "validArrival1sQuotes": valid_q,
        "sparseQuoteWindows": sparse_windows,
        "sparseQuoteWindowPct": (sparse_windows / valid_q * 100.0) if valid_q > 0 else 0.0,
        "modes": {},
    }
    for mode in ("PASSIVE_JOIN_FIFO", "PASSIVE_PENNY_IMPROVE", "PASSIVE_MID_STRICT"):
        cfg = PassiveEntryConfig(
            mode=mode,
            bucket_ms=DEFAULT_BUCKET_1S_MS,
            wait_secs=wait_secs,
            max_spread_bps=max_spread_bps,
            require_live_quote_each_bucket=False,
            max_quote_age_ms=15_000,
        )
        m = evaluate_adverse_selection_cohort(
            cohort_name,
            open_items,
            q1_by_sym_date,
            t1_by_sym_date,
            rth_bars,
            close_minutes,
            cfg,
            eff_env,
            resolution="1s",
            drift_horizons_secs=(1, 5, 15, 30, 60),
        )
        results["modes"][mode] = asdict(m)
    return results


def _session_open_epoch_ms(session_date: str) -> int:
    y, mo, da = (int(x) for x in session_date.split("-"))
    return int(datetime(y, mo, da, 9, 30, tzinfo=NY_TZ).timestamp() * 1_000)


def _compute_sharpe(daily_pnls: Sequence[float]) -> float:
    if len(daily_pnls) < 2:
        return 0.0
    arr = np.asarray(daily_pnls, dtype=float)
    std = float(np.std(arr, ddof=1))
    if std <= 0.0:
        return 0.0
    return float(np.mean(arr)) / std * math.sqrt(252.0)


def _compute_max_drawdown(daily_pnls: Sequence[float]) -> float:
    if not daily_pnls:
        return 0.0
    curve = np.concatenate(([0.0], np.cumsum(np.asarray(daily_pnls, dtype=float))))
    peaks = np.maximum.accumulate(curve)
    return float(np.max(peaks - curve))


def replay_passive_queue_portfolio(
    label: str,
    dates: Sequence[str],
    admitted_by_date: Mapping[str, Sequence[tuple[int, JevProposalRecord, float]]],
    quotes_by_sym_date: Mapping[tuple[str, str], Mapping[int, QuoteBar]],
    trades_by_sym_date: Mapping[tuple[str, str], Mapping[int, TradeBar]],
    rth_bars: Mapping[tuple[str, str], Mapping[int, MinuteBar]],
    close_minutes: Mapping[str, int],
    breadth_map: Mapping[tuple[str, int], BreadthSnapshot] | None,
    cfg: PassiveEntryConfig,
    env: PortfolioEnvelopeConfig,
    *,
    side_filter: int | None = None,
) -> PortfolioReplaySummary:
    """Strictly causal two-phase portfolio replay over every eligible session date."""
    max_gross, max_net, max_sym, max_open_risk_bps, risk_budget_bps, bp_mult = env.limits()
    eq0 = env.starting_equity_usd
    halt_usd = eq0 * (env.hard_halt_drawdown_bps / BPS_SCALE)

    daily_pnls: list[float] = []
    trades: list[PortfolioTrade] = []
    n_idle_dates = 0
    incomplete_exits = 0
    fill_attempts = 0
    filled_orders = 0
    tgt_sh_total = 0
    filled_sh_total = 0
    pass_sh_total = 0
    ioc_sh_total = 0
    esc_sh_total = 0
    q_dis_count = 0
    stop_inv_count = 0
    ofi_c_count = 0
    adv_ab_count = 0
    total_pi_usd = 0.0

    for d in dates:
        day_candidates = sorted(
            admitted_by_date.get(d, ()),
            key=lambda x: (x[0], -(x[1].composite_rank or 0.0), x[1].symbol, x[1].proposal_id),
        )
        if side_filter is not None:
            day_candidates = [x for x in day_candidates if x[1].direction == side_filter]
        if not day_candidates:
            n_idle_dates += 1
            daily_pnls.append(0.0)
            continue

        sess_close = close_minutes.get(d, 390)
        open_ms = _session_open_epoch_ms(d)
        realized = 0.0
        open_positions: list[PortfolioTrade] = []
        cooldown_until_ms: dict[str, int] = {}
        halted = False

        def _settle_up_to(
            now_ms: int,
            _open: list[PortfolioTrade] = open_positions,
            _cooldown: dict[str, int] = cooldown_until_ms,
        ) -> None:
            nonlocal realized, halted
            still_open: list[PortfolioTrade] = []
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

        for ev_ms, p, mult in day_candidates:
            if mult <= 0.0:
                continue
            _settle_up_to(ev_ms)
            if halted:
                continue
            if any(pos.symbol == p.symbol for pos in open_positions):
                continue
            if ev_ms < cooldown_until_ms.get(p.symbol, 0):
                continue
            if len(open_positions) >= env.max_concurrent_positions:
                continue
            same_cluster = sum(1 for pos in open_positions if pos.cluster == p.cluster and pos.direction == p.direction)
            if same_cluster >= env.max_same_dir_per_cluster:
                continue

            arr_ms = compute_arrival_bucket_ms(ev_ms, latency_ms=cfg.latency_ms, bucket_ms=cfg.bucket_ms)
            q_d = quotes_by_sym_date.get((p.symbol, d), {})
            t_d = trades_by_sym_date.get((p.symbol, d), {})
            qa = q_d.get(arr_ms)
            if qa is None or not qa.is_valid_first() or qa.first_spread_bps() > cfg.max_spread_bps:
                continue

            d_sign = p.direction
            touch_px = qa.touch_price(d_sign)
            stop_dist = d_sign * (touch_px - p.stop_price_usd)
            if stop_dist <= 0.0 or (stop_dist / touch_px * BPS_SCALE) < env.min_effective_stop_bps:
                continue

            cur_gross = sum(pos.notional_usd for pos in open_positions)
            cur_net = sum(pos.direction * pos.notional_usd for pos in open_positions)
            cur_risk = sum(pos.risk_usd for pos in open_positions)
            gross_room = max(0.0, max_gross - cur_gross)
            net_room = max(0.0, max_net - cur_net) if d_sign == 1 else max(0.0, max_net + cur_net)
            risk_room = max(0.0, eq0 * (max_open_risk_bps / BPS_SCALE) - cur_risk)
            used_cap = sum(
                pos.notional_usd * (1.0 if pos.direction == 1 else env.short_collateral_ratio) for pos in open_positions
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

            fill_attempts += 1
            tgt_sh_total += tgt_sh
            fill = simulate_entry_execution(d_sign, tgt_sh, p.stop_price_usd, arr_ms, q_d, t_d, cfg)
            if fill.quote_disappeared:
                q_dis_count += 1
            if fill.stop_invalidated_while_waiting:
                stop_inv_count += 1
            if fill.ofi_canceled:
                ofi_c_count += 1
            if fill.adverse_aborted:
                adv_ab_count += 1

            # Two-phase commitment: zero fill ends this attempt with NO fallback to candidate #2.
            if fill.filled_shares <= 0 or fill.avg_fill_price is None:
                continue

            avg_px = fill.avg_fill_price
            bars = rth_bars.get((p.symbol, d))
            try:
                ex = _simulate_1m_exit(
                    p,
                    avg_px,
                    fill.last_fill_ms,
                    bars,
                    d,
                    sess_close,
                    env,
                    cfg.exit_slip_bps,
                    breadth_map,
                )
            except IncompleteExitError:
                incomplete_exits += 1
                if env.incomplete_exit_policy == "raise":
                    raise
                continue
            if ex is None:
                continue

            exit_px, exit_m, is_stop, exit_reason = ex
            sh = fill.filled_shares
            gross_pnl = d_sign * (exit_px - avg_px) * sh
            fees = calculate_effective_regulatory_fees(sh, avg_px * sh, exit_px * sh, d_sign, d)
            net_pnl = gross_pnl - fees

            ioc_leg = (
                d_sign * (exit_px - fill.ioc_cost / fill.ioc_shares) * fill.ioc_shares if fill.ioc_shares > 0 else 0.0
            )
            pass_leg = (
                d_sign * (exit_px - fill.passive_cost / fill.passive_shares) * fill.passive_shares
                if fill.passive_shares > 0
                else 0.0
            )
            esc_leg = (
                d_sign * (exit_px - fill.escalated_cost / fill.escalated_shares) * fill.escalated_shares
                if fill.escalated_shares > 0
                else 0.0
            )

            filled_orders += 1
            filled_sh_total += sh
            pass_sh_total += fill.passive_shares
            ioc_sh_total += fill.ioc_shares
            esc_sh_total += fill.escalated_shares
            total_pi_usd += d_sign * (touch_px - avg_px) * sh

            open_positions.append(
                PortfolioTrade(
                    session_date=d,
                    symbol=p.symbol,
                    cluster=p.cluster,
                    direction=d_sign,
                    shares=sh,
                    ioc_shares=fill.ioc_shares,
                    passive_shares=fill.passive_shares,
                    escalated_shares=fill.escalated_shares,
                    entry_ms=arr_ms,
                    exit_ms=open_ms + (exit_m + 1) * 60_000,
                    avg_entry_price=avg_px,
                    exit_price=exit_px,
                    arrival_touch_price=touch_px,
                    notional_usd=avg_px * sh,
                    risk_usd=abs(avg_px - p.stop_price_usd) * sh,
                    gross_pnl_usd=gross_pnl,
                    fees_usd=fees,
                    net_pnl_usd=net_pnl,
                    ioc_leg_pnl_usd=ioc_leg,
                    passive_leg_pnl_usd=pass_leg,
                    escalated_leg_pnl_usd=esc_leg,
                    is_stop=is_stop,
                    exit_reason=exit_reason,
                )
            )

        for pos in open_positions:
            realized += pos.net_pnl_usd
            trades.append(pos)
        daily_pnls.append(realized)

    n_dates = len(dates)
    total_net = float(sum(daily_pnls))
    mean_d = total_net / n_dates if n_dates > 0 else 0.0
    std_d = float(np.std(daily_pnls, ddof=1)) if n_dates > 1 else 0.0
    sharpe = _compute_sharpe(daily_pnls)
    max_dd = _compute_max_drawdown(daily_pnls)
    wr = float(np.mean([t.net_pnl_usd > 0.0 for t in trades])) if trades else 0.0
    total_fees = float(sum(t.fees_usd for t in trades))

    pass_trades = [t for t in trades if t.passive_shares > 0]
    ioc_only_trades = [t for t in trades if t.passive_shares == 0 and t.ioc_shares > 0]

    early = [pnl for d, pnl in zip(dates, daily_pnls, strict=True) if d <= EARLY_CHOP_END_DATE]
    late = [pnl for d, pnl in zip(dates, daily_pnls, strict=True) if d > EARLY_CHOP_END_DATE]

    long_by_d: dict[str, float] = dict.fromkeys(dates, 0.0)
    short_by_d: dict[str, float] = dict.fromkeys(dates, 0.0)
    sym_pnl: dict[str, float] = defaultdict(float)
    for t in trades:
        if t.direction == 1:
            long_by_d[t.session_date] += t.net_pnl_usd
        else:
            short_by_d[t.session_date] += t.net_pnl_usd
        sym_pnl[t.symbol] += t.net_pnl_usd

    ex_best = ((total_net - max(daily_pnls)) / (n_dates - 1)) if n_dates > 1 else 0.0
    drop_nvda = ((total_net - sym_pnl.get("NVDA", 0.0)) / n_dates) if n_dates > 0 else 0.0

    loso_symbols = sorted(V54_CANDIDATE_SYMBOLS)
    min_loso_sym: str | None = None
    min_loso_val = mean_d
    if n_dates > 0:
        for sym in loso_symbols:
            rem = (total_net - sym_pnl.get(sym, 0.0)) / n_dates
            if min_loso_sym is None or rem < min_loso_val:
                min_loso_sym = sym
                min_loso_val = rem

    return PortfolioReplaySummary(
        label=label,
        mode=cfg.mode,
        envelope=env.envelope,
        exit_horizon=env.exit_horizon,
        extra_aggressive_slip_bps=cfg.extra_aggressive_slip_bps,
        exit_slip_bps=cfg.exit_slip_bps,
        wait_secs=cfg.wait_secs,
        latency_ms=cfg.latency_ms,
        extra_queue_shares=cfg.extra_queue_shares,
        queue_multiplier=cfg.queue_multiplier,
        enable_causal_ofi_cancel=cfg.enable_causal_ofi_cancel,
        n_dates=n_dates,
        n_idle_dates=n_idle_dates,
        n_trades=len(trades),
        incomplete_exits=incomplete_exits,
        fill_attempts=fill_attempts,
        filled_orders=filled_orders,
        order_fill_rate=(filled_orders / fill_attempts) if fill_attempts > 0 else 0.0,
        target_shares_total=tgt_sh_total,
        filled_shares_total=filled_sh_total,
        share_fill_rate=(filled_sh_total / tgt_sh_total) if tgt_sh_total > 0 else 0.0,
        passive_shares_total=pass_sh_total,
        ioc_shares_total=ioc_sh_total,
        escalated_shares_total=esc_sh_total,
        quote_disappeared_count=q_dis_count,
        stop_invalidated_count=stop_inv_count,
        ofi_canceled_count=ofi_c_count,
        adverse_aborted_count=adv_ab_count,
        total_net_pnl_usd=round(total_net, 4),
        mean_daily_usd=round(mean_d, 4),
        std_daily_usd=round(std_d, 4),
        sharpe=round(sharpe, 4),
        max_drawdown_usd=round(max_dd, 4),
        win_rate=round(wr, 4),
        total_fees_usd=round(total_fees, 4),
        price_improvement_usd=round(total_pi_usd, 4),
        ioc_leg_daily_usd=round(sum(t.ioc_leg_pnl_usd for t in trades) / n_dates, 4) if n_dates > 0 else 0.0,
        passive_leg_daily_usd=round(sum(t.passive_leg_pnl_usd for t in trades) / n_dates, 4) if n_dates > 0 else 0.0,
        escalated_leg_daily_usd=round(sum(t.escalated_leg_pnl_usd for t in trades) / n_dates, 4)
        if n_dates > 0
        else 0.0,
        passive_filled_trades=len(pass_trades),
        passive_filled_win_rate=(
            round(float(np.mean([t.passive_leg_pnl_usd > 0.0 for t in pass_trades])), 4) if pass_trades else None
        ),
        ioc_only_trades=len(ioc_only_trades),
        ioc_only_win_rate=(
            round(float(np.mean([t.net_pnl_usd > 0.0 for t in ioc_only_trades])), 4) if ioc_only_trades else None
        ),
        early_chop_daily_usd=round(float(np.mean(early)), 4) if early else 0.0,
        late_bull_daily_usd=round(float(np.mean(late)), 4) if late else 0.0,
        long_only_daily_usd=round(sum(long_by_d.values()) / n_dates, 4) if n_dates > 0 else 0.0,
        short_only_daily_usd=round(sum(short_by_d.values()) / n_dates, 4) if n_dates > 0 else 0.0,
        ex_best_day_daily_usd=round(ex_best, 4),
        drop_nvda_daily_usd=round(drop_nvda, 4),
        min_loso_symbol=min_loso_sym,
        min_loso_daily_usd=round(min_loso_val, 4),
        daily_pnls=tuple(round(x, 6) for x in daily_pnls),
        dates=tuple(dates),
    )


def compute_paired_comparison(cand: PortfolioReplaySummary, ref: PortfolioReplaySummary) -> dict[str, Any]:
    """Paired date-by-date comparison using block bootstrap and sign-flip permutation."""
    if cand.dates != ref.dates:
        raise ValueError("Cannot compare summaries with mismatched session date vectors")
    diffs = [c - r for c, r in zip(cand.daily_pnls, ref.daily_pnls, strict=True)]
    boot = run_block_bootstrap(cand.daily_pnls, ref.daily_pnls, n_draws=10_000, seed=42)
    perm_p = _paired_sign_flip_p(diffs, n_draws=10_000, seed=42)
    return {
        "candidate": cand.label,
        "reference": ref.label,
        "meanDeltaDailyUsd": round(float(np.mean(diffs)), 4) if diffs else 0.0,
        "bootCi95LowUsd": round(boot["ci95LowUsd"], 4),
        "bootCi95HighUsd": round(boot["ci95HighUsd"], 4),
        "bootPPositive": round(boot["pPositive"], 4),
        "pairedSignFlipP": round(perm_p, 4),
    }


def run_causality_and_negative_controls(
    dates: Sequence[str],
    admitted_by_date: Mapping[str, Sequence[tuple[int, JevProposalRecord, float]]],
    quotes_by_sym_date: Mapping[tuple[str, str], Mapping[int, QuoteBar]],
    trades_by_sym_date: Mapping[tuple[str, str], Mapping[int, TradeBar]],
    rth_bars: Mapping[tuple[str, str], Mapping[int, MinuteBar]],
    close_minutes: Mapping[str, int],
    breadth_map: Mapping[tuple[str, int], BreadthSnapshot],
    env: PortfolioEnvelopeConfig,
) -> dict[str, Any]:
    """Verify strict causality invariance, placebo failure, queue monotonicity, and cost-discount trap."""
    cfg_check = PassiveEntryConfig(mode="PASSIVE_JOIN_FIFO", wait_secs=60, enable_causal_ofi_cancel=True)
    orig = replay_passive_queue_portfolio(
        "orig_fifo",
        dates,
        admitted_by_date,
        quotes_by_sym_date,
        trades_by_sym_date,
        rth_bars,
        close_minutes,
        breadth_map,
        cfg_check,
        env,
    )

    # 1) Future-bucket perturbation test on entry execution (mutate buckets strictly after wait window).
    perturbed_mismatches = 0
    perturbed_checked = 0
    for d in dates:
        for ev_ms, p, _mult in admitted_by_date.get(d, ()):
            arr_ms = compute_arrival_bucket_ms(ev_ms, bucket_ms=cfg_check.bucket_ms)
            cutoff_ms = arr_ms + cfg_check.wait_secs * 1_000
            q_d = quotes_by_sym_date.get((p.symbol, d), {})
            t_d = trades_by_sym_date.get((p.symbol, d), {})
            if arr_ms not in q_d:
                continue
            perturbed_checked += 1
            base_res = simulate_entry_execution(p.direction, 200, p.stop_price_usd, arr_ms, q_d, t_d, cfg_check)
            q_mut = {
                ms: (
                    replace(qb, first_bid=999_999.0, first_ask=1_000_000.0, cks_ofi=-999_999) if ms >= cutoff_ms else qb
                )
                for ms, qb in q_d.items()
            }
            t_mut = {
                ms: (
                    replace(tb, low_px=0.01, high_px=999_999.0, uptick_vol=999_999, downtick_vol=999_999)
                    if ms >= cutoff_ms
                    else tb
                )
                for ms, tb in t_d.items()
            }
            mut_res = simulate_entry_execution(p.direction, 200, p.stop_price_usd, arr_ms, q_mut, t_mut, cfg_check)
            if base_res != mut_res:
                perturbed_mismatches += 1

    # 2) Inverted-direction placebo control (flip Jev side, swap stop/target symmetrically around entry_proxy).
    inverted_by_date: dict[str, list[tuple[int, JevProposalRecord, float]]] = {}
    for d in dates:
        inv_list: list[tuple[int, JevProposalRecord, float]] = []
        for ev_ms, p, mult in admitted_by_date.get(d, ()):
            stop_dist = abs(p.entry_proxy_usd - p.stop_price_usd)
            tgt_dist = abs(p.target_price_usd - p.entry_proxy_usd)
            new_dir = -p.direction
            new_stop = p.entry_proxy_usd - new_dir * stop_dist
            new_tgt = p.entry_proxy_usd + new_dir * tgt_dist
            inv_p = replace(p, direction=new_dir, stop_price_usd=new_stop, target_price_usd=new_tgt)
            inv_list.append((ev_ms, inv_p, mult))
        inverted_by_date[d] = inv_list

    inv_ioc = replay_passive_queue_portfolio(
        "placebo_inverted_ioc",
        dates,
        inverted_by_date,
        quotes_by_sym_date,
        trades_by_sym_date,
        rth_bars,
        close_minutes,
        breadth_map,
        PassiveEntryConfig(mode="IOC_1SHOT_TOUCH"),
        env,
    )
    inv_pass = replay_passive_queue_portfolio(
        "placebo_inverted_join_fifo",
        dates,
        inverted_by_date,
        quotes_by_sym_date,
        trades_by_sym_date,
        rth_bars,
        close_minutes,
        breadth_map,
        PassiveEntryConfig(mode="PASSIVE_JOIN_FIFO", wait_secs=60),
        env,
    )

    # 3) Queue-competition monotonicity check.
    queue_stress: list[dict[str, Any]] = []
    for extra_q, q_mult in ((0, 1.0), (100, 1.0), (250, 1.0), (0, 2.0)):
        s = replay_passive_queue_portfolio(
            f"queue_extra{extra_q}_mult{q_mult}",
            dates,
            admitted_by_date,
            quotes_by_sym_date,
            trades_by_sym_date,
            rth_bars,
            close_minutes,
            breadth_map,
            PassiveEntryConfig(
                mode="PASSIVE_JOIN_FIFO",
                wait_secs=60,
                extra_queue_shares=extra_q,
                queue_multiplier=q_mult,
            ),
            env,
        )
        queue_stress.append(
            {
                "extraQueueShares": extra_q,
                "queueMultiplier": q_mult,
                "meanDailyUsd": s.mean_daily_usd,
                "sharpe": s.sharpe,
                "orderFillRate": round(s.order_fill_rate, 4),
                "shareFillRate": round(s.share_fill_rate, 4),
                "filledSharesTotal": s.filled_shares_total,
            }
        )
    monotone_ok = (
        queue_stress[0]["filledSharesTotal"]
        >= queue_stress[1]["filledSharesTotal"]
        >= queue_stress[2]["filledSharesTotal"]
        and queue_stress[0]["filledSharesTotal"] >= queue_stress[3]["filledSharesTotal"]
    )

    # 4) Latency stress (+0s, +5s, +10s).
    latency_stress: list[dict[str, Any]] = []
    for lat_ms in (0, 5_000, 10_000):
        for mode in ("IOC_1SHOT_TOUCH", "PASSIVE_JOIN_FIFO", "HYBRID_IOC1_PASS_MID"):
            s = replay_passive_queue_portfolio(
                f"{mode}_lat{lat_ms}ms",
                dates,
                admitted_by_date,
                quotes_by_sym_date,
                trades_by_sym_date,
                rth_bars,
                close_minutes,
                breadth_map,
                PassiveEntryConfig(mode=mode, wait_secs=60, latency_ms=lat_ms),
                env,
            )
            latency_stress.append(
                {
                    "mode": mode,
                    "latencyMs": lat_ms,
                    "meanDailyUsd": s.mean_daily_usd,
                    "sharpe": s.sharpe,
                    "maxDrawdownUsd": s.max_drawdown_usd,
                    "orderFillRate": round(s.order_fill_rate, 4),
                    "shareFillRate": round(s.share_fill_rate, 4),
                }
            )

    # 5) Honest cost-discount trap grid (extra aggressive slip 0/1/2/3/5bp on IOC touch vs fixed passive).
    cost_stress: list[dict[str, Any]] = []
    for aggr_slip in (0.0, 1.0, 2.0, 3.0, 5.0):
        row: dict[str, Any] = {"extraAggressiveSlipBps": aggr_slip}
        for mode in (
            "IOC_1SHOT_TOUCH",
            "IOC_MULTISLICE_3B",
            "PASSIVE_JOIN_FIFO",
            "PASSIVE_PENNY_IMPROVE",
            "HYBRID_IOC1_PASS_MID",
        ):
            s = replay_passive_queue_portfolio(
                f"{mode}_slip{aggr_slip}",
                dates,
                admitted_by_date,
                quotes_by_sym_date,
                trades_by_sym_date,
                rth_bars,
                close_minutes,
                breadth_map,
                PassiveEntryConfig(mode=mode, wait_secs=60, extra_aggressive_slip_bps=aggr_slip, exit_slip_bps=2.0),
                env,
            )
            row[mode] = s.mean_daily_usd
        cost_stress.append(row)

    return {
        "futureBucketPerturbationChecked": perturbed_checked,
        "futureBucketPerturbationMismatches": perturbed_mismatches,
        "futureBucketPerturbationPass": perturbed_mismatches == 0 and perturbed_checked > 0,
        "baselineFifoMeanDailyUsd": orig.mean_daily_usd,
        "invertedPlaceboIocMeanDailyUsd": inv_ioc.mean_daily_usd,
        "invertedPlaceboPassiveMeanDailyUsd": inv_pass.mean_daily_usd,
        "invertedPlaceboPass": inv_pass.mean_daily_usd <= 0.0,
        "queueStress": queue_stress,
        "queueMonotonicityPass": monotone_ok,
        "latencyStress": latency_stress,
        "costDiscountGrid": cost_stress,
    }


def _load_tick_pack(
    quotes_path: Path,
    trades_path: Path,
    ts_col: str,
    keep_sym_dates: set[tuple[str, str]],
    *,
    collect_dates: bool = False,
) -> tuple[
    dict[tuple[str, str], dict[int, QuoteBar]],
    dict[tuple[str, str], dict[int, TradeBar]],
    list[str],
]:
    q_out: dict[tuple[str, str], dict[int, QuoteBar]] = defaultdict(dict)
    t_out: dict[tuple[str, str], dict[int, TradeBar]] = defaultdict(dict)
    dates_seen: set[str] = set()

    with gzip.open(quotes_path, "rt", encoding="utf-8") as fh:
        hdr = fh.readline().rstrip("\n").split("\t")
        idx = {k: i for i, k in enumerate(hdr)}
        has_first = "first_bid" in idx and "first_ask" in idx
        has_ofi5 = "cks_ofi_5s" in idx
        ofi_col = "cks_ofi_5s" if has_ofi5 else "cks_ofi_1s"
        has_med_sp = "med_spread_bps" in idx
        for line in fh:
            c = line.rstrip("\n").split("\t")
            ts = c[idx[ts_col]]
            d = ts[:10]
            if collect_dates:
                dates_seen.add(d)
            sym = c[idx["symbol"]]
            if (sym, d) not in keep_sym_dates:
                continue
            ms = _parse_utc_ms(ts)
            lb = float(c[idx["last_bid"]])
            la = float(c[idx["last_ask"]])
            fb = float(c[idx["first_bid"]]) if has_first else lb
            fa = float(c[idx["first_ask"]]) if has_first else la
            mid = 0.5 * (lb + la)
            sp = float(c[idx["med_spread_bps"]]) if has_med_sp else (((la - lb) / mid * BPS_SCALE) if mid > 0 else 0.0)
            q_out[(sym, d)][ms] = QuoteBar(
                bucket_start_ms=ms,
                first_bid=fb,
                first_ask=fa,
                last_bid=lb,
                last_ask=la,
                last_bid_size=int(float(c[idx["last_bid_sz"]])),
                last_ask_size=int(float(c[idx["last_ask_sz"]])),
                med_spread_bps=sp,
                cks_ofi=int(float(c[idx[ofi_col]])),
            )

    with gzip.open(trades_path, "rt", encoding="utf-8") as fh:
        hdr = fh.readline().rstrip("\n").split("\t")
        idx = {k: i for i, k in enumerate(hdr)}
        for line in fh:
            c = line.rstrip("\n").split("\t")
            ts = c[idx[ts_col]]
            d = ts[:10]
            sym = c[idx["symbol"]]
            if (sym, d) not in keep_sym_dates:
                continue
            ms = _parse_utc_ms(ts)
            t_out[(sym, d)][ms] = TradeBar(
                bucket_start_ms=ms,
                open_px=float(c[idx["open_px"]]),
                high_px=float(c[idx["high_px"]]),
                low_px=float(c[idx["low_px"]]),
                close_px=float(c[idx["close_px"]]),
                volume=int(float(c[idx["volume"]])),
                vwap=float(c[idx["vwap"]]),
                uptick_vol=int(float(c[idx["uptick_vol"]])),
                downtick_vol=int(float(c[idx["downtick_vol"]])),
            )

    return q_out, t_out, sorted(dates_seen)


def _build_ofi_inputs(
    sym: str,
    d: str,
    ev_ms: int,
    q_d: Mapping[int, QuoteBar],
    t_d: Mapping[int, TradeBar],
) -> tuple[list[HftQuoteBucket5s], list[HftTradeBucket5s]]:
    qb_list: list[HftQuoteBucket5s] = []
    tb_list: list[HftTradeBucket5s] = []
    base = (ev_ms // DEFAULT_BUCKET_5S_MS) * DEFAULT_BUCKET_5S_MS
    for ms in range(base - 25_000, base + DEFAULT_BUCKET_5S_MS, DEFAULT_BUCKET_5S_MS):
        qb = q_d.get(ms)
        if qb is not None:
            qb_list.append(
                HftQuoteBucket5s(
                    symbol=sym,
                    bucket_start_ms=ms,
                    last_bid_micros=round(qb.last_bid * 1_000_000),
                    last_ask_micros=round(qb.last_ask * 1_000_000),
                    last_bid_size=qb.last_bid_size,
                    last_ask_size=qb.last_ask_size,
                    med_spread_bps=qb.med_spread_bps,
                    cks_ofi_shares=qb.cks_ofi,
                    bucket_start_iso="",
                    first_bid_micros=round(qb.first_bid * 1_000_000),
                    first_ask_micros=round(qb.first_ask * 1_000_000),
                )
            )
        tb = t_d.get(ms)
        if tb is not None:
            tb_list.append(
                HftTradeBucket5s(
                    symbol=sym,
                    bucket_start_ms=ms,
                    open_micros=round(tb.open_px * 1_000_000),
                    high_micros=round(tb.high_px * 1_000_000),
                    low_micros=round(tb.low_px * 1_000_000),
                    close_micros=round(tb.close_px * 1_000_000),
                    volume_shares=tb.volume,
                    uptick_shares=tb.uptick_vol,
                    downtick_shares=tb.downtick_vol,
                    bucket_start_iso="",
                )
            )
    return qb_list, tb_list


def _summarize_live_orders(orders_path: Path, start_date: str) -> dict[str, Any]:
    rows_by_oid: dict[str, dict[str, str]] = {}
    with gzip.open(orders_path, "rt", encoding="utf-8") as fh:
        for row in csv.DictReader(fh, delimiter="\t"):
            if row["broker_updated_at"][:10] >= start_date:
                rows_by_oid[row["broker_order_id"]] = row
    by_type_tif = Counter((r["order_type"], r["time_in_force"]) for r in rows_by_oid.values())
    by_status = Counter((r["order_type"], r["time_in_force"], r["status"]) for r in rows_by_oid.values())
    return {
        "windowStartDate": start_date,
        "uniqueOrders": len(rows_by_oid),
        "byTypeTif": {f"{k[0]}_{k[1]}": v for k, v in sorted(by_type_tif.items())},
        "byTypeTifStatus": {f"{k[0]}_{k[1]}_{k[2]}": v for k, v in sorted(by_status.items())},
    }


def _evaluate_verdict(
    summaries: Mapping[str, PortfolioReplaySummary],
    paired: Mapping[str, dict[str, Any]],
) -> tuple[str, list[str]]:
    """Determine honest verdict: PROMOTE_READY / SHADOW_CHALLENGER_CANDIDATE only if passive beats BOTH IOC refs."""
    reasons: list[str] = []
    ioc1 = summaries.get("IOC_1SHOT_TOUCH")
    ioc3 = summaries.get("IOC_MULTISLICE_3B")
    if ioc1 is None or ioc3 is None:
        return "NO_PROMOTION", ["Missing IOC baseline summaries"]

    candidates = [
        k for k in summaries if k not in ("IOC_1SHOT_TOUCH", "IOC_MULTISLICE_3B", "OPTIMISTIC_TOUCH_NO_QUEUE")
    ]
    best_beats_both: list[str] = []
    for k in candidates:
        s = summaries[k]
        p1 = paired.get(f"{k}_vs_IOC_1SHOT_TOUCH", {})
        p3 = paired.get(f"{k}_vs_IOC_MULTISLICE_3B", {})
        if (
            s.mean_daily_usd > ioc1.mean_daily_usd
            and s.mean_daily_usd > ioc3.mean_daily_usd
            and p1.get("bootCi95LowUsd", -1.0) > 0.0
            and p3.get("bootCi95LowUsd", -1.0) > 0.0
            and s.early_chop_daily_usd > 0.0
            and s.late_bull_daily_usd > 0.0
            and s.max_drawdown_usd <= ioc3.max_drawdown_usd
        ):
            best_beats_both.append(k)

    if best_beats_both:
        return "SHADOW_CHALLENGER_CANDIDATE", [f"Passive/hybrid arms beating both IOC baselines: {best_beats_both}"]

    for k in candidates:
        s = summaries[k]
        if s.mean_daily_usd <= ioc3.mean_daily_usd:
            reasons.append(
                f"{k} (${s.mean_daily_usd:.2f}/d) trails IOC_MULTISLICE_3B "
                f"(${ioc3.mean_daily_usd:.2f}/d) on honest 0bp touch"
            )
    return "NO_PROMOTION", reasons


def _summary_row_dict(s: PortfolioReplaySummary) -> dict[str, Any]:
    d = asdict(s)
    d.pop("daily_pnls", None)
    d.pop("dates", None)
    return d


def _render_proof_text(report: Mapping[str, Any]) -> str:
    lines: list[str] = [
        "=== BAYN JEV WAVE 2: HONEST PASSIVE ENTRY, QUEUE-PRIORITY & ADVERSE-SELECTION PROOF ===",
        f"Verdict: {report['verdict']}",
        (
            f"Capital: ${report['startingEquityUsd']:,.2f} (fixed) | "
            f"Eligible HFT dates: {report['hftDateCount']} (incl. {report['idleDates']})"
        ),
        (
            "Primary Baseline: Honest 0bp extra slip on arrival displayed IEX touch + "
            "2bp exit + effective-dated Q4 2026 fees (TAF=$0)"
        ),
        "",
        "--- Vault SHA-256 Verification (PASS) ---",
    ]
    for k, v in report["vaultDigests"].items():
        lines.append(f"  {k}: {v}")

    lines.extend(["", "--- Proposal Funnel (23 HFT Quote Dates, 17-Symbol v54 Universe) ---"])
    for k, v in report["cohortCounts"].items():
        lines.append(f"  {k:18s}: {v}")

    lines.extend(["", "--- Un-Displaced Adverse Selection (v56_all_cuts, 5s pack, wait=60s) ---"])
    for m_name, m in report["adverseSelection5s"]["v56_all_cuts"].items():
        lines.append(
            f"  {m_name:26s} | fill={m['fill_rate'] * 100:5.1f}% ({m['filled_count']}/{m['evaluated_count']}) "
            f"| uncond={m['unconditional_passive_bps'] or 0:+6.2f}bp "
            f"vs aggr={m['aggressive_touch_mean_bps'] or 0:+6.2f}bp "
            f"| AdvSel={m['adverse_selection_bps'] or 0:+6.2f}bp "
            f"(t={m['adverse_selection_welch_t'] or 0:+.2f}) "
            f"| PI_touch={m['price_improvement_vs_touch_bps'] or 0:+5.2f}bp "
            f"PI_vwap={m['price_improvement_vs_vwap_bps'] or 0:+5.2f}bp"
        )

    for env_key, title in (
        (
            "conservative_unchoked",
            "CONSERVATIVE FUNDING (1x cash / 150% short collat) — Unchoked 1.5x Session Hold (0bp entry / 2bp exit)",
        ),
        ("v7_unchoked", "V7_2.5X_CAPPED (4x Reg-T BP) — Unchoked 1.5x Session Hold (0bp entry / 2bp exit)"),
        ("conservative_45m_be20", "CONSERVATIVE FUNDING — 45m BE20 Horizon (0bp entry / 2bp exit)"),
    ):
        lines.extend(["", f"--- {title} ---"])
        for row in report["portfolioTables"][env_key]["summaries"]:
            pass_wr = (
                f"{row['passive_filled_win_rate'] * 100:.1f}%" if row["passive_filled_win_rate"] is not None else "n/a"
            )
            ioc_wr = f"{row['ioc_only_win_rate'] * 100:.1f}%" if row["ioc_only_win_rate"] is not None else "n/a"
            lines.append(
                f"  {row['label']:28s} | ${row['mean_daily_usd']:7.2f}/d | SR {row['sharpe']:+5.2f} "
                f"| DD ${row['max_drawdown_usd']:6.2f} | tr={row['n_trades']:2d} "
                f"| ordF={row['order_fill_rate'] * 100:5.1f}% shF={row['share_fill_rate'] * 100:5.1f}% "
                f"| passLeg=${row['passive_leg_daily_usd']:+6.2f}/d (WR {pass_wr} vs iocOnly {ioc_wr}) "
                f"| chop=${row['early_chop_daily_usd']:6.2f} bull=${row['late_bull_daily_usd']:6.2f}"
            )

    lines.extend(["", "--- 1-Second Open Window (09:30-10:15 ET, 17 dates 2026-11-24..2026-12-18) ---"])
    for coh, data in report["openWindow1s"].items():
        lines.append(
            f"  {coh}: total={data['totalOpenProposals']}, valid1s={data['validArrival1sQuotes']}, "
            f"sparseWin={data['sparseQuoteWindows']} ({data['sparseQuoteWindowPct']:.1f}%)"
        )
        for m_name, m in data["modes"].items():
            lines.append(
                f"    {m_name:24s} | fill={m['fill_rate'] * 100:5.1f}% "
                f"| uncond={m['unconditional_passive_bps'] or 0:+6.2f}bp "
                f"vs aggr={m['aggressive_touch_mean_bps'] or 0:+6.2f}bp "
                f"| AdvSel={m['adverse_selection_bps'] or 0:+6.2f}bp"
            )

    cc = report["causalityAndControls"]
    lines.extend(
        [
            "",
            "--- Causality & Negative Controls ---",
            f"  Future-bucket perturbation: checked={cc['futureBucketPerturbationChecked']}, "
            f"mismatches={cc['futureBucketPerturbationMismatches']}, pass={cc['futureBucketPerturbationPass']}",
            f"  Inverted-direction placebo: IOC=${cc['invertedPlaceboIocMeanDailyUsd']:+.2f}/d, "
            f"PASSIVE_JOIN_FIFO=${cc['invertedPlaceboPassiveMeanDailyUsd']:+.2f}/d, pass={cc['invertedPlaceboPass']}",
            f"  Queue monotonicity: pass={cc['queueMonotonicityPass']}",
            "",
            "--- Honest Cost-Discount Trap Grid (Conservative Unchoked, 2bp exit) ---",
        ]
    )
    for r in cc["costDiscountGrid"]:
        lines.append(
            f"  extraAggrSlip={r['extraAggressiveSlipBps']:.1f}bp | "
            f"IOC1=${r['IOC_1SHOT_TOUCH']:6.2f} | IOC3=${r['IOC_MULTISLICE_3B']:6.2f} | "
            f"JOIN=${r['PASSIVE_JOIN_FIFO']:6.2f} | PENNY=${r['PASSIVE_PENNY_IMPROVE']:6.2f} | "
            f"HYB_MID=${r['HYBRID_IOC1_PASS_MID']:6.2f}"
        )

    lines.extend(["", "--- Verdict Reasons ---"])
    for r in report["verdictReasons"]:
        lines.append(f"  - {r}")
    return "\n".join(lines) + "\n"


def _build_portfolio_specs() -> list[tuple[str, PassiveEntryConfig]]:
    return [
        ("IOC_1SHOT_TOUCH", PassiveEntryConfig(mode="IOC_1SHOT_TOUCH")),
        ("IOC_MULTISLICE_3B", PassiveEntryConfig(mode="IOC_MULTISLICE_3B")),
        ("PASSIVE_JOIN_FIFO", PassiveEntryConfig(mode="PASSIVE_JOIN_FIFO", wait_secs=60)),
        (
            "PASSIVE_JOIN_FIFO_OFI_C",
            PassiveEntryConfig(mode="PASSIVE_JOIN_FIFO", wait_secs=60, enable_causal_ofi_cancel=True),
        ),
        ("PASSIVE_PENNY_IMPROVE", PassiveEntryConfig(mode="PASSIVE_PENNY_IMPROVE", wait_secs=60)),
        ("PASSIVE_MID_STRICT", PassiveEntryConfig(mode="PASSIVE_MID_STRICT", wait_secs=60)),
        ("PASSIVE_RETRACE_5BP", PassiveEntryConfig(mode="PASSIVE_RETRACE_5BP", wait_secs=60)),
        ("PASSIVE_JOIN_ESC_IOC_30S", PassiveEntryConfig(mode="PASSIVE_JOIN_ESC_IOC", wait_secs=30)),
        (
            "PASSIVE_JOIN_ESC_IOC_60S_A5",
            PassiveEntryConfig(mode="PASSIVE_JOIN_ESC_IOC", wait_secs=60, adverse_abort_bps=5.0),
        ),
        ("HYBRID_IOC1_PASS_JOIN", PassiveEntryConfig(mode="HYBRID_IOC1_PASS_JOIN", wait_secs=60)),
        ("HYBRID_IOC1_PASS_MID", PassiveEntryConfig(mode="HYBRID_IOC1_PASS_MID", wait_secs=60)),
        ("OPTIMISTIC_TOUCH_NO_QUEUE", PassiveEntryConfig(mode="OPTIMISTIC_TOUCH_NO_QUEUE", wait_secs=60)),
    ]


def run_passive_entry_study(
    compound_dir: Path,
    hft_dir: Path,
    out_dir: Path,
    *,
    starting_equity_usd: float = DEFAULT_EQUITY_USD,
) -> dict[str, Any]:
    """Run the full SHA-verified 23-day 5s + 17-day 1s passive entry & queue study."""
    digests = verify_vault_digests(compound_dir, hft_dir)
    live_orders = _summarize_live_orders(compound_dir / "live-pg/orders_live.tsv.gz", "2026-11-16")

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
    q1, t1, dates_1s = _load_tick_pack(
        hft_dir / "hft_1s_quotes_open_close_20261124_20261218.tsv.gz",
        hft_dir / "hft_1s_trades_open_close_20261124_20261218.tsv.gz",
        "sec_utc",
        prop_sym_dates,
        collect_dates=True,
    )

    close_mins = resolve_session_close_minutes(hft_dates)
    flow_map = precompute_flow_exhaustion(all_props, rth_bars, hft_dates)
    breadth_map = precompute_causal_breadth(rth_bars, hft_dates)
    ofi_pol = HftOfiGatePolicy()
    all_dates = sorted(all_props.keys())
    wf = fit_walk_forward_models(
        all_props,
        rth_bars,
        all_dates,
        feature_set="cal_only",
        label_target_extension=1.5,
        label_be_trigger_bps=None,
    )

    cohorts: dict[str, list[tuple[str, JevProposalRecord, int]]] = defaultdict(list)
    admitted_by_date: dict[str, list[tuple[int, JevProposalRecord, float]]] = defaultdict(list)
    idle_dates: list[str] = []

    for d in hft_dates:
        model = wf.models_by_date.get(d)
        day_props = [p for p in all_props.get(d, ()) if p.symbol in V54_CANDIDATE_SYMBOLS]
        if not day_props:
            idle_dates.append(d)
            continue
        for p in day_props:
            ev_info = eval_ms_map.get((d, p.proposal_id))
            if ev_info is None:
                continue
            ev_ms, _ = ev_info
            item = (d, p, ev_ms)
            cohorts["all_17sym"].append(item)
            if not p.passes_v53_confirmation(0.70):
                continue
            cohorts["v53"].append(item)
            if not passes_v54_structural(p):
                continue
            cohorts["v54"].append(item)
            fl = flow_map.get((d, p.proposal_id), False)
            b_min = math.floor(p.decision_minute) - 1
            bs = breadth_map.get((d, b_min))
            br = bs is not None and bs.sufficient and (bs.aligned_bps(p.direction) or 0) >= 3_000
            qb_l, tb_l = _build_ofi_inputs(p.symbol, d, ev_ms, q5.get((p.symbol, d), {}), t5.get((p.symbol, d), {}))
            od = evaluate_hft_ofi_gate(p.symbol, p.direction, ev_ms, qb_l, tb_l, ofi_pol)
            if not fl:
                cohorts["v54_flow_veto"].append(item)
            if fl and br and not od.admitted:
                cohorts["v54_ofi_veto"].append(item)
            if fl and br and od.admitted:
                cohorts["v56_pre_ev"].append(item)
                ev_mult = model.score_multiplier(p).multiplier if model is not None else 1.0
                if ev_mult > 0.0:
                    cohorts["v56_all_cuts"].append(item)
                    admitted_by_date[d].append((ev_ms, p, ev_mult))

    # 1) Un-displaced adverse-selection decomposition across all 6 cohorts (5s pack).
    adverse_5s: dict[str, dict[str, Any]] = {}
    eval_modes: tuple[PassiveExecutionMode, ...] = (
        "PASSIVE_JOIN_FIFO",
        "PASSIVE_PENNY_IMPROVE",
        "PASSIVE_MID_STRICT",
        "PASSIVE_RETRACE_5BP",
        "PASSIVE_JOIN_ESC_IOC",
        "OPTIMISTIC_TOUCH_NO_QUEUE",
    )
    for coh in ("v56_all_cuts", "v56_pre_ev", "v54", "v54_flow_veto", "v54_ofi_veto", "v53"):
        adverse_5s[coh] = {}
        for mode in eval_modes:
            cfg = PassiveEntryConfig(mode=mode, wait_secs=60)
            m = evaluate_adverse_selection_cohort(coh, cohorts[coh], q5, t5, rth_bars, close_mins, cfg)
            adverse_5s[coh][mode] = asdict(m)

    # 2) 1-second opening window evaluation (09:30-10:15 ET, 17 dates).
    open_1s = {
        "v53": evaluate_1s_open_window_cohort("v53", cohorts["v53"], q1, t1, rth_bars, close_mins),
        "v54": evaluate_1s_open_window_cohort("v54", cohorts["v54"], q1, t1, rth_bars, close_mins),
    }

    # 3) Matched portfolio replays across envelopes & exit horizons.
    specs = _build_portfolio_specs()
    table_configs = (
        (
            "conservative_unchoked",
            PortfolioEnvelopeConfig(
                starting_equity_usd=starting_equity_usd,
                envelope="conservative_v6",
                exit_horizon="unchoked_1_5x_session",
            ),
        ),
        (
            "v7_unchoked",
            PortfolioEnvelopeConfig(
                starting_equity_usd=starting_equity_usd, envelope="v7_2_5x_capped", exit_horizon="unchoked_1_5x_session"
            ),
        ),
        (
            "conservative_45m_be20",
            PortfolioEnvelopeConfig(
                starting_equity_usd=starting_equity_usd, envelope="conservative_v6", exit_horizon="v53_45m_be20"
            ),
        ),
    )
    portfolio_tables: dict[str, Any] = {}
    primary_summaries: dict[str, PortfolioReplaySummary] = {}
    primary_paired: dict[str, dict[str, Any]] = {}

    for t_key, env in table_configs:
        s_map: dict[str, PortfolioReplaySummary] = {}
        for label, cfg in specs:
            s_map[label] = replay_passive_queue_portfolio(
                label, hft_dates, admitted_by_date, q5, t5, rth_bars, close_mins, breadth_map, cfg, env
            )
        paired_map: dict[str, dict[str, Any]] = {}
        for label, _ in specs:
            if label in ("IOC_1SHOT_TOUCH", "IOC_MULTISLICE_3B"):
                continue
            paired_map[f"{label}_vs_IOC_1SHOT_TOUCH"] = compute_paired_comparison(
                s_map[label], s_map["IOC_1SHOT_TOUCH"]
            )
            paired_map[f"{label}_vs_IOC_MULTISLICE_3B"] = compute_paired_comparison(
                s_map[label], s_map["IOC_MULTISLICE_3B"]
            )
        portfolio_tables[t_key] = {
            "summaries": [_summary_row_dict(s_map[lbl]) for lbl, _ in specs],
            "paired": paired_map,
        }
        if t_key == "conservative_unchoked":
            primary_summaries = s_map
            primary_paired = paired_map

    # 4) Causality perturbation, inverted placebo, queue monotonicity, latency & cost-discount controls.
    cons_env = PortfolioEnvelopeConfig(
        starting_equity_usd=starting_equity_usd,
        envelope="conservative_v6",
        exit_horizon="unchoked_1_5x_session",
    )
    controls = run_causality_and_negative_controls(
        hft_dates, admitted_by_date, q5, t5, rth_bars, close_mins, breadth_map, cons_env
    )

    verdict, verdict_reasons = _evaluate_verdict(primary_summaries, primary_paired)

    # Best honest passive candidate for metrics JSON summary.
    passive_only_labels = [
        lbl for lbl, _ in specs if lbl not in ("IOC_1SHOT_TOUCH", "IOC_MULTISLICE_3B", "OPTIMISTIC_TOUCH_NO_QUEUE")
    ]
    best_cand_label = max(passive_only_labels, key=lambda lbl: primary_summaries[lbl].mean_daily_usd)
    best_cand = primary_summaries[best_cand_label]
    ref_ioc3 = primary_summaries["IOC_MULTISLICE_3B"]

    report: dict[str, Any] = {
        "schemaVersion": "bayn.jev.passive-entry-queue-study.v1",
        "generatedAtUtc": datetime.now(tz=UTC).isoformat(),
        "startingEquityUsd": starting_equity_usd,
        "verdict": verdict,
        "verdictReasons": verdict_reasons,
        "vaultDigests": digests,
        "liveOrdersSummary": live_orders,
        "hftDateCount": len(hft_dates),
        "hftDates": hft_dates,
        "idleDates": idle_dates,
        "open1sDateCount": len(dates_1s),
        "cohortCounts": {k: len(v) for k, v in cohorts.items()},
        "adverseSelection5s": adverse_5s,
        "openWindow1s": open_1s,
        "portfolioTables": portfolio_tables,
        "causalityAndControls": controls,
    }

    cost_grid_by_slip = {int(r["extraAggressiveSlipBps"]): r[best_cand_label] for r in controls["costDiscountGrid"]}
    metrics: dict[str, Any] = {
        "arm": "jevqueue",
        "branch": "codex/bayn-w2-1226-jevqueue",
        "verdict": verdict,
        "category": "execution-passive-queue-falsification",
        "baselineLabel": "IOC_MULTISLICE_3B (0bp extra slip on displayed touch)",
        "candidateLabel": best_cand_label,
        "baselineDailyUsd": ref_ioc3.mean_daily_usd,
        "candidateDailyUsd": best_cand.mean_daily_usd,
        "deltaDailyUsd": round(best_cand.mean_daily_usd - ref_ioc3.mean_daily_usd, 4),
        "sharpe": best_cand.sharpe,
        "maxDrawdownUsd": best_cand.max_drawdown_usd,
        "winRate": best_cand.win_rate,
        "minLosoUsd": best_cand.min_loso_daily_usd,
        "costStressBps": {
            "2": cost_grid_by_slip.get(2),
            "3": cost_grid_by_slip.get(3),
            "5": cost_grid_by_slip.get(5),
        },
        "regimeSplits": {
            "earlyChop8dDailyUsd": best_cand.early_chop_daily_usd,
            "lateBull15dDailyUsd": best_cand.late_bull_daily_usd,
            "longOnlyDailyUsd": best_cand.long_only_daily_usd,
            "shortOnlyDailyUsd": best_cand.short_only_daily_usd,
        },
        "reliabilityImpact": "Research-only falsification module; zero production/live/risk changes.",
        "nextCompoundingStep": (
            "Keep aggressive immediate IOC execution (multi-slice where depth-starved) and focus Wave 2/3 "
            "on eliminating single-exchange IEX spread starvation and improving Jev decision signal quality."
        ),
    }

    out_dir.mkdir(parents=True, exist_ok=True)
    (out_dir / "study_summary.json").write_text(json.dumps(report, indent=2) + "\n", encoding="utf-8")
    (out_dir / "jev-proof.txt").write_text(_render_proof_text(report), encoding="utf-8")
    (out_dir / "jev-metrics.json").write_text(json.dumps(metrics, indent=2) + "\n", encoding="utf-8")
    return report


def main(argv: Sequence[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Honest passive entry & FIFO queue-priority study for Bayn Jev.")
    parser.add_argument("--compound-dir", type=Path, required=True)
    parser.add_argument("--hft-dir", type=Path, required=True)
    parser.add_argument("--out-dir", type=Path, required=True)
    parser.add_argument("--equity-usd", type=float, default=DEFAULT_EQUITY_USD)
    args = parser.parse_args(argv)
    report = run_passive_entry_study(
        args.compound_dir,
        args.hft_dir,
        args.out_dir,
        starting_equity_usd=args.equity_usd,
    )
    print(f"VERDICT={report['verdict']} OUT_DIR={args.out_dir}")
    print(
        f"CAUSALITY_PASS={report['causalityAndControls']['futureBucketPerturbationPass']} "
        f"PLACEBO_PASS={report['causalityAndControls']['invertedPlaceboPass']} "
        f"QUEUE_MONOTONE_PASS={report['causalityAndControls']['queueMonotonicityPass']}"
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
