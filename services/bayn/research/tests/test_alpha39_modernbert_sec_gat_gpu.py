"""ALPHA-39 contracts: cutoff, lag, neutral risk, execution, checkpoint and lease."""

from __future__ import annotations

import asyncio
import uuid
from dataclasses import replace

import numpy as np
import pytest
from sklearn.covariance import ledoit_wolf as sklearn_ledoit_wolf

from bayn_research.data.alpha39 import Document, check_filing, economic_mentions, effective_session, graph_window
from bayn_research.experiments.alpha39_colab import retry, run
from bayn_research.models.sec_nlp_lazy_prices import Filing
from bayn_research.playground.colab_runner import ColabFailure
from bayn_research.validation.portfolio import OpeningReplay


def _filing(filed, period_end, number, *, accepted=None, form="10-K"):
    return Filing("AAPL", "0000320193", f"0000320193-23-{number:06d}", form, filed, accepted, period_end, "filing.htm")


def test_cutoff_and_filing_next_session_in_new_york():
    dates = np.array(["2023-12-26", "2023-12-27", "2023-12-28", "2023-12-29"])
    first = _filing("2023-12-26", "2023-09-30", 1, accepted="2023-12-27T02:30:00Z")
    assert effective_session(dates, first) == 1
    later = replace(first, accepted="20231227162751")
    assert effective_session(dates, later) == 2
    assert effective_session(dates, replace(later, filed="2023-12-29")) == len(dates)
    with pytest.raises(ValueError, match="post-development filed date"):
        check_filing(replace(first, filed="2024-01-02"))
    with pytest.raises(ValueError, match="post-development filing acceptance"):
        check_filing(replace(first, accepted="2024-01-02T18:00:00Z"))


def test_only_in_scope_issuer_mentions_near_commercial_language():
    text = [
        "A supplier provides shipping services through United Parcel Service.",
        "We sell services to customers of Microsoft Corporation and are already an AAPL vendor.",
        "The benchmark compares NVIDIA in the results section with no relationship identified.",
    ]
    assert economic_mentions(text, "AAPL", {"AAPL", "MSFT", "NVDA", "UPS"}) == ("MSFT", "UPS")


def test_graph_cannot_admit_current_year_items_even_after_filed():
    dates = np.array(["2022-12-28", "2022-12-29", "2022-12-30", "2023-01-03"])
    doc = Document(_filing("2022-12-28", "2022-09-30", 1), {"business": "Later documents"}, ())
    assert effective_session(dates, doc.filing) == 1
    assert graph_window(dates, doc) == (3, 4)


def test_future_filing_shock_keeps_past_features_and_attention_bitwise():
    torch = pytest.importorskip("torch")
    from bayn_research.models.alpha39_sec_gat import GAT, Encoding, assemble

    docs = (
        Document(_filing("2021-10-28", "2021-09-30", 10), {"mda": "Historical outlook", "risk": "History"}, ()),
        Document(_filing("2022-10-27", "2022-09-30", 11), {"mda": "Stable outlook", "risk": "Stable"}, ()),
        Document(_filing("2023-10-27", "2023-09-30", 12), {"mda": "Annual outlook", "risk": "Risk"}, ()),
    )
    docs += tuple(
        replace(
            doc,
            filing=replace(
                doc.filing,
                symbol="MSFT",
                cik="0000789019",
                accession=doc.filing.accession.replace("0000320193", "0000789019"),
            ),
        )
        for doc in docs
    )
    dates = np.array(["2022-12-28", "2023-10-26", "2023-10-27", "2023-10-30", "2023-10-31", "2023-11-01"])
    gen = torch.Generator().manual_seed(39)
    vectors = torch.randn(6, 4, 8, generator=gen)
    vectors[2, :2] = vectors[1, :2]
    vectors[:, 2:] = torch.nan
    sentiments = torch.randn(6, 4, 2, generator=gen)
    anchors = torch.nn.functional.normalize(torch.randn(4, 8, generator=gen), dim=-1)
    quality = np.tile([[0.2, -0.2, 0.4], [0.1, -0.4, 0.8]], (len(dates), 1, 1))
    labels = ["AAPL", "MSFT"]
    recorded = assemble(dates, labels, ["Tech", "Tech"], docs, quality, Encoding(vectors, sentiments, anchors, {}))
    shock = vectors.clone()
    shock[2, :2] *= -1
    rebuilt = assemble(dates, labels, ["Tech", "Tech"], docs, quality, Encoding(shock, sentiments, anchors, {}))
    assert torch.equal(recorded.values[:3], rebuilt.values[:3])
    assert torch.equal(recorded.graph[:3], rebuilt.graph[:3])
    assert not torch.equal(recorded.values[3:], rebuilt.values[3:])
    gat = GAT(recorded.values.shape[-1]).eval()
    assert torch.equal(gat(recorded.values, recorded.graph.log())[:3], gat(rebuilt.values, rebuilt.graph.log())[:3])


