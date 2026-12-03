"""Causal and fail-closed boundaries for the ALPHA-42 CUDA study."""

import asyncio
import hashlib
import json
import zipfile
from collections import Counter
from datetime import date
from types import SimpleNamespace

import numpy as np
import pytest

from bayn_research.data.alpha34_equities import SECTOR_COLUMNS, STOCKS
from bayn_research.experiments.alpha42_eval import calendar_view, stationary_distribution
from bayn_research.experiments.alpha42_formal import reference_adv, shadow_input
from bayn_research.experiments.run_alpha42 import (
    GPU_ORDER,
    OUTPUTS,
    REGISTRATION,
    SOURCE_ROOT,
    SOURCES,
    STATUS_CELL,
    allocate,
    eligible_specs,
    launcher,
)
from bayn_research.models.alpha42_features import (
    ARMS,
    CADENCE,
    EMBARGO,
    FEATURE_START,
    LABELS,
    PURGE,
    SEEDS,
    WARMUP,
    Panel,
    features,
    loadings,
    read_panel,
    registration,
    rolling_mean,
    training_trajectories,
)
from bayn_research.playground.colab_runner import ColabFailure
from bayn_research.playground.dev_pack import load_daily
from bayn_research.validation.cpcv import generate_cpcv_splits


def prices(sessions, symbols, seed):
    rng = np.random.default_rng(seed)
    close = 100 * np.exp(rng.normal(0, 0.018, (sessions, symbols)).cumsum(axis=0))
    open_ = close * rng.lognormal(0, 0.008, close.shape)
    high = np.maximum(open_, close) * 1.01
    low = np.minimum(open_, close) * 0.99
    return np.stack((open_, high, low, close, np.full_like(close, 10_000), (open_ + close) / 2), axis=-1)


def test_registration_matches_unchanged_canonical_fold_design():
    assert json.loads(REGISTRATION.read_bytes()) == registration()
    assert len(ARMS) == len(set(LABELS)) == 12
    assert len(SEEDS) == len(set(SEEDS)) == 5
    assert len(STOCKS) == 138
    assert len(SECTOR_COLUMNS) == 11


def test_every_split_has_mature_pre_evaluation_training_without_label_crossings():
    total = 2012
    bars = np.ones((total, 2, 6))
    available = np.arange(total)[:, None] >= FEATURE_START
    available = np.broadcast_to(available, bars.shape[:2])
    warm_mask = np.arange(total) < WARMUP - PURGE
    warmup = training_trajectories(bars, available, warm_mask, WARMUP)
    assert sum(map(len, warmup)) * CADENCE >= 252
    assert all(decision + CADENCE + 1 < WARMUP - PURGE for group in warmup for decision in group)
    splits = generate_cpcv_splits(total - WARMUP, k_test_groups=3, purge_sessions=PURGE, embargo_sessions=EMBARGO)
    assert len(splits) == 20
    for split in splits:
        mask = warm_mask.copy()
        mask[WARMUP + split.train_indices] = True
        assert training_trajectories(bars, available, mask, WARMUP) == warmup
        for group in training_trajectories(bars, available, mask, 1420):
            for decision in group:
                assert decision + CADENCE + 1 <= 1420
                assert mask[decision : decision + CADENCE + 2].all()

    broken = warmup[0][0] + CADENCE + 1
    bars[broken, 1] = np.nan
    after_gap = training_trajectories(bars, available, warm_mask, WARMUP)
    assert all(not (decision < broken <= decision + CADENCE + 1) for group in after_gap for decision in group)


