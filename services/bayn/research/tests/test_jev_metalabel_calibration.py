"""Pure-synthetic tests for causal Jev calibration, meta-labeling, and v53 replay."""

from __future__ import annotations

import gzip
import json
import math
from datetime import UTC, datetime, timedelta
from pathlib import Path
from zoneinfo import ZoneInfo

import numpy as np
import pytest

from bayn_research.jev.jev_metalabel_calibration import (
    META_TICKER_CUTOFF_DATE,
    FittedMetaLabelModel,
    JevProposalRecord,
    MinuteBar,
    V53ReplayConfig,
    calculate_effective_regulatory_fees,
    compute_calibration_diagnostics,
    compute_cscv_pbo,
    fit_walk_forward_models,
    is_symbol_masked,
    load_iex_bars,
    load_jev_receipts,
    replay_v53_portfolio,
    run_block_bootstrap,
    run_loso_analysis,
    run_permutation_test,
    simulate_proposal_outcome,
)

NY_TZ = ZoneInfo("America/New_York")


def _make_bar(open_px: float, high_px: float, low_px: float, close_px: float, volume: float = 10_000.0) -> MinuteBar:
    return MinuteBar(open=open_px, high=high_px, low=low_px, close=close_px, volume=volume, vwap=close_px)


def _flat_bars(
    price: float = 100.0,
    start_m: int = 0,
    end_m: int = 389,
    volume: float = 10_000.0,
) -> dict[int, MinuteBar]:
    return {m: _make_bar(price, price + 0.05, price - 0.05, price, volume) for m in range(start_m, end_m + 1)}


def _make_proposal(
    *,
    proposal_id: str = "p1",
    session_date: str = "2026-11-10",
    decision_minute: float = 10.5,
    symbol: str = "NVDA",
    direction: int = 1,
    setup: str = "SUPPORT_RECOVERY",
    entry_proxy: float = 100.0,
    stop_price: float = 99.5,
    target_price: float = 101.0,
    setup_noul: float = 0.78,
    stop_noul: float = 0.74,
    prior_bar_volume: float = 10_000.0,
    dir_gap_bps: float = 50.0,
    qqq_align_bps: float = 20.0,
    pm_align_bps: float = 10.0,
    pm_break: int | None = 1,
) -> JevProposalRecord:
    stop_bps = abs(entry_proxy - stop_price) / entry_proxy * 10_000.0
    target_bps = abs(target_price - entry_proxy) / entry_proxy * 10_000.0
    raw_rr = target_bps / stop_bps
    return JevProposalRecord(
        proposal_id=proposal_id,
        session_date=session_date,
        decision_minute=decision_minute,
        entry_minute=math.floor(decision_minute) + 1,
        symbol=symbol,
        cluster="SEMICONDUCTORS" if symbol in ("NVDA", "AMD", "INTC") else "MEGACAP_TECH",
        direction=direction,
        setup=setup,
        model_version="jev-1.14.0",
        entry_proxy_usd=entry_proxy,
        stop_price_usd=stop_price,
        target_price_usd=target_price,
        stop_bps=stop_bps,
        target_bps=target_bps,
        raw_rr=raw_rr,
        spread_bps=2.0,
        setup_noul=setup_noul,
        stop_noul=stop_noul,
        target_obstructed_noul=None,
        p_min2=min(setup_noul, stop_noul),
        prior_bar_volume=prior_bar_volume,
        dir_gap_bps=dir_gap_bps,
        qqq_align_bps=qqq_align_bps,
        pm_align_bps=pm_align_bps,
        pm_range_bps=40.0,
        pm_volume=5_000.0,
        pm_break=pm_break,
        passes_v53_structural=True,
        joint_confirm_sum=setup_noul + stop_noul,
        stop_above_half=stop_noul > 0.50,
    )


def _write_gz_tsv(path: Path, header: list[str], rows: list[list[object]]) -> None:
    with gzip.open(path, "wt", encoding="utf-8") as fh:
        fh.write("\t".join(header) + "\n")
        for row in rows:
            fh.write("\t".join(str(x) for x in row) + "\n")


def test_meta_ticker_masking_and_effective_dated_fees() -> None:
    assert is_symbol_masked("META", "2022-06-08")
    assert is_symbol_masked("meta", "2019-01-02")
    assert not is_symbol_masked("META", META_TICKER_CUTOFF_DATE)
    assert not is_symbol_masked("AAPL", "2020-01-02")

    # Q4 2026: FINRA TAF is $0 per fees.ts lines 59-61.
    fee_q4_2026 = calculate_effective_regulatory_fees(1_000, 100_000.0, 101_000.0, 1, "2026-11-10")
    expected_q4_2026 = 101_000.0 * (0.206 / 10_000.0) + 2_000 * 0.000003
    assert fee_q4_2026 == pytest.approx(expected_q4_2026, rel=1e-12)

    # 2027: FINRA TAF restored ($0.000195/sh, capped at $9.79).
    fee_2027 = calculate_effective_regulatory_fees(1_000, 100_000.0, 101_000.0, 1, "2027-01-04")
    assert fee_2027 == pytest.approx(expected_q4_2026 + 1_000 * 0.000195, rel=1e-12)

    fee_2027_capped = calculate_effective_regulatory_fees(100_000, 1_000_000.0, 1_000_000.0, -1, "2027-01-04")
    assert fee_2027_capped == pytest.approx(1_000_000.0 * (0.206 / 10_000.0) + 200_000 * 0.000003 + 9.79)

    # 2023 schedule: CAT=0, TAF=$0.000145/sh max $7.27.
    fee_2023 = calculate_effective_regulatory_fees(100, 10_000.0, 10_000.0, 1, "2023-03-15")
    assert fee_2023 == pytest.approx(10_000.0 * (0.08 / 10_000.0) + 100 * 0.000145, rel=1e-12)


def test_load_iex_bars_dedups_v3_and_requires_open_930(tmp_path: Path) -> None:
    bars_path = tmp_path / "bars.tsv.gz"
    header = [
        "universe_id",
        "feed",
        "market_session",
        "symbol",
        "ts_utc",
        "open",
        "high",
        "low",
        "close",
        "volume",
        "vwap",
        "trade_count",
    ]
    d1_open = datetime(2026, 11, 10, 9, 30, tzinfo=NY_TZ).astimezone(UTC).strftime("%Y-%m-%dT%H:%M:%SZ")
    d1_m1 = datetime(2026, 11, 10, 9, 31, tzinfo=NY_TZ).astimezone(UTC).strftime("%Y-%m-%dT%H:%M:%SZ")
    d1_pre = datetime(2026, 11, 10, 9, 0, tzinfo=NY_TZ).astimezone(UTC).strftime("%Y-%m-%dT%H:%M:%SZ")
    meta_old = datetime(2022, 6, 8, 9, 30, tzinfo=NY_TZ).astimezone(UTC).strftime("%Y-%m-%dT%H:%M:%SZ")
    rows = [
        # Duplicate at 09:30: v3 must win over v2.
        ["torghut-core-equity-v2", "iex", "regular", "QQQ", d1_open, 500.0, 501.0, 499.0, 500.0, 1000, 500.0, 10],
        ["torghut-core-equity-v3", "iex", "regular", "QQQ", d1_open, 502.0, 503.0, 501.0, 502.5, 2000, 502.0, 20],
        ["torghut-core-equity-v3", "iex", "pre", "QQQ", d1_pre, 498.0, 501.0, 497.0, 500.0, 500, 499.0, 5],
        # Missing 09:30 bar -> must be dropped (zero bar-0 backfill).
        ["torghut-core-equity-v3", "iex", "regular", "AAPL", d1_m1, 200.0, 201.0, 199.0, 200.0, 500, 200.0, 5],
        # META prior to 2022-06-09 -> unconditionally masked.
        ["torghut-core-equity-v3", "iex", "regular", "META", meta_old, 190.0, 191.0, 189.0, 190.0, 500, 190.0, 5],
    ]
    _write_gz_tsv(bars_path, header, rows)
    rth, pre, _prev, qqq_vwap = load_iex_bars(bars_path)

    assert ("QQQ", "2026-11-10") in rth
    assert rth[("QQQ", "2026-11-10")][0].open == pytest.approx(502.0)
    assert rth[("QQQ", "2026-11-10")][0].volume == pytest.approx(2000.0)
    assert ("QQQ", "2026-11-10") in pre
    assert ("AAPL", "2026-11-10") not in rth
    assert ("META", "2022-06-08") not in rth
    assert ("2026-11-10", 0) in qqq_vwap


