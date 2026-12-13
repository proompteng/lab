from __future__ import annotations

import base64
import hashlib
import io
import json
import sys
import zipfile
from contextlib import redirect_stdout
from types import SimpleNamespace

import numpy as np
import pytest

from bayn_research.experiments import alpha33_supply_chain_leadlag_gpu as model
from bayn_research.experiments import alpha33_workload as workload
from bayn_research.experiments import run_alpha33
from bayn_research.validation.portfolio import OpeningReplay


@pytest.fixture(scope="module")
def equity_panel():
    symbols = tuple(symbol for symbol in model.SYMBOLS if model.SECTOR_BY_SYMBOL[symbol] in ("XLK", "XLI", "XLF"))
    n = 339
    rng = np.random.default_rng(713)
    dates = (np.datetime64("2019-01-02") + np.arange(n)).astype(str)
    close = 70 * np.exp(np.cumsum(rng.normal(0, 0.015, (n, len(symbols))), axis=0))
    opened = close * np.exp(rng.normal(0, 0.012, close.shape))
    volume = rng.uniform(1e5, 1e6, close.shape)
    bars = np.stack(
        (opened, 1.03 * np.maximum(opened, close), 0.96 * np.minimum(opened, close), close, volume), axis=-1
    )
    return dates, symbols, bars


def compute(equity_panel, train=None, device="cpu"):
    dates, symbols, bars = equity_panel
    groups = model.sector_columns(symbols)
    panel = model.features(bars, groups)
    train = np.ones(len(dates), dtype=bool) if train is None else train
    graph = model.fit_graph(panel, train, 21, device)
    score = model.graph_scores(panel.momentum, graph)
    weights, mask = model.positions(panel, score, groups, *model.GRID[model.PRIMARY])
    return panel, graph, score, weights, mask


def test_dev_cutoff_rejects_before_decoding_prices_and_requires_equity_roster(equity_panel):
    dates, symbols, bars = equity_panel
    assert model.LAST == "2023-12-29"
    assert len(model.SYMBOLS) == 138 and len(model.SECTORS) == 11 and len(workload.TRIAL_IDS) == 12
    model.admit_panel(dates, symbols, bars, registered=False)
    changed = dates.copy()
    changed[-1] = "2024-01-02"
    with pytest.raises(ValueError, match="development cutoff"):
        model.admit_panel(changed, symbols, bars, registered=False)
    with pytest.raises(ValueError, match="registered US equities"):
        model.admit_panel(dates, (*symbols[:-1], "ZZZ/USD"), bars, registered=False)
    with pytest.raises(ValueError, match="138 SP100"):
        model.admit_panel(dates, symbols, bars)
    raw = io.BytesIO()
    np.savez(raw, dates=changed, symbols=np.array([{}], dtype=object), bars=bars, baseline=np.zeros((len(dates), 2)))
    raw.seek(0)
    with pytest.raises(ValueError, match="development cutoff"):
        workload.read_equities(raw)


