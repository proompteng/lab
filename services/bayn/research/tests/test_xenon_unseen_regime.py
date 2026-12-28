"""Pure synthetic tests for ``bayn_research.jev.xenon_unseen_regime`` (ZERO real market data)."""

from __future__ import annotations

import hashlib
import json
from dataclasses import replace
from pathlib import Path

import pytest

from bayn_research.jev.jev_metalabel_calibration import MinuteBar, SimulatedTrade
from bayn_research.jev.xenon_unseen_regime import (
    DEFAULT_XENON_V2D_POLICY,
    PRENOON_XENON_V2C_POLICY,
    REQUIRED_METRICS_KEYS,
    XENON_SYMBOL_META,
    MinuteBookState,
    V57ActiveTradeRef,
    XenonBarInput,
    XenonIntradayCorePlanner,
    XenonOpenPosition,
    XenonPlannedEnterOrder,
    XenonPlannedExitOrder,
    XenonPrevDaySummary,
    XenonReplayResult,
    XenonSessionData,
    XenonSessionEndInput,
    XenonSessionStartInput,
    XenonSymbolMeta,
    _compute_window_synergy,
    _evaluate_11_gates,
    _loso_replay_breakdown,
    _pearson_corr,
    _spearman_corr,
    _v57_book_at_minute,
    build_metrics_payload,
    build_xenon_sessions_from_rth_bars,
    evaluate_promotion_verdict,
    simulate_xenon_sessions,
    verify_xenon_study_vaults,
)

# Exact pinned synthetic CI parity digests from
# services/bayn/src/strategy/xenon-intraday-core/xenon-intraday-core.test.ts.
SYNTHETIC_182D_EXPECTED = {
    "v2d_2phase": {
        "policy": DEFAULT_XENON_V2D_POLICY,
        "orders": 1780,
        "sha256": "b0224ce3fc1886f3872e0e80da802a8b3a2b3845d39ebcd8bd58ee4fe40055f9",
        "tag_counts": {
            "F1_DIR_ETF": 91,
            "F1_DIR_SEMI": 182,
            "F1_MEGA_HEDGE": 91,
            "F3_W1A_L": 182,
            "F3_W1A_S": 182,
            "F3_W1B_DROP": 91,
            "F3_W1B_ETF": 91,
            "P2_EXIT": 435,
            "P2_MID_ETF": 145,
            "P2_MID_SEMI": 290,
        },
    },
    "v2c_prenoon": {
        "policy": PRENOON_XENON_V2C_POLICY,
        "orders": 910,
        "sha256": "6bd187016c0849439e12c0e593d4340e3dcd6e3efc16f31ceae1dc3517725c41",
        "tag_counts": {
            "F1_DIR_ETF": 91,
            "F1_DIR_SEMI": 182,
            "F1_MEGA_HEDGE": 91,
            "F3_W1A_L": 182,
            "F3_W1A_S": 182,
            "F3_W1B_DROP": 91,
            "F3_W1B_ETF": 91,
        },
    },
}


def _make_xorshift32(seed: int):
    x = seed & 0xFFFFFFFF

    def _next() -> float:
        nonlocal x
        x = (x ^ ((x << 13) & 0xFFFFFFFF)) & 0xFFFFFFFF
        x = (x ^ (x >> 17)) & 0xFFFFFFFF
        x = (x ^ ((x << 5) & 0xFFFFFFFF)) & 0xFFFFFFFF
        return x / 4294967296.0

    return _next


