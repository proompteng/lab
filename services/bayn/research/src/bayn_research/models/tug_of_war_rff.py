"""ALPHA-16 alpha models: Lou-Polk-Skouras Overnight/Intraday Tug-of-War & GPU RFF-Ridge.

Implements two strictly causal, survivor-neutral, dollar-neutral + PCA-neutral alpha families:
  - Track 16A: Lou, Polk & Skouras (2019, JFE) "A Tug of War: Overnight Versus Intraday
    Expected Returns" multi-week clientele persistence portfolios with weekly/biweekly
    rebalance and Garleanu-Pedersen partial adjustment + no-trade zone.
  - Track 16B: Kelly, Malamud & Zhou (2024, JoF) "The Virtue of Complexity in Return
    Prediction" high-dimensional Random Fourier Features + Ridge regression trained strictly
    walk-forward on GPU/CPU with zero label-overlap lookahead (`s + horizon <= t`).
"""

from __future__ import annotations

import math
from collections.abc import Sequence
from dataclasses import dataclass
from typing import Any, Literal

import numpy as np

from bayn_research.kernels.gpu_ops import (
    ANNUAL_SESSIONS,
    _is_torch_tensor,
    garleanu_pedersen_rebalance,
    rolling_pca_residuals,
)

try:
    import torch  # type: ignore[import-not-found]
except ImportError:  # pragma: no cover - optional GPU accelerator
    torch = None  # type: ignore[assignment]

TugOfWarMode = Literal[
    "overnight_minus_intraday",
    "overnight_only",
    "intraday_only",
    "clientele_divergence",
]


@dataclass(frozen=True)
class OvernightIntradayAttribution:
    """Gross return and cross-sectional IC attribution split by overnight vs intraday legs."""

    overnight_returns: np.ndarray  # (T,) portfolio overnight leg gross return
    intraday_returns: np.ndarray  # (T,) portfolio intraday leg gross return
    close_to_close_returns: np.ndarray  # (T,) portfolio close-to-close gross return
    overnight_sharpe: float | None
    intraday_sharpe: float | None
    close_to_close_sharpe: float | None
    mean_overnight_ic: float | None
    mean_intraday_ic: float | None
    mean_close_ic: float | None


@dataclass(frozen=True)
class RffRidgeResult:
    """Walk-forward Random Fourier Features + Ridge predictions across all ridge penalties."""

    lambdas: tuple[float, ...]
    n_features_rff: int
    gamma: float
    horizon: int
    predictions: Any  # (L, T, A) predicted cross-sectional alpha scores
    refit_indices: tuple[int, ...]


def _trailing_compound_return_np(returns: np.ndarray, window: int) -> np.ndarray:
    """Strictly causal trailing `window`-session compounded return requiring all bars valid."""
    t_len, a_len = returns.shape
    out = np.full((t_len, a_len), np.nan, dtype=np.float64)
    if t_len < window:
        return out
    valid = np.isfinite(returns) & (returns > -1.0)
    log_r = np.where(valid, np.log1p(np.where(valid, returns, 0.0)), 0.0)
    win_lr = np.lib.stride_tricks.sliding_window_view(log_r, window_shape=window, axis=0)
    win_ok = np.lib.stride_tricks.sliding_window_view(valid, window_shape=window, axis=0)
    all_ok = np.all(win_ok, axis=-1)
    comp = np.expm1(np.sum(win_lr, axis=-1))
    out[window - 1 :] = np.where(all_ok, comp, np.nan)
    return out


