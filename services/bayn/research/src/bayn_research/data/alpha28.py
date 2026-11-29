"""Build and verify ALPHA-28's equities-only Colab tensor from the development archive."""

from __future__ import annotations

import argparse
import gzip
import hashlib
import json
from dataclasses import dataclass
from pathlib import Path
from typing import BinaryIO

import numpy as np

from bayn_research.data.dev_cube import CANONICAL_DEV_CUTOFF

FIRST, SESSIONS = "2016-01-04", 2012
MAX_TENSOR_BYTES = 32 * 1024 * 1024
STOCK_ROSTER_SHA = "3409f8ed59783456ee48a00b2c3cbecbb0f5c76dc286560419080413a0de147c"
SIP_MANIFEST_SHA = "c18d9c4d537ae17a6322dc8a2d5a9338b8851706d58c5ea62f02a31b37ea0eb0"
# Snowflake's date of first trading. The tape reused SNOW for unrelated pre-IPO bars.
SNOW_FIRST_TRADE = "2020-09-16"
SIP_SECTORS = {
    "XLC": ("SPOT",),
    "XLF": ("COIN", "HOOD", "SOFI"),
    "XLI": ("GEV", "UBER", "VRT"),
    "XLK": (
        "ALAB",
        "APP",
        "ARM",
        "ASML",
        "COHR",
        "CRDO",
        "CRWD",
        "LITE",
        "MRVL",
        "MSTR",
        "NET",
        "PANW",
        "PLTR",
        "SHOP",
        "SMCI",
        "SNDK",
        "SNOW",
        "TSM",
        "WDC",
    ),
    "XLU": ("CEG", "VST"),
}
# The EUR/Canadian/Asian issuers here have US-listed equity trading lines in the pinned tape.
SIP_STOCKS = tuple(
    sorted(
        (
            "AAPL",
            "AMD",
            "AMZN",
            "AVGO",
            "COHR",
            "GOOGL",
            "INTC",
            "LITE",
            "META",
            "MRVL",
            "MSFT",
            "MU",
            "NFLX",
            "NVDA",
            "SNDK",
            "TSLA",
            "WDC",
            "PLTR",
            "MSTR",
            "COIN",
            "SMCI",
            "ARM",
            "ANET",
            "PANW",
            "CRWD",
            "NET",
            "APP",
            "HOOD",
            "SOFI",
            "VRT",
            "VST",
            "CEG",
            "GEV",
            "ALAB",
            "CRDO",
            "KLAC",
            "LRCX",
            "AMAT",
            "ASML",
            "TSM",
            "ORCL",
            "NOW",
            "SNOW",
            "UBER",
            "SHOP",
            "SPOT",
        )
    )
)
NPZ_KEYS = ("dates", "symbols", "sectors", "stocks", "bars", "baseline", "carry", "accounting", "sip")


@dataclass(frozen=True)
class Panel:
    dates: np.ndarray
    symbols: np.ndarray
    sectors: np.ndarray
    stocks: np.ndarray
    bars: np.ndarray
    baseline: np.ndarray
    carry: np.ndarray
    accounting: np.ndarray
    sip: np.ndarray

    @property
    def sip_indices(self) -> np.ndarray:
        return np.searchsorted(self.symbols, SIP_STOCKS)


def _canonical_sha(value: object) -> str:
    return hashlib.sha256(json.dumps(value, sort_keys=True, separators=(",", ":")).encode()).hexdigest()


def file_sha(path: Path) -> str:
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def validate_calendar(dates: np.ndarray) -> None:
    if (
        dates.dtype.kind != "U"
        or dates.shape != (SESSIONS,)
        or dates[0] != FIRST
        or dates[-1] != CANONICAL_DEV_CUTOFF
        or (dates[1:] <= dates[:-1]).any()
        or not np.array_equal(dates, dates.astype("datetime64[D]").astype(str))
    ):
        raise ValueError("ALPHA-28 requires the full, ordered development calendar")


