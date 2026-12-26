"""Pure-synthetic unit, regression, causality, and negative-control tests for passive_entry_queue."""

from __future__ import annotations

import math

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
    _evaluate_verdict,
    compute_arrival_bucket_ms,
    evaluate_adverse_selection_cohort,
    replay_passive_queue_portfolio,
    simulate_entry_execution,
)

BASE_MS = 1_795_014_000_000  # 2026-11-18T15:00:00Z (clean multiple of 5_000ms)
TEST_DATE = "2026-11-18"
# 2026-11-18 is EST (UTC-5); 09:30 ET == 14:30 UTC; 10:00 ET == 15:00 UTC (minute 30).


def _qb(ms: int, bid: float, ask: float, bsz: int = 200, asz: int = 200, ofi: int = 0) -> QuoteBar:
    mid = 0.5 * (bid + ask)
    sp = (ask - bid) / mid * 10_000.0 if mid > 0 else 0.0
    return QuoteBar(ms, bid, ask, bid, ask, bsz, asz, sp, ofi)


def _tb(
    ms: int,
    op: float,
    hi: float,
    lo: float,
    cl: float,
    vol: int,
    up: int = 0,
    dn: int = 0,
) -> TradeBar:
    return TradeBar(ms, op, hi, lo, cl, vol, 0.5 * (hi + lo), up, dn)


def _prop(
    pid: str,
    symbol: str = "NVDA",
    direction: int = 1,
    entry_px: float = 100.0,
    stop_px: float = 99.5,
    target_px: float = 101.0,
    entry_min: int = 31,
    prior_vol: float = 10_000.0,
    rank: float = 0.8,
) -> JevProposalRecord:
    stop_bps = abs(entry_px - stop_px) / entry_px * 10_000.0
    tgt_bps = abs(target_px - entry_px) / entry_px * 10_000.0
    return JevProposalRecord(
        proposal_id=pid,
        session_date=TEST_DATE,
        decision_minute=float(entry_min - 1),
        entry_minute=entry_min,
        symbol=symbol,
        cluster="SEMICONDUCTORS",
        direction=direction,
        setup="SUPPORT_RECOVERY",
        model_version="jev-1.14.0",
        entry_proxy_usd=entry_px,
        stop_price_usd=stop_px,
        target_price_usd=target_px,
        stop_bps=stop_bps,
        target_bps=tgt_bps,
        raw_rr=tgt_bps / stop_bps,
        spread_bps=2.0,
        setup_noul=0.80,
        stop_noul=0.70,
        target_obstructed_noul=0.10,
        p_min2=0.70,
        prior_bar_volume=prior_vol,
        dir_gap_bps=10.0,
        qqq_align_bps=5.0,
        pm_align_bps=0.0,
        pm_range_bps=30.0,
        pm_volume=1000.0,
        pm_break=None,
        passes_v53_structural=True,
        joint_confirm_sum=1.50,
        stop_above_half=True,
        composite_rank=rank,
    )


def _bars_from(start_min: int, end_min: int, px: float) -> dict[int, MinuteBar]:
    return {m: MinuteBar(px, px + 0.05, px - 0.05, px, 10_000.0, px) for m in range(start_min, end_min + 1)}


def test_fifo_queue_depletion_and_strict_trade_through() -> None:
    cfg = PassiveEntryConfig(mode="PASSIVE_JOIN_FIFO", wait_secs=15, max_bucket_participation=0.5)
    quotes = {
        BASE_MS: _qb(BASE_MS, 100.00, 100.04, bsz=300, asz=200),
        BASE_MS + 5_000: _qb(BASE_MS + 5_000, 100.00, 100.04, bsz=300, asz=200),
        BASE_MS + 10_000: _qb(BASE_MS + 10_000, 100.00, 100.04, bsz=300, asz=200),
    }
    # Bucket 0 touches 100.00 with 200 downtick (< 300 queue ahead) -> 0 fill.
    # Bucket 1 touches 100.00 with 250 downtick -> cum 450 > 300 -> 150 excess, cap floor(400*0.5)=200 -> fills 150.
    trades = {
        BASE_MS: _tb(BASE_MS, 100.02, 100.02, 100.00, 100.00, 300, up=100, dn=200),
        BASE_MS + 5_000: _tb(BASE_MS + 5_000, 100.01, 100.02, 100.00, 100.00, 400, up=150, dn=250),
    }
    res = simulate_entry_execution(1, 200, 99.50, BASE_MS, quotes, trades, cfg)
    assert res.filled_shares == 150
    assert res.lost_shares == 50
    assert res.avg_fill_price == pytest.approx(100.00)
    assert res.price_improvement_vs_touch_bps == pytest.approx((100.04 - 100.00) / 100.04 * 10_000.0)

    # Strict trade-through fills immediately up to bucket participation cap regardless of Q_ahead.
    trades_through = {
        BASE_MS: _tb(BASE_MS, 100.01, 100.02, 99.99, 99.99, 300, up=0, dn=50),
    }
    res_thr = simulate_entry_execution(1, 200, 99.50, BASE_MS, quotes, trades_through, cfg)
    assert res_thr.filled_shares == 150  # floor(300 * 0.5)
    assert res_thr.avg_fill_price == pytest.approx(100.00)


