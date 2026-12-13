"""Scope the registered playground pack for the ALPHA-25 CUDA worker."""

from __future__ import annotations

import zipfile
from datetime import date, datetime, time
from pathlib import Path
from zoneinfo import ZoneInfo

import numpy as np

DEV_END = "2023-12-29"
SLOTS = 78
ENTRY = 6  # 10:00 bar, using information through the 09:55 bar.
HEDGE = "SPY"
# Match ALPHA-16's comparison universe; it is not the roster of the full SIP tape.
STOCKS = tuple(
    [
        "AAPL",
        "AMAT",
        "AMD",
        "AMZN",
        "ANET",
        "ASML",
        "AVGO",
        "COHR",
        "GOOGL",
        "INTC",
        "KLAC",
        "LITE",
        "LRCX",
        "META",
        "MRVL",
        "MSFT",
        "MSTR",
        "MU",
        "NFLX",
        "NOW",
        "NVDA",
        "ORCL",
        "PANW",
        "SHOP",
        "TSLA",
        "TSM",
        "WDC",
    ]
)
SIP_ETFS = frozenset(
    ["ARKK", "GLD", "IEF", "IWM", "QQQ", "SMH", "SPY", "TLT", "USO", "XBI", "XLE", "XLF", "XLI", "XLK", "XLV", "XLY"]
)
PACK_KEYS = {
    "dates",
    "symbols",
    "close",
    "volume",
    "vwap",
    "open",
    "slots",
    "daily_symbols",
    "daily_stock_mask",
    "daily_bars",
}


def check_calendar(dates: np.ndarray) -> None:
    if dates.shape != (2012,) or dates.dtype.kind != "U" or dates[-1] != DEV_END:
        raise ValueError("ALPHA-25 requires the full registered development calendar")
    if any(date.fromisoformat(day).isoformat() != day or day > DEV_END for day in dates):
        raise ValueError("non-development date in CUDA payload")
    if np.any(dates[1:] <= dates[:-1]):
        raise ValueError("CUDA calendar is not strictly ordered")


def load_payload(path: Path) -> dict[str, np.ndarray]:
    """Read calendars and rosters before price tensors. No crypto member is admitted."""
    with np.load(path, allow_pickle=False) as source:
        if len(source.files) != len(PACK_KEYS) or set(source.files) != PACK_KEYS:
            raise ValueError("unexpected ALPHA-25 data members")
        dates, symbols = source["dates"], source["symbols"]
        check_calendar(dates)
        daily, stocks = source["daily_symbols"], source["daily_stock_mask"]
        if (
            daily.shape != (168,)
            or daily.dtype.kind != "U"
            or len(set(daily)) != len(daily)
            or stocks.shape != daily.shape
            or stocks.dtype != np.bool_
            or stocks.sum() != 138
            or symbols.shape != (59,)
            or symbols.dtype.kind != "U"
            or len(set(symbols)) != len(symbols)
            or not set(STOCKS).issubset(symbols)
            or not SIP_ETFS.issubset(symbols)
            or any(not s.isascii() or not s.replace(".", "").isalnum() or not s.isupper() for s in (*daily, *symbols))
        ):
            raise ValueError("unexpected US equity/ETF coverage in CUDA payload")
        arrays = dict(source)
    cube = (len(dates), len(symbols), SLOTS)
    # Price/volume wire fields are byte-shuffled int32 lanes. Restore exactly the verified staging bits.
    expected = (4, int(np.prod(cube)))
    for name in ("close", "volume", "vwap"):
        lane = arrays[name]
        if lane.dtype != np.uint8 or lane.shape != expected:
            raise ValueError(f"unexpected compact SIP lane: {name}")
        arrays[name] = np.ascontiguousarray(lane.T).view(np.int32).reshape(cube)
    close = np.cumsum(arrays["close"], axis=-1, dtype=np.int32)
    arrays["close"] = close.view(np.float32)
    arrays["vwap"] = (close + arrays["vwap"]).view(np.float32)
    if (
        any(arrays[name].shape != cube or arrays[name].dtype != np.float32 for name in ("close", "vwap"))
        or arrays["volume"].shape != cube
        or arrays["volume"].dtype != np.int32
        or arrays["open"].shape != cube[:2]
        or arrays["open"].dtype != np.float32
        or arrays["daily_bars"].shape != (len(dates), len(daily), 6)
        or arrays["daily_bars"].dtype != np.float64
        or arrays["slots"].shape != dates.shape
        or not np.isin(arrays["slots"], (42, 78)).all()
        or np.count_nonzero(arrays["volume"] >= 0) != 7_829_805
    ):
        raise ValueError("CUDA payload does not have registered coverage")
    quotes = arrays["volume"] >= 0
    for name in ("close", "vwap"):
        prices = arrays[name]
        if np.isinf(prices).any() or not np.array_equal(np.isfinite(prices), quotes) or (prices <= 0).any():
            raise ValueError(f"invalid SIP {name} field")
    if (
        np.any(quotes & (np.arange(SLOTS) >= arrays["slots"][:, None, None]))
        or np.any(arrays["volume"] < -1)
        or np.isinf(arrays["open"]).any()
        or (arrays["open"] <= 0).any()
    ):
        raise ValueError("invalid SIP quote clock or opening prices")
    return arrays