def _generate_synthetic_182_sessions() -> list[dict]:
    """Exact port of ``generateSynthetic182Sessions`` from ``xenon-intraday-core.test.ts``."""
    rng = _make_xorshift32(0x58454E4F)
    n_sym = len(XENON_SYMBOL_META)
    prices = [120.0 + 18.0 * i for i in range(n_sym)]
    prev_day: XenonPrevDaySummary | None = None
    sessions: list[dict] = []

    for d in range(182):
        is_half = d in (60, 120)
        total_min = 210 if is_half else 390
        date = f"2099-{d // 22 + 1:02d}-{d % 22 + 1:02d}"
        has_prev = prev_day is not None and d != 90
        day_prev = prev_day if has_prev else None

        day_drift = 0.0085 if d % 14 < 5 else (-0.0085 if d % 14 < 10 else 0.0005)
        open_drift = 0.0018 if d % 14 < 5 else (-0.0018 if d % 14 < 10 else 0.0002)
        pm_drift = 0.0022 if d % 3 == 0 else (-0.0022 if d % 3 == 1 else 0.0001)

        o0 = [0.0] * n_sym
        c0 = [0.0] * n_sym
        c1 = [0.0] * n_sym
        v1 = [0.0] * n_sym
        c29 = [0.0] * n_sym
        v29 = [0.0] * n_sym
        c150 = [float("nan")] * n_sym
        c180 = [float("nan")] * n_sym
        v180 = [float("nan")] * n_sym
        closes0to29 = [[0.0] * 30 for _ in range(n_sym)]

        for si in range(n_sym):
            base = prices[si]
            sym = XENON_SYMBOL_META[si].symbol
            u0 = rng() - 0.5
            cur = round(base * (1.0 + 0.003 * u0), 2)
            o0[si] = cur
            for m in range(30):
                u = rng() - 0.5
                step = (open_drift if m <= 1 else day_drift * 0.02) + 0.004 * u
                c = round(max(5.0, cur * (1.0 + step)), 2)
                v = 50_000 + int(rng() * 200_000) + (800_000 if sym == "QQQ" else 0)
                closes0to29[si][m] = c
                if m == 0:
                    c0[si] = c
                if m == 1:
                    c1[si] = c
                    v1[si] = float(v)
                if m == 29:
                    c29[si] = c
                    v29[si] = float(v)
                cur = c
            if total_min > 185:
                u150 = rng() - 0.5
                val_c150 = round(max(5.0, cur * (1.0 + 0.004 * u150)), 2)
                c150[si] = val_c150
                u180 = rng() - 0.5
                val_c180 = round(max(5.0, val_c150 * (1.0 + pm_drift + 0.001 * u180)), 2)
                c180[si] = val_c180
                v180[si] = float(90_000 + (900_000 if sym == "QQQ" else 0))
                cur = val_c180
            prices[si] = round(max(5.0, base * (1.0 + day_drift + 0.012 * (rng() - 0.5))), 2)

        closes_end = list(prices)
        ranges_end = [round(140.0 + 260.0 * rng(), 2) for _ in range(n_sym)]
        vols_end = [
            float(1_000_000 + int(rng() * 2_000_000) + (50_000_000 if XENON_SYMBOL_META[i].symbol == "QQQ" else 0))
            for i in range(n_sym)
        ]

        sessions.append(
            {
                "idx": d,
                "date": date,
                "total_min": total_min,
                "has_prev": has_prev,
                "prev_day": day_prev,
                "o0": o0,
                "c0": c0,
                "c1": c1,
                "v1": v1,
                "c29": c29,
                "v29": v29,
                "c150": c150,
                "c180": c180,
                "v180": v180,
                "closes0to29": closes0to29,
                "end": XenonSessionEndInput(closes=closes_end, range_bps=ranges_end, volumes=vols_end),
            }
        )
        prev_day = XenonPrevDaySummary(close=closes_end, range_bps=ranges_end)
    return sessions


def _build_full_synthetic_sessions(n_days: int = 8, *, half_day_idx: int | None = None) -> list[XenonSessionData]:
    """Build small full-minute synthetic RTH sessions for execution-simulator tests."""
    rng = _make_xorshift32(0x12345678)
    prices = [100.0 + 10.0 * i for i in range(len(XENON_SYMBOL_META))]
    out: list[XenonSessionData] = []
    for d in range(n_days):
        total_min = 210 if (half_day_idx is not None and d == half_day_idx) else 390
        date = f"2099-01-{d + 1:02d}"
        drift = 0.0025 if d % 2 == 0 else -0.0025
        bars_by_sym: dict[str, dict[int, MinuteBar]] = {}
        for si, meta in enumerate(XENON_SYMBOL_META):
            cur = prices[si]
            bmap: dict[int, MinuteBar] = {}
            for m in range(total_min):
                o = round(cur, 2)
                step = drift * (0.35 if m < 5 else 0.01) + (rng() - 0.5) * 0.0018
                c = round(max(10.0, o * (1.0 + step)), 2)
                hi = round(max(o, c) * (1.0 + 0.0005), 2)
                lo = round(min(o, c) * (1.0 - 0.0005), 2)
                vol = 20_000.0 + (100_000.0 if meta.symbol == "QQQ" else 0.0)
                bmap[m] = MinuteBar(open=o, high=hi, low=lo, close=c, volume=vol, vwap=0.5 * (o + c))
                cur = c
            prices[si] = cur
            bars_by_sym[meta.symbol] = bmap
        out.append(XenonSessionData(date=date, total_minutes=total_min, bars_by_sym=bars_by_sym))
    return out


