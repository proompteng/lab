"""Pure synthetic unit tests for ``bayn_research.jev.relative_value_policy``."""

from __future__ import annotations

import copy
import json
import math
from pathlib import Path

import pytest

from bayn_research.jev.relative_value_policy import (
    CAT_PER_SHARE_USD,
    DEFAULT_SEMI_HEDGE_SYMBOL,
    DEFAULT_SEMI_UNIVERSE,
    REGT_INTRADAY_MARGIN_SEMI_LAGGARD_POLICY,
    SEC_SELL_BPS,
    TAF_SELL_PER_SHARE_USD,
    V52_SEMI_LAGGARD_BROAD_LADDER_POLICY,
    V52_SEMI_LAGGARD_CONVERGENCE_POLICY,
    V52_SEMI_LAGGARD_TWO_SLOT_SESSION_POLICY,
    CleanFeedSession,
    RelativeValuePolicy,
    alpaca_regulatory_fees_usd,
    compute_intraday_sector_residuals_bps,
    compute_target_weights,
    estimate_causal_sector_betas,
    load_clean_feed_sessions,
    run_loso_audit,
    scheduled_us_equity_session_length_minutes,
    simulate_relative_value_backtest,
    simulate_relative_value_session,
    summarize_backtest,
)


def _build_synthetic_parity_sessions() -> list[dict[str, list[float]]]:
    syms = (*DEFAULT_SEMI_UNIVERSE, DEFAULT_SEMI_HEDGE_SYMBOL)
    days = 7
    length = 390
    sessions: list[dict[str, list[float]]] = []
    for d in range(days):
        closes: dict[str, list[float]] = {}
        for s_idx, sym in enumerate(syms):
            base = 100.0 + s_idx * 10.0
            beta_scale = 1.0 if sym == "SMH" else 0.8 + s_idx * 0.15
            arr: list[float] = []
            for m in range(length):
                wave = math.sin((d * 13 + m) / 15.0) * 0.015
                idio = 0.0 if sym == "SMH" else math.cos((d * 7 + m + s_idx * 3) / 11.0) * 0.008
                arr.append(base * math.exp(beta_scale * wave + idio))
            closes[sym] = arr
        sessions.append(closes)
    return sessions


def _flat_session(date: str, length: int = 60, price: float = 100.0, volume: float = 10_000.0) -> CleanFeedSession:
    syms = (*DEFAULT_SEMI_UNIVERSE, DEFAULT_SEMI_HEDGE_SYMBOL)
    return CleanFeedSession(
        date=date,
        session_length=length,
        opens={sym: [price] * length for sym in syms},
        closes={sym: [price] * length for sym in syms},
        volumes={sym: [volume] * length for sym in syms},
        first_open={sym: price for sym in syms},
    )


def test_policy_validation_and_canonical_hashing() -> None:
    presets = [
        V52_SEMI_LAGGARD_CONVERGENCE_POLICY,
        V52_SEMI_LAGGARD_BROAD_LADDER_POLICY,
        V52_SEMI_LAGGARD_TWO_SLOT_SESSION_POLICY,
        REGT_INTRADAY_MARGIN_SEMI_LAGGARD_POLICY,
    ]
    hashes = {p.policy_hash() for p in presets}
    assert V52_SEMI_LAGGARD_CONVERGENCE_POLICY.policy_hash() == (
        "cb99c8d4792ebd1fe780d67809e45a17336ea8d6ae2571a2251c7eca8ff90329"
    )
    assert V52_SEMI_LAGGARD_BROAD_LADDER_POLICY.policy_hash() == (
        "bed5f1414c243da0003f576003b1b0e5c61066fede0f37fbe458690f7a09a991"
    )
    assert V52_SEMI_LAGGARD_TWO_SLOT_SESSION_POLICY.policy_hash() == (
        "2f2e62673b91707f668d75cde69249828e27d29c16560a34380bed24287e9a2a"
    )
    assert REGT_INTRADAY_MARGIN_SEMI_LAGGARD_POLICY.policy_hash() == (
        "a41ac194d5e34f34495853ec1e7fdecbe96b4f7aadf6929a22ac06a8444f7586"
    )
    assert len(hashes) == len(presets)
    assert all(len(h) == 64 for h in hashes)

    base = V52_SEMI_LAGGARD_CONVERGENCE_POLICY.canonical_dict()
    assert base["schemaVersion"] == "bayn.jev-relative-value-policy.v1"
    assert base["maxGrossNotionalUsd"] == 180_000.0
    assert base["maxSymbolNotionalUsd"] == 117_000.0

    # Fail-closed validation checks
    with pytest.raises(ValueError, match="unique"):
        RelativeValuePolicy(
            **{
                **{
                    f: getattr(V52_SEMI_LAGGARD_CONVERGENCE_POLICY, f)
                    for f in V52_SEMI_LAGGARD_CONVERGENCE_POLICY.__slots__
                },
                "universe": ("AMD", "AMD", "NVDA"),
            }
        )
    with pytest.raises(ValueError, match="hedge_symbol"):
        RelativeValuePolicy(
            **{
                **{
                    f: getattr(V52_SEMI_LAGGARD_CONVERGENCE_POLICY, f)
                    for f in V52_SEMI_LAGGARD_CONVERGENCE_POLICY.__slots__
                },
                "universe": ("AMD", "SMH"),
            }
        )
    with pytest.raises(ValueError, match="non-decreasing"):
        RelativeValuePolicy(
            **{
                **{
                    f: getattr(V52_SEMI_LAGGARD_CONVERGENCE_POLICY, f)
                    for f in V52_SEMI_LAGGARD_CONVERGENCE_POLICY.__slots__
                },
                "entry_thresholds_bps": (180.0, 140.0),
            }
        )
    with pytest.raises(ValueError, match="strictly below"):
        RelativeValuePolicy(
            **{
                **{
                    f: getattr(V52_SEMI_LAGGARD_CONVERGENCE_POLICY, f)
                    for f in V52_SEMI_LAGGARD_CONVERGENCE_POLICY.__slots__
                },
                "exit_threshold_bps": 140.0,
            }
        )
    with pytest.raises(ValueError, match="max_symbol_notional_usd"):
        RelativeValuePolicy(
            **{
                **{
                    f: getattr(V52_SEMI_LAGGARD_CONVERGENCE_POLICY, f)
                    for f in V52_SEMI_LAGGARD_CONVERGENCE_POLICY.__slots__
                },
                "max_symbol_notional_usd": 200_000.0,
            }
        )