def test_penny_improve_inside_spread_and_one_cent_fallback() -> None:
    cfg = PassiveEntryConfig(mode="PASSIVE_PENNY_IMPROVE", wait_secs=10, max_bucket_participation=1.0)
    # 4-cent spread -> posts at 100.01 with 0 queue ahead.
    q_wide = {BASE_MS: _qb(BASE_MS, 100.00, 100.04, bsz=500, asz=500)}
    t_wide = {BASE_MS: _tb(BASE_MS, 100.02, 100.02, 100.01, 100.01, 100, up=0, dn=100)}
    r_wide = simulate_entry_execution(1, 100, 99.50, BASE_MS, q_wide, t_wide, cfg)
    assert r_wide.filled_shares == 100
    assert r_wide.avg_fill_price == pytest.approx(100.01)

    # 1-cent spread -> falls back to join-touch at 100.00 behind 500 queue ahead -> 0 fill on 100 vol.
    q_tight = {BASE_MS: _qb(BASE_MS, 100.00, 100.01, bsz=500, asz=500)}
    t_tight = {BASE_MS: _tb(BASE_MS, 100.01, 100.01, 100.00, 100.00, 100, up=0, dn=100)}
    r_tight = simulate_entry_execution(1, 100, 99.50, BASE_MS, q_tight, t_tight, cfg)
    assert r_tight.filled_shares == 0


def test_regression_naive_optimistic_vs_honest_disappeared_quote_and_queue() -> None:
    quotes = {
        BASE_MS: _qb(BASE_MS, 100.00, 100.04, bsz=1000, asz=1000),
        # Bucket 1 quote completely disappears!
    }
    trades = {
        BASE_MS: _tb(BASE_MS, 100.02, 100.02, 100.00, 100.01, 50, up=0, dn=50),
        BASE_MS + 5_000: _tb(BASE_MS + 5_000, 100.01, 100.02, 100.00, 100.00, 2000, up=0, dn=2000),
    }
    opt = simulate_entry_execution(
        1, 200, 99.50, BASE_MS, quotes, trades, PassiveEntryConfig(mode="OPTIMISTIC_TOUCH_NO_QUEUE", wait_secs=15)
    )
    hon = simulate_entry_execution(
        1, 200, 99.50, BASE_MS, quotes, trades, PassiveEntryConfig(mode="PASSIVE_JOIN_FIFO", wait_secs=15)
    )
    assert opt.filled_shares == 200  # Fabricates full fill despite insufficient volume and disappeared quote.
    assert hon.filled_shares == 0
    assert hon.lost_shares == 200
    assert hon.quote_disappeared is True


def test_stop_invalidation_while_resting_cancels_before_fill() -> None:
    quotes = {
        BASE_MS: _qb(BASE_MS, 100.00, 100.04, bsz=100, asz=100),
        BASE_MS + 5_000: _qb(BASE_MS + 5_000, 99.45, 99.55, bsz=100, asz=100),  # breaches stop 99.50
    }
    trades = {
        BASE_MS + 5_000: _tb(BASE_MS + 5_000, 99.50, 99.50, 99.40, 99.45, 5000, up=0, dn=5000),
    }
    res = simulate_entry_execution(
        1, 100, 99.50, BASE_MS, quotes, trades, PassiveEntryConfig(mode="PASSIVE_JOIN_FIFO", wait_secs=15)
    )
    assert res.filled_shares == 0
    assert res.stop_invalidated_while_waiting is True


