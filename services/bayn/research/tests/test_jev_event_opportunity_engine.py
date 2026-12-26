"""Offline unit, causality, regression, and negative-control tests for event_opportunity_engine."""

from __future__ import annotations

import datetime as dt
import gzip
import json
import math
from pathlib import Path

import pytest

from bayn_research.jev.event_opportunity_engine import (
    DEFAULT_EQUITY_USD,
    DEV_CUTOFF_DATE,
    SCHEMA_VERSION_CATALOG,
    EventCatalog,
    EventEngineConfig,
    EventRecord,
    EventSessionData,
    _iter_bounded_first_gzip_member_lines,
    align_events_to_sessions,
    classify_sec_form,
    is_symbol_eligible,
    load_event_catalog,
    load_exchange_calendar_map,
    normalize_sec_items,
    paired_comparison,
    parse_acceptance_timestamp,
    parse_fomc_dates_from_html,
    replay_event_arm,
    save_event_catalog,
    shift_catalog_for_placebo,
    summarize_arm_result,
    verify_causality_perturbation,
)
from bayn_research.jev.hft_ofi_microstructure import HftQuoteBucket5s, HftTradeBucket5s, _session_open_utc_ms
from bayn_research.jev.jev_metalabel_calibration import MinuteBar


def _trading_dates(start: dt.date, count: int) -> list[str]:
    out: list[str] = []
    cur = start
    while len(out) < count:
        if cur.weekday() < 5:
            out.append(cur.isoformat())
        cur += dt.timedelta(days=1)
    return out


def _make_bar(price: float, volume: float = 10_000.0, spread_frac: float = 0.001) -> MinuteBar:
    return MinuteBar(
        open=price,
        high=price * (1.0 + spread_frac),
        low=price * (1.0 - spread_frac),
        close=price,
        volume=volume,
        vwap=price,
    )


def _make_flat_sessions(
    dates: list[str],
    prices: dict[str, float],
    *,
    bar_minutes: int = 1,
    total_minutes: int = 390,
    volume: float = 50_000.0,
) -> list[EventSessionData]:
    sessions: list[EventSessionData] = []
    for ds in dates:
        bars_by_sym: dict[str, dict[int, MinuteBar]] = {}
        for sym, px in prices.items():
            bars_by_sym[sym] = {m: _make_bar(px, volume=volume) for m in range(0, total_minutes, bar_minutes)}
        sessions.append(
            EventSessionData(date=ds, total_minutes=total_minutes, bar_minutes=bar_minutes, bars_by_sym=bars_by_sym)
        )
    return sessions


def _make_catalog(events: list[EventRecord], cutoff_date: str = DEV_CUTOFF_DATE) -> EventCatalog:
    return EventCatalog(
        schema_version=SCHEMA_VERSION_CATALOG,
        cutoff_date=cutoff_date,
        created_at_utc="2026-12-26T00:00:00Z",
        sources={"test": "synthetic"},
        symbol_ciks={"NVDA": "0001045810", "AMD": "0000002488"},
        events=tuple(events),
    )


def test_sec_items_normalization_and_classification() -> None:
    assert normalize_sec_items(["2.02", "9.01"]) == ("2.02", "9.01")
    assert normalize_sec_items("2.02, 9.01,2.02") == ("2.02", "9.01")
    assert normalize_sec_items(None) == ()
    assert classify_sec_form("8-K", ("2.02", "9.01")) == "EARNINGS_8K_202"
    assert classify_sec_form("8-K", ("5.02",)) == "MATERIAL_8K"
    assert classify_sec_form("8-K", ("9.01",)) is None
    assert classify_sec_form("10-Q", ()) == "PERIODIC_10QK"
    assert classify_sec_form("10-K", ()) == "PERIODIC_10QK"
    assert classify_sec_form("6-K", ()) == "FOREIGN_6K"


