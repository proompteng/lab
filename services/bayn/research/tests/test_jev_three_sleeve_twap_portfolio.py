"""Unit and property tests for bayn_research.jev.three_sleeve_twap_portfolio."""

from __future__ import annotations

import json
import math
from dataclasses import replace
from pathlib import Path

import pytest

from bayn_research.jev.three_sleeve_twap_portfolio import (
    DEFAULT_EQUITY_USD,
    LIKE_RISK_1X_POLICY,
    LIKE_RISK_15X_POLICY,
    MIDDAY_SLEEVE,
    MORNING_SLEEVE,
    ONE_SHOT_TWAP1_CONTROL_POLICY,
    POWER_HOUR_SLEEVE,
    V53_SINGLE_NAME_EQUITIES,
    V53_THREE_SLEEVE_TWAP5_POLICY,
    Bar1m,
    ExecutionModelConfig,
    SessionTape,
    ThreeSleeveTwapPolicy,
    _CausalMarketHistory,
    allocate_side_waterfill,
    calculate_regulatory_fees_usd,
    load_jevdata_tapes,
    run_full_evaluation,
    run_replay,
    select_cluster_capped_pairs,
    verify_zero_lookahead,
)


def _make_flat_bars(price: float, volume: float = 100_000.0, minutes: int = 390) -> dict[int, Bar1m]:
    return {m: Bar1m(price, price * 1.002, price * 0.998, price, volume) for m in range(minutes)}


def _make_synthetic_tapes(num_days: int = 10, half_day_idx: int | None = None) -> list[SessionTape]:
    """Create deterministic synthetic multi-day tapes with dispersion across 14 names."""
    tapes: list[SessionTape] = []
    # 14 distinct daily return drifts so ranking is strictly non-degenerate
    base_prices = {s: 100.0 + i * 10.0 for i, s in enumerate(V53_SINGLE_NAME_EQUITIES)}
    for d_idx in range(num_days):
        date_str = f"2026-10-{d_idx + 1:02d}"
        sess_mins = 210 if half_day_idx is not None and d_idx == half_day_idx else 390
        iex_bars: dict[str, dict[int, Bar1m]] = {}
        sip_bars: dict[str, dict[int, Bar1m]] = {}
        for s_idx, sym in enumerate(V53_SINGLE_NAME_EQUITIES):
            p0 = base_prices[sym]
            # Alternating cross-sectional drifts to create clean daily ranges & rankings
            drift = ((s_idx - 6.5) / 1000.0) * (1.0 if d_idx % 2 == 0 else -1.0)
            imap: dict[int, Bar1m] = {}
            smap: dict[int, Bar1m] = {}
            for m in range(sess_mins):
                px = p0 * (1.0 + drift * (m / 60.0))
                bar = Bar1m(px, px * 1.003, px * 0.997, px * (1.0 + drift / 200.0), 50_000.0 + s_idx * 5_000.0)
                imap[m] = bar
                smap[m] = bar
            iex_bars[sym] = imap
            sip_bars[sym] = smap
            base_prices[sym] = imap[sess_mins - 1].close
        tapes.append(
            SessionTape(
                date=date_str,
                opening_equity_usd=DEFAULT_EQUITY_USD,
                session_minutes=sess_mins,
                iex_bars=iex_bars,
                sip_bars=sip_bars,
            )
        )
    return tapes


def test_policy_validation_and_stable_hashes() -> None:
    h_base = V53_THREE_SLEEVE_TWAP5_POLICY.policy_hash()
    assert len(h_base) == 64
    assert h_base == ThreeSleeveTwapPolicy().policy_hash()
    assert LIKE_RISK_1X_POLICY.policy_hash() != h_base
    assert LIKE_RISK_15X_POLICY.policy_hash() != h_base
    assert ONE_SHOT_TWAP1_CONTROL_POLICY.policy_hash() != h_base

    with pytest.raises(ValueError):
        ThreeSleeveTwapPolicy(schema_version="wrong")
    with pytest.raises(ValueError):
        ThreeSleeveTwapPolicy(gross_multiplier=0.0)
    with pytest.raises(ValueError):
        ThreeSleeveTwapPolicy(twap_slices=0)
    with pytest.raises(ValueError):
        ThreeSleeveTwapPolicy(power_hour_exit_lead_minutes=3, twap_slices=5)
    with pytest.raises(ValueError):
        ThreeSleeveTwapPolicy(min_stop_bps=300.0, max_stop_bps=200.0)
    with pytest.raises(ValueError):
        ExecutionModelConfig(depth_stress_mode="invalid")


def test_exact_regulatory_fees_q3_vs_q4_2026() -> None:
    # Pre-Q4 (2026-09-30): SEC + CAT + TAF (capped per order at $9.79)
    fee_q3 = calculate_regulatory_fees_usd(
        session_date="2026-09-30",
        sell_notional_usd=100_000.0,
        total_shares_both_sides=2_000,
        sell_order_shares=(1_000,),
    )
    # SEC = ceil(100000 * 0.206e-4 * 100)/100 = ceil(206.0)/100 = 2.06
    # CAT = ceil(2000 * 0.000003 * 100)/100 = ceil(0.6)/100 = 0.01
    # TAF = ceil(1000 * 0.000195 * 100)/100 = ceil(19.5)/100 = 0.20
    assert math.isclose(fee_q3, 2.27, abs_tol=1e-9)

    # TAF cap check on huge single sell order (100,000 sh -> $19.50 raw -> capped at $9.79)
    fee_q3_cap = calculate_regulatory_fees_usd(
        session_date="2026-09-15",
        sell_notional_usd=100_000.0,
        total_shares_both_sides=200_000,
        sell_order_shares=(100_000,),
    )
    # SEC = 2.06, CAT = 0.60, TAF = 9.79 -> 12.45
    assert math.isclose(fee_q3_cap, 12.45, abs_tol=1e-9)

    # Q4 (2026-10-01 onward): TAF is $0.00
    fee_q4 = calculate_regulatory_fees_usd(
        session_date="2026-10-01",
        sell_notional_usd=100_000.0,
        total_shares_both_sides=200_000,
        sell_order_shares=(100_000,),
    )
    assert math.isclose(fee_q4, 2.66, abs_tol=1e-9)


