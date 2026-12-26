"""Unit and causality regression tests for post_decision_payoff_capture."""

from __future__ import annotations

from dataclasses import replace

import pytest

from bayn_research.jev.jev_metalabel_calibration import (
    JevProposalRecord,
    MinuteBar,
    calculate_effective_regulatory_fees,
)
from bayn_research.jev.passive_entry_queue import (
    IncompleteExitError,
    PassiveEntryConfig,
    PortfolioEnvelopeConfig,
    QuoteBar,
    TradeBar,
    _session_open_epoch_ms,
    compute_arrival_bucket_ms,
    replay_passive_queue_portfolio,
    simulate_entry_execution,
)
from bayn_research.jev.post_decision_payoff_capture import (
    ExitCaptureSpec,
    PayoffCandidate,
    _evaluate_payoff_verdict,
    build_walk_forward_cond_decisions,
    make_conservative_envelope,
    make_high_risk_envelope,
    replay_payoff_capture_portfolio,
    simulate_ioc_with_quote_recovery,
    simulate_payoff_exit,
)

TEST_DATE = "2026-11-16"


def _make_proposal(
    *,
    proposal_id: str = "p1",
    session_date: str = TEST_DATE,
    symbol: str = "NVDA",
    cluster: str = "semi",
    direction: int = 1,
    decision_minute: float = 30.0,
    entry_minute: int = 31,
    entry_proxy_usd: float = 100.0,
    stop_price_usd: float = 99.0,
    target_price_usd: float = 101.0,
    setup_noul: float = 0.75,
    stop_noul: float = 0.80,
    prior_bar_volume: float = 50_000.0,
) -> JevProposalRecord:
    stop_bps = abs(entry_proxy_usd - stop_price_usd) / entry_proxy_usd * 10_000.0
    target_bps = abs(target_price_usd - entry_proxy_usd) / entry_proxy_usd * 10_000.0
    raw_rr = target_bps / stop_bps if stop_bps > 0 else 1.0
    return JevProposalRecord(
        proposal_id=proposal_id,
        session_date=session_date,
        decision_minute=decision_minute,
        entry_minute=entry_minute,
        symbol=symbol,
        cluster=cluster,
        direction=direction,
        setup="SUPPORT_RECOVERY" if direction == 1 else "RESISTANCE_REJECTION",
        model_version="jev-1.14.0",
        entry_proxy_usd=entry_proxy_usd,
        stop_price_usd=stop_price_usd,
        target_price_usd=target_price_usd,
        stop_bps=stop_bps,
        target_bps=target_bps,
        raw_rr=raw_rr,
        spread_bps=2.0,
        setup_noul=setup_noul,
        stop_noul=stop_noul,
        target_obstructed_noul=0.25,
        p_min2=min(setup_noul, stop_noul),
        prior_bar_volume=prior_bar_volume,
        dir_gap_bps=0.0,
        qqq_align_bps=10.0,
        pm_align_bps=0.0,
        pm_range_bps=50.0,
        pm_volume=10_000.0,
        pm_break=False,
        passes_v53_structural=True,
        joint_confirm_sum=setup_noul + stop_noul,
        stop_above_half=stop_noul > 0.50,
        composite_rank=1.0,
        modeled_rr=raw_rr,
        stop_beyond_structure=None,
        stop_touched_since_structure=None,
        deterministic_target_obstruction=None,
    )


def _qb(ms: int, bid: float, ask: float, bsz: int = 500, asz: int = 500) -> QuoteBar:
    mid = 0.5 * (bid + ask)
    sp = (ask - bid) / mid * 10_000.0 if mid > 0 else 9999.0
    return QuoteBar(
        bucket_start_ms=ms,
        first_bid=bid,
        first_ask=ask,
        last_bid=bid,
        last_ask=ask,
        last_bid_size=bsz,
        last_ask_size=asz,
        med_spread_bps=sp,
        cks_ofi=0,
    )


