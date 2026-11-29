"""ALPHA-20 offline replay. No broker, deployed strategy, or holdout data dependencies."""

from __future__ import annotations

import argparse
import csv
import datetime as dt
import gzip
import hashlib
import io
import json
import re
import subprocess
from dataclasses import dataclass
from pathlib import Path
from typing import BinaryIO
from zoneinfo import ZoneInfo

import numpy as np

from bayn_research.data.dev_cube import CANONICAL_DEV_CUTOFF, assert_not_holdout
from bayn_research.validation.cpcv import (
    annualized_sharpe,
    compute_pbo,
    compute_series_metrics,
    deflated_sharpe_ratio,
    generate_cpcv_splits,
)

DEV_START = "2016-01-04"
DEV_END = CANONICAL_DEV_CUTOFF
DEV_SESSIONS = 2012
COSTS = (2, 5, 10, 15, 25)
B0 = ("QQQ", "SMH")
MARKET = ("SPY", *B0)
TAPE = "alpaca_sip_5m_rth_exact62_20160104_20231229.tsv.gz"
CALENDAR = "calendar_2016_2023.json"
MANIFEST_SHA = "c18d9c4d537ae17a6322dc8a2d5a9338b8851706d58c5ea62f02a31b37ea0eb0"
GZIP_MEMBER_BYTES = 174_597_176
ROWS = 8_641_719
SLOTS = 78
OPENING = 6
BAR_OPEN, BAR_HIGH, BAR_LOW, BAR_CLOSE, BAR_VOLUME, BAR_VWAP = range(6)
SIDE, ENTRY_SLOT, EXIT_SLOT, ENTRY, EXIT, QTY = range(6)
CAPITAL = 100_000
SELL_FEE = 0.21e-4
HEADER = b"symbol\tt\to\th\tl\tc\tv\tn\tvw\n"
STAMP = re.compile(rb"\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d:00(?:\.0+)?(?:Z|\+00:00)")


@dataclass(frozen=True)
class Session:
    date: str
    open_minute_utc: int
    slots: int


@dataclass(frozen=True)
class DevPanel:
    dates: tuple[str, ...]
    symbols: tuple[str, ...]
    stock_mask: np.ndarray
    slots: np.ndarray
    bars: np.ndarray  # (OHLCV/VWAP, date, symbol, RTH slot), float32
    legs: np.ndarray  # (date, QQQ/SMH, side/entry slot/exit slot/entry/exit/shares), float64
    macro: np.ndarray  # (cost, date, net return / two-sided traded notional over prior equity)
    vix_gap: np.ndarray  # (date,), official opening value vs previous session close


def sha256_file(path: Path) -> str:
    with path.open("rb") as source:
        return hashlib.file_digest(source, "sha256").hexdigest()


def _verified_file(path: Path, sha256: str, size: int | None = None) -> Path:
    if (size is not None and path.stat().st_size != size) or sha256_file(path) != sha256:
        raise ValueError(f"Byte receipt mismatch: {path.name}")
    return path


def dev_dates(dates: tuple[str, ...]) -> None:
    for date in dates:
        assert_not_holdout(date, label="ALPHA-20 date")
    if (
        len(dates) != DEV_SESSIONS
        or tuple(sorted(set(dates))) != dates
        or (dates[0], dates[-1]) != (DEV_START, DEV_END)
    ):
        raise ValueError("Expected the ordered, complete 2016-2023 development calendar")


def _sessions(rows: list[dict]) -> list[Session]:
    ny = ZoneInfo("America/New_York")
    sessions = []
    for row in rows:
        if row["open"] != "09:30" or row["close"] not in ("13:00", "16:00"):
            raise ValueError(f"Unexpected calendar session: {row['date']}")
        opening = dt.datetime.fromisoformat(f"{row['date']}T09:30").replace(tzinfo=ny).astimezone(dt.UTC)
        sessions.append(Session(row["date"], opening.hour * 60 + opening.minute, 78 if row["close"] == "16:00" else 42))
    dev_dates(tuple(session.date for session in sessions))
    return sessions


class _GzipMember(io.RawIOBase):
    """Expose only the registered first member of the authenticated SIP object."""

    def __init__(self, file: BinaryIO, length: int):
        self.file = file
        self.remaining = length

    def readable(self) -> bool:
        return True

    def readinto(self, buffer) -> int:
        count = self.file.readinto(memoryview(buffer)[: self.remaining])
        self.remaining -= count
        return count


def stream_sip(
    archive: Path,
    member_bytes: int,
    sessions: list[Session],
    symbols: tuple[str, ...],
    row_counts: dict[str, int],
    exact_b0: BinaryIO | None = None,
) -> np.ndarray:
    """Stream one gzip member into float32 RTH bars; pipe only exact B0 rows into the registered replay."""
    date_ids = {s.date.encode(): (i, s.open_minute_utc, s.slots) for i, s in enumerate(sessions)}
    symbol_ids = {name.encode(): i for i, name in enumerate(symbols)}
    b0_ids = {symbol_ids[name.encode()] for name in B0}
    counts = [0] * len(symbols)
    last = [-1] * len(symbols)
    bars = np.full((6, len(sessions), len(symbols), SLOTS), np.nan, dtype=np.float32)
    with (
        archive.open("rb") as raw,
        io.BufferedReader(_GzipMember(raw, member_bytes)) as member,
        gzip.open(member, "rb") as tape,
    ):
        if tape.readline() != HEADER:
            raise ValueError("Missing exact-62 SIP header")
        for i, line in enumerate(tape, 2):
            fields = line.rstrip(b"\n").split(b"\t")
            if len(fields) != 9:
                raise ValueError(f"Malformed SIP row {i}")
            name, stamp, op, hi, lo, cl, vol, trades, vwap = fields
            a = symbol_ids.get(name)
            day = date_ids.get(stamp[:10])
            if a is None or day is None or not STAMP.fullmatch(stamp):
                raise ValueError(f"Unknown symbol, date, or malformed timestamp at SIP row {i}")
            d, open_minute, slots = day
            minute = int(stamp[11:13]) * 60 + int(stamp[14:16])
            timestamp = 1440 * d + minute
            elapsed = minute - open_minute
            if timestamp <= last[a] or elapsed % 5:
                raise ValueError(f"Duplicate, unordered or off-grid SIP row {i}")
            last[a] = timestamp
            counts[a] += 1
            slot = elapsed // 5
            if not 0 <= slot < slots:
                continue
            prices = tuple(map(float, (op, hi, lo, cl, vwap)))
            opening, high, low, close, weighted = prices
            volume = int(vol)
            if (
                not all(0 < price < 1e12 for price in prices)
                or high < max(opening, close)
                or low > min(opening, close)
                or not 0 < volume < 2**53
                or int(trades) <= 0
            ):
                raise ValueError(f"Invalid RTH bar at SIP row {i}")
            bars[:, d, a, slot] = opening, high, low, close, volume, weighted
            if exact_b0 is not None and a in b0_ids:
                exact_b0.write(line)
    if dict(zip(symbols, counts, strict=True)) != row_counts:
        raise ValueError("SIP per-symbol row count does not match the manifest")
    return bars


