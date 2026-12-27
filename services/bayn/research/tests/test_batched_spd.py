"""Parity, guard, caller, and packaging tests for bayn_research.kernels.batched_spd."""

from __future__ import annotations

import os
import subprocess
import sys
from contextlib import ExitStack
from pathlib import Path
from unittest import mock

import numpy as np
import pytest

from bayn_research.kernels import batched_spd
from bayn_research.kernels.batched_spd import _solve_batched_spd_elimination, solve_batched_spd

PACKAGE_ROOT = Path(__file__).resolve().parents[1] / "src" / "bayn_research"
SRC_ROOT = PACKAGE_ROOT.parent


def _make_spd(torch, batch: tuple[int, ...], n: int, *, shrink: float = 0.25, dtype=None, seed: int = 1213):
    dtype = torch.float64 if dtype is None else dtype
    rng = np.random.default_rng(seed)
    factors = torch.from_numpy(rng.standard_normal((*batch, n, max(4, n)))).to(dtype=dtype)
    return (1.0 - shrink) * (factors @ factors.mT) / factors.shape[-1] + shrink * torch.eye(n, dtype=dtype)


def _block_linalg_solvers(torch) -> ExitStack:
    stack = ExitStack()
    err = AssertionError("elimination path must not invoke torch.linalg or cuSOLVER routines")
    for name in ("solve", "cholesky", "cholesky_ex", "lu_factor", "inv"):
        stack.enter_context(mock.patch.object(torch.linalg, name, side_effect=err))
    stack.enter_context(mock.patch.object(torch, "cholesky_solve", side_effect=err))
    return stack


def _run_isolated_python(bundle_root: Path, code: str) -> subprocess.CompletedProcess[str]:
    checkout_src, bundle_str = str(SRC_ROOT.resolve()), str(bundle_root.resolve())
    preamble = (
        "import pathlib, sys\n"
        f"_checkout = pathlib.Path({checkout_src!r}).resolve()\n"
        f"_bundle = pathlib.Path({bundle_str!r}).resolve()\n"
        "sys.path[:] = [str(_bundle)] + [p for p in sys.path if p and pathlib.Path(p).resolve() != _checkout]\n"
        "for _m in [m for m in sys.modules if m == 'bayn_research' or m.startswith('bayn_research.')]:\n"
        "    del sys.modules[_m]\n"
    )
    env = dict(os.environ)
    keep = [p for p in env.get("PYTHONPATH", "").split(os.pathsep) if p and Path(p).resolve() != SRC_ROOT.resolve()]
    env["PYTHONPATH"] = os.pathsep.join([bundle_str, *keep])
    return subprocess.run(
        [sys.executable, "-c", preamble + code], cwd=bundle_root, env=env, capture_output=True, text=True, check=False
    )


def test_public_api_and_no_torch_import_safety(tmp_path):
    assert batched_spd.__all__ == ["solve_batched_spd"]
    probe = (
        "import importlib.abc, sys\n"
        "class _BlockTorch(importlib.abc.MetaPathFinder):\n"
        "    def find_spec(self, fullname, path, target=None):\n"
        "        if fullname == 'torch' or fullname.startswith('torch.'):\n"
        "            raise ModuleNotFoundError('blocked torch')\n"
        "        return None\n"
        "sys.meta_path.insert(0, _BlockTorch())\n"
        "import bayn_research.kernels\n"
        "from bayn_research.kernels.batched_spd import solve_batched_spd\n"
        "try:\n"
        "    solve_batched_spd(None, None)\n"
        "except ModuleNotFoundError:\n"
        "    print('NO_TORCH_OK')\n"
        "else:\n"
        "    raise AssertionError('expected ModuleNotFoundError')\n"
    )
    env = dict(os.environ)
    env["PYTHONPATH"] = os.pathsep.join([str(SRC_ROOT), *(p for p in env.get("PYTHONPATH", "").split(os.pathsep) if p)])
    proc = subprocess.run([sys.executable, "-c", probe], cwd=tmp_path, env=env, capture_output=True, text=True)
    assert proc.returncode == 0, proc.stderr
    assert proc.stdout.strip() == "NO_TORCH_OK"


