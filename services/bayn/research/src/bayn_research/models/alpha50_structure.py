"""Fixed-power score blending and same-phase tranche composition for ALPHA-50."""

import torch
from torch import Tensor

from bayn_research.experiments.alpha50_protocol import DEPTHS, MIXES, POWER
from bayn_research.models.alpha49_tranches import Risk, overlap, size, standardize


def conviction(price: Tensor, quality: Tensor, available: Tensor) -> Tensor:
    seeds = standardize(price, available[:, None, None])
    experts = torch.cat(
        (standardize(seeds.mean(dim=2), available[:, None]), standardize(quality, available)[:, None]), dim=1
    )
    score = standardize(experts.new_tensor(list(MIXES.values())) @ experts, available[:, None])
    return score.sign() * score.abs().pow(POWER)


@torch.no_grad()
def targets(price: Tensor, quality: Tensor, risk: Risk) -> Tensor:
    k1 = size(conviction(price, quality, risk.available), risk)
    k4 = size(overlap(k1, DEPTHS[1]), risk)
    return torch.stack((k1, k4), dim=2).flatten(1, 2)
