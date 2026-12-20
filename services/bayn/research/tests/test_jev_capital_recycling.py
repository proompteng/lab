"""Pure-synthetic unit tests for bayn_research.jev.capital_recycling (no external dataset needed)."""

from __future__ import annotations

import json
from pathlib import Path

import numpy as np
import pytest

from bayn_research.jev.capital_recycling import (
    PDT_DISCLOSED_TWO_WAVE_RECYCLED_POLICY,
    RISK_V6_TWO_WAVE_RECYCLED_POLICY,
    SYM_IDX,
    V52_MORNING_CONTROL_POLICY,
    V52_SYMBOLS,
    V52_TWO_WAVE_RECYCLED_POLICY,
    CapitalRecyclingPolicy,
    ExecutionConfig,
    ReplacementPolicy,
    RiskEnvelope,
    SessionTape,
    WaveSpec,
    calc_round_trip_fees,
    evaluate_replacement_opportunity,
    load_jevdata_sessions,
    paired_day_block_bootstrap,
    policy_hash,
    run_multiwave_backtest,
    run_signal_stream_replacement_replay,
    simulate_session,
)


def _make_tape(
    date: str,
    length: int = 390,
    opening_equity: float = 93_000.0,
    base_price: float = 100.0,
    volume: float = 100_000.0,
) -> SessionTape:
    sip = np.full((len(V52_SYMBOLS), length, 5), np.nan, dtype=np.float64)
    iex = np.full((len(V52_SYMBOLS), length, 5), np.nan, dtype=np.float64)
    for idx in range(len(V52_SYMBOLS)):
        sip[idx, :, 0] = base_price
        sip[idx, :, 1] = base_price * 1.001
        sip[idx, :, 2] = base_price * 0.999
        sip[idx, :, 3] = base_price
        sip[idx, :, 4] = volume
        iex[idx] = sip[idx]
    return SessionTape(
        date=date,
        length_minutes=length,
        opening_equity=opening_equity,
        sip=sip,
        iex=iex,
        iex_close_ffill=iex[:, :, 3].copy(),
    )


def _set_symbol_price(tape: SessionTape, sym: str, price: float, volume: float | None = None) -> None:
    idx = SYM_IDX[sym]
    tape.sip[idx, :, 0] = price
    tape.sip[idx, :, 1] = price * 1.001
    tape.sip[idx, :, 2] = price * 0.999
    tape.sip[idx, :, 3] = price
    if volume is not None:
        tape.sip[idx, :, 4] = volume
    tape.iex[idx] = tape.sip[idx]
    tape.iex_close_ffill[idx] = price


def test_policy_validation_and_hash_determinism() -> None:
    hashes = {
        policy_hash(p)
        for p in (
            V52_MORNING_CONTROL_POLICY,
            V52_TWO_WAVE_RECYCLED_POLICY,
            RISK_V6_TWO_WAVE_RECYCLED_POLICY,
            PDT_DISCLOSED_TWO_WAVE_RECYCLED_POLICY,
        )
    }
    assert len(hashes) == 4
    assert all(len(h) == 64 for h in hashes)
    assert policy_hash(V52_TWO_WAVE_RECYCLED_POLICY) == policy_hash(V52_TWO_WAVE_RECYCLED_POLICY)

    with pytest.raises(ValueError, match="ascending"):
        WaveSpec("BAD", "FOLLOW_MOVE", (20, 20), 60, 50.0)
    with pytest.raises(ValueError, match="unique"):
        w = WaveSpec("DUP", "FOLLOW_MOVE", (15,), 60, 50.0)
        CapitalRecyclingPolicy(
            "bayn.jev-capital-recycling-policy.v1",
            "dup",
            (w, w),
            RiskEnvelope(),
            ReplacementPolicy(),
        )
    with pytest.raises(ValueError, match="stop bps"):
        RiskEnvelope(min_stop_bps=400.0, max_stop_bps=200.0)


def test_taf_fee_cap() -> None:
    fees = calc_round_trip_fees(100_000, 10.0)
    expected = 100_000 * 0.0000265 * 2.0 + 8.30 + 1_000_000.0 * 0.0000278
    assert math_close(fees, expected)


def math_close(a: float, b: float, tol: float = 1e-6) -> bool:
    return abs(a - b) <= tol


def test_multiwave_reuses_capital_without_exceeding_gross_cap() -> None:
    prev = _make_tape("2026-10-14", base_price=100.0)
    curr = _make_tape("2026-10-15", base_price=100.0)
    _set_symbol_price(curr, "COHR", 103.0)
    _set_symbol_price(curr, "AMD", 97.0)
    res = simulate_session(V52_TWO_WAVE_RECYCLED_POLICY, prev, curr, ExecutionConfig(slip_bps_per_side=2.0))
    w1 = [t for t in res.trades if t.wave_id == "W1_MORNING_DRIFT"]
    w2 = [t for t in res.trades if t.wave_id == "W2_POWER_HOUR_UNWIND"]
    assert len(w1) > 0 and len(w2) > 0
    assert max(t.exit_minute for t in w1) < min(t.entry_minute for t in w2)
    assert res.peak_gross_usd <= 93_000.0 * 1.5 + 1e-6
    assert res.turnover_usd / (2.0 * 93_000.0) > 0.5
    assert res.skipped_waves == ()


