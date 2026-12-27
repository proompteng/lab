"""ALPHA-23 offline spot research. Settlement rates are signals, never spot P&L."""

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
from itertools import product
from pathlib import Path
from urllib.error import HTTPError
from urllib.request import urlopen

import numpy as np
from numpy.lib.stride_tricks import sliding_window_view

from bayn_research.models.crypto_risk_factors import paired_sessions
from bayn_research.validation.cpcv import (
    annualized_sharpe,
    compute_pbo,
    deflated_sharpe_ratio,
    generate_cpcv_splits,
    pearson_corr,
)
from bayn_research.validation.portfolio import performance

PUBLIC_START = np.datetime64("2017-10-01")
DEV_START = np.datetime64("2018-01-01")
OVERLAP_START = np.datetime64("2022-01-01")
DEV_END = np.datetime64("2023-12-29")
SYMBOLS = ("BTC", "ETH", "SOL", "AVAX", "LINK", "LTC", "BCH", "UNI", "DOGE", "AAVE", "XRP")
ALPACA_SYMBOLS = tuple(symbol for symbol in SYMBOLS if symbol != "BCH")
FEE_BPS = (5, 15, 25)
ANNUAL_DAYS = 365
DAILY_TURNOVER_CAP = 10 / ANNUAL_DAYS
ORDER_TURNOVER_CAP = 0.90 * DAILY_TURNOVER_CAP
TOLERANCE = 1e-12
DAY_MS = 86_400_000
FUNDING_MS = DAY_MS // 3
DATA_LIMIT = 50_000_000
VISION = "https://data.binance.vision/data/"


@dataclass(frozen=True)
class Trial:
    name: str
    family: str
    horizons: tuple[int, ...] = (28,)
    funding_days: int = 0
    crowded_multiplier: float = 0.0
    negative_only: bool = False
    standalone_risk: float = 0.10
    deadband: float = 0.015


def registered_grid() -> tuple[Trial, ...]:
    """Sixteen frozen rules, applied to three tapes (48 trial/tape evaluations)."""
    return (
        *(
            Trial(f"a-{days}d-{mode}", "A", funding_days=days, crowded_multiplier=multiplier)
            for days, (mode, multiplier) in product((7, 14), (("cash", 0.0), ("half", 0.5)))
        ),
        *(
            Trial(f"b-{days}d-{mode}", "B", funding_days=days, negative_only=mode == "negative")
            for days, mode in product((7, 14), ("negative", "low"))
        ),
        *(
            Trial(
                f"c-{mode}-risk{risk}-band{band}",
                "C",
                horizons=horizons,
                standalone_risk=risk / 100,
                deadband=band / 1_000,
            )
            for (mode, horizons), risk, band in product((("28d", (28,)), ("blend", (14, 28, 60))), (10, 15), (0, 15))
        ),
    )


@dataclass(frozen=True)
class Tape:
    dates: np.ndarray
    symbols: tuple[str, ...]  # base assets, in stable tie-break order
    prices: np.ndarray  # (day, asset, open/close); NaN denotes unobserved
    funding: np.ndarray  # (day, asset); NaN unless all three 8h settlements are observed

    def overlap(self, prices: np.ndarray | None = None) -> Tape:
        rows = self.dates >= OVERLAP_START
        cols = [self.symbols.index(symbol) for symbol in ALPACA_SYMBOLS]
        return Tape(
            self.dates[rows],
            ALPACA_SYMBOLS,
            self.prices[rows][:, cols] if prices is None else prices,
            self.funding[rows][:, cols],
        )


def _dev_dates(raw: np.ndarray, *, daily: bool) -> np.ndarray:
    dates = raw.astype("datetime64[D]")
    if (
        dates.ndim != 1
        or len(dates) < 2
        or np.isnat(dates).any()
        or (dates[-1] > DEV_END)
        or np.any(raw.astype("datetime64[ns]") != dates.astype("datetime64[ns]"))
        or np.any(np.diff(dates).astype(int) < 1)
        or (daily and np.any(np.diff(dates).astype(int) != 1))
    ):
        raise ValueError("expected ordered development dates no later than 2023-12-29")
    return dates


