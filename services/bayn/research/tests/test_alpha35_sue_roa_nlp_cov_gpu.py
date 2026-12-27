"""Exercise the filing clock, feasibility and next-open boundary used by the CUDA study."""

from __future__ import annotations

import datetime as dt

import numpy as np
import pytest
from sklearn.covariance import ledoit_wolf as sklearn_ledoit_wolf

torch = pytest.importorskip("torch")

from bayn_research.experiments.alpha35_eval import (  # noqa: E402
    LABELS,
    PRIMARY,
    build_targets,
    opening_replay,
    review_mask,
)
from bayn_research.experiments.run_alpha35 import gpu_preferences  # noqa: E402
from bayn_research.kernels import alpha35_cuda as k  # noqa: E402
from bayn_research.kernels.xbrl_factor_ops import XbrlFact  # noqa: E402
from bayn_research.models.alpha35_inputs import accounting, lagged_filing_changes, validate_calendar  # noqa: E402
from bayn_research.models.sec_nlp_lazy_prices import Filing, FilingText  # noqa: E402
from bayn_research.validation.portfolio import OpeningReplay  # noqa: E402


@pytest.fixture(scope="module", autouse=True)
def torch_threads():
    previous = torch.get_num_threads()
    torch.set_num_threads(2)
    yield
    torch.set_num_threads(previous)


def _docs(filed: str, *, n: int = 1, period_end: str = "2020-03-31") -> FilingText:
    return FilingText(
        Filing("AAA", "0000000001", f"0000000001-20-{n:06d}", "10-Q", filed, None, period_end, "10q.htm"),
        {"body": "A report."},
        {},
    )


def test_dev_cutoff_and_exact_trial_grid():
    with pytest.raises(ValueError, match="development cutoff"):
        validate_calendar(np.array(["2023-12-29", "2024-01-02"]))
    assert len(set(LABELS)) == len(LABELS) == 12


def test_gpu_preferences_are_highmem_first_without_cpu_or_tpu_fallback():
    def spec(name, shape, variant="VARIANT_GPU", eligible=True):
        return {
            "eligible": eligible,
            "key": {"accelerator": name, "shape": f"SHAPE_{shape}", "variant": variant},
        }

    a100, t4, h100 = spec("A100", "HIGHMEM"), spec("T4", "HIGHMEM"), spec("H100", "STANDARD")
    ignored = [spec("NONE", "HIGHMEM", "VARIANT_CPU"), spec("B200", "HIGHMEM", eligible=False)]
    assert gpu_preferences({"runtimeSpecs": [h100, t4, *ignored, a100]}) == [r["key"] for r in (a100, t4, h100)]


def test_filed_vintage_original_only_and_following_session_complete():
    dates = np.array(["2020-05-01", "2020-05-04", "2020-05-05", "2020-05-06", "2020-05-07"])
    original, later = _docs("2020-05-01"), _docs("2020-05-05", n=2)
    q = dt.date(2020, 3, 31)
    start = dt.date(2020, 1, 1)

    def fact(name, doc, value):
        f = doc.filing
        return XbrlFact(
            name, None if name == "assets" else start, q, dt.date.fromisoformat(f.filed), f.accession, 0, value
        )

    rows = [
        fact("assets", original, 100),
        fact("revenue", original, 55),
        fact("operating", original, 10),
        fact("cash", original, 7),
        fact("income", original, 3),
        fact("operating", later, 99),
        fact("income", later, 99),
    ]
    out = accounting(dates, {original.filing.cik: rows}, [original, later])
    assert np.isnan(out[:2]).all()
    np.testing.assert_array_equal(out[2:, 2], 0.10)  # Missing COGS uses operating income / assets.
    np.testing.assert_array_equal(out[2:, 4], 0.04)


def _market(device="cpu"):
    n, t = 33, 390
    g = torch.Generator().manual_seed(35)
    prices = 100 * (0.023 * torch.randn(t, n + 1, generator=g, dtype=torch.float64)).cumsum(dim=0).exp()
    features = torch.randn(t, n, 7, generator=g, dtype=torch.float64)
    groups = torch.nn.functional.one_hot(torch.arange(n) % 3).to(torch.float64)
    return tuple(x.to(device) for x in (prices[:, :-1], prices[:, -1], features, groups))


def test_future_filing_shock_does_not_change_pre_filing_weights_bitwise():
    closes, market, factors, groups = _market()
    days = np.arange(np.datetime64("2020-01-01"), np.datetime64("2022-01-01"))
    dates = days[np.is_busday(days)][: len(closes)].astype(str)
    original, new = _docs("2020-05-01"), _docs(dates[288], n=2, period_end=dates[270])
    docs = [original, new]

    def weights(new_value):
        by_filing = {original.filing.accession: (0.7, -0.1), new.filing.accession: new_value}
        values = lagged_filing_changes(dates, docs, by_filing)
        data = factors.clone()
        data[:, 0, -2:] = torch.as_tensor(values)
        w, _ = build_targets(closes, market, data, groups, (LABELS.index(PRIMARY),))
        return w.numpy()

    first, second = weights((0.0, 1.0)), weights((1.0, -1.0))
    assert first[:, :290].tobytes() == second[:, :290].tobytes()
    assert not np.array_equal(first[:, 290:], second[:, 290:])


