"""Synthetic unit tests for standalone Jev entry quality policy and causal replay engine.

Strictly self-contained synthetic data — zero dependency on private tapes or /workspace/run.json.
"""

from __future__ import annotations

import base64
import gzip
import hashlib
import json
from pathlib import Path

import pytest

from bayn_research.jev.entry_quality_policy import (
    CUSHION_REGIME_ENTRY_QUALITY_POLICY,
    MORNING_CUSHION_REGIME_ENTRY_QUALITY_POLICY,
    V52_MORNING_CONTROL_POLICY,
    IncompleteExitCoverageError,
    JevEntryCandidate,
    JevEntryQualityPolicy,
    ReplayConfig,
    bootstrap_daily_delta,
    calculate_regulatory_fees,
    evaluate_entry_quality,
    load_tape_from_run_json,
    main,
    replay_tape_chronological,
    select_and_order_entries,
)


def _bar(o: float, h: float, low: float, c: float, vol: int = 10_000) -> list[int]:
    return [round(o * 10_000), round(h * 10_000), round(low * 10_000), round(c * 10_000), vol]


def _cand(
    *,
    day: str = "2026-12-01",
    t: float = 45.1,
    sym: str = "AAPL",
    direction: int = 1,
    setup: str = "BASE_BREAKOUT",
    entry: float = 100.0,
    stop_bps: float = 40.0,
    tgt_bps: float = 16.0,
    modeled_rr: float = 0.20,
    composite: float = 0.0,
    setup_noul: float = 0.85,
    stop_noul: float = 0.90,
    regime: str = "UNKNOWN",
    spread_bps: float = 2.0,
    displayed_bid: float = 0.0,
    version: str = "v44",
) -> JevEntryCandidate:
    stop = entry * (1.0 - direction * stop_bps / 10_000.0)
    tgt = entry * (1.0 + direction * tgt_bps / 10_000.0)
    return JevEntryCandidate(
        session_date=day,
        minutes_after_open=t,
        symbol=sym,
        direction=direction,
        setup=setup,
        entry_proxy_usd=entry,
        stop_usd=stop,
        profit_target_usd=tgt,
        modeled_rr=modeled_rr,
        composite=composite,
        setup_noul=setup_noul,
        stop_noul=stop_noul,
        regime=regime,
        spread_bps=spread_bps,
        displayed_bid_shares=displayed_bid,
        protocol_version=version,
    )


def test_policy_validation_and_canonical_hash_stability() -> None:
    h1 = CUSHION_REGIME_ENTRY_QUALITY_POLICY.canonical_hash()
    h2 = CUSHION_REGIME_ENTRY_QUALITY_POLICY.canonical_hash()
    assert len(h1) == 64
    assert h1 == h2
    assert h1 != V52_MORNING_CONTROL_POLICY.canonical_hash()
    assert h1 != MORNING_CUSHION_REGIME_ENTRY_QUALITY_POLICY.canonical_hash()

    with pytest.raises(ValueError, match="min_stop_bps"):
        JevEntryQualityPolicy(policy_mode="cushion_regime", name="bad", min_stop_bps=50.0, max_stop_bps=40.0)
    with pytest.raises(ValueError, match="morning_cutoff_minutes"):
        JevEntryQualityPolicy(
            policy_mode="cushion_regime",
            name="bad",
            morning_cutoff_minutes=200.0,
            afternoon_cutoff_minutes=150.0,
        )
    with pytest.raises(ValueError, match="morning_high_raw_rr_min_inclusive"):
        JevEntryQualityPolicy(
            policy_mode="cushion_regime",
            name="bad",
            morning_low_raw_rr_max_exclusive=0.80,
            morning_high_raw_rr_min_inclusive=0.50,
        )

    with pytest.raises(ValueError, match="short_collateral_ratio"):
        ReplayConfig(short_collateral_ratio=1.0)
    with pytest.raises(ValueError, match="starting_equity_usd"):
        ReplayConfig(starting_equity_usd=0.0)


def test_protocol_invariance_vs_v52_control() -> None:
    c_v44 = _cand(stop_bps=40.0, tgt_bps=20.0, modeled_rr=0.20, version="v44")
    c_v49 = _cand(stop_bps=40.0, tgt_bps=20.0, modeled_rr=0.35, version="v49")

    d_v44 = evaluate_entry_quality(c_v44, CUSHION_REGIME_ENTRY_QUALITY_POLICY)
    d_v49 = evaluate_entry_quality(c_v49, CUSHION_REGIME_ENTRY_QUALITY_POLICY)
    assert d_v44.admitted is True
    assert d_v49.admitted is True
    assert d_v44.rank_key == d_v49.rank_key

    v52_v44 = evaluate_entry_quality(c_v44, V52_MORNING_CONTROL_POLICY)
    v52_v49 = evaluate_entry_quality(c_v49, V52_MORNING_CONTROL_POLICY)
    assert v52_v44.admitted is True
    assert v52_v49.admitted is False
    assert "MODELED_RR_DEAD_ZONE" in v52_v49.rejection_reasons


