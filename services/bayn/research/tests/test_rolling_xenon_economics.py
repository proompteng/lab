"""Synthetic unit, parity, zero-lookahead, and determinism tests for rolling_xenon_economics."""

from __future__ import annotations

import copy
import json
import math
from datetime import date, timedelta
from pathlib import Path
from typing import Any

import pytest

from bayn_research.jev.hft_ofi_microstructure import HftQuoteBucket5s, HftTradeBucket5s
from bayn_research.jev.jev_metalabel_calibration import MinuteBar
from bayn_research.jev.rolling_xenon_economics import (
    ARM_NAMES,
    CURRENT_EQUITY_USD,
    DEC24_SAME_WINDOW_GROSS_LOSS_USD,
    DEFAULT_EQUITY_USD,
    GRACE_MINUTES_V59,
    HFT_ANCHOR_DELAY_MS,
    JOINT_OMISSION_CELLS,
    JOINT_OMISSION_CONTROLS,
    PRODUCTION_VS_MODEL_CONTRAST,
    RollingXenonSessionReturn,
    _run_joint_omission_regime,
    _select_hft_quote,
    _session_open_utc_ms,
    _try_hft_entry,
    calculate_historical_regulatory_fees,
    circular_block_bootstrap_ci,
    compute_dec23_and_jev_breakeven,
    compute_signal_ic,
    deflated_sharpe_ratio,
    estimate_rolling_xenon_edge,
    evaluate_challenger_gates,
    evaluate_joint_omission_survival,
    evaluate_rolling_xenon_cost_shadow,
    is_rolling_xenon_minute,
    max_rolling_xenon_minute_exclusive,
    paired_block_sign_flip_p,
    replay_5m_standalone,
    replay_arm_1m,
    replay_intraday_etf_benchmark,
    summarize_joint_omission_panel,
    summarize_panel,
)
from bayn_research.jev.xenon_unseen_regime import (
    DEFAULT_XENON_V2D_POLICY,
    XENON_CANDIDATE_SYMBOLS,
    XENON_SYMBOL_META,
    XenonIntradayCorePlanner,
    XenonSessionData,
    XenonSessionStartInput,
)


def _make_synthetic_sessions(n_days: int = 30, total_minutes: int = 390) -> list[XenonSessionData]:
    """Build deterministic trending/reversing synthetic RTH sessions (zero vault reads)."""
    sessions: list[XenonSessionData] = []
    cur = date(2026, 1, 5)
    made = 0
    while made < n_days:
        if cur.weekday() >= 5:
            cur += timedelta(days=1)
            continue
        ds = cur.isoformat()
        bars_by_sym: dict[str, dict[int, MinuteBar]] = {}
        drift = 0.00018 if (made % 3 != 0) else -0.00022
        for si, sym in enumerate(XENON_CANDIDATE_SYMBOLS):
            base = 100.0 + si * 10.0
            bmap: dict[int, MinuteBar] = {}
            for m in range(total_minutes):
                wave = 0.002 * math.sin((m + si) / 17.0)
                px = base * (1.0 + drift * m + wave)
                px_next = base * (1.0 + drift * (m + 0.5) + wave)
                hi = max(px, px_next) * 1.0006
                lo = min(px, px_next) * 0.9994
                bmap[m] = MinuteBar(open=px, high=hi, low=lo, close=px_next, volume=50_000.0, vwap=0.5 * (px + px_next))
            bars_by_sym[sym] = bmap
        sessions.append(XenonSessionData(date=ds, total_minutes=total_minutes, bars_by_sym=bars_by_sym))
        made += 1
        cur += timedelta(days=1)
    return sessions


def test_rolling_window_schedule_parity() -> None:
    assert max_rolling_xenon_minute_exclusive(None) == 329
    assert max_rolling_xenon_minute_exclusive(390) == 329
    assert max_rolling_xenon_minute_exclusive(210) == 175
    full_windows = [m for m in range(390) if is_rolling_xenon_minute(m, 390)]
    assert len(full_windows) == 19
    assert full_windows[0] == 45
    assert full_windows[-1] == 315
    assert 330 not in full_windows
    early_windows = [m for m in range(210) if is_rolling_xenon_minute(m, 210)]
    assert early_windows[-1] == 165
    assert 180 not in early_windows


def test_rank_semis_nvda_dominance_boundary() -> None:
    planner = XenonIntradayCorePlanner(DEFAULT_XENON_V2D_POLICY)
    sym_names = [m.symbol for m in XENON_SYMBOL_META]
    planner.on_session_start(
        XenonSessionStartInput(
            date="2026-09-01",
            equity_usd=DEFAULT_EQUITY_USD,
            total_minutes=390,
            flatten_before_close_minutes=5,
            symbols=XENON_SYMBOL_META,
            has_prev_day=False,
            prev_day=None,
        )
    )
    cm = [100.0] * len(sym_names)
    val_m = [True] * len(sym_names)
    nvda_i = sym_names.index("NVDA")
    smh_i = sym_names.index("SMH")
    # Static ratio: (45000 / 0.85) / (35000 / 1.25) = 1.890756...
    ratio = (45_000.0 / 0.85) / (35_000.0 / 1.25)
    assert math.isclose(ratio, 1.890756, rel_tol=1e-5)

    atr_nvda_wins = [200.0] * len(sym_names)
    atr_nvda_wins[smh_i] = 200.0
    atr_nvda_wins[nvda_i] = 200.0 * (ratio - 0.02)
    assert planner._rank_semis(cm, val_m, atr_nvda_wins)[0][1] == "NVDA"

    atr_smh_wins = [200.0] * len(sym_names)
    atr_smh_wins[smh_i] = 200.0
    atr_smh_wins[nvda_i] = 200.0 * (ratio + 0.02)
    # INTC and SMH share identical static constants (1.25, 35_000.0); INTC wins on index tiebreak.
    assert planner._rank_semis(cm, val_m, atr_smh_wins)[0][1] == "INTC"


def test_cost_shadow_parity_with_ts() -> None:
    costs = {
        "gross_edge_bps": 14.0,
        "uncertainty_bps": 2.0,
        "spread_bps": 3.0,
        "delay_cost_bps": 1.0,
        "fee_bps": 2.0,
        "slippage_bps": 6.0,
    }
    assert evaluate_rolling_xenon_cost_shadow(**costs) == {
        "status": "REJECT",
        "hurdleBps": 14.0,
        "netEdgeBps": 0.0,
        "missing": [],
    }
    assert evaluate_rolling_xenon_cost_shadow(**{**costs, "gross_edge_bps": 15.0})["status"] == "ADMIT"
    for bad in (None, -1.0, float("nan"), float("inf")):
        res = evaluate_rolling_xenon_cost_shadow(**{**costs, "gross_edge_bps": 100.0, "fee_bps": bad})
        assert res["status"] == "INSUFFICIENT_EVIDENCE"
        assert res["missing"] == ["feeBps"]

    history = [RollingXenonSessionReturn(f"2026-10-{i + 1:02d}", float(i), 1.0) for i in range(21)]
    est19 = estimate_rolling_xenon_edge(history, "2026-10-20")
    assert est19 == {"sampleSize": 19, "grossEdgeBps": None, "uncertaintyBps": None, "feeBps": None}
    est20 = estimate_rolling_xenon_edge(history, "2026-10-21")
    assert est20["sampleSize"] == 20
    assert math.isclose(float(est20["grossEdgeBps"]), 9.5, abs_tol=1e-9)
    assert math.isclose(float(est20["feeBps"]), 1.0, abs_tol=1e-9)
    assert math.isclose(float(est20["uncertaintyBps"]), 1.96 * math.sqrt(35.0 / 20.0), rel_tol=1e-9)
    with pytest.raises(ValueError, match="duplicate"):
        estimate_rolling_xenon_edge([*history, history[0]], "2026-10-21")