def test_load_jev_receipts_uses_completed_at_and_both_schemas(tmp_path: Path) -> None:
    bars_path = tmp_path / "bars.tsv.gz"
    rec_path = tmp_path / "receipts.tsv.gz"
    bar_hdr = [
        "universe_id",
        "feed",
        "market_session",
        "symbol",
        "ts_utc",
        "open",
        "high",
        "low",
        "close",
        "volume",
        "vwap",
        "trade_count",
    ]
    bar_rows = []
    base_ny = datetime(2026, 11, 10, 9, 30, tzinfo=NY_TZ)
    for sym in ("NVDA", "QQQ"):
        for m in range(20):
            ts = (base_ny + timedelta(minutes=m)).astimezone(UTC).strftime("%Y-%m-%dT%H:%M:%SZ")
            vol = 1234.0 if (sym == "NVDA" and m == 4) else 5000.0
            bar_rows.append(
                ["torghut-core-equity-v3", "iex", "regular", sym, ts, 100.0, 100.2, 99.8, 100.1, vol, 100.0, 10]
            )
    # Pre-market bar
    ts_pre = datetime(2026, 11, 10, 8, 30, tzinfo=NY_TZ).astimezone(UTC).strftime("%Y-%m-%dT%H:%M:%SZ")
    bar_rows.append(["torghut-core-equity-v3", "iex", "pre", "NVDA", ts_pre, 99.0, 99.5, 98.5, 99.2, 300.0, 99.0, 3])
    _write_gz_tsv(bars_path, bar_hdr, bar_rows)

    rec_hdr = [
        "request_id",
        "cycle_id",
        "symbol",
        "observed_at",
        "bid_micros",
        "ask_micros",
        "capital_micros",
        "disposition_status",
        "jev_status",
        "jev_model",
        "jev_started_at",
        "jev_completed_at",
        "jev_answers_json",
        "proposals_json",
    ]
    # observed_at at 09:34:55, jev_completed_at at 09:35:04 (dec_min = 5.067 -> last_completed_m = 4, entry_m = 6).
    obs_ts = datetime(2026, 11, 10, 9, 34, 55, tzinfo=NY_TZ).astimezone(UTC).strftime("%Y-%m-%dT%H:%M:%SZ")
    comp_ts = datetime(2026, 11, 10, 9, 35, 4, tzinfo=NY_TZ).astimezone(UTC).strftime("%Y-%m-%dT%H:%M:%SZ")
    ans_v113 = json.dumps(
        {
            "support_recovery_confirmed": {"noul": 0.78, "type": "noul"},
            "support_recovery_stop_invalidates": {"noul": 0.74, "type": "noul"},
        }
    )
    ans_v114 = json.dumps(
        {
            "equity_support_recovery_confirmed": {"noul": 0.75, "type": "noul"},
            "equity_support_recovery_stop_invalidates": {"noul": 0.72, "type": "noul"},
        }
    )
    prop = json.dumps(
        [
            {
                "proposalId": "abc",
                "source": {"setup": "SUPPORT_RECOVERY"},
                "stopPriceMicros": "99500000",
                "profitLimitPriceMicros": "101000000",
            }
        ]
    )
    _write_gz_tsv(
        rec_path,
        rec_hdr,
        [
            [
                "r1",
                "c1",
                "NVDA",
                obs_ts,
                99980000,
                100000000,
                93000000000,
                "READY",
                "RECEIVED",
                "jev-1.13.0",
                obs_ts,
                comp_ts,
                ans_v113,
                prop,
            ],
            [
                "r2",
                "c2",
                "NVDA",
                obs_ts,
                99980000,
                100000000,
                93000000000,
                "READY",
                "RECEIVED",
                "jev-1.14.0",
                obs_ts,
                comp_ts,
                ans_v114,
                prop,
            ],
            # Crypto must be ignored.
            [
                "r3",
                "c3",
                "BTC/USD",
                obs_ts,
                99980000,
                100000000,
                93000000000,
                "READY",
                "RECEIVED",
                "jev-1.14.0",
                obs_ts,
                comp_ts,
                ans_v114,
                prop,
            ],
        ],
    )
    rth, pre, prev, qqq = load_iex_bars(bars_path)
    loaded = load_jev_receipts(rec_path, rth, pre, prev, qqq)
    assert list(loaded.keys()) == ["2026-11-10"]
    props = loaded["2026-11-10"]
    assert len(props) == 2
    assert all(p.entry_minute == 6 for p in props)
    # Must read volume from last_completed_m=4 (1234.0), not m=3 or future m=6.
    assert all(p.prior_bar_volume == pytest.approx(1234.0) for p in props)
    assert {p.model_version for p in props} == {"jev-1.13.0", "jev-1.14.0"}
    assert all(p.passes_joint_confirm(0.70) for p in props)
    assert all(p.pm_break == 1 for p in props)


def test_strict_two_phase_commitment_no_fallback_and_future_invariance() -> None:
    d = "2026-11-10"
    # Candidate #1 (NVDA) has higher score, candidate #2 (AMD) is valid.
    c1 = _make_proposal(proposal_id="c1", symbol="NVDA", decision_minute=10.5, setup_noul=0.90, stop_noul=0.90)
    c2 = _make_proposal(proposal_id="c2", symbol="AMD", decision_minute=10.5, setup_noul=0.72, stop_noul=0.72)

    bars_a = {(sym, d): _flat_bars(100.0, volume=10_000.0) for sym in ("NVDA", "AMD")}
    # Zero out NVDA execution bar (m=11). Candidate #1 MUST fail with ZERO_VOLUME_ENTRY_BAR
    # and MUST NOT retroactively swap in candidate #2 when max_concurrent_positions=1.
    bars_a[("NVDA", d)][11] = _make_bar(100.0, 100.0, 100.0, 100.0, volume=0.0)
    cfg = V53ReplayConfig(max_concurrent_positions=1, slippage_bps_per_side=0.0)
    commits_a: list[str] = []
    res_a = replay_v53_portfolio(
        {d: [c1, c2]},
        [d],
        bars_a,
        lambda _d, _p: 1.0,
        cfg,
        commit_hook=lambda _sd, _t, cs: commits_a.extend(p.proposal_id for p in cs),
    )
    assert commits_a == ["c1"]
    assert res_a.trade_count == 0
    assert res_a.skip_counts.get("ZERO_VOLUME_ENTRY_BAR") == 1

    # Mutate all future bars m >= 11: Phase 1 commitments MUST stay byte-identical.
    bars_b = {
        ("NVDA", d): _flat_bars(100.0, volume=10_000.0),
        ("AMD", d): _flat_bars(100.0, volume=10_000.0),
    }
    bars_b[("NVDA", d)][11] = _make_bar(105.0, 110.0, 104.0, 109.0, volume=50_000.0)
    commits_b: list[str] = []
    replay_v53_portfolio(
        {d: [c1, c2]},
        [d],
        bars_b,
        lambda _d, _p: 1.0,
        cfg,
        commit_hook=lambda _sd, _t, cs: commits_b.extend(p.proposal_id for p in cs),
    )
    assert commits_a == commits_b


def test_prior_bar_participation_cap_and_no_opposite_pending_credit() -> None:
    d = "2026-11-10"
    # Tiny prior_bar_volume=40 -> max 25% = 10 shares, even though future bar volume is huge (1_000_000).
    p = _make_proposal(symbol="NVDA", decision_minute=10.5, prior_bar_volume=40.0)
    bars = {("NVDA", d): _flat_bars(100.0, volume=1_000_000.0)}
    cfg = V53ReplayConfig(slippage_bps_per_side=0.0, max_participation_rate=0.25)
    res = replay_v53_portfolio({d: [p]}, [d], bars, lambda _d, _p: 1.5, cfg)
    assert res.trade_count == 1
    assert res.trades[0].shares == 10
    plan_stop = abs(p.entry_proxy_usd - p.stop_price_usd)
    eff_stop = abs(res.trades[0].fill_price_usd - p.stop_price_usd)
    assert res.trades[0].risk_usd == pytest.approx(res.trades[0].shares * max(plan_stop, eff_stop))

    # Unfilled opposite-side pending entry MUST NOT free up net-exposure headroom.
    long_p = _make_proposal(
        proposal_id="long1",
        symbol="NVDA",
        direction=1,
        decision_minute=10.5,
        stop_price=99.5,
        prior_bar_volume=100_000.0,
    )
    short_p = _make_proposal(
        proposal_id="short1",
        symbol="AAPL",
        direction=-1,
        decision_minute=10.5,
        stop_price=100.5,
        target_price=99.0,
        prior_bar_volume=100_000.0,
    )
    bars2 = {("NVDA", d): _flat_bars(100.0, volume=100_000.0), ("AAPL", d): _flat_bars(100.0, volume=100_000.0)}
    cfg2 = V53ReplayConfig(
        starting_equity_usd=100_000.0,
        max_gross_weight=2.0,
        max_net_weight=1.0,
        max_position_weight=0.80,
        risk_budget_bps=50.0,
        slippage_bps_per_side=0.0,
    )
    # Force long1 first, then short1 at same timestamp; short remains capped by cash/0.5 and 1.0x net.
    res2 = replay_v53_portfolio({d: [long_p, short_p]}, [d], bars2, lambda _d, _p: 1.0, cfg2)
    assert res2.trade_count == 2
    assert sum(t.notional_usd for t in res2.trades) <= 200_000.0


