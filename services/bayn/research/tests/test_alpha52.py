import json
import subprocess
import sys
import zipfile

import numpy as np
import pytest

from bayn_research.experiments.alpha50_protocol import LABELS
from bayn_research.experiments.alpha52_formal import concentration_evidence
from bayn_research.experiments.alpha52_protocol import THRESHOLDS
from bayn_research.experiments.run_alpha44 import PACKAGE, SRC
from bayn_research.experiments.run_alpha50 import ALPHA50
from bayn_research.experiments.run_alpha52 import ALPHA52


def test_preregistration_retains_the_exact_grid_and_causal_training():
    spec = json.loads(ALPHA52.registration_path.read_bytes())
    predecessor = ALPHA50.protocol()
    assert spec == ALPHA52.protocol()
    for key in ("arms", "primary", "training", "xbrl", "source", "cpcv", "bootstrap", "gates"):
        assert spec[key] == predecessor[key]
    assert spec["book"]["conviction_thresholds"] == [0.85, 0.65, 0.45, 0.25, 0.0]
    assert spec["book"]["conviction_exponent"] == 1.5
    assert spec["book"]["minimum_names_above_threshold"] == 16


def test_concentration_receipt_distinguishes_conviction_names_from_book_holdings():
    observed = np.empty((21, 3, 4, len(LABELS)), dtype=np.uint8)
    observed[:, 0] = 0
    observed[:, 1] = 24
    observed[:, 2, :, ::2] = 20
    observed[:, 2, :, 1::2] = 40  # Overlapping tranches can own more than today's conviction names.
    observed[0, 0, 0, 0] = 2
    observed[0, 0, 0, 1] = 3
    row = concentration_evidence(observed, 4, 20)
    assert row["full_review"][LABELS[0]]["effective_threshold_counts"]["0.45"] == 1
    assert row["all_fold_targets"][LABELS[1]]["target_name_count_histogram"] == {"40": 80}
    observed[0, 0, 0, 0] = len(THRESHOLDS)
    with pytest.raises(ValueError, match="invalid threshold choice"):
        concentration_evidence(observed, 4, 20)


def risk_for(score):
    from bayn_research.models.alpha49_tranches import Risk

    basis = score.new_full((len(score), 2, score.shape[-1]), score.shape[-1] ** -0.5)
    basis[:, -1] = 0  # All assets have identical beta; dollar neutrality implies beta neutrality.
    return Risk(
        score.new_ones((len(score), score.shape[-1]), dtype=bool),
        basis,
        score.new_zeros((len(score), 3, score.shape[-1])),
        score.new_ones((len(score), score.shape[-1])),
    )


def test_first_feasible_threshold_is_selected_independently_for_sparse_and_degenerate_supports():
    torch = pytest.importorskip("torch")
    from bayn_research.models.alpha49_tranches import constraint_audit
    from bayn_research.models.alpha52_concentration import _choose

    score = torch.zeros((1, 3, 48), dtype=torch.float64)
    score[:, 0, :20] = torch.tensor([1.6, -1.6] * 10)
    score[:, 0, 20] = 0.85  # The rule is strictly greater than c.
    score[:, 1, :10] = torch.tensor([1.4, -1.4] * 5)
    score[:, 1, 10:26] = torch.tensor([0.75, -0.75] * 8)
    score[:, 2, :20] = 1.4  # Enough names, but a one-sided constant aim has no neutral projection.
    score[:, 2, 20:40] = -0.75
    risk = risk_for(score)
    weights, levels, names = _choose(score, risk)
    assert levels.tolist() == [[0, 1, 1]]
    assert names.tolist() == [[20, 26, 40]]
    assert (weights[0, 0, 20:] == 0).all()
    assert constraint_audit(weights, risk)["mean_target_gross"] == pytest.approx([1.0] * 3)
    # The accepted row uses signed power 1.5, not just thresholded equal weights.
    expected_ratio = ((1.4 - 0.65) / (0.75 - 0.65)) ** 1.5
    assert (weights[0, 1, 0] / weights[0, 1, 10]).item() == pytest.approx(expected_ratio, rel=2e-6)
    score[:, 1, 10:] = 0
    with pytest.raises(ValueError, match=r"K1 failed at c=0\.0"):
        _choose(score, risk)


