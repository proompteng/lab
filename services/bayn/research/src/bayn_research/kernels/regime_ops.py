"""Strictly causal GPU/Triton/CPU cross-sectional dispersion, correlation, and batched CPCV kernels.

Every kernel in this module enforces zero lookahead: perturbing any observation at
bar `t + 1` leaves all outputs at bar `<= t` bitwise identical.
"""

from __future__ import annotations

import math
from collections.abc import Mapping, Sequence
from dataclasses import dataclass
from typing import Any

import numpy as np

from bayn_research.kernels.gpu_ops import (
    ANNUAL_SESSIONS,
    TRITON_KERNEL_REGISTRY,
    _is_torch_tensor,
    _rolling_mean_causal_np,
    _rolling_mean_causal_torch,
    _rolling_zscore_causal_np,
    _rolling_zscore_causal_torch,
    garman_klass_vol,
    has_triton,
    resolve_device,
)
from bayn_research.validation.cpcv import (
    DEFAULT_COST_SURFACE_BPS,
    compute_pbo,
    deflated_sharpe_ratio,
    generate_cpcv_splits,
)

try:
    import torch  # type: ignore[import-not-found]
except ImportError:  # pragma: no cover - optional GPU accelerator
    torch = None  # type: ignore[assignment]

try:
    import triton  # type: ignore[import-not-found]
    import triton.language as tl  # type: ignore[import-not-found]
except ImportError:  # pragma: no cover - optional Triton compiler
    triton = None  # type: ignore[assignment]
    tl = None  # type: ignore[assignment]

DEFAULT_ALPHA13_BORROW_RATE = 0.005  # 50 bp/yr short borrow


if triton is not None and tl is not None:  # pragma: no cover - CUDA/Triton GPU path

    @triton.jit
    def _triton_cs_dispersion_kernel(
        returns_ptr,
        mean_ptr,
        disp_ptr,
        n_assets,
        min_valid,
        stride_t,
        BLOCK_SIZE: tl.constexpr,
    ):
        """Fused two-pass cross-sectional mean & ddof=1 std across `A` assets per bar `t`."""
        row = tl.program_id(axis=0)
        row_offset = row * stride_t

        sum_x = tl.zeros((), dtype=tl.float64)
        valid_cnt = tl.zeros((), dtype=tl.float64)
        for col_start in range(0, n_assets, BLOCK_SIZE):
            cols = col_start + tl.arange(0, BLOCK_SIZE)
            mask = cols < n_assets
            x = tl.load(returns_ptr + row_offset + cols, mask=mask, other=0.0).to(tl.float64)
            is_valid = mask & (x == x) & (tl.abs(x) < float("inf"))
            sum_x += tl.sum(tl.where(is_valid, x, 0.0), axis=0)
            valid_cnt += tl.sum(tl.where(is_valid, 1.0, 0.0), axis=0)

        has_mean = valid_cnt >= 1.0
        safe_cnt = tl.where(has_mean, valid_cnt, 1.0)
        mean_val = tl.where(has_mean, sum_x / safe_cnt, float("nan"))
        tl.store(mean_ptr + row, mean_val)

        sum_sq = tl.zeros((), dtype=tl.float64)
        for col_start in range(0, n_assets, BLOCK_SIZE):
            cols = col_start + tl.arange(0, BLOCK_SIZE)
            mask = cols < n_assets
            x = tl.load(returns_ptr + row_offset + cols, mask=mask, other=0.0).to(tl.float64)
            is_valid = mask & (x == x) & (tl.abs(x) < float("inf"))
            diff = tl.where(is_valid, x - mean_val, 0.0)
            sum_sq += tl.sum(diff * diff, axis=0)

        has_disp = valid_cnt >= min_valid
        denom = tl.where(valid_cnt > 1.0, valid_cnt - 1.0, 1.0)
        disp_val = tl.where(has_disp, tl.sqrt(tl.maximum(sum_sq / denom, 0.0)), float("nan"))
        tl.store(disp_ptr + row, disp_val)

    TRITON_KERNEL_REGISTRY["cross_sectional_dispersion"] = _triton_cs_dispersion_kernel


@dataclass(frozen=True)
class StockDispersionRegime:
    """Strictly causal cross-sectional dispersion, implied correlation proxy, and GK term structure."""

    daily_dispersion: Any  # (T,) cross-sectional std (ddof=1) of stock returns
    rolling_dispersion: Any  # (T,) causal rolling mean of daily_dispersion
    dispersion_zscore: Any  # (T,) causal rolling z-score of daily_dispersion
    index_vol: Any  # (T,) causal rolling annualized realized vol of index
    mean_stock_vol: Any  # (T,) causal rolling RMS annualized stock vol sqrt(mean(sigma_i^2))
    implied_corr_proxy: Any  # (T,) causal sigma_index^2 / mean(sigma_i^2)
    gk_fast: Any | None = None  # (T, A) causal fast Garman-Klass vol
    gk_slow: Any | None = None  # (T, A) causal slow Garman-Klass vol
    gk_term_ratio: Any | None = None  # (T, A) causal gk_fast / gk_slow
    mean_gk_term_ratio: Any | None = None  # (T,) cross-sectional mean of gk_term_ratio


def _rolling_var_causal_np(values: np.ndarray, valid_mask: np.ndarray, window: int) -> np.ndarray:
    """Strictly causal trailing rolling sample variance (ddof=1) requiring all `window` bars valid."""
    t_len, a_len = values.shape
    out = np.full((t_len, a_len), np.nan, dtype=np.float64)
    if t_len < window:
        return out
    clean = np.where(valid_mask, values, 0.0)
    win_vals = np.lib.stride_tricks.sliding_window_view(clean, window_shape=window, axis=0)
    win_valid = np.lib.stride_tricks.sliding_window_view(valid_mask, window_shape=window, axis=0)
    all_valid = np.all(win_valid, axis=-1)
    variances = np.var(win_vals, axis=-1, ddof=1)
    out[window - 1 :] = np.where(all_valid, variances, np.nan)
    return out


