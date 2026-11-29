"""ALPHA-47 protocol, execution, and provenance regressions."""

import asyncio
import json
import subprocess
import sys
from types import SimpleNamespace

import numpy as np
import pytest

from bayn_research.experiments.alpha47_protocol import CONTROL, EXPERTS, LABELS, PRIMARY, registration
from bayn_research.experiments.run_alpha42 import allocate, eligible_specs
from bayn_research.experiments.run_alpha47 import PACKAGE, REGISTRATION, SRC, WORKER_SOURCES


def test_preregistration():
    expected = json.loads(REGISTRATION.read_bytes())
    assert expected == registration()
    assert expected["primary"] == PRIMARY == "res_tug_xbrl/lam045"
    assert expected["control"]["arm"] == CONTROL == "res_only/lam100_tau25"
    assert len(LABELS) == len(set(LABELS)) == 12
    assert len(expected["stocks"]) == 138
    assert expected["execution"]["phases"] == list(range(10))
    assert expected["training"]["seeds"] == [42, 217, 441, 809, 1301]
    assert expected["training"]["policies_per_fit"] == 10
    assert [(a.macro, a.initial_tau_bp, a.extra_cost_penalty) for a in EXPERTS] == [(False, 25, 1)] * 2
    assert [(a.residual, a.tug) for a in EXPERTS] == [(True, False), (False, True)]


def test_ladder_and_unbounded_courtesy_before_create():
    order = (
        ("H100", "SHAPE_STANDARD"),
        ("G4", "SHAPE_STANDARD"),
        ("A100", "SHAPE_HIGHMEM"),
        ("A100", "SHAPE_STANDARD"),
        ("L4", "SHAPE_STANDARD"),
        ("T4", "SHAPE_HIGHMEM"),
        ("T4", "SHAPE_STANDARD"),
    )
    specs = [
        {"eligible": True, "key": {"accelerator": name, "shape": shape, "variant": "VARIANT_GPU"}}
        for name, shape in reversed(order)
    ]
    assert [(s["accelerator"], s["shape"]) for s in eligible_specs({"runtimeSpecs": specs})] == list(order)
    calls, pauses = [], []
    inventory = [{"name": "runtimes/other-a"}, {"name": "runtimes/other-b"}]
    owned = None

    async def call(name, args):
        nonlocal owned
        calls.append(name)
        if name == "list_runtimes":
            return {"runtimes": inventory if len(pauses) < 4 else []}
        if name == "list_runtime_specs":
            return {"runtimeSpecs": specs}
        if name == "create_runtime":
            assert calls[-2] == "list_runtimes"
            assert args["runtime"]["runtimeSpec"]["accelerator"] == "H100"
            owned = "runtimes/" + args["runtimeId"]
            return {"name": owned}
        if name == "create_session":
            return {"name": owned + "/sessions/bayn"}
        assert name in {"delete_session", "delete_runtime"}
        return {}

    async def sleep(seconds):
        if seconds:
            pauses.append(seconds)

    async def score(_execute):
        return {"cuda": True}

    receipt = asyncio.run(allocate(score, call, sleep=sleep, courtesy_seconds=150))
    assert pauses == [150] * 4
    assert calls[-3:] == ["delete_session", "delete_runtime", "list_runtimes"]
    assert receipt["lease_minutes"] == 60
    assert receipt["runtimes_after_cleanup"] == []


