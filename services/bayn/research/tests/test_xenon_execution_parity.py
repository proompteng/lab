"""Pure-synthetic unit tests for Wave 1 Xenon v2d / Jev v58 execution parity audit.

Zero reads of NVMe vaults or real market data.
"""

from __future__ import annotations

import hashlib
import json
from pathlib import Path

from bayn_research.jev.xenon_execution_parity import (
    ATOMIC_LATENCY_GRID_S,
    DEFAULT_EQUITY_USD,
    DEFAULT_XENON_POLICY,
    PRE_REGISTERED_ATOMIC_BUNDLES,
    REQUIRED_LEVER_KEYS,
    REQUIRED_TOP_LEVEL_KEYS,
    V52_CANDIDATE_SYMBOLS,
    Bar1m,
    ExecConfig,
    QuoteBucket5s,
    ReplaySummary,
    SessionData,
    TradeAnchoredEntryPolicyV2,
    TradeBucket5s,
    XenonIntradayCorePlanner,
    _build_rejection_assessment,
    build_v59_blueprint,
    evaluate_atomic_bundle_gate,
    evaluate_hft_ofi_gate,
    evaluate_promotion_gate,
    evaluate_short_displayed_bid_depth_gate,
    evaluate_short_liquidity_gate_v2,
    evaluate_trade_anchored_entry_v2,
    evaluate_v7_tail_certification,
    plan_xenon_protective_bracket,
    quantize_alpaca_limit_price_micros,
    run_full_audit,
    run_true_excluded_symbol_loso,
    run_xenon_replay,
    usd_to_micros,
)


def _make_synthetic_sessions(
    *,
    n_days: int = 30,
    bid_size: int = 40,
    ask_size: int = 100,
    spread_bps: float = 2.0,
    macro_trend_pct: float = 0.008,
    include_5s: bool = True,
) -> list[SessionData]:
    """Build deterministic multi-session synthetic fixtures covering F1, F3, and P2_MID."""
    sessions: list[SessionData] = []
    base_prices = [100.0 + i * 5.0 for i in range(len(V52_CANDIDATE_SYMBOLS))]
    for d_idx in range(n_days):
        date_str = f"2026-10-{(d_idx % 28) + 1:02d}" if d_idx < 28 else f"2026-11-{(d_idx - 27):02d}"
        if d_idx >= 20:
            # Make days >= 20 land in Nov/Dec for clean HFT panel partitioning
            date_str = f"2026-11-{16 + (d_idx - 20):02d}"
        bars: dict[str, dict[int, Bar1m]] = {}
        q5: dict[str, dict[int, QuoteBucket5s]] = {}
        t5: dict[str, dict[int, TradeBucket5s]] = {}

        # Alternate trending macro phase vs flat/reversion phase
        is_f1_day = (d_idx % 2 == 0) and (d_idx >= 20)
        for s_idx, sym in enumerate(V52_CANDIDATE_SYMBOLS):
            if d_idx < 20:
                px = base_prices[s_idx] * ((1.0 + macro_trend_pct) ** (d_idx % 6))
            else:
                px = base_prices[s_idx] * (1.0 + 0.005 * (1 if is_f1_day else -1))
            base_prices[s_idx] = px
            sb: dict[int, Bar1m] = {}
            drift = 0.0012 if is_f1_day else (0.0002 * (1 if s_idx % 2 == 0 else -1))
            for m in range(390):
                # Minute 150->180 move drives P2_MID (>=3bp)
                if 150 <= m <= 180:
                    p_m = px * (1.0 + drift * 20.0 + 0.0004 * (m - 150))
                elif m > 180:
                    p_m = px * (1.0 + drift * 20.0 + 0.012 + 0.0002 * (m - 180))
                else:
                    p_m = px * (1.0 + drift * (m + 1))
                sb[m] = Bar1m(
                    open=round(p_m * 0.9998, 4),
                    high=round(p_m * 1.0020, 4),
                    low=round(p_m * 0.9980, 4),
                    close=round(p_m, 4),
                    volume=50_000.0,
                )
            bars[sym] = sb

            if include_5s and d_idx >= 20:
                sqm: dict[int, QuoteBucket5s] = {}
                stm: dict[int, TradeBucket5s] = {}
                for m_center in (1, 29, 180):
                    ref_px = sb[m_center].close
                    half_spr = ref_px * (spread_bps / 20_000.0)
                    bid_m = usd_to_micros(ref_px - half_spr)
                    ask_m = usd_to_micros(ref_px + half_spr)
                    for offset in range(-5, 240, 5):
                        sec = (m_center + 1) * 60 + offset
                        if sec < 0:
                            continue
                        sqm[sec] = QuoteBucket5s(
                            bucket_start_s=sec,
                            last_bid_micros=bid_m,
                            last_ask_micros=ask_m,
                            last_bid_size=bid_size,
                            last_ask_size=ask_size,
                            avg_bid_size=float(bid_size),
                            avg_ask_size=float(ask_size),
                            med_spread_bps=spread_bps,
                            cks_ofi=200 if (s_idx % 2 == 0) else -200,
                        )
                        stm[sec] = TradeBucket5s(
                            bucket_start_s=sec,
                            trade_count=5,
                            open_micros=usd_to_micros(ref_px),
                            high_micros=usd_to_micros(ref_px * 1.0010),
                            low_micros=usd_to_micros(ref_px * 0.9990),
                            close_micros=usd_to_micros(ref_px),
                            volume=500,
                            vwap_micros=usd_to_micros(ref_px),
                            uptick_vol=300 if (s_idx % 2 == 0) else 100,
                            downtick_vol=100 if (s_idx % 2 == 0) else 300,
                        )
                q5[sym] = sqm
                t5[sym] = stm

        sessions.append(
            SessionData(
                date=date_str,
                open_epoch_s=1_760_000_000 + d_idx * 86_400,
                total_minutes=390,
                bars=bars,
                quotes_5s=q5,
                trades_5s=t5,
                quotes_1s={},
                trades_1s={},
            )
        )
    return sessions


