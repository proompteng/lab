"""Purged + Embargoed CPCV, PBO, DSR, multi-cost surface, and baseline attribution.

Implements:
  - Combinatorial Purged Cross-Validation (`n_groups=6`, configurable purge & embargo)
  - Probability of Backtest Overfitting (PBO) & logit OOS rank distribution
  - Exact Bailey & Lopez de Prado Deflated Sharpe Ratio (DSR)
  - Full per-side traded-notional cost surface (`2/5/10/15/25 bp`) + annualized short borrow
  - Correlation and marginal portfolio Sharpe attribution vs live `B0`/`Macro V3`/`F4`/`O1`
"""

from __future__ import annotations

import itertools
import math
import statistics
from collections.abc import Sequence
from dataclasses import dataclass
from typing import Any

import numpy as np

ANNUAL_SESSIONS = 252
EULER_GAMMA = 0.5772156649015329
DEFAULT_COST_SURFACE_BPS: tuple[int, ...] = (2, 5, 10, 15, 25)
DEFAULT_SHORT_BORROW_ANNUAL_RATE = 0.01
BASELINE_KEYS: tuple[str, ...] = ("B0", "Macro V3", "F4", "O1")
SCORING_MODE_MARGINAL = "marginal-portfolio"
SCORING_MODE_STANDALONE = "standalone-no-baselines"


@dataclass(frozen=True)
class CpcvSplit:
    """One combinatorial purged + embargoed train/test split."""

    split_id: int
    test_groups: tuple[int, ...]
    train_indices: np.ndarray
    test_indices: np.ndarray
    purged_indices: np.ndarray
    embargoed_indices: np.ndarray


@dataclass(frozen=True)
class PboResult:
    """Probability of Backtest Overfitting summary across CPCV splits."""

    pbo: float | None
    median_logit: float | None
    mean_oos_relative_rank: float | None
    mean_oos_rank_degradation: float | None
    selected_winner_train_mean_sharpe: float | None
    selected_winner_test_mean_sharpe: float | None
    split_selections: tuple[dict[str, Any], ...]


@dataclass(frozen=True)
class CostSurfaceResult:
    """Drifted portfolio simulation across per-side transaction cost bps and short borrow."""

    cost_bps: tuple[int, ...]
    short_borrow_annual_rate: float
    net_returns: np.ndarray  # shape (M, C, T)
    daily_turnover: np.ndarray  # shape (M, T), half-L1 turnover
    daily_short_notional: np.ndarray  # shape (M, T)
    realized_weights: np.ndarray | None  # shape (M, T, A) when requested
    metrics_by_cost: tuple[dict[str, dict[str, float | None]], ...]


def generate_cpcv_splits(
    n_sessions: int,
    n_groups: int = 6,
    k_test_groups: int = 2,
    purge_sessions: int = 20,
    embargo_sessions: int = 5,
) -> list[CpcvSplit]:
    """Generate Combinatorial Purged Cross-Validation splits with purge & embargo gaps."""
    if n_groups < 2 or k_test_groups < 1 or k_test_groups >= n_groups:
        raise ValueError(f"Invalid CPCV configuration: n_groups={n_groups}, k_test_groups={k_test_groups}")
    if purge_sessions < 0 or embargo_sessions < 0:
        raise ValueError("purge_sessions and embargo_sessions must be non-negative")
    if n_sessions < n_groups:
        raise ValueError(f"n_sessions ({n_sessions}) must be >= n_groups ({n_groups})")

    bounds: list[tuple[int, int]] = []
    base = n_sessions // n_groups
    rem = n_sessions % n_groups
    cursor = 0
    for g in range(n_groups):
        size = base + (1 if g < rem else 0)
        bounds.append((cursor, cursor + size))
        cursor += size

    splits: list[CpcvSplit] = []
    for split_id, test_groups in enumerate(itertools.combinations(range(n_groups), k_test_groups)):
        test_mask = np.zeros(n_sessions, dtype=bool)
        purge_mask = np.zeros(n_sessions, dtype=bool)
        embargo_mask = np.zeros(n_sessions, dtype=bool)

        merged_blocks: list[tuple[int, int]] = []
        for g in test_groups:
            start, end = bounds[g]
            if merged_blocks and merged_blocks[-1][1] == start:
                merged_blocks[-1] = (merged_blocks[-1][0], end)
            else:
                merged_blocks.append((start, end))

        for start, end in merged_blocks:
            test_mask[start:end] = True
            p_start = max(0, start - purge_sessions)
            if p_start < start:
                purge_mask[p_start:start] = True
            e_end = min(n_sessions, end + embargo_sessions)
            if end < e_end:
                embargo_mask[end:e_end] = True

        purge_mask &= ~test_mask
        embargo_mask &= ~test_mask
        train_mask = ~(test_mask | purge_mask | embargo_mask)

        splits.append(
            CpcvSplit(
                split_id=split_id,
                test_groups=test_groups,
                train_indices=np.flatnonzero(train_mask),
                test_indices=np.flatnonzero(test_mask),
                purged_indices=np.flatnonzero(purge_mask),
                embargoed_indices=np.flatnonzero(embargo_mask),
            )
        )
    return splits