def test_zero_lookahead_and_prior_bar_participation_cap() -> None:
    prev = _make_tape("2026-10-14", base_price=100.0)
    curr_a = _make_tape("2026-10-15", base_price=100.0)
    curr_b = _make_tape("2026-10-15", base_price=100.0)
    _set_symbol_price(curr_a, "COHR", 102.0, volume=100.0)
    _set_symbol_price(curr_b, "COHR", 102.0, volume=100.0)
    # Mutate future bar 15 volume dramatically (signal minute is 14 -> prior bar vol is 100 -> 25 shares).
    idx = SYM_IDX["COHR"]
    curr_b.sip[idx, 15, 4] = 1.0
    curr_b.iex[idx, 15, 4] = 1.0
    policy = CapitalRecyclingPolicy(
        schema_version="bayn.jev-capital-recycling-policy.v1",
        name="single_tranche",
        waves=(WaveSpec("W1", "FOLLOW_MOVE", (15,), 60, 50.0),),
        risk=RiskEnvelope(participation_cap=0.25),
        replacement=ReplacementPolicy(enabled=False),
    )
    ra = simulate_session(policy, prev, curr_a, ExecutionConfig(slip_bps_per_side=2.0))
    rb = simulate_session(policy, prev, curr_b, ExecutionConfig(slip_bps_per_side=2.0))
    assert ra.trades[0].shares == 25
    assert rb.trades[0].shares == 25


def test_gap_through_stop_fills_at_adverse_open() -> None:
    prev = _make_tape("2026-10-14", base_price=100.0)
    curr = _make_tape("2026-10-15", base_price=100.0)
    _set_symbol_price(curr, "COHR", 102.0, volume=100_000.0)
    idx = SYM_IDX["COHR"]
    curr.sip[idx, 30, :] = [95.0, 95.5, 94.5, 95.0, 100_000.0]
    policy = CapitalRecyclingPolicy(
        schema_version="bayn.jev-capital-recycling-policy.v1",
        name="single_tranche",
        waves=(WaveSpec("W1", "FOLLOW_MOVE", (15,), 120, 50.0),),
        risk=RiskEnvelope(),
        replacement=ReplacementPolicy(enabled=False),
    )
    res = simulate_session(policy, prev, curr, ExecutionConfig(slip_bps_per_side=2.0))
    assert res.trades[0].exit_reason == "STOP_GAP"
    assert res.trades[0].exit_minute == 30
    assert res.trades[0].exit_price < 95.0


def test_risk_v6_enforces_absolute_dollar_caps_at_100k_equity() -> None:
    prev = _make_tape("2026-10-01", opening_equity=100_000.0, base_price=100.0)
    curr = _make_tape("2026-10-02", opening_equity=100_000.0, base_price=100.0)
    for sym in ("COHR", "AMD", "TSLA"):
        _set_symbol_price(curr, sym, 103.0, volume=1_000_000.0)
    for sym in ("MRVL", "MU", "META"):
        _set_symbol_price(curr, sym, 97.0, volume=1_000_000.0)
    res = simulate_session(RISK_V6_TWO_WAVE_RECYCLED_POLICY, prev, curr, ExecutionConfig(slip_bps_per_side=0.0))
    assert res.peak_gross_usd <= 180_000.0 + 1e-6
    assert res.peak_gross_usd > 150_000.0
    w1_long = sum(t.entry_notional for t in res.trades if t.wave_id == "W1_MORNING_DRIFT" and t.side == "LONG")
    w1_short = sum(t.entry_notional for t in res.trades if t.wave_id == "W1_MORNING_DRIFT" and t.side == "SHORT")
    assert abs(w1_long - w1_short) <= 100_000.0 + 1e-6


def test_half_day_skips_wave2_and_flattens_at_205() -> None:
    prev = _make_tape("2026-11-25", length=390, base_price=100.0)
    half = _make_tape("2026-11-27", length=210, base_price=100.0)
    _set_symbol_price(half, "COHR", 103.0)
    res = simulate_session(V52_TWO_WAVE_RECYCLED_POLICY, prev, half, ExecutionConfig(slip_bps_per_side=2.0))
    assert res.flat_minute == 205
    assert "W2_POWER_HOUR_UNWIND" in res.skipped_waves
    assert all(t.exit_minute <= 205 for t in res.trades)


def test_daily_drawdown_halt_blocks_later_wave() -> None:
    prev = _make_tape("2026-10-14", base_price=100.0)
    curr = _make_tape("2026-10-15", base_price=100.0)
    for sym in ("COHR", "AMD"):
        _set_symbol_price(curr, sym, 102.0)
        idx = SYM_IDX[sym]
        curr.sip[idx, 40:, :] = [80.0, 80.5, 79.5, 80.0, 100_000.0]
        curr.iex[idx, 40:, :] = curr.sip[idx, 40:, :]
        curr.iex_close_ffill[idx, 40:] = 80.0
    res = simulate_session(V52_TWO_WAVE_RECYCLED_POLICY, prev, curr, ExecutionConfig(slip_bps_per_side=2.0))
    assert res.halted is True
    assert all(t.wave_id == "W1_MORNING_DRIFT" for t in res.trades)


