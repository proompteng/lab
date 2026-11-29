from __future__ import annotations

import asyncio
import json
import subprocess
import sys
from types import SimpleNamespace

import numpy as np
import pytest

from bayn_research.data.alpha34_equities import STOCKS
from bayn_research.data.alpha44 import original_facts, snapshots
from bayn_research.experiments.alpha44_protocol import (
    ARMS,
    FAMILIES,
    NATIVE_BOOKS,
    PILLAR_HISTORY,
    PRIMARY,
    WARMUP,
    registration,
)
from bayn_research.experiments.run_alpha42 import allocate
from bayn_research.experiments.run_alpha44 import PACKAGE, REGISTRATION, SOURCES, SRC
from bayn_research.playground.colab_runner import ColabFailure


def test_registration_locks_all_books():
    assert json.loads(REGISTRATION.read_bytes()) == registration()
    assert len(ARMS) == 12
    assert NATIVE_BOOKS == 504
    assert PRIMARY.label == "res_tug_xbrl_invvol:K20:R42_3tranche"
    assert WARMUP >= 504 and len(STOCKS) == 138 and "SNOW" not in STOCKS


def test_accession_matched_original_filing_and_full_session_lag(monkeypatch):
    from bayn_research.models import sec_nlp_lazy_prices as sec

    original = "0000320193-23-000001"
    restated = "0000320193-23-000002"
    monkeypatch.setattr(
        sec,
        "archive_filings",
        lambda *_: [
            SimpleNamespace(accession=original, filed="2023-06-01", period_end="2023-03-31"),
            SimpleNamespace(accession=restated, filed="2023-06-02", period_end="2023-06-30"),
        ],
    )

    def row(acc, value, **kwargs):
        return {
            "accn": acc,
            "val": value,
            "form": "10-Q",
            "end": "2023-03-31",
            "filed": "2023-06-01" if acc == original else "2023-06-02",
            **kwargs,
        }

    def tag(rows):
        return {"units": {"USD": rows}}

    client = SimpleNamespace(
        json=lambda _: {
            "cik": 320193,
            "facts": {
                "us-gaap": {
                    "Assets": tag([row(original, 100), row(restated, 1000)]),
                    "GrossProfit": tag([row(original, 23, start="2023-01-01")]),
                    "NetIncomeLoss": tag([row(original, 12, start="2023-01-01")]),
                    "NetCashProvidedByUsedInOperatingActivities": tag([row(original, 15, start="2023-01-01")]),
                }
            },
        }
    )
    key = "0000320193"
    facts = original_facts(client, "AAPL", key)
    assert {f.accession for f in facts} == {original}
    dates = np.array(["2023-06-01", "2023-06-02", "2023-06-05"])
    values = snapshots(dates, {key: facts}, facts[0].filed, 1)
    changed = snapshots(dates, {key: facts}, facts[0].filed, 2)
    assert np.isnan(values[:2]).all()
    assert values[:2].tobytes() == changed[:2].tobytes()
    np.testing.assert_allclose(values[-1, :4], [0.23, 0.12, 0.15, 0.03])
    np.testing.assert_allclose(changed[-1, :4], [0.115, 0.24, 0.075, -0.165])


def test_all_gpu_tiers_and_shared_slot_courtesy():
    specs = [
        ("H100", "SHAPE_STANDARD"),
        ("G4", "SHAPE_STANDARD"),
        ("A100", "SHAPE_HIGHMEM"),
        ("A100", "SHAPE_STANDARD"),
        ("L4", "SHAPE_STANDARD"),
        ("T4", "SHAPE_HIGHMEM"),
        ("T4", "SHAPE_STANDARD"),
    ]
    inventory = 0
    requested = []
    waits = []
    ops = []
    runtime = None

    async def sleep(delay):
        waits.append(delay)

    async def call(name, args):
        nonlocal inventory, runtime
        ops.append(name)
        if name == "list_runtimes":
            inventory += 1
            return {"runtimes": [{"name": "runtimes/one"}, {"name": "runtimes/two"}] if inventory == 1 else []}
        if name == "list_runtime_specs":
            return {
                "runtimeSpecs": [
                    {"eligible": True, "key": {"accelerator": a, "shape": s, "variant": "VARIANT_GPU"}}
                    for a, s in reversed(specs)
                ]
            }
        if name == "create_runtime":
            spec = args["runtime"]["runtimeSpec"]
            requested.append((spec["accelerator"], spec["shape"]))
            assert ops[-2] == "list_runtimes"
            if requested[-1] != specs[-1]:
                raise ColabFailure("FAILED_PRECONDITION")
            runtime = f"runtimes/{args['runtimeId']}"
            return {"name": runtime}
        if name == "create_session":
            return {"name": f"{runtime}/sessions/bayn"}
        return {}

    async def workload(_):
        return {"result": "verified test transport"}

    receipt = asyncio.run(allocate(workload, call, sleep=sleep, courtesy_seconds=150))
    assert waits[0] == 150
    assert requested == specs
    assert receipt["lease_minutes"] == 60 and receipt["runtimes_after_cleanup"] == []
    assert ops[-3:] == ["delete_session", "delete_runtime", "list_runtimes"]


