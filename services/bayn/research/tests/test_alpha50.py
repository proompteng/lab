import json
import subprocess
import sys
import zipfile

import numpy as np
import pytest

from bayn_research.experiments.alpha42_formal import _matches_accelerator
from bayn_research.experiments.alpha49_protocol import registration as alpha49_registration
from bayn_research.experiments.alpha50_formal import cpcv_cost, native_prefix_passes
from bayn_research.experiments.alpha50_protocol import LABELS, PRIMARY, PRIMARY_INDEX, registration
from bayn_research.experiments.run_alpha42 import eligible_specs
from bayn_research.experiments.run_alpha44 import ALPHA44, PACKAGE, SRC, launcher
from bayn_research.experiments.run_alpha50 import ALPHA50
from bayn_research.playground.colab_runner import Payload


def test_discovery_requires_per_session_turnover_for_the_zero_fee_family():
    from bayn_research.experiments.alpha44_formal import pooled_daily_turnover
    from bayn_research.experiments.alpha44_protocol import COSTS

    trades = np.zeros((2, 3, len(COSTS), 7))
    trades[0, 1, COSTS.index(0), 1] = 0.25
    trades[1, 2, COSTS.index(0), 2] = 0.5
    trades[:, :, COSTS.index(5), :] = 1
    actual = trades[:, :, COSTS.index(0)].mean(axis=1)
    paths = {"phase_full_turnover": trades.mean(axis=-1) * 252, "daily_turnover": actual}
    np.testing.assert_array_equal(pooled_daily_turnover(paths), actual)
    for bad in (actual[::-1], -actual, actual[:, :3], actual * np.nan, actual[:1], trades[:, 0, COSTS.index(5)]):
        with pytest.raises(ValueError, match="daily_turnover"):
            pooled_daily_turnover(paths | {"daily_turnover": bad})
    del paths["daily_turnover"]
    with pytest.raises(ValueError, match="daily_turnover"):
        pooled_daily_turnover(paths)


def test_registration_fixes_structural_controls_and_preserves_alpha49_training():
    spec = json.loads(ALPHA50.registration_path.read_bytes())
    assert spec == registration()
    assert spec["training"] == alpha49_registration()["training"]
    assert spec["training"]["policies_per_fit"] == 10
    assert spec["source"]["stocks"] == 138 and spec["source"]["crypto"] == spec["source"]["sealed_looks"] == 0
    assert spec["cpcv"] == alpha49_registration()["cpcv"]
    assert spec["cpcv"]["warmup_sessions"] == 555
    assert spec["book"]["conviction_exponent"] == 2.0
    assert spec["book"]["mixes_residual_tug_xbrl"] == {
        "res_only": [1, 0, 0],
        "tug_only": [0, 1, 0],
        "xbrl_only": [0, 0, 1],
        "res_tug": [0.6, 0.4, 0],
        "res_xbrl": [0.6, 0, 0.4],
        "res_tug_xbrl": [0.45, 0.25, 0.30],
    }
    assert spec["book"]["native_phases"] == list(range(10))
    assert len(LABELS) == len(set(LABELS)) == 12
    assert spec["primary"] == LABELS[PRIMARY_INDEX] == PRIMARY == "res_tug_xbrl:K4"


def test_eligible_ladder_and_detached_launch(tmp_path, monkeypatch):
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
    assert (
        eligible_specs({"runtimeSpecs": [{"eligible": True, "key": spec} for spec in (*reversed(specs), cpu)]}) == specs
    )
    assert _matches_accelerator("G4", "NVIDIA RTX PRO 6000 Blackwell Server Edition")

    import hashlib

    from bayn_research.experiments import run_alpha44

    payload_path = tmp_path / "bundle.zip"
    with zipfile.ZipFile(payload_path, "w") as archive:
        archive.writestr("sentinel", b"alpha50")
    payload = Payload(payload_path.read_bytes(), hashlib.sha256(payload_path.read_bytes()).hexdigest(), "2023-12-29", 1)
    monkeypatch.setattr(Payload, "remote_path", property(lambda _: str(payload_path)))
    monkeypatch.setattr(run_alpha44, "WORK", str(tmp_path / "work"))
    monkeypatch.setattr(run_alpha44, "worker_entry", lambda *_: "print('completed synthetic detached worker')\n")
    popen = subprocess.Popen
    launches = []

    def observe(*args, **kwargs):
        launches.append(kwargs["start_new_session"])
        return popen(*args, **kwargs)

    monkeypatch.setattr(subprocess, "Popen", observe)
    code = launcher(payload, {}, ["sentinel"], ALPHA50)
    namespace = {}
    exec(code, namespace)
    exec(code, namespace)
    assert launches == [True]
    assert namespace["study_worker"].wait(timeout=5) == 0
    assert (tmp_path / "work" / "progress.log").read_text().strip() == "completed synthetic detached worker"
    assert set(ALPHA44.outputs) < set(ALPHA50.outputs)