def test_replacement_gate_and_bootstrap_determinism() -> None:
    rep = ReplacementPolicy(
        enabled=True,
        min_incumbent_age_minutes=5,
        require_incumbent_underwater=True,
        max_incumbent_unrealized_bps=0.0,
        minimum_edge_margin_bps=15.0,
    )
    inc = [
        {"symbol": "NVDA", "entry_minute": 10, "unrealized_bps": -40.0, "remaining_reward_bps": 10.0},
        {"symbol": "AAPL", "entry_minute": 10, "unrealized_bps": 20.0, "remaining_reward_bps": 5.0},
    ]
    assert evaluate_replacement_opportunity(rep, inc, "AMD", 30.0, 20) == (True, "NVDA", 20.0)
    assert evaluate_replacement_opportunity(rep, inc, "AMD", 20.0, 20)[0] is False
    assert evaluate_replacement_opportunity(rep, inc, "NVDA", 90.0, 20)[0] is False

    b1 = paired_day_block_bootstrap([100.0, -20.0, 50.0, 80.0, 30.0], [10.0, 0.0, 10.0, 20.0, 5.0], draws=500, seed=7)
    b2 = paired_day_block_bootstrap([100.0, -20.0, 50.0, 80.0, 30.0], [10.0, 0.0, 10.0, 20.0, 5.0], draws=500, seed=7)
    assert b1 == b2
    assert b1["p_gt_zero"] > 0.9


def test_load_jevdata_and_signal_replay_synthetic(tmp_path: Path) -> None:
    (tmp_path / "sip").mkdir()
    (tmp_path / "iex").mkdir()
    sessions = {"2026-11-02": [93000.0, 0.0], "2026-11-03": [93000.0, 0.0]}
    (tmp_path / "sessions.json").write_text(json.dumps(sessions))
    for d, px in (("2026-11-02", 100.0), ("2026-11-03", 102.0)):
        day_obj = {sym: {str(m): [px, px + 0.1, px - 0.1, px, 10000] for m in range(390)} for sym in V52_SYMBOLS}
        (tmp_path / "sip" / f"{d}.json").write_text(json.dumps(day_obj))
        (tmp_path / "iex" / f"{d}.json").write_text(json.dumps(day_obj))
    sig = [
        [
            "2026-11-03",
            10.5,
            "NVDA",
            1,
            "BASE_BREAKOUT",
            102.0,
            101.0,
            103.0,
            1.0,
            0,
            0.8,
            0.8,
            "UNKNOWN",
            1.0,
            0.0,
            "v44",
            102.5,
            100.0,
            93000.0,
            93000.0,
            [[100, 101.9, 102.0, 500, 500], [250, 101.9, 102.0, 500, 500], [500, 101.9, 102.0, 500, 500], None, None],
        ]
    ]
    (tmp_path / "signals.json").write_text(json.dumps(sig))
    tapes, has_seed = load_jevdata_sessions(tmp_path, start_date="2026-11-03")
    assert has_seed is True and len(tapes) == 2
    summary = run_multiwave_backtest(tapes, V52_TWO_WAVE_RECYCLED_POLICY, ExecutionConfig())
    assert summary.n_sessions == 1
    rep = run_signal_stream_replacement_replay(tmp_path, max_slots=1, allow_replace=False, entry_mode="quote_500ms")
    assert rep.n_dates == 1 and rep.n_trades == 1
    rep_next = run_signal_stream_replacement_replay(tmp_path, max_slots=1, allow_replace=True, entry_mode="next_open")
    assert rep_next.n_dates == 1 and rep_next.n_trades == 1


