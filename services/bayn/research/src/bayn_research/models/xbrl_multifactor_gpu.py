"""Walk-forward, sector-neutral XBRL portfolios with batched PyTorch calibration."""

from __future__ import annotations

import math
from dataclasses import dataclass

import numpy as np

from bayn_research.kernels.gpu_ops import garman_klass_vol
from bayn_research.kernels.xbrl_factor_ops import (
    FACTORS,
    INVESTMENT,
    MOMENTUM,
    QUALITY,
    net_log_growth_lift,
    portfolio_weights,
    sector_ranks,
)

REBALANCE = 21
REFIT = 63
HISTORY, MIN_OBSERVATIONS = 32, 8
VOL_WINDOW = 20
FEES = (0, 2, 5, 10, 15, 25)
PURGE, EMBARGO = 20, 5
BORROW = 0.005
FIT_FEE = 0.0005
STEPS = 28
MODELS = ("ridge-log", "elastic-log", "residual-ranknet", "bilinear-log")
COMPOSITES = ("qmj", "accruals-investment", "fundamental-momentum", "qmj-momentum", "equal-families")
TRIAL_NAMES = COMPOSITES + MODELS
PRIMARY = "bilinear-log"


def _mean_valid(values, minimum, *, torch):
    valid = values.isfinite()
    count = valid.sum(-1)
    total = values.nan_to_num(nan=0).sum(-1)
    return torch.where(count >= minimum, total / count.clamp_min(1), math.nan)


@dataclass(frozen=True)
class Calibration:
    signal: np.ndarray
    refit: np.ndarray
    rows: np.ndarray
    valid: np.ndarray
    row_to_refit: np.ndarray


