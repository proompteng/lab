"""Pure-synthetic unit tests for W4-REGT-STRESS tail-risk and Reg-T scaling certification."""

from __future__ import annotations

import csv
import gzip
import json
import math
from pathlib import Path

import pytest

from bayn_research.jev.compound_stack_w2 import CompoundReplayConfig
from bayn_research.jev.hft_ofi_microstructure import _parse_utc_ms, load_hft_5s_morning_panels
from bayn_research.jev.jev_metalabel_calibration import JevProposalRecord, MetaLabelDecision, MinuteBar, SimulatedTrade
from bayn_research.jev.regt_scaling_stress import (
    DEFAULT_ACCOUNT1_EQUITY_USD,
    REQUIRED_METRICS_KEYS,
    build_regt_arm_specs,
    compute_10day_bootstrap_drawdown,
    compute_causal_intraday_realized_vol,
    compute_fractional_kelly_risk_bps,
    compute_intraday_book_peaks,
    compute_margin_metrics,
    compute_risk_ratios,
    compute_vol_target_scalar,
    format_proof_and_metrics,
    load_targeted_hft_5s_panels,
    make_dynamic_multiplier,
    measure_empirical_gap_distribution,
    select_certified_v7_envelope,
)


def _bar(o: float, c: float, h: float | None = None, lo: float | None = None, v: float = 1_000.0) -> MinuteBar:
    hi = max(o, c) if h is None else h
    lw = min(o, c) if lo is None else lo
    return MinuteBar(open=o, high=hi, low=lw, close=c, volume=v, vwap=(o + c) / 2.0)


def _trade(
    sym: str,
    date: str,
    entry_m: int,
    exit_m: int,
    direction: int,
    notional: float,
    risk: float,
    net_pnl: float,
    *,
    is_stop: bool = False,
) -> SimulatedTrade:
    return SimulatedTrade(
        session_date=date,
        decision_minute=float(entry_m - 1),
        entry_minute=entry_m,
        exit_minute=exit_m,
        symbol=sym,
        direction=direction,
        cluster="SEMICONDUCTORS",
        setup="ORB",
        shares=100,
        fill_price_usd=notional / 100.0,
        exit_price_usd=(notional + direction * net_pnl) / 100.0,
        notional_usd=notional,
        risk_usd=risk,
        gross_pnl_usd=net_pnl,
        fees_usd=0.0,
        net_pnl_usd=net_pnl,
        multiplier=1.0,
        exit_reason="STOP" if is_stop else "TARGET",
        is_stop=is_stop,
        interior_missing_bars=0,
    )


def test_targeted_5s_loader_matches_full_morning_loader(tmp_path: Path) -> None:
    q_path = tmp_path / "hft_5s_quotes_ofi_20261111_20261218.tsv.gz"
    t_path = tmp_path / "hft_5s_trades_20261111_20261218.tsv.gz"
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
        for i in range(10):
            ts = f"2026-11-24T14:40:{i * 5:02d}Z"
            qw.writerow(["NVDA", ts, 3, 150.00, 150.05, 150.01, 150.06, 200, 300, 200, 300, 1.0, 2.0, 3.0, i * 100])
            tw.writerow(["NVDA", ts, 3, 150.02, 150.06, 150.00, 150.03, 500, 150.02, 200, 300, 100])
        # Extra symbol/time outside requested window.
        qw.writerow(
            ["AAPL", "2026-11-24T15:00:00Z", 1, 200.0, 200.05, 200.0, 200.05, 100, 100, 100, 100, 1.0, 1.0, 1.0, 0]
        )
        tw.writerow(["AAPL", "2026-11-24T15:00:00Z", 1, 200.0, 200.0, 200.0, 200.0, 100, 200.0, 100, 50, 50])

    full_q, full_t, full_dates = load_hft_5s_morning_panels(tmp_path)
    eval_ms = _parse_utc_ms("2026-11-24T14:40:30.000Z")
    tgt_q, tgt_t, tgt_dates = load_targeted_hft_5s_panels(tmp_path, {("NVDA", "2026-11-24"): [eval_ms]})

    assert tgt_dates == full_dates
    assert ("AAPL", "2026-11-24") not in tgt_q
    for ms, qb in tgt_q[("NVDA", "2026-11-24")].items():
        assert qb == full_q[("NVDA", "2026-11-24")][ms]
    for ms, tb in tgt_t[("NVDA", "2026-11-24")].items():
        assert tb == full_t[("NVDA", "2026-11-24")][ms]
    assert _parse_utc_ms("2026-11-24T14:40:25Z") in tgt_q[("NVDA", "2026-11-24")]
    assert _parse_utc_ms("2026-11-24T14:40:35Z") not in tgt_q[("NVDA", "2026-11-24")]


