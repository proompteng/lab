"""Pure-synthetic unit tests for the sector-matched Jev intraday return forecast module."""

from __future__ import annotations

import numpy as np
import pytest

from bayn_research.jev.return_forecast import (
    CLUSTERS,
    DEFAULT_SECTOR_MATCHED_POLICY,
    ReturnForecastPolicy,
    compute_alpaca_fees,
    compute_causal_vol,
    cross_sectional_zscore,
    day_block_bootstrap,
    score_cluster_day,
    select_cluster_pairs,
    simulate_day,
    within_cluster_permutation_test,
)


def _make_synthetic_panel(
    symbols: list[str],
    num_days: int = 8,
    num_minutes: int = 390,
) -> tuple[np.ndarray, np.ndarray, np.ndarray, np.ndarray, np.ndarray, np.ndarray]:
    """Build a deterministic synthetic panel for causality and parity tests."""
    s = len(symbols)
    day_open = np.full((num_days, s), 100.0)
    day_close = np.full((num_days, s), 100.0)
    exec_open = np.full((num_days, s, num_minutes), 100.0)
    exec_close = np.full((num_days, s, num_minutes), 100.0)
    exec_vol = np.full((num_days, s, num_minutes), 10_000.0)
    raw_stds = np.full((num_days, s), 0.002)

    d = num_days - 1
    # Distinct signals inside SEMICONDUCTORS and MEGACAP_TECH
    # AMD (strong bullish prev gap & oc, down reversal & down opening) -> top LONG
    # NVDA (opposite) -> top SHORT
    profiles = {
        "AMD": (0.01, 0.02, -0.02, -0.01),
        "NVDA": (-0.01, -0.015, 0.03, 0.012),
        "AVGO": (0.002, 0.003, -0.001, 0.001),
        "MU": (-0.002, -0.001, 0.004, -0.002),
        "AAPL": (0.008, 0.01, -0.015, -0.006),
        "META": (-0.012, -0.01, 0.02, 0.008),
        "MSFT": (0.001, 0.002, -0.002, 0.002),
        "AMZN": (-0.001, 0.0, 0.001, -0.001),
    }
    for si, sym in enumerate(symbols):
        gap, oc, rev, om = profiles.get(sym, (0.0, 0.0, 0.0, 0.0))
        c_k0 = 100.0
        c_d2 = c_k0 * (1.0 + rev)
        o_d1 = c_d2 * (1.0 + gap)
        c_d1 = o_d1 * (1.0 + oc)
        day_close[d - 1 - 5, si] = c_k0
        day_close[d - 2, si] = c_d2
        day_open[d - 1, si] = o_d1
        day_close[d - 1, si] = c_d1
        day_open[d, si] = 100.0
        exec_open[d, si, :6] = 100.0
        exec_close[d, si, :6] = 100.0 * (1.0 + om)
        exec_open[d, si, 6:] = 100.0
        exec_close[d, si, 6:] = 100.0
    return day_open, day_close, exec_open, exec_close, exec_vol, raw_stds


def test_policy_validation() -> None:
    assert DEFAULT_SECTOR_MATCHED_POLICY.target_gross_weight_bps == 15_000
    assert DEFAULT_SECTOR_MATCHED_POLICY.hard_halt_drawdown_bps == 180
    with pytest.raises(ValueError, match="max_per_position_weight_bps"):
        ReturnForecastPolicy(max_per_position_weight_bps=10_001)
    with pytest.raises(ValueError, match="target_gross_weight_bps"):
        ReturnForecastPolicy(target_gross_weight_bps=100_000)
    with pytest.raises(ValueError, match="participation_cap_bps"):
        ReturnForecastPolicy(participation_cap_bps=20_000)
    with pytest.raises(ValueError, match="hard_halt_drawdown_bps"):
        ReturnForecastPolicy(hard_halt_drawdown_bps=0)
    with pytest.raises(ValueError, match="hard_halt_drawdown_bps"):
        ReturnForecastPolicy(hard_halt_drawdown_bps=-1)
    with pytest.raises(ValueError, match="max_per_position_weight_bps cannot exceed"):
        ReturnForecastPolicy(max_per_position_weight_bps=10_000, target_gross_weight_bps=8_000)
    with pytest.raises(ValueError, match="active_clusters"):
        ReturnForecastPolicy(active_clusters=("SEMICONDUCTORS", "SEMICONDUCTORS"))
    with pytest.raises(ValueError, match="multi_day_reversal_end_lag_days"):
        ReturnForecastPolicy(multi_day_reversal_end_lag_days=1)


def test_cluster_taxonomy_parity_includes_full_semi_roster() -> None:
    for sym in ("CRDO", "LITE", "SNDK", "WDC"):
        assert CLUSTERS[sym] == "SEMICONDUCTORS"
    assert len(CLUSTERS) == 22


def test_causal_vol_and_zscore() -> None:
    stds = np.array([[0.01, 0.0], [0.002, 0.00001], [0.004, 0.00001]])
    assert np.allclose(compute_causal_vol(stds, 0, 10), [1e-4, 1e-4])
    assert np.allclose(compute_causal_vol(stds, 3, 2), [0.003, 1e-4])

    vals = np.array([10.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0])
    mask = np.ones(len(vals), dtype=bool)
    z = cross_sectional_zscore(vals, mask, clip=3.0)
    assert z[0] == 3.0


