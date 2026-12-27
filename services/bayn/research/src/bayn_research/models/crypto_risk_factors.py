"""ALPHA-21 offline research. The dev packer admits only completed pre-2024 bars."""

from __future__ import annotations

import argparse
import csv
import gzip
import hashlib
import io
import json
import math
import time
import zipfile
from collections import Counter
from concurrent.futures import ThreadPoolExecutor
from dataclasses import asdict, dataclass
from datetime import date
from pathlib import Path
from typing import TYPE_CHECKING
from urllib.error import HTTPError
from urllib.request import urlopen

import numpy as np

from bayn_research.validation.cpcv import compute_pbo, deflated_sharpe_ratio, generate_cpcv_splits, pearson_corr
from bayn_research.validation.portfolio import OpeningReplay, compound_to_sessions, performance

if TYPE_CHECKING:
    from torch import Tensor

DEV_START = np.datetime64("2018-01-01")
PUBLIC_START = np.datetime64("2017-10-01")
DEV_CUTOFF = np.datetime64("2023-12-29")
OVERLAP_START = np.datetime64("2022-01-01")
SYMBOLS = ("BTC", "ETH", "SOL", "AVAX", "LINK", "LTC", "BCH", "UNI", "DOGE", "AAVE", "XRP")
ALTS = frozenset(SYMBOLS[2:-1])
ALPACA = frozenset(SYMBOLS) - {"BCH"}
HORIZONS = (7, 14, 21, 28, 60)
COSTS = (5, 10, 15, 25, 35)
ANNUAL_DAYS = 365
DAY_MS = 86_400_000
ONE_DAY = np.timedelta64(1, "D")
DATA_LIMIT = 50_000_000
VISION = "https://data.binance.vision/data/"
# Fixed UTC windows. These are clock proxies, not venue-specific or daylight-adjusted market hours.
SESSIONS = ((0, 8), (8, 14), (14, 21))
PERP_START = "2019-09"
TERM_START = "2020-06"


def _dev_dates(dates: np.ndarray, *, daily: bool) -> np.ndarray:
    raw = np.asarray(dates)
    days = raw.astype("datetime64[D]")
    if (
        raw.ndim != 1
        or len(days) < 2
        or np.isnat(days).any()
        or np.any(raw != days.astype(raw.dtype))
        or np.any(np.diff(days).astype(int) < 1)
        or (daily and np.any(np.diff(days).astype(int) != 1))
        or days[-1] > DEV_CUTOFF
    ):
        raise ValueError("expected unique ordered development dates no later than 2023-12-29")
    return days


@dataclass(frozen=True)
class Tape:
    dates: np.ndarray
    symbols: tuple[str, ...]
    bars: np.ndarray  # UTC day open, high, low, close, base volume, VWAP; NaN for a missing bar
    aux: np.ndarray  # funding, perp basis, dated basis, Asia/EU/US window returns, all dimensionless

    def between(self, first: np.datetime64, symbols: tuple[str, ...] | None = None) -> Tape:
        start = self.dates >= first
        symbols = self.symbols if symbols is None else symbols
        indices = [self.symbols.index(symbol) for symbol in symbols]
        return Tape(self.dates[start], symbols, self.bars[start][:, indices], self.aux[start][:, indices])


def _validate_tape(tape: Tape) -> None:
    _dev_dates(tape.dates, daily=True)
    shape = (len(tape.dates), len(tape.symbols), 6)
    if (
        tape.bars.shape != shape
        or tape.aux.shape != shape
        or len(tape.symbols) != len(set(tape.symbols))
        or not set(tape.symbols) <= set(SYMBOLS)
        or not {"BTC", "ETH"}.intersection(tape.symbols)
        or np.isinf(tape.bars).any()
        or np.isinf(tape.aux).any()
    ):
        raise ValueError("invalid crypto tape shape, symbols or values")
    observed = np.isfinite(tape.bars).all(axis=-1)
    if np.any(observed != np.isfinite(tape.bars).any(axis=-1)):
        raise ValueError("partial daily bar")
    o, h, low, c, v, w = tape.bars[observed].T
    if (
        (np.minimum.reduce([o, low, c, w]) <= 0).any()
        or (h < np.maximum(o, c)).any()
        or (low > np.minimum(o, c)).any()
        or (v < 0).any()
    ):
        raise ValueError("invalid OHLCV or VWAP")


def _archive_zip(kind: str, symbol: str, month: str, delivery: str = "") -> tuple[list[list[str]], int, int]:
    if kind == "spot":
        key = f"spot/monthly/klines/{symbol}/1h/{symbol}-1h-{month}"
    elif kind == "fundingRate":
        key = f"futures/um/monthly/{kind}/{symbol}/{symbol}-{kind}-{month}"
    elif kind == "coin_index":
        key = f"futures/cm/monthly/indexPriceKlines/{symbol}/1d/{symbol}-1d-{month}"
    elif kind == "delivery":
        contract = f"{symbol}_{delivery[2:].replace('-', '')}"
        key = f"futures/cm/monthly/klines/{contract}/1d/{contract}-1d-{month}"
    else:
        key = f"futures/um/monthly/{kind}/{symbol}/1d/{symbol}-1d-{month}"
    for attempt in range(3):
        try:
            with urlopen(f"{VISION}{key}.zip", timeout=15) as response:
                body = response.read(126_000)
                if not 0 < len(body) < 126_000:
                    raise ValueError(f"unexpected zip size: {key}")
            break
        except HTTPError as exc:
            code = exc.code
            exc.close()
            if code == 404:
                return [], 0, code
            if code not in (429, 500, 502, 503, 504) or attempt == 2:
                raise RuntimeError(f"Binance HTTP {code}: {key}") from exc
            time.sleep(2**attempt)
        except OSError:
            if attempt == 2:
                raise
            time.sleep(2**attempt)
    with zipfile.ZipFile(io.BytesIO(body)) as archive:
        (member,) = archive.infolist()
        if member.file_size > 260_000:
            raise ValueError(f"unexpected inflated zip size: {key}")
        with archive.open(member) as data:
            rows = list(csv.reader(io.TextIOWrapper(data, encoding="ascii")))
    return [row for row in rows if row and row[0] not in ("calc_time", "open_time")], len(body), 200