def test_features_are_bitwise_causal_under_future_stock_and_etf_changes():
    n, pivot = 635, 588
    stocks, etfs = prices(n, len(STOCKS), 42), prices(n, 30, 24)
    etf_ids = ("SPY", *tuple(f"ETF-{i}" for i in range(29)))
    rtx = STOCKS.index("RTX")
    stocks[pivot - 5 : pivot - 2, rtx] = np.nan
    expected = features(stocks, etfs, etf_ids)
    altered_stocks, altered_etfs = stocks.copy(), etfs.copy()
    altered_stocks[pivot + 1 :] = prices(n - pivot - 1, len(STOCKS), 632)
    altered_etfs[pivot + 1 :] = prices(n - pivot - 1, 30, 296)
    actual = features(altered_stocks, altered_etfs, etf_ids)
    for name in ("stocks", "macro", "available", "basis", "risk_history", "diagonal_vol"):
        left, right = getattr(expected, name), getattr(actual, name)
        assert left[: pivot + 1].tobytes() == right[: pivot + 1].tobytes(), name
    assert not expected.available[pivot - 5 : pivot - 1, rtx].any()
    assert expected.macro.shape == (n, 30 * 3)
    basis = expected.basis[pivot]
    np.testing.assert_allclose(basis @ basis.T, np.eye(len(SECTOR_COLUMNS) + 1), atol=2e-6)
    assert not np.allclose(expected.stocks[pivot + 1 :], actual.stocks[pivot + 1 :])
    assert not np.allclose(expected.macro[pivot + 1 :], actual.macro[pivot + 1 :])


def test_residualization_removes_known_spy_and_sector_loadings():
    x = np.random.default_rng(408).normal(0, 0.018, (400, 1))
    sector = np.random.default_rng(159).normal(0, 0.013, x.shape) + 0.4 * x
    stock = 0.0001 + 1.1 * x - 0.4 * sector
    stock[250] += 0.15
    residual, market_beta = loadings(stock, x, sector)
    np.testing.assert_allclose(residual[180:250], 0, atol=5e-15)
    assert residual[250, 0] == pytest.approx(0.15)
    assert not np.isclose(market_beta[250, 0], 1.1)
    assert np.isnan(rolling_mean(np.array([1.0, np.nan, 2.0]), 3, minimum_fraction=1)[-1])


def test_input_rejects_sealed_calendar_before_decoding_price_members(tmp_path):
    p = tmp_path / "bad.npz"
    np.savez(
        p,
        equity_dates=np.array(["2024-01-02"]),
        equity_symbols=np.array(None, dtype=object),
        equity_bars=np.array(None, dtype=object),
        stock_mask=np.array(None, dtype=object),
        baseline=np.array(None, dtype=object),
    )
    with pytest.raises(ValueError, match="development sessions"):
        read_panel(p)


def test_canonical_calendar_only_contains_stock_prices_and_no_warmup(tmp_path):
    start = np.datetime64("2016-01-04")
    dates = start + np.arange(WARMUP + 20).astype("timedelta64[D]")
    stocks = prices(len(dates), len(STOCKS), 37)
    panel = Panel(dates.astype(str), stocks, (), np.zeros((len(dates), 0, 6)), np.zeros((len(dates), 2)))
    view = calendar_view(panel, tmp_path / "review", "0" * 64)
    actual = load_daily(view)
    np.testing.assert_array_equal(actual["equity_dates"], panel.dates[WARMUP:])
    np.testing.assert_array_equal(actual["equity_bars"], stocks[WARMUP:])
    assert actual["equity_symbols"].tolist() == list(STOCKS)
    assert not np.isfinite(actual["crypto_bars"]).any()
    assert view.manifest["source_pack_sha256"] == "0" * 64
    assert view.manifest["crypto_observations"] == 0


def specs():
    requested = [
        {"eligible": True, "key": dict(accelerator=model, shape=shape, variant="VARIANT_GPU")}
        for model, shape in reversed(GPU_ORDER)
    ]
    other = [
        {"eligible": True, "key": dict(accelerator="NONE", shape="SHAPE_STANDARD", variant="VARIANT_CPU")},
        {"eligible": False, "key": dict(accelerator="B200", shape="SHAPE_HIGHMEM", variant="VARIANT_GPU")},
    ]
    return {"runtimeSpecs": other + requested}


def test_eligible_specs_ranks_h100_and_g4_first():
    only_premium = {
        "runtimeSpecs": [
            {"eligible": True, "key": {"accelerator": "G4", "shape": "SHAPE_STANDARD", "variant": "VARIANT_GPU"}},
            {"eligible": True, "key": {"accelerator": "H100", "shape": "SHAPE_STANDARD", "variant": "VARIANT_GPU"}},
            {"eligible": True, "key": {"accelerator": "NONE", "shape": "SHAPE_STANDARD", "variant": "VARIANT_CPU"}},
        ]
    }
    assert [(s["accelerator"], s["shape"]) for s in eligible_specs(only_premium)] == [
        ("H100", "SHAPE_STANDARD"),
        ("G4", "SHAPE_STANDARD"),
    ]


