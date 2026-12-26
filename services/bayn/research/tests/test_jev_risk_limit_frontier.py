"""Pure-synthetic tests for causal 5-second liquidity-bounded risk-limit frontier."""

from __future__ import annotations

import math

import pytest

from bayn_research.jev.hft_ofi_microstructure import _session_open_utc_ms
from bayn_research.jev.jev_metalabel_calibration import JevProposalRecord, MinuteBar
from bayn_research.jev.risk_limit_frontier import (
    BUCKET_MS,
    FIXED_CAPITAL_USD,
    FrontierArmSpec,
    Quote5s,
    Trade5s,
    build_honest_session_calendar,
    build_risk_frontier_arms,
    compute_honest_denominators,
    invert_proposal_directions,
    replay_hft_5s_risk_frontier,
    run_causality_perturbation_check,
)


def _bar(o: float, h: float, lo: float, c: float, v: float = 50_000.0) -> MinuteBar:
    return MinuteBar(open=o, high=h, low=lo, close=c, volume=v, vwap=c)


def _flat_bars(px: float = 100.0, start_m: int = 0, end_m: int = 389, v: float = 50_000.0) -> dict[int, MinuteBar]:
    return {m: _bar(px, px + 0.05, px - 0.05, px, v) for m in range(start_m, end_m + 1)}


def _quote(
    bid: float,
    ask: float,
    *,
    bid_sz: int = 1000,
    ask_sz: int = 1000,
    first_bid: float | None = None,
    first_ask: float | None = None,
) -> Quote5s:
    fb = bid if first_bid is None else first_bid
    fa = ask if first_ask is None else first_ask
    mid = (bid + ask) * 0.5
    sp = (ask - bid) / mid * 10_000.0 if mid > 0 else 0.0
    return Quote5s(
        first_bid=fb,
        first_ask=fa,
        last_bid=bid,
        last_ask=ask,
        last_bid_sz=bid_sz,
        last_ask_sz=ask_sz,
        avg_bid_sz=float(bid_sz),
        avg_ask_sz=float(ask_sz),
        med_spread_bps=sp,
    )


def _proposal(
    *,
    pid: str = "p1",
    date: str = "2026-11-16",
    decision_minute: float = 15.2,
    symbol: str = "NVDA",
    direction: int = 1,
    entry_proxy: float = 100.0,
    stop_price: float = 99.0,
    target_price: float = 102.0,
    prior_vol: float = 100_000.0,
    setup_noul: float = 0.85,
    stop_noul: float = 0.85,
) -> JevProposalRecord:
    stop_bps = abs(entry_proxy - stop_price) / entry_proxy * 10_000.0
    tgt_bps = abs(target_price - entry_proxy) / entry_proxy * 10_000.0
    return JevProposalRecord(
        proposal_id=pid,
        session_date=date,
        decision_minute=decision_minute,
        entry_minute=math.floor(decision_minute) + 1,
        symbol=symbol,
        cluster="SEMICONDUCTORS" if symbol in ("NVDA", "AMD", "INTC", "MU") else "MEGACAP_TECH",
        direction=direction,
        setup="SUPPORT_RECOVERY" if direction == 1 else "RESISTANCE_REJECTION",
        model_version="jev-1.14.0",
        entry_proxy_usd=entry_proxy,
        stop_price_usd=stop_price,
        target_price_usd=target_price,
        stop_bps=stop_bps,
        target_bps=tgt_bps,
        raw_rr=tgt_bps / stop_bps,
        spread_bps=2.0,
        setup_noul=setup_noul,
        stop_noul=stop_noul,
        target_obstructed_noul=None,
        p_min2=min(setup_noul, stop_noul),
        prior_bar_volume=prior_vol,
        dir_gap_bps=10.0,
        qqq_align_bps=10.0,
        pm_align_bps=10.0,
        pm_range_bps=25.0,
        pm_volume=10_000.0,
        pm_break=1,
        passes_v53_structural=True,
        joint_confirm_sum=setup_noul + stop_noul,
        stop_above_half=stop_noul > 0.5,
        modeled_rr=tgt_bps / stop_bps,
        composite_rank=0.85,
    )


