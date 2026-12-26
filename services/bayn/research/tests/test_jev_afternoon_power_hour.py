"""Pure-synthetic unit tests for the causal afternoon power-hour reversion policy."""

from __future__ import annotations

import json
from dataclasses import replace
from pathlib import Path

import pytest

from bayn_research.jev.afternoon_power_hour import (
    POWER_HOUR_CLUSTER_NEUTRAL_POLICY,
    POWER_HOUR_EARLY_CLOSE_ENABLED_POLICY,
    POWER_HOUR_V6_SCALE_POLICY,
    POWER_HOUR_V52_SCALE_POLICY,
    Bar1m,
    HistoricalSymbolState,
    PowerHourPolicy,
    SessionTape,
    bootstrap_daily_mean,
    bootstrap_paired_delta,
    build_evaluation_report,
    calculate_q4_2026_equity_fees,
    load_jevdata_bundle,
    resolve_session_window,
    scheduled_nyse_session_minutes,
    select_power_hour_targets,
    simulate_bundle,
    simulate_session,
)

_SYMS = ("AAPL", "AMD", "AMZN", "AVGO", "COHR", "GOOGL", "INTC", "META", "MRVL", "MSFT", "MU", "NFLX", "NVDA", "TSLA")


def _make_bars(open_px: float, close_px: float, volume: float = 10_000.0, length: int = 390) -> dict[int, Bar1m]:
    bars: dict[int, Bar1m] = {}
    for m in range(length):
        t = m / max(length - 1, 1)
        px = open_px + (close_px - open_px) * t
        bars[m] = Bar1m(open=px, high=px * 1.001, low=px * 0.999, close=px, volume=volume)
    return bars


def _uniform_history(price: float = 100.0, trailing_range: float = 0.02) -> dict[str, HistoricalSymbolState]:
    return {
        sym: HistoricalSymbolState(
            last_close=price,
            prev2_close=price,
            trailing_range=trailing_range,
            trailing_count=10,
        )
        for sym in _SYMS
    }


def _make_divergent_session(
    *,
    date: str = "2026-11-10",
    session_minutes: int = 390,
    opening_equity: float = 95_000.0,
    volume: float = 10_000.0,
) -> SessionTape:
    """Create a session where winners/losers are cleanly separated before entry."""
    iex: dict[str, dict[int, Bar1m]] = {}
    sip: dict[str, dict[int, Bar1m]] = {}
    for idx, sym in enumerate(_SYMS):
        drift = (idx - 6.5) * 0.5  # negative for first symbols, positive for last symbols
        bars = _make_bars(100.0, 100.0 + drift, volume=volume, length=session_minutes)
        iex[sym] = dict(bars)
        sip[sym] = dict(bars)
    return SessionTape(
        date=date,
        opening_equity=opening_equity,
        recorded_pnl=0.0,
        session_minutes=session_minutes,
        iex_bars=iex,
        sip_bars=sip,
    )


def test_policy_validation_and_canonical_hash_determinism() -> None:
    assert POWER_HOUR_V52_SCALE_POLICY.policy_hash() == POWER_HOUR_V52_SCALE_POLICY.policy_hash()
    assert POWER_HOUR_V52_SCALE_POLICY.policy_hash() != POWER_HOUR_V6_SCALE_POLICY.policy_hash()

    with pytest.raises(ValueError, match="entry_lead_minutes_before_close"):
        PowerHourPolicy(entry_lead_minutes_before_close=5, flatten_lead_minutes_before_close=5)
    with pytest.raises(ValueError, match="cluster_neutral"):
        PowerHourPolicy(pairs_per_side=1, cluster_neutral=True)
    with pytest.raises(ValueError, match="max_symbol_weight"):
        PowerHourPolicy(max_symbol_weight=0.0)
    with pytest.raises(ValueError, match="prior_volume_participation_cap"):
        PowerHourPolicy(prior_volume_participation_cap=1.5)
    with pytest.raises(ValueError, match="protective_stop_bps"):
        PowerHourPolicy(protective_stop_bps=-10.0)
    with pytest.raises(ValueError, match="universe_symbols"):
        PowerHourPolicy(universe_symbols=("AAPL", "AAPL"))


