"""Independent differentiable experts, pre-trade convex fusion, and native execution phases."""

from __future__ import annotations

from itertools import pairwise

import numpy as np
import torch

from bayn_research.experiments.alpha45_protocol import EXTRA_COST, FIT_COSTS, MIXES, Schedule
from bayn_research.models.alpha42_cuda import PolicyBank, aim, gross_cap, interval, project, risk_gate, target, trades
from bayn_research.models.alpha42_features import (
    BORROW,
    FEATURE_START,
    FIT_HISTORY,
    INITIAL_EPOCHS,
    LEARNING_RATE,
    PURGE,
    REFIT_EPOCHS,
    REFIT_EVERY,
    SEEDS,
    TRAJECTORY,
    WARMUP,
    WEIGHT_DECAY,
    Arm,
    features,
)


def decision_calendar(length: int, schedule: Schedule) -> np.ndarray:
    starts = np.arange(0, length, schedule.period)
    return (starts[:, None] + schedule.offsets).ravel()


def training_windows(quote, available, fit_mask, day, schedule):
    """Admit only complete next-open labels and never link across a purged or unquoted interval."""
    first = max(FEATURE_START, day - FIT_HISTORY)
    days = (
        WARMUP
        + decision_calendar(day + schedule.period, schedule)
        - ((WARMUP + schedule.period - 1) // schedule.period) * schedule.period
    )
    groups = []
    current = []
    for start, stop in pairwise(days):
        if start < first:
            continue
        if stop >= day:
            break
        live = available[start]
        admissible = fit_mask[start : stop + 2].all() and live.any() and quote[start + 1 : stop + 2, live].all()
        if admissible:
            current.append((int(start), int(stop)))
        if current and (not admissible or len(current) == TRAJECTORY):
            groups.append(current)
            current = []
    if current:
        groups.append(current)
    return groups


class Signals:
    def __init__(self, stocks, spy, dates, device):
        if device.type != "cuda":
            raise ValueError("ALPHA-45 research policies require NVIDIA CUDA")
        f = features(stocks, spy, ("SPY",), include_macro=False)
        self.device, self.stocks, self.dates = device, stocks, dates
        self.quoted = np.isfinite(stocks[..., 0])
        self.host_available = f.available
        self.x = self.tensor(f.stocks)
        self.macro = self.tensor(f.macro)
        self.available = self.tensor(f.available)
        self.basis = self.tensor(f.basis)
        self.history = self.tensor(np.ascontiguousarray(f.risk_history))
        self.diag = self.tensor(f.diagonal_vol)

    def tensor(self, values):
        return torch.as_tensor(values, device=self.device)

    def constrained_aim(self, scores, rows):
        return risk_gate(
            aim(scores / self.diag[rows, None, :], self.available[rows], self.basis[rows], self.history[rows]),
            self.diag[rows],
        )

    def xbrl_aim(self, quality):
        rows = slice(WARMUP, None)
        return self.constrained_aim(self.tensor(quality[rows, None, :]), rows).squeeze(1)

    def target(self, raw, prior, rows, tau):
        # Flatten only book/member axes. Basis and risk remain per decision and are never shared across time.
        shape = raw.shape
        basis, available = self.basis[rows], self.available[rows]
        return target(
            project(raw.flatten(1, -2), basis, available),
            prior.flatten(1, -2),
            basis,
            available,
            self.diag[rows],
            self.history[rows],
            tau,
        ).reshape(shape)

    def outcomes(self, windows):
        start, stop = windows.T
        elapsed = np.minimum(np.arange(int((stop - start).max()) + 1), (stop - start)[:, None])
        rows = start[:, None] + 1 + elapsed
        opens, closes = self.stocks[rows, :, 0], self.stocks[rows[:, :-1], :, 3]
        origin = opens[:, :1]

        def relative(prices):
            seen = np.isfinite(prices) & np.isfinite(origin)
            return self.tensor(np.divide(prices, origin, where=seen, out=np.ones_like(prices)).astype(np.float32))

        return (
            relative(opens[:, 1:]),
            relative(closes),
            self.tensor(np.diff(self.dates[rows].astype("datetime64[D]"), axis=1).astype(np.float32)),
        )


class PriceExperts:
    """Two feature-disjoint policies for each seed; batching does not share parameters or losses."""

    def __init__(self, signals: Signals, schedule: Schedule):
        self.signals, self.schedule = signals, schedule
        arms = (
            Arm("residual", False, True, False, schedule.deadband_bp, EXTRA_COST),
            Arm("tug", True, False, False, schedule.deadband_bp, EXTRA_COST),
        )
        self.bank = PolicyBank(0, signals.device, arms=arms, include_risk=False)
        self.fees = signals.tensor(np.array(FIT_COSTS, dtype=np.float32)) / 10_000
        self.optimizer = self.new_optimizer()
        self.warmup = None

    def new_optimizer(self):
        return torch.optim.AdamW(self.bank.parameters(), lr=LEARNING_RATE, weight_decay=WEIGHT_DECAY)

    def aims(self, rows):
        s = self.signals
        scores = self.bank(s.x[rows], s.macro[rows], s.available[rows])
        return s.constrained_aim(scores, rows)

    def fit(self, fit_mask, day, epochs, last=-1):
        s = self.signals
        groups = training_windows(s.quoted, s.host_available, fit_mask, day, self.schedule)
        if not groups or groups[-1][-1][0] <= last:
            return 0, last
        active = np.arange(TRAJECTORY) < np.array([len(group) for group in groups])[:, None]
        padded = np.asarray([g + [g[0]] * (TRAJECTORY - len(g)) for g in groups])
        windows, remap = np.unique(padded.reshape(-1, 2), axis=0, return_inverse=True)
        remap = s.tensor(remap.reshape(active.shape))
        rel, closes, gap = s.outcomes(windows)
        active = s.tensor(active)
        count = int(sum(stop - start for group in groups for start, stop in group))
        rows = windows[:, 0]
        for _ in range(epochs):
            self.optimizer.zero_grad(set_to_none=True)
            raw = self.aims(rows)
            previous = vintage = torch.zeros_like(raw[: len(groups)])
            prior = previous[:, :, None, :].expand(-1, -1, len(FIT_COSTS), -1)
            increments, turnover = [], []
            for k, day_rows in enumerate(padded[..., 0].T):
                index = remap[:, k]
                latest = raw[index]
                blended = latest if self.schedule.tranches == 1 else (latest + vintage) * 0.5
                w = s.target(blended, previous, day_rows, self.bank.tau())
                trade = trades(w, previous)
                daily, traded, prior = interval(w, prior, trade, rel[index], closes[index], gap[index], self.fees)
                increments.append(daily * active[:, k, None, None, None])
                turnover.append(traded * active[:, k, None, None])
                previous = torch.where(trade[..., None], w, previous)
                vintage = latest
            log_daily = torch.cat(increments)
            growth = log_daily.sum(dim=(0, 3)) / count
            returns = log_daily.expm1()
            mean = returns.sum(dim=(0, 3)) / count
            vol = (returns.square().sum(dim=(0, 3)) / count - mean.square()).clamp(min=1e-8).sqrt()
            friction = (torch.stack(turnover).sum(dim=(0, 1)) * self.fees).mean(dim=-1) / count
            loss = (-growth - 0.01 * mean / vol).mean(dim=-1) + self.bank.penalty * friction
            loss.sum().backward()
            gradients = [p.grad.flatten(1) for p in self.bank.parameters() if p.ndim > 1]
            gradients.append(self.bank.log_tau.grad[:, None])
            magnitude = sum(grad.square().sum(dim=1) for grad in gradients).sqrt()
            if not magnitude.isfinite().all():
                raise ValueError("nonfinite differentiable ALPHA-45 training gradient")
            for grad in gradients:
                grad.mul_(magnitude.clamp(min=1).reciprocal()[:, None])
            self.optimizer.step()
        return sum(map(len, groups)), groups[-1][-1][0]

    def path(self, review_fit, *, detail=False):
        s = self.signals
        fit_mask = np.r_[np.ones(WARMUP - PURGE, dtype=bool), np.zeros(PURGE, dtype=bool), review_fit]
        if self.warmup is None:
            count, last = self.fit(fit_mask, WARMUP, INITIAL_EPOCHS)
            if not count:
                raise ValueError(f"no mature warmup labels for {self.schedule.name}")
            self.warmup = count, last, {k: v.detach().clone() for k, v in self.bank.state_dict().items()}
        count, last, warm = self.warmup
        self.bank.load_state_dict(warm)
        self.optimizer = self.new_optimizer()
        paths, refits = [], []
        for start in range(WARMUP, len(s.dates), REFIT_EVERY):
            if start > WARMUP:
                fitted, last = self.fit(fit_mask, start, REFIT_EPOCHS, last=last)
                refits.append(fitted)
            with torch.no_grad():
                values = self.aims(slice(start, start + REFIT_EVERY))
                paths.append(values.unflatten(1, (2, len(SEEDS))))
        detail = (
            {
                "warmup_intervals": count,
                "refit_intervals": refits,
                "train_tau_bp": (self.bank.tau().detach().flatten() * 10_000).tolist(),
            }
            if detail
            else None
        )
        return torch.cat(paths), detail


def fuse(experts, quality):
    """(day, mix, member, symbol); last member is the aim-averaged five-seed ensemble."""
    n_days, _, n_seeds, n_assets = experts.shape
    seeds = torch.cat((experts, quality.view(n_days, 1, 1, n_assets).expand(-1, 1, n_seeds, -1)), dim=1)
    seeds = torch.cat((seeds, seeds.mean(dim=2, keepdim=True)), dim=2)
    mix = experts.new_tensor(tuple(MIXES.values()))
    # Explicit 3-way reduction keeps zero-weight experts from influencing any other arm.
    return (mix[None, :, :, None, None] * seeds[:, None]).sum(dim=2)


def order_path(signals: Signals, mixed, schedule: Schedule, *, native: bool):
    """Recompute each native phase's tranche and deadband state from cash."""
    length = len(mixed)
    n_phases = schedule.period if native else 1
    phase = np.arange(n_phases)
    slots = decision_calendar(length, schedule)
    rows = slots[:, None] + phase
    periods, names = mixed.shape[1:-1], mixed.shape[-1]
    previous = vintage = mixed.new_zeros((n_phases, *periods, names))
    orders, masks = [], []
    shadows = torch.zeros_like(mixed) if not native else None
    tau = schedule.deadband_bp / 10_000
    for i, days in enumerate(rows):
        clipped = days.clip(max=length - 1)
        if native:
            latest = mixed[clipped]
            blend = latest if schedule.tranches == 1 else (latest + vintage) * 0.5
            w = signals.target(blend, previous, clipped + WARMUP, tau)
            live = signals.tensor(days < length)[:, None, None]
            trade = trades(w, previous) & live
            orders.append(w)
            masks.append(trade)
        else:
            start = int(days[0])
            if start >= length:
                break
            stop = int(slots[i + 1]) if i + 1 < len(slots) else length
            block = slice(start, min(stop, length))
            entire = mixed[block]
            blend = entire if schedule.tranches == 1 else (entire + vintage) * 0.5
            shadow = signals.target(
                blend, previous.expand_as(blend), slice(start + WARMUP, min(stop, length) + WARMUP), tau
            )
            shadows[block] = shadow
            latest, w = entire[:1], shadow[:1]
            trade = trades(w, previous)
            masks.append(trade)
        previous = torch.where(trade[..., None], w, previous)
        vintage = latest
    if not native:
        mask = torch.zeros_like(shadows[..., 0], dtype=torch.bool)
        mask[slots[slots < length]] = torch.cat(masks)
        return gross_cap(shadows.to(torch.float64)), mask
    return rows, gross_cap(torch.stack(orders).to(torch.float64)), torch.stack(masks)


def next_open_cuda(tape, orders, costs, device):
    """Batched, drift-aware next-open replay of all native phases, seeds, and ensemble.

    The mark tape is the unchanged OpeningReplay codec. This replay mirrors its
    whole-book pending order; new instructions supersede a deferred one before the open.
    """
    rows, order, masks = orders
    _, n_phases, n_mixes, n_members, n_assets = order.shape
    batch = (n_phases, n_mixes, n_members)
    fee = torch.tensor(costs, device=device, dtype=torch.float64) / 10_000
    shape = (*batch, len(costs))
    value = order.new_zeros((*shape, n_assets))
    cash = nav = order.new_ones(shape)
    pending = order.new_zeros((*batch, n_assets))
    waiting = order.new_zeros(batch, dtype=torch.bool)
    returns = order.new_zeros((len(tape.quoted), *shape))
    turnover = torch.zeros_like(returns)
    quoted, overnight, intraday = (
        torch.as_tensor(x, device=device) for x in (tape.quoted, tape.overnight, tape.intraday)
    )
    days_with_gaps = set(np.flatnonzero(~tape.quoted.all(axis=1)))
    arrivals = {}
    for day in range(len(tape.quoted) - 1):
        slot, phase = np.nonzero(rows == day)
        if len(slot):
            arrivals[day + 1] = slot, phase

    valid_nav = torch.ones((), device=device, dtype=torch.bool)
    for day, elapsed in enumerate(tape.days, start=1):
        cash = cash + value.clamp(max=0).sum(dim=-1) * (BORROW * int(elapsed) / 365)
        at_open = value * overnight[day]
        opening_nav = cash + at_open.sum(dim=-1)
        if day in arrivals:
            slot, phase = arrivals[day]
            changed = masks[slot, phase]
            pending[phase] = torch.where(changed[..., None], order[slot, phase], pending[phase])
            waiting[phase] |= changed
        execute = waiting
        if day in days_with_gaps:
            blocked = ~quoted[day]
            execute = (
                waiting
                & ~((pending != 0) & blocked).any(dim=-1)
                & ~(((at_open != 0) & blocked).any(dim=-1).any(dim=-1))
            )
        delta = torch.where(execute[..., None, None], opening_nav[..., None] * pending[..., None, :] - at_open, 0)
        notional = delta.abs().sum(dim=-1)
        turnover[day] = notional / opening_nav
        cash = cash - (delta.sum(dim=-1) + fee * notional)
        value = (at_open + delta) * intraday[day]
        closing_nav = cash + value.sum(dim=-1)
        valid_nav = valid_nav & ((opening_nav > 0) & (closing_nav > 0)).all()
        returns[day] = closing_nav / nav - 1
        nav = closing_nav
        waiting = waiting & ~execute
    good_returns = (torch.isfinite(returns) & (returns > -1)).all()
    good_turnover = (torch.isfinite(turnover) & (turnover >= 0)).all()
    if not (valid_nav & good_returns & good_turnover):
        raise ValueError("non-positive or invalid next-open wealth")
    return returns, turnover