def test_causal_intraday_realized_vol_zero_lookahead_and_clamping() -> None:
    base_bars = {
        m: _bar(100.0 + (0.1 if m % 2 == 0 else -0.1), 100.0 + (-0.1 if m % 2 == 0 else 0.1)) for m in range(15)
    }
    shocked_bars = {**base_bars, 10: _bar(100.0, 150.0), 11: _bar(150.0, 50.0)}

    rv_base = compute_causal_intraday_realized_vol({("QQQ", "2026-11-24"): base_bars}, "2026-11-24", 10.5)
    rv_shocked = compute_causal_intraday_realized_vol({("QQQ", "2026-11-24"): shocked_bars}, "2026-11-24", 10.5)
    assert rv_base is not None and rv_base > 0.0
    assert rv_base == rv_shocked

    # Fallback QQQ -> IWM.
    rv_fb = compute_causal_intraday_realized_vol({("IWM", "2026-11-24"): base_bars}, "2026-11-24", 10.5)
    assert rv_fb == rv_base

    # Warmup (<5 bars) returns None -> neutral scalar 1.0.
    assert compute_causal_intraday_realized_vol({("QQQ", "2026-11-24"): base_bars}, "2026-11-24", 3.2) is None
    assert compute_vol_target_scalar(None) == 1.0
    assert compute_vol_target_scalar(0.01) == 1.25
    assert compute_vol_target_scalar(2.00) == 0.50
    assert compute_vol_target_scalar(0.25) == pytest.approx(1.0)


def test_fractional_kelly_exact_formula_and_monotonicity() -> None:
    assert compute_fractional_kelly_risk_bps(0.40, 1.0, 0.05, kelly_fraction=0.25) == 0.0
    k_eighth = compute_fractional_kelly_risk_bps(0.60, 1.5, 0.05, kelly_fraction=0.125)
    k_quarter = compute_fractional_kelly_risk_bps(0.60, 1.5, 0.05, kelly_fraction=0.25)
    k_full = compute_fractional_kelly_risk_bps(0.60, 1.5, 0.05, kelly_fraction=1.0)
    b_net = 1.45
    l_net = 1.05
    expected_full = ((0.60 * b_net - 0.40 * l_net) / (b_net * l_net)) * 10_000.0
    assert k_full == pytest.approx(expected_full)
    assert 0.0 < k_eighth < k_quarter < k_full

    # Regression test (Codex P2): vol_kelly must apply Kelly cap AFTER vol scaling so scalar>1 never breaches cap.
    class _StubModel:
        def score_multiplier(self, _p: object) -> MetaLabelDecision:
            return MetaLabelDecision(probability=0.60, effective_rr=1.5, cost_r=0.05, ev_r=0.35, multiplier=1.5)

    class _StubProp:
        decision_minute = 10.5

    low_vol_bars = {m: _bar(100.0, 100.001) for m in range(15)}
    dyn = make_dynamic_multiplier(
        lambda _d, _p: 1.5,
        {"2026-11-24": _StubModel()},  # type: ignore[dict-item]
        {("QQQ", "2026-11-24"): low_vol_bars},
        "vol_kelly",
        kelly_fraction=0.05,
        base_risk_bps_for_kelly=166.67,
    )
    k_05_bps = compute_fractional_kelly_risk_bps(0.60, 1.5, 0.05, kelly_fraction=0.05)
    assert dyn("2026-11-24", _StubProp()) == pytest.approx(k_05_bps / 166.67)  # type: ignore[arg-type]