def test_xenon_v2d_planner_f1_f3_p2_and_bracket_quantization() -> None:
    # Exact Alpaca penny quantization inward
    assert quantize_alpaca_limit_price_micros(100_123_456, "DOWN") == 100_120_000
    assert quantize_alpaca_limit_price_micros(100_123_456, "UP") == 100_130_000
    b_long = plan_xenon_protective_bracket(
        side="LONG",
        ref_price_micros=100_000_000,
        stop_bps=150,
        stop_limit_slippage_bps=20,
        entry_limit_slippage_bps=5,
        safety_take_profit_bps=1500,
    )
    assert b_long is not None
    assert b_long.entry_limit_price_micros == 100_050_000
    assert b_long.stop_price_micros == 98_500_000
    assert b_long.stop_limit_price_micros < b_long.stop_price_micros
    assert b_long.safety_take_profit_price_micros is not None
    assert b_long.safety_take_profit_price_micros > b_long.entry_limit_price_micros

    b_short = plan_xenon_protective_bracket(
        side="SHORT",
        ref_price_micros=100_000_000,
        stop_bps=150,
        stop_limit_slippage_bps=20,
        entry_limit_slippage_bps=5,
        safety_take_profit_bps=1500,
    )
    assert b_short is not None
    assert b_short.entry_limit_price_micros == 99_950_000
    assert b_short.stop_price_micros == 101_500_000
    assert b_short.stop_limit_price_micros > b_short.stop_price_micros

    # Planner produces F1_MEGA_HEDGE + directional legs on trending history
    planner = XenonIntradayCorePlanner(DEFAULT_XENON_POLICY)
    n = len(V52_CANDIDATE_SYMBOLS)
    for d in range(8):
        closes = [100.0 * (1.01**d)] * n
        planner.on_session_end(closes=closes, range_bps=[150.0] * n, volumes=[1_000_000.0] * n)
    planner.on_session_start(equity_usd=92_905.77, total_minutes=390)
    o0 = [108.0] * n
    c0 = [108.2] * n
    ok = [True] * n
    planner.on_bar(0, o0=o0, c0=c0, val0=ok)
    c1 = [108.4] * n
    f1_orders = planner.on_bar(1, o0=o0, cm=c1, vm=[100_000.0] * n, val0=ok, val_m=ok)
    tags = [o.tag for o in f1_orders]
    assert "F1_MEGA_HEDGE" in tags
    assert "F1_DIR_SEMI" in tags
    assert "F1_DIR_ETF" in tags

    # P2_MID fires at m=180 when |return| >= 3bp and exits at m=329
    c150 = [100.0] * n
    c180 = [100.2] * n
    p2_orders = planner.on_bar(180, cm=c180, vm=[50_000.0] * n, c150=c150, val_m=ok, val150=ok)
    assert any(o.tag == "P2_MID_SEMI" for o in p2_orders)
    assert any(o.tag == "P2_MID_ETF" for o in p2_orders)


