from __future__ import annotations

import json
import subprocess
import sys
import zipfile
from dataclasses import replace

import numpy as np
import pytest

from bayn_research.data.alpha34_equities import SECTOR_COLUMNS, STOCKS
from bayn_research.experiments.alpha42_formal import _matches_accelerator
from bayn_research.experiments.alpha49_protocol import ARMS, EXPERTS, LABELS, PHASES, PRIMARY, registration
from bayn_research.experiments.run_alpha42 import eligible_specs
from bayn_research.experiments.run_alpha44 import PACKAGE, SRC
from bayn_research.experiments.run_alpha49 import ALPHA49
from bayn_research.models.alpha42_features import SEEDS, WARMUP


def test_protocol_preserves_all_arms_and_only_ten_policies():
    protocol = json.loads(ALPHA49.registration_path.read_bytes())
    assert protocol == registration()
    assert len(STOCKS) == 138 and len(SECTOR_COLUMNS) == 11 and WARMUP == 555
    assert len(ARMS) == len(set(LABELS)) == 12
    assert PRIMARY == "res_tug_xbrl:p18:K2"
    assert tuple(range(10)) == PHASES
    assert SEEDS == (42, 217, 441, 809, 1301)
    assert len(EXPERTS) * len(SEEDS) == 10
    for expert in EXPERTS:
        assert expert.residual != expert.tug and not expert.macro
        assert expert.initial_tau_bp == 15 and expert.extra_cost_penalty == 0


def test_approved_gpu_ladder_includes_blackwell_and_t4_standard():
    ladder = [
        ("H100", "SHAPE_STANDARD"),
        ("G4", "SHAPE_STANDARD"),
        ("A100", "SHAPE_HIGHMEM"),
        ("A100", "SHAPE_STANDARD"),
        ("L4", "SHAPE_STANDARD"),
        ("T4", "SHAPE_HIGHMEM"),
        ("T4", "SHAPE_STANDARD"),
    ]
    specs = [{"accelerator": name, "shape": shape, "variant": "VARIANT_GPU"} for name, shape in ladder]
    mixed = [{"eligible": True, "key": spec} for spec in reversed(specs)]
    mixed += [{"eligible": True, "key": {"accelerator": "NONE", "shape": "SHAPE_STANDARD", "variant": "VARIANT_CPU"}}]
    assert eligible_specs({"runtimeSpecs": mixed}) == specs
    assert _matches_accelerator("G4", "NVIDIA RTX PRO 6000 Blackwell Server Edition")


def test_isolated_zip_worker_import(tmp_path):
    pytest.importorskip("torch")
    bundle = tmp_path / "worker.zip"
    with zipfile.ZipFile(bundle, "w") as archive:
        for name in ALPHA49.sources:
            archive.write(PACKAGE / name, f"{SRC}/bayn_research/{name}")
    with zipfile.ZipFile(bundle) as archive:
        archive.extractall(tmp_path)
    code = f"""
import sys
from pathlib import Path
editable = Path({str(PACKAGE.parent)!r}).resolve()
sys.path = [entry for entry in sys.path if Path(entry).resolve() != editable]
sys.path.insert(0, {str(tmp_path / SRC)!r})
from bayn_research.experiments import alpha49_worker
from bayn_research.models import alpha49_tranches, alpha42_cuda
for module in (alpha49_worker, alpha49_tranches, alpha42_cuda):
    assert Path(module.__file__).is_relative_to({str(tmp_path)!r})
"""
    result = subprocess.run([sys.executable, "-I", "-c", code], capture_output=True, text=True, check=False)
    assert result.returncode == 0, result.stderr


def test_seed_standardization_precedes_ensemble_and_conviction():
    torch = pytest.importorskip("torch")
    from bayn_research.models.alpha49_tranches import conviction

    s = torch.tensor([[-2.0, -0.5, 0.0, 1.0, 2.5]], dtype=torch.float64)
    price = s[:, None, None].repeat(1, 2, len(SEEDS), 1)
    price[:, :, 0] = 100 * s + 20
    price[:, :, 1] = -4 * s - 10  # This cancels one seed regardless of raw amplitude.
    available = torch.ones_like(s, dtype=torch.bool)
    quality = torch.full_like(s, torch.nan)
    conviction_scores = conviction(price, quality, available)
    standard = (s - s.mean()) / s.std(correction=0)
    torch.testing.assert_close(conviction_scores[:, 0], standard)
    torch.testing.assert_close(conviction_scores[:, 1], standard.sign() * standard.abs() ** 1.8)
    torch.testing.assert_close(conviction_scores[:, 3], conviction_scores[:, 1])


