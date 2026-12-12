"""Stage the exact dev-only SIP tape and its equity-only evaluator projection."""

from __future__ import annotations

import argparse
import gzip
import hashlib
import json
import zlib
from dataclasses import dataclass, fields
from datetime import datetime
from pathlib import Path
from tempfile import TemporaryDirectory
from zoneinfo import ZoneInfo

import numpy as np

from bayn_research.experiments.alpha32_protocol import ETFS, FIRST, LAST, SLOTS, STOCKS, check_dev_dates

MANIFEST_SHA = "c18d9c4d537ae17a6322dc8a2d5a9338b8851706d58c5ea62f02a31b37ea0eb0"
MEMBER_BYTES = 174_597_176  # Only the admitted gzip member; never decode the trailer.
FIRST_LISTING = {"SNOW": "2020-09-16", "VRT": "2020-02-10"}
NAMES = ("symbol", "timestamp", "open", "high", "low", "close", "volume", "trades", "vwap")
OPEN, TEN, NINE55, PENULTIMATE, LATE_OPEN, FINAL, LAST_PRINT = range(7)


@dataclass(frozen=True)
class Tape:
    dates: np.ndarray
    slots: np.ndarray
    moves: np.ndarray
    dollars: np.ndarray
    vwap_delta: np.ndarray
    opening: np.ndarray
    marks: np.ndarray
    last_slot: np.ndarray
    gk: np.ndarray
    dv: np.ndarray


def digest(path: Path) -> str:
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def encode_moves(value: np.ndarray) -> np.ndarray:
    # Preserve signs of tiny nonzero moves; spacing is logarithmic to retain large shocks.
    safe = np.where(np.isfinite(value), value, 0)
    magnitude = np.where(safe == 0, 0, np.maximum(1, np.rint(8 * np.log2(1 + 100_000 * np.abs(safe)))))
    if magnitude.max() > 127:
        raise ValueError("SIP relative price change exceeds the registered transport range")
    return (np.sign(safe) * magnitude).astype(np.int8)


def decode_moves(encoded: np.ndarray) -> np.ndarray:
    return np.sign(encoded) * np.expm1(np.abs(encoded.astype(np.float64)) * (np.log(2) / 8)) / 100_000


def encode_dollars(value: np.ndarray) -> np.ndarray:
    code = np.where(value > 0, np.rint(6 * np.log2(np.maximum(1, value))) + 1, 0)
    if code.max() > 255:
        raise ValueError("SIP dollar volume exceeds the registered transport range")
    return code.astype(np.uint8)


def decode_dollars(encoded: np.ndarray) -> np.ndarray:
    return np.where(encoded > 0, np.exp2((encoded.astype(np.float64) - 1) / 6), 0)


def verify_tape(tape: Tape, *, full: bool = True) -> None:
    check_dev_dates(tape.dates, full=full)
    n = len(tape.dates)
    cube = (n, len(STOCKS), SLOTS)
    panel = cube[:2]
    specs = {
        "slots": ((n,), np.int64),
        "moves": (cube, np.int8),
        "dollars": (cube, np.uint8),
        "vwap_delta": ((*panel, 7), np.int8),
        "opening": (panel, np.float64),
        "marks": ((*panel, 7), np.float64),
        "last_slot": (panel, np.int64),
        "gk": (panel, np.float64),
        "dv": (panel, np.float64),
    }
    for name, (shape, dtype) in specs.items():
        value = getattr(tape, name)
        if value.shape != shape or value.dtype != dtype:
            raise ValueError(f"invalid ALPHA-32 transport field: {name}")
    observed = tape.dollars > 0
    last = np.where(observed, np.arange(SLOTS), -1).max(axis=-1)
    if (
        not np.isin(tape.slots, (42, 78)).all()
        or not np.array_equal(last, tape.last_slot)
        or (last >= tape.slots[:, None]).any()
        or not np.isfinite(tape.dv).all()
        or (tape.dv < 0).any()
        or not np.array_equal(tape.dv > 0, last >= 0)
        or not np.array_equal(np.isfinite(tape.gk), last >= 0)
        or (tape.gk < 0).any()
        or np.isinf(tape.opening).any()
        or np.isinf(tape.marks).any()
        or (tape.marks <= 0).any()
        or not np.array_equal(np.isfinite(tape.marks[..., LAST_PRINT]), last >= 0)
        or (tape.moves == -128).any()
        or (tape.vwap_delta == -128).any()
    ):
        raise ValueError("invalid ALPHA-32 bar coverage or prices")


