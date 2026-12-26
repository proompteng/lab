"""Strictly causal cross-sectional Jev answer predictor and executable falsification.

Answers a single Bayn Wave 2 research question without modifying any live setting,
protocol hash, or shared module:

    Can fresh Jev approvals in related names predict a better entry or exit in another
    name that itself has an eligible Jev decision, after distinguishing common market
    movement, and can this break the narrow 106-trade / 23-date sample limit?

Design highlights:
- Strict temporal causality: peer Jev answers are visible to a target proposal ONLY
  when ``peer.completed_at_s < target.observed_at_s`` (strict inequality; no same-cycle
  or future leakage) and ``peer.symbol != target.symbol``. Verified by a built-in
  future-mutation invariance test.
- Market & generator disentanglement: CR1 date-clustered OLS with session fixed effects,
  controlling for ``side``, causal intraday breadth, QQQ alignment, gap, ``p_min2``,
  time-of-day, leave-one-out same-cluster 15m price return, QQQ 15m return, own 15m
  return, and deterministic proposal-generation count (``cluster_eval_net``), paired
  with a within-date shuffled-Jev-answer permutation placebo.
- Panel A: Canonical 30-session walk-forward OOS portfolio evaluation at fixed
  ``$93,005.28`` capital under ``V7_2.5X_CAPPED`` (2/3/5 bps/side, LOSO, concentration,
  paired block bootstrap, CSCV PBO, and walk-forward meta-labeler OOS Brier).
- Panel B: Strict 23-session 5s quote-level displayed-depth replay across all eligible
  HFT quote dates (retaining zero-receipt dates as ``$0.00`` sessions), testing entry
  overlays, deduplication, continuous peer-flip exits, and binary opposite-peer exits
  after fees, slippage, short-borrow disclosure, and inference cost disclosure.

Research-only module: never submits orders, reads credentials, or mutates live state.
"""

from __future__ import annotations

import argparse
import bisect
import csv
import gzip
import hashlib
import json
import math
from collections import defaultdict
from collections.abc import Callable, Mapping, Sequence
from dataclasses import dataclass, replace
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

import numpy as np

from bayn_research.jev.compound_stack_w2 import (
    V54_CANDIDATE_SYMBOLS,
    BreadthSnapshot,
    CompoundReplayConfig,
    _make_model_multiplier,
    filter_v54_proposals,
    precompute_causal_breadth,
    precompute_flow_exhaustion,
    replay_compound_portfolio,
    resolve_session_close_minutes,
    simulate_compound_outcome,
)
from bayn_research.jev.jev_metalabel_calibration import (
    SYMBOL_CLUSTERS,
    JevProposalRecord,
    MinuteBar,
    calculate_effective_regulatory_fees,
    compute_cscv_pbo,
    fit_walk_forward_models,
    load_iex_bars,
    load_jev_receipts,
    run_block_bootstrap,
)

FIXED_CAPITAL_USD = 93_005.28
SHORT_BORROW_ANNUAL_RATE = 0.005
INFERENCE_COST_PER_REQUEST_USD = 0.002
EXPECTED_COMPOUND_MANIFEST_SHA256 = "e5fcd1adc2f1e1c9e3fc6b9341780127ec5e5cdd1d9c56968a95cebe01a2cd17"
EXPECTED_WAVE7_LEDGER_SHA256 = "678f42577f659abd49f297b8f5e2ed9460065af9e2bc49a0c6a2a60f1dffafb0"
EXPECTED_HFT_MANIFEST_SHA256 = "28e2d5c81a1f7f890e2db52a13e3552bfa4e51d3931f872e2e0a48ffc6b688ee"

_CLUSTER_TO_SYMBOLS: dict[str, frozenset[str]] = {
    cluster: frozenset(sym for sym, c in SYMBOL_CLUSTERS.items() if c == cluster and sym in V54_CANDIDATE_SYMBOLS)
    for cluster in set(SYMBOL_CLUSTERS.values())
}


def _sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as fh:
        for chunk in iter(lambda: fh.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def _parse_utc_seconds(raw: str) -> float:
    norm = raw[:-1] + "+00:00" if raw.endswith("Z") else raw
    dt = datetime.fromisoformat(norm)
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=UTC)
    return dt.astimezone(UTC).timestamp()


@dataclass(frozen=True)
class TimedJevProposal:
    """Canonical ``JevProposalRecord`` paired with exact receipt timestamps."""

    proposal: JevProposalRecord
    observed_at_s: float
    completed_at_s: float
    request_id: str
    model_version: str


@dataclass(frozen=True)
class CrossSectionalJevFeatures:
    """Strictly causal peer Jev answer features visible prior to target observation."""

    proposal_id: str
    session_date: str
    symbol: str
    cluster: str
    direction: int
    window_seconds: float
    cluster_score_sum: float
    cluster_eval_net: int
    cluster_approved_net: int
    universe_score_sum: float
    universe_approved_net: int
    jev_breadth: float
    universe_approved_count: int
    same_side_cluster_mean_excess: float
    opp_side_cluster_mean_excess: float
    is_cluster_leader: bool
    peer_count_cluster: int
    peer_count_universe: int


@dataclass(frozen=True)
class QuoteBucket5s:
    """5-second top-of-book quote & CKS OFI snapshot."""

    bucket_ts_s: float
    first_bid: float
    first_ask: float
    last_bid: float
    last_ask: float
    last_bid_sz: float
    last_ask_sz: float
    med_spread_bps: float
    cks_ofi_5s: float


@dataclass(frozen=True)
class TradeBucket5s:
    """5-second tick-rule signed trade summary."""

    bucket_ts_s: float
    volume: float
    uptick_vol: float
    downtick_vol: float


@dataclass(frozen=True)
class QuoteTradeRecord:
    """Executed simulated trade from the strict 5s quote-level replay."""

    session_date: str
    symbol: str
    cluster: str
    direction: int
    shares: int
    fill_ts_s: float
    exit_ts_s: float
    fill_price_usd: float
    exit_price_usd: float
    notional_usd: float
    risk_usd: float
    gross_pnl_usd: float
    fees_usd: float
    borrow_cost_usd: float
    net_pnl_usd: float
    exit_reason: str
    is_stop: bool


@dataclass(frozen=True)
class QuoteReplayResult:
    """Full daily and summary output of the 23-date 5s quote-level replay."""

    dates: tuple[str, ...]
    daily_pnl: dict[str, float]
    trades: tuple[QuoteTradeRecord, ...]
    total_inference_cost_usd: float
    total_borrow_cost_usd: float
    total_fees_usd: float
    skip_counts: dict[str, int]
    mean_daily_usd: float
    sharpe: float
    max_drawdown_usd: float
    win_rate: float
    zero_receipt_dates: tuple[str, ...]


def extract_cross_sectional_jev_features(
    proposals_by_date: Mapping[str, Sequence[TimedJevProposal]],
    *,
    window_seconds: float = 1800.0,
    confirmation_floor: float = 0.70,
    center_noul: float = 0.50,
    excess_center_noul: float = 0.65,
) -> dict[str, CrossSectionalJevFeatures]:
    """Extract strictly causal peer Jev answer features per proposal.

    For every target proposal ``i``, only peer proposals ``j`` on the same session date
    satisfying all of the following are included:
    - ``peer.symbol != target.symbol``
    - ``peer.completed_at_s < target.observed_at_s`` (strictly prior completion)
    - ``target.observed_at_s - peer.completed_at_s <= window_seconds``

    Multiple receipts from the same peer symbol are deduplicated to the single most
    recently completed answer strictly prior to ``target.observed_at_s``.
    """
    if window_seconds <= 0.0:
        raise ValueError("window_seconds must be positive")

    features: dict[str, CrossSectionalJevFeatures] = {}
    for session_date in sorted(proposals_by_date):
        items = sorted(
            proposals_by_date[session_date],
            key=lambda t: (t.completed_at_s, t.observed_at_s, t.proposal.symbol, t.proposal.proposal_id),
        )
        # Pre-extract completion times for fast binary search
        comp_times = [t.completed_at_s for t in items]
        for target in items:
            t_obs = target.observed_at_s
            t_sym = target.proposal.symbol
            t_clust = target.proposal.cluster
            t_dir = target.proposal.direction
            # Strictly completed BEFORE t_obs: index < bisect_left(comp_times, t_obs)
            hi = bisect.bisect_left(comp_times, t_obs)
            lo = bisect.bisect_left(comp_times, t_obs - window_seconds)

            latest_universe_any: dict[str, TimedJevProposal] = {}
            latest_universe_app: dict[str, TimedJevProposal] = {}
            latest_cluster_any: dict[str, TimedJevProposal] = {}
            latest_cluster_app: dict[str, TimedJevProposal] = {}

            # Walk backward from hi - 1 down to lo so the first seen per symbol is the latest
            for idx in range(hi - 1, lo - 1, -1):
                peer = items[idx]
                psym = peer.proposal.symbol
                if psym == t_sym or peer.completed_at_s >= t_obs:
                    continue
                if t_obs - peer.completed_at_s > window_seconds:
                    continue
                is_app = peer.proposal.passes_v53_confirmation(confirmation_floor)
                if psym not in latest_universe_any:
                    latest_universe_any[psym] = peer
                if is_app and psym not in latest_universe_app:
                    latest_universe_app[psym] = peer
                if peer.proposal.cluster == t_clust:
                    if psym not in latest_cluster_any:
                        latest_cluster_any[psym] = peer
                    if is_app and psym not in latest_cluster_app:
                        latest_cluster_app[psym] = peer

            c_score = sum(
                (1.0 if p.proposal.direction == t_dir else -1.0) * (p.proposal.setup_noul - center_noul)
                for p in latest_cluster_any.values()
            )
            c_eval_net = sum(1 if p.proposal.direction == t_dir else -1 for p in latest_cluster_any.values())
            c_app_net = sum(1 if p.proposal.direction == t_dir else -1 for p in latest_cluster_app.values())
            u_score = sum(
                (1.0 if p.proposal.direction == t_dir else -1.0) * (p.proposal.setup_noul - center_noul)
                for p in latest_universe_any.values()
            )
            n_same_u_app = sum(1 for p in latest_universe_app.values() if p.proposal.direction == t_dir)
            n_opp_u_app = sum(1 for p in latest_universe_app.values() if p.proposal.direction != t_dir)
            u_app_total = n_same_u_app + n_opp_u_app
            jev_breadth = (n_same_u_app / u_app_total) if u_app_total > 0 else 0.5

            same_c_peers = [p for p in latest_cluster_any.values() if p.proposal.direction == t_dir]
            opp_c_peers = [p for p in latest_cluster_any.values() if p.proposal.direction != t_dir]
            same_mean_excess = (
                (float(np.mean([p.proposal.setup_noul for p in same_c_peers])) - excess_center_noul)
                if same_c_peers
                else 0.0
            )
            opp_mean_excess = (
                (float(np.mean([p.proposal.setup_noul for p in opp_c_peers])) - excess_center_noul)
                if opp_c_peers
                else 0.0
            )
            n_same_c_app = sum(1 for p in latest_cluster_app.values() if p.proposal.direction == t_dir)

            features[target.proposal.proposal_id] = CrossSectionalJevFeatures(
                proposal_id=target.proposal.proposal_id,
                session_date=session_date,
                symbol=t_sym,
                cluster=t_clust,
                direction=t_dir,
                window_seconds=window_seconds,
                cluster_score_sum=float(c_score),
                cluster_eval_net=int(c_eval_net),
                cluster_approved_net=int(c_app_net),
                universe_score_sum=float(u_score),
                universe_approved_net=int(n_same_u_app - n_opp_u_app),
                jev_breadth=float(jev_breadth),
                universe_approved_count=int(u_app_total),
                same_side_cluster_mean_excess=float(same_mean_excess),
                opp_side_cluster_mean_excess=float(opp_mean_excess),
                is_cluster_leader=(n_same_c_app == 0),
                peer_count_cluster=len(latest_cluster_any),
                peer_count_universe=len(latest_universe_any),
            )
    return features


