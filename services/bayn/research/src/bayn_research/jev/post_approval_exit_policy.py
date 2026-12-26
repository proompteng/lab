"""Strictly causal shadow policy and 5-second replay for post-approval Jev exit governance.

Investigates the economic decision *after* a real Jev v53 confirmation approval
(``setup_noul >= 0.70``, ``stop_noul > 0.50``, ``setup_noul + stop_noul >= 1.40``)
across the full 17-symbol liquid equity sample mounted in ``jev-compound-v1`` and
``jev-hft-pack-v1``.

Core hypothesis:
  - High Jev ``setup_noul`` (``>= 0.80``) disproportionately fires after extended 10m
    moves that mean-revert if held uncapped.
  - Lower confirmed ``setup_noul`` (``[0.70, 0.80)``) identifies earlier inflections
    whose right tail is truncated by fixed ``1.0x``/``1.5x`` take-profit caps, but
    delivers positive convexity when held uncapped with the protective stop intact.
  - Using Jev's confirmation band to govern post-approval patience and target capping
    (``early_inflection_runner`` or 100%-matched-entry ``jev_patience_dual``) beats
    fixed exits, naive opposite-Jev exits, uniform uncapped holds, uniform stalls,
    and inverted Jev negative controls under conservative displayed-depth execution.

Research-only, shadow-only module: never submits orders, reads credentials, accesses
databases, runs paid model calls, or mutates live settings or pinned protocol hashes.
"""

from __future__ import annotations

import argparse
import bisect
import csv
import gzip
import hashlib
import heapq
import json
import math
from collections import defaultdict
from collections.abc import Mapping, Sequence
from dataclasses import asdict, dataclass
from datetime import UTC, datetime
from pathlib import Path
from typing import Any, Literal
from zoneinfo import ZoneInfo

import numpy as np

from bayn_research.jev.compound_stack_w2 import (
    V54_CANDIDATE_SYMBOLS,
    resolve_session_close_minutes,
)
from bayn_research.jev.hft_ofi_microstructure import (
    _compute_cscv_pbo_metric,
    _paired_sign_flip_p,
)
from bayn_research.jev.jev_metalabel_calibration import (
    BPS_SCALE,
    DEFAULT_SHORT_COLLATERAL_RATIO,
    JevProposalRecord,
    MinuteBar,
    _floor_div_shares,
    calculate_effective_regulatory_fees,
    compute_cscv_pbo,
    load_iex_bars,
    load_jev_receipts,
    run_block_bootstrap,
)

SCHEMA_VERSION = "bayn.jev-post-approval-exit-policy.v1"
DEFAULT_FIXED_CAPITAL_USD = 93_005.28
DEFAULT_EARLY_INFLECTION_CEILING = 0.80
DEFAULT_CONFIRMATION_FLOOR = 0.70
DEFAULT_MAX_ENTRY_WAIT_MS = 60_000
DEFAULT_EXIT_QUOTE_MAX_AGE_MS = 10_000
DEFAULT_TIGHT_EXIT_SPREAD_BPS = 25.0
DEFAULT_STUB_FALLBACK_HALF_SPREAD_BPS = 5.0
DEFAULT_MIN_STOP_BPS = 15.0

EXPECTED_COMPOUND_MANIFEST_SHA256 = "e5fcd1adc2f1e1c9e3fc6b9341780127ec5e5cdd1d9c56968a95cebe01a2cd17"
EXPECTED_WAVE7_LEDGER_SHA256 = "678f42577f659abd49f297b8f5e2ed9460065af9e2bc49a0c6a2a60f1dffafb0"
EXPECTED_HFT_MANIFEST_SHA256 = "28e2d5c81a1f7f890e2db52a13e3552bfa4e51d3931f872e2e0a48ffc6b688ee"

H1_H2_SPLIT_DATE = "2026-11-25"
E0_END_DATE = "2026-11-15"
E1_END_DATE = "2026-11-25"
E2_START_DATE = "2026-12-02"
NY_TZ = ZoneInfo("America/New_York")

ExitPolicyMode = Literal[
    "fixed",
    "early_inflection_runner",
    "jev_patience_dual",
    "inverted_late_runner",
    "inverted_patience_dual",
    "opp_jev_exit",
]

VALID_EXIT_MODES: frozenset[str] = frozenset(
    {
        "fixed",
        "early_inflection_runner",
        "jev_patience_dual",
        "inverted_late_runner",
        "inverted_patience_dual",
        "opp_jev_exit",
    }
)

WALK_FORWARD_CEILING_GRID: tuple[float, ...] = (0.76, 0.78, 0.80, 0.82, 0.85)