def load_panel(source: Path | BinaryIO) -> Panel:
    if isinstance(source, Path) and source.stat().st_size > MAX_TENSOR_BYTES:
        raise ValueError("ALPHA-28 input exceeds the Colab size bound")
    with np.load(source, allow_pickle=False) as archive:
        if len(archive.files) != len(NPZ_KEYS) or set(archive.files) != set(NPZ_KEYS):
            raise ValueError("unexpected ALPHA-28 tensor members")
        validate_calendar(archive["dates"])
        panel = Panel(*(archive[key] for key in NPZ_KEYS))
    symbols, sectors, stocks = panel.symbols, panel.sectors, panel.stocks
    if (
        symbols.ndim != 1
        or sectors.shape != symbols.shape
        or stocks.shape != symbols.shape
        or stocks.dtype != np.bool_
        or symbols.dtype.kind != "U"
        or sectors.dtype.kind != "U"
        or not np.array_equal(symbols, np.unique(symbols))
        or stocks.sum() != 138
        or _canonical_sha(dict(zip(symbols[stocks].tolist(), sectors[stocks].tolist(), strict=True)))
        != STOCK_ROSTER_SHA
        or set(symbols) != set(symbols[stocks]) | set(SIP_STOCKS)
        or set(sectors) - set(sectors[stocks])
    ):
        raise ValueError("ALPHA-28 only admits the pinned US-listed equity rosters")
    extra_sectors = {s: sector for sector, names in SIP_SECTORS.items() for s in names}
    if dict(zip(symbols[~stocks], sectors[~stocks], strict=True)) != extra_sectors:
        raise ValueError("incorrect SIP-only sector membership")
    for values, shape in (
        (panel.bars, (SESSIONS, len(symbols), 6)),
        (panel.baseline, (SESSIONS, 2)),
        (panel.carry, (SESSIONS,)),
        (panel.accounting, (SESSIONS, 138, 7)),
        (panel.sip, (SESSIONS, len(SIP_STOCKS), 4)),
    ):
        if values.shape != shape or values.dtype != np.float64 or np.isinf(values).any():
            raise ValueError("invalid ALPHA-28 input arrays")
    if any(not np.isfinite(x).all() or (x <= -1).any() for x in (panel.baseline, panel.carry)):
        raise ValueError("incomplete B0, Macro V3 or SHY series")
    old_snow = panel.dates < SNOW_FIRST_TRADE
    if (
        np.isfinite(panel.bars[old_snow, np.searchsorted(symbols, "SNOW")]).any()
        or np.isfinite(panel.sip[old_snow, SIP_STOCKS.index("SNOW")]).any()
    ):
        raise ValueError("incorrect security identity: SNOW prices or features predate Snowflake trading")
    quoted = np.isfinite(panel.bars[..., 0])
    if not np.array_equal(np.isfinite(panel.bars), np.broadcast_to(quoted[..., None], panel.bars.shape)):
        raise ValueError("partial ALPHA-28 execution marks")
    rows = panel.bars[quoted]
    if (
        (rows[:, (0, 1, 2, 3, 5)] <= 0).any()
        or (rows[:, 4] < 0).any()
        or (rows[:, 1] < np.maximum(rows[:, 0], rows[:, 3]) - 1e-9).any()
        or (rows[:, 2] > np.minimum(rows[:, 0], rows[:, 3]) + 1e-9).any()
    ):
        raise ValueError("malformed ALPHA-28 execution marks")
    return panel


def admit_sip_identities(dates: np.ndarray, cube: np.ndarray) -> int:
    """Exclude the vendor's reused ticker, not a position based on a future gap."""
    old_snow = dates < np.datetime64(SNOW_FIRST_TRADE)
    snow = SIP_STOCKS.index("SNOW")
    excluded = int(np.isfinite(cube[old_snow, snow, :, 0]).sum())
    cube[old_snow, snow] = np.nan
    return excluded


