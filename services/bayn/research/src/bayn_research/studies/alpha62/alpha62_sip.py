"""Bind the full 46-stock SIP tape and supplemental bar VWAP to the same exact calendar."""

from __future__ import annotations

from dataclasses import dataclass
from pathlib import Path

import numpy as np

from bayn_research.data.alpha32_sip import (
    FIRST_LISTING,
    Tape,
    encode_moves,
    load_tape,
    sip_epoch_seconds,
)
from bayn_research.studies.alpha62.alpha62_protocol import BARS, LAST, STOCKS


@dataclass(frozen=True)
class Data:
    tape: Tape
    bars: np.ndarray
    bar_vwap: np.ndarray
    baseline: np.ndarray
    spy: np.ndarray
    carry: np.ndarray

    @property
    def dates(self):
        return self.tape.dates


def admission(tape):
    if np.count_nonzero(tape.dollars) != BARS:
        raise ValueError("the SIP payload must contain all 5,323,191 admitted bars")
    for symbol, first in FIRST_LISTING.items():
        if tape.dollars[tape.dates < first, STOCKS.index(symbol)].any():
            raise ValueError(f"SIP tape contains pre-admission {symbol} prints")


def full_vwap(pack, tape, starts):
    """The original Tape only stores VWAP for the final seven slots."""
    import pyarrow.parquet as pq

    ordered = np.argsort(STOCKS)
    stock_names = np.asarray(STOCKS)[ordered]
    observed = np.zeros(tape.moves.shape, dtype=bool)
    pressure = np.zeros(tape.moves.shape, dtype=np.int8)
    for batch in pq.ParquetFile(pack / "intraday.parquet").iter_batches(
        columns=["symbol", "timestamp", "close", "vwap"]
    ):
        names = batch["symbol"].to_numpy(zero_copy_only=False)
        stock = np.searchsorted(stock_names, names)
        if (stock >= len(STOCKS)).any() or not np.array_equal(stock_names[stock], names):
            raise ValueError("non-stock print in the ALPHA-32 projection")
        stamp = sip_epoch_seconds(batch["timestamp"])
        day = np.searchsorted(starts, stamp, side="right") - 1
        delta = stamp - starts[day]
        slot = delta // 300
        if (day < 0).any() or (delta % 300 != 0).any() or (slot >= tape.slots[day]).any():
            raise ValueError("VWAP companion timestamp outside the registered RTH slot")
        index = (day, ordered[stock], slot)
        if observed[index].any() or len(np.unique(np.ravel_multi_index(index, observed.shape))) != len(day):
            raise ValueError("duplicate VWAP companion slot")
        observed[index] = True
        pressure[index] = encode_moves(np.log(batch["vwap"].to_numpy() / batch["close"].to_numpy()))
    if not np.array_equal(observed, tape.dollars > 0):
        raise ValueError("VWAP coverage must exactly match admitted Tape slots")
    tail = tape.slots[:, None, None] - 7 + np.arange(7)
    if not np.array_equal(np.take_along_axis(pressure, tail, axis=-1), tape.vwap_delta):
        raise ValueError("VWAP companion failed the existing seven-slot witness")
    return pressure


def prepare(work: Path):
    del work
    raise RuntimeError(
        "ALPHA-62 prepare requires the retired 2-column Macro V3 bayn.playground.dev-pack.v1 archive; "
        "reproduce from the git revision recorded in its receipt."
    )


def load(work: Path) -> Data:
    tape = load_tape(work / "equity.npz")
    admission(tape)
    with np.load(work / "companions.npz", allow_pickle=False) as archive:
        if set(archive.files) != {"dates", "symbols", "bars", "bar_vwap", "baseline", "spy", "carry"}:
            raise ValueError("unregistered SIP companion member")
        if not np.array_equal(archive["dates"], tape.dates) or tuple(archive["symbols"]) != STOCKS:
            raise ValueError("SIP companions must match the exact registered calendar and stock roster")
        data = Data(tape, *(archive[name] for name in ("bars", "bar_vwap", "baseline", "spy", "carry")))
    n, a = tape.marks.shape[:2]
    if (
        data.dates[-1] != LAST
        or data.bars.shape != (n, a, 6)
        or not np.array_equal(data.bars[..., 0], tape.marks[..., 0], equal_nan=True)
        or not np.array_equal(
            data.bars[..., 3], np.where(np.isfinite(data.bars[..., 0]), tape.marks[..., -1], np.nan), equal_nan=True
        )
        or data.bar_vwap.shape != tape.moves.shape
        or data.bar_vwap.dtype != np.int8
        or (data.bar_vwap == -128).any()
        or (data.bar_vwap[tape.dollars == 0] != 0).any()
        or data.baseline.shape != (n, 2)
        or data.spy.shape != (n,)
        or data.carry.shape != (n,)
        or not all(np.isfinite(x).all() for x in (data.baseline, data.spy, data.carry))
        or (data.baseline <= -1).any()
        or (data.spy <= 0).any()
        or (data.carry <= -1).any()
    ):
        raise ValueError("invalid equity-only SIP companion data")
    return data
