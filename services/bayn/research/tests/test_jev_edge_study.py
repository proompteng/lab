"""Synthetic unit tests for bayn_research.jev.jev_edge_study (zero vault reads)."""

from __future__ import annotations

import json

from bayn_research.jev import jev_edge_study as jes


def test_rolling_opportunity_gate_parity() -> None:
    # Low ATR: 30bp floor binds
    assert jes.evaluate_rolling_opportunity_gate(
        completed_p2_baskets=0, rq_bps=29.99, benchmark_atr10_bps=100.0, signal_minute=180
    ) == jes.GateResult(False, "WEAK_VOL_NORMALIZED_SIGNAL", 30.0)
    assert jes.evaluate_rolling_opportunity_gate(
        completed_p2_baskets=0, rq_bps=-30.0, benchmark_atr10_bps=100.0, signal_minute=240
    ) == jes.GateResult(True, None, 30.0)

    # High ATR: 0.25 * ATR10 binds
    assert jes.evaluate_rolling_opportunity_gate(
        completed_p2_baskets=0, rq_bps=49.9, benchmark_atr10_bps=200.0, signal_minute=180
    ) == jes.GateResult(False, "WEAK_VOL_NORMALIZED_SIGNAL", 50.0)
    assert jes.evaluate_rolling_opportunity_gate(
        completed_p2_baskets=0, rq_bps=50.0, benchmark_atr10_bps=200.0, signal_minute=180
    ) == jes.GateResult(True, None, 50.0)

    # Session cap, late window, missing signal minute
    assert jes.evaluate_rolling_opportunity_gate(
        completed_p2_baskets=1, rq_bps=80.0, benchmark_atr10_bps=100.0, signal_minute=120
    ) == jes.GateResult(False, "P2_SESSION_CAP_REACHED")
    assert jes.evaluate_rolling_opportunity_gate(
        completed_p2_baskets=0, rq_bps=80.0, benchmark_atr10_bps=100.0, signal_minute=241
    ) == jes.GateResult(False, "LATE_ROLLING_WINDOW")
    assert jes.evaluate_rolling_opportunity_gate(
        completed_p2_baskets=0, rq_bps=80.0, benchmark_atr10_bps=100.0, signal_minute=None
    ) == jes.GateResult(False, "MISSING_SIGNAL_MINUTE")
    assert jes.evaluate_rolling_opportunity_gate(
        completed_p2_baskets=0, rq_bps=150.0, benchmark_atr10_bps=100.0, signal_minute=120, max_p2_baskets=0
    ) == jes.GateResult(False, "P2_SESSION_CAP_REACHED")


def test_mature_giveback_exit_parity() -> None:
    assert jes.evaluate_mature_giveback_exit(
        tag="P2_MID_SEMI",
        side="LONG",
        entry_price=100.0,
        peak_completed_close=100.50,
        completed_close=100.25,
        hold_minutes=75,
        current_minute=120,
        flatten_minute=385,
    ) == (True, "MATURE_GIVEBACK_TRIGGERED")
    assert jes.evaluate_mature_giveback_exit(
        tag="P2_MID_SEMI",
        side="LONG",
        entry_price=100.0,
        peak_completed_close=100.50,
        completed_close=100.26,
        hold_minutes=75,
        current_minute=120,
        flatten_minute=385,
    ) == (False, "GIVEBACK_BELOW_THRESHOLD")
    assert jes.evaluate_mature_giveback_exit(
        tag="P2_MID_SEMI",
        side="LONG",
        entry_price=100.0,
        peak_completed_close=100.49,
        completed_close=100.10,
        hold_minutes=75,
        current_minute=120,
        flatten_minute=385,
    ) == (False, "PEAK_NOT_ARMED")
    assert jes.evaluate_mature_giveback_exit(
        tag="P2_MID_SEMI",
        side="LONG",
        entry_price=100.0,
        peak_completed_close=101.00,
        completed_close=100.40,
        hold_minutes=74,
        current_minute=120,
        flatten_minute=385,
    ) == (False, "HOLD_TOO_SHORT")
    assert jes.evaluate_mature_giveback_exit(
        tag="F1_DIR_ETF",
        side="SHORT",
        entry_price=100.0,
        peak_completed_close=99.50,
        completed_close=99.75,
        hold_minutes=75,
        current_minute=120,
        flatten_minute=385,
    ) == (True, "MATURE_GIVEBACK_TRIGGERED")
    for ineligible in ("F1_MEGA_HEDGE", "F3_W1A_L", "F3_W1A_S", "F3_W1B_ETF"):
        assert jes.evaluate_mature_giveback_exit(
            tag=ineligible,
            side="LONG",
            entry_price=100.0,
            peak_completed_close=102.0,
            completed_close=100.5,
            hold_minutes=90,
            current_minute=120,
            flatten_minute=385,
        ) == (False, "INELIGIBLE_TAG")