def test_alpaca_regulatory_fees_and_taf_cap() -> None:
    assert alpaca_regulatory_fees_usd(0, 100.0) == 0.0
    assert alpaca_regulatory_fees_usd(500, 100.0) == pytest.approx(500 * CAT_PER_SHARE_USD)

    sell = alpaca_regulatory_fees_usd(-500, 100.0)
    expected = 500 * CAT_PER_SHARE_USD + 50_000.0 * (SEC_SELL_BPS / 10_000.0) + 500 * TAF_SELL_PER_SHARE_USD
    assert sell == pytest.approx(expected)

    large_sell = alpaca_regulatory_fees_usd(-100_000, 10.0)
    expected_large = 100_000 * CAT_PER_SHARE_USD + 1_000_000.0 * (SEC_SELL_BPS / 10_000.0) + 9.79
    assert large_sell == pytest.approx(expected_large)


def test_causal_beta_estimation_and_clipping() -> None:
    policy = V52_SEMI_LAGGARD_CONVERGENCE_POLICY
    synthetic_day: dict[str, list[float]] = {"SMH": [], "AMD": [], "INTC": []}
    for m in range(120):
        x = 100.0 * math.exp(0.01 * math.sin(m / 15.0))
        synthetic_day["SMH"].append(x)
        synthetic_day["AMD"].append(100.0 * math.exp(4.0 * 0.01 * math.sin(m / 15.0)))
        synthetic_day["INTC"].append(100.0)

    sub_policy = RelativeValuePolicy(
        **{
            **{f: getattr(policy, f) for f in policy.__slots__},
            "universe": ("AMD", "INTC"),
        }
    )
    betas = estimate_causal_sector_betas([synthetic_day], sub_policy)
    assert betas["AMD"] == pytest.approx(2.5)
    assert betas["INTC"] == pytest.approx(0.3)

    # Insufficient data defaults cleanly to 1.0
    assert estimate_causal_sector_betas([], sub_policy) == {"AMD": 1.0, "INTC": 1.0}


