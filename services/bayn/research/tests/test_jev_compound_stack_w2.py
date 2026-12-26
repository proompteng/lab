"""Pure-synthetic tests for W2-FULLSTACK compounding stack and v55 blueprint."""

from __future__ import annotations

import gzip
import json
import math
from datetime import UTC, datetime, timedelta
from pathlib import Path
from zoneinfo import ZoneInfo

import pytest

from bayn_research.jev.compound_stack_w2 import (
    V54_CANDIDATE_SYMBOLS,
    CompoundReplayConfig,
    QuoteBucket5s,
    TradeBucket5s,
    _run_compound_loso,
    _run_compound_permutation,
    audit_trade_quote_depth_execution,
    compute_adaptive_stop_collar_bps,
    evaluate_flow_exhaustion_gate,
    filter_v54_proposals,
    make_binary_approval_multiplier,
    passes_v54_structural,
    precompute_causal_breadth,
    replay_compound_portfolio,
    run_w2_fullstack_study,
    simulate_compound_outcome,
    simulate_passive_first_timed_exit,
)
from bayn_research.jev.jev_metalabel_calibration import (
    FittedMetaLabelModel,
    JevProposalRecord,
    MinuteBar,
    SimulatedTrade,
)

NY_TZ = ZoneInfo("America/New_York")


def _bar(open_px: float, high_px: float, low_px: float, close_px: float, volume: float = 10_000.0) -> MinuteBar:
    return MinuteBar(open=open_px, high=high_px, low=low_px, close=close_px, volume=volume, vwap=close_px)


def _flat_bars(
    price: float = 100.0, start_m: int = 0, end_m: int = 389, volume: float = 10_000.0
) -> dict[int, MinuteBar]:
    return {m: _bar(price, price + 0.05, price - 0.05, price, volume) for m in range(start_m, end_m + 1)}


def _proposal(
    *,
    proposal_id: str = "p1",
    session_date: str = "2026-11-10",
    decision_minute: float = 15.5,
    symbol: str = "NVDA",
    direction: int = 1,
    setup: str = "SUPPORT_RECOVERY",
    entry_proxy: float = 100.0,
    stop_price: float = 99.5,
    target_price: float = 101.0,
    spread_bps: float = 2.0,
    setup_noul: float = 0.78,
    stop_noul: float = 0.74,
    prior_bar_volume: float = 10_000.0,
    modeled_rr: float | None = None,
) -> JevProposalRecord:
    stop_bps = abs(entry_proxy - stop_price) / entry_proxy * 10_000.0
    target_bps = abs(target_price - entry_proxy) / entry_proxy * 10_000.0
    raw_rr = target_bps / stop_bps
    return JevProposalRecord(
        proposal_id=proposal_id,
        session_date=session_date,
        decision_minute=decision_minute,
        entry_minute=math.floor(decision_minute) + 1,
        symbol=symbol,
        cluster="SEMICONDUCTORS" if symbol in ("NVDA", "AMD", "INTC", "MU") else "MEGACAP_TECH",
        direction=direction,
        setup=setup,
        model_version="jev-1.14.0",
        entry_proxy_usd=entry_proxy,
        stop_price_usd=stop_price,
        target_price_usd=target_price,
        stop_bps=stop_bps,
        target_bps=target_bps,
        raw_rr=raw_rr,
        spread_bps=spread_bps,
        setup_noul=setup_noul,
        stop_noul=stop_noul,
        target_obstructed_noul=None,
        p_min2=min(setup_noul, stop_noul),
        prior_bar_volume=prior_bar_volume,
        dir_gap_bps=25.0,
        qqq_align_bps=15.0,
        pm_align_bps=10.0,
        pm_range_bps=35.0,
        pm_volume=5_000.0,
        pm_break=1,
        passes_v53_structural=True,
        joint_confirm_sum=setup_noul + stop_noul,
        stop_above_half=stop_noul > 0.5,
        modeled_rr=modeled_rr,
    )


def test_v54_structural_filter_parity() -> None:
    # DZ20 excludes [0.20, 0.50), admits 0.19 and 0.50.
    assert not passes_v54_structural(_proposal(stop_price=99.0, target_price=100.20, modeled_rr=0.20))
    assert not passes_v54_structural(_proposal(stop_price=99.0, target_price=100.49, modeled_rr=0.49))
    assert passes_v54_structural(_proposal(stop_price=99.2, target_price=100.15, modeled_rr=0.19))
    assert passes_v54_structural(_proposal(stop_price=99.0, target_price=100.50, modeled_rr=0.50))

    # wideStop90 excludes stop >= 90bp when rr < 0.50, allows 80bp stop with rr < 0.20.
    assert passes_v54_structural(_proposal(stop_price=99.20, target_price=100.15, modeled_rr=0.19))
    assert not passes_v54_structural(_proposal(stop_price=99.10, target_price=100.15, modeled_rr=0.19))
    assert passes_v54_structural(_proposal(stop_price=99.10, target_price=100.45, modeled_rr=0.50))

    # Target floor >= 10bp, breakdown exclusions, morning cutoff 150m, and 17-symbol v54 universe.
    assert not passes_v54_structural(_proposal(stop_price=99.5, target_price=100.08, modeled_rr=0.60))
    assert not passes_v54_structural(_proposal(setup="BASE_BREAKDOWN"))
    assert not passes_v54_structural(_proposal(decision_minute=150.0))
    assert not passes_v54_structural(_proposal(symbol="SPY"))
    filtered = filter_v54_proposals({"2026-11-10": [_proposal(symbol="NVDA"), _proposal(symbol="SPY")]}, ["2026-11-10"])
    assert [p.symbol for p in filtered["2026-11-10"]] == ["NVDA"]


