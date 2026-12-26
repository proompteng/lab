"""Pure-synthetic deterministic unit and regression tests for wide_panel_selection."""

from __future__ import annotations

import json
import math
from datetime import UTC, datetime, timedelta

import numpy as np

from bayn_research.jev.jev_metalabel_calibration import calculate_effective_regulatory_fees
from bayn_research.jev.wide_panel_selection import (
    DEFAULT_EQUITY_USD,
    META_TICKER_CUTOFF_DATE,
    BarPanel,
    CandidateScore,
    SelectionConfig,
    SizedLeg,
    V7RiskEnvelope,
    _empty_provenance,
    cross_validate_panels,
    evaluate_panel_study,
    evaluate_point_in_time_day,
    format_proof,
    simulate_leg_bar_by_bar,
    size_v7_basket,
    verify_future_bar_invariance,
)


def _trading_dates(start: str, count: int) -> tuple[str, ...]:
    dt = datetime.strptime(start, "%Y-%m-%d").replace(tzinfo=UTC)
    out: list[str] = []
    while len(out) < count:
        if dt.weekday() < 5:
            out.append(dt.strftime("%Y-%m-%d"))
        dt += timedelta(days=1)
    return tuple(out)


def _make_panel(
    symbols: tuple[str, ...],
    dates: tuple[str, ...],
    *,
    n_bars: int = 16,
    base_price: float = 100.0,
    base_vol: float = 500_000.0,
    daily_range_frac: float = 0.02,
    bar_minutes: int = 5,
) -> BarPanel:
    s_len, d_len = len(symbols), len(dates)
    open_arr = np.full((s_len, d_len, n_bars), base_price, dtype=np.float64)
    high_arr = np.full((s_len, d_len, n_bars), base_price * (1.0 + daily_range_frac / 2.0), dtype=np.float64)
    low_arr = np.full((s_len, d_len, n_bars), base_price * (1.0 - daily_range_frac / 2.0), dtype=np.float64)
    close_arr = np.full((s_len, d_len, n_bars), base_price, dtype=np.float64)
    vol_arr = np.full((s_len, d_len, n_bars), base_vol, dtype=np.float64)
    close_idx = np.full(d_len, n_bars - 1, dtype=np.int64)
    prov = _empty_provenance("synthetic_test", f"{bar_minutes}m", "SYNTHETIC", symbols, dates)
    return BarPanel(open_arr, high_arr, low_arr, close_arr, vol_arr, symbols, dates, close_idx, bar_minutes, prov)


def _inject_impulse(
    panel: BarPanel,
    si: int,
    di: int,
    *,
    b_dec: int = 5,
    start_px: float = 100.0,
    end_px: float = 103.0,
    rvol_mult: float = 3.0,
    post_end_px: float = 108.0,
) -> None:
    prices = np.linspace(start_px, end_px, b_dec + 2)
    for b in range(b_dec + 1):
        panel.open[si, di, b] = prices[b]
        panel.close[si, di, b] = prices[b + 1]
        hi = max(prices[b], prices[b + 1]) + 0.05
        lo = min(prices[b], prices[b + 1]) - 0.05
        panel.high[si, di, b] = hi
        panel.low[si, di, b] = lo
        panel.volume[si, di, b] = 500_000.0 * rvol_mult
    # Post-decision drift from bar b_dec+1 to exit bar.
    n_post = panel.open.shape[2] - (b_dec + 1)
    drift = np.linspace(end_px, post_end_px, n_post + 1)
    for k in range(n_post):
        b = b_dec + 1 + k
        panel.open[si, di, b] = drift[k]
        panel.close[si, di, b] = drift[k + 1]
        panel.high[si, di, b] = max(drift[k], drift[k + 1]) + 0.05
        panel.low[si, di, b] = min(drift[k], drift[k + 1]) - 0.05


def test_future_bar_perturbation_invariance_regression() -> None:
    dates = _trading_dates("2025-01-02", 30)
    syms = ("SPY", "SMH", "XLK", "NVDA", "CRWD", "JPM")
    panel = _make_panel(syms, dates)
    _inject_impulse(panel, 3, 25, end_px=103.5, post_end_px=112.0)
    _inject_impulse(panel, 4, 25, end_px=104.2, post_end_px=95.0)
    cfg = SelectionConfig(decision_bar_idx=5, max_slots=2)
    env = V7RiskEnvelope()
    sel = evaluate_point_in_time_day(panel, 25, [3, 4, 5], cfg, env)
    assert len(sel.selected_legs) == 2
    assert verify_future_bar_invariance(panel, 25, [3, 4, 5], cfg, env) is True