def test_lw_shrinkage_and_trade_constraints():
    torch = pytest.importorskip("torch")
    from bayn_research.kernels.alpha39_ops import Risk, ledoit_wolf, weights

    rng = np.random.default_rng(39)
    x = rng.normal(0, 0.018, (126, 32))
    x[:, :16] += rng.normal(0, 0.015, (len(x), 1))
    x -= x.mean(axis=0)
    dev = torch.from_numpy(x)
    cov, shrink = ledoit_wolf(dev)
    expected, expected_shrink = sklearn_ledoit_wolf(x, assume_centered=True)
    np.testing.assert_allclose(cov.numpy(), expected, rtol=1e-12, atol=1e-15)
    assert float(shrink) == pytest.approx(expected_shrink)
    sector = torch.arange(32) // 8
    beta = torch.from_numpy(rng.normal(1, 0.2, (1, 32)))
    support = torch.full((1, 32), True)
    support[0, 0] = False
    score = torch.from_numpy(rng.normal(0, 1, (1, 32)))
    risk = Risk(cov[None] * 252, beta, support, shrink[None])
    anchor, _ = weights(score, risk, sector, torch.zeros_like(beta), admm=False)
    target, checks = weights(score, risk, sector, anchor, admm=True)
    assert float(target.abs().sum()) > 0
    assert target[0, 0] == 0
    assert max(float(checks[k]) for k in ("dollar_net", "sector_net", "beta_net")) < 1e-10
    assert float(checks["gross"]) <= 1
    assert float(checks["diagonal_variance_share"]) <= 0.10
    assert float(checks["forecast_vol"]) <= 0.10


