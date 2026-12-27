"""Float64 CUDA risk, exact-L1 turnover sizing and stationary bootstrap kernels."""

from __future__ import annotations

import math
from dataclasses import dataclass

import torch
from torch.nn import functional as F

LOOKBACK = 126
ANNUAL = 252
VOL_TARGET = 0.09
VOL_LIMIT = 0.10
VARIANCE_CAP = 0.10
TURNOVER_KAPPA = 0.005
ADMM_STEPS = 96
BOOTSTRAP_DRAWS = 20_000
BLOCK_LENGTH = 21


@dataclass(frozen=True)
class Risk:
    covariance: torch.Tensor
    beta: torch.Tensor
    eligible: torch.Tensor
    shrinkage: torch.Tensor


def ledoit_wolf(centered: torch.Tensor) -> tuple[torch.Tensor, torch.Tensor]:
    """Scaled-identity Ledoit-Wolf for centered, complete (possibly zero-imputed) innovations."""
    n, p = centered.shape[-2:]
    centered_t = centered.transpose(-1, -2)
    empirical = (centered_t @ centered) / n
    sq = centered.square()
    second = sq.sum(dim=-1).square().mean(dim=-1)
    cross = empirical.square().sum(dim=(-1, -2))
    mean = empirical.diagonal(dim1=-2, dim2=-1).mean(dim=-1)
    delta = (cross / p - mean.square()).clamp_min(0.0)
    beta = ((second - cross) / (p * n)).clamp_min(0.0)
    shrinkage = torch.where(delta > 0, (beta / delta).clamp_max(1), 0)
    identity = torch.eye(p, device=centered.device, dtype=centered.dtype)
    cov = empirical * (1 - shrinkage[..., None, None]) + identity * (mean * shrinkage)[..., None, None]
    return cov, shrinkage


def rolling_risk(closes: torch.Tensor) -> Risk:
    """Trailing sample includes today's completed close, never any future session."""
    n, p = closes.shape
    returns = torch.cat((torch.full_like(closes[:1], torch.nan), (closes[1:] / closes[:-1]).log()))
    market = torch.nanmean(returns, dim=-1)
    rolling = returns.unfold(0, LOOKBACK, 1).transpose(-1, -2)
    mv = market.unfold(0, LOOKBACK, 1)
    covariance = closes.new_zeros((n, p, p))
    beta = closes.new_zeros((n, p))
    eligible = torch.zeros((n, p), dtype=torch.bool, device=closes.device)
    coeff = closes.new_zeros(n)
    for i in range(0, len(rolling), 48):
        x, m = rolling[i : i + 48], mv[i : i + 48, :, None]
        available = torch.isfinite(x) & torch.isfinite(m)
        cnt = available.sum(dim=1).clamp_min(1)
        # Missing marks contribute zero centered innovations, not fabricated return observations.
        xdev = torch.where(available, x - x.nan_to_num().sum(1, keepdim=True) / cnt[:, None], 0)
        md = torch.where(available, m, 0)
        mdev = torch.where(available, md - md.sum(1, keepdim=True) / cnt[:, None], 0)
        market_risk = mdev.square().sum(1)
        bw = (xdev * mdev).sum(1) / market_risk.clamp_min(1e-16)
        w, rho = ledoit_wolf(xdev)
        sl = slice(i + LOOKBACK - 1, i + LOOKBACK - 1 + len(x))
        covariance[sl] = ANNUAL * w
        beta[sl] = bw
        eligible[sl] = (
            (cnt >= math.ceil(0.8 * LOOKBACK))
            & torch.isfinite(closes[sl])
            & (market_risk > 1e-16)
            & (xdev.square().sum(dim=1) > 1e-12)
        )
        coeff[sl] = rho
    return Risk(covariance, beta, eligible, coeff)


