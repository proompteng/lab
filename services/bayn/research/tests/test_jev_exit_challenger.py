"""Pure-synthetic tests for the execution-aware Jev exit challenger research engine."""

from __future__ import annotations

import gzip
import math
from datetime import UTC, datetime, timedelta
from pathlib import Path
from zoneinfo import ZoneInfo

import pytest

from bayn_research.jev.compound_stack_w2 import (
    CompoundReplayConfig,
    precompute_causal_breadth,
    replay_compound_portfolio,
)
from bayn_research.jev.exit_challenger import (
    DEFAULT_CURRENT_CAPITAL_USD,
    ExitChallengerPolicy,
    ExitExecutionConfig,
    MinuteQuoteSnapshot,
    compare_against_incumbent,
    default_challenger_policies,
    evaluate_live_fills_vs_time_controls,
    evaluate_sip_orb30_exit_transfer,
    precompute_symbol_cum_vwap,
    reconstruct_live_equity_round_trips,
    replay_exit_challenger_portfolio,
    simulate_exit_challenger_trade,
    verify_exit_causality,
)
from bayn_research.jev.jev_metalabel_calibration import JevProposalRecord, MinuteBar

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
    session_date: str = "2026-11-18",
    decision_minute: float = 15.5,
    symbol: str = "NVDA",
    direction: int = 1,
    setup: str = "SUPPORT_RECOVERY",
    entry_proxy: float = 100.0,
    stop_price: float = 99.0,
    target_price: float = 101.0,
    spread_bps: float = 2.0,
    setup_noul: float = 0.78,
    stop_noul: float = 0.74,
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
        target_obstructed_noul=None,
        p_min2=min(setup_noul, stop_noul),
        prior_bar_volume=prior_bar_volume,
        dir_gap_bps=20.0,
        qqq_align_bps=10.0,
        pm_align_bps=10.0,
        pm_range_bps=30.0,
        pm_volume=5_000.0,
        pm_break=1,
        passes_v53_structural=True,
        joint_confirm_sum=setup_noul + stop_noul,
        stop_above_half=stop_noul > 0.5,
    )


def test_policy_and_config_fail_closed_validation() -> None:
    base = default_challenger_policies()[0]
    assert len(base.policy_hash()) == 64
    assert base.policy_hash() == default_challenger_policies()[0].policy_hash()

    with pytest.raises(ValueError, match="strictly increasing"):
        ExitChallengerPolicy(policy_id="bad_tiers", family="r_ratchet", r_ratchet_tiers=((1.0, 0.2), (1.0, 0.5)))
    with pytest.raises(ValueError, match="lock_r < trigger_r"):
        ExitChallengerPolicy(policy_id="bad_lock", family="r_ratchet", r_ratchet_tiers=((0.5, 0.5),))
    with pytest.raises(ValueError, match="both be set"):
        ExitChallengerPolicy(policy_id="bad_trail", family="r_trail", r_trail_trigger=1.0)
    with pytest.raises(ValueError, match="must not exceed"):
        ExitChallengerPolicy(policy_id="bad_trail_dist", family="r_trail", r_trail_trigger=0.8, r_trail_distance=1.0)
    with pytest.raises(ValueError, match="partial_fraction"):
        ExitChallengerPolicy(
            policy_id="bad_partial",
            family="partial_runner",
            partial_target_multiplier=1.0,
            partial_fraction=1.0,
        )
    with pytest.raises(ValueError, match="stop_width_multiplier"):
        ExitChallengerPolicy(policy_id="bad_stop", family="matched_risk_stop", stop_width_multiplier=0.0)
    with pytest.raises(ValueError, match="execution_mode"):
        ExitExecutionConfig(execution_mode="fantasy")  # type: ignore[arg-type]
    with pytest.raises(ValueError, match="starting_equity_usd"):
        ExitExecutionConfig(starting_equity_usd=0.0)
    with pytest.raises(ValueError, match="short_collateral_ratio"):
        ExitExecutionConfig(short_collateral_ratio=1.0)