def test_cluster_caps_and_waterfill_allocator_invariants() -> None:
    # Top 3 scores are all SEMICONDUCTORS; cap of 2 forces 3rd pick to switch cluster
    cands = [
        ("NVDA", 5.0, 100.0, 10_000.0),
        ("AMD", 4.0, 100.0, 10_000.0),
        ("MU", 3.0, 100.0, 10_000.0),
        ("AAPL", 2.0, 100.0, 10_000.0),
        ("MSFT", -2.0, 100.0, 10_000.0),
        ("META", -3.0, 100.0, 10_000.0),
        ("GOOGL", -4.0, 100.0, 10_000.0),
        ("INTC", -5.0, 100.0, 10_000.0),
    ]
    longs, shorts = select_cluster_capped_pairs(cands, pairs_per_side=2, max_same_direction_per_cluster=2)
    assert [x[0] for x in longs] == ["NVDA", "AMD"]
    assert [x[0] for x in shorts] == ["INTC", "GOOGL"]

    # Stricter cap=1 forces cross-cluster diversification on both sides
    longs1, shorts1 = select_cluster_capped_pairs(cands, pairs_per_side=2, max_same_direction_per_cluster=1)
    assert [x[0] for x in longs1] == ["NVDA", "AAPL"]
    assert [x[0] for x in shorts1] == ["INTC", "GOOGL"]

    # Waterfill reallocates excess from thin COHR to liquid NVDA without exceeding caps
    pol = V53_THREE_SLEEVE_TWAP5_POLICY
    weights = allocate_side_waterfill(
        symbols=("COHR", "NVDA"),
        atrs={"COHR": 0.02, "NVDA": 0.02},
        trailing_dvs={"COHR": 1_000_000.0, "NVDA": 50_000_000.0},
        side_target_usd=80_000.0,
        equity_usd=DEFAULT_EQUITY_USD,
        policy=pol,
    )
    # COHR cap = max(4000, 0.001*1M)*5 = 20,000; remaining 60,000 flows to NVDA (cap = 74,324.62)
    assert math.isclose(weights["COHR"], 20_000.0, abs_tol=1e-6)
    assert math.isclose(weights["NVDA"], 60_000.0, abs_tol=1e-6)
    assert math.isclose(sum(weights.values()), 80_000.0, abs_tol=1e-6)


def test_stop_during_entry_twap_cancels_remaining_slices() -> None:
    tapes = _make_synthetic_tapes(num_days=8)
    # On session index 7, crash every long candidate on minute 3 (2nd slice of morning entry TWAP)
    target_tape = tapes[7]
    new_sip = {}
    for sym, smap in target_tape.sip_bars.items():
        mutated = dict(smap)
        base = smap[2].open
        mutated[3] = Bar1m(base, base * 1.15, base * 0.85, base, 50_000.0)
        new_sip[sym] = mutated
    tapes[7] = replace(target_tape, sip_bars=new_sip)

    res = run_replay(tapes, V53_THREE_SLEEVE_TWAP5_POLICY, ExecutionModelConfig(include_trade_details=True))
    morn_trades = [t for t in res.daily_results[7].trades if t.sleeve == MORNING_SLEEVE]
    assert len(morn_trades) == 4
    for t in morn_trades:
        assert t.stopped_out is True
        assert t.stop_minute == 3
        assert t.slices_filled == 2  # only minutes 2 and 3 filled; 4,5,6 cancelled!
        assert t.entry_end_minute == 3


def test_half_day_skips_midday_and_power_hour() -> None:
    tapes = _make_synthetic_tapes(num_days=9, half_day_idx=8)
    res = run_replay(tapes, V53_THREE_SLEEVE_TWAP5_POLICY, ExecutionModelConfig(include_trade_details=True))
    last = res.daily_results[8]
    assert last.session_minutes == 210
    sleeves_traded = {t.sleeve for t in last.trades}
    assert MORNING_SLEEVE in sleeves_traded
    assert MIDDAY_SLEEVE not in sleeves_traded
    assert POWER_HOUR_SLEEVE not in sleeves_traded


def test_missing_exit_bar_walks_forward_without_dropping_trade() -> None:
    tapes = _make_synthetic_tapes(num_days=8)
    target_tape = tapes[7]
    new_sip = {}
    for sym, smap in target_tape.sip_bars.items():
        mutated = dict(smap)
        # Drop exact exit bar minute 113..117; trade must still enter and exit at 118+
        for m in range(113, 118):
            mutated.pop(m, None)
        new_sip[sym] = mutated
    tapes[7] = replace(target_tape, sip_bars=new_sip)

    res = run_replay(tapes, V53_THREE_SLEEVE_TWAP5_POLICY, ExecutionModelConfig(include_trade_details=True))
    morn_trades = [t for t in res.daily_results[7].trades if t.sleeve == MORNING_SLEEVE]
    assert len(morn_trades) == 4
    for t in morn_trades:
        assert t.exit_start_minute >= 118