def test_lever1_short_liquidity_gate_v58_vs_v57_and_cohr_sparse_exclusion() -> None:
    # Live v58 90% IEX bid-depth gate starves a 300-share NVDA short when IEX displays only 40 shares
    ok_v58, reason_v58 = evaluate_short_displayed_bid_depth_gate(
        side="SHORT",
        planned_shares=300,
        displayed_bid_shares=40,
        minimum_coverage_bps=9_000,
    )
    assert not ok_v58
    assert reason_v58 == "SHORT_DISPLAYED_BID_DEPTH_INSUFFICIENT"

    # v57 ShortLiquidityGatePolicyV2 admits NVDA via prior-1m vol (<=25%), ADV (<=5bp), and fresh trade
    ok_nvda, mode_nvda, reasons_nvda = evaluate_short_liquidity_gate_v2(
        symbol="NVDA",
        side="SHORT",
        planned_shares=300,
        planned_notional_micros=300 * 120_000_000,
        prior_1m_volume_shares=20_000,
        displayed_bid_shares=40,
        fresh_trade_price_micros=120_000_000,
        fresh_trade_age_ms=2_000,
        bar_close_micros=120_050_000,
        tight_fresh_quote_confirmed=False,
    )
    assert ok_nvda
    assert mode_nvda == "MEGA_CAP_TRADE_TAPE_PARTICIPATION"
    assert reasons_nvda == ()

    # Sparse COHR MUST remain on strict 90% IEX bid-depth gate and reject 40/300
    ok_cohr, mode_cohr, reasons_cohr = evaluate_short_liquidity_gate_v2(
        symbol="COHR",
        side="SHORT",
        planned_shares=300,
        planned_notional_micros=300 * 100_000_000,
        prior_1m_volume_shares=20_000,
        displayed_bid_shares=40,
        fresh_trade_price_micros=100_000_000,
        fresh_trade_age_ms=2_000,
        bar_close_micros=100_000_000,
        tight_fresh_quote_confirmed=True,
    )
    assert not ok_cohr
    assert mode_cohr == "LEGACY_IEX_BID_DEPTH_90PCT"
    assert reasons_cohr == ("DISPLAYED_BID_DEPTH_BELOW_MINIMUM",)


def test_lever2_entry_collar_and_trade_anchored_v2_parity() -> None:
    # Wide 120bp IEX quote recovered for mega-cap AAPL with active tape & fresh trade
    res_aapl = evaluate_trade_anchored_entry_v2(
        symbol="AAPL",
        side="LONG",
        bid_micros=99_400_000,
        ask_micros=100_600_000,
        bid_size=40,
        ask_size=40,
        quote_age_ms=1_000,
        fresh_trade_price_micros=100_000_000,
        fresh_trade_age_ms=5_000,
        bar_close_micros=100_050_000,
        prior_1m_volume_shares=500,
        trailing_5s_trade_high_micros=100_080_000,
        trailing_5s_trade_low_micros=99_950_000,
        trailing_5s_trade_count=4,
        stop_price_micros=98_500_000,
        take_profit_price_micros=115_000_000,
        policy=TradeAnchoredEntryPolicyV2(maximum_entry_limit_offset_bps=5),
    )
    assert res_aapl.admitted
    assert res_aapl.recovered_from_wide_iex
    assert res_aapl.entry_limit_price_micros == 100_050_000

    # Same wide quote with 10bp offset gives 100.10 limit
    res_aapl_10 = evaluate_trade_anchored_entry_v2(
        symbol="AAPL",
        side="LONG",
        bid_micros=99_400_000,
        ask_micros=100_600_000,
        bid_size=40,
        ask_size=40,
        quote_age_ms=1_000,
        fresh_trade_price_micros=100_000_000,
        fresh_trade_age_ms=5_000,
        bar_close_micros=100_050_000,
        prior_1m_volume_shares=500,
        trailing_5s_trade_high_micros=100_080_000,
        trailing_5s_trade_low_micros=99_950_000,
        trailing_5s_trade_count=4,
        stop_price_micros=98_500_000,
        take_profit_price_micros=115_000_000,
        policy=TradeAnchoredEntryPolicyV2(maximum_entry_limit_offset_bps=10),
    )
    assert res_aapl_10.admitted
    assert res_aapl_10.entry_limit_price_micros == 100_100_000

    # Sparse COHR MUST be excluded from wide-IEX spread bypass
    res_cohr = evaluate_trade_anchored_entry_v2(
        symbol="COHR",
        side="LONG",
        bid_micros=99_400_000,
        ask_micros=100_600_000,
        bid_size=40,
        ask_size=40,
        quote_age_ms=1_000,
        fresh_trade_price_micros=100_000_000,
        fresh_trade_age_ms=5_000,
        bar_close_micros=100_050_000,
        prior_1m_volume_shares=500,
        trailing_5s_trade_high_micros=100_080_000,
        trailing_5s_trade_low_micros=99_950_000,
        trailing_5s_trade_count=4,
        stop_price_micros=98_500_000,
        take_profit_price_micros=115_000_000,
    )
    assert not res_cohr.admitted
    assert res_cohr.rejection_reason == "SYMBOL_EXCLUDED_FROM_SPREAD_BYPASS"