def _rolling_var_causal_torch(values: Any, valid_mask: Any, window: int) -> Any:  # pragma: no cover - PyTorch path
    t_len, a_len = values.shape
    out = torch.full((t_len, a_len), float("nan"), dtype=torch.float64, device=values.device)
    if t_len < window:
        return out
    clean = torch.where(valid_mask, values, torch.zeros_like(values))
    win_vals = clean.unfold(dimension=0, size=window, step=1)
    win_valid = valid_mask.unfold(dimension=0, size=window, step=1)
    all_valid = torch.all(win_valid, dim=-1)
    variances = torch.var(win_vals, dim=-1, unbiased=True)
    out[window - 1 :] = torch.where(all_valid, variances, torch.full_like(variances, float("nan")))
    return out


def _cross_sectional_mean_and_std_np(returns: np.ndarray, min_valid_assets: int) -> tuple[np.ndarray, np.ndarray]:
    valid = np.isfinite(returns)
    counts = np.sum(valid, axis=1)
    clean = np.where(valid, returns, 0.0)
    safe_cnt = np.where(counts > 0, counts, 1)
    means = np.where(counts > 0, np.sum(clean, axis=1) / safe_cnt, np.nan)
    centered = np.where(valid, returns - np.where(np.isfinite(means), means, 0.0)[:, None], 0.0)
    sum_sq = np.sum(centered * centered, axis=1)
    denom = np.where(counts > 1, counts - 1, 1)
    disp = np.where(counts >= min_valid_assets, np.sqrt(np.maximum(sum_sq / denom, 0.0)), np.nan)
    return means, disp


def _cross_sectional_mean_and_std_torch(
    returns: Any,
    min_valid_assets: int,
) -> tuple[Any, Any]:  # pragma: no cover - PyTorch path
    t_len, a_len = returns.shape
    if (
        has_triton()
        and "cross_sectional_dispersion" in TRITON_KERNEL_REGISTRY
        and returns.is_cuda
        and t_len > 0
        and a_len > 0
    ):
        r_c = returns.contiguous()
        means = torch.empty((t_len,), dtype=torch.float64, device=r_c.device, memory_format=torch.contiguous_format)
        disp = torch.empty((t_len,), dtype=torch.float64, device=r_c.device, memory_format=torch.contiguous_format)
        block_size = 256 if a_len > 128 else 128
        TRITON_KERNEL_REGISTRY["cross_sectional_dispersion"][(t_len,)](
            r_c,
            means,
            disp,
            a_len,
            min_valid_assets,
            r_c.stride(0),
            BLOCK_SIZE=block_size,
        )
        return means, disp

    valid = torch.isfinite(returns)
    counts = torch.sum(valid, dim=1)
    clean = torch.where(valid, returns, torch.zeros_like(returns))
    safe_cnt = torch.clamp(counts, min=1).to(dtype=torch.float64)
    means = torch.where(
        counts > 0,
        torch.sum(clean, dim=1) / safe_cnt,
        torch.full((t_len,), float("nan"), dtype=torch.float64, device=returns.device),
    )
    safe_means = torch.where(torch.isfinite(means), means, torch.zeros_like(means))
    centered = torch.where(valid, returns - safe_means.unsqueeze(1), torch.zeros_like(returns))
    sum_sq = torch.sum(centered * centered, dim=1)
    denom = torch.clamp(counts - 1, min=1).to(dtype=torch.float64)
    disp = torch.where(
        counts >= min_valid_assets,
        torch.sqrt(torch.clamp(sum_sq / denom, min=0.0)),
        torch.full((t_len,), float("nan"), dtype=torch.float64, device=returns.device),
    )
    return means, disp


