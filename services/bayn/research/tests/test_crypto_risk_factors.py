from dataclasses import replace

import numpy as np
import pytest

from bayn_research.models.crypto_risk_factors import (
    COSTS,
    DEV_CUTOFF,
    ONE_DAY,
    Tape,
    Trial,
    _fold_sharpes,
    _ranks,
    _validate_tape,
    _vetoes,
    aims_for,
    audit_causality,
    features,
    load_dev,
    paired_sessions,
    registered_grid,
    replay,
)
from bayn_research.validation.cpcv import annualized_sharpe, generate_cpcv_splits


@pytest.fixture(scope="module")
def torch():
    module = pytest.importorskip("torch")
    before = module.get_num_threads()
    module.set_num_threads(1)
    yield module
    module.set_num_threads(before)


@pytest.fixture
def tape():
    dates = np.arange("2022-01-01", "2022-07-01", dtype="datetime64[D]")
    rng = np.random.default_rng(21)
    returns = rng.normal([0.002, 0.002, 0.009, 0.005, -0.002, 0.001], 0.012, (len(dates), 6))
    c = 100 * np.cumprod(1 + returns, axis=0)
    o = np.vstack([np.full((1, 6), 100), c[:-1]])
    v = rng.uniform(900, 10_000, c.shape)
    bars = np.stack((o, 1.012 * np.maximum(o, c), 0.99 * np.minimum(o, c), c, v, (c + o) / 2), axis=-1)
    aux = rng.normal(0, [0.0003, 0.002, 0.04, 0.01, 0.01, 0.01], bars.shape)
    bars[:69, 2, :] = np.nan
    bars[119, 2, :] = np.nan
    return Tape(dates, ("BTC", "ETH", "SOL", "LINK", "DOGE", "UNI"), bars, aux)


@pytest.mark.parametrize("field", ["public_dates", "alpaca_dates", "baseline_dates"])
def test_dev_pack_rejects_each_post_cutoff_date_source_before_loading_bars(tmp_path, field):
    artifact = tmp_path / "bad.npz"
    safe = np.array([DEV_CUTOFF - ONE_DAY, DEV_CUTOFF])
    fields = {name: safe for name in ("public_dates", "alpaca_dates", "baseline_dates")}
    fields[field] = np.array([DEV_CUTOFF, DEV_CUTOFF + ONE_DAY])
    np.savez(artifact, **fields, baseline_returns=np.zeros((2, 2)))
    with pytest.raises(ValueError, match="no later than 2023-12-29"):
        load_dev(artifact)


def test_invalid_or_partially_observed_bar_is_not_admitted(tape):
    _validate_tape(tape)
    broken = tape.bars.copy()
    broken[1, 2, 1] = 100
    with pytest.raises(ValueError, match="partial daily bar"):
        _validate_tape(replace(tape, bars=broken))
    broken = tape.bars.copy()
    broken[44, 0, 3] = -20
    with pytest.raises(ValueError, match="invalid OHLCV"):
        _validate_tape(replace(tape, bars=broken))


def test_bitwise_causality_for_all_candidates_and_replay(tape, torch):
    audit = audit_causality(tape, registered_grid(), "cpu")
    assert audit == {"bitwise": True, "trials": len(registered_grid()), "cut": "2022-04-01"}


def test_listing_calendar_risk_bounds_and_beta_hedge(tape, torch):
    grid = registered_grid()
    assert len({trial.name for trial in grid}) == len(grid)
    data = features(tape, "cpu")
    meaningful = []
    for trial in grid:
        aim = aims_for(data, trial)
        # SOL aux observations existed before this tape's listing. Neither they nor later prices may qualify it.
        assert not torch.count_nonzero(aim[:98, 2])
        assert not torch.count_nonzero(aim[119:149, 2])
        assert ((aim.abs() * data.sigma.nan_to_num(nan=0)).sum(1) <= trial.target_pct / 100 + 1e-12).all()
        assert (aim.abs().sum(1) <= 0.95 + 1e-12).all()
        if trial.hedged:
            modeled_beta = (aim * data.beta.nan_to_num(nan=0)).sum(1)
            torch.testing.assert_close(modeled_beta, torch.zeros_like(modeled_beta), rtol=0, atol=1e-12)
            meaningful.append(bool((aim[:, 2] < 0).any() or (aim[:, 2] > 0).any()))
        else:
            assert (aim >= 0).all()
            assert not torch.count_nonzero(aim[data.market[trial.horizon][:, 0] <= 0])
    assert any(meaningful)
    assert torch.count_nonzero(aims_for(data, Trial("cmom"))[98:, 2])


def test_tied_rates_and_unavailable_derivatives_do_not_manufacture_carry(tape, torch):
    values = torch.tensor([[1.0, 1.0, 5.0, torch.nan], [2.0, 2.0, 2.0, torch.nan]])
    torch.testing.assert_close(
        _ranks(values), torch.tensor([[-0.5, -0.5, 1, torch.nan], [0, 0, 0, torch.nan]]), equal_nan=True
    )
    absent = tape.aux.copy()
    absent[..., :3] = np.nan
    feat = features(replace(tape, aux=absent), "cpu")
    base = aims_for(feat, Trial("trend"))
    assert torch.count_nonzero(base)
    for mode in ("funding_filter", "term_filter", "funding_term"):
        assert torch.equal(aims_for(feat, Trial(mode)), base)
    for mode in ("funding_carry", "perp_basis"):
        for hedged in (False, True):
            assert not torch.count_nonzero(aims_for(feat, Trial(mode, hedged=hedged)))


