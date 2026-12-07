"""Strictly lagged residual PCA and discrete OU fits in batched float64 PyTorch."""

from __future__ import annotations

import math
from typing import Generic, NamedTuple, TypeVar

import torch

GK_WINDOW = 20
BATCH = 64
EPS = 1e-12
T = TypeVar("T")


class Fit(NamedTuple, Generic[T]):  # noqa: UP046 - the package also supports Python 3.11.
    score: T
    kappa: T
    half_life: T
    mu: T
    sigma_eq: T
    beta: T
    gk_vol: T
    eligible: T


def _remove_sectors(returns: torch.Tensor, active: torch.Tensor, sectors: torch.Tensor) -> torch.Tensor:
    members = active[:, :, None] * sectors
    factors = (returns @ members) / members.sum(dim=1, keepdim=True).clamp_min(1)
    # Empty or collinear sectors contribute no basis vector. This is the OLS projection
    # onto the span of the centered sector return series, not a regression on constant IDs.
    values, vectors = torch.linalg.eigh(factors.mT @ factors)
    nonzero = values > values[:, -1:] * EPS
    basis = (factors @ vectors) * torch.where(nonzero, values.clamp_min(EPS**2).rsqrt(), 0)[:, None]
    return returns - basis @ (basis.mT @ returns)


def fit_ou(
    residual: torch.Tensor, active: torch.Tensor, beta: torch.Tensor, vol: torch.Tensor, tau_max: float
) -> Fit[torch.Tensor]:
    """OLS on cumulative residual levels, continuous parameters from the exact AR(1) transition."""
    levels = residual.cumsum(dim=1)
    x, y = levels[:, :-1], levels[:, 1:]
    xbar, ybar = x.mean(dim=1), y.mean(dim=1)
    dx, dy = x - xbar[:, None], y - ybar[:, None]
    xx = dx.square().sum(dim=1)
    slope = (dx * dy).sum(dim=1) / xx.clamp_min(EPS**2)
    stationary = (slope > 0) & (slope < 1)
    # Use a harmless, strictly interior value on rejected rows so diagnostics stay finite.
    b = torch.where(stationary, slope, 0.5)
    kappa = -b.log()
    half_life = math.log(2) / kappa
    mu = (ybar - b * xbar) / (1 - b)
    sigma_eq = ((dy - b[:, None] * dx).square().mean(dim=1) / (1 - b.square())).sqrt()
    valid = active & stationary & (half_life <= tau_max) & (xx > EPS**2) & (sigma_eq > EPS)
    # Appendix A centers equilibrium means across admitted stocks before calculating the s-score.
    mu = torch.where(valid, mu, 0)
    centered_mu = mu - mu.sum(dim=1, keepdim=True) / valid.sum(dim=1, keepdim=True).clamp_min(1)
    score = (levels[:, -1] - centered_mu) / sigma_eq.clamp_min(EPS)
    moments = tuple(torch.where(valid, value, 0) for value in (score, kappa, half_life, mu, sigma_eq))
    return Fit(*moments, beta, vol, valid)


def _bar_stats(ohlc: torch.Tensor) -> tuple[torch.Tensor, torch.Tensor]:
    # Keep the elementary log evaluation on fixed-size tiles. CPU vector math may
    # otherwise use a different scalar tail on the last row of a truncated prefix.
    days, assets = ohlc.shape[:2]
    close = ohlc[..., 3]
    previous = torch.cat((close.new_full((1, assets), torch.nan), close[:-1]))
    padding = (-days) % BATCH
    returns, gk = [], []
    for bars, lag in zip(
        torch.nn.functional.pad(ohlc, (0, 0, 0, 0, 0, padding), value=1).split(BATCH),
        torch.nn.functional.pad(previous, (0, 0, 0, padding), value=1).split(BATCH),
        strict=True,
    ):
        open_, high, low, now = bars.unbind(dim=-1)
        returns.append((now / lag).log())
        gk.append(0.5 * (high / low).log().square() - (2 * math.log(2) - 1) * (now / open_).log().square())
    return torch.cat(returns)[1:days], torch.cat(gk)[:days].clamp_min(0)


@torch.no_grad()
def rolling_fits(
    ohlc: torch.Tensor,
    sectors: torch.Tensor,
    *,
    window: int,
    factors: tuple[int, ...],
    sector_plus: bool,
    tau_max: float,
) -> dict[int, Fit[torch.Tensor]]:
    """Fit each decision row t on returns t-W..t-1, requiring W+1 contiguous closes per name."""
    if (
        ohlc.ndim != 3
        or ohlc.shape[-1] != 4
        or ohlc.dtype != torch.float64
        or sectors.ndim != 2
        or sectors.shape[0] != ohlc.shape[1]
        or window < GK_WINDOW
        or not factors
        or not 0 < min(factors) <= max(factors) < window
        or tau_max <= 0
    ):
        raise ValueError("invalid residual PCA panel or fit parameters")
    days, assets = ohlc.shape[:2]
    warmup = min(window + 1, days)
    zero = ohlc.new_zeros((warmup, assets))
    prefix = Fit(zero, zero, zero, zero, zero, zero, zero, zero.bool())
    parts = {k: [prefix] for k in factors}
    if days == warmup:
        return {k: prefix for k in factors}

    returns, gk = _bar_stats(ohlc)
    history = returns.unfold(0, window, 1)[:-1].movedim(-1, 1)
    candles = gk.unfold(0, GK_WINDOW, 1)[warmup - GK_WINDOW : -1]
    for start in range(0, len(history), BATCH):
        raw = history[start : start + BATCH]
        ranges = candles[start : start + BATCH]
        count = len(raw)
        # Keep an identical batched linalg path when replayed on a shorter prefix.
        raw = torch.nn.functional.pad(raw, (0, 0, 0, 0, 0, BATCH - count)).contiguous()
        ranges = torch.nn.functional.pad(ranges, (0, 0, 0, 0, 0, BATCH - count)).contiguous()
        vol = ranges.mean(dim=-1).sqrt()
        active = raw.isfinite().all(dim=1) & vol.isfinite() & (vol > EPS)
        vol = torch.where(active, vol, 0)
        clean = torch.where(active[:, None], raw, 0)
        centered = clean - clean.mean(dim=1, keepdim=True)
        market = centered.sum(dim=2, keepdim=True) / active.sum(dim=1)[:, None, None].clamp_min(1)
        market_ss = market.square().sum(dim=1)
        beta = (centered * market).sum(dim=1) / market_ss.clamp_min(EPS**2)
        residual = _remove_sectors(centered, active, sectors) if sector_plus else centered

        std = residual.square().mean(dim=1).sqrt()
        standardized = torch.where(std[:, None] > EPS, residual / std.clamp_min(EPS)[:, None], 0)
        # The smaller time Gram has the same nonzero spectrum as the stock correlation
        # matrix. Its eigenvectors span the in-window eigenportfolio return series.
        values, vectors = torch.linalg.eigh(standardized @ standardized.mT)
        for k in factors:
            rank_ok = values[:, -k] > values[:, -1] * EPS
            basis = vectors[:, :, -k:]
            idiosyncratic = residual - basis @ (basis.mT @ residual)
            fit = fit_ou(idiosyncratic, active & rank_ok[:, None] & (market_ss > EPS**2), beta, vol, tau_max)
            parts[k].append(Fit(*(item[:count] for item in fit)))
    return {k: Fit(*(torch.cat(columns) for columns in zip(*chunks, strict=True))) for k, chunks in parts.items()}