def verify_future_mutation_invariance(
    proposals_by_date: Mapping[str, Sequence[TimedJevProposal]],
    cutoff_ts_by_date: Mapping[str, float],
    *,
    window_seconds: float = 1800.0,
) -> bool:
    """Assert that mutating all peers completing at/after ``cutoff`` alters zero earlier targets.

    A target observed at ``t_obs <= cutoff`` must produce bit-identical cross-sectional
    features even when every other proposal with ``completed_at_s >= cutoff`` has its
    ``setup_noul``, ``stop_noul``, and ``direction`` adversarially flipped. Targets that
    themselves observe strictly after ``cutoff`` are excluded from the assertion.
    """
    baseline = extract_cross_sectional_jev_features(proposals_by_date, window_seconds=window_seconds)
    mutated: dict[str, list[TimedJevProposal]] = {}
    for d, items in proposals_by_date.items():
        cutoff = cutoff_ts_by_date.get(d, float("inf"))
        out_items: list[TimedJevProposal] = []
        for t in items:
            if t.completed_at_s >= cutoff:
                new_noul = 0.05 if t.proposal.setup_noul >= 0.5 else 0.99
                new_stop = 0.99 if new_noul > 0.5 else 0.05
                new_p = replace(
                    t.proposal,
                    setup_noul=new_noul,
                    stop_noul=new_stop,
                    joint_confirm_sum=new_noul + new_stop,
                    direction=-t.proposal.direction,
                )
                out_items.append(replace(t, proposal=new_p))
            else:
                out_items.append(t)
        mutated[d] = out_items

    after = extract_cross_sectional_jev_features(mutated, window_seconds=window_seconds)
    checked = 0
    for d, items in proposals_by_date.items():
        cutoff = cutoff_ts_by_date.get(d, float("inf"))
        for t in items:
            if t.completed_at_s < cutoff:
                checked += 1
                if baseline[t.proposal.proposal_id] != after[t.proposal.proposal_id]:
                    return False
    # Also test exact tie / post-obs boundary on targets that observe == cutoff:
    # mutate every OTHER proposal completing >= t.observed_at_s while keeping t itself fixed.
    for d, items in proposals_by_date.items():
        cutoff = cutoff_ts_by_date.get(d, float("inf"))
        tie_targets = [t for t in items if t.observed_at_s <= cutoff <= t.completed_at_s]
        for tgt in tie_targets[:5]:
            t_obs = tgt.observed_at_s
            tie_mut = [
                replace(
                    it,
                    proposal=replace(
                        it.proposal,
                        setup_noul=0.05 if it.proposal.setup_noul >= 0.5 else 0.99,
                        direction=-it.proposal.direction,
                    ),
                )
                if it.proposal.proposal_id != tgt.proposal.proposal_id and it.completed_at_s >= t_obs
                else it
                for it in items
            ]
            tie_after = extract_cross_sectional_jev_features({d: tie_mut}, window_seconds=window_seconds)
            checked += 1
            if baseline[tgt.proposal.proposal_id] != tie_after[tgt.proposal.proposal_id]:
                return False
    return checked > 0


def cr1_clustered_ols(
    x_matrix: np.ndarray,
    y_vec: np.ndarray,
    clusters: Sequence[str],
    *,
    with_cluster_fe: bool = True,
) -> tuple[np.ndarray, np.ndarray, np.ndarray]:
    """Fit OLS with optional Frisch-Waugh-Lovell cluster fixed effects and CR1 standard errors."""
    x = np.asarray(x_matrix, dtype=float).copy()
    y = np.asarray(y_vec, dtype=float).copy()
    if x.ndim != 2 or y.ndim != 1 or x.shape[0] != y.shape[0] or len(clusters) != y.shape[0]:
        raise ValueError("shape mismatch in cr1_clustered_ols")

    by_group: dict[str, list[int]] = defaultdict(list)
    for i, g in enumerate(clusters):
        by_group[g].append(i)

    if with_cluster_fe:
        for idx in by_group.values():
            x[idx] -= x[idx].mean(axis=0, keepdims=True)
            y[idx] -= y[idx].mean()
        df_fe = len(by_group)
    else:
        x = np.column_stack([np.ones(x.shape[0]), x])
        df_fe = 0

    beta = np.linalg.lstsq(x, y, rcond=None)[0]
    resid = y - x @ beta
    xtx_inv = np.linalg.pinv(x.T @ x)
    g_count = len(by_group)
    n_obs, k_cols = x.shape
    meat = np.zeros((k_cols, k_cols), dtype=float)
    for idx in by_group.values():
        u = x[idx].T @ resid[idx]
        meat += np.outer(u, u)
    scale = (g_count / max(g_count - 1, 1)) * ((n_obs - 1) / max(n_obs - k_cols - df_fe, 1))
    cov = scale * (xtx_inv @ meat @ xtx_inv)
    se = np.sqrt(np.maximum(np.diag(cov), 1e-18))
    tstat = beta / se
    return beta, se, tstat


def _past_close_return_bps(
    rth_bars: Mapping[tuple[str, str], Mapping[int, MinuteBar]],
    symbol: str,
    session_date: str,
    end_minute: int,
    lookback_minutes: int,
) -> float | None:
    sym_bars = rth_bars.get((symbol, session_date))
    if not sym_bars:
        return None
    b1 = sym_bars.get(end_minute)
    b0 = sym_bars.get(end_minute - lookback_minutes)
    if b1 is None or b0 is None or b0.close <= 0.0:
        return None
    return (b1.close / b0.close - 1.0) * 1e4


def _loo_cluster_return_bps(
    rth_bars: Mapping[tuple[str, str], Mapping[int, MinuteBar]],
    symbol: str,
    cluster: str,
    session_date: str,
    end_minute: int,
    lookback_minutes: int,
) -> float:
    vals = [
        ret
        for sym in _CLUSTER_TO_SYMBOLS.get(cluster, frozenset())
        if sym != symbol
        and (ret := _past_close_return_bps(rth_bars, sym, session_date, end_minute, lookback_minutes)) is not None
    ]
    return float(np.mean(vals)) if vals else 0.0


@dataclass(frozen=True)
class DisentanglementRow:
    """Single causal v53 observation with market controls and peer Jev score."""

    session_date: str
    direction: int
    v54_struct: bool
    passes_bf: bool
    return_bps: float
    cluster_score_sum: float
    cluster_eval_net: float
    breadth: float
    qqq_align_bps: float
    dir_gap_bps: float
    p_min2: float
    decision_minute: float
    loo_cluster_ret15_bps: float
    qqq_ret15_bps: float
    own_ret15_bps: float


def evaluate_disentanglement_rows(
    rows: Sequence[DisentanglementRow],
    *,
    with_cluster_fe: bool = True,
) -> dict[str, Any]:
    """Run CR1 date-clustered OLS for ``cluster_score_sum`` controlling for market moves and eval count."""
    if len(rows) < 15:
        return {"n": len(rows), "dates": len({r.session_date for r in rows}), "beta": 0.0, "se": 0.0, "t": 0.0}
    x = np.array(
        [
            [
                r.cluster_score_sum,
                r.cluster_eval_net,
                float(r.direction),
                r.breadth,
                r.qqq_align_bps,
                r.dir_gap_bps,
                r.p_min2,
                r.decision_minute,
                r.loo_cluster_ret15_bps,
                r.qqq_ret15_bps,
                r.own_ret15_bps,
            ]
            for r in rows
        ],
        dtype=float,
    )
    y = np.array([r.return_bps for r in rows], dtype=float)
    clusters = [r.session_date for r in rows]
    beta, se, tstat = cr1_clustered_ols(x, y, clusters, with_cluster_fe=with_cluster_fe)
    idx = 0 if with_cluster_fe else 1
    return {
        "n": len(rows),
        "dates": len(set(clusters)),
        "beta": float(beta[idx]),
        "se": float(se[idx]),
        "t": float(tstat[idx]),
        "evalNetBeta": float(beta[idx + 1]),
        "evalNetT": float(tstat[idx + 1]),
    }