def stock_dispersion_regime(
    returns: Any,
    *,
    index_returns: Any | None = None,
    opens: Any | None = None,
    highs: Any | None = None,
    lows: Any | None = None,
    closes: Any | None = None,
    disp_window: int = 20,
    corr_window: int = 20,
    gk_fast_window: int = 5,
    gk_slow_window: int = 60,
    annualization: int = ANNUAL_SESSIONS,
    min_valid_assets: int = 2,
    eps: float = 1e-12,
) -> StockDispersionRegime:
    """Compute strictly causal dispersion, realized correlation proxy, and GK vol term-structure.

    - `daily_dispersion[t]`: cross-sectional `std(returns[t], ddof=1)` across valid assets.
    - `rolling_dispersion[t]` / `dispersion_zscore[t]`: trailing `disp_window` mean and z-score.
    - `implied_corr_proxy[t]`: `sigma_index^2 / mean(sigma_i^2)` over trailing `corr_window`.
    - `gk_term_ratio[t, i]`: `GK(gk_fast_window) / GK(gk_slow_window)` when OHLC arrays are provided.

    Supports both `np.ndarray` and `torch.Tensor` (CPU/CUDA, `float32`/`float64`). Dispatches
    the cross-sectional dispersion reduction through a fused Triton kernel on CUDA when available.
    """
    if disp_window < 2:
        raise ValueError(f"disp_window must be >= 2, got {disp_window}")
    if corr_window < 2:
        raise ValueError(f"corr_window must be >= 2, got {corr_window}")
    if gk_fast_window < 1 or gk_slow_window < 1:
        raise ValueError(f"gk_fast_window and gk_slow_window must be >= 1, got {(gk_fast_window, gk_slow_window)}")
    if annualization <= 0:
        raise ValueError(f"annualization must be > 0, got {annualization}")
    if min_valid_assets < 2:
        raise ValueError(f"min_valid_assets must be >= 2, got {min_valid_assets}")

    ohlc_args = (opens, highs, lows, closes)
    has_any_ohlc = any(x is not None for x in ohlc_args)
    if has_any_ohlc and not all(x is not None for x in ohlc_args):
        raise ValueError("opens, highs, lows, and closes must either all be provided or all be None")

    if _is_torch_tensor(returns):  # pragma: no cover - PyTorch GPU/CPU path
        if returns.ndim != 2:
            raise ValueError(f"returns must have shape (T, A), got {tuple(returns.shape)}")
        out_dtype = returns.dtype
        r = returns.to(dtype=torch.float64)
        t_len, a_len = r.shape
        cs_mean, daily_disp = _cross_sectional_mean_and_std_torch(r, min_valid_assets)

        disp_2d = daily_disp.unsqueeze(1)
        disp_valid = torch.isfinite(disp_2d)
        rolling_disp = _rolling_mean_causal_torch(disp_2d, disp_valid, disp_window).squeeze(1)
        disp_z = _rolling_zscore_causal_torch(disp_2d, disp_valid, disp_window, eps).squeeze(1)

        if index_returns is None:
            idx_r = cs_mean
        else:
            idx_r = torch.as_tensor(index_returns, dtype=torch.float64, device=r.device)
            if idx_r.shape != (t_len,):
                raise ValueError(f"index_returns must have shape ({t_len},), got {tuple(idx_r.shape)}")

        idx_2d = idx_r.unsqueeze(1)
        idx_var = _rolling_var_causal_torch(idx_2d, torch.isfinite(idx_2d), corr_window).squeeze(1)
        stock_var = _rolling_var_causal_torch(r, torch.isfinite(r), corr_window)
        sv_valid = torch.isfinite(stock_var)
        sv_cnt = torch.sum(sv_valid, dim=1)
        sv_sum = torch.sum(torch.where(sv_valid, stock_var, torch.zeros_like(stock_var)), dim=1)
        safe_sv_cnt = torch.clamp(sv_cnt, min=1).to(dtype=torch.float64)
        mean_stock_var = torch.where(
            sv_cnt >= min_valid_assets,
            sv_sum / safe_sv_cnt,
            torch.full((t_len,), float("nan"), dtype=torch.float64, device=r.device),
        )

        index_vol = torch.sqrt(torch.clamp(idx_var, min=0.0) * float(annualization))
        index_vol = torch.where(torch.isfinite(idx_var), index_vol, torch.full_like(index_vol, float("nan")))
        mean_stock_vol = torch.sqrt(torch.clamp(mean_stock_var, min=0.0) * float(annualization))
        mean_stock_vol = torch.where(
            torch.isfinite(mean_stock_var),
            mean_stock_vol,
            torch.full_like(mean_stock_vol, float("nan")),
        )
        valid_ratio = torch.isfinite(idx_var) & torch.isfinite(mean_stock_var) & (mean_stock_var > eps)
        safe_denom = torch.where(valid_ratio, mean_stock_var, torch.ones_like(mean_stock_var))
        implied_corr = torch.where(
            valid_ratio,
            idx_var / safe_denom,
            torch.full((t_len,), float("nan"), dtype=torch.float64, device=r.device),
        )

        gk_fast = gk_slow = gk_ratio = mean_gk_ratio = None
        if has_any_ohlc:
            o_t = torch.as_tensor(opens, dtype=torch.float64, device=r.device)
            h_t = torch.as_tensor(highs, dtype=torch.float64, device=r.device)
            lo_t = torch.as_tensor(lows, dtype=torch.float64, device=r.device)
            c_t = torch.as_tensor(closes, dtype=torch.float64, device=r.device)
            if not (o_t.shape == h_t.shape == lo_t.shape == c_t.shape == (t_len, a_len)):
                raise ValueError("opens, highs, lows, closes must match returns shape (T, A)")
            gk_fast = garman_klass_vol(o_t, h_t, lo_t, c_t, window=gk_fast_window, annualization=annualization)
            gk_slow = garman_klass_vol(o_t, h_t, lo_t, c_t, window=gk_slow_window, annualization=annualization)
            ratio_valid = torch.isfinite(gk_fast) & torch.isfinite(gk_slow) & (gk_slow > eps)
            safe_slow = torch.where(ratio_valid, gk_slow, torch.ones_like(gk_slow))
            gk_ratio = torch.where(ratio_valid, gk_fast / safe_slow, torch.full_like(gk_fast, float("nan")))
            r_cnt = torch.sum(ratio_valid, dim=1)
            r_sum = torch.sum(torch.where(ratio_valid, gk_ratio, torch.zeros_like(gk_ratio)), dim=1)
            mean_gk_ratio = torch.where(
                r_cnt >= 1,
                r_sum / torch.clamp(r_cnt, min=1).to(dtype=torch.float64),
                torch.full((t_len,), float("nan"), dtype=torch.float64, device=r.device),
            )
            gk_fast = gk_fast.to(dtype=out_dtype)
            gk_slow = gk_slow.to(dtype=out_dtype)
            gk_ratio = gk_ratio.to(dtype=out_dtype)
            mean_gk_ratio = mean_gk_ratio.to(dtype=out_dtype)

        return StockDispersionRegime(
            daily_dispersion=daily_disp.to(dtype=out_dtype),
            rolling_dispersion=rolling_disp.to(dtype=out_dtype),
            dispersion_zscore=disp_z.to(dtype=out_dtype),
            index_vol=index_vol.to(dtype=out_dtype),
            mean_stock_vol=mean_stock_vol.to(dtype=out_dtype),
            implied_corr_proxy=implied_corr.to(dtype=out_dtype),
            gk_fast=gk_fast,
            gk_slow=gk_slow,
            gk_term_ratio=gk_ratio,
            mean_gk_term_ratio=mean_gk_ratio,
        )

    r_np = np.asarray(returns, dtype=np.float64)
    if r_np.ndim != 2:
        raise ValueError(f"returns must have shape (T, A), got {r_np.shape}")
    t_len, a_len = r_np.shape
    cs_mean_np, daily_disp_np = _cross_sectional_mean_and_std_np(r_np, min_valid_assets)

    disp_2d_np = daily_disp_np[:, None]
    disp_valid_np = np.isfinite(disp_2d_np)
    rolling_disp_np = _rolling_mean_causal_np(disp_2d_np, disp_valid_np, disp_window)[:, 0]
    disp_z_np = _rolling_zscore_causal_np(disp_2d_np, disp_valid_np, disp_window, eps)[:, 0]

    if index_returns is None:
        idx_np = cs_mean_np
    else:
        idx_np = np.asarray(index_returns, dtype=np.float64)
        if idx_np.shape != (t_len,):
            raise ValueError(f"index_returns must have shape ({t_len},), got {idx_np.shape}")

    idx_2d_np = idx_np[:, None]
    idx_var_np = _rolling_var_causal_np(idx_2d_np, np.isfinite(idx_2d_np), corr_window)[:, 0]
    stock_var_np = _rolling_var_causal_np(r_np, np.isfinite(r_np), corr_window)
    sv_valid_np = np.isfinite(stock_var_np)
    sv_cnt_np = np.sum(sv_valid_np, axis=1)
    sv_sum_np = np.sum(np.where(sv_valid_np, stock_var_np, 0.0), axis=1)
    safe_sv_cnt_np = np.where(sv_cnt_np > 0, sv_cnt_np, 1)
    mean_stock_var_np = np.where(sv_cnt_np >= min_valid_assets, sv_sum_np / safe_sv_cnt_np, np.nan)

    with np.errstate(invalid="ignore"):
        index_vol_np = np.where(
            np.isfinite(idx_var_np),
            np.sqrt(np.maximum(idx_var_np, 0.0) * float(annualization)),
            np.nan,
        )
        mean_stock_vol_np = np.where(
            np.isfinite(mean_stock_var_np),
            np.sqrt(np.maximum(mean_stock_var_np, 0.0) * float(annualization)),
            np.nan,
        )
    valid_ratio_np = np.isfinite(idx_var_np) & np.isfinite(mean_stock_var_np) & (mean_stock_var_np > eps)
    safe_denom_np = np.where(valid_ratio_np, mean_stock_var_np, 1.0)
    implied_corr_np = np.where(valid_ratio_np, idx_var_np / safe_denom_np, np.nan)

    gk_fast_np = gk_slow_np = gk_ratio_np = mean_gk_ratio_np = None
    if has_any_ohlc:
        o_np = np.asarray(opens, dtype=np.float64)
        h_np = np.asarray(highs, dtype=np.float64)
        l_np = np.asarray(lows, dtype=np.float64)
        c_np = np.asarray(closes, dtype=np.float64)
        if not (o_np.shape == h_np.shape == l_np.shape == c_np.shape == (t_len, a_len)):
            raise ValueError("opens, highs, lows, closes must match returns shape (T, A)")
        gk_fast_np = garman_klass_vol(o_np, h_np, l_np, c_np, window=gk_fast_window, annualization=annualization)
        gk_slow_np = garman_klass_vol(o_np, h_np, l_np, c_np, window=gk_slow_window, annualization=annualization)
        ratio_valid_np = np.isfinite(gk_fast_np) & np.isfinite(gk_slow_np) & (gk_slow_np > eps)
        safe_slow_np = np.where(ratio_valid_np, gk_slow_np, 1.0)
        gk_ratio_np = np.where(ratio_valid_np, gk_fast_np / safe_slow_np, np.nan)
        r_cnt_np = np.sum(ratio_valid_np, axis=1)
        r_sum_np = np.sum(np.where(ratio_valid_np, gk_ratio_np, 0.0), axis=1)
        mean_gk_ratio_np = np.where(r_cnt_np >= 1, r_sum_np / np.where(r_cnt_np > 0, r_cnt_np, 1), np.nan)

    return StockDispersionRegime(
        daily_dispersion=daily_disp_np,
        rolling_dispersion=rolling_disp_np,
        dispersion_zscore=disp_z_np,
        index_vol=index_vol_np,
        mean_stock_vol=mean_stock_vol_np,
        implied_corr_proxy=implied_corr_np,
        gk_fast=gk_fast_np,
        gk_slow=gk_slow_np,
        gk_term_ratio=gk_ratio_np,
        mean_gk_term_ratio=mean_gk_ratio_np,
    )


