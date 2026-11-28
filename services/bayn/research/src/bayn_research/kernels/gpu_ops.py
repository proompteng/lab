"""Vectorized PyTorch GPU + CPU fallback (and optional Triton/CUDA dispatch) alpha kernels.

Every kernel in this module is strictly causal (zero lookahead): perturbing any bar
at index `t + 1` leaves every output at index `<= t` bitwise identical.
"""

from __future__ import annotations

import math
from collections.abc import Sequence
from dataclasses import dataclass
from typing import Any

import numpy as np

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

ANNUAL_SESSIONS = 252
_GK_COEFF = 2.0 * math.log(2.0) - 1.0
_PARKINSON_DENOM = 4.0 * math.log(2.0)

TRITON_KERNEL_REGISTRY: dict[str, Any] = {}

if triton is not None and tl is not None:  # pragma: no cover - CUDA/Triton GPU path

    @triton.jit
    def _triton_garman_klass_bar_var_kernel(
        opens_ptr: Any,
        highs_ptr: Any,
        lows_ptr: Any,
        closes_ptr: Any,
        out_ptr: Any,
        n_elements: Any,
        gk_coeff: Any,
        BLOCK_SIZE: tl.constexpr,
    ) -> None:
        pid = tl.program_id(axis=0)
        offsets = pid * BLOCK_SIZE + tl.arange(0, BLOCK_SIZE)
        mask = offsets < n_elements
        o = tl.load(opens_ptr + offsets, mask=mask, other=1.0)
        h = tl.load(highs_ptr + offsets, mask=mask, other=1.0)
        lo = tl.load(lows_ptr + offsets, mask=mask, other=1.0)
        c = tl.load(closes_ptr + offsets, mask=mask, other=1.0)
        valid = (o > 0.0) & (h > 0.0) & (lo > 0.0) & (c > 0.0) & (h >= lo)
        safe_o = tl.where(valid, o, 1.0)
        safe_h = tl.where(valid, h, 1.0)
        safe_l = tl.where(valid, lo, 1.0)
        safe_c = tl.where(valid, c, 1.0)
        hl = tl.log(safe_h / safe_l)
        co = tl.log(safe_c / safe_o)
        var = 0.5 * hl * hl - gk_coeff * co * co
        var = tl.where(valid, var, float("nan"))
        tl.store(out_ptr + offsets, var, mask=mask)

    TRITON_KERNEL_REGISTRY["garman_klass_bar_var"] = _triton_garman_klass_bar_var_kernel


def has_torch() -> bool:
    """Return True if PyTorch is importable in this runtime."""
    return torch is not None


def has_cuda() -> bool:
    """Return True if PyTorch CUDA is available in this runtime."""
    return torch is not None and bool(torch.cuda.is_available())


def has_triton() -> bool:
    """Return True if Triton JIT compilation is available in this runtime."""
    return triton is not None and "garman_klass_bar_var" in TRITON_KERNEL_REGISTRY


def _is_torch_tensor(value: Any) -> bool:
    return torch is not None and isinstance(value, torch.Tensor)


def resolve_device(requested: str = "auto") -> tuple[str, Any]:
    """Select CUDA/XLA PyTorch accelerator when available, else NumPy CPU."""
    if requested == "cpu":
        return "numpy-cpu", None
    if requested == "cuda":
        if torch is None:
            raise RuntimeError("CUDA requested via device='cuda', but PyTorch is not installed")
        if not torch.cuda.is_available():
            raise RuntimeError("CUDA requested via device='cuda', but torch.cuda.is_available() is False")
        return "cuda", torch.device("cuda")
    if requested != "auto":
        raise ValueError(f"Unsupported device request: {requested!r}")
    if torch is None:
        return "numpy-cpu", None
    if torch.cuda.is_available():
        return "cuda", torch.device("cuda")
    try:  # pragma: no cover - Google Colab TPU runtime
        import torch_xla.core.xla_model as xm  # type: ignore[import-not-found]

        return "xla", xm.xla_device()
    except ImportError:
        return "numpy-cpu", None


def _canonicalize_column_signs_np(matrix: np.ndarray) -> np.ndarray:
    """Deterministically orient each column so its largest-magnitude element is positive."""
    if matrix.size == 0:
        return matrix
    idx = np.argmax(np.abs(matrix), axis=0)
    cols = np.arange(matrix.shape[1])
    signs = np.where(matrix[idx, cols] < 0.0, -1.0, 1.0)
    return matrix * signs[None, :]


def _canonicalize_column_signs_torch(matrix: Any) -> Any:  # pragma: no cover - exercised when torch installed
    if matrix.numel() == 0:
        return matrix
    idx = torch.argmax(torch.abs(matrix), dim=0)
    cols = torch.arange(matrix.shape[1], device=matrix.device)
    signs = torch.where(matrix[idx, cols] < 0.0, -1.0, 1.0).to(dtype=matrix.dtype)
    return matrix * signs.unsqueeze(0)


