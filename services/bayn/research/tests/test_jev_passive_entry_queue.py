"""Pure-synthetic unit, regression, causality, and negative-control tests for passive_entry_queue."""

from __future__ import annotations

import gzip
import json
import math
from dataclasses import dataclass, replace
from pathlib import Path

import pytest

from bayn_research.jev import passive_entry_queue
from bayn_research.jev.compound_stack_w2 import (
    CompoundReplayConfig,
    load_jev_request_counts_by_date,
    replay_compound_portfolio,
)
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
    _session_open_epoch_ms,
    _simulate_1m_exit,
    compute_arrival_bucket_ms,
    evaluate_adverse_selection_cohort,
    evaluate_undisplaced_matched_comparison,
    replay_passive_queue_portfolio,
    simulate_entry_execution,
)

BASE_MS = 1_795_014_000_000  # 2026-11-18T15:00:00Z (clean multiple of 5_000ms)
TEST_DATE = "2026-11-18"
# 2026-11-18 is EST (UTC-5); 09:30 ET == 14:30 UTC; 10:00 ET == 15:00 UTC (minute 30).


def _qb(
    ms: int,
    bid: float,
    ask: float,
    bsz: int = 200,
    asz: int = 200,
    ofi: int = 0,
    *,
    first_bid: float | None = None,
    first_ask: float | None = None,
) -> QuoteBar:
    fb = bid if first_bid is None else first_bid
    fa = ask if first_ask is None else first_ask
    mid = 0.5 * (bid + ask)
    sp = (ask - bid) / mid * 10_000.0 if mid > 0 else 0.0
    return QuoteBar(ms, fb, fa, bid, ask, bsz, asz, sp, ofi)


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
    # Arrival quote at BASE_MS closes at BASE_MS + 5_000; passive order rests on subsequent buckets.
    quotes = {
        BASE_MS: _qb(BASE_MS, 100.00, 100.04, bsz=300, asz=200),
        BASE_MS + 5_000: _qb(BASE_MS + 5_000, 100.00, 100.04, bsz=300, asz=200),
        BASE_MS + 10_000: _qb(BASE_MS + 10_000, 100.00, 100.04, bsz=300, asz=200),
        BASE_MS + 15_000: _qb(BASE_MS + 15_000, 100.00, 100.04, bsz=300, asz=200),
    }
    # Same-bucket arrival trade is IGNORED; k=0 (BASE_MS + 5_000) touches with 200 (< 300 ahead) -> 0 fill.
    # k=1 (BASE_MS + 10_000) touches with 250 -> cum 450 > 300 -> 150 excess, cap floor(400*0.5)=200 -> fills 150.
    trades = {
        BASE_MS: _tb(BASE_MS, 100.02, 100.02, 99.00, 99.00, 10_000, up=0, dn=10_000),
        BASE_MS + 5_000: _tb(BASE_MS + 5_000, 100.02, 100.02, 100.00, 100.00, 300, up=100, dn=200),
        BASE_MS + 10_000: _tb(BASE_MS + 10_000, 100.01, 100.02, 100.00, 100.00, 400, up=150, dn=250),
    }
    res = simulate_entry_execution(1, 200, 99.50, BASE_MS, quotes, trades, cfg)
    assert res.filled_shares == 150
    assert res.lost_shares == 50
    assert res.avg_fill_price == pytest.approx(100.00)
    assert res.price_improvement_vs_touch_bps == pytest.approx((100.04 - 100.00) / 100.04 * 10_000.0)
    assert res.first_fill_ms == BASE_MS + 15_000
    assert res.last_fill_ms == BASE_MS + 15_000

    # Strict trade-through fills immediately on subsequent bucket up to participation cap regardless of Q_ahead.
    trades_through = {
        BASE_MS + 5_000: _tb(BASE_MS + 5_000, 100.01, 100.02, 99.99, 99.99, 300, up=0, dn=50),
    }
    res_thr = simulate_entry_execution(1, 200, 99.50, BASE_MS, quotes, trades_through, cfg)
    assert res_thr.filled_shares == 150  # floor(300 * 0.5)
    assert res_thr.avg_fill_price == pytest.approx(100.00)


def test_penny_improve_inside_spread_and_one_cent_fallback() -> None:
    cfg = PassiveEntryConfig(mode="PASSIVE_PENNY_IMPROVE", wait_secs=10, max_bucket_participation=1.0)
    # 4-cent spread -> posts at 100.01 with 0 queue ahead; fills on subsequent bucket BASE_MS + 5_000.
    q_wide = {
        BASE_MS: _qb(BASE_MS, 100.00, 100.04, bsz=500, asz=500),
        BASE_MS + 5_000: _qb(BASE_MS + 5_000, 100.00, 100.04, bsz=500, asz=500),
    }
    t_wide = {BASE_MS + 5_000: _tb(BASE_MS + 5_000, 100.02, 100.02, 100.01, 100.01, 100, up=0, dn=100)}
    r_wide = simulate_entry_execution(1, 100, 99.50, BASE_MS, q_wide, t_wide, cfg)
    assert r_wide.filled_shares == 100
    assert r_wide.avg_fill_price == pytest.approx(100.01)

    # 1-cent spread -> falls back to join-touch at 100.00 behind 500 queue ahead -> 0 fill on 100 vol.
    q_tight = {
        BASE_MS: _qb(BASE_MS, 100.00, 100.01, bsz=500, asz=500),
        BASE_MS + 5_000: _qb(BASE_MS + 5_000, 100.00, 100.01, bsz=500, asz=500),
    }
    t_tight = {BASE_MS + 5_000: _tb(BASE_MS + 5_000, 100.01, 100.01, 100.00, 100.00, 100, up=0, dn=100)}
    r_tight = simulate_entry_execution(1, 100, 99.50, BASE_MS, q_tight, t_tight, cfg)
    assert r_tight.filled_shares == 0


