"""Unit, mathematical-property, and bitwise zero-lookahead causality tests for ALPHA-16 kernels & models."""

from __future__ import annotations

import numpy as np
import pytest

from bayn_research.kernels import (
    causal_lead_lag_diffusion,
    extract_rth_open_close_returns,
    path_signature_levy_area,
    rough_volatility_scaling,
)
from bayn_research.models import (
    build_tug_of_war_weights,
    decompose_overnight_intraday_attribution,
    scores_to_neutral_weights,
    walk_forward_rff_ridge,
)


def _synthetic_5m_cube(
    t_len: int = 90,
    a_len: int = 10,
    s_len: int = 36,
    seed: int = 1601,
) -> dict[str, np.ndarray]:
    rng = np.random.default_rng(seed)
    opens = np.full((t_len, a_len, s_len), np.nan, dtype=np.float64)
    highs = np.full((t_len, a_len, s_len), np.nan, dtype=np.float64)
    lows = np.full((t_len, a_len, s_len), np.nan, dtype=np.float64)
    closes = np.full((t_len, a_len, s_len), np.nan, dtype=np.float64)
    volumes = np.full((t_len, a_len, s_len), np.nan, dtype=np.float64)
    vwaps = np.full((t_len, a_len, s_len), np.nan, dtype=np.float64)
    slots = np.full(t_len, s_len, dtype=np.int64)
    if t_len > 15 and s_len > 14:
        slots[15] = s_len - 12  # synthetic half-day session

    prev_close = np.full(a_len, 100.0, dtype=np.float64)
    for t in range(t_len):
        m = int(slots[t])
        gap = rng.normal(0.0, 0.004, size=a_len)
        price = prev_close * np.exp(gap)
        for s in range(m):
            ret = rng.normal(0.0, 0.002, size=a_len)
            o = price
            c = price * np.exp(ret)
            h = np.maximum(o, c) * (1.0 + np.abs(rng.normal(0.0, 0.001, size=a_len)))
            lo = np.minimum(o, c) * np.maximum(0.5, 1.0 - np.abs(rng.normal(0.0, 0.001, size=a_len)))
            v = rng.lognormal(mean=10.0, sigma=0.5, size=a_len)
            vw = lo + (h - lo) * rng.uniform(0.25, 0.75, size=a_len)
            opens[t, :, s] = o
            highs[t, :, s] = h
            lows[t, :, s] = lo
            closes[t, :, s] = c
            volumes[t, :, s] = v
            vwaps[t, :, s] = vw
            price = c
        prev_close = price

    return {
        "opens": opens,
        "highs": highs,
        "lows": lows,
        "closes": closes,
        "volumes": volumes,
        "vwaps": vwaps,
        "slots": slots,
    }


def test_levy_area_captures_exact_path_order_asymmetry_and_antisymmetry() -> None:
    """Path A (early price rise, late volume surge) and Path B (early volume, late price rise) have opposite signs."""
    s_len = 24
    # Asset 0: price rises in first half while volume is tiny, then stays flat while volume surges in second half
    c0 = np.concatenate([np.exp(np.linspace(0.0, 0.04, 12)), np.full(12, np.exp(0.04))]) * 100.0
    v0 = np.concatenate([np.full(12, 100.0), np.full(12, 5000.0)])

    # Asset 1: volume surges in first half while price is flat, then price rises in second half on light volume
    c1 = np.concatenate([np.full(12, 100.0), np.exp(np.linspace(0.0, 0.04, 12)) * 100.0])
    v1 = np.concatenate([np.full(12, 5000.0), np.full(12, 100.0)])

    # Asset 2: proportional price & volume (collinear path -> Lévy area == 0)
    c2 = np.exp(np.linspace(0.0, 0.04, s_len)) * 100.0
    v2 = np.full(s_len, 1000.0)

    closes = np.stack([c0, c1, c2], axis=0)[None, :, :]  # (1, 3, S)
    volumes = np.stack([v0, v1, v2], axis=0)[None, :, :]
    vwaps = closes * 0.9995

    sig = path_signature_levy_area(closes, volumes, vwaps, zscore_window=2, min_valid_slots=12)
    a0, a1, a2 = sig.levy_area_pv[0]
    # Identical daily close-to-close return (+4% log) across all three assets!
    assert np.allclose(sig.log_price_end[0], 0.04, atol=1e-12)
    # Asset 0 (X leads U) has strictly negative Lévy area; Asset 1 (U leads X) has strictly positive Lévy area
    assert a0 < -0.015
    assert a1 > 0.015
    # Exact antisymmetry under time-reversal / lead-lag flip
    assert a0 == pytest.approx(-a1, rel=0.05)
    # Uniform collinear path has near-zero Lévy area
    assert abs(a2) < 1e-3


