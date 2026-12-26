"""Pure-synthetic unit, causality, control, and determinism tests for liquidity_shock_recovery."""

from __future__ import annotations

import gzip
import json
import math
from pathlib import Path

import pytest

from bayn_research.jev.jev_metalabel_calibration import MinuteBar, calculate_effective_regulatory_fees
from bayn_research.jev.liquidity_shock_recovery import (
    DEFAULT_CURRENT_EQUITY_USD,
    REQUIRED_METRICS_KEYS,
    SHADOW_SCHEMA_VERSION,
    LiquidityShockPolicy,
    SessionBarFrame,
    ShockOpportunitySignal,
    build_default_shock_policies,
    detect_shock_opportunities,
    evaluate_hft_5s_quote_shock_panel,
    load_calendar_close_minutes,
    load_sip_1m_split_frames,
    load_sip_5m_dev_frames,
    main,
    replay_whole_session_shock_engine,
    rescore_arm_at_slippage,
    signals_to_shadow_records,
    verify_future_bar_invariance,
)


def _bar(o: float, h: float, lo: float, c: float, v: float = 50_000.0, vw: float | None = None) -> MinuteBar:
    return MinuteBar(open=o, high=h, low=lo, close=c, volume=v, vwap=(c if vw is None else vw))


def _flat_frame(
    date: str = "2025-05-01",
    total_bars: int = 40,
    symbols: tuple[str, ...] = ("AAPL", "AMD", "NVDA", "INTC"),
    price: float = 100.0,
    vol: float = 100_000.0,
    gaps: dict[str, float] | None = None,
    spreads_bps: dict[str, dict[int, float]] | None = None,
) -> SessionBarFrame:
    bars: dict[str, dict[int, MinuteBar]] = {}
    for sym in (*symbols, "QQQ"):
        bars[sym] = {i: _bar(price, price * 1.001, price * 0.999, price, vol, price) for i in range(total_bars)}
    return SessionBarFrame(
        date=date,
        bar_minutes=5,
        total_bars=total_bars,
        symbols=symbols,
        bars=bars,
        open_gaps=dict(gaps or {}),
        spreads_bps=spreads_bps,
        benchmark_symbol="QQQ",
    )


def test_policy_validation_and_shadow_only_enforcement() -> None:
    p1 = LiquidityShockPolicy(arm_id="A", mechanism="sync_airpocket_recovery")
    p2 = LiquidityShockPolicy(arm_id="A", mechanism="sync_airpocket_recovery")
    assert p1.policy_hash() == p2.policy_hash()
    assert len(p1.policy_hash()) == 64

    p3 = LiquidityShockPolicy(arm_id="A", mechanism="forced_flow_vwap_breakout")
    assert p1.policy_hash() != p3.policy_hash()

    with pytest.raises(ValueError, match="shadow_only"):
        LiquidityShockPolicy(arm_id="BAD", mechanism="sync_airpocket_recovery", shadow_only=False)
    with pytest.raises(ValueError, match="arm_id"):
        LiquidityShockPolicy(arm_id="   ", mechanism="sync_airpocket_recovery")
    with pytest.raises(ValueError, match="Unsupported mechanism"):
        LiquidityShockPolicy(arm_id="BAD", mechanism="nonexistent")  # type: ignore[arg-type]
    with pytest.raises(ValueError, match="max_gross_weight"):
        LiquidityShockPolicy(arm_id="BAD", mechanism="sync_airpocket_recovery", max_gross_weight=5.0)
    with pytest.raises(ValueError, match="slot_weight"):
        LiquidityShockPolicy(arm_id="BAD", mechanism="sync_airpocket_recovery", max_gross_weight=1.0, slot_weight=1.5)
    with pytest.raises(ValueError, match="admission_delay_bars"):
        LiquidityShockPolicy(arm_id="BAD", mechanism="sync_airpocket_recovery", admission_delay_bars=0)
    with pytest.raises(ValueError, match="short_collateral_ratio"):
        LiquidityShockPolicy(arm_id="BAD", mechanism="sync_airpocket_recovery", short_collateral_ratio=0.5)
    with pytest.raises(ValueError, match="qqq_shock_threshold"):
        LiquidityShockPolicy(arm_id="BAD", mechanism="sync_airpocket_recovery", qqq_shock_threshold=0.01)

    suite = build_default_shock_policies()
    assert len(suite) == 7
    assert all(p.shadow_only for p in suite)
    assert all(p.equity_usd == DEFAULT_CURRENT_EQUITY_USD for p in suite)