def test_exit_semantics_stop_before_target_be20_cooldown_and_no_backdate() -> None:
    p = _make_proposal(decision_minute=10.5, entry_proxy=100.0, stop_price=99.0, target_price=101.0)
    # 1) Ambiguous bar touching both stop (99.0) and extended target (101.5) -> STOP wins.
    bars = _flat_bars(100.0)
    bars[11] = _make_bar(100.0, 102.0, 98.5, 101.8, 5_000.0)
    out, reason = simulate_proposal_outcome(p, bars, slippage_bps_per_side=0.0, be_trigger_bps=None)
    assert reason is None and out is not None
    assert out.exit_reason == "STOP"
    assert out.exit_price_usd == pytest.approx(99.0)

    # 2) Gap-through open on post-entry bar (m=12) fills at bar open.
    bars_gap = _flat_bars(100.0)
    bars_gap[12] = _make_bar(98.0, 99.5, 97.5, 98.5, 5_000.0)
    out_gap, _ = simulate_proposal_outcome(p, bars_gap, slippage_bps_per_side=0.0, be_trigger_bps=None)
    assert out_gap is not None and out_gap.exit_reason == "STOP_GAP"
    assert out_gap.exit_price_usd == pytest.approx(98.0)

    # 3) Causal BE20 arms strictly AFTER bar completion (cannot trigger on arming bar m=11).
    bars_be = _flat_bars(100.0)
    bars_be[11] = _make_bar(100.0, 100.30, 99.90, 100.10, 5_000.0)  # +30bp arms BE20 after bar 11 completes
    bars_be[12] = _make_bar(100.10, 100.15, 100.00, 100.02, 5_000.0)  # hits +5bp BE stop on bar 12
    out_be, _ = simulate_proposal_outcome(p, bars_be, slippage_bps_per_side=0.0, be_trigger_bps=20.0, be_buffer_bps=5.0)
    assert out_be is not None and out_be.exit_reason == "BE_STOP"
    assert out_be.exit_minute == 12
    assert out_be.is_stop is True
    assert out_be.exit_price_usd == pytest.approx(100.05)

    # 4) Post-stop cooldown triggered on BE_STOP (15m from exit_minute+1=13 -> blocked at 20.5, allowed at 29.0).
    p_retry_blocked = _make_proposal(
        proposal_id="p2", decision_minute=20.5, entry_proxy=100.0, stop_price=99.0, target_price=101.0
    )
    p_retry_ok = _make_proposal(
        proposal_id="p3", decision_minute=29.0, entry_proxy=100.0, stop_price=99.0, target_price=101.0
    )
    res_cd = replay_v53_portfolio(
        {"2026-11-10": [p, p_retry_blocked, p_retry_ok]},
        ["2026-11-10"],
        {("NVDA", "2026-11-10"): bars_be},
        lambda _d, _p: 1.0,
        V53ReplayConfig(slippage_bps_per_side=0.0, be_trigger_bps=20.0, post_stop_cooldown_minutes=15.0),
    )
    assert res_cd.trade_count == 2
    assert res_cd.skip_counts.get("POST_STOP_COOLDOWN") == 1

    # 5) Missing scheduled time-exit bar (m=56) MUST walk forward (never backdate to m=55).
    bars_miss = {m: _make_bar(100.0, 100.05, 99.95, 100.0, 5_000.0) for m in range(11, 56)}
    bars_miss[58] = _make_bar(100.40, 100.50, 100.35, 100.45, 5_000.0)
    out_miss, _ = simulate_proposal_outcome(p, bars_miss, slippage_bps_per_side=0.0, be_trigger_bps=None)
    assert out_miss is not None
    assert out_miss.exit_reason == "TIME_DELAYED"
    assert out_miss.exit_minute == 58
    assert out_miss.exit_price_usd == pytest.approx(100.40)

    # 6) Target-through open on post-entry bar settles TARGET_GAP before intrabar stop.
    bars_tgap = _flat_bars(100.0)
    bars_tgap[12] = _make_bar(102.0, 102.5, 98.0, 99.0, 5_000.0)
    out_tgap, _ = simulate_proposal_outcome(p, bars_tgap, slippage_bps_per_side=0.0, be_trigger_bps=None)
    assert out_tgap is not None and out_tgap.exit_reason == "TARGET_GAP"
    assert out_tgap.exit_price_usd == pytest.approx(101.5)

    # 7) Holding deadline executes at deadline bar OPEN before intrabar stop/target.
    bars_dl = _flat_bars(100.0)
    bars_dl[56] = _make_bar(100.25, 100.30, 98.0, 98.5, 5_000.0)
    out_dl, _ = simulate_proposal_outcome(p, bars_dl, slippage_bps_per_side=0.0, be_trigger_bps=None)
    assert out_dl is not None and out_dl.exit_reason == "TIME"
    assert out_dl.exit_minute == 56
    assert out_dl.exit_price_usd == pytest.approx(100.25)


def test_short_side_exit_semantics_and_target_gap_calibration() -> None:
    d = "2026-11-10"
    p_short = _make_proposal(
        proposal_id="sh1",
        session_date=d,
        symbol="NVDA",
        direction=-1,
        setup="RESISTANCE_REJECTION",
        decision_minute=10.5,
        entry_proxy=100.0,
        stop_price=101.0,
        target_price=99.0,
        setup_noul=0.70,
        stop_noul=0.70,
    )

    # 1) Short intrabar stop triggers when bar.high >= cur_stop even if bar.low < cur_stop.
    bars_stop = _flat_bars(100.0)
    bars_stop[11] = _make_bar(100.0, 101.10, 99.80, 100.20, 5_000.0)
    out_stop, _ = simulate_proposal_outcome(p_short, bars_stop, slippage_bps_per_side=0.0, be_trigger_bps=None)
    assert out_stop is not None and out_stop.exit_reason == "STOP"
    assert out_stop.exit_price_usd == pytest.approx(101.0)
    assert out_stop.is_stop is True

    # 2) Short intrabar target triggers when bar.low <= ext_tgt (98.5) even if bar.high > ext_tgt.
    bars_tgt = _flat_bars(100.0)
    bars_tgt[11] = _make_bar(100.0, 100.20, 98.40, 99.50, 5_000.0)
    out_tgt, _ = simulate_proposal_outcome(p_short, bars_tgt, slippage_bps_per_side=0.0, be_trigger_bps=None)
    assert out_tgt is not None and out_tgt.exit_reason == "TARGET"
    assert out_tgt.exit_price_usd == pytest.approx(98.5)

    # 3) Short ambiguous bar touching both stop (high >= 101.0) and target (low <= 98.5) -> STOP wins.
    bars_amb = _flat_bars(100.0)
    bars_amb[11] = _make_bar(100.0, 101.20, 98.20, 99.00, 5_000.0)
    out_amb, _ = simulate_proposal_outcome(p_short, bars_amb, slippage_bps_per_side=0.0, be_trigger_bps=None)
    assert out_amb is not None and out_amb.exit_reason == "STOP"
    assert out_amb.exit_price_usd == pytest.approx(101.0)

    # 4) Short TARGET_GAP settles at resting target and counts as TARGET (tbs10 == 1.0) in calibration diagnostics.
    bars_tgap = _flat_bars(100.0)
    bars_tgap[12] = _make_bar(98.0, 99.5, 97.5, 98.2, 5_000.0)
    out_tgap, _ = simulate_proposal_outcome(p_short, bars_tgap, slippage_bps_per_side=0.0, be_trigger_bps=None)
    assert out_tgap is not None and out_tgap.exit_reason == "TARGET_GAP"
    assert out_tgap.exit_price_usd == pytest.approx(98.5)
    diag = compute_calibration_diagnostics({d: [p_short]}, {("NVDA", d): bars_tgap}, slippage_bps_per_side=0.0)
    stats = diag["bySetup"]["RESISTANCE_REJECTION"]
    assert stats["nResolved"] == 1
    assert stats["tbs10"] == pytest.approx(1.0)
    assert stats["hitTarget10"] == pytest.approx(1.0)
    assert stats["calError"] == pytest.approx(0.30)

    # 5) Short causal BE20 arms strictly after bar completion and triggers BE_STOP on bar.high >= be_stop next bar.
    bars_be = _flat_bars(100.0)
    bars_be[11] = _make_bar(100.0, 100.10, 99.70, 99.90, 5_000.0)  # +30bp favorable arms BE20 after bar 11
    bars_be[12] = _make_bar(99.90, 100.00, 99.85, 99.92, 5_000.0)  # high hits 99.95 BE stop on bar 12
    out_be, _ = simulate_proposal_outcome(
        p_short, bars_be, slippage_bps_per_side=0.0, be_trigger_bps=20.0, be_buffer_bps=5.0
    )
    assert out_be is not None and out_be.exit_reason == "BE_STOP"
    assert out_be.exit_minute == 12
    assert out_be.is_stop is True
    assert out_be.exit_price_usd == pytest.approx(99.95)


