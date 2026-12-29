"""Focused regression tests for opt-in no_opening_fills stress policy in joint_v59_replay."""

from __future__ import annotations

import json
from pathlib import Path

import pytest

from bayn_research.jev.hft_ofi_microstructure import (
    HftQuoteBucket5s,
    HftTradeBucket5s,
    _session_open_utc_ms,
)
from bayn_research.jev.jev_metalabel_calibration import MinuteBar
from bayn_research.jev.joint_v59_replay import (
    ContenderSpec,
    JointReplayResult,
    builtin_contenders,
    compute_interaction_deltas,
    load_contenders,
    render_joint_markdown,
    replay_joint_1m,
    summarize_result,
    verify_causality_invariance,
)
from bayn_research.jev.xenon_unseen_regime import (
    XENON_SYMBOL_META,
    XenonIntradayCorePlanner,
    XenonPlannedEnterOrder,
    XenonSessionData,
)


def _bar(px: float, *, vol: float = 50_000.0, width: float = 0.0005) -> MinuteBar:
    return MinuteBar(
        open=px,
        high=px * (1.0 + width),
        low=px * (1.0 - width),
        close=px,
        vwap=px,
        volume=vol,
    )


def _make_base_sessions(
    n_days: int = 26,
    *,
    trending_up: bool = True,
    with_dispersion: bool = False,
) -> list[XenonSessionData]:
    """Build synthetic multi-session data that triggers real F1 (trending_up=True) or F3 (False)."""
    sessions: list[XenonSessionData] = []
    for d_idx in range(n_days):
        date = f"2026-03-{d_idx + 1:02d}"
        bars_by_sym: dict[str, dict[int, MinuteBar]] = {}
        for s_idx, meta in enumerate(XENON_SYMBOL_META):
            if trending_up:
                base = 100.0 + s_idx * 5.0 + d_idx * 1.5
            else:
                alt = 0.2 if d_idx % 2 == 0 else -0.2
                base = 100.0 + s_idx * 5.0 + alt
            bmap: dict[int, MinuteBar] = {}
            for m in range(390):
                if trending_up:
                    drift = 0.0005 * m
                else:
                    sign = 1.0 if s_idx % 2 == 0 else -1.0
                    disp = (0.0020 * sign) if (with_dispersion and m == 0) else 0.0
                    drift = disp + (0.0001 * m * sign if d_idx == n_days - 1 else 0.0)
                px = base * (1.0 + drift)
                bmap[m] = _bar(px)
            bars_by_sym[meta.symbol] = bmap
        sessions.append(XenonSessionData(date=date, total_minutes=390, bars_by_sym=bars_by_sym))
    return sessions


def _replace_last_session(
    sessions: list[XenonSessionData],
    mutator,
) -> list[XenonSessionData]:
    last = sessions[-1]
    new_bars: dict[str, dict[int, MinuteBar]] = {}
    for s_idx, meta in enumerate(XENON_SYMBOL_META):
        sym = meta.symbol
        new_bars[sym] = mutator(s_idx, sym, last.bars_by_sym[sym])
    return [*sessions[:-1], XenonSessionData(date=last.date, total_minutes=last.total_minutes, bars_by_sym=new_bars)]


