"""Synthetic unit, regression, and negative-control tests for opposing_spread_study."""

from __future__ import annotations

import json
import math

import pytest

from bayn_research.jev.opposing_spread_study import (
    Bar1m,
    BarBook,
    ProposalRecord,
    Quote5s,
    QuoteBook,
    SpreadStudyConfig,
    parse_iso_utc_s,
    parse_quotes_5s_rows,
    simulate_portfolio_arm,
    verify_future_mutation_causality,
)


def _ts(date: str, hhmmss: str) -> int:
    return parse_iso_utc_s(f"{date}T{hhmmss}Z")


def _make_prop(
    date: str,
    symbol: str,
    side: str,
    hhmmss_src: str,
    hhmmss_comp: str,
    entry_px: float = 100.0,
    stop_bps: float = 50.0,
    target_bps: float = 100.0,
    p_conf: float = 0.78,
    p_stop: float = 0.80,
    cluster: str = "MEGACAP_TECH",
) -> ProposalRecord:
    sgn = 1.0 if side == "LONG" else -1.0
    stop_px = entry_px * (1.0 - sgn * stop_bps / 10_000.0)
    target_px = entry_px * (1.0 + sgn * target_bps / 10_000.0)
    return ProposalRecord(
        date=date,
        symbol=symbol,
        cluster=cluster,
        side=side,
        setup="SUPPORT_RECOVERY" if side == "LONG" else "RESISTANCE_REJECTION",
        model="jev-1.14.0",
        p_conf=p_conf,
        p_stop=p_stop,
        p_obs=0.1,
        comp_score=0.72,
        cal_only_ev=0.15,
        strict_da=(p_conf >= 0.70 and p_stop >= 0.70),
        joint_da=(p_conf >= 0.70 and p_stop > 0.50 and (p_conf + p_stop) >= 1.40),
        rejected_low=(p_conf <= 0.30),
        v54_struct_ok=True,
        ts_src=_ts(date, hhmmss_src),
        ts_comp=_ts(date, hhmmss_comp),
        mins_open=30,
        entry_px=entry_px,
        stop_px=stop_px,
        target_px=target_px,
        stop_bps=stop_bps,
        target_bps=target_bps,
        raw_rr=target_bps / stop_bps,
    )


def _make_day_bars(date: str, symbol: str, start_px: float, end_px: float, volume: float = 50_000.0) -> list[Bar1m]:
    t0 = _ts(date, "14:30:00")
    t_end = _ts(date, "21:00:00")
    n = (t_end - t0) // 60
    bars: list[Bar1m] = []
    for i in range(n):
        frac = i / max(1, n - 1)
        px = start_px + (end_px - start_px) * frac
        bars.append(Bar1m(ts_s=t0 + i * 60, open=px, high=px * 1.0005, low=px * 0.9995, close=px, volume=volume))
    return bars


def _make_day_quotes(
    date: str,
    symbol: str,
    bid_at_t: dict[int, tuple[float, float, float, float]],
) -> list[Quote5s]:
    return [
        Quote5s(ts_s=ts, last_bid=b, last_ask=a, last_bid_sz=bsz, last_ask_sz=asz)
        for ts, (b, a, bsz, asz) in sorted(bid_at_t.items())
    ]


def test_quote_schema_forbids_first_price_last_size_mixing() -> None:
    rows = [
        {
            "symbol": "NVDA",
            "bucket_5s_utc": "2026-11-16T15:00:05Z",
            "first_bid": "10.00",
            "first_ask": "10.01",
            "last_bid": "100.00",
            "last_ask": "100.05",
            "last_bid_sz": "250",
            "last_ask_sz": "300",
        }
    ]
    book = parse_quotes_5s_rows(rows)
    q = book.by_key[("NVDA", "2026-11-16")][0]
    assert q.last_bid == 100.00
    assert q.last_ask == 100.05
    assert q.last_bid_sz == 250.0
    assert q.last_ask_sz == 300.0
    assert not hasattr(q, "first_bid")
    assert not hasattr(q, "first_ask")