def test_isolated_worker_sources_import(tmp_path):
    pytest.importorskip("torch")
    for name in SOURCES:
        destination = tmp_path / SRC / "bayn_research" / name
        destination.parent.mkdir(parents=True, exist_ok=True)
        destination.write_bytes((PACKAGE / name).read_bytes())
    code = f"""
import sys
from pathlib import Path
sys.path = [p for p in sys.path if Path(p).resolve() != Path({str(PACKAGE.parent)!r})]
sys.path.insert(0, {str(tmp_path / SRC)!r})
from bayn_research.experiments import alpha44_worker
assert Path(alpha44_worker.__file__).is_relative_to({str(tmp_path)!r})
assert len(alpha44_worker.canonical_trials.__name__) > 0
"""
    result = subprocess.run([sys.executable, "-I", "-c", code], capture_output=True, text=True, check=False)
    assert result.returncode == 0, result.stderr


def test_midranks_tie_missing_and_cohort_hysteresis():
    torch = pytest.importorskip("torch")
    from bayn_research.models.alpha44_book import midranks, side_book

    ranks = midranks(torch.tensor([[4.0, 2.0, 2.0, 1.0, torch.nan], [torch.nan, 0.0, torch.nan, torch.nan, torch.nan]]))
    torch.testing.assert_close(ranks[0], torch.tensor([0.5, 0.0, 0.0, -0.5, torch.nan]), equal_nan=True)
    assert ranks[1, 1] == 0
    order = torch.arange(8)[None, :]
    k = torch.tensor([[2]])
    eligible = torch.ones_like(order, dtype=torch.bool)
    old = torch.tensor([[0, 1, 1, 0, 0, -1, 0, -1]])
    got = side_book(order, order.flip((-1,)), old, eligible, k)
    assert got.tolist() == old.tolist()  # Third place is outside the entry tier, but inside the band.
    eligible[0, 2] = False
    assert side_book(order, order.flip((-1,)), got, eligible, k).tolist() == [[1, 1, 0, 0, 0, -1, 0, -1]]


def test_expanding_risk_parity_uses_mature_complete_intervals():
    torch = pytest.importorskip("torch")
    from bayn_research.models.alpha44_book import expanding_weights

    days = PILLAR_HISTORY + 20
    base = torch.arange(days, dtype=torch.float64).cos()[:, None]
    payoffs = base * torch.tensor([1.0, 2.0, 4.0], dtype=base.dtype)
    fit = torch.ones(days, dtype=torch.bool)
    fit[5] = False
    got = expanding_weights(payoffs, fit)
    earliest = PILLAR_HISTORY + 4
    assert torch.isnan(got[:earliest]).all()
    torch.testing.assert_close(
        got[earliest:], torch.tensor([4 / 7, 2 / 7, 1 / 7], dtype=base.dtype).expand_as(got[earliest:])
    )
    payoffs[5:8] = 99.0  # Any payoff that spans the embargoed day must be excluded.
    assert torch.equal(expanding_weights(payoffs, fit)[earliest:], got[earliest:])
    payoff_shock = payoffs.clone()
    payoff_shock[-2:] *= 7
    changed = expanding_weights(payoff_shock, fit)
    assert torch.equal(changed[earliest:-2], got[earliest:-2])
    assert changed[-1].isfinite().all()