def cross_sectional_standardize(
    values: np.ndarray,
    *,
    method: Literal["zscore", "rank"] = "zscore",
    clip: float = 4.0,
    min_valid_assets: int = 4,
    eps: float = 1e-12,
) -> np.ndarray:
    """Strictly cross-sectional (per-bar `t`) standardization or uniform rank in `[-1, 1]`."""
    arr = np.asarray(values, dtype=np.float64)
    if arr.ndim != 2:
        raise ValueError(f"values must have shape (T, A), got {arr.shape}")
    t_len, a_len = arr.shape
    out = np.full((t_len, a_len), np.nan, dtype=np.float64)
    for t in range(t_len):
        row = arr[t]
        valid = np.isfinite(row)
        idx = np.flatnonzero(valid)
        n_val = len(idx)
        if n_val < min_valid_assets:
            continue
        vals = row[idx]
        if method == "rank":
            order = np.argsort(vals, kind="mergesort")
            ranks = np.empty(n_val, dtype=np.float64)
            ranks[order] = np.linspace(-1.0, 1.0, n_val, dtype=np.float64)
            # Average ties cleanly
            sorted_vals = vals[order]
            i = 0
            while i < n_val:
                j = i + 1
                while j < n_val and sorted_vals[j] == sorted_vals[i]:
                    j += 1
                if j - i > 1:
                    avg_rank = float(np.mean(ranks[order[i:j]]))
                    ranks[order[i:j]] = avg_rank
                i = j
            out[t, idx] = ranks
        else:
            mu = float(np.mean(vals))
            sd = float(np.std(vals, ddof=1))
            if sd <= eps:
                continue
            z = (vals - mu) / sd
            if clip > 0.0:
                z = np.clip(z, -clip, clip)
            out[t, idx] = z
    return out


def _project_neutral_capped_row(
    values: np.ndarray,
    *,
    valid_mask: np.ndarray,
    factor_loadings_row: np.ndarray | None,
    dollar_neutral: bool = True,
    gross_leverage: float = 1.0,
    max_single_weight: float | None = None,
    rescale_to_gross: bool = True,
    tol: float = 1e-10,
    max_iters: int = 250,
) -> np.ndarray:
    """Project one cross-section onto the neutral subspace and optional `[-cap, +cap]` box.

    When `rescale_to_gross=True`, targets L1 gross exposure `gross_leverage` before enforcing
    `max_single_weight` jointly with dollar/factor neutrality via Dykstra's alternating projection,
    allowing lower gross exposure whenever the position cap binds. When `rescale_to_gross=False`,
    preserves partial-adjustment magnitudes and only scales down if a bound is exceeded.
    """
    a_len = values.shape[0]
    out = np.zeros(a_len, dtype=np.float64)
    valid = valid_mask & np.isfinite(values)
    if factor_loadings_row is not None:
        valid = valid & np.all(np.isfinite(factor_loadings_row), axis=1)
    idx = np.flatnonzero(valid)
    if len(idx) == 0:
        return out

    blocks: list[np.ndarray] = []
    if dollar_neutral:
        blocks.append(np.ones((len(idx), 1), dtype=np.float64))
    if factor_loadings_row is not None:
        blocks.append(factor_loadings_row[idx])
    if blocks:
        c_mat = np.concatenate(blocks, axis=1)
        u, s, _ = np.linalg.svd(c_mat, full_matrices=False)
        if s.size > 0 and float(s[0]) > tol:
            rank = int(np.sum(s > tol * float(s[0])))
            u_r = u[:, :rank]
        else:
            u_r = np.empty((len(idx), 0), dtype=np.float64)
    else:
        u_r = np.empty((len(idx), 0), dtype=np.float64)

    def _proj_subspace(v: np.ndarray) -> np.ndarray:
        return v - u_r @ (u_r.T @ v) if u_r.shape[1] > 0 else v.copy()

    x = _proj_subspace(values[idx])
    l1 = float(np.sum(np.abs(x)))
    if l1 <= tol:
        return out
    if rescale_to_gross:
        x = x * (gross_leverage / l1)

    cap = float(max_single_weight) if (max_single_weight is not None and max_single_weight > 0.0) else None
    if cap is not None and float(np.max(np.abs(x))) > cap + 1e-12:
        p = np.zeros_like(x)
        q = np.zeros_like(x)
        for _ in range(max_iters):
            y_box = x + p
            z = np.clip(y_box, -cap, cap)
            p = y_box - z
            y_sub = z + q
            x = _proj_subspace(y_sub)
            q = y_sub - x
            if float(np.max(np.abs(x))) <= cap + 1e-11 and float(np.max(np.abs(x - z))) <= 1e-11:
                break
        max_abs = float(np.max(np.abs(x)))
        if max_abs > cap:
            x = x * (cap / max_abs)

    l1_after = float(np.sum(np.abs(x)))
    if l1_after <= tol:
        return out
    if l1_after > gross_leverage:
        x = x * (gross_leverage / l1_after)

    out[idx] = x
    return out