def test_exact_parity_with_compound_stack_w2() -> None:
    d1, d2 = "2026-11-18", "2026-11-19"
    nvda_1 = _flat_bars(100.0)
    nvda_1[16] = _bar(100.0, 100.40, 99.90, 100.35)  # triggers BE20 in v54 mode
    nvda_1[17] = _bar(100.20, 100.25, 100.00, 100.10)  # hits BE stop in v54, survives unchoked
    nvda_1[18] = _bar(100.10, 101.60, 100.05, 101.55)  # hits 1.5x extended target (101.50)

    intc_2 = _flat_bars(50.0)
    intc_2[21] = _bar(50.0, 50.05, 49.40, 49.45)  # short hits stop on 22
    intc_2[22] = _bar(49.45, 50.60, 49.40, 50.55)  # short stop at 50.50

    rth_bars = {("NVDA", d1): nvda_1, ("INTC", d2): intc_2}
    proposals = {
        d1: [_proposal(proposal_id="p_long", session_date=d1, decision_minute=15.5, symbol="NVDA", direction=1)],
        d2: [
            _proposal(
                proposal_id="p_short",
                session_date=d2,
                decision_minute=20.5,
                symbol="INTC",
                direction=-1,
                entry_proxy=50.0,
                stop_price=50.50,
                target_price=49.25,
            )
        ],
    }

    pol_map = {p.policy_id: p for p in default_challenger_policies()}
    for pol_id, exit_mode in [("BASE_unchoked_1.5x", "unchoked_session"), ("LEGACY_v54_BE20_45m", "v54_be20_45m")]:
        ref = replay_compound_portfolio(
            proposals,
            [d1, d2],
            rth_bars,
            lambda _d, _p: 1.0,
            CompoundReplayConfig(
                starting_equity_usd=DEFAULT_CURRENT_CAPITAL_USD,
                slippage_bps_per_side=2.0,
                exit_mode=exit_mode,  # type: ignore[arg-type]
                enable_breadth_flip_exit=False,
            ),
        )
        got = replay_exit_challenger_portfolio(
            proposals,
            [d1, d2],
            rth_bars,
            lambda _d, _p: 1.0,
            pol_map[pol_id],
            ExitExecutionConfig.v6_envelope(
                starting_equity_usd=DEFAULT_CURRENT_CAPITAL_USD,
                execution_mode="flat_symmetric_bar",
                slippage_bps_per_side=2.0,
            ),
        )
        assert got.trade_count == ref.replay.trade_count
        assert got.total_pnl_usd == pytest.approx(ref.replay.total_pnl_usd, abs=1e-6)
        assert got.daily_pnl[d1] == pytest.approx(ref.replay.daily_pnl[d1], abs=1e-6)
        assert got.daily_pnl[d2] == pytest.approx(ref.replay.daily_pnl[d2], abs=1e-6)
        for gt, rt in zip(got.trades, ref.replay.trades, strict=True):
            assert gt.symbol == rt.symbol
            assert gt.shares == rt.shares
            assert gt.exit_minute == rt.exit_minute
            assert gt.exit_reason == rt.exit_reason
            assert gt.net_pnl_usd == pytest.approx(rt.net_pnl_usd, abs=1e-6)