# Only this local bridge reads daily archives. Besides calendar validation it parses no field for a
# later session; it authenticates the original mixed-date daily objects without scoring their sealed slice.
_REPLAY = r"""
import { createInterface } from 'node:readline'
import { Effect, Result } from 'effect'
import { Profile, universe } from '@/src/strategy/macro-etf-core/policy'
import { replayMacroEtfCoreSignals } from '@/src/strategy/macro-etf-core/signals'
import { start } from '@/tools/multi-account-daily-sleeves/walk-forward'
import { replayCashV3 } from '@/tools/multi-account-daily-sleeves/walk-forward-v3'
import { baskets, capital, createReplay, prepare, splits } from '@/tools/noise-area-study-replay'
import { base, verifyBaseline } from '@/tools/research-10yr-qqq-smh-conditioning'
import { normalizeResearchCalendar } from '@/tools/research-lib/calendar'
import { countArchiveLines, withS3Archive } from '@/tools/research-lib/s3-archive'
import { receipts, tapeReceipt } from '@/tools/research/etf/pure-etf-dual-horizon-data'
import { closeEvidence } from '@/tools/research/macro-etf-core/macro-etf-core-dual-horizon-data'

const [, calendarFile, costJson] = process.argv
const first = splits.train.first, last = splits.validation.last
const calendar = normalizeResearchCalendar({
  query: { start: first, end: last },
  response: await Bun.file(calendarFile).json(),
})
const days = new Map(calendar.map(({date, openMs, minutes}) => [date, {
  date, openMs, slots: minutes / 5, bars: new Map(baskets.B0.map(s => [s, Array(minutes / 5)])),
}]))
for await (const row of createInterface({input: process.stdin, crlfDelay: Infinity})) {
  const [symbol, time, o, h, l, c, v, , vw] = row.split('\t')
  const day = days.get(time.slice(0, 10))
  const slot = day === undefined ? -1 : (Date.parse(time) - day.openMs) / 300000
  const bars = day?.bars.get(symbol)
  if (!Number.isInteger(slot) || slot < 0 || slot >= (bars?.length ?? 0) || bars[slot])
    throw new Error('Unaligned exact B0 row')
  bars[slot] = {open: +o, high: +h, low: +l, close: +c, volume: +v, vwap: +vw}
}

const baseline = [], legs = []
for (const day of prepare([...days.values()], baskets.B0)) {
  const replay = createReplay(day)
  const row = replay(base)
  if (row.unresolved) throw new Error('Incomplete registered B0 path: ' + day.date)
  baseline.push(row)
  legs.push(baskets.B0.map(name => {
    let leg = [0, 0, 0, 0, 0, 0]
    replay(base, baskets.B0, undefined, {
      budget: capital,
      blocked: symbol => symbol !== name,
      onFill: ({side, entrySlot, exitSlot, entry, exit, quantity}) => {
        leg = [side, entrySlot, exitSlot, entry, exit, quantity]
      },
    })
    return leg
  }))
}
const cents = [
  verifyBaseline(baseline.slice(0, splits.train.count), 'train'),
  verifyBaseline(baseline.slice(splits.train.count), 'validation'),
]
const macro = await Effect.runPromise(withS3Archive(async archive => {
  const symbols = new Set(universe)
  const frames = calendar.map(({date, openMs, minutes}) =>
    ({date, openAt: openMs, closeAt: openMs + minutes*60000, bars: new Map()}))
  const byDate = new Map(frames.map(f => [f.date, f.bars]))
  for (const schema of [receipts.datasets.daily, receipts.datasets.macro]) {
    await archive.readJson(schema.prefix + '/MANIFEST.json', schema.manifestSha256)
    const count = await archive.readGzip(tapeReceipt(schema), countArchiveLines(line => {
      const tab = line.indexOf('\t')
      const name = line.slice(0, tab)
      const date = line.slice(tab + 1, tab + 11)
      if (!symbols.has(name) || date > last) return
      const bars = byDate.get(date)
      const [, stamp, o, h, l, c, v, vw, extra] = line.split('\t')
      if (!bars || bars.has(name) || !/^\d{4}-\d{2}-\d{2}T0[45]:00:00Z$/.test(stamp) ||
          extra !== undefined || ![o, h, l, c, v, vw].every(x => Number.isFinite(+x) && +x > 0) ||
          +h < Math.max(+o, +c) || +l > Math.min(+o, +c) ||
          (schema === receipts.datasets.macro) !== (name === 'DIA' || name === 'UUP'))
        throw new Error('Invalid Macro V3 row: ' + name + ' ' + date)
      bars.set(name, {open: +o, high: +h, low: +l, close: +c})
    }))
    if (count !== schema.rows) throw new Error('Daily archive row count mismatch')
  }
  for (const {bars, date} of frames) {
    for (const name of universe) {
      const missing = (name === 'XLC' && date < '2018-06-19') ||
        (name === 'XLRE' && ['2016-01-25', '2016-02-16'].includes(date))
      if (bars.has(name) === missing) throw new Error('Unexpected Macro V3 coverage: ' + name + ' ' + date)
    }
  }
  const f4 = new Map(Result.getOrThrow(replayMacroEtfCoreSignals({
    schema: 'bayn.macro-etf-core-policy.v1', profile: Profile.F4,
  }, closeEvidence(frames))).map(x => [x.executionDate, x.weights]))
  const frozen = frames.map(({date, bars}) => ({date, bars, f4: f4.get(date), o1: undefined}))
  return JSON.parse(costJson).map(bp => {
    const path = replayCashV3(frames, frozen, bp)
    return path.map(({f4, o1, tradedUsd}, i) => {
      const prior = path[i-1] ?? start
      return [(f4 + o1) / (prior.f4 + prior.o1) - 1, tradedUsd / (prior.f4 + prior.o1)]
    })
  })
}).pipe(Effect.timeout('2 minutes')))
console.log(JSON.stringify({ dates: calendar.map(s => s.date), legs, baseline, cents, macro }))
"""


