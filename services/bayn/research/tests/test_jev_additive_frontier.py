"""Synthetic and adversarial tests for the offline causal additive Jev anchor frontier study."""

from __future__ import annotations

import hashlib
import itertools
import json
from datetime import timedelta
from pathlib import Path
from typing import Any

import pytest

from bayn_research.jev.additive_frontier import (
    FROZEN_SCREENS,
    MICROS_PER_DOLLAR,
    PROTOCOL_V49,
    Bar,
    ExecutedTrade,
    SimConfig,
    _compute_causal_features,
    _derive_verdict,
    _observed_to_executed,
    _sim_to_executed,
    _solve_wis_1slot,
    _summarize_trades,
    _trade_stop_cooldown_conflict,
    calculate_session_fees_micros,
    compute_hindsight_oracles,
    exact_day_block_bootstrap_delta,
    load_observed,
    load_ohlcv,
    load_proposals,
    main,
    minute_epoch,
    parse_utc_timestamp,
    replay_screen,
    run_study,
    simulate_proposal,
    validate_disjoint_receipts,
    write_and_verify_text,
)


def _bar(
    symbol: str,
    at: str,
    op: float,
    hi: float,
    lo: float,
    cl: float,
    volume: int = 10_000,
) -> dict[str, Any]:
    return {
        "symbol": symbol,
        "at": at,
        "open": op,
        "high": hi,
        "low": lo,
        "close": cl,
        "volume": volume,
    }


def _session_bars(
    symbol: str,
    session_date: str,
    *,
    base_price: float = 100.0,
    start_hm: str = "14:30",
    count: int = 390,
    volume: int = 10_000,
    overrides: dict[str, dict[str, Any]] | None = None,
    skip: set[str] | None = None,
) -> list[dict[str, Any]]:
    start_dt = parse_utc_timestamp(f"{session_date}T{start_hm}:00Z", require_z=True)
    out: list[dict[str, Any]] = []
    for i in range(count):
        dt = start_dt + timedelta(minutes=i)
        at = dt.strftime("%Y-%m-%dT%H:%M:%SZ")
        if skip and at in skip:
            continue
        if overrides and at in overrides:
            row = {"symbol": symbol, "at": at, **overrides[at]}
        else:
            row = _bar(symbol, at, base_price, base_price + 0.05, base_price - 0.05, base_price, volume=volume)
        out.append(row)
    return out


def _proposal_row(
    *,
    session: str = "2026-12-15",
    decided: str = "2026-12-15T15:00:05.000Z",
    symbol: str = "AAPL",
    side: str = "LONG",
    shares: int = 100,
    limit: float = 100.00,
    stop: float = 99.00,
    stop_limit: float = 98.90,
    target: float = 102.00,
    setup: str | None = None,
    gain_usd: float = 195.0,
    loss_usd: float = 105.0,
) -> dict[str, Any]:
    if setup is None:
        setup = "SUPPORT_RECOVERY" if side == "LONG" else "RESISTANCE_REJECTION"
    return {
        "session": session,
        "decided": decided,
        "symbol": symbol,
        "side": side,
        "shares": shares,
        "limitMicros": round(limit * MICROS_PER_DOLLAR),
        "stopMicros": round(stop * MICROS_PER_DOLLAR),
        "stopLimitMicros": round(stop_limit * MICROS_PER_DOLLAR),
        "targetMicros": round(target * MICROS_PER_DOLLAR),
        "setup": setup,
        "modeledGainMicros": round(gain_usd * MICROS_PER_DOLLAR),
        "modeledLossMicros": round(loss_usd * MICROS_PER_DOLLAR),
    }


def _write_json(path: Path, data: Any) -> Path:
    path.write_text(json.dumps(data), encoding="utf-8")
    return path


def _make_prop_obj(
    tmp_path: Path, row: dict[str, Any], ohlcv_rows: list[dict[str, Any]] | None = None
) -> tuple[Any, dict[tuple[str, int], Bar]]:
    bars: dict[tuple[str, int], Bar] = {}
    universe: list[str] = []
    if ohlcv_rows is not None:
        op = _write_json(tmp_path / "ohlcv_tmp.json", ohlcv_rows)
        _, bars, universe, _ = load_ohlcv(op)
    pp = _write_json(tmp_path / "prop_tmp.json", [row])
    _, props = load_proposals(pp, source="ADDITIVE", label="additive", bars=bars or None, universe=universe)
    return props[0], bars


def _screen_by_name(name: str):
    for s in FROZEN_SCREENS:
        if s.name == name:
            return s
    raise KeyError(name)


def _brute_force_wis(cands: list[ExecutedTrade], bps: int) -> int:
    best = 0
    for r in range(1, len(cands) + 1):
        for subset in itertools.combinations(cands, r):
            ordered = sorted(subset, key=lambda t: (t.entry_min, t.free_at_min))
            ok = True
            for a, b in itertools.pairwise(ordered):
                if a.free_at_min > b.decided_min:
                    ok = False
                    break
            if ok:
                val = sum(t.net_approx_micros(bps) for t in ordered)
                if val > best:
                    best = val
    return best


def test_q4_2026_fee_schedule_and_taf_transition() -> None:
    # Q4 2026: TAF is $0; SEC = 0.206bp sell ceil $0.01; CAT = 3e-6/sh both sides ceil $0.01
    q4 = calculate_session_fees_micros(
        session_date="2026-12-16",
        sell_notional_micros=10_000_000_000,  # $10,000
        total_shares_both_sides=2_000,
        sell_order_shares=(1_000,),
    )
    assert q4["taf_micros"] == 0
    assert q4["sec_micros"] == 210_000  # 10,000 * 0.206e-4 = $0.206 -> ceil $0.21
    assert q4["cat_micros"] == 10_000  # 2000 * 3e-6 = $0.006 -> ceil $0.01
    assert q4["total_micros"] == 220_000

    # Q3 2026: TAF active (195 micros/sell share, ceil $0.01)
    q3 = calculate_session_fees_micros(
        session_date="2026-09-15",
        sell_notional_micros=10_000_000_000,
        total_shares_both_sides=2_000,
        sell_order_shares=(1_000,),
    )
    assert q3["taf_micros"] == 200_000  # 1000 * 195 = 195_000 -> ceil $0.20
    assert q3["total_micros"] == 420_000

    with pytest.raises(ValueError, match="Unsupported equity fee schedule date"):
        calculate_session_fees_micros(session_date="2026-06-30", sell_notional_micros=1, total_shares_both_sides=2)


def test_open_of_bar_target_precedes_intrabar_stop_long_and_short(tmp_path: Path) -> None:
    # LONG: target=102, stop=99; entry bar fills at 100; bar+1 opens at 103, high 104, low 98, close 100
    long_bars = _session_bars(
        "AAPL",
        "2026-12-15",
        overrides={
            "2026-12-15T15:01:00Z": {"open": 100.0, "high": 100.5, "low": 99.8, "close": 100.1, "volume": 5000},
            "2026-12-15T15:02:00Z": {"open": 103.0, "high": 104.0, "low": 98.0, "close": 100.0, "volume": 5000},
        },
    )
    prop_l, bars_l = _make_prop_obj(
        tmp_path, _proposal_row(side="LONG", limit=100.0, stop=99.0, stop_limit=98.9, target=102.0), long_bars
    )
    res_l = simulate_proposal(prop_l, bars_l, SimConfig(fill_model="realistic_adverse"))
    assert res_l.status == "FILLED"
    assert res_l.exit_reason == "TARGET_OPEN"
    assert res_l.exit_price_micros == 102 * MICROS_PER_DOLLAR
    assert res_l.exit_min == minute_epoch(parse_utc_timestamp("2026-12-15T15:02:00Z"))
    assert res_l.free_at_min == res_l.exit_min

    # Optimistic credits the favorable open price (103)
    res_l_opt = simulate_proposal(prop_l, bars_l, SimConfig(fill_model="optimistic"))
    assert res_l_opt.exit_reason == "TARGET_OPEN"
    assert res_l_opt.exit_price_micros == 103 * MICROS_PER_DOLLAR

    # SHORT mirror: target=98, stop=101; bar+1 opens at 97, high 102, low 96, close 100
    short_bars = _session_bars(
        "AAPL",
        "2026-12-15",
        overrides={
            "2026-12-15T15:01:00Z": {"open": 100.0, "high": 100.2, "low": 99.5, "close": 99.9, "volume": 5000},
            "2026-12-15T15:02:00Z": {"open": 97.0, "high": 102.0, "low": 96.0, "close": 100.0, "volume": 5000},
        },
    )
    prop_s, bars_s = _make_prop_obj(
        tmp_path, _proposal_row(side="SHORT", limit=100.0, stop=101.0, stop_limit=101.1, target=98.0), short_bars
    )
    res_s = simulate_proposal(prop_s, bars_s, SimConfig(fill_model="realistic_adverse"))
    assert res_s.status == "FILLED"
    assert res_s.exit_reason == "TARGET_OPEN"
    assert res_s.exit_price_micros == 98 * MICROS_PER_DOLLAR
    assert res_s.free_at_min == res_s.exit_min


def test_intrabar_collision_gap_and_entry_bar_rules(tmp_path: Path) -> None:
    # Entry bar hits both stop and target -> stop wins, target never credited on entry bar
    bars_raw = _session_bars(
        "AAPL",
        "2026-12-15",
        overrides={
            "2026-12-15T15:01:00Z": {"open": 100.0, "high": 103.0, "low": 98.5, "close": 102.5, "volume": 5000},
        },
    )
    prop, bars = _make_prop_obj(
        tmp_path, _proposal_row(limit=100.0, stop=99.0, stop_limit=98.9, target=102.0), bars_raw
    )
    res = simulate_proposal(prop, bars, SimConfig(fill_model="realistic_adverse"))
    assert res.status == "FILLED"
    assert res.exit_reason == "STOP"
    assert res.exit_price_micros == round(98.9 * MICROS_PER_DOLLAR)  # stop-limit conservative
    assert res.free_at_min == res.exit_min + 1

    # Optimistic uses stop price rather than stop-limit
    res_opt = simulate_proposal(prop, bars, SimConfig(fill_model="optimistic"))
    assert res_opt.exit_price_micros == 99 * MICROS_PER_DOLLAR

    # Open gap through stop-limit on bar+1 records breach flag and exits at open
    gap_bars = _session_bars(
        "AAPL",
        "2026-12-15",
        overrides={
            "2026-12-15T15:01:00Z": {"open": 100.0, "high": 100.2, "low": 99.9, "close": 100.1, "volume": 5000},
            "2026-12-15T15:02:00Z": {"open": 97.5, "high": 100.0, "low": 97.0, "close": 99.0, "volume": 5000},
        },
    )
    prop_g, bars_g = _make_prop_obj(
        tmp_path, _proposal_row(limit=100.0, stop=99.0, stop_limit=98.9, target=102.0), gap_bars
    )
    res_g = simulate_proposal(prop_g, bars_g, SimConfig(fill_model="realistic_adverse"))
    assert res_g.exit_reason == "STOP_GAP"
    assert res_g.stop_limit_breached_gap is True
    assert res_g.exit_price_micros == round(97.5 * MICROS_PER_DOLLAR)


