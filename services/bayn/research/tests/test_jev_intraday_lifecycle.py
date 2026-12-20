"""Behavioral tests for bayn_research.jev.intraday_lifecycle."""

from __future__ import annotations

import json
import math
from pathlib import Path

import pytest

from bayn_research.jev.intraday_lifecycle import (
    CLUSTER_BY_SYMBOL,
    SINGLE_NAME_SYMBOLS,
    SLEEVE_MID_MORNING,
    SLEEVE_OPENING,
    SLEEVE_POWER_HOUR,
    Bar1m,
    BarSession,
    IntradayLifecyclePolicy,
    LifecycleExecutionConfig,
    build_json_payload,
    calculate_leg_fees_usd,
    load_bar_sessions,
    main,
    run_causality_perturbation_check,
    run_lifecycle_replay,
    run_stress_and_robustness_suite,
)


def _make_bar(price: float, *, high: float | None = None, low: float | None = None, volume: float = 50_000.0) -> Bar1m:
    hi = price * 1.001 if high is None else high
    lo = price * 0.999 if low is None else low
    return Bar1m(open=price, high=hi, low=lo, close=price, volume=volume)


def _build_synthetic_session(
    date: str,
    *,
    session_minutes: int = 390,
    base_prices: dict[str, float] | None = None,
    intraday_drift: dict[str, float] | None = None,
    volume: float = 50_000.0,
) -> BarSession:
    iex_bars: dict[str, dict[int, Bar1m]] = {}
    sip_bars: dict[str, dict[int, Bar1m]] = {}
    for idx, sym in enumerate(SINGLE_NAME_SYMBOLS):
        p0 = (base_prices or {}).get(sym, 100.0 + idx * 5.0)
        drift = (intraday_drift or {}).get(sym, 0.0)
        s_iex: dict[int, Bar1m] = {}
        s_sip: dict[int, Bar1m] = {}
        for m in range(session_minutes):
            frac = m / max(1, session_minutes - 1)
            px = p0 * (1.0 + drift * frac)
            bar = _make_bar(px, volume=volume)
            s_iex[m] = bar
            s_sip[m] = bar
        iex_bars[sym] = s_iex
        sip_bars[sym] = s_sip
    return BarSession(date=date, session_minutes=session_minutes, iex_bars=iex_bars, sip_bars=sip_bars)


def _write_bar_only_dir(root: Path, sessions: list[BarSession]) -> None:
    iex_dir = root / "iex"
    sip_dir = root / "sip"
    iex_dir.mkdir(parents=True, exist_ok=True)
    sip_dir.mkdir(parents=True, exist_ok=True)
    for sess in sessions:
        iex_payload = {
            sym: {str(m): [b.open, b.high, b.low, b.close, b.volume] for m, b in bars.items()}
            for sym, bars in sess.iex_bars.items()
        }
        sip_payload = {
            sym: {str(m): [b.open, b.high, b.low, b.close, b.volume] for m, b in bars.items()}
            for sym, bars in sess.sip_bars.items()
        }
        (iex_dir / f"{sess.date}.json").write_text(json.dumps(iex_payload), encoding="utf-8")
        (sip_dir / f"{sess.date}.json").write_text(json.dumps(sip_payload), encoding="utf-8")


def test_policy_validation_and_hash_determinism() -> None:
    p1 = IntradayLifecyclePolicy()
    p2 = IntradayLifecyclePolicy()
    assert p1.policy_hash() == p2.policy_hash()
    assert len(p1.policy_hash()) == 64

    with pytest.raises(ValueError, match="exit at or before"):
        IntradayLifecyclePolicy(opening_entry_minute=20, opening_hold_minutes=45, mid_morning_entry_minute=60)
    with pytest.raises(ValueError, match="mid_morning sleeve must exit"):
        IntradayLifecyclePolicy(mid_morning_entry_minute=300, mid_morning_hold_minutes=45, power_hour_entry_minute=340)
    with pytest.raises(ValueError, match="protective_stop_bps"):
        IntradayLifecyclePolicy(protective_stop_bps=0.0)
    with pytest.raises(ValueError, match="gross_equity_multiplier"):
        IntradayLifecyclePolicy(gross_equity_multiplier=2.5)
    with pytest.raises(ValueError, match="Unknown cluster"):
        IntradayLifecyclePolicy(universe_symbols=("AAPL", "MSFT", "GOOGL", "UNKNOWN"))
    with pytest.raises(ValueError, match="pairs_per_side cannot exceed"):
        IntradayLifecyclePolicy(pairs_per_side=3, max_positions=6, max_same_dir_per_cluster=2)


