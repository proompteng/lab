"""Deterministic unit tests for bayn_research.jev.xenon_conversion_study."""

from __future__ import annotations

import json
from pathlib import Path

from bayn_research.jev import xenon_conversion_study as study
from bayn_research.jev import xenon_unseen_regime as xur
from bayn_research.jev.jev_metalabel_calibration import MinuteBar


def _make_bar(price: float, volume: float = 1000.0, high: float | None = None, low: float | None = None) -> MinuteBar:
    return MinuteBar(
        open=price,
        high=high if high is not None else price * 1.0005,
        low=low if low is not None else price * 0.9995,
        close=price,
        volume=volume,
        vwap=price,
    )


def _build_synthetic_sessions(
    *,
    num_days: int = 12,
    total_minutes: int = 390,
    include_meta_before_cutoff: bool = False,
    afternoon_rally: bool = True,
) -> list[xur.XenonSessionData]:
    """Build deterministic trending sessions that trigger F1 opening baskets and P2 midday signals."""
    dates = [f"2026-06-{day:02d}" for day in range(1, num_days + 1)]
    if include_meta_before_cutoff:
        dates = [f"2022-05-{day:02d}" for day in range(1, num_days + 1)]
    sessions: list[xur.XenonSessionData] = []
    for di, dt in enumerate(dates):
        bars_by_sym: dict[str, dict[int, MinuteBar]] = {}
        base = 90.0 + di * 2.0  # strong upward multi-day macro trend
        for si, sym in enumerate(xur.XENON_CANDIDATE_SYMBOLS):
            sym_bars: dict[int, MinuteBar] = {}
            for m in range(total_minutes):
                if m == 0:
                    px = base + si * 0.01
                elif m <= 125:
                    # Slight upward morning drift (+0.4% by m=121)
                    px = base + si * 0.01 + 0.003 * m
                else:
                    # Afternoon continuation if afternoon_rally else reversal
                    drift = 0.01 * (m - 125) if afternoon_rally else -0.02 * (m - 125)
                    px = max(10.0, base + si * 0.01 + 0.003 * 125 + drift)
                sym_bars[m] = _make_bar(px, volume=2000.0 if sym == "QQQ" else 1000.0)
            bars_by_sym[sym] = sym_bars
        sessions.append(xur.XenonSessionData(date=dt, bars_by_sym=bars_by_sym, total_minutes=total_minutes))
    return sessions


def test_causality_invariance_passes_on_synthetic_sessions() -> None:
    sessions = _build_synthetic_sessions(num_days=10)
    res = study.verify_causality_invariance(sessions)
    assert res["ok"] is True
    assert res["cutoffs"]["5"]["targetDatePrefixEntries"] > 0
    assert res["cutoffs"]["60"]["matched"] is True
    assert res["cutoffs"]["150"]["matched"] is True


def test_winner_hold_extends_winners_and_stops_out_after_reversal() -> None:
    rally_sessions = _build_synthetic_sessions(num_days=10, afternoon_rally=True)
    base_arm = study.ARMS[2]  # A2_RETIRE_P2_W1B_1X (fixed 119m exit)
    wh_arm = study.ARMS[3]  # A3_OPENING_CORE_WH119_1X (119m Winner-Hold)

    base_res = study.simulate_conversion_arm(rally_sessions, base_arm, panel_name="SYN_RALLY")
    wh_res = study.simulate_conversion_arm(rally_sessions, wh_arm, panel_name="SYN_RALLY")

    assert len(base_res.trades) > 0
    assert len(wh_res.trades) == len(base_res.trades)
    assert any(t.extended and t.exit_reason == "FLATTEN_EXT" for t in wh_res.trades)
    assert sum(t.gross_pnl_usd for t in wh_res.trades) > sum(t.gross_pnl_usd for t in base_res.trades)

    # Reversal after 119m must trigger STOP_EXT on extended winners (protective stop stays armed)
    rev_sessions = _build_synthetic_sessions(num_days=10, afternoon_rally=False)
    rev_wh = study.simulate_conversion_arm(rev_sessions, wh_arm, panel_name="SYN_REV")
    assert any(t.extended and t.exit_reason == "STOP_EXT" for t in rev_wh.trades)