def write_payload(output: Path, data: dict[str, np.ndarray]) -> None:
    """Losslessly reduce transport using per-session price deltas and byte shuffling."""
    close = data["close"].view(np.int32)
    encoded = {
        "close": np.diff(close, axis=-1, prepend=np.int32(0)),
        "vwap": data["vwap"].view(np.int32) - close,
        "volume": data["volume"],
    }
    with zipfile.ZipFile(output, "x") as envelope:
        for name, values in data.items():
            codec = zipfile.ZIP_DEFLATED
            if name in encoded:
                values = encoded[name].view(np.uint8).reshape(-1, 4).T.copy()
                codec = zipfile.ZIP_LZMA
            member_info = zipfile.ZipInfo(name + ".npy")
            member_info.compress_type = codec
            with envelope.open(member_info, "w") as member:
                np.lib.format.write_array(member, values, allow_pickle=False)


def prepare_payload(pack_path: Path, output: Path, ranges_output: Path) -> None:
    import pyarrow.compute as pc
    import pyarrow.parquet as pq

    from bayn_research.playground.dev_pack import load_daily, open_pack

    pack = open_pack(pack_path, pack_path.name)
    if pack.manifest["kind"] != "archive":
        raise ValueError("ALPHA-25 requires the registered SIP archive")
    data = load_daily(pack)
    dates = data["equity_dates"]
    check_calendar(dates)
    symbols = np.asarray(pack.manifest["coverage"]["intraday_5m_rth"]["symbols"])
    # DAQ timestamps are UTC bar starts. Session clocks follow Eastern DST and explicit half days.
    eastern = ZoneInfo("America/New_York")
    start = np.array(
        [int(datetime.combine(date.fromisoformat(day), time(9, 30), eastern).timestamp()) for day in dates]
    )
    shape = (len(dates), len(symbols), SLOTS)
    close = np.full(shape, np.nan, dtype=np.float32)
    vwap = close.copy()
    volume = np.full(shape, -1, dtype=np.int32)
    opens = np.full(shape[:2], np.nan, dtype=np.float32)
    highs = np.full(shape[:2], -np.inf, dtype=np.float64)
    lows = np.full(shape[:2], np.inf, dtype=np.float64)
    with pq.ParquetFile(pack.path / "intraday.parquet") as tape:
        for batch in tape.iter_batches(
            columns=["symbol", "timestamp", "open", "high", "low", "close", "volume", "vwap"], batch_size=262_144
        ):
            stamps = pc.strptime(batch.column("timestamp"), format="%Y-%m-%dT%H:%M:%SZ", unit="s")
            epoch = stamps.to_numpy().astype("int64")
            session = np.searchsorted(start, epoch, side="right") - 1
            names = batch.column("symbol").to_numpy(zero_copy_only=False)
            asset = np.searchsorted(symbols, names)
            offset = epoch - start[session]
            slot = offset // 300
            values = batch.column("volume").to_numpy()
            if (
                np.any(session < 0)
                or np.any(asset >= len(symbols))
                or np.any(symbols[asset] != names)
                or np.any((slot < 0) | (slot >= SLOTS) | (offset % 300 != 0))
                or np.any((values < 0) | (values > np.iinfo(np.int32).max))
                or np.any(volume[session, asset, slot] != -1)
            ):
                raise ValueError("unexpected price row in the verified SIP pack")
            close[session, asset, slot] = batch.column("close").to_numpy()
            vwap[session, asset, slot] = batch.column("vwap").to_numpy()
            volume[session, asset, slot] = values
            np.maximum.at(highs, (session, asset), batch.column("high").to_numpy())
            np.minimum.at(lows, (session, asset), batch.column("low").to_numpy())
            first = slot == 0
            opens[session[first], asset[first]] = batch.column("open").to_numpy()[first]
    hedge = np.flatnonzero(symbols == HEDGE).item()
    slots = np.where(volume[:, hedge] >= 0, np.arange(SLOTS) + 1, 0).max(axis=1)
    if not np.isin(slots, (42, 78)).all() or np.any(
        (volume >= 0) & (np.arange(SLOTS)[None, None, :] >= slots[:, None, None])
    ):
        raise ValueError("SIP bars do not fit the registered regular and early-close session clocks")
    write_payload(
        output,
        {
            "dates": dates,
            "symbols": symbols,
            "close": close,
            "volume": volume,
            "vwap": vwap,
            "open": opens,
            "slots": slots,
            "daily_symbols": data["equity_symbols"],
            "daily_stock_mask": data["stock_mask"],
            "daily_bars": data["equity_bars"],
        },
    )
    load_payload(output)
    picks = np.searchsorted(symbols, (*STOCKS, HEDGE))
    with ranges_output.open("xb") as handle:
        np.savez_compressed(
            handle,
            dates=dates,
            symbols=symbols[picks],
            high=np.where(np.isfinite(highs[:, picks]), highs[:, picks], np.nan),
            low=np.where(np.isfinite(lows[:, picks]), lows[:, picks], np.nan),
        )


def load_ranges(path: Path, dates: np.ndarray) -> tuple[np.ndarray, np.ndarray]:
    with np.load(path, allow_pickle=False) as source:
        if (
            set(source.files) != {"dates", "symbols", "high", "low"}
            or not np.array_equal(source["dates"], dates)
            or list(source["symbols"]) != [*STOCKS, HEDGE]
        ):
            raise ValueError("SIP high/low ranges do not match the equity payload")
        high, low = source["high"], source["low"]
    if (
        high.shape != (len(dates), len(STOCKS) + 1)
        or low.shape != high.shape
        or high.dtype != np.float64
        or low.dtype != np.float64
        or np.isinf(high).any()
        or np.isinf(low).any()
        or np.any(np.isnan(high) != np.isnan(low))
        or np.any((high < low) | (low <= 0))
    ):
        raise ValueError("invalid SIP high/low ranges")
    return high, low
