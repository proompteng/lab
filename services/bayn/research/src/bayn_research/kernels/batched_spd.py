"""Shared explicit batched SPD linear solve primitive for CPU and Turing-safe CUDA.

Provides Gauss-Jordan elimination using pure PyTorch tensor operations for strictly
symmetric positive definite (SPD) batched systems on CUDA (avoiding Turing cuSOLVER
``torch.linalg.solve`` kernel-image failures on float64 batches), while preserving
``torch.linalg.solve`` on CPU.
"""

from __future__ import annotations

try:
    import torch  # type: ignore[import-not-found]
except ImportError:  # pragma: no cover - optional GPU accelerator
    torch = None  # type: ignore[assignment]

_SYMMETRY_RTOL = {"float64": 1e-10, "float32": 1e-4}
_PIVOT_RTOL = {"float64": 1e-12, "float32": 1e-5}

__all__ = ["solve_batched_spd", "solve_batched_spd_elimination"]


def _require_torch():
    if torch is None:
        raise ModuleNotFoundError("PyTorch is required for batched SPD solves")
    return torch


def _prepare_inputs(matrix: torch.Tensor, rhs: torch.Tensor) -> tuple[torch.Tensor, bool, float, float]:
    t = _require_torch()
    if not isinstance(matrix, t.Tensor) or not isinstance(rhs, t.Tensor):
        raise TypeError("matrix and rhs must be torch.Tensor instances")
    if matrix.requires_grad or rhs.requires_grad:
        raise ValueError("batched SPD solve does not support autograd tensors")
    if matrix.dtype not in (t.float32, t.float64):
        raise ValueError(f"batched SPD solve requires float32 or float64 tensors, got {matrix.dtype}")
    if rhs.dtype != matrix.dtype:
        raise ValueError(f"matrix and rhs dtypes must match, got {matrix.dtype} and {rhs.dtype}")
    if rhs.device != matrix.device:
        raise ValueError(f"matrix and rhs devices must match, got {matrix.device} and {rhs.device}")
    if matrix.device.type not in ("cpu", "cuda"):
        raise ValueError(f"batched SPD solve supports only cpu and cuda devices, got {matrix.device.type}")
    if matrix.ndim < 2 or matrix.shape[-2] != matrix.shape[-1] or matrix.shape[-1] == 0:
        raise ValueError(f"matrix must have shape (*batch, n, n) with n > 0, got {tuple(matrix.shape)}")

    batch_shape = matrix.shape[:-2]
    n = matrix.shape[-1]
    if rhs.ndim == matrix.ndim - 1:
        if rhs.shape != (*batch_shape, n):
            raise ValueError(
                f"vector rhs must have shape {(*batch_shape, n)} to match matrix {tuple(matrix.shape)}, "
                f"got {tuple(rhs.shape)}"
            )
        rhs_2d = rhs.unsqueeze(-1)
        squeeze_rhs = True
    elif rhs.ndim == matrix.ndim:
        if rhs.shape[:-1] != (*batch_shape, n) or rhs.shape[-1] == 0:
            raise ValueError(
                f"matrix rhs must have shape (*batch, n, k) with batch={batch_shape}, n={n}, k > 0, "
                f"got {tuple(rhs.shape)}"
            )
        rhs_2d = rhs
        squeeze_rhs = False
    else:
        raise ValueError(
            f"rhs must have ndim {matrix.ndim - 1} (vector) or {matrix.ndim} (matrix) "
            f"to match matrix {tuple(matrix.shape)}, got {tuple(rhs.shape)}"
        )

    dtype_name = "float64" if matrix.dtype == t.float64 else "float32"
    return rhs_2d, squeeze_rhs, _SYMMETRY_RTOL[dtype_name], _PIVOT_RTOL[dtype_name]


def _input_guards(
    matrix: torch.Tensor, rhs: torch.Tensor, sym_rtol: float, pivot_rtol: float
) -> tuple[torch.Tensor, torch.Tensor, torch.Tensor, torch.Tensor, torch.Tensor]:
    t = _require_torch()
    finite_matrix = t.isfinite(matrix).all()
    finite_rhs = t.isfinite(rhs).all()
    scale = matrix.abs().amax(dim=(-2, -1), keepdim=True)
    symmetric = ((matrix - matrix.mT).abs() <= scale * sym_rtol).all()
    diag = matrix.diagonal(dim1=-2, dim2=-1)
    diag_max = diag.amax(dim=-1)
    positive_diag = (diag > 0).all() & (diag_max > 0).all()
    pivot_floor = diag_max * pivot_rtol
    return finite_matrix, finite_rhs, symmetric, positive_diag, pivot_floor