def scores_to_neutral_weights(
    scores: np.ndarray,
    *,
    factor_loadings: np.ndarray | None = None,
    tradable_mask: np.ndarray | None = None,
    rebalance_every: int = 5,
    gross_leverage: float = 1.0,
    gp_risk_aversion: float = 1.0,
    gp_impact_cost: float = 0.0,
    gp_no_trade_band: float = 0.0,
    max_single_weight: float | None = 0.15,
    min_valid_assets: int = 6,
    re_neutralize_after_gp: bool = True,
) -> tuple[np.ndarray, np.ndarray]:
    """Convert causal alpha scores `(T, A)` into dollar+PCA-neutral, GP-smoothed portfolio weights.

    Returns `(weights, rebalance_mask)` where `weights` has shape `(T, A)` (finite, zero on
    untradable assets) and `rebalance_mask` has shape `(T,)` bool.
    """
    sc = np.asarray(scores, dtype=np.float64)
    if sc.ndim != 2:
        raise ValueError(f"scores must have shape (T, A), got {sc.shape}")
    if rebalance_every < 1:
        raise ValueError(f"rebalance_every must be >= 1, got {rebalance_every}")
    if not math.isfinite(gross_leverage) or gross_leverage <= 0.0:
        raise ValueError(f"gross_leverage must be positive and finite, got {gross_leverage}")
    t_len, a_len = sc.shape

    tradable = np.ones((t_len, a_len), dtype=bool) if tradable_mask is None else np.asarray(tradable_mask, dtype=bool)
    if tradable.shape != (t_len, a_len):
        raise ValueError(f"tradable_mask shape {tradable.shape} does not match {(t_len, a_len)}")

    fl_np: np.ndarray | None = None
    if factor_loadings is not None:
        fl_np = np.asarray(factor_loadings, dtype=np.float64)
        if fl_np.ndim == 2:
            if fl_np.shape[0] != a_len:
                raise ValueError(f"2D factor_loadings must have shape ({a_len}, K), got {fl_np.shape}")
        elif fl_np.ndim == 3:
            if fl_np.shape[0] != t_len or fl_np.shape[1] != a_len:
                raise ValueError(f"3D factor_loadings must have shape ({t_len}, {a_len}, K), got {fl_np.shape}")
        else:
            raise ValueError(f"factor_loadings must be 2D or 3D, got {fl_np.ndim}D")

    # Mask scores on untradable assets before cross-sectional neutralization
    masked = np.where(tradable & np.isfinite(sc), sc, np.nan)
    valid_counts = np.sum(np.isfinite(masked), axis=1)
    masked = np.where(valid_counts[:, None] >= min_valid_assets, masked, np.nan)

    aim = np.zeros((t_len, a_len), dtype=np.float64)
    for t in range(t_len):
        if not np.any(np.isfinite(masked[t])):
            continue
        fl_row = None if fl_np is None else (fl_np if fl_np.ndim == 2 else fl_np[t])
        aim[t] = _project_neutral_capped_row(
            masked[t],
            valid_mask=tradable[t],
            factor_loadings_row=fl_row,
            dollar_neutral=True,
            gross_leverage=gross_leverage,
            max_single_weight=max_single_weight,
            rescale_to_gross=True,
        )

    # Periodic rebalance schedule
    reb_mask = np.zeros(t_len, dtype=bool)
    active_aim = np.sum(np.abs(aim), axis=1) > 1e-10
    first_active = int(np.argmax(active_aim)) if np.any(active_aim) else t_len
    if first_active < t_len:
        reb_mask[first_active::rebalance_every] = True

    def _enforce_tradable(w_vec: np.ndarray, t_idx: int, *, project_neutral: bool) -> np.ndarray:
        w_clean = np.where(tradable[t_idx], w_vec, 0.0)
        if float(np.sum(np.abs(w_clean))) <= 1e-10:
            return np.zeros(a_len, dtype=np.float64)
        if not project_neutral:
            return w_clean
        fl_row = None if fl_np is None else (fl_np if fl_np.ndim == 2 else fl_np[t_idx])
        return _project_neutral_capped_row(
            w_clean,
            valid_mask=tradable[t_idx],
            factor_loadings_row=fl_row,
            dollar_neutral=True,
            gross_leverage=gross_leverage,
            max_single_weight=max_single_weight,
            rescale_to_gross=False,
        )

    if gp_impact_cost > 0.0 or gp_no_trade_band > 0.0:
        # Apply Garleanu-Pedersen partial adjustment strictly on rebalance steps,
        # projecting within the recurrence without rescaling away partial adjustment,
        # and forcing an exceptional rebalance if any held asset becomes untradable.
        out_w = np.zeros_like(aim)
        w_prev = np.zeros(a_len, dtype=np.float64)
        for t in range(t_len):
            if reb_mask[t]:
                w_step = garleanu_pedersen_rebalance(
                    aim[t],
                    initial_weights=w_prev,
                    risk_aversion=gp_risk_aversion,
                    impact_cost=gp_impact_cost,
                    no_trade_band=gp_no_trade_band,
                )
                w_prev = _enforce_tradable(w_step, t, project_neutral=re_neutralize_after_gp)
            elif np.any((np.abs(w_prev) > 1e-12) & ~tradable[t]):
                reb_mask[t] = True
                w_prev = _enforce_tradable(w_prev, t, project_neutral=re_neutralize_after_gp)
            out_w[t] = w_prev
        return out_w, reb_mask

    # Forward-fill target weights between periodic rebalance dates, with exceptional
    # eligibility rebalances whenever a held asset becomes untradable.
    out_w = np.zeros_like(aim)
    last_w = np.zeros(a_len, dtype=np.float64)
    for t in range(t_len):
        if reb_mask[t]:
            last_w = aim[t]
        elif np.any((np.abs(last_w) > 1e-12) & ~tradable[t]):
            reb_mask[t] = True
            last_w = _enforce_tradable(last_w, t, project_neutral=True)
        out_w[t] = last_w
    return out_w, reb_mask


