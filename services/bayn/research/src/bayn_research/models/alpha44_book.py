"""CUDA pure-pillar ranks, expanding risk parity and staggered sector-neutral targets."""

from __future__ import annotations

import math
from dataclasses import dataclass

import numpy as np
import torch
from torch import Tensor

from bayn_research.data.alpha34_equities import SECTOR_COLUMNS, STOCKS
from bayn_research.experiments.alpha44_protocol import (
    ARMS,
    DEADBAND_FRACTION,
    FAMILIES,
    FEATURE_START,
    GROSS_CAP,
    NAME_CAP,
    PILLAR_HISTORY,
    RES_HORIZONS,
    SECTOR_CAP,
    SHAPES,
    SKIP,
    SOFT_TOP_K,
    TRANCHES,
    TUG_HORIZONS,
    VOL_TARGET,
    VOL_WINDOW,
    WARMUP,
)
from bayn_research.models.alpha42_features import lag, leave_one_out, loadings, rolling_mean, rolling_vol


def midranks(values: Tensor) -> Tensor:
    """Centered cross-sectional midranks on the last axis. Missing stays missing."""
    finite = values.isfinite()
    ordered, index = torch.where(finite, values, torch.inf).sort(dim=-1, stable=True)
    grid = torch.arange(values.shape[-1], device=values.device)
    edges = ordered[..., 1:] != ordered[..., :-1]
    pad = torch.ones_like(ordered[..., :1], dtype=torch.bool)
    lo = torch.where(torch.cat((pad, edges), -1), grid, 0).cummax(dim=-1).values
    hi = torch.where(torch.cat((edges, pad), -1), grid, len(grid) - 1).flip((-1,)).cummin(dim=-1).values.flip((-1,))
    count = finite.sum(dim=-1, keepdim=True)
    rank = (lo + hi).to(values.dtype) * 0.5 / (count - 1).clamp_min(1) - 0.5
    return torch.where(finite, torch.where(count > 1, rank.scatter(-1, index, rank), 0.0), torch.nan)


def pillar(components: Tensor, eligible: Tensor, minimum: int) -> Tensor:
    ranked = midranks(torch.where(eligible[:, None, :], components, torch.nan))
    count = ranked.isfinite().sum(dim=1)
    combined = ranked.nansum(dim=1) / count.clamp_min(1)
    return midranks(torch.where(count >= minimum, combined, torch.nan))


def price_pillars(opens: Tensor, closes: Tensor, spy: Tensor) -> tuple[Tensor, Tensor, Tensor, Tensor]:
    log_close = closes.log()
    previous = lag(log_close, xp=torch)
    returns = log_close - previous
    market = spy.log()
    market = (market - lag(market, xp=torch))[:, None]
    residual, beta = loadings(returns, market, leave_one_out(returns, xp=torch), xp=torch)
    prior_residual = lag(residual, SKIP, xp=torch)
    sigma = rolling_vol(prior_residual, VOL_WINDOW, xp=torch).clamp_min(0.002)
    residual_horizons = [math.sqrt(h) * rolling_mean(prior_residual, h, xp=torch) / sigma for h in RES_HORIZONS]
    spread = lag(2 * opens.log() - previous - log_close, SKIP, xp=torch)
    tug_horizons = [h * rolling_mean(spread, h, minimum_fraction=1, xp=torch) for h in TUG_HORIZONS]
    eligible = beta.isfinite() & returns.isfinite()
    eligible[:FEATURE_START] = False
    residual_rank = pillar(torch.stack(residual_horizons, dim=1), eligible, len(RES_HORIZONS))
    tug_rank = pillar(torch.stack(tug_horizons, dim=1), eligible, len(TUG_HORIZONS))
    return residual_rank, tug_rank, beta, returns


def pillar_payoffs(ranks: Tensor, opens: Tensor) -> Tensor:
    # Score formed at close t-2 can trade at open t-1. Its return matures at
    # open t, before the next estimate at close t. Do not invent gap returns.
    scores = ranks[:-2].nan_to_num()
    gross = scores.abs().sum(dim=-1)
    observed = opens[2:].isfinite() & opens[1:-1].isfinite()
    full_quote = ~((scores != 0) & ~observed[:, None, :]).any(dim=-1)
    realized = torch.where(observed, opens[2:] / opens[1:-1] - 1, 0.0)
    payoff = (scores * realized[:, None, :]).sum(dim=-1) / gross
    missing = payoff.new_full((2, payoff.shape[-1]), torch.nan)
    return torch.cat((missing, torch.where(full_quote & (gross > 0), payoff, torch.nan)))