def test_all_entry_quality_gates() -> None:
    # Excluded breakdown setup
    d = evaluate_entry_quality(_cand(setup="BASE_BREAKDOWN"), CUSHION_REGIME_ENTRY_QUALITY_POLICY)
    assert not d.admitted and "SETUP_EXCLUDED" in d.rejection_reasons

    d = evaluate_entry_quality(_cand(setup="ORB30_BREAKDOWN_SHORT", direction=-1), CUSHION_REGIME_ENTRY_QUALITY_POLICY)
    assert not d.admitted and "SETUP_EXCLUDED" in d.rejection_reasons

    # Sub-10bp target floor
    d = evaluate_entry_quality(_cand(stop_bps=40.0, tgt_bps=9.5), CUSHION_REGIME_ENTRY_QUALITY_POLICY)
    assert not d.admitted and "TARGET_BELOW_MINIMUM" in d.rejection_reasons

    # Tight stop < 30bp
    d = evaluate_entry_quality(_cand(stop_bps=25.0, tgt_bps=30.0), CUSHION_REGIME_ENTRY_QUALITY_POLICY)
    assert not d.admitted and "STOP_BELOW_CUSHION_MINIMUM" in d.rejection_reasons

    # Extreme stop >= 120bp
    d = evaluate_entry_quality(_cand(stop_bps=125.0, tgt_bps=150.0), CUSHION_REGIME_ENTRY_QUALITY_POLICY)
    assert not d.admitted and "STOP_ABOVE_CUSHION_MAXIMUM" in d.rejection_reasons

    # Morning raw_rr dead zone [0.55, 1.00)
    d = evaluate_entry_quality(_cand(t=60.0, stop_bps=40.0, tgt_bps=28.0), CUSHION_REGIME_ENTRY_QUALITY_POLICY)
    assert not d.admitted and "MORNING_RAW_RR_DEAD_ZONE" in d.rejection_reasons

    # Morning raw_rr < 0.55 admitted
    d = evaluate_entry_quality(_cand(t=60.0, stop_bps=40.0, tgt_bps=20.0), CUSHION_REGIME_ENTRY_QUALITY_POLICY)
    assert d.admitted and d.session_bucket == "MORNING"

    # Morning raw_rr >= 1.00 admitted
    d = evaluate_entry_quality(_cand(t=60.0, stop_bps=40.0, tgt_bps=40.0), CUSHION_REGIME_ENTRY_QUALITY_POLICY)
    assert d.admitted and d.session_bucket == "MORNING"

    # Afternoon [150, 330): raw_rr < 0.35 admitted, >= 0.35 rejected
    d_ok = evaluate_entry_quality(_cand(t=200.0, stop_bps=50.0, tgt_bps=15.0), CUSHION_REGIME_ENTRY_QUALITY_POLICY)
    assert d_ok.admitted and d_ok.session_bucket == "AFTERNOON"

    d_bad = evaluate_entry_quality(_cand(t=200.0, stop_bps=50.0, tgt_bps=20.0), CUSHION_REGIME_ENTRY_QUALITY_POLICY)
    assert not d_bad.admitted and "AFTERNOON_RAW_RR_ABOVE_MAX" in d_bad.rejection_reasons

    # Morning-only ablation rejects afternoon
    d_morn = evaluate_entry_quality(
        _cand(t=200.0, stop_bps=50.0, tgt_bps=15.0), MORNING_CUSHION_REGIME_ENTRY_QUALITY_POLICY
    )
    assert not d_morn.admitted and "PAST_ENTRY_CUTOFF" in d_morn.rejection_reasons

    # Late cutoff >= 330 rejected
    d_late = evaluate_entry_quality(_cand(t=330.0, stop_bps=50.0, tgt_bps=15.0), CUSHION_REGIME_ENTRY_QUALITY_POLICY)
    assert not d_late.admitted and "PAST_ENTRY_CUTOFF" in d_late.rejection_reasons


def test_ordering_determinism() -> None:
    low_comp = _cand(sym="AAPL", stop_bps=40.0, tgt_bps=48.0, composite=1.5, setup_noul=0.95, stop_noul=0.95)
    high_comp = _cand(sym="MSFT", stop_bps=40.0, tgt_bps=48.0, composite=3.0, setup_noul=0.75, stop_noul=0.75)
    selected = select_and_order_entries([low_comp, high_comp], CUSHION_REGIME_ENTRY_QUALITY_POLICY, limit=2)
    assert [d.candidate.symbol for d in selected] == ["MSFT", "AAPL"]

    # When composite == 0, tie-break by min_noul then asymmetry raw_rr >= 1.0
    noul_hi = _cand(sym="AAPL", stop_bps=40.0, tgt_bps=16.0, composite=0.0, setup_noul=0.90, stop_noul=0.90)
    noul_lo_asym = _cand(sym="MSFT", stop_bps=40.0, tgt_bps=48.0, composite=0.0, setup_noul=0.80, stop_noul=0.85)
    selected2 = select_and_order_entries([noul_lo_asym, noul_hi], CUSHION_REGIME_ENTRY_QUALITY_POLICY, limit=2)
    assert [d.candidate.symbol for d in selected2] == ["AAPL", "MSFT"]

    # Same min_noul: prefer asymmetric raw_rr >= 1.0
    same_noul_low = _cand(sym="AAPL", stop_bps=40.0, tgt_bps=16.0, composite=0.0, setup_noul=0.85, stop_noul=0.85)
    same_noul_asym = _cand(sym="MSFT", stop_bps=40.0, tgt_bps=48.0, composite=0.0, setup_noul=0.85, stop_noul=0.85)
    selected3 = select_and_order_entries([same_noul_low, same_noul_asym], CUSHION_REGIME_ENTRY_QUALITY_POLICY, limit=2)
    assert [d.candidate.symbol for d in selected3] == ["MSFT", "AAPL"]


def test_replay_next_bar_entry_delay_and_zero_volume() -> None:
    cand = _cand(t=45.9, stop_bps=40.0, tgt_bps=20.0)
    # Signal at 45.9 -> floor=45 -> earliest entry bar is 46 (47 with delay=1).
    bars = {
        "2026-12-01_AAPL": {
            "45": _bar(100.0, 100.1, 99.9, 100.0, 50_000),
            "46": _bar(100.0, 100.2, 99.9, 100.1, 0),  # zero volume -> skipped
            "47": _bar(100.0, 100.5, 99.9, 100.4, 50_000),
            "48": _bar(100.4, 100.6, 100.2, 100.5, 50_000),
        }
    }
    res0 = replay_tape_chronological(
        ["2026-12-01"],
        [cand],
        bars,
        CUSHION_REGIME_ENTRY_QUALITY_POLICY,
        ReplayConfig(entry_delay_bars=0),
    )
    assert res0.trade_count == 0
    assert res0.skip_counts["ZERO_VOLUME_ENTRY_BAR"] == 1

    res1 = replay_tape_chronological(
        ["2026-12-01"],
        [cand],
        bars,
        CUSHION_REGIME_ENTRY_QUALITY_POLICY,
        ReplayConfig(entry_delay_bars=1, slippage_bps_per_side=0.0, be_trigger_bps=0.0),
    )
    assert res1.trade_count == 1
    assert res1.trades[0].entry_minute == 47
    assert res1.trades[0].exit_reason == "TARGET"


