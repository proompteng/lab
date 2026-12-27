"""Compact a private Alpaca IEX extract into disjoint development and frozen GPU inputs."""

import json
from datetime import datetime, timedelta
from pathlib import Path
from zoneinfo import ZoneInfo

import numpy as np

EASTERN = ZoneInfo("America/New_York")
POOL = [
    "SPY",
    "QQQ",
    "IWM",
    "DIA",
    "SMH",
    "XLK",
    "XLF",
    "XLE",
    "XLV",
    "XLI",
    "ARKK",
    "TLT",
    "IEF",
    "GLD",
    "SLV",
    "USO",
    "HYG",
    "NVDA",
    "AAPL",
    "MSFT",
    "AMZN",
    "META",
    "GOOGL",
    "TSLA",
    "AMD",
    "AVGO",
    "MU",
    "MRVL",
    "INTC",
    "ARM",
    "SMCI",
    "PLTR",
    "NFLX",
    "ORCL",
    "CRM",
    "COIN",
    "MSTR",
    "MARA",
    "HOOD",
    "SOFI",
    "UBER",
    "SHOP",
    "XYZ",
    "JPM",
    "GS",
    "XOM",
    "CVX",
    "UNH",
    "LLY",
    "BA",
]
LEGACY = ["NVDA", "AMD", "AVGO", "MU", "MRVL", "COHR", "WDC", "LITE", "CRDO", "SNDK"]
SYMBOLS = [*POOL, *sorted(set(LEGACY) - set(POOL))]
DEV = 75


def sessions(root: Path):
    rows = json.loads((root / "calendar.json").read_bytes())["calendar"]
    dates = [r["date"] for r in rows]
    if (
        len(rows) != 105
        or dates != sorted(set(dates))
        or [dates[i] for i in (0, 74, 75, -1)] != ["2026-07-16", "2026-10-29", "2026-10-30", "2026-12-11"]
    ):
        raise ValueError("Unexpected calendar or split")
    for row in rows:
        start, end = (datetime.fromisoformat(row[k]).replace(tzinfo=EASTERN) for k in ("open", "close"))
        if start.date().isoformat() != row["date"] or start.strftime("%H:%M") != "09:30":
            raise ValueError("Invalid exchange open")
        minutes = 210 if row["date"] == "2026-11-27" else 390
        if end - start != timedelta(minutes=minutes):
            raise ValueError("Invalid exchange close")
        yield start, end