def projector(eligible: torch.Tensor, sector: torch.Tensor, beta: torch.Tensor) -> torch.Tensor:
    """The supported subspace orthogonal to each sector and residual market beta."""
    indicators = eligible[..., None] * F.one_hot(sector).to(beta.dtype)
    normal = indicators / indicators.square().sum(-2, keepdim=True).clamp_min(1).sqrt()
    p = torch.diag_embed(eligible.to(beta.dtype)) - normal @ normal.transpose(-1, -2)
    b = (p @ beta.unsqueeze(-1)).squeeze(-1)
    u = b / b.norm(dim=-1, keepdim=True).clamp_min(1e-12)
    u = torch.where(b.norm(dim=-1, keepdim=True) > 1e-10, u, 0)
    return p - u[..., None] * u[..., None, :]


def _dot(x, y):
    return (x * y).sum(dim=-1, keepdim=True)


def _apply(a, x):
    return (a @ x.unsqueeze(-1)).squeeze(-1)


def _l1_ball(v: torch.Tensor) -> torch.Tensor:
    abs_v = v.abs()
    ordered = abs_v.sort(dim=-1, descending=True).values
    i = torch.arange(1, v.shape[-1] + 1, device=v.device, dtype=v.dtype)
    threshold = ((ordered.cumsum(dim=-1) - 1) / i).amax(dim=-1, keepdim=True).clamp_min(0)
    return v.sign() * (abs_v - threshold).clamp_min(0)


def _soft(v, kappa):
    return v.sign() * (v.abs() - kappa).clamp_min(0)


def _rank_score(score, eligible):
    clean = torch.where(eligible, score, torch.inf)
    ranks = clean.argsort(stable=True).argsort(stable=True).to(dtype=score.dtype)
    # A constant cross-section has no ranking signal. Average true ties rather than index-ordering them.
    groups = clean.sort(stable=True).values
    k = torch.arange(groups.shape[-1], device=groups.device)
    start = torch.where(F.pad(groups[..., 1:] != groups[..., :-1], (1, 0), value=True), k, 0)
    end = torch.where(F.pad(groups[..., 1:] != groups[..., :-1], (0, 1), value=True), k, k[-1])
    average = (start.cummax(dim=-1).values + end.flip(-1).cummin(dim=-1).values.flip(-1)) / 2
    ranks = average.gather(-1, ranks.long()).to(score.dtype)
    return torch.where(eligible, (2 * ranks / (eligible.sum(-1, keepdim=True) - 1).clamp_min(1)) - 1, 0)


def _anchor(ranks, sigma, p, covariance):
    # The inner problem requires a diffuse, feasible anchor. Clipping in diagonal risk coordinates
    # before projection promotes breadth; never accept a fixed point still over the share cap.
    w = _apply(p, ranks / sigma)
    for _ in range(12):
        r = sigma * w
        cap = r.norm(dim=-1, keepdim=True) * math.sqrt(0.06)
        w = _apply(p, r.clamp(-cap, cap) / sigma)
    risk = (sigma * w).square()
    feasible = (risk.amax(dim=-1, keepdim=True) <= 0.070 * risk.sum(dim=-1, keepdim=True)) & (
        risk.sum(dim=-1, keepdim=True) > 1e-16
    )
    vol = _dot(w, _apply(covariance, w)).clamp_min(0.0).sqrt()
    scale = torch.minimum(
        (1 - 1e-10) / w.abs().sum(dim=-1, keepdim=True).clamp_min(1e-12),
        VOL_TARGET / vol.clamp_min(1e-12),
    )
    return torch.where(feasible, scale * w, 0)


def _feasible(w, anchor, cap, normal, floor, risk):
    # A deterministic bracket from the feasible anchor repairs only the residual of the fixed-budget solver.
    ray = w - anchor
    lo, hi = torch.zeros_like(floor), torch.ones_like(floor)
    for _ in range(25):
        middle = (lo + hi) / 2
        x = anchor + ray * middle
        good = (
            (x.abs().sum(-1, keepdim=True) <= 1)
            & (x.abs() <= cap).all(-1, keepdim=True)
            & (_dot(normal, x) >= floor)
            & (_apply(risk, x).norm(dim=-1, keepdim=True) <= 1)
        )
        lo, hi = torch.where(good, middle, lo), torch.where(good, hi, middle)
    return anchor + ray * lo, lo