def test_be30_ratchet_and_fill_model_sensitivity(tmp_path: Path) -> None:
    # Exact touch at limit=100.0: realistic fills at 100.0, strict refuses, optimistic improves to open=99.5
    touch_bars = _session_bars(
        "AAPL",
        "2026-12-15",
        overrides={
            "2026-12-15T15:01:00Z": {"open": 100.5, "high": 100.6, "low": 100.0, "close": 100.2, "volume": 5000},
            # Post-entry bar reaches +35bp (100.35), arming BE30 (stop -> ceil(100.0500)=100.05, limit=99.99)
            "2026-12-15T15:02:00Z": {"open": 100.1, "high": 100.40, "low": 100.05, "close": 100.2, "volume": 5000},
            # Next bar pulls back through 100.05 -> BE30_STOP
            "2026-12-15T15:03:00Z": {"open": 100.2, "high": 100.2, "low": 99.95, "close": 100.0, "volume": 5000},
        },
    )
    prop, bars = _make_prop_obj(
        tmp_path, _proposal_row(limit=100.0, stop=99.0, stop_limit=98.9, target=102.0), touch_bars
    )
    assert simulate_proposal(prop, bars, SimConfig(fill_model="strict")).status == "UNFILLABLE"
    res_be = simulate_proposal(prop, bars, SimConfig(fill_model="realistic_adverse", use_be30=True))
    assert res_be.status == "FILLED"
    assert res_be.fill_price_micros == 100 * MICROS_PER_DOLLAR
    assert res_be.be30_armed is True
    assert res_be.exit_reason == "BE30_STOP"
    res_nobe = simulate_proposal(prop, bars, SimConfig(fill_model="realistic_adverse", use_be30=False))
    assert res_nobe.be30_armed is False
    assert res_nobe.exit_reason == "MAX_HOLD"

    # Open below limit (99.5) with high=100.2:
    # realistic_adverse/strict fill at 100.0 (no fictitious improvement); optimistic fills at 99.5.
    gap_in_bars = _session_bars(
        "AAPL",
        "2026-12-15",
        overrides={
            "2026-12-15T15:01:00Z": {"open": 99.5, "high": 100.2, "low": 99.4, "close": 100.1, "volume": 5000},
        },
    )
    prop_i, bars_i = _make_prop_obj(
        tmp_path, _proposal_row(limit=100.0, stop=99.0, stop_limit=98.9, target=102.0), gap_in_bars
    )
    assert (
        simulate_proposal(prop_i, bars_i, SimConfig(fill_model="realistic_adverse")).fill_price_micros
        == 100 * MICROS_PER_DOLLAR
    )
    assert (
        simulate_proposal(prop_i, bars_i, SimConfig(fill_model="strict")).fill_price_micros == 100 * MICROS_PER_DOLLAR
    )
    assert simulate_proposal(prop_i, bars_i, SimConfig(fill_model="optimistic")).fill_price_micros == round(
        99.5 * MICROS_PER_DOLLAR
    )


def test_fail_closed_missing_and_zero_volume_hold_bars_block_session(tmp_path: Path) -> None:
    # Day 1: missing hold bar at 15:03 even though 15:04..20:59 exist; second trade at 16:00 must be blocked
    ohlcv = _session_bars("AAPL", "2026-12-15", skip={"2026-12-15T15:03:00Z"})
    ohlcv += _session_bars("AAPL", "2026-12-16", base_price=100.0)
    # Zero-volume hold bar on Day 2 at 15:03
    for row in ohlcv:
        if row["at"] == "2026-12-16T15:03:00Z":
            row["volume"] = 0
    # Day 3 clean
    ohlcv += _session_bars("AAPL", "2026-12-17", base_price=100.0)

    add_rows = [
        _proposal_row(session="2026-12-15", decided="2026-12-15T15:00:05.000Z", symbol="AAPL"),
        _proposal_row(session="2026-12-15", decided="2026-12-15T16:00:05.000Z", symbol="AAPL"),
        _proposal_row(session="2026-12-16", decided="2026-12-16T15:00:05.000Z", symbol="AAPL"),
        _proposal_row(session="2026-12-16", decided="2026-12-16T16:00:05.000Z", symbol="AAPL"),
        _proposal_row(session="2026-12-17", decided="2026-12-17T15:00:05.000Z", symbol="AAPL"),
    ]
    _, bars, universe, _ = load_ohlcv(_write_json(tmp_path / "ohlcv.json", ohlcv))
    _, additive = load_proposals(
        _write_json(tmp_path / "add.json", add_rows), source="ADDITIVE", label="additive", bars=bars, universe=universe
    )
    cfg = SimConfig(fill_model="realistic_adverse")
    sim_cache = {id(p): simulate_proposal(p, bars, cfg) for p in additive}
    arm = replay_screen(
        screen=_screen_by_name("additive_all_max_gain"),
        mode="additive_standalone_empty_cuts",
        sessions=["2026-12-15", "2026-12-16", "2026-12-17"],
        additive=additive,
        selected=(),
        observed_trips=(),
        sim_cache=sim_cache,
        bars=bars,
        cfg=cfg,
    )
    assert arm["complete_net_available"] is False
    assert arm["net_micros_by_bps"]["1"] is None
    assert arm["counters"]["additive_unpriced_missing_hold_bar"] == 1
    assert arm["counters"]["additive_unpriced_zero_volume_hold_bar"] == 1
    assert arm["counters"]["blocked_unknown_slot_state"] == 2
    by_sess = {d["session"]: d for d in arm["daily"]}
    assert by_sess["2026-12-15"]["complete_net_available"] is False
    assert by_sess["2026-12-16"]["complete_net_available"] is False
    assert by_sess["2026-12-17"]["complete_net_available"] is True
    assert by_sess["2026-12-17"]["trade_count"] == 1


def test_malformed_inputs_and_overlap_rejected(tmp_path: Path) -> None:
    # Bad OHLC: high < open
    bad_ohlcv = _write_json(tmp_path / "bad.json", [_bar("AAPL", "2026-12-15T14:30:00Z", 100.0, 99.5, 99.0, 99.2)])
    with pytest.raises(ValueError, match="Malformed OHLC"):
        load_ohlcv(bad_ohlcv)

    # Duplicate bar
    dup = _write_json(
        tmp_path / "dup.json",
        [
            _bar("AAPL", "2026-12-15T14:30:00Z", 100.0, 100.1, 99.9, 100.0),
            _bar("AAPL", "2026-12-15T14:30:00Z", 100.0, 100.1, 99.9, 100.0),
        ],
    )
    with pytest.raises(ValueError, match="Duplicate OHLCV"):
        load_ohlcv(dup)

    # SHA mismatch
    with pytest.raises(ValueError, match="SHA-256 mismatch"):
        load_ohlcv(dup, expected_sha256="0" * 64)

    # Side/setup mismatch
    with pytest.raises(ValueError, match="side/setup mismatch"):
        load_proposals(
            _write_json(tmp_path / "bad_setup.json", [_proposal_row(side="LONG", setup="RESISTANCE_REJECTION")]),
            source="ADDITIVE",
            label="additive",
        )

    # Invalid bracket geometry
    with pytest.raises(ValueError, match="invalid LONG bracket"):
        load_proposals(
            _write_json(
                tmp_path / "bad_geom.json",
                [_proposal_row(side="LONG", limit=100.0, stop=100.5, stop_limit=99.0, target=102.0)],
            ),
            source="ADDITIVE",
            label="additive",
        )

    # Receipt overlap between additive & selected
    p_row = _proposal_row()
    _, add_p = load_proposals(_write_json(tmp_path / "a.json", [p_row]), source="ADDITIVE", label="additive")
    _, sel_p = load_proposals(_write_json(tmp_path / "s.json", [p_row]), source="SELECTED", label="selected")
    with pytest.raises(ValueError, match="receipt overlap"):
        validate_disjoint_receipts(add_p, sel_p)


def test_zero_lookahead_causality(tmp_path: Path) -> None:
    ohlcv1 = _session_bars("AAPL", "2026-12-15", base_price=100.0)
    ohlcv2 = [dict(r) for r in ohlcv1]
    # Mutate decided_min (15:00) and entry_min (15:01) wildly
    for r in ohlcv2:
        if r["at"] in {"2026-12-15T15:00:00Z", "2026-12-15T15:01:00Z"}:
            r["open"] = 150.0
            r["high"] = 155.0
            r["low"] = 149.0
            r["close"] = 154.0
            r["volume"] = 999_999

    _, b1, u1, _ = load_ohlcv(_write_json(tmp_path / "o1.json", ohlcv1))
    _, b2, u2, _ = load_ohlcv(_write_json(tmp_path / "o2.json", ohlcv2))
    dec_min = minute_epoch(parse_utc_timestamp("2026-12-15T15:00:05Z"))
    open_min = minute_epoch(parse_utc_timestamp("2026-12-15T14:30:00Z"))
    f1 = _compute_causal_features(
        bars=b1,
        universe=u1,
        symbol="AAPL",
        side="LONG",
        limit_micros=100 * MICROS_PER_DOLLAR,
        session_open_min=open_min,
        decided_min=dec_min,
        entry_min=dec_min + 1,
        cache={},
    )
    f2 = _compute_causal_features(
        bars=b2,
        universe=u2,
        symbol="AAPL",
        side="LONG",
        limit_micros=100 * MICROS_PER_DOLLAR,
        session_open_min=open_min,
        decided_min=dec_min,
        entry_min=dec_min + 1,
        cache={},
    )
    assert f1 == f2


