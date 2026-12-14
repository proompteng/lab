"""Fixed-seed stationary bootstrap of the native fee paths, never used for trial selection."""

from __future__ import annotations

from math import sqrt

import numpy as np

SEEDS = (32, 132, 232, 332)
BLOCKS = (5, 20)
REPLICATES = 512


def stationary_indices(length: int, replicas: int, mean_block: int, seed: int, device: str):
    import torch

    generator = torch.Generator(device=device).manual_seed(seed)
    positions = torch.arange(length, device=device)
    restart = torch.rand((replicas, length), generator=generator, device=device) < 1 / mean_block
    anchors = torch.randint(length, restart.shape, generator=generator, device=device)
    last = torch.where(restart, positions, 0).cummax(dim=-1).values
    # Each restart starts a new circular block at a uniform observation.
    return (anchors.gather(-1, last) + positions - last) % length


def stationary_bootstrap(returns: np.ndarray, names: tuple[str, ...], costs: tuple[int, ...], device: str) -> dict:
    import torch

    paths = torch.as_tensor(returns, device=device)
    blocks = {}
    for size in BLOCKS:
        sharpes, log_growth = [], []
        for seed in SEEDS:
            indices = stationary_indices(paths.shape[-1], REPLICATES, size, seed, device)
            samples = paths[..., indices]
            sharpes.append(samples.mean(dim=-1) * sqrt(252) / samples.std(dim=-1, correction=1))
            log_growth.append(samples.log1p().sum(dim=-1))
        sharpe = torch.cat(sharpes, dim=-1)
        growth = torch.cat(log_growth, dim=-1)
        if not (torch.isfinite(sharpe).all() and torch.isfinite(growth).all()):
            raise ValueError("nonfinite stationary bootstrap statistic")
        probabilities = (growth > 0).double().mean(dim=-1).cpu().numpy()
        quantiles = torch.as_tensor([0.025, 0.5, 0.975], device=device, dtype=paths.dtype)
        sr_interval = torch.quantile(sharpe, quantiles, dim=-1).cpu().numpy()
        lg_interval = torch.quantile(growth, quantiles, dim=-1).cpu().numpy()
        blocks[str(size)] = {
            str(bp): {
                name: {
                    "sharpe_quantiles": sr_interval[:, i, j].tolist(),
                    "log_growth_quantiles": lg_interval[:, i, j].tolist(),
                    "positive_log_growth_fraction": float(probabilities[i, j]),
                }
                for j, name in enumerate(names)
            }
            for i, bp in enumerate(costs)
        }
    return {"device": device, "seeds": list(SEEDS), "replicates_per_seed": REPLICATES, "mean_block_sessions": blocks}
