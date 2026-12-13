"""Parity, guard, caller, and packaging tests for bayn_research.kernels.batched_spd."""

from __future__ import annotations

import os
import subprocess
import sys
from pathlib import Path
from unittest import mock

import numpy as np
import pytest

from bayn_research.kernels import batched_spd as batched_spd_module
from bayn_research.kernels import solve_batched_spd, solve_batched_spd_elimination

PACKAGE_ROOT = Path(__file__).resolve().parents[1] / "src" / "bayn_research"
SRC_ROOT = PACKAGE_ROOT.parent


def _make_spd(
    torch,
    batch_shape: tuple[int, ...],
    n: int,
    *,
    shrink: float = 0.25,
    dtype=None,
    seed: int = 1213,
):
    dtype = torch.float64 if dtype is None else dtype
    rng = np.random.default_rng(seed)
    factors = torch.from_numpy(rng.standard_normal((*batch_shape, n, max(4, n)))).to(dtype=dtype)
    gram = (factors @ factors.mT) / factors.shape[-1]
    eye = torch.eye(n, dtype=dtype)
    return (1.0 - shrink) * gram + shrink * eye


def _run_isolated_python(bundle_root: Path, code: str) -> subprocess.CompletedProcess[str]:
    """Run Python with only bundle_root supplying bayn_research (never the checkout src tree)."""
    checkout_src = str(SRC_ROOT.resolve())
    bundle_str = str(bundle_root.resolve())
    preamble = (
        "import pathlib, sys\n"
        f"_checkout = pathlib.Path({checkout_src!r}).resolve()\n"
        f"_bundle = pathlib.Path({bundle_str!r}).resolve()\n"
        "sys.path[:] = [str(_bundle)] + [\n"
        "    entry for entry in sys.path\n"
        "    if entry and pathlib.Path(entry).resolve() != _checkout\n"
        "]\n"
        "for _mod in [m for m in sys.modules if m == 'bayn_research' or m.startswith('bayn_research.')]:\n"
        "    del sys.modules[_mod]\n"
    )
    env = dict(os.environ)
    existing = [p for p in env.get("PYTHONPATH", "").split(os.pathsep) if p and Path(p).resolve() != SRC_ROOT.resolve()]
    env["PYTHONPATH"] = os.pathsep.join([bundle_str, *existing])
    return subprocess.run(
        [sys.executable, "-c", preamble + code],
        cwd=bundle_root,
        env=env,
        capture_output=True,
        text=True,
        check=False,
    )


def test_reexport_and_no_torch_import_safety(tmp_path):
    assert solve_batched_spd is batched_spd_module.solve_batched_spd
    assert solve_batched_spd_elimination is batched_spd_module.solve_batched_spd_elimination

    # Verify both the direct module and bayn_research.kernels re-export import without torch.
    probe = (
        "import importlib.abc, pathlib, sys\n"
        "class _BlockTorch(importlib.abc.MetaPathFinder):\n"
        "    def find_spec(self, fullname, path, target=None):\n"
        "        if fullname == 'torch' or fullname.startswith('torch.'):\n"
        "            raise ModuleNotFoundError('blocked torch')\n"
        "        return None\n"
        "sys.meta_path.insert(0, _BlockTorch())\n"
        "import bayn_research.kernels as k\n"
        "from bayn_research.kernels.batched_spd import solve_batched_spd, solve_batched_spd_elimination\n"
        "assert k.solve_batched_spd is solve_batched_spd\n"
        "assert k.solve_batched_spd_elimination is solve_batched_spd_elimination\n"
        "for fn in (solve_batched_spd, solve_batched_spd_elimination):\n"
        "    try:\n"
        "        fn(None, None)\n"
        "    except ModuleNotFoundError:\n"
        "        pass\n"
        "    else:\n"
        "        raise AssertionError('expected ModuleNotFoundError without torch')\n"
        "print('NO_TORCH_OK')\n"
    )
    env = dict(os.environ)
    existing = [p for p in env.get("PYTHONPATH", "").split(os.pathsep) if p]
    env["PYTHONPATH"] = os.pathsep.join([str(SRC_ROOT), *existing])
    proc = subprocess.run(
        [sys.executable, "-c", probe],
        cwd=tmp_path,
        env=env,
        capture_output=True,
        text=True,
        check=False,
    )
    assert proc.returncode == 0, proc.stderr
    assert proc.stdout.strip() == "NO_TORCH_OK"