def test_occupancy_displacement_strict_retain_and_cooldown(tmp_path: Path) -> None:
    # Additive enters at 15:01 (holds 45m -> free at 15:46); incumbent decided at 15:20 is
    # displaced in hybrid and blocked in strict_retain.
    # Also test same-cut priority at 17:00 where both incumbent and additive exist
    ohlcv = _session_bars(
        "AAPL",
        "2026-12-15",
        base_price=100.0,
        overrides={
            # Force stop on MSFT test below
        },
    )
    ohlcv += _session_bars(
        "MSFT",
        "2026-12-15",
        base_price=100.0,
        overrides={
            "2026-12-15T18:01:00Z": {"open": 100.0, "high": 100.1, "low": 98.5, "close": 98.8, "volume": 5000},
        },
    )
    add_rows = [
        _proposal_row(
            session="2026-12-15", decided="2026-12-15T15:00:05.000Z", symbol="AAPL", gain_usd=100.0, loss_usd=50.0
        ),
        # Same cut as incumbent 17:00 on different symbol -> must be skipped
        _proposal_row(
            session="2026-12-15", decided="2026-12-15T17:00:05.000Z", symbol="MSFT", gain_usd=200.0, loss_usd=50.0
        ),
        # Stops out on MSFT at 18:01; re-entry at 18:10 must be blocked by 15m cooldown; 18:20 allowed
        _proposal_row(
            session="2026-12-15", decided="2026-12-15T18:00:05.000Z", symbol="MSFT", gain_usd=100.0, loss_usd=50.0
        ),
        _proposal_row(
            session="2026-12-15", decided="2026-12-15T18:10:05.000Z", symbol="MSFT", gain_usd=100.0, loss_usd=50.0
        ),
        _proposal_row(
            session="2026-12-15", decided="2026-12-15T18:20:05.000Z", symbol="MSFT", gain_usd=100.0, loss_usd=50.0
        ),
        # Final 45m cutoff (decided 20:20 vs 21:00 close -> 40m < 45m) -> blocked
        _proposal_row(
            session="2026-12-15", decided="2026-12-15T20:20:05.000Z", symbol="AAPL", gain_usd=100.0, loss_usd=50.0
        ),
    ]
    sel_rows = [
        _proposal_row(
            session="2026-12-15", decided="2026-12-15T15:20:05.000Z", symbol="AAPL", gain_usd=50.0, loss_usd=50.0
        ),
        _proposal_row(
            session="2026-12-15", decided="2026-12-15T17:00:05.000Z", symbol="AAPL", gain_usd=50.0, loss_usd=50.0
        ),
    ]
    obs_data = {
        "protocol": PROTOCOL_V49,
        "trips": [
            {
                "symbol": "AAPL",
                "side": "LONG",
                "decided": "2026-12-15T15:20:05.000Z",
                "placed": "2026-12-15T15:20:06.000Z",
                "firstFillAt": "2026-12-15T15:20:10.000Z",
                "lastEntryAt": "2026-12-15T15:20:10.000Z",
                "firstExitAt": "2026-12-15T15:35:00.000Z",
                "lastExitAt": "2026-12-15T15:35:00.000Z",
                "shares": 100,
                "entryMicros": 10_000_000_000,
                "exitMicros": 10_050_000_000,  # +$50 whole notional
                "planRewardMicros": 50_000_000,
                "planRiskMicros": 50_000_000,
            },
            {
                "symbol": "AAPL",
                "side": "LONG",
                "decided": "2026-12-15T17:00:05.000Z",
                "placed": "2026-12-15T17:00:06.000Z",
                "firstFillAt": "2026-12-15T17:00:10.000Z",
                "lastEntryAt": "2026-12-15T17:00:10.000Z",
                "firstExitAt": "2026-12-15T17:10:00.000Z",
                "lastExitAt": "2026-12-15T17:10:00.000Z",
                "shares": 100,
                "entryMicros": 10_000_000_000,
                "exitMicros": 10_010_000_000,  # +$10 whole notional
                "planRewardMicros": 50_000_000,
                "planRiskMicros": 50_000_000,
            },
        ],
        "feesMicrosByDay": {
            "2026-12-15": calculate_session_fees_micros(
                session_date="2026-12-15",
                sell_notional_micros=20_060_000_000,
                total_shares_both_sides=400,
                sell_order_shares=(100, 100),
            )["total_micros"]
        },
    }
    _, bars, universe, _ = load_ohlcv(_write_json(tmp_path / "ohlcv.json", ohlcv))
    _, additive = load_proposals(
        _write_json(tmp_path / "add.json", add_rows), source="ADDITIVE", label="additive", bars=bars, universe=universe
    )
    _, selected = load_proposals(
        _write_json(tmp_path / "sel.json", sel_rows), source="SELECTED", label="selected", bars=bars, universe=universe
    )
    _, obs_trips, fees_by_day, obs_audit = load_observed(
        _write_json(tmp_path / "obs.json", obs_data), selected=selected
    )
    assert obs_audit["total_fee_diff_micros"] == 0

    cfg = SimConfig(fill_model="realistic_adverse")
    sim_cache = {id(p): simulate_proposal(p, bars, cfg) for p in list(additive) + list(selected)}
    hyb = replay_screen(
        screen=_screen_by_name("additive_all_max_gain"),
        mode="causal_hybrid_observed_incumbent",
        sessions=["2026-12-15"],
        additive=additive,
        selected=selected,
        observed_trips=obs_trips,
        sim_cache=sim_cache,
        bars=bars,
        cfg=cfg,
        posted_fees_by_day=fees_by_day,
    )
    assert hyb["displaced_incumbent_count"] == 1
    assert hyb["displaced_observed_gross_micros"] == 50_000_000
    assert hyb["counters"]["additive_skipped_same_cut_as_incumbent"] == 1
    assert hyb["counters"]["additive_blocked_cooldown"] == 1
    assert hyb["counters"]["additive_blocked_entry_cutoff"] == 1

    strict_ret = replay_screen(
        screen=_screen_by_name("additive_all_max_gain"),
        mode="strict_retain_incumbent_ex_post",
        sessions=["2026-12-15"],
        additive=additive,
        selected=selected,
        observed_trips=obs_trips,
        sim_cache=sim_cache,
        bars=bars,
        cfg=cfg,
        posted_fees_by_day=fees_by_day,
    )
    assert strict_ret["is_ex_post_diagnostic"] is True
    assert strict_ret["displaced_incumbent_count"] == 0
    assert strict_ret["incumbent_trade_count"] == 2
    assert strict_ret["counters"]["additive_blocked_would_displace_incumbent"] == 1


def test_wis_oracle_matches_brute_force_and_bootstrap_exact() -> None:
    base_min = minute_epoch(parse_utc_timestamp("2026-12-15T15:00:00Z"))
    cands = [
        ExecutedTrade(
            "2026-12-15",
            "ADDITIVE_SIM",
            "A",
            "LONG",
            "BASE_BREAKOUT",
            "",
            base_min,
            base_min + 1,
            base_min + 10,
            base_min + 11,
            100,
            100_000_000,
            20_000_000_000,
            10_000_000_000,
            20_000,
            "TARGET",
        ),
        ExecutedTrade(
            "2026-12-15",
            "ADDITIVE_SIM",
            "B",
            "LONG",
            "BASE_BREAKOUT",
            "",
            base_min + 5,
            base_min + 6,
            base_min + 20,
            base_min + 21,
            100,
            150_000_000,
            20_000_000_000,
            10_000_000_000,
            20_000,
            "TARGET",
        ),
        ExecutedTrade(
            "2026-12-15",
            "ADDITIVE_SIM",
            "C",
            "LONG",
            "BASE_BREAKOUT",
            "",
            base_min + 11,
            base_min + 12,
            base_min + 25,
            base_min + 26,
            100,
            90_000_000,
            20_000_000_000,
            10_000_000_000,
            20_000,
            "TARGET",
        ),
        ExecutedTrade(
            "2026-12-15",
            "ADDITIVE_SIM",
            "D",
            "LONG",
            "BASE_BREAKOUT",
            "",
            base_min + 21,
            base_min + 22,
            base_min + 30,
            base_min + 31,
            100,
            70_000_000,
            20_000_000_000,
            10_000_000_000,
            20_000,
            "TARGET",
        ),
        ExecutedTrade(
            "2026-12-15",
            "ADDITIVE_SIM",
            "E",
            "LONG",
            "BASE_BREAKOUT",
            "",
            base_min + 26,
            base_min + 27,
            base_min + 35,
            base_min + 36,
            100,
            5_000_000,
            20_000_000_000,
            10_000_000_000,
            20_000,
            "TARGET",
        ),
    ]
    for bps in (0, 1, 2):
        picked = _solve_wis_1slot(cands, bps)
        assert sum(t.net_approx_micros(bps) for t in picked) == _brute_force_wis(cands, bps)

    boot = exact_day_block_bootstrap_delta([10_000_000, 20_000_000, 30_000_000], [0, 0, 0])
    assert boot["draws"] == 27
    assert boot["p_delta_gt_0"] == 1.0
    assert boot["min_loso_daily_mean_delta_micros"] == 15_000_000


def test_end_to_end_cli_determinism_and_early_close(tmp_path: Path) -> None:
    ohlcv = _session_bars("AAPL", "2026-12-15", base_price=100.0, count=210)  # Shortened early close at 18:00 UTC
    ohlcv += _session_bars("AAPL", "2026-12-16", base_price=100.0)
    add_rows = [
        # 2026-12-15 early close 18:00 UTC: decided 17:20 -> 40m to close (< 45m cutoff) -> blocked!
        _proposal_row(session="2026-12-15", decided="2026-12-15T17:20:05.000Z", symbol="AAPL"),
        # 2026-12-16 normal close 21:00 UTC: decided 15:00 -> eligible
        _proposal_row(session="2026-12-16", decided="2026-12-16T15:00:05.000Z", symbol="AAPL"),
    ]
    sel_rows = [
        _proposal_row(session="2026-12-16", decided="2026-12-16T17:00:05.000Z", symbol="AAPL"),
    ]
    obs_data = {
        "protocol": PROTOCOL_V49,
        "trips": [
            {
                "symbol": "AAPL",
                "side": "LONG",
                "decided": "2026-12-16T17:00:05.000Z",
                "placed": "2026-12-16T17:00:06.000Z",
                "firstFillAt": "2026-12-16T17:00:10.000Z",
                "lastEntryAt": "2026-12-16T17:00:10.000Z",
                "firstExitAt": "2026-12-16T17:05:00.000Z",
                "lastExitAt": "2026-12-16T17:05:00.000Z",
                "shares": 100,
                "entryMicros": 10_000_000_000,
                "exitMicros": 10_020_000_000,
                "planRewardMicros": 195_000_000,
                "planRiskMicros": 105_000_000,
            }
        ],
        "feesMicrosByDay": {
            "2026-12-15": 0,
            "2026-12-16": calculate_session_fees_micros(
                session_date="2026-12-16",
                sell_notional_micros=10_020_000_000,
                total_shares_both_sides=200,
                sell_order_shares=(100,),
            )["total_micros"],
        },
    }
    ap = _write_json(tmp_path / "additive.json", add_rows)
    sp = _write_json(tmp_path / "selected.json", sel_rows)
    op = _write_json(tmp_path / "observed.json", obs_data)
    mp = _write_json(tmp_path / "ohlcv.json", ohlcv)

    out1 = tmp_path / "r1.json"
    out2 = tmp_path / "r2.json"
    md1 = tmp_path / "r1.md"
    args_base = [
        "--additive",
        str(ap),
        "--selected",
        str(sp),
        "--observed",
        str(op),
        "--ohlcv",
        str(mp),
        "--early-close",
        "2026-12-15=18:00",
    ]
    assert main([*args_base, "--output-json", str(out1), "--output-md", str(md1)]) == 0
    assert main([*args_base, "--output-json", str(out2)]) == 0
    assert out1.read_bytes() == out2.read_bytes()
    rep = json.loads(out1.read_text(encoding="utf-8"))
    assert rep["metadata"]["has_stage2_judgment_for_additive"] is False
    assert rep["metadata"]["authorized_for_execution"] is False
    assert rep["verdict"]["verdict"] == "NO_PROMOTION"
    assert rep["observed_audit"]["total_fee_diff_micros"] == 0
    hyb = rep["primary_arms"]["additive_all_max_gain__causal_hybrid_observed_incumbent"]
    assert hyb["counters"]["additive_blocked_entry_cutoff"] == 1
    assert hyb["additive_trade_count"] == 1
    assert "NO_PROMOTION" in md1.read_text(encoding="utf-8")