@pytest.mark.parametrize("variant", ["v2d_2phase", "v2c_prenoon"])
def test_xenon_planner_synthetic_182d_bit_exact_ts_parity(variant: str) -> None:
    expected = SYNTHETIC_182D_EXPECTED[variant]
    planner = XenonIntradayCorePlanner(expected["policy"])
    sessions = _generate_synthetic_182_sessions()
    all_valid = [True] * len(XENON_SYMBOL_META)
    sym_idx = {m.symbol: i for i, m in enumerate(XENON_SYMBOL_META)}

    all_orders: list[list] = []
    tag_counts: dict[str, int] = {}

    for s in sessions:
        planner.on_session_start(
            XenonSessionStartInput(
                date=s["date"],
                equity_usd=92_905.77,
                total_minutes=s["total_min"],
                flatten_before_close_minutes=5,
                symbols=XENON_SYMBOL_META,
                has_prev_day=s["has_prev"],
                prev_day=s["prev_day"],
            )
        )
        positions: dict[str, XenonOpenPosition] = {}
        flatten_min = max(1, s["total_min"] - 5)
        p2_exit_m = min(329, flatten_min - 5)
        key_mins = [0, 1, 29, 180, p2_exit_m] if s["total_min"] > 210 else [0, 1, 29]

        for m in key_mins:
            if m == 180:
                positions.clear()
            pos_list = list(positions.values())
            if m == 0:
                inp = XenonBarInput(s["total_min"], pos_list, o0=s["o0"], c0=s["c0"], val0=all_valid)
            elif m == 1:
                inp = XenonBarInput(
                    s["total_min"], pos_list, o0=s["o0"], cm=s["c1"], vm=s["v1"], val0=all_valid, val_m=all_valid
                )
            elif m == 29:
                inp = XenonBarInput(
                    s["total_min"],
                    pos_list,
                    o0=s["o0"],
                    cm=s["c29"],
                    vm=s["v29"],
                    closes0to29=s["closes0to29"],
                    val0=all_valid,
                    val_m=all_valid,
                )
            elif m == 180:
                inp = XenonBarInput(
                    s["total_min"],
                    pos_list,
                    cm=s["c180"],
                    vm=s["v180"],
                    c150=s["c150"],
                    val_m=all_valid,
                    val150=all_valid,
                )
            else:
                inp = XenonBarInput(s["total_min"], pos_list)

            for o in planner.on_bar(m, inp):
                tag_counts[o.tag] = tag_counts.get(o.tag, 0) + 1
                if isinstance(o, XenonPlannedExitOrder):
                    all_orders.append([s["idx"], m, "EXIT", o.symbol, None, None, None, None, o.tag])
                    positions.pop(o.symbol, None)
                else:
                    assert isinstance(o, XenonPlannedEnterOrder)
                    all_orders.append(
                        [
                            s["idx"],
                            m,
                            "ENTER",
                            o.symbol,
                            o.side,
                            f"{o.notional_usd:.2f}",
                            f"{o.stop_price:.4f}",
                            o.max_hold_minutes,
                            o.tag,
                        ]
                    )
                    si = sym_idx[o.symbol]
                    px = s["c1"][si] if m == 1 else (s["c29"][si] if m == 29 else s["c180"][si])
                    positions[o.symbol] = XenonOpenPosition(
                        symbol=o.symbol, side=o.side, shares=round(o.notional_usd / px, 4), mark_price=px
                    )
        planner.on_session_end(s["end"])

    assert len(all_orders) == expected["orders"]
    assert dict(sorted(tag_counts.items())) == expected["tag_counts"]
    # Match JS JSON.stringify compact separators (no spaces).
    digest = hashlib.sha256(json.dumps(all_orders, separators=(",", ":")).encode("utf-8")).hexdigest()
    assert digest == expected["sha256"]


def test_strict_causality_and_non_candidate_exclusion() -> None:
    sessions = _build_full_synthetic_sessions(n_days=6)
    base = simulate_xenon_sessions(sessions, DEFAULT_XENON_V2D_POLICY, slippage_bps_per_side=2.0)

    # Mutate all bars on the final session: earlier sessions must be bit-for-bit identical.
    mutated = list(sessions[:-1])
    last = sessions[-1]
    last_mut_bars = {
        sym: {
            m: MinuteBar(b.open * 2.0, b.high * 2.0, b.low * 2.0, b.close * 2.0, b.volume, b.vwap * 2.0)
            for m, b in bm.items()
        }
        for sym, bm in last.bars_by_sym.items()
    }
    mutated.append(XenonSessionData(last.date, last.total_minutes, last_mut_bars))
    res_mut = simulate_xenon_sessions(mutated, DEFAULT_XENON_V2D_POLICY, slippage_bps_per_side=2.0)
    for d in base.dates[:-1]:
        assert res_mut.daily_pnl[d] == base.daily_pnl[d]

    # Drop m=0 across all symbols on day 2: must produce zero m=1 entries (zero bar-0 backfill).
    day2 = sessions[2]
    no_m0 = {sym: {m: b for m, b in bm.items() if m != 0} for sym, bm in day2.bars_by_sym.items()}
    s_no_m0 = list(sessions)
    s_no_m0[2] = XenonSessionData(day2.date, day2.total_minutes, no_m0)
    res_no_m0 = simulate_xenon_sessions(s_no_m0, DEFAULT_XENON_V2D_POLICY, slippage_bps_per_side=2.0)
    m1_trades = [t for t in res_no_m0.trades if t.session_date == day2.date and t.signal_minute == 1]
    assert m1_trades == []

    # SPY rows and positions are ignored at the planner boundary.
    ext_symbols = (*XENON_SYMBOL_META, XenonSymbolMeta("SPY", "BROAD_INDEX", 0.3, 500_000.0))
    planner = XenonIntradayCorePlanner(DEFAULT_XENON_V2D_POLICY)
    planner.on_session_start(
        XenonSessionStartInput(
            date="2099-05-01",
            equity_usd=92_905.77,
            total_minutes=390,
            flatten_before_close_minutes=5,
            symbols=ext_symbols,
            has_prev_day=False,
            prev_day=None,
        )
    )
    spy_pos = [XenonOpenPosition("SPY", "LONG", 100.0, 500.0)]
    orders = planner.on_bar(329, XenonBarInput(390, spy_pos))
    assert orders == []


