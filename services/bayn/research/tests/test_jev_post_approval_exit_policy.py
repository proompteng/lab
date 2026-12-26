"""Pure-synthetic unit and regression tests for post-approval Jev exit governance."""

from __future__ import annotations

import math

import pytest

from bayn_research.jev.jev_metalabel_calibration import JevProposalRecord, MinuteBar
from bayn_research.jev.post_approval_exit_policy import (
    DEFAULT_FIXED_CAPITAL_USD,
    V6_1_8X,
    V7_2_5X_CAPPED,
    ApprovalEvent5s,
    PortfolioRiskEnvelope,
    PostApprovalExitPolicy,
    Quote5s,
    Trade5s,
    evaluate_post_approval_exit_plan,
    replay_1m_post_approval_portfolio,
    replay_5s_post_approval_portfolio,
    run_walk_forward_ceiling_selection,
    simulate_5s_exit,
    verify_5s_causality_perturbation,
)

OPEN_MS = 1_763_994_600_000  # 2026-11-24T14:30:00Z
FLATTEN_MS = OPEN_MS + 385 * 60_000


def _prop(
    *,
    proposal_id: str = "p1",
    session_date: str = "2026-11-24",
    decision_minute: float = 10.0,
    symbol: str = "NVDA",
    direction: int = 1,
    setup: str = "SUPPORT_RECOVERY",
    entry_proxy: float = 100.0,
    stop_price: float = 99.5,
    target_price: float = 100.5,
    setup_noul: float = 0.75,
    stop_noul: float = 0.75,
    spread_bps: float = 2.0,
    prior_bar_volume: float = 50_000.0,
) -> JevProposalRecord:
    stop_bps = abs(entry_proxy - stop_price) / entry_proxy * 10_000.0
    target_bps = abs(target_price - entry_proxy) / entry_proxy * 10_000.0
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
        raw_rr=target_bps / stop_bps,
        spread_bps=spread_bps,
        setup_noul=setup_noul,
        stop_noul=stop_noul,
        target_obstructed_noul=0.30,
        p_min2=min(setup_noul, stop_noul),
        prior_bar_volume=prior_bar_volume,
        dir_gap_bps=0.0,
        qqq_align_bps=0.0,
        pm_align_bps=0.0,
        pm_range_bps=0.0,
        pm_volume=0.0,
        pm_break=None,
        passes_v53_structural=True,
        joint_confirm_sum=setup_noul + stop_noul,
        stop_above_half=stop_noul > 0.50,
    )


def _ev(
    proposal: JevProposalRecord,
    request_id: str,
    comp_offset_ms: int,
) -> ApprovalEvent5s:
    return ApprovalEvent5s(
        proposal=proposal,
        request_id=request_id,
        comp_ms=OPEN_MS + comp_offset_ms,
        session_open_ms=OPEN_MS,
        flatten_ms=FLATTEN_MS,
        flatten_minute=385,
    )


def _q(ts_ms: int, bid: float, ask: float, *, bid_sz: int = 10_000, ask_sz: int = 10_000) -> Quote5s:
    mid = 0.5 * (bid + ask)
    spread_bps = (ask - bid) / mid * 10_000.0 if mid > 0.0 else 0.0
    return Quote5s(ts_ms=ts_ms, bid=bid, ask=ask, bid_sz=bid_sz, ask_sz=ask_sz, spread_bps=spread_bps)


def _t(ts_ms: int, open_px: float, high_px: float, low_px: float, close_px: float, vol: int = 5_000) -> Trade5s:
    return Trade5s(ts_ms=ts_ms, open=open_px, high=high_px, low=low_px, close=close_px, volume=vol)


def test_policy_validation_and_deterministic_hash() -> None:
    p1 = PostApprovalExitPolicy(mode="early_inflection_runner", early_setup_noul_ceiling=0.80)
    p2 = PostApprovalExitPolicy(mode="early_inflection_runner", early_setup_noul_ceiling=0.80)
    p3 = PostApprovalExitPolicy(mode="jev_patience_dual", early_setup_noul_ceiling=0.80)
    assert p1.policy_hash() == p2.policy_hash()
    assert p1.policy_hash() != p3.policy_hash()

    with pytest.raises(ValueError, match="early_setup_noul_ceiling"):
        PostApprovalExitPolicy(early_setup_noul_ceiling=0.70)
    with pytest.raises(ValueError, match="early_setup_noul_ceiling"):
        PostApprovalExitPolicy(early_setup_noul_ceiling=1.05)
    with pytest.raises(ValueError, match="fixed_target_multiplier"):
        PostApprovalExitPolicy(fixed_target_multiplier=0.0)
    with pytest.raises(ValueError, match="fixed_max_holding_minutes"):
        PostApprovalExitPolicy(fixed_max_holding_minutes=0)
    with pytest.raises(ValueError, match="extended_stall_minutes"):
        PostApprovalExitPolicy(extended_stall_minutes=0)
    with pytest.raises(ValueError, match="max_entry_spread_bps"):
        PostApprovalExitPolicy(max_entry_spread_bps=-1.0)
    with pytest.raises(ValueError, match="Unsupported mode"):
        PostApprovalExitPolicy(mode="bad_mode")  # type: ignore[arg-type]


