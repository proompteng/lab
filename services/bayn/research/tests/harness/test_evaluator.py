import itertools
import math
from dataclasses import replace
from functools import cache
from statistics import NormalDist

import exchange_calendars as xcals
import numpy as np
import pytest
from hypothesis import given
from hypothesis import strategies as st

from bayn_research.harness._inference import cscv_pbo, selection_statistics
from bayn_research.harness.evaluator import (
    COST_BPS,
    DailyGrid,
    ExecutionAudit,
    cost_grid,
    evaluate,
    risk_metrics,
    verify_cuda_device,
)


@cache
def _family_base():
    sessions = tuple(xcals.get_calendar("XNYS").sessions_in_range("2024-01-02", "2024-06-28").strftime("%Y-%m-%d"))
    t = len(sessions)
    rng = np.random.default_rng(43)
    r = rng.normal(0.001, 0.005, (t, 3))
    r[::2, 0] = 0
    r[1::3, 1] = 0
    b = rng.normal(0, 0.01, (t, 5))
    b[:, -1] = 0
    candidate_net = cost_grid(r, 2.0 * (r != 0))
    control_net = cost_grid(b, np.zeros_like(b))
    times = np.flatnonzero(r)
    weights = (r != 0)[:, :, None] * np.array([1, -2, 1])
    return sessions, candidate_net, control_net, times, weights


def family():
    sessions, candidate_net, control_net, times, weights = _family_base()
    candidates = DailyGrid(sessions, ("X", "Y", "Z"), {bp: arr.copy() for bp, arr in candidate_net.items()})
    controls = DailyGrid(
        sessions, ("v47", "W10-01", "SPY", "QQQ", "cash"), {bp: arr.copy() for bp, arr in control_net.items()}
    )
    audit = ExecutionAudit(0, 0, 3, times.copy(), (times + 1).copy(), (times + 2).copy())
    return (
        candidates,
        controls,
        dict(audit=audit, exposures=weights.copy(), sectors=["semis", "semis", "banks"], n_eff=200),
    )


def sharpe(x, axis=0):
    return x.mean(axis=axis) * math.sqrt(252) / x.std(axis=axis, ddof=1)


def test_identical_calendar_vol_match_overlap_and_throughput():
    candidates, controls, kwargs = family()
    result = evaluate(candidates, controls, reference="W10-01", **kwargs)
    assert result.elapsed_seconds > 0 and result.device == "cpu"
    assert result.elapsed_seconds * result.trial_sessions_per_second == pytest.approx(len(candidates.sessions) * 3 * 5)
    assert tuple(result.tiers) == (0.5, 1, 2, 3, 5)
    for bp, tier in result.tiers.items():
        r = candidates.net[bp]
        y = controls.net[bp]
        assert np.all(r[::2, 0] == 0)
        assert tier.metrics["sharpe"][0] == pytest.approx(sharpe(r[:, 0]))
        assert tier.metrics["sharpe"][0] != pytest.approx(sharpe(r[1::2, 0]))
        assert tier.metrics["active_sessions"][0] == len(r) // 2
        assert tier.active_overlap[0, 1] == pytest.approx(np.mean((r[:, 0] != 0) & (r[:, 1] != 0)))
        assert tier.correlation[0, 1] == pytest.approx(np.corrcoef(r.T)[0, 1])
        assert np.isnan(tier.correlation[:, -1]).all()
        for j, key in enumerate(controls.names[:-1]):
            comparison = tier.matched[key]
            matched = y[:, j, None] * comparison.multiplier
            np.testing.assert_allclose(matched.std(0), r.std(0))
            nav = np.vstack((np.ones(r.shape[1]), np.cumprod(1 + matched, 0)))
            dd = 1 - nav / np.maximum.accumulate(nav, 0)
            np.testing.assert_allclose(comparison.metrics["maxdd"], dd.max(0))
            np.testing.assert_allclose(comparison.metrics["volatility"], tier.metrics["volatility"][:3])
            np.testing.assert_allclose(comparison.incremental_sharpe, sharpe(r) - sharpe(matched))
            np.testing.assert_allclose(comparison.information_ratio, sharpe(r - matched))
        np.testing.assert_allclose(tier.matched["cash"].information_ratio, sharpe(r))
        np.testing.assert_array_equal(tier.matched["cash"].metrics["net"], 0)
        paired = selection_statistics(r, r - y[:, 1, None] * tier.matched["W10-01"].multiplier, n_eff=200)
        np.testing.assert_array_equal(tier.inference.family_max_p, paired.family_max_p)
    for name, expected in {
        "name_hhi": 0.375,
        "sector_hhi": 0.625,
        "max_name_share": 0.5,
        "max_sector_share": 0.75,
    }.items():
        np.testing.assert_allclose(result.concentration[name], expected)