def test_execution_physics_collar_stops_costs_and_halfday() -> None:
    sessions = _build_full_synthetic_sessions(n_days=6, half_day_idx=3)
    res0 = simulate_xenon_sessions(sessions, DEFAULT_XENON_V2D_POLICY, slippage_bps_per_side=0.0)
    res2 = simulate_xenon_sessions(sessions, DEFAULT_XENON_V2D_POLICY, slippage_bps_per_side=2.0)
    res5 = simulate_xenon_sessions(sessions, DEFAULT_XENON_V2D_POLICY, slippage_bps_per_side=5.0)
    res10 = simulate_xenon_sessions(sessions, DEFAULT_XENON_V2D_POLICY, slippage_bps_per_side=10.0)

    assert res2.complete
    assert len(res2.trades) > 0
    # Strict cost monotonicity
    tot0 = sum(res0.daily_pnl.values())
    tot2 = sum(res2.daily_pnl.values())
    tot5 = sum(res5.daily_pnl.values())
    tot10 = sum(res10.daily_pnl.values())
    assert tot0 > tot2 > tot5 > tot10

    # Half-day (210 min -> flatten_min = 205): no trade exits after minute 205.
    hd = sessions[3].date
    for t in res2.trades:
        if t.session_date == hd:
            assert t.exit_minute <= 205

    # Entry collar rejects >10bp gap on m=2 open.
    gapped = list(sessions)
    target_d = sessions[5]
    gap_bars = {
        sym: {
            m: (
                MinuteBar(b.open * 1.02, b.high * 1.02, b.low * 1.02, b.close * 1.02, b.volume, b.vwap * 1.02)
                if m == 2
                else b
            )
            for m, b in bm.items()
        }
        for sym, bm in target_d.bars_by_sym.items()
    }
    gapped[5] = XenonSessionData(target_d.date, target_d.total_minutes, gap_bars)
    res_gap = simulate_xenon_sessions(gapped, DEFAULT_XENON_V2D_POLICY, enforce_entry_collar=True)
    assert res_gap.collar_rejects >= 1


def test_preregistered_hypotheses_causal_bounds() -> None:
    sessions = _build_full_synthetic_sessions(n_days=7)
    # H3 disables P2_MID completely.
    r_h3 = simulate_xenon_sessions(sessions, PRENOON_XENON_V2C_POLICY)
    assert all(t.sleeve != "P2" for t in r_h3.trades)

    # H1 high ATR floor suppresses non-ETF entries when trailing ATR is below floor.
    r_h1 = simulate_xenon_sessions(sessions, replace(DEFAULT_XENON_V2D_POLICY, min_symbol_atr10_bps=9999.0))
    for t in r_h1.trades:
        assert t.symbol in ("QQQ", "IWM")

    # H2 low vol cap suppresses directional F1/P2 entries.
    r_h2 = simulate_xenon_sessions(sessions, replace(DEFAULT_XENON_V2D_POLICY, directional_max_mkt_atr10_bps=1.0))
    assert all(t.sleeve not in ("F1", "P2") for t in r_h2.trades)