def test_daily_loss_halt_blocks_subsequent_sleeves() -> None:
    tapes = _make_synthetic_tapes(num_days=8)
    # Trigger a massive gap-through loss on session 7 morning so day_net <= -3% equity
    target_tape = tapes[7]
    new_sip = {}
    for sym, smap in target_tape.sip_bars.items():
        mutated = dict(smap)
        base = smap[2].open
        # Gap down 12% and up 12% on bar 3 -> guaranteed stop-through loss > 3%
        mutated[3] = Bar1m(base * 0.88, base * 1.12, base * 0.85, base, 50_000.0)
        new_sip[sym] = mutated
    tapes[7] = replace(target_tape, sip_bars=new_sip)

    # Very tight halt (10 bps) ensures immediate halt regardless of direction
    tight_policy = replace(V53_THREE_SLEEVE_TWAP5_POLICY, daily_halt_bps=10.0)
    res = run_replay(tapes, tight_policy, ExecutionModelConfig(include_trade_details=True))
    day = res.daily_results[7]
    assert day.halted is True
    assert {t.sleeve for t in day.trades} == {MORNING_SLEEVE}


def test_zero_lookahead_perturbation_invariance() -> None:
    tapes = _make_synthetic_tapes(num_days=12)
    check = verify_zero_lookahead(
        tapes, V53_THREE_SLEEVE_TWAP5_POLICY, ExecutionModelConfig(include_trade_details=True)
    )
    assert check["passed"] is True
    assert check["checked_sessions"] == 3


def test_runs_on_fresh_bar_only_directory(tmp_path: Path) -> None:
    """Prove the engine runs cleanly with only iex/ and sip/ (no sessions/paper/signals)."""
    iex_dir = tmp_path / "iex"
    sip_dir = tmp_path / "sip"
    iex_dir.mkdir()
    sip_dir.mkdir()
    tapes = _make_synthetic_tapes(num_days=9)
    for tape in tapes:
        iex_payload = {
            sym: {str(m): [b.open, b.high, b.low, b.close, b.volume] for m, b in smap.items()}
            for sym, smap in tape.iex_bars.items()
        }
        sip_payload = {
            sym: {str(m): [b.open, b.high, b.low, b.close, b.volume] for m, b in smap.items()}
            for sym, smap in tape.sip_bars.items()
        }
        (iex_dir / f"{tape.date}.json").write_text(json.dumps(iex_payload), encoding="utf-8")
        (sip_dir / f"{tape.date}.json").write_text(json.dumps(sip_payload), encoding="utf-8")

    loaded = load_jevdata_tapes(tmp_path)
    assert len(loaded) == 9
    report = run_full_evaluation(tmp_path, include_trade_details=True, include_stress_suite=True)
    assert report["data_summary"]["sessions"] == 9
    assert report["zero_lookahead_check"]["passed"] is True
    assert len(report["daily_net"]) == 9
    assert len(report["trades"]) > 0
    assert report["stress_suite"]["depth_stress"]["status"] == "unavailable"
    assert "twap5_p50_cap" not in report["stress_suite"]["depth_stress"]


def test_stop_remains_active_during_exit_twap() -> None:
    tapes = _make_synthetic_tapes(num_days=8)
    target_tape = tapes[7]
    new_sip = {}
    for sym, smap in target_tape.sip_bars.items():
        mutated = dict(smap)
        base = smap[113].open
        # First exit bar opens flat, drops -10% / +10% intrabar, closes flat; later exit opens stay flat
        mutated[113] = Bar1m(base, base * 1.10, base * 0.90, base, 50_000.0)
        new_sip[sym] = mutated
    tapes[7] = replace(target_tape, sip_bars=new_sip)

    res = run_replay(tapes, V53_THREE_SLEEVE_TWAP5_POLICY, ExecutionModelConfig(include_trade_details=True))
    morn_trades = [t for t in res.daily_results[7].trades if t.sleeve == MORNING_SLEEVE]
    assert len(morn_trades) == 4
    for t in morn_trades:
        assert t.stopped_out is True
        assert t.stop_minute == 113


def test_participation_caps_match_long_and_short_notionals() -> None:
    tapes = _make_synthetic_tapes(num_days=8)
    target_tape = tapes[7]
    # First discover which morning symbols are selected as longs on session 7
    base_res = run_replay(tapes, V53_THREE_SLEEVE_TWAP5_POLICY, ExecutionModelConfig(include_trade_details=True))
    morn_longs = {t.symbol for t in base_res.daily_results[7].trades if t.sleeve == MORNING_SLEEVE and t.side == 1}
    assert len(morn_longs) == 2

    # Drastically shrink prior 5m volume on long candidates only
    new_sip = {}
    for sym, smap in target_tape.sip_bars.items():
        mutated = dict(smap)
        if sym in morn_longs:
            for m in (0, 1):
                b = mutated[m]
                mutated[m] = Bar1m(b.open, b.high, b.low, b.close, 1_000.0)
        new_sip[sym] = mutated
    tapes[7] = replace(target_tape, sip_bars=new_sip)

    res = run_replay(tapes, V53_THREE_SLEEVE_TWAP5_POLICY, ExecutionModelConfig(include_trade_details=True))
    morn_trades = [t for t in res.daily_results[7].trades if t.sleeve == MORNING_SLEEVE]
    long_n = sum(t.entry_notional_usd for t in morn_trades if t.side == 1)
    short_n = sum(t.entry_notional_usd for t in morn_trades if t.side == -1)
    assert long_n > 0.0 and short_n > 0.0
    # Matched before execution, so sides stay dollar-neutral within rounding of whole shares
    assert abs(long_n - short_n) / max(long_n, short_n) < 0.03


