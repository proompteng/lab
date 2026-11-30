"""Causal ETF hedge betas and sector-capped ALPHA-50 tranche formation."""

from dataclasses import dataclass

import numpy as np
import torch
from torch import Tensor

from bayn_research.data.alpha34_equities import SECTOR_COLUMNS
from bayn_research.data.alpha44 import Panel
from bayn_research.experiments.alpha49_protocol import REPAIR_LIMIT, REPAIR_STEPS
from bayn_research.experiments.alpha59_protocol import (
    AUDIT_LIMITS,
    BETA_FACTORS,
    BETA_WINDOW,
    FEASIBILITY_STEPS,
    INNER_SECTOR_NET,
    MIN_PAIRED,
)
from bayn_research.kernels.alpha35_cuda import project_concentration
from bayn_research.models.alpha42_cuda import forecast_vol, project, risk_share
from bayn_research.models.alpha42_features import GROSS_LIMIT, MAX_DIAGONAL_SHARE, VOL_TARGET, WARMUP
from bayn_research.models.alpha49_tranches import Experts, unit_gross
from bayn_research.models.alpha55_beta_neutral import build_dollar_beta_basis


@dataclass(frozen=True)
class MacroPanel(Panel):
    etf_closes: np.ndarray


def close_returns(closes: np.ndarray) -> np.ndarray:
    closes = np.where(np.isfinite(closes) & (closes > 0), closes, np.nan)
    out = np.full_like(closes, np.nan, dtype=np.float64)
    with np.errstate(over="ignore", invalid="ignore"):
        out[1:] = closes[1:] / closes[:-1] - 1
    return out


def causal_betas(stock_closes: np.ndarray, etf_closes: np.ndarray) -> np.ndarray:
    """Separate intercept OLS for SPY, TLT and HYG minus IEF, on paired finite returns."""
    stock = close_returns(stock_closes)
    spy, tlt, hyg, ief = close_returns(etf_closes).T
    factor = np.column_stack((spy, tlt, hyg - ief))
    out = np.zeros((len(stock), len(BETA_FACTORS), stock.shape[1]), dtype=np.float64)
    # Center on each matched window rather than subtracting large cumulative moments.
    for t in range(MIN_PAIRED, len(stock)):
        window = slice(max(1, t - BETA_WINDOW + 1), t + 1)
        x, y = factor[window, :, None], stock[window, None, :]
        paired = np.isfinite(x) & np.isfinite(y)
        count = paired.sum(axis=0)
        divisor = np.maximum(count, 1)
        dx = np.where(paired, x - np.where(paired, x, 0).sum(axis=0) / divisor, 0)
        dy = np.where(paired, y - np.where(paired, y, 0).sum(axis=0) / divisor, 0)
        variance = np.square(dx).sum(axis=0)
        x = np.broadcast_to(x, paired.shape)
        spread = np.max(x, axis=0, where=paired, initial=-np.inf) > np.min(x, axis=0, where=paired, initial=np.inf)
        np.divide((dx * dy).sum(axis=0), variance, out=out[t], where=(count >= MIN_PAIRED) & spread & (variance > 0))
    return out


def build_etf_basis(available: Tensor, betas: Tensor) -> Tensor:
    """Orthonormal rows on active names; dependent factors contribute a zero row."""
    active = available[:, None]
    source = torch.where(active, betas.double(), 0.0)
    basis = build_dollar_beta_basis(available, source[:, 0])
    eps = torch.finfo(basis.dtype)
    for row in source[:, 1:].unbind(dim=1):
        candidate = row[:, None]
        for _ in range(2):
            candidate = candidate - (candidate @ basis.mT) @ basis
        norm = torch.linalg.vector_norm(candidate, dim=-1, keepdim=True)
        tolerance = eps.eps * available.shape[-1] * torch.linalg.vector_norm(row, dim=-1)[:, None, None]
        basis = torch.cat((basis, torch.where(norm > tolerance, candidate / norm.clamp_min(eps.tiny), 0.0)), dim=1)
    return basis