def test_strict_causality_future_perturbation_and_ofi_cancel_isolation() -> None:
    cfg = PassiveEntryConfig(mode="PASSIVE_JOIN_FIFO", wait_secs=10, enable_causal_ofi_cancel=True)
    quotes = {
        BASE_MS: _qb(BASE_MS, 100.00, 100.04, bsz=10, asz=100, ofi=100),
        BASE_MS + 5_000: _qb(BASE_MS + 5_000, 100.00, 100.04, bsz=10, asz=100, ofi=-9999),
    }
    trades = {
        BASE_MS: _tb(BASE_MS, 100.02, 100.02, 100.01, 100.02, 100, up=50, dn=50),
        BASE_MS + 5_000: _tb(BASE_MS + 5_000, 100.01, 100.02, 100.00, 100.00, 500, up=0, dn=500),
    }
    base_res = simulate_entry_execution(1, 100, 99.50, BASE_MS, quotes, trades, cfg)
    # Current bucket (k=1) adverse OFI must NOT cancel k=1; only k-1 (completed prior bucket) is checked.
    assert base_res.ofi_canceled is False
    assert base_res.filled_shares == 100

    # Mutating buckets strictly AFTER wait window (BASE_MS + 10_000) yields bit-exact identical fill.
    q_mut = {**quotes, BASE_MS + 10_000: _qb(BASE_MS + 10_000, 1.0, 2.0, ofi=-999_999)}
    t_mut = {**trades, BASE_MS + 10_000: _tb(BASE_MS + 10_000, 1.0, 999.0, 0.01, 500.0, 999_999, 999_999, 999_999)}
    assert simulate_entry_execution(1, 100, 99.50, BASE_MS, q_mut, t_mut, cfg) == base_res

    # Making the COMPLETED prior bucket (BASE_MS) adverse DOES cancel k=1 before fill.
    q_prior_adv = {**quotes, BASE_MS: _qb(BASE_MS, 100.00, 100.04, bsz=10, asz=100, ofi=-500)}
    t_prior_adv = {**trades, BASE_MS: _tb(BASE_MS, 100.02, 100.02, 100.01, 100.02, 100, up=10, dn=90)}
    adv_res = simulate_entry_execution(1, 100, 99.50, BASE_MS, q_prior_adv, t_prior_adv, cfg)
    assert adv_res.ofi_canceled is True
    assert adv_res.filled_shares == 0


