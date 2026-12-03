"""Behavior checks for ALPHA-45's trusted inputs, independent aims and live worker packaging."""

import json
import subprocess
import sys
from itertools import pairwise
from zipfile import ZipFile

import numpy as np
import pytest

from bayn_research.data.alpha45 import read_panel, shock_facts
from bayn_research.experiments.alpha45_protocol import LABELS, MIXES, PRIMARY, SCHEDULES, registration
from bayn_research.experiments.run_alpha45 import PACKAGE, REGISTRATION, SOURCE_ROOT, gpu_order, worker_source
from bayn_research.models.alpha42_features import WARMUP
from bayn_research.models.sec_nlp_lazy_prices import Fact, Filing
from bayn_research.playground.dev_pack import sha256_file
from bayn_research.validation.portfolio import OpeningReplay


def test_registration_keeps_all_arms_and_accelerators():
    assert json.loads(REGISTRATION.read_bytes()) == json.loads(json.dumps(registration()))
    assert len(set(LABELS)) == 12
    assert PRIMARY == "res_tug_xbrl/R21_2tranche_deadband_20bp"
    assert all(sum(mix) == pytest.approx(1) and min(mix) >= 0 for mix in MIXES.values())
    assert [(s.period, s.offsets, s.deadband_bp) for s in SCHEDULES] == [
        (21, (0,), 25),
        (21, (0, 10), 20),
        (42, (0, 21), 15),
    ]
    assert [*dict.fromkeys(a for a, _ in gpu_order())] == ["H100", "G4", "A100", "L4", "T4"]
    assert gpu_order().index(("A100", "SHAPE_HIGHMEM")) < gpu_order().index(("A100", "SHAPE_STANDARD"))
    assert gpu_order()[-1] == ("T4", "SHAPE_STANDARD")


def test_worker_import_does_not_use_editable_tree(tmp_path):
    path = tmp_path / "worker.zip"
    path.write_bytes(worker_source())
    with ZipFile(path) as bundle:
        bundle.extractall(tmp_path)
    subprocess.run(
        [
            sys.executable,
            "-I",
            "-c",
            f"""
import sys
from importlib.util import find_spec
from pathlib import Path
editable = Path({str(PACKAGE.parent)!r}).resolve()
sys.path[:] = [p for p in sys.path if Path(p).resolve() != editable]
sys.path.insert(0, {str(tmp_path / SOURCE_ROOT)!r})
from bayn_research.experiments import alpha45_gpu
assert Path(alpha45_gpu.__file__).is_relative_to(Path({str(tmp_path)!r}))
assert len(alpha45_gpu.LABELS) == 12
if find_spec('torch') is not None:
    from bayn_research.models import alpha45_cuda
    assert Path(alpha45_cuda.__file__).is_relative_to(Path({str(tmp_path)!r}))
""",
        ],
        check=True,
    )


def test_worker_rejects_the_sealed_calendar_before_loading_bars(tmp_path):
    path = tmp_path / "panel.npz"
    # Reading the object arrays would fail independently with allow_pickle=False.
    untrusted = np.array([None])
    np.savez(
        path,
        dates=["2024-01-02"],
        symbols=[],
        bars=untrusted,
        baseline=untrusted,
        quality=untrusted,
        filing_shocks=untrusted,
    )
    with pytest.raises(ValueError, match="only admits development sessions"):
        read_panel(path, sha256_file(path))