def test_strict_zero_lookahead_causality() -> None:
    session = _make_divergent_session()
    history = _uniform_history()
    entry_m, _ = resolve_session_window(session.session_minutes, POWER_HOUR_V6_SCALE_POLICY) or (0, 0)
    assert entry_m == 330

    baseline_targets = select_power_hour_targets(session, history, entry_m, POWER_HOUR_V6_SCALE_POLICY)
    assert len(baseline_targets) == 4

    # Corrupt all IEX and SIP bars at and after entry_minute wildly.
    mutated_iex = {sym: dict(bars) for sym, bars in session.iex_bars.items()}
    mutated_sip = {sym: dict(bars) for sym, bars in session.sip_bars.items()}
    for sym in _SYMS:
        for m in range(entry_m, 390):
            mutated_iex[sym][m] = Bar1m(open=500.0, high=600.0, low=1.0, close=999.0, volume=1_000_000.0)
            mutated_sip[sym][m] = Bar1m(open=500.0, high=600.0, low=1.0, close=999.0, volume=1_000_000.0)
    mutated = replace(session, iex_bars=mutated_iex, sip_bars=mutated_sip)

    mutated_targets = select_power_hour_targets(mutated, history, entry_m, POWER_HOUR_V6_SCALE_POLICY)
    assert mutated_targets == baseline_targets


def test_zero_volume_entry_bar_and_downward_participation_cap() -> None:
    session = _make_divergent_session(volume=10_000.0)
    history = _uniform_history()
    targets = select_power_hour_targets(session, history, 330, POWER_HOUR_V6_SCALE_POLICY)
    low_sym = targets[0].symbol
    high_sym = targets[-1].symbol

    sip_copy = {sym: dict(bars) for sym, bars in session.sip_bars.items()}
    # Zero volume on entry bar -> skipped.
    b0 = sip_copy[low_sym][330]
    sip_copy[low_sym][330] = replace(b0, volume=0.0)
    # A thin completed bar caps the order even if the entry minute later trades heavily.
    b1 = sip_copy[high_sym][329]
    sip_copy[high_sym][329] = replace(b1, volume=40.0)

    res = simulate_session(replace(session, sip_bars=sip_copy), history, POWER_HOUR_V6_SCALE_POLICY)
    by_sym = {leg.symbol: leg for leg in res.legs}
    assert low_sym not in by_sym
    assert by_sym[high_sym].shares == 10
    sip_copy[high_sym][330] = replace(sip_copy[high_sym][330], volume=20.0)
    again = simulate_session(replace(session, sip_bars=sip_copy), history, POWER_HOUR_V6_SCALE_POLICY)
    assert again.legs == res.legs


def test_early_close_stand_down_and_relative_scheduling() -> None:
    half_day = _make_divergent_session(date="2026-11-27", session_minutes=210)
    history = _uniform_history()

    # Standard 390m minimum stands down cleanly on half-day.
    assert resolve_session_window(210, POWER_HOUR_V6_SCALE_POLICY) is None
    res_skip = simulate_session(half_day, history, POWER_HOUR_V6_SCALE_POLICY)
    assert res_skip.legs == ()
    assert res_skip.net_pnl == 0.0
    assert res_skip.skipped_reason == "EARLY_CLOSE_OR_INVALID_WINDOW"

    # Early-close-enabled policy schedules relative to 13:00 ET close: 150 -> 204 (12:00 -> 12:55 ET).
    window = resolve_session_window(210, POWER_HOUR_EARLY_CLOSE_ENABLED_POLICY)
    assert window == (150, 204)
    res_run = simulate_session(half_day, history, POWER_HOUR_EARLY_CLOSE_ENABLED_POLICY)
    assert len(res_run.legs) == 4
    assert all(leg.entry_minute == 150 and leg.exit_minute <= 204 for leg in res_run.legs)


