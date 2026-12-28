from __future__ import annotations

import json

import pytest

from bayn_research.jev import executable_profit_lock_study as epl

BASE_NS = 1_798_471_800_000_000_000  # 2026-12-28T15:30:00Z


def _pt(sec: int, price_micros: int, opp_micros: int | None = None, shares: int = 300) -> epl.QuoteTracePoint:
    tick = BASE_NS + sec * 1_000_000_000
    return epl.QuoteTracePoint(
        tick_ns=tick,
        event_ns=tick - 100_000_000,
        ingest_ns=tick - 50_000_000,
        price_micros=price_micros,
        opposite_price_micros=opp_micros,
        displayed_shares=shares,
    )


def test_is_tight_two_sided_quote_micros_exact_boundary() -> None:
    assert epl.is_tight_two_sided_quote_micros(99_925_000, 100_075_000, 15) is True
    assert epl.is_tight_two_sided_quote_micros(99_924_999, 100_075_000, 15) is False
    assert epl.is_tight_two_sided_quote_micros(137_000_000, 138_210_000, 15) is False
    assert epl.is_tight_two_sided_quote_micros(100_000_000, 99_990_000, 15) is False
    assert epl.is_tight_two_sided_quote_micros(0, 100_000_000, 15) is False


def test_wide_stub_rejected_for_peak_and_stop_trigger() -> None:
    quotes = [
        _pt(4_500, 141_400_000, 141_420_000),
        _pt(4_506, 141_400_000, 141_420_000),
        _pt(4_512, 141_400_000, 141_420_000),
        _pt(4_518, 141_400_000, 141_420_000),
        _pt(4_600, 137_000_000, 138_210_000),  # 87.9bp stub
        _pt(4_606, 145_000_000, 146_000_000),  # wide fake spike
        _pt(4_612, 141_300_000, 141_320_000),
    ]
    res = epl.evaluate_executable_profit_lock(
        side="LONG",
        entry_notional_micros=200 * 140_000_000,
        quantity_atoms=200 * epl.QUANTITY_SCALE,
        entry_completed_ns=BASE_NS,
        first_exit_ns=BASE_NS + 9_000 * 1_000_000_000,
        quotes=quotes,
    )
    assert res is not None
    assert res.rejected_wide_spread_samples == 2
    assert res.tight_samples == 5
    assert res.armed_stop_micros == 140_700_000
    assert res.triggered_tick_ns is None


def test_sustained_peak_rejects_single_tick_spike_and_gaps() -> None:
    spike = [
        _pt(4_500, 140_200_000, 140_220_000),
        _pt(4_506, 141_500_000, 141_520_000),
        _pt(4_512, 140_200_000, 140_220_000),
        _pt(4_518, 140_200_000, 140_220_000),
    ]
    r_spike = epl.evaluate_executable_profit_lock(
        side="LONG",
        entry_notional_micros=200 * 140_000_000,
        quantity_atoms=200 * epl.QUANTITY_SCALE,
        entry_completed_ns=BASE_NS,
        first_exit_ns=BASE_NS + 9_000 * 1_000_000_000,
        quotes=spike,
    )
    assert r_spike is not None
    assert r_spike.armed_tick_ns is None
    assert r_spike.sustained_peak_gross_micros == 40_000_000

    gap = [
        _pt(4_500, 141_000_000, 141_020_000),
        _pt(4_516, 141_000_000, 141_020_000),
    ]
    r_gap = epl.evaluate_executable_profit_lock(
        side="LONG",
        entry_notional_micros=200 * 140_000_000,
        quantity_atoms=200 * epl.QUANTITY_SCALE,
        entry_completed_ns=BASE_NS,
        first_exit_ns=BASE_NS + 9_000 * 1_000_000_000,
        quotes=gap,
    )
    assert r_gap is not None
    assert r_gap.sustained_peak_gross_micros is None