def expanding_weights(payoffs: Tensor, fit: Tensor) -> Tensor:
    complete_interval = torch.zeros_like(fit)
    complete_interval[2:] = fit[:-2] & fit[1:-1] & fit[2:]
    observed = complete_interval[:, None] & payoffs.isfinite()
    x = torch.where(observed, payoffs, 0.0)
    count = observed.cumsum(dim=0)
    first = x.cumsum(dim=0)
    ss = x.square().cumsum(dim=0)
    variance = (ss - first.square() / count.clamp_min(1)) / (count - 1).clamp_min(1)
    ready = (count >= PILLAR_HISTORY) & (variance > 0)
    inverse = torch.where(ready, variance.rsqrt(), 0.0)
    return torch.where(ready.all(dim=-1, keepdim=True), inverse / inverse.sum(dim=-1, keepdim=True), torch.nan)


@dataclass(frozen=True)
class Signals:
    ranks: Tensor
    payoffs: Tensor
    beta: Tensor
    history: Tensor

    @classmethod
    def from_bars(cls, bars: Tensor, spy_close: Tensor, quality: Tensor) -> Signals:
        residual, tug, beta, returns = price_pillars(bars[..., 0], bars[..., 3], spy_close)
        eligible = beta.isfinite() & returns.isfinite()
        quality_rank = pillar(quality.transpose(1, 2), eligible, 2)
        ranks = torch.stack((residual, tug, quality_rank), dim=1)
        ranks[:FEATURE_START] = torch.nan
        # Zero contribution to the estimated covariance on an unobserved close-to-close
        # interval. OpeningReplay independently realizes actual gaps on the next quote.
        daily = torch.expm1(returns).nan_to_num().to(torch.float32)
        history = torch.nn.functional.pad(daily, (0, 0, VOL_WINDOW - 1, 0)).unfold(0, VOL_WINDOW, 1)
        return cls(ranks, pillar_payoffs(ranks, bars[..., 0]), beta, history)

    def blends(self, fit: Tensor) -> tuple[Tensor, Tensor]:
        vol_weights = expanding_weights(self.payoffs, fit)
        seen = self.ranks.isfinite().sum(dim=1)
        neutral = self.ranks.nan_to_num()
        equal = self.ranks[:, :2].mean(dim=1)
        invvol = (neutral * vol_weights[..., None]).sum(dim=1)
        invvol = torch.where((seen >= 2) & self.beta.isfinite(), invvol, torch.nan)
        return torch.stack((equal, invvol)), vol_weights


def soft_top30(scores: Tensor) -> Tensor:
    rank = midranks(scores)
    names = scores.isfinite().sum(dim=-1, keepdim=True)
    distance = (0.5 - rank.abs()) * (names - 1)
    return scores * torch.exp2(-distance / (SOFT_TOP_K - 1))


def project(raw: Tensor, beta: Tensor, eligible: Tensor, groups: Tensor) -> Tensor:
    """Remove the span of the sector indicators and sector-demeaned market beta."""
    value = torch.stack((raw, beta.nan_to_num()), dim=1) * eligible[:, None, :]
    counts = (eligible.to(raw.dtype) @ groups).clamp_min(1)
    means = (value @ groups) / counts[:, None, :]
    sector_neutral, market = ((value - means @ groups.T) * eligible[:, None, :]).unbind(dim=1)
    norm_sq = market.square().sum(dim=-1, keepdim=True)
    loading = (sector_neutral * market).sum(dim=-1, keepdim=True) / norm_sq.clamp_min(1e-24)
    return sector_neutral - market * loading


def size(weights: Tensor, history: Tensor, groups: Tensor, *, unit_gross: bool = False) -> tuple[Tensor, Tensor]:
    if unit_gross:
        weights = weights / weights.abs().sum(dim=-1, keepdim=True).clamp_min(1e-15)
    absolute = weights.abs()
    limits = torch.minimum(
        NAME_CAP / absolute.amax(dim=-1, keepdim=True),
        SECTOR_CAP / (absolute @ groups).amax(dim=-1, keepdim=True),
    )
    scale = torch.minimum(GROSS_CAP / absolute.sum(dim=-1, keepdim=True), limits).clamp(max=1)
    weights = weights * scale
    pnl = (weights.to(torch.float32)[..., None] * history).sum(dim=1)
    forecast = pnl.std(dim=-1, correction=1).to(weights.dtype) * math.sqrt(252)
    return weights * (VOL_TARGET / forecast).clamp(max=1)[:, None], forecast


def proximal(aim: Tensor, previous: Tensor, eligible: Tensor) -> Tensor:
    change = (aim - previous) * eligible
    band = DEADBAND_FRACTION * change.abs().sum(dim=-1, keepdim=True) / eligible.sum(dim=-1, keepdim=True).clamp_min(1)
    return previous * eligible + change.sign() * (change.abs() - band).clamp_min(0)