def test_codex_review_regressions_risk_cap_incomplete_funding_and_cal_error() -> None:
    d = "2026-11-10"
    # 1) Risk multiplier > 1.0 MUST NOT push aggregate open risk above max_open_risk_bps ($3,000 on $100k).
    p_list = [
        _make_proposal(
            proposal_id=f"r{i}",
            symbol=sym,
            decision_minute=10.5,
            entry_proxy=100.0,
            stop_price=97.0,
            target_price=106.0,
            prior_bar_volume=100_000.0,
        )
        for i, sym in enumerate(("AAPL", "MSFT", "AMZN"))
    ]
    bars_r = {(sym, d): _flat_bars(100.0, volume=100_000.0) for sym in ("AAPL", "MSFT", "AMZN")}
    cfg_r = V53ReplayConfig(
        starting_equity_usd=100_000.0,
        risk_budget_bps=75.0,
        max_open_risk_bps=300.0,
        max_gross_weight=2.0,
        max_net_weight=2.0,
        max_position_weight=0.8,
        max_same_dir_per_cluster=4,
        slippage_bps_per_side=0.0,
    )
    res_r = replay_v53_portfolio({d: p_list}, [d], bars_r, lambda _d, _p: 1.5, cfg_r)
    assert sum(t.risk_usd for t in res_r.trades) <= 3_000.0 + 1e-6

    # 2) Incomplete-exit long MUST still deduct entry cash so a subsequent short exceeding funding is rejected.
    inc_long = _make_proposal(
        proposal_id="inc_l",
        symbol="AAPL",
        direction=1,
        decision_minute=10.5,
        entry_proxy=100.0,
        stop_price=99.0,
        target_price=102.0,
        prior_bar_volume=100_000.0,
    )
    later_short = _make_proposal(
        proposal_id="lat_s",
        symbol="MSFT",
        direction=-1,
        decision_minute=15.5,
        entry_proxy=100.0,
        stop_price=101.0,
        target_price=98.0,
        prior_bar_volume=100_000.0,
    )
    # Only entry bar m=11 exists for AAPL -> incomplete exit after fill.
    bars_inc = {
        ("AAPL", d): {0: _make_bar(100.0, 100.1, 99.9, 100.0), 11: _make_bar(100.0, 100.1, 99.9, 100.0)},
        ("MSFT", d): _flat_bars(100.0, volume=100_000.0),
    }
    cfg_inc = V53ReplayConfig(
        starting_equity_usd=100_000.0,
        risk_budget_bps=1_000.0,
        max_open_risk_bps=2_000.0,
        max_gross_weight=2.0,
        max_net_weight=2.0,
        max_position_weight=0.80,
        slippage_bps_per_side=0.0,
        incomplete_exit_policy="mark_incomplete",
    )
    res_inc = replay_v53_portfolio({d: [inc_long, later_short]}, [d], bars_inc, lambda _d, _p: 1.0, cfg_inc)
    assert len(res_inc.incomplete_exits) == 1
    assert res_inc.incomplete_exits[0].notional_usd == pytest.approx(80_000.0)
    # Only $20k cash remains -> max short notional at 150% collateral (0.5 margin) is $40k, never $80k.
    assert sum(t.notional_usd for t in res_inc.trades if t.direction == -1) <= 40_000.0 + 1e-6

    # 3) Calibration error compares TBS10 against resolved-subset predicted mean, not all-proposal mean.
    p_tgt = _make_proposal(
        proposal_id="ct",
        symbol="NVDA",
        decision_minute=10.5,
        setup_noul=0.60,
        stop_noul=0.60,
        entry_proxy=100.0,
        stop_price=99.0,
        target_price=101.0,
    )
    p_time = _make_proposal(
        proposal_id="cz",
        symbol="AMD",
        decision_minute=10.5,
        setup_noul=0.90,
        stop_noul=0.90,
        entry_proxy=100.0,
        stop_price=99.0,
        target_price=101.0,
    )
    bars_t = _flat_bars(100.0)
    bars_t[12] = _make_bar(100.0, 101.5, 99.8, 101.2)
    diag = compute_calibration_diagnostics(
        {d: [p_tgt, p_time]},
        {("NVDA", d): bars_t, ("AMD", d): _flat_bars(100.0)},
        slippage_bps_per_side=0.0,
    )
    nvda_stats = diag["bySetup"]["SUPPORT_RECOVERY"]
    assert nvda_stats["n"] == 2 and nvda_stats["nResolved"] == 1
    assert nvda_stats["pHatResolved"] == pytest.approx(0.60)
    assert nvda_stats["tbs10"] == pytest.approx(1.0)
    assert nvda_stats["calError"] == pytest.approx(0.40)


def test_setup_floor_composite_ranking_and_entry_delay() -> None:
    from dataclasses import replace

    d = "2026-11-10"
    # 1) Independent setup floor: setup=0.65, stop=0.80 passes joint mean (0.725) but fails live v53 floor (0.70).
    p_low_setup = _make_proposal(proposal_id="low_s", setup_noul=0.65, stop_noul=0.80)
    assert p_low_setup.passes_joint_confirm(0.70)
    assert not p_low_setup.passes_v53_confirmation(0.70)
    p_ok = _make_proposal(proposal_id="ok_s", setup_noul=0.70, stop_noul=0.72)
    assert p_ok.passes_v53_confirmation(0.70)

    # 2) Live composite ranking breaks ties/reorders ahead of p_min2 * raw_rr when composite_rank is present.
    c_high_comp = replace(
        _make_proposal(proposal_id="hc", symbol="NVDA", decision_minute=10.5, setup_noul=0.72, stop_noul=0.72),
        composite_rank=0.90,
        modeled_rr=1.50,
    )
    c_low_comp = replace(
        _make_proposal(proposal_id="lc", symbol="AMD", decision_minute=10.5, setup_noul=0.85, stop_noul=0.85),
        composite_rank=0.40,
        modeled_rr=1.50,
    )
    bars_rank = {("NVDA", d): _flat_bars(100.0), ("AMD", d): _flat_bars(100.0)}
    commits: list[str] = []
    replay_v53_portfolio(
        {d: [c_low_comp, c_high_comp]},
        [d],
        bars_rank,
        lambda _d, _p: 1.0,
        V53ReplayConfig(max_concurrent_positions=1, slippage_bps_per_side=0.0),
        commit_hook=lambda _sd, _t, cs: commits.extend(p.proposal_id for p in cs),
    )
    assert commits == ["hc"]

    # 3) cfg.entry_delay_bars moves execution bar from m=11 to m=13 consistently.
    p_delay = _make_proposal(proposal_id="del", symbol="NVDA", decision_minute=10.5)
    res_d0 = replay_v53_portfolio(
        {d: [p_delay]},
        [d],
        bars_rank,
        lambda _d, _p: 1.0,
        V53ReplayConfig(entry_delay_bars=0, slippage_bps_per_side=0.0),
    )
    res_d2 = replay_v53_portfolio(
        {d: [p_delay]},
        [d],
        bars_rank,
        lambda _d, _p: 1.0,
        V53ReplayConfig(entry_delay_bars=2, slippage_bps_per_side=0.0),
    )
    assert res_d0.trade_count == 1 and res_d0.trades[0].entry_minute == 11
    assert res_d2.trade_count == 1 and res_d2.trades[0].entry_minute == 13