@dataclass(frozen=True)
class BatchedCpcvResult:
    """Vectorized multi-cost portfolio + Purged CPCV summary for `C` candidates simultaneously."""

    candidate_ids: tuple[str, ...]
    cost_bps: tuple[int, ...]
    short_borrow_annual_rate: float
    device: str
    sharpe: np.ndarray  # (C, K)
    cagr: np.ndarray  # (C, K)
    max_drawdown: np.ndarray  # (C, K)
    annual_turnover: np.ndarray  # (C,) one-way annualized turnover
    daily_turnover: np.ndarray  # (C,) mean daily half-L1 turnover
    annual_short_borrow_drag: np.ndarray  # (C,)
    dsr: np.ndarray  # (C, K)
    pbo_by_cost: dict[int, float | None]
    pbo_selection: float | None
    pbo_stress: float | None
    cpcv_median_oos_sharpe: np.ndarray  # (C, K)
    cpcv_min_oos_sharpe: np.ndarray  # (C, K)
    baseline_correlations: dict[str, np.ndarray]  # key -> (C,) at selection_cost_bp
    net_returns: np.ndarray | None = None  # (C, K, T) when return_net_returns=True


def _simulate_batched_torch(
    weights_t: Any,
    returns_t: Any,
    rebalance_mask_t: Any | None,
    cost_bps: tuple[int, ...],
    short_borrow_annual_rate: float,
) -> tuple[Any, Any, Any]:  # pragma: no cover - PyTorch GPU/CPU path
    """Vectorized causal drifted-weight + cost + short-borrow simulator on PyTorch GPU/CPU."""
    c_count, t_len, a_len = weights_t.shape
    dtype = weights_t.dtype
    device = weights_t.device
    valid_ret = torch.isfinite(returns_t)
    has_missing_ret = not bool(torch.all(valid_ret).item())
    clean_ret = torch.where(valid_ret, returns_t, torch.zeros_like(returns_t))

    if rebalance_mask_t is None:
        # Loop-free exact GPU path when every bar rebalances to `weights_t[:, t, :]`
        w_held = torch.zeros_like(weights_t)
        if t_len > 1:
            w_held[:, 1:, :] = weights_t[:, :-1, :]
        if has_missing_ret:
            missing = (~valid_ret).unsqueeze(0)
            held_missing = (torch.abs(w_held) > 0.0) & missing
            if bool(torch.any(held_missing).item()):
                bad_c, bad_t, bad_a = torch.nonzero(held_missing, as_tuple=False)[0].tolist()
                raise ValueError(
                    f"Missing return for held asset {int(bad_a)} on index {int(bad_t)} (candidate index {int(bad_c)})"
                )
            target_missing = (torch.abs(weights_t) > 0.0) & missing
            if bool(torch.any(target_missing).item()):
                bad_c, bad_t, bad_a = torch.nonzero(target_missing, as_tuple=False)[0].tolist()
                raise ValueError(
                    f"Missing mark or return for targeted asset {int(bad_a)} on index {int(bad_t)} "
                    f"(candidate index {int(bad_c)})"
                )
        gross = torch.einsum("cta,ta->ct", w_held, clean_ret)
        short_notional = torch.sum(torch.clamp(-w_held, min=0.0), dim=-1)
        denom = 1.0 + gross
        valid_denom = denom > 1e-12
        safe_denom = torch.where(valid_denom, denom, torch.ones_like(denom))
        w_drifted = torch.where(
            valid_denom.unsqueeze(-1),
            w_held * (1.0 + clean_ret.unsqueeze(0)) / safe_denom.unsqueeze(-1),
            torch.zeros_like(w_held),
        )
        traded_notional = torch.sum(torch.abs(weights_t - w_drifted), dim=-1)
    else:
        day_has_missing = (~torch.all(valid_ret, dim=1)).detach().cpu().tolist() if has_missing_ret else None
        w_curr = torch.zeros((c_count, a_len), dtype=dtype, device=device)
        gross = torch.empty((c_count, t_len), dtype=dtype, device=device)
        traded_notional = torch.empty((c_count, t_len), dtype=dtype, device=device)
        short_notional = torch.empty((c_count, t_len), dtype=dtype, device=device)
        for t in range(t_len):
            if day_has_missing is not None and day_has_missing[t]:
                missing_t = (~valid_ret[t]).unsqueeze(0)
                held_missing = (torch.abs(w_curr) > 0.0) & missing_t
                if bool(torch.any(held_missing).item()):
                    bad_c, bad_a = torch.nonzero(held_missing, as_tuple=False)[0].tolist()
                    raise ValueError(
                        f"Missing return for held asset {int(bad_a)} on index {t} (candidate index {int(bad_c)})"
                    )
            r_day = clean_ret[t]
            short_notional[:, t] = torch.sum(torch.clamp(-w_curr, min=0.0), dim=-1)
            g_day = torch.sum(w_curr * r_day.unsqueeze(0), dim=-1)
            gross[:, t] = g_day
            denom = 1.0 + g_day
            valid_denom = denom > 1e-12
            safe_denom = torch.where(valid_denom, denom, torch.ones_like(denom))
            w_drifted = torch.where(
                valid_denom.unsqueeze(-1),
                w_curr * (1.0 + r_day.unsqueeze(0)) / safe_denom.unsqueeze(-1),
                torch.zeros_like(w_curr),
            )
            is_reb = rebalance_mask_t[:, t]
            target_day = weights_t[:, t, :]
            if day_has_missing is not None and day_has_missing[t]:
                target_missing = is_reb.unsqueeze(-1) & (torch.abs(target_day) > 0.0) & (~valid_ret[t]).unsqueeze(0)
                if bool(torch.any(target_missing).item()):
                    bad_c, bad_a = torch.nonzero(target_missing, as_tuple=False)[0].tolist()
                    raise ValueError(
                        f"Missing mark or return for targeted asset {int(bad_a)} on index {t} "
                        f"(candidate index {int(bad_c)})"
                    )
            day_traded = torch.sum(torch.abs(target_day - w_drifted), dim=-1)
            traded_notional[:, t] = torch.where(is_reb, day_traded, torch.zeros_like(day_traded))
            w_curr = torch.where(is_reb.unsqueeze(-1), target_day, w_drifted)

    daily_turnover = 0.5 * traded_notional
    daily_borrow = short_notional * (short_borrow_annual_rate / float(ANNUAL_SESSIONS))
    cost_vec = torch.tensor([bp / 10_000.0 for bp in cost_bps], dtype=dtype, device=device)
    net = gross.unsqueeze(1) - daily_borrow.unsqueeze(1) - cost_vec.view(1, -1, 1) * traded_notional.unsqueeze(1)
    return net, daily_turnover, short_notional