@pytest.mark.parametrize("fast_step", [1, 2])
def test_triton_realized_variances_match_numpy_on_cuda(fast_step: int) -> None:
    from bayn_research.kernels.gpu_ops import has_cuda, has_triton

    if not (has_cuda() and has_triton()):
        pytest.skip("no CUDA and Triton device")
    import torch

    cube = _synthetic_5m_cube(t_len=24, a_len=3, s_len=78)
    closes = cube["closes"]
    closes[0, 0, :60] = np.nan
    closes[2, 1, 10] = np.nan
    closes[15, :, cube["slots"][15] :] = 1.0
    cpu = rough_volatility_scaling(closes, session_slots=cube["slots"], fast_step=fast_step)
    gpu = rough_volatility_scaling(
        torch.as_tensor(closes, device="cuda"), session_slots=cube["slots"], fast_step=fast_step
    )
    for field in ("rv_fast", "rv_mid", "rv_daily"):
        np.testing.assert_allclose(getattr(gpu, field).cpu().numpy(), getattr(cpu, field), atol=1e-14, rtol=1e-11)


def test_rough_volatility_distinguishes_mean_reverting_from_trending_intraday_paths() -> None:
    """Mean-reverting 5m paths yield H_ret < 0.5 and fast/mid vol ratio > 1; trending paths yield H_ret > 0.5."""
    rng = np.random.default_rng(77)
    t_len, s_len = 40, 78
    closes = np.empty((t_len, 3, s_len), dtype=np.float64)
    for t in range(t_len):
        eps = rng.normal(0.0, 0.002, size=s_len - 1)
        # Asset 0: pure Brownian random walk (H_ret ~ 0.5)
        r_bm = eps
        # Asset 1: strongly negative lag-1 autocorrelation (microstructure bounce / rough, H_ret < 0.5)
        r_mr = np.empty_like(eps)
        r_mr[0] = eps[0]
        for s in range(1, len(eps)):
            r_mr[s] = -0.55 * r_mr[s - 1] + eps[s]
        # Asset 2: strongly positive lag-1 autocorrelation (intraday drift / smooth, H_ret > 0.5)
        r_tr = np.empty_like(eps)
        r_tr[0] = eps[0]
        for s in range(1, len(eps)):
            r_tr[s] = 0.55 * r_tr[s - 1] + eps[s]

        for a_i, r_seq in enumerate((r_bm, r_mr, r_tr)):
            closes[t, a_i, 0] = 100.0
            closes[t, a_i, 1:] = 100.0 * np.exp(np.cumsum(r_seq))

    rough = rough_volatility_scaling(closes, window=20, fast_step=1, mid_step=6)
    h_bm, h_mr, h_tr = rough.hurst_return_proxy[-1]
    assert h_mr < 0.35
    assert 0.40 < h_bm < 0.60
    assert h_tr > 0.65
    assert rough.vol_ratio_fast_mid[-1, 1] > 1.2
    assert rough.vol_ratio_fast_mid[-1, 2] < 0.85


