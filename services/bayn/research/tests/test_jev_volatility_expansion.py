"""Pure-synthetic unit tests for the causal Jev volatility expansion engine."""

from __future__ import annotations

import json
import math
from pathlib import Path

import pytest

from bayn_research.jev.volatility_expansion import (
    POLICY_PRESETS,
    REGT_INTRADAY_3X_2PAIR_POLICY,
    REGT_INTRADAY_3X_50CAP_POLICY,
    V52_ETF_SYMBOLS,
    V52_SINGLE_NAME_EQUITIES,
    V52_STRICT_RP45_POLICY,
    V52_STRICT_RP90_POLICY,
    V52_SYMBOLS,
    Bar,
    ReplayExecutionConfig,
    SessionDayData,
    VolatilityExpansionPolicy,
    bootstrap_daily_mean,
    compute_loso_min,
    compute_regulatory_fees,
    load_session_bundle,
    main,
    run_chronological_replay,
    verify_zero_lookahead,
)


def _flat_bars(
    price: float,
    volume: float = 100_000.0,
    session_len: int = 390,
    spread: float = 0.2,
) -> dict[int, Bar]:
    return {m: (price, price + spread, price - spread, price, volume) for m in range(session_len)}


def _make_day(
    date: str,
    base_prices: dict[str, float],
    *,
    session_len: int = 390,
    equity: float | None = 100_000.0,
    volume: float = 100_000.0,
    spread: float = 0.2,
    overrides: dict[str, dict[int, Bar]] | None = None,
    sip_overrides: dict[str, dict[int, Bar]] | None = None,
) -> SessionDayData:
    iex: dict[str, dict[int, Bar]] = {}
    sip: dict[str, dict[int, Bar]] = {}
    for sym in V52_SYMBOLS:
        px = base_prices.get(sym, 100.0)
        bars = _flat_bars(px, volume=volume, session_len=session_len, spread=spread)
        iex[sym] = dict(bars)
        sip[sym] = dict(bars)
    if overrides:
        for sym, map_bars in overrides.items():
            iex[sym].update(map_bars)
            sip[sym].update(map_bars)
    if sip_overrides:
        for sym, map_bars in sip_overrides.items():
            sip[sym].update(map_bars)
    return SessionDayData(
        date=date,
        session_len=session_len,
        opening_equity_usd=equity,
        iex=iex,
        sip=sip,
    )


def _warmup_days(count: int = 2, base_price: float = 100.0, atr_spread: float = 1.0) -> list[SessionDayData]:
    base = {sym: base_price for sym in V52_SYMBOLS}
    return [_make_day(f"2026-10-0{i + 1}", base, spread=atr_spread) for i in range(count)]


def test_policy_validation_and_preset_hashes() -> None:
    assert len(V52_SYMBOLS) == 17
    assert len(V52_ETF_SYMBOLS) == 3
    assert len(V52_SINGLE_NAME_EQUITIES) == 14
    assert set(POLICY_PRESETS.keys()) == {
        "v52-strict-rp45",
        "v52-strict-rp90",
        "regt-3x-50cap",
        "regt-3x-2pair",
    }
    hashes = {name: p.canonical_hash() for name, p in POLICY_PRESETS.items()}
    assert len(set(hashes.values())) == 4
    for h in hashes.values():
        assert len(h) == 64

    assert V52_STRICT_RP45_POLICY.orb_risk_budget_bps == 45.0
    assert V52_STRICT_RP90_POLICY.orb_risk_budget_bps == 90.0
    assert REGT_INTRADAY_3X_50CAP_POLICY.pwr_pairs == 3
    assert REGT_INTRADAY_3X_2PAIR_POLICY.pwr_pairs == 2

    with pytest.raises(ValueError):
        VolatilityExpansionPolicy(schema_version="bad")
    with pytest.raises(ValueError):
        VolatilityExpansionPolicy(orb_window_minutes=0)
    with pytest.raises(ValueError):
        VolatilityExpansionPolicy(orb_min_stop_bps=300.0, orb_max_stop_bps=250.0)
    with pytest.raises(ValueError):
        VolatilityExpansionPolicy(max_position_weight=2.0, max_gross_weight=1.5)
    with pytest.raises(ValueError):
        VolatilityExpansionPolicy(pwr_enabled=True, pwr_leg_weight=0.75, max_position_weight=0.50)
    with pytest.raises(ValueError):
        VolatilityExpansionPolicy(max_same_direction_per_cluster=5, max_concurrent_positions=4)
    with pytest.raises(ValueError):
        VolatilityExpansionPolicy(pwr_pairs=8)
    with pytest.raises(ValueError):
        ReplayExecutionConfig(slip_bps=-1.0)
    with pytest.raises(ValueError):
        ReplayExecutionConfig(latency_bars=0)
    with pytest.raises(ValueError):
        ReplayExecutionConfig(participation_cap=0.0)
    with pytest.raises(ValueError):
        ReplayExecutionConfig(signal_source="nyse")


