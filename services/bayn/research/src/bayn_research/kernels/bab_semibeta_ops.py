"""Batched, float64 ALPHA-34 signal and portfolio kernels for CPU and CUDA."""

from dataclasses import dataclass

import torch
from torch import Tensor

CORRELATION = 252
VOLATILITY = 126
OVERLAP = 5
MIN_HISTORY = 240
MIN_VOL_HISTORY = 120
MIN_SIGN_HISTORY = 30
FIRST_SIGNAL = CORRELATION + OVERLAP
EQUITY_GROSS = 0.75
MAX_VARIANCE_SHARE = 0.10
FEATURE_NAMES = ("beta", "downside", "upside", "skewness", "volatility")


@dataclass(frozen=True)
class Features:
    values: Tensor  # (session, stock, FEATURE_NAMES)
    cash_volatility: Tensor  # (session, 1); SHY volatility in dollars, for the risk cap


def _paired(x: Tensor, market: Tensor) -> tuple[Tensor, Tensor, Tensor, Tensor]:
    seen = x.isfinite() & market.isfinite()
    x, m = x.where(seen, 0), market.where(seen, 0)
    count = seen.sum(-1)
    size = count.clamp_min(1)
    xc = (x - (x.sum(-1) / size)[..., None]).where(seen, 0)
    mc = (m - (m.sum(-1) / size)[..., None]).where(seen, 0)
    return count, xc.square().sum(-1), mc.square().sum(-1), (xc * mc).sum(-1)


def _conditional_beta(x: Tensor, market: Tensor, sign: int) -> Tensor:
    seen = x.isfinite() & (sign * market > 0)
    xi, mi = x.where(seen, 0), market.where(seen, 0)
    return ((xi * mi).sum(-1) / mi.square().sum(-1)).where(seen.sum(-1) >= MIN_SIGN_HISTORY, torch.nan)


def rolling_features(close: Tensor) -> Features:
    """At index t use returns ending strictly before t. The final columns are SPY and SHY."""
    if close.ndim != 2 or close.shape[1] < 3 or close.dtype != torch.float64 or len(close) <= FIRST_SIGNAL:
        raise ValueError("expected a float64 close matrix with stocks, SPY, SHY and a full beta warm-up")

    # SHY is the financing numeraire, giving the cash position precisely zero modeled SPY beta.
    log_relative = (close[:, :-1] / close[:, -1:]).log()
    daily = (log_relative[1:] - log_relative[:-1]).expm1()
    complete = log_relative.isfinite().unfold(0, OVERLAP + 1, 1).all(-1)
    five_day = (log_relative[OVERLAP:] - log_relative[:-OVERLAP]).expm1().where(complete, torch.nan)
    cash = (close[1:, -1] / close[:-1, -1] - 1).unfold(0, VOLATILITY, 1)
    long = five_day.unfold(0, CORRELATION, 1)
    short = daily.unfold(0, VOLATILITY, 1)
    conditional = daily.unfold(0, CORRELATION, 1)
    values = [close.new_full((FIRST_SIGNAL, close.shape[1] - 2, len(FEATURE_NAMES)), torch.nan)]
    cash_vol = [close.new_full((FIRST_SIGNAL, 1), torch.nan)]
    # Bound intermediate memory on both devices. Every reduction is per date and per stock.
    for start in range(FIRST_SIGNAL, len(close), 64):
        stop = min(start + 64, len(close))
        corr = long[start - FIRST_SIGNAL : stop - FIRST_SIGNAL]
        vol = short[start - VOLATILITY - 1 : stop - VOLATILITY - 1]
        cond = conditional[start - CORRELATION - 1 : stop - CORRELATION - 1]
        n_corr, c_xx, c_mm, c_xm = _paired(corr[:, :-1], corr[:, -1:])
        n_vol, v_xx, v_mm, _ = _paired(vol[:, :-1], vol[:, -1:])
        estimate = 0.6 * (c_xm / (c_xx.sqrt() * c_mm.sqrt())) * (v_xx / v_mm).sqrt() + 0.4
        beta = estimate.where((n_corr >= MIN_HISTORY) & (n_vol >= MIN_VOL_HISTORY), torch.nan)
        downside = _conditional_beta(cond[:, :-1], cond[:, -1:], -1)
        upside = _conditional_beta(cond[:, :-1], cond[:, -1:], 1)
        residual = cond[:, :-1] - beta[..., None] * cond[:, -1:]
        seen = residual.isfinite()
        count = seen.sum(-1).clamp_min(1)
        centered = (residual - (residual.where(seen, 0).sum(-1) / count)[..., None]).where(seen, 0)
        skew = (centered.pow(3).sum(-1) / count) / (centered.square().sum(-1) / count).pow(1.5)
        volatility = (v_xx / (n_vol - 1)).sqrt().where(n_vol >= MIN_VOL_HISTORY, torch.nan)
        values.append(torch.stack((beta, downside, upside, skew, volatility), dim=-1))
        cash_vol.append(cash[start - VOLATILITY - 1 : stop - VOLATILITY - 1].std(-1, correction=1)[:, None])
    return Features(torch.cat(values), torch.cat(cash_vol))


