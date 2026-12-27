from __future__ import annotations

import numpy as np
import pytest

from bayn_research.data.dev_cube import HoldoutLeakageError


@pytest.fixture(scope="module")
def study():
    torch = pytest.importorskip("torch")
    from bayn_research.models import deep_statarb_cost_aware

    before = torch.get_num_threads()
    torch.set_num_threads(1)
    yield deep_statarb_cost_aware, torch
    torch.set_num_threads(before)


def test_dev_load_refuses_a_holdout_date_anywhere_before_using_panel(study, tmp_path) -> None:
    alpha, _ = study
    source = tmp_path / "mixed.npz"
    np.savez(
        source,
        dates=np.array(["2023-12-28", "2024-01-02", "2023-12-29"]),
        symbols=np.array(["A"]),
        bars=np.zeros((3, 1, 4)),
        baseline=np.zeros((2, 3, 2)),
    )
    with pytest.raises(HoldoutLeakageError, match="2024-01-02"):
        alpha.load_dev(source)


def test_seasonal_channels_use_only_completed_months_and_exact_anniversaries(study) -> None:
    alpha, _ = study
    dates = np.array(["2016-01-04", "2016-01-05", "2016-02-01", "2017-01-03", "2018-01-02", "2021-01-04", "2021-01-05"])
    daily = np.array([[1.0, 1.0], [2.0, np.nan], [0.5, 0.4], [5.0, 6.0], [7.0, 8.0], [50.0, 50.0], [60.0, 60.0]])
    features = alpha.seasonal_features(dates, daily)
    assert features[3, 0, 0] == 3.0
    assert np.isnan(features[3, 1, 0])  # No partial-month return from the one available bar.
    assert features[3, 0, -1] == 2.5
    np.testing.assert_array_equal(features[-1, 0, :5], [np.nan, np.nan, 7.0, 5.0, 3.0])
    np.testing.assert_array_equal(features[-1, 0, -2:], [0.5, 4.5])
    np.testing.assert_array_equal(features[-2], features[-1])
    np.testing.assert_array_equal(features[:-1], alpha.seasonal_features(dates[:-1], daily[:-1]))


def test_inverse_vol_projection_caps_and_neutralizes_with_top_names_removed(study) -> None:
    alpha, torch = study
    device = torch.device("cpu")
    vol = np.array([[0.10, 0.20, 0.25, 0.40, 0.50, 0.85]])
    load = np.array([[[-0.4], [0.5], [-0.6], [0.1], [0.2], [0.7]]])
    allowed = np.ones_like(vol, dtype=bool)
    projection = alpha.make_projection(load, vol, allowed, device)
    score = torch.tensor([[2.0, 1.0, 3.0, -1.0, 1.0, -2.0]], requires_grad=True)
    weights = projection.weights(score)
    np.testing.assert_array_equal(projection.inverse_vol.numpy(), 1 / vol)
    assert weights.abs().sum() > 0.03
    for excluded in (0, 1, 3):
        top = np.argsort(-np.abs(weights.detach().numpy()[0]) * vol[0], kind="stable")[:excluded] if excluded else []
        mask = allowed.copy()
        mask[:, top] = False
        w = alpha.make_projection(load, vol, mask, device).weights(score)
        assert torch.count_nonzero(w[:, top]) == 0
        assert w.abs().max() <= 0.03 + 1e-12
        assert w.abs().sum() <= 1
        assert abs(w.sum()) < 1e-12
        assert (w[:, :, None] * torch.from_numpy(load)).sum(1).abs().max() < 1e-12
        assert torch.count_nonzero(w) != 0
    (weights * torch.arange(weights.shape[1])).sum().backward()
    assert score.grad is not None and torch.count_nonzero(score.grad) != 0