def rolling_pca_residuals(
    returns: Any,
    window: int,
    n_components: int = 1,
    *,
    lag_loadings: bool = False,
    min_valid_assets: int = 2,
    return_loadings: bool = False,
) -> Any:
    """Causal rolling SVD/PCA eigenportfolio residualization.

    At each bar `t`:
      - When `lag_loadings=False` (default), estimates the top `n_components` right
        singular vectors strictly on the trailing window `[t - window + 1 .. t]`
        (first valid index `window - 1`).
      - When `lag_loadings=True`, fits strictly on `[t - window .. t - 1]` and
        projects `returns[t]` out-of-sample (first valid index `window`).

    Only assets with complete finite observations across the fit window (and at `t`)
    participate in the cross-sectional SVD at `t`. Warmup rows and invalid assets
    remain `NaN`. Supports both `np.ndarray` and `torch.Tensor` of shape `(T, A)`.
    """
    if window < 2:
        raise ValueError(f"window must be >= 2, got {window}")
    if n_components < 1:
        raise ValueError(f"n_components must be >= 1, got {n_components}")
    if min_valid_assets < 1:
        raise ValueError(f"min_valid_assets must be >= 1, got {min_valid_assets}")

    start_t = window if lag_loadings else window - 1

    if _is_torch_tensor(returns):  # pragma: no cover - PyTorch GPU/CPU path
        if returns.ndim != 2:
            raise ValueError(f"returns must have shape (T, A), got {tuple(returns.shape)}")
        r = returns.to(dtype=torch.float64)
        t_len, a_len = r.shape
        residuals = torch.full((t_len, a_len), float("nan"), dtype=torch.float64, device=r.device)
        loadings = torch.full((t_len, a_len, n_components), float("nan"), dtype=torch.float64, device=r.device)
        finite_mask = torch.isfinite(r)
        for t in range(start_t, t_len):
            w_start = t - window if lag_loadings else t - window + 1
            w_end = t if lag_loadings else t + 1
            valid_assets = torch.all(finite_mask[w_start:w_end], dim=0) & finite_mask[t]
            valid_idx = torch.nonzero(valid_assets, as_tuple=False).squeeze(-1)
            n_valid = int(valid_idx.numel())
            if n_valid < max(min_valid_assets, n_components + 1):
                continue
            k = min(n_components, n_valid - 1, window)
            if k < 1:
                continue
            win = r[w_start:w_end, valid_idx]
            mu = torch.mean(win, dim=0)
            centered = win - mu.unsqueeze(0)
            _, _, vh = torch.linalg.svd(centered, full_matrices=False)
            v_k = _canonicalize_column_signs_torch(vh[:k, :].T)
            r_t = r[t, valid_idx] - mu
            proj = (r_t @ v_k) @ v_k.T
            residuals[t, valid_idx] = r_t - proj
            loadings[t, valid_idx, :k] = v_k
            if k < n_components:
                loadings[t, valid_idx, k:] = 0.0
        residuals = residuals.to(dtype=returns.dtype)
        loadings = loadings.to(dtype=returns.dtype)
        return (residuals, loadings) if return_loadings else residuals

    r_np = np.asarray(returns, dtype=np.float64)
    if r_np.ndim != 2:
        raise ValueError(f"returns must have shape (T, A), got {r_np.shape}")
    t_len, a_len = r_np.shape
    residuals_np = np.full((t_len, a_len), np.nan, dtype=np.float64)
    loadings_np = np.full((t_len, a_len, n_components), np.nan, dtype=np.float64)
    finite_np = np.isfinite(r_np)

    for t in range(start_t, t_len):
        w_start = t - window if lag_loadings else t - window + 1
        w_end = t if lag_loadings else t + 1
        valid_assets = np.all(finite_np[w_start:w_end], axis=0) & finite_np[t]
        valid_idx = np.flatnonzero(valid_assets)
        n_valid = len(valid_idx)
        if n_valid < max(min_valid_assets, n_components + 1):
            continue
        k = min(n_components, n_valid - 1, window)
        if k < 1:
            continue
        win = r_np[w_start:w_end][:, valid_idx]
        mu = np.mean(win, axis=0)
        centered = win - mu[None, :]
        _, _, vt = np.linalg.svd(centered, full_matrices=False)
        v_k = _canonicalize_column_signs_np(vt[:k, :].T)
        r_t = r_np[t, valid_idx] - mu
        proj = (r_t @ v_k) @ v_k.T
        residuals_np[t, valid_idx] = r_t - proj
        loadings_np[t, valid_idx, :k] = v_k
        if k < n_components:
            loadings_np[t, valid_idx, k:] = 0.0

    return (residuals_np, loadings_np) if return_loadings else residuals_np


def _rolling_mean_causal_np(values: np.ndarray, valid_mask: np.ndarray, window: int) -> np.ndarray:
    """Strictly causal trailing rolling mean requiring all `window` bars to be valid."""
    t_len, a_len = values.shape
    out = np.full((t_len, a_len), np.nan, dtype=np.float64)
    if t_len < window:
        return out
    clean = np.where(valid_mask, values, 0.0)
    win_vals = np.lib.stride_tricks.sliding_window_view(clean, window_shape=window, axis=0)
    win_valid = np.lib.stride_tricks.sliding_window_view(valid_mask, window_shape=window, axis=0)
    all_valid = np.all(win_valid, axis=-1)
    means = np.mean(win_vals, axis=-1)
    out[window - 1 :] = np.where(all_valid, means, np.nan)
    return out


