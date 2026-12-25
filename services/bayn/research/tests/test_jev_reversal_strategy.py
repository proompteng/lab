from __future__ import annotations

import json
from pathlib import Path

import pytest

from bayn_research.jev.reversal_strategy import (
    MARKET_NEUTRAL_200_REVERSAL_POLICY,
    MARKET_NEUTRAL_OPEN_CLOSE_POLICY,
    MICROS,
    V52_CANDIDATE_SYMBOLS,
    V52_STRICT_REVERSAL_POLICY,
    EodOverextensionPolicy,
    FailedBreakoutSweepPolicy,
    MinuteBar,
    OpeningGapPolicy,
    ReversalPolicy,
    bootstrap_daily_summary,
    calculate_exact_equity_fees_micros,
    run_reversal_backtest,
    run_self_test,
    select_eod_overextension_candidates,
    select_failed_breakout_sweep_candidates,
    select_opening_gap_candidates,
    simulate_session,
)

UNIVERSE_12 = V52_CANDIDATE_SYMBOLS[:12]


def _bar(m: int, o: int, h: int, lo: int, c: int, v: int = 10_000) -> MinuteBar:
    return MinuteBar(m, o, h, lo, c, v)


def test_self_test_passes() -> None:
    st = run_self_test()
    assert st["passed"] is True
    assert all(st["checks"].values())


def test_policy_presets_and_hash_determinism() -> None:
    # Must match TypeScript v52StrictReversalPolicyHash bit-for-bit.
    assert (
        V52_STRICT_REVERSAL_POLICY.policy_hash() == "53bebcd6b7ad2a674f9af362ac5956754d2022437c16f6ff482b44e4d4fe8510"
    )
    assert len(V52_STRICT_REVERSAL_POLICY.policy_hash()) == 64
    assert MARKET_NEUTRAL_200_REVERSAL_POLICY.opening_gap.max_gross_weight_bps == 20_000
    assert MARKET_NEUTRAL_200_REVERSAL_POLICY.failed_breakout_sweep.max_gross_weight_bps == 15_000
    assert MARKET_NEUTRAL_OPEN_CLOSE_POLICY.failed_breakout_sweep.enabled is False


def test_opening_gap_balanced_cluster_cap_and_missing_prior() -> None:
    gaps = [-5.0, -2.0, -4.0, 4.0, 3.0, -3.0, 2.0, 1.0, 0.0, 0.5, -0.5, 5.0]
    trig: dict[str, dict[int, MinuteBar]] = {}
    prior: dict[str, int] = {}
    for sym, g in zip(UNIVERSE_12, gaps, strict=True):
        op = round((100.0 + g) * MICROS)
        trig[sym] = {0: _bar(0, op, op + 500_000, op - 500_000, op)}
        prior[sym] = 100 * MICROS

    assert select_opening_gap_candidates({}, trig, 385, V52_STRICT_REVERSAL_POLICY) == []
    cands = select_opening_gap_candidates(prior, trig, 385, V52_STRICT_REVERSAL_POLICY)
    assert [f"{c.side}:{c.symbol}:{c.entry_minute}:{c.max_exit_minute}" for c in cands] == [
        "LONG:AAPL:2:15",
        "LONG:AMZN:2:15",
        "SHORT:MU:2:15",
        "SHORT:AVGO:2:15",
    ]

    # Tied gap scores must still yield disjoint long/short symbols.
    tied_trig = {sym: {0: _bar(0, 100 * MICROS, 100_500_000, 99_500_000, 100 * MICROS)} for sym in UNIVERSE_12}
    tied_cands = select_opening_gap_candidates(prior, tied_trig, 385, V52_STRICT_REVERSAL_POLICY)
    assert len(tied_cands) == 4
    assert len({c.symbol for c in tied_cands}) == 4

    oversized = ReversalPolicy(opening_gap=OpeningGapPolicy(pairs_per_side=7))
    assert select_opening_gap_candidates(prior, tied_trig, 385, oversized) == []
    assert select_opening_gap_candidates(prior, trig, 385, V52_STRICT_REVERSAL_POLICY, extra_delay_minutes=13) == []


