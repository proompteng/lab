"""ETF-only transfer contract. Inspect the calendar and rosters before any market array."""

from __future__ import annotations

from datetime import date
from pathlib import Path
from typing import BinaryIO, NamedTuple

import numpy as np

from bayn_research.data.etf_regime import DEV_END, DEV_START, ETFS, INTRADAY, SESSIONS


class Alpha31Data(NamedTuple):
    dates: np.ndarray
    bars: np.ndarray
    baseline: np.ndarray
    intraday: np.ndarray
    shadow: np.ndarray


def load_alpha31(path: Path | BinaryIO) -> Alpha31Data:
    with np.load(path, allow_pickle=False) as arrays:
        if set(arrays.files) != {"dates", "symbols", "intraday_symbols", "bars", "baseline", "intraday", "shadow"}:
            raise ValueError("unexpected ALPHA-31 tensor members")
        dates = arrays["dates"]
        if (
            dates.shape != (SESSIONS,)
            or dates.dtype.kind != "U"
            or dates[0] != DEV_START
            or dates[-1] != DEV_END
            or (dates[:-1] >= dates[1:]).any()
            or any(date.fromisoformat(day).isoformat() != day for day in dates)
        ):
            raise ValueError("ALPHA-31 requires the complete, strictly dev-only calendar")
        if tuple(arrays["symbols"]) != ETFS or tuple(arrays["intraday_symbols"]) != INTRADAY:
            raise ValueError("ALPHA-31 requires the registered US ETF rosters")
        bars, baseline, intraday, shadow = (arrays[key] for key in ("bars", "baseline", "intraday", "shadow"))
    if (
        bars.shape != (SESSIONS, len(ETFS), 4)
        or baseline.shape != (SESSIONS, 2)
        or intraday.shape != (SESSIONS, len(INTRADAY), 78)
        or shadow.shape != (SESSIONS, 3)
        or any(x.dtype != np.float64 for x in (bars, baseline, shadow))
        or intraday.dtype != np.float32
        or not np.isfinite(baseline).all()
        or (baseline <= -1).any()
        or not np.isfinite(shadow).all()
        or (shadow[:, 0] <= -1).any()
        or (shadow[:, 1] < 0).any()
        or (shadow[:, 1] > 0.025).any()
        or np.isinf(intraday).any()
        or not np.isfinite(intraday).any(axis=(0, 2)).all()
    ):
        raise ValueError("invalid ALPHA-31 shapes or numeric values")
    quoted = np.isfinite(bars[..., 0])
    if (
        np.isinf(bars).any()
        or not np.array_equal(np.isfinite(bars), np.broadcast_to(quoted[..., None], bars.shape))
        or (bars[quoted] <= 0).any()
    ):
        raise ValueError("invalid ALPHA-31 execution bars")
    return Alpha31Data(dates, bars, baseline, intraday, shadow)