def test_execution_aware_spread_asymmetry_and_strict_trade_through_regression() -> None:
    """Regression: naive flat 2bp replay understates marketable BE-stop spread cost vs passive target."""
    sd = "2026-11-18"
    bars = _flat_bars(100.0)
    # Entry bar 16 fills near 100.0 (flat) or 100.17 (quote-spread).
    # Bar 17 closes at 101.40 (> +1.0R in both modes, < 101.50 target).
    bars[16] = _bar(100.00, 100.20, 99.90, 100.15)
    bars[17] = _bar(100.15, 101.42, 100.10, 101.40)
    # Bar 18 pulls back to BE (99.95) -> stops out RBE_1.0R_0R_1.5x, incumbent holds!
    bars[18] = _bar(101.00, 101.05, 99.95, 100.40)
    # Bar 19 rallies strictly past 1.5x extended target (101.50 -> 101.55).
    bars[19] = _bar(100.40, 101.55, 100.35, 101.52)

    prop = _proposal(
        session_date=sd,
        decision_minute=15.5,
        entry_proxy=100.0,
        stop_price=99.0,
        target_price=101.0,
    )
    wide_quotes = {
        ("NVDA", sd, m): MinuteQuoteSnapshot(
            spread_bps=30.0, bid_size=100, ask_size=40, bucket_start_ms=m * 60_000, first_bid=99.85, first_ask=100.15
        )
        for m in range(15, 25)
    }

    inc = ExitChallengerPolicy(policy_id="BASE", family="baseline", target_multiplier=1.5, breadth_flip_exit_bps=None)
    rbe = ExitChallengerPolicy(
        policy_id="RBE",
        family="r_ratchet",
        target_multiplier=1.5,
        r_ratchet_tiers=((1.0, 0.0),),
        breadth_flip_exit_bps=None,
    )

    cfg_flat = ExitExecutionConfig(execution_mode="flat_symmetric_bar", slippage_bps_per_side=2.0)
    cfg_qs = ExitExecutionConfig(execution_mode="quote_spread_aware", slippage_bps_per_side=2.0)
    cfg_dl = ExitExecutionConfig(execution_mode="displayed_liquidity_quote", slippage_bps_per_side=2.0)

    rbe_flat, err = simulate_exit_challenger_trade(prop, bars, rbe, cfg_flat, requested_shares=100)
    assert err is None and rbe_flat is not None and rbe_flat.exit_reason == "BE_STOP"
    rbe_qs, err = simulate_exit_challenger_trade(
        prop, bars, rbe, cfg_qs, requested_shares=100, minute_quotes=wide_quotes, quote_covered_dates={sd}
    )
    assert err is None and rbe_qs is not None and rbe_qs.exit_reason == "BE_STOP"
    # Marketable BE stop pays 15bp half-spread + 2bp slip = 17bp per side, not 2bp.
    assert rbe_qs.entry_cost_bps == pytest.approx(17.0)
    assert rbe_qs.exit_cost_bps == pytest.approx(17.0)
    assert rbe_qs.net_pnl_usd < rbe_flat.net_pnl_usd

    inc_qs, err = simulate_exit_challenger_trade(
        prop, bars, inc, cfg_qs, requested_shares=100, minute_quotes=wide_quotes, quote_covered_dates={sd}
    )
    assert err is None and inc_qs is not None and inc_qs.exit_reason == "TARGET"
    # Passive resting target pays 0 spread crossing on strict penny trade-through.
    assert inc_qs.exit_cost_bps == pytest.approx(0.0)
    assert inc_qs.net_pnl_usd > rbe_qs.net_pnl_usd

    # Displayed liquidity caps shares at ask_size=40 for LONG entry.
    inc_dl, err = simulate_exit_challenger_trade(
        prop, bars, inc, cfg_dl, requested_shares=100, minute_quotes=wide_quotes, quote_covered_dates={sd}
    )
    assert err is None and inc_dl is not None
    assert inc_dl.shares == 40
    assert inc_dl.displayed_liq_capped is True

    # Fail-closed when quote is missing on a quote-covered date in displayed_liquidity_quote mode.
    miss_dl, skip = simulate_exit_challenger_trade(
        prop, bars, inc, cfg_dl, requested_shares=100, minute_quotes={}, quote_covered_dates={sd}
    )
    assert miss_dl is None and skip == "MISSING_ENTRY_QUOTE"

    # Strict penny trade-through: exact touch at 101.50 (no 101.51 print) does NOT fill resting target.
    touch_only = _flat_bars(100.0)
    touch_only[16] = _bar(100.00, 101.50, 99.95, 101.40)  # exact touch only
    touch_only[17] = _bar(101.40, 101.45, 98.90, 99.00)  # reverses to stop
    t_flat, _ = simulate_exit_challenger_trade(prop, touch_only, inc, cfg_flat, requested_shares=10)
    t_qs, _ = simulate_exit_challenger_trade(
        prop, touch_only, inc, cfg_qs, requested_shares=10, minute_quotes=wide_quotes, quote_covered_dates={sd}
    )
    assert t_flat is not None and t_flat.exit_reason == "TARGET"
    assert t_qs is not None and t_qs.exit_reason == "STOP"