def test_effective_dated_fee_schedule_q3_vs_q4_and_taf_cap() -> None:
    # Q3 2026: TAF active ($0.000195/sh, capped at $9.79), SEC sell 0.206 bps, CAT $0.000003/sh both sides.
    # 1000 shares @ $100 sell notional ($100,000):
    #   SEC = ceil(100_000 * 0.206e-4) = $2.06
    #   TAF = ceil(1000 * 0.000195) = ceil($0.195) = $0.20
    #   CAT = ceil(2 * 1000 * 0.000003) = ceil($0.006) = $0.01
    q3_fee = calculate_leg_fees_usd(100.0, 100.0, 1000, side=1, session_date="2026-09-30")
    assert math.isclose(q3_fee, 2.27, abs_tol=1e-9)

    # Q4 2026: TAF is $0.00.
    q4_fee = calculate_leg_fees_usd(100.0, 100.0, 1000, side=1, session_date="2026-10-01")
    assert math.isclose(q4_fee, 2.07, abs_tol=1e-9)

    # Post-Q4 2026: TAF resumes.
    q1_2027_fee = calculate_leg_fees_usd(100.0, 100.0, 1000, side=1, session_date="2027-01-04")
    assert math.isclose(q1_2027_fee, 2.27, abs_tol=1e-9)

    # TAF cap at $9.79 for very large share count (100,000 shares * $0.000195 = $19.50 -> capped to $9.79).
    q3_capped = calculate_leg_fees_usd(1.0, 1.0, 100_000, side=1, session_date="2026-07-15")
    # SEC = ceil(100_000 * 0.206e-4) = $2.06, TAF = $9.79, CAT = ceil(0.60) = $0.60 -> $12.45
    assert math.isclose(q3_capped, 12.45, abs_tol=1e-9)
    assert calculate_leg_fees_usd(100.0, 100.0, 0, side=1, session_date="2026-09-30") == 0.0


def test_causality_perturbation_zero_mismatches() -> None:
    drifts = [
        {sym: (idx - 7) * 0.004 for idx, sym in enumerate(SINGLE_NAME_SYMBOLS)},
        {sym: (7 - idx) * 0.005 for idx, sym in enumerate(SINGLE_NAME_SYMBOLS)},
        {sym: (idx - 6) * 0.003 for idx, sym in enumerate(SINGLE_NAME_SYMBOLS)},
        {sym: (idx % 5 - 2) * 0.006 for idx, sym in enumerate(SINGLE_NAME_SYMBOLS)},
    ]
    sessions = [_build_synthetic_session(f"2026-08-0{i + 1}", intraday_drift=d) for i, d in enumerate(drifts)]
    result = run_causality_perturbation_check(sessions, IntradayLifecyclePolicy(), LifecycleExecutionConfig())
    assert result["passed"] is True
    assert result["checked_sleeves"] == 3
    assert result["mismatches"] == 0


