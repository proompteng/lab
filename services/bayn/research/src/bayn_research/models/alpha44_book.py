"""CUDA pure-pillar ranks, expanding risk parity, and staggered concentrated targets."""

from __future__ import annotations

import math
from dataclasses import dataclass

import numpy as np
import torch
from torch import Tensor

from bayn_research.data.alpha34_equities import SECTOR_COLUMNS, STOCKS
from bayn_research.experiments.alpha44_protocol import (
    ARMS,
    FAMILIES,
    FEATURE_START,
    GROSS_CAP,
    NAME_CAP,
    PILLAR_HISTORY,
    RES_HORIZONS,
    SECTOR_CAP,
    SKIP,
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


def side_book(long_order: Tensor, short_order: Tensor, previous: Tensor, eligible: Tensor, k: Tensor) -> Tensor:
    positions = torch.arange(previous.shape[-1], device=previous.device)

    def retain(order, sign):
        ranked = torch.gather(previous, -1, order)
        keep = (positions < (3 * k + 1) // 2) & (ranked == sign) & torch.gather(eligible, -1, order)
        return torch.zeros_like(keep).scatter(-1, order, keep)

    def fill(order, keep, other):
        vacant = k - keep.sum(dim=-1, keepdim=True)
        candidates = torch.gather(eligible & ~keep & ~other, -1, order)
        entry = candidates & (positions < k) & (candidates.cumsum(dim=-1) <= vacant)
        return keep | torch.zeros_like(entry).scatter(-1, order, entry)

    long, short = retain(long_order, 1), retain(short_order, -1)
    long = fill(long_order, long, short)
    short = fill(short_order, short, long)
    ready = eligible.sum(dim=-1, keepdim=True) >= 2 * k
    return (long.to(torch.int8) - short.to(torch.int8)) * ready


def neutral(raw: Tensor, beta: Tensor) -> Tensor:
    """Closed-form sign-preserving dollar/beta projection on the net cohort support."""
    positive, negative = raw.clamp_min(0), (-raw).clamp_min(0)
    pos_sum, neg_sum = positive.sum(dim=-1, keepdim=True), negative.sum(dim=-1, keepdim=True)
    long = 0.5 * positive / pos_sum.clamp_min(1)
    short = 0.5 * negative / neg_sum.clamp_min(1)
    w = long - short
    beta = beta.nan_to_num()
    side_mean = torch.where(
        raw > 0, 2 * (long * beta).sum(dim=-1, keepdim=True), 2 * (short * beta).sum(dim=-1, keepdim=True)
    )
    centered = beta - side_mean
    exposure = (w * beta).sum(dim=-1, keepdim=True)
    variance = (w.abs() * centered.square()).sum(dim=-1, keepdim=True)
    shift = -exposure * w.abs() * centered / variance.clamp_min(1e-15)
    # Move along the beta gradient only until the first weight would cross zero.
    opposed = shift * raw.sign() < 0
    step = torch.where(opposed, w.abs() / shift.abs(), torch.inf).amin(dim=-1, keepdim=True).clamp_max(1)
    tilted = w + step * shift
    left = (tilted * beta).sum(dim=-1, keepdim=True)
    # If that boundary binds, the opposite extreme of the same support either
    # brackets zero or proves that no noncash book on these signs can be neutral.
    direction = torch.where(left >= 0, 1.0, -1.0)
    long_edge = (beta * direction).masked_fill(raw <= 0, torch.inf).argmin(dim=-1, keepdim=True)
    short_edge = (beta * direction).masked_fill(raw >= 0, -torch.inf).argmax(dim=-1, keepdim=True)
    boundary = 0.5 * (
        torch.zeros_like(raw).scatter(-1, long_edge, 1.0) - torch.zeros_like(raw).scatter(-1, short_edge, 1.0)
    )
    edge = (boundary * beta).sum(dim=-1, keepdim=True)
    fraction = left.abs() / (left - edge).abs().clamp_min(1e-15)
    blend = tilted + fraction.clamp_max(1) * (boundary - tilted)
    feasible = (left.abs() <= 1e-12) | (left * edge <= 0)
    return torch.where((pos_sum > 0) & (neg_sum > 0) & feasible, torch.where(left.abs() <= 1e-12, tilted, blend), 0.0)


def size(raw: Tensor, beta: Tensor, history: Tensor, groups: Tensor) -> tuple[Tensor, Tensor]:
    w = neutral(raw, beta)
    absolute = w.abs()
    scale = torch.minimum(
        GROSS_CAP / absolute.sum(dim=-1, keepdim=True),
        torch.minimum(
            NAME_CAP / absolute.amax(dim=-1, keepdim=True), SECTOR_CAP / (absolute @ groups).amax(dim=-1, keepdim=True)
        ),
    ).clamp(max=1)
    w *= scale
    pnl = (w.to(torch.float32)[..., None] * history).sum(dim=1)
    forecast = pnl.std(dim=-1, correction=1).to(w.dtype) * math.sqrt(252)
    w *= (VOL_TARGET / forecast).clamp(max=1)[:, None]
    return w, forecast


class Schedule:
    def __init__(self, length: int, device: torch.device, *, native: bool):
        self.books = tuple((i, offset) for i, arm in enumerate(ARMS) for offset in range(arm.cadence if native else 1))
        self.family = torch.tensor([FAMILIES.index(ARMS[i].family) for i, _ in self.books], device=device)
        self.k = torch.tensor([ARMS[i].k for i, _ in self.books], device=device)[:, None]
        age = np.arange(length)[:, None] - [WARMUP - 2 * ARMS[i].cadence + offset for i, offset in self.books]
        step = np.array([ARMS[i].cadence // TRANCHES for i, _ in self.books])
        due = (age >= 0) & (age % step == 0)
        self.first = int(np.flatnonzero(due.any(axis=1))[0])
        self.mask = torch.as_tensor(due[WARMUP:].T.copy(), device=device)
        books, days = np.nonzero(due[WARMUP:].T)
        self.rows = torch.as_tensor(books, device=device)
        self.days = torch.as_tensor(days, device=device)
        self.updates = []
        for row in range(self.first, length):
            indices = np.flatnonzero(due[row])
            self.updates.append(
                (
                    torch.as_tensor(indices, device=device),
                    torch.as_tensor((age[row, indices] // step[indices]) % TRANCHES, device=device),
                )
            )
        self.native = native


def targets(signals: Signals, blend: Tensor, schedule: Schedule, groups: Tensor) -> tuple[Tensor, Tensor, Tensor]:
    eligible = blend.isfinite()
    long = torch.argsort(torch.where(eligible, blend, -torch.inf), dim=-1, descending=True, stable=True)
    short = torch.argsort(torch.where(eligible, blend, torch.inf), dim=-1, stable=True)
    n, review = len(schedule.books), blend.shape[1] - WARMUP
    state = torch.zeros((n, TRANCHES, len(STOCKS)), device=blend.device, dtype=torch.int8)
    raw = torch.zeros((n, review, len(STOCKS)), device=blend.device, dtype=torch.int8)
    for t, (idx, cohort) in enumerate(schedule.updates, start=schedule.first):
        state *= eligible[schedule.family, t, None, :]
        if idx.numel():
            family = schedule.family[idx]
            state[idx, cohort] = side_book(
                long[family, t], short[family, t], state[idx, cohort], eligible[family, t], schedule.k[idx]
            )
        if t >= WARMUP:
            if schedule.native:
                raw[idx, t - WARMUP] = state[idx].sum(dim=1).to(torch.int8)
            else:
                raw[:, t - WARMUP] = state.sum(dim=1).to(torch.int8)

    weights = blend.new_zeros(raw.shape)
    if schedule.native:
        rows, days = schedule.rows, schedule.days
    else:
        rows = torch.arange(n, device=blend.device).repeat_interleave(review)
        days = torch.arange(review, device=blend.device).repeat(n)
    forecast = blend.new_empty(len(days))
    for start in range(0, len(days), 2048):
        book = rows[start : start + 2048]
        day = days[start : start + 2048]
        w, vol = size(raw[book, day].to(blend.dtype), signals.beta[WARMUP + day], signals.history[WARMUP + day], groups)
        weights[book, day] = w
        forecast[start : start + 2048] = vol
    return weights, schedule.mask, forecast


def sector_matrix(device) -> Tensor:
    matrix = torch.zeros((len(STOCKS), len(SECTOR_COLUMNS)), dtype=torch.float64, device=device)
    for j, columns in enumerate(SECTOR_COLUMNS.values()):
        matrix[list(columns), j] = 1
    return matrix