def test_residuals_symbol_cap_and_strict_causality() -> None:
    policy = V52_SEMI_LAGGARD_CONVERGENCE_POLICY
    res = compute_intraday_sector_residuals_bps(
        {"SMH": 101.0, "AMD": 99.0, "NVDA": 101.0},
        {"SMH": 100.0, "AMD": 100.0, "NVDA": 100.0},
        {"AMD": 1.0, "NVDA": 1.0},
        policy,
    )
    assert res["AMD"] > 190.0
    assert abs(res["NVDA"]) < 1e-6

    weights = compute_target_weights([("AMD", 10, 0.3)], {"AMD": 0.3}, policy)
    assert abs(weights["AMD"]) * policy.max_gross_notional_usd <= policy.max_symbol_notional_usd + 1e-6

    session = _flat_session("2026-10-01", length=60)
    closes = copy.deepcopy(session.closes)
    opens = copy.deepcopy(session.opens)
    for m in range(10, 30):
        closes["AMD"][m] = 98.0
        opens["AMD"][m] = 98.0
    betas = {sym: 1.0 for sym in DEFAULT_SEMI_UNIVERSE}

    base = simulate_relative_value_session(
        date=session.date,
        policy=policy,
        betas=betas,
        signal_closes=closes,
        signal_first_open=session.first_open,
        exec_opens=opens,
        exec_volumes=session.volumes,
        session_length=60,
        slippage_bps_per_side=2.0,
    )
    mut_closes = copy.deepcopy(closes)
    mut_opens = copy.deepcopy(opens)
    for m in range(21, 60):
        mut_closes["AMD"][m] = 150.0
        mut_opens["AMD"][m] = 150.0
    mutated = simulate_relative_value_session(
        date=session.date,
        policy=policy,
        betas=betas,
        signal_closes=mut_closes,
        signal_first_open=session.first_open,
        exec_opens=mut_opens,
        exec_volumes=session.volumes,
        session_length=60,
        slippage_bps_per_side=2.0,
    )
    assert [f for f in mutated.fills if f.minute <= 20] == [f for f in base.fills if f.minute <= 20]
    entry_gross = sum(f.notional_usd for f in base.fills if f.minute == 11)
    assert entry_gross <= policy.max_gross_notional_usd
    assert base.max_gross_notional_usd == 181_800.0
    assert base.max_symbol_notional_usd <= policy.max_symbol_notional_usd
    assert base.max_net_notional_usd <= policy.max_net_notional_usd


def test_prior_bar_participation_cap_and_early_close_flatten() -> None:
    policy = V52_SEMI_LAGGARD_CONVERGENCE_POLICY
    session = _flat_session("2026-11-27", length=210)
    closes = copy.deepcopy(session.closes)
    opens = copy.deepcopy(session.opens)
    volumes = copy.deepcopy(session.volumes)
    for m in range(10, 210):
        closes["AMD"][m] = 97.5
        opens["AMD"][m] = 97.5
    volumes["AMD"][10] = 400.0  # 25% cap = 100 shares; ignore huge volume at fill bar 11
    volumes["AMD"][11] = 1_000_000.0

    res = simulate_relative_value_session(
        date=session.date,
        policy=policy,
        betas={sym: 1.0 for sym in DEFAULT_SEMI_UNIVERSE},
        signal_closes=closes,
        signal_first_open=session.first_open,
        exec_opens=opens,
        exec_volumes=volumes,
        session_length=210,
        slippage_bps_per_side=2.0,
    )
    amd_entry = next(f for f in res.fills if f.symbol == "AMD" and f.minute == 11)
    assert amd_entry.delta_shares == 100
    assert res.flatten_minute == 208
    assert all(sh == 0 for sh in res.ending_shares.values())
    assert next(f for f in res.fills if f.reason == "eod_flatten").minute == 208


def test_distinct_two_slot_mode_and_controls_and_loso() -> None:
    policy = V52_SEMI_LAGGARD_TWO_SLOT_SESSION_POLICY
    session = _flat_session("2026-10-02", length=60)
    closes = copy.deepcopy(session.closes)
    opens = copy.deepcopy(session.opens)
    for m in range(10, 45):
        closes["AMD"][m] = 97.0
        opens["AMD"][m] = 97.0
        closes["NVDA"][m] = 98.0
        opens["NVDA"][m] = 98.0
    betas = {sym: 1.0 for sym in DEFAULT_SEMI_UNIVERSE}

    res = simulate_relative_value_session(
        date=session.date,
        policy=policy,
        betas=betas,
        signal_closes=closes,
        signal_first_open=session.first_open,
        exec_opens=opens,
        exec_volumes=session.volumes,
        session_length=60,
        slippage_bps_per_side=2.0,
    )
    entry_syms = {f.symbol for f in res.fills if f.minute == 11 and f.delta_shares > 0}
    assert entry_syms == {"AMD", "NVDA"}

    # Peer hedge control avoids SMH completely
    peer_res = simulate_relative_value_session(
        date=session.date,
        policy=policy,
        betas=betas,
        signal_closes=closes,
        signal_first_open=session.first_open,
        exec_opens=opens,
        exec_volumes=session.volumes,
        session_length=60,
        slippage_bps_per_side=2.0,
        hedge_mode="peers",
    )
    assert all(f.symbol != "SMH" for f in peer_res.fills)

    # Equal-weight placebo enters once at start_minute
    placebo_res = simulate_relative_value_session(
        date=session.date,
        policy=policy,
        betas=betas,
        signal_closes=closes,
        signal_first_open=session.first_open,
        exec_opens=opens,
        exec_volumes=session.volumes,
        session_length=60,
        slippage_bps_per_side=2.0,
        signal_mode="equal_weight_placebo",
    )
    assert placebo_res.rotations == 1

    # Full backtest + LOSO + summary + deterministic bootstrap
    raw_days = _build_synthetic_parity_sessions()
    syms = (*DEFAULT_SEMI_UNIVERSE, DEFAULT_SEMI_HEDGE_SYMBOL)
    clean_days = [
        CleanFeedSession(
            date=f"2026-10-{d + 1:02d}",
            session_length=390,
            opens={s: list(raw_days[d][s]) for s in syms},
            closes={s: list(raw_days[d][s]) for s in syms},
            volumes={s: [50_000.0] * 390 for s in syms},
            first_open={s: raw_days[d][s][0] for s in syms},
        )
        for d in range(len(raw_days))
    ]
    bt = simulate_relative_value_backtest(
        clean_days,
        clean_days,
        V52_SEMI_LAGGARD_BROAD_LADDER_POLICY,
        slippage_bps_per_side=2.0,
    )
    assert len(bt) == 2
    s1 = summarize_backtest(bt, bootstrap_draws=500, bootstrap_seed=7, is_split_count=1)
    s2 = summarize_backtest(bt, bootstrap_draws=500, bootstrap_seed=7, is_split_count=1)
    assert s1 == s2
    assert s1.total_net_usd == pytest.approx(s1.total_gross_usd - s1.total_slippage_usd - s1.total_reg_fees_usd)

    loso = run_loso_audit(clean_days, clean_days, V52_SEMI_LAGGARD_BROAD_LADDER_POLICY)
    assert set(loso.keys()) == set(DEFAULT_SEMI_UNIVERSE)