def test_admm_risk_ball_accepts_a_diversified_low_vol_target():
    torch = pytest.importorskip("torch")
    from bayn_research.kernels.alpha39_ops import Risk, weights

    assets = 40
    sector = torch.arange(assets) // 8
    beta = torch.ones((1, assets), dtype=torch.float64)
    scores = torch.tensor([1.0, -1.0], dtype=torch.float64).repeat(assets // 2).unsqueeze(0)
    covariance = 0.04 * torch.eye(assets, dtype=torch.float64).unsqueeze(0)
    risk = Risk(covariance, beta, torch.ones_like(beta, dtype=torch.bool), beta.new_zeros(1))

    target, checks = weights(scores, risk, sector, torch.zeros_like(beta), admm=True)

    # At unit gross, equally sized names with 20% vol give ~3.16% portfolio vol.
    # Adding 1.0 (rather than 1e-8) to the diagonal makes even 90% gross infeasible.
    assert checks["admm_step_retained"].item() > 0.99
    assert checks["forecast_vol"].item() == pytest.approx(0.2 / assets**0.5, rel=5e-4)
    torch.testing.assert_close(target, scores / assets, rtol=5e-4, atol=1e-6)


def test_label_admission_rejects_a_future_or_purged_path():
    pytest.importorskip("torch")
    from bayn_research.models.alpha39_sec_gat import HORIZON, PURGE, mature_dates

    train = np.ones(252, dtype=bool)
    train[48] = False
    by = mature_dates(train, 126)
    assert 42 not in by
    assert (by + HORIZON + 1 < 126 - PURGE).all()
    assert np.all([train[t : t + HORIZON + 2].all() for t in by])


def _rtx_gap():
    dates = np.array(["2020-03-27", "2020-03-30", "2020-03-31", "2020-04-01", "2020-04-06"])
    bars = np.full((len(dates), 2, 4), 100.0)
    bars[2:4, 0] = np.nan
    bars[4, 0] = 110
    weights = np.zeros(bars.shape[:2])
    weights[0] = [0.4, -0.4]
    schedule = np.array([True, True, False, False, False])
    return dates, bars, weights, schedule


def test_rtx_target_and_unquoted_held_name_defer_the_entire_trade():
    dates, bars, weights, schedule = _rtx_gap()
    tape = OpeningReplay(dates, bars)
    args = dict(annual_borrow=0.005, long_only=None, rebalance_mask=schedule, record_order_units=True)
    with pytest.raises(ValueError, match="has no quote"):
        tape.run(weights, (5,), **args)
    result = tape.run(weights, (5,), **args, defer_unquoted=True)
    assert np.flatnonzero(result.stale_holding_days[0]).tolist() == [2, 3]
    assert np.all(result.order_units[0, 2:4] == 0)
    assert np.all(result.order_units[0, 4] != 0)
    assert result.returns[0, 4] > 0.03


def test_cuda_checkpoint_and_deferral_match(tmp_path, monkeypatch):
    torch = pytest.importorskip("torch")
    if not torch.cuda.is_available():
        pytest.skip("CUDA checkpoint parity requires an actual GPU")
    pytest.importorskip("triton")
    from bayn_research.kernels.opening_batch import replay_cuda
    from bayn_research.models.alpha39_sec_gat import GAT, fit_gat

    monkeypatch.setenv("CUBLAS_WORKSPACE_CONFIG", ":4096:8")
    cuda = torch.device("cuda:0")
    gen = torch.Generator(device=cuda).manual_seed(39)
    x = torch.randn(8, 10, 20, device=cuda, generator=gen)
    graph = torch.eye(10, device=cuda).log().expand(len(x), 10, 10)
    target = torch.randn(8, 10, device=cuda, generator=gen)
    model = fit_gat(x, graph, target, torch.ones_like(target, dtype=torch.bool), 39)
    path = tmp_path / "gat.pt"
    torch.save(model.state_dict(), path)
    reopened = GAT(20).to(cuda).eval()
    reopened.load_state_dict(torch.load(path, map_location=cuda, weights_only=True))
    assert torch.equal(model(x, graph), reopened(x, graph))

    dates, bars, aims, mask = _rtx_gap()
    replay = OpeningReplay(dates, bars)
    legs = (aims[None], mask[None], replay.overnight, replay.intraday, replay.quoted, replay.days)
    predicted, _, _, stale = replay_cuda(*(torch.as_tensor(a, device=cuda) for a in legs), (0, 5))
    expected = replay.run(aims, (0, 5), annual_borrow=0.005, long_only=None, rebalance_mask=mask, defer_unquoted=True)
    np.testing.assert_allclose(predicted[0].cpu().numpy(), expected.returns, atol=2e-12, rtol=1e-9)
    assert stale[0].tolist() == [2, 2]


@pytest.mark.parametrize(
    ("attempts", "native_bf16"),
    (
        ([("H100", "SHAPE_STANDARD"), ("G4", "SHAPE_STANDARD"), ("A100", "SHAPE_HIGHMEM")], True),
        (
            [
                ("A100", "SHAPE_HIGHMEM"),
                ("A100", "SHAPE_STANDARD"),
                ("L4", "SHAPE_STANDARD"),
                ("T4", "SHAPE_HIGHMEM"),
                ("T4", "SHAPE_STANDARD"),
            ],
            False,
        ),
    ),
)
def test_allocation_uses_order_and_reconciles_session_and_runtime(attempts, native_bf16):
    events, delays, names = [], [], []
    specs = [{"key": {"accelerator": a, "shape": s, "variant": "VARIANT_GPU"}, "eligible": True} for a, s in attempts]
    target = specs[-1]["key"]

    async def call(method, args):
        events.append((method, args))
        if method == "list_runtime_specs":
            return {"runtimeSpecs": specs}
        if method == "list_runtimes":
            return {"runtimes": [{"name": name} for name in names]}
        if method == "create_runtime":
            if args["runtime"]["runtimeSpec"] != target:
                raise ColabFailure("FAILED_PRECONDITION")
            assert uuid.UUID(args["requestId"]).version == 4
            names.append("runtimes/" + args["runtimeId"])
            return {"name": names[0]}
        if method == "create_session":
            return {"name": names[0] + "/sessions/" + args["sessionId"]}
        if method == "delete_runtime":
            names.remove(args["name"])
        return {}

    async def workload(_, spec):
        assert spec == target
        if not native_bf16:
            raise ColabFailure("alpha39_native_bf16_unavailable")
        return {"measured": True}

    async def sleep(seconds):
        delays.append(seconds)

    if native_bf16:
        receipt = asyncio.run(run(call, workload, sleep=sleep, progress=lambda _: None))
        assert receipt["lease_minutes"] == 60
        assert receipt["runtimes_after_cleanup"] == []
    else:
        with pytest.raises(ColabFailure, match="alpha39_native_bf16_unavailable"):
            asyncio.run(run(call, workload, sleep=sleep, progress=lambda _: None))

    tries = [args["runtime"]["runtimeSpec"] for method, args in events if method == "create_runtime"]
    assert tries == [entry["key"] for entry in specs]
    assert delays == [3] * (len(attempts) - 1)
    assert [m for m, _ in events[-3:]] == ["delete_session", "delete_runtime", "list_runtimes"]
    assert names == []


def test_rate_limited_requests_retry_the_same_id():
    delays, ids = [], []

    async def call(_, args):
        ids.append(args["requestId"])
        if len(ids) <= 3:
            raise ColabFailure("RATE_LIMITED")
        return {"ok": True}

    async def sleep(delay):
        delays.append(delay)

    assert asyncio.run(retry(call, "create_runtime", {"requestId": "same"}, sleep)) == {"ok": True}
    assert delays == [15, 30, 60]
    assert ids == ["same"] * 4


def test_gat_inference_does_not_cross_the_refit_boundary(monkeypatch):
    torch = pytest.importorskip("torch")
    from bayn_research.models.alpha39_sec_gat import REFIT, WARMUP, Features, Forecaster

    n = WARMUP + REFIT + 8
    bars = np.full((n, 4, 4), 100.0)
    values = torch.arange(n, dtype=torch.float32)[:, None, None].expand(n, 4, 20).clone()
    available = torch.ones((n, 4), dtype=torch.bool)
    model = Forecaster(
        Features(available, available, values, torch.ones((n, 4, 4)), torch.zeros((n, 4)), torch.arange(4))
    )

    class SeedProbe(torch.nn.Module):
        def forward(self, inputs, _graph):
            return inputs[..., 0]

    monkeypatch.setattr(model, "_fit", lambda *_: (SeedProbe(),) * 5)
    forecast, cuts, _ = model.predict(bars, np.ones(n, dtype=bool), 2)
    assert list(cuts) == [WARMUP, WARMUP + REFIT]
    assert forecast[:WARMUP].isnan().all()
    torch.testing.assert_close(forecast[WARMUP:], values[WARMUP:, :, 0])


def test_fresh_gat_paths_train_under_no_grad_caller():
    torch = pytest.importorskip("torch")
    from bayn_research.experiments.alpha39_gpu import Study
    from bayn_research.models.alpha39_sec_gat import SEEDS, WARMUP, Features, Forecaster

    rng = np.random.default_rng(39)
    n, assets = WARMUP + 3, 8
    price = 100 * np.exp(rng.normal(0, 0.01, size=(n, assets)).cumsum(axis=0))
    bars = np.repeat(price[..., None], 4, axis=2)
    values = torch.from_numpy(rng.normal(size=(n, assets, 20)).astype(np.float32))
    available = torch.ones((n, assets), dtype=torch.bool)
    forecast = Forecaster(
        Features(
            available,
            available,
            values,
            torch.ones((n, assets, assets)),
            torch.zeros((n, assets)),
            torch.arange(assets) // 4,
        )
    )
    study = Study(bars, forecast)
    train = np.ones(n, dtype=bool)

    with torch.no_grad():
        _, reviews, _ = study.paths((2, 0, 63), train, 1)
        assert not torch.is_grad_enabled()
    predictions, checkpoints, models = study.get_prediction(2, train)

    assert reviews[0, WARMUP]
    assert tuple(checkpoints) == (WARMUP,)
    assert len(models) == len(SEEDS)
    assert all(model.readout.weight.grad is not None for model in models)
    assert not predictions.requires_grad
    assert torch.isfinite(predictions[WARMUP:]).all()
