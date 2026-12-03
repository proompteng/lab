"""Banked CUDA policy, constrained aim and differentiable next-open training for ALPHA-42."""

import io
import math
from hashlib import sha256
from pathlib import Path

import numpy as np
import torch
from torch import nn

from bayn_research.models.alpha42_features import (
    ARMS,
    BORROW,
    CADENCE,
    COSTS,
    GROSS_LIMIT,
    INITIAL_EPOCHS,
    LEARNING_RATE,
    MAX_DIAGONAL_SHARE,
    PURGE,
    REFIT_EPOCHS,
    REFIT_EVERY,
    RESIDUAL_NAMES,
    RISK_NAMES,
    SEEDS,
    TRAJECTORY,
    TUG_NAMES,
    VOL_TARGET,
    WARMUP,
    WEIGHT_DECAY,
    WIDTH,
    Arm,
    Features,
    training_trajectories,
)

N_POLICIES = len(ARMS) * len(SEEDS)


def soft_threshold(delta, tau):
    return delta.sign() * (delta.abs() - tau).relu()


def project(weights, basis, available):
    weights = weights * available[:, None, :]
    return weights - (weights @ basis.transpose(-1, -2)) @ basis


def gross_cap(weights):
    return weights / (weights.abs().sum(dim=-1, keepdim=True) / GROSS_LIMIT).clamp(min=1)


def risk_share(weights, diagonal):
    variance = (weights * diagonal[:, None, :]).square()
    return variance.amax(dim=-1) / variance.sum(dim=-1).clamp(min=1e-20)


def risk_gate(weights, diagonal):
    # Reject rather than distort a concentrated book. Breaching the bound never increases risk.
    return torch.where((risk_share(weights, diagonal) <= MAX_DIAGONAL_SHARE).unsqueeze(-1), weights, 0)


def forecast_vol(weights, history):
    return (weights @ history.transpose(-1, -2)).std(dim=-1, correction=0) * math.sqrt(252)


def aim(scores, available, basis, history):
    weights = project(scores, basis, available)
    weights = weights / weights.abs().sum(dim=-1, keepdim=True).clamp(min=1e-8)
    vol = forecast_vol(weights, history).clamp(min=1e-6)
    return weights * (VOL_TARGET / vol).clamp(max=GROSS_LIMIT).unsqueeze(-1)


def target(raw, previous, basis, available, diagonal, history, tau):
    # Beta/eligibility can change between decisions. Only the forced correction to the
    # existing book is exempt from the proximal deadband; the alpha trade is projected
    # into the same nullspace, so shrinkage cannot reintroduce sector or market exposure.
    anchor = project(previous, basis, available)
    trade = project(soft_threshold(raw - anchor, tau), basis, available)
    weights = gross_cap(anchor + trade)
    vol = forecast_vol(weights, history).clamp(min=1e-6)
    return risk_gate(weights * (VOL_TARGET / vol).clamp(max=1).unsqueeze(-1), diagonal)


def trades(weights, previous):
    # Ignore floating-point noise from reprojecting an already feasible book.
    return (weights - previous).abs().amax(dim=-1) > 1e-6