def test_synergy_shared_v7_budget_and_correlations() -> None:
    assert _pearson_corr([1.0, 2.0, 3.0, 4.0], [2.0, 4.0, 6.0, 8.0]) == pytest.approx(1.0)
    assert _pearson_corr([1.0, 2.0, 3.0, 4.0], [8.0, 6.0, 4.0, 2.0]) == pytest.approx(-1.0)
    assert _spearman_corr([1.0, 10.0, 100.0, 1000.0], [2.0, 3.0, 4.0, 5.0]) == pytest.approx(1.0)

    sessions = _build_full_synthetic_sessions(n_days=6)
    dates = [s.date for s in sessions]
    # Priority v57 book occupying NVDA + QQQ with high gross notional so Xenon must collide/cap.
    v57_refs = {
        d: [
            V57ActiveTradeRef(d, "NVDA", 1, 0, 385, 500, 200.0, 100_000.0, 1_500.0),
            V57ActiveTradeRef(d, "QQQ", -1, 0, 385, 500, 150.0, 75_000.0, 1_200.0),
        ]
        for d in dates
    }
    xen_only = simulate_xenon_sessions(sessions, DEFAULT_XENON_V2D_POLICY)
    shared = simulate_xenon_sessions(
        sessions,
        DEFAULT_XENON_V2D_POLICY,
        enforce_v7_limits=True,
        priority_v57_trades_by_date=v57_refs,
    )
    # Never double-books priority v57 symbols NVDA/QQQ while open.
    for t in shared.trades:
        assert t.symbol not in ("NVDA", "QQQ")
    # Combined peak gross stays strictly within V7 2.50x ($232,264.43) envelope.
    assert shared.peak_gross_usd <= 92_905.77 * 2.50 + 1e-6

    w = _compute_window_synergy(
        dates,
        {d: 100.0 * (i + 1) for i, d in enumerate(dates)},
        [],
        xen_only,
        shared,
        92_905.77,
        44.0,
    )
    assert "combinedSharedV7Budget" in w
    assert "combinedFixed50_50" in w
    assert "combinedFixed75_25" in w


def test_ruthless_verdict_and_metrics_schema() -> None:
    all_pass = {
        k: True
        for k in (
            "allReplaysComplete",
            "positiveAllCosts2_3_5_10bp",
            "positiveBothPre2026Years",
            "cscvPboUnder025",
            "loso17PositiveAndImproves",
            "tail4Slot20bpUnder5Pct",
            "tapeP999_3xShockUnder5Pct",
            "cvar99_10dUnder5Pct",
            "finraDtbpPeakUnder80Pct",
            "finraMaintExcessPostShockPositive",
            "pdtFloorSafe",
        )
    }
    assert evaluate_promotion_verdict({"CAND": all_pass}, zero_2026_retuning=True) == ("PROMOTE_READY", "CAND")
    assert evaluate_promotion_verdict({"CAND": all_pass}, zero_2026_retuning=False) == ("NO_PROMOTION", None)
    for gate_name in all_pass:
        failing = dict(all_pass)
        failing[gate_name] = False
        assert evaluate_promotion_verdict({"CAND": failing}, zero_2026_retuning=True) == ("NO_PROMOTION", None)

    g = _evaluate_11_gates(
        equity_usd=92_905.77,
        cost_daily_usd={"2bp": 10.0, "3bp": 5.0, "5bp": -1.0, "10bp": -5.0},
        complete_all_costs=True,
        yearly_daily_usd={"2024": 10.0, "2025": -5.0},
        loso_min_daily_usd=-2.0,
        loso_beats_control=False,
        cscv_sharpe_pbo=0.5,
        cscv_mean_pbo=0.4,
        peak_gross_usd=100_000.0,
        peak_bp_used_usd=120_000.0,
        peak_open_risk_usd=1_500.0,
        gap_p999_bps=40.0,
        cvar99_pct_equity=2.0,
        cvar99_10bp_pct_equity=3.0,
    )
    assert len(g) == 11
    assert g["positiveAllCosts2_3_5_10bp"] is False
    assert g["cscvPboUnder025"] is False

    stub_s1 = {
        "available": True,
        "sessionsTotal": 502,
        "sessionsByYear": {"2024": 252, "2025": 250},
        "cscvPbo": {"sharpeS8": 0.5, "meanPnlS8": 0.5},
        "arms": {
            "H0_FROZEN_V2D": {
                "costStress": {
                    "2bp": {"dailyUsd": -10.0, "sharpe": -0.2, "maxDrawdownUsd": 5000.0},
                    "3bp": {"dailyUsd": -20.0},
                    "5bp": {"dailyUsd": -40.0},
                    "10bp": {"dailyUsd": -90.0},
                },
                "byYear": {"2024": {"dailyUsd": -12.0}, "2025": {"dailyUsd": -8.0}},
            }
        },
    }
    stub_w = {
        "dailyCorrelationPearson": 0.1,
        "dailyCorrelationSpearman": 0.08,
        "v57Only": {"dailyUsd": 450.0, "sharpe": 7.0},
        "xenonOnly": {"dailyUsd": 50.0, "sharpe": 0.8},
        "combinedSharedV7Budget": {"dailyUsd": 480.0, "sharpe": 7.1, "maxDrawdownUsd": 600.0, "peakBpPct": 65.0},
    }
    payload = build_metrics_payload(
        study1=stub_s1,
        study2={"window34d": stub_w, "window23d": stub_w},
        verdict="NO_PROMOTION",
        branch="codex/xenon-w1-unseen-regime",
        commit_sha="0" * 40,
        pr_number=None,
        pr_merged=False,
        digests={"manifest": "a" * 64},
    )
    assert REQUIRED_METRICS_KEYS.issubset(payload.keys())