@pytest.mark.parametrize(
    ("batch_shape", "n", "rhs_cols"),
    [
        ((64,), 24, None),
        ((64,), 24, 1),
        ((64,), 24, 5),
        ((64,), 24, 24),
        ((36,), 6, None),
        ((36,), 6, 4),
        ((36,), 6, 6),
        ((12, 24), 4, None),
        ((12, 24), 4, 3),
        ((2, 3, 5), 8, None),
        ((2, 3, 5), 8, 4),
        ((), 6, None),
        ((), 6, 3),
        ((4,), 1, None),
        ((4,), 1, 2),
        ((0,), 6, None),
        ((0,), 6, 2),
    ],
)
def test_batched_spd_float64_shapes_residuals_and_unchanged_inputs(batch_shape, n, rhs_cols):
    torch = pytest.importorskip("torch")

    matrix = _make_spd(torch, batch_shape, n, shrink=0.25, dtype=torch.float64, seed=100 + n)
    rng = np.random.default_rng(200 + n)
    rhs_shape = (*batch_shape, n) if rhs_cols is None else (*batch_shape, n, rhs_cols)
    rhs = torch.from_numpy(rng.standard_normal(rhs_shape)).to(dtype=torch.float64)

    matrix_bytes = matrix.numpy().tobytes()
    rhs_bytes = rhs.numpy().tobytes()

    expected = torch.linalg.solve(matrix, rhs)
    cpu_solved = solve_batched_spd(matrix, rhs)
    elim_solved = solve_batched_spd_elimination(matrix, rhs)

    assert matrix.numpy().tobytes() == matrix_bytes
    assert rhs.numpy().tobytes() == rhs_bytes

    for actual in (cpu_solved, elim_solved):
        assert actual.shape == expected.shape
        assert actual.dtype == torch.float64
        assert actual.device == matrix.device
        assert not actual.requires_grad

    # CPU path preserves torch.linalg.solve verbatim.
    assert torch.equal(cpu_solved, expected)

    # Elimination path matches LAPACK tightly and satisfies small linear residuals.
    torch.testing.assert_close(elim_solved, expected, atol=1e-12, rtol=1e-12)
    if expected.numel() > 0:
        elim_rhs = elim_solved.unsqueeze(-1) if rhs_cols is None else elim_solved
        target_rhs = rhs.unsqueeze(-1) if rhs_cols is None else rhs
        residual = (matrix @ elim_rhs - target_rhs).abs().max().item()
        assert residual < 1e-12


def test_batched_spd_float32_and_noncontiguous_views():
    torch = pytest.importorskip("torch")

    matrix = _make_spd(torch, (8, 4), 6, shrink=0.25, dtype=torch.float32, seed=31)
    rng = np.random.default_rng(32)
    rhs = torch.from_numpy(rng.standard_normal((8, 4, 6, 3))).to(dtype=torch.float32)

    # Exercise non-contiguous and expanded (zero-stride) inputs without mutating originals.
    noncontig_matrix = matrix.transpose(0, 1)
    noncontig_rhs = rhs.transpose(0, 1)
    expanded_matrix = matrix[:1].expand_as(matrix)
    matrix_copy = matrix.clone()
    rhs_copy = rhs.clone()

    for a, b in ((noncontig_matrix, noncontig_rhs), (expanded_matrix, rhs)):
        expected = torch.linalg.solve(a, b)
        cpu_out = solve_batched_spd(a, b)
        elim_out = solve_batched_spd_elimination(a, b)
        assert cpu_out.dtype == elim_out.dtype == torch.float32
        assert cpu_out.device == elim_out.device == a.device
        assert torch.equal(cpu_out, expected)
        torch.testing.assert_close(elim_out, expected, atol=1e-5, rtol=1e-5)

    assert torch.equal(matrix, matrix_copy)
    assert torch.equal(rhs, rhs_copy)


