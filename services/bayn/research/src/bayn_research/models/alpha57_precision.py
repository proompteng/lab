"""Fit H40 CUDA experts and turn their convex scores into precision-weighted tranches."""

from dataclasses import dataclass

import numpy as np
import torch
from torch import Tensor

from bayn_research.experiments.alpha50_protocol import DEPTHS
from bayn_research.experiments.alpha57_protocol import (
    COVARIANCE_SESSIONS,
    DELTA,
    HORIZON,
    RIDGE,
    SEEDS,
    VOL_FLOOR,
    WARMUP,
    WIDTH,
)
from bayn_research.models.alpha42_cuda import CudaFitter, PolicyBank, interval, target, trades
from bayn_research.models.alpha42_features import CADENCE, FIT_HISTORY
from bayn_research.models.alpha49_tranches import Experts, Risk, overlap, size
from bayn_research.models.alpha50_structure import conviction


def shrunk_covariance(history: Tensor, available: Tensor) -> Tensor:
    """Compute the prescribed covariance with an isolated ridge block for unavailable names."""
    returns = torch.where(available[:, None] & history.isfinite(), history, 0.0)
    centered = returns - returns.mean(dim=-2, keepdim=True)
    sample = (centered.mT @ centered) / (COVARIANCE_SESSIONS - 1)
    diagonal = sample.diagonal(dim1=-2, dim2=-1)
    floored = torch.where(available, diagonal.clamp_min(VOL_FLOOR**2 / 252), 0.0)
    return (1.0 - DELTA) * sample + torch.diag_embed(floored - (1.0 - DELTA) * diagonal + RIDGE)


@torch.no_grad()
def precision_factor(close: Tensor, available: Tensor, *, warmup=WARMUP) -> Tensor:
    """One batched factor per review close, reused by all arms and fits on this price panel."""
    if warmup < COVARIANCE_SESSIONS or len(close) != warmup + len(available):
        raise ValueError("precision requires one complete trailing window per review session")
    returns = close[1:] / close[:-1] - 1
    windows = returns.unfold(0, COVARIANCE_SESSIONS, 1)[warmup - COVARIANCE_SESSIONS :].mT
    return torch.cat(
        [
            torch.linalg.cholesky(shrunk_covariance(r, a))
            for r, a in zip(windows.split(128), available.split(128), strict=True)
        ]
    )


def precision_scores(raw: Tensor, factor: Tensor, available: Tensor) -> Tensor:
    rhs = torch.where(available[:, None], raw, 0.0)
    solved = torch.cholesky_solve(rhs.mT.contiguous(), factor).mT
    return torch.where(available[:, None], solved, 0.0)


@torch.no_grad()
def targets(price: Tensor, quality: Tensor, risk: Risk, factor: Tensor) -> Tensor:
    raw = conviction(price, quality, risk.available)
    k1 = size(precision_scores(raw, factor, risk.available), risk)
    k4 = size(overlap(k1, DEPTHS[1]), risk)
    return torch.stack((k1, k4), dim=2).flatten(1, 2)


def training_decisions(stocks, available, fit_mask, refit_day):
    """Admit only complete marked and quoted [decision, decision + HORIZON] intervals."""
    first = max(COVARIANCE_SESSIONS, refit_day - FIT_HISTORY)
    first += (WARMUP - first) % CADENCE
    eligible = []
    for decision in range(first, refit_day - HORIZON + 1, CADENCE):
        end = decision + HORIZON
        held = available[decision]
        if fit_mask[decision : end + 1].all() and held.any():
            path = stocks[decision + 1 : end + 1, held]
            if np.isfinite(path[..., (0, 3)]).all():
                eligible.append(decision)
    return np.asarray(eligible, dtype=np.int64)


def horizon_outcomes(stocks, dates, selected):
    """Value H40 tranches at each following open and the final close, never at t+41."""
    index = selected[:, None] + np.arange(1, HORIZON + 1)
    path = stocks[index]
    first = path[:, :1, :, 0]
    closes = path[..., 3]
    marks = np.concatenate((path[:, 1:, :, 0], closes[:, -1:]), axis=1)

    def ratio(values):
        return np.divide(
            values, first, out=np.ones_like(values), where=np.isfinite(values) & np.isfinite(first)
        ).astype(np.float32)

    gaps = np.diff(dates.astype("datetime64[D]")[index], axis=1).astype(np.float32)
    # The last valuation is a close rather than another open. Charge that session's borrow
    # without looking at (or charging through) the next session.
    return ratio(marks), ratio(closes), np.pad(gaps, ((0, 0), (0, 1)), constant_values=1)


class HorizonFitter(CudaFitter):
    def __init__(self, data, stocks, dates, device, *, arms, cadence):
        model = PolicyBank(None, device, arms=arms, width=WIDTH, seeds=SEEDS)
        super().__init__(data, stocks, dates, device, cadence=cadence, model=model, warmup=WARMUP)

    def fit(self, fits, day, epochs, after=None):
        selected = training_decisions(self.stocks, self.host_available, fits, day)
        if not len(selected) or (after is not None and selected[-1] <= after):
            return 0, after
        marks = tuple(
            torch.as_tensor(x, device=self.device) for x in horizon_outcomes(self.stocks, self.dates, selected)
        )
        for _ in range(epochs):
            self.optimizer.zero_grad(set_to_none=True)
            raw = self.desired(selected)
            # Signals overlap every 10 sessions, but each labels a separate funded H40
            # tranche. A previous tranche's exit cannot supply capital to a still-open one.
            cash = torch.zeros_like(raw)
            w = target(
                raw,
                cash,
                self.basis[selected],
                self.available[selected],
                self.diagonal[selected],
                self.history[selected],
                self.model.tau(),
            )
            log_daily, _, _ = interval(w, cash[:, :, None, :], trades(w, cash), *marks, self.fees)
            returns = log_daily.expm1()
            mean = returns.mean(dim=(0, 3))
            vol = (returns.square().mean(dim=(0, 3)) - mean.square()).clamp_min(1e-8).sqrt()
            loss = (-log_daily.mean(dim=(0, 3)) - 0.01 * mean / vol).mean(dim=-1)
            self.step(loss)
        return len(selected), int(selected[-1])


@dataclass(frozen=True)
class PrecisionRisk(Risk):
    factor: Tensor


def precision_targets(price, quality, risk: PrecisionRisk):
    return targets(price, quality, risk, risk.factor)


class PrecisionExperts(Experts):
    def __init__(self, panel, device):
        super().__init__(panel, device, fitter=HorizonFitter, feature_start=COVARIANCE_SESSIONS)
        risk = self.risk
        factor = precision_factor(torch.as_tensor(panel.stocks[..., 3].copy(), device=device), risk.available)
        self.risk = PrecisionRisk(risk.available, risk.basis, risk.history, risk.diagonal, factor)