def _spec(**overrides: object) -> FrontierArmSpec:
    base = dict(
        name="TEST",
        group="CONTROL",
        description="test spec",
        max_concurrent_positions=4,
        max_gross_weight=2.5,
        max_net_weight=2.5,
        max_position_weight=1.5,
        risk_budget_bps=100.0,
        max_open_risk_bps=500.0,
        max_same_dir_per_cluster=2,
        hard_halt_drawdown_bps=500.0,
        buying_power_multiplier=4.0,
    )
    base.update(overrides)
    return FrontierArmSpec(**base)  # type: ignore[arg-type]


def test_live_v7_control_matches_production_limits() -> None:
    arms = build_risk_frontier_arms()
    v7 = next(a for a in arms if a.name == "CONTROL_V7_CURRENT")
    assert v7.max_concurrent_positions == 4
    assert v7.max_gross_weight == 2.50
    assert v7.max_net_weight == 1.667
    assert v7.max_position_weight == 1.50
    assert v7.risk_budget_bps == 167.0
    assert v7.max_open_risk_bps == 375.0
    assert v7.max_same_dir_per_cluster == 2
    assert v7.hard_halt_drawdown_bps == 400.0
    assert v7.max_order_notional_usd == 139_358.0
    assert v7.max_symbol_exposure_usd == 139_358.0
    assert v7.max_gross_exposure_usd == 232_264.0
    assert v7.max_net_exposure_usd == 154_873.0
    assert v7.max_daily_loss_usd == 4_000.0