def _sha256_file(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as fh:
        for chunk in iter(lambda: fh.read(1 << 20), b""):
            digest.update(chunk)
    return digest.hexdigest()


def _session_open_utc_ms(session_date: str) -> int:
    year, month, day = (int(part) for part in session_date.split("-"))
    open_utc = datetime(year, month, day, 9, 30, 0, tzinfo=NY_TZ).astimezone(UTC)
    return int(open_utc.timestamp() * 1000)


def _parse_utc_ms(raw: str) -> int:
    norm = raw[:-1] + "+00:00" if raw.endswith("Z") else raw
    return int(datetime.fromisoformat(norm).astimezone(UTC).timestamp() * 1000)


def _is_v53_confirmed(
    setup_noul: float,
    stop_noul: float,
    *,
    confirmation_floor: float = DEFAULT_CONFIRMATION_FLOOR,
) -> bool:
    if not (math.isfinite(setup_noul) and math.isfinite(stop_noul) and math.isfinite(confirmation_floor)):
        return False
    if not (0.0 <= setup_noul <= 1.0 and 0.0 <= stop_noul <= 1.0):
        return False
    return (
        setup_noul >= confirmation_floor - 1e-12
        and stop_noul > 0.50
        and (setup_noul + stop_noul) >= 2.0 * confirmation_floor - 1e-12
    )


@dataclass(frozen=True)
class PostApprovalExitPolicy:
    """Immutable, hash-bound shadow policy for post-approval exit and horizon governance."""

    mode: ExitPolicyMode = "early_inflection_runner"
    early_setup_noul_ceiling: float = DEFAULT_EARLY_INFLECTION_CEILING
    fixed_target_multiplier: float | None = 1.5
    fixed_max_holding_minutes: int = 385
    early_stall_minutes: int | None = None
    extended_stall_minutes: int | None = 15
    stall_min_progress_bps: float = 0.0
    max_entry_spread_bps: float = 25.0
    min_effective_stop_bps: float = DEFAULT_MIN_STOP_BPS
    entry_dedup_minutes: float = 15.0
    post_stop_cooldown_minutes: float = 15.0
    schema_version: str = SCHEMA_VERSION

    def __post_init__(self) -> None:
        if self.schema_version != SCHEMA_VERSION:
            raise ValueError(f"Unsupported schema_version: {self.schema_version!r}")
        if self.mode not in VALID_EXIT_MODES:
            raise ValueError(f"Unsupported mode: {self.mode!r}")
        if not math.isfinite(self.early_setup_noul_ceiling) or not (0.70 < self.early_setup_noul_ceiling <= 1.0):
            raise ValueError("early_setup_noul_ceiling must be finite and lie in (0.70, 1.0]")
        if self.fixed_target_multiplier is not None and (
            not math.isfinite(self.fixed_target_multiplier) or self.fixed_target_multiplier <= 0.0
        ):
            raise ValueError("fixed_target_multiplier must be finite and positive when set")
        if self.fixed_max_holding_minutes < 1 or self.fixed_max_holding_minutes > 390:
            raise ValueError("fixed_max_holding_minutes must lie in [1, 390]")
        if self.early_stall_minutes is not None and self.early_stall_minutes < 1:
            raise ValueError("early_stall_minutes must be >= 1 when set")
        if self.extended_stall_minutes is not None and self.extended_stall_minutes < 1:
            raise ValueError("extended_stall_minutes must be >= 1 when set")
        if not math.isfinite(self.stall_min_progress_bps):
            raise ValueError("stall_min_progress_bps must be finite")
        if not math.isfinite(self.max_entry_spread_bps) or self.max_entry_spread_bps <= 0.0:
            raise ValueError("max_entry_spread_bps must be finite and positive")
        if not math.isfinite(self.min_effective_stop_bps) or self.min_effective_stop_bps < 0.0:
            raise ValueError("min_effective_stop_bps must be finite and non-negative")
        if not math.isfinite(self.entry_dedup_minutes) or self.entry_dedup_minutes < 0.0:
            raise ValueError("entry_dedup_minutes must be finite and non-negative")
        if not math.isfinite(self.post_stop_cooldown_minutes) or self.post_stop_cooldown_minutes < 0.0:
            raise ValueError("post_stop_cooldown_minutes must be finite and non-negative")

    def policy_hash(self) -> str:
        payload = json.dumps(asdict(self), sort_keys=True, separators=(",", ":"))
        return hashlib.sha256(payload.encode("utf-8")).hexdigest()


@dataclass(frozen=True)
class PostApprovalExitPlan:
    """Deterministic post-approval admission and exit parameters derived from a Jev judgment."""

    admitted: bool
    regime_tag: str
    target_multiplier: float | None
    max_holding_minutes: int
    stall_check_minutes: int | None
    stall_min_progress_bps: float
    use_opposite_jev_exit: bool
    rejection_reason: str | None = None


def evaluate_post_approval_exit_plan(
    setup_noul: float,
    stop_noul: float,
    policy: PostApprovalExitPolicy,
    *,
    confirmation_floor: float = DEFAULT_CONFIRMATION_FLOOR,
) -> PostApprovalExitPlan:
    """Map a real Jev confirmation judgment to a deterministic post-approval exit plan.

    Fails closed on non-finite, out-of-range, or unconfirmed v53 judgments.
    """
    if not (math.isfinite(setup_noul) and math.isfinite(stop_noul)):
        return PostApprovalExitPlan(
            admitted=False,
            regime_tag="INVALID",
            target_multiplier=None,
            max_holding_minutes=0,
            stall_check_minutes=None,
            stall_min_progress_bps=0.0,
            use_opposite_jev_exit=False,
            rejection_reason="NON_FINITE_JUDGMENT",
        )
    if not (0.0 <= setup_noul <= 1.0 and 0.0 <= stop_noul <= 1.0):
        return PostApprovalExitPlan(
            admitted=False,
            regime_tag="INVALID",
            target_multiplier=None,
            max_holding_minutes=0,
            stall_check_minutes=None,
            stall_min_progress_bps=0.0,
            use_opposite_jev_exit=False,
            rejection_reason="OUT_OF_RANGE_JUDGMENT",
        )
    if not _is_v53_confirmed(setup_noul, stop_noul, confirmation_floor=confirmation_floor):
        return PostApprovalExitPlan(
            admitted=False,
            regime_tag="UNCONFIRMED",
            target_multiplier=None,
            max_holding_minutes=0,
            stall_check_minutes=None,
            stall_min_progress_bps=0.0,
            use_opposite_jev_exit=False,
            rejection_reason="V53_CONFIRMATION_FAILED",
        )

    is_early = setup_noul < policy.early_setup_noul_ceiling
    if policy.mode == "fixed":
        return PostApprovalExitPlan(
            admitted=True,
            regime_tag="FIXED",
            target_multiplier=policy.fixed_target_multiplier,
            max_holding_minutes=policy.fixed_max_holding_minutes,
            stall_check_minutes=policy.early_stall_minutes,
            stall_min_progress_bps=policy.stall_min_progress_bps,
            use_opposite_jev_exit=False,
        )
    if policy.mode == "opp_jev_exit":
        return PostApprovalExitPlan(
            admitted=True,
            regime_tag="OPP_JEV_EXIT",
            target_multiplier=None,
            max_holding_minutes=policy.fixed_max_holding_minutes,
            stall_check_minutes=None,
            stall_min_progress_bps=0.0,
            use_opposite_jev_exit=True,
        )
    if policy.mode == "early_inflection_runner":
        if not is_early:
            return PostApprovalExitPlan(
                admitted=False,
                regime_tag="EXTENDED_SKIPPED",
                target_multiplier=None,
                max_holding_minutes=0,
                stall_check_minutes=None,
                stall_min_progress_bps=0.0,
                use_opposite_jev_exit=False,
                rejection_reason="EXTENDED_SETUP_NOUL",
            )
        return PostApprovalExitPlan(
            admitted=True,
            regime_tag="EARLY_RUNNER",
            target_multiplier=None,
            max_holding_minutes=policy.fixed_max_holding_minutes,
            stall_check_minutes=policy.early_stall_minutes,
            stall_min_progress_bps=policy.stall_min_progress_bps,
            use_opposite_jev_exit=False,
        )
    if policy.mode == "inverted_late_runner":
        if is_early:
            return PostApprovalExitPlan(
                admitted=False,
                regime_tag="EARLY_SKIPPED_CONTROL",
                target_multiplier=None,
                max_holding_minutes=0,
                stall_check_minutes=None,
                stall_min_progress_bps=0.0,
                use_opposite_jev_exit=False,
                rejection_reason="INVERTED_CONTROL_SKIPPED",
            )
        return PostApprovalExitPlan(
            admitted=True,
            regime_tag="INVERTED_LATE_RUNNER",
            target_multiplier=None,
            max_holding_minutes=policy.fixed_max_holding_minutes,
            stall_check_minutes=policy.early_stall_minutes,
            stall_min_progress_bps=policy.stall_min_progress_bps,
            use_opposite_jev_exit=False,
        )
    if policy.mode == "jev_patience_dual":
        return PostApprovalExitPlan(
            admitted=True,
            regime_tag="EARLY_PATIENCE" if is_early else "EXTENDED_STALL",
            target_multiplier=None,
            max_holding_minutes=policy.fixed_max_holding_minutes,
            stall_check_minutes=policy.early_stall_minutes if is_early else policy.extended_stall_minutes,
            stall_min_progress_bps=policy.stall_min_progress_bps,
            use_opposite_jev_exit=False,
        )
    # inverted_patience_dual
    return PostApprovalExitPlan(
        admitted=True,
        regime_tag="INVERTED_EARLY_STALL" if is_early else "INVERTED_LATE_PATIENCE",
        target_multiplier=None,
        max_holding_minutes=policy.fixed_max_holding_minutes,
        stall_check_minutes=policy.extended_stall_minutes if is_early else policy.early_stall_minutes,
        stall_min_progress_bps=policy.stall_min_progress_bps,
        use_opposite_jev_exit=False,
    )


@dataclass(frozen=True)
class Quote5s:
    ts_ms: int
    bid: float
    ask: float
    bid_sz: int
    ask_sz: int
    spread_bps: float


@dataclass(frozen=True)
class Trade5s:
    ts_ms: int
    open: float
    high: float
    low: float
    close: float
    volume: int


@dataclass(frozen=True)
class ApprovalEvent5s:
    proposal: JevProposalRecord
    request_id: str
    comp_ms: int
    session_open_ms: int
    flatten_ms: int
    flatten_minute: int


@dataclass(frozen=True)
class PortfolioRiskEnvelope:
    """Fixed-capital risk envelope matching live Bayn v6 / certified v7 constraints."""

    name: str
    starting_equity_usd: float = DEFAULT_FIXED_CAPITAL_USD
    max_concurrent_positions: int = 4
    max_same_dir_per_cluster: int = 2
    max_gross_weight: float = 2.5
    max_net_weight: float = 1.667
    max_position_weight: float = 1.5
    max_open_risk_bps: float = 375.0
    risk_budget_bps: float = 167.0
    hard_halt_drawdown_bps: float = 400.0
    short_collateral_ratio: float = DEFAULT_SHORT_COLLATERAL_RATIO


V7_2_5X_CAPPED = PortfolioRiskEnvelope(
    name="V7_2.5X_CAPPED",
    starting_equity_usd=DEFAULT_FIXED_CAPITAL_USD,
    max_concurrent_positions=4,
    max_same_dir_per_cluster=2,
    max_gross_weight=2.5,
    max_net_weight=1.667,
    max_position_weight=1.5,
    max_open_risk_bps=375.0,
    risk_budget_bps=167.0,
    hard_halt_drawdown_bps=400.0,
)

V6_1_8X = PortfolioRiskEnvelope(
    name="V6_1.8X",
    starting_equity_usd=DEFAULT_FIXED_CAPITAL_USD,
    max_concurrent_positions=4,
    max_same_dir_per_cluster=2,
    max_gross_weight=1.8,
    max_net_weight=1.0,
    max_position_weight=1.0,
    max_open_risk_bps=400.0,
    risk_budget_bps=100.0,
    hard_halt_drawdown_bps=400.0,
)


@dataclass(frozen=True)
class SimulatedExitTrade:
    session_date: str
    proposal_id: str
    comp_ms: int
    fill_ms: int
    exit_ms: int
    symbol: str
    direction: int
    cluster: str
    setup: str
    setup_noul: float
    stop_noul: float
    regime_tag: str
    shares: int
    fill_price_usd: float
    exit_price_usd: float
    notional_usd: float
    risk_usd: float
    gross_pnl_usd: float
    fees_usd: float
    net_pnl_usd: float
    exit_reason: str


@dataclass(frozen=True)
class IncompleteExitRecord:
    session_date: str
    proposal_id: str
    comp_ms: int
    fill_ms: int
    symbol: str
    direction: int
    shares: int
    fill_price_usd: float
    notional_usd: float
    risk_usd: float


@dataclass(frozen=True)
class PortfolioReplaySummary:
    dates: tuple[str, ...]
    daily_pnl: dict[str, float]
    trades: tuple[SimulatedExitTrade, ...]
    incomplete_exits: tuple[IncompleteExitRecord, ...]
    admitted_keys: tuple[tuple[str, str, int, str], ...]
    total_pnl_usd: float
    mean_daily_pnl_usd: float
    sharpe: float
    max_drawdown_usd: float
    trade_count: int
    win_rate: float
    positive_days: int
    negative_days: int
    idle_days: int
    worst_day_pnl_usd: float
    best_day_pnl_usd: float
    ex_best_day_mean_usd: float
    h1_mean_daily_usd: float
    h2_mean_daily_usd: float
    ex_nvda_mean_daily_usd: float
    min_loso_mean_daily_usd: float
    peak_gross_pct: float
    peak_open_risk_bps: float
    min_available_cash_usd: float
    max_concurrent_seen: int
    skip_counts: dict[str, int]


@dataclass(frozen=True)
class _PendingReservation5s:
    event: ApprovalEvent5s
    plan: PostApprovalExitPlan
    symbol: str
    direction: int
    cluster: str
    notional_usd: float
    risk_usd: float
    funding_used_usd: float


@dataclass(frozen=True)
class _OpenPosition5s:
    symbol: str
    direction: int
    cluster: str
    notional_usd: float
    risk_usd: float
    short_collateral_usd: float
    exit_ms: int
    trade: SimulatedExitTrade | None
    incomplete: IncompleteExitRecord | None


def _conservative_exit_fill_price(
    quotes: Sequence[Quote5s],
    quote_ts: Sequence[int],
    direction: int,
    at_ms: int,
    ref_price: float,
    extra_slip_bps: float,
    *,
    is_stop: bool = False,
    max_quote_age_ms: int = DEFAULT_EXIT_QUOTE_MAX_AGE_MS,
    tight_spread_bps: float = DEFAULT_TIGHT_EXIT_SPREAD_BPS,
    stub_fallback_half_spread_bps: float = DEFAULT_STUB_FALLBACK_HALF_SPREAD_BPS,
) -> float:
    """Resolve a conservative opposing exit price using tight displayed quotes or penalized fallback."""
    slip = extra_slip_bps / BPS_SCALE
    if quote_ts:
        idx = bisect.bisect_left(quote_ts, at_ms)
        if idx < len(quote_ts) and quote_ts[idx] <= at_ms + max_quote_age_ms:
            q = quotes[idx]
            opp_sz = q.bid_sz if direction == 1 else q.ask_sz
            if q.bid > 0.0 and q.ask >= q.bid and q.spread_bps <= tight_spread_bps and opp_sz > 0:
                touch = q.bid if direction == 1 else q.ask
                base = (min(touch, ref_price) if direction == 1 else max(touch, ref_price)) if is_stop else touch
                return base * (1.0 - direction * slip)
    return ref_price * (1.0 - direction * (stub_fallback_half_spread_bps / BPS_SCALE + slip))


def simulate_5s_exit(
    event: ApprovalEvent5s,
    plan: PostApprovalExitPlan,
    fill_price_usd: float,
    fill_ms: int,
    extra_slip_bps: float,
    quotes: Sequence[Quote5s],
    quote_ts: Sequence[int],
    trades: Sequence[Trade5s],
    trade_ts: Sequence[int],
    opposite_approval_ms: Sequence[int] = (),
) -> tuple[float, int, str] | None:
    """Simulate a strictly causal trade-triggered, conservative worse-of-quote-and-stop 5s exit.

    Returns ``(exit_price_usd, exit_ms, reason)`` or ``None`` if no post-entry trade exists.
    """
    if not trade_ts:
        return None
    p = event.proposal
    dr = p.direction
    slip = extra_slip_bps / BPS_SCALE
    stop_px = p.stop_price_usd

    ext_tgt: float | None = None
    if plan.target_multiplier is not None:
        ext_tgt = p.entry_proxy_usd + dr * abs(p.target_price_usd - p.entry_proxy_usd) * plan.target_multiplier
        if (dr == 1 and fill_price_usd >= ext_tgt) or (dr == -1 and fill_price_usd <= ext_tgt):
            return None

    end_ms = min(fill_ms + plan.max_holding_minutes * 60_000, event.flatten_ms)
    stall_ms = (fill_ms + plan.stall_check_minutes * 60_000) if plan.stall_check_minutes is not None else None
    stall_checked = False

    opp_trigger_ms: int | None = None
    if plan.use_opposite_jev_exit and opposite_approval_ms:
        oi = bisect.bisect_right(opposite_approval_ms, event.comp_ms)
        if oi < len(opposite_approval_ms):
            opp_trigger_ms = opposite_approval_ms[oi]

    start_ti = bisect.bisect_right(trade_ts, fill_ms)
    if start_ti >= len(trade_ts):
        return None

    for i in range(start_ti, len(trade_ts)):
        t = trades[i]
        if t.volume <= 0:
            continue
        # 1. Time / flatten deadline
        if t.ts_ms >= end_ms:
            ex_px = _conservative_exit_fill_price(quotes, quote_ts, dr, t.ts_ms, t.open, extra_slip_bps)
            return ex_px, t.ts_ms, "TIME"
        # 2. Gap-through stop on bucket open
        if (dr == 1 and t.open <= stop_px) or (dr == -1 and t.open >= stop_px):
            ex_px = _conservative_exit_fill_price(quotes, quote_ts, dr, t.ts_ms, t.open, extra_slip_bps, is_stop=True)
            return ex_px, t.ts_ms, "STOP_GAP"
        # 3. Intrabar stop checked strictly before target
        if (dr == 1 and t.low <= stop_px) or (dr == -1 and t.high >= stop_px):
            ex_px = _conservative_exit_fill_price(quotes, quote_ts, dr, t.ts_ms, stop_px, extra_slip_bps, is_stop=True)
            return ex_px, t.ts_ms, "STOP"
        # 4. Resting profit target touch
        if ext_tgt is not None and ((dr == 1 and t.high >= ext_tgt) or (dr == -1 and t.low <= ext_tgt)):
            return ext_tgt * (1.0 - dr * slip), t.ts_ms, "TARGET"
        # 5. Naive opposite-Jev approval exit (first trade strictly after opposite approval)
        if opp_trigger_ms is not None and t.ts_ms >= opp_trigger_ms:
            ex_px = _conservative_exit_fill_price(quotes, quote_ts, dr, t.ts_ms, t.close, extra_slip_bps)
            return ex_px, t.ts_ms, "OPP_JEV"
        # 6. Causal progress / stall exit
        if stall_ms is not None and not stall_checked and t.ts_ms >= stall_ms:
            stall_checked = True
            progress_bps = dr * (t.close - fill_price_usd) / fill_price_usd * BPS_SCALE
            if progress_bps < plan.stall_min_progress_bps:
                ex_px = _conservative_exit_fill_price(quotes, quote_ts, dr, t.ts_ms, t.close, extra_slip_bps)
                return ex_px, t.ts_ms, "STALL"

    # Sparse late tape: settle at last nonzero trade strictly after fill_ms.
    for i in range(len(trade_ts) - 1, start_ti - 1, -1):
        t = trades[i]
        if t.volume > 0:
            ex_px = _conservative_exit_fill_price(quotes, quote_ts, dr, t.ts_ms, t.close, extra_slip_bps)
            return ex_px, t.ts_ms, "EOD_LAST"
    return None


def _find_first_timely_quote(
    quotes: Sequence[Quote5s],
    quote_ts: Sequence[int],
    comp_ms: int,
    max_wait_ms: int,
    flatten_ms: int,
) -> Quote5s | None:
    if not quote_ts:
        return None
    idx = bisect.bisect_left(quote_ts, comp_ms)
    deadline = min(comp_ms + max_wait_ms, flatten_ms - 1)
    while idx < len(quote_ts) and quote_ts[idx] <= deadline:
        q = quotes[idx]
        if q.bid > 0.0 and q.ask >= q.bid and q.bid_sz > 0 and q.ask_sz > 0:
            return q
        idx += 1
    return None


def _compute_5s_headroom(
    direction: int,
    open_positions: Sequence[_OpenPosition5s],
    pending: Sequence[_PendingReservation5s],
    eq: float,
    cash: float,
    day_peak: float,
    env: PortfolioRiskEnvelope,
) -> tuple[float, float, float]:
    """Return ``(trade_risk_budget, notional_cap, available_cash)`` strictly honoring pending reservations."""
    held_gross = sum(pos.notional_usd for pos in open_positions) + sum(pr.notional_usd for pr in pending)
    open_net = sum(pos.direction * pos.notional_usd for pos in open_positions)
    same_dir_pending = sum(pr.notional_usd for pr in pending if pr.direction == direction)
    held_risk = sum(pos.risk_usd for pos in open_positions) + sum(pr.risk_usd for pr in pending)

    open_short_collateral = sum(pos.short_collateral_usd for pos in open_positions)
    pending_funding_used = sum(pr.funding_used_usd for pr in pending)
    available_cash = cash - open_short_collateral - pending_funding_used

    rem_gross = max(0.0, eq * env.max_gross_weight - held_gross)
    rem_net = (
        max(0.0, eq * env.max_net_weight - open_net - same_dir_pending)
        if direction == 1
        else max(0.0, eq * env.max_net_weight + open_net - same_dir_pending)
    )
    rem_risk = max(0.0, eq * (env.max_open_risk_bps / BPS_SCALE) - held_risk)

    dd_bps = (day_peak - eq) / day_peak * BPS_SCALE if day_peak > 0.0 else 0.0
    throttle = max(0.0, 1.0 - dd_bps / env.hard_halt_drawdown_bps)
    trade_risk_budget = min(eq * (env.risk_budget_bps / BPS_SCALE) * throttle, rem_risk)
    funding_notional = (
        0.0
        if available_cash <= 0.0
        else (available_cash / (env.short_collateral_ratio - 1.0) if direction == -1 else available_cash)
    )
    notional_cap = min(eq * env.max_position_weight, rem_gross, rem_net, funding_notional)
    return trade_risk_budget, notional_cap, available_cash


def _replay_single_session_5s(
    session_date: str,
    events: Sequence[ApprovalEvent5s],
    quotes_by_sym: Mapping[str, Sequence[Quote5s]],
    quote_ts_by_sym: Mapping[str, Sequence[int]],
    trades_by_sym: Mapping[str, Sequence[Trade5s]],
    trade_ts_by_sym: Mapping[str, Sequence[int]],
    opp_approvals_by_sym_dir: Mapping[tuple[str, int], Sequence[int]],
    policy: PostApprovalExitPolicy,
    env: PortfolioRiskEnvelope,
    *,
    extra_slip_bps: float = 2.0,
    max_entry_wait_ms: int = DEFAULT_MAX_ENTRY_WAIT_MS,
) -> tuple[
    float,
    list[SimulatedExitTrade],
    list[IncompleteExitRecord],
    list[tuple[str, str, int, str]],
    float,
    float,
    float,
    int,
    dict[str, int],
]:
    """Chronological discrete-event replay preserving pending reservations until fill or expiry."""
    eq = env.starting_equity_usd
    cash = env.starting_equity_usd
    day_peak = env.starting_equity_usd
    day_pnl = 0.0
    halted = False

    open_positions: list[_OpenPosition5s] = []
    pending_by_id: dict[int, _PendingReservation5s] = {}
    last_stop_ms: dict[tuple[str, int], int] = {}
    last_entry_ms: dict[tuple[str, int], int] = {}
    admitted_keys: list[tuple[str, str, int, str]] = []
    completed_trades: list[SimulatedExitTrade] = []
    incomplete_records: list[IncompleteExitRecord] = []
    skips: dict[str, int] = defaultdict(int)

    peak_gross_pct = 0.0
    peak_risk_bps = 0.0
    min_available_cash = env.starting_equity_usd
    max_concurrent = 0

    # Priority: 0=EXIT, 1=FILL/EXPIRE, 2=DECISION
    heap: list[tuple[int, int, int, Any]] = []
    seq = 0
    for ev in sorted(events, key=lambda item: (item.comp_ms, item.proposal.symbol, item.proposal.proposal_id)):
        heapq.heappush(heap, (ev.comp_ms, 2, seq, ev))
        seq += 1

    def _record_cash_and_exposure() -> None:
        nonlocal min_available_cash, peak_gross_pct, peak_risk_bps, max_concurrent
        pending_vals = list(pending_by_id.values())
        open_short_col = sum(pos.short_collateral_usd for pos in open_positions)
        pend_fund = sum(pr.funding_used_usd for pr in pending_vals)
        avail = cash - open_short_col - pend_fund
        if avail < min_available_cash:
            min_available_cash = avail
        gross = sum(pos.notional_usd for pos in open_positions) + sum(pr.notional_usd for pr in pending_vals)
        risk = sum(pos.risk_usd for pos in open_positions) + sum(pr.risk_usd for pr in pending_vals)
        if eq > 0.0:
            peak_gross_pct = max(peak_gross_pct, gross / eq * 100.0)
            peak_risk_bps = max(peak_risk_bps, risk / eq * BPS_SCALE)
        max_concurrent = max(max_concurrent, len(open_positions) + len(pending_vals))

    while heap:
        now_ms, kind, _s, payload = heapq.heappop(heap)

        if kind == 0:
            pos: _OpenPosition5s = payload
            if pos in open_positions:
                open_positions.remove(pos)
            if pos.incomplete is not None:
                incomplete_records.append(pos.incomplete)
                continue
            tr = pos.trade
            assert tr is not None
            eq += tr.net_pnl_usd
            cash += (pos.notional_usd + tr.net_pnl_usd) if pos.direction == 1 else (-pos.notional_usd + tr.net_pnl_usd)
            day_pnl += tr.net_pnl_usd
            if eq > day_peak:
                day_peak = eq
            if tr.exit_reason in ("STOP", "STOP_GAP"):
                last_stop_ms[(tr.symbol, tr.direction)] = tr.exit_ms
            if day_peak > 0.0 and (day_peak - eq) / day_peak * BPS_SCALE >= env.hard_halt_drawdown_bps:
                halted = True
            completed_trades.append(tr)
            _record_cash_and_exposure()
            continue

        if kind == 1:
            pend_id, quote_opt = payload
            pr = pending_by_id.pop(pend_id, None)
            if pr is None:
                continue
            ev = pr.event
            p = ev.proposal
            dr = p.direction
            sym = p.symbol
            if quote_opt is None:
                skips["NO_TIMELY_QUOTE"] += 1
                _record_cash_and_exposure()
                continue
            if quote_opt.spread_bps > policy.max_entry_spread_bps:
                skips["SPREAD_TOO_WIDE"] += 1
                _record_cash_and_exposure()
                continue

            ent_touch = quote_opt.ask if dr == 1 else quote_opt.bid
            disp_sz = quote_opt.ask_sz if dr == 1 else quote_opt.bid_sz
            fill_px = ent_touch * (1.0 + dr * extra_slip_bps / BPS_SCALE)
            es_bps = dr * (fill_px - p.stop_price_usd) / fill_px * BPS_SCALE
            if es_bps < policy.min_effective_stop_bps:
                skips["EFFECTIVE_STOP_FLOOR"] += 1
                _record_cash_and_exposure()
                continue
            if pr.plan.target_multiplier is not None:
                ext_tgt = (
                    p.entry_proxy_usd + dr * abs(p.target_price_usd - p.entry_proxy_usd) * pr.plan.target_multiplier
                )
                if (dr == 1 and fill_px >= ext_tgt) or (dr == -1 and fill_px <= ext_tgt):
                    skips["ALREADY_PAST_TARGET"] += 1
                    _record_cash_and_exposure()
                    continue

            # Re-check headroom at fill time AFTER releasing pending reservation so fill never overspends.
            remaining_pending = list(pending_by_id.values())
            trade_risk_budget, notional_cap, _avail = _compute_5s_headroom(
                dr, open_positions, remaining_pending, eq, cash, day_peak, env
            )
            risk_per_sh = fill_px * (es_bps / BPS_SCALE)
            sh_risk = _floor_div_shares(trade_risk_budget, risk_per_sh)
            sh_notional = _floor_div_shares(notional_cap, fill_px)
            shares = min(sh_risk, sh_notional, disp_sz)
            if shares <= 0:
                skips["NO_FILL_HEADROOM"] += 1
                _record_cash_and_exposure()
                continue

            notional = shares * fill_px
            risk_usd = shares * risk_per_sh
            # Exact short accounting: credit short proceeds to cash and lock 150% collateral.
            cash += -notional if dr == 1 else notional
            short_col = env.short_collateral_ratio * notional if dr == -1 else 0.0
            last_entry_ms[(sym, dr)] = ev.comp_ms

            ex_res = simulate_5s_exit(
                ev,
                pr.plan,
                fill_px,
                quote_opt.ts_ms,
                extra_slip_bps,
                quotes_by_sym.get(sym, ()),
                quote_ts_by_sym.get(sym, ()),
                trades_by_sym.get(sym, ()),
                trade_ts_by_sym.get(sym, ()),
                opp_approvals_by_sym_dir.get((sym, -dr), ()),
            )
            if ex_res is None:
                inc = IncompleteExitRecord(
                    session_date=session_date,
                    proposal_id=p.proposal_id,
                    comp_ms=ev.comp_ms,
                    fill_ms=quote_opt.ts_ms,
                    symbol=sym,
                    direction=dr,
                    shares=shares,
                    fill_price_usd=fill_px,
                    notional_usd=notional,
                    risk_usd=risk_usd,
                )
                pos_inc = _OpenPosition5s(
                    symbol=sym,
                    direction=dr,
                    cluster=p.cluster,
                    notional_usd=notional,
                    risk_usd=risk_usd,
                    short_collateral_usd=short_col,
                    exit_ms=ev.flatten_ms + 86_400_000,
                    trade=None,
                    incomplete=inc,
                )
                open_positions.append(pos_inc)
                heapq.heappush(heap, (pos_inc.exit_ms, 0, seq, pos_inc))
                seq += 1
                skips["INCOMPLETE_EXIT"] += 1
                _record_cash_and_exposure()
                continue

            ex_px, ex_ms, reason = ex_res
            fees = calculate_effective_regulatory_fees(shares, notional, shares * ex_px, dr, session_date)
            gross_pnl = dr * (ex_px - fill_px) * shares
            net_pnl = gross_pnl - fees
            trade = SimulatedExitTrade(
                session_date=session_date,
                proposal_id=p.proposal_id,
                comp_ms=ev.comp_ms,
                fill_ms=quote_opt.ts_ms,
                exit_ms=ex_ms,
                symbol=sym,
                direction=dr,
                cluster=p.cluster,
                setup=p.setup,
                setup_noul=p.setup_noul,
                stop_noul=p.stop_noul,
                regime_tag=pr.plan.regime_tag,
                shares=shares,
                fill_price_usd=fill_px,
                exit_price_usd=ex_px,
                notional_usd=notional,
                risk_usd=risk_usd,
                gross_pnl_usd=gross_pnl,
                fees_usd=fees,
                net_pnl_usd=net_pnl,
                exit_reason=reason,
            )
            pos_open = _OpenPosition5s(
                symbol=sym,
                direction=dr,
                cluster=p.cluster,
                notional_usd=notional,
                risk_usd=risk_usd,
                short_collateral_usd=short_col,
                exit_ms=ex_ms,
                trade=trade,
                incomplete=None,
            )
            open_positions.append(pos_open)
            heapq.heappush(heap, (ex_ms, 0, seq, pos_open))
            seq += 1
            _record_cash_and_exposure()
            continue

        # kind == 2: DECISION (strictly uses ONLY information available at ev.comp_ms)
        ev = payload
        p = ev.proposal
        sym = p.symbol
        dr = p.direction
        cl = p.cluster
        if halted:
            skips["DAILY_HALT"] += 1
            continue
        plan = evaluate_post_approval_exit_plan(p.setup_noul, p.stop_noul, policy)
        if not plan.admitted:
            skips[plan.rejection_reason or "POLICY_REJECTED"] += 1
            continue
        if (
            policy.entry_dedup_minutes > 0.0
            and (now_ms - last_entry_ms.get((sym, dr), -(10**18))) < policy.entry_dedup_minutes * 60_000
        ):
            skips["DEDUP_COOLDOWN"] += 1
            continue
        if (now_ms - last_stop_ms.get((sym, dr), -(10**18))) < policy.post_stop_cooldown_minutes * 60_000:
            skips["POST_STOP_COOLDOWN"] += 1
            continue
        if now_ms >= ev.flatten_ms:
            skips["PAST_FLATTEN"] += 1
            continue

        pending_vals = list(pending_by_id.values())
        if len(open_positions) + len(pending_vals) >= env.max_concurrent_positions:
            skips["MAX_CONCURRENT_POSITIONS"] += 1
            continue
        if any(pos.symbol == sym for pos in open_positions) or any(pr.symbol == sym for pr in pending_vals):
            skips["SYMBOL_BUSY"] += 1
            continue
        cluster_count = sum(1 for pos in open_positions if pos.cluster == cl and pos.direction == dr) + sum(
            1 for pr in pending_vals if pr.cluster == cl and pr.direction == dr
        )
        if cluster_count >= env.max_same_dir_per_cluster:
            skips["CLUSTER_DIRECTION_CAP"] += 1
            continue

        proxy_px = p.entry_proxy_usd
        proxy_stop_bps = dr * (proxy_px - p.stop_price_usd) / proxy_px * BPS_SCALE if proxy_px > 0.0 else 0.0
        if proxy_stop_bps < policy.min_effective_stop_bps:
            skips["PROXY_STOP_FLOOR"] += 1
            continue

        trade_risk_budget, notional_cap, _avail = _compute_5s_headroom(
            dr, open_positions, pending_vals, eq, cash, day_peak, env
        )
        proxy_risk_per_sh = proxy_px * (proxy_stop_bps / BPS_SCALE)
        planned_shares = min(
            _floor_div_shares(trade_risk_budget, proxy_risk_per_sh),
            _floor_div_shares(notional_cap, proxy_px),
        )
        if planned_shares <= 0:
            skips["NO_DECISION_HEADROOM"] += 1
            continue

        res_notional = planned_shares * proxy_px
        res_risk = planned_shares * proxy_risk_per_sh
        res_funding = res_notional if dr == 1 else (env.short_collateral_ratio - 1.0) * res_notional

        pend_id = seq
        pending_by_id[pend_id] = _PendingReservation5s(
            event=ev,
            plan=plan,
            symbol=sym,
            direction=dr,
            cluster=cl,
            notional_usd=res_notional,
            risk_usd=res_risk,
            funding_used_usd=res_funding,
        )
        last_entry_ms[(sym, dr)] = now_ms
        admitted_keys.append((session_date, sym, dr, ev.request_id))
        _record_cash_and_exposure()

        quote_opt = _find_first_timely_quote(
            quotes_by_sym.get(sym, ()),
            quote_ts_by_sym.get(sym, ()),
            now_ms,
            max_entry_wait_ms,
            ev.flatten_ms,
        )
        wake_ms = quote_opt.ts_ms if quote_opt is not None else min(now_ms + max_entry_wait_ms, ev.flatten_ms)
        heapq.heappush(heap, (wake_ms, 1, seq, (pend_id, quote_opt)))
        seq += 1

    # Flush any unclosed positions at end of session without fabricating exits for incomplete ones.
    for pos in open_positions:
        if pos.incomplete is not None:
            incomplete_records.append(pos.incomplete)
        elif pos.trade is not None:
            completed_trades.append(pos.trade)
            day_pnl += pos.trade.net_pnl_usd

    return (
        day_pnl,
        completed_trades,
        incomplete_records,
        admitted_keys,
        peak_gross_pct,
        peak_risk_bps,
        min_available_cash,
        max_concurrent,
        dict(skips),
    )


def _summarize_portfolio_results(
    dates: Sequence[str],
    daily_pnl: Mapping[str, float],
    trades: Sequence[SimulatedExitTrade],
    incomplete_exits: Sequence[IncompleteExitRecord],
    admitted_keys: Sequence[tuple[str, str, int, str]],
    peak_gross_pct: float,
    peak_risk_bps: float,
    min_available_cash_usd: float,
    max_concurrent_seen: int,
    skip_counts: Mapping[str, int],
) -> PortfolioReplaySummary:
    ordered_dates = tuple(sorted(dates))
    vals = np.array([daily_pnl.get(d, 0.0) for d in ordered_dates], dtype=float)
    total = float(np.sum(vals)) if len(vals) else 0.0
    mean_d = float(np.mean(vals)) if len(vals) else 0.0
    std_d = float(np.std(vals, ddof=1)) if len(vals) > 1 else 0.0
    sharpe = mean_d / std_d * math.sqrt(252.0) if std_d > 0.0 else 0.0
    equity_curve = np.concatenate([[0.0], np.cumsum(vals)])
    max_dd = float(np.max(np.maximum.accumulate(equity_curve) - equity_curve))
    n_trades = len(trades)
    win_rate = sum(1 for tr in trades if tr.net_pnl_usd > 0.0) / n_trades if n_trades else 0.0
    worst_d = float(np.min(vals)) if len(vals) else 0.0
    best_d = float(np.max(vals)) if len(vals) else 0.0
    ex_best = float(np.mean(np.sort(vals)[:-1])) if len(vals) > 1 else 0.0
    h1_vals = [daily_pnl.get(d, 0.0) for d in ordered_dates if d <= H1_H2_SPLIT_DATE]
    h2_vals = [daily_pnl.get(d, 0.0) for d in ordered_dates if d > H1_H2_SPLIT_DATE]
    sym_pnl: dict[str, float] = defaultdict(float)
    for tr in trades:
        sym_pnl[tr.symbol] += tr.net_pnl_usd
    denom = len(ordered_dates) if ordered_dates else 1
    ex_nvda = (total - sym_pnl.get("NVDA", 0.0)) / denom
    min_loso = min((total - sym_pnl.get(s, 0.0)) / denom for s in V54_CANDIDATE_SYMBOLS)

    return PortfolioReplaySummary(
        dates=ordered_dates,
        daily_pnl={d: float(daily_pnl.get(d, 0.0)) for d in ordered_dates},
        trades=tuple(trades),
        incomplete_exits=tuple(incomplete_exits),
        admitted_keys=tuple(admitted_keys),
        total_pnl_usd=total,
        mean_daily_pnl_usd=mean_d,
        sharpe=sharpe,
        max_drawdown_usd=max_dd,
        trade_count=n_trades,
        win_rate=win_rate,
        positive_days=int(np.sum(vals > 0.0)),
        negative_days=int(np.sum(vals < 0.0)),
        idle_days=int(np.sum(vals == 0.0)),
        worst_day_pnl_usd=worst_d,
        best_day_pnl_usd=best_d,
        ex_best_day_mean_usd=ex_best,
        h1_mean_daily_usd=float(np.mean(h1_vals)) if h1_vals else 0.0,
        h2_mean_daily_usd=float(np.mean(h2_vals)) if h2_vals else 0.0,
        ex_nvda_mean_daily_usd=ex_nvda,
        min_loso_mean_daily_usd=min_loso,
        peak_gross_pct=peak_gross_pct,
        peak_open_risk_bps=peak_risk_bps,
        min_available_cash_usd=min_available_cash_usd,
        max_concurrent_seen=max_concurrent_seen,
        skip_counts=dict(skip_counts),
    )


def replay_5s_post_approval_portfolio(
    dates: Sequence[str],
    events_by_date: Mapping[str, Sequence[ApprovalEvent5s]],
    quotes_by_sym_date: Mapping[tuple[str, str], Sequence[Quote5s]],
    quote_ts_by_sym_date: Mapping[tuple[str, str], Sequence[int]],
    trades_by_sym_date: Mapping[tuple[str, str], Sequence[Trade5s]],
    trade_ts_by_sym_date: Mapping[tuple[str, str], Sequence[int]],
    opp_approvals_by_date_sym_dir: Mapping[tuple[str, str, int], Sequence[int]],
    policy: PostApprovalExitPolicy,
    env: PortfolioRiskEnvelope = V7_2_5X_CAPPED,
    *,
    extra_slip_bps: float = 2.0,
    max_entry_wait_ms: int = DEFAULT_MAX_ENTRY_WAIT_MS,
) -> PortfolioReplaySummary:
    """Replay a post-approval exit policy across all dates using strict discrete-event 5s simulation."""
    daily_pnl: dict[str, float] = {}
    all_trades: list[SimulatedExitTrade] = []
    all_incomplete: list[IncompleteExitRecord] = []
    all_admitted: list[tuple[str, str, int, str]] = []
    all_skips: dict[str, int] = defaultdict(int)
    peak_gross = 0.0
    peak_risk = 0.0
    min_cash = env.starting_equity_usd
    max_conc = 0

    for d in sorted(dates):
        q_map = {sym: quotes_by_sym_date[(sym, d)] for sym in V54_CANDIDATE_SYMBOLS if (sym, d) in quotes_by_sym_date}
        qt_map = {
            sym: quote_ts_by_sym_date[(sym, d)] for sym in V54_CANDIDATE_SYMBOLS if (sym, d) in quote_ts_by_sym_date
        }
        t_map = {sym: trades_by_sym_date[(sym, d)] for sym in V54_CANDIDATE_SYMBOLS if (sym, d) in trades_by_sym_date}
        tt_map = {
            sym: trade_ts_by_sym_date[(sym, d)] for sym in V54_CANDIDATE_SYMBOLS if (sym, d) in trade_ts_by_sym_date
        }
        opp_map = {
            (sym, dr): opp_approvals_by_date_sym_dir[(d, sym, dr)]
            for sym in V54_CANDIDATE_SYMBOLS
            for dr in (-1, 1)
            if (d, sym, dr) in opp_approvals_by_date_sym_dir
        }
        pnl, trs, incs, adm, pg, pr, mc, mconc, sk = _replay_single_session_5s(
            d,
            events_by_date.get(d, ()),
            q_map,
            qt_map,
            t_map,
            tt_map,
            opp_map,
            policy,
            env,
            extra_slip_bps=extra_slip_bps,
            max_entry_wait_ms=max_entry_wait_ms,
        )
        daily_pnl[d] = pnl
        all_trades.extend(trs)
        all_incomplete.extend(incs)
        all_admitted.extend(adm)
        peak_gross = max(peak_gross, pg)
        peak_risk = max(peak_risk, pr)
        min_cash = min(min_cash, mc)
        max_conc = max(max_conc, mconc)
        for k, v in sk.items():
            all_skips[k] += v

    return _summarize_portfolio_results(
        dates,
        daily_pnl,
        all_trades,
        all_incomplete,
        all_admitted,
        peak_gross,
        peak_risk,
        min_cash,
        max_conc,
        all_skips,
    )


def verify_5s_causality_perturbation(
    session_date: str,
    events: Sequence[ApprovalEvent5s],
    quotes_by_sym: Mapping[str, Sequence[Quote5s]],
    quote_ts_by_sym: Mapping[str, Sequence[int]],
    trades_by_sym: Mapping[str, Sequence[Trade5s]],
    trade_ts_by_sym: Mapping[str, Sequence[int]],
    opp_approvals_by_sym_dir: Mapping[tuple[str, int], Sequence[int]],
    policy: PostApprovalExitPolicy,
    env: PortfolioRiskEnvelope = V7_2_5X_CAPPED,
    *,
    extra_slip_bps: float = 2.0,
    max_cutoffs: int = 8,
) -> dict[str, int]:
    """Mutate ALL quotes and trades strictly after cutoff ``t_c`` and verify 0 flipped admissions."""
    base = _replay_single_session_5s(
        session_date,
        events,
        quotes_by_sym,
        quote_ts_by_sym,
        trades_by_sym,
        trade_ts_by_sym,
        opp_approvals_by_sym_dir,
        policy,
        env,
        extra_slip_bps=extra_slip_bps,
    )
    base_admitted_keys = base[3]
    comp_map = {(session_date, ev.proposal.symbol, ev.proposal.direction, ev.request_id): ev.comp_ms for ev in events}
    distinct_times = sorted({ev.comp_ms for ev in events})
    if not distinct_times:
        return {"cutoffsTested": 0, "flippedAdmissions": 0}
    step = max(1, len(distinct_times) // max_cutoffs)
    cutoffs = distinct_times[::step][:max_cutoffs]

    flipped = 0
    for tc in cutoffs:
        pert_q: dict[str, list[Quote5s]] = {}
        for sym, qs in quotes_by_sym.items():
            pert_q[sym] = [
                q
                if q.ts_ms <= tc
                else Quote5s(ts_ms=q.ts_ms, bid=0.01, ask=999_999.0, bid_sz=1, ask_sz=1, spread_bps=99_999.0)
                for q in qs
            ]
        pert_t: dict[str, list[Trade5s]] = {}
        for sym, ts in trades_by_sym.items():
            pert_t[sym] = [
                t
                if t.ts_ms <= tc
                else Trade5s(ts_ms=t.ts_ms, open=0.01, high=999_999.0, low=0.01, close=999_999.0, volume=10_000_000)
                for t in ts
            ]
        alt = _replay_single_session_5s(
            session_date,
            events,
            pert_q,
            quote_ts_by_sym,
            pert_t,
            trade_ts_by_sym,
            opp_approvals_by_sym_dir,
            policy,
            env,
            extra_slip_bps=extra_slip_bps,
        )
        base_prefix = [k for k in base_admitted_keys if comp_map[k] <= tc]
        alt_prefix = [k for k in alt[3] if comp_map[k] <= tc]
        if base_prefix != alt_prefix:
            flipped += 1

    return {"cutoffsTested": len(cutoffs), "flippedAdmissions": flipped}


def replay_1m_post_approval_portfolio(
    dates: Sequence[str],
    events_by_date: Mapping[str, Sequence[ApprovalEvent5s]],
    rth_bars: Mapping[tuple[str, str], Mapping[int, MinuteBar]],
    opp_approvals_by_date_sym_dir: Mapping[tuple[str, str, int], Sequence[int]],
    policy: PostApprovalExitPolicy,
    env: PortfolioRiskEnvelope = V7_2_5X_CAPPED,
    *,
    slip_bps_per_side: float = 2.0,
    max_participation_rate: float = 0.25,
) -> dict[str, Any]:
    """Replay the post-approval exit policy on 1-minute IEX bars for E0/E1/E2 transfer checks."""
    slip = slip_bps_per_side / BPS_SCALE
    daily_pnl: dict[str, float] = {}
    all_trades: list[SimulatedExitTrade] = []
    incomplete_count = 0

    for d in sorted(dates):
        eq = env.starting_equity_usd
        cash = env.starting_equity_usd
        day_peak = env.starting_equity_usd
        day_pnl = 0.0
        halted = False
        open_pos: list[dict[str, Any]] = []
        last_stop_m: dict[tuple[str, int], float] = {}
        last_ent_m: dict[tuple[str, int], float] = {}

        for ev in sorted(
            events_by_date.get(d, ()),
            key=lambda item: (item.comp_ms, item.proposal.symbol, item.proposal.proposal_id),
        ):
            p = ev.proposal
            sym = p.symbol
            dr = p.direction
            cl = p.cluster
            now_m = p.decision_minute

            still: list[dict[str, Any]] = []
            for pos in sorted(open_pos, key=lambda x: x["exit_m"]):
                if pos["exit_m"] <= now_m:
                    if not pos["incomplete"]:
                        eq += pos["net_pnl"]
                        cash += (
                            (pos["notional"] + pos["net_pnl"])
                            if pos["dr"] == 1
                            else (-pos["notional"] + pos["net_pnl"])
                        )
                        day_pnl += pos["net_pnl"]
                        if eq > day_peak:
                            day_peak = eq
                        if pos["reason"] in ("STOP", "STOP_GAP"):
                            last_stop_m[(pos["sym"], pos["dr"])] = pos["exit_m"]
                        if day_peak > 0.0 and (day_peak - eq) / day_peak * BPS_SCALE >= env.hard_halt_drawdown_bps:
                            halted = True
                        all_trades.append(pos["trade"])
                    else:
                        still.append(pos)
                else:
                    still.append(pos)
            open_pos = still

            if halted or p.spread_bps > policy.max_entry_spread_bps:
                continue
            plan = evaluate_post_approval_exit_plan(p.setup_noul, p.stop_noul, policy)
            if not plan.admitted:
                continue
            if (now_m - last_ent_m.get((sym, dr), -999.0)) < policy.entry_dedup_minutes:
                continue
            if (now_m - last_stop_m.get((sym, dr), -999.0)) < policy.post_stop_cooldown_minutes:
                continue
            if len(open_pos) >= env.max_concurrent_positions or any(x["sym"] == sym for x in open_pos):
                continue
            if sum(1 for x in open_pos if x["cl"] == cl and x["dr"] == dr) >= env.max_same_dir_per_cluster:
                continue

            bmap = rth_bars.get((sym, d))
            em = p.entry_minute
            flat_m = ev.flatten_minute
            if not bmap or em not in bmap or bmap[em].volume <= 0.0 or em >= flat_m:
                continue
            fill_px = bmap[em].open * (1.0 + dr * slip)
            es_bps = dr * (fill_px - p.stop_price_usd) / fill_px * BPS_SCALE
            if es_bps < policy.min_effective_stop_bps:
                continue
            ext_tgt: float | None = None
            if plan.target_multiplier is not None:
                ext_tgt = p.entry_proxy_usd + dr * abs(p.target_price_usd - p.entry_proxy_usd) * plan.target_multiplier
                if (dr == 1 and fill_px >= ext_tgt) or (dr == -1 and fill_px <= ext_tgt):
                    continue

            held_gross = sum(x["notional"] for x in open_pos)
            open_net = sum(x["dr"] * x["notional"] for x in open_pos)
            held_risk = sum(x["risk_usd"] for x in open_pos)
            avail_cash = cash - sum(env.short_collateral_ratio * x["notional"] for x in open_pos if x["dr"] == -1)
            if avail_cash <= 0.0:
                continue
            rem_gross = max(0.0, eq * env.max_gross_weight - held_gross)
            rem_net = (
                max(0.0, eq * env.max_net_weight - open_net)
                if dr == 1
                else max(0.0, eq * env.max_net_weight + open_net)
            )
            rem_risk = max(0.0, eq * env.max_open_risk_bps / BPS_SCALE - held_risk)
            dd_bps = (day_peak - eq) / day_peak * BPS_SCALE if day_peak > 0.0 else 0.0
            throttle = max(0.0, 1.0 - dd_bps / env.hard_halt_drawdown_bps)
            risk_budget = min(eq * env.risk_budget_bps / BPS_SCALE * throttle, rem_risk)
            fund_cap = avail_cash if dr == 1 else avail_cash / (env.short_collateral_ratio - 1.0)
            notional_cap = min(eq * env.max_position_weight, rem_gross, rem_net, fund_cap)
            risk_per_sh = fill_px * (es_bps / BPS_SCALE)
            prior_cap = int(p.prior_bar_volume * max_participation_rate)
            shares = min(
                _floor_div_shares(risk_budget, risk_per_sh),
                _floor_div_shares(notional_cap, fill_px),
                prior_cap,
            )
            if shares <= 0:
                continue

            notional = shares * fill_px
            risk_usd = shares * risk_per_sh
            cash += -notional if dr == 1 else notional
            last_ent_m[(sym, dr)] = now_m

            end_m = min(em + plan.max_holding_minutes, flat_m)
            cur_stop = p.stop_price_usd
            opp_ts = opp_approvals_by_date_sym_dir.get((d, sym, -dr), ()) if plan.use_opposite_jev_exit else ()
            ex_px: float | None = None
            ex_m = em
            reason = "TIME"
            for m in range(em, end_m + 1):
                bar = bmap.get(m)
                if bar is None or bar.volume <= 0.0:
                    continue
                if m == end_m and m > em:
                    ex_px, ex_m, reason = bar.open * (1.0 - dr * slip), m, "TIME"
                    break
                if m > em:
                    if (dr == 1 and bar.open <= cur_stop) or (dr == -1 and bar.open >= cur_stop):
                        ex_px, ex_m, reason = bar.open * (1.0 - dr * slip), m, "STOP_GAP"
                        break
                    if ext_tgt is not None and (
                        (dr == 1 and bar.open >= ext_tgt) or (dr == -1 and bar.open <= ext_tgt)
                    ):
                        ex_px, ex_m, reason = ext_tgt * (1.0 - dr * slip), m, "TARGET_GAP"
                        break
                if (dr == 1 and bar.low <= cur_stop) or (dr == -1 and bar.high >= cur_stop):
                    ex_px, ex_m, reason = cur_stop * (1.0 - dr * slip), m, "STOP"
                    break
                if ext_tgt is not None and ((dr == 1 and bar.high >= ext_tgt) or (dr == -1 and bar.low <= ext_tgt)):
                    ex_px, ex_m, reason = ext_tgt * (1.0 - dr * slip), m, "TARGET"
                    break
                trig: str | None = None
                if plan.use_opposite_jev_exit and opp_ts:
                    bar_start_ms = ev.session_open_ms + m * 60_000
                    oi = bisect.bisect_right(opp_ts, max(ev.comp_ms, bar_start_ms))
                    if oi < len(opp_ts) and opp_ts[oi] <= bar_start_ms + 60_000:
                        trig = "OPP_JEV"
                if (
                    trig is None
                    and plan.stall_check_minutes is not None
                    and m == em + plan.stall_check_minutes - 1
                    and dr * (bar.close - fill_px) / fill_px * BPS_SCALE < plan.stall_min_progress_bps
                ):
                    trig = "STALL"
                if trig is not None:
                    for fm in range(m + 1, flat_m + 1):
                        fb = bmap.get(fm)
                        if fb is not None and fb.volume > 0.0:
                            ex_px, ex_m, reason = fb.open * (1.0 - dr * slip), fm, trig
                            break
                    break
            if ex_px is None:
                for fm in range(end_m + 1, flat_m + 1):
                    fb = bmap.get(fm)
                    if fb is not None and fb.volume > 0.0:
                        ex_px, ex_m, reason = fb.open * (1.0 - dr * slip), fm, "TIME_DELAYED"
                        break

            if ex_px is None:
                incomplete_count += 1
                open_pos.append(
                    {
                        "sym": sym,
                        "dr": dr,
                        "cl": cl,
                        "notional": notional,
                        "risk_usd": risk_usd,
                        "exit_m": flat_m + 999,
                        "net_pnl": 0.0,
                        "reason": "INCOMPLETE",
                        "incomplete": True,
                        "trade": None,
                    }
                )
                continue

            fees = calculate_effective_regulatory_fees(shares, notional, shares * ex_px, dr, d)
            gross_pnl = dr * (ex_px - fill_px) * shares
            net_pnl = gross_pnl - fees
            tr = SimulatedExitTrade(
                session_date=d,
                proposal_id=p.proposal_id,
                comp_ms=ev.comp_ms,
                fill_ms=ev.session_open_ms + em * 60_000,
                exit_ms=ev.session_open_ms + ex_m * 60_000,
                symbol=sym,
                direction=dr,
                cluster=cl,
                setup=p.setup,
                setup_noul=p.setup_noul,
                stop_noul=p.stop_noul,
                regime_tag=plan.regime_tag,
                shares=shares,
                fill_price_usd=fill_px,
                exit_price_usd=ex_px,
                notional_usd=notional,
                risk_usd=risk_usd,
                gross_pnl_usd=gross_pnl,
                fees_usd=fees,
                net_pnl_usd=net_pnl,
                exit_reason=reason,
            )
            open_pos.append(
                {
                    "sym": sym,
                    "dr": dr,
                    "cl": cl,
                    "notional": notional,
                    "risk_usd": risk_usd,
                    "exit_m": ex_m,
                    "net_pnl": net_pnl,
                    "reason": reason,
                    "incomplete": False,
                    "trade": tr,
                }
            )

        for pos in sorted(open_pos, key=lambda x: x["exit_m"]):
            if not pos["incomplete"]:
                day_pnl += pos["net_pnl"]
                all_trades.append(pos["trade"])
        daily_pnl[d] = day_pnl

    ordered = sorted(dates)
    vals = np.array([daily_pnl[d] for d in ordered], dtype=float)
    mean_d = float(np.mean(vals)) if len(vals) else 0.0
    std_d = float(np.std(vals, ddof=1)) if len(vals) > 1 else 0.0
    sharpe = mean_d / std_d * math.sqrt(252.0) if std_d > 0.0 else 0.0
    e0 = [daily_pnl[d] for d in ordered if d <= E0_END_DATE]
    e1 = [daily_pnl[d] for d in ordered if E0_END_DATE < d <= E1_END_DATE]
    e2 = [daily_pnl[d] for d in ordered if d >= E2_START_DATE]
    return {
        "meanDailyUsd": round(mean_d, 2),
        "sharpe": round(sharpe, 2),
        "tradeCount": len(all_trades),
        "incompleteCount": incomplete_count,
        "e0MeanDailyUsd": round(float(np.mean(e0)), 2) if e0 else 0.0,
        "e1MeanDailyUsd": round(float(np.mean(e1)), 2) if e1 else 0.0,
        "e2MeanDailyUsd": round(float(np.mean(e2)), 2) if e2 else 0.0,
        "dailyPnl": {d: round(daily_pnl[d], 2) for d in ordered},
    }


def run_walk_forward_ceiling_selection(
    dates: Sequence[str],
    per_ceiling_daily: Mapping[float, Mapping[str, float]],
    *,
    warmup_dates: int = 5,
    mode_label: str = "early_inflection_runner",
) -> dict[str, Any]:
    """Expanding-window causal selection of ``early_setup_noul_ceiling`` using strictly prior dates."""
    ordered = sorted(dates)
    ceilings = sorted(per_ceiling_daily.keys())
    if len(ordered) <= warmup_dates or not ceilings:
        return {"mode": mode_label, "oosDates": 0, "meanDailyUsd": 0.0, "selectedCeilings": {}}

    oos_vals: list[float] = []
    selected: dict[str, float] = {}
    for idx in range(warmup_dates, len(ordered)):
        test_d = ordered[idx]
        train_ds = ordered[:idx]
        best_c = max(ceilings, key=lambda c: float(np.mean([per_ceiling_daily[c].get(d, 0.0) for d in train_ds])))
        selected[test_d] = best_c
        oos_vals.append(float(per_ceiling_daily[best_c].get(test_d, 0.0)))

    arr = np.asarray(oos_vals, dtype=float)
    std = float(np.std(arr, ddof=1)) if len(arr) > 1 else 0.0
    return {
        "mode": mode_label,
        "warmupDates": warmup_dates,
        "oosDates": len(oos_vals),
        "meanDailyUsd": round(float(np.mean(arr)), 2),
        "sharpe": round(float(np.mean(arr)) / std * math.sqrt(252.0), 2) if std > 0.0 else 0.0,
        "positiveDays": int(np.sum(arr > 0.0)),
        "negativeDays": int(np.sum(arr < 0.0)),
        "selectedCeilings": selected,
    }


def verify_vault_manifests(bundle_dir: Path, hft_dir: Path) -> dict[str, str]:
    """Verify SHA-256 digests for both immutable vaults and the Wave 7 compounding ledger."""
    c_manifest_path = bundle_dir / "MANIFEST.json"
    c_ledger_path = bundle_dir / "wave7-compounding-ledger.json"
    h_manifest_path = hft_dir / "MANIFEST.json"

    c_sha = _sha256_file(c_manifest_path)
    l_sha = _sha256_file(c_ledger_path)
    h_sha = _sha256_file(h_manifest_path)

    if c_sha != EXPECTED_COMPOUND_MANIFEST_SHA256:
        raise ValueError(f"compound MANIFEST mismatch: {c_sha} != {EXPECTED_COMPOUND_MANIFEST_SHA256}")
    if l_sha != EXPECTED_WAVE7_LEDGER_SHA256:
        raise ValueError(f"wave7 ledger mismatch: {l_sha} != {EXPECTED_WAVE7_LEDGER_SHA256}")
    if h_sha != EXPECTED_HFT_MANIFEST_SHA256:
        raise ValueError(f"hft MANIFEST mismatch: {h_sha} != {EXPECTED_HFT_MANIFEST_SHA256}")

    c_manifest = json.loads(c_manifest_path.read_text(encoding="utf-8"))
    c_files = {entry["path"]: entry["sha256"] for entry in c_manifest.get("files", ())}
    for rel in ("live-ch/iex_1m_bars_20260824_20261218.tsv.gz", "live-pg/jev_completed_receipts.tsv.gz"):
        actual = _sha256_file(bundle_dir / rel)
        if actual != c_files.get(rel):
            raise ValueError(f"{rel} SHA-256 mismatch: {actual} != {c_files.get(rel)}")

    h_manifest = json.loads(h_manifest_path.read_text(encoding="utf-8"))
    h_files = {entry["path"]: entry["sha256"] for entry in h_manifest.get("files", ())}
    for rel in ("hft_5s_quotes_ofi_20261111_20261218.tsv.gz", "hft_5s_trades_20261111_20261218.tsv.gz"):
        actual = _sha256_file(hft_dir / rel)
        if actual != h_files.get(rel):
            raise ValueError(f"{rel} SHA-256 mismatch: {actual} != {h_files.get(rel)}")

    return {
        "compoundManifestSha256": c_sha,
        "wave7LedgerSha256": l_sha,
        "hftManifestSha256": h_sha,
    }


def _load_5s_quotes_and_trades(
    hft_dir: Path,
) -> tuple[
    dict[tuple[str, str], list[Quote5s]],
    dict[tuple[str, str], list[int]],
    dict[tuple[str, str], list[Trade5s]],
    dict[tuple[str, str], list[int]],
    list[str],
]:
    open_cache: dict[str, int] = {}

    def _open_ms(session_date: str) -> int:
        val = open_cache.get(session_date)
        if val is None:
            val = _session_open_utc_ms(session_date)
            open_cache[session_date] = val
        return val

    quotes: dict[tuple[str, str], list[Quote5s]] = defaultdict(list)
    q_dates: set[str] = set()
    with gzip.open(hft_dir / "hft_5s_quotes_ofi_20261111_20261218.tsv.gz", "rt", encoding="utf-8") as fh:
        fh.readline()
        for line in fh:
            parts = line.rstrip("\n").split("\t")
            sym = parts[0]
            if sym not in V54_CANDIDATE_SYMBOLS:
                continue
            ts = parts[1]
            d = ts[:10]
            q_dates.add(d)
            ms = _parse_utc_ms(ts)
            off = ms - _open_ms(d)
            if -60_000 <= off < 395 * 60_000:
                quotes[(sym, d)].append(
                    Quote5s(
                        ts_ms=ms,
                        bid=float(parts[5]),
                        ask=float(parts[6]),
                        bid_sz=int(parts[7]),
                        ask_sz=int(parts[8]),
                        spread_bps=float(parts[12]),
                    )
                )

    quote_ts: dict[tuple[str, str], list[int]] = {}
    for key, seq in quotes.items():
        seq.sort(key=lambda item: item.ts_ms)
        quote_ts[key] = [item.ts_ms for item in seq]

    trades: dict[tuple[str, str], list[Trade5s]] = defaultdict(list)
    with gzip.open(hft_dir / "hft_5s_trades_20261111_20261218.tsv.gz", "rt", encoding="utf-8") as fh:
        fh.readline()
        for line in fh:
            parts = line.rstrip("\n").split("\t")
            sym = parts[0]
            if sym not in V54_CANDIDATE_SYMBOLS:
                continue
            ts = parts[1]
            d = ts[:10]
            ms = _parse_utc_ms(ts)
            off = ms - _open_ms(d)
            if -60_000 <= off < 395 * 60_000:
                trades[(sym, d)].append(
                    Trade5s(
                        ts_ms=ms,
                        open=float(parts[3]),
                        high=float(parts[4]),
                        low=float(parts[5]),
                        close=float(parts[6]),
                        volume=int(float(parts[7])),
                    )
                )

    trade_ts: dict[tuple[str, str], list[int]] = {}
    for key, seq in trades.items():
        seq.sort(key=lambda item: item.ts_ms)
        trade_ts[key] = [item.ts_ms for item in seq]

    return quotes, quote_ts, trades, trade_ts, sorted(q_dates)


def _summary_to_dict(summary: PortfolioReplaySummary, policy: PostApprovalExitPolicy) -> dict[str, Any]:
    return {
        "policyHash": policy.policy_hash(),
        "mode": policy.mode,
        "earlySetupNoulCeiling": policy.early_setup_noul_ceiling,
        "meanDailyUsd": round(summary.mean_daily_pnl_usd, 2),
        "totalPnlUsd": round(summary.total_pnl_usd, 2),
        "sharpe": round(summary.sharpe, 2),
        "maxDrawdownUsd": round(summary.max_drawdown_usd, 2),
        "tradeCount": summary.trade_count,
        "incompleteExitCount": len(summary.incomplete_exits),
        "winRate": round(summary.win_rate, 4),
        "positiveDays": summary.positive_days,
        "negativeDays": summary.negative_days,
        "idleDays": summary.idle_days,
        "worstDayPnlUsd": round(summary.worst_day_pnl_usd, 2),
        "bestDayPnlUsd": round(summary.best_day_pnl_usd, 2),
        "exBestDayMeanUsd": round(summary.ex_best_day_mean_usd, 2),
        "h1MeanDailyUsd": round(summary.h1_mean_daily_usd, 2),
        "h2MeanDailyUsd": round(summary.h2_mean_daily_usd, 2),
        "exNvdaMeanDailyUsd": round(summary.ex_nvda_mean_daily_usd, 2),
        "minLosoMeanDailyUsd": round(summary.min_loso_mean_daily_usd, 2),
        "peakGrossPct": round(summary.peak_gross_pct, 2),
        "peakOpenRiskBps": round(summary.peak_open_risk_bps, 2),
        "minAvailableCashUsd": round(summary.min_available_cash_usd, 2),
        "maxConcurrentSeen": summary.max_concurrent_seen,
        "skipCounts": summary.skip_counts,
    }


def _paired_comparison(
    cand: PortfolioReplaySummary,
    ctrl: PortfolioReplaySummary,
) -> dict[str, Any]:
    dates = sorted(set(cand.daily_pnl) & set(ctrl.daily_pnl))
    c_arr = [cand.daily_pnl[d] for d in dates]
    b_arr = [ctrl.daily_pnl[d] for d in dates]
    diffs = np.asarray(c_arr, dtype=float) - np.asarray(b_arr, dtype=float)
    std = float(np.std(diffs, ddof=1)) if len(diffs) > 1 else 0.0
    t_stat = float(np.mean(diffs)) / (std / math.sqrt(len(diffs))) if std > 0.0 else 0.0
    boot = run_block_bootstrap(c_arr, b_arr, n_draws=10_000, seed=42)
    perm_p = _paired_sign_flip_p(diffs.tolist(), n_draws=10_000, seed=42)
    return {
        "dates": len(dates),
        "meanDeltaDailyUsd": round(float(np.mean(diffs)), 2),
        "pairedTStat": round(t_stat, 2),
        "permPValue": round(perm_p, 4),
        "bootstrapPPositive": round(boot["pPositive"], 4),
        "ci95LowUsd": round(boot["ci95LowUsd"], 2),
        "ci95HighUsd": round(boot["ci95HighUsd"], 2),
    }


def _load_receipt_metadata(receipts_path: Path) -> dict[str, tuple[str, int]]:
    pid_meta: dict[str, tuple[str, int]] = {}
    with gzip.open(receipts_path, "rt", encoding="utf-8") as fh:
        for row in csv.DictReader(fh, delimiter="\t"):
            if row["symbol"] not in V54_CANDIDATE_SYMBOLS:
                continue
            if row.get("jev_status") != "RECEIVED" or row.get("disposition_status") != "READY":
                continue
            comp = row.get("jev_completed_at", "").strip()
            raw_props = row.get("proposals_json", "").strip()
            if not comp or not raw_props:
                continue
            comp_ms = _parse_utc_ms(comp)
            for prop in json.loads(raw_props):
                pid = prop.get("proposalId")
                if pid:
                    pid_meta[str(pid)] = (row["request_id"], comp_ms)
    return pid_meta


def run_post_approval_exit_study(
    compound_dir: Path,
    hft_dir: Path,
    *,
    extra_slip_bps: float = 2.0,
) -> dict[str, Any]:
    """Run the full vault-verified post-approval Jev exit governance study."""
    digests = verify_vault_manifests(compound_dir, hft_dir)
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
    all_dates = sorted(all_props.keys())
    close_minutes = resolve_session_close_minutes(all_dates)
    pid_meta = _load_receipt_metadata(compound_dir / "live-pg/jev_completed_receipts.tsv.gz")
    quotes, quote_ts, trades, trade_ts, q23_dates = _load_5s_quotes_and_trades(hft_dir)

    events_by_date: dict[str, list[ApprovalEvent5s]] = defaultdict(list)
    opp_by_date_sym_dir: dict[tuple[str, str, int], list[int]] = defaultdict(list)
    for d in all_dates:
        om = _session_open_utc_ms(d)
        flat_m = close_minutes.get(d, 390) - 5
        flat_ms = om + flat_m * 60_000
        best_per_group: dict[tuple[str, int, str], tuple[tuple[float, float, float], ApprovalEvent5s]] = {}
        for p in all_props.get(d, ()):
            if p.symbol not in V54_CANDIDATE_SYMBOLS or not p.passes_v53_confirmation(DEFAULT_CONFIRMATION_FLOOR):
                continue
            meta = pid_meta.get(p.proposal_id)
            if meta is None:
                continue
            req_id, comp_ms = meta
            opp_by_date_sym_dir[(d, p.symbol, p.direction)].append(comp_ms)
            gkey = (p.symbol, p.direction, req_id)
            rank = (p.joint_confirm_sum, p.p_min2, p.raw_rr)
            ev = ApprovalEvent5s(
                proposal=p,
                request_id=req_id,
                comp_ms=comp_ms,
                session_open_ms=om,
                flatten_ms=flat_ms,
                flatten_minute=flat_m,
            )
            if gkey not in best_per_group or rank > best_per_group[gkey][0]:
                best_per_group[gkey] = (rank, ev)
        events_by_date[d] = sorted(
            (pair[1] for pair in best_per_group.values()),
            key=lambda item: (item.comp_ms, item.proposal.symbol, item.proposal.proposal_id),
        )
    for key in opp_by_date_sym_dir:
        opp_by_date_sym_dir[key].sort()

    # Panel A: ALL v53-approved proposals (zero entry skipping for dual/fixed/stall/opp arms)
    panel_a_policies: dict[str, PostApprovalExitPolicy] = {
        "FIX_1.0x_45m": PostApprovalExitPolicy(mode="fixed", fixed_target_multiplier=1.0, fixed_max_holding_minutes=45),
        "FIX_1.5x_45m": PostApprovalExitPolicy(mode="fixed", fixed_target_multiplier=1.5, fixed_max_holding_minutes=45),
        "FIX_1.5x_EOD": PostApprovalExitPolicy(
            mode="fixed", fixed_target_multiplier=1.5, fixed_max_holding_minutes=385
        ),
        "FIX_NOTP_EOD": PostApprovalExitPolicy(
            mode="fixed", fixed_target_multiplier=None, fixed_max_holding_minutes=385
        ),
        "NOTP_STALL15": PostApprovalExitPolicy(
            mode="fixed", fixed_target_multiplier=None, fixed_max_holding_minutes=385, early_stall_minutes=15
        ),
        "OPP_JEV_EXIT": PostApprovalExitPolicy(mode="opp_jev_exit", fixed_max_holding_minutes=385),
        "JEV_PATIENCE_NO_15": PostApprovalExitPolicy(
            mode="jev_patience_dual",
            early_setup_noul_ceiling=0.80,
            early_stall_minutes=None,
            extended_stall_minutes=15,
        ),
        "JEV_PATIENCE_30_10": PostApprovalExitPolicy(
            mode="jev_patience_dual",
            early_setup_noul_ceiling=0.80,
            early_stall_minutes=30,
            extended_stall_minutes=10,
        ),
        "INV_PATIENCE_15_NO": PostApprovalExitPolicy(
            mode="inverted_patience_dual",
            early_setup_noul_ceiling=0.80,
            early_stall_minutes=None,
            extended_stall_minutes=15,
        ),
    }

    panel_a_res: dict[str, PortfolioReplaySummary] = {}
    for name, pol in panel_a_policies.items():
        panel_a_res[name] = replay_5s_post_approval_portfolio(
            q23_dates,
            events_by_date,
            quotes,
            quote_ts,
            trades,
            trade_ts,
            opp_by_date_sym_dir,
            pol,
            V7_2_5X_CAPPED,
            extra_slip_bps=extra_slip_bps,
        )

    # Panel B: matched early-inflection entries ONLY (0.70 <= setup_noul < 0.80) + inverted control (>= 0.80)
    early_events_by_date = {
        d: [ev for ev in events_by_date.get(d, ()) if ev.proposal.setup_noul < 0.80] for d in q23_dates
    }
    panel_b_policies: dict[str, tuple[PostApprovalExitPolicy, Mapping[str, Sequence[ApprovalEvent5s]]]] = {
        "EARLY_FIX_1.0x_45m": (
            PostApprovalExitPolicy(mode="fixed", fixed_target_multiplier=1.0, fixed_max_holding_minutes=45),
            early_events_by_date,
        ),
        "EARLY_FIX_1.5x_45m": (
            PostApprovalExitPolicy(mode="fixed", fixed_target_multiplier=1.5, fixed_max_holding_minutes=45),
            early_events_by_date,
        ),
        "EARLY_FIX_1.5x_EOD": (
            PostApprovalExitPolicy(mode="fixed", fixed_target_multiplier=1.5, fixed_max_holding_minutes=385),
            early_events_by_date,
        ),
        "EARLY_OPP_JEV_EXIT": (
            PostApprovalExitPolicy(mode="opp_jev_exit", fixed_max_holding_minutes=385),
            early_events_by_date,
        ),
        "EARLY_RUNNER_NOTP": (
            PostApprovalExitPolicy(mode="early_inflection_runner", early_setup_noul_ceiling=0.80),
            events_by_date,
        ),
        "EARLY_RUNNER_STALL15": (
            PostApprovalExitPolicy(
                mode="early_inflection_runner", early_setup_noul_ceiling=0.80, early_stall_minutes=15
            ),
            events_by_date,
        ),
        "EARLY_RUNNER_STALL30": (
            PostApprovalExitPolicy(
                mode="early_inflection_runner", early_setup_noul_ceiling=0.80, early_stall_minutes=30
            ),
            events_by_date,
        ),
        "INV_LATE_ONLY_NOTP": (
            PostApprovalExitPolicy(mode="inverted_late_runner", early_setup_noul_ceiling=0.80),
            events_by_date,
        ),
    }

    panel_b_res: dict[str, PortfolioReplaySummary] = {}
    for name, (pol, ev_map) in panel_b_policies.items():
        panel_b_res[name] = replay_5s_post_approval_portfolio(
            q23_dates,
            ev_map,
            quotes,
            quote_ts,
            trades,
            trade_ts,
            opp_by_date_sym_dir,
            pol,
            V7_2_5X_CAPPED,
            extra_slip_bps=extra_slip_bps,
        )

    # Cost stress (+0/+2/+3/+5bp extra on top of real displayed bid/ask) & V6 vs V7
    stress_arms = {
        "FIX_1.5x_EOD": panel_a_policies["FIX_1.5x_EOD"],
        "JEV_PATIENCE_NO_15": panel_a_policies["JEV_PATIENCE_NO_15"],
        "JEV_PATIENCE_30_10": panel_a_policies["JEV_PATIENCE_30_10"],
        "EARLY_RUNNER_NOTP": panel_b_policies["EARLY_RUNNER_NOTP"][0],
    }
    cost_stress: dict[str, dict[str, Any]] = {}
    for name, pol in stress_arms.items():
        per_slip: dict[str, float] = {}
        for sl in (0.0, 2.0, 3.0, 5.0):
            s_res = replay_5s_post_approval_portfolio(
                q23_dates,
                events_by_date,
                quotes,
                quote_ts,
                trades,
                trade_ts,
                opp_by_date_sym_dir,
                pol,
                V7_2_5X_CAPPED,
                extra_slip_bps=sl,
            )
            per_slip[str(int(sl))] = round(s_res.mean_daily_pnl_usd, 2)
        v6_res = replay_5s_post_approval_portfolio(
            q23_dates,
            events_by_date,
            quotes,
            quote_ts,
            trades,
            trade_ts,
            opp_by_date_sym_dir,
            pol,
            V6_1_8X,
            extra_slip_bps=extra_slip_bps,
        )
        cost_stress[name] = {
            "v7ExtraSlipBps": per_slip,
            "v6AtExtraSlip2bp": {
                "meanDailyUsd": round(v6_res.mean_daily_pnl_usd, 2),
                "sharpe": round(v6_res.sharpe, 2),
                "maxDrawdownUsd": round(v6_res.max_drawdown_usd, 2),
            },
        }

    # Walk-forward expanding-window causal ceiling selection on 23 quote dates
    wf_early_daily: dict[float, dict[str, float]] = {}
    wf_dual_daily: dict[float, dict[str, float]] = {}
    for c in WALK_FORWARD_CEILING_GRID:
        r_e = replay_5s_post_approval_portfolio(
            q23_dates,
            events_by_date,
            quotes,
            quote_ts,
            trades,
            trade_ts,
            opp_by_date_sym_dir,
            PostApprovalExitPolicy(mode="early_inflection_runner", early_setup_noul_ceiling=c),
            V7_2_5X_CAPPED,
            extra_slip_bps=extra_slip_bps,
        )
        r_d = replay_5s_post_approval_portfolio(
            q23_dates,
            events_by_date,
            quotes,
            quote_ts,
            trades,
            trade_ts,
            opp_by_date_sym_dir,
            PostApprovalExitPolicy(
                mode="jev_patience_dual",
                early_setup_noul_ceiling=c,
                early_stall_minutes=None,
                extended_stall_minutes=15,
            ),
            V7_2_5X_CAPPED,
            extra_slip_bps=extra_slip_bps,
        )
        wf_early_daily[c] = r_e.daily_pnl
        wf_dual_daily[c] = r_d.daily_pnl
    walk_forward = {
        "earlyInflectionRunner": run_walk_forward_ceiling_selection(
            q23_dates, wf_early_daily, warmup_dates=5, mode_label="early_inflection_runner"
        ),
        "jevPatienceDual": run_walk_forward_ceiling_selection(
            q23_dates, wf_dual_daily, warmup_dates=5, mode_label="jev_patience_dual"
        ),
    }

    # 35-day 1m out-of-time transfer (E0/E1/E2)
    transfer_35d: dict[str, Any] = {}
    for name in ("FIX_1.5x_EOD", "OPP_JEV_EXIT", "JEV_PATIENCE_NO_15", "JEV_PATIENCE_30_10"):
        transfer_35d[name] = replay_1m_post_approval_portfolio(
            all_dates,
            events_by_date,
            rth_bars,
            opp_by_date_sym_dir,
            panel_a_policies[name],
            V7_2_5X_CAPPED,
            slip_bps_per_side=extra_slip_bps,
        )
    transfer_35d["EARLY_RUNNER_NOTP"] = replay_1m_post_approval_portfolio(
        all_dates,
        events_by_date,
        rth_bars,
        opp_by_date_sym_dir,
        panel_b_policies["EARLY_RUNNER_NOTP"][0],
        V7_2_5X_CAPPED,
        slip_bps_per_side=extra_slip_bps,
    )
    transfer_35d["INV_LATE_ONLY_NOTP"] = replay_1m_post_approval_portfolio(
        all_dates,
        events_by_date,
        rth_bars,
        opp_by_date_sym_dir,
        panel_b_policies["INV_LATE_ONLY_NOTP"][0],
        V7_2_5X_CAPPED,
        slip_bps_per_side=extra_slip_bps,
    )

    # CSCV PBO (S=8) across non-inverted arms & key pairwise comparisons
    pbo_arms = {
        "FIX_1.5x_EOD": [panel_a_res["FIX_1.5x_EOD"].daily_pnl[d] for d in q23_dates],
        "FIX_NOTP_EOD": [panel_a_res["FIX_NOTP_EOD"].daily_pnl[d] for d in q23_dates],
        "NOTP_STALL15": [panel_a_res["NOTP_STALL15"].daily_pnl[d] for d in q23_dates],
        "JEV_PATIENCE_NO_15": [panel_a_res["JEV_PATIENCE_NO_15"].daily_pnl[d] for d in q23_dates],
        "JEV_PATIENCE_30_10": [panel_a_res["JEV_PATIENCE_30_10"].daily_pnl[d] for d in q23_dates],
        "EARLY_RUNNER_NOTP": [panel_b_res["EARLY_RUNNER_NOTP"].daily_pnl[d] for d in q23_dates],
    }
    cscv_pbo = {
        "sixArmMeanPbo": _compute_cscv_pbo_metric(pbo_arms, "mean", 8),
        "sixArmSortinoPbo": _compute_cscv_pbo_metric(pbo_arms, "sortino", 8),
        "sixArmSharpePbo": compute_cscv_pbo(pbo_arms, 8)["pbo"],
        "pairwise": {
            "earlyRunnerVsFix15Eod": {
                "meanPbo": _compute_cscv_pbo_metric(
                    {k: pbo_arms[k] for k in ("EARLY_RUNNER_NOTP", "FIX_1.5x_EOD")}, "mean", 8
                ),
                "sharpePbo": compute_cscv_pbo({k: pbo_arms[k] for k in ("EARLY_RUNNER_NOTP", "FIX_1.5x_EOD")}, 8)[
                    "pbo"
                ],
            },
            "earlyRunnerVsFixNotpEod": {
                "meanPbo": _compute_cscv_pbo_metric(
                    {k: pbo_arms[k] for k in ("EARLY_RUNNER_NOTP", "FIX_NOTP_EOD")}, "mean", 8
                ),
                "sharpePbo": compute_cscv_pbo({k: pbo_arms[k] for k in ("EARLY_RUNNER_NOTP", "FIX_NOTP_EOD")}, 8)[
                    "pbo"
                ],
            },
            "jevPatienceNo15VsFix15Eod": {
                "meanPbo": _compute_cscv_pbo_metric(
                    {k: pbo_arms[k] for k in ("JEV_PATIENCE_NO_15", "FIX_1.5x_EOD")}, "mean", 8
                ),
                "sharpePbo": compute_cscv_pbo({k: pbo_arms[k] for k in ("JEV_PATIENCE_NO_15", "FIX_1.5x_EOD")}, 8)[
                    "pbo"
                ],
            },
            "jevPatienceNo15VsNotpStall15": {
                "meanPbo": _compute_cscv_pbo_metric(
                    {k: pbo_arms[k] for k in ("JEV_PATIENCE_NO_15", "NOTP_STALL15")}, "mean", 8
                ),
                "sharpePbo": compute_cscv_pbo({k: pbo_arms[k] for k in ("JEV_PATIENCE_NO_15", "NOTP_STALL15")}, 8)[
                    "pbo"
                ],
            },
        },
    }

    # Real-vault discrete-event causality perturbation audit across all 23 quote dates
    total_cutoffs = 0
    total_flipped = 0
    for d in q23_dates:
        ev_list = events_by_date.get(d, ())
        if not ev_list:
            continue
        q_map = {sym: quotes[(sym, d)] for sym in V54_CANDIDATE_SYMBOLS if (sym, d) in quotes}
        qt_map = {sym: quote_ts[(sym, d)] for sym in V54_CANDIDATE_SYMBOLS if (sym, d) in quote_ts}
        t_map = {sym: trades[(sym, d)] for sym in V54_CANDIDATE_SYMBOLS if (sym, d) in trades}
        tt_map = {sym: trade_ts[(sym, d)] for sym in V54_CANDIDATE_SYMBOLS if (sym, d) in trade_ts}
        opp_map = {
            (sym, dr): opp_by_date_sym_dir[(d, sym, dr)]
            for sym in V54_CANDIDATE_SYMBOLS
            for dr in (-1, 1)
            if (d, sym, dr) in opp_by_date_sym_dir
        }
        audit = verify_5s_causality_perturbation(
            d,
            ev_list,
            q_map,
            qt_map,
            t_map,
            tt_map,
            opp_map,
            panel_a_policies["JEV_PATIENCE_NO_15"],
            V7_2_5X_CAPPED,
            extra_slip_bps=extra_slip_bps,
            max_cutoffs=4,
        )
        total_cutoffs += audit["cutoffsTested"]
        total_flipped += audit["flippedAdmissions"]

    paired = {
        "panelA_jevPatienceNo15_vs_fix15Eod": _paired_comparison(
            panel_a_res["JEV_PATIENCE_NO_15"], panel_a_res["FIX_1.5x_EOD"]
        ),
        "panelA_jevPatience30_10_vs_fix15Eod": _paired_comparison(
            panel_a_res["JEV_PATIENCE_30_10"], panel_a_res["FIX_1.5x_EOD"]
        ),
        "panelA_jevPatienceNo15_vs_notpStall15": _paired_comparison(
            panel_a_res["JEV_PATIENCE_NO_15"], panel_a_res["NOTP_STALL15"]
        ),
        "panelB_earlyRunner_vs_matchedFix15Eod": _paired_comparison(
            panel_b_res["EARLY_RUNNER_NOTP"], panel_b_res["EARLY_FIX_1.5x_EOD"]
        ),
        "panelB_earlyRunner_vs_oppJevExit": _paired_comparison(
            panel_b_res["EARLY_RUNNER_NOTP"], panel_b_res["EARLY_OPP_JEV_EXIT"]
        ),
        "panelB_earlyRunner_vs_invLateOnly": _paired_comparison(
            panel_b_res["EARLY_RUNNER_NOTP"], panel_b_res["INV_LATE_ONLY_NOTP"]
        ),
    }

    primary_cand = panel_b_res["EARLY_RUNNER_NOTP"]
    primary_base = panel_b_res["EARLY_FIX_1.5x_EOD"]
    verdict = (
        "SHADOW_VALIDATION_CANDIDATE"
        if (
            primary_cand.mean_daily_pnl_usd > 0.0
            and primary_cand.h1_mean_daily_usd > 0.0
            and primary_cand.h2_mean_daily_usd > 0.0
            and primary_cand.min_loso_mean_daily_usd > 0.0
            and primary_cand.mean_daily_pnl_usd > panel_b_res["INV_LATE_ONLY_NOTP"].mean_daily_pnl_usd
            and total_flipped == 0
            and len(primary_cand.incomplete_exits) == 0
            and primary_cand.min_available_cash_usd >= -1e-6
        )
        else "NO_PROMOTION"
    )

    # Strip per-date arrays from 35d transfer summary for compact JSON outputs
    transfer_compact = {k: {fk: fv for fk, fv in v.items() if fk != "dailyPnl"} for k, v in transfer_35d.items()}

    return {
        "schemaVersion": SCHEMA_VERSION,
        "verdict": verdict,
        "capitalUsd": DEFAULT_FIXED_CAPITAL_USD,
        "extraSlippageBpsPerSide": extra_slip_bps,
        "quoteDatesCount": len(q23_dates),
        "quoteDateRange": [q23_dates[0], q23_dates[-1]] if q23_dates else [],
        "allReceiptDatesCount": len(all_dates),
        "vaultDigests": digests,
        "causalityAudit": {
            "cutoffsTested": total_cutoffs,
            "flippedAdmissions": total_flipped,
        },
        "panelAAllV53": {name: _summary_to_dict(res, panel_a_policies[name]) for name, res in panel_a_res.items()},
        "panelBMatchedEarly": {
            name: _summary_to_dict(res, panel_b_policies[name][0]) for name, res in panel_b_res.items()
        },
        "pairedComparisons": paired,
        "costStress": cost_stress,
        "walkForwardCeiling": walk_forward,
        "transfer35d1m": transfer_compact,
        "cscvPbo": cscv_pbo,
        "headlineMetrics": {
            "arm": "jevpath-post-approval-exit",
            "category": "post_approval_exit_horizon_governance",
            "verdict": verdict,
            "baselineDailyUsd": round(primary_base.mean_daily_pnl_usd, 2),
            "candidateDailyUsd": round(primary_cand.mean_daily_pnl_usd, 2),
            "deltaDailyUsd": round(primary_cand.mean_daily_pnl_usd - primary_base.mean_daily_pnl_usd, 2),
            "sharpe": round(primary_cand.sharpe, 2),
            "maxDrawdownUsd": round(primary_cand.max_drawdown_usd, 2),
            "winRate": round(primary_cand.win_rate, 4),
            "minLosoUsd": round(primary_cand.min_loso_mean_daily_usd, 2),
            "costStressBps": cost_stress["EARLY_RUNNER_NOTP"]["v7ExtraSlipBps"],
            "regimeSplits": {
                "h1QuoteEra": round(primary_cand.h1_mean_daily_usd, 2),
                "h2QuoteEra": round(primary_cand.h2_mean_daily_usd, 2),
                "e0PreQuote1m": transfer_compact["EARLY_RUNNER_NOTP"]["e0MeanDailyUsd"],
                "e1QuoteH1_1m": transfer_compact["EARLY_RUNNER_NOTP"]["e1MeanDailyUsd"],
                "e2QuoteH2_1m": transfer_compact["EARLY_RUNNER_NOTP"]["e2MeanDailyUsd"],
            },
            "reliabilityImpact": "shadow-only research module; zero live policy or authority mutations",
            "nextCompoundingStep": (
                "Validate early_inflection_runner and jev_patience_dual in shadow telemetry on forward PAPER "
                "sessions with real NBBO/SIP quotes; do not promote to live authority before exceeding $1,000/day."
            ),
        },
    }


def _render_proof_text(report: dict[str, Any]) -> str:
    lines: list[str] = [
        f"Bayn Post-Approval Jev Exit & Horizon Governance Proof ({report['schemaVersion']})",
        f"Verdict: {report['verdict']}",
        f"Capital: ${report['capitalUsd']:,.2f} fixed | Extra slip: +{report['extraSlippageBpsPerSide']} bp/side",
        f"Quote dates: {report['quoteDatesCount']} ({report['quoteDateRange'][0]}..{report['quoteDateRange'][1]})",
        f"Causality perturbation audit: {report['causalityAudit']['cutoffsTested']} cutoffs, "
        f"{report['causalityAudit']['flippedAdmissions']} flipped admissions",
        "",
        "Panel A — ALL v53-approved proposals (zero entry skipping for fixed/dual/stall/opp):",
        f"{'Arm':22s} {'$/day':>8s} {'SR':>6s} {'MaxDD':>8s} {'Tr':>4s} {'Inc':>3s} "
        f"{'H1':>7s} {'H2':>7s} {'exNVDA':>7s} {'mLOSO':>7s} {'minCash':>9s}",
    ]
    for name, row in report["panelAAllV53"].items():
        lines.append(
            f"{name:22s} {row['meanDailyUsd']:+8.2f} {row['sharpe']:+6.2f} {row['maxDrawdownUsd']:8.1f} "
            f"{row['tradeCount']:4d} {row['incompleteExitCount']:3d} {row['h1MeanDailyUsd']:+7.1f} "
            f"{row['h2MeanDailyUsd']:+7.1f} {row['exNvdaMeanDailyUsd']:+7.1f} "
            f"{row['minLosoMeanDailyUsd']:+7.1f} {row['minAvailableCashUsd']:9.1f}"
        )

    lines.extend(
        [
            "",
            "Panel B — Matched early-inflection entries (0.70 <= setup_noul < 0.80) + inverted control:",
            f"{'Arm':22s} {'$/day':>8s} {'SR':>6s} {'MaxDD':>8s} {'Tr':>4s} {'Inc':>3s} "
            f"{'H1':>7s} {'H2':>7s} {'exNVDA':>7s} {'mLOSO':>7s} {'minCash':>9s}",
        ]
    )
    for name, row in report["panelBMatchedEarly"].items():
        lines.append(
            f"{name:22s} {row['meanDailyUsd']:+8.2f} {row['sharpe']:+6.2f} {row['maxDrawdownUsd']:8.1f} "
            f"{row['tradeCount']:4d} {row['incompleteExitCount']:3d} {row['h1MeanDailyUsd']:+7.1f} "
            f"{row['h2MeanDailyUsd']:+7.1f} {row['exNvdaMeanDailyUsd']:+7.1f} "
            f"{row['minLosoMeanDailyUsd']:+7.1f} {row['minAvailableCashUsd']:9.1f}"
        )

    lines.append("")
    lines.append("Paired comparisons (10,000-draw sign-flip permutation & day-block bootstrap):")
    for label, comp in report["pairedComparisons"].items():
        lines.append(
            f"  {label}: delta={comp['meanDeltaDailyUsd']:+.2f}/d, t={comp['pairedTStat']:+.2f}, "
            f"perm_p={comp['permPValue']:.4f}, P(>0)={comp['bootstrapPPositive']:.4f}, "
            f"95%CI=[{comp['ci95LowUsd']:+.2f}, {comp['ci95HighUsd']:+.2f}]"
        )

    lines.append("")
    lines.append("Cost stress (V7 extra slip/side on top of real displayed bid/ask) & V6 @ +2bp:")
    for name, st in report["costStress"].items():
        slip_str = "  ".join(f"+{k}bp:{v:+.2f}" for k, v in st["v7ExtraSlipBps"].items())
        v6 = st["v6AtExtraSlip2bp"]
        lines.append(f"  {name:22s}: {slip_str} | V6@+2bp: {v6['meanDailyUsd']:+.2f} (SR {v6['sharpe']:+.2f})")

    lines.append("")
    lines.append("Walk-forward expanding-window causal ceiling selection (5-date warmup):")
    for key, wf in report["walkForwardCeiling"].items():
        lines.append(
            f"  {key:24s}: OOS={wf['oosDates']}d, $/day={wf['meanDailyUsd']:+.2f}, "
            f"SR={wf['sharpe']:+.2f}, +/{wf['positiveDays']}/-{wf['negativeDays']}"
        )

    lines.append("")
    lines.append("35-day 1-minute IEX transfer (E0=Oct26-Nov13 | E1=Nov16-Nov25 | E2=Dec02-Dec18):")
    for name, tr in report["transfer35d1m"].items():
        lines.append(
            f"  {name:22s}: $/day={tr['meanDailyUsd']:+.2f} SR={tr['sharpe']:+.2f} "
            f"E0={tr['e0MeanDailyUsd']:+.1f} E1={tr['e1MeanDailyUsd']:+.1f} E2={tr['e2MeanDailyUsd']:+.1f} "
            f"inc={tr['incompleteCount']}"
        )

    lines.append("")
    pbo = report["cscvPbo"]
    lines.append(
        f"CSCV PBO (S=8, 6 non-inverted arms): mean={pbo['sixArmMeanPbo']:.4f}, "
        f"sortino={pbo['sixArmSortinoPbo']:.4f}, sharpe={pbo['sixArmSharpePbo']:.4f}"
    )
    for k, v in pbo["pairwise"].items():
        lines.append(f"  2-arm {k}: meanPBO={v['meanPbo']:.4f}, sharpePBO={v['sharpePbo']:.4f}")

    return "\n".join(lines) + "\n"


def main(argv: Sequence[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Run Bayn post-approval Jev exit & horizon governance study.")
    parser.add_argument("--compound-dir", type=Path, required=True)
    parser.add_argument("--hft-dir", type=Path, required=True)
    parser.add_argument("--output-dir", type=Path, required=True)
    parser.add_argument("--extra-slip-bps", type=float, default=2.0)
    args = parser.parse_args(argv)

    args.output_dir.mkdir(parents=True, exist_ok=True)
    report = run_post_approval_exit_study(
        args.compound_dir,
        args.hft_dir,
        extra_slip_bps=args.extra_slip_bps,
    )
    summary_path = args.output_dir / "summary.json"
    metrics_path = args.output_dir / "jev-metrics.json"
    proof_path = args.output_dir / "jev-proof.txt"

    summary_path.write_text(json.dumps(report, indent=2, sort_keys=True) + "\n", encoding="utf-8")
    metrics_path.write_text(json.dumps(report["headlineMetrics"], indent=2, sort_keys=True) + "\n", encoding="utf-8")
    proof_text = _render_proof_text(report)
    proof_path.write_text(proof_text, encoding="utf-8")
    print(proof_text, end="")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
