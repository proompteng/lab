"""Pure-synthetic unit tests for W6-IEX-STARVATION recovery module (`v57` blueprint)."""

from __future__ import annotations

import gzip
import json
from pathlib import Path

from bayn_research.jev.compound_stack_w2 import CompoundReplayConfig, replay_compound_portfolio
from bayn_research.jev.iex_starvation_recovery import (
    EXCLUDED_SPARSE_IEX_SYMBOLS,
    MEGA_CAP_ADV_TIER_SYMBOLS,
    ShortLiquidityGatePolicyV2,
    ShortLiquidityGateV2Observation,
    TradeAnchoredEntryPolicyV2,
    TradeAnchoredEntryV2Observation,
    _replay_short_liquidity_gated_portfolio,
    audit_live_fill_slippage_and_bid_depth,
    audit_morning_rth_starvation_matrix,
    audit_sip_3yr_breadth_and_roi,
    build_v57_typescript_policy_blueprint,
    evaluate_short_liquidity_gate_v2,
    evaluate_trade_anchored_entry_v2,
    format_proof_and_metrics,
)
from bayn_research.jev.jev_metalabel_calibration import JevProposalRecord, MinuteBar
from bayn_research.jev.regt_scaling_stress import REQUIRED_METRICS_KEYS

USD = 1_000_000


def _obs(**overrides: object) -> TradeAnchoredEntryV2Observation:
    base: dict[str, object] = {
        "symbol": "TSLA",
        "side": "LONG",
        "feed": "iex",
        "observed_at_ms": 1_765_000_060_000,
        "quote_bid_micros": 395 * USD,
        "quote_ask_micros": 405 * USD,  # 250bp displayed IEX spread
        "quote_event_at_ms": 1_765_000_058_000,
        "trade_price_micros": 400 * USD,
        "trade_event_at_ms": 1_765_000_045_000,  # 15s old (<= 30s)
        "trade_5s_high_micros": 400_200_000,
        "trade_5s_low_micros": 399_800_000,  # 10bp range
        "trade_5s_count": 3,
        "completed_bar_close_micros": 400_400_000,  # 10bp drift (<= 25bp)
        "prior_1m_volume_shares": 1_200,
        "stop_price_micros": 398 * USD,  # 50bp stop
        "take_profit_price_micros": 404 * USD,  # 100bp target
    }
    base.update(overrides)
    return TradeAnchoredEntryV2Observation(**base)  # type: ignore[arg-type]


def _short_obs(**overrides: object) -> ShortLiquidityGateV2Observation:
    base: dict[str, object] = {
        "symbol": "NVDA",
        "side": "SHORT",
        "planned_shares": 500,
        "planned_notional_micros": 75_000 * USD,
        "displayed_iex_bid_shares": 100,  # 20% coverage — killed by legacy 90% gate
        "prior_1m_volume_shares": 5_000,  # 10% participation <= 25%
        "consolidated_adv_usd_micros": 28_000_000_000 * USD,
        "trade_price_micros": 150 * USD,
        "trade_age_ms": 4_000,
        "completed_bar_close_micros": 150_100_000,
    }
    base.update(overrides)
    return ShortLiquidityGateV2Observation(**base)  # type: ignore[arg-type]


def test_megacap_wide_spread_and_missing_quote_admitted_with_exact_limit() -> None:
    # 500bp wide IEX spread on TSLA bypassed safely by fresh active tape
    dec = evaluate_trade_anchored_entry_v2(_obs(quote_bid_micros=390 * USD, quote_ask_micros=410 * USD))
    assert dec.admitted is True
    assert dec.rejection_reason is None
    assert dec.recovered_from_wide_or_missing_iex_quote is True
    assert dec.clamped_to_displayed_quote is False
    # 400.00 * 1.0005 = 400.20 exactly
    assert dec.entry_limit_price_micros == 400_200_000
    assert dec.anchor_price_micros == 400 * USD

    # Missing quote also admitted on mega-cap with valid active tape
    dec_noq = evaluate_trade_anchored_entry_v2(
        _obs(quote_bid_micros=None, quote_ask_micros=None, quote_event_at_ms=None)
    )
    assert dec_noq.admitted is True
    assert dec_noq.recovered_from_wide_or_missing_iex_quote is True
    assert dec_noq.displayed_iex_spread_bps_micros is None

    # Short side limit subtracts 5bp and penny-rounds DOWN
    dec_s = evaluate_trade_anchored_entry_v2(
        _obs(
            symbol="AMD",
            side="SHORT",
            quote_bid_micros=390 * USD,
            quote_ask_micros=410 * USD,
            stop_price_micros=402 * USD,
            take_profit_price_micros=396 * USD,
        )
    )
    assert dec_s.admitted is True
    assert dec_s.entry_limit_price_micros == 399_800_000


def test_tight_quote_clamps_entry_limit_inside_touch() -> None:
    dec = evaluate_trade_anchored_entry_v2(
        _obs(
            symbol="NVDA",
            quote_bid_micros=399_980_000,
            quote_ask_micros=400_020_000,  # 1bp tight quote
            trade_price_micros=400 * USD,
        )
    )
    assert dec.admitted is True
    assert dec.recovered_from_wide_or_missing_iex_quote is False
    assert dec.clamped_to_displayed_quote is True
    assert dec.entry_limit_price_micros == 400_020_000


def test_excluded_sparse_symbols_rejected_on_wide_spread() -> None:
    for sym in sorted(EXCLUDED_SPARSE_IEX_SYMBOLS):
        dec = evaluate_trade_anchored_entry_v2(_obs(symbol=sym, quote_bid_micros=390 * USD, quote_ask_micros=410 * USD))
        assert dec.admitted is False
        assert dec.rejection_reason == "EXCLUDED_SPARSE_SYMBOL"


