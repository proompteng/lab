"""ALPHA-48 smooth policy objective and phase-local pre-trade netting."""

from dataclasses import dataclass

import numpy as np
import torch
from torch import nn

from bayn_research.experiments.alpha48_protocol import FIT_COSTS, MIXES, REGIMES
from bayn_research.models.alpha42_cuda import PolicyBank, aim, forecast_vol, gross_cap, interval, project, risk_gate
from bayn_research.models.alpha42_features import (
    CADENCE,
    INITIAL_EPOCHS,
    LEARNING_RATE,
    PURGE,
    REFIT_EPOCHS,
    REFIT_EVERY,
    SEEDS,
    TRAJECTORY,
    VOL_TARGET,
    WARMUP,
    WEIGHT_DECAY,
    Arm,
    training_trajectories,
)
from bayn_research.models.alpha45_cuda import Signals

SPEED_MIN, SPEED_SPAN = 0.20, 0.70
PRICE_ARMS = tuple(
    Arm(name, tug=name == "tug", residual=name == "residual", macro=False)
    for _ in REGIMES
    for name in ("residual", "tug")
)
POLICIES = len(PRICE_ARMS) * len(SEEDS)


def smooth_trade(raw, anchor, speed, basis, available):
    """The raw-to-trade Jacobian at fixed inputs is speed times the feasible projection."""
    return project(speed * (raw - anchor), basis, available)


def smooth_target(raw, previous, speed, basis, available, diagonal, history):
    anchor = project(previous, basis, available)
    weights = gross_cap(anchor + smooth_trade(raw, anchor, speed, basis, available))
    scale = (VOL_TARGET / forecast_vol(weights, history).clamp_min(1e-6)).clamp(max=1)
    return risk_gate(weights * scale[..., None], diagonal)


class SmoothPolicyBank(nn.Module):
    """Thirty independent ALPHA-42 networks; only the smooth speed is trained as execution state."""

    def __init__(self, device: torch.device):
        super().__init__()
        self.network = PolicyBank(0, device, arms=PRICE_ARMS, include_risk=True)
        # The shared network's forward never reads the ALPHA-42 execution-only parameter.
        self.network.log_tau.requires_grad_(False)

        def per_policy(values):
            return torch.tensor(values, dtype=torch.float32, device=device).repeat_interleave(2 * len(SEEDS))

        initial = per_policy([r.lambda0 for r in REGIMES])
        self.logit_speed = nn.Parameter(((initial - SPEED_MIN) / SPEED_SPAN).logit())
        self.register_buffer("pen_l1", per_policy([r.pen_l1 for r in REGIMES]))
        self.register_buffer("c2", per_policy([r.c2 for r in REGIMES]))

    def speed(self):
        return SPEED_MIN + SPEED_SPAN * self.logit_speed.sigmoid()

    def forward(self, signals: Signals, rows):
        available, basis = signals.available[rows], signals.basis[rows]
        scores = self.network(signals.x[rows], signals.macro[rows], available)
        return aim(scores / signals.diag[rows, None, :], available, basis, signals.history[rows])


def objective(log_daily, fees_paid, squared_changes, day_count, decision_count, pen_l1, c2):
    """One loss per policy; the two fee scenarios share decisions, not drifted holdings."""
    avg_log = log_daily.sum(dim=(0, 3)) / day_count
    returns = log_daily.expm1()
    mean = returns.sum(dim=(0, 3)) / day_count
    std = (returns.square().sum(dim=(0, 3)) / day_count - mean.square()).clamp_min(1e-8).sqrt()
    linear = fees_paid.sum(dim=0).mean(dim=-1) / day_count
    quadratic = squared_changes.sum(dim=0) / decision_count
    return (-avg_log - 0.01 * mean / std).mean(dim=-1) + pen_l1 * linear + c2 * quadratic


