import asyncio
import os
import subprocess
import sys
import zipfile
from collections import Counter
from pathlib import Path
from tempfile import TemporaryDirectory

import numpy as np
import pytest

from bayn_research.data import alpha43
from bayn_research.data.alpha28 import file_sha
from bayn_research.data.alpha39 import Panel
from bayn_research.data.alpha43 import align_yields, annual_yields, original_quality
from bayn_research.experiments import alpha43_colab, run_alpha43
from bayn_research.experiments.alpha39_colab import _matches_accelerator, run
from bayn_research.experiments.alpha43_colab import SPEC_ORDER
from bayn_research.experiments.alpha43_protocol import CAP, EVAL_START, PRIMARY, TRIALS, encoder_precision
from bayn_research.models.sec_nlp_lazy_prices import Fact, Filing
from bayn_research.playground.colab_runner import ColabFailure

CIK = "0000320193"
ORIGINAL = "0000320193-20-000001"
AMENDED = "0000320193-20-000002"


def test_original_quality_waits_one_complete_session_and_ignores_amendment():
    filing = Filing("AAPL", CIK, ORIGINAL, "10-Q", "2020-05-01", None, "2020-03-31", "a.htm")
    dates = ["2020-05-01", "2020-05-04", "2020-05-05", "2020-05-06", "2020-05-07"]
    facts = [
        Fact("assets", None, filing.period_end, filing.filed, ORIGINAL, 0, 100),
        Fact("income", "2020-01-01", filing.period_end, filing.filed, ORIGINAL, 0, 10),
        Fact("cash", "2020-01-01", filing.period_end, filing.filed, ORIGINAL, 0, 15),
        Fact("gross", "2020-01-01", filing.period_end, filing.filed, ORIGINAL, 0, 30),
        Fact("income", "2020-01-01", filing.period_end, "2020-05-05", AMENDED, 0, -50),
    ]
    aligned = original_quality(dates, [filing], facts)
    assert np.isnan(aligned[:2]).all()
    np.testing.assert_allclose(aligned[2:, :4], np.tile([0.30, 0.10, 0.15, 0.05], (3, 1)))


def test_yields_use_original_same_period_facts_and_do_not_invent_missing_issuance():
    filing = Filing("AAPL", CIK, ORIGINAL, "10-K", "2020-11-06", None, "2020-09-30", "a.htm")
    row = {"form": "10-K", "filed": filing.filed, "end": filing.period_end, "accn": ORIGINAL}
    gaap = {
        tag: {"units": {"USD": [{**row, "start": "2019-10-01", "val": value}]}}
        for tag, value in {
            "PaymentsForRepurchaseOfCommonStock": 30,
            "PaymentsOfDividendsCommonStock": 20,
            "ProceedsFromIssuanceOfCommonStock": 10,
            "NetCashProvidedByUsedInOperatingActivities": 80,
        }.items()
    }
    payload = {
        "cik": int(CIK),
        "facts": {
            "dei": {"EntityPublicFloat": {"units": {"USD": [{**row, "end": "2020-03-31", "val": 1000}]}}},
            "us-gaap": gaap,
        },
    }
    yields = annual_yields(payload, [filing], CIK)
    assert yields == {ORIGINAL: (0.04, 0.08)}
    dates = np.asarray(["2020-11-06", "2020-11-09", "2020-11-10"])
    aligned = align_yields(dates, [filing], yields)
    assert np.isnan(aligned[:2]).all()
    np.testing.assert_array_equal(aligned[2], [0.04, 0.08])
    del gaap["ProceedsFromIssuanceOfCommonStock"]
    missing, cash = annual_yields(payload, [filing], CIK)[ORIGINAL]
    assert np.isnan(missing) and cash == 0.08


def test_registered_grid_exercises_every_cadence_concentration_and_weighting():
    assert len({a.name for a in TRIALS}) == 12
    assert Counter(a.cadence for a in TRIALS) == {42: 4, 63: 4, 126: 4}
    assert Counter(a.k for a in TRIALS) == {15: 4, 20: 4, 25: 4}
    assert Counter(a.weighting for a in TRIALS) == {"precision": 6, "ridge": 6}
    assert PRIMARY in TRIALS


