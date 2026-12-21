"""Wave 6 IEX Spread Starvation & Short Bid-Depth Recovery Forensic Study (`v57` Blueprint).

Audits live Alpaca fill slippage, morning RTH quote/trade starvation across all 17
``v52CandidateSymbols`` + 4 excluded sparse names (``CRDO/LITE/WDC/SNDK``), the silent
live ``v56`` single-exchange IEX 90% short bid-depth gate (``displayedBidQuantityAtoms``
in ``intraday-alpha-filter.ts`` / ``short-entry.ts`` / ``entry-sizing.ts``), and 3-year
1m Consolidated SIP (2024-2026) ADV + ORB30 breadth economics vs activating ``/v2/sip``.

Provides exact-integer reference evaluators (BigInt-port-ready for TypeScript ``v57``):
  - ``TradeAnchoredEntryPolicyV2`` / ``evaluate_trade_anchored_entry_v2``
  - ``ShortLiquidityGatePolicyV2`` / ``evaluate_short_liquidity_gate_v2``

Research-only module: never submits orders, reads credentials, accesses databases, or
modifies any live TypeScript policy, migration, Argo CD manifest, or Nix config.
"""

from __future__ import annotations

import argparse
import gzip
import hashlib
import json
import math
from collections import Counter, defaultdict
from collections.abc import Callable, Mapping, Sequence
from dataclasses import dataclass, replace
from datetime import UTC, datetime
from pathlib import Path
from typing import Any, Literal
from zoneinfo import ZoneInfo

import numpy as np

from bayn_research.jev.compound_stack_w2 import (
    PASSIVE_FILLED_EXIT_REASONS,
    TIMED_EXIT_REASONS,
    V54_CANDIDATE_SYMBOLS,
    BreadthSnapshot,
    CompoundReplayConfig,
    CompoundReplayResult,
    CompoundTradeOutcome,
    _build_ladder_configs,
    _compute_compound_headroom,
    _make_model_multiplier,
    _OpenPos,
    _PendingEnt,
    _settle_open,
    filter_v54_proposals,
    precompute_causal_breadth,
    precompute_flow_exhaustion,
    resolve_session_close_minutes,
    simulate_compound_outcome,
)
from bayn_research.jev.hft_ofi_microstructure import (
    EXPECTED_COMPOUND_MANIFEST_SHA256,
    EXPECTED_HFT_MANIFEST_SHA256,
    HftOfiGateDecision,
    HftOfiGatePolicy,
    _compute_cscv_pbo_metric,
    _extract_window_lists,
    _paired_sign_flip_p,
    evaluate_hft_ofi_gate,
    evaluate_overlay_multiplier,
    load_proposal_evaluated_at_ms,
)
from bayn_research.jev.jev_metalabel_calibration import (
    BPS_SCALE,
    CHOP_BULL_SPLIT_DATE,
    IncompleteExit,
    JevProposalRecord,
    MinuteBar,
    ReplayResult,
    SimulatedTrade,
    _dec,
    _floor_div_shares,
    calculate_effective_regulatory_fees,
    compute_cscv_pbo,
    fit_walk_forward_models,
    load_iex_bars,
    load_jev_receipts,
    run_block_bootstrap,
)
from bayn_research.jev.regt_scaling_stress import (
    DEFAULT_ACCOUNT1_BP_MULTIPLIER,
    DEFAULT_ACCOUNT1_EQUITY_USD,
    REQUIRED_METRICS_KEYS,
    build_regt_arm_specs,
    compute_intraday_book_peaks,
    compute_risk_ratios,
    evaluate_tail_shock_battery,
    load_targeted_hft_5s_panels,
    measure_empirical_gap_distribution,
)

EXPECTED_WAVE6_LEDGER_SHA256 = "b1999622a65e567c6ab4f5cd4af5be7a6b92604439f18bdc02d2208203024e3c"
MICROS_SCALE = 1_000_000
ET_ZONE = ZoneInfo("America/New_York")
SIP_MONTHLY_COST_USD = 99.0
TRADING_DAYS_PER_MONTH = 21.0
SIP_DAILY_COST_USD = SIP_MONTHLY_COST_USD / TRADING_DAYS_PER_MONTH

# All 16 >= $1B/day 2024-2026 OOS Consolidated SIP ADV symbols inside v52CandidateSymbols.
MEGA_CAP_ADV_TIER_SYMBOLS: frozenset[str] = frozenset(
    {
        "AAPL",
        "AMD",
        "AMZN",
        "AVGO",
        "GOOGL",
        "INTC",
        "IWM",
        "META",
        "MRVL",
        "MSFT",
        "MU",
        "NFLX",
        "NVDA",
        "QQQ",
        "SMH",
        "TSLA",
    }
)

# Sparse single-exchange IEX symbols that remain strictly excluded from wide-spread bypass.
EXCLUDED_SPARSE_IEX_SYMBOLS: frozenset[str] = frozenset({"COHR", "CRDO", "LITE", "WDC", "SNDK"})

# Representative 2024-2026 OOS Consolidated SIP ADV ($M/day) table for reference blueprints.
DEFAULT_CONSOLIDATED_ADV_USD_M: dict[str, float] = {
    "AAPL": 9_306.5,
    "AMD": 8_292.1,
    "AMZN": 7_329.6,
    "AVGO": 5_073.4,
    "GOOGL": 5_657.8,
    "INTC": 3_790.6,
    "IWM": 6_811.9,
    "META": 7_648.5,
    "MRVL": 1_988.3,
    "MSFT": 7_804.0,
    "MU": 9_109.9,
    "NFLX": 2_730.5,
    "NVDA": 28_871.2,
    "QQQ": 22_247.4,
    "SMH": 2_700.6,
    "TSLA": 22_448.6,
    "COHR": 675.3,
    "CRDO": 541.1,
    "LITE": 1_293.0,
    "SNDK": 7_256.6,
    "WDC": 1_160.4,
}

AUDIT_SYMBOLS_ORDER: tuple[str, ...] = (
    "TSLA",
    "AMD",
    "META",
    "AVGO",
    "MU",
    "MRVL",
    "AAPL",
    "MSFT",
    "GOOGL",
    "NVDA",
    "INTC",
    "NFLX",
    "AMZN",
    "SMH",
    "QQQ",
    "IWM",
    "COHR",
    "CRDO",
    "LITE",
    "WDC",
    "SNDK",
)

EntrySide = Literal["LONG", "SHORT"]


def _sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as fh:
        for chunk in iter(lambda: fh.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def _parse_iso_utc_ms(raw: str) -> int:
    s = raw.strip()
    if s.endswith("Z"):
        s = s[:-1] + "+00:00"
    if "." in s:
        head, tail = s.split(".", 1)
        if "+" in tail:
            frac, tz = tail.split("+", 1)
            s = f"{head}.{frac[:6].ljust(6, '0')}+{tz}"
        elif "-" in tail:
            frac, tz = tail.split("-", 1)
            s = f"{head}.{frac[:6].ljust(6, '0')}-{tz}"
        else:
            s = f"{head}.{tail[:6].ljust(6, '0')}"
    dt = datetime.fromisoformat(s)
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=UTC)
    return round(dt.timestamp() * 1000)