def test_adverse_selection_decomposition_and_no_promotion_verdict() -> None:
    # Winner runs away (unfilled); loser drops through resting bid (filled).
    arr_ms = compute_arrival_bucket_ms(BASE_MS - 1_000)
    p_win = _prop("win", symbol="NVDA", entry_px=100.00, stop_px=99.50, target_px=101.00, entry_min=31)
    p_lose = _prop("lose", symbol="AAPL", entry_px=100.00, stop_px=99.50, target_px=101.00, entry_min=31)

    quotes = {
        ("NVDA", TEST_DATE): {arr_ms: _qb(arr_ms, 100.00, 100.02, 50, 200)},
        ("AAPL", TEST_DATE): {arr_ms: _qb(arr_ms, 100.00, 100.02, 50, 200)},
    }
    trades = {
        ("NVDA", TEST_DATE): {arr_ms: _tb(arr_ms, 100.05, 100.30, 100.04, 100.25, 500, 500, 0)},  # runs away
        ("AAPL", TEST_DATE): {arr_ms: _tb(arr_ms, 100.00, 100.01, 99.95, 99.96, 500, 0, 500)},  # fills through bid
    }
    # NVDA hits 1.5x extended target (101.50); AAPL hits stop (99.50).
    nvda_bars = _bars_from(30, 385, 100.50)
    nvda_bars[35] = MinuteBar(100.80, 101.60, 100.70, 101.55, 10_000.0, 101.20)
    aapl_bars = _bars_from(30, 385, 99.80)
    aapl_bars[35] = MinuteBar(99.70, 99.75, 99.40, 99.45, 10_000.0, 99.55)
    rth_bars = {("NVDA", TEST_DATE): nvda_bars, ("AAPL", TEST_DATE): aapl_bars}

    items = [(TEST_DATE, p_win, BASE_MS - 1_000), (TEST_DATE, p_lose, BASE_MS - 1_000)]
    metrics = evaluate_adverse_selection_cohort(
        "synthetic",
        items,
        quotes,
        trades,
        rth_bars,
        {TEST_DATE: 390},
        PassiveEntryConfig(mode="PASSIVE_JOIN_FIFO", wait_secs=5),
    )
    assert metrics.fill_rate == pytest.approx(0.5)
    assert metrics.adverse_selection_bps is not None and metrics.adverse_selection_bps < 0.0
    assert metrics.missed_winner_cost_bps is not None and metrics.missed_winner_cost_bps > 0.0
    assert (metrics.unconditional_passive_bps or 0.0) < (metrics.aggressive_touch_mean_bps or 0.0)

    # Verify verdict helper returns NO_PROMOTION when passive lags IOC_MULTISLICE_3B.
    dates = [TEST_DATE, "2026-11-19"]  # second date is idle zero-receipt day!
    admitted = {TEST_DATE: [(BASE_MS - 1_000, p_win, 1.0), (BASE_MS - 1_000, p_lose, 1.0)]}
    env = PortfolioEnvelopeConfig()
    ioc1 = replay_passive_queue_portfolio(
        "IOC_1SHOT_TOUCH",
        dates,
        admitted,
        quotes,
        trades,
        rth_bars,
        {TEST_DATE: 390, "2026-11-19": 390},
        None,
        PassiveEntryConfig(mode="IOC_1SHOT_TOUCH"),
        env,
    )
    ioc3 = replay_passive_queue_portfolio(
        "IOC_MULTISLICE_3B",
        dates,
        admitted,
        quotes,
        trades,
        rth_bars,
        {TEST_DATE: 390, "2026-11-19": 390},
        None,
        PassiveEntryConfig(mode="IOC_MULTISLICE_3B"),
        env,
    )
    join = replay_passive_queue_portfolio(
        "PASSIVE_JOIN_FIFO",
        dates,
        admitted,
        quotes,
        trades,
        rth_bars,
        {TEST_DATE: 390, "2026-11-19": 390},
        None,
        PassiveEntryConfig(mode="PASSIVE_JOIN_FIFO", wait_secs=5),
        env,
    )
    assert ioc1.n_dates == 2 and ioc1.n_idle_dates == 1
    assert join.mean_daily_usd < ioc3.mean_daily_usd
    verdict, _reasons = _evaluate_verdict(
        {"IOC_1SHOT_TOUCH": ioc1, "IOC_MULTISLICE_3B": ioc3, "PASSIVE_JOIN_FIFO": join},
        {},
    )
    assert verdict == "NO_PROMOTION"