def run_shuffled_answer_placebo(
    timed_by_date: Mapping[str, Sequence[TimedJevProposal]],
    rows_template: Sequence[tuple[str, DisentanglementRow]],
    *,
    window_seconds: float = 1800.0,
    n_permutations: int = 200,
    seed: int = 42,
) -> dict[str, Any]:
    """Within-date permutation placebo: shuffles only ``setup_noul`` across proposals per date.

    Preserves exact observation/completion timestamps, clusters, symbols, sides, and
    deterministic proposal-generation counts while destroying the link between actual
    Jev answer values and outcomes.
    """
    real_rows = [row for _, row in rows_template]
    real_stats = evaluate_disentanglement_rows(real_rows, with_cluster_fe=True)
    real_t = float(real_stats["t"])

    rng = np.random.default_rng(seed)
    placebo_ts: list[float] = []
    dates_sorted = sorted(timed_by_date)
    for _ in range(n_permutations):
        shuf_by_date: dict[str, list[TimedJevProposal]] = {}
        for d in dates_sorted:
            items = list(timed_by_date[d])
            nouls = [it.proposal.setup_noul for it in items]
            rng.shuffle(nouls)
            shuf_by_date[d] = [
                replace(it, proposal=replace(it.proposal, setup_noul=nval))
                for it, nval in zip(items, nouls, strict=True)
            ]
        shuf_feats = extract_cross_sectional_jev_features(shuf_by_date, window_seconds=window_seconds)
        shuf_rows = [
            replace(
                row,
                cluster_score_sum=shuf_feats[pid].cluster_score_sum,
                cluster_eval_net=float(shuf_feats[pid].cluster_eval_net),
            )
            for pid, row in rows_template
        ]
        placebo_ts.append(float(evaluate_disentanglement_rows(shuf_rows, with_cluster_fe=True)["t"]))

    arr = np.asarray(placebo_ts, dtype=float)
    return {
        "nPermutations": n_permutations,
        "realBeta": float(real_stats["beta"]),
        "realT": real_t,
        "placeboMeanT": float(np.mean(arr)),
        "placeboP95T": float(np.percentile(arr, 95)),
        "empiricalP": float(np.mean(arr >= real_t)),
    }


def _fit_l2_logreg(
    x_train: np.ndarray, y_train: np.ndarray, c_reg: float = 0.05
) -> tuple[np.ndarray, np.ndarray, np.ndarray]:
    mu = x_train.mean(axis=0)
    sd = np.maximum(x_train.std(axis=0), 1e-8)
    xs = (x_train - mu) / sd
    n_obs, n_dim = xs.shape
    w = np.zeros(n_dim + 1, dtype=float)
    xa = np.column_stack([np.ones(n_obs), xs])
    lam = 1.0 / c_reg
    for _ in range(30):
        z = np.clip(xa @ w, -30.0, 30.0)
        p = 1.0 / (1.0 + np.exp(-z))
        grad = xa.T @ (p - y_train)
        grad[1:] += lam * w[1:]
        hess = (xa.T * (p * (1.0 - p))) @ xa
        for k in range(1, n_dim + 1):
            hess[k, k] += lam
        step = np.linalg.solve(hess + 1e-8 * np.eye(n_dim + 1), grad)
        w -= step
        if float(np.linalg.norm(step)) < 1e-8:
            break
    return mu, sd, w


def _predict_l2_logreg(model: tuple[np.ndarray, np.ndarray, np.ndarray], x_vec: np.ndarray) -> float:
    mu, sd, w = model
    xs = (x_vec - mu) / sd
    z = float(np.clip(w[0] + float(np.dot(w[1:], xs)), -30.0, 30.0))
    return 1.0 / (1.0 + math.exp(-z))


def _daily_metrics(dates: Sequence[str], daily_pnl: Mapping[str, float]) -> dict[str, float]:
    vals = np.array([daily_pnl.get(d, 0.0) for d in dates], dtype=float)
    mean_d = float(np.mean(vals)) if len(vals) else 0.0
    sd = float(np.std(vals, ddof=1)) if len(vals) > 1 else 0.0
    sr = (mean_d / sd * math.sqrt(252.0)) if sd > 0.0 else 0.0
    eq = np.cumsum(vals)
    peak = np.maximum.accumulate(np.concatenate([[0.0], eq]))[1:]
    dd = float(np.max(peak - eq)) if len(eq) else 0.0
    return {
        "meanDailyUsd": mean_d,
        "stdDailyUsd": sd,
        "sharpe": sr,
        "maxDrawdownUsd": dd,
        "totalUsd": float(np.sum(vals)),
    }


def _paired_t_stat(cand_daily: Sequence[float], ctrl_daily: Sequence[float]) -> float:
    diffs = np.asarray(cand_daily, dtype=float) - np.asarray(ctrl_daily, dtype=float)
    if len(diffs) < 2:
        return 0.0
    sd = float(np.std(diffs, ddof=1))
    if sd <= 0.0:
        return 0.0
    return float(np.mean(diffs) / (sd / math.sqrt(len(diffs))))


def _top_symbol_share(trades: Sequence[Any]) -> tuple[str, float]:
    by_sym: dict[str, float] = defaultdict(float)
    for tr in trades:
        by_sym[tr.symbol] += float(tr.net_pnl_usd)
    if not by_sym:
        return ("NONE", 0.0)
    top_sym, top_pnl = max(by_sym.items(), key=lambda kv: abs(kv[1]))
    total = sum(by_sym.values())
    if abs(total) < 1e-9:
        return (top_sym, 0.0)
    return (top_sym, float(top_pnl / total))


def _loso_min_daily_usd(dates: Sequence[str], trades: Sequence[Any]) -> float:
    syms = sorted({tr.symbol for tr in trades})
    if not syms or not dates:
        return 0.0
    n_days = float(len(dates))
    totals = {s: sum(float(tr.net_pnl_usd) for tr in trades if tr.symbol == s) for s in syms}
    all_total = sum(totals.values())
    return float(min((all_total - totals[s]) / n_days for s in syms))


def _ofi_admitted_5s(
    quote_times: Sequence[float],
    quotes_map: Mapping[float, QuoteBucket5s],
    trades_map: Mapping[float, TradeBucket5s],
    direction: int,
    completed_at_s: float,
) -> bool:
    """Strictly completed trailing-10s unanimous-adverse 5s CKS OFI + skew + signed-trade veto."""
    hi = bisect.bisect_right(quote_times, completed_at_s - 5.0)
    lo = bisect.bisect_left(quote_times, completed_at_s - 15.0)
    if lo >= hi:
        return True
    ofi_sum = 0.0
    skew_last = 0.0
    trd_sum = 0.0
    for idx in range(lo, hi):
        ts = quote_times[idx]
        qb = quotes_map[ts]
        ofi_sum += qb.cks_ofi_5s
        if qb.last_ask > qb.last_bid:
            skew_last = qb.last_bid_sz - qb.last_ask_sz
        tb = trades_map.get(ts)
        if tb is not None:
            trd_sum += tb.uptick_vol - tb.downtick_vol
    a_ofi = direction * ofi_sum
    a_skew = direction * skew_last
    a_trd = direction * trd_sum
    return not (a_ofi <= 0.0 and a_skew <= 0.0 and a_trd <= 0.0 and (a_ofi < 0.0 or a_skew < 0.0 or a_trd < 0.0))