def test_orb30_gap_long_short_alignment_and_shakeout_burn() -> None:
    days = _warmup_days(2, base_price=100.0, atr_spread=1.0)
    # Day 3:
    # - AAPL gaps up +100bp (101.0 vs 100.0), breaks above OR30 at bar 30 -> LONG
    # - AMD gaps down -100bp (99.0 vs 100.0), breaks below OR30 at bar 30 -> SHORT
    # - NVDA gaps up +100bp (101.0), breaks BELOW OR30 at bar 30 (counter-gap shakeout),
    #   then rallies above OR30 at bar 35 -> must NOT chase because first break burned trigger.
    # - MSFT gaps up +20bp (100.2 < 50bp), breaks above OR30 at bar 30 -> rejected by gap filter.
    base = {sym: 100.0 for sym in V52_SYMBOLS}
    base["AAPL"] = 101.0
    base["AMD"] = 99.0
    base["NVDA"] = 101.0
    base["MSFT"] = 100.2

    ov: dict[str, dict[int, Bar]] = {
        "AAPL": {30: (101.0, 102.0, 101.0, 101.8, 100_000.0)},
        "AMD": {30: (99.0, 99.0, 98.0, 98.2, 100_000.0)},
        "NVDA": {
            30: (101.0, 101.0, 100.0, 100.2, 100_000.0),
            35: (101.0, 102.5, 101.0, 102.2, 100_000.0),
        },
        "MSFT": {30: (100.2, 101.5, 100.2, 101.2, 100_000.0)},
    }
    for m in range(31, 160):
        ov["AAPL"][m] = (102.0, 102.2, 101.8, 102.0, 100_000.0)
        ov["AMD"][m] = (98.0, 98.2, 97.8, 98.0, 100_000.0)
    ov["AAPL"][151] = (103.5, 103.7, 103.3, 103.5, 100_000.0)
    ov["AMD"][151] = (96.5, 96.7, 96.3, 96.5, 100_000.0)
    days.append(_make_day("2026-10-03", base, overrides=ov))

    policy = VolatilityExpansionPolicy(pwr_enabled=False, max_concurrent_positions=4)
    summary = run_chronological_replay(days, policy, ReplayExecutionConfig(slip_bps=0.0))

    sigs = [(s.symbol, s.side, s.decision_bar, s.fill_bar) for s in summary.signals]
    assert sigs == [("AAPL", 1, 30, 31), ("AMD", -1, 30, 31)]
    assert len(summary.trades) == 2
    by_sym = {t.symbol: t for t in summary.trades}
    assert by_sym["AAPL"].side == 1
    assert by_sym["AAPL"].entry_bar == 31
    assert by_sym["AAPL"].exit_bar == 151
    assert by_sym["AAPL"].exit_reason == "TIME"
    assert by_sym["AAPL"].net_pnl_usd > 0.0
    assert by_sym["AMD"].side == -1
    assert by_sym["AMD"].net_pnl_usd > 0.0


def test_deterministic_ranking_by_abs_gap_then_symbol() -> None:
    days = _warmup_days(2, base_price=100.0, atr_spread=1.0)
    base = {sym: 100.0 for sym in V52_SYMBOLS}
    base["MSFT"] = 101.0  # +100bp
    base["AAPL"] = 101.0  # +100bp tie with MSFT -> AAPL wins alphabetically
    base["TSLA"] = 102.5  # +250bp highest score
    ov = {
        "MSFT": {30: (101.0, 102.0, 101.0, 101.8, 100_000.0)},
        "AAPL": {30: (101.0, 102.0, 101.0, 101.8, 100_000.0)},
        "TSLA": {30: (102.5, 103.5, 102.5, 103.2, 100_000.0)},
    }
    days.append(_make_day("2026-10-03", base, overrides=ov))

    policy = VolatilityExpansionPolicy(
        pwr_enabled=False,
        max_concurrent_positions=2,
        max_same_direction_per_cluster=2,
    )
    summary = run_chronological_replay(days, policy, ReplayExecutionConfig(slip_bps=0.0))
    assert [t.symbol for t in summary.trades] == ["TSLA", "AAPL"]


