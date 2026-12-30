"""Pure-synthetic unit tests for W3-HFT-OFI microstructure gate and research helpers."""

from __future__ import annotations

import csv
import gzip
import json
from pathlib import Path

import pytest

from bayn_research.jev.compound_stack_w2 import resolve_session_close_minutes, validate_session_close_minutes
from bayn_research.jev.hft_ofi_microstructure import (
    INSUFFICIENT_QUOTES,
    INVALID_POLICY,
    INVALID_QUOTE_SERIES,
    INVALID_TRADE_SERIES,
    STALE_QUOTES,
    UNANIMOUS_ADVERSE,
    HftOfiGatePolicy,
    HftQuoteBucket5s,
    HftTradeBucket5s,
    _compute_cscv_pbo_metric,
    _net_bps_after_fees_and_slip,
    _next_post_decision_bucket_ms,
    _parse_utc_ms,
    _session_open_utc_ms,
    _trunc_div,
    evaluate_hft_ofi_gate,
    evaluate_overlay_multiplier,
    format_proof_and_metrics,
    run_standalone_hft_study,
)

BASE_MS = _parse_utc_ms("2026-11-24T14:51:00.000Z")


def _q(
    sym: str,
    sec_off: int,
    bid_m: int,
    ask_m: int,
    bsz: int,
    asz: int,
    ofi: int,
) -> HftQuoteBucket5s:
    return HftQuoteBucket5s(
        symbol=sym,
        bucket_start_ms=BASE_MS + sec_off * 1_000,
        last_bid_micros=bid_m,
        last_ask_micros=ask_m,
        last_bid_size=bsz,
        last_ask_size=asz,
        med_spread_bps=2.0,
        cks_ofi_shares=ofi,
    )


def _t(sym: str, sec_off: int, vol: int, up: int, dn: int) -> HftTradeBucket5s:
    return HftTradeBucket5s(
        symbol=sym,
        bucket_start_ms=BASE_MS + sec_off * 1_000,
        open_micros=100_000_000,
        high_micros=100_050_000,
        low_micros=99_950_000,
        close_micros=100_010_000,
        volume_shares=vol,
        uptick_shares=up,
        downtick_shares=dn,
    )


def test_trunc_div_matches_js_bigint_semantics() -> None:
    assert _trunc_div(-20_800 * 10_000, 1_400) == -148_571
    assert _trunc_div(20_800 * 10_000, 1_400) == 148_571
    assert _trunc_div(-500 * 10_000, 2_200) == -2_272
    assert _trunc_div(-90_000_000_000_000_000, 156_205_000_000) == -576_165
    assert _trunc_div(0, 10) == 0


def test_exact_ts_golden_vector_parity() -> None:
    quotes = [
        _q("NVDA", -10, 155_860_000, 156_260_000, 600, 300, 2_700),
        _q("NVDA", -5, 156_190_000, 156_220_000, 100, 400, -23_500),
    ]
    trades = [
        _t("NVDA", -10, 1_000, 400, 500),
        _t("NVDA", -5, 1_200, 300, 700),
    ]
    d_long = evaluate_hft_ofi_gate("NVDA", 1, BASE_MS + 4_252, quotes, trades)
    assert not d_long.admitted
    assert not d_long.neutral_passthrough
    assert d_long.rejection_reasons == (UNANIMOUS_ADVERSE,)
    assert d_long.aligned_cks_ofi_shares == -20_800
    assert d_long.aligned_depth_skew_shares == -300
    assert d_long.aligned_trade_imbalance_shares == -500
    assert d_long.aligned_microprice_tilt_bps_micros == -576_165
    assert d_long.aligned_ofi_normalized_bps == -148_571
    assert d_long.aligned_trade_aggression_bps == -2_272
    assert d_long.confirming_signal_count == 0
    assert d_long.adverse_signal_count == 3

    d_short = evaluate_hft_ofi_gate("NVDA", -1, BASE_MS + 4_252, quotes, trades)
    assert d_short.admitted
    assert d_short.rejection_reasons == ()
    assert d_short.aligned_cks_ofi_shares == 20_800
    assert d_short.aligned_microprice_tilt_bps_micros == 576_165
    assert d_short.confirming_signal_count == 3
    assert d_short.adverse_signal_count == 0