def test_multislice_adverse_drift_zero_within_order_overspend() -> None:
    d = "2026-11-16"
    open_ms = _session_open_utc_ms(d)
    dec_ms = open_ms + 15 * 60_000 + 1_000  # 15:01s from open
    b0 = ((dec_ms + 1_000 + BUCKET_MS - 1) // BUCKET_MS) * BUCKET_MS  # 15:05s
    b1 = b0 + BUCKET_MS  # 15:10s

    p = _proposal(pid="drift", date=d, decision_minute=15.0167, entry_proxy=100.0, stop_price=99.0, target_price=103.0)
    # Budget = $100,000 * 100bp = $1,000. Limit collar = 25bp -> limit_px = $100.25.
    # Worst-case plan_stop_dec = $100.25 - $99.00 = $1.25 -> planned_shares = 800.
    # Slice 0 fills 400 sh @ $100.00 (risk = 400 * $1.25 = $500, rem_risk = $500).
    # Slice 1 drifts adversely to $100.25 (still inside limit; slice_stop = $1.25) -> clamped <= 400 sh.
    q_map = {
        b0 - BUCKET_MS: _quote(99.98, 100.00, ask_sz=500),  # strictly completed before dec_ms? No, b0-5s=15:00..15:05
        open_ms + 15 * 60_000 - BUCKET_MS: _quote(99.98, 100.00, ask_sz=500),
        b0: _quote(99.98, 100.00, ask_sz=400),
        b1: _quote(100.20, 100.25, ask_sz=2_000),
    }
    res = replay_hft_5s_risk_frontier(
        _spec(risk_budget_bps=100.0, max_open_risk_bps=500.0),
        {d: [p]},
        {(d, "drift"): (dec_ms, "")},
        [d],
        {("NVDA", d): _flat_bars(100.0)},
        {("NVDA", d): q_map},
        {("NVDA", d): {}},
        equity_usd=100_000.0,
        latency_ms=1_000,
        max_entry_slices=2,
        entry_limit_collar_bps=25.0,
        extra_slippage_bps=0.0,
    )
    assert res.risk_overspend_violations == 0
    assert len(res.trades) == 1
    tr = res.trades[0]
    assert tr.risk_usd <= 1_000.0 + 1e-6
    assert tr.shares == 800
    # Blended entry VWAP reflects slice 0 ($100.00) and slice 1 ($100.25), NOT early price x total shares.
    assert tr.fill_price_usd == pytest.approx(100.125, abs=1e-4)

    # Now test tighter collar drift beyond limit: slice 1 priced at $100.50 -> rejected; only 400 sh filled!
    q_map_reject = dict(q_map)
    q_map_reject[b1] = _quote(100.45, 100.50, ask_sz=2_000)
    res_rej = replay_hft_5s_risk_frontier(
        _spec(risk_budget_bps=100.0, max_open_risk_bps=500.0),
        {d: [p]},
        {(d, "drift"): (dec_ms, "")},
        [d],
        {("NVDA", d): _flat_bars(100.0)},
        {("NVDA", d): q_map_reject},
        {("NVDA", d): {}},
        equity_usd=100_000.0,
        latency_ms=1_000,
        max_entry_slices=2,
        entry_limit_collar_bps=25.0,
        extra_slippage_bps=0.0,
    )
    assert res_rej.risk_overspend_violations == 0
    assert res_rej.trades[0].shares == 400
    assert res_rej.liquidity_clipped_shares == 400
    assert res_rej.execution_bottlenecks.get("LIQUIDITY_COLLAR_REJECT") == 1


def test_strict_causal_bucket_alignment_never_peeks_decision_bucket() -> None:
    d = "2026-11-16"
    open_ms = _session_open_utc_ms(d)
    # Decision completes at 15:02s (inside bucket [15:00, 15:05)). Execution MUST start at 15:05s.
    dec_ms = open_ms + 15 * 60_000 + 2_000
    b_same = open_ms + 15 * 60_000
    b_next = b_same + BUCKET_MS
    p = _proposal(pid="causal_b", date=d, decision_minute=15.033, entry_proxy=100.0, stop_price=99.0)
    q_map = {
        b_same - BUCKET_MS: _quote(99.98, 100.00, ask_sz=500),
        b_same: _quote(99.98, 100.00, ask_sz=500),  # MUST NOT be used for execution!
        # b_next intentionally missing!
    }
    res = replay_hft_5s_risk_frontier(
        _spec(),
        {d: [p]},
        {(d, "causal_b"): (dec_ms, "")},
        [d],
        {("NVDA", d): _flat_bars(100.0)},
        {("NVDA", d): q_map},
        {("NVDA", d): {}},
        equity_usd=100_000.0,
        latency_ms=1_000,
        max_entry_slices=1,
        extra_slippage_bps=0.0,
    )
    assert len(res.trades) == 0
    assert res.orders_zero_fill == 1
    assert res.execution_bottlenecks.get("LIQUIDITY_NO_QUOTE") == 1

    # Adding b_next allows execution cleanly.
    q_map[b_next] = _quote(99.98, 100.00, ask_sz=500)
    res2 = replay_hft_5s_risk_frontier(
        _spec(),
        {d: [p]},
        {(d, "causal_b"): (dec_ms, "")},
        [d],
        {("NVDA", d): _flat_bars(100.0)},
        {("NVDA", d): q_map},
        {("NVDA", d): {}},
        equity_usd=100_000.0,
        latency_ms=1_000,
        max_entry_slices=1,
        extra_slippage_bps=0.0,
    )
    assert len(res2.trades) == 1
    assert res2.trades[0].shares == 500


def test_touch_and_5s_vol_depth_mode_and_bottlenecks() -> None:
    d = "2026-11-16"
    open_ms = _session_open_utc_ms(d)
    dec_ms = open_ms + 15 * 60_000 + 1_000
    b0 = open_ms + 15 * 60_000 + BUCKET_MS
    p = _proposal(pid="volcap", date=d, decision_minute=15.0167, entry_proxy=100.0, stop_price=99.0)
    q_map = {
        open_ms + 15 * 60_000 - BUCKET_MS: _quote(99.98, 100.00, ask_sz=1000),
        b0: _quote(99.98, 100.00, ask_sz=1000),
    }
    t_map = {b0: Trade5s(100.0, 100.02, 99.98, 100.0, 200, 100.0)}  # 50% of 200 = 100 shares cap
    res = replay_hft_5s_risk_frontier(
        _spec(risk_budget_bps=100.0),
        {d: [p]},
        {(d, "volcap"): (dec_ms, "")},
        [d],
        {("NVDA", d): _flat_bars(100.0)},
        {("NVDA", d): q_map},
        {("NVDA", d): t_map},
        equity_usd=100_000.0,
        depth_mode="touch_and_5s_vol",
        extra_slippage_bps=0.0,
    )
    assert res.trades[0].shares == 100
    assert res.execution_bottlenecks.get("LIQUIDITY_DEPTH_CLIP") == 1
    assert res.risk_overspend_violations == 0

    # Test ABS_ORDER_SYMBOL_CAP binding.
    res_abs = replay_hft_5s_risk_frontier(
        _spec(risk_budget_bps=500.0, max_open_risk_bps=1000.0, max_order_notional_usd=25_000.0),
        {d: [p]},
        {(d, "volcap"): (dec_ms, "")},
        [d],
        {("NVDA", d): _flat_bars(100.0)},
        {("NVDA", d): q_map},
        {("NVDA", d): {}},
        equity_usd=100_000.0,
        depth_mode="displayed_touch",
        extra_slippage_bps=0.0,
    )
    assert res_abs.decision_bottlenecks.get("ABS_ORDER_SYMBOL_CAP") == 1
    assert res_abs.trades[0].notional_usd <= 25_000.0 + 1e-6


def test_causality_perturbation_and_correlated_stops() -> None:
    d = "2026-11-16"
    open_ms = _session_open_utc_ms(d)
    dec_am = open_ms + 30 * 60_000 + 1_000
    dec_pm = open_ms + 150 * 60_000 + 1_000
    p_am = _proposal(pid="am", date=d, decision_minute=30.0167, symbol="NVDA", stop_price=99.0, target_price=101.0)
    p_am2 = _proposal(pid="am2", date=d, decision_minute=30.0167, symbol="AMD", stop_price=99.0, target_price=101.0)
    p_pm = _proposal(pid="pm", date=d, decision_minute=150.0167, symbol="AAPL", stop_price=99.0, target_price=101.0)
    bars = {
        ("NVDA", d): _flat_bars(100.0),
        ("AMD", d): _flat_bars(100.0),
        ("AAPL", d): _flat_bars(100.0),
    }
    # Both NVDA and AMD stop out simultaneously on minute 35!
    bars[("NVDA", d)][35] = _bar(100.0, 100.0, 98.5, 98.6)
    bars[("AMD", d)][35] = _bar(100.0, 100.0, 98.5, 98.6)
    q_map_am = {
        open_ms + 30 * 60_000 - BUCKET_MS: _quote(99.98, 100.00, ask_sz=2000),
        open_ms + 30 * 60_000 + BUCKET_MS: _quote(99.98, 100.00, ask_sz=2000),
    }
    q_map_pm = {
        open_ms + 150 * 60_000 - BUCKET_MS: _quote(99.98, 100.00, ask_sz=2000),
        open_ms + 150 * 60_000 + BUCKET_MS: _quote(99.98, 100.00, ask_sz=2000),
    }
    eval_ts = {
        (d, "am"): (dec_am, ""),
        (d, "am2"): (dec_am, ""),
        (d, "pm"): (dec_pm, ""),
    }
    quotes = {("NVDA", d): q_map_am, ("AMD", d): q_map_am, ("AAPL", d): q_map_pm}
    trades = {("NVDA", d): {}, ("AMD", d): {}, ("AAPL", d): {}}

    check = run_causality_perturbation_check(
        _spec(max_same_dir_per_cluster=2),
        {d: [p_am, p_am2, p_pm]},
        eval_ts,
        [d],
        bars,
        quotes,
        trades,
        {d: 390},
        cutoff_minute=120,
    )
    assert check["passed"] is True
    assert check["morningDiffs"] == 0
    assert check["negativeControlTotalDiffs"] > 0

    # Verify correlated simultaneous stops recorded.
    res = replay_hft_5s_risk_frontier(
        _spec(max_same_dir_per_cluster=2),
        {d: [p_am, p_am2]},
        eval_ts,
        [d],
        bars,
        quotes,
        trades,
        close_minutes_by_date={d: 390},
        equity_usd=FIXED_CAPITAL_USD,
    )
    assert res.max_simultaneous_stop_count == 2
    assert res.same_cluster_concurrent_stop_count == 2
    assert res.max_same_minute_stop_loss_usd > 0.0
    assert res.risk_overspend_violations == 0


def test_honest_calendar_denominators_and_placebo_inversion() -> None:
    active = ["2026-11-24", "2026-11-25", "2026-12-02", "2026-12-03"]
    cycles = set(active) | {"2026-11-27", "2026-11-30", "2026-12-01"}  # 2026-12-04 absent!
    cal = build_honest_session_calendar("2026-11-24", "2026-12-04", active, cycles)
    assert len(cal.active_dates) == 4
    assert list(cal.idle_dates) == ["2026-11-27", "2026-11-30", "2026-12-01"]
    assert len(cal.known_dates) == 7
    assert list(cal.unknown_dates) == ["2026-12-04"]

    pnl = {"2026-11-24": 1000.0, "2026-11-25": -200.0, "2026-12-02": 400.0, "2026-12-03": 200.0}
    denoms = compute_honest_denominators(pnl, cal, halt_loss_usd=4000.0)
    assert denoms["totalPnlUsd"] == 1400.0
    assert denoms["activeMeanDailyUsd"] == 350.0
    assert denoms["knownMeanDailyUsd"] == 200.0
    assert denoms["calMeanUnknownZeroUsd"] == 175.0
    assert denoms["calMeanUnknownWorstDayUsd"] == 150.0  # (1400 - 200) / 8
    assert denoms["calMeanUnknownHaltLossUsd"] == -325.0  # (1400 - 4000) / 8

    # Placebo inversion flips direction, mirrors stops/targets, and executes cleanly when eval_ts is remapped.
    p = _proposal(pid="orig", date="2026-11-24", entry_proxy=100.0, stop_price=99.0, target_price=102.0, direction=1)
    inv = invert_proposal_directions({"2026-11-24": [p]}, ["2026-11-24"])["2026-11-24"][0]
    assert inv.direction == -1
    assert inv.stop_price_usd == pytest.approx(101.0)
    assert inv.target_price_usd == pytest.approx(98.0)
    assert inv.proposal_id == "INV_orig"
    d_p = "2026-11-24"
    open_ms = _session_open_utc_ms(d_p)
    dec_ms = open_ms + 15 * 60_000 + 1_000
    eval_ts = {(d_p, "orig"): (dec_ms, "")}
    inv_eval_ts = {(d_p, f"INV_{pid}"): ts for (d_p, pid), ts in eval_ts.items()}
    q_map = {
        open_ms + 15 * 60_000 - BUCKET_MS: _quote(100.00, 100.02, bid_sz=1000, ask_sz=1000),
        open_ms + 15 * 60_000 + BUCKET_MS: _quote(100.00, 100.02, bid_sz=1000, ask_sz=1000),
    }
    res_inv = replay_hft_5s_risk_frontier(
        _spec(),
        {d_p: [inv]},
        inv_eval_ts,
        [d_p],
        {("NVDA", d_p): _flat_bars(100.0)},
        {("NVDA", d_p): q_map},
        {("NVDA", d_p): {}},
        equity_usd=100_000.0,
    )
    assert len(res_inv.trades) == 1
    assert res_inv.trades[0].direction == -1
    assert res_inv.risk_overspend_violations == 0


def test_cluster_cap_and_slot_cap_skip_counts() -> None:
    d = "2026-11-16"
    open_ms = _session_open_utc_ms(d)
    dec_ms = open_ms + 20 * 60_000 + 1_000
    props = [
        _proposal(pid="s1", date=d, decision_minute=20.0167, symbol="NVDA"),
        _proposal(pid="s2", date=d, decision_minute=20.0167, symbol="AMD"),
        _proposal(pid="s3", date=d, decision_minute=20.0167, symbol="INTC"),
    ]
    bars = {("NVDA", d): _flat_bars(100.0), ("AMD", d): _flat_bars(100.0), ("INTC", d): _flat_bars(100.0)}
    q_map = {
        open_ms + 20 * 60_000 - BUCKET_MS: _quote(99.98, 100.00, ask_sz=2000),
        open_ms + 20 * 60_000 + BUCKET_MS: _quote(99.98, 100.00, ask_sz=2000),
    }
    res_cl = replay_hft_5s_risk_frontier(
        _spec(max_concurrent_positions=4, max_same_dir_per_cluster=1),
        {d: props},
        {(d, p.proposal_id): (dec_ms, "") for p in props},
        [d],
        bars,
        {("NVDA", d): q_map, ("AMD", d): q_map, ("INTC", d): q_map},
        {("NVDA", d): {}, ("AMD", d): {}, ("INTC", d): {}},
        equity_usd=100_000.0,
    )
    assert len(res_cl.trades) == 1

    res_sl = replay_hft_5s_risk_frontier(
        _spec(max_concurrent_positions=2, max_same_dir_per_cluster=3),
        {d: props},
        {(d, p.proposal_id): (dec_ms, "") for p in props},
        [d],
        bars,
        {("NVDA", d): q_map, ("AMD", d): q_map, ("INTC", d): q_map},
        {("NVDA", d): {}, ("AMD", d): {}, ("INTC", d): {}},
        equity_usd=100_000.0,
    )
    assert len(res_sl.trades) == 2