def _intraday(path: Path, calendar: list, expected_rows: int) -> tuple[np.ndarray, np.ndarray, np.ndarray, int]:
    import pyarrow as pa
    import pyarrow.compute as pc
    import pyarrow.csv as csv

    from bayn_research.kernels.microstructure_ops import (
        extract_rth_open_close_returns,
        path_signature_levy_area,
        rough_volatility_scaling,
    )

    names = ["symbol", "timestamp", "open", "high", "low", "close", "volume", "trades", "vwap"]
    types = [pa.string(), pa.string(), *([pa.float64()] * 4), pa.int64(), pa.int64(), pa.float64()]
    reader = csv.open_csv(
        path,
        read_options=csv.ReadOptions(column_names=names),
        parse_options=csv.ParseOptions(delimiter="\t"),
        convert_options=csv.ConvertOptions(column_types=dict(zip(names, types, strict=True))),
    )
    opens = np.asarray([row[1] for row in calendar]) // 1000
    slots = np.asarray([row[2] for row in calendar])
    day_midnight = np.asarray([row[0] for row in calendar], dtype="datetime64[s]").astype(np.int64)
    if not np.isin(opens - day_midnight, [48600, 52200]).all():
        raise ValueError("unexpected exchange opening time")
    if not np.isin(slots, [42, 78]).all():
        raise ValueError("unexpected 5-minute session length")
    dates = np.asarray([row[0] for row in calendar], dtype="datetime64[D]")
    shape = (len(dates), len(SIP_STOCKS), 78)
    cube = np.full((*shape, 6), np.nan)
    count = 0
    with reader:
        for batch in reader:
            count += batch.num_rows
            idx = pc.index_in(batch["symbol"], value_set=pa.array(SIP_STOCKS))
            batch = batch.filter(pc.is_valid(idx))
            idx = pc.drop_null(idx).to_numpy()
            stamps = pc.strptime(
                pc.utf8_slice_codeunits(batch["timestamp"], 0, 19), "%Y-%m-%dT%H:%M:%S", "s"
            ).to_numpy()
            days = stamps.astype("datetime64[D]")
            session = np.searchsorted(dates, days)
            if (session >= len(dates)).any() or (dates[session] != days).any():
                raise ValueError("5-minute bar outside the development calendar")
            delta = stamps.astype(np.int64) - opens[session]
            slot = delta // 300
            if (delta % 300 != 0).any() or (slot < 0).any() or (slot >= slots[session]).any():
                raise ValueError("off-grid RTH slot")
            index = np.ravel_multi_index((session, idx, slot), shape)
            if len(index) != len(np.unique(index)) or np.isfinite(cube[session, idx, slot, 0]).any():
                raise ValueError("duplicate RTH bar")
            bars = np.column_stack([batch[name].to_numpy() for name in (*names[2:7], "vwap")])
            if (
                not np.isfinite(bars).all()
                or (bars[:, (0, 1, 2, 3, 5)] <= 0).any()
                or (bars[:, 4] < 0).any()
                or (bars[:, 1] < np.maximum(bars[:, 0], bars[:, 3]) - 1e-9).any()
                or (bars[:, 2] > np.minimum(bars[:, 0], bars[:, 3]) + 1e-9).any()
            ):
                raise ValueError("invalid RTH SIP marks")
            cube[session, idx, slot] = bars
    if count != expected_rows:
        raise ValueError(f"RTH export row count mismatch: {count} != {expected_rows}")
    excluded = admit_sip_identities(dates, cube)
    counts = np.isfinite(cube[..., 0]).sum(axis=(0, 2))
    if {s for s, n in zip(SIP_STOCKS, counts, strict=True) if not n} != {"ALAB", "GEV", "SNDK"}:
        raise ValueError("SIP equity coverage changed")
    opens_5m, _, _, closes, volume, vwap = np.moveaxis(cube, -1, 0)
    strict = extract_rth_open_close_returns(*np.moveaxis(cube, -1, 0), session_slots=slots)
    marks = extract_rth_open_close_returns(
        *np.moveaxis(cube, -1, 0), session_slots=slots, fallback_to_first_last_valid=True
    )
    # True slot-0 open only. Last observed RTH print marks the close even on a sparsely quoted day.
    day_vwap = np.where(marks.rth_volume > 0, marks.rth_vwap, vwap[..., 0])
    execution = np.stack(
        (opens_5m[..., 0], marks.rth_high, marks.rth_low, marks.rth_close, marks.rth_volume, day_vwap), axis=-1
    )
    execution[~np.isfinite(opens_5m[..., 0])] = np.nan
    levy = path_signature_levy_area(closes, volume, vwap, session_slots=slots).levy_area_vwap_imbal
    rough = rough_volatility_scaling(closes, session_slots=slots)
    return execution, np.stack((levy, rough.rv_mid, rough.rv_daily, strict.close_returns), axis=-1), counts, excluded