def test_acceptance_timestamp_parsing_dst_and_legacy() -> None:
    # EST winter: 21:20:51Z == 16:20:51 EST
    utc_iso, utc_ms, et_dt = parse_acceptance_timestamp("2026-11-17T21:20:51.000Z")
    assert utc_iso == "2026-11-17T21:20:51.000Z"
    assert utc_ms is not None and et_dt is not None
    assert (et_dt.hour, et_dt.minute, et_dt.second) == (16, 20, 51)

    # EDT summer: 20:21:19Z == 16:21:19 EDT
    _, _, et_summer = parse_acceptance_timestamp("2026-08-26T20:21:19.000Z")
    assert et_summer is not None
    assert (et_summer.hour, et_summer.minute, et_summer.second) == (16, 21, 19)

    # Legacy 14-digit ET timestamp
    leg_iso, _, leg_et = parse_acceptance_timestamp("20190214161500")
    assert leg_iso == "2019-02-14T21:15:00.000Z"
    assert leg_et is not None and leg_et.hour == 16

    # Missing or malformed fail closed
    assert parse_acceptance_timestamp(None) == (None, None, None)
    assert parse_acceptance_timestamp("not-a-timestamp") == (None, None, None)


def test_alignment_after_close_early_close_and_intraday_causality() -> None:
    """Regression: after-close, early-close (13:00 ET), and missing-time filings MUST roll to next session."""
    dates = ["2026-11-25", "2026-11-27", "2026-11-30", "2026-12-01"]
    close_mins = {"2026-11-25": 390, "2026-11-27": 210, "2026-11-30": 390, "2026-12-01": 390}
    events = [
        # Accepted 16:20 ET on Nov 25 (after close) -> MUST roll to Nov 27 open
        EventRecord(
            event_id="E_AFTER",
            source="SEC_EDGAR",
            symbol="NVDA",
            cik="0001045810",
            sector="SEMICONDUCTORS",
            event_type="EARNINGS_8K_202",
            form="8-K",
            items=("2.02",),
            filing_date="2026-11-25",
            acceptance_utc="2026-11-25T21:20:00.000Z",
            acceptance_utc_ms=0,
        ),
        # Accepted 13:05 ET on Black Friday Nov 27 (early close 13:00 ET) -> MUST roll to Nov 30 open
        EventRecord(
            event_id="E_EARLY",
            source="SEC_EDGAR",
            symbol="NVDA",
            cik="0001045810",
            sector="SEMICONDUCTORS",
            event_type="EARNINGS_8K_202",
            form="8-K",
            items=("2.02",),
            filing_date="2026-11-27",
            acceptance_utc="2026-11-27T18:05:00.000Z",
            acceptance_utc_ms=0,
        ),
        # Intraday RTH 11:02:15 EST on Nov 30 (16:02:15Z), 60s latency -> elapsed 92m15s + 1m = 93m15s -> min 94 (11:04)
        EventRecord(
            event_id="E_INTRA",
            source="SEC_EDGAR",
            symbol="AMD",
            cik="0000002488",
            sector="SEMICONDUCTORS",
            event_type="MATERIAL_8K",
            form="8-K",
            items=("8.01",),
            filing_date="2026-11-30",
            acceptance_utc="2026-11-30T16:02:15.000Z",
            acceptance_utc_ms=0,
        ),
        # Missing acceptance timestamp -> fail closed to next session (Dec 01)
        EventRecord(
            event_id="E_MISS",
            source="SEC_EDGAR",
            symbol="AAPL",
            cik="0000320193",
            sector="MEGACAP_CLOUD_AI",
            event_type="MATERIAL_8K",
            form="8-K",
            items=("5.02",),
            filing_date="2026-11-30",
            acceptance_utc=None,
            acceptance_utc_ms=None,
        ),
        # Post-cutoff (> 2026-12-24) -> dropped unconditionally
        EventRecord(
            event_id="E_FUTURE",
            source="SEC_EDGAR",
            symbol="NVDA",
            cik="0001045810",
            sector="SEMICONDUCTORS",
            event_type="EARNINGS_8K_202",
            form="8-K",
            items=("2.02",),
            filing_date="2026-12-25",
            acceptance_utc="2026-12-25T15:00:00.000Z",
            acceptance_utc_ms=0,
        ),
    ]
    cat = _make_catalog(events, cutoff_date="2026-12-24")
    aligned = {
        ae.event.event_id: ae
        for ae in align_events_to_sessions(cat, dates, close_mins, bar_minutes=1, decision_latency_seconds=60)
    }
    assert aligned["E_AFTER"].effective_session_date == "2026-11-27"
    assert aligned["E_AFTER"].timing_bucket == "OVERNIGHT_PRE_OPEN"
    assert aligned["E_AFTER"].eligible_minute_et == 0
    assert aligned["E_EARLY"].effective_session_date == "2026-11-30"
    assert aligned["E_EARLY"].timing_bucket == "OVERNIGHT_PRE_OPEN"
    assert aligned["E_INTRA"].effective_session_date == "2026-11-30"
    assert aligned["E_INTRA"].timing_bucket == "INTRADAY_RTH"
    assert aligned["E_INTRA"].eligible_minute_et == 94  # Strictly after 11:02:15 + 60s
    assert aligned["E_MISS"].effective_session_date == "2026-12-01"
    assert aligned["E_MISS"].is_after_prior_close is True
    assert "E_FUTURE" not in aligned


