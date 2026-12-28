"""Unit tests for bayn_research.jev.alloc_edge_study (synthetic fixtures only)."""

from __future__ import annotations

import numpy as np
import pytest

from bayn_research.jev.alloc_edge_study import (
    _project_weighted_box_simplex,
    _vol_parity_split,
    causal_shrunk_covariance,
    compute_wave_allocation,
    solve_alloc_edge_qp,
)
from bayn_research.jev.xenon_unseen_regime import XENON_CANDIDATE_SYMBOLS, XenonPlannedEnterOrder


def _make_hist(seed: int = 42, n_days: int = 20) -> tuple[list[list[float]], list[list[float]]]:
    rng = np.random.default_rng(seed)
    n_sym = len(XENON_CANDIDATE_SYMBOLS)
    prices = np.full(n_sym, 100.0)
    closes: list[list[float]] = []
    ranges: list[list[float]] = []
    nvda_i = XENON_CANDIDATE_SYMBOLS.index("NVDA")
    smh_i = XENON_CANDIDATE_SYMBOLS.index("SMH")
    qqq_i = XENON_CANDIDATE_SYMBOLS.index("QQQ")
    for _ in range(n_days):
        common = rng.normal(0.0, 0.012)
        rets = rng.normal(0.0, 0.008, size=n_sym)
        rets[qqq_i] = common * 0.8 + rng.normal(0.0, 0.002)
        rets[smh_i] = common * 1.15 + rng.normal(0.0, 0.0025)
        rets[nvda_i] = common * 1.4 + rng.normal(0.0, 0.007)
        prices = prices * (1.0 + rets)
        closes.append(prices.tolist())
        r_bps = np.full(n_sym, 200.0)
        r_bps[qqq_i] = 120.0
        r_bps[smh_i] = 240.0
        r_bps[nvda_i] = 360.0
        ranges.append(r_bps.tolist())
    return closes, ranges


def _make_order(symbol: str, side: str, notional_usd: float, tag: str, hold: int = 149) -> XenonPlannedEnterOrder:
    return XenonPlannedEnterOrder(
        action="ENTER",
        symbol=symbol,
        side=side,  # type: ignore[arg-type]
        notional_usd=notional_usd,
        stop_price=98.5 if side == "LONG" else 101.5,
        max_hold_minutes=hold,
        tag=tag,
    )


def test_causal_shrunk_covariance_symmetry_psd_and_floor() -> None:
    closes, ranges = _make_hist()
    cov, atr_vec = causal_shrunk_covariance(closes, ranges, ["NVDA", "SMH", "QQQ"], shrinkage=0.25)
    assert cov.shape == (3, 3)
    assert np.allclose(cov, cov.T)
    assert float(np.min(np.linalg.eigvalsh(cov))) >= 1e-10
    assert np.all(atr_vec >= 0.005)
    # SMH/QQQ correlation should be high on synthetic common-factor panel
    corr_smh_qqq = cov[1, 2] / np.sqrt(cov[1, 1] * cov[2, 2])
    assert corr_smh_qqq > 0.5


def test_causal_shrunk_covariance_fallback_with_short_history() -> None:
    cov, atr_vec = causal_shrunk_covariance([], [], ["NVDA", "QQQ"], shrinkage=0.25)
    assert cov.shape == (2, 2)
    assert np.allclose(cov, np.diag(atr_vec**2))


def test_project_weighted_box_simplex_respects_collateral_and_box() -> None:
    v = np.array([50_000.0, 50_000.0])
    w = np.array([1.0, 1.5])
    upper = np.array([36_000.0, 36_000.0])
    budget = 60_000.0
    proj = _project_weighted_box_simplex(v, w, upper, budget)
    assert np.all(proj >= 0.0)
    assert np.all(proj <= upper + 1e-9)
    assert float(w @ proj) <= budget + 1e-6


