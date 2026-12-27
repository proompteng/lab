"""ALPHA-50 score and tranche construction with a different execution constraint set."""

import torch
from torch import Tensor

from bayn_research.data.alpha34_equities import SECTOR_COLUMNS
from bayn_research.experiments.alpha49_protocol import REPAIR_LIMIT, REPAIR_STEPS
from bayn_research.experiments.alpha50_protocol import DEPTHS
from bayn_research.experiments.alpha55_protocol import (
    AUDIT_LIMITS,
    FEASIBILITY_STEPS,
    INNER_SECTOR_NET,
)
from bayn_research.kernels.alpha35_cuda import project_concentration
from bayn_research.models.alpha42_cuda import forecast_vol, project, risk_share
from bayn_research.models.alpha42_features import GROSS_LIMIT, MAX_DIAGONAL_SHARE, VOL_TARGET
from bayn_research.models.alpha49_tranches import Experts, overlap, unit_gross
from bayn_research.models.alpha50_structure import conviction


def build_dollar_beta_basis(available: Tensor, beta: Tensor) -> Tensor:
    """Orthonormal rows spanning the eligible intercept and SPY beta."""
    active = available.double()
    dollar = active / active.sum(dim=-1, keepdim=True).clamp_min(1).sqrt()
    market = torch.where(available, beta.double(), 0.0)
    source_norm = torch.linalg.vector_norm(market, dim=-1, keepdim=True)
    for _ in range(2):
        market = market - (market * dollar).sum(dim=-1, keepdim=True) * dollar
    norm = torch.linalg.vector_norm(market, dim=-1, keepdim=True)
    eps = torch.finfo(market.dtype)
    # A constant beta on the eligible names adds no independent constraint.
    market = torch.where(norm > eps.eps * active.shape[-1] * source_norm, market / norm.clamp_min(eps.tiny), 0.0)
    return torch.stack((dollar, market), dim=1)