def test_intraday_book_peaks_exact_minute_accounting() -> None:
    eq = 100_000.0
    trades = [
        _trade("NVDA", "2026-11-24", 10, 30, 1, 60_000.0, 500.0, 100.0),
        _trade("MSFT", "2026-11-24", 20, 40, -1, 80_000.0, 700.0, -200.0, is_stop=True),
    ]
    peaks = compute_intraday_book_peaks(
        trades, ["2026-11-24"], eq, short_collateral_ratio=1.5, buying_power_multiplier=4.0
    )
    assert peaks.peak_gross_usd == pytest.approx(140_000.0)
    assert peaks.peak_net_usd == pytest.approx(80_000.0)
    assert peaks.peak_short_collateral_usd == pytest.approx(120_000.0)
    assert peaks.peak_bp_used_usd == pytest.approx(180_000.0)
    assert peaks.peak_bp_utilization_pct == pytest.approx(45.0)
    assert peaks.peak_single_symbol_usd == pytest.approx(80_000.0)
    assert peaks.peak_open_risk_usd == pytest.approx(1_200.0)
    assert peaks.peak_concurrent_positions == 2


def test_tail_shock_battery_4slot_finra_margin_and_pdt() -> None:
    eq = DEFAULT_ACCOUNT1_EQUITY_USD
    # Check exact uniform adverse move to FINRA reg margin call formula AND post-shock short revaluation.
    m = compute_margin_metrics(eq, 0.0, 200_000.0, 5_000.0, buying_power_multiplier=4.0)
    expected_x = (eq - 0.30 * 200_000.0) / (1.30 * 200_000.0) * 100.0
    assert m["adverseMoveToRegCallPct"] == pytest.approx(round(expected_x, 2), abs=0.01)
    assert m["regMaintExcessPreUsd"] == pytest.approx(round(eq - 60_000.0, 2))
    assert m["postShockShortUsd"] == pytest.approx(205_000.0)
    assert m["regMaintExcessPostUsd"] == pytest.approx(round(eq - 5_000.0 - 0.30 * 205_000.0, 2))
    assert m["consecutive4SlotShocksToPdtFloor"] == math.floor((eq - 25_000.0) / 5_000.0)

    # Regression test (Codex P2): adverse shock on held short book must revalue short liability upward.
    m_call = compute_margin_metrics(100_000.0, 0.0, 260_000.0, 8_000.0, buying_power_multiplier=4.0)
    assert m_call["postShockShortUsd"] == pytest.approx(268_000.0)
    assert m_call["houseMaintExcessPostUsd"] == pytest.approx(-1_800.0)

    # Naive 3.0x_raw (666.67bp open risk) MUST fail <5% 4-slot shock and all-short DTBP;
    # decoupled 2.5x_capped (375bp open risk) MUST pass both.
    specs = {s.name: s for s in build_regt_arm_specs()}
    raw3 = specs["REGT_3.0X_RAW"]
    cap25 = specs["V7_2.5X_CAPPED"]
    loss_raw3 = eq * (raw3.max_open_risk_bps / 10_000.0 + raw3.max_gross_weight * 20.0 / 10_000.0)
    loss_cap25 = eq * (cap25.max_open_risk_bps / 10_000.0 + cap25.max_gross_weight * 20.0 / 10_000.0)
    assert loss_raw3 / eq * 100.0 > 5.0
    assert loss_cap25 / eq * 100.0 < 5.0
    assert 1.5 * raw3.max_gross_weight > 4.0
    assert 1.5 * cap25.max_gross_weight <= 4.0