def test_holm_bonferroni_and_causality_self_test() -> None:
    adj = jes.holm_bonferroni([0.04, 0.002, 0.02, 0.5])
    assert [round(x, 4) for x in adj] == [0.08, 0.008, 0.06, 0.5]
    assert jes.holm_bonferroni([]) == []

    self_test = jes.verify_causality_invariance()
    assert self_test["passed"] is True
    assert self_test["baseExit"] == [100.85, 122, "MATURE_GIVEBACK"]
    assert self_test["scrambledExit"] == [100.85, 122, "MATURE_GIVEBACK"]
    # JSON serializable determinism check
    assert json.dumps(self_test, sort_keys=True) == json.dumps(self_test, sort_keys=True)


def _make_trade(
    *,
    session_date: str = "2026-12-07",
    symbol: str = "QQQ",
    tag: str = "P2_MID_ETF",
    side: str = "LONG",
    signal_minute: int = 45,
    entry_minute: int = 46,
    exit_minute: int = 194,
    shares: int = 100,
    entry_price: float = 100.0,
    exit_price: float = 100.5,
    exit_reason: str = "TIME",
) -> jes.rxe.TradeRecord:
    return jes.rxe.TradeRecord(
        session_date=session_date,
        symbol=symbol,
        tag=tag,
        side=side,  # type: ignore[arg-type]
        sleeve="P2_ROLLING",
        signal_minute=signal_minute,
        entry_minute=entry_minute,
        exit_minute=exit_minute,
        shares=shares,
        entry_price=entry_price,
        exit_price=exit_price,
        notional_usd=entry_price * shares,
        turnover_usd=(entry_price + exit_price) * shares,
        gross_pnl_usd=(1.0 if side == "LONG" else -1.0) * (exit_price - entry_price) * shares,
        fees_usd=0.0,
        exit_reason=exit_reason,
        rq_bps=60.0,
        atr_bps=100.0,
        macro_bps=0.0,
        basket_idx=1,
        spread_bps=None,
        delay_drift_bps=None,
        quote_filled=False,
    )


def _flat_bars(price: float, total: int = 390) -> dict[int, jes.rxe.MinuteBar]:
    return {
        m: jes.rxe.MinuteBar(open=price, high=price, low=price, close=price, vwap=price, volume=10_000.0)
        for m in range(total)
    }


def test_mature_giveback_exact_micros_boundary() -> None:
    # Binary float would compute 49.999999999999055 bp and reject; exact integer micros arm at 50bp & trigger at 50%.
    assert jes.evaluate_mature_giveback_exit(
        tag="P2_MID_SEMI",
        side="LONG",
        entry_price=100.2,
        peak_completed_close=100.701,
        completed_close=100.4505,
        hold_minutes=75,
        current_minute=120,
        flatten_minute=385,
    ) == (True, "MATURE_GIVEBACK_TRIGGERED")


def test_overlay_preserves_signal_anchored_stop() -> None:
    # Signal close 100.0 -> original stop 98.50; fill at 101.0 would have wrongly computed 99.485 if fill-anchored.
    bars = _flat_bars(101.0)
    bars[45] = jes.rxe.MinuteBar(open=100.0, high=100.0, low=100.0, close=100.0, vwap=100.0, volume=10_000.0)
    bars[60] = jes.rxe.MinuteBar(open=100.5, high=100.5, low=99.40, close=100.2, vwap=100.0, volume=10_000.0)
    sess = jes.XenonSessionData(date="2026-12-07", total_minutes=390, bars_by_sym={"QQQ": bars})
    tr = _make_trade(entry_price=101.0, exit_price=101.0, exit_minute=194)
    assert jes._simulate_trade_exit_overlay(tr, sess, "wh") == (101.0, 194, "TIME")