def test_zero_lookahead_future_bar_mutation_all_arms() -> None:
    base = _make_synthetic_sessions(n_days=26)
    mut_day = 24
    cut_minute = 180
    mutated = copy.deepcopy(base)
    # Wildly distort every bar after cut_minute on mut_day AND all future sessions.
    for d_idx in range(mut_day, len(mutated)):
        sess = mutated[d_idx]
        new_syms: dict[str, dict[int, MinuteBar]] = {}
        for sym, bmap in sess.bars_by_sym.items():
            nb: dict[int, MinuteBar] = {}
            for m, bar in bmap.items():
                if d_idx > mut_day or m > cut_minute:
                    nb[m] = MinuteBar(
                        open=bar.open * 3.0,
                        high=bar.high * 3.5,
                        low=bar.low * 0.4,
                        close=bar.close * 2.5,
                        volume=bar.volume * 10.0,
                        vwap=bar.vwap * 2.5,
                    )
                else:
                    nb[m] = bar
            new_syms[sym] = nb
        mutated[d_idx] = XenonSessionData(date=sess.date, total_minutes=sess.total_minutes, bars_by_sym=new_syms)

    cut_date = base[mut_day].date
    for arm in ARM_NAMES:
        r_base = replay_arm_1m(base, arm)
        r_mut = replay_arm_1m(mutated, arm)
        e_base = [
            (t.session_date, t.symbol, t.side, t.signal_minute, t.entry_minute, t.shares, t.entry_price)
            for t in r_base.trades
            if t.session_date < cut_date or (t.session_date == cut_date and t.signal_minute < cut_minute)
        ]
        e_mut = [
            (t.session_date, t.symbol, t.side, t.signal_minute, t.entry_minute, t.shares, t.entry_price)
            for t in r_mut.trades
            if t.session_date < cut_date or (t.session_date == cut_date and t.signal_minute < cut_minute)
        ]
        assert e_base == e_mut, f"Lookahead detected in arm {arm}"