def test_stop_semantics_gap_stop_intraday_stop_and_missing_exit() -> None:
    d0 = _build_synthetic_session("2026-10-01", intraday_drift={s: 0.0 for s in SINGLE_NAME_SYMBOLS})
    # Make AAPL drop hardest on day 1 (so Opening Reversion on day 2 goes LONG AAPL) and
    # COHR rally hardest on day 1 (so Opening Reversion on day 2 goes SHORT COHR).
    d1_drift = {s: 0.0 for s in SINGLE_NAME_SYMBOLS}
    d1_drift["AAPL"] = -0.05
    d1_drift["AMD"] = -0.04
    d1_drift["COHR"] = 0.05
    d1_drift["MU"] = 0.04
    d1 = _build_synthetic_session("2026-10-02", intraday_drift=d1_drift)
    d2 = _build_synthetic_session("2026-10-05", intraday_drift={s: 0.0 for s in SINGLE_NAME_SYMBOLS})

    # Inject GAP_STOP on LONG AAPL at minute 10 (open gaps 5% below entry)
    aapl_sip = dict(d2.sip_bars["AAPL"])
    aapl_sip[10] = Bar1m(open=94.0, high=95.0, low=93.5, close=94.5, volume=50_000.0)
    # Inject intraday STOP on SHORT COHR at minute 12 (open normal, high spikes 5% above entry)
    cohr_sip = dict(d2.sip_bars["COHR"])
    p_cohr = cohr_sip[5].open
    cohr_sip[12] = Bar1m(open=p_cohr, high=p_cohr * 1.05, low=p_cohr * 0.99, close=p_cohr * 1.03, volume=50_000.0)

    d2_mod = BarSession(
        date=d2.date,
        session_minutes=d2.session_minutes,
        iex_bars=d2.iex_bars,
        sip_bars={**d2.sip_bars, "AAPL": aapl_sip, "COHR": cohr_sip},
    )
    pol = IntradayLifecyclePolicy(mid_morning_enabled=False, power_hour_enabled=False)
    rep = run_lifecycle_replay([d0, d1, d2_mod], pol, LifecycleExecutionConfig(slippage_bps_per_side=0.0))
    by_sym = {t.symbol: t for t in rep.trades}
    assert by_sym["AAPL"].side == 1
    assert by_sym["AAPL"].exit_reason == "GAP_STOP"
    assert by_sym["AAPL"].exit_minute == 10
    assert math.isclose(by_sym["AAPL"].exit_price, 94.0, abs_tol=1e-6)
    assert by_sym["AAPL"].stopped is True

    assert by_sym["COHR"].side == -1
    assert by_sym["COHR"].exit_reason == "STOP"
    assert by_sym["COHR"].exit_minute == 12
    assert math.isclose(by_sym["COHR"].exit_price, p_cohr * (1.0 + pol.protective_stop_bps * 1e-4), abs_tol=1e-4)
    assert by_sym["COHR"].stopped is True

    assert by_sym["AMD"].exit_reason == "TIME"
    assert by_sym["AMD"].stopped is False

    # Missing exit bar for an entered position must fail loud with ValueError.
    amd_sip = dict(d2.sip_bars["AMD"])
    del amd_sip[50]
    d2_missing = BarSession(
        date=d2.date,
        session_minutes=d2.session_minutes,
        iex_bars=d2.iex_bars,
        sip_bars={**d2.sip_bars, "AMD": amd_sip},
    )
    with pytest.raises(ValueError, match="Missing exit bar"):
        run_lifecycle_replay([d0, d1, d2_missing], pol, LifecycleExecutionConfig())

    # Missing intraminute execution bar while a position is open must fail loud with ValueError.
    aapl_gap_missing = dict(d2.sip_bars["AAPL"])
    del aapl_gap_missing[10]
    d2_gap_missing = BarSession(
        date=d2.date,
        session_minutes=d2.session_minutes,
        iex_bars=d2.iex_bars,
        sip_bars={**d2.sip_bars, "AAPL": aapl_gap_missing},
    )
    with pytest.raises(ValueError, match="Missing execution bar"):
        run_lifecycle_replay([d0, d1, d2_gap_missing], pol, LifecycleExecutionConfig())