def test_long_and_short_gap_fill_causality_and_determinism() -> None:
    core = [
        _pt(4_500, 140_840_000, 140_860_000),
        _pt(4_506, 140_840_000, 140_860_000),
        _pt(4_512, 140_840_000, 140_860_000),
        _pt(4_518, 140_840_000, 140_860_000),
        _pt(4_600, 141_400_000, 141_420_000),
        _pt(4_606, 141_400_000, 141_420_000),
        _pt(4_612, 141_400_000, 141_420_000),
        _pt(4_618, 141_400_000, 141_420_000),
        _pt(4_700, 140_650_000, 140_670_000, shares=150),
    ]
    before = epl.evaluate_executable_profit_lock(
        side="LONG",
        entry_notional_micros=200 * 140_000_000,
        quantity_atoms=200 * epl.QUANTITY_SCALE,
        entry_completed_ns=BASE_NS,
        first_exit_ns=BASE_NS + 9_000 * 1_000_000_000,
        quotes=core,
    )
    after = epl.evaluate_executable_profit_lock(
        side="LONG",
        entry_notional_micros=200 * 140_000_000,
        quantity_atoms=200 * epl.QUANTITY_SCALE,
        entry_completed_ns=BASE_NS,
        first_exit_ns=BASE_NS + 9_000 * 1_000_000_000,
        quotes=[*core, _pt(4_750, 145_000_000, 145_020_000)],
    )
    assert before is not None
    assert after is not None
    assert before.samples == 9
    assert after.samples == 10
    assert (
        before.tight_samples,
        before.rejected_wide_spread_samples,
        before.missing_spread_samples,
        before.sustained_peak_gross_micros,
        before.armed_tick_ns,
        before.armed_stop_micros,
        before.final_stop_micros,
        before.ratchet_update_count,
        before.triggered_tick_ns,
        before.triggered_stop_micros,
        before.triggered_fill_micros,
        before.triggered_full_size_confirmed,
        before.triggered_gross_micros,
    ) == (
        after.tight_samples,
        after.rejected_wide_spread_samples,
        after.missing_spread_samples,
        after.sustained_peak_gross_micros,
        after.armed_tick_ns,
        after.armed_stop_micros,
        after.final_stop_micros,
        after.ratchet_update_count,
        after.triggered_tick_ns,
        after.triggered_stop_micros,
        after.triggered_fill_micros,
        after.triggered_full_size_confirmed,
        after.triggered_gross_micros,
    )
    assert before.armed_stop_micros == 140_420_000
    assert before.final_stop_micros == 140_700_000
    assert before.triggered_fill_micros == 140_650_000
    assert before.triggered_full_size_confirmed is False
    assert before.triggered_gross_micros == 130_000_000

    short_res = epl.evaluate_executable_profit_lock(
        side="SHORT",
        entry_notional_micros=200 * 140_000_000,
        quantity_atoms=200 * epl.QUANTITY_SCALE,
        entry_completed_ns=BASE_NS,
        first_exit_ns=BASE_NS + 9_000 * 1_000_000_000,
        quotes=[
            _pt(4_500, 138_600_000, 138_580_000),
            _pt(4_506, 138_600_000, 138_580_000),
            _pt(4_512, 138_600_000, 138_580_000),
            _pt(4_518, 138_600_000, 138_580_000),
            _pt(4_600, 139_350_000, 139_330_000),
        ],
    )
    assert short_res is not None
    assert short_res.armed_stop_micros == 139_300_000
    assert short_res.triggered_fill_micros == 139_350_000
    assert short_res.triggered_gross_micros == 130_000_000
    assert short_res.triggered_full_size_confirmed is True


def test_missing_spread_quotes_excluded_from_guarded_decisions() -> None:
    quotes = [
        _pt(4_500, 141_400_000),
        _pt(4_506, 141_400_000),
        _pt(4_512, 141_400_000),
        _pt(4_518, 141_400_000),
        _pt(4_600, 140_500_000),
    ]
    res = epl.evaluate_executable_profit_lock(
        side="LONG",
        entry_notional_micros=200 * 140_000_000,
        quantity_atoms=200 * epl.QUANTITY_SCALE,
        entry_completed_ns=BASE_NS,
        first_exit_ns=BASE_NS + 9_000 * 1_000_000_000,
        quotes=quotes,
    )
    assert res is not None
    assert res.samples == 5
    assert res.tight_samples == 0
    assert res.missing_spread_samples == 5
    assert res.sustained_peak_gross_micros is None
    assert res.armed_tick_ns is None
    assert res.triggered_tick_ns is None