def test_unfilled_open_allows_earlier_rolling_p2() -> None:
    base_sessions = _make_base_sessions(26, trending_up=True)
    last_date = base_sessions[-1].date

    # Last session opens up slightly (triggers F1 at m=1) and rallies smoothly through m=45..100
    # so rolling P2 clears its threshold at the earliest rolling window m=45.
    def _mutate(_s_idx: int, _sym: str, bmap: dict[int, MinuteBar]) -> dict[int, MinuteBar]:
        anchor = bmap[0].open
        nb: dict[int, MinuteBar] = {}
        for m in range(390):
            if m <= 1:
                px = anchor * (1.0 + 0.0004 * (m + 1))
            elif m <= 15:
                px = anchor * 1.0008
            else:
                px = anchor * (1.0008 + 0.0003 * (m - 15))
            nb[m] = _bar(px, width=0.0002)
        return nb

    sessions = _replace_last_session(base_sessions, _mutate)
    scored = frozenset([last_date])

    norm_res = replay_joint_1m(
        sessions,
        ContenderSpec(id="NORM_ROLL", description="normal", rolling_gate="current", opening_fill_policy="normal"),
        panel_name="SYNTH",
        scored_dates=scored,
    )
    stress_res = replay_joint_1m(
        sessions,
        ContenderSpec(
            id="NO_OPEN_ROLL",
            description="no opening fills",
            rolling_gate="current",
            opening_fill_policy="no_opening_fills",
        ),
        panel_name="SYNTH",
        scored_dates=scored,
    )

    norm_open = [t for t in norm_res.trades if t.sleeve == "OPENING"]
    stress_open = [t for t in stress_res.trades if t.sleeve == "OPENING"]
    norm_p2 = [t for t in norm_res.trades if t.sleeve == "P2_ROLLING"]
    stress_p2 = [t for t in stress_res.trades if t.sleeve == "P2_ROLLING"]

    assert norm_res.opening_fill_policy == "normal"
    assert stress_res.opening_fill_policy == "no_opening_fills"
    assert len(norm_open) >= 1
    assert stress_open == []
    assert stress_res.binding_counts.get("opening_fill_suppressed", 0) >= 1
    assert len(stress_p2) >= 1

    earliest_stress_p2 = min(t.signal_minute for t in stress_p2)
    assert earliest_stress_p2 == 45
    assert (not norm_p2) or earliest_stress_p2 < min(t.signal_minute for t in norm_p2)


def test_opening_only_stays_flat_with_no_phantom_fees_trades_or_util() -> None:
    f1_sessions = _make_base_sessions(26, trending_up=True)
    f3_sessions = _make_base_sessions(26, trending_up=False, with_dispersion=True)

    # Ensure the last day of f3_sessions has clean opposing bar-0 moves so F3_W1A_L/S (and W1B) trigger.
    def _mutate_f3(s_idx: int, _sym: str, bmap: dict[int, MinuteBar]) -> dict[int, MinuteBar]:
        anchor = bmap[0].open
        sign = 1.0 if s_idx % 2 == 0 else -1.0
        nb: dict[int, MinuteBar] = {}
        for m in range(390):
            if m == 0:
                px_o = anchor
                px_c = anchor * (1.0 + 0.0020 * sign)
                nb[m] = MinuteBar(
                    open=px_o,
                    high=max(px_o, px_c) * 1.0002,
                    low=min(px_o, px_c) * 0.9998,
                    close=px_c,
                    vwap=0.5 * (px_o + px_c),
                    volume=50_000.0,
                )
            else:
                px = anchor * (1.0 + 0.0020 * sign + 0.00005 * m * sign)
                nb[m] = _bar(px, width=0.0002)
        return nb

    f3_sessions = _replace_last_session(f3_sessions, _mutate_f3)

    for label, sessions, expected_prefix in (
        ("F1", f1_sessions, "F1_"),
        ("F3", f3_sessions, "F3_"),
    ):
        last_date = sessions[-1].date
        scored = frozenset([last_date])
        norm = replay_joint_1m(
            sessions,
            ContenderSpec(
                id=f"NORM_{label}",
                description=f"normal {label}",
                rolling_gate="retire_off",
                opening_fill_policy="normal",
            ),
            panel_name="SYNTH",
            scored_dates=scored,
        )
        stress = replay_joint_1m(
            sessions,
            ContenderSpec(
                id=f"STRESS_{label}",
                description=f"stress {label}",
                rolling_gate="retire_off",
                opening_fill_policy="no_opening_fills",
            ),
            panel_name="SYNTH",
            scored_dates=scored,
        )

        assert any(t.tag.startswith(expected_prefix) for t in norm.trades), f"{label} normal should trade"
        assert norm.daily_turnover[last_date] > 0.0
        assert norm.daily_fees[last_date] > 0.0

        assert stress.trades == ()
        assert stress.entry_attempts >= 1
        assert stress.entry_fills == 0
        assert stress.binding_counts.get("opening_fill_suppressed", 0) >= 1
        assert stress.incomplete_sessions == ()
        for d in stress.dates:
            assert stress.daily_trades[d] == 0
            assert stress.daily_gross[d] == 0.0
            assert stress.daily_fees[d] == 0.0
            assert stress.daily_turnover[d] == 0.0
            assert stress.daily_peak_gross_util[d] == 0.0
            assert stress.daily_peak_risk_util[d] == 0.0
            assert stress.daily_peak_bp_util[d] == 0.0

        summary = summarize_result(stress)
        assert summary["openingFillPolicy"] == "no_opening_fills"
        assert summary["trades"] == 0
        assert summary["entryFills"] == 0
        assert summary["fillRate"] == 0.0
        assert summary["meanFeesPerDayUsd"] == 0.0
        assert summary["sleeveBreakdownAt3bp"] == {}