def _rolling_mean_causal_torch(values: Any, valid_mask: Any, window: int) -> Any:  # pragma: no cover - PyTorch path
    t_len, a_len = values.shape
    out = torch.full((t_len, a_len), float("nan"), dtype=torch.float64, device=values.device)
    if t_len < window:
        return out
    clean = torch.where(valid_mask, values, torch.zeros_like(values))
    win_vals = clean.unfold(dimension=0, size=window, step=1)
    win_valid = valid_mask.unfold(dimension=0, size=window, step=1)
    all_valid = torch.all(win_valid, dim=-1)
    means = torch.mean(win_vals, dim=-1)
    out[window - 1 :] = torch.where(all_valid, means, torch.full_like(means, float("nan")))
    return out


def garman_klass_vol(
    opens: Any,
    highs: Any,
    lows: Any,
    closes: Any,
    window: int = 20,
    *,
    annualization: int = ANNUAL_SESSIONS,
    estimator: str = "garman_klass",
    floor: float = 0.0,
) -> Any:
    """Causal rolling Garman-Klass or Parkinson OHLC realized volatility.

    Computes per-bar range variance and takes its strictly causal trailing mean over
    `[t - window + 1 .. t]`, scaled by `sqrt(annualization)`.

    - `"garman_klass"`: `0.5 * ln(H/L)^2 - (2*ln(2) - 1) * ln(C/O)^2`
    - `"parkinson"`: `ln(H/L)^2 / (4 * ln(2))`

    Automatically dispatches CUDA `torch.Tensor` inputs through the Triton JIT kernel
    when Triton is available, otherwise executes vectorized PyTorch or NumPy math.
    """
    if window < 1:
        raise ValueError(f"window must be >= 1, got {window}")
    if annualization <= 0:
        raise ValueError(f"annualization must be > 0, got {annualization}")
    if estimator not in ("garman_klass", "parkinson"):
        raise ValueError(f"Unsupported estimator {estimator!r}; expected 'garman_klass' or 'parkinson'")
    if floor < 0.0:
        raise ValueError(f"floor must be >= 0.0, got {floor}")

    if _is_torch_tensor(closes):  # pragma: no cover - PyTorch GPU/CPU path
        o = opens.to(dtype=torch.float64)
        h = highs.to(dtype=torch.float64)
        lo = lows.to(dtype=torch.float64)
        c = closes.to(dtype=torch.float64)
        if not (o.ndim == 2 and o.shape == h.shape == lo.shape == c.shape):
            raise ValueError("opens, highs, lows, closes must share 2D shape (T, A)")
        if estimator == "garman_klass":
            valid = torch.isfinite(o) & torch.isfinite(h) & torch.isfinite(lo) & torch.isfinite(c)
            valid &= (o > 0.0) & (h > 0.0) & (lo > 0.0) & (c > 0.0) & (h >= lo)
            if has_triton() and o.is_cuda and h.is_cuda and lo.is_cuda and c.is_cuda:
                o_c = o.contiguous()
                h_c = h.contiguous()
                lo_c = lo.contiguous()
                c_c = c.contiguous()
                bar_var = torch.empty(
                    c_c.shape,
                    dtype=c_c.dtype,
                    device=c_c.device,
                    memory_format=torch.contiguous_format,
                )
                n_elements = c_c.numel()
                if n_elements > 0:
                    grid = (triton.cdiv(n_elements, 1024),)
                    TRITON_KERNEL_REGISTRY["garman_klass_bar_var"][grid](
                        o_c,
                        h_c,
                        lo_c,
                        c_c,
                        bar_var,
                        n_elements,
                        _GK_COEFF,
                        BLOCK_SIZE=1024,
                    )
            else:
                safe_o = torch.where(valid, o, torch.ones_like(o))
                safe_h = torch.where(valid, h, torch.ones_like(h))
                safe_l = torch.where(valid, lo, torch.ones_like(lo))
                safe_c = torch.where(valid, c, torch.ones_like(c))
                hl = torch.log(safe_h / safe_l)
                co = torch.log(safe_c / safe_o)
                bar_var = 0.5 * hl * hl - _GK_COEFF * co * co
        else:
            valid = torch.isfinite(h) & torch.isfinite(lo) & (h > 0.0) & (lo > 0.0) & (h >= lo)
            safe_h = torch.where(valid, h, torch.ones_like(h))
            safe_l = torch.where(valid, lo, torch.ones_like(lo))
            hl = torch.log(safe_h / safe_l)
            bar_var = (hl * hl) / _PARKINSON_DENOM

        mean_var = _rolling_mean_causal_torch(bar_var, valid, window)
        ann_vol = torch.sqrt(torch.clamp(mean_var, min=0.0) * float(annualization))
        if floor > 0.0:
            ann_vol = torch.where(torch.isfinite(ann_vol), torch.clamp(ann_vol, min=floor), ann_vol)
        return ann_vol.to(dtype=closes.dtype)

    o_np = np.asarray(opens, dtype=np.float64)
    h_np = np.asarray(highs, dtype=np.float64)
    l_np = np.asarray(lows, dtype=np.float64)
    c_np = np.asarray(closes, dtype=np.float64)
    if not (o_np.ndim == 2 and o_np.shape == h_np.shape == l_np.shape == c_np.shape):
        raise ValueError("opens, highs, lows, closes must share 2D shape (T, A)")

    if estimator == "garman_klass":
        valid_np = (
            np.isfinite(o_np)
            & np.isfinite(h_np)
            & np.isfinite(l_np)
            & np.isfinite(c_np)
            & (o_np > 0.0)
            & (h_np > 0.0)
            & (l_np > 0.0)
            & (c_np > 0.0)
            & (h_np >= l_np)
        )
        safe_o = np.where(valid_np, o_np, 1.0)
        safe_h = np.where(valid_np, h_np, 1.0)
        safe_l = np.where(valid_np, l_np, 1.0)
        safe_c = np.where(valid_np, c_np, 1.0)
        hl = np.log(safe_h / safe_l)
        co = np.log(safe_c / safe_o)
        bar_var_np = 0.5 * hl * hl - _GK_COEFF * co * co
    else:
        valid_np = np.isfinite(h_np) & np.isfinite(l_np) & (h_np > 0.0) & (l_np > 0.0) & (h_np >= l_np)
        safe_h = np.where(valid_np, h_np, 1.0)
        safe_l = np.where(valid_np, l_np, 1.0)
        hl = np.log(safe_h / safe_l)
        bar_var_np = (hl * hl) / _PARKINSON_DENOM

    mean_var_np = _rolling_mean_causal_np(bar_var_np, valid_np, window)
    with np.errstate(invalid="ignore"):
        ann_vol_np = np.sqrt(np.maximum(mean_var_np, 0.0) * float(annualization))
    ann_vol_np = np.where(np.isfinite(mean_var_np), ann_vol_np, np.nan)
    if floor > 0.0:
        ann_vol_np = np.where(np.isfinite(ann_vol_np), np.maximum(ann_vol_np, floor), np.nan)
    return ann_vol_np