def test_failed_breakout_sweep_breadth_wick_and_causality() -> None:
    def make_map(syms: tuple[str, ...], wick_low: int) -> dict[str, dict[int, MinuteBar]]:
        out: dict[str, dict[int, MinuteBar]] = {}
        for sym in syms:
            m = {k: _bar(k, 100 * MICROS, 100_100_000, 99_900_000, 100 * MICROS) for k in range(60)}
            m[60] = _bar(60, 99_950_000, 100_050_000, wick_low, 99_950_000)
            out[sym] = m
        return out

    assert (
        select_failed_breakout_sweep_candidates(60, make_map(("NVDA",), 99_600_000), 385, V52_STRICT_REVERSAL_POLICY)
        == []
    )
    dual = select_failed_breakout_sweep_candidates(
        60, make_map(("NVDA", "AMD"), 99_600_000), 385, V52_STRICT_REVERSAL_POLICY
    )
    assert [f"{c.side}:{c.symbol}:{c.entry_minute}:{c.max_exit_minute}" for c in dual] == [
        "LONG:AMD:61:90",
        "LONG:NVDA:61:90",
    ]
    assert (
        select_failed_breakout_sweep_candidates(
            60, make_map(("NVDA", "AMD"), 99_890_000), 385, V52_STRICT_REVERSAL_POLICY
        )
        == []
    )

    perturbed = make_map(("NVDA", "AMD"), 99_600_000)
    perturbed["NVDA"][61] = _bar(61, 50 * MICROS, 51 * MICROS, 49 * MICROS, 50 * MICROS)
    assert select_failed_breakout_sweep_candidates(60, perturbed, 385, V52_STRICT_REVERSAL_POLICY) == dual

    # Outside bar breaching both extremes must still emit SHORT when only upper wick qualifies.
    outside: dict[str, dict[int, MinuteBar]] = {}
    for sym in ("AAPL", "MSFT"):
        m = {k: _bar(k, 100 * MICROS, 100_100_000, 99_900_000, 100 * MICROS) for k in range(60)}
        m[60] = _bar(60, 100 * MICROS, 102 * MICROS, 99_890_000, 100 * MICROS)
        outside[sym] = m
    outside_cands = select_failed_breakout_sweep_candidates(60, outside, 385, V52_STRICT_REVERSAL_POLICY)
    assert [f"{c.side}:{c.symbol}" for c in outside_cands] == ["SHORT:AAPL", "SHORT:MSFT"]


def test_eod_overextension_half_day_skip() -> None:
    bars = {
        sym: {
            0: _bar(0, 100 * MICROS, 100_100_000, 99_900_000, 100 * MICROS),
            120: _bar(120, 100 * MICROS, (101 + idx) * MICROS, 99 * MICROS, (100 + idx) * MICROS),
        }
        for idx, sym in enumerate(UNIVERSE_12)
    }
    assert select_eod_overextension_candidates(bars, 205, V52_STRICT_REVERSAL_POLICY) == []
    cands = select_eod_overextension_candidates(bars, 385, V52_STRICT_REVERSAL_POLICY)
    assert [f"{c.side}:{c.symbol}:{c.entry_minute}:{c.max_exit_minute}" for c in cands] == [
        "LONG:AAPL:340:385",
        "LONG:AMD:340:385",
        "SHORT:MU:340:385",
        "SHORT:MSFT:340:385",
    ]


