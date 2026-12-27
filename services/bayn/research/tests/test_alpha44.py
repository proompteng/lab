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
    assert PRIMARY.label == "res_tug_xbrl_invvol:continuous_sector_beta_neutral:R42_3tranche"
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


def test_midranks_tie_missing_and_soft_tail_preserves_breadth():
    torch = pytest.importorskip("torch")
    from bayn_research.models.alpha44_book import midranks, soft_top30

    ranks = midranks(torch.tensor([[4.0, 2.0, 2.0, 1.0, torch.nan], [torch.nan, 0.0, torch.nan, torch.nan, torch.nan]]))
    torch.testing.assert_close(ranks[0], torch.tensor([0.5, 0.0, 0.0, -0.5, torch.nan]), equal_nan=True)
    assert ranks[1, 1] == 0

    scores = torch.linspace(-0.7, 0.9, len(STOCKS), dtype=torch.float64)
    tapered = soft_top30(scores)
    assert tapered.isfinite().all() and torch.count_nonzero(tapered) == len(STOCKS)
    torch.testing.assert_close((tapered / scores)[[0, 29, -30, -1]], tapered.new_tensor([1.0, 0.5, 0.5, 1.0]))


def test_proximal_deadband_stops_small_changes_without_freezing_material_trades():
    torch = pytest.importorskip("torch")
    from bayn_research.models.alpha44_book import proximal

    active = torch.tensor([[True, True, True, False]])
    aim = torch.tensor([[0.04, 0.0001, -0.01, -0.0301]], dtype=torch.float64)
    previous = torch.zeros_like(aim)
    previous[0, -1] = 0.01
    expected_band = 0.125 * (0.04 + 0.0001 + 0.01) / 3
    actual = proximal(aim, previous, active)
    torch.testing.assert_close(actual, aim.new_tensor([[0.04 - expected_band, 0.0, -0.01 + expected_band, 0.0]]))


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


def test_projection_preserves_full_breadth_and_neutralizes_every_sector_and_beta():
    torch = pytest.importorskip("torch")
    from bayn_research.models.alpha44_book import project, sector_matrix, size

    names = len(STOCKS)
    rng = torch.Generator().manual_seed(44)
    raw = torch.randn((2, names), dtype=torch.float64, generator=rng)
    beta = torch.randn((2, names), dtype=raw.dtype, generator=rng) + 1
    eligible = torch.ones_like(raw, dtype=torch.bool)
    eligible[1, :3] = False
    beta[~eligible] = torch.nan
    groups = sector_matrix(torch.device("cpu"))
    projected = project(raw, beta, eligible, groups)
    assert torch.count_nonzero(projected[0]) == names
    assert torch.count_nonzero(projected[~eligible]) == 0
    assert (projected @ groups).abs().max() < 1e-12
    assert (projected * beta.nan_to_num()).sum(dim=-1).abs().max() < 1e-12
    assert projected.sum(dim=-1).abs().max() < 1e-12

    swing = torch.linspace(-0.3, 0.3, 63, dtype=torch.float32)
    history = projected.sign().float()[..., None] * swing
    quiet, _ = size(projected, torch.zeros_like(history), groups, unit_gross=True)
    loud, forecast = size(projected, history, groups, unit_gross=True)
    assert (forecast > 0.095).all() and (loud.abs().sum(dim=-1) < quiet.abs().sum(dim=-1)).all()
    assert (quiet.abs() @ groups).max().item() <= 0.30 + 1e-12
    assert quiet.abs().max().item() <= 0.045 + 1e-12 and quiet.abs().sum(dim=-1).max() <= 1 + 1e-12
    assert (loud @ groups).abs().max() < 1e-12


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
    groups = sector_matrix(torch.device("cpu"))
    assert (weights @ groups).abs().max() < 1e-12
    phase_zero = [i for i, (_, offset) in enumerate(schedule.books) if not offset]
    canonical = Schedule(length, torch.device("cpu"), native=False)
    dense, mask, _ = targets(signals, blend, canonical, groups)
    assert torch.equal(mask, reviewed[phase_zero])
    assert torch.count_nonzero(dense[~mask]) > 0
    torch.testing.assert_close(dense[mask], weights[phase_zero][mask], rtol=1e-10, atol=1e-12)


def test_worker_refuses_cpu_fallback(tmp_path, monkeypatch):
    torch = pytest.importorskip("torch")
    from bayn_research.experiments.alpha44_worker import run

    monkeypatch.setattr(torch.cuda, "is_available", lambda: False)
    with pytest.raises(RuntimeError, match="no CPU or ROCm fallback"):
        run(tmp_path, {})