def test_trade_anchored_v2_fail_closed_guards() -> None:
    assert evaluate_trade_anchored_entry_v2(_obs(feed="sip")).rejection_reason == "FEED_MISMATCH"
    assert (
        evaluate_trade_anchored_entry_v2(_obs(quote_bid_micros=405 * USD, quote_ask_micros=395 * USD)).rejection_reason
        == "CROSSED_OR_INVALID_QUOTE"
    )
    assert (
        evaluate_trade_anchored_entry_v2(_obs(quote_event_at_ms=1_765_000_061_000)).rejection_reason == "FUTURE_QUOTE"
    )
    assert (
        evaluate_trade_anchored_entry_v2(_obs(trade_event_at_ms=1_765_000_061_000)).rejection_reason == "FUTURE_TRADE"
    )
    assert evaluate_trade_anchored_entry_v2(_obs(trade_event_at_ms=1_765_000_029_000)).rejection_reason == "STALE_TRADE"
    assert (
        evaluate_trade_anchored_entry_v2(_obs(completed_bar_close_micros=402 * USD)).rejection_reason
        == "TRADE_TO_BAR_CLOSE_DRIFT_EXCEEDS_CAP"
    )
    assert (
        evaluate_trade_anchored_entry_v2(
            _obs(
                quote_bid_micros=390 * USD,
                quote_ask_micros=410 * USD,
                trade_5s_high_micros=402 * USD,
                trade_5s_low_micros=398 * USD,
            )
        ).rejection_reason
        == "TRADE_TAPE_RANGE_EXCEEDS_CAP"
    )
    assert (
        evaluate_trade_anchored_entry_v2(
            _obs(quote_bid_micros=390 * USD, quote_ask_micros=410 * USD, trade_5s_count=0)
        ).rejection_reason
        == "INSUFFICIENT_TRADE_TAPE_COUNT"
    )
    assert (
        evaluate_trade_anchored_entry_v2(
            _obs(quote_bid_micros=390 * USD, quote_ask_micros=410 * USD, prior_1m_volume_shares=50)
        ).rejection_reason
        == "LOW_PRIOR_BAR_VOLUME"
    )
    assert (
        evaluate_trade_anchored_entry_v2(
            _obs(stop_price_micros=405 * USD, take_profit_price_micros=404 * USD)
        ).rejection_reason
        == "INVALID_BRACKET_PRICES"
    )
    assert (
        evaluate_trade_anchored_entry_v2(_obs(take_profit_price_micros=400_100_000)).rejection_reason
        == "ENTRY_LIMIT_CROSSES_TAKE_PROFIT"
    )
    assert (
        evaluate_trade_anchored_entry_v2(_obs(stop_price_micros=399_900_000)).rejection_reason
        == "EFFECTIVE_STOP_DISTANCE_BELOW_MINIMUM"
    )


def test_short_liquidity_gate_v2_megacap_and_sparse_rules() -> None:
    # LONG side is neutral passthrough
    d_long = evaluate_short_liquidity_gate_v2(_short_obs(side="LONG", displayed_iex_bid_shares=0))
    assert d_long.applicable is False
    assert d_long.admitted is True

    # Mega-cap short with only 20% IEX bid coverage PASSES via participation/ADV cap
    d_mega = evaluate_short_liquidity_gate_v2(_short_obs())
    assert d_mega.admitted is True
    assert d_mega.mode == "MEGA_CAP_TRADE_TAPE_PARTICIPATION"
    assert d_mega.iex_bid_coverage_bps == 2_000

    # Mega-cap short with low prior-1m vol still PASSES if <= 5bp of consolidated ADV
    d_adv = evaluate_short_liquidity_gate_v2(_short_obs(prior_1m_volume_shares=100))
    assert d_adv.admitted is True

    # Mega-cap short FAILS when BOTH prior-1m vol and ADV caps exceeded
    d_cap = evaluate_short_liquidity_gate_v2(
        _short_obs(prior_1m_volume_shares=100, consolidated_adv_usd_micros=100_000_000 * USD)
    )
    assert d_cap.admitted is False
    assert d_cap.rejection_reason == "PARTICIPATION_CAP_EXCEEDED"

    # Mega-cap fails closed on zero displayed bid, stale trade, or excessive drift
    assert (
        evaluate_short_liquidity_gate_v2(_short_obs(displayed_iex_bid_shares=0)).rejection_reason
        == "ZERO_DISPLAYED_BID_SHARES"
    )
    assert evaluate_short_liquidity_gate_v2(_short_obs(trade_age_ms=35_000)).rejection_reason == "STALE_OR_FUTURE_TRADE"
    assert (
        evaluate_short_liquidity_gate_v2(_short_obs(completed_bar_close_micros=151 * USD)).rejection_reason
        == "TRADE_TO_BAR_CLOSE_DRIFT_EXCEEDS_CAP"
    )

    # Non-mega-cap sparse symbol enforces strict 90% single-exchange IEX bid-depth gate
    d_sparse_fail = evaluate_short_liquidity_gate_v2(_short_obs(symbol="COHR", displayed_iex_bid_shares=400))
    assert d_sparse_fail.admitted is False
    assert d_sparse_fail.mode == "LEGACY_IEX_BID_DEPTH_90PCT"
    assert d_sparse_fail.rejection_reason == "SHORT_DISPLAYED_BID_DEPTH_INSUFFICIENT"

    d_sparse_pass = evaluate_short_liquidity_gate_v2(_short_obs(symbol="COHR", displayed_iex_bid_shares=450))
    assert d_sparse_pass.admitted is True


def test_v57_blueprint_schema_and_disjoint_sets() -> None:
    bp = build_v57_typescript_policy_blueprint()
    assert bp["schemaVersion"] == "bayn.jev.protocol.v57.iex-recovery-blueprint.v1"
    entry_bp = bp["tradeAnchoredEntryPolicyV2"]
    short_bp = bp["shortLiquidityGatePolicyV2"]
    assert entry_bp["schemaVersion"] == TradeAnchoredEntryPolicyV2().schema_version
    assert short_bp["schemaVersion"] == ShortLiquidityGatePolicyV2().schema_version
    assert set(entry_bp["megaCapAdvTierSymbols"]) == MEGA_CAP_ADV_TIER_SYMBOLS
    assert set(entry_bp["excludedSparseSymbols"]) == EXCLUDED_SPARSE_IEX_SYMBOLS
    assert MEGA_CAP_ADV_TIER_SYMBOLS.isdisjoint(EXCLUDED_SPARSE_IEX_SYMBOLS)
    assert short_bp["disableIexBidSizeTruncationForMegaCaps"] is True