def test_causal_lead_lag_diffusion_recovers_planted_leader_follower_pair() -> None:
    """Planted lag-1 leader (asset 0 -> asset 1) must produce high predictive correlation on follower."""
    rng = np.random.default_rng(1234)
    t_len, a_len = 140, 8
    rets = rng.normal(0.0, 0.01, size=(t_len, a_len))
    # Plant strong causal lag-1 link: asset 1 follows asset 0 by 1 day
    for t in range(1, t_len):
        rets[t, 1] = 0.70 * rets[t - 1, 0] + 0.004 * rng.standard_normal()

    ll = causal_lead_lag_diffusion(
        rets,
        window=50,
        lags=(1,),
        shrinkage=0.25,
        min_abs_weight=0.05,
        top_k_leaders=3,
        use_pca_residuals=False,
    )
    # Signal at t predicts return at t + 1 for follower asset 1
    sig_1 = ll.diffusion_signal[60:-1, 1]
    next_r_1 = rets[61:, 1]
    corr = float(np.corrcoef(sig_1, next_r_1)[0, 1])
    assert corr > 0.55
    # Asset 0 should have strong out-degree leader strength
    assert float(np.nanmean(ll.leader_strength[60:, 0])) > float(np.nanmean(ll.leader_strength[60:, 4]))