def test_clean_loader_never_backfills_bar_zero_from_prior_day(tmp_path: Path) -> None:
    (tmp_path / "sip").mkdir()
    (tmp_path / "iex").mkdir()
    sip_d1 = {"AMD": {"0": [100.0, 100.0, 100.0, 100.0, 1000]}, "SMH": {"0": [200.0, 200.0, 200.0, 200.0, 1000]}}
    sip_d2 = {
        "AMD": {"0": [150.0, 150.0, 150.0, 150.0, 1000], "1": [151.0, 151.0, 151.0, 151.0, 1000]},
        "SMH": {"0": [210.0, 210.0, 210.0, 210.0, 1000], "1": [211.0, 211.0, 211.0, 211.0, 1000]},
    }
    iex_d2 = {
        "AMD": {"1": [152.0, 152.0, 152.0, 153.0, 500]},  # bar 0 missing on IEX
        "SMH": {"0": [210.0, 210.0, 210.0, 210.0, 500], "1": [211.0, 211.0, 211.0, 211.0, 500]},
    }
    (tmp_path / "sip" / "2026-10-01.json").write_text(json.dumps(sip_d1))
    (tmp_path / "iex" / "2026-10-01.json").write_text(json.dumps(sip_d1))
    (tmp_path / "sip" / "2026-10-02.json").write_text(json.dumps(sip_d2))
    (tmp_path / "iex" / "2026-10-02.json").write_text(json.dumps(iex_d2))

    loaded = load_clean_feed_sessions(
        tmp_path,
        "iex",
        ("AMD", "SMH"),
        session_lengths={"2026-10-01": 2, "2026-10-02": 2},
    )
    day2 = loaded[1]
    assert day2.opens["AMD"][0] is None
    assert day2.closes["AMD"][0] is None
    assert day2.first_open["AMD"] == 152.0
    assert day2.closes["AMD"][1] == 153.0


def test_clean_loader_preserves_missing_execution_opens(tmp_path: Path) -> None:
    (tmp_path / "sip").mkdir()
    # 30-minute session where AMD bar 11 is missing on SIP while bar 10 and bars 12..29 exist.
    sip: dict[str, dict[str, list[float]]] = {sym: {} for sym in (*DEFAULT_SEMI_UNIVERSE, DEFAULT_SEMI_HEDGE_SYMBOL)}
    for m in range(30):
        for sym in sip:
            if sym == "AMD" and m == 11:
                continue
            px = 98.0 if (sym == "AMD" and m >= 10) else 100.0
            sip[sym][str(m)] = [px, px, px, px, 50_000.0]
    (tmp_path / "sip" / "2026-10-01.json").write_text(json.dumps(sip))

    loaded = load_clean_feed_sessions(
        tmp_path,
        "sip",
        (*DEFAULT_SEMI_UNIVERSE, DEFAULT_SEMI_HEDGE_SYMBOL),
        session_lengths={"2026-10-01": 30},
    )
    day = loaded[0]
    assert day.opens["AMD"][11] is None
    assert day.closes["AMD"][11] == 98.0
    assert day.volumes["AMD"][11] == 0.0

    # Simulator must skip minute 11 (missing open) and minute 12 (zero prior volume), filling at minute 13.
    res = simulate_relative_value_session(
        date=day.date,
        policy=V52_SEMI_LAGGARD_CONVERGENCE_POLICY,
        betas={sym: 1.0 for sym in DEFAULT_SEMI_UNIVERSE},
        signal_closes=day.closes,
        signal_first_open=day.first_open,
        exec_opens=day.opens,
        exec_volumes=day.volumes,
        session_length=day.session_length,
        slippage_bps_per_side=2.0,
    )
    assert all(f.minute != 11 for f in res.fills)
    assert all(f.minute != 12 for f in res.fills if f.symbol == "AMD")
    amd_entry = next(f for f in res.fills if f.symbol == "AMD" and f.delta_shares > 0)
    assert amd_entry.minute == 13


