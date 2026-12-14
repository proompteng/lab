"""Regression coverage for ALPHA-25's pre-close order and train-mask boundaries."""

from __future__ import annotations

import asyncio
import io
import os
import uuid
import zipfile

import numpy as np
import pytest

from bayn_research.experiments.alpha25_colab import worker_source
from bayn_research.experiments.alpha25_data import check_calendar
from bayn_research.experiments.alpha25_replay import FEES, Marks, replay
from bayn_research.playground.colab_runner import ColabFailure, run_workload


def test_dates_are_checked_before_a_payload_can_be_admitted():
    day = np.arange(np.datetime64("2023-12-29") - np.timedelta64(2011, "D"), np.datetime64("2023-12-30"))
    valid = day.astype(str)
    check_calendar(valid)
    bad = valid.copy()
    bad[-2] = "2024-01-02"  # A truthful-looking last date must not hide an invalid interior row.
    with pytest.raises(ValueError, match="non-development"):
        check_calendar(bad)
    with pytest.raises(ValueError, match="strictly ordered"):
        check_calendar(np.r_[valid[1:2], valid[1:]])


def test_same_close_and_future_shocks_move_pnl_without_resizing_pre_close_orders():
    dates = np.array(["2023-12-26", "2023-12-27", "2023-12-28", "2023-12-29"])
    prior = np.array([[100, 50], [102, 51], [104, 51], [103, 52]], dtype=float)
    entry = prior * np.array([1.02, 0.98])
    final = entry * np.array([1.03, 1.01])
    book = np.array([[[0, 0], [0.3, -0.3], [0.2, -0.2], [0, 0]]])
    rebalance = np.array([False, True, True, False])
    for intraday in (True, False):
        args = {"intraday": intraday, "probe": 1}
        base = replay(dates, Marks(prior, entry, final), book, rebalance, **args)
        same = entry.copy()
        same[1] *= (1.3, 0.9)
        future = final.copy()
        future[1:] *= (0.9, 1.2)  # Later 5m bars, including the same day's final close.
        for marks in (Marks(prior, same, final), Marks(prior, entry, future)):
            candidate = replay(dates, marks, book, rebalance, **args)
            assert base["probe_orders"].any()
            assert base["probe_orders"].tobytes() == candidate["probe_orders"].tobytes()
            assert base["returns"][..., :1].tobytes() == candidate["returns"][..., :1].tobytes()
            assert np.any(base["returns"] != candidate["returns"])
        np.testing.assert_allclose(base["probe_orders"][0, FEES.index(5)], book[0, 1] / prior[1])
        assert base["returns"][0, FEES.index(5), 1] < base["returns"][0, 0, 1]


def test_missing_execution_quote_rejects_order_without_fabricating_a_fill():
    dates = np.array(["2023-12-26", "2023-12-27", "2023-12-28"])
    prior = np.ones((3, 2)) * 100
    entry = prior.copy()
    entry[0, 0] = np.nan
    close = prior.copy()
    close[0, 0] = 500  # Cannot profit from the asset that never filled.
    targets = np.array([[[0.25, -0.25], [0, 0], [0, 0]]])
    path = replay(dates, Marks(prior, entry, close), targets, np.array([True, True, False]), intraday=True, probe=0)
    assert path["unfilled_orders_5bp"].item() == 1
    assert path["probe_orders"][0, 0, 0] == 0.0025
    assert path["returns"][0, FEES.index(5), 0] < 0


def test_colab_retry_keeps_execution_identity_and_always_cleans_scope():
    calls = []
    delays = []
    inventory = []

    async def sleep(delay):
        delays.append(delay)

    async def call(name, args):
        calls.append((name, args))
        if name == "list_runtimes":
            return {"runtimes": [{"name": n} for n in inventory]}
        if name == "list_runtime_specs":
            return {
                "runtimeSpecs": [
                    {
                        "eligible": True,
                        "key": {
                            "accelerator": "A100",
                            "shape": "SHAPE_STANDARD",
                            "variant": "VARIANT_GPU",
                        },
                    }
                ]
            }
        if name == "create_runtime":
            inventory.append(f"runtimes/{args['runtimeId']}")
            return {"name": inventory[0]}
        if name == "create_session":
            return {"name": inventory[0] + "/sessions/" + args["sessionId"]}
        if name == "execute_code":
            attempt = sum(n == "execute_code" for n, _ in calls)
            if attempt <= 3:
                raise ColabFailure("colab_upstream_error" if attempt == 1 else "RATE_LIMITED")
            return {"stdout": "admitted"}
        if name == "delete_runtime":
            inventory.clear()
        return {}

    async def work(execute):
        assert (await execute("transfer_verified_bytes"))["stdout"] == "admitted"
        raise ValueError("study failed after transfer")

    with pytest.raises(ValueError, match="study failed"):
        asyncio.run(run_workload(work, call, accelerator="auto", pace_opaque_execute_errors=True, sleep=sleep))
    attempts = [args for name, args in calls if name == "execute_code"]
    assert len(attempts) == 4 and all(attempt == attempts[0] for attempt in attempts)
    uuid.UUID(attempts[0]["executionId"])
    assert [name for name, _ in calls[-3:]] == ["delete_session", "delete_runtime", "list_runtimes"]
    assert delays == [15, 30, 60] and inventory == []