def test_dec21_24_keeps_latest_received_quote_per_second(tmp_path) -> None:
    # Early $141.40 quote withdrawn to $140.10 before the same 1s tick must NOT arm.
    tape_dir = tmp_path / "scratch/price-tape"
    tape_dir.mkdir(parents=True)
    base_ms = 1_798_040_400_000  # 2026-12-23T15:40:00Z
    entry_iso = "2026-12-23T15:40:00.000000000Z"
    exit_iso = "2026-12-23T17:00:00.000000000Z"
    (tmp_path / "paper.csv").write_text(
        "fill_utc,symbol,side,shares,price_usd,order_type,limit_usd,intent_utc\n"
        f"{entry_iso},NVDA,BUY,200,140.00,LIMIT,140.05,{entry_iso}\n"
        f"{exit_iso},NVDA,SELL,200,140.10,LIMIT,140.00,{exit_iso}\n",
        encoding="utf-8",
    )
    lines = []
    for s in (4_500, 4_506, 4_512, 4_518):
        t = base_ms + s * 1_000
        # Earlier quote in same second at $141.40 (above arm), later quote at $140.10 (below arm).
        lines.append(f"{t}\t{t + 100}\t{t + 150}\t141.40\t300\t141.42\t300\n")
        lines.append(f"{t}\t{t + 200}\t{t + 250}\t140.10\t300\t140.12\t300\n")
    (tape_dir / "2026-12-23-NVDA-quotes.tsv").write_text("".join(lines), encoding="utf-8")
    # Write matching SHA256SUMS for _eval_dec21_24_panel
    sums = []
    for rel in ("paper.csv", "scratch/price-tape/2026-12-23-NVDA-quotes.tsv"):
        sums.append(f"{epl._sha256_file(tmp_path / rel)}  {rel}\n")
    (tmp_path / "SHA256SUMS").write_text("".join(sums), encoding="utf-8")
    panel = epl._eval_dec21_24_panel(tmp_path)
    assert panel["epl50Armed"] == 0
    assert panel["epl50Triggered"] == 0


def test_hft_exit_clock_and_missing_iex_quote_exclusion(monkeypatch: pytest.MonkeyPatch, tmp_path) -> None:
    from types import SimpleNamespace

    open_ms = epl._session_open_utc_ms("2026-11-16")
    # TIME/FLATTEN close at exit_minute + 1; STOP/open-based exits anchor at exit_minute.
    assert epl._resolve_hft_exit_ms(open_ms, 100, "TIME") == open_ms + 101 * 60_000
    assert epl._resolve_hft_exit_ms(open_ms, 100, "FLATTEN") == open_ms + 101 * 60_000
    assert epl._resolve_hft_exit_ms(open_ms, 100, "STOP") == open_ms + 100 * 60_000
    assert epl._resolve_hft_exit_ms(open_ms, 100, "F3_W1B_DROP") == open_ms + 100 * 60_000

    # Empty HFT quote panel must exclude the session (no SIP exit_price fallback).
    fake_trade = epl.TradeRecord(
        session_date="2026-11-16",
        symbol="NVDA",
        tag="P2_MID_SEMI",
        side="LONG",
        sleeve="P2_ROLLING",
        signal_minute=45,
        entry_minute=46,
        exit_minute=120,
        shares=100,
        entry_price=140.0,
        exit_price=141.0,
        notional_usd=14_000.0,
        turnover_usd=28_100.0,
        gross_pnl_usd=100.0,
        fees_usd=0.0,
        exit_reason="TIME",
        rq_bps=20.0,
        atr_bps=200.0,
        macro_bps=10.0,
        basket_idx=1,
    )
    fake_out = SimpleNamespace(complete_dates=lambda: ("2026-11-16",), trades=(fake_trade,))
    fake_sess = SimpleNamespace(date="2026-11-16", total_minutes=390)
    monkeypatch.setattr(epl, "replay_arm_1m", lambda *a, **kw: fake_out)
    monkeypatch.setattr(epl, "load_hft_5s_panels_for_dates", lambda *a, **kw: ({}, {}))
    panel = epl._eval_hft_5s_panel([fake_sess], frozenset({"2026-11-16"}), tmp_path)
    assert panel["completeDays"] == 0
    assert panel["trades"] == 0
    assert panel["incompleteSessionsCount"] == 1
    assert panel["incompleteSessions"] == ["2026-11-16"]
    assert panel["arms"]["BASE"]["candidateDailyUsd"] == 0.0