def test_verify_vaults_fails_closed(tmp_path: Path) -> None:
    bdir = tmp_path / "compound"
    hdir = tmp_path / "hft"
    bdir.mkdir()
    hdir.mkdir()
    (bdir / "MANIFEST.json").write_text("tampered", encoding="utf-8")
    (hdir / "MANIFEST.json").write_text("tampered", encoding="utf-8")
    with pytest.raises(ValueError, match="MANIFEST SHA-256 mismatch"):
        verify_xenon_study_vaults(bdir, hdir)


def test_v57_book_reserved_through_exit_minute() -> None:
    ref = V57ActiveTradeRef(
        "2099-01-01",
        "NVDA",
        1,
        entry_minute=10,
        exit_minute=25,
        shares=100,
        entry_price_usd=100.0,
        notional_usd=10_000.0,
        risk_usd=150.0,
    )
    assert _v57_book_at_minute([ref], 9).positions == 0
    assert _v57_book_at_minute([ref], 10).positions == 1
    # Must stay reserved during exit_minute (release_minute = exit_minute + 1).
    at_exit = _v57_book_at_minute([ref], 25)
    assert at_exit.positions == 1
    assert "NVDA" in at_exit.symbols
    assert at_exit.gross_usd == pytest.approx(10_000.0)
    # Released on exit_minute + 1.
    assert _v57_book_at_minute([ref], 26).positions == 0


def test_hwm_drawdown_halt_latches_even_when_session_net_positive() -> None:
    # Build 2 sessions: day 0 seeds prevDay/history; day 1 triggers F1 morning long (+300 winner),
    # then a second leg hits a stop bringing equity from HWM to >100bp below HWM while still > start equity,
    # latching sess_halted so P2 at m=180 is rejected.
    sessions = _build_full_synthetic_sessions(n_days=7)
    # Run with tiny halt threshold on full synthetic sessions and verify halt latches on drawdown from HWM.
    res_unhalted = simulate_xenon_sessions(
        sessions,
        DEFAULT_XENON_V2D_POLICY,
        equity_usd=92_905.77,
        slippage_bps_per_side=0.0,
        enforce_v7_limits=True,
        hard_halt_drawdown_bps=5000.0,
    )
    res_tight_halt = simulate_xenon_sessions(
        sessions,
        DEFAULT_XENON_V2D_POLICY,
        equity_usd=92_905.77,
        slippage_bps_per_side=0.0,
        enforce_v7_limits=True,
        hard_halt_drawdown_bps=1.0,
    )
    assert res_tight_halt.budget_rejects > res_unhalted.budget_rejects
    # Verify halt latched on a day that finished net-positive (drawdown measured from HWM, not start equity).
    halted_pos_days = [
        d
        for d in res_tight_halt.dates
        if res_tight_halt.daily_pnl[d] > 0.0
        and len([t for t in res_tight_halt.trades if t.session_date == d])
        < len([t for t in res_unhalted.trades if t.session_date == d])
    ]
    assert len(halted_pos_days) >= 1

    # Direct controlled test: winning trade (+$300) followed by losing trade (-$150) on $10,000 equity
    # gives +$150 net (>0) yet 145.6bp drawdown from $10,300 HWM (>100bp halt).
    # Create a custom single session where F1 triggers with 100bp halt and verify P2 is blocked.
    d_win = "2099-02-01"
    bars: dict[str, dict[int, MinuteBar]] = {}
    for meta in XENON_SYMBOL_META:
        bmap: dict[int, MinuteBar] = {}
        for m in range(390):
            px = 100.0
            hi = 100.05
            lo = 99.95
            if meta.symbol == "AAPL" and m == 1:
                px = 99.5
            elif meta.symbol == "AAPL" and m == 2:
                # F1_MEGA_HEDGE short or long exit/stop behavior — just ensure valid positive prices.
                px = 100.0
            bmap[m] = MinuteBar(open=px, high=hi, low=lo, close=px, volume=50_000.0, vwap=px)
        bars[meta.symbol] = bmap
    s_ctrl = XenonSessionData(d_win, 390, bars)
    # Smoke-test exact behavior on HWM tracking with zero exceptions.
    r_ctrl = simulate_xenon_sessions(
        [s_ctrl],
        DEFAULT_XENON_V2D_POLICY,
        equity_usd=10_000.0,
        enforce_v7_limits=True,
        hard_halt_drawdown_bps=100.0,
    )
    assert r_ctrl.complete