def test_future_original_filing_shock_waits_one_full_session():
    from bayn_research.data.alpha43 import original_quality

    cik = "0000320193"
    a, b = "0000320193-20-000001", "0000320193-20-000002"
    filings = [
        Filing("AAPL", cik, a, "10-Q", "2020-06-01", None, "2020-03-31", "a.htm"),
        Filing("AAPL", cik, b, "10-Q", "2020-08-07", None, "2020-06-30", "b.htm"),
    ]
    facts = []
    for f, start in zip(filings, ("2020-01-01", "2020-04-01"), strict=True):
        facts.extend(
            [
                Fact("assets", None, f.period_end, f.filed, f.accession, 0, 100.0),
                Fact("income", start, f.period_end, f.filed, f.accession, 0, 14.0),
            ]
        )
    # A comparison from a later accession must not rewrite the original quarter.
    facts.append(Fact("income", "2020-01-01", "2020-03-31", filings[1].filed, b, 0, 999.0))
    calendar = ["2020-06-02", "2020-06-03", "2020-08-07", "2020-08-10", "2020-08-11"]
    base = original_quality(calendar, filings, facts)
    shock = original_quality(calendar, filings, shock_facts(facts, filings, "2020-08-07"))
    assert base[:4].tobytes() == shock[:4].tobytes()
    assert np.isnan(base[0, 1])  # A full following session has not elapsed.
    assert base[1:, 1].tolist() == pytest.approx([0.14, 0.14, 0.14, 0.14])
    assert shock[4, 1] == pytest.approx(-0.28)


def test_training_uses_mature_fully_quoted_intervals_not_purged_sessions():
    pytest.importorskip("torch")
    from bayn_research.models.alpha45_cuda import training_windows

    available = quote = np.ones((700, 8), dtype=bool)
    fit = np.ones(700, dtype=bool)
    fit[WARMUP - 88 : WARMUP - 61] = False
    quote[WARMUP - 143, 2] = False
    for schedule in SCHEDULES:
        groups = training_windows(quote, available, fit, WARMUP, schedule)
        assert groups
        for group in groups:
            assert 1 <= len(group) <= 5
            assert all(prev[1] == nxt[0] for prev, nxt in pairwise(group))
            for begin, end in group:
                assert end + 1 <= WARMUP
                assert (begin - WARMUP) % schedule.period in schedule.offsets
                assert fit[begin : end + 2].all() and quote[begin + 1 : end + 2].all()


def test_expert_cancellation_happens_before_execution():
    torch = pytest.importorskip("torch")
    from bayn_research.models.alpha45_cuda import fuse

    # Nominal price aims oppose each other. Net aim is flat rather than two financed trades.
    base = torch.tensor([[0.5, -0.5], [-0.5, 0.5]])
    pair = torch.stack((base * 0.4, -base * 0.6), dim=0)[None]
    quality = torch.tensor([[0.2, -0.2]])
    fused = fuse(pair, quality)
    torch.testing.assert_close(fused[:, 1], torch.zeros_like(fused[:, 1]), atol=1e-7, rtol=0)
    torch.testing.assert_close(fused[0, 0, -1], pair[0, 0].mean(dim=0))
    # XBRL changes both accounting mixes but never the two price-only mixes.
    different = fuse(pair, -quality)
    assert torch.equal(fused[:, :2], different[:, :2])
    assert not torch.equal(fused[:, 2:], different[:, 2:])


def test_native_next_open_replay_matches_deferral_and_supersession():
    torch = pytest.importorskip("torch")
    from bayn_research.models.alpha45_cuda import next_open_cuda

    # The first pending book cannot fill, and the second supersedes it. A held gap then delays liquidation.
    dates = np.asarray(["2020-04-02", "2020-04-03", "2020-04-06", "2020-04-07", "2020-04-08", "2020-04-09"])
    marks = np.asarray([[10, 20, 30], [np.nan, 21, 31], [11, 19, 30], [12, np.nan, 28], [13, 23, 27], [14, 20, 25]])
    closes = marks * np.asarray([1.003, 0.998, 1.001])
    tape = OpeningReplay(dates, np.stack((marks, marks, marks, closes), axis=-1))
    planned = np.asarray([[0.5, -0.5, 0], [0, -0.5, 0.5], [0, 0, 0]])
    decisions = np.asarray([[0, 0], [1, 2], [2, 3]])
    orders = torch.tensor(np.repeat(planned[:, None, None, None, :], 2, axis=1), dtype=torch.float64)
    masks = torch.ones(orders.shape[:-1], dtype=torch.bool)
    costs = (0, 5, 10)
    returns, traded = next_open_cuda(tape, (decisions, orders, masks), costs, torch.device("cpu"))
    for p, days in enumerate(decisions.T):
        dense = np.zeros(tape.quoted.shape)
        dense[days] = planned
        result = tape.run(
            dense,
            costs,
            annual_borrow=0.005,
            long_only=None,
            rebalance_mask=np.isin(np.arange(len(dates)), days),
            defer_unquoted=True,
        )
        np.testing.assert_allclose(result.returns, returns[:, p, 0, 0, :].T, atol=2e-15, rtol=0)
        np.testing.assert_allclose(result.turnover, traded[:, p, 0, 0, :].T, atol=2e-15, rtol=0)
    assert traded[1, 0, 0, 0, 0] == 0
    assert traded[2, 0, 0, 0, 0] > 0
    assert traded[3, 0, 0, 0, 0] == 0