def test_suppressed_opening_does_not_pollute_cooldown_reentry_or_risk_and_keeps_risk_checks_active(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    base_sessions = _make_base_sessions(26, trending_up=False)
    last_date = base_sessions[-1].date

    def _mutate(_s_idx: int, sym: str, _bmap: dict[int, MinuteBar]) -> dict[int, MinuteBar]:
        nb: dict[int, MinuteBar] = {}
        for m in range(390):
            if sym == "NVDA" and m == 3:
                # Drops through m=1 opening stop (98.5) so normal run stops out and triggers stop_cooldown.
                nb[m] = MinuteBar(open=98.0, high=98.2, low=97.0, close=98.0, vwap=98.0, volume=50_000.0)
            else:
                nb[m] = _bar(100.0, width=0.0002)
        return nb

    sessions = _replace_last_session(base_sessions, _mutate)

    def _fake_on_bar(self, m: int, _inp):
        if m == 1:
            return [XenonPlannedEnterOrder("NVDA", "LONG", 120_000.0, 98.5, 60, "F1_DIR_SEMI")]
        if m == 45:
            return [XenonPlannedEnterOrder("NVDA", "LONG", 120_000.0, 98.5, 60, "P2_MID_SEMI")]
        return []

    monkeypatch.setattr(XenonIntradayCorePlanner, "on_bar", _fake_on_bar)
    scored = frozenset([last_date])

    norm = replay_joint_1m(
        sessions,
        ContenderSpec(
            id="NORM_CD",
            description="normal cooldown",
            rolling_gate="current",
            reentry_policy="post_win_same_max2",
            bp_multiplier=1.0,
            opening_fill_policy="normal",
        ),
        panel_name="SYNTH",
        scored_dates=scored,
    )
    stress = replay_joint_1m(
        sessions,
        ContenderSpec(
            id="STRESS_CD",
            description="stress cooldown",
            rolling_gate="current",
            reentry_policy="post_win_same_max2",
            bp_multiplier=1.0,
            opening_fill_policy="no_opening_fills",
        ),
        panel_name="SYNTH",
        scored_dates=scored,
    )

    assert len(norm.trades) == 1
    assert norm.trades[0].sleeve == "OPENING"
    assert norm.trades[0].exit_reason == "STOP"
    assert norm.binding_counts.get("stop_cooldown", 0) >= 1

    assert len(stress.trades) == 1
    p2_trade = stress.trades[0]
    assert p2_trade.sleeve == "P2_ROLLING"
    assert p2_trade.symbol == "NVDA"
    assert p2_trade.entry_minute == 46
    assert stress.binding_counts.get("opening_fill_suppressed", 0) == 1
    assert stress.binding_counts.get("stop_cooldown", 0) == 0
    assert stress.binding_counts.get("reentry_gate", 0) == 0
    # Risk checks remain active for both the suppressed opening order and P2 order under 1x cash BP.
    assert stress.binding_counts.get("clamped_cash_bp", 0) >= 1
    assert p2_trade.notional_usd <= 93_005.28


def test_intraday_exits_and_non_opening_sleeves_remain_effective(monkeypatch: pytest.MonkeyPatch) -> None:
    base_sessions = _make_base_sessions(26, trending_up=False)
    last_date = base_sessions[-1].date
    scored = frozenset([last_date])

    # Case A: P2 STOP exit under no_opening_fills.
    def _mutate_stop(_s_idx: int, sym: str, _bmap: dict[int, MinuteBar]) -> dict[int, MinuteBar]:
        nb: dict[int, MinuteBar] = {}
        for m in range(390):
            if sym == "NVDA" and m == 50:
                nb[m] = MinuteBar(open=98.0, high=98.2, low=97.0, close=98.0, vwap=98.0, volume=50_000.0)
            else:
                nb[m] = _bar(100.0, width=0.0002)
        return nb

    # Case B: P2 MATURE_GIVEBACK exit under no_opening_fills (50bp arm, 75m min hold, 50% giveback).
    def _mutate_mg(_s_idx: int, sym: str, _bmap: dict[int, MinuteBar]) -> dict[int, MinuteBar]:
        nb: dict[int, MinuteBar] = {}
        for m in range(390):
            px = 100.0
            if sym == "NVDA":
                if 50 <= m <= 125:
                    px = 100.0 + (1.0 * (m - 50) / 75.0)  # peaks at 101.00 (+100bp >= 50bp arm)
                elif m > 125:
                    px = 100.40  # gives back 60% (>50%) after hold >= 75m -> MATURE_GIVEBACK next open
            nb[m] = _bar(px, width=0.0002)
        return nb

    def _fake_on_bar(self, m: int, _inp):
        if m == 1:
            return [XenonPlannedEnterOrder("NVDA", "LONG", 10_000.0, 98.5, 60, "F1_DIR_SEMI")]
        if m == 45:
            return [XenonPlannedEnterOrder("NVDA", "LONG", 10_000.0, 98.5, 200, "P2_MID_SEMI")]
        return []

    monkeypatch.setattr(XenonIntradayCorePlanner, "on_bar", _fake_on_bar)

    res_stop = replay_joint_1m(
        _replace_last_session(base_sessions, _mutate_stop),
        ContenderSpec(
            id="NO_OPEN_STOP",
            description="p2 stop exit",
            rolling_gate="current",
            exit_policy="base",
            opening_fill_policy="no_opening_fills",
        ),
        panel_name="SYNTH",
        scored_dates=scored,
    )
    assert res_stop.incomplete_sessions == ()
    assert len(res_stop.trades) == 1
    assert res_stop.trades[0].sleeve == "P2_ROLLING"
    assert res_stop.trades[0].exit_reason == "STOP"
    assert abs(res_stop.daily_gross[last_date] - sum(t.gross_pnl_usd for t in res_stop.trades)) < 1e-9
    assert abs(res_stop.daily_fees[last_date] - sum(t.fees_usd for t in res_stop.trades)) < 1e-9

    res_mg = replay_joint_1m(
        _replace_last_session(base_sessions, _mutate_mg),
        ContenderSpec(
            id="NO_OPEN_MG",
            description="p2 mg exit",
            rolling_gate="current",
            exit_policy="mg_50_75_50",
            opening_fill_policy="no_opening_fills",
        ),
        panel_name="SYNTH",
        scored_dates=scored,
    )
    assert res_mg.incomplete_sessions == ()
    assert len(res_mg.trades) == 1
    assert res_mg.trades[0].sleeve == "P2_ROLLING"
    assert res_mg.trades[0].exit_reason == "MATURE_GIVEBACK"
    assert abs(res_mg.daily_gross[last_date] - sum(t.gross_pnl_usd for t in res_mg.trades)) < 1e-9
    assert abs(res_mg.daily_fees[last_date] - sum(t.fees_usd for t in res_mg.trades)) < 1e-9

    # Case C: OVID_A2 sleeve entries are NOT suppressed by no_opening_fills (F1/F3 OPENING only).
    ovid_base = _make_base_sessions(26, trending_up=False)

    def _widen_for_ovid(sess_list: list[XenonSessionData]) -> list[XenonSessionData]:
        out: list[XenonSessionData] = []
        for idx, sess in enumerate(sess_list):
            bars: dict[str, dict[int, MinuteBar]] = {}
            for sym, bmap in sess.bars_by_sym.items():
                nb: dict[int, MinuteBar] = {}
                for m, b in bmap.items():
                    if idx == len(sess_list) - 1 and sym == "NVDA":
                        # Large positive opening gap relative to prior close creates |div| >= 1.25 for OVID_A2.
                        nb[m] = _bar(115.0, width=0.0002)
                    else:
                        # Ensure trailing ATR14 > 0.002 so OVID_A2 evaluates signals.
                        nb[m] = _bar(b.close, width=0.004)
                bars[sym] = nb
            out.append(XenonSessionData(date=sess.date, total_minutes=sess.total_minutes, bars_by_sym=bars))
        return out

    monkeypatch.undo()
    res_ovid = replay_joint_1m(
        _widen_for_ovid(ovid_base),
        ContenderSpec(
            id="NO_OPEN_OVID",
            description="ovid not suppressed",
            rolling_gate="retire_off",
            extra_sleeves="ovid_a2",
            opening_fill_policy="no_opening_fills",
        ),
        panel_name="SYNTH",
        scored_dates=scored,
    )
    assert res_ovid.incomplete_sessions == ()
    assert all(t.sleeve != "OPENING" for t in res_ovid.trades)
    assert any(t.sleeve == "OVID_A2" and t.tag == "OVID_A2" for t in res_ovid.trades)


def test_hft_path_suppresses_opening_fills_without_double_counting_attempts(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    date = "2026-11-18"
    open_ms = _session_open_utc_ms(date)
    meta_list = tuple(m for m in XENON_SYMBOL_META if m.symbol in ("NVDA", "SMH"))

    bars_by_sym = {
        "NVDA": {m: _bar(100.0, width=0.0002) for m in range(120)},
        "SMH": {m: _bar(50.0, width=0.0002) for m in range(120)},
    }
    session = XenonSessionData(date=date, total_minutes=120, bars_by_sym=bars_by_sym)

    def _fake_on_bar(self, m: int, _inp):
        if m == 1:
            return [XenonPlannedEnterOrder("NVDA", "LONG", 10_000.0, 98.0, 20, "F1_DIR_SEMI")]
        if m == 45:
            return [XenonPlannedEnterOrder("SMH", "LONG", 5_000.0, 48.0, 5, "P2_MID_SEMI")]
        return []

    monkeypatch.setattr(XenonIntradayCorePlanner, "on_bar", _fake_on_bar)

    def _q(sym: str, b_ms: int, bid: float, ask: float) -> HftQuoteBucket5s:
        return HftQuoteBucket5s(
            symbol=sym,
            bucket_start_ms=b_ms,
            last_bid_micros=round(bid * 1_000_000),
            last_ask_micros=round(ask * 1_000_000),
            last_bid_size=1000,
            last_ask_size=1000,
            med_spread_bps=1.0,
            cks_ofi_shares=0.0,
            bucket_start_iso="",
            first_bid_micros=round(bid * 1_000_000),
            first_ask_micros=round(ask * 1_000_000),
        )

    def _t(sym: str, b_ms: int, px: float) -> HftTradeBucket5s:
        micro = round(px * 1_000_000)
        return HftTradeBucket5s(
            symbol=sym,
            bucket_start_ms=b_ms,
            open_micros=micro,
            high_micros=micro,
            low_micros=micro,
            close_micros=micro,
            volume_shares=1_000,
            uptick_shares=500,
            downtick_shares=500,
            bucket_start_iso="",
        )

    end_m1 = open_ms + 2 * 60_000
    end_m45 = open_ms + 46 * 60_000
    end_m51 = open_ms + 52 * 60_000
    q_panels = {
        ("NVDA", date): {
            end_m1 - 5_000: _q("NVDA", end_m1 - 5_000, 99.99, 100.00),
            end_m1: _q("NVDA", end_m1, 99.99, 100.00),
        },
        ("SMH", date): {
            end_m45 - 5_000: _q("SMH", end_m45 - 5_000, 49.99, 50.00),
            end_m45: _q("SMH", end_m45, 49.99, 50.00),
            end_m51: _q("SMH", end_m51, 50.25, 50.26),
        },
    }
    t_panels = {
        ("NVDA", date): {end_m1: _t("NVDA", end_m1, 100.00)},
        ("SMH", date): {end_m45: _t("SMH", end_m45, 50.00)},
    }

    res = replay_joint_1m(
        [session],
        ContenderSpec(
            id="HFT_NO_OPEN",
            description="hft no opening fills",
            rolling_gate="current",
            opening_fill_policy="no_opening_fills",
        ),
        panel_name="SYNTH_HFT",
        scored_dates=frozenset([date]),
        equity_usd=10_000.0,
        meta_list=meta_list,
        q_panels=q_panels,
        t_panels=t_panels,
        hft_latency_ms=5_000,
    )

    assert res.entry_attempts == 2  # 1 suppressed opening + 1 P2 rolling (no double count)
    assert res.entry_fills == 1
    assert res.binding_counts.get("opening_fill_suppressed", 0) == 1
    assert res.incomplete_sessions == ()
    assert len(res.trades) == 1
    assert res.trades[0].sleeve == "P2_ROLLING"
    assert res.trades[0].symbol == "SMH"
    assert res.trades[0].exit_price == 50.25


def test_no_future_leakage_under_no_opening_fills() -> None:
    base_sessions = _make_base_sessions(26, trending_up=True)
    spec = ContenderSpec(
        id="CAUSAL_NO_OPEN",
        description="causal stress",
        rolling_gate="current",
        exit_policy="epl_50_75_50",
        opening_fill_policy="no_opening_fills",
    )
    assert verify_causality_invariance(base_sessions, spec=spec)["passed"] is True

    # Explicit minute-75 scramble on a session with suppressed m=1 opening and m=46 P2 entry.
    def _mutate_early(_s_idx: int, _sym: str, bmap: dict[int, MinuteBar]) -> dict[int, MinuteBar]:
        anchor = bmap[0].open
        nb: dict[int, MinuteBar] = {}
        for m in range(390):
            if m <= 1:
                px = anchor * (1.0 + 0.0004 * (m + 1))
            elif m <= 15:
                px = anchor * 1.0008
            elif m <= 75:
                px = anchor * (1.0008 + 0.0003 * (m - 15))
            else:
                px = anchor * (1.0188 + 0.0001 * (m - 75))
            nb[m] = _bar(px, width=0.0002)
        return nb

    clean_sessions = _replace_last_session(base_sessions, _mutate_early)
    last = clean_sessions[-1]
    pert_bars: dict[str, dict[int, MinuteBar]] = {}
    for sym, bmap in last.bars_by_sym.items():
        nb: dict[int, MinuteBar] = {}
        for m, b in bmap.items():
            if m > 75:
                nb[m] = MinuteBar(
                    open=b.open * 0.6,
                    high=b.high * 0.7,
                    low=b.low * 0.5,
                    close=b.close * 0.6,
                    vwap=b.vwap * 0.6,
                    volume=b.volume * 3.0,
                )
            else:
                nb[m] = b
        pert_bars[sym] = nb
    pert_sessions = [*clean_sessions[:-1], XenonSessionData(last.date, last.total_minutes, pert_bars)]

    scored = frozenset([last.date])
    r_clean = replay_joint_1m(clean_sessions, spec, panel_name="CAUSAL", scored_dates=scored)
    r_pert = replay_joint_1m(pert_sessions, spec, panel_name="CAUSAL", scored_dates=scored)

    assert r_clean.binding_counts.get("opening_fill_suppressed", 0) >= 1
    assert r_clean.binding_counts.get("opening_fill_suppressed") == r_pert.binding_counts.get("opening_fill_suppressed")
    clean_entries = sorted(
        (t.symbol, t.tag, t.side, t.sleeve, t.signal_minute, t.entry_minute, t.entry_price, t.shares)
        for t in r_clean.trades
        if t.entry_minute <= 75
    )
    pert_entries = sorted(
        (t.symbol, t.tag, t.side, t.sleeve, t.signal_minute, t.entry_minute, t.entry_price, t.shares)
        for t in r_pert.trades
        if t.entry_minute <= 75
    )
    assert len(clean_entries) >= 1
    assert clean_entries == pert_entries
    clean_exits = sorted(
        (t.symbol, t.exit_minute, t.exit_price, t.exit_reason) for t in r_clean.trades if t.exit_minute <= 75
    )
    pert_exits = sorted(
        (t.symbol, t.exit_minute, t.exit_price, t.exit_reason) for t in r_pert.trades if t.exit_minute <= 75
    )
    assert clean_exits == pert_exits


def test_contender_json_validation_reporting_and_pinned_defaults(tmp_path: Path) -> None:
    # Default & pinned builtin contenders preserve normal behavior.
    assert ContenderSpec(id="D", description="d").opening_fill_policy == "normal"
    assert all(c.opening_fill_policy == "normal" for c in builtin_contenders())
    assert all(not c.confirm_grace_move for c in builtin_contenders())

    # JSON loader accepts snake_case and camelCase.
    fp_snake = tmp_path / "snake.json"
    fp_snake.write_text(
        json.dumps({"id": "STRESS_SNAKE", "opening_fill_policy": "no_opening_fills", "confirm_grace_move": True}),
        encoding="utf-8",
    )
    loaded_snake = load_contenders(str(fp_snake))
    assert len(loaded_snake) == 1
    assert loaded_snake[0].opening_fill_policy == "no_opening_fills"
    assert loaded_snake[0].confirm_grace_move

    fp_camel = tmp_path / "camel.json"
    fp_camel.write_text(
        json.dumps({"id": "STRESS_CAMEL", "openingFillPolicy": "no_opening_fills", "confirmGraceMove": True}),
        encoding="utf-8",
    )
    loaded_camel = load_contenders(str(fp_camel))
    assert len(loaded_camel) == 1
    assert loaded_camel[0].opening_fill_policy == "no_opening_fills"
    assert loaded_camel[0].confirm_grace_move

    # Strict validation rejects bad values, unknown/conflicting keys, reserved IDs, and duplicates.
    invalid_payloads: list[object] = [
        {"id": "BAD_VAL", "opening_fill_policy": "off"},
        {"id": "BAD_NONE", "opening_fill_policy": None},
        {"id": "BAD_BOOL", "opening_fill_policy": True},
        {"id": "BAD_INT", "opening_fill_policy": 123},
        {"id": "BAD_KEY", "opening_fills": "off"},
        {"id": "CONFLICT", "opening_fill_policy": "normal", "openingFillPolicy": "no_opening_fills"},
        {"id": "B0_V59_LIVE", "opening_fill_policy": "no_opening_fills"},
        {"id": "J10_RETIRE_UNCLAMP_WH", "opening_fill_policy": "no_opening_fills"},
        {"id": "   "},
        {"id": ""},
        {"id": "BAD_SIM", "simultaneous_batch": "false"},
        {"id": "BAD_BP_ZERO", "bp_multiplier": 0},
        {"id": "BAD_BP_BOOL", "bp_multiplier": True},
        {"id": "BAD_GATE", "rolling_gate": "unknown_gate"},
        {"id": "B0_V59_LIVE", "confirm_grace_move": True},
        {"id": "B0_V59_LIVE", "sizing_policy": "rolling_signal_strength"},
        {"id": "CONFLICT", "confirm_grace_move": True, "confirmGraceMove": False},
        {"id": "BAD_GRACE", "confirm_grace_move": "false"},
        [{"id": "DUP"}, {"id": "DUP"}],
        "not-a-mapping",
    ]
    for idx, payload in enumerate(invalid_payloads):
        fp = tmp_path / f"bad_{idx}.json"
        fp.write_text(json.dumps(payload), encoding="utf-8")
        with pytest.raises(ValueError):
            load_contenders(str(fp))

    # Markdown reporting labels stressed contenders unambiguously and documents the schema field.
    def _mk_res(cid: str, policy: str) -> JointReplayResult:
        return JointReplayResult(
            contender_id=cid,
            panel="S",
            dates=("2026-11-16",),
            incomplete_sessions=(),
            daily_gross={"2026-11-16": 10.0},
            daily_fees={"2026-11-16": 0.0},
            daily_turnover={"2026-11-16": 0.0},
            daily_trades={"2026-11-16": 0},
            daily_peak_gross_util={"2026-11-16": 0.0},
            daily_peak_risk_util={"2026-11-16": 0.0},
            daily_peak_bp_util={"2026-11-16": 0.0},
            trades=(),
            binding_counts={},
            entry_attempts=0,
            entry_fills=0,
            unpriced_exits=0,
            opening_fill_policy=policy,  # type: ignore[arg-type]
        )

    normal_r = _mk_res("NORMAL_C", "normal")
    stress_r = _mk_res("STRESS_C", "no_opening_fills")
    report = {
        "schemaVersion": "bayn.joint-v59-replay.v1",
        "generatedAt": "2026-12-29T00:00:00Z",
        "causalityCheck": {"passed": True},
        "panels": {
            "S": {
                "summaries": {
                    "NORMAL_C": summarize_result(normal_r),
                    "STRESS_C": summarize_result(stress_r),
                },
                "interactions": {},
            }
        },
    }
    md = render_joint_markdown(report)
    assert '"opening_fill_policy": "normal | no_opening_fills"' in md
    assert "| `NORMAL_C` |" in md
    assert "| `STRESS_C [no_opening_fills]` |" in md

    # compute_interaction_deltas refuses a non-normal B0_V59_LIVE baseline.
    assert compute_interaction_deltas({"B0_V59_LIVE": _mk_res("B0_V59_LIVE", "no_opening_fills")}) == {}