def test_bounded_atr_stop_and_risk_parity_sizing() -> None:
    # Prior days have 6% daily range -> ATR10 = 600bp -> 0.50*ATR10 = 300bp clamped to 250bp cap.
    days = _warmup_days(2, base_price=100.0, atr_spread=3.0)
    base = {sym: 100.0 for sym in V52_SYMBOLS}
    base["AAPL"] = 101.0
    ov = {"AAPL": {30: (101.0, 105.0, 101.0, 104.5, 100_000.0)}}
    for m in range(31, 45):
        ov["AAPL"][m] = (101.0, 101.2, 100.8, 101.0, 100_000.0)
    # Bar 45 triggers intrabar stop (250bp below 101.0 = 98.475)
    ov["AAPL"][45] = (100.5, 100.6, 98.0, 99.0, 100_000.0)
    days.append(_make_day("2026-10-03", base, equity=100_000.0, overrides=ov))

    # risk_budget_bps=50 / max_stop_bps=250 -> pos_wt = 0.20 ($20,000 notional, NOT $50,000!)
    policy = VolatilityExpansionPolicy(
        pwr_enabled=False,
        orb_risk_budget_bps=50.0,
        orb_max_stop_bps=250.0,
        max_position_weight=0.50,
    )
    summary = run_chronological_replay(days, policy, ReplayExecutionConfig(slip_bps=0.0))
    assert len(summary.trades) == 1
    t = summary.trades[0]
    assert t.exit_reason == "STOP"
    assert math.isclose(t.exit_price, 101.0 * (1.0 - 0.025), rel_tol=1e-9)
    assert t.notional_usd <= 20_000.0
    assert abs(t.gross_pnl_usd + 500.0) < 5.0


def test_cluster_limit_participation_cap_and_latency_bars() -> None:
    days = _warmup_days(2, base_price=100.0, atr_spread=1.0)
    base = {sym: 100.0 for sym in V52_SYMBOLS}
    # Three semis gap up and break out at bar 30; cluster cap = 2 allows only AMD, AVGO (alphabetical tie).
    for s in ("AMD", "AVGO", "NVDA"):
        base[s] = 101.0
    ov = {s: {30: (101.0, 102.0, 101.0, 101.8, 1_000.0)} for s in ("AMD", "AVGO", "NVDA")}
    for s in ("AMD", "AVGO", "NVDA"):
        ov[s][31] = (101.5, 102.0, 101.2, 101.6, 400.0)
        ov[s][32] = (101.7, 102.1, 101.4, 101.9, 800.0)
    days.append(_make_day("2026-10-03", base, equity=100_000.0, overrides=ov))

    policy = VolatilityExpansionPolicy(
        pwr_enabled=False,
        max_concurrent_positions=4,
        max_same_direction_per_cluster=2,
    )
    cfg = ReplayExecutionConfig(slip_bps=2.0, latency_bars=2, participation_cap=0.25)
    summary = run_chronological_replay(days, policy, cfg)
    assert [t.symbol for t in summary.trades] == ["AMD", "AVGO"]
    for t in summary.trades:
        assert t.entry_bar == 32
        # min(prior bar 31 vol=400, entry bar 32 vol=800) * 0.25 = 100 shares
        assert t.shares == 100
        assert math.isclose(t.entry_price, 101.7 * (1.0 + 2.0 / 10_000.0), rel_tol=1e-9)


