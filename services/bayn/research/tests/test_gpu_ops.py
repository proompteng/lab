"""Causality (zero-lookahead), neutralization invariants, and turnover tests for gpu_ops."""

from __future__ import annotations

import math
from types import SimpleNamespace
from typing import Any
from unittest import mock

import numpy as np
import pytest

from bayn_research.kernels import gpu_ops
from bayn_research.kernels.gpu_ops import (
    ANNUAL_SESSIONS,
    garleanu_pedersen_rebalance,
    garman_klass_vol,
    neutralize_weights,
    parkinson_vol,
    resolve_device,
    rolling_pca_residuals,
    vwap_imbalance_features,
)


def _synthetic_ohlcv(t_len: int = 80, a_len: int = 8, seed: int = 123) -> dict[str, np.ndarray]:
    rng = np.random.default_rng(seed)
    market = 0.008 * rng.standard_normal((t_len, 1))
    betas = np.linspace(0.6, 1.5, a_len)[None, :]
    idio = 0.005 * rng.standard_normal((t_len, a_len))
    rets = market * betas + idio
    closes = 100.0 * np.cumprod(1.0 + rets, axis=0)
    opens = closes * (1.0 + 0.002 * rng.standard_normal((t_len, a_len)))
    hi_pad = 1.0 + np.abs(0.007 * rng.standard_normal((t_len, a_len)))
    lo_pad = 1.0 - np.abs(0.007 * rng.standard_normal((t_len, a_len)))
    highs = np.maximum(opens, closes) * hi_pad
    lows = np.minimum(opens, closes) * np.maximum(0.5, lo_pad)
    vwaps = 0.5 * (opens + closes) * (1.0 + 0.001 * rng.standard_normal((t_len, a_len)))
    volumes = 1_000_000.0 * np.exp(0.4 * rng.standard_normal((t_len, a_len)))
    return {
        "returns": rets,
        "opens": opens,
        "highs": highs,
        "lows": lows,
        "closes": closes,
        "vwaps": vwaps,
        "volumes": volumes,
    }