def run_quote_level_replay(
    eligible_dates: Sequence[str],
    candidate_proposals_by_date: Mapping[str, Sequence[TimedJevProposal]],
    all_receipts_by_date: Mapping[str, Sequence[TimedJevProposal]],
    quotes_5s: Mapping[tuple[str, str], Mapping[float, QuoteBucket5s]],
    trades_5s: Mapping[tuple[str, str], Mapping[float, TradeBucket5s]],
    multiplier_fn: Callable[[str, TimedJevProposal], float],
    *,
    breadth_by_date_minute: Mapping[tuple[str, int], BreadthSnapshot] | None = None,
    flow_exhaustion_admitted: Mapping[tuple[str, str], bool] | None = None,
    capital_usd: float = FIXED_CAPITAL_USD,
    slippage_bps_per_side: float = 2.0,
    target_extension: float = 1.5,
    max_quote_delay_s: float = 30.0,
    dedup_15m: bool = False,
    enable_ofi_gate: bool = True,
    enable_breadth_gate: bool = True,
    enable_breadth_flip_exit: bool = True,
    enable_flow_gate: bool = True,
    peer_flip_score_threshold: float | None = None,
    peer_flip_window_s: float = 1800.0,
    opp_binary_peer_exit_k: int | None = None,
    opp_binary_window_s: float = 600.0,
    session_open_ts_by_date: Mapping[str, float] | None = None,
    inference_cost_per_request_usd: float = INFERENCE_COST_PER_REQUEST_USD,
    short_borrow_annual_rate: float = SHORT_BORROW_ANNUAL_RATE,
) -> QuoteReplayResult:
    """Run strictly causal 5s quote-level displayed-depth replay across ALL eligible dates.

    Zero-receipt eligible dates are explicitly preserved as ``$0.00`` sessions in ``daily_pnl``,
    averages, paired comparisons, and drawdowns.
    """
    q_times: dict[tuple[str, str], list[float]] = {k: sorted(v.keys()) for k, v in quotes_5s.items()}
    daily_pnl: dict[str, float] = {}
    all_trades: list[QuoteTradeRecord] = []
    skip_counts: dict[str, int] = defaultdict(int)
    zero_receipt_dates: list[str] = []
    total_fees = 0.0
    total_borrow = 0.0
    unique_request_ids: set[str] = set()

    for dt in eligible_dates:
        day_all_receipts = sorted(
            all_receipts_by_date.get(dt, ()),
            key=lambda t: (t.completed_at_s, t.observed_at_s, t.proposal.symbol, t.proposal.proposal_id),
        )
        if not day_all_receipts:
            zero_receipt_dates.append(dt)
        for t in day_all_receipts:
            unique_request_ids.add(t.request_id)

        cands = sorted(
            candidate_proposals_by_date.get(dt, ()),
            key=lambda t: (t.completed_at_s, t.observed_at_s, t.proposal.symbol, t.proposal.proposal_id),
        )
        day_pnl = 0.0
        open_pos: list[dict[str, Any]] = []
        last_stop_ts: dict[str, float] = {}
        last_dedup_ts: dict[tuple[str, int, str], float] = {}
        halt = False
        open_ts_dt = session_open_ts_by_date.get(dt) if session_open_ts_by_date is not None else None

        for t_cand in cands:
            p = t_cand.proposal
            comp_ts = t_cand.completed_at_s

            # Settle closed positions strictly before comp_ts
            still_open: list[dict[str, Any]] = []
            for pos in open_pos:
                if pos["exit_ts"] <= comp_ts:
                    day_pnl += pos["pnl_usd"]
                    if pos["is_stop"]:
                        last_stop_ts[pos["symbol"]] = pos["exit_ts"]
                    if day_pnl <= -0.04 * capital_usd:
                        halt = True
                else:
                    still_open.append(pos)
            open_pos = still_open
            if halt:
                skip_counts["DAILY_HALT"] += 1
                continue

            if dedup_15m:
                dkey = (p.symbol, p.direction, t_cand.model_version)
                if dkey in last_dedup_ts and comp_ts - last_dedup_ts[dkey] < 900.0:
                    skip_counts["DEDUP_15M"] += 1
                    continue
                last_dedup_ts[dkey] = comp_ts

            if p.symbol in last_stop_ts and comp_ts - last_stop_ts[p.symbol] < 900.0:
                skip_counts["POST_STOP_COOLDOWN"] += 1
                continue
            if any(pos["symbol"] == p.symbol for pos in open_pos):
                skip_counts["SYMBOL_OPEN"] += 1
                continue
            if len(open_pos) >= 4:
                skip_counts["MAX_SLOTS"] += 1
                continue
            if sum(1 for pos in open_pos if pos["cluster"] == p.cluster and pos["direction"] == p.direction) >= 2:
                skip_counts["CLUSTER_CAP"] += 1
                continue

            if enable_breadth_gate and breadth_by_date_minute is not None:
                bs = breadth_by_date_minute.get((dt, p.entry_minute - 1))
                abps = bs.aligned_bps(p.direction) if bs is not None else None
                if abps is None or abps < 3000:
                    skip_counts["BREADTH_VETO"] += 1
                    continue

            if (
                enable_flow_gate
                and flow_exhaustion_admitted is not None
                and not flow_exhaustion_admitted.get((dt, p.proposal_id), False)
            ):
                skip_counts["FLOW_VETO"] += 1
                continue

            if enable_ofi_gate:
                sym_qt = q_times.get((dt, p.symbol))
                if sym_qt and not _ofi_admitted_5s(
                    sym_qt, quotes_5s[(dt, p.symbol)], trades_5s.get((dt, p.symbol), {}), p.direction, comp_ts
                ):
                    skip_counts["HFT_OFI_VETO"] += 1
                    continue

            mult = float(multiplier_fn(dt, t_cand))
            if mult <= 0.0:
                skip_counts["MULT_ZERO"] += 1
                continue

            sym_qt = q_times.get((dt, p.symbol))
            if not sym_qt:
                skip_counts["NO_QUOTES"] += 1
                continue
            # Strictly post-decision quote clock
            qi = bisect.bisect_left(sym_qt, comp_ts)
            if qi >= len(sym_qt) or (sym_qt[qi] - comp_ts) > max_quote_delay_s:
                skip_counts["STALE_OR_MISSING_QUOTE"] += 1
                continue
            entry_qts = sym_qt[qi]
            qb = quotes_5s[(dt, p.symbol)][entry_qts]
            if qb.first_bid <= 0.0 or qb.first_ask <= 0.0 or qb.first_ask < qb.first_bid:
                skip_counts["INVALID_QUOTE"] += 1
                continue

            disp_shares = int(qb.last_ask_sz if p.direction > 0 else qb.last_bid_sz)
            if disp_shares <= 0:
                skip_counts["NO_DISPLAYED_DEPTH"] += 1
                continue

            touch_px = qb.first_ask if p.direction > 0 else qb.first_bid
            fill_px = touch_px * (1.0 + p.direction * slippage_bps_per_side * 1e-4)
            stop_dist = abs(p.entry_proxy_usd - p.stop_price_usd)
            tgt_dist = abs(p.target_price_usd - p.entry_proxy_usd) * target_extension
            if stop_dist <= 0.0 or tgt_dist <= 0.0:
                skip_counts["BAD_BRACKET"] += 1
                continue

            eff_stop_bps = max(15.0, stop_dist / fill_px * 1e4)
            used_risk = sum(pos["risk_usd"] for pos in open_pos)
            rem_risk = max(0.0, capital_usd * 0.0375 - used_risk)
            risk_usd = min(capital_usd * 0.01 * mult, rem_risk)
            if risk_usd <= 0.0:
                skip_counts["OPEN_RISK_CAP"] += 1
                continue

            raw_shares = int(risk_usd / (fill_px * eff_stop_bps * 1e-4))
            used_gross = sum(pos["notional_usd"] for pos in open_pos)
            used_net = sum(pos["direction"] * pos["notional_usd"] for pos in open_pos)
            used_bp = sum(pos["notional_usd"] * (1.5 if pos["direction"] < 0 else 1.0) for pos in open_pos)
            bp_mult = 1.5 if p.direction < 0 else 1.0
            # Net weight cap: |used_net + dir * notional| <= 1.667 * capital
            max_net_add = (
                max(0.0, 1.667 * capital_usd - used_net)
                if p.direction > 0
                else max(0.0, 1.667 * capital_usd + used_net)
            )
            max_notional = min(
                1.5 * capital_usd,
                max(0.0, 2.5 * capital_usd - used_gross),
                max_net_add,
                max(0.0, (4.0 * capital_usd - used_bp) / bp_mult),
            )
            cap_shares = int(max_notional / fill_px)
            shares = min(raw_shares, cap_shares, disp_shares)
            if shares <= 0:
                skip_counts["CAP_OR_DEPTH_ZERO"] += 1
                continue

            s_lvl = fill_px - p.direction * stop_dist
            t_lvl = fill_px + p.direction * tgt_dist
            eod_ts = sym_qt[-1] - 300.0
            exit_px = (
                quotes_5s[(dt, p.symbol)][sym_qt[-1]].last_bid
                if p.direction > 0
                else quotes_5s[(dt, p.symbol)][sym_qt[-1]].last_ask
            )
            exit_ts = sym_qt[-1]
            exit_reason = "EOD"
            is_stop = False

            # Precompute optional strictly post-entry peer-flip exit timestamp
            flip_ts: float | None = None
            if peer_flip_score_threshold is not None:
                for idx_e, ev in enumerate(day_all_receipts):
                    if ev.completed_at_s <= entry_qts:
                        continue
                    if ev.proposal.cluster != p.cluster or ev.proposal.symbol == p.symbol:
                        continue
                    c_any: dict[str, TimedJevProposal] = {}
                    for jj in range(idx_e, -1, -1):
                        pj = day_all_receipts[jj]
                        if ev.completed_at_s - pj.completed_at_s > peer_flip_window_s:
                            break
                        if pj.proposal.symbol == p.symbol or pj.proposal.cluster != p.cluster:
                            continue
                        if pj.proposal.symbol not in c_any:
                            c_any[pj.proposal.symbol] = pj
                    score = sum(
                        (1.0 if pj.proposal.direction == p.direction else -1.0) * (pj.proposal.setup_noul - 0.50)
                        for pj in c_any.values()
                    )
                    if score <= peer_flip_score_threshold:
                        flip_ts = ev.completed_at_s
                        break
            elif opp_binary_peer_exit_k is not None:
                opp_evs: list[TimedJevProposal] = []
                for ev in day_all_receipts:
                    if ev.completed_at_s <= entry_qts or ev.proposal.symbol == p.symbol:
                        continue
                    if ev.proposal.direction == -p.direction and ev.proposal.passes_v53_confirmation(0.70):
                        opp_evs.append(ev)
                        recent_syms = {
                            oe.proposal.symbol
                            for oe in opp_evs
                            if ev.completed_at_s - oe.completed_at_s <= opp_binary_window_s
                        }
                        if len(recent_syms) >= opp_binary_peer_exit_k:
                            flip_ts = ev.completed_at_s
                            break

            for k in range(qi + 1, len(sym_qt)):
                kts = sym_qt[k]
                kq = quotes_5s[(dt, p.symbol)][kts]
                if kts >= eod_ts:
                    exit_px = kq.first_bid if p.direction > 0 else kq.first_ask
                    exit_ts = kts
                    exit_reason = "EOD"
                    break
                if flip_ts is not None and kts >= flip_ts:
                    exit_px = kq.first_bid if p.direction > 0 else kq.first_ask
                    exit_ts = kts
                    exit_reason = "PEER_FLIP"
                    break
                if enable_breadth_flip_exit and breadth_by_date_minute is not None and open_ts_dt is not None:
                    cur_min = int((kts - open_ts_dt) // 60.0)
                    if cur_min >= p.entry_minute:
                        bs_cur = breadth_by_date_minute.get((dt, cur_min - 1))
                        abps_cur = bs_cur.aligned_bps(p.direction) if bs_cur is not None else None
                        if abps_cur is not None and abps_cur < 2500:
                            exit_px = kq.first_bid if p.direction > 0 else kq.first_ask
                            exit_ts = kts
                            exit_reason = "BREADTH_FLIP"
                            break
                if p.direction > 0:
                    if kq.first_bid <= s_lvl or kq.last_bid <= s_lvl:
                        exit_px = min(s_lvl, kq.first_bid if kq.first_bid <= s_lvl else kq.last_bid)
                        exit_ts = kts
                        exit_reason = "STOP"
                        is_stop = True
                        break
                    if kq.first_bid >= t_lvl or kq.last_bid >= t_lvl:
                        exit_px = t_lvl
                        exit_ts = kts
                        exit_reason = "TGT"
                        break
                else:
                    if kq.first_ask >= s_lvl or kq.last_ask >= s_lvl:
                        exit_px = max(s_lvl, kq.first_ask if kq.first_ask >= s_lvl else kq.last_ask)
                        exit_ts = kts
                        exit_reason = "STOP"
                        is_stop = True
                        break
                    if kq.first_ask <= t_lvl or kq.last_ask <= t_lvl:
                        exit_px = t_lvl
                        exit_ts = kts
                        exit_reason = "TGT"
                        break

            if exit_reason != "TGT":
                exit_px = exit_px * (1.0 - p.direction * slippage_bps_per_side * 1e-4)

            gross_usd = p.direction * (exit_px - fill_px) * shares
            entry_notional = fill_px * shares
            exit_notional = exit_px * shares
            fees_usd = calculate_effective_regulatory_fees(shares, entry_notional, exit_notional, p.direction, dt)
            hold_frac_day = max(0.0, (exit_ts - entry_qts) / 23_400.0)
            borrow_usd = (
                (entry_notional * (short_borrow_annual_rate / 252.0) * hold_frac_day) if p.direction < 0 else 0.0
            )
            net_usd = gross_usd - fees_usd - borrow_usd
            total_fees += fees_usd
            total_borrow += borrow_usd

            open_pos.append(
                {
                    "symbol": p.symbol,
                    "cluster": p.cluster,
                    "direction": p.direction,
                    "notional_usd": entry_notional,
                    "risk_usd": shares * fill_px * eff_stop_bps * 1e-4,
                    "exit_ts": exit_ts,
                    "pnl_usd": net_usd,
                    "is_stop": is_stop,
                }
            )
            all_trades.append(
                QuoteTradeRecord(
                    session_date=dt,
                    symbol=p.symbol,
                    cluster=p.cluster,
                    direction=p.direction,
                    shares=shares,
                    fill_ts_s=entry_qts,
                    exit_ts_s=exit_ts,
                    fill_price_usd=fill_px,
                    exit_price_usd=exit_px,
                    notional_usd=entry_notional,
                    risk_usd=shares * fill_px * eff_stop_bps * 1e-4,
                    gross_pnl_usd=gross_usd,
                    fees_usd=fees_usd,
                    borrow_cost_usd=borrow_usd,
                    net_pnl_usd=net_usd,
                    exit_reason=exit_reason,
                    is_stop=is_stop,
                )
            )

        for pos in open_pos:
            day_pnl += pos["pnl_usd"]
        daily_pnl[dt] = float(day_pnl)

    metrics = _daily_metrics(eligible_dates, daily_pnl)
    win_rate = float(np.mean([tr.net_pnl_usd > 0.0 for tr in all_trades])) if all_trades else 0.0
    total_inf = float(len(unique_request_ids) * inference_cost_per_request_usd)
    return QuoteReplayResult(
        dates=tuple(eligible_dates),
        daily_pnl=daily_pnl,
        trades=tuple(all_trades),
        total_inference_cost_usd=total_inf,
        total_borrow_cost_usd=float(total_borrow),
        total_fees_usd=float(total_fees),
        skip_counts=dict(skip_counts),
        mean_daily_usd=metrics["meanDailyUsd"],
        sharpe=metrics["sharpe"],
        max_drawdown_usd=metrics["maxDrawdownUsd"],
        win_rate=win_rate,
        zero_receipt_dates=tuple(zero_receipt_dates),
    )


def determine_verdict(
    *,
    panel_a_best_ci95_low_usd: float,
    panel_b_best_ci95_low_usd: float,
    panel_a_5bp_mean_usd: float,
    panel_b_5bp_mean_usd: float,
    brier_improved: bool,
    loso_min_usd: float,
    cscv_pbo: float,
) -> str:
    """Fail-closed promotion gate requiring independent positive lift on BOTH panels."""
    if (
        panel_a_best_ci95_low_usd > 0.0
        and panel_b_best_ci95_low_usd > 0.0
        and panel_a_5bp_mean_usd > 0.0
        and panel_b_5bp_mean_usd > 0.0
        and brier_improved
        and loso_min_usd > 0.0
        and cscv_pbo < 0.50
    ):
        return "PROMOTE_READY"
    return "NO_PROMOTION"


def _load_raw_receipt_timestamps(receipts_path: Path) -> dict[str, tuple[float, float, str, str]]:
    out: dict[str, tuple[float, float, str, str]] = {}
    with gzip.open(receipts_path, "rt", encoding="utf-8") as fh:
        for row in csv.DictReader(fh, delimiter="\t"):
            raw_props = row.get("proposals_json") or ""
            if not raw_props or raw_props in ("[]", "null"):
                continue
            obs_s = _parse_utc_seconds(row["observed_at"])
            comp_raw = row.get("jev_completed_at") or ""
            comp_s = _parse_utc_seconds(comp_raw) if comp_raw else obs_s
            req_id = row["request_id"]
            model = row.get("jev_model") or ""
            for p in json.loads(raw_props):
                pid = p.get("proposalId")
                if pid:
                    out[pid] = (obs_s, comp_s, req_id, model)
    return out


def _load_hft_5s_tables(
    hft_vault: Path,
) -> tuple[
    list[str],
    dict[tuple[str, str], dict[float, QuoteBucket5s]],
    dict[tuple[str, str], dict[float, TradeBucket5s]],
    dict[str, float],
]:
    quotes: dict[tuple[str, str], dict[float, QuoteBucket5s]] = defaultdict(dict)
    trades: dict[tuple[str, str], dict[float, TradeBucket5s]] = defaultdict(dict)
    dates_set: set[str] = set()
    open_ts_by_date: dict[str, float] = {}

    q_path = hft_vault / "hft_5s_quotes_ofi_20261111_20261218.tsv.gz"
    with gzip.open(q_path, "rt", encoding="utf-8") as fh:
        for row in csv.DictReader(fh, delimiter="\t"):
            sym = row["symbol"]
            if sym not in V54_CANDIDATE_SYMBOLS:
                continue
            ts_str = row["bucket_5s_utc"]
            dt = ts_str[:10]
            dates_set.add(dt)
            ts = _parse_utc_seconds(ts_str)
            quotes[(dt, sym)][ts] = QuoteBucket5s(
                bucket_ts_s=ts,
                first_bid=float(row["first_bid"]),
                first_ask=float(row["first_ask"]),
                last_bid=float(row["last_bid"]),
                last_ask=float(row["last_ask"]),
                last_bid_sz=float(row["last_bid_sz"]),
                last_ask_sz=float(row["last_ask_sz"]),
                med_spread_bps=float(row["med_spread_bps"]),
                cks_ofi_5s=float(row["cks_ofi_5s"]),
            )
            if dt not in open_ts_by_date or ts < open_ts_by_date[dt]:
                open_ts_by_date[dt] = ts

    t_path = hft_vault / "hft_5s_trades_20261111_20261218.tsv.gz"
    with gzip.open(t_path, "rt", encoding="utf-8") as fh:
        for row in csv.DictReader(fh, delimiter="\t"):
            sym = row["symbol"]
            if sym not in V54_CANDIDATE_SYMBOLS:
                continue
            ts_str = row["bucket_5s_utc"]
            dt = ts_str[:10]
            ts = _parse_utc_seconds(ts_str)
            trades[(dt, sym)][ts] = TradeBucket5s(
                bucket_ts_s=ts,
                volume=float(row["volume"]),
                uptick_vol=float(row["uptick_vol"]),
                downtick_vol=float(row["downtick_vol"]),
            )

    return sorted(dates_set), quotes, trades, open_ts_by_date


def _verify_vault_integrity(compound_vault: Path, hft_vault: Path) -> dict[str, str]:
    checks = {
        "compoundManifestSha256": (compound_vault / "MANIFEST.json", EXPECTED_COMPOUND_MANIFEST_SHA256),
        "wave7LedgerSha256": (compound_vault / "wave7-compounding-ledger.json", EXPECTED_WAVE7_LEDGER_SHA256),
        "hftManifestSha256": (hft_vault / "MANIFEST.json", EXPECTED_HFT_MANIFEST_SHA256),
    }
    verified: dict[str, str] = {}
    for key, (path, expected) in checks.items():
        actual = _sha256_file(path)
        if actual != expected:
            raise RuntimeError(f"Vault digest mismatch for {path}: expected {expected}, got {actual}")
        verified[key] = actual
    return verified


def run_study(
    compound_vault: Path,
    hft_vault: Path,
    *,
    n_permutations: int = 200,
    n_bootstrap: int = 5000,
) -> dict[str, Any]:
    """Execute the complete reproducible cross-sectional Jev answer evaluation."""
    vault_digests = _verify_vault_integrity(compound_vault, hft_vault)

    rth_bars, pre_bars, prev_rth_close, qqq_cum_vwap = load_iex_bars(
        compound_vault / "live-ch" / "iex_1m_bars_20260824_20261218.tsv.gz"
    )
    all_props = load_jev_receipts(
        compound_vault / "live-pg" / "jev_completed_receipts.tsv.gz",
        rth_bars,
        pre_bars,
        prev_rth_close,
        qqq_cum_vwap,
    )
    receipt_dates = sorted(d for d, ps in all_props.items() if ps)
    v54_props = filter_v54_proposals(all_props, receipt_dates)
    v53_props = {d: [p for p in all_props[d] if p.passes_v53_confirmation(0.70)] for d in receipt_dates}
    close_mins = resolve_session_close_minutes(receipt_dates)
    breadth_map = precompute_causal_breadth(rth_bars, receipt_dates)
    flow_map = precompute_flow_exhaustion(all_props, rth_bars, receipt_dates)

    raw_ts = _load_raw_receipt_timestamps(compound_vault / "live-pg" / "jev_completed_receipts.tsv.gz")
    timed_all: dict[str, list[TimedJevProposal]] = {}
    timed_v54: dict[str, list[TimedJevProposal]] = {}
    for d in receipt_dates:
        v54_ids = {p.proposal_id for p in v54_props[d]}
        d_all: list[TimedJevProposal] = []
        d_v54: list[TimedJevProposal] = []
        for p in all_props[d]:
            obs_s, comp_s, req_id, model = raw_ts[p.proposal_id]
            tp = TimedJevProposal(
                proposal=p, observed_at_s=obs_s, completed_at_s=comp_s, request_id=req_id, model_version=model
            )
            d_all.append(tp)
            if p.proposal_id in v54_ids:
                d_v54.append(tp)
        timed_all[d] = d_all
        timed_v54[d] = d_v54

    # 1. Causality self-test (midpoint cutoff per date)
    cutoffs = {d: float(np.median([t.completed_at_s for t in timed_all[d]])) for d in receipt_dates if timed_all[d]}
    causality_ok = verify_future_mutation_invariance(timed_all, cutoffs, window_seconds=1800.0)
    if not causality_ok:
        raise RuntimeError("Future-mutation invariance check FAILED")

    feats_w15 = extract_cross_sectional_jev_features(timed_all, window_seconds=900.0)
    feats_w30 = extract_cross_sectional_jev_features(timed_all, window_seconds=1800.0)

    # 2. Econometric disentanglement & permutation placebo across all 35 receipt dates
    cfg_diag = CompoundReplayConfig(
        starting_equity_usd=FIXED_CAPITAL_USD,
        slippage_bps_per_side=2.0,
        target_extension_multiplier=1.5,
        exit_mode="unchoked_session",
        enable_flow_exhaustion_gate=False,
        enable_breadth_gate=False,
        enable_breadth_flip_exit=False,
    )
    row_pairs_w30: list[tuple[str, DisentanglementRow]] = []
    row_pairs_w15: list[tuple[str, DisentanglementRow]] = []
    for d in receipt_dates:
        v54_ids = {p.proposal_id for p in v54_props[d]}
        cmin = close_mins.get(d, 390)
        for p in v53_props[d]:
            out, _ = simulate_compound_outcome(
                p,
                rth_bars.get((p.symbol, d)),
                cfg_diag,
                breadth_by_date_minute=breadth_map,
                session_close_minute=cmin,
            )
            if out is None:
                continue
            bs = breadth_map.get((d, p.entry_minute - 1))
            abps = bs.aligned_bps(p.direction) if bs is not None else None
            brd = (abps / 10_000.0) if abps is not None else 0.5
            flw = bool(flow_map.get((d, p.proposal_id), False))
            em1 = p.entry_minute - 1
            cl_ret15 = p.direction * _loo_cluster_return_bps(rth_bars, p.symbol, p.cluster, d, em1, 15)
            q_ret15 = p.direction * (_past_close_return_bps(rth_bars, "QQQ", d, em1, 15) or 0.0)
            o_ret15 = p.direction * (_past_close_return_bps(rth_bars, p.symbol, d, em1, 15) or 0.0)
            f30 = feats_w30[p.proposal_id]
            f15 = feats_w15[p.proposal_id]
            base_kw = {
                "session_date": d,
                "direction": p.direction,
                "v54_struct": p.proposal_id in v54_ids,
                "passes_bf": (brd >= 0.30 and flw),
                "return_bps": float(out.return_bps),
                "breadth": brd,
                "qqq_align_bps": p.qqq_align_bps,
                "dir_gap_bps": p.dir_gap_bps,
                "p_min2": p.p_min2,
                "decision_minute": p.decision_minute,
                "loo_cluster_ret15_bps": cl_ret15,
                "qqq_ret15_bps": q_ret15,
                "own_ret15_bps": o_ret15,
            }
            row_pairs_w30.append(
                (
                    p.proposal_id,
                    DisentanglementRow(
                        cluster_score_sum=f30.cluster_score_sum,
                        cluster_eval_net=float(f30.cluster_eval_net),
                        **base_kw,
                    ),
                )
            )
            row_pairs_w15.append(
                (
                    p.proposal_id,
                    DisentanglementRow(
                        cluster_score_sum=f15.cluster_score_sum,
                        cluster_eval_net=float(f15.cluster_eval_net),
                        **base_kw,
                    ),
                )
            )

    rows_w30 = [r for _, r in row_pairs_w30]
    rows_w15 = [r for _, r in row_pairs_w15]
    cohorts_w30 = {
        "ALL_V53_35d": evaluate_disentanglement_rows(rows_w30),
        "V54_STRUCT_35d": evaluate_disentanglement_rows([r for r in rows_w30 if r.v54_struct]),
        "V54_BF_35d": evaluate_disentanglement_rows([r for r in rows_w30 if r.v54_struct and r.passes_bf]),
        "EARLY_18d": evaluate_disentanglement_rows([r for r in rows_w30 if r.session_date <= "2026-11-18"]),
        "LATE_17d": evaluate_disentanglement_rows([r for r in rows_w30 if r.session_date >= "2026-11-19"]),
        "LONG_V53": evaluate_disentanglement_rows([r for r in rows_w30 if r.direction > 0]),
        "SHORT_V53": evaluate_disentanglement_rows([r for r in rows_w30 if r.direction < 0]),
    }
    cohorts_w15 = {
        "ALL_V53_35d": evaluate_disentanglement_rows(rows_w15),
        "V54_BF_35d": evaluate_disentanglement_rows([r for r in rows_w15 if r.v54_struct and r.passes_bf]),
    }
    placebo_all = run_shuffled_answer_placebo(
        timed_all, row_pairs_w30, window_seconds=1800.0, n_permutations=n_permutations, seed=42
    )
    placebo_bf = run_shuffled_answer_placebo(
        timed_all,
        [(pid, r) for pid, r in row_pairs_w30 if r.v54_struct and r.passes_bf],
        window_seconds=1800.0,
        n_permutations=n_permutations,
        seed=42,
    )

    # Side-suppressor breakdown on V54_BF_35d
    bf_rows = [r for r in rows_w30 if r.v54_struct and r.passes_bf]
    suppressor: dict[str, Any] = {}
    for side_val, label in ((1, "LONG"), (-1, "SHORT")):
        sub = [r for r in bf_rows if r.direction == side_val]
        neg_frac = float(np.mean([r.cluster_score_sum < -1e-9 for r in sub])) if sub else 0.0
        suppressor[label] = {
            "n": len(sub),
            "meanReturnBps": float(np.mean([r.return_bps for r in sub])) if sub else 0.0,
            "fracClusterScoreNeg": neg_frac,
            "meanRetWhenNeg": float(np.mean([r.return_bps for r in sub if r.cluster_score_sum < -1e-9]))
            if any(r.cluster_score_sum < -1e-9 for r in sub)
            else 0.0,
            "meanRetWhenPos": float(np.mean([r.return_bps for r in sub if r.cluster_score_sum > 1e-9]))
            if any(r.cluster_score_sum > 1e-9 for r in sub)
            else 0.0,
        }

    # 3. Panel A — Canonical 30-date walk-forward OOS portfolio replay ($93,005.28, V7_2.5X_CAPPED)
    wf = fit_walk_forward_models(all_props, rth_bars, receipt_dates, feature_set="cal_only", warmup_sessions=5)
    oos_dates = sorted(wf.models_by_date.keys())

    def make_v7_cfg(slip_bps: float, *, enable_breadth: bool = True) -> CompoundReplayConfig:
        return CompoundReplayConfig(
            starting_equity_usd=FIXED_CAPITAL_USD,
            slippage_bps_per_side=slip_bps,
            target_extension_multiplier=1.5,
            exit_mode="unchoked_session",
            max_concurrent_positions=4,
            max_gross_weight=2.5,
            max_net_weight=1.667,
            max_position_weight=1.5,
            max_open_risk_bps=375.0,
            max_same_dir_per_cluster=2,
            risk_budget_bps=100.0,
            hard_halt_drawdown_bps=400.0,
            enable_flow_exhaustion_gate=True,
            enable_breadth_gate=enable_breadth,
            enable_breadth_flip_exit=enable_breadth,
            buying_power_multiplier=4.0,
        )

    canonical_base_mult = _make_model_multiplier(wf.models_by_date)

    def eval_panel_a_arm(
        name: str,
        props_map: Mapping[str, Sequence[JevProposalRecord]],
        mult_fn: Callable[[str, JevProposalRecord], float],
        *,
        enable_breadth: bool = True,
        ctrl_daily: list[float] | None = None,
    ) -> tuple[dict[str, Any], list[float]]:
        cost_stress: dict[str, float] = {}
        res2 = None
        for bps in (2.0, 3.0, 5.0):
            cfg = make_v7_cfg(bps, enable_breadth=enable_breadth)
            res = replay_compound_portfolio(
                props_map,
                oos_dates,
                rth_bars,
                mult_fn,
                cfg,
                flow_exhaustion_admitted=flow_map,
                breadth_by_date_minute=breadth_map,
                session_close_minutes_by_date=close_mins,
            )
            cost_stress[str(int(bps))] = float(res.replay.mean_daily_pnl_usd)
            if bps == 2.0:
                res2 = res
        assert res2 is not None
        rp = res2.replay
        daily_vec = [float(rp.daily_pnl.get(d, 0.0)) for d in oos_dates]
        top_sym, top_share = _top_symbol_share(rp.trades)
        summary: dict[str, Any] = {
            "arm": name,
            "dates": len(oos_dates),
            "meanDailyUsd2bp": float(rp.mean_daily_pnl_usd),
            "sharpe2bp": float(rp.sharpe),
            "maxDrawdownUsd2bp": float(rp.max_drawdown_usd),
            "tradeCount": int(rp.trade_count),
            "winRate": float(rp.win_rate),
            "topSymbol": top_sym,
            "topSymbolShare": top_share,
            "losoMinDailyUsd": _loso_min_daily_usd(oos_dates, rp.trades),
            "costStressDailyUsd": cost_stress,
        }
        if ctrl_daily is not None:
            boot = run_block_bootstrap(daily_vec, ctrl_daily, n_draws=n_bootstrap, seed=42)
            summary["deltaDailyUsd"] = float(boot["meanDeltaDailyUsd"])
            summary["pairedT"] = _paired_t_stat(daily_vec, ctrl_daily)
            summary["ci95LowUsd"] = float(boot["ci95LowUsd"])
            summary["ci95HighUsd"] = float(boot["ci95HighUsd"])
            summary["pPositive"] = float(boot["pPositive"])
        return summary, daily_vec

    panel_a_arms: list[dict[str, Any]] = []
    panel_a_daily: dict[str, list[float]] = {}

    base_a, base_a_daily = eval_panel_a_arm("BASE_V55_V7", v54_props, canonical_base_mult)
    panel_a_arms.append(base_a)
    panel_a_daily["BASE_V55_V7"] = base_a_daily

    a_specs: list[
        tuple[str, Mapping[str, Sequence[JevProposalRecord]], Callable[[str, JevProposalRecord], float], bool]
    ] = [
        (
            "VETO_CSCORE_NEG15",
            v54_props,
            lambda d, p: 0.0 if feats_w30[p.proposal_id].cluster_score_sum < -0.15 else canonical_base_mult(d, p),
            True,
        ),
        (
            "VETO_CSCORE_NEG00",
            v54_props,
            lambda d, p: 0.0 if feats_w30[p.proposal_id].cluster_score_sum < -1e-9 else canonical_base_mult(d, p),
            True,
        ),
        (
            "SIZE_CSCORE_W30",
            v54_props,
            lambda d, p: min(
                1.5,
                canonical_base_mult(d, p) * max(0.25, min(1.5, 1.0 + 1.5 * feats_w30[p.proposal_id].cluster_score_sum)),
            ),
            True,
        ),
        (
            "LEADER_ONLY_W30",
            v54_props,
            lambda d, p: canonical_base_mult(d, p) if feats_w30[p.proposal_id].is_cluster_leader else 0.0,
            True,
        ),
        (
            "EXPAND_ALL_V53_CSCORE_GE0",
            v53_props,
            lambda d, p: canonical_base_mult(d, p) if feats_w30[p.proposal_id].cluster_score_sum >= -1e-9 else 0.0,
            True,
        ),
        (
            "REPLACE_BREADTH_CSCORE_GE0",
            v54_props,
            lambda d, p: canonical_base_mult(d, p) if feats_w30[p.proposal_id].cluster_score_sum >= -1e-9 else 0.0,
            False,
        ),
    ]
    for arm_name, pmap, mfn, use_brd in a_specs:
        summ, dvec = eval_panel_a_arm(arm_name, pmap, mfn, enable_breadth=use_brd, ctrl_daily=base_a_daily)
        panel_a_arms.append(summ)
        panel_a_daily[arm_name] = dvec

    cscv_panel_a = compute_cscv_pbo(
        {k: panel_a_daily[k] for k in ("BASE_V55_V7", "VETO_CSCORE_NEG15", "VETO_CSCORE_NEG00", "SIZE_CSCORE_W30")},
        groups=6,
    )

    # Walk-forward meta-labeler arms comparing cal_only vs cross-sectional features vs bare side
    labeled_by_dt: dict[str, list[tuple[JevProposalRecord, float, list[float]]]] = defaultdict(list)
    for d in receipt_dates:
        cmin = close_mins.get(d, 390)
        for p in v53_props[d]:
            out, _ = simulate_compound_outcome(
                p, rth_bars.get((p.symbol, d)), cfg_diag, breadth_by_date_minute=breadth_map, session_close_minute=cmin
            )
            if out is None:
                continue
            f30 = feats_w30[p.proposal_id]
            rr = max(0.1, min(5.0, p.raw_rr))
            labeled_by_dt[d].append(
                (
                    p,
                    1.0 if out.return_bps > 0.0 else 0.0,
                    [
                        math.log(rr),
                        p.p_min2,
                        f30.cluster_score_sum,
                        f30.same_side_cluster_mean_excess,
                        f30.opp_side_cluster_mean_excess,
                        float(p.direction),
                    ],
                )
            )

    ml_specs = [
        ("M0_cal_only", [0, 1]),
        ("M1_cal_plus_cscore", [0, 1, 2]),
        ("M2_cal_plus_same_opp", [0, 1, 3, 4]),
        ("M_side_only", [0, 1, 5]),
        ("M2_plus_side", [0, 1, 3, 4, 5]),
    ]
    meta_arms: list[dict[str, Any]] = []
    m0_daily: list[float] | None = None
    m0_brier = 0.0
    for mname, cidx in ml_specs:
        models_dt: dict[str, tuple[np.ndarray, np.ndarray, np.ndarray]] = {}
        briers: list[float] = []
        for dt in oos_dates:
            tr = [item for d2 in receipt_dates if d2 < dt for item in labeled_by_dt[d2]]
            x_tr = np.array([[item[2][k] for k in cidx] for item in tr], dtype=float)
            y_tr = np.array([item[1] for item in tr], dtype=float)
            mod = _fit_l2_logreg(x_tr, y_tr, c_reg=0.05)
            models_dt[dt] = mod
            for item in labeled_by_dt[dt]:
                pr = _predict_l2_logreg(mod, np.array([item[2][k] for k in cidx], dtype=float))
                briers.append((pr - item[1]) ** 2)

        def _make_ml_mult(
            md: Mapping[str, tuple[np.ndarray, np.ndarray, np.ndarray]] = models_dt,
            ci: list[int] = cidx,
        ) -> Callable[[str, JevProposalRecord], float]:
            def _fn(session_dt: str, p: JevProposalRecord) -> float:
                mod = md.get(session_dt)
                if mod is None:
                    return 0.0
                f30 = feats_w30[p.proposal_id]
                full = [
                    math.log(max(0.1, min(5.0, p.raw_rr))),
                    p.p_min2,
                    f30.cluster_score_sum,
                    f30.same_side_cluster_mean_excess,
                    f30.opp_side_cluster_mean_excess,
                    float(p.direction),
                ]
                pr = _predict_l2_logreg(mod, np.array([full[k] for k in ci], dtype=float))
                ev = pr * min(2.0, p.raw_rr * 1.5) - (1.0 - pr) - 4.0 / max(15.0, p.stop_bps)
                return 0.0 if ev <= 0.0 else min(1.5, 3.0 * ev)

            return _fn

        summ, dvec = eval_panel_a_arm(mname, v54_props, _make_ml_mult(), ctrl_daily=m0_daily)
        brier_val = float(np.mean(briers))
        summ["oosBrier"] = brier_val
        if m0_daily is None:
            m0_daily = dvec
            m0_brier = brier_val
            summ["brierDeltaVsM0"] = 0.0
        else:
            summ["brierDeltaVsM0"] = float(brier_val - m0_brier)
        meta_arms.append(summ)

    # 4. Panel B — Strict 23-date 5s quote-level displayed-depth replay ($93,005.28)
    hft_dates, quotes_5s, trades_5s, open_ts_by_date = _load_hft_5s_tables(hft_vault)
    hft_breadth = precompute_causal_breadth(rth_bars, hft_dates)
    hft_v54 = {d: timed_v54.get(d, ()) for d in hft_dates}
    hft_all = {d: timed_all.get(d, ()) for d in hft_dates}

    def _base_q_mult(dt: str, t_prop: TimedJevProposal) -> float:
        return canonical_base_mult(dt, t_prop.proposal)

    def eval_panel_b_arm(
        name: str,
        mult_fn: Callable[[str, TimedJevProposal], float],
        *,
        dedup_15m: bool = False,
        peer_flip_score_threshold: float | None = None,
        opp_binary_peer_exit_k: int | None = None,
        ctrl_daily: list[float] | None = None,
    ) -> tuple[dict[str, Any], list[float]]:
        cost_stress: dict[str, float] = {}
        r2: QuoteReplayResult | None = None
        for bps in (2.0, 3.0, 5.0):
            rr = run_quote_level_replay(
                hft_dates,
                hft_v54,
                hft_all,
                quotes_5s,
                trades_5s,
                mult_fn,
                breadth_by_date_minute=hft_breadth,
                flow_exhaustion_admitted=flow_map,
                capital_usd=FIXED_CAPITAL_USD,
                slippage_bps_per_side=bps,
                dedup_15m=dedup_15m,
                peer_flip_score_threshold=peer_flip_score_threshold,
                opp_binary_peer_exit_k=opp_binary_peer_exit_k,
                session_open_ts_by_date=open_ts_by_date,
            )
            cost_stress[str(int(bps))] = float(rr.mean_daily_usd)
            if bps == 2.0:
                r2 = rr
        assert r2 is not None
        dvec = [float(r2.daily_pnl[d]) for d in hft_dates]
        top_sym, top_share = _top_symbol_share(r2.trades)
        summary: dict[str, Any] = {
            "arm": name,
            "dates": len(hft_dates),
            "zeroReceiptDates": list(r2.zero_receipt_dates),
            "meanDailyUsd2bp": float(r2.mean_daily_usd),
            "sharpe2bp": float(r2.sharpe),
            "maxDrawdownUsd2bp": float(r2.max_drawdown_usd),
            "tradeCount": len(r2.trades),
            "winRate": float(r2.win_rate),
            "totalFeesUsd": float(r2.total_fees_usd),
            "totalBorrowCostUsd": float(r2.total_borrow_cost_usd),
            "totalInferenceCostUsd": float(r2.total_inference_cost_usd),
            "topSymbol": top_sym,
            "topSymbolShare": top_share,
            "losoMinDailyUsd": _loso_min_daily_usd(hft_dates, r2.trades),
            "costStressDailyUsd": cost_stress,
        }
        if ctrl_daily is not None:
            boot = run_block_bootstrap(dvec, ctrl_daily, n_draws=n_bootstrap, seed=42)
            summary["deltaDailyUsd"] = float(boot["meanDeltaDailyUsd"])
            summary["pairedT"] = _paired_t_stat(dvec, ctrl_daily)
            summary["ci95LowUsd"] = float(boot["ci95LowUsd"])
            summary["ci95HighUsd"] = float(boot["ci95HighUsd"])
            summary["pPositive"] = float(boot["pPositive"])
        return summary, dvec

    panel_b_arms: list[dict[str, Any]] = []
    base_b, base_b_daily = eval_panel_b_arm("QUOTE_BASE_23d", _base_q_mult)
    panel_b_arms.append(base_b)

    b_specs: list[tuple[str, Callable[[str, TimedJevProposal], float], bool, float | None, int | None]] = [
        ("QUOTE_DEDUP_15M", _base_q_mult, True, None, None),
        (
            "QUOTE_VETO_CSCORE_NEG15",
            lambda d, t: 0.0 if feats_w30[t.proposal.proposal_id].cluster_score_sum < -0.15 else _base_q_mult(d, t),
            False,
            None,
            None,
        ),
        (
            "QUOTE_VETO_CSCORE_NEG00",
            lambda d, t: 0.0 if feats_w30[t.proposal.proposal_id].cluster_score_sum < -1e-9 else _base_q_mult(d, t),
            False,
            None,
            None,
        ),
        (
            "QUOTE_SIZE_CSCORE_W30",
            lambda d, t: min(
                1.5,
                _base_q_mult(d, t)
                * max(0.25, min(1.5, 1.0 + 1.5 * feats_w30[t.proposal.proposal_id].cluster_score_sum)),
            ),
            False,
            None,
            None,
        ),
        ("QUOTE_PEER_FLIP_EXIT_NEG30", _base_q_mult, False, -0.30, None),
        ("QUOTE_PEER_FLIP_EXIT_NEG50", _base_q_mult, False, -0.50, None),
        ("QUOTE_OPP_BINARY_PEER_EXIT", _base_q_mult, False, None, 2),
    ]
    for bname, bmfn, d15, pf_thr, opp_k in b_specs:
        summ, _ = eval_panel_b_arm(
            bname,
            bmfn,
            dedup_15m=d15,
            peer_flip_score_threshold=pf_thr,
            opp_binary_peer_exit_k=opp_k,
            ctrl_daily=base_b_daily,
        )
        panel_b_arms.append(summ)

    # 5. Honest fail-closed verdict over cross-sectional candidate arms
    a_cands = [
        a
        for a in panel_a_arms
        if a["arm"] in ("VETO_CSCORE_NEG15", "VETO_CSCORE_NEG00", "SIZE_CSCORE_W30", "LEADER_ONLY_W30")
    ]
    b_cands = [
        b
        for b in panel_b_arms
        if b["arm"]
        in (
            "QUOTE_VETO_CSCORE_NEG15",
            "QUOTE_VETO_CSCORE_NEG00",
            "QUOTE_SIZE_CSCORE_W30",
            "QUOTE_PEER_FLIP_EXIT_NEG30",
            "QUOTE_PEER_FLIP_EXIT_NEG50",
            "QUOTE_OPP_BINARY_PEER_EXIT",
        )
    ]
    best_a = max(a_cands, key=lambda a: a.get("deltaDailyUsd", -1e9))
    best_b = max(b_cands, key=lambda b: b.get("deltaDailyUsd", -1e9))
    brier_improved = any(
        m["brierDeltaVsM0"] < 0.0 for m in meta_arms if m["arm"] in ("M1_cal_plus_cscore", "M2_cal_plus_same_opp")
    )

    verdict = determine_verdict(
        panel_a_best_ci95_low_usd=float(best_a.get("ci95LowUsd", -1.0)),
        panel_b_best_ci95_low_usd=float(best_b.get("ci95LowUsd", -1.0)),
        panel_a_5bp_mean_usd=float(best_a["costStressDailyUsd"]["5"]),
        panel_b_5bp_mean_usd=float(best_b["costStressDailyUsd"]["5"]),
        brier_improved=brier_improved,
        loso_min_usd=min(float(best_a["losoMinDailyUsd"]), float(best_b["losoMinDailyUsd"])),
        cscv_pbo=float(cscv_panel_a["pbo"]),
    )

    return {
        "schemaVersion": "bayn.cross-sectional-jev-answers-study.v1",
        "verdict": verdict,
        "fixedCapitalUsd": FIXED_CAPITAL_USD,
        "vaultDigests": vault_digests,
        "causalityFutureMutationInvariant": causality_ok,
        "sampleCounts": {
            "receiptDates": len(receipt_dates),
            "receiptDateRange": [receipt_dates[0], receipt_dates[-1]],
            "totalProposals": sum(len(all_props[d]) for d in receipt_dates),
            "v53Proposals": sum(len(v53_props[d]) for d in receipt_dates),
            "v54Proposals": sum(len(v54_props[d]) for d in receipt_dates),
            "panelAOosDates": len(oos_dates),
            "panelAOosDateRange": [oos_dates[0], oos_dates[-1]],
            "panelBHftDates": len(hft_dates),
            "panelBHftDateRange": [hft_dates[0], hft_dates[-1]],
        },
        "econometrics": {
            "w30Cohorts": cohorts_w30,
            "w15Cohorts": cohorts_w15,
            "placeboAllV53W30": placebo_all,
            "placeboV54BfW30": placebo_bf,
            "sideSuppressorDiagnostic": suppressor,
        },
        "panelA": {
            "arms": panel_a_arms,
            "metaLabelArms": meta_arms,
            "cscvPbo": cscv_panel_a,
        },
        "panelB": {
            "arms": panel_b_arms,
        },
        "verdictInputs": {
            "bestPanelACandidate": best_a["arm"],
            "bestPanelBCandidate": best_b["arm"],
            "brierImproved": brier_improved,
        },
    }


def render_markdown_report(result: Mapping[str, Any]) -> str:
    """Render a compact, readable Markdown report from ``run_study()`` output."""
    sc = result["sampleCounts"]
    ec = result["econometrics"]
    lines = [
        "# Cross-Sectional Prediction from Actual Jev Answers",
        "",
        f"- **Verdict:** `{result['verdict']}` (shadow/research only; zero live changes)",
        f"- **Fixed capital:** `${result['fixedCapitalUsd']:,.2f}`",
        f"- **Future-mutation causality invariant:** `{result['causalityFutureMutationInvariant']}`",
        f"- **Sample:** {sc['receiptDates']} receipt dates ({sc['receiptDateRange'][0]}..{sc['receiptDateRange'][1]}), "
        f"{sc['totalProposals']} proposals -> {sc['v53Proposals']} v53 -> {sc['v54Proposals']} v54",
        "",
        "## 1. Econometric Disentanglement (CR1 Date-FE OLS, W=30m, eval-count + LOO-cluster/QQQ/own 15m controls)",
        "",
        "| Cohort | n | Dates | beta (bps) | t-stat | eval_net beta (t) |",
        "|---|---:|---:|---:|---:|---:|",
    ]
    for name, s in ec["w30Cohorts"].items():
        lines.append(
            f"| `{name}` | {s['n']} | {s['dates']} | {s['beta']:+.2f} | {s['t']:+.2f} | "
            f"{s.get('evalNetBeta', 0.0):+.2f} ({s.get('evalNetT', 0.0):+.2f}) |"
        )
    pa = ec["placeboAllV53W30"]
    pb = ec["placeboV54BfW30"]
    lines += [
        "",
        f"- **Shuffled-answer placebo (ALL_V53, {pa['nPermutations']} perms):** real `t={pa['realT']:+.2f}`, "
        f"placebo mean `{pa['placeboMeanT']:+.2f}`, p95 `{pa['placeboP95T']:+.2f}`, `emp_p={pa['empiricalP']:.3f}`",
        f"- **Shuffled-answer placebo (V54_BF, {pb['nPermutations']} perms):** real `t={pb['realT']:+.2f}`, "
        f"placebo mean `{pb['placeboMeanT']:+.2f}`, p95 `{pb['placeboP95T']:+.2f}`, `emp_p={pb['empiricalP']:.3f}`",
        "",
        "## 2. Panel A — Canonical 30d Walk-Forward OOS Portfolio (V7_2.5X_CAPPED, $93,005.28)",
        "",
        "| Arm | $/d (2bp) | Delta $/d | pair-t | 95% CI | SR | MaxDD | n | 3bp | 5bp | Top Sym | LOSO min |",
        "|---|---:|---:|---:|---|---:|---:|---:|---:|---:|---|---:|",
    ]
    for a in result["panelA"]["arms"]:
        ci = f"[{a['ci95LowUsd']:+.0f}, {a['ci95HighUsd']:+.0f}]" if "ci95LowUsd" in a else "baseline"
        dlt = f"{a['deltaDailyUsd']:+.2f}" if "deltaDailyUsd" in a else "—"
        pt = f"{a['pairedT']:+.2f}" if "pairedT" in a else "—"
        lines.append(
            f"| `{a['arm']}` | {a['meanDailyUsd2bp']:+.2f} | {dlt} | {pt} | {ci} | "
            f"{a['sharpe2bp']:+.2f} | ${a['maxDrawdownUsd2bp']:.0f} | {a['tradeCount']} | "
            f"{a['costStressDailyUsd']['3']:+.2f} | {a['costStressDailyUsd']['5']:+.2f} | "
            f"{a['topSymbol']} ({a['topSymbolShare'] * 100:.0f}%) | {a['losoMinDailyUsd']:+.2f} |"
        )
    lines += [
        "",
        f"CSCV PBO (V7 core arms, S=6): `{result['panelA']['cscvPbo']['pbo']:.4f}`",
        "",
        "### Walk-Forward Meta-Labeler Arms (OOS Brier vs M0)",
        "",
        "| Arm | $/d (2bp) | Delta $/d | pair-t | SR | MaxDD | OOS Brier | Brier Delta |",
        "|---|---:|---:|---:|---:|---:|---:|---:|",
    ]
    for m in result["panelA"]["metaLabelArms"]:
        dlt = f"{m['deltaDailyUsd']:+.2f}" if "deltaDailyUsd" in m else "—"
        pt = f"{m['pairedT']:+.2f}" if "pairedT" in m else "—"
        lines.append(
            f"| `{m['arm']}` | {m['meanDailyUsd2bp']:+.2f} | {dlt} | {pt} | {m['sharpe2bp']:+.2f} | "
            f"${m['maxDrawdownUsd2bp']:.0f} | {m['oosBrier']:.5f} | {m['brierDeltaVsM0']:+.5f} |"
        )
    lines += [
        "",
        "## 3. Panel B — Strict 23d 5s Quote-Level Displayed-Depth Replay ($93,005.28, incl. 3 zero-receipt dates)",
        "",
        "| Arm | $/d (2bp) | Delta $/d | pair-t | 95% CI | SR | MaxDD | n | 3bp | 5bp | Fees | Borrow | Inf$ |",
        "|---|---:|---:|---:|---|---:|---:|---:|---:|---:|---:|---:|---:|",
    ]
    for b in result["panelB"]["arms"]:
        ci = f"[{b['ci95LowUsd']:+.0f}, {b['ci95HighUsd']:+.0f}]" if "ci95LowUsd" in b else "baseline"
        dlt = f"{b['deltaDailyUsd']:+.2f}" if "deltaDailyUsd" in b else "—"
        pt = f"{b['pairedT']:+.2f}" if "pairedT" in b else "—"
        lines.append(
            f"| `{b['arm']}` | {b['meanDailyUsd2bp']:+.2f} | {dlt} | {pt} | {ci} | "
            f"{b['sharpe2bp']:+.2f} | ${b['maxDrawdownUsd2bp']:.0f} | {b['tradeCount']} | "
            f"{b['costStressDailyUsd']['3']:+.2f} | {b['costStressDailyUsd']['5']:+.2f} | "
            f"${b['totalFeesUsd']:.2f} | ${b['totalBorrowCostUsd']:.2f} | ${b['totalInferenceCostUsd']:.2f} |"
        )
    lines.append("")
    return "\n".join(lines)


def main(argv: Sequence[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Cross-sectional Jev answer causal evaluator & falsification")
    parser.add_argument("--compound-vault", type=Path, required=True)
    parser.add_argument("--hft-vault", type=Path, required=True)
    parser.add_argument("--output-dir", type=Path, required=True)
    parser.add_argument("--permutations", type=int, default=200)
    parser.add_argument("--bootstrap-draws", type=int, default=5000)
    args = parser.parse_args(argv)

    result = run_study(
        args.compound_vault,
        args.hft_vault,
        n_permutations=args.permutations,
        n_bootstrap=args.bootstrap_draws,
    )
    args.output_dir.mkdir(parents=True, exist_ok=True)
    (args.output_dir / "evidence.json").write_text(
        json.dumps(result, indent=2, sort_keys=True) + "\n", encoding="utf-8"
    )
    (args.output_dir / "report.md").write_text(render_markdown_report(result), encoding="utf-8")
    print(f"verdict={result['verdict']} output_dir={args.output_dir}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
