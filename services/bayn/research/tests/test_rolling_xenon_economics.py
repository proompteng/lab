"""Synthetic unit, parity, zero-lookahead, and determinism tests for rolling_xenon_economics."""

from __future__ import annotations

import copy
import json
import math
from datetime import date, timedelta
from pathlib import Path

import pytest

from bayn_research.jev.hft_ofi_microstructure import HftQuoteBucket5s, HftTradeBucket5s
from bayn_research.jev.jev_metalabel_calibration import MinuteBar
from bayn_research.jev.rolling_xenon_economics import (
    ARM_NAMES,
    DEFAULT_EQUITY_USD,
    RollingXenonSessionReturn,
    _session_open_utc_ms,
    _try_hft_entry,
    circular_block_bootstrap_ci,
    compute_dec23_and_jev_breakeven,
    deflated_sharpe_ratio,
    estimate_rolling_xenon_edge,
    evaluate_rolling_xenon_cost_shadow,
    is_rolling_xenon_minute,
    max_rolling_xenon_minute_exclusive,
    paired_block_sign_flip_p,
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
    anchor_b = ((dec_ms + 2_000) // 5_000) * 5_000
    exec_b = ((dec_ms + 20_000) // 5_000) * 5_000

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
            b_ms = ((dec_ms + off) // 5_000) * 5_000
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
        # Tight 2bp spread at m=60 and later rolling windows -> must evaluate and fill m=60 with zero missing quotes.
        for sm in range(60, 329, 15):
            cm = sess.bars_by_sym[sym][sm].close
            _put_q(sym, sm, cm * 0.9999, cm * 1.0001)

    out = replay_arm_1m(sessions, "A2_ROLLING_CURRENT", include_opening=False, q_panels=q_panels, t_panels=t_panels)
    assert out.rejections.get("hft-wide-spread", 0) >= 1
    assert out.rejections.get("hft-missing-anchor-quote", 0) == 0
    assert any(t.signal_minute == 60 for t in out.trades)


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
    assert "dec23AndJevBreakEven" in p1
    assert "rollingDecomposition" in p1
    assert "signalIc" in p1
    assert set(p1["losoExcludingSymbol"].keys()) == {"NVDA", "SMH", "INTC", "AVGO", "QQQ"}
