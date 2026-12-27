"""Close-known peer flow, cross-asset repricing, and original-vintage quality."""

import math
from itertools import pairwise

import numpy as np

from bayn_research.data.alpha34_equities import SECTOR_COLUMNS
from bayn_research.kernels import xbrl_factor_ops as xbrl
from bayn_research.models.alpha42_features import (
    FEATURE_START as WARMUP,
)
from bayn_research.models.alpha42_features import build_features, divide, lag, leave_one_out, loadings, rolling_mean

LEAD_LAG_NAMES = (
    "sector_leader_lag_5",
    "sector_leader_lag_21",
    "vol_cond_rev_5",
    "vol_cond_rev_21",
    "high_vol_premium_21",
    "up_down_dvol_imb_21",
    "up_down_dvol_imb_63",
    "vwap_close_pressure_21",
    "ret_autocorr_21",
    "sector_corr_63",
)
MACRO_BETA_NAMES = (
    "beta_tlt_63",
    "beta_tlt_126",
    "beta_credit_63",
    "beta_oil_63",
    "beta_gold_63",
    "beta_size_63",
    "beta_growth_63",
    "beta_usd_63",
    "macro_implied_drift_21",
    "macro_r2_63",
)
QMJ_NAMES = (
    "neg_asset_growth_4q",
    "roa_stability_8q",
    "cfo_stability_8q",
    "gross_margin",
    "asset_turnover",
    "cash_conversion",
)
FACTOR_LEGS = (
    ("TLT",),
    ("HYG", "IEF"),
    ("USO",),
    ("GLD",),
    ("IWM", "SPY"),
    ("QQQ", "DIA"),
    ("UUP",),
)
EPS = 1e-12


def mean(x, window):
    return rolling_mean(x, window, minimum_fraction=1.0)


def comoments(x, y, window):
    """Use the same finite observations for every term of a rolling regression."""
    valid = np.isfinite(x) & np.isfinite(y)
    x, y = np.where(valid, x, np.nan), np.where(valid, y, np.nan)
    mx, my = mean(x, window), mean(y, window)
    return mean(x * y, window) - mx * my, mean(x * x, window) - mx**2, mean(y * y, window) - my**2


def correlation(x, y, window):
    xy, xx, yy = comoments(x, y, window)
    return np.clip(divide(xy, np.sqrt(np.maximum(xx, 0) * np.maximum(yy, 0)), (xx > EPS) & (yy > EPS)), -1, 1)


def beta(y, x, window):
    xy, xx, _ = comoments(x[:, None], y, window)
    return divide(xy, xx, xx > EPS)


def peer_lead(dvol_63, trailing):
    result = np.full_like(trailing, np.nan)
    for members in SECTOR_COLUMNS.values():
        volume = dvol_63[:, members]
        order = np.argsort(np.where(np.isfinite(volume), -volume, np.inf), kind="stable", axis=1)
        eligible = np.isfinite(np.take_along_axis(volume, order, axis=1))
        returns = np.take_along_axis(trailing[:, members], order, axis=1)
        for i, name in enumerate(members):
            peers = eligible & (order != i)
            quartile = (peers.sum(axis=1, keepdims=True) + 3) // 4
            leaders = peers & (peers.cumsum(axis=1) <= quartile) & np.isfinite(returns)
            count = leaders.sum(axis=1)
            result[:, name] = divide(np.where(leaders, returns, 0).sum(axis=1), count, count > 0) - trailing[:, name]
    return result


def lead_lag_flow(stocks, daily, sector, residual):
    _, high, low, close, volume, vwap = np.moveaxis(stocks, 2, 0)
    # Use close-known average dollar volume, not trailing sums of different lengths.
    dollars = close * volume
    a5, a21, a63, a126 = (mean(dollars, n) for n in (5, 21, 63, 126))
    ret5, ret21 = (close / lag(close, n) - 1 for n in (5, 21))
    signed = dollars * np.sign(daily)
    columns = (
        peer_lead(a63, ret5),
        peer_lead(a63, ret21),
        -ret5 * np.log((a5 + EPS) / (a63 + EPS)),
        -ret21 * np.log((a21 + EPS) / (a126 + EPS)),
        np.sign(ret21) * (a5 / (a63 + EPS) - 1),
        mean(signed, 21) / (a21 + EPS / 21),
        mean(signed, 63) / (a63 + EPS / 63),
        mean((close - vwap) / (high - low + EPS), 21),
        correlation(residual, lag(residual), 21),
        correlation(daily, sector, 63),
    )
    return np.stack(columns, axis=-1)


def macro_r2(residual, factors):
    """Joint 63-session OLS R² with an intercept; project onto the nondegenerate factor span."""
    window = 63
    valid = np.isfinite(residual) & np.isfinite(factors).all(axis=1, keepdims=True)
    y = np.where(valid, residual, np.nan)
    x = np.where(valid[..., None], factors[:, None], np.nan)
    mx, my = mean(x, window), mean(y, window)
    yy = mean(y * y, window) - my**2
    xy = mean(x * y[..., None], window) - mx * my[..., None]
    xx = mean(x[..., :, None] * x[..., None, :], window) - mx[..., :, None] * mx[..., None, :]
    keep = (yy > EPS) & np.isfinite(xx).all(axis=(-1, -2))
    values, vectors = np.linalg.eigh(xx[keep])
    projected = np.einsum("nij,ni->nj", vectors, xy[keep])
    resolved = values > np.maximum(values[:, -1:] * 1e-10, EPS)
    explained = np.divide(projected**2, values, where=resolved, out=np.zeros_like(values)).sum(axis=-1)
    result = np.full_like(y, np.nan)
    result[keep] = np.clip(explained / yy[keep], 0, 1)
    return result