def calibration_schedule(train: np.ndarray) -> Calibration:
    """Admit only uninterrupted training labels that have already exited at the refit."""
    if train.ndim != 1 or train.dtype != np.bool_:
        raise ValueError("Expected one boolean fitting flag per session")
    n = len(train)
    refit = np.arange(0, n, REFIT)
    signal = np.arange(VOL_WINDOW - 1, n - REBALANCE - 1, REBALANCE)
    exit_at = signal + REBALANCE + 1
    prefix = np.r_[0, (~train).cumsum()]
    safe = prefix[exit_at + 1] == prefix[signal]
    rows = np.zeros((len(refit), HISTORY), dtype=np.int64)
    valid = np.zeros_like(rows, dtype=bool)
    for i, today in enumerate(refit):
        admitted = np.flatnonzero(safe & (exit_at <= today))[-HISTORY:]
        if len(admitted) >= MIN_OBSERVATIONS:
            rows[i, : len(admitted)] = admitted
            valid[i, : len(admitted)] = True
    return Calibration(signal, refit, rows, valid, np.arange(n) // REFIT)


def _parameters(model, count, factors, torch, device):
    hidden = {"residual-ranknet": 6, "bilinear-log": 3}.get(model, 0)
    extra = (factors + 1) * hidden if model == "residual-ranknet" else 2 * factors * hidden
    seed = torch.Generator(device="cpu").manual_seed(26)
    p = torch.randn((1, factors + extra), generator=seed, dtype=torch.float64) * 0.08
    p[:, :factors] = 0
    if model == "residual-ranknet":
        p[:, -hidden:] = 0
    return torch.nn.Parameter(p.repeat(count, 1).to(device))


def _scores(model, x, p, prior, torch):
    factors = x.shape[-1]
    score = prior + torch.einsum("blaf,bf->bla", x, p[:, :factors])
    if model == "residual-ranknet":
        hidden = p[:, factors:-6].reshape(-1, factors, 6)
        interaction = torch.einsum("blaf,bfh->blah", x, hidden).tanh()
        score = score + torch.einsum("blah,bh->bla", interaction, p[:, -6:])
    elif model == "bilinear-log":
        left, right = p[:, factors:].reshape(-1, 2, factors, 3).unbind(dim=1)
        score = score + (torch.einsum("blaf,bfh->blah", x, left) * torch.einsum("blaf,bfh->blah", x, right)).sum(-1)
    return score


class Multifactor:
    def __init__(self, dates, bars, factors, sector, baseline, *, device: str):
        import torch

        if factors.shape != (*bars.shape[:2], len(FACTORS)) or baseline.shape != (len(dates), 2):
            raise ValueError("XBRL, market, and baseline shapes disagree")
        self.torch, self.device = torch, device
        self.dates, self.bars, self.baseline = dates, bars, baseline.mean(axis=1)
        ranked = self.tensor(sector_ranks(factors, sector))
        self.x = ranked.nan_to_num(nan=0)
        q, i, m = (
            _mean_valid(values, minimum, torch=torch)
            for values, minimum in zip(
                ranked.split((len(QUALITY), len(INVESTMENT), len(MOMENTUM)), dim=-1), (3, 2, 2), strict=True
            )
        )
        self.priors = {
            "qmj": q,
            "accruals-investment": i,
            "fundamental-momentum": m,
            "qmj-momentum": (q + m) / 2,
            "equal-families": _mean_valid(torch.stack((q, i, m), dim=-1), 2, torch=torch),
        }
        _, sector_index = np.unique(sector, return_inverse=True)
        self.membership = self.tensor(np.eye(max(sector_index) + 1)[sector_index])
        peers = np.arange(len(sector))
        for code in np.unique(sector):
            names = np.flatnonzero(sector == code)
            peers[names] = np.roll(names, 1)
        self.peers = peers
        vol = garman_klass_vol(*self.tensor(bars[..., :4]).unbind(dim=-1), window=VOL_WINDOW, floor=0)
        self.inv_vol = (1 / vol.clamp_min(0.05)).where(vol.isfinite(), 0)
        self.events = (np.arange(len(dates)) >= VOL_WINDOW - 1) & (
            (np.arange(len(dates)) - (VOL_WINDOW - 1)) % REBALANCE == 0
        )

    def tensor(self, value):
        # torch.tensor copies read-only arrays handed to the canonical evaluator.
        return self.torch.tensor(value, dtype=self.torch.float64, device=self.device)

    def _fit(self, model: str, schedule: Calibration):
        torch = self.torch
        # Batch the independent fits on device. Deduplicating unchanged training windows also means
        # an embargoed window cannot update the parameters merely because the refit clock fired.
        rows, inverse = np.unique(schedule.rows, axis=0, return_inverse=True)
        valid = schedule.valid[np.unique(inverse, return_index=True)[1]]
        p = _parameters(model, len(rows), self.x.shape[-1], torch, self.device)
        if not valid.any():
            return p.detach()[inverse]
        start = schedule.signal
        opening = self.bars[:, :, 0]
        entry, exit_price = opening[start + 1], opening[start + REBALANCE + 1]
        available = np.isfinite(entry) & np.isfinite(exit_price)
        labels = np.divide(exit_price, entry, out=np.ones_like(entry), where=available) - 1
        span = self.dates.astype("datetime64[D]")
        days = (span[start + REBALANCE + 1] - span[start + 1]).astype(int)
        base = np.prod(1 + self.baseline[np.arange(1, REBALANCE + 1)[None, :] + start[:, None]], axis=1) - 1
        signal, label = start[rows], self.tensor(labels[rows])
        x, prior = self.x[signal], self.priors["equal-families"][signal]
        risk = self.inv_vol[signal] * self.tensor(available[rows])
        active = self.tensor(valid)
        previous = self.tensor(np.diff(rows, axis=1) == 1) * active[:, :-1]
        short_days, bench = self.tensor(days[rows]), self.tensor(base[rows])
        opt = torch.optim.Adam((p,), lr=0.035, foreach=False, fused=False)
        # Within-sector pairs rank factor predictions against the relative (sector-residual) outcome.
        peer = self.peers
        difference = (label - label[..., peer]).sign()
        pair_valid = (risk > 0) & (risk[..., peer] > 0) & prior.isfinite() & prior[..., peer].isfinite()
        pair_count = pair_valid.sum(-1).clamp_min(1)
        for _ in range(STEPS):
            opt.zero_grad()
            scores = _scores(model, x, p, prior, torch)
            weight = portfolio_weights(scores, risk, self.membership)
            growth = net_log_growth_lift(weight, label, bench, previous, short_days, fee=FIT_FEE, borrow_rate=BORROW)
            loss = -100 * growth
            if model == "residual-ranknet":
                clean = scores.nan_to_num(nan=0)
                pair_loss = torch.nn.functional.softplus(-difference * (clean - clean[..., peer]))
                loss = loss + 0.025 * (pair_loss * pair_valid).sum(-1) / pair_count
            regularization = 0.04 * p.square().sum(-1)
            if model == "elastic-log":
                regularization = regularization + 0.008 * p.abs().sum(-1)
            loss = (loss * active).sum(-1) / active.sum(-1).clamp_min(1) + regularization
            loss.sum().backward()
            opt.step()
        if not p.isfinite().all().item():
            raise ValueError(f"{model}: training diverged")
        return p.detach()[inverse]

    def build(self, name: str, train: np.ndarray, *, keep_parameters: bool = False):
        torch = self.torch
        checkpoints = None
        if train.shape != self.dates.shape or train.dtype != np.bool_:
            raise ValueError("Expected a boolean training mask aligned with sessions")
        if name in self.priors:
            scores = self.priors[name]
        elif name in MODELS:
            schedule = calibration_schedule(train)
            parameters = self._fit(name, schedule)
            prior = self.priors["equal-families"]
            # Fixed-width batches retain independent per-refit predictions and let us hash
            # the same prefix when a shock changes the bars or labels later on.
            index = np.minimum(schedule.refit[:, None] + np.arange(REFIT), len(self.dates) - 1)
            estimated = _scores(name, self.x[index], parameters, prior[index], torch)
            scores = torch.where(self.tensor(schedule.valid.any(axis=1))[:, None, None] > 0, estimated, prior[index])
            scores = scores.reshape(-1, self.x.shape[1])[: len(self.dates)]
            if keep_parameters:
                checkpoints = {
                    "refit_rows": schedule.refit.tolist(),
                    "training_counts": schedule.valid.sum(axis=1).tolist(),
                    "parameters": parameters.cpu().tolist(),
                }
        else:
            raise ValueError(f"Unregistered ALPHA-26 trial: {name}")
        weights = portfolio_weights(scores, self.inv_vol, self.membership).cpu().numpy()
        if not np.isfinite(weights).all():
            raise ValueError(f"{name}: nonfinite portfolio weights")
        return (weights, self.events.copy(), checkpoints) if keep_parameters else (weights, self.events.copy())