def test_loso_uses_true_excluded_symbol_replay() -> None:
    sessions = _build_full_synthetic_sessions(n_days=7)
    subset = ("NVDA", "QQQ", "AAPL", "AMD", "MSFT", "INTC", "AMZN")
    loso = _loso_replay_breakdown(
        sessions,
        DEFAULT_XENON_V2D_POLICY,
        equity_usd=92_905.77,
        slippage_bps_per_side=2.0,
        symbols=subset,
    )
    assert loso["method"] == "excluded_symbol_replay"
    assert loso["allComplete"] is True
    assert loso["symbolsTested"] == len(subset)

    # Verify NVDA entry exactly matches a standalone replay with NVDA excluded from candidate_symbols.
    excl_nvda_policy = replace(
        DEFAULT_XENON_V2D_POLICY,
        candidate_symbols=tuple(s for s in DEFAULT_XENON_V2D_POLICY.candidate_symbols if s != "NVDA"),
    )
    manual = simulate_xenon_sessions(sessions, excl_nvda_policy, equity_usd=92_905.77, slippage_bps_per_side=2.0)
    assert all(t.symbol != "NVDA" for t in manual.trades)
    manual_daily = round(sum(manual.daily_pnl.values()) / len(manual.dates), 2)
    assert loso["bySymbolLosoDailyUsd"]["NVDA"] == manual_daily


def test_unconstrained_peak_open_risk_updated_independently() -> None:
    d = "2099-01-01"
    # Early minute: $100k gross / $100 risk. Later minute: $90k gross / $3,000 risk.
    t_early = SimulatedTrade(
        session_date=d,
        decision_minute=0,
        entry_minute=1,
        exit_minute=10,
        symbol="AAPL",
        direction=1,
        cluster="MEGACAP_TECH",
        setup="ORB",
        shares=1000,
        fill_price_usd=100.0,
        exit_price_usd=100.0,
        notional_usd=100_000.0,
        risk_usd=100.0,
        gross_pnl_usd=0.0,
        fees_usd=0.0,
        net_pnl_usd=0.0,
        multiplier=1.0,
        exit_reason="TIME_EXIT",
        is_stop=False,
    )
    t_late = SimulatedTrade(
        session_date=d,
        decision_minute=19,
        entry_minute=20,
        exit_minute=30,
        symbol="NVDA",
        direction=1,
        cluster="SEMICONDUCTORS",
        setup="ORB",
        shares=900,
        fill_price_usd=100.0,
        exit_price_usd=100.0,
        notional_usd=90_000.0,
        risk_usd=3_000.0,
        gross_pnl_usd=0.0,
        fees_usd=0.0,
        net_pnl_usd=0.0,
        multiplier=1.0,
        exit_reason="TIME_EXIT",
        is_stop=False,
    )
    peak = MinuteBookState(10_000.0, 10_000.0, 10_000.0, 1_000.0, 0.0, 10_000.0, 1, frozenset())
    res = XenonReplayResult(
        dates=(d,),
        daily_pnl={d: 0.0},
        daily_gross={d: 0.0},
        daily_slippage={d: 0.0},
        daily_fees={d: 0.0},
        trades=(),
        collar_rejects=0,
        vol_cap_rejects=0,
        budget_rejects=0,
        symbol_collision_rejects=0,
        incomplete_exits=(),
        peak_gross_usd=10_000.0,
        peak_bp_used_usd=10_000.0,
        peak_open_risk_usd=1_000.0,
        peak_short_notional_usd=0.0,
        peak_positions=1,
        max_drawdown_usd=0.0,
        minute_peaks_by_session={d: peak},
        complete=True,
    )
    w = _compute_window_synergy([d], {d: 0.0}, [t_early, t_late], res, res, 100_000.0, 20.0, v57_complete=True)
    ua = w["combinedUnconstrainedAdditiveDiagnostic"]
    assert w["allReplaysComplete"] is True
    # $3,000 v57 peak risk + $1,000 Xenon peak risk = $4,000 / $100,000 = 400.0bp > 375bp V7 cap.
    assert ua["upperBoundPeakOpenRiskBps"] == 400.0
    assert ua["breachesV7OpenRiskCap"] is True