def test_exit_modes_be20_unchoked_and_close_trail_causality() -> None:
    prop = _proposal(decision_minute=10.5, entry_proxy=100.0, stop_price=99.0, target_price=101.0)
    # Entry at minute 11. Extended 1.5x target = 101.50.
    bars = _flat_bars(100.0)
    # Bar 11 rallies +25bp intrabar (arms BE20 strictly for bar 12+) then closes at 100.10.
    bars[11] = _bar(100.0, 100.25, 99.95, 100.10)
    # Bar 12 pulls back to 100.00 (hits BE20 stop at ~100.05 in v54_be20_45m, survives unchoked).
    bars[12] = _bar(100.08, 100.10, 99.99, 100.05)
    # Bar 70 (past 45m hold) hits 101.55 (extended 1.5x target).
    for m in range(13, 70):
        bars[m] = _bar(100.20, 100.30, 100.10, 100.20)
    bars[70] = _bar(101.20, 101.60, 101.10, 101.55)

    be_cfg = CompoundReplayConfig(exit_mode="v54_be20_45m", slippage_bps_per_side=0.0, max_holding_minutes=45)
    be_out, be_skip = simulate_compound_outcome(prop, bars, be_cfg)
    assert be_skip is None and be_out is not None
    assert be_out.exit_reason == "BE_STOP"
    assert be_out.exit_minute == 12
    assert be_out.is_stop

    un_cfg = CompoundReplayConfig(exit_mode="unchoked_session", slippage_bps_per_side=0.0, max_holding_minutes=385)
    un_out, un_skip = simulate_compound_outcome(prop, bars, un_cfg)
    assert un_skip is None and un_out is not None
    assert un_out.exit_reason == "TARGET"
    assert un_out.exit_minute == 70
    assert un_out.exit_price_usd == pytest.approx(101.50)

    # Close-anchored trailing stop ignores intrabar wick MFE, ignores target cap, arms after close >= +50bp.
    bars_tr = _flat_bars(100.0)
    bars_tr[11] = _bar(100.0, 100.80, 99.95, 100.30)  # wick +80bp, close only +30bp -> MUST NOT arm
    bars_tr[12] = _bar(100.30, 100.35, 99.90, 100.20)  # pulls back below 100.30 -> survives
    bars_tr[13] = _bar(100.20, 102.00, 100.15, 101.80)  # close +180bp -> arms trail at 101.80 * 0.995 = 101.29
    bars_tr[14] = _bar(101.70, 102.50, 101.60, 102.00)  # close +200bp -> tightens trail to 101.49 (no target cap!)
    bars_tr[15] = _bar(101.60, 101.70, 101.40, 101.45)  # hits trail stop 101.49

    tr_cfg = CompoundReplayConfig(
        exit_mode="close_trail_uncapped",
        slippage_bps_per_side=0.0,
        max_holding_minutes=385,
        close_trail_trigger_bps=50.0,
        close_trail_distance_bps=50.0,
    )
    tr_out, tr_skip = simulate_compound_outcome(prop, bars_tr, tr_cfg)
    assert tr_skip is None and tr_out is not None
    assert tr_out.exit_reason == "TRAIL_STOP"
    assert tr_out.exit_minute == 15
    assert tr_out.exit_price_usd == pytest.approx(101.49)
    assert tr_out.is_stop


def test_flow_exhaustion_gate_causality_and_benchmarks() -> None:
    d = "2026-11-10"
    nvda_bars = _flat_bars(100.0)
    qqq_bars = _flat_bars(100.0)
    iwm_bars = _flat_bars(100.0)
    # Completed minutes 5..14: NVDA rallies +40bp, QQQ flat -> +40bp relative extension (>25bp veto).
    nvda_bars[14] = _bar(100.0, 100.45, 100.0, 100.40)
    # Future bar 15 mutates wildly -> must NOT change decision at 15.5.
    nvda_bars[15] = _bar(100.40, 105.0, 90.0, 92.0)

    rth = {("NVDA", d): nvda_bars, ("QQQ", d): qqq_bars, ("IWM", d): iwm_bars}
    p_long = _proposal(symbol="NVDA", direction=1, decision_minute=15.5, session_date=d)
    ok_long, ext_long, reason_long = evaluate_flow_exhaustion_gate(p_long, rth)
    assert not ok_long
    assert reason_long == "RELATIVE_FLOW_EXTENSION_EXCEEDED"
    assert ext_long == pytest.approx(40.0, abs=1e-6)

    # Opposite direction sees -40bp relative extension -> admitted.
    p_short = _proposal(symbol="NVDA", direction=-1, decision_minute=15.5, session_date=d)
    ok_short, ext_short, reason_short = evaluate_flow_exhaustion_gate(p_short, rth)
    assert ok_short and reason_short is None
    assert ext_short == pytest.approx(-40.0, abs=1e-6)

    # Future bar invariance check (before mutating QQQ for the fallback benchmark test).
    nvda_bars[15] = _bar(100.40, 100.41, 100.39, 100.40)
    ok_long_2, ext_long_2, _ = evaluate_flow_exhaustion_gate(p_long, rth)
    assert ok_long_2 == ok_long and ext_long_2 == pytest.approx(ext_long, abs=1e-12)

    # QQQ uses IWM fallback benchmark.
    qqq_bars[14] = _bar(100.0, 100.35, 100.0, 100.30)
    p_qqq = _proposal(symbol="QQQ", direction=1, decision_minute=15.5, session_date=d)
    ok_qqq, ext_qqq, _ = evaluate_flow_exhaustion_gate(p_qqq, rth)
    assert not ok_qqq
    assert ext_qqq == pytest.approx(30.0, abs=1e-6)

    # Stale/missing history fails closed by default.
    assert not evaluate_flow_exhaustion_gate(_proposal(symbol="AMD", decision_minute=15.5, session_date=d), rth)[0]


def test_causal_breadth_entry_veto_and_flip_exit() -> None:
    d = "2026-11-10"
    syms = sorted(V54_CANDIDATE_SYMBOLS)[:10]
    rth: dict[tuple[str, str], dict[int, MinuteBar]] = {}
    for idx, sym in enumerate(syms):
        bars = _flat_bars(100.0)
        for m in range(0, 16):
            # 2 symbols bullish, 8 bearish -> long breadth = 2000bp (<3000 entry veto, <2500 flip exit).
            if idx < 2:
                bars[m] = _bar(100.0, 100.6, 99.9, 100.5)
            else:
                bars[m] = _bar(100.0, 100.1, 99.4, 99.5)
        rth[(sym, d)] = bars

    snaps = precompute_causal_breadth(rth, [d], universe_symbols=frozenset(syms), min_universe_symbols=10)
    # Warmup < 5 min must be insufficient.
    assert not snaps[(d, 3)].sufficient
    assert snaps[(d, 4)].sufficient
    assert snaps[(d, 10)].long_breadth_bps == 2000
    assert snaps[(d, 10)].short_breadth_bps == 8000

    # Flip exit on a long position: bar 10 completes with 2000bp < 2500bp -> exits at bar 11 open.
    nvda_bars = _flat_bars(100.0)
    nvda_bars[11] = _bar(100.25, 100.30, 100.20, 100.25)
    p = _proposal(symbol="NVDA", direction=1, decision_minute=9.5, session_date=d, stop_price=99.0, target_price=102.0)
    cfg = CompoundReplayConfig(
        exit_mode="unchoked_session",
        max_holding_minutes=385,
        slippage_bps_per_side=0.0,
        enable_breadth_flip_exit=True,
        breadth_flip_exit_bps=2500,
    )
    out, skip = simulate_compound_outcome(p, nvda_bars, cfg, breadth_by_date_minute=snaps)
    assert skip is None and out is not None
    assert out.exit_reason == "REGIME_FLIP"
    assert out.exit_minute == 11
    assert out.exit_price_usd == pytest.approx(100.25)

    # Stop-gap precedence over flip exit at bar 11 open.
    nvda_bars[11] = _bar(98.50, 99.00, 98.40, 98.60)
    out_gap, _ = simulate_compound_outcome(p, nvda_bars, cfg, breadth_by_date_minute=snaps)
    assert out_gap is not None and out_gap.exit_reason == "STOP_GAP" and out_gap.is_stop


