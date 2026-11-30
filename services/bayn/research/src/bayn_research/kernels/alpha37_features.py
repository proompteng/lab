"""Trailing market state and cross-sectional characteristic kernels in PyTorch."""

from __future__ import annotations

import math
from dataclasses import dataclass

import torch
from torch import Tensor

MACRO_WINDOW = RISK_WINDOW = 63
LOOKBACK = MACRO_WINDOW + RISK_WINDOW
CHARACTERISTICS = (
    "mom21",
    "mom63",
    "mom126",
    "mom252_ex21",
    "rev5",
    "rev10",
    "vol21",
    "vol63",
    "beta_down",
    "beta_up",
    "residual_skew",
    "amihud",
    "volume_level",
    "volume_trend",
    "gk_ratio",
    "overnight",
    "intraday",
    "downside_vol",
    "upside_vol",
    "residual_vol",
    "high252",
    "drawdown63",
    "sue_roa",
    "sequential_roa",
    "gross_profit_to_assets",
    "sloan_accruals",
)


@dataclass(frozen=True)
class MarketState:
    characteristics: Tensor
    macro_windows: Tensor
    beta: Tensor
    variance: Tensor
    eligible: Tensor


def shift(x: Tensor, lag: int, fill: float = math.nan) -> Tensor:
    return torch.cat((torch.full_like(x[:lag], fill), x[:-lag])) if lag else x


def trailing(x: Tensor, width: int, reduction) -> Tensor:
    if len(x) < width:
        return torch.full_like(x, math.nan)
    return torch.cat((torch.full_like(x[: width - 1], math.nan), reduction(x.unfold(0, width, 1))))


def trailing_mean(x: Tensor, width: int) -> Tensor:
    return trailing(x, width, lambda w: w.mean(-1))


def log_returns(price: Tensor) -> Tensor:
    return (price / shift(price, 1)).log()


def _lstsq_statistics(stock: Tensor, market: Tensor):
    # Do not regress on or size a stock with any missing close inside its risk window.
    if len(stock) < RISK_WINDOW:
        return (*[torch.full_like(stock, math.nan) for _ in range(5)], torch.full_like(market, math.nan))
    y, x = stock.unfold(0, RISK_WINDOW, 1), market.unfold(0, RISK_WINDOW, 1).unsqueeze(1)
    ym, xm = y - y.mean(-1, keepdim=True), x - x.mean(-1, keepdim=True)
    covariance = (xm * ym).sum(-1)
    variance = xm.square().sum(-1)
    beta = covariance / variance.clamp_min(1e-12)
    residual = ym - beta.unsqueeze(-1) * xm
    residual_vol = residual.square().mean(-1).sqrt()
    skew = residual.pow(3).mean(-1) / residual_vol.clamp_min(1e-8).pow(3)

    def semibeta(negative: bool):
        side = x < 0 if negative else x > 0
        return torch.where(side, ym * xm, 0).sum(-1) / torch.where(side, xm.square(), 0).sum(-1).clamp_min(1e-12)

    vol = ym.square().sum(-1).sqrt()
    eligible = torch.isfinite(beta) & (vol > 0) & (variance > 1e-12)
    z = torch.where(eligible[..., None], ym / vol.clamp_min(1e-12).unsqueeze(-1), 0.0)
    count = eligible.sum(1)
    pairwise = (z.sum(1).square().sum(-1) - z.square().sum((1, 2))) / (count * (count - 1)).clamp_min(1)

    def pad(a):
        return torch.cat((a.new_full((RISK_WINDOW - 1, *a.shape[1:]), math.nan), a))

    return tuple(map(pad, (beta, semibeta(True), semibeta(False), skew, residual_vol, pairwise)))


def _midranks(x: Tensor, eligible: Tensor) -> Tensor:
    # Sort along the stock axis; cumulative segment ends give average ranks for ties.
    valid = eligible[..., None] & torch.isfinite(x)
    ordered, order = torch.where(valid, x, math.inf).sort(dim=1, stable=True)
    idx = torch.arange(x.shape[1], device=x.device)[None, :, None].expand_as(order)
    change = ordered[:, :-1] != ordered[:, 1:]
    edge = torch.ones_like(valid[:, :1])
    first = torch.cat((edge, change), 1)
    last = torch.cat((change, edge), 1)
    lo = torch.where(first, idx, 0).cummax(1).values
    hi = torch.where(last, idx, x.shape[1] - 1).flip((1,)).cummin(1).values.flip((1,))
    ranks = (lo + hi + 1).to(x.dtype) / (2 * valid.sum(1, keepdim=True).clamp_min(1)) - 0.5
    return torch.where(valid, torch.empty_like(ranks).scatter(1, order, ranks), 0.0)