def test_exact_fees_and_ts_parity_fixture() -> None:
    q4 = calculate_exact_equity_fees_micros("2026-12-01", 100_000 * MICROS, [500], 1_000)
    assert (q4.sec_micros, q4.taf_micros, q4.cat_micros, q4.total_micros) == (2_060_000, 0, 10_000, 2_070_000)

    sep = calculate_exact_equity_fees_micros("2026-09-25", 100_000 * MICROS, [500, 100_000], 101_000)
    assert (sep.taf_micros, sep.cat_micros) == (9_890_000, 310_000)

    # Exact parity fixture matching services/bayn/src/jev/reversal-policy.test.ts to the single microdollar.
    trig: dict[str, dict[int, MinuteBar]] = {}
    exec_b: dict[str, dict[int, MinuteBar]] = {}
    for sym in ("NVDA", "AMD"):
        t_m = {k: _bar(k, 100 * MICROS, 100_100_000, 99_900_000, 100 * MICROS, 10_000) for k in range(60)}
        e_m = dict(t_m)
        t_m[60] = _bar(60, 99_950_000, 100_050_000, 99_600_000, 99_950_000, 10_000)
        e_m[61] = _bar(61, 100 * MICROS, 100_200_000, 99_900_000, 100_100_000, 1_000)
        for k in range(62, 92):
            e_m[k] = _bar(k, 100_100_000, 100_600_000, 100 * MICROS, 100_500_000, 10_000)
        trig[sym] = t_m
        exec_b[sym] = e_m

    r1 = simulate_session("2026-12-01", 100_000 * MICROS, 385, {}, trig, exec_b, V52_STRICT_REVERSAL_POLICY)
    # Perturbing entry bar 61's closing volume must not change the opening-price fill or receipt hash.
    exec_b_vol_pert = {sym: dict(bars) for sym, bars in exec_b.items()}
    exec_b_vol_pert["NVDA"][61] = _bar(61, 100 * MICROS, 100_200_000, 99_900_000, 100_100_000, 100)
    r2 = simulate_session("2026-12-01", 100_000 * MICROS, 385, {}, trig, exec_b_vol_pert, V52_STRICT_REVERSAL_POLICY)
    assert r1.receipt_hash == r2.receipt_hash
    # Exact cross-language receipt hash parity with TypeScript reversal-policy.test.ts.
    assert r1.receipt_hash == "2c69808441c38d6585a19386a9b3143f7fcd67cf20da73df1ae51683c0ddb856"
    assert len(r1.trades) == 2
    assert r1.trades[0].shares == 374
    assert r1.trades[0].entry_price_micros == 100_020_000
    assert r1.trades[0].exit_price_micros == 100_479_900
    assert r1.trades[0].exit_minute == 90
    assert r1.gross_pnl_micros == 344_005_200
    assert r1.fees.sec_micros == 1_550_000
    assert r1.fees.taf_micros == 0
    assert r1.fees.cat_micros == 10_000
    assert r1.fees.total_micros == 1_560_000
    assert r1.net_pnl_micros == 342_445_200

    # Missing exit bars through session end must fail closed rather than dropping the unclosed position.
    truncated = {sym: dict(bars) for sym, bars in exec_b.items()}
    for k in (90, 91):
        truncated["NVDA"].pop(k, None)
    with pytest.raises(ValueError, match="unclosed positions"):
        simulate_session("2026-12-01", 100_000 * MICROS, 385, {}, trig, truncated, V52_STRICT_REVERSAL_POLICY)

    # Gap-through stop fill check
    stop_pol = ReversalPolicy(failed_breakout_sweep=FailedBreakoutSweepPolicy(protective_stop_bps=100))
    exec_b["NVDA"][65] = _bar(65, 98 * MICROS, 98_500_000, 97_500_000, 98 * MICROS, 10_000)
    stopped = simulate_session("2026-12-01", 100_000 * MICROS, 385, {}, trig, exec_b, stop_pol)
    nvda = next(t for t in stopped.trades if t.symbol == "NVDA")
    assert nvda.exit_reason == "STOP"
    assert nvda.exit_minute == 65
    assert nvda.exit_price_micros == 97_980_400


def test_bootstrap_deterministic() -> None:
    b1 = bootstrap_daily_summary([100.0, -50.0, 200.0, 300.0, -20.0], draws=500, seed=42)
    b2 = bootstrap_daily_summary([100.0, -50.0, 200.0, 300.0, -20.0], draws=500, seed=42)
    assert b1 == b2
    assert b1["ci95_low"] <= b1["mean_per_day"] <= b1["ci95_high"]


