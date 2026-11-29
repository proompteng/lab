"""Closed development calendar and US ETF roster for the ALPHA-27 tensor."""

from __future__ import annotations

from datetime import date
from pathlib import Path
from typing import BinaryIO, NamedTuple

import numpy as np

SECTORS = ("XLB", "XLC", "XLE", "XLF", "XLI", "XLK", "XLP", "XLRE", "XLU", "XLV", "XLY")
ETFS = tuple(
    sorted(
        (
            *SECTORS,
            *[
                "DBC",
                "DIA",
                "EEM",
                "EFA",
                "GLD",
                "HYG",
                "IEF",
                "IWM",
                "LQD",
                "QQQ",
                "SHY",
                "SLV",
                "SMH",
                "SPY",
                "TIP",
                "TLT",
                "USO",
                "UUP",
                "VNQ",
            ],
        )
    )
)
INTRADAY = tuple(
    ["ARKK", "GLD", "IEF", "IWM", "QQQ", "SMH", "SPY", "TLT", "USO", "XBI", "XLE", "XLF", "XLI", "XLK", "XLV", "XLY"]
)
DEV_START, DEV_END, SESSIONS = "2016-01-04", "2023-12-29", 2012


class DevTensor(NamedTuple):
    dates: np.ndarray
    bars: np.ndarray
    baseline: np.ndarray
    intraday: np.ndarray


def load_tensor(path: Path | BinaryIO) -> DevTensor:
    """Validate the calendar before decompressing any market arrays."""
    with np.load(path, allow_pickle=False) as arrays:
        if set(arrays.files) != {"dates", "symbols", "intraday_symbols", "bars", "baseline", "intraday"}:
            raise ValueError("invalid ALPHA-27 tensor members")
        dates = arrays["dates"]
        if (
            dates.shape != (SESSIONS,)
            or dates.dtype.kind != "U"
            or dates[0] != DEV_START
            or dates[-1] != DEV_END
            or (dates[:-1] >= dates[1:]).any()
            or any(date.fromisoformat(day).isoformat() != day for day in dates)
        ):
            raise ValueError("not the complete, strictly dev-only ALPHA-27 calendar")
        if tuple(arrays["symbols"]) != ETFS or tuple(arrays["intraday_symbols"]) != INTRADAY:
            raise ValueError("unexpected ETF roster in ALPHA-27 tensor")
        bars, baseline, intraday = (arrays[key] for key in ("bars", "baseline", "intraday"))
    if (
        bars.shape != (SESSIONS, len(ETFS), 6)
        or baseline.shape != (SESSIONS, 2)
        or intraday.shape != (SESSIONS, len(INTRADAY), 78)
        or any(x.dtype != np.float64 for x in (bars, baseline, intraday))
        or not np.isfinite(baseline).all()
        or (baseline <= -1).any()
        or np.isinf(intraday).any()
        or not np.isfinite(intraday).any(axis=(0, 2)).all()
    ):
        raise ValueError("invalid ETF returns or benchmark payload")
    quoted = np.isfinite(bars[..., 0])
    if (
        np.isinf(bars).any()
        or not np.array_equal(np.isfinite(bars), np.broadcast_to(quoted[..., None], bars.shape))
        or (bars[quoted, :4] <= 0).any()
    ):
        raise ValueError("invalid ETF execution bars")
    return DevTensor(dates, bars, baseline, intraday)