def test_synthetic_mini_vault_fill_and_starvation_audits(tmp_path: Path) -> None:
    bundle = tmp_path / "bundle"
    hft = tmp_path / "hft"
    (bundle / "live-pg").mkdir(parents=True)
    (bundle / "live-ch").mkdir(parents=True)
    (bundle / "sip-multiyear").mkdir(parents=True)
    hft.mkdir(parents=True)

    # orders_live.tsv.gz
    with gzip.open(bundle / "live-pg/orders_live.tsv.gz", "wt", encoding="utf-8") as fh:
        fh.write(
            "broker_order_id\tintent_id\tsymbol\tside\torder_type\ttime_in_force\tquantity_atoms\tfilled_quantity_atoms\tlimit_price_micros\tstop_price_micros\tstatus\tbroker_updated_at\n"
        )
        fh.write(
            "o1\ti1\tTSLA\tSELL\tLIMIT\tDAY\t100000000000\t100000000000\t399000000\t\tFILLED\t2026-11-16T14:35:02Z\n"
        )

    # fills_live.tsv.gz
    with gzip.open(bundle / "live-pg/fills_live.tsv.gz", "wt", encoding="utf-8") as fh:
        fh.write(
            "fill_id\tbroker_order_id\tintent_id\tsymbol\tside\tquantity_atoms\tprice_atoms\tfee_micros\tsource_timestamp\n"
        )
        fh.write("f1\to1\ti1\tTSLA\tSELL\t100000000000\t400000000000\t0\t2026-11-16T14:35:02.100Z\n")

    # slippage_daily.tsv with distinct total_notional vs benchmark notionals
    (bundle / "live-pg/slippage_daily.tsv").write_text(
        "session_date\tsymbol\tside\tstrategy_name\tstrategy_parameter_schema_version\tfill_count\ttotal_notional_micros\ttotal_fill_fee_micros\tlimit_benchmark_fill_count\tlimit_price_improvement_bps\treference_benchmark_fill_count\treference_slippage_bps\tlimit_price_improvement_micros\tlimit_benchmark_notional_micros\treference_slippage_micros\treference_benchmark_notional_micros\n"
        "2026-11-16\tTSLA\tSELL\tjev\tv52\t2\t80000000000\t0\t1\t25.0\t1\t-5.0\t100000000\t40000000000\t-20000000\t20000000000\n",
        encoding="utf-8",
    )

    # iex_1m_bars (TSLA 14:34 & 14:35)
    with gzip.open(bundle / "live-ch/iex_1m_bars_20260824_20261218.tsv.gz", "wt", encoding="utf-8") as fh:
        fh.write(
            "universe_id\tfeed\tmarket_session\tsymbol\tts_utc\topen\thigh\tlow\tclose\tvolume\tvwap\ttrade_count\n"
        )
        fh.write("u\tiex\tregular\tTSLA\t2026-11-16T14:34:00Z\t399.9\t400.1\t399.8\t400.0\t500\t400.0\t10\n")
        fh.write("u\tiex\tregular\tTSLA\t2026-11-16T14:35:00Z\t400.0\t400.2\t399.9\t400.1\t600\t400.05\t12\n")

    # quotes_1m_spreads spanning EDT (Aug) and EST (Nov) DST boundary:
    # - 2026-08-24T13:35:00Z = 09:35 ET (INCLUDE: 100.0)
    # - 2026-08-24T16:30:00Z = 12:30 ET (EXCLUDE: 999.0)
    # - 2026-11-16T13:35:00Z = 08:35 ET (EXCLUDE: 888.0)
    # - 2026-11-16T14:34:00Z = 09:34 ET (INCLUDE: 500.0)
    with gzip.open(bundle / "sip-multiyear/quotes_1m_spreads_20260824_20261125.tsv.gz", "wt", encoding="utf-8") as fh:
        fh.write(
            "symbol\tminute_utc\tquote_count\tfirst_bid\tfirst_ask\tlast_bid\tlast_ask\tmedian_spread_bps\tp75_spread_bps\n"
        )
        fh.write("TSLA\t2026-08-24T13:35:00Z\t10\t390\t410\t390\t410\t100.0\t120.0\n")
        fh.write("TSLA\t2026-08-24T16:30:00Z\t10\t390\t410\t390\t410\t999.0\t999.0\n")
        fh.write("TSLA\t2026-11-16T13:35:00Z\t10\t390\t410\t390\t410\t888.0\t888.0\n")
        fh.write("TSLA\t2026-11-16T14:34:00Z\t10\t390\t410\t390\t410\t500.0\t520.0\n")

    # hft_5s_quotes_ofi (wide 500bp spread, bid_sz=50 -> 0.50 coverage of 100sh order)
    with gzip.open(hft / "hft_5s_quotes_ofi_20261111_20261218.tsv.gz", "wt", encoding="utf-8") as fh:
        fh.write(
            "symbol\tbucket_5s_utc\tquote_count\tfirst_bid\tfirst_ask\tlast_bid\tlast_ask\tlast_bid_sz\tlast_ask_sz\tavg_bid_sz\tavg_ask_sz\tmin_spread_bps\tmed_spread_bps\tp95_spread_bps\tcks_ofi_5s\n"
        )
        fh.write("TSLA\t2026-11-16T14:34:55Z\t5\t390\t410\t390\t410\t50\t50\t50\t50\t500\t500\t500\t0\n")
        fh.write("TSLA\t2026-11-16T14:35:00Z\t5\t390\t410\t390\t410\t50\t50\t50\t50\t500\t500\t500\t0\n")

    # hft_5s_trades
    with gzip.open(hft / "hft_5s_trades_20261111_20261218.tsv.gz", "wt", encoding="utf-8") as fh:
        fh.write(
            "symbol\tbucket_5s_utc\ttrade_count\topen_px\thigh_px\tlow_px\tclose_px\tvolume\tvwap\tmax_trade_sz\tuptick_vol\tdowntick_vol\n"
        )
        fh.write("TSLA\t2026-11-16T14:34:55Z\t3\t399.95\t400.05\t399.90\t400.00\t120\t400.00\t50\t60\t60\n")
        fh.write("TSLA\t2026-11-16T14:35:00Z\t3\t400.00\t400.05\t399.95\t400.00\t120\t400.00\t50\t60\t60\n")

    fa = audit_live_fill_slippage_and_bid_depth(bundle, hft)
    assert fa["matchedFillsCount"] == 1
    assert fa["bySpreadBucket"][">250bp"]["n"] == 1
    assert fa["sellLimitByIexBidCoverage"]["0.25-0.90"]["n"] == 1
    assert fa["sellLimitByIexBidCoverage"]["0.25-0.90"]["vs5sVwap"]["meanBps"] == 0.0
    # Verify benchmark notional normalization: ref = -20 / 20_000 * 1e4 = -10.0bp; lim = 100 / 40_000 * 1e4 = +25.0bp
    tsla_sd = fa["slippageDailyBySymbol"]["TSLA"]
    assert tsla_sd["notionalUsd"] == 80_000.0
    assert tsla_sd["refBenchmarkNotionalUsd"] == 20_000.0
    assert tsla_sd["refSlippageBps"] == -10.0
    assert tsla_sd["limitBenchmarkNotionalUsd"] == 40_000.0
    assert tsla_sd["limitImprovementBps"] == 25.0

    sm = audit_morning_rth_starvation_matrix(bundle, hft)
    tsla = sm["symbols"]["TSLA"]
    assert tsla["passRateV47_50bpPct"] == 0.0
    assert tsla["passRateV52_250bpPct"] == 0.0
    assert tsla["passRateV57_TradeTapePct"] == 100.0
    # DST filter keeps only 100.0 (Aug 09:35 ET) and 500.0 (Nov 09:34 ET) -> median 300.0
    assert tsla["medianSpreadBps67d"] == 300.0