def macro_factor_beta(close, etf_close, etf_symbols, residual):
    daily = etf_close / lag(etf_close) - 1
    returns = {name: daily[:, i] for i, name in enumerate(etf_symbols)}
    factors = np.column_stack([returns[legs[0]] - (returns[legs[1]] if len(legs) == 2 else 0) for legs in FACTOR_LEGS])
    sensitivities = np.stack([beta(residual, x, 63) for x in factors.T], axis=-1)
    factor_move = 21 * mean(factors, 21)
    drift = (lag(sensitivities, 21) * factor_move[:, None]).sum(axis=-1) - (close / lag(close, 21) - 1)
    return np.stack(
        (
            sensitivities[..., 0],
            beta(residual, factors[:, 0], 126),
            *np.moveaxis(sensitivities[..., 1:], -1, 0),
            drift,
            macro_r2(residual, factors[:, [0, 1, 5, 4]]),
        ),
        axis=-1,
    )


def raw_signals(stocks, etfs, etf_symbols):
    close = stocks[..., 3]
    etf_close = etfs[..., 3]
    daily = close / lag(close) - 1
    sector = leave_one_out(daily)
    # Reuse the engine's daily idiosyncratic returns, not any residual momentum
    # feature. Its risk basis and history retain the exact ALPHA-50 log-return convention.
    log_close = np.log(close)
    log_daily = log_close - lag(log_close)
    spy = np.log(etf_close[:, etf_symbols.index("SPY")])
    residual, trading_beta = loadings(log_daily, (spy - lag(spy))[:, None], leave_one_out(log_daily))
    lead = lead_lag_flow(stocks, daily, sector, residual)
    macro = macro_factor_beta(close, etf_close, etf_symbols, residual)
    lead[:WARMUP] = macro[:WARMUP] = np.nan
    return lead, macro, log_daily, trading_beta


def stock_features(stocks, etfs, etf_symbols):
    lead, macro, log_daily, trading_beta = raw_signals(stocks, etfs, etf_symbols)
    available = np.isfinite(log_daily) & np.isfinite(trading_beta)
    available[:WARMUP] = False
    return build_features(
        np.concatenate((lead, macro), axis=-1),
        np.empty((len(stocks), 0), dtype=np.float32),
        available,
        trading_beta,
        log_daily,
        basis_dtype=np.float64,
    )


def qmj_quarters(book: xbrl.Book, end) -> tuple[float, ...]:
    """Evaluate at the current original-vintage period only, with no gap filling."""
    ends = sorted(book["assets"])[-9:]
    previous = {day: prior for prior, day in pairwise(ends) if 60 <= (day - prior).days <= 120}

    def assets(day):
        return book["assets"].get(day, {}).get(None, (0, math.nan))[1]

    def quarter(key, day=end):
        return xbrl._quarter(book[key], day, previous.get(day))

    def stability(key):
        history = [xbrl._ratio(quarter(key, day), assets(day)) for day in ends[-8:]]
        finite = [x for x in history if math.isfinite(x)]
        return -float(np.std(finite, ddof=0)) if len(finite) >= 4 else math.nan

    a, prior = assets(end), assets(xbrl._year_ago(ends, end))
    cash, income, revenue, gross = (quarter(key) for key in ("cash", "income", "revenue", "gross"))
    if not math.isfinite(gross):
        gross = revenue - quarter("cost")
    return (
        math.log(prior) - math.log(a) if a > 0 and prior > 0 else math.nan,
        stability("income"),
        stability("cash"),
        xbrl._ratio(gross, revenue),
        xbrl._ratio(revenue, a),
        xbrl._ratio(cash, abs(income) + 0.01 * a),
    )


def qmj_score(snapshots, available):
    """Equal weight the observed component z-scores; an empty composite is neutral."""
    observed = available[..., None] & np.isfinite(snapshots)
    count = observed.sum(axis=1, keepdims=True).clip(min=1)
    mean = np.where(observed, snapshots, 0).sum(axis=1, keepdims=True) / count
    centered = np.where(observed, snapshots - mean, 0)
    scale = np.sqrt((centered**2).sum(axis=1, keepdims=True) / count).clip(min=EPS)
    return (centered / scale).sum(axis=-1) / observed.sum(axis=-1).clip(min=1)


def price_etf_shock(panel, pivot):
    """Change each future OHLC/VWAP and dollar-volume path, but no prior observation."""
    from dataclasses import replace

    rng = np.random.default_rng(561)

    def shock(bars):
        result = bars.copy()
        tail = result[pivot:]
        tail *= rng.uniform(0.7, 1.3, (*tail.shape[:2], 1))
        tail[..., 4] *= rng.uniform(0.5, 2.0, tail.shape[:2])
        return result

    return replace(panel, stocks=shock(panel.stocks), etfs=shock(panel.etfs))