def test_alpha62_packaging_manifest_isolation():
    from bayn_research.experiments import run_alpha44
    from bayn_research.studies.alpha62 import alpha62_colab, alpha62_formal

    assert "kernels/batched_spd.py" in alpha62_colab.STUDY.sources
    assert "kernels/batched_spd.py" in alpha62_colab.ACTIVATION_PROFILE.sources
    assert "kernels/batched_spd.py" not in run_alpha44.SOURCES
    assert "kernels/batched_spd.py" not in alpha62_formal.ARCHIVED_GRAPH_SOURCES


@pytest.mark.parametrize(
    ("batch", "n", "rhs_cols"),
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
        ((4,), 1, 2),
        ((0,), 6, 2),
    ],
)
def test_float64_shapes_parity_residuals_and_unchanged_inputs(batch, n, rhs_cols):
    torch = pytest.importorskip("torch")
    matrix = _make_spd(torch, batch, n, seed=100 + n)
    rng = np.random.default_rng(200 + n)
    rhs_shape = (*batch, n) if rhs_cols is None else (*batch, n, rhs_cols)
    rhs = torch.from_numpy(rng.standard_normal(rhs_shape)).to(dtype=torch.float64)
    mat_bytes, rhs_bytes = matrix.numpy().tobytes(), rhs.numpy().tobytes()

    expected = torch.linalg.solve(matrix, rhs)
    cpu_out = solve_batched_spd(matrix, rhs)
    with _block_linalg_solvers(torch):
        elim_out = _solve_batched_spd_elimination(matrix, rhs)

    assert matrix.numpy().tobytes() == mat_bytes and rhs.numpy().tobytes() == rhs_bytes
    assert torch.equal(cpu_out, expected)
    for out in (cpu_out, elim_out):
        assert out.shape == expected.shape and out.dtype == torch.float64 and out.device == matrix.device
    torch.testing.assert_close(elim_out, expected, atol=1e-12, rtol=1e-12)
    if expected.numel() > 0:
        lhs_out = elim_out.unsqueeze(-1) if rhs_cols is None else elim_out
        rhs_2d = rhs.unsqueeze(-1) if rhs_cols is None else rhs
        assert (matrix @ lhs_out - rhs_2d).abs().max().item() < 1e-12


def test_float32_views_normal_numerical_asymmetry_and_cpu_dispatch():
    torch = pytest.importorskip("torch")
    matrix = _make_spd(torch, (8, 4), 6, dtype=torch.float32, seed=31)
    rhs = torch.from_numpy(np.random.default_rng(32).standard_normal((8, 4, 6, 3))).to(torch.float32)

    # Non-contiguous and zero-stride expanded inputs must not mutate originals.
    orig_m, orig_r = matrix.clone(), rhs.clone()
    for a, b in ((matrix.transpose(0, 1), rhs.transpose(0, 1)), (matrix[:1].expand_as(matrix), rhs)):
        expected = torch.linalg.solve(a, b)
        assert torch.equal(solve_batched_spd(a, b), expected)
        torch.testing.assert_close(_solve_batched_spd_elimination(a, b), expected, atol=1e-5, rtol=1e-5)
    assert torch.equal(matrix, orig_m) and torch.equal(rhs, orig_r)

    # Realistic Gram-product floating-point asymmetry must not trigger false symmetry failures.
    for dtype, eps_noise, tol in ((torch.float64, 1e-13, 1e-11), (torch.float32, 1e-6, 1e-4)):
        spd = _make_spd(torch, (4,), 6, dtype=dtype, seed=33)
        noise = torch.zeros_like(spd)
        noise[..., 0, 1] = eps_noise * spd.abs().amax(dim=(-2, -1))
        perturbed = spd + noise
        vec = torch.ones((4, 6), dtype=dtype)
        torch.testing.assert_close(
            _solve_batched_spd_elimination(perturbed, vec), torch.linalg.solve(perturbed, vec), atol=tol, rtol=tol
        )

    # CPU path invokes torch.linalg.solve directly with no duplicate cholesky pass.
    spd64 = _make_spd(torch, (4,), 6, dtype=torch.float64, seed=41)
    vec64 = torch.ones((4, 6), dtype=torch.float64)
    sentinel = torch.full_like(vec64, 7.0)
    with (
        mock.patch.object(torch.linalg, "cholesky_ex", side_effect=AssertionError("no CPU cholesky pass")),
        mock.patch.object(torch.linalg, "solve", return_value=sentinel) as mocked_solve,
    ):
        assert solve_batched_spd(spd64, vec64) is sentinel
    mocked_solve.assert_called_once()