def test_delay_mark_to_market_overlapping_cluster_short_fee_and_drawdown() -> None:
    prev = _make_tape("2026-10-14", base_price=100.0)
    curr = _make_tape("2026-10-15", base_price=100.0)
    _set_symbol_price(curr, "COHR", 102.0)
    idx = SYM_IDX["COHR"]
    curr.sip[idx, 17:, :] = [130.0, 130.5, 129.5, 130.0, 100_000.0]
    delayed_policy = CapitalRecyclingPolicy(
        schema_version="bayn.jev-capital-recycling-policy.v1",
        name="delayed",
        waves=(WaveSpec("W1", "FOLLOW_MOVE", (15,), 60, 50.0),),
        risk=RiskEnvelope(),
        replacement=ReplacementPolicy(enabled=False),
    )
    res_delayed = simulate_session(delayed_policy, prev, curr, ExecutionConfig(slip_bps_per_side=0.0, delay_bars=2))
    assert res_delayed.halted is False
    assert res_delayed.trades[0].entry_minute == 17

    # Overlapping waves respect max_same_dir_per_cluster=2 across waves.
    curr_cl = _make_tape("2026-10-15", base_price=100.0)
    for sym in ("AMD", "NVDA", "MU"):
        _set_symbol_price(curr_cl, sym, 103.0)
    overlap_policy = CapitalRecyclingPolicy(
        schema_version="bayn.jev-capital-recycling-policy.v1",
        name="overlap",
        waves=(
            WaveSpec("W1", "FOLLOW_MOVE", (15,), 60, 50.0),
            WaveSpec("W2", "FOLLOW_MOVE", (25,), 60, 50.0),
        ),
        risk=RiskEnvelope(max_same_dir_per_cluster=2),
        replacement=ReplacementPolicy(enabled=False),
    )
    res_cl = simulate_session(overlap_policy, prev, curr_cl, ExecutionConfig(slip_bps_per_side=0.0))
    assert {t.symbol for t in res_cl.trades} == {"AMD", "MU"}
    assert not any(t.symbol == "NVDA" for t in res_cl.trades)

    # Short-sale SEC fee uses entry sell leg and single losing day reports positive MaxDD.
    curr_short = _make_tape("2026-10-15", base_price=100.0)
    _set_symbol_price(curr_short, "COHR", 97.0)
    curr_short.sip[idx, 200:, :] = [105.0, 105.5, 104.5, 105.0, 100_000.0]
    short_policy = CapitalRecyclingPolicy(
        schema_version="bayn.jev-capital-recycling-policy.v1",
        name="short_check",
        waves=(WaveSpec("W1", "FOLLOW_MOVE", (15,), 250, 50.0),),
        risk=RiskEnvelope(hard_halt_dd_bps=1000.0),
        replacement=ReplacementPolicy(enabled=False),
    )
    summary_loss = run_multiwave_backtest([prev, curr_short], short_policy, ExecutionConfig(slip_bps_per_side=0.0))
    assert summary_loss.total_net_usd < 0.0
    assert summary_loss.max_drawdown_usd == pytest.approx(-summary_loss.total_net_usd)

    # Missing flat_m close bar fails explicitly.
    curr_missing = _make_tape("2026-10-15", base_price=100.0)
    _set_symbol_price(curr_missing, "COHR", 103.0)
    curr_missing.sip[idx, 385, :] = np.nan
    miss_policy = CapitalRecyclingPolicy(
        schema_version="bayn.jev-capital-recycling-policy.v1",
        name="missing_flat",
        waves=(WaveSpec("W1", "FOLLOW_MOVE", (350,), 100, 50.0),),
        risk=RiskEnvelope(),
        replacement=ReplacementPolicy(enabled=False),
    )
    with pytest.raises(ValueError, match="Missing liquidation close bar"):
        simulate_session(miss_policy, prev, curr_missing, ExecutionConfig(slip_bps_per_side=0.0))


def test_signal_replacement_uses_candidate_fill_price(tmp_path: Path) -> None:
    (tmp_path / "sip").mkdir()
    (tmp_path / "iex").mkdir()
    (tmp_path / "sessions.json").write_text(json.dumps({"2026-11-03": [93000.0, 0.0]}))
    day_obj = {sym: {str(m): [100.0, 100.1, 99.9, 100.0, 10000] for m in range(390)} for sym in V52_SYMBOLS}
    # Second candidate enters at bar 20 open (101.40) vs eff_tgt 101.50 (~9.86 bps < incumbent 100 bps).
    day_obj["AMD"]["20"] = [101.40, 101.45, 101.35, 101.40, 10000]
    day_obj["NVDA"]["19"] = [99.80, 99.90, 99.75, 99.80, 10000]
    (tmp_path / "sip" / "2026-11-03.json").write_text(json.dumps(day_obj))
    (tmp_path / "iex" / "2026-11-03.json").write_text(json.dumps(day_obj))
    sigs = [
        [
            "2026-11-03",
            10.2,
            "NVDA",
            1,
            "BASE_BREAKOUT",
            100.0,
            99.0,
            101.0,
            1.0,
            0,
            0.8,
            0.8,
            "UNKNOWN",
            1.0,
            0.0,
            "v44",
            102.0,
            100.0,
            93000.0,
            93000.0,
            [[100, 99.95, 100.0, 500, 500], [250, 99.95, 100.0, 500, 500], [500, 99.95, 100.0, 500, 500], None, None],
        ],
        [
            "2026-11-03",
            19.2,
            "AMD",
            1,
            "BASE_BREAKOUT",
            100.0,
            99.0,
            101.0,
            1.0,
            0,
            0.8,
            0.8,
            "UNKNOWN",
            1.0,
            0.0,
            "v44",
            102.0,
            100.0,
            93000.0,
            93000.0,
            [
                [100, 101.35, 101.40, 500, 500],
                [250, 101.35, 101.40, 500, 500],
                [500, 101.35, 101.40, 500, 500],
                None,
                None,
            ],
        ],
    ]
    (tmp_path / "signals.json").write_text(json.dumps(sigs))
    rep = run_signal_stream_replacement_replay(
        tmp_path, max_slots=1, allow_replace=True, entry_mode="next_open", slip_bps=0.0
    )
    assert rep.replacements == 0