def test_passive_first_timed_exit_and_adaptive_stop_collar() -> None:
    # Strict trade-through earns zero-slippage passive fill.
    bars = {
        45: _bar(100.00, 100.02, 99.95, 100.01),  # high >= 100.00 + 0.01 -> passive fill
        46: _bar(100.01, 100.05, 99.98, 100.02),
        47: _bar(100.02, 100.05, 99.98, 100.02),
    }
    px, ex_m, reason, is_stop = simulate_passive_first_timed_exit(bars, 45, 1, 99.0, 3.0)
    assert (px, ex_m, reason, is_stop) == (pytest.approx(100.00), 45, "TIME_PASSIVE", False)

    # Ambiguous stop vs passive -> stop precedence wins.
    bars_stop = {45: _bar(100.00, 100.05, 98.90, 99.50)}
    px_s, _, reason_s, is_stop_s = simulate_passive_first_timed_exit(bars_stop, 45, 1, 99.0, 3.0)
    assert is_stop_s and reason_s == "STOP" and px_s < 99.0

    # Adverse drift >8bp on bar 46 aborts immediately to marketable exit.
    bars_abort = {
        45: _bar(100.00, 100.00, 99.95, 99.96),  # no trade-through
        46: _bar(99.90, 99.95, 99.85, 99.92),  # -10bp adverse open vs 100.00 -> abort
    }
    px_a, ex_a, reason_a, is_stop_a = simulate_passive_first_timed_exit(bars_abort, 45, 1, 99.0, 2.0)
    assert not is_stop_a and ex_a == 46 and reason_a == "TIME_PASSIVE_ABORT"
    assert px_a == pytest.approx(99.90 * (1.0 - 2.0 / 10_000.0))

    # 2-bar timeout escalates to marketable at bar 47 open.
    bars_to = {
        45: _bar(100.00, 100.00, 99.96, 99.98),
        46: _bar(99.98, 99.98, 99.95, 99.97),
        47: _bar(99.95, 100.05, 99.94, 100.02),
    }
    px_t, ex_t, reason_t, is_stop_t = simulate_passive_first_timed_exit(bars_to, 45, 1, 99.0, 2.0)
    assert not is_stop_t and ex_t == 47 and reason_t == "TIME_PASSIVE_TIMEOUT"
    assert px_t == pytest.approx(99.95 * (1.0 - 2.0 / 10_000.0))

    # Adaptive collar formula: clamp(max(8, 0.75 * range, 1.5 * spread), 8, 35).
    assert compute_adaptive_stop_collar_bps(_bar(100.0, 100.05, 99.95, 100.0), 2.0) == pytest.approx(8.0)
    assert compute_adaptive_stop_collar_bps(_bar(100.0, 100.20, 99.80, 100.0), 2.0) == pytest.approx(30.0)
    assert compute_adaptive_stop_collar_bps(_bar(100.0, 100.05, 99.95, 100.0), 10.0) == pytest.approx(15.0)
    assert compute_adaptive_stop_collar_bps(_bar(100.0, 101.00, 99.00, 100.0), 40.0) == pytest.approx(35.0)