@pytest.mark.parametrize(
    "override",
    [
        {"overnight_positions": 1},
        {"crypto_exposure": 1e-12},
        {"crypto_exposure": float("nan")},
        {"peak_active_iex_symbols": 11},
        {"peak_active_iex_symbols": -1},
        {"observed_at": [3], "decided_at": [2], "filled_at": [4]},
        {"observed_at": [1], "decided_at": [2], "filled_at": [2]},
        {"observed_at": [1.0], "decided_at": [float("nan")], "filled_at": [3.0]},
        {"observed_at": [], "decided_at": [], "filled_at": []},
    ],
)
def test_invariants_reject_before_scoring(override):
    candidates, controls, kwargs = family()
    kwargs["audit"] = replace(kwargs["audit"], **override)
    with pytest.raises(ValueError):
        evaluate(candidates, controls, **kwargs)


def test_bad_grid_not_silently_intersected():
    c, b, kw = family()
    with pytest.raises(ValueError, match="identical"):
        evaluate(c, replace(b, sessions=b.sessions[1:]), **kw)
    # Dropping an inactive session from both sides still invalidates the comparison.
    dates = c.sessions[:2] + c.sessions[3:]
    with pytest.raises(ValueError, match="complete"):
        evaluate(replace(c, sessions=dates), replace(b, sessions=dates), **kw)
    with pytest.raises(ValueError, match="grid"):
        evaluate(replace(c, net={1: c.net[1]}), b, **kw)
    with pytest.raises(ValueError, match="N_eff"):
        evaluate(c, b, **{**kw, "n_eff": 2})
    with pytest.raises(ValueError, match="limit"):
        evaluate(c, b, iex_limit=1, **kw)
    c.net[0.5][2, 1] = np.nan
    with pytest.raises(ValueError, match="finite"):
        evaluate(c, b, **kw)


def test_drawdown_first_day_duration_rolling_and_zero_days():
    r = np.zeros((25, 2))
    r[:4, 0] = [-0.1, 0, -0.1, 0.3]
    r[7:14, 0] = -0.05
    m = risk_metrics(r)
    nav = np.r_[1, (1 + r[:, 0]).cumprod()]
    dd = 1 - nav / np.maximum.accumulate(nav)
    assert m["maxdd"][0] == pytest.approx(1 - 0.95**7)
    assert m["max_drawdown_duration"][0] == 18
    assert m["ulcer_index"][0] == pytest.approx(np.sqrt(np.mean(dd[1:] ** 2)))
    assert m["calmar"][0] == pytest.approx((nav[-1] ** (252 / 25) - 1) / dd.max())
    assert m["sortino"][0] == pytest.approx(
        r[:, 0].mean() * math.sqrt(252) / math.sqrt((0.1**2 * 2 + 0.05**2 * 7) / 25)
    )
    assert m["worst_1d_drawdown"][0] == pytest.approx(0.1)
    assert m["worst_5d_drawdown"][0] == pytest.approx(1 - 0.95**5)
    assert m["worst_20d_drawdown"][0] == pytest.approx(1 - 0.95**7)
    assert m["sharpe"][1] == m["maxdd"][1] == m["max_drawdown_duration"][1] == 0
    assert np.isnan(m["calmar"][1])
    with pytest.raises(ValueError, match="solvent"):
        risk_metrics([[-1], [0]])


