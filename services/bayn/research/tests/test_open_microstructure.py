"""Deterministic unit and integration tests for opening-microstructure replay & study."""

from __future__ import annotations

import hashlib
import json
from pathlib import Path

import exchange_calendars as xcals
import numpy as np
import pytest

from bayn_research.intraday.open_microstructure import (
    HARNESS_RT_BPS,
    MAX_SLOT_WEIGHT,
    NAV_USD,
    PRE_FROZEN_ARMS,
    V50_RISK_BUDGET_BPS,
    ArmSpec,
    DevPanel,
    compute_opportunity_ceiling,
    evaluate_family_with_harness,
    load_dev_panel,
    replay_arm,
    run_arm_adversarial_stresses,
    verify_strict_causality,
)
from bayn_research.intraday.open_microstructure_study import main as study_main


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


def test_load_dev_panel_verifies_sha256_and_masks_meta_before_cutover(tmp_path: Path) -> None:
    dates = ["2022-06-08", "2022-06-09"]
    symbols = ["NVDA", "META", "QQQ"]
    max_bars = np.array([10, 10], dtype=np.int16)
    open_px = np.full((2, 3), 100.0, dtype=np.float32)
    prices = np.full((2, 3, 10, 5), 100.0, dtype=np.float64)
    volume = np.full((2, 3, 10), 10_000.0, dtype=np.float64)

    npz_path = tmp_path / "sample.npz"
    digest = _write_npz(npz_path, dates, symbols, max_bars, open_px, prices, volume)

    with pytest.raises(ValueError, match="SHA-256 mismatch"):
        load_dev_panel(str(npz_path), "f" * 64, bar_minutes=1)

    panel = load_dev_panel(str(npz_path), digest, bar_minutes=1)
    assert panel.meta_masked_sessions == 1
    assert not bool(panel.eligible_mask[0, 1])
    assert np.isnan(panel.open_px[0, 1])
    assert np.isnan(panel.ohlcvw[0, 1]).all()
    assert np.isnan(panel.volume[0, 1]).all()
    assert bool(panel.eligible_mask[1, 1])
    assert np.isfinite(panel.open_px[1, 1])

    # Reject finite bar at or beyond max_bars
    bad_path = tmp_path / "bad.npz"
    bad_digest = _write_npz(bad_path, dates, symbols, np.array([8, 10], dtype=np.int16), open_px, prices, volume)
    with pytest.raises(ValueError, match="finite price at or beyond max_bars"):
        load_dev_panel(str(bad_path), bad_digest, bar_minutes=1)