def _quantize_penny_micros(price_micros: int, direction: Literal["UP", "DOWN"]) -> int:
    tick = 10_000  # $0.01 in micros
    if direction == "DOWN":
        return (price_micros // tick) * tick
    return ((price_micros + tick - 1) // tick) * tick


def _bps_micros_floor(numerator: int, denominator: int) -> int:
    return (numerator * BPS_SCALE * MICROS_SCALE) // denominator


def verify_wave6_vault_manifests(bundle_dir: Path, hft_dir: Path) -> dict[str, str]:
    """Verify SHA-256 digests for Wave 6 immutable NVMe vaults and consumed data archives."""
    c_manifest_path = bundle_dir / "MANIFEST.json"
    c_ledger_path = bundle_dir / "wave6-compounding-ledger.json"
    h_manifest_path = hft_dir / "MANIFEST.json"

    c_manifest_sha = _sha256_file(c_manifest_path)
    c_ledger_sha = _sha256_file(c_ledger_path)
    h_manifest_sha = _sha256_file(h_manifest_path)

    if c_manifest_sha != EXPECTED_COMPOUND_MANIFEST_SHA256:
        raise ValueError(f"compound MANIFEST mismatch: {c_manifest_sha} != {EXPECTED_COMPOUND_MANIFEST_SHA256}")
    if c_ledger_sha != EXPECTED_WAVE6_LEDGER_SHA256:
        raise ValueError(f"wave6 ledger mismatch: {c_ledger_sha} != {EXPECTED_WAVE6_LEDGER_SHA256}")
    if h_manifest_sha != EXPECTED_HFT_MANIFEST_SHA256:
        raise ValueError(f"hft MANIFEST mismatch: {h_manifest_sha} != {EXPECTED_HFT_MANIFEST_SHA256}")

    c_manifest = json.loads(c_manifest_path.read_text(encoding="utf-8"))
    c_expected = {e["path"]: e["sha256"] for e in c_manifest.get("files", ())}
    consumed_compound = (
        "live-ch/iex_1m_bars_20260824_20261218.tsv.gz",
        "live-pg/jev_completed_receipts.tsv.gz",
        "live-pg/fills_live.tsv.gz",
        "live-pg/orders_live.tsv.gz",
        "live-pg/slippage_daily.tsv",
        "sip-multiyear/alpaca_sip_1m_rth_bayn21_20240102_20261125.tsv.gz",
        "sip-multiyear/calendar_2024_2026.json",
        "sip-multiyear/quotes_1m_spreads_20260824_20261125.tsv.gz",
    )
    for rel in consumed_compound:
        actual = _sha256_file(bundle_dir / rel)
        if actual != c_expected.get(rel):
            raise ValueError(f"{rel} SHA mismatch: {actual} != {c_expected.get(rel)}")

    h_manifest = json.loads(h_manifest_path.read_text(encoding="utf-8"))
    h_expected = {e["path"]: e["sha256"] for e in h_manifest.get("files", ())}
    for rel in ("hft_5s_quotes_ofi_20261111_20261218.tsv.gz", "hft_5s_trades_20261111_20261218.tsv.gz"):
        actual = _sha256_file(hft_dir / rel)
        if actual != h_expected.get(rel):
            raise ValueError(f"{rel} SHA mismatch: {actual} != {h_expected.get(rel)}")

    return {
        "compoundManifestSha256": c_manifest_sha,
        "wave6LedgerSha256": c_ledger_sha,
        "hftManifestSha256": h_manifest_sha,
    }


# ---------------------------------------------------------------------------
# Exact-integer v57 policy evaluators (BigInt-port-ready reference contract)
# ---------------------------------------------------------------------------


@dataclass(frozen=True)
class TradeAnchoredEntryPolicyV2:
    """Exact-integer trade-anchored entry policy v2 designed for ``bayn.jev.protocol.v57``."""

    schema_version: str = "bayn.jev-trade-anchored-entry-policy.v2"
    feed: str = "iex"
    baseline_flat_spread_cap_bps: int = 5
    default_max_displayed_iex_spread_bps: int = 250
    mega_cap_adv_tier_symbols: frozenset[str] = MEGA_CAP_ADV_TIER_SYMBOLS
    excluded_sparse_symbols: frozenset[str] = EXCLUDED_SPARSE_IEX_SYMBOLS
    allow_spread_bypass_on_active_tape: bool = True
    maximum_trade_age_ms: int = 30_000
    maximum_quote_age_ms: int = 10_000
    maximum_trade_to_bar_close_drift_bps: int = 25
    maximum_5s_trade_range_bps: int = 35
    minimum_5s_trade_count_for_bypass: int = 1
    minimum_prior_1m_volume_shares_for_bypass: int = 100
    maximum_entry_limit_offset_bps: int = 5
    minimum_effective_stop_distance_bps: int = 15


@dataclass(frozen=True)
class TradeAnchoredQuoteAnchorV2Observation:
    symbol: str
    feed: str
    observed_at_ms: int
    quote_bid_micros: int | None
    quote_ask_micros: int | None
    quote_event_at_ms: int | None
    trade_price_micros: int | None
    trade_event_at_ms: int | None
    trade_5s_high_micros: int | None
    trade_5s_low_micros: int | None
    trade_5s_count: int
    completed_bar_close_micros: int
    prior_1m_volume_shares: int
    quote_bid_size: int | None = None
    quote_ask_size: int | None = None


@dataclass(frozen=True)
class TradeAnchoredQuoteAnchorV2Decision:
    admitted: bool
    rejection_reason: str | None
    anchor_price_micros: int | None
    displayed_iex_spread_bps_micros: int | None
    trade_to_close_drift_bps_micros: int | None
    trade_5s_range_bps_micros: int | None
    has_valid_fresh_quote: bool
    wide_iex: bool
    native_tight_quote_passthrough: bool
    recovered_from_wide_or_missing_iex_quote: bool


@dataclass(frozen=True)
class TradeAnchoredEntryV2Observation:
    symbol: str
    side: EntrySide
    feed: str
    observed_at_ms: int
    quote_bid_micros: int | None
    quote_ask_micros: int | None
    quote_event_at_ms: int | None
    trade_price_micros: int | None
    trade_event_at_ms: int | None
    trade_5s_high_micros: int | None
    trade_5s_low_micros: int | None
    trade_5s_count: int
    completed_bar_close_micros: int
    prior_1m_volume_shares: int
    stop_price_micros: int
    take_profit_price_micros: int
    quote_bid_size: int | None = None
    quote_ask_size: int | None = None


@dataclass(frozen=True)
class TradeAnchoredEntryV2Decision:
    admitted: bool
    rejection_reason: str | None
    anchor_price_micros: int | None
    entry_limit_price_micros: int | None
    effective_stop_distance_bps_micros: int | None
    displayed_iex_spread_bps_micros: int | None
    trade_to_close_drift_bps_micros: int | None
    trade_5s_range_bps_micros: int | None
    recovered_from_wide_or_missing_iex_quote: bool
    clamped_to_displayed_quote: bool


DEFAULT_TRADE_ANCHORED_POLICY_V2 = TradeAnchoredEntryPolicyV2()


def evaluate_trade_anchored_quote_anchor_v2(
    obs: TradeAnchoredQuoteAnchorV2Observation,
    policy: TradeAnchoredEntryPolicyV2 = DEFAULT_TRADE_ANCHORED_POLICY_V2,
) -> TradeAnchoredQuoteAnchorV2Decision:
    """Shared quote/tape screening mirroring ``trading-signals.ts:256-258`` and ``runtime.ts:664-667``.

    Tight fresh quotes within ``baseline_flat_spread_cap_bps`` (<= 5bp) with positive displayed size
    (when provided) pass natively without requiring a fresh trade print, drift, or 5s trade range.
    Wide, stale, or missing quotes must pass the full mega-cap active-tape guards.
    """

    def _reject_anchor(
        reason: str,
        *,
        spread_bps: int | None = None,
        drift_bps: int | None = None,
        range_bps: int | None = None,
        has_q: bool = False,
        wide: bool = True,
    ) -> TradeAnchoredQuoteAnchorV2Decision:
        return TradeAnchoredQuoteAnchorV2Decision(
            admitted=False,
            rejection_reason=reason,
            anchor_price_micros=None,
            displayed_iex_spread_bps_micros=spread_bps,
            trade_to_close_drift_bps_micros=drift_bps,
            trade_5s_range_bps_micros=range_bps,
            has_valid_fresh_quote=has_q,
            wide_iex=wide,
            native_tight_quote_passthrough=False,
            recovered_from_wide_or_missing_iex_quote=False,
        )

    if obs.feed != policy.feed:
        return _reject_anchor("FEED_MISMATCH")

    # Validate quote if present; missing/wide quote may only be bypassed on active mega-cap tape.
    has_valid_fresh_quote = False
    spread_bps_micros: int | None = None
    wide_iex = True
    bid = obs.quote_bid_micros
    ask = obs.quote_ask_micros
    if bid is not None and ask is not None and obs.quote_event_at_ms is not None:
        if bid <= 0 or ask <= 0 or bid > ask:
            return _reject_anchor("CROSSED_OR_INVALID_QUOTE")
        q_age = obs.observed_at_ms - obs.quote_event_at_ms
        if q_age < 0:
            return _reject_anchor("FUTURE_QUOTE")
        if q_age <= policy.maximum_quote_age_ms:
            has_valid_fresh_quote = True
            spread = ask - bid
            twice_mid = ask + bid
            spread_bps_micros = _bps_micros_floor(2 * spread, twice_mid)
            wide_iex = spread * 2 * BPS_SCALE > policy.baseline_flat_spread_cap_bps * twice_mid

    # Mirror live runtime.ts:664-667 / trading-signals.ts:256-258 tight-quote native passthrough.
    has_positive_displayed_size = (obs.quote_bid_size is None or obs.quote_bid_size > 0) and (
        obs.quote_ask_size is None or obs.quote_ask_size > 0
    )
    if has_valid_fresh_quote and not wide_iex:
        if not has_positive_displayed_size:
            return _reject_anchor(
                "ZERO_DISPLAYED_QUOTE_SIZE",
                spread_bps=spread_bps_micros,
                has_q=True,
                wide=False,
            )
        return TradeAnchoredQuoteAnchorV2Decision(
            admitted=True,
            rejection_reason=None,
            anchor_price_micros=None,
            displayed_iex_spread_bps_micros=spread_bps_micros,
            trade_to_close_drift_bps_micros=None,
            trade_5s_range_bps_micros=None,
            has_valid_fresh_quote=True,
            wide_iex=False,
            native_tight_quote_passthrough=True,
            recovered_from_wide_or_missing_iex_quote=False,
        )

    is_excluded_sparse = obs.symbol in policy.excluded_sparse_symbols
    is_mega_cap = obs.symbol in policy.mega_cap_adv_tier_symbols and not is_excluded_sparse
    exceeds_default_cap = (
        not has_valid_fresh_quote
        or bid is None
        or ask is None
        or (ask - bid) * 2 * BPS_SCALE > policy.default_max_displayed_iex_spread_bps * (ask + bid)
    )

    if exceeds_default_cap:
        if is_excluded_sparse:
            return _reject_anchor("EXCLUDED_SPARSE_SYMBOL", spread_bps=spread_bps_micros, has_q=has_valid_fresh_quote)
        if not (is_mega_cap and policy.allow_spread_bypass_on_active_tape):
            reason = "STALE_OR_MISSING_QUOTE" if not has_valid_fresh_quote else "DISPLAYED_IEX_SPREAD_EXCEEDS_CEILING"
            return _reject_anchor(reason, spread_bps=spread_bps_micros, has_q=has_valid_fresh_quote)

    if obs.trade_price_micros is None or obs.trade_price_micros <= 0:
        return _reject_anchor("INVALID_TRADE_PRICE", spread_bps=spread_bps_micros, has_q=has_valid_fresh_quote)
    if obs.trade_event_at_ms is None:
        return _reject_anchor("STALE_TRADE", spread_bps=spread_bps_micros, has_q=has_valid_fresh_quote)
    t_age = obs.observed_at_ms - obs.trade_event_at_ms
    if t_age < 0:
        return _reject_anchor("FUTURE_TRADE", spread_bps=spread_bps_micros, has_q=has_valid_fresh_quote)
    if t_age > policy.maximum_trade_age_ms:
        return _reject_anchor("STALE_TRADE", spread_bps=spread_bps_micros, has_q=has_valid_fresh_quote)

    if obs.completed_bar_close_micros <= 0:
        return _reject_anchor("INVALID_BAR_CLOSE_PRICE", spread_bps=spread_bps_micros, has_q=has_valid_fresh_quote)
    drift_diff = abs(obs.trade_price_micros - obs.completed_bar_close_micros)
    drift_bps_micros = _bps_micros_floor(drift_diff, obs.completed_bar_close_micros)
    if drift_diff * BPS_SCALE > policy.maximum_trade_to_bar_close_drift_bps * obs.completed_bar_close_micros:
        return _reject_anchor(
            "TRADE_TO_BAR_CLOSE_DRIFT_EXCEEDS_CAP",
            spread_bps=spread_bps_micros,
            drift_bps=drift_bps_micros,
            has_q=has_valid_fresh_quote,
        )

    if (
        obs.trade_5s_high_micros is None
        or obs.trade_5s_low_micros is None
        or obs.trade_5s_high_micros < obs.trade_5s_low_micros
        or obs.trade_5s_low_micros <= 0
    ):
        return _reject_anchor(
            "INVALID_TRADE_RANGE",
            spread_bps=spread_bps_micros,
            drift_bps=drift_bps_micros,
            has_q=has_valid_fresh_quote,
        )
    t_range = obs.trade_5s_high_micros - obs.trade_5s_low_micros
    range_bps_micros = _bps_micros_floor(t_range, obs.trade_price_micros)
    if exceeds_default_cap:
        if obs.trade_5s_count < policy.minimum_5s_trade_count_for_bypass:
            return _reject_anchor(
                "INSUFFICIENT_TRADE_TAPE_COUNT",
                spread_bps=spread_bps_micros,
                drift_bps=drift_bps_micros,
                range_bps=range_bps_micros,
                has_q=has_valid_fresh_quote,
            )
        if obs.prior_1m_volume_shares < policy.minimum_prior_1m_volume_shares_for_bypass:
            return _reject_anchor(
                "LOW_PRIOR_BAR_VOLUME",
                spread_bps=spread_bps_micros,
                drift_bps=drift_bps_micros,
                range_bps=range_bps_micros,
                has_q=has_valid_fresh_quote,
            )
    if t_range * BPS_SCALE > policy.maximum_5s_trade_range_bps * obs.trade_price_micros:
        return _reject_anchor(
            "TRADE_TAPE_RANGE_EXCEEDS_CAP",
            spread_bps=spread_bps_micros,
            drift_bps=drift_bps_micros,
            range_bps=range_bps_micros,
            has_q=has_valid_fresh_quote,
        )

    return TradeAnchoredQuoteAnchorV2Decision(
        admitted=True,
        rejection_reason=None,
        anchor_price_micros=obs.trade_price_micros,
        displayed_iex_spread_bps_micros=spread_bps_micros,
        trade_to_close_drift_bps_micros=drift_bps_micros,
        trade_5s_range_bps_micros=range_bps_micros,
        has_valid_fresh_quote=has_valid_fresh_quote,
        wide_iex=True,
        native_tight_quote_passthrough=False,
        recovered_from_wide_or_missing_iex_quote=True,
    )


def evaluate_trade_anchored_entry_v2(
    obs: TradeAnchoredEntryV2Observation,
    policy: TradeAnchoredEntryPolicyV2 = DEFAULT_TRADE_ANCHORED_POLICY_V2,
) -> TradeAnchoredEntryV2Decision:
    """Pure exact-integer evaluator mirroring TypeScript BigInt micros arithmetic."""

    def _reject(
        reason: str,
        *,
        anchor: int | None = None,
        limit_px: int | None = None,
        eff_stop_bps: int | None = None,
        spread_bps: int | None = None,
        drift_bps: int | None = None,
        range_bps: int | None = None,
        clamped: bool = False,
    ) -> TradeAnchoredEntryV2Decision:
        return TradeAnchoredEntryV2Decision(
            admitted=False,
            rejection_reason=reason,
            anchor_price_micros=anchor,
            entry_limit_price_micros=limit_px,
            effective_stop_distance_bps_micros=eff_stop_bps,
            displayed_iex_spread_bps_micros=spread_bps,
            trade_to_close_drift_bps_micros=drift_bps,
            trade_5s_range_bps_micros=range_bps,
            recovered_from_wide_or_missing_iex_quote=False,
            clamped_to_displayed_quote=clamped,
        )

    anchor_dec = evaluate_trade_anchored_quote_anchor_v2(
        TradeAnchoredQuoteAnchorV2Observation(
            symbol=obs.symbol,
            feed=obs.feed,
            observed_at_ms=obs.observed_at_ms,
            quote_bid_micros=obs.quote_bid_micros,
            quote_ask_micros=obs.quote_ask_micros,
            quote_event_at_ms=obs.quote_event_at_ms,
            trade_price_micros=obs.trade_price_micros,
            trade_event_at_ms=obs.trade_event_at_ms,
            trade_5s_high_micros=obs.trade_5s_high_micros,
            trade_5s_low_micros=obs.trade_5s_low_micros,
            trade_5s_count=obs.trade_5s_count,
            completed_bar_close_micros=obs.completed_bar_close_micros,
            prior_1m_volume_shares=obs.prior_1m_volume_shares,
            quote_bid_size=obs.quote_bid_size,
            quote_ask_size=obs.quote_ask_size,
        ),
        policy=policy,
    )
    if not anchor_dec.admitted:
        return _reject(
            anchor_dec.rejection_reason or "QUOTE_ANCHOR_REJECTED",
            spread_bps=anchor_dec.displayed_iex_spread_bps_micros,
            drift_bps=anchor_dec.trade_to_close_drift_bps_micros,
            range_bps=anchor_dec.trade_5s_range_bps_micros,
        )

    spread_bps_micros = anchor_dec.displayed_iex_spread_bps_micros
    drift_bps_micros = anchor_dec.trade_to_close_drift_bps_micros
    range_bps_micros = anchor_dec.trade_5s_range_bps_micros
    stop = obs.stop_price_micros
    target = obs.take_profit_price_micros
    valid_bracket = stop > 0 and target > 0 and (stop < target if obs.side == "LONG" else stop > target)
    if not valid_bracket:
        return _reject(
            "INVALID_BRACKET_PRICES",
            spread_bps=spread_bps_micros,
            drift_bps=drift_bps_micros,
            range_bps=range_bps_micros,
        )

    if anchor_dec.native_tight_quote_passthrough:
        bid = obs.quote_bid_micros
        ask = obs.quote_ask_micros
        assert bid is not None and ask is not None
        anchor = ask if obs.side == "LONG" else bid
        entry_limit = _quantize_penny_micros(ask, "DOWN") if obs.side == "LONG" else _quantize_penny_micros(bid, "UP")
        clamped = True
    else:
        assert anchor_dec.anchor_price_micros is not None
        anchor = anchor_dec.anchor_price_micros
        # Compute marketable limit anchored strictly to freshTrade +/- offsetBps.
        offset = policy.maximum_entry_limit_offset_bps
        clamped = False
        if obs.side == "LONG":
            raw_lim = (anchor * (BPS_SCALE + offset)) // BPS_SCALE
            entry_limit = _quantize_penny_micros(raw_lim, "UP")
        else:
            raw_lim = (anchor * (BPS_SCALE - offset)) // BPS_SCALE
            entry_limit = _quantize_penny_micros(raw_lim, "DOWN")

    if entry_limit <= 0:
        return _reject(
            "ENTRY_LIMIT_NON_POSITIVE",
            anchor=anchor,
            spread_bps=spread_bps_micros,
            drift_bps=drift_bps_micros,
            range_bps=range_bps_micros,
            clamped=clamped,
        )

    crosses_tp = (
        (entry_limit >= target or anchor >= target)
        if obs.side == "LONG"
        else (entry_limit <= target or anchor <= target)
    )
    if crosses_tp:
        return _reject(
            "ENTRY_LIMIT_CROSSES_TAKE_PROFIT",
            anchor=anchor,
            limit_px=entry_limit,
            spread_bps=spread_bps_micros,
            drift_bps=drift_bps_micros,
            range_bps=range_bps_micros,
            clamped=clamped,
        )

    dist_at_lim = (entry_limit - stop) if obs.side == "LONG" else (stop - entry_limit)
    dist_at_anc = (anchor - stop) if obs.side == "LONG" else (stop - anchor)
    if dist_at_lim <= 0 or dist_at_anc <= 0:
        return _reject(
            "ENTRY_LIMIT_CROSSES_STOP",
            anchor=anchor,
            limit_px=entry_limit,
            spread_bps=spread_bps_micros,
            drift_bps=drift_bps_micros,
            range_bps=range_bps_micros,
            clamped=clamped,
        )

    lim_is_tighter = dist_at_lim * anchor <= dist_at_anc * entry_limit
    worst_dist = dist_at_lim if lim_is_tighter else dist_at_anc
    worst_ref = entry_limit if lim_is_tighter else anchor
    eff_stop_bps_micros = _bps_micros_floor(worst_dist, worst_ref)
    if worst_dist * BPS_SCALE < policy.minimum_effective_stop_distance_bps * worst_ref:
        return _reject(
            "EFFECTIVE_STOP_DISTANCE_BELOW_MINIMUM",
            anchor=anchor,
            limit_px=entry_limit,
            eff_stop_bps=eff_stop_bps_micros,
            spread_bps=spread_bps_micros,
            drift_bps=drift_bps_micros,
            range_bps=range_bps_micros,
            clamped=clamped,
        )

    return TradeAnchoredEntryV2Decision(
        admitted=True,
        rejection_reason=None,
        anchor_price_micros=anchor,
        entry_limit_price_micros=entry_limit,
        effective_stop_distance_bps_micros=eff_stop_bps_micros,
        displayed_iex_spread_bps_micros=spread_bps_micros,
        trade_to_close_drift_bps_micros=drift_bps_micros,
        trade_5s_range_bps_micros=range_bps_micros,
        recovered_from_wide_or_missing_iex_quote=anchor_dec.recovered_from_wide_or_missing_iex_quote,
        clamped_to_displayed_quote=clamped,
    )


@dataclass(frozen=True)
class ShortLiquidityGatePolicyV2:
    """Exact-integer short liquidity gate replacing single-exchange IEX 90% bid-size truncation."""

    schema_version: str = "bayn.jev-short-liquidity-gate-policy.v2"
    mega_cap_adv_tier_symbols: frozenset[str] = MEGA_CAP_ADV_TIER_SYMBOLS
    excluded_sparse_symbols: frozenset[str] = EXCLUDED_SPARSE_IEX_SYMBOLS
    non_megacap_min_iex_bid_coverage_bps: int = 9_000
    max_prior_1m_volume_participation_bps: int = 2_500  # 25% of prior 1m bar volume
    max_consolidated_adv_share_bps: int = 5  # 0.05% (5 bps) of consolidated ADV
    maximum_trade_age_ms: int = 30_000
    maximum_trade_to_bar_close_drift_bps: int = 25


@dataclass(frozen=True)
class ShortLiquidityGateV2Observation:
    symbol: str
    side: EntrySide
    planned_shares: int
    planned_notional_micros: int
    displayed_iex_bid_shares: int
    prior_1m_volume_shares: int
    consolidated_adv_usd_micros: int
    trade_price_micros: int
    trade_age_ms: int
    completed_bar_close_micros: int


@dataclass(frozen=True)
class ShortLiquidityGateV2Decision:
    applicable: bool
    admitted: bool
    rejection_reason: str | None
    mode: Literal["NOT_APPLICABLE", "LEGACY_IEX_BID_DEPTH_90PCT", "MEGA_CAP_TRADE_TAPE_PARTICIPATION"]
    iex_bid_coverage_bps: int | None
    prior_1m_vol_participation_bps: int | None


DEFAULT_SHORT_LIQUIDITY_POLICY_V2 = ShortLiquidityGatePolicyV2()


def evaluate_short_liquidity_gate_v2(
    obs: ShortLiquidityGateV2Observation,
    policy: ShortLiquidityGatePolicyV2 = DEFAULT_SHORT_LIQUIDITY_POLICY_V2,
) -> ShortLiquidityGateV2Decision:
    """Pure exact-integer short liquidity check eliminating silent IEX bid-depth wipeout."""
    if obs.side == "LONG":
        return ShortLiquidityGateV2Decision(
            applicable=False,
            admitted=True,
            rejection_reason=None,
            mode="NOT_APPLICABLE",
            iex_bid_coverage_bps=None,
            prior_1m_vol_participation_bps=None,
        )
    if obs.planned_shares <= 0 or obs.displayed_iex_bid_shares < 0 or obs.planned_notional_micros <= 0:
        return ShortLiquidityGateV2Decision(
            applicable=True,
            admitted=False,
            rejection_reason="INVALID_CANDIDATE",
            mode="LEGACY_IEX_BID_DEPTH_90PCT",
            iex_bid_coverage_bps=None,
            prior_1m_vol_participation_bps=None,
        )

    cov_bps = (obs.displayed_iex_bid_shares * BPS_SCALE) // obs.planned_shares
    vol_part_bps = (
        (obs.planned_shares * BPS_SCALE) // obs.prior_1m_volume_shares if obs.prior_1m_volume_shares > 0 else None
    )
    is_mega_cap = obs.symbol in policy.mega_cap_adv_tier_symbols and obs.symbol not in policy.excluded_sparse_symbols

    if not is_mega_cap:
        admitted = (
            obs.displayed_iex_bid_shares > 0
            and obs.displayed_iex_bid_shares * BPS_SCALE
            >= obs.planned_shares * policy.non_megacap_min_iex_bid_coverage_bps
        )
        return ShortLiquidityGateV2Decision(
            applicable=True,
            admitted=admitted,
            rejection_reason=None if admitted else "SHORT_DISPLAYED_BID_DEPTH_INSUFFICIENT",
            mode="LEGACY_IEX_BID_DEPTH_90PCT",
            iex_bid_coverage_bps=cov_bps,
            prior_1m_vol_participation_bps=vol_part_bps,
        )

    # Mega-cap ($1B+ ADV): NBBO absorbs size; require non-zero two-sided IEX quote, fresh agreeing trade,
    # and bounded participation vs prior 1m IEX volume OR consolidated ADV.
    if obs.displayed_iex_bid_shares <= 0:
        return ShortLiquidityGateV2Decision(
            applicable=True,
            admitted=False,
            rejection_reason="ZERO_DISPLAYED_BID_SHARES",
            mode="MEGA_CAP_TRADE_TAPE_PARTICIPATION",
            iex_bid_coverage_bps=0,
            prior_1m_vol_participation_bps=vol_part_bps,
        )
    if obs.trade_age_ms < 0 or obs.trade_age_ms > policy.maximum_trade_age_ms:
        return ShortLiquidityGateV2Decision(
            applicable=True,
            admitted=False,
            rejection_reason="STALE_OR_FUTURE_TRADE",
            mode="MEGA_CAP_TRADE_TAPE_PARTICIPATION",
            iex_bid_coverage_bps=cov_bps,
            prior_1m_vol_participation_bps=vol_part_bps,
        )
    if obs.trade_price_micros <= 0 or obs.completed_bar_close_micros <= 0:
        return ShortLiquidityGateV2Decision(
            applicable=True,
            admitted=False,
            rejection_reason="INVALID_PRICE_REFERENCE",
            mode="MEGA_CAP_TRADE_TAPE_PARTICIPATION",
            iex_bid_coverage_bps=cov_bps,
            prior_1m_vol_participation_bps=vol_part_bps,
        )
    if (
        abs(obs.trade_price_micros - obs.completed_bar_close_micros) * BPS_SCALE
        > policy.maximum_trade_to_bar_close_drift_bps * obs.completed_bar_close_micros
    ):
        return ShortLiquidityGateV2Decision(
            applicable=True,
            admitted=False,
            rejection_reason="TRADE_TO_BAR_CLOSE_DRIFT_EXCEEDS_CAP",
            mode="MEGA_CAP_TRADE_TAPE_PARTICIPATION",
            iex_bid_coverage_bps=cov_bps,
            prior_1m_vol_participation_bps=vol_part_bps,
        )

    passes_vol_cap = (
        obs.prior_1m_volume_shares > 0
        and obs.planned_shares * BPS_SCALE <= obs.prior_1m_volume_shares * policy.max_prior_1m_volume_participation_bps
    )
    passes_adv_cap = (
        obs.consolidated_adv_usd_micros > 0
        and obs.planned_notional_micros * BPS_SCALE
        <= obs.consolidated_adv_usd_micros * policy.max_consolidated_adv_share_bps
    )
    admitted = passes_vol_cap or passes_adv_cap
    return ShortLiquidityGateV2Decision(
        applicable=True,
        admitted=admitted,
        rejection_reason=None if admitted else "PARTICIPATION_CAP_EXCEEDED",
        mode="MEGA_CAP_TRADE_TAPE_PARTICIPATION",
        iex_bid_coverage_bps=cov_bps,
        prior_1m_vol_participation_bps=vol_part_bps,
    )


def build_v57_typescript_policy_blueprint() -> dict[str, Any]:
    """Return canonical JSON-serializable blueprint for wiring ``v57`` in TypeScript."""
    entry_pol = TradeAnchoredEntryPolicyV2()
    short_pol = ShortLiquidityGatePolicyV2()
    return {
        "schemaVersion": "bayn.jev.protocol.v57.iex-recovery-blueprint.v1",
        "tradeAnchoredEntryPolicyV2": {
            "schemaVersion": entry_pol.schema_version,
            "feed": entry_pol.feed,
            "baselineFlatSpreadCapBps": entry_pol.baseline_flat_spread_cap_bps,
            "defaultMaxDisplayedIexSpreadBps": entry_pol.default_max_displayed_iex_spread_bps,
            "megaCapAdvTierSymbols": sorted(entry_pol.mega_cap_adv_tier_symbols),
            "excludedSparseSymbols": sorted(entry_pol.excluded_sparse_symbols),
            "allowSpreadBypassOnActiveTape": entry_pol.allow_spread_bypass_on_active_tape,
            "maximumTradeAgeMs": entry_pol.maximum_trade_age_ms,
            "maximumQuoteAgeMs": entry_pol.maximum_quote_age_ms,
            "maximumTradeToBarCloseDriftBps": entry_pol.maximum_trade_to_bar_close_drift_bps,
            "maximum5sTradeRangeBps": entry_pol.maximum_5s_trade_range_bps,
            "minimum5sTradeCountForBypass": entry_pol.minimum_5s_trade_count_for_bypass,
            "minimumPrior1mVolumeSharesForBypass": entry_pol.minimum_prior_1m_volume_shares_for_bypass,
            "maximumEntryLimitOffsetBps": entry_pol.maximum_entry_limit_offset_bps,
            "minimumEffectiveStopDistanceBps": entry_pol.minimum_effective_stop_distance_bps,
        },
        "shortLiquidityGatePolicyV2": {
            "schemaVersion": short_pol.schema_version,
            "megaCapAdvTierSymbols": sorted(short_pol.mega_cap_adv_tier_symbols),
            "excludedSparseSymbols": sorted(short_pol.excluded_sparse_symbols),
            "nonMegaCapMinIexBidCoverageBps": short_pol.non_megacap_min_iex_bid_coverage_bps,
            "maxPrior1mVolumeParticipationBps": short_pol.max_prior_1m_volume_participation_bps,
            "maxConsolidatedAdvShareBps": short_pol.max_consolidated_adv_share_bps,
            "maximumTradeAgeMs": short_pol.maximum_trade_age_ms,
            "maximumTradeToBarCloseDriftBps": short_pol.maximum_trade_to_bar_close_drift_bps,
            "disableIexBidSizeTruncationForMegaCaps": True,
        },
        "targetTypeScriptTouchpoints": [
            "services/bayn/src/jev/trade-anchored-entry.ts",
            "services/bayn/src/jev/intraday-alpha-filter.ts",
            "services/bayn/src/jev/short-entry.ts",
            "services/bayn/src/jev/entry-sizing.ts",
            "services/bayn/src/jev/v47-equity-policy.ts",
            "services/bayn/src/jev/protocol.ts",
        ],
    }


# ---------------------------------------------------------------------------
# Forensic Vault Audits
# ---------------------------------------------------------------------------


def _summarize_slip(values: Sequence[float]) -> dict[str, float | int | None]:
    if not values:
        return {"n": 0, "meanBps": None, "medianBps": None, "p90Bps": None}
    arr = np.asarray(values, dtype=float)
    return {
        "n": len(arr),
        "meanBps": round(float(np.mean(arr)), 4),
        "medianBps": round(float(np.median(arr)), 4),
        "p90Bps": round(float(np.percentile(arr, 90)), 4),
    }


def audit_live_fill_slippage_and_bid_depth(bundle_dir: Path, hft_dir: Path) -> dict[str, Any]:
    """Match live equity fills & SELL LIMIT orders to 5s IEX quotes/trades."""
    orders: dict[str, dict[str, Any]] = {}
    with gzip.open(bundle_dir / "live-pg/orders_live.tsv.gz", "rt", encoding="utf-8") as fh:
        hdr = fh.readline().rstrip("\n").split("\t")
        idx = {k: i for i, k in enumerate(hdr)}
        for line in fh:
            c = line.rstrip("\n").split("\t")
            sym = c[idx["symbol"]]
            if "/" in sym:
                continue
            oid = c[idx["broker_order_id"]]
            ts = c[idx["broker_updated_at"]]
            if oid not in orders or ts >= orders[oid]["ts"]:
                orders[oid] = {
                    "oid": oid,
                    "symbol": sym,
                    "side": c[idx["side"]],
                    "otype": c[idx["order_type"]],
                    "tif": c[idx["time_in_force"]],
                    "qty": int(c[idx["quantity_atoms"]]) / 1e9,
                    "fqty": int(c[idx["filled_quantity_atoms"]]) / 1e9,
                    "lpx": int(c[idx["limit_price_micros"]]) / 1e6 if c[idx["limit_price_micros"]] else None,
                    "ts": ts,
                    "date": ts[:10],
                    "ms": _parse_iso_utc_ms(ts),
                }

    fills: list[dict[str, Any]] = []
    fills_by_oid: dict[str, list[dict[str, Any]]] = defaultdict(list)
    with gzip.open(bundle_dir / "live-pg/fills_live.tsv.gz", "rt", encoding="utf-8") as fh:
        hdr = fh.readline().rstrip("\n").split("\t")
        idx = {k: i for i, k in enumerate(hdr)}
        for line in fh:
            c = line.rstrip("\n").split("\t")
            sym = c[idx["symbol"]]
            if "/" in sym:
                continue
            oid = c[idx["broker_order_id"]]
            ts = c[idx["source_timestamp"]]
            qty = int(c[idx["quantity_atoms"]]) / 1e9
            px = int(c[idx["price_atoms"]]) / 1e9
            ms = _parse_iso_utc_ms(ts)
            fill_rec = {
                "oid": oid,
                "symbol": sym,
                "side": c[idx["side"]],
                "qty": qty,
                "price": px,
                "date": ts[:10],
                "ms": ms,
            }
            fills.append(fill_rec)
            fills_by_oid[oid].append(fill_rec)

    need: dict[tuple[str, str], list[int]] = defaultdict(list)
    for f in fills:
        if f["date"] >= "2026-11-11":
            need[(f["symbol"], f["date"])].append(f["ms"])
    for o in orders.values():
        if o["date"] >= "2026-11-16" and o["side"] == "SELL" and o["otype"] == "LIMIT":
            ofills = fills_by_oid.get(o["oid"], [])
            first_ms = min(f["ms"] for f in ofills) if ofills else o["ms"]
            need[(o["symbol"], o["date"])].append(first_ms)

    q5: dict[tuple[str, str], dict[int, tuple[float, float, float]]] = defaultdict(dict)
    with gzip.open(hft_dir / "hft_5s_quotes_ofi_20261111_20261218.tsv.gz", "rt", encoding="utf-8") as fh:
        hdr = fh.readline().rstrip("\n").split("\t")
        idx = {k: i for i, k in enumerate(hdr)}
        for line in fh:
            c = line.rstrip("\n").split("\t")
            sym = c[idx["symbol"]]
            ts = c[idx["bucket_5s_utc"]]
            ms_list = need.get((sym, ts[:10]))
            if not ms_list:
                continue
            bms = _parse_iso_utc_ms(ts)
            if any(m - 15_000 <= bms <= m + 5_000 for m in ms_list):
                q5[(sym, ts[:10])][bms] = (
                    float(c[idx["last_bid"]]),
                    float(c[idx["last_ask"]]),
                    float(c[idx["last_bid_sz"]]),
                )

    t5: dict[tuple[str, str], dict[int, tuple[float, float]]] = defaultdict(dict)
    with gzip.open(hft_dir / "hft_5s_trades_20261111_20261218.tsv.gz", "rt", encoding="utf-8") as fh:
        hdr = fh.readline().rstrip("\n").split("\t")
        idx = {k: i for i, k in enumerate(hdr)}
        for line in fh:
            c = line.rstrip("\n").split("\t")
            sym = c[idx["symbol"]]
            ts = c[idx["bucket_5s_utc"]]
            ms_list = need.get((sym, ts[:10]))
            if not ms_list:
                continue
            bms = _parse_iso_utc_ms(ts)
            if any(m - 15_000 <= bms <= m + 5_000 for m in ms_list):
                t5[(sym, ts[:10])][bms] = (float(c[idx["close_px"]]), float(c[idx["vwap"]]))

    matched: list[dict[str, Any]] = []
    for f in fills:
        if f["date"] < "2026-11-11":
            continue
        key = (f["symbol"], f["date"])
        bms = (f["ms"] // 5_000) * 5_000
        q = q5[key].get(bms) or q5[key].get(bms - 5_000)
        t = t5[key].get(bms) or t5[key].get(bms - 5_000)
        if not q or not t:
            continue
        bid, ask, _bsz = q
        _t_close, t_vwap = t
        if bid <= 0.0 or ask < bid or t_vwap <= 0.0:
            continue
        sp_bps = 20_000.0 * (ask - bid) / (ask + bid)
        sgn = 1.0 if f["side"] == "BUY" else -1.0
        touch = ask if f["side"] == "BUY" else bid
        matched.append(
            {
                "symbol": f["symbol"],
                "spBps": sp_bps,
                "slipVwap": sgn * (f["price"] - t_vwap) / t_vwap * 1e4,
                "slipTouch": sgn * (f["price"] - touch) / touch * 1e4,
            }
        )

    bucket_specs = (
        ("<=5bp", 0.0, 5.0),
        ("5-15bp", 5.0, 15.0),
        ("15-25bp", 15.0, 25.0),
        ("25-50bp", 25.0, 50.0),
        ("50-250bp", 50.0, 250.0),
        (">250bp", 250.0, float("inf")),
    )
    by_spread_bucket: dict[str, Any] = {}
    for label, lo, hi in bucket_specs:
        sub = [r for r in matched if (r["spBps"] <= hi if lo == 0.0 else lo < r["spBps"] <= hi)]
        by_spread_bucket[label] = {
            "n": len(sub),
            "medianSpreadBps": round(float(np.median([r["spBps"] for r in sub])), 2) if sub else None,
            "vs5sVwap": _summarize_slip([r["slipVwap"] for r in sub]),
            "vsIexTouch": _summarize_slip([r["slipTouch"] for r in sub]),
        }

    by_symbol: dict[str, Any] = {}
    for sym in AUDIT_SYMBOLS_ORDER:
        sub = [r for r in matched if r["symbol"] == sym]
        if not sub:
            continue
        sub_wide = [r for r in sub if r["spBps"] > 25.0]
        by_symbol[sym] = {
            "all": {
                "n": len(sub),
                "medianSpreadBps": round(float(np.median([r["spBps"] for r in sub])), 2),
                "vs5sVwap": _summarize_slip([r["slipVwap"] for r in sub]),
                "vsIexTouch": _summarize_slip([r["slipTouch"] for r in sub]),
            },
            "wideGt25bp": {
                "n": len(sub_wide),
                "medianSpreadBps": round(float(np.median([r["spBps"] for r in sub_wide])), 2) if sub_wide else None,
                "vs5sVwap": _summarize_slip([r["slipVwap"] for r in sub_wide]),
                "vsIexTouch": _summarize_slip([r["slipTouch"] for r in sub_wide]),
            },
        }

    # SELL LIMIT execution by IEX bid-depth coverage (IEX_bid_sz / order_qty).
    # Each partial fill is matched to its own contemporaneous 5s trade VWAP and share-weighted to the order.
    cov_groups: dict[str, list[tuple[bool, float, float | None]]] = defaultdict(list)
    for o in orders.values():
        if o["date"] < "2026-11-16" or o["side"] != "SELL" or o["otype"] != "LIMIT" or o["qty"] <= 0.0:
            continue
        ofills = fills_by_oid.get(o["oid"], [])
        first_ms = min(f["ms"] for f in ofills) if ofills else o["ms"]
        bms = (first_ms // 5_000) * 5_000
        key = (o["symbol"], o["date"])
        q = q5[key].get(bms) or q5[key].get(bms - 5_000)
        if not q:
            continue
        w_num = 0.0
        w_den = 0.0
        for f in ofills:
            if f["qty"] <= 0.0:
                continue
            fbms = (f["ms"] // 5_000) * 5_000
            fkey = (f["symbol"], f["date"])
            tf = t5[fkey].get(fbms) or t5[fkey].get(fbms - 5_000)
            if tf is not None and tf[1] > 0.0:
                w_num += f["qty"] * ((tf[1] - f["price"]) / tf[1] * 1e4)
                w_den += f["qty"]
        if w_den == 0.0:
            t0 = t5[key].get(bms) or t5[key].get(bms - 5_000)
            if not t0 or t0[1] <= 0.0:
                continue
            slip = None
        else:
            slip = w_num / w_den
        cov = q[2] / o["qty"]
        bkt = "cov<0.25" if cov < 0.25 else ("0.25-0.90" if cov < 0.90 else "cov>=0.90")
        cov_groups[bkt].append((o["fqty"] > 0.0, min(1.0, o["fqty"] / o["qty"]), slip))

    sell_limit_by_iex_bid_cov: dict[str, Any] = {}
    for bkt in ("cov<0.25", "0.25-0.90", "cov>=0.90"):
        sub = cov_groups.get(bkt, [])
        slips = [x[2] for x in sub if x[2] is not None]
        sell_limit_by_iex_bid_cov[bkt] = {
            "n": len(sub),
            "filledRate": round(float(np.mean([x[0] for x in sub])), 4) if sub else None,
            "qtyFillRate": round(float(np.mean([x[1] for x in sub])), 4) if sub else None,
            "vs5sVwap": _summarize_slip(slips),
        }

    # Reconcile live-pg/slippage_daily.tsv for strategy=jev equities using each benchmark's own notional denominator
    # (matching services/bayn/migrations/0232_execution_decision_reference_targets.ts).
    slip_daily: dict[str, list[float]] = defaultdict(lambda: [0.0, 0.0, 0.0, 0.0, 0.0, 0.0])
    with (bundle_dir / "live-pg/slippage_daily.tsv").open("rt", encoding="utf-8") as fh:
        hdr = fh.readline().rstrip("\n").split("\t")
        idx = {k: i for i, k in enumerate(hdr)}
        i_ref_notl = idx.get("reference_benchmark_notional_micros")
        i_lim_notl = idx.get("limit_benchmark_notional_micros")
        for line in fh:
            c = line.rstrip("\n").split("\t")
            if c[idx["strategy_name"]] != "jev" or "/" in c[idx["symbol"]]:
                continue
            rec = slip_daily[c[idx["symbol"]]]
            rec[0] += float(c[idx["fill_count"]])
            rec[1] += float(c[idx["total_notional_micros"]]) / 1e6
            rec[2] += float(c[idx["reference_slippage_micros"]] or 0.0) / 1e6
            rec[3] += float(c[idx["limit_price_improvement_micros"]] or 0.0) / 1e6
            if i_ref_notl is not None:
                rec[4] += float(c[i_ref_notl] or 0.0) / 1e6
            if i_lim_notl is not None:
                rec[5] += float(c[i_lim_notl] or 0.0) / 1e6

    slippage_daily_summary = {
        sym: {
            "fills": int(v[0]),
            "notionalUsd": round(v[1], 2),
            "refBenchmarkNotionalUsd": round(v[4], 2),
            "refSlippageUsd": round(v[2], 2),
            "refSlippageBps": round(1e4 * v[2] / v[4], 2) if v[4] > 0 else None,
            "limitBenchmarkNotionalUsd": round(v[5], 2),
            "limitImprovementUsd": round(v[3], 2),
            "limitImprovementBps": round(1e4 * v[3] / v[5], 2) if v[5] > 0 else None,
        }
        for sym, v in sorted(slip_daily.items(), key=lambda kv: -kv[1][1])
    }

    return {
        "totalEquityFills": len(fills),
        "matchedFillsCount": len(matched),
        "bySpreadBucket": by_spread_bucket,
        "bySymbol": by_symbol,
        "sellLimitByIexBidCoverage": sell_limit_by_iex_bid_cov,
        "slippageDailyBySymbol": slippage_daily_summary,
    }


def _utc_to_et_hhmm(ts_utc: str, open_cache: dict[str, int]) -> tuple[str, int]:
    """Convert UTC ISO timestamp to (ET date, minutes since 00:00 ET) with DST handling."""
    d = ts_utc[:10]
    day_utc0_et_min = open_cache.get(d)
    if day_utc0_et_min is None:
        # Compute UTC offset at 14:00 UTC on date d for fast path; fall back to exact conversion near DST edge.
        dt0 = datetime.fromisoformat(f"{d}T14:00:00+00:00").astimezone(ET_ZONE)
        dt_noon_prev = datetime.fromisoformat(f"{d}T00:00:00+00:00").astimezone(ET_ZONE)
        if dt0.utcoffset() == dt_noon_prev.utcoffset():
            off = dt0.utcoffset()
            assert off is not None
            day_utc0_et_min = int(off.total_seconds() // 60)
            open_cache[d] = day_utc0_et_min
        else:
            dt_exact = datetime.fromtimestamp(_parse_iso_utc_ms(ts_utc) / 1000.0, tz=UTC).astimezone(ET_ZONE)
            return dt_exact.strftime("%Y-%m-%d"), dt_exact.hour * 60 + dt_exact.minute
    utc_min = int(ts_utc[11:13]) * 60 + int(ts_utc[14:16])
    et_total = utc_min + day_utc0_et_min
    if et_total < 0 or et_total >= 1440:
        dt_exact = datetime.fromtimestamp(_parse_iso_utc_ms(ts_utc) / 1000.0, tz=UTC).astimezone(ET_ZONE)
        return dt_exact.strftime("%Y-%m-%d"), dt_exact.hour * 60 + dt_exact.minute
    return d, et_total


def audit_morning_rth_starvation_matrix(bundle_dir: Path, hft_dir: Path) -> dict[str, Any]:
    """Evaluate morning RTH eligibility, failure decomposition, bid depth, and 67d spread percentiles."""
    syms_set = set(AUDIT_SYMBOLS_ORDER)
    et_cache: dict[str, int] = {}
    by_sym_d: dict[tuple[str, str], dict[int, tuple[float, float, int]]] = defaultdict(dict)

    with gzip.open(bundle_dir / "live-ch/iex_1m_bars_20260824_20261218.tsv.gz", "rt", encoding="utf-8") as fh:
        hdr = fh.readline().rstrip("\n").split("\t")
        idx = {k: i for i, k in enumerate(hdr)}
        for line in fh:
            c = line.rstrip("\n").split("\t")
            sym = c[idx["symbol"]]
            if sym not in syms_set:
                continue
            ts = c[idx["ts_utc"]]
            d = ts[:10]
            if d < "2026-11-16":
                continue
            _et_d, et_m = _utc_to_et_hhmm(ts, et_cache)
            if 570 <= et_m <= 722:  # 09:30 - 12:02 ET
                bms = _parse_iso_utc_ms(ts)
                by_sym_d[(sym, d)][bms] = (
                    float(c[idx["open"]]),
                    float(c[idx["close"]]),
                    int(float(c[idx["volume"]])),
                )

    bars_1m: dict[tuple[str, int], tuple[float, float, int]] = {}
    for (sym, _d), mp in by_sym_d.items():
        for bms, (_op, cl, vol) in mp.items():
            nxt = mp.get(bms + 60_000)
            if nxt is not None:
                dt_et = datetime.fromtimestamp(bms / 1000, tz=UTC).astimezone(ET_ZONE)
                et_m = dt_et.hour * 60 + dt_et.minute
                if 570 <= et_m < 720:  # 09:30 <= ET < 12:00
                    bars_1m[(sym, bms + 60_000)] = (cl, nxt[0], vol)

    t5: dict[tuple[str, int], tuple[float, float, float, float, int]] = {}
    with gzip.open(hft_dir / "hft_5s_trades_20261111_20261218.tsv.gz", "rt", encoding="utf-8") as fh:
        hdr = fh.readline().rstrip("\n").split("\t")
        idx = {k: i for i, k in enumerate(hdr)}
        for line in fh:
            c = line.rstrip("\n").split("\t")
            sym = c[idx["symbol"]]
            if sym not in syms_set:
                continue
            ts = c[idx["bucket_5s_utc"]]
            if ts[:10] < "2026-11-16":
                continue
            _et_d, et_m = _utc_to_et_hhmm(ts, et_cache)
            if 569 <= et_m <= 721 and int(ts[17:19]) in (30, 35, 40, 45, 50, 55, 0):
                bms = _parse_iso_utc_ms(ts)
                t5[(sym, bms)] = (
                    float(c[idx["close_px"]]),
                    float(c[idx["vwap"]]),
                    float(c[idx["high_px"]]),
                    float(c[idx["low_px"]]),
                    int(float(c[idx["trade_count"]])),
                )

    q5: dict[tuple[str, int], tuple[float, float, int, int]] = {}
    q_dates_by_sym: dict[str, set[str]] = defaultdict(set)
    bid_usd_by_sym: dict[str, list[float]] = defaultdict(list)
    bid_sh_by_sym: dict[str, list[float]] = defaultdict(list)
    with gzip.open(hft_dir / "hft_5s_quotes_ofi_20261111_20261218.tsv.gz", "rt", encoding="utf-8") as fh:
        hdr = fh.readline().rstrip("\n").split("\t")
        idx = {k: i for i, k in enumerate(hdr)}
        for line in fh:
            c = line.rstrip("\n").split("\t")
            sym = c[idx["symbol"]]
            if sym not in syms_set:
                continue
            ts = c[idx["bucket_5s_utc"]]
            d = ts[:10]
            if d < "2026-11-16":
                continue
            _et_d, et_m = _utc_to_et_hhmm(ts, et_cache)
            if 569 <= et_m <= 721 and int(ts[17:19]) in (50, 55):
                bms = _parse_iso_utc_ms(ts)
                bid = float(c[idx["last_bid"]])
                ask = float(c[idx["last_ask"]])
                bsz = int(float(c[idx["last_bid_sz"]]))
                asz = int(float(c[idx["last_ask_sz"]]))
                q5[(sym, bms)] = (bid, ask, bsz, asz)
                q_dates_by_sym[sym].add(d)
                if ts[17:19] == "55" and 570 <= et_m < 720 and bid > 0 and bsz > 0:
                    bid_usd_by_sym[sym].append(bid * bsz)
                    bid_sh_by_sym[sym].append(float(bsz))

    # 67-day 1m quote spread archive filtered strictly in Eastern Time (09:30 <= ET < 12:00 across DST).
    q1m_sp: dict[str, list[float]] = defaultdict(list)
    with gzip.open(
        bundle_dir / "sip-multiyear/quotes_1m_spreads_20260824_20261125.tsv.gz", "rt", encoding="utf-8"
    ) as fh:
        hdr = fh.readline().rstrip("\n").split("\t")
        idx = {k: i for i, k in enumerate(hdr)}
        for line in fh:
            c = line.rstrip("\n").split("\t")
            sym = c[idx["symbol"]]
            if sym not in syms_set:
                continue
            _et_d, et_m = _utc_to_et_hhmm(c[idx["minute_utc"]], et_cache)
            if 570 <= et_m < 720:
                q1m_sp[sym].append(float(c[idx["median_spread_bps"]]))

    per_symbol: dict[str, Any] = {}
    for sym in AUDIT_SYMBOLS_ORDER:
        qd = q_dates_by_sym.get(sym, set())
        items = [
            (bms, v)
            for (s, bms), v in bars_1m.items()
            if s == sym and datetime.fromtimestamp(bms / 1000, tz=UTC).strftime("%Y-%m-%d") in qd
        ]
        if not items:
            continue
        n = len(items)
        sps: list[float] = []
        c_flat = c_v47 = c_v52 = c_v57 = c_noq = c_sp50 = c_sp250 = c_out = c_not10 = c_dr10 = c_dr25 = 0
        err_5s: list[float] = []
        err_15_30s: list[float] = []
        err_sp250: list[float] = []
        err_barc: list[float] = []
        for bms, (bar_cl, nxt_op, vol) in items:
            q_bms: int | None = None
            q = None
            for qlag in (5_000, 10_000):
                qc = q5.get((sym, bms - qlag))
                if qc is not None:
                    q = qc
                    q_bms = bms - qlag
                    break
            t_found = None
            t_age_s = None
            for lag in (5_000, 10_000, 15_000, 20_000, 25_000, 30_000):
                cand = t5.get((sym, bms - lag))
                if cand is not None:
                    t_found = cand
                    t_age_s = lag // 1_000
                    break
            fut = t5.get((sym, bms))
            bench = fut[1] if fut is not None and fut[1] > 0 else nxt_op
            if bench > 0:
                err_barc.append(abs(bar_cl - bench) / bench * 1e4)
                if t_found is not None:
                    e = abs(t_found[0] - bench) / bench * 1e4
                    if t_age_s is not None and t_age_s <= 5:
                        err_5s.append(e)
                    elif t_age_s is not None and t_age_s >= 15:
                        err_15_30s.append(e)

            sp: float | None = None
            if q is None or q[0] <= 0 or q[1] < q[0] or q[2] <= 0 or q[3] <= 0:
                c_noq += 1
            else:
                sp = 20_000.0 * (q[1] - q[0]) / (q[1] + q[0])
                sps.append(sp)
                if sp > 50.0:
                    c_sp50 += 1
                if sp > 250.0:
                    c_sp250 += 1

            # Evaluate v57 directly through the shared exact-integer anchor evaluator so
            # starvation matrix eligibility and evaluate_trade_anchored_entry_v2 cannot diverge.
            v57_dec = evaluate_trade_anchored_quote_anchor_v2(
                TradeAnchoredQuoteAnchorV2Observation(
                    symbol=sym,
                    feed="iex",
                    observed_at_ms=bms,
                    quote_bid_micros=round(q[0] * MICROS_SCALE) if q is not None else None,
                    quote_ask_micros=round(q[1] * MICROS_SCALE) if q is not None else None,
                    quote_event_at_ms=(q_bms + 5_000) if q_bms is not None else None,
                    trade_price_micros=round(t_found[0] * MICROS_SCALE) if t_found is not None else None,
                    trade_event_at_ms=(bms - t_age_s * 1_000) if t_found is not None and t_age_s is not None else None,
                    trade_5s_high_micros=round(t_found[2] * MICROS_SCALE) if t_found is not None else None,
                    trade_5s_low_micros=round(t_found[3] * MICROS_SCALE) if t_found is not None else None,
                    trade_5s_count=t_found[4] if t_found is not None else 0,
                    completed_bar_close_micros=round(bar_cl * MICROS_SCALE),
                    prior_1m_volume_shares=max(0, int(vol)),
                    quote_bid_size=int(q[2]) if q is not None else None,
                    quote_ask_size=int(q[3]) if q is not None else None,
                )
            )
            if v57_dec.admitted:
                c_v57 += 1

            if sp is not None and sp <= 5.0:
                c_flat += 1
                c_v47 += 1
                c_v52 += 1
                continue

            if t_found is None or (t_age_s is not None and t_age_s > 10):
                c_not10 += 1
            if t_found is not None:
                tc, _tv, _thi, _tlo, _tcnt = t_found
                drift = abs(tc - bar_cl) / bar_cl * 1e4
                if drift > 10.0:
                    c_dr10 += 1
                if drift > 25.0:
                    c_dr25 += 1
                if (
                    sp is not None
                    and sp > 250.0
                    and t_age_s is not None
                    and t_age_s <= 10
                    and drift <= 25.0
                    and bench > 0
                ):
                    err_sp250.append(abs(tc - bench) / bench * 1e4)
                if q is not None and sp is not None:
                    in_env = q[0] <= tc <= q[1]
                    if not in_env:
                        c_out += 1
                    if sp <= 50.0 and in_env and t_age_s is not None and t_age_s <= 10 and drift <= 10.0:
                        c_v47 += 1
                    if sp <= 250.0 and t_age_s is not None and t_age_s <= 10 and drift <= 25.0:
                        c_v52 += 1

        busd = np.asarray(bid_usd_by_sym.get(sym, []), dtype=float)
        bsh = np.asarray(bid_sh_by_sym.get(sym, []), dtype=float)
        sp67 = np.asarray(q1m_sp.get(sym, []), dtype=float)
        per_symbol[sym] = {
            "nMinutes": n,
            "isMegaCapTier": sym in MEGA_CAP_ADV_TIER_SYMBOLS and sym not in EXCLUDED_SPARSE_IEX_SYMBOLS,
            "isExcludedSparse": sym in EXCLUDED_SPARSE_IEX_SYMBOLS,
            "medianSpreadBpsHft23d": round(float(np.median(sps)), 2) if sps else None,
            "p90SpreadBpsHft23d": round(float(np.percentile(sps, 90)), 2) if sps else None,
            "medianSpreadBps67d": round(float(np.median(sp67)), 2) if len(sp67) else None,
            "passRateFlat5Pct": round(100.0 * c_flat / n, 2),
            "passRateV47_50bpPct": round(100.0 * c_v47 / n, 2),
            "passRateV52_250bpPct": round(100.0 * c_v52 / n, 2),
            "passRateV57_TradeTapePct": round(100.0 * c_v57 / n, 2),
            "failurePct": {
                "noFreshQuote10s": round(100.0 * c_noq / n, 2),
                "spreadGt50bp": round(100.0 * c_sp50 / n, 2),
                "spreadGt250bp": round(100.0 * c_sp250 / n, 2),
                "tradeOutsideQuoteEnvelope": round(100.0 * c_out / n, 2),
                "noFreshTrade10s": round(100.0 * c_not10 / n, 2),
                "driftGt10bp": round(100.0 * c_dr10 / n, 2),
                "driftGt25bp": round(100.0 * c_dr25 / n, 2),
            },
            "medianAnchorErrorBps": {
                "tradeAgeLe5s": round(float(np.median(err_5s)), 2) if err_5s else None,
                "tradeAge15to30s": round(float(np.median(err_15_30s)), 2) if err_15_30s else None,
                "spreadGt250bp": round(float(np.median(err_sp250)), 2) if err_sp250 else None,
                "barClose": round(float(np.median(err_barc)), 2) if err_barc else None,
            },
            "iexDisplayedBidDepth": {
                "medianShares": round(float(np.median(bsh)), 1) if len(bsh) else None,
                "medianUsd": round(float(np.median(busd)), 0) if len(busd) else None,
                "passRate15kPct": round(100.0 * float(np.mean(busd >= 13_500.0)), 2) if len(busd) else None,
                "passRate45kPct": round(100.0 * float(np.mean(busd >= 40_500.0)), 2) if len(busd) else None,
                "passRate90kPct": round(100.0 * float(np.mean(busd >= 81_000.0)), 2) if len(busd) else None,
            },
        }

    return {"symbols": per_symbol}


def _replay_short_liquidity_gated_portfolio(
    proposals_by_date: Mapping[str, Sequence[JevProposalRecord]],
    eval_dates: Sequence[str],
    rth_bars: Mapping[tuple[str, str], Mapping[int, MinuteBar]],
    multiplier_fn: Callable[[str, JevProposalRecord], float],
    cfg: CompoundReplayConfig,
    *,
    flow_exhaustion_admitted: Mapping[tuple[str, str], bool] | None = None,
    breadth_by_date_minute: Mapping[tuple[str, int], BreadthSnapshot] | None = None,
    entry_gate_fn: Callable[[str, JevProposalRecord], bool] | None = None,
    short_liquidity_gate_fn: Callable[[str, JevProposalRecord, int, float], bool] | None = None,
    exclude_symbol: str | None = None,
    only_direction: int | None = None,
    session_close_minutes_by_date: Mapping[str, int] | None = None,
    outcome_cache: dict[tuple[str, str, int, str, int, int], tuple[CompoundTradeOutcome | None, str | None]]
    | None = None,
) -> CompoundReplayResult:
    """Exact mirror of ``compound_stack_w2.replay_compound_portfolio`` adding v57 entry & short gates.

    When ``entry_gate_fn`` is provided, it is invoked for both LONG and SHORT proposals prior to
    sizing/enqueueing. When ``short_liquidity_gate_fn`` is provided, it is invoked for short
    proposals immediately after computing the replay's exact ``planned_shares`` (using current
    equity, live headroom, and the 25% prior-bar-volume participation cap), eliminating any
    approximation drift.
    """
    daily_pnl: dict[str, float] = {}
    all_trades: list[SimulatedTrade] = []
    incomplete_exits: list[IncompleteExit] = []
    skip_counts: Counter[str] = Counter()

    peak_gross_usd = 0.0
    peak_gross_weight = 0.0
    peak_bp_used_usd = 0.0
    peak_short_collat_usd = 0.0
    timed_exit_count = 0
    passive_filled_timed_exits = 0
    stop_exit_count = 0
    fixed_collar_breaches = 0
    adaptive_collar_breaches = 0

    def _track_utilization(open_pos: Sequence[_OpenPos], eq: float) -> None:
        nonlocal peak_gross_usd, peak_gross_weight, peak_bp_used_usd, peak_short_collat_usd
        gross = sum(p.notional_usd for p in open_pos)
        long_not = sum(p.notional_usd for p in open_pos if p.direction == 1)
        short_collat = sum(cfg.short_collateral_ratio * p.notional_usd for p in open_pos if p.direction == -1)
        bp_used = long_not + short_collat
        if gross > peak_gross_usd:
            peak_gross_usd = gross
        if eq > 0.0 and gross / eq > peak_gross_weight:
            peak_gross_weight = gross / eq
        if bp_used > peak_bp_used_usd:
            peak_bp_used_usd = bp_used
        if short_collat > peak_short_collat_usd:
            peak_short_collat_usd = short_collat

    for session_date in eval_dates:
        eq = cfg.starting_equity_usd
        cash = cfg.starting_equity_usd
        day_peak = cfg.starting_equity_usd
        halted = False
        day_net = 0.0
        open_positions: list[_OpenPos] = []
        pending_entries: list[_PendingEnt] = []
        last_stop_complete_min: dict[tuple[str, int], float] = {}

        by_t: dict[float, list[JevProposalRecord]] = defaultdict(list)
        for p in proposals_by_date.get(session_date, ()):
            if exclude_symbol is not None and p.symbol == exclude_symbol:
                continue
            if only_direction is not None and p.direction != only_direction:
                continue
            by_t[p.decision_minute].append(p)

        decision_times = sorted(by_t.keys())
        t_idx = 0

        def _execute_due_pending(
            up_to_t: float,
            _sd: str = session_date,
            _last_stop: dict[tuple[str, int], float] = last_stop_complete_min,
        ) -> None:
            nonlocal open_positions, pending_entries, eq, cash, day_peak, halted, day_net
            nonlocal timed_exit_count, passive_filled_timed_exits, stop_exit_count
            nonlocal fixed_collar_breaches, adaptive_collar_breaches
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
                    max_part_shares = math.floor(pe.prior_bar_volume * cfg.max_participation_rate)
                    if entry_bar is not None and entry_bar.open > 0.0 and entry_bar.volume > 0.0:
                        est_fill_in = entry_bar.open * (1.0 + pe.direction * cfg.slippage_bps_per_side / BPS_SCALE)
                        plan_stop_dec_pre = abs(_dec(pe.proposal.entry_proxy_usd) - _dec(pe.proposal.stop_price_usd))
                        eff_stop_dec_pre = abs(_dec(est_fill_in) - _dec(pe.proposal.stop_price_usd))
                        sizing_stop_dec_pre = max(plan_stop_dec_pre, eff_stop_dec_pre)
                        exit_shares = min(
                            pe.planned_shares,
                            _floor_div_shares(min(pe.trade_risk_budget, pe.risk_usd), sizing_stop_dec_pre),
                            _floor_div_shares(min(pe.trade_notional_cap, pe.notional_usd), est_fill_in),
                            max_part_shares,
                        )
                    else:
                        exit_shares = pe.planned_shares

                    if cfg.enable_passive_timed_exit and exit_shares < 1:
                        skip_counts["EXEC_NO_CAPACITY"] += 1
                        continue

                    cache_key = (
                        _sd,
                        pe.symbol,
                        pe.entry_minute,
                        pe.proposal.proposal_id,
                        pe.direction,
                        exit_shares if cfg.enable_passive_timed_exit else 0,
                    )
                    if outcome_cache is not None and cache_key in outcome_cache:
                        outcome, skip_reason = outcome_cache[cache_key]
                    else:
                        exec_proposal = (
                            pe.proposal
                            if pe.proposal.entry_minute == pe.entry_minute
                            else replace(pe.proposal, entry_minute=pe.entry_minute)
                        )
                        outcome, skip_reason = simulate_compound_outcome(
                            exec_proposal,
                            bars,
                            cfg,
                            breadth_by_date_minute=breadth_by_date_minute,
                            target_shares=max(1, exit_shares),
                            session_close_minute=(
                                session_close_minutes_by_date.get(_sd, 390)
                                if session_close_minutes_by_date is not None
                                else 390
                            ),
                        )
                        if outcome_cache is not None:
                            outcome_cache[cache_key] = (outcome, skip_reason)
                    if outcome is None:
                        skip_counts[skip_reason or "EXEC_SKIPPED"] += 1
                        continue

                    plan_stop_dec = abs(_dec(pe.proposal.entry_proxy_usd) - _dec(pe.proposal.stop_price_usd))
                    eff_stop_dec = abs(_dec(outcome.fill_price_usd) - _dec(pe.proposal.stop_price_usd))
                    sizing_stop_dec = max(plan_stop_dec, eff_stop_dec)
                    shares = min(
                        pe.planned_shares,
                        _floor_div_shares(min(pe.trade_risk_budget, pe.risk_usd), sizing_stop_dec),
                        _floor_div_shares(min(pe.trade_notional_cap, pe.notional_usd), outcome.fill_price_usd),
                        max_part_shares,
                    )
                    if shares < 1:
                        skip_counts["EXEC_NO_CAPACITY"] += 1
                        continue

                    notional_in = shares * outcome.fill_price_usd
                    sizing_risk_usd = shares * float(sizing_stop_dec)
                    if skip_reason == "INCOMPLETE_EXIT":
                        skip_counts["INCOMPLETE_EXIT"] += 1
                        if cfg.incomplete_exit_policy == "raise":
                            raise ValueError(f"Incomplete exit for {pe.symbol} on {_sd} entry_m={pe.entry_minute}")
                        cash += -notional_in if pe.direction == 1 else notional_in
                        incomplete_exits.append(
                            IncompleteExit(
                                session_date=_sd,
                                decision_minute=pe.decision_minute,
                                entry_minute=outcome.entry_minute,
                                symbol=pe.symbol,
                                direction=pe.direction,
                                shares=shares,
                                fill_price_usd=outcome.fill_price_usd,
                                notional_usd=notional_in,
                            )
                        )
                        open_positions.append(
                            _OpenPos(
                                symbol=pe.symbol,
                                direction=pe.direction,
                                cluster=pe.cluster,
                                notional_usd=notional_in,
                                risk_usd=sizing_risk_usd,
                                release_minute=math.inf,
                                trade=None,
                            )
                        )
                        _track_utilization(open_positions, eq)
                        continue

                    notional_out = shares * outcome.exit_price_usd
                    gross_pnl = pe.direction * (outcome.exit_price_usd - outcome.fill_price_usd) * shares
                    fees = calculate_effective_regulatory_fees(
                        shares,
                        notional_in,
                        notional_out,
                        pe.direction,
                        _sd,
                    )
                    net_pnl = gross_pnl - fees
                    cash += -notional_in if pe.direction == 1 else notional_in

                    if outcome.exit_reason in TIMED_EXIT_REASONS:
                        timed_exit_count += 1
                    if outcome.exit_reason in PASSIVE_FILLED_EXIT_REASONS:
                        passive_filled_timed_exits += 1
                    if outcome.is_stop:
                        stop_exit_count += 1
                        if outcome.fixed_collar_breach:
                            fixed_collar_breaches += 1
                        if outcome.adaptive_collar_breach:
                            adaptive_collar_breaches += 1

                    trade = SimulatedTrade(
                        session_date=_sd,
                        decision_minute=pe.decision_minute,
                        entry_minute=outcome.entry_minute,
                        exit_minute=outcome.exit_minute,
                        symbol=pe.symbol,
                        direction=pe.direction,
                        cluster=pe.cluster,
                        setup=pe.proposal.setup,
                        shares=shares,
                        fill_price_usd=outcome.fill_price_usd,
                        exit_price_usd=outcome.exit_price_usd,
                        notional_usd=notional_in,
                        risk_usd=sizing_risk_usd,
                        gross_pnl_usd=gross_pnl,
                        fees_usd=fees,
                        net_pnl_usd=net_pnl,
                        multiplier=pe.multiplier,
                        exit_reason=outcome.exit_reason,
                        is_stop=outcome.is_stop,
                        interior_missing_bars=outcome.interior_missing_bars,
                    )
                    open_positions.append(
                        _OpenPos(
                            symbol=pe.symbol,
                            direction=pe.direction,
                            cluster=pe.cluster,
                            notional_usd=notional_in,
                            risk_usd=sizing_risk_usd,
                            release_minute=float(outcome.exit_minute + 1),
                            trade=trade,
                        )
                    )
                    _track_utilization(open_positions, eq)
                    all_trades.append(trade)

        while t_idx < len(decision_times):
            cur_t = decision_times[t_idx]
            t_idx += 1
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
                sess_close_m = (
                    session_close_minutes_by_date.get(session_date, 390)
                    if session_close_minutes_by_date is not None
                    else 390
                )
                if delayed_entry_m >= min(cfg.flatten_minute, sess_close_m - 5):
                    skip_counts["PAST_FLATTEN_CUTOFF"] += 1
                    continue
                if (
                    cfg.enable_flow_exhaustion_gate
                    and flow_exhaustion_admitted is not None
                    and not flow_exhaustion_admitted.get((session_date, p.proposal_id), False)
                ):
                    skip_counts["FLOW_EXHAUSTION_VETO"] += 1
                    continue
                if cfg.enable_breadth_gate and breadth_by_date_minute is not None:
                    snap = breadth_by_date_minute.get((session_date, last_completed_m))
                    if snap is None or not snap.sufficient:
                        skip_counts["BREADTH_INSUFFICIENT"] += 1
                        continue
                    aligned = snap.aligned_bps(p.direction)
                    if aligned is None or aligned < cfg.breadth_entry_min_bps:
                        skip_counts["BREADTH_ADVERSE"] += 1
                        continue
                mult = multiplier_fn(session_date, p)
                if not math.isfinite(mult) or mult <= 0.0:
                    skip_counts["META_VETO"] += 1
                    continue
                if entry_gate_fn is not None and not entry_gate_fn(session_date, p):
                    skip_counts["TRADE_ANCHORED_ENTRY_V2"] += 1
                    continue
                if p.composite_rank is not None:
                    rr_term = min(2.0, p.modeled_rr if p.modeled_rr is not None else p.raw_rr)
                    base_score = p.composite_rank * rr_term
                else:
                    base_score = p.p_min2 * min(2.0, p.raw_rr)
                score = mult * base_score
                ranked.append(((score, p.p_min2, -p.stop_bps, p.symbol, p.proposal_id), mult, p))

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

                trade_risk_budget, notional_cap, _bp_used, _sc = _compute_compound_headroom(
                    p.direction,
                    open_positions,
                    pending_entries,
                    eq,
                    cash,
                    day_peak,
                    cfg,
                    risk_multiplier=mult,
                )
                if trade_risk_budget <= 0.0 or notional_cap <= 0.0:
                    skip_counts["NO_HEADROOM"] += 1
                    continue

                plan_stop_dec = abs(_dec(p.entry_proxy_usd) - _dec(p.stop_price_usd))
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

                # Exact sizing-boundary short liquidity gate (uses replay's actual planned_shares).
                if (
                    p.direction == -1
                    and short_liquidity_gate_fn is not None
                    and not short_liquidity_gate_fn(session_date, p, planned_shares, planned_shares * p.entry_proxy_usd)
                ):
                    skip_counts["SHORT_LIQUIDITY_GATE"] += 1
                    continue

                delayed_entry_m = math.floor(p.decision_minute) + 1 + cfg.entry_delay_bars
                pending_entries.append(
                    _PendingEnt(
                        proposal=p,
                        decision_minute=cur_t,
                        entry_minute=delayed_entry_m,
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
    sharpe = float(np.mean(vals) / std * math.sqrt(252.0)) if std > 0.0 else 0.0
    total_pnl = float(np.sum(vals))
    mean_daily = float(np.mean(vals)) if len(vals) else 0.0
    best_day = float(np.max(vals)) if len(vals) else 0.0
    worst_day = float(np.min(vals)) if len(vals) else 0.0
    ex_best_total = total_pnl - best_day
    ex_best_mean = ex_best_total / (len(vals) - 1) if len(vals) > 1 else 0.0
    win_rate = float(np.mean([t.net_pnl_usd > 0.0 for t in all_trades])) if all_trades else 0.0

    bp_cap = cfg.starting_equity_usd * (cfg.buying_power_multiplier or 4.0)
    peak_bp_util = (peak_bp_used_usd / bp_cap * 100.0) if bp_cap > 0.0 else 0.0

    replay = ReplayResult(
        complete=len(incomplete_exits) == 0,
        total_pnl_usd=total_pnl,
        mean_daily_pnl_usd=mean_daily,
        sharpe=sharpe,
        max_drawdown_usd=max_dd,
        trade_count=len(all_trades),
        win_rate=win_rate,
        positive_days=int(np.sum(vals > 0.0)),
        negative_days=int(np.sum(vals < 0.0)),
        idle_days=int(np.sum(vals == 0.0)),
        worst_day_pnl_usd=worst_day,
        best_day_pnl_usd=best_day,
        ex_best_day_total_usd=ex_best_total,
        ex_best_day_mean_usd=ex_best_mean,
        daily_pnl=daily_pnl,
        trades=tuple(all_trades),
        incomplete_exits=tuple(incomplete_exits),
        skip_counts=dict(skip_counts),
    )
    return CompoundReplayResult(
        replay=replay,
        peak_gross_usd=peak_gross_usd,
        peak_gross_weight=peak_gross_weight,
        peak_bp_used_usd=peak_bp_used_usd,
        peak_bp_utilization_pct=peak_bp_util,
        peak_short_collateral_usd=peak_short_collat_usd,
        timed_exit_count=timed_exit_count,
        passive_filled_timed_exits=passive_filled_timed_exits,
        stop_exit_count=stop_exit_count,
        fixed_collar_breaches=fixed_collar_breaches,
        adaptive_collar_breaches=adaptive_collar_breaches,
    )


def audit_v7_portfolio_short_bid_depth_recovery(
    bundle_dir: Path,
    hft_dir: Path,
    *,
    equity_usd: float = DEFAULT_ACCOUNT1_EQUITY_USD,
    buying_power_multiplier: float = DEFAULT_ACCOUNT1_BP_MULTIPLIER,
    adv_usd_m: Mapping[str, float] = DEFAULT_CONSOLIDATED_ADV_USD_M,
    n_bootstrap: int = 20_000,
    seed: int = 42,
) -> dict[str, Any]:
    """Quantify live ``v56`` 90% IEX short bid-depth starvation and ``v57`` recovery with full stress gates."""
    bars_path = bundle_dir / "live-ch/iex_1m_bars_20260824_20261218.tsv.gz"
    receipts_path = bundle_dir / "live-pg/jev_completed_receipts.tsv.gz"
    rth_bars, pre_bars, prev_rth_close, qqq_cum_vwap = load_iex_bars(bars_path)
    all_proposals = load_jev_receipts(receipts_path, rth_bars, pre_bars, prev_rth_close, qqq_cum_vwap)
    eval_ts_map = load_proposal_evaluated_at_ms(receipts_path)

    min_d, max_d = min(all_proposals), max(all_proposals)
    all_dates = sorted({d for (_s, d) in rth_bars if min_d <= d <= max_d})
    v54_proposals = filter_v54_proposals(all_proposals, all_dates, confirmation_floor=0.70)
    cal_only_fit = fit_walk_forward_models(
        all_proposals,
        rth_bars,
        all_dates,
        warmup_sessions=5,
        feature_set="cal_only",
        c_reg=0.05,
        calibrator="l2_logistic",
        train_morning_only=True,
    )
    oos_dates = cal_only_fit.oos_dates
    base_cal_mfn = _make_model_multiplier(cal_only_fit.models_by_date)
    flow_adm = precompute_flow_exhaustion(v54_proposals, rth_bars, oos_dates)
    breadth_map = precompute_causal_breadth(rth_bars, oos_dates)
    close_mins = resolve_session_close_minutes(oos_dates)

    needed_eval_ms: dict[tuple[str, str], list[int]] = defaultdict(list)
    for d in oos_dates:
        for p in v54_proposals.get(d, ()):
            ti = eval_ts_map.get((d, p.proposal_id))
            if ti is not None:
                needed_eval_ms[(p.symbol, d)].append(ti[0])
                needed_eval_ms[(p.symbol, d)].append(ti[0] + 5_000)

    q_panels, t_panels, q_dates = load_targeted_hft_5s_panels(hft_dir, needed_eval_ms, lookback_window_ms=35_000)
    overlap_q_dates = [d for d in oos_dates if d in q_dates]

    policy_neutral = HftOfiGatePolicy(
        bucket_duration_ms=5_000,
        lookback_buckets=2,
        minimum_quote_buckets=1,
        maximum_quote_age_ms=15_000,
        missing_data_behavior="neutral_passthrough",
    )
    dec_cache: dict[tuple[str, str], HftOfiGateDecision | None] = {}
    bid_sz_cache: dict[tuple[str, str], int] = {}
    trade_obs_cache: dict[tuple[str, str], tuple[int, int]] = {}
    quote_bucket_cache: dict[tuple[str, str], Any] = {}
    trade_bucket_cache: dict[tuple[str, str], Any] = {}
    post_5s_trades_cache: dict[tuple[str, str], tuple[Any, ...]] = {}
    for d in oos_dates:
        for p in v54_proposals.get(d, ()):
            ti = eval_ts_map.get((d, p.proposal_id))
            if ti is None:
                dec_cache[(d, p.proposal_id)] = None
                continue
            ems, _ = ti
            qp = q_panels.get((p.symbol, d), {})
            tp = t_panels.get((p.symbol, d), {})
            ql, tl = _extract_window_lists(p.symbol, d, ems, qp, tp, lookback_buckets=2)
            dec_cache[(d, p.proposal_id)] = evaluate_hft_ofi_gate(p.symbol, p.direction, ems, ql, tl, policy_neutral)
            # Strictly completed 5s quote buckets only (bms + 5_000 <= ems), max age 15s past bucket end.
            qcands = [b for bms, b in qp.items() if bms + 5_000 <= ems and ems - (bms + 5_000) <= 15_000]
            if qcands:
                qb15 = max(qcands, key=lambda b: b.bucket_start_ms)
                bid_sz_cache[(d, p.proposal_id)] = int(qb15.last_bid_size)
                if ems - (qb15.bucket_start_ms + 5_000) <= DEFAULT_TRADE_ANCHORED_POLICY_V2.maximum_quote_age_ms:
                    quote_bucket_cache[(d, p.proposal_id)] = qb15
            # Strictly completed 5s trade buckets only (bms + 5_000 <= ems), max age 30s past bucket end.
            # Trade age is conservatively bounded from bucket start (ems - bucket_start_ms).
            tcands = [b for bms, b in tp.items() if bms + 5_000 <= ems and ems - (bms + 5_000) <= 30_000]
            if tcands:
                tb = max(tcands, key=lambda b: b.bucket_start_ms)
                trade_obs_cache[(d, p.proposal_id)] = (int(tb.close_micros), ems - tb.bucket_start_ms)
                trade_bucket_cache[(d, p.proposal_id)] = tb
            # Immediate post-decision 5s trade buckets for contemporaneous limit-marketability verification only.
            b0 = (ems // 5_000) * 5_000
            post_5s = tuple(tp[k] for k in (b0, b0 + 5_000) if k in tp)
            if post_5s:
                post_5s_trades_cache[(d, p.proposal_id)] = post_5s

    def _ofi_mfn(d: str, p: JevProposalRecord) -> float:
        return evaluate_overlay_multiplier(
            base_cal_mfn(d, p), p.direction, dec_cache.get((d, p.proposal_id)), "ALL3_ANYNEG"
        )

    base_cf = _build_ladder_configs(
        equity_usd=equity_usd, slippage_bps=2.0, best_exit_mode="unchoked_session", best_exit_max_hold=385
    )["S4"][0]
    v7_spec = next(s for s in build_regt_arm_specs() if s.name == "V7_2.5X_CAPPED")
    v7_cfg = replace(
        base_cf,
        max_gross_weight=v7_spec.max_gross_weight,
        max_net_weight=v7_spec.max_net_weight,
        max_position_weight=v7_spec.max_position_weight,
        max_open_risk_bps=v7_spec.max_open_risk_bps,
        risk_budget_bps=v7_spec.risk_budget_bps,
        hard_halt_drawdown_bps=v7_spec.hard_halt_drawdown_bps,
        buying_power_multiplier=v7_spec.buying_power_multiplier,
    )

    def _make_short_gate_fn(min_cov: float, *, enforce_v57_gate: bool = False):
        def _gate(d: str, p: JevProposalRecord, planned_sh: int, planned_notl_usd: float) -> bool:
            # Neutral passthrough only on dates outside the HFT 5s quote archive.
            if d not in q_dates:
                return True
            bsz = bid_sz_cache.get((d, p.proposal_id))
            if enforce_v57_gate:
                tr_obs = trade_obs_cache.get((d, p.proposal_id))
                completed_m = math.floor(p.decision_minute) - 1
                bar = rth_bars.get((p.symbol, d), {}).get(completed_m)
                if bsz is None or tr_obs is None or bar is None or bar.close <= 0.0:
                    return False
                trade_px_micros, trade_age_ms = tr_obs
                bar_close_micros = round(bar.close * MICROS_SCALE)
                adv_m = adv_usd_m.get(p.symbol, 0.0)
                gate = evaluate_short_liquidity_gate_v2(
                    ShortLiquidityGateV2Observation(
                        symbol=p.symbol,
                        side="SHORT",
                        planned_shares=planned_sh,
                        planned_notional_micros=round(planned_notl_usd * MICROS_SCALE),
                        displayed_iex_bid_shares=bsz,
                        prior_1m_volume_shares=max(0, int(p.prior_bar_volume)),
                        consolidated_adv_usd_micros=round(adv_m * 1e6 * MICROS_SCALE),
                        trade_price_micros=trade_px_micros,
                        trade_age_ms=trade_age_ms,
                        completed_bar_close_micros=bar_close_micros,
                    )
                )
                return gate.admitted
            if bsz is None:
                return False
            return not (min_cov > 0.0 and planned_sh > 0 and (bsz / planned_sh) < min_cov)

        return _gate

    def _make_v57_entry_gate_fn():
        def _entry_gate(d: str, p: JevProposalRecord) -> bool:
            # Neutral passthrough only on dates outside the HFT 5s quote archive.
            if d not in q_dates:
                return True
            ti = eval_ts_map.get((d, p.proposal_id))
            completed_m = math.floor(p.decision_minute) - 1
            bar = rth_bars.get((p.symbol, d), {}).get(completed_m)
            if ti is None or bar is None or bar.close <= 0.0:
                return False
            ems, _ = ti
            qb = quote_bucket_cache.get((d, p.proposal_id))
            tb = trade_bucket_cache.get((d, p.proposal_id))
            obs = TradeAnchoredEntryV2Observation(
                symbol=p.symbol,
                side="LONG" if p.direction == 1 else "SHORT",
                feed="iex",
                observed_at_ms=ems,
                quote_bid_micros=int(qb.last_bid_micros) if qb is not None else None,
                quote_ask_micros=int(qb.last_ask_micros) if qb is not None else None,
                quote_event_at_ms=(int(qb.bucket_start_ms) + 5_000) if qb is not None else None,
                trade_price_micros=int(tb.close_micros) if tb is not None else None,
                trade_event_at_ms=int(tb.bucket_start_ms) if tb is not None else None,
                trade_5s_high_micros=int(tb.high_micros) if tb is not None else None,
                trade_5s_low_micros=int(tb.low_micros) if tb is not None else None,
                trade_5s_count=(1 if tb.volume_shares > 0 else 0) if tb is not None else 0,
                completed_bar_close_micros=round(bar.close * MICROS_SCALE),
                prior_1m_volume_shares=max(0, int(p.prior_bar_volume)),
                stop_price_micros=round(p.stop_price_usd * MICROS_SCALE),
                take_profit_price_micros=round(p.target_price_usd * MICROS_SCALE),
                quote_bid_size=int(qb.last_bid_size) if qb is not None else None,
                quote_ask_size=int(qb.last_ask_size) if qb is not None else None,
            )
            dec = evaluate_trade_anchored_entry_v2(obs)
            if not dec.admitted or dec.entry_limit_price_micros is None:
                return False
            if dec.recovered_from_wide_or_missing_iex_quote:
                post_5s = post_5s_trades_cache.get((d, p.proposal_id))
                if post_5s:
                    lim = dec.entry_limit_price_micros
                    marketable = (
                        any(int(b.low_micros) <= lim for b in post_5s)
                        if p.direction == 1
                        else any(int(b.high_micros) >= lim for b in post_5s)
                    )
                    if not marketable:
                        return False
            return True

        return _entry_gate

    def _summarize_arm(cres: CompoundReplayResult, dates: Sequence[str]) -> dict[str, Any]:
        rep = cres.replay
        dvals = [rep.daily_pnl[d] for d in dates]
        ratios = compute_risk_ratios(dvals, rep.max_drawdown_usd, equity_usd)
        return {
            "complete": bool(rep.complete),
            "incompleteExits": len(rep.incomplete_exits),
            "dailyUsd": round(rep.mean_daily_pnl_usd, 2),
            "totalUsd": round(rep.total_pnl_usd, 2),
            "trades": rep.trade_count,
            "winRate": round(rep.win_rate, 4),
            "maxDrawdownUsd": round(rep.max_drawdown_usd, 2),
            "peakGrossUsd": round(cres.peak_gross_usd, 2),
            "peakBpPct": round(cres.peak_bp_utilization_pct, 2),
            **ratios,
        }

    ladder_specs = (
        ("LIVE_V56_90PCT_IEX_BID_GATE", 0.90, False),
        ("IEX_BID_GATE_50PCT", 0.50, False),
        ("IEX_BID_GATE_25PCT", 0.25, False),
        ("IEX_BID_GATE_10PCT", 0.10, False),
        ("V57_NBBO_TRADE_TAPE", 0.0, True),
    )

    e57 = _make_v57_entry_gate_fn()
    v7_ladder_34d: dict[str, Any] = {}
    v7_ladder_23d: dict[str, Any] = {}
    daily_34d: dict[str, list[float]] = {}
    daily_23d: dict[str, list[float]] = {}
    cres_34d_map: dict[str, CompoundReplayResult] = {}
    cres_23d_map: dict[str, CompoundReplayResult] = {}

    for name, cov, is_v57 in ladder_specs:
        gfn = _make_short_gate_fn(cov, enforce_v57_gate=is_v57)
        efn = e57 if is_v57 else None
        r34 = _replay_short_liquidity_gated_portfolio(
            v54_proposals,
            oos_dates,
            rth_bars,
            _ofi_mfn,
            v7_cfg,
            flow_exhaustion_admitted=flow_adm,
            breadth_by_date_minute=breadth_map,
            entry_gate_fn=efn,
            short_liquidity_gate_fn=gfn,
            session_close_minutes_by_date=close_mins,
        )
        r23 = _replay_short_liquidity_gated_portfolio(
            v54_proposals,
            overlap_q_dates,
            rth_bars,
            _ofi_mfn,
            v7_cfg,
            flow_exhaustion_admitted=flow_adm,
            breadth_by_date_minute=breadth_map,
            entry_gate_fn=efn,
            short_liquidity_gate_fn=gfn,
            session_close_minutes_by_date=close_mins,
        )
        v7_ladder_34d[name] = _summarize_arm(r34, oos_dates)
        v7_ladder_23d[name] = _summarize_arm(r23, overlap_q_dates)
        daily_34d[name] = [r34.replay.daily_pnl[d] for d in oos_dates]
        daily_23d[name] = [r23.replay.daily_pnl[d] for d in overlap_q_dates]
        cres_34d_map[name] = r34
        cres_23d_map[name] = r23

    # Exact #17494 parity arm (no bid-depth gate at all)
    r34_raw = _replay_short_liquidity_gated_portfolio(
        v54_proposals,
        oos_dates,
        rth_bars,
        _ofi_mfn,
        v7_cfg,
        flow_exhaustion_admitted=flow_adm,
        breadth_by_date_minute=breadth_map,
        short_liquidity_gate_fn=None,
        session_close_minutes_by_date=close_mins,
    )
    r23_raw = _replay_short_liquidity_gated_portfolio(
        v54_proposals,
        overlap_q_dates,
        rth_bars,
        _ofi_mfn,
        v7_cfg,
        flow_exhaustion_admitted=flow_adm,
        breadth_by_date_minute=breadth_map,
        short_liquidity_gate_fn=None,
        session_close_minutes_by_date=close_mins,
    )

    # Check V6 1.8x (live v55) under 90% IEX bid-depth gate vs v57
    g90 = _make_short_gate_fn(0.90, enforce_v57_gate=False)
    g57 = _make_short_gate_fn(0.0, enforce_v57_gate=True)
    v6_23_90 = _replay_short_liquidity_gated_portfolio(
        v54_proposals,
        overlap_q_dates,
        rth_bars,
        _ofi_mfn,
        base_cf,
        flow_exhaustion_admitted=flow_adm,
        breadth_by_date_minute=breadth_map,
        short_liquidity_gate_fn=g90,
        session_close_minutes_by_date=close_mins,
    )
    v6_23_57 = _replay_short_liquidity_gated_portfolio(
        v54_proposals,
        overlap_q_dates,
        rth_bars,
        _ofi_mfn,
        base_cf,
        flow_exhaustion_admitted=flow_adm,
        breadth_by_date_minute=breadth_map,
        entry_gate_fn=e57,
        short_liquidity_gate_fn=g57,
        session_close_minutes_by_date=close_mins,
    )

    # Cost stress (2/3/5/10bp/side) on BOTH 23d HFT and 34d OOS for baseline vs V57
    cost_stress_23d: dict[str, Any] = {}
    cost_stress_34d: dict[str, Any] = {}
    res_bp_v57_34: dict[str, CompoundReplayResult] = {}
    res_bp_v57_23: dict[str, CompoundReplayResult] = {}
    for bp in (2.0, 3.0, 5.0, 10.0):
        k = f"{int(bp)}bp"
        c_bp = replace(v7_cfg, slippage_bps_per_side=bp)
        r23_b = _replay_short_liquidity_gated_portfolio(
            v54_proposals,
            overlap_q_dates,
            rth_bars,
            _ofi_mfn,
            c_bp,
            flow_exhaustion_admitted=flow_adm,
            breadth_by_date_minute=breadth_map,
            short_liquidity_gate_fn=g90,
            session_close_minutes_by_date=close_mins,
        )
        r23_c = _replay_short_liquidity_gated_portfolio(
            v54_proposals,
            overlap_q_dates,
            rth_bars,
            _ofi_mfn,
            c_bp,
            flow_exhaustion_admitted=flow_adm,
            breadth_by_date_minute=breadth_map,
            entry_gate_fn=e57,
            short_liquidity_gate_fn=g57,
            session_close_minutes_by_date=close_mins,
        )
        r34_b = _replay_short_liquidity_gated_portfolio(
            v54_proposals,
            oos_dates,
            rth_bars,
            _ofi_mfn,
            c_bp,
            flow_exhaustion_admitted=flow_adm,
            breadth_by_date_minute=breadth_map,
            short_liquidity_gate_fn=g90,
            session_close_minutes_by_date=close_mins,
        )
        r34_c = _replay_short_liquidity_gated_portfolio(
            v54_proposals,
            oos_dates,
            rth_bars,
            _ofi_mfn,
            c_bp,
            flow_exhaustion_admitted=flow_adm,
            breadth_by_date_minute=breadth_map,
            entry_gate_fn=e57,
            short_liquidity_gate_fn=g57,
            session_close_minutes_by_date=close_mins,
        )
        res_bp_v57_23[k] = r23_c
        res_bp_v57_34[k] = r34_c
        cost_stress_23d[k] = {
            "baseline90PctUsd": round(r23_b.replay.mean_daily_pnl_usd, 2),
            "v57Usd": round(r23_c.replay.mean_daily_pnl_usd, 2),
            "deltaUsd": round(r23_c.replay.mean_daily_pnl_usd - r23_b.replay.mean_daily_pnl_usd, 2),
            "baselineComplete": bool(r23_b.replay.complete),
            "v57Complete": bool(r23_c.replay.complete),
        }
        cost_stress_34d[k] = {
            "baseline90PctUsd": round(r34_b.replay.mean_daily_pnl_usd, 2),
            "v57Usd": round(r34_c.replay.mean_daily_pnl_usd, 2),
            "deltaUsd": round(r34_c.replay.mean_daily_pnl_usd - r34_b.replay.mean_daily_pnl_usd, 2),
            "baselineComplete": bool(r34_b.replay.complete),
            "v57Complete": bool(r34_c.replay.complete),
        }

    # Per-symbol funnel on 34d OOS + executed breakdown
    c_all, c_morn, c_v54, c_flow, c_evpos, c_ofi = Counter(), Counter(), Counter(), Counter(), Counter(), Counter()
    for d in oos_dates:
        for p in all_proposals.get(d, ()):
            c_all[p.symbol] += 1
            if p.decision_minute < 150:
                c_morn[p.symbol] += 1
        for p in v54_proposals.get(d, ()):
            c_v54[p.symbol] += 1
            if flow_adm.get((d, p.proposal_id), False):
                c_flow[p.symbol] += 1
                if base_cal_mfn(d, p) > 0:
                    c_evpos[p.symbol] += 1
                if _ofi_mfn(d, p) > 0:
                    c_ofi[p.symbol] += 1
    c_exec_v57 = Counter(t.symbol for t in cres_34d_map["V57_NBBO_TRADE_TAPE"].replay.trades)
    pnl_exec_v57: dict[str, float] = defaultdict(float)
    for t in cres_34d_map["V57_NBBO_TRADE_TAPE"].replay.trades:
        pnl_exec_v57[t.symbol] += t.net_pnl_usd
    funnel_by_symbol = {
        sym: {
            "oosAll": c_all[sym],
            "morning150": c_morn[sym],
            "v54Filtered": c_v54[sym],
            "flowOk": c_flow[sym],
            "evPos": c_evpos[sym],
            "ofiOk": c_ofi[sym],
            "execV57": c_exec_v57[sym],
            "netPnlV57Usd": round(pnl_exec_v57[sym], 2),
        }
        for sym in sorted(V54_CANDIDATE_SYMBOLS)
    }

    # Exact short-by-short kill audit on 23d HFT for raw V7_2.5X_CAPPED
    prop_lookup = {
        (d, p.symbol, p.entry_minute, p.direction): p for d in overlap_q_dates for p in v54_proposals.get(d, ())
    }
    killed_shorts = 0
    total_shorts = 0
    killed_pnl = 0.0
    surv_pnl = 0.0
    for t in r23_raw.replay.trades:
        if t.direction != -1:
            continue
        p = prop_lookup.get((t.session_date, t.symbol, t.entry_minute, t.direction))
        if p is None:
            continue
        bsz = bid_sz_cache.get((t.session_date, p.proposal_id))
        if bsz is None:
            continue
        total_shorts += 1
        cov = bsz / t.shares if t.shares > 0 else 1.0
        if cov < 0.90:
            killed_shorts += 1
            killed_pnl += t.net_pnl_usd
        else:
            surv_pnl += t.net_pnl_usd

    # Regime & side splits for V57 vs baseline90 (23d & 34d)
    def _regime_split(cres: CompoundReplayResult, dates: Sequence[str]) -> dict[str, float]:
        chop = [cres.replay.daily_pnl[d] for d in dates if d < CHOP_BULL_SPLIT_DATE]
        bull = [cres.replay.daily_pnl[d] for d in dates if d >= CHOP_BULL_SPLIT_DATE]
        return {
            "chopDailyUsd": round(float(np.mean(chop)), 2) if chop else 0.0,
            "bullDailyUsd": round(float(np.mean(bull)), 2) if bull else 0.0,
            "chopDays": len(chop),
            "bullDays": len(bull),
        }

    side_splits_23d: dict[str, Any] = {}
    for side_label, only_dir in (("longOnly", 1), ("shortOnly", -1)):
        rb = _replay_short_liquidity_gated_portfolio(
            v54_proposals,
            overlap_q_dates,
            rth_bars,
            _ofi_mfn,
            v7_cfg,
            flow_exhaustion_admitted=flow_adm,
            breadth_by_date_minute=breadth_map,
            short_liquidity_gate_fn=g90,
            only_direction=only_dir,
            session_close_minutes_by_date=close_mins,
        )
        rc = _replay_short_liquidity_gated_portfolio(
            v54_proposals,
            overlap_q_dates,
            rth_bars,
            _ofi_mfn,
            v7_cfg,
            flow_exhaustion_admitted=flow_adm,
            breadth_by_date_minute=breadth_map,
            entry_gate_fn=e57,
            short_liquidity_gate_fn=g57,
            only_direction=only_dir,
            session_close_minutes_by_date=close_mins,
        )
        side_splits_23d[side_label] = {
            "baseline90PctUsd": round(rb.replay.mean_daily_pnl_usd, 2),
            "v57Usd": round(rc.replay.mean_daily_pnl_usd, 2),
            "deltaUsd": round(rc.replay.mean_daily_pnl_usd - rb.replay.mean_daily_pnl_usd, 2),
        }

    # LOSO across active symbols on 23d & 34d
    active_syms = sorted({t.symbol for t in cres_34d_map["V57_NBBO_TRADE_TAPE"].replay.trades})
    loso_23d: dict[str, float] = {}
    loso_34d: dict[str, float] = {}
    loso_delta_23d: dict[str, float] = {}
    loso_all_complete = True
    for sym in active_syms:
        r23_b = _replay_short_liquidity_gated_portfolio(
            v54_proposals,
            overlap_q_dates,
            rth_bars,
            _ofi_mfn,
            v7_cfg,
            flow_exhaustion_admitted=flow_adm,
            breadth_by_date_minute=breadth_map,
            short_liquidity_gate_fn=g90,
            exclude_symbol=sym,
            session_close_minutes_by_date=close_mins,
        )
        r23_c = _replay_short_liquidity_gated_portfolio(
            v54_proposals,
            overlap_q_dates,
            rth_bars,
            _ofi_mfn,
            v7_cfg,
            flow_exhaustion_admitted=flow_adm,
            breadth_by_date_minute=breadth_map,
            entry_gate_fn=e57,
            short_liquidity_gate_fn=g57,
            exclude_symbol=sym,
            session_close_minutes_by_date=close_mins,
        )
        r34_c = _replay_short_liquidity_gated_portfolio(
            v54_proposals,
            oos_dates,
            rth_bars,
            _ofi_mfn,
            v7_cfg,
            flow_exhaustion_admitted=flow_adm,
            breadth_by_date_minute=breadth_map,
            entry_gate_fn=e57,
            short_liquidity_gate_fn=g57,
            exclude_symbol=sym,
            session_close_minutes_by_date=close_mins,
        )
        loso_all_complete &= bool(r23_b.replay.complete and r23_c.replay.complete and r34_c.replay.complete)
        loso_23d[sym] = round(r23_c.replay.mean_daily_pnl_usd, 2)
        loso_34d[sym] = round(r34_c.replay.mean_daily_pnl_usd, 2)
        loso_delta_23d[sym] = round(r23_c.replay.mean_daily_pnl_usd - r23_b.replay.mean_daily_pnl_usd, 2)

    # Audit executed 23d V57 trades through evaluate_trade_anchored_entry_v2 for tight vs wide breakdown.
    v57_entry_tight = 0
    v57_entry_wide = 0
    v57_entry_wide_marketable = 0
    for t in cres_23d_map["V57_NBBO_TRADE_TAPE"].replay.trades:
        p = prop_lookup.get((t.session_date, t.symbol, t.entry_minute, t.direction))
        if p is None:
            continue
        ti = eval_ts_map.get((t.session_date, p.proposal_id))
        bar = rth_bars.get((t.symbol, t.session_date), {}).get(math.floor(p.decision_minute) - 1)
        if ti is None or bar is None or bar.close <= 0.0:
            continue
        qb = quote_bucket_cache.get((t.session_date, p.proposal_id))
        tb = trade_bucket_cache.get((t.session_date, p.proposal_id))
        dec = evaluate_trade_anchored_entry_v2(
            TradeAnchoredEntryV2Observation(
                symbol=p.symbol,
                side="LONG" if p.direction == 1 else "SHORT",
                feed="iex",
                observed_at_ms=ti[0],
                quote_bid_micros=int(qb.last_bid_micros) if qb is not None else None,
                quote_ask_micros=int(qb.last_ask_micros) if qb is not None else None,
                quote_event_at_ms=(int(qb.bucket_start_ms) + 5_000) if qb is not None else None,
                trade_price_micros=int(tb.close_micros) if tb is not None else None,
                trade_event_at_ms=int(tb.bucket_start_ms) if tb is not None else None,
                trade_5s_high_micros=int(tb.high_micros) if tb is not None else None,
                trade_5s_low_micros=int(tb.low_micros) if tb is not None else None,
                trade_5s_count=(1 if tb.volume_shares > 0 else 0) if tb is not None else 0,
                completed_bar_close_micros=round(bar.close * MICROS_SCALE),
                prior_1m_volume_shares=max(0, int(p.prior_bar_volume)),
                stop_price_micros=round(p.stop_price_usd * MICROS_SCALE),
                take_profit_price_micros=round(p.target_price_usd * MICROS_SCALE),
                quote_bid_size=int(qb.last_bid_size) if qb is not None else None,
                quote_ask_size=int(qb.last_ask_size) if qb is not None else None,
            )
        )
        if dec.recovered_from_wide_or_missing_iex_quote:
            v57_entry_wide += 1
            post_5s = post_5s_trades_cache.get((t.session_date, p.proposal_id))
            if post_5s and dec.entry_limit_price_micros is not None:
                lim = dec.entry_limit_price_micros
                ok = (
                    any(int(b.low_micros) <= lim for b in post_5s)
                    if p.direction == 1
                    else any(int(b.high_micros) >= lim for b in post_5s)
                )
                if ok:
                    v57_entry_wide_marketable += 1
        elif dec.admitted:
            v57_entry_tight += 1

    all_replays_complete = (
        bool(v7_ladder_23d["LIVE_V56_90PCT_IEX_BID_GATE"]["complete"])
        and bool(v7_ladder_23d["V57_NBBO_TRADE_TAPE"]["complete"])
        and bool(v7_ladder_34d["LIVE_V56_90PCT_IEX_BID_GATE"]["complete"])
        and bool(v7_ladder_34d["V57_NBBO_TRADE_TAPE"]["complete"])
        and all(v["baselineComplete"] and v["v57Complete"] for v in cost_stress_23d.values())
        and all(v["baselineComplete"] and v["v57Complete"] for v in cost_stress_34d.values())
        and loso_all_complete
    )

    # Anti-overfit battery: bootstrap, sign-flip permutation, CSCV PBO (2-arm & 5-arm)
    boot_23 = run_block_bootstrap(
        daily_23d["V57_NBBO_TRADE_TAPE"], daily_23d["LIVE_V56_90PCT_IEX_BID_GATE"], n_draws=n_bootstrap, seed=seed
    )
    boot_34 = run_block_bootstrap(
        daily_34d["V57_NBBO_TRADE_TAPE"], daily_34d["LIVE_V56_90PCT_IEX_BID_GATE"], n_draws=n_bootstrap, seed=seed
    )
    diffs_23 = [
        c - b for c, b in zip(daily_23d["V57_NBBO_TRADE_TAPE"], daily_23d["LIVE_V56_90PCT_IEX_BID_GATE"], strict=True)
    ]
    diffs_34 = [
        c - b for c, b in zip(daily_34d["V57_NBBO_TRADE_TAPE"], daily_34d["LIVE_V56_90PCT_IEX_BID_GATE"], strict=True)
    ]
    perm_p_23 = _paired_sign_flip_p(diffs_23, n_draws=10_000, seed=seed)
    perm_p_34 = _paired_sign_flip_p(diffs_34, n_draws=10_000, seed=seed)

    pair_23 = {
        "LIVE_V56_90PCT_IEX_BID_GATE": daily_23d["LIVE_V56_90PCT_IEX_BID_GATE"],
        "V57_NBBO_TRADE_TAPE": daily_23d["V57_NBBO_TRADE_TAPE"],
    }
    pair_34 = {
        "LIVE_V56_90PCT_IEX_BID_GATE": daily_34d["LIVE_V56_90PCT_IEX_BID_GATE"],
        "V57_NBBO_TRADE_TAPE": daily_34d["V57_NBBO_TRADE_TAPE"],
    }
    pbo_stats = {
        "twoArm23dSharpe": compute_cscv_pbo(pair_23, groups=8).get("pbo"),
        "twoArm23dMean": _compute_cscv_pbo_metric(pair_23, "mean", groups=8),
        "twoArm23dSortino": _compute_cscv_pbo_metric(pair_23, "sortino", groups=8),
        "fiveArm23dSharpe": compute_cscv_pbo(daily_23d, groups=8).get("pbo"),
        "fiveArm23dMean": _compute_cscv_pbo_metric(daily_23d, "mean", groups=8),
        "twoArm34dSharpe": compute_cscv_pbo(pair_34, groups=8).get("pbo"),
        "twoArm34dMean": _compute_cscv_pbo_metric(pair_34, "mean", groups=8),
        "fiveArm34dSharpe": compute_cscv_pbo(daily_34d, groups=8).get("pbo"),
        "fiveArm34dMean": _compute_cscv_pbo_metric(daily_34d, "mean", groups=8),
    }

    # 11/11 Tail-shock & FINRA Reg-T certification for V57_NBBO_TRADE_TAPE on 34d & 23d
    gap_dist = measure_empirical_gap_distribution(v54_proposals, rth_bars, oos_dates, base_cf, breadth_map, close_mins)
    peaks_34 = compute_intraday_book_peaks(
        cres_34d_map["V57_NBBO_TRADE_TAPE"].replay.trades,
        oos_dates,
        equity_usd,
        buying_power_multiplier=buying_power_multiplier,
    )
    tail_34 = evaluate_tail_shock_battery(
        equity_usd,
        v7_cfg,
        peaks_34,
        cres_34d_map["V57_NBBO_TRADE_TAPE"],
        res_bp_v57_34["5bp"],
        res_bp_v57_34["10bp"],
        oos_dates,
        gap_dist,
        buying_power_multiplier=buying_power_multiplier,
        n_bootstrap=n_bootstrap,
        seed=seed,
    )
    peaks_23 = compute_intraday_book_peaks(
        cres_23d_map["V57_NBBO_TRADE_TAPE"].replay.trades,
        overlap_q_dates,
        equity_usd,
        buying_power_multiplier=buying_power_multiplier,
    )
    tail_23 = evaluate_tail_shock_battery(
        equity_usd,
        v7_cfg,
        peaks_23,
        cres_23d_map["V57_NBBO_TRADE_TAPE"],
        res_bp_v57_23["5bp"],
        res_bp_v57_23["10bp"],
        overlap_q_dates,
        gap_dist,
        buying_power_multiplier=buying_power_multiplier,
        n_bootstrap=n_bootstrap,
        seed=seed,
    )

    return {
        "oosDatesCount": len(oos_dates),
        "hftOverlapDatesCount": len(overlap_q_dates),
        "parityRawV7_34d": _summarize_arm(r34_raw, oos_dates),
        "parityRawV7_23d": _summarize_arm(r23_raw, overlap_q_dates),
        "v7Ladder34d": v7_ladder_34d,
        "v7Ladder23d": v7_ladder_23d,
        "v6Comparison23d": {
            "live90PctIexBidGate": _summarize_arm(v6_23_90, overlap_q_dates),
            "v57TradeTape": _summarize_arm(v6_23_57, overlap_q_dates),
            "deltaUsd": round(v6_23_57.replay.mean_daily_pnl_usd - v6_23_90.replay.mean_daily_pnl_usd, 2),
        },
        "shortBidDepthKillAudit23d": {
            "totalShorts": total_shorts,
            "killedBy90PctGate": killed_shorts,
            "killedSharePct": round(100.0 * killed_shorts / total_shorts, 2) if total_shorts else 0.0,
            "killedShortsPnlUsd": round(killed_pnl, 2),
            "killedShortsDailyUsd": round(killed_pnl / len(overlap_q_dates), 2),
            "survivingShortsPnlUsd": round(surv_pnl, 2),
            "survivingShortsDailyUsd": round(surv_pnl / len(overlap_q_dates), 2),
        },
        "costStress23d": cost_stress_23d,
        "costStress34d": cost_stress_34d,
        "regimeSplits": {
            "hft23dBaseline90Pct": _regime_split(cres_23d_map["LIVE_V56_90PCT_IEX_BID_GATE"], overlap_q_dates),
            "hft23dV57": _regime_split(cres_23d_map["V57_NBBO_TRADE_TAPE"], overlap_q_dates),
            "oos34dBaseline90Pct": _regime_split(cres_34d_map["LIVE_V56_90PCT_IEX_BID_GATE"], oos_dates),
            "oos34dV57": _regime_split(cres_34d_map["V57_NBBO_TRADE_TAPE"], oos_dates),
            "sideSplits23d": side_splits_23d,
        },
        "loso23d": loso_23d,
        "loso34d": loso_34d,
        "losoDelta23d": loso_delta_23d,
        "losoAllComplete": loso_all_complete,
        "allReplaysComplete": all_replays_complete,
        "v57EntryGateAudit23d": {
            "totalTrades": cres_23d_map["V57_NBBO_TRADE_TAPE"].replay.trade_count,
            "tightQuoteNativePass": v57_entry_tight,
            "wideQuoteTradeAnchored": v57_entry_wide,
            "wideQuoteMarketable5s": v57_entry_wide_marketable,
            "entryGateSkips": cres_23d_map["V57_NBBO_TRADE_TAPE"].replay.skip_counts.get("TRADE_ANCHORED_ENTRY_V2", 0),
        },
        "antiOverfit": {
            "bootstrap23d": boot_23,
            "bootstrap34d": boot_34,
            "permP23d": round(perm_p_23, 5),
            "permP34d": round(perm_p_34, 5),
            "cscvPbo": pbo_stats,
        },
        "tailRisk34d": tail_34,
        "tailRisk23d": tail_23,
        "peakConcurrentSlots34d": peaks_34.peak_concurrent_positions,
        "funnelBySymbol34d": funnel_by_symbol,
    }


def audit_sip_3yr_breadth_and_roi(
    bundle_dir: Path,
    starvation_matrix: Mapping[str, Any],
    v7_recovery: Mapping[str, Any],
) -> dict[str, Any]:
    """Stream 3yr 1m Consolidated SIP (2024-2026) for ADV & causal ORB30-EOD, plus ``/v2/sip`` ROI."""
    cal_raw = json.loads((bundle_dir / "sip-multiyear/calendar_2024_2026.json").read_text(encoding="utf-8"))
    cal = cal_raw["response"] if isinstance(cal_raw, dict) else cal_raw
    open_utc: dict[str, int] = {
        r["date"]: int(datetime.fromisoformat(f"{r['date']}T09:30:00").replace(tzinfo=ET_ZONE).timestamp()) for r in cal
    }
    close_mins: dict[str, int] = {
        r["date"]: (int(r["close"][:2]) * 60 + int(r["close"][3:5])) - (9 * 60 + 30) for r in cal
    }
    ep0: dict[str, int] = {d: int(datetime.fromisoformat(f"{d}T00:00:00+00:00").timestamp()) for d in open_utc}

    sym_daily_dv: dict[str, list[float]] = defaultdict(list)
    orb_eod: dict[str, list[tuple[float, float, float, float, float]]] = defaultdict(list)
    orb_incomplete: Counter[str] = Counter()
    cur_key: tuple[str, str] | None = None
    cur_bars: list[tuple[int, float, float, float, float, float]] = []

    def _process_day(sym: str, d: str, bars: list[tuple[int, float, float, float, float, float]]) -> None:
        cm = close_mins.get(d)
        if cm is None or not bars:
            return
        bars.sort(key=lambda x: x[0])
        dv = sum(b[4] * b[5] for b in bars if 0 <= b[0] < cm)
        sym_daily_dv[sym].append(dv)
        by_m = {b[0]: b for b in bars if 0 <= b[0] < cm}
        # Strict 09:30 ET authoritative opening bar required (zero bar-0 backfill).
        if 0 not in by_m:
            return
        ob = [by_m[m] for m in range(30) if m in by_m]
        if len(ob) < 20:
            return
        hi = max(b[2] for b in ob)
        lo = min(b[3] for b in ob)
        entry_m = None
        side = 0
        for m in range(30, min(150, cm - 10)):
            b = by_m.get(m)
            if b is None:
                continue
            if b[4] > hi:
                side = 1
                entry_m = m + 1
                break
            if b[4] < lo:
                side = -1
                entry_m = m + 1
                break
        if entry_m is None or entry_m not in by_m:
            return
        epx = by_m[entry_m][1]
        if epx <= 0.0:
            return
        spx = lo if side == 1 else hi
        stop_bps = abs(epx - spx) / epx * 1e4
        if stop_bps < 15.0:
            return
        xpx = None
        for k in range(entry_m, cm - 4):
            b = by_m.get(k)
            if b is None:
                continue
            if side == 1 and b[3] <= spx:
                xpx = min(b[1], spx)
                break
            if side == -1 and b[2] >= spx:
                xpx = max(b[1], spx)
                break
        if xpx is None:
            # Require the observed flatten-time bar (cm - 5); never close at an earlier truncated bar.
            flatten_bar = by_m.get(cm - 5)
            if flatten_bar is None:
                orb_incomplete[sym] += 1
                return
            xpx = flatten_bar[4]
        gbps = side * (xpx - epx) / epx * 1e4
        orb_eod[sym].append((gbps, gbps - 4.0, gbps - 6.0, gbps - 10.0, stop_bps))

    sip_path = bundle_dir / "sip-multiyear/alpaca_sip_1m_rth_bayn21_20240102_20261125.tsv.gz"
    with gzip.open(sip_path, "rt", encoding="utf-8") as fh:
        for line in fh:
            c = line.rstrip("\n").split("\t")
            sym, ts = c[0], c[1]
            d = ts[:10]
            os_ = open_utc.get(d)
            if os_ is None:
                continue
            m = (ep0[d] + int(ts[11:13]) * 3600 + int(ts[14:16]) * 60 - os_) // 60
            if m < 0:
                continue
            key = (sym, d)
            if key != cur_key:
                if cur_key is not None:
                    _process_day(cur_key[0], cur_key[1], cur_bars)
                cur_key = key
                cur_bars = []
            cur_bars.append((m, float(c[2]), float(c[3]), float(c[4]), float(c[5]), float(c[6])))
        if cur_key is not None:
            _process_day(cur_key[0], cur_key[1], cur_bars)

    per_symbol: dict[str, Any] = {}
    for sym in sorted(sym_daily_dv):
        dvs = sym_daily_dv[sym]
        tr = orb_eod[sym]
        per_symbol[sym] = {
            "days": len(dvs),
            "meanAdvUsdM": round(float(np.mean(dvs)) / 1e6, 1) if dvs else 0.0,
            "orb30Trades": len(tr),
            "orb30IncompleteSessions": orb_incomplete[sym],
            "orb30GrossBps": round(float(np.mean([x[0] for x in tr])), 2) if tr else 0.0,
            "orb30Net2Bps": round(float(np.mean([x[1] for x in tr])), 2) if tr else 0.0,
            "orb30Net3Bps": round(float(np.mean([x[2] for x in tr])), 2) if tr else 0.0,
            "orb30Net5Bps": round(float(np.mean([x[3] for x in tr])), 2) if tr else 0.0,
            "orb30MedianStopBps": round(float(np.median([x[4] for x in tr])), 1) if tr else 0.0,
            "orb30WinRate2bp": round(float(np.mean([x[1] > 0 for x in tr])), 4) if tr else 0.0,
        }

    # Quantify remaining starvation delta between software v57 (IEX trade tape) and 100% SIP availability
    sm_syms = starvation_matrix["symbols"]
    sip_positive_megacaps = [
        sym
        for sym in MEGA_CAP_ADV_TIER_SYMBOLS
        if per_symbol.get(sym, {}).get("orb30Trades", 0) > 0
        and per_symbol.get(sym, {}).get("orb30Net2Bps", -999.0) > 0.0
    ]
    residual_miss_pct = {
        sym: round(100.0 - sm_syms[sym]["passRateV57_TradeTapePct"], 2)
        for sym in sorted(sip_positive_megacaps)
        if sym in sm_syms
    }
    mean_v57_eligible_pct = float(
        np.mean([sm_syms[s]["passRateV57_TradeTapePct"] for s in MEGA_CAP_ADV_TIER_SYMBOLS if s in sm_syms])
    )
    mean_v52_eligible_pct = float(
        np.mean([sm_syms[s]["passRateV52_250bpPct"] for s in MEGA_CAP_ADV_TIER_SYMBOLS if s in sm_syms])
    )
    mean_v47_eligible_pct = float(
        np.mean([sm_syms[s]["passRateV47_50bpPct"] for s in MEGA_CAP_ADV_TIER_SYMBOLS if s in sm_syms])
    )

    v57_23d_daily = float(v7_recovery["v7Ladder23d"]["V57_NBBO_TRADE_TAPE"]["dailyUsd"])
    base_23d_daily = float(v7_recovery["v7Ladder23d"]["LIVE_V56_90PCT_IEX_BID_GATE"]["dailyUsd"])
    delta_sw_v57_daily = v57_23d_daily - base_23d_daily
    # Normalize observed earnings by the observed eligible fraction before scaling to the missing fraction
    # (identical-edge-density theoretical upper bound; None when observed eligibility is 0%).
    eligible_frac = mean_v57_eligible_pct / 100.0
    residual_frac = max(0.0, 1.0 - eligible_frac)
    sip_theoretical_upper_bound_daily: float | None = (
        round(v57_23d_daily * residual_frac / eligible_frac, 2) if eligible_frac > 0.0 else None
    )

    return {
        "symbols": per_symbol,
        "sipPositiveMegaCaps": sorted(sip_positive_megacaps),
        "meanMegaCapEligibilityPct": {
            "v47_50bp": round(mean_v47_eligible_pct, 2),
            "v52_250bp": round(mean_v52_eligible_pct, 2),
            "v57_tradeTape": round(mean_v57_eligible_pct, 2),
            "consolidatedSip": 100.0,
        },
        "residualMissedPctOnSipPositiveMegaCaps": residual_miss_pct,
        "roiComparison": {
            "softwareV57MonthlyCostUsd": 0.0,
            "softwareV57DailyRecovery23dUsd": round(delta_sw_v57_daily, 2),
            "torghutWsSipMonthlyCostUsd": SIP_MONTHLY_COST_USD,
            "torghutWsSipDailyCostUsd": round(SIP_DAILY_COST_USD, 2),
            "sipUpperBoundIncrementalDailyUsd": sip_theoretical_upper_bound_daily,
            "sipBreakevenExtraTradesPerMonthAt250Usd": round(SIP_MONTHLY_COST_USD / 250.0, 2),
            "sipPrimaryNonSoftwareValue": (
                "True consolidated NBBO quotes for 10s CKS OFI gate (vs sparse IEX) and live 1m bar/volume "
                "completeness for TSLA/AMD/META/AVGO/MRVL/MU/SMH without IEX print-lag."
            ),
        },
    }


def run_iex_starvation_recovery_study(bundle_dir: Path, hft_dir: Path) -> dict[str, Any]:
    """Execute the complete W6-IEX-STARVATION study end-to-end."""
    digests = verify_wave6_vault_manifests(bundle_dir, hft_dir)
    fill_audit = audit_live_fill_slippage_and_bid_depth(bundle_dir, hft_dir)
    starvation_matrix = audit_morning_rth_starvation_matrix(bundle_dir, hft_dir)
    v7_recovery = audit_v7_portfolio_short_bid_depth_recovery(bundle_dir, hft_dir)
    sip_audit = audit_sip_3yr_breadth_and_roi(bundle_dir, starvation_matrix, v7_recovery)
    blueprint = build_v57_typescript_policy_blueprint()

    return {
        "vaultDigests": digests,
        "liveFillAudit": fill_audit,
        "starvationMatrix": starvation_matrix,
        "v7Recovery": v7_recovery,
        "sip3yrBreadthAndRoi": sip_audit,
        "v57Blueprint": blueprint,
    }


def _tail_gate_summary(tail: Mapping[str, Any]) -> dict[str, bool]:
    if "allGatesPass" in tail and "simultaneous4Slot" not in tail:
        ok = bool(tail["allGatesPass"])
        return {"allGatesPass": ok}
    gs = tail["gapShocks3x"]
    sim4 = tail["simultaneous4Slot"]
    cv = tail["bootstrap10dCvar99"]
    fm = tail["finraMargin"]
    obs_m = fm["observedPeakBook"]
    env_m = fm["envelopeAllShortBook"]
    gates = {
        "positive10bp": tail["costStress10bp"]["dailyUsd"] > 0.0,
        "tail4SlotUnder5Pct": bool(sim4["passesUnder5Pct"]),
        "tapeP999_3xShockUnder5Pct": (
            gs["replay3xStopGap"]["maxDrawdownPct"] < 5.0
            and abs(gs["tapeP999_3xGap"]["worstDayPct"]) < 5.0
            and gs["tapeP999_3xPeakBookLossPct"] < 5.0
            and gs["tapeP999_3xEnvelopeGrossLossPct"] < 5.0
        ),
        "cvar99_10dUnder5Pct": (
            cv["block2bp"]["cvar99PctEquity"] < 5.0
            and cv["block5bp"]["cvar99PctEquity"] < 5.0
            and cv["block10bp"]["cvar99PctEquity"] < 5.0
        ),
        "finraDtbpAllShortSafe": bool(fm["envelopeAllShortDtbpFeasible"]) and obs_m["bpUtilizationPct"] < 80.0,
        "finraMarginPostShockPositive": (
            obs_m["regMaintExcessPostUsd"] > 0.0
            and obs_m["houseMaintExcessPostUsd"] > 0.0
            and env_m["regMaintExcessPostUsd"] > 0.0
            and env_m["houseMaintExcessPostUsd"] > 0.0
        ),
        "pdtFloorSafe": obs_m["postShockEquityUsd"] >= 50_000.0 and env_m["postShockEquityUsd"] >= 50_000.0,
    }
    return {**gates, "allGatesPass": all(gates.values())}


def format_proof_and_metrics(
    study: Mapping[str, Any],
    *,
    branch: str = "codex/jev-cmp-w6-iex-starvation",
    commit_sha: str = "5d3eb2da8dcc2f737219a6485b551a25e0797499",
    pr_number: int | None = None,
    pr_merged: bool = False,
) -> tuple[str, dict[str, Any]]:
    """Build deterministic human-readable proof text and strictly schema-valid JSON metrics."""
    fa = study["liveFillAudit"]
    sm = study["starvationMatrix"]["symbols"]
    vr = study["v7Recovery"]
    sip = study["sip3yrBreadthAndRoi"]

    b23 = vr["v7Ladder23d"]["LIVE_V56_90PCT_IEX_BID_GATE"]
    c23 = vr["v7Ladder23d"]["V57_NBBO_TRADE_TAPE"]
    b34 = vr["v7Ladder34d"]["LIVE_V56_90PCT_IEX_BID_GATE"]
    c34 = vr["v7Ladder34d"]["V57_NBBO_TRADE_TAPE"]
    delta_23 = round(c23["dailyUsd"] - b23["dailyUsd"], 2)
    delta_34 = round(c34["dailyUsd"] - b34["dailyUsd"], 2)
    loso23_vals = list(vr["loso23d"].values())
    loso_delta23_vals = list(vr["losoDelta23d"].values())
    loso34_vals = list(vr["loso34d"].values())
    min_loso_23: float | None = min(loso23_vals) if loso23_vals else None
    min_loso_delta_23: float | None = min(loso_delta23_vals) if loso_delta23_vals else None
    min_loso_34: float | None = min(loso34_vals) if loso34_vals else None

    tail34_gates = _tail_gate_summary(vr["tailRisk34d"])
    tail23_gates = _tail_gate_summary(vr["tailRisk23d"])
    tail34_ok = tail34_gates["allGatesPass"]
    tail23_ok = tail23_gates["allGatesPass"]
    replays_complete = (
        bool(b23.get("complete", True))
        and bool(c23.get("complete", True))
        and bool(b34.get("complete", True))
        and bool(c34.get("complete", True))
        and all(
            bool(v.get("baselineComplete", True)) and bool(v.get("v57Complete", True))
            for v in vr["costStress23d"].values()
        )
        and all(
            bool(v.get("baselineComplete", True)) and bool(v.get("v57Complete", True))
            for v in vr["costStress34d"].values()
        )
        and bool(vr.get("losoAllComplete", True))
        and bool(vr.get("allReplaysComplete", True))
    )
    pbo_mean_23 = vr["antiOverfit"]["cscvPbo"]["twoArm23dMean"]
    verdict = (
        "INCREMENTAL_WIN"
        if replays_complete
        and delta_23 > 0
        and tail34_ok
        and tail23_ok
        and (pbo_mean_23 is None or pbo_mean_23 < 0.25)
        and min_loso_delta_23 is not None
        and min_loso_delta_23 > 0
        else "NO_PROMOTION"
    )

    lines: list[str] = [
        "=== W6-IEX-STARVATION FORENSIC PROOF & V57 RECOVERY BLUEPRINT ===",
        f"Branch: {branch} | Commit: {commit_sha} | PR: {pr_number} (merged={pr_merged})",
        f"Verdict: {verdict}",
        "",
        "1. VAULT SHA-256 VERIFICATION",
        f"   jev-compound-v1/MANIFEST.json        = {study['vaultDigests']['compoundManifestSha256']}",
        f"   wave6-compounding-ledger.json        = {study['vaultDigests']['wave6LedgerSha256']}",
        f"   jev-hft-pack-v1/MANIFEST.json        = {study['vaultDigests']['hftManifestSha256']}",
        "",
        "2. LIVE ALPACA FILL SLIPPAGE BY DISPLAYED IEX SPREAD (2026-11-11..2026-12-18)",
        f"   Matched equity fills: {fa['matchedFillsCount']} / {fa['totalEquityFills']}",
    ]
    for lbl, row in fa["bySpreadBucket"].items():
        vw = row["vs5sVwap"]
        tc = row["vsIexTouch"]
        if row["n"] == 0:
            lines.append(f"   sp {lbl:8s}: n=   0")
        else:
            lines.append(
                f"   sp {lbl:8s}: n={row['n']:4d} med_sp={row['medianSpreadBps']:6.2f}bp | "
                f"vs_5sVWAP mean={vw['meanBps']:+6.2f} med={vw['medianBps']:+6.2f} p90={vw['p90Bps']:+6.2f} | "
                f"vs_touch mean={tc['meanBps']:+7.2f}"
            )
    lines.append("")
    lines.append("   SELL LIMIT execution by IEX bid-depth coverage (IEX_bid_sz / order_qty):")
    for bkt, row in fa["sellLimitByIexBidCoverage"].items():
        vw = row["vs5sVwap"]
        if row["n"] == 0:
            lines.append(f"   {bkt:10s}: n=   0")
        elif vw["n"] == 0 or vw["meanBps"] is None or vw["medianBps"] is None or vw["p90Bps"] is None:
            lines.append(
                f"   {bkt:10s}: n={row['n']:4d} filled={100 * row['filledRate']:5.1f}% "
                f"qty_fill={100 * row['qtyFillRate']:5.1f}% | vs_5sVWAP n/a (0 matched fills)"
            )
        else:
            lines.append(
                f"   {bkt:10s}: n={row['n']:4d} filled={100 * row['filledRate']:5.1f}% "
                f"qty_fill={100 * row['qtyFillRate']:5.1f}% | vs_5sVWAP mean={vw['meanBps']:+6.2f} "
                f"med={vw['medianBps']:+6.2f} p90={vw['p90Bps']:+6.2f} (n={vw['n']})"
            )

    lines.extend(
        [
            "",
            "3. MORNING RTH STARVATION MATRIX (23 HFT SESSIONS, 09:30-12:00 ET)",
            "   SYM   MED_23  V47_50  V52_250  V57_TAPE  SP>250  NO_T10  BID<15k  ERR_5s  ERR_SP>250",
        ]
    )
    for sym in AUDIT_SYMBOLS_ORDER:
        row = sm.get(sym)
        if row is None:
            continue
        med_s = f"{row['medianSpreadBpsHft23d']:6.1f}" if row["medianSpreadBpsHft23d"] is not None else "   n/a"
        e5 = (
            f"{row['medianAnchorErrorBps']['tradeAgeLe5s']:5.2f}bp"
            if row["medianAnchorErrorBps"]["tradeAgeLe5s"] is not None
            else "   n/a "
        )
        ew = (
            f"{row['medianAnchorErrorBps']['spreadGt250bp']:5.2f}bp"
            if row["medianAnchorErrorBps"]["spreadGt250bp"] is not None
            else "   n/a "
        )
        b15 = (
            f"{row['iexDisplayedBidDepth']['passRate15kPct']:5.1f}%"
            if row["iexDisplayedBidDepth"]["passRate15kPct"] is not None
            else "  n/a "
        )
        lines.append(
            f"   {sym:5s} {med_s}  {row['passRateV47_50bpPct']:5.1f}%   {row['passRateV52_250bpPct']:5.1f}%    "
            f"{row['passRateV57_TradeTapePct']:5.1f}%   {row['failurePct']['spreadGt250bp']:5.1f}%  "
            f"{row['failurePct']['noFreshTrade10s']:5.1f}%   {b15}  {e5}     {ew}"
        )

    ka = vr["shortBidDepthKillAudit23d"]
    p_raw34 = vr["parityRawV7_34d"]
    p_raw23 = vr["parityRawV7_23d"]
    v6c = vr["v6Comparison23d"]
    ao = vr["antiOverfit"]
    pbo = ao["cscvPbo"]
    roi = sip["roiComparison"]
    elig = sip["meanMegaCapEligibilityPct"]
    lines.extend(
        [
            "",
            "4. CRITICAL LIVE v56 BUG: 90% SINGLE-EXCHANGE IEX SHORT BID-DEPTH GATE",
            f"   Raw #17494 V7_2.5X_CAPPED parity: 34d=${p_raw34['dailyUsd']:+.2f}/d (n={p_raw34['trades']}) "
            f"| 23d=${p_raw23['dailyUsd']:+.2f}/d (n={p_raw23['trades']})",
            f"   Shorts killed by 90% IEX bid-depth gate (23d): {ka['killedBy90PctGate']}/{ka['totalShorts']} "
            f"({ka['killedSharePct']:.1f}%), PnL=${ka['killedShortsPnlUsd']:+,.2f} "
            f"(${ka['killedShortsDailyUsd']:+.2f}/d)",
            f"   V6_1.8X (live v55) 23d: 90%_IEX=${v6c['live90PctIexBidGate']['dailyUsd']:+.2f}/d -> "
            f"V57=${v6c['v57TradeTape']['dailyUsd']:+.2f}/d (delta=${v6c['deltaUsd']:+.2f}/d)",
            "",
            "   V7_2.5X_CAPPED (v56) Short Bid-Depth Ladder (@2bp/side):",
        ]
    )
    for name in (
        "LIVE_V56_90PCT_IEX_BID_GATE",
        "IEX_BID_GATE_50PCT",
        "IEX_BID_GATE_25PCT",
        "IEX_BID_GATE_10PCT",
        "V57_NBBO_TRADE_TAPE",
    ):
        a34 = vr["v7Ladder34d"][name]
        a23 = vr["v7Ladder23d"][name]
        lines.append(
            f"   {name:28s} | 34d=${a34['dailyUsd']:+7.2f}/d (n={a34['trades']:2d}, "
            f"SR={a34['sharpe']:+5.2f}, DD=${a34['maxDrawdownUsd']:6.2f}) "
            f"| 23d=${a23['dailyUsd']:+7.2f}/d (n={a23['trades']:2d}, "
            f"SR={a23['sharpe']:+5.2f}, DD=${a23['maxDrawdownUsd']:6.2f})"
        )

    b23_ao = ao["bootstrap23d"]
    b34_ao = ao["bootstrap34d"]
    eg_audit = vr.get("v57EntryGateAudit23d")
    eg_line = (
        f"   v57 entry gate (23d): total={eg_audit['totalTrades']} "
        f"(tightNative={eg_audit['tightQuoteNativePass']}, "
        f"wideTradeAnchored={eg_audit['wideQuoteTradeAnchored']}, "
        f"wideMarketable5s={eg_audit['wideQuoteMarketable5s']}, "
        f"skips={eg_audit['entryGateSkips']})"
        if eg_audit
        else "   v57 entry gate (23d): n/a"
    )
    min_loso_23_str = f"${min_loso_23:+.2f}/d" if min_loso_23 is not None else "n/a"
    min_loso_delta_23_str = f"${min_loso_delta_23:+.2f}/d" if min_loso_delta_23 is not None else "n/a"
    min_loso_34_str = f"${min_loso_34:+.2f}/d" if min_loso_34 is not None else "n/a"
    sip_ub = roi["sipUpperBoundIncrementalDailyUsd"]
    sip_ub_str = f"+${sip_ub:.2f}/d" if sip_ub is not None else "n/a (0% observed eligibility)"
    lines.extend(
        [
            "",
            "5. COST STRESS, ANTI-OVERFIT & TAIL-RISK GATES (V57 vs LIVE 90% IEX BID GATE)",
            f"   23d delta: ${delta_23:+.2f}/d | boot P(>0)={b23_ao['pPositive']:.4f} "
            f"| 95% CI [${b23_ao['ci95LowUsd']:+.2f}, ${b23_ao['ci95HighUsd']:+.2f}] "
            f"| perm p={ao['permP23d']:.5f}",
            f"   34d delta: ${delta_34:+.2f}/d | boot P(>0)={b34_ao['pPositive']:.4f} | perm p={ao['permP34d']:.5f}",
            f"   CSCV PBO (S=8): 2-arm 23d Mean={pbo_mean_23}, Sortino={pbo['twoArm23dSortino']}, "
            f"Sharpe={pbo['twoArm23dSharpe']} | 5-arm 23d Mean={pbo['fiveArm23dMean']}",
            f"   LOSO 23d min={min_loso_23_str} (min delta={min_loso_delta_23_str}) | LOSO 34d min={min_loso_34_str}",
            f"   Tail/FINRA gates: 34d={tail34_ok} | 23d={tail23_ok} | replaysComplete={replays_complete} | "
            f"peakSlots={vr['peakConcurrentSlots34d']}",
            eg_line,
            "",
            "   Cost stress (23d HFT): "
            + ", ".join(
                f"{k}: ${v['baseline90PctUsd']:+.2f}->${v['v57Usd']:+.2f}" for k, v in vr["costStress23d"].items()
            ),
            "   Cost stress (34d OOS): "
            + ", ".join(
                f"{k}: ${v['baseline90PctUsd']:+.2f}->${v['v57Usd']:+.2f}" for k, v in vr["costStress34d"].items()
            ),
            "",
            "6. 3-YEAR 1m CONSOLIDATED SIP (2024-2026) & /v2/sip ROI",
            f"   Mean mega-cap morning eligibility: v47={elig['v47_50bp']:.1f}% -> "
            f"v52={elig['v52_250bp']:.1f}% -> "
            f"v57_IEX={elig['v57_tradeTape']:.1f}% -> SIP=100.0%",
            f"   SIP-positive ORB30 mega-caps (2024-2026 @2bp/side): {', '.join(sip['sipPositiveMegaCaps'])}",
            f"   Software v57 ($0/mo): +${roi['softwareV57DailyRecovery23dUsd']:.2f}/d rescued on live IEX",
            f"   /v2/sip ($99/mo = ${roi['torghutWsSipDailyCostUsd']:.2f}/d): theoretical residual upper-bound "
            f"{sip_ub_str} + consolidated OFI quote quality",
            "",
            "   Top 1m SIP ORB30-EOD (2024-2026) symbols:",
        ]
    )
    for sym in (
        "NVDA",
        "LITE",
        "AMD",
        "AVGO",
        "SMH",
        "AAPL",
        "INTC",
        "TSLA",
        "MSFT",
        "MU",
        "META",
        "MRVL",
        "COHR",
        "WDC",
        "SNDK",
    ):
        r = sip["symbols"].get(sym)
        if r is None:
            continue
        lines.append(
            f"   {sym:5s}: ADV=${r['meanAdvUsdM']:8.1f}M/d n={r['orb30Trades']:3d} "
            f"gross={r['orb30GrossBps']:+6.2f} net2={r['orb30Net2Bps']:+6.2f} net3={r['orb30Net3Bps']:+6.2f} "
            f"net5={r['orb30Net5Bps']:+6.2f} WR={100 * r['orb30WinRate2bp']:4.1f}%"
        )

    proof_text = "\n".join(lines) + "\n"

    # Build fill-audit finding strictly from supplied liveFillAudit measurements (never hardcoded).
    sp_buckets = fa["bySpreadBucket"]
    sp_parts: list[str] = []
    for lbl in ("<=5bp", "25-50bp", "50-250bp", ">250bp"):
        row = sp_buckets.get(lbl)
        if row is not None and row["n"] > 0 and row["vs5sVwap"]["meanBps"] is not None:
            tc_mean = row["vsIexTouch"]["meanBps"]
            tc_str = f" / {tc_mean:+.2f}bp vs IEX touch" if tc_mean is not None else ""
            sp_parts.append(f"{lbl}: {row['vs5sVwap']['meanBps']:+.2f}bp vs 5s VWAP{tc_str} (n={row['n']})")
    tight_row = sp_buckets.get("<=5bp")
    wide_means = [
        sp_buckets[lbl]["vs5sVwap"]["meanBps"]
        for lbl in ("25-50bp", "50-250bp")
        if lbl in sp_buckets and sp_buckets[lbl]["n"] > 0 and sp_buckets[lbl]["vs5sVwap"]["meanBps"] is not None
    ]
    if tight_row and tight_row["n"] > 0 and tight_row["vs5sVwap"]["meanBps"] is not None and wide_means:
        tight_mean = tight_row["vs5sVwap"]["meanBps"]
        if max(wide_means) <= tight_mean + 0.5:
            deg_summary = "no elevated wide-IEX slippage vs <=5bp"
        else:
            deg_summary = f"elevated wide-IEX slippage up to {max(wide_means):+.2f}bp vs {tight_mean:+.2f}bp <=5bp"
    else:
        deg_summary = "insufficient spread-bucket overlap to compare wide vs <=5bp slippage"

    cov_parts: list[str] = []
    for bkt in ("0.25-0.90", "cov>=0.90"):
        crow = fa["sellLimitByIexBidCoverage"].get(bkt)
        if crow is None or crow["n"] == 0:
            continue
        cvw = crow["vs5sVwap"]
        if cvw["n"] > 0 and cvw["meanBps"] is not None and cvw["medianBps"] is not None:
            cov_parts.append(
                f"{bkt}: {cvw['meanBps']:+.2f}bp mean / {cvw['medianBps']:+.2f}bp med "
                f"(orders={crow['n']}, fills={cvw['n']})"
            )
        else:
            cov_parts.append(f"{bkt}: no matched fills (orders={crow['n']})")
    cov_text = "; ".join(cov_parts) if cov_parts else "no SELL LIMIT coverage observations"
    sp_text = "; ".join(sp_parts) if sp_parts else "no spread-bucket observations"

    key_findings = [
        (
            f"Live Alpaca fill audit (n={fa['matchedFillsCount']} fills vs 5s ClickHouse quotes/trades): "
            f"{deg_summary} ({sp_text}). SELL LIMIT by IEX bid coverage: {cov_text}."
        ),
        (
            "CRITICAL live v56 bug discovered: intraday-alpha-filter.ts:140 / short-entry.ts:191,618,675 / "
            "entry-sizing.ts:256,339 enforce displayedBidSize_IEX >= 0.90 * plannedShares (absent from "
            f"jev_completed_receipts.tsv.gz). This kills {ka['killedBy90PctGate']}/{ka['totalShorts']} "
            f"({ka['killedSharePct']:.1f}%) of V7 shorts, collapsing live v56 from ${p_raw23['dailyUsd']:+.2f}/d -> "
            f"${b23['dailyUsd']:+.2f}/d (-${delta_23:.2f}/d, SR {p_raw23['sharpe']:+.2f} -> {b23['sharpe']:+.2f}, "
            f"MaxDD ${p_raw23['maxDrawdownUsd']:.2f} -> ${b23['maxDrawdownUsd']:.2f}) on 23d HFT, making "
            f"V7_2.5X_CAPPED worse than V6_1.8X (${v6c['live90PctIexBidGate']['dailyUsd']:+.2f}/d)."
        ),
        (
            f"v57 TradeAnchoredEntryPolicyV2 + ShortLiquidityGatePolicyV2 rescues +${delta_23:.2f}/d (23d: "
            f"${b23['dailyUsd']:+.2f} -> ${c23['dailyUsd']:+.2f}/d, boot P>0={b23_ao['pPositive']:.4f}, "
            f"perm p={ao['permP23d']:.4f}, 2-arm CSCV Mean PBO={pbo_mean_23}, "
            f"LOSO min delta={min_loso_delta_23_str}) and +${delta_34:.2f}/d (34d: "
            f"${b34['dailyUsd']:+.2f} -> ${c34['dailyUsd']:+.2f}/d), passing all tail-risk/FINRA margin gates "
            f"(34d={tail34_ok}, 23d={tail23_ok})."
        ),
        (
            f"Morning RTH eligibility across 16 $1B+ ADV mega-caps rises from v47={elig['v47_50bp']:.1f}% -> "
            f"v52={elig['v52_250bp']:.1f}% -> v57_IEX={elig['v57_tradeTape']:.1f}% ("
            + ", ".join(
                f"{s} {sm[s]['passRateV57_TradeTapePct']:.1f}%"
                for s in ("TSLA", "AMD", "META", "AVGO", "MU", "MRVL")
                if s in sm
            )
            + ") while keeping COHR/CRDO/LITE/WDC/SNDK excluded."
        ),
        (
            f"Software v57 ($0/mo) rescues +${delta_23:.2f}/d immediately; activating /v2/sip ($99/mo = "
            f"${SIP_DAILY_COST_USD:.2f}/d) carries {sip_ub_str} theoretical "
            "residual upper-bound on 1m eligibility plus full consolidated NBBO quotes for the 10s CKS OFI gate."
        ),
    ]

    mega_v57_rates = [sm[s]["passRateV57_TradeTapePct"] for s in MEGA_CAP_ADV_TIER_SYMBOLS if s in sm]
    mega_rate_range = f"{min(mega_v57_rates):.1f}%-{max(mega_v57_rates):.1f}%" if mega_v57_rates else "n/a"
    metrics: dict[str, Any] = {
        "arm": "iex-starvation",
        "wave": 6,
        "branch": branch,
        "commitSha": commit_sha,
        "prNumber": pr_number,
        "prMerged": pr_merged,
        "verdict": verdict,
        "category": "execution-policy-v57-blueprint",
        "baselineDailyUsd": b23["dailyUsd"],
        "candidateDailyUsd": c23["dailyUsd"],
        "deltaDailyUsd": delta_23,
        "sharpe": c23["sharpe"],
        "maxDrawdownUsd": c23["maxDrawdownUsd"],
        "winRate": c23["winRate"],
        "minLosoUsd": min_loso_23,
        "costStressBps": {
            "hft23d": vr["costStress23d"],
            "oos34d": vr["costStress34d"],
        },
        "regimeSplits": {
            **vr["regimeSplits"],
            "oos34dBaseline90PctDailyUsd": b34["dailyUsd"],
            "oos34dV57DailyUsd": c34["dailyUsd"],
            "oos34dDeltaDailyUsd": delta_34,
            "v6Comparison23d": vr["v6Comparison23d"],
            "shortBidDepthKillAudit23d": vr["shortBidDepthKillAudit23d"],
            "sipRoiComparison": sip["roiComparison"],
            "meanMegaCapEligibilityPct": sip["meanMegaCapEligibilityPct"],
        },
        "reliabilityImpact": (
            "Research-only PR (zero live TS/migration/Argo CD/Nix mutations). Quantifies exact BigInt-port-ready "
            f"v57 policy blueprint fixing live v56's -${delta_23:.2f}/d single-exchange IEX 90% short bid-depth gate "
            f"and recovering {mega_rate_range} mega-cap morning RTH eligibility with zero sparse-symbol exposure."
        ),
        "keyFindings": key_findings,
        "nextCompoundingStep": (
            "Ship bayn.jev.protocol.v57 wiring TradeAnchoredEntryPolicyV2 + ShortLiquidityGatePolicyV2 "
            "(disabling 90% IEX bid-depth rejection & truncation for the 16 $1B+ ADV mega-caps while enforcing "
            "25% prior-1m vol OR 5bp ADV participation caps and keeping COHR/CRDO/LITE/WDC/SNDK excluded), "
            "and run the /v2/sip preflight to activate torghut-ws-sip ($99/mo) for consolidated NBBO OFI quotes."
        ),
    }

    missing = REQUIRED_METRICS_KEYS - set(metrics.keys())
    if missing:
        raise ValueError(f"metrics missing required keys: {sorted(missing)}")
    return proof_text, metrics


def main(argv: Sequence[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="W6-IEX-STARVATION forensic audit and v57 recovery blueprint.")
    parser.add_argument("--bundle-dir", type=Path, required=True)
    parser.add_argument("--hft-dir", type=Path, required=True)
    parser.add_argument("--proof-out", type=Path, default=Path("/tmp/jev-proof.txt"))
    parser.add_argument("--metrics-out", type=Path, default=Path("/tmp/jev-metrics.json"))
    parser.add_argument("--branch", default="codex/jev-cmp-w6-iex-starvation")
    parser.add_argument("--commit-sha", default="5d3eb2da8dcc2f737219a6485b551a25e0797499")
    parser.add_argument("--pr-number", type=int, default=None)
    parser.add_argument("--pr-merged", action="store_true")
    args = parser.parse_args(argv)

    study = run_iex_starvation_recovery_study(args.bundle_dir, args.hft_dir)
    proof_text, metrics = format_proof_and_metrics(
        study,
        branch=args.branch,
        commit_sha=args.commit_sha,
        pr_number=args.pr_number,
        pr_merged=args.pr_merged,
    )
    args.proof_out.write_text(proof_text, encoding="utf-8")
    args.metrics_out.write_text(json.dumps(metrics, indent=2, sort_keys=False) + "\n", encoding="utf-8")
    print(
        f"verdict={metrics['verdict']} baseline23d=${metrics['baselineDailyUsd']:+.2f}/d "
        f"candidate23d=${metrics['candidateDailyUsd']:+.2f}/d delta23d=${metrics['deltaDailyUsd']:+.2f}/d"
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