def test_no_selection_peeking_on_zero_volume_missing_or_gapped_entry_bar() -> None:
    # AAPL outranks MSFT strictly on decision-time fields (higher min_noul).
    top_aapl = _cand(t=45.1, sym="AAPL", stop_bps=40.0, tgt_bps=20.0, setup_noul=0.95, stop_noul=0.95)
    runner_msft = _cand(t=45.1, sym="MSFT", stop_bps=40.0, tgt_bps=20.0, setup_noul=0.80, stop_noul=0.80)
    msft_bars = {"46": _bar(100.0, 100.5, 99.9, 100.4, 10_000)}
    cfg = ReplayConfig(slippage_bps_per_side=0.0, be_trigger_bps=0.0)

    # 1. Baseline: AAPL has volume -> AAPL selected.
    res_ok = replay_tape_chronological(
        ["2026-12-01"],
        [runner_msft, top_aapl],
        {"2026-12-01_AAPL": {"46": _bar(100.0, 100.5, 99.9, 100.4, 10_000)}, "2026-12-01_MSFT": msft_bars},
        CUSHION_REGIME_ENTRY_QUALITY_POLICY,
        cfg,
    )
    assert [t.symbol for t in res_ok.trades] == ["AAPL"]

    # 2. AAPL bar 46 zero volume -> MUST NOT fall back to MSFT.
    res_zero = replay_tape_chronological(
        ["2026-12-01"],
        [runner_msft, top_aapl],
        {"2026-12-01_AAPL": {"46": _bar(100.0, 100.5, 99.9, 100.4, 0)}, "2026-12-01_MSFT": msft_bars},
        CUSHION_REGIME_ENTRY_QUALITY_POLICY,
        cfg,
    )
    assert res_zero.trade_count == 0
    assert res_zero.skip_counts["ZERO_VOLUME_ENTRY_BAR"] == 1

    # 3. AAPL bar 46 missing -> MUST NOT fall back to MSFT.
    res_miss = replay_tape_chronological(
        ["2026-12-01"],
        [runner_msft, top_aapl],
        {"2026-12-01_AAPL": {}, "2026-12-01_MSFT": msft_bars},
        CUSHION_REGIME_ENTRY_QUALITY_POLICY,
        cfg,
    )
    assert res_miss.trade_count == 0
    assert res_miss.skip_counts["MISSING_ENTRY_BAR"] == 1
    assert res_miss.missing_entry_bar_count == 1

    # 4. AAPL bar 46 opens past extended target (100.30) -> MUST NOT fall back to MSFT.
    res_past = replay_tape_chronological(
        ["2026-12-01"],
        [runner_msft, top_aapl],
        {"2026-12-01_AAPL": {"46": _bar(100.4, 100.6, 100.3, 100.5, 10_000)}, "2026-12-01_MSFT": msft_bars},
        CUSHION_REGIME_ENTRY_QUALITY_POLICY,
        cfg,
    )
    assert res_past.trade_count == 0
    assert res_past.skip_counts["ALREADY_PAST_TARGET"] == 1


def test_incomplete_exit_coverage_raises_or_marks_incomplete_without_backdating() -> None:
    cand1 = _cand(t=45.1, sym="AAPL", stop_bps=40.0, tgt_bps=20.0)
    cand2 = _cand(t=48.1, sym="MSFT", stop_bps=40.0, tgt_bps=20.0)
    # Only entry bar 46 present (neither stop nor target hit); required time-exit bar 91 is absent.
    bars = {
        "2026-12-01_AAPL": {"46": _bar(100.0, 100.1, 99.9, 100.05, 50_000)},
        "2026-12-01_MSFT": {"49": _bar(100.0, 100.5, 99.9, 100.4, 50_000)},
    }

    with pytest.raises(IncompleteExitCoverageError, match="MISSING_TIME_EXIT_BAR"):
        replay_tape_chronological(
            ["2026-12-01"],
            [cand1],
            bars,
            CUSHION_REGIME_ENTRY_QUALITY_POLICY,
            ReplayConfig(slippage_bps_per_side=0.0, max_holding_minutes=45, max_concurrent_positions=1),
        )

    res_inc = replay_tape_chronological(
        ["2026-12-01"],
        [cand1, cand2],
        bars,
        CUSHION_REGIME_ENTRY_QUALITY_POLICY,
        ReplayConfig(
            slippage_bps_per_side=0.0,
            max_holding_minutes=45,
            max_concurrent_positions=1,
            incomplete_exit_policy="mark_incomplete",
        ),
    )
    assert res_inc.complete is False
    assert res_inc.trade_count == 0
    assert len(res_inc.incomplete_exits) == 1
    assert res_inc.incomplete_exits[0].required_exit_minute == 91
    assert res_inc.incomplete_exits[0].last_observed_minute == 46
    assert res_inc.skip_counts["INCOMPLETE_EXIT_COVERAGE"] == 1
    # Slot must NOT be released at minute 47!
    assert res_inc.skip_counts["MAX_POSITIONS"] == 1

    # Also verify interior missing bars are counted accurately when exit bar IS valid.
    bars_gap_then_time = {
        "2026-12-01_AAPL": {
            "46": _bar(100.0, 100.1, 99.9, 100.02, 50_000),
            "48": _bar(100.02, 100.1, 99.95, 100.08, 50_000),
        }
    }
    res_time = replay_tape_chronological(
        ["2026-12-01"],
        [cand1],
        bars_gap_then_time,
        CUSHION_REGIME_ENTRY_QUALITY_POLICY,
        ReplayConfig(slippage_bps_per_side=0.0, max_holding_minutes=2),
    )
    assert res_time.complete is True
    assert res_time.trade_count == 1
    assert res_time.trades[0].exit_reason == "TIME"
    assert res_time.trades[0].exit_minute == 48
    assert res_time.trades[0].interior_missing_bars == 1
    assert res_time.trades_with_interior_gaps == 1


def test_no_future_bar_sizing_never_scales_up() -> None:
    cand = _cand(t=45.1, stop_bps=40.0, tgt_bps=20.0)
    # Favorable lower entry open (99.80) would yield more shares if sized from future open/volume.
    bars_normal = {"2026-12-01_AAPL": {"46": _bar(99.80, 100.5, 99.7, 100.4, 50_000)}}
    bars_huge = {"2026-12-01_AAPL": {"46": _bar(99.80, 100.5, 99.7, 100.4, 5_000_000)}}
    bars_thin = {"2026-12-01_AAPL": {"46": _bar(99.80, 100.5, 99.7, 100.4, 100)}}  # 25% cap = 25 shares

    cfg = ReplayConfig(starting_equity_usd=100_000.0, slippage_bps_per_side=0.0, max_participation_rate=0.25)
    # Pre-decision planned shares = min(450 / 0.40, 50000 / 100) = min(1125, 500) = 500.
    r_norm = replay_tape_chronological(["2026-12-01"], [cand], bars_normal, CUSHION_REGIME_ENTRY_QUALITY_POLICY, cfg)
    r_huge = replay_tape_chronological(["2026-12-01"], [cand], bars_huge, CUSHION_REGIME_ENTRY_QUALITY_POLICY, cfg)
    r_thin = replay_tape_chronological(["2026-12-01"], [cand], bars_thin, CUSHION_REGIME_ENTRY_QUALITY_POLICY, cfg)
    assert r_norm.trades[0].shares == 500
    assert r_huge.trades[0].shares == 500
    assert r_thin.trades[0].shares == 25