def test_future_bar_invariance_regression_catches_lookahead_and_passes_causal() -> None:
    frame = _flat_frame(total_bars=36, symbols=("AAPL", "NVDA"))
    # Inject a genuine synchronized air-pocket at bar 15
    for idx in (13, 14, 15):
        frame.bars["QQQ"][idx] = _bar(100.0, 100.0, 99.0, 99.2, 200_000.0)
        frame.bars["AAPL"][idx] = _bar(100.0, 100.0, 98.0, 98.3, 350_000.0 if idx == 15 else 150_000.0)
        frame.bars["NVDA"][idx] = _bar(100.0, 100.0, 98.2, 98.5, 300_000.0 if idx == 15 else 140_000.0)

    # All causal policies must pass future-bar perturbation invariance
    for pol in build_default_shock_policies():
        ok, msg = verify_future_bar_invariance(frame, pol, 15)
        assert ok, f"{pol.arm_id} leaked future info: {msg}"

    # Regression: a deliberately leaky detector peeking at bar_index + 1 MUST fail invariance
    def leaky_detector(
        f: SessionBarFrame, bar_index: int, policy: LiquidityShockPolicy
    ) -> list[ShockOpportunitySignal]:
        base = detect_shock_opportunities(f, bar_index, policy)
        fut = f.bars["AAPL"].get(bar_index + 1)
        if fut is not None and fut.close > 120.0:
            return []
        return base

    pol = build_default_shock_policies()[0]
    assert len(detect_shock_opportunities(frame, 15, pol)) >= 1
    leaked_ok, leaked_msg = verify_future_bar_invariance(frame, pol, 15, detector_fn=leaky_detector)
    assert not leaked_ok
    assert "Future-bar perturbation changed signals" in leaked_msg


def test_meta_masking_missing_open_and_early_close_invariants() -> None:
    pol = LiquidityShockPolicy(
        arm_id="AIR",
        mechanism="sync_airpocket_recovery",
        max_concurrent_positions=4,
        slot_weight=0.25,
        hold_bars=3,
    )

    def _inject_flush(f: SessionBarFrame, bar_i: int = 12) -> None:
        for idx in (bar_i - 2, bar_i - 1, bar_i):
            f.bars["QQQ"][idx] = _bar(100.0, 100.0, 99.0, 99.1, 200_000.0)
            f.bars["META"][idx] = _bar(100.0, 100.0, 97.5, 97.8, 400_000.0 if idx == bar_i else 120_000.0)

    # META masked strictly before 2022-06-09
    f_before = _flat_frame(date="2022-06-08", total_bars=30, symbols=("META",))
    _inject_flush(f_before)
    assert detect_shock_opportunities(f_before, 12, pol) == []

    # META admitted on 2022-06-09
    f_on = _flat_frame(date="2022-06-09", total_bars=30, symbols=("META",))
    _inject_flush(f_on)
    sigs = detect_shock_opportunities(f_on, 12, pol)
    assert [s.symbol for s in sigs] == ["META"]

    # Missing bar 0 excluded without backfilling
    f_no_open = _flat_frame(date="2025-05-02", total_bars=30, symbols=("AAPL",))
    del f_no_open.bars["QQQ"][0]
    res_no_open = replay_whole_session_shock_engine([f_no_open], pol)
    assert res_no_open.missingness.missing_benchmark_open_sessions == 1
    assert res_no_open.missingness.sessions_scored == 0

    # Early close (13:00 ET = 210m = 42 5m bars) flattens causally at last bar
    f_early = _flat_frame(date="2025-11-28", total_bars=42, symbols=("AAPL",))
    for idx in (34, 35, 36):
        f_early.bars["QQQ"][idx] = _bar(100.0, 100.0, 99.0, 99.1, 200_000.0)
        f_early.bars["AAPL"][idx] = _bar(100.0, 100.0, 98.0, 98.2, 400_000.0 if idx == 36 else 100_000.0)
    res_early = replay_whole_session_shock_engine([f_early], replace_policy(pol, hold_bars=10))
    assert len(res_early.trades) == 1
    assert res_early.trades[0].exit_bar == 41
    assert res_early.trades[0].exit_reason == "EOD"