def _simulate_batched_np(
    weights_np: np.ndarray,
    returns_np: np.ndarray,
    rebalance_mask_np: np.ndarray | None,
    cost_bps: tuple[int, ...],
    short_borrow_annual_rate: float,
) -> tuple[np.ndarray, np.ndarray, np.ndarray]:
    c_count, t_len, a_len = weights_np.shape
    valid_ret = np.isfinite(returns_np)
    has_missing_ret = not bool(np.all(valid_ret))
    clean_ret = np.where(valid_ret, returns_np, 0.0)

    if rebalance_mask_np is None:
        w_held = np.zeros_like(weights_np)
        if t_len > 1:
            w_held[:, 1:, :] = weights_np[:, :-1, :]
        if has_missing_ret:
            missing = (~valid_ret)[None, :, :]
            held_missing = (np.abs(w_held) > 0.0) & missing
            if np.any(held_missing):
                bad_c, bad_t, bad_a = np.argwhere(held_missing)[0].tolist()
                raise ValueError(
                    f"Missing return for held asset {int(bad_a)} on index {int(bad_t)} (candidate index {int(bad_c)})"
                )
            target_missing = (np.abs(weights_np) > 0.0) & missing
            if np.any(target_missing):
                bad_c, bad_t, bad_a = np.argwhere(target_missing)[0].tolist()
                raise ValueError(
                    f"Missing mark or return for targeted asset {int(bad_a)} on index {int(bad_t)} "
                    f"(candidate index {int(bad_c)})"
                )
        gross = np.einsum("cta,ta->ct", w_held, clean_ret)
        short_notional = np.sum(np.maximum(-w_held, 0.0), axis=-1)
        denom = 1.0 + gross
        valid_denom = denom > 1e-12
        safe_denom = np.where(valid_denom, denom, 1.0)
        w_drifted = np.where(
            valid_denom[:, :, None],
            w_held * (1.0 + clean_ret[None, :, :]) / safe_denom[:, :, None],
            0.0,
        )
        traded_notional = np.sum(np.abs(weights_np - w_drifted), axis=-1)
    else:
        day_has_missing = ~np.all(valid_ret, axis=1) if has_missing_ret else None
        w_curr = np.zeros((c_count, a_len), dtype=np.float64)
        gross = np.empty((c_count, t_len), dtype=np.float64)
        traded_notional = np.empty((c_count, t_len), dtype=np.float64)
        short_notional = np.empty((c_count, t_len), dtype=np.float64)
        for t in range(t_len):
            if day_has_missing is not None and bool(day_has_missing[t]):
                held_missing = (np.abs(w_curr) > 0.0) & (~valid_ret[t])[None, :]
                if np.any(held_missing):
                    bad_c, bad_a = np.argwhere(held_missing)[0].tolist()
                    raise ValueError(
                        f"Missing return for held asset {int(bad_a)} on index {t} (candidate index {int(bad_c)})"
                    )
            r_day = clean_ret[t]
            short_notional[:, t] = np.sum(np.maximum(-w_curr, 0.0), axis=-1)
            g_day = np.sum(w_curr * r_day[None, :], axis=-1)
            gross[:, t] = g_day
            denom = 1.0 + g_day
            valid_denom = denom > 1e-12
            safe_denom = np.where(valid_denom, denom, 1.0)
            w_drifted = np.where(
                valid_denom[:, None],
                w_curr * (1.0 + r_day[None, :]) / safe_denom[:, None],
                0.0,
            )
            is_reb = rebalance_mask_np[:, t]
            target_day = weights_np[:, t, :]
            if day_has_missing is not None and bool(day_has_missing[t]):
                target_missing = is_reb[:, None] & (np.abs(target_day) > 0.0) & (~valid_ret[t])[None, :]
                if np.any(target_missing):
                    bad_c, bad_a = np.argwhere(target_missing)[0].tolist()
                    raise ValueError(
                        f"Missing mark or return for targeted asset {int(bad_a)} on index {t} "
                        f"(candidate index {int(bad_c)})"
                    )
            day_traded = np.sum(np.abs(target_day - w_drifted), axis=-1)
            traded_notional[:, t] = np.where(is_reb, day_traded, 0.0)
            w_curr = np.where(is_reb[:, None], target_day, w_drifted)

    daily_turnover = 0.5 * traded_notional
    daily_borrow = short_notional * (short_borrow_annual_rate / float(ANNUAL_SESSIONS))
    cost_vec = np.array([bp / 10_000.0 for bp in cost_bps], dtype=np.float64)
    net = gross[:, None, :] - daily_borrow[:, None, :] - cost_vec[None, :, None] * traded_notional[:, None, :]
    return net, daily_turnover, short_notional