def test_10day_block_bootstrap_cvar99_determinism_and_ordering() -> None:
    vals = [100.0, -50.0, 200.0, -150.0, 300.0, -80.0, 120.0, -200.0, 250.0, -30.0]
    a = compute_10day_bootstrap_drawdown(vals, 100_000.0, block_len=3, n_draws=2_000, seed=7)
    b = compute_10day_bootstrap_drawdown(vals, 100_000.0, block_len=3, n_draws=2_000, seed=7)
    assert a == b
    assert a["var95Usd"] <= a["var99Usd"] <= a["cvar99Usd"]

    worse = compute_10day_bootstrap_drawdown([v - 300.0 for v in vals], 100_000.0, block_len=3, n_draws=2_000, seed=7)
    assert worse["cvar99Usd"] > a["cvar99Usd"]

    ratios = compute_risk_ratios([100.0, 200.0, 300.0], 0.0, 100_000.0)
    assert ratios["sortino"] is None and ratios["calmar"] is None


def _stub_arm(
    name: str,
    daily_2bp: float,
    *,
    sharpe: float = 7.0,
    pass_4slot: bool = True,
    dtbp_ok: bool = True,
    cvar_pct: float = 1.0,
) -> dict:
    cost_row = lambda d: {  # noqa: E731
        "dailyUsd": d,
        "totalUsd": d * 34.0,
        "maxDrawdownUsd": 500.0,
        "winRate": 0.6,
        "trades": 65,
        "complete": True,
        "sharpe": sharpe,
        "sortino": 15.0,
        "calmar": 100.0,
        "maxDrawdownPct": 0.54,
        "worstDayUsd": -400.0,
        "worstDayPct": -0.43,
    }
    margin_block = {
        "longUsd": 50_000.0,
        "shortUsd": 100_000.0,
        "bpUsedUsd": 200_000.0,
        "bpUtilizationPct": 93.75 if dtbp_ok else 112.5,
        "preShockEquityUsd": DEFAULT_ACCOUNT1_EQUITY_USD,
        "postShockEquityUsd": DEFAULT_ACCOUNT1_EQUITY_USD - 4_000.0,
        "regMaintExcessPreUsd": 50_000.0,
        "regMaintExcessPostUsd": 46_000.0,
        "houseMaintExcessPreUsd": 40_000.0,
        "houseMaintExcessPostUsd": 36_000.0,
        "severeShortExcessPostUsd": 20_000.0,
        "adverseMoveToRegCallPct": 25.0,
        "adverseMoveToHouseCallPct": 20.0,
        "pdtCushionPostShockUsd": 63_000.0,
        "pdtCushionPctRemaining": 94.0,
        "consecutive4SlotShocksToPdtFloor": 17,
    }
    return {
        "name": name,
        "description": name,
        "config": {
            "maxGrossWeight": 2.5,
            "maxNetWeight": 1.667,
            "maxPositionWeight": 1.5,
            "riskBudgetBps": 166.67,
            "maxOpenRiskBps": 375.0,
            "hardHaltDrawdownBps": 400.0,
            "buyingPowerMultiplier": 4.0,
            "dynamicMode": "static",
            "kellyFraction": None,
        },
        "costStress": {
            "2bp": cost_row(daily_2bp),
            "3bp": cost_row(daily_2bp * 0.9),
            "5bp": cost_row(daily_2bp * 0.7),
            "10bp": cost_row(daily_2bp * 0.4),
        },
        "bookPeaks": {
            "peakGrossUsd": 150_000.0,
            "peakGrossWeight": 1.61,
            "peakNetUsd": 150_000.0,
            "peakNetWeight": 1.61,
            "peakLongUsd": 50_000.0,
            "peakShortUsd": 150_000.0,
            "peakShortCollateralUsd": 225_000.0,
            "peakBpUsedUsd": 225_000.0,
            "peakBpUtilizationPct": 60.5,
            "peakSingleSymbolUsd": 90_000.0,
            "peakOpenRiskUsd": 1_500.0,
            "peakConcurrentPositions": 3,
        },
        "executionStats": {"timedExits": 40, "stopExits": 25, "fixedCollarBreaches": 0, "adaptiveCollarBreaches": 0},
        "regimeSplits": {"chopDailyUsd": 200.0, "bullDailyUsd": 400.0},
        "sideSplits": {"longOnlyDailyUsd": 50.0, "shortOnlyDailyUsd": 350.0},
        "loso": {
            "symbolsTested": 14,
            "allComplete": True,
            "incompleteSymbols": [],
            "minDailyUsd": 150.0,
            "minDroppedSymbol": "NVDA",
            "allPositive": True,
        },
        "tailShocks": {
            "gapShocks3x": {
                "replay3xStopGap": {"maxDrawdownPct": 0.7},
                "tapeP999_3xGap": {"maxDrawdownPct": 8.55, "worstDayPct": -2.61},
                "tapeP999_3xPeakBookLossPct": 2.1,
                "tapeP999_3xEnvelopeGrossLossPct": 3.3,
                "tapeMax_3xFlashBps": 562.0,
                "tapeMax_3xSingleNameLossUsd": 5_000.0,
                "tapeMax_3xSingleNameLossPct": 5.4,
            },
            "simultaneous4Slot": {
                "envelopeOpenRiskUsd": 3_484.0,
                "envelopeMaxGrossUsd": 232_264.0,
                "envelopeCollar20bpUsd": 464.5,
                "envelopeTotalLoss20bpUsd": 3_948.5 if pass_4slot else 6_751.0,
                "envelopeTotalLoss20bpPct": 4.25 if pass_4slot else 7.27,
                "envelopeTotalLoss35bpUsd": 4_296.9,
                "envelopeTotalLoss35bpPct": 4.62,
                "envelopeTotalLoss40bpUsd": 4_413.0,
                "envelopeTotalLoss40bpPct": 4.75,
                "observedPeak4Slot20bpUsd": 1_800.0,
                "observedPeak4Slot20bpPct": 1.94,
                "passesUnder5Pct": pass_4slot,
            },
            "costStress10bp": cost_row(daily_2bp * 0.4),
            "bootstrap10dCvar99": {
                "block2bp": {"cvar99Usd": 900.0, "cvar99PctEquity": cvar_pct},
                "iid2bp": {"cvar99Usd": 800.0, "cvar99PctEquity": cvar_pct},
                "block5bp": {"cvar99Usd": 1_100.0, "cvar99PctEquity": cvar_pct},
                "block10bp": {"cvar99Usd": 1_500.0, "cvar99PctEquity": cvar_pct},
                "blockTapeP999_3xShocked": {"cvar99Usd": 2_500.0, "cvar99PctEquity": 2.7},
            },
            "finraMargin": {
                "observedPeakBook": {**margin_block, "bpUtilizationPct": 60.5},
                "envelopeAllShortBook": margin_block,
                "envelopeAllShortDtbpFeasible": dtbp_ok,
            },
        },
    }