def test_symbol_eligibility_masking() -> None:
    assert not is_symbol_eligible("META", "2022-06-08")
    assert is_symbol_eligible("META", "2022-06-09")
    assert not is_symbol_eligible("COHR", "2022-06-30")
    assert is_symbol_eligible("COHR", "2022-07-01")
    assert not is_symbol_eligible("SNDK", "2025-02-23")
    assert is_symbol_eligible("SNDK", "2025-02-24")
    assert not is_symbol_eligible("NVDA", "2026-12-25")


def test_calendar_loader_both_schemas_and_bounded_gzip(tmp_path: Path) -> None:
    # List schema (2016-2023)
    c1 = tmp_path / "cal1.json"
    c1.write_text(json.dumps([{"date": "2023-07-03", "open": "09:30", "close": "13:00"}]))
    _, cm1, _ = load_exchange_calendar_map(c1)
    assert cm1["2023-07-03"] == 210

    # Dict {"response": [...]} schema (2024-2026)
    c2 = tmp_path / "cal2.json"
    c2.write_text(json.dumps({"query": {}, "response": [{"date": "2026-11-27", "open": "09:30", "close": "13:00"}]}))
    _, cm2, _ = load_exchange_calendar_map(c2)
    assert cm2["2026-11-27"] == 210

    # Trailing non-gzip garbage bytes (regression for alpaca_sip_5m_rth_exact62)
    gz_path = tmp_path / "trailing.tsv.gz"
    gz_path.write_bytes(gzip.compress(b"symbol\tt\nAAPL\t2016-01-04\n") + b"qbGARBAGE_TRAILING_BYTES")
    lines = list(_iter_bounded_first_gzip_member_lines(gz_path))
    assert lines == [b"symbol\tt", b"AAPL\t2016-01-04"]


def test_catalog_roundtrip_and_sha256_rejection(tmp_path: Path) -> None:
    cat = _make_catalog(
        [
            EventRecord(
                event_id="SEC:NVDA:0001",
                source="SEC_EDGAR",
                symbol="NVDA",
                cik="0001045810",
                sector="SEMICONDUCTORS",
                event_type="EARNINGS_8K_202",
                form="8-K",
                items=("2.02",),
                filing_date="2026-11-17",
                acceptance_utc="2026-11-17T21:20:51.000Z",
                acceptance_utc_ms=1794950451000,
            )
        ]
    )
    out = tmp_path / "cat.json.gz"
    digest = save_event_catalog(cat, out)
    loaded = load_event_catalog(out, expected_sha256=digest)
    assert loaded == cat
    with pytest.raises(ValueError, match="SHA-256 mismatch"):
        load_event_catalog(out, expected_sha256="0" * 64)


def test_parse_fomc_html_extracts_day2() -> None:
    sample_html = """
    <h2>2026 FOMC Meetings</h2>
    <div class="fomc-meeting__month"><strong>January</strong></div>
    <div class="fomc-meeting__date">27-28</div>
    <div class="fomc-meeting__month"><strong>October/November</strong></div>
    <div class="fomc-meeting__date">31-1</div>
    """
    dates = parse_fomc_dates_from_html(sample_html)
    assert "2026-01-28" in dates
    assert "2026-11-01" in dates


