"""Shared K=4 differentiable objective and continuous next-open accounting."""

from dataclasses import dataclass

import numpy as np
import torch
from torch import Tensor

from bayn_research.experiments.alpha65_protocol import CORE, IMPACT, TRAIN_WARMUP, K
from bayn_research.models.alpha42_features import BORROW, CADENCE


def core_windows(days: list[int], context=()) -> tuple[np.ndarray, np.ndarray]:
    """Restore context across minibatches and the rolling crop, not across disallowed dates."""
    rows, active = [], []
    for i, segment in enumerate(np.split(np.asarray(days, dtype=int), np.flatnonzero(np.diff(days) != CADENCE) + 1)):
        first = 0
        if i == 0 and len(segment) and context:
            prefix = np.asarray(context[-TRAIN_WARMUP:], dtype=int)
            breaks = np.flatnonzero(np.diff(np.r_[prefix, segment[0]]) != CADENCE) + 1
            prefix = prefix[breaks[-1] :] if len(breaks) else prefix
            first = len(prefix)
            segment = np.r_[prefix, segment]
        for start in range(first, len(segment), CORE):
            offsets = np.arange(start - TRAIN_WARMUP, start + CORE)
            rows.append(segment[offsets.clip(0, len(segment) - 1)])
            active.append((offsets >= 0) & (offsets < len(segment)))
    shape = (len(rows), TRAIN_WARMUP + CORE)
    return np.asarray(rows, dtype=int).reshape(shape), np.asarray(active, dtype=bool).reshape(shape)


@dataclass(frozen=True)
class Marks:
    # The decision axis is penultimate for open arrays, third from last for close arrays.
    close: Tensor
    close_borrow: Tensor
    next_open: Tensor
    next_borrow: Tensor

    def take(self, index) -> "Marks":
        return Marks(self.close[index], self.close_borrow[index], self.next_open[index], self.next_borrow[index])


class OpeningTape:
    """Historical marks and whole-book quote deferral, shared by every arm."""

    def __init__(self, dates, stocks, available):
        self.opens = stocks[..., 0]
        close = stocks[..., 3]
        self.quoted = np.isfinite(self.opens) & np.isfinite(close)
        self.available = available
        rows = np.arange(len(dates))[:, None]
        last = np.maximum.accumulate(np.where(self.quoted, rows, 0), axis=0)
        self.closes = np.take_along_axis(close, last, axis=0)
        days = np.diff(dates.astype("datetime64[D]")).astype(float)
        self.borrow = np.concatenate(
            (np.zeros_like(close[:1]), np.cumsum(np.nan_to_num(self.closes[:-1]) * days[:, None], axis=0))
        ) * (BORROW / 365)

    def execution_days(self, decisions, lag=0):
        # Use the declared available-name support for both the held and pending
        # books. This gives the same exogenous fill schedule to all four arms.
        starts, selected = [], []
        held = np.zeros(self.opens.shape[1], dtype=bool)
        for i, day in enumerate(decisions):
            next_decision = decisions[i + 1] if i + 1 < len(decisions) else len(self.opens) - 1
            names = self.available[day]
            first = day + 1 + lag
            quoted = self.quoted[first : next_decision + 1, held | names].all(axis=1)
            if quoted.any():
                starts.append(first + int(quoted.argmax()))
                selected.append(i)
                held = names
        return np.asarray(starts, dtype=int), np.asarray(selected, dtype=int)

    def intervals(self, starts, ends, width, device):
        # ends are the next execution open (or one past the last date).
        sessions = np.arange(width) + starts[..., None]
        visible = sessions < ends[..., None]
        stamped = np.minimum(sessions, ends[..., None] - 1)
        denominator = self.opens[starts]
        has_open = np.isfinite(denominator)
        denominator = np.where(has_open, denominator, 1)
        boundary = np.minimum(ends, len(self.opens) - 1)
        final_open = np.where(ends[..., None] == len(self.opens), self.closes[boundary], self.opens[boundary])
        final_open = np.where(np.isfinite(final_open), final_open, self.closes[np.maximum(boundary - 1, 0)])

        def mark(x, d, held):
            # Only unheld names can lack an initial quote. Stale holdings carry
            # their actual last close until a new price is observed.
            return np.divide(x, d, out=np.ones_like(x), where=np.isfinite(x) & held)

        def tensor(x):
            return torch.as_tensor(x, device=device)

        return (
            Marks(
                tensor(mark(self.closes[stamped], denominator[..., None, :], has_open[..., None, :])),
                tensor((self.borrow[stamped] - self.borrow[starts][..., None, :]) / denominator[..., None, :]),
                tensor(mark(final_open, denominator, has_open)),
                tensor((self.borrow[boundary] - self.borrow[starts]) / denominator),
            ),
            sessions[visible],
            visible,
        )