def test_retires_p2_and_w1b_and_respects_half_day_flatten() -> None:
    sessions = _build_synthetic_sessions(num_days=10, total_minutes=210, afternoon_rally=True)
    wh_arm = study.ARMS[3]
    res = study.simulate_conversion_arm(sessions, wh_arm, panel_name="HALF_DAY")
    assert len(res.trades) > 0
    for trade in res.trades:
        assert not trade.tag.startswith("P2_")
        assert trade.tag != "F3_W1B_ETF"
        assert trade.exit_reason != "F3_W1B_DROP"
        assert trade.exit_minute <= 205  # 210 - 5 flatten lead


def test_masks_meta_strictly_before_2022_06_09() -> None:
    sessions = _build_synthetic_sessions(num_days=10, include_meta_before_cutoff=True)
    res = study.simulate_conversion_arm(sessions, study.ARMS[0], panel_name="META_MASK")
    assert all(t.symbol != "META" for t in res.trades)


def test_triple_risk_scales_caps_inside_v8_limits() -> None:
    sessions = _build_synthetic_sessions(num_days=10, afternoon_rally=True)
    res_1x = study.simulate_conversion_arm(sessions, study.ARMS[3], panel_name="RISK_1X")
    res_3x = study.simulate_conversion_arm(sessions, study.ARMS[5], panel_name="RISK_3X")
    assert len(res_1x.trades) > 0
    assert len(res_3x.trades) == len(res_1x.trades)
    sum_1x = sum(t.notional_usd for t in res_1x.trades)
    sum_3x = sum(t.notional_usd for t in res_3x.trades)
    assert sum_3x > sum_1x * 2.5


def test_double_run_byte_identical_json(tmp_path: Path) -> None:
    sessions = _build_synthetic_sessions(num_days=10)
    r0 = study.summarize_replay(study.simulate_conversion_arm(sessions, study.ARMS[0], panel_name="DET"))
    r1 = study.summarize_replay(study.simulate_conversion_arm(sessions, study.ARMS[0], panel_name="DET"))
    s0 = json.dumps(r0, indent=2, sort_keys=True)
    s1 = json.dumps(r1, indent=2, sort_keys=True)
    assert s0 == s1
    out = tmp_path / "metrics.json"
    out.write_text(s0, encoding="utf-8")
    assert out.read_text(encoding="utf-8") == s1


def _one_decision(monkeypatch, *, side="LONG", qty_usd=10_000):
    symbol = "QQQ"

    def order(_self, minute, _market):
        if minute != 1:
            return []
        return [xur.XenonPlannedEnterOrder(symbol, side, qty_usd, 98.5 if side == "LONG" else 101.5, 119, "F1_DIR_ETF")]

    monkeypatch.setattr(xur.XenonIntradayCorePlanner, "on_bar", order)
    date = "2026-12-24"
    session = xur.XenonSessionData(
        date=date, total_minutes=210, bars_by_sym={symbol: {i: _make_bar(100) for i in range(210)}}
    )
    start = study.rxe._session_open_utc_ms(date)

    def book(sec, bid=99.99, ask=100, size=500):
        return study.HftQuoteBucket5s(
            symbol,
            start + sec * 1000,
            round(bid * 1e6),
            round(ask * 1e6),
            size,
            size,
            1.0,
            0,
            first_bid_micros=50_000_000,
            first_ask_micros=150_000_000,
        )

    # The only venue evidence is the last completed bucket before each sample.
    q = {
        x.bucket_start_ms: x
        for x in [book(115), book(135), book(7245, 100.5, 100.51), book(205 * 60 + 15, 100.79, 100.80)]
    }
    trades = {
        start + ms: study.HftTradeBucket5s(
            symbol, start + ms, 100_000_000, 100_000_000, 100_000_000, 100_000_000, 1, 1, 0
        )
        for ms in range(0, 210 * 60_000, 5000)
    }

    def replay():
        return study.simulate_conversion_arm(
            [session], study.ARMS[3], panel_name="BOOK", q_panels={(symbol, date): q}, t_panels={(symbol, date): trades}
        )

    return session, start, q, replay, book, trades


