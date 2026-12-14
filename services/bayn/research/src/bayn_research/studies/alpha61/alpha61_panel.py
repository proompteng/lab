"""Verified development-only inputs and close-known features for ALPHA-61."""

from __future__ import annotations

import datetime as dt
import zipfile
from dataclasses import dataclass
from pathlib import Path

import numpy as np
from scipy.stats import rankdata

from bayn_research.data.alpha34_equities import SECTOR_COLUMNS, STOCKS
from bayn_research.data.alpha44 import quarters, snapshots
from bayn_research.kernels import xbrl_factor_ops as xbrl
from bayn_research.models.alpha42_features import Panel, read_panel
from bayn_research.playground.dev_pack import sha256_file
from bayn_research.studies.alpha61.alpha61_protocol import (
    BETA_PAIRS,
    BETA_WINDOW,
    ETFS,
    HORIZONS,
    QUALITY,
    RECONSTRUCTION,
)


@dataclass(frozen=True)
class Inputs:
    market: Panel
    quality: np.ndarray
    alpha50: np.ndarray

    @property
    def dates(self):
        return self.market.dates

    @property
    def stocks(self):
        return self.market.stocks

    @property
    def baseline(self):
        return self.market.baseline

    @property
    def shy(self):
        return self.market.etfs[:, self.market.etf_symbols.index("SHY")]


def adjacencies() -> np.ndarray:
    sectors = np.zeros((len(STOCKS), len(SECTOR_COLUMNS)), dtype=np.float64)
    for i, columns in enumerate(SECTOR_COLUMNS.values()):
        sectors[list(columns), i] = 1.0
    return sectors


def original_quarter(book: xbrl.Book, end: dt.date) -> tuple[float, ...]:
    ends = sorted(book["assets"])
    prior = xbrl._year_ago(ends, end)
    assets = book["assets"][end].get(None, (0, np.nan))[1]
    previous = book["assets"].get(prior, {}).get(None, (0, np.nan))[1]
    return (*quarters(book, end), xbrl._ratio(assets - previous, previous))


def filing_features(dates, directory, *, pivots=()) -> tuple[np.ndarray, dict, list[np.ndarray]]:
    values = [[] for _ in range(len(pivots) + 1)]
    hashes = {}
    for symbol in STOCKS:
        path = directory / f"{symbol}.json.gz"
        digest = sha256_file(path)
        entities = xbrl.load_company_facts(path)
        if not any(entities.values()) or sha256_file(path) != digest:
            raise ValueError(f"{symbol}: missing or changed original-period filings")
        hashes[symbol] = digest
        common = {"evaluate": original_quarter, "width": len(QUALITY)}
        values[0].append(snapshots(dates, entities, dt.date.max, 1, **common))
        for i, pivot in enumerate(pivots, 1):
            values[i].append(snapshots(dates, entities, dt.date.fromisoformat(dates[pivot]), 2.5, **common))
    base, *probes = (np.stack(v, axis=1).astype(np.float32) for v in values)
    return base, hashes, probes


def save_npz(path, **members):
    with zipfile.ZipFile(path, "x", compression=zipfile.ZIP_LZMA) as archive:
        for key, value in members.items():
            with archive.open(f"{key}.npy", "w") as member:
                np.lib.format.write_array(member, np.asarray(value), allow_pickle=False)


def load_panel(path: Path, digest: str, *, warmup: int) -> Inputs:
    if sha256_file(path) != digest:
        raise ValueError("ALPHA-61 input panel SHA-256 mismatch")
    market = read_panel(path, etf_roster=ETFS)
    with np.load(path.with_name("signals.npz"), allow_pickle=False) as data:
        ratios, peer = data["filings"], data["alpha50"]
    if (
        ratios.shape != (len(market.dates), len(STOCKS), len(QUALITY))
        or ratios.dtype != np.float32
        or np.isinf(ratios).any()
        or peer.shape != market.dates.shape
        or not np.isnan(peer[:warmup]).all()
        or not np.isfinite(peer[warmup:]).all()
        or (peer[warmup:] <= -1).any()
    ):
        raise ValueError("invalid ALPHA-61 filing or ALPHA-50 alignment")
    return Inputs(market, ratios, peer)


def safe_div(a, b):
    shape = np.broadcast_shapes(np.shape(a), np.shape(b))
    valid = np.isfinite(a) & np.isfinite(b) & (b != 0)
    return np.divide(a, b, out=np.full(shape, np.nan, dtype=np.float64), where=valid)


def lag(a, n):
    out = np.full_like(a, np.nan)
    out[n:] = a[:-n]
    return out


def rolling_sum(a, n):
    sums = np.concatenate((np.zeros_like(a[:1]), np.cumsum(a, axis=0, dtype=np.float64)))
    values = sums[1:] - sums[np.maximum(0, np.arange(len(a)) - n + 1)]
    return values


def rolling(a, n, *, min_periods=None):
    valid = np.isfinite(a)
    count = rolling_sum(valid, n)
    a = np.where(valid, a, 0)
    d = np.where(count >= (n if min_periods is None else min_periods), count, np.nan)
    mean = safe_div(rolling_sum(a, n), d)
    var = np.maximum(safe_div(rolling_sum(a * a, n), d) - mean * mean, 0)
    return mean, np.sqrt(var)