def _tb(ms: int, px: float, low: float | None = None, high: float | None = None, vol: int = 1_000) -> TradeBar:
    return TradeBar(
        bucket_start_ms=ms,
        open_px=px,
        high_px=px if high is None else high,
        low_px=px if low is None else low,
        close_px=px,
        volume=vol,
        vwap=px,
        uptick_vol=vol // 2,
        downtick_vol=vol // 2,
    )


def _flat_bars(
    start_m: int = 0,
    end_m: int = 389,
    px: float = 100.0,
    vol: float = 10_000.0,
) -> dict[int, MinuteBar]:
    return {
        m: MinuteBar(open=px, high=px + 0.1, low=px - 0.1, close=px, volume=vol, vwap=px)
        for m in range(start_m, end_m + 1)
    }


def test_envelope_limits_match_spec() -> None:
    eq = 93_005.28
    env_a = make_conservative_envelope(eq)
    assert env_a.limits() == pytest.approx((eq * 1.8, eq * 1.0, 36_000.0, 400.0, 70.0, None))
    assert env_a.borrow_bps_per_short_entry == 1.0
    assert env_a.request_cost_usd == 0.001

    env_b = make_high_risk_envelope(eq)
    assert env_b.limits() == pytest.approx((eq * 2.5, eq * 1.667, 139_507.92, 375.0, 250.0, 4.0))
    assert env_b.borrow_bps_per_short_entry == 1.0
    assert env_b.request_cost_usd == 0.001


def test_quote_recovery_before_after_regression_and_stop_abort() -> None:
    open_ms = _session_open_epoch_ms(TEST_DATE)
    ev_ms = open_ms + 30 * 60_000 + 1_000
    arr_ms = compute_arrival_bucket_ms(ev_ms, latency_ms=0, bucket_ms=5_000)
    cfg = PassiveEntryConfig(mode="IOC_MULTISLICE_12B", max_spread_bps=15.0)

    # Bucket 0 has a wide 25bp spread; bucket 1 recovers to 3bp spread with displayed size.
    quotes = {
        arr_ms: _qb(arr_ms, 99.875, 100.125, bsz=500, asz=500),
        arr_ms + 5_000: _qb(arr_ms + 5_000, 99.985, 100.015, bsz=500, asz=500),
    }
    trades = {
        arr_ms: _tb(arr_ms, 100.0),
        arr_ms + 5_000: _tb(arr_ms + 5_000, 100.0),
    }

    old_fill = simulate_entry_execution(1, 100, 99.0, arr_ms, quotes, trades, cfg)
    assert old_fill.filled_shares == 0
    assert old_fill.arrival_rejected_reason == "ARRIVAL_SPREAD_EXCEEDS_CAP"

    rec = simulate_ioc_with_quote_recovery(1, 100, 99.0, arr_ms, quotes, trades, cfg)
    assert rec.arrival_was_wide_or_missing is True
    assert rec.quote_recovered is True
    assert rec.fill.filled_shares == 100
    assert rec.fill.avg_fill_price == pytest.approx(100.015)

    # Stop breach inside bucket 1 before any fill must cancel with 0 shares.
    quotes_stop = {
        arr_ms: _qb(arr_ms, 99.875, 100.125, bsz=500, asz=500),
        arr_ms + 5_000: _qb(arr_ms + 5_000, 98.90, 98.92, bsz=500, asz=500),
        arr_ms + 10_000: _qb(arr_ms + 10_000, 99.985, 100.015, bsz=500, asz=500),
    }
    rec_stop = simulate_ioc_with_quote_recovery(1, 100, 99.0, arr_ms, quotes_stop, trades, cfg)
    assert rec_stop.fill.filled_shares == 0
    assert rec_stop.fill.stop_invalidated_while_waiting is True
    assert rec_stop.fill.arrival_rejected_reason == "STOP_BREACHED_WAITING_QUOTE"
    assert rec_stop.fill.working_end_ms == arr_ms + 10_000