def normal_cdf(z: float) -> float:
    return 0.5 * (1.0 + math.erf(z / math.sqrt(2.0)))


def normal_quantile(p: float) -> float:
    """High-precision standard normal inverse CDF via bisection on `math.erf`."""
    if not (0.0 < p < 1.0):
        raise ValueError(f"Probability must lie strictly in (0, 1), got {p}")
    lo, hi = -12.0, 12.0
    for _ in range(64):
        mid = 0.5 * (lo + hi)
        if normal_cdf(mid) < p:
            lo = mid
        else:
            hi = mid
    return 0.5 * (lo + hi)


def expected_max_daily_sharpe(trial_daily_sharpes: np.ndarray, trials_tested: int | None = None) -> float:
    """Bailey & Lopez de Prado expected maximum daily Sharpe across N independent trials."""
    arr = np.asarray(trial_daily_sharpes, dtype=np.float64)
    n_trials = int(len(arr) if trials_tested is None else trials_tested)
    if n_trials < 2 or len(arr) < 2:
        return 0.0
    finite = arr[np.isfinite(arr)]
    if len(finite) < 2:
        return 0.0
    sigma_sr = float(np.std(finite, ddof=1))
    if not math.isfinite(sigma_sr) or sigma_sr <= 0.0:
        return 0.0
    z1 = normal_quantile(1.0 - 1.0 / n_trials)
    z2 = normal_quantile(1.0 - 1.0 / (n_trials * math.e))
    return max(0.0, sigma_sr * ((1.0 - EULER_GAMMA) * z1 + EULER_GAMMA * z2))


def deflated_sharpe_ratio(
    daily_returns: np.ndarray,
    trials_tested: int,
    trial_daily_sharpe_std: float,
) -> tuple[float | None, float]:
    """Exact Bailey & Lopez de Prado Deflated Sharpe Ratio (DSR).

    Returns `(dsr_probability, expected_max_daily_sharpe_sr0)`, matching
    `services/bayn/tools/research-lib/statistics.ts` and `sweep_cpcv_gpu.py`.
    """
    arr = np.asarray(daily_returns, dtype=np.float64)
    n_obs = len(arr)
    if n_obs < 3 or not np.all(np.isfinite(arr)):
        return None, 0.0
    std = float(np.std(arr, ddof=1))
    if not math.isfinite(std) or std <= 0.0:
        return None, 0.0
    sr_obs = float(np.mean(arr)) / std

    if trials_tested >= 2 and math.isfinite(trial_daily_sharpe_std) and trial_daily_sharpe_std > 0.0:
        z1 = normal_quantile(1.0 - 1.0 / trials_tested)
        z2 = normal_quantile(1.0 - 1.0 / (trials_tested * math.e))
        sr0 = max(0.0, trial_daily_sharpe_std * ((1.0 - EULER_GAMMA) * z1 + EULER_GAMMA * z2))
    else:
        sr0 = 0.0

    centered = arr - float(np.mean(arr))
    var = float(np.mean(centered**2))
    if var <= 0.0:
        return None, sr0
    skew = float(np.mean(centered**3)) / (var**1.5)
    kurtosis = float(np.mean(centered**4)) / (var**2)
    denom_inner = 1.0 - skew * sr_obs + ((kurtosis - 1.0) * (sr_obs**2)) / 4.0
    if denom_inner <= 0.0:
        return None, sr0
    z_score = ((sr_obs - sr0) * math.sqrt(n_obs - 1)) / math.sqrt(denom_inner)
    return normal_cdf(z_score), sr0