def test_native_phases_update_their_own_tranche_aim_before_one_deadband():
    torch = pytest.importorskip("torch")
    from bayn_research.models.alpha45_cuda import Signals, order_path

    # Synthetic fully eligible basis. Both halves are sector/dollar neutral.
    device = torch.device("cpu")
    sessions, assets = 55, 24
    signals = Signals.__new__(Signals)
    signals.device = device
    signals.basis = torch.zeros((WARMUP + sessions, 2, assets))
    signals.basis[:, 0, :12] = 12**-0.5
    signals.basis[:, 1, 12:] = 12**-0.5
    signals.available = torch.ones((WARMUP + sessions, assets), dtype=torch.bool)
    signals.diag = torch.full((WARMUP + sessions, assets), 0.01)
    signals.history = torch.zeros((WARMUP + sessions, 3, assets))
    aim = torch.tensor([1, -1] * (assets // 2)) / assets
    mixed = (aim[None, :] * torch.linspace(0.4, 1, sessions)[:, None])[:, None, None, :]
    schedule = SCHEDULES[1]
    days, weights, trades = order_path(signals, mixed, schedule, native=True)
    dense, mask = order_path(signals, mixed, schedule, native=False)
    assert days.shape[1] == schedule.period
    assert days[:3, :2].tolist() == [[0, 1], [10, 11], [21, 22]]
    torch.testing.assert_close(
        weights[0, 0, 0, 0], (mixed[0, 0, 0] / 2 - aim.sign() * 0.002).double(), atol=1e-8, rtol=0
    )
    assert trades[0].all()
    assert torch.count_nonzero(mask[:21]).item() == 2
    torch.testing.assert_close(weights[:3, 0], dense[days[:3, 0]], atol=1e-8, rtol=0)
    assert not torch.equal(weights[0, 0], weights[0, 1])  # Phase 1 reads its own first close.
    torch.testing.assert_close(weights.sum(dim=-1), torch.zeros_like(weights[..., 0]), atol=1e-8, rtol=0)
    assert weights.abs().sum(dim=-1).max() <= 1


def test_colab_waits_for_slots_then_uses_standard_t4_and_cleans_up():
    import asyncio

    from bayn_research.experiments.alpha39_colab import run
    from bayn_research.playground.colab_runner import ColabFailure

    attempted, sleeps, calls = [], [], []
    occupied = True
    runtime = None
    specs = [
        {"accelerator": a, "shape": s, "variant": "VARIANT_GPU"}
        for a, s in gpu_order()
        if s == "SHAPE_STANDARD" or a in ("A100", "T4")
    ]

    async def call(tool, args):
        nonlocal runtime, occupied
        calls.append(tool)
        if tool == "list_runtimes":
            if occupied:
                occupied = False
                return {"runtimes": [{"name": "runtimes/other-a"}, {"name": "runtimes/other-b"}]}
            return {"runtimes": [{"name": runtime}] if runtime else []}
        if tool == "list_runtime_specs":
            return {"runtimeSpecs": [{"key": s, "eligible": True} for s in specs]}
        if tool == "create_runtime":
            assert calls[-2] == "list_runtimes"
            spec = args["runtime"]["runtimeSpec"]
            attempted.append(spec)
            if spec != specs[-1]:
                raise ColabFailure("FAILED_PRECONDITION")
            runtime = "runtimes/" + args["runtimeId"]
            return {"name": runtime}
        if tool == "create_session":
            return {"name": runtime + "/sessions/" + args["sessionId"]}
        if tool == "delete_session":
            assert args["name"] == runtime + "/sessions/alpha45"
        elif tool == "delete_runtime":
            assert args["name"] == runtime
            runtime = None
        else:
            pytest.fail(f"unexpected tool {tool}")
        return {}

    async def sleep(seconds):
        sleeps.append(seconds)

    async def workload(_execute, spec):
        assert spec == specs[-1]
        return {"worked": True}

    result = asyncio.run(
        run(
            call,
            workload,
            sleep=sleep,
            progress=lambda _: None,
            spec_order=gpu_order(),
            session_id="alpha45",
            capacity_retry_seconds=150,
        )
    )
    assert sleeps[0] == 150
    assert attempted == specs
    assert result["worked"] and result["lease_minutes"] == 60
    assert result["session_deleted"] and result["runtime_deleted"] and result["runtimes_after_cleanup"] == []
    assert calls[-3:] == ["delete_session", "delete_runtime", "list_runtimes"]


def test_allocation_has_no_cycle_cap_and_preserves_noncapacity_errors(monkeypatch):
    import asyncio

    from bayn_research.experiments import run_alpha45
    from bayn_research.playground.colab_runner import ColabFailure

    sleeps, attempts = [], []

    async def bridge(_work, **kwargs):
        attempts.append(kwargs)
        if len(attempts) <= 4:
            raise ColabFailure("alpha39_no_gpu_allocated")
        if len(attempts) == 5:
            return {"assigned": "T4"}
        raise ColabFailure("colab_cleanup_unconfirmed")

    async def sleep(seconds):
        sleeps.append(seconds)

    monkeypatch.setattr(run_alpha45, "bridge", bridge)
    result = asyncio.run(run_alpha45.allocate(None, sleep=sleep))
    assert result == {"assigned": "T4", "previous_allocation_cycles": 4}
    assert sleeps == [150] * 4
    assert all(args["spec_order"] == gpu_order() for args in attempts)
    with pytest.raises(ColabFailure, match="colab_cleanup_unconfirmed"):
        asyncio.run(run_alpha45.allocate(None, sleep=sleep))


def test_colab_uses_late_allocation_instead_of_creating_a_second_runtime():
    import asyncio

    from bayn_research.experiments.alpha39_colab import run
    from bayn_research.playground.colab_runner import ColabFailure

    spec = {"accelerator": "H100", "shape": "SHAPE_STANDARD", "variant": "VARIANT_GPU"}
    creates, waits = [], []
    visible = False

    async def call(tool, args):
        nonlocal visible
        if tool == "list_runtimes":
            return {"runtimes": [{"name": "runtimes/" + creates[0]["runtimeId"]}] if visible else []}
        if tool == "list_runtime_specs":
            return {"runtimeSpecs": [{"key": spec, "eligible": True}]}
        if tool == "create_runtime":
            creates.append(args)
            raise ColabFailure("UNAVAILABLE" if len(creates) == 1 else "FAILED_PRECONDITION")
        if tool == "create_session":
            return {"name": args["parent"] + "/sessions/" + args["sessionId"]}
        if tool == "delete_runtime":
            assert visible and args["name"] == "runtimes/" + creates[0]["runtimeId"]
            visible = False
        else:
            assert tool == "delete_session"
        return {}

    async def sleep(seconds):
        nonlocal visible
        waits.append(seconds)
        if seconds == 150:
            visible = True

    async def work(_execute, picked):
        assert picked == spec and visible
        return {"ok": True}

    result = asyncio.run(
        run(
            call,
            work,
            spec_order=(("H100", "SHAPE_STANDARD"),),
            sleep=sleep,
            capacity_retry_seconds=150,
            progress=lambda _: None,
        )
    )
    assert len(creates) == 2 and creates[0] == creates[1]
    assert waits == [1, 150]
    assert result["ok"] and result["runtimes_after_cleanup"] == [] and not visible