def test_wtq_portfolio_reservation_causality() -> None:
    open_ms = _session_open_epoch_ms(TEST_DATE)
    ev1 = open_ms + 30 * 60_000 + 1_000
    arr1 = compute_arrival_bucket_ms(ev1, latency_ms=0, bucket_ms=5_000)
    # Second competing proposal decides while first order is still waiting inside its 60s window.
    ev2 = arr1 + 6_000
    arr2 = compute_arrival_bucket_ms(ev2, latency_ms=0, bucket_ms=5_000)

    p1 = _make_proposal(proposal_id="first", symbol="NVDA", cluster="semi")
    p2 = _make_proposal(proposal_id="second", symbol="AAPL", cluster="tech")
    spec = ExitCaptureSpec(mode="fixed_target", target_extension_multiplier=1.5, use_breadth_flip_exit=False)
    cands = {TEST_DATE: [PayoffCandidate(ev1, p1, 1.0, spec), PayoffCandidate(ev2, p2, 1.0, spec)]}

    # Case A: first order recovers and fills at arr1 + 10s.
    q_fill = {
        ("NVDA", TEST_DATE): {
            arr1: _qb(arr1, 99.80, 100.20, 500, 500),
            arr1 + 10_000: _qb(arr1 + 10_000, 99.99, 100.01, 500, 500),
        },
        ("AAPL", TEST_DATE): {
            arr2: _qb(arr2, 99.99, 100.01, 500, 500),
        },
    }
    # Case B: first order never recovers (all subsequent buckets stay wide).
    q_miss = {
        ("NVDA", TEST_DATE): {
            arr1: _qb(arr1, 99.80, 100.20, 500, 500),
        },
        ("AAPL", TEST_DATE): {
            arr2: _qb(arr2, 99.99, 100.01, 500, 500),
        },
    }
    bars = {("NVDA", TEST_DATE): _flat_bars(), ("AAPL", TEST_DATE): _flat_bars()}
    env_1 = replace(make_conservative_envelope(), max_concurrent_positions=1, request_cost_usd=0.0)
    cfg = PassiveEntryConfig(mode="IOC_MULTISLICE_12B", max_spread_bps=15.0)

    s_fill = replay_payoff_capture_portfolio(
        "fill", [TEST_DATE], cands, q_fill, {}, bars, {TEST_DATE: 390}, None, cfg, env_1, wait_for_tight_quote=True
    )
    s_miss = replay_payoff_capture_portfolio(
        "miss", [TEST_DATE], cands, q_miss, {}, bars, {TEST_DATE: 390}, None, cfg, env_1, wait_for_tight_quote=True
    )
    assert "NVDA" in s_fill.symbol_breakdown
    assert "NVDA" not in s_miss.symbol_breakdown
    # Competing AAPL MUST be blocked in BOTH cases by NVDA's working reservation.
    assert "AAPL" not in s_fill.symbol_breakdown
    assert "AAPL" not in s_miss.symbol_breakdown


def test_exact_parity_with_passive_entry_queue() -> None:
    open_ms = _session_open_epoch_ms(TEST_DATE)
    ev_ms = open_ms + 30 * 60_000 + 1_000
    arr_ms = compute_arrival_bucket_ms(ev_ms, latency_ms=0, bucket_ms=5_000)
    p = _make_proposal(entry_proxy_usd=100.0, stop_price_usd=99.0, target_price_usd=101.0)
    bars = {("NVDA", TEST_DATE): _flat_bars()}
    quotes = {
        ("NVDA", TEST_DATE): {
            arr_ms: _qb(arr_ms, 99.99, 100.01, 200, 200),
            arr_ms + 5_000: _qb(arr_ms + 5_000, 99.99, 100.01, 200, 200),
        }
    }
    cfg = PassiveEntryConfig(mode="IOC_MULTISLICE_12B")

    class _Adapter(PortfolioEnvelopeConfig):
        def limits(self) -> tuple[float, float, float, float, float, float | None]:
            return make_high_risk_envelope().limits()

    peq_s = replay_passive_queue_portfolio(
        "peq",
        [TEST_DATE],
        {TEST_DATE: [(ev_ms, p, 0.8)]},
        quotes,
        {},
        bars,
        {TEST_DATE: 390},
        None,
        cfg,
        _Adapter(),
    )
    spec = ExitCaptureSpec(mode="fixed_target", target_extension_multiplier=1.5, use_breadth_flip_exit=True)
    ppc_s = replay_payoff_capture_portfolio(
        "ppc",
        [TEST_DATE],
        {TEST_DATE: [PayoffCandidate(ev_ms, p, 0.8, spec)]},
        quotes,
        {},
        bars,
        {TEST_DATE: 390},
        None,
        cfg,
        replace(make_high_risk_envelope(), borrow_bps_per_short_entry=0.0, request_cost_usd=0.0),
        wait_for_tight_quote=False,
    )
    assert ppc_s.total_net_pnl_usd == pytest.approx(peq_s.total_net_pnl_usd, abs=1e-4)
    assert ppc_s.n_trades == peq_s.n_trades