def annualized_sharpe(series: np.ndarray, annual_sessions: int = ANNUAL_SESSIONS) -> float | None:
    arr = np.asarray(series, dtype=np.float64)
    if len(arr) < 2 or not np.all(np.isfinite(arr)):
        return None
    std = float(np.std(arr, ddof=1))
    if not math.isfinite(std) or std <= 0.0:
        return None
    return float(np.mean(arr)) / std * math.sqrt(annual_sessions)


def compute_series_metrics(
    daily_returns: np.ndarray,
    daily_turnover: np.ndarray | None = None,
    daily_short_notional: np.ndarray | None = None,
    short_borrow_annual_rate: float | None = 0.0,
) -> dict[str, float | None]:
    """Compute CAGR, annualized Sharpe, MaxDD, mean daily half-L1 turnover, and short-borrow drag."""
    arr = np.asarray(daily_returns, dtype=np.float64)
    t_len = len(arr)
    if t_len < 2 or not np.all(np.isfinite(arr)):
        return {
            "cagr": None,
            "sharpe": None,
            "maxDrawdown": None,
            "dailyTurnover": None,
            "annualShortBorrowDrag": None,
        }

    nav = np.cumprod(1.0 + arr)
    terminal = float(nav[-1])
    peaks = np.maximum.accumulate(np.concatenate(([1.0], nav)))[1:]
    drawdowns = np.where(peaks > 0.0, 1.0 - nav / peaks, 1.0)
    max_dd = float(np.max(drawdowns))
    years = t_len / float(ANNUAL_SESSIONS)
    cagr = (terminal ** (1.0 / years) - 1.0) if (terminal > 0.0 and years > 0.0) else None
    ann_sharpe = annualized_sharpe(arr)
    mean_turnover = (
        float(np.mean(daily_turnover)) if (daily_turnover is not None and len(daily_turnover) == t_len) else 0.0
    )
    annual_borrow_drag: float | None
    if short_borrow_annual_rate is None:
        annual_borrow_drag = None
    elif daily_short_notional is not None and len(daily_short_notional) == t_len:
        annual_borrow_drag = float(np.mean(daily_short_notional)) * short_borrow_annual_rate
    elif short_borrow_annual_rate == 0.0:
        annual_borrow_drag = 0.0
    else:
        annual_borrow_drag = None
    return {
        "cagr": cagr,
        "sharpe": ann_sharpe,
        "maxDrawdown": max_dd,
        "dailyTurnover": mean_turnover,
        "annualShortBorrowDrag": annual_borrow_drag,
    }