def _vix_open_gap(path: Path, dates: tuple[str, ...]) -> np.ndarray:
    opens, closes = {}, {}
    with path.open(newline="") as file:
        for row in csv.DictReader(file):
            date = dt.datetime.strptime(row["DATE"], "%m/%d/%Y").date().isoformat()
            assert_not_holdout(date, label="VIX input date")
            if date in opens:
                raise ValueError(f"Duplicate VIX date: {date}")
            opens[date], closes[date] = float(row["OPEN"]), float(row["CLOSE"])
    joined = np.array([(opens[date], closes[date]) for date in dates])
    if not np.isfinite(joined).all() or (joined <= 0).any():
        raise ValueError("Missing or invalid VIX opening/previous close")
    return np.r_[np.nan, np.log(joined[1:, 0] / joined[:-1, 1])]


def b0_economics(legs: np.ndarray, scale: np.ndarray | float = 1.0) -> tuple[np.ndarray, np.ndarray]:
    """Return cost x date net returns and two-sided notional, at the original replay's P&BAR_LOW marks."""
    side, _, _, entry, exit_, quantity = np.moveaxis(legs, -1, 0)
    scale = np.asarray(scale)
    if not np.isfinite(scale).all() or np.any((scale < 0) | (scale > 1)):
        raise ValueError("Conditioning may only reduce the original quantity")
    shares = np.floor(quantity * scale)
    sell = np.where(side == 1, exit_, entry)
    base = np.sum(shares * (side * (exit_ - entry) - sell * SELL_FEE), axis=-1)
    slope = np.sum(shares * (entry + exit_ - sell * SELL_FEE), axis=-1) / 20_000
    turnover = np.sum(shares * (entry + exit_), axis=-1) / CAPITAL
    return (base[..., None, :] - np.asarray(COSTS)[:, None] * slope[..., None, :]) / CAPITAL, turnover


def verify_dev_parity(b0: np.ndarray, macro: np.ndarray) -> dict[str, list[float | None]]:
    index = COSTS.index(5)
    for label, values, expected in (("B0", b0, 0.584), ("Macro V3", macro, 1.069)):
        measured = annualized_sharpe(values[index])
        if measured is None or abs(measured - expected) >= 0.0005:
            raise ValueError(f"{label} dev parity failed at 5 bp: measured {measured}, expected {expected} (rounded)")
    return {
        name: [annualized_sharpe(row) for row in values]
        for name, values in (("b0", b0), ("macro_v3", macro), ("paired", (b0 + macro) / 2))
    }


def prepare_dev(directory: Path, output: Path, vix: Path, bayn: Path) -> None:
    manifest = json.loads(_verified_file(directory / "MANIFEST.json", MANIFEST_SHA).read_bytes())
    tape, calendar = (manifest["files"][key] for key in ("bars_5m", "calendar"))
    archive = _verified_file(directory / TAPE, tape["sha256"], tape["bytes"])
    calendar_path = _verified_file(directory / CALENDAR, calendar["sha256"], calendar["bytes"])
    symbols = tuple(manifest["symbols"])
    if len(set(symbols)) != 62 or sum(manifest["symbolRowCounts"].values()) != ROWS:
        raise ValueError("Unexpected exact-62 development manifest")
    sessions = _sessions(json.loads(calendar_path.read_bytes()))
    dates = tuple(s.date for s in sessions)
    vix_gap = _vix_open_gap(vix, dates)
    with subprocess.Popen(
        ["bun", "-e", _REPLAY, str(calendar_path), json.dumps(COSTS)],
        cwd=bayn,
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
    ) as replay:
        bars = stream_sip(archive, GZIP_MEMBER_BYTES, sessions, symbols, manifest["symbolRowCounts"], replay.stdin)
        replay.stdin.close()
        replay.stdin = None
        stdout, _ = replay.communicate(timeout=180)
        if replay.returncode != 0:
            raise RuntimeError(f"Registered replay exited with status {replay.returncode}")
    result = json.loads(stdout)
    if tuple(result["dates"]) != dates:
        raise ValueError("TypeScript replay and SIP calendar do not match")
    legs = np.array(result["legs"])
    macro = np.array(result["macro"])
    net, _ = b0_economics(legs)
    np.testing.assert_allclose(
        net * CAPITAL,
        np.array([[(row["base"] - bp * row["slope"]) for row in result["baseline"]] for bp in COSTS]),
        rtol=0,
        atol=1e-9,
    )
    parity = verify_dev_parity(net, macro[..., 0])
    etfs = {
        "SPY",
        "QQQ",
        "IWM",
        "SMH",
        "XLK",
        "XLF",
        "XLE",
        "XLV",
        "XLI",
        "XLY",
        "XBI",
        "ARKK",
        "TLT",
        "IEF",
        "GLD",
        "USO",
    }
    stock_mask = np.array([name not in etfs for name in symbols])
    if stock_mask.sum() != 46:
        raise ValueError("Exact-62 roster does not separate into 46 stocks and 16 ETFs")
    with output.open("xb") as file:
        np.savez_compressed(
            file,
            dates=np.array(dates),
            symbols=np.array(symbols),
            stock_mask=stock_mask,
            slots=np.array([s.slots for s in sessions], dtype=np.int32),
            bars=bars,
            legs=legs,
            macro=macro,
            vix_gap=vix_gap,
        )
    print(
        json.dumps(
            {
                "parity": parity,
                "parity_cents_check": result["cents"],
                "rth_bars": int(np.isfinite(bars[BAR_CLOSE]).sum()),
                "b0_missing_next_open": sum(row["missingEntries"] for row in result["baseline"]),
                "b0_missing_held_bars": sum(row["missingHeld"] for row in result["baseline"]),
                "max_date": dates[-1],
                "input_sha256": sha256_file(output),
                "vix_csv_sha256": sha256_file(vix),
            }
        )
    )