def test_chronological_release_blocks_early_cash_and_slot_reuse() -> None:
    d = "2026-11-16"
    # Long #1 enters at 15:00:05, hits target at 15:05:00 -> released at 15:06:00.
    # Five proposals arrive at 15:00:00 (only 4 slots), another at 15:03:00 (blocked), 15:07:00 (allowed).
    syms = ["AAPL", "AMZN", "GOOGL", "META", "MSFT", "NFLX"]
    props = [
        _make_prop(d, syms[0], "LONG", "14:59:00", "15:00:00", target_bps=15.0),
        _make_prop(d, syms[1], "LONG", "14:59:00", "15:00:00", target_bps=500.0),
        _make_prop(d, syms[2], "LONG", "14:59:00", "15:00:00", target_bps=500.0),
        _make_prop(d, syms[3], "LONG", "14:59:00", "15:00:00", target_bps=500.0),
        _make_prop(d, syms[4], "LONG", "15:02:00", "15:03:00", target_bps=500.0),
        _make_prop(d, syms[5], "LONG", "15:06:00", "15:07:00", target_bps=500.0),
    ]
    bars_map: dict[tuple[str, str], list[Bar1m]] = {}
    quotes_map: dict[tuple[str, str], list[Quote5s]] = {}
    for sym in syms:
        bars_map[(sym, d)] = _make_day_bars(d, sym, 100.0, 100.0, volume=100_000.0)
        quotes_map[(sym, d)] = _make_day_quotes(
            d,
            sym,
            {
                _ts(d, "15:00:05"): (99.98, 100.02, 500.0, 500.0),
                _ts(d, "15:03:05"): (99.98, 100.02, 500.0, 500.0),
                _ts(d, "15:06:05"): (100.20, 100.22, 500.0, 500.0),
                _ts(d, "15:07:05"): (99.98, 100.02, 500.0, 500.0),
                _ts(d, "20:55:05"): (100.00, 100.02, 500.0, 500.0),
            },
        )
    # Force AAPL (syms[0]) to hit its +15bp target during bar 15:05:00 -> exit quote at 15:06:05
    t_hit = _ts(d, "15:05:00")
    bars_map[(syms[0], d)] = [
        Bar1m(b.ts_s, b.open, 100.30 if b.ts_s == t_hit else b.high, b.low, b.close, b.volume)
        for b in bars_map[(syms[0], d)]
    ]
    # 1. With fixed $93,005.28 cash & $36k name cap, AAPL ($36k), AMZN ($36k), GOOGL (~$21k) exhaust cash;
    #    META (15:00) and MSFT (15:03) reject with ZERO_SHARES; NFLX (15:07) enters after AAPL releases cash.
    cfg_cash = SpreadStudyConfig(capital_usd=93_005.28, max_concurrent_positions=4, max_same_dir_per_cluster=4)
    res_cash = simulate_portfolio_arm(
        "CHRONO_CASH_TEST",
        props,
        QuoteBook.from_records(quotes_map),
        BarBook.from_records(bars_map),
        mode="DIRECTIONAL",
        exit_mode="TARGET_1X",
        cfg=cfg_cash,
        dates=(d,),
    )
    assert res_cash.legs_committed == 4
    assert res_cash.rejection_counts.get("ZERO_SHARES") == 2
    assert "META" not in res_cash.symbol_pnl_usd
    assert "MSFT" not in res_cash.symbol_pnl_usd
    assert "NFLX" in res_cash.symbol_pnl_usd

    # 2. With $20k name cap (so 4 positions <= $80k fit inside $93,005.28 cash), MSFT (15:03) is blocked by SLOTS;
    #    NFLX (15:07) enters ONLY after AAPL releases its slot at 15:06:05!
    cfg_slot = SpreadStudyConfig(
        capital_usd=93_005.28, name_cap_usd=20_000.0, max_concurrent_positions=4, max_same_dir_per_cluster=4
    )
    res_slot = simulate_portfolio_arm(
        "CHRONO_SLOT_TEST",
        props,
        QuoteBook.from_records(quotes_map),
        BarBook.from_records(bars_map),
        mode="DIRECTIONAL",
        exit_mode="TARGET_1X",
        cfg=cfg_slot,
        dates=(d,),
    )
    assert res_slot.legs_committed == 5
    assert res_slot.rejection_counts.get("SLOTS") == 1
    assert "MSFT" not in res_slot.symbol_pnl_usd
    assert "NFLX" in res_slot.symbol_pnl_usd


