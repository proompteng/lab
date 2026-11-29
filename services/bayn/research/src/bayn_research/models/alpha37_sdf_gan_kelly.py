"""Constrained recurrent stochastic discount factor and exact L1 Kelly loss."""

from __future__ import annotations

from dataclasses import dataclass
from itertools import product

import torch
from torch import Tensor, nn
from torch.nn import functional as F
from torch.nn.utils.parametrizations import spectral_norm

from bayn_research.kernels.alpha37_features import CHARACTERISTICS

MIN_TRAIN, REFIT, PURGE, EMBARGO, LABEL_HORIZON = 504, 126, 20, 5, 2
SEEDS = (37, 137, 237, 337, 437)
K, STATE, WIDTH = 8, 16, 32
MOMENT_WEIGHT, CORR_WEIGHT, GP_WEIGHT = 100.0, 0.0025, 0.01
BORROW, VARIANCE_SHARE = 0.005, 0.10
HYPOTHESIS = (
    "Adversarial conditional pricing moments in a causal recurrent SDF improve net log growth "
    "over matched exact-L1 Kelly and the B0 plus Macro V3 baseline."
)


@dataclass(frozen=True)
class Trial:
    adversarial: bool
    fee_bp: int
    cadence: int

    @property
    def deadband(self) -> float:
        return 0.02 if self.cadence == 21 else 0.0

    @property
    def label(self) -> str:
        objective = "sdf_gan_kelly" if self.adversarial else "kelly_e2e_l1_only"
        schedule = "r21_deadband" if self.cadence == 21 else "r63_rebalance"
        return f"{objective}-{self.fee_bp}bp-{schedule}"


GRID = tuple(Trial(*args) for args in product((True, False), (5, 15, 25), (21, 63)))
PRIMARY = Trial(True, 15, 21)


@dataclass(frozen=True)
class Risk:
    groups: Tensor
    beta: Tensor
    variance: Tensor
    eligible: Tensor

    def project(self, raw: Tensor) -> Tensor:
        design = self.groups.to(raw.dtype)
        counts = design.sum(1).clamp_min(1)

        def sector_residual(x):
            total = (x[..., None] * design).sum(1) / counts
            return torch.where(self.eligible, x - (design * total[:, None]).sum(-1), 0.0)

        beta = sector_residual(self.beta.to(raw.dtype))
        beta_ss = beta.square().sum(1, keepdim=True)
        beta_ss = torch.where(beta_ss > 0, beta_ss, 1.0)

        def neutralize(x):
            x = sector_residual(x)
            return x - beta * ((beta * x).sum(1, keepdim=True) / beta_ss)

        aim = neutralize(raw)
        vol = self.variance.to(raw.dtype).sqrt()
        # Clip in diagonal-risk units, then restore the linear equalities. Only
        # keep the result if it actually satisfies the nonconvex risk-share cap.
        for _ in range(3):
            risk = (aim * vol).square()
            limit = (0.09 * risk.sum(1, keepdim=True)).clamp_min(1e-30).sqrt() / vol.clamp_min(1e-12)
            clipped = neutralize(aim.clamp(-limit, limit))
            aim = torch.where(risk.amax(1, keepdim=True) > VARIANCE_SHARE * risk.sum(1, keepdim=True), clipped, aim)
        risk = (aim * vol).square()
        aim = torch.where(risk.amax(1, keepdim=True) <= VARIANCE_SHARE * risk.sum(1, keepdim=True), aim, 0.0)
        return aim / aim.abs().sum(1, keepdim=True).clamp_min(1.0)


def risk_for(beta: Tensor, variance: Tensor, eligible: Tensor, sector_ids: Tensor, sectors: int) -> Risk:
    groups = F.one_hot(sector_ids, sectors).bool()[None] & eligible[..., None]
    # For ineligible assets, a benign volatility prevents a singular square-root derivative.
    return Risk(groups, beta, torch.where(eligible, variance, 1.0), eligible)


class Generator(nn.Module):
    def __init__(self, macro_channels: int) -> None:
        super().__init__()
        self.gru = nn.GRU(macro_channels, STATE, batch_first=True)
        self.head = nn.Sequential(nn.Linear(len(CHARACTERISTICS) + STATE, WIDTH), nn.SiLU(), nn.Linear(WIDTH, 1))

    def condition(self, characteristics: Tensor, macro: Tensor) -> Tensor:
        _, state = self.gru(macro)
        return torch.cat((characteristics, state[0, :, None].expand(-1, characteristics.shape[1], -1)), -1)

    def raw(self, condition: Tensor) -> Tensor:
        return 0.02 * self.head(condition).squeeze(-1).tanh()


def adversary() -> nn.Module:
    return nn.Sequential(
        spectral_norm(nn.Linear(len(CHARACTERISTICS) + STATE, WIDTH)),
        nn.SiLU(),
        spectral_norm(nn.Linear(WIDTH, K)),
        nn.Tanh(),
    )


def sdf_moment_loss(weights: Tensor, excess: Tensor, tests: Tensor) -> Tensor:
    """Squared unconditional mean of each learned conditional portfolio's discounted excess return."""
    sdf = 1 - (weights * excess).sum(dim=1)
    payoffs = (tests * excess[..., None]).sum(dim=1)
    return (sdf[:, None] * payoffs).mean(dim=0).square().sum()


def net_returns(
    weights: Tensor, prev: Tensor, asset_returns: Tensor, borrow_days: Tensor, fee: float, annual_borrow: float = BORROW
) -> Tensor:
    l1 = (weights - prev).abs().sum(1)
    borrow = (-weights.clamp_max(0)).sum(1) * borrow_days * (annual_borrow / 365)
    return (weights * asset_returns).sum(1) - fee * l1 - borrow


def kelly_loss(
    weights: Tensor, prev: Tensor, asset_returns: Tensor, borrow_days: Tensor, baseline: Tensor, fee: float
) -> Tensor:
    net = net_returns(weights, prev, asset_returns, borrow_days, fee)
    centered = net - net.mean()
    base = baseline - baseline.mean(dim=0)
    covariance = (centered[:, None] * base).mean(0)
    corr2 = covariance.square() / (centered.square().mean() * base.square().mean(0)).clamp_min(1e-18)
    return -net.log1p().mean() + CORR_WEIGHT * corr2.sum()


def review_books(proposed: Tensor, reset: tuple[bool, ...], deadband: float) -> tuple[Tensor, Tensor]:
    if not deadband:
        return proposed, torch.ones(len(proposed), dtype=torch.bool, device=proposed.device)
    previous = torch.zeros_like(proposed[0])
    books, events = [], []
    for target, restart in zip(proposed.unbind(0), reset, strict=True):
        if restart:
            previous = torch.zeros_like(previous)
        change = (target - previous).abs().sum() >= deadband
        # A projected zero exits even when the next-order difference is small.
        exit_to_cash = (target == 0).all() & (previous != 0).any()
        execute = change | exit_to_cash
        previous = torch.where(execute, target, previous)
        events.append(execute)
        books.append(previous)
    return torch.stack(books), torch.stack(events)
