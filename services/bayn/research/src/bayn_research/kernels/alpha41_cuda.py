"""Causal CUDA-only model fitting and neutral L1 portfolio control for ALPHA-41."""

from __future__ import annotations

import math
from dataclasses import dataclass

import numpy as np
import torch
from torch import Tensor, nn

from bayn_research.experiments.alpha41_spec import (
    AIM_TURNOVER_BUDGET,
    BATCH_WINDOWS,
    BORROW,
    DIAGONAL_RISK_LIMIT,
    HIDDEN,
    MIXES,
    REFIT,
    RISK_MINIMUM,
    SEEDS,
    TRAIN_STEPS,
    WARMUP,
    Control,
    Trial,
    training_origins,
)
from bayn_research.kernels import alpha35_cuda as shared


def require_cuda() -> torch.device:
    if not torch.cuda.is_available():
        raise RuntimeError("ALPHA-41 requires live CUDA; CPU model fitting and sweeps are disabled")
    return torch.device("cuda")


def neutral(w: Tensor, mask: Tensor, beta_unit: Tensor, sectors: Tensor) -> Tensor:
    z = torch.where(mask, w, 0.0)
    counts = mask.to(w.dtype) @ sectors
    z = (z - ((z @ sectors) / counts.clamp_min(1)) @ sectors.T) * mask
    return z - (z * beta_unit).sum(dim=-1, keepdim=True) * beta_unit


def residual_beta(beta: Tensor, mask: Tensor, sectors: Tensor) -> Tensor:
    w = neutral(beta, mask, torch.zeros_like(beta), sectors)
    return w / torch.linalg.vector_norm(w, dim=-1, keepdim=True).clamp_min(1e-12)


def causal_decay(x: Tensor, half_life: int) -> Tensor:
    t = torch.arange(len(x), device=x.device, dtype=x.dtype)
    lag = t[:, None] - t
    kernel = torch.where(lag >= 0, torch.exp2(-lag.clamp_min(0) / half_life), 0.0)
    return (kernel @ x.reshape(len(t), -1)).reshape_as(x)


def rolling_sum(x: Tensor, width: int) -> Tensor:
    return torch.nn.functional.pad(x.T, (width - 1, 0)).unfold(-1, width, 1).sum(dim=-1).T


@dataclass(frozen=True)
class Market:
    dates: np.ndarray
    opens: Tensor
    closes: Tensor
    sectors: Tensor
    eligible: dict[str, Tensor]
    beta_unit: dict[str, Tensor]
    beta: Tensor
    covariance: Tensor
    features: dict[str, Tensor]