def test_last_mark_halt_cancels_pending_shared_part_and_preflight_size(tmp_path: Path) -> None:
    prev = _make_tape("2026-10-14", base_price=100.0)
    idx = SYM_IDX["COHR"]

    # 1) Missing bar close preserves last mark ($120), avoiding false drawdown halt.
    curr_mark = _make_tape("2026-10-15", base_price=100.0)
    _set_symbol_price(curr_mark, "COHR", 102.0)
    curr_mark.sip[idx, 20:, :] = [120.0, 120.5, 119.5, 120.0, 100_000.0]
    curr_mark.sip[idx, 50, 3] = np.nan
    res_mark = simulate_session(
        CapitalRecyclingPolicy(
            "bayn.jev-capital-recycling-policy.v1",
            "mark_hold",
            (WaveSpec("W1", "FOLLOW_MOVE", (15,), 120, 50.0),),
            RiskEnvelope(),
            ReplacementPolicy(),
        ),
        prev,
        curr_mark,
        ExecutionConfig(slip_bps_per_side=0.0),
    )
    assert res_mark.halted is False

    # 2) Pending delayed entries are cancelled when drawdown halt fires.
    curr_halt = _make_tape("2026-10-15", base_price=100.0)
    _set_symbol_price(curr_halt, "COHR", 102.0)
    curr_halt.sip[idx, 26:, :] = [70.0, 70.5, 69.5, 70.0, 100_000.0]
    res_halt = simulate_session(
        CapitalRecyclingPolicy(
            "bayn.jev-capital-recycling-policy.v1",
            "cancel_pending",
            (WaveSpec("W1", "FOLLOW_MOVE", (15, 20), 120, 50.0),),
            RiskEnvelope(),
            ReplacementPolicy(),
        ),
        prev,
        curr_halt,
        ExecutionConfig(slip_bps_per_side=0.0, delay_bars=10),
    )
    assert res_halt.halted is True
    assert all(t.entry_minute == 25 for t in res_halt.trades)

    # 3) Simultaneous waves share prior-bar participation budget.
    curr_part = _make_tape("2026-10-15", base_price=100.0)
    _set_symbol_price(curr_part, "AAPL", 102.0, volume=100.0)
    res_part = simulate_session(
        CapitalRecyclingPolicy(
            "bayn.jev-capital-recycling-policy.v1",
            "shared_part",
            (
                WaveSpec("W1", "FOLLOW_MOVE", (15,), 60, 50.0),
                WaveSpec("W2", "FOLLOW_MOVE", (15,), 60, 50.0),
            ),
            RiskEnvelope(participation_cap=0.25),
            ReplacementPolicy(),
        ),
        prev,
        curr_part,
        ExecutionConfig(slip_bps_per_side=0.0),
    )
    assert sum(t.shares for t in res_part.trades) == 25

    # 4) Replacement candidate too expensive to afford 1 share does NOT evict incumbent.
    (tmp_path / "sip").mkdir()
    (tmp_path / "iex").mkdir()
    (tmp_path / "sessions.json").write_text(json.dumps({"2026-11-03": [1000.0, 0.0]}))
    day_obj = {sym: {str(m): [100.0, 100.1, 99.9, 100.0, 10000] for m in range(390)} for sym in V52_SYMBOLS}
    day_obj["NVDA"]["19"] = [99.8, 99.9, 99.7, 99.8, 10000]
    day_obj["AMD"]["20"] = [600.0, 601.0, 599.0, 600.0, 10000]
    (tmp_path / "sip" / "2026-11-03.json").write_text(json.dumps(day_obj))
    (tmp_path / "iex" / "2026-11-03.json").write_text(json.dumps(day_obj))
    sigs = [
        [
            "2026-11-03",
            10.2,
            "NVDA",
            1,
            "BASE_BREAKOUT",
            100.0,
            99.0,
            100.5,
            0.5,
            0,
            0.8,
            0.8,
            "UNKNOWN",
            1.0,
            0.0,
            "v44",
            101.0,
            10.0,
            1000.0,
            1000.0,
            [[100, 99.9, 100.0, 500, 500], [250, 99.9, 100.0, 500, 500], [500, 99.9, 100.0, 500, 500], None, None],
        ],
        [
            "2026-11-03",
            19.2,
            "AMD",
            1,
            "BASE_BREAKOUT",
            600.0,
            594.0,
            612.0,
            2.0,
            0,
            0.8,
            0.8,
            "UNKNOWN",
            1.0,
            0.0,
            "v44",
            605.0,
            10.0,
            1000.0,
            1000.0,
            [[100, 599.5, 600.0, 500, 500], [250, 599.5, 600.0, 500, 500], [500, 599.5, 600.0, 500, 500], None, None],
        ],
    ]
    (tmp_path / "signals.json").write_text(json.dumps(sigs))
    rep_unaff = run_signal_stream_replacement_replay(
        tmp_path, max_slots=1, allow_replace=True, entry_mode="next_open", slip_bps=0.0
    )
    assert rep_unaff.replacements == 0
    assert rep_unaff.n_trades == 1