def test_replay_stop_before_target_gap_through_and_causal_be() -> None:
    cand = _cand(t=45.1, stop_bps=40.0, tgt_bps=20.0)
    bars_ambig = {"2026-12-01_AAPL": {"46": _bar(100.0, 100.6, 99.5, 100.2, 50_000)}}
    r_ambig = replay_tape_chronological(
        ["2026-12-01"],
        [cand],
        bars_ambig,
        CUSHION_REGIME_ENTRY_QUALITY_POLICY,
        ReplayConfig(slippage_bps_per_side=0.0, be_trigger_bps=0.0),
    )
    assert r_ambig.trades[0].exit_reason == "STOP"
    assert r_ambig.trades[0].exit_price == pytest.approx(99.60)

    bars_gap = {
        "2026-12-01_AAPL": {
            "46": _bar(100.0, 100.1, 99.9, 100.0, 50_000),
            "47": _bar(99.0, 99.5, 98.9, 99.2, 50_000),
        }
    }
    r_gap = replay_tape_chronological(
        ["2026-12-01"],
        [cand],
        bars_gap,
        CUSHION_REGIME_ENTRY_QUALITY_POLICY,
        ReplayConfig(slippage_bps_per_side=2.0, be_trigger_bps=0.0),
    )
    assert r_gap.trades[0].exit_reason == "STOP_GAP"
    assert r_gap.trades[0].exit_price == pytest.approx(99.0 * (1.0 - 2.0 / 10_000.0))

    bars_be = {
        "2026-12-01_AAPL": {
            "46": _bar(100.0, 100.22, 99.95, 100.10, 50_000),  # arms BE at 100.05
            "47": _bar(100.10, 100.12, 100.00, 100.02, 50_000),  # hits BE stop at 100.05
        }
    }
    r_be = replay_tape_chronological(
        ["2026-12-01"],
        [cand],
        bars_be,
        CUSHION_REGIME_ENTRY_QUALITY_POLICY,
        ReplayConfig(slippage_bps_per_side=0.0, be_trigger_bps=20.0, be_buffer_bps=5.0),
    )
    assert r_be.trades[0].exit_minute == 47
    assert r_be.trades[0].exit_reason == "BE_STOP"
    assert r_be.trades[0].is_stop is True
    assert r_be.trades[0].exit_price == pytest.approx(100.05)


def test_be_stop_and_be_stop_gap_trigger_post_stop_cooldown() -> None:
    c1 = _cand(t=45.1, sym="AAPL", direction=1, stop_bps=40.0, tgt_bps=20.0)
    c_cooldown = _cand(t=48.1, sym="AAPL", direction=1, stop_bps=40.0, tgt_bps=20.0)
    c_opposite = _cand(t=48.5, sym="AAPL", direction=-1, stop_bps=40.0, tgt_bps=20.0, displayed_bid=10_000.0)
    c_after_cd = _cand(t=63.1, sym="AAPL", direction=1, stop_bps=40.0, tgt_bps=20.0)

    # Case 1: BE_STOP_GAP at a loss in bar 47 completes at 48.0 -> blocks same-side at 48.1, allows opposite & 63.1.
    bars_gap = {
        "2026-12-01_AAPL": {
            "46": _bar(100.0, 100.25, 99.95, 100.15, 50_000),  # arms BE
            "47": _bar(99.80, 99.90, 99.70, 99.80, 50_000),  # BE_STOP_GAP at loss
            "49": _bar(100.0, 100.05, 99.60, 99.70, 50_000),  # opposite short target
            "64": _bar(100.0, 100.40, 99.90, 100.30, 50_000),  # after cooldown long target
        }
    }
    res_gap = replay_tape_chronological(
        ["2026-12-01"],
        [c1, c_cooldown, c_opposite, c_after_cd],
        bars_gap,
        CUSHION_REGIME_ENTRY_QUALITY_POLICY,
        ReplayConfig(slippage_bps_per_side=0.0, post_stop_cooldown_minutes=15.0, be_trigger_bps=20.0),
    )
    assert res_gap.trades[0].exit_reason == "BE_STOP_GAP"
    assert res_gap.trades[0].is_stop is True
    assert res_gap.trades[0].net_pnl_usd < 0.0
    assert res_gap.skip_counts["POST_STOP_COOLDOWN"] == 1
    assert [(t.entry_minute, t.direction) for t in res_gap.trades] == [(46, 1), (49, -1), (64, 1)]

    # Case 2: Profitable BE_STOP in bar 47 also triggers cooldown (matches deriveSessionStoppedSides).
    bars_prof = {
        "2026-12-01_AAPL": {
            "46": _bar(100.0, 100.25, 99.95, 100.15, 50_000),  # arms BE at 100.05
            "47": _bar(100.10, 100.12, 100.00, 100.02, 50_000),  # BE_STOP at +5bp
            "49": _bar(100.0, 100.05, 99.60, 99.70, 50_000),
            "64": _bar(100.0, 100.40, 99.90, 100.30, 50_000),
        }
    }
    res_prof = replay_tape_chronological(
        ["2026-12-01"],
        [c1, c_cooldown, c_opposite, c_after_cd],
        bars_prof,
        CUSHION_REGIME_ENTRY_QUALITY_POLICY,
        ReplayConfig(slippage_bps_per_side=0.0, post_stop_cooldown_minutes=15.0, be_trigger_bps=20.0),
    )
    assert res_prof.trades[0].exit_reason == "BE_STOP"
    assert res_prof.trades[0].is_stop is True
    assert res_prof.trades[0].net_pnl_usd > 0.0
    assert res_prof.skip_counts["POST_STOP_COOLDOWN"] == 1
    assert [(t.entry_minute, t.direction) for t in res_prof.trades] == [(46, 1), (49, -1), (64, 1)]