def test_clean_loader_uses_scheduled_session_length_and_detects_truncation(tmp_path: Path) -> None:
    assert scheduled_us_equity_session_length_minutes("2026-11-27") == 210
    assert scheduled_us_equity_session_length_minutes("2026-12-24") == 210
    assert scheduled_us_equity_session_length_minutes("2026-10-01") == 390
    assert scheduled_us_equity_session_length_minutes("2026-07-03") == 390  # observed holiday, not early close

    # Truncated regular-day SIP file (bars 0..299 only) must retain scheduled 390m length
    # and fail closed at flatten minute 388 instead of silently liquidating at minute 298.
    (tmp_path / "sip").mkdir()
    sip: dict[str, dict[str, list[float]]] = {sym: {} for sym in (*DEFAULT_SEMI_UNIVERSE, DEFAULT_SEMI_HEDGE_SYMBOL)}
    for m in range(300):
        for sym in sip:
            px = 98.0 if (sym == "AMD" and m >= 10) else 100.0
            sip[sym][str(m)] = [px, px, px, px, 50_000.0]
    (tmp_path / "sip" / "2026-10-01.json").write_text(json.dumps(sip))

    loaded = load_clean_feed_sessions(tmp_path, "sip", (*DEFAULT_SEMI_UNIVERSE, DEFAULT_SEMI_HEDGE_SYMBOL))
    day = loaded[0]
    assert day.session_length == 390
    assert day.opens["AMD"][388] is None

    with pytest.raises(RuntimeError, match="Missing execution price for held symbol"):
        simulate_relative_value_session(
            date=day.date,
            policy=V52_SEMI_LAGGARD_CONVERGENCE_POLICY,
            betas={sym: 1.0 for sym in DEFAULT_SEMI_UNIVERSE},
            signal_closes=day.closes,
            signal_first_open=day.first_open,
            exec_opens=day.opens,
            exec_volumes=day.volumes,
            session_length=day.session_length,
            slippage_bps_per_side=2.0,
        )


def test_post_cap_portfolio_limits_and_pending_exit_retry() -> None:
    policy = V52_SEMI_LAGGARD_CONVERGENCE_POLICY
    session = _flat_session("2026-10-05", length=60, volume=50_000.0)
    closes = copy.deepcopy(session.closes)
    opens = copy.deepcopy(session.opens)
    volumes = copy.deepcopy(session.volumes)
    for m in range(10, 21):
        closes["AMD"][m] = 98.0
        opens["AMD"][m] = 98.0
    for m in range(21, 35):
        closes["NVDA"][m] = 97.0
        opens["NVDA"][m] = 97.0
    volumes["AMD"][21] = 4.0  # 25% cap = 1 share at fill minute 22 (min_hold=10 from actual fill at 11)

    res = simulate_relative_value_session(
        date=session.date,
        policy=policy,
        betas={sym: 1.0 for sym in DEFAULT_SEMI_UNIVERSE},
        signal_closes=closes,
        signal_first_open=session.first_open,
        exec_opens=opens,
        exec_volumes=volumes,
        session_length=60,
        slippage_bps_per_side=2.0,
    )
    pos_22: dict[str, int] = {}
    for f in res.fills:
        if f.minute <= 22:
            pos_22[f.symbol] = pos_22.get(f.symbol, 0) + f.delta_shares
    gross_22 = sum(abs(sh * opens[sym][22]) for sym, sh in pos_22.items())
    net_22 = sum(sh * opens[sym][22] for sym, sh in pos_22.items())
    # At minute 22, AMD exit is participation-capped to -1 share (leaving 917 * $100 = $91,700),
    # while SMH closes completely because same-bar re-entry of slot 0 is blocked until exit executes.
    assert gross_22 == 91_700.0
    assert abs(net_22) <= policy.max_net_notional_usd + 1e-6
    assert pos_22.get("NVDA", 0) == 0
    amd_exit_22 = next(f for f in res.fills if f.symbol == "AMD" and f.minute == 22)
    assert amd_exit_22.delta_shares == -1
    # Pending target weights retry at minute 23: finish AMD exit within limits.
    amd_retry = next(f for f in res.fills if f.symbol == "AMD" and f.minute == 23 and f.reason == "rebalance")
    assert amd_retry.delta_shares == -917
    pos_23: dict[str, int] = {}
    for f in res.fills:
        if f.minute <= 23:
            pos_23[f.symbol] = pos_23.get(f.symbol, 0) + f.delta_shares
    gross_23 = sum(abs(sh * opens[sym][23]) for sym, sh in pos_23.items())
    assert gross_23 <= policy.max_gross_notional_usd + 1e-6
    assert pos_23.get("AMD", 0) == 0