def test_quotes_use_both_touch_prices_and_do_not_substitute_bar_exits(monkeypatch):
    session, start, q, replay, book, _ = _one_decision(monkeypatch)
    result = replay()
    assert result.hft_fills == len(result.trades) == 1
    trade = result.trades[0]
    assert trade.extended and trade.entry_price == 100 and trade.exit_price == 100.79
    assert trade.exit_minute == 205 and trade.shares == 100
    flat_key = start + (205 * 60 + 15) * 1000
    q.pop(flat_key)
    missing = replay()
    assert missing.hft_fills == 1 and missing.trades == ()
    assert missing.coverage["EXIT_QUOTE_MISSING"] == 1
    row = study.summarize_replay(missing, result)
    assert row["costs"] == {}
    assert row["pairedDeltaAt3bp"] is None
    assert row["unresolvedDates"] == [session.date]
    report = study.render_markdown_report(
        {"schemaVersion": study.SCHEMA_VERSION, "equityUsd": 100000, "panels": {"CHRON_HFT_5S_2026": [row]}}
    )
    assert "| 0 / 1 | 1 | 0 | n/a |" in report
    q[flat_key] = book(205 * 60 + 15, 100.79, 100.80, size=99)
    assert replay().coverage["EXIT_DEPTH"] == 1
    q[flat_key] = book(205 * 60 + 15, 100.79, 100.80, size=100)
    # Missing a stop-monitoring bar invalidates the path even with a later exit quote.
    session.bars_by_sym["QQQ"].pop(90)
    assert replay().coverage["MONITORING_GAP"] == 1
    assert not replay().trades


def test_quote_window_is_strict_and_quantity_cannot_use_a_favorable_fill(monkeypatch):
    _, start, q, replay, book, _ = _one_decision(monkeypatch)
    q[start + 135000] = book(135, 99.0, 99.01, 99)
    small = replay()
    assert small.hft_fills == 0 and small.coverage["ENTRY_DEPTH"] >= 1
    q[start + 135000] = book(135, 99.0, 99.01, 300)
    assert replay().trades[0].shares == 100
    q[start + 115000] = book(115, 102, 99)
    assert not replay().trades
    q.pop(start + 115000)
    q[start + 120000] = book(120)
    assert not replay().trades
    q[start + 115000] = book(115)
    q.pop(start + 135000)
    q[start + 140000] = book(140)
    assert not replay().trades


def test_failed_hold_condition_exits_on_ask_without_reading_the_later_close(monkeypatch):
    session, start, q, replay, book, _ = _one_decision(monkeypatch, side="SHORT")
    q[start + 7245000] = book(7245, 99.98, 100.03)
    q[start + 7265000] = book(7265, 100.03, 100.04)
    results = replay()
    trade = results.trades[0]
    assert not trade.extended and trade.exit_price == 100.04 and trade.exit_minute == 121
    assert trade.gross_pnl_usd < 0 and trade.entry_price == 99.99
    session.bars_by_sym["QQQ"][121] = _make_bar(80)
    assert replay().trades == results.trades


def test_missing_quotes_never_relabel_a_panel_as_bar_only(monkeypatch):
    session, _, _, _, _, _ = _one_decision(monkeypatch)
    import pytest

    with pytest.raises(ValueError):
        study.simulate_conversion_arm([session], study.ARMS[0], panel_name="BOOK", q_panels={})
    with pytest.raises(ValueError):
        study.simulate_conversion_arm([session, session], study.ARMS[0], panel_name="DUPLICATE")
    with pytest.raises(ValueError):
        study.simulate_conversion_arm([session], study.ARMS[0], panel_name="RISK", equity_usd=float("nan"))


def test_hold_check_is_decided_before_the_exit_bar(monkeypatch):
    session, _, _, _, _, _ = _one_decision(monkeypatch)
    bars = session.bars_by_sym["QQQ"]
    bars[119] = _make_bar(99.90)
    bars[120] = _make_bar(105)
    res = study.simulate_conversion_arm([session], study.ARMS[3], panel_name="TIME")
    assert res.trades[0].exit_minute == 120
    assert res.trades[0].exit_reason == "TIME"
    assert not res.trades[0].extended
    bars[120] = _make_bar(100, high=103, low=90)
    assert study.simulate_conversion_arm([session], study.ARMS[3], panel_name="TIME").trades[0].exit_price == 100