def blend(tranches: Tensor, active: Tensor) -> Tensor:
    """Average up to four same-phase decisions, excluding true cash padding."""
    values = tranches * active[..., None, None]
    total, count = values, active.to(values.dtype)
    for back in range(1, min(K, tranches.shape[-3])):
        total = total + torch.cat((torch.zeros_like(values[..., :back, :, :]), values[..., :-back, :, :]), dim=-3)
        count = count + torch.cat((torch.zeros_like(active[..., :back]), active[..., :-back]), dim=-1)
    return total / count.clamp_min(1)[..., None, None]


def previous(weights: Tensor) -> Tensor:
    return torch.cat((torch.zeros_like(weights[..., :1, :, :]), weights[..., :-1, :, :]), dim=-3)


def cost_of_trade(target: Tensor, before: Tensor, fee: float, impact: float) -> tuple[Tensor, Tensor]:
    """Solve the self-financing haircut for post-cost target weights."""
    delta = target - before
    for _ in range(8):
        cost = fee * delta.abs().sum(-1) + impact * delta.square().sum(-1)
        delta = (1 - cost[..., None]) * target - before
    turnover = delta.abs().sum(-1)
    return turnover, fee * turnover + impact * delta.square().sum(-1)


@dataclass(frozen=True)
class HoldingPath:
    daily: Tensor
    turnover: Tensor
    cost: Tensor

    @property
    def losses(self) -> Tensor:
        return -torch.log1p(self.daily).sum(dim=-1)

    @property
    def returns(self) -> Tensor:
        return torch.expm1(-self.losses)


def continuous_holding(weights: Tensor, marks: Marks, fee: float, impact: float = IMPACT) -> HoldingPath:
    """Exact fractional-share replay; charge actual traded NAV and calendar short borrow."""
    short = (-weights).clamp_min(0)
    closing = 1 + weights @ (marks.close - 1).mT - short @ marks.close_borrow.mT
    opening = 1 + (weights * (marks.next_open[..., None, :] - 1)).sum(dim=-1)
    opening = opening - (short * marks.next_borrow[..., None, :]).sum(dim=-1)
    old = previous(weights * marks.next_open[..., None, :] / opening[..., None])
    overnight = 1 + previous((opening / closing[..., -1] - 1)[..., None]).squeeze(-1)
    turnover, cost = cost_of_trade(weights, old, fee, impact)
    first = closing[..., :1] * ((1 - cost) * overnight)[..., None]
    ratios = torch.cat((first, closing[..., 1:] / closing[..., :-1]), dim=-1)
    return HoldingPath(ratios - 1, turnover, cost)


def holding_loss(tranches: Tensor, active: Tensor, marks: Marks, *, warmup: int, size) -> HoldingPath:
    """Return only scored observations; use four real context rows unless at a true start."""
    context, core = tranches.split((warmup, tranches.shape[-3] - warmup), dim=-3)
    targets = size(blend(torch.cat((context.detach(), core), dim=-3), active))
    path = continuous_holding(targets * active[..., None, None], marks, fee=0.0005)
    return HoldingPath(path.daily[..., warmup:, :, :], path.turnover[..., warmup:, :], path.cost[..., warmup:, :])