def test_format_proof_and_metrics_schema_and_determinism() -> None:
    study = {
        "vaultDigests": {
            "compoundManifestSha256": "a" * 64,
            "wave6LedgerSha256": "b" * 64,
            "hftManifestSha256": "c" * 64,
        },
        "liveFillAudit": {
            "totalEquityFills": 100,
            "matchedFillsCount": 80,
            "bySpreadBucket": {
                "<=5bp": {
                    "n": 80,
                    "medianSpreadBps": 2.0,
                    "vs5sVwap": {"n": 80, "meanBps": 0.5, "medianBps": 0.4, "p90Bps": 2.0},
                    "vsIexTouch": {"n": 80, "meanBps": -0.5, "medianBps": 0.0, "p90Bps": 1.0},
                },
            },
            "sellLimitByIexBidCoverage": {
                "0.25-0.90": {
                    "n": 20,
                    "filledRate": 0.55,
                    "qtyFillRate": 0.54,
                    "vs5sVwap": {"n": 11, "meanBps": -0.1, "medianBps": 0.0, "p90Bps": 2.0},
                },
            },
        },
        "starvationMatrix": {
            "symbols": {
                "TSLA": {
                    "medianSpreadBpsHft23d": 81.4,
                    "passRateV47_50bpPct": 27.7,
                    "passRateV52_250bpPct": 76.5,
                    "passRateV57_TradeTapePct": 99.0,
                    "failurePct": {"spreadGt250bp": 9.8, "noFreshTrade10s": 12.8},
                    "medianAnchorErrorBps": {"tradeAgeLe5s": 2.76, "spreadGt250bp": 4.28},
                    "iexDisplayedBidDepth": {"passRate15kPct": 100.0},
                }
            }
        },
        "v7Recovery": {
            "parityRawV7_34d": {"dailyUsd": 477.34, "trades": 66, "sharpe": 7.14, "maxDrawdownUsd": 584.25},
            "parityRawV7_23d": {"dailyUsd": 568.50, "trades": 56, "sharpe": 7.43, "maxDrawdownUsd": 466.72},
            "v6Comparison23d": {
                "live90PctIexBidGate": {"dailyUsd": 170.29},
                "v57TradeTape": {"dailyUsd": 363.80},
                "deltaUsd": 193.51,
            },
            "shortBidDepthKillAudit23d": {
                "totalShorts": 40,
                "killedBy90PctGate": 26,
                "killedSharePct": 65.0,
                "killedShortsPnlUsd": 9378.78,
                "killedShortsDailyUsd": 407.77,
            },
            "v7Ladder34d": {
                k: {"dailyUsd": d, "trades": n, "sharpe": s, "maxDrawdownUsd": dd, "winRate": wr}
                for k, d, n, s, dd, wr in (
                    ("LIVE_V56_90PCT_IEX_BID_GATE", 183.10, 36, 4.56, 1085.89, 0.472),
                    ("IEX_BID_GATE_50PCT", 282.53, 42, 6.58, 765.91, 0.524),
                    ("IEX_BID_GATE_25PCT", 408.43, 48, 9.17, 584.25, 0.583),
                    ("IEX_BID_GATE_10PCT", 470.09, 61, 7.13, 584.25, 0.574),
                    ("V57_NBBO_TRADE_TAPE", 477.34, 66, 7.14, 584.25, 0.591),
                )
            },
            "v7Ladder23d": {
                k: {"dailyUsd": d, "trades": n, "sharpe": s, "maxDrawdownUsd": dd, "winRate": wr}
                for k, d, n, s, dd, wr in (
                    ("LIVE_V56_90PCT_IEX_BID_GATE", 133.53, 26, 3.29, 1085.89, 0.462),
                    ("IEX_BID_GATE_50PCT", 280.52, 32, 6.24, 765.91, 0.531),
                    ("IEX_BID_GATE_25PCT", 466.63, 38, 9.98, 283.16, 0.605),
                    ("IEX_BID_GATE_10PCT", 557.78, 51, 7.41, 407.06, 0.588),
                    ("V57_NBBO_TRADE_TAPE", 568.50, 56, 7.43, 466.72, 0.607),
                )
            },
            "costStress23d": {"2bp": {"baseline90PctUsd": 133.53, "v57Usd": 568.50, "deltaUsd": 434.97}},
            "costStress34d": {"2bp": {"baseline90PctUsd": 183.10, "v57Usd": 477.34, "deltaUsd": 294.24}},
            "regimeSplits": {},
            "loso23d": {"NVDA": 241.0, "INTC": 480.0},
            "loso34d": {"NVDA": 149.14, "INTC": 400.0},
            "losoDelta23d": {"NVDA": 120.0, "INTC": 350.0},
            "antiOverfit": {
                "bootstrap23d": {"pPositive": 0.9671, "ci95LowUsd": -10.0, "ci95HighUsd": 900.0},
                "bootstrap34d": {"pPositive": 0.9600, "ci95LowUsd": -20.0, "ci95HighUsd": 650.0},
                "permP23d": 0.02,
                "permP34d": 0.03,
                "cscvPbo": {
                    "twoArm23dMean": 0.0,
                    "twoArm23dSortino": 0.0,
                    "twoArm23dSharpe": 0.05,
                    "fiveArm23dMean": 0.1,
                },
            },
            "tailRisk34d": {"allGatesPass": True},
            "tailRisk23d": {"allGatesPass": True},
            "peakConcurrentSlots34d": 3,
        },
        "sip3yrBreadthAndRoi": {
            "symbols": {
                "NVDA": {
                    "meanAdvUsdM": 28871.2,
                    "orb30Trades": 606,
                    "orb30GrossBps": 12.87,
                    "orb30Net2Bps": 8.87,
                    "orb30Net3Bps": 6.87,
                    "orb30Net5Bps": 2.87,
                    "orb30WinRate2bp": 0.508,
                }
            },
            "sipPositiveMegaCaps": ["NVDA", "AMD", "AVGO"],
            "meanMegaCapEligibilityPct": {
                "v47_50bp": 60.0,
                "v52_250bp": 83.0,
                "v57_tradeTape": 98.0,
                "consolidatedSip": 100.0,
            },
            "roiComparison": {
                "softwareV57DailyRecovery23dUsd": 434.97,
                "torghutWsSipDailyCostUsd": 4.71,
                "sipUpperBoundIncrementalDailyUsd": 11.37,
            },
        },
    }
    p1, m1 = format_proof_and_metrics(study)
    p2, m2 = format_proof_and_metrics(study)
    assert p1 == p2
    assert json.dumps(m1, sort_keys=True) == json.dumps(m2, sort_keys=True)
    assert set(m1.keys()) == REQUIRED_METRICS_KEYS
    assert m1["verdict"] == "INCREMENTAL_WIN"
    assert m1["deltaDailyUsd"] == 434.97
    # Dynamic keyFindings[0] reflects supplied study counts (80 / 20 / 11), never hardcoded 154/425.
    assert "n=80 fills" in m1["keyFindings"][0]
    assert "orders=20, fills=11" in m1["keyFindings"][0]
    assert "154" not in m1["keyFindings"][0]
    assert "425" not in m1["keyFindings"][0]

    # Regression: unfilled SELL LIMIT coverage bucket (orders > 0, matched fills == 0) must not crash formatter.
    study["liveFillAudit"]["sellLimitByIexBidCoverage"]["cov>=0.90"] = {
        "n": 5,
        "filledRate": 0.0,
        "qtyFillRate": 0.0,
        "vs5sVwap": {"n": 0, "meanBps": None, "medianBps": None, "p90Bps": None},
    }
    p_unfilled, m_unfilled = format_proof_and_metrics(study)
    assert "vs_5sVWAP n/a (0 matched fills)" in p_unfilled
    assert "cov>=0.90: no matched fills (orders=5)" in m_unfilled["keyFindings"][0]