def test_sector_propagation_captures_peer_drift_and_placebo_misses() -> None:
    """Planted leader earnings shock propagates to lagging peer; placebo and non-event control miss."""
    dates = _trading_dates(dt.date(2026, 3, 2), 18)
    sessions = _make_flat_sessions(dates, {"NVDA": 100.0, "AMD": 100.0, "SMH": 200.0, "QQQ": 400.0}, volume=50_000.0)
    ev_idx = 14
    prev_date = dates[ev_idx - 1]
    s = sessions[ev_idx]

    # NVDA gaps +4% and holds higher during first 15m on 3x volume
    for m in range(390):
        px = 104.0 + 0.05 * min(m, 15)
        s.bars_by_sym["NVDA"][m] = _make_bar(px, volume=150_000.0)
    # AMD opens only +0.5% (under-reacted peer), stays slightly positive in first 15m, then drifts +2.5%
    for m in range(390):
        px = 100.5 + 0.02 * m if m < 15 else 100.8 + 0.008 * (m - 15)
        s.bars_by_sym["AMD"][m] = _make_bar(px, volume=80_000.0)

    ev = EventRecord(
        event_id=f"SEC:NVDA:{prev_date}",
        source="SEC_EDGAR",
        symbol="NVDA",
        cik="0001045810",
        sector="SEMICONDUCTORS",
        event_type="EARNINGS_8K_202",
        form="8-K",
        items=("2.02",),
        filing_date=prev_date,
        acceptance_utc=f"{prev_date}T21:20:00.000Z",
        acceptance_utc_ms=0,
    )
    cat = _make_catalog([ev])
    cfg = EventEngineConfig(equity_usd=DEFAULT_EQUITY_USD, max_gross_weight=1.0, cost_bps_per_side=3.0)

    e3 = replay_event_arm("SYNTH", sessions, cat, "E3_SECTOR_PROP_CONT", config=cfg)
    c1 = replay_event_arm("SYNTH", sessions, cat, "C1_NON_EVENT_SHOCK_MATCHED", config=cfg)
    c2 = replay_event_arm("SYNTH", sessions, cat, "C2_SHIFTED_EVENT_PLACEBO", config=cfg)

    assert len(e3.trades) >= 1
    amd_trades = [t for t in e3.trades if t.symbol == "AMD"]
    assert len(amd_trades) == 1
    assert amd_trades[0].catalyst_symbol == "NVDA"
    assert amd_trades[0].direction == 1
    assert amd_trades[0].net_pnl_usd > 400.0
    assert e3.peak_gross_weight <= 1.0 + 1e-9
    assert all(d.shadow_only is True and d.authorized_for_execution is False for d in e3.decisions)
    assert len(c1.trades) == 0
    assert len(c2.trades) == 0
    assert c2.arm_name == "C2_SHIFTED_EVENT_PLACEBO"
    cmp_res = paired_comparison(e3, c2, cost_bps_per_side=3.0)
    assert cmp_res["nDates"] == len(dates)
    assert cmp_res["meanDeltaUsd"] > 0.0
    assert cmp_res["bootCi95LowUsd"] <= cmp_res["bootCi95HighUsd"]


def test_causality_perturbation_and_pure_noise_control() -> None:
    dates = _trading_dates(dt.date(2026, 4, 1), 20)
    sessions = _make_flat_sessions(dates, {"NVDA": 100.0, "AMD": 100.0, "SMH": 200.0, "QQQ": 400.0}, volume=50_000.0)
    # Plant earnings on day 12 + intraday 8-K on day 12 at 10:00 ET
    s12 = sessions[12]
    for m in range(390):
        s12.bars_by_sym["NVDA"][m] = _make_bar(103.5 + 0.04 * min(m, 15), volume=140_000.0)
        s12.bars_by_sym["AMD"][m] = _make_bar(100.4 + 0.02 * min(m, 15), volume=60_000.0)
    ev = EventRecord(
        event_id="SEC:NVDA:D12",
        source="SEC_EDGAR",
        symbol="NVDA",
        cik="0001045810",
        sector="SEMICONDUCTORS",
        event_type="EARNINGS_8K_202",
        form="8-K",
        items=("2.02",),
        filing_date=dates[11],
        acceptance_utc=f"{dates[11]}T21:15:00.000Z",
        acceptance_utc_ms=0,
    )
    cat = _make_catalog([ev])
    audit = verify_causality_perturbation(sessions, cat, cut_session_idx=12, cut_minute_et=30)
    assert audit["passed"] is True
    assert audit["decisions_checked"] >= 1
    assert audit["mismatches"] == 0

    # Pure flat noise catalog -> zero trades and zero P&L
    placebo = shift_catalog_for_placebo(cat, dates, shift_sessions=-5)
    flat_res = replay_event_arm(
        "FLAT",
        _make_flat_sessions(dates, {"NVDA": 100.0, "QQQ": 400.0}),
        placebo,
        "E7_EVENT_COMPOSITE_SELECT",
    )
    summary = summarize_arm_result(flat_res)
    assert summary["nTrades"] == 0
    assert summary["totalNetUsd"] == 0.0


