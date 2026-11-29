"""Strictly causal PyTorch/CUDA/Triton & CPU intraday microstructure kernels for ALPHA-16.

Implements reusable, zero-lookahead kernels operating on 5-minute RTH intraday cubes `(T, A, S)`
and daily return panels `(T, A)`:
  - Exact RTH overnight (`close_{t-1} -> open_t`) vs intraday (`open_t -> close_t`) decomposition
  - Depth-2 Path Signature / Lévy Area kernel (`Lyons 1998`) between normalized intraday log-price
    path `X` and cumulative volume / VWAP-imbalance path `Y` (with fused Triton JIT CUDA dispatch)
  - Multi-scale rough volatility scaling ratio (`5m` vs `30m` vs `daily` RV) & local Hurst proxy
    (`Gatheral-Jaisson-Rosenbaum 2018`, with fused Triton JIT CUDA dispatch)
  - Causal rolling cross-stock lead-lag partial-correlation / diffusion graph (`Cohen-Frazzini 2008`)

Every kernel enforces strict bitwise causality: perturbing any observation at session `t + 1`
leaves every output at session `<= t` bitwise identical.
"""

from __future__ import annotations

import math
from collections.abc import Sequence
from dataclasses import dataclass
from typing import Any

import numpy as np

from bayn_research.kernels.gpu_ops import (
    TRITON_KERNEL_REGISTRY,
    _is_torch_tensor,
    _rolling_mean_causal_np,
    _rolling_mean_causal_torch,
    _rolling_zscore_causal_np,
    _rolling_zscore_causal_torch,
    has_triton,
    rolling_pca_residuals,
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


if triton is not None and tl is not None:  # pragma: no cover - CUDA/Triton GPU path

    @triton.jit
    def _triton_levy_area_signature_kernel(
        closes_ptr,
        volumes_ptr,
        vwaps_ptr,
        slots_ptr,
        levy_pv_ptr,
        levy_pv_norm_ptr,
        levy_vwap_ptr,
        x_end_ptr,
        n_assets,
        n_slots,
        has_vwap,
        min_valid_slots,
        eps,
        BLOCK_S: tl.constexpr,
    ):
        """Fused per-(t, a) depth-2 Lévy area kernel across intraday 5m RTH slots.

        Computes:
          - `A_pv = 0.5 * sum_s (dX_s * U_{s-1} - dU_s * X_{s-1})` where `X_s = ln(C_s / C_first)`
            and `U_s = cumsum(V_s) / sum(V)` is cumulative volume clock.
          - `A_pv_norm = A_pv / sqrt(sum(dX_s^2))` (volatility-normalized dimensionless shape).
          - `A_vwap = 0.5 * sum_s (dX_s * Y_{s-1} - dY_s * X_{s-1})` where
            `Y_s = cumsum(V_s * (C_s - VW_s) / VW_s) / sum(V)` when `has_vwap == 1`.
        """
        pid = tl.program_id(axis=0)
        t_idx = pid // n_assets
        row_offset = pid * n_slots
        sess_slots = tl.load(slots_ptr + t_idx)

        offs = tl.arange(0, BLOCK_S)
        in_sess = (offs < n_slots) & (offs < sess_slots)

        c = tl.load(closes_ptr + row_offset + offs, mask=in_sess, other=0.0).to(tl.float64)
        v = tl.load(volumes_ptr + row_offset + offs, mask=in_sess, other=0.0).to(tl.float64)
        valid = (
            in_sess
            & (c == c)
            & (v == v)
            & (c > 0.0)
            & (v >= 0.0)
            & (tl.abs(c) < float("inf"))
            & (tl.abs(v) < float("inf"))
        )

        if has_vwap == 1:
            vw = tl.load(vwaps_ptr + row_offset + offs, mask=in_sess, other=0.0).to(tl.float64)
            valid = valid & (vw == vw) & (vw > 0.0) & (tl.abs(vw) < float("inf"))
        else:
            vw = c

        valid_cnt = tl.sum(tl.where(valid, 1, 0), axis=0)
        total_vol = tl.sum(tl.where(valid, v, 0.0), axis=0)

        # Identify first and last valid bar indices inside the session
        first_idx = tl.min(tl.where(valid, offs, BLOCK_S), axis=0)
        last_idx = tl.max(tl.where(valid, offs, -1), axis=0)

        c_first = tl.sum(tl.where(offs == first_idx, c, 0.0), axis=0)
        c_last = tl.sum(tl.where(offs == last_idx, c, 0.0), axis=0)
        safe_c_first = tl.where(c_first > 0.0, c_first, 1.0)
        safe_vol = tl.where(total_vol > eps, total_vol, 1.0)
        has_enough = (valid_cnt >= min_valid_slots) & (total_vol > eps) & (c_first > 0.0)

        x_prev = tl.zeros((), dtype=tl.float64)
        u_prev = tl.zeros((), dtype=tl.float64)
        y_prev = tl.zeros((), dtype=tl.float64)
        has_prev = tl.zeros((), dtype=tl.int32)
        area_pv = tl.zeros((), dtype=tl.float64)
        area_vw = tl.zeros((), dtype=tl.float64)
        sum_dx2 = tl.zeros((), dtype=tl.float64)
        for s in range(0, BLOCK_S):
            in_b = (s < n_slots) & (s < sess_slots)
            c_s = tl.load(closes_ptr + row_offset + s, mask=in_b, other=0.0).to(tl.float64)
            v_s = tl.load(volumes_ptr + row_offset + s, mask=in_b, other=0.0).to(tl.float64)
            is_ok = (
                in_b
                & (c_s == c_s)
                & (v_s == v_s)
                & (c_s > 0.0)
                & (v_s >= 0.0)
                & (tl.abs(c_s) < float("inf"))
                & (tl.abs(v_s) < float("inf"))
            )
            if has_vwap == 1:
                vw_s = tl.load(vwaps_ptr + row_offset + s, mask=in_b, other=0.0).to(tl.float64)
                is_ok = is_ok & (vw_s == vw_s) & (vw_s > 0.0) & (tl.abs(vw_s) < float("inf"))
            else:
                vw_s = c_s
            safe_cs = tl.where(is_ok, c_s, safe_c_first)
            safe_vws = tl.where(is_ok, vw_s, 1.0)
            x_s = tl.log(safe_cs / safe_c_first)
            du_s = tl.where(is_ok, v_s / safe_vol, 0.0)
            dy_s = tl.where(is_ok, du_s * ((safe_cs - safe_vws) / safe_vws), 0.0)
            u_s = u_prev + du_s
            y_s = y_prev + dy_s
            step_ok = is_ok & (has_prev == 1)
            dx_s = tl.where(step_ok, x_s - x_prev, 0.0)
            area_pv = area_pv + tl.where(step_ok, 0.5 * (dx_s * u_prev - du_s * x_prev), 0.0)
            area_vw = area_vw + tl.where(step_ok, 0.5 * (dx_s * y_prev - dy_s * x_prev), 0.0)
            sum_dx2 = sum_dx2 + tl.where(step_ok, dx_s * dx_s, 0.0)
            x_prev = tl.where(is_ok, x_s, x_prev)
            u_prev = tl.where(is_ok, u_s, u_prev)
            y_prev = tl.where(is_ok, y_s, y_prev)
            has_prev = tl.where(is_ok, 1, has_prev)

        rv_scale = tl.sqrt(tl.maximum(sum_dx2, 0.0))
        norm_ok = has_enough & (rv_scale > eps)
        safe_rv = tl.where(norm_ok, rv_scale, 1.0)
        x_end_val = tl.where(
            has_enough & (c_last > 0.0),
            tl.log(tl.where(c_last > 0.0, c_last, 1.0) / safe_c_first),
            float("nan"),
        )

        tl.store(levy_pv_ptr + pid, tl.where(has_enough, area_pv, float("nan")))
        tl.store(levy_pv_norm_ptr + pid, tl.where(norm_ok, area_pv / safe_rv, float("nan")))
        tl.store(levy_vwap_ptr + pid, tl.where(has_enough & (has_vwap == 1), area_vw, float("nan")))
        tl.store(x_end_ptr + pid, x_end_val)

    @triton.jit
    def _triton_multiscale_rv_kernel(
        closes_ptr,
        slots_ptr,
        rv_fast_ptr,
        rv_mid_ptr,
        rv_daily_ptr,
        n_assets,
        n_slots,
        fast_step,
        mid_step,
        min_valid_slots,
        BLOCK_S: tl.constexpr,
    ):
        """Fused per-(t, a) multi-scale realized variance kernel (fast=5m, mid=30m, daily)."""
        pid = tl.program_id(axis=0)
        t_idx = pid // n_assets
        row_offset = pid * n_slots
        sess_slots = tl.load(slots_ptr + t_idx)

        offs = tl.arange(0, BLOCK_S)
        in_sess = (offs < n_slots) & (offs < sess_slots)
        c = tl.load(closes_ptr + row_offset + offs, mask=in_sess, other=0.0).to(tl.float64)
        valid = in_sess & (c == c) & (c > 0.0) & (tl.abs(c) < float("inf"))
        valid_cnt = tl.sum(tl.where(valid, 1, 0), axis=0)
        has_enough = valid_cnt >= min_valid_slots

        # Vectorized fast_step (5m) and subsampled mid_step (30m) realized variance
        offs_f = offs + fast_step
        in_f = in_sess & (offs_f < n_slots) & (offs_f < sess_slots)
        c_f = tl.load(closes_ptr + row_offset + offs_f, mask=in_f, other=0.0).to(tl.float64)
        ok_f = valid & in_f & (c_f == c_f) & (c_f > 0.0) & (tl.abs(c_f) < float("inf"))
        lr_f = tl.log(tl.where(ok_f, c_f, 1.0) / tl.where(ok_f, c, 1.0))
        rv_fast_acc = tl.sum(tl.where(ok_f, lr_f * lr_f, 0.0), axis=0)
        n_fast = tl.sum(tl.where(ok_f, 1, 0), axis=0)
        rv_fast = rv_fast_acc / tl.maximum(fast_step.to(tl.float64), 1.0)

        offs_m = offs + mid_step
        in_m = in_sess & (offs_m < n_slots) & (offs_m < sess_slots)
        c_m = tl.load(closes_ptr + row_offset + offs_m, mask=in_m, other=0.0).to(tl.float64)
        ok_m = valid & in_m & (c_m == c_m) & (c_m > 0.0) & (tl.abs(c_m) < float("inf"))
        lr_m = tl.log(tl.where(ok_m, c_m, 1.0) / tl.where(ok_m, c, 1.0))
        rv_mid_acc = tl.sum(tl.where(ok_m, lr_m * lr_m, 0.0), axis=0)
        n_mid = tl.sum(tl.where(ok_m, 1, 0), axis=0)
        rv_mid = rv_mid_acc / tl.maximum(mid_step.to(tl.float64), 1.0)

        first_idx = tl.min(tl.where(valid, offs, BLOCK_S), axis=0)
        last_idx = tl.max(tl.where(valid, offs, -1), axis=0)
        c_first = tl.sum(tl.where(offs == first_idx, c, 0.0), axis=0)
        c_last = tl.sum(tl.where(offs == last_idx, c, 0.0), axis=0)
        daily_ok = has_enough & (c_first > 0.0) & (c_last > 0.0) & (last_idx > first_idx)
        lr_day = tl.log(tl.where(daily_ok, c_last, 1.0) / tl.where(daily_ok, c_first, 1.0))
        rv_daily = lr_day * lr_day

        tl.store(rv_fast_ptr + pid, tl.where(has_enough & (n_fast > 0), rv_fast, float("nan")))
        tl.store(rv_mid_ptr + pid, tl.where(has_enough & (n_mid > 0), rv_mid, float("nan")))
        tl.store(rv_daily_ptr + pid, tl.where(daily_ok, rv_daily, float("nan")))

    TRITON_KERNEL_REGISTRY["levy_area_signature"] = _triton_levy_area_signature_kernel
    TRITON_KERNEL_REGISTRY["multiscale_rv"] = _triton_multiscale_rv_kernel


@dataclass(frozen=True)
class RthSessionDecomposition:
    """Exact RTH open/close/VWAP session summary and overnight vs intraday returns."""

    rth_open: Any  # (T, A) first RTH 5m bar open (09:30-09:35 ET)
    rth_high: Any  # (T, A) session RTH high
    rth_low: Any  # (T, A) session RTH low
    rth_close: Any  # (T, A) last RTH 5m bar close (15:55-16:00 ET or half-day close)
    rth_volume: Any  # (T, A) total RTH volume
    rth_vwap: Any  # (T, A) volume-weighted RTH VWAP
    overnight_returns: Any  # (T, A) open_t / close_{t-1} - 1
    intraday_returns: Any  # (T, A) close_t / open_t - 1
    close_returns: Any  # (T, A) close_t / close_{t-1} - 1


@dataclass(frozen=True)
class PathSignatureFeatures:
    """Strictly causal depth-2 path signature (Lévy area) microstructure features."""

    levy_area_pv: Any  # (T, A) raw Lévy area between log-price X and cumulative volume clock U
    levy_area_pv_norm: Any  # (T, A) vol-normalized dimensionless Lévy area A_pv / sqrt(RV)
    levy_area_vwap_imbal: Any | None  # (T, A) Lévy area between log-price X and cumulative VWAP-imbalance Y
    log_price_end: Any  # (T, A) depth-1 log-price increment ln(C_last / C_first)
    levy_area_zscore: Any  # (T, A) causal trailing rolling z-score of levy_area_pv_norm


@dataclass(frozen=True)
class RoughVolatilityFeatures:
    """Strictly causal multi-scale realized volatility ratios and local Hurst roughness proxy."""

    rv_fast: Any  # (T, A) session 5m realized variance
    rv_mid: Any  # (T, A) session subsampled 30m realized variance
    rv_daily: Any  # (T, A) session squared intraday log-return
    vol_ratio_fast_mid: Any  # (T, A) causal rolling sqrt(mean(rv_fast) / mean(rv_mid))
    vol_ratio_mid_daily: Any  # (T, A) causal rolling sqrt(mean(rv_mid) / mean(rv_daily))
    hurst_return_proxy: Any  # (T, A) causal multiscale log-variance scaling Hurst proxy
    hurst_vol_roughness: Any  # (T, A) causal Gatheral-Jaisson-Rosenbaum log-vol roughness H_hat


@dataclass(frozen=True)
class LeadLagGraphFeatures:
    """Strictly causal rolling cross-stock lead-lag partial-correlation / diffusion graph."""

    diffusion_signal: Any  # (T, A) predicted peer diffusion score for session t -> next horizon
    leader_strength: Any  # (T, A) out-degree absolute causal influence of asset i on peers
    follower_predictability: Any  # (T, A) in-degree total lagged coupling into asset j
    residual_returns: Any  # (T, A) causal PCA-residualized or cross-sectionally demeaned returns


def _normalize_session_slots_np(session_slots: Any | None, t_len: int, s_len: int) -> np.ndarray:
    if session_slots is None:
        return np.full(t_len, s_len, dtype=np.int64)
    arr = np.asarray(session_slots, dtype=np.int64)
    if arr.shape != (t_len,):
        raise ValueError(f"session_slots must have shape ({t_len},), got {arr.shape}")
    if np.any(arr < 1) or np.any(arr > s_len):
        raise ValueError(f"session_slots values must lie in [1, {s_len}]")
    return arr


def extract_rth_open_close_returns(
    opens_5m: Any,
    highs_5m: Any,
    lows_5m: Any,
    closes_5m: Any,
    volumes_5m: Any,
    vwaps_5m: Any,
    *,
    session_slots: Any | None = None,
    fallback_to_first_last_valid: bool = False,
    eps: float = 1e-12,
) -> RthSessionDecomposition:
    """Extract exact RTH open/close/VWAP bars and overnight vs intraday returns from `(T, A, S)` 5m data.

    By default uses strictly slot `0` (`09:30-09:35 ET`) for `rth_open` and `session_slots[t] - 1`
    (`15:55-16:00 ET` or scheduled half-day close) for `rth_close`. When
    `fallback_to_first_last_valid=True`, uses the first valid RTH bar open and last valid RTH bar
    close within `[0 .. session_slots[t] - 1]` (never crossing session boundaries or fabricating bars).
    """
    is_torch = _is_torch_tensor(closes_5m)
    o_np = opens_5m.detach().cpu().numpy() if is_torch else np.asarray(opens_5m)
    h_np = highs_5m.detach().cpu().numpy() if is_torch else np.asarray(highs_5m)
    l_np = lows_5m.detach().cpu().numpy() if is_torch else np.asarray(lows_5m)
    c_np = closes_5m.detach().cpu().numpy() if is_torch else np.asarray(closes_5m)
    v_np = volumes_5m.detach().cpu().numpy() if is_torch else np.asarray(volumes_5m)
    vw_np = vwaps_5m.detach().cpu().numpy() if is_torch else np.asarray(vwaps_5m)

    if c_np.ndim != 3 or not (o_np.shape == h_np.shape == l_np.shape == c_np.shape == v_np.shape == vw_np.shape):
        raise ValueError("All 5m OHLCV+VWAP inputs must share 3D shape (T, A, S)")

    t_len, a_len, s_len = c_np.shape
    slots_in = session_slots.detach().cpu().numpy() if _is_torch_tensor(session_slots) else session_slots
    slots = _normalize_session_slots_np(slots_in, t_len, s_len)
    t_idx = np.arange(t_len, dtype=np.int64)
    last_slot = slots - 1

    o64 = o_np.astype(np.float64, copy=False)
    h64 = h_np.astype(np.float64, copy=False)
    l64 = l_np.astype(np.float64, copy=False)
    c64 = c_np.astype(np.float64, copy=False)
    v64 = v_np.astype(np.float64, copy=False)
    vw64 = vw_np.astype(np.float64, copy=False)

    slot_grid = np.arange(s_len, dtype=np.int64)[None, None, :]
    in_sess = slot_grid < slots[:, None, None]

    rth_open = np.where(np.isfinite(o64[:, :, 0]) & (o64[:, :, 0] > 0.0), o64[:, :, 0], np.nan)
    raw_close = c64[t_idx, :, last_slot]
    rth_close = np.where(np.isfinite(raw_close) & (raw_close > 0.0), raw_close, np.nan)
    if fallback_to_first_last_valid:
        valid_o = in_sess & np.isfinite(o64) & (o64 > 0.0)
        valid_c = in_sess & np.isfinite(c64) & (c64 > 0.0)
        t_grid, a_grid = np.meshgrid(t_idx, np.arange(a_len, dtype=np.int64), indexing="ij")
        first_o_idx = np.argmax(valid_o, axis=2)
        last_c_idx = s_len - 1 - np.argmax(valid_c[:, :, ::-1], axis=2)
        fb_open = np.where(np.any(valid_o, axis=2), o64[t_grid, a_grid, first_o_idx], np.nan)
        fb_close = np.where(np.any(valid_c, axis=2), c64[t_grid, a_grid, last_c_idx], np.nan)
        rth_open = np.where(np.isfinite(rth_open), rth_open, fb_open)
        rth_close = np.where(np.isfinite(rth_close), rth_close, fb_close)

    valid_h = in_sess & np.isfinite(h64) & (h64 > 0.0)
    valid_l = in_sess & np.isfinite(l64) & (l64 > 0.0)
    rth_high = np.where(np.any(valid_h, axis=2), np.max(np.where(valid_h, h64, -np.inf), axis=2), np.nan)
    rth_low = np.where(np.any(valid_l, axis=2), np.min(np.where(valid_l, l64, np.inf), axis=2), np.nan)

    valid_v = in_sess & np.isfinite(v64) & (v64 >= 0.0)
    has_v = np.any(valid_v, axis=2)
    rth_volume = np.where(has_v, np.sum(np.where(valid_v, v64, 0.0), axis=2), np.nan)

    valid_vw = valid_v & np.isfinite(vw64) & (vw64 > 0.0)
    vw_vol = np.sum(np.where(valid_vw, v64, 0.0), axis=2)
    vw_dol = np.sum(np.where(valid_vw, v64 * vw64, 0.0), axis=2)
    rth_vwap = np.where(vw_vol > eps, vw_dol / np.where(vw_vol > eps, vw_vol, 1.0), np.nan)

    valid_oc = np.isfinite(rth_open) & np.isfinite(rth_close) & (rth_open > 0.0) & (rth_close > 0.0)
    intraday_returns = np.where(valid_oc, rth_close / np.where(valid_oc, rth_open, 1.0) - 1.0, np.nan)

    overnight_returns = np.full((t_len, a_len), np.nan, dtype=np.float64)
    close_returns = np.full((t_len, a_len), np.nan, dtype=np.float64)
    if t_len > 1:
        prev_c = rth_close[:-1]
        curr_o = rth_open[1:]
        curr_c = rth_close[1:]
        valid_on = np.isfinite(prev_c) & np.isfinite(curr_o) & (prev_c > 0.0) & (curr_o > 0.0)
        overnight_returns[1:] = np.where(valid_on, curr_o / np.where(valid_on, prev_c, 1.0) - 1.0, np.nan)
        valid_cc = np.isfinite(prev_c) & np.isfinite(curr_c) & (prev_c > 0.0) & (curr_c > 0.0)
        close_returns[1:] = np.where(valid_cc, curr_c / np.where(valid_cc, prev_c, 1.0) - 1.0, np.nan)

    if is_torch:  # pragma: no cover - PyTorch GPU/CPU path
        dev = closes_5m.device
        dt = closes_5m.dtype
        return RthSessionDecomposition(
            rth_open=torch.as_tensor(rth_open, dtype=dt, device=dev),
            rth_high=torch.as_tensor(rth_high, dtype=dt, device=dev),
            rth_low=torch.as_tensor(rth_low, dtype=dt, device=dev),
            rth_close=torch.as_tensor(rth_close, dtype=dt, device=dev),
            rth_volume=torch.as_tensor(rth_volume, dtype=dt, device=dev),
            rth_vwap=torch.as_tensor(rth_vwap, dtype=dt, device=dev),
            overnight_returns=torch.as_tensor(overnight_returns, dtype=dt, device=dev),
            intraday_returns=torch.as_tensor(intraday_returns, dtype=dt, device=dev),
            close_returns=torch.as_tensor(close_returns, dtype=dt, device=dev),
        )

    return RthSessionDecomposition(
        rth_open=rth_open,
        rth_high=rth_high,
        rth_low=rth_low,
        rth_close=rth_close,
        rth_volume=rth_volume,
        rth_vwap=rth_vwap,
        overnight_returns=overnight_returns,
        intraday_returns=intraday_returns,
        close_returns=close_returns,
    )


def _levy_area_np(
    closes: np.ndarray,
    volumes: np.ndarray,
    vwaps: np.ndarray | None,
    slots: np.ndarray,
    min_valid_slots: int,
    eps: float,
) -> tuple[np.ndarray, np.ndarray, np.ndarray | None, np.ndarray]:
    t_len, a_len, s_len = closes.shape
    c64 = np.asarray(closes, dtype=np.float64)
    v64 = np.asarray(volumes, dtype=np.float64)
    vw64 = np.asarray(vwaps, dtype=np.float64) if vwaps is not None else None

    slot_grid = np.arange(s_len, dtype=np.int64)[None, None, :]
    in_sess = slot_grid < slots[:, None, None]
    valid = in_sess & np.isfinite(c64) & np.isfinite(v64) & (c64 > 0.0) & (v64 >= 0.0)
    if vw64 is not None:
        valid &= np.isfinite(vw64) & (vw64 > 0.0)

    valid_cnt = np.sum(valid, axis=2)
    total_vol = np.sum(np.where(valid, v64, 0.0), axis=2)
    has_enough = (valid_cnt >= min_valid_slots) & (total_vol > eps)

    # First & last valid slot indices per (t, a)
    first_idx = np.argmax(valid, axis=2)
    last_idx = s_len - 1 - np.argmax(valid[:, :, ::-1], axis=2)
    t_grid, a_grid = np.meshgrid(np.arange(t_len), np.arange(a_len), indexing="ij")
    c_first = c64[t_grid, a_grid, first_idx]
    c_last = c64[t_grid, a_grid, last_idx]
    safe_c_first = np.where(has_enough & (c_first > 0.0), c_first, 1.0)
    safe_vol = np.where(has_enough, total_vol, 1.0)

    # Forward-fill log_c across interior missing slots for exact causal step differences
    safe_c = np.where(valid, c64, safe_c_first[:, :, None])
    log_c = np.log(safe_c / safe_c_first[:, :, None])
    x_path = np.zeros_like(log_c)
    has_seen = np.zeros((t_len, a_len), dtype=bool)
    x_curr = np.zeros((t_len, a_len), dtype=np.float64)
    for s in range(s_len):
        v_s = valid[:, :, s]
        x_curr = np.where(v_s, log_c[:, :, s], x_curr)
        has_seen |= v_s
        x_path[:, :, s] = np.where(has_seen, x_curr, 0.0)

    du = np.where(valid, v64 / safe_vol[:, :, None], 0.0)
    u_path = np.cumsum(du, axis=2)
    u_prev = u_path - du

    dx = np.zeros_like(x_path)
    x_prev = np.zeros_like(x_path)
    if s_len > 1:
        x_prev[:, :, 1:] = x_path[:, :, :-1]
        # Zero out the first valid transition (from sentinel 0 before first valid bar)
        is_after_first = slot_grid > first_idx[:, :, None]
        dx[:, :, 1:] = np.where(valid[:, :, 1:] & is_after_first[:, :, 1:], x_path[:, :, 1:] - x_prev[:, :, 1:], 0.0)

    # Exact Lévy area on valid bars strictly after the first valid bar
    is_after_first = slot_grid > first_idx[:, :, None]
    active = valid & is_after_first
    area_pv = 0.5 * np.sum(np.where(active, dx * u_prev - du * x_prev, 0.0), axis=2)
    sum_dx2 = np.sum(np.where(active, dx * dx, 0.0), axis=2)
    rv_scale = np.sqrt(np.maximum(sum_dx2, 0.0))

    levy_pv = np.where(has_enough, area_pv, np.nan)
    norm_ok = has_enough & (rv_scale > eps)
    levy_pv_norm = np.where(norm_ok, area_pv / np.where(norm_ok, rv_scale, 1.0), np.nan)
    x_end = np.where(
        has_enough & (c_last > 0.0), np.log(np.where(has_enough & (c_last > 0.0), c_last, 1.0) / safe_c_first), np.nan
    )

    levy_vwap: np.ndarray | None = None
    if vw64 is not None:
        safe_vw = np.where(valid, vw64, 1.0)
        dy = np.where(valid, du * ((c64 - safe_vw) / safe_vw), 0.0)
        y_path = np.cumsum(dy, axis=2)
        y_prev = y_path - dy
        area_vw = 0.5 * np.sum(np.where(active, dx * y_prev - dy * x_prev, 0.0), axis=2)
        levy_vwap = np.where(has_enough, area_vw, np.nan)

    return levy_pv, levy_pv_norm, levy_vwap, x_end


def _levy_area_torch(
    closes: Any,
    volumes: Any,
    vwaps: Any | None,
    slots_t: Any,
    min_valid_slots: int,
    eps: float,
) -> tuple[Any, Any, Any | None, Any]:  # pragma: no cover - PyTorch GPU/CPU path
    t_len, a_len, s_len = closes.shape
    device = closes.device
    c64 = closes.to(dtype=torch.float64)
    v64 = volumes.to(dtype=torch.float64)
    vw64 = vwaps.to(dtype=torch.float64) if vwaps is not None else None

    if (
        has_triton()
        and "levy_area_signature" in TRITON_KERNEL_REGISTRY
        and c64.is_cuda
        and v64.is_cuda
        and (vw64 is None or vw64.is_cuda)
        and s_len <= 128
        and t_len * a_len > 0
    ):
        c_c = c64.contiguous()
        v_c = v64.contiguous()
        vw_c = vw64.contiguous() if vw64 is not None else c_c
        slots_c = slots_t.to(dtype=torch.int32, device=device).contiguous()
        n_paths = t_len * a_len
        levy_pv = torch.empty((n_paths,), dtype=torch.float64, device=device)
        levy_pv_norm = torch.empty((n_paths,), dtype=torch.float64, device=device)
        levy_vwap = torch.empty((n_paths,), dtype=torch.float64, device=device)
        x_end = torch.empty((n_paths,), dtype=torch.float64, device=device)
        block_s = 128 if s_len > 64 else 64
        TRITON_KERNEL_REGISTRY["levy_area_signature"][(n_paths,)](
            c_c,
            v_c,
            vw_c,
            slots_c,
            levy_pv,
            levy_pv_norm,
            levy_vwap,
            x_end,
            a_len,
            s_len,
            1 if vw64 is not None else 0,
            min_valid_slots,
            eps,
            BLOCK_S=block_s,
        )
        return (
            levy_pv.view(t_len, a_len),
            levy_pv_norm.view(t_len, a_len),
            levy_vwap.view(t_len, a_len) if vw64 is not None else None,
            x_end.view(t_len, a_len),
        )

    slot_grid = torch.arange(s_len, dtype=torch.long, device=device).view(1, 1, s_len)
    in_sess = slot_grid < slots_t.view(t_len, 1, 1)
    valid = in_sess & torch.isfinite(c64) & torch.isfinite(v64) & (c64 > 0.0) & (v64 >= 0.0)
    if vw64 is not None:
        valid = valid & torch.isfinite(vw64) & (vw64 > 0.0)

    valid_cnt = torch.sum(valid, dim=2)
    total_vol = torch.sum(torch.where(valid, v64, torch.zeros_like(v64)), dim=2)
    has_enough = (valid_cnt >= min_valid_slots) & (total_vol > eps)

    first_idx = torch.argmax(valid.to(dtype=torch.int64), dim=2)
    last_idx = s_len - 1 - torch.argmax(torch.flip(valid.to(dtype=torch.int64), dims=[2]), dim=2)
    c_first = torch.gather(c64, 2, first_idx.unsqueeze(-1)).squeeze(-1)
    c_last = torch.gather(c64, 2, last_idx.unsqueeze(-1)).squeeze(-1)
    safe_c_first = torch.where(has_enough & (c_first > 0.0), c_first, torch.ones_like(c_first))
    safe_vol = torch.where(has_enough, total_vol, torch.ones_like(total_vol))

    safe_c = torch.where(valid, c64, safe_c_first.unsqueeze(-1))
    log_c = torch.log(safe_c / safe_c_first.unsqueeze(-1))

    x_path = torch.zeros_like(log_c)
    has_seen = torch.zeros((t_len, a_len), dtype=torch.bool, device=device)
    x_curr = torch.zeros((t_len, a_len), dtype=torch.float64, device=device)
    for s in range(s_len):
        v_s = valid[:, :, s]
        x_curr = torch.where(v_s, log_c[:, :, s], x_curr)
        has_seen = has_seen | v_s
        x_path[:, :, s] = torch.where(has_seen, x_curr, torch.zeros_like(x_curr))

    du = torch.where(valid, v64 / safe_vol.unsqueeze(-1), torch.zeros_like(v64))
    u_path = torch.cumsum(du, dim=2)
    u_prev = u_path - du

    x_prev = torch.zeros_like(x_path)
    dx = torch.zeros_like(x_path)
    is_after_first = slot_grid > first_idx.unsqueeze(-1)
    if s_len > 1:
        x_prev[:, :, 1:] = x_path[:, :, :-1]
        dx[:, :, 1:] = torch.where(
            valid[:, :, 1:] & is_after_first[:, :, 1:],
            x_path[:, :, 1:] - x_prev[:, :, 1:],
            torch.zeros_like(x_path[:, :, 1:]),
        )

    active = valid & is_after_first
    area_pv = 0.5 * torch.sum(torch.where(active, dx * u_prev - du * x_prev, torch.zeros_like(dx)), dim=2)
    sum_dx2 = torch.sum(torch.where(active, dx * dx, torch.zeros_like(dx)), dim=2)
    rv_scale = torch.sqrt(torch.clamp(sum_dx2, min=0.0))

    nan_mat = torch.full((t_len, a_len), float("nan"), dtype=torch.float64, device=device)
    levy_pv = torch.where(has_enough, area_pv, nan_mat)
    norm_ok = has_enough & (rv_scale > eps)
    levy_pv_norm = torch.where(norm_ok, area_pv / torch.where(norm_ok, rv_scale, torch.ones_like(rv_scale)), nan_mat)
    x_end = torch.where(
        has_enough & (c_last > 0.0),
        torch.log(torch.where(has_enough & (c_last > 0.0), c_last, torch.ones_like(c_last)) / safe_c_first),
        nan_mat,
    )

    levy_vwap = None
    if vw64 is not None:
        safe_vw = torch.where(valid, vw64, torch.ones_like(vw64))
        dy = torch.where(valid, du * ((c64 - safe_vw) / safe_vw), torch.zeros_like(du))
        y_path = torch.cumsum(dy, dim=2)
        y_prev = y_path - dy
        area_vw = 0.5 * torch.sum(torch.where(active, dx * y_prev - dy * x_prev, torch.zeros_like(dx)), dim=2)
        levy_vwap = torch.where(has_enough, area_vw, nan_mat)

    return levy_pv, levy_pv_norm, levy_vwap, x_end


def path_signature_levy_area(
    closes_5m: Any,
    volumes_5m: Any,
    vwaps_5m: Any | None = None,
    *,
    session_slots: Any | None = None,
    zscore_window: int = 20,
    min_valid_slots: int = 12,
    eps: float = 1e-12,
) -> PathSignatureFeatures:
    """Compute strictly causal depth-2 path signature / Lévy area across `(T, A, S)` 5m paths.

    Captures intraday path-order asymmetry between log-price `X_s = ln(C_s / C_0)` and
    cumulative volume clock `U_s` (plus optional cumulative VWAP-imbalance `Y_s`):
      `A_t = 0.5 * sum_s (dX_s * U_{s-1} - dU_s * X_{s-1})`.

    Dispatches automatically to the fused Triton JIT CUDA kernel when running on CUDA with Triton.
    """
    if zscore_window < 2:
        raise ValueError(f"zscore_window must be >= 2, got {zscore_window}")
    if min_valid_slots < 2:
        raise ValueError(f"min_valid_slots must be >= 2, got {min_valid_slots}")

    if _is_torch_tensor(closes_5m):  # pragma: no cover - PyTorch GPU/CPU path
        if closes_5m.ndim != 3:
            raise ValueError(f"closes_5m must have shape (T, A, S), got {tuple(closes_5m.shape)}")
        t_len, a_len, s_len = closes_5m.shape
        v_t = torch.as_tensor(volumes_5m, device=closes_5m.device)
        if v_t.shape != (t_len, a_len, s_len):
            raise ValueError(f"volumes_5m shape {tuple(v_t.shape)} does not match {(t_len, a_len, s_len)}")
        vw_t = None
        if vwaps_5m is not None:
            vw_t = torch.as_tensor(vwaps_5m, device=closes_5m.device)
            if vw_t.shape != (t_len, a_len, s_len):
                raise ValueError(f"vwaps_5m shape {tuple(vw_t.shape)} does not match {(t_len, a_len, s_len)}")
        slots_np = _normalize_session_slots_np(
            session_slots.detach().cpu().numpy() if _is_torch_tensor(session_slots) else session_slots,
            t_len,
            s_len,
        )
        slots_t = torch.as_tensor(slots_np, dtype=torch.long, device=closes_5m.device)
        levy_pv, levy_pv_norm, levy_vwap, x_end = _levy_area_torch(closes_5m, v_t, vw_t, slots_t, min_valid_slots, eps)
        zscore = _rolling_zscore_causal_torch(levy_pv_norm, torch.isfinite(levy_pv_norm), zscore_window, eps)
        dt = closes_5m.dtype
        return PathSignatureFeatures(
            levy_area_pv=levy_pv.to(dtype=dt),
            levy_area_pv_norm=levy_pv_norm.to(dtype=dt),
            levy_area_vwap_imbal=levy_vwap.to(dtype=dt) if levy_vwap is not None else None,
            log_price_end=x_end.to(dtype=dt),
            levy_area_zscore=zscore.to(dtype=dt),
        )

    c_np = np.asarray(closes_5m, dtype=np.float64)
    v_np = np.asarray(volumes_5m, dtype=np.float64)
    if c_np.ndim != 3 or v_np.shape != c_np.shape:
        raise ValueError("closes_5m and volumes_5m must share 3D shape (T, A, S)")
    vw_np = None
    if vwaps_5m is not None:
        vw_np = np.asarray(vwaps_5m, dtype=np.float64)
        if vw_np.shape != c_np.shape:
            raise ValueError("vwaps_5m must match closes_5m shape (T, A, S)")
    t_len, _a_len, s_len = c_np.shape
    slots_np = _normalize_session_slots_np(session_slots, t_len, s_len)
    levy_pv, levy_pv_norm, levy_vwap, x_end = _levy_area_np(c_np, v_np, vw_np, slots_np, min_valid_slots, eps)
    zscore = _rolling_zscore_causal_np(levy_pv_norm, np.isfinite(levy_pv_norm), zscore_window, eps)
    return PathSignatureFeatures(
        levy_area_pv=levy_pv,
        levy_area_pv_norm=levy_pv_norm,
        levy_area_vwap_imbal=levy_vwap,
        log_price_end=x_end,
        levy_area_zscore=zscore,
    )


def _compute_log_vol_hurst_np(
    rv_fast: np.ndarray,
    window: int,
    lags: tuple[int, ...],
    eps: float,
) -> np.ndarray:
    """Gatheral-Jaisson-Rosenbaum (2018) causal local log-vol roughness H_hat from variogram slope."""
    t_len, a_len = rv_fast.shape
    out = np.full((t_len, a_len), np.nan, dtype=np.float64)
    max_lag = max(lags)
    if t_len < window + max_lag:
        return out
    valid_rv = np.isfinite(rv_fast) & (rv_fast > eps)
    log_sig = np.where(valid_rv, 0.5 * np.log(np.where(valid_rv, rv_fast, 1.0)), np.nan)

    log_lags = np.log(np.asarray(lags, dtype=np.float64))
    x_c = log_lags - np.mean(log_lags)
    denom = float(np.sum(x_c * x_c))
    if denom <= eps:
        return out

    # For each lag q, compute causal rolling mean of (log_sig[t] - log_sig[t - q])^2 over `window`
    mq_list: list[np.ndarray] = []
    for q in lags:
        diff = np.full((t_len, a_len), np.nan, dtype=np.float64)
        v_pair = np.isfinite(log_sig[q:]) & np.isfinite(log_sig[:-q])
        diff[q:] = np.where(v_pair, (log_sig[q:] - log_sig[:-q]) ** 2, np.nan)
        mq = _rolling_mean_causal_np(diff, np.isfinite(diff), window)
        mq_list.append(mq)
    mq_stack = np.stack(mq_list, axis=0)  # (L, T, A)
    all_pos = np.all(np.isfinite(mq_stack) & (mq_stack > eps), axis=0)
    log_mq = np.where(all_pos[None, :, :], np.log(np.where(mq_stack > eps, mq_stack, 1.0)), 0.0)
    slope = np.tensordot(x_c, log_mq, axes=(0, 0)) / denom  # equals 2 * H_hat
    out = np.where(all_pos, 0.5 * slope, np.nan)
    return out


def _compute_log_vol_hurst_torch(
    rv_fast: Any,
    window: int,
    lags: tuple[int, ...],
    eps: float,
) -> Any:  # pragma: no cover - PyTorch GPU/CPU path
    t_len, a_len = rv_fast.shape
    device = rv_fast.device
    nan_out = torch.full((t_len, a_len), float("nan"), dtype=torch.float64, device=device)
    max_lag = max(lags)
    if t_len < window + max_lag:
        return nan_out
    valid_rv = torch.isfinite(rv_fast) & (rv_fast > eps)
    log_sig = torch.where(valid_rv, 0.5 * torch.log(torch.where(valid_rv, rv_fast, torch.ones_like(rv_fast))), nan_out)

    log_lags = torch.log(torch.tensor(lags, dtype=torch.float64, device=device))
    x_c = log_lags - torch.mean(log_lags)
    denom = float(torch.sum(x_c * x_c).item())
    if denom <= eps:
        return nan_out

    mq_list: list[Any] = []
    for q in lags:
        diff = torch.full((t_len, a_len), float("nan"), dtype=torch.float64, device=device)
        v_pair = torch.isfinite(log_sig[q:]) & torch.isfinite(log_sig[:-q])
        diff[q:] = torch.where(v_pair, (log_sig[q:] - log_sig[:-q]) ** 2, torch.full_like(diff[q:], float("nan")))
        mq = _rolling_mean_causal_torch(diff, torch.isfinite(diff), window)
        mq_list.append(mq)
    mq_stack = torch.stack(mq_list, dim=0)  # (L, T, A)
    all_pos = torch.all(torch.isfinite(mq_stack) & (mq_stack > eps), dim=0)
    safe_mq = torch.where(mq_stack > eps, mq_stack, torch.ones_like(mq_stack))
    log_mq = torch.where(all_pos.unsqueeze(0), torch.log(safe_mq), torch.zeros_like(mq_stack))
    slope = torch.einsum("l,lta->ta", x_c, log_mq) / denom
    return torch.where(all_pos, 0.5 * slope, nan_out)


def rough_volatility_scaling(
    closes_5m: Any,
    *,
    session_slots: Any | None = None,
    window: int = 20,
    fast_step: int = 1,
    mid_step: int = 6,
    rough_lags: tuple[int, ...] = (1, 2, 4, 8),
    min_valid_slots: int = 24,
    eps: float = 1e-12,
) -> RoughVolatilityFeatures:
    """Compute strictly causal multi-scale realized volatility ratios & local Hurst roughness proxy.

    Measures:
      - `rv_fast` (5m), `rv_mid` (subsampled 30m), `rv_daily` (full RTH session)
      - `vol_ratio_fast_mid = sqrt(mean_w(rv_fast) / mean_w(rv_mid))`
      - `vol_ratio_mid_daily = sqrt(mean_w(rv_mid) / mean_w(rv_daily))`
      - `hurst_return_proxy = 0.5 + 0.5 * log(mean_w(rv_mid) / mean_w(rv_fast)) / log(mid_step / fast_step)`
        (equals 0.5 for Brownian motion, <0.5 for intraday mean-reverting/rough paths, >0.5 for trending paths)
      - `hurst_vol_roughness`: Gatheral-Jaisson-Rosenbaum (2018) log-volatility variogram slope `H_hat`.
    """
    if window < 2:
        raise ValueError(f"window must be >= 2, got {window}")
    if fast_step < 1 or mid_step <= fast_step:
        raise ValueError(f"Require 1 <= fast_step < mid_step, got {(fast_step, mid_step)}")
    if len(rough_lags) < 2 or any(q < 1 for q in rough_lags):
        raise ValueError(f"rough_lags must contain >= 2 positive lags, got {rough_lags}")

    log_scale_ratio = math.log(float(mid_step) / float(fast_step))

    if _is_torch_tensor(closes_5m):  # pragma: no cover - PyTorch GPU/CPU path
        if closes_5m.ndim != 3:
            raise ValueError(f"closes_5m must have shape (T, A, S), got {tuple(closes_5m.shape)}")
        t_len, a_len, s_len = closes_5m.shape
        device = closes_5m.device
        out_dt = closes_5m.dtype
        c64 = closes_5m.to(dtype=torch.float64)
        slots_np = _normalize_session_slots_np(
            session_slots.detach().cpu().numpy() if _is_torch_tensor(session_slots) else session_slots,
            t_len,
            s_len,
        )
        slots_t = torch.as_tensor(slots_np, dtype=torch.long, device=device)

        if (
            has_triton()
            and "multiscale_rv" in TRITON_KERNEL_REGISTRY
            and c64.is_cuda
            and s_len <= 128
            and t_len * a_len > 0
        ):
            c_c = c64.contiguous()
            slots_i32 = slots_t.to(dtype=torch.int32).contiguous()
            n_paths = t_len * a_len
            rv_fast_1d = torch.empty((n_paths,), dtype=torch.float64, device=device)
            rv_mid_1d = torch.empty((n_paths,), dtype=torch.float64, device=device)
            rv_daily_1d = torch.empty((n_paths,), dtype=torch.float64, device=device)
            block_s = 128 if s_len > 64 else 64
            TRITON_KERNEL_REGISTRY["multiscale_rv"][(n_paths,)](
                c_c,
                slots_i32,
                rv_fast_1d,
                rv_mid_1d,
                rv_daily_1d,
                a_len,
                s_len,
                fast_step,
                mid_step,
                min_valid_slots,
                BLOCK_S=block_s,
            )
            rv_fast = rv_fast_1d.view(t_len, a_len)
            rv_mid = rv_mid_1d.view(t_len, a_len)
            rv_daily = rv_daily_1d.view(t_len, a_len)
        else:
            slot_grid = torch.arange(s_len, dtype=torch.long, device=device).view(1, 1, s_len)
            in_sess = slot_grid < slots_t.view(t_len, 1, 1)
            valid = in_sess & torch.isfinite(c64) & (c64 > 0.0)
            valid_cnt = torch.sum(valid, dim=2)
            has_enough = valid_cnt >= min_valid_slots
            safe_c = torch.where(valid, c64, torch.ones_like(c64))
            log_c = torch.log(safe_c)

            nan_mat = torch.full((t_len, a_len), float("nan"), dtype=torch.float64, device=device)
            if s_len > fast_step:
                v_f = valid[:, :, fast_step:] & valid[:, :, :-fast_step]
                lr_f = torch.where(
                    v_f, log_c[:, :, fast_step:] - log_c[:, :, :-fast_step], torch.zeros_like(log_c[:, :, fast_step:])
                )
                rv_fast = torch.where(
                    has_enough & (torch.sum(v_f, dim=2) > 0),
                    torch.sum(lr_f * lr_f, dim=2) / float(fast_step),
                    nan_mat,
                )
            else:
                rv_fast = nan_mat.clone()

            if s_len > mid_step:
                v_m = valid[:, :, mid_step:] & valid[:, :, :-mid_step]
                lr_m = torch.where(
                    v_m, log_c[:, :, mid_step:] - log_c[:, :, :-mid_step], torch.zeros_like(log_c[:, :, mid_step:])
                )
                rv_mid = torch.where(
                    has_enough & (torch.sum(v_m, dim=2) > 0),
                    torch.sum(lr_m * lr_m, dim=2) / float(mid_step),
                    nan_mat,
                )
            else:
                rv_mid = nan_mat.clone()

            first_idx = torch.argmax(valid.to(dtype=torch.int64), dim=2)
            last_idx = s_len - 1 - torch.argmax(torch.flip(valid.to(dtype=torch.int64), dims=[2]), dim=2)
            c_first = torch.gather(c64, 2, first_idx.unsqueeze(-1)).squeeze(-1)
            c_last = torch.gather(c64, 2, last_idx.unsqueeze(-1)).squeeze(-1)
            daily_ok = has_enough & (c_first > 0.0) & (c_last > 0.0) & (last_idx > first_idx)
            lr_d = torch.log(
                torch.where(daily_ok, c_last, torch.ones_like(c_last))
                / torch.where(daily_ok, c_first, torch.ones_like(c_first))
            )
            rv_daily = torch.where(daily_ok, lr_d * lr_d, nan_mat)

        m_fast = _rolling_mean_causal_torch(rv_fast, torch.isfinite(rv_fast), window)
        m_mid = _rolling_mean_causal_torch(rv_mid, torch.isfinite(rv_mid), window)
        m_daily = _rolling_mean_causal_torch(rv_daily, torch.isfinite(rv_daily), window)

        nan_mat = torch.full((t_len, a_len), float("nan"), dtype=torch.float64, device=device)
        ok_fm = torch.isfinite(m_fast) & torch.isfinite(m_mid) & (m_fast > eps) & (m_mid > eps)
        vol_ratio_fm = torch.where(
            ok_fm,
            torch.sqrt(
                torch.where(ok_fm, m_fast, torch.ones_like(m_fast)) / torch.where(ok_fm, m_mid, torch.ones_like(m_mid))
            ),
            nan_mat,
        )
        ok_md = torch.isfinite(m_mid) & torch.isfinite(m_daily) & (m_mid > eps) & (m_daily > eps)
        vol_ratio_md = torch.where(
            ok_md,
            torch.sqrt(
                torch.where(ok_md, m_mid, torch.ones_like(m_mid))
                / torch.where(ok_md, m_daily, torch.ones_like(m_daily))
            ),
            nan_mat,
        )
        hurst_ret = torch.where(
            ok_fm,
            0.5
            + 0.5
            * torch.log(
                torch.where(ok_fm, m_mid, torch.ones_like(m_mid)) / torch.where(ok_fm, m_fast, torch.ones_like(m_fast))
            )
            / log_scale_ratio,
            nan_mat,
        )
        hurst_vol = _compute_log_vol_hurst_torch(rv_fast, window, rough_lags, eps)
        return RoughVolatilityFeatures(
            rv_fast=rv_fast.to(dtype=out_dt),
            rv_mid=rv_mid.to(dtype=out_dt),
            rv_daily=rv_daily.to(dtype=out_dt),
            vol_ratio_fast_mid=vol_ratio_fm.to(dtype=out_dt),
            vol_ratio_mid_daily=vol_ratio_md.to(dtype=out_dt),
            hurst_return_proxy=hurst_ret.to(dtype=out_dt),
            hurst_vol_roughness=hurst_vol.to(dtype=out_dt),
        )

    c_np = np.asarray(closes_5m, dtype=np.float64)
    if c_np.ndim != 3:
        raise ValueError(f"closes_5m must have shape (T, A, S), got {c_np.shape}")
    t_len, a_len, s_len = c_np.shape
    slots_np = _normalize_session_slots_np(session_slots, t_len, s_len)
    slot_grid = np.arange(s_len, dtype=np.int64)[None, None, :]
    in_sess = slot_grid < slots_np[:, None, None]
    valid = in_sess & np.isfinite(c_np) & (c_np > 0.0)
    valid_cnt = np.sum(valid, axis=2)
    has_enough = valid_cnt >= min_valid_slots
    safe_c = np.where(valid, c_np, 1.0)
    log_c = np.log(safe_c)

    if s_len > fast_step:
        v_f = valid[:, :, fast_step:] & valid[:, :, :-fast_step]
        lr_f = np.where(v_f, log_c[:, :, fast_step:] - log_c[:, :, :-fast_step], 0.0)
        rv_fast = np.where(
            has_enough & (np.sum(v_f, axis=2) > 0),
            np.sum(lr_f * lr_f, axis=2) / float(fast_step),
            np.nan,
        )
    else:
        rv_fast = np.full((t_len, a_len), np.nan, dtype=np.float64)

    if s_len > mid_step:
        v_m = valid[:, :, mid_step:] & valid[:, :, :-mid_step]
        lr_m = np.where(v_m, log_c[:, :, mid_step:] - log_c[:, :, :-mid_step], 0.0)
        rv_mid = np.where(has_enough & (np.sum(v_m, axis=2) > 0), np.sum(lr_m * lr_m, axis=2) / float(mid_step), np.nan)
    else:
        rv_mid = np.full((t_len, a_len), np.nan, dtype=np.float64)

    first_idx = np.argmax(valid, axis=2)
    last_idx = s_len - 1 - np.argmax(valid[:, :, ::-1], axis=2)
    t_grid, a_grid = np.meshgrid(np.arange(t_len), np.arange(a_len), indexing="ij")
    c_first = c_np[t_grid, a_grid, first_idx]
    c_last = c_np[t_grid, a_grid, last_idx]
    daily_ok = has_enough & (c_first > 0.0) & (c_last > 0.0) & (last_idx > first_idx)
    lr_d = np.log(np.where(daily_ok, c_last, 1.0) / np.where(daily_ok, c_first, 1.0))
    rv_daily = np.where(daily_ok, lr_d * lr_d, np.nan)

    m_fast = _rolling_mean_causal_np(rv_fast, np.isfinite(rv_fast), window)
    m_mid = _rolling_mean_causal_np(rv_mid, np.isfinite(rv_mid), window)
    m_daily = _rolling_mean_causal_np(rv_daily, np.isfinite(rv_daily), window)

    ok_fm = np.isfinite(m_fast) & np.isfinite(m_mid) & (m_fast > eps) & (m_mid > eps)
    vol_ratio_fm = np.where(ok_fm, np.sqrt(np.where(ok_fm, m_fast, 1.0) / np.where(ok_fm, m_mid, 1.0)), np.nan)
    ok_md = np.isfinite(m_mid) & np.isfinite(m_daily) & (m_mid > eps) & (m_daily > eps)
    vol_ratio_md = np.where(ok_md, np.sqrt(np.where(ok_md, m_mid, 1.0) / np.where(ok_md, m_daily, 1.0)), np.nan)
    hurst_ret = np.where(
        ok_fm,
        0.5 + 0.5 * np.log(np.where(ok_fm, m_mid, 1.0) / np.where(ok_fm, m_fast, 1.0)) / log_scale_ratio,
        np.nan,
    )
    hurst_vol = _compute_log_vol_hurst_np(rv_fast, window, rough_lags, eps)
    return RoughVolatilityFeatures(
        rv_fast=rv_fast,
        rv_mid=rv_mid,
        rv_daily=rv_daily,
        vol_ratio_fast_mid=vol_ratio_fm,
        vol_ratio_mid_daily=vol_ratio_md,
        hurst_return_proxy=hurst_ret,
        hurst_vol_roughness=hurst_vol,
    )


def causal_lead_lag_diffusion(
    returns: Any,
    volumes: Any | None = None,
    *,
    window: int = 60,
    lags: Sequence[int] = (1,),
    shrinkage: float = 0.25,
    min_abs_weight: float = 0.02,
    top_k_leaders: int | None = 8,
    use_pca_residuals: bool = True,
    pca_components: int = 3,
    min_valid_assets: int = 4,
    eps: float = 1e-12,
) -> LeadLagGraphFeatures:
    """Causal rolling cross-stock lead-lag partial-correlation / diffusion graph (`Cohen-Frazzini 2008`).

    At each bar `t`:
      1. Estimates idiosyncratic residuals strictly causally on `[t - window + 1 .. t]`
         (either via `rolling_pca_residuals` or cross-sectional demeaning).
      2. Standardizes each valid asset's trailing residual window and computes the shrinkage
         partial-correlation transition operator `W(t) = ((1 - s) * R_0 + s * I)^{-1} @ C_lag`,
         zeroing the diagonal so asset `j` is predicted strictly by *other* leaders `i != j`.
      3. Optionally weights leaders by trailing relative volume (so liquid high-volume leaders
         drive peer diffusion), prunes weak edges (`|W_{i->j}| < min_abs_weight` or outside
         `top_k_leaders`), L1-normalizes incoming edges, and diffuses today's standardized shock
         `z(t)` into `diffusion_signal[t, j] = sum_{i != j} W_{i->j}(t) * z_i(t)`.

    Strictly causal: perturbing bar `t + 1` leaves every output at `<= t` bitwise identical.
    """
    if window < 10:
        raise ValueError(f"window must be >= 10, got {window}")
    lag_tuple = tuple(int(q) for q in lags)
    if not lag_tuple or any(q < 1 or q >= window - 2 for q in lag_tuple):
        raise ValueError(f"lags must be non-empty positive ints < window - 2, got {lags}")
    if not (0.0 < shrinkage <= 1.0):
        raise ValueError(f"shrinkage must lie in (0, 1], got {shrinkage}")
    if min_abs_weight < 0.0:
        raise ValueError(f"min_abs_weight must be >= 0, got {min_abs_weight}")
    if top_k_leaders is not None and top_k_leaders < 1:
        raise ValueError(f"top_k_leaders must be >= 1 when set, got {top_k_leaders}")

    is_torch = _is_torch_tensor(returns)
    if is_torch:  # pragma: no cover - PyTorch GPU/CPU path
        if returns.ndim != 2:
            raise ValueError(f"returns must have shape (T, A), got {tuple(returns.shape)}")
        out_dt = returns.dtype
        device = returns.device
        r64 = returns.to(dtype=torch.float64)
        t_len, a_len = r64.shape
        if use_pca_residuals:
            resid = rolling_pca_residuals(
                r64, window=window, n_components=pca_components, min_valid_assets=min_valid_assets
            ).to(dtype=torch.float64)
        else:
            valid_r = torch.isfinite(r64)
            cnt = torch.sum(valid_r, dim=1, keepdim=True)
            mu = torch.sum(torch.where(valid_r, r64, torch.zeros_like(r64)), dim=1, keepdim=True) / torch.clamp(
                cnt, min=1
            ).to(dtype=torch.float64)
            resid = torch.where(valid_r & (cnt >= min_valid_assets), r64 - mu, torch.full_like(r64, float("nan")))

        rel_vol = None
        if volumes is not None:
            v64 = torch.as_tensor(volumes, dtype=torch.float64, device=device)
            if v64.shape != (t_len, a_len):
                raise ValueError(f"volumes shape {tuple(v64.shape)} does not match {(t_len, a_len)}")
            v_valid = torch.isfinite(v64) & (v64 >= 0.0)
            v_mean = _rolling_mean_causal_torch(torch.where(v_valid, v64, torch.zeros_like(v64)), v_valid, window)
            v_ok = v_valid & torch.isfinite(v_mean) & (v_mean > eps)
            rel_vol = torch.where(
                v_ok,
                torch.clamp(v64 / torch.where(v_ok, v_mean, torch.ones_like(v_mean)), min=0.5, max=3.0),
                torch.ones_like(v64),
            )

        diff_sig = torch.full((t_len, a_len), float("nan"), dtype=torch.float64, device=device)
        leader_str = torch.full((t_len, a_len), float("nan"), dtype=torch.float64, device=device)
        follower_pred = torch.full((t_len, a_len), float("nan"), dtype=torch.float64, device=device)
        finite_res = torch.isfinite(resid)
        max_lag = max(lag_tuple)
        lag_weights = torch.tensor([1.0 / float(q) for q in lag_tuple], dtype=torch.float64, device=device)
        lag_weights = lag_weights / torch.sum(lag_weights)

        for t in range(window - 1, t_len):
            w_start = t - window + 1
            w_end = t + 1
            valid_assets = torch.all(finite_res[w_start:w_end], dim=0)
            idx = torch.nonzero(valid_assets, as_tuple=False).squeeze(-1)
            n_val = int(idx.numel())
            if n_val < min_valid_assets:
                continue
            win = resid[w_start:w_end, idx]  # (W, N)
            mu = torch.mean(win, dim=0, keepdim=True)
            std = torch.std(win, dim=0, unbiased=True, keepdim=True)
            good_std = std.squeeze(0) > eps
            if int(torch.sum(good_std).item()) < min_valid_assets:
                continue
            idx = idx[good_std]
            n_val = int(idx.numel())
            win = resid[w_start:w_end, idx]
            mu = torch.mean(win, dim=0, keepdim=True)
            std = torch.std(win, dim=0, unbiased=True, keepdim=True)
            z = (win - mu) / std  # (W, N)

            # Contemporaneous correlation matrix + Ledoit-style shrinkage
            r0 = (z.T @ z) / float(window - 1)
            eye = torch.eye(n_val, dtype=torch.float64, device=device)
            r0_shrunk = (1.0 - shrinkage) * r0 + shrinkage * eye

            # Lagged cross-correlation C[i, j] = corr(z_i[s - q], z_j[s])
            c_lag = torch.zeros((n_val, n_val), dtype=torch.float64, device=device)
            for l_i, q in enumerate(lag_tuple):
                z_prev = z[:-q]
                z_next = z[q:]
                c_q = (z_prev.T @ z_next) / float(window - q - 1)
                c_lag = c_lag + lag_weights[l_i] * c_q

            # Multivariate ridge partial-correlation transition matrix W[i -> j]
            w_mat = torch.linalg.solve(r0_shrunk, c_lag)
            w_mat.fill_diagonal_(0.0)

            if rel_vol is not None:
                v_w = rel_vol[t, idx]
                w_mat = w_mat * v_w.unsqueeze(1)

            if min_abs_weight > 0.0:
                w_mat = torch.where(torch.abs(w_mat) >= min_abs_weight, w_mat, torch.zeros_like(w_mat))

            if top_k_leaders is not None and top_k_leaders < n_val:
                k_eff = min(top_k_leaders, n_val - 1)
                abs_w = torch.abs(w_mat)
                topk_idx = torch.topk(abs_w, k=k_eff, dim=0).indices
                mask = torch.zeros_like(w_mat, dtype=torch.bool)
                mask.scatter_(0, topk_idx, True)
                w_mat = torch.where(mask, w_mat, torch.zeros_like(w_mat))

            in_deg = torch.sum(torch.abs(w_mat), dim=0)
            out_deg = torch.sum(torch.abs(w_mat), dim=1)
            safe_in = torch.where(in_deg > eps, in_deg, torch.ones_like(in_deg))
            w_norm = w_mat / safe_in.unsqueeze(0)

            # Diffuse today's standardized shock z[-1] (or avg over recent max_lag shock)
            shock_t = z[-1]
            pred_t = shock_t @ w_norm
            pred_t = torch.where(in_deg > eps, pred_t, torch.zeros_like(pred_t))

            diff_sig[t, idx] = pred_t
            leader_str[t, idx] = out_deg
            follower_pred[t, idx] = in_deg

        _ = max_lag
        return LeadLagGraphFeatures(
            diffusion_signal=diff_sig.to(dtype=out_dt),
            leader_strength=leader_str.to(dtype=out_dt),
            follower_predictability=follower_pred.to(dtype=out_dt),
            residual_returns=resid.to(dtype=out_dt),
        )

    r_np = np.asarray(returns, dtype=np.float64)
    if r_np.ndim != 2:
        raise ValueError(f"returns must have shape (T, A), got {r_np.shape}")
    t_len, a_len = r_np.shape
    if use_pca_residuals:
        resid_np = rolling_pca_residuals(
            r_np, window=window, n_components=pca_components, min_valid_assets=min_valid_assets
        )
    else:
        valid_r = np.isfinite(r_np)
        cnt = np.sum(valid_r, axis=1, keepdims=True)
        mu = np.sum(np.where(valid_r, r_np, 0.0), axis=1, keepdims=True) / np.maximum(cnt, 1)
        resid_np = np.where(valid_r & (cnt >= min_valid_assets), r_np - mu, np.nan)

    rel_vol_np: np.ndarray | None = None
    if volumes is not None:
        v_np = np.asarray(volumes, dtype=np.float64)
        if v_np.shape != (t_len, a_len):
            raise ValueError(f"volumes shape {v_np.shape} does not match {(t_len, a_len)}")
        v_valid = np.isfinite(v_np) & (v_np >= 0.0)
        v_mean = _rolling_mean_causal_np(np.where(v_valid, v_np, 0.0), v_valid, window)
        v_ok = v_valid & np.isfinite(v_mean) & (v_mean > eps)
        rel_vol_np = np.where(v_ok, np.clip(v_np / np.where(v_ok, v_mean, 1.0), 0.5, 3.0), 1.0)

    diff_sig_np = np.full((t_len, a_len), np.nan, dtype=np.float64)
    leader_str_np = np.full((t_len, a_len), np.nan, dtype=np.float64)
    follower_pred_np = np.full((t_len, a_len), np.nan, dtype=np.float64)
    finite_res_np = np.isfinite(resid_np)
    lag_w_np = np.array([1.0 / float(q) for q in lag_tuple], dtype=np.float64)
    lag_w_np /= float(np.sum(lag_w_np))

    for t in range(window - 1, t_len):
        w_start = t - window + 1
        w_end = t + 1
        valid_assets = np.all(finite_res_np[w_start:w_end], axis=0)
        idx = np.flatnonzero(valid_assets)
        if len(idx) < min_valid_assets:
            continue
        win = resid_np[w_start:w_end][:, idx]
        std = np.std(win, axis=0, ddof=1)
        good_std = std > eps
        if int(np.sum(good_std)) < min_valid_assets:
            continue
        idx = idx[good_std]
        n_val = len(idx)
        win = resid_np[w_start:w_end][:, idx]
        mu = np.mean(win, axis=0, keepdims=True)
        std = np.std(win, axis=0, ddof=1, keepdims=True)
        z = (win - mu) / std

        r0 = (z.T @ z) / float(window - 1)
        r0_shrunk = (1.0 - shrinkage) * r0 + shrinkage * np.eye(n_val, dtype=np.float64)

        c_lag = np.zeros((n_val, n_val), dtype=np.float64)
        for l_i, q in enumerate(lag_tuple):
            c_q = (z[:-q].T @ z[q:]) / float(window - q - 1)
            c_lag += lag_w_np[l_i] * c_q

        w_mat = np.linalg.solve(r0_shrunk, c_lag)
        np.fill_diagonal(w_mat, 0.0)

        if rel_vol_np is not None:
            w_mat = w_mat * rel_vol_np[t, idx][:, None]

        if min_abs_weight > 0.0:
            w_mat = np.where(np.abs(w_mat) >= min_abs_weight, w_mat, 0.0)

        if top_k_leaders is not None and top_k_leaders < n_val:
            k_eff = min(top_k_leaders, n_val - 1)
            abs_w = np.abs(w_mat)
            mask = np.zeros_like(w_mat, dtype=bool)
            for j in range(n_val):
                top_rows = np.argpartition(abs_w[:, j], -k_eff)[-k_eff:]
                mask[top_rows, j] = True
            w_mat = np.where(mask, w_mat, 0.0)

        in_deg = np.sum(np.abs(w_mat), axis=0)
        out_deg = np.sum(np.abs(w_mat), axis=1)
        safe_in = np.where(in_deg > eps, in_deg, 1.0)
        w_norm = w_mat / safe_in[None, :]

        pred_t = z[-1] @ w_norm
        pred_t = np.where(in_deg > eps, pred_t, 0.0)

        diff_sig_np[t, idx] = pred_t
        leader_str_np[t, idx] = out_deg
        follower_pred_np[t, idx] = in_deg

    return LeadLagGraphFeatures(
        diffusion_signal=diff_sig_np,
        leader_strength=leader_str_np,
        follower_predictability=follower_pred_np,
        residual_returns=resid_np,
    )