def replace_policy(pol: LiquidityShockPolicy, **kwargs: object) -> LiquidityShockPolicy:
    from dataclasses import replace

    return replace(pol, **kwargs)  # type: ignore[arg-type]


def test_non_overlapping_repeated_capacity_and_admission_delay() -> None:
    frame = _flat_frame(date="2025-05-05", total_bars=45, symbols=("AAPL", "NVDA", "AMD", "INTC"))
    # Inject two separated shocks in the same session so 1-slot sequential executes >= 2 non-overlapping trades
    for bar_i in (10, 26):
        for idx in (bar_i - 2, bar_i - 1, bar_i):
            frame.bars["QQQ"][idx] = _bar(100.0, 100.0, 99.0, 99.1, 200_000.0)
            frame.bars["AAPL"][idx] = _bar(100.0, 100.0, 98.0, 98.2, 400_000.0 if idx == bar_i else 100_000.0)
            frame.bars["NVDA"][idx] = _bar(100.0, 100.0, 98.1, 98.3, 350_000.0 if idx == bar_i else 100_000.0)
            frame.bars["AMD"][idx] = _bar(100.0, 100.0, 98.2, 98.4, 350_000.0 if idx == bar_i else 100_000.0)
            frame.bars["INTC"][idx] = _bar(100.0, 100.0, 98.3, 98.5, 350_000.0 if idx == bar_i else 100_000.0)

    pol_1s = LiquidityShockPolicy(
        arm_id="SEQ1",
        mechanism="sync_airpocket_recovery",
        max_concurrent_positions=1,
        slot_weight=1.0,
        max_same_dir_per_cluster=1,
        hold_bars=3,
        cooldown_bars=2,
        admission_delay_bars=1,
    )
    r1 = replay_whole_session_shock_engine([frame], pol_1s, slippage_bps_per_side=0.0)
    assert r1.capacity.peak_concurrent_positions == 1
    assert r1.capacity.total_trades >= 2
    assert r1.capacity.same_symbol_repeat_trades >= 1
    for prev, nxt in zip(r1.trades, r1.trades[1:], strict=False):
        assert nxt.entry_bar > prev.exit_bar

    # Delay=2 shifts entry fill causally by +1 bar
    pol_d2 = replace_policy(pol_1s, admission_delay_bars=2)
    rd2 = replay_whole_session_shock_engine([frame], pol_d2, slippage_bps_per_side=0.0)
    assert rd2.trades[0].entry_bar == r1.trades[0].entry_bar + 1

    # 4-slot policy enforces cluster direction cap=2 on 3 SEMICONDUCTORS names (NVDA, AMD, INTC)
    pol_4s = LiquidityShockPolicy(
        arm_id="FOUR",
        mechanism="sync_airpocket_recovery",
        max_concurrent_positions=4,
        slot_weight=0.25,
        max_same_dir_per_cluster=2,
        hold_bars=3,
    )
    r4 = replay_whole_session_shock_engine([frame], pol_4s, slippage_bps_per_side=0.0)
    assert r4.missingness.cluster_cap_rejections >= 1
    assert r4.capacity.peak_concurrent_positions <= 3  # 1 MEGACAP_TECH + max 2 SEMICONDUCTORS