def test_async_leg2_failure_unwinds_leg1_never_retroactively_cancels() -> None:
    d = "2026-11-16"
    props = [
        _make_prop(d, "AAPL", "LONG", "15:00:00", "15:00:00"),
        _make_prop(d, "MSFT", "SHORT", "15:00:00", "15:00:01"),
    ]
    bars_map = {
        ("AAPL", d): _make_day_bars(d, "AAPL", 100.0, 100.0),
        ("MSFT", d): _make_day_bars(d, "MSFT", 100.0, 100.0),
    }
    # At pre-submit (15:00:05) BOTH legs have tight quotes & size.
    # At async leg-2 fill (15:00:10 = t1 + 5s), MSFT widens > 10bp -> leg 2 fails -> AAPL MUST unwind!
    quotes_map = {
        ("AAPL", d): _make_day_quotes(
            d,
            "AAPL",
            {
                _ts(d, "15:00:05"): (99.98, 100.02, 500.0, 500.0),
                _ts(d, "15:00:15"): (99.90, 99.94, 500.0, 500.0),
                _ts(d, "20:55:05"): (100.00, 100.02, 500.0, 500.0),
            },
        ),
        ("MSFT", d): _make_day_quotes(
            d,
            "MSFT",
            {
                _ts(d, "15:00:05"): (99.98, 100.02, 500.0, 500.0),
                _ts(d, "15:00:15"): (99.50, 100.50, 500.0, 500.0),  # 100bp wide!
                _ts(d, "20:55:05"): (100.00, 100.02, 500.0, 500.0),
            },
        ),
    }
    res = simulate_portfolio_arm(
        "ASYNC_UNWIND",
        props,
        QuoteBook.from_records(quotes_map),
        BarBook.from_records(bars_map),
        mode="OPPOSING_PAIR",
        exit_mode="EOD",
        pair_win_s=300,
        async_lag_s=5,
        dates=(d,),
    )
    assert res.pairs_filled == 0
    assert res.async_unwinds == 1
    assert res.async_unwind_pnl_usd < 0.0
    assert res.daily_pnl_usd[d] == res.async_unwind_pnl_usd
    assert res.rejection_counts.get("LEG2_ASYNC_WIDE_SPREAD") == 1


