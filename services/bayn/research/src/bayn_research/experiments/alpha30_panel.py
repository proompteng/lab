"""Admission boundary for the equity-only ALPHA-30 Colab packet."""

from __future__ import annotations

import hashlib
import re
from dataclasses import dataclass
from datetime import date
from pathlib import Path

import numpy as np

START, CUTOFF = "2016-01-04", "2023-12-29"
STOCKS, SESSIONS, SECTORS = 138, 2012, 11


@dataclass(frozen=True)
class Panel:
    dates: np.ndarray
    symbols: np.ndarray
    sectors: np.ndarray
    bars: np.ndarray
    events: np.ndarray
    codes: np.ndarray
    incumbents: np.ndarray


def load_panel(path: Path, digest: str, universe: tuple[str, ...]) -> Panel:
    # Check calendars and roster before loading prices or signals or invoking any GPU code.
    with path.open("rb") as stream:
        if hashlib.file_digest(stream, "sha256").hexdigest() != digest:
            raise ValueError("ALPHA-30 packet digest mismatch")
        stream.seek(0)
        with np.load(stream, allow_pickle=False) as dataset:
            fields = tuple(Panel.__dataclass_fields__)
            if sorted(dataset.files) != sorted(fields):
                raise ValueError("Unexpected ALPHA-30 packet fields")
            dates, symbols = dataset["dates"], dataset["symbols"]
            if (
                dates.shape != (SESSIONS,)
                or dates.dtype.kind != "U"
                or dates[0] != START
                or dates[-1] != CUTOFF
                or any(date.fromisoformat(day).isoformat() != day or day > CUTOFF for day in dates)
                or np.any(dates[1:] <= dates[:-1])
            ):
                raise ValueError("ALPHA-30 requires the complete ordered development-only calendar")
            if (
                symbols.shape != (STOCKS,)
                or symbols.dtype.kind != "U"
                or tuple(symbols) != universe
                or len(set(symbols)) != STOCKS
                or not all(re.fullmatch(r"[A-Z][A-Z.\-]*", name) for name in symbols)
            ):
                raise ValueError("ALPHA-30 requires exactly the verified 138-stock SIP roster in order")
            panel = Panel(**{key: dataset[key] for key in fields})
    if (
        panel.sectors.shape != (STOCKS,)
        or panel.sectors.dtype.kind != "U"
        or "" in panel.sectors
        or len(set(panel.sectors)) != SECTORS
        or panel.bars.shape != (SESSIONS, STOCKS, 4)
        or panel.events.shape != (SESSIONS, STOCKS, 4)
        or panel.codes.shape != (SESSIONS, STOCKS)
        or panel.codes.dtype != np.uint8
        or np.any(panel.codes > 2)
        or not panel.codes.any(axis=0).all()
        or panel.incumbents.shape != (SESSIONS, 2)
        or any(array.dtype != np.float64 or np.isinf(array).any() for array in (panel.bars, panel.events))
        or np.isfinite(panel.events[panel.codes == 0]).any()
        or not np.isfinite(panel.incumbents).all()
        or (panel.incumbents <= -1).any()
    ):
        raise ValueError("ALPHA-30 requires 11 sectors and valid securities, filing event, and baseline panels")
    return panel