def test_score_cluster_day_selection_and_causality() -> None:
    symbols = ["AMD", "NVDA", "AVGO", "MU", "AAPL", "META", "MSFT", "AMZN", "QQQ"]
    d_open, d_close, _e_open, e_close, _e_vol, raw_stds = _make_synthetic_panel(symbols)
    d = 7

    scores_clean = score_cluster_day(d, symbols, d_open, d_close, e_close, raw_stds)
    # Perturb future bars strictly > decision minute 5
    e_close_future = e_close.copy()
    e_close_future[d, :, 6:] = 999.0
    scores_future = score_cluster_day(d, symbols, d_open, d_close, e_close_future, raw_stds)
    assert np.allclose(scores_clean, scores_future, equal_nan=True)
    assert np.isnan(scores_clean[symbols.index("QQQ")])

    valid = np.ones(len(symbols), dtype=bool)
    legs = select_cluster_pairs(symbols, scores_clean, valid)
    assert len(legs) == 4
    by_key = {(leg.cluster, leg.side): leg for leg in legs}
    assert by_key[("SEMICONDUCTORS", 1)].symbol == "AMD"
    assert by_key[("SEMICONDUCTORS", -1)].symbol == "NVDA"
    assert by_key[("MEGACAP_TECH", 1)].symbol == "AAPL"
    assert by_key[("MEGACAP_TECH", -1)].symbol == "META"
    assert all(leg.weight_bps == 3_750 for leg in legs)


def test_sign_symmetry() -> None:
    symbols = ["AMD", "NVDA", "AVGO", "MU"]
    d_open, d_close, _, e_close, _, raw_stds = _make_synthetic_panel(symbols)
    d = 7

    # Construct an exact negated panel
    d_open_neg = d_open.copy()
    d_close_neg = d_close.copy()
    e_close_neg = e_close.copy()
    profiles = {
        "AMD": (-0.01, -0.02, 0.02, 0.01),
        "NVDA": (0.01, 0.015, -0.03, -0.012),
        "AVGO": (-0.002, -0.003, 0.001, -0.001),
        "MU": (0.002, 0.001, -0.004, 0.002),
    }
    for si, sym in enumerate(symbols):
        gap, oc, rev, om = profiles[sym]
        c_k0 = 100.0
        c_d2 = c_k0 * (1.0 + rev)
        o_d1 = c_d2 * (1.0 + gap)
        c_d1 = o_d1 * (1.0 + oc)
        d_close_neg[d - 6, si] = c_k0
        d_close_neg[d - 2, si] = c_d2
        d_open_neg[d - 1, si] = o_d1
        d_close_neg[d - 1, si] = c_d1
        d_open_neg[d, si] = 100.0
        e_close_neg[d, si, :6] = 100.0 * (1.0 + om)

    s1 = score_cluster_day(d, symbols, d_open, d_close, e_close, raw_stds)
    s2 = score_cluster_day(d, symbols, d_open_neg, d_close_neg, e_close_neg, raw_stds)
    l1 = select_cluster_pairs(symbols, s1, np.ones(4, dtype=bool))
    l2 = select_cluster_pairs(symbols, s2, np.ones(4, dtype=bool))
    assert l1[0].symbol == l2[1].symbol
    assert l1[1].symbol == l2[0].symbol


def test_alpaca_fees_taf_cap() -> None:
    small = compute_alpaca_fees(1_000, 100_000.0)
    expected_small = 100_000.0 * 0.206e-4 + 1_000 * 0.000195 + 1_000 * 0.000003 * 2.0
    assert small == pytest.approx(expected_small)

    huge = compute_alpaca_fees(100_000, 10_000_000.0)
    expected_huge = 10_000_000.0 * 0.206e-4 + 9.79 + 100_000 * 0.000003 * 2.0
    assert huge == pytest.approx(expected_huge)
    assert compute_alpaca_fees(0, 100.0) == 0.0