def test_fail_closed_and_markdown_rendering() -> None:
    valid = _pt(4_500, 140_500_000, 140_520_000)
    assert (
        epl.evaluate_executable_profit_lock(
            side="LONG",
            entry_notional_micros=200 * 140_000_000,
            quantity_atoms=200 * epl.QUANTITY_SCALE,
            entry_completed_ns=BASE_NS,
            first_exit_ns=BASE_NS + 9_000 * 1_000_000_000,
            quotes=[valid, valid],
        )
        is None
    )
    assert (
        epl.evaluate_executable_profit_lock(
            side="LONG",
            entry_notional_micros=200 * 140_000_000,
            quantity_atoms=200 * epl.QUANTITY_SCALE,
            entry_completed_ns=BASE_NS,
            first_exit_ns=BASE_NS + 9_000 * 1_000_000_000,
            quotes=[_pt(4_500, 140_550_000, 140_500_000)],
        )
        is None
    )
    stub_arm = {
        "candidateDailyUsd": 1.0,
        "deltaDailyUsd": 0.5,
        "deltaSharpe": 0.1,
        "triggers": 2,
    }
    stub_panel = {"completeDays": 10, "trades": 20, "arms": {"BASE": stub_arm}}
    metrics = {
        "verdict": "SHADOW_CANDIDATE_NOT_5X_LIVE",
        "equityUsd": epl.EQUITY_USD,
        "panels": {
            "DEV_SIP_5M_2016_2023": stub_panel,
            "DEV_SIP_1M_2024_2025": stub_panel,
            "CHRON_TEST_SIP_1M_2026": stub_panel,
            "CHRON_TEST_HFT_5S_2026": stub_panel,
        },
    }
    md = epl._render_markdown(metrics)
    assert "SHADOW_CANDIDATE_NOT_5X_LIVE" in md
    assert json.dumps(metrics, sort_keys=True)
    with pytest.raises(ValueError, match="strictly positive"):
        epl._ceil_div_signed(1, 0)


def test_bar_panel_terminal_bar_handling_by_exit_reason() -> None:
    from types import SimpleNamespace

    bars = {
        "2026-12-28": {
            "NVDA": {
                74: SimpleNamespace(open=141.0, high=141.0, low=141.0, close=141.0),
                75: SimpleNamespace(open=141.0, high=141.0, low=100.0, close=100.0),
                76: SimpleNamespace(open=90.0, high=90.0, low=90.0, close=90.0),
            }
        }
    }
    time_trade = (
        "2026-12-28",
        "NVDA",
        1,
        0,
        75,
        149,
        140.0,
        100.0,
        200,
        0.0,
        "P2_MID_SEMI",
        "TIME",
    )
    time_panel = epl._eval_bar_panel("TIME_TEST", ["2026-12-28"], [time_trade], bars, bar_step=1)
    rat_time = time_panel["arms"]["BAR_PROXY_RAT_50_75_50"]
    assert rat_time["triggers"] == 1
    assert rat_time["candidateDailyUsd"] == pytest.approx(100.0 - (140.0 + 140.5) * 200 * 0.0002, abs=0.01)
    assert time_panel["arms"]["BAR_MG50_75m_50"]["triggers"] == 0

    stop_bars = {
        "2026-12-28": {
            "NVDA": {
                74: SimpleNamespace(open=141.0, high=141.0, low=141.0, close=141.0),
                75: SimpleNamespace(open=141.0, high=141.0, low=137.0, close=137.5),
                76: SimpleNamespace(open=136.0, high=136.0, low=136.0, close=136.0),
            }
        }
    }
    stop_trade = (
        "2026-12-28",
        "NVDA",
        1,
        0,
        75,
        149,
        140.0,
        137.9,
        200,
        0.0,
        "P2_MID_SEMI",
        "STOP",
    )
    stop_panel = epl._eval_bar_panel("STOP_TEST", ["2026-12-28"], [stop_trade], stop_bars, bar_step=1)
    rat_stop = stop_panel["arms"]["BAR_PROXY_RAT_50_75_50"]
    assert rat_stop["triggers"] == 1
    assert rat_stop["candidateDailyUsd"] == pytest.approx(100.0 - (140.0 + 140.5) * 200 * 0.0002, abs=0.01)
    assert stop_panel["arms"]["BAR_MG50_75m_50"]["triggers"] == 0

    open_trade = (
        "2026-12-28",
        "NVDA",
        1,
        0,
        75,
        149,
        140.0,
        141.0,
        200,
        0.0,
        "P2_MID_SEMI",
        "F3_W1B_DROP",
    )
    open_panel = epl._eval_bar_panel("OPEN_TEST", ["2026-12-28"], [open_trade], bars, bar_step=1)
    rat_open = open_panel["arms"]["BAR_PROXY_RAT_50_75_50"]
    assert rat_open["triggers"] == 0
    assert rat_open["candidateDailyUsd"] == open_panel["arms"]["BASE"]["candidateDailyUsd"]