class PolicyBank(nn.Module):
    def __init__(
        self,
        n_macro: int | None,
        device: torch.device,
        *,
        arms: tuple[Arm, ...] = ARMS,
        include_risk: bool = True,
        feature_masks: tuple[tuple[bool, ...], ...] | None = None,
        seeds=SEEDS,
        width=WIDTH,
    ):
        super().__init__()
        if device.type != "cuda":
            raise ValueError("ALPHA-42 policy initialization and training require CUDA")
        shapes = self._configure(n_macro, device, arms, include_risk, feature_masks, seeds, width)
        generators = [torch.Generator(device=device).manual_seed(seed) for seed in seeds]

        for name, shape in shapes.items():
            if not shape:
                setattr(self, name, nn.Parameter(torch.zeros(self.n_policies, device=device)))
                continue
            fan_in, fan_out = shape
            radius = 1 / math.sqrt(max(1, fan_in))
            bank = torch.stack(
                [
                    torch.empty(fan_in, fan_out, device=device).uniform_(-radius, radius, generator=generator)
                    for generator in generators
                ]
            )
            setattr(self, name, nn.Parameter(bank.repeat(len(arms), 1, 1)))

    def _configure(self, n_macro, device, arms, include_risk, feature_masks, seeds, width):
        self.width = width
        self.n_policies = len(arms) * len(seeds)
        if feature_masks is None:
            feature_masks = tuple(
                (include_risk,) * len(RISK_NAMES) + (arm.tug,) * len(TUG_NAMES) + (arm.residual,) * len(RESIDUAL_NAMES)
                for arm in arms
            )
        self.register_buffer(
            "feature_mask",
            torch.tensor(
                [mask for mask in feature_masks for _ in seeds],
                device=device,
            ),
        )
        self.register_buffer("macro_mask", torch.tensor([arm.macro for arm in arms for _ in seeds], device=device))
        self.register_buffer(
            "tau0", torch.tensor([arm.initial_tau_bp / 10_000 for arm in arms for _ in seeds], device=device)
        )
        self.register_buffer(
            "penalty", torch.tensor([arm.extra_cost_penalty for arm in arms for _ in seeds], device=device)
        )
        # ALPHA-45 keeps its zero-width parameter; ALPHA-46 omits it from checkpoints.
        if n_macro is None:
            self.regime = None
        return {
            "embed": (len(feature_masks[0]), width),
            "attention": (width, 1),
            **({"regime": (n_macro, width)} if n_macro is not None else {}),
            "gate": (width, width),
            "residual": (width, width),
            "score": (width, 1),
            "log_tau": (),
        }

    def tau(self):
        return (self.tau0 * self.log_tau.clamp(-1.4, 1.4).exp())[None, :, None]

    def forward(self, stock, macro, available):
        steps, assets, _ = stock.shape
        # Grouped linear layers compute the bank in parallel; no mixing between arm/seed states.
        embed = self.embed * self.feature_mask[..., None]
        h = (stock.flatten(0, 1) @ embed).reshape(self.n_policies, steps, assets, self.width).tanh()

        def across_asset(x, param):
            return (x.flatten(1, 2) @ param).reshape(self.n_policies, steps, assets, -1)

        logits = across_asset(h, self.attention).masked_fill(~available[None, :, :, None], -1e4)
        context = (h * logits.softmax(dim=2)).sum(dim=2, keepdim=True)
        u = h + context
        if self.regime is not None:
            regime = (macro @ self.regime) * self.macro_mask[:, None, None]
            u = u + regime[:, :, None, :]
        h = h + across_asset(u, self.gate).sigmoid() * across_asset(u, self.residual).tanh()
        return across_asset(h, self.score).squeeze(-1).transpose(0, 1).contiguous()


class FrozenPolicyBank(PolicyBank):
    """Read a digest-bound, macro-free PolicyBank checkpoint without constructing trainable parameters."""

    def __init__(self, path: Path, digest: str, device: torch.device, *, arms: tuple[Arm, ...]):
        nn.Module.__init__(self)
        raw = path.read_bytes()
        if sha256(raw).hexdigest() != digest:
            raise ValueError("frozen PolicyBank checkpoint SHA-256 mismatch")
        shapes = self._configure(None, device, arms, True, None, SEEDS, WIDTH)
        with np.load(io.BytesIO(raw), allow_pickle=False) as checkpoint:
            if len(checkpoint.files) != len(shapes) or set(checkpoint.files) != shapes.keys():
                raise ValueError("unexpected frozen PolicyBank checkpoint members")
            for name, shape in shapes.items():
                values = checkpoint[name]
                if (
                    values.shape != (self.n_policies, *shape)
                    or values.dtype != np.float32
                    or not np.isfinite(values).all()
                ):
                    raise ValueError(f"invalid frozen PolicyBank checkpoint tensor: {name}")
                self.register_buffer(name, torch.as_tensor(values, device=device))
        self.eval()

    def train(self, mode: bool = True):
        if mode:
            raise ValueError("frozen PolicyBank is inference-only")
        return super().train(mode)

    @torch.no_grad()
    def forward(self, stock, macro, available):
        return super().forward(stock, macro, available)


