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
    assert DEFAULT_SECTOR_MATCHED_POLICY.target_gross_weight_bps == 13_332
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
    assert all(leg.weight_bps == 3_333 for leg in legs)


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
    # Q4 2026 (Oct 1 - Dec 31): TAF rate is 0, SEC + CAT ceil to $0.01 -> exact $2.07
    q4 = compute_alpaca_fees(1_000, 100_000.0, session_date="2026-12-10")
    assert q4 == pytest.approx(2.07)

    # Q3 2026 (Sep 30): TAF active at 195 micros/sell share, ceil to $0.01 -> $2.06 + $0.20 + $0.01 = $2.27
    q3 = compute_alpaca_fees(1_000, 100_000.0, session_date="2026-09-30")
    assert q3 == pytest.approx(2.27)

    # TAF max per order cap ($9.79) in Q3 2026
    huge = compute_alpaca_fees(100_000, 10_000_000.0, session_date="2026-09-30")
    # SEC = ceil(206.00) = 206.00, TAF = ceil(9.79) = 9.79, CAT = ceil(0.60) = 0.60
    assert huge == pytest.approx(216.39)
    assert compute_alpaca_fees(0, 100.0, session_date="2026-12-10") == 0.0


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

    # 4. Pending halt liquidation resumes at minute 386 (after t_exit=385, before day_len=390) -> evaluable!
    e_open_resume = e_open_halt.copy()
    e_vol_resume = e_vol_halt.copy()
    e_open_resume[d, 0, 386] = 55.0
    e_vol_resume[d, 0, 386] = 10_000.0
    res_resume = simulate_day(
        date="2026-12-10",
        day_index=d,
        equity=100_000.0,
        symbols=symbols,
        day_len=390,
        exec_open=e_open_resume,
        exec_close_ff=e_close_halt,
        exec_vol=e_vol_resume,
        scores=scores,
    )
    assert res_resume.halted is True
    assert res_resume.evaluable is True
    assert res_resume.unclosed_symbols == ()


def test_funding_collateral_and_volume_bounded_exit_slicing() -> None:
    symbols = ["AMD", "NVDA", "AVGO", "MU", "AAPL", "META", "MSFT", "AMZN"]
    d_open, d_close, e_open, e_close, e_vol, raw_stds = _make_synthetic_panel(symbols, num_minutes=390)
    d = 7
    scores = score_cluster_day(d, symbols, d_open, d_close, e_close, raw_stds)

    # 1. Even if caller requests 15,000 bps (4 * 3,750), 150% short collateral caps total funding cleanly
    # AMD (L) $37,500, NVDA (S) $37,500 -> free cash left = $43,750
    # AAPL (L) $37,500 -> free cash left = $6,250
    # META (S) capped at $6,250 / 0.5 = $12,500 (125 shares) instead of $37,500!
    # Check PnL when only META drops from 100 -> 90 (+$10/sh): capped short earns ~$1,250, not $3,750!
    e_close_meta = e_close.copy()
    meta_idx = symbols.index("META")
    e_close_meta[d, meta_idx, 385:] = 90.0
    p_over = ReturnForecastPolicy(target_gross_weight_bps=15_000)
    res_over = simulate_day(
        date="2026-12-10",
        day_index=d,
        equity=100_000.0,
        symbols=symbols,
        day_len=390,
        exec_open=e_open,
        exec_close_ff=e_close_meta,
        exec_vol=e_vol,
        scores=scores,
        policy=p_over,
        slip_bps=0.0,
    )
    assert res_over.evaluable is True
    assert res_over.gross_pnl == pytest.approx(1_250.0, abs=1.0)
    assert res_over.long_pnl + res_over.short_pnl == pytest.approx(res_over.net_pnl)
    assert sum(res_over.cluster_pnl.values()) == pytest.approx(res_over.net_pnl)

    # 2. Volume-bounded exit slicing across bars 385 (cap 100 sh) and 386 (cap 500 sh) for 333-sh AMD position
    e_vol_slice = e_vol.copy()
    e_close_slice = e_close.copy()
    e_vol_slice[d, 0, 385] = 400.0  # 25% = 100 sh
    e_close_slice[d, 0, 385] = 101.0
    e_vol_slice[d, 0, 386] = 2_000.0  # 25% = 500 sh
    e_close_slice[d, 0, 386] = 102.0
    res_slice = simulate_day(
        date="2026-12-10",
        day_index=d,
        equity=100_000.0,
        symbols=symbols,
        day_len=390,
        exec_open=e_open,
        exec_close_ff=e_close_slice,
        exec_vol=e_vol_slice,
        scores=scores,
        slip_bps=0.0,
    )
    assert res_slice.evaluable is True
    # 100 sh * +$1 + 233 sh * +$2 = +$566
    assert res_slice.gross_pnl == pytest.approx(566.0, abs=1.0)

    # 3. Insufficient total exit volume across 385..389 -> unevaluable!
    e_vol_tiny = e_vol.copy()
    e_vol_tiny[d, 0, 385:] = 4.0  # 25% = 1 sh/bar * 5 bars = 5 sh < 333 sh
    res_tiny = simulate_day(
        date="2026-12-10",
        day_index=d,
        equity=100_000.0,
        symbols=symbols,
        day_len=390,
        exec_open=e_open,
        exec_close_ff=e_close_slice,
        exec_vol=e_vol_tiny,
        scores=scores,
        slip_bps=0.0,
    )
    assert res_tiny.evaluable is False
    assert "AMD" in res_tiny.unclosed_symbols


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