def weights(
    scores: torch.Tensor,
    risk: Risk,
    sector: torch.Tensor,
    previous: torch.Tensor,
    *,
    admm: bool,
) -> tuple[torch.Tensor, dict[str, torch.Tensor]]:
    beta, cov = risk.beta, risk.covariance
    eligible = risk.eligible & torch.isfinite(scores)
    p = projector(eligible, sector, beta)
    ranks = _rank_score(scores, eligible)
    sigma = cov.diagonal(dim1=-2, dim2=-1).clamp_min(1e-8).sqrt()
    anchor = _anchor(ranks, sigma, p, cov)
    warm = anchor.abs().sum(-1, keepdim=True) > 0
    w, repair = anchor, torch.ones_like(warm, dtype=cov.dtype)
    residual = torch.zeros_like(repair)
    if admm:
        # In the cone <u,Dw> >= m and |D_i w_i| <= sqrt(.10)*m, where u is unit length,
        # ||Dw|| >= m. Its box and halfspace are a conservative convex inner bound on variance share.
        reference = anchor * sigma
        norm = reference.norm(dim=-1, keepdim=True)
        normal = reference / norm.clamp_min(1e-12) * sigma
        floor = 0.90 * norm
        cap = math.sqrt(VARIANCE_CAP) * floor / sigma
        identity = torch.eye(cov.shape[-1], device=cov.device, dtype=cov.dtype)
        covariance = cov + identity * 1e-8
        risk_root = torch.linalg.cholesky(covariance).transpose(-1, -2) / VOL_LIMIT
        proj_risk = risk_root @ p
        prof = 0.08 * ranks
        rho = 0.5
        # Four identity splits (turnover, gross, concentration box and halfspace) plus
        # one linear split for the volatility ball. Equality and support are exact in the w-update.
        lhs = 4 * rho * identity + (rho + 2 * VOL_LIMIT**2) * (proj_risk.transpose(-1, -2) @ proj_risk)
        chol = torch.linalg.cholesky(lhs)
        transfer = torch.cholesky_solve(p, chol)
        z = torch.stack((w, w, w, w, _apply(risk_root, w)), dim=0)
        dual = torch.zeros_like(z)
        for _ in range(ADMM_STEPS):
            rhs = z - dual
            w = _apply(transfer, prof + rho * (rhs[:4].sum(0) + _apply(risk_root.transpose(-1, -2), rhs[4])))
            transformed = _apply(risk_root, w)
            a = w.unsqueeze(0) + dual[:4]
            v = transformed + dual[4]
            z = torch.stack(
                (
                    previous + _soft(a[0] - previous, TURNOVER_KAPPA / rho),
                    _l1_ball(a[1]),
                    a[2].clamp(-cap, cap),
                    a[3] + normal * ((floor - _dot(normal, a[3])) / _dot(normal, normal).clamp_min(1e-12)).clamp_min(0),
                    v / v.norm(dim=-1, keepdim=True).clamp_min(1),
                ),
                dim=0,
            )
            gap = torch.cat((w[None].expand(4, *w.shape), transformed[None]), dim=0) - z
            dual += gap
        residual = gap.abs().amax(dim=(0, 2)).unsqueeze(-1)
        w, repair = _feasible(w, anchor, cap, normal, floor, risk_root)
    w = torch.where(warm & eligible, w, 0)
    variance = (w * sigma).square()
    share = variance.amax(-1) / variance.sum(-1).clamp_min(1e-30)
    vol = _dot(w, _apply(cov, w)).clamp_min(0.0).sqrt().squeeze(-1)
    sector_net = (w @ F.one_hot(sector).to(w.dtype)).abs().amax(-1)
    return w, {
        "gross": w.abs().sum(-1),
        "dollar_net": w.sum(-1).abs(),
        "sector_net": sector_net,
        "beta_net": (w * beta).sum(-1).abs(),
        "diagonal_variance_share": share,
        "forecast_vol": vol,
        "admm_primal_residual": residual.squeeze(-1),
        "admm_step_retained": repair.squeeze(-1),
    }