def load_dev(path: Path, digest: str) -> DevPanel:
    """Authenticate and validate the development cut before using it or uploading it."""
    with np.load(_verified_file(path, digest), allow_pickle=False) as data:
        dates = tuple(data["dates"].tolist())
        dev_dates(dates)
        symbols = tuple(data["symbols"].tolist())
        if len(set(symbols)) != 62 or not set(MARKET) <= set(symbols):
            raise ValueError("Invalid exact-62 symbol axis")
        stock_mask, slots, bars, legs, macro, vix = (
            data[name] for name in ("stock_mask", "slots", "bars", "legs", "macro", "vix_gap")
        )
    if (
        stock_mask.shape != (62,)
        or stock_mask.dtype != np.bool_
        or stock_mask.sum() != 46
        or any(stock_mask[symbols.index(name)] for name in MARKET)
        or bars.shape != (6, DEV_SESSIONS, 62, SLOTS)
        or bars.dtype != np.float32
        or slots.shape != (DEV_SESSIONS,)
        or not np.issubdtype(slots.dtype, np.integer)
        or not np.isin(slots, (42, 78)).all()
        or legs.shape != (DEV_SESSIONS, len(B0), 6)
        or macro.shape != (len(COSTS), DEV_SESSIONS, 2)
        or not np.isfinite(legs).all()
        or not np.isfinite(macro).all()
        or (macro[..., 1] < 0).any()
        or vix.shape != (DEV_SESSIONS,)
        or not np.isnan(vix[0])
        or not np.isfinite(vix[1:]).all()
    ):
        raise ValueError("Incompatible ALPHA-20 dev panel")
    side, enter, leave, entry, exit_, qty = np.moveaxis(legs, -1, 0)
    active = side != 0
    if (
        not np.isin(side, [-1, 0, 1]).all()
        or (legs[~active] != 0).any()
        or not (enter[active] >= OPENING).all()
        or not (leave[active] > enter[active]).all()
        or not (leave < slots[:, None]).all()
        or any((value != value.astype(int)).any() for value in (enter, leave, qty))
        or (entry[active] <= 0).any()
        or (exit_[active] <= 0).any()
        or (qty[active] <= 0).any()
    ):
        raise ValueError("Invalid exact B0 trade ledger")
    return DevPanel(dates, symbols, stock_mask, slots, bars, legs, macro, vix)


def _lag(values: np.ndarray) -> np.ndarray:
    return np.concatenate((np.full_like(values[:1], np.nan), values[:-1]))


def clientele_asymmetry(opens: np.ndarray, closes: np.ndarray, window: int) -> np.ndarray:
    """Standardized trailing log overnight minus log intraday returns, excluding today's returns."""
    if opens.shape != closes.shape or len(opens) <= window or window < 2:
        raise ValueError("Clientele history must align and cover its trailing window")
    spread = np.log(opens / _lag(closes)) - np.log(closes / opens)
    rows = np.lib.stride_tricks.sliding_window_view(spread, window, axis=0)[:-1]
    valid = np.isfinite(rows)
    n = valid.sum(axis=-1)
    observed = np.where(valid, rows, 0)
    mean = observed.sum(axis=-1) / np.maximum(n, 1)
    variance = np.maximum(0, (observed**2).sum(axis=-1) / np.maximum(n, 1) - mean**2)
    score = mean * np.sqrt(n) / np.maximum(np.sqrt(variance), 1e-5)
    return np.concatenate((np.full_like(opens[:window], np.nan), np.where(n >= 0.8 * window, score, np.nan)))


def _stock_breadth(values: np.ndarray, stock_mask: np.ndarray) -> np.ndarray:
    stocks = values[:, stock_mask]
    present = np.isfinite(stocks)
    count = present.sum(axis=1)
    return np.where(count >= 20, np.where(present, stocks, 0).sum(axis=1) / np.maximum(count, 1), np.nan)


def conditioning_scores(panel: DevPanel, device: str = "cpu") -> dict[str, np.ndarray]:
    """Support for the existing side, evaluated no later than the first B0 checkpoint (10:00 ET)."""
    from bayn_research.kernels.microstructure_ops import path_signature_levy_area, rough_volatility_scaling

    if device == "cuda":
        import torch

        from bayn_research.kernels.gpu_ops import has_triton

        if not torch.cuda.is_available() or not has_triton():
            raise RuntimeError("The CUDA study requires the existing Triton kernels")

        def tensor(values):
            return torch.as_tensor(np.ascontiguousarray(values), device="cuda")

        def array(values):
            return values.detach().cpu().numpy()
    elif device == "cpu":
        tensor = array = np.asarray
    else:
        raise ValueError("Unknown study device")

    b0 = [panel.symbols.index(s) for s in B0]
    market = [panel.symbols.index(s) for s in MARKET]
    opening = panel.bars[..., :OPENING]
    side = panel.legs[..., SIDE]
    opens = opening[BAR_OPEN, :, :, 0].astype(np.float64)
    closes = panel.bars[BAR_CLOSE, np.arange(len(panel.dates)), :, panel.slots - 1].astype(np.float64)

    lps = {}
    for window in (60, 126):
        clientele = -np.tanh(clientele_asymmetry(opens, closes, window))
        breadth = _stock_breadth(clientele, panel.stock_mask)
        lps[f"lps{window}"] = side * (clientele[:, b0] + breadth[:, None]) / 2
        if window == 126:
            lps["lps126_etf_only"] = side * clientele[:, b0]

    # The current full-session Hurst statistic is not available at 10:00. Use yesterday's.
    rough_path = rough_volatility_scaling(tensor(panel.bars[BAR_CLOSE]), session_slots=panel.slots)
    rough = (
        np.tanh((_lag(array(rough_path.hurst_return_proxy))[:, b0] - 0.5) / 0.15)
        + np.tanh((_lag(array(rough_path.hurst_vol_roughness))[:, b0] - 0.1) / 0.1)
    ) / 2
    signature = path_signature_levy_area(
        tensor(opening[BAR_CLOSE]), tensor(opening[BAR_VOLUME]), min_valid_slots=OPENING
    )
    area = np.tanh(4 * array(signature.levy_area_pv_norm))
    levy = side * (area[:, b0] + _stock_breadth(area, panel.stock_mask)[:, None]) / 2

    high = np.max(opening[BAR_HIGH][:, market], axis=-1)
    low = np.min(opening[BAR_LOW][:, market], axis=-1)
    last = opening[BAR_CLOSE][:, market, -1]
    location = (2 * last - high - low) / np.where(high > low, high - low, np.nan)
    gaps = np.tanh(np.log(opens[:, market] / _lag(closes)[:, market]) / 0.005)
    opening_score = ((gaps + location) / 2).mean(axis=1)
    flow = side * opening_score[:, None]
    flow_vix = side * ((3 * opening_score - np.tanh(panel.vix_gap / 0.03)) / 4)[:, None]
    return {
        **lps,
        "rough": rough,
        "levy": levy,
        "gap_or": flow,
        "gap_or_vix": flow_vix,
        "composite": (lps["lps126"] + rough + levy + flow_vix) / 4,
        "composite_no_vix": (lps["lps126"] + rough + levy + flow) / 4,
    }