def compute_pbo(
    train_sharpes: np.ndarray,
    test_sharpes: np.ndarray,
    candidate_ids: Sequence[str] | None = None,
) -> PboResult:
    """Compute Probability of Backtest Overfitting (PBO) from `(n_splits, n_trials)` Sharpe matrices."""
    tr = np.asarray(train_sharpes, dtype=np.float64)
    te = np.asarray(test_sharpes, dtype=np.float64)
    if tr.ndim != 2 or tr.shape != te.shape:
        raise ValueError(f"train_sharpes and test_sharpes must share 2D shape (S, M), got {tr.shape} vs {te.shape}")
    n_splits, n_trials = tr.shape
    ids = tuple(candidate_ids) if candidate_ids is not None else tuple(f"cand-{i:04d}" for i in range(n_trials))
    if len(ids) != n_trials:
        raise ValueError(f"candidate_ids length ({len(ids)}) must match n_trials ({n_trials})")

    winner_train: list[float] = []
    winner_test: list[float] = []
    omegas: list[float] = []
    logits: list[float] = []
    rank_degradations: list[float] = []
    selections: list[dict[str, Any]] = []

    for s_i in range(n_splits):
        tr_row = tr[s_i]
        te_row = te[s_i]
        valid_tr = np.flatnonzero(np.isfinite(tr_row))
        if len(valid_tr) == 0:
            selections.append(
                {
                    "splitId": s_i,
                    "trainWinnerId": None,
                    "trainWinnerTrainSharpe": None,
                    "trainWinnerTestSharpe": None,
                    "oosRelativeRank": None,
                    "oosRankDegradation": None,
                }
            )
            continue

        winner_idx = min(valid_tr.tolist(), key=lambda idx: (-float(tr_row[idx]), ids[idx]))
        w_tr = float(tr_row[winner_idx])
        w_te = float(te_row[winner_idx]) if math.isfinite(te_row[winner_idx]) else None
        winner_train.append(w_tr)
        if w_te is not None:
            winner_test.append(w_te)

        omega_bar: float | None = None
        rank_deg: float | None = None
        if n_trials >= 2 and w_te is not None:
            oos_safe = np.where(np.isfinite(te_row), te_row, float("-inf"))
            less = int(np.sum(oos_safe < w_te))
            equal = int(np.sum(oos_safe == w_te))
            rank_1_based = less + 0.5 * (equal + 1.0)
            omega_bar = rank_1_based / float(n_trials + 1)
            logits.append(math.log(omega_bar / (1.0 - omega_bar)))
            rank_deg = 1.0 - (rank_1_based - 1.0) / float(n_trials - 1)
            omegas.append(omega_bar)
            rank_degradations.append(rank_deg)

        selections.append(
            {
                "splitId": s_i,
                "trainWinnerId": ids[winner_idx],
                "trainWinnerTrainSharpe": w_tr,
                "trainWinnerTestSharpe": w_te,
                "oosRelativeRank": omega_bar,
                "oosRankDegradation": rank_deg,
            }
        )

    pbo = (sum(1 for w in omegas if w < 0.5) / float(len(omegas))) if omegas else None
    return PboResult(
        pbo=pbo,
        median_logit=float(statistics.median(logits)) if logits else None,
        mean_oos_relative_rank=float(np.mean(omegas)) if omegas else None,
        mean_oos_rank_degradation=float(np.mean(rank_degradations)) if rank_degradations else None,
        selected_winner_train_mean_sharpe=float(np.mean(winner_train)) if winner_train else None,
        selected_winner_test_mean_sharpe=float(np.mean(winner_test)) if winner_test else None,
        split_selections=tuple(selections),
    )