def test_shared_cash_and_short_collateral_blocks_negative_free_cash() -> None:
    cfg = ReplayConfig(
        starting_equity_usd=100_000.0,
        slippage_bps_per_side=0.0,
        be_trigger_bps=0.0,
        max_position_weight=0.50,
        max_gross_weight=1.50,
        max_net_weight=1.00,
        risk_budget_bps=1_000.0,
        max_open_risk_bps=3_000.0,
        enforce_funding_cap=True,
    )
    long1 = _cand(t=45.1, sym="AAPL", direction=1, stop_bps=40.0, tgt_bps=20.0)
    long2 = _cand(t=46.1, sym="MSFT", direction=1, stop_bps=40.0, tgt_bps=20.0)
    short3 = _cand(t=47.1, sym="NVDA", direction=-1, stop_bps=40.0, tgt_bps=20.0, displayed_bid=10_000.0)
    flat_bars = {
        "46": _bar(100.0, 100.05, 99.95, 100.0, 100_000),
        "47": _bar(100.0, 100.05, 99.95, 100.0, 100_000),
        "48": _bar(100.0, 100.05, 99.95, 100.0, 100_000),
        "91": _bar(100.0, 100.05, 99.95, 100.0, 100_000),
        "92": _bar(100.0, 100.05, 99.95, 100.0, 100_000),
        "93": _bar(100.0, 100.05, 99.95, 100.0, 100_000),
    }
    bars = {
        "2026-12-01_AAPL": flat_bars,
        "2026-12-01_MSFT": flat_bars,
        "2026-12-01_NVDA": flat_bars,
    }
    # Two $50k longs consume all $100k free cash -> third $50k short MUST be rejected.
    res = replay_tape_chronological(
        ["2026-12-01"], [long1, long2, short3], bars, CUSHION_REGIME_ENTRY_QUALITY_POLICY, cfg
    )
    assert [t.symbol for t in res.trades] == ["AAPL", "MSFT"]
    assert sum(t.notional_usd for t in res.trades) == pytest.approx(100_000.0)
    assert res.skip_counts["NO_FREE_CASH"] == 1

    # With two $40k longs ($20k free cash left), short is capped to $40k notional ($20k incremental margin).
    cfg_40 = ReplayConfig(
        starting_equity_usd=100_000.0,
        slippage_bps_per_side=0.0,
        be_trigger_bps=0.0,
        max_position_weight=0.40,
        max_gross_weight=1.50,
        max_net_weight=1.00,
        risk_budget_bps=1_000.0,
        max_open_risk_bps=3_000.0,
        enforce_funding_cap=True,
    )
    res_40 = replay_tape_chronological(
        ["2026-12-01"], [long1, long2, short3], bars, CUSHION_REGIME_ENTRY_QUALITY_POLICY, cfg_40
    )
    assert [(t.symbol, t.shares) for t in res_40.trades] == [("AAPL", 400), ("MSFT", 400), ("NVDA", 400)]


def test_unknown_short_bid_depth_fail_closed_vs_allow_unverified() -> None:
    short_unknown = _cand(t=45.1, sym="AAPL", direction=-1, stop_bps=40.0, tgt_bps=20.0, displayed_bid=0.0)
    bars = {"2026-12-01_AAPL": {"46": _bar(100.0, 100.1, 99.6, 99.7, 50_000)}}

    res_closed = replay_tape_chronological(
        ["2026-12-01"],
        [short_unknown],
        bars,
        CUSHION_REGIME_ENTRY_QUALITY_POLICY,
        ReplayConfig(slippage_bps_per_side=0.0),
    )
    assert res_closed.trade_count == 0
    assert res_closed.skip_counts["SHORT_BID_DEPTH_UNKNOWN"] == 1

    res_allow = replay_tape_chronological(
        ["2026-12-01"],
        [short_unknown],
        bars,
        CUSHION_REGIME_ENTRY_QUALITY_POLICY,
        ReplayConfig(slippage_bps_per_side=0.0, unknown_short_bid_depth_policy="allow_unverified"),
    )
    assert res_allow.trade_count == 1
    assert res_allow.unverified_short_depth_trades == 1
    assert res_allow.trades[0].short_bid_depth_unverified is True


def test_replay_slot_release_and_post_stop_cooldown() -> None:
    c1 = _cand(t=45.1, sym="AAPL", direction=1, stop_bps=40.0, tgt_bps=20.0)
    c2_during_exit = _cand(t=47.5, sym="AAPL", direction=1, stop_bps=40.0, tgt_bps=20.0)  # bar 47 not yet complete
    c3_cooldown = _cand(t=55.0, sym="AAPL", direction=1, stop_bps=40.0, tgt_bps=20.0)  # <15m after bar 47 completes
    c4_opposite = _cand(t=55.5, sym="AAPL", direction=-1, stop_bps=40.0, tgt_bps=20.0, displayed_bid=10_000.0)
    c5_after_cd = _cand(t=64.0, sym="AAPL", direction=1, stop_bps=40.0, tgt_bps=20.0)  # >=15m after bar 48.0

    bars = {
        "2026-12-01_AAPL": {
            "46": _bar(100.0, 100.1, 99.9, 100.0, 50_000),
            "47": _bar(100.0, 100.05, 99.5, 99.6, 50_000),  # stops out long; completes at 48.0
            "56": _bar(100.0, 100.05, 99.6, 99.7, 50_000),  # short target hit at 99.70
            "65": _bar(100.0, 100.4, 99.9, 100.3, 50_000),  # long target hit
        }
    }
    res = replay_tape_chronological(
        ["2026-12-01"],
        [c1, c2_during_exit, c3_cooldown, c4_opposite, c5_after_cd],
        bars,
        CUSHION_REGIME_ENTRY_QUALITY_POLICY,
        ReplayConfig(slippage_bps_per_side=0.0, post_stop_cooldown_minutes=15.0, be_trigger_bps=0.0),
    )
    assert res.skip_counts["SYMBOL_ALREADY_OPEN"] == 1
    assert res.skip_counts["POST_STOP_COOLDOWN"] == 1
    assert [(t.entry_minute, t.direction) for t in res.trades] == [(46, 1), (56, -1), (65, 1)]