def test_shortened_session_preserves_rolling_windows_at_the_real_minutes(monkeypatch):
    sessions = _build_synthetic_sessions(num_days=1, total_minutes=210)
    actual = []

    def flat(_self, m, inp):
        if inp.c150 is not None:
            actual.append(m)
        return []

    monkeypatch.setattr(xur.XenonIntradayCorePlanner, "on_bar", flat)
    study.simulate_conversion_arm(sessions, study.ARMS[0], panel_name="HALF")
    assert actual == list(range(45, 175, 15))


def test_unfilled_opening_basket_flattens_the_isolated_leg(monkeypatch):
    sessions = _build_synthetic_sessions(num_days=1, total_minutes=210)

    def orders(_self, m, _inp):
        return (
            [
                xur.XenonPlannedEnterOrder("QQQ", "LONG", 12000, 88.5, 119, "F1_DIR_ETF"),
                xur.XenonPlannedEnterOrder("NVDA", "LONG", 100, 88.5, 119, "F1_DIR_SEMI"),
            ]
            if m == 1
            else []
        )

    monkeypatch.setattr(xur.XenonIntradayCorePlanner, "on_bar", orders)
    result = study.simulate_conversion_arm(sessions, study.ARMS[3], panel_name="ISOLATED")
    assert [(t.symbol, t.exit_reason, t.exit_minute) for t in result.trades] == [("QQQ", "UNMATCHED_OPENING", 5)]


def test_rolling_grace_requires_the_original_direction_at_the_prior_close(monkeypatch):
    sessions = _build_synthetic_sessions(num_days=1, total_minutes=210)

    def orders(_self, m, _inp):
        return (
            [
                xur.XenonPlannedEnterOrder("QQQ", "LONG", 12000, 88.5, 149, "P2_MID_ETF"),
                xur.XenonPlannedEnterOrder("NVDA", "LONG", 12000, 88.5, 149, "P2_MID_SEMI"),
            ]
            if m == 45
            else []
        )

    monkeypatch.setattr(xur.XenonIntradayCorePlanner, "on_bar", orders)
    data = sessions[0].bars_by_sym["NVDA"]
    data[15] = _make_bar(90)
    data[45] = _make_bar(90.25)
    data[46] = _make_bar(89.99)
    data[47] = _make_bar(89.99)
    x = study.simulate_conversion_arm(sessions, study.ARMS[0], panel_name="GRACE")
    assert [t.symbol for t in x.trades] == ["QQQ"]
    assert x.coverage["REVERSED_SIGNAL"] == 2
    data[46] = _make_bar(90.027)
    y = study.simulate_conversion_arm(sessions, study.ARMS[0], panel_name="GRACE")
    assert any(item.symbol == "NVDA" and item.minute == 47 for item in y.entries)


def test_verified_archives_are_required_before_any_scoring(monkeypatch, tmp_path):
    import pytest

    def deny(*_args):
        raise ValueError("invalid tape")

    monkeypatch.setattr(study.rxe, "verify_vaults", deny)
    with pytest.raises(ValueError, match="invalid tape"):
        study.main(
            [
                "--out-json",
                str(tmp_path / "report.json"),
                "--out-md",
                str(tmp_path / "report.md"),
                "--bundle-dir",
                str(tmp_path),
            ]
        )
    assert not (tmp_path / "report.json").exists()