def test_cpu_dispatch_preserves_torch_linalg_solve():
    torch = pytest.importorskip("torch")

    matrix = _make_spd(torch, (4,), 6, dtype=torch.float64, seed=41)
    rhs = torch.ones((4, 6), dtype=torch.float64)
    sentinel = torch.full_like(rhs, 7.0)
    with mock.patch.object(torch.linalg, "solve", return_value=sentinel) as mocked_solve:
        out = solve_batched_spd(matrix, rhs)
    mocked_solve.assert_called_once()
    assert out is sentinel


def test_elimination_never_calls_torch_linalg_solve():
    torch = pytest.importorskip("torch")

    matrix = _make_spd(torch, (4,), 6, dtype=torch.float64, seed=42)
    rhs = torch.ones((4, 6), dtype=torch.float64)
    with mock.patch.object(torch.linalg, "solve", side_effect=AssertionError("linalg.solve must not run")):
        out = solve_batched_spd_elimination(matrix, rhs)
    assert out.shape == rhs.shape
    assert torch.isfinite(out).all()


@pytest.mark.parametrize("solver", [solve_batched_spd, solve_batched_spd_elimination])
def test_rejects_indefinite_unshrunk_asymmetric_autograd_and_bad_inputs(solver):
    torch = pytest.importorskip("torch")

    valid_a = _make_spd(torch, (3,), 4, dtype=torch.float64, seed=55)
    valid_b = torch.ones((3, 4), dtype=torch.float64)

    # Indefinite symmetric matrices (positive/negative eigenvalues, zero diagonal, negative definite).
    indefinite = torch.tensor([[1.0, 2.0], [2.0, 1.0]], dtype=torch.float64)
    zero_diag = torch.tensor([[0.0, 1.0], [1.0, 0.0]], dtype=torch.float64)
    neg_def = -torch.eye(3, dtype=torch.float64)
    with pytest.raises(ValueError, match="positive definite"):
        solver(indefinite, torch.ones(2, dtype=torch.float64))
    with pytest.raises(ValueError, match="positive definite"):
        solver(zero_diag, torch.ones(2, dtype=torch.float64))
    with pytest.raises(ValueError, match="positive definite"):
        solver(neg_def, torch.ones(3, dtype=torch.float64))

    # Unshrunk / rank-deficient PSD matrices (exact singular and random rank-deficient Gram).
    singular = torch.ones((2, 2), dtype=torch.float64)
    zeros = torch.zeros((2, 2), dtype=torch.float64)
    rng = np.random.default_rng(56)
    low_rank = torch.from_numpy(rng.standard_normal((16, 12, 4)))
    unshrunk_gram = low_rank @ low_rank.mT
    with pytest.raises(ValueError, match="positive definite"):
        solver(singular, torch.ones(2, dtype=torch.float64))
    with pytest.raises(ValueError, match="positive definite"):
        solver(zeros, torch.ones(2, dtype=torch.float64))
    with pytest.raises(ValueError, match="positive definite"):
        solver(unshrunk_gram, torch.ones((16, 12), dtype=torch.float64))

    # Asymmetric matrices at both unit and tiny scale.
    asym = torch.tensor([[2.0, 1.0], [0.0, 2.0]], dtype=torch.float64)
    with pytest.raises(ValueError, match="symmetric"):
        solver(asym, torch.ones(2, dtype=torch.float64))
    with pytest.raises(ValueError, match="symmetric"):
        solver(asym * 1e-20, torch.ones(2, dtype=torch.float64))

    # Autograd tensors must fail closed.
    with pytest.raises(ValueError, match="autograd"):
        solver(valid_a.clone().requires_grad_(True), valid_b)
    with pytest.raises(ValueError, match="autograd"):
        solver(valid_a, valid_b.clone().requires_grad_(True))

    # Non-finite values.
    nan_a = valid_a.clone()
    nan_a[1, 0, 0] = float("nan")
    inf_b = valid_b.clone()
    inf_b[0, 1] = float("inf")
    with pytest.raises(ValueError, match="finite"):
        solver(nan_a, valid_b)
    with pytest.raises(ValueError, match="finite"):
        solver(valid_a, inf_b)

    # Unsupported dtypes, mismatched dtype/device, and invalid shapes.
    with pytest.raises(TypeError, match=r"torch\.Tensor"):
        solver(valid_a.numpy(), valid_b)
    with pytest.raises(ValueError, match="float32 or float64"):
        solver(valid_a.to(torch.float16), valid_b.to(torch.float16))
    with pytest.raises(ValueError, match="float32 or float64"):
        solver(valid_a.to(torch.int64), valid_b.to(torch.int64))
    with pytest.raises(ValueError, match="dtypes must match"):
        solver(valid_a, valid_b.to(torch.float32))
    with pytest.raises(ValueError, match="devices must match"):
        solver(valid_a, torch.empty_like(valid_b, device="meta"))
    with pytest.raises(ValueError, match="only cpu and cuda"):
        solver(torch.empty_like(valid_a, device="meta"), torch.empty_like(valid_b, device="meta"))
    with pytest.raises(ValueError, match="shape"):
        solver(torch.ones((3, 4, 5), dtype=torch.float64), valid_b)
    with pytest.raises(ValueError, match="shape"):
        solver(torch.empty((3, 0, 0), dtype=torch.float64), torch.empty((3, 0), dtype=torch.float64))
    with pytest.raises(ValueError, match="shape"):
        solver(valid_a, torch.ones((2, 4), dtype=torch.float64))
    with pytest.raises(ValueError, match="shape"):
        solver(valid_a, torch.empty((3, 4, 0), dtype=torch.float64))
    with pytest.raises(ValueError, match="ndim"):
        solver(valid_a, torch.ones((3, 4, 2, 1), dtype=torch.float64))