def _batched_sharpe_np(series: np.ndarray) -> np.ndarray:
    """Compute annualized Sharpe along the last axis (`ddof=1`)."""
    if series.shape[-1] < 2:
        return np.full(series.shape[:-1], np.nan, dtype=np.float64)
    means = np.mean(series, axis=-1)
    stds = np.std(series, axis=-1, ddof=1)
    valid = np.all(np.isfinite(series), axis=-1) & (stds > 0.0)
    safe_stds = np.where(valid, stds, 1.0)
    return np.where(valid, (means / safe_stds) * math.sqrt(ANNUAL_SESSIONS), np.nan)


def _batched_sharpe_torch(series: Any) -> Any:  # pragma: no cover - PyTorch path
    if series.shape[-1] < 2:
        return torch.full(series.shape[:-1], float("nan"), dtype=torch.float64, device=series.device)
    s64 = series.to(dtype=torch.float64)
    means = torch.mean(s64, dim=-1)
    stds = torch.std(s64, dim=-1, unbiased=True)
    valid = torch.all(torch.isfinite(s64), dim=-1) & (stds > 0.0)
    safe_stds = torch.where(valid, stds, torch.ones_like(stds))
    return torch.where(valid, (means / safe_stds) * math.sqrt(ANNUAL_SESSIONS), torch.full_like(means, float("nan")))


