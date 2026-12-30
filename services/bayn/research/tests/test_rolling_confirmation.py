"""Purely synthetic causal, parity, cost-hurdle, breadth, and turnover tests for rolling_confirmation."""

from __future__ import annotations

import json
import math
from dataclasses import replace

import pytest

from bayn_research.jev.jev_metalabel_calibration import MinuteBar
from bayn_research.jev.joint_v59_replay import (
    ESTIMATED_JEV_COST_PER_SESSION_USD,
    REFERENCE_EQUITY_USD,
    ContenderSpec,
    JointRollingHookContext,
    builtin_contenders,
    replay_joint_1m,
)
from bayn_research.jev.rolling_confirmation import (
    PASSTHROUGH_PARITY_POLICY,
    PRESPECIFIED_VARIANTS,
    VAULT_SYMBOLS_WITH_BREADTH,
    RollingConfirmationObservation,
    RollingConfirmationPolicy,
    evaluate_variants_paired,
    extract_rolling_confirmation_observation,
    make_rolling_confirmation_hook,
    render_markdown_report,
    replay_rolling_confirmation_1m,
    run_study,
    score_rolling_continuation,
)
from bayn_research.jev.xenon_unseen_regime import XenonPlannedEnterOrder, XenonSessionData


def _bar(px: float, *, vwap: float | None = None, volume: float = 50_000.0) -> MinuteBar:
    return MinuteBar(
        open=px,
        high=px * 1.0005,
        low=px * 0.9995,
        close=px,
        vwap=px if vwap is None else vwap,
        volume=volume,
    )


