"""ALPHA-29's registered US equity universe, trial grid and neutral hysteresis policy."""

from __future__ import annotations

import math
from dataclasses import dataclass
from datetime import date
from pathlib import Path
from typing import BinaryIO

import numpy as np
import torch

from bayn_research.kernels.residual_pca_ops import Fit, rolling_fits

EXPERIMENT_ID = "ALPHA-29"
HYPOTHESIS = (
    "Short-lived OU deviations after rolling equity PCA and sector removal can add net log growth to B0 and Macro V3."
)
DEV_FIRST = "2016-01-04"
DEV_END = "2023-12-29"
SESSIONS = 2012
TAU_MAX = 20
S_EXIT = 0.50
CADENCE = 5
TURNOVER_DEADBAND = 0.075
NAME_CAP = VARIANCE_CAP = 0.10
CPU_THREADS = 2
ATOL, RTOL = 1e-9, 1e-7

# SIP 10yr SP100 manifest ffaa9d30d69d38307f69ec77f07c12cdd82c7407131a110bc3b88421b0f1676e.
# Sector ETF identifiers are labels only; no ETF is a model input or trade.
SECTOR_MEMBERS = {
    "XLB": "APD ECL FCX LIN NEM NUE SHW",
    "XLC": "CMCSA DIS GOOGL META NFLX T TMUS VZ",
    "XLE": "COP CVX EOG MPC OXY PSX SLB VLO XOM",
    "XLF": "AXP BAC BLK C CB CME GS ICE JPM MMC MS PGR PNC SCHW SPGI USB WFC",
    "XLI": "BA CAT CSX DE EMR ETN GD GE HON ITW LMT NOC RTX UNP UPS WM",
    "XLK": (
        "AAPL ACN ADBE ADI AMAT AMD ANET AVGO CDNS CRM CSCO IBM INTC INTU KLAC LRCX MSFT MU NOW NVDA ORCL QCOM SNPS TXN"
    ),
    "XLP": "CL COST KO MDLZ MO PEP PG PM TGT WMT",
    "XLRE": "AMT EQIX O PLD PSA SPG",
    "XLU": "AEP D DUK EXC NEE SO SRE",
    "XLV": "ABBV ABT AMGN BMY BSX CI CVS DHR GILD ISRG JNJ LLY MDT MRK PFE REGN SYK TMO UNH VRTX",
    "XLY": "AMZN BKNG CMG F GM HD LOW MAR MCD NKE ORLY SBUX TJX TSLA",
}
SECTOR_BY_SYMBOL = {symbol: sector for sector, group in SECTOR_MEMBERS.items() for symbol in group.split()}
SYMBOLS = tuple(sorted(SECTOR_BY_SYMBOL))
SECTOR_IDS = tuple(tuple(SECTOR_MEMBERS).index(SECTOR_BY_SYMBOL[symbol]) for symbol in SYMBOLS)


@dataclass(frozen=True)
class Trial:
    window: int
    k: int
    sector_plus: bool
    entry: float

    @property
    def label(self) -> str:
        mode = "sector_plus_pca" if self.sector_plus else "pca"
        return f"w{self.window}-k{self.k}-{mode}-e{int(100 * self.entry)}"


GRID = tuple(
    Trial(window, k, sector, entry)
    for window, entries in ((60, (1.25, 1.75)), (126, (1.75,)))
    for k in (3, 5)
    for sector in (False, True)
    for entry in entries
)
PRIMARY = Trial(60, 3, True, 1.25)


def check_calendar(dates: np.ndarray, *, full: bool) -> None:
    if (
        dates.ndim != 1
        or dates.dtype.kind != "U"
        or not len(dates)
        or any(date.fromisoformat(day).isoformat() != day for day in dates)
        or (dates[1:] <= dates[:-1]).any()
        or dates[-1] > DEV_END
    ):
        raise ValueError("ALPHA-29 requires an ordered dev-only calendar through 2023-12-29")
    if full and (len(dates), dates[0], dates[-1]) != (SESSIONS, DEV_FIRST, DEV_END):
        raise ValueError("ALPHA-29 requires all 2,012 registered development sessions")


def check_ohlc(bars: np.ndarray, sessions: int, assets: int) -> None:
    if bars.shape != (sessions, assets, 4) or bars.dtype != np.float64:
        raise ValueError("expected a float64 session-major OHLC panel")
    present = np.isfinite(bars)
    quoted = present.all(axis=-1)
    values = bars[quoted]
    if (
        np.isinf(bars).any()
        or (present.any(axis=-1) != quoted).any()
        or (values <= 0).any()
        or (values[:, 1] < np.maximum(values[:, 0], values[:, 3])).any()
        or (values[:, 2] > np.minimum(values[:, 0], values[:, 3])).any()
    ):
        raise ValueError("invalid or partial OHLC bars")