def test_gated_replay_parity_and_exact_planned_shares() -> None:
    d = "2026-11-16"
    bars = {
        ("NVDA", d): {
            m: MinuteBar(open=100.0, high=100.5, low=99.5, close=100.0, volume=100.0, vwap=100.0) for m in range(5, 390)
        }
    }
    prop = JevProposalRecord(
        proposal_id="p1",
        session_date=d,
        decision_minute=10.1,
        entry_minute=11,
        symbol="NVDA",
        cluster="SEMICONDUCTORS",
        direction=-1,
        setup="RESISTANCE_REJECTION",
        model_version="jev-1.13.0",
        entry_proxy_usd=100.0,
        stop_price_usd=100.5,
        target_price_usd=99.0,
        stop_bps=50.0,
        target_bps=100.0,
        raw_rr=2.0,
        spread_bps=2.0,
        setup_noul=0.85,
        stop_noul=0.85,
        target_obstructed_noul=0.1,
        p_min2=0.85,
        prior_bar_volume=100.0,  # 25% participation cap -> exactly 25 shares (far below risk-budget shares!)
        dir_gap_bps=0.0,
        qqq_align_bps=0.0,
        pm_align_bps=0.0,
        pm_range_bps=0.0,
        pm_volume=0.0,
        pm_break=0.0,
        joint_confirm_sum=1.7,
        stop_above_half=True,
        modeled_rr=2.0,
        composite_rank=0.85,
        passes_v53_structural=True,
    )
    cfg = CompoundReplayConfig(
        starting_equity_usd=92_905.77,
        max_concurrent_positions=4,
        max_gross_weight=2.5,
        max_net_weight=1.6667,
        max_position_weight=1.5,
        max_open_risk_bps=375.0,
        max_same_dir_per_cluster=2,
        risk_budget_bps=166.67,
        hard_halt_drawdown_bps=400.0,
        slippage_bps_per_side=2.0,
        max_participation_rate=0.25,
        enable_flow_exhaustion_gate=False,
        enable_breadth_gate=False,
        buying_power_multiplier=4.0,
    )
    ref = replay_compound_portfolio({d: [prop]}, [d], bars, lambda _d, _p: 1.0, cfg)
    mir = _replay_short_liquidity_gated_portfolio(
        {d: [prop]}, [d], bars, lambda _d, _p: 1.0, cfg, short_liquidity_gate_fn=None
    )
    assert mir.replay.total_pnl_usd == ref.replay.total_pnl_usd
    assert mir.replay.trade_count == ref.replay.trade_count
    assert mir.replay.daily_pnl == ref.replay.daily_pnl

    seen_shares: list[int] = []

    def _capture_gate(_d: str, _p: JevProposalRecord, planned_sh: int, _notl: float) -> bool:
        seen_shares.append(planned_sh)
        return planned_sh <= 25

    gated = _replay_short_liquidity_gated_portfolio(
        {d: [prop]}, [d], bars, lambda _d, _p: 1.0, cfg, short_liquidity_gate_fn=_capture_gate
    )
    assert seen_shares == [25]
    assert gated.replay.trade_count == ref.replay.trade_count


def test_tight_quote_native_passthrough_and_zero_size_rejection() -> None:
    # Tight <= 5bp quote with positive displayed size passes natively even with no fresh trade print.
    dec = evaluate_trade_anchored_entry_v2(
        _obs(
            symbol="NVDA",
            quote_bid_micros=399_980_000,
            quote_ask_micros=400_020_000,
            quote_bid_size=100,
            quote_ask_size=100,
            trade_price_micros=None,
            trade_event_at_ms=None,
            trade_5s_high_micros=None,
            trade_5s_low_micros=None,
            trade_5s_count=0,
            stop_price_micros=398 * USD,
            take_profit_price_micros=404 * USD,
        )
    )
    assert dec.admitted is True
    assert dec.recovered_from_wide_or_missing_iex_quote is False
    assert dec.clamped_to_displayed_quote is True
    assert dec.entry_limit_price_micros == 400_020_000

    # Tight quote with zero displayed size fails closed natively (matching runtime.ts:667).
    dec_zero = evaluate_trade_anchored_entry_v2(
        _obs(
            symbol="NVDA",
            quote_bid_micros=399_980_000,
            quote_ask_micros=400_020_000,
            quote_bid_size=0,
            quote_ask_size=100,
            trade_price_micros=None,
            trade_event_at_ms=None,
            trade_5s_high_micros=None,
            trade_5s_low_micros=None,
            trade_5s_count=0,
        )
    )
    assert dec_zero.admitted is False
    assert dec_zero.rejection_reason == "ZERO_DISPLAYED_QUOTE_SIZE"