def test_neutral_projection_on_prescribed_signs_and_causal_vol_cap():
    torch = pytest.importorskip("torch")
    from bayn_research.models.alpha44_book import neutral, sector_matrix, size

    n = len(STOCKS)
    raw = torch.zeros((3, n), dtype=torch.float64)
    raw[:, :25] = 1
    raw[:, 25:50] = -1
    beta = torch.linspace(0.7, 1.5, n, dtype=raw.dtype).repeat(3, 1)
    beta[0, 23:25] = 1.23  # Feasible, but a narrow overlap among the signs.
    beta[1, 0] = 1.4
    projected = neutral(raw, beta)
    assert (projected[:2].abs().sum(dim=-1) > 0).all()
    assert torch.count_nonzero(projected[2]) == 0  # Disjoint attainable betas.
    torch.testing.assert_close(projected.sum(dim=-1), torch.zeros(3, dtype=raw.dtype), atol=1e-12, rtol=0)
    assert ((projected * beta).sum(dim=-1).abs() < 1e-12).all()
    assert ((projected * raw) >= -1e-12).all() and torch.count_nonzero(projected[raw == 0]) == 0

    groups = sector_matrix(torch.device("cpu"))
    history = torch.ones((3, n, 63), dtype=torch.float32) * torch.linspace(-0.3, 0.3, 63)
    history[:, 25:] = 0
    quiet, _ = size(raw, beta, torch.zeros_like(history), groups)
    loud, forecast = size(raw, beta, history, groups)
    assert torch.all(loud.abs().sum(dim=-1) <= quiet.abs().sum(dim=-1))
    assert (forecast[:2] > 0.095).all() and (loud[:2].abs().sum(dim=-1) < quiet[:2].abs().sum(dim=-1)).all()
    assert quiet.abs().max().item() <= 0.045 + 1e-12
    assert (quiet.abs() @ groups).max().item() <= 0.30 + 1e-12


def test_price_pillars_match_shared_alpha42_regression_and_ignore_future_prices():
    torch = pytest.importorskip("torch")
    from bayn_research.models.alpha42_features import lag, leave_one_out, loadings
    from bayn_research.models.alpha44_book import price_pillars

    rng = np.random.default_rng(44)
    stocks = np.exp(rng.normal(0, 0.02, (450, len(STOCKS))).cumsum(axis=0))
    opens = stocks * np.exp(rng.normal(0, 0.01, stocks.shape))
    spy = np.exp(rng.normal(0, 0.01, 450).cumsum())
    data = [torch.from_numpy(x) for x in (opens, stocks, spy)]
    residual, tug, beta, _ = price_pillars(*data)
    lr, sr = np.log(stocks), np.log(spy)
    _, expected = loadings(lr - lag(lr), (sr - lag(sr))[:, None], leave_one_out(lr - lag(lr)))
    np.testing.assert_allclose(beta.numpy(), expected, rtol=1e-12, atol=1e-12)
    for item in data:
        item[423:] *= 1.31
    changed = price_pillars(*data)
    for original, after in zip((residual, tug, beta), changed[:3], strict=True):
        assert original[:423].numpy().tobytes() == after[:423].numpy().tobytes()
    assert not torch.equal(beta[423:], changed[2][423:])


def test_all_native_offsets_rotate_the_registered_cohorts():
    torch = pytest.importorskip("torch")
    from bayn_research.models.alpha44_book import Schedule

    review = 150
    schedule = Schedule(WARMUP + review, torch.device("cpu"), native=True)
    assert len(schedule.books) == NATIVE_BOOKS
    for row, (arm_index, offset) in enumerate(schedule.books):
        cadence = ARMS[arm_index].cadence
        step = cadence // 3
        found = schedule.mask[row].nonzero().flatten().tolist()
        assert found == list(range(offset % step, review, step))
    assert tuple(dict.fromkeys(arm.family for arm in ARMS)) == FAMILIES


def test_native_targets_are_non_cash_on_every_scheduled_synthetic_review():
    torch = pytest.importorskip("torch")
    from bayn_research.models.alpha44_book import Schedule, Signals, sector_matrix, targets

    length, assets = WARMUP + 64, len(STOCKS)
    rng = torch.Generator().manual_seed(7)
    options = {"dtype": torch.float64, "generator": rng}
    bars = torch.exp(0.02 * torch.randn((length, assets, 4), **options).cumsum(0))
    spy = torch.exp(0.01 * torch.randn(length, **options).cumsum(0))
    quality = torch.randn((length, assets, 5), **options)
    signals = Signals.from_bars(bars, spy, quality)
    blend, vol = signals.blends(torch.ones(length, dtype=torch.bool))
    schedule = Schedule(length, torch.device("cpu"), native=True)
    assert vol[schedule.first :].isfinite().all()
    weights, reviewed, forecasts = targets(signals, blend, schedule, sector_matrix(torch.device("cpu")))
    assert torch.equal(weights.abs().sum(dim=-1) > 0, reviewed)
    assert weights.sum(dim=-1).abs().max() < 1e-12
    assert forecasts.isfinite().all()


def test_worker_refuses_cpu_fallback(tmp_path, monkeypatch):
    torch = pytest.importorskip("torch")
    from bayn_research.experiments.alpha44_worker import run

    monkeypatch.setattr(torch.cuda, "is_available", lambda: False)
    with pytest.raises(RuntimeError, match="no CPU or ROCm fallback"):
        run(tmp_path, {})