def test_lever3_basket_sequencing_dropoff_vs_grace_continuation() -> None:
    sessions = _make_synthetic_sessions(n_days=26, bid_size=1_000, ask_size=1_000, include_5s=True)
    warmup = sessions[:20]
    active = sessions[20:]

    # At 30s/leg, leg 3 (61s) and leg 4 (91s) cross minute boundary and drop under grace=0
    g0 = run_xenon_replay(
        active,
        ExecConfig(
            name="G0_DT30",
            short_gate="v57_liq_v2",
            collar_mode="v57_trade10",
            grace_minutes=0,
            leg_latency_s=30,
        ),
        panel_name="SYNTH",
        warmup_sessions=warmup,
        use_5s_quotes=True,
    )
    g2 = run_xenon_replay(
        active,
        ExecConfig(
            name="G2_DT30",
            short_gate="v57_liq_v2",
            collar_mode="v57_trade10",
            grace_minutes=2,
            leg_latency_s=30,
        ),
        panel_name="SYNTH",
        warmup_sessions=warmup,
        use_5s_quotes=True,
    )
    assert g0.dropped_leg_rate > 0.0
    assert g2.dropped_leg_rate == 0.0
    assert g2.filled_orders >= g0.filled_orders


def test_lever4_hft_ofi_gate_exact_integer_and_future_bucket_causality() -> None:
    base_quotes = [
        QuoteBucket5s(
            bucket_start_s=110,
            last_bid_micros=100_000_000,
            last_ask_micros=100_020_000,
            last_bid_size=20,
            last_ask_size=100,
            avg_bid_size=20.0,
            avg_ask_size=100.0,
            med_spread_bps=2.0,
            cks_ofi=-500,
        ),
        QuoteBucket5s(
            bucket_start_s=115,
            last_bid_micros=100_000_000,
            last_ask_micros=100_020_000,
            last_bid_size=15,
            last_ask_size=120,
            avg_bid_size=15.0,
            avg_ask_size=120.0,
            med_spread_bps=2.0,
            cks_ofi=-300,
        ),
    ]
    base_trades = [
        TradeBucket5s(
            bucket_start_s=115,
            trade_count=4,
            open_micros=100_010_000,
            high_micros=100_020_000,
            low_micros=100_000_000,
            close_micros=100_005_000,
            volume=400,
            vwap_micros=100_010_000,
            uptick_vol=50,
            downtick_vol=300,
        ),
    ]
    dec_long = evaluate_hft_ofi_gate(
        side="LONG",
        evaluated_at_s=120,
        quote_buckets=base_quotes,
        trade_buckets=base_trades,
    )
    assert not dec_long.admitted
    assert dec_long.rejection_reason == "UNANIMOUS_ADVERSE_MICROSTRUCTURE"

    # Mutating future buckets (end_s > 120) must NOT change decision
    future_q = [
        *base_quotes,
        QuoteBucket5s(
            bucket_start_s=120,
            last_bid_micros=100_500_000,
            last_ask_micros=100_520_000,
            last_bid_size=9999,
            last_ask_size=1,
            avg_bid_size=9999.0,
            avg_ask_size=1.0,
            med_spread_bps=2.0,
            cks_ofi=999_999,
        ),
    ]
    dec_long_mut = evaluate_hft_ofi_gate(
        side="LONG",
        evaluated_at_s=120,
        quote_buckets=future_q,
        trade_buckets=base_trades,
    )
    assert dec_long_mut == dec_long

    # Opposite side (SHORT) is strongly confirmed
    dec_short = evaluate_hft_ofi_gate(
        side="SHORT",
        evaluated_at_s=120,
        quote_buckets=base_quotes,
        trade_buckets=base_trades,
    )
    assert dec_short.admitted
    assert dec_short.confirming_count == 3