def conditioned_size(scores: np.ndarray, max_cut: float) -> np.ndarray:
    if not 0 <= max_cut <= 1:
        raise ValueError("Size haircut must be in [0, 1]")
    # Without a complete overlay signal, leave the original replay leg unchanged.
    return 1 - max_cut * np.clip(np.where(np.isfinite(scores), -scores, 0), 0, 1)


@dataclass(frozen=True)
class DepthSnapshot:
    event_ms: int
    received_ms: int
    bids: tuple[tuple[float, float], ...]  # (price, shares) best first
    asks: tuple[tuple[float, float], ...]


def depth_ofi(before: DepthSnapshot, after: DepthSnapshot, observed_ms: int) -> float:
    """Geometrically weight signed quote-event OFI across contemporaneous displayed levels."""
    books = []
    if not before.event_ms < after.event_ms or before.received_ms > after.received_ms:
        raise ValueError("Depth events must be in exchange and receipt order")
    for book in (before, after):
        if not book.event_ms <= book.received_ms <= observed_ms or observed_ms - book.event_ms > 2000:
            raise ValueError("Depth events must be observed and no more than 2 seconds old")
        bids, asks = np.asarray(book.bids), np.asarray(book.asks)
        if (
            bids.ndim != 2
            or bids.shape != asks.shape
            or bids.shape[0] < 2
            or bids.shape[1] != 2
            or not (np.isfinite(bids).all() and np.isfinite(asks).all())
            or (bids <= 0).any()
            or (asks <= 0).any()
            or not (np.diff(bids[:, 0]) < 0).all()
            or not (np.diff(asks[:, 0]) > 0).all()
            or bids[0, 0] >= asks[0, 0]
        ):
            raise ValueError("Expected distinct, positive, uncrossed multi-level depth")
        books.append((bids, asks))
    (bid0, ask0), (bid1, ask1) = books
    if bid0.shape != bid1.shape:
        raise ValueError("Depth level counts must align")
    bid = (bid1[:, 0] >= bid0[:, 0]) * bid1[:, 1] - (bid1[:, 0] <= bid0[:, 0]) * bid0[:, 1]
    ask = (ask1[:, 0] >= ask0[:, 0]) * ask0[:, 1] - (ask1[:, 0] <= ask0[:, 0]) * ask1[:, 1]
    capacity = bid0[:, 1] + bid1[:, 1] + ask0[:, 1] + ask1[:, 1]
    return float(np.average((bid + ask) / capacity, weights=0.5 ** np.arange(len(bid))))


def adaptive_entry_delay_ms(
    depth: dict[str, tuple[DepthSnapshot, DepthSnapshot]],
    symbol: str,
    side: int,
    observed_ms: int,
    regular_open_ms: int,
    lease_start_ms: int,
    expiry_ms: int,
    minimum_dwell_ms: int,
    baseline_delay_ms: int,
) -> int | None:
    """Shadow-only escalation offset. None leaves timing unchanged; collar and spread gates still own pricing."""
    if symbol not in B0 or side not in (-1, 1) or not 0 < minimum_dwell_ms <= baseline_delay_ms <= 59_000:
        raise ValueError("Invalid B0 execution parameters")
    if not regular_open_ms <= lease_start_ms <= observed_ms < expiry_ms:
        raise ValueError("Execution observation is outside the regular-session lease")
    limit = min(59_000, expiry_ms - lease_start_ms - 1)
    if limit < minimum_dwell_ms or observed_ms - regular_open_ms < 5 * 60_000 or not set(MARKET) <= depth.keys():
        return None
    flow = {s: depth_ofi(*depth[s], observed_ms) for s in MARKET}
    peers = [flow[s] for s in MARKET if s != symbol]
    pressure = side * (flow[symbol] + sum(peers) / 4) / 1.5
    # Fade the extra patience as the opening auction's liquidity shock decays.
    opening_decay = np.exp(-(observed_ms - regular_open_ms) / (30 * 60_000))
    delay = round(baseline_delay_ms * (1 - 0.5 * pressure + 0.25 * opening_decay))
    return int(np.clip(delay, minimum_dwell_ms, limit))


def bar_volume_clock(panel: DevPanel) -> tuple[np.ndarray, np.ndarray]:
    """Signed-volume *proxy*, available only through each replay entry's completed decision bar."""
    ids = [panel.symbols.index(s) for s in MARKET]
    _, highs, lows, closes, volume, _ = panel.bars[:, :, ids, :]
    end = panel.legs[..., ENTRY_SLOT].astype(int)  # exclusive
    day = np.arange(len(panel.dates))[:, None, None]
    market = np.arange(len(ids))[None, None, :]
    active = panel.legs[..., SIDE] != 0
    width = highs - lows
    clv = np.where(np.isfinite(width), (2 * closes - highs - lows) / np.where(width > 0, width, 1), np.nan)
    valid = np.isfinite(clv) & np.isfinite(volume)

    def cum(x):
        return np.pad(np.cumsum(np.where(valid, x, 0), axis=-1, dtype=np.float64), ((0, 0), (0, 0), (1, 0)))

    flow, traded, count = cum(clv * volume), cum(volume), cum(valid)
    horizon_pressure = []
    for window in (1, 3, 6):
        right = end[..., None]
        left = np.maximum(right - window, 0)
        v = traded[day, market, right] - traded[day, market, left]
        signed = flow[day, market, right] - flow[day, market, left]
        present = count[day, market, right] - count[day, market, left] == window
        horizon_pressure.append(np.where(present & (v > 0), signed / np.where(v > 0, v, 1), np.nan))
    summed = np.mean(horizon_pressure, axis=0)
    # MARKET order is SPY, QQQ, SMH; use half own pressure and half peer average.
    own = summed[:, (0, 1), (1, 2)]
    cross = (summed.sum(axis=-1) - own) / 2
    pressure = panel.legs[..., SIDE] * (own + cross) / 2
    coarse_spread = width / closes  # 5m realized range, not a bid/ask spread
    initial = np.mean(coarse_spread[:, 1:, :OPENING], axis=-1)
    recent = coarse_spread[np.arange(len(end))[:, None], [1, 2], np.maximum(end - 1, 0)]
    range_ratio = recent / np.where(initial > 0, initial, np.nan)
    return np.where(active, pressure, np.nan), np.where(active, range_ratio, np.nan)


