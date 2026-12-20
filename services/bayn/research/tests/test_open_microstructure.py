"""Deterministic unit and regression tests for v50-sized opening-microstructure replay & study."""

from __future__ import annotations

import hashlib
import json
from datetime import UTC, datetime
from pathlib import Path

import exchange_calendars as xcals
import numpy as np
import pytest

import bayn_research.intraday.open_microstructure_study as study_mod
from bayn_research.harness._storage import canonical
from bayn_research.intraday.open_microstructure import (
    HARNESS_RT_BPS,
    MAX_HOLD_MINUTES,
    MAX_SLOT_WEIGHT,
    NAV_USD,
    OPEN_1M_SHA256,
    UNCONSTRAINED_DIAGNOSTIC_ARMS,
    V50_ELIGIBLE_ARMS,
    V50_RISK_BUDGET_BPS,
    ArmSpec,
    DevPanel,
    compute_opportunity_ceiling,
    evaluate_family_with_harness,
    load_dev_panel,
    load_synthetic_panel_for_test,
    replay_arm,
    run_arm_adversarial_stresses,
    validate_selection_eligible_arm,
    verify_strict_causality,
)
from bayn_research.intraday.open_microstructure_study import _select_discovery_winner, run_study


def _write_npz(
    path: Path,
    dates: list[str],
    symbols: list[str],
    max_bars: np.ndarray,
    open_px: np.ndarray,
    prices: np.ndarray,
    volume: np.ndarray,
    *,
    include_prev_close: bool = True,
) -> str:
    rel = (prices / open_px[:, :, None, None] - 1.0).astype(np.float16)
    log_vol = np.log1p(np.maximum(volume, 0.0)).astype(np.float16)
    payload: dict[str, np.ndarray] = {
        "dates": np.asarray(dates, dtype="U10"),
        "symbols": np.asarray(symbols, dtype=f"U{max(len(s) for s in symbols)}"),
        "max_bars": max_bars.astype(np.int16),
        "open_px": open_px.astype(np.float32),
        "rel_ohlcvw": rel,
        "log1p_vol": log_vol,
    }
    if include_prev_close:
        payload["prev_close"] = open_px.astype(np.float32)
    np.savez(path, **payload)
    return hashlib.sha256(path.read_bytes()).hexdigest()


def _make_panel(
    dates: tuple[str, ...],
    symbols: tuple[str, ...],
    num_bars: int,
    bar_minutes: int,
    base_price: float = 100.0,
) -> DevPanel:
    t, n = len(dates), len(symbols)
    open_px = np.full((t, n), base_price, dtype=np.float64)
    ohlcvw = np.full((t, n, num_bars, 5), base_price, dtype=np.float64)
    volume = np.full((t, n, num_bars), 20_000.0, dtype=np.float64)
    max_bars = np.full(t, num_bars, dtype=np.int64)
    eligible = np.ones((t, n), dtype=bool)
    return DevPanel(
        dates=dates,
        symbols=symbols,
        max_bars=max_bars,
        open_px=open_px,
        prev_close=open_px.copy(),
        ohlcvw=ohlcvw,
        volume=volume,
        eligible_mask=eligible,
        bar_minutes=bar_minutes,
        sha256="0" * 64,
        meta_masked_sessions=0,
    )


def _synthetic_year_files(tmp_path: Path) -> tuple[str, str, dict[str, str]]:
    sessions = list(xcals.get_calendar("XNYS").sessions_in_range("2021-01-04", "2021-12-31").strftime("%Y-%m-%d"))
    t = len(sessions)
    syms = ["NVDA", "TSLA", "META", "QQQ", "SPY"]
    open_px = np.full((t, 5), 100.0, dtype=np.float32)
    px_1m = np.full((t, 5, 120, 5), 100.0, dtype=np.float64)
    vol_1m = np.full((t, 5, 120), 20_000.0, dtype=np.float64)
    px_5m = np.full((t, 5, 78, 5), 100.0, dtype=np.float64)
    vol_5m = np.full((t, 5, 78), 20_000.0, dtype=np.float64)

    for i in range(t):
        end_px = 100.0 * (1.0 + (0.0015 if i % 2 == 0 else -0.0015))
        px_5m[i, 3, -1, :] = end_px
        px_5m[i, 4, -1, :] = end_px * 1.0002
        if i % 5 == 0:
            px_1m[i, 0, 0, :] = [100.0, 100.2, 98.2, 98.5, 99.0]
            px_1m[i, 0, 1:40, :] = [98.5, 100.0, 98.4, 99.5, 99.2]
            px_5m[i, 1, 2:10, :] = [97.5, 97.8, 97.2, 97.5, 97.5]
            px_5m[i, 1, 10:25, :] = [97.6, 99.2, 97.5, 99.0, 98.5]

    p1 = tmp_path / "open1m.npz"
    p5 = tmp_path / "core5m.npz"
    h1 = _write_npz(p1, sessions, syms, np.full(t, 120, dtype=np.int16), open_px, px_1m, vol_1m)
    h5 = _write_npz(
        p5, sessions, syms, np.full(t, 78, dtype=np.int16), open_px, px_5m, vol_5m, include_prev_close=False
    )
    return str(p1), str(p5), {"open-1m-2019-2022": h1, "core-5m-2019-2022": h5}


def test_load_dev_panel_enforces_registered_dev_catalog(tmp_path: Path) -> None:
    dummy = tmp_path / "missing.npz"
    # Unknown, sealed holdout, and mixed-boundary objects must fail closed before any disk I/O
    with pytest.raises(PermissionError, match="unregistered"):
        load_dev_panel(str(dummy), "unknown-panel")
    for sealed_name in (
        "core-5m-2026",
        "open-1m-2017-2018",
        "core-5m-2023-2025",
        "open-1m-2023-2025",
        "fresh-5m-2019-2024",
    ):
        with pytest.raises(PermissionError, match="sealed or mixed-split"):
            load_dev_panel(str(dummy), sealed_name)
    # Cadence mismatch and empty/arbitrary digest overrides must fail closed
    with pytest.raises(ValueError, match="cadence mismatch"):
        load_dev_panel(str(dummy), "open-1m-2019-2022", bar_minutes=5)
    with pytest.raises(PermissionError, match="expected_sha256"):
        load_dev_panel(str(dummy), "open-1m-2019-2022", expected_sha256="")
    with pytest.raises(PermissionError, match="expected_sha256"):
        load_dev_panel(str(dummy), "open-1m-2019-2022", expected_sha256="a" * 64)

    # Tampered bytes under valid catalog name/hash must raise SHA-256 mismatch
    tampered = tmp_path / "tampered.npz"
    tampered.write_bytes(b"not-the-real-dev-panel")
    with pytest.raises(ValueError, match="SHA-256 mismatch"):
        load_dev_panel(str(tampered), "open-1m-2019-2022", expected_sha256=OPEN_1M_SHA256)

    # Synthetic loader rejects empty/invalid digest and sealed catalog digests
    with pytest.raises(PermissionError, match="valid 64-character"):
        load_synthetic_panel_for_test(str(dummy), "", bar_minutes=1)
    with pytest.raises(PermissionError, match="sealed catalog digest"):
        load_synthetic_panel_for_test(
            str(dummy), "1b026af824800711a6fdcfc939b9edb2db5dca31cdefce24d1be2c9594e82d25", bar_minutes=5
        )


def test_load_synthetic_panel_masks_meta_before_cutover_and_checks_max_bars(tmp_path: Path) -> None:
    dates = ["2022-06-08", "2022-06-09"]
    symbols = ["NVDA", "META", "QQQ"]
    max_bars = np.array([10, 10], dtype=np.int16)
    open_px = np.full((2, 3), 100.0, dtype=np.float32)
    prices = np.full((2, 3, 10, 5), 100.0, dtype=np.float64)
    volume = np.full((2, 3, 10), 10_000.0, dtype=np.float64)

    npz_path = tmp_path / "sample.npz"
    digest = _write_npz(npz_path, dates, symbols, max_bars, open_px, prices, volume)

    panel = load_synthetic_panel_for_test(str(npz_path), digest, bar_minutes=1)
    assert panel.meta_masked_sessions == 1
    assert not bool(panel.eligible_mask[0, 1])
    assert np.isnan(panel.open_px[0, 1])
    assert np.isnan(panel.ohlcvw[0, 1]).all()
    assert np.isnan(panel.volume[0, 1]).all()
    assert bool(panel.eligible_mask[1, 1])
    assert np.isfinite(panel.open_px[1, 1])

    bad_path = tmp_path / "bad.npz"
    bad_digest = _write_npz(bad_path, dates, symbols, np.array([8, 10], dtype=np.int16), open_px, prices, volume)
    with pytest.raises(ValueError, match="finite price at or beyond max_bars"):
        load_synthetic_panel_for_test(str(bad_path), bad_digest, bar_minutes=1)