def test_bar0_and_idio_vwap_strict_causality_and_future_dropout() -> None:
    dates = ("2022-06-10", "2022-06-13", "2022-06-14")
    symbols = ("NVDA", "TSLA", "QQQ")
    panel = _make_panel(dates, symbols, num_bars=40, bar_minutes=1)

    # Inject bar-0 spike up on NVDA day 0 -> short fade; and bar-6 dislocation down on TSLA day 1 -> long fade
    panel.ohlcvw[0, 0, 0, :] = [100.0, 102.0, 99.9, 101.8, 101.0]
    panel.ohlcvw[0, 0, 1:20, :] = [101.7, 101.8, 100.2, 100.5, 100.8]
    panel.ohlcvw[1, 1, 6, :] = [97.0, 97.5, 96.8, 97.2, 97.1]
    panel.ohlcvw[1, 1, 7:30, :] = [97.3, 99.0, 97.2, 98.8, 98.4]

    arm_bar0 = ArmSpec(name="TEST_BAR0", panel="open-1m", mode="bar0", bar0_thr_bps=100.0, max_hold_min=15)
    arm_vwap = ArmSpec(
        name="TEST_VWAP",
        panel="open-1m",
        mode="idio_vwap",
        vwap_thr_bps=150.0,
        max_hold_min=20,
        min_dec_bar=5,
        max_dec_bar=20,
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


def test_adverse_first_stop_gap_and_unpriced_exit_handling() -> None:
    symbols = ("NVDA", "QQQ")
    # 1. Gap-through-stop on bar 2 exits at worse open (GAP_STOP)
    p_gap = _make_panel(("2022-06-10",), symbols, num_bars=25, bar_minutes=1)
    p_gap.ohlcvw[0, 0, 0, :] = [100.0, 100.1, 98.0, 98.5, 99.0]  # LONG fade
    p_gap.ohlcvw[0, 0, 1, :] = [98.5, 98.8, 98.2, 98.6, 98.5]  # entry bar
    p_gap.ohlcvw[0, 0, 2, :] = [96.0, 99.5, 95.8, 99.0, 97.5]  # opens below stop 97.515 -> GAP_STOP at 96.0
    arm = ArmSpec(
        name="TEST_STOP",
        panel="open-1m",
        mode="bar0",
        bar0_thr_bps=100.0,
        stop_bps=100.0,
        max_hold_min=15,
        target_price_offset_bps=50.0,
    )
    res_gap = replay_arm(p_gap, arm)
    assert res_gap.trades[0].exit_reason == "GAP_STOP"
    assert res_gap.trades[0].exit_px == pytest.approx(96.0)
    assert res_gap.execution_gaps["gap_stop_exits"] == 1

    # 2. Same-bar stop + target collision on bar 2 -> STOP wins (and entry-bar target suppressed)
    p_col = _make_panel(("2022-06-10",), symbols, num_bars=25, bar_minutes=1)
    p_col.ohlcvw[0, 0, 0, :] = [100.0, 100.1, 98.0, 98.5, 99.0]
    p_col.ohlcvw[0, 0, 1, :] = [98.5, 105.0, 98.2, 98.6, 98.5]  # favorable high on entry bar ignored
    p_col.ohlcvw[0, 0, 2, :] = [98.5, 102.0, 97.0, 99.0, 98.5]  # hits both stop & target -> STOP wins
    res_col = replay_arm(p_col, arm)
    assert res_col.trades[0].exit_reason == "STOP"
    assert res_col.execution_gaps["same_bar_stop_target_collision"] == 1

    # 3. Missing final bar exit sets complete_net_available=False (never silently scored as 0)
    p_unp = _make_panel(("2022-06-10",), symbols, num_bars=10, bar_minutes=1)
    p_unp.ohlcvw[0, 0, 0, :] = [100.0, 100.1, 98.0, 98.5, 99.0]
    p_unp.ohlcvw[0, 0, 1:9, :] = [98.5, 98.8, 98.2, 98.6, 98.5]
    p_unp.ohlcvw[0, 0, 9, :] = np.nan
    res_unp = replay_arm(p_unp, arm)
    assert res_unp.unpriced_exit_count == 1
    assert res_unp.complete_net_available is False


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
    # Session ceiling fees must be strictly positive (SEC ceil $0.01 + CAT ceil $0.01)
    assert r_full.daily_fees_usd[0] >= 0.02
    assert r_full.daily_fees_taf2023_usd[0] >= r_full.daily_fees_usd[0]


def test_opportunity_ceiling_dp_exactness() -> None:
    panel = _make_panel(("2022-06-10",), ("NVDA", "QQQ"), num_bars=25, bar_minutes=1, base_price=100.0)
    # Two clean strictly monotonic non-overlapping moves separated by >10 bars:
    # bar 0..4 = 100.0, bar 5..18 = 102.0 (+2.0%), bar 19..24 = 105.06 (+3.0% from 102.0)
    panel.ohlcvw[0, 0, 0:5, 0] = 100.0
    panel.ohlcvw[0, 0, 5:19, 0] = 102.0
    panel.ohlcvw[0, 0, 19:, 0] = 105.06

    oc = compute_opportunity_ceiling(panel, nav_usd=100_000.0, max_weight=0.20, max_hold_minutes=10, rt_bps=2.0)
    slot = 20_000.0
    # Single best 10-bar trade is +3% (102 -> 105.06 => $600 gross, -$4 at 2bp RT = $596 net)
    assert oc["single_trade_0bp_gross"]["max_usd"] == pytest.approx(slot * 0.03, rel=1e-4)
    assert oc["single_trade_net"]["max_usd"] == pytest.approx(slot * (0.03 - 0.0002), rel=1e-4)
    # 2 non-overlapping 10-bar trades: +2% + +3% = 5% gross less 4bp = $992 net
    assert oc["two_trade_nonoverlap_net"]["max_usd"] == pytest.approx(slot * (0.05 - 0.0004), rel=1e-4)
    assert oc["single_trade_0bp_gross"]["days_ge_500"] == 1
    assert oc["diagnostic_only"] is True and oc["tradable_evidence"] is False


def test_harness_evaluator_and_adversarial_integration() -> None:
    sessions = tuple(xcals.get_calendar("XNYS").sessions_in_range("2022-06-10", "2022-09-02").strftime("%Y-%m-%d"))
    rng = np.random.default_rng(7)
    panel = _make_panel(sessions, ("NVDA", "TSLA", "QQQ"), num_bars=30, bar_minutes=1)
    for t in range(len(sessions)):
        # Give QQQ realistic small intraday variation so vol-matching in harness is non-degenerate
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
        ArmSpec(name="A1", panel="open-1m", mode="bar0", bar0_thr_bps=100.0, max_hold_min=15),
        ArmSpec(name="A2", panel="open-1m", mode="bar0", bar0_thr_bps=125.0, max_hold_min=10),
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


def test_cli_study_runner_end_to_end(tmp_path: Path) -> None:
    sessions = list(xcals.get_calendar("XNYS").sessions_in_range("2021-01-04", "2021-12-31").strftime("%Y-%m-%d"))
    t = len(sessions)
    syms_1m = ["NVDA", "TSLA", "META", "QQQ", "SPY"]
    syms_5m = ["NVDA", "TSLA", "META", "QQQ", "SPY"]
    open_px = np.full((t, 5), 100.0, dtype=np.float32)
    px_1m = np.full((t, 5, 120, 5), 100.0, dtype=np.float64)
    vol_1m = np.full((t, 5, 120), 20_000.0, dtype=np.float64)
    px_5m = np.full((t, 5, 78, 5), 100.0, dtype=np.float64)
    vol_5m = np.full((t, 5, 78), 20_000.0, dtype=np.float64)

    # Inject deterministic signals in both Discovery and Validation + non-constant SPY/QQQ closes
    for i in range(t):
        end_px = 100.0 * (1.0 + (0.0015 if i % 2 == 0 else -0.0015))
        px_5m[i, 3, -1, :] = end_px  # QQQ
        px_5m[i, 4, -1, :] = end_px * 1.0002  # SPY
        if i % 5 == 0:
            px_1m[i, 0, 0, :] = [100.0, 100.2, 98.2, 98.5, 99.0]
            px_1m[i, 0, 1:40, :] = [98.5, 100.0, 98.4, 99.5, 99.2]
            px_5m[i, 1, 2:10, :] = [97.5, 97.8, 97.2, 97.5, 97.5]
            px_5m[i, 1, 10:25, :] = [97.6, 99.2, 97.5, 99.0, 98.5]

    p1 = tmp_path / "open1m.npz"
    p5 = tmp_path / "core5m.npz"
    h1 = _write_npz(p1, sessions, syms_1m, np.full(t, 120, dtype=np.int16), open_px, px_1m, vol_1m)
    h5 = _write_npz(
        p5, sessions, syms_5m, np.full(t, 78, dtype=np.int16), open_px, px_5m, vol_5m, include_prev_close=False
    )

    out_dir = tmp_path / "out"
    rc = study_main(
        [
            "--open-1m",
            str(p1),
            "--open-1m-sha256",
            h1,
            "--core-5m",
            str(p5),
            "--core-5m-sha256",
            h5,
            "--out-dir",
            str(out_dir),
            "--discovery-end",
            "2021-06-30",
            "--validation-start",
            "2021-07-01",
            "--n-eff",
            "8",
        ]
    )
    assert rc == 0
    assert (out_dir / "freeze.json").exists()
    assert (out_dir / "study_results.json").exists()
    assert (out_dir / "summary.md").exists()

    report = json.loads((out_dir / "study_results.json").read_text())
    assert len(report["discovery"]["arms"]) == len(PRE_FROZEN_ARMS)
    assert len(report["validation"]["arms"]) == len(PRE_FROZEN_ARMS)
    assert report["causality_all_passed"] is True
    assert report["all_complete_net_available"] is True
    assert "ohlcvw" not in json.dumps(report)
