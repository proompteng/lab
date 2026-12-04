"""Float64 causal covariance, projected ADMM and stationary-bootstrap kernels for ALPHA-35."""

from __future__ import annotations

import math
from dataclasses import dataclass

import torch
from torch import Tensor

WINDOW = 252
MIN_QUOTES = 240
GAMMA = 4.0
TURNOVER_PENALTY = 0.00025
ALPHA_SCALE = 0.016
VOL_TARGET = 0.09
MAX_VARIANCE_SHARE = 0.10
RHO = 0.12
ADMM_STEPS = 128
CONCENTRATED_STEPS = 192
RIDGE = 1e-8


def ledoit_wolf(centered: Tensor, eligible: Tensor) -> tuple[Tensor, Tensor]:
    """Identity-target LW, with availability fixed before estimating shrinkage."""
    x = centered * eligible.unsqueeze(-2)
    obs = x.shape[-2]
    width = eligible.sum(dim=-1).clamp_min(1)
    empirical = x.mT @ x / obs
    mu = empirical.diagonal(dim1=-2, dim2=-1).sum(dim=-1) / width
    target = torch.diag_embed(eligible * mu.unsqueeze(-1))
    delta = (empirical - target).square().sum(dim=(-2, -1))
    beta = (x.square().sum(dim=-1).square().mean(dim=-1) - empirical.square().sum(dim=(-2, -1))) / obs
    shrinkage = torch.where(delta > 0, beta / delta, 0.0).clamp(0, 1)
    return empirical + shrinkage[..., None, None] * (target - empirical), shrinkage


def rank(values: Tensor, eligible: Tensor) -> Tensor:
    """Centered midranks, with tied values handled together and missing observations neutral."""
    valid = torch.isfinite(values) & eligible
    ordered, order = torch.sort(torch.where(valid, values, torch.inf), dim=-1, stable=True)
    position = torch.arange(values.shape[-1], device=values.device).expand_as(order)
    starts = torch.cat((torch.ones_like(valid[..., :1]), ordered[..., 1:] != ordered[..., :-1]), dim=-1)
    ends = torch.cat((starts[..., 1:], torch.ones_like(starts[..., :1])), dim=-1)
    first = torch.cummax(torch.where(starts, position, 0), dim=-1).values
    last = torch.cummin(torch.where(ends, position, position[..., -1:]).flip((-1,)), dim=-1).values.flip((-1,))
    count = valid.sum(dim=-1, keepdim=True)
    centered = (first + last).to(values.dtype) / (count - 1).clamp_min(1) - 1
    return torch.where(valid & (count > 1), centered.scatter(-1, order, centered), 0.0)


@dataclass(frozen=True)
class Risk:
    covariance: Tensor
    beta: Tensor
    eligible: Tensor
    projector: Tensor
    shrinkage: Tensor


def market_risk(closes: Tensor, market: Tensor, days: Tensor, groups: Tensor, has_signal: Tensor) -> Risk:
    """Estimate from 252 close-to-close returns through each signal date, not the execution open."""
    start = days[..., None] - WINDOW + torch.arange(WINDOW, device=days.device)
    r = closes[start + 1] / closes[start] - 1
    observed = torch.isfinite(r)
    safe = torch.where(observed, r, 0.0)
    mean = safe.sum(dim=-2, keepdim=True) / observed.sum(dim=-2, keepdim=True).clamp_min(1)
    centered = torch.where(observed, r - mean, 0.0)
    eligible = (
        (observed.sum(dim=-2) >= MIN_QUOTES)
        & torch.isfinite(closes[days])
        & (centered.square().sum(dim=-2) > 0)
        & has_signal
    )
    # Fewer than 11 names cannot satisfy the strict interior of the diagonal variance ceiling.
    eligible = eligible & (eligible.sum(dim=-1, keepdim=True) >= 11)
    m = market[start + 1] / market[start] - 1
    m = (m - m.mean(dim=-1, keepdim=True)).unsqueeze(-1)
    beta = ((m * centered).sum(dim=-2) / m.square().sum(dim=-2).clamp_min(1e-14)) * eligible
    covariance, shrinkage = ledoit_wolf(centered, eligible)
    covariance = covariance * 252 + RIDGE * torch.eye(closes.shape[-1], dtype=closes.dtype, device=closes.device)

    design = groups.unsqueeze(0) * eligible.unsqueeze(-1)
    norm = design.square().sum(dim=-2, keepdim=True).sqrt().clamp_min(1.0)
    sector_basis = design / norm
    # Disjoint sector indicators span the intercept; remove beta's component in that span first.
    sector_projection = torch.diag_embed(eligible.to(closes.dtype)) - sector_basis @ sector_basis.mT
    orthogonal_beta = (sector_projection @ beta[..., None]).squeeze(-1)
    length = torch.linalg.vector_norm(orthogonal_beta, dim=-1, keepdim=True)
    b = torch.where(length > 1e-12, orthogonal_beta / length, 0.0)
    projector = sector_projection - b[..., None] * b[..., None, :]
    return Risk(covariance, beta, eligible, projector, shrinkage)