def load_tape(path: Path) -> Tape:
    with np.load(path, allow_pickle=False) as archive:
        dates, symbols = archive["dates"], archive["symbols"]
        check_dev_dates(dates, full=True)
        if symbols.dtype.kind != "U" or tuple(symbols) != STOCKS:
            raise ValueError("ALPHA-32 transport must use the exact 46-stock roster")
        if set(archive.files) != {"symbols", *(f.name for f in fields(Tape))}:
            raise ValueError("unexpected ALPHA-32 transport members")
        tape = Tape(**{f.name: archive[f.name] for f in fields(Tape)})
    verify_tape(tape)
    return tape


def _calendar(payload: list[dict]) -> tuple[np.ndarray, np.ndarray, np.ndarray]:
    dates = np.asarray([row["date"] for row in payload])
    check_dev_dates(dates, full=True)
    if any(row["open"] != "09:30" or row["close"] not in ("13:00", "16:00") for row in payload):
        raise ValueError("invalid official SIP session clock")
    eastern = ZoneInfo("America/New_York")
    starts = np.asarray(
        [int(datetime.fromisoformat(f"{d}T09:30:00").replace(tzinfo=eastern).timestamp()) for d in dates]
    )
    slots = np.asarray([42 if row["close"] == "13:00" else SLOTS for row in payload], dtype=np.int64)
    return dates, starts, slots


def _extract_gzip(source: Path, out: Path) -> None:
    member = zlib.decompressobj(16 + zlib.MAX_WBITS)
    with source.open("rb") as raw, out.open("xb") as target:
        remaining = MEMBER_BYTES
        while remaining:
            chunk = raw.read(min(remaining, 1 << 20))
            if not chunk or member.eof:
                raise ValueError("SIP gzip member has the wrong extent")
            remaining -= len(chunk)
            target.write(member.decompress(chunk))
        if not member.eof or member.unused_data:
            raise ValueError("SIP gzip trailer does not match the pinned member boundary")


def components(bars: np.ndarray, slots: np.ndarray) -> tuple[np.ndarray, np.ndarray, np.ndarray, dict]:
    """Split the exact cube into precise money/price clocks and feature inputs."""
    o, h, low, c, v, vwap = np.moveaxis(bars, -1, 0)
    quoted = np.isfinite(c)
    first = quoted.argmax(axis=-1)
    last = np.where(quoted, np.arange(SLOTS), -1).max(axis=-1)

    def take(x, i):
        return np.take_along_axis(x, np.broadcast_to(i, x.shape[:2])[..., None], axis=-1)[..., 0]

    reference = np.concatenate((o[..., :1], np.where(quoted[..., :-1], c[..., :-1], o[..., 1:])), axis=-1)
    moves = np.log(c / reference)
    dollars = np.where(quoted, vwap * v, 0)
    tail_index = slots[:, None, None] - 7 + np.arange(7)
    tail = np.take_along_axis(np.log(vwap / c), np.broadcast_to(tail_index, (*c.shape[:2], 7)), axis=-1)
    final, penultimate = slots[:, None] - 1, slots[:, None] - 2
    last_print = np.where(last >= 0, take(c, np.maximum(0, last)), np.nan)
    marks = np.stack(
        (o[..., 0], o[..., 6], c[..., 5], take(c, penultimate), take(o, final), take(c, final), last_print), axis=-1
    )
    session_open = take(o, first)
    high = np.where(quoted, h, -np.inf).max(axis=-1)
    bottom = np.where(quoted, low, np.inf).min(axis=-1)
    high = np.where(last >= 0, high, np.nan)
    bottom = np.where(last >= 0, bottom, np.nan)
    gk = np.maximum(0.5 * np.log(high / bottom) ** 2 - (2 * np.log(2) - 1) * np.log(last_print / session_open) ** 2, 0)
    dv, shares = dollars.sum(axis=-1), np.nansum(v, axis=-1)
    day_vwap = np.divide(dv, shares, out=np.full_like(dv, np.nan), where=shares > 0)
    daily = np.stack((o[..., 0], high, bottom, last_print, shares, day_vwap), axis=-1)
    daily[~np.isfinite(o[..., 0])] = np.nan
    return (
        moves,
        dollars,
        tail,
        {
            "opening": np.log(c[..., 5] / o[..., 0]),
            "marks": marks,
            "last_slot": last,
            "gk": gk,
            "dv": dv,
            "daily": daily,
        },
    )


