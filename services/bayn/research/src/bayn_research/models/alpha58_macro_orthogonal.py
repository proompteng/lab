"""Close-known Macro V3 neutrality for the unchanged ALPHA-50 signals."""

import numpy as np
import torch
from torch import Tensor

from bayn_research.experiments.alpha49_protocol import REPAIR_LIMIT, REPAIR_STEPS
from bayn_research.experiments.alpha50_protocol import DEPTHS
from bayn_research.experiments.alpha58_protocol import (
    AUDIT_LIMITS,
    BASIS_MIN_NORM,
    FEASIBILITY_STEPS,
    INNER_SECTOR_NET,
    MACRO_LOOKBACK,
    MIN_PAIRED,
    VAR_EPSILON,
)
from bayn_research.kernels.alpha35_cuda import project_concentration
from bayn_research.models.alpha42_cuda import forecast_vol, project, risk_share
from bayn_research.models.alpha42_features import (
    FEATURE_START,
    GROSS_LIMIT,
    MAX_DIAGONAL_SHARE,
    VOL_TARGET,
    WARMUP,
    lag,
    leave_one_out,
    loadings,
)
from bayn_research.models.alpha44_book import sector_matrix
from bayn_research.models.alpha49_tranches import Experts, overlap, unit_gross
from bayn_research.models.alpha50_structure import conviction


def trailing_macro_beta(returns: np.ndarray, macro: np.ndarray, available: np.ndarray) -> np.ndarray:
    """Per-stock paired OLS through each close, with a zero row for undefined slopes."""
    beta = np.zeros_like(returns, dtype=np.float64)
    macro = np.asarray(macro, dtype=np.float64)[:, None]
    for t in range(max(FEATURE_START, MACRO_LOOKBACK - 1), len(returns)):
        window = slice(t - MACRO_LOOKBACK + 1, t + 1)
        r, m = returns[window], macro[window]
        paired = np.isfinite(r) & np.isfinite(m)
        count = paired.sum(axis=0)
        n = count.clip(min=1)
        dr = np.where(paired, r - np.where(paired, r, 0).sum(axis=0) / n, 0)
        dm = np.where(paired, m - np.where(paired, m, 0).sum(axis=0) / n, 0)
        var = (dm * dm).sum(axis=0) / n
        cov = (dr * dm).sum(axis=0) / n
        valid = available[t] & (count >= MIN_PAIRED) & (var > VAR_EPSILON)
        np.divide(cov, var + VAR_EPSILON, out=beta[t], where=valid)
    return beta


def macro_beta(closes: np.ndarray, macro: np.ndarray, available: np.ndarray) -> np.ndarray:
    return trailing_macro_beta(closes / lag(closes) - 1, macro, available)


def factor_basis(available: Tensor, spy_beta: Tensor, macro_beta: Tensor) -> Tensor:
    """Double Gram-Schmidt; zero rows represent dropped constraints."""
    basis = []
    for values in (available, spy_beta, macro_beta):
        row = torch.where(available, values.double(), 0.0)
        for _ in range(2):
            for prior in basis:
                row = row - (row * prior).sum(dim=-1, keepdim=True) * prior
        norm = torch.linalg.vector_norm(row, dim=-1, keepdim=True)
        basis.append(torch.where(norm >= BASIS_MIN_NORM, row / norm.clamp_min(BASIS_MIN_NORM), 0.0))
    return torch.stack(basis, dim=1)