def test_no_displayed_size_or_minute_volume_reuse() -> None:
    d = "2026-11-16"
    # Two LONG proposals targeting the same 5s bucket; first leg depletes all displayed ask size.
    # Only 20 shares displayed on AAPL ask at 15:00:05 -> first leg uses all 20; second attempt sees NO_DISP_SIZE.
    props = [
        _make_prop(d, "AAPL", "LONG", "15:00:00", "15:00:00", target_bps=20.0),
        _make_prop(d, "AAPL", "LONG", "15:00:00", "15:00:02", target_bps=20.0),
    ]
    bars_map = {("AAPL", d): _make_day_bars(d, "AAPL", 100.0, 100.0, volume=100_000.0)}
    quotes_map = {
        ("AAPL", d): _make_day_quotes(
            d,
            "AAPL",
            {
                _ts(d, "15:00:05"): (99.99, 100.01, 20.0, 20.0),
                _ts(d, "20:55:05"): (100.00, 100.02, 100.0, 100.0),
            },
        )
    }
    res = simulate_portfolio_arm(
        "NO_REUSE",
        props,
        QuoteBook.from_records(quotes_map),
        BarBook.from_records(bars_map),
        mode="DIRECTIONAL",
        exit_mode="EOD",
        dates=(d,),
    )
    assert res.legs_committed == 1

    # Also verify 25% previous completed 1m volume cap: vol=100 -> max 25 shares ($2,500 notional, not $36k!)
    bars_low_vol = {("AAPL", d): _make_day_bars(d, "AAPL", 100.0, 100.0, volume=100.0)}
    quotes_big_sz = {
        ("AAPL", d): _make_day_quotes(
            d,
            "AAPL",
            {
                _ts(d, "15:00:05"): (99.99, 100.01, 5000.0, 5000.0),
                _ts(d, "20:55:05"): (100.00, 100.02, 5000.0, 5000.0),
            },
        )
    }
    res_vol = simulate_portfolio_arm(
        "VOL_CAP",
        [props[0]],
        QuoteBook.from_records(quotes_big_sz),
        BarBook.from_records(bars_low_vol),
        mode="DIRECTIONAL",
        exit_mode="EOD",
        dates=(d,),
    )
    assert res_vol.legs_committed == 1
    assert res_vol.peak_gross_usd < 2_600.0


def test_incomplete_unknown_and_idle_dates_retained_in_denominator() -> None:
    d_active = "2026-11-16"
    d_idle = "2026-11-27"
    d_unknown = "2026-12-04"
    props = [_make_prop(d_active, "AAPL", "LONG", "15:00:00", "15:00:00")]
    bars_map = {("AAPL", d_active): _make_day_bars(d_active, "AAPL", 100.0, 102.0)}
    quotes_map = {
        ("AAPL", d_active): _make_day_quotes(
            d_active,
            "AAPL",
            {
                _ts(d_active, "15:00:05"): (99.99, 100.01, 1000.0, 1000.0),
                _ts(d_active, "20:55:05"): (101.99, 102.01, 1000.0, 1000.0),
            },
        )
    }
    res = simulate_portfolio_arm(
        "DENOM_TEST",
        props,
        QuoteBook.from_records(quotes_map),
        BarBook.from_records(bars_map),
        mode="DIRECTIONAL",
        exit_mode="EOD",
        dates=(d_active, d_idle, d_unknown),
    )
    assert res.daily_pnl_usd[d_active] > 0.0
    assert res.daily_pnl_usd[d_idle] == 0.0
    assert res.daily_pnl_usd[d_unknown] == 0.0
    assert math.isclose(res.mean_24d_usd, res.daily_pnl_usd[d_active] / 3.0, abs_tol=0.02)
    assert math.isclose(res.mean_23d_known_usd, res.daily_pnl_usd[d_active] / 2.0, abs_tol=0.02)


def test_capital_short_reserve_name_cap_risk_cap_and_cluster_caps() -> None:
    d = "2026-11-16"
    # Three SEMI LONG proposals -> max_same_dir_per_cluster=2 must reject the 3rd with CLUSTER!
    props = [
        _make_prop(d, "NVDA", "LONG", "15:00:00", "15:00:00", cluster="SEMICONDUCTORS", stop_bps=25.0),
        _make_prop(d, "INTC", "LONG", "15:00:00", "15:00:00", cluster="SEMICONDUCTORS", stop_bps=25.0),
        _make_prop(d, "AMD", "LONG", "15:00:00", "15:00:00", cluster="SEMICONDUCTORS", stop_bps=25.0),
    ]
    bars_map = {(sym, d): _make_day_bars(d, sym, 100.0, 100.0, volume=1_000_000.0) for sym in ("NVDA", "INTC", "AMD")}
    quotes_map = {
        (sym, d): _make_day_quotes(
            d,
            sym,
            {
                _ts(d, "15:00:05"): (99.99, 100.01, 10_000.0, 10_000.0),
                _ts(d, "20:55:05"): (99.99, 100.01, 10_000.0, 10_000.0),
            },
        )
        for sym in ("NVDA", "INTC", "AMD")
    }
    res = simulate_portfolio_arm(
        "CLUSTER_AND_CAP",
        props,
        QuoteBook.from_records(quotes_map),
        BarBook.from_records(bars_map),
        mode="DIRECTIONAL",
        exit_mode="EOD",
        dates=(d,),
    )
    assert res.legs_committed == 2
    assert res.rejection_counts.get("CLUSTER") == 1
    # Name cap = $36,000 per position -> 2 positions <= $72,000 peak gross
    assert res.peak_gross_usd <= 72_100.0