def test_v50_selection_rejects_unconstrained_and_overhold_arms() -> None:
    for arm in V50_ELIGIBLE_ARMS:
        validate_selection_eligible_arm(arm)
        assert arm.risk_budget_bps == V50_RISK_BUDGET_BPS
        assert arm.max_hold_min <= MAX_HOLD_MINUTES
        assert arm.bar0_hold_min <= MAX_HOLD_MINUTES
        assert arm.eligible_for_selection is True

    for diag in UNCONSTRAINED_DIAGNOSTIC_ARMS:
        assert diag.eligible_for_selection is False
        assert diag.risk_budget_bps is None
        with pytest.raises(ValueError, match="diagnostic-only"):
            validate_selection_eligible_arm(diag)

    sneaky_unconstrained = ArmSpec(
        name="SNEAKY_NONE", panel="open-1m", mode="bar0", bar0_thr_bps=125.0, risk_budget_bps=None
    )
    with pytest.raises(ValueError, match="v50 risk budget"):
        validate_selection_eligible_arm(sneaky_unconstrained)

    over_hold = ArmSpec(
        name="OVER_HOLD", panel="open-1m", mode="bar0", bar0_thr_bps=125.0, risk_budget_bps=18.0, max_hold_min=60
    )
    with pytest.raises(ValueError, match="max hold"):
        validate_selection_eligible_arm(over_hold)

    panel = _make_panel(("2022-06-10",), ("NVDA", "QQQ"), num_bars=25, bar_minutes=1)
    bad_res = replay_arm(panel, sneaky_unconstrained)
    with pytest.raises(ValueError, match="v50 risk budget"):
        _select_discovery_winner(
            {"SNEAKY_NONE": bad_res}, {"SNEAKY_NONE": run_arm_adversarial_stresses(panel, sneaky_unconstrained)}
        )


def test_delayed_fill_does_not_manage_position_before_entry_bar() -> None:
    # Regression test for Codex P1 #4990624468:
    # Decision at bar 0 with extra_delay_bars=1 enters at bar 2. Bar 1 crashes below stop,
    # bar 2..15 recover. Bar 1 MUST NOT trigger a stop exit before entry_bar=2.
    panel = _make_panel(("2022-06-10",), ("NVDA", "QQQ"), num_bars=25, bar_minutes=1)
    panel.ohlcvw[0, 0, 0, :] = [100.0, 100.2, 98.0, 98.5, 99.0]  # LONG fade signal
    panel.ohlcvw[0, 0, 1, :] = [98.5, 98.6, 90.0, 98.4, 95.0]  # intervening crash BEFORE fill
    panel.ohlcvw[0, 0, 2:17, :] = [98.5, 99.5, 98.3, 99.2, 98.9]  # actual entry at 98.5, holds cleanly
    panel.ohlcvw[0, 0, 17:20, :] = [99.2, 99.6, 99.0, 99.4, 99.3]  # TIME exit at bar 17 open = 99.2

    arm = ArmSpec(
        name="DELAY_CHECK",
        panel="open-1m",
        mode="bar0",
        bar0_thr_bps=100.0,
        stop_bps=100.0,
        max_hold_min=10,
        risk_budget_bps=V50_RISK_BUDGET_BPS,
    )
    res = replay_arm(panel, arm, extra_delay_bars=1)
    assert len(res.trades) == 1
    tr = res.trades[0]
    assert tr.decision_bar == 0
    assert tr.entry_bar == 2
    assert tr.exit_bar >= tr.entry_bar
    assert tr.exit_reason == "TIME"
    assert tr.gross_usd > 0.0


def test_bar0_and_idio_vwap_strict_causality_and_future_dropout() -> None:
    dates = ("2022-06-10", "2022-06-13", "2022-06-14")
    symbols = ("NVDA", "TSLA", "QQQ")
    panel = _make_panel(dates, symbols, num_bars=40, bar_minutes=1)

    panel.ohlcvw[0, 0, 0, :] = [100.0, 102.0, 99.9, 101.8, 101.0]
    panel.ohlcvw[0, 0, 1:20, :] = [101.7, 101.8, 100.2, 100.5, 100.8]
    panel.ohlcvw[1, 1, 6, :] = [97.0, 97.5, 96.8, 97.2, 97.1]
    panel.ohlcvw[1, 1, 7:30, :] = [97.3, 99.0, 97.2, 98.8, 98.4]

    arm_bar0 = ArmSpec(
        name="TEST_BAR0", panel="open-1m", mode="bar0", bar0_thr_bps=100.0, max_hold_min=15, risk_budget_bps=18.0
    )
    arm_vwap = ArmSpec(
        name="TEST_VWAP",
        panel="open-1m",
        mode="idio_vwap",
        vwap_thr_bps=150.0,
        max_hold_min=20,
        min_dec_bar=5,
        max_dec_bar=20,
        risk_budget_bps=18.0,
    )

    c1 = verify_strict_causality(panel, arm_bar0, sample_cuts=[(0, 1), (1, 10)])
    c2 = verify_strict_causality(panel, arm_vwap, sample_cuts=[(0, 7), (1, 7), (1, 12)])
    assert c1["passed"] and c1["execution_audit_passed"]
    assert c2["passed"] and c2["execution_audit_passed"]

    r1 = replay_arm(panel, arm_bar0)
    assert len(r1.trades) == 1
    assert r1.trades[0].side == -1 and r1.trades[0].symbol == "NVDA"
    r2 = replay_arm(panel, arm_vwap)
    assert len(r2.trades) >= 1
    assert r2.trades[0].side == 1 and r2.trades[0].symbol == "TSLA"


def test_adverse_first_stop_gap_and_unpriced_exit_excluded_from_inference() -> None:
    symbols = ("NVDA", "QQQ")
    p_gap = _make_panel(("2022-06-10",), symbols, num_bars=25, bar_minutes=1)
    p_gap.ohlcvw[0, 0, 0, :] = [100.0, 100.1, 98.0, 98.5, 99.0]
    p_gap.ohlcvw[0, 0, 1, :] = [98.5, 98.8, 98.2, 98.6, 98.5]
    p_gap.ohlcvw[0, 0, 2, :] = [96.0, 99.5, 95.8, 99.0, 97.5]
    arm = ArmSpec(
        name="TEST_STOP",
        panel="open-1m",
        mode="bar0",
        bar0_thr_bps=100.0,
        stop_bps=100.0,
        max_hold_min=15,
        target_price_offset_bps=50.0,
        risk_budget_bps=18.0,
    )
    res_gap = replay_arm(p_gap, arm)
    assert res_gap.trades[0].exit_reason == "GAP_STOP"
    assert res_gap.trades[0].exit_px == pytest.approx(96.0)
    assert res_gap.execution_gaps["gap_stop_exits"] == 1

    p_col = _make_panel(("2022-06-10",), symbols, num_bars=25, bar_minutes=1)
    p_col.ohlcvw[0, 0, 0, :] = [100.0, 100.1, 98.0, 98.5, 99.0]
    p_col.ohlcvw[0, 0, 1, :] = [98.5, 105.0, 98.2, 98.6, 98.5]
    p_col.ohlcvw[0, 0, 2, :] = [98.5, 102.0, 97.0, 99.0, 98.5]
    res_col = replay_arm(p_col, arm)
    assert res_col.trades[0].exit_reason == "STOP"
    assert res_col.execution_gaps["same_bar_stop_target_collision"] == 1

    # Regression test for Codex P2 #4990624471: unpriced exit yields NaN/None and fails harness inference
    p_unp = _make_panel(("2022-06-10",), symbols, num_bars=10, bar_minutes=1)
    p_unp.ohlcvw[0, 0, 0, :] = [100.0, 100.1, 98.0, 98.5, 99.0]
    p_unp.ohlcvw[0, 0, 1:9, :] = [98.5, 98.8, 98.2, 98.6, 98.5]
    p_unp.ohlcvw[0, 0, 9, :] = np.nan
    res_unp = replay_arm(p_unp, arm)
    assert res_unp.unpriced_exit_count == 1
    assert res_unp.complete_net_available is False
    assert np.isnan(res_unp.daily_net_by_side_bp[1.0][0])
    assert res_unp.daily_turnover_usd[0] > 0.0
    assert res_unp.tier_metrics["1"]["total_net_usd"] is None
    assert res_unp.tier_metrics["1"]["sharpe"] is None
    assert res_unp.summary_dict()["total_gross_usd"] is None
    with pytest.raises(ValueError, match="unpriced exit"):
        evaluate_family_with_harness(p_unp.dates, [res_unp], p_unp, n_eff=2, groups=2, purge=0, embargo=0)