def stationary_indices(
    sessions: int,
    draws: int,
    expected_block: int,
    generator: torch.Generator,
) -> torch.Tensor:
    if not isinstance(draws, int) or draws < 1 or sessions < 2 or expected_block < 1:
        raise ValueError("invalid stationary bootstrap dimensions")
    grid = torch.arange(sessions, device=generator.device)
    restart = torch.rand((draws, sessions), device=generator.device, generator=generator) < 1 / expected_block
    start = torch.randint(sessions, (draws, sessions), device=generator.device, generator=generator)
    last = torch.where(restart, grid, 0).cummax(dim=-1).values
    return (start.gather(-1, last) + grid - last) % sessions


def bootstrap(differential: torch.Tensor) -> dict:
    """Joint bootstrap of trial/fee differentials; common indices retain their dependence."""
    if differential.device.type != "cuda" or differential.ndim != 3 or not torch.isfinite(differential).all().item():
        raise ValueError("ALPHA-39 bootstrap needs a finite CUDA trial by cost by session tensor")
    n = differential.shape[-1]
    mean = differential.mean(dim=-1)
    centered = differential - mean[..., None]
    size = 1 << (2 * n - 1).bit_length()
    spectrum = torch.fft.rfft(centered, n=size)
    autocov = torch.fft.irfft(spectrum.abs().square(), n=size)[..., :n] / n
    lag = torch.arange(1, n, dtype=differential.dtype, device=differential.device)
    decay = 1 - 1 / BLOCK_LENGTH
    kernel = (1 - lag / n) * decay**lag + (lag / n) * decay ** (n - lag)
    sd = (autocov[..., 0] + 2 * (autocov[..., 1:] @ kernel)).clamp_min(1e-18).sqrt()
    observed_rc = (mean * math.sqrt(n)).amax(dim=0)
    observed_spa = (mean * math.sqrt(n) / sd).amax(dim=0).clamp_min(0)
    poor = math.sqrt(2 * math.log(math.log(n)))
    consistent = torch.where(mean * math.sqrt(n) / sd < -poor, mean, 0)
    gen = torch.Generator(device=differential.device).manual_seed(39_020_000)
    counts = torch.zeros((2, differential.shape[1]), device=differential.device, dtype=torch.int64)
    sampled = []
    for offset in range(0, BOOTSTRAP_DRAWS, 128):
        idx = stationary_indices(n, min(128, BOOTSTRAP_DRAWS - offset), BLOCK_LENGTH, gen)
        boot = differential[..., idx].mean(dim=-1)
        sampled.append(boot)
        errors = boot - mean[..., None]
        rc = (errors * math.sqrt(n)).amax(dim=0)
        spa = ((errors + consistent[..., None]) * math.sqrt(n) / sd[..., None]).amax(dim=0).clamp_min(0)
        counts += torch.stack(((rc >= observed_rc[:, None]).sum(-1), (spa >= observed_spa[:, None]).sum(-1)))
    sample = torch.cat(sampled, dim=-1)
    quantiles = torch.tensor([0.025, 0.5, 0.975], device=sample.device, dtype=sample.dtype)
    return {
        "draws": BOOTSTRAP_DRAWS,
        "expected_block_sessions": BLOCK_LENGTH,
        "white_reality_check_pvalue": ((counts[0] + 1) / (BOOTSTRAP_DRAWS + 1)).tolist(),
        "hansen_spa_consistent_pvalue": ((counts[1] + 1) / (BOOTSTRAP_DRAWS + 1)).tolist(),
        "trial_marginal_annual_log_quantiles": torch.quantile(ANNUAL * sample, quantiles, dim=-1).tolist(),
    }