def test_stop_gap_through_intrabar_stop_and_time_flatten() -> None:
    session = _make_divergent_session(volume=50_000.0)
    history = _uniform_history()
    pol = replace(POWER_HOUR_V6_SCALE_POLICY, protective_stop_bps=250.0, slippage_bps_per_side=0.0)
    targets = select_power_hour_targets(session, history, 330, pol)
    long_a, long_b = targets[0].symbol, targets[1].symbol
    short_a = targets[2].symbol

    sip_copy = {sym: dict(bars) for sym, bars in session.sip_bars.items()}
    # long_a suffers an open gap-through below 250bp stop at bar 335 -> fills at open.
    sip_copy[long_a][335] = Bar1m(open=90.0, high=91.0, low=89.0, close=90.0, volume=50_000.0)
    # long_b suffers an intrabar stop breach at bar 336 -> fills at exact stop price.
    entry_b = sip_copy[long_b][330].open
    expected_stop_b = entry_b * (1.0 - 250.0 / 10_000.0)
    sip_copy[long_b][336] = Bar1m(
        open=entry_b,
        high=entry_b * 1.002,
        low=expected_stop_b - 1.0,
        close=entry_b,
        volume=50_000.0,
    )
    # short_a runs calmly to flatten bar 384 -> TIME exit.

    res = simulate_session(replace(session, sip_bars=sip_copy), history, pol)
    by_sym = {leg.symbol: leg for leg in res.legs}
    assert by_sym[long_a].exit_reason == "GAP_STOP"
    assert by_sym[long_a].exit_price == pytest.approx(90.0)
    assert by_sym[long_a].exit_minute == 335

    assert by_sym[long_b].exit_reason == "STOP"
    assert by_sym[long_b].exit_price == pytest.approx(expected_stop_b)
    assert by_sym[long_b].exit_minute == 336

    assert by_sym[short_a].exit_reason == "TIME"
    assert by_sym[short_a].exit_minute == 384


def test_effective_dated_fees_match_fees_ts_and_additive_frontier() -> None:
    # Q4 2026 (2026-10-01..2026-12-31): TAF = $0, SEC = 0.206bp ceil to cent, CAT = 3 micros/sh both sides ceil to cent.
    q4 = calculate_q4_2026_equity_fees(1000, 100_000.0, session_date="2026-11-10")
    assert q4 == pytest.approx(2.06 + 0.01)
    # Q3 2026 (before 2026-10-01): TAF = 195 micros/sell-share capped at $9.79, ceil to cent.
    q3_capped = calculate_q4_2026_equity_fees(100_000, 0.0, session_date="2026-09-25")
    assert q3_capped == pytest.approx(9.79 + 0.60)
    assert calculate_q4_2026_equity_fees(0, 10_000.0) == 0.0


def test_execution_price_notional_cap_enforced_when_sip_exceeds_iex() -> None:
    session = _make_divergent_session(opening_equity=95_000.0, volume=50_000.0)
    history = _uniform_history()
    # Inflate SIP prices 10% above IEX from entry minute onward.
    sip_inflated = {sym: dict(bars) for sym, bars in session.sip_bars.items()}
    for sym in _SYMS:
        for m in range(330, 390):
            b = sip_inflated[sym][m]
            sip_inflated[sym][m] = Bar1m(b.open * 1.1, b.high * 1.1, b.low * 1.1, b.close * 1.1, b.volume)
    res = simulate_session(replace(session, sip_bars=sip_inflated), history, POWER_HOUR_V6_SCALE_POLICY)
    assert len(res.legs) == 4
    assert res.gross_notional <= 180_000.0
    assert all(leg.notional <= min(session.opening_equity * 0.50, 117_000.0) for leg in res.legs)