def test_unavailable_exit_bars_raise_value_error() -> None:
    tapes = _make_synthetic_tapes(num_days=8)
    target_tape = tapes[7]
    # Drop all SIP bars from minute 113 onward so no valid exit exists
    new_sip = {sym: {m: b for m, b in smap.items() if m < 113} for sym, smap in target_tape.sip_bars.items()}
    tapes[7] = replace(target_tape, sip_bars=new_sip)

    with pytest.raises(ValueError, match="Unavailable exit bar"):
        run_replay(tapes, V53_THREE_SLEEVE_TWAP5_POLICY, ExecutionModelConfig(include_trade_details=True))


def test_contemporaneous_halt_avoids_false_trigger_on_correlated_hedged_wicks() -> None:
    tapes = _make_synthetic_tapes(num_days=8)
    target_tape = tapes[7]
    # Correlated flat-open/close wide wicks (O=C, H=+4%, L=-4%) on identical paths must NOT trip 3% halt
    wick_sip = {}
    for sym, smap in target_tape.sip_bars.items():
        mutated = dict(smap)
        base = smap[2].open
        for m in range(2, 118):
            mutated[m] = Bar1m(base, base * 1.04, base * 0.96, base, 50_000.0)
        wick_sip[sym] = mutated
    wick_tapes = [*tapes[:7], replace(target_tape, sip_bars=wick_sip)]
    wide_stop_pol = replace(V53_THREE_SLEEVE_TWAP5_POLICY, min_stop_bps=500.0, max_stop_bps=500.0)
    wick_res = run_replay(wick_tapes, wide_stop_pol, ExecutionModelConfig(include_trade_details=True))
    assert wick_res.daily_results[7].halted is False

    # Discover morning longs/shorts, then apply a genuine contemporaneous -4% long / +4% short close at m=10
    base_res = run_replay(tapes, wide_stop_pol, ExecutionModelConfig(include_trade_details=True))
    morn_sides = {t.symbol: t.side for t in base_res.daily_results[7].trades if t.sleeve == MORNING_SLEEVE}
    adv_sip = {}
    for sym, smap in target_tape.sip_bars.items():
        mutated = dict(smap)
        base = smap[2].open
        side = morn_sides.get(sym, 0)
        if side != 0:
            adverse_close = base * (1.0 - side * 0.04)
            mutated[10] = Bar1m(base, max(base, adverse_close), min(base, adverse_close), adverse_close, 50_000.0)
            mutated[11] = Bar1m(base, base * 1.001, base * 0.999, base, 50_000.0)
        adv_sip[sym] = mutated
    adv_tapes = [*tapes[:7], replace(target_tape, sip_bars=adv_sip)]
    adv_res = run_replay(adv_tapes, wide_stop_pol, ExecutionModelConfig(include_trade_details=True))
    day = adv_res.daily_results[7]
    assert day.halted is True
    assert {t.sleeve for t in day.trades} == {MORNING_SLEEVE}
    assert all(t.exit_end_minute == 10 for t in day.trades)


def test_existing_stop_checked_before_adding_next_entry_slice() -> None:
    tapes = _make_synthetic_tapes(num_days=8)
    target_tape = tapes[7]
    # First slice at $100 (m=2), subsequent bars flat at $98 (long) / $102 (short)
    # 150bp stop is already breached at m=3 open BEFORE adding slice 2
    base_res = run_replay(tapes, V53_THREE_SLEEVE_TWAP5_POLICY, ExecutionModelConfig(slip_bps=0.0))
    morn_sides = {t.symbol: t.side for t in base_res.daily_results[7].trades if t.sleeve == MORNING_SLEEVE}
    new_sip = {}
    for sym, smap in target_tape.sip_bars.items():
        mutated = dict(smap)
        side = morn_sides.get(sym, 0)
        if side != 0:
            mutated[2] = Bar1m(100.0, 100.0, 100.0, 100.0, 50_000.0)
            breach_px = 98.0 if side == 1 else 102.0
            for m in range(3, 120):
                mutated[m] = Bar1m(breach_px, breach_px, breach_px, breach_px, 50_000.0)
        new_sip[sym] = mutated
    tapes[7] = replace(target_tape, sip_bars=new_sip)

    stop_150_pol = replace(V53_THREE_SLEEVE_TWAP5_POLICY, min_stop_bps=150.0, max_stop_bps=150.0)
    res = run_replay(
        tapes,
        stop_150_pol,
        ExecutionModelConfig(slip_bps=0.0, stop_slip_bps=0.0, include_trade_details=True),
    )
    morn_trades = [t for t in res.daily_results[7].trades if t.sleeve == MORNING_SLEEVE]
    assert len(morn_trades) == 4
    for t in morn_trades:
        assert t.stopped_out is True
        assert t.stop_minute == 3
        assert t.slices_filled == 1