def read_panel(path: Path | BinaryIO) -> tuple[np.ndarray, np.ndarray]:
    """Admit the calendar and equity roster before touching the OHLC array."""
    with np.load(path, allow_pickle=False) as data:
        if sorted(data.files) != ["dates", "ohlc", "symbols"]:
            raise ValueError("ALPHA-29 CUDA input must contain only dates, stock symbols and OHLC")
        dates = data["dates"]
        check_calendar(dates, full=True)
        symbols = data["symbols"]
        if symbols.dtype.kind != "U" or symbols.ndim != 1 or tuple(symbols) != SYMBOLS:
            raise ValueError("ALPHA-29 requires the exact US stock roster")
        ohlc = data["ohlc"]
    check_ohlc(ohlc, len(dates), len(SYMBOLS))
    if not np.isfinite(ohlc[..., 0]).any(axis=0).all():
        raise ValueError("every registered stock must have observed OHLC")
    return dates, ohlc


def neutral_book(direction: np.ndarray, vol: np.ndarray, beta: np.ndarray, sector: np.ndarray) -> np.ndarray:
    """Project signed inverse-GK weights onto the sector and market-beta nullspace.

    The metric is diagonal variance. Remove sign conflicts and retry, never creating a
    position outside the signal set. A projection over the variance cap is cash, not a
    redistribution that could break neutrality or create a new position.
    """
    book = np.zeros_like(vol)
    support = (direction != 0) & (vol > 0)
    while support.sum() >= math.ceil(1 / VARIANCE_CAP):
        idx = np.flatnonzero(support)
        sector_id, v, b, d = sector[idx], vol[idx], beta[idx], direction[idx]
        inv = 1 / v
        precision = inv**2
        sector_ss = np.bincount(sector_id, weights=precision)
        beta_center = np.bincount(sector_id, weights=precision * b)[sector_id] / sector_ss[sector_id]
        scaled_beta = (b - beta_center) * inv
        # Each sector indicator is orthogonal to the centered beta in risk coordinates.
        balance = np.bincount(sector_id, weights=d * inv)[sector_id] / sector_ss[sector_id]
        risk = d - inv * balance
        beta_ss = np.dot(scaled_beta, scaled_beta)
        if beta_ss > 1e-20:
            risk -= scaled_beta * (np.dot(scaled_beta, risk) / beta_ss)
        conflict = d * risk <= 1e-10
        if conflict.any():
            support[idx[conflict]] = False
            continue
        diagonal = risk**2
        if diagonal.max() > VARIANCE_CAP * diagonal.sum():
            break
        weights = risk * inv
        book[idx] = weights / max(np.abs(weights).sum(), np.abs(weights).max() / NAME_CAP)
        break
    return book


def targets(fit: Fit[np.ndarray], sector: np.ndarray, trial: Trial) -> tuple[np.ndarray, np.ndarray]:
    weights = np.zeros_like(fit.score)
    events = np.zeros(len(weights), dtype=bool)
    events[0] = True  # Explicit cash initialization, including an all-cash trial.
    previous = weights[0]
    for t in range(trial.window + 1, len(weights)):
        held = np.sign(previous)
        s, valid = fit.score[t], fit.eligible[t]
        keep = valid & (held * s <= -S_EXIT)
        enter = valid & (held == 0) & (np.abs(s) > trial.entry)
        direction = np.where(keep, held, np.where(enter, -np.sign(s), 0))
        book = neutral_book(direction, fit.gk_vol[t], fit.beta[t], sector)
        weights[t] = book
        # Exits and a failed risk projection override the periodic turnover deadband.
        forced_exit = np.any((held != 0) & (book == 0))
        cadence = (t - trial.window - 1) % CADENCE == 0
        if forced_exit or (cadence and np.abs(book - previous).sum() >= TURNOVER_DEADBAND):
            events[t] = True
            previous = book
    return weights, events


class Study:
    def __init__(self, bars: np.ndarray, *, device: str) -> None:
        self.bars = torch.tensor(np.ascontiguousarray(bars), dtype=torch.float64, device=device)
        self.sector = np.asarray(SECTOR_IDS)
        self.membership = torch.nn.functional.one_hot(
            torch.as_tensor(self.sector, device=device), num_classes=len(SECTOR_MEMBERS)
        ).to(torch.float64)
        self.cache: dict[tuple[int, bool], dict[int, Fit[np.ndarray]]] = {}

    def fit(self, trial: Trial) -> Fit[np.ndarray]:
        key = (trial.window, trial.sector_plus)
        if key not in self.cache:
            batch = rolling_fits(
                self.bars,
                self.membership,
                window=trial.window,
                factors=(3, 5),
                sector_plus=trial.sector_plus,
                tau_max=TAU_MAX,
            )
            self.cache[key] = {k: Fit(*(x.cpu().numpy() for x in fit)) for k, fit in batch.items()}
        return self.cache[key][trial.k]

    def build(self, trial: Trial) -> tuple[np.ndarray, np.ndarray]:
        return targets(self.fit(trial), self.sector, trial)