def test_all_alpha16_kernels_and_models_are_bitwise_causal_under_future_perturbation() -> None:
    """Perturbing session `cut + 1` onward MUST leave every output at `<= cut` bitwise identical."""
    cube = _synthetic_5m_cube(t_len=110, a_len=10, s_len=36, seed=1602)
    cut = 78

    pert = {k: v.copy() for k, v in cube.items()}
    pert["opens"][cut + 1 :] *= 2.3
    pert["highs"][cut + 1 :] *= 3.1
    pert["lows"][cut + 1 :] *= 0.4
    pert["closes"][cut + 1 :] *= 2.5
    pert["volumes"][cut + 1 :] *= 10.0
    pert["vwaps"][cut + 1 :] *= 2.4

    # 1. RTH open/close decomposition
    rth_a = extract_rth_open_close_returns(
        cube["opens"],
        cube["highs"],
        cube["lows"],
        cube["closes"],
        cube["volumes"],
        cube["vwaps"],
        session_slots=cube["slots"],
    )
    rth_b = extract_rth_open_close_returns(
        pert["opens"],
        pert["highs"],
        pert["lows"],
        pert["closes"],
        pert["volumes"],
        pert["vwaps"],
        session_slots=pert["slots"],
    )
    for field in ("rth_open", "rth_close", "rth_vwap", "overnight_returns", "intraday_returns", "close_returns"):
        assert np.array_equal(getattr(rth_a, field)[: cut + 1], getattr(rth_b, field)[: cut + 1], equal_nan=True)

    # 2. Path signature / Lévy area
    sig_a = path_signature_levy_area(cube["closes"], cube["volumes"], cube["vwaps"], session_slots=cube["slots"])
    sig_b = path_signature_levy_area(pert["closes"], pert["volumes"], pert["vwaps"], session_slots=pert["slots"])
    for field in ("levy_area_pv", "levy_area_pv_norm", "levy_area_vwap_imbal", "log_price_end", "levy_area_zscore"):
        assert np.array_equal(getattr(sig_a, field)[: cut + 1], getattr(sig_b, field)[: cut + 1], equal_nan=True)

    # 3. Rough volatility scaling
    rv_a = rough_volatility_scaling(cube["closes"], session_slots=cube["slots"], window=15)
    rv_b = rough_volatility_scaling(pert["closes"], session_slots=pert["slots"], window=15)
    for field in (
        "rv_fast",
        "rv_mid",
        "rv_daily",
        "vol_ratio_fast_mid",
        "vol_ratio_mid_daily",
        "hurst_return_proxy",
        "hurst_vol_roughness",
    ):
        assert np.array_equal(getattr(rv_a, field)[: cut + 1], getattr(rv_b, field)[: cut + 1], equal_nan=True)

    # 4. Causal lead-lag diffusion graph
    ll_a = causal_lead_lag_diffusion(rth_a.close_returns, rth_a.rth_volume, window=30, pca_components=2)
    ll_b = causal_lead_lag_diffusion(rth_b.close_returns, rth_b.rth_volume, window=30, pca_components=2)
    for field in ("diffusion_signal", "leader_strength", "follower_predictability", "residual_returns"):
        assert np.array_equal(getattr(ll_a, field)[: cut + 1], getattr(ll_b, field)[: cut + 1], equal_nan=True)

    # 5. Track 16A Lou-Polk-Skouras Tug-of-War weights + dollar neutrality
    w_a, rm_a, s_a = build_tug_of_war_weights(
        rth_a.overnight_returns,
        rth_a.intraday_returns,
        rth_a.close_returns,
        window=20,
        pca_window=30,
        pca_components=2,
        rebalance_every=5,
        gp_impact_cost=0.5,
        gp_no_trade_band=0.01,
    )
    w_b, rm_b, s_b = build_tug_of_war_weights(
        rth_b.overnight_returns,
        rth_b.intraday_returns,
        rth_b.close_returns,
        window=20,
        pca_window=30,
        pca_components=2,
        rebalance_every=5,
        gp_impact_cost=0.5,
        gp_no_trade_band=0.01,
    )
    assert np.array_equal(w_a[: cut + 1], w_b[: cut + 1])
    assert np.array_equal(rm_a[: cut + 1], rm_b[: cut + 1])
    assert np.array_equal(s_a[: cut + 1], s_b[: cut + 1], equal_nan=True)
    # Dollar-neutral, position-capped, and <= gross_leverage on every active day
    active_rows = np.sum(np.abs(w_a), axis=1) > 1e-8
    assert np.any(active_rows)
    assert np.allclose(np.sum(w_a[active_rows], axis=1), 0.0, atol=1e-10)
    assert np.all(np.sum(np.abs(w_a[active_rows]), axis=1) <= 1.0 + 1e-10)
    assert np.all(np.max(np.abs(w_a[active_rows]), axis=1) <= 0.15 + 1e-10)

    # Attribution check
    attr = decompose_overnight_intraday_attribution(
        w_a, rth_a.overnight_returns, rth_a.intraday_returns, rth_a.close_returns
    )
    assert attr.overnight_returns.shape == (110,)
    assert attr.close_to_close_sharpe is not None

    # 6. Track 16B Walk-Forward RFF-Ridge zero label-overlap lookahead!
    feat_a = np.stack([sig_a.levy_area_pv_norm, rv_a.vol_ratio_fast_mid, ll_a.diffusion_signal], axis=-1)
    feat_b = np.stack([sig_b.levy_area_pv_norm, rv_b.vol_ratio_fast_mid, ll_b.diffusion_signal], axis=-1)
    rff_a = walk_forward_rff_ridge(
        feat_a,
        rth_a.close_returns,
        n_features_rff=64,
        gamma=0.5,
        ridge_lambdas=(1.0, 10.0),
        horizon=5,
        train_window=45,
        min_train_sessions=40,
        retrain_every=5,
        seed=99,
    )
    rff_b = walk_forward_rff_ridge(
        feat_b,
        rth_b.close_returns,
        n_features_rff=64,
        gamma=0.5,
        ridge_lambdas=(1.0, 10.0),
        horizon=5,
        train_window=45,
        min_train_sessions=40,
        retrain_every=5,
        seed=99,
    )
    assert np.array_equal(rff_a.predictions[:, : cut + 1, :], rff_b.predictions[:, : cut + 1, :], equal_nan=True)


def test_extract_rth_open_close_fallback_handles_sparse_boundary_slots_without_cross_day_leak() -> None:
    """fallback_to_first_last_valid uses interior RTH bars when slot 0 or last slot is missing."""
    cube = _synthetic_5m_cube(t_len=5, a_len=2, s_len=12, seed=1609)
    cube["opens"][2, 0, 0] = np.nan
    cube["closes"][2, 0, -1] = np.nan
    strict = extract_rth_open_close_returns(
        cube["opens"],
        cube["highs"],
        cube["lows"],
        cube["closes"],
        cube["volumes"],
        cube["vwaps"],
        session_slots=cube["slots"],
        fallback_to_first_last_valid=False,
    )
    fb = extract_rth_open_close_returns(
        cube["opens"],
        cube["highs"],
        cube["lows"],
        cube["closes"],
        cube["volumes"],
        cube["vwaps"],
        session_slots=cube["slots"],
        fallback_to_first_last_valid=True,
    )
    assert np.isnan(strict.rth_open[2, 0]) and np.isnan(strict.rth_close[2, 0])
    assert fb.rth_open[2, 0] == pytest.approx(cube["opens"][2, 0, 1])
    assert fb.rth_close[2, 0] == pytest.approx(cube["closes"][2, 0, -2])


