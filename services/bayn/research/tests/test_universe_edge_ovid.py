"""Unit tests for bayn_research.jev.universe_edge_ovid."""

from __future__ import annotations

import math

from bayn_research.jev.jev_metalabel_calibration import MinuteBar
from bayn_research.jev.universe_edge_ovid import (
    ARM_BY_ID,
    LOAD_SYMBOLS,
    REFERENCE_EQUITY_USD,
    V7_MAX_BP_MULTIPLE,
    V7_MAX_CLUSTER_DIR,
    V7_MAX_GROSS_USD,
    V7_MAX_NET_USD,
    V7_MAX_OPEN_RISK_BPS,
    V7_MAX_SLOTS,
    V7_MAX_SYMBOL_USD,
    V7_SHORT_COLLATERAL_FACTOR,
    CausalHistoryTracker,
    DailySessionBars,
    _cluster_for_symbol,
    execute_plan_on_bars,
    plan_entries_for_arm,
    run_causality_self_test,
)


def _seed_history(days: int = 14) -> CausalHistoryTracker:
    hist = CausalHistoryTracker(lookback=14)
    for _ in range(days):
        opens = {s: 100.0 for s in LOAD_SYMBOLS}
        closes = {s: 100.0 for s in LOAD_SYMBOLS}
        ranges = {s: 0.02 for s in LOAD_SYMBOLS}
        vol0 = {s: 400_000.0 for s in LOAD_SYMBOLS}
        hist.commit_session(opens, closes, ranges, vol0)
    return hist


def _synthetic_session(
    date: str,
    bar_step: int,
    overrides: dict[str, dict[int, MinuteBar]],
) -> DailySessionBars:
    bars: dict[str, dict[int, MinuteBar]] = {}
    for s in LOAD_SYMBOLS:
        if s in overrides:
            bars[s] = overrides[s]
        else:
            bars[s] = {
                0: MinuteBar(open=100.0, high=100.5, low=99.5, close=100.0, volume=500_000.0, vwap=100.0),
                bar_step: MinuteBar(open=100.0, high=100.5, low=99.5, close=100.0, volume=500_000.0, vwap=100.0),
                380: MinuteBar(open=100.0, high=100.5, low=99.5, close=100.0, volume=500_000.0, vwap=100.0),
            }
    return DailySessionBars(date=date, total_minutes=390, bar_step=bar_step, bars=bars)


def test_causality_self_test_passes() -> None:
    res = run_causality_self_test()
    assert res["passed"] is True
    assert res["armsChecked"] == 5


def test_meta_masked_before_ticker_change() -> None:
    hist = _seed_history()
    ov = {
        "META": {
            0: MinuteBar(open=110.0, high=111.0, low=109.0, close=110.0, volume=1_000_000.0, vwap=110.0),
            5: MinuteBar(open=110.0, high=111.0, low=109.0, close=110.0, volume=1_000_000.0, vwap=110.0),
        }
    }
    sess_pre = _synthetic_session("2022-06-08", 5, ov)
    sess_post = _synthetic_session("2022-06-09", 5, ov)
    spec = ARM_BY_ID["A1_OVID_CAND17_Z150_ATR15"]
    assert all(p.symbol != "META" for p in plan_entries_for_arm(spec, sess_pre, hist))
    assert any(p.symbol == "META" and p.side == 1 for p in plan_entries_for_arm(spec, sess_post, hist))


def test_v7_caps_and_cluster_limits_enforced() -> None:
    hist = _seed_history()
    # All 17 symbols gap up strongly so selection saturates slots and cluster caps
    ov = {
        s: {
            0: MinuteBar(open=108.0, high=109.0, low=107.0, close=108.0, volume=1_000_000.0, vwap=108.0),
            5: MinuteBar(open=108.0, high=109.0, low=107.0, close=108.0, volume=1_000_000.0, vwap=108.0),
        }
        for s in LOAD_SYMBOLS
    }
    sess = _synthetic_session("2025-02-10", 5, ov)
    spec = ARM_BY_ID["A1_OVID_CAND17_Z150_ATR15"]
    plans = plan_entries_for_arm(spec, sess, hist)
    assert 0 < len(plans) <= V7_MAX_SLOTS
    assert sum(p.notional_usd for p in plans) <= V7_MAX_GROSS_USD + 1e-6
    assert abs(sum(p.side * p.notional_usd for p in plans)) <= V7_MAX_NET_USD + 1e-6
    assert all(p.notional_usd <= V7_MAX_SYMBOL_USD + 1e-6 for p in plans)
    bp = sum((V7_SHORT_COLLATERAL_FACTOR if p.side == -1 else 1.0) * p.notional_usd for p in plans)
    assert bp <= V7_MAX_BP_MULTIPLE * REFERENCE_EQUITY_USD + 1e-6
    rk = sum((p.notional_usd * (p.stop_bps / 10_000.0) / REFERENCE_EQUITY_USD) * 10_000.0 for p in plans)
    assert rk <= V7_MAX_OPEN_RISK_BPS + 1e-6
    clusters: dict[tuple[str, int], int] = {}
    for p in plans:
        ck = (_cluster_for_symbol(p.symbol), int(p.side))
        clusters[ck] = clusters.get(ck, 0) + 1
        assert clusters[ck] <= V7_MAX_CLUSTER_DIR


def test_execution_stop_before_flatten_and_gap_fill() -> None:
    hist = _seed_history()
    ov = {
        "NVDA": {
            0: MinuteBar(open=105.0, high=105.5, low=104.5, close=105.0, volume=1_000_000.0, vwap=105.0),
            5: MinuteBar(open=105.0, high=105.5, low=104.0, close=104.5, volume=1_000_000.0, vwap=104.5),
            10: MinuteBar(open=100.0, high=100.5, low=99.0, close=100.0, volume=1_000_000.0, vwap=100.0),
            380: MinuteBar(open=120.0, high=120.0, low=120.0, close=120.0, volume=1_000_000.0, vwap=120.0),
        }
    }
    sess = _synthetic_session("2025-03-03", 5, ov)
    spec = ARM_BY_ID["A1_OVID_CAND17_Z150_ATR15"]
    plans = [p for p in plan_entries_for_arm(spec, sess, hist) if p.symbol == "NVDA"]
    assert len(plans) == 1
    tr = execute_plan_on_bars(plans[0], sess)
    assert tr is not None
    assert tr.exit_reason == "STOP_GAP"
    assert math.isclose(tr.exit_price, 100.0)
    assert tr.gross_pnl_usd < 0.0