def test_overlay_hold_age_uses_completed_bar_and_marks_missing_next_bar_incomplete() -> None:
    bars = _flat_bars(100.60)
    for m in range(100, 120):
        bars[m] = jes.rxe.MinuteBar(open=101.30, high=101.30, low=101.30, close=101.30, vwap=101.30, volume=10_000.0)
    # Bar 119 close = 74m held (must NOT trigger); bar 120 close = 75m held (triggers, fills at m=121 open).
    bars[119] = jes.rxe.MinuteBar(open=101.30, high=101.30, low=100.90, close=100.90, vwap=100.90, volume=10_000.0)
    bars[120] = jes.rxe.MinuteBar(open=101.10, high=101.10, low=100.90, close=100.90, vwap=100.90, volume=10_000.0)
    bars[121] = jes.rxe.MinuteBar(open=100.85, high=100.85, low=100.85, close=100.85, vwap=100.85, volume=10_000.0)
    sess = jes.XenonSessionData(date="2026-12-07", total_minutes=390, bars_by_sym={"QQQ": bars})
    tr = _make_trade(entry_price=100.60, exit_price=100.85, exit_minute=194)
    assert jes._simulate_trade_exit_overlay(tr, sess, "wh_mg50") == (100.85, 121, "MATURE_GIVEBACK")

    # Missing or zero-volume next execution bar must return None and mark the session incomplete.
    bars_zero = dict(bars)
    bars_zero[121] = jes.rxe.MinuteBar(open=100.85, high=100.85, low=100.85, close=100.85, vwap=100.85, volume=0.0)
    sess_zero = jes.XenonSessionData(date="2026-12-07", total_minutes=390, bars_by_sym={"QQQ": bars_zero})
    assert jes._simulate_trade_exit_overlay(tr, sess_zero, "wh_mg50") is None

    out = jes.rxe.ArmReplayOutput(
        arm="A4_ROLLING_STRONG_1X",
        dates=["2026-12-07"],
        daily_gross={"2026-12-07": 25.0},
        daily_turnover={"2026-12-07": 20_145.0},
        daily_fees={"2026-12-07": 0.0},
        trades=[tr],
        leader_counts={},
        cost_gate_counts={},
        rejections={},
        hft_entry_quote_hits=0,
        hft_entry_attempts=0,
        hft_exit_quote_hits=0,
        hft_unpriced_exits=0,
        hft_spreads_bps=[],
        hft_drifts_bps=[],
        p2_session_returns={},
        incomplete_sessions=[],
    )
    _series, inc = jes.compute_overlay_daily_net(out, {"2026-12-07": sess_zero}, mode="wh_mg50")
    assert inc == {"2026-12-07"}