def test_short_bid_depth_gate_and_regulatory_fees() -> None:
    short_thin = _cand(t=45.1, sym="AAPL", direction=-1, stop_bps=40.0, tgt_bps=20.0, displayed_bid=10.0)
    short_ok = _cand(t=50.1, sym="AAPL", direction=-1, stop_bps=40.0, tgt_bps=20.0, displayed_bid=460.0)
    bars = {
        "2026-12-01_AAPL": {
            "46": _bar(100.0, 100.1, 99.6, 99.7, 50_000),
            "51": _bar(100.0, 100.1, 99.6, 99.7, 50_000),
        }
    }
    res = replay_tape_chronological(
        ["2026-12-01"],
        [short_thin, short_ok],
        bars,
        CUSHION_REGIME_ENTRY_QUALITY_POLICY,
        ReplayConfig(starting_equity_usd=100_000.0, slippage_bps_per_side=0.0),
    )
    assert res.skip_counts["SHORT_BID_DEPTH_INSUFFICIENT"] == 1
    assert res.trade_count == 1
    assert res.trades[0].shares == 460

    fee_std = calculate_regulatory_fees(100_000, 100_000.0, 100_000.0, include_taf=True)
    expected_std = 100_000.0 * (0.206 / 10_000.0) + 100_000 * 0.000003 * 2.0 + 9.79
    assert fee_std == pytest.approx(expected_std)

    fee_q4 = calculate_regulatory_fees(100_000, 100_000.0, 100_000.0, include_taf=False)
    assert fee_q4 == pytest.approx(expected_std - 9.79)


def test_idle_days_preserved_and_bootstrap_deterministic() -> None:
    cand = _cand(day="2026-12-02", t=45.1, stop_bps=40.0, tgt_bps=20.0)
    bars = {"2026-12-02_AAPL": {"46": _bar(100.0, 100.4, 99.9, 100.3, 50_000)}}
    days = ["2026-12-01", "2026-12-02", "2026-12-03"]
    res = replay_tape_chronological(
        days,
        [cand],
        bars,
        CUSHION_REGIME_ENTRY_QUALITY_POLICY,
        ReplayConfig(slippage_bps_per_side=0.0),
    )
    assert list(res.daily_pnl.keys()) == days
    assert res.idle_days == 2
    assert res.mean_daily_pnl_usd == pytest.approx(res.total_pnl_usd / 3.0)

    ctrl = {"2026-12-01": 0.0, "2026-12-02": 10.0, "2026-12-03": -5.0}
    chall = {"2026-12-01": 0.0, "2026-12-02": 50.0, "2026-12-03": 15.0}
    b1 = bootstrap_daily_delta(chall, ctrl, days, n_draws=2_000, seed=123)
    b2 = bootstrap_daily_delta(chall, ctrl, days, n_draws=2_000, seed=123)
    assert b1 == b2
    assert b1["total_delta"] == pytest.approx(60.0)
    assert b1["prob_positive"] > 0.90


def test_load_tape_from_run_json_roundtrip(tmp_path: Path) -> None:
    sample = {"days": ["2026-12-01"], "signals": [], "bars": {}}
    raw = json.dumps(sample).encode("utf-8")
    expected_sha = hashlib.sha256(raw).hexdigest()
    b64 = base64.b64encode(gzip.compress(raw)).decode("ascii")
    mid = len(b64) // 2
    run_json = {"parameters": {"inputs": {"jevTape0": b64[:mid], "jevTape1": b64[mid:]}}}
    path = tmp_path / "run.json"
    path.write_text(json.dumps(run_json), encoding="utf-8")
    loaded, digest = load_tape_from_run_json(path)
    assert digest == expected_sha
    assert loaded == sample


def test_cli_generic_json_output_and_sha_check(tmp_path: Path) -> None:
    sample = {
        "days": ["2026-12-01"],
        "signals": [
            [
                "2026-12-01",
                45.1,
                "AAPL",
                1,
                "BASE_BREAKOUT",
                100.0,
                99.6,
                100.2,
                0.20,
                0.0,
                0.85,
                0.90,
                "UNKNOWN",
                2.0,
                0.0,
                "v44",
            ]
        ],
        "bars": {"2026-12-01_AAPL": {"46": _bar(100.0, 100.4, 99.9, 100.3, 50_000)}},
    }
    raw = json.dumps(sample).encode("utf-8")
    tape_sha = hashlib.sha256(raw).hexdigest()
    tape_path = tmp_path / "tape.json"
    tape_path.write_bytes(raw)
    out_path = tmp_path / "summary.json"

    rc = main(
        [
            "--input-json",
            str(tape_path),
            "--expected-sha256",
            tape_sha,
            "--policy",
            "cushion_regime",
            "--slippage-bps",
            "0.0",
            "--output-json",
            str(out_path),
        ]
    )
    assert rc == 0
    summary = json.loads(out_path.read_text(encoding="utf-8"))
    assert summary["tape_sha256"] == tape_sha
    assert summary["complete"] is True
    assert summary["trade_count"] == 1
    assert summary["total_pnl_usd"] > 0.0

    with pytest.raises(ValueError, match="SHA-256 mismatch"):
        main(["--input-json", str(tape_path), "--expected-sha256", "0" * 64])


def test_pending_entry_reservation_prevents_cross_timestamp_lookahead() -> None:
    aapl = _cand(t=45.1, sym="AAPL", stop_bps=40.0, tgt_bps=20.0)
    msft = _cand(t=45.2, sym="MSFT", stop_bps=40.0, tgt_bps=20.0)
    cfg = ReplayConfig(
        starting_equity_usd=100_000.0,
        slippage_bps_per_side=0.0,
        be_trigger_bps=0.0,
        max_gross_weight=0.50,
        max_position_weight=0.50,
        max_net_weight=1.00,
        risk_budget_bps=1_000.0,
        max_open_risk_bps=3_000.0,
        max_participation_rate=0.25,
    )
    # Whether AAPL minute-46 volume is 10,000 or 100, MSFT at 45.2 must NOT see AAPL's future fill size.
    for aapl_vol in (10_000, 100):
        bars = {
            "2026-12-01_AAPL": {
                "46": _bar(100.0, 100.1, 99.9, 100.05, aapl_vol),
                "91": _bar(100.0, 100.0, 100.0, 100.0, 10_000),
            },
            "2026-12-01_MSFT": {
                "46": _bar(100.0, 100.1, 99.9, 100.05, 10_000),
                "91": _bar(100.0, 100.0, 100.0, 100.0, 10_000),
            },
        }
        res = replay_tape_chronological(
            ["2026-12-01"],
            [aapl, msft],
            bars,
            CUSHION_REGIME_ENTRY_QUALITY_POLICY,
            cfg,
        )
        assert [t.symbol for t in res.trades] == ["AAPL"]
        assert res.skip_counts["NO_CAPACITY"] == 1