def test_causality_perturbation_and_no_intrabar_end_of_bar_leak() -> None:
    sd = "2026-11-18"
    bars = _flat_bars(100.0)
    bars[16] = _bar(100.0, 101.20, 99.95, 101.10)  # reaches +1R close at bar 16
    bars[17] = _bar(101.10, 101.60, 100.50, 101.55)  # hits 1.5x target cleanly
    rth_bars = {("NVDA", sd): bars}
    proposals = {sd: [_proposal(session_date=sd, decision_minute=15.5)]}
    quotes = {
        ("NVDA", sd, m): MinuteQuoteSnapshot(
            spread_bps=4.0, bid_size=500, ask_size=500, bucket_start_ms=m * 60_000, first_bid=99.98, first_ask=100.02
        )
        for m in range(15, 25)
    }
    pol = ExitChallengerPolicy(
        policy_id="RBE_CAUSAL",
        family="r_ratchet",
        target_multiplier=1.5,
        r_ratchet_tiers=((1.0, 0.0),),
        vwap_exit_min_age_minutes=2,
        breadth_flip_exit_bps=None,
    )
    cfg = ExitExecutionConfig(execution_mode="quote_spread_aware", slippage_bps_per_side=2.0)
    audit = verify_exit_causality(
        proposals,
        [sd],
        rth_bars,
        lambda _d, _p: 1.0,
        pol,
        cfg,
        cutoff_minutes=(18, 30),
        minute_quotes=quotes,
        quote_covered_dates={sd},
    )
    assert audit["passed"] is True
    assert audit["preCutoffTradesChecked"] == 2

    # Opposite-proposal exit must trigger at bar m + 1 open, never on bar m itself.
    opp_pol = ExitChallengerPolicy(
        policy_id="REV",
        family="reversal_recycle",
        target_multiplier=1.5,
        opposite_proposal_exit=True,
        breadth_flip_exit_bps=None,
    )
    opp_bars = _flat_bars(100.0)
    opp_bars[16] = _bar(100.0, 100.20, 99.90, 100.10)
    opp_bars[17] = _bar(100.10, 100.30, 99.95, 100.25)  # opposite proposal arrives at 17.4 -> exits bar 18 open
    opp_bars[18] = _bar(100.40, 100.45, 100.30, 100.35)
    t_opp, err = simulate_exit_challenger_trade(
        _proposal(session_date=sd, decision_minute=15.5),
        opp_bars,
        opp_pol,
        ExitExecutionConfig(execution_mode="flat_symmetric_bar", slippage_bps_per_side=0.0),
        requested_shares=10,
        opposite_signal_minutes=(17.4,),
    )
    assert err is None and t_opp is not None
    assert t_opp.exit_reason == "OPP_PROPOSAL_EXIT"
    assert t_opp.exit_minute == 18
    assert t_opp.vwap_exit_price_usd == pytest.approx(100.40)

    # VWAP exit triggers at m + 1 open after age >= min_age.
    vwap_pol = ExitChallengerPolicy(
        policy_id="VWAP",
        family="signal_exit",
        target_multiplier=1.5,
        vwap_exit_min_age_minutes=2,
        breadth_flip_exit_bps=None,
    )
    vbars = _flat_bars(100.0)
    vbars[16] = _bar(100.0, 100.10, 99.90, 100.05)
    vbars[17] = _bar(100.05, 100.10, 99.40, 99.50)  # closes below cumulative VWAP at age 2
    vbars[18] = _bar(99.55, 99.60, 99.40, 99.45)
    cv = precompute_symbol_cum_vwap({("NVDA", sd): vbars}, {sd})
    t_vwap, err = simulate_exit_challenger_trade(
        _proposal(session_date=sd, decision_minute=15.5),
        vbars,
        vwap_pol,
        ExitExecutionConfig(execution_mode="flat_symmetric_bar", slippage_bps_per_side=0.0),
        requested_shares=10,
        symbol_cum_vwap=cv,
    )
    assert err is None and t_vwap is not None
    assert t_vwap.exit_reason == "VWAP_EXIT"
    assert t_vwap.exit_minute == 18