def prepare(work: Path, output: Path) -> dict:
    from bayn_research.data.xbrl_payout import FEATURES, Fact, align_facts, sector_roster

    sector_path = work / "daily-manifest.json"
    sip_path = work / "MANIFEST.json"
    market_path, fact_path = work / "market.json.gz", work / "companyfacts.json.gz"
    if file_sha(sip_path) != SIP_MANIFEST_SHA:
        raise ValueError("unregistered SIP manifest")
    raw = json.loads(sip_path.read_bytes())
    if set(SIP_STOCKS) != set(raw["symbols"]) - {
        "IWM",
        "QQQ",
        "SMH",
        "SPY",
        "XLF",
        "XLE",
        "XLK",
        "XLV",
        "XLI",
        "XLY",
        "XBI",
        "ARKK",
        "TLT",
        "IEF",
        "GLD",
        "USO",
    }:
        raise ValueError("pinned SIP equity roster mismatch")
    official = sector_roster(sector_path)
    with gzip.open(market_path, "rt") as stream:
        market = json.load(stream)
    if market["schemaVersion"] != "bayn.alpha28.market.v1" or tuple(market["stocks"]) != tuple(official):
        raise ValueError("unregistered daily equity export")
    dates = np.asarray([row[0] for row in market["calendar"]])
    validate_calendar(dates)
    with gzip.open(fact_path, "rt") as stream:
        fact_packet = json.load(stream)
    if (
        fact_packet["schema"] != "bayn.alpha28.companyfacts.v1"
        or fact_packet["cutoff"] != CANONICAL_DEV_CUTOFF
        or tuple(row["symbol"] for row in fact_packet["issuers"]) != tuple(official)
    ):
        raise ValueError("fundamental archive does not match the development roster/cutoff")
    entities = [
        [[Fact(**fact) for fact in entity["facts"]] for entity in row["entities"]] for row in fact_packet["issuers"]
    ]
    aligned = [align_facts(dates, issuer) for issuer in entities]
    # The registered SIP reader validates physical rows and the object digest before exporting RTH rows.
    rth_path = work / "rth.tsv"
    rth_sha = file_sha(rth_path)
    if rth_sha != market["rthSha256"]:
        raise ValueError("RTH data do not match the authenticated equity export")
    execution, sip, counts, excluded = _intraday(rth_path, market["calendar"], 7_829_805)
    stocks = np.asarray(tuple(official))
    symbols = np.union1d(stocks, SIP_STOCKS)
    sector_map = {s: sector for sector, names in SIP_SECTORS.items() for s in names}
    sector_map.update(official)
    bars = np.empty((len(dates), len(symbols), 6), dtype=np.float64)
    bars[:, np.searchsorted(symbols, SIP_STOCKS)] = execution
    bars[:, np.searchsorted(symbols, stocks)] = np.asarray(
        [[row if row is not None else [np.nan] * 6 for row in day] for day in market["bars"]]
    )
    accounting = np.stack(aligned, axis=1)
    with output.open("xb") as stream:
        np.savez_compressed(
            stream,
            dates=dates,
            symbols=symbols,
            sectors=np.asarray([sector_map[s] for s in symbols]),
            stocks=np.isin(symbols, stocks),
            bars=bars,
            baseline=np.asarray(market["baseline"]),
            carry=np.asarray(market["carry"]),
            accounting=accounting,
            sip=sip,
        )
    panel = load_panel(output)
    return {
        "sha256": file_sha(output),
        "bytes": output.stat().st_size,
        "market_sha256": file_sha(market_path),
        "companyfacts_sha256": file_sha(fact_path),
        "rth_sha256": rth_sha,
        "sip_source_sha256": raw["files"]["bars_5m"]["sha256"],
        "companyfacts_count": sum(len(facts) for issuer in entities for facts in issuer),
        "finite_factor_rows": dict(zip(FEATURES, np.isfinite(accounting).sum((0, 1)).tolist(), strict=True)),
        "rth_bars_by_symbol": dict(zip(SIP_STOCKS, counts.tolist(), strict=True)),
        "excluded_preipo_snow_bars": excluded,
        "rtx_unquoted": dates[~np.isfinite(panel.bars[:, np.searchsorted(symbols, "RTX"), 0])].tolist(),
        "max_date": str(dates[-1]),
        "sessions": len(dates),
    }


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("work", type=Path)
    parser.add_argument("output", type=Path)
    args = parser.parse_args()
    print(json.dumps(prepare(args.work, args.output), indent=2))