@pytest.fixture
def neutral_risk():
    torch = pytest.importorskip("torch")
    from bayn_research.models.alpha49_tranches import Risk

    n, a = 42, len(STOCKS)
    generator = torch.Generator().manual_seed(49)
    available = torch.ones(n, a, dtype=torch.bool)
    available[17:, STOCKS.index("RTX")] = False
    basis = torch.zeros(n, 12, a, dtype=torch.float64)
    beta = torch.randn(n, a, dtype=basis.dtype, generator=generator) * available
    for i, columns in enumerate(SECTOR_COLUMNS.values()):
        present = available[:, columns]
        count = present.sum(dim=-1, keepdim=True).to(basis.dtype)
        basis[:, i, columns] = present / count.sqrt()
        beta[:, columns] -= present * (beta[:, columns].sum(dim=-1, keepdim=True) / count)
    basis[:, -1] = beta / beta.norm(dim=-1, keepdim=True)
    return Risk(available, basis, basis.new_zeros(n, 8, a), basis.new_full((n, a), 0.02))


def test_concentration_repair_and_vol_cap_keep_full_feasible_gross(neutral_risk):
    from bayn_research.models.alpha42_cuda import project, risk_share
    from bayn_research.models.alpha49_tranches import constraint_audit, size

    raw = neutral_risk.basis.new_zeros((len(neutral_risk.available), 1, len(STOCKS)))
    raw[..., 0] = 5.0
    neutral = project(raw, neutral_risk.basis, neutral_risk.available)
    assert (risk_share(neutral, neutral_risk.diagonal) > 0.1).all()
    full = size(raw, neutral_risk)
    audit = constraint_audit(full, neutral_risk)
    assert audit["mean_target_gross"] == pytest.approx([1.0])
    assert audit["max_diagonal_share"] <= 0.10
    assert audit["max_unavailable_weight"] == 0
    shock = full.sign() * full.new_tensor([-0.02, 0.02] * 4)[None, :, None]
    bound = replace(neutral_risk, history=shock)
    clipped = constraint_audit(size(raw, bound), bound)
    assert clipped["max_forecast_vol"] == pytest.approx(0.10)
    assert clipped["mean_target_gross"][0] < 1


def test_overlap_uses_only_its_cadence_and_available_tranches():
    torch = pytest.importorskip("torch")
    from bayn_research.experiments.alpha49_worker import native_reviews
    from bayn_research.models.alpha49_tranches import overlap

    t = torch.arange(42, dtype=torch.float64).reshape(-1, 1, 1)
    for k in (1, 2, 4):
        expected = [np.mean(np.arange(day, max(-1, day - 10 * k), -10)) for day in range(len(t))]
        assert overlap(t, k).flatten().tolist() == expected
    phases = native_reviews(len(t), t.device)
    assert phases.sum(dim=0).eq(1).all()
    for p, row in enumerate(phases):
        assert row.nonzero().flatten().tolist() == list(range(p, len(t), 10))


def test_both_shocks_rebuild_tranches_without_touching_prefix(neutral_risk):
    torch = pytest.importorskip("torch")
    from bayn_research.experiments.alpha49_worker import prefix_evidence
    from bayn_research.models.alpha49_tranches import constraint_audit, targets

    n, a = neutral_risk.available.shape
    generator = torch.Generator().manual_seed(491)
    price = torch.randn(n, len(EXPERTS), len(SEEDS), a, dtype=torch.float64, generator=generator)
    quality = torch.randn(n, a, dtype=torch.float64, generator=generator)
    base = targets(price, quality, neutral_risk)
    for i, arm in enumerate(ARMS):
        # First tranche is the same as the K1 control, regardless of review offset.
        k1 = LABELS.index(f"{arm.mix}:{arm.power}:K1")
        torch.testing.assert_close(base[:10, i], base[:10, k1], atol=1e-12, rtol=0)
    assert constraint_audit(base, neutral_risk)["cash_targets"] == [0] * len(ARMS)
    changed_price = price.clone()
    changed_price[17:] *= -1
    changed_filing = quality.clone()
    changed_filing[19:] *= -1
    price_probe = prefix_evidence(base, targets(changed_price, quality, neutral_risk), 17)
    filing_probe = prefix_evidence(base, targets(price, changed_filing, neutral_risk), 19)
    assert price_probe["bitwise_prefix"] and price_probe["native_paths_changed"] == 120
    assert filing_probe["bitwise_prefix"] and filing_probe["native_paths_changed"] == 60
    assert filing_probe["price_only_unchanged"]


def test_worker_refuses_cpu_training_and_scoring(tmp_path, monkeypatch):
    torch = pytest.importorskip("torch")
    from bayn_research.experiments.alpha49_worker import run
    from bayn_research.models.alpha49_tranches import Experts

    with pytest.raises(ValueError, match="requires CUDA"):
        Experts(None, torch.device("cpu"))
    monkeypatch.setattr(torch.cuda, "is_available", lambda: False)
    with pytest.raises(RuntimeError, match="no CPU"):
        run(tmp_path, {})
