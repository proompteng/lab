"""Strict causality, numerical parity, and fail-closed packing tests for regime_ops and pack."""

from __future__ import annotations

import datetime as dt
import math

import numpy as np
import pytest

from bayn_research.data import (
    SCHEMA_VERSION_PACK,
    CubeIntegrityError,
    HoldoutLeakageError,
    pack_dev_tensors,
    unpack_dev_tensors,
)
from bayn_research.kernels import (
    batched_cpcv_portfolio_eval,
    stock_dispersion_regime,
)
from bayn_research.validation import (
    DEFAULT_COST_SURFACE_BPS,
    evaluate_cpcv,
    simulate_cost_surface,
)


def _synthetic_panel(t_len: int = 160, a_len: int = 12, seed: int = 1301) -> dict[str, np.ndarray]:
    rng = np.random.default_rng(seed)
    market = 0.009 * rng.standard_normal((t_len, 1))
    betas = np.linspace(0.6, 1.4, a_len)[None, :]
    idio = 0.008 * rng.standard_normal((t_len, a_len))
    rets = market * betas + idio
    closes = 100.0 * np.cumprod(1.0 + rets, axis=0)
    opens = closes * (1.0 + 0.002 * rng.standard_normal((t_len, a_len)))
    highs = np.maximum(opens, closes) * (1.0 + np.abs(0.006 * rng.standard_normal((t_len, a_len))))
    lows = np.minimum(opens, closes) * np.maximum(0.5, 1.0 - np.abs(0.006 * rng.standard_normal((t_len, a_len))))
    return {
        "returns": rets,
        "index_returns": market[:, 0],
        "opens": opens,
        "highs": highs,
        "lows": lows,
        "closes": closes,
    }


def test_stock_dispersion_regime_is_strictly_causal_bitwise_under_future_perturbation() -> None:
    """Perturbing bar `t + 1` MUST leave all outputs at `<= t` bitwise identical."""
    data = _synthetic_panel(t_len=120, a_len=10, seed=42)
    cut = 85

    perturbed = {k: v.copy() for k, v in data.items()}
    perturbed["returns"][cut + 1 :] = -0.25
    perturbed["index_returns"][cut + 1 :] = 0.18
    perturbed["opens"][cut + 1 :] *= 2.5
    perturbed["highs"][cut + 1 :] *= 3.8
    perturbed["lows"][cut + 1 :] *= 0.3
    perturbed["closes"][cut + 1 :] *= 2.7

    reg_a = stock_dispersion_regime(
        data["returns"],
        index_returns=data["index_returns"],
        opens=data["opens"],
        highs=data["highs"],
        lows=data["lows"],
        closes=data["closes"],
        disp_window=15,
        corr_window=15,
        gk_fast_window=5,
        gk_slow_window=30,
    )
    reg_b = stock_dispersion_regime(
        perturbed["returns"],
        index_returns=perturbed["index_returns"],
        opens=perturbed["opens"],
        highs=perturbed["highs"],
        lows=perturbed["lows"],
        closes=perturbed["closes"],
        disp_window=15,
        corr_window=15,
        gk_fast_window=5,
        gk_slow_window=30,
    )

    for field in (
        "daily_dispersion",
        "rolling_dispersion",
        "dispersion_zscore",
        "index_vol",
        "mean_stock_vol",
        "implied_corr_proxy",
        "gk_fast",
        "gk_slow",
        "gk_term_ratio",
        "mean_gk_term_ratio",
    ):
        arr_a = getattr(reg_a, field)
        arr_b = getattr(reg_b, field)
        assert arr_a is not None and arr_b is not None
        assert np.array_equal(arr_a[: cut + 1], arr_b[: cut + 1], equal_nan=True), f"Lookahead in {field}"


def test_stock_dispersion_regime_recovers_unit_correlation_for_identical_stocks() -> None:
    """When all stocks move identically with the index, dispersion==0 and implied_corr_proxy==1."""
    rng = np.random.default_rng(7)
    t_len, a_len = 60, 8
    idx = 0.01 * rng.standard_normal(t_len)
    rets = np.repeat(idx[:, None], a_len, axis=1)

    reg = stock_dispersion_regime(rets, index_returns=idx, disp_window=10, corr_window=10)
    assert np.allclose(reg.daily_dispersion, 0.0, atol=1e-14)
    assert np.all(np.isnan(reg.implied_corr_proxy[:9]))
    assert np.allclose(reg.implied_corr_proxy[9:], 1.0, atol=1e-12)
    assert np.allclose(reg.index_vol[9:], reg.mean_stock_vol[9:], atol=1e-12)


def test_stock_dispersion_regime_ignores_infinite_returns() -> None:
    """Infinite return values must be excluded identically to NaN in dispersion reduction."""
    rets = np.array(
        [
            [0.01, 0.02, 0.03, 0.04, np.inf, -np.inf],
            [0.01, 0.02, 0.03, 0.04, np.nan, np.nan],
        ],
        dtype=np.float64,
    )
    reg = stock_dispersion_regime(rets, disp_window=2, corr_window=2)
    expected_std = float(np.std([0.01, 0.02, 0.03, 0.04], ddof=1))
    assert np.allclose(reg.daily_dispersion, [expected_std, expected_std], atol=1e-14)