def test_exact_tie_handling_and_locked_quote() -> None:
    d_eq = evaluate_hft_ofi_gate(
        "MSFT",
        1,
        BASE_MS + 5_000,
        [_q("MSFT", 0, 412_330_000, 412_370_000, 300, 300, -100)],
        [_t("MSFT", 0, 200, 0, 200)],
    )
    assert d_eq.aligned_depth_skew_shares == 0
    assert d_eq.aligned_microprice_tilt_bps_micros == 0
    assert not d_eq.admitted

    d_all_zero = evaluate_hft_ofi_gate(
        "MSFT",
        1,
        BASE_MS + 5_000,
        [_q("MSFT", 0, 412_330_000, 412_330_000, 900, 100, 0)],
        [],
    )
    assert d_all_zero.aligned_depth_skew_shares == 0
    assert d_all_zero.admitted


def test_strict_causality_excludes_in_progress_and_future_buckets() -> None:
    base_q = [
        _q("AAPL", -10, 200_000_000, 200_020_000, 500, 500, -500),
        _q("AAPL", -5, 200_000_000, 200_020_000, 200, 500, -1_000),
    ]
    future_q = [
        *base_q,
        _q("AAPL", 0, 200_000_000, 200_020_000, 9_000, 100, 50_000),
        _q("AAPL", 5, 200_000_000, 200_020_000, 9_000, 100, 50_000),
    ]
    d1 = evaluate_hft_ofi_gate("AAPL", 1, BASE_MS + 4_999, base_q, [])
    d2 = evaluate_hft_ofi_gate("AAPL", 1, BASE_MS + 4_999, future_q, [_t("AAPL", 0, 1_000, 1_000, 0)])
    assert d1 == d2
    assert not d2.admitted

    d3 = evaluate_hft_ofi_gate("AAPL", 1, BASE_MS + 5_000, future_q, [_t("AAPL", 0, 1_000, 1_000, 0)])
    assert d3.admitted
    assert d3.aligned_cks_ofi_shares == 49_000


def test_missing_stale_and_invalid_series_policies() -> None:
    neutral = HftOfiGatePolicy(missing_data_behavior="neutral_passthrough")
    assert evaluate_hft_ofi_gate("INTC", 1, BASE_MS + 4_000, [], []).rejection_reasons == (INSUFFICIENT_QUOTES,)
    miss_n = evaluate_hft_ofi_gate("INTC", 1, BASE_MS + 4_000, [], [], neutral)
    assert miss_n.admitted and miss_n.neutral_passthrough

    stale_n = evaluate_hft_ofi_gate(
        "INTC", 1, BASE_MS + 5_000, [_q("INTC", -20, 25_000_000, 25_010_000, 100, 100, 0)], [], neutral
    )
    assert stale_n.admitted and stale_n.neutral_passthrough and stale_n.rejection_reasons == (STALE_QUOTES,)

    unsorted = evaluate_hft_ofi_gate(
        "INTC",
        1,
        BASE_MS + 10_000,
        [_q("INTC", 0, 25_000_000, 25_010_000, 100, 100, 0), _q("INTC", -5, 25_000_000, 25_010_000, 100, 100, 0)],
        [],
        neutral,
    )
    assert not unsorted.admitted and not unsorted.neutral_passthrough
    assert unsorted.rejection_reasons == (INVALID_QUOTE_SERIES,)

    wrong_sym = evaluate_hft_ofi_gate(
        "INTC",
        1,
        BASE_MS + 5_000,
        [_q("INTC", 0, 25_000_000, 25_010_000, 100, 100, 0)],
        [_t("NVDA", 0, 100, 50, 50)],
        neutral,
    )
    assert not wrong_sym.admitted and wrong_sym.rejection_reasons == (INVALID_TRADE_SERIES,)

    bad_pol = evaluate_hft_ofi_gate("INTC", 1, BASE_MS + 5_000, [], [], HftOfiGatePolicy(bucket_duration_ms=0))
    assert not bad_pol.admitted and bad_pol.rejection_reasons == (INVALID_POLICY,)

    # Individually negative quote sizes must fail closed even when sum > 0 (parity with TS UnsignedMicrosSchema).
    neg_sz = evaluate_hft_ofi_gate(
        "INTC", 1, BASE_MS + 5_000, [_q("INTC", 0, 25_000_000, 25_010_000, 200, -100, 0)], [], neutral
    )
    assert not neg_sz.admitted and not neg_sz.neutral_passthrough
    assert neg_sz.rejection_reasons == (INVALID_QUOTE_SERIES,)