def test_structural_evidence_idle_session_pbo_fmt_and_fee_adjusted_labels() -> None:
    from dataclasses import replace

    from bayn_research.jev.jev_metalabel_calibration import _fmt_opt

    # 1) Verified CompositeGateEvidence fields reject invalid stops or obstructed targets when present.
    p_base = _make_proposal(proposal_id="ev1", setup_noul=0.75, stop_noul=0.75)
    assert p_base.passes_v53_confirmation(0.70)
    assert not replace(p_base, stop_beyond_structure=False).passes_v53_confirmation(0.70)
    assert not replace(p_base, stop_touched_since_structure=True).passes_v53_confirmation(0.70)
    assert not replace(p_base, deterministic_target_obstruction="PRESENT").passes_v53_confirmation(0.70)
    assert replace(
        p_base,
        stop_beyond_structure=True,
        stop_touched_since_structure=False,
        deterministic_target_obstruction="ABSENT",
    ).passes_v53_confirmation(0.70)

    # 2) _fmt_opt handles None cleanly without TypeError.
    assert _fmt_opt(None) == "N/A"
    assert _fmt_opt(0.12345) == "0.1235"

    # 3) No-proposal idle session stays in oos_dates with $0.00 PnL, and regulatory fees flip tiny gross wins to 0.
    dates = [f"2026-11-{day:02d}" for day in range(2, 10)]
    all_props: dict[str, list[JevProposalRecord]] = {}
    rth_bars: dict[tuple[str, str], dict[int, MinuteBar]] = {}
    for d in dates:
        if d == "2026-11-08":
            # Idle session with bars but zero proposals.
            rth_bars[("NVDA", d)] = _flat_bars(100.0)
            continue
        day_props: list[JevProposalRecord] = []
        for idx in range(6):
            sym = f"F{idx}"
            bars = _flat_bars(100.0, volume=10_000.0)
            dec_min = 10.5 + idx * 2.0
            entry_m = math.floor(dec_min) + 1
            if idx < 3:
                # Tiny +0.1bp gross gain ($0.10 on 100 sh) < Q4 2026 SEC+CAT fees (~$0.21) -> net loss label 0.
                bars[entry_m] = _make_bar(100.0, 100.05, 99.95, 100.0, 10_000.0)
                bars[entry_m + 45] = _make_bar(100.001, 100.01, 99.99, 100.001, 10_000.0)
            else:
                bars[entry_m + 1] = _make_bar(100.5, 102.0, 100.4, 101.8, 10_000.0)
            rth_bars[(sym, d)] = bars
            day_props.append(
                _make_proposal(
                    proposal_id=f"{d}_{sym}",
                    session_date=d,
                    decision_minute=dec_min,
                    symbol=sym,
                    entry_proxy=100.0,
                    stop_price=99.0,
                    target_price=101.0,
                )
            )
        all_props[d] = day_props

    fit = fit_walk_forward_models(
        all_props, rth_bars, dates, warmup_sessions=4, label_slippage_bps=0.0, feature_set="cal_only"
    )
    assert "2026-11-08" in fit.oos_dates
    res = replay_v53_portfolio(all_props, fit.oos_dates, rth_bars, lambda _d, _p: 1.0, V53ReplayConfig())
    assert res.daily_pnl["2026-11-08"] == pytest.approx(0.0)
    assert res.idle_days >= 1
    # Fee deduction flips +0.1bp gross winners to net-loss label 0 (so train positive rate == 0.5).
    # With 0.5 base rate, intercept must be near 0.0 (not positive as it would be if all 6/6 were labeled 1).
    last_m = fit.models_by_date[dates[-1]]
    assert last_m.intercept < 0.25


def test_modeled_rr_admission_gate_and_empty_oos_guard(tmp_path: Path) -> None:
    from bayn_research.jev.jev_metalabel_calibration import run_study

    # 1) Receipt with raw_rr=0.30 (inside dead-zone) but funding modeled_rr=0.20 (below 0.25) MUST be admitted.
    bars_path = tmp_path / "live-ch" / "iex_1m_bars_20260824_20261218.tsv.gz"
    rec_path = tmp_path / "live-pg" / "jev_completed_receipts.tsv.gz"
    bars_path.parent.mkdir(parents=True)
    rec_path.parent.mkdir(parents=True)
    bar_hdr = [
        "universe_id",
        "feed",
        "market_session",
        "symbol",
        "ts_utc",
        "open",
        "high",
        "low",
        "close",
        "volume",
        "vwap",
        "trade_count",
    ]
    base_ny = datetime(2026, 11, 10, 9, 30, tzinfo=NY_TZ)
    bar_rows = [
        [
            "torghut-core-equity-v3",
            "iex",
            "regular",
            "NVDA",
            (base_ny + timedelta(minutes=m)).astimezone(UTC).strftime("%Y-%m-%dT%H:%M:%SZ"),
            100.0,
            100.1,
            99.9,
            100.0,
            5_000.0,
            100.0,
            10,
        ]
        for m in range(20)
    ]
    _write_gz_tsv(bars_path, bar_hdr, bar_rows)

    rec_hdr = [
        "request_id",
        "cycle_id",
        "symbol",
        "observed_at",
        "bid_micros",
        "ask_micros",
        "capital_micros",
        "disposition_status",
        "jev_status",
        "jev_model",
        "jev_started_at",
        "jev_completed_at",
        "jev_answers_json",
        "proposals_json",
    ]
    obs_ts = datetime(2026, 11, 10, 9, 35, 0, tzinfo=NY_TZ).astimezone(UTC).strftime("%Y-%m-%dT%H:%M:%SZ")
    comp_ts = datetime(2026, 11, 10, 9, 35, 5, tzinfo=NY_TZ).astimezone(UTC).strftime("%Y-%m-%dT%H:%M:%SZ")
    ans = json.dumps(
        {
            "equity_support_recovery_confirmed": {"noul": 0.78, "type": "noul"},
            "equity_support_recovery_stop_invalidates": {"noul": 0.75, "type": "noul"},
        }
    )
    # stop_bps=50 < 75, target_bps=15 >= 10, raw_rr=0.30 (in [0.25, 0.50)), modeled_rr=0.20 (outside [0.25, 0.50)).
    prop = json.dumps(
        [
            {
                "proposalId": "mrr1",
                "source": {"setup": "SUPPORT_RECOVERY"},
                "stopPriceMicros": "99500000",
                "profitLimitPriceMicros": "100150000",
                "funding": {
                    "acquisitionCostMicros": "10000000",
                    "estimatedStopNetMicros": "9999000",
                    "estimatedTargetNetMicros": "10000200",
                },
            }
        ]
    )
    _write_gz_tsv(
        rec_path,
        rec_hdr,
        [
            [
                "r1",
                "c1",
                "NVDA",
                obs_ts,
                99980000,
                100000000,
                93000000000,
                "READY",
                "RECEIVED",
                "jev-1.14.0",
                obs_ts,
                comp_ts,
                ans,
                prop,
            ],
        ],
    )
    rth, pre, prev, qqq = load_iex_bars(bars_path)
    loaded = load_jev_receipts(rec_path, rth, pre, prev, qqq)
    p = loaded["2026-11-10"][0]
    assert p.raw_rr == pytest.approx(0.30)
    assert p.modeled_rr == pytest.approx(0.20)
    assert p.passes_v53_structural is True

    # 2) run_study() raises a clear ValueError when no OOS window can be fitted (insufficient labels).
    bar_rows_2 = bar_rows + [
        [
            "torghut-core-equity-v3",
            "iex",
            "regular",
            "NVDA",
            (base_ny + timedelta(days=1, minutes=m)).astimezone(UTC).strftime("%Y-%m-%dT%H:%M:%SZ"),
            100.0,
            100.1,
            99.9,
            100.0,
            5_000.0,
            100.0,
            10,
        ]
        for m in range(20)
    ]
    obs_ts2 = (base_ny + timedelta(days=1, minutes=5)).astimezone(UTC).strftime("%Y-%m-%dT%H:%M:%SZ")
    comp_ts2 = (base_ny + timedelta(days=1, minutes=5, seconds=5)).astimezone(UTC).strftime("%Y-%m-%dT%H:%M:%SZ")
    _write_gz_tsv(
        rec_path,
        rec_hdr,
        [
            [
                "r1",
                "c1",
                "NVDA",
                obs_ts,
                99980000,
                100000000,
                93000000000,
                "READY",
                "RECEIVED",
                "jev-1.14.0",
                obs_ts,
                comp_ts,
                ans,
                prop,
            ],
            [
                "r2",
                "c2",
                "NVDA",
                obs_ts2,
                99980000,
                100000000,
                93000000000,
                "READY",
                "RECEIVED",
                "jev-1.14.0",
                obs_ts2,
                comp_ts2,
                ans,
                prop,
            ],
        ],
    )
    _write_gz_tsv(bars_path, bar_hdr, bar_rows_2)
    with pytest.raises(ValueError, match="Insufficient resolved two-class training labels"):
        run_study(tmp_path, warmup_sessions=1, n_permutations=10, n_bootstrap=10)