def _validate_tape(tape: Tape) -> None:
    _dev_dates(tape.dates, daily=True)
    shape = (len(tape.dates), len(tape.symbols))
    if (
        tape.prices.shape != (*shape, 2)
        or tape.funding.shape != shape
        or len(set(tape.symbols)) != len(tape.symbols)
        or not {"BTC", "ETH"} <= set(tape.symbols) <= set(SYMBOLS)
        or np.isinf(tape.prices).any()
        or np.isinf(tape.funding).any()
        or (tape.prices[np.isfinite(tape.prices)] <= 0).any()
        or np.any(np.isfinite(tape.prices[..., 0]) != np.isfinite(tape.prices[..., 1]))
    ):
        raise ValueError("invalid spot/funding panel")


def _archive_rows(kind: str, symbol: str, month: str) -> tuple[list[list[str]], int]:
    pair = f"{symbol}USDT"
    path = (
        f"spot/monthly/klines/{pair}/1d/{pair}-1d-{month}"
        if kind == "spot"
        else f"futures/um/monthly/fundingRate/{pair}/{pair}-fundingRate-{month}"
    )
    for attempt in range(3):
        try:
            with urlopen(f"{VISION}{path}.zip", timeout=15) as response:
                body = response.read(64_001)
            break
        except HTTPError as exc:
            status = exc.code
            exc.close()
            if status == 404:
                return [], 0
            if status not in (429, 500, 502, 503, 504) or attempt == 2:
                raise RuntimeError(f"Binance Vision HTTP {status}: {path}") from exc
        except OSError:
            if attempt == 2:
                raise
        time.sleep(2**attempt)
    if not 0 < len(body) <= 64_000:
        raise ValueError(f"invalid archive size: {path}")
    with zipfile.ZipFile(io.BytesIO(body)) as archive:
        (member,) = archive.infolist()
        if member.file_size > 64_000:
            raise ValueError(f"invalid inflated archive size: {path}")
        with archive.open(member) as handle:
            rows = list(csv.reader(io.TextIOWrapper(handle, encoding="ascii")))
    return rows, len(body)


def _admit_archive(
    kind: str, month: str, rows: list[list[str]], prices: np.ndarray, slots: np.ndarray, stats: Counter
) -> None:
    first = int(PUBLIC_START.astype(int))
    seen: set[tuple[int, int]] = set()
    off_schedule: set[int] = set()
    for row in rows:
        if not row or row[0] in ("open_time", "calc_time"):
            continue
        epoch = int(row[0])
        day, millis = divmod(epoch, DAY_MS)
        if str(np.datetime64(day, "D"))[:7] != month:
            raise ValueError(f"misdated Binance {kind} row in {month}")
        t = day - first
        # December ZIPs are read only locally. Never decode values past the dev boundary.
        if not 0 <= t < len(prices):
            stats[f"{kind}_out_of_window_rows"] += 1
            continue
        slot = 0
        if kind == "spot":
            if millis or int(row[6]) != epoch + DAY_MS - 1:
                stats["partial_spot_days"] += 1
                continue
            opening, high, low, close, volume = map(float, row[1:6])
            if (
                not all(map(math.isfinite, (opening, high, low, close, volume)))
                or not 0 < low <= min(opening, close) <= max(opening, close) <= high
                or volume < 0
            ):
                raise ValueError(f"invalid Binance spot bar in {month}")
            prices[t] = (opening, close)
        else:
            slot, delay = divmod(millis, FUNDING_MS)
            if int(row[1]) != 8 or delay >= 60_000:
                stats["non_8h_or_off_schedule_settlements"] += 1
                off_schedule.add(t)
                continue
            rate = float(row[2])
            if not math.isfinite(rate):
                raise ValueError(f"invalid Binance funding rate in {month}")
            slots[t, slot] = rate
        if (t, slot) in seen:
            raise ValueError(f"duplicate Binance {kind} settlement/bar slot in {month}")
        seen.add((t, slot))
    if off_schedule:
        slots[list(off_schedule)] = np.nan
        stats["off_schedule_funding_days"] += len(off_schedule)


