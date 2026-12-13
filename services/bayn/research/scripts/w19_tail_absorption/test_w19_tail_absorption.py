"""Focused unit, execution, control, capacity, and causality-falsification tests for W19-4."""

from __future__ import annotations

import math
from dataclasses import replace

import numpy as np
import pytest

from w19_tail_absorption.analytics import (
    FINRA_TAF_BP_SELL,
    SEC_FEE_BP_SELL,
    evaluate_capacity,
    evaluate_paired_blend,
    evaluate_spy_beta,
    summarize_arm_returns,
)
from w19_tail_absorption.engine import (
    ArmConfig,
    PortfolioConstraints,
    W10Baseline,
    W14Panel,
    W16EtfPanel,
    compute_causal_rolling_features,
    generate_absorption_signals,
    replay_portfolio,
    replay_sameslot_controls,
    verify_causality_perturbation,
)
from w19_tail_absorption.run_study import save_daily_npz


def _synthetic_panel(
    *,
    t_len: int = 30,
    n_sym: int = 12,
    b_len: int = 78,
    half_days: tuple[int, ...] = (25,),
) -> W14Panel:
    """Build deterministic synthetic 5m OHLCV/VWAP panel across 5 sectors with base range [99, 101]."""
    dates = tuple(str(d) for d in np.busday_offset("2020-01-02", np.arange(t_len)))
    symbols = tuple(f"SYM{i:02d}" for i in range(n_sym))
    sector_names = ("Financials", "Energy", "Industrials", "Healthcare", "Consumer")
    sector_ids = np.array([i % len(sector_names) for i in range(n_sym)], dtype=np.int32)
    sectors = tuple(sector_names[s] for s in sector_ids)
    max_bars = np.full(t_len, b_len, dtype=np.int32)
    for hd in half_days:
        if 0 <= hd < t_len:
            max_bars[hd] = 42

    ohlcvw = np.full((t_len, n_sym, b_len, 5), np.nan, dtype=np.float64)
    volume = np.full((t_len, n_sym, b_len), np.nan, dtype=np.float64)
    for t in range(t_len):
        mb = int(max_bars[t])
        # Base flat bars inside [99.5, 100.5], range = 1.0, open = 100.0, vol = 10_000 -> DV = 1_000_000
        ohlcvw[t, :, :mb, 0] = 100.0  # open
        ohlcvw[t, :, :mb, 1] = 100.5  # high -> H20 = 100.5
        ohlcvw[t, :, :mb, 2] = 99.5  # low  -> L20 = 99.5
        ohlcvw[t, :, :mb, 3] = 100.0  # close
        ohlcvw[t, :, :mb, 4] = 100.0  # vwap
        volume[t, :, :mb] = 10_000.0

    valid = np.isfinite(ohlcvw).all(axis=-1) & (ohlcvw > 0).all(axis=-1) & np.isfinite(volume) & (volume > 0)
    return W14Panel(
        dates=dates,
        symbols=symbols,
        sectors=sectors,
        sector_ids=sector_ids,
        sector_names=sector_names,
        max_bars=max_bars,
        ohlcvw=ohlcvw,
        volume=volume,
        valid=valid,
        all_symbols=symbols,
        all_ohlcvw=ohlcvw,
        all_volume=volume,
        sha256="synthetic",
    )


def _inject_upper_absorption(
    panel: W14Panel,
    *,
    day: int,
    sym: int,
    b0: int = 5,
    confirm_offset: int = 1,
    cross_vol_mult: float = 3.0,
    confirm_vol_mult: float = 2.0,
    confirm_high: float = 100.6,
    confirm_low: float = 100.3,
    confirm_close: float = 100.35,
    confirm_vwap: float = 100.45,
    entry_open: float = 100.40,
    exit_open: float = 99.40,
    hold_bars: int = 12,
) -> None:
    """Inject a clean upper H20=100.5 crossing at b0 and absorption confirmation at b0 + confirm_offset."""
    # Crossing bar b0: high > 100.5 * 1.0005 = 100.55025, range = 1.0, vol = 3x -> RDV ~ 3.0
    panel.ohlcvw[day, sym, b0] = [100.1, 100.8, 99.8, 100.6, 100.4]
    panel.volume[day, sym, b0] = 10_000.0 * cross_vol_mult

    b = b0 + confirm_offset
    if confirm_offset == 2:
        # Intermediate bar b0+1 stays above H20 so it doesn't confirm at b0+1, high <= high_b0
        panel.ohlcvw[day, sym, b0 + 1] = [100.6, 100.75, 100.55, 100.60, 100.62]
        panel.volume[day, sym, b0 + 1] = 10_000.0 * 2.5

    # Confirm bar b: high <= 100.8, close < 100.5 and close < vwap, small range & high vol -> low RangeImp
    panel.ohlcvw[day, sym, b] = [100.45, confirm_high, confirm_low, confirm_close, confirm_vwap]
    panel.volume[day, sym, b] = 10_000.0 * confirm_vol_mult

    # Entry bar b+1 and scheduled exit bar
    mb = int(panel.max_bars[day])
    b_entry = b + 1
    if b_entry < mb:
        panel.ohlcvw[day, sym, b_entry] = [entry_open, entry_open + 0.1, entry_open - 0.1, entry_open, entry_open]
        b_exit = min(b_entry + hold_bars, mb - 1)
        panel.ohlcvw[day, sym, b_exit] = [exit_open, exit_open + 0.1, exit_open - 0.1, exit_open, exit_open]