def test_cost_objective_prices_lagged_fills_l1_and_calendar_borrow_with_gradient(study) -> None:
    alpha, torch = study
    device = torch.device("cpu")
    opens = np.array([[100.0, 100.0], [200.0, 90.0], [250.0, 100.0], [240.0, 95.0], [210.0, 110.0]])
    dates = np.array(["2023-12-18", "2023-12-19", "2023-12-20", "2023-12-22", "2023-12-26"])
    labels, days = alpha.open_labels(opens[:, :, None], dates, device)
    np.testing.assert_allclose(labels[0], [0.25, 100.0 / 90.0 - 1])  # No close(t) or open(t) fill.
    weights = torch.tensor([[0.2, -0.2], [0.1, -0.1], [-0.3, 0.3]], dtype=torch.float64, requires_grad=True)
    terms = alpha.portfolio_terms(weights, labels, days)
    first_gross = 0.2 * (0.25 - (100.0 / 90.0 - 1))
    pretrade = np.array([0.2 * 1.25, -0.2 * 100.0 / 90.0]) / (1 + first_gross)
    assert float(terms.gross[0].detach()) == pytest.approx(first_gross)
    assert float(terms.traded[1].detach()) == pytest.approx(abs(np.array([0.1, -0.1]) - pretrade).sum())
    np.testing.assert_allclose(terms.borrow.detach(), np.array([0.2, 0.2, 1.2]) * 0.005 / 365)
    np.testing.assert_allclose((terms.net(2) - terms.net(25)).detach(), terms.traded.detach() * 0.0023)
    before = torch.autograd.grad(alpha.sharpe_loss(weights, terms, 0), weights, retain_graph=True)[0]
    after = torch.autograd.grad(alpha.sharpe_loss(weights, terms, 10), weights)[0]
    assert torch.isfinite(after).all()
    assert not torch.allclose(before, after)


def test_unquoted_holding_is_not_given_a_free_fill_or_zero_return(study) -> None:
    alpha, torch = study
    labels = torch.tensor([[0.01, float("nan")], [0.02, -0.01]])
    zero_or_quoted = torch.tensor([[0.2, 0.0], [0.2, -0.2]])
    assert torch.isfinite(alpha.portfolio_terms(zero_or_quoted, labels, torch.ones(2)).net(5)).all()
    zero_or_quoted[0, 1] = -0.2
    with pytest.raises(ValueError, match="Missing opening execution or terminal mark"):
        alpha.portfolio_terms(zero_or_quoted, labels, torch.ones(2))


def test_twenty_forward_blocks_leave_twenty_purged_and_five_embargoed_sessions(study) -> None:
    alpha, _ = study
    folds = alpha.walk_forward_folds(2010, 312)
    assert len(folds) == 20
    assert folds[0].train == slice(312, 564)
    assert folds[-1].test.stop == 2010
    for index, fold in enumerate(folds):
        assert fold.train.start == 312
        assert fold.test.start - (fold.train.stop - 1 + alpha.LABEL_OFFSET) - 1 == 25
        if index:
            assert fold.train.stop > folds[index - 1].train.stop
            assert fold.test.start == folds[index - 1].test.stop


def test_real_fit_and_inference_do_not_depend_on_purged_labels_or_future_prices(study) -> None:
    alpha, torch = study
    rng = np.random.default_rng(712)
    dates = np.arange("2016-01-04", "2018-01-01", dtype="datetime64[D]").astype(str)
    close = 100 * np.exp(rng.normal(0.0, 0.015, (len(dates), 25)).cumsum(axis=0))
    opened = close * np.exp(rng.normal(0.0, 0.005, close.shape))
    bars = np.stack((opened, np.maximum(opened, close) * 1.01, np.minimum(opened, close) * 0.99, close), axis=-1)
    symbols = np.array([f"S{i:02d}" for i in range(25)])
    device = torch.device("cpu")
    first = alpha.feature_panel(dates, symbols, bars, 24, 5, device)
    labels, days = alpha.open_labels(bars, dates, device)
    fold = alpha.walk_forward_folds(len(labels), 50, min_train=40, blocks=2)[1]
    trial = alpha.Trial(24, 5, 191)
    model = alpha.fit_fold(first, labels, days, trial, fold.train, epochs=2)

    poisoned = labels.clone()
    poisoned[fold.train.stop :] = float("nan")
    cut = fold.test.start + 4
    changed = bars.copy()
    changed[cut + 1 :] *= rng.uniform(0.7, 1.4, (*changed[cut + 1 :].shape[:2], 1))
    second = alpha.feature_panel(dates, symbols, changed, 24, 5, device)
    second_model = alpha.fit_fold(second, poisoned, days, trial, fold.train, epochs=2)
    for a, b in zip(model.parameters(), second_model.parameters(), strict=True):
        assert torch.equal(a.view(torch.int32), b.view(torch.int32))
    for field in ("residuals", "loadings", "seasonal"):
        a, b = getattr(first, field), getattr(second, field)
        np.testing.assert_array_equal(a[: cut + 1].view(np.uint64), b[: cut + 1].view(np.uint64))
    start, stop = fold.test.start, fold.test.start + 20
    with torch.no_grad():
        a = first.projection.weights(alpha.decision_scores(model, first, start, stop), slice(start, stop))
        b = second.projection.weights(alpha.decision_scores(second_model, second, start, stop), slice(start, stop))
    assert torch.count_nonzero(a) > 0
    assert torch.equal(a[:5].view(torch.int64), b[:5].view(torch.int64))
    assert not torch.equal(a[5:], b[5:])