def test_gap_through_stop_and_intraday_drawdown_halt() -> None:
    days = _warmup_days(2, base_price=100.0, atr_spread=0.5)
    base = {sym: 100.0 for sym in V52_SYMBOLS}
    base["AAPL"] = 101.0
    base["AMZN"] = 101.0
    ov = {
        "AAPL": {
            30: (101.0, 102.0, 101.0, 101.8, 100_000.0),
            31: (101.0, 101.5, 100.9, 101.0, 100_000.0),
            32: (95.0, 95.5, 94.5, 95.0, 100_000.0),  # gap-through stop fill at 95.0
        },
        "AMZN": {
            40: (101.0, 102.0, 101.0, 101.8, 100_000.0),  # must be blocked by halt
        },
    }
    days.append(_make_day("2026-10-03", base, equity=100_000.0, overrides=ov))

    policy = VolatilityExpansionPolicy(
        pwr_enabled=False,
        orb_risk_budget_bps=100.0,
        orb_min_stop_bps=50.0,
        halt_drawdown_bps=100.0,
    )
    summary = run_chronological_replay(days, policy, ReplayExecutionConfig(slip_bps=0.0))
    assert len(summary.trades) == 1
    t = summary.trades[0]
    assert t.symbol == "AAPL"
    assert t.exit_reason == "STOP_GAP"
    assert math.isclose(t.exit_price, 95.0, rel_tol=1e-9)
    assert summary.daily_results[-1].halted is True


def test_regulatory_fees_and_taf_cap() -> None:
    cfg = ReplayExecutionConfig()
    # Small trade
    small = compute_regulatory_fees(100, 100.0, 101.0, 1, cfg)
    expected_small = 2 * 100 * 0.0000265 + (100 * 101.0 * 27.80 / 1_000_000.0) + (100 * 0.000166)
    assert math.isclose(small, expected_small, rel_tol=1e-12)
    # Huge share count hits $8.30 TAF cap
    huge = compute_regulatory_fees(100_000, 10.0, 10.0, -1, cfg)
    expected_huge = 2 * 100_000 * 0.0000265 + (100_000 * 10.0 * 27.80 / 1_000_000.0) + 8.30
    assert math.isclose(huge, expected_huge, rel_tol=1e-12)
    assert compute_regulatory_fees(0, 100.0, 100.0, 1, cfg) == 0.0


def test_pwr_rev_dollar_neutral_etf_exclusion_and_half_day_skip() -> None:
    days = _warmup_days(2, base_price=100.0, atr_spread=1.0)
    base = {sym: 100.0 for sym in V52_SYMBOLS}
    # Force huge moves on ETFs (must be ignored by PWR_REV) and clear extremes on equities.
    ov = {
        "QQQ": {329: (100.0, 130.0, 100.0, 130.0, 100_000.0)},
        "SMH": {329: (100.0, 100.0, 70.0, 70.0, 100_000.0)},
        "IWM": {329: (100.0, 130.0, 100.0, 130.0, 100_000.0)},
        "AAPL": {329: (100.0, 100.0, 92.0, 92.0, 100_000.0)},
        "AMD": {329: (100.0, 100.0, 94.0, 94.0, 100_000.0)},
        "TSLA": {329: (100.0, 108.0, 100.0, 108.0, 100_000.0)},
        "NVDA": {329: (100.0, 106.0, 100.0, 106.0, 100_000.0)},
    }
    days.append(_make_day("2026-10-03", base, overrides=ov))
    # Half-day (210m): PWR_REV must automatically skip.
    days.append(_make_day("2026-11-27", base, session_len=210))

    policy = VolatilityExpansionPolicy(orb_enabled=False, pwr_enabled=True, pwr_pairs=2)
    summary = run_chronological_replay(days, policy, ReplayExecutionConfig(slip_bps=0.0))

    assert len(summary.trades) == 4
    longs = sorted(t.symbol for t in summary.trades if t.side == 1)
    shorts = sorted(t.symbol for t in summary.trades if t.side == -1)
    assert longs == ["AAPL", "AMD"]
    assert shorts == ["NVDA", "TSLA"]
    for t in summary.trades:
        assert t.symbol not in V52_ETF_SYMBOLS
        assert t.date == "2026-10-03"
        assert t.entry_bar == 330
        assert t.exit_bar == 385
    assert summary.daily_results[-1].date == "2026-11-27"
    assert summary.daily_results[-1].trade_count == 0


def test_zero_lookahead_causality_canary() -> None:
    days = _warmup_days(3, base_price=100.0, atr_spread=1.0)
    base = {sym: 100.0 for sym in V52_SYMBOLS}
    base["AAPL"] = 101.0
    base["TSLA"] = 99.0
    ov = {
        "AAPL": {30: (101.0, 102.0, 101.0, 101.8, 100_000.0)},
        "TSLA": {30: (99.0, 99.0, 98.0, 98.2, 100_000.0)},
    }
    days.append(_make_day("2026-10-04", base, overrides=ov))
    days.append(_make_day("2026-10-05", base, overrides=ov))

    assert verify_zero_lookahead(
        days,
        V52_STRICT_RP90_POLICY,
        ReplayExecutionConfig(),
        target_date="2026-10-04",
        checkpoint_bar=120,
    )