def build_tug_of_war_weights(
    overnight_returns: np.ndarray,
    intraday_returns: np.ndarray,
    close_returns: np.ndarray,
    *,
    window: int = 60,
    mode: TugOfWarMode = "overnight_minus_intraday",
    sign: float = 1.0,
    transform: Literal["zscore", "rank"] = "zscore",
    pca_window: int = 60,
    pca_components: int = 3,
    factor_loadings: np.ndarray | None = None,
    rebalance_every: int = 5,
    gp_impact_cost: float = 0.0,
    gp_no_trade_band: float = 0.0,
    gross_leverage: float = 1.0,
    max_single_weight: float | None = 0.15,
    min_valid_assets: int = 6,
) -> tuple[np.ndarray, np.ndarray, np.ndarray]:
    """Track 16A: Lou-Polk-Skouras (2019) causal overnight/intraday tug-of-war portfolio builder.

    Returns `(weights, rebalance_mask, raw_signal)`:
      - `weights`: `(T, A)` survivor-neutral, dollar-neutral + PCA-neutral portfolio weights
      - `rebalance_mask`: `(T,)` periodic rebalance mask
      - `raw_signal`: `(T, A)` standardized trailing clientele score
    """
    r_on = np.asarray(overnight_returns, dtype=np.float64)
    r_id = np.asarray(intraday_returns, dtype=np.float64)
    r_cc = np.asarray(close_returns, dtype=np.float64)
    if not (r_on.ndim == 2 and r_on.shape == r_id.shape == r_cc.shape):
        raise ValueError("overnight_returns, intraday_returns, and close_returns must share 2D shape (T, A)")
    if window < 2:
        raise ValueError(f"window must be >= 2, got {window}")

    trail_on = _trailing_compound_return_np(r_on, window)
    trail_id = _trailing_compound_return_np(r_id, window)

    if mode == "overnight_minus_intraday":
        raw = trail_on - trail_id
        signal = cross_sectional_standardize(raw, method=transform, min_valid_assets=min_valid_assets)
    elif mode == "overnight_only":
        signal = cross_sectional_standardize(trail_on, method=transform, min_valid_assets=min_valid_assets)
    elif mode == "intraday_only":
        signal = cross_sectional_standardize(trail_id, method=transform, min_valid_assets=min_valid_assets)
    elif mode == "clientele_divergence":
        z_on = cross_sectional_standardize(trail_on, method=transform, min_valid_assets=min_valid_assets)
        z_id = cross_sectional_standardize(trail_id, method=transform, min_valid_assets=min_valid_assets)
        signal = z_on - z_id
    else:
        raise ValueError(f"Unsupported TugOfWarMode: {mode!r}")

    signal = sign * signal

    if factor_loadings is None and pca_components > 0:
        _, factor_loadings = rolling_pca_residuals(
            r_cc,
            window=pca_window,
            n_components=pca_components,
            min_valid_assets=min_valid_assets,
            return_loadings=True,
        )

    tradable = np.isfinite(r_cc) & np.isfinite(r_on) & np.isfinite(r_id)
    weights, reb_mask = scores_to_neutral_weights(
        signal,
        factor_loadings=factor_loadings,
        tradable_mask=tradable,
        rebalance_every=rebalance_every,
        gross_leverage=gross_leverage,
        gp_impact_cost=gp_impact_cost,
        gp_no_trade_band=gp_no_trade_band,
        max_single_weight=max_single_weight,
        min_valid_assets=min_valid_assets,
    )
    return weights, reb_mask, signal