def test_zero_clip_tail_gap_loss_regression() -> None:
    dates = _trading_dates("2025-01-02", 26)
    syms = ("SPY", "NVDA")
    panel = _make_panel(syms, dates, n_bars=12, base_price=100.0)
    # Massive -15% gap down at entry bar (bar 6) continuing flat at $85 to exit bar.
    panel.open[1, 25, 6:] = 100.0
    panel.open[1, 25, 7:] = 85.0
    panel.high[1, 25, 7:] = 85.5
    panel.low[1, 25, 7:] = 84.5
    panel.close[1, 25, 7:] = 85.0

    cand = CandidateScore(1, "NVDA", "SMH", 1, 0.03, 300.0, 300.0, 0.0, 2.0, 0.9, 0.9, 200.0, 5e9, 1e9)
    # Unstopped position: real -15% loss (~-$11.6k) must NEVER be clipped at -400bp (-$3,720).
    leg_nostop = SizedLeg(cand, 0.833, DEFAULT_EQUITY_USD * 0.833, None)
    fill_ns = simulate_leg_bar_by_bar(panel, 25, leg_nostop, entry_bar=6, cost_bps_per_side=3.0)
    assert fill_ns is not None
    assert fill_ns.net_pnl_usd < -10_000.0

    # Gap-through-stop: bar 7 opens at $85 (well below 2% stop at $98) -> fills at $85 (STOP_GAP).
    leg_stop = SizedLeg(cand, 0.833, DEFAULT_EQUITY_USD * 0.833, 200.0)
    fill_st = simulate_leg_bar_by_bar(panel, 25, leg_stop, entry_bar=6, cost_bps_per_side=3.0)
    assert fill_st is not None
    assert fill_st.exit_reason == "STOP_GAP"
    assert math.isclose(fill_st.exit_price, 85.0, abs_tol=1e-9)
    assert fill_st.net_pnl_usd < -10_000.0


def test_point_in_time_meta_mask_and_late_ipo_eligibility() -> None:
    # Span across META cutoff 2022-06-09 (strictly masked before cutoff, allowed on/after with history).
    dates = _trading_dates("2022-05-02", 55)
    pre_idx = dates.index("2022-06-08")
    cutoff_idx = dates.index(META_TICKER_CUTOFF_DATE)
    post_idx = cutoff_idx + 22
    syms = ("SPY", "META", "LATEIPO", "ILLIQ", "MISSOPEN")
    panel = _make_panel(syms, dates, base_price=100.0, base_vol=500_000.0)
    # LATEIPO begins trading ON pre_idx (has a valid open today, 0 prior sessions).
    panel.open[2, :pre_idx, :] = np.nan
    # ILLIQ trades only $100k/day (< $25M ADV threshold).
    panel.volume[3, :, :] = 10.0
    # MISSOPEN missing 09:30 open on cutoff_idx.
    panel.open[4, pre_idx, 0] = np.nan

    cfg = SelectionConfig(decision_bar_idx=5, lookback_sessions=20, min_history_sessions=18)
    env = V7RiskEnvelope()

    res_pre = evaluate_point_in_time_day(panel, pre_idx, [1, 2, 3, 4], cfg, env)
    assert res_pre.audit.meta_masked == 1
    assert res_pre.audit.insufficient_history == 1
    assert res_pre.audit.low_adv == 1
    assert res_pre.audit.missing_open == 1
    assert res_pre.eligible_symbols == ()

    res_post = evaluate_point_in_time_day(panel, post_idx, [1, 2, 3], cfg, env)
    assert res_post.audit.meta_masked == 0
    assert "META" in res_post.eligible_symbols
    assert "LATEIPO" in res_post.eligible_symbols