def test_zero_volume_missing_flatten_prices_and_invalid_args() -> None:
    policy = V52_SEMI_LAGGARD_CONVERGENCE_POLICY
    zero_vol_session = _flat_session("2026-10-06", length=40, volume=0.0)
    closes = copy.deepcopy(zero_vol_session.closes)
    opens = copy.deepcopy(zero_vol_session.opens)
    volumes = copy.deepcopy(zero_vol_session.volumes)
    for m in range(10, 25):
        closes["AMD"][m] = 97.5
        opens["AMD"][m] = 97.5
    del volumes["NVDA"]

    zero_res = simulate_relative_value_session(
        date=zero_vol_session.date,
        policy=policy,
        betas={sym: 1.0 for sym in DEFAULT_SEMI_UNIVERSE},
        signal_closes=closes,
        signal_first_open=zero_vol_session.first_open,
        exec_opens=opens,
        exec_volumes=volumes,
        session_length=40,
        slippage_bps_per_side=2.0,
    )
    assert zero_res.fills == ()
    assert zero_res.net_pnl_usd == 0.0

    # Missing price on unheld symbol does NOT block flatten.
    base = _flat_session("2026-10-07", length=40, volume=50_000.0)
    base_closes = copy.deepcopy(base.closes)
    base_opens = copy.deepcopy(base.opens)
    for m in range(10, 40):
        base_closes["AMD"][m] = 97.5
        base_opens["AMD"][m] = 97.5
    unheld_opens = copy.deepcopy(base_opens)
    unheld_opens["INTC"][38] = None  # type: ignore[assignment]
    unheld_res = simulate_relative_value_session(
        date=base.date,
        policy=policy,
        betas={sym: 1.0 for sym in DEFAULT_SEMI_UNIVERSE},
        signal_closes=base_closes,
        signal_first_open=base.first_open,
        exec_opens=unheld_opens,
        exec_volumes=base.volumes,
        session_length=40,
        slippage_bps_per_side=2.0,
    )
    assert unheld_res.ending_shares["AMD"] == 0
    assert unheld_res.ending_shares["SMH"] == 0

    # Missing price on held symbol raises RuntimeError explicitly.
    held_opens = copy.deepcopy(base_opens)
    held_opens["AMD"][38] = None  # type: ignore[assignment]
    with pytest.raises(RuntimeError, match="Missing execution price for held symbol AMD"):
        simulate_relative_value_session(
            date=base.date,
            policy=policy,
            betas={sym: 1.0 for sym in DEFAULT_SEMI_UNIVERSE},
            signal_closes=base_closes,
            signal_first_open=base.first_open,
            exec_opens=held_opens,
            exec_volumes=base.volumes,
            session_length=40,
            slippage_bps_per_side=2.0,
        )

    # Reject placebo + peers
    with pytest.raises(ValueError, match="equal_weight_placebo"):
        simulate_relative_value_session(
            date=base.date,
            policy=policy,
            betas={sym: 1.0 for sym in DEFAULT_SEMI_UNIVERSE},
            signal_closes=base_closes,
            signal_first_open=base.first_open,
            exec_opens=base_opens,
            exec_volumes=base.volumes,
            session_length=40,
            slippage_bps_per_side=2.0,
            hedge_mode="peers",
            signal_mode="equal_weight_placebo",
        )

    # Reject non-positive / bool execution_delay_minutes in policy & simulator
    for bad_delay in (0, -1, True):
        with pytest.raises(ValueError, match="execution_delay_minutes"):
            RelativeValuePolicy(
                **{
                    **{f: getattr(policy, f) for f in policy.__slots__},
                    "execution_delay_minutes": bad_delay,
                }
            )
        with pytest.raises(ValueError, match="execution_delay_minutes"):
            simulate_relative_value_session(
                date=base.date,
                policy=policy,
                betas={sym: 1.0 for sym in DEFAULT_SEMI_UNIVERSE},
                signal_closes=base_closes,
                signal_first_open=base.first_open,
                exec_opens=base_opens,
                exec_volumes=base.volumes,
                session_length=40,
                slippage_bps_per_side=2.0,
                execution_delay_minutes=bad_delay,
            )