def test_participation_cap_short_collateral_and_effective_fees() -> None:
    frame = _flat_frame(date="2026-11-10", total_bars=30, symbols=("AAPL",), price=100.0, vol=100.0)
    # Trigger flush at bar 10 with zero prior bar volume -> rejected cleanly
    for idx in (8, 9, 10):
        frame.bars["QQQ"][idx] = _bar(100.0, 100.0, 99.0, 99.1, 100_000.0)
        frame.bars["AAPL"][idx] = _bar(100.0, 100.0, 98.0, 98.2, 0.0 if idx == 10 else 100.0)
    pol = LiquidityShockPolicy(
        arm_id="CAP",
        mechanism="sync_airpocket_recovery",
        max_concurrent_positions=1,
        max_same_dir_per_cluster=1,
        slot_weight=1.0,
        participation_cap=0.05,
        hold_bars=3,
    )
    r_zero = replay_whole_session_shock_engine([frame], pol, slippage_bps_per_side=0.0)
    assert r_zero.capacity.total_trades == 0

    # Small volume bounds shares via participation cap: floor(1000 * 0.05) = 50 shares
    for idx in range(10):
        frame.bars["AAPL"][idx] = _bar(100.0, 100.0, 99.9, 100.0, 200.0)
    frame.bars["AAPL"][10] = _bar(100.0, 100.0, 98.0, 98.2, 1000.0)
    r_cap = replay_whole_session_shock_engine([frame], pol, slippage_bps_per_side=0.0)
    assert len(r_cap.trades) == 1
    assert r_cap.trades[0].shares == 50
    # Verify exact effective-dated regulatory fee reuse (Q4 2026 TAF = 0)
    t = r_cap.trades[0]
    expected_fee = calculate_effective_regulatory_fees(
        t.shares, t.notional_usd, t.shares * t.exit_price, t.direction, "2026-11-10"
    )
    assert math.isclose(t.fee_usd, expected_fee, rel_tol=1e-12, abs_tol=1e-12)
    # 2023 fee schedule differs from Q4 2026
    fee_2023 = calculate_effective_regulatory_fees(
        t.shares, t.notional_usd, t.shares * t.exit_price, t.direction, "2023-05-10"
    )
    assert fee_2023 != expected_fee

    # 150% short collateral rejects oversized short under tight reg_t_bp_multiplier=1.2
    f_short = _flat_frame(date="2026-11-10", total_bars=30, symbols=("AAPL",), price=100.0, vol=100_000.0)
    f_short.bars["QQQ"][12] = _bar(99.5, 99.5, 98.5, 98.8, 200_000.0)
    f_short.bars["AAPL"][12] = _bar(97.0, 97.5, 96.0, 96.2, 300_000.0)
    pol_tight_bp = LiquidityShockPolicy(
        arm_id="SHORT_BP",
        mechanism="forced_flow_vwap_breakout",
        max_concurrent_positions=1,
        max_same_dir_per_cluster=1,
        slot_weight=1.0,
        max_gross_weight=1.0,
        short_collateral_ratio=1.5,
        reg_t_bp_multiplier=1.2,
        hold_bars=None,
    )
    r_bp = replay_whole_session_shock_engine([f_short], pol_tight_bp, slippage_bps_per_side=0.0)
    assert r_bp.capacity.total_trades == 0
    assert r_bp.missingness.collateral_or_gross_rejections >= 1


def test_matched_timed_drift_control_catches_pure_drift_placebo() -> None:
    # Construct a pure upward drift tape where shock trades are LONG into constant drift:
    # always_long matches the signal identically, so delta_vs_best_drift_control_usd <= 0!
    frames: list[SessionBarFrame] = []
    for day_i in range(5):
        f = _flat_frame(date=f"2025-06-0{day_i + 1}", total_bars=30, symbols=("AAPL",), vol=100_000.0)
        # Constant +20bp/bar upward drift after bar 10, with a synthetic dip trigger at bar 10
        for idx in (8, 9, 10):
            f.bars["QQQ"][idx] = _bar(100.0, 100.0, 99.0, 99.2, 200_000.0)
            f.bars["AAPL"][idx] = _bar(100.0, 100.0, 98.0, 98.3, 400_000.0 if idx == 10 else 100_000.0)
        px = 98.5
        for idx in range(11, 30):
            nxt = px * 1.002
            f.bars["AAPL"][idx] = _bar(px, nxt * 1.001, px * 0.999, nxt, 100_000.0)
            px = nxt
        frames.append(f)

    pol = LiquidityShockPolicy(
        arm_id="DRIFT_PLACEBO",
        mechanism="sync_airpocket_recovery",
        max_concurrent_positions=1,
        max_same_dir_per_cluster=1,
        slot_weight=1.0,
        hold_bars=3,
    )
    res = replay_whole_session_shock_engine(frames, pol, slippage_bps_per_side=2.0)
    assert res.mean_daily_usd > 0.0
    assert res.best_drift_control_name == "always_long"
    assert abs(res.delta_vs_best_drift_control_usd) < 1e-6


