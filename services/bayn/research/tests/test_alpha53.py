import asyncio
import json
import subprocess
import sys
import zipfile

import numpy as np
import pytest

from bayn_research.experiments.alpha42_formal import _matches_accelerator
from bayn_research.experiments.alpha50_protocol import registration as alpha50_registration
from bayn_research.experiments.alpha53_formal import (
    CHECKPOINT_SHAPES,
    cpcv_cost,
    native_prefix_passes,
    verify_checkpoint,
)
from bayn_research.experiments.alpha53_protocol import LABELS, PRIMARY, PRIMARY_INDEX, SEEDS, registration
from bayn_research.experiments.run_alpha42 import allocate
from bayn_research.experiments.run_alpha44 import PACKAGE, SRC
from bayn_research.experiments.run_alpha53 import ALPHA53
from bayn_research.playground.colab_runner import ColabFailure


def test_protocol_freezes_capacity_and_only_replaces_the_long_structural_horizon():
    spec = json.loads(ALPHA53.registration_path.read_bytes())
    assert spec == registration()
    prior = alpha50_registration()
    assert spec["book"] == prior["book"] | {"tranche_depths": [1, 6]}
    assert spec["training"] == prior["training"] | {"width": 24, "seeds": list(SEEDS), "policies_per_fit": 20}
    assert SEEDS == (42, 217, 441, 809, 1301, 1777, 2311, 2903, 3571, 4219)
    assert spec["cpcv"] == prior["cpcv"]
    assert spec["bootstrap"] == prior["bootstrap"]
    assert spec["gates"] == prior["gates"]
    assert len(set(LABELS)) == 12
    assert spec["arms"] == [arm.replace(":K4", ":K6") for arm in prior["arms"]]
    assert LABELS[PRIMARY_INDEX] == PRIMARY == spec["primary"] == "res_tug_xbrl:K6"


def test_shared_allocation_waits_for_slot_then_uses_entire_gpu_ladder():
    ladder = [
        ("H100", "STANDARD"),
        ("G4", "STANDARD"),
        ("A100", "HIGHMEM"),
        ("A100", "STANDARD"),
        ("L4", "STANDARD"),
        ("T4", "HIGHMEM"),
        ("T4", "STANDARD"),
    ]
    specs = [{"variant": "VARIANT_GPU", "accelerator": gpu, "shape": f"SHAPE_{shape}"} for gpu, shape in ladder]
    cpu = {"variant": "VARIANT_CPU", "accelerator": "NONE", "shape": "SHAPE_STANDARD"}
    inventory = [{"name": "runtimes/other-one"}, {"name": "runtimes/other-two"}]
    delays, attempts, operations = [], [], []

    async def sleep(seconds):
        delays.append(seconds)
        if delays.count(150) == 5:
            inventory[:] = [row for row in inventory if not row["name"].startswith("runtimes/other")]

    async def call(name, args):
        operations.append(name)
        if name == "list_runtimes":
            return {"runtimes": inventory[:]}
        if name == "list_runtime_specs":
            return {"runtimeSpecs": [{"eligible": True, "key": spec} for spec in (*reversed(specs), cpu)]}
        if name == "create_runtime":
            assert not inventory and operations[-2] == "list_runtimes"
            spec = args["runtime"]["runtimeSpec"]
            attempts.append(spec)
            if spec != specs[-1]:
                raise ColabFailure("FAILED_PRECONDITION")
            runtime = {"name": "runtimes/" + args["runtimeId"]}
            inventory.append(runtime)
            return runtime
        if name == "create_session":
            return {"name": args["parent"] + "/sessions/" + args["sessionId"]}
        if name == "delete_session":
            return {}
        if name == "delete_runtime":
            inventory.clear()
            return {}
        pytest.fail(name)

    async def workload(_):
        return {"ran": True}

    receipt = asyncio.run(
        allocate(
            workload,
            call,
            sleep=sleep,
            courtesy_seconds=150,
            allowed_specs={(spec["accelerator"], spec["shape"]) for spec in specs},
        )
    )
    assert delays.count(150) == 5
    assert attempts == specs
    assert operations[-3:] == ["delete_session", "delete_runtime", "list_runtimes"]
    assert receipt == {"ran": True, "runtime_spec": specs[-1], "lease_minutes": 60, "runtimes_after_cleanup": []}
    assert _matches_accelerator("G4", "NVIDIA RTX PRO 6000 Blackwell Server Edition")


def test_checkpoint_rejects_narrow_or_incomplete_policy_bank(tmp_path):
    path = tmp_path / "checkpoint.npz"
    params = {name: np.zeros(shape, dtype=np.float32) for name, shape in CHECKPOINT_SHAPES.items()}
    np.savez(path, **params)
    verify_checkpoint(path)
    for bad in (params | {"embed": params["embed"][..., :12]}, params | {"log_tau": params["log_tau"][:10]}):
        np.savez(path, **bad)
        with pytest.raises(ValueError, match="width-24 checkpoint"):
            verify_checkpoint(path)