def decompose_overnight_intraday_attribution(
    weights: np.ndarray,
    overnight_returns: np.ndarray,
    intraday_returns: np.ndarray,
    close_returns: np.ndarray,
) -> OvernightIntradayAttribution:
    """Measure exact overnight-leg vs intraday-leg gross Sharpe and cross-sectional IC.

    Follows strict causal timing: `weights[t - 1]` set at close of `t - 1` earns
    `overnight_returns[t]` (`close_{t-1} -> open_t`) and `intraday_returns[t]`
    (`open_t -> close_t`) on its overnight-drifted notional `w_held * (1 + r_on)`,
    so `p_on + p_id == p_cc` whenever `(1 + r_on) * (1 + r_id) - 1 == r_cc`.
    """
    w = np.asarray(weights, dtype=np.float64)
    r_on = np.asarray(overnight_returns, dtype=np.float64)
    r_id = np.asarray(intraday_returns, dtype=np.float64)
    r_cc = np.asarray(close_returns, dtype=np.float64)
    if not (w.ndim == 2 and w.shape == r_on.shape == r_id.shape == r_cc.shape):
        raise ValueError("weights and return arrays must share 2D shape (T, A)")
    if not np.all(np.isfinite(w)):
        raise ValueError("weights contains non-finite values")
    t_len, _a_len = w.shape
    w_held = np.zeros_like(w)
    if t_len > 1:
        w_held[1:] = w[:-1]

    held_mask = np.abs(w_held) > 1e-12
    for label, arr in (
        ("overnight_returns", r_on),
        ("intraday_returns", r_id),
        ("close_returns", r_cc),
    ):
        missing = held_mask & ~np.isfinite(arr)
        if np.any(missing):
            t_bad, a_bad = np.argwhere(missing)[0]
            w_bad = w_held[t_bad, a_bad]
            raise ValueError(
                f"Non-finite {label} at held position (t={int(t_bad)}, asset={int(a_bad)}, weight={w_bad:.6g})"
            )

    safe_on = np.where(held_mask, r_on, 0.0)
    safe_id = np.where(held_mask, r_id, 0.0)
    safe_cc = np.where(held_mask, r_cc, 0.0)

    p_on = np.sum(w_held * safe_on, axis=1)
    p_id = np.sum(w_held * (1.0 + safe_on) * safe_id, axis=1)
    p_cc = np.sum(w_held * safe_cc, axis=1)

    def _sr(series: np.ndarray) -> float | None:
        active = series[1:]
        if len(active) < 2:
            return None
        sd = float(np.std(active, ddof=1))
        if not math.isfinite(sd) or sd <= 0.0:
            return None
        return float(np.mean(active) / sd * math.sqrt(ANNUAL_SESSIONS))

    def _mean_ic(w_mat: np.ndarray, r_mat: np.ndarray) -> float | None:
        ics: list[float] = []
        for t in range(1, t_len):
            wt = w_mat[t]
            rt = r_mat[t]
            ok = np.isfinite(wt) & np.isfinite(rt) & (np.abs(wt) > 0.0)
            if int(np.sum(ok)) < 5:
                continue
            wx = wt[ok]
            rx = rt[ok]
            sw = float(np.std(wx, ddof=1))
            sr = float(np.std(rx, ddof=1))
            if sw > 1e-12 and sr > 1e-12:
                ics.append(float(np.corrcoef(wx, rx)[0, 1]))
        return float(np.mean(ics)) if ics else None

    return OvernightIntradayAttribution(
        overnight_returns=p_on,
        intraday_returns=p_id,
        close_to_close_returns=p_cc,
        overnight_sharpe=_sr(p_on),
        intraday_sharpe=_sr(p_id),
        close_to_close_sharpe=_sr(p_cc),
        mean_overnight_ic=_mean_ic(w_held, r_on),
        mean_intraday_ic=_mean_ic(w_held, r_id),
        mean_close_ic=_mean_ic(w_held, r_cc),
    )


