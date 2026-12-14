"""Realized risk of completed sessions, indexed by observation date, not execution date."""

from __future__ import annotations

import math
from typing import NamedTuple

import torch

try:
    import triton
    import triton.language as tl
except ImportError:  # CPU reference does not require Triton.
    triton = None
    tl = None


if triton is not None:

    @triton.jit
    def _realized_kernel(source, output, slots: tl.constexpr, block: tl.constexpr):
        row = tl.program_id(0)
        col = tl.arange(0, block)
        ret = tl.load(source + row * slots + col, col < slots, other=float("nan"))
        lag = tl.load(source + row * slots + col - 1, (col > 0) & (col < slots), other=float("nan"))
        valid = (ret == ret) & (tl.abs(ret) < float("inf"))
        pair = valid & (lag == lag) & (tl.abs(lag) < float("inf"))
        square = ret * ret
        up = tl.sum(tl.where(valid & (ret > 0), square, 0.0), 0)
        down = tl.sum(tl.where(valid & (ret < 0), square, 0.0), 0)
        bipower = tl.sum(tl.where(pair, tl.abs(ret * lag), 0.0), 0)
        tl.store(output + row * 4, up)
        tl.store(output + row * 4 + 1, down)
        tl.store(output + row * 4 + 2, bipower * 1.5707963267948966)
        tl.store(output + row * 4 + 3, tl.sum(valid.to(tl.int32), 0))


def realized_components(returns: torch.Tensor, *, fused: bool) -> torch.Tensor:
    """Return (RV+, RV-, BV, observed slots) per (session, ETF).

    Inputs are float64 log returns with NaN for absent slots. Bipower products
    never span an absent slot or session boundary. This stage is not learned.
    """
    if returns.ndim != 3 or not returns.numel() or returns.dtype != torch.float64:
        raise ValueError("expected float64 (sessions, ETFs, slots)")
    if fused:
        if triton is None or not returns.is_cuda or returns.requires_grad:
            raise ValueError("fused realized components require CUDA/Triton and fixed observations")
        sessions, assets, slots = returns.shape
        output = returns.new_empty((sessions, assets, 4))
        _realized_kernel[(sessions * assets,)](
            returns.contiguous(), output, slots, triton.next_power_of_2(slots), enable_fp_fusion=False
        )
        return output
    valid = returns.isfinite()
    clean = torch.where(valid, returns, 0.0)
    return torch.stack(
        (
            clean.clamp_min(0).square().sum(-1),
            clean.clamp_max(0).square().sum(-1),
            (clean[..., 1:] * clean[..., :-1]).abs().sum(-1) * (math.pi / 2),
            valid.sum(-1),
        ),
        dim=-1,
    )


class RealizedRegime(NamedTuple):
    semivariance_up: torch.Tensor
    semivariance_down: torch.Tensor
    signed_jump: torch.Tensor
    bipower: torch.Tensor
    vol_of_vol: torch.Tensor
    correlation: torch.Tensor
    absorption: torch.Tensor


def realized_regime(
    returns: torch.Tensor, *, window: int = 10, components: int = 3, min_slots: int = 36, fused: bool
) -> RealizedRegime:
    """Trailing realized correlation on common slots, with no pairwise imputation.

    Each Gram matrix uses synchronized returns, making it positive semidefinite.
    Absorption is the fraction of correlation trace explained by the leading
    eigenvalues. Unavailable observations and warm-up windows remain NaN.
    """
    summary = realized_components(returns, fused=fused)
    sessions, assets, slots = returns.shape
    if not (2 <= window <= sessions and 1 <= components < assets and 2 <= min_slots <= slots):
        raise ValueError("invalid realized regime windows or coverage")
    up, down, bv, count = summary.unbind(-1)
    up, down, bv = (x.masked_fill(count < min_slots, torch.nan) for x in (up, down, bv))
    rv_window = (up + down).sqrt().unfold(0, window, 1)
    vol_of_vol = rv_window.std(dim=-1, correction=1)

    common = returns.isfinite().all(dim=1)
    aligned = torch.where(common[:, None, :], returns, 0.0)
    gram = aligned @ aligned.transpose(1, 2)
    trailing = gram.unfold(0, window, 1).sum(-1)
    energy = trailing.diagonal(dim1=-2, dim2=-1)
    supported = (energy > 0).all(-1) & (common.sum(-1).unfold(0, window, 1).sum(-1) >= window * min_slots)
    norm = energy.clamp_min(torch.finfo(returns.dtype).tiny).sqrt()
    correlation = trailing / (norm[:, :, None] * norm[:, None, :])
    # Mask invalid windows before the eigensolver. They are not observations.
    eye = torch.eye(assets, device=returns.device, dtype=returns.dtype)
    eigenvalues = torch.linalg.eigvalsh(torch.where(supported[:, None, None], correlation, eye))
    absorption = (eigenvalues[:, -components:].sum(-1) / assets).masked_fill(~supported, torch.nan)
    correlation = correlation.masked_fill(~supported[:, None, None], torch.nan)

    def pad(x):
        return torch.cat((x.new_full((window - 1, *x.shape[1:]), torch.nan), x))

    return RealizedRegime(up, down, up - down, bv, pad(vol_of_vol), pad(correlation), pad(absorption))