def test_cpcv_reports_selection_failures_without_replacing_primary():
    train = np.tile(np.arange(12, 0, -1, dtype=float), (20, 1))
    test = train.copy()
    test[:5, 0] = -1
    test[:4, PRIMARY_INDEX] = -0.5
    row = cpcv_cost(train, test)
    assert row["pbo"] == 0.25
    assert row["positive_test_fraction"] == 0.8
    assert {split["trainWinnerId"] for split in row["pbo_ranks"]} == {"res_only:K1"}
    test[0, 3] = np.nan
    row = cpcv_cost(train, test)
    assert not row["complete_folds"] and row["pbo"] is None


def test_isolated_zip_worker_import(tmp_path):
    pytest.importorskip("torch")
    bundle = tmp_path / "worker.zip"
    with zipfile.ZipFile(bundle, "w") as archive:
        for name in ALPHA53.sources:
            archive.write(PACKAGE / name, f"{SRC}/bayn_research/{name}")
    with zipfile.ZipFile(bundle) as archive:
        archive.extractall(tmp_path)
    code = f"""
import sys
from pathlib import Path
editable = Path({str(PACKAGE.parent)!r}).resolve()
sys.path = [entry for entry in sys.path if Path(entry).resolve() != editable]
sys.path.insert(0, {str(tmp_path / SRC)!r})
from bayn_research.experiments import alpha53_worker
from bayn_research.models import alpha53_capacity, alpha50_structure, alpha49_tranches, alpha42_cuda
for module in (alpha53_worker, alpha53_capacity, alpha50_structure, alpha49_tranches, alpha42_cuda):
    assert Path(module.__file__).is_relative_to({str(tmp_path)!r})
"""
    result = subprocess.run([sys.executable, "-I", "-c", code], capture_output=True, text=True, check=False)
    assert result.returncode == 0, result.stderr


def test_k6_uses_six_same_phase_tranches_and_retains_bitwise_prefix():
    torch = pytest.importorskip("torch")
    from bayn_research.data.alpha34_equities import SECTOR_COLUMNS, STOCKS
    from bayn_research.experiments.alpha53_worker import prefix_evidence
    from bayn_research.models.alpha49_tranches import Risk, constraint_audit, size
    from bayn_research.models.alpha53_capacity import targets

    n, a = 71, len(STOCKS)
    rng = torch.Generator().manual_seed(53)
    basis = torch.zeros((n, 12, a), dtype=torch.float64)
    beta = torch.randn(n, a, dtype=basis.dtype, generator=rng)
    for i, columns in enumerate(SECTOR_COLUMNS.values()):
        basis[:, i, columns] = len(columns) ** -0.5
        beta[:, columns] -= beta[:, columns].mean(dim=-1, keepdim=True)
    basis[:, -1] = beta / beta.norm(dim=-1, keepdim=True)
    risk = Risk(torch.ones(n, a, dtype=torch.bool), basis, basis.new_zeros(n, 8, a), basis.new_full((n, a), 0.02))
    price = torch.randn(n, 2, len(SEEDS), a, dtype=basis.dtype, generator=rng)
    quality = torch.randn(n, a, dtype=basis.dtype, generator=rng)
    book = targets(price, quality, risk)
    day = 67
    current_risk = Risk(
        *(getattr(risk, field)[day : day + 1] for field in ("available", "basis", "history", "diagonal"))
    )
    mean = book[torch.tensor([17, 27, 37, 47, 57, 67]), ::2].mean(dim=0, keepdim=True)
    torch.testing.assert_close(book[day : day + 1, 1::2], size(mean, current_risk), atol=1e-12, rtol=0)
    assert torch.unique(book.movedim(1, 0).reshape(12, -1), dim=0).shape[0] == 12
    assert constraint_audit(book, risk)["mean_target_gross"] == pytest.approx([1.0] * 12)

    prices, filings = price.clone(), quality.clone()
    prices[25:] *= -1
    filings[27:] *= -1
    row = {
        "causality": {
            "future_prices_and_spy": prefix_evidence(book, targets(prices, quality, risk), 25),
            "future_original_filings": prefix_evidence(book, targets(price, filings, risk), 27),
        }
    }
    assert native_prefix_passes([row])
    row["causality"]["future_original_filings"]["native_paths_changed"] -= 1
    assert not native_prefix_passes([row])


def test_worker_refuses_cpu_scoring(tmp_path, monkeypatch):
    torch = pytest.importorskip("torch")
    from bayn_research.experiments.alpha53_worker import run
    from bayn_research.models.alpha53_capacity import WidePolicyBank

    monkeypatch.setattr(torch.cuda, "is_available", lambda: False)
    with pytest.raises(RuntimeError, match="no CPU or ROCm fallback"):
        run(tmp_path, {})
    with pytest.raises(ValueError, match="requires CUDA"):
        WidePolicyBank(torch.device("cpu"))