def beta_and_residual(returns, factor):
    factor = np.broadcast_to(factor[:, None], returns.shape)
    valid = np.isfinite(factor) & np.isfinite(returns)
    r, f = (np.where(valid, x, np.nan) for x in (returns, factor))
    avg = lambda x: rolling(x, BETA_WINDOW, min_periods=BETA_PAIRS)[0]  # noqa: E731
    rbar, fbar = avg(r), avg(f)
    vv = np.maximum(avg(f * f) - fbar * fbar, 0)
    cov = avg(r * f) - rbar * fbar
    beta = safe_div(cov, np.where(vv > 1e-12, vv, np.nan))
    residual_var = np.maximum(avg(r * r) - rbar * rbar - beta * cov, 0)
    return beta, np.sqrt(residual_var)


def macro_state(panel, sector_symbols):
    close = panel.etfs[..., 3]
    e = lambda name: panel.etf_symbols.index(name)  # noqa: E731
    ret, five, twenty = (safe_div(close, lag(close, h)) - 1 for h in (1, 5, 20))
    vol = rolling(ret, 20, min_periods=10)[1]
    sectors = twenty[:, [e(s) for s in sector_symbols]]
    valid = np.isfinite(sectors)
    count = valid.sum(axis=1)
    breadth = safe_div((sectors > 0).sum(axis=1), count)
    center = safe_div(np.nansum(sectors, axis=1), count)
    spread = np.sqrt(safe_div(np.nansum((sectors - center[:, None]) ** 2, axis=1), count))
    macro = panel.baseline[:, 1]
    state = np.column_stack(
        (
            ret,
            five,
            twenty,
            vol,
            twenty[:, e("TLT")] - twenty[:, e("SHY")],
            twenty[:, e("HYG")] - twenty[:, e("IEF")],
            breadth,
            spread,
            macro,
            rolling(macro, 5)[0],
            *rolling(macro, 20),
        )
    )
    mean, scale = rolling(state, 126, min_periods=20)
    normalized = safe_div(state - mean, scale).clip(-5, 5)
    return np.column_stack((np.nan_to_num(normalized), np.isfinite(ret))).astype(np.float32)


def stock_states(panel, quality):
    op, hi, lo, cl, volume, vwap = np.moveaxis(panel.stocks, 2, 0)
    ret = safe_div(cl, lag(cl, 1)) - 1
    overnight, intraday = safe_div(op, lag(cl, 1)) - 1, safe_div(cl, op) - 1
    spy = panel.etfs[:, panel.etf_symbols.index("SPY"), 3]
    spy_beta, idio = beta_and_residual(ret, safe_div(spy, lag(spy, 1)) - 1)
    macro_beta, _ = beta_and_residual(ret, panel.baseline[:, 1])
    daily_illiq = safe_div(np.abs(ret), volume * cl)
    downside = np.minimum(ret, 0) ** 2
    values = [
        intraday,
        overnight,
        safe_div(cl, vwap) - 1,
        safe_div(hi - lo, cl),
        safe_div(2 * cl - hi - lo, hi - lo),
        spy_beta,
        idio,
    ]
    values.extend(np.moveaxis(quality, 2, 0))
    for h in HORIZONS:
        values.append(safe_div(cl, lag(cl, h)) - 1)
        values.append(safe_div(volume, rolling(lag(volume, 1), h)[0]) - 1)
        values.append(rolling(daily_illiq, h)[0])
        if h > 1:
            values.extend((rolling(ret, h)[1], np.sqrt(rolling(downside, h)[0])))
    values.append(safe_div(rolling(ret, 5)[1], rolling(ret, 60)[1]))
    available = np.isfinite(cl)
    observed = available[..., None] & np.isfinite(values := np.stack(values, axis=-1))
    values = np.where(observed, values, np.nan)
    ranks = rankdata(values, method="average", axis=1, nan_policy="omit")
    count = observed.sum(axis=1, keepdims=True).clip(min=1)
    rank = np.nan_to_num((2 * ranks - 1) / count - 1).astype(np.float32)
    center = np.where(observed, values - np.nansum(values, axis=1, keepdims=True) / count, 0)
    scale = np.sqrt(np.square(center).sum(axis=1, keepdims=True) / count)
    scaled = np.nan_to_num(safe_div(center, scale).clip(-5, 5))
    history = np.concatenate((rank, scaled, observed), axis=-1).astype(np.float32)
    return history, rank, available, ret, spy_beta, macro_beta


def exposure_basis(available, *slopes):
    rows = []
    for source in (available, *slopes):
        row = np.where(available, np.nan_to_num(source), 0.0)
        for _ in range(2):
            for prior in rows:
                row -= (row * prior).sum(axis=-1, keepdims=True) * prior
        norm = np.linalg.norm(row, axis=-1, keepdims=True)
        rows.append(np.where(norm > 1e-10, row / norm.clip(min=1e-10), 0.0))
    return np.stack(rows, axis=1)


@dataclass(frozen=True)
class Features:
    stocks: np.ndarray
    characteristics: np.ndarray
    macro: np.ndarray
    available: np.ndarray
    basis: np.ndarray
    spy_beta: np.ndarray
    macro_beta: np.ndarray
    alpha50_beta: np.ndarray
    trailing: np.ndarray


def features(data: Inputs) -> Features:
    panel = data.market
    x, ranks, available, returns, spy, macro = stock_states(panel, data.quality)
    peer, _ = beta_and_residual(returns, data.alpha50)
    close = panel.stocks[..., 3]
    trailing = np.stack([safe_div(close, lag(close, h)) - 1 for h in RECONSTRUCTION], axis=-1)
    return Features(
        x,
        ranks,
        macro_state(panel, SECTOR_COLUMNS),
        available,
        exposure_basis(available, spy, macro),
        np.nan_to_num(spy),
        np.nan_to_num(macro),
        np.nan_to_num(peer).astype(np.float32),
        np.nan_to_num(trailing).astype(np.float32),
    )