def _compute_forward_horizon_targets_np(
    returns: np.ndarray,
    horizon: int,
    *,
    cross_sectional_demean: bool = True,
) -> np.ndarray:
    """Compute `H`-session forward cumulative return `y[s]` realized over `[s + 1 .. s + H]`.

    Caller MUST restrict training to `s <= t - horizon` so no label overlaps `(t, T)`.
    """
    t_len, a_len = returns.shape
    targets = np.full((t_len, a_len), np.nan, dtype=np.float64)
    if t_len <= horizon:
        return targets
    valid = np.isfinite(returns) & (returns > -1.0)
    log_r = np.where(valid, np.log1p(np.where(valid, returns, 0.0)), 0.0)
    # For each s in [0 .. T - 1 - horizon], sum log_r[s + 1 : s + 1 + horizon]
    win_lr = np.lib.stride_tricks.sliding_window_view(log_r[1:], window_shape=horizon, axis=0)
    win_ok = np.lib.stride_tricks.sliding_window_view(valid[1:], window_shape=horizon, axis=0)
    all_ok = np.all(win_ok, axis=-1)
    fwd = np.where(all_ok, np.expm1(np.sum(win_lr, axis=-1)), np.nan)
    if cross_sectional_demean:
        for s in range(fwd.shape[0]):
            row = fwd[s]
            ok = np.isfinite(row)
            if int(np.sum(ok)) >= 2:
                fwd[s, ok] = row[ok] - float(np.mean(row[ok]))
    targets[: t_len - horizon] = fwd
    return targets