def test_covariance_matches_ledoit_wolf_reference():
    rng = np.random.default_rng(35)
    x = rng.normal(size=(252, 14)) * np.linspace(0.5, 2.0, 14)
    x -= x.mean(axis=0)
    expected_cov, expected_shrinkage = sklearn_ledoit_wolf(x, assume_centered=True)
    cov, ratio = k.ledoit_wolf(torch.from_numpy(x), torch.ones(14, dtype=torch.bool))
    np.testing.assert_allclose(cov.numpy(), expected_cov, rtol=1e-13, atol=1e-13)
    assert ratio.item() == pytest.approx(expected_shrinkage, abs=1e-13)


@pytest.mark.parametrize(
    "device",
    ["cpu", pytest.param("cuda", marks=pytest.mark.skipif(not torch.cuda.is_available(), reason="live CUDA required"))],
)
def test_exact_neutrality_and_concentration(device):
    close, market, factors, groups = _market(device)
    days = torch.tensor([252, 300, 389], device=device)
    risk = k.market_risk(close, market, days, groups, torch.ones_like(close[days], dtype=torch.bool))
    scores = k.rank(factors[days, :, 0], risk.eligible).unsqueeze(-2)
    w, gap, binding = k.optimize(scores, torch.zeros_like(scores), risk)
    assert w.abs().sum(dim=-1).max() <= 1 + 1e-12
    assert w.sum(dim=-1).abs().max() < 1e-12
    assert (w @ groups).abs().max() < 1e-12
    assert (w * risk.beta[:, None]).sum(dim=-1).abs().max() < 1e-12
    diagonal = risk.covariance.diagonal(dim1=-2, dim2=-1)
    assert k.variance_share(w, diagonal).max() <= 0.1 + 1e-12
    assert binding.any() and (~binding).any()
    assert gap[~binding].max() < 1e-8
    assert gap[binding].max() > 0


def test_rtx_unquoted_deferral_matches_canonical():
    dates = np.array(["2020-03-27", "2020-03-30", "2020-03-31", "2020-04-01", "2020-04-06", "2020-04-07"])
    # Ordered equity columns RTX, UNP, CAT. A rotation into RTX cannot partially fill UNP or CAT.
    o = np.array(
        [[100.0, 100, 100], [101, 101, 101], [np.nan, 102, 100], [np.nan, 103, 101], [110, 103, 102], [115, 103, 101]]
    )
    c = o * np.array([1.01, 0.995, 1.008])
    aims = np.zeros_like(o)
    aims[0] = [0.0, 0.25, -0.25]
    aims[1] = [0.3, -0.3, 0.0]
    review = np.array([True, True, False, False, False, False])
    bars = np.stack((o, np.maximum(o, c), np.minimum(o, c), c), axis=-1)
    expected = OpeningReplay(dates, bars).run(
        aims, (5,), annual_borrow=0.005, long_only=None, rebalance_mask=review, defer_unquoted=True
    )
    actual, traded, deferred = opening_replay(
        dates,
        torch.from_numpy(o),
        torch.from_numpy(c),
        torch.from_numpy(aims[None]),
        torch.tensor([0]),
        torch.from_numpy(review[None]),
        torch.tensor([5.0], dtype=torch.float64),
    )
    assert deferred[:, 0].tolist() == [0, 0, 1, 1, 0, 0]
    assert traded[2:4, 0].tolist() == [0, 0]
    assert traded[4, 0] > 0
    np.testing.assert_allclose(actual[:, 0].numpy(), expected.returns[0], atol=1e-15, rtol=0)
    np.testing.assert_allclose(traded[:, 0].numpy(), expected.turnover[0], atol=1e-15, rtol=0)


@pytest.mark.skipif(not torch.cuda.is_available(), reason="live CUDA required")
def test_gpu_cpu_numerical_parity_and_stationary_bootstrap_determinism():
    cpu, _ = build_targets(*_market(), (LABELS.index(PRIMARY),), primary_schedule_only=True)
    gpu, _ = build_targets(*_market("cuda"), (LABELS.index(PRIMARY),), primary_schedule_only=True)
    torch.testing.assert_close(cpu, gpu.cpu(), atol=2e-9, rtol=0)
    assert [int(t) for t in np.flatnonzero(review_mask(390, 63))] == [252, 315, 378]

    g = torch.Generator(device="cuda").manual_seed(35)
    net = 0.02 * torch.randn(450, len(LABELS), dtype=torch.float64, generator=g, device="cuda")
    base = net.mean(dim=-1)
    args = {"draws": 512, "block": 21, "seed": 35}
    a, b = k.bootstrap(net, base, **args), k.bootstrap(net, base, **args)
    assert all(torch.equal(x, b[name]) for name, x in a.items())
    assert 0 < a["white_rc_p"] <= 1 and 0 < a["hansen_spa_p"] <= 1