@pytest.mark.parametrize(
    ("case", "exc_type", "pattern", "both_paths"),
    [
        ("indefinite", ValueError, "positive definite", False),
        ("zero_diag", ValueError, "positive definite", False),
        ("neg_def", ValueError, "positive definite", False),
        ("singular", ValueError, "positive definite", False),
        ("unshrunk_gram", ValueError, "positive definite", False),
        ("asymmetric", ValueError, "symmetric", False),
        ("tiny_asymmetric", ValueError, "symmetric", False),
        ("nan_matrix", ValueError, "finite", False),
        ("inf_rhs", ValueError, "finite", False),
        ("autograd_matrix", ValueError, "autograd", True),
        ("autograd_rhs", ValueError, "autograd", True),
        ("non_tensor", TypeError, r"torch\.Tensor", True),
        ("fp16", ValueError, "float32 or float64", True),
        ("dtype_mismatch", ValueError, "dtype and device", True),
        ("device_mismatch", ValueError, "dtype and device", True),
        ("unsupported_device", ValueError, "cpu and cuda", True),
        ("non_square", ValueError, "shape", True),
        ("bad_rhs_shape", ValueError, "rhs shape", True),
    ],
)
def test_rejects_substantive_invalid_inputs(case, exc_type, pattern, both_paths):
    torch = pytest.importorskip("torch")
    a = _make_spd(torch, (3,), 4, dtype=torch.float64, seed=55)
    b = torch.ones((3, 4), dtype=torch.float64)
    low_rank = torch.from_numpy(np.random.default_rng(56).standard_normal((8, 12, 4)))
    asym = torch.tensor([[2.0, 1.0], [0.0, 2.0]], dtype=torch.float64)
    nan_a, inf_b = a.clone(), b.clone()
    nan_a[0, 0, 0], inf_b[0, 0] = float("nan"), float("inf")

    cases = {
        "indefinite": (torch.tensor([[1.0, 2.0], [2.0, 1.0]], dtype=torch.float64), torch.ones(2, dtype=torch.float64)),
        "zero_diag": (torch.tensor([[0.0, 1.0], [1.0, 0.0]], dtype=torch.float64), torch.ones(2, dtype=torch.float64)),
        "neg_def": (-torch.eye(3, dtype=torch.float64), torch.ones(3, dtype=torch.float64)),
        "singular": (torch.ones((2, 2), dtype=torch.float64), torch.ones(2, dtype=torch.float64)),
        "unshrunk_gram": (low_rank @ low_rank.mT, torch.ones((8, 12), dtype=torch.float64)),
        "asymmetric": (asym, torch.ones(2, dtype=torch.float64)),
        "tiny_asymmetric": (asym * 1e-20, torch.ones(2, dtype=torch.float64)),
        "nan_matrix": (nan_a, b),
        "inf_rhs": (a, inf_b),
        "autograd_matrix": (a.clone().requires_grad_(True), b),
        "autograd_rhs": (a, b.clone().requires_grad_(True)),
        "non_tensor": (a.numpy(), b),
        "fp16": (a.to(torch.float16), b.to(torch.float16)),
        "dtype_mismatch": (a, b.to(torch.float32)),
        "device_mismatch": (a, torch.empty_like(b, device="meta")),
        "unsupported_device": (torch.empty_like(a, device="meta"), torch.empty_like(b, device="meta")),
        "non_square": (torch.ones((3, 4, 5), dtype=torch.float64), b),
        "bad_rhs_shape": (a, torch.ones((2, 4), dtype=torch.float64)),
    }
    mat, rhs = cases[case]
    solvers = (solve_batched_spd, _solve_batched_spd_elimination) if both_paths else (_solve_batched_spd_elimination,)
    for solver in solvers:
        with pytest.raises(exc_type, match=pattern):
            solver(mat, rhs)