def admitted(features: Features) -> Tensor:
    return features.values.isfinite().all(-1) & (features.values[..., 0] > 0) & (features.values[..., 4] > 0)


def _centered_ranks(scores: Tensor, eligible: Tensor) -> Tensor:
    order = torch.argsort(scores.where(eligible[..., None], torch.inf), dim=1, stable=True)
    ranks = torch.empty_like(order).scatter_(
        1, order, torch.arange(order.shape[1], device=order.device)[None, :, None].expand_as(order)
    )
    count = eligible.sum(1, keepdim=True)[..., None]
    return (2.0 * ranks.to(scores.dtype) / (count - 1).clamp_min(1) - 1).where(eligible[..., None] & (count >= 2), 0)


def _legs(weights: Tensor, exposure: Tensor) -> Tensor:
    long, short = weights.clamp_min(0), (-weights).clamp_min(0)
    long_beta = (long * exposure).sum(1, keepdim=True)
    short_beta = (short * exposure).sum(1, keepdim=True)
    return (long / long_beta.clamp_min(1e-30) - short / short_beta.clamp_min(1e-30)).where(
        (long_beta > 0) & (short_beta > 0), 0
    )


def risk_shares(weights: Tensor, features: Features) -> Tensor:
    # Include SHY's observed dollar volatility even though it is the beta numeraire.
    vol = features.values[..., 4].nan_to_num(nan=0, posinf=0, neginf=0)
    vol = torch.cat((vol, torch.zeros_like(features.cash_volatility), features.cash_volatility.nan_to_num()), dim=1)
    diagonal = (weights * vol[..., None]).square()
    return diagonal / diagonal.sum(1, keepdim=True).clamp_min(1e-30)


def portfolio_aims(
    features: Features,
    *,
    sector_columns: tuple[tuple[int, ...], ...] = (),
    exclude: tuple[int, ...] = (),
) -> Tensor:
    """Return (session, stock+SPY+SHY, signal) beta-neutral targets; sit out infeasible rows."""
    beta, down, up, skew, vol = features.values.unbind(-1)
    eligible = admitted(features)
    if exclude:
        eligible[:, list(exclude)] = False
    scores = torch.stack((-beta, down - up, -skew), dim=-1)
    beta = beta.where(eligible, 0)[..., None]
    inv_vol = vol.reciprocal().where(eligible, 0)[..., None]

    def signals(x: Tensor, ok: Tensor) -> Tensor:
        ranks = _centered_ranks(x, ok)
        return torch.stack((ranks[..., 0], ranks[..., 1], ranks.mean(-1)), dim=-1)

    if not sector_columns:
        # Unit-beta legs first; a common gross scale preserves their exact beta equality.
        weights = _legs(signals(scores, eligible) * inv_vol, beta)
    else:
        weights, hedge = torch.zeros_like(scores), torch.zeros_like(beta)
        for columns in sector_columns:
            ix = list(columns)
            raw = signals(scores[:, ix], eligible[:, ix]) * inv_vol[:, ix]
            weights[:, ix] = _legs(raw, torch.ones_like(beta[:, ix])) * (raw.abs().sum(1, keepdim=True) / 2)
            precision = inv_vol[:, ix].square()
            b = beta[:, ix]
            # Inverse-diagonal-risk projection inside each sector's dollar-neutral subspace.
            hedge[:, ix] = precision * (
                b - (b * precision).sum(1, keepdim=True) / precision.sum(1, keepdim=True).clamp_min(1e-30)
            )
        beta_variation = (hedge * beta).sum(1, keepdim=True)
        weights = (weights - hedge * (weights * beta).sum(1, keepdim=True) / beta_variation.clamp_min(1e-30)).where(
            beta_variation > 0, 0
        )

    gross = weights.abs().sum(1, keepdim=True)
    stocks = (weights * (EQUITY_GROSS / gross.clamp_min(1e-30))).where(gross > 1e-12, 0)
    spy = torch.zeros_like(gross)
    shy = torch.full_like(gross, 1 - EQUITY_GROSS)
    targets = torch.cat((stocks, spy, shy), dim=1)
    valid = (gross > 1e-12) & (risk_shares(targets, features).amax(1, keepdim=True) <= MAX_VARIANCE_SHARE)
    return targets.where(valid, 0)