def test_codex_review_regressions_participation_breadth_loso_and_hash() -> None:
    # 1) P1: Passive-first exit enforces 10% bar-volume participation cap across partial slices.
    bars_partial = {
        45: _bar(100.00, 100.05, 99.95, 100.02, volume=500.0),  # 10% cap = 50 shares passive @ 100.00
        46: _bar(99.90, 99.95, 99.85, 99.92, volume=1000.0),  # abort >8bp -> 50 shares marketable @ 99.90*(1-2bp)
    }
    px_p, ex_p, reason_p, stop_p = simulate_passive_first_timed_exit(bars_partial, 45, 1, 99.0, 2.0, target_shares=100)
    expected_vwap = 0.5 * 100.00 + 0.5 * (99.90 * (1.0 - 2.0 / 10_000.0))
    assert not stop_p and ex_p == 46 and reason_p == "TIME_PASSIVE_PARTIAL"
    assert px_p == pytest.approx(expected_vwap)

    # Insufficient volume through session end returns INCOMPLETE_EXIT (never silently drops shares).
    bars_thin = {45: _bar(100.00, 100.05, 99.95, 100.02, volume=10.0)}
    _, _, reason_thin, _ = simulate_passive_first_timed_exit(
        bars_thin, 45, 1, 99.0, 2.0, target_shares=100, max_session_minute=45
    )
    assert reason_thin == "INCOMPLETE_EXIT"

    # simulate_compound_outcome must propagate INCOMPLETE_EXIT instead of overwriting via forward scan.
    p_thin = _proposal(decision_minute=10.5, entry_proxy=100.0, stop_price=99.0, target_price=105.0)
    comp_thin_bars = _flat_bars(100.0, volume=10.0)
    out_thin, skip_thin = simulate_compound_outcome(
        p_thin,
        comp_thin_bars,
        CompoundReplayConfig(
            exit_mode="v54_be20_45m",
            max_holding_minutes=45,
            enable_passive_timed_exit=True,
            slippage_bps_per_side=2.0,
        ),
        target_shares=10_000,
    )
    assert skip_thin == "INCOMPLETE_EXIT" and out_thin is not None and out_thin.exit_reason == "INCOMPLETE_EXIT"

    # Delayed timed exit (missing deadline bar) must also obey passive participation limits.
    del comp_thin_bars[56]  # entry_minute=11, max_holding_minutes=45 -> end_min=56
    out_del, skip_del = simulate_compound_outcome(
        p_thin,
        comp_thin_bars,
        CompoundReplayConfig(
            exit_mode="v54_be20_45m",
            max_holding_minutes=45,
            enable_passive_timed_exit=True,
            slippage_bps_per_side=2.0,
        ),
        target_shares=10_000,
    )
    assert skip_del == "INCOMPLETE_EXIT" and out_del is not None and out_del.exit_reason == "INCOMPLETE_EXIT"

    # 4) P2: Exact integer VWAP tie preservation ($99.99 identical OHLC bars -> 0 bps breadth, not 5000 bps).
    d_tie = "2026-11-10"
    syms_tie = sorted(V54_CANDIDATE_SYMBOLS)[:10]
    rth_tie = {
        (sym, d_tie): {m: _bar(99.99, 99.99, 99.99, 99.99, volume=10_000.0) for m in range(6)} for sym in syms_tie
    }
    snaps_tie = precompute_causal_breadth(
        rth_tie, [d_tie], universe_symbols=frozenset(syms_tie), min_universe_symbols=10
    )
    assert snaps_tie[(d_tie, 5)].sufficient
    assert snaps_tie[(d_tie, 5)].long_breadth_bps == 0
    assert snaps_tie[(d_tie, 5)].short_breadth_bps == 0

    # 5) P2: Shortened session (210m half-day like 2026-11-27) flattens at minute 205 instead of 385.
    bars_half = _flat_bars(100.0, start_m=0, end_m=209, volume=10_000.0)
    p_half = _proposal(decision_minute=10.5, entry_proxy=100.0, stop_price=95.0, target_price=110.0)
    out_half, skip_half = simulate_compound_outcome(
        p_half,
        bars_half,
        CompoundReplayConfig(exit_mode="unchoked_session", max_holding_minutes=385, slippage_bps_per_side=0.0),
        session_close_minute=210,
    )
    assert skip_half is None and out_half is not None
    assert out_half.exit_reason == "TIME"
    assert out_half.exit_minute == 204

    # 6) P2: BE20 directional penny quantization (LONG rounds UP: 100.01*1.0005=100.060005 -> 100.07).
    bars_be_q = _flat_bars(100.01)
    bars_be_q[11] = _bar(100.01, 100.30, 100.00, 100.20)
    bars_be_q[12] = _bar(100.15, 100.18, 100.065, 100.10)  # hits 100.07 quantized stop (misses unrounded 100.060005)
    p_be_q = _proposal(decision_minute=10.5, entry_proxy=100.01, stop_price=99.0, target_price=102.0)
    out_be_q, skip_be_q = simulate_compound_outcome(
        p_be_q, bars_be_q, CompoundReplayConfig(exit_mode="v54_be20_45m", slippage_bps_per_side=0.0)
    )
    assert skip_be_q is None and out_be_q is not None
    assert out_be_q.exit_reason == "BE_STOP"
    assert out_be_q.exit_minute == 12
    assert out_be_q.exit_price_usd == pytest.approx(100.07)

    # 7) P2: Incomplete LOSO replay sets allComplete=False and lists incomplete symbol.
    d_inc = "2026-11-10"
    b_ok = _flat_bars(100.0, volume=100_000.0)
    b_inc = _flat_bars(100.0, volume=5.0)
    loso_inc = _run_compound_loso(
        {
            d_inc: [
                _proposal(proposal_id="n1", symbol="NVDA", decision_minute=10.5, stop_price=99.5, target_price=105.0),
                _proposal(proposal_id="a1", symbol="AMD", decision_minute=10.5, stop_price=99.5, target_price=105.0),
            ]
        },
        [d_inc],
        {("NVDA", d_inc): b_ok, ("AMD", d_inc): b_inc},
        lambda _d, _p: 1.0,
        CompoundReplayConfig(exit_mode="v54_be20_45m", max_holding_minutes=45, enable_passive_timed_exit=True),
        CompoundReplayConfig(exit_mode="v54_be20_45m", max_holding_minutes=45),
        flow_admitted=None,
        breadth_map=None,
    )
    assert not loso_inc["allComplete"]
    assert "NVDA" in loso_inc["incompleteSymbols"]

    # 8) P2: Deferred BE20 arming retains cumulative peak favorable excursion.
    bars_def = _flat_bars(100.0)
    bars_def[11] = _bar(100.0, 100.25, 99.98, 100.04)  # crosses +20bp trigger, closes below $100.05 candidate
    bars_def[12] = _bar(100.04, 100.15, 100.03, 100.10)  # never recrosses +20bp, closes above $100.05 -> arms!
    bars_def[13] = _bar(100.08, 100.10, 100.00, 100.02)  # triggers BE_STOP at $100.05
    p_def = _proposal(decision_minute=10.5, entry_proxy=100.0, stop_price=99.0, target_price=102.0)
    out_def, skip_def = simulate_compound_outcome(
        p_def, bars_def, CompoundReplayConfig(exit_mode="v54_be20_45m", slippage_bps_per_side=0.0)
    )
    assert skip_def is None and out_def is not None
    assert out_def.exit_reason == "BE_STOP"
    assert out_def.exit_minute == 13
    assert out_def.exit_price_usd == pytest.approx(100.05)

    # 9) P2: Incomplete permutation audit marks allComplete=False and pValue=1.0.
    perm_inc = _run_compound_permutation(
        {
            d_inc: [
                _proposal(proposal_id="n1", symbol="NVDA", decision_minute=10.5, stop_price=99.5, target_price=105.0),
                _proposal(proposal_id="a1", symbol="AMD", decision_minute=10.5, stop_price=99.5, target_price=105.0),
            ]
        },
        [d_inc],
        {("NVDA", d_inc): b_ok, ("AMD", d_inc): b_inc},
        lambda _d, p: 1.0 if p.symbol == "NVDA" else 0.0,
        CompoundReplayConfig(exit_mode="v54_be20_45m", max_holding_minutes=45, enable_passive_timed_exit=True),
        flow_admitted=None,
        breadth_map=None,
        n_draws=10,
        seed=42,
    )
    assert not perm_inc["allComplete"]
    assert perm_inc["incompleteDraws"] > 0
    assert perm_inc["pValue"] == 1.0

    # 10) P2: Extended target directional penny quantization (LONG DOWN: 100 + 1.5*1.01 = 101.515 -> 101.51).
    # Under strict_target_trade_through=True, exact touch high=101.51 must NOT fill; high=101.52 fills at 101.51.
    bars_tgt_q = _flat_bars(100.0)
    bars_tgt_q[12] = _bar(100.50, 101.51, 100.40, 101.20)
    bars_tgt_q[13] = _bar(101.20, 101.52, 101.10, 101.40)
    p_tgt_q = _proposal(decision_minute=10.5, entry_proxy=100.0, stop_price=99.0, target_price=101.01)
    out_tgt_q, skip_tgt_q = simulate_compound_outcome(
        p_tgt_q,
        bars_tgt_q,
        CompoundReplayConfig(exit_mode="unchoked_session", max_holding_minutes=385, slippage_bps_per_side=0.0),
    )
    assert skip_tgt_q is None and out_tgt_q is not None
    assert out_tgt_q.exit_reason == "TARGET"
    assert out_tgt_q.exit_minute == 13
    assert out_tgt_q.exit_price_usd == pytest.approx(101.51)

    # 11) P2: Completed-bar holding deadline closes at minute 60 close ($100), not minute 61 open ($103).
    bars_dl = _flat_bars(100.0, start_m=0, end_m=70)
    bars_dl[61] = _bar(103.0, 103.5, 102.5, 103.0)
    p_dl = _proposal(decision_minute=15.5, entry_proxy=100.0, stop_price=95.0, target_price=110.0)
    out_dl, skip_dl = simulate_compound_outcome(
        p_dl, bars_dl, CompoundReplayConfig(exit_mode="v54_be20_45m", max_holding_minutes=45, slippage_bps_per_side=0.0)
    )
    assert skip_dl is None and out_dl is not None
    assert out_dl.exit_reason == "TIME"
    assert out_dl.exit_minute == 60
    assert out_dl.exit_price_usd == pytest.approx(100.0)

    # 2) P2: Breadth snapshot excludes symbols whose minute-0 bar has zero volume.
    d = "2026-11-10"
    syms = sorted(V54_CANDIDATE_SYMBOLS)[:10]
    rth_zero = {}
    for idx, sym in enumerate(syms):
        b = _flat_bars(100.0, volume=10_000.0)
        if idx == 0:
            b[0] = _bar(100.0, 100.0, 100.0, 100.0, volume=0.0)
        rth_zero[(sym, d)] = b
    snaps_zero = precompute_causal_breadth(rth_zero, [d], universe_symbols=frozenset(syms), min_universe_symbols=10)
    assert not snaps_zero[(d, 10)].sufficient
    assert snaps_zero[(d, 10)].observed_symbols == 9

    # 3) P2: LOSO excludes the same symbol from both candidate and control replays.
    b_nvda = _flat_bars(100.0, volume=100_000.0)
    b_nvda[12] = _bar(100.0, 101.60, 99.95, 101.55, volume=100_000.0)
    b_amd = _flat_bars(100.0, volume=100_000.0)
    b_amd[12] = _bar(100.0, 100.05, 99.40, 99.45, volume=100_000.0)
    rth_loso = {("NVDA", d): b_nvda, ("AMD", d): b_amd}
    props_loso = {
        d: [
            _proposal(proposal_id="n1", symbol="NVDA", decision_minute=10.5, stop_price=99.5, target_price=101.0),
            _proposal(proposal_id="a1", symbol="AMD", decision_minute=10.5, stop_price=99.5, target_price=101.0),
        ]
    }
    cfg_loso = CompoundReplayConfig(exit_mode="unchoked_session", max_holding_minutes=385, slippage_bps_per_side=0.0)
    loso = _run_compound_loso(
        props_loso,
        [d],
        rth_loso,
        lambda _d, _p: 1.0,
        cfg_loso,
        cfg_loso,
        flow_admitted=None,
        breadth_map=None,
    )
    # With identical cand and ctrl policies, every LOSO delta MUST be identically 0.0.
    assert loso["minDeltaUsd"] == 0.0