def test_injected_airpocket_and_forced_flow_beat_controls_and_gap_filter_works() -> None:
    # 1) Non-gap air-pocket rebounds sharply -> beats short & shifted clock; gap crash excluded
    f_ok = _flat_frame(date="2025-07-01", total_bars=30, symbols=("AAPL",), gaps={"AAPL": -0.005})
    f_gap = _flat_frame(date="2025-07-02", total_bars=30, symbols=("AAPL",), gaps={"AAPL": -0.05})
    for f in (f_ok, f_gap):
        for idx in (8, 9, 10):
            f.bars["QQQ"][idx] = _bar(100.0, 100.0, 99.0, 99.2, 200_000.0)
            f.bars["AAPL"][idx] = _bar(100.0, 100.0, 98.0, 98.2, 400_000.0 if idx == 10 else 100_000.0)
        f.bars["AAPL"][11] = _bar(98.2, 99.5, 98.1, 99.3, 100_000.0)
        f.bars["AAPL"][12] = _bar(99.3, 100.4, 99.2, 100.2, 100_000.0)
        f.bars["AAPL"][13] = _bar(100.2, 101.0, 100.0, 100.8, 100_000.0)
        f.bars["AAPL"][14] = _bar(100.8, 101.0, 100.5, 100.8, 100_000.0)

    pol_air = LiquidityShockPolicy(
        arm_id="AIR",
        mechanism="sync_airpocket_recovery",
        max_concurrent_positions=1,
        max_same_dir_per_cluster=1,
        slot_weight=1.0,
        hold_bars=3,
        max_abs_open_gap=0.02,
    )
    res_air = replay_whole_session_shock_engine([f_ok, f_gap], pol_air, slippage_bps_per_side=2.0)
    res_air_5bp = replay_whole_session_shock_engine([f_ok, f_gap], pol_air, slippage_bps_per_side=5.0)
    assert math.isclose(rescore_arm_at_slippage(res_air, 5.0), res_air_5bp.mean_daily_usd, rel_tol=1e-9, abs_tol=1e-9)
    assert res_air.capacity.total_trades == 1
    assert res_air.trades[0].session_date == "2025-07-01"
    assert res_air.trades[0].net_pnl_usd > 0.0
    assert res_air.controls["always_short"].delta_daily_usd > 0.0
    assert res_air.controls["shifted_clock"].delta_daily_usd > 0.0

    # 2) Two-sided forced-flow VWAP breakout (short side) beats always_long decisively
    f_flow = _flat_frame(date="2025-07-03", total_bars=30, symbols=("AAPL",))
    for idx in range(12, 30):
        f_flow.bars["QQQ"][idx] = _bar(99.0, 99.0, 98.5, 98.8, 200_000.0)
    f_flow.bars["AAPL"][12] = _bar(97.0, 97.5, 96.0, 96.2, 300_000.0)
    for idx in range(13, 30):
        px = 96.0 - (idx - 13) * 0.25
        f_flow.bars["AAPL"][idx] = _bar(px, px + 0.1, px - 0.2, px - 0.15, 100_000.0)
    pol_flow = LiquidityShockPolicy(
        arm_id="FLOW",
        mechanism="forced_flow_vwap_breakout",
        max_concurrent_positions=1,
        max_same_dir_per_cluster=1,
        slot_weight=1.0,
        hold_bars=None,
    )
    res_flow = replay_whole_session_shock_engine([f_flow], pol_flow, slippage_bps_per_side=2.0)
    assert res_flow.capacity.total_trades == 1
    assert res_flow.trades[0].direction == -1
    assert res_flow.trades[0].net_pnl_usd > 0.0
    assert res_flow.controls["always_long"].delta_daily_usd > 0.0