def batched_cpcv_portfolio_eval(
    weights: Any,
    asset_returns: Any,
    *,
    rebalance_mask: Any | None = None,
    cost_bps: tuple[int, ...] = DEFAULT_COST_SURFACE_BPS,
    short_borrow_annual_rate: float = DEFAULT_ALPHA13_BORROW_RATE,
    n_groups: int = 6,
    k_test_groups: int = 2,
    purge_sessions: int = 20,
    embargo_sessions: int = 5,
    selection_cost_bp: int = 5,
    stress_cost_bp: int = 10,
    candidate_ids: Sequence[str] | None = None,
    baselines: Mapping[str, Any] | None = None,
    device: str = "auto",
    return_net_returns: bool = True,
) -> BatchedCpcvResult:
    """Evaluate `C` candidate weight tensors `(C, T, A)` simultaneously across costs + Purged CPCV.

    Strictly causal convention: `weights[:, t, :]` is the target weight set at the close of bar `t`
    and earns `asset_returns[t + 1]`, with exact drifted weights between rebalances, full per-side
    traded-notional transaction costs (`2/5/10/15/25 bp`), and daily short-borrow drag (`50 bp/yr`
    default). Returns exact Sharpe, CAGR, MaxDD, turnover, PBO, and DSR per candidate.
    """
    if not cost_bps:
        raise ValueError("cost_bps must be non-empty")
    if any(bp < 0 for bp in cost_bps):
        raise ValueError(f"cost_bps entries must be non-negative, got {cost_bps}")
    if selection_cost_bp not in cost_bps or stress_cost_bp not in cost_bps:
        raise ValueError("selection_cost_bp and stress_cost_bp must be present in cost_bps")
    if not math.isfinite(short_borrow_annual_rate) or short_borrow_annual_rate < 0.0:
        raise ValueError(f"short_borrow_annual_rate must be non-negative and finite, got {short_borrow_annual_rate}")

    use_torch = False
    device_label = "numpy-cpu"
    torch_dev: Any = None
    if _is_torch_tensor(weights) or _is_torch_tensor(asset_returns):
        use_torch = True
        ref_t = weights if _is_torch_tensor(weights) else asset_returns
        torch_dev = ref_t.device
        device_label = str(torch_dev)
    elif device != "cpu":
        device_label, torch_dev = resolve_device(device)
        use_torch = torch_dev is not None

    if use_torch:  # pragma: no cover - PyTorch GPU/CPU path
        w_t = torch.as_tensor(weights, device=torch_dev)
        if w_t.ndim == 2:
            w_t = w_t.unsqueeze(0)
        if w_t.ndim != 3:
            raise ValueError(f"weights must be 2D (T, A) or 3D (C, T, A), got shape {tuple(w_t.shape)}")
        w_t = w_t.to(dtype=torch.float64 if w_t.dtype == torch.float64 else torch.float32)
        c_count, t_len, a_len = w_t.shape
        r_t = torch.as_tensor(asset_returns, dtype=w_t.dtype, device=torch_dev)
        if r_t.shape != (t_len, a_len):
            raise ValueError(f"asset_returns shape {tuple(r_t.shape)} does not match {(t_len, a_len)}")
        if not bool(torch.all(torch.isfinite(w_t)).item()):
            raise ValueError("weights contains non-finite values")

        rm_t = None
        if rebalance_mask is not None:
            rm_t = torch.as_tensor(rebalance_mask, dtype=torch.bool, device=torch_dev)
            if rm_t.ndim == 1:
                rm_t = rm_t.unsqueeze(0).expand(c_count, t_len)
            if rm_t.shape != (c_count, t_len):
                raise ValueError(f"rebalance_mask shape {tuple(rm_t.shape)} does not match {(c_count, t_len)}")

        net_t, daily_to_t, short_notional_t = _simulate_batched_torch(
            w_t, r_t, rm_t, cost_bps, short_borrow_annual_rate
        )
        net_64 = net_t.to(dtype=torch.float64)
        sharpe_np = _batched_sharpe_torch(net_64).detach().cpu().numpy()

        nav_t = torch.cumprod(1.0 + net_64, dim=-1)
        terminal_t = nav_t[:, :, -1]
        years = t_len / float(ANNUAL_SESSIONS)
        cagr_t = torch.where(
            (terminal_t > 0.0) & (years > 0.0),
            torch.pow(torch.clamp(terminal_t, min=1e-30), 1.0 / max(years, 1e-12)) - 1.0,
            torch.full_like(terminal_t, float("nan")),
        )
        ones_pad = torch.ones((c_count, len(cost_bps), 1), dtype=torch.float64, device=torch_dev)
        peaks_t = torch.cummax(torch.cat([ones_pad, nav_t], dim=-1), dim=-1).values[:, :, 1:]
        dd_t = torch.where(peaks_t > 0.0, 1.0 - nav_t / torch.clamp(peaks_t, min=1e-30), torch.ones_like(nav_t))
        max_dd_np = torch.max(dd_t, dim=-1).values.detach().cpu().numpy()
        cagr_np = cagr_t.detach().cpu().numpy()

        mean_daily_to_np = torch.mean(daily_to_t.to(dtype=torch.float64), dim=-1).detach().cpu().numpy()
        ann_borrow_np = (
            torch.mean(short_notional_t.to(dtype=torch.float64), dim=-1).detach().cpu().numpy()
            * short_borrow_annual_rate
        )

        splits = generate_cpcv_splits(
            n_sessions=t_len,
            n_groups=n_groups,
            k_test_groups=k_test_groups,
            purge_sessions=purge_sessions,
            embargo_sessions=embargo_sessions,
        )
        n_splits = len(splits)
        n_costs = len(cost_bps)
        train_sharpes = np.full((n_costs, n_splits, c_count), np.nan, dtype=np.float64)
        test_sharpes = np.full((n_costs, n_splits, c_count), np.nan, dtype=np.float64)
        for s_i, sp in enumerate(splits):
            tr_idx = torch.as_tensor(sp.train_indices, dtype=torch.long, device=torch_dev)
            te_idx = torch.as_tensor(sp.test_indices, dtype=torch.long, device=torch_dev)
            tr_sr = _batched_sharpe_torch(net_64.index_select(dim=2, index=tr_idx))  # (C, K)
            te_sr = _batched_sharpe_torch(net_64.index_select(dim=2, index=te_idx))  # (C, K)
            train_sharpes[:, s_i, :] = tr_sr.T.detach().cpu().numpy()
            test_sharpes[:, s_i, :] = te_sr.T.detach().cpu().numpy()

        net_np = net_64.detach().cpu().numpy()
    else:
        w_np = np.asarray(weights, dtype=np.float64)
        if w_np.ndim == 2:
            w_np = w_np[None, :, :]
        if w_np.ndim != 3:
            raise ValueError(f"weights must be 2D (T, A) or 3D (C, T, A), got shape {w_np.shape}")
        c_count, t_len, a_len = w_np.shape
        r_np = np.asarray(asset_returns, dtype=np.float64)
        if r_np.shape != (t_len, a_len):
            raise ValueError(f"asset_returns shape {r_np.shape} does not match {(t_len, a_len)}")
        if not np.all(np.isfinite(w_np)):
            raise ValueError("weights contains non-finite values")

        rm_np = None
        if rebalance_mask is not None:
            rm_np = np.asarray(rebalance_mask, dtype=bool)
            if rm_np.ndim == 1:
                rm_np = np.broadcast_to(rm_np[None, :], (c_count, t_len))
            if rm_np.shape != (c_count, t_len):
                raise ValueError(f"rebalance_mask shape {rm_np.shape} does not match {(c_count, t_len)}")

        net_np, daily_to_np, short_notional_np = _simulate_batched_np(
            w_np, r_np, rm_np, cost_bps, short_borrow_annual_rate
        )
        sharpe_np = _batched_sharpe_np(net_np)

        nav_np = np.cumprod(1.0 + net_np, axis=-1)
        terminal_np = nav_np[:, :, -1]
        years = t_len / float(ANNUAL_SESSIONS)
        with np.errstate(invalid="ignore"):
            cagr_np = np.where(
                (terminal_np > 0.0) & (years > 0.0),
                np.power(np.maximum(terminal_np, 1e-30), 1.0 / max(years, 1e-12)) - 1.0,
                np.nan,
            )
        ones_pad_np = np.ones((c_count, len(cost_bps), 1), dtype=np.float64)
        peaks_np = np.maximum.accumulate(np.concatenate([ones_pad_np, nav_np], axis=-1), axis=-1)[:, :, 1:]
        dd_np = np.where(peaks_np > 0.0, 1.0 - nav_np / np.maximum(peaks_np, 1e-30), 1.0)
        max_dd_np = np.max(dd_np, axis=-1)

        mean_daily_to_np = np.mean(daily_to_np, axis=-1)
        ann_borrow_np = np.mean(short_notional_np, axis=-1) * short_borrow_annual_rate

        splits = generate_cpcv_splits(
            n_sessions=t_len,
            n_groups=n_groups,
            k_test_groups=k_test_groups,
            purge_sessions=purge_sessions,
            embargo_sessions=embargo_sessions,
        )
        n_splits = len(splits)
        n_costs = len(cost_bps)
        train_sharpes = np.full((n_costs, n_splits, c_count), np.nan, dtype=np.float64)
        test_sharpes = np.full((n_costs, n_splits, c_count), np.nan, dtype=np.float64)
        for s_i, sp in enumerate(splits):
            train_sharpes[:, s_i, :] = _batched_sharpe_np(net_np[:, :, sp.train_indices]).T
            test_sharpes[:, s_i, :] = _batched_sharpe_np(net_np[:, :, sp.test_indices]).T

    ids = tuple(candidate_ids) if candidate_ids is not None else tuple(f"cand-{i:04d}" for i in range(c_count))
    if len(ids) != c_count:
        raise ValueError(f"candidate_ids length ({len(ids)}) must match candidate count ({c_count})")

    pbo_by_cost: dict[int, float | None] = {}
    for k_i, bp in enumerate(cost_bps):
        pbo_by_cost[bp] = compute_pbo(train_sharpes[k_i], test_sharpes[k_i], candidate_ids=ids).pbo

    # CPCV median & min OOS Sharpe per candidate and cost tier: test_sharpes has shape (K, S, C)
    cpcv_median = np.full((c_count, len(cost_bps)), np.nan, dtype=np.float64)
    cpcv_min = np.full((c_count, len(cost_bps)), np.nan, dtype=np.float64)
    for k_i in range(len(cost_bps)):
        for c_i in range(c_count):
            col = test_sharpes[k_i, :, c_i]
            finite = col[np.isfinite(col)]
            if len(finite) > 0:
                cpcv_median[c_i, k_i] = float(np.median(finite))
                cpcv_min[c_i, k_i] = float(np.min(finite))

    # Exact Bailey & Lopez de Prado DSR per candidate & cost tier
    dsr_np = np.full((c_count, len(cost_bps)), np.nan, dtype=np.float64)
    for k_i in range(len(cost_bps)):
        series_k = net_np[:, k_i, :]
        if c_count >= 2:
            means_k = np.mean(series_k, axis=1)
            stds_k = np.std(series_k, axis=1, ddof=1)
            daily_sr_k = np.where(stds_k > 0.0, means_k / stds_k, 0.0)
            sr_std_k = float(np.std(daily_sr_k, ddof=1))
        else:
            sr_std_k = 0.0
        for c_i in range(c_count):
            dsr_val, _ = deflated_sharpe_ratio(series_k[c_i], c_count, sr_std_k)
            if dsr_val is not None:
                dsr_np[c_i, k_i] = dsr_val

    sel_idx = cost_bps.index(selection_cost_bp)
    baseline_corrs: dict[str, np.ndarray] = {}
    if baselines:
        cand_sel = net_np[:, sel_idx, :]  # (C, T)
        cand_c = cand_sel - np.mean(cand_sel, axis=1, keepdims=True)
        cand_norm = np.sqrt(np.sum(cand_c * cand_c, axis=1))
        for b_key, b_raw in baselines.items():
            b_arr = np.asarray(b_raw, dtype=np.float64)
            if b_arr.shape != (t_len,) or not np.all(np.isfinite(b_arr)):
                raise ValueError(f"Baseline {b_key!r} must be finite with shape ({t_len},), got {b_arr.shape}")
            b_c = b_arr - float(np.mean(b_arr))
            b_norm = float(np.sqrt(np.dot(b_c, b_c)))
            denom = cand_norm * b_norm
            valid_c = denom > 0.0
            safe_d = np.where(valid_c, denom, 1.0)
            baseline_corrs[b_key] = np.where(valid_c, np.clip((cand_c @ b_c) / safe_d, -1.0, 1.0), 0.0)

    return BatchedCpcvResult(
        candidate_ids=ids,
        cost_bps=tuple(cost_bps),
        short_borrow_annual_rate=short_borrow_annual_rate,
        device=device_label,
        sharpe=sharpe_np,
        cagr=cagr_np,
        max_drawdown=max_dd_np,
        annual_turnover=mean_daily_to_np * float(ANNUAL_SESSIONS),
        daily_turnover=mean_daily_to_np,
        annual_short_borrow_drag=ann_borrow_np,
        dsr=dsr_np,
        pbo_by_cost=pbo_by_cost,
        pbo_selection=pbo_by_cost[selection_cost_bp],
        pbo_stress=pbo_by_cost[stress_cost_bp],
        cpcv_median_oos_sharpe=cpcv_median,
        cpcv_min_oos_sharpe=cpcv_min,
        baseline_correlations=baseline_corrs,
        net_returns=net_np if return_net_returns else None,
    )