def test_colab_worker_payload_excludes_build_timestamps(tmp_path):
    ranges = tmp_path / "ranges.npz"
    np.savez(ranges, dates=np.array(["2023-12-29"]))
    first = worker_source(ranges)
    os.utime(ranges, (1_799_000_000, 1_799_000_000))
    assert first == worker_source(ranges)
    with zipfile.ZipFile(io.BytesIO(first)) as zip_:
        assert all(entry.date_time[0] == 1980 for entry in zip_.infolist())
        assert zip_.read("ranges.npz") == ranges.read_bytes()


def test_parallel_signature_and_session_shape_handle_sparse_bars():
    torch = pytest.importorskip("torch")
    from bayn_research.kernels.intraday_loggrowth_ops import session_features
    from bayn_research.kernels.microstructure_ops import _levy_area_np

    rng = np.random.default_rng(25)
    close = 100 * np.exp(np.cumsum(rng.normal(0, 0.01, (3, 4, 78)), axis=-1))
    volume = rng.integers(10, 200, close.shape).astype(np.float64)
    vwap = close * rng.uniform(0.99, 1.01, close.shape)
    slots = np.array([78, 42, 78])
    close[0, 0, [0, 5, 28]] = np.nan
    close[1, 1, :35] = np.nan
    volume[2, 1] = 0
    x = [torch.from_numpy(a) for a in (close, volume, vwap, slots)]
    got = session_features(*x)
    expected = np.stack(_levy_area_np(close, volume, vwap, slots, 12, 1e-12), -1)
    np.testing.assert_allclose(got[..., :4].numpy(), expected, atol=1e-12, rtol=1e-10)
    opening = got[..., 4].numpy().tobytes()
    x[0][..., 6:] *= 1.2
    x[1][0, ..., -6:] *= 50
    changed = session_features(*x)
    assert opening == changed[..., 4].numpy().tobytes()
    assert np.nanmax(np.abs(got[..., 6].numpy() - changed[..., 6].numpy())) > 1


def _loss_components(torch, device):
    w = torch.tensor([[[0.3, -0.17]], [[0.21, -0.26]]], dtype=torch.float64, device=device, requires_grad=True)
    p = torch.tensor([[-0.1, -0.2]], dtype=torch.float64, device=device, requires_grad=True)
    r = torch.tensor([[0.03, -0.02]], dtype=torch.float64, device=device, requires_grad=True)
    b = torch.tensor([0.001], dtype=torch.float64, device=device, requires_grad=True)
    return w, p, r, b


def test_exact_growth_value_gradient_and_ruin():
    torch = pytest.importorskip("torch")
    from bayn_research.kernels.intraday_loggrowth_ops import cost_aware_log_growth

    torch.set_num_threads(1)
    w, p, r, b = _loss_components(torch, "cpu")

    def output(w, p, r, b):
        return cost_aware_log_growth(w, p, r, cost=0.005, borrow=b, liquidate=True)

    manual = np.log1p(0.3 * 0.03 + 0.17 * 0.02 - 0.005 * (0.4 + 0.03 + 0.47) - 0.001 * 0.17)
    assert output(w, p, r, b)[0].item() == pytest.approx(manual, abs=1e-15)
    assert torch.autograd.gradcheck(output, (w, p, r, b))
    one = torch.ones((1, 1))
    assert cost_aware_log_growth(one, one, -one, cost=0, borrow=0).isneginf().all()