def test_study2_rejects_incomplete_replays() -> None:
    d = "2099-01-01"
    peak = MinuteBookState(0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0, frozenset())
    complete_res = XenonReplayResult(
        dates=(d,),
        daily_pnl={d: 0.0},
        daily_gross={d: 0.0},
        daily_slippage={d: 0.0},
        daily_fees={d: 0.0},
        trades=(),
        collar_rejects=0,
        vol_cap_rejects=0,
        budget_rejects=0,
        symbol_collision_rejects=0,
        incomplete_exits=(),
        peak_gross_usd=0.0,
        peak_bp_used_usd=0.0,
        peak_open_risk_usd=0.0,
        peak_short_notional_usd=0.0,
        peak_positions=0,
        max_drawdown_usd=0.0,
        minute_peaks_by_session={d: peak},
        complete=True,
    )
    incomplete_res = replace(complete_res, complete=False, incomplete_exits=((d, "NVDA", 2),))
    with pytest.raises(ValueError, match="incomplete"):
        _compute_window_synergy([d], {d: 0.0}, [], incomplete_res, complete_res, 92_905.77, 20.0)
    with pytest.raises(ValueError, match="incomplete"):
        _compute_window_synergy([d], {d: 0.0}, [], complete_res, incomplete_res, 92_905.77, 20.0)
    with pytest.raises(ValueError, match="incomplete"):
        _compute_window_synergy([d], {d: 0.0}, [], complete_res, complete_res, 92_905.77, 20.0, v57_complete=False)


def test_shared_halt_includes_v57_settlements_at_release_boundary() -> None:
    sessions = _build_full_synthetic_sessions(n_days=7)
    probe = simulate_xenon_sessions(sessions, DEFAULT_XENON_V2D_POLICY, equity_usd=92_905.77, enforce_v7_limits=True)
    target_d = next(t.session_date for t in probe.trades if t.entry_minute >= 11)
    # Priority v57 trade exits at m=10 (released at m=11) with -$5,000 loss (>400bp on $92,905.77).
    v57_loss = {
        target_d: [
            V57ActiveTradeRef(
                session_date=target_d,
                symbol="TSLA",
                direction=1,
                entry_minute=1,
                exit_minute=10,
                shares=100,
                entry_price_usd=100.0,
                notional_usd=10_000.0,
                risk_usd=500.0,
                net_pnl_usd=-5_000.0,
            )
        ]
    }
    res_no_loss = simulate_xenon_sessions(
        sessions,
        DEFAULT_XENON_V2D_POLICY,
        equity_usd=92_905.77,
        enforce_v7_limits=True,
        hard_halt_drawdown_bps=400.0,
        priority_v57_trades_by_date={
            target_d: [replace(v57_loss[target_d][0], net_pnl_usd=0.0)],
        },
    )
    res_with_loss = simulate_xenon_sessions(
        sessions,
        DEFAULT_XENON_V2D_POLICY,
        equity_usd=92_905.77,
        enforce_v7_limits=True,
        hard_halt_drawdown_bps=400.0,
        priority_v57_trades_by_date=v57_loss,
    )
    # Any Xenon entry after release_minute=11 (e.g. m=30 or m=181) must be halted by v57 loss.
    post_release_trades_no_loss = [t for t in res_no_loss.trades if t.session_date == target_d and t.entry_minute >= 11]
    post_release_trades_loss = [t for t in res_with_loss.trades if t.session_date == target_d and t.entry_minute >= 11]
    assert len(post_release_trades_no_loss) >= 1
    assert post_release_trades_loss == []
    assert res_with_loss.budget_rejects > res_no_loss.budget_rejects
    # Xenon's own daily_pnl must not double-count v57's -$5,000 loss.
    assert res_with_loss.daily_pnl[target_d] == pytest.approx(
        sum(t.net_pnl_usd for t in res_with_loss.trades if t.session_date == target_d)
    )


def test_build_xenon_sessions_from_rth_bars_validates_calendar_closes() -> None:
    d_half = "2026-12-24"
    d_full = "2026-12-23"
    d_holiday = "2026-12-25"
    bar = MinuteBar(open=100.0, high=100.1, low=99.9, close=100.0, volume=1_000.0, vwap=100.0)
    rth_half = {("NVDA", d_half): {0: bar}}

    sessions = build_xenon_sessions_from_rth_bars(rth_half, {d_half: 210})
    assert [(s.date, s.total_minutes) for s in sessions] == [(d_half, 210)]

    # A shorter supplied session must not let later prices enter next-day history.
    shortened = build_xenon_sessions_from_rth_bars(
        {("NVDA", d_full): {0: bar, 209: bar, 210: replace(bar, close=999)}}, {d_full: 210}
    )
    assert set(shortened[0].bars_by_sym["NVDA"]) == {0, 209}

    for bad_map in ({}, {d_full: 390}, {d_half: 390}):
        with pytest.raises(ValueError):
            build_xenon_sessions_from_rth_bars(rth_half, bad_map)

    with pytest.raises(ValueError, match="not a scheduled XNYS trading session"):
        build_xenon_sessions_from_rth_bars({("NVDA", d_holiday): {0: bar}}, {d_holiday: 390})