def test_batched_cpcv_portfolio_eval_matches_reference_cost_surface_and_is_strictly_causal() -> None:
    """batched_cpcv_portfolio_eval must match simulate_cost_surface + evaluate_cpcv exactly."""
    rng = np.random.default_rng(99)
    c_count, t_len, a_len = 6, 220, 5
    rets = 0.0004 + 0.011 * rng.standard_normal((t_len, a_len))
    raw_w = rng.standard_normal((c_count, t_len, a_len))
    # Normalize L1 gross leverage <= 1.0 with some short legs
    raw_w = raw_w / np.sum(np.abs(raw_w), axis=-1, keepdims=True)
    reb_mask = np.zeros((c_count, t_len), dtype=bool)
    reb_mask[:, ::5] = True

    baselines = {
        "B0": 0.0003 + 0.006 * rng.standard_normal(t_len),
        "Macro V3": 0.0004 + 0.004 * rng.standard_normal(t_len),
    }

    # Test BOTH daily rebalance (loop-free path, rebalance_mask=None) and periodic rebalance
    for mask in (None, reb_mask):
        ref_mask = np.ones((c_count, t_len), dtype=bool) if mask is None else mask
        ref_sim = simulate_cost_surface(
            raw_w,
            ref_mask,
            rets,
            cost_bps=DEFAULT_COST_SURFACE_BPS,
            short_borrow_annual_rate=0.005,
        )
        ref_cpcv = evaluate_cpcv(
            ref_sim.net_returns,
            ref_sim.daily_turnover,
            cost_bps=DEFAULT_COST_SURFACE_BPS,
            selection_cost_bp=5,
            stress_cost_bp=10,
            n_groups=6,
            k_test_groups=2,
            purge_sessions=10,
            embargo_sessions=3,
            baselines=baselines,
            daily_short_notional=ref_sim.daily_short_notional,
            short_borrow_annual_rate=0.005,
        )
        batched = batched_cpcv_portfolio_eval(
            raw_w,
            rets,
            rebalance_mask=mask,
            cost_bps=DEFAULT_COST_SURFACE_BPS,
            short_borrow_annual_rate=0.005,
            n_groups=6,
            k_test_groups=2,
            purge_sessions=10,
            embargo_sessions=3,
            selection_cost_bp=5,
            stress_cost_bp=10,
            baselines=baselines,
            device="cpu",
        )

        assert batched.net_returns is not None
        assert np.allclose(batched.net_returns, ref_sim.net_returns, atol=1e-13)
        assert batched.pbo_selection == pytest.approx(ref_cpcv["pbo"])
        for c_i in range(c_count):
            cand_ref = ref_cpcv["candidates"][c_i]
            assert batched.baseline_correlations["B0"][c_i] == pytest.approx(
                cand_ref["baselines"]["correlations"]["B0"], abs=1e-12
            )
            assert batched.baseline_correlations["Macro V3"][c_i] == pytest.approx(
                cand_ref["baselines"]["correlations"]["Macro V3"], abs=1e-12
            )
            assert batched.dsr[c_i, 1] == pytest.approx(cand_ref["dsr"]["dsrSelection"], abs=1e-12)
            assert batched.dsr[c_i, 2] == pytest.approx(cand_ref["dsr"]["dsrStress"], abs=1e-12)
            for k_i, bp in enumerate(DEFAULT_COST_SURFACE_BPS):
                tier = cand_ref["costSurface"][str(bp)]
                assert batched.sharpe[c_i, k_i] == pytest.approx(tier["sharpe"], abs=1e-12)
                assert batched.cagr[c_i, k_i] == pytest.approx(tier["cagr"], abs=1e-12)
                assert batched.max_drawdown[c_i, k_i] == pytest.approx(tier["maxDrawdown"], abs=1e-12)
                assert batched.cpcv_median_oos_sharpe[c_i, k_i] == pytest.approx(tier["cpcvMedianSharpe"], abs=1e-12)
                assert batched.cpcv_min_oos_sharpe[c_i, k_i] == pytest.approx(tier["cpcvMinSharpe"], abs=1e-12)

    # Strict causality: perturbing weights & returns after `cut` leaves net_returns[:, :, :cut+1] bitwise identical
    cut = 140
    pert_w = raw_w.copy()
    pert_r = rets.copy()
    pert_w[:, cut + 1 :, :] = -pert_w[:, cut + 1 :, :] * 3.0
    pert_r[cut + 1 :, :] = -0.20

    res_a = batched_cpcv_portfolio_eval(raw_w, rets, device="cpu")
    res_b = batched_cpcv_portfolio_eval(pert_w, pert_r, device="cpu")
    assert res_a.net_returns is not None and res_b.net_returns is not None
    assert np.array_equal(res_a.net_returns[:, :, : cut + 1], res_b.net_returns[:, :, : cut + 1])