def test_promotion_gate_honesty_and_no_promotion_exclusion() -> None:
    def _mk(daily: dict[int, float], sharpe: float, dd: float, loso: float, unhdg: float) -> ReplaySummary:
        return ReplaySummary(
            config_name="X",
            panel_name="P",
            n_sessions=20,
            cost_stress_bps={
                str(b): {"dailyUsd": v, "totalUsd": v * 20, "sharpe": sharpe, "maxDdUsd": dd} for b, v in daily.items()
            },
            headline_daily_usd=daily[3],
            headline_total_usd=daily[3] * 20,
            headline_sharpe=sharpe,
            headline_max_dd_usd=dd,
            session_win_rate=0.5,
            trade_win_rate=0.5,
            fill_rate=0.8,
            short_starvation_rate=0.1,
            unhedged_basket_rate=unhdg,
            dropped_leg_rate=0.0,
            missed_winner_rate=0.2,
            mean_realized_slippage_bps=1.0,
            ofi_veto_rate=0.0,
            ofi_defer_rate=0.0,
            wide_iex_recovery_count=0,
            planned_orders=10,
            filled_orders=8,
            planned_shorts=4,
            starved_shorts=0,
            planned_baskets=5,
            planned_two_sided_baskets=4,
            active_two_sided_baskets=4,
            missed_two_sided_baskets=0,
            unhedged_baskets=0,
            unhedged_over_planned_two_sided=0.0,
            min_loso_daily_usd=loso,
            worst_loso_symbol="NVDA",
            per_tag_pnl_usd={},
            rejection_counts={},
            daily_pnl_series={},
            per_symbol_pnl_usd={},
        )

    base = _mk({2: 10.0, 3: 5.0, 5: 0.0, 10: -10.0}, sharpe=1.0, dd=200.0, loso=2.0, unhdg=0.10)
    # Candidate fails 10bp cost stress & unhedged basket rate
    bad = _mk({2: 15.0, 3: 10.0, 5: 2.0, 10: -12.0}, sharpe=1.2, dd=210.0, loso=3.0, unhdg=0.15)
    verdict, fails = evaluate_promotion_gate(base, bad)
    assert verdict == "NO_PROMOTION"
    assert any("cost_10bp" in f for f in fails)
    assert any("unhedged_active_rate_vs_anchor" in f for f in fails)

    bp = build_v59_blueprint(["L1_SHORT_LIQ_V2"], "v57_trade10", 2)
    assert bp["promotedLevers"] == ["L1_SHORT_LIQ_V2"]
    assert len(bp["changes"]) == 1
    assert bp["changes"][0]["lever"] == "L1_SHORT_LIQ_V2"