S1_ARM = ArmConfig(
    name="ABS_S1_60M",
    eligible_for_selection=True,
    min_mean_rdv_window=1.8,
    min_confirm_bar_rdv=1.25,
    max_confirm_imp_vs_baseline=0.75,
    max_confirm_imp_vs_cross=0.999999,
    hold_bars=12,
)
S2_ARM = ArmConfig(
    name="ABS_S2_120M",
    eligible_for_selection=True,
    min_mean_rdv_window=2.25,
    min_confirm_bar_rdv=1.5,
    max_confirm_imp_vs_baseline=0.65,
    max_confirm_imp_vs_cross=0.85,
    hold_bars=24,
)
LOCKED = PortfolioConstraints()


def test_causal_split_guard_and_signal_mechanics() -> None:
    panel = _synthetic_panel(t_len=28, n_sym=6)
    # Inject a 1:8 reverse split on sym 1 at day 22 (ratio = 8.0, outside [0.82, 1.22])
    panel.ohlcvw[22:, 1, :, :] *= 8.0
    # Inject an upper absorption on sym 0 (eligible) and sym 1 (split-guarded) on day 23
    _inject_upper_absorption(panel, day=23, sym=0, b0=5, entry_open=100.4, exit_open=99.4)
    # Also inject a lower absorption on sym 2 on day 24 with confirm at b0 + 2
    panel.ohlcvw[24, 2, 6] = [99.9, 100.1, 99.1, 99.4, 99.6]  # low < 99.5 * 0.9995 = 99.45025
    panel.volume[24, 2, 6] = 30_000.0
    panel.ohlcvw[24, 2, 7] = [99.4, 99.48, 99.2, 99.45, 99.46]  # still below L20=99.5
    panel.volume[24, 2, 7] = 25_000.0
    panel.ohlcvw[24, 2, 8] = [99.55, 99.75, 99.45, 99.70, 99.60]  # low >= 99.1, close > 99.5 and > vwap
    panel.volume[24, 2, 8] = 25_000.0
    panel.ohlcvw[24, 2, 9] = [99.70, 99.80, 99.60, 99.75, 99.70]  # entry open 99.70
    panel.ohlcvw[24, 2, 21] = [100.70, 100.80, 100.60, 100.70, 100.70]  # exit open 100.70

    feat = compute_causal_rolling_features(panel)
    assert feat.eligible[23, 0]
    assert not feat.eligible[23, 1]  # Split on day 22 disables sym 1 for 20 sessions
    assert feat.eligible[24, 2]
    assert feat.h20[23, 0] == pytest.approx(100.5)
    assert feat.l20[23, 0] == pytest.approx(99.5)

    intents = generate_absorption_signals(panel, feat, S1_ARM)
    assert [(s.day, s.symbol_idx, s.decision_bar, s.side) for s in intents] == [(23, 0, 6, -1), (24, 2, 8, 1)]

    # Verify exact gross, two-sided turnover, and net formula
    rep = replay_portfolio(panel, intents, arm_name=S1_ARM.name, constraints=LOCKED, entry_lag=1)
    assert len(rep.trades) == 2
    expected_g0 = -0.10 * (99.4 / 100.4 - 1.0)
    expected_to0 = 0.10 * (1.0 + 99.4 / 100.4)
    expected_g1 = +0.10 * (100.7 / 99.7 - 1.0)
    expected_to1 = 0.10 * (1.0 + 100.7 / 99.7)
    assert rep.gross[23] == pytest.approx(expected_g0, abs=1e-14)
    assert rep.turnover[23] == pytest.approx(expected_to0, abs=1e-14)
    assert rep.gross[24] == pytest.approx(expected_g1, abs=1e-14)
    assert rep.turnover[24] == pytest.approx(expected_to1, abs=1e-14)
    # Flat days have exact 0.0
    assert rep.gross[20] == 0.0 and rep.turnover[20] == 0.0

    # +1-bar adverse delay enters at b+2 (bar 8 on day 23, bar 10 on day 24)
    rep_delay = replay_portfolio(panel, intents, arm_name=S1_ARM.name, constraints=LOCKED, entry_lag=2)
    assert [tr.entry_bar for tr in rep_delay.trades] == [8, 10]
    assert [tr.scheduled_exit_bar for tr in rep_delay.trades] == [20, 22]