def test_reg_t_4x_buying_power_and_short_collateral() -> None:
    d = "2026-11-10"
    bars = {
        ("NVDA", d): _flat_bars(100.0, volume=100_000.0),
        ("AMD", d): _flat_bars(100.0, volume=100_000.0),
    }
    props = {
        d: [
            _proposal(
                proposal_id="p1",
                symbol="NVDA",
                direction=1,
                decision_minute=10.5,
                stop_price=99.5,
                target_price=101.0,
                prior_bar_volume=100_000.0,
            ),
            _proposal(
                proposal_id="p2",
                symbol="AMD",
                direction=1,
                decision_minute=10.5,
                stop_price=99.5,
                target_price=101.0,
                prior_bar_volume=100_000.0,
            ),
        ]
    }
    # Reg-T 4x BP allows 2 x 1.5x long = 3.0x gross inside 4x BP.
    cfg_regt = CompoundReplayConfig(
        starting_equity_usd=100_000.0,
        slippage_bps_per_side=0.0,
        exit_mode="unchoked_session",
        max_holding_minutes=385,
        max_gross_weight=3.0,
        max_net_weight=3.0,
        max_position_weight=1.5,
        risk_budget_bps=100.0,
        max_open_risk_bps=300.0,
        buying_power_multiplier=4.0,
    )
    res_l = replay_compound_portfolio(props, [d], bars, lambda _d, _p: 1.0, cfg_regt)
    assert res_l.replay.trade_count == 2
    assert res_l.peak_gross_usd > 200_000.0
    assert res_l.peak_bp_used_usd <= 400_000.0

    # Short positions consume 1.5x collateral per dollar notional inside 4x BP.
    props_s = {
        d: [
            _proposal(
                proposal_id="s1",
                symbol="NVDA",
                direction=-1,
                decision_minute=10.5,
                stop_price=100.5,
                target_price=99.0,
                prior_bar_volume=100_000.0,
            ),
            _proposal(
                proposal_id="s2",
                symbol="AMD",
                direction=-1,
                decision_minute=10.5,
                stop_price=100.5,
                target_price=99.0,
                prior_bar_volume=100_000.0,
            ),
        ]
    }
    res_s = replay_compound_portfolio(props_s, [d], bars, lambda _d, _p: 1.0, cfg_regt)
    assert res_s.replay.trade_count == 2
    assert res_s.peak_short_collateral_usd == pytest.approx(res_s.peak_gross_usd * 1.5)
    assert res_s.peak_bp_used_usd <= 400_000.0


