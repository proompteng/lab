"""Form continuous score-space tranches and size the current neutral book."""

from dataclasses import dataclass

import numpy as np
import torch
from torch import Tensor

from bayn_research.data.alpha44 import Panel
from bayn_research.experiments.alpha49_protocol import (
    ARMS,
    DEPTHS,
    EXPERTS,
    MIXES,
    POWERS,
    REPAIR_LIMIT,
    REPAIR_STEPS,
    TRANCHES,
)
from bayn_research.kernels.alpha35_cuda import project_concentration
from bayn_research.models.alpha42_cuda import CudaFitter, forecast_vol, project, risk_share
from bayn_research.models.alpha42_features import (
    CADENCE,
    FEATURE_START,
    GROSS_LIMIT,
    MAX_DIAGONAL_SHARE,
    VOL_TARGET,
    features,
)
from bayn_research.models.alpha44_book import pillar


@dataclass(frozen=True)
class Risk:
    available: Tensor
    basis: Tensor
    history: Tensor
    diagonal: Tensor


class Experts:
    def __init__(self, panel: Panel, device: torch.device, *, fitter=CudaFitter, feature_start=FEATURE_START):
        if device.type != "cuda":
            raise ValueError("ALPHA-49 policy training requires CUDA")
        data = features(
            panel.stocks,
            panel.spy[:, None],
            ("SPY",),
            include_macro=False,
            basis_dtype=np.float64,
            feature_start=feature_start,
        )
        self.bank = fitter(data, panel.stocks, panel.dates, device, arms=EXPERTS, cadence=CADENCE)
        review = slice(self.bank.warmup, None)
        self.spy_beta = data.spy_beta[review]
        self.risk = Risk(
            self.bank.available[review],
            torch.as_tensor(data.basis[review], device=device),
            self.bank.history[review].double(),
            self.bank.diagonal[review].double(),
        )

    def price(self, fit: np.ndarray) -> tuple[Tensor, dict]:
        scores, refits = [], 0
        bank = self.bank
        for day, end, count in bank.evaluation_segments(fit):
            with torch.no_grad():
                scores.append(bank.model(bank.stock[day:end], bank.macro[day:end], bank.available[day:end]).double())
            refits += int(count > 0)
        return torch.cat(scores).unflatten(1, (len(EXPERTS), -1)), {
            "warmup_decisions": bank.last_initial_count,
            "last_warmup_decision_index": bank.last_warmup_decision,
            "refits_with_new_labels": refits,
            "final_tau_bp": (10_000 * bank.model.tau().detach()).reshape(len(EXPERTS), -1).tolist(),
        }

    def quality(self, snapshots: np.ndarray) -> Tensor:
        values = torch.as_tensor(snapshots[self.bank.warmup :], device=self.bank.device)
        return pillar(values.transpose(1, 2), self.risk.available, 2)


def standardize(scores: Tensor, available: Tensor) -> Tensor:
    valid = available & scores.isfinite()
    count = valid.sum(dim=-1, keepdim=True).clamp_min(1)
    mean = torch.where(valid, scores, 0.0).sum(dim=-1, keepdim=True) / count
    centered = torch.where(valid, scores - mean, 0.0)
    scale = (centered.square().sum(dim=-1, keepdim=True) / count).sqrt()
    return centered / scale.clamp_min(1e-12)


def conviction(price: Tensor, quality: Tensor, available: Tensor) -> Tensor:
    seeds = standardize(price, available[:, None, None])
    experts = torch.cat(
        (standardize(seeds.mean(dim=2), available[:, None]), standardize(quality, available)[:, None]), dim=1
    )
    mix = experts.new_tensor([MIXES[name] for name, _ in TRANCHES])
    p = experts.new_tensor([POWERS[name] for _, name in TRANCHES])
    score = standardize(mix @ experts, available[:, None])
    return score.sign() * score.abs().pow(p[None, :, None])