def test_alpha62_calibrator_uses_shared_batched_spd():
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
        (close * 0.999, close * 1.015, close * 0.985, close, np.full_like(close, 1e5), close * 1.001), axis=-1
    )
    geo = geometry(
        torch.as_tensor(bars),
        torch.as_tensor(100.0 * np.exp(rng.normal(0.0, 0.01, sessions).cumsum())),
        torch.as_tensor(rng.normal(0.0, 0.008, sessions)),
    )
    seeds_total = len(ARMS) * len(SEEDS)
    calibrator = Calibrator(
        torch.from_numpy(rng.normal(0.0, 1.0, (seeds_total, sessions, stocks))), geo, OpeningReplay(dates, bars)
    )
    checkpoints = (180, 210, 240)
    assert checkpoints[0] - PURGE > LABEL

    cpu_coef = calibrator.coefficients(np.ones(sessions, dtype=bool), checkpoints)
    assert cpu_coef.shape == (len(checkpoints), seeds_total, 4) and cpu_coef.dtype == torch.float64
    with (
        _block_linalg_solvers(torch),
        mock.patch(
            "bayn_research.studies.alpha62.alpha62_fit.solve_batched_spd", wraps=_solve_batched_spd_elimination
        ) as spy,
    ):
        elim_coef = calibrator.coefficients(np.ones(sessions, dtype=bool), checkpoints)
    spy.assert_called_once()
    torch.testing.assert_close(elim_coef, cpu_coef, atol=1e-12, rtol=1e-12)


@pytest.mark.parametrize("target", ["alpha28", "alpha62"])
def test_isolated_colab_packaging_imports(tmp_path, target):
    pytest.importorskip("torch")
    if target == "alpha28":
        from bayn_research.experiments import run_alpha28

        assert "kernels/batched_spd.py" in run_alpha28.CODE
        sources = run_alpha28.CODE
        probe = (
            "import pathlib, torch\n"
            "from bayn_research.kernels import batched_spd\n"
            "from bayn_research.models import alpha28_xbrl_payout_gpu as alpha28\n"
            "for m in (batched_spd, alpha28):\n"
            "    assert pathlib.Path(m.__file__).resolve().is_relative_to(_bundle), m.__file__\n"
            "assert not hasattr(alpha28, 'solve_shrunk_covariance')\n"
            "r = torch.randn((64, 6), dtype=torch.float64, generator=torch.Generator().manual_seed(28))\n"
            "out = alpha28.lead_lag(r)\n"
            "assert out.shape == (64, 6) and torch.isfinite(out[59:]).all()\n"
            "print('OK')\n"
        )
    else:
        from bayn_research.studies.alpha62 import alpha62_colab

        sources = alpha62_colab.STUDY.sources
        probe = (
            "import pathlib\n"
            "from bayn_research.kernels import batched_spd\n"
            "from bayn_research.studies.alpha62 import alpha62_fit, alpha62_worker\n"
            "for m in (batched_spd, alpha62_fit, alpha62_worker):\n"
            "    assert pathlib.Path(m.__file__).resolve().is_relative_to(_bundle), m.__file__\n"
            "assert alpha62_fit.solve_batched_spd is batched_spd.solve_batched_spd\n"
            "print('OK')\n"
        )

    bundle = tmp_path / target
    for rel in sources:
        dest = bundle / "bayn_research" / rel
        dest.parent.mkdir(parents=True, exist_ok=True)
        dest.write_bytes((PACKAGE_ROOT / rel).read_bytes())

    proc = _run_isolated_python(bundle, probe)
    assert proc.returncode == 0, proc.stderr
    assert proc.stdout.strip() == "OK"


def test_cuda_batched_spd_matches_cpu_without_linalg_solve():
    torch = pytest.importorskip("torch")
    if not torch.cuda.is_available():
        pytest.skip("requires a CUDA device")

    for batch, n, rhs_cols in (((64,), 24, 24), ((64,), 24, None), ((36,), 6, 4), ((12, 24), 4, None)):
        matrix = _make_spd(torch, batch, n, dtype=torch.float64, seed=700 + n)
        rhs_shape = (*batch, n) if rhs_cols is None else (*batch, n, rhs_cols)
        rhs = torch.from_numpy(np.random.default_rng(800 + n).standard_normal(rhs_shape)).to(torch.float64)
        expected = torch.linalg.solve(matrix, rhs)
        with _block_linalg_solvers(torch):
            actual = solve_batched_spd(matrix.cuda(), rhs.cuda())
        assert actual.is_cuda and actual.dtype == torch.float64
        torch.testing.assert_close(actual.cpu(), expected, atol=1e-12, rtol=1e-12)