def test_hft_overlay_applies_quote_crossing_and_depth_completeness() -> None:
    bars = _flat_bars(100.60)
    for m in range(100, 121):
        bars[m] = jes.rxe.MinuteBar(open=101.30, high=101.30, low=101.30, close=101.30, vwap=101.30, volume=10_000.0)
    bars[121] = jes.rxe.MinuteBar(open=101.10, high=101.10, low=100.90, close=100.90, vwap=100.90, volume=10_000.0)
    bars[122] = jes.rxe.MinuteBar(open=100.85, high=100.85, low=100.85, close=100.85, vwap=100.85, volume=10_000.0)
    sess = jes.XenonSessionData(date="2026-12-07", total_minutes=390, bars_by_sym={"QQQ": bars})
    tr = _make_trade(entry_price=100.60, exit_price=100.85, exit_minute=194, shares=100)
    ex_ms = jes._session_open_utc_ms("2026-12-07") + 122 * 60_000 + jes.rxe.HFT_LATENCY_MS
    b_ms = ((ex_ms - 5_000) // 5_000) * 5_000

    # Sufficient bid depth -> fills at executable bid (100.81), not minute open (100.85).
    q_ok = {
        ("QQQ", "2026-12-07"): {
            b_ms: jes.rxe.HftQuoteBucket5s(
                symbol="QQQ",
                bucket_start_ms=b_ms,
                last_bid_micros=100_810_000,
                last_ask_micros=100_830_000,
                last_bid_size=150,
                last_ask_size=150,
                med_spread_bps=2.0,
                cks_ofi_shares=0.0,
                bucket_start_iso="",
                first_bid_micros=100_810_000,
                first_ask_micros=100_830_000,
            )
        }
    }
    assert jes._simulate_trade_exit_overlay(tr, sess, "wh_mg50", q_panels=q_ok) == (100.81, 122, "MATURE_GIVEBACK")

    # Insufficient depth -> incomplete (None).
    q_thin = {
        ("QQQ", "2026-12-07"): {
            b_ms: jes.rxe.HftQuoteBucket5s(
                symbol="QQQ",
                bucket_start_ms=b_ms,
                last_bid_micros=100_810_000,
                last_ask_micros=100_830_000,
                last_bid_size=50,
                last_ask_size=150,
                med_spread_bps=2.0,
                cks_ofi_shares=0.0,
                bucket_start_iso="",
                first_bid_micros=100_810_000,
                first_ask_micros=100_830_000,
            )
        }
    }
    assert jes._simulate_trade_exit_overlay(tr, sess, "wh_mg50", q_panels=q_thin) is None
    assert jes._simulate_trade_exit_overlay(tr, sess, "wh_mg50", q_panels={}) is None


def test_mature_giveback_exact_140_boundary() -> None:
    assert jes.evaluate_mature_giveback_exit(
        tag="P2_MID_ETF",
        side="LONG",
        entry_price=140.00,
        peak_completed_close=140.70,
        completed_close=140.35,
        hold_minutes=75,
        current_minute=121,
        flatten_minute=385,
    ) == (True, "MATURE_GIVEBACK_TRIGGERED")


def test_overlay_preserves_original_hft_quote_on_unchanged_stops() -> None:
    for side, bar_px, actual_px in (("LONG", 97.0, 96.82), ("SHORT", 103.0, 103.18)):
        tr = _make_trade(side=side, exit_minute=80, exit_price=actual_px, exit_reason="STOP")
        bars = _flat_bars(100.0)
        bars[80] = jes.rxe.MinuteBar(open=bar_px, high=bar_px, low=bar_px, close=bar_px, vwap=bar_px, volume=10_000.0)
        sess = jes.XenonSessionData(date=tr.session_date, total_minutes=390, bars_by_sym={"QQQ": bars})
        ms = jes._session_open_utc_ms(tr.session_date) + 81 * 60_000 + jes.rxe.HFT_LATENCY_MS - 5_000
        bid_px = actual_px if side == "LONG" else actual_px - 0.02
        ask_px = actual_px if side == "SHORT" else actual_px + 0.02
        q_panels = {
            ("QQQ", tr.session_date): {
                ms: jes.rxe.HftQuoteBucket5s(
                    symbol="QQQ",
                    bucket_start_ms=ms,
                    last_bid_micros=round(bid_px * 1_000_000),
                    last_ask_micros=round(ask_px * 1_000_000),
                    last_bid_size=110,
                    last_ask_size=110,
                    med_spread_bps=2.0,
                    cks_ofi_shares=0.0,
                    bucket_start_iso="",
                    first_bid_micros=round(bid_px * 1_000_000),
                    first_ask_micros=round(ask_px * 1_000_000),
                )
            }
        }
        for mode in ("base", "wh", "wh_mg50"):
            assert jes._simulate_trade_exit_overlay(tr, sess, mode, q_panels=q_panels) == (actual_px, 80, "STOP")


def test_hft_giveback_opening_gap_stop_uses_next_open_quote_timestamp() -> None:
    bars = _flat_bars(100.60)
    for m in range(100, 120):
        bars[m] = jes.rxe.MinuteBar(open=101.30, high=101.30, low=101.30, close=101.30, vwap=101.30, volume=10_000.0)
    bars[120] = jes.rxe.MinuteBar(open=101.10, high=101.10, low=100.90, close=100.90, vwap=100.90, volume=10_000.0)
    bars[121] = jes.rxe.MinuteBar(open=98.50, high=98.50, low=98.50, close=98.50, vwap=98.50, volume=10_000.0)
    sess = jes.XenonSessionData(date="2026-12-07", total_minutes=390, bars_by_sym={"QQQ": bars})
    tr = _make_trade(entry_price=100.60, exit_price=100.85, exit_minute=194, shares=100)
    # Scheduled next open is minute 121 (+latency), NOT minute 122 (+latency).
    open_ms = jes._session_open_utc_ms("2026-12-07")
    m121_bucket = ((open_ms + 121 * 60_000 + jes.rxe.HFT_LATENCY_MS - 5_000) // 5_000) * 5_000
    m122_bucket = ((open_ms + 122 * 60_000 + jes.rxe.HFT_LATENCY_MS - 5_000) // 5_000) * 5_000
    q_panels = {
        ("QQQ", "2026-12-07"): {
            m121_bucket: jes.rxe.HftQuoteBucket5s(
                symbol="QQQ",
                bucket_start_ms=m121_bucket,
                last_bid_micros=98_420_000,
                last_ask_micros=98_440_000,
                last_bid_size=150,
                last_ask_size=150,
                med_spread_bps=2.0,
                cks_ofi_shares=0.0,
                bucket_start_iso="",
                first_bid_micros=98_420_000,
                first_ask_micros=98_440_000,
            ),
            m122_bucket: jes.rxe.HftQuoteBucket5s(
                symbol="QQQ",
                bucket_start_ms=m122_bucket,
                last_bid_micros=97_100_000,
                last_ask_micros=97_120_000,
                last_bid_size=150,
                last_ask_size=150,
                med_spread_bps=2.0,
                cks_ofi_shares=0.0,
                bucket_start_iso="",
                first_bid_micros=97_100_000,
                first_ask_micros=97_120_000,
            ),
        }
    }
    assert jes._simulate_trade_exit_overlay(tr, sess, "wh_mg50", q_panels=q_panels) == (98.42, 121, "STOP")
    # Even when baseline also recorded STOP at minute 121 (priced at minute 122 quote 97.10),
    # the scheduled giveback opening-gap exit must honor minute 121 (+latency) quote 98.42.
    tr_same_stop = _make_trade(entry_price=100.60, exit_price=97.10, exit_minute=121, exit_reason="STOP", shares=100)
    assert jes._simulate_trade_exit_overlay(tr_same_stop, sess, "wh_mg50", q_panels=q_panels) == (98.42, 121, "STOP")
