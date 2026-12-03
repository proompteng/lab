"""Close-known ALPHA-60 features, graph edges and admitted next-open labels."""

from dataclasses import dataclass

import numpy as np
import torch
from torch import Tensor

from bayn_research.data.alpha34_equities import SECTOR_COLUMNS, STOCKS
from bayn_research.experiments.alpha60_protocol import (
    CADENCE,
    CORRELATION,
    ETFS,
    MACRO_BETA,
    MOMENTUM,
    PRICE_CHANNELS,
    STRIDE,
    WINDOW,
)
from bayn_research.models.alpha42_features import lag, leave_one_out, loadings, rolling_mean, rolling_vol
from bayn_research.models.alpha44_book import pillar, sector_matrix
from bayn_research.models.alpha60_st_transformer import MacroNeutralBook


def beta(y, x, window):
    aligned_x = np.where(np.isfinite(y), x, np.nan)
    aligned_y = np.where(np.isfinite(x), y, np.nan)
    mx, my = rolling_mean(aligned_x, window), rolling_mean(aligned_y, window)
    variance = rolling_mean(aligned_x**2, window) - mx**2
    return np.divide(
        rolling_mean(aligned_x * aligned_y, window) - mx * my,
        variance,
        out=np.full_like(y, np.nan),
        where=variance > 1e-10,
    )


def standardize(raw, available):
    valid = np.isfinite(raw) & available[..., None]
    count = valid.sum(axis=1, keepdims=True).clip(min=1)
    mean = np.where(valid, raw, 0.0).sum(axis=1, keepdims=True) / count
    center = np.where(valid, raw - mean, 0.0)
    scale = np.sqrt((center**2).sum(axis=1, keepdims=True) / count).clip(min=1e-8)
    return (center / scale).clip(-4, 4).astype(np.float32)


def stock_channels(bars, scope, macro_v3):
    open_, high, low, close, volume, vwap = np.moveaxis(bars, -1, 0)
    log_open, log_high, log_low, log_close = np.log([open_, high, low, close])
    overnight, intraday = log_open - lag(log_close), log_close - log_open
    log_return = log_close - lag(log_close)
    returns = np.expm1(log_return)
    spy = scope[:, ETFS.index("SPY"), None]
    residual, _ = loadings(log_return, spy, leave_one_out(log_return))
    spy_beta = beta(returns, np.expm1(spy), CORRELATION)
    macro_beta = beta(returns, macro_v3[:, None], MACRO_BETA)
    gk = 0.5 * (log_high - log_low) ** 2 - (2 * np.log(2) - 1) * intraday**2
    rs = (log_high - log_open) * (log_high - log_close) + (log_low - log_open) * (log_low - log_close)
    mean = rolling_mean(log_return, CORRELATION)
    m2, m3 = (rolling_mean(log_return**p, CORRELATION) for p in (2, 3))
    skew = (m3 - 3 * mean * m2 + 2 * mean**3) / np.maximum(m2 - mean**2, 1e-8) ** 1.5
    turnover = close * volume
    amihud = np.divide(np.abs(returns), turnover, out=np.full_like(close, np.nan), where=turnover > 0)
    dv21, dv126 = (rolling_mean(turnover, window) for window in (21, 126))
    dv_shock = np.divide(dv21, dv126, out=np.full_like(close, np.nan), where=dv126 > 0) - 1
    columns = [rolling_mean(residual, horizon) * horizon for horizon in MOMENTUM]
    for horizon in (1, 5, 20, 60):
        night, day = (rolling_mean(x, horizon, minimum_fraction=1) * horizon for x in (overnight, intraday))
        columns.extend((night, day, night - day))
    columns.extend(
        (
            spy_beta,
            macro_beta,
            np.log(close / vwap),
            np.sqrt(rolling_mean(np.maximum(gk, 0), 21)),
            np.sqrt(rolling_mean(np.maximum(rs, 0), 21)),
            skew,
            np.sqrt(rolling_mean(np.minimum(log_return, 0) ** 2, 63)),
            np.log1p(1e8 * rolling_mean(amihud, 21)),
            dv_shock,
        )
    )
    if len(columns) != len(PRICE_CHANNELS):
        raise ValueError("ALPHA-60 price channel contract mismatch")
    return np.stack(columns, axis=-1), returns, spy_beta, macro_beta


def macro_channels(etfs, returns):
    lagged = np.log(etfs[..., 3])
    etf_returns = lagged - lag(lagged)
    trend, slow = (rolling_mean(etf_returns, window) for window in (21, 63))
    tokens = np.stack((100 * trend, 100 * slow, 20 * rolling_vol(etf_returns, 21)), axis=-1)
    valid = np.isfinite(returns)
    count = valid.sum(axis=1).clip(min=1)
    mean = np.where(valid, returns, 0).sum(axis=1) / count
    dispersion = np.sqrt((np.where(valid, returns - mean[:, None], 0) ** 2).sum(axis=1) / count)
    context = np.stack(
        (
            100 * (trend[:, ETFS.index("HYG")] - trend[:, ETFS.index("IEF")]),
            100 * slow[:, ETFS.index("TLT")],
            20 * dispersion,
        ),
        axis=-1,
    )
    return etf_returns, normalize_macro(tokens), normalize_macro(context), np.isfinite(tokens).all(axis=-1)