@pytest.mark.parametrize("second", ["SNOW", "MSFT"])
def test_dev_loader_preserves_roster_and_filters_only_pre_ipo_snow(second, tmp_path, monkeypatch):
    dates = np.asarray(["2020-09-15", "2020-09-16"])
    symbols = np.asarray(["AAPL", second])
    bars = np.ones((2, 2, 6))
    panel = Panel(dates, symbols, np.asarray(["XLK", "XLK"]), bars, np.zeros((2, 2)), np.zeros((2, 2, 3)), (), "")
    monkeypatch.setattr(alpha43, "read_pack", lambda *_: panel)
    supply = tmp_path / "alpha43.npz"
    np.savez(
        supply, dates=dates, symbols=symbols, accounting=np.ones((2, 2, 8)), spy_close=[200.0, 205.0], carry=[0.0, 0.0]
    )
    inputs = alpha43.load(tmp_path / "study.zip", "", supply, file_sha(supply))
    expected = bars.copy()
    if second == "SNOW":
        expected[0, 1] = np.nan
    np.testing.assert_array_equal(inputs.panel.bars, expected)
    np.testing.assert_array_equal(inputs.panel.symbols, symbols)


def test_colab_attempts_both_t4_shapes_and_cleans_up_rejected_precision():
    events = []
    resources = []
    expected = (
        ("H100", "SHAPE_STANDARD"),
        ("G4", "SHAPE_STANDARD"),
        ("A100", "SHAPE_HIGHMEM"),
        ("A100", "SHAPE_STANDARD"),
        ("L4", "SHAPE_STANDARD"),
        ("T4", "SHAPE_HIGHMEM"),
        ("T4", "SHAPE_STANDARD"),
    )
    specs = [{"accelerator": acc, "shape": shape, "variant": "VARIANT_GPU"} for acc, shape in expected]
    seen = []

    async def call(method, args):
        events.append(method)
        if method == "list_runtimes":
            return {"runtimes": [{"name": name} for name in resources]}
        if method == "list_runtime_specs":
            return {"runtimeSpecs": [{"key": s, "eligible": True} for s in reversed(specs)]}
        if method == "create_runtime":
            spec = args["runtime"]["runtimeSpec"]
            seen.append(spec)
            if spec["accelerator"] != "T4":
                raise ColabFailure("FAILED_PRECONDITION")
            resources.append("runtimes/" + args["runtimeId"])
            return {"name": resources[-1]}
        if method == "create_session":
            assert args["sessionId"] == "alpha43"
            return {"name": args["parent"] + "/sessions/alpha43"}
        if method == "delete_runtime":
            resources.remove(args["name"])
        return {}

    async def workload(_, spec):
        assert spec["accelerator"] == "T4"
        raise ColabFailure("alpha39_native_bf16_unavailable")

    async def sleep(_):
        return None

    with pytest.raises(ColabFailure, match="alpha39_no_gpu_allocated"):
        asyncio.run(run(call, workload, sleep=sleep, spec_order=SPEC_ORDER, session_id="alpha43"))
    assert seen == specs
    assert events.count("delete_session") == events.count("delete_runtime") == 2
    assert events[-1] == "list_runtimes" and not resources


@pytest.mark.parametrize(
    ("cleanup_issue", "failure"),
    [(None, None), ("delete_runtime", "PERMISSION_DENIED"), ("list_runtimes", "colab_cleanup_unconfirmed")],
)
def test_colab_retains_result_only_after_verified_runtime_teardown(cleanup_issue, failure):
    events = []
    resources = []
    spec = {"accelerator": "T4", "shape": "SHAPE_STANDARD", "variant": "VARIANT_GPU"}

    async def call(method, args):
        events.append(method)
        if method == "list_runtimes":
            return {"runtimes": [{"name": name} for name in resources]}
        if method == "list_runtime_specs":
            return {"runtimeSpecs": [{"key": spec, "eligible": True}]}
        if method == "create_runtime":
            resources.append("runtimes/" + args["runtimeId"])
            return {"name": resources[0]}
        if method == "create_session":
            return {"name": args["parent"] + "/sessions/" + args["sessionId"]}
        if method == "delete_session":
            raise ColabFailure("colab_tool_error")
        if method == "delete_runtime":
            if cleanup_issue == method:
                raise ColabFailure(failure)
            resources.remove(args["name"])
            if cleanup_issue == "list_runtimes":
                resources.append("runtimes/other")
            return {}
        pytest.fail(f"unexpected Colab call {method}")

    async def workload(_, granted):
        assert granted == spec
        return {"completed": True}

    task = run(call, workload, spec_order=(("T4", "SHAPE_STANDARD"),), session_id="alpha43")
    if failure is not None:
        with pytest.raises(ColabFailure, match=failure):
            asyncio.run(task)
        if cleanup_issue == "list_runtimes":
            assert resources == ["runtimes/other"]
    else:
        result = asyncio.run(task)
        assert result["completed"] and result["session_deleted"] and result["runtime_deleted"]
        assert result["session_delete_error"] == "colab_tool_error"
        assert result["runtimes_after_cleanup"] == []
        assert events[-3:] == ["delete_session", "delete_runtime", "list_runtimes"]