def parkinson_vol(
    highs: Any,
    lows: Any,
    window: int = 20,
    *,
    annualization: int = ANNUAL_SESSIONS,
    floor: float = 0.0,
) -> Any:
    """Causal rolling Parkinson high-low range realized volatility."""
    return garman_klass_vol(
        highs,
        highs,
        lows,
        highs,
        window=window,
        annualization=annualization,
        estimator="parkinson",
        floor=floor,
    )


@dataclass(frozen=True)
class VwapImbalanceFeatures:
    """Strictly causal EOD auction/VWAP imbalance and abnormal volume feature bundle."""

    vwap_spread: Any  # (close - vwap) / vwap, shape (T, A)
    vwap_imbalance_zscore: Any  # causal rolling z-score of vwap_spread, shape (T, A)
    abnormal_volume_zscore: Any  # causal rolling z-score of log1p(volume), shape (T, A)
    relative_volume: Any  # volume / trailing mean volume, shape (T, A)
    dollar_volume_imbalance: Any  # vwap_spread * abnormal_volume_zscore, shape (T, A)
    close_location_value: Any | None = None  # optional (2C - H - L) / (H - L), shape (T, A)


def _rolling_zscore_causal_np(values: np.ndarray, valid_mask: np.ndarray, window: int, eps: float) -> np.ndarray:
    t_len, a_len = values.shape
    out = np.full((t_len, a_len), np.nan, dtype=np.float64)
    if t_len < window:
        return out
    clean = np.where(valid_mask, values, 0.0)
    win_vals = np.lib.stride_tricks.sliding_window_view(clean, window_shape=window, axis=0)
    win_valid = np.lib.stride_tricks.sliding_window_view(valid_mask, window_shape=window, axis=0)
    all_valid = np.all(win_valid, axis=-1)
    means = np.mean(win_vals, axis=-1)
    stds = np.std(win_vals, axis=-1, ddof=1)
    curr = clean[window - 1 :]
    safe_std = np.where(stds > eps, stds, 1.0)
    z = np.where(all_valid & (stds > eps), (curr - means) / safe_std, np.nan)
    out[window - 1 :] = z
    return out