def variance_share(w: Tensor, diagonal: Tensor) -> Tensor:
    contribution = w.square() * diagonal[..., None, :]
    total = contribution.sum(dim=-1)
    return torch.where(total > 0, contribution.amax(dim=-1) / total, 0.0)


def project_concentration(values: Tensor, eligible: Tensor, *, limit: float) -> Tensor:
    """Exact Euclidean projection onto the diagonal-risk cone in risk units.

    For a fixed norm, the best direction has the input signs, with magnitudes proportional
    to the sorted input except for components saturated at sqrt(limit). Then fit its norm.
    """
    cap = math.sqrt(limit)
    choices = math.floor(1 / limit) + 1
    magnitudes = torch.where(eligible, values.abs(), 0.0)
    order = torch.argsort(torch.where(eligible, magnitudes, -1.0), dim=-1, descending=True, stable=True)
    ordered = magnitudes.gather(-1, order)
    valid = eligible.expand_as(values).gather(-1, order)
    positions = torch.arange(values.shape[-1], device=values.device)
    saturated = positions[: min(choices, values.shape[-1])]
    tail_sq = ordered.square().flip((-1,)).cumsum(dim=-1).flip((-1,))
    # On zero-padded names the norm has a zero subgradient, not sqrt'(0).
    tail = torch.where(tail_sq > 0, torch.where(tail_sq > 0, tail_sq, 1).sqrt(), 0)
    remaining = (1 - limit * saturated.to(values.dtype)).sqrt()
    peak = ordered[..., : len(saturated)] * remaining
    fits = peak <= cap * tail[..., : len(saturated)]
    amount = fits.int().argmax(dim=-1, keepdim=True)
    scale = remaining[amount]
    length = tail.gather(-1, amount)
    linear = ordered * scale / length.clamp_min(torch.finfo(values.dtype).tiny)
    uniform = scale / (valid.sum(dim=-1, keepdim=True) - amount).clamp_min(1).to(values.dtype).sqrt()
    direction = torch.where(positions < amount, cap, torch.where(length > 0, linear, uniform)) * valid
    projected = direction * (ordered * direction).sum(dim=-1, keepdim=True)
    signed = projected.scatter(-1, order, projected) * torch.where(values < 0, -1.0, 1.0)
    return torch.where(eligible.sum(dim=-1, keepdim=True) >= math.ceil(1 / limit), signed, 0.0)


def _gross_ball(x: Tensor) -> Tensor:
    ordered = x.abs().sort(dim=-1, descending=True).values
    n = torch.arange(1, x.shape[-1] + 1, device=x.device)
    threshold = ((ordered.cumsum(dim=-1) - 1) / n).amax(dim=-1, keepdim=True).clamp_min(0)
    return _soft(x, threshold)


def _soft(x: Tensor, threshold: float | Tensor) -> Tensor:
    return x.sign() * (x.abs() - threshold).clamp_min(0)


def _size(w: Tensor, cov: Tensor, *, expand: bool) -> Tensor:
    gross = w.abs().sum(dim=-1, keepdim=True)
    vol = ((w @ cov) * w).sum(dim=-1, keepdim=True).clamp_min(0).sqrt()
    floor = torch.finfo(w.dtype).tiny
    factor = torch.minimum(1 / gross.clamp_min(floor), VOL_TARGET / vol.clamp_min(floor))
    return w * (factor.clamp_max(1.0) if not expand else factor)