def test_colab_retries_a_contended_round_and_releases_only_owned_cuda():
    order, sleeps, calls = [], [], Counter()
    runtimes = []

    async def sleep(seconds):
        sleeps.append(seconds)

    async def call(method, args):
        calls[method] += 1
        if method == "list_runtimes":
            return {"runtimes": [{"name": n} for n in runtimes]}
        if method == "list_runtime_specs":
            return specs()
        if method == "create_runtime":
            spec = args["runtime"]["runtimeSpec"]
            order.append((spec["accelerator"], spec["shape"]))
            if calls[method] < 2 * len(GPU_ORDER):
                raise ColabFailure("FAILED_PRECONDITION")
            name = "runtimes/" + args["runtimeId"]
            runtimes.append(name)
            return {"name": name}
        if method == "create_session":
            return {"name": args["parent"] + "/sessions/bayn"}
        if method == "delete_session":
            assert args["name"].split("/sessions")[0] == runtimes[0]
            return {}
        if method == "delete_runtime":
            runtimes.remove(args["name"])
            return {}
        raise AssertionError(method)

    async def workload(_execute):
        return {"done": True}

    assert [(s["accelerator"], s["shape"]) for s in eligible_specs(specs())] == list(GPU_ORDER)
    result = asyncio.run(allocate(workload, call, sleep=sleep))
    assert order == list(GPU_ORDER) * 2
    assert sleeps.count(180) == 1
    assert calls["delete_runtime"] == calls["delete_session"] == 1
    assert result["lease_minutes"] == 60
    assert result["done"] and result["runtimes_after_cleanup"] == [] == runtimes


def test_shadow_inputs_have_identical_benchmarks_and_no_capital_grant():
    day = date(2023, 12, 27)
    dates = (str(day), "2023-12-28")
    base = np.array([[0.003, 0.004], [0.001, 0.006]])
    carry = np.array([0, 0.001])
    control = shadow_input(dates, base, carry)
    treatment = shadow_input(dates, base, carry, [0.0, 0.012])
    for a, b in zip(control["sessions"], treatment["sessions"], strict=True):
        assert a["observations"] == b["observations"][:2]
        assert a["carryReturnMicros"] == b["carryReturnMicros"]
    assert treatment["sessions"][1]["actions"] == [
        {"_tag": "AuthorizeMicroExperiment", "sleeveId": "ALPHA-42", "killEpoch": 0}
    ]


def test_capacity_reference_excludes_only_names_without_trailing_quotes():
    marks = np.full((3, 3, 6), np.nan)
    marks[:, 0, 3:5] = [[10, 0], [10, 4], [10, 6]]
    marks[1:, 2, 3:5] = [[10, 8], [10, 12]]
    adv, count = reference_adv(marks)
    assert count == 2
    assert adv == pytest.approx(46)  # Interpolates between observed per-name medians of 40 and 100.

    with pytest.raises(ValueError, match="finite trailing ADV observations"):
        reference_adv(marks[:, 1:2])
    marks[:, 0, 4] = 0
    with pytest.raises(ValueError, match="positive trailing ADV reference"):
        reference_adv(marks[:, :2])


def test_differentiable_interval_charges_calendar_borrow_and_full_drift_turnover():
    torch = pytest.importorskip("torch")
    from bayn_research.models.alpha42_cuda import PolicyBank, interval

    w = torch.tensor([[[0.1, -0.1]]], dtype=torch.float64, requires_grad=True)
    prev = torch.zeros(1, 1, 2, 2, dtype=torch.float64)
    moves = torch.tensor([[[1.02, 0.98]]], dtype=torch.float64)
    close = torch.ones_like(moves)
    gaps = torch.tensor([[3]], dtype=torch.float64)
    fee = torch.tensor([0.0005, 0.001], dtype=torch.float64)
    returns, turnover, drift = interval(w, prev, torch.ones((1, 1), dtype=torch.bool), moves, close, gaps, fee)
    torch.testing.assert_close(turnover, torch.full_like(turnover, 0.2))
    expected = 0.004 - 0.2 * fee - 0.1 * 0.005 * 3 / 365
    torch.testing.assert_close(returns.expm1().flatten(), expected)
    assert (drift[..., 0] > 0.1).all()
    returns.sum().backward()
    assert w.grad is not None and (w.grad.abs() > 0).all()
    with pytest.raises(ValueError, match="require CUDA"):
        PolicyBank(90, torch.device("cpu"))
    with pytest.raises(ValueError, match="requires the same CUDA"):
        stationary_distribution(torch.zeros(100), torch.zeros(100, 12))


