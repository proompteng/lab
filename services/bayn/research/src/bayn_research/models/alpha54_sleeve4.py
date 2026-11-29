"""Close-known higher moments, price anchors and original-vintage quarterly deltas."""

import math
from itertools import pairwise

import numpy as np
from numpy.lib.stride_tricks import sliding_window_view

from bayn_research.kernels import xbrl_factor_ops as xbrl
from bayn_research.models.alpha42_features import (
    FEATURE_START,
    Features,
    build_features,
    divide,
    lag,
    leave_one_out,
    loadings,
    rolling_mean,
    rolling_vol,
)

WARMUP = FEATURE_START
EPS = 1e-12
TAIL_NAMES = (
    "max5_21",
    "min5_21",
    "lottery_asym_21",
    "idio_skew_63",
    "idio_skew_126",
    "downside_semivol_ratio_63",
    "vol_of_vol_63",
    "idio_vol_compression_21_126",
    "beta_compression_63_252",
    "amihud_shock_21_126",
    "dvol_shock_21_126",
    "hl_range_ratio_21_126",
)
ANCHOR_NAMES = (
    "high_52w_dist",
    "low_52w_dist",
    "range_pos_252",
    "ret_252_skip21",
    "ret_126_skip21",
    "fip_252_skip21",
    "fip_126_skip21",
    "trend_tstat_126_skip21",
    "trend_tstat_252_skip21",
    "dd_from_63_high",
)
DELTA_NAMES = ("delta_gross_prof", "delta_roa", "delta_cfo_assets", "delta_accrual_quality", "sue_roa")


def windows(values, window, reduce):
    out = np.full_like(values, np.nan)
    if len(out) >= window:
        out[window - 1 :] = reduce(sliding_window_view(values, window, axis=0))
    return out


def full_mean(values, window):
    return rolling_mean(values, window, minimum_fraction=1)


def beta(stock, market, window):
    market = np.where(np.isfinite(stock), market, np.nan)
    stock = np.where(np.isfinite(market), stock, np.nan)
    x, y = rolling_mean(market, window), rolling_mean(stock, window)
    variance = rolling_mean(market**2, window) - x**2
    return divide(rolling_mean(stock * market, window) - x * y, variance, variance > 1e-8)


def skew(residual, window):
    mu, m2, m3 = (full_mean(residual**power, window) for power in (1, 2, 3))
    return (m3 - 3 * mu * m2 + 2 * mu**3) / np.maximum(m2 - mu**2, EPS) ** 1.5


def shock(values):
    return np.log((full_mean(values, 21) + EPS) / (full_mean(values, 126) + EPS))


def tail_features(high, low, close, volume, daily, market, residual):
    dvol = close * volume
    amihud = divide(np.abs(daily), dvol, dvol > 0)
    vol = rolling_vol(daily, 21)
    max5 = windows(daily, 21, lambda x: np.partition(x, -5, axis=-1)[..., -5:].mean(axis=-1))
    min5 = windows(daily, 21, lambda x: np.partition(x, 4, axis=-1)[..., :5].mean(axis=-1))
    complete = np.isfinite(full_mean(daily, 21))
    max5, min5 = (divide(x, vol, complete & (vol > EPS)) for x in (max5, min5))
    realized = rolling_vol(daily, 10)
    return (
        max5,
        min5,
        max5 + min5,
        skew(residual, 63),
        skew(residual, 126),
        np.sqrt(full_mean(np.minimum(residual, 0) ** 2, 63)) / (np.sqrt(full_mean(residual**2, 63)) + EPS),
        rolling_vol(realized, 63) / (rolling_mean(realized, 63) + EPS),
        np.log((rolling_vol(residual, 21) + EPS) / (rolling_vol(residual, 126) + EPS)),
        beta(daily, market, 63) - beta(daily, market, 252),
        shock(amihud),
        shock(dvol),
        shock(high / low - 1),
    )


def anchor_features(high, low, close, residual):
    top = windows(high, 252, lambda x: x.max(axis=-1))
    bottom = windows(low, 252, lambda x: x.min(axis=-1))
    recent_top = windows(high, 63, lambda x: x.max(axis=-1))
    skipped = lag(residual, 21)

    def momentum(horizon):
        # Inclusive observation endpoints. The preregistered t-stat scale is their separation in sessions.
        separation = horizon - 21
        window = separation + 1
        mean = full_mean(skipped, window)
        cumulative = mean * window
        fip = -np.sign(cumulative) * full_mean(np.sign(skipped), window)
        variance = full_mean(skipped**2, window) - mean**2
        return cumulative, fip, mean / (np.sqrt(np.maximum(variance, 0) / separation) + EPS)

    ret252, fip252, trend252 = momentum(252)
    ret126, fip126, trend126 = momentum(126)
    return (
        close / top - 1,
        close / bottom - 1,
        (close - bottom) / (top - bottom + EPS),
        ret252,
        ret126,
        fip252,
        fip126,
        trend126,
        trend252,
        close / recent_top - 1,
    )


def price_inputs(stocks, spy) -> Features:
    _, high, low, close, volume, _ = np.moveaxis(stocks, 2, 0)
    log_close = np.log(close)
    stock_return = log_close - lag(log_close)
    log_spy = np.log(spy[:, 3, None])
    spy_return = log_spy - lag(log_spy)
    residual, sizing_beta = loadings(stock_return, spy_return, leave_one_out(stock_return))
    raw = np.stack(
        (
            *tail_features(high, low, close, volume, np.expm1(stock_return), np.expm1(spy_return), residual),
            *anchor_features(high, low, close, residual),
        ),
        axis=-1,
    )
    available = np.isfinite(stock_return) & np.isfinite(sizing_beta)
    available[:WARMUP] = False
    return build_features(
        raw, np.empty((len(raw), 0), dtype=np.float32), available, sizing_beta, stock_return, basis_dtype=np.float64
    )


def quarterly_deltas(book: xbrl.Book, end) -> tuple[float, ...]:
    ends = sorted(day for day in book["assets"] if day <= end)
    previous = {day: prior for prior, day in pairwise(ends) if 60 <= (day - prior).days <= 120}

    def quarter(key, day):
        return xbrl._quarter(book[key], day, previous.get(day))

    def levels(day):
        assets = book["assets"].get(day, {}).get(None, (0, math.nan))[1]
        income, cash, gross = (quarter(key, day) for key in ("income", "cash", "gross"))
        if not math.isfinite(gross):
            gross = quarter("revenue", day) - quarter("cost", day)
        return tuple(xbrl._ratio(x, assets) for x in (gross, income, cash, cash - income))

    missing = (math.nan,) * 4
    ratios = {day: levels(day) for day in ends}
    year_ago = {day: xbrl._year_ago(ends, day) for day in ends}
    current = ratios[end]
    prior = ratios.get(year_ago[end], missing)
    delta = tuple(a - b for a, b in zip(current, prior, strict=True))
    # Use all available original-vintage history, not the static pillar's trailing eight surprises.
    history = [ratios[day][1] - ratios.get(year_ago[day], missing)[1] for day in ends[:-1]]
    finite = [value for value in history if math.isfinite(value)]
    sue = xbrl._ratio(delta[1], float(np.std(finite, ddof=1))) if len(finite) >= 4 else math.nan
    return (*delta, sue)