def test_evaluate_plan_fails_closed_on_invalid_or_unconfirmed() -> None:
    pol = PostApprovalExitPolicy(mode="early_inflection_runner", early_setup_noul_ceiling=0.80)
    assert evaluate_post_approval_exit_plan(float("nan"), 0.80, pol).rejection_reason == "NON_FINITE_JUDGMENT"
    assert evaluate_post_approval_exit_plan(1.2, 0.80, pol).rejection_reason == "OUT_OF_RANGE_JUDGMENT"
    assert evaluate_post_approval_exit_plan(0.69, 0.80, pol).rejection_reason == "V53_CONFIRMATION_FAILED"
    assert evaluate_post_approval_exit_plan(0.95, 0.50, pol).rejection_reason == "V53_CONFIRMATION_FAILED"
    assert evaluate_post_approval_exit_plan(0.72, 0.65, pol).rejection_reason == "V53_CONFIRMATION_FAILED"

    early = evaluate_post_approval_exit_plan(0.75, 0.72, pol)
    assert early.admitted and early.regime_tag == "EARLY_RUNNER" and early.target_multiplier is None
    late = evaluate_post_approval_exit_plan(0.85, 0.72, pol)
    assert not late.admitted and late.rejection_reason == "EXTENDED_SETUP_NOUL"


def test_economic_regression_early_runner_and_dual_beat_fixed_opp_and_inverted() -> None:
    """Early inflection (sn=0.75) dips briefly then trends cleanly; extended entry (sn=0.90) stalls and crashes."""
    d = "2026-11-24"
    # Wide 300bp stops so BOTH LONG positions fit concurrently inside $93,005.28 cash & 375bp open risk.
    p_early = _prop(
        proposal_id="early1",
        symbol="NVDA",
        direction=1,
        entry_proxy=100.0,
        stop_price=97.0,
        target_price=101.0,
        setup_noul=0.75,
        stop_noul=0.75,
    )
    ev_early = _ev(p_early, "req_early", 10 * 60_000)

    p_late = _prop(
        proposal_id="late1",
        symbol="AAPL",
        direction=1,
        entry_proxy=100.0,
        stop_price=97.0,
        target_price=101.0,
        setup_noul=0.90,
        stop_noul=0.75,
    )
    ev_late = _ev(p_late, "req_late", 12 * 60_000)

    nvda_q = [
        _q(OPEN_MS + 10 * 60_000 + 5_000, 99.99, 100.01),
        _q(OPEN_MS + 20 * 60_000, 101.55, 101.57),
        _q(OPEN_MS + 25 * 60_000 + 5_000, 99.89, 99.91),
        _q(FLATTEN_MS, 105.99, 106.01),
    ]
    nvda_t = [
        _t(OPEN_MS + 20 * 60_000, 101.56, 101.60, 101.50, 101.56),  # hits 1.5x tgt (101.50) & opp Jev exit
        _t(OPEN_MS + 25 * 60_000 + 5_000, 99.90, 99.92, 99.88, 99.90),  # mild dip (<0bp at +15m)
        _t(FLATTEN_MS, 106.00, 106.05, 105.95, 106.00),  # runs to +600bp
    ]
    aapl_q = [
        _q(OPEN_MS + 12 * 60_000 + 5_000, 99.99, 100.01),
        _q(OPEN_MS + 27 * 60_000 + 5_000, 99.89, 99.91),
        _q(OPEN_MS + 37 * 60_000, 96.99, 97.01),
    ]
    aapl_t = [
        _t(OPEN_MS + 27 * 60_000 + 5_000, 99.90, 99.92, 99.88, 99.90),  # stalled (<0bp progress at +15m)
        _t(OPEN_MS + 37 * 60_000, 97.00, 97.02, 96.98, 97.00),  # crashes to stop
    ]

    quotes = {("NVDA", d): nvda_q, ("AAPL", d): aapl_q}
    q_ts = {k: [x.ts_ms for x in v] for k, v in quotes.items()}
    trades = {("NVDA", d): nvda_t, ("AAPL", d): aapl_t}
    t_ts = {k: [x.ts_ms for x in v] for k, v in trades.items()}
    opp = {(d, "NVDA", -1): [OPEN_MS + 20 * 60_000]}
    events = {d: [ev_early, ev_late]}

    def _run(pol: PostApprovalExitPolicy) -> float:
        return replay_5s_post_approval_portfolio(
            [d], events, quotes, q_ts, trades, t_ts, opp, pol, V7_2_5X_CAPPED, extra_slip_bps=0.0
        ).mean_daily_pnl_usd

    fix15 = _run(PostApprovalExitPolicy(mode="fixed", fixed_target_multiplier=1.5, fixed_max_holding_minutes=385))
    opp_exit = _run(PostApprovalExitPolicy(mode="opp_jev_exit"))
    early_run = _run(PostApprovalExitPolicy(mode="early_inflection_runner", early_setup_noul_ceiling=0.80))
    inv_late = _run(PostApprovalExitPolicy(mode="inverted_late_runner", early_setup_noul_ceiling=0.80))
    dual = _run(PostApprovalExitPolicy(mode="jev_patience_dual", early_stall_minutes=None, extended_stall_minutes=15))
    inv_dual = _run(
        PostApprovalExitPolicy(mode="inverted_patience_dual", early_stall_minutes=None, extended_stall_minutes=15)
    )

    assert early_run > fix15
    assert early_run > opp_exit
    assert inv_late < 0.0
    assert early_run > inv_late
    assert dual > fix15
    assert dual > opp_exit
    assert dual > inv_dual