def test_soft_threshold_zero_inside_and_preserves_sector_neutrality():
    torch = pytest.importorskip("torch")
    from bayn_research.models.alpha42_cuda import soft_threshold, target

    torch.testing.assert_close(
        soft_threshold(torch.tensor([-0.04, -0.01, 0.01, 0.03]), 0.02), torch.tensor([-0.02, 0.0, 0.0, 0.01])
    )
    n = 20
    prev = torch.zeros((1, 1, n))
    aim = torch.tensor([0.04, -0.04] * (n // 2)).reshape(1, 1, n)
    mask = torch.ones((1, n), dtype=torch.bool)
    basis = torch.ones((1, 1, n)) / n**0.5
    vol = torch.full((1, n), 0.01)
    risk = torch.zeros((1, 5, n))
    held = target(aim * 0.1, prev, basis, mask, vol, risk, 0.01)
    assert not held.any()
    traded = target(aim, prev, basis, mask, vol, risk, 0.01)
    assert traded.abs().sum().item() == pytest.approx(0.60)
    assert traded.sum().abs().item() < 1e-7


def test_background_worker_launch_is_idempotent_and_status_binds_readback(tmp_path, capsys):
    package = tmp_path / "package.zip"
    package_root = SOURCE_ROOT / "bayn_research"
    members = tuple((package_root / name).as_posix() for name in ("__init__.py", "experiments/alpha42_eval.py"))
    body = "def run(root, binding):\n" + "".join(f"    (root / {name!r}).write_bytes(b'test')\n" for name in OUTPUTS)
    with zipfile.ZipFile(package, "w") as archive:
        archive.writestr(members[0], "")
        archive.writestr(members[1], body)
    digest = hashlib.sha256(package.read_bytes()).hexdigest()
    payload = SimpleNamespace(remote_path=str(package), sha256=digest)
    root = tmp_path / "work" / "alpha42"
    code = launcher(payload, {}, members, str(root))
    session = {}
    exec(code, session)
    pid = json.loads(capsys.readouterr().out)["pid"]
    worker = session["alpha42_worker"]
    try:
        exec(code, session)
        assert json.loads(capsys.readouterr().out)["pid"] == pid
        assert session["alpha42_worker"] is worker
        assert worker.wait(timeout=5) == 0
        exec(STATUS_CELL, session)
        result = json.loads(capsys.readouterr().out)
        raw = (root / "result.zip").read_bytes()
        assert result == {"returncode": 0, "bytes": len(raw), "sha256": hashlib.sha256(raw).hexdigest()}
    finally:
        if worker.poll() is None:
            worker.kill()
            worker.wait(timeout=5)


def test_colab_bundle_imports_canonical_evaluator_from_worker_layout(tmp_path):
    import subprocess
    import sys
    from pathlib import Path

    original = Path(__file__).resolve().parents[1] / "src" / "bayn_research"
    source = tmp_path / SOURCE_ROOT
    for name in SOURCES:
        target = source / "bayn_research" / name
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_bytes((original / name).read_bytes())
    subprocess.run(
        [
            sys.executable,
            "-I",
            "-c",
            "import sys; from pathlib import Path; "
            f"excluded = Path({str(original.parent.resolve())!r}); "
            "sys.path[:] = [p for p in sys.path if Path(p).resolve() != excluded]; "
            f"sys.path.insert(0, {str(source)!r}); "
            "from bayn_research.experiments.alpha42_eval import run; "
            "from bayn_research.experiments.ontology_bridge import ONTOLOGY_DIR; "
            f"assert str(ONTOLOGY_DIR) == {str(tmp_path / 'docs/bayn/ontology')!r}",
        ],
        check=True,
        cwd=tmp_path,
    )