def test_risk_limits_cluster_caps_and_daily_halt() -> None:
    d0 = _build_synthetic_session("2026-10-01")
    d1_drift = {s: (idx - 7) * 0.008 for idx, s in enumerate(SINGLE_NAME_SYMBOLS)}
    d1 = _build_synthetic_session("2026-10-02", intraday_drift=d1_drift)
    d2 = _build_synthetic_session("2026-10-05")

    # Force a large loss on both LONG legs during Sleeve 1 to breach the 3% daily loss halt ($2,787.17).
    mod_sip = dict(d2.sip_bars)
    for sym in ("AAPL", "AMD"):
        s_map = dict(mod_sip[sym])
        s_map[10] = Bar1m(open=50.0, high=51.0, low=49.0, close=50.0, volume=50_000.0)
        mod_sip[sym] = s_map
    d2_loss = BarSession(date=d2.date, session_minutes=d2.session_minutes, iex_bars=d2.iex_bars, sip_bars=mod_sip)

    pol = IntradayLifecyclePolicy()
    rep = run_lifecycle_replay([d0, d1, d2_loss], pol, LifecycleExecutionConfig())
    day2 = rep.daily[2]
    assert day2.halted is True
    assert rep.halt_days == 1
    assert day2.max_concurrent_positions <= pol.max_positions
    assert day2.peak_gross_notional_usd <= pol.max_gross_usd
    assert day2.peak_abs_net_notional_usd <= pol.max_abs_net_usd
    assert all(t.sleeve == SLEEVE_OPENING for t in rep.trades)

    # Verify cluster counts per direction never exceed policy limit.
    cluster_counts: dict[tuple[str, int], int] = {}
    for t in rep.trades:
        key = (CLUSTER_BY_SYMBOL[t.symbol], t.side)
        cluster_counts[key] = cluster_counts.get(key, 0) + 1
    assert all(cnt <= pol.max_same_dir_per_cluster for cnt in cluster_counts.values())


def test_half_day_skips_power_hour_and_runs_morning_sleeves() -> None:
    d0 = _build_synthetic_session(
        "2026-11-24", intraday_drift={s: (i - 7) * 0.002 for i, s in enumerate(SINGLE_NAME_SYMBOLS)}
    )
    d1 = _build_synthetic_session(
        "2026-11-25", intraday_drift={s: (7 - i) * 0.002 for i, s in enumerate(SINGLE_NAME_SYMBOLS)}
    )
    half_day = _build_synthetic_session("2026-11-27", session_minutes=210)

    rep = run_lifecycle_replay([d0, d1, half_day], IntradayLifecyclePolicy(), LifecycleExecutionConfig())
    sleeves_traded = {t.sleeve for t in rep.trades}
    assert sleeves_traded == {SLEEVE_OPENING, SLEEVE_MID_MORNING}
    assert SLEEVE_POWER_HOUR not in sleeves_traded
    assert all(t.exit_minute < 210 for t in rep.trades)


def test_bar_only_cli_and_determinism(tmp_path: Path, capsys: pytest.CaptureFixture[str]) -> None:
    sessions = [
        _build_synthetic_session(
            f"2026-10-0{i + 1}",
            intraday_drift={s: ((idx + i * 3) % 14 - 7) * 0.003 for idx, s in enumerate(SINGLE_NAME_SYMBOLS)},
        )
        for i in range(4)
    ]
    data_dir = tmp_path / "fresh_bars_only"
    _write_bar_only_dir(data_dir, sessions)

    # Confirm directory has ONLY iex/ and sip/ (no sessions.json, paper.json, signals.json).
    assert sorted(p.name for p in data_dir.iterdir()) == ["iex", "sip"]

    out1 = tmp_path / "run1.json"
    out2 = tmp_path / "run2.json"
    assert main(["--data-dir", str(data_dir), "--json-out", str(out1), "--skip-stress"]) == 0
    assert main(["--data-dir", str(data_dir), "--json-out", str(out2), "--skip-stress"]) == 0
    assert out1.read_bytes() == out2.read_bytes()

    payload = json.loads(out1.read_text(encoding="utf-8"))
    assert payload["summary"]["total_days"] == 4
    assert payload["summary"]["recent14_jev"] is None
    assert len(payload["daily"]) == 4
    assert len(payload["trades"]) == payload["summary"]["total_trades"]
    assert payload["trades"]
    first_trade = payload["trades"][0]
    for field in (
        "date",
        "sleeve",
        "symbol",
        "side",
        "entry_time_et",
        "exit_time_et",
        "shares",
        "entry_price",
        "exit_price",
        "fees_usd",
        "net_pnl_usd",
    ):
        assert field in first_trade
    assert capsys.readouterr().out == ""