def test_future_mutation_causality_invariance() -> None:
    d = "2026-11-16"
    props = [
        _make_prop(d, "AAPL", "LONG", "15:00:00", "15:00:00"),
        _make_prop(d, "MSFT", "SHORT", "15:00:00", "15:00:01"),
        _make_prop(d, "AMZN", "LONG", "16:00:00", "16:00:00"),
    ]
    bars_map = {(sym, d): _make_day_bars(d, sym, 100.0, 101.0) for sym in ("AAPL", "MSFT", "AMZN")}
    quotes_map = {
        (sym, d): _make_day_quotes(
            d,
            sym,
            {
                _ts(d, "15:00:05"): (99.98, 100.02, 500.0, 500.0),
                _ts(d, "15:00:15"): (99.98, 100.02, 500.0, 500.0),
                _ts(d, "16:00:05"): (100.50, 100.54, 500.0, 500.0),
                _ts(d, "20:55:05"): (101.00, 101.04, 500.0, 500.0),
            },
        )
        for sym in ("AAPL", "MSFT", "AMZN")
    }
    ok = verify_future_mutation_causality(
        props,
        QuoteBook.from_records(quotes_map),
        BarBook.from_records(bars_map),
        cutoff_ts_s=_ts(d, "15:05:00"),
        mode="OPPOSING_PAIR",
        pair_win_s=300,
        async_lag_s=5,
        dates=(d,),
    )
    assert ok is True


def test_synthetic_positive_dispersion_vs_inverted_negative_control_and_cost_stress() -> None:
    d = "2026-11-16"
    props = [
        _make_prop(d, "AAPL", "LONG", "15:00:00", "15:00:00"),
        _make_prop(d, "MSFT", "SHORT", "15:00:00", "15:00:01"),
    ]
    bars_map = {
        ("AAPL", d): _make_day_bars(d, "AAPL", 100.0, 100.8, volume=200_000.0),
        ("MSFT", d): _make_day_bars(d, "MSFT", 100.0, 99.2, volume=200_000.0),
    }
    quotes_map = {
        ("AAPL", d): _make_day_quotes(
            d,
            "AAPL",
            {
                _ts(d, "15:00:05"): (99.99, 100.01, 1000.0, 1000.0),
                _ts(d, "20:55:05"): (100.79, 100.81, 1000.0, 1000.0),
            },
        ),
        ("MSFT", d): _make_day_quotes(
            d,
            "MSFT",
            {
                _ts(d, "15:00:05"): (99.99, 100.01, 1000.0, 1000.0),
                _ts(d, "20:55:05"): (99.19, 99.21, 1000.0, 1000.0),
            },
        ),
    }
    qb = QuoteBook.from_records(quotes_map)
    bb = BarBook.from_records(bars_map)
    r2 = simulate_portfolio_arm(
        "GEN_2",
        props,
        qb,
        bb,
        mode="OPPOSING_PAIR",
        async_lag_s=0,
        cfg=SpreadStudyConfig(extra_bp_per_side=2.0),
        dates=(d,),
    )
    r3 = simulate_portfolio_arm(
        "GEN_3",
        props,
        qb,
        bb,
        mode="OPPOSING_PAIR",
        async_lag_s=0,
        cfg=SpreadStudyConfig(extra_bp_per_side=3.0),
        dates=(d,),
    )
    r5 = simulate_portfolio_arm(
        "GEN_5",
        props,
        qb,
        bb,
        mode="OPPOSING_PAIR",
        async_lag_s=0,
        cfg=SpreadStudyConfig(extra_bp_per_side=5.0),
        dates=(d,),
    )
    neg = simulate_portfolio_arm(
        "SWAP",
        props,
        qb,
        bb,
        mode="OPPOSING_PAIR",
        async_lag_s=0,
        swap_sides=True,
        cfg=SpreadStudyConfig(extra_bp_per_side=2.0),
        dates=(d,),
    )

    assert r2.pairs_filled == 1
    assert r2.mean_24d_usd > 0.0
    assert neg.mean_24d_usd < 0.0
    assert r2.mean_24d_usd > r3.mean_24d_usd > r5.mean_24d_usd