def test_zero_volume_exit_bar_rejected_before_protective_triggers() -> None:
    cand = _cand(t=45.1, sym="AAPL", stop_bps=40.0, tgt_bps=20.0)
    # Bar 47 has vol=0 even though its high crosses the 100.30 extended target.
    bars = {
        "2026-12-01_AAPL": {
            "46": _bar(100.0, 100.1, 99.9, 100.05, 50_000),
            "47": _bar(100.0, 100.6, 99.5, 100.4, 0),
        }
    }
    cfg_raise = ReplayConfig(slippage_bps_per_side=0.0, max_holding_minutes=1, be_trigger_bps=0.0)
    with pytest.raises(IncompleteExitCoverageError, match="ZERO_VOLUME_TIME_EXIT_BAR"):
        replay_tape_chronological(["2026-12-01"], [cand], bars, CUSHION_REGIME_ENTRY_QUALITY_POLICY, cfg_raise)

    cfg_mark = ReplayConfig(
        slippage_bps_per_side=0.0,
        max_holding_minutes=1,
        be_trigger_bps=0.0,
        incomplete_exit_policy="mark_incomplete",
    )
    res = replay_tape_chronological(["2026-12-01"], [cand], bars, CUSHION_REGIME_ENTRY_QUALITY_POLICY, cfg_mark)
    assert res.complete is False
    assert res.trade_count == 0
    assert len(res.incomplete_exits) == 1
    assert res.incomplete_exits[0].reason == "ZERO_VOLUME_TIME_EXIT_BAR"


def test_aggregate_risk_reserves_sizing_stop_distance() -> None:
    c1 = JevEntryCandidate(
        session_date="2026-12-01",
        minutes_after_open=45.1,
        symbol="AAPL",
        direction=1,
        setup="BASE_BREAKOUT",
        entry_proxy_usd=100.0,
        stop_usd=99.60,
        profit_target_usd=100.20,
        modeled_rr=0.20,
        composite=0.0,
        setup_noul=0.85,
        stop_noul=0.90,
        regime="UNKNOWN",
        spread_bps=2.0,
        displayed_bid_shares=0.0,
        protocol_version="v44",
    )
    c2 = JevEntryCandidate(
        session_date="2026-12-01",
        minutes_after_open=47.1,
        symbol="MSFT",
        direction=1,
        setup="BASE_BREAKOUT",
        entry_proxy_usd=100.0,
        stop_usd=99.60,
        profit_target_usd=100.20,
        modeled_rr=0.20,
        composite=0.0,
        setup_noul=0.85,
        stop_noul=0.90,
        regime="UNKNOWN",
        spread_bps=2.0,
        displayed_bid_shares=0.0,
        protocol_version="v44",
    )
    # AAPL fills favorably at 99.80 (eff_stop=0.20, plan_stop=0.40 -> sizing_stop=0.40).
    # With max_position_weight=0.50 -> 500 shares reserving $200 risk (NOT $100).
    # MSFT at 47.1 sees only $100 remaining risk budget -> 250 shares (total sizing-basis risk = $300).
    bars = {
        "2026-12-01_AAPL": {
            "46": _bar(99.80, 99.90, 99.75, 99.85, 50_000),
            "91": _bar(99.85, 99.90, 99.80, 99.85, 50_000),
        },
        "2026-12-01_MSFT": {
            "48": _bar(100.00, 100.10, 99.90, 100.05, 50_000),
            "93": _bar(100.05, 100.10, 99.95, 100.05, 50_000),
        },
    }
    cfg = ReplayConfig(
        starting_equity_usd=100_000.0,
        slippage_bps_per_side=0.0,
        be_trigger_bps=0.0,
        risk_budget_bps=30.0,
        max_open_risk_bps=30.0,
        max_position_weight=0.50,
    )
    res = replay_tape_chronological(["2026-12-01"], [c1, c2], bars, CUSHION_REGIME_ENTRY_QUALITY_POLICY, cfg)
    assert [(t.symbol, t.shares) for t in res.trades] == [("AAPL", 500), ("MSFT", 250)]
    assert res.trades[0].risk_usd == pytest.approx(200.0)
    assert res.trades[1].risk_usd == pytest.approx(100.0)
    assert sum(t.risk_usd for t in res.trades) == pytest.approx(300.0)


def test_decimal_boundary_admission_thresholds() -> None:
    boundary_cand = JevEntryCandidate(
        session_date="2026-12-01",
        minutes_after_open=45.1,
        symbol="AAPL",
        direction=1,
        setup="BASE_BREAKOUT",
        entry_proxy_usd=100.00,
        stop_usd=99.70,
        profit_target_usd=100.10,
        modeled_rr=0.10,
        composite=0.0,
        setup_noul=0.85,
        stop_noul=0.90,
        regime="UNKNOWN",
        spread_bps=2.0,
        displayed_bid_shares=0.0,
        protocol_version="v44",
    )
    dec_prim = evaluate_entry_quality(boundary_cand, CUSHION_REGIME_ENTRY_QUALITY_POLICY)
    assert dec_prim.admitted is True, dec_prim.rejection_reasons
    assert dec_prim.plan_target_bps == pytest.approx(10.0)
    assert dec_prim.plan_stop_bps == pytest.approx(30.0)

    dec_ctrl = evaluate_entry_quality(boundary_cand, V52_MORNING_CONTROL_POLICY)
    assert dec_ctrl.admitted is True, dec_ctrl.rejection_reasons


def test_scheduled_time_exit_executes_at_deadline_bar_open() -> None:
    cand = _cand(t=45.1, sym="AAPL", stop_bps=40.0, tgt_bps=20.0)
    # Bar 47 open is 100.0 (unchanged); its later high reaches 101.0 (above extended target 100.30).
    # With max_holding_minutes=1, deadline exit MUST occur at bar 47's open (100.0).
    bars = {
        "2026-12-01_AAPL": {
            "46": _bar(100.0, 100.1, 99.9, 100.05, 50_000),
            "47": _bar(100.0, 101.0, 99.9, 100.8, 50_000),
        }
    }
    res = replay_tape_chronological(
        ["2026-12-01"],
        [cand],
        bars,
        CUSHION_REGIME_ENTRY_QUALITY_POLICY,
        ReplayConfig(slippage_bps_per_side=0.0, max_holding_minutes=1, be_trigger_bps=0.0),
    )
    assert res.trade_count == 1
    assert res.trades[0].exit_reason == "TIME"
    assert res.trades[0].exit_minute == 47
    assert res.trades[0].exit_price == pytest.approx(100.0)


