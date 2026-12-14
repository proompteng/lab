"""ALPHA-38's closed daily equity/ETF input and point-in-time accounting boundary."""

from __future__ import annotations

import gzip
import hashlib
import json
import math
from dataclasses import dataclass
from datetime import date
from pathlib import Path
from typing import BinaryIO

import numpy as np

from bayn_research.data.etf_regime import DEV_END, DEV_START, ETFS, SECTORS, SESSIONS

N_STOCKS = 138
N_ACCOUNTING = 7
# Ordered (symbol, GICS sector) pairs from the SHA-pinned SP100 archive manifest.
STOCK_SECTOR_SHA = "5e033ad7f8d4f61d897f86650ec319f795bcdd54f5aadbaa02e771e0b2d05e55"
KEYS = ("dates", "symbols", "sectors", "bars", "baseline", "accounting")
RTX_FIRST, RTX_LAST = "2020-03-31", "2020-04-03"
FOLD_FEES = (5, 10)


def check_cpcv(receipt: dict) -> None:
    for fee in FOLD_FEES:
        row = receipt["cpcv"][str(fee)]
        pbo = row["pbo"]
        if row["complete_folds"] is not True or type(pbo) not in (int, float) or not math.isfinite(pbo):
            raise ValueError(f"ALPHA-38 requires all CPCV folds and finite PBO at {fee} bp")


@dataclass(frozen=True)
class Panel:
    dates: np.ndarray
    symbols: tuple[str, ...]
    sectors: tuple[str, ...]
    bars: np.ndarray
    baseline: np.ndarray
    accounting: np.ndarray


def check_dates(dates: np.ndarray, *, full: bool = True) -> None:
    if (
        dates.ndim != 1
        or dates.dtype.kind != "U"
        or not len(dates)
        or dates[-1] > DEV_END
        or (dates[1:] <= dates[:-1]).any()
        or any(date.fromisoformat(day).isoformat() != day for day in dates)
    ):
        raise ValueError("ALPHA-38 accepts only increasing development dates through 2023-12-29")
    if full and (len(dates), dates[0], dates[-1]) != (SESSIONS, DEV_START, DEV_END):
        raise ValueError("ALPHA-38 requires all 2,012 registered development sessions")


def load_panel(path: Path | BinaryIO) -> Panel:
    with np.load(path, allow_pickle=False) as raw:
        if set(raw.files) != set(KEYS):
            raise ValueError("unexpected ALPHA-38 panel members")
        dates = raw["dates"]
        check_dates(dates)
        symbols, sectors = (raw[name] for name in ("symbols", "sectors"))
        if (
            symbols.dtype.kind != "U"
            or sectors.dtype.kind != "U"
            or symbols.shape != (N_STOCKS + len(ETFS),)
            or sectors.shape != (N_STOCKS,)
            or tuple(symbols[N_STOCKS:]) != ETFS
            or hashlib.sha256(
                json.dumps(list(zip(symbols[:N_STOCKS], sectors, strict=True)), separators=(",", ":")).encode()
            ).hexdigest()
            != STOCK_SECTOR_SHA
        ):
            raise ValueError("expected the exact US equity/ETF roster and sector assignment; no crypto")
        bars, baseline, accounting = (raw[name] for name in ("bars", "baseline", "accounting"))
    if (
        bars.shape != (SESSIONS, len(symbols), 6)
        or baseline.shape != (SESSIONS, 2)
        or accounting.shape != (SESSIONS, N_STOCKS, N_ACCOUNTING)
        or any(x.dtype != np.float64 for x in (bars, baseline, accounting))
    ):
        raise ValueError("invalid ALPHA-38 session-major tensor dimensions or dtypes")
    present = np.isfinite(bars)
    quoted = present.all(axis=2)
    values = bars[quoted]
    rtx_gap = (dates >= RTX_FIRST) & (dates <= RTX_LAST)
    if (
        np.isinf(bars).any()
        or (quoted != present.any(axis=2)).any()
        or not quoted.any(axis=0).all()
        or quoted[rtx_gap, tuple(symbols).index("RTX")].any()
        or (values[:, [0, 1, 2, 3, 5]] <= 0).any()
        or (values[:, 4] < 0).any()
        or (values[:, 1] < np.maximum(values[:, 0], values[:, 3])).any()
        or (values[:, 2] > np.minimum(values[:, 0], values[:, 3])).any()
        or not np.isfinite(baseline).all()
        or (baseline <= -1).any()
        or np.isinf(accounting).any()
        or not np.isfinite(accounting).any(axis=(0, 1)).all()
        or not set(sectors) <= set(SECTORS)
    ):
        raise ValueError("invalid bars, RTX gap, accounting coverage, or benchmark returns")
    return Panel(dates, tuple(symbols), tuple(sectors), bars, baseline, accounting)


def align_accounting(path: Path, dates: np.ndarray, stocks: tuple[str, ...]) -> np.ndarray:
    from bayn_research.data.xbrl_payout import Fact, align_facts

    check_dates(dates)
    with gzip.open(path, "rt", encoding="utf-8") as stream:
        raw = json.load(stream)
    if (
        raw["schema"] != "bayn.alpha28.companyfacts.v1"
        or raw["cutoff"] != DEV_END
        or tuple(row["symbol"] for row in raw["issuers"]) != stocks
    ):
        raise ValueError("unregistered CompanyFacts snapshot")
    return np.stack(
        [
            align_facts(dates, [[Fact(**fact) for fact in entity["facts"]] for entity in row["entities"]])
            for row in raw["issuers"]
        ],
        axis=1,
    )
