"""Paired Politis-Romano bootstrap, White Reality Check and Hansen SPA statistics."""

from __future__ import annotations

import math

import torch
from torch import Tensor

DRAWS, MEAN_BLOCK, BOOTSTRAP_SEED = 20_000, 21, 37021
SHADOW_STAKE = 0.025


def stationary_indices(n: int, draws: int, start_probability: float, rng: torch.Generator) -> Tensor:
    device = rng.device
    t = torch.arange(n, device=device)[None, :]
    restart = torch.rand((draws, n), generator=rng, device=device) < start_probability
    starts = torch.randint(n, (draws, n), generator=rng, device=device)
    restart[:, 0] = True
    latest = torch.where(restart, t, 0).cummax(1).values
    return (starts.gather(1, latest) + t - latest) % n


def _test_family(observed: Tensor, boot_means: Tensor, n: int) -> dict:
    draws = len(boot_means)
    centered = boot_means - observed
    white = observed.max()
    se = boot_means.std(dim=0, correction=1)
    if (se <= 1e-15).any().item():
        raise ValueError("SPA is not defined for a trial with zero stationary-bootstrap variance")
    z = observed / se
    recenter = torch.where(z < -math.sqrt(2 * math.log(math.log(n))), observed, 0.0)
    spa = z.max().clamp_min(0)
    boot_spa = ((centered + recenter) / se).amax(1).clamp_min(0)
    return {
        "white_p_value": ((centered.amax(1) >= white).sum().item() + 1) / (draws + 1),
        "hansen_spa_p_value": ((boot_spa >= spa).sum().item() + 1) / (draws + 1),
        "white_daily_log_max": white.item(),
        "hansen_spa_statistic": spa.item(),
        "annualized_marginal_log_bp": (observed * 252 * 1e4).tolist(),
        "annualized_marginal_log_bp_percentiles": (
            boot_means.quantile(boot_means.new_tensor([0.025, 0.975]), dim=0).T * 252 * 1e4
        ).tolist(),
    }


def multiplicity(returns: Tensor, baseline: Tensor, fees: tuple[int, ...]) -> dict:
    """returns is [trial, fee, time]; all fees and trials share every bootstrap path."""
    if not returns.is_cuda:
        raise ValueError("ALPHA-37 inference requires a CUDA stationary bootstrap")
    mixed = (1 - SHADOW_STAKE) * baseline + SHADOW_STAKE * returns
    diffs = (mixed.log1p() - baseline.log1p()).permute(2, 1, 0).contiguous()
    n = len(diffs)
    if not torch.isfinite(diffs).all().item():
        raise ValueError("nonpositive sleeve or benchmark wealth in stationary bootstrap")
    rng = torch.Generator(device=returns.device).manual_seed(BOOTSTRAP_SEED)
    estimates = []
    for first in range(0, DRAWS, 256):
        index = stationary_indices(n, min(DRAWS - first, 256), 1 / MEAN_BLOCK, rng)
        estimates.append(diffs[index].mean(dim=1))
    samples = torch.cat(estimates)
    means = diffs.mean(dim=0)
    return {
        "draws": DRAWS,
        "mean_block": MEAN_BLOCK,
        "seed": BOOTSTRAP_SEED,
        "shadow_stake": SHADOW_STAKE,
        "costs": {str(fee): _test_family(means[c], samples[:, c], n) for c, fee in enumerate(fees)},
    }
