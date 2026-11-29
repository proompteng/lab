"""Session-major float64 variation and causal regression kernels for CPU and CUDA."""

from __future__ import annotations

import math
from typing import NamedTuple

import torch


class Variation(NamedTuple):
    rv: torch.Tensor
    bpv: torch.Tensor
    signed_semivariance: torch.Tensor
    jump_z: torch.Tensor
    observations: torch.Tensor

    @property
    def continuous(self) -> torch.Tensor:
        return torch.minimum(self.rv, self.bpv)

    @property
    def jump_ratio(self) -> torch.Tensor:
        return (1 - self.bpv / self.rv).clamp(min=0)


def rth_variation(returns: torch.Tensor) -> Variation:
    """Reduce only adjacent observed slots within each session. NaN is a missing slot."""
    observed = returns.isfinite()
    counts = observed.sum(dim=-1)
    clean = torch.where(observed, returns, 0)
    absolute = clean.abs()
    square = clean.square()
    rv = square.sum(dim=-1)
    pairs = (observed[..., 1:] & observed[..., :-1]).sum(dim=-1)
    bpv = (math.pi / 2) * (absolute[..., 1:] * absolute[..., :-1]).sum(dim=-1) * counts / pairs
    signed = (clean.sign() * square).sum(dim=-1)

    # Huang-Tauchen ratio statistic with finite-sample tripower quarticity.
    mu = 2 ** (2 / 3) * math.gamma(7 / 6) / math.sqrt(math.pi)
    power = absolute.pow(4 / 3)
    triples = (observed[..., 2:] & observed[..., 1:-1] & observed[..., :-2]).sum(dim=-1)
    quarticity = (power[..., 2:] * power[..., 1:-1] * power[..., :-2]).sum(dim=-1)
    quarticity = quarticity * counts.square() / (triples * mu**3)
    stderr = (((math.pi**2 / 4 + math.pi - 5) / counts) * (quarticity / bpv.square()).clamp(min=1)).sqrt()
    complete_run = (counts >= 36) & observed[..., 0] & (triples == counts - 2)
    z = torch.where(complete_run & (bpv > 0), (1 - bpv / rv) / stderr, torch.nan)
    return Variation(torch.where(counts > 0, rv, torch.nan), bpv, signed, z, counts)


def sector_absorption(returns: torch.Tensor) -> torch.Tensor:
    """Largest eigenvalue share of the common-slot sector correlation matrix."""
    common = returns.isfinite().all(dim=-2, keepdim=True)
    clean = torch.where(common, returns, 0)
    n = common.sum(dim=-1, keepdim=True)
    centered = torch.where(common, clean - clean.sum(dim=-1, keepdim=True) / n.clamp(min=1), 0)
    gram = centered @ centered.mT
    sd = gram.diagonal(dim1=-2, dim2=-1).sqrt()
    scale = sd.unsqueeze(-1) * sd.unsqueeze(-2)
    valid = (n[..., 0, 0] >= 36) & (sd > 0).all(dim=-1)
    corr = gram / torch.where(scale > 0, scale, 1)
    # The Gram matrix is at most 6x6 per session. Use the exact CPU eigensolver
    # rather than depending on the Colab image's Turing cuSOLVER kernels.
    leading = torch.linalg.eigvalsh(corr.cpu())[..., -1].to(corr.device)
    return torch.where(valid, leading / returns.shape[-2], torch.nan)


def prior_sum(values: torch.Tensor, window: int) -> torch.Tensor:
    """Sum rows [t-window, t); the leading dimension always indexes sessions."""
    prefix = torch.cat((torch.zeros_like(values[:1]), values.cumsum(dim=0)), dim=0)
    end = torch.arange(len(values), device=values.device)
    return prefix[end] - prefix[(end - window).clamp(min=0)]