def execution_proxy(panel: DevPanel, threshold: float) -> dict:
    """Price-only sensitivity; not a quote, queue, production fill, or sub-minute dwell estimate."""
    pressure, range_ratio = bar_volume_clock(panel)
    side, entry_slot, exit_slot, price, _, qty = np.moveaxis(panel.legs, -1, 0)
    active = side != 0
    wait = active & (pressure <= -threshold) & (range_ratio >= 1)
    original_slot = entry_slot.astype(int)
    alternate_slot = original_slot + wait
    days = np.arange(len(side))[:, None]
    symbols = [panel.symbols.index(s) for s in B0]
    alternate = panel.bars[BAR_OPEN, days, symbols, np.minimum(alternate_slot, SLOTS - 1)]
    alternate = np.where(wait, alternate, price)
    paired = active & (alternate_slot < exit_slot) & np.isfinite(alternate)
    arrival = panel.bars[BAR_CLOSE, days, symbols, np.maximum(original_slot - 1, 0)]
    mark0 = panel.bars[BAR_CLOSE, days, symbols, original_slot]
    mark1 = panel.bars[BAR_CLOSE, days, symbols, np.minimum(alternate_slot, SLOTS - 1)]
    valid_marks = paired & np.isfinite(mark0) & np.isfinite(mark1)
    comparable = paired & np.isfinite(arrival)
    saved = side * (price - alternate) / np.where(comparable, arrival, 1) * 10_000
    base_move = side * (mark0 - price) / np.where(valid_marks, price, 1) * 10_000
    new_move = side * (mark1 - alternate) / np.where(valid_marks, alternate, 1) * 10_000

    def average(values, mask) -> float | None:
        return float(np.average(values[mask], weights=(qty * price)[mask])) if mask.any() else None

    def metrics(mask: np.ndarray) -> dict:
        valid = comparable & mask
        mark = valid_marks & mask
        return {
            "paired": int(valid.sum()),
            "matched_markouts": int(mark.sum()),
            "price_only_saved_bp": average(saved, valid),
            "spread_contraction_sensitivity_bp": [
                average(saved + contraction * wait, valid) for contraction in (-2, 0, 1, 2)
            ],
            "adverse_markout_loss_bp_before": average(np.maximum(-base_move, 0), mark),
            "adverse_markout_loss_bp_after": average(np.maximum(-new_move, 0), mark),
            "adverse_markout_fraction_before": float((base_move[mark] < 0).mean()) if mark.any() else None,
            "adverse_markout_fraction_after": float((new_move[mark] < 0).mean()) if mark.any() else None,
        }

    return {
        "threshold": threshold,
        "opportunities": int(active.sum()),
        "missing_decision_proxy": int((active & (~np.isfinite(pressure) | ~np.isfinite(range_ratio))).sum()),
        "delay_recommendations": int(wait.sum()),
        "missing_delayed_price": int((wait & ~paired).sum()),
        "all": metrics(active),
        "delayed": metrics(wait),
    }


def allocation_weights(returns: np.ndarray, window: int, method: str, step: float) -> np.ndarray:
    """Long-only, fully invested targets; marks through close t-1 set the capital split for t."""
    if (
        returns.ndim != 2
        or returns.shape[1] != 2
        or not np.isfinite(returns).all()
        or window < 2
        or len(returns) <= window
        or not 0 < step <= 1
    ):
        raise ValueError("Invalid aligned sleeve marks or allocator configuration")
    history = np.lib.stride_tricks.sliding_window_view(returns, window, axis=0)[:-1]
    demeaned = history - history.mean(axis=-1, keepdims=True)
    bvar, mvar = np.maximum((demeaned**2).mean(axis=-1), 1e-10).T
    parity = np.sqrt(mvar) / (np.sqrt(mvar) + np.sqrt(bvar))
    if method == "inverse_vol":
        aim = parity
    elif method == "inverse_variance":
        aim = mvar / (bvar + mvar)
    elif method == "shrinkage_rp":
        # Two-sleeve ERC alone cancels covariance. Shrink the off-diagonal 50% and blend
        # ERC with constrained minimum variance to test covariance without a large-matrix estimator.
        covariance = 0.5 * (demeaned[:, 0] * demeaned[:, 1]).mean(axis=-1)
        minimum_variance = (mvar - covariance) / (bvar + mvar - 2 * covariance)
        aim = (parity + np.clip(minimum_variance, 0, 1)) / 2
    else:
        raise ValueError("Unknown allocation method")
    weights = np.full(len(returns), 0.5)
    for t, target in enumerate(np.clip(aim, 0.25, 0.75), window):
        weights[t] = weights[t - 1] + step * (target - weights[t - 1])
    return weights


def allocate_economics(
    weights: np.ndarray, b0: np.ndarray, macro: np.ndarray, b0_turnover: np.ndarray, macro_turnover: np.ndarray
) -> tuple[np.ndarray, np.ndarray]:
    """Price sleeve transfers on both sides against the previous close's marked (drifted) allocation."""
    before_cost = weights * b0 + (1 - weights) * macro
    if (before_cost <= -1).any():
        raise ValueError("Nonpositive portfolio NAV makes capital transfers undefined")
    drifted = weights[:-1] * (1 + b0[..., :-1]) / (1 + before_cost[..., :-1])
    transfers = np.pad(2 * np.abs(weights[1:] - drifted), ((0, 0), (1, 0)))
    return (
        before_cost - np.asarray(COSTS)[:, None] * 1e-4 * transfers,
        weights * b0_turnover + (1 - weights) * macro_turnover + transfers,
    )