def test_multi_bucket_partial_sell_limit_fills_use_per_fill_vwap(tmp_path: Path) -> None:
    bundle = tmp_path / "bundle"
    hft = tmp_path / "hft"
    (bundle / "live-pg").mkdir(parents=True)
    hft.mkdir(parents=True)

    # Single SELL LIMIT order for 100 shares filled in two separate 5s buckets 10s apart.
    with gzip.open(bundle / "live-pg/orders_live.tsv.gz", "wt", encoding="utf-8") as fh:
        fh.write(
            "broker_order_id\tintent_id\tsymbol\tside\torder_type\ttime_in_force\tquantity_atoms\tfilled_quantity_atoms\tlimit_price_micros\tstop_price_micros\tstatus\tbroker_updated_at\n"
        )
        fh.write(
            "o_part\ti1\tTSLA\tSELL\tLIMIT\tDAY\t100000000000\t100000000000\t399000000\t\tFILLED\t2026-11-16T14:35:15Z\n"
        )

    # Fill 1: 40sh @ $400.00 in 14:35:00 bucket (5s VWAP $400.00 -> 0.0bp)
    # Fill 2: 60sh @ $401.00 in 14:35:10 bucket (5s VWAP $401.00 -> 0.0bp)
    # Naive order-avg ($400.60) vs first-fill VWAP ($400.00) would wrongly give -15.0bp!
    with gzip.open(bundle / "live-pg/fills_live.tsv.gz", "wt", encoding="utf-8") as fh:
        fh.write(
            "fill_id\tbroker_order_id\tintent_id\tsymbol\tside\tquantity_atoms\tprice_atoms\tfee_micros\tsource_timestamp\n"
        )
        fh.write("f1\to_part\ti1\tTSLA\tSELL\t40000000000\t400000000000\t0\t2026-11-16T14:35:01.000Z\n")
        fh.write("f2\to_part\ti1\tTSLA\tSELL\t60000000000\t401000000000\t0\t2026-11-16T14:35:11.000Z\n")

    (bundle / "live-pg/slippage_daily.tsv").write_text(
        "session_date\tsymbol\tside\tstrategy_name\tstrategy_parameter_schema_version\tfill_count\ttotal_notional_micros\ttotal_fill_fee_micros\tlimit_benchmark_fill_count\tlimit_price_improvement_bps\treference_benchmark_fill_count\treference_slippage_bps\tlimit_price_improvement_micros\tlimit_benchmark_notional_micros\treference_slippage_micros\treference_benchmark_notional_micros\n",
        encoding="utf-8",
    )
    with gzip.open(hft / "hft_5s_quotes_ofi_20261111_20261218.tsv.gz", "wt", encoding="utf-8") as fh:
        fh.write(
            "symbol\tbucket_5s_utc\tquote_count\tfirst_bid\tfirst_ask\tlast_bid\tlast_ask\tlast_bid_sz\tlast_ask_sz\tavg_bid_sz\tavg_ask_sz\tmin_spread_bps\tmed_spread_bps\tp95_spread_bps\tcks_ofi_5s\n"
        )
        fh.write("TSLA\t2026-11-16T14:35:00Z\t5\t390\t410\t390\t410\t50\t50\t50\t50\t500\t500\t500\t0\n")
        fh.write("TSLA\t2026-11-16T14:35:10Z\t5\t391\t411\t391\t411\t50\t50\t50\t50\t500\t500\t500\t0\n")
    with gzip.open(hft / "hft_5s_trades_20261111_20261218.tsv.gz", "wt", encoding="utf-8") as fh:
        fh.write(
            "symbol\tbucket_5s_utc\ttrade_count\topen_px\thigh_px\tlow_px\tclose_px\tvolume\tvwap\tmax_trade_sz\tuptick_vol\tdowntick_vol\n"
        )
        fh.write("TSLA\t2026-11-16T14:35:00Z\t3\t400.0\t400.0\t400.0\t400.0\t120\t400.00\t50\t60\t60\n")
        fh.write("TSLA\t2026-11-16T14:35:10Z\t3\t401.0\t401.0\t401.0\t401.0\t120\t401.00\t50\t60\t60\n")

    fa = audit_live_fill_slippage_and_bid_depth(bundle, hft)
    cov = fa["sellLimitByIexBidCoverage"]["0.25-0.90"]
    assert cov["n"] == 1
    assert cov["vs5sVwap"]["n"] == 1
    assert cov["vs5sVwap"]["meanBps"] == 0.0


def test_entry_gate_fn_filters_both_long_and_short_proposals() -> None:
    d = "2026-11-16"
    bars = {
        ("NVDA", d): {
            m: MinuteBar(open=100.0, high=100.5, low=99.5, close=100.0, volume=100.0, vwap=100.0) for m in range(5, 390)
        }
    }
    p_long = JevProposalRecord(
        proposal_id="p_long",
        session_date=d,
        decision_minute=10.1,
        entry_minute=11,
        symbol="NVDA",
        cluster="SEMICONDUCTORS",
        direction=1,
        setup="SUPPORT_RECLAIM",
        model_version="jev-1.13.0",
        entry_proxy_usd=100.0,
        stop_price_usd=99.5,
        target_price_usd=101.0,
        stop_bps=50.0,
        target_bps=100.0,
        raw_rr=2.0,
        spread_bps=2.0,
        setup_noul=0.85,
        stop_noul=0.85,
        target_obstructed_noul=0.1,
        p_min2=0.85,
        prior_bar_volume=100.0,
        dir_gap_bps=0.0,
        qqq_align_bps=0.0,
        pm_align_bps=0.0,
        pm_range_bps=0.0,
        pm_volume=0.0,
        pm_break=0.0,
        joint_confirm_sum=1.7,
        stop_above_half=True,
        modeled_rr=2.0,
        composite_rank=0.85,
        passes_v53_structural=True,
    )
    p_short = JevProposalRecord(
        proposal_id="p_short",
        session_date=d,
        decision_minute=10.1,
        entry_minute=11,
        symbol="NVDA",
        cluster="SEMICONDUCTORS",
        direction=-1,
        setup="RESISTANCE_REJECTION",
        model_version="jev-1.13.0",
        entry_proxy_usd=100.0,
        stop_price_usd=100.5,
        target_price_usd=99.0,
        stop_bps=50.0,
        target_bps=100.0,
        raw_rr=2.0,
        spread_bps=2.0,
        setup_noul=0.85,
        stop_noul=0.85,
        target_obstructed_noul=0.1,
        p_min2=0.85,
        prior_bar_volume=100.0,
        dir_gap_bps=0.0,
        qqq_align_bps=0.0,
        pm_align_bps=0.0,
        pm_range_bps=0.0,
        pm_volume=0.0,
        pm_break=0.0,
        joint_confirm_sum=1.7,
        stop_above_half=True,
        modeled_rr=2.0,
        composite_rank=0.85,
        passes_v53_structural=True,
    )
    cfg = CompoundReplayConfig(
        starting_equity_usd=92_905.77,
        max_concurrent_positions=4,
        max_gross_weight=2.5,
        max_net_weight=1.6667,
        max_position_weight=1.5,
        max_open_risk_bps=375.0,
        max_same_dir_per_cluster=2,
        risk_budget_bps=166.67,
        hard_halt_drawdown_bps=400.0,
        slippage_bps_per_side=2.0,
        max_participation_rate=0.25,
        enable_flow_exhaustion_gate=False,
        enable_breadth_gate=False,
        buying_power_multiplier=4.0,
    )
    seen_ids: list[str] = []

    def _deny_all(_d: str, p: JevProposalRecord) -> bool:
        seen_ids.append(p.proposal_id)
        return False

    res = _replay_short_liquidity_gated_portfolio(
        {d: [p_long, p_short]}, [d], bars, lambda _d, _p: 1.0, cfg, entry_gate_fn=_deny_all
    )
    assert set(seen_ids) == {"p_long", "p_short"}
    assert res.replay.trade_count == 0
    assert res.replay.skip_counts["TRADE_ANCHORED_ENTRY_V2"] == 2


