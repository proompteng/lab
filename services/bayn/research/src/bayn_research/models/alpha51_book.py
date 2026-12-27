"""Soft-sparse conviction with deterministic per-tranche feasibility repair."""

import torch
from torch import Tensor

from bayn_research.experiments.alpha49_protocol import REPAIR_LIMIT, REPAIR_STEPS
from bayn_research.experiments.alpha51_protocol import ARMS, CONVICTION, DEPTH, MIN_NAMES, MIXES
from bayn_research.kernels.alpha35_cuda import project_concentration
from bayn_research.models.alpha42_cuda import forecast_vol, project, risk_share
from bayn_research.models.alpha42_features import GROSS_LIMIT, MAX_DIAGONAL_SHARE, VOL_TARGET
from bayn_research.models.alpha49_tranches import Risk, overlap, size, standardize, unit_gross


def blended_scores(price: Tensor, quality: Tensor, filing: Tensor, available: Tensor) -> Tensor:
    seeds = standardize(price, available[:, None, None])
    pillars = torch.cat(
        (
            standardize(seeds.mean(dim=2), available[:, None]),
            standardize(quality, available)[:, None],
            standardize(filing, available)[:, None],
        ),
        dim=1,
    )
    # A missing component has zero standardized exposure, including in a pure-pillar arm.
    mix = pillars.new_tensor(list(MIXES.values()))
    return standardize(mix @ pillars, available[:, None])


def _direction(raw: Tensor, risk: Risk) -> tuple[Tensor, Tensor]:
    w = unit_gross(project(raw, risk.basis, risk.available))
    diagonal = risk.diagonal[:, None]
    for _ in range(REPAIR_STEPS):
        over = risk_share(w, risk.diagonal) > MAX_DIAGONAL_SHARE
        if not bool(over.any()):
            break
        repaired = project_concentration(w * diagonal, risk.available[:, None], limit=REPAIR_LIMIT) / diagonal
        repaired = unit_gross(project(repaired, risk.basis, risk.available))
        w = torch.where(over[..., None], repaired, w)
    feasible = (
        (w.abs().sum(dim=-1) > 0)
        & (risk_share(w, risk.diagonal) <= MAX_DIAGONAL_SHARE)
        & ((w @ risk.basis.mT).abs().amax(dim=-1) <= 1e-12)
    )
    return w, feasible


def sparse_tranches(scores: Tensor, risk: Risk, thresholds: tuple[float, ...], power: float) -> tuple[Tensor, Tensor]:
    """Select the first feasible threshold independently for each day and mix."""
    absolute = scores.abs()
    levels = torch.full_like(scores[..., 0], -1)
    chosen = torch.zeros_like(scores)
    for c in thresholds:
        raw = scores.sign() * (absolute - c).clamp_min(0).pow(power)
        pending = levels < 0
        if c > 0:
            pending = pending & (((absolute > c) & risk.available[:, None]).sum(dim=-1) >= MIN_NAMES)
        candidate, feasible = _direction(torch.where(pending[..., None], raw, 0.0), risk)
        take = pending & feasible
        chosen = torch.where(take[..., None], candidate, chosen)
        levels = torch.where(take, c, levels)
        if not bool((levels < 0).any()):
            break
    if bool((levels < 0).any()):
        raise ValueError(f"{int((levels < 0).sum())} ALPHA-51 tranches have no noncash feasible direction")
    vol = forecast_vol(chosen, risk.history)
    return chosen * (VOL_TARGET / vol.clamp_min(1e-12)).clamp(max=GROSS_LIMIT)[..., None], levels


@torch.no_grad()
def targets(price: Tensor, quality: Tensor, filing: Tensor, risk: Risk) -> tuple[Tensor, Tensor, Tensor]:
    scores = blended_scores(price, quality, filing, risk.available)
    tranches, levels = zip(
        *(sparse_tranches(scores, risk, thresholds, power) for thresholds, power in CONVICTION.values()), strict=True
    )
    ordered = torch.stack(tranches, dim=2).flatten(1, 2)
    books = size(overlap(ordered, DEPTH), risk)
    if bool((books == 0).all(dim=-1).any()):
        raise ValueError("ALPHA-51 K4 netting collapsed to cash")
    assert books.shape[1] == len(ARMS)
    counts = torch.stack([(scores.abs() > row[..., None]).sum(dim=-1) for row in levels], dim=2)
    return books, torch.stack(levels, dim=2).flatten(1, 2), counts.flatten(1, 2)