def walk_forward_rff_ridge(
    features: Any,
    target_returns: Any,
    *,
    n_features_rff: int = 512,
    gamma: float = 0.25,
    ridge_lambdas: Sequence[float] = (1.0, 10.0, 100.0, 1000.0),
    horizon: int = 5,
    train_window: int | None = 504,
    min_train_sessions: int = 252,
    retrain_every: int = 21,
    seed: int = 1601,
    cross_sectional_demean_target: bool = True,
    clip_features: float = 4.0,
) -> RffRidgeResult:
    """Track 16B: Strictly causal walk-forward Random Fourier Features + Ridge (`Kelly-Malamud-Zhou 2024`).

    Maps standardized `(T, A, D)` features through `P = n_features_rff` frozen Gaussian Random Fourier
    Features `phi(x) = sqrt(2 / P) * cos(x @ Omega + b)` (`Omega ~ N(0, 2 * gamma)`), and solves
    multi-penalty Ridge regression `(Z_tr^T Z_tr / N + lambda * I) beta = Z_tr^T y_tr / N` simultaneously
    for all `ridge_lambdas` via symmetric eigendecomposition on PyTorch GPU/CPU or NumPy CPU.

    **Zero label-overlap lookahead:** At refit bar `t`, training uses ONLY feature rows `s` with
    `s <= t - horizon` so that every forward target `y[s]` (covering `[s + 1 .. s + horizon]`)
    is 100% realized on or before session `t`. Perturbing any bar `> cut` leaves all predictions
    at `<= cut` bitwise identical.
    """
    if n_features_rff < 8:
        raise ValueError(f"n_features_rff must be >= 8, got {n_features_rff}")
    if not math.isfinite(gamma) or gamma <= 0.0:
        raise ValueError(f"gamma must be positive and finite, got {gamma}")
    lam_tuple = tuple(float(x) for x in ridge_lambdas)
    if not lam_tuple or any(not math.isfinite(x) or x <= 0.0 for x in lam_tuple):
        raise ValueError(f"ridge_lambdas must be positive finite floats, got {ridge_lambdas}")
    if horizon < 1:
        raise ValueError(f"horizon must be >= 1, got {horizon}")
    if min_train_sessions < horizon + 10:
        raise ValueError(f"min_train_sessions must be >= horizon + 10, got {min_train_sessions}")
    if train_window is not None and train_window < min_train_sessions:
        raise ValueError(f"train_window ({train_window}) must be >= min_train_sessions ({min_train_sessions})")
    if retrain_every < 1:
        raise ValueError(f"retrain_every must be >= 1, got {retrain_every}")

    is_torch = _is_torch_tensor(features)
    if is_torch:  # pragma: no cover - PyTorch GPU/CPU path
        if features.ndim != 3:
            raise ValueError(f"features must have shape (T, A, D), got {tuple(features.shape)}")
        t_len, a_len, d_len = features.shape
        device = features.device
        out_dt = features.dtype
        r_t = torch.as_tensor(target_returns, dtype=torch.float64, device=device)
        if r_t.shape != (t_len, a_len):
            raise ValueError(f"target_returns shape {tuple(r_t.shape)} does not match {(t_len, a_len)}")

        # Compute forward targets strictly causally (used ONLY for s <= t - horizon)
        r_np = r_t.detach().cpu().numpy()
        y_np = _compute_forward_horizon_targets_np(r_np, horizon, cross_sectional_demean=cross_sectional_demean_target)
        y_t = torch.as_tensor(y_np, dtype=torch.float64, device=device)

        # Deterministic frozen RFF projection matching NumPy RNG for exact CPU/GPU parity
        rng = np.random.default_rng(seed)
        omega_np = rng.normal(0.0, math.sqrt(2.0 * gamma), size=(d_len, n_features_rff))
        bias_np = rng.uniform(0.0, 2.0 * math.pi, size=(n_features_rff,))
        omega_t = torch.as_tensor(omega_np, dtype=torch.float64, device=device)
        bias_t = torch.as_tensor(bias_np, dtype=torch.float64, device=device)
        scale = math.sqrt(2.0 / float(n_features_rff))

        x64 = features.to(dtype=torch.float64)
        valid_x = torch.all(torch.isfinite(x64), dim=-1)  # (T, A)
        clean_x = torch.where(
            valid_x.unsqueeze(-1), torch.clamp(x64, -clip_features, clip_features), torch.zeros_like(x64)
        )

        l_count = len(lam_tuple)
        lam_vec = torch.tensor(lam_tuple, dtype=torch.float64, device=device)  # (L,)
        preds = torch.full((l_count, t_len, a_len), float("nan"), dtype=torch.float64, device=device)
        refits: list[int] = []

        # Precompute RFF basis Z[t, a, P] only on valid rows (streamed per block to keep VRAM tight)
        z_all = scale * torch.cos(clean_x @ omega_t + bias_t)  # (T, A, P)

        t = min_train_sessions
        while t < t_len:
            tr_end = t - horizon + 1  # exclusive: includes s <= t - horizon
            tr_start = 0 if train_window is None else max(0, tr_end - train_window)
            if tr_end - tr_start < min_train_sessions - horizon:
                t += retrain_every
                continue
            refits.append(t)

            mask_tr = valid_x[tr_start:tr_end] & torch.isfinite(y_t[tr_start:tr_end])
            z_tr = z_all[tr_start:tr_end][mask_tr]  # (N, P)
            y_tr = y_t[tr_start:tr_end][mask_tr]  # (N,)
            n_obs = int(y_tr.numel())
            if n_obs >= 20:
                g_mat = (z_tr.T @ z_tr) / float(n_obs)
                c_vec = (z_tr.T @ y_tr) / float(n_obs)
                evals, evecs = torch.linalg.eigh(g_mat)
                evals = torch.clamp(evals, min=0.0)
                proj = evecs.T @ c_vec  # (P,)
                # Solve all lambdas simultaneously: beta has shape (P, L)
                inv_diag = proj.unsqueeze(1) / (evals.unsqueeze(1) + lam_vec.unsqueeze(0))
                betas = evecs @ inv_diag  # (P, L)

                pred_end = min(t_len, t + retrain_every)
                z_pred = z_all[t:pred_end]  # (B, A, P)
                raw_p = torch.einsum("bap,pl->lba", z_pred, betas)
                v_pred = valid_x[t:pred_end].unsqueeze(0)
                preds[:, t:pred_end, :] = torch.where(v_pred, raw_p, torch.full_like(raw_p, float("nan")))

            t += retrain_every

        return RffRidgeResult(
            lambdas=lam_tuple,
            n_features_rff=n_features_rff,
            gamma=gamma,
            horizon=horizon,
            predictions=preds.to(dtype=out_dt),
            refit_indices=tuple(refits),
        )

    x_np = np.asarray(features, dtype=np.float64)
    r_np = np.asarray(target_returns, dtype=np.float64)
    if x_np.ndim != 3:
        raise ValueError(f"features must have shape (T, A, D), got {x_np.shape}")
    t_len, a_len, d_len = x_np.shape
    if r_np.shape != (t_len, a_len):
        raise ValueError(f"target_returns shape {r_np.shape} does not match {(t_len, a_len)}")

    y_np = _compute_forward_horizon_targets_np(r_np, horizon, cross_sectional_demean=cross_sectional_demean_target)

    rng = np.random.default_rng(seed)
    omega_np = rng.normal(0.0, math.sqrt(2.0 * gamma), size=(d_len, n_features_rff))
    bias_np = rng.uniform(0.0, 2.0 * math.pi, size=(n_features_rff,))
    scale = math.sqrt(2.0 / float(n_features_rff))

    valid_x = np.all(np.isfinite(x_np), axis=-1)
    clean_x = np.where(valid_x[:, :, None], np.clip(x_np, -clip_features, clip_features), 0.0)
    z_all = scale * np.cos(clean_x @ omega_np + bias_np)

    l_count = len(lam_tuple)
    lam_vec = np.asarray(lam_tuple, dtype=np.float64)
    preds_np = np.full((l_count, t_len, a_len), np.nan, dtype=np.float64)
    refits_np: list[int] = []

    t = min_train_sessions
    while t < t_len:
        tr_end = t - horizon + 1
        tr_start = 0 if train_window is None else max(0, tr_end - train_window)
        if tr_end - tr_start < min_train_sessions - horizon:
            t += retrain_every
            continue
        refits_np.append(t)

        mask_tr = valid_x[tr_start:tr_end] & np.isfinite(y_np[tr_start:tr_end])
        z_tr = z_all[tr_start:tr_end][mask_tr]
        y_tr = y_np[tr_start:tr_end][mask_tr]
        n_obs = len(y_tr)
        if n_obs >= 20:
            g_mat = (z_tr.T @ z_tr) / float(n_obs)
            c_vec = (z_tr.T @ y_tr) / float(n_obs)
            evals, evecs = np.linalg.eigh(g_mat)
            evals = np.maximum(evals, 0.0)
            proj = evecs.T @ c_vec
            inv_diag = proj[:, None] / (evals[:, None] + lam_vec[None, :])
            betas = evecs @ inv_diag  # (P, L)

            pred_end = min(t_len, t + retrain_every)
            z_pred = z_all[t:pred_end]
            raw_p = np.einsum("bap,pl->lba", z_pred, betas)
            v_pred = valid_x[t:pred_end][None, :, :]
            preds_np[:, t:pred_end, :] = np.where(v_pred, raw_p, np.nan)

        t += retrain_every

    return RffRidgeResult(
        lambdas=lam_tuple,
        n_features_rff=n_features_rff,
        gamma=gamma,
        horizon=horizon,
        predictions=preds_np,
        refit_indices=tuple(refits_np),
    )