def _make_synthetic_sessions(n_days: int = 32) -> list[XenonSessionData]:
    """Build synthetic 1m sessions (17 Xenon symbols + SPY) that trigger rolling P2_MID baskets."""
    sessions: list[XenonSessionData] = []
    for d_idx in range(n_days):
        month = 3 + (d_idx // 28)
        day = (d_idx % 28) + 1
        date = f"2026-{month:02d}-{day:02d}"
        bars_by_sym: dict[str, dict[int, MinuteBar]] = {}
        # Alternate flat warmup days and directional rolling-window days.
        is_trend_day = d_idx >= 12 and d_idx % 2 == 0
        trend_dir = 1.0 if (d_idx % 4 == 0) else -1.0
        for s_idx, sym in enumerate(VAULT_SYMBOLS_WITH_BREADTH):
            base = 100.0 + s_idx * 5.0 + d_idx * 0.2
            bmap: dict[int, MinuteBar] = {}
            for m in range(390):
                if is_trend_day:
                    # Smooth trend starting after minute 15 -> strong 30m return at m=45, 60, 75...
                    if m < 15:
                        px = base
                    else:
                        step = (m - 15) * 0.0003 * trend_dir
                        # Tiny alternating noise to keep ER high (~0.6-0.9) and realistic path
                        px = base * (1.0 + step)
                else:
                    drift = 0.00015 * m if d_idx % 2 == 0 else -0.00012 * m
                    px = base * (1.0 + drift + 0.0004 * (1 if m % 3 == 0 else -1))
                bmap[m] = _bar(px)
            bars_by_sym[sym] = bmap
        sessions.append(XenonSessionData(date=date, total_minutes=390, bars_by_sym=bars_by_sym))
    return sessions


def _base_obs(**overrides: object) -> RollingConfirmationObservation:
    defaults: dict[str, object] = {
        "session_date": "2026-04-01",
        "decision_minute": 60,
        "origin_minute": 60,
        "symbol": "QQQ",
        "side": "LONG",
        "base_half_spread_bps": 0.4,
        "completed_p2_baskets": 0,
        "admitted_p2_legs": 0,
        "admitted_p2_entry_notional_usd": 0.0,
        "planned_leg_notional_usd": 30_000.0,
        "orig_rq_bps": 60.0,
        "curr_rq_bps": 60.0,
        "cum_rq_from_origin_lb_bps": 60.0,
        "benchmark_atr10_bps": 120.0,
        "spy_30m_bps": 25.0,
        "iwm_30m_bps": 20.0,
        "qqq_er_30m": 0.65,
        "symbol_30m_bps": 55.0,
        "qqq_close_vs_vwap_bps": 18.0,
        "grace_adverse_drift_bps": 0.0,
    }
    defaults.update(overrides)
    return RollingConfirmationObservation(**defaults)  # type: ignore[arg-type]


def test_passthrough_and_retire_exact_parity_with_joint_replay() -> None:
    sessions = _make_synthetic_sessions(30)
    scored = frozenset(s.date for s in sessions[10:])

    # Passthrough must match B0_V59_LIVE trade-for-trade, daily P&L, and binding counts.
    b0 = replay_joint_1m(
        sessions,
        ContenderSpec(id="B0_V59_LIVE", description="b0", rolling_gate="current"),
        panel_name="SYNTH",
        scored_dates=scored,
    )
    pt = replay_rolling_confirmation_1m(
        sessions,
        PASSTHROUGH_PARITY_POLICY,
        panel_name="SYNTH",
        scored_dates=scored,
    )
    assert len(b0.trades) > 0
    assert any(t.sleeve == "P2_ROLLING" for t in b0.trades)
    assert pt.trades == b0.trades
    assert pt.daily_gross == b0.daily_gross
    assert pt.daily_fees == b0.daily_fees
    assert pt.daily_turnover == b0.daily_turnover
    assert pt.binding_counts == b0.binding_counts

    # Retire (max_p2_baskets=0) must match L1_RETIRE_P2 identically.
    ret_ref = replay_joint_1m(
        sessions,
        ContenderSpec(id="L1_RETIRE_P2", description="retire", rolling_gate="retire_off"),
        panel_name="SYNTH",
        scored_dates=scored,
    )
    ret_pol = RollingConfirmationPolicy(
        variant_id="RETIRE",
        description="retire",
        max_p2_baskets=0,
    )
    ret_cf = replay_rolling_confirmation_1m(
        sessions,
        ret_pol,
        panel_name="SYNTH",
        scored_dates=scored,
    )
    assert ret_cf.trades == ret_ref.trades
    assert ret_cf.daily_gross == ret_ref.daily_gross
    assert ret_cf.daily_fees == ret_ref.daily_fees
    assert ret_cf.daily_turnover == ret_ref.daily_turnover
    assert ret_cf.binding_counts == ret_ref.binding_counts


def test_strict_causality_no_future_leakage() -> None:
    sessions = _make_synthetic_sessions(28)
    m_cut = 75
    last = sessions[-1]
    perturbed_bars: dict[str, dict[int, MinuteBar]] = {}
    for sym, bmap in last.bars_by_sym.items():
        nb: dict[int, MinuteBar] = {}
        for m, b in bmap.items():
            if m > m_cut:
                nb[m] = MinuteBar(
                    open=b.open * 1.8,
                    high=b.high * 1.9,
                    low=b.low * 1.7,
                    close=b.close * 1.8,
                    vwap=b.vwap * 1.8,
                    volume=b.volume * 3.0,
                )
            else:
                nb[m] = b
        perturbed_bars[sym] = nb
    last_pert = XenonSessionData(date=last.date, total_minutes=last.total_minutes, bars_by_sym=perturbed_bars)
    pert_sessions = [*sessions[:-1], last_pert]

    # Feature extraction and scoring at decision_minute <= m_cut must be identical.
    obs_base = extract_rolling_confirmation_observation(
        last,
        decision_minute=61,
        origin_minute=60,
        symbol="NVDA",
        side="LONG",
        base_half_spread_bps=0.85,
        completed_p2_baskets=0,
        admitted_p2_legs=0,
        admitted_p2_entry_notional_usd=0.0,
        planned_leg_notional_usd=30_000.0,
        benchmark_atr10_bps=120.0,
    )
    obs_pert = extract_rolling_confirmation_observation(
        last_pert,
        decision_minute=61,
        origin_minute=60,
        symbol="NVDA",
        side="LONG",
        base_half_spread_bps=0.85,
        completed_p2_baskets=0,
        admitted_p2_legs=0,
        admitted_p2_entry_notional_usd=0.0,
        planned_leg_notional_usd=30_000.0,
        benchmark_atr10_bps=120.0,
    )
    assert obs_base == obs_pert

    for pol in PRESPECIFIED_VARIANTS:
        assert score_rolling_continuation(obs_base, pol) == score_rolling_continuation(obs_pert, pol)
        r_base = replay_rolling_confirmation_1m(sessions, pol, panel_name="CAUSAL")
        r_pert = replay_rolling_confirmation_1m(pert_sessions, pol, panel_name="CAUSAL")
        b_early = sorted(
            (t.symbol, t.side, t.entry_minute, t.entry_price, t.shares)
            for t in r_base.trades
            if t.session_date == last.date and t.entry_minute <= m_cut
        )
        p_early = sorted(
            (t.symbol, t.side, t.entry_minute, t.entry_price, t.shares)
            for t in r_pert.trades
            if t.session_date == last.date and t.entry_minute <= m_cut
        )
        assert b_early == p_early


def test_grace_sign_persistence_and_anti_chase() -> None:
    pol = RollingConfirmationPolicy(
        variant_id="GRACE_TEST",
        description="grace test",
        require_grace_sign_match=True,
        min_grace_persistence_ratio=0.60,
        max_grace_adverse_drift_bps=25.0,
    )

    # Origin minute (m == origin_m) passes cleanly.
    d_orig = score_rolling_continuation(_base_obs(decision_minute=60, origin_minute=60), pol)
    assert d_orig.admitted is True
    assert d_orig.is_grace is False
    assert d_orig.grace_persistence_ratio == pytest.approx(1.0)

    # Grace m+1 with 80% persistence passes.
    d_pass = score_rolling_continuation(
        _base_obs(
            decision_minute=61,
            origin_minute=60,
            orig_rq_bps=60.0,
            curr_rq_bps=48.0,
            cum_rq_from_origin_lb_bps=50.0,
            grace_adverse_drift_bps=5.0,
        ),
        pol,
    )
    assert d_pass.admitted is True
    assert d_pass.is_grace is True
    assert d_pass.grace_persistence_ratio == pytest.approx(0.80)

    # Grace m+1 with 40% persistence rejects GRACE_PERSISTENCE_DECAY.
    d_decay = score_rolling_continuation(
        _base_obs(
            decision_minute=61,
            origin_minute=60,
            orig_rq_bps=60.0,
            curr_rq_bps=24.0,
            cum_rq_from_origin_lb_bps=30.0,
            grace_adverse_drift_bps=5.0,
        ),
        pol,
    )
    assert d_decay.admitted is False
    assert d_decay.rejection_reason == "GRACE_PERSISTENCE_DECAY"

    # Grace benchmark sign flip rejects GRACE_SIGN_REVERSAL.
    d_flip = score_rolling_continuation(
        _base_obs(
            decision_minute=61,
            origin_minute=60,
            orig_rq_bps=60.0,
            curr_rq_bps=-10.0,
            cum_rq_from_origin_lb_bps=10.0,
            grace_adverse_drift_bps=2.0,
        ),
        pol,
    )
    assert d_flip.admitted is False
    assert d_flip.rejection_reason == "GRACE_SIGN_REVERSAL"

    # Grace cumulative-from-origin-lookback sign flip rejects GRACE_SIGN_REVERSAL.
    d_cum_flip = score_rolling_continuation(
        _base_obs(
            decision_minute=61,
            origin_minute=60,
            orig_rq_bps=60.0,
            curr_rq_bps=45.0,
            cum_rq_from_origin_lb_bps=-5.0,
            grace_adverse_drift_bps=2.0,
        ),
        pol,
    )
    assert d_cum_flip.admitted is False
    assert d_cum_flip.rejection_reason == "GRACE_SIGN_REVERSAL"

    # Anti-chase > 25bp rejects GRACE_ANTI_CHASE.
    d_chase = score_rolling_continuation(
        _base_obs(
            decision_minute=61,
            origin_minute=60,
            grace_adverse_drift_bps=26.0,
        ),
        pol,
    )
    assert d_chase.admitted is False
    assert d_chase.rejection_reason == "GRACE_ANTI_CHASE"

    # Invalid grace windows reject INVALID_GRACE_WINDOW.
    assert (
        score_rolling_continuation(_base_obs(decision_minute=63, origin_minute=60), pol).rejection_reason
        == "INVALID_GRACE_WINDOW"
    )
    assert (
        score_rolling_continuation(_base_obs(decision_minute=59, origin_minute=60), pol).rejection_reason
        == "INVALID_GRACE_WINDOW"
    )


def test_cost_aware_hurdle_spread_and_slippage_sensitivity() -> None:
    pol = RollingConfirmationPolicy(
        variant_id="COST_TEST",
        description="cost test",
        assumed_slippage_bps_per_side=3.0,
        breadth_bonus_bps=0.0,
        continuation_capture_coeff=0.25,
        min_net_score_bps=0.0,
    )
    # Tight-spread symbol (QQQ, 0.4bp half-spread): hurdle = 2*(0.4+3)+0.35 = 7.15bp
    # Expected edge at rq=40bp, er=0.5 -> path_mult=0.75 -> 0.25*40*0.75 = 7.5bp > 7.15bp
    d_tight = score_rolling_continuation(
        _base_obs(symbol="QQQ", base_half_spread_bps=0.4, orig_rq_bps=40.0, curr_rq_bps=40.0, qqq_er_30m=0.5),
        pol,
    )
    # Wide-spread symbol (COHR, 2.5bp half-spread): hurdle = 2*(2.5+3)+0.35 = 11.35bp > 7.5bp
    d_wide = score_rolling_continuation(
        _base_obs(symbol="COHR", base_half_spread_bps=2.5, orig_rq_bps=40.0, curr_rq_bps=40.0, qqq_er_30m=0.5),
        pol,
    )
    assert d_tight.admitted is True
    assert d_wide.admitted is False
    assert d_wide.rejection_reason == "BELOW_COST_HURDLE"

    # Net score decreases monotonically across 2, 3, 5 bp/side slippage sensitivities.
    scores = [
        score_rolling_continuation(
            _base_obs(symbol="NVDA", base_half_spread_bps=0.85, orig_rq_bps=60.0, curr_rq_bps=60.0),
            RollingConfirmationPolicy(variant_id=f"S{bps}", description="s", assumed_slippage_bps_per_side=bps),
        ).net_score_bps
        for bps in (2.0, 3.0, 5.0)
    ]
    assert scores[0] > scores[1] > scores[2]


def test_breadth_path_efficiency_vwap_and_symbol_alignment() -> None:
    # spy_only
    p_spy = RollingConfirmationPolicy(variant_id="SPY", description="spy", breadth_mode="spy_only", min_breadth_bps=5.0)
    assert score_rolling_continuation(_base_obs(spy_30m_bps=10.0, iwm_30m_bps=-20.0), p_spy).admitted is True
    assert (
        score_rolling_continuation(_base_obs(spy_30m_bps=2.0, iwm_30m_bps=30.0), p_spy).rejection_reason
        == "BREADTH_UNCONFIRMED"
    )
    assert (
        score_rolling_continuation(_base_obs(spy_30m_bps=None, iwm_30m_bps=30.0), p_spy).rejection_reason
        == "MISSING_BREADTH_BAR"
    )

    # spy_or_iwm
    p_or = RollingConfirmationPolicy(variant_id="OR", description="or", breadth_mode="spy_or_iwm", min_breadth_bps=5.0)
    assert score_rolling_continuation(_base_obs(spy_30m_bps=-5.0, iwm_30m_bps=12.0), p_or).admitted is True
    assert (
        score_rolling_continuation(_base_obs(spy_30m_bps=1.0, iwm_30m_bps=2.0), p_or).rejection_reason
        == "BREADTH_UNCONFIRMED"
    )
    assert (
        score_rolling_continuation(_base_obs(spy_30m_bps=None, iwm_30m_bps=None), p_or).rejection_reason
        == "MISSING_BREADTH_BAR"
    )

    # spy_and_iwm
    p_and = RollingConfirmationPolicy(
        variant_id="AND", description="and", breadth_mode="spy_and_iwm", min_breadth_bps=5.0
    )
    assert score_rolling_continuation(_base_obs(spy_30m_bps=8.0, iwm_30m_bps=6.0), p_and).admitted is True
    assert (
        score_rolling_continuation(_base_obs(spy_30m_bps=8.0, iwm_30m_bps=2.0), p_and).rejection_reason
        == "BREADTH_UNCONFIRMED"
    )
    assert (
        score_rolling_continuation(_base_obs(spy_30m_bps=8.0, iwm_30m_bps=None), p_and).rejection_reason
        == "MISSING_BREADTH_BAR"
    )

    # Path efficiency (smooth vs choppy)
    p_er = RollingConfirmationPolicy(variant_id="ER", description="er", min_qqq_er_30m=0.30)
    assert score_rolling_continuation(_base_obs(qqq_er_30m=0.50), p_er).admitted is True
    assert score_rolling_continuation(_base_obs(qqq_er_30m=0.15), p_er).rejection_reason == "CHOPPY_BENCHMARK_PATH"
    assert score_rolling_continuation(_base_obs(qqq_er_30m=None), p_er).rejection_reason == "MISSING_PATH_EFFICIENCY"

    # Symbol 30m alignment
    p_sym = RollingConfirmationPolicy(
        variant_id="SYM", description="sym", require_symbol_alignment=True, min_symbol_30m_bps=5.0
    )
    assert score_rolling_continuation(_base_obs(symbol_30m_bps=12.0), p_sym).admitted is True
    assert score_rolling_continuation(_base_obs(symbol_30m_bps=-3.0), p_sym).rejection_reason == "SYMBOL_DIVERGENCE"

    # QQQ session VWAP alignment
    p_vwap = RollingConfirmationPolicy(variant_id="VWAP", description="vwap", require_qqq_vwap_alignment=True)
    assert score_rolling_continuation(_base_obs(qqq_close_vs_vwap_bps=10.0), p_vwap).admitted is True
    assert (
        score_rolling_continuation(_base_obs(qqq_close_vs_vwap_bps=-2.0), p_vwap).rejection_reason
        == "BELOW_SESSION_VWAP"
    )


def test_turnover_cap_and_existing_risk_controls() -> None:
    sessions = _make_synthetic_sessions(30)
    scored = frozenset(s.date for s in sessions[12:])

    b0 = replay_joint_1m(
        sessions,
        ContenderSpec(id="B0_V59_LIVE", description="b0", rolling_gate="current"),
        panel_name="SYNTH",
        scored_dates=scored,
    )
    cap_usd = 45_000.0
    capped_pol = RollingConfirmationPolicy(
        variant_id="TIGHT_CAP",
        description="tight cap",
        max_p2_baskets=1,
        max_p2_legs_per_session=2,
        max_rolling_entry_notional_usd=cap_usd,
        max_signal_minute=240,
        min_abs_rq_bps=20.0,
        min_vol_ratio=0.1,
        min_grace_persistence_ratio=0.5,
    )
    rc = replay_rolling_confirmation_1m(sessions, capped_pol, panel_name="SYNTH", scored_dates=scored)

    # Verify per-session rolling entry notional, leg count, and existing risk envelopes.
    by_day_legs: dict[str, int] = {}
    by_day_notional: dict[str, float] = {}
    for t in rc.trades:
        if t.sleeve == "P2_ROLLING":
            by_day_legs[t.session_date] = by_day_legs.get(t.session_date, 0) + 1
            by_day_notional[t.session_date] = by_day_notional.get(t.session_date, 0.0) + t.notional_usd
    assert by_day_legs, "Expected at least one admitted P2_ROLLING trade"
    assert max(by_day_legs.values()) == 2
    for d, cnt in by_day_legs.items():
        assert cnt <= 2
        assert by_day_notional[d] <= cap_usd + 1e-6
    assert max(rc.daily_peak_gross_util.values()) <= 2.50 + 1e-6
    assert max(rc.daily_peak_bp_util.values()) <= 4.0 + 1e-6
    assert max(rc.daily_peak_risk_util.values()) <= 375.0 + 1e-6

    b0_roll_turn = sum(t.turnover_usd for t in b0.trades if t.sleeve == "P2_ROLLING")
    rc_roll_turn = sum(t.turnover_usd for t in rc.trades if t.sleeve == "P2_ROLLING")
    assert rc_roll_turn <= b0_roll_turn


def test_one_basket_keeps_grace_legs_and_excludes_later_origins() -> None:
    sessions = _make_synthetic_sessions(15)
    policy = replace(PRESPECIFIED_VARIANTS[0], min_vol_ratio=0.1, max_rolling_entry_notional_usd=None)
    for session in (sessions[12], sessions[14]):
        rc = replay_rolling_confirmation_1m(
            sessions, policy, panel_name="SYNTH", scored_dates=frozenset([session.date])
        )
        legs = [t for t in rc.trades if t.sleeve == "P2_ROLLING"]
        assert [t.entry_minute for t in legs] == [136, 137, 138]
        assert len({t.symbol for t in legs}) == 3
        assert rc.binding_counts["rolling_confirm_P2_SESSION_CAP_REACHED"] > 0


def test_short_entry_caps_share_count_before_favorable_execution() -> None:
    sessions = _make_synthetic_sessions(15)
    policy = replace(PRESPECIFIED_VARIANTS[0], min_vol_ratio=0.1, max_rolling_entry_notional_usd=19_877.0)
    rc = replay_rolling_confirmation_1m(
        sessions, policy, panel_name="SYNTH", scored_dates=frozenset([sessions[14].date])
    )
    legs = [t for t in rc.trades if t.sleeve == "P2_ROLLING"]
    assert len(legs) == 1
    assert legs[0].side == "SHORT"
    assert 0 < legs[0].notional_usd <= 19_877.0
    assert rc.binding_counts["clamped_rolling_turnover_cap"] == 1


def test_no_complete_sessions_withhold_economics() -> None:
    panel = evaluate_variants_paired(_make_synthetic_sessions(12), panel_name="EMPTY", scored_dates=frozenset())
    for summary in panel["summaries"].values():
        assert summary["completeSessions"] == 0
        assert summary["costGrid"] is None
        assert summary["maxDrawdownUsdAt3bp"] is None
        assert summary["rollingTurnoverRatioVsB0"] is None
    text = render_markdown_report({"schemaVersion": "test", "referenceEquityUsd": 100, "panels": {"EMPTY": panel}})
    assert "No complete sessions" in text
    assert "+0.00" not in text


def test_rejects_ambiguous_panels_and_control_overrides() -> None:
    for panels in ([], ["UNKNOWN"], ["CHRON_SIP_1M_2026"] * 2):
        with pytest.raises(ValueError, match="panels"):
            run_study(panels=panels)
    first = PRESPECIFIED_VARIANTS[0]
    for variants in ((first, first), (replace(first, variant_id="B0_V59_LIVE"),)):
        with pytest.raises(ValueError, match="variant"):
            evaluate_variants_paired([], panel_name="TEST", variants=variants)


def test_joint_replay_preserves_every_builtin_control() -> None:
    hook = make_rolling_confirmation_hook(PRESPECIFIED_VARIANTS[0])
    for control in builtin_contenders():
        with pytest.raises(ValueError, match="separate contender id"):
            replay_joint_1m([], control, panel_name="TEST", rolling_confirmation=hook)


def test_paired_evaluation_determinism_and_cost_sensitivities() -> None:
    sessions = _make_synthetic_sessions(30)
    scored = frozenset(s.date for s in sessions[10:])

    out1 = evaluate_variants_paired(sessions, panel_name="SYNTH", scored_dates=scored)
    out2 = evaluate_variants_paired(sessions, panel_name="SYNTH", scored_dates=scored)
    assert json.dumps(out1, sort_keys=True) == json.dumps(out2, sort_keys=True)
    assert out1["sensitivityCostBps"] == [2.0, 3.0, 5.0]
    assert math.isclose(out1["jevCostPerSessionUsd"], ESTIMATED_JEV_COST_PER_SESSION_USD)

    summaries = out1["summaries"]
    assert "B0_V59_LIVE" in summaries
    assert "L1_RETIRE_P2" in summaries
    assert "L1_STRONG_P2" in summaries
    for pol in PRESPECIFIED_VARIANTS:
        s = summaries[pol.variant_id]
        cg = s["costGrid"]
        # Exact monotonic cost sensitivity identity: Net@2 >= Net@3 >= Net@5.
        assert cg["2"]["totalUsd"] >= cg["3"]["totalUsd"] >= cg["5"]["totalUsd"]
        for bps_key in ("2", "3", "5"):
            sd = s["sensitivityCostDeltas"][bps_key]
            assert sd["vsB0"] is not None and "pHolm" in sd["vsB0"]
            assert sd["vsRetireP2"] is not None and "pHolm" in sd["vsRetireP2"]
            assert sd["vsB0"]["pairedDays"] == sd["vsRetireP2"]["pairedDays"]


def test_minimal_joint_hook_interface() -> None:
    sessions = _make_synthetic_sessions(20)
    # Pick a directional trend session where QQQ rallies smoothly after minute 15.
    sess = next(s for s in sessions[12:] if s.bars_by_sym["QQQ"][60].close > s.bars_by_sym["QQQ"][30].close)
    pol = PRESPECIFIED_VARIANTS[0]
    hook = make_rolling_confirmation_hook(pol)

    win_dec = hook.evaluate(
        JointRollingHookContext(
            session=sess,
            decision_minute=60,
            origin_minute=60,
            order=None,
            completed_p2_baskets=0,
            admitted_p2_legs=0,
            admitted_p2_entry_notional_usd=0.0,
            benchmark_atr10_bps=120.0,
        )
    )
    assert win_dec.admitted is True

    order = XenonPlannedEnterOrder(
        symbol="QQQ",
        side="LONG",
        notional_usd=30_000.0,
        stop_price=sess.bars_by_sym["QQQ"][60].close * 0.985,
        max_hold_minutes=149,
        tag="P2_MID_ETF",
    )
    leg_dec = hook.evaluate(
        JointRollingHookContext(
            session=sess,
            decision_minute=61,
            origin_minute=60,
            order=order,
            completed_p2_baskets=0,
            admitted_p2_legs=0,
            admitted_p2_entry_notional_usd=0.0,
            benchmark_atr10_bps=120.0,
        )
    )
    assert leg_dec.is_grace is True
    assert leg_dec.admitted is True

    # Exceeding turnover cap via override blocks cleanly.
    cap_dec = hook.evaluate(
        JointRollingHookContext(
            session=sess,
            decision_minute=61,
            origin_minute=60,
            order=order,
            completed_p2_baskets=0,
            admitted_p2_legs=1,
            admitted_p2_entry_notional_usd=REFERENCE_EQUITY_USD,
            benchmark_atr10_bps=120.0,
            planned_leg_notional_override_usd=5_000.0,
        )
    )
    assert cap_dec.admitted is False
    assert cap_dec.rejection_reason == "P2_TURNOVER_CAP_REACHED"