def test_observed_spread_execution_and_hft_5s_quote_crossing(tmp_path: Path) -> None:
    spreads = {"AAPL": {i: 4.0 for i in range(30)}}
    spreads["AAPL"][10] = 8.0
    frame = _flat_frame(date="2026-11-18", total_bars=30, symbols=("AAPL",), spreads_bps=spreads)
    for idx in (8, 9, 10):
        frame.bars["QQQ"][idx] = _bar(100.0, 100.0, 99.0, 99.2, 200_000.0)
        frame.bars["AAPL"][idx] = _bar(100.0, 100.0, 98.0, 98.2, 400_000.0 if idx == 10 else 100_000.0)

    # Wide spread filter rejects bar 10 (spread 8bp > max 5bp)
    pol_tight = LiquidityShockPolicy(
        arm_id="SP_TIGHT",
        mechanism="sync_airpocket_recovery",
        max_concurrent_positions=1,
        max_same_dir_per_cluster=1,
        slot_weight=1.0,
        hold_bars=3,
        max_entry_spread_bps=5.0,
    )
    r_rej = replay_whole_session_shock_engine([frame], pol_tight, use_observed_spreads=True)
    assert r_rej.capacity.total_trades == 0

    # Allowing 10bp charges exact observed half-spreads (4bp entry + 4bp exit => 4bp RT)
    pol_ok = replace_policy(pol_tight, max_entry_spread_bps=10.0)
    r_ok = replay_whole_session_shock_engine([frame], pol_ok, use_observed_spreads=True)
    assert len(r_ok.trades) == 1
    expected_sp_cost = r_ok.trades[0].notional_usd * (0.5 * (4.0 + 4.0) / 10_000.0) + r_ok.trades[0].fee_usd
    assert math.isclose(r_ok.trades[0].cost_usd, expected_sp_cost, rel_tol=1e-9, abs_tol=1e-9)

    # Synthetic HFT 5s quote/trade mini-vault including a crossed quote dropped fail-closed
    hft_dir = tmp_path / "hft"
    hft_dir.mkdir()
    q_file = hft_dir / "hft_5s_quotes_ofi_20261111_20261218.tsv.gz"
    t_file = hft_dir / "hft_5s_trades_20261111_20261218.tsv.gz"
    with gzip.open(q_file, "wt", encoding="ascii") as qf, gzip.open(t_file, "wt", encoding="ascii") as tf:
        qf.write(
            "symbol\tbucket_5s_utc\tquote_count\tfirst_bid\tfirst_ask\tlast_bid\tlast_ask\t"
            "last_bid_sz\tlast_ask_sz\tavg_bid_sz\tavg_ask_sz\tmin_spread_bps\tmed_spread_bps\t"
            "p95_spread_bps\tcks_ofi_5s\n"
        )
        tf.write(
            "symbol\tbucket_5s_utc\ttrade_count\topen_px\thigh_px\tlow_px\tclose_px\tvolume\t"
            "vwap\tmax_trade_sz\tuptick_vol\tdowntick_vol\n"
        )
        # Emit 1 crossed quote + 200 valid 5s buckets in EST (14:30 UTC = 09:30 ET)
        qf.write("NVDA\t2026-11-18T14:30:00Z\t1\t100.05\t100.00\t100.05\t100.00\t100\t100\t100\t100\t0\t0\t0\t0\n")
        for b in range(1, 500):
            sec_total = 14 * 3600 + 30 * 60 + b * 5
            hh, rem = divmod(sec_total, 3600)
            mm, ss = divmod(rem, 60)
            ts = f"2026-11-18T{hh:02d}:{mm:02d}:{ss:02d}Z"
            mid = 100.0
            sp = 0.02
            vol = 100.0
            if 100 <= b <= 112:
                mid = 100.0 - (b - 100) * 0.05
                sp = 0.12 if b < 112 else 0.04
                vol = 500.0
            elif b > 112:
                mid = 99.4 + min(1.0, (b - 112) * 0.02)
            qf.write(
                f"NVDA\t{ts}\t5\t{mid - sp / 2:.4f}\t{mid + sp / 2:.4f}\t"
                f"{mid - sp / 2:.4f}\t{mid + sp / 2:.4f}\t200\t200\t200\t200\t2\t2\t2\t0\n"
            )
            tf.write(f"NVDA\t{ts}\t5\t{mid:.4f}\t{mid:.4f}\t{mid:.4f}\t{mid:.4f}\t{vol:.0f}\t{mid:.4f}\t100\t50\t50\n")

    hft_res = evaluate_hft_5s_quote_shock_panel(hft_dir, delay_buckets=2)
    assert hft_res["quoteDates"] == 1
    assert hft_res["crossedQuotesDropped"] == 1
    assert hft_res["missingQuoteDatePresent"] is False
    assert "SP_STRESS_1M_H5M_FADE" in hft_res["arms"]