def test_participation_cap_rebalances_dollar_neutral_basket() -> None:
    d0 = _build_synthetic_session("2026-10-01")
    d1_drift = {s: 0.0 for s in SINGLE_NAME_SYMBOLS}
    d1_drift["AAPL"] = -0.05
    d1_drift["AMD"] = -0.04
    d1_drift["COHR"] = 0.05
    d1_drift["MU"] = 0.04
    d1 = _build_synthetic_session("2026-10-02", intraday_drift=d1_drift)
    d2 = _build_synthetic_session("2026-10-05")

    # Throttle both LONG legs' prior-bar volumes to 4 shares (cap_shares = 1 share each at 25% cap).
    mod_sip = dict(d2.sip_bars)
    for sym in ("AAPL", "AMD"):
        s_map = dict(mod_sip[sym])
        s_map[4] = _make_bar(s_map[4].open, volume=4.0)
        mod_sip[sym] = s_map
    d2_thin = BarSession(date=d2.date, session_minutes=d2.session_minutes, iex_bars=d2.iex_bars, sip_bars=mod_sip)

    pol = IntradayLifecyclePolicy(mid_morning_enabled=False, power_hour_enabled=False)
    rep = run_lifecycle_replay([d0, d1, d2_thin], pol, LifecycleExecutionConfig())
    # If the basket executes, long and short notionals must be balanced within 1-share rounding tolerance.
    long_notl = sum(t.notional_usd for t in rep.trades if t.side > 0)
    short_notl = sum(t.notional_usd for t in rep.trades if t.side < 0)
    if rep.trades:
        tol = sum(t.entry_price for t in rep.trades)
        assert abs(long_notl - short_notl) <= tol
    else:
        assert long_notl == 0.0 and short_notl == 0.0

    # With moderate throttling (e.g. 200 shares prior bar -> 50 shares cap), basket executes AND stays balanced.
    mod_sip2 = dict(d2.sip_bars)
    for sym in ("AAPL", "AMD"):
        s_map = dict(mod_sip2[sym])
        s_map[4] = _make_bar(s_map[4].open, volume=200.0)
        mod_sip2[sym] = s_map
    d2_mod = BarSession(date=d2.date, session_minutes=d2.session_minutes, iex_bars=d2.iex_bars, sip_bars=mod_sip2)
    rep2 = run_lifecycle_replay([d0, d1, d2_mod], pol, LifecycleExecutionConfig())
    assert len(rep2.trades) == 4
    l2 = sum(t.notional_usd for t in rep2.trades if t.side > 0)
    s2 = sum(t.notional_usd for t in rep2.trades if t.side < 0)
    assert abs(l2 - s2) <= sum(t.entry_price for t in rep2.trades)
    assert rep2.daily[2].peak_abs_net_notional_usd <= sum(t.entry_price for t in rep2.trades) + 1.0


def test_truncated_tail_does_not_shrink_session_minutes(tmp_path: Path) -> None:
    d0 = _build_synthetic_session(
        "2026-10-01", intraday_drift={s: (i - 7) * 0.002 for i, s in enumerate(SINGLE_NAME_SYMBOLS)}
    )
    d1 = _build_synthetic_session(
        "2026-10-02", intraday_drift={s: (7 - i) * 0.002 for i, s in enumerate(SINGLE_NAME_SYMBOLS)}
    )
    # Truncate bars >= 350 on a regular session (should remain 390m, NOT silently become 350m).
    d2_full = _build_synthetic_session("2026-10-05")
    d2_trunc = BarSession(
        date=d2_full.date,
        session_minutes=390,
        iex_bars={s: {m: b for m, b in bars.items() if m < 350} for s, bars in d2_full.iex_bars.items()},
        sip_bars={s: {m: b for m, b in bars.items() if m < 350} for s, bars in d2_full.sip_bars.items()},
    )
    data_dir = tmp_path / "trunc_bars"
    _write_bar_only_dir(data_dir, [d0, d1, d2_trunc])
    loaded = load_bar_sessions(data_dir)
    assert loaded[2].session_minutes == 390

    pol = IntradayLifecyclePolicy(opening_enabled=False, mid_morning_enabled=False, power_hour_enabled=True)
    with pytest.raises(ValueError, match="Missing execution bar"):
        run_lifecycle_replay(loaded, pol, LifecycleExecutionConfig())