def test_entry_bar_stop_records_peak_gross_and_opening_target_beats_intrabar_stop(tmp_path: Path) -> None:
    prev = _make_tape("2026-10-14", base_price=100.0)
    curr = _make_tape("2026-10-15", base_price=100.0)
    _set_symbol_price(curr, "COHR", 102.0, volume=100_000.0)
    idx = SYM_IDX["COHR"]
    curr.sip[idx, 15, :] = [102.0, 102.5, 95.0, 96.0, 100_000.0]
    res = simulate_session(
        CapitalRecyclingPolicy(
            "bayn.jev-capital-recycling-policy.v1",
            "entry_stop_peak",
            (WaveSpec("W1", "FOLLOW_MOVE", (15,), 60, 50.0),),
            RiskEnvelope(),
            ReplacementPolicy(),
        ),
        prev,
        curr,
        ExecutionConfig(slip_bps_per_side=0.0),
    )
    assert res.trades[0].exit_minute == 15
    assert res.peak_gross_usd == pytest.approx(res.trades[0].entry_notional)

    # Signal replay: bar opens past target (102 >= 101.50) then drops below stop (98 <= 99) -> wins at target.
    (tmp_path / "sip").mkdir()
    (tmp_path / "iex").mkdir()
    (tmp_path / "sessions.json").write_text(json.dumps({"2026-11-03": [93000.0, 0.0]}))
    day_obj = {sym: {str(m): [100.0, 100.1, 99.9, 100.0, 10000] for m in range(390)} for sym in V52_SYMBOLS}
    day_obj["NVDA"]["12"] = [102.0, 103.0, 98.0, 102.0, 10000]
    (tmp_path / "sip" / "2026-11-03.json").write_text(json.dumps(day_obj))
    (tmp_path / "iex" / "2026-11-03.json").write_text(json.dumps(day_obj))
    sigs = [
        [
            "2026-11-03",
            10.2,
            "NVDA",
            1,
            "BASE_BREAKOUT",
            100.0,
            99.0,
            101.0,
            1.0,
            0,
            0.8,
            0.8,
            "UNKNOWN",
            1.0,
            0.0,
            "v44",
            101.0,
            100.0,
            93000.0,
            93000.0,
            [[100, 99.9, 100.0, 500, 500], [250, 99.9, 100.0, 500, 500], [500, 99.9, 100.0, 500, 500], None, None],
        ]
    ]
    (tmp_path / "signals.json").write_text(json.dumps(sigs))
    rep = run_signal_stream_replacement_replay(tmp_path, max_slots=1, allow_replace=False, entry_mode="quote_500ms")
    assert rep.total_net_usd > 0.0


def test_signal_replay_rejects_missing_scheduled_exit_bar(tmp_path: Path) -> None:
    (tmp_path / "sip").mkdir()
    (tmp_path / "iex").mkdir()
    (tmp_path / "sessions.json").write_text(json.dumps({"2026-11-03": [93000.0, 0.0]}))
    day_obj = {sym: {str(m): [100.0, 100.1, 99.9, 100.0, 10000] for m in range(390)} for sym in V52_SYMBOLS}
    del day_obj["NVDA"]["11"]
    (tmp_path / "sip" / "2026-11-03.json").write_text(json.dumps(day_obj))
    (tmp_path / "iex" / "2026-11-03.json").write_text(json.dumps(day_obj))
    sigs = [
        [
            "2026-11-03",
            10.2,
            "NVDA",
            1,
            "BASE_BREAKOUT",
            100.0,
            99.0,
            101.0,
            1.0,
            0,
            0.8,
            0.8,
            "UNKNOWN",
            1.0,
            0.0,
            "v44",
            101.0,
            100.0,
            93000.0,
            93000.0,
            [[100, 99.9, 100.0, 500, 500], [250, 99.9, 100.0, 500, 500], [500, 99.9, 100.0, 500, 500], None, None],
        ]
    ]
    (tmp_path / "signals.json").write_text(json.dumps(sigs))
    with pytest.raises(ValueError, match="Missing scheduled exit bar"):
        run_signal_stream_replacement_replay(
            tmp_path, max_slots=1, allow_replace=False, hold_min=1, entry_mode="quote_500ms"
        )


def test_quote_500ms_does_not_peek_into_signal_minute_bar(tmp_path: Path) -> None:
    (tmp_path / "sip").mkdir()
    (tmp_path / "iex").mkdir()
    (tmp_path / "sessions.json").write_text(json.dumps({"2026-11-03": [93000.0, 0.0]}))
    day_obj = {sym: {str(m): [100.0, 100.1, 99.9, 100.0, 10000] for m in range(390)} for sym in V52_SYMBOLS}
    # Incumbent NVDA hits its effective target (101.50) ONLY during bar 19 (not yet completed at t=19.208).
    day_obj["NVDA"]["19"] = [100.0, 102.0, 100.0, 101.8, 10000]
    (tmp_path / "sip" / "2026-11-03.json").write_text(json.dumps(day_obj))
    (tmp_path / "iex" / "2026-11-03.json").write_text(json.dumps(day_obj))
    sigs = [
        [
            "2026-11-03",
            10.2,
            "NVDA",
            1,
            "BASE_BREAKOUT",
            100.0,
            99.0,
            101.0,
            1.0,
            0,
            0.8,
            0.8,
            "UNKNOWN",
            1.0,
            0.0,
            "v44",
            101.0,
            100.0,
            93000.0,
            93000.0,
            [[100, 99.9, 100.0, 500, 500], [250, 99.9, 100.0, 500, 500], [500, 99.9, 100.0, 500, 500], None, None],
        ],
        [
            "2026-11-03",
            19.2,
            "AMD",
            1,
            "BASE_BREAKOUT",
            100.0,
            99.0,
            101.0,
            1.0,
            0,
            0.8,
            0.8,
            "UNKNOWN",
            1.0,
            0.0,
            "v44",
            101.0,
            100.0,
            93000.0,
            93000.0,
            [[100, 99.9, 100.0, 500, 500], [250, 99.9, 100.0, 500, 500], [500, 99.9, 100.0, 500, 500], None, None],
        ],
    ]
    (tmp_path / "signals.json").write_text(json.dumps(sigs))
    rep_quote = run_signal_stream_replacement_replay(
        tmp_path, max_slots=1, allow_replace=False, entry_mode="quote_500ms"
    )
    rep_next = run_signal_stream_replacement_replay(tmp_path, max_slots=1, allow_replace=False, entry_mode="next_open")
    assert rep_quote.n_trades == 1
    assert rep_next.n_trades == 2