def _repair(w: Tensor, risk: Risk) -> Tensor:
    d = risk.covariance.diagonal(dim1=-2, dim2=-1)
    root = d.sqrt().unsqueeze(-2)
    violating = variance_share(w, d) > MAX_VARIANCE_SHARE
    if bool(violating.any()):
        reference = w
        for _ in range(32):
            w = (project_concentration(w * root, risk.eligible.unsqueeze(-2), limit=0.098) / root) @ risk.projector
        w = torch.where(violating[..., None], w, reference)
    return w


def rank_control(scores: Tensor, risk: Risk) -> Tensor:
    return _size(_repair(scores @ risk.projector, risk), risk.covariance, expand=True)


def _projected_inverse(h: Tensor, p: Tensor, eye: Tensor) -> Tensor:
    # The identity on the orthogonal complement makes this positive definite.
    # Use the SPD factorization: CUDA 13's batched LU can lack a kernel on Colab's T4.
    system = p @ h @ p + eye - p
    factor = torch.linalg.cholesky_ex((system + system.mT) / 2, check_errors=True).L
    return torch.cholesky_solve(p, factor) @ p


def _admm(
    alpha: Tensor, prev: Tensor, risk: Risk, *, concentration: bool, initial: Tensor
) -> tuple[Tensor, Tensor | None]:
    cov, p = risk.covariance, risk.projector
    eye = torch.eye(p.shape[-1], dtype=p.dtype, device=p.device)
    # Rows are portfolios. For z = w L, ||z|| is the annualized volatility.
    root = torch.linalg.cholesky_ex(cov).L
    d = cov.diagonal(dim1=-2, dim2=-1)
    risk_units = (d / d.mean(dim=-1, keepdim=True)).sqrt().unsqueeze(-2)
    h = (GAMMA + RHO) * cov + 2 * RHO * eye
    if concentration:
        h = h + RHO * torch.diag_embed(risk_units.squeeze(-2).square())
    operator = _projected_inverse(h, p, eye)
    w = z_trade = z_gross = initial
    z_vol = initial @ root
    z_risk = initial * risk_units
    u_trade, u_gross, u_vol, u_risk = (torch.zeros_like(w) for _ in range(4))
    for _ in range(CONCENTRATED_STEPS if concentration else ADMM_STEPS):
        rhs = z_trade - u_trade + z_gross - u_gross + (z_vol - u_vol) @ root.mT
        if concentration:
            rhs = rhs + (z_risk - u_risk) * risk_units
        w = (alpha + RHO * rhs) @ operator
        z_trade = prev + _soft(w + u_trade - prev, TURNOVER_PENALTY / RHO)
        z_gross = _gross_ball(w + u_gross)
        vol = w @ root
        v = vol + u_vol
        z_vol = v * (VOL_TARGET / v.norm(dim=-1, keepdim=True).clamp_min(VOL_TARGET))
        u_trade = u_trade + w - z_trade
        u_gross = u_gross + w - z_gross
        u_vol = u_vol + vol - z_vol
        if concentration:
            r = w * risk_units
            z_risk = project_concentration(r + u_risk, risk.eligible.unsqueeze(-2), limit=0.0998)
            u_risk = u_risk + r - z_risk
    if concentration:
        return w, None

    # A feasible dual bound on the original objective, even when the relaxed solution is not feasible.
    trade = (RHO * u_trade).clamp(-TURNOVER_PENALTY, TURNOVER_PENALTY)
    gross, vol = RHO * u_gross, RHO * u_vol
    linear = alpha - trade - gross - vol @ root.mT
    inverse = _projected_inverse(GAMMA * cov, p, eye)
    upper = (
        0.5 * ((linear @ inverse) * linear).sum(dim=-1)
        + (trade * prev).sum(dim=-1)
        + gross.abs().amax(dim=-1)
        + VOL_TARGET * vol.norm(dim=-1)
    )
    return w, upper