def test_half_day_cutoff_rolled_exit_and_outage_handling() -> None:
    panel = _synthetic_panel(t_len=27, n_sym=5, half_days=(23,))
    # On half-day 23 (max_bars=42), latest decision bar is 42 - 7 = 35.
    # Sym 0: b0=34, confirm b=35 -> ALLOWED, entry=36, scheduled exit = min(36+12, 41) = 41
    _inject_upper_absorption(panel, day=23, sym=0, b0=34, entry_open=100.4, exit_open=99.6)
    # Sym 1: b0=35, confirm b=36 > 35 -> DISALLOWED
    _inject_upper_absorption(panel, day=23, sym=1, b0=35, entry_open=100.4, exit_open=99.6)

    # On full-day 24:
    # Sym 2: scheduled exit bar 19 is missing -> rolls forward to bar 20 open
    _inject_upper_absorption(panel, day=24, sym=2, b0=5, entry_open=100.4, exit_open=99.4)
    panel.ohlcvw[24, 2, 19] = np.nan
    panel.volume[24, 2, 19] = np.nan
    panel.ohlcvw[24, 2, 20, 0] = 99.80
    # Sym 3: outage from bar 15 through bar 77 -> last observed valid close is bar 14, -50 bp adverse penalty
    _inject_upper_absorption(panel, day=24, sym=3, b0=5, entry_open=100.4, exit_open=99.4)
    panel.ohlcvw[24, 3, 14, 3] = 100.0  # last valid close before outage
    panel.ohlcvw[24, 3, 15:, :] = np.nan
    panel.volume[24, 3, 15:] = np.nan
    panel.ohlcvw[25, 3, 0, 0] = 102.0  # next-day first valid open (for M1 test)

    valid = (
        np.isfinite(panel.ohlcvw).all(axis=-1)
        & (panel.ohlcvw > 0).all(axis=-1)
        & np.isfinite(panel.volume)
        & (panel.volume > 0)
    )
    panel = replace(panel, valid=valid)

    feat = compute_causal_rolling_features(panel)
    intents = generate_absorption_signals(panel, feat, S1_ARM)
    assert [(s.day, s.symbol_idx, s.decision_bar) for s in intents] == [(23, 0, 35), (24, 2, 6), (24, 3, 6)]

    rep = replay_portfolio(panel, intents, arm_name=S1_ARM.name, constraints=LOCKED)
    assert rep.rolled_exits == 1
    assert rep.unfilled_exit_outages == 1
    assert rep.overnight_open_positions == 0
    tr_hd, tr_roll, tr_out = rep.trades
    assert tr_hd.half_day and tr_hd.actual_exit_bar == 41
    assert tr_roll.rolled_exit and tr_roll.actual_exit_bar == 20 and tr_roll.exit_price_eff == pytest.approx(99.80)
    # Outage short trade marked at 100.0 with -50 bp adverse penalty -> eff exit = 100.0 * 1.005 = 100.5
    assert tr_out.unfilled_exit_outage
    assert tr_out.exit_price_eff == pytest.approx(100.5)
    assert tr_out.gross_pnl == pytest.approx(-0.10 * (100.5 / 100.4 - 1.0))

    # M1 next-day open liquidation exits sym 3 at day 25 bar 0 open (102.0)
    rep_m1 = replay_portfolio(
        panel, intents, arm_name=S1_ARM.name, constraints=LOCKED, unfilled_exit_mode="next_day_open"
    )
    tr_out_m1 = rep_m1.trades[2]
    assert tr_out_m1.exit_day == 25 and tr_out_m1.exit_price_eff == pytest.approx(102.0)
    assert tr_out_m1.gross_pnl == pytest.approx(-0.10 * (102.0 / 100.4 - 1.0))