def test_invalid_prev_range_and_quote_500ms_replacement_fail_closed(tmp_path: Path) -> None:
    curr = _make_tape("2026-10-15", base_price=100.0)
    _set_symbol_price(curr, "COHR", 102.0)
    policy = CapitalRecyclingPolicy(
        "bayn.jev-capital-recycling-policy.v1",
        "range_check",
        (WaveSpec("W1", "FOLLOW_MOVE", (15,), 60, 50.0),),
        RiskEnvelope(),
        ReplacementPolicy(),
    )
    idx = SYM_IDX["COHR"]

    # 1) Missing (NaN) prior high/low bars fail closed.
    prev_nan = _make_tape("2026-10-14", base_price=100.0)
    prev_nan.iex[idx, :, 1] = np.nan
    prev_nan.iex[idx, :, 2] = np.nan
    with pytest.raises(ValueError, match="Invalid prior-session range"):
        simulate_session(policy, prev_nan, curr, ExecutionConfig(slip_bps_per_side=0.0))

    # 2) Non-positive prior low fails closed.
    prev_zero = _make_tape("2026-10-14", base_price=100.0)
    prev_zero.iex[idx, 5, 2] = 0.0
    with pytest.raises(ValueError, match="Invalid prior-session range"):
        simulate_session(policy, prev_zero, curr, ExecutionConfig(slip_bps_per_side=0.0))

    # 3) Inverted prior high < low fails closed.
    prev_inv = _make_tape("2026-10-14", base_price=100.0)
    prev_inv.iex[idx, :, 1] = 99.0
    prev_inv.iex[idx, :, 2] = 101.0
    with pytest.raises(ValueError, match="Invalid prior-session range"):
        simulate_session(policy, prev_inv, curr, ExecutionConfig(slip_bps_per_side=0.0))

    # 4) quote_500ms disallows mid-bar replacement eviction.
    (tmp_path / "sip").mkdir()
    (tmp_path / "iex").mkdir()
    (tmp_path / "sessions.json").write_text(json.dumps({"2026-11-03": [93000.0, 0.0]}))
    day_obj = {sym: {str(m): [100.0, 100.1, 99.9, 100.0, 10000] for m in range(390)} for sym in V52_SYMBOLS}
    # In next_open mode, incumbent NVDA hits its stop (99.0) during bar 19 (completed_m) before AMD arrives at bar 20.
    day_obj["NVDA"]["19"] = [99.8, 99.9, 98.5, 99.2, 10000]
    (tmp_path / "sip" / "2026-11-03.json").write_text(json.dumps(day_obj))
    (tmp_path / "iex" / "2026-11-03.json").write_text(json.dumps(day_obj))
    sigs = [
        [
            "2026-11-03",
            10.2,
            "NVDA",
            1,
            "BASE_BREAKOUT",
            100.0,
            99.0,
            101.0,
            1.0,
            0,
            0.8,
            0.8,
            "UNKNOWN",
            1.0,
            0.0,
            "v44",
            101.0,
            100.0,
            93000.0,
            93000.0,
            [[100, 99.9, 100.0, 500, 500], [250, 99.9, 100.0, 500, 500], [500, 99.9, 100.0, 500, 500], None, None],
        ],
        [
            "2026-11-03",
            19.2,
            "AMD",
            1,
            "BASE_BREAKOUT",
            100.0,
            99.0,
            101.0,
            1.0,
            0,
            0.8,
            0.8,
            "UNKNOWN",
            1.0,
            0.0,
            "v44",
            101.0,
            100.0,
            93000.0,
            93000.0,
            [[100, 99.9, 100.0, 500, 500], [250, 99.9, 100.0, 500, 500], [500, 99.9, 100.0, 500, 500], None, None],
        ],
    ]
    (tmp_path / "signals.json").write_text(json.dumps(sigs))
    with pytest.raises(ValueError, match="entry_mode='next_open'"):
        run_signal_stream_replacement_replay(tmp_path, max_slots=1, allow_replace=True, entry_mode="quote_500ms")

    # 5) In next_open mode, NVDA closes on STOP in bar 19 before AMD enters at bar 20 (no replacement needed).
    rep_next = run_signal_stream_replacement_replay(
        tmp_path, max_slots=1, allow_replace=True, entry_mode="next_open", slip_bps=0.0
    )
    assert rep_next.replacements == 0
    assert rep_next.n_trades == 2