def test_end_to_end_synthetic_study_and_output_schema(tmp_path: Path) -> None:
    bundle = tmp_path / "bundle"
    (bundle / "live-ch").mkdir(parents=True)
    (bundle / "live-pg").mkdir(parents=True)
    (bundle / "wave2-compounding-ledger.json").write_text(
        json.dumps(
            {
                "liveProductionState": {"account1EquityUsd": 92905.77, "account1BuyingPowerUsd": 371623.08},
                "reconciledBaseline": {"all68SessionsPaperNetUsd": -7151.61},
            }
        ),
        encoding="utf-8",
    )

    syms = sorted(V54_CANDIDATE_SYMBOLS)[:12]
    dates = (
        [f"2026-11-{day:02d}" for day in range(2, 7)]
        + [f"2026-11-{day:02d}" for day in range(9, 14)]
        + [f"2026-11-{day:02d}" for day in range(16, 21)]
    )

    bar_path = bundle / "live-ch" / "iex_1m_bars_20260824_20261218.tsv.gz"
    rec_path = bundle / "live-pg" / "jev_completed_receipts.tsv.gz"

    with gzip.open(bar_path, "wt", encoding="utf-8") as bf, gzip.open(rec_path, "wt", encoding="utf-8") as rf:
        bf.write(
            "universe_id\tfeed\tmarket_session\tsymbol\tts_utc\topen\thigh\tlow\tclose\tvolume\tvwap\ttrade_count\n"
        )
        rf.write(
            "request_id\tcycle_id\tsymbol\tobserved_at\tbid_micros\task_micros\tcapital_micros\t"
            "disposition_status\tjev_status\tjev_model\tjev_started_at\tjev_completed_at\t"
            "jev_answers_json\tproposals_json\n"
        )
        for d_idx, d in enumerate(dates):
            base_ny = datetime.fromisoformat(f"{d}T09:30:00").replace(tzinfo=NY_TZ)
            for s_idx, sym in enumerate(syms):
                px = 100.0
                # Alternate drift so training labels have both classes.
                drift = 0.04 if (d_idx + s_idx) % 2 == 0 else -0.02
                for m in range(0, 390):
                    if m not in (0, *range(1, 25), 55, 56, 384, 385, 386, 387):
                        continue
                    c = max(90.0, px + drift)
                    ts_utc = (base_ny + timedelta(minutes=m)).astimezone(UTC).isoformat().replace("+00:00", "Z")
                    bf.write(
                        f"torghut-core-equity-v3\tiex\tregular\t{sym}\t{ts_utc}\t"
                        f"{px:.2f}\t{max(px, c) + 0.05:.2f}\t{min(px, c) - 0.05:.2f}\t{c:.2f}\t10000\t{c:.2f}\t20\n"
                    )
                    px = c
            for s_idx in range(4):
                sym = syms[s_idx]
                comp_utc = (
                    (base_ny + timedelta(minutes=12, seconds=30)).astimezone(UTC).isoformat().replace("+00:00", "Z")
                )
                is_win = (d_idx + s_idx) % 2 == 0
                answers = {
                    "equity_support_recovery_confirmed": {"noul": 0.85 if is_win else 0.71, "type": "noul"},
                    "equity_support_recovery_stop_invalidates": {"noul": 0.82 if is_win else 0.71, "type": "noul"},
                }
                proposals = [
                    {
                        "proposalId": f"{d}-{sym}-{s_idx}",
                        "positionSide": "LONG",
                        "source": {"setup": "SUPPORT_RECOVERY"},
                        "stopPriceMicros": "99500000",
                        "profitLimitPriceMicros": "100800000" if is_win else "100600000",
                    }
                ]
                rf.write(
                    f"r-{d}-{s_idx}\tc-{d}-{s_idx}\t{sym}\t{comp_utc}\t99990000\t100010000\t92905770000\t"
                    f"READY\tRECEIVED\tjev-1.14.0\t{comp_utc}\t{comp_utc}\t"
                    f"{json.dumps(answers)}\t{json.dumps(proposals)}\n"
                )

    proof1, m1 = run_w2_fullstack_study(
        bundle,
        verify_manifest=False,
        warmup_sessions=4,
        n_permutations=20,
        n_bootstrap=200,
        seed=42,
    )
    proof2, m2 = run_w2_fullstack_study(
        bundle,
        verify_manifest=False,
        warmup_sessions=4,
        n_permutations=20,
        n_bootstrap=200,
        seed=42,
    )
    assert proof1 == proof2
    assert m1 == m2

    required_keys = {
        "arm",
        "wave",
        "branch",
        "commitSha",
        "prNumber",
        "prMerged",
        "verdict",
        "category",
        "baselineDailyUsd",
        "candidateDailyUsd",
        "deltaDailyUsd",
        "sharpe",
        "maxDrawdownUsd",
        "winRate",
        "minLosoUsd",
        "costStressBps",
        "regimeSplits",
        "reliabilityImpact",
        "keyFindings",
        "nextCompoundingStep",
    }
    assert required_keys.issubset(m1.keys())
    assert m1["arm"] == "W2-FULLSTACK"
    assert m1["wave"] == "W2"
    assert "S2_alt" in m1["ladderResults"]["2"]
    assert "S2_alt" in m1["antiOverfit"]["fullLadderCscvS8"]["arms"]
    assert m1["v55Blueprint"]["selectedMinimalDofArm"] in {"S1", "S1b", "S2", "S3", "S4", "S5"}
    # 4) P2: frozenLastFoldParams reconstructs the exact unrounded model hash.
    scorer = m1["v55Blueprint"]["metaLabelScorer"]
    fp = scorer["frozenLastFoldParams"]
    rebuilt = FittedMetaLabelModel(
        feature_set=scorer["featureSet"],
        means=tuple(fp["means"]),
        stds=tuple(fp["stds"]),
        weights=tuple(fp["weights"]),
        intercept=fp["intercept"],
        target_extension_multiplier=scorer["targetExtensionMultiplier"],
        rr_cap=scorer["rrCap"],
        cost_ref_bps=scorer["costRefBps"],
        min_stop_bps=scorer["minStopBps"],
        ev_scale=scorer["evScale"],
        max_multiplier=scorer["maxMultiplier"],
        train_sessions=fp["trainSessions"],
        train_examples=fp["trainExamples"],
    )
    assert rebuilt.canonical_hash() == fp["canonicalHash"]
    assert "VERDICT:" in proof1


def test_stop_bps_tie_breaker_prefers_tightest_stop() -> None:
    # Exact tie on (score, p_min2): AMD has tighter 30bp stop, NVDA has wider 80bp stop.
    # Matches services/bayn/src/jev/decision.ts:162-163 (tightest stop wins tie).
    d = "2026-11-10"
    bars = {
        ("AMD", d): _flat_bars(100.0, volume=100_000.0),
        ("NVDA", d): _flat_bars(100.0, volume=100_000.0),
    }
    props = {
        d: [
            _proposal(
                proposal_id="nvda_wide",
                symbol="NVDA",
                decision_minute=10.5,
                stop_price=99.20,  # 80bp stop
                target_price=101.60,  # raw_rr = 2.0
                setup_noul=0.80,
                stop_noul=0.80,
            ),
            _proposal(
                proposal_id="amd_tight",
                symbol="AMD",
                decision_minute=10.5,
                stop_price=99.70,  # 30bp stop
                target_price=100.60,  # raw_rr = 2.0
                setup_noul=0.80,
                stop_noul=0.80,
            ),
        ]
    }
    cfg = CompoundReplayConfig(
        starting_equity_usd=100_000.0,
        slippage_bps_per_side=0.0,
        exit_mode="unchoked_session",
        max_holding_minutes=385,
        max_concurrent_positions=1,
    )
    res = replay_compound_portfolio(props, [d], bars, lambda _d, _p: 1.0, cfg)
    assert res.replay.trade_count == 1
    assert res.replay.trades[0].symbol == "AMD"