def optimize(scores: Tensor, prev: Tensor, risk: Risk) -> tuple[Tensor, Tensor, Tensor]:
    d = risk.covariance.diagonal(dim1=-2, dim2=-1)
    alpha = ALPHA_SCALE * scores * (d.sqrt().unsqueeze(-2) / 0.35)
    relaxed, upper = _admm(alpha, prev, risk, concentration=False, initial=prev)
    binds = variance_share(relaxed, d) > MAX_VARIANCE_SHARE
    w = relaxed
    if bool(binds.any()):
        constrained, _ = _admm(alpha, prev, risk, concentration=True, initial=relaxed)
        w = torch.where(binds[..., None], constrained, relaxed)
    w = _size(_repair(w, risk), risk.covariance, expand=False)
    achieved = (alpha * w - TURNOVER_PENALTY * (w - prev).abs()).sum(dim=-1)
    achieved = achieved - GAMMA / 2 * ((w @ risk.covariance) * w).sum(dim=-1)
    return w, (upper - achieved).clamp_min(0), binds


def stationary_indices(n: int, draws: int, block: int, generator: torch.Generator) -> Tensor:
    """Circular Politis-Romano index paths; use the same path for every trial and comparator."""
    device = generator.device
    position = torch.arange(n, device=device)
    starts = torch.randint(n, (draws, n), device=device, generator=generator)
    restart = torch.rand((draws, n), device=device, generator=generator) < 1 / block
    restart[:, 0] = True
    last = torch.cummax(torch.where(restart, position, 0), dim=1).values
    return (starts.gather(1, last) + position - last) % n


def bootstrap(
    returns: Tensor, benchmark: Tensor, *, draws: int, block: int, seed: int, batch: int = 256
) -> dict[str, Tensor]:
    """Stationary intervals and synchronized White RC / Hansen consistent SPA for mean return lift."""
    n = len(returns)
    diff = returns - benchmark[:, None]
    means = diff.mean(dim=0)
    centered = diff - means
    # Hansen's circular stationary-bootstrap long-run variance estimator.
    lags = torch.arange(1, n, device=returns.device, dtype=returns.dtype)
    decay = 1 - 1 / block
    taper = (1 - lags / n) * decay**lags + (lags / n) * decay ** (n - lags)
    freq = torch.fft.rfft(centered, dim=0)
    autocov = torch.fft.irfft(freq.abs().square(), n=n, dim=0) / n
    omega = (autocov[0] + (autocov[1:] * taper[:, None]).sum(dim=0)).clamp_min(1e-24).sqrt()
    z = math.sqrt(n) * means / omega
    poor = z < -math.sqrt(2 * math.log(math.log(n)))
    spa_center = torch.where(poor, 0.0, means)
    observed_rc = means.max()
    observed_spa = z.max().clamp_min(0.0)
    rc = torch.zeros((), dtype=torch.int64, device=returns.device)
    spa = torch.zeros_like(rc)
    g = torch.Generator(device=returns.device).manual_seed(seed)
    sharpes, drawdowns = [], []
    for start in range(0, draws, batch):
        ix = stationary_indices(n, min(batch, draws - start), block, g)
        samples = returns[ix]
        diff_means = diff[ix].mean(dim=1)
        rc += ((diff_means - means).amax(dim=-1) >= observed_rc).sum()
        spa += ((math.sqrt(n) * (diff_means - spa_center) / omega).amax(dim=-1).clamp_min(0) >= observed_spa).sum()
        sharpes.append(annualized_sharpe(samples, dim=1))
        log_nav = torch.log1p(samples).cumsum(dim=1)
        high = log_nav.cummax(dim=1).values.clamp_min(0)
        drawdowns.append((-torch.expm1(log_nav - high)).amax(dim=1))
    quantiles = torch.tensor([0.05, 0.50, 0.95], dtype=returns.dtype, device=returns.device)
    return {
        "white_rc_p": (rc + 1).to(returns.dtype) / (draws + 1),
        "hansen_spa_p": (spa + 1).to(returns.dtype) / (draws + 1),
        "long_run_std": omega,
        "sharpe_quantiles": torch.quantile(torch.cat(sharpes), quantiles, dim=0),
        "max_drawdown_quantiles": torch.quantile(torch.cat(drawdowns), quantiles, dim=0),
    }


def annualized_sharpe(returns: Tensor, *, dim: int) -> Tensor:
    mean, std = returns.mean(dim=dim), returns.std(dim=dim, correction=1)
    return torch.where(std > 0, math.sqrt(252) * mean / std, torch.nan)