def test_stop_price_needs_the_following_completed_bucket_and_depth(monkeypatch):
    session, start, q, _, book, ticks = _one_decision(monkeypatch)

    def run():
        key = ("QQQ", session.date)
        return study.simulate_conversion_arm(
            [session], study.ARMS[3], panel_name="STOP", q_panels={key: q}, t_panels={key: ticks}
        )

    # The entry sample is 140s. A print from 135s must not close this order.
    for tick in (135, 175):
        t = start + tick * 1000
        ticks[t] = study.HftTradeBucket5s("QQQ", t, 100_000_000, 100_000_000, 98_400_000, 98_450_000, 100, 0, 100)
    q[start + 175000] = book(175, 98.70, 98.72)
    unknown = run()
    assert not unknown.trades and unknown.coverage["STOP_QUOTE_MISSING"] == 1
    q[start + 180000] = book(180, 98.40, 98.42, 99)
    assert run().coverage["STOP_DEPTH"] == 1
    q[start + 180000] = book(180, 98.28, 98.30, 100)
    assert run().coverage["STOP_LIMIT_GAP"] == 1
    q[start + 180000] = book(180, 98.40, 98.42, 100)
    result = run()
    assert [(t.exit_reason, t.exit_minute, t.exit_price) for t in result.trades] == [("STOP", 3, 98.40)]


def test_fixed_pair_charges_round_each_type_to_cents():
    assert study._fee_scenario(100, 100) == 0.24
    assert study._fee_scenario(100, 105) == 0.25
    assert study._fee_scenario(1, 100) == 0.03


def test_cap_limits_reserved_shares_before_depth_and_keeps_the_real_exit(monkeypatch):
    session, start, quotes, _, book, trades = _one_decision(monkeypatch, qty_usd=30_000)
    key = ("QQQ", session.date)
    quotes[start + 135000] = book(135, 99.0, 99.01, size=100)

    def replay(cap):
        return study.simulate_conversion_arm(
            [session],
            study.ARMS[5],
            panel_name="BOOK",
            q_panels={key: quotes},
            t_panels={key: trades},
            max_planned_order_usd=cap,
        )

    assert not replay(None).entries
    result = replay(10_000)
    assert result.entries[0].shares == 100
    assert result.entries[0].entry_price == 99.01
    assert result.trades[0].shares == 100
    assert result.capped_attempts == 1
    assert study.summarize_replay(result)["maxPlannedOrderUsd"] == 10_000
    quotes[start + 135000] = book(135, 99.0, 99.01, size=99)
    assert not replay(10_000).entries
    quotes[start + 135000] = book(135, 99.0, 99.01, size=100)
    quotes[start + (205 * 60 + 15) * 1000] = book(205 * 60 + 15, 100.79, 100.80, size=99)
    missing = replay(10_000)
    assert missing.coverage["EXIT_DEPTH"] == 1
    assert missing.unresolved_dates == (session.date,)
    assert study.summarize_replay(missing)["costs"] == {}


def test_short_cap_uses_completed_price_and_cannot_raise_risk_or_waive_the_floor(monkeypatch):
    session, *_ = _one_decision(monkeypatch, side="SHORT", qty_usd=30_000)
    session.bars_by_sym["QQQ"][2] = _make_bar(100.5)

    def replay(cap):
        return study.simulate_conversion_arm(
            [session],
            study.ARMS[0],
            panel_name="SHORT",
            max_planned_order_usd=cap,
        )

    assert replay(10_000).entries[0].shares == 100
    assert replay(10_000).entries[0].entry_price == 100.5
    assert not replay(2_999).entries
    assert replay(1_000_000).entries == replay(None).entries
    assert replay(1_000_000).capped_attempts == 0


def test_only_compare_arms_with_the_same_cap_and_equity():
    sessions = _build_synthetic_sessions(num_days=10)

    def replay(arm, cap, equity=study.DEFAULT_EQUITY_USD):
        return study.simulate_conversion_arm(
            sessions,
            study.ARMS[arm],
            panel_name="SIZING",
            max_planned_order_usd=cap,
            equity_usd=equity,
        )

    branch = replay(3, 10_000)
    assert branch.trades
    assert study.summarize_replay(branch, replay(0, 10_000))["pairedDeltaAt3bp"] is not None
    assert study.summarize_replay(branch, replay(0, None))["pairedDeltaAt3bp"] is None
    assert study.summarize_replay(branch, replay(0, 10_000, 110_000))["pairedDeltaAt3bp"] is None