def test_alpha62_calibrator_uses_shared_batched_spd_on_multi_leading_batch():
    torch = pytest.importorskip("torch")
    from bayn_research.studies.alpha62.alpha62_fit import Calibrator
    from bayn_research.studies.alpha62.alpha62_microstructure import geometry
    from bayn_research.studies.alpha62.alpha62_protocol import ARMS, LABEL, PURGE, SEEDS
    from bayn_research.validation.portfolio import OpeningReplay

    rng = np.random.default_rng(62)
    sessions, stocks = 260, 12
    dates = np.busday_offset("2020-01-02", np.arange(sessions))
    close = 30.0 * np.exp(rng.normal(0.0, 0.012, (sessions, stocks)).cumsum(axis=0))
    bars = np.stack(
        (
            close * rng.uniform(0.995, 1.005, close.shape),
            close * 1.015,
            close * 0.985,
            close,
            rng.uniform(1e5, 2e5, close.shape),
            close * rng.uniform(0.998, 1.002, close.shape),
        ),
        axis=-1,
    )
    spy = 100.0 * np.exp(rng.normal(0.0, 0.01, sessions).cumsum())
    macro = rng.normal(0.0, 0.008, sessions)
    geo = geometry(torch.as_tensor(bars), torch.as_tensor(spy), torch.as_tensor(macro))
    replay = OpeningReplay(dates, bars)
    seeds_total = len(ARMS) * len(SEEDS)
    raw = torch.from_numpy(rng.normal(0.0, 1.0, (seeds_total, sessions, stocks)))

    calibrator = Calibrator(raw, geo, replay)
    fit = np.ones(sessions, dtype=bool)
    checkpoints = (180, 210, 240)
    assert checkpoints[0] - PURGE > LABEL

    cpu_coef = calibrator.coefficients(fit, checkpoints)
    assert cpu_coef.shape == (len(checkpoints), seeds_total, 4)
    assert cpu_coef.dtype == torch.float64

    with mock.patch(
        "bayn_research.studies.alpha62.alpha62_fit.solve_batched_spd",
        wraps=solve_batched_spd_elimination,
    ) as elim_spy:
        elim_coef = calibrator.coefficients(fit, checkpoints)
    elim_spy.assert_called_once()
    torch.testing.assert_close(elim_coef, cpu_coef, atol=1e-12, rtol=1e-12)


def test_alpha62_packaging_manifest_isolation():
    from bayn_research.experiments import run_alpha44
    from bayn_research.studies.alpha62 import alpha62_colab, alpha62_formal

    assert "kernels/batched_spd.py" in alpha62_colab.STUDY.sources
    assert "kernels/batched_spd.py" in alpha62_colab.ACTIVATION_PROFILE.sources
    # Shared legacy manifests must remain isolated from the alpha62-specific addition.
    assert "kernels/batched_spd.py" not in run_alpha44.SOURCES
    assert "kernels/batched_spd.py" not in alpha62_formal.ARCHIVED_GRAPH_SOURCES