def test_batched_cpcv_portfolio_eval_rejects_missing_returns_on_held_or_targeted_assets() -> None:
    """Missing asset returns must fail closed when held or targeted, while allowing unexposed NaNs."""
    rng = np.random.default_rng(1302)
    t_len, a_len = 80, 4
    rets = 0.0005 + 0.01 * rng.standard_normal((t_len, a_len))
    rets[30, 2] = np.nan

    # Unexposed asset (weight == 0 before & at t=30) must succeed and match simulate_cost_surface.
    unexposed_w = np.zeros((1, t_len, a_len), dtype=np.float64)
    unexposed_w[:, :, 0] = 0.5
    unexposed_w[:, :, 1] = -0.5
    reb_mask = np.zeros((1, t_len), dtype=bool)
    reb_mask[:, ::5] = True

    backends: list[str] = ["cpu"]
    try:
        import torch

        backends.append("torch-cpu")
    except Exception:
        torch = None  # type: ignore[assignment]

    for backend in backends:
        w_in: object = unexposed_w
        r_in: object = rets
        m_in: object = reb_mask
        if backend == "torch-cpu":
            assert torch is not None
            w_in = torch.as_tensor(unexposed_w, dtype=torch.float64)
            r_in = torch.as_tensor(rets, dtype=torch.float64)
            m_in = torch.as_tensor(reb_mask, dtype=torch.bool)

        for mask_opt in (None, m_in):
            ok = batched_cpcv_portfolio_eval(w_in, r_in, rebalance_mask=mask_opt, device="cpu")
            assert ok.net_returns is not None
            assert np.all(np.isfinite(ok.net_returns))

        # Held asset with NaN return at t=30 must fail closed.
        held_w = unexposed_w.copy()
        held_w[:, 25:30, 2] = 0.25
        held_in: object = held_w if backend == "cpu" else torch.as_tensor(held_w, dtype=torch.float64)
        for mask_opt in (None, m_in):
            with pytest.raises(ValueError, match="Missing return for held asset"):
                batched_cpcv_portfolio_eval(held_in, r_in, rebalance_mask=mask_opt, device="cpu")

        # Targeted asset on a rebalance bar with NaN return at t=30 must fail closed.
        target_w = unexposed_w.copy()
        target_w[:, 30, 2] = 0.25
        target_in: object = target_w if backend == "cpu" else torch.as_tensor(target_w, dtype=torch.float64)
        for mask_opt in (None, m_in):
            with pytest.raises(ValueError, match="Missing mark or return for targeted asset"):
                batched_cpcv_portfolio_eval(target_in, r_in, rebalance_mask=mask_opt, device="cpu")


def test_pack_dev_tensors_is_deterministic_and_enforces_holdout_barrier() -> None:
    dates = [(dt.date(2023, 1, 3) + dt.timedelta(days=i)).isoformat() for i in range(10)]
    symbols = ("SPY", "HYG", "IEF")
    tensors = {
        "closes": np.arange(30, dtype=np.float32).reshape(10, 3) + 100.0,
        "b0": np.linspace(-0.01, 0.01, 10, dtype=np.float64),
    }

    packed_1 = pack_dev_tensors(dates, symbols, tensors, metadata={"study": "ALPHA-13"})
    packed_2 = pack_dev_tensors(dates, symbols, tensors, metadata={"study": "ALPHA-13"})
    assert packed_1 == packed_2

    unpacked = unpack_dev_tensors(packed_1)
    assert unpacked.schema_version == SCHEMA_VERSION_PACK
    assert unpacked.dates == tuple(dates)
    assert unpacked.symbols == symbols
    assert unpacked.metadata == {"study": "ALPHA-13"}
    assert np.array_equal(unpacked.tensors["closes"], tensors["closes"])
    assert np.array_equal(unpacked.tensors["b0"], tensors["b0"])
    assert len(unpacked.sha256) == 64

    # Holdout date MUST be refused fail-closed
    with pytest.raises(HoldoutLeakageError):
        pack_dev_tensors([*dates, "2024-01-02"], symbols, tensors)
    with pytest.raises(HoldoutLeakageError):
        pack_dev_tensors(dates, symbols, tensors, dev_cutoff="2024-01-02")

    # Corrupted payload MUST raise CubeIntegrityError
    tampered = ("A" if packed_1[0] != "A" else "B") + packed_1[1:]
    with pytest.raises(CubeIntegrityError):
        unpack_dev_tensors(tampered)
    assert math.isfinite(float(unpacked.tensors["b0"][0]))


def test_ledger_contains_verified_alpha9_through_alpha13_records() -> None:
    from bayn_research.experiments import DEFAULT_LEDGER_PATH, verify_ledger

    records = verify_ledger(DEFAULT_LEDGER_PATH)
    by_id = {rec.experiment_id: rec for rec in records}
    for exp_id in ("ALPHA-9", "ALPHA-10", "ALPHA-11", "ALPHA-13"):
        assert exp_id in by_id
        assert by_id[exp_id].verdict == "NO_PROMOTION"
    assert by_id["ALPHA-13"].holdout_cost_surface["sealed_holdout"]["status"] == "untouched"
