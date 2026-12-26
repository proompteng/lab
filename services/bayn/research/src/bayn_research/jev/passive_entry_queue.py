"""Honest passive entry, FIFO queue-priority, and adverse-selection evaluator for Bayn Jev.

Research-only module built for Wave 2 (`codex/bayn-w2-1226-jevqueue`) to test whether passive
entry or price-improvement execution can improve sustainable intraday net P&L on Bayn Jev at
fixed capital ($93,005.28) across the immutable `jev-compound-v1` and `jev-hft-pack-v1` vaults.

Core execution realism invariants:
  - Strictly post-decision clock: arrival bucket `((ev_ms + latency_ms) // bucket_ms + 1) * bucket_ms`.
  - Paired bucket-close top-of-book: arrival quote price and displayed size BOTH come from bucket close
    (`last_bid`/`last_ask` paired with `last_bid_size`/`last_ask_size`, observed at `arr_ms + bucket_ms`).
  - Passive fills and multi-slice follow-ups run ONLY on strictly subsequent buckets after observation.
  - Rejects missing, non-positive, crossed, zero-size, stale, or wide arrival quotes.
  - Cancels resting passive legs at bucket close when quotes disappear/cross/zero-size, when the quote
    invalidates the protective stop, or when the completed bucket triggers OFI/adverse-drift cancel.
  - Strict FIFO queue depletion: touch without trade-through depletes `Q_ahead` using opposing
    tick-signed volume (`downtick_vol` for BUY, `uptick_vol` for SELL); one-tick limits quantized onto
    the existing touch ALWAYS respect `same_displayed_size * queue_multiplier + extra_queue_shares`.
  - Pending receipts reserve capacity before quote observation. At the close the order can shrink,
    but never grow. Working orders then hold their reservations through cancellation or completion.
  - Protection starts with the first fill. A breached stop closes the filled position and cancels
    the unfilled balance before another aggressive slice. Minute OHLC is used only after partial bars.
  - IOC and passive deadlines share an anchor at arrival observation. A 12-bucket IOC can execute
    immediately and on each of the following 12 closes.
  - No silently omitted exits: missing symbol bars or unpriced exits always raise `IncompleteExitError`
    (or increment `incomplete_exits` under `incomplete_exit_policy="mark_incomplete"`).
  - Target exits apply `exit_slip_bps` and by default require strict trade-through with bar participation cap.
  - Zero-extra-slippage displayed touch (0 bp) is the honest primary aggressive baseline, paired with
    matched-horizon `IOC_MULTISLICE_12B` (60s), `IOC_MULTISLICE_3B` (15s), and a 0/1/2/3/5 bp stress grid.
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
from collections.abc import Collection, Mapping, Sequence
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
    "IOC_MULTISLICE_12B",
    "PASSIVE_JOIN_FIFO",
    "PASSIVE_PENNY_IMPROVE",
    "PASSIVE_MID_STRICT",
    "PASSIVE_RETRACE_5BP",
    "PASSIVE_JOIN_ESC_IOC",
    "HYBRID_IOC1_PASS_JOIN",
    "HYBRID_IOC1_PASS_PENNY",
    "HYBRID_IOC1_PASS_MID",
    "HYBRID_IOC1_PASS_MID_ESC",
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

    def last_mid(self) -> float:
        return 0.5 * (self.last_bid + self.last_ask)

    def first_spread_bps(self) -> float:
        mid = self.first_mid()
        return (self.first_ask - self.first_bid) / mid * BPS_SCALE if mid > 0.0 else math.inf

    def last_spread_bps(self) -> float:
        mid = self.last_mid()
        return (self.last_ask - self.last_bid) / mid * BPS_SCALE if mid > 0.0 else math.inf

    def touch_price(self, direction: int) -> float:
        """Return bucket-close aggressive touch price paired with `opp_displayed_size`."""
        return self.last_ask if direction == 1 else self.last_bid

    def same_touch_price(self, direction: int) -> float:
        """Return bucket-close passive touch price paired with `same_displayed_size`."""
        return self.last_bid if direction == 1 else self.last_ask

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
    deplete_queue_on_trade_through: bool = False
    wait_for_tight_quote: bool = False
    min_effective_stop_bps: float = 15.0
    max_entry_drift_bps: float | None = None
    reject_entry_past_target: bool = False

    @property
    def followup_ms(self) -> int:
        """Time from the arrival quote observation to the final eligible bucket close."""
        if self.mode == "IOC_1SHOT_TOUCH":
            return 0
        if self.mode == "IOC_MULTISLICE_12B":
            return 12 * self.bucket_ms
        if self.mode == "IOC_MULTISLICE_3B":
            return self.multislice_buckets * self.bucket_ms
        return (self.wait_secs * 1_000 // self.bucket_ms) * self.bucket_ms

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
        if self.min_effective_stop_bps < 0.0:
            raise ValueError("min_effective_stop_bps must be non-negative")
        if self.max_entry_drift_bps is not None and (
            not math.isfinite(self.max_entry_drift_bps) or self.max_entry_drift_bps < 0.0
        ):
            raise ValueError("max_entry_drift_bps must be a finite non-negative number when set")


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
    target_require_strict_through: bool = True
    exit_bar_participation_cap: float = 0.25
    early_inflection_setup_noul_ceiling: float | None = None
    borrow_bps_per_short_entry: float = 0.0
    request_cost_usd: float = 0.0
    max_symbol_usd_override: float | None = None
    risk_budget_bps_override: float | None = None
    allow_intraday_profit_reuse: bool = True
    min_plan_target_bps: float = 0.0
    normalize_positive_risk_multiplier: bool = False

    def __post_init__(self) -> None:
        if not (0.0 < self.exit_bar_participation_cap <= 1.0):
            raise ValueError("exit_bar_participation_cap must lie in (0, 1]")
        if not math.isfinite(self.target_extension_multiplier) or self.target_extension_multiplier <= 0.0:
            raise ValueError("target_extension_multiplier must be finite and positive")
        if not math.isfinite(self.min_plan_target_bps) or self.min_plan_target_bps < 0.0:
            raise ValueError("min_plan_target_bps must be finite and non-negative")
        if (
            not math.isfinite(self.borrow_bps_per_short_entry)
            or self.borrow_bps_per_short_entry < 0.0
            or not math.isfinite(self.request_cost_usd)
            or self.request_cost_usd < 0.0
        ):
            raise ValueError("borrow and request costs must be finite and non-negative")
        if self.max_symbol_usd_override is not None and self.max_symbol_usd_override <= 0.0:
            raise ValueError("max_symbol_usd_override must be positive when set")
        if self.risk_budget_bps_override is not None and self.risk_budget_bps_override <= 0.0:
            raise ValueError("risk_budget_bps_override must be positive when set")
        if self.early_inflection_setup_noul_ceiling is not None and not (
            0.0 < self.early_inflection_setup_noul_ceiling <= 1.0
        ):
            raise ValueError("early_inflection_setup_noul_ceiling must lie in (0, 1]")

    def limits(self) -> tuple[float, float, float, float, float, float | None]:
        """Return `(max_gross, max_net, max_sym, max_open_risk_bps, risk_budget_bps, bp_mult)`."""
        eq = self.starting_equity_usd
        if self.envelope == "v7_2_5x_capped":
            base = (eq * 2.5, eq * 1.667, eq * 1.5, 375.0, 100.0, 4.0)
        elif self.envelope == "conservative_v6":
            base = (eq * 1.8, eq * 1.0, eq * 1.0, 400.0, 100.0, None)
        else:
            raise ValueError(f"Unsupported envelope: {self.envelope!r}")
        max_gross, max_net, max_sym, max_open_risk_bps, risk_budget_bps, bp_mult = base
        if self.max_symbol_usd_override is not None:
            max_sym = self.max_symbol_usd_override
        if self.risk_budget_bps_override is not None:
            risk_budget_bps = self.risk_budget_bps_override
        return (max_gross, max_net, max_sym, max_open_risk_bps, risk_budget_bps, bp_mult)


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
    first_fill_ms: int
    last_fill_ms: int
    working_end_ms: int
    arrival_rejected_reason: str | None
    quote_disappeared: bool
    stop_invalidated_while_waiting: bool
    ofi_canceled: bool
    adverse_aborted: bool
    price_improvement_vs_touch_bps: float | None
    working_stop_price: float | None = None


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
    incomplete_exits: int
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


def load_jev_request_counts_by_date(
    receipts_path: Path,
    dates: Sequence[str],
    *,
    symbols: Collection[str] | None = None,
    received_only: bool = False,
) -> dict[str, int]:
    """Count unique completed Jev ``request_id`` values per NY session date.

    Explicitly initializes every requested date (including idle sessions) to ``0``
    and fails closed if a matched row lacks a non-empty ``request_id``.
    """
    date_set = set(dates)
    by_date: dict[str, set[str]] = {d: set() for d in dates}
    opener = gzip.open if receipts_path.suffix == ".gz" else open
    with opener(receipts_path, "rt", encoding="utf-8") as fh:
        for row in csv.DictReader(fh, delimiter="\t"):
            ts_raw = (row.get("observed_at") or row.get("jev_completed_at") or "").strip()
            if not ts_raw:
                continue
            norm = ts_raw[:-1] + "+00:00" if ts_raw.endswith("Z") else ts_raw
            dt = datetime.fromisoformat(norm)
            if dt.tzinfo is None:
                dt = dt.replace(tzinfo=UTC)
            session_date = dt.astimezone(NY_TZ).strftime("%Y-%m-%d")
            if session_date not in date_set:
                continue
            if symbols is not None and (row.get("symbol") or "").strip() not in symbols:
                continue
            if received_only and row.get("jev_status") != "RECEIVED":
                continue
            rid = (row.get("request_id") or "").strip()
            if not rid:
                raise ValueError(f"Matched receipt row on {session_date} is missing request_id")
            by_date[session_date].add(rid)
    return {d: len(by_date[d]) for d in dates}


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


def _empty_fill(target_shares: int, obs_ms: int, reason: str | None) -> PassiveFillResult:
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
        first_fill_ms=obs_ms,
        last_fill_ms=obs_ms,
        working_end_ms=obs_ms,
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
    """Compute limit price and initial FIFO queue-ahead shares from paired bucket-close quotes."""
    lb, la = qa.last_bid, qa.last_ask
    same_sz = qa.same_displayed_size(direction)
    base_q = round(same_sz * cfg.queue_multiplier) + cfg.extra_queue_shares

    if mode == "OPTIMISTIC_TOUCH_NO_QUEUE":
        lim = lb if direction == 1 else la
        return lim, 0

    if mode in ("PASSIVE_JOIN_FIFO", "PASSIVE_JOIN_ESC_IOC", "HYBRID_IOC1_PASS_JOIN"):
        lim = lb if direction == 1 else la
    elif mode in ("PASSIVE_PENNY_IMPROVE", "HYBRID_IOC1_PASS_PENNY"):
        if la - lb >= 2.0 * cfg.tick_usd - 1e-9:
            lim = round(lb + cfg.tick_usd, 2) if direction == 1 else round(la - cfg.tick_usd, 2)
        else:
            lim = lb if direction == 1 else la
    elif mode in ("PASSIVE_MID_STRICT", "HYBRID_IOC1_PASS_MID", "HYBRID_IOC1_PASS_MID_ESC"):
        lim = _quantize_penny(qa.last_mid(), "DOWN" if direction == 1 else "UP", cfg.tick_usd)
    elif mode == "PASSIVE_RETRACE_5BP":
        raw_lim = qa.last_mid() * (1.0 - direction * cfg.retrace_bps / BPS_SCALE)
        lim = _quantize_penny(raw_lim, "DOWN" if direction == 1 else "UP", cfg.tick_usd)
    else:
        raise ValueError(f"Mode {mode!r} does not place a passive leg")

    # One-tick FIFO invariant: only limits strictly inside (bid, ask) start ahead of existing touch queue.
    strictly_inside = (lb + 1e-9) < lim < (la - 1e-9)
    if not strictly_inside:
        return lim, base_q
    return lim, cfg.extra_queue_shares


def _stop_breached_by_quote(direction: int, qb: QuoteBar, stop_price_usd: float) -> bool:
    if direction == 1:
        return qb.last_bid <= stop_price_usd
    return qb.last_ask >= stop_price_usd


def _bucket_stop_price(direction: int, stop: float, quote: QuoteBar | None, trade: TradeBar | None) -> float | None:
    """Conservative stop valuation on a completed bucket, including gaps through the stop."""
    if quote is not None and quote.is_valid_last() and _stop_breached_by_quote(direction, quote, stop):
        return quote.same_touch_price(direction)
    if trade is not None and trade.volume > 0:
        if direction == 1 and trade.low_px <= stop:
            return min(stop, trade.open_px)
        if direction == -1 and trade.high_px >= stop:
            return max(stop, trade.open_px)
    return None


def simulate_entry_execution(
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
    entry_proxy_usd: float | None = None,
    max_entry_drift_bps: float | None = None,
    target_price_usd: float | None = None,
) -> PassiveFillResult:
    """Strictly causal discrete-bucket entry simulator (aggressive, passive FIFO, or hybrid).

    Arrival quote `qa = quote_series.get(arr_ms)` is paired at bucket close (`last_bid`/`last_ask`
    with `last_bid_size`/`last_ask_size`), observed at `arr_close_ms = arr_ms + bucket_ms`.
    All passive resting legs and multi-slice follow-ups observe only strictly subsequent buckets.
    """
    if direction not in (-1, 1):
        raise ValueError(f"direction must be +1 or -1, got {direction!r}")
    eff_max_drift = max_entry_drift_bps if max_entry_drift_bps is not None else cfg.max_entry_drift_bps
    if eff_max_drift is not None and (not math.isfinite(eff_max_drift) or eff_max_drift < 0.0):
        raise ValueError("max_entry_drift_bps must be a finite non-negative number when set")
    b_ms = cfg.bucket_ms
    arr_close_ms = arr_ms + b_ms
    if target_shares <= 0:
        return _empty_fill(0, arr_close_ms, "NONPOSITIVE_TARGET_SHARES")

    def _entry_price_allowed(px_touch: float) -> bool:
        if entry_proxy_usd is not None and eff_max_drift is not None:
            if entry_proxy_usd <= 0.0:
                return False
            adv_drift_bps = direction * (px_touch - entry_proxy_usd) / entry_proxy_usd * BPS_SCALE
            if adv_drift_bps > eff_max_drift + 1e-12:
                return False
        return not (target_price_usd is not None and direction * (target_price_usd - px_touch) <= 0.0)

    entry_slip = cfg.extra_aggressive_slip_bps / BPS_SCALE
    mode = cfg.mode
    is_pure_ioc = mode in ("IOC_1SHOT_TOUCH", "IOC_MULTISLICE_3B", "IOC_MULTISLICE_12B")
    qa = quote_series.get(arr_ms)
    can_wait_quote = cfg.wait_for_tight_quote and mode in ("IOC_MULTISLICE_3B", "IOC_MULTISLICE_12B")
    if can_wait_quote:
        qa_valid = (
            qa is not None
            and qa.is_valid_last()
            and qa.last_spread_bps() <= cfg.max_spread_bps
            and qa.opp_displayed_size(direction) > 0
            and _entry_price_allowed(qa.touch_price(direction) * (1.0 + direction * entry_slip))
        )
        sp_bps = qa.last_spread_bps() if (qa_valid and qa is not None) else None
        disp_sz = qa.opp_displayed_size(direction) if (qa_valid and qa is not None) else 0
        touch_px = qa.touch_price(direction) if (qa_valid and qa is not None) else None
        mid_arr = qa.last_mid() if (qa_valid and qa is not None) else 0.0
    else:
        qa_valid = True
        if qa is None:
            return _empty_fill(target_shares, arr_close_ms, "MISSING_ARRIVAL_QUOTE")
        if not qa.is_valid_last():
            return _empty_fill(target_shares, arr_close_ms, "INVALID_OR_CROSSED_ARRIVAL_QUOTE")
        sp_bps = qa.last_spread_bps()
        if sp_bps > cfg.max_spread_bps:
            return _empty_fill(target_shares, arr_close_ms, "ARRIVAL_SPREAD_EXCEEDS_CAP")
        disp_sz = qa.opp_displayed_size(direction)
        if mode != "OPTIMISTIC_TOUCH_NO_QUEUE" and disp_sz <= 0:
            return _empty_fill(target_shares, arr_close_ms, "ZERO_ARRIVAL_DISPLAYED_SIZE")
        touch_px = qa.touch_price(direction)
        arr_guard_px = touch_px * (1.0 + direction * entry_slip) if is_pure_ioc else touch_px
        if (
            entry_proxy_usd is not None
            and eff_max_drift is not None
            and (
                entry_proxy_usd <= 0.0
                or direction * (arr_guard_px - entry_proxy_usd) / entry_proxy_usd * BPS_SCALE > eff_max_drift + 1e-12
            )
        ):
            return _empty_fill(target_shares, arr_close_ms, "ARRIVAL_DRIFT_EXCEEDS_CAP")
        if target_price_usd is not None and direction * (target_price_usd - arr_guard_px) <= 0.0:
            return _empty_fill(target_shares, arr_close_ms, "ARRIVAL_PAST_TARGET")
        mid_arr = qa.last_mid()
    deadline_ms = arr_close_ms + cfg.followup_ms

    ioc_sh = 0
    ioc_cost = 0.0
    pass_sh = 0
    pass_cost = 0.0
    esc_sh = 0
    esc_cost = 0.0
    first_fill_ms: int | None = None
    last_fill_ms = arr_close_ms
    working_end_ms = arr_close_ms
    quote_disappeared = False
    stop_invalidated = False
    working_stop_price: float | None = None
    ofi_canceled = False
    adverse_aborted = False

    def _affordable(requested: int, price: float) -> int:
        """Bound the next slice by the portfolio reservation at the observed fill price."""
        if price <= 0.0:
            return 0
        cost = ioc_cost + pass_cost + esc_cost
        shares = ioc_sh + pass_sh + esc_sh
        distance = direction * (price - stop_price_usd)
        if math.isfinite(reserved_risk_usd) and distance <= 0.0:
            return 0
        # Roundoff at a whole share must not cancel the final share.
        if math.isfinite(reserved_notional_usd):
            requested = min(requested, math.floor((reserved_notional_usd - cost + 1e-8) / price))
        if math.isfinite(reserved_risk_usd):
            used_risk = direction * (cost - shares * stop_price_usd)
            requested = min(requested, math.floor((reserved_risk_usd - used_risk + 1e-8) / distance))
        return max(0, requested)

    def _stop_at_close(ms: int, quote: QuoteBar | None, trade: TradeBar | None) -> bool:
        nonlocal working_stop_price, stop_invalidated, working_end_ms
        price = _bucket_stop_price(direction, stop_price_usd, quote, trade)
        if price is None:
            return False
        stop_invalidated = True
        working_end_ms = ms + b_ms
        if first_fill_ms is not None:
            working_stop_price = price
        return True

    def _run_passive_leg(
        rem_sh: int,
        lim_px: float,
        q_ahead_init: int,
        allow_esc: bool,
    ) -> int:
        nonlocal pass_sh, pass_cost, esc_sh, esc_cost, first_fill_ms, last_fill_ms, working_end_ms
        nonlocal quote_disappeared, stop_invalidated, ofi_canceled, adverse_aborted
        rem_q = max(0, q_ahead_init)
        cur = rem_sh
        last_valid_quote_ms = arr_ms
        abort_ms = deadline_ms
        working_end_ms = abort_ms
        is_optimistic = cfg.mode == "OPTIMISTIC_TOUCH_NO_QUEUE"

        for bms in range(arr_close_ms, deadline_ms, b_ms):
            # 1) Process trades arriving inside [bms, bms + b_ms) while the order is resting.
            tb = trade_series.get(bms)
            if tb is not None and tb.volume > 0:
                if is_optimistic:
                    touched = (direction == 1 and tb.low_px <= lim_px + 1e-9) or (
                        direction == -1 and tb.high_px >= lim_px - 1e-9
                    )
                    if touched:
                        take = _affordable(cur, lim_px)
                        if not take:
                            break
                        pass_sh += take
                        pass_cost += take * lim_px
                        cur -= take
                        if first_fill_ms is None:
                            first_fill_ms = bms + b_ms
                        last_fill_ms = bms + b_ms
                        working_end_ms = last_fill_ms
                else:
                    bcap = math.floor(tb.volume * cfg.max_bucket_participation)
                    if bcap > 0:
                        strict_through = (direction == 1 and tb.low_px < lim_px - 1e-9) or (
                            direction == -1 and tb.high_px > lim_px + 1e-9
                        )
                        touched = (direction == 1 and tb.low_px <= lim_px + 1e-9) or (
                            direction == -1 and tb.high_px >= lim_px - 1e-9
                        )
                        avail = 0
                        if strict_through:
                            if cfg.deplete_queue_on_trade_through:
                                if tb.volume > rem_q:
                                    avail = min(bcap, tb.volume - rem_q)
                                    rem_q = 0
                                else:
                                    rem_q -= tb.volume
                            else:
                                rem_q = 0
                                avail = bcap
                        elif touched:
                            opp_vol = tb.downtick_vol if direction == 1 else tb.uptick_vol
                            if opp_vol > rem_q:
                                avail = min(bcap, opp_vol - rem_q)
                                rem_q = 0
                            else:
                                rem_q -= opp_vol
                        take = _affordable(min(cur, avail), lim_px)
                        if take > 0:
                            pass_sh += take
                            pass_cost += take * lim_px
                            cur -= take
                            if first_fill_ms is None:
                                first_fill_ms = bms + b_ms
                            last_fill_ms = bms + b_ms

            # A resting order can fill *inside* the stop bucket. Protect all filled
            # shares at its close before any cancellation or escalation decision.
            qb = quote_series.get(bms)
            if _stop_at_close(bms, qb, tb):
                return cur
            if cur <= 0 or (is_optimistic and pass_sh):
                working_end_ms = last_fill_ms
                return cur
            if not is_optimistic:
                if cfg.enable_causal_ofi_cancel and qb is not None:
                    al_ofi = direction * qb.cks_ofi
                    al_imb = direction * ((tb.uptick_vol - tb.downtick_vol) if tb is not None else 0)
                    if al_ofi < 0 and al_imb < 0:
                        ofi_canceled = True
                        abort_ms = bms + b_ms
                        working_end_ms = abort_ms
                        break

                if qb is None or not qb.is_valid_last() or qb.opp_displayed_size(direction) <= 0:
                    if cfg.require_live_quote_each_bucket or (bms - last_valid_quote_ms) > cfg.max_quote_age_ms:
                        quote_disappeared = True
                        abort_ms = bms + b_ms
                        working_end_ms = abort_ms
                        break
                else:
                    last_valid_quote_ms = bms
                    if cfg.adverse_abort_bps is not None:
                        adv_drift = direction * (qb.last_mid() - mid_arr) / mid_arr * BPS_SCALE
                        if adv_drift > cfg.adverse_abort_bps + 1e-12:
                            adverse_aborted = True
                            abort_ms = bms + b_ms
                            working_end_ms = abort_ms
                            break

        if cur > 0 and allow_esc and not stop_invalidated:
            qe = quote_series.get(abort_ms - b_ms)
            if qe is not None and qe.is_valid_last():
                esp = qe.last_spread_bps()
                esz = qe.opp_displayed_size(direction)
                epx = qe.touch_price(direction) * (1.0 + direction * entry_slip)
                if esp <= cfg.max_spread_bps and esz > 0 and _entry_price_allowed(epx):
                    take = _affordable(min(cur, esz), epx)
                    if not take:
                        return cur
                    esc_sh += take
                    esc_cost += take * epx
                    cur -= take
                    if first_fill_ms is None:
                        first_fill_ms = abort_ms
                    last_fill_ms = abort_ms
            working_end_ms = abort_ms
        return cur

    if not (can_wait_quote and not qa_valid) and _stop_at_close(arr_ms, qa, None):
        return _empty_fill(target_shares, arr_close_ms, "STOP_BREACHED_AT_ARRIVAL")
    if mode == "IOC_1SHOT_TOUCH":
        assert touch_px is not None
        px = touch_px * (1.0 + direction * entry_slip)
        ioc_sh = _affordable(min(target_shares, disp_sz), px)
        ioc_cost = ioc_sh * px
        first_fill_ms = arr_close_ms if ioc_sh else None
        last_fill_ms = arr_close_ms
        working_end_ms = arr_close_ms
    elif mode in ("IOC_MULTISLICE_3B", "IOC_MULTISLICE_12B"):
        rem = target_shares
        for bms in range(arr_ms, deadline_ms, b_ms):
            if rem <= 0:
                break
            working_end_ms = bms + b_ms
            qb = quote_series.get(bms)
            # The arrival bucket precedes the first IOC fill. Check stops at every close
            # when waiting on a missing/wide arrival quote (including trades), and after arrival otherwise.
            if (bms > arr_ms or can_wait_quote) and _stop_at_close(
                bms,
                qb,
                trade_series.get(bms) if (bms > arr_ms or (can_wait_quote and not qa_valid)) else None,
            ):
                break
            if qb is None or not qb.is_valid_last():
                continue
            q_sp = qb.last_spread_bps()
            if q_sp > cfg.max_spread_bps:
                continue
            sz = qb.opp_displayed_size(direction)
            if sz <= 0:
                continue
            q_touch = qb.touch_price(direction)
            px = q_touch * (1.0 + direction * entry_slip)
            if not _entry_price_allowed(px):
                continue
            if can_wait_quote and first_fill_ms is None:
                stop_dist_raw = direction * (q_touch - stop_price_usd)
                if (
                    q_touch <= 0.0
                    or stop_dist_raw <= 0.0
                    or (stop_dist_raw / q_touch * BPS_SCALE) < cfg.min_effective_stop_bps
                ):
                    continue
            take = _affordable(min(rem, sz), px)
            if not take:
                continue
            if touch_px is None:
                touch_px = q_touch
                sp_bps = q_sp
            ioc_sh += take
            ioc_cost += take * px
            rem -= take
            if first_fill_ms is None:
                first_fill_ms = bms + b_ms
            last_fill_ms = bms + b_ms
    elif mode in (
        "PASSIVE_JOIN_FIFO",
        "PASSIVE_PENNY_IMPROVE",
        "PASSIVE_MID_STRICT",
        "PASSIVE_RETRACE_5BP",
        "OPTIMISTIC_TOUCH_NO_QUEUE",
    ):
        assert qa is not None
        lim, q_ahead = _compute_passive_limit_and_queue(mode, direction, qa, cfg)
        if _entry_price_allowed(lim):
            _run_passive_leg(target_shares, lim, q_ahead, allow_esc=False)
    elif mode == "PASSIVE_JOIN_ESC_IOC":
        assert qa is not None
        lim, q_ahead = _compute_passive_limit_and_queue(mode, direction, qa, cfg)
        if _entry_price_allowed(lim):
            _run_passive_leg(target_shares, lim, q_ahead, allow_esc=True)
    elif mode in (
        "HYBRID_IOC1_PASS_JOIN",
        "HYBRID_IOC1_PASS_PENNY",
        "HYBRID_IOC1_PASS_MID",
        "HYBRID_IOC1_PASS_MID_ESC",
    ):
        assert qa is not None and touch_px is not None
        px = touch_px * (1.0 + direction * entry_slip)
        ioc_sh = _affordable(min(target_shares, disp_sz), px) if _entry_price_allowed(px) else 0
        ioc_cost = ioc_sh * px
        first_fill_ms = arr_close_ms if ioc_sh else None
        last_fill_ms = arr_close_ms
        working_end_ms = arr_close_ms
        rem = target_shares - ioc_sh
        if rem > 0:
            lim, q_ahead = _compute_passive_limit_and_queue(mode, direction, qa, cfg)
            if _entry_price_allowed(lim):
                _run_passive_leg(rem, lim, q_ahead, allow_esc=(mode == "HYBRID_IOC1_PASS_MID_ESC"))
    else:
        raise ValueError(f"Unsupported PassiveExecutionMode: {mode!r}")

    filled_sh = ioc_sh + pass_sh + esc_sh
    avg_px = (ioc_cost + pass_cost + esc_cost) / filled_sh if filled_sh > 0 else None
    pi_bps = (
        direction * (touch_px - avg_px) / touch_px * BPS_SCALE
        if avg_px is not None and touch_px is not None and touch_px > 0.0
        else None
    )
    eff_first_fill_ms = first_fill_ms if first_fill_ms is not None else last_fill_ms
    rej_reason: str | None = None
    if can_wait_quote and filled_sh == 0 and not qa_valid:
        rej_reason = "STOP_BREACHED_WAITING_QUOTE" if stop_invalidated else "NO_VALID_QUOTE_IN_WINDOW"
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
        first_fill_ms=eff_first_fill_ms,
        last_fill_ms=last_fill_ms,
        working_end_ms=working_end_ms,
        arrival_rejected_reason=rej_reason,
        quote_disappeared=quote_disappeared,
        stop_invalidated_while_waiting=stop_invalidated,
        ofi_canceled=ofi_canceled,
        adverse_aborted=adverse_aborted,
        price_improvement_vs_touch_bps=pi_bps,
        working_stop_price=working_stop_price,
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
    *,
    position_shares: int = 1,
    quotes: Mapping[int, QuoteBar] | None = None,
    trades: Mapping[int, TradeBar] | None = None,
    bucket_ms: int = DEFAULT_BUCKET_5S_MS,
    fill: PassiveFillResult | None = None,
) -> tuple[float, int, bool, str]:
    """Return exit price, observation time in epoch ms, stop flag and reason."""
    if fill_px <= 0.0:
        raise IncompleteExitError(f"Invalid fill price for {proposal.symbol} on {session_date}")
    d_sign = proposal.direction
    exit_slip = exit_slip_bps / BPS_SCALE
    if fill is not None and fill.working_stop_price is not None:
        return fill.working_stop_price * (1.0 - d_sign * exit_slip), fill.working_end_ms, True, "STOP_WORKING"

    # Entry execution monitored every bucket from the first fill through the
    # final slice. Bridge the last partial minute before using complete OHLC.
    open_ms = _session_open_epoch_ms(session_date)
    start_m = max(math.ceil((last_fill_ms - open_ms) / 60_000), proposal.entry_minute)
    for ms in range(last_fill_ms, open_ms + start_m * 60_000, bucket_ms):
        price = _bucket_stop_price(
            d_sign, proposal.stop_price_usd, quotes.get(ms) if quotes else None, trades.get(ms) if trades else None
        )
        if price is not None:
            return price * (1.0 - d_sign * exit_slip), ms + bucket_ms, True, "STOP_INTRAMINUTE"
    if not bars:
        raise IncompleteExitError(f"Missing bars for {proposal.symbol} on {session_date}")
    uncapped_runner = (
        env.early_inflection_setup_noul_ceiling is not None
        and proposal.setup_noul < env.early_inflection_setup_noul_ceiling
    )
    if uncapped_runner:
        ext_tgt: float | None = None
    else:
        tgt_dist = abs(proposal.target_price_usd - proposal.entry_proxy_usd) * env.target_extension_multiplier
        ext_tgt = _quantize_penny(
            proposal.entry_proxy_usd + d_sign * tgt_dist,
            "DOWN" if d_sign == 1 else "UP",
            TICK_USD,
        )

    flatten_m = min(env.flatten_minute, session_close_minute - 5)
    hold_45m_be20 = env.exit_horizon == "v53_45m_be20"
    end_m = min(start_m + env.be_max_holding_minutes, flatten_m) if hold_45m_be20 else flatten_m
    cur_stop = proposal.stop_price_usd
    ratcheted = False
    flip_due = False

    for m in range(start_m, end_m + 1):
        b = bars.get(m)
        observed_ms = open_ms + (m + 1) * 60_000
        if b is None or b.volume <= 0.0:
            continue
        if (d_sign == 1 and b.open <= cur_stop) or (d_sign == -1 and b.open >= cur_stop):
            px = b.open * (1.0 - d_sign * exit_slip)
            return px, observed_ms, True, ("BE_STOP_GAP" if ratcheted else "STOP_GAP")
        if m == end_m or flip_due:
            px = b.open * (1.0 - d_sign * exit_slip)
            return px, observed_ms, False, ("REGIME_FLIP" if flip_due and m < end_m else "TIME")
        if (d_sign == 1 and b.low <= cur_stop) or (d_sign == -1 and b.high >= cur_stop):
            px = cur_stop * (1.0 - d_sign * exit_slip)
            return px, observed_ms, True, ("BE_STOP" if ratcheted else "STOP")
        if ext_tgt is not None:
            if env.target_require_strict_through:
                hit_tgt = (
                    (d_sign == 1 and b.high > ext_tgt + 1e-9) or (d_sign == -1 and b.low < ext_tgt - 1e-9)
                ) and math.floor(b.volume * env.exit_bar_participation_cap) >= position_shares
            else:
                hit_tgt = (d_sign == 1 and b.high >= ext_tgt) or (d_sign == -1 and b.low <= ext_tgt)
            if hit_tgt:
                px = ext_tgt * (1.0 - d_sign * exit_slip)
                return px, observed_ms, False, "TARGET"
        if hold_45m_be20 and not ratcheted:
            fav_bps = d_sign * ((b.high if d_sign == 1 else b.low) - fill_px) / fill_px * BPS_SCALE
            if fav_bps >= env.be_trigger_bps:
                ratcheted = True
                cur_stop = fill_px * (1.0 + d_sign * env.be_buffer_bps / BPS_SCALE)
        if env.use_breadth_flip_exit and breadth_map is not None:
            bs_m = breadth_map.get((session_date, m))
            if bs_m is not None and bs_m.sufficient and (bs_m.aligned_bps(d_sign) or 0) < 2_500:
                flip_due = True

    raise IncompleteExitError(f"Incomplete exit for {proposal.symbol} on {session_date} from m={start_m} to {end_m}")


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
    nf = nu = incomplete = 0

    for session_date, p, ev_ms in items:
        arr_ms = compute_arrival_bucket_ms(ev_ms, latency_ms=cfg.latency_ms, bucket_ms=cfg.bucket_ms)
        q_d = quotes_by_sym_date.get((p.symbol, session_date), {})
        t_d = trades_by_sym_date.get((p.symbol, session_date), {})
        qa = q_d.get(arr_ms)
        if qa is None or not qa.is_valid_last():
            miss_arr += 1
            continue
        valid_arr += 1
        mid_arr = qa.last_mid()
        sp_bps = qa.last_spread_bps()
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
        arr_close_ms = arr_ms + cfg.bucket_ms
        can_wait_quote = cfg.wait_for_tight_quote and cfg.mode in ("IOC_MULTISLICE_3B", "IOC_MULTISLICE_12B")
        enforce_target_guard = cfg.reject_entry_past_target or can_wait_quote
        fill = simulate_entry_execution(
            d_sign,
            probe_shares,
            p.stop_price_usd,
            arr_ms,
            q_d,
            t_d,
            cfg,
            entry_proxy_usd=p.entry_proxy_usd,
            target_price_usd=p.target_price_usd if enforce_target_guard else None,
        )
        q_dis_wait += int(fill.quote_disappeared)
        if fill.filled_shares > 0:
            nf += 1
        else:
            nu += 1
        try:
            ex_t = _simulate_1m_exit(
                p,
                touch_px,
                arr_close_ms,
                bars,
                session_date,
                sess_close,
                eff_env,
                cfg.exit_slip_bps,
                None,
                position_shares=probe_shares,
                quotes=q_d,
                trades=t_d,
                bucket_ms=cfg.bucket_ms,
            )
            ex_v = _simulate_1m_exit(
                p,
                vwap_px,
                arr_close_ms,
                bars,
                session_date,
                sess_close,
                eff_env,
                cfg.exit_slip_bps,
                None,
                position_shares=probe_shares,
                quotes=q_d,
                trades=t_d,
                bucket_ms=cfg.bucket_ms,
            )
        except IncompleteExitError:
            if eff_env.incomplete_exit_policy == "raise":
                raise
            incomplete += 1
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
                    px = qb2.last_mid()
            if px is not None:
                drifts[h].append(d_sign * (px - mid_arr) / mid_arr * BPS_SCALE)

        if fill.filled_shares > 0 and fill.avg_fill_price is not None:
            try:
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
                    position_shares=fill.filled_shares,
                    quotes=q_d,
                    trades=t_d,
                    bucket_ms=cfg.bucket_ms,
                    fill=fill,
                )
            except IncompleteExitError:
                if eff_env.incomplete_exit_policy == "raise":
                    raise
                incomplete += 1
                continue
            p_ret = d_sign * (ex_p[0] - fill.avg_fill_price) / fill.avg_fill_price * BPS_SCALE
            filled_pass_rets.append(p_ret)
            filled_aggr_rets.append(aggr_t_ret)
            pi_touch_list.append(d_sign * (touch_px - fill.avg_fill_price) / touch_px * BPS_SCALE)
            pi_vwap_list.append(d_sign * (vwap_px - fill.avg_fill_price) / vwap_px * BPS_SCALE)
        else:
            unfilled_aggr_rets.append(aggr_t_ret)

    nt = nf + nu
    fill_rate = nf / nt if nt > 0 else 0.0
    f_aggr = float(np.mean(filled_aggr_rets)) if filled_aggr_rets else None
    u_aggr = float(np.mean(unfilled_aggr_rets)) if unfilled_aggr_rets else None
    adv_sel = (f_aggr - u_aggr) if (f_aggr is not None and u_aggr is not None) else None
    missed_cost = ((1.0 - fill_rate) * u_aggr) if u_aggr is not None else None
    return AdverseSelectionMetrics(
        cohort=cohort_name,
        mode=cfg.mode,
        resolution=resolution,
        wait_secs=cfg.followup_ms // 1_000,
        total_proposals=len(items),
        valid_arrival_quotes=valid_arr,
        quote_disappeared_arrival=miss_arr,
        evaluated_count=nt,
        filled_count=nf,
        unfilled_count=nu,
        incomplete_exits=incomplete,
        fill_rate=fill_rate,
        quote_disappeared_during_wait=q_dis_wait,
        aggressive_touch_mean_bps=float(np.mean(aggr_t_rets)) if aggr_t_rets else None,
        aggressive_vwap_mean_bps=float(np.mean(aggr_v_rets)) if aggr_v_rets else None,
        unconditional_passive_bps=(sum(filled_pass_rets) / nt) if nt and not incomplete else None,
        filled_passive_mean_bps=float(np.mean(filled_pass_rets)) if filled_pass_rets else None,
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
        if arr_ms not in qd or not qd[arr_ms].is_valid_last():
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


@dataclass(frozen=True)
class WorkingOrderReservation:
    """Slot, risk, and funding reservation held while a committed entry order is working."""

    symbol: str
    cluster: str
    direction: int
    reserved_notional_usd: float
    reserved_risk_usd: float
    working_end_ms: int
    filled_trade: PortfolioTrade | None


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
    request_counts_by_date: Mapping[str, int] | None = None,
    max_entry_drift_bps: float | None = None,
) -> PortfolioReplaySummary:
    """Strictly causal portfolio replay with working-order reservations over all eligible dates."""
    eff_max_drift = max_entry_drift_bps if max_entry_drift_bps is not None else cfg.max_entry_drift_bps
    if eff_max_drift is not None and (not math.isfinite(eff_max_drift) or eff_max_drift < 0.0):
        raise ValueError("max_entry_drift_bps must be a finite non-negative number when set")
    if env.request_cost_usd > 0.0:
        if request_counts_by_date is None:
            raise ValueError("request_counts_by_date is required when env.request_cost_usd > 0")
        missing_dates = [d for d in dates if d not in request_counts_by_date]
        if missing_dates:
            raise ValueError(
                f"request_counts_by_date missing {len(missing_dates)} session date(s) "
                f"(first: {missing_dates[0]!r}) with env.request_cost_usd={env.request_cost_usd}"
            )
        for d in dates:
            cnt = request_counts_by_date[d]
            if isinstance(cnt, bool) or not isinstance(cnt, int) or cnt < 0:
                raise ValueError(f"request_counts_by_date[{d!r}] must be a non-negative integer, got {cnt!r}")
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
        req_cost = (
            request_counts_by_date[d] * env.request_cost_usd
            if (env.request_cost_usd > 0.0 and request_counts_by_date is not None)
            else 0.0
        )
        day_candidates = sorted(
            admitted_by_date.get(d, ()),
            key=lambda x: (x[0], -(x[1].composite_rank or 0.0), x[1].symbol, x[1].proposal_id),
        )
        if side_filter is not None:
            day_candidates = [x for x in day_candidates if x[1].direction == side_filter]
        if not day_candidates:
            n_idle_dates += 1
            daily_pnls.append(-req_cost)
            continue

        sess_close = close_minutes.get(d, 390)
        open_ms = _session_open_epoch_ms(d)
        realized = 0.0
        realized_losses = 0.0
        open_positions: list[PortfolioTrade] = []
        working_orders: list[WorkingOrderReservation] = []
        cooldown_until_ms: dict[str, int] = {}
        halted = False

        def _settle_up_to(
            now_ms: int,
            _open: list[PortfolioTrade] = open_positions,
            _working: list[WorkingOrderReservation] = working_orders,
            _cooldown: dict[str, int] = cooldown_until_ms,
        ) -> None:
            nonlocal realized, realized_losses, halted
            still_working: list[WorkingOrderReservation] = []
            for w in _working:
                if w.working_end_ms <= now_ms:
                    if w.filled_trade is not None:
                        _open.append(w.filled_trade)
                else:
                    still_working.append(w)
            _working[:] = still_working

            still_open: list[PortfolioTrade] = []
            for pos in _open:
                if pos.exit_ms <= now_ms:
                    realized += pos.net_pnl_usd
                    if pos.net_pnl_usd < 0.0:
                        realized_losses += pos.net_pnl_usd
                    trades.append(pos)
                    if pos.is_stop:
                        cd_ms = round(env.post_stop_cooldown_minutes * 60_000)
                        _cooldown[pos.symbol] = max(_cooldown.get(pos.symbol, 0), pos.exit_ms + cd_ms)
                else:
                    still_open.append(pos)
            _open[:] = still_open
            if realized <= -halt_usd:
                halted = True

        # Quote observations precede decisions at the same millisecond. Before
        # observation only the completed receipt may reserve capacity.
        pending: dict[int, tuple[int, WorkingOrderReservation]] = {}
        events: list[tuple[int, bool, int]] = []
        for i, (ev_ms, _, mult) in enumerate(day_candidates):
            if math.isfinite(mult) and mult > 0.0:
                arr_ms = compute_arrival_bucket_ms(ev_ms, latency_ms=cfg.latency_ms, bucket_ms=cfg.bucket_ms)
                events.append((ev_ms, True, i))
                events.append((arr_ms + cfg.bucket_ms, False, i))

        for now_ms, is_decision, i in sorted(events):
            ev_ms, p, mult = day_candidates[i]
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
            can_wait_quote = cfg.wait_for_tight_quote and cfg.mode in ("IOC_MULTISLICE_3B", "IOC_MULTISLICE_12B")
            enforce_target_guard = cfg.reject_entry_past_target or can_wait_quote
            keep_decision_res = False
            if is_decision:
                if env.min_plan_target_bps > 0.0 and (
                    not math.isfinite(p.target_bps) or p.target_bps < env.min_plan_target_bps - 1e-12
                ):
                    continue
                touch_px = p.entry_proxy_usd
            else:
                arr_ms = now_ms - cfg.bucket_ms
                q_d = quotes_by_sym_date.get((p.symbol, d), {})
                t_d = trades_by_sym_date.get((p.symbol, d), {})
                qa = q_d.get(arr_ms)
                qa_valid = (
                    qa is not None
                    and qa.is_valid_last()
                    and qa.last_spread_bps() <= cfg.max_spread_bps
                    and (cfg.mode == "OPTIMISTIC_TOUCH_NO_QUEUE" or qa.opp_displayed_size(d_sign) > 0)
                )
                if qa_valid and qa is not None:
                    q_touch_arr = qa.touch_price(d_sign)
                    arr_guard_px = (
                        q_touch_arr * (1.0 + d_sign * (cfg.extra_aggressive_slip_bps / BPS_SCALE))
                        if cfg.mode in ("IOC_1SHOT_TOUCH", "IOC_MULTISLICE_3B", "IOC_MULTISLICE_12B")
                        else q_touch_arr
                    )
                    if eff_max_drift is not None and (
                        p.entry_proxy_usd <= 0.0
                        or (d_sign * (arr_guard_px - p.entry_proxy_usd) / p.entry_proxy_usd * BPS_SCALE)
                        > eff_max_drift + 1e-12
                    ):
                        qa_valid = False
                    if enforce_target_guard and d_sign * (p.target_price_usd - arr_guard_px) <= 0.0:
                        qa_valid = False
                if qa_valid and qa is not None:
                    touch_px = qa.touch_price(d_sign)
                elif not can_wait_quote:
                    continue
                else:
                    if _bucket_stop_price(d_sign, p.stop_price_usd, qa, t_d.get(arr_ms)) is not None:
                        continue
                    assert prior is not None
                    keep_decision_res = True
                    touch_px = p.entry_proxy_usd
            stop_dist = d_sign * (touch_px - p.stop_price_usd)
            if touch_px <= 0.0 or stop_dist <= 0.0 or (stop_dist / touch_px * BPS_SCALE) < env.min_effective_stop_bps:
                continue

            cur_gross = sum(pos.notional_usd for pos in open_positions) + sum(w.reserved_notional_usd for w in reserved)
            cur_net = sum(pos.direction * pos.notional_usd for pos in open_positions)
            if d_sign == 1:
                # Worst-case directional net: working longs consume room; working shorts do NOT free room.
                net_bound = cur_net + sum(w.reserved_notional_usd for w in reserved if w.direction == 1)
                net_room = max(0.0, max_net - net_bound)
            else:
                net_bound = cur_net - sum(w.reserved_notional_usd for w in reserved if w.direction == -1)
                net_room = max(0.0, max_net + net_bound)
            cur_risk = sum(pos.risk_usd for pos in open_positions) + sum(w.reserved_risk_usd for w in reserved)
            gross_room = max(0.0, max_gross - cur_gross)
            risk_room = max(0.0, eq0 * (max_open_risk_bps / BPS_SCALE) - cur_risk)
            used_cap = sum(
                pos.notional_usd * (1.0 if pos.direction == 1 else env.short_collateral_ratio) for pos in open_positions
            ) + sum(
                w.reserved_notional_usd * (1.0 if w.direction == 1 else env.short_collateral_ratio) for w in reserved
            )
            eff_realized = realized if env.allow_intraday_profit_reuse else realized_losses
            cap_base = (eq0 + eff_realized) * (bp_mult if bp_mult is not None else 1.0)
            fund_room = max(0.0, cap_base - used_cap) / (1.0 if d_sign == 1 else env.short_collateral_ratio)

            notional_cap = min(gross_room, net_room, max_sym, fund_room)
            vol_cap_sh = math.floor(p.prior_bar_volume * env.prior_1m_participation_cap)
            if notional_cap <= 0.0 or risk_room <= 0.0 or vol_cap_sh <= 0:
                continue

            eff_mult = 1.0 if env.normalize_positive_risk_multiplier else mult
            risk_budget_usd = min(risk_room, eq0 * (risk_budget_bps / BPS_SCALE) * eff_mult)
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
                tgt_sh = min(tgt_sh, prior[0])
                reserved_notional = min(prior[1].reserved_notional_usd, notional_cap, touch_px * tgt_sh)
                reserved_risk = min(prior[1].reserved_risk_usd, risk_room, stop_dist * tgt_sh)
                if tgt_sh <= 0 or reserved_notional <= 0.0 or reserved_risk <= 0.0:
                    continue
            else:
                tgt_sh = min(tgt_sh, prior[0])
                reserved_notional = touch_px * tgt_sh
                reserved_risk = stop_dist * tgt_sh
            fill_attempts += 1
            tgt_sh_total += tgt_sh
            entry_cfg = replace(cfg, min_effective_stop_bps=env.min_effective_stop_bps) if can_wait_quote else cfg
            fill = simulate_entry_execution(
                d_sign,
                tgt_sh,
                p.stop_price_usd,
                arr_ms,
                q_d,
                t_d,
                entry_cfg,
                reserved_notional_usd=reserved_notional,
                reserved_risk_usd=reserved_risk,
                entry_proxy_usd=p.entry_proxy_usd,
                max_entry_drift_bps=eff_max_drift,
                target_price_usd=p.target_price_usd if enforce_target_guard else None,
            )
            if fill.quote_disappeared:
                q_dis_count += 1
            if fill.stop_invalidated_while_waiting:
                stop_inv_count += 1
            if fill.ofi_canceled:
                ofi_c_count += 1
            if fill.adverse_aborted:
                adv_ab_count += 1

            filled_trade: PortfolioTrade | None = None
            release_ms = fill.working_end_ms
            if fill.filled_shares > 0 and fill.avg_fill_price is not None:
                avg_px = fill.avg_fill_price
                bars = rth_bars.get((p.symbol, d))
                try:
                    exit_px, exit_ms, is_stop, exit_reason = _simulate_1m_exit(
                        p,
                        avg_px,
                        fill.last_fill_ms,
                        bars,
                        d,
                        sess_close,
                        env,
                        cfg.exit_slip_bps,
                        breadth_map,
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
                    # Unpriced positions still occupy a slot and collateral through session end.
                    release_ms = open_ms + sess_close * 60_000
                else:
                    sh = fill.filled_shares
                    gross_pnl = d_sign * (exit_px - avg_px) * sh
                    fees = calculate_effective_regulatory_fees(sh, avg_px * sh, exit_px * sh, d_sign, d)
                    borrow = (
                        avg_px * sh * (env.borrow_bps_per_short_entry / BPS_SCALE)
                        if (d_sign == -1 and env.borrow_bps_per_short_entry > 0.0)
                        else 0.0
                    )
                    net_pnl = gross_pnl - fees - borrow
                    ref_touch = fill.arrival_touch_price if fill.arrival_touch_price is not None else touch_px

                    ioc_leg = (
                        d_sign * (exit_px - fill.ioc_cost / fill.ioc_shares) * fill.ioc_shares
                        if fill.ioc_shares > 0
                        else 0.0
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
                    total_pi_usd += d_sign * (ref_touch - avg_px) * sh

                    filled_trade = PortfolioTrade(
                        session_date=d,
                        symbol=p.symbol,
                        cluster=p.cluster,
                        direction=d_sign,
                        shares=sh,
                        ioc_shares=fill.ioc_shares,
                        passive_shares=fill.passive_shares,
                        escalated_shares=fill.escalated_shares,
                        entry_ms=fill.first_fill_ms,
                        exit_ms=exit_ms,
                        avg_entry_price=avg_px,
                        exit_price=exit_px,
                        arrival_touch_price=ref_touch,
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

            # Zero fills also reserve capacity throughout their working interval.
            working_orders.append(
                WorkingOrderReservation(
                    symbol=p.symbol,
                    cluster=p.cluster,
                    direction=d_sign,
                    reserved_notional_usd=reserved_notional,
                    reserved_risk_usd=reserved_risk,
                    working_end_ms=release_ms,
                    filled_trade=filled_trade,
                )
            )

        for w in working_orders:
            if w.filled_trade is not None:
                open_positions.append(w.filled_trade)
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
        wait_secs=cfg.followup_ms // 1_000,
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
            cutoff_ms = arr_ms + cfg_check.bucket_ms + cfg_check.wait_secs * 1_000
            q_d = quotes_by_sym_date.get((p.symbol, d), {})
            t_d = trades_by_sym_date.get((p.symbol, d), {})
            if arr_ms not in q_d:
                continue
            perturbed_checked += 1
            base_res = simulate_entry_execution(p.direction, 200, p.stop_price_usd, arr_ms, q_d, t_d, cfg_check)
            q_mut = {
                ms: (
                    replace(
                        qb,
                        first_bid=999_999.0,
                        first_ask=1_000_000.0,
                        last_bid=999_999.0,
                        last_ask=1_000_000.0,
                        cks_ofi=-999_999,
                    )
                    if ms >= cutoff_ms
                    else qb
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

    # 1b) Portfolio-level future-perturbation test: verify a future resting fill/nonfill at +50s
    #     cannot free an earlier slot/funding reservation for a concurrent candidate #2.
    port_causality_checked = 0
    port_causality_mismatches = 0
    port_cfg = PassiveEntryConfig(mode="PASSIVE_JOIN_FIFO", wait_secs=60)
    port_env = replace(env, max_concurrent_positions=1)
    for d in dates:
        cands = sorted(
            admitted_by_date.get(d, ()),
            key=lambda x: (x[0], -(x[1].composite_rank or 0.0), x[1].symbol, x[1].proposal_id),
        )
        if not cands:
            continue
        ev0, p0, _mult0 = cands[0]
        arr0 = compute_arrival_bucket_ms(ev0, bucket_ms=port_cfg.bucket_ms)
        q0_d = quotes_by_sym_date.get((p0.symbol, d), {})
        qa0 = q0_d.get(arr0)
        if qa0 is None or not qa0.is_valid_last() or qa0.last_spread_bps() > port_cfg.max_spread_bps:
            continue
        if qa0.opp_displayed_size(p0.direction) <= 0:
            continue
        # Synthesize a second candidate arriving 15s later (inside p0's 60s wait window).
        ev1 = ev0 + 15_000
        arr1 = compute_arrival_bucket_ms(ev1, bucket_ms=port_cfg.bucket_ms)
        p1 = replace(
            p0,
            proposal_id=f"{p0.proposal_id}__probe_c2",
            symbol="ZZPROBE" if p0.symbol != "ZZPROBE" else "YYPROBE",
        )
        q_pair = {
            (p0.symbol, d): {
                arr0 + k * port_cfg.bucket_ms: QuoteBar(
                    arr0 + k * port_cfg.bucket_ms,
                    qa0.last_bid,
                    qa0.last_ask,
                    qa0.last_bid,
                    qa0.last_ask,
                    max(100, qa0.last_bid_size),
                    max(100, qa0.last_ask_size),
                    qa0.last_spread_bps(),
                    0,
                )
                for k in range(14)
            },
            (p1.symbol, d): {
                arr1: QuoteBar(
                    arr1,
                    qa0.last_bid,
                    qa0.last_ask,
                    qa0.last_bid,
                    qa0.last_ask,
                    1_000,
                    1_000,
                    qa0.last_spread_bps(),
                    0,
                )
            },
        }
        t_base = {(p0.symbol, d): {}, (p1.symbol, d): {}}
        t_future = {
            (p0.symbol, d): {
                arr0 + 55_000: TradeBar(
                    arr0 + 55_000,
                    qa0.last_bid,
                    qa0.last_ask,
                    0.01 if p0.direction == 1 else qa0.last_bid,
                    qa0.last_bid if p0.direction == 1 else 999_999.0,
                    10_000,
                    qa0.last_mid(),
                    10_000 if p0.direction == -1 else 0,
                    10_000 if p0.direction == 1 else 0,
                )
            },
            (p1.symbol, d): {},
        }
        b_pair = {
            (p0.symbol, d): rth_bars.get((p0.symbol, d), {}),
            (p1.symbol, d): rth_bars.get((p0.symbol, d), {}),
        }
        cand_pair = {d: [(ev0, p0, 1.0), (ev1, p1, 1.0)]}
        try:
            s_nf = replay_passive_queue_portfolio(
                "pc_nf", [d], cand_pair, q_pair, t_base, b_pair, close_minutes, breadth_map, port_cfg, port_env
            )
            s_fl = replay_passive_queue_portfolio(
                "pc_fl", [d], cand_pair, q_pair, t_future, b_pair, close_minutes, breadth_map, port_cfg, port_env
            )
        except IncompleteExitError:
            continue
        port_causality_checked += 1
        # Candidate #2 must be blocked in BOTH worlds (attempts == 1).
        if s_nf.fill_attempts != 1 or s_fl.fill_attempts != 1 or s_nf.filled_orders != 0:
            port_causality_mismatches += 1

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

    # 4) Latency stress (+0s, +5s, +10s) including matched 60s IOC_MULTISLICE_12B.
    latency_stress: list[dict[str, Any]] = []
    for lat_ms in (0, 5_000, 10_000):
        for mode in (
            "IOC_1SHOT_TOUCH",
            "IOC_MULTISLICE_3B",
            "IOC_MULTISLICE_12B",
            "PASSIVE_JOIN_FIFO",
            "HYBRID_IOC1_PASS_MID",
            "HYBRID_IOC1_PASS_PENNY",
        ):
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
            "IOC_MULTISLICE_12B",
            "PASSIVE_JOIN_FIFO",
            "PASSIVE_PENNY_IMPROVE",
            "HYBRID_IOC1_PASS_MID",
            "HYBRID_IOC1_PASS_PENNY",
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

    # 6) Adversarial execution stress battery.
    adv_scenarios: list[tuple[str, dict[str, Any], dict[str, Any]]] = [
        ("base_strict_target", {}, {}),
        ("touch_target_with_slip", {}, {"target_require_strict_through": False}),
        ("deplete_queue_on_through", {"deplete_queue_on_trade_through": True}, {}),
        ("max_part_0_10", {"max_bucket_participation": 0.10}, {}),
        ("max_part_0_05", {"max_bucket_participation": 0.05}, {}),
        ("extra_q250_mult2", {"extra_queue_shares": 250, "queue_multiplier": 2.0}, {}),
        ("slip_2_2", {"extra_aggressive_slip_bps": 2.0, "exit_slip_bps": 2.0}, {}),
        ("slip_3_3", {"extra_aggressive_slip_bps": 3.0, "exit_slip_bps": 3.0}, {}),
        ("slip_5_5", {"extra_aggressive_slip_bps": 5.0, "exit_slip_bps": 5.0}, {}),
        (
            "ALL_HARSH",
            {
                "deplete_queue_on_trade_through": True,
                "max_bucket_participation": 0.10,
                "extra_queue_shares": 100,
                "queue_multiplier": 2.0,
            },
            {"target_require_strict_through": True},
        ),
    ]
    adversarial_stress: list[dict[str, Any]] = []
    for s_name, cfg_kw, env_kw in adv_scenarios:
        s_env = replace(env, **env_kw) if env_kw else env
        arow: dict[str, Any] = {"scenario": s_name}
        for mode in (
            "IOC_1SHOT_TOUCH",
            "IOC_MULTISLICE_3B",
            "IOC_MULTISLICE_12B",
            "HYBRID_IOC1_PASS_JOIN",
            "HYBRID_IOC1_PASS_MID",
            "HYBRID_IOC1_PASS_PENNY",
        ):
            res = replay_passive_queue_portfolio(
                f"{mode}_{s_name}",
                dates,
                admitted_by_date,
                quotes_by_sym_date,
                trades_by_sym_date,
                rth_bars,
                close_minutes,
                breadth_map,
                PassiveEntryConfig(mode=mode, wait_secs=60, **cfg_kw),
                s_env,
            )
            arow[mode] = res.mean_daily_usd
        arow["deltaHybridMidVsIoc12"] = round(arow["HYBRID_IOC1_PASS_MID"] - arow["IOC_MULTISLICE_12B"], 4)
        arow["deltaHybridMidVsIoc3"] = round(arow["HYBRID_IOC1_PASS_MID"] - arow["IOC_MULTISLICE_3B"], 4)
        adversarial_stress.append(arow)

    return {
        "futureBucketPerturbationChecked": perturbed_checked,
        "futureBucketPerturbationMismatches": perturbed_mismatches,
        "futureBucketPerturbationPass": perturbed_mismatches == 0 and perturbed_checked > 0,
        "portfolioCausalityChecked": port_causality_checked,
        "portfolioCausalityMismatches": port_causality_mismatches,
        "portfolioCausalityPass": port_causality_mismatches == 0 and port_causality_checked > 0,
        "baselineFifoMeanDailyUsd": orig.mean_daily_usd,
        "invertedPlaceboIocMeanDailyUsd": inv_ioc.mean_daily_usd,
        "invertedPlaceboPassiveMeanDailyUsd": inv_pass.mean_daily_usd,
        "invertedPlaceboPass": inv_pass.mean_daily_usd <= 0.0,
        "queueStress": queue_stress,
        "queueMonotonicityPass": monotone_ok,
        "latencyStress": latency_stress,
        "costDiscountGrid": cost_stress,
        "adversarialStress": adversarial_stress,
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
    """Determine honest verdict: SHADOW_CHALLENGER_CANDIDATE only if passive beats ALL IOC refs cleanly."""
    reasons: list[str] = []
    ioc1 = summaries.get("IOC_1SHOT_TOUCH")
    ioc3 = summaries.get("IOC_MULTISLICE_3B")
    ioc12 = summaries.get("IOC_MULTISLICE_12B")
    if ioc1 is None or ioc3 is None or ioc12 is None:
        return "NO_PROMOTION", ["Missing IOC baseline summaries (require 1-shot, 3-bucket, and 12-bucket)"]

    candidates = [
        k
        for k in summaries
        if k not in ("IOC_1SHOT_TOUCH", "IOC_MULTISLICE_3B", "IOC_MULTISLICE_12B", "OPTIMISTIC_TOUCH_NO_QUEUE")
    ]
    best_beats_all: list[str] = []
    for k in candidates:
        s = summaries[k]
        p1 = paired.get(f"{k}_vs_IOC_1SHOT_TOUCH", {})
        p3 = paired.get(f"{k}_vs_IOC_MULTISLICE_3B", {})
        p12 = paired.get(f"{k}_vs_IOC_MULTISLICE_12B", {})
        if (
            s.incomplete_exits == 0
            and s.mean_daily_usd > ioc1.mean_daily_usd
            and s.mean_daily_usd > ioc3.mean_daily_usd
            and s.mean_daily_usd > ioc12.mean_daily_usd
            and p1.get("bootCi95LowUsd", -1.0) > 0.0
            and p3.get("bootCi95LowUsd", -1.0) > 0.0
            and p12.get("bootCi95LowUsd", -1.0) > 0.0
            and s.early_chop_daily_usd > 0.0
            and s.late_bull_daily_usd > 0.0
            and s.max_drawdown_usd <= ioc12.max_drawdown_usd
        ):
            best_beats_all.append(k)

    if best_beats_all:
        return "SHADOW_CHALLENGER_CANDIDATE", [f"Passive/hybrid arms beating all IOC baselines: {best_beats_all}"]

    for k in candidates:
        s = summaries[k]
        p12 = paired.get(f"{k}_vs_IOC_MULTISLICE_12B", {})
        if s.mean_daily_usd <= ioc12.mean_daily_usd:
            reasons.append(
                f"{k} (${s.mean_daily_usd:.2f}/d) trails matched 60s IOC_MULTISLICE_12B "
                f"(${ioc12.mean_daily_usd:.2f}/d) on honest 0bp touch"
            )
        elif p12.get("bootCi95LowUsd", -1.0) <= 0.0:
            reasons.append(
                f"{k} (${s.mean_daily_usd:.2f}/d) vs matched 60s IOC_MULTISLICE_12B "
                f"(${ioc12.mean_daily_usd:.2f}/d) has 95% CI spanning zero "
                f"([{p12.get('bootCi95LowUsd', 0.0):+.2f}, {p12.get('bootCi95HighUsd', 0.0):+.2f}])"
            )
        elif s.max_drawdown_usd > ioc12.max_drawdown_usd:
            reasons.append(
                f"{k} MaxDD (${s.max_drawdown_usd:.2f}) exceeds "
                f"IOC_MULTISLICE_12B MaxDD (${ioc12.max_drawdown_usd:.2f})"
            )
    return "NO_PROMOTION", reasons


def evaluate_undisplaced_matched_comparison(
    cohort_name: str,
    items: Sequence[tuple[str, JevProposalRecord, int]],
    quotes_by_sym_date: Mapping[tuple[str, str], Mapping[int, QuoteBar]],
    trades_by_sym_date: Mapping[tuple[str, str], Mapping[int, TradeBar]],
    rth_bars: Mapping[tuple[str, str], Mapping[int, MinuteBar]],
    close_minutes: Mapping[str, int],
    *,
    target_notional_usd: float = 50_000.0,
    exit_slip_bps: float = 2.0,
) -> list[dict[str, Any]]:
    """Compare execution modes on identical un-displaced proposals at fixed target notional."""
    eff_env = PortfolioEnvelopeConfig(incomplete_exit_policy="mark_incomplete")
    specs: list[tuple[str, PassiveEntryConfig]] = [
        ("IOC_1SHOT_TOUCH", PassiveEntryConfig(mode="IOC_1SHOT_TOUCH", exit_slip_bps=exit_slip_bps)),
        ("IOC_MULTISLICE_3B", PassiveEntryConfig(mode="IOC_MULTISLICE_3B", exit_slip_bps=exit_slip_bps)),
        ("IOC_MULTISLICE_12B", PassiveEntryConfig(mode="IOC_MULTISLICE_12B", exit_slip_bps=exit_slip_bps)),
        (
            "HYBRID_IOC1_PASS_PENNY_15S",
            PassiveEntryConfig(mode="HYBRID_IOC1_PASS_PENNY", wait_secs=15, exit_slip_bps=exit_slip_bps),
        ),
        (
            "HYBRID_IOC1_PASS_PENNY_60S",
            PassiveEntryConfig(mode="HYBRID_IOC1_PASS_PENNY", wait_secs=60, exit_slip_bps=exit_slip_bps),
        ),
        (
            "HYBRID_IOC1_PASS_MID_15S",
            PassiveEntryConfig(mode="HYBRID_IOC1_PASS_MID", wait_secs=15, exit_slip_bps=exit_slip_bps),
        ),
        (
            "HYBRID_IOC1_PASS_MID_60S",
            PassiveEntryConfig(mode="HYBRID_IOC1_PASS_MID", wait_secs=60, exit_slip_bps=exit_slip_bps),
        ),
        (
            "HYBRID_IOC1_PASS_JOIN_60S",
            PassiveEntryConfig(mode="HYBRID_IOC1_PASS_JOIN", wait_secs=60, exit_slip_bps=exit_slip_bps),
        ),
        (
            "HYBRID_IOC1_PASS_MID_ESC_30S",
            PassiveEntryConfig(mode="HYBRID_IOC1_PASS_MID_ESC", wait_secs=30, exit_slip_bps=exit_slip_bps),
        ),
        (
            "PASSIVE_PENNY_IMPROVE_60S",
            PassiveEntryConfig(mode="PASSIVE_PENNY_IMPROVE", wait_secs=60, exit_slip_bps=exit_slip_bps),
        ),
        (
            "PASSIVE_MID_STRICT_60S",
            PassiveEntryConfig(mode="PASSIVE_MID_STRICT", wait_secs=60, exit_slip_bps=exit_slip_bps),
        ),
        (
            "PASSIVE_JOIN_FIFO_60S",
            PassiveEntryConfig(mode="PASSIVE_JOIN_FIFO", wait_secs=60, exit_slip_bps=exit_slip_bps),
        ),
    ]
    rows: list[dict[str, Any]] = []
    for lbl, cfg in specs:
        pnls: list[float] = []
        shfs: list[float] = []
        pis: list[float] = []
        n_eval = 0
        n_filled = 0
        n_incomplete = 0
        for d, p, ev_ms in items:
            arr_ms = compute_arrival_bucket_ms(ev_ms, bucket_ms=cfg.bucket_ms)
            qd = quotes_by_sym_date.get((p.symbol, d), {})
            td = trades_by_sym_date.get((p.symbol, d), {})
            qa = qd.get(arr_ms)
            if qa is None or not qa.is_valid_last() or qa.last_spread_bps() > cfg.max_spread_bps:
                continue
            if qa.opp_displayed_size(p.direction) <= 0:
                continue
            touch_px = qa.touch_price(p.direction)
            tgt_sh = max(1, int(target_notional_usd // touch_px))
            fill = simulate_entry_execution(p.direction, tgt_sh, p.stop_price_usd, arr_ms, qd, td, cfg)
            n_eval += 1
            if fill.filled_shares > 0 and fill.avg_fill_price is not None:
                n_filled += 1
                shfs.append(fill.filled_shares / tgt_sh)
                pis.append(p.direction * (touch_px - fill.avg_fill_price) / touch_px * BPS_SCALE)
                try:
                    ex_px, _ex_ms, _is_st, _ex_r = _simulate_1m_exit(
                        p,
                        fill.avg_fill_price,
                        fill.last_fill_ms,
                        rth_bars.get((p.symbol, d)),
                        d,
                        close_minutes.get(d, 390),
                        eff_env,
                        exit_slip_bps,
                        None,
                        position_shares=fill.filled_shares,
                        quotes=qd,
                        trades=td,
                        bucket_ms=cfg.bucket_ms,
                        fill=fill,
                    )
                except IncompleteExitError:
                    n_incomplete += 1
                    continue
                fees = calculate_effective_regulatory_fees(
                    fill.filled_shares,
                    fill.avg_fill_price * fill.filled_shares,
                    ex_px * fill.filled_shares,
                    p.direction,
                    d,
                )
                pnls.append(p.direction * (ex_px - fill.avg_fill_price) * fill.filled_shares - fees)
            else:
                pnls.append(0.0)
                shfs.append(0.0)
        rows.append(
            {
                "cohort": cohort_name,
                "label": lbl,
                "evaluated": n_eval,
                "filled": n_filled,
                "incomplete": n_incomplete,
                "totalNetUsd": round(float(np.sum(pnls)), 2) if pnls else 0.0,
                "meanPerProposalUsd": round(float(np.mean(pnls)), 2) if pnls else 0.0,
                "meanShareFillRate": round(float(np.mean(shfs)), 4) if shfs else 0.0,
                "meanPriceImprovementBps": round(float(np.mean(pis)), 3) if pis else 0.0,
            }
        )
    return rows


def _summary_row_dict(s: PortfolioReplaySummary) -> dict[str, Any]:
    d = asdict(s)
    d.pop("daily_pnls", None)
    d.pop("dates", None)
    return d


def _render_proof_text(report: Mapping[str, Any]) -> str:
    def _bps(value: float | None) -> str:
        return f"{value:+.2f}bp" if value is not None else "unavailable"

    lines: list[str] = [
        "=== BAYN JEV WAVE 2: REPAIRED PASSIVE/HYBRID ENTRY, FIFO QUEUE & ADVERSE-SELECTION PROOF (v2) ===",
        f"Verdict: {report['verdict']}",
        (
            f"Capital: ${report['startingEquityUsd']:,.2f} (fixed) | "
            f"Eligible HFT dates: {report['hftDateCount']} (incl. {report['idleDates']})"
        ),
        (
            "Primary Baseline: Paired bucket-close quotes (0bp extra slip) + subsequent prints + "
            "2bp exit incl. targets (strict trade-through) + working-order reservations + Q4 2026 fees (TAF=$0)"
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
            f"| incomplete={m['incomplete_exits']} uncond={_bps(m['unconditional_passive_bps'])} "
            f"vs aggr={_bps(m['aggressive_touch_mean_bps'])} "
            f"| AdvSel={_bps(m['adverse_selection_bps'])} "
            f"(t={m['adverse_selection_welch_t'] or 0:+.2f}) "
            f"| PI_touch={m['price_improvement_vs_touch_bps'] or 0:+5.2f}bp "
            f"PI_vwap={m['price_improvement_vs_vwap_bps'] or 0:+5.2f}bp"
        )

    for env_key, title in (
        (
            "conservative_unchoked",
            "v56_all_cuts | CONSERVATIVE FUNDING (1x cash / 150% short) — Unchoked 1.5x Session Hold",
        ),
        ("v7_unchoked", "v56_all_cuts | V7_2.5X_CAPPED (4x Reg-T BP) — Unchoked 1.5x Session Hold"),
        ("conservative_45m_be20", "v56_all_cuts | CONSERVATIVE FUNDING — 45m BE20 Horizon"),
        ("v56_pre_ev_conservative_unchoked", "v56_pre_ev (wider) | CONSERVATIVE FUNDING — Unchoked 1.5x"),
        ("v56_pre_ev_v7_unchoked", "v56_pre_ev (wider) | V7_2.5X_CAPPED — Unchoked 1.5x"),
    ):
        if env_key not in report["portfolioTables"]:
            continue
        lines.extend(["", f"--- {title} ---"])
        for row in report["portfolioTables"][env_key]["summaries"]:
            pass_wr = (
                f"{row['passive_filled_win_rate'] * 100:.1f}%" if row["passive_filled_win_rate"] is not None else "n/a"
            )
            ioc_wr = f"{row['ioc_only_win_rate'] * 100:.1f}%" if row["ioc_only_win_rate"] is not None else "n/a"
            lines.append(
                f"  {row['label']:28s} | ${row['mean_daily_usd']:7.2f}/d | SR {row['sharpe']:+5.2f} "
                f"| DD ${row['max_drawdown_usd']:6.2f} | tr={row['n_trades']:3d} inc={row['incomplete_exits']} "
                f"| ordF={row['order_fill_rate'] * 100:5.1f}% shF={row['share_fill_rate'] * 100:5.1f}% "
                f"| passLeg=${row['passive_leg_daily_usd']:+6.2f}/d (WR {pass_wr} vs iocOnly {ioc_wr}) "
                f"| chop=${row['early_chop_daily_usd']:6.2f} bull=${row['late_bull_daily_usd']:6.2f}"
            )

    lines.extend(["", "--- Un-Displaced Matched-Proposal Comparison ($50k target notional, 0bp aggr / 2bp exit) ---"])
    for coh, rows in report["undisplacedMatched"].items():
        lines.append(f"  [{coh}]")
        for r in rows:
            lines.append(
                f"    {r['label']:28s} | eval={r['evaluated']:4d} fill={r['filled']:4d} inc={r['incomplete']} "
                f"| tot=${r['totalNetUsd']:+9.2f} mean=${r['meanPerProposalUsd']:+7.2f}/prop "
                f"| shF={r['meanShareFillRate'] * 100:5.1f}% PI={r['meanPriceImprovementBps']:+5.2f}bp"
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
                f"| incomplete={m['incomplete_exits']} uncond={_bps(m['unconditional_passive_bps'])} "
                f"vs aggr={_bps(m['aggressive_touch_mean_bps'])} "
                f"| AdvSel={_bps(m['adverse_selection_bps'])}"
            )

    cc = report["causalityAndControls"]
    lines.extend(
        [
            "",
            "--- Causality & Negative Controls ---",
            f"  Future-bucket perturbation: checked={cc['futureBucketPerturbationChecked']}, "
            f"mismatches={cc['futureBucketPerturbationMismatches']}, pass={cc['futureBucketPerturbationPass']}",
            f"  Portfolio reservation causality: checked={cc['portfolioCausalityChecked']}, "
            f"mismatches={cc['portfolioCausalityMismatches']}, pass={cc['portfolioCausalityPass']}",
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
            f"IOC12=${r['IOC_MULTISLICE_12B']:6.2f} | JOIN=${r['PASSIVE_JOIN_FIFO']:6.2f} | "
            f"PENNY=${r['PASSIVE_PENNY_IMPROVE']:6.2f} | HYB_MID=${r['HYBRID_IOC1_PASS_MID']:6.2f} | "
            f"HYB_PENNY=${r['HYBRID_IOC1_PASS_PENNY']:6.2f}"
        )

    lines.extend(["", "--- Adversarial Execution Stress (Conservative Unchoked) ---"])
    for r in cc["adversarialStress"]:
        lines.append(
            f"  {r['scenario']:26s} | IOC1=${r['IOC_1SHOT_TOUCH']:6.2f} IOC3=${r['IOC_MULTISLICE_3B']:6.2f} "
            f"IOC12=${r['IOC_MULTISLICE_12B']:6.2f} HYB_J=${r['HYBRID_IOC1_PASS_JOIN']:6.2f} "
            f"HYB_M=${r['HYBRID_IOC1_PASS_MID']:6.2f} HYB_P=${r['HYBRID_IOC1_PASS_PENNY']:6.2f} "
            f"| d(HM-I12)={r['deltaHybridMidVsIoc12']:+6.2f}"
        )

    lines.extend(["", "--- Verdict Reasons ---"])
    for r in report["verdictReasons"]:
        lines.append(f"  - {r}")
    return "\n".join(lines) + "\n"


def _build_portfolio_specs() -> list[tuple[str, PassiveEntryConfig]]:
    return [
        ("IOC_1SHOT_TOUCH", PassiveEntryConfig(mode="IOC_1SHOT_TOUCH")),
        ("IOC_MULTISLICE_3B", PassiveEntryConfig(mode="IOC_MULTISLICE_3B")),
        ("IOC_MULTISLICE_12B", PassiveEntryConfig(mode="IOC_MULTISLICE_12B")),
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
        ("HYBRID_IOC1_PASS_PENNY", PassiveEntryConfig(mode="HYBRID_IOC1_PASS_PENNY", wait_secs=60)),
        ("HYBRID_IOC1_PASS_MID", PassiveEntryConfig(mode="HYBRID_IOC1_PASS_MID", wait_secs=60)),
        ("HYBRID_IOC1_PASS_MID_ESC_30S", PassiveEntryConfig(mode="HYBRID_IOC1_PASS_MID_ESC", wait_secs=30)),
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
    pre_ev_by_date: dict[str, list[tuple[int, JevProposalRecord, float]]] = defaultdict(list)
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
                pre_ev_by_date[d].append((ev_ms, p, 1.0))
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

    # 1b) Un-displaced matched-proposal comparison ($50k target notional) across cohorts.
    undisplaced_matched: dict[str, list[dict[str, Any]]] = {
        coh: evaluate_undisplaced_matched_comparison(coh, cohorts[coh], q5, t5, rth_bars, close_mins)
        for coh in ("v56_all_cuts", "v56_pre_ev", "v54", "v53")
    }

    # 2) 1-second opening window evaluation (09:30-10:15 ET, 17 dates).
    open_1s = {
        "v53": evaluate_1s_open_window_cohort("v53", cohorts["v53"], q1, t1, rth_bars, close_mins),
        "v54": evaluate_1s_open_window_cohort("v54", cohorts["v54"], q1, t1, rth_bars, close_mins),
    }

    # 3) Matched portfolio replays across envelopes, exit horizons, and wider v56_pre_ev cohort.
    specs = _build_portfolio_specs()
    table_configs = (
        (
            "conservative_unchoked",
            admitted_by_date,
            PortfolioEnvelopeConfig(
                starting_equity_usd=starting_equity_usd,
                envelope="conservative_v6",
                exit_horizon="unchoked_1_5x_session",
            ),
        ),
        (
            "v7_unchoked",
            admitted_by_date,
            PortfolioEnvelopeConfig(
                starting_equity_usd=starting_equity_usd, envelope="v7_2_5x_capped", exit_horizon="unchoked_1_5x_session"
            ),
        ),
        (
            "conservative_45m_be20",
            admitted_by_date,
            PortfolioEnvelopeConfig(
                starting_equity_usd=starting_equity_usd, envelope="conservative_v6", exit_horizon="v53_45m_be20"
            ),
        ),
        (
            "v56_pre_ev_conservative_unchoked",
            pre_ev_by_date,
            PortfolioEnvelopeConfig(
                starting_equity_usd=starting_equity_usd,
                envelope="conservative_v6",
                exit_horizon="unchoked_1_5x_session",
            ),
        ),
        (
            "v56_pre_ev_v7_unchoked",
            pre_ev_by_date,
            PortfolioEnvelopeConfig(
                starting_equity_usd=starting_equity_usd, envelope="v7_2_5x_capped", exit_horizon="unchoked_1_5x_session"
            ),
        ),
    )
    portfolio_tables: dict[str, Any] = {}
    primary_summaries: dict[str, PortfolioReplaySummary] = {}
    primary_paired: dict[str, dict[str, Any]] = {}

    for t_key, cand_map, env in table_configs:
        s_map: dict[str, PortfolioReplaySummary] = {}
        for label, cfg in specs:
            s_map[label] = replay_passive_queue_portfolio(
                label, hft_dates, cand_map, q5, t5, rth_bars, close_mins, breadth_map, cfg, env
            )
        paired_map: dict[str, dict[str, Any]] = {}
        for label, _ in specs:
            if label in ("IOC_1SHOT_TOUCH", "IOC_MULTISLICE_3B", "IOC_MULTISLICE_12B"):
                continue
            paired_map[f"{label}_vs_IOC_1SHOT_TOUCH"] = compute_paired_comparison(
                s_map[label], s_map["IOC_1SHOT_TOUCH"]
            )
            paired_map[f"{label}_vs_IOC_MULTISLICE_3B"] = compute_paired_comparison(
                s_map[label], s_map["IOC_MULTISLICE_3B"]
            )
            paired_map[f"{label}_vs_IOC_MULTISLICE_12B"] = compute_paired_comparison(
                s_map[label], s_map["IOC_MULTISLICE_12B"]
            )
        portfolio_tables[t_key] = {
            "summaries": [_summary_row_dict(s_map[lbl]) for lbl, _ in specs],
            "paired": paired_map,
        }
        if t_key == "conservative_unchoked":
            primary_summaries = s_map
            primary_paired = paired_map

    # 4) Causality perturbation, portfolio reservation check, inverted placebo, queue, latency, cost & adversarial.
    cons_env = PortfolioEnvelopeConfig(
        starting_equity_usd=starting_equity_usd,
        envelope="conservative_v6",
        exit_horizon="unchoked_1_5x_session",
    )
    controls = run_causality_and_negative_controls(
        hft_dates, admitted_by_date, q5, t5, rth_bars, close_mins, breadth_map, cons_env
    )

    verdict, verdict_reasons = _evaluate_verdict(primary_summaries, primary_paired)

    # Best honest passive/hybrid candidate for metrics JSON summary.
    passive_only_labels = [
        lbl
        for lbl, _ in specs
        if lbl not in ("IOC_1SHOT_TOUCH", "IOC_MULTISLICE_3B", "IOC_MULTISLICE_12B", "OPTIMISTIC_TOUCH_NO_QUEUE")
    ]
    best_cand_label = max(passive_only_labels, key=lambda lbl: primary_summaries[lbl].mean_daily_usd)
    best_cand = primary_summaries[best_cand_label]
    ref_ioc12 = primary_summaries["IOC_MULTISLICE_12B"]
    ref_ioc3 = primary_summaries["IOC_MULTISLICE_3B"]

    report: dict[str, Any] = {
        "schemaVersion": "bayn.jev.passive-entry-queue-study.v2",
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
        "undisplacedMatched": undisplaced_matched,
        "openWindow1s": open_1s,
        "portfolioTables": portfolio_tables,
        "causalityAndControls": controls,
    }

    cost_grid_by_slip = {
        int(r["extraAggressiveSlipBps"]): r[best_cand_label]
        for r in controls["costDiscountGrid"]
        if best_cand_label in r
    }
    metrics: dict[str, Any] = {
        "arm": "jevqueue",
        "branch": "codex/bayn-w2-1226-jevqueue",
        "verdict": verdict,
        "category": "execution-passive-hybrid-queue-audit",
        "baselineLabel": (
            "IOC_MULTISLICE_12B (matched 60s, paired bucket-close quotes, 0bp extra slip, 2bp exit incl targets)"
        ),
        "secondaryBaselineLabel": "IOC_MULTISLICE_3B (15s horizon)",
        "secondaryBaselineDailyUsd": ref_ioc3.mean_daily_usd,
        "candidateLabel": best_cand_label,
        "baselineDailyUsd": ref_ioc12.mean_daily_usd,
        "candidateDailyUsd": best_cand.mean_daily_usd,
        "deltaDailyUsd": round(best_cand.mean_daily_usd - ref_ioc12.mean_daily_usd, 4),
        "deltaVsIoc3DailyUsd": round(best_cand.mean_daily_usd - ref_ioc3.mean_daily_usd, 4),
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
        "reliabilityImpact": "Research-only repaired evaluator (v2); zero production/live/risk changes.",
        "nextCompoundingStep": (
            "Evaluate matched-horizon IOC_MULTISLICE_12B vs HYBRID_IOC1_PASS_MID/PENNY on forward shadow "
            "capture and eliminate single-exchange IEX spread starvation before promoting any passive leg."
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
        f"PORTFOLIO_CAUSALITY_PASS={report['causalityAndControls']['portfolioCausalityPass']} "
        f"PLACEBO_PASS={report['causalityAndControls']['invertedPlaceboPass']} "
        f"QUEUE_MONOTONE_PASS={report['causalityAndControls']['queueMonotonicityPass']}"
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