def test_alpha62_packaging_isolated_import(tmp_path):
    pytest.importorskip("torch")
    from bayn_research.studies.alpha62 import alpha62_colab

    alpha62_root = tmp_path / "alpha62_bundle"
    for rel in alpha62_colab.STUDY.sources:
        dest = alpha62_root / "bayn_research" / rel
        dest.parent.mkdir(parents=True, exist_ok=True)
        dest.write_bytes((PACKAGE_ROOT / rel).read_bytes())

    alpha62_probe = (
        "import pathlib\n"
        "from bayn_research.kernels import batched_spd\n"
        "from bayn_research.studies.alpha62 import alpha62_fit, alpha62_worker\n"
        "for mod in (batched_spd, alpha62_fit, alpha62_worker):\n"
        "    assert pathlib.Path(mod.__file__).resolve().is_relative_to(_bundle), mod.__file__\n"
        "assert alpha62_fit.solve_batched_spd is batched_spd.solve_batched_spd\n"
        "print('ALPHA62_BUNDLE_OK')\n"
    )
    proc62 = _run_isolated_python(alpha62_root, alpha62_probe)
    assert proc62.returncode == 0, proc62.stderr
    assert proc62.stdout.strip() == "ALPHA62_BUNDLE_OK"


def test_alpha28_packaging_manifest_and_isolated_import(tmp_path):
    pytest.importorskip("torch")
    from bayn_research.experiments import run_alpha28

    assert "kernels/batched_spd.py" in run_alpha28.CODE
    alpha28_root = tmp_path / "alpha28_bundle"
    for rel in run_alpha28.CODE:
        dest = alpha28_root / "bayn_research" / rel
        dest.parent.mkdir(parents=True, exist_ok=True)
        dest.write_bytes((PACKAGE_ROOT / rel).read_bytes())

    alpha28_probe = (
        "import pathlib, torch\n"
        "from bayn_research.kernels import batched_spd\n"
        "from bayn_research.models import alpha28_xbrl_payout_gpu as alpha28\n"
        "for mod in (batched_spd, alpha28):\n"
        "    assert pathlib.Path(mod.__file__).resolve().is_relative_to(_bundle), mod.__file__\n"
        "assert not hasattr(alpha28, 'solve_shrunk_covariance')\n"
        "r = torch.randn((64, 6), dtype=torch.float64, generator=torch.Generator().manual_seed(28))\n"
        "out = alpha28.lead_lag(r)\n"
        "assert out.shape == (64, 6) and torch.isfinite(out[59:]).all()\n"
        "print('ALPHA28_BUNDLE_OK')\n"
    )
    proc28 = _run_isolated_python(alpha28_root, alpha28_probe)
    assert proc28.returncode == 0, proc28.stderr
    assert proc28.stdout.strip() == "ALPHA28_BUNDLE_OK"


def test_cuda_batched_spd_matches_cpu_without_calling_linalg_solve():
    torch = pytest.importorskip("torch")
    if not torch.cuda.is_available():
        pytest.skip("requires a CUDA device")

    for batch_shape, n, rhs_cols in (
        ((64,), 24, 24),
        ((64,), 24, None),
        ((36,), 6, 4),
        ((12, 24), 4, None),
    ):
        matrix = _make_spd(torch, batch_shape, n, shrink=0.25, dtype=torch.float64, seed=700 + n)
        rng = np.random.default_rng(800 + n)
        rhs_shape = (*batch_shape, n) if rhs_cols is None else (*batch_shape, n, rhs_cols)
        rhs = torch.from_numpy(rng.standard_normal(rhs_shape)).to(dtype=torch.float64)
        expected = torch.linalg.solve(matrix, rhs)
        with mock.patch.object(
            torch.linalg, "solve", side_effect=AssertionError("CUDA path must not call linalg.solve")
        ):
            actual = solve_batched_spd(matrix.cuda(), rhs.cuda())
        assert actual.is_cuda and actual.dtype == torch.float64
        torch.testing.assert_close(actual.cpu(), expected, atol=1e-12, rtol=1e-12)
