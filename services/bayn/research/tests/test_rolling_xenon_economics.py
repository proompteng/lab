"""Synthetic unit, parity, zero-lookahead, and determinism tests for rolling_xenon_economics."""

from __future__ import annotations

import copy
import json
import math
from dataclasses import replace
from datetime import date, timedelta
from pathlib import Path

import pytest

from bayn_research.jev.hft_ofi_microstructure import HftQuoteBucket5s, HftTradeBucket5s
from bayn_research.jev.jev_metalabel_calibration import MinuteBar
from bayn_research.jev.rolling_xenon_economics import (
    ARM_NAMES,
    DEFAULT_EQUITY_USD,
    PRODUCTION_VS_MODEL_CONTRAST,
    RollingXenonSessionReturn,
    _hft_gap_counts,
    _incremental_vs_a0,
    _render_increment,
    _select_hft_quote,
    _session_open_utc_ms,
    _try_hft_entry,
    calculate_historical_regulatory_fees,
    circular_block_bootstrap_ci,
    compute_dec23_and_jev_breakeven,
    compute_rank_semis_leader_audit,
    compute_signal_ic,
    deflated_sharpe_ratio,
    estimate_rolling_xenon_edge,
    evaluate_challenger_gates,
    evaluate_rolling_xenon_cost_shadow,
    is_rolling_xenon_minute,
    max_rolling_xenon_minute_exclusive,
    paired_block_sign_flip_p,
    replay_5m_standalone,
    replay_arm_1m,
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


def test_missing_candidate_day_invalidates_scored_history_until_it_rolls_off() -> None:
    sessions = _make_synthetic_sessions(n_days=14)
    missing = sessions[1]
    sessions[1] = replace(missing, bars_by_sym={s: bars for s, bars in missing.bars_by_sym.items() if s != "INTC"})
    dates = tuple(s.date for s in sessions)
    scored = frozenset(dates) - {missing.date}
    out = replay_arm_1m(sessions, "A2_ROLLING_CURRENT", scored_dates=scored)

    # The gap is in unscored warmup. Every bar is present on the ten affected scored dates.
    assert out.incomplete_sessions == dates[2:12]
    assert out.complete_dates() == (dates[0], *dates[12:])
    assert out.rejections["missing-candidate-history"] == 10
    assert out.p2_session_returns.keys().isdisjoint(out.incomplete_sessions)
    assert all(t.session_date in out.complete_dates() for t in out.trades)
    assert set(out.daily_net_by_date(3)) == set(out.complete_dates())

    # Deliberate universe exclusions are not missing observations.
    subset = tuple(meta for meta in XENON_SYMBOL_META if meta.symbol != "INTC")
    assert replay_arm_1m(sessions, "A2_ROLLING_CURRENT", meta_list=subset).incomplete_sessions == ()


def test_empty_candidate_day_cannot_be_marked_complete_without_a_trade() -> None:
    day = _make_synthetic_sessions(n_days=1)[0]
    empty = replace(day, bars_by_sym={**day.bars_by_sym, "INTC": {}})
    out = replay_arm_1m([empty], "A0_RETIRE_OFF", include_opening=False)
    assert out.incomplete_sessions == (day.date,)
    assert out.rejections["missing-candidate-session"] == 1
    assert out.daily_net_by_date(3) == {}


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
    assert ci is not None and ci["ci95Low"] > 0.0
    p = paired_block_sign_flip_p([10.0, 20.0, 15.0, 25.0, 30.0] * 10)
    assert 0.0 <= p <= 0.01
    dsr = deflated_sharpe_ratio([10.0, 12.0, 9.0, 11.0, 13.0] * 20, n_trials=7)
    assert dsr > 0.99


@pytest.mark.parametrize("n", [0, 1, 3, 5, 6])
def test_one_circular_block_cannot_imply_an_exact_interval(n: int) -> None:
    inc = _incremental_vs_a0([10.0, -20.0, 40.0, 30.0, 50.0, -40.0][:n])
    assert inc["completePairedSessions"] == n
    text = _render_increment(inc)
    assert f"paired={n} " in text
    if n <= 5:
        assert inc["ci95LowUsd"] is inc["ci95HighUsd"] is inc["pPositive"] is None
        assert "unavailable" in text
    else:
        assert inc["ci95LowUsd"] < inc["ci95HighUsd"]
        assert "CI/day=[" in text


def _sparse_hft_session() -> tuple[
    XenonSessionData,
    dict[tuple[str, str], dict[int, HftQuoteBucket5s]],
    dict[tuple[str, str], dict[int, HftTradeBucket5s]],
]:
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

    return sess, q_panels, t_panels


def test_hft_5s_rejection_still_evaluates_next_rolling_minute() -> None:
    """When m=45 is rejected for wide spread, m=60 must still be evaluated against its real quote."""
    sess, q_panels, t_panels = _sparse_hft_session()
    out = replay_arm_1m([sess], "A2_ROLLING_CURRENT", include_opening=False, q_panels=q_panels, t_panels=t_panels)
    assert out.rejections.get("hft-wide-spread", 0) >= 1
    assert out.rejections.get("hft-missing-anchor-quote", 0) == 0
    assert out.hft_unpriced_exits == 0
    assert out.incomplete_sessions == ()
    assert any(t.signal_minute == 60 for t in out.trades)


def test_hft_replay_cannot_shrink_the_sample_or_fall_back_to_bar_execution() -> None:
    sess, quotes, trades = _sparse_hft_session()
    missing = replace(sess, date="2026-01-06")
    scored = frozenset((sess.date, missing.date))
    with pytest.raises(ValueError, match=missing.date):
        replay_arm_1m([sess], "A2_ROLLING_CURRENT", scored_dates=scored, q_panels=quotes, t_panels=trades)
    for q, t in ((quotes, None), (None, trades)):
        with pytest.raises(ValueError, match="both quote and trade"):
            replay_arm_1m([sess], "A2_ROLLING_CURRENT", q_panels=q, t_panels=t)

    out = replay_arm_1m(
        [sess, missing],
        "A2_ROLLING_CURRENT",
        include_opening=False,
        scored_dates=scored,
        q_panels=quotes,
        t_panels=trades,
    )
    assert out.dates == (sess.date, missing.date)
    assert out.incomplete_sessions == (missing.date,)
    assert out.rejections["missing-hft-quote-session"] == out.rejections["missing-hft-trade-session"] == 1
    assert set(out.daily_net_by_date(3)) == {sess.date}
    assert out.trades and {t.session_date for t in out.trades} == {sess.date}


@pytest.mark.parametrize("absent", ["quote", "trade"])
def test_missing_candidate_tape_is_incomplete_even_if_the_arm_stays_flat(absent: str) -> None:
    sess, quotes, trades = _sparse_hft_session()
    del (quotes if absent == "quote" else trades)["INTC", sess.date]
    out = replay_arm_1m([sess], "A0_RETIRE_OFF", include_opening=False, q_panels=quotes, t_panels=trades)
    assert out.rejections == {f"missing-hft-{absent}-session": 1}
    assert out.incomplete_sessions == (sess.date,)
    assert out.daily_net_by_date(3) == {}


@pytest.mark.parametrize(("quote_count", "trade_count"), [(1, 0), (12, 1), (12, 12)])
def test_hft_bucket_counts_never_repair_an_active_minute(quote_count: int, trade_count: int) -> None:
    sess, quotes, trades = _sparse_hft_session()

    def replay():
        return replay_arm_1m([sess], "A2_ROLLING_CURRENT", include_opening=False, q_panels=quotes, t_panels=trades)

    held = replay().trades[0]
    minute = held.entry_minute + 1
    assert minute < held.exit_minute
    del sess.bars_by_sym[held.symbol][minute]
    start = _session_open_utc_ms(sess.date) + minute * 60_000
    for panel, count in ((quotes, quote_count), (trades, trade_count)):
        buckets = panel[held.symbol, sess.date]
        sample = next(iter(buckets.values()))
        for offset in range(12):
            ts = start + offset * 5_000
            if offset < count:
                buckets[ts] = replace(sample, bucket_start_ms=ts)
            else:
                buckets.pop(ts, None)
    gaps = _hft_gap_counts([sess], frozenset([sess.date]), quotes, trades)
    assert gaps["missingOrInvalidCandidateMinutes"] == 1
    assert gaps["partialQuoteBuckets"] == (quote_count == 1)
    assert gaps["all12QuoteBuckets"] == (quote_count == 12)
    assert gaps["zeroTradeBuckets"] == (trade_count == 0)
    assert gaps["all12TradeBuckets"] == (trade_count == 12)
    out = replay()
    assert out.incomplete_sessions == (sess.date,)
    assert out.rejections["missing-active-position-bar"] == 1
    assert out.trades == () and out.daily_net_by_date(3) == {}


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
    fake_arm_bad["incrementalVsA0At3bp"] = _incremental_vs_a0([])
    _, no_sample = evaluate_challenger_gates(fake_metrics)
    assert not no_sample["test_sip_boot_ci_low_gt_0"] and not no_sample["test_sip_p_le_005"]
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


def _make_m45_rolling_session(
    ds: str,
    *,
    side: int = 1,
    drop_minute_by_sym: dict[str, set[int]] | None = None,
    stop_shock_m47: bool = False,
    gap_stop_m46_sym: str | None = None,
    flat_after_m45: bool = False,
) -> XenonSessionData:
    """Build a deterministic session triggering a clean Rolling basket at m=45."""
    drops = drop_minute_by_sym or {}
    bars_by_sym: dict[str, dict[int, MinuteBar]] = {}
    for si, sym in enumerate(XENON_CANDIDATE_SYMBOLS):
        base = 100.0 + si * 5.0
        bmap: dict[int, MinuteBar] = {}
        for m in range(390):
            if m in drops.get(sym, ()):
                continue
            if m <= 15:
                px = base
            elif m <= 45:
                px = base * (1.0 + side * 0.0002 * (m - 15))
            elif m == 46 and sym == gap_stop_m46_sym:
                px = base * (1.0 + side * 0.006) * (1.0 - side * 0.05)
            elif m == 47 and stop_shock_m47:
                op = base * (1.0 + side * 0.006)
                ext = op * (1.0 - side * 0.025)
                bmap[m] = MinuteBar(
                    open=op,
                    high=max(op, ext),
                    low=min(op, ext),
                    close=op,
                    volume=50_000.0,
                    vwap=op,
                )
                continue
            elif m >= 48 and stop_shock_m47:
                px = base * (1.0 + side * 0.012)
            elif flat_after_m45:
                px = base * (1.0 + side * 0.006)
            else:
                px = base * (1.0 + side * (0.006 + 0.00002 * (m - 45)))
            bmap[m] = MinuteBar(open=px, high=px * 1.0004, low=px * 0.9996, close=px, volume=50_000.0, vwap=px)
        bars_by_sym[sym] = bmap
    return XenonSessionData(date=ds, total_minutes=390, bars_by_sym=bars_by_sym)


def test_next_open_changes_fill_price_but_not_submitted_shares() -> None:
    sess = _make_m45_rolling_session("2026-03-03", flat_after_m45=True)
    base = replay_arm_1m([sess], "A2_ROLLING_CURRENT", include_opening=False, single_order_per_decision=True)
    (trade,) = base.trades
    assert trade.signal_minute == 45 and trade.entry_minute == 46
    bars = sess.bars_by_sym[trade.symbol]
    price = bars[46].open * 1.10
    bumped = {**bars, 46: replace(bars[46], open=price, high=price)}
    changed = replace(sess, bars_by_sym={**sess.bars_by_sym, trade.symbol: bumped})
    replay = replay_arm_1m([changed], "A2_ROLLING_CURRENT", include_opening=False, single_order_per_decision=True)
    (gap,) = replay.trades
    assert gap.entry_price == price
    assert gap.shares == trade.shares == int(36_000 // bars[45].close)
    assert gap.gross_pnl_usd == pytest.approx((gap.exit_price - price) * trade.shares)


def test_5m_next_open_cannot_resize_the_basket() -> None:
    sess = _make_m45_rolling_session("2026-03-03", flat_after_m45=True)
    base = replay_5m_standalone([sess], variant="rolling")
    assert base["trades"] == 3 and base["grossUsd"] == 0
    bars = sess.bars_by_sym["NVDA"]
    # Close of the 40-45 bar sets the size. A $1 gap at 45 changes only this leg's entry.
    shares = int(36_000 // bars[40].close)
    price = bars[45].open + 1
    changed = {**bars, 45: replace(bars[45], open=price, high=price)}
    gap = replay_5m_standalone([replace(sess, bars_by_sym={**sess.bars_by_sym, "NVDA": changed})], variant="rolling")
    assert gap["trades"] == 3
    assert gap["grossUsd"] == -shares
    assert gap["turnoverUsd"] == pytest.approx(base["turnoverUsd"] + shares)


def test_missing_active_position_bar_masks_stop_marks_incomplete_and_excludes_pnl() -> None:
    """Missing bar during an active position must mark session incomplete and exclude all PnL/trades."""
    d1 = _make_m45_rolling_session("2026-03-02", side=1, stop_shock_m47=True)
    d2 = _make_m45_rolling_session("2026-03-03", side=1)

    # Control: intact m=47 triggers STOP loss on day 1.
    ctrl = replay_arm_1m([d1, d2], "A2_ROLLING_CURRENT", include_opening=False, single_order_per_decision=True)
    d1_ctrl_trades = [t for t in ctrl.trades if t.session_date == d1.date and t.signal_minute == 45]
    assert d1_ctrl_trades
    assert all(t.exit_reason == "STOP" and t.exit_minute == 47 for t in d1_ctrl_trades)
    held_sym = d1_ctrl_trades[0].symbol

    # Delete m=47 for the held symbol: previously masked STOP until profitable m=195 TIME exit.
    d1_gap = _make_m45_rolling_session(
        "2026-03-02",
        side=1,
        stop_shock_m47=True,
        drop_minute_by_sym={held_sym: {47}},
    )
    out = replay_arm_1m([d1_gap, d2], "A2_ROLLING_CURRENT", include_opening=False, single_order_per_decision=True)
    assert out.incomplete_sessions == (d1.date,)
    assert out.complete_dates() == (d2.date,)
    assert out.rejections.get("missing-active-position-bar", 0) >= 1
    assert not any(t.session_date == d1.date for t in out.trades)
    assert out.daily_gross[d1.date] == 0.0
    assert out.daily_turnover[d1.date] == 0.0
    assert out.daily_fees[d1.date] == 0.0
    assert len(out.daily_net(3.0)) == 1
    assert out.daily_net(3.0) == [out.daily_net_by_date(3.0)[d2.date]]
    assert out.p2_session_returns is not None
    assert d1.date not in out.p2_session_returns
    assert d2.date in out.p2_session_returns

    # summarize_panel excludes day 1 from costSurface, standaloneAfternoon, singleOrder, and LOSO.
    # Drop m=47 across all symbols on day 1 so stacked (include_opening=True), single-order, and standalone hit it.
    d1_all_gap = _make_m45_rolling_session(
        "2026-03-02",
        side=1,
        stop_shock_m47=True,
        drop_minute_by_sym={sym: {47} for sym in XENON_CANDIDATE_SYMBOLS},
    )
    a2_all_out = replay_arm_1m([d1_all_gap, d2], "A2_ROLLING_CURRENT", include_opening=True)
    gap_panel = summarize_panel("GAP", [d1_all_gap, d2], run_loso=True)
    a2_gap = gap_panel["arms"]["A2_ROLLING_CURRENT"]
    assert a2_gap["completeSessions"] == 1
    assert a2_gap["incompleteSessionsCount"] == 1
    assert a2_gap["costSurface"]["3bp"]["netUsd"] == round(sum(a2_all_out.daily_net(3.0)), 2)
    assert gap_panel["standaloneAfternoon"]["A2_ROLLING_CURRENT"]["completeSessions"] == 1
    assert gap_panel["singleOrderPerDecisionComparison"]["A2_ROLLING_CURRENT"]["completeSessions"] == 1
    assert gap_panel["losoExcludingSymbol"]["NVDA"]["completePairedSessions"] == 1

    # replay_5m_standalone excludes sessions with missing active 5m bar.
    s5_gap_bars = {
        sym: {m: b for m, b in bmap.items() if m % 5 == 0 and not (sym == held_sym and m == 50)}
        for sym, bmap in d1.bars_by_sym.items()
    }
    s5_ok_bars = {sym: {m: b for m, b in bmap.items() if m % 5 == 0} for sym, bmap in d2.bars_by_sym.items()}
    s5_gap = XenonSessionData(date=d1.date, total_minutes=390, bars_by_sym=s5_gap_bars)
    s5_ok = XenonSessionData(date=d2.date, total_minutes=390, bars_by_sym=s5_ok_bars)
    res5 = replay_5m_standalone([s5_gap, s5_ok], variant="rolling")
    assert res5["incompleteSessions"] == [d1.date]
    assert res5["completeSessions"] == 1

    # Negative control: missing bar when flat (m=10, include_opening=False) stays complete.
    d1_flat_gap = _make_m45_rolling_session("2026-03-02", side=1, drop_minute_by_sym={"NVDA": {10}})
    flat_out = replay_arm_1m([d1_flat_gap], "A2_ROLLING_CURRENT", include_opening=False, single_order_per_decision=True)
    assert flat_out.incomplete_sessions == ()
    assert flat_out.rejections.get("missing-active-position-bar", 0) == 0


def test_hft_exit_zero_displayed_depth_fails_closed() -> None:
    """HFT exits must reject zero displayed depth on the exit side instead of filling full shares."""
    ds = "2026-12-01"
    open_ms = _session_open_utc_ms(ds)

    def _build_hft(
        sess: XenonSessionData,
        *,
        exit_bid_sz: int,
        exit_ask_sz: int,
    ) -> tuple[dict[tuple[str, str], dict[int, HftQuoteBucket5s]], dict[tuple[str, str], dict[int, HftTradeBucket5s]]]:
        qp: dict[tuple[str, str], dict[int, HftQuoteBucket5s]] = {}
        tp: dict[tuple[str, str], dict[int, HftTradeBucket5s]] = {}
        for sym in XENON_CANDIDATE_SYMBOLS:
            for sm in range(44, 389):
                cm = sess.bars_by_sym[sym][sm].close
                dec_ms = open_ms + (sm + 1) * 60_000
                for off in (2_000, 20_000):
                    b_ms = (((dec_ms + off) - 5_000) // 5_000) * 5_000
                    bsz = exit_bid_sz if sm >= 190 else 500
                    asz = exit_ask_sz if sm >= 190 else 500
                    qp.setdefault((sym, ds), {})[b_ms] = HftQuoteBucket5s(
                        symbol=sym,
                        bucket_start_ms=b_ms,
                        last_bid_micros=round(cm * 0.9999 * 1_000_000),
                        last_ask_micros=round(cm * 1.0001 * 1_000_000),
                        last_bid_size=bsz,
                        last_ask_size=asz,
                        med_spread_bps=2.0,
                        cks_ofi_shares=0,
                        bucket_start_iso="",
                        first_bid_micros=round(cm * 0.9999 * 1_000_000),
                        first_ask_micros=round(cm * 1.0001 * 1_000_000),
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

    # At m=195 the m=45 leg has a timed exit due at close +20s. The m=195
    # decision cannot spend that fill. The m=210 decision can, if it settled.
    rising = _make_m45_rolling_session(ds)
    for depth, expected in ((500, [45, 210]), (0, [])):
        qp, tp = _build_hft(rising, exit_bid_sz=depth, exit_ask_sz=500)
        replay = replay_arm_1m(
            [rising],
            "A2_ROLLING_CURRENT",
            include_opening=False,
            single_order_per_decision=True,
            q_panels=qp,
            t_panels=tp,
        )
        assert [t.signal_minute for t in replay.trades] == expected
        assert replay.hft_entry_attempts == (2 if depth else 1)
        assert replay.hft_unpriced_exits == (0 if depth else 1)

    # LONG exit hits zero bid size -> fail closed.
    s_long = _make_m45_rolling_session(ds, side=1, flat_after_m45=True)
    qp_l0, tp_l0 = _build_hft(s_long, exit_bid_sz=0, exit_ask_sz=500)
    out_l0 = replay_arm_1m(
        [s_long],
        "A2_ROLLING_CURRENT",
        include_opening=False,
        single_order_per_decision=True,
        q_panels=qp_l0,
        t_panels=tp_l0,
    )
    assert out_l0.hft_exit_quote_hits == 0
    assert out_l0.hft_unpriced_exits >= 1
    assert out_l0.rejections.get("hft-zero-exit-depth", 0) >= 1
    assert out_l0.incomplete_sessions == (ds,)
    assert out_l0.trades == ()
    assert out_l0.daily_net(0.0) == []

    # SHORT exit hits zero ask size -> fail closed.
    s_short = _make_m45_rolling_session(ds, side=-1, flat_after_m45=True)
    qp_s0, tp_s0 = _build_hft(s_short, exit_bid_sz=500, exit_ask_sz=0)
    out_s0 = replay_arm_1m(
        [s_short],
        "A2_ROLLING_CURRENT",
        include_opening=False,
        single_order_per_decision=True,
        q_panels=qp_s0,
        t_panels=tp_s0,
    )
    assert out_s0.hft_exit_quote_hits == 0
    assert out_s0.hft_unpriced_exits >= 1
    assert out_s0.rejections.get("hft-zero-exit-depth", 0) >= 1
    assert out_s0.incomplete_sessions == (ds,)
    assert out_s0.trades == ()
    assert out_s0.daily_net(0.0) == []

    qp_partial, tp_partial = _build_hft(s_long, exit_bid_sz=1, exit_ask_sz=500)
    partial = replay_arm_1m(
        [s_long],
        "A2_ROLLING_CURRENT",
        include_opening=False,
        single_order_per_decision=True,
        q_panels=qp_partial,
        t_panels=tp_partial,
    )
    assert partial.incomplete_sessions == (ds,)
    assert partial.rejections["hft-insufficient-exit-depth"] >= 1
    assert partial.daily_net(0.0) == []

    qp_ok, tp_ok = _build_hft(s_long, exit_bid_sz=500, exit_ask_sz=500)
    out_ok = replay_arm_1m(
        [s_long],
        "A2_ROLLING_CURRENT",
        include_opening=False,
        single_order_per_decision=True,
        q_panels=qp_ok,
        t_panels=tp_ok,
    )
    assert out_ok.incomplete_sessions == ()
    assert out_ok.hft_exit_quote_hits >= 1
    assert out_ok.hft_unpriced_exits == 0
    assert len(out_ok.trades) >= 1


def test_duplicate_and_out_of_order_session_dates_rejected() -> None:
    """Duplicate, out-of-order, or invalid ISO session dates must fail loudly."""
    s0, s1 = _make_synthetic_sessions(n_days=2)
    s_bad = XenonSessionData(date="2026-13-40", total_minutes=390, bars_by_sym=s0.bars_by_sym)
    bad_cases = (
        ([s0, s0], "Duplicate session date"),
        ([s0, s1, s0], "Duplicate session date"),
        ([s1, s0], "Out-of-order session date"),
        ([s_bad], "Invalid session date"),
    )
    for bad_sessions, pattern in bad_cases:
        with pytest.raises(ValueError, match=pattern):
            replay_arm_1m(bad_sessions, "A2_ROLLING_CURRENT")
        with pytest.raises(ValueError, match=pattern):
            replay_5m_standalone(bad_sessions, variant="rolling")
        with pytest.raises(ValueError, match=pattern):
            compute_signal_ic(bad_sessions)
        with pytest.raises(ValueError, match=pattern):
            compute_rank_semis_leader_audit(bad_sessions)


def test_single_order_no_hindsight_fallback_on_future_miss() -> None:
    """In single_order_per_decision mode, a future miss on leg #1 must NOT fall back to leg #2 at m=45."""
    ds = "2026-03-03"
    base_sess = _make_m45_rolling_session(ds, side=1, flat_after_m45=True)
    base_out = replay_arm_1m(
        [base_sess],
        "A2_ROLLING_CURRENT",
        include_opening=False,
        single_order_per_decision=True,
    )
    leg1_sym = next(t.symbol for t in base_out.trades if t.signal_minute == 45)

    # 1. 1m invalid-bracket on leg #1 at m=46 -> NO fallback to leg #2 at m=45.
    brk_sess = _make_m45_rolling_session(ds, side=1, gap_stop_m46_sym=leg1_sym, flat_after_m45=True)
    out_brk = replay_arm_1m(
        [brk_sess],
        "A2_ROLLING_CURRENT",
        include_opening=False,
        single_order_per_decision=True,
    )
    assert out_brk.rejections.get("invalid-bracket", 0) >= 1
    assert not any(t.signal_minute == 45 for t in out_brk.trades)

    # 2. 1m missing-next-open on leg #1 at m=46 -> NO fallback to leg #2 at m=45.
    miss_sess = _make_m45_rolling_session(ds, side=1, drop_minute_by_sym={leg1_sym: {46}}, flat_after_m45=True)
    out_miss = replay_arm_1m(
        [miss_sess],
        "A2_ROLLING_CURRENT",
        include_opening=False,
        single_order_per_decision=True,
    )
    assert out_miss.rejections.get("missing-next-open", 0) >= 1
    assert out_miss.incomplete_sessions == (ds,)
    assert not out_miss.trades

    # 3. HFT 5s future miss (missed-limit and zero-depth at +20s) after valid +2s anchor -> NO fallback at m=45.
    open_ms = _session_open_utc_ms(ds)

    def _build_hft_panels(
        *, miss_mode: str
    ) -> tuple[dict[tuple[str, str], dict[int, HftQuoteBucket5s]], dict[tuple[str, str], dict[int, HftTradeBucket5s]]]:
        qp: dict[tuple[str, str], dict[int, HftQuoteBucket5s]] = {}
        tp: dict[tuple[str, str], dict[int, HftTradeBucket5s]] = {}
        for sym in XENON_CANDIDATE_SYMBOLS:
            for sm in range(45, 389):
                cm = base_sess.bars_by_sym[sym][sm].close
                dec_ms = open_ms + (sm + 1) * 60_000
                for off, is_exec in ((2_000, False), (20_000, True)):
                    b_ms = (((dec_ms + off) - 5_000) // 5_000) * 5_000
                    bid = cm * 0.9999
                    ask = cm * 1.0001
                    asz = 500
                    if sm == 45 and sym == leg1_sym:
                        if is_exec and miss_mode == "missing-quote":
                            continue
                        if is_exec and miss_mode == "missed-limit":
                            bid = cm * 1.0029
                            ask = cm * 1.0031
                        elif is_exec and miss_mode == "zero-depth":
                            asz = 0
                        elif (not is_exec) and miss_mode == "wide-anchor":
                            bid = cm * 0.9990
                            ask = cm * 1.0010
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
            [base_sess],
            "A2_ROLLING_CURRENT",
            include_opening=False,
            single_order_per_decision=True,
            q_panels=qp,
            t_panels=tp,
        )
        assert out_h.rejections.get(expected_rej, 0) >= 1
        assert not any(t.signal_minute == 45 for t in out_h.trades)

    qp, tp = _build_hft_panels(miss_mode="missing-quote")
    unresolved = replay_arm_1m(
        [base_sess],
        "A2_ROLLING_CURRENT",
        include_opening=False,
        single_order_per_decision=True,
        q_panels=qp,
        t_panels=tp,
    )
    assert unresolved.rejections["hft-missing-exec-quote"] >= 1
    assert unresolved.incomplete_sessions == (ds,)

    # Negative control: causal pre-submission wide spread at +2s anchor DOES evaluate leg #2 at m=45.
    qp_wa, tp_wa = _build_hft_panels(miss_mode="wide-anchor")
    out_wa = replay_arm_1m(
        [base_sess],
        "A2_ROLLING_CURRENT",
        include_opening=False,
        single_order_per_decision=True,
        q_panels=qp_wa,
        t_panels=tp_wa,
    )
    assert out_wa.rejections.get("hft-wide-spread", 0) >= 1
    m45_wa = [t for t in out_wa.trades if t.signal_minute == 45]
    assert len(m45_wa) == 1
    assert m45_wa[0].symbol != leg1_sym


def test_incomplete_session_pairing_and_cscv_no_displacement() -> None:
    """Incomplete day in A2 only must pair A2 vs A0, turnover ratio, and CSCV on common complete dates."""
    base = _make_synthetic_sessions(n_days=26)
    a0_base = replay_arm_1m(base, "A0_RETIRE_OFF", include_opening=True)
    a2_base = replay_arm_1m(base, "A2_ROLLING_CURRENT", include_opening=True)

    # Pick a P2_ROLLING trade whose (date, symbol) is NOT held by A0 at an interior minute.
    target = None
    for t in a2_base.trades:
        if t.sleeve != "P2_ROLLING" or t.exit_minute - t.entry_minute < 5:
            continue
        mid_m = t.entry_minute + 2
        held_in_a0 = any(
            a.session_date == t.session_date and a.symbol == t.symbol and a.entry_minute <= mid_m <= a.exit_minute
            for a in a0_base.trades
        )
        if not held_in_a0:
            target = (t.session_date, t.symbol, mid_m)
            break
    assert target is not None
    gap_date, gap_sym, gap_min = target

    mod: list[XenonSessionData] = []
    for sess in base:
        if sess.date == gap_date:
            new_syms = {
                s: ({m: b for m, b in bmap.items() if m != gap_min} if s == gap_sym else bmap)
                for s, bmap in sess.bars_by_sym.items()
            }
            mod.append(XenonSessionData(date=sess.date, total_minutes=sess.total_minutes, bars_by_sym=new_syms))
        else:
            mod.append(sess)

    panel = summarize_panel("PAIRING_TEST", mod, run_loso=False)
    a0_row = panel["arms"]["A0_RETIRE_OFF"]
    a2_row = panel["arms"]["A2_ROLLING_CURRENT"]
    assert a0_row["completeSessions"] == 26
    assert a0_row["incompleteSessionsCount"] == 0
    assert a2_row["completeSessions"] == 25
    assert a2_row["incompleteSessionsCount"] == 1
    assert a2_row["incompleteSessions"] == [gap_date]
    assert a2_row["incrementalVsA0At3bp"]["completePairedSessions"] == 25

    # Exact paired turnover ratio on the 25 common complete dates.
    a0_out = replay_arm_1m(mod, "A0_RETIRE_OFF", include_opening=True)
    a2_out = replay_arm_1m(mod, "A2_ROLLING_CURRENT", include_opening=True)
    paired_dates = [d for d in a0_out.dates if d != gap_date]
    expected_ratio = sum(a2_out.daily_turnover[d] for d in paired_dates) / sum(
        a0_out.daily_turnover[d] for d in paired_dates
    )
    assert math.isclose(a2_row["turnoverMultVsA0"], round(expected_ratio, 3), abs_tol=1e-9)

    # CSCV PBO computes cleanly across common complete dates without length mismatch.
    assert panel["cscvPbo"] is None or (0.0 <= float(panel["cscvPbo"]) <= 1.0)


@pytest.mark.parametrize("minute", [46, 47])
def test_impossible_entry_or_active_prices_invalidate_session(minute: int) -> None:
    day = _make_m45_rolling_session("2026-12-01", flat_after_m45=True)
    bars = day.bars_by_sym["NVDA"]
    bars[minute] = replace(bars[minute], open=math.nan) if minute == 46 else replace(bars[minute], high=0.5, low=1.0)
    out = replay_arm_1m([day], "A2_ROLLING_CURRENT", include_opening=False, single_order_per_decision=True)
    assert out.incomplete_sessions == (day.date,)
    assert out.trades == ()


def test_excluded_symbol_results_use_identical_dates() -> None:
    days = _make_synthetic_sessions(n_days=6)
    del days[0].bars_by_sym["INTC"][138]
    row = summarize_panel("paired", days, run_loso=True)["losoExcludingSymbol"]["NVDA"]
    assert row["completePairedSessions"] == 5
    assert row["a0IncompleteSessionsCount"] == 0
    assert row["a2NetUsdAt3bp"] - row["a0NetUsdAt3bp"] == pytest.approx(row["a2IncrementalUsdAt3bp"], abs=0.01)


@pytest.mark.parametrize("equity", [0, -1, math.nan, math.inf])
def test_invalid_replay_equity(equity: float) -> None:
    with pytest.raises(ValueError, match="equity"):
        replay_arm_1m([], "A2_ROLLING_CURRENT", equity_usd=equity)
    with pytest.raises(ValueError, match="equity"):
        replay_5m_standalone([], variant="rolling", equity_usd=equity)