def test_v7_risk_envelope_and_short_collateral_caps() -> None:
    env = V7RiskEnvelope()
    # 6 extreme-conviction low-vol short candidates in same cluster + tight prior bar vol on one.
    cands = [
        CandidateScore(i, f"S{i}", "SMH", -1, -0.05 + i * 0.001, -300.0, -300.0, 0.0, 3.0, 0.9, -0.9, 60.0, 5e9, 1e9)
        for i in range(4)
    ] + [
        CandidateScore(4, "X1", "XLF", -1, -0.04, -250.0, -250.0, 0.0, 3.0, 0.9, -0.9, 60.0, 5e9, 200_000.0),
        CandidateScore(5, "X2", "XLF", -1, -0.039, -240.0, -240.0, 0.0, 3.0, 0.9, -0.9, 60.0, 5e9, 1e9),
    ]
    cfg = SelectionConfig(decision_bar_idx=5, max_slots=6, stop_atr_mult=1.5, side_mode="BOTH")
    sized, gross, net, open_risk, bp_used = size_v7_basket(cands, cfg, env)

    assert len(sized) <= env.max_concurrent_positions
    smh_shorts = sum(1 for leg in sized if leg.candidate.cluster == "SMH" and leg.candidate.side == -1)
    assert smh_shorts <= env.max_same_direction_per_cluster
    assert gross <= env.max_gross_weight + 1e-9
    assert net <= env.max_net_weight + 1e-9
    assert open_risk <= env.max_aggregate_open_risk_bps + 1e-9
    assert bp_used <= env.dtbp_multiplier + 1e-9
    for leg in sized:
        assert leg.weight <= env.max_position_weight + 1e-9
        assert leg.notional_usd <= env.max_prior_bar_vol_participation * leg.candidate.prior_bar_dv + 1e-6


def test_wide_cohort_beats_narrow_and_controls_on_synthetic_idiosyncratic_panel() -> None:
    dates = _trading_dates("2025-01-02", 45)
    syms = ("SPY", "SMH", "XLF", "XLE", "NVDA", "JPM", "XOM")
    panel = _make_panel(syms, dates, n_bars=16, base_price=100.0, base_vol=800_000.0)
    # Inject strong persistent idiosyncratic winners strictly in WIDE-only symbols (JPM, XOM).
    for di in range(22, 45):
        _inject_impulse(panel, 5, di, b_dec=5, start_px=100.0, end_px=102.5, rvol_mult=3.0, post_end_px=106.0)
        _inject_impulse(panel, 6, di, b_dec=5, start_px=100.0, end_px=97.5, rvol_mult=3.0, post_end_px=94.0)

    res = evaluate_panel_study(
        panel,
        {
            "NARROW": lambda s: s == "NVDA",
            "WIDE": lambda s: s in {"NVDA", "JPM", "XOM"},
        },
        start_date=dates[22],
        end_date=dates[-1],
        decision_bar_idx=5,
        study_name="synth_wide_vs_narrow",
    )
    assert res["futureBarInvariancePass"] is True
    narrow_pnl = res["cohorts"]["NARROW"]["arms"]["PIMM_BI_TOP2_VOLTGT"]["headline"]["meanDailyUsd"]
    wide_pnl = res["cohorts"]["WIDE"]["arms"]["PIMM_BI_TOP2_VOLTGT"]["headline"]["meanDailyUsd"]
    c0_pnl = res["cohorts"]["WIDE"]["controls"]["C0_RANDOM_BI"]["meanDailyUsd"]
    c1_pnl = res["cohorts"]["WIDE"]["controls"]["C1_EQWT_LONG"]["meanDailyUsd"]

    assert narrow_pnl == 0.0
    assert wide_pnl > 1_000.0
    assert wide_pnl > c0_pnl
    assert wide_pnl > c1_pnl
    delta = res["pairedCohortComparisons"]["WIDE_vs_NARROW:PIMM_BI_TOP2_VOLTGT"]
    assert delta["meanDeltaDailyUsd"] > 1_000.0
    assert delta["pPositive"] > 0.99

    # Zero-drift flat noise panel must lose after 3bp/side + regulatory fees.
    flat_panel = _make_panel(syms, dates, n_bars=16, base_price=100.0, base_vol=800_000.0)
    flat_res = evaluate_panel_study(
        flat_panel,
        {"WIDE": lambda s: s in {"NVDA", "JPM", "XOM"}},
        start_date=dates[22],
        end_date=dates[-1],
        decision_bar_idx=5,
        study_name="synth_flat_noise",
    )
    assert flat_res["cohorts"]["WIDE"]["controls"]["C0_RANDOM_BI"]["meanDailyUsd"] < 0.0