def test_short_collateral_segregation_caps_notional() -> None:
    d = "2026-11-10"
    # With 150% short collateral and $100k equity, max short notional from cash is 100k / 0.5 = 200k;
    # capped by max_position_weight=0.8 -> $80k. With two shorts of $80k each (160k gross),
    # 150% collateral = $240k against cash = $100k + $160k = $260k -> both fit!
    # A third short of $80k requires $40k more net funding; only $20k available -> clamped to $40k.
    s1 = _make_proposal(
        proposal_id="s1",
        symbol="AAPL",
        direction=-1,
        decision_minute=10.5,
        stop_price=100.5,
        target_price=99.0,
        prior_bar_volume=100_000.0,
    )
    s2 = _make_proposal(
        proposal_id="s2",
        symbol="MSFT",
        direction=-1,
        decision_minute=10.5,
        stop_price=100.5,
        target_price=99.0,
        prior_bar_volume=100_000.0,
    )
    s3 = _make_proposal(
        proposal_id="s3",
        symbol="AMZN",
        direction=-1,
        decision_minute=10.5,
        stop_price=100.5,
        target_price=99.0,
        prior_bar_volume=100_000.0,
    )
    bars = {(sym, d): _flat_bars(100.0, volume=100_000.0) for sym in ("AAPL", "MSFT", "AMZN")}
    cfg = V53ReplayConfig(
        starting_equity_usd=100_000.0,
        max_gross_weight=3.0,
        max_net_weight=3.0,
        max_position_weight=0.80,
        max_same_dir_per_cluster=4,
        risk_budget_bps=500.0,
        max_open_risk_bps=2_000.0,
        short_collateral_ratio=1.5,
        slippage_bps_per_side=0.0,
    )
    res = replay_v53_portfolio({d: [s1, s2, s3]}, [d], bars, lambda _d, _p: 1.0, cfg)
    assert res.trade_count == 3
    total_short = sum(t.notional_usd for t in res.trades)
    assert total_short <= 200_000.0 + 1e-6


def test_walk_forward_model_recovers_planted_alpha_and_is_causal() -> None:
    rng = np.random.default_rng(7)
    dates = [f"2026-11-{day:02d}" for day in range(2, 16)]
    all_props: dict[str, list[JevProposalRecord]] = {}
    rth_bars: dict[tuple[str, str], dict[int, MinuteBar]] = {}

    for d in dates:
        day_props: list[JevProposalRecord] = []
        for idx in range(12):
            sym = f"S{idx}"
            good = bool(idx % 2 == 0)
            # Plant strong gap + QQQ alignment alpha while raw p_min2 is noisy.
            gap = 120.0 if good else -120.0
            qqq = 40.0 if good else -40.0
            p_raw = float(rng.uniform(0.55, 0.85))
            dec_min = 10.5 + idx * 2.0
            entry_m = math.floor(dec_min) + 1
            bars = _flat_bars(100.0, volume=10_000.0)
            if good:
                bars[entry_m + 1] = _make_bar(100.5, 102.0, 100.4, 101.8, 10_000.0)
            else:
                bars[entry_m + 1] = _make_bar(99.2, 99.3, 98.5, 98.7, 10_000.0)
            rth_bars[(sym, d)] = bars
            day_props.append(
                _make_proposal(
                    proposal_id=f"{d}_{sym}",
                    session_date=d,
                    decision_minute=dec_min,
                    symbol=sym,
                    setup_noul=p_raw,
                    stop_noul=p_raw,
                    dir_gap_bps=gap,
                    qqq_align_bps=qqq,
                )
            )
        all_props[d] = day_props

    fit = fit_walk_forward_models(
        all_props, rth_bars, dates, warmup_sessions=4, purge_sessions=1, feature_set="cal_gap_qqq"
    )
    assert fit.oos_dates == tuple(dates[4:])
    assert fit.cal_auc is not None and fit.cal_auc > 0.90
    assert fit.cal_brier is not None and fit.raw_brier is not None and fit.cal_brier < fit.raw_brier

    # Multiplier strictly bounded in [0.0, 1.5] and deterministic hash.
    last_model = fit.models_by_date[dates[-1]]
    assert isinstance(last_model, FittedMetaLabelModel)
    assert len(last_model.canonical_hash()) == 64
    for p in all_props[dates[-1]]:
        dec = last_model.score_multiplier(p)
        assert 0.0 <= dec.multiplier <= 1.5

    # Purge check: mutating test day's bars MUST NOT change its fitted model hash.
    mutated_bars = dict(rth_bars)
    for idx in range(12):
        mutated_bars[(f"S{idx}", dates[-1])] = _flat_bars(50.0, volume=10_000.0)
    fit_mut = fit_walk_forward_models(
        all_props, mutated_bars, dates, warmup_sessions=4, purge_sessions=1, feature_set="cal_gap_qqq"
    )
    assert fit_mut.models_by_date[dates[-1]].canonical_hash() == last_model.canonical_hash()

    # Isotonic OOF calibration uses strictly earlier blocks and remains deterministic.
    fit_iso = fit_walk_forward_models(
        all_props,
        rth_bars,
        dates,
        warmup_sessions=6,
        purge_sessions=1,
        feature_set="cal_gap_qqq",
        calibrator="isotonic_logistic",
    )
    assert fit_iso.cal_brier is not None and fit_iso.raw_brier is not None and fit_iso.cal_brier < fit_iso.raw_brier

    # Calibration diagnostics & anti-overfitting utilities smoke checks.
    diag = compute_calibration_diagnostics(all_props, rth_bars, slippage_bps_per_side=2.0)
    assert diag["totalEvaluated"] > 0
    assert "reliabilityByProb" in diag and "byPmBreak" in diag

    cscv = compute_cscv_pbo(
        {"ctrl": [-1.0, 0.5, -2.0, 0.2, -1.5, 0.1, -0.8, -0.3], "cand": [2.0, 1.5, 2.5, 1.2, 1.8, 2.1, 1.9, 2.2]},
        groups=8,
    )
    assert cscv["pbo"] == pytest.approx(0.0)

    boot = run_block_bootstrap([2.0] * 10, [-1.0] * 10, n_draws=500, seed=1)
    assert boot["pPositive"] == pytest.approx(1.0)

    cfg = V53ReplayConfig(slippage_bps_per_side=2.0, be_trigger_bps=None)
    mfn = lambda d, p: fit.models_by_date[d].score_multiplier(p).multiplier  # noqa: E731
    perm = run_permutation_test(all_props, fit.oos_dates, rth_bars, mfn, cfg, n_draws=40, seed=1)
    assert 0.0 < perm["pValue"] <= 1.0

    loso = run_loso_analysis(all_props, fit.oos_dates[:4], rth_bars, mfn, cfg)
    assert loso["symbolsTested"] == 12