def test_borrow_and_request_cost_accounting() -> None:
    open_ms = _session_open_epoch_ms(TEST_DATE)
    ev_ms = open_ms + 30 * 60_000 + 1_000
    arr_ms = compute_arrival_bucket_ms(ev_ms, latency_ms=0, bucket_ms=5_000)
    idle_date = "2026-11-27"
    p_short = _make_proposal(direction=-1, entry_proxy_usd=100.0, stop_price_usd=101.0, target_price_usd=99.0)
    p_long = _make_proposal(direction=1, entry_proxy_usd=100.0, stop_price_usd=99.0, target_price_usd=101.0)
    quotes = {
        ("NVDA", TEST_DATE): {arr_ms: _qb(arr_ms, 99.99, 100.01, 500, 500)},
    }
    bars = {("NVDA", TEST_DATE): _flat_bars(px=100.0)}
    env = make_conservative_envelope(borrow_bps_per_short_entry=1.0, request_cost_usd=0.001)
    cfg = PassiveEntryConfig(mode="IOC_MULTISLICE_12B", exit_slip_bps=0.0)
    spec = ExitCaptureSpec(mode="fixed_target", target_extension_multiplier=1.5, use_breadth_flip_exit=False)
    reqs = {TEST_DATE: 100, idle_date: 50}

    s_short = replay_payoff_capture_portfolio(
        "s",
        [TEST_DATE, idle_date],
        {TEST_DATE: [PayoffCandidate(ev_ms, p_short, 1.0, spec)]},
        quotes,
        {},
        bars,
        {TEST_DATE: 390, idle_date: 390},
        None,
        cfg,
        env,
        request_counts_by_date=reqs,
    )
    s_long = replay_payoff_capture_portfolio(
        "l",
        [TEST_DATE, idle_date],
        {TEST_DATE: [PayoffCandidate(ev_ms, p_long, 1.0, spec)]},
        quotes,
        {},
        bars,
        {TEST_DATE: 390, idle_date: 390},
        None,
        cfg,
        env,
        request_counts_by_date=reqs,
    )
    assert s_short.total_borrow_usd > 0.0
    assert s_long.total_borrow_usd == 0.0
    assert s_short.total_request_cost_usd == pytest.approx(0.15)
    assert s_short.daily_pnls[1] == pytest.approx(-0.05)  # idle day still incurs request cost
    # Verify Q4 2026 fee helper matches exact short round-trip fee
    expected_fee = calculate_effective_regulatory_fees(360, 360 * 99.99, 360 * 100.0, -1, TEST_DATE)
    assert s_short.total_fees_usd == pytest.approx(expected_fee, abs=0.02)