def build_market(data: dict[str, np.ndarray]) -> Market:
    device = require_cuda()

    def load(name):
        return torch.as_tensor(data[name], device=device, dtype=torch.float64)

    bars = load("bars")
    opens, high, _, closes, volume, _ = bars.unbind(dim=-1)
    market = load("spy")
    sectors = torch.eye(11, device=device, dtype=bars.dtype)[torch.as_tensor(data["sector_ids"], device=device)]
    eligible, beta, cov, idio = [], [], [], []
    for start in range(RISK_MINIMUM, len(bars), 64):
        t = torch.arange(start, min(len(bars), start + 64), device=device)
        risk = shared.market_risk(closes, market, t, sectors, torch.ones_like(closes[t], dtype=torch.bool))
        indices = t[:, None] - RISK_MINIMUM + torch.arange(RISK_MINIMUM, device=device)
        r = closes[indices + 1] / closes[indices] - 1
        r_m = market[indices + 1] / market[indices] - 1
        residual = r - r_m[..., None] * risk.beta[:, None, :]
        obs = torch.isfinite(residual)
        n = obs.sum(dim=1).clamp_min(2)
        mean = residual.nan_to_num().sum(dim=1) / n
        err = torch.where(obs, residual - mean.unsqueeze(1), 0.0)
        idio.append((err.square().sum(dim=1) / (n - 1) * 252).sqrt())
        eligible.append(risk.eligible)
        beta.append(risk.beta)
        cov.append(risk.covariance)

    def collect(items):
        return torch.cat((items[0].new_zeros((RISK_MINIMUM, *items[0].shape[1:])), *items), dim=0)

    eligible, beta, cov, idio = map(collect, (eligible, beta, cov, idio))
    adv = rolling_sum((closes * volume).nan_to_num(), 20) / rolling_sum(
        torch.isfinite(volume).to(volume.dtype), 20
    ).clamp_min(1)
    scaled = torch.where(adv > 0, load("insiders")[..., -1] / adv.clamp_min(1.0), 0.0)
    flow = torch.stack([(500 * causal_decay(scaled, half)).asinh().clamp(-6, 6) for half in (60, 126)], dim=-1)
    peak = torch.nn.functional.pad(high.nan_to_num().T, (251, 0)).unfold(-1, 252, 1).amax(dim=-1).T
    distance = (closes / peak.clamp_min(1e-12) - 1).nan_to_num().clamp(-1, 0)
    clusters = load("insiders")[..., :3].log1p()
    insider = torch.cat(
        (clusters, flow, flow * distance[..., None], flow * (idio[..., None] / 0.25).clamp_max(4)), dim=-1
    )
    events = load("events")
    event_inputs = causal_decay(events, 20).log1p()
    allowed = eligible & (rolling_sum(events[..., 3], 20) == 0)
    rank = shared.rank(load("quality").mT, allowed[:, None, :]).mT
    features = dict(
        zip(
            MIXES,
            (
                insider.to(torch.float32),
                torch.cat((insider, event_inputs), dim=-1).to(torch.float32),
                torch.cat((insider, event_inputs, rank), dim=-1).to(torch.float32),
            ),
            strict=True,
        )
    )
    masks = dict(zip(MIXES, (eligible, allowed, allowed), strict=True))
    return Market(
        data["dates"],
        opens,
        closes,
        sectors,
        masks,
        {mix: residual_beta(beta, mask, sectors) for mix, mask in masks.items()},
        beta,
        cov,
        features,
    )


@dataclass(frozen=True)
class Labels:
    returns: Tensor
    good: np.ndarray
    elapsed: Tensor


def next_open_labels(open_prices: Tensor, dates: np.ndarray, horizon: int, eligible: Tensor) -> Labels:
    count = len(dates) - horizon - 1
    ratios = open_prices[horizon + 1 :] / open_prices[1 : count + 1] - 1
    observations = torch.isfinite(open_prices[1:]).T.unfold(-1, horizon + 1, 1)
    valid = observations.all(dim=-1).T
    usable = ~(eligible[:count] & ~valid).any(dim=-1)
    elapsed = (dates[horizon + 1 :].astype("datetime64[D]") - dates[1 : count + 1].astype("datetime64[D]")).astype(int)
    return Labels(
        torch.where(valid, ratios, 0.0), usable.cpu().numpy(), torch.as_tensor(elapsed, device=open_prices.device)
    )


class ResidualMLP(nn.Module):
    def __init__(self, width: int, rngs: list[torch.Generator]) -> None:
        super().__init__()

        def parameters(m, n):
            initial = [torch.randn((m, n), generator=g, device=g.device) * (0.12 / math.sqrt(m)) for g in rngs]
            return nn.Parameter(torch.stack(initial))

        self.first = parameters(width, HIDDEN)
        self.second = parameters(HIDDEN, 1)
        self.linear = parameters(width, 1)

    def forward(self, features: Tensor) -> Tensor:
        shape = features.shape
        slab = features.reshape(len(SEEDS), -1, shape[-1])
        values = torch.bmm(torch.nn.functional.silu(slab @ self.first), self.second) + slab @ self.linear
        return values.reshape(shape[:-1])


def soft(x: Tensor, amount: float) -> Tensor:
    return x.sign() * (x.abs() - amount).clamp_min(0)