def _rolling_zscore_causal_torch(
    values: Any,
    valid_mask: Any,
    window: int,
    eps: float,
) -> Any:  # pragma: no cover - PyTorch path
    t_len, a_len = values.shape
    out = torch.full((t_len, a_len), float("nan"), dtype=torch.float64, device=values.device)
    if t_len < window:
        return out
    clean = torch.where(valid_mask, values, torch.zeros_like(values))
    win_vals = clean.unfold(dimension=0, size=window, step=1)
    win_valid = valid_mask.unfold(dimension=0, size=window, step=1)
    all_valid = torch.all(win_valid, dim=-1)
    means = torch.mean(win_vals, dim=-1)
    stds = torch.std(win_vals, dim=-1, unbiased=True)
    curr = clean[window - 1 :]
    safe_std = torch.where(stds > eps, stds, torch.ones_like(stds))
    z = torch.where(all_valid & (stds > eps), (curr - means) / safe_std, torch.full_like(means, float("nan")))
    out[window - 1 :] = z
    return out


def vwap_imbalance_features(
    closes: Any,
    vwaps: Any,
    volumes: Any,
    highs: Any | None = None,
    lows: Any | None = None,
    *,
    window: int = 20,
    eps: float = 1e-12,
) -> VwapImbalanceFeatures:
    """Compute strictly causal EOD auction/VWAP imbalance and abnormal volume z-scores.

    All rolling means and standard deviations use strictly `[t - window + 1 .. t]`
    with `ddof=1`. Warmup indices `< window - 1` and invalid bars stay `NaN`.
    """
    if window < 2:
        raise ValueError(f"window must be >= 2, got {window}")
    if (highs is None) != (lows is None):
        raise ValueError("highs and lows must either both be provided or both be None")

    if _is_torch_tensor(closes):  # pragma: no cover - PyTorch GPU/CPU path
        c = closes.to(dtype=torch.float64)
        v = vwaps.to(dtype=torch.float64)
        vol = volumes.to(dtype=torch.float64)
        if not (c.ndim == 2 and c.shape == v.shape == vol.shape):
            raise ValueError("closes, vwaps, and volumes must share 2D shape (T, A)")
        price_valid = torch.isfinite(c) & torch.isfinite(v) & (c > 0.0) & (v > 0.0)
        safe_v = torch.where(price_valid, v, torch.ones_like(v))
        vwap_spread = torch.where(price_valid, (c - safe_v) / safe_v, torch.full_like(c, float("nan")))
        vwap_z = _rolling_zscore_causal_torch(vwap_spread, price_valid, window, eps)

        vol_valid = torch.isfinite(vol) & (vol >= 0.0)
        safe_vol = torch.where(vol_valid, vol, torch.zeros_like(vol))
        log_vol = torch.log1p(safe_vol)
        vol_z = _rolling_zscore_causal_torch(log_vol, vol_valid, window, eps)
        vol_mean = _rolling_mean_causal_torch(safe_vol, vol_valid, window)
        rel_vol = torch.where(
            torch.isfinite(vol_mean) & (vol_mean > eps),
            safe_vol / torch.where(vol_mean > eps, vol_mean, torch.ones_like(vol_mean)),
            torch.full_like(vol_mean, float("nan")),
        )
        dollar_imbalance = vwap_spread * vol_z

        clv = None
        if highs is not None and lows is not None:
            h = highs.to(dtype=torch.float64)
            lo = lows.to(dtype=torch.float64)
            if h.shape != c.shape or lo.shape != c.shape:
                raise ValueError("highs and lows must match closes shape (T, A)")
            hl_valid = torch.isfinite(h) & torch.isfinite(lo) & torch.isfinite(c) & (h >= lo)
            span = h - lo
            safe_span = torch.where(span > eps, span, torch.ones_like(span))
            raw_clv = torch.where(span > eps, (2.0 * c - h - lo) / safe_span, torch.zeros_like(c))
            clv = torch.where(hl_valid, raw_clv, torch.full_like(c, float("nan"))).to(dtype=closes.dtype)

        return VwapImbalanceFeatures(
            vwap_spread=vwap_spread.to(dtype=closes.dtype),
            vwap_imbalance_zscore=vwap_z.to(dtype=closes.dtype),
            abnormal_volume_zscore=vol_z.to(dtype=closes.dtype),
            relative_volume=rel_vol.to(dtype=closes.dtype),
            dollar_volume_imbalance=dollar_imbalance.to(dtype=closes.dtype),
            close_location_value=clv,
        )

    c_np = np.asarray(closes, dtype=np.float64)
    v_np = np.asarray(vwaps, dtype=np.float64)
    vol_np = np.asarray(volumes, dtype=np.float64)
    if not (c_np.ndim == 2 and c_np.shape == v_np.shape == vol_np.shape):
        raise ValueError("closes, vwaps, and volumes must share 2D shape (T, A)")

    price_valid = np.isfinite(c_np) & np.isfinite(v_np) & (c_np > 0.0) & (v_np > 0.0)
    safe_v = np.where(price_valid, v_np, 1.0)
    vwap_spread = np.where(price_valid, (c_np - safe_v) / safe_v, np.nan)
    vwap_z = _rolling_zscore_causal_np(vwap_spread, price_valid, window, eps)

    vol_valid = np.isfinite(vol_np) & (vol_np >= 0.0)
    safe_vol = np.where(vol_valid, vol_np, 0.0)
    log_vol = np.log1p(safe_vol)
    vol_z = _rolling_zscore_causal_np(log_vol, vol_valid, window, eps)
    vol_mean = _rolling_mean_causal_np(safe_vol, vol_valid, window)
    safe_vol_mean = np.where(np.isfinite(vol_mean) & (vol_mean > eps), vol_mean, 1.0)
    rel_vol = np.where(np.isfinite(vol_mean) & (vol_mean > eps), safe_vol / safe_vol_mean, np.nan)
    dollar_imbalance = vwap_spread * vol_z

    clv_np = None
    if highs is not None and lows is not None:
        h_np = np.asarray(highs, dtype=np.float64)
        l_np = np.asarray(lows, dtype=np.float64)
        if h_np.shape != c_np.shape or l_np.shape != c_np.shape:
            raise ValueError("highs and lows must match closes shape (T, A)")
        hl_valid = np.isfinite(h_np) & np.isfinite(l_np) & np.isfinite(c_np) & (h_np >= l_np)
        span = h_np - l_np
        safe_span = np.where(span > eps, span, 1.0)
        raw_clv = np.where(span > eps, (2.0 * c_np - h_np - l_np) / safe_span, 0.0)
        clv_np = np.where(hl_valid, raw_clv, np.nan)

    return VwapImbalanceFeatures(
        vwap_spread=vwap_spread,
        vwap_imbalance_zscore=vwap_z,
        abnormal_volume_zscore=vol_z,
        relative_volume=rel_vol,
        dollar_volume_imbalance=dollar_imbalance,
        close_location_value=clv_np,
    )