@given(st.lists(st.integers(-100, 100), min_size=3, max_size=201))
def test_exact_empirical_tail_mass(returns):
    r = np.array(returns, dtype=np.float64) / 1000
    m = risk_metrics(r[:, None])
    # Replicate each observation 100 times, then take the exact worst 5% or 1%.
    losses = np.repeat(np.sort(-r), 100)
    for confidence in (95, 99):
        assert m[f"cvar_{confidence}"][0] == pytest.approx(losses[-len(r) * (100 - confidence) :].mean())
    assert m["cvar_99"][0] >= m["cvar_95"][0] - 1e-14


def test_deflated_sharpe_uses_cumulative_trials_and_non_normal_moments():
    r = np.column_stack((np.tile([0, 0.02, -0.01, 0.005, 0.01, -0.03, 0.05], 10), np.tile([0.02, -0.01], 35)))
    deflated = selection_statistics(r, r, n_eff=900, trial_daily_sharpe_std=0.09, groups=4)
    normal = NormalDist()
    sr0 = 0.09 * (
        (1 - np.euler_gamma) * normal.inv_cdf(1 - 1 / 900) + np.euler_gamma * normal.inv_cdf(1 - 1 / (900 * math.e))
    )
    x = r[:, 0]
    sr = x.mean() / x.std(ddof=1)
    z = (x - x.mean()) / x.std()
    denom = 1 - (z**3).mean() * sr + ((z**4).mean() - 1) * sr**2 / 4
    expected = normal.cdf((sr - sr0) * math.sqrt((len(x) - 1) / denom))
    assert deflated.dsr[0] == pytest.approx(expected, abs=1e-12)
    assert deflated.dsr[0] < selection_statistics(r, r, n_eff=2, trial_daily_sharpe_std=0.09, groups=4).dsr[0]
    locked = selection_statistics(r[:, :1], r[:, :1], n_eff=900, trial_daily_sharpe_std=0.09)
    assert locked.pbo is None and locked.dsr[0] == pytest.approx(expected)
    with pytest.raises(ValueError, match="dispersion"):
        selection_statistics(r[:, :1], r[:, :1], n_eff=900)