def test_causal_incumbent_blocked_by_additive_post_stop_cooldown(tmp_path: Path) -> None:
    # Additive AAPL LONG decided 15:00 stops out at 15:01; selected AAPL LONG decided 15:10 is within 15m.
    ohlcv = _session_bars(
        "AAPL",
        "2026-12-15",
        base_price=100.0,
        overrides={
            "2026-12-15T15:01:00Z": {"open": 100.0, "high": 100.1, "low": 98.5, "close": 98.8, "volume": 5000},
        },
    )
    add_rows = [
        _proposal_row(
            session="2026-12-15",
            decided="2026-12-15T15:00:05.000Z",
            symbol="AAPL",
            side="LONG",
            gain_usd=100.0,
            loss_usd=50.0,
        ),
    ]
    sel_rows = [
        _proposal_row(
            session="2026-12-15",
            decided="2026-12-15T15:10:05.000Z",
            symbol="AAPL",
            side="LONG",
            gain_usd=50.0,
            loss_usd=50.0,
        ),
    ]
    obs_data = {
        "protocol": PROTOCOL_V49,
        "trips": [
            {
                "symbol": "AAPL",
                "side": "LONG",
                "decided": "2026-12-15T15:10:05.000Z",
                "placed": "2026-12-15T15:10:06.000Z",
                "firstFillAt": "2026-12-15T15:10:10.000Z",
                "lastEntryAt": "2026-12-15T15:10:10.000Z",
                "firstExitAt": "2026-12-15T15:20:00.000Z",
                "lastExitAt": "2026-12-15T15:20:00.000Z",
                "shares": 100,
                "entryMicros": 10_000_000_000,
                "exitMicros": 10_020_000_000,
                "planRewardMicros": 50_000_000,
                "planRiskMicros": 50_000_000,
            }
        ],
        "feesMicrosByDay": {
            "2026-12-15": calculate_session_fees_micros(
                session_date="2026-12-15",
                sell_notional_micros=10_020_000_000,
                total_shares_both_sides=200,
                sell_order_shares=(100,),
            )["total_micros"]
        },
    }
    _, bars, universe, _ = load_ohlcv(_write_json(tmp_path / "ohlcv.json", ohlcv))
    _, additive = load_proposals(
        _write_json(tmp_path / "add.json", add_rows),
        source="ADDITIVE",
        label="additive",
        bars=bars,
        universe=universe,
    )
    _, selected = load_proposals(
        _write_json(tmp_path / "sel.json", sel_rows),
        source="SELECTED",
        label="selected",
        bars=bars,
        universe=universe,
    )
    _, obs_trips, fees_by_day, _ = load_observed(_write_json(tmp_path / "obs.json", obs_data), selected=selected)

    cfg_cd = SimConfig(fill_model="realistic_adverse", post_stop_cooldown_minutes=15)
    cache_cd = {id(p): simulate_proposal(p, bars, cfg_cd) for p in list(additive) + list(selected)}
    for mode in ("causal_pure_sim_incumbent", "causal_hybrid_observed_incumbent"):
        arm = replay_screen(
            screen=_screen_by_name("additive_all_max_gain"),
            mode=mode,
            sessions=["2026-12-15"],
            additive=additive,
            selected=selected,
            observed_trips=obs_trips,
            sim_cache=cache_cd,
            bars=bars,
            cfg=cfg_cd,
            posted_fees_by_day=fees_by_day,
        )
        assert arm["incumbent_trade_count"] == 0
        assert arm["additive_trade_count"] == 1
        assert arm["displaced_incumbent_count"] == 1
        assert arm["counters"]["incumbent_displaced_by_additive_cooldown"] == 1
        assert arm["displaced_incumbents"][0]["displacement_reason"] == "ADDITIVE_COOLDOWN"

    cfg_nocd = SimConfig(fill_model="realistic_adverse", post_stop_cooldown_minutes=0)
    cache_nocd = {id(p): simulate_proposal(p, bars, cfg_nocd) for p in list(additive) + list(selected)}
    for mode in ("causal_pure_sim_incumbent", "causal_hybrid_observed_incumbent"):
        arm_nocd = replay_screen(
            screen=_screen_by_name("additive_all_max_gain"),
            mode=mode,
            sessions=["2026-12-15"],
            additive=additive,
            selected=selected,
            observed_trips=obs_trips,
            sim_cache=cache_nocd,
            bars=bars,
            cfg=cfg_nocd,
            posted_fees_by_day=fees_by_day,
        )
        assert arm_nocd["incumbent_trade_count"] == 1
        assert arm_nocd["displaced_incumbent_count"] == 0

    for mode in ("strict_retain_incumbent_ex_post", "strict_retain_pure_sim_ex_post"):
        sr = replay_screen(
            screen=_screen_by_name("additive_all_max_gain"),
            mode=mode,
            sessions=["2026-12-15"],
            additive=additive,
            selected=selected,
            observed_trips=obs_trips,
            sim_cache=cache_cd,
            bars=bars,
            cfg=cfg_cd,
            posted_fees_by_day=fees_by_day,
        )
        assert sr["incumbent_trade_count"] == 1
        assert sr["additive_trade_count"] == 0
        assert sr["displaced_incumbent_count"] == 0
        assert sr["counters"]["additive_blocked_would_displace_incumbent"] == 1


def test_oracle_completeness_scoped_to_eligible_candidates(tmp_path: Path) -> None:
    # Missing 20:31 (inside final 45m cutoff before 21:00 close) and 16:01 (shared cut with selected).
    ohlcv = _session_bars(
        "AAPL",
        "2026-12-15",
        base_price=100.0,
        skip={"2026-12-15T16:01:00Z", "2026-12-15T20:31:00Z"},
    )
    ohlcv += _session_bars("MSFT", "2026-12-15", base_price=100.0)
    add_rows = [
        _proposal_row(session="2026-12-15", decided="2026-12-15T15:00:05.000Z", symbol="AAPL"),
        # Shared cut with selected MSFT 16:00 -> excluded from empty/combined/strict_retain, eligible in all_cuts
        _proposal_row(session="2026-12-15", decided="2026-12-15T16:00:05.000Z", symbol="AAPL"),
        # Inside final 45m cutoff (30m before 21:00 close) -> excluded under 45m cutoff, eligible under 5m cutoff
        _proposal_row(session="2026-12-15", decided="2026-12-15T20:30:05.000Z", symbol="AAPL"),
    ]
    sel_rows = [
        _proposal_row(session="2026-12-15", decided="2026-12-15T16:00:05.000Z", symbol="MSFT"),
    ]
    _, bars, universe, _ = load_ohlcv(_write_json(tmp_path / "ohlcv.json", ohlcv))
    _, additive = load_proposals(
        _write_json(tmp_path / "add.json", add_rows),
        source="ADDITIVE",
        label="additive",
        bars=bars,
        universe=universe,
    )
    _, selected = load_proposals(
        _write_json(tmp_path / "sel.json", sel_rows),
        source="SELECTED",
        label="selected",
        bars=bars,
        universe=universe,
    )

    cfg_45 = SimConfig(fill_model="realistic_adverse", additive_entry_cutoff_minutes_before_close=45)
    oracles_45 = compute_hindsight_oracles(
        sessions=["2026-12-15"],
        additive_results=[simulate_proposal(p, bars, cfg_45) for p in additive],
        selected_cut_keys={p.cut_key for p in selected},
        selected_props=selected,
        observed_trips=(),
        cfg=cfg_45,
    )
    for name in (
        "oracle_additive_empty_cuts_1slot",
        "oracle_combined_with_observed_incumbent_1slot",
        "oracle_additive_strict_retain_observed_1slot",
        "oracle_additive_unconstrained_per_receipt",
    ):
        assert oracles_45[name]["complete_net_available"] is True
        assert oracles_45[name]["net_micros_by_bps"]["1"] is not None
    assert oracles_45["oracle_additive_all_cuts_1slot"]["complete_net_available"] is False
    assert oracles_45["oracle_additive_all_cuts_1slot"]["net_micros_by_bps"]["1"] is None

    # Under 5m cutoff with 16:01 present (only 20:31 missing), all oracles become incomplete.
    ohlcv_5 = _session_bars("AAPL", "2026-12-15", base_price=100.0, skip={"2026-12-15T20:31:00Z"})
    ohlcv_5 += _session_bars("MSFT", "2026-12-15", base_price=100.0)
    _, bars_5, universe_5, _ = load_ohlcv(_write_json(tmp_path / "ohlcv5.json", ohlcv_5))
    _, additive_5 = load_proposals(
        _write_json(tmp_path / "add5.json", add_rows),
        source="ADDITIVE",
        label="additive",
        bars=bars_5,
        universe=universe_5,
    )
    _, selected_5 = load_proposals(
        _write_json(tmp_path / "sel5.json", sel_rows),
        source="SELECTED",
        label="selected",
        bars=bars_5,
        universe=universe_5,
    )
    cfg_5 = SimConfig(fill_model="realistic_adverse", additive_entry_cutoff_minutes_before_close=5)
    oracles_5 = compute_hindsight_oracles(
        sessions=["2026-12-15"],
        additive_results=[simulate_proposal(p, bars_5, cfg_5) for p in additive_5],
        selected_cut_keys={p.cut_key for p in selected_5},
        selected_props=selected_5,
        observed_trips=(),
        cfg=cfg_5,
    )
    for name, oracle in oracles_5.items():
        assert oracle["complete_net_available"] is False, name
        assert oracle["net_micros_by_bps"]["1"] is None, name


