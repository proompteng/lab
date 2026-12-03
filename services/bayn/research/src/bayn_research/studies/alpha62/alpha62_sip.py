"""Bind the full 46-stock SIP tape and supplemental bar VWAP to the same exact calendar."""

from __future__ import annotations

import gzip
import json
from dataclasses import dataclass
from pathlib import Path

import numpy as np

from bayn_research.data.alpha32_sip import FIRST_LISTING, Tape, _calendar, digest, encode_moves, load_tape
from bayn_research.studies.alpha62.alpha62_protocol import ARCHIVE_SHA, BARS, LAST, STOCKS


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
    import pyarrow.compute as pc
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
        stamp = pc.strptime(batch["timestamp"], format="%Y-%m-%dT%H:%M:%S%z", unit="s").cast("int64").to_numpy()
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
    from bayn_research.playground.dev_pack import load_daily, open_pack

    root = work / ARCHIVE_SHA
    if digest(root / "manifest.json") != ARCHIVE_SHA or json.loads((root / "manifest.json").read_bytes())["sources"][
        "benchmarks_sha256"
    ] != digest(work / "benchmarks.json.gz"):
        raise ValueError("SIP pack or benchmark binding mismatch")
    pack = open_pack(root, ARCHIVE_SHA)
    daily = load_daily(pack)
    tape = load_tape(work / "equity.npz")
    admission(tape)
    dates, starts, slots = _calendar(json.loads((work / "sip-calendar.json").read_bytes()))
    if (
        not np.array_equal(tape.dates, dates)
        or not np.array_equal(tape.slots, slots)
        or not np.array_equal(daily["equity_dates"], dates)
        or tuple(daily["equity_symbols"]) != STOCKS
        or np.isfinite(daily["crypto_bars"]).any()
    ):
        raise ValueError("SIP, calendar and evaluator must describe the same equity-only development scope")
    with gzip.open(work / "references.json.gz", "rt") as stream:
        references = json.load(stream)
    if (
        references["schemaVersion"] != "bayn.alpha43.market.v1"
        or not np.array_equal(np.asarray(references["calendar"])[:, 0], dates)
        or not np.array_equal(np.asarray(references["calendar"])[:, 2].astype(int), slots)
        or not np.array_equal(references["baseline"], daily["baseline"])
    ):
        raise ValueError("canonical B0/Macro V3/SPY/SHY sidecars do not align exactly")
    with (work / "companions.npz").open("xb") as output:
        np.savez_compressed(
            output,
            dates=dates,
            symbols=STOCKS,
            bars=daily["equity_bars"],
            bar_vwap=full_vwap(root, tape, starts),
            baseline=daily["baseline"],
            spy=np.asarray(references["spyClose"], dtype=np.float64),
            carry=np.asarray(references["carry"], dtype=np.float64),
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