def test_end_to_end_synthetic_audit_schema_and_determinism(tmp_path: Path) -> None:
    sessions = _make_synthetic_sessions(n_days=28, bid_size=40, ask_size=100, include_5s=True)
    kwargs = dict(
        iex_sessions=sessions,
        sip_sessions=sessions,
        telemetry={"limitFillDurationSec": {"count": 1, "p50": 1.0, "p90": 1.0, "p95": 1.0, "max": 1.0}},
        manifest_digests={"synth": {"MANIFEST.json": "0" * 64}},
        commit_sha="a" * 40,
        pr_number=17510,
        pr_merged=False,
    )
    m1, p1 = run_full_audit(**kwargs)
    m2, p2 = run_full_audit(**kwargs)

    j1 = json.dumps(m1, indent=2, sort_keys=True)
    j2 = json.dumps(m2, indent=2, sort_keys=True)
    assert hashlib.sha256(j1.encode()).hexdigest() == hashlib.sha256(j2.encode()).hexdigest()
    assert hashlib.sha256(p1.encode()).hexdigest() == hashlib.sha256(p2.encode()).hexdigest()

    for key in REQUIRED_TOP_LEVEL_KEYS:
        assert key in m1, f"missing top-level key: {key}"
    assert len(m1["levers"]) == 4
    for lv in m1["levers"]:
        for key in REQUIRED_LEVER_KEYS:
            assert key in lv, f"missing lever key: {key}"
    assert len(m1["atomicBundles"]) == len(PRE_REGISTERED_ATOMIC_BUNDLES) == 7
    assert [b["name"] for b in m1["atomicBundles"]] == [b.name for b in PRE_REGISTERED_ATOMIC_BUNDLES]
    assert [g["legLatencySec"] for g in m1["latencyGrid"]] == list(ATOMIC_LATENCY_GRID_S)
    assert m1["winningBundle"] in {b.name for b in PRE_REGISTERED_ATOMIC_BUNDLES if b.name != "LIVE_V58_BASE"}
    assert "byReason" in m1["winningRejectionAudit"]
    assert "2024-2025" in m1["honestRegimeStressNote"]
    assert m1["v59Blueprint"]["targetProtocol"] == "bayn.jev.protocol.v59"
    assert m1["v59Blueprint"]["signalParametersChanged"] is False
    assert m1["verdict"] in ("PROMOTE_READY", "NO_PROMOTION")
    if m1["verdict"] == "NO_PROMOTION":
        assert m1["v59Blueprint"]["promotedLevers"] == []
        assert m1["v59Blueprint"]["changes"] == []
        assert m1["v59Blueprint"]["winningBundle"] is None
    else:
        assert m1["v59Blueprint"]["winningBundle"] == m1["winningBundle"]
        assert len(m1["v59Blueprint"]["promotedLevers"]) >= 1


def test_score_dates_preserves_history_and_active_two_sided_unhedged_rate() -> None:
    sessions = _make_synthetic_sessions(n_days=26, bid_size=1_000, ask_size=1_000, include_5s=True)
    warmup = sessions[:20]
    active = sessions[20:]
    # Exclude middle day from scoring while retaining it in the chronological history loop
    skip_date = active[2].date
    keep_dates = frozenset(s.date for s in active if s.date != skip_date)
    scored = run_xenon_replay(
        active,
        ExecConfig(name="SKIP_ONE", short_gate="v57_liq_v2", collar_mode="theoretical", grace_minutes=2),
        panel_name="SYNTH",
        warmup_sessions=warmup,
        use_5s_quotes=False,
        score_dates=keep_dates,
    )
    assert scored.n_sessions == len(active) - 1
    assert len(scored.daily_pnl_series[3]) == len(active) - 1
    # Unhedged rate is defined strictly over entered (active) two-sided baskets
    assert scored.active_two_sided_baskets <= scored.planned_two_sided_baskets
    assert scored.missed_two_sided_baskets == scored.planned_two_sided_baskets - scored.active_two_sided_baskets
    assert scored.unhedged_basket_rate == 0.0


def test_true_excluded_symbol_loso_performs_real_substitution() -> None:
    sessions = _make_synthetic_sessions(n_days=26, bid_size=1_000, ask_size=1_000, include_5s=True)
    warmup = sessions[:20]
    active = sessions[20:]
    cfg = ExecConfig(name="BASE", short_gate="v57_liq_v2", collar_mode="theoretical", grace_minutes=2)

    full = run_xenon_replay(active, cfg, panel_name="SYNTH", warmup_sessions=warmup, use_5s_quotes=False)
    assert "QQQ" in full.per_symbol_pnl_usd

    no_qqq = run_xenon_replay(
        active,
        cfg,
        panel_name="SYNTH",
        warmup_sessions=warmup,
        use_5s_quotes=False,
        excluded_symbols=frozenset({"QQQ"}),
    )
    assert "QQQ" not in no_qqq.per_symbol_pnl_usd
    # Excluding QQQ MUST substitute IWM into the ETF legs (full replay, not post-hoc drop)
    assert "IWM" in no_qqq.per_symbol_pnl_usd

    loso = run_true_excluded_symbol_loso(active, cfg, panel_name="SYNTH", warmup_sessions=warmup, use_5s_quotes=False)
    assert loso["symbolsTested"] == len(V52_CANDIDATE_SYMBOLS)
    assert loso["allComplete"] is True
    assert loso["perExcludedSymbolDailyUsd"]["QQQ"] == no_qqq.headline_daily_usd