def test_ledger_contains_verified_alpha16_record() -> None:
    from bayn_research.experiments import DEFAULT_LEDGER_PATH, verify_ledger

    records = verify_ledger(DEFAULT_LEDGER_PATH)
    by_id = {rec.experiment_id: rec for rec in records}
    assert "ALPHA-16" in by_id
    rec = by_id["ALPHA-16"]
    assert rec.verdict == "NO_PROMOTION"
    assert rec.holdout_cost_surface["sealed_holdout"]["status"] == "untouched"
    assert rec.holdout_cost_surface["sealed_holdout"]["looks_consumed"] == 0
    assert rec.notes is not None and len(rec.notes) <= 900


def test_scores_to_neutral_weights_preserves_position_cap_jointly_with_neutrality() -> None:
    """Concentrated scores must respect max_single_weight AND exact dollar/factor neutrality."""
    scores = np.array([[7.0, -1.0, -1.0, -1.0, -1.0, -1.0, -1.0, -1.0]], dtype=np.float64)
    w, _ = scores_to_neutral_weights(
        scores,
        rebalance_every=1,
        gross_leverage=1.0,
        max_single_weight=0.15,
        min_valid_assets=6,
    )
    assert abs(float(np.sum(w[0]))) < 1e-12
    assert float(np.max(np.abs(w[0]))) <= 0.15 + 1e-12
    assert float(np.sum(np.abs(w[0]))) == pytest.approx(0.30, abs=1e-9)

    rng = np.random.default_rng(1610)
    loadings = rng.normal(size=(8, 2))
    w_fac, _ = scores_to_neutral_weights(
        scores,
        factor_loadings=loadings,
        rebalance_every=1,
        gross_leverage=1.0,
        max_single_weight=0.15,
        min_valid_assets=6,
    )
    assert abs(float(np.sum(w_fac[0]))) < 1e-11
    assert np.allclose(loadings.T @ w_fac[0], 0.0, atol=1e-11)
    assert float(np.max(np.abs(w_fac[0]))) <= 0.15 + 1e-12
    assert float(np.sum(np.abs(w_fac[0]))) <= 1.0 + 1e-12


def test_gp_re_neutralization_preserves_partial_adjustment_and_state() -> None:
    """re_neutralize_after_gp must not rescale away GP partial adjustment or desync GP state."""
    base = np.array([1.0, 1.0, 1.0, 1.0, -1.0, -1.0, -1.0, -1.0], dtype=np.float64)
    scores = np.stack([base, -base, base], axis=0)
    w, _ = scores_to_neutral_weights(
        scores,
        rebalance_every=1,
        gross_leverage=1.0,
        gp_risk_aversion=1.0,
        gp_impact_cost=100.0,
        gp_no_trade_band=0.0,
        max_single_weight=0.50,
        min_valid_assets=6,
        re_neutralize_after_gp=True,
    )
    q = 0.5 * (-1.0 + np.sqrt(1.0 + 400.0))
    rate = q / 100.0
    assert float(np.sum(np.abs(w[0]))) == pytest.approx(rate, rel=1e-9)
    assert abs(float(np.sum(w[0]))) < 1e-12
    # Opposite target on step 1 moves by rate * (-aim - w[0]) -> tiny reversal, NOT full flip
    expected_l1_step1 = abs(rate * (1.0 - rate) - rate)
    assert float(np.sum(np.abs(w[1]))) == pytest.approx(expected_l1_step1, rel=1e-9)
    assert float(np.sum(np.abs(w[1] - w[0]))) < 0.25


