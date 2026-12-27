"""The allowlisted, development-only input to the ALPHA-37 CUDA study."""

from __future__ import annotations

import hashlib
import json
from dataclasses import dataclass
from datetime import date
from pathlib import Path
from typing import BinaryIO

import numpy as np

DEV_START, DEV_END = "2016-01-04", "2023-12-29"
SESSIONS, STOCKS = 2012, 138
MACROS = ("SPY", "QQQ", "IWM", "TLT", "IEF", "HYG", "GLD", "SHY")
QUALITY = ("sue_roa", "sequential_roa", "gross_profit_to_assets", "sloan_accruals")
SECTOR_SHA = "5e033ad7f8d4f61d897f86650ec319f795bcdd54f5aadbaa02e771e0b2d05e55"
MEMBERS = {"dates", "symbols", "sectors", "bars", "macro_symbols", "macro", "quality", "baseline"}


@dataclass(frozen=True)
class Panel:
    dates: np.ndarray
    symbols: tuple[str, ...]
    sectors: np.ndarray
    bars: np.ndarray  # open, high, low, close, volume, VWAP, float64
    macro: np.ndarray  # dev-only ETF open and close, never a candidate position
    quality: np.ndarray  # filed-date values, already lagged on the execution calendar
    baseline: np.ndarray  # B0 and Macro V3, close-to-close, net of cost


def check_calendar(dates: np.ndarray, *, full: bool = True) -> None:
    if (
        dates.ndim != 1
        or dates.dtype.kind != "U"
        or not len(dates)
        or dates[-1] > DEV_END
        or (dates[1:] <= dates[:-1]).any()
        or any(date.fromisoformat(day).isoformat() != day for day in dates)
    ):
        raise ValueError(f"ALPHA-37 requires ordered development dates through {DEV_END}")
    if full and (len(dates), dates[0], dates[-1]) != (SESSIONS, DEV_START, DEV_END):
        raise ValueError("ALPHA-37 requires the full registered 2,012-session calendar")


def check_roster(symbols: np.ndarray, sectors: np.ndarray) -> None:
    if symbols.shape != (STOCKS,) or sectors.shape != symbols.shape or symbols.dtype.kind != "U":
        raise ValueError("ALPHA-37 requires the full ordered US equity roster")
    pairs = list(zip(symbols.tolist(), sectors.tolist(), strict=True))
    if hashlib.sha256(json.dumps(pairs, separators=(",", ":")).encode()).hexdigest() != SECTOR_SHA:
        raise ValueError("ALPHA-37 stock and sector columns differ from the pinned SIP roster")


def load_panel(source: Path | BinaryIO) -> Panel:
    with np.load(source, allow_pickle=False) as packet:
        if set(packet.files) != MEMBERS or len(packet.files) != len(MEMBERS):
            raise ValueError("ALPHA-37 payload must contain only the admitted arrays")
        dates = packet["dates"]
        check_calendar(dates)
        symbols, sectors = packet["symbols"], packet["sectors"]
        check_roster(symbols, sectors)
        if tuple(packet["macro_symbols"]) != MACROS:
            raise ValueError("invalid ALPHA-37 ETF conditioning roster")
        # Shape and dates are admitted before accessing any economic fields.
        bars, macro, quality, baseline = (packet[key] for key in ("bars", "macro", "quality", "baseline"))
    for array, shape in (
        (bars, (SESSIONS, STOCKS, 6)),
        (macro, (SESSIONS, len(MACROS), 2)),
        (quality, (SESSIONS, STOCKS, len(QUALITY))),
        (baseline, (SESSIONS, 2)),
    ):
        if array.shape != shape or array.dtype != np.float64 or np.isinf(array).any():
            raise ValueError(f"invalid ALPHA-37 tensor; expected float64 {shape}")
    finite = np.isfinite(bars)
    quoted = finite[..., 0]
    observed = bars[quoted]
    if (
        (finite != quoted[..., None]).any()
        or not quoted.any(axis=0).all()
        or (observed[:, (0, 1, 2, 3, 5)] <= 0).any()
        or (observed[:, 4] < 0).any()
        or (observed[:, 1] < np.maximum(observed[:, 0], observed[:, 3])).any()
        or (observed[:, 2] > np.minimum(observed[:, 0], observed[:, 3])).any()
        or not np.isfinite(macro).all()
        or (macro <= 0).any()
        or not np.isfinite(baseline).all()
        or (baseline <= -1).any()
        or not np.isfinite(quality).any(axis=(0, 1)).all()
    ):
        raise ValueError("invalid ALPHA-37 prices, references or SEC coverage")
    _, sector_ids = np.unique(sectors, return_inverse=True)
    return Panel(dates, tuple(symbols.tolist()), sector_ids, bars, macro, quality, baseline)
