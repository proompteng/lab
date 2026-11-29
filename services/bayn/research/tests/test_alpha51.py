import json
import subprocess
import sys
import zipfile

import pytest

from bayn_research.experiments.alpha51_protocol import ARMS, CONVICTION, LABELS, MIXES, PRIMARY, registration
from bayn_research.experiments.run_alpha44 import PACKAGE, SRC
from bayn_research.experiments.run_alpha51 import ALPHA51, SPEC_ORDER


def test_committed_protocol_and_all_eligible_gpu_shapes():
    protocol = json.loads(ALPHA51.registration_path.read_bytes())
    assert protocol == registration()
    assert len(ARMS) == len(set(LABELS)) == 12
    assert len(set(MIXES.values())) == 6
    assert PRIMARY == "four_pillar:conc"
    assert CONVICTION["conc"] == ((0.9, 0.6, 0.3, 0.0), 1.5)
    expected = [
        ("H100", "SHAPE_STANDARD"),
        ("G4", "SHAPE_STANDARD"),
        ("A100", "SHAPE_HIGHMEM"),
        ("A100", "SHAPE_STANDARD"),
        ("L4", "SHAPE_STANDARD"),
        ("T4", "SHAPE_HIGHMEM"),
        ("T4", "SHAPE_STANDARD"),
    ]
    assert [shape for shape in SPEC_ORDER if shape in expected] == expected


def test_isolated_zip_worker_import_and_cuda_admission(tmp_path):
    pytest.importorskip("torch")
    bundle = tmp_path / "worker.zip"
    with zipfile.ZipFile(bundle, "w") as archive:
        for name in ALPHA51.sources:
            archive.write(PACKAGE / name, f"{SRC}/bayn_research/{name}")
    with zipfile.ZipFile(bundle) as archive:
        archive.extractall(tmp_path)
    script = f"""
import sys
from pathlib import Path
editable = Path({str(PACKAGE.parent)!r}).resolve()
sys.path = [p for p in sys.path if Path(p).resolve() != editable]
sys.path.insert(0, {str(tmp_path / SRC)!r})
from bayn_research.experiments import alpha51_worker
from bayn_research.models import alpha39_sec_gat, alpha51_book
from bayn_research.data import alpha39, alpha44
import torch
for module in (alpha51_worker, alpha39_sec_gat, alpha51_book, alpha39, alpha44):
    assert Path(module.__file__).is_relative_to({str(tmp_path)!r})
torch.cuda.is_available = lambda: False
try:
    alpha51_worker.run(Path({str(tmp_path)!r}), {{}})
except RuntimeError as error:
    assert "no CPU" in str(error)
else:
    raise AssertionError("worker accepted CPU scoring")
"""
    result = subprocess.run([sys.executable, "-I", "-c", script], capture_output=True, text=True, check=False)
    assert result.returncode == 0, result.stderr


@pytest.fixture
def risk():
    torch = pytest.importorskip("torch")
    from bayn_research.models.alpha49_tranches import Risk

    days, assets = 45, 64
    available = torch.ones((days, assets), dtype=torch.bool)
    basis = torch.zeros((days, 2, assets), dtype=torch.float64)
    basis[:, 0, :16] = 1 / 16**0.5
    basis[:, 1, 16:] = 1 / 48**0.5
    return Risk(available, basis, basis.new_zeros(days, 8, assets), basis.new_full((days, assets), 0.02))


def test_threshold_relaxes_for_undercoverage_and_nullspace_failure(risk):
    torch = pytest.importorskip("torch")
    from bayn_research.models.alpha49_tranches import constraint_audit
    from bayn_research.models.alpha51_book import sparse_tranches

    base = torch.linspace(-2, 2, 64, dtype=torch.float64)
    scores = base.expand(45, 1, 64).clone()
    scores[1] = base * 0.42  # Nobody clears 0.9.
    scores[2, :, :16] = 2  # Enough names clear 0.9, but their common sector exposure projects to zero.
    scores[2, :, 16:] = torch.linspace(-0.85, 0.85, 48, dtype=base.dtype)
    book, levels = sparse_tranches(scores, risk, *CONVICTION["conc"])
    assert levels[:4, 0].tolist() == [0.9, 0.6, 0.6, 0.9]
    assert constraint_audit(book, risk)["cash_targets"] == [0]
    assert book.abs().sum(dim=-1).flatten().tolist() == pytest.approx([1.0] * len(scores))
    with pytest.raises(ValueError, match="no noncash feasible direction"):
        sparse_tranches(scores * 0, risk, *CONVICTION["conc"])


def test_nlp_displacement_changes_only_exposed_books_without_touching_prefix(risk):
    torch = pytest.importorskip("torch")
    from bayn_research.experiments.alpha51_worker import prefix
    from bayn_research.models.alpha42_features import SEEDS
    from bayn_research.models.alpha49_tranches import constraint_audit
    from bayn_research.models.alpha51_book import targets

    n, a = risk.available.shape
    rng = torch.Generator().manual_seed(51)
    price = torch.randn((n, 2, len(SEEDS), a), generator=rng, dtype=torch.float64)
    quality = torch.randn((n, a), generator=rng, dtype=torch.float64)
    text = torch.randn((n, a), generator=rng, dtype=torch.float64)
    original, _, _ = targets(price, quality, text, risk)
    assert constraint_audit(original, risk)["cash_targets"] == [0] * len(ARMS)
    for pivot in (16, 23):
        changed = text.clone()
        changed[pivot:] *= -1
        altered, _, _ = targets(price, quality, changed, risk)
        zero_weight = [i for i, (mix, _) in enumerate(ARMS) if MIXES[mix][3] == 0]
        assert prefix(original, altered, pivot, zero_weight) == {
            "bitwise_prefix": True,
            "native_paths_changed": 40,
            "unexposed_arms_unchanged": True,
        }
