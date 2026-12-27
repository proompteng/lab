from functools import lru_cache

import numpy as np
import pytest

torch = pytest.importorskip("torch")

from bayn_research.models.crypto_trend import CryptoSpec, crypto_aims  # noqa: E402
from bayn_research.models.walk_forward_ridge import (  # noqa: E402
    FittedPredictor,
    ModelSpec,
    build_features,
    neutral_aims,
    rank_normalize,
    risk_adjusted_labels,
    walk_forward_predict,
)

TEST_HORIZONS = (2, 3, 4)


def _bars() -> np.ndarray:
    rng = np.random.default_rng(14)
    close = 100 * np.exp(np.cumsum(rng.normal(0, 0.015, (164, 12)), axis=0))
    opens = close * np.exp(rng.normal(0, 0.01, close.shape))
    return np.stack(
        (
            opens,
            np.maximum(opens, close) * 1.015,
            np.minimum(opens, close) * 0.985,
            close,
            rng.lognormal(10, 0.35, close.shape),
            (close + opens) / 2,
        ),
        axis=-1,
    )


def _spec(family: str, *, l2: float = 0.10) -> ModelSpec:
    return ModelSpec(family, l2, 0.006 if family == "gated" else 0.0, refit_every=5, min_fit_sessions=5)


@lru_cache(maxsize=1)
def _cpu_panel():
    torch.set_num_threads(2)
    tensor = torch.from_numpy(_bars())
    return tensor, build_features(tensor)


def _same_bits(left, right):
    np.testing.assert_array_equal(np.asarray(left).view(np.uint64), np.asarray(right).view(np.uint64))


def test_rank_normalization_ties_missing_and_singletons():
    ranks = rank_normalize(
        torch.tensor([[1.0, 2, float("nan"), 2, 4], [1, float("nan"), float("nan"), float("nan"), float("nan")]])
    )
    np.testing.assert_allclose(ranks[0], [-1, 0, np.nan, 0, 1])
    assert ranks[1, 0] == 0 and ranks[1, 1:].isnan().all()


@pytest.mark.parametrize("family", ["ridge", "gated"])
def test_one_future_bar_cannot_change_prefix_at_any_stage(family):
    bars, panel = _cpu_panel()
    seam = 150
    perturbed = bars.clone()
    perturbed[seam + 1, 0, :4] *= 1.15
    perturbed[seam + 1, 0, 4:] *= 1.05
    after = build_features(perturbed)
    _same_bits(panel.values[: seam + 1], after.values[: seam + 1])
    scores = []
    for data, features in ((bars, panel), (perturbed, after)):
        labels = risk_adjusted_labels(data, features.daily_vol, TEST_HORIZONS)
        result = walk_forward_predict(features.values, labels, _spec(family), horizons=TEST_HORIZONS)
        assert result.fitted is not None and result.scores[seam].isfinite().all()
        scores.append(result.scores)
        restored = FittedPredictor.from_json(result.fitted.as_json(), dtype=data.dtype)
        _same_bits(restored.predict(features.values[-1]), result.fitted.predict(features.values[-1]))
    _same_bits(scores[0][: seam + 1], scores[1][: seam + 1])
    assert not torch.equal(scores[0][seam + 1], scores[1][seam + 1])
    aims = [neutral_aims(x, f.returns, impact=12, step=1) for x, f in zip(scores, (panel, after), strict=True)]
    _same_bits(aims[0][: seam + 1], aims[1][: seam + 1])
    assert np.any(aims[0][seam])
    np.testing.assert_allclose(aims[0].sum(axis=1), 0, atol=1e-12)


def test_ridge_excludes_unmatured_and_fold_masked_labels():
    x = torch.arange(16, dtype=torch.float64)[:, None, None].repeat(1, 2, 1)
    y = (2 * x + 3).repeat(1, 1, 3)
    mask = np.ones(len(x), dtype=bool)
    mask[4:9] = False
    spec = ModelSpec(l2=0.5, refit_every=1, min_fit_sessions=4)
    base = walk_forward_predict(x, y, spec, horizons=TEST_HORIZONS, train_mask=mask)
    modified = y.clone()
    modified[~mask] += 100_000
    _same_bits(base.scores, walk_forward_predict(x, modified, spec, horizons=TEST_HORIZONS, train_mask=mask).scores)
    assert base.scores[:7].isnan().all()
    # At t=7, four feature dates are known. Ridge shrinks the slope by 1/(1+l2).
    assert base.scores[7, 0, 0].item() == pytest.approx(6 + (7 - 1.5) * 2 / 1.5)


def test_labels_enter_next_open_and_exit_horizon_close_with_known_vol():
    bars = torch.full((6, 1, 6), 100.0)
    bars[1, 0, 0] = 110
    bars[2, 0, 3] = 121
    labels = risk_adjusted_labels(bars, torch.full((6, 1), 0.02), (2,))
    assert labels[0, 0, 0].item() == pytest.approx(0.1 / (0.02 * np.sqrt(2)), rel=1e-6)
    assert labels[-2:].isnan().all()
    bars[1, 0, 3] = torch.nan
    assert risk_adjusted_labels(bars, torch.ones(6, 1), (2,))[0].isnan().all()


def test_crypto_weekly_trend_drawdown_and_prefix():
    start = torch.arange(170, dtype=torch.float64)
    close = 100 * torch.exp(start[:, None] * torch.tensor([[0.002, 0.003, -0.001, 0.004]]))
    spec = CryptoSpec(42, 2, 0.2, 0.12)
    path = crypto_aims(close, spec)
    assert (path >= 0).all() and (path.sum(axis=1) <= 0.95 + 1e-12).all()
    assert np.count_nonzero(path[100]) == 2 and path[100, 2] == 0
    changed = close.clone()
    changed[101, 1:] *= 0.5
    after = crypto_aims(changed, spec)
    _same_bits(path[:101], after[:101])
    assert after[101].sum() < path[101].sum()


@pytest.mark.skipif(not torch.cuda.is_available(), reason="requires a CUDA runtime")
@pytest.mark.parametrize("family", ["ridge", "gated"])
def test_cpu_cuda_feature_forecast_and_portfolio_parity(family):
    bars, cpu = _cpu_panel()
    gpu_bars = bars.cuda()
    gpu = build_features(gpu_bars)
    torch.testing.assert_close(gpu.values.cpu(), cpu.values, equal_nan=True, atol=1e-8, rtol=1e-8)
    scores = []
    for data, features in ((bars, cpu), (gpu_bars, gpu)):
        labels = risk_adjusted_labels(data, features.daily_vol, TEST_HORIZONS)
        scores.append(walk_forward_predict(features.values, labels, _spec(family), horizons=TEST_HORIZONS).scores)
    torch.testing.assert_close(scores[0], scores[1].cpu(), equal_nan=True, atol=1e-8, rtol=1e-8)
    np.testing.assert_allclose(
        neutral_aims(scores[0], cpu.returns, impact=12),
        neutral_aims(scores[1], gpu.returns, impact=12),
        atol=1e-8,
    )