def test_isolated_zip_worker_import(tmp_path):
    pytest.importorskip("torch")
    bundle = tmp_path / "worker.zip"
    with zipfile.ZipFile(bundle, "w") as archive:
        for name in ALPHA50.sources:
            archive.write(PACKAGE / name, f"{SRC}/bayn_research/{name}")
    with zipfile.ZipFile(bundle) as archive:
        archive.extractall(tmp_path)
    code = f"""
import sys
from pathlib import Path
editable = Path({str(PACKAGE.parent)!r}).resolve()
sys.path = [entry for entry in sys.path if Path(entry).resolve() != editable]
sys.path.insert(0, {str(tmp_path / SRC)!r})
from bayn_research.experiments import alpha50_worker, alpha49_worker
from bayn_research.models import alpha50_structure, alpha49_tranches, alpha42_cuda
for module in (alpha50_worker, alpha49_worker, alpha50_structure, alpha49_tranches, alpha42_cuda):
    assert Path(module.__file__).is_relative_to({str(tmp_path)!r})
"""
    result = subprocess.run([sys.executable, "-I", "-c", code], capture_output=True, text=True, check=False)
    assert result.returncode == 0, result.stderr


def test_cpcv_keeps_primary_fold_hit_rate_separate_from_family_pbo():
    train = np.tile(np.arange(12, 0, -1, dtype=float), (20, 1))
    test = train.copy()
    test[:5, 0] = -1  # The in-sample winner places last in five splits.
    test[:4, PRIMARY_INDEX] = -0.5
    row = cpcv_cost(train, test)
    assert row["complete_folds"]
    assert row["pbo"] == 0.25
    assert row["positive_test_fraction"] == 0.8
    assert {split["trainWinnerId"] for split in row["pbo_ranks"]} == {"res_only:K1"}
    test[0, 3] = np.nan
    row = cpcv_cost(train, test)
    assert not row["complete_folds"] and row["pbo"] is None


def test_fixed_power_and_seed_scaling():
    torch = pytest.importorskip("torch")
    from bayn_research.models.alpha50_structure import conviction

    s = torch.tensor([[-2.0, -0.5, 0.0, 1.0, 2.5]], dtype=torch.float64)
    price = s[:, None, None].repeat(1, 2, 5, 1)
    price[:, 0, 0] = 100 * s + 20
    price[:, 0, 1] = -4 * s - 10
    price[:, 1] *= -1
    quality = s.roll(1, dims=1)
    result = conviction(price, quality, torch.ones_like(s, dtype=torch.bool))
    standardized = (s - s.mean()) / s.std(correction=0)
    squared = standardized.sign() * standardized.square()
    torch.testing.assert_close(result[:, 0], squared)
    torch.testing.assert_close(result[:, 1], -squared)
    torch.testing.assert_close(result[:, 2], squared.roll(1, dims=1))


def test_real_tranche_targets_are_distinct_and_filing_shock_only_moves_accounting_paths():
    torch = pytest.importorskip("torch")
    from bayn_research.data.alpha34_equities import SECTOR_COLUMNS, STOCKS
    from bayn_research.experiments.alpha50_worker import prefix_evidence
    from bayn_research.models.alpha49_tranches import Risk, constraint_audit
    from bayn_research.models.alpha50_structure import targets

    n, a = 42, len(STOCKS)
    g = torch.Generator().manual_seed(50)
    basis = torch.zeros((n, 12, a), dtype=torch.float64)
    beta = torch.randn(n, a, dtype=basis.dtype, generator=g)
    for i, columns in enumerate(SECTOR_COLUMNS.values()):
        basis[:, i, columns] = len(columns) ** -0.5
        beta[:, columns] -= beta[:, columns].mean(dim=-1, keepdim=True)
    basis[:, -1] = beta / beta.norm(dim=-1, keepdim=True)
    risk = Risk(torch.ones(n, a, dtype=torch.bool), basis, basis.new_zeros(n, 8, a), basis.new_full((n, a), 0.02))
    price = torch.randn(n, 2, 5, a, dtype=basis.dtype, generator=g)
    quality = torch.randn(n, a, dtype=basis.dtype, generator=g)
    base = targets(price, quality, risk)
    torch.testing.assert_close(base[:10, ::2], base[:10, 1::2], atol=1e-12, rtol=0)
    assert len(np.unique(base.movedim(1, 0).reshape(len(LABELS), -1).numpy(), axis=0)) == 12
    assert constraint_audit(base, risk)["mean_target_gross"] == pytest.approx([1.0] * 12)
    changed_price, changed_filing = price.clone(), quality.clone()
    changed_price[17:] *= -1
    changed_filing[19:] *= -1
    price_probe = prefix_evidence(base, targets(changed_price, quality, risk), 17)
    filing_probe = prefix_evidence(base, targets(price, changed_filing, risk), 19)
    row = {"causality": {"future_prices_and_spy": price_probe, "future_original_filings": filing_probe}}
    assert native_prefix_passes([row])
    assert filing_probe["native_paths_changed"] == 60
    filing_probe["native_paths_changed"] -= 1
    assert not native_prefix_passes([row])


def test_worker_refuses_cpu_scoring(tmp_path, monkeypatch):
    torch = pytest.importorskip("torch")
    from bayn_research.experiments.alpha50_worker import run

    monkeypatch.setattr(torch.cuda, "is_available", lambda: False)
    with pytest.raises(RuntimeError, match="no CPU or ROCm fallback"):
        run(tmp_path, {})