def test_simulate_day_halt_participation_and_half_day() -> None:
    symbols = ["AMD", "NVDA", "AVGO", "MU"]
    d_open, d_close, e_open, e_close, e_vol, raw_stds = _make_synthetic_panel(symbols, num_minutes=210)
    d = 7
    scores = score_cluster_day(d, symbols, d_open, d_close, e_close, raw_stds)

    # Test 1: 25% participation cap on entry bar 6 (100 shares -> 25 shares max; loss = 25 * $50 = $1,250 < $1,800 halt)
    e_vol[d, :, 6] = 100.0
    e_close[d, 0, 20:] = 50.0
    e_open[d, 0, 21:] = 49.0

    res_capped = simulate_day(
        date="2026-11-27",
        day_index=d,
        equity=100_000.0,
        symbols=symbols,
        day_len=210,
        exec_open=e_open,
        exec_close_ff=e_close,
        exec_vol=e_vol,
        scores=scores,
        slip_bps=2.0,
    )
    assert res_capped.halted is False
    assert res_capped.gross_pnl == pytest.approx(-1251.75, abs=0.5)
    assert res_capped.fees > 0.0

    # Test 2: Full liquidity -> 500 shares AMD, drop triggers 180bp ($1,800) halt causally at minute 21 open
    e_vol_full = e_vol.copy()
    e_vol_full[d, :, 6] = 10_000.0
    res = simulate_day(
        date="2026-11-27",
        day_index=d,
        equity=100_000.0,
        symbols=symbols,
        day_len=210,
        exec_open=e_open,
        exec_close_ff=e_close,
        exec_vol=e_vol_full,
        scores=scores,
        slip_bps=2.0,
    )
    assert res.halted is True
    assert res.net_pnl < -1_800.0
    assert res.fees > 0.0
    assert res.evaluable is True

    # Missing bar-6 open does NOT retrospectively replace AMD with another symbol
    e_open_missing = e_open.copy()
    e_open_missing[d, 0, 6] = np.nan
    res_miss = simulate_day(
        date="2026-11-27",
        day_index=d,
        equity=100_000.0,
        symbols=symbols,
        day_len=210,
        exec_open=e_open_missing,
        exec_close_ff=e_close,
        exec_vol=e_vol_full,
        scores=scores,
    )
    assert "AMD" in {leg.symbol for leg in res_miss.legs}
    assert "AVGO" not in {leg.symbol for leg in res_miss.legs}
    assert "MU" not in {leg.symbol for leg in res_miss.legs}


def test_exit_minutes_zero_peak_drawdown_halt_and_unclosed_halt() -> None:
    symbols = ["AMD", "NVDA", "AVGO", "MU"]
    d_open, d_close, e_open, e_close, e_vol, raw_stds = _make_synthetic_panel(symbols, num_minutes=390)
    d = 7
    scores = score_cluster_day(d, symbols, d_open, d_close, e_close, raw_stds)

    # 1. exit_minutes_before_close=0 resolves cleanly to day_len - 1 (389), no IndexError
    p_close = ReturnForecastPolicy(exit_minutes_before_close=0)
    res_close = simulate_day(
        date="2026-12-10",
        day_index=d,
        equity=100_000.0,
        symbols=symbols,
        day_len=390,
        exec_open=e_open,
        exec_close_ff=e_close,
        exec_vol=e_vol,
        scores=scores,
        policy=p_close,
    )
    assert res_close.evaluable is True

    # 2. Peak-equity drawdown halt: profit up to +$4,000 ($104k peak), then pull back to +$1,000 ($101k)
    # Drawdown from peak = $3,000 / $104,000 = 288 bp >= 180 bp even though still ABOVE opening equity!
    e_close_peak = e_close.copy()
    e_open_peak = e_open.copy()
    e_close_peak[d, 0, 10:20] = 108.0  # 500 sh * +$8 = +$4,000
    e_close_peak[d, 0, 20:] = 102.0  # 500 sh * +$2 = +$1,000 (above $100k open equity!)
    e_open_peak[d, 0, 21:] = 102.0
    res_peak = simulate_day(
        date="2026-12-10",
        day_index=d,
        equity=100_000.0,
        symbols=symbols,
        day_len=390,
        exec_open=e_open_peak,
        exec_close_ff=e_close_peak,
        exec_vol=e_vol,
        scores=scores,
        slip_bps=0.0,
    )
    assert res_peak.halted is True
    assert res_peak.evaluable is True
    assert res_peak.net_pnl > 0.0

    # 3. Missing executable open/volume after halt marks day unevaluable (no fabricated fill)
    e_close_halt = e_close.copy()
    e_open_halt = e_open.copy()
    e_vol_halt = e_vol.copy()
    e_close_halt[d, 0, 20:] = 50.0
    e_open_halt[d, 0, 21:] = np.nan
    e_vol_halt[d, 0, 21:] = 0.0
    res_unclosed = simulate_day(
        date="2026-12-10",
        day_index=d,
        equity=100_000.0,
        symbols=symbols,
        day_len=390,
        exec_open=e_open_halt,
        exec_close_ff=e_close_halt,
        exec_vol=e_vol_halt,
        scores=scores,
    )
    assert res_unclosed.halted is True
    assert res_unclosed.evaluable is False
    assert "AMD" in res_unclosed.unclosed_symbols


def test_permutation_and_bootstrap_helpers() -> None:
    symbols = ["AMD", "NVDA", "AVGO", "MU", "AAPL", "META", "MSFT", "AMZN"]
    sym_l = np.full((5, len(symbols)), 10.0)
    sym_s = np.full((5, len(symbols)), -5.0)
    perm = within_cluster_permutation_test(200.0, sym_l, sym_s, symbols, list(range(5)), draws=100, seed=1)
    assert perm["null_mean"] == pytest.approx(50.0)
    assert perm["p_value"] == 0.0

    boot = day_block_bootstrap([100.0, 200.0, 150.0, 300.0], draws=500, seed=1)
    assert boot["prob_positive"] == 1.0
    assert boot["ci_low"] <= boot["ci_high"]