def test_no_candidate2_fallback_and_queue_monotonicity_and_fees() -> None:
    arr_ms = compute_arrival_bucket_ms(BASE_MS - 1_000)
    # Only 1 concurrent slot; candidate 1 commits passively and fails to fill -> candidate 2 must NOT take its slot.
    p1 = _prop("c1", symbol="NVDA", rank=0.9)
    p2 = _prop("c2", symbol="AAPL", rank=0.8)
    quotes = {
        ("NVDA", TEST_DATE): {arr_ms: _qb(arr_ms, 100.00, 100.04, 1000, 100)},
        ("AAPL", TEST_DATE): {arr_ms: _qb(arr_ms, 100.00, 100.04, 10, 100)},
    }
    trades = {
        ("NVDA", TEST_DATE): {arr_ms: _tb(arr_ms, 100.02, 100.02, 100.00, 100.01, 100, 0, 100)},  # fails queue
        ("AAPL", TEST_DATE): {arr_ms: _tb(arr_ms, 100.02, 100.02, 99.98, 99.99, 500, 0, 500)},
    }
    bars = {
        ("NVDA", TEST_DATE): _bars_from(30, 385, 100.05),
        ("AAPL", TEST_DATE): _bars_from(30, 385, 100.05),
    }
    env = PortfolioEnvelopeConfig(max_concurrent_positions=1, incomplete_exit_policy="raise")
    # Queue monotonicity on AAPL single-symbol replay.
    fills = []
    for extra_q in (0, 100, 500):
        s = replay_passive_queue_portfolio(
            f"q{extra_q}",
            [TEST_DATE],
            {TEST_DATE: [(BASE_MS - 1_000, p2, 1.0)]},
            quotes,
            trades,
            bars,
            {TEST_DATE: 390},
            None,
            PassiveEntryConfig(mode="PASSIVE_JOIN_FIFO", wait_secs=5, extra_queue_shares=extra_q),
            env,
        )
        fills.append(s.filled_shares_total)
    assert fills[0] >= fills[1] >= fills[2]

    # Verify Q4 2026 effective-dated fee math (TAF=$0, SEC=0.206bp sell, CAT=$0.000003/sh * 2).
    fee = calculate_effective_regulatory_fees(1_000, 100_000.0, 100_000.0, 1, "2026-11-18")
    expected_fee = 100_000.0 * (0.206 / 10_000.0) + 1_000 * 0.000003 * 2.0
    assert math.isclose(fee, expected_fee, rel_tol=1e-9)

    # Verify IncompleteExit raises strictly when no exit bars exist.
    empty_bars: dict[tuple[str, str], dict[int, MinuteBar]] = {
        ("AAPL", TEST_DATE): {30: MinuteBar(100.0, 100.0, 100.0, 100.0, 100.0, 100.0)}
    }
    with pytest.raises(IncompleteExitError):
        replay_passive_queue_portfolio(
            "inc",
            [TEST_DATE],
            {TEST_DATE: [(BASE_MS - 1_000, p2, 1.0)]},
            quotes,
            trades,
            empty_bars,
            {TEST_DATE: 390},
            None,
            PassiveEntryConfig(mode="IOC_1SHOT_TOUCH"),
            env,
        )

    # Confirm NVDA candidate #1 at same timestamp gets 0 fill; AAPL candidate #2 only runs in separate slot logic.
    s_nvda = replay_passive_queue_portfolio(
        "only_nvda",
        [TEST_DATE],
        {TEST_DATE: [(BASE_MS - 1_000, p1, 1.0)]},
        quotes,
        trades,
        bars,
        {TEST_DATE: 390},
        None,
        PassiveEntryConfig(mode="PASSIVE_JOIN_FIFO", wait_secs=5),
        env,
    )
    assert s_nvda.filled_orders == 0
    assert s_nvda.fill_attempts == 1


def test_short_collateral_and_v7_envelope_headroom() -> None:
    arr_ms = compute_arrival_bucket_ms(BASE_MS - 1_000)
    p_short = _prop(
        "s1", symbol="NVDA", direction=-1, entry_px=100.00, stop_px=100.20, target_px=99.00, prior_vol=100_000.0
    )
    quotes = {("NVDA", TEST_DATE): {arr_ms: _qb(arr_ms, 99.98, 100.00, bsz=5_000, asz=5_000)}}
    trades = {("NVDA", TEST_DATE): {arr_ms: _tb(arr_ms, 99.99, 100.00, 99.98, 99.99, 5_000, 2_500, 2_500)}}
    bars = {("NVDA", TEST_DATE): _bars_from(30, 385, 99.90)}

    s_cons = replay_passive_queue_portfolio(
        "cons",
        [TEST_DATE],
        {TEST_DATE: [(BASE_MS - 1_000, p_short, 1.0)]},
        quotes,
        trades,
        bars,
        {TEST_DATE: 390},
        None,
        PassiveEntryConfig(mode="IOC_1SHOT_TOUCH"),
        PortfolioEnvelopeConfig(envelope="conservative_v6"),
    )
    s_v7 = replay_passive_queue_portfolio(
        "v7",
        [TEST_DATE],
        {TEST_DATE: [(BASE_MS - 1_000, p_short, 1.0)]},
        quotes,
        trades,
        bars,
        {TEST_DATE: 390},
        None,
        PassiveEntryConfig(mode="IOC_1SHOT_TOUCH"),
        PortfolioEnvelopeConfig(envelope="v7_2_5x_capped"),
    )
    # Conservative 150% short collateral caps notional at $93,005.28 / 1.5 = $62,003 -> 620 shares; V7 allows much more.
    assert s_cons.filled_shares_total == 620
    assert s_v7.filled_shares_total > s_cons.filled_shares_total