def test_bidirectional_cooldown_and_slot_release_chronology(tmp_path: Path) -> None:
    # Part A: observed incumbent stop at 15:01:45Z blocks additive at 15:16:05Z (14m20s < 15m)
    # and allows additive at 15:16:50Z (15m05s >= 15m).
    ohlcv_a = _session_bars("AAPL", "2026-12-15", base_price=100.0)
    sel_a = [
        _proposal_row(
            session="2026-12-15",
            decided="2026-12-15T15:00:05.000Z",
            symbol="AAPL",
            side="LONG",
            gain_usd=50.0,
            loss_usd=50.0,
        ),
    ]
    add_a = [
        _proposal_row(
            session="2026-12-15",
            decided="2026-12-15T15:16:05.000Z",
            symbol="AAPL",
            side="LONG",
            gain_usd=100.0,
            loss_usd=50.0,
        ),
        _proposal_row(
            session="2026-12-15",
            decided="2026-12-15T15:16:50.000Z",
            symbol="AAPL",
            side="LONG",
            gain_usd=100.0,
            loss_usd=50.0,
        ),
    ]
    obs_a = {
        "protocol": PROTOCOL_V49,
        "trips": [
            {
                "symbol": "AAPL",
                "side": "LONG",
                "decided": "2026-12-15T15:00:05.000Z",
                "placed": "2026-12-15T15:00:06.000Z",
                "firstFillAt": "2026-12-15T15:00:10.000Z",
                "lastEntryAt": "2026-12-15T15:00:10.000Z",
                "firstExitAt": "2026-12-15T15:01:45.000Z",
                "lastExitAt": "2026-12-15T15:01:45.000Z",
                "shares": 100,
                "entryMicros": 10_000_000_000,
                "exitMicros": 9_900_000_000,  # -$100 stop exit
                "planRewardMicros": 50_000_000,
                "planRiskMicros": 50_000_000,
            }
        ],
        "feesMicrosByDay": {
            "2026-12-15": calculate_session_fees_micros(
                session_date="2026-12-15",
                sell_notional_micros=9_900_000_000,
                total_shares_both_sides=200,
                sell_order_shares=(100,),
            )["total_micros"]
        },
    }
    _, bars_a, uni_a, _ = load_ohlcv(_write_json(tmp_path / "oa.json", ohlcv_a))
    _, additive_a = load_proposals(
        _write_json(tmp_path / "aa.json", add_a), source="ADDITIVE", label="additive", bars=bars_a, universe=uni_a
    )
    _, selected_a = load_proposals(
        _write_json(tmp_path / "sa.json", sel_a), source="SELECTED", label="selected", bars=bars_a, universe=uni_a
    )
    _, obs_trips_a, fees_a, _ = load_observed(_write_json(tmp_path / "obsa.json", obs_a), selected=selected_a)
    cfg = SimConfig(fill_model="realistic_adverse", post_stop_cooldown_minutes=15)
    cache_a = {id(p): simulate_proposal(p, bars_a, cfg) for p in list(additive_a) + list(selected_a)}
    hyb_a = replay_screen(
        screen=_screen_by_name("additive_all_max_gain"),
        mode="causal_hybrid_observed_incumbent",
        sessions=["2026-12-15"],
        additive=additive_a,
        selected=selected_a,
        observed_trips=obs_trips_a,
        sim_cache=cache_a,
        bars=bars_a,
        cfg=cfg,
        posted_fees_by_day=fees_a,
    )
    assert hyb_a["counters"]["additive_blocked_cooldown"] == 1
    assert hyb_a["additive_trade_count"] == 1

    # Part B: simulated intrabar stop on 15:01 (free_at_min=15:02) enforces full 15m cooldown until 15:17.
    # Open-of-bar STOP_GAP on 15:02 (free_at_min=15:02) releases slot on 15:02:05Z and expires at 15:17.
    ohlcv_b = _session_bars(
        "AAPL",
        "2026-12-15",
        base_price=100.0,
        overrides={
            "2026-12-15T15:01:00Z": {"open": 100.0, "high": 100.1, "low": 98.5, "close": 98.8, "volume": 5000},
        },
    )
    add_b = [
        _proposal_row(session="2026-12-15", decided="2026-12-15T15:00:05.000Z", symbol="AAPL"),
        _proposal_row(session="2026-12-15", decided="2026-12-15T15:16:05.000Z", symbol="AAPL"),
        _proposal_row(session="2026-12-15", decided="2026-12-15T15:17:05.000Z", symbol="AAPL"),
    ]
    _, bars_b, uni_b, _ = load_ohlcv(_write_json(tmp_path / "ob.json", ohlcv_b))
    _, additive_b = load_proposals(
        _write_json(tmp_path / "ab.json", add_b), source="ADDITIVE", label="additive", bars=bars_b, universe=uni_b
    )
    cache_b = {id(p): simulate_proposal(p, bars_b, cfg) for p in additive_b}
    standalone_b = replay_screen(
        screen=_screen_by_name("additive_all_max_gain"),
        mode="additive_standalone_empty_cuts",
        sessions=["2026-12-15"],
        additive=additive_b,
        selected=(),
        observed_trips=(),
        sim_cache=cache_b,
        bars=bars_b,
        cfg=cfg,
    )
    assert standalone_b["counters"]["additive_blocked_cooldown"] == 1
    assert standalone_b["additive_trade_count"] == 2

    # Open-of-bar STOP_GAP on 15:02 releases slot immediately at 15:02:05Z for another symbol (MSFT).
    # MSFT exits at open of 15:04 (STOP_GAP), freeing the slot before AAPL 15:16:05 (cooldown) and 15:17:05 (allowed).
    ohlcv_c = _session_bars(
        "AAPL",
        "2026-12-15",
        base_price=100.0,
        overrides={
            "2026-12-15T15:02:00Z": {"open": 98.5, "high": 99.0, "low": 98.0, "close": 98.5, "volume": 5000},
        },
    )
    ohlcv_c += _session_bars(
        "MSFT",
        "2026-12-15",
        base_price=100.0,
        overrides={
            "2026-12-15T15:04:00Z": {"open": 98.5, "high": 99.0, "low": 98.0, "close": 98.5, "volume": 5000},
        },
    )
    add_c = [
        _proposal_row(session="2026-12-15", decided="2026-12-15T15:00:05.000Z", symbol="AAPL"),
        _proposal_row(session="2026-12-15", decided="2026-12-15T15:02:05.000Z", symbol="MSFT"),
        _proposal_row(session="2026-12-15", decided="2026-12-15T15:16:05.000Z", symbol="AAPL"),
        _proposal_row(session="2026-12-15", decided="2026-12-15T15:17:05.000Z", symbol="AAPL"),
    ]
    _, bars_c, uni_c, _ = load_ohlcv(_write_json(tmp_path / "oc.json", ohlcv_c))
    _, additive_c = load_proposals(
        _write_json(tmp_path / "ac.json", add_c), source="ADDITIVE", label="additive", bars=bars_c, universe=uni_c
    )
    cache_c = {id(p): simulate_proposal(p, bars_c, cfg) for p in additive_c}
    standalone_c = replay_screen(
        screen=_screen_by_name("additive_all_max_gain"),
        mode="additive_standalone_empty_cuts",
        sessions=["2026-12-15"],
        additive=additive_c,
        selected=(),
        observed_trips=(),
        sim_cache=cache_c,
        bars=bars_c,
        cfg=cfg,
    )
    assert standalone_c["counters"].get("additive_skipped_slot_occupied", 0) == 0
    assert standalone_c["counters"]["additive_blocked_cooldown"] == 1
    assert standalone_c["additive_trade_count"] == 3

    # Part C: observed incumbent exiting at 15:10:02Z blocks additive at 15:10:01Z (same min)
    # and admits additive at 15:10:30Z (enters at 15:11, non-overlapping).
    ohlcv_d = _session_bars("AAPL", "2026-12-15", base_price=100.0)
    ohlcv_d += _session_bars("MSFT", "2026-12-15", base_price=100.0)
    sel_d = [_proposal_row(session="2026-12-15", decided="2026-12-15T15:00:05.000Z", symbol="AAPL")]
    add_d = [
        _proposal_row(session="2026-12-15", decided="2026-12-15T15:10:01.000Z", symbol="MSFT"),
        _proposal_row(session="2026-12-15", decided="2026-12-15T15:10:30.000Z", symbol="MSFT"),
    ]
    obs_d = {
        "protocol": PROTOCOL_V49,
        "trips": [
            {
                "symbol": "AAPL",
                "side": "LONG",
                "decided": "2026-12-15T15:00:05.000Z",
                "placed": "2026-12-15T15:00:06.000Z",
                "firstFillAt": "2026-12-15T15:00:10.000Z",
                "lastEntryAt": "2026-12-15T15:00:10.000Z",
                "firstExitAt": "2026-12-15T15:10:02.000Z",
                "lastExitAt": "2026-12-15T15:10:02.000Z",
                "shares": 100,
                "entryMicros": 10_000_000_000,
                "exitMicros": 10_020_000_000,
                "planRewardMicros": 195_000_000,
                "planRiskMicros": 105_000_000,
            }
        ],
        "feesMicrosByDay": {
            "2026-12-15": calculate_session_fees_micros(
                session_date="2026-12-15",
                sell_notional_micros=10_020_000_000,
                total_shares_both_sides=200,
                sell_order_shares=(100,),
            )["total_micros"]
        },
    }
    _, bars_d, uni_d, _ = load_ohlcv(_write_json(tmp_path / "od.json", ohlcv_d))
    _, additive_d = load_proposals(
        _write_json(tmp_path / "ad.json", add_d), source="ADDITIVE", label="additive", bars=bars_d, universe=uni_d
    )
    _, selected_d = load_proposals(
        _write_json(tmp_path / "sd.json", sel_d), source="SELECTED", label="selected", bars=bars_d, universe=uni_d
    )
    _, obs_trips_d, fees_d, _ = load_observed(_write_json(tmp_path / "obsd.json", obs_d), selected=selected_d)
    cache_d = {id(p): simulate_proposal(p, bars_d, cfg) for p in list(additive_d) + list(selected_d)}
    hyb_d = replay_screen(
        screen=_screen_by_name("additive_all_max_gain"),
        mode="causal_hybrid_observed_incumbent",
        sessions=["2026-12-15"],
        additive=additive_d,
        selected=selected_d,
        observed_trips=obs_trips_d,
        sim_cache=cache_d,
        bars=bars_d,
        cfg=cfg,
        posted_fees_by_day=fees_d,
    )
    assert hyb_d["counters"]["additive_skipped_slot_occupied"] == 1
    assert hyb_d["additive_trade_count"] == 1
    assert hyb_d["incumbent_trade_count"] == 1


def test_no_hardcoded_sample_counts_and_explicit_authority_flags(tmp_path: Path) -> None:
    ohlcv = _session_bars("AAPL", "2026-12-15", base_price=100.0)
    ohlcv += _session_bars("AAPL", "2026-12-16", base_price=100.0)
    add_rows = [_proposal_row(session="2026-12-16", decided="2026-12-16T15:00:05.000Z", symbol="AAPL")]
    sel_rows = [_proposal_row(session="2026-12-16", decided="2026-12-16T17:00:05.000Z", symbol="AAPL")]
    obs_data = {
        "protocol": PROTOCOL_V49,
        "trips": [
            {
                "symbol": "AAPL",
                "side": "LONG",
                "decided": "2026-12-16T17:00:05.000Z",
                "placed": "2026-12-16T17:00:06.000Z",
                "firstFillAt": "2026-12-16T17:00:10.000Z",
                "lastEntryAt": "2026-12-16T17:00:10.000Z",
                "firstExitAt": "2026-12-16T17:05:00.000Z",
                "lastExitAt": "2026-12-16T17:05:00.000Z",
                "shares": 100,
                "entryMicros": 10_000_000_000,
                "exitMicros": 10_020_000_000,
                "planRewardMicros": 195_000_000,
                "planRiskMicros": 105_000_000,
            }
        ],
        "feesMicrosByDay": {
            "2026-12-15": 0,
            "2026-12-16": calculate_session_fees_micros(
                session_date="2026-12-16",
                sell_notional_micros=10_020_000_000,
                total_shares_both_sides=200,
                sell_order_shares=(100,),
            )["total_micros"],
        },
    }
    ap = _write_json(tmp_path / "additive.json", add_rows)
    sp = _write_json(tmp_path / "selected.json", sel_rows)
    op = _write_json(tmp_path / "observed.json", obs_data)
    mp = _write_json(tmp_path / "ohlcv.json", ohlcv)
    out_json = tmp_path / "out.json"
    out_md = tmp_path / "out.md"
    assert (
        main(
            [
                "--additive",
                str(ap),
                "--selected",
                str(sp),
                "--observed",
                str(op),
                "--ohlcv",
                str(mp),
                "--output-json",
                str(out_json),
                "--output-md",
                str(out_md),
            ]
        )
        == 0
    )
    rep = json.loads(out_json.read_text(encoding="utf-8"))
    md = out_md.read_text(encoding="utf-8")

    assert "2026-12-15 to 2026-12-16" in md
    assert "1 realized trips" in md
    assert "`selected.json` 1 vs `observed.json` 1" in md
    assert "ex-post non-causal diagnostic" in md
    for stale in ("62 realized trips", "all 62 observed trips", "observed 62 trips", "incl. 37 shared", "Dec 14-18"):
        assert stale not in md
        assert stale not in json.dumps(rep["metadata"]["limitations"])
        assert stale not in json.dumps(rep["hindsight_oracles"])
    assert rep["observed_baseline"]["executable_earnings"] is True
    for oracle in rep["hindsight_oracles"].values():
        assert oracle["is_hindsight_oracle"] is True
        assert oracle["tradable"] is False
        assert oracle["has_stage2_judgment_for_additive"] is False
        assert oracle["authorized_for_execution"] is False
        assert oracle["executable_earnings"] is False
    unc = rep["hindsight_oracles"]["oracle_additive_unconstrained_per_receipt"]
    assert unc["is_ex_post_diagnostic"] is True
    assert (
        rep["primary_arms"]["additive_all_max_gain__strict_retain_incumbent_ex_post"]["is_ex_post_diagnostic"] is True
    )
    assert (
        rep["primary_arms"]["additive_all_max_gain__causal_hybrid_observed_incumbent"]["executable_earnings"] is False
    )