def test_late_fill_skip_and_open_position_mark_to_market() -> None:
    policy = V52_SEMI_LAGGARD_CONVERGENCE_POLICY
    late_policy = RelativeValuePolicy(
        **{
            **{f: getattr(policy, f) for f in policy.__slots__},
            "entry_cutoff_minutes_before_close": 1,
        }
    )
    session = _flat_session("2026-10-08", length=40, volume=50_000.0)
    closes = copy.deepcopy(session.closes)
    opens = copy.deepcopy(session.opens)
    closes["AMD"][38] = 97.0
    opens["AMD"][38] = 97.0
    late_res = simulate_relative_value_session(
        date=session.date,
        policy=late_policy,
        betas={sym: 1.0 for sym in DEFAULT_SEMI_UNIVERSE},
        signal_closes=closes,
        signal_first_open=session.first_open,
        exec_opens=opens,
        exec_volumes=session.volumes,
        session_length=40,
        slippage_bps_per_side=2.0,
    )
    assert late_res.fills == ()

    # Open-position mark-to-market tracks intrabar exposure jump without a rebalance.
    mtm_closes = copy.deepcopy(session.closes)
    mtm_opens = copy.deepcopy(session.opens)
    for m in range(10, 40):
        mtm_closes["AMD"][m] = 98.0
        mtm_opens["AMD"][m] = 98.0
    mtm_closes["AMD"][20] = 107.8
    mtm_opens["AMD"][20] = 107.8
    mtm_closes["SMH"][20] = 110.0
    mtm_opens["SMH"][20] = 110.0
    mtm_res = simulate_relative_value_session(
        date="2026-10-09",
        policy=policy,
        betas={sym: 1.0 for sym in DEFAULT_SEMI_UNIVERSE},
        signal_closes=mtm_closes,
        signal_first_open=session.first_open,
        exec_opens=mtm_opens,
        exec_volumes=session.volumes,
        session_length=40,
        slippage_bps_per_side=2.0,
    )
    assert mtm_res.max_gross_notional_usd > policy.max_gross_notional_usd * 1.05
    assert mtm_res.max_symbol_notional_usd > 95_000.0


def test_continues_processing_exits_after_entry_cutoff() -> None:
    policy = V52_SEMI_LAGGARD_CONVERGENCE_POLICY
    session = _flat_session("2026-10-10", length=60, volume=50_000.0)
    closes = copy.deepcopy(session.closes)
    opens = copy.deepcopy(session.opens)
    # AMD enters at minute 11, converges at minute 51 (inside cutoff [50..57]) -> exits at 52.
    for m in range(10, 51):
        closes["AMD"][m] = 98.0
        opens["AMD"][m] = 98.0
    # NVDA lags at minute 52 (inside cutoff) -> must NOT open a new position.
    for m in range(52, 60):
        closes["NVDA"][m] = 97.0
        opens["NVDA"][m] = 97.0

    res = simulate_relative_value_session(
        date=session.date,
        policy=policy,
        betas={sym: 1.0 for sym in DEFAULT_SEMI_UNIVERSE},
        signal_closes=closes,
        signal_first_open=session.first_open,
        exec_opens=opens,
        exec_volumes=session.volumes,
        session_length=60,
        slippage_bps_per_side=2.0,
    )
    amd_exit = next(f for f in res.fills if f.symbol == "AMD" and f.delta_shares < 0)
    assert amd_exit.minute == 52
    assert amd_exit.reason == "rebalance"
    assert all(f.symbol != "NVDA" for f in res.fills)
    assert res.ending_shares["AMD"] == 0
    assert res.ending_shares["SMH"] == 0


