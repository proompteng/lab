"""Soft-sparse conviction with per-book threshold backoff and causal same-phase overlap."""

import torch
from torch import Tensor

from bayn_research.experiments.alpha49_protocol import REPAIR_LIMIT, REPAIR_STEPS
from bayn_research.experiments.alpha50_protocol import DEPTHS, MIXES
from bayn_research.experiments.alpha52_protocol import MIN_NAMES, POWER, THRESHOLDS
from bayn_research.kernels.alpha35_cuda import project_concentration
from bayn_research.models.alpha42_cuda import forecast_vol, project, risk_share
from bayn_research.models.alpha42_features import CADENCE, GROSS_LIMIT, MAX_DIAGONAL_SHARE, VOL_TARGET
from bayn_research.models.alpha49_tranches import Risk, overlap, standardize, unit_gross


def blended_scores(price: Tensor, quality: Tensor, available: Tensor) -> Tensor:
    seeds = standardize(price, available[:, None, None])
    experts = torch.cat(
        (standardize(seeds.mean(dim=2), available[:, None]), standardize(quality, available)[:, None]), dim=1
    )
    return standardize(experts.new_tensor(list(MIXES.values())) @ experts, available[:, None])


def _supported_basis(basis: Tensor, support: Tensor) -> Tensor:
    # Masking changes the row norms and makes the beta row nonorthogonal again.
    # The eleven sector rows still have disjoint support.
    masked = basis[:, None] * support.unsqueeze(-2)
    sectors = masked[..., :-1, :]
    sectors = sectors / sectors.norm(dim=-1, keepdim=True).clamp_min(1e-12)
    beta = masked[..., -1:, :]
    beta = beta - (beta @ sectors.mT) @ sectors
    norm = beta.norm(dim=-1, keepdim=True)
    beta = torch.where(norm > 1e-12, beta / norm.clamp_min(1e-12), 0.0)
    return torch.cat((sectors, beta), dim=-2)


def _size(raw: Tensor, risk: Risk, support: Tensor, pending: Tensor) -> tuple[Tensor, Tensor]:
    basis = _supported_basis(risk.basis, support).flatten(0, 1)
    flat_support = support.flatten(0, 1)

    def neutral(weights: Tensor) -> Tensor:
        projected = project(weights.flatten(0, 1).unsqueeze(1), basis, flat_support)
        return unit_gross(projected.reshape_as(weights))

    # Keep exactly the same batch dimensions under future shocks. In particular, a
    # future failure must not change the CUDA math used for any earlier row.
    w = neutral(raw)
    diagonal = risk.diagonal[:, None]
    for _ in range(REPAIR_STEPS):
        over = pending & (risk_share(w, risk.diagonal) > MAX_DIAGONAL_SHARE)
        if not bool(over.any()):
            break
        repaired = project_concentration(w * diagonal, support, limit=REPAIR_LIMIT) / diagonal
        w = torch.where(over[..., None], neutral(repaired), w)
    vol = forecast_vol(w, risk.history)
    w = w * (VOL_TARGET / vol.clamp_min(1e-12)).clamp(max=GROSS_LIMIT).unsqueeze(-1)
    feasible = (
        pending & w.isfinite().all(dim=-1) & (w != 0).any(dim=-1) & (risk_share(w, risk.diagonal) <= MAX_DIAGONAL_SHARE)
    )
    return w, feasible


def _tranche(score: Tensor, risk: Risk, threshold: float, pending: Tensor) -> tuple[Tensor, Tensor, Tensor]:
    support = (score.abs() > threshold) & risk.available[:, None]
    count = support.sum(dim=-1)
    raw = torch.where(support, score.sign() * (score.abs() - threshold).clamp_min(0).pow(POWER), 0.0)
    weight, feasible = _size(raw, risk, support, pending & (count >= MIN_NAMES))
    return weight, feasible, count


def _choose(
    score: Tensor, risk: Risk, *, initial: tuple[Tensor, Tensor, Tensor] | None = None
) -> tuple[Tensor, Tensor, Tensor]:
    if initial is None:
        weight = torch.zeros_like(score)
        level = torch.full_like(score[..., 0], -1, dtype=torch.long)
        active = torch.zeros_like(level)
    else:
        k1, k1_level, k1_active = initial
        depth = DEPTHS[1]
        aim = overlap(k1, depth)
        weight, feasible = _size(aim, risk, (aim != 0) & risk.available[:, None], torch.ones_like(k1_level, dtype=bool))
        level = torch.where(feasible, k1_level, -1)
        active = k1_active
        if bool(feasible.all()):
            return weight, level, active
        # Save the old, fixed K1 contributions so an overlap repair cannot change
        # its history or the K1 arm. The replacement is only for today's tranche.
        prior = torch.zeros_like(k1)
        for lag in range(CADENCE, depth * CADENCE, CADENCE):
            prior[lag:] += k1[:-lag]
        count = (torch.arange(len(k1), device=k1.device) // CADENCE + 1).clamp(max=depth)[:, None, None]

    for step, threshold in enumerate(THRESHOLDS):
        pending = level < 0
        if initial is not None:
            pending &= k1_level < step
        if not bool(pending.any()):
            continue
        candidate, feasible, names = _tranche(score, risk, threshold, pending)
        if initial is not None:
            aim = (prior + candidate) / count
            candidate, feasible = _size(aim, risk, (aim != 0) & risk.available[:, None], feasible)
        weight = torch.where(feasible[..., None], candidate, weight)
        level = torch.where(feasible, step, level)
        active = torch.where(feasible, names, active)
        if bool((level >= 0).all()):
            return weight, level, active
    depth = DEPTHS[1] if initial is not None else 1
    first = (level < 0).nonzero()[0].tolist()
    raise ValueError(f"ALPHA-52 K{depth} failed at c=0.0 (first unresolved review index, mix index: {first})")


@torch.no_grad()
def targets(price: Tensor, quality: Tensor, risk: Risk) -> tuple[Tensor, Tensor, Tensor]:
    score = blended_scores(price, quality, risk.available)
    k1 = _choose(score, risk)
    k4 = _choose(score, risk, initial=k1)
    # Preserve ALPHA-50's interleaved mix x depth order for replay and CPCV.
    return tuple(torch.stack((one, four), dim=2).flatten(1, 2) for one, four in zip(k1, k4, strict=True))