def summarize(rows: np.ndarray, length: int):
    """Rows: minute since open, OHLC, volume, trades, VWAP. No overnight or missing-minute returns."""
    minute = rows[:, 0].astype(int)
    if (
        not len(rows)
        or not np.isfinite(rows).all()
        or (rows[:, 1:] <= 0).any()
        or (minute != rows[:, 0]).any()
        or (np.diff(minute) <= 0).any()
        or minute[0] < 0
        or minute[-1] >= length
    ):
        raise ValueError("Invalid regular-hours bars")
    _, opening, high, low, close, volume, _, vwap = rows.T
    # Last completed interval ends at 10:59, a minute before the entry snapshot.
    known = minute < 89
    morning = np.full(3, np.nan)
    if minute[0] < 5 and np.any(known & (minute >= 84)):
        morning[:] = opening[0], close[known][-1], np.average(vwap[known], weights=volume[known])

    returns = np.diff(np.log(close))[np.diff(minute) == 1] * 1e4
    bins, first, counts = np.unique(minute // 5, return_index=True, return_counts=True)
    last = close[first + counts - 1]
    prev = last[:-1]
    adjacent = np.diff(bins) == 1
    hi = np.maximum.reduceat(high, first)[1:]
    lo = np.minimum.reduceat(low, first)[1:]
    tr = (np.maximum(hi, prev) - np.minimum(lo, prev)) / prev * 1e4
    aligned = np.full(77, np.nan, dtype=np.float32)
    aligned[bins[1:][adjacent] - 1] = np.diff(np.log(last))[adjacent] * 1e4
    stats = [
        len(rows),
        volume.sum(),
        volume @ vwap,
        returns @ returns,
        len(returns),
        tr[adjacent].sum(),
        adjacent.sum(),
    ]
    return morning, stats, aligned


def book(row: dict | None, symbol: str, earliest: datetime, latest: datetime):
    if row is None:
        return None
    when = datetime.fromisoformat(row["timestamp"])
    if row["symbol"] != symbol or not earliest <= when < latest:
        raise ValueError("Quote outside requested symbol or time window")
    values = [row[key] for key in ("bid_price", "ask_price", "bid_size", "ask_size")]
    if not np.isfinite(values).all() or min(values) <= 0 or values[1] <= values[0]:
        return None
    if row["bid_exchange"] != "V" or row["ask_exchange"] != "V":
        raise ValueError("Expected IEX quotes")
    return values


def read_quotes(root: Path, day: int, start: datetime, end: datetime):
    snapshots = np.full((len(SYMBOLS), 2, 3, 4), np.nan)
    delayed = np.zeros(len(SYMBOLS), dtype=bool)
    exit_at = end - timedelta(minutes=10)
    for side, cut in enumerate((start + timedelta(minutes=90), exit_at)):
        seen = set()
        for page in json.loads((root / f"{day}_{side}.json").read_bytes()):
            req = page["req"]
            if (
                req["feed"] != "iex"
                or datetime.fromisoformat(req["end"]) != cut
                or datetime.fromisoformat(req["start"]) != cut - timedelta(seconds=3)
                or page["records"] >= req["limit"]
                or set(req["symbol"]) != set(page["points"])
                or seen.intersection(req["symbol"])
            ):
                raise ValueError("Incomplete or overlapping quote request")
            seen.update(req["symbol"])
            for s, points in page["points"].items():
                if len(points["snapshots"]) != 3:
                    raise ValueError("Invalid quote sample count")
                for j, row in enumerate(points["snapshots"]):
                    values = book(row, s, cut - timedelta(seconds=3), cut - timedelta(seconds=2 - j))
                    if values:
                        snapshots[SYMBOLS.index(s), side, j] = values
        if seen != set(SYMBOLS):
            raise ValueError("Missing quote request")

    execution = snapshots[:, :, -1].copy()
    # Never discard a trade because the planned exit had no fresh book. Wait for the next two-sided update.
    for page in json.loads((root / f"{day}_next.json").read_bytes()):
        if page["req"]["feed"] != "iex" or page["records"] >= page["req"]["limit"]:
            raise ValueError("Invalid delayed exit request")
        for s, row in page["next"].items():
            i = SYMBOLS.index(s)
            values = book(row, s, exit_at, exit_at + timedelta(minutes=5, microseconds=1))
            if values:
                if np.isfinite(execution[i, 1, 0]):
                    raise ValueError("Duplicate exit quote")
                execution[i, 1] = values
                delayed[i] = True
    if not np.isfinite(execution[:, 1]).all():
        raise ValueError(f"Unpriced exit on session {day}")
    return execution, delayed, snapshots[:, :, :, :2].reshape(len(SYMBOLS), 6, 2)


def volumes(root: Path, dates: list[str]):
    result = []
    for feed in ("iex", "sip"):
        response = json.loads((root / f"{feed}.json").read_bytes())
        if response["request"]["feed"] != feed or response["request"]["timeframe"] != "1Day":
            raise ValueError("Wrong volume reference")
        values = []
        for symbol in SYMBOLS:
            bars = response["bars"][symbol]
            if [r["timestamp"][:10] for r in bars] != dates or any(r["symbol"] != symbol for r in bars):
                raise ValueError("Unmatched daily volume")
            values.append([r["volume"] for r in bars])
        result.append(values)
    array = np.array(result)
    if not np.isfinite(array).all() or (array <= 0).any() or (array[0] > array[1]).any():
        raise ValueError("Invalid matched volume")
    return array


def pack(root: Path, destination: Path, *, frozen: bool):
    calendar = list(sessions(root))
    offset = DEV if frozen else 0
    period = calendar[DEV:] if frozen else calendar[:DEV]
    dates = [start.date().isoformat() for start, _ in period]
    shape = len(period), len(SYMBOLS)
    morning = np.empty((*shape, 3))
    stats = np.empty((*shape, 7))
    returns = np.empty((*shape, 77), dtype=np.float32)
    for i, s in enumerate(SYMBOLS):
        for first, stop in [(75, 90), (90, 105)] if frozen else [(0, 21), (21, 42), (42, 63), (63, 75)]:
            base = root / "bars" / f"{s}_{first}"
            pages = json.loads(base.with_suffix(".json").read_bytes())
            cursor = first
            for page in pages:
                req = page["req"]
                start, end = datetime.fromisoformat(req["start"]), datetime.fromisoformat(req["end"])
                if (
                    cursor >= stop
                    or start != calendar[cursor][0]
                    or req["symbol"] != s
                    or req["feed"] != "iex"
                    or req["timeframe"] != "1Min"
                    or page["records"] >= req["limit"]
                ):
                    raise ValueError("Invalid IEX minute page")
                while cursor < stop and calendar[cursor][1] <= end + timedelta(seconds=1):
                    cursor += 1
                if cursor == first or calendar[cursor - 1][1] != end + timedelta(seconds=1):
                    raise ValueError("Unexpected minute page boundary")
            if cursor != stop:
                raise ValueError("Missing minute pages")
            rows = np.loadtxt(base.with_suffix(".csv"), delimiter=",")
            if not np.array_equal(np.unique(rows[:, 0]), np.arange(first, stop)):
                raise ValueError(f"Incomplete sessions: {base.name}")
            for day in range(first, stop):
                j = day - offset
                start, end = calendar[day]
                morning[j, i], stats[j, i], returns[j, i] = summarize(
                    rows[rows[:, 0] == day, 1:], int((end - start).total_seconds() / 60)
                )
    quotes = [read_quotes(root / "quotes", i + offset, *session) for i, session in enumerate(period)]
    books, delayed, samples = map(np.stack, zip(*quotes, strict=True))
    metrics = {} if frozen else dict(stats=stats, returns=returns, samples=samples, volumes=volumes(root, dates))
    np.savez_compressed(
        destination, symbols=SYMBOLS, dates=dates, morning=morning, books=books, delayed=delayed, **metrics
    )