def gross_bound(w: Tensor, limit: float = 1.0) -> Tensor:
    return w * (limit / w.abs().sum(dim=-1, keepdim=True).clamp_min(limit))


def gp_delta(aim: Tensor, previous: Tensor, arm: Control) -> Tensor:
    return arm.speed * soft(aim - previous, arm.deadband)


def train_mlp(
    features: Tensor,
    mask: Tensor,
    beta: Tensor,
    sectors: Tensor,
    labels: Labels,
    origins: np.ndarray,
    arm: Control,
) -> ResidualMLP:
    device = require_cuda()
    rngs = [torch.Generator(device=device).manual_seed(s) for s in SEEDS]
    model = ResidualMLP(features.shape[-1], rngs)
    optimizer = torch.optim.Adam(model.parameters(), lr=0.018, weight_decay=0.005)
    origins = origins[np.logical_and.reduce([labels.good[origins + i * arm.cadence] for i in range(3)])]
    if len(origins) < BATCH_WINDOWS:
        raise ValueError("Insufficient fully quoted, mature portfolio training windows")
    candidates = torch.as_tensor(origins, device=device)
    offsets = torch.arange(3, device=device) * arm.cadence
    for _ in range(TRAIN_STEPS):
        samples = torch.stack(
            [torch.randint(len(candidates), (BATCH_WINDOWS,), generator=g, device=device) for g in rngs]
        )
        ix = candidates[samples][..., None] + offsets
        m = mask[ix]
        b = beta[ix]
        scores = model(features[ix])
        aims = neutral(scores, m, b, sectors)
        # The bounded score-to-capital map keeps optimization gradients near small scores.
        aims = gross_bound(0.35 * aims, 0.85)
        previous = torch.zeros_like(aims[:, :, 0])
        ys = labels.returns[ix].to(features.dtype)
        day_counts = labels.elapsed[ix].to(features.dtype)
        net = []
        for j in range(3):
            old_neutral = neutral(previous, m[:, :, j], b[:, :, j], sectors)
            step = neutral(gp_delta(aims[:, :, j], old_neutral, arm), m[:, :, j], b[:, :, j], sectors)
            budget = AIM_TURNOVER_BUDGET * arm.cadence / 252
            w = gross_bound(old_neutral + gross_bound(step, budget), 0.85)
            cost = 0.0005 * (w - previous).abs().sum(dim=-1)
            borrow = -w.clamp_max(0).sum(dim=-1) * (BORROW * day_counts[:, :, j] / 365)
            net.append((w * ys[:, :, j]).sum(dim=-1) - cost - borrow)
            previous = w
        log_wealth = torch.log1p(torch.stack(net, dim=-1).clamp_min(-0.90))
        loss = -log_wealth.mean()
        optimizer.zero_grad(set_to_none=True)
        loss.backward()
        optimizer.step()
    return model