def test_formal_accepts_blackwell_and_requires_both_bootstrap_families():
    from bayn_research.experiments.alpha44_formal import _matches_accelerator, verify_bootstrap
    from bayn_research.experiments.alpha44_protocol import BLOCK_LENGTH, BOOTSTRAP_DRAWS, BOOTSTRAP_SEED

    assert _matches_accelerator("G4", "NVIDIA RTX PRO 6000 Blackwell Server Edition")
    assert not _matches_accelerator("L4", "NVIDIA RTX PRO 6000 Blackwell Server Edition")
    p_values = {"white_rc_p_5_10": [0.16, 0.71], "hansen_spa_p_5_10": [0.053, 0.49]}
    proof = {
        "draws": BOOTSTRAP_DRAWS,
        "mean_block": BLOCK_LENGTH,
        "seed": BOOTSTRAP_SEED,
        "sessions": 103,
        "phase_pooled_arms": p_values,
        "all_native_phases": p_values.copy(),
    }
    verify_bootstrap(proof, 103)
    proof["all_native_phases"]["hansen_spa_p_5_10"] = [0.0, 0.49]
    with pytest.raises(ValueError, match="invalid CUDA bootstrap p-values"):
        verify_bootstrap(proof, 103)


def test_manual_readback_checks_result_digest_and_empty_runtime_inventory(tmp_path):
    import hashlib
    import io
    import zipfile

    from bayn_research.experiments.alpha44_protocol import LABELS
    from bayn_research.experiments.run_alpha44 import accept_readback

    binding = {"source_commit": "A trial fixture, not CUDA evidence."}
    gpu = {
        "binding": binding,
        "primary": PRIMARY.label,
        "arms": list(LABELS),
        "authority_state": "OBSERVE",
        "sealed_looks": 0,
        "crypto_observations": 0,
        "cuda": "fixture",
        "device": "fixture",
        "workload_seconds": 1.0,
    }
    payload = io.BytesIO()
    with zipfile.ZipFile(payload, "w") as bundle:
        bundle.writestr("canonical.json", "{}")
        bundle.writestr("gpu.json", json.dumps(gpu))
        bundle.writestr("phases.npz", b"fixture")
    raw = payload.getvalue()
    manifest = {"binding": binding, "payload_sha256": "0" * 64}
    transport = {
        "payload_sha256": manifest["payload_sha256"],
        "result_sha256": hashlib.sha256(raw).hexdigest(),
        "lease_minutes": 60,
        "chunk_bytes": 180 * 1024,
        "runtimes_after_cleanup": [],
    }
    output = tmp_path / "result"
    with pytest.raises(ValueError, match="checksum, lease or cleanup mismatch"):
        accept_readback(raw + b"\n", manifest, transport, output)
    with pytest.raises(ValueError, match="checksum, lease or cleanup mismatch"):
        accept_readback(raw, manifest, transport | {"runtimes_after_cleanup": ["runtimes/still-owned"]}, output)
    assert not output.exists()
    accept_readback(raw, manifest, transport, output)
    assert json.loads((output / "gpu.json").read_bytes()) == gpu


def test_replay_preserves_float64_calendar_borrow_factors():
    torch = pytest.importorskip("torch")
    from bayn_research.experiments.alpha44_protocol import BORROW
    from bayn_research.experiments.alpha44_worker import opening_inputs

    tape = SimpleNamespace(
        days=np.array([1, 3, 4]),
        overnight=np.ones((4, 2)),
        intraday=np.ones((4, 2)),
        quoted=np.ones((4, 2), dtype=bool),
    )
    *_, spans = opening_inputs(tape, torch.device("cpu"))
    assert spans.dtype == torch.float64
    np.testing.assert_array_equal((BORROW * spans / 365).numpy(), BORROW * tape.days / 365)


def test_fixed_target_replay_proof_checks_loans_and_stale_gap_inventory():
    torch = pytest.importorskip("torch")
    from bayn_research.experiments.alpha44_protocol import BORROW, COSTS
    from bayn_research.experiments.alpha44_worker import replay_match
    from bayn_research.validation.portfolio import OpeningReplay

    dates = np.array(["2023-01-06", "2023-01-09", "2023-01-10", "2023-01-11", "2023-01-12"])
    bars = np.ones((len(dates), 2, 4))
    bars[2, 1] = np.nan
    tape = OpeningReplay(dates, bars)
    plan = np.tile([0.5, -0.5], (len(dates), 1))
    reviews = np.ones(len(dates), dtype=bool)
    reference = tape.run(plan, COSTS, annual_borrow=BORROW, long_only=None, rebalance_mask=reviews, defer_unquoted=True)
    series = tuple(torch.from_numpy(x.copy()) for x in (reference.returns, reference.turnover, reference.borrow))
    stale = torch.from_numpy(reference.stale_holding_days.sum(axis=-1))
    assert (stale == 1).all()
    assert all(error == 0 for error in replay_match(tape, (plan, reviews), series, stale).values())
    series[-1][0, 2] += 1e-10
    with pytest.raises(ValueError, match="short_borrow"):
        replay_match(tape, (plan, reviews), series, stale)