def fetch_public_dev() -> tuple[Tape, dict]:
    dates = np.arange(PUBLIC_START, DEV_END + np.timedelta64(1, "D"))
    prices = np.full((len(dates), len(SYMBOLS), 2), np.nan)
    slots = np.full((len(dates), len(SYMBOLS), 3), np.nan)
    months = np.unique(dates.astype("datetime64[M]")).astype(str)
    jobs = [
        (kind, symbol, month)
        for kind, symbol, month in product(("spot", "funding"), SYMBOLS, months)
        if kind == "spot" or month >= "2019-09"
    ]
    stats: Counter = Counter()
    with ThreadPoolExecutor(max_workers=12) as pool:
        for start in range(0, len(jobs), 48):
            batch = jobs[start : start + 48]
            responses = pool.map(lambda job: _archive_rows(*job), batch)
            for (kind, symbol, month), (rows, size) in zip(batch, responses, strict=True):
                stats[f"{kind}_http_{200 if size else 404}"] += 1
                stats["compressed_bytes"] += size
                if stats["compressed_bytes"] >= DATA_LIMIT:
                    raise ValueError("Binance files exceeded the public data budget")
                i = SYMBOLS.index(symbol)
                _admit_archive(kind, month, rows, prices[:, i], slots[:, i], stats)
    # Ordinary sum propagates NaN if any of the three required 8h settlements is missing.
    tape = Tape(dates, SYMBOLS, prices, slots.sum(axis=-1))
    _validate_tape(tape)
    for leader in ("BTC", "ETH"):
        i = SYMBOLS.index(leader)
        if np.isfinite(prices[:, i, 0]).mean() < 0.95 or np.isfinite(tape.funding[:, i]).sum() < 365:
            raise ValueError(f"insufficient public spot or settlement coverage: {leader}")
    return tape, dict(stats)


def _baselines(dates: np.ndarray, returns: np.ndarray) -> np.ndarray:
    days = _dev_dates(dates, daily=False)
    if (
        days[0] != DEV_START + np.timedelta64(1, "D")
        or days[-1] != DEV_END
        or returns.shape != (len(days), 2)
        or not np.isfinite(returns).all()
        or (returns <= -1).any()
    ):
        raise ValueError("expected aligned B0 and Macro V3 development returns")
    return days


def pack_dev(exact_export: Path, output: Path) -> None:
    """Project the verified local ALPHA-14 dev export; never copy its equity bars."""
    with gzip.open(exact_export, "rb") as handle:
        raw = handle.read(DATA_LIMIT + 1)
    if len(raw) > DATA_LIMIT:
        raise ValueError("dev export exceeded the data budget")
    data = json.loads(raw)
    if data["schemaVersion"] != "bayn.alpha14.inputs.v1":
        raise ValueError("expected verified ALPHA-14 export")
    dates = _dev_dates(np.asarray(data["equity"]["dates"]), daily=False)
    keep = dates >= DEV_START
    baseline = np.asarray(data["baseline"])[keep]
    dates = _baselines(dates[keep], baseline)
    crypto = data["crypto"]
    alpaca_dates = _dev_dates(np.asarray(crypto["dates"]), daily=True)
    names = [f"{s}/USD" for s in ALPACA_SYMBOLS]
    if sorted(crypto["symbols"]) != sorted(names) or (alpaca_dates[0], alpaca_dates[-1]) != (OVERLAP_START, DEV_END):
        raise ValueError("expected the fixed Alpaca USD roster and exact overlap dates")
    cols = [crypto["symbols"].index(name) for name in names]
    bars = np.asarray([[bar if bar is not None else [np.nan] * 6 for bar in row] for row in crypto["bars"]])
    exact = bars[:, cols][..., (0, 3)]
    public, stats = fetch_public_dev()
    alpaca = public.overlap(exact)
    _validate_tape(alpaca)
    if not np.array_equal(alpaca.dates, alpaca_dates):
        raise ValueError("public and exact Alpaca dates disagree")
    with output.open("xb") as handle:
        np.savez_compressed(
            handle,
            public_dates=public.dates,
            public_prices=public.prices,
            public_funding=public.funding,
            alpaca_dates=alpaca.dates,
            alpaca_prices=alpaca.prices,
            baseline_dates=dates,
            baseline_returns=baseline,
            source=json.dumps(stats, sort_keys=True),
        )