def test_unknown_residual_max_hold_without_signals_and_delayed_fill_clock() -> None:
    policy = V52_SEMI_LAGGARD_CONVERGENCE_POLICY
    base = _flat_session("2026-10-11", length=60, volume=50_000.0)

    # 1. Missing AMD signal close at minute 25 must NOT trigger a convergence exit.
    miss_closes = copy.deepcopy(base.closes)
    miss_opens = copy.deepcopy(base.opens)
    for m in range(10, 40):
        miss_closes["AMD"][m] = 98.0
        miss_opens["AMD"][m] = 98.0
    miss_closes["AMD"][25] = None  # type: ignore[assignment]
    miss_res = simulate_relative_value_session(
        date="2026-10-11",
        policy=policy,
        betas={sym: 1.0 for sym in DEFAULT_SEMI_UNIVERSE},
        signal_closes=miss_closes,
        signal_first_open=base.first_open,
        exec_opens=miss_opens,
        exec_volumes=base.volumes,
        session_length=60,
        slippage_bps_per_side=2.0,
    )
    assert all(f.minute not in (26, 27) for f in miss_res.fills)
    assert next(f for f in miss_res.fills if f.symbol == "AMD" and f.delta_shares < 0).minute == 41

    # 2. Benchmark outage from minute 20 onward still enforces max_hold_minutes=15 (filled at 11 -> exit at 27).
    outage_closes = copy.deepcopy(base.closes)
    outage_opens = copy.deepcopy(base.opens)
    for m in range(10, 20):
        outage_closes["AMD"][m] = 98.0
        outage_opens["AMD"][m] = 98.0
    for m in range(20, 60):
        outage_closes["SMH"][m] = None  # type: ignore[assignment]
    outage_policy = RelativeValuePolicy(**{**{f: getattr(policy, f) for f in policy.__slots__}, "max_hold_minutes": 15})
    outage_res = simulate_relative_value_session(
        date="2026-10-12",
        policy=outage_policy,
        betas={sym: 1.0 for sym in DEFAULT_SEMI_UNIVERSE},
        signal_closes=outage_closes,
        signal_first_open=base.first_open,
        exec_opens=outage_opens,
        exec_volumes=base.volumes,
        session_length=60,
        slippage_bps_per_side=2.0,
    )
    outage_exit = next(f for f in outage_res.fills if f.symbol == "AMD" and f.delta_shares < 0)
    assert outage_exit.minute == 27
    assert outage_exit.reason == "rebalance"

    # 3. Delayed fills (5m) keep inventory open until execution minute 25 so a +30% spike at 22 is marked.
    delayed_closes = copy.deepcopy(base.closes)
    delayed_opens = copy.deepcopy(base.opens)
    for m in range(10, 20):
        delayed_closes["AMD"][m] = 98.0
        delayed_opens["AMD"][m] = 98.0
    delayed_opens["AMD"][22] = 130.0
    delayed_closes["AMD"][22] = 130.0
    delayed_policy = RelativeValuePolicy(
        **{**{f: getattr(policy, f) for f in policy.__slots__}, "execution_delay_minutes": 5}
    )
    delayed_res = simulate_relative_value_session(
        date="2026-10-13",
        policy=delayed_policy,
        betas={sym: 1.0 for sym in DEFAULT_SEMI_UNIVERSE},
        signal_closes=delayed_closes,
        signal_first_open=base.first_open,
        exec_opens=delayed_opens,
        exec_volumes=base.volumes,
        session_length=60,
        slippage_bps_per_side=2.0,
    )
    assert next(f for f in delayed_res.fills if f.symbol == "AMD" and f.delta_shares > 0).minute == 15
    assert next(f for f in delayed_res.fills if f.symbol == "AMD" and f.delta_shares < 0).minute == 30
    # AMD entered at 98 (918 shares) spikes to 130 ($119,340) while short SMH stays at $90,000 -> gross = $209,340.
    assert delayed_res.max_gross_notional_usd == 209_340.0
    assert delayed_res.max_symbol_notional_usd == 119_340.0


def test_max_hold_exit_before_reentry_and_min_hold_starts_at_fill() -> None:
    policy = V52_SEMI_LAGGARD_CONVERGENCE_POLICY
    base = _flat_session("2026-10-14", length=60, volume=50_000.0)

    # 1. Persistent AMD lag with max_hold_minutes=15 exits at minute 27 before re-entering.
    persist_closes = copy.deepcopy(base.closes)
    persist_opens = copy.deepcopy(base.opens)
    for m in range(10, 51):
        persist_closes["AMD"][m] = 98.0
        persist_opens["AMD"][m] = 98.0
    persist_policy = RelativeValuePolicy(
        **{**{f: getattr(policy, f) for f in policy.__slots__}, "max_hold_minutes": 15}
    )
    persist_res = simulate_relative_value_session(
        date="2026-10-14",
        policy=persist_policy,
        betas={sym: 1.0 for sym in DEFAULT_SEMI_UNIVERSE},
        signal_closes=persist_closes,
        signal_first_open=base.first_open,
        exec_opens=persist_opens,
        exec_volumes=base.volumes,
        session_length=60,
        slippage_bps_per_side=2.0,
    )
    first_exit = next(f for f in persist_res.fills if f.symbol == "AMD" and f.delta_shares < 0)
    assert first_exit.minute == 27
    assert first_exit.reason == "rebalance"

    # 2. Entry delayed by zero prior-bar volume through minute 23 -> actual fill at 25.
    # Convergence at minute 25 must hold min_hold_minutes=10 from actual fill (exit at 36).
    delayed_closes = copy.deepcopy(base.closes)
    delayed_opens = copy.deepcopy(base.opens)
    delayed_vols = copy.deepcopy(base.volumes)
    for m in range(10, 25):
        delayed_closes["AMD"][m] = 98.0
        delayed_opens["AMD"][m] = 98.0
        delayed_vols["AMD"][m] = 0.0
    delayed_vols["AMD"][24] = 50_000.0
    delayed_res = simulate_relative_value_session(
        date="2026-10-15",
        policy=policy,
        betas={sym: 1.0 for sym in DEFAULT_SEMI_UNIVERSE},
        signal_closes=delayed_closes,
        signal_first_open=base.first_open,
        exec_opens=delayed_opens,
        exec_volumes=delayed_vols,
        session_length=60,
        slippage_bps_per_side=2.0,
    )
    amd_entry = next(f for f in delayed_res.fills if f.symbol == "AMD" and f.delta_shares > 0)
    amd_exit = next(f for f in delayed_res.fills if f.symbol == "AMD" and f.delta_shares < 0)
    assert amd_entry.minute == 25
    assert amd_exit.minute == 36