def test_partial_scale_out_matched_risk_stop_and_portfolio_controls() -> None:
    sd = "2026-11-18"
    bars = _flat_bars(100.0)
    bars[16] = _bar(100.0, 101.05, 99.95, 100.90)  # hits 50% partial at 1.0x (101.00), arms BE
    bars[17] = _bar(100.90, 100.95, 99.90, 100.10)  # hits BE stop at ~100.02 on remaining 50%
    prop = _proposal(session_date=sd, decision_minute=15.5, entry_proxy=100.0, stop_price=99.0, target_price=101.0)
    part_pol = ExitChallengerPolicy(
        policy_id="PART",
        family="partial_runner",
        target_multiplier=2.0,
        partial_target_multiplier=1.0,
        partial_fraction=0.5,
        partial_move_to_be=True,
        breadth_flip_exit_bps=None,
    )
    t_part, err = simulate_exit_challenger_trade(
        prop,
        bars,
        part_pol,
        ExitExecutionConfig(execution_mode="flat_symmetric_bar", slippage_bps_per_side=0.0),
        requested_shares=100,
    )
    assert err is None and t_part is not None
    assert len(t_part.legs) == 2
    assert t_part.legs[0].reason == "PARTIAL_TGT"
    assert t_part.legs[0].exit_price_usd == pytest.approx(101.00)
    assert t_part.legs[1].reason == "BE_STOP"
    assert t_part.vwap_exit_price_usd == pytest.approx(0.5 * 101.00 + 0.5 * 100.00, abs=0.02)

    # Matched-risk stop width scales shares inversely so risk_usd stays matched.
    pol_1x = ExitChallengerPolicy(
        policy_id="S1", family="baseline", stop_width_multiplier=1.0, breadth_flip_exit_bps=None
    )
    pol_125x = ExitChallengerPolicy(
        policy_id="S125", family="matched_risk_stop", stop_width_multiplier=1.25, breadth_flip_exit_bps=None
    )
    cfg = ExitExecutionConfig.v6_envelope(starting_equity_usd=100_000.0, slippage_bps_per_side=0.0)
    res_1x = replay_exit_challenger_portfolio({sd: [prop]}, [sd], {("NVDA", sd): bars}, lambda _d, _p: 1.0, pol_1x, cfg)
    res_125 = replay_exit_challenger_portfolio(
        {sd: [prop]}, [sd], {("NVDA", sd): bars}, lambda _d, _p: 1.0, pol_125x, cfg
    )
    assert res_125.trades[0].shares < res_1x.trades[0].shares
    assert abs(res_125.trades[0].risk_usd - res_1x.trades[0].risk_usd) <= 2.0

    # Incomplete exit policy raises when requested.
    with pytest.raises(ValueError, match="Incomplete exit"):
        replay_exit_challenger_portfolio(
            {sd: [prop]},
            [sd],
            {("NVDA", sd): {16: _bar(100.0, 100.10, 99.90, 100.0)}},
            lambda _d, _p: 1.0,
            pol_1x,
            ExitExecutionConfig(incomplete_exit_policy="raise"),
        )

    # Early-close session (2026-11-27 = 210m -> flatten at 205m).
    early_sd = "2026-11-27"
    early_bars = _flat_bars(100.0, start_m=0, end_m=209)
    early_prop = _proposal(session_date=early_sd, decision_minute=15.5)
    t_early, err = simulate_exit_challenger_trade(
        early_prop,
        early_bars,
        pol_1x,
        ExitExecutionConfig(execution_mode="flat_symmetric_bar", slippage_bps_per_side=0.0),
        requested_shares=10,
        session_close_minute=210,
    )
    assert err is None and t_early is not None
    assert t_early.exit_reason == "TIME"
    assert t_early.exit_minute == 204


def test_negative_control_shadow_gate_holds_incumbent() -> None:
    dates = [f"2026-11-{day:02d}" for day in range(2, 18)]
    rth_bars = {("NVDA", d): _flat_bars(100.0) for d in dates}
    proposals = {d: [_proposal(proposal_id=f"p_{d}", session_date=d, decision_minute=15.5)] for d in dates}
    pol = ExitChallengerPolicy(policy_id="BASE_unchoked_1.5x", family="baseline", breadth_flip_exit_bps=None)
    cfg = ExitExecutionConfig.v6_envelope()
    res = replay_exit_challenger_portfolio(proposals, dates, rth_bars, lambda _d, _p: 1.0, pol, cfg)
    comp = compare_against_incumbent(res, res, dates, min_loso_daily_usd=0.0)
    assert comp["shadowDecision"] == "HOLD_INCUMBENT_1_5X"
    assert comp["deltaDailyUsd"] == 0.0
    assert precompute_causal_breadth(rth_bars, dates)  # smoke check reused helper