def load_dev(path: Path) -> tuple[Tape, Tape, np.ndarray, np.ndarray, dict]:
    if path.stat().st_size >= DATA_LIMIT:
        raise ValueError("dev bundle exceeded the data budget")
    with np.load(path, allow_pickle=False) as bundle:
        days = _dev_dates(bundle["public_dates"], daily=True)
        exact_days = _dev_dates(bundle["alpaca_dates"], daily=True)
        returns = bundle["baseline_returns"]
        baseline = _baselines(bundle["baseline_dates"], returns)
        if (days[0], days[-1], exact_days[0], exact_days[-1]) != (PUBLIC_START, DEV_END, OVERLAP_START, DEV_END):
            raise ValueError("not the registered development windows")
        public = Tape(days, SYMBOLS, bundle["public_prices"], bundle["public_funding"])
        _validate_tape(public)
        exact = public.overlap(bundle["alpaca_prices"])
        _validate_tape(exact)
        return public, exact, baseline, returns, json.loads(bundle["source"].item())


def _rolling_mean(values: np.ndarray, days: int) -> np.ndarray:
    mean = np.full_like(values, np.nan)
    if len(values) >= days:
        mean[days - 1 :] = sliding_window_view(values, days, axis=0).mean(axis=-1)
    return mean


def _prior_decile(values: np.ndarray) -> np.ndarray:
    out = np.full_like(values, np.nan)
    if len(values) > 90:
        windows = sliding_window_view(values[:-1], 90, axis=0)
        out[90:] = np.where(np.isfinite(windows).all(axis=-1), np.partition(windows, 80, axis=-1)[..., 80], np.nan)
    return out


def _percentiles(values: np.ndarray) -> np.ndarray:
    present = np.isfinite(values)
    left, right = values[..., :, None], values[..., None, :]
    less, more = (left > right).sum(axis=-1), (left < right).sum(axis=-1)
    peers = present.sum(axis=-1, keepdims=True) - 1
    return np.where(present & (peers > 0), 0.5 + 0.5 * (less - more) / np.maximum(peers, 1), np.nan)


def _top_two(scores: np.ndarray) -> np.ndarray:
    quoted = np.isfinite(scores)
    order = np.argsort(np.where(quoted, -scores, np.inf), axis=-1, kind="stable")
    picks = np.zeros_like(quoted)
    np.put_along_axis(picks, order[:, :2], True, axis=-1)
    return picks & quoted


def close_aims(tape: Tape, trials: tuple[Trial, ...]) -> np.ndarray:
    """Compute completed-day aims, which replay admits only at the next UTC open."""
    closes = tape.prices[..., 1]
    leaders = [tape.symbols.index(symbol) for symbol in ("BTC", "ETH")]
    simple = np.full_like(closes, np.nan)
    simple[1:] = closes[1:] / closes[:-1] - 1
    asset_sigma = (_rolling_mean(simple**2, 30) * ANNUAL_DAYS) ** 0.5
    market_var = _rolling_mean(simple[:, leaders].mean(axis=1) ** 2, 30) * ANNUAL_DAYS
    vol_scale = np.minimum(1.0, 0.60**2 / np.maximum(market_var, TOLERANCE))

    momentum = {}
    for horizon in (14, 28, 60):
        signal = np.full_like(closes, np.nan)
        signal[horizon:] = closes[horizon:] / closes[:-horizon] - 1
        momentum[horizon] = np.where(np.isfinite(_rolling_mean(closes, horizon + 1)), signal, np.nan)
    trend = (momentum[28] > 0) & (asset_sigma > 0) & np.isfinite(vol_scale[:, None])
    risk_on = momentum[28][:, leaders].mean(axis=1) > 0
    funding = {days: _rolling_mean(tape.funding, days) for days in (7, 14)}
    crowding = {days: _prior_decile(values) for days, values in funding.items()}
    market_funding = {days: values[:, leaders].mean(axis=1) for days, values in funding.items()}
    market_open = {days: values <= _prior_decile(values) for days, values in market_funding.items()}
    blended = np.mean([_percentiles(momentum[h]) for h in (14, 28, 60)], axis=0)
    aims = []
    for trial in trials:
        decay = 1.0
        if trial.family == "A":
            rates, decile = funding[trial.funding_days], crowding[trial.funding_days]
            eligible = trend & risk_on[:, None]
            scores = np.where(eligible, momentum[28], np.nan)
            decay = np.where(
                np.isfinite(rates) & np.isfinite(decile), np.where(rates > decile, trial.crowded_multiplier, 1.0), 0.0
            )
        elif trial.family == "B":
            rates = np.where(trend, funding[trial.funding_days], np.nan)
            low = rates < 0 if trial.negative_only else _percentiles(rates) <= 1 / 3
            scores = np.where(low & market_open[trial.funding_days][:, None], -rates, np.nan)
        else:
            scores = np.where(trend & risk_on[:, None], momentum[28] if trial.horizons == (28,) else blended, np.nan)
        picks = _top_two(scores)
        weights = picks / np.maximum(picks.sum(axis=-1, keepdims=True), 1)
        book_sigma = (weights * np.nan_to_num(asset_sigma)).sum(axis=-1)
        gross = np.minimum(1.0, trial.standalone_risk / np.maximum(book_sigma, TOLERANCE))
        aims.append(weights * decay * (gross * np.nan_to_num(vol_scale))[:, None])
    return np.stack(aims)