def test_delayed_exit_prevents_overlapping_next_sleeve() -> None:
    tapes = _make_synthetic_tapes(num_days=8)
    target_tape = tapes[7]
    # Drop SIP bars 113..120 so morning exit finishes at >= 121, overlapping midday start (120)
    new_sip = {
        sym: {m: b for m, b in smap.items() if not (113 <= m <= 120)} for sym, smap in target_tape.sip_bars.items()
    }
    tapes[7] = replace(target_tape, sip_bars=new_sip)

    res = run_replay(tapes, V53_THREE_SLEEVE_TWAP5_POLICY, ExecutionModelConfig(include_trade_details=True))
    sleeves_traded = {t.sleeve for t in res.daily_results[7].trades}
    assert MORNING_SLEEVE in sleeves_traded
    assert MIDDAY_SLEEVE not in sleeves_traded
    assert POWER_HOUR_SLEEVE in sleeves_traded


def test_session_opening_equity_used_for_sizing_and_halt() -> None:
    tapes = _make_synthetic_tapes(num_days=8)
    tapes[7] = replace(tapes[7], opening_equity_usd=10_000.0)

    res = run_replay(tapes, V53_THREE_SLEEVE_TWAP5_POLICY, ExecutionModelConfig(include_trade_details=True))
    day = res.daily_results[7]
    assert math.isclose(day.opening_equity_usd, 10_000.0, abs_tol=1e-9)
    morn_gross = sum(t.entry_notional_usd for t in day.trades if t.sleeve == MORNING_SLEEVE)
    assert 0.0 < morn_gross <= 18_000.0 + 50.0  # slight rounding/slip tolerance on fill notional


def test_trailing_liquidity_uses_median_not_mean() -> None:
    history = _CausalMarketHistory(("NVDA",), atr_lookback=10, atr_floor=0.005)
    for d_idx in range(10):
        # 9 sessions at $1M/min DV, 1 outlier session at $1B/min DV
        vol = 10_000_000.0 if d_idx == 9 else 10_000.0
        bars = {"NVDA": _make_flat_bars(price=100.0, volume=vol, minutes=10)}
        history.record_completed_session(
            SessionTape(
                date=f"2026-10-{d_idx + 1:02d}",
                opening_equity_usd=DEFAULT_EQUITY_USD,
                session_minutes=10,
                iex_bars=bars,
                sip_bars=bars,
            )
        )
    med_dv = history.trailing_median_1m_dv("NVDA")
    assert med_dv is not None
    assert math.isclose(med_dv, 1_000_000.0, rel_tol=1e-6)


def test_actual_entry_price_jump_respects_notional_caps() -> None:
    tapes = _make_synthetic_tapes(num_days=8)
    target_tape = tapes[7]
    # Jump all morning SIP execution prices to 110% of pre-decision IEX reference
    new_sip = {}
    for sym, smap in target_tape.sip_bars.items():
        ref_px = target_tape.iex_bars[sym][1].close
        mutated = dict(smap)
        for m in range(2, 120):
            jp = ref_px * 1.10
            mutated[m] = Bar1m(jp, jp * 1.001, jp * 0.999, jp, 50_000.0)
        new_sip[sym] = mutated
    tapes[7] = replace(target_tape, sip_bars=new_sip)

    res = run_replay(
        tapes,
        V53_THREE_SLEEVE_TWAP5_POLICY,
        ExecutionModelConfig(slip_bps=0.0, include_trade_details=True),
    )
    morn_trades = [t for t in res.daily_results[7].trades if t.sleeve == MORNING_SLEEVE]
    assert len(morn_trades) == 4
    total_gross = sum(t.entry_notional_usd for t in morn_trades)
    max_gross = min(DEFAULT_EQUITY_USD * V53_THREE_SLEEVE_TWAP5_POLICY.gross_multiplier, 180_000.0)
    assert total_gross <= max_gross + 1e-6


def test_empty_signals_json_reports_depth_stress_unavailable(tmp_path: Path) -> None:
    iex_dir = tmp_path / "iex"
    sip_dir = tmp_path / "sip"
    iex_dir.mkdir()
    sip_dir.mkdir()
    for tape in _make_synthetic_tapes(num_days=9):
        iex_payload = {
            sym: {str(m): [b.open, b.high, b.low, b.close, b.volume] for m, b in smap.items()}
            for sym, smap in tape.iex_bars.items()
        }
        sip_payload = {
            sym: {str(m): [b.open, b.high, b.low, b.close, b.volume] for m, b in smap.items()}
            for sym, smap in tape.sip_bars.items()
        }
        (iex_dir / f"{tape.date}.json").write_text(json.dumps(iex_payload), encoding="utf-8")
        (sip_dir / f"{tape.date}.json").write_text(json.dumps(sip_payload), encoding="utf-8")
    (tmp_path / "signals.json").write_text("[]", encoding="utf-8")

    report = run_full_evaluation(tmp_path, include_trade_details=False, include_stress_suite=True)
    assert report["stress_suite"]["depth_stress"]["status"] == "unavailable"


def test_truncated_regular_session_fails_closed_not_half_day(tmp_path: Path) -> None:
    iex_dir = tmp_path / "iex"
    sip_dir = tmp_path / "sip"
    iex_dir.mkdir()
    sip_dir.mkdir()
    tapes = _make_synthetic_tapes(num_days=8)
    for idx, tape in enumerate(tapes):
        cutoff = 210 if idx == 7 else 390
        iex_payload = {
            sym: {str(m): [b.open, b.high, b.low, b.close, b.volume] for m, b in smap.items() if m < cutoff}
            for sym, smap in tape.iex_bars.items()
        }
        sip_payload = {
            sym: {str(m): [b.open, b.high, b.low, b.close, b.volume] for m, b in smap.items() if m < cutoff}
            for sym, smap in tape.sip_bars.items()
        }
        (iex_dir / f"{tape.date}.json").write_text(json.dumps(iex_payload), encoding="utf-8")
        (sip_dir / f"{tape.date}.json").write_text(json.dumps(sip_payload), encoding="utf-8")

    loaded = load_jevdata_tapes(tmp_path)
    assert loaded[7].session_minutes == 390
    with pytest.raises(ValueError, match="Unavailable exit bar"):
        run_replay(loaded, V53_THREE_SLEEVE_TWAP5_POLICY, ExecutionModelConfig(include_trade_details=True))