class Arm:
    def __init__(self, market: Market, trial: Trial) -> None:
        self.market, self.trial = market, trial
        self.mask = market.eligible[trial.mix]
        self.beta = market.beta_unit[trial.mix]
        features = market.features[trial.mix]
        self.features = features
        self.labels = next_open_labels(market.opens, market.dates, trial.control.cadence, self.mask)
        self.fits = {}
        if trial.model == "ridge":
            n = len(self.labels.returns)
            sx = neutral(
                features[:n].mT, self.mask[:n, None], self.beta[:n, None].float(), market.sectors.float()
            ).mT.double()
            sy = neutral(self.labels.returns, self.mask[:n], self.beta[:n], market.sectors)
            size = self.mask[:n].sum(dim=-1, keepdim=True).clamp_min(1)
            self.gram = (sx.mT @ sx) / size[:, None, :]
            self.xy = (sx.mT @ sy[..., None]).squeeze(-1) / size
            self.resample = torch.stack(
                [
                    0.25
                    + torch.rand(
                        n,
                        device=features.device,
                        dtype=torch.float64,
                        generator=torch.Generator(device=features.device).manual_seed(seed),
                    )
                    for seed in SEEDS
                ]
            )

    def _ridge(self, rows: np.ndarray, start: int, stop: int) -> Tensor:
        rows = rows[self.labels.good[rows]]
        if len(rows) < 64:
            raise ValueError("Insufficient fully quoted, mature ridge observations")
        ix = torch.as_tensor(rows, device=self.features.device)
        sampled = self.resample[:, ix]
        mass = sampled.sum(dim=-1)[:, None, None]
        width = self.features.shape[-1]
        gram = (sampled @ self.gram[ix].reshape(len(ix), -1)).reshape(len(SEEDS), width, width) / mass
        gram = (gram + gram.mT) / 2 + 0.025 * torch.eye(width, device=gram.device, dtype=gram.dtype)
        rhs = (sampled @ self.xy[ix])[..., None] / mass
        coef = torch.cholesky_solve(rhs, torch.linalg.cholesky(gram))
        return (self.features[start:stop].double().unsqueeze(0) @ coef.unsqueeze(1)).squeeze(-1)

    def scores(self, fits: list[np.ndarray]) -> Tensor:
        """Fit each distinct past-mask prefix once; never inspect future mask membership."""
        n = len(self.market.dates)
        outputs = torch.zeros(
            (n - WARMUP, len(fits), self.features.shape[1]), device=self.features.device, dtype=torch.float64
        )
        step = self.trial.control.cadence
        ridge = self.trial.model == "ridge"
        for start in range(WARMUP, n, REFIT):
            stop = min(n, start + REFIT)
            fresh = {}
            for j, fit in enumerate(fits):
                rows = training_origins(fit, start, step, periods=1 if ridge else 3)
                key = rows.tobytes()
                if key not in fresh:
                    if ridge:
                        scores = self._ridge(rows, start, stop)
                    else:
                        model = train_mlp(
                            self.features,
                            self.mask,
                            self.beta.float(),
                            self.market.sectors.float(),
                            self.labels,
                            rows,
                            self.trial.control,
                        )
                        with torch.no_grad():
                            scores = model(self.features[start:stop].expand(len(SEEDS), -1, -1, -1)).double()
                    fresh[key] = scores.mean(dim=0)
                outputs[start - WARMUP : stop - WARMUP, j] = fresh[key]
            self.fits[start] = len(fresh)
        if not torch.isfinite(outputs).all():
            raise ValueError("Nonfinite CUDA model scores")
        return outputs


def sized_vol(w: Tensor, risk: Tensor) -> Tensor:
    return ((w @ risk) * w).sum(dim=-1, keepdim=True).clamp_min(0).sqrt()


def _risk_repair(w: Tensor, mask: Tensor, beta: Tensor, sectors: Tensor, root: Tensor) -> tuple[Tensor, Tensor]:
    def share(weights):
        v = (weights * root).square()
        return v.amax(dim=-1, keepdim=True) / v.sum(dim=-1, keepdim=True).clamp_min(1e-24)

    hits = share(w) > DIAGONAL_RISK_LIMIT
    if bool(hits.any()):
        reference = w
        for _ in range(10):
            w = neutral(shared.project_concentration(w * root, mask, limit=0.095) / root, mask, beta, sectors)
        w = torch.where(hits, w, reference)
    blocked = share(w) > DIAGONAL_RISK_LIMIT + 1e-9
    # The capped neutral book can be infeasible when too few names are available.
    return torch.where(blocked, 0.0, w), blocked.squeeze(-1)


def feasible_target(
    w: Tensor, mask: Tensor, beta: Tensor, sectors: Tensor, covariance: Tensor, root: Tensor, vol: float
) -> tuple[Tensor, Tensor]:
    w, abstain = _risk_repair(w, mask, beta, sectors, root)
    # The diagonal-risk projection can increase dollar L1. Scale the repaired
    # book, not its input; scaling preserves neutrality and relative risk shares.
    scale = (vol / sized_vol(w, covariance).clamp_min(1e-12)).clamp_max(1.0)
    return gross_bound(w * scale), abstain