def test_v50_risk_parity_vs_full_slot_sizing_and_fees() -> None:
    panel = _make_panel(("2022-06-10",), ("NVDA", "QQQ"), num_bars=25, bar_minutes=1, base_price=100.0)
    panel.ohlcvw[0, 0, 0, :] = [100.0, 100.1, 98.0, 98.5, 99.0]
    panel.ohlcvw[0, 0, 1:20, :] = [98.5, 98.7, 98.3, 98.6, 98.5]

    full_arm = ArmSpec(
        name="FULL_SLOT",
        panel="open-1m",
        mode="bar0",
        bar0_thr_bps=100.0,
        stop_bps=150.0,
        max_hold_min=15,
        risk_budget_bps=None,
        eligible_for_selection=False,
    )
    v50_arm = ArmSpec(
        name="V50_RISK",
        panel="open-1m",
        mode="bar0",
        bar0_thr_bps=100.0,
        stop_bps=150.0,
        max_hold_min=15,
        risk_budget_bps=V50_RISK_BUDGET_BPS,
    )

    r_full = replay_arm(panel, full_arm)
    r_v50 = replay_arm(panel, v50_arm)

    expected_full_sh = int((NAV_USD * MAX_SLOT_WEIGHT) // 98.5)
    stop_dist = 98.5 * 0.015
    expected_v50_sh = min(expected_full_sh, int((NAV_USD * V50_RISK_BUDGET_BPS / 1e4) // stop_dist))
    assert r_full.trades[0].shares == expected_full_sh
    assert r_v50.trades[0].shares == expected_v50_sh
    assert r_v50.trades[0].shares < r_full.trades[0].shares
    assert r_full.daily_fees_usd[0] >= 0.02
    assert r_full.daily_fees_taf2023_usd[0] >= r_full.daily_fees_usd[0]


def test_opportunity_ceiling_dp_exactness() -> None:
    panel = _make_panel(("2022-06-10",), ("NVDA", "QQQ"), num_bars=25, bar_minutes=1, base_price=100.0)
    panel.ohlcvw[0, 0, 0:5, 0] = 100.0
    panel.ohlcvw[0, 0, 5:19, 0] = 102.0
    panel.ohlcvw[0, 0, 19:, 0] = 105.06

    oc = compute_opportunity_ceiling(panel, nav_usd=100_000.0, max_weight=0.20, max_hold_minutes=10, rt_bps=2.0)
    slot = 20_000.0
    assert oc["single_trade_0bp_gross"]["max_usd"] == pytest.approx(slot * 0.03, rel=1e-4)
    assert oc["single_trade_net"]["max_usd"] == pytest.approx(slot * (0.03 - 0.0002), rel=1e-4)
    assert oc["two_trade_nonoverlap_net"]["max_usd"] == pytest.approx(slot * (0.05 - 0.0004), rel=1e-4)
    assert oc["single_trade_0bp_gross"]["days_ge_500"] == 1
    assert oc["diagnostic_only"] is True and oc["tradable_evidence"] is False


def test_harness_evaluator_and_adversarial_integration() -> None:
    sessions = tuple(xcals.get_calendar("XNYS").sessions_in_range("2022-06-10", "2022-09-02").strftime("%Y-%m-%d"))
    rng = np.random.default_rng(7)
    panel = _make_panel(sessions, ("NVDA", "TSLA", "QQQ"), num_bars=30, bar_minutes=1)
    for t in range(len(sessions)):
        q_end = 100.0 * (1.0 + (0.001 if t % 2 == 0 else -0.001))
        panel.ohlcvw[t, 2, -1, :] = q_end
        if t % 3 == 0:
            shock = 1.02 if rng.random() > 0.5 else 0.98
            panel.ohlcvw[t, 0, 0, :] = [
                100.0,
                max(100.0, 100.0 * shock),
                min(100.0, 100.0 * shock),
                100.0 * shock,
                100.0,
            ]
            rebound = 100.0 * (1.0 + (shock - 1.0) * 0.3)
            panel.ohlcvw[t, 0, 1:20, :] = rebound

    arms = (
        ArmSpec(name="A1", panel="open-1m", mode="bar0", bar0_thr_bps=100.0, max_hold_min=15, risk_budget_bps=18.0),
        ArmSpec(name="A2", panel="open-1m", mode="bar0", bar0_thr_bps=125.0, max_hold_min=10, risk_budget_bps=18.0),
    )
    results = [replay_arm(panel, a) for a in arms]
    h = evaluate_family_with_harness(sessions, results, panel, n_eff=8, seed=7, groups=6, purge=1, embargo=1)
    assert h["reference"] == "cash"
    assert h["v47_placeholder_unavailable_in_pod"] is True
    for bp in HARNESS_RT_BPS:
        assert f"{bp:g}bp_rt" in h["tiers"]
    assert "A1" in h["concentration"]

    stresses = run_arm_adversarial_stresses(panel, arms[0], seed=7)
    for key in (
        "baseline_1bp_side",
        "cost_2x_2bp_side",
        "cost_3x_3bp_side",
        "cost_5x_5bp_side",
        "latency_plus_1bar",
        "missing_5pct_bars",
        "short_borrow_denied_20pct",
        "thr_0.9x",
        "thr_1.1x",
        "stop_0.9x",
        "stop_1.1x",
        "long_only_ablation",
        "short_only_ablation",
    ):
        assert key in stresses


def test_run_study_rejects_overlapping_dates_and_enforces_immutable_freeze(tmp_path: Path) -> None:
    p1, p5, digests = _synthetic_year_files(tmp_path)

    def synth_loader(path: str, catalog_name: str) -> DevPanel:
        cadence = 1 if catalog_name == "open-1m-2019-2022" else 5
        return load_synthetic_panel_for_test(path, digests[catalog_name], bar_minutes=cadence)

    out_dir = tmp_path / "out"
    # Regression: Codex P2 #4990624472 (overlapping discovery/validation dates)
    for d_end, v_start in (("2021-07-01", "2021-07-01"), ("2021-07-02", "2021-07-01")):
        with pytest.raises(ValueError, match="overlapping split bounds"):
            run_study(
                open_1m_path=p1,
                core_5m_path=p5,
                out_dir=out_dir,
                discovery_end=d_end,
                validation_start=v_start,
                verify_causality=False,
                panel_loader=synth_loader,
            )

    # First run creates freeze.json; idempotent retry succeeds without modifying bytes
    subset = (V50_ELIGIBLE_ARMS[0], V50_ELIGIBLE_ARMS[1])
    res1 = run_study(
        open_1m_path=p1,
        core_5m_path=p5,
        out_dir=out_dir,
        discovery_end="2021-06-30",
        validation_start="2021-07-01",
        n_eff=8,
        verify_causality=False,
        arms=subset,
        unconstrained_diagnostic_arms=(),
        panel_loader=synth_loader,
    )
    freeze_path = out_dir / "freeze.json"
    original_bytes = freeze_path.read_bytes()
    assert res1["freeze_reused_idempotent"] is False

    # Regression: Codex P2 #4990624478 (custom arm subset rendered cleanly without KeyError)
    md = (out_dir / "summary.md").read_text()
    assert "V50_M1_BAR0_100_15M" in md
    assert "V50_M1_BAR0_125_15M" in md
    assert "V50_M4_IDIO_VWAP_200_5M" not in md
    assert "post_review_v50_sizing_reanalysis" in md

    res2 = run_study(
        open_1m_path=p1,
        core_5m_path=p5,
        out_dir=out_dir,
        discovery_end="2021-06-30",
        validation_start="2021-07-01",
        n_eff=8,
        verify_causality=False,
        arms=subset,
        unconstrained_diagnostic_arms=(),
        panel_loader=synth_loader,
    )
    assert res2["freeze_reused_idempotent"] is True
    assert freeze_path.read_bytes() == original_bytes

    # Changing the arm family against an existing freeze.json must FAIL CLOSED
    with pytest.raises(FileExistsError, match="different decision"):
        run_study(
            open_1m_path=p1,
            core_5m_path=p5,
            out_dir=out_dir,
            discovery_end="2021-06-30",
            validation_start="2021-07-01",
            n_eff=8,
            verify_causality=False,
            arms=(V50_ELIGIBLE_ARMS[0], V50_ELIGIBLE_ARMS[2]),
            unconstrained_diagnostic_arms=(),
            panel_loader=synth_loader,
        )
    assert freeze_path.read_bytes() == original_bytes

    report = json.loads((out_dir / "study_results.json").read_text())
    assert report["analysis_kind"] == "post_review_v50_sizing_reanalysis"
    assert report["validation_previously_observed"] is True
    assert "ohlcvw" not in json.dumps(report)


def test_missing_or_zero_volume_hold_bar_resuming_invalidates_totals_and_blocks_reentry() -> None:
    symbols = ("NVDA", "AMZN", "QQQ")
    arm = ArmSpec(
        name="HOLD_GAP_CHECK",
        panel="open-1m",
        mode="hybrid",
        bar0_thr_bps=100.0,
        bar0_hold_min=10,
        vwap_thr_bps=150.0,
        stop_bps=150.0,
        max_hold_min=10,
        min_dec_bar=5,
        max_dec_bar=20,
        max_trades_day=3,
        risk_budget_bps=V50_RISK_BUDGET_BPS,
    )

    for mode in ("nan", "zero_vol", "invalid_ohlc"):
        panel = _make_panel(("2022-06-10", "2022-06-13"), symbols, num_bars=25, bar_minutes=1)
        # Day 0: NVDA triggers LONG bar0 fade -> fills bar 1 at 98.5. Bar 2 is missing/zero-vol/invalid.
        # Bars 3..24 resume at profitable prices (102.0). Later AMZN triggers a competing VWAP signal.
        panel.ohlcvw[0, 0, 0, :] = [100.0, 100.2, 98.0, 98.5, 99.0]
        panel.ohlcvw[0, 0, 1, :] = [98.5, 98.8, 98.2, 98.6, 98.5]
        if mode == "nan":
            panel.ohlcvw[0, 0, 2, :] = np.nan
            panel.volume[0, 0, 2] = np.nan
        elif mode == "zero_vol":
            panel.ohlcvw[0, 0, 2, :] = [98.6, 98.9, 98.3, 98.7, 98.6]
            panel.volume[0, 0, 2] = 0.0
        else:
            panel.ohlcvw[0, 0, 2, :] = [98.6, 98.0, 99.0, 98.7, 98.6]  # invalid: high < low
        panel.ohlcvw[0, 0, 3:, :] = [102.0, 102.5, 101.8, 102.2, 102.0]
        # Competing AMZN VWAP dislocation after prices resumed on Day 0
        panel.ohlcvw[0, 1, 6:10, :] = [97.0, 97.4, 96.8, 97.1, 97.1]

        # Day 1: clean profitable NVDA trade (session isolation check)
        panel.ohlcvw[1, 0, 0, :] = [100.0, 100.2, 98.0, 98.5, 99.0]
        panel.ohlcvw[1, 0, 1:11, :] = [98.5, 98.8, 98.2, 98.6, 98.5]
        panel.ohlcvw[1, 0, 11:, :] = [100.0, 100.2, 99.8, 100.0, 100.0]

        res = replay_arm(panel, arm)
        assert res.complete_net_available is False
        assert res.unpriced_exit_count == 1
        assert bool(res.unpriced_session_mask[0]) is True
        assert bool(res.unpriced_session_mask[1]) is False
        assert res.daily_trades[0] == 0
        assert res.daily_trades[1] == 1
        assert np.isnan(res.daily_gross_usd[0])
        assert res.daily_gross_usd[1] > 0.0
        assert res.execution_gaps["hold_missing_bar_gap"] == 1
        assert res.execution_gaps["unpriced_missing_hold_bar"] == 1
        assert res.execution_gaps["unknown_slot_occupancy_after_hold_gap"] >= 1
        assert res.tier_metrics["1"]["total_net_usd"] is None
        assert res.tier_metrics["1"]["sharpe"] is None
        summary = res.summary_dict()
        assert summary["total_gross_usd"] is None
        assert summary["total_turnover_usd"] is None
        assert summary["total_fees_usd_2026_proxy"] is None
        assert res.by_year["2022"]["complete_net_available"] is False
        assert res.by_year["2022"]["gross_usd"] is None
        assert res.by_symbol["NVDA"]["complete_net_available"] is False
        assert res.by_symbol["NVDA"]["gross_usd"] is None
        assert res.long_summary["complete_net_available"] is False
        assert res.long_summary["gross_usd"] is None
        assert res.short_summary["complete_net_available"] is True
        with pytest.raises(ValueError, match="unpriced exit"):
            evaluate_family_with_harness(panel.dates, [res], panel, n_eff=2, groups=2, purge=0, embargo=0)


def test_rejects_zero_volume_and_invalid_ohlc_on_decision_and_entry_bars() -> None:
    symbols = ("NVDA", "QQQ")
    arm = ArmSpec(
        name="VALIDITY_CHECK",
        panel="open-1m",
        mode="bar0",
        bar0_thr_bps=100.0,
        stop_bps=150.0,
        max_hold_min=10,
        risk_budget_bps=V50_RISK_BUDGET_BPS,
    )

    # Zero-volume entry bar rejected
    p_zv_en = _make_panel(("2022-06-10",), symbols, num_bars=20, bar_minutes=1)
    p_zv_en.ohlcvw[0, 0, 0, :] = [100.0, 100.2, 98.0, 98.5, 99.0]
    p_zv_en.ohlcvw[0, 0, 1, :] = [98.5, 98.8, 98.2, 98.6, 98.5]
    p_zv_en.volume[0, 0, 1] = 0.0
    r_zv_en = replay_arm(p_zv_en, arm)
    assert len(r_zv_en.trades) == 0
    assert r_zv_en.execution_gaps["missed_entry_bars"] == 1
    assert r_zv_en.execution_gaps["invalid_or_zero_vol_entry_bars"] == 1

    # Invalid OHLC entry bar (high < low and open > high) rejected
    for bad_bar in ([98.5, 98.2, 98.8, 98.4, 98.5], [99.5, 98.8, 98.2, 98.6, 98.5]):
        p_bad_en = _make_panel(("2022-06-10",), symbols, num_bars=20, bar_minutes=1)
        p_bad_en.ohlcvw[0, 0, 0, :] = [100.0, 100.2, 98.0, 98.5, 99.0]
        p_bad_en.ohlcvw[0, 0, 1, :] = bad_bar
        r_bad_en = replay_arm(p_bad_en, arm)
        assert len(r_bad_en.trades) == 0
        assert r_bad_en.execution_gaps["missed_entry_bars"] == 1
        assert r_bad_en.execution_gaps["invalid_or_zero_vol_entry_bars"] == 1

    # Zero-volume decision bar rejected
    p_zv_dec = _make_panel(("2022-06-10",), symbols, num_bars=20, bar_minutes=1)
    p_zv_dec.ohlcvw[0, 0, 0, :] = [100.0, 100.2, 98.0, 98.5, 99.0]
    p_zv_dec.volume[0, 0, 0] = 0.0
    r_zv_dec = replay_arm(p_zv_dec, arm)
    assert len(r_zv_dec.trades) == 0
    assert r_zv_dec.execution_gaps["invalid_obs_skip"] >= 1

    # Invalid OHLC decision bar rejected
    p_bad_dec = _make_panel(("2022-06-10",), symbols, num_bars=20, bar_minutes=1)
    p_bad_dec.ohlcvw[0, 0, 0, :] = [100.0, 99.0, 99.5, 98.5, 99.0]
    r_bad_dec = replay_arm(p_bad_dec, arm)
    assert len(r_bad_dec.trades) == 0
    assert r_bad_dec.execution_gaps["invalid_obs_skip"] >= 1


def test_exit_chronology_matches_17391_long_short_and_short_deadlines() -> None:
    symbols = ("NVDA", "QQQ")

    def run_case(
        *,
        side: int,
        bar_minutes: int,
        max_hold_min: int,
        exit_bar_ohlc: list[float],
        entry_bar_ohlc: list[float] | None = None,
        exit_bar: int = 2,
    ):
        num_bars = 20
        panel = _make_panel(("2022-06-10",), symbols, num_bars=num_bars, bar_minutes=bar_minutes)
        if side == 1:
            # Bar 0 drops -> LONG fade at bar 1 open = 100.0, ref_px = 100.0, stop = 99.0, target = 102.0
            panel.ohlcvw[0, 0, 0, :] = [102.0, 102.2, 99.8, 100.0, 101.0]
            en_ohlc = [100.0, 100.4, 99.6, 100.2, 100.0] if entry_bar_ohlc is None else entry_bar_ohlc
        else:
            # Bar 0 jumps -> SHORT fade at bar 1 open = 100.0, ref_px = 100.0, stop = 101.0, target = 98.0
            panel.ohlcvw[0, 0, 0, :] = [98.0, 100.2, 97.8, 100.0, 99.0]
            en_ohlc = [100.0, 100.4, 99.6, 99.8, 100.0] if entry_bar_ohlc is None else entry_bar_ohlc
        panel.ohlcvw[0, 0, 1, :] = en_ohlc
        panel.ohlcvw[0, 0, exit_bar, :] = [*exit_bar_ohlc, exit_bar_ohlc[3]]

        arm = ArmSpec(
            name="CHRONO_CHECK",
            panel="open-1m" if bar_minutes == 1 else "core-5m",
            mode="bar0",
            bar0_thr_bps=100.0,
            bar0_hold_min=max_hold_min,
            stop_bps=100.0,
            max_hold_min=max_hold_min,
            target_price_offset_bps=200.0,
            risk_budget_bps=V50_RISK_BUDGET_BPS,
        )
        res = replay_arm(panel, arm)
        assert res.complete_net_available is True
        assert len(res.trades) == 1
        return res, res.trades[0]

    # 1) LONG & SHORT open through target + intrabar stop touch -> TARGET at resting limit price
    r, tr = run_case(side=1, bar_minutes=1, max_hold_min=10, exit_bar_ohlc=[103.0, 104.0, 98.0, 100.0])
    assert (tr.exit_reason, tr.exit_px) == ("TARGET", pytest.approx(102.0))
    assert r.execution_gaps["same_bar_stop_target_collision"] == 0
    r, tr = run_case(side=-1, bar_minutes=1, max_hold_min=10, exit_bar_ohlc=[97.0, 102.0, 96.0, 100.0])
    assert (tr.exit_reason, tr.exit_px) == ("TARGET", pytest.approx(98.0))
    assert r.execution_gaps["same_bar_stop_target_collision"] == 0

    # 2) Exact-touch target at open + intrabar stop touch (LONG & SHORT)
    r, tr = run_case(side=1, bar_minutes=1, max_hold_min=10, exit_bar_ohlc=[102.0, 103.0, 98.0, 99.0])
    assert (tr.exit_reason, tr.exit_px) == ("TARGET", pytest.approx(102.0))
    r, tr = run_case(side=-1, bar_minutes=1, max_hold_min=10, exit_bar_ohlc=[98.0, 102.0, 97.0, 101.0])
    assert (tr.exit_reason, tr.exit_px) == ("TARGET", pytest.approx(98.0))

    # 3) Stop gap at open + intrabar target touch -> GAP_STOP at open (LONG & SHORT)
    r, tr = run_case(side=1, bar_minutes=1, max_hold_min=10, exit_bar_ohlc=[98.0, 104.0, 97.0, 103.0])
    assert (tr.exit_reason, tr.exit_px) == ("GAP_STOP", pytest.approx(98.0))
    assert r.execution_gaps["gap_stop_exits"] == 1
    assert r.execution_gaps["same_bar_stop_target_collision"] == 0
    r, tr = run_case(side=-1, bar_minutes=1, max_hold_min=10, exit_bar_ohlc=[102.0, 103.0, 97.0, 98.0])
    assert (tr.exit_reason, tr.exit_px) == ("GAP_STOP", pytest.approx(102.0))
    assert r.execution_gaps["gap_stop_exits"] == 1
    assert r.execution_gaps["same_bar_stop_target_collision"] == 0

    # 4) Exact-touch stop at open + intrabar target touch -> STOP at stop (not GAP_STOP)
    r, tr = run_case(side=1, bar_minutes=1, max_hold_min=10, exit_bar_ohlc=[99.0, 104.0, 98.0, 103.0])
    assert (tr.exit_reason, tr.exit_px) == ("STOP", pytest.approx(99.0))
    assert r.execution_gaps["gap_stop_exits"] == 0
    r, tr = run_case(side=-1, bar_minutes=1, max_hold_min=10, exit_bar_ohlc=[101.0, 102.0, 97.0, 98.0])
    assert (tr.exit_reason, tr.exit_px) == ("STOP", pytest.approx(101.0))
    assert r.execution_gaps["gap_stop_exits"] == 0

    # 5) Open strictly inside bracket + both stop & target touched -> adverse-first STOP
    r, tr = run_case(side=1, bar_minutes=1, max_hold_min=10, exit_bar_ohlc=[100.5, 103.0, 98.5, 101.0])
    assert (tr.exit_reason, tr.exit_px) == ("STOP", pytest.approx(99.0))
    assert r.execution_gaps["same_bar_stop_target_collision"] == 1
    r, tr = run_case(side=-1, bar_minutes=1, max_hold_min=10, exit_bar_ohlc=[99.5, 102.0, 97.0, 99.0])
    assert (tr.exit_reason, tr.exit_px) == ("STOP", pytest.approx(101.0))
    assert r.execution_gaps["same_bar_stop_target_collision"] == 1

    # 6) Short 1-bar deadline (1m & 5m): open chronology beats deadline; inside bracket -> TIME at open
    for bar_min, hold_min in ((1, 1), (5, 5)):
        _, tr = run_case(side=1, bar_minutes=bar_min, max_hold_min=hold_min, exit_bar_ohlc=[103.0, 104.0, 98.0, 100.0])
        assert (tr.exit_reason, tr.exit_px) == ("TARGET", pytest.approx(102.0))
        _, tr = run_case(side=1, bar_minutes=bar_min, max_hold_min=hold_min, exit_bar_ohlc=[98.0, 103.0, 97.5, 101.0])
        assert (tr.exit_reason, tr.exit_px) == ("GAP_STOP", pytest.approx(98.0))
        _, tr = run_case(side=1, bar_minutes=bar_min, max_hold_min=hold_min, exit_bar_ohlc=[100.5, 103.0, 98.0, 101.0])
        assert (tr.exit_reason, tr.exit_px) == ("TIME", pytest.approx(100.5))
        _, tr = run_case(side=-1, bar_minutes=bar_min, max_hold_min=hold_min, exit_bar_ohlc=[97.0, 102.0, 96.0, 100.0])
        assert (tr.exit_reason, tr.exit_px) == ("TARGET", pytest.approx(98.0))
        _, tr = run_case(side=-1, bar_minutes=bar_min, max_hold_min=hold_min, exit_bar_ohlc=[102.0, 102.5, 97.0, 99.0])
        assert (tr.exit_reason, tr.exit_px) == ("GAP_STOP", pytest.approx(102.0))
        _, tr = run_case(side=-1, bar_minutes=bar_min, max_hold_min=hold_min, exit_bar_ohlc=[99.5, 102.0, 97.0, 99.0])
        assert (tr.exit_reason, tr.exit_px) == ("TIME", pytest.approx(99.5))

    # 7) Entry bar suppresses favorable target fill; entry-bar stop still closes at STOP
    _, tr = run_case(
        side=1,
        bar_minutes=1,
        max_hold_min=1,
        entry_bar_ohlc=[100.0, 105.0, 99.5, 104.0, 102.0],
        exit_bar_ohlc=[100.5, 101.0, 100.0, 100.5],
    )
    assert (tr.exit_bar, tr.exit_reason, tr.exit_px) == (2, "TIME", pytest.approx(100.5))
    r, tr = run_case(
        side=1,
        bar_minutes=1,
        max_hold_min=10,
        entry_bar_ohlc=[100.0, 105.0, 98.5, 104.0, 102.0],
        exit_bar_ohlc=[100.5, 101.0, 100.0, 100.5],
    )
    assert (tr.exit_bar, tr.exit_reason, tr.exit_px) == (1, "STOP", pytest.approx(99.0))
    assert r.execution_gaps["same_bar_stop_target_collision"] == 1


def test_pending_entry_prevents_future_open_leakage_under_delay() -> None:
    symbols = ("NVDA", "AMZN", "QQQ")
    arm = ArmSpec(
        name="PENDING_CAUSAL",
        panel="open-1m",
        mode="hybrid",
        bar0_thr_bps=100.0,
        bar0_hold_min=10,
        vwap_thr_bps=150.0,
        stop_bps=150.0,
        max_hold_min=10,
        min_dec_bar=1,
        max_dec_bar=15,
        max_trades_day=3,
        risk_budget_bps=V50_RISK_BUDGET_BPS,
    )

    def build_panel(*, bar2_mutation: str) -> DevPanel:
        panel = _make_panel(("2022-06-10",), symbols, num_bars=25, bar_minutes=1)
        # Bar 0: NVDA triggers BAR0_FADE -> pending order for entry_bar=2 under extra_delay_bars=1
        panel.ohlcvw[0, 0, 0, :] = [100.0, 100.2, 98.0, 98.5, 99.0]
        # Bar 1: AMZN also has a qualifying IDIO_VWAP_FADE signal while NVDA's bar-0 order is still pending
        panel.ohlcvw[0, 1, 1, :] = [97.0, 97.2, 96.8, 97.0, 97.0]
        panel.ohlcvw[0, 1, 2:10, :] = [97.1, 98.0, 97.0, 97.8, 97.5]
        # Mutate NVDA's future entry bar 2
        if bar2_mutation == "valid":
            panel.ohlcvw[0, 0, 2:15, :] = [98.5, 99.0, 98.2, 98.8, 98.6]
        elif bar2_mutation == "nan":
            panel.ohlcvw[0, 0, 2, :] = np.nan
            panel.volume[0, 0, 2] = np.nan
        elif bar2_mutation == "gap_past_stop":
            panel.ohlcvw[0, 0, 2, :] = [95.0, 95.5, 94.5, 95.2, 95.0]
        return panel

    base = replay_arm(build_panel(bar2_mutation="valid"), arm, extra_delay_bars=1)
    assert [ev[:5] for ev in base.decision_events if ev[3] <= 1] == [("2022-06-10", "NVDA", 1, 0, 2)]

    for mut in ("nan", "gap_past_stop"):
        alt = replay_arm(build_panel(bar2_mutation=mut), arm, extra_delay_bars=1)
        # Bar 0 decision is bit-identical and bar 1 MUST NOT sneak in a competing AMZN order
        # based on future knowledge of NVDA's bar-2 open.
        assert [ev[:5] for ev in alt.decision_events if ev[3] <= 1] == [
            ev[:5] for ev in base.decision_events if ev[3] <= 1
        ]
        assert not any(ev[1] == "AMZN" and ev[3] == 1 for ev in alt.decision_events)
        assert not any(ev[1] == "NVDA" and ev[5] == 2 for ev in alt.entry_events)

    chk = verify_strict_causality(
        build_panel(bar2_mutation="valid"), arm, sample_cuts=[(0, 0), (0, 1), (0, 2)], extra_delay_bars=1
    )
    assert chk["passed"] is True and chk["execution_audit_passed"] is True


def test_freeze_rejects_mismatched_committed_parameters(tmp_path: Path) -> None:
    p1, p5, digests = _synthetic_year_files(tmp_path)

    def synth_loader(path: str, catalog_name: str) -> DevPanel:
        cadence = 1 if catalog_name == "open-1m-2019-2022" else 5
        return load_synthetic_panel_for_test(path, digests[catalog_name], bar_minutes=cadence)

    out_dir = tmp_path / "freeze_params"
    subset = (V50_ELIGIBLE_ARMS[0], V50_ELIGIBLE_ARMS[1])
    run_study(
        open_1m_path=p1,
        core_5m_path=p5,
        out_dir=out_dir,
        discovery_end="2021-06-30",
        validation_start="2021-07-01",
        n_eff=8,
        seed=49,
        verify_causality=False,
        arms=subset,
        unconstrained_diagnostic_arms=(),
        panel_loader=synth_loader,
    )
    freeze_path = out_dir / "freeze.json"
    original_bytes = freeze_path.read_bytes()
    freeze_doc = json.loads(original_bytes)
    assert freeze_doc["schema"] == "bayn.open-microstructure.freeze.v3"
    assert freeze_doc["dataset_digests"] == {
        "open_1m": digests["open-1m-2019-2022"],
        "core_5m": digests["core-5m-2019-2022"],
    }
    assert freeze_doc["split_bounds"] == {"discovery_end": "2021-06-30", "validation_start": "2021-07-01"}
    assert freeze_doc["study_parameters"]["seed"] == 49
    assert freeze_doc["study_parameters"]["n_eff"] == 8
    assert len(freeze_doc["arms"]) == 2
    assert freeze_doc["locked_arm_spec"]["name"] == freeze_doc["locked_arm"]

    # Changing seed, n_eff, or split_bounds against existing freeze.json must fail closed
    for overrides in (
        {"seed": 50},
        {"n_eff": 16},
        {"validation_start": "2021-07-02"},
    ):
        with pytest.raises(FileExistsError, match="different decision"):
            run_study(
                open_1m_path=p1,
                core_5m_path=p5,
                out_dir=out_dir,
                discovery_end=overrides.get("discovery_end", "2021-06-30"),
                validation_start=overrides.get("validation_start", "2021-07-01"),
                n_eff=overrides.get("n_eff", 8),
                seed=overrides.get("seed", 49),
                verify_causality=False,
                arms=subset,
                unconstrained_diagnostic_arms=(),
                panel_loader=synth_loader,
            )
        assert freeze_path.read_bytes() == original_bytes

    # Corrupted/downgraded freeze schema on disk must fail closed
    downgraded = dict(freeze_doc)
    downgraded["schema"] = "bayn.open-microstructure.freeze.v2"
    freeze_path.write_text(json.dumps(downgraded))
    with pytest.raises(FileExistsError, match="different decision"):
        run_study(
            open_1m_path=p1,
            core_5m_path=p5,
            out_dir=out_dir,
            discovery_end="2021-06-30",
            validation_start="2021-07-01",
            n_eff=8,
            seed=49,
            verify_causality=False,
            arms=subset,
            unconstrained_diagnostic_arms=(),
            panel_loader=synth_loader,
        )


def test_persisted_artifact_readback_verifies_digests_and_fails_on_corruption(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    p1, p5, digests = _synthetic_year_files(tmp_path)

    def synth_loader(path: str, catalog_name: str) -> DevPanel:
        cadence = 1 if catalog_name == "open-1m-2019-2022" else 5
        return load_synthetic_panel_for_test(path, digests[catalog_name], bar_minutes=cadence)

    subset = (V50_ELIGIBLE_ARMS[0], V50_ELIGIBLE_ARMS[1])
    clean_dir = tmp_path / "clean"
    res = run_study(
        open_1m_path=p1,
        core_5m_path=p5,
        out_dir=clean_dir,
        discovery_end="2021-06-30",
        validation_start="2021-07-01",
        n_eff=8,
        verify_causality=False,
        arms=subset,
        unconstrained_diagnostic_arms=(),
        panel_loader=synth_loader,
    )
    assert res["freeze_sha256"] == hashlib.sha256((clean_dir / "freeze.json").read_bytes()).hexdigest()
    assert res["study_results_sha256"] == hashlib.sha256((clean_dir / "study_results.json").read_bytes()).hexdigest()
    assert res["summary_md_sha256"] == hashlib.sha256((clean_dir / "summary.md").read_bytes()).hexdigest()

    orig_read_bytes = Path.read_bytes
    for target_name in ("freeze.json", "study_results.json", "summary.md"):
        corrupt_dir = tmp_path / f"corrupt_{target_name.replace('.', '_')}"

        def corrupt_read(self: Path, *, _target: str = target_name) -> bytes:
            data = orig_read_bytes(self)
            if self.name == _target:
                return data + b"!"
            return data

        monkeypatch.setattr(Path, "read_bytes", corrupt_read)
        with pytest.raises(OSError, match="readback verification failed"):
            run_study(
                open_1m_path=p1,
                core_5m_path=p5,
                out_dir=corrupt_dir,
                discovery_end="2021-06-30",
                validation_start="2021-07-01",
                n_eff=8,
                verify_causality=False,
                arms=subset,
                unconstrained_diagnostic_arms=(),
                panel_loader=synth_loader,
            )
        monkeypatch.setattr(Path, "read_bytes", orig_read_bytes)


def test_idempotent_rerun_embeds_authoritative_freeze_exactly(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    p1, p5, digests = _synthetic_year_files(tmp_path)

    def synth_loader(path: str, catalog_name: str) -> DevPanel:
        cadence = 1 if catalog_name == "open-1m-2019-2022" else 5
        return load_synthetic_panel_for_test(path, digests[catalog_name], bar_minutes=cadence)

    timestamps = [
        datetime(2026, 12, 20, 0, 0, 1, tzinfo=UTC),
        datetime(2026, 12, 20, 0, 5, 0, tzinfo=UTC),
    ]
    call_idx = {"i": 0}

    class _FakeDatetime:
        @staticmethod
        def now(tz=None):
            val = timestamps[min(call_idx["i"], len(timestamps) - 1)]
            call_idx["i"] += 1
            return val

    monkeypatch.setattr(study_mod, "datetime", _FakeDatetime)
    subset = (V50_ELIGIBLE_ARMS[0], V50_ELIGIBLE_ARMS[1])
    out_dir = tmp_path / "idempotent_freeze"

    res1 = run_study(
        open_1m_path=p1,
        core_5m_path=p5,
        out_dir=out_dir,
        discovery_end="2021-06-30",
        validation_start="2021-07-01",
        n_eff=8,
        verify_causality=False,
        arms=subset,
        unconstrained_diagnostic_arms=(),
        panel_loader=synth_loader,
    )
    freeze_path = out_dir / "freeze.json"
    freeze_bytes_1 = freeze_path.read_bytes()
    assert res1["freeze_reused_idempotent"] is False

    res2 = run_study(
        open_1m_path=p1,
        core_5m_path=p5,
        out_dir=out_dir,
        discovery_end="2021-06-30",
        validation_start="2021-07-01",
        n_eff=8,
        verify_causality=False,
        arms=subset,
        unconstrained_diagnostic_arms=(),
        panel_loader=synth_loader,
    )
    assert res2["freeze_reused_idempotent"] is True
    assert freeze_path.read_bytes() == freeze_bytes_1
    authoritative = json.loads(freeze_bytes_1)
    report2 = json.loads((out_dir / "study_results.json").read_bytes())
    assert report2["freeze"] == authoritative
    assert report2["freeze"]["frozen_at_utc"] == "2026-12-20T00:00:01+00:00"
    assert report2["generated_at_utc"] == "2026-12-20T00:05:00+00:00"
    expected_sha = hashlib.sha256(canonical(report2["freeze"])).hexdigest()
    assert expected_sha == report2["freeze_sha256"] == res2["freeze_sha256"] == res1["freeze_sha256"]


def test_singleton_family_validation_before_replay_and_with_valid_dispersion(tmp_path: Path) -> None:
    p1, p5, digests = _synthetic_year_files(tmp_path)
    loader_calls = {"n": 0}

    def counting_loader(path: str, catalog_name: str) -> DevPanel:
        loader_calls["n"] += 1
        cadence = 1 if catalog_name == "open-1m-2019-2022" else 5
        return load_synthetic_panel_for_test(path, digests[catalog_name], bar_minutes=cadence)

    singleton = (V50_ELIGIBLE_ARMS[0],)

    # Singleton with n_eff > 1 and no dispersion must fail BEFORE loading panels
    with pytest.raises(ValueError, match="singleton family"):
        run_study(
            open_1m_path=p1,
            core_5m_path=p5,
            out_dir=tmp_path / "bad_single",
            discovery_end="2021-06-30",
            validation_start="2021-07-01",
            n_eff=32,
            verify_causality=False,
            arms=singleton,
            unconstrained_diagnostic_arms=(),
            panel_loader=counting_loader,
        )
    assert loader_calls["n"] == 0

    # Invalid dispersion mappings must fail BEFORE loading panels
    first_bp = HARNESS_RT_BPS[0]
    base_disp = {bp: 0.05 for bp in HARNESS_RT_BPS}
    for bad_disp in (
        {HARNESS_RT_BPS[0]: 0.05, HARNESS_RT_BPS[1]: 0.05},  # missing tiers
        {**base_disp, first_bp: -0.01},  # negative
        {**base_disp, first_bp: float("nan")},  # NaN
        {**base_disp, first_bp: True},  # bool
    ):
        with pytest.raises(ValueError, match="invalid discovery_trial_daily_sharpe_std"):
            run_study(
                open_1m_path=p1,
                core_5m_path=p5,
                out_dir=tmp_path / "bad_disp",
                discovery_end="2021-06-30",
                validation_start="2021-07-01",
                n_eff=8,
                verify_causality=False,
                arms=singleton,
                unconstrained_diagnostic_arms=(),
                discovery_trial_daily_sharpe_std=bad_disp,
                panel_loader=counting_loader,
            )
    assert loader_calls["n"] == 0

    # Valid dispersion for singleton n_eff=8 completes cleanly and binds dispersion in freeze.json
    valid_disp = {bp: 0.05 for bp in HARNESS_RT_BPS}
    disp_dir = tmp_path / "singleton_disp"
    run_study(
        open_1m_path=p1,
        core_5m_path=p5,
        out_dir=disp_dir,
        discovery_end="2021-06-30",
        validation_start="2021-07-01",
        n_eff=8,
        verify_causality=False,
        arms=singleton,
        unconstrained_diagnostic_arms=(),
        discovery_trial_daily_sharpe_std=valid_disp,
        panel_loader=counting_loader,
    )
    report_disp = json.loads((disp_dir / "study_results.json").read_bytes())
    dsr = report_disp["discovery"]["harness"]["tiers"]["2bp_rt"]["arms"][singleton[0].name]["dsr"]
    assert isinstance(dsr, float)
    freeze_disp = json.loads((disp_dir / "freeze.json").read_bytes())
    assert freeze_disp["study_parameters"]["discovery_trial_daily_sharpe_std"] == {
        f"{bp:g}": 0.05 for bp in HARNESS_RT_BPS
    }

    # Changing dispersion against existing freeze.json must fail closed
    changed_disp = {bp: 0.1 for bp in HARNESS_RT_BPS}
    with pytest.raises(FileExistsError, match="different decision"):
        run_study(
            open_1m_path=p1,
            core_5m_path=p5,
            out_dir=disp_dir,
            discovery_end="2021-06-30",
            validation_start="2021-07-01",
            n_eff=8,
            verify_causality=False,
            arms=singleton,
            unconstrained_diagnostic_arms=(),
            discovery_trial_daily_sharpe_std=changed_disp,
            panel_loader=counting_loader,
        )

    # Singleton with n_eff=1 (no dispersion required) completes cleanly
    n1_dir = tmp_path / "singleton_n1"
    run_study(
        open_1m_path=p1,
        core_5m_path=p5,
        out_dir=n1_dir,
        discovery_end="2021-06-30",
        validation_start="2021-07-01",
        n_eff=1,
        verify_causality=False,
        arms=singleton,
        unconstrained_diagnostic_arms=(),
        panel_loader=counting_loader,
    )
    report_n1 = json.loads((n1_dir / "study_results.json").read_bytes())
    assert report_n1["discovery"]["harness"]["n_eff"] == 1


def test_scheduled_exit_uses_valid_open_and_positive_volume_without_hlc_and_preserves_unknown_state() -> None:
    symbols = ("NVDA", "AMZN", "QQQ")
    arm = ArmSpec(
        name="SCHED_EXIT_OPEN",
        panel="open-1m",
        mode="hybrid",
        bar0_thr_bps=100.0,
        bar0_hold_min=45,
        vwap_thr_bps=150.0,
        stop_bps=250.0,
        max_hold_min=45,
        target_price_offset_bps=200.0,
        min_dec_bar=10,
        max_dec_bar=55,
        max_trades_day=3,
        risk_budget_bps=V50_RISK_BUDGET_BPS,
    )

    # 1) Exact #4990675116 45m deadline (entry=1, deadline=46) for LONG & SHORT with H/L/C = NaN
    for side, open_exit, expected_reason, expected_px in (
        (1, 100.5, "TIME", 100.5),
        (1, 103.0, "TARGET", 102.0),
        (1, 96.0, "GAP_STOP", 96.0),
        (1, 97.5, "STOP", 97.5),
        (-1, 99.5, "TIME", 99.5),
        (-1, 97.0, "TARGET", 98.0),
        (-1, 104.0, "GAP_STOP", 104.0),
        (-1, 102.5, "STOP", 102.5),
    ):
        panel_nan_hlc = _make_panel(("2022-06-10",), symbols, num_bars=60, bar_minutes=1)
        panel_full = _make_panel(("2022-06-10",), symbols, num_bars=60, bar_minutes=1)
        for panel in (panel_nan_hlc, panel_full):
            if side == 1:
                panel.ohlcvw[0, 0, 0, :] = [102.0, 102.2, 99.8, 100.0, 101.0]
            else:
                panel.ohlcvw[0, 0, 0, :] = [98.0, 100.2, 97.8, 100.0, 99.0]
            panel.ohlcvw[0, 0, 1:46, :] = [100.0, 100.3, 99.7, 100.1, 100.0]
            panel.ohlcvw[0, 0, 47:, :] = [101.5, 101.8, 101.2, 101.6, 101.5]
        panel_nan_hlc.ohlcvw[0, 0, 46, :] = [open_exit, np.nan, np.nan, np.nan, np.nan]
        panel_full.ohlcvw[0, 0, 46, :] = [open_exit, open_exit, open_exit, open_exit, open_exit]

        r_nan = replay_arm(panel_nan_hlc, arm)
        r_full = replay_arm(panel_full, arm)
        assert r_nan.complete_net_available is True
        assert r_nan.unpriced_exit_count == 0
        assert len(r_nan.trades) == 1
        tr = r_nan.trades[0]
        assert (tr.entry_bar, tr.exit_bar, tr.exit_reason, tr.exit_px) == (
            1,
            46,
            expected_reason,
            pytest.approx(expected_px),
        )
        assert r_nan.trades[0] == r_full.trades[0]

    # 2) EOD scheduled exit (last_exit_bar=46) with valid open + positive volume and H/L/C = NaN
    p_eod = _make_panel(("2022-06-10",), symbols, num_bars=47, bar_minutes=1)
    p_eod.ohlcvw[0, 0, 0, :] = [102.0, 102.2, 99.8, 100.0, 101.0]
    p_eod.ohlcvw[0, 0, 1:46, :] = [100.0, 100.3, 99.7, 100.1, 100.0]
    p_eod.ohlcvw[0, 0, 46, :] = [100.8, np.nan, np.nan, np.nan, np.nan]
    r_eod = replay_arm(p_eod, arm)
    assert r_eod.complete_net_available is True
    assert r_eod.trades[0].exit_bar == 46
    assert r_eod.trades[0].exit_reason == "EOD_FLAT"
    assert r_eod.trades[0].exit_px == pytest.approx(100.8)

    # 3) Zero volume, missing open, or corrupt OHLC on deadline bar preserves unknown state and blocks reentry
    for bad_case in ("zero_vol", "nan_open", "open_gt_high", "low_gt_high"):
        p_bad = _make_panel(("2022-06-10",), symbols, num_bars=60, bar_minutes=1)
        p_bad.ohlcvw[0, 0, 0, :] = [102.0, 102.2, 99.8, 100.0, 101.0]
        p_bad.ohlcvw[0, 0, 1:46, :] = [100.0, 100.3, 99.7, 100.1, 100.0]
        if bad_case == "zero_vol":
            p_bad.ohlcvw[0, 0, 46, :] = [100.5, np.nan, np.nan, np.nan, np.nan]
            p_bad.volume[0, 0, 46] = 0.0
        elif bad_case == "nan_open":
            p_bad.ohlcvw[0, 0, 46, :] = [np.nan, 100.8, 100.2, 100.5, 100.5]
        elif bad_case == "open_gt_high":
            p_bad.ohlcvw[0, 0, 46, :] = [101.0, 100.5, np.nan, np.nan, np.nan]
        else:
            p_bad.ohlcvw[0, 0, 46, :] = [100.5, 100.6, 100.9, np.nan, np.nan]
        p_bad.ohlcvw[0, 0, 47:, :] = [101.5, 101.8, 101.2, 101.6, 101.5]
        p_bad.ohlcvw[0, 1, 48:52, :] = [97.0, 97.4, 96.8, 97.1, 97.1]

        r_bad = replay_arm(p_bad, arm)
        assert r_bad.complete_net_available is False
        assert r_bad.unpriced_exit_count == 1
        assert len(r_bad.trades) == 0
        assert r_bad.execution_gaps["unpriced_missing_hold_bar"] == 1
        assert r_bad.execution_gaps["unknown_slot_occupancy_after_hold_gap"] >= 1
        assert r_bad.tier_metrics["1"]["total_net_usd"] is None
        assert r_bad.summary_dict()["total_gross_usd"] is None

    # 4) Prior mid-hold gap (bar 20 NaN) followed by valid-open deadline bar (46) stays unknown
    p_prior = _make_panel(("2022-06-10",), symbols, num_bars=60, bar_minutes=1)
    p_prior.ohlcvw[0, 0, 0, :] = [102.0, 102.2, 99.8, 100.0, 101.0]
    p_prior.ohlcvw[0, 0, 1:46, :] = [100.0, 100.3, 99.7, 100.1, 100.0]
    p_prior.ohlcvw[0, 0, 20, :] = np.nan
    p_prior.volume[0, 0, 20] = np.nan
    p_prior.ohlcvw[0, 0, 46, :] = [100.5, np.nan, np.nan, np.nan, np.nan]
    p_prior.ohlcvw[0, 1, 48:52, :] = [97.0, 97.4, 96.8, 97.1, 97.1]

    r_prior = replay_arm(p_prior, arm)
    assert r_prior.complete_net_available is False
    assert r_prior.unpriced_exit_count == 1
    assert len(r_prior.trades) == 0
    assert r_prior.execution_gaps["unpriced_missing_hold_bar"] == 1
    assert r_prior.execution_gaps["unknown_slot_occupancy_after_hold_gap"] >= 1


def test_incomplete_discovery_writes_verified_evidence_without_lock_or_validation(tmp_path: Path) -> None:
    sessions = list(xcals.get_calendar("XNYS").sessions_in_range("2021-01-04", "2021-12-31").strftime("%Y-%m-%d"))
    t = len(sessions)
    syms = ["NVDA", "TSLA", "META", "QQQ", "SPY"]
    open_px = np.full((t, 5), 100.0, dtype=np.float32)
    px_1m = np.full((t, 5, 120, 5), 100.0, dtype=np.float64)
    vol_1m = np.full((t, 5, 120), 20_000.0, dtype=np.float64)
    px_5m = np.full((t, 5, 78, 5), 100.0, dtype=np.float64)
    vol_5m = np.full((t, 5, 78), 20_000.0, dtype=np.float64)
    for i in range(t):
        end_px = 100.0 * (1.0 + (0.0015 if i % 2 == 0 else -0.0015))
        px_5m[i, 3, -1, :] = end_px
        px_5m[i, 4, -1, :] = end_px * 1.0002
        if i % 5 == 0:
            px_1m[i, 0, 0, :] = [100.0, 100.2, 98.2, 98.5, 99.0]
            px_1m[i, 0, 1:40, :] = [98.5, 100.0, 98.4, 99.5, 99.2]
            px_5m[i, 1, 2:10, :] = [97.5, 97.8, 97.2, 97.5, 97.5]
            px_5m[i, 1, 10:25, :] = [97.6, 99.2, 97.5, 99.0, 98.5]

    # Inject a real hold-bar NaN gap during Discovery (session 0, NVDA bar 4)
    px_1m[0, 0, 4, :] = np.nan
    vol_1m[0, 0, 4] = np.nan

    p1 = tmp_path / "open1m_disc_gap.npz"
    p5 = tmp_path / "core5m_disc_gap.npz"
    h1 = _write_npz(p1, sessions, syms, np.full(t, 120, dtype=np.int16), open_px, px_1m, vol_1m)
    h5 = _write_npz(
        p5, sessions, syms, np.full(t, 78, dtype=np.int16), open_px, px_5m, vol_5m, include_prev_close=False
    )
    digests = {"open-1m-2019-2022": h1, "core-5m-2019-2022": h5}

    def synth_loader(path: str, catalog_name: str) -> DevPanel:
        cadence = 1 if catalog_name == "open-1m-2019-2022" else 5
        return load_synthetic_panel_for_test(path, digests[catalog_name], bar_minutes=cadence)

    subset = (V50_ELIGIBLE_ARMS[0], V50_ELIGIBLE_ARMS[1])
    out_dir = tmp_path / "inc_disc_out"
    res = run_study(
        open_1m_path=str(p1),
        core_5m_path=str(p5),
        out_dir=out_dir,
        discovery_end="2021-06-30",
        validation_start="2021-07-01",
        n_eff=8,
        verify_causality=True,
        arms=subset,
        unconstrained_diagnostic_arms=(),
        panel_loader=synth_loader,
    )
    assert res["status"] == "INCOMPLETE_DISCOVERY"
    assert res["verdict"] == "NO_PROMOTION_INCOMPLETE_DISCOVERY_PRICING"
    assert res["inference_allowed"] is False
    assert res["interpretation_prohibited"] is True
    assert res["validation_ran"] is False
    assert res["locked_arm"] is None
    assert res["discovery_gate_passed"] is False
    assert res["freeze_sha256"] is None
    assert res["all_complete_net_available"] is False
    assert res["causality_all_passed"] is True
    assert res["unpriced_arms"] == ["V50_M1_BAR0_100_15M", "V50_M1_BAR0_125_15M"]
    assert res["affected_sessions"] == [sessions[0]]
    assert res["affected_symbols"] == ["NVDA"]
    assert res["unpriced_causes"] == {"missing_all_ohlc_bar": 2}
    assert not (out_dir / "freeze.json").exists()

    rep_bytes = (out_dir / "study_results.json").read_bytes()
    md_bytes = (out_dir / "summary.md").read_bytes()
    assert res["study_results_sha256"] == hashlib.sha256(rep_bytes).hexdigest()
    assert res["summary_md_sha256"] == hashlib.sha256(md_bytes).hexdigest()

    report = json.loads(rep_bytes)
    assert report["freeze"] is None
    assert report["discovery"]["harness"] is None
    assert report["discovery"]["harness_barred_reason"] == "incomplete_pricing_in_discovery"
    assert report["validation"]["ran"] is False
    assert report["validation"]["arms"] is None
    assert set(report["discovery"]["arms"]) == {"V50_M1_BAR0_100_15M", "V50_M1_BAR0_125_15M"}
    audit = report["incomplete_pricing_audit"]["discovery"]
    assert audit["complete"] is False
    assert audit["incomplete_sessions_any_arm"] == 1
    assert audit["complete_sessions_all_arms"] == audit["total_sessions"] - 1
    assert len(audit["events"]) == 2
    assert all(ev["first_missing_hold_bar"] == 4 for ev in audit["events"])

    md = md_bytes.decode("utf-8")
    assert "NO_PROMOTION_INCOMPLETE_DISCOVERY_PRICING" in md
    assert "INTERPRETATION PROHIBITED" in md
    assert sessions[0] in md
    assert "NVDA" in md
    assert "missing_all_ohlc_bar" in md

    # Stale freeze.json must fail closed rather than coexist with incomplete discovery
    (out_dir / "freeze.json").write_text('{"stale": true}')
    with pytest.raises(FileExistsError, match="incomplete discovery"):
        run_study(
            open_1m_path=str(p1),
            core_5m_path=str(p5),
            out_dir=out_dir,
            discovery_end="2021-06-30",
            validation_start="2021-07-01",
            n_eff=8,
            verify_causality=False,
            arms=subset,
            unconstrained_diagnostic_arms=(),
            panel_loader=synth_loader,
        )


def test_incomplete_validation_preserves_lock_and_prohibits_interpretation(tmp_path: Path) -> None:
    sessions = list(xcals.get_calendar("XNYS").sessions_in_range("2021-01-04", "2021-12-31").strftime("%Y-%m-%d"))
    t = len(sessions)
    syms = ["NVDA", "TSLA", "META", "QQQ", "SPY"]
    open_px = np.full((t, 5), 100.0, dtype=np.float32)
    px_1m = np.full((t, 5, 120, 5), 100.0, dtype=np.float64)
    vol_1m = np.full((t, 5, 120), 20_000.0, dtype=np.float64)
    px_5m = np.full((t, 5, 78, 5), 100.0, dtype=np.float64)
    vol_5m = np.full((t, 5, 78), 20_000.0, dtype=np.float64)
    val_gap_idx: int | None = None
    for i in range(t):
        end_px = 100.0 * (1.0 + (0.0015 if i % 2 == 0 else -0.0015))
        px_5m[i, 3, -1, :] = end_px
        px_5m[i, 4, -1, :] = end_px * 1.0002
        if i % 5 == 0:
            px_1m[i, 0, 0, :] = [100.0, 100.2, 98.2, 98.5, 99.0]
            px_1m[i, 0, 1:40, :] = [98.5, 100.0, 98.4, 99.5, 99.2]
            px_5m[i, 1, 2:10, :] = [97.5, 97.8, 97.2, 97.5, 97.5]
            px_5m[i, 1, 10:25, :] = [97.6, 99.2, 97.5, 99.0, 98.5]
            if val_gap_idx is None and sessions[i] >= "2021-07-01":
                val_gap_idx = i
    assert val_gap_idx is not None
    # Inject a zero-volume hold bar strictly inside Validation (Discovery stays 100% clean)
    vol_1m[val_gap_idx, 0, 4] = 0.0

    p1 = tmp_path / "open1m_val_gap.npz"
    p5 = tmp_path / "core5m_val_gap.npz"
    h1 = _write_npz(p1, sessions, syms, np.full(t, 120, dtype=np.int16), open_px, px_1m, vol_1m)
    h5 = _write_npz(
        p5, sessions, syms, np.full(t, 78, dtype=np.int16), open_px, px_5m, vol_5m, include_prev_close=False
    )
    digests = {"open-1m-2019-2022": h1, "core-5m-2019-2022": h5}

    def synth_loader(path: str, catalog_name: str) -> DevPanel:
        cadence = 1 if catalog_name == "open-1m-2019-2022" else 5
        return load_synthetic_panel_for_test(path, digests[catalog_name], bar_minutes=cadence)

    subset = (V50_ELIGIBLE_ARMS[0], V50_ELIGIBLE_ARMS[1])
    out_dir = tmp_path / "inc_val_out"
    res = run_study(
        open_1m_path=str(p1),
        core_5m_path=str(p5),
        out_dir=out_dir,
        discovery_end="2021-06-30",
        validation_start="2021-07-01",
        n_eff=8,
        verify_causality=False,
        arms=subset,
        unconstrained_diagnostic_arms=(),
        panel_loader=synth_loader,
    )
    assert res["status"] == "INCOMPLETE_VALIDATION"
    assert res["verdict"] == "NO_PROMOTION_INCOMPLETE_VALIDATION_PRICING"
    assert res["inference_allowed"] is False
    assert res["interpretation_prohibited"] is True
    assert res["validation_ran"] is True
    assert res["all_complete_net_available"] is False
    assert res["locked_arm"] in {"V50_M1_BAR0_100_15M", "V50_M1_BAR0_125_15M"}
    assert res["unpriced_arms"] == ["V50_M1_BAR0_100_15M", "V50_M1_BAR0_125_15M"]
    assert res["affected_sessions"] == [sessions[val_gap_idx]]
    assert res["affected_symbols"] == ["NVDA"]
    assert res["unpriced_causes"] == {"zero_volume_during_hold": 2}

    freeze_bytes = (out_dir / "freeze.json").read_bytes()
    rep_bytes = (out_dir / "study_results.json").read_bytes()
    md_bytes = (out_dir / "summary.md").read_bytes()
    assert res["freeze_sha256"] == hashlib.sha256(freeze_bytes).hexdigest()
    assert res["study_results_sha256"] == hashlib.sha256(rep_bytes).hexdigest()
    assert res["summary_md_sha256"] == hashlib.sha256(md_bytes).hexdigest()

    report = json.loads(rep_bytes)
    assert report["freeze"] == json.loads(freeze_bytes)
    assert report["discovery"]["harness"] is not None
    assert report["validation"]["harness"] is None
    assert report["validation"]["harness_barred_reason"] == "incomplete_pricing_in_validation"
    assert set(report["validation"]["arms"]) == {"V50_M1_BAR0_100_15M", "V50_M1_BAR0_125_15M"}
    val_audit = report["incomplete_pricing_audit"]["validation"]
    assert val_audit["complete"] is False
    assert val_audit["affected_sessions"] == [sessions[val_gap_idx]]
    assert val_audit["causes"] == {"zero_volume_during_hold": 2}

    md = md_bytes.decode("utf-8")
    assert "NO_PROMOTION_INCOMPLETE_VALIDATION_PRICING" in md
    assert "zero_volume_during_hold" in md
    assert sessions[val_gap_idx] in md