@pytest.mark.parametrize("minute", [335, 384])
@pytest.mark.parametrize("fault", ["missing", "low", "volume", "close"])
def test_incomplete_stop_evidence_invalidates_replay(minute: int, fault: str) -> None:
    session = _make_divergent_session(volume=50_000.0)
    history = _uniform_history()
    policy = replace(POWER_HOUR_V6_SCALE_POLICY, protective_stop_bps=250.0)
    symbol = select_power_hour_targets(session, history, 330, policy)[0].symbol
    sip = {sym: dict(bars) for sym, bars in session.sip_bars.items()}
    if fault == "missing":
        del sip[symbol][minute]
    elif fault == "volume":
        sip[symbol][minute] = replace(sip[symbol][minute], volume=0.0)
    elif fault == "close":
        sip[symbol][minute] = replace(sip[symbol][minute], close=float("inf"))
    else:
        sip[symbol][minute] = replace(sip[symbol][minute], low=float("nan"))
    sip[symbol][385] = replace(sip[symbol][385], open=90.0, low=89.0)
    with pytest.raises(ValueError, match=f"Incomplete stop evidence for {symbol} .* minute {minute}"):
        simulate_session(replace(session, sip_bars=sip), history, policy)


@pytest.mark.parametrize("volume", [None, 0.0, float("nan"), float("inf")])
def test_missing_flatten_bar_never_substitutes_a_later_close(volume: float | None) -> None:
    session = _make_divergent_session(volume=50_000.0)
    history = _uniform_history()
    sip = {sym: dict(bars) for sym, bars in session.sip_bars.items()}
    for sym in _SYMS:
        if volume is None:
            del sip[sym][384]
        else:
            sip[sym][384] = replace(sip[sym][384], volume=volume)
    with pytest.raises(ValueError, match="Missing flatten bar"):
        simulate_session(
            replace(session, sip_bars=sip), history, replace(POWER_HOUR_V6_SCALE_POLICY, protective_stop_bps=None)
        )


def test_scheduled_session_minutes_ignores_missing_final_bar(tmp_path: Path) -> None:
    assert scheduled_nyse_session_minutes("2026-11-27") == 210
    assert scheduled_nyse_session_minutes("2026-12-24") == 210
    assert scheduled_nyse_session_minutes("2026-12-11") == 390

    (tmp_path / "iex").mkdir()
    (tmp_path / "sip").mkdir()
    # SIP missing final bar 389 -> still classified as scheduled 390m regular session.
    bars_389 = {str(m): [100.0, 100.1, 99.9, 100.0, 1000.0] for m in range(389)}
    (tmp_path / "iex" / "2026-12-11.json").write_text(json.dumps({"NVDA": bars_389}), encoding="utf-8")
    (tmp_path / "sip" / "2026-12-11.json").write_text(json.dumps({"NVDA": bars_389}), encoding="utf-8")
    tapes = load_jevdata_bundle(tmp_path)
    assert len(tapes) == 1
    assert tapes[0].session_minutes == 390


def test_risk_policy_v6_bounds_and_cluster_neutral() -> None:
    session = _make_divergent_session(opening_equity=95_000.0, volume=50_000.0)
    history = _uniform_history()

    res_v6 = simulate_session(session, history, POWER_HOUR_V6_SCALE_POLICY)
    assert len(res_v6.legs) == 4
    assert res_v6.gross_notional <= 180_000.0
    assert all(leg.notional <= min(session.opening_equity * 0.50, 117_000.0) for leg in res_v6.legs)
    assert abs(res_v6.net_notional) < 500.0

    # Cluster-neutral enforces exactly 1L+1S from SEMIs and 1L+1S from MEGACAP_TECH.
    semis = {"AMD", "AVGO", "COHR", "INTC", "MRVL", "MU", "NVDA"}
    tech = {"AAPL", "AMZN", "GOOGL", "META", "MSFT", "NFLX", "TSLA"}
    res_cn = simulate_session(session, history, POWER_HOUR_CLUSTER_NEUTRAL_POLICY)
    assert len(res_cn.legs) == 4
    assert sum(1 for leg in res_cn.legs if leg.symbol in semis and leg.side == 1) == 1
    assert sum(1 for leg in res_cn.legs if leg.symbol in semis and leg.side == -1) == 1
    assert sum(1 for leg in res_cn.legs if leg.symbol in tech and leg.side == 1) == 1
    assert sum(1 for leg in res_cn.legs if leg.symbol in tech and leg.side == -1) == 1