def test_double_run_byte_identical_determinism() -> None:
    d = "2026-11-16"
    props = [
        _make_prop(d, "AAPL", "LONG", "15:00:00", "15:00:00"),
        _make_prop(d, "MSFT", "SHORT", "15:00:00", "15:00:01"),
    ]
    bars_map = {
        ("AAPL", d): _make_day_bars(d, "AAPL", 100.0, 100.5),
        ("MSFT", d): _make_day_bars(d, "MSFT", 100.0, 99.5),
    }
    quotes_map = {
        ("AAPL", d): _make_day_quotes(
            d,
            "AAPL",
            {_ts(d, "15:00:05"): (99.99, 100.01, 500.0, 500.0), _ts(d, "20:55:05"): (100.49, 100.51, 500.0, 500.0)},
        ),
        ("MSFT", d): _make_day_quotes(
            d,
            "MSFT",
            {_ts(d, "15:00:05"): (99.99, 100.01, 500.0, 500.0), _ts(d, "20:55:05"): (99.49, 99.51, 500.0, 500.0)},
        ),
    }
    qb = QuoteBook.from_records(quotes_map)
    bb = BarBook.from_records(bars_map)
    a = simulate_portfolio_arm("DET", props, qb, bb, mode="OPPOSING_PAIR", async_lag_s=0, dates=(d,))
    b = simulate_portfolio_arm("DET", props, qb, bb, mode="OPPOSING_PAIR", async_lag_s=0, dates=(d,))
    assert json.dumps(a.daily_pnl_usd, sort_keys=True) == json.dumps(b.daily_pnl_usd, sort_keys=True)
    assert a == b


def test_short_reserve_caps_notional_at_two_x_cash() -> None:
    d = "2026-11-16"
    # With $10,000 cash and 150% short reserve (0.5x net free cash), max short notional is $20,000.
    props = [_make_prop(d, "AAPL", "SHORT", "15:00:00", "15:00:00", stop_bps=15.0)]
    bars_map = {("AAPL", d): _make_day_bars(d, "AAPL", 100.0, 100.0, volume=1_000_000.0)}
    quotes_map = {
        ("AAPL", d): _make_day_quotes(
            d,
            "AAPL",
            {
                _ts(d, "15:00:05"): (100.00, 100.02, 5000.0, 5000.0),
                _ts(d, "20:55:05"): (100.00, 100.02, 5000.0, 5000.0),
            },
        )
    }
    cfg = SpreadStudyConfig(capital_usd=10_000.0, risk_budget_bps=500.0, name_cap_usd=36_000.0)
    res = simulate_portfolio_arm(
        "SHORT_RES",
        props,
        QuoteBook.from_records(quotes_map),
        BarBook.from_records(bars_map),
        mode="DIRECTIONAL",
        exit_mode="EOD",
        cfg=cfg,
        dates=(d,),
    )
    assert res.legs_committed == 1
    assert res.peak_gross_usd <= 20_001.0
    assert res.peak_gross_usd > 19_800.0


def test_missing_manifest_raises_on_corrupt_path(tmp_path) -> None:
    from bayn_research.jev.opposing_spread_study import verify_vault_digests

    with pytest.raises(FileNotFoundError):
        verify_vault_digests(tmp_path)