def test_eval_start_warmup_and_bundle_loader_cli(tmp_path: Path, capsys: pytest.CaptureFixture[str]) -> None:
    days = _warmup_days(2, base_price=100.0, atr_spread=1.0)
    base = {sym: 100.0 for sym in V52_SYMBOLS}
    base["AAPL"] = 101.5
    ov = {"AAPL": {30: (101.5, 102.5, 101.5, 102.2, 100_000.0)}}
    days.append(_make_day("2026-12-14", base, equity=None, overrides=ov))

    (tmp_path / "iex").mkdir()
    (tmp_path / "sip").mkdir()
    # Only record equity for warmup dates; tail date 2026-12-14 must inherit $95,000.
    (tmp_path / "sessions.json").write_text(
        json.dumps({"2026-10-01": [95_000.0, 0.0], "2026-10-02": [95_000.0, 0.0]}),
        encoding="utf-8",
    )
    for d in days:
        iex_json = {s: {str(m): list(b) for m, b in bm.items()} for s, bm in d.iex.items()}
        sip_json = {s: {str(m): list(b) for m, b in bm.items()} for s, bm in d.sip.items()}
        (tmp_path / "iex" / f"{d.date}.json").write_text(json.dumps(iex_json), encoding="utf-8")
        (tmp_path / "sip" / f"{d.date}.json").write_text(json.dumps(sip_json), encoding="utf-8")

    bundle = load_session_bundle(tmp_path)
    assert [d.date for d in bundle] == ["2026-10-01", "2026-10-02", "2026-12-14"]

    rc = main(
        [
            "--data-dir",
            str(tmp_path),
            "--profile",
            "v52-strict-rp90",
            "--eval-start",
            "2026-12-14",
            "--json",
        ]
    )
    assert rc == 0
    out = json.loads(capsys.readouterr().out)
    assert len(out["results"]) == 1
    res = out["results"][0]
    assert res["eval_dates"] == ["2026-12-14"]
    assert res["daily"][0]["opening_equity_usd"] == 95_000.0
    # 1 ORB30_GAP trade (AAPL) + 4 PWR_REV trades (2L/2S) on the full 390m session.
    assert res["trade_count"] == 5


def test_bootstrap_and_loso_helpers() -> None:
    pnls = [100.0, 200.0, 300.0, -50.0, 150.0]
    p1, lo1, hi1 = bootstrap_daily_mean(pnls, draws=2_000, seed=42)
    p2, lo2, hi2 = bootstrap_daily_mean(pnls, draws=2_000, seed=42)
    assert (p1, lo1, hi1) == (p2, lo2, hi2)
    assert lo1 <= sum(pnls) / len(pnls) <= hi1
    assert p1 > 0.9

    loso_tot, loso_mean = compute_loso_min(pnls)
    assert loso_tot == 400.0
    assert loso_mean == 100.0
    assert bootstrap_daily_mean([]) == (0.0, 0.0, 0.0)
    assert compute_loso_min([]) == (0.0, 0.0)


def test_missing_flatten_boundary_bar_resolves_late_or_fails_closed() -> None:
    days = _warmup_days(2, base_price=100.0, atr_spread=1.0)
    base = {sym: 100.0 for sym in V52_SYMBOLS}
    ov = {
        "AAPL": {329: (100.0, 100.0, 92.0, 92.0, 100_000.0)},
        "AMD": {329: (100.0, 100.0, 94.0, 94.0, 100_000.0)},
        "TSLA": {329: (100.0, 108.0, 100.0, 108.0, 100_000.0)},
        "NVDA": {329: (100.0, 106.0, 100.0, 106.0, 100_000.0)},
    }
    day = _make_day("2026-10-03", base, overrides=ov)
    # Remove AAPL's exact flatten bar 385 while bar 386 still exists -> must exit TIME_LATE at 386.
    del day.sip["AAPL"][385]
    days.append(day)

    policy = VolatilityExpansionPolicy(orb_enabled=False, pwr_enabled=True, pwr_pairs=2)
    summary = run_chronological_replay(days, policy, ReplayExecutionConfig(slip_bps=0.0))
    assert len(summary.trades) == 4
    aapl_trade = next(t for t in summary.trades if t.symbol == "AAPL")
    assert aapl_trade.exit_bar == 386
    assert aapl_trade.exit_reason == "TIME_LATE"

    # Removing all bars >= 385 must fail closed with ValueError instead of dropping the trade.
    for m in range(385, 390):
        day.sip["AAPL"].pop(m, None)
    with pytest.raises(ValueError, match="Incomplete session"):
        run_chronological_replay(days, policy, ReplayExecutionConfig(slip_bps=0.0))