def test_every_kernel_is_strictly_causal_bitwise_under_future_perturbation() -> None:
    """Perturbing bar `t + 1` MUST produce bitwise-identical outputs for every index `<= t`."""
    data = _synthetic_ohlcv(t_len=70, a_len=8, seed=2026)
    cut = 45

    perturbed = {k: v.copy() for k, v in data.items()}
    # Inject massive shock strictly at future indices `> cut`
    perturbed["returns"][cut + 1 :] = -0.35
    perturbed["opens"][cut + 1 :] *= 3.7
    perturbed["highs"][cut + 1 :] *= 5.2
    perturbed["lows"][cut + 1 :] *= 0.25
    perturbed["closes"][cut + 1 :] *= 4.1
    perturbed["vwaps"][cut + 1 :] *= 2.9
    perturbed["volumes"][cut + 1 :] *= 99.0

    # 1. rolling_pca_residuals (both lag_loadings=False and lag_loadings=True)
    for lag in (False, True):
        res_a, load_a = rolling_pca_residuals(
            data["returns"], window=20, n_components=2, lag_loadings=lag, return_loadings=True
        )
        res_b, load_b = rolling_pca_residuals(
            perturbed["returns"], window=20, n_components=2, lag_loadings=lag, return_loadings=True
        )
        assert np.array_equal(res_a[: cut + 1], res_b[: cut + 1], equal_nan=True)
        assert np.array_equal(load_a[: cut + 1], load_b[: cut + 1], equal_nan=True)

    # 2. garman_klass_vol and parkinson_vol
    gk_a = garman_klass_vol(data["opens"], data["highs"], data["lows"], data["closes"], window=15)
    gk_b = garman_klass_vol(perturbed["opens"], perturbed["highs"], perturbed["lows"], perturbed["closes"], window=15)
    assert np.array_equal(gk_a[: cut + 1], gk_b[: cut + 1], equal_nan=True)

    pk_a = parkinson_vol(data["highs"], data["lows"], window=15)
    pk_b = parkinson_vol(perturbed["highs"], perturbed["lows"], window=15)
    assert np.array_equal(pk_a[: cut + 1], pk_b[: cut + 1], equal_nan=True)

    # 3. vwap_imbalance_features (all 6 feature tensors)
    feat_a = vwap_imbalance_features(
        data["closes"], data["vwaps"], data["volumes"], data["highs"], data["lows"], window=15
    )
    feat_b = vwap_imbalance_features(
        perturbed["closes"],
        perturbed["vwaps"],
        perturbed["volumes"],
        perturbed["highs"],
        perturbed["lows"],
        window=15,
    )
    for field in (
        "vwap_spread",
        "vwap_imbalance_zscore",
        "abnormal_volume_zscore",
        "relative_volume",
        "dollar_volume_imbalance",
        "close_location_value",
    ):
        arr_a = getattr(feat_a, field)
        arr_b = getattr(feat_b, field)
        assert np.array_equal(arr_a[: cut + 1], arr_b[: cut + 1], equal_nan=True), f"Lookahead in {field}"

    # 4. garleanu_pedersen_rebalance (scalar Riccati and matrix covariance modes)
    rng = np.random.default_rng(9)
    raw_targets = rng.standard_normal((70, 8))
    pert_targets = raw_targets.copy()
    pert_targets[cut + 1 :] = -raw_targets[cut + 1 :] * 10.0

    gp_a = garleanu_pedersen_rebalance(raw_targets, risk_aversion=1.2, impact_cost=0.8, no_trade_band=0.05)
    gp_b = garleanu_pedersen_rebalance(pert_targets, risk_aversion=1.2, impact_cost=0.8, no_trade_band=0.05)
    assert np.array_equal(gp_a[: cut + 1], gp_b[: cut + 1])

    cov = np.cov(data["returns"][:cut], rowvar=False) + 1e-4 * np.eye(8)
    gp_cov_a = garleanu_pedersen_rebalance(raw_targets, risk_aversion=1.0, impact_cost=0.4, covariance=cov)
    gp_cov_b = garleanu_pedersen_rebalance(pert_targets, risk_aversion=1.0, impact_cost=0.4, covariance=cov)
    assert np.array_equal(gp_cov_a[: cut + 1], gp_cov_b[: cut + 1])

    # 5. neutralize_weights (with time-varying 3D causal loadings + sectors)
    _, load_a = rolling_pca_residuals(data["returns"], window=20, n_components=2, return_loadings=True)
    _, load_b = rolling_pca_residuals(perturbed["returns"], window=20, n_components=2, return_loadings=True)
    sectors = ("TECH", "TECH", "TECH", "TECH", "FIN", "FIN", "FIN", "FIN")
    nw_a = neutralize_weights(raw_targets, factor_loadings=load_a, sector_ids=sectors, dollar_neutral=True)
    nw_b = neutralize_weights(pert_targets, factor_loadings=load_b, sector_ids=sectors, dollar_neutral=True)
    assert np.array_equal(nw_a[: cut + 1], nw_b[: cut + 1])


def test_neutralize_weights_enforces_dollar_sector_and_eigenfactor_invariants() -> None:
    rng = np.random.default_rng(77)
    t_len, a_len, k_factors = 25, 12, 3
    raw_w = rng.standard_normal((t_len, a_len)) + 0.5
    # Orthonormal factor loadings per cross-section
    v_factors = np.zeros((t_len, a_len, k_factors), dtype=np.float64)
    for t in range(t_len):
        q, _ = np.linalg.qr(rng.standard_normal((a_len, k_factors)))
        v_factors[t] = q
    sectors = ("S1", "S1", "S1", "S1", "S2", "S2", "S2", "S2", "S3", "S3", "S3", "S3")

    w_neut = neutralize_weights(
        raw_w,
        factor_loadings=v_factors,
        sector_ids=sectors,
        dollar_neutral=True,
        gross_leverage=1.0,
    )

    for t in range(t_len):
        wt = w_neut[t]
        assert abs(float(np.sum(wt))) < 1e-6
        assert float(np.linalg.norm(v_factors[t].T @ wt)) < 1e-5
        assert abs(float(np.sum(np.abs(wt))) - 1.0) < 1e-10
        for sec in ("S1", "S2", "S3"):
            sec_mask = np.array([s == sec for s in sectors])
            assert abs(float(np.sum(wt[sec_mask]))) < 1e-10