def test_reject_invalid_planned_caps_before_reading_archives(monkeypatch):
    import pytest

    for cap in (0, -1, False, 1.5, float("inf")):
        with pytest.raises(ValueError, match="planned order"):
            study.simulate_conversion_arm([], study.ARMS[0], panel_name="BAD", max_planned_order_usd=cap)
    monkeypatch.setattr(study.rxe, "verify_vaults", lambda *_: pytest.fail("read archives with invalid sizing"))
    with pytest.raises(ValueError, match="planned order"):
        study.main(["--max-planned-order-usd", "0"])


def test_cap_and_equity_apply_to_all_arms_and_the_causality_check(monkeypatch, tmp_path):
    sessions = _build_synthetic_sessions(num_days=15)
    calls = []
    original = study.simulate_conversion_arm

    def capture(*args, **kwargs):
        calls.append((kwargs.get("max_planned_order_usd"), kwargs.get("equity_usd")))
        return original(*args, **kwargs)

    monkeypatch.setattr(study, "simulate_conversion_arm", capture)
    monkeypatch.setattr(study.rxe, "verify_vaults", lambda *_: {})
    monkeypatch.setattr(study, "_load_panel", lambda *_: (sessions, False, None, None, None))
    result = tmp_path / "sizing.json"
    report = tmp_path / "sizing.md"
    assert (
        study.main(
            [
                "--panels",
                "CHRON_SIP_1M_2026",
                "--equity-usd",
                "110000",
                "--max-planned-order-usd",
                "10000",
                "--causality-self-test",
                "--out-json",
                str(result),
                "--out-md",
                str(report),
            ]
        )
        == 0
    )
    data = json.loads(result.read_text())
    assert data["maxPlannedOrderUsd"] == 10_000
    assert len(calls) == len(study.ARMS) + 4
    assert set(calls) == {(10_000, 110_000.0)}
    assert data["causalitySelfTest"]["ok"]
    assert all(row["cappedAttempts"] > 0 for row in data["panels"]["CHRON_SIP_1M_2026"])
    assert "$10,000" in report.read_text()


def _rolling_round_trips(monkeypatch, moves: list[float], *, side: str = "LONG", change_side: bool = False):
    sessions = _build_synthetic_sessions(num_days=2)
    for session in sessions:
        for symbol in ("QQQ", "SMH"):
            bars = session.bars_by_sym[symbol]
            for m in range(100):
                bars[m] = _make_bar(100.0)
            for i, move in enumerate(moves):
                bars[50 + 15 * i] = _make_bar(100.0 + move)

    def orders(_self, m, _inp):
        if m not in (45, 60, 75, 90):
            return []
        direction = "SHORT" if change_side and m > 45 else side
        symbol = "SMH" if m == 90 else "QQQ"
        stop = 99 if direction == "LONG" else 101
        return [xur.XenonPlannedEnterOrder(symbol, direction, 12000, stop, 5, "P2_MID_ETF")]

    monkeypatch.setattr(xur.XenonIntradayCorePlanner, "on_bar", orders)
    return sessions


def test_first_only_resets_by_symbol_and_session_and_keeps_the_first_exit(monkeypatch):
    sessions = _rolling_round_trips(monkeypatch, [0.20, 0.20])
    baseline = study.simulate_conversion_arm(sessions, study.ARMS[0], panel_name="ROLL")
    first = study.simulate_conversion_arm(sessions, study.REENTRY_ARMS[1], panel_name="ROLL")
    assert [t.entry_minute for t in baseline.trades] == [46, 61, 91] * 2
    assert [t.entry_minute for t in first.trades] == [46, 91] * 2
    assert list(first.trades) == [t for t in baseline.trades if t.entry_minute != 61]
    assert study.summarize_replay(first, baseline)["pairedDeltaAt3bp"]["baselineArmId"] == baseline.arm_id