def simulate_cost_surface(
    target_weights: np.ndarray,
    rebalance_mask: np.ndarray,
    asset_returns: np.ndarray,
    *,
    cost_bps: tuple[int, ...] = DEFAULT_COST_SURFACE_BPS,
    short_borrow_annual_rate: float = DEFAULT_SHORT_BORROW_ANNUAL_RATE,
    valid_close_mask: np.ndarray | None = None,
    dates: tuple[str, ...] | None = None,
    symbols: tuple[str, ...] | None = None,
    return_realized_weights: bool = False,
) -> CostSurfaceResult:
    """Simulate drifted weights, full per-side traded-notional costs, and short-borrow drag.

    Accepts `target_weights` of shape `(T, A)` or `(M, T, A)` and `rebalance_mask` of
    shape `(T,)` or `(M, T)`. Charges `sum(|w_target - w_drifted|) * (bp / 10_000)` on
    rebalance dates plus daily short borrow `sum(max(-w_curr, 0)) * (short_borrow_annual_rate / 252)`.
    Fails closed if any held or targeted asset lacks a valid close mark.
    """
    if not cost_bps:
        raise ValueError("cost_bps must be non-empty")
    if any(bp < 0 for bp in cost_bps):
        raise ValueError(f"cost_bps entries must be non-negative, got {cost_bps}")
    if not math.isfinite(short_borrow_annual_rate) or short_borrow_annual_rate < 0.0:
        raise ValueError(f"short_borrow_annual_rate must be non-negative and finite, got {short_borrow_annual_rate}")

    tw = np.asarray(target_weights, dtype=np.float64)
    rm = np.asarray(rebalance_mask, dtype=bool)
    ret = np.asarray(asset_returns, dtype=np.float64)
    if tw.ndim == 2:
        tw = tw[None, :, :]
        rm = rm[None, :]
    if tw.ndim != 3:
        raise ValueError(f"target_weights must be 2D (T, A) or 3D (M, T, A), got shape {tw.shape}")
    m_count, t_len, a_len = tw.shape
    if rm.shape != (m_count, t_len):
        raise ValueError(f"rebalance_mask shape {rm.shape} does not match {(m_count, t_len)}")
    if ret.shape != (t_len, a_len):
        raise ValueError(f"asset_returns shape {ret.shape} does not match {(t_len, a_len)}")

    if valid_close_mask is not None:
        valid_close = np.asarray(valid_close_mask, dtype=bool)
        if valid_close.shape != (t_len, a_len):
            raise ValueError(f"valid_close_mask shape {valid_close.shape} does not match {(t_len, a_len)}")
        valid_ret = np.isfinite(ret).copy()
        if t_len > 0:
            valid_ret[0] &= valid_close[0]
        if t_len > 1:
            valid_ret[1:] &= valid_close[:-1] & valid_close[1:]
    else:
        valid_ret = np.isfinite(ret).copy()
        valid_close = valid_ret

    day_has_missing_ret = ~np.all(valid_ret, axis=1)
    day_has_missing_close = ~np.all(valid_close, axis=1)

    def _raise_missing_mark(t_idx: int, m_idx: int, a_idx: int, *, is_target: bool) -> None:
        date_label = dates[t_idx] if dates is not None and t_idx < len(dates) else f"index {t_idx}"
        sym_label = symbols[a_idx] if symbols is not None and a_idx < len(symbols) else f"asset {a_idx}"
        if is_target:
            raise ValueError(
                f"Missing close mark for targeted asset {sym_label} on {date_label} (candidate index {m_idx})"
            )
        if not valid_close[t_idx, a_idx]:
            raise ValueError(f"Missing close mark for held asset {sym_label} on {date_label} (candidate index {m_idx})")
        raise ValueError(
            f"Missing prior close mark or return for held asset {sym_label} on {date_label} (candidate index {m_idx})"
        )

    w_curr = np.zeros((m_count, a_len), dtype=np.float64)
    gross = np.zeros((m_count, t_len), dtype=np.float64)
    traded_notional = np.zeros((m_count, t_len), dtype=np.float64)
    short_notional = np.zeros((m_count, t_len), dtype=np.float64)
    realized = np.zeros((m_count, t_len, a_len), dtype=np.float64) if return_realized_weights else None

    for t in range(t_len):
        if bool(day_has_missing_ret[t]):
            held_missing = (np.abs(w_curr) > 0.0) & (~valid_ret[t][None, :])
            if np.any(held_missing):
                bad_m, bad_a = np.argwhere(held_missing)[0].tolist()
                _raise_missing_mark(t, int(bad_m), int(bad_a), is_target=False)

        ret_day = np.where(valid_ret[t], ret[t], 0.0)
        short_notional[:, t] = np.sum(np.maximum(-w_curr, 0.0), axis=-1)
        g_day = np.sum(w_curr * ret_day[None, :], axis=-1)
        gross[:, t] = g_day
        denom = 1.0 + g_day
        safe_denom = np.where(denom > 1e-12, denom, 1.0)
        w_drifted = np.where(
            (denom > 1e-12)[:, None],
            w_curr * (1.0 + ret_day[None, :]) / safe_denom[:, None],
            0.0,
        )

        is_reb = rm[:, t]
        target_day = tw[:, t, :]
        if bool(day_has_missing_close[t]):
            target_missing = is_reb[:, None] & (np.abs(target_day) > 0.0) & (~valid_close[t][None, :])
            if np.any(target_missing):
                bad_m, bad_a = np.argwhere(target_missing)[0].tolist()
                _raise_missing_mark(t, int(bad_m), int(bad_a), is_target=True)

        day_traded = np.sum(np.abs(target_day - w_drifted), axis=-1)
        traded_notional[:, t] = np.where(is_reb, day_traded, 0.0)
        w_curr = np.where(is_reb[:, None], target_day, w_drifted)
        if realized is not None:
            realized[:, t, :] = w_curr

    turnover = 0.5 * traded_notional
    daily_borrow_rate = short_borrow_annual_rate / float(ANNUAL_SESSIONS)
    borrow_drag = short_notional * daily_borrow_rate
    costs = np.array([bp / 10_000.0 for bp in cost_bps], dtype=np.float64)
    net = gross[:, None, :] - borrow_drag[:, None, :] - costs[None, :, None] * traded_notional[:, None, :]

    metrics_by_cost: list[dict[str, dict[str, float | None]]] = []
    for m_i in range(m_count):
        per_bp: dict[str, dict[str, float | None]] = {}
        for c_i, bp in enumerate(cost_bps):
            per_bp[str(bp)] = compute_series_metrics(
                net[m_i, c_i],
                turnover[m_i],
                short_notional[m_i],
                short_borrow_annual_rate,
            )
        metrics_by_cost.append(per_bp)

    return CostSurfaceResult(
        cost_bps=tuple(cost_bps),
        short_borrow_annual_rate=short_borrow_annual_rate,
        net_returns=net,
        daily_turnover=turnover,
        daily_short_notional=short_notional,
        realized_weights=realized,
        metrics_by_cost=tuple(metrics_by_cost),
    )


