"""Shared explicit batched SPD linear solve primitive for CPU and Turing-safe CUDA."""

from __future__ import annotations

try:
    import torch  # type: ignore[import-not-found]
except ImportError:  # pragma: no cover - optional GPU accelerator
    torch = None  # type: ignore[assignment]

__all__ = ["solve_batched_spd"]

_SYMMETRY_RTOL = {"float64": 1e-8, "float32": 1e-4}
_PIVOT_RTOL = {"float64": 1e-12, "float32": 1e-5}


def _validate_request(matrix: torch.Tensor, rhs: torch.Tensor) -> tuple[bool, float, float]:
    if torch is None:
        raise ModuleNotFoundError("PyTorch is required for solve_batched_spd")
    if not isinstance(matrix, torch.Tensor) or not isinstance(rhs, torch.Tensor):
        raise TypeError("matrix and rhs must be torch.Tensor instances")
    if matrix.requires_grad or rhs.requires_grad:
        raise ValueError("solve_batched_spd does not support autograd tensors")
    if matrix.dtype not in (torch.float32, torch.float64):
        raise ValueError(f"solve_batched_spd requires float32 or float64, got {matrix.dtype}")
    if rhs.dtype != matrix.dtype or rhs.device != matrix.device:
        raise ValueError("matrix and rhs must share dtype and device")
    if matrix.device.type not in ("cpu", "cuda"):
        raise ValueError(f"solve_batched_spd supports cpu and cuda devices, got {matrix.device.type}")
    if matrix.ndim < 2 or matrix.shape[-2] != matrix.shape[-1] or matrix.shape[-1] == 0:
        raise ValueError(f"matrix must have shape (*batch, n, n) with n > 0, got {tuple(matrix.shape)}")

    batch, n = matrix.shape[:-2], matrix.shape[-1]
    if rhs.ndim == matrix.ndim - 1 and rhs.shape == (*batch, n):
        squeeze_rhs = True
    elif rhs.ndim == matrix.ndim and rhs.shape[:-1] == (*batch, n) and rhs.shape[-1] > 0:
        squeeze_rhs = False
    else:
        raise ValueError(f"rhs shape {tuple(rhs.shape)} does not match matrix shape {tuple(matrix.shape)}")

    key = "float64" if matrix.dtype == torch.float64 else "float32"
    return squeeze_rhs, _SYMMETRY_RTOL[key], _PIVOT_RTOL[key]


def _solve_batched_spd_elimination(matrix: torch.Tensor, rhs: torch.Tensor) -> torch.Tensor:
    """Pure-tensor Gauss-Jordan elimination for strictly SPD systems (no cuSOLVER calls)."""
    squeeze_rhs, sym_rtol, pivot_rtol = _validate_request(matrix, rhs)
    rhs_2d = rhs.unsqueeze(-1) if squeeze_rhs else rhs
    n = matrix.shape[-1]
    diag = matrix.diagonal(dim1=-2, dim2=-1)
    scale = matrix.abs().amax(dim=(-2, -1), keepdim=True)
    pivot_floor = diag.amax(dim=-1) * pivot_rtol

    system = torch.cat((matrix, rhs_2d), dim=-1)
    valid_pivots = (diag > 0).all(dim=-1)
    for k in range(n):
        pivot = system[..., k : k + 1, k : k + 1]
        pivot_val = pivot[..., 0, 0]
        valid_pivots &= torch.isfinite(pivot_val) & (pivot_val > pivot_floor)
        row = system[..., k : k + 1, :] / pivot
        column = system[..., :, k : k + 1].clone()
        column[..., k, :] = 0
        system.addcmul_(column, row, value=-1)
        system[..., k : k + 1, :] = row

    solution = system[..., n:].squeeze(-1) if squeeze_rhs else system[..., n:]
    solution = solution.contiguous()
    ok_inputs_finite, ok_sym, ok_spd = torch.stack(
        (
            torch.isfinite(matrix).all() & torch.isfinite(rhs).all(),
            ((matrix - matrix.mT).abs() <= scale * sym_rtol).all(),
            valid_pivots.all() & torch.isfinite(solution).all(),
        )
    ).tolist()
    if not ok_inputs_finite:
        raise ValueError("matrix and rhs must be finite")
    if not ok_sym:
        raise ValueError("matrix must be symmetric")
    if not ok_spd:
        raise ValueError("matrix must be strictly symmetric positive definite")
    return solution


def solve_batched_spd(matrix: torch.Tensor, rhs: torch.Tensor) -> torch.Tensor:
    """Solve batched strictly SPD systems ``matrix @ x = rhs``.

    Preserves ``torch.linalg.solve`` on CPU and uses pure-tensor Gauss-Jordan elimination on
    CUDA (avoiding Turing cuSOLVER kernel-image failures on float64 batches). Fails closed
    without silent fallback.
    """
    _validate_request(matrix, rhs)
    if matrix.is_cuda:
        return _solve_batched_spd_elimination(matrix, rhs)
    return torch.linalg.solve(matrix, rhs)