def test_live_fills_reconstruction_and_sip_meta_masking(tmp_path: Path) -> None:
    orders_path = tmp_path / "orders.tsv.gz"
    fills_path = tmp_path / "fills.tsv.gz"
    with gzip.open(orders_path, "wt", encoding="utf-8") as fh:
        fh.write(
            "broker_order_id\tintent_id\tsymbol\tside\torder_type\ttime_in_force\t"
            "quantity_atoms\tfilled_quantity_atoms\tlimit_price_micros\tstop_price_micros\tstatus\tbroker_updated_at\n"
        )
        fh.write(
            "o1\ti1\tNVDA\tSELL\tLIMIT\tDAY\t10000000000\t10000000000\t100000000\t\tFILLED\t2026-11-18T15:00:00Z\n"
        )
        fh.write("o2\ti2\tNVDA\tBUY\tLIMIT\tDAY\t10000000000\t10000000000\t99000000\t\tFILLED\t2026-11-18T15:10:00Z\n")
    with gzip.open(fills_path, "wt", encoding="utf-8") as fh:
        fh.write(
            "fill_id\tbroker_order_id\tintent_id\tsymbol\tside\tquantity_atoms\tprice_atoms\tfee_micros\tsource_timestamp\n"
        )
        fh.write("f1\to1\ti1\tNVDA\tSELL\t6000000000\t100000000000\t0\t2026-11-18T15:00:00Z\n")
        fh.write("f2\to1\ti1\tNVDA\tSELL\t4000000000\t100000000000\t0\t2026-11-18T15:00:05Z\n")
        fh.write("f3\to2\ti2\tNVDA\tBUY\t10000000000\t99000000000\t0\t2026-11-18T15:10:00Z\n")
        # Crypto fill must be excluded.
        fh.write("f4\to3\ti3\tETH/USD\tBUY\t1000000000\t2500000000000\t0\t2026-11-18T15:10:00Z\n")

    rts = reconstruct_live_equity_round_trips(fills_path, orders_path)
    assert len(rts) == 1
    assert rts[0].direction == -1
    assert rts[0].shares == 10
    assert rts[0].gross_pnl_usd == pytest.approx(10.0)
    assert rts[0].exit_order_type == "LIMIT"

    ev = evaluate_live_fills_vs_time_controls(rts, {("NVDA", "2026-11-18"): _flat_bars(99.5)}, horizons=(5,))
    assert ev["roundTrips"] == 1
    assert ev["timeControls"]["5m"]["covered"] == 1

    # SIP ORB30 transfer must mask META < 2022-06-09 and drop sessions missing 09:30 ET bar 0.
    sip_path = tmp_path / "sip.tsv.gz"
    t_open = datetime(2022, 6, 8, 9, 30, tzinfo=NY_TZ).astimezone(UTC)
    t_valid = datetime(2024, 1, 2, 9, 30, tzinfo=NY_TZ).astimezone(UTC)
    with gzip.open(sip_path, "wt", encoding="utf-8") as fh:
        for m in range(60):
            ts = (t_open + timedelta(minutes=m)).isoformat().replace("+00:00", "Z")
            px = 100.0 if m < 30 else 101.0
            fh.write(f"META\t{ts}\t{px}\t{px + 0.5}\t{px - 0.5}\t{px}\t1000\t{px}\n")
        for m in range(1, 60):  # missing bar 0 -> must be dropped
            ts = (t_valid + timedelta(minutes=m)).isoformat().replace("+00:00", "Z")
            fh.write(f"AAPL\t{ts}\t100.0\t100.5\t99.5\t100.0\t1000\t100.0\n")

    xfer = evaluate_sip_orb30_exit_transfer(
        sip_path,
        [ExitChallengerPolicy(policy_id="BASE", family="baseline", target_multiplier=1.5)],
    )
    assert xfer["entries"] == 0