def test_cuda_matches_reference_value_gradient_and_session_features():
    torch = pytest.importorskip("torch")
    pytest.importorskip("triton")
    if not torch.cuda.is_available():
        pytest.skip("CUDA device unavailable")
    from bayn_research.kernels.intraday_loggrowth_ops import cost_aware_log_growth, session_features

    w, p, r, b = _loss_components(torch, "cuda")
    reference = cost_aware_log_growth(w, p, r, cost=0.005, borrow=b, liquidate=True, fused=False)
    actual = cost_aware_log_growth(w, p, r, cost=0.005, borrow=b, liquidate=True, fused=True)
    torch.testing.assert_close(actual, reference, rtol=1e-12, atol=1e-12)
    for x, y in zip(
        torch.autograd.grad(actual.sum(), (w, p, r, b)), torch.autograd.grad(reference.sum(), (w, p, r, b)), strict=True
    ):
        torch.testing.assert_close(x, y, rtol=1e-12, atol=1e-12)
    close = torch.linspace(50, 70, 3 * 78, device="cuda", dtype=torch.float64).reshape(1, 3, 78)
    close[..., 7] = torch.nan
    volume = close.nan_to_num() * 100
    vwap = close * 0.999
    slots = torch.tensor([42], device="cuda")
    torch.testing.assert_close(
        session_features(close, volume, vwap, slots, fused=True),
        session_features(close, volume, vwap, slots, fused=False),
        equal_nan=True,
        rtol=1e-10,
        atol=1e-12,
    )


def test_label_purge_and_training_fit_never_use_unadmitted_returns():
    torch = pytest.importorskip("torch")
    from bayn_research.models.intraday_deep_loggrowth import Design, fit_walk_forward, label_rows

    torch.set_num_threads(1)
    n, assets = 416, 11
    mask = np.ones(n, dtype=bool)
    mask[170:182] = False
    rows, ends = label_rows(mask, 0, 250, horizon=10)
    assert (rows[ends] == np.array([150, 230])).all()
    assert not np.isin([160, 170, 180, 240, 250], rows).any()
    g = torch.Generator().manual_seed(23)
    x = torch.randn((n, assets, 4), generator=g)
    risk = torch.full((n, assets), 0.01)
    d = Design(x, risk, torch.zeros_like(risk), torch.ones_like(risk, dtype=torch.bool))
    returns = torch.randn((n, assets), generator=g) * 0.03
    masks = mask[None]
    borrow = torch.full((n,), 0.0002)
    original = fit_walk_forward(d, returns, borrow, masks, "linear", hedged=False)
    assert original[2].abs().max() > 0
    changed = returns.clone()
    changed[[160, 170, 180]] += 0.2  # Their intervals touch the masked gap.
    changed[250:] -= 0.15  # These labels were not mature at the 252-session refit.
    variant = fit_walk_forward(d, changed, borrow, masks, "linear", hedged=False)
    assert original[:3].numpy().tobytes() == variant[:3].numpy().tobytes()
    assert not torch.equal(original[-1], variant[-1])


def test_variance_cap_and_hedge_contract_are_enforced_on_ensemble():
    torch = pytest.importorskip("torch")
    from bayn_research.models.intraday_deep_loggrowth import MAX_VARIANCE_SHARE, SEEDS, Design, predict_path

    generator = torch.Generator().manual_seed(25)
    x = torch.randn((8, 27, 3), generator=generator)
    risk = torch.linspace(0.009, 0.1, 27).repeat(8, 1)
    beta = torch.linspace(-0.25, 0.55, 27).repeat(8, 1)
    eligible = torch.ones((8, 27), dtype=torch.bool)
    eligible[:, 3] = False
    theta = torch.randn((1, 1, len(SEEDS), 3), generator=generator) * 0.1
    w = predict_path(Design(x, risk, beta, eligible), theta, "linear", hedged=True)[0]
    assert (w != 0).any() and (w[:, -1] != 0).any()
    assert (w[:, 3] == 0).all()
    torch.testing.assert_close(w[:, :-1].sum(-1), torch.zeros(8), atol=1e-7, rtol=0)
    torch.testing.assert_close((w[:, :-1] * beta[:, :-1]).sum(-1) + w[:, -1], torch.zeros(8), atol=1e-7, rtol=0)
    risk_share = (w * risk).square()
    assert (risk_share.amax(-1) <= MAX_VARIANCE_SHARE * risk_share.sum(-1)).all()