class EtfOrthogonalRisk:
    def __init__(self, available: Tensor, betas: Tensor, history: Tensor, diagonal: Tensor, sectors: Tensor):
        self.available = available
        self.valid = (
            (betas.isfinite() | ~available[:, None]).all(dim=(-1, -2))
            & ((diagonal.isfinite() & (diagonal > 0)) | ~available).all(dim=-1)
            & history.isfinite().all(dim=(-1, -2))
        )
        self.betas = torch.where(available[:, None] & betas.isfinite(), betas.double(), 0.0)
        self.basis = build_etf_basis(available, self.betas)
        self.history = torch.where(history.isfinite(), history.double(), 0.0)
        self.diagonal = torch.where(available & self.valid[:, None], diagonal.double(), 1.0)
        self.sectors = sectors.double()
        self.counts = (available.double() @ self.sectors).clamp_min(1)[:, None]

    def constraints(self, w: Tensor) -> dict[str, Tensor]:
        betas = (w @ self.betas.mT).abs()
        return {
            "max_gross": w.abs().sum(dim=-1),
            "max_forecast_vol": forecast_vol(w, self.history),
            "max_diagonal_share": risk_share(w, self.diagonal),
            "max_dollar_error": w.sum(dim=-1).abs(),
            **{f"max_beta_{name}_error": betas[..., i] for i, name in enumerate(BETA_FACTORS)},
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
            w = torch.where(pending[..., None], project(w - correction, self.basis, self.available), w)

        gross = w.abs().sum(dim=-1)
        vol = forecast_vol(w, self.history)
        # Roundoff headroom preserves a hard <= 1.0 after scaling without leaving feasible gross unused.
        ceiling = GROSS_LIMIT - 4 * torch.finfo(w.dtype).eps
        scale = torch.minimum(ceiling / gross.clamp_min(1e-12), VOL_TARGET / vol.clamp_min(1e-12))
        w = w * scale[..., None]
        valid &= gross > 1e-12
        for key, value in self.constraints(w).items():
            valid &= (value >= 0) & (value <= AUDIT_LIMITS[key])
        return torch.where(valid[..., None], w, 0.0)

    def audit(self, w: Tensor) -> dict:
        constraints = self.constraints(w)
        gross, vol = (constraints[key] for key in ("max_gross", "max_forecast_vol"))
        info = {key: value.amax().item() for key, value in constraints.items()}
        if any(not 0 <= value <= AUDIT_LIMITS[key] for key, value in info.items()):
            raise ValueError(f"ALPHA-59 target violated the preregistered bounds: {info}")
        expected = (VOL_TARGET * gross / vol.clamp_min(1e-12)).clamp_max(GROSS_LIMIT)
        gross_error = (gross - expected).abs().amax().item()
        if not 0 <= gross_error <= 1e-12:
            raise ValueError("ALPHA-59 left feasible gross unused")
        return info | {
            "max_feasible_gross_error": gross_error,
            "min_basis_rank": int(self.basis.any(dim=-1).sum(dim=-1).amin().item()),
            "mean_target_gross": gross.mean(dim=0).tolist(),
            "mean_target_forecast_vol": vol.mean(dim=0).tolist(),
            "mean_target_active_names": (w != 0).sum(dim=-1).double().mean(dim=0).tolist(),
            "cash_targets": (gross == 0).sum(dim=0).tolist(),
        }


class EtfOrthogonalExperts(Experts):
    def __init__(self, panel: MacroPanel, device: torch.device):
        # The ETF hedge changes execution geometry, not the fitted ALPHA-50 score bank.
        super().__init__(panel, device)
        sectors = torch.zeros((self.risk.available.shape[-1], len(SECTOR_COLUMNS)), dtype=torch.float64, device=device)
        for sector, names in enumerate(SECTOR_COLUMNS.values()):
            sectors[list(names), sector] = 1
        betas = causal_betas(panel.stocks[..., 3], panel.etf_closes)
        self.risk = EtfOrthogonalRisk(
            self.risk.available,
            torch.as_tensor(betas[WARMUP:], device=device),
            self.risk.history,
            self.risk.diagonal,
            sectors,
        )