class CudaFitter:
    def __init__(
        self,
        data: Features,
        stocks: np.ndarray,
        dates: np.ndarray,
        device: torch.device,
        *,
        arms=ARMS,
        cadence=CADENCE,
        model: nn.Module | None = None,
        warmup=WARMUP,
    ):
        if device.type != "cuda":
            raise ValueError("ALPHA-42 policy training requires CUDA")
        self.cadence = cadence
        self.warmup = warmup
        self.device = device
        self.dates, self.stocks, self.host_available = dates, stocks, data.available
        self.stock = torch.as_tensor(data.stocks, device=device)
        self.macro = torch.as_tensor(data.macro, device=device)
        self.available = torch.as_tensor(data.available, device=device)
        self.basis = torch.as_tensor(data.basis, dtype=torch.float32, device=device)
        self.history = torch.as_tensor(np.ascontiguousarray(data.risk_history), device=device)
        self.diagonal = torch.as_tensor(data.diagonal_vol, device=device)
        self.fees = torch.tensor(COSTS, device=device, dtype=torch.float32) / 10_000
        self.model = PolicyBank(self.macro.shape[1] or None, device, arms=arms) if model is None else model
        self.optimizer = self.new_optimizer()
        self.initial_state = None
        self.last_initial_count = 0
        self.last_warmup_decision = None

    def new_optimizer(self):
        return torch.optim.AdamW(self.model.parameters(), lr=LEARNING_RATE, weight_decay=WEIGHT_DECAY)

    def desired(self, index):
        available = self.available[index]
        scores = self.model(self.stock[index], self.macro[index], available)
        return aim(scores / self.diagonal[index][:, None, :], available, self.basis[index], self.history[index])

    def step(self, loss):
        loss.sum().backward()
        gradients = [p.grad for p in self.model.parameters()]
        norm = sum(g.reshape(self.model.n_policies, -1).square().sum(dim=-1) for g in gradients).sqrt()
        if not norm.isfinite().all():
            raise ValueError("Nonfinite CUDA portfolio objective gradient")
        for gradient in gradients:
            gradient.mul_(norm.clamp(min=1).reciprocal().reshape((-1,) + (1,) * (gradient.ndim - 1)))
        self.optimizer.step()

    def fit(self, fits, day, epochs, after=None):
        groups = training_trajectories(self.stocks, self.host_available, fits, day, cadence=self.cadence)
        if not groups or (after is not None and groups[-1][-1] <= after):
            return 0, after
        valid = np.array([[i < len(group) for i in range(TRAJECTORY)] for group in groups])
        decisions = np.array([group + [group[0]] * (TRAJECTORY - len(group)) for group in groups])
        flat, inverse = np.unique(decisions, return_inverse=True)
        inverse = torch.as_tensor(inverse.reshape(decisions.shape), device=self.device)
        active = torch.as_tensor(valid.T.copy(), device=self.device)
        rel, closers, gap = self.outcomes(flat)
        # All padded spans start on a genuine admitted interval but contribute no loss.
        count = int(valid.sum()) * self.cadence
        for _ in range(epochs):
            self.optimizer.zero_grad(set_to_none=True)
            raw = self.desired(flat)
            previous = torch.zeros_like(raw[: len(groups)])
            opening_weights = previous[:, :, None, :].expand(-1, -1, len(COSTS), -1)
            increments, turnover = [], []
            for step, day_indices in enumerate(decisions.T):
                index = inverse[:, step]
                w = target(
                    raw[index],
                    previous,
                    self.basis[day_indices],
                    self.available[day_indices],
                    self.diagonal[day_indices],
                    self.history[day_indices],
                    self.model.tau(),
                )
                trade = trades(w, previous)
                daily, fee_turnover, opening_weights = interval(
                    w, opening_weights, trade, rel[index], closers[index], gap[index], self.fees
                )
                previous = torch.where(trade[..., None], w, previous)
                increments.append(daily * active[step, :, None, None, None])
                turnover.append(fee_turnover * active[step, :, None, None])
            log_daily = torch.cat(increments, dim=0)
            average = log_daily.sum(dim=(0, 3)) / count
            returns = log_daily.expm1()
            mean_return = returns.sum(dim=(0, 3)) / count
            vol = ((returns.square().sum(dim=(0, 3)) / count) - mean_return.square()).clamp(min=1e-8).sqrt()
            friction = (torch.cat(turnover).sum(dim=0) * self.fees).mean(dim=-1) / count
            loss = (-average - 0.01 * mean_return / vol).mean(dim=-1) + self.model.penalty * friction
            self.step(loss)
        return int(valid.sum()), groups[-1][-1]

    def outcomes(self, selected):
        """Mature full-notional, drift-aware open-to-open objective labels for fully quoted trajectories."""
        index = selected[:, None] + np.arange(1, self.cadence + 2)
        prices = self.stocks[index]
        first = prices[:, :1, :, 0]
        close = prices[:, :-1, :, 3]
        openings = prices[:, 1:, :, 0]

        def ratios(marks):
            return np.divide(
                marks, first, out=np.ones_like(marks), where=np.isfinite(marks) & np.isfinite(first)
            ).astype(np.float32)

        gaps = np.diff(self.dates[index].astype("datetime64[D]"), axis=1).astype(np.float32)
        return tuple(torch.as_tensor(x, device=self.device) for x in (ratios(openings), ratios(close), gaps))

    def reset_warmup(self, review_mask):
        fits = np.r_[np.ones(self.warmup - PURGE, dtype=bool), np.zeros(PURGE, dtype=bool), review_mask]
        if self.initial_state is None:
            self.last_initial_count, self.last_warmup_decision = self.fit(fits, self.warmup, INITIAL_EPOCHS)
            if not self.last_initial_count:
                raise ValueError("CUDA training requires a nonempty causal warmup")
            self.initial_state = {name: value.detach().clone() for name, value in self.model.state_dict().items()}
        else:
            self.model.load_state_dict(self.initial_state)
        # Each fold starts from the same deterministic warmup. No optimizer or outcomes cross folds.
        self.optimizer = self.new_optimizer()
        return fits, self.last_warmup_decision

    def evaluation_segments(self, review_mask):
        fits, last = self.reset_warmup(review_mask)
        for day in range(self.warmup, len(self.dates), REFIT_EVERY):
            count = 0
            if day > self.warmup:
                count, last = self.fit(fits, day, REFIT_EPOCHS, after=last)
            yield day, min(day + REFIT_EVERY, len(self.dates)), count