def test_fees_only_keeps_costs_in_reporting_and_still_requires_a_profitable_same_side_close(monkeypatch):
    for side, move in (("LONG", 0.02), ("SHORT", -0.02)):
        sessions = _rolling_round_trips(monkeypatch, [move, move], side=side)
        base = study.simulate_conversion_arm(sessions, study.ARMS[0], panel_name="ROLL")
        result = study.simulate_conversion_arm(sessions, study.REENTRY_ARMS[0], panel_name="ROLL")
        assert [t.entry_minute for t in base.trades] == [46, 91] * 2
        assert [t.entry_minute for t in result.trades] == [46, 61, 91] * 2
        assert result.trades[0] == base.trades[0]
        assert sum(study.daily_net_series(result, 0)) > 0 > sum(study.daily_net_series(result, 3))
    for move, flip in ((0.0, False), (-0.2, False), (0.2, True)):
        sessions = _rolling_round_trips(monkeypatch, [move], change_side=flip)
        result = study.simulate_conversion_arm(sessions, study.REENTRY_ARMS[0], panel_name="ROLL")
        assert [t.entry_minute for t in result.trades] == [46, 91] * 2


def test_first_only_ignores_unfilled_attempts(monkeypatch):
    sessions = _rolling_round_trips(monkeypatch, [0.2, 0.2])
    for session in sessions:
        for m in (46, 47, 48):
            session.bars_by_sym["QQQ"][m] = _make_bar(100.5 + (m - 46) * 0.5)
    result = study.simulate_conversion_arm(sessions, study.REENTRY_ARMS[1], panel_name="MISS")
    assert result.coverage["LIMIT_MISS"] == 6
    assert [t.entry_minute for t in result.trades] == [61, 91] * 2


def test_reentry_rejects_exact_breakeven_even_with_binary_price_noise():
    fees = study.ReentryRule.FEES_ONLY
    costed = study.ReentryRule.COSTED
    assert not study._clears_reentry_costs("LONG", 100, 100.0, 100.0025, 0.25, fees)
    assert not study._clears_reentry_costs("SHORT", 100, 100.0025, 100.0, 0.25, fees)
    assert study._clears_reentry_costs("LONG", 100, 100.0, 100.002501, 0.25, fees)
    assert not study._clears_reentry_costs("LONG", 100, 99.96875, 100.03125, 0.25, costed)
    assert study._clears_reentry_costs("LONG", 100, 99.96875, 100.031251, 0.25, costed)


def test_pairing_rejects_same_dates_from_a_different_panel():
    sessions = _build_synthetic_sessions(num_days=2)
    a = study.simulate_conversion_arm(sessions, study.ARMS[0], panel_name="A")
    b = study.simulate_conversion_arm(sessions, study.ARMS[1], panel_name="B")
    assert a.trades and b.trades
    assert study.summarize_replay(b, a)["pairedDeltaAt3bp"] is None


def test_reentry_comparisons_are_opt_in_keep_risk_size_and_use_the_right_baseline(monkeypatch, tmp_path):
    sessions = _rolling_round_trips(monkeypatch, [0.02, 0.02])
    monkeypatch.setattr(study.rxe, "verify_vaults", lambda *_: {})
    monkeypatch.setattr(study, "_load_panel", lambda *_: (sessions, False, None, None, None))
    path = tmp_path / "summary.json"
    notes = tmp_path / "summary.md"
    args = [
        "--panels",
        "CHRON_SIP_1M_2026",
        "--max-planned-order-usd",
        "10000",
        "--out-json",
        str(path),
        "--out-md",
        str(notes),
    ]
    assert study.main(args) == 0
    base = json.loads(path.read_text())["panels"]["CHRON_SIP_1M_2026"]
    assert len(base) == 6
    assert study.main([*args, "--compare-reentry"]) == 0
    report = json.loads(path.read_text())
    rows = report["panels"]["CHRON_SIP_1M_2026"]
    assert rows[:6] == base
    assert len(rows) == 10
    for row, arm in zip(rows[6:], study.REENTRY_ARMS, strict=True):
        suffix = f"{int(arm.risk_mult)}X"
        assert row["armId"] == arm.arm_id
        assert row["maxPlannedOrderUsd"] == 10_000
        assert row["pairedDeltaAt3bp"]["baselineArmId"] == f"B0_V60_BASE_{suffix}"
        assert report["reentryComparisons"][arm.arm_id] == arm.reentry_rule
        assert arm.arm_id in notes.read_text()
