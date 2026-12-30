"""Pure-synthetic tests for W2-FULLSTACK compounding stack and v55 blueprint."""

from __future__ import annotations

import gzip
import json
import math
import shlex
from dataclasses import replace
from datetime import UTC, datetime, timedelta
from pathlib import Path
from zoneinfo import ZoneInfo

import pytest

from bayn_research.jev.compound_stack_w2 import (
    V54_CANDIDATE_SYMBOLS,
    CompoundReplayConfig,
    _compute_compound_headroom,
    _OpenPos,
    _PendingEnt,
    _run_compound_loso,
    _run_compound_permutation,
    compute_adaptive_stop_collar_bps,
    evaluate_flow_exhaustion_gate,
    filter_v54_proposals,
    load_1m_quote_spreads,
    load_jev_request_counts_by_date,
    load_sip_1m_bars,
    main,
    passes_v54_structural,
    precompute_causal_breadth,
    precompute_flow_exhaustion,
    replay_compound_portfolio,
    resolve_session_close_minutes,
    run_w2_fullstack_study,
    simulate_compound_outcome,
    simulate_passive_first_timed_exit,
    validate_session_close_minutes,
)
from bayn_research.jev.jev_metalabel_calibration import (
    FittedMetaLabelModel,
    JevProposalRecord,
    MinuteBar,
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
    # An exact touch high=101.51 must NOT fill; high=101.52 fills at 101.51.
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


@pytest.mark.parametrize("reverse", [False, True])
def test_rank_ties_use_composite_before_stop_distance(reverse: bool) -> None:
    day = "2026-11-10"
    bars = {(name, day): _flat_bars() for name in ("AMD", "NVDA")}
    cfg = CompoundReplayConfig(max_concurrent_positions=1, slippage_bps_per_side=0)
    wide = _proposal(proposal_id="a", symbol="AMD", stop_price=99, target_price=102)
    tight = _proposal(proposal_id="b", symbol="NVDA", stop_price=99.5, target_price=101)

    def selected(left: JevProposalRecord, right: JevProposalRecord) -> str:
        pair = [right, left] if reverse else [left, right]
        result = replay_compound_portfolio({day: pair}, [day], bars, lambda *_: 1.0, cfg)
        assert result.replay.trade_count == 1
        return result.replay.trades[0].symbol

    assert selected(wide, tight) == "NVDA"
    assert (
        selected(replace(wide, composite_rank=0.8, modeled_rr=1.0), replace(tight, composite_rank=0.4, modeled_rr=2.0))
        == "AMD"
    )


def test_unfinished_entry_bar_cannot_resize_or_displace_an_earlier_order() -> None:
    day = "2026-11-10"
    cfg = CompoundReplayConfig(max_concurrent_positions=1, slippage_bps_per_side=0, starting_equity_usd=93005.28)
    proposals = {
        day: [
            _proposal(proposal_id="a", symbol="NVDA", decision_minute=10.5),
            _proposal(proposal_id="b", symbol="AAPL", decision_minute=11.2),
        ]
    }

    def replay(full_volume: int) -> tuple[str, int]:
        bars = {(sym, day): _flat_bars() for sym in ("NVDA", "AAPL")}
        bars["NVDA", day][11] = _bar(100, 100.05, 99.95, 100, volume=full_volume)
        result = replay_compound_portfolio(proposals, [day], bars, lambda *_: 1.0, cfg)
        (trade,) = result.replay.trades
        return trade.symbol, trade.shares

    name, shares = replay(5000)
    assert name == "NVDA" and shares > 100
    assert replay(1) == replay(400) == (name, shares)


def test_strict_target_trade_through() -> None:
    # LONG: ext_tgt = 100.00 + 1.5 * 1.00 = 101.50.
    p_long = _proposal(decision_minute=10.5, entry_proxy=100.0, stop_price=99.0, target_price=101.0)
    bars_long = _flat_bars(100.0)
    # Exact touch intrabar and exact touch open must NOT fill.
    bars_long[12] = _bar(100.50, 101.50, 100.40, 101.00)
    bars_long[13] = _bar(101.50, 101.50, 101.10, 101.20)
    bars_long[14] = _bar(101.20, 101.51, 101.10, 101.40)

    strict_cfg = CompoundReplayConfig(
        exit_mode="unchoked_session",
        max_holding_minutes=385,
        slippage_bps_per_side=0.0,
    )
    out_l, skip_l = simulate_compound_outcome(p_long, bars_long, strict_cfg)
    assert skip_l is None and out_l is not None
    assert out_l.exit_reason == "TARGET"
    assert out_l.exit_minute == 14
    assert out_l.exit_price_usd == pytest.approx(101.50)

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


def test_delayed_entry_uses_completed_prior_bar_volume() -> None:
    d = "2026-11-10"
    p1 = _proposal(
        proposal_id="thin_ent",
        symbol="NVDA",
        decision_minute=10.5,
        stop_price=99.5,
        target_price=101.0,
        prior_bar_volume=10_000.0,
    )
    # entry_delay_bars=2 -> entry_minute=13, actual prior bar = 12 (vol=200 -> cap=50 shares).
    b_delay = _flat_bars(100.0, volume=10_000.0)
    b_delay[12] = _bar(100.0, 100.05, 99.95, 100.0, volume=200.0)
    cfg_delay = CompoundReplayConfig(
        starting_equity_usd=100_000.0,
        slippage_bps_per_side=0.0,
        entry_delay_bars=2,
        exit_mode="unchoked_session",
        max_holding_minutes=385,
        max_participation_rate=0.25,
    )
    res2 = replay_compound_portfolio({d: [p1]}, [d], {("NVDA", d): b_delay}, lambda _d, _p: 1.0, cfg_delay)
    assert res2.replay.trade_count == 1
    assert res2.replay.trades[0].shares == 50

    # Zero-volume actual prior bar under entry_delay_bars > 0 fails closed with ZERO_PRIOR_BAR_VOLUME.
    b_delay[12] = _bar(100.0, 100.05, 99.95, 100.0, volume=0.0)
    res3 = replay_compound_portfolio({d: [p1]}, [d], {("NVDA", d): b_delay}, lambda _d, _p: 1.0, cfg_delay)
    assert res3.replay.trade_count == 0
    assert res3.replay.skip_counts.get("ZERO_PRIOR_BAR_VOLUME") == 1


def test_cached_outcomes_do_not_leak_across_slippage_scenarios() -> None:
    day = "2026-11-10"
    cfg = CompoundReplayConfig(slippage_bps_per_side=0.0)
    proposal = _proposal()
    bars = {("NVDA", day): _flat_bars()}
    cache = {}

    def net(configuration: CompoundReplayConfig) -> float:
        return replay_compound_portfolio(
            {day: [proposal]}, [day], bars, lambda *_: 1.0, configuration, outcome_cache=cache
        ).replay.total_pnl_usd

    clean = net(cfg)
    stressed = net(replace(cfg, slippage_bps_per_side=5.0))
    assert stressed < clean
    cache.clear()
    assert net(replace(cfg, slippage_bps_per_side=5.0)) == stressed


def test_early_inflection_runner_exit_conditions_on_setup_noul() -> None:
    day = "2026-11-10"
    # Entry at minute 11 ($100), stop=$99, original target=$101 -> 1.5x ext_tgt=$101.50.
    p_early = _proposal(
        proposal_id="early",
        decision_minute=10.5,
        entry_proxy=100.0,
        stop_price=99.0,
        target_price=101.0,
        setup_noul=0.79,
    )
    p_ext = replace(p_early, proposal_id="ext", setup_noul=0.80)

    bars = _flat_bars(100.0)
    bars[11] = _bar(100.0, 100.50, 99.80, 100.40)
    bars[12] = _bar(100.40, 102.00, 100.30, 101.80)
    for m in range(13, 384):
        bars[m] = _bar(102.00, 102.50, 101.90, 102.20)
    # Non-passive holding deadline exits at bar 384 close (end_min - 1) to match exit-economics.ts.
    bars[384] = _bar(104.00, 104.60, 103.90, 104.50)
    bars[385] = _bar(104.50, 104.60, 104.40, 104.50)

    cfg_default = CompoundReplayConfig(exit_mode="unchoked_session", slippage_bps_per_side=0.0)
    assert cfg_default.early_inflection_setup_noul_ceiling is None
    out_def, skip_def = simulate_compound_outcome(p_early, bars, cfg_default)
    assert skip_def is None and out_def is not None
    assert out_def.exit_reason == "TARGET" and out_def.exit_price_usd == pytest.approx(101.50)

    cfg_cond = replace(cfg_default, early_inflection_setup_noul_ceiling=0.80)
    out_e, skip_e = simulate_compound_outcome(p_early, bars, cfg_cond)
    out_x, skip_x = simulate_compound_outcome(p_ext, bars, cfg_cond)
    assert skip_e is None and out_e is not None
    assert skip_x is None and out_x is not None
    assert out_e.exit_reason == "TIME" and out_e.exit_price_usd == pytest.approx(104.50)
    assert out_x.exit_reason == "TARGET" and out_x.exit_price_usd == pytest.approx(101.50)

    # Entry open already past 1.5x target: capped proposal skips with ALREADY_PAST_TARGET, runner does NOT.
    bars_gap = dict(bars)
    bars_gap[11] = _bar(101.80, 102.10, 101.60, 102.00)
    g_def, gs_def = simulate_compound_outcome(p_early, bars_gap, cfg_default)
    g_run, gs_run = simulate_compound_outcome(p_early, bars_gap, cfg_cond)
    assert g_def is None and gs_def == "ALREADY_PAST_TARGET"
    assert gs_run is None and g_run is not None and g_run.exit_reason == "TIME"

    # Outcome cache must NOT collide across different ceilings.
    cache: dict = {}
    r_def = replay_compound_portfolio(
        {day: [p_early]}, [day], {("NVDA", day): bars}, lambda *_: 1.0, cfg_default, outcome_cache=cache
    )
    r_cond = replay_compound_portfolio(
        {day: [p_early]}, [day], {("NVDA", day): bars}, lambda *_: 1.0, cfg_cond, outcome_cache=cache
    )
    assert r_def.replay.trades[0].exit_reason == "TARGET"
    assert r_cond.replay.trades[0].exit_reason == "TIME"
    assert r_cond.replay.total_pnl_usd > r_def.replay.total_pnl_usd

    for bad_ceiling in (0.0, -0.1, 1.1):
        with pytest.raises(ValueError, match="early_inflection_setup_noul_ceiling"):
            CompoundReplayConfig(early_inflection_setup_noul_ceiling=bad_ceiling)


def test_early_inflection_runner_exit_causality_and_breadth_flip() -> None:
    day = "2026-11-10"
    p_early = _proposal(
        proposal_id="early_causal",
        decision_minute=10.5,
        entry_proxy=100.0,
        stop_price=99.0,
        target_price=101.0,
        setup_noul=0.75,
    )
    bars = _flat_bars(100.0)
    # Surges past 1.5x at minute 15, then breadth flips after minute 20 -> exits at minute 21 open.
    bars[15] = _bar(100.20, 102.00, 100.10, 101.90)
    for m in range(16, 22):
        bars[m] = _bar(102.10, 102.30, 101.80, 102.00)
    bars[21] = _bar(102.25, 102.40, 102.10, 102.30)

    # Build causal breadth snapshots: sufficient & >=3000 through m=19, <2500 at m=20.
    sym_bars = {("SYM" + str(i), day): _flat_bars(100.0, start_m=0, end_m=40) for i in range(12)}
    for i in range(12):
        bdict = sym_bars[("SYM" + str(i), day)]
        for m in range(0, 20):
            bdict[m] = _bar(100.0, 101.5, 99.9, 101.0, volume=10_000.0)
        for m in range(20, 41):
            bdict[m] = _bar(99.5, 99.6, 98.0, 98.5, volume=10_000.0)
    breadth = precompute_causal_breadth(
        sym_bars, [day], universe_symbols=frozenset(f"SYM{i}" for i in range(12)), min_universe_symbols=10
    )

    cfg = CompoundReplayConfig(
        exit_mode="unchoked_session",
        slippage_bps_per_side=0.0,
        enable_breadth_flip_exit=True,
        early_inflection_setup_noul_ceiling=0.80,
    )
    out_base, skip_base = simulate_compound_outcome(p_early, bars, cfg, breadth_by_date_minute=breadth)
    assert skip_base is None and out_base is not None
    assert out_base.exit_reason == "REGIME_FLIP"
    assert out_base.exit_minute == 21
    assert out_base.exit_price_usd == pytest.approx(102.25)

    # Mutate all bars strictly after exit minute 21 -> exit outcome must stay bit-identical.
    bars_mut = dict(bars)
    for m in range(22, 390):
        bars_mut[m] = _bar(50.0, 200.0, 1.0, 150.0, volume=99_999_999.0)
    out_mut, skip_mut = simulate_compound_outcome(p_early, bars_mut, cfg, breadth_by_date_minute=breadth)
    assert skip_mut is None and out_mut == out_base


def test_borrow_request_cost_and_max_symbol_usd_override_parity() -> None:
    active_day = "2026-11-10"
    idle_day = "2026-11-11"
    p_short = _proposal(
        proposal_id="sh", session_date=active_day, direction=-1, entry_proxy=100.0, stop_price=101.0, target_price=99.0
    )
    p_long = _proposal(
        proposal_id="lg", session_date=active_day, direction=1, entry_proxy=100.0, stop_price=99.0, target_price=101.0
    )
    bars = {("NVDA", active_day): _flat_bars(100.0)}
    reqs = {active_day: 100, idle_day: 50}

    cfg_base = CompoundReplayConfig(
        starting_equity_usd=93_005.28,
        slippage_bps_per_side=0.0,
        max_symbol_usd_override=36_000.0,
    )
    assert cfg_base.borrow_bps_per_short_entry == 0.0
    assert cfg_base.request_cost_usd == 0.0
    cfg_cost = replace(cfg_base, borrow_bps_per_short_entry=1.0, request_cost_usd=0.001)

    s0 = replay_compound_portfolio({active_day: [p_short]}, [active_day, idle_day], bars, lambda *_: 1.0, cfg_base)
    s1 = replay_compound_portfolio(
        {active_day: [p_short]},
        [active_day, idle_day],
        bars,
        lambda *_: 1.0,
        cfg_cost,
        request_counts_by_date=reqs,
    )
    l0 = replay_compound_portfolio({active_day: [p_long]}, [active_day, idle_day], bars, lambda *_: 1.0, cfg_base)
    l1 = replay_compound_portfolio(
        {active_day: [p_long]},
        [active_day, idle_day],
        bars,
        lambda *_: 1.0,
        cfg_cost,
        request_counts_by_date=reqs,
    )
    # $36,000 override at $100 -> capped at 360 shares.
    assert s0.replay.trades[0].shares == 360
    assert l0.replay.trades[0].shares == 360
    expected_borrow = s1.replay.trades[0].notional_usd * 1e-4
    assert s0.replay.total_pnl_usd - s1.replay.total_pnl_usd == pytest.approx(expected_borrow + 0.15, abs=1e-6)
    assert l0.replay.total_pnl_usd - l1.replay.total_pnl_usd == pytest.approx(0.15, abs=1e-6)
    assert s1.replay.daily_pnl[idle_day] == pytest.approx(-0.05)
    assert s1.replay.idle_days == 1
    assert l1.replay.idle_days == 1

    with pytest.raises(ValueError, match="borrow and request costs"):
        CompoundReplayConfig(borrow_bps_per_short_entry=-0.1)
    with pytest.raises(ValueError, match="borrow and request costs"):
        CompoundReplayConfig(request_cost_usd=-0.01)
    with pytest.raises(ValueError, match="max_symbol_usd_override"):
        CompoundReplayConfig(max_symbol_usd_override=0.0)


def test_load_1m_quote_spreads_and_sip_1m_bars(tmp_path: Path) -> None:
    spreads_path = tmp_path / "quotes_1m_spreads.tsv.gz"
    with gzip.open(spreads_path, "wt", encoding="utf-8") as fh:
        fh.write(
            "symbol\tminute_utc\tquote_count\tfirst_bid\tfirst_ask\tlast_bid\tlast_ask\tmedian_spread_bps\tp75_spread_bps\n"
        )
        # 2026-11-10 is EST (UTC-5): 14:44:00Z -> minute 14 (09:44 ET).
        fh.write("NVDA\t2026-11-10T14:44:00Z\t10\t99.98\t100.02\t99.99\t100.01\t4.5\t6.0\n")
        fh.write("NVDA\t2026-11-10T14:45:00Z\t10\t99.90\t100.10\t99.90\t100.10\t20.0\t25.0\n")
        fh.write("META\t2022-06-08T14:30:00Z\t5\t199.0\t199.2\t199.0\t199.2\t10.0\t12.0\n")  # masked
        fh.write("META\t2022-06-09T14:30:00Z\t5\t199.0\t199.2\t199.0\t199.2\t10.0\t12.0\n")  # unmasked
        fh.write("NVDA\t2026-11-10T14:46:00Z\t5\t100\t101\t100\t101\tnot_a_float\t12.0\n")  # malformed
        fh.write("NVDA\t2026-11-10T14:47:00Z\t5\t100\t101\t100\t101\t-1.0\t12.0\n")  # negative
        fh.write("SPY\t2026-11-10T14:44:00Z\t5\t500\t500.01\t500\t500.01\t0.2\t0.3\n")  # filtered out

    spreads = load_1m_quote_spreads(spreads_path, symbols=frozenset({"NVDA", "META"}))
    assert spreads == {
        ("NVDA", "2026-11-10", 14): 4.5,
        ("NVDA", "2026-11-10", 15): 20.0,
        ("META", "2022-06-09", 60): 10.0,  # EDT (UTC-4) 14:30Z = 10:30 ET = minute 60
    }

    sip_path = tmp_path / "alpaca_sip_1m_rth.tsv.gz"
    with gzip.open(sip_path, "wt", encoding="utf-8") as fh:
        # Headerless: symbol, ts_utc, open, high, low, close, volume, vwap
        fh.write("NVDA\t2026-11-10T14:30:00Z\t100.0\t100.5\t99.8\t100.2\t5000\t100.1\n")
        fh.write("META\t2022-06-08T14:30:00Z\t199.0\t200.0\t198.0\t199.5\t1000\t199.2\n")  # masked
        fh.write("NVDA\t2026-11-10T14:31:00Z\t-1.0\t100.5\t99.8\t100.2\t5000\t100.1\n")  # invalid px
        fh.write("NVDA\t2026-11-10T14:32:00Z\t100.0\t100.5\t99.8\n")  # short row

    sip = load_sip_1m_bars(sip_path, symbols=frozenset({"NVDA", "META"}), min_date="2026-11-10", max_date="2026-11-10")
    assert list(sip.keys()) == [("NVDA", "2026-11-10")]
    assert sip[("NVDA", "2026-11-10")][0] == MinuteBar(100.0, 100.5, 99.8, 100.2, 5000.0, 100.1)

    # Strictly causal prior-minute spread gate inside replay_compound_portfolio (decision_minute=15.5 -> prior_m=14).
    day = "2026-11-10"
    p_tight = _proposal(proposal_id="tight", decision_minute=15.5)  # prior minute 14 -> 4.5bp <= 15bp
    p_wide = _proposal(proposal_id="wide", decision_minute=16.5)  # prior minute 15 -> 20.0bp > 15bp
    bars = {("NVDA", day): _flat_bars(100.0)}
    cfg = CompoundReplayConfig(slippage_bps_per_side=0.0)

    def spread_gate(d: str, p: JevProposalRecord) -> bool:
        sp = spreads.get((p.symbol, d, math.floor(p.decision_minute) - 1))
        return sp is not None and sp <= 15.0

    r_tight = replay_compound_portfolio({day: [p_tight]}, [day], bars, lambda *_: 1.0, cfg, entry_gate_fn=spread_gate)
    r_wide = replay_compound_portfolio({day: [p_wide]}, [day], bars, lambda *_: 1.0, cfg, entry_gate_fn=spread_gate)
    assert r_tight.replay.trade_count == 1
    assert r_wide.replay.trade_count == 0


def test_request_cost_requires_explicit_counts_and_distinguishes_unknown_from_zero() -> None:
    active_day = "2026-11-10"
    idle_day = "2026-11-11"
    p_long = _proposal(
        proposal_id="lg", session_date=active_day, direction=1, entry_proxy=100.0, stop_price=99.0, target_price=101.0
    )
    bars = {("NVDA", active_day): _flat_bars(100.0)}
    cfg_cost = CompoundReplayConfig(
        starting_equity_usd=93_005.28,
        slippage_bps_per_side=0.0,
        max_symbol_usd_override=36_000.0,
        request_cost_usd=0.001,
    )
    cfg_zero_cost = replace(cfg_cost, request_cost_usd=0.0)

    # Disabled request cost allows absent request_counts_by_date.
    r_disabled = replay_compound_portfolio(
        {active_day: [p_long]}, [active_day, idle_day], bars, lambda *_: 1.0, cfg_zero_cost
    )
    assert r_disabled.replay.idle_days == 1

    # Positive request_cost_usd fails closed on None, empty dict, missing idle key, or explicit None.
    with pytest.raises(ValueError, match="request_counts_by_date is required"):
        replay_compound_portfolio({active_day: [p_long]}, [active_day, idle_day], bars, lambda *_: 1.0, cfg_cost)
    with pytest.raises(ValueError, match=active_day):
        replay_compound_portfolio(
            {active_day: [p_long]}, [active_day, idle_day], bars, lambda *_: 1.0, cfg_cost, request_counts_by_date={}
        )
    with pytest.raises(ValueError, match=idle_day):
        replay_compound_portfolio(
            {active_day: [p_long]},
            [active_day, idle_day],
            bars,
            lambda *_: 1.0,
            cfg_cost,
            request_counts_by_date={active_day: 100},
        )
    with pytest.raises(ValueError, match=idle_day):
        replay_compound_portfolio(
            {active_day: [p_long]},
            [active_day, idle_day],
            bars,
            lambda *_: 1.0,
            cfg_cost,
            request_counts_by_date={active_day: 100, idle_day: None},
        )

    # Negative, bool, and non-int counts fail closed.
    for bad_count in (-1, True, 1.5):
        with pytest.raises(ValueError, match="non-negative int"):
            replay_compound_portfolio(
                {active_day: [p_long]},
                [active_day, idle_day],
                bars,
                lambda *_: 1.0,
                cfg_cost,
                request_counts_by_date={active_day: bad_count, idle_day: 0},  # type: ignore[dict-item]
            )

    # Certified zero on idle day succeeds cleanly with $0.00 request charge; active day charged $0.10.
    r_cert_zero = replay_compound_portfolio(
        {active_day: [p_long]},
        [active_day, idle_day],
        bars,
        lambda *_: 1.0,
        cfg_cost,
        request_counts_by_date={active_day: 100, idle_day: 0},
    )
    assert r_cert_zero.replay.daily_pnl[idle_day] == pytest.approx(0.0)
    assert r_cert_zero.replay.idle_days == 1
    assert r_disabled.replay.total_pnl_usd - r_cert_zero.replay.total_pnl_usd == pytest.approx(0.10, abs=1e-6)

    # Positive requests on idle day deduct expense while keeping idle_days == 1.
    r_idle_req = replay_compound_portfolio(
        {active_day: [p_long]},
        [active_day, idle_day],
        bars,
        lambda *_: 1.0,
        cfg_cost,
        request_counts_by_date={active_day: 100, idle_day: 50},
    )
    assert r_idle_req.replay.daily_pnl[idle_day] == pytest.approx(-0.05)
    assert r_idle_req.replay.idle_days == 1
    assert r_disabled.replay.total_pnl_usd - r_idle_req.replay.total_pnl_usd == pytest.approx(0.15, abs=1e-6)

    # Non-finite float knobs must fail closed in CompoundReplayConfig.
    for bad_float in (float("nan"), float("inf"), float("-inf")):
        with pytest.raises(ValueError, match="borrow and request costs"):
            CompoundReplayConfig(borrow_bps_per_short_entry=bad_float)
        with pytest.raises(ValueError, match="borrow and request costs"):
            CompoundReplayConfig(request_cost_usd=bad_float)
        with pytest.raises(ValueError, match="max_symbol_usd_override"):
            CompoundReplayConfig(max_symbol_usd_override=bad_float)
        with pytest.raises(ValueError, match="early_inflection_setup_noul_ceiling"):
            CompoundReplayConfig(early_inflection_setup_noul_ceiling=bad_float)


def test_load_jev_request_counts_by_date_unique_and_calendar_semantics(tmp_path: Path) -> None:
    receipts_path = tmp_path / "jev_completed_receipts.tsv.gz"
    two_props = json.dumps([{"proposalId": "p1"}, {"proposalId": "p2"}])
    with gzip.open(receipts_path, "wt", encoding="utf-8") as fh:
        fh.write("request_id\tsymbol\tobserved_at\tjev_status\tjev_completed_at\tproposals_json\n")
        # Multi-proposal receipt on EST day 2026-11-10 -> counts as 1 unique request_id.
        fh.write(f"req-1\tNVDA\t2026-11-10T14:44:00Z\tRECEIVED\t2026-11-10T14:44:10Z\t{two_props}\n")
        # Duplicate request_id row on same date -> still 1.
        fh.write(f"req-1\tNVDA\t2026-11-10T14:44:00Z\tRECEIVED\t2026-11-10T14:44:10Z\t{two_props}\n")
        # Second unique request_id on same date -> total 2.
        fh.write("req-2\tAMD\t2026-11-10T15:00:00Z\tRECEIVED\t2026-11-10T15:00:05Z\t[]\n")
        # UTC date rollover: 2026-11-11T00:30:00Z is 2026-11-10 19:30 EST -> belongs to 2026-11-10!
        fh.write("req-3\tAAPL\t2026-11-11T00:30:00Z\tRECEIVED\t2026-11-11T00:30:02Z\t[]\n")
        # FAILED and NOT_DISPATCHED (empty jev_completed_at) -> excluded by default, use observed_at when requested.
        fh.write("req-fail\tNVDA\t2026-11-10T16:00:00Z\tFAILED\t\t[]\n")
        fh.write("req-nd\tNVDA\t2026-11-10T16:05:00Z\tNOT_DISPATCHED\t\t[]\n")
        # Crypto excluded by default.
        fh.write("req-btc\tBTC/USD\t2026-11-10T16:10:00Z\tRECEIVED\t2026-11-10T16:10:01Z\t[]\n")
        # Unconditional META < 2022-06-09 mask; 2022-06-09 is EDT.
        fh.write("req-meta-masked\tMETA\t2022-06-08T14:30:00Z\tRECEIVED\t2022-06-08T14:30:01Z\t[]\n")
        fh.write("req-meta-ok\tMETA\t2022-06-09T14:30:00Z\tRECEIVED\t2022-06-09T14:30:01Z\t[]\n")
        # Symbol outside filter excluded when symbols provided.
        fh.write("req-spy\tSPY\t2026-11-10T16:15:00Z\tRECEIVED\t2026-11-10T16:15:01Z\t[]\n")

    counts_default = load_jev_request_counts_by_date(receipts_path, symbols=V54_CANDIDATE_SYMBOLS)
    assert counts_default == {"2022-06-09": 1, "2026-11-10": 3}
    # Unobserved date must remain absent (unknown), never zero-filled.
    assert "2026-11-11" not in counts_default

    counts_with_failed = load_jev_request_counts_by_date(
        receipts_path,
        symbols=V54_CANDIDATE_SYMBOLS,
        statuses=frozenset({"RECEIVED", "FAILED", "NOT_DISPATCHED"}),
        min_date="2026-11-10",
        max_date="2026-11-10",
    )
    assert counts_with_failed == {"2026-11-10": 5}

    counts_with_crypto = load_jev_request_counts_by_date(
        receipts_path,
        exclude_crypto=False,
        min_date="2026-11-10",
        max_date="2026-11-10",
    )
    assert counts_with_crypto == {"2026-11-10": 5}


def test_compound_funded_allocation_target_floor_and_unit_multiplier() -> None:
    default_cfg = CompoundReplayConfig()
    assert default_cfg.min_plan_target_bps == 0.0
    assert default_cfg.normalize_positive_risk_multiplier is False

    for bad in (-1.0, float("nan"), float("inf"), float("-inf")):
        with pytest.raises(ValueError, match="min_plan_target_bps"):
            CompoundReplayConfig(min_plan_target_bps=bad)

    day = "2026-11-10"
    p_small = _proposal(
        proposal_id="small",
        session_date=day,
        decision_minute=15.5,
        symbol="NVDA",
        entry_proxy=100.0,
        stop_price=99.5,
        target_price=100.25,
    )
    p_nan = replace(
        _proposal(
            proposal_id="nan_tgt",
            session_date=day,
            decision_minute=15.5,
            symbol="AAPL",
            entry_proxy=100.0,
            stop_price=99.5,
            target_price=101.0,
        ),
        target_bps=float("nan"),
    )
    p_good = _proposal(
        proposal_id="good",
        session_date=day,
        decision_minute=15.5,
        symbol="MSFT",
        entry_proxy=100.0,
        stop_price=99.5,
        target_price=100.60,
    )
    bars = {
        ("NVDA", day): _flat_bars(100.0),
        ("AAPL", day): _flat_bars(100.0),
        ("MSFT", day): _flat_bars(100.0),
    }

    # With min_plan_target_bps=40.0 and max_concurrent_positions=1, micro-target and NaN target skip
    # with PLAN_TARGET_FLOOR and free the slot for p_good.
    cfg_floor = CompoundReplayConfig(
        starting_equity_usd=93_005.28,
        slippage_bps_per_side=0.0,
        exit_mode="unchoked_session",
        max_concurrent_positions=1,
        risk_budget_bps=100.0,
        min_plan_target_bps=40.0,
        buying_power_multiplier=None,
    )
    r_floor = replay_compound_portfolio(
        {day: [p_small, p_nan, p_good]},
        [day],
        bars,
        lambda *_: 1.0,
        cfg_floor,
    )
    assert r_floor.replay.skip_counts["PLAN_TARGET_FLOOR"] == 2
    assert [t.symbol for t in r_floor.replay.trades] == ["MSFT"]

    # normalize_positive_risk_multiplier=True maps 0.25 and 1.5 identically to 1.0 while keeping
    # <= 0 and non-finite multipliers vetoed via META_VETO.
    cfg_norm = CompoundReplayConfig(
        starting_equity_usd=93_005.28,
        slippage_bps_per_side=0.0,
        exit_mode="unchoked_session",
        risk_budget_bps=100.0,
        normalize_positive_risk_multiplier=True,
        buying_power_multiplier=None,
    )
    # Use a wider stop so risk budget (not notional cap) binds share count.
    p_wide = _proposal(
        proposal_id="wide",
        session_date=day,
        decision_minute=15.5,
        symbol="MSFT",
        entry_proxy=100.0,
        stop_price=98.0,
        target_price=102.0,
        prior_bar_volume=50_000.0,
    )
    shares_by_mult = {}
    for m in (0.25, 1.0, 1.5):
        res = replay_compound_portfolio({day: [p_wide]}, [day], bars, lambda *_, mv=m: mv, cfg_norm)
        assert len(res.replay.trades) == 1
        assert res.replay.trades[0].multiplier == 1.0
        shares_by_mult[m] = res.replay.trades[0].shares
    assert shares_by_mult[0.25] == shares_by_mult[1.0] == shares_by_mult[1.5] == 465

    res_unnorm = replay_compound_portfolio(
        {day: [p_wide]},
        [day],
        bars,
        lambda *_: 0.25,
        replace(cfg_norm, normalize_positive_risk_multiplier=False),
    )
    assert res_unnorm.replay.trades[0].shares == 116

    for veto_m in (0.0, -0.5, float("nan"), float("inf")):
        rv = replay_compound_portfolio({day: [p_wide]}, [day], bars, lambda *_, mv=veto_m: mv, cfg_norm)
        assert len(rv.replay.trades) == 0
        assert rv.replay.skip_counts["META_VETO"] == 1


def test_load_jev_request_counts_by_date_precedence_and_fail_closed(tmp_path: Path) -> None:
    # jev_completed_at takes precedence over observed_at when they span NY midnight;
    # naive timestamps are interpreted as UTC -> NY session date.
    hdr = "request_id\tsymbol\tobserved_at\tjev_status\tjev_completed_at\n"
    ok_path = tmp_path / "ok.tsv"
    ok_path.write_text(
        hdr
        + "req-span\tNVDA\t2026-11-11T04:59:59Z\tRECEIVED\t2026-11-11T05:00:01Z\n"
        + "req-naive\tAAPL\t2026-11-11T04:00:00\tRECEIVED\t2026-11-11T04:00:05\n",
        encoding="utf-8",
    )
    assert load_jev_request_counts_by_date(ok_path, symbols=V54_CANDIDATE_SYMBOLS) == {
        "2026-11-10": 1,
        "2026-11-11": 1,
    }

    # Missing required TSV column fails closed.
    bad_hdr = tmp_path / "bad_hdr.tsv"
    bad_hdr.write_text("request_id\tsymbol\tobserved_at\nreq-1\tNVDA\t2026-11-10T15:00:00Z\n", encoding="utf-8")
    with pytest.raises(ValueError, match="missing required columns"):
        load_jev_request_counts_by_date(bad_hdr)

    # Missing request_id, missing timestamps, and malformed timestamps all fail closed.
    for label, row, pattern in (
        ("missing_rid", "\tNVDA\t2026-11-10T15:00:00Z\tRECEIVED\t2026-11-10T15:00:01Z\n", "missing request_id"),
        ("missing_ts", "req-x\tNVDA\t\tRECEIVED\t\n", "missing jev_completed_at/observed_at"),
        ("bad_ts", "req-x\tNVDA\tnot-a-date\tRECEIVED\talso-bad\n", "invalid timestamp"),
    ):
        p = tmp_path / f"{label}.tsv"
        p.write_text(hdr + row, encoding="utf-8")
        with pytest.raises(ValueError, match=pattern):
            load_jev_request_counts_by_date(p)


def test_compound_allow_intraday_profit_reuse_false_blocks_unsettled_gains_and_preserves_losses() -> None:
    eq0 = 100_000.0
    day = "2026-11-10"

    def _run_seq(order: tuple[str, str], *, bpm: float | None, reuse: bool) -> tuple[int, float]:
        def _mk_bars(kind: str, trig_min: int) -> dict[int, MinuteBar]:
            b = _flat_bars(price=100.0, start_m=0, end_m=389, volume=100_000.0)
            if kind == "loss":
                b[trig_min] = _bar(100.0, 100.0, 89.0, 90.0, volume=100_000.0)
            else:
                b[trig_min] = _bar(100.0, 205.0, 100.0, 202.0, volume=100_000.0)
            return b

        p1 = _proposal(
            proposal_id="p1",
            session_date=day,
            decision_minute=29.5,
            symbol="AAPL",
            entry_proxy=100.0,
            stop_price=90.0,
            target_price=200.0,
        )
        p2 = _proposal(
            proposal_id="p2",
            session_date=day,
            decision_minute=32.5,
            symbol="MSFT",
            entry_proxy=100.0,
            stop_price=90.0,
            target_price=200.0,
        )
        p3 = _proposal(
            proposal_id="p3",
            session_date=day,
            decision_minute=35.5,
            symbol="NVDA",
            entry_proxy=100.0,
            stop_price=90.0,
            target_price=150.0,
        )
        bars = {
            ("AAPL", day): _mk_bars(order[0], 30),
            ("MSFT", day): _mk_bars(order[1], 33),
            ("NVDA", day): _flat_bars(price=100.0, start_m=0, end_m=389, volume=100_000.0),
        }
        cfg = CompoundReplayConfig(
            starting_equity_usd=eq0,
            slippage_bps_per_side=0.0,
            exit_mode="unchoked_session",
            target_extension_multiplier=1.0,
            max_gross_weight=1.80,
            max_net_weight=1.00,
            max_position_weight=1.00,
            max_open_risk_bps=5000.0,
            risk_budget_bps=2500.0,
            hard_halt_drawdown_bps=5000.0,
            buying_power_multiplier=bpm,
            allow_intraday_profit_reuse=reuse,
        )
        # First two trades size 100 shares each via mult=0.04 (risk $1,000 -> +/- $1,000 or +$10,000).
        mults = {"p1": 0.04, "p2": 0.04, "p3": 1.0}
        res = replay_compound_portfolio({day: [p1, p2, p3]}, [day], bars, lambda _d, p: mults[p.proposal_id], cfg)
        assert len(res.replay.trades) == 3
        return res.replay.trades[2].shares, res.peak_bp_used_usd

    for bpm in (1.0, None):
        # Loss (-$1,000) then Win (+$10,000): reuse spends ~1089 sh; no-reuse stays shrunk at ~989 sh.
        lw_reuse_sh, _ = _run_seq(("loss", "win"), bpm=bpm, reuse=True)
        lw_noreuse_sh, lw_nr_bp = _run_seq(("loss", "win"), bpm=bpm, reuse=False)
        # Win (+$10,000) then Loss (-$1,000): no-reuse STILL stays shrunk at ~989 sh despite net positive P&L.
        wl_reuse_sh, _ = _run_seq(("win", "loss"), bpm=bpm, reuse=True)
        wl_noreuse_sh, wl_nr_bp = _run_seq(("win", "loss"), bpm=bpm, reuse=False)
        assert lw_reuse_sh > 1080
        assert wl_reuse_sh > 1080
        assert lw_noreuse_sh == 989
        assert wl_noreuse_sh == 989
        if bpm == 1.0:
            assert lw_nr_bp <= eq0 + 1e-9
            assert wl_nr_bp <= eq0 + 1e-9


def test_default_cash_mode_enforces_1x_funded_short_reserve_and_accurate_bp_utilization() -> None:
    eq0 = 93_005.28
    day = "2026-11-10"
    p_s1 = _proposal(
        proposal_id="s1",
        session_date=day,
        symbol="NVDA",
        direction=-1,
        decision_minute=10.5,
        entry_proxy=100.0,
        stop_price=100.5,
        target_price=99.0,
        prior_bar_volume=100_000.0,
    )
    p_s2 = _proposal(
        proposal_id="s2",
        session_date=day,
        symbol="AMD",
        direction=-1,
        decision_minute=10.5,
        entry_proxy=100.0,
        stop_price=100.5,
        target_price=99.0,
        prior_bar_volume=100_000.0,
    )
    p_l1 = _proposal(
        proposal_id="l1",
        session_date=day,
        symbol="AAPL",
        direction=1,
        decision_minute=10.5,
        entry_proxy=100.0,
        stop_price=99.5,
        target_price=101.0,
        prior_bar_volume=100_000.0,
    )
    bars = {
        ("NVDA", day): _flat_bars(100.0, volume=100_000.0),
        ("AMD", day): _flat_bars(100.0, volume=100_000.0),
        ("AAPL", day): _flat_bars(100.0, volume=100_000.0),
    }

    cfg_default = CompoundReplayConfig(
        starting_equity_usd=eq0,
        slippage_bps_per_side=0.0,
        exit_mode="unchoked_session",
        max_holding_minutes=385,
        max_gross_weight=1.80,
        max_net_weight=1.00,
        max_position_weight=1.00,
        risk_budget_bps=100.0,
        max_open_risk_bps=400.0,
        buying_power_multiplier=None,
    )
    cfg_1x = replace(cfg_default, buying_power_multiplier=1.0)

    # Single short is capped at $93,005.28 / 1.5 = $62,003.52 -> 620 shares, identical to bpm=1.0.
    r_def_1 = replay_compound_portfolio({day: [p_s1]}, [day], bars, lambda *_: 1.0, cfg_default)
    r_1x_1 = replay_compound_portfolio({day: [p_s1]}, [day], bars, lambda *_: 1.0, cfg_1x)
    assert r_def_1.replay.trades[0].shares == 620
    assert r_1x_1.replay.trades[0].shares == 620
    assert r_def_1.peak_bp_used_usd == pytest.approx(r_1x_1.peak_bp_used_usd)
    assert r_def_1.peak_bp_used_usd == pytest.approx(93_000.0)
    assert r_def_1.peak_bp_utilization_pct == pytest.approx(93_000.0 / eq0 * 100.0)
    assert r_def_1.peak_bp_utilization_pct <= 100.0

    # Two concurrent shorts at the same minute cannot breach 1x funded cash (1.5x short reserve).
    r_def_2 = replay_compound_portfolio({day: [p_s1, p_s2]}, [day], bars, lambda *_: 1.0, cfg_default)
    r_1x_2 = replay_compound_portfolio({day: [p_s1, p_s2]}, [day], bars, lambda *_: 1.0, cfg_1x)
    assert [t.shares for t in r_def_2.replay.trades] == [t.shares for t in r_1x_2.replay.trades] == [620]
    assert r_def_2.peak_bp_used_usd <= eq0 + 1e-6
    assert r_def_2.peak_bp_utilization_pct <= 100.0 + 1e-6

    # Long + Short combination respects open_long + 1.5 * open_short <= spendable_eq.
    r_ls_def = replay_compound_portfolio({day: [p_l1, p_s1]}, [day], bars, lambda *_: 1.0, cfg_default)
    r_ls_1x = replay_compound_portfolio({day: [p_l1, p_s1]}, [day], bars, lambda *_: 1.0, cfg_1x)
    assert r_ls_def.peak_bp_used_usd == pytest.approx(r_ls_1x.peak_bp_used_usd)
    assert r_ls_def.peak_bp_used_usd <= eq0 + 1e-6
    assert r_ls_def.peak_bp_utilization_pct <= 100.0 + 1e-6

    # Direct headroom check: pending shorts must NOT be double-counted in bp_used.
    open_l = [_OpenPos("AAPL", 1, "MEGACAP_TECH", 20_000.0, 100.0, 50.0, None)]
    pend_s = [
        _PendingEnt(p_s1, 10.5, 11, "NVDA", -1, "SEMICONDUCTORS", 100, 10_000.0, 50.0, 500.0, 50_000.0, 10_000, 1.0)
    ]
    _rb, n_cap, bp_used, short_collat = _compute_compound_headroom(1, open_l, pend_s, eq0, eq0, cfg_default)
    assert short_collat == pytest.approx(15_000.0)
    assert bp_used == pytest.approx(35_000.0)
    assert n_cap == pytest.approx(min(eq0, eq0 * 1.80 - 30_000.0, eq0 * 1.00 - 20_000.0, eq0 - 35_000.0))

    # allow_intraday_profit_reuse=False matches bpm=1.0 for short trades after a realized win.
    p_s_win = replace(
        p_s1, proposal_id="sw", symbol="NVDA", decision_minute=10.5, stop_price_usd=105.0, target_price_usd=80.0
    )
    p_s_next = replace(
        p_s2,
        proposal_id="sn",
        symbol="AMD",
        decision_minute=13.5,
        entry_minute=14,
        stop_price_usd=100.5,
        target_price_usd=99.0,
    )
    b_nvda = _flat_bars(100.0, volume=100_000.0)
    b_nvda[11] = _bar(100.0, 100.1, 69.0, 70.0, volume=100_000.0)
    bars_sw = {("NVDA", day): b_nvda, ("AMD", day): _flat_bars(100.0, volume=100_000.0)}
    cfg_nr_def = replace(cfg_default, allow_intraday_profit_reuse=False, target_extension_multiplier=1.0)
    cfg_nr_1x = replace(cfg_1x, allow_intraday_profit_reuse=False, target_extension_multiplier=1.0)
    r_nr_def = replay_compound_portfolio({day: [p_s_win, p_s_next]}, [day], bars_sw, lambda *_: 1.0, cfg_nr_def)
    r_nr_1x = replay_compound_portfolio({day: [p_s_win, p_s_next]}, [day], bars_sw, lambda *_: 1.0, cfg_nr_1x)
    assert [t.shares for t in r_nr_def.replay.trades] == [t.shares for t in r_nr_1x.replay.trades]
    assert r_nr_def.replay.trades[1].shares == 620


def test_execute_due_pending_clamps_to_live_post_settlement_headroom_and_throttle() -> None:
    eq0 = 100_000.0
    day = "2026-11-10"
    # Position A opens at minute 10 ($100, stop $94 -> $6/sh risk), stops out at minute 10 -> releases at 11.0.
    p_a = _proposal(
        proposal_id="pos_a",
        session_date=day,
        symbol="AAPL",
        direction=1,
        decision_minute=9.5,
        entry_proxy=100.0,
        stop_price=94.0,
        target_price=110.0,
        prior_bar_volume=100_000.0,
    )
    # Pending B is committed at 10.5 (before A settles at 11.0) for entry at minute 11.
    p_b = _proposal(
        proposal_id="pos_b",
        session_date=day,
        symbol="MSFT",
        direction=1,
        decision_minute=10.5,
        entry_proxy=100.0,
        stop_price=99.0,
        target_price=105.0,
        prior_bar_volume=100_000.0,
    )
    cfg = CompoundReplayConfig(
        starting_equity_usd=eq0,
        slippage_bps_per_side=0.0,
        exit_mode="unchoked_session",
        target_extension_multiplier=1.0,
        max_gross_weight=1.80,
        max_net_weight=1.00,
        max_position_weight=1.00,
        risk_budget_bps=100.0,
        max_open_risk_bps=400.0,
        hard_halt_drawdown_bps=400.0,
        buying_power_multiplier=1.0,
    )

    # Loss scenario: mult=3.0 gives A 500 sh ($50k notional, $3k risk), leaving $50k headroom for B at 10.5.
    # A stops out at $94 on bar 10 (releases at 11.0) -> eq ~$97k, dd ~300bp, throttle ~0.25.
    b_aapl_loss = _flat_bars(100.0, volume=100_000.0)
    b_aapl_loss[10] = _bar(100.0, 100.0, 93.5, 94.0, volume=100_000.0)
    b_msft = _flat_bars(100.0, volume=100_000.0)
    mults_loss = {"pos_a": 3.0, "pos_b": 1.0}
    res_loss = replay_compound_portfolio(
        {day: [p_a, p_b]},
        [day],
        {("AAPL", day): b_aapl_loss, ("MSFT", day): b_msft},
        lambda _d, p: mults_loss[p.proposal_id],
        cfg,
    )
    assert len(res_loss.replay.trades) == 2
    t_a, t_b = res_loss.replay.trades
    assert t_a.exit_minute == 10 and t_a.net_pnl_usd < -2_900.0
    # Without live clamping, B would fill at stale pre-loss 500 shares ($50k notional cap at 10.5).
    # With live clamping: post-loss eq ~$97,000, dd ~300bp, throttle ~0.25 -> live risk budget ~$242 -> ~242 shares.
    assert t_b.shares < 260
    assert (
        t_b.risk_usd
        <= (eq0 + t_a.net_pnl_usd)
        * (cfg.risk_budget_bps / 10_000.0)
        * (1.0 - (eq0 - (eq0 + t_a.net_pnl_usd)) / eq0 * 10_000.0 / cfg.hard_halt_drawdown_bps)
        + 1.0
    )
    assert res_loss.peak_bp_used_usd <= eq0 + t_a.net_pnl_usd + 1e-6

    # Win scenario: A closes for a big win at 11.0 -> B MUST NOT upsize past its decision-time commitment.
    b_aapl_win = _flat_bars(100.0, volume=100_000.0)
    b_aapl_win[10] = _bar(100.0, 111.0, 99.9, 110.5, volume=100_000.0)
    mults_win = {"pos_a": 1.0, "pos_b": 1.0}
    res_win = replay_compound_portfolio(
        {day: [p_a, p_b]},
        [day],
        {("AAPL", day): b_aapl_win, ("MSFT", day): b_msft},
        lambda _d, p: mults_win[p.proposal_id],
        cfg,
    )
    assert len(res_win.replay.trades) == 2
    # At decision_minute 10.5, A occupied $16,600 notional (166 sh * $100) / $996 risk -> B committed 834 sh (net cap).
    assert res_win.replay.trades[1].shares == 834


def test_default_session_close_auto_resolves_nyse_half_days() -> None:
    half_day = "2026-12-24"  # Christmas Eve: 09:30-13:00 ET (210 minutes)
    bars = {("NVDA", half_day): _flat_bars(100.0, start_m=0, end_m=209, volume=100_000.0)}
    prop = _proposal(
        proposal_id="xmas_eve",
        session_date=half_day,
        symbol="NVDA",
        decision_minute=10.5,
        entry_proxy=100.0,
        stop_price=95.0,
        target_price=110.0,
        prior_bar_volume=100_000.0,
    )
    cfg = CompoundReplayConfig(
        starting_equity_usd=93_005.28,
        slippage_bps_per_side=0.0,
        exit_mode="unchoked_session",
        max_holding_minutes=385,
    )
    # session_close_minutes_by_date intentionally omitted (None).
    res = replay_compound_portfolio({half_day: [prop]}, [half_day], bars, lambda *_: 1.0, cfg)
    assert res.replay.complete is True
    assert len(res.replay.incomplete_exits) == 0
    assert res.replay.trade_count == 1
    assert res.replay.trades[0].exit_reason == "TIME"
    assert res.replay.trades[0].exit_minute == 204


def test_eval_dates_chronological_and_unique_enforced() -> None:
    d1 = "2026-11-10"
    d2 = "2026-11-11"
    cfg = CompoundReplayConfig()
    with pytest.raises(ValueError, match="duplicate"):
        replay_compound_portfolio({}, [d1, d1], {}, lambda *_: 1.0, cfg)
    with pytest.raises(ValueError, match="chronological"):
        replay_compound_portfolio({}, [d2, d1], {}, lambda *_: 1.0, cfg)


def test_permutation_order_invariant_and_forwards_gates_and_request_costs() -> None:
    d = "2026-11-10"
    props = [
        _proposal(proposal_id="p1", symbol="NVDA", decision_minute=10.5, stop_price=99.5, target_price=101.0),
        _proposal(proposal_id="p2", symbol="AMD", decision_minute=12.5, stop_price=99.5, target_price=101.0),
        _proposal(proposal_id="p3", symbol="AAPL", decision_minute=14.5, stop_price=99.5, target_price=101.0),
        _proposal(proposal_id="p4", symbol="MSFT", decision_minute=16.5, stop_price=99.5, target_price=101.0),
    ]
    b_win = _flat_bars(100.0, volume=100_000.0)
    b_win[12] = _bar(100.0, 101.6, 99.9, 101.5, volume=100_000.0)
    b_lose = _flat_bars(100.0, volume=100_000.0)
    b_lose[14] = _bar(100.0, 100.1, 99.4, 99.45, volume=100_000.0)
    bars = {
        ("NVDA", d): b_win,
        ("AMD", d): b_lose,
        ("AAPL", d): _flat_bars(100.0, volume=100_000.0),
        ("MSFT", d): _flat_bars(100.0, volume=100_000.0),
    }
    mult_map = {"p1": 1.0, "p2": 0.0, "p3": 0.5, "p4": 1.2}
    cfg = CompoundReplayConfig(
        starting_equity_usd=93_005.28,
        slippage_bps_per_side=0.0,
        exit_mode="unchoked_session",
        request_cost_usd=0.001,
    )
    reqs = {d: 25}

    def gate(_sd: str, p: JevProposalRecord) -> bool:
        return p.symbol != "MSFT"

    perm_fwd = _run_compound_permutation(
        {d: props},
        [d],
        bars,
        lambda _sd, p: mult_map[p.proposal_id],
        cfg,
        flow_admitted=None,
        breadth_map=None,
        entry_gate_fn=gate,
        request_counts_by_date=reqs,
        n_draws=20,
        seed=42,
    )
    perm_rev = _run_compound_permutation(
        {d: list(reversed(props))},
        [d],
        bars,
        lambda _sd, p: mult_map[p.proposal_id],
        cfg,
        flow_admitted=None,
        breadth_map=None,
        entry_gate_fn=gate,
        request_counts_by_date=reqs,
        n_draws=20,
        seed=42,
    )
    assert perm_fwd == perm_rev
    assert perm_fwd["allComplete"] is True

    loso = _run_compound_loso(
        {d: props},
        [d],
        bars,
        lambda _sd, p: mult_map[p.proposal_id],
        cfg,
        cfg,
        flow_admitted=None,
        breadth_map=None,
        entry_gate_fn=gate,
        request_counts_by_date=reqs,
    )
    assert loso["allComplete"] is True
    assert loso["symbolsTested"] == 4


def test_time_integrity_calendar_proposal_date_and_config_guards() -> None:
    d_half = "2026-12-24"
    d_full = "2026-12-23"
    d_holiday = "2026-12-25"
    d_weekend = "2026-12-26"
    cfg = CompoundReplayConfig(
        starting_equity_usd=93_005.28,
        slippage_bps_per_side=0.0,
        exit_mode="unchoked_session",
        max_holding_minutes=385,
        allow_intraday_profit_reuse=False,
    )

    def _run_case(
        when: str = d_half,
        supplied: dict[str, int] | None = None,
        minute: float = 10.5,
        until: int = 209,
        propday: str | None = None,
        swing: bool = False,
        config: CompoundReplayConfig = cfg,
    ):
        prop = _proposal(
            proposal_id="xmas_eve",
            session_date=propday or when,
            symbol="NVDA",
            decision_minute=minute,
            entry_proxy=100.0,
            stop_price=95.0,
            target_price=110.0,
            prior_bar_volume=100_000.0,
        )
        series = _flat_bars(100.0, start_m=0, end_m=until, volume=100_000.0)
        if swing:
            series[220] = _bar(100.0, 120.0, 100.0, 115.0, 100_000.0)
        return replay_compound_portfolio(
            {when: [prop]},
            [when],
            {("NVDA", when): series},
            lambda *_: 1.0,
            config,
            session_close_minutes_by_date=supplied,
        )

    # Valid half-day cases ignore post-close bars and agree between auto and explicit close=210.
    for r in (
        _run_case(),
        _run_case(supplied={d_half: 210}),
        _run_case(until=389, swing=True),
    ):
        assert r.replay.complete is True
        assert r.replay.trade_count == 1
        assert len(r.replay.incomplete_exits) == 0
        t = r.replay.trades[0]
        assert (t.symbol, t.session_date, t.entry_minute, t.exit_minute, t.shares) == (
            "NVDA",
            d_half,
            11,
            204,
            186,
        )
        assert t.net_pnl_usd == pytest.approx(-0.384276)

    # Late entry on half-day with auto calendar skips with PAST_FLATTEN_CUTOFF.
    late_def = _run_case(minute=214.5, until=389, swing=True)
    assert late_def.replay.complete is True
    assert late_def.replay.trade_count == 0
    assert late_def.replay.skip_counts == {"PAST_FLATTEN_CUTOFF": 1}

    # Partial/empty calendars must fail closed instead of inventing 390 minutes.
    for _label, kwargs in (
        ("partial_half", dict(supplied={d_full: 390})),
        ("empty_half", dict(supplied={})),
        ("partial_after_half_close", dict(supplied={d_full: 390}, until=389, swing=True)),
        ("late_entry_empty", dict(minute=214.5, until=389, swing=True, supplied={})),
    ):
        with pytest.raises(ValueError, match="missing explicit close minute"):
            _run_case(**kwargs)  # type: ignore[arg-type]

    # Over-scheduled, too-short, or non-int close minutes must fail closed.
    for bad_cm in (390, 5, 0, -1, True):
        with pytest.raises(ValueError):
            _run_case(supplied={d_half: bad_cm})  # type: ignore[dict-item]

    # Holidays, weekends, and malformed/non-canonical dates fail closed even if supplied.
    for bad_d in (d_holiday, d_weekend, "2026-13-40", "2026-12-4", "not-a-date"):
        with pytest.raises(ValueError):
            resolve_session_close_minutes([bad_d])
        with pytest.raises(ValueError):
            validate_session_close_minutes([bad_d], {bad_d: 390})
    with pytest.raises(ValueError, match="not a scheduled XNYS trading session"):
        _run_case(when=d_holiday, until=389, swing=True)
    with pytest.raises(ValueError, match="not a scheduled XNYS trading session"):
        _run_case(when=d_holiday, until=389, swing=True, supplied={d_holiday: 390})

    # Mismatched proposal session_date fails closed across replay (even when excluded), filter, and flow precompute.
    with pytest.raises(ValueError, match="session_date='2026-12-24' inside bucket '2026-12-23'"):
        _run_case(when=d_full, until=389, swing=True, propday=d_half)
    mismatch_prop = _proposal(proposal_id="mm", session_date=d_half, symbol="NVDA")
    with pytest.raises(ValueError, match="inside bucket '2026-12-23'"):
        replay_compound_portfolio({d_full: [mismatch_prop]}, [d_full], {}, lambda *_: 1.0, cfg, exclude_symbol="NVDA")
    with pytest.raises(ValueError, match="inside bucket '2026-12-23'"):
        filter_v54_proposals({d_full: [mismatch_prop]}, [d_full])
    with pytest.raises(ValueError, match="inside bucket '2026-12-23'"):
        precompute_flow_exhaustion({d_full: [mismatch_prop]}, {}, [d_full])

    # Config guards reject negative/bool/invalid delay, holding, flatten, cooldown, and policy values.
    for kwargs in (
        dict(entry_delay_bars=-3),
        dict(entry_delay_bars=True),
        dict(max_holding_minutes=0),
        dict(max_holding_minutes=False),
        dict(flatten_minute=0),
        dict(flatten_minute=True),
        dict(post_stop_cooldown_minutes=-1.0),
        dict(post_stop_cooldown_minutes=float("nan")),
        dict(starting_equity_usd=float("inf")),
        dict(slippage_bps_per_side=float("nan")),
        dict(timed_exit_bonus_bps=float("inf")),
        dict(buying_power_multiplier=float("nan")),
        dict(short_collateral_ratio=float("inf")),
        dict(max_participation_rate=float("nan")),
        dict(incomplete_exit_policy="drop"),
    ):
        with pytest.raises(ValueError):
            CompoundReplayConfig(**kwargs)  # type: ignore[arg-type]

    # Direct simulate_compound_outcome honors half-day close, rejects holiday/over-close/lookahead, and skips late.
    p_half = _proposal(
        proposal_id="dir_half",
        session_date=d_half,
        symbol="NVDA",
        decision_minute=10.5,
        entry_proxy=100.0,
        stop_price=95.0,
        target_price=110.0,
    )
    bars_half_swing = _flat_bars(100.0, start_m=0, end_m=389, volume=100_000.0)
    bars_half_swing[220] = _bar(100.0, 120.0, 100.0, 115.0, 100_000.0)
    out_half, skip_half = simulate_compound_outcome(p_half, bars_half_swing, cfg)
    assert skip_half is None and out_half is not None and out_half.exit_minute == 204
    with pytest.raises(ValueError, match="must be in \\(5, 210\\]"):
        simulate_compound_outcome(p_half, bars_half_swing, cfg, session_close_minute=390)
    p_hol = replace(p_half, session_date=d_holiday)
    with pytest.raises(ValueError, match="not a scheduled XNYS trading session"):
        simulate_compound_outcome(p_hol, bars_half_swing, cfg)
    with pytest.raises(ValueError, match="entry_minute"):
        simulate_compound_outcome(replace(p_half, entry_minute=10), bars_half_swing, cfg)
    p_late = _proposal(
        proposal_id="dir_late",
        session_date=d_half,
        symbol="NVDA",
        decision_minute=214.5,
        entry_proxy=100.0,
        stop_price=95.0,
        target_price=110.0,
    )
    out_late, skip_late = simulate_compound_outcome(p_late, bars_half_swing, cfg)
    assert out_late is None and skip_late == "PAST_FLATTEN_CUTOFF"


def test_study_cli_equity_and_reuse_overrides_reproduce_and_label_ledger_vs_simulated(tmp_path: Path) -> None:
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

    proof_ov = tmp_path / "proof_ov.txt"
    metrics_ov = tmp_path / "metrics_ov.json"
    rc = main(
        [
            "--bundle-dir",
            str(bundle),
            "--proof-out",
            str(proof_ov),
            "--metrics-out",
            str(metrics_ov),
            "--skip-manifest-check",
            "--warmup-sessions",
            "4",
            "--permutations",
            "10",
            "--bootstrap",
            "100",
            "--seed",
            "42",
            "--equity-usd",
            "93005.28",
            "--no-intraday-profit-reuse",
        ]
    )
    assert rc == 0
    m_ov = json.loads(metrics_ov.read_text(encoding="utf-8"))
    p_ov = proof_ov.read_text(encoding="utf-8")

    ri = m_ov["reliabilityImpact"]
    assert ri["account1EquityUsd"] == pytest.approx(92905.77)
    assert ri["account1BuyingPowerUsd"] == pytest.approx(371623.08)
    assert ri["simulatedEquityUsd"] == pytest.approx(93005.28)
    assert ri["simulatedRegT4xBuyingPowerUsd"] == pytest.approx(372021.12)
    assert ri["equityOverrideApplied"] is True
    assert ri["allowIntradayProfitReuse"] is False
    assert "ledgerAccount1EquityUsd" not in ri
    assert "ledgerAccount1BuyingPowerUsd" not in ri

    v7 = m_ov["v55Blueprint"]["expectedPerformanceV7RegT3xDisclosed"]
    assert v7["simulatedEquityUsd"] == pytest.approx(93005.28)
    assert v7["simulatedRegT4xBuyingPowerUsd"] == pytest.approx(372021.12)
    assert v7["ledgerAccount1BuyingPowerUsd"] == pytest.approx(371623.08)
    assert "buyingPowerUsd" not in v7

    assert "Ledger Account #1: Equity=$92,905.77 | Buying Power=$371,623.08" in p_ov
    assert (
        "Simulated Replay : Equity=$93,005.28 (override) | 1x Cash BP=$93,005.28 | "
        "4x Reg-T BP=$372,021.12 | Intraday Profit Reuse=disabled"
    ) in p_ov
    assert "simulated 4x BP=$372,021.12" in p_ov

    repro_cmd = ri["reproduceCommand"]
    assert "--equity-usd 93005.28" in repro_cmd
    assert "--no-intraday-profit-reuse" in repro_cmd
    assert "--skip-manifest-check" in repro_cmd
    assert "--warmup-sessions 4" in repro_cmd
    assert repro_cmd in p_ov

    # Re-parse the emitted Reproduce Command and re-run CLI into new output paths.
    tokens = shlex.split(repro_cmd.split("compound_stack_w2 ", 1)[1])
    proof_re = tmp_path / "proof_re.txt"
    metrics_re = tmp_path / "metrics_re.json"
    tokens[tokens.index("--proof-out") + 1] = str(proof_re)
    tokens[tokens.index("--metrics-out") + 1] = str(metrics_re)
    assert main(tokens) == 0
    assert json.loads(metrics_re.read_text(encoding="utf-8")) == m_ov

    # Default run (no overrides) preserves ledger equity, enables reuse, and omits override flags.
    proof_def = tmp_path / "proof_def.txt"
    metrics_def = tmp_path / "metrics_def.json"
    assert (
        main(
            [
                "--bundle-dir",
                str(bundle),
                "--proof-out",
                str(proof_def),
                "--metrics-out",
                str(metrics_def),
                "--skip-manifest-check",
                "--warmup-sessions",
                "4",
                "--permutations",
                "10",
                "--bootstrap",
                "100",
                "--seed",
                "42",
            ]
        )
        == 0
    )
    m_def = json.loads(metrics_def.read_text(encoding="utf-8"))
    ri_def = m_def["reliabilityImpact"]
    assert ri_def["equityOverrideApplied"] is False
    assert ri_def["allowIntradayProfitReuse"] is True
    assert ri_def["simulatedEquityUsd"] == pytest.approx(92905.77)
    assert ri_def["account1EquityUsd"] == pytest.approx(92905.77)
    assert "--equity-usd" not in ri_def["reproduceCommand"]
    assert "--no-intraday-profit-reuse" not in ri_def["reproduceCommand"]

    # Toggling allow_intraday_profit_reuse at the same equity override produces distinct metrics and proof.
    proof_tog, m_tog = run_w2_fullstack_study(
        bundle,
        verify_manifest=False,
        warmup_sessions=4,
        n_permutations=10,
        n_bootstrap=100,
        seed=42,
        equity_usd=93005.28,
        allow_intraday_profit_reuse=True,
    )
    assert m_tog != m_ov
    assert proof_tog != p_ov
    assert m_tog["reliabilityImpact"]["allowIntradayProfitReuse"] is True
    assert "--equity-usd 93005.28" in m_tog["reliabilityImpact"]["reproduceCommand"]
    assert "--no-intraday-profit-reuse" not in m_tog["reliabilityImpact"]["reproduceCommand"]


def test_permutation_and_ranking_order_invariant_for_blank_ids_and_reject_ambiguous_dups() -> None:
    d = "2026-11-10"
    cfg = CompoundReplayConfig(
        starting_equity_usd=93_005.28, slippage_bps_per_side=0.0, allow_intraday_profit_reuse=False
    )
    x = _proposal(
        proposal_id="", symbol="NVDA", decision_minute=10.5, stop_price=99.5, target_price=101.0, setup_noul=0.9
    )
    y = _proposal(
        proposal_id="", symbol="NVDA", decision_minute=10.5, stop_price=96.0, target_price=101.0, setup_noul=0.6
    )
    z = _proposal(
        proposal_id="third", symbol="AMD", decision_minute=10.5, stop_price=99.5, target_price=101.0, setup_noul=0.8
    )
    bars = {s: _flat_bars(volume=100_000.0) for s in ((sym, d) for sym in ("NVDA", "AMD"))}
    bars[("NVDA", d)][12] = _bar(100.0, 101.6, 99.9, 101.5, volume=100_000.0)
    bars[("AMD", d)][13] = _bar(100.0, 100.1, 99.4, 99.45, volume=100_000.0)

    def _perm(rows: list[JevProposalRecord]) -> dict[str, object]:
        return _run_compound_permutation(
            {d: rows},
            [d],
            bars,
            lambda _d, p: 1.0 if p.setup_noul > 0.85 else 0.0,
            cfg,
            flow_admitted=None,
            breadth_map=None,
            n_draws=200,
            seed=42,
        )

    assert _perm([x, y, z]) == _perm([z, y, x])

    # NaN in a float field must remain comparable and order-invariant.
    x_nan = replace(x, pm_range_bps=float("nan"))
    y_nan = replace(y, pm_range_bps=float("nan"))
    assert _perm([x_nan, y_nan, z]) == _perm([z, y_nan, x_nan])

    # Indistinguishable duplicates (both aliased object and distinct copy) must raise ValueError.
    with pytest.raises(ValueError, match="Ambiguous duplicate proposal"):
        _perm([x, x, z])
    with pytest.raises(ValueError, match="Ambiguous duplicate proposal"):
        _perm([x, replace(x), z])
    # JSON permits both 101 and 101.0 for the same price.
    with pytest.raises(ValueError, match="Ambiguous duplicate proposal"):
        _perm([x, replace(x, target_price_usd=101), z])

    # Replay ranking must be strictly order-invariant on full primary-key ties with blank proposal_id.
    t1 = replace(
        _proposal(
            proposal_id="",
            symbol="NVDA",
            decision_minute=10.5,
            stop_price=99.5,
            target_price=101.0,
            setup_noul=0.80,
            stop_noul=0.75,
            prior_bar_volume=10_000.0,
        ),
        composite_rank=0.80,
        modeled_rr=1.0,
    )
    t2 = replace(t1, prior_bar_volume=25_000.0)
    tie_cfg = replace(cfg, max_concurrent_positions=1)
    r_fwd = replay_compound_portfolio({d: [t1, t2]}, [d], bars, lambda *_: 1.0, tie_cfg)
    r_rev = replay_compound_portfolio({d: [t2, t1]}, [d], bars, lambda *_: 1.0, tie_cfg)
    assert r_fwd == r_rev
    assert r_fwd.replay.trade_count == 1