def test_latency_delay_and_chronological_bundle_and_bootstrap() -> None:
    s1 = _make_divergent_session(date="2026-11-02", volume=20_000.0)
    s2 = _make_divergent_session(date="2026-11-03", volume=20_000.0)
    s3 = _make_divergent_session(date="2026-11-04", volume=20_000.0)

    pol_delay = replace(POWER_HOUR_V52_SCALE_POLICY, entry_delay_minutes=2)
    summ = simulate_bundle([s3, s1, s2], pol_delay)  # unsorted input sorted chronologically
    assert [r.date for r in summ.daily_results] == ["2026-11-02", "2026-11-03", "2026-11-04"]
    assert summ.sessions == 3
    assert summ.active_sessions == 1  # s1 & s2 build causal last_close / prev2_close history
    assert all(leg.entry_minute == 332 for leg in summ.daily_results[2].legs)

    b1 = bootstrap_daily_mean([10.0, 20.0, 30.0, 40.0], draws=500, seed=7)
    b2 = bootstrap_daily_mean([10.0, 20.0, 30.0, 40.0], draws=500, seed=7)
    assert b1 == b2
    assert b1["prob_positive"] == 1.0

    paired = bootstrap_paired_delta([20.0, 30.0, 40.0], [10.0, 15.0, 25.0], draws=500, seed=7)
    assert paired["total_delta"] == pytest.approx(40.0)
    assert paired["prob_positive"] == 1.0


def test_non_overlap_invariant_with_v52_morning_cutoff() -> None:
    # v52 morning admits entries strictly < 150m with 45m max hold -> flat by bar 194 (12:45 ET).
    v52_morning_latest_exit_minute = 149 + 45
    ph_entry_minute, _ = resolve_session_window(390, POWER_HOUR_V52_SCALE_POLICY) or (0, 0)
    assert ph_entry_minute == 330
    assert ph_entry_minute > v52_morning_latest_exit_minute


def test_account_delta_requires_all_and_only_replayed_dates(tmp_path: Path) -> None:
    (tmp_path / "iex").mkdir()
    (tmp_path / "sip").mkdir()
    for day in ("2026-12-10", "2026-12-11"):
        (tmp_path / "sip" / f"{day}.json").write_text("{}")
        (tmp_path / "iex" / f"{day}.json").write_text("{}")
    meta = {"2026-12-09": [100000, -10000], "2026-12-10": [90000, 0], "2026-12-11": [90000, None]}
    path = tmp_path / "sessions.json"
    path.write_text(json.dumps(meta))
    incomplete = build_evaluation_report(load_jevdata_bundle(tmp_path), dev_end=None)
    assert incomplete["matched_recorded_dates"] == 1
    assert incomplete["recorded_paper_net_usd"] is None
    assert incomplete["delta_vs_recorded_paper"] is None

    meta["2026-12-11"][1] = 12
    path.write_text(json.dumps(meta))
    matched = build_evaluation_report(load_jevdata_bundle(tmp_path), dev_end=None)
    assert matched["matched_recorded_dates"] == 2
    assert matched["recorded_paper_net_usd"] == 12
    assert matched["delta_vs_recorded_paper"]["ph_v52_150x_2bp"] == -12
    assert "combined_v52_am_plus_power_hour" not in matched