def test_garleanu_pedersen_rebalance_strictly_reduces_turnover_and_respects_no_trade_zone() -> None:
    rng = np.random.default_rng(314)
    targets = rng.standard_normal((60, 6))
    targets = neutralize_weights(targets, dollar_neutral=True, gross_leverage=1.0)

    def total_turnover(w: np.ndarray) -> float:
        prev = np.vstack([np.zeros((1, w.shape[1])), w[:-1]])
        return float(0.5 * np.sum(np.abs(w - prev)))

    w_instant = garleanu_pedersen_rebalance(targets, risk_aversion=1.0, impact_cost=0.0, no_trade_band=0.0)
    assert np.allclose(w_instant, targets)

    w_low_cost = garleanu_pedersen_rebalance(targets, risk_aversion=1.0, impact_cost=0.25, no_trade_band=0.0)
    w_med_cost = garleanu_pedersen_rebalance(targets, risk_aversion=1.0, impact_cost=1.0, no_trade_band=0.0)
    w_high_cost = garleanu_pedersen_rebalance(targets, risk_aversion=1.0, impact_cost=4.0, no_trade_band=0.0)
    w_banded = garleanu_pedersen_rebalance(targets, risk_aversion=1.0, impact_cost=1.0, no_trade_band=0.04)

    assert (
        total_turnover(w_high_cost)
        < total_turnover(w_med_cost)
        < total_turnover(w_low_cost)
        < total_turnover(w_instant)
    )
    assert total_turnover(w_banded) < total_turnover(w_med_cost)

    # Inside no-trade zone: tiny perturbation around initial_weights produces strictly zero trade
    init = np.array([0.25, -0.25, 0.25, -0.25, 0.0, 0.0])
    tiny_move = np.tile(init + 0.005, (5, 1))
    held = garleanu_pedersen_rebalance(
        tiny_move,
        risk_aversion=1.0,
        impact_cost=0.5,
        no_trade_band=0.02,
        initial_weights=init,
    )
    assert np.allclose(held, init[None, :])


def test_rolling_pca_removes_rank_one_common_factor_and_range_vol_matches_closed_form() -> None:
    rng = np.random.default_rng(5)
    t_len = 50
    factor = 0.02 * rng.standard_normal((t_len, 1))
    loadings = np.array([[0.5, 0.8, 1.0, 1.2, 1.5, 2.0]])
    pure_rank1 = factor @ loadings
    residuals = rolling_pca_residuals(pure_rank1, window=20, n_components=1, lag_loadings=False)
    assert np.all(np.isnan(residuals[:19]))
    assert np.max(np.abs(residuals[19:])) < 1e-12

    # Constant synthetic range bars verify exact Garman-Klass & Parkinson formulas
    o = np.full((12, 2), 100.0)
    h = np.full((12, 2), 102.0)
    lo = np.full((12, 2), 98.0)
    c = np.full((12, 2), 101.0)
    gk = garman_klass_vol(o, h, lo, c, window=5)
    pk = parkinson_vol(h, lo, window=5)
    expected_gk_var = 0.5 * math.log(102.0 / 98.0) ** 2 - (2.0 * math.log(2.0) - 1.0) * math.log(101.0 / 100.0) ** 2
    expected_pk_var = (math.log(102.0 / 98.0) ** 2) / (4.0 * math.log(2.0))
    assert np.all(np.isnan(gk[:4]))
    assert np.allclose(gk[4:], math.sqrt(expected_gk_var * ANNUAL_SESSIONS))
    assert np.allclose(pk[4:], math.sqrt(expected_pk_var * ANNUAL_SESSIONS))