def test_hft_5s_entry_quote_crossing_and_guards() -> None:
    ds = "2026-12-01"
    open_ms = _session_open_utc_ms(ds)
    sig_m = 45
    dec_ms = open_ms + (sig_m + 1) * 60_000
    # Latest COMPLETED 5s buckets (bucket_start_ms + 5_000 <= target_ms)
    anchor_b = (((dec_ms + 2_000) - 5_000) // 5_000) * 5_000
    exec_b = (((dec_ms + 20_000) - 5_000) // 5_000) * 5_000

    def _mk_q(b_ms: int, bid: float, ask: float, bsz: int = 200, asz: int = 50) -> HftQuoteBucket5s:
        return HftQuoteBucket5s(
            symbol="NVDA",
            bucket_start_ms=b_ms,
            last_bid_micros=round(bid * 1_000_000),
            last_ask_micros=round(ask * 1_000_000),
            last_bid_size=bsz,
            last_ask_size=asz,
            med_spread_bps=2.0,
            cks_ofi_shares=0,
            bucket_start_iso="",
            first_bid_micros=round(bid * 1_000_000),
            first_ask_micros=round(ask * 1_000_000),
        )

    tp = {
        ("NVDA", ds): {
            exec_b: HftTradeBucket5s(
                symbol="NVDA",
                bucket_start_ms=exec_b,
                open_micros=100_000_000,
                high_micros=100_050_000,
                low_micros=99_950_000,
                close_micros=100_020_000,
                volume_shares=10_000,
                uptick_shares=5_000,
                downtick_shares=5_000,
                bucket_start_iso="",
            )
        }
    }

    # 0. In-progress 5s bucket (bucket_start_ms + 5_000 > target_ms) must NOT be returned.
    in_progress_ms = ((dec_ms + 2_000) // 5_000) * 5_000
    assert in_progress_ms + 5_000 > dec_ms + 2_000
    assert _select_hft_quote({in_progress_ms: _mk_q(in_progress_ms, 100.0, 100.02)}, dec_ms + 2_000) is None

    # 1. Valid LONG fill capped by displayed ask depth (50 shares).
    qp_ok = {("NVDA", ds): {anchor_b: _mk_q(anchor_b, 100.00, 100.02), exec_b: _mk_q(exec_b, 100.03, 100.05, asz=50)}}
    res_ok = _try_hft_entry(
        sym="NVDA",
        side="LONG",
        sig_minute=sig_m,
        signal_close=100.00,
        prior_1m_vol=50_000.0,
        notional_usd=36_000.0,
        sess_date=ds,
        open_ms=open_ms,
        q_panels=qp_ok,
        t_panels=tp,
        enforce_short_gate=True,
    )
    assert isinstance(res_ok, tuple)
    assert res_ok[0] == 50
    assert math.isclose(res_ok[1], 100.05, abs_tol=1e-6)
    assert math.isclose(float(res_ok[3]), 5.0, abs_tol=1e-4)

    # 2. Wide spread (>5bp) rejected.
    qp_wide = {("NVDA", ds): {anchor_b: _mk_q(anchor_b, 100.00, 100.10), exec_b: _mk_q(exec_b, 100.00, 100.05)}}
    assert (
        _try_hft_entry(
            sym="NVDA",
            side="LONG",
            sig_minute=sig_m,
            signal_close=100.00,
            prior_1m_vol=50_000.0,
            notional_usd=36_000.0,
            sess_date=ds,
            open_ms=open_ms,
            q_panels=qp_wide,
            t_panels=tp,
            enforce_short_gate=True,
        )
        == "hft-wide-spread"
    )

    # 3. Missed 10bp entry limit collar rejected.
    qp_miss = {("NVDA", ds): {anchor_b: _mk_q(anchor_b, 100.00, 100.02), exec_b: _mk_q(exec_b, 100.20, 100.25)}}
    assert (
        _try_hft_entry(
            sym="NVDA",
            side="LONG",
            sig_minute=sig_m,
            signal_close=100.00,
            prior_1m_vol=50_000.0,
            notional_usd=36_000.0,
            sess_date=ds,
            open_ms=open_ms,
            q_panels=qp_miss,
            t_panels=tp,
            enforce_short_gate=True,
        )
        == "hft-missed-limit"
    )

    # 4. Short liquidity gate v2 rejects trade-to-bar-close drift > 25 bps.
    tp_drift = {
        ("NVDA", ds): {
            exec_b: HftTradeBucket5s(
                symbol="NVDA",
                bucket_start_ms=exec_b,
                open_micros=100_000_000,
                high_micros=100_500_000,
                low_micros=99_950_000,
                close_micros=100_400_000,  # 40 bp drift vs 100.00 bar close
                volume_shares=10_000,
                uptick_shares=5_000,
                downtick_shares=5_000,
                bucket_start_iso="",
            )
        }
    }
    qp_sh = {("NVDA", ds): {anchor_b: _mk_q(anchor_b, 100.00, 100.02), exec_b: _mk_q(exec_b, 100.00, 100.02, bsz=500)}}
    res_sh = _try_hft_entry(
        sym="NVDA",
        side="SHORT",
        sig_minute=sig_m,
        signal_close=100.00,
        prior_1m_vol=50_000.0,
        notional_usd=36_000.0,
        sess_date=ds,
        open_ms=open_ms,
        q_panels=qp_sh,
        t_panels=tp_drift,
        enforce_short_gate=True,
    )
    assert res_sh == "hft-short-gate:TRADE_TO_BAR_CLOSE_DRIFT_EXCEEDS_CAP"

    # 5. Missing recent completed trade bucket for SHORT entry rejects explicitly (no fabricated trade).
    res_missing_t = _try_hft_entry(
        sym="NVDA",
        side="SHORT",
        sig_minute=sig_m,
        signal_close=100.00,
        prior_1m_vol=50_000.0,
        notional_usd=36_000.0,
        sess_date=ds,
        open_ms=open_ms,
        q_panels=qp_sh,
        t_panels={},
        enforce_short_gate=True,
    )
    assert res_missing_t == "hft-short-gate:MISSING_RECENT_TRADE"


def test_dec23_power_and_jev_breakeven_math() -> None:
    res = compute_dec23_and_jev_breakeven([0.0, 100.0, -100.0, 50.0, -50.0], gross_bps=0.0, round_trip_cost_bps=6.0)
    assert res["observedDec23Usd"] == 395.10
    assert math.isclose(res["jevVetoBreakEven"]["veto_10pct"]["requiredRejectedMeanGrossBps"], -54.0, abs_tol=1e-9)
    assert math.isclose(res["jevVetoBreakEven"]["veto_20pct"]["requiredRejectedMeanGrossBps"], -24.0, abs_tol=1e-9)
    assert math.isclose(res["jevVetoBreakEven"]["veto_30pct"]["requiredRejectedMeanGrossBps"], -14.0, abs_tol=1e-9)

    ci = circular_block_bootstrap_ci([10.0, 20.0, 15.0, 25.0, 30.0] * 10)
    assert ci["ci95Low"] > 0.0
    p = paired_block_sign_flip_p([10.0, 20.0, 15.0, 25.0, 30.0] * 10)
    assert 0.0 <= p <= 0.01
    dsr = deflated_sharpe_ratio([10.0, 12.0, 9.0, 11.0, 13.0] * 20, n_trials=7)
    assert dsr > 0.99


def test_hft_5s_rejection_still_evaluates_next_rolling_minute() -> None:
    """When m=45 is rejected for wide spread, m=60 must still be evaluated against its real quote."""
    sessions = _make_synthetic_sessions(n_days=1)
    sess = sessions[0]
    ds = sess.date
    open_ms = _session_open_utc_ms(ds)

    q_panels: dict[tuple[str, str], dict[int, HftQuoteBucket5s]] = {}
    t_panels: dict[tuple[str, str], dict[int, HftTradeBucket5s]] = {}

    def _put_q(sym: str, sig_m: int, bid: float, ask: float, bsz: int = 500, asz: int = 500) -> None:
        dec_ms = open_ms + (sig_m + 1) * 60_000
        for off in (2_000, 20_000):
            # Completed 5s bucket (bucket_start_ms + 5_000 <= target_ms)
            b_ms = (((dec_ms + off) - 5_000) // 5_000) * 5_000
            q_panels.setdefault((sym, ds), {})[b_ms] = HftQuoteBucket5s(
                symbol=sym,
                bucket_start_ms=b_ms,
                last_bid_micros=round(bid * 1_000_000),
                last_ask_micros=round(ask * 1_000_000),
                last_bid_size=bsz,
                last_ask_size=asz,
                med_spread_bps=((ask - bid) / (0.5 * (bid + ask))) * 10_000.0,
                cks_ofi_shares=0,
                bucket_start_iso="",
                first_bid_micros=round(bid * 1_000_000),
                first_ask_micros=round(ask * 1_000_000),
            )
            t_panels.setdefault((sym, ds), {})[b_ms] = HftTradeBucket5s(
                symbol=sym,
                bucket_start_ms=b_ms,
                open_micros=round(bid * 1_000_000),
                high_micros=round(ask * 1_000_000),
                low_micros=round(bid * 1_000_000),
                close_micros=round(0.5 * (bid + ask) * 1_000_000),
                volume_shares=10_000,
                uptick_shares=5_000,
                downtick_shares=5_000,
                bucket_start_iso="",
            )

    for sym in XENON_CANDIDATE_SYMBOLS:
        c45 = sess.bars_by_sym[sym][45].close
        # Wide 20bp spread at m=45 -> must reject.
        _put_q(sym, 45, c45 * 0.9990, c45 * 1.0010)
        # Tight 2bp spread at every minute from m=60 onward so entries and exits have completed 5s quotes.
        for sm in range(60, 389):
            cm = sess.bars_by_sym[sym][sm].close
            _put_q(sym, sm, cm * 0.9999, cm * 1.0001)

    out = replay_arm_1m(sessions, "A2_ROLLING_CURRENT", include_opening=False, q_panels=q_panels, t_panels=t_panels)
    assert out.rejections.get("hft-wide-spread", 0) >= 1
    assert out.rejections.get("hft-missing-anchor-quote", 0) == 0
    assert out.hft_unpriced_exits == 0
    assert out.incomplete_sessions == ()
    assert any(t.signal_minute == 60 for t in out.trades)


def test_post_stop_cooldown_and_preserved_stop_price() -> None:
    """Stop exits trigger session-long same-side cooldown and planner stop_price is preserved."""
    sessions = _make_synthetic_sessions(n_days=1)
    sess = sessions[0]
    qbars = sess.bars_by_sym["QQQ"]
    # Detect direction at m=45 so the synthetic gap and stop shock match the actual signal side.
    side = 1 if qbars[45].close > qbars[15].close else -1
    side_str = "LONG" if side == 1 else "SHORT"
    new_syms: dict[str, dict[int, MinuteBar]] = {}
    for sym, bmap in sess.bars_by_sym.items():
        nb: dict[int, MinuteBar] = {}
        c45 = bmap[45].close
        for m, bar in bmap.items():
            if m == 46:
                # Gap fill +1% in trade direction: planner stop must remain anchored to c45, NOT ent_px.
                gap = c45 * (1.0 + side * 0.01)
                nb[m] = MinuteBar(
                    open=gap,
                    high=gap * 1.001,
                    low=gap * 0.999,
                    close=gap,
                    volume=50_000.0,
                    vwap=gap,
                )
            elif m == 47:
                # Open between entry and preserved stop (1-side*1%), wick past stop (1-side*2%).
                op = c45 * (1.0 - side * 0.010)
                ext = c45 * (1.0 - side * 0.020)
                nb[m] = MinuteBar(
                    open=op,
                    high=max(op, ext),
                    low=min(op, ext),
                    close=op,
                    volume=50_000.0,
                    vwap=op,
                )
            else:
                nb[m] = bar
        new_syms[sym] = nb
    mod = [XenonSessionData(date=sess.date, total_minutes=sess.total_minutes, bars_by_sym=new_syms)]
    out = replay_arm_1m(mod, "A2_ROLLING_CURRENT", include_opening=False)
    stopped = [t for t in out.trades if t.exit_reason == "STOP" and t.signal_minute == 45]
    assert len(stopped) >= 1
    for t in stopped:
        c45 = sess.bars_by_sym[t.symbol][45].close
        expected_stop = round(c45 * (1.0 - side * 0.015), 4)
        assert math.isclose(t.exit_price, expected_stop, abs_tol=1e-2)
        assert t.side == side_str
    # Ensure no symbol re-entered the exact same side after stopping out.
    stopped_keys: set[tuple[str, str]] = set()
    for t in sorted(out.trades, key=lambda x: (x.entry_minute, x.symbol)):
        assert (t.symbol, t.side) not in stopped_keys
        if t.exit_reason == "STOP":
            stopped_keys.add((t.symbol, t.side))
    assert out.rejections.get("post-stop-cooldown", 0) >= 1

    # Filling across planner stop (5% adverse gap) must reject with invalid-bracket.
    bad_syms: dict[str, dict[int, MinuteBar]] = {}
    for sym, bmap in sess.bars_by_sym.items():
        nb = dict(bmap)
        c45 = bmap[45].close
        px_bad = c45 * (1.0 - side * 0.05)
        nb[46] = MinuteBar(
            open=px_bad,
            high=px_bad * 1.005,
            low=px_bad * 0.995,
            close=px_bad,
            volume=50_000.0,
            vwap=px_bad,
        )
        bad_syms[sym] = nb
    bad_out = replay_arm_1m(
        [XenonSessionData(date=sess.date, total_minutes=sess.total_minutes, bars_by_sym=bad_syms)],
        "A2_ROLLING_CURRENT",
        include_opening=False,
    )
    assert bad_out.rejections.get("invalid-bracket", 0) >= 1


def test_incomplete_session_unclosed_position_and_gate_fail_closed() -> None:
    """Missing exit bars leave open_pos non-empty, mark session incomplete, and fail challenger gate."""
    sessions = _make_synthetic_sessions(n_days=2)
    sess = sessions[0]
    truncated_syms = {sym: {m: b for m, b in bmap.items() if m <= 50} for sym, bmap in sess.bars_by_sym.items()}
    trunc = [XenonSessionData(date=sess.date, total_minutes=sess.total_minutes, bars_by_sym=truncated_syms)]
    out = replay_arm_1m(trunc, "A2_ROLLING_CURRENT", include_opening=False)
    assert out.incomplete_sessions == (sess.date,)
    assert out.rejections.get("unclosed-position-at-session-end", 0) >= 1
    assert out.p2_session_returns == {}

    # Fail-closed gate check when any panel has incompleteSessionsCount > 0.
    fake_arm_ok = {
        "incompleteSessionsCount": 0,
        "costSurface": {
            "0bp": {"netUsd": 100.0},
            "3bp": {"netUsd": 100.0, "exTop5Usd": 50.0},
            "5bp": {"netUsd": 100.0},
        },
        "incrementalVsA0At3bp": {"totalUsd": 10.0, "ci95LowUsd": 1.0, "pairedBlockSignFlipP": 0.01},
        "dsrAt3bp": 0.99,
    }
    fake_arm_bad = {**fake_arm_ok, "incompleteSessionsCount": 1}
    fake_metrics = {
        "panels": {
            "DEV_SIP_1M_2024_2025": {"arms": {"A0_RETIRE_OFF": fake_arm_ok, "A5_NOISE_AREA_QQQ_K15": fake_arm_ok}},
            "CHRON_TEST_SIP_1M_2026": {"arms": {"A0_RETIRE_OFF": fake_arm_ok, "A5_NOISE_AREA_QQQ_K15": fake_arm_bad}},
            "CHRON_TEST_IEX_1M_2026": {"arms": {"A0_RETIRE_OFF": fake_arm_ok, "A5_NOISE_AREA_QQQ_K15": fake_arm_ok}},
            "CHRON_TEST_HFT_5S_2026": {"arms": {"A0_RETIRE_OFF": fake_arm_ok, "A5_NOISE_AREA_QQQ_K15": fake_arm_ok}},
        }
    }
    verdict, gates = evaluate_challenger_gates(fake_metrics)
    assert gates["zero_incomplete_sessions"] is False
    assert verdict == "NO_PROMOTION"
    assert not any(k.startswith("oos_") for k in gates)
    assert set(PRODUCTION_VS_MODEL_CONTRAST.keys()) == {
        "allocationAndCadence",
        "turnover",
        "jevAdmission",
        "fillsAndPricing",
        "attributionScope",
    }


def test_single_order_per_decision_and_session_clustered_ic() -> None:
    sessions = _make_synthetic_sessions(n_days=28)
    multi = replay_arm_1m(sessions, "A2_ROLLING_CURRENT", include_opening=False, single_order_per_decision=False)
    single = replay_arm_1m(sessions, "A2_ROLLING_CURRENT", include_opening=False, single_order_per_decision=True)
    # Multi-leg opens >1 leg per decision window; single-order admits at most 1.
    per_decision_single: dict[tuple[str, int], int] = {}
    for t in single.trades:
        k = (t.session_date, t.signal_minute)
        per_decision_single[k] = per_decision_single.get(k, 0) + 1
    assert per_decision_single
    assert max(per_decision_single.values()) == 1
    assert len(multi.trades) > len(single.trades)

    ic_rows = compute_signal_ic(sessions)
    assert ic_rows
    for row in ic_rows:
        assert "nSessions" in row
        assert "sessionClusteredTStat" in row
        assert row["nSessions"] <= row["n"]
        assert row["tStat"] == row["sessionClusteredTStat"]


def test_historical_fees_and_5m_fixed_early_close_guard() -> None:
    # Pre-2024 historical schedules have zero CAT charge.
    f_2016 = calculate_historical_regulatory_fees(1_000, 100_000.0, 100_000.0, 1, "2016-01-10")
    assert math.isclose(f_2016, 100_000.0 * (0.184 / 10_000.0) + 1_000 * 0.000119, rel_tol=1e-9)
    f_2022 = calculate_historical_regulatory_fees(1_000, 100_000.0, 100_000.0, 1, "2022-06-01")
    assert math.isclose(f_2022, 100_000.0 * (0.229 / 10_000.0) + 1_000 * 0.000130, rel_tol=1e-9)
    f_2023 = calculate_historical_regulatory_fees(1_000, 100_000.0, 100_000.0, 1, "2023-03-01")
    assert math.isclose(f_2023, 100_000.0 * (0.080 / 10_000.0) + 1_000 * 0.000145, rel_tol=1e-9)
    with pytest.raises(ValueError, match="Unsupported historical fee date"):
        calculate_historical_regulatory_fees(100, 10_000.0, 10_000.0, 1, "2015-12-31")

    # Early-close 210m session must be skipped by fixed 5m variant (flatten_m=205, 180 >= 205-30=175).
    early = _make_synthetic_sessions(n_days=2, total_minutes=210)
    res_fixed = replay_5m_standalone(early, variant="fixed")
    assert res_fixed["trades"] == 0
    assert res_fixed["incompleteSessionsCount"] == 0


def test_a3_transitions_out_of_insufficient_evidence_after_20_sessions() -> None:
    """A3 must use counterfactual prior A2 returns so it transitions out of INSUFFICIENT_EVIDENCE."""
    sessions = _make_synthetic_sessions(n_days=26)
    a2 = replay_arm_1m(sessions, "A2_ROLLING_CURRENT")
    assert a2.p2_session_returns is not None
    assert len(a2.p2_session_returns) >= 21
    a3 = replay_arm_1m(sessions, "A3_ROLLING_COST_GATED", counterfactual_p2_returns=a2.p2_session_returns)
    assert a3.cost_gate_counts.get("INSUFFICIENT_EVIDENCE", 0) == 20
    assert a3.cost_gate_counts.get("REJECT", 0) + a3.cost_gate_counts.get("ADMIT", 0) == 6


def test_synthetic_panel_determinism_and_schema(tmp_path: Path) -> None:
    sessions = _make_synthetic_sessions(n_days=28)
    p1 = summarize_panel("SYNTH_TEST", sessions, run_loso=True)
    p2 = summarize_panel("SYNTH_TEST", sessions, run_loso=True)
    assert json.dumps(p1, sort_keys=True) == json.dumps(p2, sort_keys=True)
    assert set(p1["arms"].keys()) == set(ARM_NAMES)
    assert set(p1["singleOrderPerDecisionComparison"].keys()) == {
        "A0_RETIRE_OFF",
        "A2_ROLLING_CURRENT",
        "A5_NOISE_AREA_QQQ_K15",
    }
    assert "dec23AndJevBreakEven" in p1
    assert "rollingDecomposition" in p1
    assert "signalIc" in p1
    assert set(p1["losoExcludingSymbol"].keys()) == {"NVDA", "SMH", "INTC", "AVGO", "QQQ"}


def _make_slot_reuse_session() -> list[XenonSessionData]:
    """Synthetic session where F3_W1A stops out before m=45 so W1B blocks Rolling slot reuse."""
    ds = "2026-03-02"
    bars_by_sym: dict[str, dict[int, MinuteBar]] = {}
    for si, sym in enumerate(XENON_CANDIDATE_SYMBOLS):
        base = 100.0 + si * 5.0
        bmap: dict[int, MinuteBar] = {}
        for m in range(390):
            # Force strong cross-sectional dispersion through m=14 so F3_W1A fills cleanly without a m=2 cliff.
            if m <= 14:
                px = base * (1.0 + (0.015 if si % 2 == 0 else -0.015))
                hi = px * 1.001
                lo = px * 0.999
                bmap[m] = MinuteBar(open=px, high=hi, low=lo, close=px, volume=50_000.0, vwap=px)
            elif m == 15:
                # Sharp drop stops out LONG F3_W1A (300bp stop) and leaves QQQ moving cleanly through m=45.
                px = base * 0.95
                bmap[m] = MinuteBar(open=base, high=base * 1.001, low=px * 0.995, close=px, volume=80_000.0, vwap=px)
            elif 16 <= m <= 45:
                # Steady upward drift after m=15 so QQQ 30m return (m=45 vs m=15) >> 3bp.
                px = base * (0.95 + 0.0012 * (m - 15))
                bmap[m] = MinuteBar(open=px, high=px * 1.001, low=px * 0.999, close=px, volume=50_000.0, vwap=px)
            else:
                # Mild drift after m=45 so W1B and Rolling stay active until their scheduled exits.
                px = base * (0.986 + 0.00005 * (m - 45))
                bmap[m] = MinuteBar(open=px, high=px * 1.0005, low=px * 0.9995, close=px, volume=50_000.0, vwap=px)
        bars_by_sym[sym] = bmap
    return [XenonSessionData(date=ds, total_minutes=390, bars_by_sym=bars_by_sym)]


def test_joint_omission_2x2_chronological_slot_reuse_and_non_additivity() -> None:
    sessions = _make_slot_reuse_session()
    reg = _run_joint_omission_regime(
        sessions,
        regime_name="single_delay_0m",
        scored_dates=None,
        equity_usd=CURRENT_EQUITY_USD,
        single_order_per_decision=True,
        entry_delay_minutes=0,
        meta_list=XENON_SYMBOL_META,
        q_panels=None,
        t_panels=None,
        hft_latency_ms=20_000,
    )
    cells = reg["cells"]
    assert set(cells.keys()) == set(JOINT_OMISSION_CELLS)
    assert set(reg["controls"].keys()) == set(JOINT_OMISSION_CONTROLS)

    # J00 keeps W1B and Rolling: W1B fires at m=29 and blocks Rolling at m=45.
    assert cells["J00_KEEP_ROLLING_KEEP_W1B"]["w1bEntries"] == 1
    assert cells["J00_KEEP_ROLLING_KEEP_W1B"]["earlyRollingEntries"] == 0

    # J01 omits W1B: slot is free after F3_W1A stops out at m=15, so Rolling enters early at m=45!
    assert cells["J01_KEEP_ROLLING_OMIT_W1B"]["w1bEntries"] == 0
    assert cells["J01_KEEP_ROLLING_OMIT_W1B"]["earlyRollingEntries"] >= 1
    assert reg["slotReuseDiagnostics"]["extraEarlyRollingTradesOnW1bOmission"] >= 1
    assert reg["slotReuseDiagnostics"]["extraEarlyRollingSessionsOnW1bOmission"] == 1

    # J10 keeps W1B only; J11 omits both Rolling and W1B.
    assert cells["J10_OMIT_ROLLING_KEEP_W1B"]["w1bEntries"] == 1
    assert cells["J10_OMIT_ROLLING_KEEP_W1B"]["earlyRollingEntries"] == 0
    assert cells["J11_OMIT_ROLLING_OMIT_W1B"]["w1bEntries"] == 0
    assert cells["J11_OMIT_ROLLING_OMIT_W1B"]["earlyRollingEntries"] == 0

    # Exact paired accounting identity: joint == sum_of_separate + interaction (and interaction != 0 due to slot reuse).
    pc3 = reg["pairedContrasts"]["3bp"]
    omit_r = pc3["omitRollingOnly"]["totalUsd"]
    omit_w = pc3["omitW1bOnly"]["totalUsd"]
    joint = pc3["jointOmission"]["totalUsd"]
    sum_sep = pc3["sumOfSeparateOmissions"]["totalUsd"]
    inter = pc3["interaction"]["totalUsd"]
    assert math.isclose(sum_sep, omit_r + omit_w, abs_tol=0.02)
    assert math.isclose(joint, sum_sep + inter, abs_tol=0.02)
    assert abs(inter) > 1.0

    # Strict one-admitted-order-per-decision invariant across all 4 cells.
    for arm, inc_w1b in (
        ("A2_ROLLING_CURRENT", True),
        ("A2_ROLLING_CURRENT", False),
        ("A0_RETIRE_OFF", True),
        ("A0_RETIRE_OFF", False),
    ):
        out = replay_arm_1m(
            sessions,
            arm,
            include_opening=True,
            include_w1b=inc_w1b,
            single_order_per_decision=True,
            equity_usd=CURRENT_EQUITY_USD,
        )
        counts: dict[tuple[str, int], int] = {}
        for t in out.trades:
            k = (t.session_date, t.signal_minute)
            counts[k] = counts.get(k, 0) + 1
        assert all(v <= 1 for v in counts.values())


def test_late_execution_delay_preserves_exit_clock_and_zero_lookahead() -> None:
    sessions = _make_synthetic_sessions(n_days=26)

    # Invalid negative delay / sub-anchor HFT latency must fail loudly.
    with pytest.raises(ValueError, match="entry_delay_minutes"):
        replay_arm_1m(sessions[:1], "A0_RETIRE_OFF", entry_delay_minutes=-1)
    with pytest.raises(ValueError, match="hft_latency_ms"):
        replay_arm_1m(sessions[:1], "A0_RETIRE_OFF", hft_latency_ms=HFT_ANCHOR_DELAY_MS - 1)

    d0 = replay_arm_1m(
        sessions,
        "A2_ROLLING_CURRENT",
        include_opening=True,
        include_w1b=True,
        single_order_per_decision=True,
        entry_delay_minutes=0,
        equity_usd=CURRENT_EQUITY_USD,
    )
    for delay_m in (1, 2):
        dm = replay_arm_1m(
            sessions,
            "A2_ROLLING_CURRENT",
            include_opening=True,
            include_w1b=True,
            single_order_per_decision=True,
            entry_delay_minutes=delay_m,
            equity_usd=CURRENT_EQUITY_USD,
        )
        assert dm.trades
        for t in dm.trades:
            assert t.entry_minute == t.signal_minute + 1 + delay_m
            # Planned exit clock never shifts later than the un-delayed clock.
            assert t.exit_minute <= (329 if t.sleeve == "P2_ROLLING" else 385)
        d0_by_key = {(t.session_date, t.symbol, t.signal_minute): t for t in d0.trades if t.exit_reason == "TIME"}
        for t in dm.trades:
            if t.exit_reason == "TIME" and (t.session_date, t.symbol, t.signal_minute) in d0_by_key:
                assert t.exit_minute == d0_by_key[(t.session_date, t.symbol, t.signal_minute)].exit_minute

    # Delay pushing entry past scheduled exit must reject with delayed-past-exit (no silent shift/fill).
    late_rej = replay_arm_1m(
        sessions[:2],
        "A2_ROLLING_CURRENT",
        include_opening=True,
        include_w1b=True,
        entry_delay_minutes=400,
        equity_usd=CURRENT_EQUITY_USD,
    )
    assert late_rej.trades == ()
    assert late_rej.rejections.get("delayed-past-exit", 0) >= 1

    # Zero-lookahead under wild future bar mutation across all 4 cells at delay=0 and delay=1.
    mut_day = 24
    cut_minute = 180
    cut_date = sessions[mut_day].date
    mutated = copy.deepcopy(sessions)
    for d_idx in range(mut_day, len(mutated)):
        sess = mutated[d_idx]
        new_syms: dict[str, dict[int, MinuteBar]] = {}
        for sym, bmap in sess.bars_by_sym.items():
            nb: dict[int, MinuteBar] = {}
            for m, bar in bmap.items():
                if d_idx > mut_day or m > cut_minute:
                    nb[m] = MinuteBar(
                        open=bar.open * 3.0,
                        high=bar.high * 3.5,
                        low=bar.low * 0.4,
                        close=bar.close * 2.5,
                        volume=bar.volume * 10.0,
                        vwap=bar.vwap * 2.5,
                    )
                else:
                    nb[m] = bar
            new_syms[sym] = nb
        mutated[d_idx] = XenonSessionData(date=sess.date, total_minutes=sess.total_minutes, bars_by_sym=new_syms)

    for arm in ("A2_ROLLING_CURRENT", "A0_RETIRE_OFF"):
        for inc_w1b in (True, False):
            for delay_m in (0, 1):
                for g_min in (0, GRACE_MINUTES_V59):
                    rb = replay_arm_1m(
                        sessions,
                        arm,
                        include_opening=True,
                        include_w1b=inc_w1b,
                        single_order_per_decision=True,
                        grace_minutes=g_min,
                        entry_delay_minutes=delay_m,
                        equity_usd=CURRENT_EQUITY_USD,
                    )
                    rm = replay_arm_1m(
                        mutated,
                        arm,
                        include_opening=True,
                        include_w1b=inc_w1b,
                        single_order_per_decision=True,
                        grace_minutes=g_min,
                        entry_delay_minutes=delay_m,
                        equity_usd=CURRENT_EQUITY_USD,
                    )
                    eb = [
                        (t.session_date, t.symbol, t.side, t.signal_minute, t.entry_minute, t.shares, t.entry_price)
                        for t in rb.trades
                        if t.session_date < cut_date or (t.session_date == cut_date and t.entry_minute <= cut_minute)
                    ]
                    em = [
                        (t.session_date, t.symbol, t.side, t.signal_minute, t.entry_minute, t.shares, t.entry_price)
                        for t in rm.trades
                        if t.session_date < cut_date or (t.session_date == cut_date and t.entry_minute <= cut_minute)
                    ]
                    assert eb == em, f"Lookahead detected: arm={arm} w1b={inc_w1b} delay={delay_m} grace={g_min}"

    # HFT 60s latency fills at entry_minute == sig_minute + 2 with zero pre-fill stop lookahead.
    s1 = _make_synthetic_sessions(n_days=1)
    sess = s1[0]
    ds = sess.date
    open_ms = _session_open_utc_ms(ds)
    q_panels: dict[tuple[str, str], dict[int, HftQuoteBucket5s]] = {}
    t_panels: dict[tuple[str, str], dict[int, HftTradeBucket5s]] = {}
    for sym in XENON_CANDIDATE_SYMBOLS:
        for sm in range(44, 389):
            cm = sess.bars_by_sym[sym][sm].close
            dec_ms = open_ms + (sm + 1) * 60_000
            for target_ms in (dec_ms + 2_000, dec_ms + 20_000, dec_ms + 60_000):
                b_ms = (((target_ms) - 5_000) // 5_000) * 5_000
                q_panels.setdefault((sym, ds), {})[b_ms] = HftQuoteBucket5s(
                    symbol=sym,
                    bucket_start_ms=b_ms,
                    last_bid_micros=round(cm * 0.9999 * 1_000_000),
                    last_ask_micros=round(cm * 1.0001 * 1_000_000),
                    last_bid_size=500,
                    last_ask_size=500,
                    med_spread_bps=2.0,
                    cks_ofi_shares=0,
                    bucket_start_iso="",
                    first_bid_micros=round(cm * 0.9999 * 1_000_000),
                    first_ask_micros=round(cm * 1.0001 * 1_000_000),
                )
                t_panels.setdefault((sym, ds), {})[b_ms] = HftTradeBucket5s(
                    symbol=sym,
                    bucket_start_ms=b_ms,
                    open_micros=round(cm * 1_000_000),
                    high_micros=round(cm * 1.0001 * 1_000_000),
                    low_micros=round(cm * 0.9999 * 1_000_000),
                    close_micros=round(cm * 1_000_000),
                    volume_shares=10_000,
                    uptick_shares=5_000,
                    downtick_shares=5_000,
                    bucket_start_iso="",
                )
    h60 = replay_arm_1m(
        s1,
        "A2_ROLLING_CURRENT",
        include_opening=False,
        single_order_per_decision=True,
        hft_latency_ms=60_000,
        q_panels=q_panels,
        t_panels=t_panels,
        equity_usd=CURRENT_EQUITY_USD,
    )
    assert h60.trades
    assert all(t.entry_minute == t.signal_minute + 2 for t in h60.trades)


def test_joint_omission_controls_survival_and_determinism() -> None:
    sessions = _make_synthetic_sessions(n_days=28)
    p1 = summarize_joint_omission_panel("SYNTH_JOINT", sessions, equity_usd=CURRENT_EQUITY_USD, run_loso=True)
    p2 = summarize_joint_omission_panel("SYNTH_JOINT", sessions, equity_usd=CURRENT_EQUITY_USD, run_loso=True)
    assert json.dumps(p1, sort_keys=True) == json.dumps(p2, sort_keys=True)
    assert set(p1["losoExcludingSymbolSingleOrder"].keys()) == {"NVDA", "SMH", "INTC", "AVGO", "QQQ"}

    reg0 = p1["regimes"]["single_delay_0m"]
    # Cash negative control is identically zero across all cost tiers.
    cash = reg0["controls"]["CTRL_CASH_FLAT"]
    assert cash["trades"] == 0
    assert cash["turnoverUsd"] == 0.0
    for tier in ("0bp", "2bp", "3bp", "5bp", "10bp"):
        assert cash["costSurface"][tier]["netUsd"] == 0.0

    # CTRL_W1B_ONLY trades strictly F3_W1B_ETF on the exact same sessions as J10.
    j10 = replay_arm_1m(
        sessions,
        "A0_RETIRE_OFF",
        include_opening=True,
        include_w1b=True,
        single_order_per_decision=True,
        equity_usd=CURRENT_EQUITY_USD,
    )
    w1b_only = replay_arm_1m(
        sessions,
        "A0_RETIRE_OFF",
        include_opening=True,
        include_w1b=True,
        execute_opening_m1=False,
        single_order_per_decision=True,
        equity_usd=CURRENT_EQUITY_USD,
    )
    assert all(t.tag == "F3_W1B_ETF" for t in w1b_only.trades)
    assert {t.session_date for t in w1b_only.trades} == {t.session_date for t in j10.trades if t.tag == "F3_W1B_ETF"}

    # CTRL_ROLLING_ONLY has zero OPENING trades.
    roll_only = replay_arm_1m(
        sessions,
        "A2_ROLLING_CURRENT",
        include_opening=False,
        include_w1b=False,
        single_order_per_decision=True,
        equity_usd=CURRENT_EQUITY_USD,
    )
    assert all(t.sleeve == "P2_ROLLING" for t in roll_only.trades)

    # Passive intraday QQQ benchmark enters at 1 + delay, exits at flatten_m.
    bh = replay_intraday_etf_benchmark(sessions, symbol="QQQ", equity_usd=CURRENT_EQUITY_USD, entry_delay_minutes=1)
    assert len(bh.trades) == len(sessions)
    assert all(t.entry_minute == 2 and t.exit_minute == 385 and t.symbol == "QQQ" for t in bh.trades)

    # Survival gate fails closed when incomplete sessions > 0 or late/costed PnL <= 0.
    fake_bad_cell = {
        "incompleteSessionsCount": 1,
        "costSurface": {
            "0bp": {"netUsd": -10.0, "sharpe": -0.5, "exTop5Usd": -20.0},
            "3bp": {"netUsd": -50.0, "sharpe": -1.0, "exTop5Usd": -60.0},
            "5bp": {"netUsd": -80.0, "sharpe": -1.5, "exTop5Usd": -90.0},
        },
    }
    fake_reg = {
        "cells": {c: fake_bad_cell for c in JOINT_OMISSION_CELLS},
        "controls": {"CTRL_BUY_HOLD_QQQ_INTRADAY": fake_bad_cell},
        "pairedContrasts": {
            "3bp": {
                "cellVsCash": {c: {"ci95LowUsd": -5.0} for c in JOINT_OMISSION_CELLS},
                "j11VsCash": {"ci95LowUsd": -5.0},
            }
        },
    }
    fake_panel = {
        "regimes": {
            "v59_seq_grace_delay_0m": fake_reg,
            "v59_seq_grace_delay_1m": fake_reg,
            "v59_seq_grace_hft_20s": fake_reg,
            "v59_seq_grace_hft_45s": fake_reg,
            "single_delay_0m": fake_reg,
            "single_delay_1m": fake_reg,
            "single_hft_20s": fake_reg,
            "single_hft_45s": fake_reg,
        }
    }
    fake_panels = {
        name: fake_panel
        for name in (
            "DEV_SIP_1M_2024_2025",
            "CHRON_TEST_SIP_1M_2026",
            "PAIRED_SIP_1M_2024_2026",
            "CHRON_TEST_IEX_1M_2026",
            "CHRON_TEST_HFT_5S_2026",
        )
    }
    assert "v59_seq_grace_delay_0m" in p1["regimes"]
    assert set(p1["losoExcludingSymbolV59SeqGrace"].keys()) == {"NVDA", "SMH", "INTC", "AVGO", "QQQ"}
    surv = evaluate_joint_omission_survival(fake_panels)
    assert surv["survivingStandalonePolicies"] == []
    assert surv["verdict"] == "NO_POLICY_SURVIVES"
    assert "actualBehaviorV59SeqGrace" in surv
    assert "singleOrderControlProxy" in surv
    for cell in JOINT_OMISSION_CELLS:
        assert surv["perPolicyGates"][cell]["zero_incomplete_sessions"] is False


def test_v59_sequential_grace_three_leg_rolling_overlap_and_anti_chase() -> None:
    """Actual v59 graceMinutes=2 admits 3 overlapping Rolling legs across m=45,46,47, distinct from single-order."""
    sessions = _make_synthetic_sessions(n_days=1)
    sess = sessions[0]

    # Validation guards.
    with pytest.raises(ValueError, match="grace_minutes"):
        replay_arm_1m(sessions, "A0_RETIRE_OFF", single_order_per_decision=True, grace_minutes=-1)
    with pytest.raises(ValueError, match="grace_anti_chase_max_drift_bps"):
        replay_arm_1m(
            sessions,
            "A0_RETIRE_OFF",
            single_order_per_decision=True,
            grace_minutes=2,
            grace_anti_chase_max_drift_bps=-1.0,
        )
    with pytest.raises(ValueError, match="requires single_order_per_decision=True"):
        replay_arm_1m(sessions, "A0_RETIRE_OFF", single_order_per_decision=False, grace_minutes=2)

    # Craft a clean session with strong positive QQQ 30m move at m=45 and a controlled adverse drop after m=48.
    def _build_session(*, jump_m46_sym: str | None = None, shock_after_fill: bool = False) -> list[XenonSessionData]:
        bars_by_sym: dict[str, dict[int, MinuteBar]] = {}
        for si, sym in enumerate(XENON_CANDIDATE_SYMBOLS):
            base = 100.0 + si * 5.0
            bmap: dict[int, MinuteBar] = {}
            for m in range(390):
                if m <= 15:
                    px = base
                elif m <= 45:
                    # Strong +60bp QQQ climb from m=15..45 triggers LONG Rolling basket (NVDA, INTC, QQQ).
                    px = base * (1.0 + 0.0002 * (m - 15))
                elif m in (46, 47) and sym == jump_m46_sym:
                    # +40bp adverse drift vs m=45 close trips the 25bp grace anti-chase cap across m=46,47.
                    px = base * 1.006 * 1.004
                elif shock_after_fill and m == 100:
                    # -100bp drop across all 3 overlapping legs (~-$900 combined gross loss < -$567.89).
                    px = base * 1.006 * 0.990
                elif shock_after_fill and m > 100:
                    px = base * 1.006 * 0.990
                else:
                    px = base * 1.006
                bmap[m] = MinuteBar(open=px, high=px * 1.0005, low=px * 0.9995, close=px, volume=50_000.0, vwap=px)
            bars_by_sym[sym] = bmap
        return [XenonSessionData(date=sess.date, total_minutes=390, bars_by_sym=bars_by_sym)]

    clean = _build_session()
    grace_out = replay_arm_1m(
        clean,
        "A2_ROLLING_CURRENT",
        include_opening=False,
        single_order_per_decision=True,
        grace_minutes=GRACE_MINUTES_V59,
        equity_usd=CURRENT_EQUITY_USD,
    )
    proxy_out = replay_arm_1m(
        clean,
        "A2_ROLLING_CURRENT",
        include_opening=False,
        single_order_per_decision=True,
        grace_minutes=0,
        equity_usd=CURRENT_EQUITY_USD,
    )

    m45_grace = [t for t in grace_out.trades if t.originating_minute == 45 and t.sleeve == "P2_ROLLING"]
    assert len(m45_grace) == 3
    assert sorted(t.signal_minute for t in m45_grace) == [45, 46, 47]
    assert sorted(t.entry_minute for t in m45_grace) == [46, 47, 48]
    assert all(t.exit_minute <= 195 for t in m45_grace)
    assert grace_out.max_coexisting_positions == 3
    assert grace_out.rolling_three_leg_windows >= 1
    assert grace_out.rolling_multi_leg_windows >= 1

    # Single-order proxy MUST stay strictly 1 leg per window.
    assert proxy_out.rolling_max_window_legs == 1
    assert proxy_out.rolling_multi_leg_windows == 0
    assert proxy_out.rolling_three_leg_windows == 0

    # Adverse 40bp drift at m=46 trips 25bp grace anti-chase cap on the 2nd leg (INTC).
    second_sym = sorted(m45_grace, key=lambda x: x.signal_minute)[1].symbol
    chased = _build_session(jump_m46_sym=second_sym)
    chase_out = replay_arm_1m(
        chased,
        "A2_ROLLING_CURRENT",
        include_opening=False,
        single_order_per_decision=True,
        grace_minutes=GRACE_MINUTES_V59,
        equity_usd=CURRENT_EQUITY_USD,
    )
    assert chase_out.rejections.get("grace-anti-chase", 0) >= 1
    assert chase_out.rolling_grace_anti_chase_rejections >= 1
    assert not any(t.symbol == second_sym and t.originating_minute == 45 for t in chase_out.trades)

    # Combined 3-leg adverse shock crosses Dec 24 -$567.89 same-window threshold.
    shocked = _build_session(shock_after_fill=True)
    shock_out = replay_arm_1m(
        shocked,
        "A2_ROLLING_CURRENT",
        include_opening=False,
        single_order_per_decision=True,
        grace_minutes=GRACE_MINUTES_V59,
        equity_usd=CURRENT_EQUITY_USD,
    )
    assert shock_out.rolling_worst_window_gross_usd <= DEC24_SAME_WINDOW_GROSS_LOSS_USD
    assert shock_out.rolling_windows_le_dec24_loss >= 1

    # Opening F3 under graceMinutes=2 must fill 1 hedged pair (m=1,2) and NOT start pair 2 on lastTick (m=3).
    f3_sess = _make_slot_reuse_session()
    f3_out = replay_arm_1m(
        f3_sess,
        "A0_RETIRE_OFF",
        include_opening=True,
        include_w1b=False,
        single_order_per_decision=True,
        grace_minutes=GRACE_MINUTES_V59,
        equity_usd=CURRENT_EQUITY_USD,
    )
    f3_trades = [t for t in f3_out.trades if t.tag.startswith("F3_W1A_")]
    assert len(f3_trades) == 2
    assert {t.side for t in f3_trades} == {"LONG", "SHORT"}
    assert sorted(t.signal_minute for t in f3_trades) == [1, 2]
    assert all(t.originating_minute == 1 for t in f3_trades)


def test_single_order_no_hindsight_fallback_on_future_miss() -> None:
    """In single_order_per_decision mode, a future miss on leg #1 must NOT fall back to leg #2 at m=45."""
    ds = "2026-03-03"

    def _build_m45_session(
        *,
        drop_m46_sym: str | None = None,
        gap_stop_m46_sym: str | None = None,
    ) -> list[XenonSessionData]:
        bars_by_sym: dict[str, dict[int, MinuteBar]] = {}
        for si, sym in enumerate(XENON_CANDIDATE_SYMBOLS):
            base = 100.0 + si * 5.0
            bmap: dict[int, MinuteBar] = {}
            for m in range(390):
                if m == 46 and sym == drop_m46_sym:
                    continue
                if m <= 15:
                    px = base
                elif m <= 45:
                    px = base * (1.0 + 0.0002 * (m - 15))
                elif m == 46 and sym == gap_stop_m46_sym:
                    # Gap down 5% past 150bp LONG stop at m=46 open -> invalid-bracket.
                    px = base * 1.006 * 0.95
                else:
                    px = base * 1.006
                bmap[m] = MinuteBar(open=px, high=px * 1.0005, low=px * 0.9995, close=px, volume=50_000.0, vwap=px)
            bars_by_sym[sym] = bmap
        return [XenonSessionData(date=ds, total_minutes=390, bars_by_sym=bars_by_sym)]

    base_out = replay_arm_1m(
        _build_m45_session(),
        "A2_ROLLING_CURRENT",
        include_opening=False,
        single_order_per_decision=True,
        grace_minutes=0,
        equity_usd=CURRENT_EQUITY_USD,
    )
    leg1_sym = next(t.symbol for t in base_out.trades if t.signal_minute == 45)

    # 1. 1m invalid-bracket on leg #1 at m=46 -> NO fallback to leg #2 at m=45.
    out_brk = replay_arm_1m(
        _build_m45_session(gap_stop_m46_sym=leg1_sym),
        "A2_ROLLING_CURRENT",
        include_opening=False,
        single_order_per_decision=True,
        grace_minutes=0,
        equity_usd=CURRENT_EQUITY_USD,
    )
    assert out_brk.rejections.get("invalid-bracket", 0) >= 1
    assert not any(t.signal_minute == 45 for t in out_brk.trades)

    # 2. 1m missing-next-open on leg #1 at m=46 -> NO fallback to leg #2 at m=45.
    out_miss = replay_arm_1m(
        _build_m45_session(drop_m46_sym=leg1_sym),
        "A2_ROLLING_CURRENT",
        include_opening=False,
        single_order_per_decision=True,
        grace_minutes=0,
        equity_usd=CURRENT_EQUITY_USD,
    )
    assert out_miss.rejections.get("missing-next-open", 0) >= 1
    assert not any(t.signal_minute == 45 for t in out_miss.trades)

    # 3. HFT 5s future miss (missed-limit and zero-depth at +20s) after valid tight +2s anchor -> NO fallback at m=45.
    sess_hft = _build_m45_session()
    open_ms = _session_open_utc_ms(ds)

    def _build_hft_panels(*, miss_mode: str) -> tuple[dict[Any, Any], dict[Any, Any]]:
        qp: dict[tuple[str, str], dict[int, HftQuoteBucket5s]] = {}
        tp: dict[tuple[str, str], dict[int, HftTradeBucket5s]] = {}
        for sym in XENON_CANDIDATE_SYMBOLS:
            for sm in range(45, 389):
                cm = sess_hft[0].bars_by_sym[sym][sm].close
                dec_ms = open_ms + (sm + 1) * 60_000
                for off, is_exec in ((2_000, False), (20_000, True)):
                    b_ms = (((dec_ms + off) - 5_000) // 5_000) * 5_000
                    bid = cm * 0.9999
                    ask = cm * 1.0001
                    asz = 500
                    if sm == 45 and is_exec and sym == leg1_sym:
                        if miss_mode == "missed-limit":
                            # Jump +30bp above the 10bp entry limit collar at +20s.
                            bid = cm * 1.0029
                            ask = cm * 1.0031
                        elif miss_mode == "zero-depth":
                            asz = 0
                    qp.setdefault((sym, ds), {})[b_ms] = HftQuoteBucket5s(
                        symbol=sym,
                        bucket_start_ms=b_ms,
                        last_bid_micros=round(bid * 1_000_000),
                        last_ask_micros=round(ask * 1_000_000),
                        last_bid_size=500,
                        last_ask_size=asz,
                        med_spread_bps=2.0,
                        cks_ofi_shares=0,
                        bucket_start_iso="",
                        first_bid_micros=round(bid * 1_000_000),
                        first_ask_micros=round(ask * 1_000_000),
                    )
                    tp.setdefault((sym, ds), {})[b_ms] = HftTradeBucket5s(
                        symbol=sym,
                        bucket_start_ms=b_ms,
                        open_micros=round(cm * 1_000_000),
                        high_micros=round(cm * 1.0001 * 1_000_000),
                        low_micros=round(cm * 0.9999 * 1_000_000),
                        close_micros=round(cm * 1_000_000),
                        volume_shares=10_000,
                        uptick_shares=5_000,
                        downtick_shares=5_000,
                        bucket_start_iso="",
                    )
        return qp, tp

    for mode, expected_rej in (("missed-limit", "hft-missed-limit"), ("zero-depth", "hft-zero-depth")):
        qp, tp = _build_hft_panels(miss_mode=mode)
        out_h = replay_arm_1m(
            sess_hft,
            "A2_ROLLING_CURRENT",
            include_opening=False,
            single_order_per_decision=True,
            grace_minutes=0,
            q_panels=qp,
            t_panels=tp,
            equity_usd=CURRENT_EQUITY_USD,
        )
        assert out_h.rejections.get(expected_rej, 0) >= 1
        assert not any(t.signal_minute == 45 for t in out_h.trades)

    # 4. Under grace_minutes=2, a miss on leg #1 at m=45 still cannot fall back at m=45,
    #    but the next causal tick m=46 retries the remaining basket leg cleanly.
    qp_ml, tp_ml = _build_hft_panels(miss_mode="missed-limit")
    out_g = replay_arm_1m(
        sess_hft,
        "A2_ROLLING_CURRENT",
        include_opening=False,
        single_order_per_decision=True,
        grace_minutes=GRACE_MINUTES_V59,
        q_panels=qp_ml,
        t_panels=tp_ml,
        equity_usd=CURRENT_EQUITY_USD,
    )
    assert out_g.rejections.get("hft-missed-limit", 0) >= 1
    assert not any(t.signal_minute == 45 for t in out_g.trades)
    assert any(t.originating_minute == 45 and t.signal_minute == 46 for t in out_g.trades)


def test_survival_symmetric_bootstrap_ci_and_non_j11_winner() -> None:
    """All cells use real bootstrap ci95LowUsd vs cash, and non-J11 winners never report NO_POLICY_SURVIVES."""

    def _mk_cell(net3: float, net5: float = 50.0, net0: float = 150.0) -> dict[str, Any]:
        return {
            "incompleteSessionsCount": 0,
            "costSurface": {
                "0bp": {"netUsd": net0, "sharpe": 1.2, "exTop5Usd": 80.0},
                "3bp": {"netUsd": net3, "sharpe": 1.0, "exTop5Usd": 50.0},
                "5bp": {"netUsd": net5, "sharpe": 0.6, "exTop5Usd": 20.0},
            },
        }

    def _mk_panels(*, j10_ci_low: float) -> dict[str, Any]:
        cells = {
            "J00_KEEP_ROLLING_KEEP_W1B": _mk_cell(10.0, net5=-10.0),
            "J01_KEEP_ROLLING_OMIT_W1B": _mk_cell(20.0, net5=-5.0),
            "J10_OMIT_ROLLING_KEEP_W1B": _mk_cell(200.0, net5=120.0, net0=250.0),
            "J11_OMIT_ROLLING_OMIT_W1B": _mk_cell(50.0, net5=10.0, net0=90.0),
        }
        reg = {
            "cells": cells,
            "controls": {"CTRL_BUY_HOLD_QQQ_INTRADAY": _mk_cell(-50.0, net5=-100.0, net0=0.0)},
            "pairedContrasts": {
                "3bp": {
                    "cellVsCash": {
                        "J00_KEEP_ROLLING_KEEP_W1B": {"ci95LowUsd": -20.0},
                        "J01_KEEP_ROLLING_OMIT_W1B": {"ci95LowUsd": -10.0},
                        "J10_OMIT_ROLLING_KEEP_W1B": {"ci95LowUsd": j10_ci_low},
                        "J11_OMIT_ROLLING_OMIT_W1B": {"ci95LowUsd": -5.0},
                    },
                    "j11VsCash": {"ci95LowUsd": -5.0},
                }
            },
        }
        panel = {
            "regimes": {
                "v59_seq_grace_delay_0m": reg,
                "v59_seq_grace_delay_1m": reg,
                "v59_seq_grace_hft_20s": reg,
                "v59_seq_grace_hft_45s": reg,
                "single_delay_0m": reg,
                "single_delay_1m": reg,
                "single_hft_20s": reg,
                "single_hft_45s": reg,
            }
        }
        return {
            name: panel
            for name in (
                "DEV_SIP_1M_2024_2025",
                "CHRON_TEST_SIP_1M_2026",
                "PAIRED_SIP_1M_2024_2026",
                "CHRON_TEST_IEX_1M_2026",
                "CHRON_TEST_HFT_5S_2026",
            )
        }

    # Case A: J10 has positive net/sharpe/exTop5, but real bootstrap CI lower bound <= 0 -> MUST FAIL gate.
    surv_a = evaluate_joint_omission_survival(_mk_panels(j10_ci_low=-1.0))
    assert surv_a["perPolicyGates"]["J10_OMIT_ROLLING_KEEP_W1B"]["beats_cash_729_delay1_3bp_ci_low_gt_0"] is False
    assert surv_a["survivingStandalonePolicies"] == []
    assert surv_a["bestSurvivingPolicy"] is None
    assert surv_a["verdict"] == "NO_POLICY_SURVIVES"

    # Case B: J10 clears bootstrap CI lower bound > 0 -> report J10 as survivor & verdict, never NO_POLICY_SURVIVES.
    surv_b = evaluate_joint_omission_survival(_mk_panels(j10_ci_low=5.0))
    assert surv_b["perPolicyGates"]["J10_OMIT_ROLLING_KEEP_W1B"]["beats_cash_729_delay1_3bp_ci_low_gt_0"] is True
    assert surv_b["survivingStandalonePolicies"] == ["J10_OMIT_ROLLING_KEEP_W1B"]
    assert surv_b["bestSurvivingPolicy"] == "J10_OMIT_ROLLING_KEEP_W1B"
    assert surv_b["verdict"] == "J10_OMIT_ROLLING_KEEP_W1B_SURVIVES_LATE_COSTED"
    assert surv_b["singleOrderControlProxy"]["verdict"] == "J10_OMIT_ROLLING_KEEP_W1B_SURVIVES_LATE_COSTED"