@dataclass(frozen=True)
class Replay:
    returns: np.ndarray  # trial, fee, day
    turnover: np.ndarray
    order_units: np.ndarray  # trial, fee, day, asset; signed fixed quantities submitted before the open


def replay(tape: Tape, aims: np.ndarray, trials: tuple[Trial, ...], fees_bps: tuple[int, ...] = FEE_BPS) -> Replay:
    """Submit fixed units sized at the preceding close; today's open only prices or rejects fills."""
    if (
        aims.shape != (len(trials), *tape.funding.shape)
        or not np.isfinite(aims).all()
        or (aims < 0).any()
        or (aims.sum(axis=-1) > 1 + TOLERANCE).any()
        or not fees_bps
        or not all(0 <= fee <= 100 for fee in fees_bps)
    ):
        raise ValueError("invalid long-only aims or fees")
    fees = np.asarray(fees_bps) / 10_000
    band = np.asarray([trial.deadband for trial in trials])[:, None, None]
    shape = (len(trials), len(fees), len(tape.dates))
    net, turnover = np.zeros(shape), np.zeros(shape)
    orders = np.zeros((*shape, len(tape.symbols)))
    units = np.zeros((*shape[:2], len(tape.symbols)))
    cash = np.ones(shape[:2])
    nav = cash.copy()
    close = tape.prices[0, :, 1]
    marks = np.nan_to_num(close)
    for t in range(1, len(tape.dates)):
        fresh = np.isfinite(close)
        stale = ((units > 0) & ~fresh).any(axis=-1)
        wanted = aims[:, None, t - 1]
        delta = nav[..., None] * wanted - units * marks
        outside_band = (abs(delta) > band * nav[..., None]) | (wanted == 0)
        delta = np.where(fresh & ~stale[..., None] & outside_band, delta, 0.0)
        cap = nav * ORDER_TURNOVER_CAP  # Leave room for an opening gap without resizing orders.
        delta *= (cap / np.maximum(np.abs(delta).sum(axis=-1), cap))[..., None]
        buy = delta.clip(min=0).sum(axis=-1)
        sell = -delta.clip(max=0).sum(axis=-1)
        buying_power = np.maximum((cash + sell * (1 - fees)) / (1 + fees), 0.0)
        buy_scale = np.minimum(1.0, buying_power / np.maximum(buy, TOLERANCE))
        delta = np.where(delta > 0, delta * buy_scale[..., None], delta)

        requested = np.maximum(delta / np.where(fresh, marks, 1.0), -units)
        orders[:, :, t] = requested
        opening, close = tape.prices[t].T
        quoted = np.isfinite(opening)
        open_nav = cash + (units * np.where(quoted, opening, marks)).sum(axis=-1)
        open_price = np.where(quoted, opening, 0.0)
        notional = requested * open_price
        missing = ((units > 0) & ~quoted).any(axis=-1)
        fills = np.where(
            quoted & (~missing & (abs(notional).sum(axis=-1) <= open_nav * DAILY_TURNOVER_CAP))[..., None],
            requested,
            0.0,
        )
        # Settle sells first. If the opening gap exhausts buying power, cancel the buy basket.
        sell = -(fills.clip(max=0) * open_price).sum(axis=-1)
        buy = (fills.clip(min=0) * open_price).sum(axis=-1)
        funded = buy * (1 + fees) <= cash + sell * (1 - fees)
        fills = np.where((fills > 0) & ~funded[..., None], 0.0, fills)
        traded = (abs(fills) * open_price).sum(axis=-1)
        cash -= (fills * open_price).sum(axis=-1) + fees * traded
        units += fills
        turnover[:, :, t] = traded / open_nav
        marks = np.where(np.isfinite(close), close, np.where(quoted, opening, marks))
        new_nav = cash + (units * marks).sum(axis=-1)
        net[:, :, t] = new_nav / nav - 1
        nav = new_nav
    if not np.isfinite(net).all() or (net <= -1).any():
        raise ValueError("nonfinite returns or nonpositive NAV during spot replay")
    return Replay(net, turnover, orders)