def test_sleeve_attribution_matches_fallback_period_boundaries(tmp_path: Path) -> None:
    iex_dir = tmp_path / "iex"
    sip_dir = tmp_path / "sip"
    iex_dir.mkdir()
    sip_dir.mkdir()
    for tape in _make_synthetic_tapes(num_days=9):
        iex_payload = {
            sym: {str(m): [b.open, b.high, b.low, b.close, b.volume] for m, b in smap.items()}
            for sym, smap in tape.iex_bars.items()
        }
        sip_payload = {
            sym: {str(m): [b.open, b.high, b.low, b.close, b.volume] for m, b in smap.items()}
            for sym, smap in tape.sip_bars.items()
        }
        (iex_dir / f"{tape.date}.json").write_text(json.dumps(iex_payload), encoding="utf-8")
        (sip_dir / f"{tape.date}.json").write_text(json.dumps(sip_payload), encoding="utf-8")

    report = run_full_evaluation(tmp_path, include_trade_details=False, include_stress_suite=False)
    daily = report["daily_net"]
    # First period fallback is the first 4 sessions (dates[:4]), last period is final 5 (dates[4:])
    attr = report["primary"]["sleeve_attribution_before_fees"]
    for sl_name in (MORNING_SLEEVE, MIDDAY_SLEEVE, POWER_HOUR_SLEEVE):
        exp_first = round(sum(r["sleeve_net_before_fees_usd"][sl_name] for r in daily[:4]) / 4, 2)
        exp_last = round(sum(r["sleeve_net_before_fees_usd"][sl_name] for r in daily[4:]) / 5, 2)
        assert math.isclose(attr[sl_name]["first_per_day_usd"], exp_first, abs_tol=1e-2)
        assert math.isclose(attr[sl_name]["last_per_day_usd"], exp_last, abs_tol=1e-2)
    assert any(attr[sl]["first_per_day_usd"] != 0.0 for sl in (MORNING_SLEEVE, MIDDAY_SLEEVE, POWER_HOUR_SLEEVE))


def test_waterfill_redistributes_clipped_excess_to_remaining_capacity() -> None:
    pol = replace(V53_THREE_SLEEVE_TWAP5_POLICY, pairs_per_side=3, max_symbol_weight=0.35)
    weights = allocate_side_waterfill(
        symbols=("COHR", "MRVL", "NVDA"),
        atrs={"COHR": 0.02, "MRVL": 0.02, "NVDA": 0.02},
        trailing_dvs={"COHR": 4_000_000.0, "MRVL": 6_400_000.0, "NVDA": 16_000_000.0},
        side_target_usd=90_000.0,
        equity_usd=100_000.0,
        policy=pol,
    )
    assert math.isclose(weights["COHR"], 20_000.0, abs_tol=1e-6)
    assert math.isclose(weights["MRVL"], 32_000.0, abs_tol=1e-6)
    assert math.isclose(weights["NVDA"], 35_000.0, abs_tol=1e-6)

    # When NVDA has spare room ($40k cap), clipped excess ($3k) from MRVL must flow into NVDA
    pol_room = replace(V53_THREE_SLEEVE_TWAP5_POLICY, pairs_per_side=3, max_symbol_weight=0.40)
    weights_room = allocate_side_waterfill(
        symbols=("COHR", "MRVL", "NVDA"),
        atrs={"COHR": 0.02, "MRVL": 0.02, "NVDA": 0.02},
        trailing_dvs={"COHR": 4_000_000.0, "MRVL": 6_400_000.0, "NVDA": 16_000_000.0},
        side_target_usd=90_000.0,
        equity_usd=100_000.0,
        policy=pol_room,
    )
    assert math.isclose(weights_room["COHR"], 20_000.0, abs_tol=1e-6)
    assert math.isclose(weights_room["MRVL"], 32_000.0, abs_tol=1e-6)
    assert math.isclose(weights_room["NVDA"], 38_000.0, abs_tol=1e-6)
    assert math.isclose(sum(weights_room.values()), 90_000.0, abs_tol=1e-6)


def test_missing_entry_bars_fail_closed() -> None:
    tapes = _make_synthetic_tapes(num_days=8)
    target_tape = tapes[7]
    base_res = run_replay(tapes, V53_THREE_SLEEVE_TWAP5_POLICY, ExecutionModelConfig(include_trade_details=True))
    morn_longs = {t.symbol for t in base_res.daily_results[7].trades if t.sleeve == MORNING_SLEEVE and t.side == 1}
    new_sip = {
        sym: ({m: b for m, b in smap.items() if not (2 <= m <= 6)} if sym in morn_longs else smap)
        for sym, smap in target_tape.sip_bars.items()
    }
    tapes[7] = replace(target_tape, sip_bars=new_sip)

    with pytest.raises(ValueError, match="Unavailable entry bars"):
        run_replay(tapes, V53_THREE_SLEEVE_TWAP5_POLICY, ExecutionModelConfig(include_trade_details=True))