def test_regression_naive_optimistic_vs_honest_disappeared_quote_and_queue() -> None:
    quotes = {
        BASE_MS: _qb(BASE_MS, 100.00, 100.04, bsz=1000, asz=1000),
        # Bucket BASE_MS + 5_000 quote completely disappears!
    }
    trades = {
        BASE_MS + 5_000: _tb(BASE_MS + 5_000, 100.02, 100.02, 100.00, 100.01, 50, up=0, dn=50),
        BASE_MS + 10_000: _tb(BASE_MS + 10_000, 100.01, 100.02, 100.00, 100.00, 2000, up=0, dn=2000),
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
    # Arrival quote holds above stop; k=0 (BASE_MS + 5_000) breaches stop at bucket close with NO trade.
    # k=1 (BASE_MS + 10_000) crashes through bid -> must NOT fill because order was canceled at k=0 close.
    quotes = {
        BASE_MS: _qb(BASE_MS, 100.00, 100.04, bsz=100, asz=100),
        BASE_MS + 5_000: _qb(BASE_MS + 5_000, 99.45, 99.55, bsz=100, asz=100),
        BASE_MS + 10_000: _qb(BASE_MS + 10_000, 99.40, 99.50, bsz=100, asz=100),
    }
    trades = {
        BASE_MS + 10_000: _tb(BASE_MS + 10_000, 99.50, 99.50, 99.40, 99.45, 5000, up=0, dn=5000),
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
        BASE_MS + 10_000: _qb(BASE_MS + 10_000, 100.00, 100.04, bsz=10, asz=100, ofi=100),
    }
    trades = {
        BASE_MS + 5_000: _tb(BASE_MS + 5_000, 100.01, 100.02, 100.00, 100.00, 500, up=0, dn=500),
    }
    base_res = simulate_entry_execution(1, 100, 99.50, BASE_MS, quotes, trades, cfg)
    # Adverse OFI in k=0 (BASE_MS + 5_000) must NOT prevent fill occurring inside k=0 before bucket close.
    assert base_res.ofi_canceled is False
    assert base_res.filled_shares == 100

    # Mutating buckets strictly AFTER wait window (BASE_MS + 15_000) yields bit-exact identical fill.
    q_mut = {**quotes, BASE_MS + 15_000: _qb(BASE_MS + 15_000, 1.0, 2.0, ofi=-999_999)}
    t_mut = {**trades, BASE_MS + 15_000: _tb(BASE_MS + 15_000, 1.0, 999.0, 0.01, 500.0, 999_999, 999_999, 999_999)}
    assert simulate_entry_execution(1, 100, 99.50, BASE_MS, q_mut, t_mut, cfg) == base_res

    # Making k=0 close adverse with no fill in k=0 DOES cancel before k=1 fill.
    t_k1_fill = {
        BASE_MS + 5_000: _tb(BASE_MS + 5_000, 100.02, 100.02, 100.01, 100.02, 100, up=10, dn=90),
        BASE_MS + 10_000: _tb(BASE_MS + 10_000, 100.01, 100.02, 100.00, 100.00, 500, up=0, dn=500),
    }
    adv_res = simulate_entry_execution(1, 100, 99.50, BASE_MS, quotes, t_k1_fill, cfg)
    assert adv_res.ofi_canceled is True
    assert adv_res.filled_shares == 0


def test_adverse_selection_decomposition_and_no_promotion_verdict() -> None:
    # Winner runs away (unfilled); loser drops through resting bid (filled).
    arr_ms = compute_arrival_bucket_ms(BASE_MS - 1_000)
    p_win = _prop("win", symbol="NVDA", entry_px=100.00, stop_px=99.50, target_px=101.00, entry_min=31, rank=0.9)
    p_lose = _prop("lose", symbol="AAPL", entry_px=100.00, stop_px=99.50, target_px=101.00, entry_min=31, rank=0.8)

    quotes = {
        ("NVDA", TEST_DATE): {
            arr_ms: _qb(arr_ms, 100.00, 100.02, 50, 200),
            arr_ms + 5_000: _qb(arr_ms + 5_000, 100.00, 100.02, 50, 200),
        },
        ("AAPL", TEST_DATE): {
            arr_ms: _qb(arr_ms, 100.00, 100.02, 50, 200),
            arr_ms + 5_000: _qb(arr_ms + 5_000, 100.00, 100.02, 50, 200),
        },
    }
    trades = {
        ("NVDA", TEST_DATE): {arr_ms + 5_000: _tb(arr_ms + 5_000, 100.05, 100.30, 100.04, 100.25, 500, 500, 0)},
        ("AAPL", TEST_DATE): {arr_ms + 5_000: _tb(arr_ms + 5_000, 100.00, 100.01, 99.95, 99.96, 500, 0, 500)},
    }
    # NVDA strictly trades through 1.5x extended target (101.50); AAPL hits stop (99.50).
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

    # Verify verdict helper returns NO_PROMOTION when passive lags IOC_MULTISLICE_12B.
    dates = [TEST_DATE, "2026-11-19"]  # second date is idle zero-receipt day!
    admitted = {TEST_DATE: [(BASE_MS - 1_000, p_win, 1.0), (BASE_MS - 1_000, p_lose, 1.0)]}
    env = PortfolioEnvelopeConfig(envelope="v7_2_5x_capped")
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
    ioc12 = replay_passive_queue_portfolio(
        "IOC_MULTISLICE_12B",
        dates,
        admitted,
        quotes,
        trades,
        rth_bars,
        {TEST_DATE: 390, "2026-11-19": 390},
        None,
        PassiveEntryConfig(mode="IOC_MULTISLICE_12B"),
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
    assert join.mean_daily_usd < ioc12.mean_daily_usd
    verdict, _reasons = _evaluate_verdict(
        {
            "IOC_1SHOT_TOUCH": ioc1,
            "IOC_MULTISLICE_3B": ioc3,
            "IOC_MULTISLICE_12B": ioc12,
            "PASSIVE_JOIN_FIFO": join,
        },
        {},
    )
    assert verdict == "NO_PROMOTION"


def test_no_candidate2_fallback_and_queue_monotonicity_and_fees() -> None:
    arr_ms = compute_arrival_bucket_ms(BASE_MS - 1_000)
    p1 = _prop("c1", symbol="NVDA", rank=0.9)
    p2 = _prop("c2", symbol="AAPL", rank=0.8)
    quotes = {
        ("NVDA", TEST_DATE): {
            arr_ms: _qb(arr_ms, 100.00, 100.04, 1000, 100),
            arr_ms + 5_000: _qb(arr_ms + 5_000, 100.00, 100.04, 1000, 100),
        },
        ("AAPL", TEST_DATE): {
            arr_ms: _qb(arr_ms, 100.00, 100.04, 10, 100),
            arr_ms + 5_000: _qb(arr_ms + 5_000, 100.00, 100.04, 10, 100),
        },
    }
    trades = {
        ("NVDA", TEST_DATE): {arr_ms + 5_000: _tb(arr_ms + 5_000, 100.02, 100.02, 100.00, 100.01, 100, 0, 100)},
        ("AAPL", TEST_DATE): {arr_ms + 5_000: _tb(arr_ms + 5_000, 100.02, 100.02, 99.98, 99.99, 500, 0, 500)},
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

    # Confirm NVDA candidate #1 at same timestamp holds slot; AAPL candidate #2 does NOT enter.
    s_both = replay_passive_queue_portfolio(
        "both",
        [TEST_DATE],
        {TEST_DATE: [(BASE_MS - 1_000, p1, 1.0), (BASE_MS - 1_000, p2, 1.0)]},
        quotes,
        trades,
        bars,
        {TEST_DATE: 390},
        None,
        PassiveEntryConfig(mode="PASSIVE_JOIN_FIFO", wait_secs=5),
        env,
    )
    assert s_both.filled_orders == 0
    assert s_both.fill_attempts == 1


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


def test_regression_future_nonfill_cannot_open_earlier_slot() -> None:
    # Reproduces independent probe #1: delay=0 and delay=15000 with NVDA resting 60s and future print at +50s.
    bars_flat = _bars_from(30, 385, 100.00)
    ev0 = BASE_MS - 1_000
    arr0 = compute_arrival_bucket_ms(ev0)
    nvda_q = {arr0 + k * 5_000: _qb(arr0 + k * 5_000, 100.00, 100.04, 1000, 1000) for k in range(14)}

    for delay in (0, 15_000):
        aapl_ev = ev0 + delay
        aapl_arr = compute_arrival_bucket_ms(aapl_ev)
        aapl_q = {aapl_arr: _qb(aapl_arr, 100.00, 100.04, 1000, 1000)}
        results = {}
        for changed in (False, True):
            nvda_t = {arr0 + 55_000: _tb(arr0 + 55_000, 100.00, 100.00, 99.95, 99.95, 1000, 0, 1000)} if changed else {}
            s = replay_passive_queue_portfolio(
                f"p1_{delay}_{changed}",
                [TEST_DATE],
                {
                    TEST_DATE: [
                        (ev0, _prop("n", symbol="NVDA", rank=0.9), 1.0),
                        (aapl_ev, _prop("a", symbol="AAPL", rank=0.8), 1.0),
                    ]
                },
                {("NVDA", TEST_DATE): nvda_q, ("AAPL", TEST_DATE): aapl_q},
                {("NVDA", TEST_DATE): nvda_t, ("AAPL", TEST_DATE): {}},
                {("NVDA", TEST_DATE): bars_flat, ("AAPL", TEST_DATE): bars_flat},
                {TEST_DATE: 390},
                None,
                PassiveEntryConfig(mode="PASSIVE_JOIN_FIFO", wait_secs=60),
                PortfolioEnvelopeConfig(max_concurrent_positions=1),
            )
            results[changed] = s
        # Future nonfill MUST NOT free earlier slot for AAPL.
        assert results[False].fill_attempts == 1
        assert results[False].filled_orders == 0
        assert results[True].fill_attempts == 1
        assert results[True].filled_orders == 1

    # Also verify working order reserves funding/gross/worst-case net when max_concurrent_positions=2.
    aapl_ev2 = ev0 + 15_000
    aapl_arr2 = compute_arrival_bucket_ms(aapl_ev2)
    s_cap = replay_passive_queue_portfolio(
        "res_funding",
        [TEST_DATE],
        {
            TEST_DATE: [
                (ev0, _prop("n", symbol="NVDA", stop_px=99.80, prior_vol=100_000.0, rank=0.9), 1.0),
                (aapl_ev2, _prop("a", symbol="AAPL", stop_px=99.80, prior_vol=100_000.0, rank=0.8), 1.0),
            ]
        },
        {("NVDA", TEST_DATE): nvda_q, ("AAPL", TEST_DATE): {aapl_arr2: _qb(aapl_arr2, 100.00, 100.04, 1000, 1000)}},
        {("NVDA", TEST_DATE): {}, ("AAPL", TEST_DATE): {}},
        {("NVDA", TEST_DATE): bars_flat, ("AAPL", TEST_DATE): bars_flat},
        {TEST_DATE: 390},
        None,
        PassiveEntryConfig(mode="PASSIVE_JOIN_FIFO", wait_secs=60),
        PortfolioEnvelopeConfig(max_concurrent_positions=2),
    )
    # NVDA reserves full $93,005.28 cash (net_room=max_net=eq0), leaving $0 for AAPL while working.
    assert s_cap.fill_attempts == 1


def test_regression_paired_bucket_close_price_size_and_subsequent_prints() -> None:
    # Reproduces independent probe #2: first_ask=100.01, last_ask=101.01, last_ask_size=500.
    q1 = {BASE_MS: _qb(BASE_MS, 100.00, 100.01, bsz=500, asz=1, first_bid=100.00, first_ask=100.01)}
    r1 = simulate_entry_execution(1, 500, 99.5, BASE_MS, q1, {}, PassiveEntryConfig(mode="IOC_1SHOT_TOUCH"))
    assert r1.avg_fill_price == pytest.approx(100.01)
    assert r1.filled_shares == 1
    assert r1.last_fill_ms - BASE_MS == 5_000

    q2 = {BASE_MS: _qb(BASE_MS, 100.00, 101.01, bsz=500, asz=500, first_bid=100.00, first_ask=100.01)}
    r2 = simulate_entry_execution(
        1, 500, 99.5, BASE_MS, q2, {}, PassiveEntryConfig(mode="IOC_1SHOT_TOUCH", max_spread_bps=200.0)
    )
    assert r2.avg_fill_price == pytest.approx(101.01)
    assert r2.filled_shares == 500
    assert r2.last_fill_ms - BASE_MS == 5_000

    # Passive order must ignore trades occurring inside arrival bucket [BASE_MS, BASE_MS + 5_000).
    q_pass = {
        BASE_MS: _qb(BASE_MS, 100.00, 100.04, bsz=10, asz=100),
        BASE_MS + 5_000: _qb(BASE_MS + 5_000, 100.00, 100.04, bsz=10, asz=100),
    }
    t_same_only = {BASE_MS: _tb(BASE_MS, 100.00, 100.01, 99.90, 99.95, 1000, 0, 1000)}
    r_pass = simulate_entry_execution(
        1, 100, 99.5, BASE_MS, q_pass, t_same_only, PassiveEntryConfig(mode="PASSIVE_JOIN_FIFO", wait_secs=5)
    )
    assert r_pass.filled_shares == 0


def test_regression_one_tick_midpoint_respects_fifo_queue() -> None:
    # Reproduces independent probe #3: 1-tick spread 100.00 x 100.01 with 1000 ahead and 100 traded at 100.00.
    q1t = {
        BASE_MS: _qb(BASE_MS, 100.00, 100.01, bsz=1000, asz=10),
        BASE_MS + 5_000: _qb(BASE_MS + 5_000, 100.00, 100.01, bsz=1000, asz=10),
    }
    t1t = {BASE_MS + 5_000: _tb(BASE_MS + 5_000, 100.00, 100.01, 100.00, 100.00, 100, 0, 100)}
    for mode in ("PASSIVE_JOIN_FIFO", "PASSIVE_MID_STRICT", "PASSIVE_RETRACE_5BP"):
        r = simulate_entry_execution(1, 100, 99.5, BASE_MS, q1t, t1t, PassiveEntryConfig(mode=mode, wait_secs=5))
        assert r.filled_shares == 0, f"{mode} must respect 1-tick FIFO queue"
    rh = simulate_entry_execution(
        1, 100, 99.5, BASE_MS, q1t, t1t, PassiveEntryConfig(mode="HYBRID_IOC1_PASS_MID", wait_secs=5)
    )
    assert rh.ioc_shares == 10
    assert rh.passive_shares == 0

    # On a 4-cent spread 100.00 x 100.04, midpoint 100.02 IS strictly inside spread (0 ahead) -> fills 25.
    q4t = {
        BASE_MS: _qb(BASE_MS, 100.00, 100.04, bsz=1000, asz=1000),
        BASE_MS + 5_000: _qb(BASE_MS + 5_000, 100.00, 100.04, bsz=1000, asz=1000),
    }
    t4t = {BASE_MS + 5_000: _tb(BASE_MS + 5_000, 100.02, 100.03, 100.02, 100.02, 100, 0, 100)}
    rm = simulate_entry_execution(
        1, 100, 99.5, BASE_MS, q4t, t4t, PassiveEntryConfig(mode="PASSIVE_MID_STRICT", wait_secs=5)
    )
    assert rm.filled_shares == 25
    assert rm.avg_fill_price == pytest.approx(100.02)


def test_regression_missing_and_unpriced_exits_never_silently_omitted() -> None:
    # Reproduces independent probe #4: missing symbol and unpriced exit must raise or increment incomplete_exits.
    q = {("NVDA", TEST_DATE): {BASE_MS: _qb(BASE_MS, 100.00, 100.04, 500, 500)}}
    admitted = {TEST_DATE: [(BASE_MS - 1_000, _prop("n", symbol="NVDA"), 1.0)]}

    with pytest.raises(IncompleteExitError):
        replay_passive_queue_portfolio(
            "missing_raise",
            [TEST_DATE],
            admitted,
            q,
            {},
            {},
            {TEST_DATE: 390},
            None,
            PassiveEntryConfig(mode="IOC_1SHOT_TOUCH"),
            PortfolioEnvelopeConfig(incomplete_exit_policy="raise"),
        )

    s_missing_mark = replay_passive_queue_portfolio(
        "missing_mark",
        [TEST_DATE],
        admitted,
        q,
        {},
        {},
        {TEST_DATE: 390},
        None,
        PassiveEntryConfig(mode="IOC_1SHOT_TOUCH"),
        PortfolioEnvelopeConfig(incomplete_exit_policy="mark_incomplete"),
    )
    assert s_missing_mark.fill_attempts == 1
    assert s_missing_mark.filled_orders == 0
    assert s_missing_mark.incomplete_exits == 1

    unpriced_bars = {("NVDA", TEST_DATE): {30: MinuteBar(100.0, 100.0, 100.0, 100.0, 100.0, 100.0)}}
    s_unpriced = replay_passive_queue_portfolio(
        "unpriced_mark",
        [TEST_DATE],
        admitted,
        q,
        {},
        unpriced_bars,
        {TEST_DATE: 390},
        None,
        PassiveEntryConfig(mode="IOC_1SHOT_TOUCH"),
        PortfolioEnvelopeConfig(incomplete_exit_policy="mark_incomplete"),
    )
    assert s_unpriced.fill_attempts == 1
    assert s_unpriced.filled_orders == 0
    assert s_unpriced.incomplete_exits == 1


def test_regression_target_exit_applies_slippage_and_rejects_one_share_touch() -> None:
    # Reproduces independent probe #5: 1-share touch at 101.5 does NOT trigger TARGET under strict through.
    p = _prop("n", symbol="NVDA", entry_px=100.0, stop_px=99.5, target_px=101.0)
    one_sh_bars = {
        31: MinuteBar(100.0, 101.5, 100.0, 101.5, 1.0, 101.5),
        32: MinuteBar(101.0, 101.0, 101.0, 101.0, 1000.0, 101.0),
        385: MinuteBar(101.0, 101.0, 101.0, 101.0, 1000.0, 101.0),
    }
    strict_ex = _simulate_1m_exit(
        p,
        100.0,
        BASE_MS,
        one_sh_bars,
        TEST_DATE,
        390,
        PortfolioEnvelopeConfig(target_require_strict_through=True),
        2.0,
        None,
        position_shares=100,
    )
    assert strict_ex[3] == "TIME"

    # Touch-only sensitivity MUST still apply exit_slip_bps to TARGET fills.
    touch_env = PortfolioEnvelopeConfig(target_require_strict_through=False)
    for slip in (0.0, 2.0, 10.0):
        ex = _simulate_1m_exit(p, 100.0, BASE_MS, one_sh_bars, TEST_DATE, 390, touch_env, slip, None)
        assert ex[3] == "TARGET"
        assert ex[0] == pytest.approx(101.5 * (1.0 - slip / 10_000.0))

    # Strict trade-through with sufficient volume triggers TARGET and applies exit_slip_bps.
    through_bars = {
        31: MinuteBar(100.0, 101.55, 100.0, 101.52, 1000.0, 101.40),
        385: MinuteBar(101.0, 101.0, 101.0, 101.0, 1000.0, 101.0),
    }
    for slip in (0.0, 2.0, 10.0):
        ex = _simulate_1m_exit(
            p,
            100.0,
            BASE_MS,
            through_bars,
            TEST_DATE,
            390,
            PortfolioEnvelopeConfig(target_require_strict_through=True, exit_bar_participation_cap=0.25),
            slip,
            None,
            position_shares=100,
        )
        assert ex[3] == "TARGET"
        assert ex[0] == pytest.approx(101.5 * (1.0 - slip / 10_000.0))


def test_multislice_ioc_aborts_on_stop_breach_and_no_intrabucket_stop_lookahead() -> None:
    # IOC_MULTISLICE_12B must abort slicing immediately when a slice's bucket-close quote breaches stop.
    q_ioc = {
        BASE_MS: _qb(BASE_MS, 100.00, 100.04, 100, 100),
        BASE_MS + 5_000: _qb(BASE_MS + 5_000, 99.45, 99.50, 100, 100),  # breaches stop 99.50
        BASE_MS + 10_000: _qb(BASE_MS + 10_000, 100.00, 100.04, 500, 500),
    }
    r_ioc = simulate_entry_execution(1, 500, 99.50, BASE_MS, q_ioc, {}, PassiveEntryConfig(mode="IOC_MULTISLICE_12B"))
    assert r_ioc.filled_shares == 100
    assert r_ioc.stop_invalidated_while_waiting is True

    # Resting passive bid MUST get filled during a crash bucket rather than escaping via end-of-bucket lookahead.
    q_crash = {
        BASE_MS: _qb(BASE_MS, 100.00, 100.04, 50, 100),
        BASE_MS + 5_000: _qb(BASE_MS + 5_000, 99.20, 99.30, 50, 100),  # closes below stop 99.50
    }
    t_crash = {
        BASE_MS + 5_000: _tb(BASE_MS + 5_000, 100.00, 100.01, 99.20, 99.25, 1000, 0, 1000),
    }
    r_crash = simulate_entry_execution(
        1, 100, 99.50, BASE_MS, q_crash, t_crash, PassiveEntryConfig(mode="PASSIVE_JOIN_FIFO", wait_secs=10)
    )
    assert r_crash.filled_shares == 100
    assert r_crash.avg_fill_price == pytest.approx(100.00)


@pytest.mark.parametrize("mode", ["IOC_MULTISLICE_12B", "HYBRID_IOC1_PASS_MID_ESC"])
def test_later_aggressive_slice_cannot_overspend_original_stop_budget(mode: str) -> None:
    # The first 100 shares consume $100 of a $750 stop budget. The second quote
    # widens stop distance from $1 to $2, leaving room for just 325 shares.
    day = TEST_DATE
    key = ("NVDA", day)
    quotes = {
        BASE_MS: _qb(BASE_MS, 99.98, 100.00, asz=100),
        BASE_MS + 5000: _qb(BASE_MS + 5000, 100.98, 101.00, asz=1000),
    }
    result = replay_passive_queue_portfolio(
        "risk",
        [day],
        {day: [(BASE_MS - 1, _prop("x", stop_px=99.00), 1.0)]},
        {key: quotes},
        {},
        {key: _bars_from(30, 385, 100.00)},
        {day: 390},
        None,
        PassiveEntryConfig(mode=mode, wait_secs=5),
        PortfolioEnvelopeConfig(starting_equity_usd=75_000, envelope="v7_2_5x_capped"),
    )
    assert result.target_shares_total == 750
    assert result.filled_shares_total == 425


def test_passive_short_improvement_cannot_overdraw_collateral() -> None:
    day = TEST_DATE
    key = ("NVDA", day)
    proposal = _prop("s", direction=-1, stop_px=100.50, target_px=99.00)
    result = replay_passive_queue_portfolio(
        "collateral",
        [day],
        {day: [(BASE_MS - 1, proposal, 1.0)]},
        {key: {BASE_MS: _qb(BASE_MS, 100.00, 100.04)}},
        {key: {BASE_MS + 5000: _tb(BASE_MS + 5000, 100.10, 100.10, 100.10, 100.10, 5000)}},
        {key: _bars_from(30, 385, 100.0)},
        {day: 390},
        None,
        PassiveEntryConfig(mode="PASSIVE_JOIN_FIFO", wait_secs=5),
        PortfolioEnvelopeConfig(starting_equity_usd=90_000),
    )
    assert result.target_shares_total == 600
    assert result.filled_shares_total == 599


def test_marked_incomplete_position_retains_slot() -> None:
    day = TEST_DATE
    result = replay_passive_queue_portfolio(
        "unpriced",
        [day],
        {day: [(BASE_MS - 1, _prop("a"), 1.0), (BASE_MS + 59_999, _prop("b", symbol="AAPL"), 1.0)]},
        {
            ("NVDA", day): {BASE_MS: _qb(BASE_MS, 99.98, 100.00)},
            ("AAPL", day): {BASE_MS + 60_000: _qb(BASE_MS + 60_000, 99.98, 100.00)},
        },
        {},
        {("AAPL", day): _bars_from(30, 385, 100.0)},
        {day: 390},
        None,
        PassiveEntryConfig(mode="IOC_1SHOT_TOUCH"),
        PortfolioEnvelopeConfig(max_concurrent_positions=1, incomplete_exit_policy="mark_incomplete"),
    )
    assert result.incomplete_exits == 1
    assert result.fill_attempts == 1
    assert result.n_trades == 0


@pytest.mark.parametrize("mode", ["IOC_MULTISLICE_12B", "HYBRID_IOC1_PASS_MID_ESC", "IOC_1SHOT_TOUCH"])
@pytest.mark.parametrize("direction", [1, -1])
def test_first_fill_is_protected_before_the_next_minute(mode: str, direction: int) -> None:
    key = ("NVDA", TEST_DATE)
    long = direction == 1
    p = _prop("p", direction=direction, stop_px=99.50 if long else 100.50, target_px=101 if long else 99)
    quotes = {
        BASE_MS: _qb(BASE_MS, 100.00 if long else 99.96, 100.04 if long else 100.00, 100, 100),
        BASE_MS + 5000: _qb(BASE_MS + 5000, 99.45, 99.50) if long else _qb(BASE_MS + 5000, 100.50, 100.55),
        BASE_MS + 10_000: _qb(BASE_MS + 10_000, 99.99, 100.01, 1000, 1000),
    }
    bars = _bars_from(31, 385, 102.0 if long else 98.0)
    row = replay_passive_queue_portfolio(
        "early_stop",
        [TEST_DATE],
        {TEST_DATE: [(BASE_MS - 1, p, 1.0)]},
        {key: quotes},
        {},
        {key: bars},
        {TEST_DATE: 390},
        None,
        PassiveEntryConfig(mode=mode, wait_secs=10),
        PortfolioEnvelopeConfig(),
    )
    assert row.filled_shares_total == 100
    assert row.total_net_pnl_usd < -55
    matched = evaluate_undisplaced_matched_comparison(
        "early_stop", [(TEST_DATE, p, BASE_MS - 1)], {key: quotes}, {}, {key: bars}, {TEST_DATE: 390}
    )
    assert next(r for r in matched if r["label"] == "IOC_MULTISLICE_12B")["totalNetUsd"] < -55


def test_stop_print_prevents_resumed_ioc_slices_even_when_quote_recovered() -> None:
    quotes = {BASE_MS + k * 5000: _qb(BASE_MS + k * 5000, 100.00, 100.04, 100, 100) for k in range(4)}
    # A previous print in the arrival bucket preceded the first fill. The next one triggers the stop.
    crash = _tb(BASE_MS, 100.00, 100.10, 99.25, 100.00, 500)
    result = simulate_entry_execution(
        1,
        400,
        99.50,
        BASE_MS,
        quotes,
        {BASE_MS: crash, BASE_MS + 5000: replace(crash, bucket_start_ms=BASE_MS + 5000)},
        PassiveEntryConfig(mode="IOC_MULTISLICE_12B"),
    )
    assert result.filled_shares == 100
    assert result.working_end_ms == BASE_MS + 10_000
    assert result.stop_invalidated_while_waiting


@pytest.mark.parametrize("first_present", [True, False])
def test_decisions_before_arrival_close_reserve_slots_without_the_future_quote(first_present: bool) -> None:
    first, second = ("NVDA", TEST_DATE), ("AAPL", TEST_DATE)
    q = _qb(BASE_MS, 99.99, 100.01)

    def run(delay: int):
        arr = compute_arrival_bucket_ms(BASE_MS - 1000 + delay)
        return replay_passive_queue_portfolio(
            "pending",
            [TEST_DATE],
            {TEST_DATE: [(BASE_MS - 1000, _prop("a"), 1.0), (BASE_MS - 1000 + delay, _prop("b", symbol="AAPL"), 1.0)]},
            {first: {BASE_MS: q} if first_present else {}, second: {arr: _qb(arr, 99.99, 100.01)}},
            {},
            {first: _bars_from(31, 385, 100.0), second: _bars_from(31, 385, 100.0)},
            {TEST_DATE: 390},
            None,
            PassiveEntryConfig(mode="IOC_1SHOT_TOUCH"),
            PortfolioEnvelopeConfig(max_concurrent_positions=1),
        )

    # An unavailable quote can release the slot only once its absence is observed.
    assert run(1).filled_orders == int(first_present)
    assert run(5999).filled_orders == int(first_present)
    assert run(6000).filled_orders == 1


def test_strict_through_clears_old_fifo_ahead_for_later_touch() -> None:
    quotes = {BASE_MS + k * 5000: _qb(BASE_MS + k * 5000, 100.0, 100.04, 1000, 100) for k in range(3)}
    trades = {
        BASE_MS + 5000: _tb(BASE_MS + 5000, 99.99, 99.99, 99.99, 99.99, 400, 0, 400),
        BASE_MS + 10000: _tb(BASE_MS + 10000, 100.0, 100.0, 100.0, 100.0, 400, 0, 400),
    }
    cfg = PassiveEntryConfig(mode="PASSIVE_JOIN_FIFO", wait_secs=10)
    assert simulate_entry_execution(1, 200, 99.50, BASE_MS, quotes, trades, cfg).filled_shares == 200
    assert (
        simulate_entry_execution(
            1, 200, 99.50, BASE_MS, quotes, trades, replace(cfg, deplete_queue_on_trade_through=True)
        ).filled_shares
        == 0
    )


def test_unpriced_passive_exit_stays_filled_and_obeys_error_policy() -> None:
    # The touch reference reaches its target in m=31. A passive fill in m=31 has no later bars.
    key = ("NVDA", TEST_DATE)
    quotes = {BASE_MS + k * 5000: _qb(BASE_MS + k * 5000, 100.0, 100.04) for k in range(14)}
    at = BASE_MS + 60_000
    trades = {at: _tb(at, 99.99, 99.99, 99.99, 99.99, 1000, 0, 1000)}
    bars = {31: MinuteBar(100.0, 101.70, 99.80, 100.0, 5000.0, 100.0)}

    def run(env: PortfolioEnvelopeConfig):
        return evaluate_adverse_selection_cohort(
            "missing",
            [(TEST_DATE, _prop("p"), BASE_MS - 1)],
            {key: quotes},
            {key: trades},
            {key: bars},
            {TEST_DATE: 390},
            PassiveEntryConfig(mode="PASSIVE_JOIN_FIFO"),
            env,
        )

    with pytest.raises(IncompleteExitError):
        run(PortfolioEnvelopeConfig())
    m = run(PortfolioEnvelopeConfig(incomplete_exit_policy="mark_incomplete"))
    assert (m.filled_count, m.unfilled_count, m.incomplete_exits, m.fill_rate) == (1, 0, 1, 1.0)
    assert m.unfilled_aggr_mean_bps is None and m.filled_passive_mean_bps is None
    assert m.unconditional_passive_bps is None


@pytest.mark.parametrize(("mode", "seconds"), [("IOC_MULTISLICE_3B", 15), ("IOC_MULTISLICE_12B", 60)])
def test_matched_deadline_includes_last_observation_and_excludes_next(mode: str, seconds: int) -> None:
    arrival_close = BASE_MS + 5000
    deadline = arrival_close + seconds * 1000
    quotes = {
        BASE_MS: _qb(BASE_MS, 100.0, 100.04, 100, 1),
        deadline - 5000: _qb(deadline - 5000, 100.0, 100.04, 100, 20),
        deadline: _qb(deadline, 100.0, 100.04, 100, 1000),
    }
    cfg = PassiveEntryConfig(mode=mode)
    result = simulate_entry_execution(1, 200, 99.5, BASE_MS, quotes, {}, cfg)
    assert result.filled_shares == 21
    assert result.working_end_ms == result.last_fill_ms == deadline
    passive = simulate_entry_execution(
        1,
        200,
        99.5,
        BASE_MS,
        quotes,
        {},
        PassiveEntryConfig(
            mode="PASSIVE_JOIN_FIFO", wait_secs=seconds, require_live_quote_each_bucket=False, max_quote_age_ms=60_000
        ),
    )
    assert passive.working_end_ms == deadline


def test_resting_stop_bucket_protects_the_same_bucket_fill() -> None:
    q = {BASE_MS: _qb(BASE_MS, 100.0, 100.04), BASE_MS + 5000: _qb(BASE_MS + 5000, 99.20, 99.24)}
    t = {BASE_MS + 5000: _tb(BASE_MS + 5000, 100.0, 100.01, 99.20, 99.25, 400)}
    cfg = PassiveEntryConfig(mode="PASSIVE_JOIN_ESC_IOC", wait_secs=5)
    f = simulate_entry_execution(1, 500, 99.50, BASE_MS, q, t, cfg)
    assert f.filled_shares == 100 and f.escalated_shares == 0
    assert f.stop_invalidated_while_waiting and f.working_stop_price == 99.20
    key = ("NVDA", TEST_DATE)
    metrics = evaluate_adverse_selection_cohort(
        "stop",
        [(TEST_DATE, _prop("p"), BASE_MS - 1)],
        {key: q},
        {key: t},
        {key: _bars_from(31, 385, 102.0)},
        {TEST_DATE: 390},
        cfg,
    )
    assert metrics.filled_count == 1 and metrics.incomplete_exits == 0
    assert metrics.filled_passive_mean_bps is not None and metrics.filled_passive_mean_bps < -80


def test_pending_order_reserves_collateral_before_quote_arrival() -> None:
    # Two slots, but the first receipt reserves all funding until its missing quote is observed.
    key = ("AAPL", TEST_DATE)
    result = replay_passive_queue_portfolio(
        "pending_cap",
        [TEST_DATE],
        {TEST_DATE: [(BASE_MS - 1000, _prop("a"), 1.0), (BASE_MS - 999, _prop("b", symbol="AAPL"), 1.0)]},
        {key: {BASE_MS: _qb(BASE_MS, 99.99, 100.01)}},
        {},
        {key: _bars_from(31, 385, 100.0)},
        {TEST_DATE: 390},
        None,
        PassiveEntryConfig(mode="IOC_1SHOT_TOUCH"),
        PortfolioEnvelopeConfig(starting_equity_usd=50_000, max_concurrent_positions=2),
    )
    assert result.fill_attempts == result.filled_orders == 0


def test_arrival_cannot_expand_receipt_quantity_after_favorable_price_move() -> None:
    key = ("NVDA", TEST_DATE)
    result = replay_passive_queue_portfolio(
        "pending_qty",
        [TEST_DATE],
        {TEST_DATE: [(BASE_MS - 1, _prop("a", stop_px=98.0), 1.0)]},
        {key: {BASE_MS: _qb(BASE_MS, 98.99, 99.0, 1500, 1500)}},
        {},
        {key: _bars_from(31, 385, 100.0)},
        {TEST_DATE: 390},
        None,
        PassiveEntryConfig(mode="IOC_1SHOT_TOUCH"),
        PortfolioEnvelopeConfig(starting_equity_usd=50_000),
    )
    assert result.filled_shares_total == 250


def test_wait_for_tight_quote_recovers_wide_arrival_and_aborts_on_stop() -> None:
    quotes = {
        BASE_MS: _qb(BASE_MS, 99.875, 100.125, 500, 500),
        BASE_MS + 5_000: _qb(BASE_MS + 5_000, 99.985, 100.015, 500, 500),
    }
    trades = {BASE_MS: _tb(BASE_MS, 100.0, 100.01, 99.99, 100.0, 1_000)}

    # Default behavior rejects wide arrival immediately.
    off_fill = simulate_entry_execution(
        1, 100, 99.0, BASE_MS, quotes, trades, PassiveEntryConfig(mode="IOC_MULTISLICE_12B", max_spread_bps=15.0)
    )
    assert off_fill.filled_shares == 0
    assert off_fill.arrival_rejected_reason == "ARRIVAL_SPREAD_EXCEEDS_CAP"

    # Opt-in wait_for_tight_quote fills causally on bucket 1 once spread recovers <= 15bp.
    on_fill = simulate_entry_execution(
        1,
        100,
        99.0,
        BASE_MS,
        quotes,
        trades,
        PassiveEntryConfig(mode="IOC_MULTISLICE_12B", max_spread_bps=15.0, wait_for_tight_quote=True),
    )
    assert on_fill.filled_shares == 100
    assert on_fill.avg_fill_price == pytest.approx(100.015)
    assert on_fill.arrival_touch_price == pytest.approx(100.015)
    assert on_fill.first_fill_ms == BASE_MS + 10_000

    # Stop breach while waiting cancels with 0 fills before a later tight quote.
    quotes_stop = {
        BASE_MS: _qb(BASE_MS, 99.875, 100.125, 500, 500),
        BASE_MS + 5_000: _qb(BASE_MS + 5_000, 98.90, 98.92, 500, 500),
        BASE_MS + 10_000: _qb(BASE_MS + 10_000, 99.985, 100.015, 500, 500),
    }
    stop_fill = simulate_entry_execution(
        1,
        100,
        99.0,
        BASE_MS,
        quotes_stop,
        trades,
        PassiveEntryConfig(mode="IOC_MULTISLICE_12B", max_spread_bps=15.0, wait_for_tight_quote=True),
    )
    assert stop_fill.filled_shares == 0
    assert stop_fill.stop_invalidated_while_waiting is True
    assert stop_fill.arrival_rejected_reason == "STOP_BREACHED_WAITING_QUOTE"
    assert stop_fill.working_end_ms == BASE_MS + 10_000


def test_wait_for_tight_quote_portfolio_reservation_causality() -> None:
    p1 = _prop("first", symbol="NVDA", stop_px=99.0)
    p2 = replace(_prop("second", symbol="AAPL", stop_px=99.0), cluster="TECH")
    cands = {TEST_DATE: [(BASE_MS - 1_000, p1, 1.0), (BASE_MS + 6_000, p2, 1.0)]}
    q_fill = {
        ("NVDA", TEST_DATE): {
            BASE_MS: _qb(BASE_MS, 99.80, 100.20, 500, 500),
            BASE_MS + 10_000: _qb(BASE_MS + 10_000, 99.99, 100.01, 500, 500),
        },
        ("AAPL", TEST_DATE): {BASE_MS + 10_000: _qb(BASE_MS + 10_000, 99.99, 100.01, 500, 500)},
    }
    q_miss = {
        ("NVDA", TEST_DATE): {BASE_MS: _qb(BASE_MS, 99.80, 100.20, 500, 500)},
        ("AAPL", TEST_DATE): {BASE_MS + 10_000: _qb(BASE_MS + 10_000, 99.99, 100.01, 500, 500)},
    }
    bars = {("NVDA", TEST_DATE): _bars_from(31, 385, 100.0), ("AAPL", TEST_DATE): _bars_from(31, 385, 100.0)}
    env = PortfolioEnvelopeConfig(starting_equity_usd=93_005.28, max_concurrent_positions=1)
    cfg = PassiveEntryConfig(mode="IOC_MULTISLICE_12B", max_spread_bps=15.0, wait_for_tight_quote=True)

    s_fill = replay_passive_queue_portfolio(
        "fill", [TEST_DATE], cands, q_fill, {}, bars, {TEST_DATE: 390}, None, cfg, env
    )
    s_miss = replay_passive_queue_portfolio(
        "miss", [TEST_DATE], cands, q_miss, {}, bars, {TEST_DATE: 390}, None, cfg, env
    )
    assert s_fill.filled_orders == 1
    assert s_miss.filled_orders == 0


def test_early_inflection_uncapped_runner_vs_extended_target() -> None:
    bars = _bars_from(31, 385, 100.0)
    bars[32] = MinuteBar(101.0, 102.0, 100.9, 101.8, 10_000.0, 101.5)
    for m in range(33, 386):
        bars[m] = MinuteBar(105.0, 105.1, 104.9, 105.0, 10_000.0, 105.0)
    env = PortfolioEnvelopeConfig(
        use_breadth_flip_exit=False,
        target_extension_multiplier=1.5,
        early_inflection_setup_noul_ceiling=0.80,
    )
    p_early = replace(_prop("early", entry_px=100.0, stop_px=99.0, target_px=101.0), setup_noul=0.75)
    p_ext = replace(_prop("ext", entry_px=100.0, stop_px=99.0, target_px=101.0), setup_noul=0.85)

    px_e, _, _, rsn_e = _simulate_1m_exit(p_early, 100.0, BASE_MS + 5_000, bars, TEST_DATE, 390, env, 0.0, None)
    px_x, _, _, rsn_x = _simulate_1m_exit(p_ext, 100.0, BASE_MS + 5_000, bars, TEST_DATE, 390, env, 0.0, None)
    assert rsn_e == "TIME" and px_e == pytest.approx(105.0)
    assert rsn_x == "TARGET" and px_x == pytest.approx(101.5)


def test_borrow_and_request_cost_deduction_and_limit_overrides() -> None:
    idle_date = "2026-11-27"
    p_short = _prop("s", direction=-1, entry_px=100.0, stop_px=101.0, target_px=99.0)
    p_long = _prop("l", direction=1, entry_px=100.0, stop_px=99.0, target_px=101.0)
    quotes = {("NVDA", TEST_DATE): {BASE_MS: _qb(BASE_MS, 99.99, 100.01, 500, 500)}}
    bars = {("NVDA", TEST_DATE): _bars_from(31, 385, 100.0)}
    env_noborrow = PortfolioEnvelopeConfig(
        starting_equity_usd=93_005.28,
        max_symbol_usd_override=36_000.0,
        risk_budget_bps_override=70.0,
        borrow_bps_per_short_entry=0.0,
        request_cost_usd=0.0,
    )
    env_cost = replace(env_noborrow, borrow_bps_per_short_entry=1.0, request_cost_usd=0.001)
    assert env_cost.limits()[2] == pytest.approx(36_000.0)
    assert env_cost.limits()[4] == pytest.approx(70.0)

    cfg = PassiveEntryConfig(mode="IOC_1SHOT_TOUCH", exit_slip_bps=0.0)
    reqs = {TEST_DATE: 100, idle_date: 50}
    s0 = replay_passive_queue_portfolio(
        "s0",
        [TEST_DATE, idle_date],
        {TEST_DATE: [(BASE_MS - 1, p_short, 1.0)]},
        quotes,
        {},
        bars,
        {TEST_DATE: 390, idle_date: 210},
        None,
        cfg,
        env_noborrow,
    )
    s1 = replay_passive_queue_portfolio(
        "s1",
        [TEST_DATE, idle_date],
        {TEST_DATE: [(BASE_MS - 1, p_short, 1.0)]},
        quotes,
        {},
        bars,
        {TEST_DATE: 390, idle_date: 210},
        None,
        cfg,
        env_cost,
        request_counts_by_date=reqs,
    )
    l0 = replay_passive_queue_portfolio(
        "l0",
        [TEST_DATE, idle_date],
        {TEST_DATE: [(BASE_MS - 1, p_long, 1.0)]},
        quotes,
        {},
        bars,
        {TEST_DATE: 390, idle_date: 210},
        None,
        cfg,
        env_noborrow,
    )
    l1 = replay_passive_queue_portfolio(
        "l1",
        [TEST_DATE, idle_date],
        {TEST_DATE: [(BASE_MS - 1, p_long, 1.0)]},
        quotes,
        {},
        bars,
        {TEST_DATE: 390, idle_date: 210},
        None,
        cfg,
        env_cost,
        request_counts_by_date=reqs,
    )
    expected_borrow = s1.filled_shares_total * 99.99 * 1e-4
    assert s0.total_net_pnl_usd - s1.total_net_pnl_usd == pytest.approx(expected_borrow + 0.15, abs=1e-3)
    assert l0.total_net_pnl_usd - l1.total_net_pnl_usd == pytest.approx(0.15, abs=1e-3)
    assert s1.daily_pnls[1] == pytest.approx(-0.05)


def test_default_flags_preserve_exact_baseline_behavior() -> None:
    cfg = PassiveEntryConfig(mode="IOC_MULTISLICE_12B")
    env = PortfolioEnvelopeConfig()
    assert cfg.wait_for_tight_quote is False
    assert cfg.max_entry_drift_bps is None
    assert cfg.reject_entry_past_target is False
    assert env.early_inflection_setup_noul_ceiling is None
    assert env.borrow_bps_per_short_entry == 0.0
    assert env.request_cost_usd == 0.0
    assert env.max_symbol_usd_override is None
    assert env.risk_budget_bps_override is None
    assert env.allow_intraday_profit_reuse is True


def test_wait_for_tight_quote_uses_portfolio_stop_floor_on_recovery() -> None:
    # Long approved at $100 with $99 stop and 50bp envelope floor.
    # Bucket 0 is wide (>15bp); bucket 1 recovers at ask=$99.21 (~21.17bp stop distance < 50bp).
    key = ("NVDA", TEST_DATE)
    p = _prop("floor_probe", entry_px=100.0, stop_px=99.0, target_px=101.0)
    quotes = {
        key: {
            BASE_MS: _qb(BASE_MS, 99.80, 100.20, 500, 500),
            BASE_MS + 5_000: _qb(BASE_MS + 5_000, 99.19, 99.21, 500, 500),
        }
    }
    bars = {key: _bars_from(31, 385, 100.0)}
    cfg = PassiveEntryConfig(mode="IOC_MULTISLICE_12B", max_spread_bps=15.0, wait_for_tight_quote=True)
    env_50bp = PortfolioEnvelopeConfig(starting_equity_usd=93_005.28, min_effective_stop_bps=50.0)
    env_15bp = PortfolioEnvelopeConfig(starting_equity_usd=93_005.28, min_effective_stop_bps=15.0)

    s_50 = replay_passive_queue_portfolio(
        "floor50",
        [TEST_DATE],
        {TEST_DATE: [(BASE_MS - 1_000, p, 1.0)]},
        quotes,
        {},
        bars,
        {TEST_DATE: 390},
        None,
        cfg,
        env_50bp,
    )
    s_15 = replay_passive_queue_portfolio(
        "floor15",
        [TEST_DATE],
        {TEST_DATE: [(BASE_MS - 1_000, p, 1.0)]},
        quotes,
        {},
        bars,
        {TEST_DATE: 390},
        None,
        cfg,
        env_15bp,
    )
    assert s_50.filled_orders == 0
    assert s_15.filled_orders == 1


@dataclass(frozen=True)
class _UnboundCapTestEnv(PortfolioEnvelopeConfig):
    """Test helper allowing fund_room to bind directly without net/gross/sym caps interfering."""

    _bp_mult: float | None = None
    _max_open_risk_bps: float = 5000.0
    _risk_budget_bps: float = 2500.0

    def limits(self) -> tuple[float, float, float, float, float, float | None]:
        eq = self.starting_equity_usd
        mult = self._bp_mult if self._bp_mult is not None else 1.0
        return (
            eq * 2.0 * mult,
            eq * 2.0 * mult,
            eq * 2.0 * mult,
            self._max_open_risk_bps,
            self._risk_budget_bps,
            self._bp_mult,
        )


def test_keep_decision_res_clamps_to_shrunk_cash_collateral_and_risk() -> None:
    eq0 = 100_000.0
    # 1) 1x cash overspend repro (mirrors payproof): short A gaps to $300.02 inside B's arrival window.
    p_a = replace(_prop("A", symbol="AAPL", direction=-1, entry_px=100.0, stop_px=105.0, target_px=80.0), cluster="C1")
    p_b = replace(_prop("B", symbol="MSFT", direction=1, entry_px=100.0, stop_px=80.0, target_px=140.0), cluster="C2")
    p_a = replace(p_a, prior_bar_volume=100_000.0)
    p_b = replace(p_b, prior_bar_volume=100_000.0)
    ev_a = BASE_MS - 4_000  # arr=BASE_MS, obs=BASE_MS+5s
    ev_b = BASE_MS + 6_000  # arr=BASE_MS+10s, obs=BASE_MS+15s
    quotes = {
        ("AAPL", TEST_DATE): {
            BASE_MS: _qb(BASE_MS, 100.00, 100.02, bsz=10_000, asz=10_000),
            BASE_MS + 5_000: _qb(BASE_MS + 5_000, 300.00, 300.02, bsz=10_000, asz=10_000),
        },
        ("MSFT", TEST_DATE): {
            # Missing arrival quote at BASE_MS+10s; recovers tight quote at BASE_MS+15s.
            BASE_MS + 15_000: _qb(BASE_MS + 15_000, 99.98, 100.00, bsz=10_000, asz=10_000),
        },
    }
    bars = {
        ("AAPL", TEST_DATE): _bars_from(30, 385, 100.0),
        ("MSFT", TEST_DATE): _bars_from(30, 385, 100.0),
    }
    cfg = PassiveEntryConfig(
        mode="IOC_MULTISLICE_12B", extra_aggressive_slip_bps=0.0, exit_slip_bps=0.0, wait_for_tight_quote=True
    )
    env_1x = _UnboundCapTestEnv(starting_equity_usd=eq0, use_breadth_flip_exit=False, hard_halt_drawdown_bps=5000.0)
    s_1x = replay_passive_queue_portfolio(
        "clamp_1x",
        [TEST_DATE],
        {TEST_DATE: [(ev_a, p_a, 0.02), (ev_b, p_b, 1.0)]},
        quotes,
        {},
        bars,
        {TEST_DATE: 390},
        None,
        cfg,
        env_1x,
    )
    # A fills 100 sh, loses ~$20,002 -> remaining cash ~$79,998 -> B clamped from 850 sh to 799 sh.
    assert s_1x.filled_shares_total == 100 + 799

    # 2) 4x Reg-T loss shrink: cap_base drops from $400k (minus $15k col = $385k) to ~$319,992.
    env_4x = _UnboundCapTestEnv(
        starting_equity_usd=eq0,
        use_breadth_flip_exit=False,
        hard_halt_drawdown_bps=5000.0,
        _bp_mult=4.0,
        _max_open_risk_bps=10_000.0,
        _risk_budget_bps=10_000.0,
    )
    s_4x = replay_passive_queue_portfolio(
        "clamp_4x",
        [TEST_DATE],
        {TEST_DATE: [(ev_a, p_a, 0.005), (ev_b, p_b, 1.0)]},
        quotes,
        {},
        bars,
        {TEST_DATE: 390},
        None,
        cfg,
        env_4x,
    )
    # A fills 100 sh @ $100 (risk $500 = 0.005 * 100k), loses ~$20,002 -> cap_base = ~$319,992 -> B <= 3199 sh.
    assert s_4x.filled_shares_total == 100 + 3199

    # 3) Clamping under realized loss applies to delayed IOC even when recovery quote has a different spread.
    # Also verify under 1x cash when Order B has a WIDE (not missing) arrival quote that recovers at +5s.
    quotes_wide = {
        ("AAPL", TEST_DATE): quotes[("AAPL", TEST_DATE)],
        ("MSFT", TEST_DATE): {
            BASE_MS + 10_000: _qb(BASE_MS + 10_000, 99.50, 100.50, bsz=10_000, asz=10_000),  # 100bp wide
            BASE_MS + 15_000: _qb(BASE_MS + 15_000, 99.98, 100.00, bsz=10_000, asz=10_000),
        },
    }
    s_wide = replay_passive_queue_portfolio(
        "clamp_1x_wide",
        [TEST_DATE],
        {TEST_DATE: [(ev_a, p_a, 0.02), (ev_b, p_b, 1.0)]},
        quotes_wide,
        {},
        bars,
        {TEST_DATE: 390},
        None,
        cfg,
        env_1x,
    )
    assert s_wide.filled_shares_total == 100 + 799


def test_entry_drift_collar_and_past_target_guard_matched_across_wtq_and_nowtq() -> None:
    arr_ms = BASE_MS
    # Long: +26bp adverse chase (100.26 vs proxy 100.0) and quote past target (100.50 vs 100.40).
    q_long_drift = {
        arr_ms: _qb(arr_ms, 99.50, 100.50, bsz=1000, asz=1000),
        arr_ms + 5_000: _qb(arr_ms + 5_000, 100.24, 100.26, bsz=1000, asz=1000),
    }
    q_long_tgt = {
        arr_ms: _qb(arr_ms, 99.50, 100.50, bsz=1000, asz=1000),
        arr_ms + 5_000: _qb(arr_ms + 5_000, 100.48, 100.50, bsz=1000, asz=1000),
    }
    q_long_ok = {
        arr_ms: _qb(arr_ms, 99.50, 100.50, bsz=1000, asz=1000),
        arr_ms + 5_000: _qb(arr_ms + 5_000, 100.08, 100.10, bsz=1000, asz=1000),
    }
    # Short: -26bp adverse chase (99.74 vs proxy 100.0) and quote past target (99.50 vs 99.60).
    q_short_drift = {
        arr_ms: _qb(arr_ms, 99.50, 100.50, bsz=1000, asz=1000),
        arr_ms + 5_000: _qb(arr_ms + 5_000, 99.74, 99.76, bsz=1000, asz=1000),
    }
    q_short_tgt = {
        arr_ms: _qb(arr_ms, 99.50, 100.50, bsz=1000, asz=1000),
        arr_ms + 5_000: _qb(arr_ms + 5_000, 99.50, 99.52, bsz=1000, asz=1000),
    }

    for wtq in (True, False):
        cfg = PassiveEntryConfig(
            mode="IOC_MULTISLICE_12B", extra_aggressive_slip_bps=0.0, wait_for_tight_quote=wtq, max_entry_drift_bps=25.0
        )
        # Direct checks for both WTQ and NOWTQ on tight arrivals when NOWTQ, wide arrivals when WTQ.
        if wtq:
            assert (
                simulate_entry_execution(
                    1, 100, 99.0, arr_ms, q_long_drift, {}, cfg, entry_proxy_usd=100.0
                ).filled_shares
                == 0
            )
            assert (
                simulate_entry_execution(
                    1, 100, 99.0, arr_ms, q_long_tgt, {}, cfg, entry_proxy_usd=100.0, target_price_usd=100.40
                ).filled_shares
                == 0
            )
            assert (
                simulate_entry_execution(
                    1, 100, 99.0, arr_ms, q_long_ok, {}, cfg, entry_proxy_usd=100.0, target_price_usd=100.40
                ).filled_shares
                == 100
            )
            assert (
                simulate_entry_execution(
                    -1, 100, 101.0, arr_ms, q_short_drift, {}, cfg, entry_proxy_usd=100.0
                ).filled_shares
                == 0
            )
            assert (
                simulate_entry_execution(
                    -1, 100, 101.0, arr_ms, q_short_tgt, {}, cfg, entry_proxy_usd=100.0, target_price_usd=99.60
                ).filled_shares
                == 0
            )
        else:
            q_tight_drift = {arr_ms: _qb(arr_ms, 100.24, 100.26, bsz=1000, asz=1000)}
            # Within +25bp collar (+20bp), yet past target 100.15 -> triggers ARRIVAL_PAST_TARGET.
            q_tight_tgt = {arr_ms: _qb(arr_ms, 100.18, 100.20, bsz=1000, asz=1000)}
            r_d = simulate_entry_execution(1, 100, 99.0, arr_ms, q_tight_drift, {}, cfg, entry_proxy_usd=100.0)
            r_t = simulate_entry_execution(
                1, 100, 99.0, arr_ms, q_tight_tgt, {}, cfg, entry_proxy_usd=100.0, target_price_usd=100.15
            )
            assert r_d.filled_shares == 0 and r_d.arrival_rejected_reason == "ARRIVAL_DRIFT_EXCEEDS_CAP"
            assert r_t.filled_shares == 0 and r_t.arrival_rejected_reason == "ARRIVAL_PAST_TARGET"

            # Follow-up IOC slice past collar or past target is also skipped on NOWTQ.
            q_follow = {
                arr_ms: _qb(arr_ms, 99.98, 100.00, bsz=40, asz=40),
                arr_ms + 5_000: _qb(arr_ms + 5_000, 100.24, 100.26, bsz=100, asz=100),  # +26bp > 25bp
                arr_ms + 10_000: _qb(arr_ms + 10_000, 100.40, 100.42, bsz=100, asz=100),  # past 100.40 target
                arr_ms + 15_000: _qb(arr_ms + 15_000, 100.08, 100.10, bsz=100, asz=100),  # allowed
            }
            r_f = simulate_entry_execution(
                1, 100, 99.0, arr_ms, q_follow, {}, cfg, entry_proxy_usd=100.0, target_price_usd=100.40
            )
            assert r_f.filled_shares == 100
            assert r_f.last_fill_ms == arr_ms + 20_000

    # Portfolio-level checks: matched constraints reject out-of-collar & past-target on both WTQ and NOWTQ.
    p_chase = _prop("chase", entry_px=100.0, stop_px=99.0, target_px=101.0)
    p_past = _prop("past", entry_px=100.0, stop_px=99.0, target_px=100.20)
    q_chase = {("NVDA", TEST_DATE): {arr_ms: _qb(arr_ms, 100.24, 100.26, bsz=1000, asz=1000)}}
    q_past = {("NVDA", TEST_DATE): {arr_ms: _qb(arr_ms, 100.20, 100.22, bsz=1000, asz=1000)}}
    bars = {("NVDA", TEST_DATE): _bars_from(30, 385, 100.0)}
    env = PortfolioEnvelopeConfig(use_breadth_flip_exit=False)

    for wtq in (True, False):
        cfg_p = PassiveEntryConfig(
            mode="IOC_MULTISLICE_12B",
            extra_aggressive_slip_bps=0.0,
            wait_for_tight_quote=wtq,
            max_entry_drift_bps=25.0,
            reject_entry_past_target=True,
        )
        s_ch = replay_passive_queue_portfolio(
            "ch",
            [TEST_DATE],
            {TEST_DATE: [(BASE_MS - 1_000, p_chase, 1.0)]},
            q_chase,
            {},
            bars,
            {TEST_DATE: 390},
            None,
            cfg_p,
            env,
        )
        s_pa = replay_passive_queue_portfolio(
            "pa",
            [TEST_DATE],
            {TEST_DATE: [(BASE_MS - 1_000, p_past, 1.0)]},
            q_past,
            {},
            bars,
            {TEST_DATE: 390},
            None,
            cfg_p,
            env,
        )
        assert s_ch.filled_orders == 0
        assert s_pa.filled_orders == 0

    # Kwarg override matches PassiveEntryConfig.max_entry_drift_bps.
    cfg_nokw = PassiveEntryConfig(mode="IOC_MULTISLICE_12B", wait_for_tight_quote=True)
    s_kw = replay_passive_queue_portfolio(
        "kw",
        [TEST_DATE],
        {TEST_DATE: [(BASE_MS - 1_000, p_chase, 1.0)]},
        q_chase,
        {},
        bars,
        {TEST_DATE: 390},
        None,
        cfg_nokw,
        env,
        max_entry_drift_bps=25.0,
    )
    assert s_kw.filled_orders == 0
    # WTQ enforces past-target guard even when reject_entry_past_target=False.
    s_wtq_tgt = replay_passive_queue_portfolio(
        "wtq_tgt",
        [TEST_DATE],
        {TEST_DATE: [(BASE_MS - 1_000, p_past, 1.0)]},
        q_past,
        {},
        bars,
        {TEST_DATE: 390},
        None,
        cfg_nokw,
        env,
    )
    assert s_wtq_tgt.filled_orders == 0


@pytest.mark.parametrize("bad_kind", ["missing", "wide", "zero_size", "out_of_collar"])
def test_bad_arrival_quote_aborts_on_arrival_bucket_trade_stop_breach(bad_kind: str) -> None:
    arr_ms = BASE_MS
    quotes: dict[int, QuoteBar] = {
        arr_ms + 5_000: _qb(arr_ms + 5_000, 99.98, 100.00, bsz=1000, asz=1000),
    }
    if bad_kind == "wide":
        quotes[arr_ms] = _qb(arr_ms, 99.50, 100.50, bsz=1000, asz=1000)
    elif bad_kind == "zero_size":
        quotes[arr_ms] = _qb(arr_ms, 99.98, 100.00, bsz=1000, asz=0)
    elif bad_kind == "out_of_collar":
        quotes[arr_ms] = _qb(arr_ms, 100.28, 100.30, bsz=1000, asz=1000)
    trades = {arr_ms: _tb(arr_ms, 99.50, 100.00, 98.50, 99.50, 500)}
    cfg = PassiveEntryConfig(
        mode="IOC_MULTISLICE_12B",
        extra_aggressive_slip_bps=0.0,
        wait_for_tight_quote=True,
        max_entry_drift_bps=25.0,
    )
    res = simulate_entry_execution(1, 100, 99.0, arr_ms, quotes, trades, cfg, entry_proxy_usd=100.0)
    assert res.filled_shares == 0
    assert res.stop_invalidated_while_waiting is True
    assert res.arrival_rejected_reason == "STOP_BREACHED_WAITING_QUOTE"
    assert res.working_end_ms == arr_ms + 5_000

    # Portfolio replay also aborts on arrival-bucket trade stop breach and frees the slot for a later candidate.
    p1 = _prop("bad1", symbol="NVDA", entry_px=100.0, stop_px=99.0, target_px=102.0)
    p2 = replace(_prop("ok2", symbol="AAPL", entry_px=100.0, stop_px=99.0, target_px=102.0), cluster="TECH")
    port_quotes = {
        ("NVDA", TEST_DATE): quotes,
        ("AAPL", TEST_DATE): {arr_ms + 10_000: _qb(arr_ms + 10_000, 99.98, 100.00, bsz=1000, asz=1000)},
    }
    port_trades = {("NVDA", TEST_DATE): trades}
    bars = {("NVDA", TEST_DATE): _bars_from(30, 385, 100.0), ("AAPL", TEST_DATE): _bars_from(30, 385, 100.0)}
    s = replay_passive_queue_portfolio(
        f"bad_{bad_kind}",
        [TEST_DATE],
        {TEST_DATE: [(BASE_MS - 1_000, p1, 1.0), (BASE_MS + 6_000, p2, 1.0)]},
        port_quotes,
        port_trades,
        bars,
        {TEST_DATE: 390},
        None,
        cfg,
        PortfolioEnvelopeConfig(max_concurrent_positions=1, use_breadth_flip_exit=False),
    )
    assert s.fill_attempts == 1
    assert s.filled_orders == 1


def test_configured_request_cost_fails_closed_on_missing_or_invalid_counts() -> None:
    idle_date = "2026-11-27"
    dates = [TEST_DATE, idle_date]
    env = PortfolioEnvelopeConfig(request_cost_usd=0.001)
    cfg = PassiveEntryConfig(mode="IOC_1SHOT_TOUCH")

    closes = {TEST_DATE: 390, idle_date: 210}
    with pytest.raises(ValueError, match="required"):
        replay_passive_queue_portfolio(
            "none", dates, {}, {}, {}, {}, closes, None, cfg, env, request_counts_by_date=None
        )

    with pytest.raises(ValueError, match="missing"):
        replay_passive_queue_portfolio(
            "miss_idle", dates, {}, {}, {}, {}, closes, None, cfg, env, request_counts_by_date={TEST_DATE: 10}
        )

    with pytest.raises(ValueError, match="missing"):
        replay_passive_queue_portfolio(
            "none_idle",
            dates,
            {},
            {},
            {},
            {},
            closes,
            None,
            cfg,
            env,
            request_counts_by_date={TEST_DATE: 10, idle_date: None},
        )

    with pytest.raises(ValueError, match="non-negative integer"):
        replay_passive_queue_portfolio(
            "neg", dates, {}, {}, {}, {}, closes, None, cfg, env, request_counts_by_date={TEST_DATE: -1, idle_date: 0}
        )

    with pytest.raises(ValueError, match="non-negative integer"):
        replay_passive_queue_portfolio(
            "bool",
            dates,
            {},
            {},
            {},
            {},
            closes,
            None,
            cfg,
            env,
            request_counts_by_date={TEST_DATE: True, idle_date: 0},
        )

    s = replay_passive_queue_portfolio(
        "ok", dates, {}, {}, {}, {}, closes, None, cfg, env, request_counts_by_date={TEST_DATE: 10, idle_date: 0}
    )
    assert s.daily_pnls == pytest.approx([-0.01, 0.0])


def test_load_jev_request_counts_by_date_distinguishes_request_ids_from_proposals(tmp_path: Path) -> None:
    # Conflicting duplicate loader removed from passive_entry_queue.
    assert not hasattr(passive_entry_queue, "load_jev_request_counts_by_date")

    hdr = "request_id\tsymbol\tobserved_at\tjev_completed_at\tjev_status\tproposals_json\n"
    multi_props = json.dumps([{"proposalId": "p1"}, {"proposalId": "p2"}, {"proposalId": "p3"}])
    rows = [
        # 1 request_id with 3 proposals -> counts as 1 unique request_id.
        f"req1\tNVDA\t2026-11-18T15:00:00Z\t2026-11-18T15:00:01Z\tRECEIVED\t{multi_props}\n",
        # Duplicate request_id row -> still 1.
        f"req1\tNVDA\t2026-11-18T15:00:00Z\t2026-11-18T15:00:01Z\tRECEIVED\t{multi_props}\n",
        # FAILED row on same date -> excluded by default, included when requested (uses observed_at fallback).
        "req2\tAAPL\t2026-11-18T15:05:00Z\t\tFAILED\t[]\n",
        # Crypto symbol -> excluded by default.
        "req3\tETH/USD\t2026-11-18T15:10:00Z\t2026-11-18T15:10:01Z\tRECEIVED\t[]\n",
        # UTC midnight+30m falls on 2026-11-17 in America/New_York!
        "req4\tNVDA\t2026-11-18T00:30:00Z\t2026-11-18T00:30:01Z\tRECEIVED\t[]\n",
    ]
    tsv_path = tmp_path / "receipts.tsv"
    tsv_path.write_text(hdr + "".join(rows), encoding="utf-8")
    gz_path = tmp_path / "receipts.tsv.gz"
    with gzip.open(gz_path, "wt", encoding="utf-8") as fh:
        fh.write(hdr + "".join(rows))

    dates = ["2026-11-17", "2026-11-18", "2026-11-27"]
    for path in (tsv_path, gz_path):
        # Default: RECEIVED only, crypto excluded, unobserved date 2026-11-27 strictly omitted.
        default_counts = load_jev_request_counts_by_date(path, dates=dates)
        assert default_counts == {"2026-11-17": 1, "2026-11-18": 1}
        assert "2026-11-27" not in default_counts

        assert load_jev_request_counts_by_date(
            path, dates=dates, symbols={"NVDA", "AAPL"}, statuses={"RECEIVED", "FAILED"}
        ) == {
            "2026-11-17": 1,
            "2026-11-18": 2,
        }
        assert load_jev_request_counts_by_date(path, dates=dates, symbols={"NVDA", "AAPL"}, statuses={"RECEIVED"}) == {
            "2026-11-17": 1,
            "2026-11-18": 1,
        }

        # Feeding raw loader output directly into replay fails closed on unobserved 2026-11-27.
        with pytest.raises(ValueError, match=r"request_counts_by_date.*2026-11-27"):
            replay_passive_queue_portfolio(
                "raw_missing",
                dates,
                {},
                {},
                {},
                {},
                {"2026-11-17": 390, "2026-11-18": 390, "2026-11-27": 210},
                None,
                PassiveEntryConfig(mode="IOC_1SHOT_TOUCH"),
                PortfolioEnvelopeConfig(request_cost_usd=0.001),
                request_counts_by_date=default_counts,
            )

    bad_path = tmp_path / "bad_receipts.tsv"
    bad_path.write_text(hdr + "\tNVDA\t2026-11-18T15:00:00Z\t\tRECEIVED\t[]\n", encoding="utf-8")
    with pytest.raises(ValueError, match="missing request_id"):
        load_jev_request_counts_by_date(bad_path, dates=["2026-11-18"])


def test_spendable_capital_parity_between_1m_and_5s_long_and_short() -> None:
    eq0 = 93_005.28
    day = TEST_DATE
    ev_ms = BASE_MS - 1_000
    # 1m bar volume large enough to never bind; wide stop so notional/funding binds strictly.
    # For LONG @ $100: funding cap = $93,005.28 -> 930 sh.
    # For SHORT @ $100 (1.5x collateral): funding cap = $93,005.28 / 1.5 = $62,003.52 -> 620 sh.
    for direction, expected_sh in ((1, 930), (-1, 620)):
        stop_px = 99.80 if direction == 1 else 100.20
        tgt_px = 105.00 if direction == 1 else 95.00
        p = replace(
            _prop(
                f"PAR_{direction}",
                symbol="AAPL",
                direction=direction,
                entry_px=100.0,
                stop_px=stop_px,
                target_px=tgt_px,
                entry_min=31,
            ),
            session_date=day,
            decision_minute=29.983333,
            cluster="C1",
            prior_bar_volume=100_000.0,
        )
        bars = {(p.symbol, day): _bars_from(0, 385, 100.0)}
        bid_px, ask_px = (99.98, 100.00) if direction == 1 else (100.00, 100.02)
        quotes = {(p.symbol, day): {BASE_MS: _qb(BASE_MS, bid_px, ask_px, bsz=10_000, asz=10_000)}}
        c_cfg = CompoundReplayConfig(
            starting_equity_usd=eq0,
            slippage_bps_per_side=0.0,
            max_gross_weight=1.80,
            max_net_weight=1.00,
            max_position_weight=1.00,
            max_open_risk_bps=400.0,
            risk_budget_bps=250.0,
            buying_power_multiplier=1.0,
            allow_intraday_profit_reuse=False,
        )
        r_1m = replay_compound_portfolio(
            {day: [p]}, [day], bars, lambda *_: 1.0, c_cfg, session_close_minutes_by_date={day: 390}
        )
        assert len(r_1m.replay.trades) == 1
        assert r_1m.replay.trades[0].shares == expected_sh
        assert r_1m.peak_bp_used_usd <= eq0 + 1e-9

        p_env = PortfolioEnvelopeConfig(
            starting_equity_usd=eq0,
            envelope="conservative_v6",
            use_breadth_flip_exit=False,
            risk_budget_bps_override=250.0,
            allow_intraday_profit_reuse=False,
        )
        p_cfg = PassiveEntryConfig(mode="IOC_1SHOT_TOUCH", extra_aggressive_slip_bps=0.0, exit_slip_bps=0.0)
        r_5s = replay_passive_queue_portfolio(
            f"par_{direction}",
            [day],
            {day: [(ev_ms, p, 1.0)]},
            quotes,
            {},
            bars,
            {day: 390},
            None,
            p_cfg,
            p_env,
        )
        assert r_5s.filled_orders == 1
        assert r_5s.filled_shares_total == expected_sh

    # After a realized +$10,000 win, BOTH 1m and 5s with allow_intraday_profit_reuse=False cap the
    # subsequent LONG entry at original equity ($93,005.28 -> 930 sh), NOT $103,005.28 (1030 sh).
    p_win = replace(
        _prop("W_PAR", symbol="AAPL", direction=1, entry_px=100.0, stop_px=99.80, target_px=120.0, entry_min=31),
        session_date=day,
        decision_minute=29.983333,
        cluster="C1",
        prior_bar_volume=100_000.0,
    )
    p_next = replace(
        _prop("N_PAR", symbol="MSFT", direction=1, entry_px=100.0, stop_px=99.80, target_px=110.0, entry_min=34),
        session_date=day,
        decision_minute=32.983333,
        cluster="C2",
        prior_bar_volume=100_000.0,
    )
    b_aapl = _bars_from(0, 385, 100.0)
    b_aapl[31] = MinuteBar(100.0, 131.0, 100.0, 130.0, 10_000.0, 120.0)
    bars2 = {("AAPL", day): b_aapl, ("MSFT", day): _bars_from(0, 385, 100.0)}
    quotes2 = {
        ("AAPL", day): {BASE_MS: _qb(BASE_MS, 99.98, 100.00, bsz=10_000, asz=10_000)},
        ("MSFT", day): {BASE_MS + 180_000: _qb(BASE_MS + 180_000, 99.98, 100.00, bsz=10_000, asz=10_000)},
    }
    c_cfg_nr = CompoundReplayConfig(
        starting_equity_usd=eq0,
        slippage_bps_per_side=0.0,
        exit_mode="unchoked_session",
        target_extension_multiplier=1.0,
        max_gross_weight=1.80,
        max_net_weight=1.00,
        max_position_weight=1.00,
        max_open_risk_bps=400.0,
        risk_budget_bps=250.0,
        buying_power_multiplier=1.0,
        allow_intraday_profit_reuse=False,
    )
    r1_nr = replay_compound_portfolio(
        {day: [p_win, p_next]}, [day], bars2, lambda *_: 1.0, c_cfg_nr, session_close_minutes_by_date={day: 390}
    )
    r1_re = replay_compound_portfolio(
        {day: [p_win, p_next]},
        [day],
        bars2,
        lambda *_: 1.0,
        replace(c_cfg_nr, allow_intraday_profit_reuse=True),
        session_close_minutes_by_date={day: 390},
    )
    assert [t.shares for t in r1_nr.replay.trades] == [930, 930]
    assert [t.shares for t in r1_re.replay.trades] == [930, 1116]
    assert r1_nr.peak_bp_used_usd <= eq0 + 1e-9

    p_env_nr = PortfolioEnvelopeConfig(
        starting_equity_usd=eq0,
        envelope="conservative_v6",
        use_breadth_flip_exit=False,
        target_extension_multiplier=1.0,
        risk_budget_bps_override=250.0,
        allow_intraday_profit_reuse=False,
    )
    p_cfg2 = PassiveEntryConfig(mode="IOC_1SHOT_TOUCH", extra_aggressive_slip_bps=0.0, exit_slip_bps=0.0)
    ev2 = BASE_MS + 180_000 - 1_000
    r5_nr = replay_passive_queue_portfolio(
        "nr2",
        [day],
        {day: [(ev_ms, p_win, 1.0), (ev2, p_next, 1.0)]},
        quotes2,
        {},
        bars2,
        {day: 390},
        None,
        p_cfg2,
        p_env_nr,
    )
    r5_re = replay_passive_queue_portfolio(
        "re2",
        [day],
        {day: [(ev_ms, p_win, 1.0), (ev2, p_next, 1.0)]},
        quotes2,
        {},
        bars2,
        {day: 390},
        None,
        p_cfg2,
        replace(p_env_nr, allow_intraday_profit_reuse=True),
    )
    assert r5_nr.filled_shares_total == 1860  # 930 + 930
    assert r5_re.filled_shares_total == 1860  # max_sym on conservative_v6 is fixed at eq0 (930 + 930)
    assert r1_nr.replay.trades[1].shares == 930


def test_allow_intraday_profit_reuse_blocks_unsettled_gains_but_applies_losses() -> None:
    eq0 = 100_000.0
    cfg = PassiveEntryConfig(mode="IOC_1SHOT_TOUCH", extra_aggressive_slip_bps=0.0, exit_slip_bps=0.0)
    # Trade 1 at m=30 (BASE_MS): 100 sh @ $100, target $200 hits in m=31 (strictly through $201) -> +$10,000.
    p_win = replace(
        _prop("W1", symbol="AAPL", direction=1, entry_px=100.0, stop_px=90.0, target_px=200.0, entry_min=31),
        cluster="C1",
        prior_bar_volume=100_000.0,
    )
    p_loss = replace(
        _prop("L1", symbol="AAPL", direction=1, entry_px=100.0, stop_px=90.0, target_px=200.0, entry_min=31),
        cluster="C1",
        prior_bar_volume=100_000.0,
    )
    # Trade 2 at m=33 (BASE_MS + 180s): long $100 stock, stop $90, tries to deploy all cash.
    p2 = replace(
        _prop("T2", symbol="MSFT", direction=1, entry_px=100.0, stop_px=90.0, target_px=150.0, entry_min=34),
        cluster="C2",
        prior_bar_volume=100_000.0,
    )
    ev1 = BASE_MS - 1_000
    ev2 = BASE_MS + 180_000 - 1_000
    quotes = {
        ("AAPL", TEST_DATE): {BASE_MS: _qb(BASE_MS, 99.98, 100.00, bsz=10_000, asz=10_000)},
        ("MSFT", TEST_DATE): {BASE_MS + 180_000: _qb(BASE_MS + 180_000, 99.98, 100.00, bsz=10_000, asz=10_000)},
    }
    win_bars = {
        ("AAPL", TEST_DATE): {
            **_bars_from(30, 385, 100.0),
            # 1.5x ext_tgt = 100 + 100*1.5 = 250 -> set target_extension_multiplier=1.0 so ext_tgt=200.
            31: MinuteBar(100.0, 205.0, 100.0, 202.0, 10_000.0, 190.0),
        },
        ("MSFT", TEST_DATE): _bars_from(30, 385, 100.0),
    }
    loss_bars = {
        ("AAPL", TEST_DATE): {
            **_bars_from(30, 385, 100.0),
            31: MinuteBar(100.0, 100.0, 89.0, 90.0, 10_000.0, 95.0),
        },
        ("MSFT", TEST_DATE): _bars_from(30, 385, 100.0),
    }
    env_reuse = _UnboundCapTestEnv(
        starting_equity_usd=eq0,
        use_breadth_flip_exit=False,
        target_extension_multiplier=1.0,
        hard_halt_drawdown_bps=5000.0,
        allow_intraday_profit_reuse=True,
        _max_open_risk_bps=5000.0,
        _risk_budget_bps=2500.0,
    )
    env_noreuse = replace(env_reuse, allow_intraday_profit_reuse=False)

    # Profit case: reuse spends ~$109,999 (1099 sh); no-reuse stays capped at eq0 ($100k = 1000 sh).
    # mult=0.04 -> rb = 1000 -> 100 sh for T1; mult=1.0 -> rb = 25000 -> notional binds at $100k / ~$110k.
    s_win_reuse = replay_passive_queue_portfolio(
        "win_reuse",
        [TEST_DATE],
        {TEST_DATE: [(ev1, p_win, 0.04), (ev2, p2, 1.0)]},
        quotes,
        {},
        win_bars,
        {TEST_DATE: 390},
        None,
        cfg,
        env_reuse,
    )
    s_win_noreuse = replay_passive_queue_portfolio(
        "win_noreuse",
        [TEST_DATE],
        {TEST_DATE: [(ev1, p_win, 0.04), (ev2, p2, 1.0)]},
        quotes,
        {},
        win_bars,
        {TEST_DATE: 390},
        None,
        cfg,
        env_noreuse,
    )
    assert s_win_reuse.filled_shares_total == 100 + 1099
    assert s_win_noreuse.filled_shares_total == 100 + 1000

    # Loss case: realized loss of ~$1,000 (100 sh * $10) reduces cap_base to ~$98,999 even when profit reuse is False.
    s_loss_noreuse = replay_passive_queue_portfolio(
        "loss_noreuse",
        [TEST_DATE],
        {TEST_DATE: [(ev1, p_loss, 0.04), (ev2, p2, 1.0)]},
        quotes,
        {},
        loss_bars,
        {TEST_DATE: 390},
        None,
        cfg,
        env_noreuse,
    )
    assert s_loss_noreuse.filled_shares_total == 100 + 989


def test_evaluate_adverse_selection_cohort_forwards_entry_guards() -> None:
    arr_ms = compute_arrival_bucket_ms(BASE_MS - 1_000)
    p_chase = _prop("cohort_chase", symbol="NVDA", entry_px=100.0, stop_px=99.0, target_px=101.0)
    p_past = _prop("cohort_past", symbol="AAPL", entry_px=100.0, stop_px=99.0, target_px=100.15)
    quotes = {
        ("NVDA", TEST_DATE): {arr_ms: _qb(arr_ms, 100.24, 100.26, bsz=1000, asz=1000)},
        ("AAPL", TEST_DATE): {arr_ms: _qb(arr_ms, 100.18, 100.20, bsz=1000, asz=1000)},
    }
    bars = {
        ("NVDA", TEST_DATE): _bars_from(30, 385, 100.0),
        ("AAPL", TEST_DATE): _bars_from(30, 385, 100.0),
    }
    items = [(TEST_DATE, p_chase, BASE_MS - 1_000), (TEST_DATE, p_past, BASE_MS - 1_000)]
    cfg_unguarded = PassiveEntryConfig(mode="IOC_MULTISLICE_12B")
    cfg_guarded = PassiveEntryConfig(mode="IOC_MULTISLICE_12B", max_entry_drift_bps=25.0, reject_entry_past_target=True)
    m_off = evaluate_adverse_selection_cohort("off", items, quotes, {}, bars, {TEST_DATE: 390}, cfg_unguarded)
    m_on = evaluate_adverse_selection_cohort("on", items, quotes, {}, bars, {TEST_DATE: 390}, cfg_guarded)
    assert m_off.filled_count == 2
    assert m_on.filled_count == 0
    assert m_on.unfilled_count == 2


def test_entry_guards_apply_to_slippage_adjusted_execution_price_and_escalation() -> None:
    arr_ms = BASE_MS
    # Exact Codex repro: proxy $100, ask $100.09, 10bp drift cap, $100.10 target, 2bp slip -> px $100.110018.
    q_edge = {arr_ms: _qb(arr_ms, 100.07, 100.09, bsz=1000, asz=1000)}
    cfg_1shot = PassiveEntryConfig(
        mode="IOC_1SHOT_TOUCH",
        extra_aggressive_slip_bps=2.0,
        max_entry_drift_bps=10.0,
        reject_entry_past_target=True,
    )
    r_drift = simulate_entry_execution(
        1, 100, 99.0, arr_ms, q_edge, {}, cfg_1shot, entry_proxy_usd=100.0, target_price_usd=100.10
    )
    assert r_drift.filled_shares == 0
    assert r_drift.arrival_rejected_reason == "ARRIVAL_DRIFT_EXCEEDS_CAP"

    cfg_1shot_tgt = replace(cfg_1shot, max_entry_drift_bps=25.0)
    r_tgt = simulate_entry_execution(
        1, 100, 99.0, arr_ms, q_edge, {}, cfg_1shot_tgt, entry_proxy_usd=100.0, target_price_usd=100.10
    )
    assert r_tgt.filled_shares == 0
    assert r_tgt.arrival_rejected_reason == "ARRIVAL_PAST_TARGET"

    # IOC_MULTISLICE_12B NOWTQ: arrival and follow-up slice reject slippage-pushed breaches.
    cfg_nowtq = PassiveEntryConfig(
        mode="IOC_MULTISLICE_12B",
        extra_aggressive_slip_bps=2.0,
        wait_for_tight_quote=False,
        max_entry_drift_bps=10.0,
        reject_entry_past_target=True,
    )
    r_nowtq_arr = simulate_entry_execution(
        1, 100, 99.0, arr_ms, q_edge, {}, cfg_nowtq, entry_proxy_usd=100.0, target_price_usd=100.10
    )
    assert r_nowtq_arr.filled_shares == 0
    assert r_nowtq_arr.arrival_rejected_reason == "ARRIVAL_DRIFT_EXCEEDS_CAP"

    q_follow = {
        arr_ms: _qb(arr_ms, 99.98, 100.00, bsz=40, asz=40),
        arr_ms + 5_000: _qb(arr_ms + 5_000, 100.07, 100.09, bsz=100, asz=100),  # slipped 100.110018 -> skip
        arr_ms + 10_000: _qb(arr_ms + 10_000, 100.03, 100.05, bsz=100, asz=100),  # slipped 100.07001 -> fill
    }
    r_nowtq_fol = simulate_entry_execution(
        1, 100, 99.0, arr_ms, q_follow, {}, cfg_nowtq, entry_proxy_usd=100.0, target_price_usd=100.10
    )
    assert r_nowtq_fol.filled_shares == 100
    assert r_nowtq_fol.last_fill_ms == arr_ms + 15_000

    # IOC_MULTISLICE_12B WTQ: treats slipped-breach arrival as invalid and waits for compliant quote.
    q_wtq = {
        arr_ms: _qb(arr_ms, 100.07, 100.09, bsz=1000, asz=1000),
        arr_ms + 5_000: _qb(arr_ms + 5_000, 100.03, 100.05, bsz=1000, asz=1000),
    }
    cfg_wtq = replace(cfg_nowtq, wait_for_tight_quote=True)
    r_wtq = simulate_entry_execution(
        1, 100, 99.0, arr_ms, q_wtq, {}, cfg_wtq, entry_proxy_usd=100.0, target_price_usd=100.10
    )
    assert r_wtq.filled_shares == 100
    assert r_wtq.first_fill_ms == arr_ms + 10_000
    assert r_wtq.avg_fill_price == pytest.approx(100.05 * 1.0002)

    # HYBRID_IOC1_PASS_MID: IOC1 leg blocked by slipped ask, passive mid ($100.07) still fills cleanly.
    q_hyb = {
        arr_ms: _qb(arr_ms, 100.05, 100.09, bsz=1000, asz=1000),
        arr_ms + 5_000: _qb(arr_ms + 5_000, 100.05, 100.09, bsz=1000, asz=1000),
    }
    t_hyb = {arr_ms + 5_000: _tb(arr_ms + 5_000, 100.06, 100.07, 100.05, 100.06, 1000)}
    cfg_hyb = PassiveEntryConfig(
        mode="HYBRID_IOC1_PASS_MID",
        wait_secs=10,
        extra_aggressive_slip_bps=2.0,
        max_entry_drift_bps=10.0,
        reject_entry_past_target=True,
    )
    r_hyb = simulate_entry_execution(
        1, 100, 99.0, arr_ms, q_hyb, t_hyb, cfg_hyb, entry_proxy_usd=100.0, target_price_usd=100.10
    )
    assert r_hyb.ioc_shares == 0
    assert r_hyb.passive_shares == 100
    assert r_hyb.avg_fill_price == pytest.approx(100.07)

    # Escalation guards reject both raw-touch breaches (0bp) and slipped breaches (2bp).
    for mode, slip, esc_bid, esc_ask in (
        ("PASSIVE_JOIN_ESC_IOC", 0.0, 100.09, 100.11),
        ("PASSIVE_JOIN_ESC_IOC", 2.0, 100.07, 100.09),
        ("HYBRID_IOC1_PASS_MID_ESC", 0.0, 100.09, 100.11),
        ("HYBRID_IOC1_PASS_MID_ESC", 2.0, 100.07, 100.09),
    ):
        q_esc = {
            arr_ms: _qb(arr_ms, 99.98, 100.00, bsz=1000, asz=30),
            arr_ms + 5_000: _qb(arr_ms + 5_000, 99.98, 100.00, bsz=1000, asz=30),
            arr_ms + 10_000: _qb(arr_ms + 10_000, esc_bid, esc_ask, bsz=1000, asz=1000),
        }
        cfg_esc = PassiveEntryConfig(
            mode=mode,
            wait_secs=10,
            extra_aggressive_slip_bps=slip,
            max_entry_drift_bps=10.0,
            reject_entry_past_target=True,
        )
        r_esc = simulate_entry_execution(
            1, 100, 99.0, arr_ms, q_esc, {}, cfg_esc, entry_proxy_usd=100.0, target_price_usd=100.10
        )
        assert r_esc.escalated_shares == 0
        assert r_esc.ioc_shares == (30 if mode.startswith("HYBRID") else 0)

    # Short mirror: proxy $100, bid $99.91, 2bp slip -> px $99.890018 breaches 10bp drift & $99.90 target.
    q_short = {arr_ms: _qb(arr_ms, 99.91, 99.93, bsz=1000, asz=1000)}
    for mode, wtq in (("IOC_1SHOT_TOUCH", False), ("IOC_MULTISLICE_12B", False), ("IOC_MULTISLICE_12B", True)):
        cfg_s = PassiveEntryConfig(
            mode=mode,
            extra_aggressive_slip_bps=2.0,
            wait_for_tight_quote=wtq,
            max_entry_drift_bps=10.0,
            reject_entry_past_target=True,
        )
        r_s = simulate_entry_execution(
            -1, 100, 101.0, arr_ms, q_short, {}, cfg_s, entry_proxy_usd=100.0, target_price_usd=99.90
        )
        assert r_s.filled_shares == 0

    # Portfolio replay & cohort evaluator agree under nonzero slippage (incl. WTQ arrival trade-stop check).
    p_edge = _prop("edge", symbol="NVDA", entry_px=100.0, stop_px=99.0, target_px=100.10)
    bars = {("NVDA", TEST_DATE): _bars_from(30, 385, 100.0)}
    m_edge = evaluate_adverse_selection_cohort(
        "edge",
        [(TEST_DATE, p_edge, BASE_MS - 1_000)],
        {("NVDA", TEST_DATE): q_edge},
        {},
        bars,
        {TEST_DATE: 390},
        cfg_wtq,
    )
    assert m_edge.filled_count == 0
    t_stop_arr = {("NVDA", TEST_DATE): {arr_ms: _tb(arr_ms, 99.50, 100.00, 98.50, 99.50, 500)}}
    s_wtq_stop = replay_passive_queue_portfolio(
        "wtq_slip_stop",
        [TEST_DATE],
        {TEST_DATE: [(BASE_MS - 1_000, p_edge, 1.0)]},
        {("NVDA", TEST_DATE): q_wtq},
        t_stop_arr,
        bars,
        {TEST_DATE: 390},
        None,
        cfg_wtq,
        PortfolioEnvelopeConfig(use_breadth_flip_exit=False),
    )
    assert s_wtq_stop.fill_attempts == 0
    assert s_wtq_stop.filled_orders == 0


def test_allow_intraday_profit_reuse_false_excludes_individual_gains_after_losses() -> None:
    eq0 = 100_000.0
    cfg = PassiveEntryConfig(mode="IOC_1SHOT_TOUCH", extra_aggressive_slip_bps=0.0, exit_slip_bps=0.0)
    env_reuse = _UnboundCapTestEnv(
        starting_equity_usd=eq0,
        use_breadth_flip_exit=False,
        target_extension_multiplier=1.0,
        hard_halt_drawdown_bps=5000.0,
        allow_intraday_profit_reuse=True,
        _max_open_risk_bps=5000.0,
        _risk_budget_bps=2500.0,
    )
    env_noreuse = replace(env_reuse, allow_intraday_profit_reuse=False)

    def _run_seq(order: tuple[str, str], env: PortfolioEnvelopeConfig) -> int:
        sym_a, sym_b, sym_c = "AAPL", "MSFT", "NVDA"
        t1_ev, t2_ev, t3_ev = BASE_MS - 1_000, BASE_MS + 180_000 - 1_000, BASE_MS + 360_000 - 1_000
        quotes = {
            (sym_a, TEST_DATE): {BASE_MS: _qb(BASE_MS, 99.98, 100.00, bsz=10_000, asz=10_000)},
            (sym_b, TEST_DATE): {BASE_MS + 180_000: _qb(BASE_MS + 180_000, 99.98, 100.00, bsz=10_000, asz=10_000)},
            (sym_c, TEST_DATE): {BASE_MS + 360_000: _qb(BASE_MS + 360_000, 99.98, 100.00, bsz=10_000, asz=10_000)},
        }

        def _mk_bars(kind: str, trig_min: int) -> dict[int, MinuteBar]:
            b = _bars_from(30, 385, 100.0)
            if kind == "loss":
                b[trig_min] = MinuteBar(100.0, 100.0, 89.0, 90.0, 10_000.0, 95.0)
            else:
                b[trig_min] = MinuteBar(100.0, 205.0, 100.0, 202.0, 10_000.0, 190.0)
            return b

        p1 = replace(
            _prop("P1", symbol=sym_a, direction=1, entry_px=100.0, stop_px=90.0, target_px=200.0, entry_min=31),
            cluster="C1",
            prior_bar_volume=100_000.0,
        )
        p2 = replace(
            _prop("P2", symbol=sym_b, direction=1, entry_px=100.0, stop_px=90.0, target_px=200.0, entry_min=34),
            cluster="C2",
            prior_bar_volume=100_000.0,
        )
        p3 = replace(
            _prop("P3", symbol=sym_c, direction=1, entry_px=100.0, stop_px=90.0, target_px=150.0, entry_min=37),
            cluster="C3",
            prior_bar_volume=100_000.0,
        )
        bars = {
            (sym_a, TEST_DATE): _mk_bars(order[0], 31),
            (sym_b, TEST_DATE): _mk_bars(order[1], 34),
            (sym_c, TEST_DATE): _bars_from(30, 385, 100.0),
        }
        s = replay_passive_queue_portfolio(
            f"seq_{order[0]}_{order[1]}_{env.allow_intraday_profit_reuse}",
            [TEST_DATE],
            {TEST_DATE: [(t1_ev, p1, 0.04), (t2_ev, p2, 0.04), (t3_ev, p3, 1.0)]},
            quotes,
            {},
            bars,
            {TEST_DATE: 390},
            None,
            cfg,
            env,
        )
        assert s.filled_orders == 3
        return s.filled_shares_total - 200

    # Loss (-$1,000) then Gain (+$10,000): reuse spends ~$108,999 (1089 sh); no-reuse stays at ~$98,999 (989 sh).
    assert _run_seq(("loss", "win"), env_reuse) == 1089
    assert _run_seq(("loss", "win"), env_noreuse) == 989
    # Gain (+$10,000) then Loss (-$1,000): no-reuse STILL stays shrunk at 989 sh despite net positive realized P&L.
    assert _run_seq(("win", "loss"), env_reuse) == 1089
    assert _run_seq(("win", "loss"), env_noreuse) == 989


def test_request_cost_accounted_once_across_all_session_outcomes_and_rejects_nonfinite() -> None:
    for bad in (float("nan"), float("inf"), float("-inf")):
        with pytest.raises(ValueError, match="finite"):
            PassiveEntryConfig(mode="IOC_1SHOT_TOUCH", max_entry_drift_bps=bad)
        with pytest.raises(ValueError, match="finite"):
            PortfolioEnvelopeConfig(request_cost_usd=bad)
        with pytest.raises(ValueError, match="finite"):
            PortfolioEnvelopeConfig(borrow_bps_per_short_entry=bad)
        with pytest.raises(ValueError, match="finite"):
            simulate_entry_execution(
                1,
                100,
                99.0,
                BASE_MS,
                {BASE_MS: _qb(BASE_MS, 99.98, 100.00)},
                {},
                PassiveEntryConfig(mode="IOC_1SHOT_TOUCH"),
                max_entry_drift_bps=bad,
            )
        with pytest.raises(ValueError, match="finite"):
            replay_passive_queue_portfolio(
                "bad_drift",
                [TEST_DATE],
                {},
                {},
                {},
                {},
                {},
                None,
                PassiveEntryConfig(mode="IOC_1SHOT_TOUCH"),
                PortfolioEnvelopeConfig(),
                max_entry_drift_bps=bad,
            )

    dates = ["2026-11-16", "2026-11-17", "2026-11-18", "2026-11-19", "2026-11-20"]
    ms_by_d = {d: _session_open_epoch_ms(d) + 30 * 60_000 for d in dates}
    counts = {d: (i + 1) * 10 for i, d in enumerate(dates)}
    # d0: active trade; d1: idle; d2: side-filter idle (verified via side_filter=-1 below);
    # d3: halted; d4: all rejected (missing quotes).
    p_d0 = replace(
        _prop("d0", symbol="AAPL", direction=1, entry_px=100.0, stop_px=99.0, target_px=102.0), session_date=dates[0]
    )
    p_d2 = replace(
        _prop("d2", symbol="AAPL", direction=1, entry_px=100.0, stop_px=99.0, target_px=102.0), session_date=dates[2]
    )
    p_d3_halt = replace(
        _prop("d3h", symbol="AAPL", direction=1, entry_px=100.0, stop_px=90.0, target_px=150.0, entry_min=31),
        session_date=dates[3],
        prior_bar_volume=100_000.0,
    )
    p_d3_after = replace(
        _prop("d3a", symbol="MSFT", direction=1, entry_px=100.0, stop_px=99.0, target_px=102.0, entry_min=34),
        session_date=dates[3],
    )
    p_d4_miss = replace(
        _prop("d4m", symbol="AAPL", direction=1, entry_px=100.0, stop_px=99.0, target_px=102.0), session_date=dates[4]
    )
    admitted = {
        dates[0]: [(ms_by_d[dates[0]] - 1_000, p_d0, 1.0)],
        dates[1]: [],
        dates[2]: [(ms_by_d[dates[2]] - 1_000, p_d2, 1.0)],
        dates[3]: [
            (ms_by_d[dates[3]] - 1_000, p_d3_halt, 1.0),
            (ms_by_d[dates[3]] + 180_000 - 1_000, p_d3_after, 1.0),
        ],
        dates[4]: [(ms_by_d[dates[4]] - 1_000, p_d4_miss, 1.0)],
    }
    quotes = {
        ("AAPL", dates[0]): {ms_by_d[dates[0]]: _qb(ms_by_d[dates[0]], 99.98, 100.00, bsz=10_000, asz=10_000)},
        ("AAPL", dates[3]): {ms_by_d[dates[3]]: _qb(ms_by_d[dates[3]], 99.98, 100.00, bsz=10_000, asz=10_000)},
        ("MSFT", dates[3]): {
            ms_by_d[dates[3]] + 180_000: _qb(ms_by_d[dates[3]] + 180_000, 99.98, 100.00, bsz=10_000, asz=10_000)
        },
    }
    bars = {
        ("AAPL", dates[0]): _bars_from(30, 385, 100.0),
        ("AAPL", dates[3]): {**_bars_from(30, 385, 100.0), 31: MinuteBar(100.0, 100.0, 89.0, 90.0, 10_000.0, 95.0)},
        ("MSFT", dates[3]): _bars_from(30, 385, 100.0),
    }
    cfg = PassiveEntryConfig(mode="IOC_1SHOT_TOUCH", extra_aggressive_slip_bps=0.0, exit_slip_bps=0.0)
    env_free = PortfolioEnvelopeConfig(
        starting_equity_usd=100_000.0,
        use_breadth_flip_exit=False,
        hard_halt_drawdown_bps=50.0,
        request_cost_usd=0.0,
    )
    env_paid = replace(env_free, request_cost_usd=0.01)
    s_free = replay_passive_queue_portfolio(
        "free", dates, admitted, quotes, {}, bars, dict.fromkeys(dates, 390), None, cfg, env_free
    )
    s_paid = replay_passive_queue_portfolio(
        "paid",
        dates,
        admitted,
        quotes,
        {},
        bars,
        dict.fromkeys(dates, 390),
        None,
        cfg,
        env_paid,
        request_counts_by_date=counts,
    )
    assert s_free.n_trades == 2
    assert s_paid.n_trades == 2
    assert s_paid.n_idle_dates == 1
    for d, p_f, p_p in zip(dates, s_free.daily_pnls, s_paid.daily_pnls, strict=True):
        assert p_f - p_p == pytest.approx(counts[d] * 0.01, abs=1e-6)

    s_paid_sf = replay_passive_queue_portfolio(
        "paid_sf",
        dates,
        admitted,
        quotes,
        {},
        bars,
        dict.fromkeys(dates, 390),
        None,
        cfg,
        env_paid,
        side_filter=-1,
        request_counts_by_date=counts,
    )
    assert s_paid_sf.n_idle_dates == len(dates)
    assert s_paid_sf.daily_pnls == pytest.approx([-counts[d] * 0.01 for d in dates], abs=1e-6)


def test_wtq_competing_order_portfolio_causality_is_non_vacuous() -> None:
    arr0 = BASE_MS
    # Order 1 (NVDA): wide arrival quote at arr0 so WTQ keeps waiting through arr0+65s.
    p0 = replace(_prop("p0", symbol="NVDA", entry_px=100.0, stop_px=99.0, target_px=102.0), cluster="C1")
    # Real competing Order 2 (MSFT): valid tight quote arriving INSIDE p0's waiting window.
    comp_p = replace(_prop("comp", symbol="MSFT", entry_px=100.0, stop_px=99.0, target_px=102.0), cluster="C2")
    # Order 3 (AAPL): arrives strictly AFTER p0's working_end_ms (arr0 + 65s).
    after_p = replace(_prop("after", symbol="AAPL", entry_px=100.0, stop_px=99.0, target_px=102.0), cluster="C3")
    ev0 = arr0 - 1_000
    ev_comp = arr0 + 6_000  # arr=arr0+10s, obs=arr0+15s (inside p0's window)
    ev_after = arr0 + 66_000  # arr=arr0+70s, obs=arr0+75s (after p0's deadline arr0+65s)

    base_quotes = {
        ("NVDA", TEST_DATE): {
            arr0: _qb(arr0, 99.50, 100.50, bsz=1000, asz=1000),  # wide (100bp)
            arr0 + 15_000: _qb(arr0 + 15_000, 99.98, 100.00, bsz=1000, asz=1000),  # recovers in World A
        },
        ("MSFT", TEST_DATE): {arr0 + 10_000: _qb(arr0 + 10_000, 99.98, 100.00, bsz=1000, asz=1000)},
        ("AAPL", TEST_DATE): {arr0 + 70_000: _qb(arr0 + 70_000, 99.98, 100.00, bsz=1000, asz=1000)},
    }
    mut_quotes = {
        **base_quotes,
        # World B: destroy NVDA quotes >= arr0+5s so p0 never fills.
        ("NVDA", TEST_DATE): {arr0: _qb(arr0, 99.50, 100.50, bsz=1000, asz=1000)},
    }
    bars = {
        ("NVDA", TEST_DATE): _bars_from(30, 385, 100.0),
        ("MSFT", TEST_DATE): _bars_from(30, 385, 100.0),
        ("AAPL", TEST_DATE): _bars_from(30, 385, 100.0),
    }
    cfg = PassiveEntryConfig(mode="IOC_MULTISLICE_12B", wait_for_tight_quote=True)
    env = PortfolioEnvelopeConfig(max_concurrent_positions=1, use_breadth_flip_exit=False)

    # 1) Non-vacuous check: comp_p fills when run alone.
    solo = replay_passive_queue_portfolio(
        "solo",
        [TEST_DATE],
        {TEST_DATE: [(ev_comp, comp_p, 1.0)]},
        base_quotes,
        {},
        bars,
        {TEST_DATE: 390},
        None,
        cfg,
        env,
    )
    assert solo.filled_orders == 1

    # 2) Competing order is blocked in BOTH World A (p0 fills later) and World B (p0 never fills).
    pair = {TEST_DATE: [(ev0, p0, 1.0), (ev_comp, comp_p, 1.0)]}
    s_a = replay_passive_queue_portfolio(
        "world_a", [TEST_DATE], pair, base_quotes, {}, bars, {TEST_DATE: 390}, None, cfg, env
    )
    s_b = replay_passive_queue_portfolio(
        "world_b", [TEST_DATE], pair, mut_quotes, {}, bars, {TEST_DATE: 390}, None, cfg, env
    )
    assert s_a.fill_attempts == 1 and s_a.filled_orders == 1
    assert s_b.fill_attempts == 1 and s_b.filled_orders == 0

    # 3) Order arriving strictly after p0's working_end_ms DOES fill in World B.
    triple = {TEST_DATE: [(ev0, p0, 1.0), (ev_comp, comp_p, 1.0), (ev_after, after_p, 1.0)]}
    s_after = replay_passive_queue_portfolio(
        "world_b_after", [TEST_DATE], triple, mut_quotes, {}, bars, {TEST_DATE: 390}, None, cfg, env
    )
    assert s_after.fill_attempts == 2
    assert s_after.filled_orders == 1


def test_funded_allocation_flags_validation_and_default_parity() -> None:
    default_env = PortfolioEnvelopeConfig()
    assert default_env.min_plan_target_bps == 0.0
    assert default_env.normalize_positive_risk_multiplier is False

    for bad in (-1.0, math.nan, math.inf, -math.inf):
        with pytest.raises(ValueError, match="min_plan_target_bps"):
            PortfolioEnvelopeConfig(min_plan_target_bps=bad)

    for bad_ext in (0.0, -1.5, math.nan, math.inf, -math.inf):
        with pytest.raises(ValueError, match="target_extension_multiplier"):
            PortfolioEnvelopeConfig(target_extension_multiplier=bad_ext)

    # Non-finite / non-positive candidate multipliers fail closed in replay_passive_queue_portfolio.
    p = _prop("bad_mult", symbol="AAPL", entry_px=100.0, stop_px=99.0, target_px=102.0)
    quotes = {("AAPL", TEST_DATE): {BASE_MS: _qb(BASE_MS, 99.98, 100.00, bsz=1_000, asz=1_000)}}
    bars = {("AAPL", TEST_DATE): _bars_from(30, 385, 100.0)}
    cfg = PassiveEntryConfig(mode="IOC_1SHOT_TOUCH")
    env = PortfolioEnvelopeConfig(use_breadth_flip_exit=False)
    for bad_mult in (0.0, -0.5, math.nan, math.inf, -math.inf):
        res = replay_passive_queue_portfolio(
            "bad_mult",
            [TEST_DATE],
            {TEST_DATE: [(BASE_MS - 1_000, p, bad_mult)]},
            quotes,
            {},
            bars,
            {TEST_DATE: 390},
            None,
            cfg,
            env,
        )
        assert res.fill_attempts == 0
        assert res.filled_orders == 0


def test_min_plan_target_bps_rejects_without_reserving_capacity() -> None:
    arr0 = BASE_MS
    ev0 = arr0 - 1_000
    ev1 = arr0
    # p_small has 25bp planned target (below 40bp floor); p_nan has NaN target_bps.
    p_small = replace(_prop("small", symbol="NVDA", entry_px=100.0, stop_px=99.5, target_px=100.25), cluster="C1")
    p_nan = replace(
        _prop("nan_tgt", symbol="TSLA", entry_px=100.0, stop_px=99.5, target_px=101.0),
        cluster="C2",
        target_bps=math.nan,
    )
    # p_good arrives 1s later with 60bp target and must fill cleanly since earlier ones reserve nothing.
    p_good = replace(_prop("good", symbol="MSFT", entry_px=100.0, stop_px=99.5, target_px=100.60), cluster="C3")

    quotes = {
        ("NVDA", TEST_DATE): {arr0: _qb(arr0, 99.98, 100.00, bsz=1_000, asz=1_000)},
        ("TSLA", TEST_DATE): {arr0: _qb(arr0, 99.98, 100.00, bsz=1_000, asz=1_000)},
        ("MSFT", TEST_DATE): {arr0 + 5_000: _qb(arr0 + 5_000, 99.98, 100.00, bsz=1_000, asz=1_000)},
    }
    bars = {
        ("NVDA", TEST_DATE): _bars_from(30, 385, 100.0),
        ("TSLA", TEST_DATE): _bars_from(30, 385, 100.0),
        ("MSFT", TEST_DATE): _bars_from(30, 385, 100.0),
    }
    cfg = PassiveEntryConfig(mode="IOC_1SHOT_TOUCH", extra_aggressive_slip_bps=0.0, exit_slip_bps=0.0)
    env_off = PortfolioEnvelopeConfig(max_concurrent_positions=1, use_breadth_flip_exit=False, min_plan_target_bps=0.0)
    env_on = replace(env_off, min_plan_target_bps=40.0)

    cands = {TEST_DATE: [(ev0, p_small, 1.0), (ev0 + 500, p_nan, 1.0), (ev1, p_good, 1.0)]}
    s_off = replay_passive_queue_portfolio(
        "off", [TEST_DATE], cands, quotes, {}, bars, {TEST_DATE: 390}, None, cfg, env_off
    )
    s_on = replay_passive_queue_portfolio(
        "on", [TEST_DATE], cands, quotes, {}, bars, {TEST_DATE: 390}, None, cfg, env_on
    )

    # With floor off, p_small takes the single slot; with floor on, p_small and p_nan are skipped and p_good fills.
    assert s_off.fill_attempts == 1 and s_off.filled_orders == 1
    assert s_on.fill_attempts == 1 and s_on.filled_orders == 1
    assert s_off.filled_shares_total == s_on.filled_shares_total

    # Confirm only p_good fills when p_small and p_nan are run alone with min_plan_target_bps=40.0.
    s_rej = replay_passive_queue_portfolio(
        "rej_only",
        [TEST_DATE],
        {TEST_DATE: [(ev0, p_small, 1.0), (ev0 + 500, p_nan, 1.0)]},
        quotes,
        {},
        bars,
        {TEST_DATE: 390},
        None,
        cfg,
        env_on,
    )
    assert s_rej.fill_attempts == 0 and s_rej.filled_orders == 0


def test_normalize_positive_risk_multiplier_deploys_unit_budget_without_extra_leverage() -> None:
    p = _prop("u1", symbol="AAPL", direction=-1, entry_px=100.0, stop_px=102.0, target_px=98.0, prior_vol=50_000.0)
    quotes = {("AAPL", TEST_DATE): {BASE_MS: _qb(BASE_MS, 100.00, 100.02, bsz=5_000, asz=5_000)}}
    bars = {("AAPL", TEST_DATE): _bars_from(30, 385, 100.0)}
    cfg = PassiveEntryConfig(mode="IOC_1SHOT_TOUCH", extra_aggressive_slip_bps=0.0, exit_slip_bps=0.0)
    base_env = PortfolioEnvelopeConfig(
        starting_equity_usd=93_005.28,
        envelope="conservative_v6",
        use_breadth_flip_exit=False,
        allow_intraday_profit_reuse=False,
        risk_budget_bps_override=100.0,
        normalize_positive_risk_multiplier=True,
    )

    # 0.25, 1.0, and 1.5 must all size identically when normalized; 0.0 and -0.5 stay vetoed.
    results = {}
    for m in (0.25, 1.0, 1.5):
        results[m] = replay_passive_queue_portfolio(
            f"m_{m}",
            [TEST_DATE],
            {TEST_DATE: [(BASE_MS - 1_000, p, m)]},
            quotes,
            {},
            bars,
            {TEST_DATE: 390},
            None,
            cfg,
            base_env,
        )
    assert results[0.25].filled_shares_total == results[1.0].filled_shares_total
    assert results[1.5].filled_shares_total == results[1.0].filled_shares_total
    # Short at 100.00 with 1.5x collateral on $93,005.28 caps notional <= $62,003.52 (620 sh).
    # Unit risk budget = $930.05 / $2.00 = 465 sh -> strictly > 0.25x unnormalized (116 sh) and <= 620 sh.
    unnorm = replay_passive_queue_portfolio(
        "unnorm_025",
        [TEST_DATE],
        {TEST_DATE: [(BASE_MS - 1_000, p, 0.25)]},
        quotes,
        {},
        bars,
        {TEST_DATE: 390},
        None,
        cfg,
        replace(base_env, normalize_positive_risk_multiplier=False),
    )
    assert results[0.25].filled_shares_total > unnorm.filled_shares_total
    assert results[0.25].filled_shares_total == 465
    assert unnorm.filled_shares_total == 116

    for veto_m in (0.0, -0.5):
        s_v = replay_passive_queue_portfolio(
            f"v_{veto_m}",
            [TEST_DATE],
            {TEST_DATE: [(BASE_MS - 1_000, p, veto_m)]},
            quotes,
            {},
            bars,
            {TEST_DATE: 390},
            None,
            cfg,
            base_env,
        )
        assert s_v.fill_attempts == 0 and s_v.filled_orders == 0

    # Verify strict 1.5x short collateral cap when risk budget would exceed funded cash.
    p_tight = _prop(
        "tight_s", symbol="AAPL", direction=-1, entry_px=100.0, stop_px=100.5, target_px=98.0, prior_vol=50_000.0
    )
    s_cap = replay_passive_queue_portfolio(
        "short_cap",
        [TEST_DATE],
        {TEST_DATE: [(BASE_MS - 1_000, p_tight, 1.5)]},
        quotes,
        {},
        bars,
        {TEST_DATE: 390},
        None,
        cfg,
        base_env,
    )
    assert s_cap.filled_shares_total == math.floor((93_005.28 / 1.5) / 100.0)


def test_funded_allocation_causality_perturbation() -> None:
    arr0 = BASE_MS
    ev0 = arr0 - 1_000
    ev_comp = arr0 + 6_000
    p0 = replace(
        _prop("c_p0", symbol="NVDA", entry_px=100.0, stop_px=99.0, target_px=100.60, prior_vol=50_000.0), cluster="C1"
    )
    comp_p = replace(
        _prop("c_comp", symbol="MSFT", entry_px=100.0, stop_px=99.0, target_px=100.60, prior_vol=50_000.0), cluster="C2"
    )

    q_base = {
        ("NVDA", TEST_DATE): {
            arr0: _qb(arr0, 99.98, 100.00, bsz=500, asz=50),
            arr0 + 15_000: _qb(arr0 + 15_000, 99.98, 100.00, bsz=500, asz=50),
            arr0 + 70_000: _qb(arr0 + 70_000, 99.98, 100.00, bsz=500, asz=500),
        },
        ("MSFT", TEST_DATE): {arr0 + 10_000: _qb(arr0 + 10_000, 99.98, 100.00, bsz=500, asz=500)},
    }
    q_mut = {
        **q_base,
        ("NVDA", TEST_DATE): {
            arr0: _qb(arr0, 99.98, 100.00, bsz=500, asz=50),
            arr0 + 15_000: _qb(arr0 + 15_000, 99.98, 100.00, bsz=500, asz=50),
            # Mutate strictly after the 12-bucket working window (arr0 + 65_000).
            arr0 + 70_000: _qb(arr0 + 70_000, 105.00, 105.02, bsz=500, asz=5_000),
        },
    }
    t_mut = {
        ("NVDA", TEST_DATE): {arr0 + 70_000: _tb(arr0 + 70_000, 105.0, 106.0, 95.0, 105.0, 10_000)},
        ("MSFT", TEST_DATE): {},
    }
    bars = {
        ("NVDA", TEST_DATE): _bars_from(30, 385, 100.0),
        ("MSFT", TEST_DATE): _bars_from(30, 385, 100.0),
    }
    cfg = PassiveEntryConfig(
        mode="IOC_MULTISLICE_12B",
        extra_aggressive_slip_bps=0.0,
        exit_slip_bps=2.0,
        max_entry_drift_bps=10.0,
        reject_entry_past_target=True,
    )
    env = PortfolioEnvelopeConfig(
        starting_equity_usd=93_005.28,
        envelope="conservative_v6",
        max_concurrent_positions=1,
        use_breadth_flip_exit=False,
        target_extension_multiplier=2.0,
        allow_intraday_profit_reuse=False,
        min_plan_target_bps=40.0,
        normalize_positive_risk_multiplier=True,
    )

    pair = {TEST_DATE: [(ev0, p0, 0.3), (ev_comp, comp_p, 0.8)]}
    s_base = replay_passive_queue_portfolio(
        "base", [TEST_DATE], pair, q_base, {}, bars, {TEST_DATE: 390}, None, cfg, env
    )
    s_mut = replay_passive_queue_portfolio(
        "mut", [TEST_DATE], pair, q_mut, t_mut, bars, {TEST_DATE: 390}, None, cfg, env
    )

    assert s_base.fill_attempts == 1 and s_mut.fill_attempts == 1
    assert s_base.filled_orders == 1 and s_mut.filled_orders == 1
    assert s_base.filled_shares_total == s_mut.filled_shares_total
    assert s_base.total_net_pnl_usd == s_mut.total_net_pnl_usd

    # Non-vacuous check: competing order fills on its own.
    s_solo = replay_passive_queue_portfolio(
        "solo", [TEST_DATE], {TEST_DATE: [(ev_comp, comp_p, 0.8)]}, q_base, {}, bars, {TEST_DATE: 390}, None, cfg, env
    )
    assert s_solo.filled_orders == 1

    # World B: under wait_for_tight_quote=True with zero ask size at arr0, p0 stays working
    # with no subsequent quotes so it never fills, yet comp_p inside its working window stays blocked.
    cfg_wtq = replace(cfg, wait_for_tight_quote=True)
    q_wide = {
        **q_base,
        ("NVDA", TEST_DATE): {arr0: _qb(arr0, 99.98, 100.00, bsz=500, asz=0)},
    }
    s_b = replay_passive_queue_portfolio(
        "world_b", [TEST_DATE], pair, q_wide, {}, bars, {TEST_DATE: 390}, None, cfg_wtq, env
    )
    assert s_b.fill_attempts == 1 and s_b.filled_orders == 0


def test_passive_queue_callers_enforce_calendar_and_proposal_date_integrity() -> None:
    d_half = "2026-12-24"
    d_full = "2026-12-23"
    d_holiday = "2026-12-25"
    p_half = replace(_prop("hp", symbol="NVDA"), session_date=d_half)
    p_mismatch = replace(_prop("mm", symbol="NVDA"), session_date=d_half)
    cfg = PassiveEntryConfig(mode="IOC_1SHOT_TOUCH")
    env = PortfolioEnvelopeConfig(use_breadth_flip_exit=False)
    items_half = [(d_half, p_half, _session_open_epoch_ms(d_half) + 30 * 60_000)]
    items_mismatch = [(d_full, p_mismatch, _session_open_epoch_ms(d_full) + 30 * 60_000)]

    # replay_passive_queue_portfolio rejects duplicate, out-of-order, partial, empty, holiday, over-close, and mismatch.
    with pytest.raises(ValueError, match="duplicate"):
        replay_passive_queue_portfolio("dup", [d_full, d_full], {}, {}, {}, {}, {d_full: 390}, None, cfg, env)
    with pytest.raises(ValueError, match="chronological"):
        replay_passive_queue_portfolio(
            "rev", [d_half, d_full], {}, {}, {}, {}, {d_full: 390, d_half: 210}, None, cfg, env
        )
    for bad_map in ({}, {d_full: 390}, {d_half: 390}):
        with pytest.raises(ValueError):
            replay_passive_queue_portfolio("bad", [d_half], {}, {}, {}, {}, bad_map, None, cfg, env)
    with pytest.raises(ValueError, match="not a scheduled XNYS trading session"):
        replay_passive_queue_portfolio("hol", [d_holiday], {}, {}, {}, {}, {d_holiday: 390}, None, cfg, env)
    with pytest.raises(ValueError, match="inside bucket '2026-12-23'"):
        replay_passive_queue_portfolio(
            "mm",
            [d_full],
            {d_full: [(_session_open_epoch_ms(d_full) + 30 * 60_000, p_mismatch, 1.0)]},
            {},
            {},
            {},
            {d_full: 390},
            None,
            cfg,
            env,
        )

    # evaluate_adverse_selection_cohort rejects partial/empty/holiday/over-close and proposal date mismatch.
    for bad_map in ({}, {d_full: 390}, {d_half: 390}):
        with pytest.raises(ValueError):
            evaluate_adverse_selection_cohort("bad", items_half, {}, {}, {}, bad_map, cfg)
    with pytest.raises(ValueError, match="not a scheduled XNYS trading session"):
        evaluate_adverse_selection_cohort(
            "hol",
            [(d_holiday, replace(p_half, session_date=d_holiday), _session_open_epoch_ms(d_holiday) + 30 * 60_000)],
            {},
            {},
            {},
            {d_holiday: 390},
            cfg,
        )
    with pytest.raises(ValueError, match="inside bucket '2026-12-23'"):
        evaluate_adverse_selection_cohort("mm", items_mismatch, {}, {}, {}, {d_full: 390}, cfg)

    # evaluate_undisplaced_matched_comparison rejects partial/empty/holiday/over-close and proposal date mismatch.
    for bad_map in ({}, {d_full: 390}, {d_half: 390}):
        with pytest.raises(ValueError):
            evaluate_undisplaced_matched_comparison("bad", items_half, {}, {}, {}, bad_map)
    with pytest.raises(ValueError, match="not a scheduled XNYS trading session"):
        evaluate_undisplaced_matched_comparison(
            "hol",
            [(d_holiday, replace(p_half, session_date=d_holiday), _session_open_epoch_ms(d_holiday) + 30 * 60_000)],
            {},
            {},
            {},
            {d_holiday: 390},
        )
    with pytest.raises(ValueError, match="inside bucket '2026-12-23'"):
        evaluate_undisplaced_matched_comparison("mm", items_mismatch, {}, {}, {}, {d_full: 390})


@pytest.mark.parametrize(
    ("loss_minute", "loss_price", "expected_fills"),
    [
        (32, 91.90, 2),  # A 4.05% loss before the gain reaches the halt even if equity later recovers.
        (33, 91.00, 3),  # Simultaneous exits share an observation with no intervening equity peak.
        (34, 91.90, 3),  # The same loss from the $103k peak stays below 4%.
        (34, 91.00, 2),  # A $4.5k giveback exceeds 4% from peak while day P&L stays above -4%.
    ],
)
def test_passive_drawdown_observes_each_close_in_time_order(
    loss_minute: int, loss_price: float, expected_fills: int
) -> None:
    win = _prop("win", symbol="NVDA", stop_px=99.0, target_px=106.0)
    loss = _prop("loss", symbol="MSFT", stop_px=99.0, entry_min=32)
    retry = _prop("retry", symbol="AAPL", stop_px=99.0, entry_min=37)
    # Both positions close between the last quote observation and the next decision.
    arrivals = [(BASE_MS, win), (BASE_MS + 60_000, loss), (BASE_MS + 360_000, retry)]
    quotes = {(p.symbol, TEST_DATE): {ms: _qb(ms, 99.98, 100.0, asz=500)} for ms, p in arrivals}
    bars = {(p.symbol, TEST_DATE): _bars_from(30, 385, 100.0) for _, p in arrivals}
    bars["NVDA", TEST_DATE][33] = MinuteBar(100, 107, 100, 106, 10_000, 103)
    bars["MSFT", TEST_DATE][loss_minute] = MinuteBar(loss_price, 92, 90, loss_price, 10_000, loss_price)
    result = replay_passive_queue_portfolio(
        "exit_order",
        [TEST_DATE],
        {TEST_DATE: [(ms - 1000, p, 0.5) for ms, p in arrivals]},
        quotes,
        {},
        bars,
        {TEST_DATE: 390},
        None,
        PassiveEntryConfig(mode="IOC_1SHOT_TOUCH", extra_aggressive_slip_bps=0.0, exit_slip_bps=0.0),
        PortfolioEnvelopeConfig(
            starting_equity_usd=100_000.0, use_breadth_flip_exit=False, target_extension_multiplier=1.0
        ),
    )
    assert result.filled_orders == expected_fills
    assert result.filled_shares_total == expected_fills * 500


def test_passive_rejects_new_risk_when_a_hedge_exit_exposes_excess_directional_net() -> None:
    # At $100k equity, the $25k short offsets two longs totaling $190k under the $166.7k cap.
    # Closing that hedge leaves a breach. A new short cannot assume credit for its own future fill.
    legs = [
        (30, "NVDA", -1, 0.25),
        (31, "AAPL", 1, 1.0),
        (32, "MSFT", 1, 0.9),
        (36, "QQQ", -1, 0.1),
    ]
    admissions = []
    quotes = {}
    bars = {}
    for minute, symbol, side, multiplier in legs:
        ms = BASE_MS + (minute - 30) * 60_000
        p = _prop(symbol, symbol, side, stop_px=100 - side, target_px=100 + 2 * side, entry_min=minute + 1)
        admissions.append((ms - 1000, p, multiplier))
        bid = 99.98 if side == 1 else 100.0
        quotes[symbol, TEST_DATE] = {ms: _qb(ms, bid, bid + 0.02, bsz=1000, asz=1000)}
        bars[symbol, TEST_DATE] = _bars_from(30, 385, 100.0)
    bars["NVDA", TEST_DATE][34] = MinuteBar(100, 100, 97, 98, 10_000, 99)
    result = replay_passive_queue_portfolio(
        "net_breach",
        [TEST_DATE],
        {TEST_DATE: admissions},
        quotes,
        {},
        bars,
        {TEST_DATE: 390},
        None,
        PassiveEntryConfig(mode="IOC_1SHOT_TOUCH", extra_aggressive_slip_bps=0.0, exit_slip_bps=0.0),
        PortfolioEnvelopeConfig(
            starting_equity_usd=100_000.0,
            envelope="v7_2_5x_capped",
            use_breadth_flip_exit=False,
            target_extension_multiplier=1.0,
        ),
    )
    assert result.filled_orders == 3
    assert result.filled_shares_total == 2150