def fetch_public_dev() -> tuple[Tape, dict]:
    """Stream bounded Binance historical archives locally; no raw objects are persisted."""
    dates = np.arange(PUBLIC_START, DEV_CUTOFF + ONE_DAY, dtype="datetime64[D]")
    bars = np.full((len(dates), len(SYMBOLS), 6), np.nan)
    aux = np.full_like(bars, np.nan)
    mark = np.full(bars.shape[:2], np.nan)
    index = np.full_like(mark, np.nan)
    term_expiry = np.full_like(mark, np.inf)
    term_close = np.full_like(mark, np.nan)
    term_index = np.full_like(mark, np.nan)
    funding_days: dict[tuple[int, int], list[tuple[int, float]]] = {}
    months = np.unique(dates.astype("datetime64[M]")).astype(str)
    # Delivery contracts are rolled to the nearest observed calendar quarter with >=14 days left.
    # The delivery expiry is public contract metadata, not a future price.
    expiries = []
    for year in range(2020, 2025):
        for month in (3, 6, 9, 12):
            month_end = (np.datetime64(f"{year}-{month:02}", "M") + np.timedelta64(1, "M")).astype(
                "datetime64[D]"
            ) - ONE_DAY
            # Binance COIN-M delivery uses the last Friday of the quarter.
            end = date.fromisoformat(str(month_end))
            expiries.append(str(month_end - np.timedelta64((end.weekday() - 4) % 7, "D")))
    tasks = [
        (kind, i, f"{symbol}USDT", month, "")
        for i, symbol in enumerate(SYMBOLS)
        for month in months
        for kind in ("spot", "fundingRate", "markPriceKlines", "indexPriceKlines")
        if kind == "spot" or month >= PERP_START
    ]
    for i, symbol in enumerate(SYMBOLS[:2]):
        for month in months:
            if month >= TERM_START:
                for expiry in expiries:
                    if month <= expiry[:7] <= str(np.datetime64(month, "M") + np.timedelta64(6, "M")):
                        tasks.append(("delivery", i, f"{symbol}USD", month, expiry))
    # Coin-M USD index (not the USD-M USDT index) is the denominator for dated basis.
    # Coin-M index files have the corresponding symbol without a delivery suffix.
    tasks += [
        ("coin_index", i, f"{symbol}USD", month, "")
        for i, symbol in enumerate(SYMBOLS[:2])
        for month in months
        if month >= TERM_START
    ]

    def download(task: tuple[str, int, str, str, str]) -> tuple[list[list[str]], int, int]:
        kind, _, symbol, month, expiry = task
        return _archive_zip(kind, symbol, month, expiry)

    stats: Counter = Counter()
    first = int(PUBLIC_START.astype(int))
    with ThreadPoolExecutor(max_workers=12) as pool:
        # Bound both download bodies and parsed rows in memory, independent of total archive length.
        for start in range(0, len(tasks), 48):
            batch = tasks[start : start + 48]
            for (kind, a, _, month, expiry), (rows, size, status) in zip(batch, pool.map(download, batch), strict=True):
                stats[f"{kind}_http_{status}"] += 1
                stats["compressed_bytes"] += size
                if stats["compressed_bytes"] >= DATA_LIMIT:
                    raise ValueError("public archive exceeded the 50 MB data budget")
                hourly: dict[int, dict[int, tuple[float, ...]]] = {}
                seen: set[int] = set()
                for row in rows:
                    ts = int(row[0])
                    day, millis = divmod(ts, DAY_MS)
                    t = day - first
                    if not 0 <= t < len(dates):
                        continue
                    if str(dates[t])[:7] != month or ts in seen:
                        raise ValueError(f"misdated or duplicate archive row: {kind} {month}")
                    seen.add(ts)
                    if kind == "fundingRate":
                        hours, rate = int(row[1]), float(row[2])
                        if not 0 < hours <= 24 or not math.isfinite(rate):
                            raise ValueError("invalid funding interval")
                        funding_days.setdefault((t, a), []).append((hours, rate))
                    elif kind == "spot":
                        end = int(row[6])
                        if millis % 3_600_000 or end != ts + 3_600_000 - 1:
                            stats["partial_hours_excluded"] += 1
                            continue
                        values = (*map(float, row[1:6]), float(row[7]))
                        if not all(map(math.isfinite, values)):
                            raise ValueError("non-finite spot candle")
                        hourly.setdefault(t, {})[millis // 3_600_000] = values
                    else:
                        price = float(row[4])
                        end = int(row[6])
                        if not math.isfinite(price) or price <= 0:
                            raise ValueError(f"invalid derivative settlement candle: {kind} {SYMBOLS[a]} {month} {ts}")
                        if millis or end != ts + DAY_MS - 1:
                            stats["partial_derivative_days_excluded"] += 1
                            continue
                        if kind == "delivery":
                            days_left = int((np.datetime64(expiry) - dates[t]).astype(int))
                            if 14 <= days_left < term_expiry[t, a]:
                                term_expiry[t, a], term_close[t, a] = days_left, price
                        else:
                            series = {"markPriceKlines": mark, "indexPriceKlines": index, "coin_index": term_index}
                            series[kind][t, a] = price
                for t, hours in hourly.items():
                    if len(hours) != 24:
                        continue
                    o, h, low, c, vol, notional = np.asarray([hours[i] for i in range(24)]).T
                    bars[t, a] = (
                        o[0],
                        h.max(),
                        low.min(),
                        c[-1],
                        vol.sum(),
                        notional.sum() / vol.sum() if (vol.sum() > 0) else c[-1],
                    )
                    aux[t, a, 3:] = [c[end - 1] / o[begin] - 1 for begin, end in SESSIONS]

    for (t, a), values in funding_days.items():
        if sum(hours for hours, _ in values) == 24:
            aux[t, a, 0] = sum(rate for _, rate in values)
    aux[..., 1] = mark / index - 1
    aux[..., 2] = (term_close / term_index - 1) * ANNUAL_DAYS / term_expiry
    tape = Tape(dates, SYMBOLS, bars, aux)
    _validate_tape(tape)
    if np.count_nonzero(np.isfinite(bars[:, :2, 3])) < 0.95 * len(dates) * 2:
        raise ValueError("insufficient primary leader archive coverage")
    return tape, dict(stats)


def _validate_baselines(dates: np.ndarray, returns: np.ndarray) -> np.ndarray:
    days = _dev_dates(dates, daily=False)
    if returns.shape != (len(days), 2) or not np.isfinite(returns).all() or (returns <= -1).any():
        raise ValueError("expected exact-date frozen B0 and Macro V3 dev returns")
    return days


def pack_dev(alpaca_file: Path, output: Path) -> None:
    """Project the verified ALPHA-14 local export to crypto and aggregate baselines only."""
    with gzip.open(alpaca_file, "rt", encoding="utf-8") as handle:
        raw = handle.read(DATA_LIMIT + 1)
    if len(raw) > DATA_LIMIT:
        raise ValueError("input preparation exceeded the data budget")
    data = json.loads(raw)
    if data["schemaVersion"] != "bayn.alpha14.inputs.v1":
        raise ValueError("expected the verified ALPHA-14 dev export")
    base_dates = _validate_baselines(np.asarray(data["equity"]["dates"]), np.asarray(data["baseline"]))
    crypto = data["crypto"]
    dates = _dev_dates(np.asarray(crypto["dates"]), daily=True)
    symbols = tuple(s.removesuffix("/USD") for s in crypto["symbols"])
    if set(symbols) != ALPACA or any(not s.endswith("/USD") for s in crypto["symbols"]):
        raise ValueError("not the registered Alpaca USD roster")
    if dates[0] != OVERLAP_START or dates[-1] != DEV_CUTOFF or base_dates[-1] != DEV_CUTOFF:
        raise ValueError("unexpected frozen archive dates")
    bars = np.asarray([[bar if bar is not None else [np.nan] * 6 for bar in row] for row in crypto["bars"]])
    alpaca = Tape(dates, symbols, bars, np.full_like(bars, np.nan))
    _validate_tape(alpaca)
    public, stats = fetch_public_dev()
    sidecars = public.between(OVERLAP_START, symbols)
    if not np.array_equal(alpaca.dates, sidecars.dates):
        raise ValueError("misaligned auxiliary series")
    keep = base_dates >= DEV_START
    with output.open("xb") as handle:
        np.savez_compressed(
            handle,
            public_dates=public.dates,
            public_bars=public.bars,
            public_aux=public.aux,
            alpaca_dates=dates,
            alpaca_symbols=symbols,
            alpaca_bars=bars,
            baseline_dates=base_dates[keep],
            baseline_returns=np.asarray(data["baseline"])[keep],
            provenance=json.dumps(stats, sort_keys=True),
        )


def load_dev(path: Path) -> tuple[Tape, Tape, np.ndarray, np.ndarray, dict]:
    if path.stat().st_size >= DATA_LIMIT:
        raise ValueError("development payload must be under 50 MB")
    with np.load(path, allow_pickle=False) as data:
        days = _dev_dates(data["public_dates"], daily=True)
        dates = _dev_dates(data["alpaca_dates"], daily=True)
        returns = data["baseline_returns"]
        baseline = _validate_baselines(data["baseline_dates"], returns)
        if (days[0], days[-1], dates[0], dates[-1]) != (PUBLIC_START, DEV_CUTOFF, OVERLAP_START, DEV_CUTOFF):
            raise ValueError("not the registered development windows")
        public = Tape(days, SYMBOLS, data["public_bars"], data["public_aux"])
        _validate_tape(public)
        symbols = tuple(data["alpaca_symbols"])
        if set(symbols) != ALPACA:
            raise ValueError("not the registered Alpaca USD roster")
        alpaca = Tape(dates, symbols, data["alpaca_bars"], public.between(OVERLAP_START, symbols).aux)
        _validate_tape(alpaca)
        provenance = json.loads(data["provenance"].item())
    return public, alpaca, baseline, returns, provenance


@dataclass(frozen=True)
class Trial:
    factor: str
    horizon: int = 28
    hedged: bool = False
    target_pct: int = 10
    inverse_vol: bool = True

    @property
    def name(self) -> str:
        book = "hedged" if self.hedged else "cash"
        sizing = "iv" if self.inverse_vol else "equal"
        return f"{self.factor}-{self.horizon}-{book}-{self.target_pct}-{sizing}"

    @property
    def turnover_budget(self) -> int:
        return 10 if self.factor.startswith(("lead", "breakout")) else 12


def registered_grid() -> tuple[Trial, ...]:
    grid = [
        Trial(factor, horizon, hedge)
        for factor in ("cmom", "liquidity", "trend")
        for horizon in HORIZONS
        for hedge in (False, True)
    ]
    grid += [Trial("trend", hedged=hedge, target_pct=15) for hedge in (False, True)]
    grid += [
        Trial(factor, hedged=hedge) for factor in ("funding_carry", "perp_basis", "lead") for hedge in (False, True)
    ]
    grid += [
        Trial(factor)
        for factor in (
            "funding_filter",
            "term_filter",
            "funding_term",
            "spot_proxy",
            "lead_asia",
            "lead_eu",
            "lead_us",
            "breakout",
            "lead_breakout",
        )
    ]
    grid += [
        Trial(factor, inverse_vol=False)
        for factor in (
            "cmom",
            "liquidity",
            "trend",
            "funding_filter",
            "funding_carry",
            "perp_basis",
            "lead",
            "lead_breakout",
        )
    ]
    return tuple(grid)


def _lag(values: Tensor, delay: int) -> Tensor:
    import torch

    prior = torch.full_like(values, torch.nan)
    prior[delay:] = values[:-delay]
    return prior


def _mean(values: Tensor, days: int, minimum: int | None = None) -> Tensor:
    import torch

    output = torch.full_like(values, torch.nan)
    if len(values) >= days:
        windows = values.unfold(0, days, 1)
        valid = windows.isfinite().sum(dim=-1)
        total = windows.nan_to_num(nan=0.0).sum(dim=-1)
        count = minimum if minimum is not None else days
        output[days - 1 :] = (total / valid.clamp_min(1)).masked_fill(valid < count, torch.nan)
    return output


def _zscore(values: Tensor, days: int = 30, minimum: int = 18) -> Tensor:
    prior = _lag(values, 1)
    mean = _mean(prior, days, minimum)
    variance = _mean(prior.square(), days, minimum) - mean.square()
    return ((values - mean) / variance.clamp_min(1e-12).sqrt()).clamp(-4, 4)


def _ranks(values: Tensor) -> Tensor:
    import torch

    valid = values.isfinite()
    left, right = values[..., :, None], values[..., None, :]
    count = valid.sum(dim=-1, keepdim=True)
    order = (left > right).sum(dim=-1) - (left < right).sum(dim=-1)
    return (order.to(values.dtype) / (count - 1).clamp_min(1)).masked_fill(~valid | (count < 2), torch.nan)


def _largest(values: Tensor, count: int) -> Tensor:
    import torch

    eligible = values.isfinite()
    top = values.masked_fill(~eligible, -torch.inf).argsort(dim=-1, descending=True, stable=True)
    return torch.zeros_like(eligible).scatter_(-1, top[:, :count], True) & eligible


@dataclass(frozen=True)
class Factors:
    momentum: dict[int, Tensor]
    market: dict[int, Tensor]
    sigma: Tensor
    beta: Tensor
    hedge: Tensor
    volume: Tensor
    vol_regime: Tensor
    funding: Tensor
    basis: Tensor
    crowd: Tensor
    term_crowd: Tensor
    proxy: Tensor
    rebound: Tensor
    lead: tuple[Tensor, ...]
    breakout: Tensor


def features(tape: Tape, device: str) -> Factors:
    """Completed-day feature panel. Short/close prices are never imputed into signals."""
    import torch

    bars = torch.as_tensor(tape.bars, dtype=torch.float64, device=device)
    aux = torch.as_tensor(tape.aux, dtype=torch.float64, device=device)
    o, high, low, close, volume, vwap = bars.unbind(-1)
    funding, basis, term, asia, europe, us = aux.unbind(-1)
    leader_columns = [i for i, symbol in enumerate(tape.symbols) if symbol in ("BTC", "ETH")]
    leaders = torch.zeros(len(tape.symbols), dtype=torch.bool, device=device)
    leaders[leader_columns] = True
    alts = torch.as_tensor([s in ALTS for s in tape.symbols], device=device)
    daily = close / _lag(close, 1) - 1
    realized = _mean(daily.square(), 20).sqrt()
    gk = (0.5 * (high / low).log().square() - (2 * math.log(2) - 1) * (close / o).log().square()).clamp_min(0)
    gk_7 = _mean(gk, 7).sqrt()
    gk_30 = _mean(gk, 30).sqrt()
    sigma = torch.maximum(realized, gk_30).clamp_min(0.002) * math.sqrt(ANNUAL_DAYS)
    eligible = sigma.isfinite() & (volume > 0)
    market_ret = daily[:, leader_columns].mean(dim=-1, keepdim=True)
    market_sigma = _mean(market_ret.square(), 20).sqrt() * math.sqrt(ANNUAL_DAYS)
    vol_regime = (0.65 / market_sigma).square().clamp(max=1).nan_to_num(nan=0)
    market_var = _mean(market_ret.square(), 60) - _mean(market_ret, 60).square()
    cov = _mean(daily * market_ret, 60) - _mean(daily, 60) * _mean(market_ret, 60)
    beta = (cov / market_var.clamp_min(1e-12)).masked_fill(~eligible, torch.nan)
    # Equal-dollar BTC/ETH portfolio; if stress excludes a leader, refit the index and hedge.
    hedge = (leaders & eligible & beta.isfinite()).to(bars.dtype)
    hedge = hedge / hedge.sum(dim=1, keepdim=True).clamp_min(1)
    moments = {h: (close / _lag(close, h) - 1).masked_fill(~eligible, torch.nan) for h in HORIZONS}
    market = {h: values[:, leader_columns].mean(dim=-1, keepdim=True) for h, values in moments.items()}
    notional = vwap * volume
    location = ((2 * close - high - low) / (high - low).clamp_min(1e-12)).clamp(-1, 1)
    volume_skew = _mean(location * notional, 7) / _mean(notional, 7).clamp_min(1.0)
    liquidity = (_mean(notional, 7) / _mean(notional, 30).clamp_min(1.0)).log() + volume_skew
    proxy = (_zscore(volume_skew) + _zscore(gk_7 / gk_30.clamp_min(1e-6))) / 2
    funding_7 = _mean(funding, 7, 4).masked_fill(~funding.isfinite(), torch.nan)
    basis_7 = _mean(basis, 7, 4).masked_fill(~basis.isfinite(), torch.nan)
    term_market = term[:, leader_columns].nanmean(dim=-1, keepdim=True)
    term_z = _zscore(term_market)
    crowd = (_zscore(funding_7) + _zscore(basis_7)) / 2
    rebound = (funding_7 < 0) & ((close / _lag(close, 3) - 1) > 0)

    shocks = []
    for returns in (daily, asia, europe, us):
        # Use the previous completed UTC day's shock and alt response, never the current session/close.
        surprise = _lag(_zscore(returns), 1)
        leader_surprise = surprise[:, leader_columns].mean(dim=-1, keepdim=True)
        shocks.append((leader_surprise - 0.5 * surprise).masked_fill(~alts | ~eligible, torch.nan))
    previous_high = torch.full_like(high, torch.nan)
    if len(high) > 20:
        previous_high[20:] = high[:-1].unfold(0, 20, 1).amax(dim=-1)
    breakout = ((close / previous_high - 1) / sigma).masked_fill(~eligible, torch.nan)
    return Factors(
        moments,
        market,
        sigma,
        beta,
        hedge,
        liquidity,
        vol_regime,
        -funding_7,
        -basis_7,
        crowd,
        term_z,
        proxy,
        rebound,
        tuple(shocks),
        breakout,
    )


def _scores(data: Factors, trial: Trial) -> tuple[Tensor, Tensor, Tensor]:
    import torch

    mom = data.momentum[trial.horizon]
    factor = trial.factor
    eligible = mom.isfinite()
    trend = mom / data.sigma
    multiplier = torch.ones_like(mom)
    if factor == "cmom":
        score, direction = mom, mom > 0
    elif factor == "liquidity":
        score, direction = _ranks(mom) + _ranks(data.volume) / 2, mom > 0
    elif factor in ("trend", "funding_filter", "term_filter", "funding_term", "spot_proxy"):
        score, direction = trend, mom > 0
        multiplier = multiplier * data.vol_regime
        if factor != "trend":
            if factor == "funding_filter":
                crowd = data.crowd
            elif factor == "term_filter":
                crowd = data.term_crowd
            elif factor == "funding_term":
                crowd = (data.crowd + data.term_crowd) / 2
            else:
                crowd = data.proxy
            # Missing observations leave unscaled trend, not fabricated funding. Pure carry excludes the row.
            crowd = crowd.nan_to_num(nan=0)
            multiplier = multiplier * (1 - 0.75 * (crowd / 2).clamp(0, 1))
            if factor in ("funding_filter", "funding_term"):
                multiplier = multiplier * (1 + torch.where(data.rebound, (-crowd / 2).clamp(0, 1) * 0.25, 0))
    elif factor in ("funding_carry", "perp_basis"):
        carry = data.funding if factor == "funding_carry" else data.basis
        score = _ranks(carry.masked_fill(~eligible, torch.nan))
        direction = score > 0
    elif factor == "breakout":
        score, direction = data.breakout, data.breakout > 0
        multiplier = multiplier * data.vol_regime
    elif factor == "lead_breakout":
        score = 0.5 * _ranks(data.lead[0]) + 0.5 * _ranks(data.breakout)
        direction = (data.lead[0] > 0) & (data.breakout > 0)
        multiplier = multiplier * data.vol_regime
    else:
        index = ("lead", "lead_asia", "lead_eu", "lead_us").index(factor)
        score, direction = data.lead[index], data.lead[index] > 0
        multiplier = multiplier * data.vol_regime
    return score.masked_fill(~eligible, torch.nan), direction, multiplier


def aims_for(data: Factors, trial: Trial) -> Tensor:
    """Rank causal tails, neutralize modeled BTC/ETH beta if shorting, cap forecast risk."""
    import torch

    score, direction, multiplier = _scores(data, trial)
    sigma = data.sigma.nan_to_num(nan=1)
    sizing = sigma.reciprocal() if trial.inverse_vol else torch.ones_like(sigma)
    if trial.hedged:
        score = score.masked_fill(~data.beta.isfinite(), torch.nan)
        best = score.nan_to_num(nan=-torch.inf).amax(dim=-1, keepdim=True)
        worst = score.nan_to_num(nan=torch.inf).amin(dim=-1, keepdim=True)
        score = score.masked_fill(best <= worst, torch.nan)
        high = _largest(score, 2)
        low = _largest((-score).masked_fill(high, torch.nan), 2)
        long, short = high * sizing, low * sizing
        raw = long / long.sum(dim=1, keepdim=True).clamp_min(1e-12)
        raw = 0.5 * (raw - short / short.sum(dim=1, keepdim=True).clamp_min(1e-12))
        beta = data.beta.nan_to_num(nan=0)
        hedge_beta = (data.hedge * beta).sum(dim=1, keepdim=True)
        wanted = (raw * beta).sum(dim=1, keepdim=True) / hedge_beta.clamp_min(0.5)
        raw = torch.where(low.any(dim=1, keepdim=True) & (hedge_beta >= 0.5), raw - wanted * data.hedge, 0)
    else:
        high = _largest(
            score.masked_fill(
                ~direction | (data.market[trial.horizon] <= 0) | ~data.market[trial.horizon].isfinite(), torch.nan
            ),
            2,
        )
        raw = high * sizing
        raw = raw / raw.sum(dim=1, keepdim=True).clamp_min(1e-12)
    risk = (raw.abs() * sigma).sum(dim=1, keepdim=True)
    gross = raw.abs().sum(dim=1, keepdim=True)
    scale = torch.maximum(risk / (trial.target_pct / 100), gross / 0.95).clamp_min(1)
    return (raw / scale) * multiplier.clamp(0, 1)


@dataclass(frozen=True)
class Replay:
    returns: Tensor  # trial, fee, UTC day
    turnover: Tensor
    fees: Tensor
    stale: Tensor


def replay(tape: Tape, aims: Tensor, trials: tuple[Trial, ...], *, lag: int = 1) -> Replay:
    """Next-open notional replay with drifting inventory, partial adjustment, a band and a hard turnover budget."""
    import torch

    if lag < 1 or aims.shape != (len(trials), len(tape.dates), len(tape.symbols)):
        raise ValueError("invalid execution lag or aim shape")
    dtype, device = aims.dtype, aims.device
    hedged = torch.tensor([trial.hedged for trial in trials], device=device)[:, None]
    if (
        not bool(aims.isfinite().all())
        or bool((aims.abs().sum(dim=-1) > 0.95 + 1e-12).any())
        or bool(((aims < 0) & ~hedged[:, :, None]).any())
    ):
        raise ValueError("expected finite unlevered aims with no shorts in the spot book")

    daily_budget = torch.tensor([trial.turnover_budget / ANNUAL_DAYS for trial in trials], dtype=dtype, device=device)[
        :, None
    ]
    fee = torch.tensor(COSTS, dtype=dtype, device=device)[None, :] / 10_000
    borrow = hedged.to(dtype) * (0.05 / ANNUAL_DAYS)  # Illustrative financing for the non-executable short book.
    tape_prices = OpeningReplay(tape.dates, tape.bars)
    overnight = torch.as_tensor(tape_prices.overnight, device=device, dtype=dtype)
    intraday = torch.as_tensor(tape_prices.intraday, device=device, dtype=dtype)
    quoted = torch.as_tensor(tape_prices.quoted, device=device)
    shape = (len(trials), len(COSTS), len(tape.dates))
    net, turnover, expenses = (torch.zeros(shape, dtype=dtype, device=device) for _ in range(3))
    stale = torch.zeros(shape, dtype=torch.bool, device=device)
    value = torch.zeros((*shape[:2], len(tape.symbols)), dtype=dtype, device=device)
    cash = torch.ones(shape[:2], dtype=dtype, device=device)
    nav = cash
    opening_ok = torch.ones(shape[:2], dtype=torch.bool, device=device)
    for t in range(lag, len(tape.dates)):
        cash = cash + value.clamp(max=0).sum(dim=-1) * borrow
        opened = value * overnight[t]
        opening_nav = cash + opened.sum(dim=-1)
        opening_ok &= opening_nav.isfinite() & (opening_nav > 0)
        held_stale = ((opened != 0) & ~quoted[t]).any(dim=-1)
        wanted = aims[:, t - lag, None, :]
        missing_leg = ((wanted != 0) & ~quoted[t]).any(dim=-1)
        target = torch.where(quoted[t], wanted, 0)
        delta = target * opening_nav[..., None] - opened
        distance = delta.abs().sum(dim=-1)
        # The band avoids small cost-inducing drift. Risk-off aims bypass the band, not the turnover budget.
        trade = ((distance >= 0.015 * opening_nav) | (target == 0).all(dim=-1)) & ~(held_stale | (hedged & missing_leg))
        cap = opening_nav * daily_budget
        delta = delta * torch.where(trade, (cap / distance.clamp_min(1e-15)).clamp(max=0.5), 0)[..., None]
        buys = delta.clamp(min=0).sum(dim=-1)
        sells = -delta.clamp(max=0).sum(dim=-1)
        affordable = ((cash + sells * (1 - fee)) / (1 + fee)).clamp_min(0)
        buy_scale = (affordable / buys.clamp_min(1e-15)).clamp(max=1)
        delta = torch.where((delta > 0) & ~hedged[..., None], delta * buy_scale[..., None], delta)
        traded = delta.abs().sum(dim=-1)
        fees_paid = fee * traded
        cash = cash - delta.sum(dim=-1) - fees_paid
        value = (opened + delta) * intraday[t]
        nav_next = cash + value.sum(dim=-1)
        net[..., t] = nav_next / nav - 1
        turnover[..., t] = traded / opening_nav
        expenses[..., t] = fees_paid / opening_nav
        stale[..., t] = held_stale
        nav = nav_next
    if not bool(opening_ok.all() & (net.isfinite() & (net > -1) & turnover.isfinite() & (turnover >= 0)).all()):
        raise ValueError("invalid NAV or turnover")
    return Replay(net, turnover, expenses, stale)


def _aims(tape: Tape, trials: tuple[Trial, ...], device: str) -> Tensor:
    import torch

    data = features(tape, device)
    return torch.stack([aims_for(data, trial) for trial in trials])


def audit_causality(tape: Tape, trials: tuple[Trial, ...], device: str) -> dict:
    """Change future spot prices/volume and auxiliary series; compare the full prior path bit for bit."""
    import torch

    cut = len(tape.dates) // 2
    bars, aux = tape.bars.copy(), tape.aux.copy()
    bars[cut + 1 :, :, [0, 1, 2, 3, 5]] *= 1.31
    bars[cut + 1 :, :, 4] *= 3
    aux[cut + 1 :] -= 0.021
    mutated = Tape(tape.dates, tape.symbols, bars, aux)
    original_aims, mutated_aims = _aims(tape, trials, device), _aims(mutated, trials, device)
    reference, modified = replay(tape, original_aims, trials), replay(mutated, mutated_aims, trials)
    for original, changed in (
        (original_aims[:, : cut + 1], mutated_aims[:, : cut + 1]),
        (reference.returns[..., : cut + 1], modified.returns[..., : cut + 1]),
        (reference.turnover[..., : cut + 1], modified.turnover[..., : cut + 1]),
    ):
        if not torch.equal(original.view(torch.int64), changed.view(torch.int64)):
            raise ValueError("future perturbation changed a past aim or replay bit")
    return {"cut": str(tape.dates[cut]), "trials": len(trials), "bitwise": True}


def paired_sessions(
    dates: np.ndarray, returns: np.ndarray, baseline_dates: np.ndarray, baseline_returns: np.ndarray
) -> tuple[np.ndarray, np.ndarray]:
    """Use the last completed UTC close before each XNYS close; never use the same civil-date UTC bar."""
    marks = baseline_dates - ONE_DAY
    keep = (marks >= dates[0]) & (marks <= dates[-1])
    if keep.sum() < 3:
        raise ValueError("insufficient exact-session baseline coverage")
    # The first interval has no previous XNYS mark within the crypto tape.
    return compound_to_sessions(dates, returns, marks[keep])[1:], baseline_returns[keep][1:]


def _fold_sharpes(returns: Tensor, masks: np.ndarray) -> np.ndarray:
    import torch

    mask = torch.as_tensor(masks, device=returns.device, dtype=returns.dtype)
    n = mask.sum(dim=1)[:, None, None]
    mean = torch.einsum("ft,mct->fmc", mask, returns) / n
    second = torch.einsum("ft,mct->fmc", mask, returns.square()) / n
    return (mean * math.sqrt(ANNUAL_DAYS) / ((second - mean.square()).clamp_min(0) * n / (n - 1)).sqrt()).cpu().numpy()


def _numbers(row: np.ndarray) -> list[float | None]:
    return [float(x) if math.isfinite(x) else None for x in row]


def _coverage(tape: Tape) -> dict:
    def observed(mask: np.ndarray) -> dict:
        found = tape.dates[mask]
        return {"first": str(found[0]) if len(found) else None, "days": len(found)}

    return {
        symbol: {
            "spot": observed(np.isfinite(tape.bars[:, i, 3])),
            **{
                key: observed(np.isfinite(tape.aux[:, i, j]))
                for j, key in enumerate(("funding", "perp_basis", "dated_basis", "Asia", "EU", "US"))
                if j < 4
            },
        }
        for i, symbol in enumerate(tape.symbols)
    }


def _row(returns: np.ndarray, turnover: np.ndarray) -> dict:
    return {**performance(returns, ANNUAL_DAYS), "annual_turnover": float(turnover.mean() * ANNUAL_DAYS)}


def _vetoes(row: dict, pbo: float | None, ranked: int) -> list[str]:
    cost15, cost25 = (row["costs"][str(bp)] for bp in (15, 25))
    drawdown = row["yearly_25bp"]["2022"]["maxDrawdown"]
    corr = row["correlation_25bp"]
    return [
        name
        for name, passed in (
            ("short_book", not row["spec"]["hedged"]),
            ("SR15", cost15["sharpe"] is not None and cost15["sharpe"] >= 1.00),
            ("SR25", cost25["sharpe"] is not None and cost25["sharpe"] >= 0.85),
            ("PBO", pbo is not None and pbo < 0.25 and ranked == 20),
            ("DSR", row["dsr"] is not None and row["dsr"] > 0),
            ("CPCV", row["passing_splits"] >= 16),
            ("rho_B0", corr["B0"] is not None and abs(corr["B0"]) < 0.20),
            ("rho_MacroV3", corr["MacroV3"] is not None and abs(corr["MacroV3"]) < 0.20),
            ("turnover", cost25["annual_turnover"] <= row["turnover_limit"] + 1e-10),
            ("2022_MaxDD", drawdown is not None and drawdown < 0.20),
            *(
                (name, result["sharpe"] is not None and result["sharpe"] > 0 and result["maxDrawdown"] < 0.20)
                for name, result in row["stress_25bp"].items()
            ),
        )
        if not passed
    ]


def sweep(tape: Tape, dates: np.ndarray, bases: np.ndarray, device: str) -> dict:
    """Score the fixed grid, keeping independent replay state for each candidate and fee."""
    _validate_tape(tape)
    trials = registered_grid()
    ids = [trial.name for trial in trials]
    aims = _aims(tape, trials, device)
    run = replay(tape, aims, trials)
    stress = {"lag_plus_one": replay(tape, aims, trials, lag=2)}
    for symbol in ("BTC", "SOL"):
        reduced = tape.between(tape.dates[0], tuple(s for s in tape.symbols if s != symbol))
        stress[f"ex_{symbol}"] = replay(reduced, _aims(reduced, trials, device), trials)

    use = tape.dates >= DEV_START
    calendar = tape.dates[use]
    live = run.returns[..., use]
    p15, p25 = COSTS.index(15), COSTS.index(25)
    net, turnover = live.cpu().numpy(), run.turnover[..., use].cpu().numpy()
    fee_drag, stale = run.fees[..., use].cpu().numpy(), run.stale[..., use].cpu().numpy()
    scenarios = {
        k: (v.returns[:, p25, use].cpu().numpy(), v.turnover[:, p25, use].cpu().numpy()) for k, v in stress.items()
    }
    splits = generate_cpcv_splits(len(calendar), n_groups=6, k_test_groups=3, purge_sessions=20, embargo_sessions=5)
    train, test = (np.zeros((len(splits), len(calendar)), dtype=bool) for _ in range(2))
    for i, split in enumerate(splits):
        train[i, split.train_indices] = True
        test[i, split.test_indices] = True
    train_sr, test_sr = (_fold_sharpes(live, mask) for mask in (train, test))
    pbo = compute_pbo(train_sr[:, :, p25], test_sr[:, :, p25], ids)
    ranked = sum(item["oosRelativeRank"] is not None for item in pbo.split_selections)
    full_sd = net[:, p25].std(axis=1, ddof=1)
    dispersions = net[:, p25].mean(axis=1)[full_sd > 0] / full_sd[full_sd > 0]
    trial_std = float(dispersions.std(ddof=1)) if len(dispersions) > 1 else 0.0
    years = calendar.astype("datetime64[Y]").astype(str)
    drawdown_windows = {"Terra": ("2022-05-07", "2022-05-16"), "FTX": ("2022-11-06", "2022-11-15")}
    rows = {}
    for i, trial in enumerate(trials):
        dsr, dsr_null = deflated_sharpe_ratio(net[i, p25], len(trials), trial_std)
        paired, baseline = paired_sessions(calendar, net[i, p25], dates, bases)
        rho = {
            key: pearson_corr(paired, series) if np.std(paired) > 0 and np.std(series) > 0 else None
            for key, series in zip(("B0", "MacroV3"), baseline.T, strict=True)
        }
        row = {
            "spec": asdict(trial),
            "turnover_limit": trial.turnover_budget,
            "costs": {
                str(bp): {
                    **_row(net[i, j], turnover[i, j]),
                    "annual_fee_drag": float(fee_drag[i, j].mean() * ANNUAL_DAYS),
                    "stale_days": int(stale[i, j].sum()),
                }
                for j, bp in enumerate(COSTS)
            },
            "dsr": dsr,
            "dsr_null_daily_sharpe": dsr_null,
            "correlation_25bp": rho,
            "xnys_pairs": len(paired),
            "passing_splits": int(((test_sr[:, i, p15] >= 1.0) & (test_sr[:, i, p25] >= 0.85)).sum()),
            "test_sr_15bp": _numbers(test_sr[:, i, p15]),
            "test_sr_25bp": _numbers(test_sr[:, i, p25]),
            "stress_25bp": {k: _row(r[i], t[i]) for k, (r, t) in scenarios.items()},
            "yearly_25bp": {y: _row(net[i, p25, years == y], turnover[i, p25, years == y]) for y in sorted(set(years))},
            "bear_events_25bp": {
                key: {
                    k: metric
                    for k, metric in performance(
                        net[i, p25, (calendar >= np.datetime64(start)) & (calendar <= np.datetime64(end))], ANNUAL_DAYS
                    ).items()
                    if k in ("totalReturn", "maxDrawdown")
                }
                for key, (start, end) in drawdown_windows.items()
            },
        }
        row["dev_vetoes"] = _vetoes(row, pbo.pbo, ranked)
        rows[trial.name] = row
    return {
        "scored_dates": [str(calendar[0]), str(calendar[-1])],
        "days": len(calendar),
        "coverage": _coverage(tape),
        "pbo_25bp": pbo.pbo,
        "ranked_splits": ranked,
        "splits": [
            {**s, "test_groups": list(f.test_groups)} for s, f in zip(pbo.split_selections, splits, strict=True)
        ],
        "trials": rows,
    }


def develop(path: Path, *, device: str) -> dict:
    import torch

    if device == "cuda" and (not torch.cuda.is_available() or "L4" not in torch.cuda.get_device_name()):
        raise ValueError("CUDA development evidence requires a Colab NVIDIA L4")
    public, alpaca, dates, bases, provenance = load_dev(path)
    start = time.monotonic()
    with torch.inference_mode():
        causal = audit_causality(public, registered_grid(), device)
        tracks = {
            "binance_extended": sweep(public, dates, bases, device),
            "alpaca_overlap": sweep(alpaca, dates, bases, device),
            "binance_matched_overlap": sweep(public.between(OVERLAP_START, alpaca.symbols), dates, bases, device),
        }
    qualified = [
        trial.name
        for trial in registered_grid()
        if all(not tracks[k]["trials"][trial.name]["dev_vetoes"] for k in ("binance_extended", "alpaca_overlap"))
    ]
    code_sha = hashlib.sha256(Path(__file__).read_bytes()).hexdigest()
    grid = json.dumps([asdict(trial) for trial in registered_grid()], sort_keys=True, separators=(",", ":"))
    grid_sha = hashlib.sha256(grid.encode()).hexdigest()
    cold_start = None
    if device == "cuda" and len(qualified) == 1:
        spec = {
            "name": qualified[0],
            "trial": tracks["alpaca_overlap"]["trials"][qualified[0]]["spec"],
            "code_sha256": code_sha,
            "grid_sha256": grid_sha,
            "holdout": ["2024-01-02", "2026-11-25"],
        }
        digest = hashlib.sha256(json.dumps(spec, sort_keys=True, separators=(",", ":")).encode()).hexdigest()
        cold_start = {"spec": spec, "sha256": digest}
    return {
        "device": torch.cuda.get_device_name() if device == "cuda" else "CPU (diagnostic only)",
        "cuda": torch.version.cuda if device == "cuda" else None,
        "torch": str(torch.__version__),
        "numpy": np.__version__,
        "seconds": time.monotonic() - start,
        "data_sha256": hashlib.sha256(path.read_bytes()).hexdigest(),
        "max_date": str(max(public.dates[-1], alpaca.dates[-1], dates[-1])),
        "code_sha256": code_sha,
        "grid_sha256": grid_sha,
        "cost_bps_per_side": COSTS,
        "cpcv": {"n_groups": 6, "k_test": 3, "purge": 20, "embargo": 5},
        "bitwise_causality": causal,
        "public_source": provenance,
        "tracks": tracks,
        "qualified": qualified,
        "frozen_candidate": cold_start,
        "sealed_holdout": {"status": "untouched", "looks_consumed": 0},
    }


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="command", required=True)
    pack = commands.add_parser("pack-dev")
    pack.add_argument("alpaca", type=Path)
    pack.add_argument("output", type=Path)
    run = commands.add_parser("develop")
    run.add_argument("dev", type=Path)
    run.add_argument("output", type=Path)
    run.add_argument("--device", choices=("cpu", "cuda"), required=True)
    args = parser.parse_args()
    if args.command == "pack-dev":
        pack_dev(args.alpaca, args.output)
    else:
        result = develop(args.dev, device=args.device)
        with args.output.open("x", encoding="utf-8") as handle:
            json.dump(result, handle, allow_nan=False, separators=(",", ":"))
            handle.write("\n")


if __name__ == "__main__":
    main()
