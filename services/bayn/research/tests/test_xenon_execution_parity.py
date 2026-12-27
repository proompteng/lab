"""Pure-synthetic unit tests for Wave 1 Xenon v2d / Jev v58 execution parity audit.

Zero reads of NVMe vaults or real market data.
"""

from __future__ import annotations

import hashlib
import json
from dataclasses import replace
from pathlib import Path
from unittest.mock import patch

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
    XenonOpenPos,
    XenonPlannedOrder,
    _build_rejection_assessment,
    _causal_open_positions_at,
    _compute_net_pnl,
    _evaluate_leg_execution,
    _PendingBasketLeg,
    _simulate_limit_fill_1m,
    _simulate_limit_fill_5s,
    _simulate_position_exit,
    _simulate_scheduled_flatten_exit,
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
    resolve_ex_ante_hft_dates,
    run_full_audit,
    run_true_excluded_symbol_loso,
    run_xenon_replay,
    usd_to_micros,
)
from bayn_research.jev.xenon_jev_filter_study import (
    _bundle_exec_config,
    _evaluate_basket_policy_panel,
    generate_xenon_candidate_events,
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
                has_5s_feed=(include_5s and d_idx >= 20),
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


def _make_single_order_session(
    *,
    symbol: str = "NVDA",
    ref_price: float = 100.0,
    side: str = "LONG",
    quotes_5s: dict[int, QuoteBucket5s],
    trades_5s: dict[int, TradeBucket5s],
    bars_override: dict[int, Bar1m] | None = None,
) -> tuple[SessionData, XenonPlannedOrder]:
    bars: dict[int, Bar1m] = {
        m: Bar1m(ref_price, ref_price * 1.001, ref_price * 0.999, ref_price, 50_000.0) for m in range(390)
    }
    if bars_override:
        bars.update(bars_override)
    sess = SessionData(
        date="2026-11-20",
        open_epoch_s=1_760_000_000,
        total_minutes=390,
        bars={symbol: bars},
        quotes_5s={symbol: quotes_5s},
        trades_5s={symbol: trades_5s},
        quotes_1s={},
        trades_1s={},
    )
    br = plan_xenon_protective_bracket(
        side=side,  # type: ignore[arg-type]
        ref_price_micros=usd_to_micros(ref_price),
        stop_bps=150,
        stop_limit_slippage_bps=20,
        entry_limit_slippage_bps=10,
        safety_take_profit_bps=1500,
    )
    assert br is not None
    order = XenonPlannedOrder(
        action="ENTER",
        symbol=symbol,
        tag="F1_DIR_SEMI",
        side=side,  # type: ignore[arg-type]
        notional_usd=20_000.0,
        stop_price=br.stop_price_micros / 1_000_000.0,
        max_hold_minutes=119,
        ref_price=ref_price,
        stop_bps=150,
        bracket=br,
    )
    return sess, order


def test_regression_future_quote_and_trade_drift_do_not_flip_admission() -> None:
    """Regression: future q_next / t_arr_s+5 buckets MUST NEVER flip admission at t_arr_s."""
    # decision_minute=1 => t0_s=120, arrival_offset_s=1 => t_arr_s=121.
    # Completed buckets at t_arr_s=121 are those with bucket_start_s + 5 <= 121 (i.e. <= 115).
    # Buckets 120 and 125 are strictly future relative to t_arr_s=121.
    base_m = 100_000_000
    for collar_mode in ("v58_bar5_drift5", "bar10_drift10", "v57_trade5", "v57_trade10"):
        for side in ("LONG", "SHORT"):
            shock_mult = 1.05 if side == "LONG" else 0.95
            q_clean = {
                115: QuoteBucket5s(115, base_m - 10_000, base_m + 10_000, 1000, 1000, 1000.0, 1000.0, 2.0, 50),
                120: QuoteBucket5s(120, base_m - 10_000, base_m + 10_000, 1000, 1000, 1000.0, 1000.0, 2.0, 50),
                125: QuoteBucket5s(125, base_m - 10_000, base_m + 10_000, 1000, 1000, 1000.0, 1000.0, 2.0, 50),
            }
            q_shock = {
                115: q_clean[115],
                120: QuoteBucket5s(
                    120,
                    int(base_m * shock_mult) - 10_000,
                    int(base_m * shock_mult) + 10_000,
                    1,
                    1,
                    1.0,
                    1.0,
                    500.0,
                    -999_999,
                ),
                125: QuoteBucket5s(
                    125,
                    int(base_m * shock_mult) - 10_000,
                    int(base_m * shock_mult) + 10_000,
                    1,
                    1,
                    1.0,
                    1.0,
                    500.0,
                    -999_999,
                ),
            }
            t_clean = {
                115: TradeBucket5s(115, 5, base_m, base_m + 5_000, base_m - 5_000, base_m, 500, base_m, 250, 250),
                120: TradeBucket5s(120, 5, base_m, base_m + 5_000, base_m - 5_000, base_m, 500, base_m, 250, 250),
                125: TradeBucket5s(125, 5, base_m, base_m + 5_000, base_m - 5_000, base_m, 500, base_m, 250, 250),
            }
            shock_px = int(base_m * shock_mult)
            t_shock = {
                115: t_clean[115],
                120: TradeBucket5s(120, 5, shock_px, shock_px, shock_px, shock_px, 500, shock_px, 0, 500),
                125: TradeBucket5s(125, 5, shock_px, shock_px, shock_px, shock_px, 500, shock_px, 0, 500),
            }
            sess_c, order = _make_single_order_session(side=side, quotes_5s=q_clean, trades_5s=t_clean)
            sess_s, _ = _make_single_order_session(side=side, quotes_5s=q_shock, trades_5s=t_shock)
            cfg = ExecConfig(
                name=f"REG_{collar_mode}_{side}",
                short_gate="v57_liq_v2",
                collar_mode=collar_mode,  # type: ignore[arg-type]
                grace_minutes=2,
            )
            r_c = _evaluate_leg_execution(
                sess_c, order, decision_minute=1, arrival_offset_s=1, config=cfg, has_5s_quotes=True
            )
            r_s = _evaluate_leg_execution(
                sess_s, order, decision_minute=1, arrival_offset_s=1, config=cfg, has_5s_quotes=True
            )
            assert r_c.admitted is True, f"{collar_mode}/{side}: {r_c}"
            assert r_s.admitted == r_c.admitted
            assert r_s.rejection_reason is None if r_s.filled else r_s.rejection_reason == "LIMIT_NOT_TOUCHED_15S"
            assert r_s.entry_limit_price_micros == r_c.entry_limit_price_micros
            assert r_s.planned_shares == r_c.planned_shares


def test_future_bucket_perturbation_zero_flips_all_modes_and_callers() -> None:
    """Perturbing all buckets with bucket_start_s + 5 > decision_time_s produces zero admission/price/size diffs."""
    sessions = _make_synthetic_sessions(n_days=26, bid_size=1_000, ask_size=1_000, include_5s=True)
    warmup = sessions[:20]
    active = sessions[20:]

    def _perturb_session_after(sess: SessionData, sym: str, cutoff_s: int, mult: float) -> SessionData:
        new_q5 = dict(sess.quotes_5s)
        qm = dict(sess.quotes_5s.get(sym, {}))
        for sec, qb in list(qm.items()):
            if sec + 5 > cutoff_s:
                qm[sec] = QuoteBucket5s(
                    sec,
                    max(1, int(qb.last_bid_micros * 0.90)),
                    int(qb.last_ask_micros * 1.10),
                    0,
                    0,
                    0.0,
                    0.0,
                    2000.0,
                    -999_999,
                )
        new_q5[sym] = qm
        new_t5 = dict(sess.trades_5s)
        tm = dict(sess.trades_5s.get(sym, {}))
        for sec, tb in list(tm.items()):
            if sec + 5 > cutoff_s:
                tm[sec] = TradeBucket5s(
                    sec,
                    tb.trade_count,
                    tb.open_micros,
                    int(tb.high_micros * 1.10),
                    max(1, int(tb.low_micros * 0.90)),
                    max(1, int(tb.close_micros * mult)),
                    tb.volume,
                    max(1, int(tb.vwap_micros * mult)),
                    0,
                    tb.volume,
                )
        new_t5[sym] = tm
        return SessionData(
            date=sess.date,
            open_epoch_s=sess.open_epoch_s,
            total_minutes=sess.total_minutes,
            bars=sess.bars,
            quotes_5s=new_q5,
            trades_5s=new_t5,
            quotes_1s=sess.quotes_1s,
            trades_1s=sess.trades_1s,
        )

    def _decision_sig(r):
        return (
            r.admitted,
            r.rejection_reason if not r.admitted else None,
            r.entry_limit_price_micros,
            r.planned_shares,
            r.ofi_deferred_s,
            r.short_starved,
            r.wide_iex_recovered,
            r.decision_time_s,
        )

    # Check all 4 collar modes x 3 OFI modes x 2 leg latencies on the synthetic session with 5s buckets.
    s0 = active[0]
    for collar_mode in ("v58_bar5_drift5", "bar10_drift10", "v57_trade5", "v57_trade10"):
        for ofi_mode in ("off", "veto", "defer_15s"):
            for leg_lat in (10, 20):
                cfg = ExecConfig(
                    name=f"P_{collar_mode}_{ofi_mode}_{leg_lat}",
                    short_gate="v57_liq_v2",
                    collar_mode=collar_mode,  # type: ignore[arg-type]
                    grace_minutes=2,
                    leg_latency_s=leg_lat,
                    ofi_mode=ofi_mode,  # type: ignore[arg-type]
                )
                for side in ("LONG", "SHORT"):
                    sym = "NVDA"
                    ref = s0.bars[sym][1].close
                    _, order = _make_single_order_session(
                        symbol=sym, ref_price=ref, side=side, quotes_5s={}, trades_5s={}
                    )
                    for leg_idx in (0, 1):
                        arr_off = 1 + leg_idx * leg_lat
                        r0 = _evaluate_leg_execution(
                            s0, order, decision_minute=1, arrival_offset_s=arr_off, config=cfg, has_5s_quotes=True
                        )
                        for mult in (1.10, 0.90):
                            sp = _perturb_session_after(s0, sym, r0.decision_time_s, mult)
                            r1 = _evaluate_leg_execution(
                                sp, order, decision_minute=1, arrival_offset_s=arr_off, config=cfg, has_5s_quotes=True
                            )
                            assert _decision_sig(r1) == _decision_sig(r0), (
                                f"{collar_mode}/{ofi_mode}/{leg_lat}/{side}/leg{leg_idx}: {r0} vs {r1}"
                            )

    # Check 1m fallback: perturbing bar >= exec_m (and straddling partial bar) must not alter decision.
    base_1m = {m: Bar1m(100.0, 100.2, 99.8, 100.0, 10_000.0) for m in range(10)}
    mut_m2_m3 = dict(base_1m)
    mut_m2_m3[2] = Bar1m(115.0, 116.0, 114.0, 115.5, 99_999.0)
    mut_m2_m3[3] = Bar1m(115.0, 116.0, 114.0, 115.5, 99_999.0)
    mut_m3_only = dict(base_1m)
    mut_m3_only[3] = Bar1m(115.0, 116.0, 114.0, 115.5, 99_999.0)
    s1m_base, ord_1m = _make_single_order_session(quotes_5s={}, trades_5s={}, bars_override=base_1m)
    s1m_mut_m2_m3, _ = _make_single_order_session(quotes_5s={}, trades_5s={}, bars_override=mut_m2_m3)
    s1m_mut_m3, _ = _make_single_order_session(quotes_5s={}, trades_5s={}, bars_override=mut_m3_only)
    cfg_g2 = ExecConfig(name="M1_G2", short_gate="v57_liq_v2", collar_mode="v57_trade10", grace_minutes=2)
    for off in (1, 21, 41, 61):
        # At off in (1, 21, 41), bar m=2 ([120, 180)) is incomplete; at off=61, bar m=2 IS completed.
        s1m_mut = s1m_mut_m2_m3 if off < 60 else s1m_mut_m3
        r1m_0 = _evaluate_leg_execution(
            s1m_base, ord_1m, decision_minute=1, arrival_offset_s=off, config=cfg_g2, has_5s_quotes=False
        )
        r1m_1 = _evaluate_leg_execution(
            s1m_mut, ord_1m, decision_minute=1, arrival_offset_s=off, config=cfg_g2, has_5s_quotes=False
        )
        assert _decision_sig(r1m_1) == _decision_sig(r1m_0)
        if r1m_0.filled:
            assert r1m_0.fill_time_s is not None
            assert r1m_0.fill_time_s >= r1m_0.decision_time_s
            assert r1m_0.fill_time_s + r1m_0.fill_bucket_duration_s <= r1m_0.expire_s
    # Negative control: at off=61 (t_arr_s=181), completed bar m=2 MUST trigger GRACE_ANTI_CHASE_DRIFT_25BP.
    r1m_nc = _evaluate_leg_execution(
        s1m_mut_m2_m3, ord_1m, decision_minute=1, arrival_offset_s=61, config=cfg_g2, has_5s_quotes=False
    )
    assert r1m_nc.admitted is False and r1m_nc.rejection_reason == "GRACE_ANTI_CHASE_DRIFT_25BP"

    # Check theoretical mode: perturbing exec bar m+1 open must not alter admission, limit price, or planned shares.
    cfg_theo = ExecConfig(name="THEO_P", short_gate="v57_liq_v2", collar_mode="theoretical", grace_minutes=3)
    rt_0 = _evaluate_leg_execution(
        s1m_base, ord_1m, decision_minute=1, arrival_offset_s=0, config=cfg_theo, has_5s_quotes=False
    )
    rt_1 = _evaluate_leg_execution(
        s1m_mut_m2_m3, ord_1m, decision_minute=1, arrival_offset_s=0, config=cfg_theo, has_5s_quotes=False
    )
    assert _decision_sig(rt_1) == _decision_sig(rt_0)

    # Multi-leg overlapping headroom at leg_latency_s=10: leg 0 expires at 136 (> leg 1 at 131),
    # so leg 1 sees leg 0 reserved at its decision-time limit price, NOT its post-submission fill price.
    pending = [
        _PendingBasketLeg(
            symbol="AMD",
            side="LONG",
            planned_shares=100,
            limit_price_usd=100.10,
            filled=True,
            fill_price_usd=95.00,
            fill_time_s=130,
            expire_s=136,
        )
    ]
    at_131 = _causal_open_positions_at([], pending, at_s=131)
    assert len(at_131) == 1 and at_131[0].mark_price == 100.10
    at_135 = _causal_open_positions_at([], pending, at_s=135)
    assert len(at_135) == 1 and at_135[0].mark_price == 95.00

    # Ensure full replay runs cleanly at leg_latency_s=10 and 20.
    for dt in (10, 20):
        res = run_xenon_replay(
            active,
            ExecConfig(
                name=f"OV_{dt}", short_gate="v57_liq_v2", collar_mode="v57_trade10", grace_minutes=2, leg_latency_s=dt
            ),
            panel_name="SYNTH",
            warmup_sessions=warmup,
            use_5s_quotes=True,
        )
        assert res.n_sessions == len(active)


def test_causal_clock_drift_age_and_fill_equality_boundaries() -> None:
    base_m = 100_000_000
    # 1. Bucket completion boundary: bucket_start_s + 5 == t_arr_s INCLUDED (age=0ms), +1 EXCLUDED.
    q_edge = {115: QuoteBucket5s(115, base_m - 10_000, base_m + 10_000, 1000, 1000, 1000.0, 1000.0, 2.0, 50)}
    t_edge = {115: TradeBucket5s(115, 5, base_m, base_m, base_m, base_m, 500, base_m, 250, 250)}
    sess_edge, ord_edge = _make_single_order_session(quotes_5s=q_edge, trades_5s=t_edge)
    cfg_b5 = ExecConfig(name="B5", short_gate="v57_liq_v2", collar_mode="v58_bar5_drift5", grace_minutes=2)
    r_inc = _evaluate_leg_execution(
        sess_edge, ord_edge, decision_minute=1, arrival_offset_s=0, config=cfg_b5, has_5s_quotes=True
    )
    assert r_inc.admitted is True
    # At t_arr_s=120, bucket 116 ends at 121 > 120 -> MUST be excluded (no quote -> MISSING_IEX_QUOTE).
    q_fut = {116: QuoteBucket5s(116, base_m - 10_000, base_m + 10_000, 1000, 1000, 1000.0, 1000.0, 2.0, 50)}
    sess_fut, ord_fut = _make_single_order_session(quotes_5s=q_fut, trades_5s=t_edge)
    r_exc = _evaluate_leg_execution(
        sess_fut, ord_fut, decision_minute=1, arrival_offset_s=0, config=cfg_b5, has_5s_quotes=True
    )
    assert r_exc.admitted is False and r_exc.rejection_reason == "MISSING_IEX_QUOTE"

    # 2. Unmasked quote_age_ms boundary: 10_000ms ADMITTED, 11_000ms REJECTED with STALE_QUOTE.
    q_age = {105: QuoteBucket5s(105, base_m - 10_000, base_m + 10_000, 1000, 1000, 1000.0, 1000.0, 2.0, 50)}
    t_fresh = {115: TradeBucket5s(115, 5, base_m, base_m, base_m, base_m, 500, base_m, 250, 250)}
    sess_age, ord_age = _make_single_order_session(quotes_5s=q_age, trades_5s=t_fresh)
    r_10s = _evaluate_leg_execution(
        sess_age, ord_age, decision_minute=1, arrival_offset_s=0, config=cfg_b5, has_5s_quotes=True
    )
    assert r_10s.admitted is True
    r_11s = _evaluate_leg_execution(
        sess_age, ord_age, decision_minute=1, arrival_offset_s=1, config=cfg_b5, has_5s_quotes=True
    )
    assert r_11s.admitted is False and r_11s.rejection_reason == "STALE_QUOTE"

    # 3. XENON_ENTRY_QUOTE_DRIFT equality boundary (5bp and 10bp, LONG & SHORT).
    for collar_mode, bps in (("v58_bar5_drift5", 5), ("bar10_drift10", 10)):
        cfg_q = ExecConfig(
            name=f"QD_{bps}",
            short_gate="v57_liq_v2",
            collar_mode=collar_mode,  # type: ignore[arg-type]
            grace_minutes=2,
        )
        for side in ("LONG", "SHORT"):
            orig_ask = base_m + 10_000
            orig_bid = base_m - 10_000
            if side == "LONG":
                exact_adv = orig_ask + (orig_ask * bps) // 10_000
                over_adv = exact_adv + 1
                q_eq = {
                    115: QuoteBucket5s(115, orig_bid, orig_ask, 1000, 1000, 1000.0, 1000.0, 2.0, 0),
                    135: QuoteBucket5s(135, exact_adv - 20_000, exact_adv, 1000, 1000, 1000.0, 1000.0, 2.0, 0),
                }
                q_ov = {
                    115: q_eq[115],
                    135: QuoteBucket5s(135, over_adv - 20_000, over_adv, 1000, 1000, 1000.0, 1000.0, 2.0, 0),
                }
            else:
                exact_adv = orig_bid - (orig_bid * bps) // 10_000
                over_adv = exact_adv - 1
                q_eq = {
                    115: QuoteBucket5s(115, orig_bid, orig_ask, 1000, 1000, 1000.0, 1000.0, 2.0, 0),
                    135: QuoteBucket5s(135, exact_adv, exact_adv + 20_000, 1000, 1000, 1000.0, 1000.0, 2.0, 0),
                }
                q_ov = {
                    115: q_eq[115],
                    135: QuoteBucket5s(135, over_adv, over_adv + 20_000, 1000, 1000, 1000.0, 1000.0, 2.0, 0),
                }
            t_eq = {
                115: TradeBucket5s(115, 5, base_m, base_m, base_m, base_m, 500, base_m, 250, 250),
                135: TradeBucket5s(135, 5, base_m, base_m, base_m, base_m, 500, base_m, 250, 250),
            }
            s_eq, o_eq = _make_single_order_session(side=side, quotes_5s=q_eq, trades_5s=t_eq)
            s_ov, _ = _make_single_order_session(side=side, quotes_5s=q_ov, trades_5s=t_eq)
            assert (
                _evaluate_leg_execution(
                    s_eq, o_eq, decision_minute=1, arrival_offset_s=21, config=cfg_q, has_5s_quotes=True
                ).admitted
                is True
            )
            r_ov = _evaluate_leg_execution(
                s_ov, o_eq, decision_minute=1, arrival_offset_s=21, config=cfg_q, has_5s_quotes=True
            )
            assert r_ov.admitted is False and r_ov.rejection_reason == "XENON_ENTRY_QUOTE_DRIFT"

    # 4. TRADE_ANCHORED_DRIFT equality boundary (5bp and 10bp, LONG & SHORT).
    for collar_mode, bps in (("v57_trade5", 5), ("v57_trade10", 10)):
        cfg_t = ExecConfig(
            name=f"TD_{bps}",
            short_gate="v57_liq_v2",
            collar_mode=collar_mode,  # type: ignore[arg-type]
            grace_minutes=2,
        )
        for side in ("LONG", "SHORT"):
            if side == "LONG":
                exact_t = base_m + (base_m * bps) // 10_000
                over_t = exact_t + 1
            else:
                exact_t = base_m - (base_m * bps) // 10_000
                over_t = exact_t - 1
            q_flat = {
                115: QuoteBucket5s(115, base_m - 10_000, base_m + 10_000, 1000, 1000, 1000.0, 1000.0, 2.0, 0),
                135: QuoteBucket5s(135, base_m - 10_000, base_m + 10_000, 1000, 1000, 1000.0, 1000.0, 2.0, 0),
            }
            t_eq = {
                115: TradeBucket5s(115, 5, base_m, base_m, base_m, base_m, 500, base_m, 250, 250),
                135: TradeBucket5s(135, 5, exact_t, exact_t, exact_t, exact_t, 500, exact_t, 250, 250),
            }
            t_ov = {
                115: t_eq[115],
                135: TradeBucket5s(135, 5, over_t, over_t, over_t, over_t, 500, over_t, 250, 250),
            }
            s_eq, o_eq = _make_single_order_session(side=side, quotes_5s=q_flat, trades_5s=t_eq)
            s_ov, _ = _make_single_order_session(side=side, quotes_5s=q_flat, trades_5s=t_ov)
            assert (
                _evaluate_leg_execution(
                    s_eq, o_eq, decision_minute=1, arrival_offset_s=21, config=cfg_t, has_5s_quotes=True
                ).admitted
                is True
            )
            r_ov = _evaluate_leg_execution(
                s_ov, o_eq, decision_minute=1, arrival_offset_s=21, config=cfg_t, has_5s_quotes=True
            )
            assert r_ov.admitted is False and r_ov.rejection_reason == "TRADE_ANCHORED_DRIFT"

    # 5. Fully bounded fill window [s, s + 5) subseteq [submit_s, submit_s + horizon_s) and minute-crossing clock.
    t_fill = {
        115: TradeBucket5s(115, 5, base_m, base_m, base_m - 500_000, base_m, 500, base_m, 250, 250),
        135: TradeBucket5s(135, 5, base_m, base_m, base_m - 500_000, base_m, 500, base_m, 250, 250),
    }
    assert _simulate_limit_fill_5s(t_fill, side="LONG", submit_s=120, limit_micros=base_m, horizon_s=15) == (
        False,
        None,
        None,
        0,
    )
    assert _simulate_limit_fill_5s(t_fill, side="LONG", submit_s=120, limit_micros=base_m, horizon_s=16) == (
        False,
        None,
        None,
        0,
    )
    assert _simulate_limit_fill_5s(t_fill, side="LONG", submit_s=120, limit_micros=base_m, horizon_s=19) == (
        False,
        None,
        None,
        0,
    )
    assert _simulate_limit_fill_5s(t_fill, side="LONG", submit_s=120, limit_micros=base_m, horizon_s=20) == (
        True,
        base_m,
        135,
        1,
    )
    # Crossing minute boundary: submit_s=175 (minute 2), fill at s=180 (minute 3) => entry_minute==3.
    q_cross = {170: QuoteBucket5s(170, base_m - 10_000, base_m + 10_000, 1000, 1000, 1000.0, 1000.0, 2.0, 0)}
    t_cross = {
        115: TradeBucket5s(115, 5, base_m, base_m, base_m, base_m, 500, base_m, 250, 250),
        170: TradeBucket5s(170, 5, base_m, base_m, base_m, base_m, 500, base_m, 250, 250),
        180: TradeBucket5s(
            180, 5, base_m - 50_000, base_m, base_m - 100_000, base_m - 50_000, 500, base_m - 50_000, 250, 250
        ),
    }
    s_cr, o_cr = _make_single_order_session(quotes_5s=q_cross, trades_5s=t_cross)
    r_cr = _evaluate_leg_execution(
        s_cr, o_cr, decision_minute=1, arrival_offset_s=55, config=cfg_b5, has_5s_quotes=True
    )
    assert r_cr.admitted and r_cr.filled and r_cr.fill_time_s == 180 and r_cr.entry_minute == 3

    # 6. Decision-time sizing invariance: changing post-submission fill price does NOT change planned_shares.
    t_cr2 = dict(t_cross)
    t_cr2[180] = TradeBucket5s(
        180, 5, base_m - 500_000, base_m, base_m - 1_000_000, base_m - 500_000, 500, base_m - 500_000, 250, 250
    )
    s_cr2, _ = _make_single_order_session(quotes_5s=q_cross, trades_5s=t_cr2)
    r_cr2 = _evaluate_leg_execution(
        s_cr2, o_cr, decision_minute=1, arrival_offset_s=55, config=cfg_b5, has_5s_quotes=True
    )
    assert r_cr2.admitted and r_cr2.filled
    assert r_cr2.fill_price_micros != r_cr.fill_price_micros
    assert r_cr2.planned_shares == r_cr.planned_shares


def test_negative_controls_causal_drift_stale_quote_and_headroom() -> None:
    """Ensure drift gates, stale quote guard, and headroom cap actively reject invalid admissions."""
    base_m = 100_000_000
    # Exhausted headroom (4 open positions) rejects at admission before submission.
    open_4 = [
        XenonOpenPos("AAPL", "LONG", 10, 100.0),
        XenonOpenPos("AMD", "LONG", 10, 100.0),
        XenonOpenPos("AMZN", "LONG", 10, 100.0),
        XenonOpenPos("MSFT", "LONG", 10, 100.0),
    ]
    q_ok = {115: QuoteBucket5s(115, base_m - 10_000, base_m + 10_000, 1000, 1000, 1000.0, 1000.0, 2.0, 0)}
    t_ok = {115: TradeBucket5s(115, 5, base_m, base_m, base_m, base_m, 500, base_m, 250, 250)}
    sess, order = _make_single_order_session(quotes_5s=q_ok, trades_5s=t_ok)
    cfg = ExecConfig(name="NC", short_gate="v57_liq_v2", collar_mode="v57_trade10", grace_minutes=2)
    r_cap = _evaluate_leg_execution(
        sess,
        order,
        decision_minute=1,
        arrival_offset_s=1,
        config=cfg,
        has_5s_quotes=True,
        open_positions=open_4,
    )
    assert r_cap.admitted is False
    assert r_cap.rejection_reason == "PORTFOLIO_HEADROOM_CAP"
    assert r_cap.planned_shares == 0

    # Genuine causal drift (20bp adverse between t0_s and t_arr_s) MUST be rejected.
    t_drifted = {
        115: TradeBucket5s(115, 5, base_m, base_m, base_m, base_m, 500, base_m, 250, 250),
        135: TradeBucket5s(
            135,
            5,
            base_m + 200_000,
            base_m + 200_000,
            base_m + 200_000,
            base_m + 200_000,
            500,
            base_m + 200_000,
            250,
            250,
        ),
    }
    q_drifted = {
        115: q_ok[115],
        135: QuoteBucket5s(135, base_m + 190_000, base_m + 210_000, 1000, 1000, 1000.0, 1000.0, 2.0, 0),
    }
    sess_d, _ = _make_single_order_session(quotes_5s=q_drifted, trades_5s=t_drifted)
    r_d = _evaluate_leg_execution(sess_d, order, decision_minute=1, arrival_offset_s=21, config=cfg, has_5s_quotes=True)
    assert r_d.admitted is False and r_d.rejection_reason == "TRADE_ANCHORED_DRIFT"


def test_regression_1m_fallback_fully_bounded_fill_windows() -> None:
    """Orders submitted at 121, 141, 161 must never fill on ambiguous bar m=2 ([120, 180))."""
    cfg = ExecConfig(name="M1_BND", short_gate="v57_liq_v2", collar_mode="v57_trade10", grace_minutes=2)
    # Bar m=2 touches limit for both sides; bar m=3 does not touch limit.
    for side in ("LONG", "SHORT"):
        bars_only_m2 = {m: Bar1m(100.0, 100.01, 99.99, 100.0, 50_000.0) for m in range(10)}
        if side == "LONG":
            bars_only_m2[2] = Bar1m(100.0, 100.1, 99.0, 100.0, 50_000.0)
            bars_only_m2[3] = Bar1m(105.0, 105.5, 104.5, 105.0, 50_000.0)
        else:
            bars_only_m2[2] = Bar1m(100.0, 101.0, 99.9, 100.0, 50_000.0)
            bars_only_m2[3] = Bar1m(95.0, 95.5, 94.5, 95.0, 50_000.0)
        sess_m2, order = _make_single_order_session(side=side, quotes_5s={}, trades_5s={}, bars_override=bars_only_m2)
        for off in (1, 21, 41):
            r = _evaluate_leg_execution(
                sess_m2, order, decision_minute=1, arrival_offset_s=off, config=cfg, has_5s_quotes=False
            )
            assert r.admitted is True
            assert r.filled is False
            assert r.rejection_reason == "LIMIT_NOT_TOUCHED_1M"
            assert r.fill_time_s is None
            assert r.fill_bucket_duration_s == 60
            assert r.expire_s == 240

        # Exact boundary t_arr_s=120: bar m=2 ([120, 180)) is fully contained in [120, 180).
        r_exact = _evaluate_leg_execution(
            sess_m2, order, decision_minute=1, arrival_offset_s=0, config=cfg, has_5s_quotes=False
        )
        assert r_exact.admitted is True and r_exact.filled is True
        assert r_exact.fill_time_s == 120 and r_exact.entry_minute == 2 and r_exact.expire_s == 180

        # Bar m=3 touches limit while bar m=2 does not -> all three fill at t=180.
        bars_m3 = {m: Bar1m(100.0, 100.01, 99.99, 100.0, 50_000.0) for m in range(10)}
        if side == "LONG":
            bars_m3[2] = Bar1m(105.0, 105.5, 104.5, 105.0, 50_000.0)
            bars_m3[3] = Bar1m(100.0, 100.1, 99.0, 100.0, 50_000.0)
        else:
            bars_m3[2] = Bar1m(95.0, 95.5, 94.5, 95.0, 50_000.0)
            bars_m3[3] = Bar1m(100.0, 101.0, 99.9, 100.0, 50_000.0)
        sess_m3, _ = _make_single_order_session(side=side, quotes_5s={}, trades_5s={}, bars_override=bars_m3)
        for off in (1, 21, 41):
            r = _evaluate_leg_execution(
                sess_m3, order, decision_minute=1, arrival_offset_s=off, config=cfg, has_5s_quotes=False
            )
            assert r.admitted is True and r.filled is True
            assert r.fill_time_s == 180 and r.fill_time_s >= r.decision_time_s
            assert r.fill_bucket_duration_s == 60 and r.expire_s == 240 and r.entry_minute == 3

        # Direct _simulate_limit_fill_1m boundary checks.
        lim_m = 100_000_000
        assert _simulate_limit_fill_1m(bars_m3, side=side, submit_s=121, expire_s=180, limit_micros=lim_m) == (
            False,
            None,
            None,
            0,
        )
        assert _simulate_limit_fill_1m(bars_m3, side=side, submit_s=121, expire_s=239, limit_micros=lim_m) == (
            False,
            None,
            None,
            0,
        )
        f_ok, _, f_s, f_sh = _simulate_limit_fill_1m(bars_m3, side=side, submit_s=121, expire_s=240, limit_micros=lim_m)
        assert f_ok is True and f_s == 180 and f_sh == 1

    # Ambiguous / non-finite / inverted OHLC bars treated as unknown.
    bad_bars = {
        3: Bar1m(float("nan"), 101.0, 99.0, 100.0, 1000.0),
        4: Bar1m(100.0, 99.0, 101.0, 100.0, 1000.0),
        5: Bar1m(-1.0, 101.0, 99.0, 100.0, 1000.0),
    }
    assert _simulate_limit_fill_1m(bad_bars, side="LONG", submit_s=180, expire_s=360, limit_micros=100_000_000) == (
        False,
        None,
        None,
        0,
    )

    # Multi-leg 1m basket headroom: leg 0 at 121 fills on bar 3 ([180, 240)) at $95;
    # legs arriving at 141, 161, 181 must see leg 0 reserved at limit price $100.10 until t=240.
    pending_1m = [
        _PendingBasketLeg(
            symbol="AMD",
            side="LONG",
            planned_shares=100,
            limit_price_usd=100.10,
            filled=True,
            fill_price_usd=95.00,
            fill_time_s=180,
            expire_s=240,
            fill_bucket_duration_s=60,
        )
    ]
    for at_s in (141, 161, 181, 239):
        view = _causal_open_positions_at([], pending_1m, at_s=at_s)
        assert len(view) == 1 and view[0].mark_price == 100.10
    view_240 = _causal_open_positions_at([], pending_1m, at_s=240)
    assert len(view_240) == 1 and view_240[0].mark_price == 95.00


def test_regression_5s_straddling_post_expiry_bucket_excluded() -> None:
    """Order submitted at 121 expiring at 136 must NOT fill on [120, 125) or [135, 140)."""
    base_m = 100_000_000
    cfg = ExecConfig(name="S5_BND", short_gate="v57_liq_v2", collar_mode="v57_trade10", grace_minutes=2)
    for side in ("LONG", "SHORT"):
        q_ok = {115: QuoteBucket5s(115, base_m - 10_000, base_m + 10_000, 1000, 1000, 1000.0, 1000.0, 2.0, 0)}
        no_touch_px = base_m + 500_000 if side == "LONG" else base_m - 500_000
        touch_px = base_m - 500_000 if side == "LONG" else base_m + 500_000
        t_straddle = {
            115: TradeBucket5s(115, 5, base_m, base_m, base_m, base_m, 500, base_m, 250, 250),
            120: TradeBucket5s(120, 5, touch_px, touch_px, touch_px, touch_px, 500, touch_px, 250, 250),
            125: TradeBucket5s(125, 5, no_touch_px, no_touch_px, no_touch_px, no_touch_px, 500, no_touch_px, 250, 250),
            130: TradeBucket5s(130, 5, no_touch_px, no_touch_px, no_touch_px, no_touch_px, 500, no_touch_px, 250, 250),
            135: TradeBucket5s(135, 5, touch_px, touch_px, touch_px, touch_px, 500, touch_px, 250, 250),
        }
        sess, order = _make_single_order_session(side=side, quotes_5s=q_ok, trades_5s=t_straddle)
        r = _evaluate_leg_execution(sess, order, decision_minute=1, arrival_offset_s=1, config=cfg, has_5s_quotes=True)
        assert r.admitted is True and r.filled is False
        assert r.rejection_reason == "LIMIT_NOT_TOUCHED_15S"
        assert r.fill_time_s is None and r.expire_s == 136 and r.fill_bucket_duration_s == 5

        # Touching inside fully bounded bucket [125, 130) or [130, 135) DOES fill.
        for inner_s in (125, 130):
            t_in = dict(t_straddle)
            t_in[inner_s] = TradeBucket5s(inner_s, 5, touch_px, touch_px, touch_px, touch_px, 500, touch_px, 250, 250)
            s_in, _ = _make_single_order_session(side=side, quotes_5s=q_ok, trades_5s=t_in)
            r_in = _evaluate_leg_execution(
                s_in, order, decision_minute=1, arrival_offset_s=1, config=cfg, has_5s_quotes=True
            )
            assert r_in.admitted is True and r_in.filled is True
            assert r_in.fill_time_s == inner_s
            assert r_in.decision_time_s <= r_in.fill_time_s
            assert r_in.fill_time_s + r_in.fill_bucket_duration_s <= r_in.expire_s


def test_reservation_retention_and_stop_breached_at_fill() -> None:
    """Reservations never drop before final fill bucket completes; crossed-stop fills exit at observable open."""
    # Codex #1: order submitted at 126, expire_s=141, fill in bucket [140, 145) observable at 145.
    pending = [
        _PendingBasketLeg(
            symbol="NVDA",
            side="LONG",
            planned_shares=100,
            limit_price_usd=100.10,
            filled=True,
            fill_price_usd=99.50,
            fill_time_s=140,
            expire_s=141,
            fill_bucket_duration_s=5,
        )
    ]
    for at_s in (130, 140, 141, 144):
        view = _causal_open_positions_at([], pending, at_s=at_s)
        assert len(view) == 1 and view[0].mark_price == 100.10, f"gap at {at_s}"
    view_145 = _causal_open_positions_at([], pending, at_s=145)
    assert len(view_145) == 1 and view_145[0].mark_price == 99.50

    # Codex #1 (unfilled): reservation expires cleanly at expire_s.
    unfilled = [
        _PendingBasketLeg(
            symbol="NVDA",
            side="LONG",
            planned_shares=100,
            limit_price_usd=100.10,
            filled=False,
            fill_price_usd=None,
            fill_time_s=None,
            expire_s=141,
            fill_bucket_duration_s=5,
        )
    ]
    assert len(_causal_open_positions_at([], unfilled, at_s=140)) == 1
    assert _causal_open_positions_at([], unfilled, at_s=141) == []

    # Codex #2: LONG fill at $95 below $98.50/$98.30 stop exits at observable bar open ($95), never $98.30.
    bars_low = {m: Bar1m(95.0, 95.1, 94.9, 95.0, 50_000.0) for m in range(10)}
    sess_low = SessionData("2026-11-20", 1_760_000_000, 390, {"NVDA": bars_low}, {}, {}, {}, {})
    ex_px_l, ex_r_l, ex_m_l = _simulate_position_exit(
        sess_low,
        symbol="NVDA",
        side="LONG",
        entry_minute=2,
        entry_price=95.0,
        stop_price=98.50,
        stop_limit_price=98.30,
        safety_tp_price=115.0,
        max_hold_minutes=119,
    )
    assert ex_px_l == 95.0 and ex_r_l == "STOP_BREACHED_AT_FILL" and ex_m_l == 3

    # Codex #2: SHORT fill at $105 above $101.50/$101.70 stop exits at observable bar open ($105), never $101.70.
    bars_hi = {m: Bar1m(105.0, 105.1, 104.9, 105.0, 50_000.0) for m in range(10)}
    sess_hi = SessionData("2026-11-20", 1_760_000_000, 390, {"NVDA": bars_hi}, {}, {}, {}, {})
    ex_px_s, ex_r_s, ex_m_s = _simulate_position_exit(
        sess_hi,
        symbol="NVDA",
        side="SHORT",
        entry_minute=2,
        entry_price=105.0,
        stop_price=101.50,
        stop_limit_price=101.70,
        safety_tp_price=85.0,
        max_hold_minutes=119,
    )
    assert ex_px_s == 105.0 and ex_r_s == "STOP_BREACHED_AT_FILL" and ex_m_s == 3


def test_default_equity_matches_reconciled_account1_reference() -> None:
    """Actual Account #1 reference equity through 2026-12-24 is $93,005.28."""
    assert DEFAULT_EQUITY_USD == 93_005.28


def test_regression_future_quote_10900_does_not_alter_morning_feed_or_fills() -> None:
    """Adding ONLY a future quote (NVDA bucket 10900) must never switch morning feed or delete fills."""
    sessions_base = _make_synthetic_sessions(n_days=21, bid_size=1_000, ask_size=1_000, include_5s=False)
    last = sessions_base[-1]
    nvda_px = last.bars["NVDA"][180].close
    q_fut = {
        "NVDA": {
            10900: QuoteBucket5s(
                10900, usd_to_micros(nvda_px - 0.02), usd_to_micros(nvda_px + 0.02), 500, 500, 500.0, 500.0, 2.0, 0
            )
        }
    }
    sessions_fut = [
        *sessions_base[:-1],
        SessionData(last.date, last.open_epoch_s, last.total_minutes, last.bars, q_fut, {}, {}, {}),
    ]
    cfg = ExecConfig(name="BUNDLE_L1_L2T10_L3_G2", short_gate="v57_liq_v2", collar_mode="v57_trade10", grace_minutes=2)

    # With use_5s_quotes=True, feed mode is strictly exogenous: both runs report MISSING_IEX_QUOTE in morning.
    r_base = run_xenon_replay(
        sessions_base[20:], cfg, panel_name="SYNTH", warmup_sessions=sessions_base[:20], use_5s_quotes=True
    )
    r_fut = run_xenon_replay(
        sessions_fut[20:], cfg, panel_name="SYNTH", warmup_sessions=sessions_fut[:20], use_5s_quotes=True
    )
    assert r_base.filled_orders == r_fut.filled_orders == 0
    assert r_base.rejection_counts == r_fut.rejection_counts
    assert r_base.rejection_counts.get("MISSING_IEX_QUOTE", 0) > 0

    # With use_5s_quotes=False (1m fallback), adding future quote 10900 still leaves morning fills untouched.
    r_1m_base = run_xenon_replay(
        sessions_base[20:], cfg, panel_name="SYNTH", warmup_sessions=sessions_base[:20], use_5s_quotes=False
    )
    r_1m_fut = run_xenon_replay(
        sessions_fut[20:], cfg, panel_name="SYNTH", warmup_sessions=sessions_fut[:20], use_5s_quotes=False
    )
    assert r_1m_base.filled_orders > 0
    assert r_1m_base.filled_orders == r_1m_fut.filled_orders
    assert r_1m_base.headline_total_usd == r_1m_fut.headline_total_usd

    # Negative control: adding a causal morning quote + trade at s=115..135 changes morning admissions/fills.
    q_morn: dict[str, dict[int, QuoteBucket5s]] = {}
    t_morn: dict[str, dict[int, TradeBucket5s]] = {}
    for sym in V52_CANDIDATE_SYMBOLS:
        px = last.bars[sym][1].close
        pm = usd_to_micros(px)
        q_morn[sym] = {
            sec: QuoteBucket5s(sec, pm - 10_000, pm + 10_000, 1000, 1000, 1000.0, 1000.0, 2.0, 0)
            for sec in range(110, 160, 5)
        }
        t_morn[sym] = {
            sec: TradeBucket5s(sec, 5, pm, pm + 50_000, pm - 50_000, pm, 500, pm, 250, 250)
            for sec in range(110, 160, 5)
        }
    sessions_morn = [
        *sessions_base[:-1],
        SessionData(last.date, last.open_epoch_s, last.total_minutes, last.bars, q_morn, t_morn, {}, {}),
    ]
    r_morn = run_xenon_replay(
        sessions_morn[20:], cfg, panel_name="SYNTH", warmup_sessions=sessions_morn[:20], use_5s_quotes=True
    )
    assert r_morn.filled_orders > 0
    assert r_morn.filled_orders != r_base.filled_orders


def test_regression_printed_volume_bounds_fills_5s_and_1m() -> None:
    """Printed volume of 0 never fills; volume of 1 fills at most 1 share (never 199)."""
    base_m = 100_000_000
    # 5s: vol=0 -> unfilled; vol=1 -> fills 1 share (not 199)
    t_zero = {125: TradeBucket5s(125, 1, base_m, base_m, base_m, base_m, 0, base_m, 0, 0)}
    assert _simulate_limit_fill_5s(
        t_zero, side="LONG", submit_s=120, limit_micros=base_m, horizon_s=15, requested_shares=199
    ) == (False, None, None, 0)
    t_one = {125: TradeBucket5s(125, 1, base_m, base_m, base_m, base_m, 1, base_m, 1, 0)}
    assert _simulate_limit_fill_5s(
        t_one, side="LONG", submit_s=120, limit_micros=base_m, horizon_s=15, requested_shares=199
    ) == (True, base_m, 125, 1)

    # 5s multi-bucket accumulation VWAP (partial + full)
    t_multi = {
        120: TradeBucket5s(120, 2, 99_900_000, 99_950_000, 99_900_000, 99_900_000, 40, 99_900_000, 40, 0),
        125: TradeBucket5s(125, 2, 100_000_000, 100_050_000, 99_950_000, 100_000_000, 60, 100_000_000, 30, 30),
        130: TradeBucket5s(130, 2, 99_800_000, 99_850_000, 99_800_000, 99_800_000, 200, 99_800_000, 0, 200),
    }
    ok_p, px_p, fs_p, sh_p = _simulate_limit_fill_5s(
        t_multi, side="LONG", submit_s=120, limit_micros=100_000_000, horizon_s=15, requested_shares=199
    )
    # Bucket 125 has 2 trades spanning [99.95, 100.05] with vwap 100.00 -> 30/60 shares eligible <= 100.00.
    exp_vwap = (40 * 99_900_000 + 30 * 100_000_000 + 129 * 99_800_000 + 199 // 2) // 199
    assert (ok_p, px_p, fs_p, sh_p) == (True, exp_vwap, 130, 199)

    # 1m: vol=0 -> unfilled; vol=1 -> fills 1 share (not 199); partial accumulation across bars
    b_zero = {3: Bar1m(100.0, 100.0, 100.0, 100.0, 0.0)}
    assert _simulate_limit_fill_1m(
        b_zero, side="LONG", submit_s=180, expire_s=240, limit_micros=base_m, requested_shares=199
    ) == (False, None, None, 0)
    b_one = {3: Bar1m(100.0, 100.0, 100.0, 100.0, 1.0)}
    assert _simulate_limit_fill_1m(
        b_one, side="LONG", submit_s=180, expire_s=240, limit_micros=base_m, requested_shares=199
    ) == (True, base_m, 180, 1)

    b_multi = {
        3: Bar1m(99.90, 100.0, 99.80, 99.90, 50.0),
        4: Bar1m(100.0, 100.10, 99.90, 100.0, 80.0),
    }
    ok_1m, px_1m, fs_1m, sh_1m = _simulate_limit_fill_1m(
        b_multi, side="LONG", submit_s=180, expire_s=300, limit_micros=100_000_000, requested_shares=199
    )
    exp_1m_vwap = (50 * 99_900_000 + 80 * 100_000_000 + 130 // 2) // 130
    assert (ok_1m, px_1m, fs_1m, sh_1m) == (True, exp_1m_vwap, 240, 130)

    # End-to-end _evaluate_leg_execution caps filled_shares at printed volume=1
    q_ok = {115: QuoteBucket5s(115, base_m - 10_000, base_m + 10_000, 1000, 1000, 1000.0, 1000.0, 2.0, 0)}
    t_one_ok = {
        115: TradeBucket5s(115, 5, base_m, base_m, base_m, base_m, 500, base_m, 250, 250),
        125: TradeBucket5s(125, 1, base_m, base_m, base_m, base_m, 1, base_m, 1, 0),
    }
    sess_one, order_one = _make_single_order_session(side="LONG", quotes_5s=q_ok, trades_5s=t_one_ok)
    cfg = ExecConfig(name="V_CAP", short_gate="v57_liq_v2", collar_mode="v57_trade10", grace_minutes=2)
    res_one = _evaluate_leg_execution(
        sess_one, order_one, decision_minute=1, arrival_offset_s=1, config=cfg, has_5s_quotes=True
    )
    assert res_one.admitted is True and res_one.filled is True
    assert res_one.planned_shares >= 199
    assert res_one.filled_shares == 1

    # Partial-fill causal reservation: remaining unfilled shares stay reserved until expire_s.
    partial = [
        _PendingBasketLeg(
            symbol="NVDA",
            side="LONG",
            planned_shares=199,
            limit_price_usd=100.10,
            filled=True,
            fill_price_usd=100.0,
            fill_time_s=125,
            expire_s=136,
            fill_bucket_duration_s=5,
            filled_shares=1,
        )
    ]
    v_130 = _causal_open_positions_at([], partial, at_s=130)
    assert len(v_130) == 1 and v_130[0].shares == 199 and v_130[0].mark_price == 100.10
    v_135 = _causal_open_positions_at([], partial, at_s=135)
    assert len(v_135) == 1 and v_135[0].shares == 199 and v_135[0].mark_price == 100.10
    v_136 = _causal_open_positions_at([], partial, at_s=136)
    assert len(v_136) == 1 and v_136[0].shares == 1 and v_136[0].mark_price == 100.0


def test_regression_stop_gap_and_missing_exit_valuation() -> None:
    """Stop gaps never credit unreached stop-limit prices; missing bars preserve missing valuation."""
    # LONG entry 100, stop 98.50 / stop-limit 98.30, all remaining bars at 89.50-90.50 -> flatten at 90.0 (never 98.30)
    bars_lg = {m: Bar1m(90.0, 90.5, 89.5, 90.0, 10_000.0) for m in range(3, 125)}
    s_lg = SessionData("2026-11-20", 1_760_000_000, 390, {"NVDA": bars_lg}, {}, {}, {}, {})
    px_l, r_l, m_l = _simulate_position_exit(
        s_lg,
        symbol="NVDA",
        side="LONG",
        entry_minute=2,
        entry_price=100.0,
        stop_price=98.50,
        stop_limit_price=98.30,
        safety_tp_price=115.0,
        max_hold_minutes=119,
    )
    assert px_l == 90.0 and r_l == "STOP_LIMIT_UNFILLED_FLATTEN" and m_l == 121

    # Symmetric SHORT entry 100, stop 101.50 / stop-limit 101.70, remaining bars at 109.50-110.50 -> flatten at 110.0
    bars_sg = {m: Bar1m(110.0, 110.5, 109.5, 110.0, 10_000.0) for m in range(3, 125)}
    s_sg = SessionData("2026-11-20", 1_760_000_000, 390, {"NVDA": bars_sg}, {}, {}, {}, {})
    px_s, r_s, m_s = _simulate_position_exit(
        s_sg,
        symbol="NVDA",
        side="SHORT",
        entry_minute=2,
        entry_price=100.0,
        stop_price=101.50,
        stop_limit_price=101.70,
        safety_tp_price=85.0,
        max_hold_minutes=119,
    )
    assert px_s == 110.0 and r_s == "STOP_LIMIT_UNFILLED_FLATTEN" and m_s == 121

    # Recovery bar touching limit DOES fill STOP_LIMIT at 98.30 / 101.70
    bars_l_rec = {3: Bar1m(90.0, 90.5, 89.5, 90.0, 10_000.0), 4: Bar1m(97.0, 98.5, 96.5, 98.0, 10_000.0)}
    s_lr = SessionData("2026-11-20", 1_760_000_000, 390, {"NVDA": bars_l_rec}, {}, {}, {}, {})
    assert _simulate_position_exit(
        s_lr,
        symbol="NVDA",
        side="LONG",
        entry_minute=2,
        entry_price=100.0,
        stop_price=98.50,
        stop_limit_price=98.30,
        safety_tp_price=115.0,
        max_hold_minutes=119,
    ) == (98.30, "STOP_LIMIT", 4)

    bars_s_rec = {3: Bar1m(110.0, 110.5, 109.5, 110.0, 10_000.0), 4: Bar1m(103.0, 103.5, 101.5, 102.0, 10_000.0)}
    s_sr = SessionData("2026-11-20", 1_760_000_000, 390, {"NVDA": bars_s_rec}, {}, {}, {}, {})
    assert _simulate_position_exit(
        s_sr,
        symbol="NVDA",
        side="SHORT",
        entry_minute=2,
        entry_price=100.0,
        stop_price=101.50,
        stop_limit_price=101.70,
        safety_tp_price=85.0,
        max_hold_minutes=119,
    ) == (101.70, "STOP_LIMIT", 4)

    # Missing or zero-volume post-entry bars preserve missing valuation instead of fabricating entry_price.
    for bars_bad in ({}, {3: Bar1m(100.0, 100.5, 99.5, 100.0, 0.0)}):
        s_bad = SessionData("2026-11-20", 1_760_000_000, 390, {"NVDA": bars_bad}, {}, {}, {}, {})
        assert _simulate_position_exit(
            s_bad,
            symbol="NVDA",
            side="LONG",
            entry_minute=2,
            entry_price=100.0,
            stop_price=98.50,
            stop_limit_price=98.30,
            safety_tp_price=115.0,
            max_hold_minutes=119,
        ) == (None, "MISSING_EXIT_VALUATION", None)


def test_regression_ex_ante_hft_dates_ignores_future_quote_10900_in_run_full_audit() -> None:
    """Injecting only a future quote (NVDA@10900) must never reclassify a session into HFT-5s."""
    base_sessions = _make_synthetic_sessions(n_days=28, bid_size=100, ask_size=100, include_5s=False)
    target = base_sessions[23]
    nvda_px = target.bars["NVDA"][180].close
    fut_quote = {
        "NVDA": {
            10900: QuoteBucket5s(
                10900, usd_to_micros(nvda_px - 0.02), usd_to_micros(nvda_px + 0.02), 500, 500, 500.0, 500.0, 2.0, 0
            )
        }
    }
    # Both explicit has_5s_feed=False and undeclared has_5s_feed=None must ignore post-open 10900.
    sess_false = SessionData(
        target.date, target.open_epoch_s, target.total_minutes, target.bars, fut_quote, {}, {}, {}, has_5s_feed=False
    )
    sess_none = SessionData(
        target.date, target.open_epoch_s, target.total_minutes, target.bars, fut_quote, {}, {}, {}, has_5s_feed=None
    )
    assert resolve_ex_ante_hft_dates([sess_false]) == frozenset()
    assert resolve_ex_ante_hft_dates([sess_none]) == frozenset()

    # Negative controls: explicit has_5s_feed=True or a pre-decision completed bucket [0, 5) DO classify as HFT.
    sess_true = SessionData(
        target.date, target.open_epoch_s, target.total_minutes, target.bars, fut_quote, {}, {}, {}, has_5s_feed=True
    )
    q_open = {
        "NVDA": {
            0: QuoteBucket5s(
                0, usd_to_micros(nvda_px - 0.02), usd_to_micros(nvda_px + 0.02), 500, 500, 500.0, 500.0, 2.0, 0
            )
        }
    }
    sess_open = SessionData(
        target.date, target.open_epoch_s, target.total_minutes, target.bars, q_open, {}, {}, {}, has_5s_feed=None
    )
    assert resolve_ex_ante_hft_dates([sess_true]) == frozenset({target.date})
    assert resolve_ex_ante_hft_dates([sess_open]) == frozenset({target.date})

    # Verify run_full_audit honors ex-ante feed selection and is invariant to future-only 10900.
    sessions_hft = _make_synthetic_sessions(n_days=28, bid_size=100, ask_size=100, include_5s=True)
    extra = sessions_hft[19]
    extra_px = extra.bars["NVDA"][180].close
    extra_fut = SessionData(
        extra.date,
        extra.open_epoch_s,
        extra.total_minutes,
        extra.bars,
        {
            "NVDA": {
                10900: QuoteBucket5s(
                    10900,
                    usd_to_micros(extra_px - 0.02),
                    usd_to_micros(extra_px + 0.02),
                    500,
                    500,
                    500.0,
                    500.0,
                    2.0,
                    0,
                )
            }
        },
        {},
        {},
        {},
        has_5s_feed=None,
    )
    sessions_hft_fut = [*sessions_hft[:19], extra_fut, *sessions_hft[20:]]
    audit_kwargs = dict(
        sip_sessions=sessions_hft,
        telemetry={"limitFillDurationSec": {"count": 1, "p50": 1.0, "p90": 1.0, "p95": 1.0, "max": 1.0}},
        manifest_digests={"synth": {"MANIFEST.json": "0" * 64}},
        commit_sha="b" * 40,
        pr_number=17629,
        pr_merged=False,
    )
    m_base, p_base = run_full_audit(iex_sessions=sessions_hft, **audit_kwargs)
    m_fut, p_fut = run_full_audit(iex_sessions=sessions_hft_fut, **audit_kwargs)
    assert m_base["hftFeedSelection"] == "EX_ANTE"
    assert m_base["hftDatesCount"] == m_fut["hftDatesCount"] == 8
    assert m_base == m_fut
    assert p_base == p_fut


def test_regression_truncated_exit_bars_never_book_stale_earlier_close() -> None:
    """Truncated tape after m=182 must return MISSING_EXIT_VALUATION and block promotion gates."""
    bars_t182 = {
        181: Bar1m(154.26, 154.40, 154.135, 154.36, 20_493.0),
        182: Bar1m(154.37, 154.58, 154.29, 154.46, 26_060.0),
    }
    s_t182 = SessionData("2026-11-17", 1_760_000_000, 390, {"NVDA": bars_t182}, {}, {}, {}, {})
    assert _simulate_position_exit(
        s_t182,
        symbol="NVDA",
        side="LONG",
        entry_minute=181,
        entry_price=154.152412,
        stop_price=151.99,
        stop_limit_price=151.68,
        safety_tp_price=None,
        max_hold_minutes=204,
        exit_override_minute=329,
        shares=153,
    ) == (None, "MISSING_EXIT_VALUATION", None)

    # Propagate through run_xenon_replay -> evaluate_v7_tail_certification -> evaluate_promotion_gate.
    sessions = _make_synthetic_sessions(n_days=21, bid_size=1_000, ask_size=1_000, include_5s=False)
    last = sessions[-1]
    trunc_bars = {sym: {m: b for m, b in sb.items() if m <= 182} for sym, sb in last.bars.items()}
    sess_trunc = [
        *sessions[:-1],
        SessionData(last.date, last.open_epoch_s, last.total_minutes, trunc_bars, {}, {}, {}, {}, has_5s_feed=False),
    ]
    cfg = ExecConfig(name="THEO", collar_mode="theoretical", grace_minutes=3)
    rep_full = run_xenon_replay(
        sessions[20:], cfg, panel_name="SYNTH", warmup_sessions=sessions[:20], use_5s_quotes=False
    )
    rep_trunc = run_xenon_replay(
        sess_trunc[20:], cfg, panel_name="SYNTH", warmup_sessions=sess_trunc[:20], use_5s_quotes=False
    )
    assert rep_full.unvalued_filled_orders == 0
    assert rep_trunc.unvalued_filled_orders > 0

    fake_loso = {
        "allComplete": True,
        "symbolsTested": len(V52_CANDIDATE_SYMBOLS),
        "minDailyUsd": 100.0,
        "medianDailyUsd": 100.0,
        "maxDailyUsd": 100.0,
        "worstSymbol": "NVDA",
        "bestSymbol": "AMD",
        "allPositive": True,
    }
    gap_stats = {
        "live1mBarGapsCount": 0,
        "live1mBarGapP95Bps": 0.0,
        "live1mBarGapP99Bps": 0.0,
        "live1mBarGapP999Bps": 0.0,
        "live1mBarGapMaxBps": 0.0,
    }
    v7 = evaluate_v7_tail_certification(rep_trunc, rep_full, fake_loso, fake_loso, gap_stats, n_bootstrap=200, seed=1)
    assert v7["gates"]["allReplaysComplete"] is False

    verdict, fails = evaluate_promotion_gate(rep_full, rep_trunc)
    assert verdict == "NO_PROMOTION"
    assert any("unvalued_filled_orders=" in f for f in fails)


def test_regression_exit_volume_bounds_liquidation_and_spills_or_marks_missing() -> None:
    """Exit bars must cap fills by printed volume, spill forward only, or report MISSING_EXIT_VALUATION."""
    # 1-share m=329 with no later bars cannot liquidate 153 shares.
    bars_1sh_end = {
        182: Bar1m(154.37, 154.58, 154.29, 154.46, 26_060.0),
        329: Bar1m(152.66, 152.88, 152.66, 152.88, 1.0),
    }
    s_1sh_end = SessionData("2026-11-17", 1_760_000_000, 390, {"NVDA": bars_1sh_end}, {}, {}, {}, {})
    assert _simulate_position_exit(
        s_1sh_end,
        symbol="NVDA",
        side="LONG",
        entry_minute=181,
        entry_price=154.15,
        stop_price=151.99,
        stop_limit_price=151.68,
        safety_tp_price=None,
        max_hold_minutes=204,
        exit_override_minute=329,
        shares=153,
    ) == (None, "MISSING_EXIT_VALUATION", None)

    # 1-share m=329 followed by liquid m=330 spills 152 shares forward to m=330 open.
    bars_1sh_spill = {
        182: Bar1m(154.37, 154.58, 154.29, 154.46, 26_060.0),
        329: Bar1m(152.66, 152.88, 152.66, 152.88, 1.0),
        330: Bar1m(153.50, 153.60, 153.40, 153.55, 500.0),
    }
    s_1sh_spill = SessionData("2026-11-17", 1_760_000_000, 390, {"NVDA": bars_1sh_spill}, {}, {}, {}, {})
    px_sp, r_sp, m_sp = _simulate_position_exit(
        s_1sh_spill,
        symbol="NVDA",
        side="LONG",
        entry_minute=181,
        entry_price=154.15,
        stop_price=151.99,
        stop_limit_price=151.68,
        safety_tp_price=None,
        max_hold_minutes=204,
        exit_override_minute=329,
        shares=153,
    )
    assert r_sp == "PHASE_EXIT" and m_sp == 330
    assert px_sp is not None and abs(px_sp - ((1 * 152.88 + 152 * 153.50) / 153.0)) < 1e-9

    # Missing max_exit_m=121 exits causally forward at m=122 open (never backwards to m=120).
    bars_gap_121 = {
        120: Bar1m(431.51, 431.51, 431.51, 431.51, 153.0),
        122: Bar1m(431.11, 431.57, 431.11, 431.57, 359.0),
    }
    s_gap_121 = SessionData("2026-12-09", 1_760_000_000, 390, {"SMH": bars_gap_121}, {}, {}, {}, {})
    assert _simulate_position_exit(
        s_gap_121,
        symbol="SMH",
        side="LONG",
        entry_minute=2,
        entry_price=431.00,
        stop_price=420.00,
        stop_limit_price=419.00,
        safety_tp_price=None,
        max_hold_minutes=119,
        shares=48,
    ) == (431.11, "TIME_EXIT", 122)

    # 1-share STOP_LIMIT bar cannot liquidate 153 shares; without later volume stays missing.
    bars_1sh_stop = {3: Bar1m(99.0, 99.5, 98.0, 98.4, 1.0)}
    s_1sh_stop = SessionData("2026-11-17", 1_760_000_000, 390, {"NVDA": bars_1sh_stop}, {}, {}, {}, {})
    assert _simulate_position_exit(
        s_1sh_stop,
        symbol="NVDA",
        side="LONG",
        entry_minute=2,
        entry_price=100.0,
        stop_price=98.50,
        stop_limit_price=98.30,
        safety_tp_price=None,
        max_hold_minutes=119,
        shares=153,
    ) == (None, "MISSING_EXIT_VALUATION", None)

    # 1-share scheduled F3_W1B_DROP flatten at m=29 with no later bars returns (None, None).
    s_w1b_1sh = SessionData(
        "2026-11-17", 1_760_000_000, 390, {"NVDA": {29: Bar1m(150.0, 150.2, 149.9, 150.1, 1.0)}}, {}, {}, {}, {}
    )
    assert _simulate_scheduled_flatten_exit(s_w1b_1sh, symbol="NVDA", start_minute=29, shares=153) == (None, None)


def test_reject_impossible_entry_price_ranges() -> None:
    price = 100_000_000
    for side, vwap in (("LONG", 1), ("SHORT", 1_000_000_000)):
        bad = TradeBucket5s(125, 1, price, price, price, price, 200, vwap, 0, 0)
        good = TradeBucket5s(130, 1, price, price, price, price, 5, price, 0, 0)
        assert _simulate_limit_fill_5s(
            {125: bad, 130: good}, side=side, submit_s=121, limit_micros=price, requested_shares=199
        ) == (True, price, 130, 5)
        assert _simulate_limit_fill_1m(
            {3: Bar1m(100, 100, 100, 110, 200)},
            side=side,
            submit_s=121,
            expire_s=240,
            limit_micros=price,
            requested_shares=199,
        ) == (False, None, None, 0)


def test_regression_mixed_price_5s_bucket_bounds_eligible_volume() -> None:
    """Mixed-price 5s buckets must bound shares strictly using exact 2-trade split / Markov bound."""
    # Exact SMH 2026-11-30 v57_trade5 bucket: 2 trades, 80 shares (40 @ 449.24, 40 @ 449.56), vwap 449.40.
    tb_smh = TradeBucket5s(
        bucket_start_s=170,
        trade_count=2,
        open_micros=usd_to_micros(449.56),
        high_micros=usd_to_micros(449.56),
        low_micros=usd_to_micros(449.24),
        close_micros=usd_to_micros(449.24),
        volume=80,
        vwap_micros=usd_to_micros(449.40),
        uptick_vol=40,
        downtick_vol=40,
    )
    assert _simulate_limit_fill_5s(
        {170: tb_smh}, side="LONG", submit_s=170, limit_micros=usd_to_micros(449.25), horizon_s=15, requested_shares=48
    ) == (True, usd_to_micros(449.25), 170, 40)
    assert _simulate_limit_fill_5s(
        {170: tb_smh}, side="LONG", submit_s=170, limit_micros=usd_to_micros(449.47), horizon_s=15, requested_shares=48
    ) == (True, usd_to_micros(449.40), 170, 40)
    assert _simulate_limit_fill_5s(
        {170: tb_smh}, side="SHORT", submit_s=170, limit_micros=usd_to_micros(449.55), horizon_s=15, requested_shares=48
    ) == (True, usd_to_micros(449.55), 170, 40)

    # Multi-trade Markov bound: 100 sh in [100, 101], vwap 100.90, LONG 100.10 -> floor(100*0.10/0.90)=11.
    tb_multi = TradeBucket5s(
        bucket_start_s=170,
        trade_count=5,
        open_micros=usd_to_micros(101.00),
        high_micros=usd_to_micros(101.00),
        low_micros=usd_to_micros(100.00),
        close_micros=usd_to_micros(100.90),
        volume=100,
        vwap_micros=usd_to_micros(100.90),
        uptick_vol=50,
        downtick_vol=50,
    )
    assert _simulate_limit_fill_5s(
        {170: tb_multi},
        side="LONG",
        submit_s=170,
        limit_micros=usd_to_micros(100.10),
        horizon_s=15,
        requested_shares=80,
    ) == (True, usd_to_micros(100.10), 170, 11)

    # Negative control: fully-in-limit bucket fills all requested shares up to bucket volume.
    assert _simulate_limit_fill_5s(
        {170: tb_smh}, side="LONG", submit_s=170, limit_micros=usd_to_micros(449.60), horizon_s=15, requested_shares=48
    ) == (True, usd_to_micros(449.40), 170, 48)
    assert _simulate_limit_fill_5s(
        {170: tb_smh}, side="SHORT", submit_s=170, limit_micros=usd_to_micros(449.20), horizon_s=15, requested_shares=48
    ) == (True, usd_to_micros(449.40), 170, 48)


def test_scheduled_drop_waits_for_later_opens_and_volume() -> None:
    bars = {
        29: Bar1m(101, 101, 101, 101, 500),
        30: Bar1m(90, 93, 90, 93, 1),
        31: Bar1m(89, 89, 89, 89, 0),
        32: Bar1m(87, 89, 87, 89, 2),
    }
    sess, _ = _make_single_order_session(quotes_5s={}, trades_5s={}, bars_override=bars)
    assert _simulate_scheduled_flatten_exit(sess, symbol="NVDA", start_minute=29, shares=3) == (88.0, 32)
    assert _simulate_scheduled_flatten_exit(sess, symbol="NVDA", start_minute=29, shares=3, end_minute=30) == (
        None,
        None,
    )


def test_triggered_stop_limits_recover_at_marketable_open_or_intrabar_cross() -> None:
    for side, stop, limit, gap in (("LONG", 98.50, 98.30, 95), ("SHORT", 101.50, 101.70, 105)):
        for price, expected in ((100, 100), (gap, limit)):
            recovery = Bar1m(price, max(price, 100), min(price, 100), 100, 100)
            session, _ = _make_single_order_session(
                quotes_5s={},
                trades_5s={},
                bars_override={
                    3: Bar1m(gap, gap + 1, gap - 1, gap, 100),
                    4: recovery,
                },
            )
            assert _simulate_position_exit(
                session,
                symbol="NVDA",
                side=side,
                entry_minute=2,
                entry_price=100,
                stop_price=stop,
                stop_limit_price=limit,
                safety_tp_price=None,
                max_hold_minutes=119,
                shares=100,
            ) == (expected, "STOP_LIMIT", 4)


def _two_long_session(*, recover_ofi: bool = True) -> tuple[SessionData, list[XenonPlannedOrder]]:
    sessions, orders = [], []
    for symbol in ("NVDA", "AMD"):
        quotes = {}
        trades = {}
        for t in range(110, 191, 5):
            # NVDA stays adverse through t=130. Its t=130 bucket is observable at 135.
            ofi = 100 if symbol == "AMD" or (recover_ofi and t >= 130) else -1
            quotes[t] = QuoteBucket5s(t, 99_990_000, 100_010_000, 2000, 2000, 2000.0, 2000.0, 2.0, ofi)
            trades[t] = TradeBucket5s(
                t, 10, 100_000_000, 100_000_000, 100_000_000, 100_000_000, 3000, 100_000_000, 1500, 1500
            )
        session, order = _make_single_order_session(symbol=symbol, quotes_5s=quotes, trades_5s=trades)
        sessions.append(session)
        orders.append(order)
    first, second = sessions
    return replace(
        first,
        bars={**first.bars, **second.bars},
        quotes_5s={**first.quotes_5s, **second.quotes_5s},
        trades_5s={**first.trades_5s, **second.trades_5s},
    ), orders


def test_m29_drop_preserves_completed_partial_exit_and_reserves_only_the_balance() -> None:
    session, original = _two_long_session()
    orders = [replace(order, tag="F3_W1A_L", notional_usd=10_012.0) for order in original]
    bars = session.bars["NVDA"]
    bars[5] = Bar1m(100, 100, 98, 100, 50)
    for minute in range(6, 30):
        bars[minute] = Bar1m(97, 97, 97, 97, 1_000)
    bars[30] = Bar1m(110, 110, 110, 110, 50)
    bars[31] = Bar1m(90, 90, 90, 90, 1_000)
    reservations = []

    def plan(planner, minute, **kwargs):
        if minute == 1:
            planner.w1a_scores = {"NVDA": 1.0, "AMD": 2.0}
            return orders
        if minute == 29:
            reservations.append({p.symbol: p.shares for p in kwargs["positions"]})
            return [XenonPlannedOrder(action="EXIT", symbol="NVDA", tag="F3_W1B_DROP")]
        return []

    config = _bundle_exec_config()
    days = frozenset([session.date])
    with patch.object(XenonIntradayCorePlanner, "on_bar", plan):
        replay = run_xenon_replay([session], config, panel_name="HFT", use_5s_quotes=True)
        events, dates = generate_xenon_candidate_events(
            [session], start_date=session.date, end_date=session.date, hft_dates=days
        )
    dropped = next(iv for iv in replay.filled_intervals if iv.symbol == "NVDA")
    assert (dropped.shares, dropped.exit_minute, dropped.exit_price) == (100, 30, 104.25)
    assert reservations == [{"NVDA": 50, "AMD": 100}] * 3
    expected = _compute_net_pnl(
        side="LONG", shares=100, entry_price=100, exit_price=104.25, cost_bps_per_side=3, session_date=session.date
    )
    event = next(ev for ev in events if ev.order.symbol == "NVDA")
    assert event.theo_m29_pnl_usd == event.bundle_m29_pnl_usd == event.theo_pnl_usd == event.bundle_pnl_usd == expected
    cache = {}
    for _ in range(2):
        panel = _evaluate_basket_policy_panel(
            [replace(ev, w1b_d_am=-1) for ev in events],
            dates,
            lambda _: True,
            mode="INDEPENDENT_PER_LEG",
            use_bundle_pnl=True,
            sessions_by_date={session.date: session},
            hft_dates=days,
            bundle_cfg=config,
            _exit_cache=cache,
        )
        assert panel["totalUsd"] == replay.headline_total_usd


def test_deferred_ofi_reserves_in_decision_order_for_replay_and_policy_panel() -> None:
    config = replace(_bundle_exec_config(), leg_latency_s=10, ofi_mode="defer_15s")
    for recovers in (False, True):
        session, original = _two_long_session(recover_ofi=recovers)
        orders = [replace(order, notional_usd=100_000.0) for order in original]
        # Different returns make reversed sizing visible in the policy panel's total as well.
        session.bars["AMD"][121] = Bar1m(101, 101, 101, 101, 1_000)
        days = frozenset([session.date])
        with patch.object(
            XenonIntradayCorePlanner,
            "on_bar",
            side_effect=lambda minute, orders=orders, **_: orders if minute == 1 else [],
        ):
            replay = run_xenon_replay([session], config, panel_name="HFT", use_5s_quotes=True)
            events, dates = generate_xenon_candidate_events(
                [session], start_date=session.date, end_date=session.date, hft_dates=days
            )
        filled = {iv.symbol: iv.shares for iv in replay.filled_intervals}
        # AMD at t=131 precedes NVDA's verdict at t=136, regardless of the t=135 observation.
        assert filled == ({"AMD": 998, "NVDA": 550} if recovers else {"AMD": 998})
        panel = _evaluate_basket_policy_panel(
            events,
            dates,
            lambda _: True,
            mode="INDEPENDENT_PER_LEG",
            use_bundle_pnl=True,
            sessions_by_date={session.date: session},
            hft_dates=days,
            bundle_cfg=config,
        )
        assert panel["totalUsd"] == replay.headline_total_usd