def test_pwr_rev_coordinates_fills_to_preserve_dollar_neutrality() -> None:
    days = _warmup_days(2, base_price=100.0, atr_spread=1.0)
    base = {sym: 100.0 for sym in V52_SYMBOLS}
    ov = {
        "AAPL": {329: (100.0, 100.0, 92.0, 92.0, 100_000.0)},
        "AMD": {329: (100.0, 100.0, 94.0, 94.0, 100_000.0)},
        "TSLA": {329: (100.0, 108.0, 100.0, 108.0, 100_000.0)},
        "NVDA": {329: (100.0, 106.0, 100.0, 106.0, 100_000.0)},
    }
    day = _make_day("2026-10-03", base, overrides=ov)
    # Remove AAPL's entry bar 330 -> only 1 paired L/S (AMD long vs TSLA short) may fill.
    del day.sip["AAPL"][330]
    days.append(day)

    policy = VolatilityExpansionPolicy(orb_enabled=False, pwr_enabled=True, pwr_pairs=2)
    summary = run_chronological_replay(days, policy, ReplayExecutionConfig(slip_bps=0.0))
    longs = [t for t in summary.trades if t.side == 1]
    shorts = [t for t in summary.trades if t.side == -1]
    assert len(longs) == 1
    assert len(shorts) == 1
    assert longs[0].symbol == "AMD"
    assert shorts[0].symbol == "TSLA"
    assert abs(longs[0].notional_usd - shorts[0].notional_usd) < 200.0

    # Asymmetric participation cap must also clip BOTH legs symmetrically.
    days2 = _warmup_days(2, base_price=100.0, atr_spread=1.0)
    ov2 = {
        "AAPL": {
            329: (100.0, 100.0, 92.0, 92.0, 400.0),  # completed prior bar caps at 100 shares ($10,000)
            330: (100.0, 100.5, 99.5, 100.0, 100_000.0),
        },
        "TSLA": {329: (100.0, 108.0, 100.0, 108.0, 100_000.0)},
    }
    days2.append(_make_day("2026-10-03", base, overrides=ov2))
    p1 = VolatilityExpansionPolicy(orb_enabled=False, pwr_enabled=True, pwr_pairs=1)
    s2 = run_chronological_replay(days2, p1, ReplayExecutionConfig(slip_bps=0.0, participation_cap=0.25))
    assert len(s2.trades) == 2
    by_s = {t.symbol: t for t in s2.trades}
    assert by_s["AAPL"].shares == 100
    assert by_s["TSLA"].shares == 100


def test_mtm_drawdown_halt_preserves_last_mark_on_missing_sip_bar() -> None:
    days = _warmup_days(2, base_price=100.0, atr_spread=1.0)
    base = {sym: 100.0 for sym in V52_SYMBOLS}
    base["AAPL"] = 101.0
    base["MSFT"] = 101.0
    ov = {
        "AAPL": {
            30: (101.0, 102.0, 101.0, 101.8, 100_000.0),
            31: (101.0, 101.2, 100.8, 101.0, 100_000.0),
        },
        "MSFT": {40: (101.0, 102.0, 101.0, 101.8, 100_000.0)},
    }
    for m in range(32, 160):
        ov["AAPL"][m] = (107.0, 107.2, 106.8, 107.0, 100_000.0)
    day = _make_day("2026-10-03", base, equity=100_000.0, overrides=ov)
    # Remove AAPL's SIP bar 33 while AAPL sits at a ~$2,970 unrealized gain.
    # Retaining the last mark must NOT create a phantom drawdown halt.
    del day.sip["AAPL"][33]
    days.append(day)

    policy = VolatilityExpansionPolicy(
        pwr_enabled=False,
        orb_risk_budget_bps=100.0,
        orb_min_stop_bps=50.0,
        halt_drawdown_bps=180.0,
    )
    summary = run_chronological_replay(days, policy, ReplayExecutionConfig(slip_bps=0.0))
    assert summary.daily_results[-1].halted is False
    assert sorted(t.symbol for t in summary.trades) == ["AAPL", "MSFT"]