def test_build_json_payload_preserves_custom_config_and_result_sha(tmp_path: Path) -> None:
    sessions = [
        _build_synthetic_session(
            f"2026-10-0{i + 1}",
            intraday_drift={s: ((idx + i * 3) % 14 - 7) * 0.003 for idx, s in enumerate(SINGLE_NAME_SYMBOLS)},
        )
        for i in range(4)
    ]
    data_dir = tmp_path / "custom_cfg"
    _write_bar_only_dir(data_dir, sessions)

    custom_cfg = LifecycleExecutionConfig(fixed_equity_usd=1_000.0, slippage_bps_per_side=25.0)
    payload = build_json_payload(data_dir, config=custom_cfg)
    assert payload["summary"]["mean_daily_usd"] == payload["stress_suite"]["arms"]["base_iex_180"]["mean_daily_usd"]
    assert payload["hashes"]["result_commit_sha"] != payload["hashes"]["deployed_source_sha"]

    pinned = build_json_payload(data_dir, config=custom_cfg, skip_stress=True, result_commit_sha="abc123")
    assert pinned["hashes"]["result_commit_sha"] == "abc123"


def test_load_bar_sessions_rejects_unmatched_feed_dates(tmp_path: Path) -> None:
    sessions = [_build_synthetic_session("2026-10-01"), _build_synthetic_session("2026-10-02")]
    data_dir = tmp_path / "unmatched"
    _write_bar_only_dir(data_dir, sessions)
    (data_dir / "sip" / "2026-10-02.json").unlink()
    with pytest.raises(ValueError, match="Unmatched feed dates"):
        load_bar_sessions(data_dir)


def test_power_hour_uses_session_open_price_not_first_bar_close() -> None:
    d0 = _build_synthetic_session("2026-10-01")
    d1 = _build_synthetic_session("2026-10-02")
    d2 = _build_synthetic_session("2026-10-05")

    # Give AAPL and AMD bar[0].open MUCH lower than bar[0].close so (c339/open0 - 1) is strongly positive
    # (making AAPL & AMD SHORT candidates under reversion), while (c339/close0 - 1) would stay 0.0.
    iex_mod = dict(d2.iex_bars)
    for sym in ("AAPL", "AMD"):
        s_bars = dict(iex_mod[sym])
        b0 = s_bars[0]
        s_bars[0] = Bar1m(open=b0.close * 0.85, high=b0.high, low=b0.close * 0.84, close=b0.close, volume=b0.volume)
        iex_mod[sym] = s_bars
    d2_mod = BarSession(date=d2.date, session_minutes=d2.session_minutes, iex_bars=iex_mod, sip_bars=d2.sip_bars)

    pol = IntradayLifecyclePolicy(opening_enabled=False, mid_morning_enabled=False, power_hour_enabled=True)
    rep = run_lifecycle_replay([d0, d1, d2_mod], pol, LifecycleExecutionConfig())
    shorts = sorted(t.symbol for t in rep.trades if t.side == -1)
    assert shorts == ["AAPL", "AMD"]


def test_dec14_18_window_excludes_dates_after_dec18() -> None:
    sessions = [
        _build_synthetic_session("2026-12-10"),
        _build_synthetic_session("2026-12-11"),
        _build_synthetic_session("2026-12-14"),
        _build_synthetic_session("2026-12-18"),
        _build_synthetic_session("2026-12-21"),
    ]
    rep = run_lifecycle_replay(sessions, IntradayLifecyclePolicy(), LifecycleExecutionConfig())
    assert rep.dec14_18_stats is not None
    assert rep.dec14_18_stats.days == 2


