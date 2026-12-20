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
    assert base.max_gross_notional_usd <= policy.max_gross_notional_usd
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

    loaded = load_clean_feed_sessions(tmp_path, "iex", ("AMD", "SMH"))
    day2 = loaded[1]
    assert day2.opens["AMD"][0] is None
    assert day2.closes["AMD"][0] is None
    assert day2.first_open["AMD"] == 152.0
    assert day2.closes["AMD"][1] == 153.0
