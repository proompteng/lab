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