def test_format_proof_rejects_incomplete_replays() -> None:
    def _base_study() -> dict:
        return {
            "vaultDigests": {
                "compoundManifestSha256": "a" * 64,
                "wave6LedgerSha256": "b" * 64,
                "hftManifestSha256": "c" * 64,
            },
            "liveFillAudit": {
                "totalEquityFills": 10,
                "matchedFillsCount": 10,
                "bySpreadBucket": {
                    "<=5bp": {
                        "n": 10,
                        "medianSpreadBps": 2.0,
                        "vs5sVwap": {"n": 10, "meanBps": 0.5, "medianBps": 0.4, "p90Bps": 1.0},
                        "vsIexTouch": {"n": 10, "meanBps": -0.5, "medianBps": 0.0, "p90Bps": 1.0},
                    }
                },
                "sellLimitByIexBidCoverage": {},
            },
            "starvationMatrix": {
                "symbols": {
                    "TSLA": {
                        "medianSpreadBpsHft23d": 80.0,
                        "passRateV47_50bpPct": 25.0,
                        "passRateV52_250bpPct": 75.0,
                        "passRateV57_TradeTapePct": 98.0,
                        "failurePct": {"spreadGt250bp": 10.0, "noFreshTrade10s": 12.0},
                        "medianAnchorErrorBps": {"tradeAgeLe5s": 2.5, "spreadGt250bp": 4.0},
                        "iexDisplayedBidDepth": {"passRate15kPct": 100.0},
                    }
                }
            },
            "v7Recovery": {
                "parityRawV7_34d": {"dailyUsd": 477.34, "trades": 66, "sharpe": 7.14, "maxDrawdownUsd": 584.25},
                "parityRawV7_23d": {"dailyUsd": 568.50, "trades": 56, "sharpe": 7.43, "maxDrawdownUsd": 466.72},
                "v6Comparison23d": {
                    "live90PctIexBidGate": {"dailyUsd": 141.08},
                    "v57TradeTape": {"dailyUsd": 350.00},
                    "deltaUsd": 208.92,
                },
                "shortBidDepthKillAudit23d": {
                    "totalShorts": 40,
                    "killedBy90PctGate": 29,
                    "killedSharePct": 72.5,
                    "killedShortsPnlUsd": 11145.69,
                    "killedShortsDailyUsd": 484.60,
                },
                "v7Ladder34d": {
                    k: {
                        "complete": True,
                        "dailyUsd": d,
                        "trades": 50,
                        "sharpe": 6.0,
                        "maxDrawdownUsd": 500.0,
                        "winRate": 0.55,
                    }
                    for k, d in (
                        ("LIVE_V56_90PCT_IEX_BID_GATE", 165.81),
                        ("IEX_BID_GATE_50PCT", 280.0),
                        ("IEX_BID_GATE_25PCT", 400.0),
                        ("IEX_BID_GATE_10PCT", 460.0),
                        ("V57_NBBO_TRADE_TAPE", 477.34),
                    )
                },
                "v7Ladder23d": {
                    k: {
                        "complete": True,
                        "dailyUsd": d,
                        "trades": 40,
                        "sharpe": 6.0,
                        "maxDrawdownUsd": 466.72,
                        "winRate": 0.60,
                    }
                    for k, d in (
                        ("LIVE_V56_90PCT_IEX_BID_GATE", 107.97),
                        ("IEX_BID_GATE_50PCT", 250.0),
                        ("IEX_BID_GATE_25PCT", 420.0),
                        ("IEX_BID_GATE_10PCT", 520.0),
                        ("V57_NBBO_TRADE_TAPE", 568.50),
                    )
                },
                "costStress23d": {
                    "2bp": {
                        "baseline90PctUsd": 107.97,
                        "v57Usd": 568.50,
                        "deltaUsd": 460.53,
                        "baselineComplete": True,
                        "v57Complete": True,
                    }
                },
                "costStress34d": {
                    "2bp": {
                        "baseline90PctUsd": 165.81,
                        "v57Usd": 477.34,
                        "deltaUsd": 311.53,
                        "baselineComplete": True,
                        "v57Complete": True,
                    }
                },
                "regimeSplits": {},
                "loso23d": {"NVDA": 241.0},
                "loso34d": {"NVDA": 149.14},
                "losoDelta23d": {"NVDA": 120.0},
                "losoAllComplete": True,
                "allReplaysComplete": True,
                "antiOverfit": {
                    "bootstrap23d": {"pPositive": 0.97, "ci95LowUsd": 10.0, "ci95HighUsd": 900.0},
                    "bootstrap34d": {"pPositive": 0.96, "ci95LowUsd": 5.0, "ci95HighUsd": 650.0},
                    "permP23d": 0.01,
                    "permP34d": 0.02,
                    "cscvPbo": {
                        "twoArm23dMean": 0.0,
                        "twoArm23dSortino": 0.0,
                        "twoArm23dSharpe": 0.0,
                        "fiveArm23dMean": 0.0,
                    },
                },
                "tailRisk34d": {"allGatesPass": True},
                "tailRisk23d": {"allGatesPass": True},
                "peakConcurrentSlots34d": 3,
            },
            "sip3yrBreadthAndRoi": {
                "symbols": {},
                "sipPositiveMegaCaps": ["NVDA"],
                "meanMegaCapEligibilityPct": {
                    "v47_50bp": 60.0,
                    "v52_250bp": 83.0,
                    "v57_tradeTape": 98.0,
                    "consolidatedSip": 100.0,
                },
                "roiComparison": {
                    "softwareV57DailyRecovery23dUsd": 460.53,
                    "torghutWsSipDailyCostUsd": 4.71,
                    "sipUpperBoundIncrementalDailyUsd": 9.26,
                },
            },
        }

    # Candidate ladder arm incomplete -> NO_PROMOTION
    s1 = _base_study()
    s1["v7Recovery"]["v7Ladder23d"]["V57_NBBO_TRADE_TAPE"]["complete"] = False
    p1, m1 = format_proof_and_metrics(s1)
    assert m1["verdict"] == "NO_PROMOTION"
    assert "replaysComplete=False" in p1

    # Cost stress incomplete -> NO_PROMOTION
    s2 = _base_study()
    s2["v7Recovery"]["costStress34d"]["2bp"]["v57Complete"] = False
    _, m2 = format_proof_and_metrics(s2)
    assert m2["verdict"] == "NO_PROMOTION"

    # LOSO incomplete -> NO_PROMOTION
    s3 = _base_study()
    s3["v7Recovery"]["losoAllComplete"] = False
    _, m3 = format_proof_and_metrics(s3)
    assert m3["verdict"] == "NO_PROMOTION"

    # Empty LOSO mappings (0 candidate trades) -> NO_PROMOTION with None/n/a instead of ValueError
    s4 = _base_study()
    s4["v7Recovery"]["loso23d"] = {}
    s4["v7Recovery"]["losoDelta23d"] = {}
    s4["v7Recovery"]["loso34d"] = {}
    p4, m4 = format_proof_and_metrics(s4)
    assert m4["verdict"] == "NO_PROMOTION"
    assert m4["minLosoUsd"] is None
    assert "LOSO 23d min=n/a (min delta=n/a) | LOSO 34d min=n/a" in p4
    assert "LOSO min delta=n/a" in m4["keyFindings"][2]