class PriceExperts:
    def __init__(self, signals: Signals):
        self.signals = signals
        self.bank = SmoothPolicyBank(signals.device)
        self.params = [p for p in self.bank.parameters() if p.requires_grad]
        self.fees = signals.tensor(np.asarray(FIT_COSTS, dtype=np.float32)) / 10_000
        self.optimizer = self.new_optimizer()
        self.warmup = None

    def new_optimizer(self):
        return torch.optim.AdamW(self.params, lr=LEARNING_RATE, weight_decay=WEIGHT_DECAY)

    def fit(self, mask, day, epochs, last=-1):
        s = self.signals
        groups = training_trajectories(s.stocks, s.host_available, mask, day)
        if not groups or groups[-1][-1] <= last:
            return 0, last
        active = s.tensor(np.arange(TRAJECTORY) < np.array([len(group) for group in groups])[:, None])
        padded = np.array([g + [g[0]] * (TRAJECTORY - len(g)) for g in groups])
        rows, reverse = np.unique(padded, return_inverse=True)
        remap = s.tensor(reverse.reshape(padded.shape))
        opens, closes, gaps = s.outcomes(np.stack((rows, rows + CADENCE), axis=1))
        count = sum(map(len, groups))
        for _ in range(epochs):
            self.optimizer.zero_grad(set_to_none=True)
            raw = self.bank(s, rows)
            previous = torch.zeros_like(raw[: len(groups)])
            held = previous.unsqueeze(2).expand(-1, -1, len(FIT_COSTS), -1)
            logs, linear, quadratic = [], [], []
            speed = self.bank.speed()[None, :, None]
            for step, dates in enumerate(padded.T):
                admitted = active[:, step, None]
                ix = remap[:, step]
                weights = smooth_target(
                    raw[ix], previous, speed, s.basis[dates], s.available[dates], s.diag[dates], s.history[dates]
                )
                daily, turnover, held = interval(weights, held, admitted, opens[ix], closes[ix], gaps[ix], self.fees)
                logs.append(daily * admitted[..., None, None])
                linear.append(turnover * self.fees * admitted[..., None])
                quadratic.append((weights - previous).square().sum(dim=-1) * admitted)
                previous = torch.where(admitted[..., None], weights, previous)
            loss = objective(
                torch.cat(logs),
                torch.cat(linear),
                torch.cat(quadratic),
                count * CADENCE,
                count,
                self.bank.pen_l1,
                self.bank.c2,
            )
            loss.sum().backward()
            norm = sum(p.grad.reshape(POLICIES, -1).square().sum(dim=-1) for p in self.params).sqrt()
            if not norm.isfinite().all():
                raise ValueError("nonfinite ALPHA-48 policy gradient")
            for p in self.params:
                p.grad.mul_(norm.clamp_min(1).reciprocal().reshape((-1,) + (1,) * (p.ndim - 1)))
            self.optimizer.step()
        return count, groups[-1][-1]

    def path(self, review_mask):
        end = len(self.signals.dates)
        if review_mask.dtype != np.bool_ or review_mask.shape != (end - WARMUP,):
            raise ValueError("use the ALPHA-42 review calendar's Boolean fit mask")
        fit_mask = np.r_[np.ones(WARMUP - PURGE, dtype=bool), np.zeros(PURGE, dtype=bool), review_mask]
        if self.warmup is None:
            count, last = self.fit(fit_mask, WARMUP, INITIAL_EPOCHS)
            if not count:
                raise ValueError("no mature, fully quoted warmup trajectory")
            self.warmup = (count, last, {k: v.detach().clone() for k, v in self.bank.state_dict().items()})
        count, last, state = self.warmup
        self.bank.load_state_dict(state)
        self.optimizer = self.new_optimizer()
        aims, speeds, refits = [], [], [count]
        for day in range(WARMUP, end, REFIT_EVERY):
            if day > WARMUP:
                count, last = self.fit(fit_mask, day, REFIT_EPOCHS, last)
                refits.append(count)
            stop = min(day + REFIT_EVERY, end)
            with torch.no_grad():
                aims.append(self.bank(self.signals, slice(day, stop)))
                speeds.append(self.bank.speed().expand(stop - day, -1))
        return torch.cat(aims), torch.cat(speeds), refits

    def checkpoint(self):
        return {name: p.detach().cpu().numpy() for name, p in self.bank.named_parameters() if p.requires_grad}


def net_aims(aims, speeds, xbrl, sec):
    """Seed-average within each price expert, then net four aims before any trade."""
    days, _, assets = aims.shape
    price = aims.reshape(days, len(REGIMES), 2, len(SEEDS), assets).mean(dim=3)
    speed = speeds.reshape(days, len(REGIMES), 2, len(SEEDS)).mean(dim=3)
    static = torch.stack((xbrl, sec), dim=1)[:, None].expand(-1, len(REGIMES), -1, -1)
    mix = aims.new_tensor(tuple(MIXES.values()))
    price_share = mix[:, :2] / mix[:, :2].sum(dim=1, keepdim=True)
    net = mix @ torch.cat((price, static), dim=2)
    control = speed @ price_share.T
    return net.flatten(1, 2), control.flatten(1, 2)


@dataclass(frozen=True)
class OrderPath:
    shadow: torch.Tensor
    review: torch.Tensor
    rows: np.ndarray
    orders: torch.Tensor
    active: torch.Tensor

    def replay_args(self):
        # The shared CUDA replay also accepts a seed/member axis; these books are ensembles.
        return self.rows, self.orders.unsqueeze(3), self.active.unsqueeze(3)


@torch.no_grad()
def order_path(signals, aims, speeds):
    """Build each native phase from cash, and phase zero's daily targets for canonical stress."""
    t, arms, assets = aims.shape
    rows = np.arange((t + CADENCE - 1) // CADENCE * CADENCE).reshape(-1, CADENCE)
    prior = aims.new_zeros((CADENCE, arms, assets))
    orders, shadows = [], []
    for block in rows:
        days = block.clip(max=t - 1)
        source = days + WARMUP
        risk = (signals.basis[source], signals.available[source], signals.diag[source], signals.history[source])
        control = speeds[days, :, None]
        orders.append(smooth_target(aims[days], prior, control, *risk))
        shadow = smooth_target(aims[days], prior[:1], control, *risk)
        shadow[0] = orders[-1][0]
        shadows.append(shadow)
        prior = orders[-1]
    # Widen and re-cap before strict canonical arithmetic (maximum gross tolerance 1e-12).
    shadow = gross_cap(torch.cat(shadows)[:t].double())
    native = gross_cap(torch.stack(orders).double())
    active = aims.new_tensor(rows < t - 1, dtype=torch.bool)[..., None].expand(-1, -1, arms)
    review = aims.new_zeros((t, arms), dtype=torch.bool)
    review[rows[:, 0][rows[:, 0] < t - 1]] = True
    return OrderPath(shadow, review, rows, native, active)