def garleanu_pedersen_rebalance(
    target_weights: Any,
    *,
    risk_aversion: float = 1.0,
    impact_cost: float = 0.5,
    no_trade_band: float = 0.0,
    covariance: Any | None = None,
    initial_weights: Any | None = None,
) -> Any:
    """Garleanu-Pedersen (2013) turnover-penalized partial-adjustment + no-trade-zone solver.

    Recursively updates portfolio holdings causally toward `target_weights` ("aim portfolio"):
      - Without `covariance`, uses the exact stationary Riccati trading rate
        `rate = (-gamma + sqrt(gamma^2 + 4 * gamma * impact)) / (2 * impact)` in `(0, 1]`
        (or `1.0` when `impact_cost == 0`).
      - With a positive semi-definite `covariance` matrix `Sigma` of shape `(A, A)`, solves
        `(gamma * Sigma + impact * I) * delta_w = gamma * Sigma * (aim_t - w_{t-1})`.
      - When `no_trade_band > 0`, applies L1 soft-thresholding around `w_{t-1}` so trades
        within `[-no_trade_band, +no_trade_band]` produce zero turnover.

    Supports both `np.ndarray` and `torch.Tensor` of shape `(T, A)` or `(A,)`.
    """
    if not math.isfinite(risk_aversion) or risk_aversion <= 0.0:
        raise ValueError(f"risk_aversion must be positive and finite, got {risk_aversion}")
    if not math.isfinite(impact_cost) or impact_cost < 0.0:
        raise ValueError(f"impact_cost must be non-negative and finite, got {impact_cost}")
    if not math.isfinite(no_trade_band) or no_trade_band < 0.0:
        raise ValueError(f"no_trade_band must be non-negative and finite, got {no_trade_band}")

    if impact_cost == 0.0:
        scalar_rate = 1.0
    else:
        q = 0.5 * (-risk_aversion + math.sqrt(risk_aversion * risk_aversion + 4.0 * risk_aversion * impact_cost))
        scalar_rate = q / impact_cost

    if _is_torch_tensor(target_weights):  # pragma: no cover - PyTorch GPU/CPU path
        squeeze_1d = target_weights.ndim == 1
        targets = target_weights.unsqueeze(0) if squeeze_1d else target_weights
        if targets.ndim != 2:
            raise ValueError(f"target_weights must be 1D or 2D, got shape {tuple(target_weights.shape)}")
        targets_f = targets.to(dtype=torch.float64)
        if not bool(torch.all(torch.isfinite(targets_f)).item()):
            raise ValueError("target_weights contains non-finite values")
        t_len, a_len = targets_f.shape
        if initial_weights is None:
            w_prev = torch.zeros(a_len, dtype=torch.float64, device=targets_f.device)
        else:
            w_prev = torch.as_tensor(initial_weights, dtype=torch.float64, device=targets_f.device)
            if w_prev.shape != (a_len,) or not bool(torch.all(torch.isfinite(w_prev)).item()):
                raise ValueError(f"initial_weights must be finite with shape ({a_len},)")

        op_t = None
        if covariance is not None:
            cov_t = torch.as_tensor(covariance, dtype=torch.float64, device=targets_f.device)
            if cov_t.shape != (a_len, a_len) or not bool(torch.all(torch.isfinite(cov_t)).item()):
                raise ValueError(f"covariance must be finite with shape ({a_len}, {a_len})")
            if impact_cost == 0.0:
                op_t = torch.eye(a_len, dtype=torch.float64, device=targets_f.device)
            else:
                eye = torch.eye(a_len, dtype=torch.float64, device=targets_f.device)
                lhs = risk_aversion * cov_t + impact_cost * eye
                op_t = torch.linalg.solve(lhs, risk_aversion * cov_t)

        out = torch.empty((t_len, a_len), dtype=torch.float64, device=targets_f.device)
        for t in range(t_len):
            gap = targets_f[t] - w_prev
            raw_delta = gap @ op_t.T if op_t is not None else scalar_rate * gap
            if no_trade_band > 0.0:
                delta = torch.sign(raw_delta) * torch.clamp(torch.abs(raw_delta) - no_trade_band, min=0.0)
            else:
                delta = raw_delta
            w_prev = w_prev + delta
            out[t] = w_prev
        result = out.squeeze(0) if squeeze_1d else out
        return result.to(dtype=target_weights.dtype)

    raw_np = np.asarray(target_weights, dtype=np.float64)
    squeeze_1d = raw_np.ndim == 1
    targets_np = raw_np[None, :] if squeeze_1d else raw_np
    if targets_np.ndim != 2:
        raise ValueError(f"target_weights must be 1D or 2D, got shape {raw_np.shape}")
    if not np.all(np.isfinite(targets_np)):
        raise ValueError("target_weights contains non-finite values")
    t_len, a_len = targets_np.shape

    if initial_weights is None:
        w_prev_np = np.zeros(a_len, dtype=np.float64)
    else:
        w_prev_np = np.asarray(initial_weights, dtype=np.float64).copy()
        if w_prev_np.shape != (a_len,) or not np.all(np.isfinite(w_prev_np)):
            raise ValueError(f"initial_weights must be finite with shape ({a_len},)")

    op_np: np.ndarray | None = None
    if covariance is not None:
        cov_np = np.asarray(covariance, dtype=np.float64)
        if cov_np.shape != (a_len, a_len) or not np.all(np.isfinite(cov_np)):
            raise ValueError(f"covariance must be finite with shape ({a_len}, {a_len})")
        if impact_cost == 0.0:
            op_np = np.eye(a_len, dtype=np.float64)
        else:
            lhs_np = risk_aversion * cov_np + impact_cost * np.eye(a_len, dtype=np.float64)
            op_np = np.linalg.solve(lhs_np, risk_aversion * cov_np)

    out_np = np.empty((t_len, a_len), dtype=np.float64)
    for t in range(t_len):
        gap = targets_np[t] - w_prev_np
        raw_delta = gap @ op_np.T if op_np is not None else scalar_rate * gap
        if no_trade_band > 0.0:
            delta = np.sign(raw_delta) * np.maximum(np.abs(raw_delta) - no_trade_band, 0.0)
        else:
            delta = raw_delta
        w_prev_np = w_prev_np + delta
        out_np[t] = w_prev_np

    return out_np[0] if squeeze_1d else out_np