def sip_epoch_seconds(timestamps) -> np.ndarray:
    """Require whole-second ISO instants with an explicit offset on every research host."""
    import pyarrow as pa
    import pyarrow.compute as pc

    pattern = r"^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(Z|[+-]([01]\d|2[0-3]):?[0-5]\d)$"
    if timestamps.null_count or pc.all(pc.match_substring_regex(timestamps, pattern)).as_py() is False:
        raise ValueError("invalid SIP timestamp")
    return timestamps.cast(pa.timestamp("s", tz="UTC")).cast(pa.int64()).to_numpy()


def _read_sip(
    raw: Path, parquet: Path, dates: np.ndarray, starts: np.ndarray, slots: np.ndarray, by_symbol: dict[str, int]
) -> tuple[np.ndarray, dict[str, int]]:
    import pyarrow as pa
    import pyarrow.csv as csv
    import pyarrow.parquet as pq

    with raw.open("rb") as source:
        if source.readline().rstrip(b"\r\n") != b"symbol\tt\to\th\tl\tc\tv\tn\tvw":
            raise ValueError("SIP header changed")
    types = (pa.string(), pa.string(), *([pa.float64()] * 4), pa.int64(), pa.int64(), pa.float64())
    reader = csv.open_csv(
        raw,
        read_options=csv.ReadOptions(column_names=NAMES, skip_rows=1, block_size=8 << 20),
        parse_options=csv.ParseOptions(delimiter="\t"),
        convert_options=csv.ConvertOptions(column_types=dict(zip(NAMES, types, strict=True))),
    )
    roster = np.asarray(sorted(by_symbol))
    counts = np.zeros(len(roster), dtype=np.int64)
    earliest_day = np.searchsorted(dates, [FIRST_LISTING.get(s, FIRST) for s in roster])
    excluded_rows = {s: 0 for s in FIRST_LISTING}
    asset_index = np.array([STOCKS.index(s) if s in STOCKS else -1 for s in roster])
    bars = np.full((len(slots), len(STOCKS), SLOTS, 6), np.nan)
    with reader, pq.ParquetWriter(parquet, reader.schema, compression="zstd") as writer:
        for batch in reader:
            names = batch.column("symbol").to_numpy(zero_copy_only=False)
            names_at = np.searchsorted(roster, names)
            if (names_at >= len(roster)).any() or (roster[names_at] != names).any():
                raise ValueError("SIP name outside the manifest")
            np.add.at(counts, names_at, 1)
            epoch = sip_epoch_seconds(batch.column("timestamp"))
            # Pre-market timestamps still belong to the current official Eastern session.
            day = np.searchsorted(starts - 6 * 3600, epoch, side="right") - 1
            offsets = epoch - starts[day]
            if (day < 0).any() or (offsets % 300 != 0).any() or (offsets >= 12 * 3600).any():
                raise ValueError("SIP timestamp outside the admitted development calendar")
            slot, asset = offsets // 300, asset_index[names_at]
            rth = (slot >= 0) & (slot < slots[day]) & (asset >= 0)
            before_listing = rth & (day < earliest_day[names_at])
            for symbol in FIRST_LISTING:
                excluded_rows[symbol] += int(np.count_nonzero(before_listing & (names == symbol)))
            rth &= ~before_listing
            k = (day[rth], asset[rth], slot[rth])
            block = batch.filter(pa.array(rth))
            values = np.column_stack([block.column(name).to_numpy() for name in (*NAMES[2:7], "vwap")])
            if (
                not np.isfinite(values).all()
                or (values <= 0).any()
                or (values[:, 1] < values[:, [0, 3]].max(axis=1)).any()
                or (values[:, 2] > values[:, [0, 3]].min(axis=1)).any()
                or np.isfinite(bars[k][..., 0]).any()
                or len(np.unique(np.ravel_multi_index(k, bars.shape[:3]))) != len(values)
            ):
                raise ValueError("invalid or duplicate equity RTH row")
            bars[k] = values
            if len(block):
                writer.write_batch(block)
    if not np.array_equal(counts, [by_symbol[name] for name in roster]):
        raise ValueError("SIP physical row counts do not match the manifest")
    return bars, excluded_rows