@dataclass(frozen=True)
class Candidate:
    track: str
    config: dict
    b0: np.ndarray
    paired: np.ndarray
    b0_turnover: np.ndarray
    paired_turnover: np.ndarray

    @property
    def name(self) -> str:
        return self.track + ":" + ":".join(map(str, self.config.values()))


def candidate_grid(panel: DevPanel, device: str) -> tuple[Candidate, list[Candidate]]:
    b0, b0_turnover = b0_economics(panel.legs)
    macro, macro_turnover = np.moveaxis(panel.macro, -1, 0)
    pair = (b0 + macro) / 2
    pair_turnover = (b0_turnover + macro_turnover) / 2
    control = Candidate("control", {"weights": "50/50"}, b0, pair, b0_turnover, pair_turnover)
    candidates = []
    for feature, scores in conditioning_scores(panel, device).items():
        for max_cut in (0.25, 0.50):
            r, to = b0_economics(panel.legs, conditioned_size(scores, max_cut))
            candidates.append(
                Candidate(
                    "20A", {"feature": feature, "max_cut": max_cut}, r, (r + macro) / 2, to, (to + macro_turnover) / 2
                )
            )
    priced_marks = np.stack((b0[COSTS.index(5)], macro[COSTS.index(5)]), axis=-1)
    for method in ("inverse_vol", "inverse_variance", "shrinkage_rp"):
        for window in (20, 60, 126):
            for step in (0.10, 0.25):
                w = allocation_weights(priced_marks, window, method, step)
                r, to = allocate_economics(w, b0, macro, b0_turnover, macro_turnover)
                config = {"method": method, "window": window, "step": step}
                candidates.append(Candidate("20C", config, b0, r, b0_turnover, to))
    return control, candidates


def subset_sharpes(returns: np.ndarray, masks: np.ndarray, device: str) -> np.ndarray:
    """Compute exact paired Sharpe comparisons using batched float64 masked moments."""
    flat = returns.reshape(-1, returns.shape[-1])
    if device == "cuda":
        import torch

        daily = torch.as_tensor(flat, dtype=torch.float64, device="cuda")
        indicator = torch.as_tensor(masks, dtype=torch.float64, device="cuda")
        total = (indicator @ daily.T).cpu().numpy()
        squares = (indicator @ (daily**2).T).cpu().numpy()
    elif device == "cpu":
        indicator = masks.astype(np.float64)
        total, squares = indicator @ flat.T, indicator @ (flat**2).T
    else:
        raise ValueError("Unknown study device")
    count = masks.sum(axis=1)[:, None]
    if (count < 2).any():
        raise ValueError("A reporting subset has fewer than two observations")
    mean = total / count
    variance = (squares - count * mean**2) / (count - 1)
    sharpe = np.divide(
        mean * np.sqrt(252), np.sqrt(np.maximum(variance, 0)), out=np.full_like(mean, np.nan), where=variance > 0
    )
    return sharpe.reshape(len(masks), *returns.shape[:-1])


def _finite(values: np.ndarray) -> list:
    """JSON-safe array; an undefined Sharpe is not zero or a pass."""
    return np.where(np.isfinite(values), values, None).tolist()


def _economics(returns: np.ndarray, turnover: np.ndarray) -> dict:
    result = []
    for i, row in enumerate(returns):
        traded = turnover[i] if turnover.ndim == 2 else turnover
        m = compute_series_metrics(row, traded)
        result.append(
            {
                "sharpe": m["sharpe"],
                "cagr": m["cagr"],
                "max_drawdown": m["maxDrawdown"],
                "annual_turnover": float(traded.mean() * 252),
            }
        )
    return dict(zip(map(str, COSTS), result, strict=True))


def _risk_ok(candidate: dict, baseline: dict) -> bool:
    return all(
        candidate[str(bp)][measure] <= baseline[str(bp)][measure] + 1e-12
        for bp in (5, 10)
        for measure in ("max_drawdown", "annual_turnover")
    )


def gate_failures(row: dict, baseline: dict) -> list[str]:
    """Both development cost tiers must pass the same lift route, split and year gates."""
    failures = []
    track = row["track"]
    if track not in ("20A", "20C"):
        return ["unsupported_tracking_evidence"]
    pair, b0 = np.asarray(row["paired_lift"], float), np.asarray(row["b0_lift"], float)
    folds = np.asarray(row["fold_paired_lift"], float)
    years = np.asarray(row["year_paired_lift"], float)
    ex_crisis = np.asarray(row["ex_crisis_paired_lift"], float)
    if (
        pair.shape != (2,)
        or b0.shape != (2,)
        or folds.shape != (20, 2)
        or years.shape != (8, 2)
        or ex_crisis.shape != (2, 2)
        or any(len(row[key]) != 2 for key in ("family_pbo", "pooled_pbo", "paired_difference_dsr"))
    ):
        raise ValueError("Incomplete registered evidence for the development gate")
    if not all(value is not None and value < 0.25 for value in row["family_pbo"] + row["pooled_pbo"]):
        failures.append("PBO")
    if not all(value is not None and value > 0.50 for value in row["paired_difference_dsr"]):
        failures.append("DSR")
    if int(np.all(folds > 0, axis=1).sum()) < (20 if track == "20A" else 16):
        failures.append("CPCV")
    if int(np.all(years[np.arange(8) != 4] > 0, axis=1).sum()) < 5 or not np.all(ex_crisis > 0):
        failures.append("non_2020")
    paired_route = np.all(pair >= 0.15) and _risk_ok(row["paired"], baseline["paired"])
    b0_route = track == "20A" and np.all(b0 >= 0.25) and _risk_ok(row["b0"], baseline["b0"])
    if not (paired_route or b0_route):
        failures.append("lift_drawdown_turnover")
    if not np.all(pair > 0) or not _risk_ok(row["paired"], baseline["paired"]):
        failures.append("paired_risk_or_lift")
    if track == "20A" and (not np.all(b0 > 0) or not _risk_ok(row["b0"], baseline["b0"])):
        failures.append("b0_risk_or_lift")
    return failures