def target_weights(arm: Arm, scores: Tensor) -> tuple[Tensor, Tensor, dict]:
    """Keep a stateful scheduled book and a shadow target at every close for phase tests."""
    market, settings = arm.market, arm.trial.control
    risk = market.covariance[WARMUP:]
    mask, beta = arm.mask[WARMUP:, None], arm.beta[WARMUP:, None]
    sectors = market.sectors
    root = risk.diagonal(dim1=-2, dim2=-1).clamp_min(1e-12).sqrt().unsqueeze(1)
    z = neutral(scores, mask, beta, sectors)
    z = z / z.square().mean(dim=-1, keepdim=True).clamp_min(1e-24).sqrt()
    raw = neutral(z.tanh() * z.abs().clamp_max(3), mask, beta, sectors)
    raw, aim_blocked = _risk_repair(raw, mask, beta, sectors, root)
    scale = torch.minimum(
        1 / raw.abs().sum(-1, keepdim=True).clamp_min(1e-12),
        settings.annual_vol / sized_vol(raw, risk).clamp_min(1e-12),
    )
    aim = raw * scale
    previous = torch.zeros_like(aim[0:1])
    weights = torch.zeros_like(aim)
    rejected = torch.zeros_like(aim_blocked)
    cadence = settings.cadence
    budget = AIM_TURNOVER_BUDGET * cadence / 252

    def move(before, start, stop):
        m, b = mask[start:stop], beta[start:stop]
        anchor = neutral(before.expand(stop - start, -1, -1), m, b, sectors)
        delta = gp_delta(aim[start:stop], anchor, settings)
        # Time-varying beta may invalidate yesterday's basis. Always repair before publishing an order.
        w = gross_bound(anchor + gross_bound(neutral(delta, m, b, sectors), budget))
        return feasible_target(w, m, b, sectors, risk[start:stop], root[start:stop], settings.annual_vol)

    for t in range(0, len(scores), cadence):
        end = min(len(scores), t + cadence)
        previous, rejected[t : t + 1] = move(previous, t, t + 1)
        weights[t : t + 1] = previous
        if t + 1 < end:
            weights[t + 1 : end], rejected[t + 1 : end] = move(previous, t + 1, end)

    review = torch.arange(len(scores), device=scores.device) % cadence == 0
    selected, observed = weights[review], risk[review]
    amount = selected.abs().sum(dim=-1)
    max_gross = float(weights.abs().sum(dim=-1).max())
    if not torch.isfinite(weights).all() or max_gross > 1 + 1e-12:
        raise ValueError(f"Invalid scheduled or shadow gross after the final feasibility repair: {max_gross!r}")
    exposures = (selected * market.beta[WARMUP:][review, None]).sum(dim=-1)
    variance_share = shared.variance_share(selected, observed.diagonal(dim1=-2, dim2=-1))
    diagnostic = {
        "max_gross": max_gross,
        "max_dollar_residual": float(selected.sum(dim=-1).abs().max()),
        "max_sector_residual": float((selected @ sectors).abs().max()),
        "max_spy_beta_residual": float(exposures.abs().max()),
        "max_diagonal_variance_share": float(variance_share.max()),
        "median_forecast_annual_volatility": float(sized_vol(selected[:, :1], observed).median()),
        "noncash_scheduled_events_by_fit": (amount > 0).sum(dim=0).tolist(),
        "risk_abstentions": int((aim_blocked | rejected)[review].sum()),
        "fit_counts": arm.fits,
    }
    if any(diagnostic[k] > 1e-9 for k in ("max_dollar_residual", "max_sector_residual", "max_spy_beta_residual")):
        raise ValueError("Portfolio neutralization failed")
    return weights.transpose(0, 1).contiguous(), review, diagnostic