def test_causal_belief_revision_is_strictly_chronological_and_batch_isolated() -> None:
    from bayn_research.jev.jev_metalabel_calibration import attach_causal_belief_revisions

    d1 = "2026-11-10"
    d2 = "2026-11-11"
    # Day 1:
    #   t=10.5: two NVDA LONG proposals (0.60, 0.72) and one NVDA SHORT proposal (0.80).
    #     Neither NVDA LONG may read the other at identical t=10.5; SHORT is separate key.
    #     After batch t=10.5 completes, last[(NVDA, +1)] must be max(0.60, 0.72) = 0.72 regardless of input order.
    #   t=15.5: NVDA LONG (0.82) -> delta = +0.10 vs 0.72; NVDA SHORT (0.65) -> delta = -0.15 vs 0.80.
    #   t=20.5: NVDA LONG (0.62) -> delta = -0.20 vs 0.82.
    # Day 2: resets strictly (no carry-over from Day 1).
    p_l1 = _make_proposal(
        proposal_id="l1",
        session_date=d1,
        decision_minute=10.5,
        symbol="NVDA",
        direction=1,
        setup_noul=0.60,
        stop_noul=0.60,
    )
    p_l2 = _make_proposal(
        proposal_id="l2",
        session_date=d1,
        decision_minute=10.5,
        symbol="NVDA",
        direction=1,
        setup_noul=0.72,
        stop_noul=0.72,
    )
    p_s1 = _make_proposal(
        proposal_id="s1",
        session_date=d1,
        decision_minute=10.5,
        symbol="NVDA",
        direction=-1,
        setup="RESISTANCE_REJECTION",
        stop_price=100.5,
        target_price=99.0,
        setup_noul=0.80,
        stop_noul=0.80,
    )
    p_l3 = _make_proposal(
        proposal_id="l3",
        session_date=d1,
        decision_minute=15.5,
        symbol="NVDA",
        direction=1,
        setup_noul=0.82,
        stop_noul=0.82,
    )
    p_s2 = _make_proposal(
        proposal_id="s2",
        session_date=d1,
        decision_minute=15.5,
        symbol="NVDA",
        direction=-1,
        setup="RESISTANCE_REJECTION",
        stop_price=100.5,
        target_price=99.0,
        setup_noul=0.65,
        stop_noul=0.65,
    )
    p_l4 = _make_proposal(
        proposal_id="l4",
        session_date=d1,
        decision_minute=20.5,
        symbol="NVDA",
        direction=1,
        setup_noul=0.62,
        stop_noul=0.62,
    )
    p_d2 = _make_proposal(
        proposal_id="d2_l1",
        session_date=d2,
        decision_minute=10.5,
        symbol="NVDA",
        direction=1,
        setup_noul=0.75,
        stop_noul=0.75,
    )

    # Order invariance within same-timestamp batch.
    res_a = attach_causal_belief_revisions({d1: [p_l1, p_l2, p_s1, p_l3, p_s2, p_l4], d2: [p_d2]})
    res_b = attach_causal_belief_revisions({d1: [p_l4, p_s2, p_l2, p_s1, p_l1, p_l3], d2: [p_d2]})
    by_id_a = {p.proposal_id: p for p in res_a[d1]}
    by_id_b = {p.proposal_id: p for p in res_b[d1]}

    for pid in ("l1", "l2", "s1"):
        assert by_id_a[pid].has_prior_same_dir_receipt is False
        assert by_id_a[pid].prior_same_dir_p_min2 is None
        assert by_id_a[pid].belief_revision_delta == pytest.approx(0.0)
    assert by_id_a["l3"].has_prior_same_dir_receipt is True
    assert by_id_a["l3"].prior_same_dir_p_min2 == pytest.approx(0.72)
    assert by_id_a["l3"].belief_revision_delta == pytest.approx(0.10)
    assert by_id_a["s2"].prior_same_dir_p_min2 == pytest.approx(0.80)
    assert by_id_a["s2"].belief_revision_delta == pytest.approx(-0.15)
    assert by_id_a["l4"].prior_same_dir_p_min2 == pytest.approx(0.82)
    assert by_id_a["l4"].belief_revision_delta == pytest.approx(-0.20)
    assert res_a[d2][0].has_prior_same_dir_receipt is False
    assert res_a[d2][0].belief_revision_delta == pytest.approx(0.0)

    for pid in by_id_a:
        assert by_id_a[pid].belief_revision_delta == pytest.approx(by_id_b[pid].belief_revision_delta)
        assert by_id_a[pid].prior_same_dir_p_min2 == by_id_b[pid].prior_same_dir_p_min2

    # Mutating future proposal at t=20.5 must NOT change annotations at t<=15.5.
    p_l4_mut = _make_proposal(
        proposal_id="l4",
        session_date=d1,
        decision_minute=20.5,
        symbol="NVDA",
        direction=1,
        setup_noul=0.99,
        stop_noul=0.99,
    )
    res_mut = attach_causal_belief_revisions({d1: [p_l1, p_l2, p_s1, p_l3, p_s2, p_l4_mut], d2: [p_d2]})
    by_id_mut = {p.proposal_id: p for p in res_mut[d1]}
    for pid in ("l1", "l2", "s1", "l3", "s2"):
        assert by_id_mut[pid] == by_id_a[pid]


def test_cal_rev_recovers_planted_belief_revision_alpha_and_fails_negative_controls() -> None:
    from bayn_research.jev.jev_metalabel_calibration import (
        _make_flipped_revision_multiplier,
        attach_causal_belief_revisions,
    )

    dates = [f"2026-11-{day:02d}" for day in range(2, 16)]
    raw_props: dict[str, list[JevProposalRecord]] = {}
    rth_bars: dict[tuple[str, str], dict[int, MinuteBar]] = {}

    for d in dates:
        day_props: list[JevProposalRecord] = []
        for idx in range(12):
            sym = f"R{idx}"
            good = idx % 2 == 0
            # Keep raw_rr identical and p_min2 strictly uninformative on BOTH prev and cur receipts
            # (mean p_prev = 0.65 for good & bad? Use symmetric pairs on prev AND separate cur by 50m):
            #   prev (t=5.5+idx): outcomes balanced 50/50 for each p_prev in {0.50, 0.95}.
            #   cur  (t=60.5+idx): p_cur=0.75 for ALL symbols, delta=+0.25 if good else -0.20.
            p_prev = 0.50 if good else 0.95
            dec_prev = 5.5 + idx
            dec_cur = 60.5 + idx
            entry_prev = math.floor(dec_prev) + 1
            entry_cur = math.floor(dec_cur) + 1
            bars = _flat_bars(100.0, volume=10_000.0)
            # Balanced outcomes on prev window (non-overlapping with cur):
            #   For good (p_prev=0.50, idx in 0,2,4,6,8,10): win if idx < 6, lose otherwise.
            #   For bad  (p_prev=0.95, idx in 1,3,5,7,9,11): win if idx < 6, lose otherwise.
            if idx < 6:
                bars[entry_prev + 1] = _make_bar(100.5, 102.0, 100.4, 101.8, 10_000.0)
            else:
                bars[entry_prev + 1] = _make_bar(99.2, 99.3, 98.5, 98.7, 10_000.0)
            if good:
                bars[entry_cur + 2] = _make_bar(100.5, 102.0, 100.4, 101.8, 10_000.0)
            else:
                bars[entry_cur + 2] = _make_bar(99.2, 99.3, 98.5, 98.7, 10_000.0)
            rth_bars[(sym, d)] = bars
            day_props.append(
                _make_proposal(
                    proposal_id=f"{d}_{sym}_prev",
                    session_date=d,
                    decision_minute=dec_prev,
                    symbol=sym,
                    setup_noul=p_prev,
                    stop_noul=p_prev,
                    dir_gap_bps=0.0,
                    qqq_align_bps=0.0,
                )
            )
            day_props.append(
                _make_proposal(
                    proposal_id=f"{d}_{sym}_cur",
                    session_date=d,
                    decision_minute=dec_cur,
                    symbol=sym,
                    setup_noul=0.75,
                    stop_noul=0.75,
                    dir_gap_bps=0.0,
                    qqq_align_bps=0.0,
                )
            )
        raw_props[d] = day_props

    all_props = attach_causal_belief_revisions(raw_props)
    eval_props = {d: [p for p in all_props[d] if p.proposal_id.endswith("_cur")] for d in dates}

    fit_cal = fit_walk_forward_models(
        all_props, rth_bars, dates, warmup_sessions=4, purge_sessions=1, feature_set="cal_only"
    )
    fit_rev = fit_walk_forward_models(
        all_props, rth_bars, dates, warmup_sessions=4, purge_sessions=1, feature_set="cal_rev"
    )
    assert fit_rev.cal_auc is not None and fit_cal.cal_auc is not None
    assert fit_rev.cal_brier is not None and fit_cal.cal_brier is not None
    assert fit_rev.cal_auc > fit_cal.cal_auc + 0.15
    assert fit_rev.cal_brier < fit_cal.cal_brier

    cfg = V53ReplayConfig(slippage_bps_per_side=2.0, be_trigger_bps=None)
    r_cal = replay_v53_portfolio(
        eval_props,
        fit_rev.oos_dates,
        rth_bars,
        lambda d, p: fit_cal.models_by_date[d].score_multiplier(p).multiplier,
        cfg,
    )
    r_rev = replay_v53_portfolio(
        eval_props,
        fit_rev.oos_dates,
        rth_bars,
        lambda d, p: fit_rev.models_by_date[d].score_multiplier(p).multiplier,
        cfg,
    )
    r_neg = replay_v53_portfolio(
        eval_props,
        fit_rev.oos_dates,
        rth_bars,
        _make_flipped_revision_multiplier(fit_rev.models_by_date),
        cfg,
    )
    assert r_rev.mean_daily_pnl_usd > r_cal.mean_daily_pnl_usd
    assert r_rev.mean_daily_pnl_usd > r_neg.mean_daily_pnl_usd
    assert r_neg.mean_daily_pnl_usd < 0.0

    # Mutating test day's bars must leave the fitted cal_rev model hash identical.
    last_d = dates[-1]
    base_hash = fit_rev.models_by_date[last_d].canonical_hash()
    mutated_bars = dict(rth_bars)
    for idx in range(12):
        mutated_bars[(f"R{idx}", last_d)] = _flat_bars(50.0, volume=10_000.0)
    fit_rev_mut = fit_walk_forward_models(
        all_props, mutated_bars, dates, warmup_sessions=4, purge_sessions=1, feature_set="cal_rev"
    )
    assert fit_rev_mut.models_by_date[last_d].canonical_hash() == base_hash