def test_dst_session_open_and_fee_participation_helper() -> None:
    # EST (winter) -> 09:30 ET = 14:30 UTC; EDT (summer) -> 09:30 ET = 13:30 UTC
    assert _session_open_utc_ms("2026-11-24") == _parse_utc_ms("2026-11-24T14:30:00.000Z")
    assert _session_open_utc_ms("2026-07-15") == _parse_utc_ms("2026-07-15T13:30:00.000Z")
    # Q4 2026 participation cap blocks zero-volume buckets
    assert _net_bps_after_fees_and_slip(5.0, 100.0, 100.05, 1, "2026-11-24", 0.0, 1.0) is None
    net = _net_bps_after_fees_and_slip(10.0, 100.0, 100.10, 1, "2026-11-24", 5_000.0, 1.0)
    assert net is not None and 7.5 < net < 8.0


def test_standalone_synthetic_smoke_and_metrics_schema(tmp_path: Path) -> None:
    q_path = tmp_path / "hft_5s_quotes_ofi_20261111_20261218.tsv.gz"
    t_path = tmp_path / "hft_5s_trades_20261111_20261218.tsv.gz"
    open_ms = _session_open_utc_ms("2026-11-24")
    with (
        gzip.open(q_path, "wt", encoding="utf-8", newline="") as qf,
        gzip.open(t_path, "wt", encoding="utf-8", newline="") as tf,
    ):
        qw = csv.writer(qf, delimiter="\t")
        tw = csv.writer(tf, delimiter="\t")
        qw.writerow(
            [
                "symbol",
                "bucket_5s_utc",
                "quote_count",
                "first_bid",
                "first_ask",
                "last_bid",
                "last_ask",
                "last_bid_sz",
                "last_ask_sz",
                "avg_bid_sz",
                "avg_ask_sz",
                "min_spread_bps",
                "med_spread_bps",
                "p95_spread_bps",
                "cks_ofi_5s",
            ]
        )
        tw.writerow(
            [
                "symbol",
                "bucket_5s_utc",
                "trade_count",
                "open_px",
                "high_px",
                "low_px",
                "close_px",
                "volume",
                "vwap",
                "max_trade_sz",
                "uptick_vol",
                "downtick_vol",
            ]
        )
        for i in range(120):
            sec = i * 5
            hh = 14 + (30 + sec // 60) // 60
            mm = (30 + sec // 60) % 60
            ss = sec % 60
            ts = f"2026-11-24T{hh:02d}:{mm:02d}:{ss:02d}Z"
            ofi = 5000 if i == 80 else (10 if i % 2 == 0 else -10)
            up = 900 if i == 80 else 100
            dn = 0 if i == 80 else 100
            qw.writerow(["QQQ", ts, 5, 500.00, 500.05, 500.00, 500.05, 200, 200, 200, 200, 1.0, 1.0, 1.0, ofi])
            tw.writerow(["QQQ", ts, 5, 500.02, 500.06, 499.98, 500.02, 1000, 500.02, 200, up, dn])
    assert open_ms > 0
    res = run_standalone_hft_study(tmp_path, symbols=frozenset({"QQQ"}), horizons_buckets=(3,))
    assert res["verdict"] == "NO_PROMOTION"
    assert res["sessions"] == 1

    # Verify CSCV mean/sortino helpers
    assert _compute_cscv_pbo_metric({"a": [1.0] * 8, "b": [10.0] * 8}, "mean", groups=8) == 0.0
    assert _compute_cscv_pbo_metric({"a": [1.0] * 8, "b": [10.0] * 8}, "sortino", groups=8) == 0.0

    # Verify proof & metrics schema keys
    stub_win = {
        "sessions": 23,
        "startDate": "2026-11-16",
        "endDate": "2026-12-18",
        "baseline": {"dailyUsd": 192.0, "sharpe": 6.88, "maxDrawdownUsd": 312.4, "winRate": 0.54, "trades": 64},
        "candidate": {"dailyUsd": 363.8, "sharpe": 7.71, "maxDrawdownUsd": 275.1, "winRate": 0.60, "trades": 55},
        "deltaDailyUsd": 171.8,
        "costStress": {
            "2bp": {"baseDailyUsd": 192.0, "candDailyUsd": 363.8, "deltaDailyUsd": 171.8},
            "3bp": {"baseDailyUsd": 165.7, "candDailyUsd": 338.8, "deltaDailyUsd": 173.1},
            "5bp": {"baseDailyUsd": 95.9, "candDailyUsd": 284.6, "deltaDailyUsd": 188.7},
        },
        "regT3x": {
            "baseDailyUsd": 290.1,
            "candDailyUsd": 573.6,
            "candSharpe": 7.48,
            "candMaxDrawdownUsd": 466.7,
            "candPeakBpPct": 64.7,
        },
        "lagSensitivity": {"0s": {"dailyUsd": 363.8}},
        "cscvPbo": {"twoArmSharpe": 0.54, "twoArmMean": 0.0, "twoArmSortino": 0.0, "full14ArmSharpe": 0.34},
        "bootstrap": {"pPositive": 0.995, "ci95LowUsd": 24.0, "ci95HighUsd": 377.0},
        "permPDelta": 0.026,
        "exBestDayCandUsd": 230.0,
        "exBestDayDeltaUsd": 90.0,
        "regimeSplits": {
            "chopBaseDailyUsd": 140.0,
            "chopCandDailyUsd": 287.0,
            "bullBaseDailyUsd": 210.0,
            "bullCandDailyUsd": 391.0,
        },
        "sideSplits": {
            "longBaseDailyUsd": -18.7,
            "longCandDailyUsd": 57.5,
            "shortBaseDailyUsd": 322.8,
            "shortCandDailyUsd": 326.5,
        },
        "loso": {
            "minCandDailyUsd": 163.5,
            "minCandDroppedSymbol": "NVDA",
            "minDeltaDailyUsd": 47.5,
            "allPositiveDeltas": True,
        },
    }
    overlay_stub = {
        "parityExportRecords": 10,
        "quoteOverlap23": stub_win,
        "fullOos34": stub_win,
        "directUndisplacedAudit": {
            "allV54": {"keepN": 314, "keepMeanBps": 3.7, "vetoN": 89, "vetoMeanBps": -15.0, "welchT": 4.11},
            "fracLt5s": {
                "keepN": 104,
                "keepMeanBps": -0.5,
                "vetoN": 36,
                "vetoMeanBps": -18.6,
                "welchT": 2.22,
                "immWelchT": 1.78,
            },
            "fracGe5s": {
                "keepN": 210,
                "keepMeanBps": 5.7,
                "vetoN": 53,
                "vetoMeanBps": -12.5,
                "welchT": 3.42,
                "immWelchT": 3.36,
            },
        },
    }
    proof, metrics = format_proof_and_metrics(
        overlay_stub, res, {"test": "ok"}, branch="codex/test", commit_sha="a" * 40, pr_number=1, pr_merged=False
    )
    assert "W3-HFT-OFI" in proof
    required = {
        "arm",
        "wave",
        "branch",
        "commitSha",
        "prNumber",
        "prMerged",
        "verdict",
        "category",
        "baselineDailyUsd",
        "candidateDailyUsd",
        "deltaDailyUsd",
        "sharpe",
        "maxDrawdownUsd",
        "winRate",
        "minLosoUsd",
        "costStressBps",
        "regimeSplits",
        "reliabilityImpact",
        "keyFindings",
        "nextCompoundingStep",
    }
    assert required.issubset(metrics.keys())
    assert metrics["verdict"] == "INCREMENTAL_WIN"
    json.dumps(metrics)

    # Regression test: invalid/crossed quote decision must fail closed (multiplier 0.0), not pass through.
    crossed_q = [_q("NVDA", -5, 100_020_000, 100_010_000, 100, 100, 0)]
    crossed_dec = evaluate_hft_ofi_gate("NVDA", 1, BASE_MS + 4_252, crossed_q, [])
    assert not crossed_dec.admitted
    assert not crossed_dec.neutral_passthrough
    assert crossed_dec.aligned_cks_ofi_shares is None
    assert evaluate_overlay_multiplier(1.0, 1, crossed_dec, "ALL3_ANYNEG") == 0.0
    assert evaluate_overlay_multiplier(1.0, 1, crossed_dec, "LONG_ALL3") == 0.0
    # Explicit neutral passthrough still bypasses the overlay.
    neutral_dec = evaluate_hft_ofi_gate(
        "NVDA", 1, BASE_MS + 4_252, [], [], HftOfiGatePolicy(missing_data_behavior="neutral_passthrough")
    )
    assert neutral_dec.neutral_passthrough
    assert evaluate_overlay_multiplier(1.0, 1, neutral_dec, "ALL3_ANYNEG") == 1.0

    # Regression test: immediate post-decision bucket must be strictly AFTER eval_ms.
    eval_mid = _parse_utc_ms("2026-11-24T14:51:04.252Z")
    assert _next_post_decision_bucket_ms(eval_mid, 5_000) == _parse_utc_ms("2026-11-24T14:51:05.000Z")
    eval_exact = _parse_utc_ms("2026-11-24T14:51:05.000Z")
    assert _next_post_decision_bucket_ms(eval_exact, 5_000) == _parse_utc_ms("2026-11-24T14:51:10.000Z")

    # Regression test: negative delta / failed LOSO must derive NO_PROMOTION, never hardcoded success claims.
    failing_win = {
        **stub_win,
        "deltaDailyUsd": -25.0,
        "loso": {**stub_win["loso"], "allPositiveDeltas": False, "count": 17},
    }
    failing_proof, failing_metrics = format_proof_and_metrics(
        {**overlay_stub, "quoteOverlap23": failing_win, "fullOos34": failing_win},
        res,
        {"test": "ok"},
        branch="codex/test",
        commit_sha="b" * 40,
        pr_number=2,
        pr_merged=False,
    )
    assert failing_metrics["verdict"] == "NO_PROMOTION"
    assert "Verdict: NO_PROMOTION" in failing_proof
    assert "17/17 LOSO deltas strictly positive" not in json.dumps(failing_metrics["keyFindings"])
    assert "MIXED/FAILED" in json.dumps(failing_metrics["keyFindings"])


def test_hft_calendar_helpers_reject_holidays_and_partial_close_maps() -> None:
    d_half = "2026-12-24"
    d_full = "2026-12-23"
    d_holiday = "2026-12-25"
    assert resolve_session_close_minutes([d_full, d_half]) == {d_full: 390, d_half: 210}
    with pytest.raises(ValueError, match="not a scheduled XNYS trading session"):
        resolve_session_close_minutes([d_full, d_holiday])
    with pytest.raises(ValueError, match="missing explicit close minute"):
        validate_session_close_minutes([d_full, d_half], {d_full: 390})
    with pytest.raises(ValueError, match="must be in \\(5, 210\\]"):
        validate_session_close_minutes([d_half], {d_half: 390})