def test_write_and_verify_text_detects_corrupt_readback(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    jp = tmp_path / "sub" / "report.json"
    mp = tmp_path / "sub" / "summary.md"
    j_content = json.dumps({"ok": True}) + "\n"
    m_content = "# Summary\n"
    assert write_and_verify_text(jp, j_content, expect_json=True) == hashlib.sha256(j_content.encode()).hexdigest()
    assert write_and_verify_text(mp, m_content) == hashlib.sha256(m_content.encode()).hexdigest()

    monkeypatch.setattr(Path, "read_bytes", lambda _self: b"corrupted")
    with pytest.raises(OSError, match="Readback verification failed"):
        write_and_verify_text(jp, j_content, expect_json=True)
    with pytest.raises(OSError, match="Readback verification failed"):
        write_and_verify_text(mp, m_content)


def _brute_force_wis_cooldown(cands: list[ExecutedTrade], bps: int, cooldown_minutes: int) -> int:
    best = 0
    for r in range(1, len(cands) + 1):
        for subset in itertools.combinations(cands, r):
            ordered = sorted(subset, key=lambda t: (t.entry_min, t.free_at_min, t.decided_min, t.symbol))
            ok = True
            for i in range(len(ordered)):
                for j in range(i + 1, len(ordered)):
                    if ordered[i].free_at_min > ordered[j].decided_min:
                        ok = False
                        break
                    if _trade_stop_cooldown_conflict(ordered[i], ordered[j], cooldown_minutes):
                        ok = False
                        break
                if not ok:
                    break
            if ok:
                val = sum(t.net_approx_micros(bps) for t in ordered)
                if val > best:
                    best = val
    return best


def test_strict_retain_pure_sim_enforces_incumbent_cooldown(tmp_path: Path) -> None:
    ohlcv = _session_bars(
        "AAPL",
        "2026-12-15",
        base_price=100.0,
        overrides={
            "2026-12-15T15:01:00Z": {"open": 100.0, "high": 100.1, "low": 98.5, "close": 98.8, "volume": 5000},
        },
    )
    sel_rows = [
        _proposal_row(session="2026-12-15", decided="2026-12-15T15:00:05.000Z", symbol="AAPL"),
        _proposal_row(session="2026-12-15", decided="2026-12-15T15:10:05.000Z", symbol="AAPL"),
    ]
    _, bars, universe, _ = load_ohlcv(_write_json(tmp_path / "ohlcv.json", ohlcv))
    _, selected = load_proposals(
        _write_json(tmp_path / "sel.json", sel_rows),
        source="SELECTED",
        label="selected",
        bars=bars,
        universe=universe,
    )
    cfg = SimConfig(fill_model="realistic_adverse", post_stop_cooldown_minutes=15)
    sim_cache = {id(p): simulate_proposal(p, bars, cfg) for p in selected}
    causal = replay_screen(
        screen=_screen_by_name("incumbent_only_sim"),
        mode="causal_pure_sim_incumbent",
        sessions=["2026-12-15"],
        additive=(),
        selected=selected,
        observed_trips=(),
        sim_cache=sim_cache,
        bars=bars,
        cfg=cfg,
    )
    strict_ret = replay_screen(
        screen=_screen_by_name("incumbent_only_sim"),
        mode="strict_retain_pure_sim_ex_post",
        sessions=["2026-12-15"],
        additive=(),
        selected=selected,
        observed_trips=(),
        sim_cache=sim_cache,
        bars=bars,
        cfg=cfg,
    )
    assert causal["trade_count"] == 1
    assert strict_ret["trade_count"] == 1
    assert causal["counters"]["incumbent_blocked_cooldown_by_incumbent"] == 1
    assert strict_ret["counters"]["incumbent_blocked_cooldown_by_incumbent"] == 1
    assert strict_ret["net_micros_by_bps"] == causal["net_micros_by_bps"]


def test_oracle_enforces_be30_post_stop_cooldown(tmp_path: Path) -> None:
    base_min = minute_epoch(parse_utc_timestamp("2026-12-15T15:00:00Z"))
    aapl_be30 = ExecutedTrade(
        "2026-12-15",
        "ADDITIVE_SIM",
        "AAPL",
        "LONG",
        "BASE_BREAKOUT",
        "2026-12-15T15:00:05Z",
        base_min,
        base_min + 1,
        base_min + 3,
        base_min + 3,
        100,
        100_000_000,
        20_000_000_000,
        10_000_000_000,
        20_000,
        "BE30_STOP_GAP",
        be30_armed=True,
    )
    aapl_reentry = ExecutedTrade(
        "2026-12-15",
        "ADDITIVE_SIM",
        "AAPL",
        "LONG",
        "BASE_BREAKOUT",
        "2026-12-15T15:05:05Z",
        base_min + 5,
        base_min + 6,
        base_min + 10,
        base_min + 11,
        100,
        120_000_000,
        20_000_000_000,
        10_000_000_000,
        20_000,
        "TARGET",
    )
    msft_alt = ExecutedTrade(
        "2026-12-15",
        "ADDITIVE_SIM",
        "MSFT",
        "LONG",
        "BASE_BREAKOUT",
        "2026-12-15T15:05:05Z",
        base_min + 5,
        base_min + 6,
        base_min + 10,
        base_min + 11,
        100,
        50_000_000,
        20_000_000_000,
        10_000_000_000,
        20_000,
        "TARGET",
    )
    aapl_after_cd = ExecutedTrade(
        "2026-12-15",
        "ADDITIVE_SIM",
        "AAPL",
        "LONG",
        "BASE_BREAKOUT",
        "2026-12-15T15:18:05Z",
        base_min + 18,
        base_min + 19,
        base_min + 22,
        base_min + 22,
        100,
        40_000_000,
        20_000_000_000,
        10_000_000_000,
        20_000,
        "TARGET_OPEN",
    )
    cands = [aapl_be30, aapl_reentry, msft_alt, aapl_after_cd]

    # Without cooldown, both AAPL BE30 stop (15:00) and AAPL 15:05 are picked.
    picked_nocd = _solve_wis_1slot(cands, 1, post_stop_cooldown_minutes=0)
    assert sum(t.net_approx_micros(1) for t in picked_nocd) == _brute_force_wis_cooldown(cands, 1, 0)
    assert {t.decided_min for t in picked_nocd if t.symbol == "AAPL"} == {base_min, base_min + 5, base_min + 18}

    # With 15m cooldown, AAPL 15:00 + AAPL 15:05 cannot both be selected; matches exact brute-force.
    picked_cd = _solve_wis_1slot(cands, 1, post_stop_cooldown_minutes=15)
    assert sum(t.net_approx_micros(1) for t in picked_cd) == _brute_force_wis_cooldown(cands, 1, 15)
    assert not (aapl_be30 in picked_cd and aapl_reentry in picked_cd)

    # Strict-retain oracle also excludes an additive AAPL LONG cooled down by a prior observed AAPL LONG stop.
    ohlcv = _session_bars("AAPL", "2026-12-15", base_price=100.0)
    sel_rows = [_proposal_row(session="2026-12-15", decided="2026-12-15T15:00:05.000Z", symbol="AAPL")]
    add_rows = [
        _proposal_row(session="2026-12-15", decided="2026-12-15T15:10:05.000Z", symbol="AAPL"),
        _proposal_row(session="2026-12-15", decided="2026-12-15T15:20:05.000Z", symbol="AAPL"),
    ]
    obs_data = {
        "protocol": PROTOCOL_V49,
        "trips": [
            {
                "symbol": "AAPL",
                "side": "LONG",
                "decided": "2026-12-15T15:00:05.000Z",
                "placed": "2026-12-15T15:00:06.000Z",
                "firstFillAt": "2026-12-15T15:00:10.000Z",
                "lastEntryAt": "2026-12-15T15:00:10.000Z",
                "firstExitAt": "2026-12-15T15:01:45.000Z",
                "lastExitAt": "2026-12-15T15:01:45.000Z",
                "shares": 100,
                "entryMicros": 10_000_000_000,
                "exitMicros": 9_900_000_000,
                "planRewardMicros": 195_000_000,
                "planRiskMicros": 105_000_000,
            }
        ],
        "feesMicrosByDay": {
            "2026-12-15": calculate_session_fees_micros(
                session_date="2026-12-15",
                sell_notional_micros=9_900_000_000,
                total_shares_both_sides=200,
                sell_order_shares=(100,),
            )["total_micros"]
        },
    }
    _, bars, uni, _ = load_ohlcv(_write_json(tmp_path / "ohlcv.json", ohlcv))
    _, selected = load_proposals(
        _write_json(tmp_path / "sel.json", sel_rows), source="SELECTED", label="selected", bars=bars, universe=uni
    )
    _, additive = load_proposals(
        _write_json(tmp_path / "add.json", add_rows), source="ADDITIVE", label="additive", bars=bars, universe=uni
    )
    _, obs_trips, _, _ = load_observed(_write_json(tmp_path / "obs.json", obs_data), selected=selected)
    cfg = SimConfig(fill_model="realistic_adverse", post_stop_cooldown_minutes=15)
    oracles = compute_hindsight_oracles(
        sessions=["2026-12-15"],
        additive_results=[simulate_proposal(p, bars, cfg) for p in additive],
        selected_cut_keys={p.cut_key for p in selected},
        selected_props=selected,
        observed_trips=obs_trips,
        cfg=cfg,
    )
    sr_oracle = oracles["oracle_additive_strict_retain_observed_1slot"]
    assert sr_oracle["cooldown_enforced"] is True
    assert sr_oracle["post_stop_cooldown_minutes"] == 15
    assert sr_oracle["pool_size"] == 1


def test_verdict_qualifies_across_all_eligible_causal_screens() -> None:
    primary_arms = {
        "screen_a__causal_hybrid_observed_incumbent": {
            "screen": "screen_a",
            "mode": "causal_hybrid_observed_incumbent",
            "complete_net_available": True,
            "net_micros_by_bps": {"1": 900_000_000},
            "sessions_ge_500_usd_1bp": 1,
            "net_excl_best_session_1bp_micros": 100_000_000,
            "net_excl_best_trade_1bp_micros": 100_000_000,
        },
        "screen_b__causal_hybrid_observed_incumbent": {
            "screen": "screen_b",
            "mode": "causal_hybrid_observed_incumbent",
            "complete_net_available": True,
            "net_micros_by_bps": {"1": 1_000_000_000},
            "sessions_ge_500_usd_1bp": 1,
            "net_excl_best_session_1bp_micros": -50_000_000,
            "net_excl_best_trade_1bp_micros": -50_000_000,
        },
    }
    verdict = _derive_verdict(oracles={}, primary_arms=primary_arms)
    assert verdict["verdict"] == "PROMISING_FOR_STAGE2_STUDY"
    assert verdict["best_causal_hybrid_screen"] == "screen_b"
    assert verdict["qualifying_causal_hybrid_screens"] == ["screen_a"]


def test_additive_only_session_without_posted_fees_succeeds(tmp_path: Path) -> None:
    ohlcv = _session_bars("AAPL", "2026-12-15", base_price=100.0)
    add_rows = [_proposal_row(session="2026-12-15", decided="2026-12-15T15:00:05.000Z", symbol="AAPL")]
    obs_data = {"protocol": PROTOCOL_V49, "trips": [], "feesMicrosByDay": {}}

    ap = _write_json(tmp_path / "additive.json", add_rows)
    sp = _write_json(tmp_path / "selected.json", [])
    op = _write_json(tmp_path / "observed.json", obs_data)
    mp = _write_json(tmp_path / "ohlcv.json", ohlcv)

    rep = run_study(additive_path=ap, selected_path=sp, observed_path=op, ohlcv_path=mp)
    assert rep["observed_baseline"]["trade_count"] == 0
    assert rep["observed_baseline"]["fees_micros"] == 0
    assert rep["observed_baseline"]["complete_net_available"] is True
    inc_hyb = rep["primary_arms"]["incumbent_only_sim__causal_hybrid_observed_incumbent"]
    assert inc_hyb["trade_count"] == 0
    assert inc_hyb["fees_micros"] == 0
    add_hyb = rep["primary_arms"]["additive_all_max_gain__causal_hybrid_observed_incumbent"]
    assert add_hyb["additive_trade_count"] == 1
    assert add_hyb["complete_net_available"] is True

    out_json = tmp_path / "report.json"
    out_md = tmp_path / "summary.md"
    assert (
        main(
            [
                "--additive",
                str(ap),
                "--selected",
                str(sp),
                "--observed",
                str(op),
                "--ohlcv",
                str(mp),
                "--output-json",
                str(out_json),
                "--output-md",
                str(out_md),
            ]
        )
        == 0
    )
    assert out_json.exists() and out_md.exists()

    # Fail closed if a session actually has observed trips but no posted fee entry.
    base_min = minute_epoch(parse_utc_timestamp("2026-12-15T15:00:00Z"))
    obs_trade = ExecutedTrade(
        "2026-12-15",
        "OBSERVED",
        "AAPL",
        "LONG",
        "BASE_BREAKOUT",
        "2026-12-15T15:00:05.000Z",
        base_min,
        base_min,
        base_min + 5,
        base_min + 5,
        100,
        20_000_000,
        20_020_000_000,
        10_020_000_000,
        220_000,
        "OBSERVED_EXIT",
    )
    with pytest.raises(ValueError, match="Missing feesMicrosByDay entry for observed session 2026-12-15"):
        _summarize_trades(
            name="missing_fee_check",
            sessions=["2026-12-15"],
            trades=[obs_trade],
            session_complete={"2026-12-15": True},
            posted_fees_by_day={},
            is_observed_realized=True,
        )


def test_pending_unfillable_entry_reserves_slot_causally(tmp_path: Path) -> None:
    # Exact #4990773282 reproducer: toggling ONLY AAPL's 15:01 low between unfillable (100.50) and
    # filled (99.95, open target exit at 15:02) must NOT change whether 15:00:30 MSFT or 15:01:30 NVDA
    # are admitted. META at 15:02:05 is admitted once bar 15:01 completes.
    def _build_bars(aapl_1501: dict[str, Any], *, aapl_1501_vol: int | None = None) -> list[dict[str, Any]]:
        bar_1501 = dict(aapl_1501)
        if aapl_1501_vol is not None:
            bar_1501["volume"] = aapl_1501_vol
        rows = _session_bars(
            "AAPL",
            "2026-12-15",
            base_price=100.0,
            overrides={
                "2026-12-15T15:01:00Z": bar_1501,
                "2026-12-15T15:02:00Z": {"open": 102.5, "high": 102.6, "low": 102.0, "close": 102.4, "volume": 5000},
            },
        )
        rows += _session_bars("MSFT", "2026-12-15", base_price=100.0)
        rows += _session_bars("NVDA", "2026-12-15", base_price=100.0)
        rows += _session_bars("META", "2026-12-15", base_price=100.0)
        return rows

    bar_unfillable = {"open": 100.6, "high": 100.8, "low": 100.5, "close": 100.7, "volume": 5000}
    bar_filled = {"open": 100.1, "high": 100.2, "low": 99.95, "close": 100.05, "volume": 5000}

    add_rows = [
        _proposal_row(session="2026-12-15", decided="2026-12-15T15:00:05.000Z", symbol="AAPL"),
        _proposal_row(session="2026-12-15", decided="2026-12-15T15:00:30.000Z", symbol="MSFT"),
        _proposal_row(session="2026-12-15", decided="2026-12-15T15:01:30.000Z", symbol="NVDA"),
        _proposal_row(session="2026-12-15", decided="2026-12-15T15:02:05.000Z", symbol="META"),
    ]
    cfg = SimConfig(fill_model="realistic_adverse")

    # 1. Additive standalone causality toggle: UNFILLABLE vs FILLED
    results_by_case = {}
    for label, b1501 in (("unfillable", bar_unfillable), ("filled", bar_filled)):
        _, bars, uni, _ = load_ohlcv(_write_json(tmp_path / f"ohlcv_{label}.json", _build_bars(b1501)))
        _, additive = load_proposals(
            _write_json(tmp_path / f"add_{label}.json", add_rows),
            source="ADDITIVE",
            label="additive",
            bars=bars,
            universe=uni,
        )
        cache = {id(p): simulate_proposal(p, bars, cfg) for p in additive}
        arm = replay_screen(
            screen=_screen_by_name("additive_all_max_gain"),
            mode="additive_standalone_empty_cuts",
            sessions=["2026-12-15"],
            additive=additive,
            selected=(),
            observed_trips=(),
            sim_cache=cache,
            bars=bars,
            cfg=cfg,
        )
        results_by_case[label] = arm

    for label in ("unfillable", "filled"):
        arm = results_by_case[label]
        assert arm["counters"]["additive_skipped_slot_occupied"] == 2
        if label == "unfillable":
            assert arm["trade_count"] == 1
            assert arm["gross_micros"] == 0  # Only flat META admitted
        else:
            assert arm["trade_count"] == 2
            assert arm["gross_micros"] == 200_000_000  # AAPL (+$200) + flat META
    assert results_by_case["unfillable"]["counters"]["additive_unfillable"] == 1
    assert results_by_case["unfillable"]["counters"]["additive_pending_slot_reserved"] == 1

    # 2. INSUFFICIENT_VOLUME also reserves the slot until entry_min + 1
    _, bars_iv, uni_iv, _ = load_ohlcv(
        _write_json(tmp_path / "ohlcv_iv.json", _build_bars(bar_filled, aapl_1501_vol=10))
    )
    _, add_iv = load_proposals(
        _write_json(tmp_path / "add_iv.json", add_rows),
        source="ADDITIVE",
        label="additive",
        bars=bars_iv,
        universe=uni_iv,
    )
    cache_iv = {id(p): simulate_proposal(p, bars_iv, cfg) for p in add_iv}
    arm_iv = replay_screen(
        screen=_screen_by_name("additive_all_max_gain"),
        mode="additive_standalone_empty_cuts",
        sessions=["2026-12-15"],
        additive=add_iv,
        selected=(),
        observed_trips=(),
        sim_cache=cache_iv,
        bars=bars_iv,
        cfg=cfg,
    )
    assert arm_iv["counters"]["additive_insufficient_volume"] == 1
    assert arm_iv["counters"]["additive_pending_slot_reserved"] == 1
    assert arm_iv["counters"]["additive_skipped_slot_occupied"] == 2
    assert arm_iv["trade_count"] == 1
    assert arm_iv["gross_micros"] == 0

    # 3. PAST_CUTOFF (known causally at decision time) must NOT reserve the slot
    pc_rows = [
        _proposal_row(session="2026-12-15", decided="2026-12-15T20:54:05.000Z", symbol="AAPL"),
        _proposal_row(session="2026-12-15", decided="2026-12-15T20:54:30.000Z", symbol="MSFT"),
    ]
    _, bars_pc, uni_pc, _ = load_ohlcv(_write_json(tmp_path / "ohlcv_pc.json", _build_bars(bar_filled)))
    _, add_pc = load_proposals(
        _write_json(tmp_path / "add_pc.json", pc_rows),
        source="ADDITIVE",
        label="additive",
        bars=bars_pc,
        universe=uni_pc,
    )
    cfg_pc = SimConfig(fill_model="realistic_adverse", additive_entry_cutoff_minutes_before_close=5)
    cache_pc = {id(p): simulate_proposal(p, bars_pc, cfg_pc) for p in add_pc}
    arm_pc = replay_screen(
        screen=_screen_by_name("additive_all_max_gain"),
        mode="additive_standalone_empty_cuts",
        sessions=["2026-12-15"],
        additive=add_pc,
        selected=(),
        observed_trips=(),
        sim_cache=cache_pc,
        bars=bars_pc,
        cfg=cfg_pc,
    )
    assert arm_pc["counters"]["additive_past_cutoff"] == 2
    assert arm_pc["counters"].get("additive_pending_slot_reserved", 0) == 0
    assert arm_pc["counters"].get("additive_skipped_slot_occupied", 0) == 0

    # 4. Simulated-incumbent path (causal_pure_sim_incumbent): toggling incumbent AAPL's 15:01 low
    # between unfillable and filled must NOT change admission of 15:00:30 MSFT.
    sel_sim = [_proposal_row(session="2026-12-15", decided="2026-12-15T15:00:05.000Z", symbol="AAPL")]
    add_sim = [
        _proposal_row(session="2026-12-15", decided="2026-12-15T15:00:30.000Z", symbol="MSFT"),
        _proposal_row(session="2026-12-15", decided="2026-12-15T15:02:05.000Z", symbol="META"),
    ]
    for label, b1501 in (("inc_unfillable", bar_unfillable), ("inc_filled", bar_filled)):
        _, b_inc, u_inc, _ = load_ohlcv(_write_json(tmp_path / f"ohlcv_{label}.json", _build_bars(b1501)))
        _, s_inc = load_proposals(
            _write_json(tmp_path / f"sel_{label}.json", sel_sim),
            source="SELECTED",
            label="selected",
            bars=b_inc,
            universe=u_inc,
        )
        _, a_inc = load_proposals(
            _write_json(tmp_path / f"add_{label}.json", add_sim),
            source="ADDITIVE",
            label="additive",
            bars=b_inc,
            universe=u_inc,
        )
        c_inc = {id(p): simulate_proposal(p, b_inc, cfg) for p in list(s_inc) + list(a_inc)}
        ps_arm = replay_screen(
            screen=_screen_by_name("additive_all_max_gain"),
            mode="causal_pure_sim_incumbent",
            sessions=["2026-12-15"],
            additive=a_inc,
            selected=s_inc,
            observed_trips=(),
            sim_cache=c_inc,
            bars=b_inc,
            cfg=cfg,
        )
        assert ps_arm["counters"]["additive_skipped_slot_occupied"] == 1
        if label == "inc_unfillable":
            assert ps_arm["trade_count"] == 1
            assert ps_arm["incumbent_trade_count"] == 0
            assert ps_arm["additive_trade_count"] == 1
            assert ps_arm["counters"]["incumbent_pending_slot_reserved"] == 1
        else:
            assert ps_arm["trade_count"] == 2
            assert ps_arm["incumbent_trade_count"] == 1
            assert ps_arm["additive_trade_count"] == 1

    # 5. Hybrid records PENDING_ENTRY_SLOT displacement; strict-retain blocks pending additive non-fill.
    add_disp = [_proposal_row(session="2026-12-15", decided="2026-12-15T15:00:05.000Z", symbol="AAPL")]
    sel_disp = [_proposal_row(session="2026-12-15", decided="2026-12-15T15:00:30.000Z", symbol="MSFT")]
    obs_disp = {
        "protocol": PROTOCOL_V49,
        "trips": [
            {
                "symbol": "MSFT",
                "side": "LONG",
                "decided": "2026-12-15T15:00:30.000Z",
                "placed": "2026-12-15T15:00:31.000Z",
                "firstFillAt": "2026-12-15T15:00:35.000Z",
                "lastEntryAt": "2026-12-15T15:00:35.000Z",
                "firstExitAt": "2026-12-15T15:05:00.000Z",
                "lastExitAt": "2026-12-15T15:05:00.000Z",
                "shares": 100,
                "entryMicros": 10_000_000_000,
                "exitMicros": 10_020_000_000,
                "planRewardMicros": 195_000_000,
                "planRiskMicros": 105_000_000,
            }
        ],
        "feesMicrosByDay": {
            "2026-12-15": calculate_session_fees_micros(
                session_date="2026-12-15",
                sell_notional_micros=10_020_000_000,
                total_shares_both_sides=200,
                sell_order_shares=(100,),
            )["total_micros"]
        },
    }
    _, b_d, u_d, _ = load_ohlcv(_write_json(tmp_path / "ohlcv_disp.json", _build_bars(bar_unfillable)))
    _, a_d = load_proposals(
        _write_json(tmp_path / "add_disp.json", add_disp), source="ADDITIVE", label="additive", bars=b_d, universe=u_d
    )
    _, s_d = load_proposals(
        _write_json(tmp_path / "sel_disp.json", sel_disp), source="SELECTED", label="selected", bars=b_d, universe=u_d
    )
    _, obs_d, fees_d, _ = load_observed(_write_json(tmp_path / "obs_disp.json", obs_disp), selected=s_d)
    c_d = {id(p): simulate_proposal(p, b_d, cfg) for p in list(a_d) + list(s_d)}
    hyb_d = replay_screen(
        screen=_screen_by_name("additive_all_max_gain"),
        mode="causal_hybrid_observed_incumbent",
        sessions=["2026-12-15"],
        additive=a_d,
        selected=s_d,
        observed_trips=obs_d,
        sim_cache=c_d,
        bars=b_d,
        cfg=cfg,
        posted_fees_by_day=fees_d,
    )
    assert hyb_d["displaced_incumbent_count"] == 1
    assert hyb_d["displaced_incumbents"][0]["displacement_reason"] == "PENDING_ENTRY_SLOT"
    assert hyb_d["counters"]["additive_pending_slot_reserved"] == 1

    sr_d = replay_screen(
        screen=_screen_by_name("additive_all_max_gain"),
        mode="strict_retain_incumbent_ex_post",
        sessions=["2026-12-15"],
        additive=a_d,
        selected=s_d,
        observed_trips=obs_d,
        sim_cache=c_d,
        bars=b_d,
        cfg=cfg,
        posted_fees_by_day=fees_d,
    )
    assert sr_d["displaced_incumbent_count"] == 0
    assert sr_d["incumbent_trade_count"] == 1
    assert sr_d["counters"]["additive_blocked_would_displace_incumbent"] == 1
    assert sr_d["counters"].get("additive_pending_slot_reserved", 0) == 0


def test_combined_oracle_preserves_exact_observed_exit_clock_and_cooldown(tmp_path: Path) -> None:
    # Exact #4990773285 reproducer: observed incumbent AAPL LONG exits at 15:10:02Z, followed by
    # additive MSFT LONG decided at 15:10:30Z (enters 15:11, hits target 102 at 15:12 open).
    # All three (combined oracle, strict-retain oracle, causal hybrid) must take BOTH trades.
    ohlcv = _session_bars("AAPL", "2026-12-15", base_price=100.0)
    ohlcv += _session_bars(
        "MSFT",
        "2026-12-15",
        base_price=100.0,
        overrides={
            "2026-12-15T15:12:00Z": {"open": 102.0, "high": 102.5, "low": 101.8, "close": 102.2, "volume": 5000},
        },
    )
    sel_rows = [_proposal_row(session="2026-12-15", decided="2026-12-15T15:00:05.000Z", symbol="AAPL")]
    add_rows = [
        # 1s BEFORE observed exit 15:10:02Z -> must NOT pair with the observed trip
        _proposal_row(session="2026-12-15", decided="2026-12-15T15:10:01.000Z", symbol="MSFT", gain_usd=50.0),
        # 28s AFTER observed exit 15:10:02Z (same minute!) -> MUST pair with the observed trip
        _proposal_row(session="2026-12-15", decided="2026-12-15T15:10:30.000Z", symbol="MSFT", gain_usd=200.0),
    ]
    obs_win = {
        "protocol": PROTOCOL_V49,
        "trips": [
            {
                "symbol": "AAPL",
                "side": "LONG",
                "decided": "2026-12-15T15:00:05.000Z",
                "placed": "2026-12-15T15:00:06.000Z",
                "firstFillAt": "2026-12-15T15:00:10.000Z",
                "lastEntryAt": "2026-12-15T15:00:10.000Z",
                "firstExitAt": "2026-12-15T15:10:02.000Z",
                "lastExitAt": "2026-12-15T15:10:02.000Z",
                "shares": 100,
                "entryMicros": 10_000_000_000,
                "exitMicros": 10_200_000_000,  # +$200 gross
                "planRewardMicros": 195_000_000,
                "planRiskMicros": 105_000_000,
            }
        ],
        "feesMicrosByDay": {
            "2026-12-15": calculate_session_fees_micros(
                session_date="2026-12-15",
                sell_notional_micros=10_200_000_000,
                total_shares_both_sides=200,
                sell_order_shares=(100,),
            )["total_micros"]
        },
    }
    _, bars, uni, _ = load_ohlcv(_write_json(tmp_path / "ohlcv.json", ohlcv))
    _, selected = load_proposals(
        _write_json(tmp_path / "sel.json", sel_rows), source="SELECTED", label="selected", bars=bars, universe=uni
    )
    _, additive = load_proposals(
        _write_json(tmp_path / "add.json", add_rows), source="ADDITIVE", label="additive", bars=bars, universe=uni
    )
    _, obs_trips, fees_by_day, _ = load_observed(_write_json(tmp_path / "obs_win.json", obs_win), selected=selected)
    cfg = SimConfig(fill_model="realistic_adverse", post_stop_cooldown_minutes=15)
    add_res = [simulate_proposal(p, bars, cfg) for p in additive]
    oracles = compute_hindsight_oracles(
        sessions=["2026-12-15"],
        additive_results=add_res,
        selected_cut_keys={p.cut_key for p in selected},
        selected_props=selected,
        observed_trips=obs_trips,
        cfg=cfg,
    )
    sim_cache = {id(p): simulate_proposal(p, bars, cfg) for p in list(selected) + list(additive)}
    hyb = replay_screen(
        screen=_screen_by_name("additive_all_max_gain"),
        mode="causal_hybrid_observed_incumbent",
        sessions=["2026-12-15"],
        additive=additive,
        selected=selected,
        observed_trips=obs_trips,
        sim_cache=sim_cache,
        bars=bars,
        cfg=cfg,
        posted_fees_by_day=fees_by_day,
    )
    comb = oracles["oracle_combined_with_observed_incumbent_1slot"]
    sr = oracles["oracle_additive_strict_retain_observed_1slot"]
    assert hyb["trade_count"] == 2
    assert sr["trade_count"] == 2
    assert comb["trade_count"] == 2
    assert comb["incumbent_trade_count"] == 1
    assert comb["additive_trade_count"] == 1
    assert comb["net_micros_by_bps"]["1"] >= hyb["net_micros_by_bps"]["1"]

    # Confirm exact decided timestamp pairing: 15:10:01Z (1s before 15:10:02Z exit) is excluded;
    # 15:10:30Z (28s after exit, same minute) is selected.
    picked_wis = _solve_wis_1slot(
        [_observed_to_executed(obs_trips[0]), *[_sim_to_executed(r, "ADDITIVE_SIM") for r in add_res]],
        1,
        post_stop_cooldown_minutes=15,
    )
    assert [t.decided for t in picked_wis] == [
        "2026-12-15T15:00:05.000Z",
        "2026-12-15T15:10:30.000Z",
    ]

    # Same-minute observed STOP at 15:10:02Z blocks same-symbol/same-side additive at 15:10:30Z under 15m CD,
    # and pairs them under 0m CD (matching exact UTC compatibility).
    ohlcv_stop = _session_bars(
        "AAPL",
        "2026-12-15",
        base_price=100.0,
        overrides={
            "2026-12-15T15:12:00Z": {"open": 102.0, "high": 102.5, "low": 101.8, "close": 102.2, "volume": 5000},
        },
    )
    add_same = [
        _proposal_row(session="2026-12-15", decided="2026-12-15T15:10:30.000Z", symbol="AAPL", side="LONG"),
    ]
    obs_stop = {
        "protocol": PROTOCOL_V49,
        "trips": [
            {
                "symbol": "AAPL",
                "side": "LONG",
                "decided": "2026-12-15T15:00:05.000Z",
                "placed": "2026-12-15T15:00:06.000Z",
                "firstFillAt": "2026-12-15T15:00:10.000Z",
                "lastEntryAt": "2026-12-15T15:00:10.000Z",
                "firstExitAt": "2026-12-15T15:10:02.000Z",
                "lastExitAt": "2026-12-15T15:10:02.000Z",
                "shares": 100,
                "entryMicros": 10_000_000_000,
                "exitMicros": 10_050_000_000,
                "planRewardMicros": 195_000_000,
                "planRiskMicros": 105_000_000,
            }
        ],
        "feesMicrosByDay": {
            "2026-12-15": calculate_session_fees_micros(
                session_date="2026-12-15",
                sell_notional_micros=10_050_000_000,
                total_shares_both_sides=200,
                sell_order_shares=(100,),
            )["total_micros"]
        },
    }
    # Force negative observed exit to trigger inferred_stop_exit (10000 -> 9900)
    obs_stop["trips"][0]["exitMicros"] = 9_900_000_000
    obs_stop["feesMicrosByDay"]["2026-12-15"] = calculate_session_fees_micros(
        session_date="2026-12-15",
        sell_notional_micros=9_900_000_000,
        total_shares_both_sides=200,
        sell_order_shares=(100,),
    )["total_micros"]
    _, b_s, u_s, _ = load_ohlcv(_write_json(tmp_path / "ohlcv_s.json", ohlcv_stop))
    _, s_s = load_proposals(
        _write_json(tmp_path / "sel_s.json", sel_rows), source="SELECTED", label="selected", bars=b_s, universe=u_s
    )
    _, a_s = load_proposals(
        _write_json(tmp_path / "add_s.json", add_same), source="ADDITIVE", label="additive", bars=b_s, universe=u_s
    )
    _, obs_s, _, _ = load_observed(_write_json(tmp_path / "obs_s.json", obs_stop), selected=s_s)
    assert obs_s[0].inferred_stop_exit is True

    # Build positive-net observed stop trade directly for WIS cooldown check (negative trades are pruned by WIS)
    stop_dt = parse_utc_timestamp("2026-12-15T15:10:02.000Z")
    obs_stop_pos = ExecutedTrade(
        "2026-12-15",
        "OBSERVED",
        "AAPL",
        "LONG",
        "BASE_BREAKOUT",
        "2026-12-15T15:00:05.000Z",
        minute_epoch(parse_utc_timestamp("2026-12-15T15:00:05.000Z")),
        minute_epoch(parse_utc_timestamp("2026-12-15T15:00:10.000Z")),
        minute_epoch(stop_dt) + 1,
        minute_epoch(stop_dt) + 1,
        100,
        50_000_000,
        20_000_000_000,
        10_000_000_000,
        20_000,
        "OBSERVED_STOP_INFERRED",
        entry_dt=parse_utc_timestamp("2026-12-15T15:00:10.000Z"),
        free_at_dt=stop_dt,
    )
    add_dt = parse_utc_timestamp("2026-12-15T15:10:30.000Z")
    add_after = ExecutedTrade(
        "2026-12-15",
        "ADDITIVE_SIM",
        "AAPL",
        "LONG",
        "BASE_BREAKOUT",
        "2026-12-15T15:10:30.000Z",
        minute_epoch(add_dt),
        minute_epoch(add_dt) + 1,
        minute_epoch(add_dt) + 2,
        minute_epoch(add_dt) + 2,
        100,
        120_000_000,
        20_000_000_000,
        10_000_000_000,
        20_000,
        "TARGET_OPEN",
    )
    assert len(_solve_wis_1slot([obs_stop_pos, add_after], 1, post_stop_cooldown_minutes=15)) == 1
    assert len(_solve_wis_1slot([obs_stop_pos, add_after], 1, post_stop_cooldown_minutes=0)) == 2
    assert _trade_stop_cooldown_conflict(obs_stop_pos, add_after, 15) is True
    assert _trade_stop_cooldown_conflict(obs_stop_pos, add_after, 0) is False

    # And the strict-retain oracle also excludes the cooled-down additive row from its pool.
    oracles_s_cd = compute_hindsight_oracles(
        sessions=["2026-12-15"],
        additive_results=[simulate_proposal(p, b_s, SimConfig(post_stop_cooldown_minutes=15)) for p in a_s],
        selected_cut_keys={p.cut_key for p in s_s},
        selected_props=s_s,
        observed_trips=obs_s,
        cfg=SimConfig(post_stop_cooldown_minutes=15),
    )
    oracles_s_nocd = compute_hindsight_oracles(
        sessions=["2026-12-15"],
        additive_results=[simulate_proposal(p, b_s, SimConfig(post_stop_cooldown_minutes=0)) for p in a_s],
        selected_cut_keys={p.cut_key for p in s_s},
        selected_props=s_s,
        observed_trips=obs_s,
        cfg=SimConfig(post_stop_cooldown_minutes=0),
    )
    assert oracles_s_cd["oracle_additive_strict_retain_observed_1slot"]["pool_size"] == 0
    assert oracles_s_nocd["oracle_additive_strict_retain_observed_1slot"]["pool_size"] == 1