def test_5s_quote_trade_replay_causality_zero_size_collar_and_incomplete_exit(tmp_path: Path) -> None:
    from bayn_research.jev.jev_metalabel_calibration import (
        Quote5sBucket,
        Quote5sReplayConfig,
        Trade5sBucket,
        load_hft_5s_pack,
        replay_5s_quote_trade_portfolio,
    )

    # 1) load_hft_5s_pack DST handling (EDT in July: 09:30 ET = 13:30 UTC; EST in Dec: 09:30 ET = 14:30 UTC)
    #    and unconditional META < 2022-06-09 masking.
    q_path = tmp_path / "quotes.tsv.gz"
    t_path = tmp_path / "trades.tsv.gz"
    q_hdr = [
        "symbol",
        "bucket_5s_utc",
        "quote_count",
        "first_bid",
        "first_ask",
        "last_bid",
        "last_ask",
        "last_bid_sz",
        "last_ask_sz",
        "avg_bid_sz",
        "avg_ask_sz",
        "min_spread_bps",
        "med_spread_bps",
        "p95_spread_bps",
        "cks_ofi_5s",
    ]
    t_hdr = [
        "symbol",
        "bucket_5s_utc",
        "trade_count",
        "open_px",
        "high_px",
        "low_px",
        "close_px",
        "volume",
        "vwap",
        "max_trade_sz",
        "uptick_vol",
        "downtick_vol",
    ]
    _write_gz_tsv(
        q_path,
        q_hdr,
        [
            ["NVDA", "2026-07-15T13:30:00Z", 5, 100.0, 100.02, 100.0, 100.02, 100, 100, 100, 100, 2, 2, 2, 0],
            ["NVDA", "2026-12-10T14:30:05Z", 5, 100.0, 100.02, 100.0, 100.02, 100, 100, 100, 100, 2, 2, 2, 0],
            ["META", "2022-06-08T13:30:00Z", 5, 100.0, 100.02, 100.0, 100.02, 100, 100, 100, 100, 2, 2, 2, 0],
        ],
    )
    _write_gz_tsv(
        t_path,
        t_hdr,
        [
            ["NVDA", "2026-07-15T13:30:00Z", 5, 100.01, 100.02, 100.00, 100.01, 500, 100.01, 100, 250, 250],
            ["NVDA", "2026-12-10T14:30:05Z", 5, 100.01, 100.02, 100.00, 100.01, 500, 100.01, 100, 250, 250],
            ["META", "2022-06-08T13:30:00Z", 5, 100.01, 100.02, 100.00, 100.01, 500, 100.01, 100, 250, 250],
        ],
    )
    q_loaded, t_loaded = load_hft_5s_pack(q_path, t_path)
    assert 0 in q_loaded[("NVDA", "2026-07-15")]
    assert 5 in q_loaded[("NVDA", "2026-12-10")]
    assert 0 in t_loaded[("NVDA", "2026-07-15")]
    assert 5 in t_loaded[("NVDA", "2026-12-10")]
    assert ("META", "2022-06-08") not in q_loaded
    assert ("META", "2022-06-08") not in t_loaded

    # 2) Strict latency, zero-size rejection, NO candidate-#2 fallback, displayed size cap, and collar.
    d = "2026-12-10"
    # dec_min = 10.0 -> cur_sec = 600, +5s latency -> entry_sec = 605.
    c1 = _make_proposal(
        proposal_id="c1",
        session_date=d,
        decision_minute=10.0,
        symbol="NVDA",
        entry_proxy=100.0,
        stop_price=99.0,
        target_price=101.0,
        setup_noul=0.90,
        stop_noul=0.90,
        prior_bar_volume=10_000.0,
    )
    c2 = _make_proposal(
        proposal_id="c2",
        session_date=d,
        decision_minute=10.0,
        symbol="AMD",
        entry_proxy=100.0,
        stop_price=99.0,
        target_price=101.0,
        setup_noul=0.72,
        stop_noul=0.72,
        prior_bar_volume=10_000.0,
    )
    q_good = Quote5sBucket(99.99, 100.01, 99.99, 100.01, 250.0, 40.0, 2.0)
    q_zero_ask = Quote5sBucket(99.99, 100.01, 99.99, 100.01, 250.0, 0.0, 2.0)
    q_collar_breach = Quote5sBucket(100.20, 100.25, 100.20, 100.25, 250.0, 250.0, 5.0)
    t_flat = {s: Trade5sBucket(100.0, 100.05, 99.95, 100.0, 500.0) for s in range(605, 4_000, 5)}

    cfg_1slot = Quote5sReplayConfig(
        max_concurrent_positions=1,
        entry_latency_seconds=5,
        extra_slippage_bps_per_side=0.0,
        entry_limit_collar_bps=10.0,
        cap_to_displayed_size=True,
    )
    commits_zero: list[str] = []
    res_zero = replay_5s_quote_trade_portfolio(
        {d: [c1, c2]},
        [d],
        {("NVDA", d): {605: q_zero_ask}, ("AMD", d): {605: q_good}},
        {("NVDA", d): t_flat, ("AMD", d): t_flat},
        lambda _d, _p: 1.0,
        cfg_1slot,
        commit_hook=lambda _sd, _m, cs: commits_zero.extend(p.proposal_id for p in cs),
    )
    assert commits_zero == ["c1"]
    assert res_zero.trade_count == 0
    assert res_zero.skip_counts.get("INVALID_OR_ZERO_SIZE_QUOTE") == 1

    # Limit collar breach (100.25 > 100.0 * 1.0010 = 100.10) rejects c1 cleanly without falling back to c2.
    commits_collar: list[str] = []
    res_collar = replay_5s_quote_trade_portfolio(
        {d: [c1, c2]},
        [d],
        {("NVDA", d): {605: q_collar_breach}, ("AMD", d): {605: q_good}},
        {("NVDA", d): t_flat, ("AMD", d): t_flat},
        lambda _d, _p: 1.0,
        cfg_1slot,
        commit_hook=lambda _sd, _m, cs: commits_collar.extend(p.proposal_id for p in cs),
    )
    assert commits_collar == ["c1"]
    assert res_collar.trade_count == 0
    assert res_collar.skip_counts.get("LIMIT_COLLAR") == 1
    assert commits_zero == commits_collar

    # Displayed size cap limits long shares to avg_ask_sz=40 even when risk/notional allow more.
    res_cap = replay_5s_quote_trade_portfolio(
        {d: [c1]},
        [d],
        {("NVDA", d): {605: q_good}},
        {("NVDA", d): t_flat},
        lambda _d, _p: 1.0,
        cfg_1slot,
    )
    assert res_cap.trade_count == 1
    assert res_cap.trades[0].shares == 40

    # 3) Missing exit preserves IncompleteExit (never silently dropped) and raises under policy='raise'.
    res_inc = replay_5s_quote_trade_portfolio(
        {d: [c1]},
        [d],
        {("NVDA", d): {605: q_good}},
        {("NVDA", d): {605: Trade5sBucket(100.0, 100.05, 99.95, 100.0, 500.0)}},
        lambda _d, _p: 1.0,
        cfg_1slot,
    )
    assert res_inc.complete is False
    assert len(res_inc.incomplete_exits) == 1
    assert res_inc.skip_counts.get("INCOMPLETE_EXIT") == 1

    with pytest.raises(ValueError, match="Incomplete 5s exit"):
        replay_5s_quote_trade_portfolio(
            {d: [c1]},
            [d],
            {("NVDA", d): {605: q_good}},
            {("NVDA", d): {605: Trade5sBucket(100.0, 100.05, 99.95, 100.0, 500.0)}},
            lambda _d, _p: 1.0,
            Quote5sReplayConfig(incomplete_exit_policy="raise", extra_slippage_bps_per_side=0.0),
        )