def test_shadow_record_export_and_cli_byte_determinism(tmp_path: Path) -> None:
    pol = LiquidityShockPolicy(arm_id="EXP", mechanism="sync_airpocket_recovery")
    frame = _flat_frame(date="2025-07-01", total_bars=30, symbols=("AAPL",))
    for idx in (8, 9, 10):
        frame.bars["QQQ"][idx] = _bar(100.0, 100.0, 99.0, 99.2, 200_000.0)
        frame.bars["AAPL"][idx] = _bar(100.0, 100.0, 98.0, 98.2, 400_000.0 if idx == 10 else 100_000.0)
    sigs = detect_shock_opportunities(frame, 10, pol)
    recs = signals_to_shadow_records(sigs, pol)
    assert len(recs) == 1
    assert recs[0]["schemaVersion"] == SHADOW_SCHEMA_VERSION
    assert recs[0]["shadowOnly"] is True
    assert recs[0]["authorizedForExecution"] is False
    assert recs[0]["policyHash"] == pol.policy_hash()

    # Build minimal synthetic compound + hft vaults and verify calendar loaders & CLI byte determinism
    bundle = tmp_path / "compound"
    hft = tmp_path / "hft"
    (bundle / "sip-multiyear").mkdir(parents=True)
    (bundle / "live-ch").mkdir(parents=True)
    hft.mkdir(parents=True)

    cal_list = [{"date": "2023-05-01", "open": "09:30", "close": "16:00"}]
    cal_wrap = {
        "response": [
            {"date": "2025-05-01", "open": "09:30", "close": "16:00"},
            {"date": "2026-05-01", "open": "09:30", "close": "16:00"},
        ]
    }
    cal1623 = bundle / "sip-multiyear/calendar_2016_2023.json"
    cal2426 = bundle / "sip-multiyear/calendar_2024_2026.json"
    cal1623.write_text(json.dumps(cal_list), encoding="utf-8")
    cal2426.write_text(json.dumps(cal_wrap), encoding="utf-8")
    assert load_calendar_close_minutes(cal1623)["2023-05-01"] == 390
    assert load_calendar_close_minutes(cal2426)["2025-05-01"] == 390

    # Write 5m SIP with trailing non-gzip bytes (verifies zlib first-member reader!)
    sip5_path = bundle / "sip-multiyear/alpaca_sip_5m_rth_exact62_20160104_20231229.tsv.gz"
    rows5 = ["symbol\tt\to\th\tl\tc\tv\tn\tvw\n"]
    for sym in ("AAPL", "QQQ"):
        for bi in range(25):
            mm_tot = 13 * 60 + 30 + bi * 5
            hh, mm = divmod(mm_tot, 60)
            rows5.append(f"{sym}\t2023-05-01T{hh:02d}:{mm:02d}:00Z\t100\t100.2\t99.8\t100\t50000\t50\t100\n")
    sip5_path.write_bytes(gzip.compress("".join(rows5).encode("ascii")) + b"qbTRAILING_GARBAGE")
    f5 = load_sip_5m_dev_frames(sip5_path, cal1623)
    assert len(f5) == 1

    # Write headerless 8-col 1m SIP splitting 2025 vs 2026
    sip1_path = bundle / "sip-multiyear/alpaca_sip_1m_rth_bayn21_20240102_20261125.tsv.gz"
    rows1 = []
    for d in ("2025-05-01", "2026-05-01"):
        for sym in ("AAPL", "QQQ"):
            for m in range(60):
                mm_tot = 13 * 60 + 30 + m
                hh, mm = divmod(mm_tot, 60)
                rows1.append(f"{sym}\t{d}T{hh:02d}:{mm:02d}:00Z\t100\t100.2\t99.8\t100\t10000\t100\n")
    with gzip.open(sip1_path, "wt", encoding="ascii") as fh:
        fh.writelines(rows1)
    d2425, c2026 = load_sip_1m_split_frames(sip1_path, cal2426)
    assert len(d2425) == 1 and d2425[0].date == "2025-05-01"
    assert len(c2026) == 1 and c2026[0].date == "2026-05-01"

    # Write minimal IEX 1m + spreads + HFT 5s files
    iex_path = bundle / "live-ch/iex_1m_bars_20260824_20261218.tsv.gz"
    with gzip.open(iex_path, "wt", encoding="ascii") as fh:
        fh.write(
            "universe_id\tfeed\tmarket_session\tsymbol\tts_utc\topen\thigh\tlow\tclose\tvolume\tvwap\ttrade_count\n"
        )
        for sym in ("AAPL", "QQQ"):
            for m in range(40):
                mm_tot = 13 * 60 + 30 + m
                hh, mm = divmod(mm_tot, 60)
                fh.write(
                    f"torghut-core-equity-v3\tiex\tregular\t{sym}\t2026-09-01T{hh:02d}:{mm:02d}:00Z\t"
                    "100\t100.1\t99.9\t100\t10000\t100\t10\n"
                )
    sp_path = bundle / "sip-multiyear/quotes_1m_spreads_20260824_20261125.tsv.gz"
    with gzip.open(sp_path, "wt", encoding="ascii") as fh:
        fh.write(
            "symbol\tminute_utc\tquote_count\tfirst_bid\tfirst_ask\tlast_bid\tlast_ask\tmedian_spread_bps\tp75_spread_bps\n"
        )
        fh.write("AAPL\t2026-09-01T13:30:00Z\t10\t99.98\t100.02\t99.98\t100.02\t4.0\t5.0\n")

    with gzip.open(hft / "hft_5s_quotes_ofi_20261111_20261218.tsv.gz", "wt", encoding="ascii") as fh:
        fh.write(
            "symbol\tbucket_5s_utc\tquote_count\tfirst_bid\tfirst_ask\tlast_bid\tlast_ask\t"
            "last_bid_sz\tlast_ask_sz\tavg_bid_sz\tavg_ask_sz\tmin_spread_bps\tmed_spread_bps\t"
            "p95_spread_bps\tcks_ofi_5s\n"
        )
    with gzip.open(hft / "hft_5s_trades_20261111_20261218.tsv.gz", "wt", encoding="ascii") as fh:
        fh.write(
            "symbol\tbucket_5s_utc\ttrade_count\topen_px\thigh_px\tlow_px\tclose_px\tvolume\t"
            "vwap\tmax_trade_sz\tuptick_vol\tdowntick_vol\n"
        )

    p1, m1 = tmp_path / "proof1.txt", tmp_path / "metrics1.json"
    p2, m2 = tmp_path / "proof2.txt", tmp_path / "metrics2.json"
    args_common = [
        "--bundle-dir",
        str(bundle),
        "--hft-dir",
        str(hft),
        "--skip-manifest-verify",
        "--commit-sha",
        "deadbeef",
    ]
    assert main([*args_common, "--proof-out", str(p1), "--metrics-out", str(m1)]) == 0
    assert main([*args_common, "--proof-out", str(p2), "--metrics-out", str(m2)]) == 0
    assert p1.read_bytes() == p2.read_bytes()
    assert m1.read_bytes() == m2.read_bytes()

    parsed = json.loads(m1.read_text(encoding="utf-8"))
    assert REQUIRED_METRICS_KEYS.issubset(parsed.keys())
    assert parsed["shadowOnly"] is True
    assert parsed["authorizedForExecution"] is False
    assert all(v == "PASS" for v in parsed["causalityAudit"].values())