def solve_ridge_cuda(matrix: torch.Tensor, rhs: torch.Tensor) -> torch.Tensor:
    """Batched elimination for small SPD systems on Turing without a vendor solver."""
    n = matrix.shape[-1]
    system = torch.cat((matrix, rhs[..., None]), dim=-1)
    for k in range(n):
        row = system[..., k : k + 1, :] / system[..., k : k + 1, k : k + 1]
        column = system[..., :, k : k + 1].clone()
        column[..., k, :] = 0
        system.addcmul_(column, row, value=-1)
        system[..., k : k + 1, :] = row
    return system[..., -1]


def rolling_macrobeta(
    design: torch.Tensor, returns: torch.Tensor, train: torch.Tensor, *, window: int = 252, minimum: int = 126
) -> tuple[torch.Tensor, torch.Tensor]:
    """Lagged-design ridge slopes and a separate unshrunk market beta for neutralization.

    Design column zero is the contemporaneous market return in percentage points; macro columns
    are already lagged. Only completed rows in the supplied training mask enter any statistic.
    Shapes: design [day,factor], returns [day,sector], train [world,day].
    """
    index = torch.arange(len(design), device=design.device)
    valid = (train.T[..., None] & design.isfinite().all(dim=-1)[:, None, None] & returns.isfinite()[:, None, :]).to(
        design.dtype
    )
    x, y = design.nan_to_num()[:, None, None, :], returns.nan_to_num()[:, None, :]
    count = prior_sum(valid, window)
    denom = count.clamp(min=1)
    sx = prior_sum(valid[..., None] * x, window)
    sy = prior_sum(valid * y, window)
    xx = prior_sum(valid[..., None, None] * x[..., :, None] * x[..., None, :], window)
    xy = prior_sum((valid * y)[..., None] * x, window)
    gram = xx - (sx[..., :, None] * sx[..., None, :]) / denom[..., None, None]
    cross = xy - sx * (sy / denom)[..., None]
    # Penalize standardized slopes by one squared percentage point per 10 observations.
    penalty = torch.eye(design.shape[-1], dtype=design.dtype, device=design.device) * 0.1
    ridge = gram / denom[..., None, None] + penalty
    # The ridge term makes the system positive definite, so no pivot selection is needed.
    solve = solve_ridge_cuda if ridge.is_cuda else torch.linalg.solve
    ridge_beta = solve(ridge, cross / denom[..., None])
    market_var = gram[..., 0, 0] / denom
    eligible = (count >= minimum) & (index[:, None, None] >= window) & (market_var > 1e-8)
    market_beta = torch.where(eligible, (cross[..., 0] / denom) / market_var * 100, torch.nan)
    return ridge_beta, market_beta


def dollar_beta_neutral(aim: torch.Tensor, beta: torch.Tensor) -> torch.Tensor:
    """Project onto the dollar- and beta-neutral subspace of eligible sectors."""
    valid = beta.isfinite()
    count = valid.sum(dim=-1, keepdim=True).clamp(min=1)

    def center(values: torch.Tensor) -> torch.Tensor:
        clean = torch.where(valid, values, 0)
        return torch.where(valid, clean - clean.sum(dim=-1, keepdim=True) / count, 0)

    x, b = center(aim), center(beta)
    norm = b.square().sum(dim=-1, keepdim=True)
    projection = x - b * ((x * b).sum(dim=-1, keepdim=True) / norm.clamp(min=1e-30))
    # Do not normalize numerically rank-deficient or effectively zero forecasts into a gross book.
    return torch.where((norm > 1e-12) & (count >= 3), projection, 0)


def fold_sharpes(returns: torch.Tensor, indices: torch.Tensor) -> torch.Tensor:
    """Score [fold,trial,fee,day] exact replay returns in parallel on the requested device."""
    rows = returns.gather(-1, indices[:, None, None, :].expand(*returns.shape[:-1], -1))
    valid = indices[:, None, None, :] != returns.shape[-1] - 1
    counts = valid.sum(dim=-1)
    mean = torch.where(valid, rows, 0).sum(dim=-1) / counts
    deviation = torch.where(valid, rows - mean[..., None], 0)
    sd = (deviation.square().sum(dim=-1) / (counts - 1)).sqrt()
    return mean * math.sqrt(252) / sd