def test_causality_check_handles_nonzero_entry_delay() -> None:
    drifts = [
        {sym: (idx - 7) * 0.004 for idx, sym in enumerate(SINGLE_NAME_SYMBOLS)},
        {sym: (7 - idx) * 0.005 for idx, sym in enumerate(SINGLE_NAME_SYMBOLS)},
        {sym: (idx - 6) * 0.003 for idx, sym in enumerate(SINGLE_NAME_SYMBOLS)},
        {sym: (idx % 5 - 2) * 0.006 for idx, sym in enumerate(SINGLE_NAME_SYMBOLS)},
    ]
    sessions = [_build_synthetic_session(f"2026-08-0{i + 1}", intraday_drift=d) for i, d in enumerate(drifts)]
    for delay in (1, 2):
        res = run_causality_perturbation_check(
            sessions, IntradayLifecyclePolicy(), LifecycleExecutionConfig(entry_delay_minutes=delay)
        )
        assert res["passed"] is True
        assert res["mismatches"] == 0


def test_causality_check_low_equity_affordability() -> None:
    sessions = [
        _build_synthetic_session(
            f"2026-10-0{i + 1}",
            intraday_drift={s: ((idx + i * 3) % 14 - 7) * 0.003 for idx, s in enumerate(SINGLE_NAME_SYMBOLS)},
        )
        for i in range(4)
    ]
    res = run_causality_perturbation_check(
        sessions, IntradayLifecyclePolicy(), LifecycleExecutionConfig(fixed_equity_usd=500.0)
    )
    assert res["passed"] is True
    assert res["mismatches"] == 0


def test_loso_preserves_baseline_excluded_symbols() -> None:
    d0 = _build_synthetic_session("2026-10-01")
    d1_drift = {s: 0.0 for s in SINGLE_NAME_SYMBOLS}
    d1_drift["AAPL"] = -0.05
    d1_drift["AMD"] = -0.04
    d1_drift["COHR"] = 0.05
    d1_drift["MU"] = 0.04
    d1 = _build_synthetic_session("2026-10-02", intraday_drift=d1_drift)
    d2 = _build_synthetic_session("2026-10-05")
    # Inject a huge AAPL gap-stop; with AAPL excluded in base_cfg, dropping AMD must NOT reintroduce AAPL.
    aapl_sip = dict(d2.sip_bars["AAPL"])
    aapl_sip[10] = Bar1m(open=50.0, high=51.0, low=49.0, close=50.0, volume=50_000.0)
    d2_mod = BarSession(
        date=d2.date,
        session_minutes=d2.session_minutes,
        iex_bars=d2.iex_bars,
        sip_bars={**d2.sip_bars, "AAPL": aapl_sip},
    )
    pol = IntradayLifecyclePolicy(mid_morning_enabled=False, power_hour_enabled=False)
    base_cfg = LifecycleExecutionConfig(excluded_symbols=("AAPL",))
    suite = run_stress_and_robustness_suite([d0, d1, d2_mod], pol, base_config=base_cfg)
    loso_map = {item["dropped_symbol"]: item["mean_daily_usd"] for item in suite["loso"]}
    assert "AAPL" not in loso_map
    assert len(loso_map) == len(SINGLE_NAME_SYMBOLS) - 1
    expected_drop_amd = run_lifecycle_replay(
        [d0, d1, d2_mod], pol, LifecycleExecutionConfig(excluded_symbols=("AAPL", "AMD"))
    )
    assert loso_map["AMD"] == expected_drop_amd.mean_daily_usd


def test_build_json_payload_serializes_full_execution_config(tmp_path: Path) -> None:
    sessions = [_build_synthetic_session(f"2026-10-0{i + 1}") for i in range(4)]
    data_dir = tmp_path / "full_cfg"
    _write_bar_only_dir(data_dir, sessions)
    cfg = LifecycleExecutionConfig(
        fixed_equity_usd=50_000.0,
        symbol_slippage_bps=(("COHR", 6.0), ("MRVL", 4.0)),
        side_filter=1,
        excluded_symbols=("TSLA",),
    )
    payload = build_json_payload(data_dir, config=cfg, skip_stress=True)
    ec = payload["execution_config"]
    assert ec["symbol_slippage_bps"] == {"COHR": 6.0, "MRVL": 4.0}
    assert ec["side_filter"] == 1
    assert ec["excluded_symbols"] == ["TSLA"]