def pearson_corr(x: np.ndarray, y: np.ndarray) -> float:
    x_arr = np.asarray(x, dtype=np.float64)
    y_arr = np.asarray(y, dtype=np.float64)
    if len(x_arr) != len(y_arr) or len(x_arr) < 2:
        return 0.0
    sx = float(np.std(x_arr, ddof=1))
    sy = float(np.std(y_arr, ddof=1))
    if sx <= 0.0 or sy <= 0.0:
        return 0.0
    xc = x_arr - float(np.mean(x_arr))
    yc = y_arr - float(np.mean(y_arr))
    return float(np.clip(np.dot(xc, yc) / ((len(x_arr) - 1) * sx * sy), -1.0, 1.0))


def baseline_attribution(
    candidate_returns: np.ndarray,
    baselines: dict[str, np.ndarray],
    *,
    baseline_keys: tuple[str, ...] = BASELINE_KEYS,
    sleeve_weight: float = 0.25,
    corr_free_threshold: float = 0.20,
    corr_penalty_weight: float = 0.50,
) -> dict[str, Any]:
    """Compute Pearson correlation and marginal Sharpe lift vs `B0`/`Macro V3`/`F4`/`O1` baselines."""
    cand = np.asarray(candidate_returns, dtype=np.float64)
    corrs: dict[str, float | None] = {}
    per_base_marginal: dict[str, float | None] = {}
    active_keys: list[str] = []
    active_series: list[np.ndarray] = []

    for key in baseline_keys:
        raw = baselines.get(key)
        if raw is None:
            corrs[key] = None
            per_base_marginal[key] = None
            continue
        series = np.asarray(raw, dtype=np.float64)
        if (
            len(series) != len(cand)
            or len(series) < 2
            or not np.all(np.isfinite(series))
            or float(np.std(series, ddof=1)) <= 0.0
        ):
            corrs[key] = None
            per_base_marginal[key] = None
            continue
        active_keys.append(key)
        active_series.append(series)
        corrs[key] = pearson_corr(cand, series)
        base_sr = annualized_sharpe(series)
        blend = (1.0 - sleeve_weight) * series + sleeve_weight * cand
        blend_sr = annualized_sharpe(blend)
        per_base_marginal[key] = (blend_sr - base_sr) if (base_sr is not None and blend_sr is not None) else None

    if not active_series:
        return {
            "hasBaselines": False,
            "baselineSeries": [],
            "scoringMode": SCORING_MODE_STANDALONE,
            "correlations": corrs,
            "maxAbsCorrelation": None,
            "correlationPenalty": None,
            "marginalPortfolioSharpe": None,
            "perBaselineMarginalSharpe": per_base_marginal,
        }

    valid_corrs = [abs(v) for v in corrs.values() if v is not None]
    max_abs_corr = max(valid_corrs) if valid_corrs else 0.0
    corr_penalty = corr_penalty_weight * max(0.0, max_abs_corr - corr_free_threshold)

    composite_base = np.mean(np.stack(active_series, axis=0), axis=0)
    base_sr = annualized_sharpe(composite_base)
    blend = (1.0 - sleeve_weight) * composite_base + sleeve_weight * cand
    blend_sr = annualized_sharpe(blend)
    marginal_sharpe = (blend_sr - base_sr) if (base_sr is not None and blend_sr is not None) else 0.0

    return {
        "hasBaselines": True,
        "baselineSeries": active_keys,
        "scoringMode": SCORING_MODE_MARGINAL,
        "correlations": corrs,
        "maxAbsCorrelation": max_abs_corr,
        "correlationPenalty": corr_penalty,
        "marginalPortfolioSharpe": marginal_sharpe,
        "perBaselineMarginalSharpe": per_base_marginal,
    }