def test_strict_target_trade_through_and_legacy_opt_out() -> None:
    # LONG: ext_tgt = 100.00 + 1.5 * 1.00 = 101.50.
    p_long = _proposal(decision_minute=10.5, entry_proxy=100.0, stop_price=99.0, target_price=101.0)
    bars_long = _flat_bars(100.0)
    # Exact touch intrabar and exact touch open must NOT fill under strict_target_trade_through=True.
    bars_long[12] = _bar(100.50, 101.50, 100.40, 101.00)
    bars_long[13] = _bar(101.50, 101.50, 101.10, 101.20)
    bars_long[14] = _bar(101.20, 101.51, 101.10, 101.40)

    strict_cfg = CompoundReplayConfig(
        exit_mode="unchoked_session",
        max_holding_minutes=385,
        slippage_bps_per_side=0.0,
        strict_target_trade_through=True,
    )
    out_l, skip_l = simulate_compound_outcome(p_long, bars_long, strict_cfg)
    assert skip_l is None and out_l is not None
    assert out_l.exit_reason == "TARGET"
    assert out_l.exit_minute == 14
    assert out_l.exit_price_usd == pytest.approx(101.50)

    # Legacy opt-out allows exact touch at bar 12.
    legacy_cfg = CompoundReplayConfig(
        exit_mode="unchoked_session",
        max_holding_minutes=385,
        slippage_bps_per_side=0.0,
        strict_target_trade_through=False,
    )
    out_l_old, skip_l_old = simulate_compound_outcome(p_long, bars_long, legacy_cfg)
    assert skip_l_old is None and out_l_old is not None
    assert out_l_old.exit_reason == "TARGET"
    assert out_l_old.exit_minute == 12
    assert out_l_old.exit_price_usd == pytest.approx(101.50)

    # SHORT: ext_tgt = 100.00 - 1.5 * 1.00 = 98.50.
    p_short = _proposal(decision_minute=10.5, direction=-1, entry_proxy=100.0, stop_price=101.0, target_price=99.0)
    bars_short = _flat_bars(100.0)
    bars_short[12] = _bar(99.50, 99.60, 98.50, 99.00)  # exact touch low=98.50 -> no fill
    bars_short[13] = _bar(98.50, 98.90, 98.50, 98.80)  # exact touch open=98.50 -> no TARGET_GAP
    bars_short[14] = _bar(98.80, 98.90, 98.49, 98.60)  # strict penny trade-through -> fills at 98.50
    out_s, skip_s = simulate_compound_outcome(p_short, bars_short, strict_cfg)
    assert skip_s is None and out_s is not None
    assert out_s.exit_reason == "TARGET"
    assert out_s.exit_minute == 14
    assert out_s.exit_price_usd == pytest.approx(98.50)


def test_entry_bar_participation_cap_and_delayed_prior_bar_volume() -> None:
    d = "2026-11-10"
    # 1) Entry bar volume = 400 -> 25% cap = 100 shares even when prior_bar_volume = 10_000.
    b_thin_entry = _flat_bars(100.0, volume=10_000.0)
    b_thin_entry[11] = _bar(100.0, 100.05, 99.95, 100.0, volume=400.0)
    p1 = _proposal(
        proposal_id="thin_ent",
        symbol="NVDA",
        decision_minute=10.5,
        stop_price=99.5,
        target_price=101.0,
        prior_bar_volume=10_000.0,
    )
    cfg = CompoundReplayConfig(
        starting_equity_usd=100_000.0,
        slippage_bps_per_side=0.0,
        exit_mode="unchoked_session",
        max_holding_minutes=385,
        max_participation_rate=0.25,
        enforce_entry_bar_participation_cap=True,
    )
    res1 = replay_compound_portfolio({d: [p1]}, [d], {("NVDA", d): b_thin_entry}, lambda _d, _p: 1.0, cfg)
    assert res1.replay.trade_count == 1
    assert res1.replay.trades[0].shares == 100

    # 2) entry_delay_bars=2 -> entry_minute=13, actual prior bar = 12 (vol=200 -> cap=50 shares).
    b_delay = _flat_bars(100.0, volume=10_000.0)
    b_delay[12] = _bar(100.0, 100.05, 99.95, 100.0, volume=200.0)
    cfg_delay = CompoundReplayConfig(
        starting_equity_usd=100_000.0,
        slippage_bps_per_side=0.0,
        entry_delay_bars=2,
        exit_mode="unchoked_session",
        max_holding_minutes=385,
        max_participation_rate=0.25,
        enforce_entry_bar_participation_cap=True,
    )
    res2 = replay_compound_portfolio({d: [p1]}, [d], {("NVDA", d): b_delay}, lambda _d, _p: 1.0, cfg_delay)
    assert res2.replay.trade_count == 1
    assert res2.replay.trades[0].shares == 50

    # 3) Zero-volume actual prior bar under entry_delay_bars > 0 fails closed with ZERO_PRIOR_BAR_VOLUME.
    b_delay[12] = _bar(100.0, 100.05, 99.95, 100.0, volume=0.0)
    res3 = replay_compound_portfolio({d: [p1]}, [d], {("NVDA", d): b_delay}, lambda _d, _p: 1.0, cfg_delay)
    assert res3.replay.trade_count == 0
    assert res3.replay.skip_counts.get("ZERO_PRIOR_BAR_VOLUME") == 1