def test_next_open_cost_drag_and_execution_lag(torch):
    dates = np.arange("2022-01-01", "2022-01-06", dtype="datetime64[D]")
    prices = np.array([100.0, 120, 120, 120, 120])
    bars = np.repeat(prices[:, None, None], 6, axis=-1)
    tape = Tape(dates, ("BTC",), bars, np.full_like(bars, np.nan))
    trials = (Trial("cmom"), Trial("lead"), Trial("trend"))
    aims = torch.tensor([0.5, 0.5, 0.01], dtype=torch.float64)[:, None, None].repeat(1, len(dates), 1)
    now = replay(tape, aims, trials)
    lagged = replay(tape, aims, trials, lag=2)
    np.testing.assert_allclose(now.turnover[:2, 0, 1], np.array([12, 10]) / 365)
    np.testing.assert_allclose(now.returns[0, :, 1], -(12 / 365) * np.asarray(COSTS) / 10_000, atol=1e-15)
    assert not torch.count_nonzero(now.turnover[2])  # band avoids micro-rebalances
    assert not torch.count_nonzero(lagged.returns[..., :2])
    assert (now.turnover[:2].mean(dim=-1) * 365 <= torch.tensor([[12], [10]])).all()
    assert (now.returns[0, :-1].add(1).prod(dim=-1) > now.returns[0, 1:].add(1).prod(dim=-1)).all()
    torch.testing.assert_close(
        now.fees, now.turnover * (torch.tensor(COSTS, dtype=torch.float64)[None, :, None] / 10_000)
    )


def test_stale_inventory_defers_trades_and_realizes_full_gap_at_next_quote(torch):
    dates = np.arange("2022-01-01", "2022-01-05", dtype="datetime64[D]")
    bars = np.repeat(np.array([100.0, 100, np.nan, 120])[:, None, None], 6, axis=-1)
    tape = Tape(dates, ("BTC",), bars, np.full_like(bars, np.nan))
    trial = (Trial("cmom"),)
    aim = torch.tensor([[[0.5], [0.0], [0.0], [0.0]]], dtype=torch.float64)
    run = replay(tape, aim, trial)
    assert run.stale[0, 0].tolist() == [False, False, True, False]
    assert run.turnover[0, 0, 2] == 0
    assert run.returns[0, 0, 2] == 0
    assert run.returns[0, 0, 3] > 0.006


def test_calendar_alignment_compounds_weekend_and_excludes_same_date_close():
    dates = np.arange("2022-01-27", "2022-02-02", dtype="datetime64[D]")
    returns = np.array([0.99, 0.02, -0.03, 0.04, 0.01, 0.70])
    sessions = np.array(["2022-01-28", "2022-01-31", "2022-02-01"], dtype="datetime64[D]")
    baseline = np.arange(6).reshape(3, 2)
    aligned, paired = paired_sessions(dates, returns, sessions, baseline)
    np.testing.assert_allclose(aligned, [(1.02 * 0.97 * 1.04) - 1, 0.01])
    np.testing.assert_array_equal(paired, baseline[1:])


def test_vectorized_cpcv_matches_sequential_sharpe(torch):
    r = np.random.default_rng(10).normal(size=(2, 3, 250))
    splits = generate_cpcv_splits(250, n_groups=6, k_test_groups=3, purge_sessions=20, embargo_sessions=5)
    assert len(splits) == 20
    masks = np.zeros((20, r.shape[-1]), dtype=bool)
    for split in splits:
        masks[split.split_id, split.train_indices] = True
    observed = _fold_sharpes(torch.from_numpy(r), masks)
    expected = [[[annualized_sharpe(x[mask], annual_sessions=365) for x in book] for book in r] for mask in masks]
    np.testing.assert_allclose(observed, expected, atol=1e-12)


def test_dev_veto_boundaries():
    row = {
        "spec": {"hedged": False},
        "costs": {"15": {"sharpe": 1.0}, "25": {"sharpe": 0.85, "annual_turnover": 12}},
        "dsr": 0.01,
        "passing_splits": 16,
        "correlation_25bp": {"B0": 0.199, "MacroV3": -0.199},
        "turnover_limit": 12,
        "yearly_25bp": {"2022": {"maxDrawdown": 0.199}},
        "stress_25bp": {"ex_BTC": {"sharpe": 0.01, "maxDrawdown": 0.199}},
    }
    assert not _vetoes(row, 0.249, 20)
    assert _vetoes(row, 0.25, 20) == ["PBO"]
    assert _vetoes(row, 0.20, 19) == ["PBO"]
    row["correlation_25bp"]["B0"] = -0.20
    row["yearly_25bp"]["2022"]["maxDrawdown"] = 0.20
    row["stress_25bp"]["ex_BTC"]["sharpe"] = 0
    assert _vetoes(row, 0.20, 20) == ["rho_B0", "2022_MaxDD", "ex_BTC"]