def test_overnight_intraday_attribution_reconciles_drift_and_rejects_missing_held_returns() -> None:
    """Intraday leg includes overnight notional drift (`p_on + p_id == p_cc`) and fails on NaN held returns."""
    w = np.array([[0.5, -0.5], [0.5, -0.5]], dtype=np.float64)
    r_on = np.array([[0.0, 0.0], [0.10, -0.05]], dtype=np.float64)
    r_id = np.array([[0.0, 0.0], [0.10, 0.04]], dtype=np.float64)
    r_cc = (1.0 + r_on) * (1.0 + r_id) - 1.0

    attr = decompose_overnight_intraday_attribution(w, r_on, r_id, r_cc)
    assert attr.overnight_returns[1] == pytest.approx(0.5 * 0.10 - 0.5 * (-0.05), abs=1e-12)
    assert attr.intraday_returns[1] == pytest.approx(0.5 * 1.10 * 0.10 - 0.5 * 0.95 * 0.04, abs=1e-12)
    assert attr.overnight_returns[1] + attr.intraday_returns[1] == pytest.approx(
        attr.close_to_close_returns[1], abs=1e-12
    )

    r_id_bad = r_id.copy()
    r_id_bad[1, 0] = np.nan
    with pytest.raises(ValueError, match="Non-finite intraday_returns"):
        decompose_overnight_intraday_attribution(w, r_on, r_id_bad, r_cc)


def test_rough_volatility_fast_step_gt_1_preserves_brownian_hurst_scaling() -> None:
    """fast_step > 1 divides rv_fast by fast_step consistently with rv_mid / mid_step."""
    rng = np.random.default_rng(1611)
    t_len, a_len, s_len = 80, 12, 120
    log_rets = rng.normal(0.0, 0.002, size=(t_len, a_len, s_len - 1))
    closes = np.empty((t_len, a_len, s_len), dtype=np.float64)
    closes[:, :, 0] = 100.0
    closes[:, :, 1:] = 100.0 * np.exp(np.cumsum(log_rets, axis=2))

    rough = rough_volatility_scaling(closes, window=20, fast_step=2, mid_step=6)
    mean_h = float(np.nanmean(rough.hurst_return_proxy[-1]))
    assert 0.42 < mean_h < 0.58


def test_levy_area_ignores_infinite_volume_bars() -> None:
    """Infinite volume on one bar must be skipped rather than poisoning Lévy areas."""
    cube = _synthetic_5m_cube(t_len=3, a_len=2, s_len=16, seed=1612)
    cube["volumes"][1, 0, 5] = np.inf
    sig = path_signature_levy_area(cube["closes"], cube["volumes"], cube["vwaps"], zscore_window=2, min_valid_slots=12)
    assert np.isfinite(sig.levy_area_pv[1, 0])
    assert np.isfinite(sig.levy_area_pv_norm[1, 0])


def test_scores_to_neutral_weights_enforces_tradability_between_rebalances() -> None:
    """Untradable assets between scheduled rebalances must be zeroed with an exceptional rebalance."""
    base = np.array([1.0, 1.0, 1.0, 1.0, -1.0, -1.0, -1.0, -1.0], dtype=np.float64)
    scores = np.tile(base, (6, 1))
    tradable = np.ones((6, 8), dtype=bool)
    tradable[1, 0] = False

    for gp_impact in (0.0, 2.0):
        w, reb_mask = scores_to_neutral_weights(
            scores,
            tradable_mask=tradable,
            rebalance_every=5,
            gross_leverage=1.0,
            gp_impact_cost=gp_impact,
            max_single_weight=0.15,
            min_valid_assets=6,
        )
        assert w[0, 0] > 0.0
        assert w[1, 0] == 0.0
        assert bool(reb_mask[1]) is True
        assert abs(float(np.sum(w[1]))) < 1e-12
        assert float(np.max(np.abs(w[1]))) <= 0.15 + 1e-12
        assert float(np.sum(np.abs(w[1]))) <= 1.0 + 1e-12