def _sector_one_hot_np(sector_ids: Sequence[Any], a_len: int) -> np.ndarray:
    if len(sector_ids) != a_len:
        raise ValueError(f"sector_ids length ({len(sector_ids)}) must match asset count ({a_len})")
    unique_sectors = list(dict.fromkeys(sector_ids))
    mat = np.zeros((a_len, len(unique_sectors)), dtype=np.float64)
    index_by_sector = {sec: j for j, sec in enumerate(unique_sectors)}
    for i, sec in enumerate(sector_ids):
        mat[i, index_by_sector[sec]] = 1.0
    return mat


def _project_orthogonal_np(w: np.ndarray, constraint_matrix: np.ndarray, tol: float) -> np.ndarray:
    if constraint_matrix.shape[1] == 0:
        return w.copy()
    u, s, _ = np.linalg.svd(constraint_matrix, full_matrices=False)
    if s.size == 0 or float(s[0]) <= tol:
        return w.copy()
    rank = int(np.sum(s > tol * float(s[0])))
    if rank == 0:
        return w.copy()
    u_r = u[:, :rank]
    return w - u_r @ (u_r.T @ w)


def _project_orthogonal_torch(w: Any, constraint_matrix: Any, tol: float) -> Any:  # pragma: no cover - PyTorch path
    if constraint_matrix.shape[1] == 0:
        return w.clone()
    u, s, _ = torch.linalg.svd(constraint_matrix, full_matrices=False)
    if s.numel() == 0 or float(s[0].item()) <= tol:
        return w.clone()
    rank = int(torch.sum(s > tol * s[0]).item())
    if rank == 0:
        return w.clone()
    u_r = u[:, :rank]
    return w - u_r @ (u_r.T @ w)