@cache
def _independent_cscv_splits(n: int, group_count: int, purge: int, embargo: int):
    groups = np.array_split(np.arange(n), group_count)
    splits = []
    for halves in itertools.combinations(groups, group_count // 2):
        test = np.concatenate(halves)
        train = np.array([i for i in range(n) if not any(j - purge <= i <= j + embargo for j in test)], dtype=int)
        splits.append((train, test))
    return tuple(splits)


@given(st.integers(0, 1000), st.integers(0, 3), st.integers(0, 3))
def test_purged_cscv_matches_independent_enumeration(seed, purge, embargo):
    r = np.random.default_rng(seed).normal(0, 0.01, (51, 5))
    failures = []
    for train, test in _independent_cscv_splits(len(r), 6, purge, embargo):
        winner = sharpe(r[train]).argmax()
        oos = sharpe(r[test])
        failures.append(oos[winner] <= np.median(oos))
    assert cscv_pbo(r, groups=6, purge=purge, embargo=embargo) == np.mean(failures)
    assert cscv_pbo(np.zeros((51, 3)), groups=6, purge=purge, embargo=embargo) == 1


def test_full_resampling_matches_literal_tapes():
    r = np.random.default_rng(83).normal(0.001, 0.015, (23, 4))
    diff = r - np.linspace(-0.004, 0.005, len(r))[:, None]
    stats = selection_statistics(r, diff, n_eff=5, groups=4, purge=1, embargo=1, seed=43)
    boot_rng, sign_rng = (np.random.default_rng(s) for s in np.random.SeedSequence(43).spawn(2))
    starts = boot_rng.integers(23, size=(10000, 5))
    tapes = ((starts[:, :, None] + np.arange(5)) % 23).reshape(10000, -1)[:, :23]
    boot = sharpe(r[tapes], axis=1)
    np.testing.assert_allclose(stats.bootstrap_sharpe_ci, np.quantile(boot, [0.025, 0.5, 0.975], axis=0))
    np.testing.assert_allclose(stats.bootstrap_prob_positive, (boot > 0).mean(0))
    centered = (diff[tapes].mean(1) - diff.mean(0)).max(1)
    assert stats.white_p == pytest.approx((1 + (centered >= diff.mean(0).max()).sum()) / 10001)
    signs = np.repeat(sign_rng.integers(2, size=(10000, 5)) * 2 - 1, 5, axis=1)[:, :23]
    null = sharpe(signs[:, :, None] * diff, axis=1)
    scores = sharpe(diff)
    last = 0
    for j in np.argsort(-scores):
        cutoff = scores[j] - 1e-12
        assert stats.family_max_p[j] == pytest.approx((1 + (null.max(1) >= cutoff).sum()) / 10001)
        remaining = null[:, scores <= scores[j]]
        last = max(last, (1 + (remaining.max(1) >= cutoff).sum()) / 10001)
        assert stats.romano_wolf_p[j] == pytest.approx(last)


def test_cuda_never_claimed_on_cpu():
    with pytest.raises(RuntimeError):
        verify_cuda_device("cpu")


def test_cuda_namespace_alone_does_not_prove_a_cuda_build(monkeypatch):
    torch = pytest.importorskip("torch")
    monkeypatch.setattr(torch.version, "cuda", None)
    monkeypatch.setattr(torch.cuda, "is_available", lambda: True)
    monkeypatch.setattr(torch, "arange", lambda *a, **kw: pytest.fail("unverified accelerator"))
    with pytest.raises(RuntimeError, match="no CPU fallback"):
        verify_cuda_device()


def test_torch_matrix_kernel_parity_on_cpu():
    torch = pytest.importorskip("torch")
    c, b, kw = family()
    t = replace(c, net={bp: torch.from_numpy(c.net[bp]) for bp in COST_BPS})
    numpy = evaluate(c, b, **kw)
    backend = evaluate(t, b, **kw)
    for bp in COST_BPS:
        left, right = numpy.tiers[bp].inference, backend.tiers[bp].inference
        np.testing.assert_allclose(left.bootstrap_sharpe_ci, right.bootstrap_sharpe_ci, atol=1e-12)
        np.testing.assert_array_equal(left.family_max_p, right.family_max_p)
        assert left.pbo == right.pbo and left.white_p == right.white_p


def test_cost_grid_matches_existing_intraday_turnover_and_pbo():
    torch = pytest.importorskip("torch")
    from bayn_research.intraday import gates
    from bayn_research.intraday.dataset import Panel

    # Reversals, a resize, a final liquidation and an entirely inactive day.
    marks = torch.tensor([[[10, 11, 12, 9]], [[9, 10, 11, 12]]], dtype=torch.float64)
    data = Panel(
        ("2024-01-02", "2024-01-03"),
        ("SPY",),
        torch.tensor([4, 4]),
        marks[..., 0],
        marks[..., None].expand(-1, -1, -1, 5),
        torch.ones_like(marks),
        "a" * 64,
    )
    replay = gates.evaluate(data, torch.tensor([[[0.5, -0.25, -0.5, 0]], [[0, 0, 0, 0]]]))
    gross = (1 + 0.5 * (12 / 11 - 1)) * (1 - 0.25 * (9 / 12 - 1)) - 1
    grid = cost_grid([[gross], [0.0]], replay.daily_turnover[:, None])
    for bp in gates.COST_BPS:
        np.testing.assert_allclose(grid[bp][:, 0], replay.net_returns[bp])
    np.testing.assert_allclose(grid[0.5][:, 0], [gross - 0.5 * 2 / 20_000, 0])
    family_returns = np.random.default_rng(731).normal(size=(157, 6))
    pbo = cscv_pbo(family_returns, groups=10, purge=5, embargo=5)
    assert pbo == gates.cscv_pbo(torch.from_numpy(family_returns.T))


def test_all_cash_family_is_not_selection_evidence():
    x = np.zeros((100, 3))
    stats = selection_statistics(x, x, n_eff=50)
    assert stats.dsr == (None, None, None)
    assert stats.white_p == stats.pbo == 1.0
    assert (stats.family_max_p == 1).all()
    assert (stats.romano_wolf_p == 1).all()
    assert stats.draws == 10_000 and stats.block == 5