def test_depth_cap_enforced_per_slice_on_price_jump() -> None:
    tapes = _make_synthetic_tapes(num_days=8)
    target_tape = tapes[7]
    new_sip = {}
    for sym, smap in target_tape.sip_bars.items():
        ref_px = target_tape.iex_bars[sym][1].close
        mutated = dict(smap)
        for m in range(2, 120):
            jp = ref_px * 1.10
            mutated[m] = Bar1m(jp, jp * 1.001, jp * 0.999, jp, 50_000.0)
        new_sip[sym] = mutated
    tapes[7] = replace(target_tape, sip_bars=new_sip)
    p50_depths = {sym: 4_000.0 for sym in V53_SINGLE_NAME_EQUITIES}

    pol = replace(
        V53_THREE_SLEEVE_TWAP5_POLICY,
        morning_min_warmup_days=7,
        midday_enabled=False,
        power_hour_enabled=False,
    )
    res = run_replay(
        tapes,
        pol,
        ExecutionModelConfig(depth_stress_mode="p50", slip_bps=0.0, include_trade_details=True),
        p50_depth_table=p50_depths,
    )
    assert res.stopped_trades == 0
    assert res.max_slice_to_depth_ratio is not None
    assert res.max_slice_to_depth_ratio <= 1.0 + 1e-6


def test_depth_cap_enforced_on_scheduled_exit_slices() -> None:
    tapes = _make_synthetic_tapes(num_days=8)
    target_tape = tapes[7]
    base_res = run_replay(tapes, V53_THREE_SLEEVE_TWAP5_POLICY, ExecutionModelConfig(include_trade_details=True))
    morn_sides = {t.symbol: t.side for t in base_res.daily_results[7].trades if t.sleeve == MORNING_SLEEVE}
    # Enter at IEX reference price, exit opens jump +20% favorably so 5x $4k entry becomes ~$24k (>5 exit slices!)
    new_sip = {}
    for sym, smap in target_tape.sip_bars.items():
        mutated = dict(smap)
        side = morn_sides.get(sym, 0)
        if side != 0:
            ep = target_tape.iex_bars[sym][1].close
            for m in range(2, 113):
                mutated[m] = Bar1m(ep, ep * 1.001, ep * 0.999, ep, 50_000.0)
            px = ep * (1.0 + 0.20 * side)
            for m in range(113, 130):
                mutated[m] = Bar1m(px, px * 1.001, px * 0.999, px, 50_000.0)
        new_sip[sym] = mutated
    tapes[7] = replace(target_tape, sip_bars=new_sip)
    p50_depths = {sym: 4_000.0 for sym in V53_SINGLE_NAME_EQUITIES}

    pol = replace(
        V53_THREE_SLEEVE_TWAP5_POLICY,
        morning_min_warmup_days=7,
        midday_enabled=False,
        power_hour_enabled=False,
    )
    res = run_replay(
        tapes,
        pol,
        ExecutionModelConfig(depth_stress_mode="p50", slip_bps=0.0, include_trade_details=True),
        p50_depth_table=p50_depths,
    )
    assert res.stopped_trades == 0
    assert res.max_slice_to_depth_ratio is not None
    assert res.max_slice_to_depth_ratio <= 1.0 + 1e-6
    morn_trades = [t for t in res.daily_results[7].trades if t.sleeve == MORNING_SLEEVE]
    assert any(t.exit_end_minute >= 118 for t in morn_trades)


def test_paper_benchmark_uses_observed_session_count(tmp_path: Path) -> None:
    iex_dir = tmp_path / "iex"
    sip_dir = tmp_path / "sip"
    iex_dir.mkdir()
    sip_dir.mkdir()
    for tape in _make_synthetic_tapes(num_days=9):
        iex_payload = {
            sym: {str(m): [b.open, b.high, b.low, b.close, b.volume] for m, b in smap.items()}
            for sym, smap in tape.iex_bars.items()
        }
        sip_payload = {
            sym: {str(m): [b.open, b.high, b.low, b.close, b.volume] for m, b in smap.items()}
            for sym, smap in tape.sip_bars.items()
        }
        (iex_dir / f"{tape.date}.json").write_text(json.dumps(iex_payload), encoding="utf-8")
        (sip_dir / f"{tape.date}.json").write_text(json.dumps(sip_payload), encoding="utf-8")
    (tmp_path / "paper.json").write_text(
        json.dumps({"2026-10-08": ["bayn.jev.protocol.v44", 100.0], "2026-10-09": ["bayn.jev.protocol.v44", 200.0]}),
        encoding="utf-8",
    )

    report = run_full_evaluation(tmp_path, include_trade_details=False, include_stress_suite=False)
    ds = report["data_summary"]
    assert math.isclose(ds["recent_14_paper_total_usd"], 300.0, abs_tol=1e-9)
    assert math.isclose(ds["recent_14_paper_per_day_usd"], 150.0, abs_tol=1e-9)
    assert math.isclose(ds["target_10x_per_day_usd"], 1500.0, abs_tol=1e-9)