def unit_gross(w: Tensor) -> Tensor:
    gross = w.abs().sum(dim=-1, keepdim=True)
    return torch.where(gross > 1e-12, w / gross.clamp_min(1e-12), 0.0)


def size(raw: Tensor, risk: Risk) -> Tensor:
    """Scalar sizing cannot fix variance share. Diversify only books that breach it."""
    w = unit_gross(project(raw, risk.basis, risk.available))
    active = w.abs().sum(dim=-1) > 0
    diagonal = risk.diagonal[:, None]
    for _ in range(REPAIR_STEPS):
        over = risk_share(w, risk.diagonal) > MAX_DIAGONAL_SHARE
        if not bool(over.any()):
            break
        repaired = project_concentration(w * diagonal, risk.available[:, None], limit=REPAIR_LIMIT) / diagonal
        repaired = unit_gross(project(repaired, risk.basis, risk.available))
        w = torch.where(over[..., None], repaired, w)
    if bool(((risk_share(w, risk.diagonal) > MAX_DIAGONAL_SHARE) | (active & (w == 0).all(dim=-1))).any()):
        raise ValueError("diagonal concentration repair did not converge")
    vol = forecast_vol(w, risk.history)
    return w * (VOL_TARGET / vol.clamp_min(1e-12)).clamp(max=GROSS_LIMIT).unsqueeze(-1)


def overlap(tranches: Tensor, depth: int) -> Tensor:
    # Row t belongs only to the offset t % CADENCE. Earlier offsets never populate its book.
    count = (torch.arange(len(tranches), device=tranches.device) // CADENCE + 1).clamp(max=depth)
    total = tranches.clone()
    for lag in range(CADENCE, depth * CADENCE, CADENCE):
        total[lag:] += tranches[:-lag]
    return total / count[:, None, None]


@torch.no_grad()
def targets(price: Tensor, quality: Tensor, risk: Risk) -> Tensor:
    tranches = size(conviction(price, quality, risk.available), risk)
    # Batch both nontrivial depths. K1 is already feasible and needs no second projection.
    pooled = size(torch.cat([overlap(tranches, depth) for depth in DEPTHS[1:]], dim=1), risk)
    by_depth = dict(zip(DEPTHS, (tranches, *pooled.split(len(TRANCHES), dim=1)), strict=True))
    return torch.stack([by_depth[a.depth][:, TRANCHES.index((a.mix, a.power))] for a in ARMS], dim=1)


def constraint_audit(w: Tensor, risk: Risk) -> dict:
    gross = w.abs().sum(dim=-1)
    vol = forecast_vol(w, risk.history)
    expected_gross = (VOL_TARGET * gross / vol.clamp_min(1e-12)).clamp(max=GROSS_LIMIT)
    limits = {
        "max_gross": (gross.amax(), GROSS_LIMIT + 1e-12),
        "max_forecast_vol": (vol.amax(), VOL_TARGET + 1e-12),
        "max_diagonal_share": (risk_share(w, risk.diagonal).amax(), MAX_DIAGONAL_SHARE + 1e-12),
        "max_dollar_error": (w.sum(dim=-1).abs().amax(), 1e-12),
        "max_sector_beta_basis_error": ((w @ risk.basis.mT).abs().amax(), 1e-12),
        "max_unavailable_weight": ((w * ~risk.available[:, None]).abs().amax(), 0),
        "max_feasible_gross_error": ((gross - expected_gross).abs().amax(), 1e-12),
    }
    info = {key: value.item() for key, (value, _) in limits.items()}
    if any(not 0 <= info[key] <= maximum for key, (_, maximum) in limits.items()):
        raise ValueError(f"ALPHA-49 target violated the registered bounds: {info}")
    return info | {
        "mean_target_gross": gross.mean(dim=0).tolist(),
        "mean_target_forecast_vol": vol.mean(dim=0).tolist(),
        "cash_targets": (gross == 0).sum(dim=0).tolist(),
    }