def test_exit_modes_runner_partial_and_missing_bars() -> None:
    open_ms = _session_open_epoch_ms(TEST_DATE)
    p = _make_proposal(entry_proxy_usd=100.0, stop_price_usd=99.0, target_price_usd=101.0)
    env = make_conservative_envelope()
    # Price shoots through 1.5x target (101.50) at m=32 and rallies to 105.00 by flatten (m=385).
    bars = _flat_bars(px=100.0)
    bars[32] = MinuteBar(open=101.0, high=102.0, low=100.9, close=101.8, volume=10_000.0, vwap=101.5)
    for m in range(33, 386):
        bars[m] = MinuteBar(open=105.0, high=105.1, low=104.9, close=105.0, volume=10_000.0, vwap=105.0)

    fix_legs = simulate_payoff_exit(
        p,
        100.0,
        open_ms + 31 * 60_000,
        bars,
        TEST_DATE,
        390,
        env,
        0.0,
        None,
        ExitCaptureSpec(mode="fixed_target", target_extension_multiplier=1.5, use_breadth_flip_exit=False),
        position_shares=100,
    )
    assert len(fix_legs) == 1
    assert fix_legs[0].exit_reason == "TARGET"
    assert fix_legs[0].exit_price == pytest.approx(101.50)

    run_legs = simulate_payoff_exit(
        p,
        100.0,
        open_ms + 31 * 60_000,
        bars,
        TEST_DATE,
        390,
        env,
        0.0,
        None,
        ExitCaptureSpec(mode="runner_no_tp", use_breadth_flip_exit=False),
        position_shares=100,
    )
    assert len(run_legs) == 1
    assert run_legs[0].exit_reason == "TIME"
    assert run_legs[0].exit_price == pytest.approx(105.00)

    part_legs = simulate_payoff_exit(
        p,
        100.0,
        open_ms + 31 * 60_000,
        bars,
        TEST_DATE,
        390,
        env,
        0.0,
        None,
        ExitCaptureSpec(
            mode="partial_tp_runner",
            target_extension_multiplier=1.5,
            partial_frac=0.5,
            lock_r=0.0,
            trail_r=1.0,
            use_breadth_flip_exit=False,
        ),
        position_shares=100,
    )
    assert len(part_legs) == 2
    assert part_legs[0].shares == 50 and part_legs[0].exit_reason == "PARTIAL_TP"
    assert part_legs[1].shares == 50 and part_legs[1].exit_price == pytest.approx(105.00)

    # Causal check: intrabar spike high on m=32 followed by drop on m=33 MUST NOT apply trail stop on m=32 itself.
    bars_spike = _flat_bars(px=100.0)
    bars_spike[32] = MinuteBar(open=101.0, high=102.0, low=99.5, close=101.8, volume=10_000.0, vwap=101.0)
    bars_spike[33] = MinuteBar(open=101.0, high=101.1, low=100.5, close=100.6, volume=10_000.0, vwap=100.8)
    trail_legs = simulate_payoff_exit(
        p,
        100.0,
        open_ms + 31 * 60_000,
        bars_spike,
        TEST_DATE,
        390,
        env,
        0.0,
        None,
        ExitCaptureSpec(
            mode="post_tp_trail", target_extension_multiplier=1.5, lock_r=0.0, trail_r=1.0, use_breadth_flip_exit=False
        ),
        position_shares=100,
    )
    # peak_fav_px updated strictly from close=101.8 -> trail_stop = 100.8, hit on m=33 (NOT m=32).
    assert trail_legs[0].exit_reason == "TRAIL_STOP"
    assert trail_legs[0].exit_price == pytest.approx(100.8)

    with pytest.raises(IncompleteExitError):
        simulate_payoff_exit(
            p,
            100.0,
            open_ms + 31 * 60_000,
            None,
            TEST_DATE,
            390,
            env,
            0.0,
            None,
            ExitCaptureSpec(mode="runner_no_tp"),
            position_shares=100,
        )