def test_audit_trade_quote_depth_execution_strict_00_and_zero_depth_controls() -> None:
    open_ms = 1_700_000_000_000

    def _sim_trade(*, direction: int = 1, shares: int = 100, exit_reason: str = "TIME", exit_px: float = 101.0):
        return SimulatedTrade(
            session_date="2026-11-16",
            decision_minute=10.5,
            entry_minute=11,
            exit_minute=15,
            symbol="NVDA",
            direction=direction,
            cluster="SEMICONDUCTORS",
            setup="SUPPORT_RECOVERY",
            shares=shares,
            fill_price_usd=100.0,
            exit_price_usd=exit_px,
            notional_usd=100.0 * shares,
            risk_usd=0.5 * shares,
            gross_pnl_usd=direction * (exit_px - 100.0) * shares,
            fees_usd=0.0,
            net_pnl_usd=direction * (exit_px - 100.0) * shares,
            multiplier=1.0,
            exit_reason=exit_reason,
            is_stop=(exit_reason == "STOP"),
            interior_missing_bars=0,
        )

    ent_ms = open_ms + 11 * 60_000
    ex_ms = open_ms + 15 * 60_000

    # 1) Never borrow :55 quote size when :00 entry bucket is missing.
    quotes_only_55 = {
        ent_ms - 5_000: QuoteBucket5s(ent_ms - 5_000, 99.98, 100.02, 500, 500),
        ex_ms: QuoteBucket5s(ex_ms, 100.98, 101.02, 500, 500),
    }
    res_55 = audit_trade_quote_depth_execution(_sim_trade(), open_ms, 390, quotes_only_55, slippage_bps_per_side=0.0)
    assert res_55.status == "ZERO_ENTRY_DEPTH"
    assert res_55.filled_shares == 0

    # 2) Zero displayed entry depth fails closed.
    quotes_zero_ent = {
        ent_ms: QuoteBucket5s(ent_ms, 99.98, 100.02, 500, 0),
        ex_ms: QuoteBucket5s(ex_ms, 100.98, 101.02, 500, 500),
    }
    res_ze = audit_trade_quote_depth_execution(_sim_trade(), open_ms, 390, quotes_zero_ent, slippage_bps_per_side=0.0)
    assert res_ze.status == "ZERO_ENTRY_DEPTH"
    assert res_ze.filled_shares == 0

    # 3) Marketable exit skips zero-depth buckets and VWAP-fills across positive-depth buckets only.
    quotes_walk = {
        ent_ms: QuoteBucket5s(ent_ms, 99.98, 100.00, 100, 100),  # fills 100 @ 100.00
        ex_ms: QuoteBucket5s(ex_ms, 102.00, 102.05, 0, 500),  # zero bid size -> MUST be skipped
        ex_ms + 5_000: QuoteBucket5s(ex_ms + 5_000, 101.00, 101.05, 40, 500),  # 40 @ 101.00
        ex_ms + 10_000: QuoteBucket5s(ex_ms + 10_000, 100.50, 100.55, 60, 500),  # 60 @ 100.50
    }
    res_walk = audit_trade_quote_depth_execution(_sim_trade(), open_ms, 390, quotes_walk, slippage_bps_per_side=0.0)
    assert res_walk.status == "FILLED"
    assert res_walk.filled_shares == 100
    assert res_walk.exit_price_usd == pytest.approx(0.4 * 101.00 + 0.6 * 100.50)
    assert res_walk.exit_bucket_ms == ex_ms + 10_000

    # 4) Unfilled marketable exit returns INCOMPLETE_EXIT_DEPTH (never credits zero-depth exit).
    quotes_inc = {
        ent_ms: QuoteBucket5s(ent_ms, 99.98, 100.00, 100, 100),
        ex_ms: QuoteBucket5s(ex_ms, 101.00, 101.05, 40, 500),
        ex_ms + 5_000: QuoteBucket5s(ex_ms + 5_000, 101.00, 101.05, 0, 500),
    }
    res_inc = audit_trade_quote_depth_execution(_sim_trade(), open_ms, 16, quotes_inc, slippage_bps_per_side=0.0)
    assert res_inc.status == "INCOMPLETE_EXIT_DEPTH"

    # 5) Resting TARGET exit requires strict penny trade-through in 5s trade buckets with positive volume.
    quotes_tgt = {ent_ms: QuoteBucket5s(ent_ms, 99.98, 100.00, 100, 100)}
    trades_exact = {ex_ms: TradeBucket5s(ex_ms, high=101.00, low=100.50, volume=1000)}
    res_tt_fail = audit_trade_quote_depth_execution(
        _sim_trade(exit_reason="TARGET", exit_px=101.00),
        open_ms,
        390,
        quotes_tgt,
        trades_exact,
        slippage_bps_per_side=0.0,
    )
    assert res_tt_fail.status == "TARGET_NOT_TRADED_THROUGH"

    trades_through = {ex_ms + 5_000: TradeBucket5s(ex_ms + 5_000, high=101.01, low=100.80, volume=250)}
    res_tt_ok = audit_trade_quote_depth_execution(
        _sim_trade(exit_reason="TARGET", exit_px=101.00),
        open_ms,
        390,
        quotes_tgt,
        trades_through,
        slippage_bps_per_side=0.0,
    )
    assert res_tt_ok.status == "FILLED"
    assert res_tt_ok.exit_price_usd == pytest.approx(101.00)
    assert res_tt_ok.exit_bucket_ms == ex_ms + 5_000


def test_binary_approval_multiplier_uniform_sizing_and_negative_controls() -> None:
    # 1) Invalid approved_multiplier fails closed immediately.
    for bad in (0.0, -0.5, math.nan, math.inf):
        with pytest.raises(ValueError, match="approved_multiplier"):
            make_binary_approval_multiplier({}, approved_multiplier=bad)

    # 2) Build a 2-DOF cal_only model where p ~ sigmoid(0.0) = 0.50 on mean features.
    # For stop=50bp, cost_ref=4bp -> cost_r=0.08.
    # eff_rr = min(2.0, raw_rr * 1.5):
    # - raw_rr=0.50 -> eff_rr=0.75 -> ev_r = 0.5*0.75 - 0.5 - 0.08 = -0.205 (vetoed)
    # - raw_rr=0.80 -> eff_rr=1.20 -> ev_r = 0.5*1.20 - 0.5 - 0.08 = +0.020 (continuous mult ~0.06 < 1.0)
    # - raw_rr=1.50 -> eff_rr=2.00 -> ev_r = 0.5*2.00 - 0.5 - 0.08 = +0.420 (continuous mult ~1.26 > 1.0)
    model = FittedMetaLabelModel(
        feature_set="cal_only",
        means=(0.0, 0.75),
        stds=(1.0, 1.0),
        weights=(0.0, 0.0),
        intercept=0.0,
        target_extension_multiplier=1.5,
        rr_cap=2.0,
        cost_ref_bps=4.0,
        min_stop_bps=15.0,
        ev_scale=3.0,
        max_multiplier=1.5,
        train_sessions=10,
        train_examples=100,
    )
    d = "2026-11-10"
    m_unit = make_binary_approval_multiplier({d: model})
    m_scaled = make_binary_approval_multiplier({d: model}, approved_multiplier=0.32)

    p_neg = _proposal(proposal_id="neg", symbol="AAPL", stop_price=99.50, target_price=100.25)
    p_mod = _proposal(proposal_id="mod", symbol="AMD", stop_price=99.50, target_price=100.40)
    p_hi = _proposal(proposal_id="hi", symbol="NVDA", stop_price=99.50, target_price=100.75)

    # Confirm continuous EV sizing throttles p_mod below 1.0 and boosts p_hi above 1.0.
    assert model.score_multiplier(p_neg).ev_r <= 0.0
    assert 0.0 < model.score_multiplier(p_mod).multiplier < 1.0
    assert model.score_multiplier(p_hi).multiplier > 1.0

    # Missing session_date fails closed.
    assert m_unit("2026-11-11", p_hi) == 0.0

    # Binary gate vetoes negative-EV and applies uniform weight to both positive-EV proposals.
    assert m_unit(d, p_neg) == 0.0
    assert m_unit(d, p_mod) == pytest.approx(1.0)
    assert m_unit(d, p_hi) == pytest.approx(1.0)
    assert m_scaled(d, p_neg) == 0.0
    assert m_scaled(d, p_mod) == pytest.approx(0.32)
    assert m_scaled(d, p_hi) == pytest.approx(0.32)

    # End-to-end replay: only positive-EV proposals execute, both with uniform multiplier=1.0.
    bars = {
        ("AAPL", d): _flat_bars(100.0, volume=100_000.0),
        ("AMD", d): _flat_bars(100.0, volume=100_000.0),
        ("NVDA", d): _flat_bars(100.0, volume=100_000.0),
    }
    cfg = CompoundReplayConfig(
        starting_equity_usd=100_000.0,
        slippage_bps_per_side=0.0,
        exit_mode="unchoked_session",
        max_holding_minutes=385,
        max_concurrent_positions=4,
        max_gross_weight=2.5,
        max_net_weight=2.5,
        max_position_weight=1.0,
        buying_power_multiplier=4.0,
    )
    res = replay_compound_portfolio({d: [p_neg, p_mod, p_hi]}, [d], bars, m_unit, cfg)
    assert {t.symbol for t in res.replay.trades} == {"AMD", "NVDA"}
    assert all(t.multiplier == pytest.approx(1.0) for t in res.replay.trades)
    assert res.replay.skip_counts.get("META_VETO") == 1