class SectorCappedBetaNeutral:
    def __init__(self, available: Tensor, beta: Tensor, history: Tensor, diagonal: Tensor, sectors: Tensor):
        self.available = available
        self.valid = torch.where(available, beta.isfinite() & diagonal.isfinite() & (diagonal > 0), True).all(
            dim=-1
        ) & history.isfinite().all(dim=(-1, -2))
        self.beta = torch.where(available & beta.isfinite(), beta.double(), 0.0)
        self.basis = build_dollar_beta_basis(available, self.beta)
        self.history = torch.where(history.isfinite(), history.double(), 0.0)
        self.diagonal = torch.where(available & self.valid[:, None], diagonal.double(), 1.0)
        self.sectors = sectors.double()
        self.counts = (available.double() @ self.sectors).clamp_min(1)[:, None]

    def _constraints(self, w: Tensor) -> dict[str, Tensor]:
        return {
            "max_gross": w.abs().sum(dim=-1),
            "max_forecast_vol": forecast_vol(w, self.history),
            "max_diagonal_share": risk_share(w, self.diagonal),
            "max_dollar_error": w.sum(dim=-1).abs(),
            "max_beta_error": (w * self.beta[:, None]).sum(dim=-1).abs(),
            "max_sector_net": (w @ self.sectors).abs().amax(dim=-1),
            "max_unavailable_weight": (w * ~self.available[:, None]).abs().amax(dim=-1),
        }

    @torch.no_grad()
    def size(self, raw: Tensor) -> Tensor:
        active = self.available[:, None]
        raw = torch.where(active, raw.double(), 0.0)
        valid = raw.isfinite().all(dim=-1) & self.valid[:, None]
        w = unit_gross(project(torch.where(valid[..., None], raw, 0.0), self.basis, self.available))
        cone_steps = torch.zeros_like(valid, dtype=torch.int32)
        diag = self.diagonal[:, None]
        for _ in range(FEASIBILITY_STEPS):
            gross = w.abs().sum(dim=-1, keepdim=True)
            net = w @ self.sectors
            over = (risk_share(w, self.diagonal) > MAX_DIAGONAL_SHARE) & (cone_steps < REPAIR_STEPS)
            pending = over | (net.abs() > (INNER_SECTOR_NET + 1e-12) * gross).any(dim=-1)
            if not bool(pending.any()):
                break
            if bool(over.any()):
                repaired = project_concentration(w * diag, active, limit=REPAIR_LIMIT) / diag
                w = torch.where(over[..., None], repaired, w)
                cone_steps += over
                net = w @ self.sectors
                gross = w.abs().sum(dim=-1, keepdim=True)
            cap = INNER_SECTOR_NET * gross
            correction = ((net - net.clamp(-cap, cap)) / self.counts) @ self.sectors.mT
            candidate = project(w - correction, self.basis, self.available)
            w = torch.where(pending[..., None], candidate, w)

        gross = w.abs().sum(dim=-1)
        vol = forecast_vol(w, self.history)
        # Repeated repairs can collapse a degenerate direction instead of making it feasible.
        valid &= gross > 1e-12
        # Leave only roundoff headroom so a subsequent float64 summation cannot exceed unit gross.
        ceiling = GROSS_LIMIT - 4 * torch.finfo(w.dtype).eps
        scale = torch.minimum(ceiling / gross.clamp_min(1e-12), VOL_TARGET / vol.clamp_min(1e-12))
        w = w * scale[..., None]
        for key, observed in self._constraints(w).items():
            valid &= (observed >= 0) & (observed <= AUDIT_LIMITS[key])
        return torch.where(valid[..., None], w, 0.0)

    def audit(self, w: Tensor) -> dict:
        constraints = self._constraints(w)
        gross, vol = (constraints[key] for key in ("max_gross", "max_forecast_vol"))
        info = {key: value.amax().item() for key, value in constraints.items()}
        if any(not 0 <= value <= AUDIT_LIMITS[key] for key, value in info.items()):
            raise ValueError(f"ALPHA-55 target violated the preregistered bounds: {info}")
        expected = (VOL_TARGET * gross / vol.clamp_min(1e-12)).clamp_max(GROSS_LIMIT)
        gross_error = (gross - expected).abs().amax().item()
        if not 0 <= gross_error <= 1e-12:
            raise ValueError("ALPHA-55 left feasible gross unused")
        return info | {
            "max_feasible_gross_error": gross_error,
            "mean_target_gross": gross.mean(dim=0).tolist(),
            "mean_target_forecast_vol": vol.mean(dim=0).tolist(),
            "mean_target_active_names": (w != 0).sum(dim=-1).double().mean(dim=0).tolist(),
            "cash_targets": (gross == 0).sum(dim=0).tolist(),
        }


class SectorCappedExperts(Experts):
    def __init__(self, panel, device):
        # Keep the ALPHA-50 training objective and trained expert scores intact.
        super().__init__(panel, device)
        sectors = torch.zeros((self.risk.available.shape[-1], len(SECTOR_COLUMNS)), dtype=torch.float64, device=device)
        for sector, names in enumerate(SECTOR_COLUMNS.values()):
            sectors[list(names), sector] = 1
        self.risk = SectorCappedBetaNeutral(
            self.risk.available,
            torch.as_tensor(self.spy_beta, device=device),
            self.risk.history,
            self.risk.diagonal,
            sectors,
        )


@torch.no_grad()
def targets(price: Tensor, quality: Tensor, risk: SectorCappedBetaNeutral) -> Tensor:
    invalid_price = (risk.available[:, None, None] & ~price.isfinite()).any(dim=(-1, -2, -3))
    # A missing filing composite is an admitted ALPHA-50 value; conviction maps it to a neutral score.
    invalid_quality = (risk.available & quality.isinf()).any(dim=-1)
    raw = conviction(price, quality, risk.available)
    raw = torch.where((invalid_price | invalid_quality)[:, None, None], torch.nan, raw)
    k1 = risk.size(raw)
    k4 = risk.size(overlap(k1, DEPTHS[1]))
    k4 = torch.where((invalid_price | invalid_quality)[:, None, None], 0.0, k4)
    return torch.stack((k1, k4), dim=2).flatten(1, 2)