def test_qp_enforces_budget_tob_risk_and_cash_hurdle() -> None:
    closes, ranges = _make_hist()
    cov, _atr = causal_shrunk_covariance(closes, ranges, ["NVDA", "SMH", "QQQ"], shrinkage=0.25)
    # Zero/negative net edge chooses Cash (Option 0)
    alloc0, reason0 = solve_alloc_edge_qp([-0.0005, -0.0002, 0.0], cov, [36_000, 36_000, 45_000], [1, 1, 1], 80_000)
    assert np.allclose(alloc0, 0.0)
    assert reason0 == "CASH_HURDLE"

    # Tight TOB cap on SMH reallocates remaining budget to deeper NVDA/QQQ
    alloc, _reason = solve_alloc_edge_qp(
        [0.0020, 0.0012, 0.0018],
        cov,
        [36_000.0, 12_000.0, 45_000.0],
        [1.0, 1.0, 1.0],
        75_000.0,
        gamma=10.0,
        stop_fracs=[0.015, 0.015, 0.015],
        max_risk_usd=1_000.0,
    )
    assert alloc[1] <= 12_000.0 + 1e-6
    assert float(np.sum(alloc)) <= 75_000.0 + 1e-6
    assert float(np.sum(alloc) * 0.015) <= 1_000.0 + 1e-6
    assert all(x == 0.0 or x >= 3_000.0 for x in alloc)


def test_vol_parity_split_respects_caps_and_inverse_vol() -> None:
    atr = np.array([0.04, 0.02])
    split = _vol_parity_split([0, 1], atr, 42_000.0, [36_000.0, 36_000.0])
    assert split[1] > split[0]
    assert pytest.approx(split[0] + split[1], abs=1e-6) == 42_000.0
    assert split[1] <= 36_000.0 + 1e-6


def test_wave_allocation_cash_hurdle_and_tob_clip_accounting() -> None:
    closes, ranges = _make_hist()
    enters = [
        _make_order("NVDA", "LONG", 30_000.0, "P2_MID_SEMI"),
        _make_order("SMH", "LONG", 30_000.0, "P2_MID_SEMI"),
        _make_order("QQQ", "LONG", 30_000.0, "P2_MID_ETF"),
    ]
    # Weak P2 signal triggers Cash-as-Option-0 under M3
    alloc_m3, _clips, binding = compute_wave_allocation(
        arm="M3_ALLOC_EDGE_CASH_QP",
        enters=enters,
        equity_usd=93_005.28,
        avail_cash_usd=93_005.28,
        remaining_risk_usd=3_487.70,
        hist_closes=closes,
        hist_ranges=ranges,
        rq_bps=8.0,
        benchmark_atr10_bps=120.0,
        macro_bps=0.0,
        signal_minute=180,
        p2_baskets_done=0,
    )
    assert alloc_m3 == [0.0, 0.0, 0.0]
    assert binding == "CASH_HURDLE"

    # M2 allocates inside 8% reserve and honors live TOB cap on SMH ($17,855)
    alloc_m2, clips_m2, _ = compute_wave_allocation(
        arm="M2_CORR_MDP_ALLOC",
        enters=enters,
        equity_usd=93_005.28,
        avail_cash_usd=93_005.28,
        remaining_risk_usd=3_487.70,
        hist_closes=closes,
        hist_ranges=ranges,
        rq_bps=40.0,
        benchmark_atr10_bps=120.0,
        macro_bps=0.0,
        signal_minute=180,
        p2_baskets_done=0,
        tob_depth_usd={"NVDA": 28_000.0, "SMH": 17_855.0, "QQQ": 180_000.0},
    )
    assert clips_m2 == 2
    assert alloc_m2[0] <= 28_000.0 + 1e-6
    assert alloc_m2[1] <= 17_855.0 + 1e-6
    assert sum(alloc_m2) <= 0.92 * 93_005.28 + 1e-6


def test_projection_brackets_unclamped_candidate() -> None:
    proj = _project_weighted_box_simplex(
        np.array([100.0, 100.0]),
        np.array([1.0, 1.0]),
        np.array([1.0, 1.0]),
        1.0,
    )
    assert np.allclose(proj, np.array([0.5, 0.5]), atol=1e-6)


def test_non_qp_f3_and_f1_enforce_collateral_and_risk_limits() -> None:
    closes, ranges = _make_hist()
    equity = 93_005.28
    reserve = 0.92 * equity
    risk_cap = 0.0375 * equity
    f3_enters = [
        _make_order("NVDA", "LONG", 21_000.0, "F3_W1A_LONG"),
        _make_order("AVGO", "LONG", 21_000.0, "F3_W1A_LONG"),
        _make_order("INTC", "SHORT", 21_000.0, "F3_W1A_SHORT"),
        _make_order("SMH", "SHORT", 21_000.0, "F3_W1A_SHORT"),
    ]
    for arm in ("M1_INV_VOL_PARITY", "M2_CORR_MDP_ALLOC", "M3_ALLOC_EDGE_CASH_QP"):
        alloc, _clips, _bnd = compute_wave_allocation(
            arm=arm,
            enters=f3_enters,
            equity_usd=equity,
            avail_cash_usd=equity,
            remaining_risk_usd=risk_cap,
            hist_closes=closes,
            hist_ranges=ranges,
            rq_bps=0.0,
            benchmark_atr10_bps=120.0,
            macro_bps=0.0,
            signal_minute=1,
            p2_baskets_done=0,
        )
        cash_used = sum(a * (1.5 if o.side == "SHORT" else 1.0) for a, o in zip(alloc, f3_enters, strict=True))
        risk_used = sum(a * 0.03 for a in alloc)
        assert cash_used <= reserve + 1e-6
        assert risk_used <= risk_cap + 1e-6