def neutralize_weights(
    weights: Any,
    *,
    factor_loadings: Any | None = None,
    sector_ids: Sequence[Any] | None = None,
    dollar_neutral: bool = True,
    gross_leverage: float | None = 1.0,
    tol: float = 1e-10,
) -> Any:
    """Cross-sectional dollar-neutral, sector-neutral, and eigenfactor-neutral projection.

    Projects each cross-section `w[t]` onto the exact orthogonal complement of the
    constraint subspace spanned by:
      - all-ones vector (when `dollar_neutral=True`),
      - sector one-hot indicators (when `sector_ids` is provided), and
      - eigenfactor loadings `V_k` (when `factor_loadings` of shape `(A, K)` or `(T, A, K)` is provided).

    When `gross_leverage` is not None, rescales non-trivial projected weights to exact
    L1 gross exposure `gross_leverage` while preserving all neutrality constraints.
    """
    if gross_leverage is not None and (not math.isfinite(gross_leverage) or gross_leverage <= 0.0):
        raise ValueError(f"gross_leverage must be positive and finite when provided, got {gross_leverage}")

    if _is_torch_tensor(weights):  # pragma: no cover - PyTorch GPU/CPU path
        squeeze_1d = weights.ndim == 1
        w_2d = weights.unsqueeze(0) if squeeze_1d else weights
        if w_2d.ndim != 2:
            raise ValueError(f"weights must be 1D or 2D, got shape {tuple(weights.shape)}")
        w_f = w_2d.to(dtype=torch.float64)
        t_len, a_len = w_f.shape

        static_blocks: list[Any] = []
        if dollar_neutral:
            static_blocks.append(torch.ones((a_len, 1), dtype=torch.float64, device=w_f.device))
        if sector_ids is not None:
            sec_np = _sector_one_hot_np(sector_ids, a_len)
            static_blocks.append(torch.as_tensor(sec_np, dtype=torch.float64, device=w_f.device))

        fl_t = None
        if factor_loadings is not None:
            fl_t = torch.as_tensor(factor_loadings, dtype=torch.float64, device=w_f.device)
            if fl_t.ndim == 2:
                if fl_t.shape[0] != a_len:
                    raise ValueError(f"2D factor_loadings must have shape ({a_len}, K), got {tuple(fl_t.shape)}")
            elif fl_t.ndim == 3:
                if fl_t.shape[0] != t_len or fl_t.shape[1] != a_len:
                    raise ValueError(
                        f"3D factor_loadings must have shape ({t_len}, {a_len}, K), got {tuple(fl_t.shape)}"
                    )
            else:
                raise ValueError(f"factor_loadings must be 2D or 3D, got {fl_t.ndim}D")

        out = torch.zeros_like(w_f)
        for t in range(t_len):
            row = w_f[t]
            valid = torch.isfinite(row)
            if fl_t is not None:
                fl_row = fl_t if fl_t.ndim == 2 else fl_t[t]
                valid = valid & torch.all(torch.isfinite(fl_row), dim=1)
            else:
                fl_row = None
            idx = torch.nonzero(valid, as_tuple=False).squeeze(-1)
            if int(idx.numel()) == 0:
                continue
            blocks = [blk[idx] for blk in static_blocks]
            if fl_row is not None:
                blocks.append(fl_row[idx])
            if blocks:
                c_mat = torch.cat(blocks, dim=1)
            else:
                c_mat = torch.empty((int(idx.numel()), 0), dtype=torch.float64, device=w_f.device)
            proj = _project_orthogonal_torch(row[idx], c_mat, tol)
            if gross_leverage is not None:
                l1 = float(torch.sum(torch.abs(proj)).item())
                proj = proj * (gross_leverage / l1) if l1 > tol else torch.zeros_like(proj)
            out[t, idx] = proj

        res = out.squeeze(0) if squeeze_1d else out
        return res.to(dtype=weights.dtype)

    raw_np = np.asarray(weights, dtype=np.float64)
    squeeze_1d = raw_np.ndim == 1
    w_np = raw_np[None, :] if squeeze_1d else raw_np
    if w_np.ndim != 2:
        raise ValueError(f"weights must be 1D or 2D, got shape {raw_np.shape}")
    t_len, a_len = w_np.shape

    static_blocks_np: list[np.ndarray] = []
    if dollar_neutral:
        static_blocks_np.append(np.ones((a_len, 1), dtype=np.float64))
    if sector_ids is not None:
        static_blocks_np.append(_sector_one_hot_np(sector_ids, a_len))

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

    out_np = np.zeros_like(w_np)
    for t in range(t_len):
        row = w_np[t]
        valid = np.isfinite(row)
        if fl_np is not None:
            fl_row = fl_np if fl_np.ndim == 2 else fl_np[t]
            valid = valid & np.all(np.isfinite(fl_row), axis=1)
        else:
            fl_row = None
        idx = np.flatnonzero(valid)
        if len(idx) == 0:
            continue
        blocks = [blk[idx] for blk in static_blocks_np]
        if fl_row is not None:
            blocks.append(fl_row[idx])
        c_mat = np.concatenate(blocks, axis=1) if blocks else np.empty((len(idx), 0), dtype=np.float64)
        proj = _project_orthogonal_np(row[idx], c_mat, tol)
        if gross_leverage is not None:
            l1 = float(np.sum(np.abs(proj)))
            proj = proj * (gross_leverage / l1) if l1 > tol else np.zeros_like(proj)
        out_np[t, idx] = proj

    return out_np[0] if squeeze_1d else out_np