def test_causality_perturbation_zero_flipped_admissions() -> None:
    d = "2026-11-24"
    ev1 = _ev(_prop(proposal_id="p1", symbol="NVDA", setup_noul=0.75), "r1", 5 * 60_000)
    ev2 = _ev(_prop(proposal_id="p2", symbol="AMD", setup_noul=0.76), "r2", 5 * 60_000 + 10_000)
    ev3 = _ev(_prop(proposal_id="p3", symbol="INTC", setup_noul=0.74), "r3", 5 * 60_000 + 20_000)
    ev4 = _ev(_prop(proposal_id="p4", symbol="AAPL", setup_noul=0.88), "r4", 6 * 60_000)

    quotes = {
        "NVDA": [_q(OPEN_MS + 5 * 60_000 + 25_000, 99.99, 100.01)],
        "AMD": [_q(OPEN_MS + 5 * 60_000 + 25_000, 99.99, 100.01)],
        "INTC": [_q(OPEN_MS + 5 * 60_000 + 25_000, 99.99, 100.01)],
        "AAPL": [_q(OPEN_MS + 6 * 60_000 + 5_000, 99.99, 100.01)],
    }
    q_ts = {k: [x.ts_ms for x in v] for k, v in quotes.items()}
    trades = {
        "NVDA": [_t(OPEN_MS + 10 * 60_000, 100.5, 100.6, 100.4, 100.5)],
        "AMD": [_t(OPEN_MS + 10 * 60_000, 100.5, 100.6, 100.4, 100.5)],
        "INTC": [_t(OPEN_MS + 10 * 60_000, 100.5, 100.6, 100.4, 100.5)],
        "AAPL": [_t(OPEN_MS + 10 * 60_000, 100.0, 100.1, 99.9, 100.0)],
    }
    t_ts = {k: [x.ts_ms for x in v] for k, v in trades.items()}
    pol = PostApprovalExitPolicy(mode="jev_patience_dual", early_stall_minutes=None, extended_stall_minutes=15)

    audit = verify_5s_causality_perturbation(d, [ev1, ev2, ev3, ev4], quotes, q_ts, trades, t_ts, {}, pol)
    assert audit["cutoffsTested"] == 4
    assert audit["flippedAdmissions"] == 0


