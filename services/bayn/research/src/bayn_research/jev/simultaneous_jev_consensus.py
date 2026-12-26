"""Causal simultaneous Jev answer consensus, disagreement & common-move evaluator.

Research-only Wave 2 module (`codex/bayn-w2-1226-jevconsensus`) testing whether simultaneous
genuine Jev answers across names collectively sense a common move or carry actionable
agreement/disagreement signal at fixed capital ($93,005.28).

Core causality & execution realism invariants:
  - Verifies immutable vault `MANIFEST.json`, `wave7-compounding-ledger.json`, and every
    consumed file SHA-256 digest before reading data.
  - Strict causal batch completion clock: for any rule conditioned on simultaneous peer Jev
    answers in a batch, decision clock is `max(proposal_eval_ms, max(peer.completed_at_ms))`
    — never `observed_at` and never an earlier peer's completion time.
  - Paired bucket-close 5s top-of-book quotes (`last_bid`/`last_ask` paired with
    `last_bid_size`/`last_ask_size`, observed at `arr_ms + 5_000`).
  - Multi-slice `IOC_MULTISLICE_12B` (60s, 12 buckets) with non-reusable bucket depth tracking
    and bucket-close protective-stop breach abort.
  - `WorkingOrderReservation` holding slot, symbol, cluster, gross, worst-case directional net,
    risk, and funding (150% short collateral) until `working_end_ms`, even on zero fill.
  - Zero silently dropped exits: missing bars or unpriced exits raise `IncompleteExitError`
    (or increment `incomplete_exits` under `incomplete_exit_policy="mark_incomplete"`).
  - Applies `exit_slip_bps` to ALL exits including `TARGET`, with `target_require_strict_through=True`
    and `exit_bar_participation_cap=0.25`.
  - Reports BOTH the 24-date eligible denominator (`2026-11-16..2026-12-18`, retaining
    `2026-12-04` as `$0.00` flagged `UNKNOWN_NO_QUOTE_DATA` alongside idle days `2026-11-27`,
    `2026-11-30`, `2026-12-01`) AND the 23-date PR #17645 parity denominator.
  - Includes a shadow-only `v59` (`jev-1.16.0`) simultaneous-batch diagnostic adapter so
    external Dec 21-24 responses can be evaluated without touching live/production code.
  - Never submits orders, reads credentials, calls paid models, or mutates live/pinned state.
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
from dataclasses import asdict, dataclass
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

NY_TZ = ZoneInfo("America/New_York")
DEFAULT_EQUITY_USD = 93_005.28
DEFAULT_BUCKET_5S_MS = 5_000
TICK_USD = 0.01
EARLY_CHOP_END_DATE = "2026-11-25"
UNKNOWN_COVERAGE_DATE = "2026-12-04"
TWO_SIDED_START_DATE = "2026-11-16"
TWO_SIDED_END_DATE = "2026-12-18"
DEFAULT_BORROW_BPS_YEAR = 100.0
DEFAULT_INFERENCE_COST_USD = 0.002
TRADING_MINUTES_PER_YEAR = 390.0 * 252.0

EXPECTED_WAVE7_LEDGER_SHA256 = "678f42577f659abd49f297b8f5e2ed9460065af9e2bc49a0c6a2a60f1dffafb0"
CONSUMED_COMPOUND_FILES: tuple[str, ...] = (
    "live-ch/iex_1m_bars_20260824_20261218.tsv.gz",
    "live-pg/jev_completed_receipts.tsv.gz",
)
CONSUMED_HFT_FILES: tuple[str, ...] = (
    "hft_5s_quotes_ofi_20261111_20261218.tsv.gz",
    "hft_5s_trades_20261111_20261218.tsv.gz",
)

EnvelopeKind = Literal["conservative_v6", "v7_2_5x_capped"]
ExitHorizonKind = Literal["unchoked_1_5x_session", "v53_45m_be20"]
IncompleteExitPolicy = Literal["raise", "mark_incomplete"]
BatchGroupingKey = Literal["obs_sec", "cycle_id"]
ConsensusCategory = Literal[
    "SAME_SYM_CONFLICT",
    "CROSS_SYM_CONFLICT",
    "UNANIMOUS_AGREE",
    "SOLO_WITH_PEERS",
    "ALONE_NO_PEERS",
]


class IncompleteExitError(RuntimeError):
    """Raised when no valid exit bar is available and incomplete_exit_policy='raise'."""


class VaultIntegrityError(RuntimeError):
    """Raised when a vault manifest or consumed member fails SHA-256 verification."""


# ---------------------------------------------------------------------------
# Vault integrity & core data structures
# ---------------------------------------------------------------------------


def _sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as fh:
        for chunk in iter(lambda: fh.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def verify_vault_digests(compound_dir: Path, hft_dir: Path) -> dict[str, str]:
    """Fail-closed SHA-256 verification for both vaults and consumed members."""
    digests: dict[str, str] = {}

    c_manifest_path = compound_dir / "MANIFEST.json"
    if not c_manifest_path.is_file():
        raise VaultIntegrityError(f"Missing compound manifest: {c_manifest_path}")
    c_manifest_sha = _sha256_file(c_manifest_path)
    if c_manifest_sha != EXPECTED_COMPOUND_MANIFEST_SHA256:
        raise VaultIntegrityError(
            f"Compound MANIFEST.json SHA mismatch: {c_manifest_sha} != {EXPECTED_COMPOUND_MANIFEST_SHA256}"
        )
    digests["jev-compound-v1/MANIFEST.json"] = c_manifest_sha

    ledger_path = compound_dir / "wave7-compounding-ledger.json"
    if not ledger_path.is_file():
        raise VaultIntegrityError(f"Missing wave7 ledger: {ledger_path}")
    ledger_sha = _sha256_file(ledger_path)
    if ledger_sha != EXPECTED_WAVE7_LEDGER_SHA256:
        raise VaultIntegrityError(f"wave7 ledger SHA mismatch: {ledger_sha} != {EXPECTED_WAVE7_LEDGER_SHA256}")
    digests["jev-compound-v1/wave7-compounding-ledger.json"] = ledger_sha

    c_manifest = json.loads(c_manifest_path.read_text(encoding="utf-8"))
    c_expected = {entry["path"]: entry["sha256"] for entry in c_manifest["files"]}
    for rel in CONSUMED_COMPOUND_FILES:
        actual = _sha256_file(compound_dir / rel)
        exp = c_expected.get(rel)
        if exp is None or actual != exp:
            raise VaultIntegrityError(f"Compound member SHA mismatch for {rel}: {actual} != {exp}")
        digests[f"jev-compound-v1/{rel}"] = actual

    h_manifest_path = hft_dir / "MANIFEST.json"
    if not h_manifest_path.is_file():
        raise VaultIntegrityError(f"Missing HFT manifest: {h_manifest_path}")
    h_manifest_sha = _sha256_file(h_manifest_path)
    if h_manifest_sha != EXPECTED_HFT_MANIFEST_SHA256:
        raise VaultIntegrityError(f"HFT MANIFEST.json SHA mismatch: {h_manifest_sha} != {EXPECTED_HFT_MANIFEST_SHA256}")
    digests["jev-hft-pack-v1/MANIFEST.json"] = h_manifest_sha

    h_manifest = json.loads(h_manifest_path.read_text(encoding="utf-8"))
    h_expected = {entry["path"]: entry["sha256"] for entry in h_manifest["files"]}
    for rel in CONSUMED_HFT_FILES:
        actual = _sha256_file(hft_dir / rel)
        exp = h_expected.get(rel)
        if exp is None or actual != exp:
            raise VaultIntegrityError(f"HFT member SHA mismatch for {rel}: {actual} != {exp}")
        digests[f"jev-hft-pack-v1/{rel}"] = actual

    return digests


@dataclass(frozen=True)
class ReceiptBatchMeta:
    """Receipt-level timing and grouping metadata for a proposal."""

    cycle_id: str
    request_id: str
    observed_at_ms: int
    completed_at_ms: int
    obs_sec: str
    jev_model: str


@dataclass(frozen=True)
class ProposalBatchFeatures:
    """Strictly causal simultaneous-batch consensus features for one proposal."""

    session_date: str
    proposal_id: str
    batch_key: str
    batch_completed_ms: int
    n_syms: int
    n_other_syms: int
    n_same_cluster_peers: int
    same_sym_opp_prop: bool
    same_sym_opp_app: bool
    other_same_app: int
    other_opp_app: int
    other_same_prop: int
    other_opp_prop: int
    loo_score: float
    loo_min2: float
    same_cluster_loo_score: float
    category: ConsensusCategory


@dataclass(frozen=True)
class QuoteBar:
    """Top-of-book quote summary for a single discrete 5s tick bucket."""

    bucket_start_ms: int
    first_bid: float
    first_ask: float
    last_bid: float
    last_ask: float
    last_bid_size: int
    last_ask_size: int
    med_spread_bps: float
    cks_ofi: int

    def is_valid_last(self) -> bool:
        return self.last_bid > 0.0 and self.last_ask > self.last_bid

    def last_mid(self) -> float:
        return 0.5 * (self.last_bid + self.last_ask)

    def last_spread_bps(self) -> float:
        mid = self.last_mid()
        return (self.last_ask - self.last_bid) / mid * BPS_SCALE if mid > 0.0 else math.inf

    def touch_price(self, direction: int) -> float:
        """Bucket-close aggressive touch price paired with `opp_displayed_size`."""
        return self.last_ask if direction == 1 else self.last_bid

    def opp_displayed_size(self, direction: int) -> int:
        return max(0, self.last_ask_size if direction == 1 else self.last_bid_size)


@dataclass(frozen=True)
class TradeBar:
    """Trade summary for a single discrete 5s tick bucket."""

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
class ExecutionConfig:
    """Execution parameters for causal multi-slice IOC entry simulation."""

    bucket_ms: int = DEFAULT_BUCKET_5S_MS
    n_slices: int = 12
    latency_ms: int = 0
    max_spread_bps: float = 15.0
    extra_aggressive_slip_bps: float = 0.0
    exit_slip_bps: float = 2.0
    borrow_bps_year: float = DEFAULT_BORROW_BPS_YEAR
    inference_cost_usd: float = DEFAULT_INFERENCE_COST_USD

    def __post_init__(self) -> None:
        if self.bucket_ms <= 0:
            raise ValueError("bucket_ms must be positive")
        if self.n_slices < 1:
            raise ValueError("n_slices must be >= 1")
        if self.latency_ms < 0:
            raise ValueError("latency_ms must be non-negative")
        if self.max_spread_bps <= 0.0:
            raise ValueError("max_spread_bps must be positive")
        if self.extra_aggressive_slip_bps < 0.0 or self.exit_slip_bps < 0.0:
            raise ValueError("slippage bps must be non-negative")
        if self.borrow_bps_year < 0.0 or self.inference_cost_usd < 0.0:
            raise ValueError("borrow/inference costs must be non-negative")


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

    def __post_init__(self) -> None:
        if not (0.0 < self.exit_bar_participation_cap <= 1.0):
            raise ValueError("exit_bar_participation_cap must lie in (0, 1]")

    def limits(self) -> tuple[float, float, float, float, float, float | None]:
        """Return `(max_gross, max_net, max_sym, max_open_risk_bps, risk_budget_bps, bp_mult)`."""
        eq = self.starting_equity_usd
        if self.envelope == "v7_2_5x_capped":
            return (eq * 2.5, eq * 1.667, eq * 1.5, 375.0, 100.0, 4.0)
        if self.envelope == "conservative_v6":
            return (eq * 1.8, eq * 1.0, eq * 1.0, 400.0, 100.0, None)
        raise ValueError(f"Unsupported envelope: {self.envelope!r}")


@dataclass(frozen=True)
class FillResult:
    """Outcome of a single discrete-bucket multi-slice IOC entry attempt."""

    target_shares: int
    filled_shares: int
    avg_fill_price: float | None
    arrival_touch_price: float | None
    first_fill_ms: int
    last_fill_ms: int
    working_end_ms: int
    stop_invalidated: bool
    arrival_rejected_reason: str | None


@dataclass(frozen=True)
class ClosedTrade:
    """Closed trade record from causal portfolio replay."""

    session_date: str
    proposal_id: str
    symbol: str
    cluster: str
    direction: int
    shares: int
    entry_ms: int
    exit_ms: int
    avg_entry_price: float
    exit_price: float
    notional_usd: float
    risk_usd: float
    gross_pnl_usd: float
    fees_usd: float
    borrow_usd: float
    net_pnl_pre_borrow_usd: float
    net_pnl_usd: float
    is_stop: bool
    exit_reason: str


@dataclass(frozen=True)
class WorkingOrderReservation:
    """Reservation held until `working_end_ms` even on zero fill or incomplete exit."""

    symbol: str
    cluster: str
    direction: int
    reserved_notional_usd: float
    reserved_risk_usd: float
    working_end_ms: int
    filled_trade: ClosedTrade | None


@dataclass(frozen=True)
class PortfolioSummary:
    """Portfolio metrics over both 24-date eligible and 23-date parity denominators."""

    label: str
    cohort: str
    envelope: str
    n_dates: int
    n_parity_23d: int
    n_idle_dates: int
    n_unknown_dates: int
    n_trades: int
    incomplete_exits: int
    total_net_pnl_usd: float
    mean_daily_usd: float
    parity_23d_pre_borrow_inf_daily_usd: float
    std_daily_usd: float
    sharpe: float
    max_drawdown_usd: float
    win_rate: float
    early_chop_daily_usd: float
    late_bull_daily_usd: float
    ex_best_day_daily_usd: float
    ex_top3_daily_usd: float
    drop_nvda_daily_usd: float
    min_loso_symbol: str | None
    min_loso_daily_usd: float
    long_only_daily_usd: float
    short_only_daily_usd: float
    total_fees_usd: float
    total_borrow_usd: float
    total_inference_usd: float
    dates: tuple[str, ...]
    daily_pnls: tuple[float, ...]
    daily_pnls_pre_borrow_inf: tuple[float, ...]
    unknown_dates: tuple[str, ...]


# ---------------------------------------------------------------------------
# Simultaneous batch construction & strict causal batch clock
# ---------------------------------------------------------------------------


def load_receipt_batch_meta(receipts_path: Path) -> dict[str, ReceiptBatchMeta]:
    """Load `proposal_id -> ReceiptBatchMeta` for genuine RECEIVED equity receipts."""
    meta: dict[str, ReceiptBatchMeta] = {}
    with gzip.open(receipts_path, "rt", encoding="utf-8") as fh:
        reader = csv.DictReader(fh, delimiter="\t")
        for row in reader:
            sym = row.get("symbol", "")
            if "/" in sym or row.get("jev_status") != "RECEIVED":
                continue
            obs_iso = row["observed_at"]
            cmp_iso = row["jev_completed_at"]
            obs_ms = _parse_utc_ms(obs_iso)
            cmp_ms = _parse_utc_ms(cmp_iso)
            obs_sec = obs_iso[:19]
            cid = row["cycle_id"]
            rid = row["request_id"]
            model = row.get("jev_model", "")
            try:
                props = json.loads(row["proposals_json"])
            except json.JSONDecodeError:
                continue
            for pr in props:
                pid = pr.get("proposalId") or pr.get("proposal_id") or pr.get("id")
                if pid:
                    meta[str(pid)] = ReceiptBatchMeta(
                        cycle_id=cid,
                        request_id=rid,
                        observed_at_ms=obs_ms,
                        completed_at_ms=cmp_ms,
                        obs_sec=obs_sec,
                        jev_model=model,
                    )
    return meta


def classify_consensus_category(
    same_sym_opp_app: bool,
    other_opp_app: int,
    other_same_app: int,
    n_other_syms: int,
) -> ConsensusCategory:
    if same_sym_opp_app:
        return "SAME_SYM_CONFLICT"
    if other_opp_app > 0:
        return "CROSS_SYM_CONFLICT"
    if other_same_app >= 1:
        return "UNANIMOUS_AGREE"
    if n_other_syms >= 1:
        return "SOLO_WITH_PEERS"
    return "ALONE_NO_PEERS"


def build_simultaneous_batches(
    all_proposals: Mapping[str, Sequence[JevProposalRecord]],
    meta_by_pid: Mapping[str, ReceiptBatchMeta],
    *,
    dates: Sequence[str] | None = None,
    grouping: BatchGroupingKey = "obs_sec",
    allowed_symbols: frozenset[str] = V54_CANDIDATE_SYMBOLS,
) -> dict[tuple[str, str], list[tuple[JevProposalRecord, ReceiptBatchMeta]]]:
    """Group simultaneous genuine Jev proposals by `(session_date, grouping_key)`."""
    batches: dict[tuple[str, str], list[tuple[JevProposalRecord, ReceiptBatchMeta]]] = defaultdict(list)
    use_dates = dates if dates is not None else sorted(all_proposals.keys())
    for d in use_dates:
        for p in all_proposals.get(d, ()):
            if p.symbol not in allowed_symbols:
                continue
            m = meta_by_pid.get(p.proposal_id)
            if m is None:
                continue
            key = m.obs_sec if grouping == "obs_sec" else m.cycle_id
            batches[(d, key)].append((p, m))
    return dict(batches)


def compute_proposal_batch_features(
    batches: Mapping[tuple[str, str], Sequence[tuple[JevProposalRecord, ReceiptBatchMeta]]],
    *,
    confirm_threshold: float = 0.70,
) -> dict[tuple[str, str], ProposalBatchFeatures]:
    """Compute strictly causal per-proposal consensus features using `batch_completed_ms = max(completed_at_ms)`."""
    out: dict[tuple[str, str], ProposalBatchFeatures] = {}
    for (d, bkey), items in batches.items():
        if not items:
            continue
        batch_completed_ms = max(m.completed_at_ms for _, m in items)
        all_syms = sorted({p.symbol for p, _ in items})
        app_long = {p.symbol for p, _ in items if p.direction == 1 and p.passes_v53_confirmation(confirm_threshold)}
        app_short = {p.symbol for p, _ in items if p.direction == -1 and p.passes_v53_confirmation(confirm_threshold)}
        prop_long = {p.symbol for p, _ in items if p.direction == 1}
        prop_short = {p.symbol for p, _ in items if p.direction == -1}

        for p, _m in items:
            same_opp_prop = any(q.symbol == p.symbol and q.direction == -p.direction for q, _ in items)
            same_opp_app = any(
                q.symbol == p.symbol and q.direction == -p.direction and q.passes_v53_confirmation(confirm_threshold)
                for q, _ in items
            )
            others = [q for q, _ in items if q.symbol != p.symbol]
            other_syms = sorted({q.symbol for q in others})
            same_cl_syms = sorted({q.symbol for q in others if q.cluster == p.cluster})
            other_same_app = len((app_long if p.direction == 1 else app_short) - {p.symbol})
            other_opp_app = len((app_short if p.direction == 1 else app_long) - {p.symbol})
            other_same_prop = len((prop_long if p.direction == 1 else prop_short) - {p.symbol})
            other_opp_prop = len((prop_short if p.direction == 1 else prop_long) - {p.symbol})

            if other_syms:
                loo_score = float(
                    np.mean(
                        [
                            np.mean([p.direction * q.direction * (q.setup_noul - 0.5) for q in others if q.symbol == s])
                            for s in other_syms
                        ]
                    )
                )
                loo_min2 = float(
                    np.mean(
                        [
                            np.mean([p.direction * q.direction * (q.p_min2 - 0.5) for q in others if q.symbol == s])
                            for s in other_syms
                        ]
                    )
                )
            else:
                loo_score = 0.0
                loo_min2 = 0.0

            if same_cl_syms:
                cl_loo = float(
                    np.mean(
                        [
                            np.mean([p.direction * q.direction * (q.setup_noul - 0.5) for q in others if q.symbol == s])
                            for s in same_cl_syms
                        ]
                    )
                )
            else:
                cl_loo = 0.0

            cat = classify_consensus_category(same_opp_app, other_opp_app, other_same_app, len(other_syms))
            out[(d, p.proposal_id)] = ProposalBatchFeatures(
                session_date=d,
                proposal_id=p.proposal_id,
                batch_key=bkey,
                batch_completed_ms=batch_completed_ms,
                n_syms=len(all_syms),
                n_other_syms=len(other_syms),
                n_same_cluster_peers=len(same_cl_syms),
                same_sym_opp_prop=same_opp_prop,
                same_sym_opp_app=same_opp_app,
                other_same_app=other_same_app,
                other_opp_app=other_opp_app,
                other_same_prop=other_same_prop,
                other_opp_prop=other_opp_prop,
                loo_score=loo_score,
                loo_min2=loo_min2,
                same_cluster_loo_score=cl_loo,
                category=cat,
            )
    return out


def permute_peer_batch_features(
    batch_features: Mapping[tuple[str, str], ProposalBatchFeatures],
    *,
    seed: int = 42,
) -> dict[tuple[str, str], ProposalBatchFeatures]:
    """Within-date permutation negative control shuffling peer consensus across proposals."""
    rng = np.random.default_rng(seed)
    by_date: dict[str, list[tuple[str, str]]] = defaultdict(list)
    for key in sorted(batch_features.keys()):
        by_date[key[0]].append(key)

    permuted: dict[tuple[str, str], ProposalBatchFeatures] = {}
    for _d, keys in sorted(by_date.items()):
        perm_idx = rng.permutation(len(keys))
        for dst_key, src_i in zip(keys, perm_idx, strict=True):
            dst = batch_features[dst_key]
            src = batch_features[keys[int(src_i)]]
            permuted[dst_key] = ProposalBatchFeatures(
                session_date=dst.session_date,
                proposal_id=dst.proposal_id,
                batch_key=dst.batch_key,
                batch_completed_ms=dst.batch_completed_ms,
                n_syms=src.n_syms,
                n_other_syms=src.n_other_syms,
                n_same_cluster_peers=src.n_same_cluster_peers,
                same_sym_opp_prop=dst.same_sym_opp_prop,
                same_sym_opp_app=src.same_sym_opp_app,
                other_same_app=src.other_same_app,
                other_opp_app=src.other_opp_app,
                other_same_prop=dst.other_same_prop,
                other_opp_prop=dst.other_opp_prop,
                loo_score=src.loo_score,
                loo_min2=src.loo_min2,
                same_cluster_loo_score=src.same_cluster_loo_score,
                category=src.category,
            )
    return permuted


# ---------------------------------------------------------------------------
# Part 1: Date-FE CR1 OLS common-move regressions
# ---------------------------------------------------------------------------


def ols_date_fe_cr1(
    y: Sequence[float],
    X: Sequence[Sequence[float]],
    dates: Sequence[str],
    col_names: Sequence[str],
) -> dict[str, dict[str, float]] | None:
    """Within-date fixed-effects OLS with CR1 date-clustered standard errors."""
    y_arr = np.asarray(y, dtype=float)
    X_arr = np.asarray(X, dtype=float)
    if len(y_arr) != len(X_arr) or len(y_arr) != len(dates):
        raise ValueError("y, X, and dates must have equal lengths")
    uniq_dates = sorted(set(dates))
    G = len(uniq_dates)
    N, K = X_arr.shape
    if G < 2 or N <= K + G:
        return None

    y_dm = y_arr.copy()
    X_dm = X_arr.copy()
    date_indices: list[list[int]] = []
    for d in uniq_dates:
        idx = [i for i, dd in enumerate(dates) if dd == d]
        date_indices.append(idx)
        y_dm[idx] -= y_dm[idx].mean()
        X_dm[idx] -= X_dm[idx].mean(axis=0)

    XtX = X_dm.T @ X_dm
    if np.linalg.cond(XtX) > 1e12:
        return None
    inv_XtX = np.linalg.inv(XtX)
    beta = inv_XtX @ (X_dm.T @ y_dm)
    resid = y_dm - X_dm @ beta

    meat = np.zeros((K, K), dtype=float)
    for idx in date_indices:
        score = X_dm[idx].T @ resid[idx]
        meat += np.outer(score, score)
    dfc = (G / (G - 1)) * ((N - 1) / max(1, N - K - G))
    cov = dfc * (inv_XtX @ meat @ inv_XtX)
    se = np.sqrt(np.maximum(1e-18, np.diag(cov)))
    tstat = beta / se
    return {
        name: {
            "beta_bps": round(float(beta[i]), 4),
            "se_bps": round(float(se[i]), 4),
            "t_stat": round(float(tstat[i]), 4),
        }
        for i, name in enumerate(col_names)
    }


def _perm_placebo_p_within_date(
    y: Sequence[float],
    X: Sequence[Sequence[float]],
    dates: Sequence[str],
    obs_beta: float,
    *,
    col_idx: int = 0,
    n_perms: int = 200,
    seed: int = 42,
) -> float | None:
    """Two-sided within-date permutation placebo p-value for coefficient `col_idx`."""
    if n_perms <= 0:
        return None
    rng = np.random.default_rng(seed)
    X_arr = np.asarray(X, dtype=float)
    y_arr = np.asarray(y, dtype=float)
    uniq_dates = sorted(set(dates))
    idx_by_date = [[i for i, dd in enumerate(dates) if dd == d] for d in uniq_dates]

    y_dm = y_arr.copy()
    X_dm = X_arr.copy()
    for idx in idx_by_date:
        y_dm[idx] -= y_dm[idx].mean()
        X_dm[idx] -= X_dm[idx].mean(axis=0)

    exceed = 0
    for _ in range(n_perms):
        Xp = X_dm.copy()
        for idx in idx_by_date:
            perm = rng.permutation(idx)
            Xp[idx, col_idx] = X_dm[perm, col_idx]
        XtX = Xp.T @ Xp
        if np.linalg.cond(XtX) > 1e12:
            continue
        beta_p = float(np.linalg.solve(XtX, Xp.T @ y_dm)[col_idx])
        if abs(beta_p) >= abs(obs_beta):
            exceed += 1
    return round((exceed + 1) / (n_perms + 1), 4)


def _fwd_ret_bps(
    rth_bars: Mapping[tuple[str, str], Mapping[int, MinuteBar]],
    close_mins: Mapping[str, int],
    sym: str,
    d: str,
    entry_min: int,
    horizon: int | Literal["EOD"],
) -> float | None:
    bars = rth_bars.get((sym, d))
    if not bars:
        return None
    b0 = None
    m0 = entry_min
    for m in range(entry_min, entry_min + 3):
        bar = bars.get(m)
        if bar is not None and bar.open > 0.0:
            b0 = bar
            m0 = m
            break
    if b0 is None:
        return None
    cmin = close_mins.get(d, 390)
    target_m = cmin - 1 if horizon == "EOD" else min(m0 + horizon, cmin - 1)
    b1 = None
    for m in range(target_m, m0 - 1, -1):
        bar = bars.get(m)
        if bar is not None and bar.close > 0.0:
            b1 = bar
            break
    if b1 is None:
        return None
    return (b1.close / b0.open - 1.0) * BPS_SCALE


def _trail_ret_bps(
    rth_bars: Mapping[tuple[str, str], Mapping[int, MinuteBar]],
    sym: str,
    d: str,
    dec_min: float,
    lookback: int,
) -> float | None:
    bars = rth_bars.get((sym, d))
    if not bars:
        return None
    end_m = math.floor(dec_min) - 1
    start_m = max(0, end_m - lookback)
    b1 = bars.get(end_m)
    b0 = bars.get(start_m)
    if b0 is None or b1 is None or b0.open <= 0.0:
        return None
    return (b1.close / b0.open - 1.0) * BPS_SCALE


def run_common_move_regressions(
    batches: Mapping[tuple[str, str], Sequence[tuple[JevProposalRecord, ReceiptBatchMeta]]],
    rth_bars: Mapping[tuple[str, str], Mapping[int, MinuteBar]],
    breadth_map: Mapping[tuple[str, int], BreadthSnapshot],
    close_mins: Mapping[str, int],
    *,
    n_perms: int = 200,
    seed: int = 42,
) -> dict[str, Any]:
    """Batch-level Date-FE CR1 OLS testing if simultaneous Jev answers predict QQQ / EW17."""
    rows: list[dict[str, Any]] = []
    for (d, _bkey), items in sorted(batches.items()):
        syms = sorted({p.symbol for p, _ in items})
        if len(syms) < 2:
            continue
        batch_cmp_ms = max(m.completed_at_ms for _, m in items)
        min_obs_ms = min(m.observed_at_ms for _, m in items)
        max_dec_min = max(p.decision_minute for p, _ in items)
        entry_min = math.floor(max_dec_min + max(0, batch_cmp_ms - min_obs_ms) / 60_000.0) + 1

        sym_prop: dict[str, float] = {}
        sym_jev: dict[str, float] = {}
        sym_min2: dict[str, float] = {}
        app_long: set[str] = set()
        app_short: set[str] = set()
        for s in syms:
            sp = [p for p, _ in items if p.symbol == s]
            sym_prop[s] = float(np.mean([p.direction for p in sp]))
            sym_jev[s] = float(np.mean([p.direction * (p.setup_noul - 0.5) for p in sp]))
            sym_min2[s] = float(np.mean([p.direction * (p.p_min2 - 0.5) for p in sp]))
            for p in sp:
                if p.passes_v53_confirmation(0.70):
                    (app_long if p.direction == 1 else app_short).add(s)

        clean_l = app_long - app_short
        clean_s = app_short - app_long
        app_net = (len(clean_l) - len(clean_s)) / len(syms)

        qqq_t15 = _trail_ret_bps(rth_bars, "QQQ", d, max_dec_min, 15)
        b_snap = breadth_map.get((d, math.floor(max_dec_min) - 1))
        br = ((b_snap.aligned_bps(1) or 5000) - 5000) / 5000.0 if (b_snap and b_snap.sufficient) else None

        q15 = _fwd_ret_bps(rth_bars, close_mins, "QQQ", d, entry_min, 15)
        q60 = _fwd_ret_bps(rth_bars, close_mins, "QQQ", d, entry_min, 60)
        qeod = _fwd_ret_bps(rth_bars, close_mins, "QQQ", d, entry_min, "EOD")
        ew_vals: dict[str, float | None] = {}
        for h_key, h_arg in (("ew_15", 15), ("ew_60", 60), ("ew_eod", "EOD")):
            vals = [_fwd_ret_bps(rth_bars, close_mins, s, d, entry_min, h_arg) for s in V54_CANDIDATE_SYMBOLS]
            clean = [v for v in vals if v is not None]
            ew_vals[h_key] = float(np.mean(clean)) if len(clean) >= 8 else None

        if None in (qqq_t15, br, q15, q60, qeod, ew_vals["ew_15"], ew_vals["ew_60"], ew_vals["ew_eod"]):
            continue
        rows.append(
            {
                "d": d,
                "jev_net": float(np.mean(list(sym_jev.values()))),
                "min2_net": float(np.mean(list(sym_min2.values()))),
                "app_net": app_net,
                "prop_net": float(np.mean(list(sym_prop.values()))),
                "br": br,
                "qqq_t15": qqq_t15,
                "qqq_15": q15,
                "qqq_60": q60,
                "qqq_eod": qeod,
                "ew_15": ew_vals["ew_15"],
                "ew_60": ew_vals["ew_60"],
                "ew_eod": ew_vals["ew_eod"],
            }
        )

    out: dict[str, Any] = {
        "n_batches": len(rows),
        "n_dates": len({r["d"] for r in rows}),
        "targets": {},
    }
    if len(rows) < 10:
        return out

    dates = [r["d"] for r in rows]
    for tgt in ("qqq_15", "qqq_60", "qqq_eod", "ew_15", "ew_60", "ew_eod"):
        y = [r[tgt] for r in rows]
        tgt_res: dict[str, Any] = {}
        for pred in ("jev_net", "min2_net", "app_net"):
            X = [[r[pred], r["prop_net"], r["br"], r["qqq_t15"]] for r in rows]
            fit = ols_date_fe_cr1(y, X, dates, [pred, "prop_net", "breadth", "qqq_t15"])
            if fit is not None:
                p_perm = _perm_placebo_p_within_date(
                    y, X, dates, fit[pred]["beta_bps"], col_idx=0, n_perms=n_perms, seed=seed
                )
                tgt_res[pred] = {**fit[pred], "perm_p": p_perm}
        out["targets"][tgt] = tgt_res
    return out


# ---------------------------------------------------------------------------
# Honest 5s multi-slice IOC entry & 1m exit simulator (PR #17645 parity)
# ---------------------------------------------------------------------------


def _session_open_epoch_ms(session_date: str) -> int:
    dt = datetime.fromisoformat(f"{session_date}T09:30:00").replace(tzinfo=NY_TZ)
    return round(dt.timestamp() * 1_000.0)


def compute_arrival_bucket_ms(
    evaluated_at_ms: int,
    *,
    latency_ms: int = 0,
    bucket_ms: int = DEFAULT_BUCKET_5S_MS,
) -> int:
    """First strictly post-decision bucket start timestamp."""
    if bucket_ms <= 0:
        raise ValueError("bucket_ms must be positive")
    if latency_ms < 0:
        raise ValueError("latency_ms must be non-negative")
    return ((evaluated_at_ms + latency_ms) // bucket_ms + 1) * bucket_ms


def _empty_fill(target_shares: int, obs_ms: int, reason: str | None) -> FillResult:
    return FillResult(
        target_shares=target_shares,
        filled_shares=0,
        avg_fill_price=None,
        arrival_touch_price=None,
        first_fill_ms=obs_ms,
        last_fill_ms=obs_ms,
        working_end_ms=obs_ms,
        stop_invalidated=False,
        arrival_rejected_reason=reason,
    )


def _stop_breached_by_quote(direction: int, qb: QuoteBar, stop_price_usd: float) -> bool:
    return (qb.last_bid <= stop_price_usd) if direction == 1 else (qb.last_ask >= stop_price_usd)


def simulate_ioc_multislice_entry(
    direction: int,
    target_shares: int,
    stop_price_usd: float,
    arr_ms: int,
    quote_series: Mapping[int, QuoteBar],
    cfg: ExecutionConfig,
    *,
    consumed_opp_depth: dict[int, int] | None = None,
) -> FillResult:
    """Strictly causal discrete-bucket multi-slice IOC with paired bucket-close quotes."""
    if direction not in (-1, 1):
        raise ValueError(f"direction must be +1 or -1, got {direction!r}")
    b_ms = cfg.bucket_ms
    arr_close_ms = arr_ms + b_ms
    if target_shares <= 0:
        return _empty_fill(0, arr_close_ms, "NONPOSITIVE_TARGET_SHARES")

    qa = quote_series.get(arr_ms)
    if qa is None:
        return _empty_fill(target_shares, arr_close_ms, "MISSING_ARRIVAL_QUOTE")
    if not qa.is_valid_last():
        return _empty_fill(target_shares, arr_close_ms, "INVALID_OR_CROSSED_ARRIVAL_QUOTE")
    if qa.last_spread_bps() > cfg.max_spread_bps:
        return _empty_fill(target_shares, arr_close_ms, "ARRIVAL_SPREAD_EXCEEDS_CAP")
    used0 = consumed_opp_depth.get(arr_ms, 0) if consumed_opp_depth is not None else 0
    if qa.opp_displayed_size(direction) - used0 <= 0:
        return _empty_fill(target_shares, arr_close_ms, "ZERO_ARRIVAL_DISPLAYED_SIZE")

    touch_px = qa.touch_price(direction)
    entry_slip = cfg.extra_aggressive_slip_bps / BPS_SCALE
    rem = target_shares
    ioc_sh = 0
    ioc_cost = 0.0
    first_fill_ms: int | None = None
    last_fill_ms = arr_close_ms
    working_end_ms = arr_close_ms
    stop_inv = False

    for k in range(cfg.n_slices):
        if rem <= 0:
            break
        bms = arr_ms + k * b_ms
        working_end_ms = bms + b_ms
        qb = quote_series.get(bms)
        if qb is None or not qb.is_valid_last():
            continue
        if _stop_breached_by_quote(direction, qb, stop_price_usd):
            stop_inv = True
            break
        if qb.last_spread_bps() > cfg.max_spread_bps:
            continue
        used = consumed_opp_depth.get(bms, 0) if consumed_opp_depth is not None else 0
        avail = max(0, qb.opp_displayed_size(direction) - used)
        if avail <= 0:
            continue
        take = min(rem, avail)
        px = qb.touch_price(direction) * (1.0 + direction * entry_slip)
        ioc_sh += take
        ioc_cost += take * px
        rem -= take
        if consumed_opp_depth is not None:
            consumed_opp_depth[bms] = used + take
        if first_fill_ms is None:
            first_fill_ms = bms + b_ms
        last_fill_ms = bms + b_ms

    avg_px = (ioc_cost / ioc_sh) if ioc_sh > 0 else None
    return FillResult(
        target_shares=target_shares,
        filled_shares=ioc_sh,
        avg_fill_price=avg_px,
        arrival_touch_price=touch_px,
        first_fill_ms=first_fill_ms if first_fill_ms is not None else last_fill_ms,
        last_fill_ms=last_fill_ms,
        working_end_ms=working_end_ms,
        stop_invalidated=stop_inv,
        arrival_rejected_reason=None,
    )


def simulate_1m_exit(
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
) -> tuple[float, int, bool, str]:
    """Strictly causal 1m exit simulator with `exit_slip_bps` on ALL exits including TARGET."""
    if bars is None or fill_px <= 0.0:
        raise IncompleteExitError(
            f"Missing bars or non-positive fill price for {proposal.symbol} on {session_date} (fill_px={fill_px})"
        )
    d_sign = proposal.direction
    tgt_dist = abs(proposal.target_price_usd - proposal.entry_proxy_usd) * env.target_extension_multiplier
    ext_tgt = _quantize_penny(
        proposal.entry_proxy_usd + d_sign * tgt_dist,
        "DOWN" if d_sign == 1 else "UP",
        TICK_USD,
    )

    dt_fill = datetime.fromtimestamp(last_fill_ms / 1_000.0, tz=UTC).astimezone(NY_TZ)
    fill_min = (dt_fill.hour - 9) * 60 + (dt_fill.minute - 30)
    start_m = max(fill_min + 1, proposal.entry_minute)
    flatten_m = min(env.flatten_minute, session_close_minute - 5)
    hold_45m_be20 = env.exit_horizon == "v53_45m_be20"
    end_m = min(start_m + env.be_max_holding_minutes, flatten_m) if hold_45m_be20 else flatten_m
    exit_slip = exit_slip_bps / BPS_SCALE

    cur_stop = proposal.stop_price_usd
    ratcheted = False
    flip_due = False

    for m in range(start_m, end_m + 1):
        b = bars.get(m)
        if b is None or b.volume <= 0.0:
            continue
        if (d_sign == 1 and b.open <= cur_stop) or (d_sign == -1 and b.open >= cur_stop):
            return b.open * (1.0 - d_sign * exit_slip), m, True, ("BE_STOP_GAP" if ratcheted else "STOP_GAP")
        if m == end_m or flip_due:
            return b.open * (1.0 - d_sign * exit_slip), m, False, ("REGIME_FLIP" if flip_due and m < end_m else "TIME")
        if (d_sign == 1 and b.low <= cur_stop) or (d_sign == -1 and b.high >= cur_stop):
            return cur_stop * (1.0 - d_sign * exit_slip), m, True, ("BE_STOP" if ratcheted else "STOP")
        if env.target_require_strict_through:
            hit_tgt = (
                (d_sign == 1 and b.high > ext_tgt + 1e-9) or (d_sign == -1 and b.low < ext_tgt - 1e-9)
            ) and math.floor(b.volume * env.exit_bar_participation_cap) >= position_shares
        else:
            hit_tgt = (d_sign == 1 and b.high >= ext_tgt) or (d_sign == -1 and b.low <= ext_tgt)
        if hit_tgt:
            return ext_tgt * (1.0 - d_sign * exit_slip), m, False, "TARGET"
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


def _compute_sharpe(daily_pnls: Sequence[float]) -> float:
    if len(daily_pnls) < 2:
        return 0.0
    std = float(np.std(daily_pnls, ddof=1))
    if std <= 1e-12:
        return 0.0
    return float(np.mean(daily_pnls)) / std * math.sqrt(252.0)


def _compute_max_drawdown(daily_pnls: Sequence[float]) -> float:
    peak = 0.0
    cum = 0.0
    max_dd = 0.0
    for pnl in daily_pnls:
        cum += pnl
        if cum > peak:
            peak = cum
        dd = peak - cum
        if dd > max_dd:
            max_dd = dd
    return max_dd


def replay_consensus_portfolio(
    label: str,
    cohort: str,
    dates: Sequence[str],
    admitted_by_date: Mapping[str, Sequence[tuple[int, JevProposalRecord, float]]],
    quotes_by_sym_date: Mapping[tuple[str, str], Mapping[int, QuoteBar]],
    rth_bars: Mapping[tuple[str, str], Mapping[int, MinuteBar]],
    close_minutes: Mapping[str, int],
    breadth_map: Mapping[tuple[str, int], BreadthSnapshot] | None,
    cfg: ExecutionConfig,
    env: PortfolioEnvelopeConfig,
    *,
    unknown_dates: frozenset[str] = frozenset(),
    evaluated_receipt_count: int = 0,
    invert_direction: bool = False,
) -> PortfolioSummary:
    """Strictly causal fixed-capital portfolio replay with working-order reservations & realistic costs."""
    max_gross, max_net, max_sym, max_open_risk_bps, risk_budget_bps, bp_mult = env.limits()
    eq0 = env.starting_equity_usd
    halt_usd = eq0 * (env.hard_halt_drawdown_bps / BPS_SCALE)

    daily_pnls_pre: list[float] = []
    daily_pnls_net: list[float] = []
    trades: list[ClosedTrade] = []
    n_idle_dates = 0
    n_unknown_dates = 0
    incomplete_exits = 0

    for d in dates:
        if d in unknown_dates:
            n_unknown_dates += 1
            daily_pnls_pre.append(0.0)
            daily_pnls_net.append(0.0)
            continue

        day_candidates = sorted(
            admitted_by_date.get(d, ()),
            key=lambda x: (x[0], -(x[1].composite_rank or 0.0), x[1].symbol, x[1].proposal_id),
        )
        if not day_candidates:
            n_idle_dates += 1
            daily_pnls_pre.append(0.0)
            daily_pnls_net.append(0.0)
            continue

        sess_close = close_minutes.get(d, 390)
        open_ms = _session_open_epoch_ms(d)
        realized_pre = 0.0
        realized_net = 0.0
        open_positions: list[ClosedTrade] = []
        working_orders: list[WorkingOrderReservation] = []
        consumed_by_sym: dict[str, dict[int, int]] = defaultdict(dict)
        cooldown_until_ms: dict[str, int] = {}
        halted = False

        def _settle_up_to(
            now_ms: int,
            _open: list[ClosedTrade] = open_positions,
            _working: list[WorkingOrderReservation] = working_orders,
            _cooldown: dict[str, int] = cooldown_until_ms,
        ) -> None:
            nonlocal realized_pre, realized_net, halted
            still_working: list[WorkingOrderReservation] = []
            for w in _working:
                if w.working_end_ms <= now_ms:
                    if w.filled_trade is not None:
                        _open.append(w.filled_trade)
                else:
                    still_working.append(w)
            _working[:] = still_working

            still_open: list[ClosedTrade] = []
            for pos in _open:
                if pos.exit_ms <= now_ms:
                    realized_pre += pos.net_pnl_pre_borrow_usd
                    realized_net += pos.net_pnl_usd
                    trades.append(pos)
                    if pos.is_stop:
                        cd_ms = round(env.post_stop_cooldown_minutes * 60_000)
                        _cooldown[pos.symbol] = max(_cooldown.get(pos.symbol, 0), pos.exit_ms + cd_ms)
                else:
                    still_open.append(pos)
            _open[:] = still_open
            if realized_pre <= -halt_usd:
                halted = True

        for ev_ms, orig_p, mult in day_candidates:
            if mult <= 0.0:
                continue
            _settle_up_to(ev_ms)
            if halted:
                continue
            if invert_direction:
                stop_dist_raw = abs(orig_p.entry_proxy_usd - orig_p.stop_price_usd)
                tgt_dist_raw = abs(orig_p.target_price_usd - orig_p.entry_proxy_usd)
                new_dir = -orig_p.direction
                p = JevProposalRecord(
                    **{
                        **orig_p.__dict__,
                        "direction": new_dir,
                        "stop_price_usd": orig_p.entry_proxy_usd - new_dir * stop_dist_raw,
                        "target_price_usd": orig_p.entry_proxy_usd + new_dir * tgt_dist_raw,
                    }
                )
            else:
                p = orig_p

            if any(pos.symbol == p.symbol for pos in open_positions) or any(
                w.symbol == p.symbol for w in working_orders
            ):
                continue
            if ev_ms < cooldown_until_ms.get(p.symbol, 0):
                continue
            if len(open_positions) + len(working_orders) >= env.max_concurrent_positions:
                continue
            same_cluster = sum(
                1 for pos in open_positions if pos.cluster == p.cluster and pos.direction == p.direction
            ) + sum(1 for w in working_orders if w.cluster == p.cluster and w.direction == p.direction)
            if same_cluster >= env.max_same_dir_per_cluster:
                continue

            arr_ms = compute_arrival_bucket_ms(ev_ms, latency_ms=cfg.latency_ms, bucket_ms=cfg.bucket_ms)
            q_d = quotes_by_sym_date.get((p.symbol, d), {})
            qa = q_d.get(arr_ms)
            if qa is None or not qa.is_valid_last() or qa.last_spread_bps() > cfg.max_spread_bps:
                continue
            d_sign = p.direction
            if qa.opp_displayed_size(d_sign) - consumed_by_sym[p.symbol].get(arr_ms, 0) <= 0:
                continue

            touch_px = qa.touch_price(d_sign)
            stop_dist = d_sign * (touch_px - p.stop_price_usd)
            if stop_dist <= 0.0 or (stop_dist / touch_px * BPS_SCALE) < env.min_effective_stop_bps:
                continue

            cur_gross = sum(pos.notional_usd for pos in open_positions) + sum(
                w.reserved_notional_usd for w in working_orders
            )
            cur_net = sum(pos.direction * pos.notional_usd for pos in open_positions)
            if d_sign == 1:
                net_bound = cur_net + sum(w.reserved_notional_usd for w in working_orders if w.direction == 1)
                net_room = max(0.0, max_net - net_bound)
            else:
                net_bound = cur_net - sum(w.reserved_notional_usd for w in working_orders if w.direction == -1)
                net_room = max(0.0, max_net + net_bound)
            cur_risk = sum(pos.risk_usd for pos in open_positions) + sum(w.reserved_risk_usd for w in working_orders)
            gross_room = max(0.0, max_gross - cur_gross)
            risk_room = max(0.0, eq0 * (max_open_risk_bps / BPS_SCALE) - cur_risk)
            used_cap = sum(
                pos.notional_usd * (1.0 if pos.direction == 1 else env.short_collateral_ratio) for pos in open_positions
            ) + sum(
                w.reserved_notional_usd * (1.0 if w.direction == 1 else env.short_collateral_ratio)
                for w in working_orders
            )
            cap_base = (eq0 + realized_pre) * (bp_mult if bp_mult is not None else 1.0)
            fund_room = max(0.0, cap_base - used_cap) / (1.0 if d_sign == 1 else env.short_collateral_ratio)

            notional_cap = min(gross_room, net_room, max_sym, fund_room)
            vol_cap_sh = math.floor(p.prior_bar_volume * env.prior_1m_participation_cap)
            if notional_cap <= 0.0 or risk_room <= 0.0 or vol_cap_sh <= 0:
                continue

            risk_budget_usd = min(risk_room, eq0 * (risk_budget_bps / BPS_SCALE) * mult)
            tgt_sh = min(int(risk_budget_usd // stop_dist), int(notional_cap // touch_px), vol_cap_sh)
            if tgt_sh <= 0:
                continue

            fill = simulate_ioc_multislice_entry(
                d_sign,
                tgt_sh,
                p.stop_price_usd,
                arr_ms,
                q_d,
                cfg,
                consumed_opp_depth=consumed_by_sym[p.symbol],
            )
            filled_trade: ClosedTrade | None = None
            if fill.filled_shares > 0 and fill.avg_fill_price is not None:
                avg_px = fill.avg_fill_price
                bars = rth_bars.get((p.symbol, d))
                try:
                    exit_px, exit_m, is_stop, exit_reason = simulate_1m_exit(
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
                    )
                except IncompleteExitError:
                    incomplete_exits += 1
                    if env.incomplete_exit_policy == "raise":
                        raise
                else:
                    sh = fill.filled_shares
                    gross_pnl = d_sign * (exit_px - avg_px) * sh
                    fees = calculate_effective_regulatory_fees(sh, avg_px * sh, exit_px * sh, d_sign, d)
                    exit_ms = open_ms + (exit_m + 1) * 60_000
                    hold_mins = max(1.0, (exit_ms - arr_ms) / 60_000.0)
                    borrow_usd = (
                        (avg_px * sh) * (cfg.borrow_bps_year / BPS_SCALE) * (hold_mins / TRADING_MINUTES_PER_YEAR)
                        if d_sign == -1
                        else 0.0
                    )
                    net_pre = gross_pnl - fees
                    net_after_borrow = net_pre - borrow_usd
                    filled_trade = ClosedTrade(
                        session_date=d,
                        proposal_id=p.proposal_id,
                        symbol=p.symbol,
                        cluster=p.cluster,
                        direction=d_sign,
                        shares=sh,
                        entry_ms=arr_ms,
                        exit_ms=exit_ms,
                        avg_entry_price=avg_px,
                        exit_price=exit_px,
                        notional_usd=avg_px * sh,
                        risk_usd=abs(avg_px - p.stop_price_usd) * sh,
                        gross_pnl_usd=gross_pnl,
                        fees_usd=fees,
                        borrow_usd=borrow_usd,
                        net_pnl_pre_borrow_usd=net_pre,
                        net_pnl_usd=net_after_borrow,
                        is_stop=is_stop,
                        exit_reason=exit_reason,
                    )

            working_orders.append(
                WorkingOrderReservation(
                    symbol=p.symbol,
                    cluster=p.cluster,
                    direction=d_sign,
                    reserved_notional_usd=touch_px * tgt_sh,
                    reserved_risk_usd=stop_dist * tgt_sh,
                    working_end_ms=fill.working_end_ms,
                    filled_trade=filled_trade,
                )
            )

        for w in working_orders:
            if w.filled_trade is not None:
                open_positions.append(w.filled_trade)
        for pos in open_positions:
            realized_pre += pos.net_pnl_pre_borrow_usd
            realized_net += pos.net_pnl_usd
            trades.append(pos)
        daily_pnls_pre.append(realized_pre)
        daily_pnls_net.append(realized_net)

    # Prorate inference cost evenly across known active/idle days so total matches exact call count.
    total_inf = evaluated_receipt_count * cfg.inference_cost_usd
    known_days = [i for i, d in enumerate(dates) if d not in unknown_dates]
    if total_inf > 0.0 and known_days:
        per_day_inf = total_inf / len(known_days)
        for i in known_days:
            daily_pnls_net[i] -= per_day_inf

    n_dates = len(dates)
    total_net = float(sum(daily_pnls_net))
    mean_d = total_net / n_dates if n_dates > 0 else 0.0
    std_d = float(np.std(daily_pnls_net, ddof=1)) if n_dates > 1 else 0.0
    parity_pre = [p for d, p in zip(dates, daily_pnls_pre, strict=True) if d not in unknown_dates]
    parity_mean = float(np.mean(parity_pre)) if parity_pre else 0.0

    early = [pnl for d, pnl in zip(dates, daily_pnls_net, strict=True) if d <= EARLY_CHOP_END_DATE]
    late = [pnl for d, pnl in zip(dates, daily_pnls_net, strict=True) if d > EARLY_CHOP_END_DATE]

    long_sum = sum(t.net_pnl_usd for t in trades if t.direction == 1)
    short_sum = sum(t.net_pnl_usd for t in trades if t.direction == -1)
    sym_pnl: dict[str, float] = defaultdict(float)
    for t in trades:
        sym_pnl[t.symbol] += t.net_pnl_usd

    sorted_desc = sorted(daily_pnls_net, reverse=True)
    ex_best = ((total_net - sorted_desc[0]) / (n_dates - 1)) if n_dates > 1 else 0.0
    ex_top3 = ((total_net - sum(sorted_desc[:3])) / (n_dates - 3)) if n_dates > 3 else 0.0
    drop_nvda = ((total_net - sym_pnl.get("NVDA", 0.0)) / n_dates) if n_dates > 0 else 0.0

    min_loso_sym: str | None = None
    min_loso_val = mean_d
    if n_dates > 0:
        for sym in sorted(V54_CANDIDATE_SYMBOLS):
            rem = (total_net - sym_pnl.get(sym, 0.0)) / n_dates
            if min_loso_sym is None or rem < min_loso_val:
                min_loso_sym = sym
                min_loso_val = rem

    return PortfolioSummary(
        label=label,
        cohort=cohort,
        envelope=env.envelope,
        n_dates=n_dates,
        n_parity_23d=len(parity_pre),
        n_idle_dates=n_idle_dates,
        n_unknown_dates=n_unknown_dates,
        n_trades=len(trades),
        incomplete_exits=incomplete_exits,
        total_net_pnl_usd=round(total_net, 4),
        mean_daily_usd=round(mean_d, 4),
        parity_23d_pre_borrow_inf_daily_usd=round(parity_mean, 4),
        std_daily_usd=round(std_d, 4),
        sharpe=round(_compute_sharpe(daily_pnls_net), 4),
        max_drawdown_usd=round(_compute_max_drawdown(daily_pnls_net), 4),
        win_rate=round(float(np.mean([t.net_pnl_usd > 0.0 for t in trades])), 4) if trades else 0.0,
        early_chop_daily_usd=round(float(np.mean(early)), 4) if early else 0.0,
        late_bull_daily_usd=round(float(np.mean(late)), 4) if late else 0.0,
        ex_best_day_daily_usd=round(ex_best, 4),
        ex_top3_daily_usd=round(ex_top3, 4),
        drop_nvda_daily_usd=round(drop_nvda, 4),
        min_loso_symbol=min_loso_sym,
        min_loso_daily_usd=round(min_loso_val, 4),
        long_only_daily_usd=round(long_sum / n_dates, 4) if n_dates > 0 else 0.0,
        short_only_daily_usd=round(short_sum / n_dates, 4) if n_dates > 0 else 0.0,
        total_fees_usd=round(float(sum(t.fees_usd for t in trades)), 4),
        total_borrow_usd=round(float(sum(t.borrow_usd for t in trades)), 4),
        total_inference_usd=round(total_inf, 4),
        dates=tuple(dates),
        daily_pnls=tuple(round(x, 6) for x in daily_pnls_net),
        daily_pnls_pre_borrow_inf=tuple(round(x, 6) for x in daily_pnls_pre),
        unknown_dates=tuple(sorted(d for d in dates if d in unknown_dates)),
    )


def compute_paired_stats(cand: PortfolioSummary, ref: PortfolioSummary) -> dict[str, Any]:
    """Paired date-by-date comparison via block bootstrap and exact sign-flip test."""
    if cand.dates != ref.dates:
        raise ValueError("Mismatched session dates for paired comparison")
    diffs = [c - r for c, r in zip(cand.daily_pnls, ref.daily_pnls, strict=True)]
    boot = run_block_bootstrap(cand.daily_pnls, ref.daily_pnls, n_draws=10_000, seed=42)
    return {
        "delta_mean_daily_usd": round(cand.mean_daily_usd - ref.mean_daily_usd, 4),
        "ci_95_low": round(float(boot["ci95LowUsd"]), 4),
        "ci_95_high": round(float(boot["ci95HighUsd"]), 4),
        "boot_p_positive": round(float(boot["pPositive"]), 4),
        "sign_flip_p": round(float(_paired_sign_flip_p(diffs, n_draws=10_000, seed=42)), 4),
    }


# ---------------------------------------------------------------------------
# Consensus rules & Part 2 common-move vs idiosyncratic attribution
# ---------------------------------------------------------------------------

RuleFn = Callable[[JevProposalRecord, float, ProposalBatchFeatures], float]


def build_consensus_rules() -> list[tuple[str, RuleFn, bool]]:
    """Return `(name, multiplier_fn, use_batch_clock)` for all arms and matched controls."""
    return [
        ("BASE_ORIG_CLOCK", lambda _p, m, _bf: m, False),
        ("BASE_BATCH_CLOCK", lambda _p, m, _bf: m, True),
        ("VETO_SAME_SYM_CONFLICT", lambda _p, m, bf: 0.0 if bf.same_sym_opp_app else m, True),
        ("VETO_ANY_CONFLICT", lambda _p, m, bf: 0.0 if (bf.same_sym_opp_app or bf.other_opp_app > 0) else m, True),
        ("VETO_CROSS_SYM_CONFLICT", lambda _p, m, bf: 0.0 if bf.other_opp_app > 0 else m, True),
        ("VETO_NEG_LOO_SCORE", lambda _p, m, bf: 0.0 if (bf.n_other_syms > 0 and bf.loo_score < 0.0) else m, True),
        (
            "REQUIRE_UNANIMOUS_AGREE",
            lambda _p, m, bf: (
                m if (not bf.same_sym_opp_app and bf.other_same_app >= 1 and bf.other_opp_app == 0) else 0.0
            ),
            True,
        ),
        (
            "SCALE_CONSENSUS_05_15",
            lambda _p, m, bf: (
                m
                * (
                    1.5
                    if (bf.other_same_app >= 1 and bf.other_opp_app == 0 and not bf.same_sym_opp_app)
                    else (0.5 if (bf.same_sym_opp_app or bf.other_opp_app > 0) else 1.0)
                )
            ),
            True,
        ),
        (
            "JEV_VETO_UNANIMOUS_CROWD",
            lambda _p, m, bf: 0.0
            if (not bf.same_sym_opp_app and bf.other_same_app >= 1 and bf.other_opp_app == 0)
            else m,
            True,
        ),
        (
            "JEV_ONLY_CONFLICTED",
            lambda _p, m, bf: m if (bf.same_sym_opp_app or bf.other_opp_app > 0) else 0.0,
            True,
        ),
        ("JEV_ONLY_SAME_SYM_CONFL", lambda _p, m, bf: m if bf.same_sym_opp_app else 0.0, True),
        (
            "CTRL_PREJEV_ANY_OPP_PROP",
            lambda _p, m, bf: m if (bf.same_sym_opp_prop or bf.other_opp_prop > 0) else 0.0,
            True,
        ),
        ("CTRL_PREJEV_SAME_OPP_PROP", lambda _p, m, bf: m if bf.same_sym_opp_prop else 0.0, True),
        ("CTRL_SHORT_ONLY", lambda p, m, _bf: m if p.direction == -1 else 0.0, True),
    ]


def apply_consensus_rule(
    src_by_date: Mapping[str, Sequence[tuple[int, JevProposalRecord, float]]],
    batch_features: Mapping[tuple[str, str], ProposalBatchFeatures],
    rule_fn: RuleFn,
    *,
    use_batch_clock: bool = True,
) -> dict[str, list[tuple[int, JevProposalRecord, float]]]:
    out: dict[str, list[tuple[int, JevProposalRecord, float]]] = defaultdict(list)
    for d, items in src_by_date.items():
        for ev_ms, p, mult in items:
            bf = batch_features.get(
                (d, p.proposal_id),
                ProposalBatchFeatures(
                    session_date=d,
                    proposal_id=p.proposal_id,
                    batch_key="",
                    batch_completed_ms=ev_ms,
                    n_syms=1,
                    n_other_syms=0,
                    n_same_cluster_peers=0,
                    same_sym_opp_prop=False,
                    same_sym_opp_app=False,
                    other_same_app=0,
                    other_opp_app=0,
                    other_same_prop=0,
                    other_opp_prop=0,
                    loo_score=0.0,
                    loo_min2=0.0,
                    same_cluster_loo_score=0.0,
                    category="ALONE_NO_PEERS",
                ),
            )
            new_mult = rule_fn(p, mult, bf)
            if new_mult > 0.0:
                clk = max(ev_ms, bf.batch_completed_ms) if use_batch_clock else ev_ms
                out[d].append((clk, p, new_mult))
    return dict(out)


def run_common_move_attribution(
    dates: Sequence[str],
    cohort_by_date: Mapping[str, Sequence[tuple[int, JevProposalRecord, float]]],
    quotes_by_sym_date: Mapping[tuple[str, str], Mapping[int, QuoteBar]],
    rth_bars: Mapping[tuple[str, str], Mapping[int, MinuteBar]],
    close_minutes: Mapping[str, int],
    breadth_map: Mapping[tuple[str, int], BreadthSnapshot],
    cfg: ExecutionConfig,
    env: PortfolioEnvelopeConfig,
    *,
    target_notional_usd: float = 50_000.0,
) -> dict[str, Any]:
    """Decompose un-displaced filled proposals into QQQ common-move vs idiosyncratic alpha."""
    rows: list[tuple[str, str, int, float, float, float]] = []
    for d in dates:
        if d == UNKNOWN_COVERAGE_DATE:
            continue
        sess_open = _session_open_epoch_ms(d)
        qbars = rth_bars.get(("QQQ", d), {})
        for ev_ms, p, _mult in cohort_by_date.get(d, ()):
            arr_ms = compute_arrival_bucket_ms(ev_ms, latency_ms=cfg.latency_ms, bucket_ms=cfg.bucket_ms)
            q_d = quotes_by_sym_date.get((p.symbol, d), {})
            qa = q_d.get(arr_ms)
            if (
                qa is None
                or not qa.is_valid_last()
                or qa.last_spread_bps() > 35.0
                or qa.opp_displayed_size(p.direction) <= 0
            ):
                continue
            tpx = qa.touch_price(p.direction)
            sh = int(target_notional_usd // tpx)
            if sh <= 0:
                continue
            fill = simulate_ioc_multislice_entry(p.direction, sh, p.stop_price_usd, arr_ms, q_d, cfg)
            if fill.filled_shares <= 0 or fill.avg_fill_price is None:
                continue
            ex_px, ex_min, _is_stop, _reason = simulate_1m_exit(
                p,
                fill.avg_fill_price,
                fill.last_fill_ms,
                rth_bars.get((p.symbol, d)),
                d,
                close_minutes.get(d, 390),
                env,
                cfg.exit_slip_bps,
                breadth_map,
                position_shares=fill.filled_shares,
            )
            ret_bps = p.direction * (ex_px / fill.avg_fill_price - 1.0) * BPS_SCALE
            en_min = math.floor((fill.last_fill_ms - sess_open) / 60_000.0) + 1
            qb0 = qbars.get(en_min) or qbars.get(en_min + 1)
            qb1 = qbars.get(ex_min) or qbars.get(max(0, ex_min - 1))
            if qb0 is None or qb1 is None or qb0.open <= 0.0:
                continue
            qqq_bps = p.direction * (qb1.close / qb0.open - 1.0) * BPS_SCALE
            rows.append((d, p.symbol, p.direction, ret_bps, qqq_bps, ret_bps - qqq_bps))

    def _agg(sub: Sequence[tuple[str, str, int, float, float, float]]) -> dict[str, Any]:
        if not sub:
            return {"n": 0, "total_bps": 0.0, "qqq_common_bps": 0.0, "idio_vs_qqq_bps": 0.0}
        tot = float(np.mean([x[3] for x in sub]))
        qqq = float(np.mean([x[4] for x in sub]))
        idio = float(np.mean([x[5] for x in sub]))
        return {
            "n": len(sub),
            "total_bps": round(tot, 2),
            "qqq_common_bps": round(qqq, 2),
            "idio_vs_qqq_bps": round(idio, 2),
            "qqq_share_pct": round((qqq / tot * 100.0), 1) if abs(tot) > 1e-9 else None,
        }

    return {
        "all": _agg(rows),
        "long": _agg([x for x in rows if x[2] == 1]),
        "short": _agg([x for x in rows if x[2] == -1]),
        "nvda": _agg([x for x in rows if x[1] == "NVDA"]),
        "ex_nvda": _agg([x for x in rows if x[1] != "NVDA"]),
        "symbol_counts": dict(Counter(x[1] for x in rows).most_common()),
        "date_counts": dict(sorted(Counter(x[0] for x in rows).items())),
    }


# ---------------------------------------------------------------------------
# Causality verifiers & fail-closed verdict gate
# ---------------------------------------------------------------------------


def verify_naive_clock_leak_regression() -> dict[str, Any]:
    """Demonstrate naive per-receipt clock leaks a slower peer answer while batch clock does not."""
    d = "2026-11-18"
    obs_ms = 1_763_476_200_000
    a_cmp_ms = obs_ms + 10_000
    b_cmp_ms = obs_ms + 20_000
    p_a = JevProposalRecord(
        proposal_id="p_a",
        session_date=d,
        decision_minute=30.0,
        entry_minute=31,
        symbol="NVDA",
        cluster="SEMICONDUCTORS",
        direction=1,
        setup="SUPPORT_RECOVERY",
        model_version="jev-1.14.0",
        entry_proxy_usd=100.0,
        stop_price_usd=99.0,
        target_price_usd=102.0,
        stop_bps=100.0,
        target_bps=200.0,
        raw_rr=2.0,
        spread_bps=2.0,
        setup_noul=0.80,
        stop_noul=0.80,
        target_obstructed_noul=0.1,
        p_min2=0.80,
        prior_bar_volume=10_000.0,
        dir_gap_bps=10.0,
        qqq_align_bps=5.0,
        pm_align_bps=5.0,
        pm_range_bps=50.0,
        pm_volume=50_000.0,
        pm_break=1,
        passes_v53_structural=True,
        joint_confirm_sum=1.60,
        stop_above_half=True,
        composite_rank=1.0,
    )
    p_b = JevProposalRecord(**{**p_a.__dict__, "proposal_id": "p_b", "symbol": "INTC", "direction": -1})
    m_a = ReceiptBatchMeta("c1", "r_a", obs_ms, a_cmp_ms, "2026-11-18T14:30:00", "jev-1.14.0")
    m_b = ReceiptBatchMeta("c1", "r_b", obs_ms, b_cmp_ms, "2026-11-18T14:30:00", "jev-1.14.0")
    batches = build_simultaneous_batches({d: [p_a, p_b]}, {"p_a": m_a, "p_b": m_b})
    feats = compute_proposal_batch_features(batches)
    fa = feats[(d, "p_a")]
    naive_leaks = a_cmp_ms < b_cmp_ms
    batch_safe = fa.batch_completed_ms >= b_cmp_ms and max(a_cmp_ms, fa.batch_completed_ms) >= b_cmp_ms
    return {
        "naive_clock_leaks_peer_b": naive_leaks,
        "batch_clock_prevents_leak": batch_safe,
        "naive_decision_ms": a_cmp_ms,
        "peer_b_completed_ms": b_cmp_ms,
        "enforced_batch_completed_ms": fa.batch_completed_ms,
    }


def verify_future_mutation_invariance(
    all_proposals: Mapping[str, Sequence[JevProposalRecord]],
    meta_by_pid: Mapping[str, ReceiptBatchMeta],
    quotes_by_sym_date: Mapping[tuple[str, str], Mapping[int, QuoteBar]],
    rth_bars: Mapping[tuple[str, str], Mapping[int, MinuteBar]],
    close_minutes: Mapping[str, int],
    *,
    sample_date: str,
    cutoff_ms: int,
) -> bool:
    """Assert mutating receipts/quotes strictly after `cutoff_ms` leaves earlier features and fills identical."""
    day_props = [p for p in all_proposals.get(sample_date, ()) if p.symbol in V54_CANDIDATE_SYMBOLS]
    if not day_props:
        return True
    orig_batches = build_simultaneous_batches({sample_date: day_props}, meta_by_pid, dates=[sample_date])
    orig_feats = compute_proposal_batch_features(orig_batches)
    early_keys = [k for k, f in orig_feats.items() if f.batch_completed_ms <= cutoff_ms]

    # Mutate receipts completing strictly after cutoff_ms.
    mut_props: list[JevProposalRecord] = []
    for p in day_props:
        m = meta_by_pid.get(p.proposal_id)
        if m is not None and m.completed_at_ms > cutoff_ms:
            mut_props.append(JevProposalRecord(**{**p.__dict__, "direction": -p.direction, "setup_noul": 0.05}))
        else:
            mut_props.append(p)
    mut_batches = build_simultaneous_batches({sample_date: mut_props}, meta_by_pid, dates=[sample_date])
    mut_feats = compute_proposal_batch_features(mut_batches)
    for k in early_keys:
        if orig_feats[k] != mut_feats[k]:
            return False

    # Mutate quotes strictly after cutoff_ms + 65s for an early arrival entry test.
    cfg = ExecutionConfig()
    probe = [
        (meta_by_pid[p.proposal_id].completed_at_ms, p)
        for p in day_props
        if p.proposal_id in meta_by_pid and meta_by_pid[p.proposal_id].completed_at_ms <= cutoff_ms
    ]
    if probe:
        ev_ms, p0 = probe[0]
        arr_ms = compute_arrival_bucket_ms(ev_ms, latency_ms=0, bucket_ms=cfg.bucket_ms)
        q_orig = dict(quotes_by_sym_date.get((p0.symbol, sample_date), {}))
        mut_after = arr_ms + cfg.n_slices * cfg.bucket_ms + cfg.bucket_ms
        q_mut = dict(q_orig)
        for ms in list(q_mut.keys()):
            if ms >= mut_after:
                q_mut[ms] = QuoteBar(ms, 9999.0, 10000.0, 9999.0, 10000.0, 1, 1, 50.0, 0)
        f1 = simulate_ioc_multislice_entry(p0.direction, 100, p0.stop_price_usd, arr_ms, q_orig, cfg)
        f2 = simulate_ioc_multislice_entry(p0.direction, 100, p0.stop_price_usd, arr_ms, q_mut, cfg)
        if f1 != f2:
            return False
    _ = (rth_bars, close_minutes)
    return True


def evaluate_verdict(
    candidates: Mapping[str, dict[str, Any]],
    *,
    causality_ok: bool,
    incomplete_exits_total: int,
    inverted_control_negative: bool,
) -> dict[str, Any]:
    """Fail-closed promotion gate requiring win vs BOTH base AND pre-Jev confounder control."""
    if not causality_ok or incomplete_exits_total > 0 or not inverted_control_negative:
        return {
            "verdict": "NO_PROMOTION",
            "reason": "Safety/causality/control gate failed",
            "passing_arms": [],
        }

    passing: list[str] = []
    for name, c in candidates.items():
        vs_base = c["vs_base"]
        vs_prejev = c["vs_prejev"]
        if (
            vs_base["delta_mean_daily_usd"] > 0.0
            and vs_base["sign_flip_p"] < 0.05
            and vs_base["ci_95_low"] > 0.0
            and vs_prejev["delta_mean_daily_usd"] > 0.0
            and vs_prejev["sign_flip_p"] < 0.05
            and vs_prejev["ci_95_low"] > 0.0
            and c["stress_3bp_daily_usd"] > 0.0
            and c["stress_5bp_daily_usd"] > 0.0
            and c["late_bull_daily_usd"] > 0.0
            and c["drop_nvda_daily_usd"] > 0.0
        ):
            passing.append(name)

    return {
        "verdict": "SHADOW_CANDIDATE" if passing else "NO_PROMOTION",
        "reason": (
            f"Passing arms: {passing}"
            if passing
            else (
                "No simultaneous consensus arm cleared statistical, pre-Jev control, "
                "cost-stress, OOT, and ex-NVDA gates."
            )
        ),
        "passing_arms": passing,
    }


# ---------------------------------------------------------------------------
# Shadow-only v59 (jev-1.16.0) simultaneous-batch diagnostic adapter
# ---------------------------------------------------------------------------


@dataclass(frozen=True)
class V59BatchLegInput:
    """One verified external `v59` (`jev-1.16.0`) leg response inside a cycle batch."""

    session_date: str
    batch_id: str
    symbol: str
    side: Literal["LONG", "SHORT"]
    completed_at_ms: int
    admitted: bool
    composite_quality: float
    jev_status: str = "RECEIVED"


@dataclass(frozen=True)
class V59SimultaneousBatchDiagnostic:
    """Shadow-only diagnostic summary for a simultaneous `v59` batch (zero trading authority)."""

    session_date: str
    batch_id: str
    batch_completed_ms: int
    admitted_long_symbols: tuple[str, ...]
    admitted_short_symbols: tuple[str, ...]
    same_symbol_conflict: tuple[str, ...]
    cross_symbol_conflict: bool
    unanimous_direction: Literal["LONG", "SHORT", "CONFLICTED", "NONE"]
    signed_composite_consensus: float
    per_symbol_loo_consensus: dict[str, float]
    shadow_only: bool = True
    grants_live_capital_authority: bool = False


def evaluate_v59_simultaneous_batch(legs: Sequence[V59BatchLegInput]) -> V59SimultaneousBatchDiagnostic:
    """Fail-closed shadow diagnostic for simultaneous `v59` (`jev-1.16.0`) batch answers."""
    if not legs:
        raise ValueError("v59 batch must contain at least one leg")
    dates = {leg.session_date for leg in legs}
    batch_ids = {leg.batch_id for leg in legs}
    if len(dates) != 1 or len(batch_ids) != 1:
        raise ValueError("All legs in a v59 batch must share session_date and batch_id")
    for leg in legs:
        if leg.jev_status != "RECEIVED":
            raise ValueError(f"Unverified v59 leg status for {leg.symbol}: {leg.jev_status!r}")
        if not leg.symbol or leg.side not in ("LONG", "SHORT"):
            raise ValueError(f"Invalid v59 leg symbol/side: {leg.symbol!r}/{leg.side!r}")
        if leg.completed_at_ms <= 0:
            raise ValueError(f"Invalid v59 completed_at_ms for {leg.symbol}: {leg.completed_at_ms}")
        if not math.isfinite(leg.composite_quality) or not (0.0 <= leg.composite_quality <= 1.0):
            raise ValueError(f"Invalid v59 composite_quality for {leg.symbol}: {leg.composite_quality}")

    batch_completed_ms = max(leg.completed_at_ms for leg in legs)
    adm_l = sorted({leg.symbol for leg in legs if leg.admitted and leg.side == "LONG"})
    adm_s = sorted({leg.symbol for leg in legs if leg.admitted and leg.side == "SHORT"})
    same_conflict = tuple(sorted(set(adm_l) & set(adm_s)))
    cross_conflict = bool(adm_l and adm_s and (set(adm_l) != set(adm_s) or len(adm_l) > 1 or len(adm_s) > 1))
    if same_conflict or (adm_l and adm_s):
        unanimous: Literal["LONG", "SHORT", "CONFLICTED", "NONE"] = "CONFLICTED"
    elif adm_l:
        unanimous = "LONG"
    elif adm_s:
        unanimous = "SHORT"
    else:
        unanimous = "NONE"

    signed_by_sym: dict[str, list[float]] = defaultdict(list)
    for leg in legs:
        sign = 1.0 if leg.side == "LONG" else -1.0
        signed_by_sym[leg.symbol].append(sign * (leg.composite_quality - 0.5))

    sym_means = {s: float(np.mean(vs)) for s, vs in sorted(signed_by_sym.items())}
    signed_consensus = float(np.mean(list(sym_means.values()))) if sym_means else 0.0
    loo: dict[str, float] = {}
    for s in sorted(sym_means.keys()):
        peers = [v for k, v in sym_means.items() if k != s]
        loo[s] = round(float(np.mean(peers)), 6) if peers else 0.0

    return V59SimultaneousBatchDiagnostic(
        session_date=legs[0].session_date,
        batch_id=legs[0].batch_id,
        batch_completed_ms=batch_completed_ms,
        admitted_long_symbols=tuple(adm_l),
        admitted_short_symbols=tuple(adm_s),
        same_symbol_conflict=same_conflict,
        cross_symbol_conflict=cross_conflict,
        unanimous_direction=unanimous,
        signed_composite_consensus=round(signed_consensus, 6),
        per_symbol_loo_consensus=loo,
    )


def evaluate_v59_responses_jsonl(path: Path) -> list[dict[str, Any]]:
    """Load external `v59` JSONL records and produce deterministic shadow batch diagnostics."""
    groups: dict[tuple[str, str], list[V59BatchLegInput]] = defaultdict(list)
    with path.open("rt", encoding="utf-8") as fh:
        for line in fh:
            raw = line.strip()
            if not raw:
                continue
            obj = json.loads(raw)
            leg = V59BatchLegInput(
                session_date=str(obj["session_date"]),
                batch_id=str(obj["batch_id"]),
                symbol=str(obj["symbol"]),
                side=obj["side"],
                completed_at_ms=int(obj["completed_at_ms"]),
                admitted=bool(obj["admitted"]),
                composite_quality=float(obj["composite_quality"]),
                jev_status=str(obj.get("jev_status", "RECEIVED")),
            )
            groups[(leg.session_date, leg.batch_id)].append(leg)
    return [asdict(evaluate_v59_simultaneous_batch(legs)) for _, legs in sorted(groups.items())]


# ---------------------------------------------------------------------------
# Vault loaders & full study runner
# ---------------------------------------------------------------------------


def _load_5s_pack(
    quotes_path: Path,
    trades_path: Path,
    keep_sym_dates: set[tuple[str, str]],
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
        has_med_sp = "med_spread_bps" in idx
        for line in fh:
            c = line.rstrip("\n").split("\t")
            ts = c[idx["bucket_5s_utc"]]
            d = ts[:10]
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
                cks_ofi=int(float(c[idx["cks_ofi_5s"]])),
            )

    with gzip.open(trades_path, "rt", encoding="utf-8") as fh:
        hdr = fh.readline().rstrip("\n").split("\t")
        idx = {k: i for i, k in enumerate(hdr)}
        for line in fh:
            c = line.rstrip("\n").split("\t")
            ts = c[idx["bucket_5s_utc"]]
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


def _summary_row(s: PortfolioSummary) -> dict[str, Any]:
    return {k: v for k, v in asdict(s).items() if k not in ("dates", "daily_pnls", "daily_pnls_pre_borrow_inf")}


def _render_proof_text(report: Mapping[str, Any]) -> str:
    naive_reg = report["causality"]["naive_regression"]
    fut_ok = report["causality"]["future_mutation_invariance_ok"]
    lines: list[str] = [
        "# Bayn Jev Wave 2: Simultaneous Jev Answer Consensus, Disagreement & Common-Move Study",
        f"Verdict: {report['verdict']['verdict']}",
        f"Reason: {report['verdict']['reason']}",
        f"Fixed Capital: ${report['starting_equity_usd']:,.2f}",
        (
            f"Eligible Dates: {report['n_eligible_24_dates']} "
            f"(23 quote-covered + 2026-12-04 UNKNOWN_NO_QUOTE_DATA; idle={report['idle_dates']})"
        ),
        (
            f"Causality: naive_leak={naive_reg['naive_clock_leaks_peer_b']}/"
            f"{naive_reg['batch_clock_prevents_leak']}, future_mutation_ok={fut_ok}"
        ),
        f"Incomplete Exits Total: {report['incomplete_exits_total']}",
        "",
        "## Part 1: Batch-Level Common-Move Regressions (Date-FE CR1 OLS, obs_sec)",
    ]
    for era_name in ("full_34d", "two_sided_19d", "two_sided_cycle_id"):
        reg = report["common_move_regressions"][era_name]
        lines.append(f"### {era_name} (batches={reg['n_batches']}, dates={reg['n_dates']})")
        for tgt, preds in reg.get("targets", {}).items():
            parts = []
            for pname, pstats in preds.items():
                parts.append(f"{pname}={pstats['beta_bps']:+.1f}bp(t={pstats['t_stat']:+.2f},p={pstats['perm_p']})")
            lines.append(f"  {tgt:8s}: " + " | ".join(parts))

    lines.append("")
    lines.append("## Part 2: Common-Move (QQQ) vs Idiosyncratic Decomposition (v56_all_cuts, IOC_MULTISLICE_12B)")
    attr = report["common_move_attribution"]["v56_all_cuts"]
    for k in ("all", "long", "short", "nvda", "ex_nvda"):
        a = attr[k]
        lines.append(
            f"  {k:8s}: n={a['n']:3d} total={a['total_bps']:+.2f}bp | "
            f"QQQ={a['qqq_common_bps']:+.2f}bp | idio={a['idio_vs_qqq_bps']:+.2f}bp"
        )

    lines.append("")
    lines.append(
        "## Part 3: Portfolio Replay Summary (24d Net of Fees/Borrow/Inf | 23d PR#17645 Parity Pre-Borrow/Inf)"
    )
    for table_name, tbl in report["portfolio_tables"].items():
        lines.append(f"\n### {table_name}")
        for rname, row in tbl["arms"].items():
            p_base = tbl["paired_vs_base"].get(rname, {})
            d_str = f"dBase=${p_base['delta_mean_daily_usd']:+.2f}(p={p_base['sign_flip_p']})" if p_base else ""
            lines.append(
                f"  {rname:26s} | tr={row['n_trades']:3d} 24d=${row['mean_daily_usd']:+7.2f}/d "
                f"par23d=${row['parity_23d_pre_borrow_inf_daily_usd']:+7.2f}/d SR={row['sharpe']:+5.2f} "
                f"DD=${row['max_drawdown_usd']:7.1f} dropNV=${row['drop_nvda_daily_usd']:+6.2f} "
                f"exT3=${row['ex_top3_daily_usd']:+6.2f} | {d_str}"
            )
    return "\n".join(lines) + "\n"


def run_simultaneous_consensus_study(
    compound_dir: Path,
    hft_dir: Path,
    out_dir: Path,
    *,
    starting_equity_usd: float = DEFAULT_EQUITY_USD,
    n_perms: int = 200,
    seed: int = 42,
) -> dict[str, Any]:
    """Run the full SHA-verified simultaneous Jev consensus & common-move study."""
    digests = verify_vault_digests(compound_dir, hft_dir)
    receipts_path = compound_dir / "live-pg/jev_completed_receipts.tsv.gz"

    rth_bars, pre_bars, prev_close, qqq_vwap = load_iex_bars(
        compound_dir / "live-ch/iex_1m_bars_20260824_20261218.tsv.gz"
    )
    all_props = load_jev_receipts(receipts_path, rth_bars, pre_bars, prev_close, qqq_vwap)
    eval_ms_map = load_proposal_evaluated_at_ms(receipts_path)
    meta_by_pid = load_receipt_batch_meta(receipts_path)

    all_dates = sorted(all_props.keys())
    close_mins_all = resolve_session_close_minutes(all_dates)
    breadth_all = precompute_causal_breadth(rth_bars, all_dates)

    prop_sym_dates = {(p.symbol, d) for d, ps in all_props.items() for p in ps if p.symbol in V54_CANDIDATE_SYMBOLS}
    q5, t5, hft_dates = _load_5s_pack(
        hft_dir / "hft_5s_quotes_ofi_20261111_20261218.tsv.gz",
        hft_dir / "hft_5s_trades_20261111_20261218.tsv.gz",
        prop_sym_dates,
    )
    # Explicit 24-date eligible denominator retaining 2026-12-04 flagged UNKNOWN_NO_QUOTE_DATA.
    eligible_24_dates = sorted(set(hft_dates) | {UNKNOWN_COVERAGE_DATE})
    unknown_set = frozenset({UNKNOWN_COVERAGE_DATE})
    idle_dates = [d for d in hft_dates if not any(p.symbol in V54_CANDIDATE_SYMBOLS for p in all_props.get(d, ()))]

    # Era & ETF census
    long_only_dates = [d for d in all_dates if d < TWO_SIDED_START_DATE]
    two_sided_dates = [d for d in all_dates if TWO_SIDED_START_DATE <= d <= TWO_SIDED_END_DATE]
    etf_census = {
        sym: {
            "total": sum(1 for d in two_sided_dates for p in all_props.get(d, ()) if p.symbol == sym),
            "v53_approved": sum(
                1
                for d in two_sided_dates
                for p in all_props.get(d, ())
                if p.symbol == sym and p.passes_v53_confirmation(0.70)
            ),
        }
        for sym in ("QQQ", "SMH", "IWM")
    }

    # Part 1: Batch-level common-move regressions
    batches_full = build_simultaneous_batches(all_props, meta_by_pid, dates=all_dates, grouping="obs_sec")
    batches_2s = build_simultaneous_batches(all_props, meta_by_pid, dates=hft_dates, grouping="obs_sec")
    batches_2s_cyc = build_simultaneous_batches(all_props, meta_by_pid, dates=hft_dates, grouping="cycle_id")
    common_move_regs = {
        "full_34d": run_common_move_regressions(
            batches_full, rth_bars, breadth_all, close_mins_all, n_perms=n_perms, seed=seed
        ),
        "two_sided_19d": run_common_move_regressions(
            batches_2s, rth_bars, breadth_all, close_mins_all, n_perms=n_perms, seed=seed
        ),
        "two_sided_cycle_id": run_common_move_regressions(
            batches_2s_cyc, rth_bars, breadth_all, close_mins_all, n_perms=n_perms, seed=seed
        ),
    }

    # Batch consensus features (strict batch_completed_ms) & permuted negative control
    batch_feats = compute_proposal_batch_features(batches_2s)
    perm_batch_feats = permute_peer_batch_features(batch_feats, seed=seed)

    # Reconstruct exact cohorts (matching PR #17645)
    flow_map = precompute_flow_exhaustion(all_props, rth_bars, hft_dates)
    ofi_pol = HftOfiGatePolicy()
    wf = fit_walk_forward_models(
        all_props, rth_bars, all_dates, feature_set="cal_only", label_target_extension=1.5, label_be_trigger_bps=None
    )

    cohorts: dict[str, dict[str, list[tuple[int, JevProposalRecord, float]]]] = {
        "v56_all_cuts": defaultdict(list),
        "v56_pre_ev": defaultdict(list),
        "v54": defaultdict(list),
    }
    eval_receipt_counts: dict[str, set[str]] = {k: set() for k in cohorts}

    for d in hft_dates:
        model = wf.models_by_date.get(d)
        for p in all_props.get(d, ()):
            if p.symbol not in V54_CANDIDATE_SYMBOLS:
                continue
            ev_info = eval_ms_map.get((d, p.proposal_id))
            if ev_info is None:
                continue
            ev_ms, _ = ev_info
            if not p.passes_v53_confirmation(0.70):
                continue
            if not passes_v54_structural(p):
                continue
            rid = meta_by_pid[p.proposal_id].request_id if p.proposal_id in meta_by_pid else p.proposal_id
            cohorts["v54"][d].append((ev_ms, p, 1.0))
            eval_receipt_counts["v54"].add(rid)
            fl = flow_map.get((d, p.proposal_id), False)
            bs = breadth_all.get((d, math.floor(p.decision_minute) - 1))
            br = bs is not None and bs.sufficient and (bs.aligned_bps(p.direction) or 0) >= 3_000
            qb_l, tb_l = _build_ofi_inputs(p.symbol, ev_ms, q5.get((p.symbol, d), {}), t5.get((p.symbol, d), {}))
            od = evaluate_hft_ofi_gate(p.symbol, p.direction, ev_ms, qb_l, tb_l, ofi_pol)
            if fl and br and od.admitted:
                cohorts["v56_pre_ev"][d].append((ev_ms, p, 1.0))
                eval_receipt_counts["v56_pre_ev"].add(rid)
                ev_mult = model.score_multiplier(p).multiplier if model is not None else 1.0
                if ev_mult > 0.0:
                    cohorts["v56_all_cuts"][d].append((ev_ms, p, ev_mult))
                    eval_receipt_counts["v56_all_cuts"].add(rid)

    # Part 2: Common-move attribution
    base_cfg = ExecutionConfig()
    env_cons = PortfolioEnvelopeConfig(
        starting_equity_usd=starting_equity_usd, envelope="conservative_v6", exit_horizon="unchoked_1_5x_session"
    )
    common_move_attr = {
        "v56_all_cuts": run_common_move_attribution(
            eligible_24_dates, cohorts["v56_all_cuts"], q5, rth_bars, close_mins_all, breadth_all, base_cfg, env_cons
        ),
        "v56_pre_ev": run_common_move_attribution(
            eligible_24_dates, cohorts["v56_pre_ev"], q5, rth_bars, close_mins_all, breadth_all, base_cfg, env_cons
        ),
    }

    # Part 3: Full consensus overlay shootout across cohorts & envelopes
    rules = build_consensus_rules()
    rules_by_name = {r[0]: (r[1], r[2]) for r in rules}
    portfolio_tables: dict[str, Any] = {}
    incomplete_total = 0
    inverted_control_negative = True
    primary_summaries: dict[str, dict[str, PortfolioSummary]] = {}

    for cname in ("v56_all_cuts", "v56_pre_ev", "v54"):
        n_rec = len(eval_receipt_counts[cname])
        for ename, ekind in (("CONS", "conservative_v6"), ("V7", "v7_2_5x_capped")):
            tkey = f"{cname}_{ename}"
            env = PortfolioEnvelopeConfig(
                starting_equity_usd=starting_equity_usd, envelope=ekind, exit_horizon="unchoked_1_5x_session"
            )
            sums: dict[str, PortfolioSummary] = {}
            for rname, rfn, use_bclk in rules:
                filtered = apply_consensus_rule(cohorts[cname], batch_feats, rfn, use_batch_clock=use_bclk)
                s = replay_consensus_portfolio(
                    rname,
                    cname,
                    eligible_24_dates,
                    filtered,
                    q5,
                    rth_bars,
                    close_mins_all,
                    breadth_all,
                    base_cfg,
                    env,
                    unknown_dates=unknown_set,
                    evaluated_receipt_count=n_rec,
                )
                sums[rname] = s
                incomplete_total += s.incomplete_exits

            # Negative controls: inverted direction & permuted peers
            inv_coh = apply_consensus_rule(cohorts[cname], batch_feats, lambda _p, m, _bf: m, use_batch_clock=True)
            s_inv = replay_consensus_portfolio(
                "NEG_INVERTED_DIRECTION",
                cname,
                eligible_24_dates,
                inv_coh,
                q5,
                rth_bars,
                close_mins_all,
                breadth_all,
                base_cfg,
                env,
                unknown_dates=unknown_set,
                evaluated_receipt_count=n_rec,
                invert_direction=True,
            )
            sums["NEG_INVERTED_DIRECTION"] = s_inv
            incomplete_total += s_inv.incomplete_exits
            if tkey == "v56_all_cuts_CONS" and s_inv.mean_daily_usd >= 0.0:
                inverted_control_negative = False

            perm_coh = apply_consensus_rule(
                cohorts[cname], perm_batch_feats, rules_by_name["JEV_ONLY_CONFLICTED"][0], use_batch_clock=True
            )
            s_perm = replay_consensus_portfolio(
                "NEG_PERMUTED_PEERS",
                cname,
                eligible_24_dates,
                perm_coh,
                q5,
                rth_bars,
                close_mins_all,
                breadth_all,
                base_cfg,
                env,
                unknown_dates=unknown_set,
                evaluated_receipt_count=n_rec,
            )
            sums["NEG_PERMUTED_PEERS"] = s_perm
            incomplete_total += s_perm.incomplete_exits

            primary_summaries[tkey] = sums
            s_base = sums["BASE_BATCH_CLOCK"]
            s_prejev = sums["CTRL_PREJEV_ANY_OPP_PROP"]
            portfolio_tables[tkey] = {
                "arms": {k: _summary_row(v) for k, v in sums.items()},
                "paired_vs_base": {k: compute_paired_stats(v, s_base) for k, v in sums.items()},
                "paired_vs_prejev": {k: compute_paired_stats(v, s_prejev) for k, v in sums.items()},
            }

    # Stress battery on primary arms (cost 2/3/5 bp, latency +0/+5/+10s, borrow 100/300 bp/yr)
    stress_arms = (
        "BASE_BATCH_CLOCK",
        "JEV_VETO_UNANIMOUS_CROWD",
        "JEV_ONLY_CONFLICTED",
        "CTRL_PREJEV_ANY_OPP_PROP",
        "VETO_ANY_CONFLICT",
    )
    stress_grid = (
        ("cost_2bp", ExecutionConfig(extra_aggressive_slip_bps=0.0, exit_slip_bps=2.0)),
        ("cost_3bp", ExecutionConfig(extra_aggressive_slip_bps=1.0, exit_slip_bps=3.0)),
        ("cost_5bp", ExecutionConfig(extra_aggressive_slip_bps=3.0, exit_slip_bps=5.0)),
        ("lat_5s", ExecutionConfig(latency_ms=5_000)),
        ("lat_10s", ExecutionConfig(latency_ms=10_000)),
        ("borrow_300bp", ExecutionConfig(borrow_bps_year=300.0)),
    )
    stress_results: dict[str, dict[str, Any]] = {}
    for tkey, cname, ekind in (
        ("v56_all_cuts_CONS", "v56_all_cuts", "conservative_v6"),
        ("v56_pre_ev_V7", "v56_pre_ev", "v7_2_5x_capped"),
    ):
        env = PortfolioEnvelopeConfig(
            starting_equity_usd=starting_equity_usd, envelope=ekind, exit_horizon="unchoked_1_5x_session"
        )
        n_rec = len(eval_receipt_counts[cname])
        t_res: dict[str, Any] = {}
        for aname in stress_arms:
            rfn, use_bclk = rules_by_name[aname]
            filtered = apply_consensus_rule(cohorts[cname], batch_feats, rfn, use_batch_clock=use_bclk)
            a_res: dict[str, Any] = {}
            for sname, scfg in stress_grid:
                s = replay_consensus_portfolio(
                    f"{aname}_{sname}",
                    cname,
                    eligible_24_dates,
                    filtered,
                    q5,
                    rth_bars,
                    close_mins_all,
                    breadth_all,
                    scfg,
                    env,
                    unknown_dates=unknown_set,
                    evaluated_receipt_count=n_rec,
                )
                incomplete_total += s.incomplete_exits
                a_res[sname] = {
                    "mean_daily_usd": s.mean_daily_usd,
                    "sharpe": s.sharpe,
                    "max_drawdown_usd": s.max_drawdown_usd,
                    "drop_nvda_daily_usd": s.drop_nvda_daily_usd,
                }
            t_res[aname] = a_res
        stress_results[tkey] = t_res

    # Causality verifiers
    naive_reg = verify_naive_clock_leak_regression()
    sample_day = "2026-11-18"
    sample_cutoff = _session_open_epoch_ms(sample_day) + 60 * 60_000
    fut_ok = verify_future_mutation_invariance(
        all_props, meta_by_pid, q5, rth_bars, close_mins_all, sample_date=sample_day, cutoff_ms=sample_cutoff
    )
    causality_ok = bool(naive_reg["batch_clock_prevents_leak"] and fut_ok)

    # Verdict gate evaluated on candidate consensus arms in primary table
    verdict_cands: dict[str, dict[str, Any]] = {}
    for tkey, skey in (("v56_all_cuts_CONS", "v56_all_cuts_CONS"), ("v56_pre_ev_V7", "v56_pre_ev_V7")):
        tbl = portfolio_tables[tkey]
        for aname in ("JEV_VETO_UNANIMOUS_CROWD", "JEV_ONLY_CONFLICTED", "VETO_ANY_CONFLICT"):
            row = tbl["arms"][aname]
            sr = stress_results[skey][aname]
            verdict_cands[f"{tkey}:{aname}"] = {
                "vs_base": tbl["paired_vs_base"][aname],
                "vs_prejev": tbl["paired_vs_prejev"][aname],
                "stress_3bp_daily_usd": sr["cost_3bp"]["mean_daily_usd"],
                "stress_5bp_daily_usd": sr["cost_5bp"]["mean_daily_usd"],
                "late_bull_daily_usd": row["late_bull_daily_usd"],
                "drop_nvda_daily_usd": row["drop_nvda_daily_usd"],
            }
    verdict = evaluate_verdict(
        verdict_cands,
        causality_ok=causality_ok,
        incomplete_exits_total=incomplete_total,
        inverted_control_negative=inverted_control_negative,
    )

    category_counts = {
        cname: dict(
            Counter(
                batch_feats[(d, p.proposal_id)].category
                for d, items in cohorts[cname].items()
                for _ev, p, _m in items
                if (d, p.proposal_id) in batch_feats
            )
        )
        for cname in ("v56_all_cuts", "v56_pre_ev", "v54")
    }

    report: dict[str, Any] = {
        "schemaVersion": "bayn.simultaneous-jev-consensus-study.v1",
        "arm": "jev-simultaneous-consensus",
        "branch": "codex/bayn-w2-1226-jevconsensus",
        "starting_equity_usd": starting_equity_usd,
        "vault_digests": digests,
        "n_eligible_24_dates": len(eligible_24_dates),
        "n_quote_covered_23_dates": len(hft_dates),
        "eligible_dates": eligible_24_dates,
        "unknown_dates": [UNKNOWN_COVERAGE_DATE],
        "idle_dates": idle_dates,
        "era_census": {
            "long_only_dates_count": len(long_only_dates),
            "long_only_range": [long_only_dates[0], long_only_dates[-1]] if long_only_dates else [],
            "two_sided_active_dates_count": len(two_sided_dates),
            "two_sided_range": [TWO_SIDED_START_DATE, TWO_SIDED_END_DATE],
            "etf_census_two_sided": etf_census,
        },
        "category_counts": category_counts,
        "causality": {
            "naive_regression": naive_reg,
            "future_mutation_invariance_ok": fut_ok,
            "inverted_control_negative": inverted_control_negative,
        },
        "incomplete_exits_total": incomplete_total,
        "common_move_regressions": common_move_regs,
        "common_move_attribution": common_move_attr,
        "portfolio_tables": portfolio_tables,
        "stress_results": stress_results,
        "verdict": verdict,
    }

    out_dir.mkdir(parents=True, exist_ok=True)
    (out_dir / "study_results.json").write_text(json.dumps(report, indent=2, sort_keys=True) + "\n", encoding="utf-8")
    (out_dir / "jev-proof.txt").write_text(_render_proof_text(report), encoding="utf-8")

    base_s = primary_summaries["v56_all_cuts_CONS"]["BASE_BATCH_CLOCK"]
    cand_s = primary_summaries["v56_all_cuts_CONS"]["JEV_VETO_UNANIMOUS_CROWD"]
    metrics = {
        "arm": "jev-simultaneous-consensus",
        "branch": "codex/bayn-w2-1226-jevconsensus",
        "commitSha": "PENDING_COMMIT",
        "prNumber": None,
        "verdict": verdict["verdict"],
        "category": "simultaneous_jev_consensus_falsification",
        "baselineDailyUsd": base_s.mean_daily_usd,
        "candidateDailyUsd": cand_s.mean_daily_usd,
        "deltaDailyUsd": round(cand_s.mean_daily_usd - base_s.mean_daily_usd, 4),
        "sharpe": cand_s.sharpe,
        "maxDrawdownUsd": cand_s.max_drawdown_usd,
        "winRate": cand_s.win_rate,
        "minLosoUsd": cand_s.min_loso_daily_usd,
        "costStressBps": {
            "2": stress_results["v56_all_cuts_CONS"]["JEV_VETO_UNANIMOUS_CROWD"]["cost_2bp"]["mean_daily_usd"],
            "3": stress_results["v56_all_cuts_CONS"]["JEV_VETO_UNANIMOUS_CROWD"]["cost_3bp"]["mean_daily_usd"],
            "5": stress_results["v56_all_cuts_CONS"]["JEV_VETO_UNANIMOUS_CROWD"]["cost_5bp"]["mean_daily_usd"],
        },
        "regimeSplits": {
            "earlyChopDailyUsd": cand_s.early_chop_daily_usd,
            "lateBullDailyUsd": cand_s.late_bull_daily_usd,
            "dropNvdaDailyUsd": cand_s.drop_nvda_daily_usd,
            "parity23dPreBorrowInfBaseCons": base_s.parity_23d_pre_borrow_inf_daily_usd,
            "parity23dPreBorrowInfBaseV7": primary_summaries["v56_all_cuts_V7"][
                "BASE_BATCH_CLOCK"
            ].parity_23d_pre_borrow_inf_daily_usd,
        },
        "reliabilityImpact": "Research-only module; zero production, risk, protocol, or live mutations.",
        "nextCompoundingStep": (
            "Close simultaneous-consensus veto/common-move thesis as NO_PROMOTION on legacy jev-1.14.0 receipts. "
            "Use the shadow-only v59 batch adapter on external Dec 21-24 jev-1.16.0 responses and pursue "
            "SIP/NBBO quotes plus independent point-in-time catalyst evidence."
        ),
    }
    (out_dir / "jev-metrics.json").write_text(json.dumps(metrics, indent=2, sort_keys=True) + "\n", encoding="utf-8")
    return report


def main(argv: Sequence[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Causal simultaneous Jev consensus & common-move evaluator")
    parser.add_argument("--compound-dir", type=Path, required=True)
    parser.add_argument("--hft-dir", type=Path, required=True)
    parser.add_argument("--out-dir", type=Path, required=True)
    parser.add_argument("--starting-equity-usd", type=float, default=DEFAULT_EQUITY_USD)
    parser.add_argument("--n-perms", type=int, default=200)
    parser.add_argument("--seed", type=int, default=42)
    parser.add_argument("--v59-responses-jsonl", type=Path, default=None)
    args = parser.parse_args(argv)

    report = run_simultaneous_consensus_study(
        args.compound_dir,
        args.hft_dir,
        args.out_dir,
        starting_equity_usd=args.starting_equity_usd,
        n_perms=args.n_perms,
        seed=args.seed,
    )
    if args.v59_responses_jsonl is not None:
        v59_out = evaluate_v59_responses_jsonl(args.v59_responses_jsonl)
        (args.out_dir / "v59_batch_diagnostics.json").write_text(
            json.dumps(v59_out, indent=2, sort_keys=True) + "\n", encoding="utf-8"
        )
    print(f"verdict={report['verdict']['verdict']} incomplete_exits={report['incomplete_exits_total']}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