def test_certification_gate_selection_and_metrics_schema() -> None:
    specs = build_regt_arm_specs()
    # Passing scenario: V7_2.5X_CAPPED passes all 11 gates, raw arms fail 4-slot.
    arms = {
        s.name: _stub_arm(
            s.name,
            308.0 if s.name == "REGT_1.8X_V6" else (477.0 if s.name == "V7_2.5X_CAPPED" else 385.0),
            sharpe=7.66 if s.name == "V7_2.5X_VOL_TARGET" else 7.14,
            pass_4slot=s.name not in ("REGT_2.5X_RAW", "REGT_3.0X_RAW", "REGT_3.5X_RAW"),
            dtbp_ok=s.max_gross_weight <= 2.667,
        )
        for s in specs
    }
    cert = select_certified_v7_envelope(arms, arms, specs, DEFAULT_ACCOUNT1_EQUITY_USD)
    assert cert["verdict"] == "PROMOTE_READY"
    assert cert["recommendedArm"] == "V7_2.5X_CAPPED"
    assert cert["bestRiskAdjustedCertifiedArm"] == "V7_2.5X_VOL_TARGET"
    assert cert["recommendedV7Envelope"]["schemaVersion"] == "bayn.execution-risk-policy.v7"

    study = {
        "equityUsd": DEFAULT_ACCOUNT1_EQUITY_USD,
        "buyingPowerUsd": DEFAULT_ACCOUNT1_EQUITY_USD * 4.0,
        "buyingPowerMultiplier": 4.0,
        "oos34": {"sessions": 34, "startDate": "2026-11-02", "endDate": "2026-12-18", "arms": arms},
        "hft23": {"sessions": 23, "startDate": "2026-11-16", "endDate": "2026-12-18", "arms": arms},
        "activeSymbols": ["NVDA"],
        "inactiveSymbols": ["AMD"],
        "empiricalGapDistribution": {
            "replayStopsCount": 147,
            "replayStopGapMaxBps": 1.65,
            "replayStopGapP99Bps": 0.84,
            "replayStopGapWorstEvent": None,
            "live1mBarGapsCount": 388029,
            "live1mBarGapP95Bps": 10.6,
            "live1mBarGapP99Bps": 21.2,
            "live1mBarGapP999Bps": 44.0,
            "live1mBarGapMaxBps": 187.6,
            "live1mBarGapWorstEvent": None,
        },
        "certification": cert,
    }
    proof, metrics = format_proof_and_metrics(
        study, {"compoundManifestSha256": "abc"}, branch="codex/test", commit_sha="a" * 40, pr_number=1, pr_merged=False
    )
    assert "W4-REGT-STRESS" in proof
    assert REQUIRED_METRICS_KEYS.issubset(metrics.keys())
    assert metrics["verdict"] == "PROMOTE_READY"
    json.dumps(metrics)

    # Failing scenario: all scaled arms breach 4-slot <5% -> honest NO_PROMOTION (hold at v6).
    fail_arms = {
        s.name: _stub_arm(s.name, 308.0 if s.name == "REGT_1.8X_V6" else 477.0, pass_4slot=False) for s in specs
    }
    fail_cert = select_certified_v7_envelope(fail_arms, fail_arms, specs, DEFAULT_ACCOUNT1_EQUITY_USD)
    assert fail_cert["verdict"] == "NO_PROMOTION"
    assert fail_cert["holdAtV6"] is True
    assert fail_cert["recommendedArm"] == "REGT_1.8X_V6"
    assert fail_cert["recommendedV7Envelope"] is None

    # Exceeding 5.0% on envelope 3x p99.9 gross gap OR worst-day 3x p99.9 gap must fail tapeP999_3xShockUnder5Pct.
    env_gap_fail = {k: {**v} for k, v in arms.items()}
    bad_env = _stub_arm("V7_2.5X_CAPPED", 477.0)
    bad_env["tailShocks"]["gapShocks3x"]["tapeP999_3xEnvelopeGrossLossPct"] = 5.1
    env_gap_fail["V7_2.5X_CAPPED"] = bad_env
    env_cert = select_certified_v7_envelope(env_gap_fail, env_gap_fail, specs, DEFAULT_ACCOUNT1_EQUITY_USD)
    assert not env_cert["gatesByArm"]["V7_2.5X_CAPPED"]["tapeP999_3xShockUnder5Pct"]

    wst_gap_fail = {k: {**v} for k, v in arms.items()}
    bad_wst = _stub_arm("V7_2.5X_CAPPED", 477.0)
    bad_wst["tailShocks"]["gapShocks3x"]["tapeP999_3xGap"]["worstDayPct"] = -5.2
    wst_gap_fail["V7_2.5X_CAPPED"] = bad_wst
    wst_cert = select_certified_v7_envelope(wst_gap_fail, wst_gap_fail, specs, DEFAULT_ACCOUNT1_EQUITY_USD)
    assert not wst_cert["gatesByArm"]["V7_2.5X_CAPPED"]["tapeP999_3xShockUnder5Pct"]

    # Regression test (Codex P2): incomplete LOSO replay must fail loso14Positive and block promotion.
    loso_inc_fail = {k: {**v} for k, v in arms.items()}
    bad_loso = _stub_arm("V7_2.5X_CAPPED", 477.0)
    bad_loso["loso"]["allComplete"] = False
    bad_loso["loso"]["incompleteSymbols"] = ["NVDA"]
    loso_inc_fail["V7_2.5X_CAPPED"] = bad_loso
    loso_cert = select_certified_v7_envelope(loso_inc_fail, loso_inc_fail, specs, DEFAULT_ACCOUNT1_EQUITY_USD)
    assert not loso_cert["gatesByArm"]["V7_2.5X_CAPPED"]["loso14Positive"]
    assert CompoundReplayConfig().starting_equity_usd > 0.0