class CudaBook(CudaFitter):
    def path(self, review_mask, *, detail=False):
        n = len(self.dates)
        aims = torch.empty((n - WARMUP, N_POLICIES, self.stock.shape[1]), dtype=torch.float32, device=self.device)
        rebalance = torch.zeros((n - WARMUP, N_POLICIES), dtype=torch.bool, device=self.device)
        previous = torch.zeros_like(aims[:1])
        refits = []
        for day, end, count in self.evaluation_segments(review_mask):
            if day > WARMUP:
                refits.append(count)
            with torch.no_grad():
                raw = self.desired(slice(day, end))
                tau = self.model.tau()
                for step in range(day, end, CADENCE):
                    index = slice(step, min(step + CADENCE, end))
                    out = slice(index.start - WARMUP, index.stop - WARMUP)
                    local = slice(index.start - day, index.stop - day)
                    w = target(
                        raw[local],
                        previous,
                        self.basis[index],
                        self.available[index],
                        self.diagonal[index],
                        self.history[index],
                        tau,
                    )
                    execute = trades(w[0], previous[0])
                    previous = torch.where(execute[None, :, None], w[:1], previous)
                    aims[out] = w
                    rebalance[out.start] = execute
        with torch.no_grad():
            grouped = aims.reshape(len(aims), len(ARMS), len(SEEDS), self.stock.shape[1])
            ensemble = risk_gate(grouped.mean(dim=2), self.diagonal[WARMUP:])
            # Ensembles also honor the physical no-retrade rule after averaging policy proposals.
            mask = torch.zeros_like(rebalance.reshape(len(aims), len(ARMS), len(SEEDS))[:, :, 0])
            held = torch.zeros_like(ensemble[0])
            for i in range(0, len(ensemble), CADENCE):
                change = trades(ensemble[i], held)
                mask[i] = change
                held = torch.where(change[:, None], ensemble[i], held)
            if not detail:
                return to_targets(ensemble), mask.cpu().numpy(), None
            active = (ensemble.abs().sum(dim=-1) > 0)[:, 0]
            checkpoint = {name: tensor.detach().cpu().numpy() for name, tensor in self.model.named_parameters()}
            diag = self.diagonal[WARMUP:]
            metrics = {
                "max_diagonal_share": risk_share(ensemble, diag).amax().item(),
                "max_sector_or_beta_basis_residual": (ensemble @ self.basis[WARMUP:].transpose(-1, -2))
                .abs()
                .amax()
                .item(),
                "max_dollar_residual": ensemble.sum(dim=-1).abs().amax().item(),
                "primary_active_ex_ante_vol": (
                    forecast_vol(ensemble, self.history[WARMUP:])[active, 0].mean().item() if active.any() else None
                ),
                "training_warmup_decisions": self.last_initial_count,
                "refit_training_decisions": refits,
                "final_tau_bp": (self.model.tau().flatten() * 10_000).tolist(),
            }
        return (
            to_targets(ensemble),
            mask.cpu().numpy(),
            (to_targets(aims), rebalance.cpu().numpy(), checkpoint, metrics),
        )


def to_targets(values):
    # The canonical replay validates the gross limit in float64 to 1e-12.
    weights = values.detach().cpu().numpy().astype(np.float64)
    return weights / np.maximum(1, np.abs(weights).sum(axis=-1, keepdims=True) / GROSS_LIMIT)


def interval(weights, prior, execute, opens, closes, calendar_gap, fees):
    """Differentiable open-to-open book, including return drift, proportional fees and calendar borrow."""
    target = torch.where(execute[..., None, None], weights[:, :, None, :], prior)
    turnover = (target - prior).abs().sum(dim=-1)
    fee = turnover * fees
    mtm = target @ (opens - 1).transpose(-1, -2)[:, None]
    short = (-target.clamp(max=0)) @ closes.transpose(-1, -2)[:, None]
    borrow = (short * calendar_gap[:, None, None, :] * BORROW / 365).cumsum(dim=-1)
    wealth = 1 + mtm - fee[..., None] - borrow
    log_wealth = wealth.log()
    log_returns = torch.cat((log_wealth[..., :1], log_wealth.diff(dim=-1)), dim=-1)
    next_open = target * opens[:, None, None, -1, :] / wealth[..., -1, None]
    return log_returns, turnover, next_open