def test_pending_execution_clamped_to_reservation_risk() -> None:
    # Two $100 longs with $99.60 stops (plan_stop=$0.40) at 45.1 and 45.2 under a 30bp ($300) risk cap.
    # AAPL reserves 500 shares ($200 risk), MSFT reserves 250 shares ($100 risk).
    # At minute 46, AAPL opens adversely at $100.20 (sizing_stop=$0.60) -> clamped to floor(200 / 0.60) = 333 shares,
    # keeping combined simultaneous sizing-basis risk <= $300.
    c1 = JevEntryCandidate(
        session_date="2026-12-01",
        minutes_after_open=45.1,
        symbol="AAPL",
        direction=1,
        setup="BASE_BREAKOUT",
        entry_proxy_usd=100.0,
        stop_usd=99.60,
        profit_target_usd=100.50,
        modeled_rr=0.20,
        composite=0.0,
        setup_noul=0.85,
        stop_noul=0.90,
        regime="UNKNOWN",
        spread_bps=2.0,
        displayed_bid_shares=0.0,
        protocol_version="v44",
    )
    c2 = JevEntryCandidate(
        session_date="2026-12-01",
        minutes_after_open=45.2,
        symbol="MSFT",
        direction=1,
        setup="BASE_BREAKOUT",
        entry_proxy_usd=100.0,
        stop_usd=99.60,
        profit_target_usd=100.50,
        modeled_rr=0.20,
        composite=0.0,
        setup_noul=0.85,
        stop_noul=0.90,
        regime="UNKNOWN",
        spread_bps=2.0,
        displayed_bid_shares=0.0,
        protocol_version="v44",
    )
    bars = {
        "2026-12-01_AAPL": {
            "46": _bar(100.20, 100.30, 100.10, 100.25, 50_000),
            "91": _bar(100.25, 100.30, 100.20, 100.25, 50_000),
        },
        "2026-12-01_MSFT": {
            "46": _bar(100.00, 100.10, 99.90, 100.05, 50_000),
            "91": _bar(100.05, 100.10, 99.95, 100.05, 50_000),
        },
    }
    cfg = ReplayConfig(
        starting_equity_usd=100_000.0,
        slippage_bps_per_side=0.0,
        be_trigger_bps=0.0,
        risk_budget_bps=30.0,
        max_open_risk_bps=30.0,
        max_position_weight=0.50,
    )
    res = replay_tape_chronological(["2026-12-01"], [c1, c2], bars, CUSHION_REGIME_ENTRY_QUALITY_POLICY, cfg)
    assert [(t.symbol, t.shares) for t in res.trades] == [("AAPL", 333), ("MSFT", 250)]
    assert res.trades[0].risk_usd <= 200.0 + 1e-6
    assert sum(t.risk_usd for t in res.trades) <= 300.0 + 1e-6


def test_pending_entry_cancelled_when_settlement_triggers_halt() -> None:
    # AAPL decides at 45.1, enters & stops out at minute 46 (completes at 47.0), losing ~$200 > 10bp ($100) halt.
    # MSFT decides at 46.1 (before minute 46 completes) for entry at minute 47.
    # When MSFT's pending entry drains at EOD, settling AAPL triggers halted=True -> MSFT MUST be cancelled.
    c1 = _cand(t=45.1, sym="AAPL", stop_bps=40.0, tgt_bps=20.0)
    c2 = _cand(t=46.1, sym="MSFT", stop_bps=40.0, tgt_bps=20.0)
    bars = {
        "2026-12-01_AAPL": {
            "46": _bar(100.0, 100.1, 99.5, 99.6, 50_000),  # stops out at 99.60 -> loss $200
        },
        "2026-12-01_MSFT": {
            "47": _bar(100.0, 100.4, 99.9, 100.3, 50_000),
            "92": _bar(100.3, 100.4, 100.2, 100.3, 50_000),
        },
    }
    cfg = ReplayConfig(
        starting_equity_usd=100_000.0,
        slippage_bps_per_side=0.0,
        be_trigger_bps=0.0,
        hard_halt_drawdown_bps=10.0,
        risk_budget_bps=45.0,
        max_open_risk_bps=180.0,
        max_position_weight=0.50,
    )
    res = replay_tape_chronological(["2026-12-01"], [c1, c2], bars, CUSHION_REGIME_ENTRY_QUALITY_POLICY, cfg)
    assert [t.symbol for t in res.trades] == ["AAPL"]
    assert res.skip_counts["HALTED"] == 1


def test_pending_opposite_offset_not_credited_to_net_exposure() -> None:
    # With max_net_weight=0.5 ($50k), AAPL long (45.1) reserves $50k long.
    # MSFT short (45.2) is pending and has zero volume on bar 46.
    # NVDA long (45.3) must NOT credit MSFT's unfilled short reservation as net headroom.
    aapl_long = _cand(t=45.1, sym="AAPL", direction=1, stop_bps=40.0, tgt_bps=20.0)
    msft_short = _cand(t=45.2, sym="MSFT", direction=-1, stop_bps=40.0, tgt_bps=20.0, displayed_bid=10_000.0)
    nvda_long = _cand(t=45.3, sym="NVDA", direction=1, stop_bps=40.0, tgt_bps=20.0)
    bars = {
        "2026-12-01_AAPL": {
            "46": _bar(100.0, 100.1, 99.9, 100.05, 50_000),
            "91": _bar(100.0, 100.0, 100.0, 100.0, 50_000),
        },
        "2026-12-01_MSFT": {"46": _bar(100.0, 100.1, 99.9, 100.05, 0)},
        "2026-12-01_NVDA": {
            "46": _bar(100.0, 100.1, 99.9, 100.05, 50_000),
            "91": _bar(100.0, 100.0, 100.0, 100.0, 50_000),
        },
    }
    cfg = ReplayConfig(
        starting_equity_usd=100_000.0,
        slippage_bps_per_side=0.0,
        be_trigger_bps=0.0,
        max_net_weight=0.50,
        max_position_weight=0.50,
        max_gross_weight=1.50,
        risk_budget_bps=1_000.0,
        max_open_risk_bps=3_000.0,
    )
    res = replay_tape_chronological(
        ["2026-12-01"], [aapl_long, msft_short, nvda_long], bars, CUSHION_REGIME_ENTRY_QUALITY_POLICY, cfg
    )
    assert [t.symbol for t in res.trades] == ["AAPL"]
    assert res.skip_counts["ZERO_VOLUME_ENTRY_BAR"] == 1
    assert res.skip_counts["NO_CAPACITY"] == 1