def test_measure_empirical_gap_distribution_enforces_calendar_and_half_day() -> None:
    d_half = "2026-12-24"
    d_full = "2026-12-23"
    d_holiday = "2026-12-25"
    prop = JevProposalRecord(
        proposal_id="gp1",
        session_date=d_half,
        decision_minute=10.5,
        entry_minute=11,
        symbol="NVDA",
        cluster="SEMICONDUCTORS",
        direction=1,
        setup="SUPPORT_RECOVERY",
        model_version="jev-1.14.0",
        entry_proxy_usd=100.0,
        stop_price_usd=95.0,
        target_price_usd=110.0,
        stop_bps=500.0,
        target_bps=1000.0,
        raw_rr=2.0,
        spread_bps=2.0,
        setup_noul=0.8,
        stop_noul=0.8,
        target_obstructed_noul=None,
        p_min2=0.8,
        prior_bar_volume=100_000.0,
        dir_gap_bps=0.0,
        qqq_align_bps=0.0,
        pm_align_bps=0.0,
        pm_range_bps=0.0,
        pm_volume=0.0,
        pm_break=1,
        passes_v53_structural=True,
        joint_confirm_sum=1.6,
        stop_above_half=True,
        modeled_rr=2.0,
    )
    bars = {m: _bar(100.0, 100.0, 100.05, 99.95, 100_000.0) for m in range(390)}
    # A post-close crash at minute 220 on Dec 24 must NOT register as a replay stop-gap.
    bars[220] = _bar(80.0, 80.0, 79.0, 81.0, 100_000.0)
    cfg = CompoundReplayConfig(exit_mode="unchoked_session", max_holding_minutes=385, slippage_bps_per_side=0.0)

    gap_ok = measure_empirical_gap_distribution(
        {d_half: [prop]}, {("NVDA", d_half): bars}, [d_half], cfg, {}, {d_half: 210}
    )
    assert gap_ok["replayStopsCount"] == 0

    for bad_map in ({}, {d_full: 390}, {d_half: 390}):
        with pytest.raises(ValueError):
            measure_empirical_gap_distribution({d_half: [prop]}, {("NVDA", d_half): bars}, [d_half], cfg, {}, bad_map)
    with pytest.raises(ValueError, match="not a scheduled XNYS trading session"):
        measure_empirical_gap_distribution({d_holiday: []}, {}, [d_holiday], cfg, {}, {d_holiday: 390})
    with pytest.raises(ValueError, match="inside bucket '2026-12-23'"):
        measure_empirical_gap_distribution({d_full: [prop]}, {("NVDA", d_full): bars}, [d_full], cfg, {}, {d_full: 390})