def test_paper_comparison_restricts_to_observed_replay_dates(tmp_path: Path) -> None:
    iex_dir = tmp_path / "iex"
    sip_dir = tmp_path / "sip"
    iex_dir.mkdir()
    sip_dir.mkdir()
    for tape in _make_synthetic_tapes(num_days=9):
        iex_payload = {
            sym: {str(m): [b.open, b.high, b.low, b.close, b.volume] for m, b in smap.items()}
            for sym, smap in tape.iex_bars.items()
        }
        sip_payload = {
            sym: {str(m): [b.open, b.high, b.low, b.close, b.volume] for m, b in smap.items()}
            for sym, smap in tape.sip_bars.items()
        }
        (iex_dir / f"{tape.date}.json").write_text(json.dumps(iex_payload), encoding="utf-8")
        (sip_dir / f"{tape.date}.json").write_text(json.dumps(sip_payload), encoding="utf-8")
    (tmp_path / "paper.json").write_text(
        json.dumps({"2026-10-09": ["bayn.jev.protocol.v44", 200.0], "2026-12-31": ["bayn.jev.protocol.v44", 100.0]}),
        encoding="utf-8",
    )

    report = run_full_evaluation(tmp_path, include_trade_details=False, include_stress_suite=False)
    ds = report["data_summary"]
    assert ds["recent_14_jev_dates"] == ["2026-10-09"]
    assert math.isclose(ds["recent_14_paper_total_usd"], 200.0, abs_tol=1e-9)
    assert math.isclose(ds["recent_14_paper_per_day_usd"], 200.0, abs_tol=1e-9)
    assert report["primary"]["periods"]["recent_14_jev"]["days"] == 1


def test_walk_book_impact_applies_to_protective_liquidations() -> None:
    tapes = _make_synthetic_tapes(num_days=8)
    target_tape = tapes[7]
    # Trigger protective stop at m=10 after all 5 entry slices fill (~$20k position vs $4k depth)
    base_res = run_replay(tapes, V53_THREE_SLEEVE_TWAP5_POLICY, ExecutionModelConfig(include_trade_details=True))
    morn_sides = {t.symbol: t.side for t in base_res.daily_results[7].trades if t.sleeve == MORNING_SLEEVE}
    new_sip = {}
    for sym, smap in target_tape.sip_bars.items():
        mutated = dict(smap)
        side = morn_sides.get(sym, 0)
        if side != 0:
            ep = smap[2].open
            for m in range(2, 10):
                mutated[m] = Bar1m(ep, ep * 1.001, ep * 0.999, ep, 50_000.0)
            stop_bar = (
                Bar1m(ep, ep * 1.001, ep * 0.97, ep, 50_000.0)
                if side == 1
                else Bar1m(ep, ep * 1.03, ep * 0.999, ep, 50_000.0)
            )
            mutated[10] = stop_bar
        new_sip[sym] = mutated
    tapes[7] = replace(target_tape, sip_bars=new_sip)
    pol = replace(V53_THREE_SLEEVE_TWAP5_POLICY, min_stop_bps=150.0, max_stop_bps=150.0)
    p50 = {sym: 4_000.0 for sym in V53_SINGLE_NAME_EQUITIES}

    res_low = run_replay(
        tapes,
        pol,
        ExecutionModelConfig(
            depth_stress_mode="walk",
            walk_impact_bps_per_excess_depth=2.0,
            include_trade_details=True,
        ),
        p50_depth_table=p50,
    )
    res_high = run_replay(
        tapes,
        pol,
        ExecutionModelConfig(
            depth_stress_mode="walk",
            walk_impact_bps_per_excess_depth=100.0,
            include_trade_details=True,
        ),
        p50_depth_table=p50,
    )
    assert res_low.max_slice_to_depth_ratio is not None
    assert res_low.max_slice_to_depth_ratio > 2.0
    assert res_high.daily_results[7].slip_cost_usd > res_low.daily_results[7].slip_cost_usd


def test_depth_cap_enforced_on_protective_liquidations() -> None:
    tapes = _make_synthetic_tapes(num_days=8)
    target_tape = tapes[7]
    base_res = run_replay(tapes, V53_THREE_SLEEVE_TWAP5_POLICY, ExecutionModelConfig(include_trade_details=True))
    morn_sides = {t.symbol: t.side for t in base_res.daily_results[7].trades if t.sleeve == MORNING_SLEEVE}
    new_sip = {}
    for sym, smap in target_tape.sip_bars.items():
        mutated = dict(smap)
        side = morn_sides.get(sym, 0)
        if side != 0:
            ep = smap[2].open
            for m in range(2, 10):
                mutated[m] = Bar1m(ep, ep * 1.001, ep * 0.999, ep, 50_000.0)
            stop_px = ep * (1.0 - side * 0.03)
            for m in range(10, 20):
                mutated[m] = Bar1m(stop_px, stop_px * 1.001, stop_px * 0.999, stop_px, 50_000.0)
        new_sip[sym] = mutated
    tapes[7] = replace(target_tape, sip_bars=new_sip)
    pol = replace(
        V53_THREE_SLEEVE_TWAP5_POLICY,
        min_stop_bps=150.0,
        max_stop_bps=150.0,
        morning_min_warmup_days=7,
        midday_enabled=False,
        power_hour_enabled=False,
    )
    p50 = {sym: 4_000.0 for sym in V53_SINGLE_NAME_EQUITIES}

    res = run_replay(
        tapes,
        pol,
        ExecutionModelConfig(depth_stress_mode="p50", include_trade_details=True),
        p50_depth_table=p50,
    )
    assert res.max_slice_to_depth_ratio is not None
    assert res.max_slice_to_depth_ratio <= 1.0 + 1e-6
    morn_trades = [t for t in res.daily_results[7].trades if t.sleeve == MORNING_SLEEVE]
    assert all(t.stopped_out for t in morn_trades)
    assert all(t.exit_end_minute > t.stop_minute for t in morn_trades if t.stop_minute is not None)