def audit_orders(tape: Tape, trials: tuple[Trial, ...], reference: Replay) -> dict:
    """Shock both the future and the execution day's close at a non-vacuous order day."""
    has_order = (abs(reference.order_units) > TOLERANCE).any(axis=-1)
    active = np.flatnonzero((has_order & (reference.turnover > 0)).any(axis=(0, 1)))
    if len(active) < 2:
        raise ValueError("insufficient active orders for causality audit")
    cut = int(active[len(active) // 2])
    if cut == len(tape.dates) - 1:
        cut = int(active[-2])
    shocks = np.linspace(0.67, 1.71, len(tape.symbols))
    future, close, settlements = tape.prices.copy(), tape.prices.copy(), tape.funding.copy()
    future[cut + 1 :] *= shocks[:, None]
    settlements[cut + 1 :] = -settlements[cut + 1 :] + 0.013
    close[cut, :, 1] *= shocks

    errors = {}
    for label, prices, funding in (("future_bars", future, settlements), ("same_bar_close", close, tape.funding)):
        changed = Tape(tape.dates, tape.symbols, prices, funding)
        actual = replay(changed, close_aims(changed, trials), trials)
        if label == "same_bar_close" and np.array_equal(actual.returns[..., cut], reference.returns[..., cut]):
            raise ValueError("same-close shock did not reach valuation")
        error = float(np.max(abs(actual.order_units[:, :, : cut + 1] - reference.order_units[:, :, : cut + 1])))
        if not error < TOLERANCE:
            raise ValueError(f"{label} changed submitted units by {error:g}")
        errors[label] = error
    return {"date": str(tape.dates[cut]), "active_trial_fee_books": int(has_order[..., cut].sum()), **errors}


def _fold_sharpes(net: np.ndarray, masks: np.ndarray, device: str) -> np.ndarray:
    """Score all trial/fee paths against all masks with two float64 matrix products."""
    flat = net.reshape(-1, net.shape[-1]).T
    mask = masks.astype(np.float64)
    if device == "cuda":
        import torch

        flat = torch.as_tensor(flat, device="cuda")
        mask = torch.as_tensor(mask, device="cuda")
    n = mask.sum(axis=1, keepdims=True)
    mean = (mask @ flat) / n
    variance = ((mask @ (flat**2)) / n - mean**2) * n / (n - 1)
    if device == "cuda":
        mean, variance = mean.cpu().numpy(), variance.cpu().numpy()
    scores = np.full_like(mean, np.nan)
    np.divide(mean * math.sqrt(ANNUAL_DAYS), np.sqrt(variance.clip(min=0)), out=scores, where=variance > 0)
    return scores.reshape(len(masks), *net.shape[:-1])


def _paired_metrics(
    dates: np.ndarray, returns: np.ndarray, baseline_dates: np.ndarray, baseline_returns: np.ndarray
) -> dict:
    paired, baseline = paired_sessions(dates, returns, baseline_dates, baseline_returns)
    b0, macro = baseline.T
    mix = (b0 + macro) / 2
    base_sr = annualized_sharpe(mix)
    blended_sr = annualized_sharpe(0.90 * mix + 0.10 * paired)
    return {
        "xnys_pairs": len(paired),
        "rho_b0": pearson_corr(paired, b0) if np.ptp(paired) > 0 and np.ptp(b0) > 0 else None,
        "rho_macro_v3": pearson_corr(paired, macro) if np.ptp(paired) > 0 and np.ptp(macro) > 0 else None,
        "baseline_sharpe": base_sr,
        "blend_sharpe": blended_sr,
        "sharpe_lift": None if base_sr is None or blended_sr is None else blended_sr - base_sr,
    }


def _vetoes(row: dict, pbo: float | None, ranked_splits: int) -> list[str]:
    low, high = (row["costs"][str(fee)] for fee in (15, 25))
    gates = {
        "pbo": ranked_splits == 20 and pbo is not None and pbo < 0.25,
        "positive_splits": row["positive_splits"] >= 16,
        "cost_floor_splits": row["cost_floor_splits"] >= 16,
        "sharpe_15bp": low["sharpe"] is not None and low["sharpe"] >= 1.15,
        "sharpe_25bp": high["sharpe"] is not None and high["sharpe"] >= 1.00,
        "rho_b0": high["rho_b0"] is not None and abs(high["rho_b0"]) < 0.20,
        "rho_macro_v3": high["rho_macro_v3"] is not None and abs(high["rho_macro_v3"]) < 0.20,
        "sharpe_lift": all(side["sharpe_lift"] is not None and side["sharpe_lift"] > 0 for side in (low, high)),
        "dsr": row["dsr"] is not None and row["dsr"] > 0,
        "2022_drawdown": row["drawdown_2022_25bp"] < 0.20,
    }
    return [name for name, passes in gates.items() if not passes]


def _observed(dates: np.ndarray, values: np.ndarray) -> dict:
    found = dates[np.isfinite(values)]
    return {"days": len(found), "first": str(found[0]) if len(found) else None}


def sweep(tape: Tape, first: np.datetime64, baseline_dates: np.ndarray, baseline: np.ndarray, *, device: str) -> dict:
    trials = registered_grid()
    names = [trial.name for trial in trials]
    _validate_tape(tape)
    run = replay(tape, close_aims(tape, trials), trials)
    audit = audit_orders(tape, trials, run)
    keep = tape.dates >= first
    scored, net, turnover = tape.dates[keep], run.returns[..., keep], run.turnover[..., keep]
    p15, p25 = (FEE_BPS.index(fee) for fee in (15, 25))
    splits = generate_cpcv_splits(len(scored), n_groups=6, k_test_groups=3, purge_sessions=20, embargo_sessions=5)
    train, test = (np.zeros((len(splits), len(scored)), dtype=bool) for _ in range(2))
    for i, split in enumerate(splits):
        train[i, split.train_indices] = True
        test[i, split.test_indices] = True
    train_sr, test_sr = np.split(_fold_sharpes(net, np.vstack((train, test)), device), 2)
    pbo = compute_pbo(train_sr[:, :, p25], test_sr[:, :, p25], names)
    ranked = sum(item["oosRelativeRank"] is not None for item in pbo.split_selections)
    sd = net[:, p25].std(axis=1, ddof=1)
    sr = net[sd > 0, p25].mean(axis=1) / sd[sd > 0]
    dispersion = float(sr.std(ddof=1)) if len(sr) > 1 else 0.0
    year_2022 = scored.astype("datetime64[Y]") == np.datetime64("2022")
    rows = {}
    for i, name in enumerate(names):
        dsr, _ = deflated_sharpe_ratio(net[i, p25], len(trials), dispersion)
        costs = {
            str(fee): {
                **performance(net[i, j], ANNUAL_DAYS),
                "annual_turnover": float(ANNUAL_DAYS * turnover[i, j].mean()),
                **_paired_metrics(scored, net[i, j], baseline_dates, baseline),
            }
            for j, fee in enumerate(FEE_BPS)
        }
        row = {
            "costs": costs,
            "dsr": dsr,
            "positive_splits": int(((test_sr[:, i, p15] > 0) & (test_sr[:, i, p25] > 0)).sum()),
            "cost_floor_splits": int(((test_sr[:, i, p15] >= 1.0) & (test_sr[:, i, p25] >= 0.85)).sum()),
            "drawdown_2022_25bp": performance(net[i, p25, year_2022], ANNUAL_DAYS)["maxDrawdown"],
            "split_sharpes": [[float(v) if math.isfinite(v) else None for v in col] for col in test_sr[:, i]],
        }
        row["vetoes"] = _vetoes(row, pbo.pbo, ranked)
        rows[name] = row
    return {
        "scored_dates": [str(scored[0]), str(scored[-1])],
        "days": len(scored),
        "coverage": {
            symbol: {
                "spot": _observed(tape.dates, tape.prices[:, i, 1]),
                "funding": _observed(tape.dates, tape.funding[:, i]),
            }
            for i, symbol in enumerate(tape.symbols)
        },
        "order_audit": audit,
        "pbo": pbo.pbo,
        "ranked_splits": ranked,
        "splits": [
            {**selection, "test_groups": split.test_groups}
            for selection, split in zip(pbo.split_selections, splits, strict=True)
        ],
        "trials": rows,
    }


def develop(path: Path, *, device: str) -> dict:
    if device == "cuda":
        import torch

        if not torch.cuda.is_available() or "NVIDIA L4" not in torch.cuda.get_device_name():
            raise RuntimeError("ALPHA-23 CUDA scoring requires the NVIDIA L4")
        backend = {"device": torch.cuda.get_device_name(), "torch": str(torch.__version__), "cuda": torch.version.cuda}
    elif device == "cpu":
        backend = {"device": "CPU (diagnostic only)"}
    else:
        raise ValueError("expected cuda or cpu")
    start = time.monotonic()
    public, exact, baseline_dates, baseline, source = load_dev(path)
    tracks = {
        "binance_extended": sweep(public, DEV_START, baseline_dates, baseline, device=device),
        "alpaca_exact": sweep(exact, OVERLAP_START, baseline_dates, baseline, device=device),
        "binance_matched": sweep(public.overlap(), OVERLAP_START, baseline_dates, baseline, device=device),
    }
    grid = [asdict(trial) for trial in registered_grid()]
    return {
        **backend,
        "numpy": np.__version__,
        "seconds": time.monotonic() - start,
        "max_date": str(max(public.dates[-1], exact.dates[-1], baseline_dates[-1])),
        "source_sha256": hashlib.sha256(Path(__file__).read_bytes()).hexdigest(),
        "input_sha256": hashlib.sha256(path.read_bytes()).hexdigest(),
        "grid_sha256": hashlib.sha256(json.dumps(grid, sort_keys=True, separators=(",", ":")).encode()).hexdigest(),
        "grid": grid,
        "fees_bps_per_side": FEE_BPS,
        "archive": source,
        "tracks": tracks,
        "dev_finalists": [
            trial.name
            for trial in registered_grid()
            if all(not tracks[track]["trials"][trial.name]["vetoes"] for track in ("binance_extended", "alpaca_exact"))
        ],
        "sealed_holdout": {"status": "untouched", "looks_consumed": 0},
    }


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    phases = parser.add_subparsers(dest="phase", required=True)
    pack = phases.add_parser("pack-dev", help="locally assemble the verified dev-only bundle")
    pack.add_argument("exact_export", type=Path)
    pack.add_argument("output", type=Path)
    run = phases.add_parser("develop", help="score only the verified dev bundle")
    run.add_argument("bundle", type=Path)
    run.add_argument("output", type=Path)
    run.add_argument("--device", choices=("cuda", "cpu"), default="cuda")
    args = parser.parse_args()
    if args.phase == "pack-dev":
        pack_dev(args.exact_export, args.output)
    else:
        report = develop(args.bundle, device=args.device)
        with args.output.open("x", encoding="utf-8") as handle:
            json.dump(report, handle, indent=2, allow_nan=False)
            handle.write("\n")


if __name__ == "__main__":
    main()