def test_nonconsecutive_dates_resolve_true_prior_session(tmp_path: Path) -> None:
    for feed in ("iex", "sip"):
        (tmp_path / feed).mkdir()
    sessions = {"2026-12-14": [100_000.0, 0.0], "2026-12-15": [100_000.0, 0.0], "2026-12-16": [100_000.0, 0.0]}
    (tmp_path / "sessions.json").write_text(json.dumps(sessions), encoding="utf-8")

    # Day 1 close=100; Day 2 close=110 (for AAPL) / 90 (for MU); Day 3 opens flat at 100.
    # Selecting [Dec14, Dec16] must still compare Dec16 against Dec15 (not Dec14)!
    for d, closes, opens in (
        ("2026-12-14", {s: 100.0 for s in UNIVERSE_12}, {s: 100.0 for s in UNIVERSE_12}),
        (
            "2026-12-15",
            {s: (110.0 if s == "AAPL" else (90.0 if s == "MU" else 100.0)) for s in UNIVERSE_12},
            {s: 100.0 for s in UNIVERSE_12},
        ),
        ("2026-12-16", {s: 100.0 for s in UNIVERSE_12}, {s: 100.0 for s in UNIVERSE_12}),
    ):
        payload = {}
        for s in UNIVERSE_12:
            op = opens[s]
            cl = closes[s]
            payload[s] = {
                str(m): [op if m < 15 else cl, max(op, cl) + 0.1, min(op, cl) - 0.1, cl, 10_000] for m in range(20)
            }
        for feed in ("iex", "sip"):
            (tmp_path / feed / f"{d}.json").write_text(json.dumps(payload), encoding="utf-8")

    full = run_reversal_backtest(
        tmp_path, policy=MARKET_NEUTRAL_OPEN_CLOSE_POLICY, dates=["2026-12-14", "2026-12-15", "2026-12-16"]
    )
    skipped = run_reversal_backtest(
        tmp_path, policy=MARKET_NEUTRAL_OPEN_CLOSE_POLICY, dates=["2026-12-14", "2026-12-16"]
    )
    dec16_full = next(row for row in full["daily_net_usd"] if row["date"] == "2026-12-16")
    dec16_skip = next(row for row in skipped["daily_net_usd"] if row["date"] == "2026-12-16")
    assert dec16_full == dec16_skip


def test_deferred_entry_admission_under_latency_delay() -> None:
    trig: dict[str, dict[int, MinuteBar]] = {}
    exec_b: dict[str, dict[int, MinuteBar]] = {}
    for sym in ("NVDA", "AMD", "AAPL", "MSFT"):
        tm = {k: _bar(k, 100 * MICROS, 100_100_000, 99_900_000, 100 * MICROS) for k in range(66)}
        em = dict(tm)
        if sym in ("NVDA", "AMD"):
            tm[60] = _bar(60, 99_950_000, 100_050_000, 99_600_000, 99_950_000)
        else:
            tm[61] = _bar(61, 99_950_000, 100_050_000, 99_600_000, 99_950_000)
        trig[sym] = tm
        exec_b[sym] = em
    pol = ReversalPolicy(
        max_concurrent_positions=2,
        opening_gap=OpeningGapPolicy(enabled=False),
        failed_breakout_sweep=FailedBreakoutSweepPolicy(hold_minutes=1, post_exit_cooldown_minutes=0),
        eod_overextension=EodOverextensionPolicy(enabled=False),
    )
    res = simulate_session("2026-12-01", 100_000 * MICROS, 385, {}, trig, exec_b, pol, extra_delay_minutes=2)
    assert sorted(f"{t.symbol}@{t.open_minute}->{t.exit_minute}" for t in res.trades) == [
        "AAPL@64->64",
        "AMD@63->63",
        "MSFT@64->64",
        "NVDA@63->63",
    ]