def test_g4_uses_observed_blackwell_device_name_and_vram():
    assert _matches_accelerator("G4", "NVIDIA RTX PRO 6000 Blackwell Server Edition", 95 * 1024**3)
    assert not _matches_accelerator("G4", "NVIDIA RTX 5090 Blackwell", 32 * 1024**3)
    assert not _matches_accelerator("G4", None, None)


def test_precision_routes_only_registered_hardware():
    for tier in ("H100", "G4", "A100", "L4"):
        assert encoder_precision(tier, True) == "bfloat16"
        assert encoder_precision(tier, False) is None
    assert encoder_precision("T4", False) == "float32"
    assert encoder_precision("T4", True) is None
    assert encoder_precision("CPU", False) is None
    assert encoder_precision("unregistered GPU", True) is None


def test_launcher_waits_for_slot_limit_before_starting_another_cycle(tmp_path, monkeypatch):
    paths = {}
    for name in alpha43_colab.INPUTS:
        path = tmp_path / name
        path.write_bytes(b"test")
        paths[name] = file_sha(path)
    run_alpha43._json(tmp_path / "launch.json", {"inputs": paths})
    events = []

    async def bridge(_, *, spec_order, session_id):
        assert spec_order == SPEC_ORDER and session_id == "alpha43"
        events.append("bridge")
        if len(events) == 1:
            raise ColabFailure("colab_runtime_limit_reached")
        return {"runtimes_after_cleanup": []}

    async def sleep(seconds):
        events.append(seconds)

    monkeypatch.setattr(alpha43_colab, "bridge", bridge)
    monkeypatch.setattr(alpha43_colab.asyncio, "sleep", sleep)
    result = asyncio.run(alpha43_colab.launch(tmp_path))
    assert events == ["bridge", 150, "bridge"]
    assert result["runtimes_after_cleanup"] == []


def test_staged_worker_imports_canonical_evaluator_at_colab_depth(monkeypatch):
    real_git = run_alpha43._git

    def git(*args):
        if args[0] == "status":
            return b""
        if args[0] == "show":
            return (run_alpha43.REPO / args[1].split(":", 1)[1]).read_bytes()
        return real_git(*args)

    monkeypatch.setattr(run_alpha43, "_git", git)
    monkeypatch.setattr(run_alpha43, "load", lambda *_: None)
    # A nested pytest tmp_path would hide the IndexError seen under Colab's /tmp/work.
    with TemporaryDirectory(prefix="alpha43-worker-", dir="/tmp") as directory:
        work = Path(directory).resolve()
        for name in ("study.zip", "alpha43.npz"):
            (work / name).write_bytes(b"mocked input admission")
        run_alpha43.stage(work)
        with zipfile.ZipFile(work / "worker.zip") as artifact:
            artifact.extractall(work)
        result = subprocess.run(
            [
                sys.executable,
                "-c",
                "from bayn_research.playground import evaluate; "
                "from bayn_research.experiments.ontology_bridge import ONTOLOGY_DIR; "
                "print(evaluate.__file__); print(ONTOLOGY_DIR)",
            ],
            cwd=work,
            env={**os.environ, "PYTHONPATH": str(work / "src")},
            capture_output=True,
            text=True,
            check=False,
            timeout=30,
        )
        assert result.returncode == 0, result.stderr
        evaluator, ontology = [Path(line) for line in result.stdout.splitlines()]
        assert evaluator.is_relative_to(work)
        assert ontology == work / "src/lab/docs/bayn/ontology"