def _orthogonal_ranks(x: Tensor, eligible: Tensor) -> Tensor:
    basis = []
    for column in _midranks(x, eligible).unbind(-1):
        if basis:
            previous = torch.stack(basis, -1)
            column = column - (previous * (previous * column[..., None]).sum(1, keepdim=True)).sum(-1)
        scale = torch.linalg.vector_norm(column, dim=1, keepdim=True)
        basis.append(torch.where(scale > 1e-8, column / scale.clamp_min(1e-8), 0.0))
    return torch.stack(basis, -1) * eligible.sum(1).sqrt()[:, None, None]


def market_state(bars: Tensor, macro: Tensor, quality: Tensor) -> MarketState:
    op, hi, lo, close, volume, _ = bars.unbind(-1)
    e_close = macro[..., 1]
    ret, eret = log_returns(close), log_returns(e_close)
    beta, beta_down, beta_up, skew, residual_vol, pairwise = _lstsq_statistics(ret, eret[:, 0])
    vol21 = trailing(ret, 21, lambda w: w.std(-1, correction=0))
    vol63 = trailing(ret, 63, lambda w: w.std(-1, correction=0))
    variance = shift(vol63.square(), 1)
    beta = shift(beta, 1)
    eligible = torch.isfinite(beta) & torch.isfinite(variance) & (variance > 0)
    dollar = close * volume
    gk = (0.5 * (hi / lo).log().square() - (2 * math.log(2) - 1) * (close / op).log().square()).clamp_min(0)
    overnight, intraday = (op / shift(close, 1)).log(), (close / op).log()

    def momentum(horizon, skip=0):
        return (shift(close, skip) / shift(close, horizon)).log()

    raw = (
        momentum(21),
        momentum(63),
        momentum(126),
        momentum(252, 21),
        -momentum(5),
        -momentum(10),
        vol21,
        vol63,
        beta_down,
        beta_up,
        skew,
        trailing_mean(ret.abs() / dollar.clamp_min(1), 21),
        trailing_mean(dollar, 21).log(),
        (trailing_mean(dollar, 21) / trailing_mean(dollar, 63)).log(),
        (trailing_mean(gk, 21) / trailing_mean(gk, 63)).sqrt(),
        trailing_mean(overnight, 21),
        trailing_mean(intraday, 21),
        trailing_mean(ret.clamp_max(0).square(), 21).sqrt(),
        trailing_mean(ret.clamp_min(0).square(), 21).sqrt(),
        residual_vol,
        (close / trailing(close, 252, lambda w: w.amax(-1))).log(),
        (close / trailing(close, 63, lambda w: w.amax(-1))).log(),
    )
    chars = torch.cat((shift(torch.stack(raw, -1), 1), quality), -1)
    chars = _orthogonal_ranks(chars, eligible).float()

    count = torch.isfinite(ret).sum(1).clamp_min(1)
    mean = ret.nansum(1) / count
    dispersion = ((ret - mean[:, None]).square().nansum(1) / count).sqrt()
    macro_rows = torch.column_stack(
        (
            eret[:, :7] * 50,
            trailing_mean(eret[:, 0].square(), 21).sqrt() * 50,
            (eret[:, 5] - eret[:, 4]) * 50,
            (eret[:, 3] - eret[:, 7]) * 50,
            dispersion * 50,
            pairwise,
        )
    )
    macro_rows = shift(macro_rows, 1).nan_to_num().clamp(-8.0, 8.0).float()
    padded = torch.cat((macro_rows.new_zeros((MACRO_WINDOW - 1, macro_rows.shape[1])), macro_rows))
    windows = padded.unfold(0, MACRO_WINDOW, 1).transpose(1, 2).contiguous()
    return MarketState(chars, windows, beta.nan_to_num(), variance.nan_to_num(), eligible)