def normalize_macro(values):
    return np.nan_to_num(values).clip(-4, 4).astype(np.float32)


def trailing_graph(returns: Tensor):
    windows = torch.nn.functional.pad(returns, (0, 0, CORRELATION - 1, 0), value=torch.nan)
    history = windows.unfold(0, CORRELATION, 1).transpose(1, 2)
    valid = history.isfinite()
    safe = torch.where(valid, history, 0)
    center = torch.where(valid, safe - safe.sum(dim=1, keepdim=True) / valid.sum(dim=1, keepdim=True).clamp_min(1), 0)
    # Mean-impute only unquoted observations for this correlation; they are never execution prices.
    normalized = center / torch.linalg.vector_norm(center, dim=1, keepdim=True).clamp_min(1e-8)
    return (normalized.mT.contiguous() @ normalized.contiguous()).clamp(-1, 1), safe


def right_aligned_pairs(values: Tensor, quoted: Tensor):
    previous = torch.nn.functional.pad(values[:-1], (0, 0, 0, 0, 1, 0))
    previous_quote = torch.nn.functional.pad(quoted[:-1], (0, 0, 1, 0))
    count = quoted.to(values.dtype) + previous_quote
    total = values * quoted[..., None] + previous * previous_quote[..., None]
    return total / count[..., None].clamp_min(1), count > 0


@dataclass
class Inputs:
    stock: Tensor
    quoted: Tensor
    paired_stock: Tensor
    paired_quoted: Tensor
    correlation: Tensor
    sectors: Tensor
    macro: Tensor
    context: Tensor
    macro_present: Tensor
    risk: MacroNeutralBook
    quality: Tensor
    labels: Tensor
    label_quoted: np.ndarray
    borrow: Tensor

    def inputs(self, days, *, temporal=True):
        if temporal:
            time = days[:, None] + torch.arange(STRIDE - WINDOW, 1, STRIDE, device=days.device)
            stock, quoted = self.paired_stock[time].transpose(1, 2), self.paired_quoted[time].transpose(1, 2)
        else:
            stock, quoted = self.stock[days].unsqueeze(-2), self.quoted[days].unsqueeze(-1)
        return (
            stock,
            quoted,
            self.correlation[days],
            self.sectors,
            self.macro[days],
            self.context[days],
            self.macro_present[days],
            self.risk.available[days],
        )


def build(panel, device):
    available = np.isfinite(panel.stocks[..., 3])
    etf_return, macro, context, present = macro_channels(
        panel.etfs, np.expm1(np.log(panel.stocks[..., 3]) - lag(np.log(panel.stocks[..., 3])))
    )
    prices, returns, spy_beta, macro_beta = stock_channels(panel.stocks, etf_return, panel.baseline[:, 1])
    x = standardize(np.concatenate((prices, panel.quality), axis=-1), available)
    investible = available & np.isfinite(spy_beta) & np.isfinite(macro_beta)
    investible &= investible.sum(axis=1, keepdims=True) >= 12
    to = lambda value: torch.as_tensor(value, device=device)  # noqa: E731
    groups = sector_matrix(device)
    if groups.shape != (len(STOCKS), len(SECTOR_COLUMNS)):
        raise ValueError("wrong ALPHA-60 sector layout")
    corr, history = trailing_graph(to(returns).float())
    diagonal = np.nan_to_num(rolling_vol(returns, CORRELATION), nan=0.08).clip(0.002, 0.35)
    book = MacroNeutralBook(to(investible), to(spy_beta), to(macro_beta), history.double(), to(diagonal), groups)
    quality = pillar(to(panel.quality).transpose(1, 2), book.available, 2)
    opening, closing = panel.stocks[1 : 1 - CADENCE, :, 0], panel.stocks[CADENCE:, :, 3]
    known = np.isfinite(opening) & np.isfinite(closing)
    # Eligibility is close-known. A label with an unpriced eligible leg does not enter the optimizer.
    valid = (~investible[:-CADENCE] | known).all(axis=1)
    label = np.divide(closing, opening, out=np.ones_like(closing), where=known) - 1.0
    dates = panel.dates.astype("datetime64[D]").astype(int)
    borrow = (dates[CADENCE:] - dates[1 : 1 - CADENCE] + 1) / 365.0
    stock, quoted = to(x), to(available)
    pair, pair_quoted = right_aligned_pairs(stock, quoted)
    return Inputs(
        stock,
        quoted,
        pair,
        pair_quoted,
        corr,
        (groups @ groups.mT).bool(),
        to(macro),
        to(context),
        to(present),
        book,
        quality,
        to(label),
        valid,
        to(borrow),
    )