def test_garman_klass_vol_non_contiguous_inputs_and_triton_dispatch_match_contiguous_reference() -> None:
    """Transposed/non-contiguous inputs and flat Triton dispatch must match contiguous reference."""
    data = _synthetic_ohlcv(t_len=36, a_len=6, seed=909)
    ref = garman_klass_vol(data["opens"], data["highs"], data["lows"], data["closes"], window=10)

    # 1. Non-contiguous NumPy views (transposed Fortran-ordered slices)
    o_nc = np.ascontiguousarray(data["opens"].T).T
    h_nc = np.ascontiguousarray(data["highs"].T).T
    l_nc = np.ascontiguousarray(data["lows"].T).T
    c_nc = np.ascontiguousarray(data["closes"].T).T
    assert not o_nc.flags["C_CONTIGUOUS"]
    assert not c_nc.flags["C_CONTIGUOUS"]
    gk_nc = garman_klass_vol(o_nc, h_nc, l_nc, c_nc, window=10)
    assert np.allclose(gk_nc, ref, atol=1e-12, equal_nan=True)

    # 2. Stride-faithful mock CUDA/Triton path reproducing flat buffer writes
    contiguous_format = object()

    class _FakeCudaTensor:
        def __init__(self, arr: np.ndarray, *, device: str = "cuda:0") -> None:
            self._arr = arr
            self.device = device
            self.dtype = arr.dtype
            self.shape = arr.shape
            self.ndim = arr.ndim
            self.is_cuda = True

        def numel(self) -> int:
            return int(self._arr.size)

        def is_contiguous(self) -> bool:
            return bool(self._arr.flags["C_CONTIGUOUS"])

        def contiguous(self) -> _FakeCudaTensor:
            if self.is_contiguous():
                return self
            return _FakeCudaTensor(np.ascontiguousarray(self._arr), device=self.device)

        def to(self, *, dtype: Any) -> _FakeCudaTensor:
            # Preserve non-contiguous strides on dtype cast (matches PyTorch Tensor.to semantics)
            if self._arr.dtype == dtype:
                return self
            out = np.empty_like(self._arr, dtype=dtype, order="K")
            np.copyto(out, self._arr)
            return _FakeCudaTensor(out, device=self.device)

        def unfold(self, *, dimension: int, size: int, step: int) -> _FakeCudaTensor:
            assert dimension == 0 and step == 1
            view = np.lib.stride_tricks.sliding_window_view(self._arr, window_shape=size, axis=0)
            return _FakeCudaTensor(view, device=self.device)

        def __and__(self, other: _FakeCudaTensor) -> _FakeCudaTensor:
            return _FakeCudaTensor(self._arr & other._arr, device=self.device)

        def __gt__(self, other: float) -> _FakeCudaTensor:
            return _FakeCudaTensor(self._arr > other, device=self.device)

        def __ge__(self, other: _FakeCudaTensor) -> _FakeCudaTensor:
            return _FakeCudaTensor(self._arr >= other._arr, device=self.device)

        def __mul__(self, other: float) -> _FakeCudaTensor:
            return _FakeCudaTensor(self._arr * other, device=self.device)

        def __setitem__(self, key: Any, value: _FakeCudaTensor) -> None:
            self._arr[key] = value._arr

    def _fake_empty(
        shape: tuple[int, ...],
        *,
        dtype: Any,
        device: str,
        memory_format: Any = None,
    ) -> _FakeCudaTensor:
        assert memory_format is contiguous_format
        return _FakeCudaTensor(np.empty(shape, dtype=dtype, order="C"), device=device)

    def _fake_empty_like(tensor: _FakeCudaTensor) -> _FakeCudaTensor:
        # Preserves non-contiguous strides, demonstrating why empty_like fails with flat Triton writes
        return _FakeCudaTensor(np.empty_like(tensor._arr, order="K"), device=tensor.device)

    fake_torch = SimpleNamespace(
        Tensor=_FakeCudaTensor,
        float64=np.float64,
        contiguous_format=contiguous_format,
        isfinite=lambda t: _FakeCudaTensor(np.isfinite(t._arr), device=t.device),
        empty=_fake_empty,
        empty_like=_fake_empty_like,
        full=lambda shape, fill, *, dtype, device: _FakeCudaTensor(np.full(shape, fill, dtype=dtype), device=device),
        full_like=lambda t, fill: _FakeCudaTensor(np.full_like(t._arr, fill), device=t.device),
        zeros_like=lambda t: _FakeCudaTensor(np.zeros_like(t._arr), device=t.device),
        ones_like=lambda t: _FakeCudaTensor(np.ones_like(t._arr), device=t.device),
        where=lambda cond, x, y: _FakeCudaTensor(np.where(cond._arr, x._arr, y._arr), device=x.device),
        all=lambda t, *, dim: _FakeCudaTensor(np.all(t._arr, axis=dim), device=t.device),
        mean=lambda t, *, dim: _FakeCudaTensor(np.mean(t._arr, axis=dim), device=t.device),
        clamp=lambda t, *, min: _FakeCudaTensor(np.maximum(t._arr, min), device=t.device),
        sqrt=lambda t: _FakeCudaTensor(np.sqrt(t._arr), device=t.device),
    )

    kernel_calls: list[int] = []

    class _FakeTritonKernel:
        def __getitem__(self, grid: tuple[int, ...]) -> Any:
            def _launch(
                o_t: _FakeCudaTensor,
                h_t: _FakeCudaTensor,
                lo_t: _FakeCudaTensor,
                c_t: _FakeCudaTensor,
                out_t: _FakeCudaTensor,
                n_elements: int,
                gk_coeff: float,
                *,
                BLOCK_SIZE: int,
            ) -> None:
                _ = (grid, BLOCK_SIZE)
                assert o_t.is_contiguous()
                assert h_t.is_contiguous()
                assert lo_t.is_contiguous()
                assert c_t.is_contiguous()
                assert out_t.is_contiguous()
                kernel_calls.append(n_elements)
                o_flat = o_t._arr.ravel(order="K")
                h_flat = h_t._arr.ravel(order="K")
                l_flat = lo_t._arr.ravel(order="K")
                c_flat = c_t._arr.ravel(order="K")
                valid = (o_flat > 0.0) & (h_flat > 0.0) & (l_flat > 0.0) & (c_flat > 0.0) & (h_flat >= l_flat)
                hl = np.log(np.where(valid, h_flat, 1.0) / np.where(valid, l_flat, 1.0))
                co = np.log(np.where(valid, c_flat, 1.0) / np.where(valid, o_flat, 1.0))
                var = np.where(valid, 0.5 * hl * hl - gk_coeff * co * co, np.nan)
                # Write linearly into physical storage order, mirroring Triton's tl.store(out_ptr + offsets, var)
                out_t._arr.ravel(order="K")[:n_elements] = var

            return _launch

    fake_triton = SimpleNamespace(cdiv=lambda n, d: (n + d - 1) // d)
    with (
        mock.patch.object(gpu_ops, "torch", fake_torch),
        mock.patch.object(gpu_ops, "triton", fake_triton),
        mock.patch.dict(gpu_ops.TRITON_KERNEL_REGISTRY, {"garman_klass_bar_var": _FakeTritonKernel()}, clear=True),
    ):
        # Case A: contiguous opens/highs with transposed non-contiguous lows/closes
        res_mixed = garman_klass_vol(
            _FakeCudaTensor(np.ascontiguousarray(data["opens"])),
            _FakeCudaTensor(np.ascontiguousarray(data["highs"])),
            _FakeCudaTensor(l_nc),
            _FakeCudaTensor(c_nc),
            window=10,
        )
        assert np.allclose(res_mixed._arr, ref, atol=1e-12, equal_nan=True)

        # Case B: all four tensors transposed and non-contiguous
        res_all_nc = garman_klass_vol(
            _FakeCudaTensor(o_nc),
            _FakeCudaTensor(h_nc),
            _FakeCudaTensor(l_nc),
            _FakeCudaTensor(c_nc),
            window=10,
        )
        assert np.allclose(res_all_nc._arr, ref, atol=1e-12, equal_nan=True)

    assert len(kernel_calls) == 2


def test_resolve_device_fails_closed_when_cuda_requested_without_torch_or_gpu() -> None:
    with mock.patch.object(gpu_ops, "torch", None):
        with pytest.raises(RuntimeError, match="PyTorch is not installed"):
            resolve_device("cuda")
        assert resolve_device("auto") == ("numpy-cpu", None)
        assert resolve_device("cpu") == ("numpy-cpu", None)

    fake_no_cuda = SimpleNamespace(cuda=SimpleNamespace(is_available=lambda: False), device=lambda d: f"dev:{d}")
    with mock.patch.object(gpu_ops, "torch", fake_no_cuda), pytest.raises(RuntimeError, match="is_available"):
        resolve_device("cuda")

    fake_cuda = SimpleNamespace(cuda=SimpleNamespace(is_available=lambda: True), device=lambda d: f"dev:{d}")
    with mock.patch.object(gpu_ops, "torch", fake_cuda):
        assert resolve_device("cuda") == ("cuda", "dev:cuda")
        assert resolve_device("auto") == ("cuda", "dev:cuda")