def test_partial_adjustment_keeps_small_changes_and_first_entry_proportional():
    torch = pytest.importorskip("torch")
    from bayn_research.models.alpha47_cuda import partial_target

    n = 20
    desired = torch.tensor([[[0.001, -0.001] * (n // 2)]], dtype=torch.float64)
    basis = torch.full((1, 1, n), n**-0.5, dtype=desired.dtype)
    available = torch.ones((1, n), dtype=torch.bool)
    diagonal, history = torch.ones((1, n), dtype=desired.dtype), torch.zeros((1, 63, n), dtype=desired.dtype)
    empty = torch.zeros_like(desired)
    first = partial_target(desired, empty, basis, available, diagonal, history, 0.45)
    torch.testing.assert_close(first, 0.45 * desired, rtol=0, atol=1e-18)
    second = partial_target(desired, first, basis, available, diagonal, history, 0.45)
    torch.testing.assert_close(second, (1 - 0.55**2) * desired, rtol=0, atol=1e-18)
    assert torch.count_nonzero(second) == n
    concentrated = empty.clone()
    concentrated[0, 0, :2] = torch.tensor([0.001, -0.001])
    assert not partial_target(concentrated, empty, basis, available, diagonal, history, 0.45).any()


def test_native_phases_own_anchors_and_canonical_uses_phase_zero():
    torch = pytest.importorskip("torch")
    from bayn_research.models.alpha42_features import WARMUP
    from bayn_research.models.alpha47_cuda import LINEAR, Experts, blend

    sessions, n = 24, 20
    days = WARMUP + sessions
    bank = SimpleNamespace(
        available=torch.ones((days, n), dtype=torch.bool),
        basis=torch.full((days, 1, n), n**-0.5),
        diagonal=torch.ones((days, n)),
        history=torch.zeros((days, 63, n)),
    )
    engine = Experts.__new__(Experts)
    engine.book = bank
    engine.rate = torch.tensor([0.65, 0.45, 0.30] * (len(LINEAR) // 3)).repeat_interleave(5)
    pattern = torch.tensor([0.01, -0.01] * (n // 2)).reshape(1, 1, 1, n)
    levels = torch.arange(1, sessions + 1).view(-1, 1, 1, 1) / sessions
    price = (pattern * levels).expand(-1, 2, 5, -1)
    accounting = -2 * price[:, 0, :1]
    tau = torch.full((sessions, 2, 5, 1), 0.0025)
    raw, bands = blend(price, accounting, tau)
    torch.testing.assert_close(raw[:, LABELS.index(PRIMARY)], 0.7 * price[:, 0] + 0.3 * accounting)
    plan, (canonical, reviews) = engine.plan(raw, bands, canonical=True)
    dense, requested = plan.replay_targets()
    dense = dense.unflatten(0, (10, len(LABELS)))
    requested = requested.unflatten(0, (10, len(LABELS)))
    i = LABELS.index(PRIMARY)
    for phase in range(10):
        np.testing.assert_equal(requested[phase, i].nonzero().flatten().numpy(), np.arange(phase, sessions, 10))
        torch.testing.assert_close(dense[phase, i, phase], 0.45 * raw[phase, i, 0].double())
        torch.testing.assert_close(
            dense[phase, i, phase + 10], 0.55 * dense[phase, i, phase] + 0.45 * raw[phase + 10, i, 0].double()
        )
    np.testing.assert_equal(reviews.T, requested[0].numpy())
    np.testing.assert_equal(canonical[reviews], dense[0].transpose(0, 1).numpy()[reviews])


def test_isolated_worker_has_no_editable_source_dependency(tmp_path):
    pytest.importorskip("torch")
    for name in WORKER_SOURCES:
        path = tmp_path / SRC / "bayn_research" / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes((PACKAGE / name).read_bytes())
    probe = f"""
import sys
from pathlib import Path
checkout = Path({str(PACKAGE.parent)!r})
sys.path[:] = [p for p in sys.path if Path(p).resolve() != checkout]
sys.path.insert(0, {str(tmp_path / SRC)!r})
from bayn_research.experiments import alpha47_worker as worker
assert Path(worker.__file__).is_relative_to({str(tmp_path)!r})
assert len(worker.LABELS) == 12
"""
    subprocess.run([sys.executable, "-I", "-c", probe], check=True)


def test_canonical_review_pack_admits_only_equity_prices(tmp_path):
    pytest.importorskip("torch")
    import pyarrow as pa
    import pyarrow.parquet as pq

    from bayn_research.data.alpha34_equities import STOCKS
    from bayn_research.experiments.alpha47_worker import canonical_pack
    from bayn_research.models.alpha42_features import WARMUP
    from bayn_research.playground.dev_pack import load_daily, open_pack, sha256_file

    dates = np.arange("2016-01-04", "2018-01-01", dtype="datetime64[D]")[: WARMUP + 4].astype(str)
    panel = SimpleNamespace(
        dates=dates, stocks=np.ones((len(dates), len(STOCKS), 6)), baseline=np.zeros((len(dates), 2))
    )
    witness = tmp_path / "calendar.parquet"
    pq.write_table(pa.table({"timestamp": [f"{dates[WARMUP]}T14:30:00Z"]}), witness)
    binding = {"pack_sha256": "a" * 64, "calendar_sha256": sha256_file(witness)}
    path = canonical_pack(tmp_path, panel, binding)
    pack = open_pack(path, path.name)
    daily = load_daily(pack)
    np.testing.assert_equal(daily["equity_dates"], dates[WARMUP:])
    assert daily["equity_symbols"].tolist() == list(STOCKS)
    assert not np.isfinite(daily["crypto_bars"]).any()
    assert pq.read_schema(path / "intraday.parquet").names == ["timestamp"]


def test_canonical_strategy_loads_the_entire_trial_family(tmp_path, monkeypatch):
    pytest.importorskip("torch")
    from bayn_research.experiments import alpha47_worker
    from bayn_research.playground.cli import _load_strategy

    monkeypatch.setattr(alpha47_worker, "_builders", SimpleNamespace(build=lambda index, *_: index))
    strategy = tmp_path / "strategy.py"
    strategy.write_text(alpha47_worker.STRATEGY, encoding="ascii")
    trials, _ = _load_strategy(strategy)
    assert tuple(trials) == LABELS
    assert [build(None, None, None, None) for build in trials.values()] == list(range(len(LABELS)))


def test_formal_workload_validation_rejects_missing_draws_or_lookahead():
    from bayn_research.experiments.alpha47_formal import verify_run_row

    row = {
        "fitting": {
            "warmup_decisions": 27,
            "last_warmup_decision_index": 515,
            "refit_decisions": [2],
            "final_tau_bp": [[25] * 5, [25] * 5],
        },
        "constraints": {"gross": 1, "dollar": 0, "sector_beta": 0, "unavailable": 0, "diagonal_share": 0.1},
        "bootstrap": {
            "draws": 20_000,
            "mean_block": 20,
            "seed": 4759,
            "sessions": 760,
            "costs": [5, 10],
            "pooled_and_native_family_sizes": [12, 120],
            "phase_pooled_arms": {"white_rc_p": [0.1, 0.1], "hansen_spa_p": [0.1, 0.1]},
            "all_native_phases": {"white_rc_p": [0.1, 0.1], "hansen_spa_p": [0.1, 0.1]},
        },
    }
    verify_run_row(row, 760)
    row["bootstrap"]["draws"] = 19_999
    with pytest.raises(ValueError, match="resampling evidence"):
        verify_run_row(row, 760)
    row["fitting"]["last_warmup_decision_index"] = 525
    with pytest.raises(ValueError, match="causal expert training"):
        verify_run_row(row, 760)