def test_sip_orb_requires_flatten_exit_and_normalizes_residual_roi(tmp_path: Path) -> None:
    sip_dir = tmp_path / "sip-multiyear"
    sip_dir.mkdir(parents=True)
    # Regular session 2026-11-16 (EST, 09:30 ET = 14:30 UTC, close 16:00 ET -> cm=390, flatten bar = 385)
    (sip_dir / "calendar_2024_2026.json").write_text(
        json.dumps([{"date": "2026-11-16", "open": "09:30", "close": "16:00"}]),
        encoding="utf-8",
    )
    # Truncated TSLA session: bars 0..31 only, breakout above ORB high at bar 30, entry at bar 31, no cm-5 bar.
    lines: list[str] = []
    for m in range(30):
        hh = 14 + (30 + m) // 60
        mm = (30 + m) % 60
        lines.append(f"TSLA\t2026-11-16T{hh:02d}:{mm:02d}:00Z\t100.0\t100.2\t99.8\t100.0\t1000\n")
    # Bar 30 breaks high (100.5 > 100.2); bar 31 enters at 100.5 and closes +98bp higher at 101.49.
    lines.append("TSLA\t2026-11-16T15:00:00Z\t100.0\t100.6\t100.0\t100.5\t1000\n")
    lines.append("TSLA\t2026-11-16T15:01:00Z\t100.5\t101.5\t100.5\t101.49\t1000\n")
    with gzip.open(sip_dir / "alpaca_sip_1m_rth_bayn21_20240102_20261125.tsv.gz", "wt", encoding="utf-8") as fh:
        fh.writelines(lines)

    sm_half = {
        "symbols": {
            "TSLA": {"passRateV47_50bpPct": 25.0, "passRateV52_250bpPct": 40.0, "passRateV57_TradeTapePct": 50.0}
        }
    }
    vr = {
        "v7Ladder23d": {
            "LIVE_V56_90PCT_IEX_BID_GATE": {"dailyUsd": 0.0},
            "V57_NBBO_TRADE_TAPE": {"dailyUsd": 100.0},
        }
    }
    res_half = audit_sip_3yr_breadth_and_roi(tmp_path, sm_half, vr)
    tsla_orb = res_half["symbols"]["TSLA"]
    assert tsla_orb["orb30Trades"] == 0
    assert tsla_orb["orb30IncompleteSessions"] == 1
    assert "TSLA" not in res_half["sipPositiveMegaCaps"]
    # 50% observed eligibility at $100/d -> 50% missing implies $100/d incremental (NOT $50/d)
    assert res_half["roiComparison"]["sipUpperBoundIncrementalDailyUsd"] == 100.0

    # Zero observed eligibility -> None (no division by zero or formatter crash)
    sm_zero = {
        "symbols": {
            "TSLA": {
                "medianSpreadBpsHft23d": None,
                "passRateV47_50bpPct": 0.0,
                "passRateV52_250bpPct": 0.0,
                "passRateV57_TradeTapePct": 0.0,
                "failurePct": {"spreadGt250bp": 100.0, "noFreshTrade10s": 100.0},
                "medianAnchorErrorBps": {"tradeAgeLe5s": None, "spreadGt250bp": None},
                "iexDisplayedBidDepth": {"passRate15kPct": None},
            }
        }
    }
    res_zero = audit_sip_3yr_breadth_and_roi(tmp_path, sm_zero, vr)
    assert res_zero["roiComparison"]["sipUpperBoundIncrementalDailyUsd"] is None

    study = {
        "vaultDigests": {
            "compoundManifestSha256": "a" * 64,
            "wave6LedgerSha256": "b" * 64,
            "hftManifestSha256": "c" * 64,
        },
        "liveFillAudit": {
            "totalEquityFills": 0,
            "matchedFillsCount": 0,
            "bySpreadBucket": {},
            "sellLimitByIexBidCoverage": {},
        },
        "starvationMatrix": sm_zero,
        "v7Recovery": {
            "parityRawV7_34d": {"dailyUsd": 0.0, "trades": 0, "sharpe": 0.0, "maxDrawdownUsd": 0.0},
            "parityRawV7_23d": {"dailyUsd": 0.0, "trades": 0, "sharpe": 0.0, "maxDrawdownUsd": 0.0},
            "v6Comparison23d": {
                "live90PctIexBidGate": {"dailyUsd": 0.0},
                "v57TradeTape": {"dailyUsd": 0.0},
                "deltaUsd": 0.0,
            },
            "shortBidDepthKillAudit23d": {
                "totalShorts": 0,
                "killedBy90PctGate": 0,
                "killedSharePct": 0.0,
                "killedShortsPnlUsd": 0.0,
                "killedShortsDailyUsd": 0.0,
            },
            "v7Ladder34d": {
                k: {
                    "complete": True,
                    "dailyUsd": 0.0,
                    "trades": 0,
                    "sharpe": 0.0,
                    "maxDrawdownUsd": 0.0,
                    "winRate": 0.0,
                }
                for k in (
                    "LIVE_V56_90PCT_IEX_BID_GATE",
                    "IEX_BID_GATE_50PCT",
                    "IEX_BID_GATE_25PCT",
                    "IEX_BID_GATE_10PCT",
                    "V57_NBBO_TRADE_TAPE",
                )
            },
            "v7Ladder23d": {
                k: {
                    "complete": True,
                    "dailyUsd": 0.0,
                    "trades": 0,
                    "sharpe": 0.0,
                    "maxDrawdownUsd": 0.0,
                    "winRate": 0.0,
                }
                for k in (
                    "LIVE_V56_90PCT_IEX_BID_GATE",
                    "IEX_BID_GATE_50PCT",
                    "IEX_BID_GATE_25PCT",
                    "IEX_BID_GATE_10PCT",
                    "V57_NBBO_TRADE_TAPE",
                )
            },
            "costStress23d": {},
            "costStress34d": {},
            "regimeSplits": {},
            "loso23d": {},
            "loso34d": {},
            "losoDelta23d": {},
            "losoAllComplete": True,
            "allReplaysComplete": True,
            "antiOverfit": {
                "bootstrap23d": {"pPositive": 0.0, "ci95LowUsd": 0.0, "ci95HighUsd": 0.0},
                "bootstrap34d": {"pPositive": 0.0, "ci95LowUsd": 0.0, "ci95HighUsd": 0.0},
                "permP23d": 1.0,
                "permP34d": 1.0,
                "cscvPbo": {
                    "twoArm23dMean": None,
                    "twoArm23dSortino": None,
                    "twoArm23dSharpe": None,
                    "fiveArm23dMean": None,
                },
            },
            "tailRisk34d": {"allGatesPass": False},
            "tailRisk23d": {"allGatesPass": False},
            "peakConcurrentSlots34d": 0,
        },
        "sip3yrBreadthAndRoi": res_zero,
    }
    p_zero, m_zero = format_proof_and_metrics(study)
    assert m_zero["verdict"] == "NO_PROMOTION"
    assert "n/a (0% observed eligibility)" in p_zero
    assert "n/a (0% observed eligibility)" in m_zero["keyFindings"][4]