def test_locked_constraints_and_controls_contract() -> None:
    # 15 symbols across 5 sectors (3 per sector): trigger all 15 simultaneously at (day=22, b0=5)
    panel = _synthetic_panel(t_len=26, n_sym=15)
    for j in range(15):
        _inject_upper_absorption(
            panel,
            day=22,
            sym=j,
            b0=5,
            cross_vol_mult=3.0 + 0.1 * j,
            confirm_vol_mult=2.0 + 0.05 * j,
            entry_open=100.4,
            exit_open=99.9,
        )
        # Give distinct 3-bar returns at bar 6 for REV/MOM control selection
        panel.ohlcvw[22, j, 3, 3] = 99.8 - 0.02 * j
        panel.ohlcvw[22, j, 6, 3] = 100.35

    feat = compute_causal_rolling_features(panel)
    intents = generate_absorption_signals(panel, feat, S1_ARM)
    assert len(intents) == 15

    rep = replay_portfolio(panel, intents, arm_name=S1_ARM.name, constraints=LOCKED)
    # 5 sectors * max 2 per sector = 10 simultaneous symbols, gross = 1.0, 5 rejected by capacity
    assert len(rep.trades) == 10
    assert rep.max_simultaneous_symbols == 10
    assert rep.max_per_sector_simultaneous == 2
    assert rep.max_gross_exposure == pytest.approx(1.0)
    assert rep.rejected_capacity == 5

    # Same-slot REV and MOM controls must trade identical slots with opposite gross and identical turnover
    rev, mom = replay_sameslot_controls(panel, feat, rep.accepted_slots, constraints=LOCKED)
    assert len(rev.trades) == len(mom.trades) == 10
    np.testing.assert_allclose(rev.gross, -mom.gross, atol=1e-14)
    np.testing.assert_allclose(rev.turnover, mom.turnover, atol=1e-14)
    assert [(tr.day, tr.symbol_idx, tr.entry_bar) for tr in rev.trades] == [
        (tr.day, tr.symbol_idx, tr.entry_bar) for tr in mom.trades
    ]

    # Shifted-level placebo quota must never exceed S1 cumulative entries
    placebo_cfg = replace(S1_ARM, name="CTRL_PLACEBO_SHIFTED_LEVEL", eligible_for_selection=False, shifted_levels=True)
    p_intents = generate_absorption_signals(panel, feat, placebo_cfg)
    p_rep = replay_portfolio(
        panel, p_intents, arm_name=placebo_cfg.name, constraints=LOCKED, quota_cum_entries=rep.cum_entries_by_bar
    )
    assert (p_rep.cum_entries_by_bar <= rep.cum_entries_by_bar).all()


def test_causality_perturbation_passes_and_catches_lookahead_canary() -> None:
    panel = _synthetic_panel(t_len=28, n_sym=10)
    _inject_upper_absorption(panel, day=22, sym=0, b0=5, entry_open=100.4, exit_open=99.4)
    _inject_upper_absorption(panel, day=24, sym=3, b0=10, entry_open=100.4, exit_open=99.5)

    res = verify_causality_perturbation(panel, (S1_ARM, S2_ARM), LOCKED, cuts=((22, 6), (24, 11)))
    assert res["passed"] is True and res["cuts_tested"] == 2

    # Intentional-lookahead canary: verify a leaky signal that peeks at next-bar open fails perturbation
    feat_orig = compute_causal_rolling_features(panel)
    orig_intents = generate_absorption_signals(panel, feat_orig, S1_ARM)
    # Build a leaky score that multiplies score by future bar b+1 open
    leaky_orig = [s.score * panel.ohlcvw[s.day, s.symbol_idx, s.decision_bar + 1, 0] for s in orig_intents]

    pert_ohlcvw = panel.ohlcvw.copy()
    pert_ohlcvw[22, :, 7:, :] *= 1.15
    pert_panel = replace(panel, ohlcvw=pert_ohlcvw)
    feat_pert = compute_causal_rolling_features(pert_panel)
    pert_intents = generate_absorption_signals(pert_panel, feat_pert, S1_ARM)
    leaky_pert = [s.score * pert_panel.ohlcvw[s.day, s.symbol_idx, s.decision_bar + 1, 0] for s in pert_intents]
    assert abs(leaky_orig[0] - leaky_pert[0]) > 1e-3  # Canary detects lookahead