class MacroOrthogonalRisk:
    def __init__(
        self, available: Tensor, spy: Tensor, macro: Tensor, history: Tensor, diagonal: Tensor, sectors: Tensor
    ):
        self.available = available
        valid = spy.isfinite() & macro.isfinite() & diagonal.isfinite() & (diagonal > 0)
        self.valid = torch.where(available, valid, True).all(dim=-1) & history.isfinite().all(dim=(-1, -2))
        self.spy = torch.where(available & spy.isfinite(), spy.double(), 0.0)
        self.macro = torch.where(available & macro.isfinite(), macro.double(), 0.0)
        self.basis = factor_basis(available, self.spy, self.macro)
        self.history = torch.where(history.isfinite(), history.double(), 0.0)
        self.diagonal = torch.where(available & self.valid[:, None], diagonal.double(), 1.0)
        self.sectors = sectors.double()
        self.sector_counts = (available.double() @ self.sectors).clamp_min(1)[:, None]

    def constraints(self, w: Tensor) -> dict[str, Tensor]:
        return {
            "max_gross": w.abs().sum(dim=-1),
            "max_forecast_vol": forecast_vol(w, self.history),
            "max_diagonal_share": risk_share(w, self.diagonal),
            "max_dollar_error": w.sum(dim=-1).abs(),
            "max_beta_error": (w * self.spy[:, None]).sum(dim=-1).abs(),
            "max_macro_beta_error": (w * self.macro[:, None]).sum(dim=-1).abs(),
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
            correction = ((net - net.clamp(-cap, cap)) / self.sector_counts) @ self.sectors.mT
            repaired = project(w - correction, self.basis, self.available)
            w = torch.where(pending[..., None], repaired, w)

        w = project(w, self.basis, self.available)
        gross, vol = w.abs().sum(dim=-1), forecast_vol(w, self.history)
        # Leave only roundoff headroom below the unit-gross ceiling.
        ceiling = GROSS_LIMIT - 4 * torch.finfo(w.dtype).eps
        scale = torch.minimum(ceiling / gross.clamp_min(1e-12), VOL_TARGET / vol.clamp_min(1e-12))
        w = w * scale[..., None]
        valid &= gross > 1e-12
        for key, observed in self.constraints(w).items():
            valid &= (observed >= 0) & (observed <= AUDIT_LIMITS[key])
        return torch.where(valid[..., None], w, 0.0)

    def audit(self, w: Tensor) -> dict:
        constraints = self.constraints(w)
        gross, vol = (constraints[key] for key in ("max_gross", "max_forecast_vol"))
        maxima = {key: value.amax().item() for key, value in constraints.items()}
        if any(not 0 <= value <= AUDIT_LIMITS[key] for key, value in maxima.items()):
            raise ValueError(f"ALPHA-58 target violated the preregistered bounds: {maxima}")
        expected = (VOL_TARGET * gross / vol.clamp_min(1e-12)).clamp_max(GROSS_LIMIT)
        error = (gross - expected).abs().amax().item()
        if not 0 <= error <= 1e-12:
            raise ValueError("ALPHA-58 left feasible gross unused")
        return maxima | {
            "max_feasible_gross_error": error,
            "mean_target_gross": gross.mean(dim=0).tolist(),
            "mean_target_active_names": (w != 0).sum(dim=-1).double().mean(dim=0).tolist(),
            "cash_targets": (gross == 0).sum(dim=0).tolist(),
        }


def macro_risk(panel, available, spy, history, diagonal, sectors):
    beta = macro_beta(panel.stocks[..., 3], panel.baseline[:, 1], available)
    return MacroOrthogonalRisk(
        torch.as_tensor(available[WARMUP:], device=history.device),
        spy,
        torch.as_tensor(beta[WARMUP:], device=history.device),
        history,
        diagonal,
        sectors,
    )


class MacroOrthogonalExperts(Experts):
    def __init__(self, panel, device):
        # Training retains ALPHA-50's features and training-time sector-neutral objective.
        super().__init__(panel, device)
        log_close, log_spy = np.log(panel.stocks[..., 3]), np.log(panel.spy[:, 3, None])
        ret = log_close - lag(log_close)
        _, spy = loadings(ret, log_spy - lag(log_spy), leave_one_out(ret))
        self.available = self.bank.available.cpu().numpy()
        self.risk = macro_risk(
            panel,
            self.available,
            torch.as_tensor(spy[WARMUP:], device=device),
            self.risk.history,
            self.risk.diagonal,
            sector_matrix(device),
        )

    def shocked_macro_risk(self, panel):
        risk = self.risk
        return macro_risk(panel, self.available, risk.spy, risk.history, risk.diagonal, risk.sectors)


@torch.no_grad()
def targets(price: Tensor, quality: Tensor, risk: MacroOrthogonalRisk) -> Tensor:
    invalid_price = (risk.available[:, None, None] & ~price.isfinite()).any(dim=(-1, -2, -3))
    # Missing XBRL composites are valid and mapped to a neutral score by ALPHA-50.
    invalid = invalid_price | (risk.available & quality.isinf()).any(dim=-1)
    raw = torch.where(invalid[:, None, None], torch.nan, conviction(price, quality, risk.available))
    k1 = risk.size(raw)
    k4 = risk.size(overlap(k1, DEPTHS[1]))
    k4 = torch.where(invalid[:, None, None], 0.0, k4)
    return torch.stack((k1, k4), dim=2).flatten(1, 2)