def test_pending_reservation_enforces_cluster_and_slot_caps_before_first_fill() -> None:
    """Three semiconductor LONGs arrive before any fill completes; 3rd must be blocked by cluster cap=2."""
    d = "2026-11-24"
    # 400bp stop reserves ~$38.8k each under V7 (167bp risk budget), so two fit inside $93k cash;
    # the 3rd must hit CLUSTER_DIRECTION_CAP before any fill completes.
    ev1 = _ev(_prop(proposal_id="p1", symbol="NVDA", stop_price=96.0, setup_noul=0.75), "r1", 5 * 60_000)
    ev2 = _ev(_prop(proposal_id="p2", symbol="AMD", stop_price=96.0, setup_noul=0.75), "r2", 5 * 60_000 + 5_000)
    ev3 = _ev(_prop(proposal_id="p3", symbol="INTC", stop_price=96.0, setup_noul=0.75), "r3", 5 * 60_000 + 10_000)
    fill_ms = OPEN_MS + 5 * 60_000 + 30_000
    quotes = {
        ("NVDA", d): [_q(fill_ms, 99.99, 100.01)],
        ("AMD", d): [_q(fill_ms, 99.99, 100.01)],
        ("INTC", d): [_q(fill_ms, 99.99, 100.01)],
    }
    q_ts = {k: [x.ts_ms for x in v] for k, v in quotes.items()}
    trades = {
        ("NVDA", d): [_t(fill_ms + 60_000, 100.2, 100.3, 100.1, 100.2)],
        ("AMD", d): [_t(fill_ms + 60_000, 100.2, 100.3, 100.1, 100.2)],
        ("INTC", d): [_t(fill_ms + 60_000, 100.2, 100.3, 100.1, 100.2)],
    }
    t_ts = {k: [x.ts_ms for x in v] for k, v in trades.items()}
    pol = PostApprovalExitPolicy(mode="early_inflection_runner")

    res = replay_5s_post_approval_portfolio([d], {d: [ev1, ev2, ev3]}, quotes, q_ts, trades, t_ts, {}, pol)
    assert len(res.admitted_keys) == 2
    assert res.skip_counts.get("CLUSTER_DIRECTION_CAP", 0) == 1
    assert res.min_available_cash_usd >= 0.0


def test_incomplete_exit_stays_funded_and_blocks_symbol() -> None:
    d = "2026-11-24"
    ev1 = _ev(_prop(proposal_id="p1", symbol="NVDA", setup_noul=0.75), "r1", 5 * 60_000)
    ev2 = _ev(_prop(proposal_id="p2", symbol="NVDA", setup_noul=0.75), "r2", 30 * 60_000)
    quotes = {("NVDA", d): [_q(OPEN_MS + 5 * 60_000 + 5_000, 99.99, 100.01)]}
    q_ts = {("NVDA", d): [OPEN_MS + 5 * 60_000 + 5_000]}
    # Zero post-entry trades -> incomplete exit must stay funded and block ev2!
    pol = PostApprovalExitPolicy(mode="early_inflection_runner")
    res = replay_5s_post_approval_portfolio([d], {d: [ev1, ev2]}, quotes, q_ts, {}, {}, {}, pol)
    assert len(res.incomplete_exits) == 1
    assert res.trade_count == 0
    assert res.skip_counts.get("SYMBOL_BUSY", 0) == 1
    assert res.min_available_cash_usd >= 0.0


def test_stub_quote_does_not_stop_out_and_stop_beats_target_on_same_bucket() -> None:
    p = _prop(entry_proxy=100.0, stop_price=99.5, target_price=100.5, setup_noul=0.75)
    ev = _ev(p, "r1", 5 * 60_000)
    fill_ms = OPEN_MS + 5 * 60_000 + 5_000

    # Wide IEX stub quote (bid=50, ask=150, spread=10,000bp) should NOT trigger stop;
    # subsequent ambiguous trade (low=99.4 <= stop AND high=100.8 >= target) MUST exit at STOP!
    quotes = [
        _q(fill_ms + 5_000, 50.0, 150.0),  # stub quote
        _q(fill_ms + 10_000, 99.45, 99.47),  # tight quote worse than stop 99.50
    ]
    q_ts = [q.ts_ms for q in quotes]
    trades = [_t(fill_ms + 10_000, 100.0, 100.8, 99.4, 100.2)]
    t_ts = [t.ts_ms for t in trades]
    plan = evaluate_post_approval_exit_plan(
        0.75, 0.75, PostApprovalExitPolicy(mode="fixed", fixed_target_multiplier=1.0)
    )
    out = simulate_5s_exit(ev, plan, 100.01, fill_ms, 2.0, quotes, q_ts, trades, t_ts)
    assert out is not None
    ex_px, ex_ms, reason = out
    assert reason == "STOP"
    assert ex_ms == fill_ms + 10_000
    # Worse of tight bid (99.45) and stop (99.50) is 99.45, minus 2bp extra slip
    assert ex_px == pytest.approx(99.45 * (1.0 - 2.0 / 10_000.0), rel=1e-9)