def test_paired_blend_capacity_spy_beta_and_daily_npz_no_pickle(tmp_path) -> None:
    t_len = 80
    dates = tuple(str(d) for d in np.busday_offset("2022-10-03", np.arange(t_len)))
    rng = np.random.default_rng(7)
    base_gross = rng.normal(0.0005, 0.004, size=t_len)
    base_to = np.full(t_len, 0.4, dtype=np.float64)
    bps = (0.5, 1.0, 2.0, 3.0, 5.0)
    w10_net = np.column_stack([base_gross - base_to * (bp / 20_000.0) for bp in bps])
    baseline = W10Baseline(
        dates=dates,
        bps_grid=bps,
        net_returns=w10_net,
        implied_gross=base_gross,
        implied_turnover=base_to,
        max_linearity_error=0.0,
        zip_sha256="z",
        member_sha256="m",
    )
    cand_gross = rng.normal(0.0010, 0.008, size=t_len)  # 2x vol of baseline -> k_t capped around 0.5
    cand_to = np.full(t_len, 0.2, dtype=np.float64)

    blend = evaluate_paired_blend(baseline, cand_gross, cand_to, bps_grid=(2.0, 3.0), draws=200)
    assert blend["2bp"]["linearity_max_err"] < 1e-15
    assert blend["2bp"]["k_scaling_post_warmup"]["max"] <= 1.0 + 1e-12
    assert blend["2bp"]["k_scaling_post_warmup"]["frac_capped_below_1"] > 0.5

    # Capacity clipping & whole-share & reg fees check
    panel = _synthetic_panel(t_len=25, n_sym=5)
    _inject_upper_absorption(panel, day=22, sym=0, b0=5, entry_open=100.0, exit_open=99.0)
    feat = compute_causal_rolling_features(panel)
    intents = generate_absorption_signals(panel, feat, S1_ARM)
    rep = replay_portfolio(panel, intents, arm_name=S1_ARM.name, constraints=LOCKED)
    cap = evaluate_capacity(rep, panel, feat, navs_usd=(93_000.0, 1_000_000.0, 10_000_000.0))
    # At $10M NAV, 10% = $1M > 1% of bar DV ($10,000) -> clipped!
    assert cap["$10,000,000"]["fractional"]["trades_clipped_by_adv_or_bardv"] == 1
    assert cap["$10,000,000"]["fractional"]["max_bardv20_pct"] <= 1.0 + 1e-9
    # At $93k NAV, 10% = $9,300 <= 1% of bar DV ($10,000) -> unclipped; whole-share rounds cleanly
    assert cap["$93,000"]["whole_share"]["trades_clipped_by_adv_or_bardv"] == 0
    assert "Y=0.5" in cap["$93,000"]["whole_share"]["all_in"]["2bp"]
    assert "Y=1.0" in cap["$93,000"]["whole_share"]["all_in"]["2bp"]
    assert "Y=1.0_realized_dv_sharpe" in cap["$93,000"]["whole_share"]["all_in"]["2bp"]
    # Reg fees exact check for SHORT trade (sell notional = entry weight 0.10)
    summary = summarize_arm_returns(rep, panel)
    assert summary["regulatory_fees"]["total_reg_fees_sum"] == pytest.approx(
        0.10 * (SEC_FEE_BP_SELL + FINRA_TAF_BP_SELL) / 10_000.0, rel=1e-12
    )

    # SPY beta check
    spy_open = np.full((25, 78, 1), 400.0)
    spy_close = np.full((25, 78, 1), 401.0)
    spy_close[22, 77, 0] = 398.0
    w16 = W16EtfPanel(
        dates=panel.dates,
        symbols=("SPY",),
        max_bars=panel.max_bars,
        open=spy_open,
        high=spy_open,
        low=spy_open,
        close=spy_close,
        vwap=spy_open,
        volume=np.ones((25, 78, 1)),
        sha256="spy",
    )
    beta_rep = evaluate_spy_beta(w16, {S1_ARM.name: rep.gross}, {S1_ARM.name: rep.turnover})
    assert math.isfinite(beta_rep["arms"][S1_ARM.name]["net_2bp"]["beta"])

    # daily.npz NO-PICKLE output contract check
    rep2 = replay_portfolio(panel, (), arm_name=S2_ARM.name, constraints=LOCKED)
    out_npz = tmp_path / "daily.npz"
    sha = save_daily_npz(
        out_npz,
        panel.dates,
        (S1_ARM.name, S2_ARM.name),
        {S1_ARM.name: rep, S2_ARM.name: rep2},
        {S1_ARM.name: rep, S2_ARM.name: rep2},
    )
    assert len(sha) == 64
    with np.load(out_npz, allow_pickle=False) as loaded:
        assert set(loaded.files) == {"dates", "arm_names", "gross", "turnover", "gross_delay", "turnover_delay"}
        assert loaded["gross"].shape == (25, 2) and loaded["gross"].dtype == np.float64