def test_v7_tail_certification_and_atomic_bundle_gate_enforcement() -> None:
    def _mk_summary(
        name: str,
        daily_by_bp: dict[int, float],
        sharpe: float,
        dd: float,
        unhdg: float,
        bp_util: float = 40.0,
    ) -> ReplaySummary:
        series = {bp: [v] * 10 for bp, v in daily_by_bp.items()}
        return ReplaySummary(
            config_name=name,
            panel_name="P",
            n_sessions=10,
            cost_stress_bps={
                str(b): {"dailyUsd": v, "totalUsd": v * 10, "sharpe": sharpe, "maxDdUsd": dd}
                for b, v in daily_by_bp.items()
            },
            headline_daily_usd=daily_by_bp[3],
            headline_total_usd=daily_by_bp[3] * 10,
            headline_sharpe=sharpe,
            headline_max_dd_usd=dd,
            session_win_rate=0.7,
            trade_win_rate=0.7,
            fill_rate=0.6,
            short_starvation_rate=0.2,
            unhedged_basket_rate=unhdg,
            dropped_leg_rate=0.0,
            missed_winner_rate=0.2,
            mean_realized_slippage_bps=1.0,
            ofi_veto_rate=0.0,
            ofi_defer_rate=0.0,
            wide_iex_recovery_count=0,
            planned_orders=10,
            filled_orders=6,
            planned_shorts=5,
            starved_shorts=1,
            planned_baskets=5,
            planned_two_sided_baskets=5,
            active_two_sided_baskets=5,
            missed_two_sided_baskets=0,
            unhedged_baskets=1,
            unhedged_over_planned_two_sided=unhdg,
            min_loso_daily_usd=50.0,
            worst_loso_symbol="QQQ",
            per_tag_pnl_usd={},
            rejection_counts={},
            daily_pnl_series=series,
            per_symbol_pnl_usd={},
            book_peaks={
                "peakConcurrentPositions": 4,
                "peakSameDirectionCluster": 2,
                "peakGrossUsd": 120_000.0,
                "peakGrossWeight": 1.29,
                "peakNetAbsUsd": 80_000.0,
                "peakNetAbsWeight": 0.86,
                "peakLongUsd": 100_000.0,
                "peakShortUsd": 40_000.0,
                "peakBpUsedUsd": DEFAULT_EQUITY_USD * 4.0 * bp_util / 100.0,
                "peakBpUtilizationPct": bp_util,
                "peakLongAtPeakBpUsd": 80_000.0 if bp_util < 80.0 else 100_000.0,
                "peakShortAtPeakBpUsd": 40_000.0 if bp_util < 80.0 else 150_000.0,
                "peakSingleSymbolUsd": 45_000.0,
                "peakOpenRiskUsd": 1_800.0,
                "peakOpenRiskBps": 193.74,
                "stopCount": 0,
                "replayStopGapMaxBps": 0.0,
            },
            scored_dates=tuple(f"2026-11-{16 + i:02d}" for i in range(10)),
        )

    gap_stats = {
        "live1mBarGapsCount": 1000,
        "live1mBarGapP95Bps": 10.0,
        "live1mBarGapP99Bps": 20.0,
        "live1mBarGapP999Bps": 45.0,
        "live1mBarGapMaxBps": 100.0,
    }
    base = _mk_summary("LIVE_V58_BASE", {2: -1.0, 3: -12.0, 5: -35.0, 10: -90.0}, sharpe=-0.4, dd=2000.0, unhdg=0.69)
    good = _mk_summary("BUNDLE_GOOD", {2: 380.0, 3: 355.0, 5: 300.0, 10: 180.0}, sharpe=6.0, dd=1000.0, unhdg=0.33)
    base_loso = {"allComplete": True, "symbolsTested": 17, "minDailyUsd": -39.0}
    good_loso = {"allComplete": True, "symbolsTested": 17, "minDailyUsd": 175.0}

    cert_ok = evaluate_v7_tail_certification(good, base, good_loso, base_loso, gap_stats, n_bootstrap=500)
    assert cert_ok["totalCount"] == 11
    assert cert_ok["passedCount"] == 11
    assert cert_ok["allPassed"] is True
    v_ok, f_ok = evaluate_atomic_bundle_gate(base, good, base_loso, good_loso, cert_ok)
    assert v_ok == "PROMOTE_READY"
    assert f_ok == []

    # Violating BP utilization (>=80%) and 10bp positivity must fail certification
    bad_bp = _mk_summary(
        "BUNDLE_BAD",
        {2: 300.0, 3: 250.0, 5: 150.0, 10: -5.0},
        sharpe=4.0,
        dd=1000.0,
        unhdg=0.33,
        bp_util=85.0,
    )
    cert_bad = evaluate_v7_tail_certification(bad_bp, base, good_loso, base_loso, gap_stats, n_bootstrap=500)
    assert cert_bad["allPassed"] is False
    assert cert_bad["gates"]["positiveAllCosts"] is False
    assert cert_bad["gates"]["finraDtbpAllShortSafe"] is False
    v_bad, f_bad = evaluate_atomic_bundle_gate(base, bad_bp, base_loso, good_loso, cert_bad)
    assert v_bad == "NO_PROMOTION"
    assert any("v7_finra_gates_failed" in x for x in f_bad)

    # Blueprint includes winningBundle & exact v59 cutover parameters when promoted
    bp = build_v59_blueprint(
        ["L1_SHORT_LIQ_V2", "L2_COLLAR_ANCHOR", "L3_GRACE_CONTINUATION"],
        "v57_trade10",
        2,
        winning_bundle="BUNDLE_L1_L2T10_L3_G2",
    )
    assert bp["winningBundle"] == "BUNDLE_L1_L2T10_L3_G2"
    assert bp["parameters"]["maximumEntryLimitOffsetBps"] == 10
    assert bp["parameters"]["graceWindowMinutes"] == 2
    assert "30 minutes" in bp["parameters"]["readXenonWindowIntervals"]
    assert bp["parameters"]["xenonV2dSignalRetuned"] is False

    # NO_PROMOTION blueprint must stay empty / non-actionable (fail-closed)
    bp_none = build_v59_blueprint([], "v57_trade10", 2, winning_bundle="BUNDLE_L1_L2T10_L3_G2")
    assert bp_none["promotedLevers"] == []
    assert bp_none["changes"] == []
    assert bp_none["winningBundle"] is None
    assert "parameters" not in bp_none
    assert "NO_PROMOTION" in bp_none["cutoverScope"]

    # Grace-only rejection assessment must NOT claim ShortLiquidityGatePolicyV2 or trade-anchored collar changes
    grace_cfg = ExecConfig(
        name="BUNDLE_L3_G2", short_gate="v58_legacy_90", collar_mode="v58_bar5_drift5", grace_minutes=2
    )
    regressed_unhdg = _mk_summary(
        "BUNDLE_L3_G2", {2: 37.0, 3: 23.0, 5: -6.0, 10: -81.0}, sharpe=0.86, dd=1386.0, unhdg=0.75
    )
    rej_text = _build_rejection_assessment(
        grace_cfg,
        "NO_PROMOTION",
        ["cost_10bp_daily_delta=+19.64"],
        base,
        regressed_unhdg,
        {
            "DROPPED_MINUTE_BOUNDARY": {"v58Count": 23, "winnerCount": 0, "delta": -23},
            "SHORT_DISPLAYED_BID_DEPTH_INSUFFICIENT": {"v58Count": 30, "winnerCount": 35, "delta": 5},
            "XENON_ENTRY_QUOTE_DRIFT": {"v58Count": 13, "winnerCount": 13, "delta": 0},
        },
    )
    assert "NO_PROMOTION" in rej_text
    assert "Legacy 90% IEX bid-depth gate retained" in rej_text
    assert "Bar-close collar (v58_bar5_drift5)" in rej_text
    assert "regressed" in rej_text
    assert "ShortLiquidityGatePolicyV2" not in rej_text


def test_atomic_bundle_tie_break_prefers_tighter_grace_window() -> None:
    # Exact tie-break ordering used by run_full_audit: (-sharpe, -daily, grace_minutes, dd, unhedged, name)
    c_g2 = ExecConfig(name="BUNDLE_L1_L2T10_L3_G2", short_gate="v57_liq_v2", collar_mode="v57_trade10", grace_minutes=2)
    c_g3 = ExecConfig(name="BUNDLE_L1_L2T10_L3_G3", short_gate="v57_liq_v2", collar_mode="v57_trade10", grace_minutes=3)
    stats = {
        c_g2.name: (6.054, 355.67, 1084.36, 0.3333),
        c_g3.name: (6.054, 355.67, 1084.36, 0.3333),
    }
    winner = min(
        [c_g3, c_g2],
        key=lambda c: (
            -stats[c.name][0],
            -stats[c.name][1],
            c.grace_minutes,
            stats[c.name][2],
            stats[c.name][3],
            c.name,
        ),
    )
    assert winner.name == "BUNDLE_L1_L2T10_L3_G2"