def test_displayed_depth_cap_and_exact_short_collateral_cash_bounds() -> None:
    d = "2026-11-24"
    # Tiny displayed depth = 17 shares must cap fill size; 300bp stop reserves ~$31k pending under V6 (100bp risk),
    # leaving cash headroom for the concurrent AAPL SHORT while verifying exact 150% short collateral accounting.
    p_long = _prop(proposal_id="pl", symbol="NVDA", direction=1, setup_noul=0.75, entry_proxy=100.0, stop_price=97.0)
    p_short = _prop(proposal_id="ps", symbol="AAPL", direction=-1, setup_noul=0.75, entry_proxy=100.0, stop_price=103.0)
    ev_l = _ev(p_long, "rl", 5 * 60_000)
    ev_s = _ev(p_short, "rs", 5 * 60_000 + 1_000)
    quotes = {
        ("NVDA", d): [_q(OPEN_MS + 5 * 60_000 + 5_000, 99.99, 100.01, bid_sz=100, ask_sz=17)],
        ("AAPL", d): [_q(OPEN_MS + 5 * 60_000 + 5_000, 99.99, 100.01, bid_sz=50_000, ask_sz=50_000)],
    }
    q_ts = {k: [x.ts_ms for x in v] for k, v in quotes.items()}
    trades = {
        ("NVDA", d): [_t(OPEN_MS + 10 * 60_000, 100.5, 100.6, 100.4, 100.5)],
        ("AAPL", d): [_t(OPEN_MS + 10 * 60_000, 99.5, 99.6, 99.4, 99.5)],
    }
    t_ts = {k: [x.ts_ms for x in v] for k, v in trades.items()}
    pol = PostApprovalExitPolicy(mode="early_inflection_runner")
    env = PortfolioRiskEnvelope(
        name="TEST_V6",
        starting_equity_usd=DEFAULT_FIXED_CAPITAL_USD,
        max_gross_weight=V6_1_8X.max_gross_weight,
        max_net_weight=V6_1_8X.max_net_weight,
        max_position_weight=V6_1_8X.max_position_weight,
        max_open_risk_bps=V6_1_8X.max_open_risk_bps,
        risk_budget_bps=V6_1_8X.risk_budget_bps,
    )
    res = replay_5s_post_approval_portfolio([d], {d: [ev_l, ev_s]}, quotes, q_ts, trades, t_ts, {}, pol, env)
    nvda_tr = next(tr for tr in res.trades if tr.symbol == "NVDA")
    assert nvda_tr.shares == 17
    assert res.min_available_cash_usd >= 0.0
    assert res.trade_count == 2


def test_1m_transfer_and_walk_forward_strictly_prior_selection() -> None:
    dates = [f"2026-11-{day:02d}" for day in range(10, 17)]
    # Ceiling 0.78 dominates on days 0..4 (train), ceiling 0.82 loses there; day 5 picks 0.78 strictly causally.
    per_c = {
        0.78: {d: (100.0 if i < 5 else 20.0) for i, d in enumerate(dates)},
        0.82: {d: (-50.0 if i < 5 else 500.0) for i, d in enumerate(dates)},
    }
    wf = run_walk_forward_ceiling_selection(dates, per_c, warmup_dates=5, mode_label="early_inflection_runner")
    assert wf["oosDates"] == 2
    assert wf["selectedCeilings"][dates[5]] == 0.78
    # After day 5 (+500 vs +20), train mean for 0.82 is (5*-50+500)/6 = +41.67 < 0.78 (520/6 = +86.67), still 0.78.
    assert wf["selectedCeilings"][dates[6]] == 0.78

    d = "2026-11-24"
    p = _prop(
        decision_minute=10.0, symbol="NVDA", setup_noul=0.75, entry_proxy=100.0, stop_price=99.5, target_price=100.5
    )
    ev = _ev(p, "r1", 10 * 60_000)
    bmap = {
        m: MinuteBar(open=100.0, high=100.1, low=99.9, close=100.05, volume=10_000.0, vwap=100.0) for m in range(0, 390)
    }
    bmap[385] = MinuteBar(open=102.0, high=102.1, low=101.9, close=102.0, volume=10_000.0, vwap=102.0)
    res_1m = replay_1m_post_approval_portfolio(
        [d], {d: [ev]}, {("NVDA", d): bmap}, {}, PostApprovalExitPolicy(mode="early_inflection_runner")
    )
    assert res_1m["tradeCount"] == 1
    assert res_1m["incompleteCount"] == 0
    assert res_1m["meanDailyUsd"] > 0.0