def _eliminate_spd(
    matrix: torch.Tensor, rhs_2d: torch.Tensor, pivot_floor: torch.Tensor
) -> tuple[torch.Tensor, torch.Tensor]:
    t = _require_torch()
    n = matrix.shape[-1]
    system = t.cat((matrix, rhs_2d), dim=-1)
    valid_pivots = t.ones(matrix.shape[:-2], dtype=t.bool, device=matrix.device)
    for k in range(n):
        pivot = system[..., k : k + 1, k : k + 1]
        pivot_val = pivot[..., 0, 0]
        valid_pivots &= t.isfinite(pivot_val) & (pivot_val > pivot_floor)
        row = system[..., k : k + 1, :] / pivot
        column = system[..., :, k : k + 1].clone()
        column[..., k, :] = 0
        system.addcmul_(column, row, value=-1)
        system[..., k : k + 1, :] = row
    return system[..., n:].contiguous(), valid_pivots.all()


def _verify_checks(
    finite_matrix: torch.Tensor,
    finite_rhs: torch.Tensor,
    symmetric: torch.Tensor,
    positive_diag: torch.Tensor,
    valid_pivots: torch.Tensor,
    finite_solution: torch.Tensor,
) -> None:
    t = _require_torch()
    ok_mat, ok_rhs, ok_sym, ok_diag, ok_piv, ok_sol = t.stack(
        (finite_matrix, finite_rhs, symmetric, positive_diag, valid_pivots, finite_solution)
    ).tolist()
    if not ok_mat or not ok_rhs:
        raise ValueError("matrix and rhs must contain only finite values")
    if not ok_sym:
        raise ValueError("matrix must be symmetric")
    if not ok_diag or not ok_piv or not ok_sol:
        raise ValueError("matrix must be strictly symmetric positive definite")


def solve_batched_spd_elimination(matrix: torch.Tensor, rhs: torch.Tensor) -> torch.Tensor:
    """Solve batched strictly SPD systems via pure-tensor Gauss-Jordan elimination.

    Uses only elementwise and slicing tensor operations (no cuSOLVER / ``torch.linalg.solve``),
    so it runs on Turing CUDA devices without device-kernel failures and can be tested directly
    against ``torch.linalg.solve`` on CPU.
    """
    t = _require_torch()
    rhs_2d, squeeze_rhs, sym_rtol, pivot_rtol = _prepare_inputs(matrix, rhs)
    finite_matrix, finite_rhs, symmetric, positive_diag, pivot_floor = _input_guards(matrix, rhs, sym_rtol, pivot_rtol)
    solution, valid_pivots = _eliminate_spd(matrix, rhs_2d, pivot_floor)
    if squeeze_rhs:
        solution = solution.squeeze(-1)
    _verify_checks(finite_matrix, finite_rhs, symmetric, positive_diag, valid_pivots, t.isfinite(solution).all())
    return solution


def solve_batched_spd(matrix: torch.Tensor, rhs: torch.Tensor) -> torch.Tensor:
    """Solve batched strictly SPD linear systems ``matrix @ x = rhs``.

    Preserves ``torch.linalg.solve`` on CPU and uses explicit pure-tensor Gauss-Jordan
    elimination on CUDA. Fails closed on non-SPD, asymmetric, unshrunk rank-deficient,
    non-finite, or autograd inputs with no silent fallback.
    """
    t = _require_torch()
    rhs_2d, squeeze_rhs, sym_rtol, pivot_rtol = _prepare_inputs(matrix, rhs)
    finite_matrix, finite_rhs, symmetric, positive_diag, pivot_floor = _input_guards(matrix, rhs, sym_rtol, pivot_rtol)
    if matrix.is_cuda:
        solution, valid_pivots = _eliminate_spd(matrix, rhs_2d, pivot_floor)
        if squeeze_rhs:
            solution = solution.squeeze(-1)
        _verify_checks(finite_matrix, finite_rhs, symmetric, positive_diag, valid_pivots, t.isfinite(solution).all())
        return solution

    factor, info = t.linalg.cholesky_ex(matrix, check_errors=False)
    pivots = factor.diagonal(dim1=-2, dim2=-1).square()
    valid_pivots = (info == 0).all() & (t.isfinite(pivots) & (pivots > pivot_floor.unsqueeze(-1))).all()
    _verify_checks(finite_matrix, finite_rhs, symmetric, positive_diag, valid_pivots, t.tensor(True))
    solution = t.linalg.solve(matrix, rhs)
    if not bool(t.isfinite(solution).all().item()):
        raise ValueError("batched SPD solve produced non-finite values")
    return solution