def evaluate_cpcv(
    net_returns_by_cost: np.ndarray,
    daily_turnover: np.ndarray,
    *,
    cost_bps: tuple[int, ...] = DEFAULT_COST_SURFACE_BPS,
    selection_cost_bp: int = 5,
    stress_cost_bp: int = 10,
    n_groups: int = 6,
    k_test_groups: int = 2,
    purge_sessions: int = 20,
    embargo_sessions: int = 5,
    candidate_ids: Sequence[str] | None = None,
    baselines: dict[str, np.ndarray] | None = None,
    daily_short_notional: np.ndarray | None = None,
    short_borrow_annual_rate: float | None = None,
) -> dict[str, Any]:
    """Run full Purged+Embargoed CPCV, PBO, DSR, cost surface, and baseline attribution."""
    if selection_cost_bp not in cost_bps or stress_cost_bp not in cost_bps:
        raise ValueError("selection_cost_bp and stress_cost_bp must be present in cost_bps")

    net = np.asarray(net_returns_by_cost, dtype=np.float64)
    to = np.asarray(daily_turnover, dtype=np.float64)
    if net.ndim != 3:
        raise ValueError(f"net_returns_by_cost must have shape (M, C, T), got {net.shape}")
    n_trials, n_costs, n_sessions = net.shape
    if n_costs != len(cost_bps):
        raise ValueError(f"cost axis ({n_costs}) does not match len(cost_bps) ({len(cost_bps)})")
    if to.shape != (n_trials, n_sessions):
        raise ValueError(f"daily_turnover shape {to.shape} does not match {(n_trials, n_sessions)}")

    short_notional: np.ndarray | None = None
    if short_borrow_annual_rate is not None and (
        not math.isfinite(short_borrow_annual_rate) or short_borrow_annual_rate < 0.0
    ):
        raise ValueError(f"short_borrow_annual_rate must be non-negative and finite, got {short_borrow_annual_rate}")
    if daily_short_notional is not None:
        short_notional = np.asarray(daily_short_notional, dtype=np.float64)
        if short_notional.shape != (n_trials, n_sessions):
            raise ValueError(
                f"daily_short_notional shape {short_notional.shape} does not match {(n_trials, n_sessions)}"
            )
        if not np.all(np.isfinite(short_notional)) or bool(np.any(short_notional < 0.0)):
            raise ValueError("daily_short_notional must be finite and non-negative")
        if short_borrow_annual_rate is None:
            raise ValueError("short_borrow_annual_rate must be provided when daily_short_notional is specified")
    elif short_borrow_annual_rate is not None and short_borrow_annual_rate > 0.0:
        raise ValueError("daily_short_notional must be provided when short_borrow_annual_rate > 0")

    ids = tuple(candidate_ids) if candidate_ids is not None else tuple(f"cand-{i:04d}" for i in range(n_trials))
    splits = generate_cpcv_splits(
        n_sessions=n_sessions,
        n_groups=n_groups,
        k_test_groups=k_test_groups,
        purge_sessions=purge_sessions,
        embargo_sessions=embargo_sessions,
    )
    n_splits = len(splits)
    sel_idx = cost_bps.index(selection_cost_bp)
    stress_idx = cost_bps.index(stress_cost_bp)

    train_sharpes = np.full((n_costs, n_splits, n_trials), np.nan, dtype=np.float64)
    test_sharpes = np.full((n_costs, n_splits, n_trials), np.nan, dtype=np.float64)

    def _daily_sr_std(c_idx: int) -> float:
        if n_trials < 2:
            return 0.0
        series = net[:, c_idx, :]
        means = np.mean(series, axis=1)
        stds = np.std(series, axis=1, ddof=1)
        daily_sr = np.where(stds > 0.0, means / stds, 0.0)
        return float(np.std(daily_sr, ddof=1))

    sel_sr_std = _daily_sr_std(sel_idx)
    stress_sr_std = _daily_sr_std(stress_idx)

    candidates_out: list[dict[str, Any]] = []
    for i in range(n_trials):
        cost_summary: dict[str, dict[str, float | None]] = {}
        for c_i, bp in enumerate(cost_bps):
            r_series = net[i, c_i]
            full_metrics = compute_series_metrics(
                r_series,
                to[i],
                daily_short_notional=short_notional[i] if short_notional is not None else None,
                short_borrow_annual_rate=short_borrow_annual_rate,
            )
            fold_tr: list[float] = []
            fold_te: list[float] = []
            for s_i, sp in enumerate(splits):
                tr_sr = annualized_sharpe(r_series[sp.train_indices])
                if tr_sr is not None:
                    train_sharpes[c_i, s_i, i] = tr_sr
                    fold_tr.append(tr_sr)
                te_sr = annualized_sharpe(r_series[sp.test_indices])
                if te_sr is not None:
                    test_sharpes[c_i, s_i, i] = te_sr
                    fold_te.append(te_sr)
            cost_summary[str(bp)] = {
                **full_metrics,
                "cpcvTrainMedianSharpe": float(statistics.median(fold_tr)) if fold_tr else None,
                "cpcvMedianSharpe": float(statistics.median(fold_te)) if fold_te else None,
                "cpcvMinSharpe": float(min(fold_te)) if fold_te else None,
            }
        dsr_sel, sr0_sel = deflated_sharpe_ratio(net[i, sel_idx], n_trials, sel_sr_std)
        dsr_stress, _ = deflated_sharpe_ratio(net[i, stress_idx], n_trials, stress_sr_std)
        attr = baseline_attribution(net[i, sel_idx], baselines or {})
        candidates_out.append(
            {
                "candidateId": ids[i],
                "dsr": {
                    "selectionBp": selection_cost_bp,
                    "stressBp": stress_cost_bp,
                    "dsrSelection": dsr_sel,
                    "dsrStress": dsr_stress,
                    "expectedMaxDailySharpe": sr0_sel,
                    "trialsTested": n_trials,
                },
                "baselines": attr,
                "costSurface": cost_summary,
            }
        )

    pbo_result = compute_pbo(train_sharpes[sel_idx], test_sharpes[sel_idx], candidate_ids=ids)
    return {
        "nGroups": n_groups,
        "kTestGroups": k_test_groups,
        "nSplits": n_splits,
        "purgeSessions": purge_sessions,
        "embargoSessions": embargo_sessions,
        "costSurfaceBps": list(cost_bps),
        "pbo": pbo_result.pbo,
        "medianLogit": pbo_result.median_logit,
        "meanOosRelativeRank": pbo_result.mean_oos_relative_rank,
        "meanOosRankDegradation": pbo_result.mean_oos_rank_degradation,
        "selectedWinnerTrainMeanSharpe": pbo_result.selected_winner_train_mean_sharpe,
        "selectedWinnerTestMeanSharpe": pbo_result.selected_winner_test_mean_sharpe,
        "splitSelections": list(pbo_result.split_selections),
        "candidates": candidates_out,
    }