class Schedule:
    def __init__(self, length: int, device: torch.device, *, native: bool):
        self.books = tuple((i, offset) for i, arm in enumerate(ARMS) for offset in range(arm.cadence if native else 1))
        self.family = torch.tensor([FAMILIES.index(ARMS[i].family) for i, _ in self.books], device=device)
        self.shape = torch.tensor([SHAPES.index(ARMS[i].shape) for i, _ in self.books], device=device)
        start = np.array([WARMUP - 2 * ARMS[i].cadence + offset for i, offset in self.books])
        age = np.arange(length)[:, None] - start
        step = np.array([ARMS[i].cadence // TRANCHES for i, _ in self.books])
        due = ((age >= 0) & (age % step == 0)).T
        self.start = torch.as_tensor(start, device=device)
        self.step = torch.as_tensor(step, device=device)
        self.first = int(start.min())
        self.mask = torch.as_tensor(due[:, WARMUP:].copy(), device=device)
        books, days = np.nonzero(due[:, WARMUP:])
        self.rows = torch.as_tensor(books, device=device)
        self.days = torch.as_tensor(days, device=device)
        self.native = native
        # Batch calendar events by each book's update ordinal rather than walking
        # every daily row. Dates within one batch need not be identical.
        reviews = np.cumsum(due, axis=1)
        books, days = np.nonzero(due)
        ordinals = reviews[books, days]
        self.events = [
            tuple(torch.as_tensor(x[ordinals == ordinal], device=device) for x in (books, days))
            for ordinal in range(1, int(ordinals.max()) + 1)
        ]
        if not native:
            days = np.arange(length - WARMUP)
            settled = np.maximum.accumulate(np.where(due[:, WARMUP:], days + 1, 0), axis=1)
            self.previous = torch.as_tensor(
                np.column_stack((np.zeros(len(due), dtype=int), settled[:, :-1])), device=device
            )


def targets(signals: Signals, blend: Tensor, schedule: Schedule, groups: Tensor) -> tuple[Tensor, Tensor, Tensor]:
    eligible = blend.isfinite()
    missed = (~eligible).cumsum(dim=1)
    shapes = torch.stack((blend.nan_to_num(), soft_top30(blend).nan_to_num()), dim=1)
    n, review, assets = len(schedule.books), blend.shape[1] - WARMUP, len(STOCKS)
    tranches = torch.arange(TRANCHES, device=blend.device)
    previous = blend.new_zeros((n, assets))
    # Column zero keeps the pre-review target, not a precounted execution.
    plan = blend.new_zeros((n, review + 1, assets))
    forecasts = blend.new_zeros((n, review + 1))

    def update(book, day, prior):
        family, shape = schedule.family[book], schedule.shape[book]
        start, step = schedule.start[book], schedule.step[book]
        latest = day - (day - start) % step
        origin = latest[:, None] - step[:, None] * tranches
        gather = torch.maximum(origin, start[:, None])
        history = shapes[family[:, None], shape[:, None], gather]
        # A name that became ineligible since its cohort date cannot reappear
        # as an incumbent when its quote or warmup history resumes.
        uninterrupted = missed[family, day, None, :] == missed[family[:, None], gather]
        weights = (history * uninterrupted * (origin >= start[:, None])[..., None]).mean(dim=1)
        active = eligible[family, day]
        beta, risk = signals.beta[day], signals.history[day]
        aim, forecast = size(project(weights, beta, active, groups), risk, groups, unit_gross=True)
        trimmed = proximal(aim, prior, active)
        settled, _ = size(project(trimmed, beta, active, groups), risk, groups)
        return settled, forecast

    for rows, days in schedule.events:
        settled, forecast = update(rows, days, previous[rows])
        previous[rows] = settled
        column = (days - WARMUP + 1).clamp_min(0)
        plan[rows, column] = settled
        forecasts[rows, column] = forecast

    if schedule.native:
        weights = plan[:, 1:]
    else:
        # Canonical phase stresses shift only the mask and need a valid shadow
        # aim on every date. A non-event aim never advances the research state.
        weights = plan[:, 1:].clone()
        rows, days = (~schedule.mask).nonzero(as_tuple=True)
        for offset in range(0, len(days), 2048):
            book = rows[offset : offset + 2048]
            day = days[offset : offset + 2048]
            prior = plan[book, schedule.previous[book, day]]
            weights[book, day] = update(book, day + WARMUP, prior)[0]
    return weights, schedule.mask, forecasts[:, 1:][schedule.mask]


def sector_matrix(device) -> Tensor:
    matrix = torch.zeros((len(STOCKS), len(SECTOR_COLUMNS)), dtype=torch.float64, device=device)
    for j, columns in enumerate(SECTOR_COLUMNS.values()):
        matrix[list(columns), j] = 1
    return matrix