def test_leader_rank_uses_trailing_dollars_and_score_uses_only_followers(equity_panel):
    _, symbols, bars = equity_panel
    groups = model.sector_columns(symbols)
    panel = model.features(bars, groups)
    row = model.WARMUP
    for cols in groups.values():
        trailing = bars[row - model.LIQUIDITY : row, cols]
        dollars = (trailing[..., 3] * trailing[..., 4]).sum(axis=0)
        leaders = cols[np.argsort(-dollars, kind="stable")[: (len(cols) + 2) // 3]]
        followers = np.setdiff1d(cols, leaders)
        np.testing.assert_array_equal(np.intersect1d(np.flatnonzero(panel.leaders[row]), cols), np.sort(leaders))
        assert np.isnan(panel.follower_score[row, leaders]).all()
        np.testing.assert_allclose(
            panel.follower_score[row, followers],
            panel.momentum[row - 1, leaders].mean() - panel.momentum[row - 1, followers],
        )


def test_ridge_matches_independent_equation_and_own_return_cannot_change_own_forecast(equity_panel):
    pytest.importorskip("torch")
    panel, graph, score, _, _ = compute(equity_panel)
    start = graph.anchors[0]
    raw = panel.momentum[start - model.FIT_WINDOW - 1 : start - 1]
    x = (raw - raw.mean(axis=0)) / raw.std(axis=0)
    raw_y = panel.returns[start - model.FIT_WINDOW : start]
    y = raw_y - raw_y.mean(axis=0)
    expected = np.linalg.solve(x.T @ x + model.RIDGE * len(x) * np.eye(x.shape[1]), x.T @ y)
    np.fill_diagonal(expected, 0)
    order = np.argsort(-np.abs(expected), axis=0, kind="stable")[: model.EDGES]
    sparse = np.zeros_like(expected)
    np.put_along_axis(sparse, order, np.take_along_axis(expected, order, axis=0), axis=0)
    np.testing.assert_allclose(graph.weights[0], sparse, atol=1e-13, rtol=0)
    assert np.count_nonzero(graph.weights.diagonal(axis1=1, axis2=2)) == 0
    i, j = np.argwhere(graph.weights[0] != 0)[0]
    momentum = panel.momentum.copy()
    momentum[start - 1, i] += 0.2
    altered = model.graph_scores(momentum, graph)
    assert altered[start, i].tobytes() == score[start, i].tobytes()
    assert altered[start, j] != score[start, j]


def test_strict_rolling_lag_and_purged_labels_survive_fresh_future_shock(equity_panel):
    pytest.importorskip("torch")
    dates, symbols, bars = equity_panel
    train = np.ones(len(dates), dtype=bool)
    train[211:219] = False
    _, graph, _, weights, mask = compute(equity_panel, train)
    labels = graph.anchors[0] + np.arange(-model.FIT_WINDOW, 0)
    assert graph.pairs[0] == sum(train[label - 6 : label + 1].all() for label in labels)
    assert graph.pairs[0] < train[labels].sum()
    pivot = graph.anchors[1]
    shocked = bars.copy()
    shocked[pivot:] *= np.random.default_rng(9).uniform(0.7, 1.3, (*shocked[pivot:].shape[:2], 1))
    _, new_graph, _, new_weights, new_mask = compute((dates, symbols, shocked), train)
    assert graph.weights[:2].tobytes() == new_graph.weights[:2].tobytes()
    assert weights[: pivot + 1].tobytes() == new_weights[: pivot + 1].tobytes()
    assert mask[: pivot + 1].tobytes() == new_mask[: pivot + 1].tobytes()
    assert np.any(weights[pivot + 1 :] != new_weights[pivot + 1 :])


def test_stock_projection_is_bitwise_invariant_to_pack_column_layout(equity_panel):
    pytest.importorskip("torch")
    dates, symbols, bars = equity_panel
    # The canonical pack selects stock columns with NumPy advanced indexing and keeps VWAP.
    mixed = np.concatenate([bars, bars[..., :1]], axis=-1)
    strided = mixed[:, list(range(len(symbols)))]
    assert not strided.flags.c_contiguous
    contiguous = compute(equity_panel)
    projected = compute((dates, symbols, strided))
    assert contiguous[3].tobytes() == projected[3].tobytes()
    assert contiguous[4].tobytes() == projected[4].tobytes()


@pytest.mark.parametrize("neutrality", ["dollar_beta", "sector_beta"])
def test_target_neutrality_and_variance_cap_after_turnover_deadband(equity_panel, neutrality):
    pytest.importorskip("torch")
    _, symbols, _ = equity_panel
    groups = model.sector_columns(symbols)
    panel, _, score, _, _ = compute(equity_panel)
    weights, mask = model.positions(panel, score, groups, "combined", 21, neutrality)
    assert np.any(weights[mask] != 0)
    assert np.abs(weights).sum(axis=1).max() <= 1 + 1e-12
    np.testing.assert_allclose(weights.sum(axis=1), 0, atol=1e-12)
    np.testing.assert_allclose((weights * np.nan_to_num(panel.beta)).sum(axis=1), 0, atol=1e-12)
    if neutrality == "sector_beta":
        for cols in groups.values():
            np.testing.assert_allclose(weights[:, cols].sum(axis=1), 0, atol=1e-12)
    risk = (weights * np.nan_to_num(panel.sigma)) ** 2
    assert np.all(risk <= model.VARIANCE_CAP * risk.sum(axis=1, keepdims=True) + 1e-15)
    # The cap cannot be met by a two-name book. It must return cash rather than relax the cap.
    mask = np.array([[True, True]])
    out = model.risk_weights(
        np.array([[1.0, -1.0]]), np.ones((1, 2)), np.ones((1, 2)), mask, (np.array([0, 1]),), full_gross=True
    )
    np.testing.assert_array_equal(out, [[0.0, 0.0]])


def test_variance_cap_iterations_cannot_change_an_already_feasible_prefix():
    small = np.sqrt(8.1 / 20)
    signals = np.array([[1.0, -1.0, *([small, -small] * 10)], [1.0, -1.0] * 11])
    sigma = np.ones_like(signals)
    beta = np.zeros_like(signals)
    eligible = np.ones_like(signals, dtype=bool)
    group = (np.arange(signals.shape[1]),)
    before = model.risk_weights(signals, sigma, beta, eligible, group, full_gross=True)
    shock = signals.copy()
    shock[1, 2:] = 0
    after = model.risk_weights(shock, sigma, beta, eligible, group, full_gross=True)
    assert after[1].sum() == 0 and not after[1].any()
    np.testing.assert_array_equal(before[0], after[0])
    assert before[0].tobytes() == after[0].tobytes()


@pytest.mark.parametrize("held_before_gap", [False, True])
def test_rtx_unquoted_neither_trades_an_old_holding_nor_partially_admits_a_new_book(held_before_gap):
    dates = np.array(["2020-03-27", "2020-03-30", "2020-03-31", "2020-04-01", "2020-04-06", "2020-04-07"])
    bars = np.full((len(dates), 2, 4), 100.0)
    bars[2:4, 0] = np.nan  # Columns are RTX and a quoted hedge.
    tape = OpeningReplay(dates, bars)
    aims = np.zeros((len(dates), 2))
    aims[:2] = [[0.25, -0.25], [-0.45, 0.45]]
    mask = np.array([held_before_gap, True, False, False, False, False])
    with pytest.raises(ValueError, match="has no quote"):
        tape.run(aims, (5,), annual_borrow=0.005, long_only=None, rebalance_mask=mask)
    result = tape.run(
        aims,
        (5,),
        annual_borrow=0.005,
        long_only=None,
        rebalance_mask=mask,
        defer_unquoted=True,
        record_order_units=True,
    )
    assert result.order_units is not None
    np.testing.assert_array_equal(result.order_units[0, 2:4], 0)
    assert result.stale_holding_days[0, 2:4].all() == held_before_gap
    assert np.all(result.order_units[0, 4] != 0)
    np.testing.assert_allclose(result.order_units[0, 4].sum(), 0, atol=1e-12)
    shock = bars.copy()
    shock[4, :, 3] *= [1.3, 0.9]
    alternative = OpeningReplay(dates, shock).run(
        aims,
        (5,),
        annual_borrow=0.005,
        long_only=None,
        rebalance_mask=mask,
        defer_unquoted=True,
        record_order_units=True,
    )
    assert alternative.order_units is not None
    assert alternative.order_units[0, :5].tobytes() == result.order_units[0, :5].tobytes()
    assert alternative.returns[0, 4] != result.returns[0, 4]


def test_cuda_matches_cpu_for_full_ridge_targets_and_next_open_returns(equity_panel, monkeypatch):
    torch = pytest.importorskip("torch")
    if not torch.cuda.is_available():
        pytest.skip("CUDA hardware required")
    monkeypatch.setenv("CUBLAS_WORKSPACE_CONFIG", ":4096:8")
    dates, _, bars = equity_panel
    _, cpu, _, cpu_weights, mask = compute(equity_panel)
    _, gpu, _, gpu_weights, gpu_mask = compute(equity_panel, device="cuda")
    np.testing.assert_array_equal(mask, gpu_mask)
    np.testing.assert_allclose(cpu.weights, gpu.weights, rtol=0, atol=1e-10)
    np.testing.assert_allclose(cpu_weights, gpu_weights, rtol=0, atol=1e-9)
    tape = OpeningReplay(dates, bars[..., :4])

    def net(weights):
        return tape.run(
            weights,
            workload.FEES,
            annual_borrow=workload.BORROW,
            long_only=None,
            rebalance_mask=mask,
            defer_unquoted=True,
        ).returns

    np.testing.assert_allclose(net(cpu_weights), net(gpu_weights), rtol=0, atol=1e-10)


def test_stationary_bootstrap_pairs_each_candidate_draw_with_its_incumbent_sessions():
    pytest.importorskip("torch")
    rng = np.random.default_rng(43)
    baseline = rng.normal(0, 0.01, size=(128, 2))
    incumbent = baseline.mean(axis=1)
    net = np.vstack((incumbent, incumbent - 0.001))
    first = workload.stationary_bootstrap(net, baseline, "cpu", reps=128)
    assert first == workload.stationary_bootstrap(net, baseline, "cpu", reps=128)
    assert set(first["seeds"]) == {str(s) for s in workload.BOOTSTRAP_SEEDS}
    for run in first["seeds"].values():
        paired = run["paired_log_growth_lift_5bp"]
        assert max(abs(paired[key]) for key in ("p025", "median", "p975")) < 1e-15
        assert run["sharpe_5bp"]["median"] > run["sharpe_10bp"]["median"]


@pytest.mark.parametrize(
    ("device", "cuda_version"),
    [
        ("NVIDIA H100 80GB HBM3", "13.0"),
        ("NVIDIA RTX PRO 6000 Blackwell Server Edition", "13.0"),  # G4 is a Colab alias.
        ("NVIDIA A100-SXM4-80GB", "13.0"),
        ("NVIDIA L4", "13.0"),
        ("Tesla T4", "13.0"),
        (None, "13.0"),
        ("AMD Instinct MI300X", None),
    ],
)
def test_gpu_command_uses_auto_and_admits_real_cuda_without_a_model_name_match(
    monkeypatch, tmp_path, device, cuda_version
):
    archive = io.BytesIO()
    with zipfile.ZipFile(archive, "w") as file:
        file.writestr("equities.npz", b"test equities")
    raw = archive.getvalue()
    digest = hashlib.sha256(raw).hexdigest()
    checkpoint = b"CUDA checkpoint"
    monkeypatch.setattr(run_alpha33.Payload, "remote_path", str(tmp_path / "remote.zip"))
    monkeypatch.setattr(
        run_alpha33,
        "payload_for",
        lambda _path, *, chunk_bytes: run_alpha33.Payload(raw, digest, model.LAST, 1, chunk_bytes=chunk_bytes),
    )
    monkeypatch.setattr(sys, "argv", ["run_alpha33", "gpu", "unused-input.npz", str(tmp_path)])
    monkeypatch.setattr(sys, "path", sys.path.copy())
    monkeypatch.setenv("CUBLAS_WORKSPACE_CONFIG", ":4096:8")
    monkeypatch.setitem(
        sys.modules,
        "torch",
        SimpleNamespace(
            cuda=SimpleNamespace(is_available=lambda: device is not None, get_device_name=lambda _: device),
            version=SimpleNamespace(cuda=cuda_version),
        ),
    )

    def print_receipt(source, _checkpoint, expected_accelerator, payload_sha256):
        assert source.read() == b"test equities"
        assert expected_accelerator in device.split()  # The digest-pinned workload's device check.
        print(
            json.dumps(
                {
                    "schema": "bayn.alpha33.cuda-receipt.v1",
                    "payload_sha256": payload_sha256,
                    "calendar": {"first": model.FIRST, "last": model.LAST, "sessions": model.SESSIONS},
                    "scope": {
                        "names": len(model.SYMBOLS),
                        "gics_sectors": len(model.SECTORS),
                        "crypto": 0,
                        "sealed_looks": 0,
                    },
                    "gpu": device,
                    "checkpoint": {"bytes": len(checkpoint), "sha256": hashlib.sha256(checkpoint).hexdigest()},
                    "timing": {},
                }
            )
        )

    async def execute(code):
        if code.startswith("from base64 import b64encode"):
            return {"stdout": base64.b64encode(checkpoint).decode("ascii")}
        with redirect_stdout(io.StringIO()) as stdout:
            exec(code, {})  # The exact upload and launch snippets that the bridge sends to Colab.
        return {"stdout": stdout.getvalue()}

    async def run_bridge(run, *, accelerator, lease_minutes=30, pace_opaque_execute_errors):
        assert (accelerator, lease_minutes, pace_opaque_execute_errors) == ("auto", 60, True)
        return {**await run(execute), "runtimes_after_cleanup": []}

    monkeypatch.setattr(workload, "print_receipt", print_receipt)
    monkeypatch.setattr(run_alpha33, "run_workload_on_bridge", run_bridge)
    if device is None or cuda_version is None:
        with pytest.raises(ValueError, match="requires a CUDA GPU"):
            run_alpha33.main()
        assert not (tmp_path / "gpu-receipt.json").exists()
    else:
        run_alpha33.main()
        receipt = json.loads((tmp_path / "gpu-receipt.json").read_text())
        assert receipt["gpu"] == device
        assert receipt["upload"]["chunk_bytes"] == 184_320
        assert (tmp_path / "gpu-checkpoint.npz").read_bytes() == checkpoint