def test_latency_delay_and_regulatory_fees_and_cross_validation() -> None:
    dates = _trading_dates("2026-10-01", 26)
    syms = ("SPY", "NVDA")
    panel = _make_panel(syms, dates, n_bars=16, base_price=100.0)
    # Bar 6 opens at $100, bar 7 opens at $102, bar 8 opens at $104, exit at $105.
    panel.open[1, 25, 6] = 100.0
    panel.open[1, 25, 7] = 102.0
    panel.open[1, 25, 8] = 104.0
    panel.open[1, 25, 15] = 105.0
    cand = CandidateScore(1, "NVDA", "SMH", 1, 0.03, 300.0, 300.0, 0.0, 2.0, 0.9, 0.9, 200.0, 5e9, 1e9)
    leg = SizedLeg(cand, 0.5, 50_000.0, None)

    f0 = simulate_leg_bar_by_bar(panel, 25, leg, entry_bar=6, cost_bps_per_side=3.0)
    f1 = simulate_leg_bar_by_bar(panel, 25, leg, entry_bar=7, cost_bps_per_side=3.0)
    f2 = simulate_leg_bar_by_bar(panel, 25, leg, entry_bar=8, cost_bps_per_side=3.0)
    assert f0 is not None and f1 is not None and f2 is not None
    assert (f0.entry_price, f1.entry_price, f2.entry_price) == (100.0, 102.0, 104.0)
    assert f0.net_pnl_usd > f1.net_pnl_usd > f2.net_pnl_usd
    expected_fee = calculate_effective_regulatory_fees(f0.shares, f0.entry_notional, f0.exit_notional, 1, dates[25])
    assert math.isclose(f0.reg_fee_usd, expected_fee, abs_tol=1e-9)

    # Cross-validation reports exact bps difference (10bp shift).
    panel_b = _make_panel(syms, dates, n_bars=16, base_price=100.0)
    panel_b.open[1, 25, 6] = 100.0
    panel_b.open[1, 25, 7] = 102.0
    panel_b.open[1, 25, 8] = 104.0
    panel_b.open[1, 25, 15] = 105.0
    panel_b.open[:, :, :] *= 1.001
    cv = cross_validate_panels(panel_b, panel, start_date=dates[0], end_date=dates[-1])
    assert cv["nOpenPairs"] > 0
    assert math.isclose(cv["openAbsDiffBps"]["p50"], 10.0, abs_tol=0.05)


def test_survivorship_separation_and_shadow_only_determinism() -> None:
    dates = _trading_dates("2025-01-02", 32)
    syms = ("SPY", "SMH", "NVDA", "AMD")
    panel = _make_panel(syms, dates, n_bars=16, base_price=100.0, base_vol=600_000.0)
    for di in range(22, 32):
        _inject_impulse(panel, 2, di, b_dec=5, start_px=100.0, end_px=103.0, rvol_mult=2.5, post_end_px=104.5)

    run1 = evaluate_panel_study(
        panel, {"WIDE": lambda s: s in {"NVDA", "AMD"}}, start_date=dates[22], end_date=dates[-1]
    )
    run2 = evaluate_panel_study(
        panel, {"WIDE": lambda s: s in {"NVDA", "AMD"}}, start_date=dates[22], end_date=dates[-1]
    )
    assert json.dumps(run1, sort_keys=True) == json.dumps(run2, sort_keys=True)

    prov = run1["provenance"]
    assert "unavailable_data" in prov
    assert "survivorship_disclosure" in prov
    assert prov["survivorship_disclosure"]["is_survivorship_free"] is False
    drags = run1["cohorts"]["WIDE"]["survivorshipStress"]["syntheticDelistingDragMeanDailyUsd"]
    assert (
        drags["annual_drag_0.0pct"]
        > drags["annual_drag_0.5pct"]
        > drags["annual_drag_1.0pct"]
        > drags["annual_drag_2.0pct"]
    )

    # Proof formatter requires top-level shadow-only wrapper fields.
    fake_metrics = {
        "verdict": "NO_PROMOTION",
        "authorized_for_execution": False,
        "equityUsd": DEFAULT_EQUITY_USD,
        "devCutoffDate": "2026-12-24",
        "crossValidationYahoo5mVsSip": {},
        "gates": {"survivorship_free_panel": False},
        "panels": {"SYNTH": run1},
    }
    text = format_proof(fake_metrics)
    assert "authorized_for_execution: False" in text
    assert "is_free=False" in text