def prepare(work: Path) -> dict:
    from bayn_research.experiments.ledger import canonical_json_dumps

    manifest_path = work / "sip-manifest.json"
    if digest(manifest_path) != MANIFEST_SHA:
        raise ValueError("unregistered SIP development manifest")
    manifest = json.loads(manifest_path.read_bytes())
    roster = set(manifest["symbols"])
    counts = manifest["symbolRowCounts"]
    if (
        manifest["schemaVersion"] != "bayn.sip-8yr-unseen-manifest.v2"
        or manifest["dateRange"] != {"start": FIRST, "end": LAST}
        or roster != set(STOCKS) | ETFS
        or set(counts) != roster
        or sum(counts.values()) != manifest["totalRows"]
    ):
        raise ValueError("SIP manifest does not describe the 46-equity dev roster")
    for name, kind in (("sip-calendar.json", "calendar"), ("sip.tsv.gz", "bars_5m")):
        path = work / name
        expected = manifest["files"][kind]
        if path.stat().st_size != expected["bytes"] or digest(path) != expected["sha256"]:
            raise ValueError(f"pinned SIP {kind} identity mismatch")
    dates, starts, slots = _calendar(json.loads((work / "sip-calendar.json").read_bytes()))
    reference = work / "benchmarks.json.gz"
    with gzip.open(reference, "rt") as handle:
        baseline = json.load(handle)
    if baseline["schemaVersion"] != "bayn.alpha24.benchmarks.v1" or baseline["dates"] != dates.tolist():
        raise ValueError("expected the exact dated B0/Macro V3 development sidecar")
    five = next(costs for costs in baseline["costs"] if costs["bps"] == 5)
    returns = np.column_stack((five["b0"], np.asarray(five["macro"])[:, 0]))
    if returns.shape != (len(dates), 2) or not np.isfinite(returns).all() or (returns <= -1).any():
        raise ValueError("invalid B0/Macro V3 development returns")

    with TemporaryDirectory(dir=work) as temp:
        scratch = Path(temp)
        raw = scratch / "rth-source.tsv"
        pack = scratch / "object"
        pack.mkdir()
        _extract_gzip(work / "sip.tsv.gz", raw)
        bars, excluded = _read_sip(raw, pack / "intraday.parquet", dates, starts, slots, counts)
        moves, dollars, tail, exact = components(bars, slots)
        daily = exact.pop("daily")
        # The archives validate the legacy nonempty companion shape. This inert sentinel contains no observations.
        np.savez_compressed(
            pack / "daily.npz",
            equity_dates=dates,
            equity_symbols=STOCKS,
            equity_bars=daily,
            stock_mask=np.ones(len(STOCKS), dtype=bool),
            crypto_dates=dates[:1],
            crypto_symbols=["NO.CRYPTO"],
            crypto_bars=np.full((1, 1, 6), np.nan),
            baseline=returns,
            max_date=np.asarray(LAST),
        )
        stock_rows = np.count_nonzero(dollars, axis=(0, 2))
        projection = {
            "schema": "bayn.playground.dev-pack.v1",
            "kind": "archive",
            "max_date": LAST,
            "sources": {
                "sip_manifest_sha256": MANIFEST_SHA,
                "benchmarks_sha256": digest(reference),
            },
            "coverage": {
                "stocks_daily": len(STOCKS),
                "etfs_daily": 0,
                "crypto_daily": 0,
                "intraday_5m_rth": {"rows": int(stock_rows.sum()), "symbols": list(STOCKS), "sourceRosterSize": 62},
                "baselines_5bp": ["B0", "Macro V3"],
            },
            "files": {name: digest(pack / name) for name in ("intraday.parquet", "daily.npz")},
        }
        (pack / "manifest.json").write_text(canonical_json_dumps(projection), encoding="ascii")
        pack_id = digest(pack / "manifest.json")
        pack.rename(work / pack_id)
        with (work / "equity.npz").open("xb") as stream:
            np.savez_compressed(
                stream,
                dates=dates,
                symbols=STOCKS,
                slots=slots,
                moves=encode_moves(moves),
                dollars=encode_dollars(dollars),
                vwap_delta=encode_moves(tail),
                **exact,
            )
        with (work / "exact-features.npz").open("xb") as stream:
            # Galactic-only benchmark input. Exact fills are already in equity.npz.
            np.savez(stream, moves=moves, dollars=dollars, tail=tail)
    tape = load_tape(work / "equity.npz")
    return {
        "pack": pack_id,
        "payload_sha256": digest(work / "equity.npz"),
        "coverage": projection["coverage"],
        "sessions": len(dates),
        "max_date": LAST,
        "rows_by_stock": dict(zip(STOCKS, stock_rows.tolist(), strict=True)),
        "early_closes": int(np.count_nonzero(tape.slots == 42)),
        "wrong_security_or_pre_merger_rows_excluded": excluded,
    }


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("work", type=Path)
    args = parser.parse_args()
    print(json.dumps(prepare(args.work), indent=2))