def test_hft_5s_quote_crossing_and_latency_impact() -> None:
    dates = _trading_dates(dt.date(2026, 11, 2), 14)
    sessions = _make_flat_sessions(dates, {"NVDA": 100.0, "QQQ": 400.0}, volume=50_000.0)
    ev_date = dates[13]
    prev_date = dates[12]
    s = sessions[13]
    for m in range(390):
        s.bars_by_sym["NVDA"][m] = _make_bar(103.0 + 0.05 * min(m, 15), volume=120_000.0)

    open_ms = _session_open_utc_ms(ev_date)
    # Build 5s quotes where +5s ask is 103.80 (spread 10bp, size 100) and +60s ask is 104.20 (runaway)
    q_map: dict[int, HftQuoteBucket5s] = {
        open_ms + 15 * 60_000: HftQuoteBucket5s(
            symbol="NVDA",
            bucket_start_ms=open_ms + 15 * 60_000,
            last_bid_micros=103_700_000,
            last_ask_micros=103_800_000,
            last_bid_size=100,
            last_ask_size=100,
            med_spread_bps=9.6,
            cks_ofi_shares=0,
            bucket_start_iso="",
        ),
        open_ms + 15 * 60_000 + 55_000: HftQuoteBucket5s(
            symbol="NVDA",
            bucket_start_ms=open_ms + 15 * 60_000 + 55_000,
            last_bid_micros=104_100_000,
            last_ask_micros=104_200_000,
            last_bid_size=80,
            last_ask_size=80,
            med_spread_bps=9.6,
            cks_ofi_shares=0,
            bucket_start_iso="",
        ),
        open_ms + 385 * 60_000: HftQuoteBucket5s(
            symbol="NVDA",
            bucket_start_ms=open_ms + 385 * 60_000,
            last_bid_micros=105_000_000,
            last_ask_micros=105_100_000,
            last_bid_size=500,
            last_ask_size=500,
            med_spread_bps=9.5,
            cks_ofi_shares=0,
            bucket_start_iso="",
        ),
    }
    t_panels: dict[tuple[str, str], dict[int, HftTradeBucket5s]] = {("NVDA", ev_date): {}}
    q_panels = {("NVDA", ev_date): q_map}
    ev = EventRecord(
        event_id="SEC:NVDA:HFT",
        source="SEC_EDGAR",
        symbol="NVDA",
        cik="0001045810",
        sector="SEMICONDUCTORS",
        event_type="EARNINGS_8K_202",
        form="8-K",
        items=("2.02",),
        filing_date=prev_date,
        acceptance_utc=f"{prev_date}T21:20:00.000Z",
        acceptance_utc_ms=0,
    )
    cat = _make_catalog([ev])
    res_5s = replay_event_arm(
        "HFT",
        sessions,
        cat,
        "E1_OWN_EARNINGS_CONT",
        config=EventEngineConfig(hft_entry_latency_ms=5_000, hft_max_spread_bps=25.0),
        scored_dates=frozenset({ev_date}),
        q_panels=q_panels,
        t_panels=t_panels,
    )
    res_60s = replay_event_arm(
        "HFT",
        sessions,
        cat,
        "E1_OWN_EARNINGS_CONT",
        config=EventEngineConfig(hft_entry_latency_ms=60_000, hft_max_spread_bps=25.0),
        scored_dates=frozenset({ev_date}),
        q_panels=q_panels,
        t_panels=t_panels,
    )
    assert len(res_5s.trades) == 1 and len(res_60s.trades) == 1
    assert res_5s.trades[0].quote_crossed is True
    assert math.isclose(res_5s.trades[0].entry_price, 103.80, rel_tol=1e-9)
    assert res_5s.trades[0].shares == 100  # Capped by displayed ask size
    assert math.isclose(res_60s.trades[0].entry_price, 104.20, rel_tol=1e-9)
    assert res_60s.trades[0].shares == 80
    assert res_5s.trades[0].net_pnl_usd > res_60s.trades[0].net_pnl_usd