def test_walk_forward_selector_strictly_causal() -> None:
    d1, d2 = "2026-11-16", "2026-11-17"
    p1 = _make_proposal(proposal_id="p1", session_date=d1, setup_noul=0.75)
    p2 = _make_proposal(proposal_id="p2", session_date=d2, setup_noul=0.75)
    bars_a = {(p1.symbol, d1): _flat_bars(px=100.0), (p2.symbol, d2): _flat_bars(px=100.0)}
    bars_b = {(p1.symbol, d1): _flat_bars(px=100.0), (p2.symbol, d2): _flat_bars(px=100.0)}
    # Mutate ONLY d2 bars drastically in bars_b.
    bars_b[(p2.symbol, d2)][32] = MinuteBar(open=120.0, high=130.0, low=119.0, close=125.0, volume=10_000.0, vwap=124.0)
    flow = {(d1, "p1"): True, (d2, "p2"): True}
    from bayn_research.jev.compound_stack_w2 import BreadthSnapshot

    br = {(d1, 29): BreadthSnapshot(True, 15, 6_000, 4_000), (d2, 29): BreadthSnapshot(True, 15, 6_000, 4_000)}
    dec_a = build_walk_forward_cond_decisions(
        [d1, d2], {d1: [p1], d2: [p2]}, bars_a, {d1: 390, d2: 390}, flow, br, min_bin_samples=1
    )
    dec_b = build_walk_forward_cond_decisions(
        [d1, d2], {d1: [p1], d2: [p2]}, bars_b, {d1: 390, d2: 390}, flow, br, min_bin_samples=1
    )
    assert dec_a[d1] == dec_b[d1]
    assert dec_a[d2] == dec_b[d2]


def test_verdict_gate_rejects_failed_causality_and_negative_controls() -> None:
    def _dummy_summary(label: str, mean_d: float) -> object:
        from bayn_research.jev.post_decision_payoff_capture import PayoffReplaySummary

        return PayoffReplaySummary(
            label=label,
            envelope="ENV_B",
            wait_for_tight_quote=True,
            is_hindsight_diagnostic=False,
            extra_aggressive_slip_bps=0.0,
            exit_slip_bps=2.0,
            latency_ms=0,
            n_dates=23,
            n_idle_dates=3,
            n_trades=50,
            incomplete_exits=0,
            fill_attempts=50,
            filled_orders=50,
            target_shares_total=100,
            filled_shares_total=100,
            share_fill_rate=1.0,
            quote_recovered_fills=0,
            total_net_pnl_usd=mean_d * 23,
            mean_daily_usd=mean_d,
            std_daily_usd=100.0,
            sharpe=5.0,
            max_drawdown_usd=500.0,
            win_rate=0.5,
            total_fees_usd=10.0,
            total_borrow_usd=5.0,
            total_request_cost_usd=1.0,
            early_chop_daily_usd=mean_d,
            late_bull_daily_usd=mean_d,
            long_only_daily_usd=mean_d * 0.2,
            short_only_daily_usd=mean_d * 0.8,
            ex_best_day_daily_usd=mean_d * 0.8,
            ex_nvda_daily_usd=mean_d * 0.4,
            min_loso_symbol="NVDA",
            min_loso_daily_usd=mean_d * 0.4,
            symbol_breakdown={},
            daily_pnls=(mean_d,) * 23,
            dates=(TEST_DATE,) * 23,
        )

    sums = {
        "BASE_V56_1_5X": _dummy_summary("BASE_V56_1_5X", 596.0),
        "V56_COND_2_0X_WTQ": _dummy_summary("V56_COND_2_0X_WTQ", 1083.0),
        "DUAL_05_2_0X_WTQ": _dummy_summary("DUAL_05_2_0X_WTQ", 1104.0),
        "NEGCTRL_INVERTED_COND": _dummy_summary("NEGCTRL_INVERTED_COND", 400.0),
        "NEGCTRL_INVERTED_DIRECTION": _dummy_summary("NEGCTRL_INVERTED_DIRECTION", 10.0),
    }
    paired = {
        "DUAL_05_2_0X_WTQ_vs_BASE_V56_1_5X": {
            "meanDeltaDailyUsd": 508.0,
            "bootPPositive": 0.90,
            "pairedSignFlipP": 0.12,
        }
    }
    v_fail_caus, _ = _evaluate_payoff_verdict(
        sums, paired, sums, {"entryCausalityPass": False, "portfolioCausalityPass": True}
    )  # type: ignore[arg-type]
    assert v_fail_caus == "NO_PROMOTION"

    v_fail_dir, _ = _evaluate_payoff_verdict(
        sums, paired, sums, {"entryCausalityPass": True, "portfolioCausalityPass": True}
    )  # type: ignore[arg-type]
    assert v_fail_dir == "NO_PROMOTION"