def test_neutralization_preserves_support_and_solves_reduced_feasible_gross():
    torch = pytest.importorskip("torch")
    from bayn_research.models.alpha43_ensemble import neutral_book

    # At 100% gross the low beta long tail cannot finance an exactly hedged book under the cap.
    aim = torch.tensor([[1.0] * 12 + [-1.0] * 12 + [0.0]], dtype=torch.float64)
    beta = torch.tensor([[0.8] + [1.55] * 11 + [1.0] * 12 + [2.0]], dtype=torch.float64)
    result = neutral_book(aim, beta)
    assert (result * aim >= 0).all()
    assert result[0, -1] == 0
    assert result.abs().max() <= CAP + 1e-13
    assert result.abs().sum().item() == pytest.approx(2 * CAP * (1 + 0.2 / 0.55))
    assert result.sum().abs() < 1e-13
    assert (result * beta).sum().abs() < 1e-13
    assert (neutral_book(aim, torch.where(aim > 0, 2.0, 1.0)) == 0).all()


def test_hysteresis_keeps_an_incumbent_inside_the_buffer_then_exits():
    torch = pytest.importorskip("torch")
    from bayn_research.models.alpha43_ensemble import _tails

    scores = torch.arange(20, dtype=torch.float64)[None]
    allowed = torch.ones_like(scores, dtype=torch.bool)
    k = 4
    prior = _tails(scores, allowed, scores * 0, k)
    altered = scores.clone()
    altered[0, 19] = 14.5  # Rank six, outside Top-4 but still in the hold buffer.
    assert _tails(altered, allowed, prior, k)[0, 19] > 0
    altered[0, 19] = 12.5
    assert _tails(altered, allowed, prior, k)[0, 19] == 0


def test_maturity_and_prefix_with_real_stateful_tranche_rebuilds():
    torch = pytest.importorskip("torch")
    from bayn_research.models.alpha43_ensemble import Study, _fit

    torch.set_num_threads(2)
    n, symbols = EVAL_START + 90, 66
    generator = torch.Generator().manual_seed(4301)

    def rand(*shape):
        return torch.randn(shape, generator=generator, dtype=torch.float64)

    market = rand(n) * 0.008
    spy = 100 * (1 + market).cumprod(0)
    membership = torch.eye(11, dtype=torch.float64).repeat_interleave(6, dim=0)
    prices = 100 * (1 + market[:, None] + rand(n, symbols) * 0.02).cumprod(0)
    bars = prices[..., None].repeat(1, 1, 6)
    bars[..., 0] *= 1 + rand(n, symbols) * 0.005
    accounting, filing = rand(n, symbols, 8), rand(n, symbols, 6)
    first = Study(bars, spy, membership, accounting, filing)
    n_eval = n - EVAL_START
    fit = np.ones(n_eval, dtype=bool)
    full = first.paths(PRIMARY, fit, 4)
    p = EVAL_START + 42
    changed = bars.clone()
    changed[p:] *= 1 + 0.1 * rand(n - p, symbols, 6)
    alternate = Study(changed, spy, membership, accounting, filing).paths(PRIMARY, fit, 4)
    a = full.weights[:, : p - EVAL_START].contiguous()
    b = alternate.weights[:, : p - EVAL_START].contiguous()
    assert a.numpy().tobytes() == b.numpy().tobytes()
    assert torch.equal(full.reviews, alternate.reviews)
    assert (full.weights[:, p - EVAL_START :] != alternate.weights[:, p - EVAL_START :]).any()
    assert full.risk["gross"] <= 1 + 1e-12
    assert full.risk["name_cap"] <= CAP + 1e-12
    assert full.risk["beta_abs"] < 1e-10
    assert full.risk["warmup_mature_observations"] >= 63
    assert full.weights[:, 42:].abs().sum() > 0
    masked = torch.ones(n, dtype=torch.bool)
    masked[p] = False
    _, ridge, samples = _fit(first.rank, bars[..., 0], masked)
    _, unmasked, all_samples = _fit(first.rank, bars[..., 0], torch.ones_like(masked))
    assert torch.equal(ridge[:p], unmasked[:p])
    assert all_samples[p + 2] - samples[p + 2] == 3