def test_quote_500ms_monitors_entry_bar_close_without_same_minute_leak(tmp_path: Path) -> None:
    (tmp_path / "sip").mkdir()
    (tmp_path / "iex").mkdir()
    (tmp_path / "sessions.json").write_text(json.dumps({"2026-11-03": [93000.0, 0.0]}))
    day_obj = {sym: {str(m): [100.0, 100.1, 99.9, 100.0, 10000] for m in range(390)} for sym in V52_SYMBOLS}
    # Entry bar 10 closes at 98.0 (strictly below 99.0 stop after 10.208 quoted fill at 100.0).
    day_obj["NVDA"]["10"] = [100.0, 100.2, 97.9, 98.0, 10000]
    (tmp_path / "sip" / "2026-11-03.json").write_text(json.dumps(day_obj))
    (tmp_path / "iex" / "2026-11-03.json").write_text(json.dumps(day_obj))
    sigs = [
        [
            "2026-11-03",
            10.2,
            "NVDA",
            1,
            "BASE_BREAKOUT",
            100.0,
            99.0,
            101.0,
            1.0,
            0,
            0.8,
            0.8,
            "UNKNOWN",
            1.0,
            0.0,
            "v44",
            101.0,
            100.0,
            93000.0,
            93000.0,
            [[100, 99.9, 100.0, 500, 500], [250, 99.9, 100.0, 500, 500], [500, 99.9, 100.0, 500, 500], None, None],
        ],
        [
            "2026-11-03",
            10.5,
            "AMD",
            1,
            "BASE_BREAKOUT",
            100.0,
            99.0,
            101.0,
            1.0,
            0,
            0.8,
            0.8,
            "UNKNOWN",
            1.0,
            0.0,
            "v44",
            101.0,
            100.0,
            93000.0,
            93000.0,
            [[100, 99.9, 100.0, 500, 500], [250, 99.9, 100.0, 500, 500], [500, 99.9, 100.0, 500, 500], None, None],
        ],
    ]
    (tmp_path / "signals.json").write_text(json.dumps(sigs))
    rep = run_signal_stream_replacement_replay(
        tmp_path, max_slots=1, allow_replace=False, entry_mode="quote_500ms", slip_bps=0.0
    )
    # AMD at 10.5 must NOT see bar 10's close yet (slot still occupied), and NVDA must exit on STOP at 98.0.
    assert rep.n_trades == 1
    assert rep.total_net_usd < -500.0


def test_load_jevdata_sessions_requires_explicit_positive_equity(tmp_path: Path) -> None:
    (tmp_path / "sip").mkdir()
    (tmp_path / "iex").mkdir()
    day_obj = {sym: {str(m): [100.0, 100.1, 99.9, 100.0, 1000] for m in range(390)} for sym in V52_SYMBOLS}
    (tmp_path / "sip" / "2026-11-03.json").write_text(json.dumps(day_obj))
    (tmp_path / "iex" / "2026-11-03.json").write_text(json.dumps(day_obj))

    with pytest.raises(FileNotFoundError, match=r"sessions\.json"):
        load_jevdata_sessions(tmp_path)

    (tmp_path / "sessions.json").write_text(json.dumps({}))
    with pytest.raises(ValueError, match="Missing opening equity"):
        load_jevdata_sessions(tmp_path)

    (tmp_path / "sessions.json").write_text(json.dumps({"2026-11-03": [0.0, 0.0]}))
    with pytest.raises(ValueError, match="Invalid opening equity"):
        load_jevdata_sessions(tmp_path)


def test_missing_scheduled_time_exit_bar_fails_closed_by_default() -> None:
    prev = _make_tape("2026-10-14", base_price=100.0)
    curr = _make_tape("2026-10-15", base_price=100.0)
    _set_symbol_price(curr, "AAPL", 102.0, volume=100_000.0)
    idx = SYM_IDX["AAPL"]
    curr.sip[idx, 75, :] = np.nan
    curr.sip[idx, 76, :] = [110.0, 110.1, 109.9, 110.0, 100_000.0]
    policy = CapitalRecyclingPolicy(
        "bayn.jev-capital-recycling-policy.v1",
        "missing_time_exit",
        (WaveSpec("W1", "FOLLOW_MOVE", (15,), 60, 50.0),),
        RiskEnvelope(),
        ReplacementPolicy(),
    )
    with pytest.raises(ValueError, match="Missing scheduled exit bar"):
        simulate_session(policy, prev, curr, ExecutionConfig(slip_bps_per_side=0.0))

    carried = simulate_session(
        policy,
        prev,
        curr,
        ExecutionConfig(slip_bps_per_side=0.0, missing_scheduled_exit_policy="CARRY_TO_NEXT_BAR"),
    )
    assert carried.trades[0].exit_minute == 76