def test_k4_retry_replaces_only_todays_tranche_and_does_not_change_any_prefix():
    torch = pytest.importorskip("torch")
    from bayn_research.models.alpha52_concentration import _choose

    score = torch.zeros((11, 1, 48), dtype=torch.float64)
    score[:, :, :20] = torch.tensor([1.5, -1.5] * 10)
    score[:, :, 20:40] = torch.tensor([0.7, -0.7] * 10)
    risk = risk_for(score)
    original = _choose(score, risk, initial=_choose(score, risk))
    score[10:] *= -1  # The newest and first phase-zero tranches now cancel at c=0.85.
    k1 = _choose(score, risk)
    changed, levels, names = _choose(score, risk, initial=k1)
    assert torch.equal(original[0][:10], changed[:10])
    assert k1[1][10, 0].item() == 0
    assert levels[10, 0].item() == 1 and names[10, 0].item() == 40
    assert changed[10, 0, 20:40].count_nonzero().item() == 20


def test_sparse_projection_preserves_sectors_beta_and_risk_cap_with_unavailable_names():
    torch = pytest.importorskip("torch")
    from bayn_research.models.alpha42_cuda import risk_share
    from bayn_research.models.alpha49_tranches import Risk, constraint_audit
    from bayn_research.models.alpha52_concentration import _choose

    score = torch.zeros((1, 1, 44), dtype=torch.float64)
    score[..., :40] = torch.tensor([1.25, -1.25] * 20)
    score[..., 0] = 8.0  # A projection without alternating concentration repair breaches 10%.
    base = risk_for(score)
    available = base.available.clone()
    available[:, 43] = False
    score[..., 43] = 10.0
    basis = score.new_zeros((1, 3, 44))
    basis[:, 0, :22] = 22**-0.5
    basis[:, 1, 22:43] = 21**-0.5
    basis[:, 2, :43] = torch.cat((torch.arange(22) - 10.5, torch.arange(21) - 10))
    basis[:, 2] /= basis[:, 2].norm(dim=-1, keepdim=True)
    history = score.new_zeros((3, 44))
    history[:, 0] = torch.tensor([0.3, -0.3, 0.0])
    risk = Risk(available, basis, history[None], base.diagonal)
    weights, levels, names = _choose(score, risk)
    assert levels.item() == 0 and names.item() == 40
    assert (weights[..., 40:] == 0).all()
    assert 0 < risk_share(weights, risk.diagonal).item() <= 0.10
    audit = constraint_audit(weights, risk)
    assert audit["max_forecast_vol"] == pytest.approx(0.10)
    assert audit["max_gross"] < 1.0


def test_isolated_worker_bundle_imports_the_new_study_and_its_predecessor(tmp_path):
    pytest.importorskip("torch")
    bundle = tmp_path / "worker.zip"
    with zipfile.ZipFile(bundle, "w") as archive:
        for name in ALPHA52.sources:
            archive.write(PACKAGE / name, f"{SRC}/bayn_research/{name}")
    with zipfile.ZipFile(bundle) as archive:
        archive.extractall(tmp_path)
    code = f"""
import sys
from pathlib import Path
editable = Path({str(PACKAGE.parent)!r}).resolve()
sys.path = [entry for entry in sys.path if Path(entry).resolve() != editable]
sys.path.insert(0, {str(tmp_path / SRC)!r})
from bayn_research.experiments import alpha50_worker, alpha52_worker
from bayn_research.models import alpha52_concentration
for module in (alpha50_worker, alpha52_worker, alpha52_concentration):
    assert Path(module.__file__).is_relative_to({str(tmp_path)!r})
"""
    result = subprocess.run([sys.executable, "-I", "-c", code], capture_output=True, text=True, check=False)
    assert result.returncode == 0, result.stderr