def test_summarize_panel_handles_empty_complete_sessions() -> None:
    from bayn_research.jev.alloc_edge_study import ARM_NAMES, AllocArmResult, _summarize_panel

    empty_results = {
        arm: AllocArmResult(
            arm=arm,
            dates=("2026-11-16",),
            daily_gross={"2026-11-16": 0.0},
            daily_fees={"2026-11-16": 0.0},
            daily_turnover={"2026-11-16": 0.0},
            daily_peak_util={"2026-11-16": 0.0},
            daily_peak_gross_util={"2026-11-16": 0.0},
            daily_peak_p2_util={"2026-11-16": 0.0},
            trades=(),
            tob_clips=0,
            cash_hurdle_skips=0,
            incomplete_sessions=("2026-11-16",),
        )
        for arm in ARM_NAMES
    }
    summary = _summarize_panel("EMPTY_PANEL", empty_results)
    assert summary["commonCompleteSessions"] == 0
    assert summary["arms"]["M0_CURRENT_WATERFALL"]["costStressBps"]["3"] is None


def test_qp_projects_onto_risk_constraint_optimally() -> None:
    # Exact Codex counterexample: optimal feasible allocation concentrates on higher-mu leg [$20k, $0].
    alloc, binding = solve_alloc_edge_qp(
        mu_net=[0.007, 0.003],
        signed_cov=np.diag([0.0004, 0.0004]),
        caps=[36_000.0, 36_000.0],
        budget_weights=[1.0, 1.0],
        total_budget=85_000.0,
        gamma=18.0,
        stop_fracs=[0.015, 0.015],
        max_risk_usd=300.0,
    )
    assert binding == "RISK_BUDGET"
    assert alloc[0] > 19_000.0
    assert alloc[1] < 1_000.0
    assert 0.015 * float(np.sum(alloc)) <= 300.0 + 1e-6


def test_f3_and_f1_preserve_topology_after_pruning() -> None:
    closes, ranges = _make_hist()
    equity = 93_005.28
    risk_cap = 0.0375 * equity
    f3_enters = [
        _make_order("NVDA", "LONG", 21_000.0, "F3_W1A_LONG"),
        _make_order("SMH", "SHORT", 21_000.0, "F3_W1A_SHORT"),
    ]
    alloc_f3, _clips, _bnd = compute_wave_allocation(
        arm="M2_CORR_MDP_ALLOC",
        enters=f3_enters,
        equity_usd=equity,
        avail_cash_usd=equity,
        remaining_risk_usd=risk_cap,
        hist_closes=closes,
        hist_ranges=ranges,
        rq_bps=0.0,
        benchmark_atr10_bps=120.0,
        macro_bps=0.0,
        signal_minute=1,
        p2_baskets_done=0,
        tob_depth_usd={"SMH": 1_000.0},
    )
    assert alloc_f3 == [0.0, 0.0]

    f1_enters = [
        _make_order("AAPL", "SHORT", 36_000.0, "F1_MEGA_HEDGE"),
        _make_order("NVDA", "LONG", 36_000.0, "F1_DIR_SEMI"),
    ]
    alloc_f1, _clips, _bnd = compute_wave_allocation(
        arm="M2_CORR_MDP_ALLOC",
        enters=f1_enters,
        equity_usd=equity,
        avail_cash_usd=equity,
        remaining_risk_usd=risk_cap,
        hist_closes=closes,
        hist_ranges=ranges,
        rq_bps=0.0,
        benchmark_atr10_bps=120.0,
        macro_bps=40.0,
        signal_minute=1,
        p2_baskets_done=0,
        tob_depth_usd={"NVDA": 1_000.0},
    )
    assert alloc_f1 == [0.0, 0.0]