def test_pwr_rev_enforces_cluster_limit_with_paired_admission() -> None:
    days = _warmup_days(2, base_price=100.0, atr_spread=1.0)
    base = {sym: 100.0 for sym in V52_SYMBOLS}
    # Both longs (AAPL, MSFT) and both shorts (TSLA, NFLX) are MEGACAP_TECH.
    # With max_same_direction_per_cluster=1, only 1 pair (AAPL long vs TSLA short) may fill.
    ov = {
        "AAPL": {329: (100.0, 100.0, 92.0, 92.0, 100_000.0)},
        "MSFT": {329: (100.0, 100.0, 94.0, 94.0, 100_000.0)},
        "TSLA": {329: (100.0, 108.0, 100.0, 108.0, 100_000.0)},
        "NFLX": {329: (100.0, 106.0, 100.0, 106.0, 100_000.0)},
    }
    days.append(_make_day("2026-10-03", base, overrides=ov))

    policy = VolatilityExpansionPolicy(
        orb_enabled=False,
        pwr_enabled=True,
        pwr_pairs=2,
        max_concurrent_positions=4,
        max_same_direction_per_cluster=1,
    )
    summary = run_chronological_replay(days, policy, ReplayExecutionConfig(slip_bps=0.0))
    assert sorted((t.symbol, t.side) for t in summary.trades) == [("AAPL", 1), ("TSLA", -1)]


def test_opening_fill_uses_only_completed_prior_bar_volume() -> None:
    days_hi = _warmup_days(2, base_price=100.0, atr_spread=1.0)
    days_lo = _warmup_days(2, base_price=100.0, atr_spread=1.0)
    base = {sym: 100.0 for sym in V52_SYMBOLS}
    base["AAPL"] = 101.0
    ov_hi = {"AAPL": {30: (101.0, 102.0, 101.0, 101.8, 100_000.0), 31: (101.5, 102.0, 101.2, 101.6, 100_000.0)}}
    ov_lo = {"AAPL": {30: (101.0, 102.0, 101.0, 101.8, 100_000.0), 31: (101.5, 102.0, 101.2, 101.6, 40.0)}}
    days_hi.append(_make_day("2026-10-03", base, equity=100_000.0, overrides=ov_hi))
    days_lo.append(_make_day("2026-10-03", base, equity=100_000.0, overrides=ov_lo))

    policy = VolatilityExpansionPolicy(pwr_enabled=False)
    cfg = ReplayExecutionConfig(slip_bps=0.0, participation_cap=0.25)
    t_hi = run_chronological_replay(days_hi, policy, cfg).trades[0]
    t_lo = run_chronological_replay(days_lo, policy, cfg).trades[0]
    assert t_hi.shares == t_lo.shares
    assert t_hi.shares == 492


def test_scheduled_opening_exit_releases_slot_before_new_entry() -> None:
    days = _warmup_days(2, base_price=100.0, atr_spread=1.0)
    base = {sym: 100.0 for sym in V52_SYMBOLS}
    base["AAPL"] = 101.0
    base["MSFT"] = 101.0
    ov = {
        "AAPL": {30: (101.0, 102.0, 101.0, 101.8, 100_000.0)},  # enters 31, exits 41
        "MSFT": {40: (101.0, 102.0, 101.0, 101.8, 100_000.0)},  # enters 41
    }
    days.append(_make_day("2026-10-03", base, equity=100_000.0, overrides=ov))

    policy = VolatilityExpansionPolicy(
        pwr_enabled=False,
        orb_hold_minutes=10,
        max_concurrent_positions=1,
        max_same_direction_per_cluster=1,
    )
    summary = run_chronological_replay(days, policy, ReplayExecutionConfig(slip_bps=0.0))
    assert [(t.symbol, t.entry_bar, t.exit_bar) for t in summary.trades] == [
        ("AAPL", 31, 41),
        ("MSFT", 41, 51),
    ]