def evaluate_dev(panel: DevPanel, device: str) -> dict:
    """Score the registered candidates, not the sealed holdout. No retraining on test dates."""
    dev_dates(panel.dates)
    control, candidates = candidate_grid(panel, device)
    paths = [*candidates, control]
    n = len(panel.dates)
    splits = generate_cpcv_splits(n, n_groups=6, k_test_groups=3, purge_sessions=20, embargo_sessions=5)
    dates = np.array(panel.dates)
    calendar_years = np.array([int(date[:4]) for date in dates])
    year_masks = [calendar_years == year for year in range(2016, 2024)]
    crisis = [calendar_years != 2020, (dates < "2020-03-01") | (dates > "2020-03-31")]
    grid = np.stack([np.stack((p.b0, p.paired)) for p in paths])
    masks = np.zeros((2 * len(splits), n), dtype=bool)
    for i, split in enumerate(splits):
        masks[i, split.train_indices] = True
        masks[i + len(splits), split.test_indices] = True
    scores = subset_sharpes(grid, np.concatenate((masks, [np.ones(n, bool), *year_masks, *crisis])), device)
    differences = scores[:, :-1] - scores[:, -1:]
    gate_costs = [COSTS.index(5), COSTS.index(10)]
    paired_lifts = differences[:, :, 1, :][..., gate_costs]
    increments = grid[:-1, 1] - grid[-1, 1]
    variance = increments.std(axis=-1, ddof=1)
    incremental_sharpes = np.divide(increments.mean(axis=-1), variance, out=np.zeros_like(variance), where=variance > 0)
    dsr_std = incremental_sharpes.std(axis=0, ddof=1)

    def pbo(ids: list[int]) -> list[float | None]:
        return [
            compute_pbo(
                paired_lifts[: len(splits), ids, cost],
                paired_lifts[len(splits) : 2 * len(splits), ids, cost],
                [candidates[i].name for i in ids],
            ).pbo
            for cost in range(2)
        ]

    pooled = pbo(list(range(len(candidates))))
    families = {track: pbo([i for i, p in enumerate(candidates) if p.track == track]) for track in ("20A", "20C")}
    base = {
        "b0": _economics(control.b0, control.b0_turnover),
        "paired": _economics(control.paired, control.paired_turnover),
        "macro_v3": _economics(panel.macro[..., 0], panel.macro[..., 1]),
    }
    whole = 2 * len(splits)
    reported = []
    for i, path in enumerate(candidates):
        folds = paired_lifts[len(splits) : whole, i]
        years = paired_lifts[whole + 1 : whole + 9, i]
        row = {
            "name": path.name,
            "track": path.track,
            "config": path.config,
            "b0": _economics(path.b0, path.b0_turnover),
            "paired": _economics(path.paired, path.paired_turnover),
            "b0_lift": _finite(differences[whole, i, 0, gate_costs]),
            "paired_lift": _finite(paired_lifts[whole, i]),
            "fold_paired_lift": _finite(folds),
            "positive_joint_folds": int(np.all(folds > 0, axis=1).sum()),
            "year_paired_lift": _finite(years),
            "year_b0_lift": _finite(differences[whole + 1 : whole + 9, i, 0, :][..., gate_costs]),
            "ex_crisis_paired_lift": _finite(paired_lifts[whole + 9 :, i]),
            "family_pbo": families[path.track],
            "pooled_pbo": pooled,
            "paired_difference_dsr": [
                deflated_sharpe_ratio(increments[i, j], len(candidates), dsr_std[j])[0] for j in gate_costs
            ],
        }
        row["gate_failures"] = gate_failures(row, base)
        reported.append(row)
    static_weights = np.full(n, 1 / 3)
    static = allocate_economics(
        static_weights, control.b0, panel.macro[..., 0], control.b0_turnover, panel.macro[..., 1]
    )
    return {
        "cost_bps": COSTS,
        "max_date": panel.dates[-1],
        "sessions": n,
        "cpcv_test_groups": [s.test_groups for s in splits],
        "baseline": base,
        "static_one_third_b0": _economics(*static),
        "candidates": reported,
        "execution_price_proxy": [execution_proxy(panel, cutoff) for cutoff in (0.10, 0.20)],
        "depth_data_status": "unavailable; no execution candidate eligible",
        "dev_passes": [p["name"] for p in reported if not p["gate_failures"]],
    }


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="command", required=True)
    prep = commands.add_parser("prepare-dev")
    for argument in ("directory", "output", "vix", "bayn"):
        prep.add_argument(argument, type=Path)
    verify = commands.add_parser("verify-dev")
    verify.add_argument("input", type=Path)
    verify.add_argument("sha256")
    develop = commands.add_parser("develop")
    develop.add_argument("input", type=Path)
    develop.add_argument("sha256")
    develop.add_argument("output", type=Path)
    develop.add_argument("--device", choices=("cpu", "cuda"), default="cuda")
    args = parser.parse_args()
    if args.command == "prepare-dev":
        prepare_dev(args.directory.resolve(), args.output, args.vix, args.bayn)
        return
    panel = load_dev(args.input, args.sha256)
    b0, _ = b0_economics(panel.legs)
    parity = verify_dev_parity(b0, panel.macro[..., 0])
    if args.command == "verify-dev":
        print(json.dumps({"input_sha256": args.sha256, "max_date": panel.dates[-1], "parity": parity}))
        return
    compute = {"device": args.device}
    if args.device == "cuda":
        import torch
        import triton

        gpu = torch.cuda.get_device_properties(0)
        if gpu.name != "NVIDIA L4":
            raise RuntimeError(f"Registered development sweep requires NVIDIA L4, got {gpu.name}")
        compute.update(gpu=gpu.name, torch=torch.__version__, cuda=torch.version.cuda, triton=triton.__version__)
    output = evaluate_dev(panel, args.device)
    if args.device == "cuda":
        compute["gpu_peak_bytes"] = torch.cuda.max_memory_allocated()
    output.update(input_sha256=args.sha256, compute=compute)
    with args.output.open("x") as file:
        json.dump(output, file, indent=2, allow_nan=False)
        file.write("\n")
    print(json.dumps({"max_date": panel.dates[-1], "compute": compute, "dev_passes": output["dev_passes"]}))


if __name__ == "__main__":
    main()