def test_canonical_builder_rebuilds_features_and_fits_on_perturbed_bars_and_masks(monkeypatch):
    torch = pytest.importorskip("torch")
    from bayn_research.experiments import alpha25_strategy as strat
    from bayn_research.experiments.alpha25_data import HEDGE, SLOTS, STOCKS

    torch.set_num_threads(1)
    n = 300
    roster = (*STOCKS, HEDGE)
    m = len(roster)
    all_days = np.arange("2022-01-03", "2023-12-29", dtype="datetime64[D]")
    dates = all_days[np.is_busday(all_days)][:n].astype(str)
    rng = np.random.default_rng(2525)
    daily_close = 100.0 * np.exp(np.cumsum(rng.normal(0.0005, 0.015, (n, m)), axis=0))
    daily_open = daily_close * rng.uniform(0.992, 1.008, (n, m))
    daily_high = np.maximum(daily_open, daily_close) * rng.uniform(1.002, 1.02, (n, m))
    daily_low = np.minimum(daily_open, daily_close) * rng.uniform(0.98, 0.998, (n, m))
    daily_vol = rng.uniform(1e6, 5e6, (n, m))
    daily_bars = np.stack((daily_open, daily_high, daily_low, daily_close, daily_vol, daily_close), axis=-1)

    intraday_steps = np.exp(np.cumsum(rng.normal(0.0, 0.0015, (n, m, SLOTS)), axis=-1))
    close_5m = (daily_close[..., None] * intraday_steps / intraday_steps[..., -1:]).astype(np.float32)
    vwap_5m = (close_5m * rng.uniform(0.999, 1.001, (n, m, SLOTS))).astype(np.float32)
    vol_5m = rng.integers(1_000, 10_000, size=(n, m, SLOTS), dtype=np.int32)
    data = {
        "dates": dates,
        "symbols": np.asarray(roster),
        "close": close_5m,
        "volume": vol_5m,
        "vwap": vwap_5m,
        "open": daily_open.astype(np.float32),
        "slots": np.full(n, SLOTS, dtype=np.int32),
        "daily_symbols": np.asarray(roster),
        "daily_stock_mask": np.asarray([s != HEDGE for s in roster], dtype=bool),
        "daily_bars": daily_bars.copy(),
    }
    high = daily_high.astype(np.float32)
    low = daily_low.astype(np.float32)

    design_calls, fit_calls = [], []
    real_make_designs = strat.make_designs
    real_fit = strat.fit_walk_forward

    def spy_designs(*args, **kwargs):
        design_calls.append(1)
        return real_make_designs(*args, **kwargs)

    def spy_fit(*args, **kwargs):
        fit_calls.append(1)
        return real_fit(*args, **kwargs)

    monkeypatch.setattr(strat, "make_designs", spy_designs)
    monkeypatch.setattr(strat, "fit_walk_forward", spy_fit)

    trials = strat.build_trials(data, high, low, device="cpu")
    full_mask = np.ones(n, dtype=bool)
    base_w, base_mask = trials["25A-linear-ex-mstr"](dates, roster, daily_bars, full_mask)

    # Perturbing future bars must rebuild features + refit while keeping prefix weights bitwise identical.
    pivot = 260
    shocked = daily_bars.copy()
    shocked[pivot:, :, 0] *= 1.25
    shocked[pivot:, :, 3] *= 0.80
    shocked[pivot:, :, 1] = np.maximum(shocked[pivot:, :, 0], shocked[pivot:, :, 3]) * 1.03
    shocked[pivot:, :, 2] = np.minimum(shocked[pivot:, :, 0], shocked[pivot:, :, 3]) * 0.97
    shocked_w, _ = trials["25A-linear-ex-mstr"](dates, roster, shocked, full_mask)

    # Arbitrary train_mask not in any precomputed fold table must trigger a fresh fit and change post-cut weights.
    custom_mask = full_mask.copy()
    custom_mask[80:160] = False
    masked_w, _ = trials["25A-linear-ex-mstr"](dates, roster, daily_bars, custom_mask)

    assert len(design_calls) == 3
    assert len(fit_calls) == 3
    assert base_mask.any() and np.any(base_w[pivot:] != 0)
    assert base_w[:pivot].tobytes() == shocked_w[:pivot].tobytes()
    assert not np.array_equal(base_w[pivot:], shocked_w[pivot:])
    assert not np.array_equal(base_w[252:], masked_w[252:])
