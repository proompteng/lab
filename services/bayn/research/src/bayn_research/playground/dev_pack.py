"""Build and verify content-addressed packs without exporting the sealed interval."""

from __future__ import annotations

import gzip
import hashlib
import json
import os
import re
import subprocess
from dataclasses import dataclass
from io import BytesIO
from pathlib import Path
from tempfile import TemporaryDirectory

import numpy as np

from bayn_research.data.dev_cube import CANONICAL_DEV_CUTOFF, assert_not_holdout
from bayn_research.experiments.ledger import canonical_json_dumps
from bayn_research.research_paths import RESEARCH_ROOT as ROOT

SCHEMA = "bayn.playground.dev-pack.v1"
SHA256 = re.compile(r"[a-f0-9]{64}")
DAILY_KEYS = {
    "equity_dates",
    "equity_symbols",
    "equity_bars",
    "stock_mask",
    "crypto_dates",
    "crypto_symbols",
    "crypto_bars",
    "baseline",
    "max_date",
}


@dataclass(frozen=True)
class DevPack:
    path: Path
    sha256: str
    manifest: dict


def sha256_file(path: Path) -> str:
    with path.open("rb") as handle:
        return hashlib.file_digest(handle, "sha256").hexdigest()


def check_dates(dates: np.ndarray) -> str:
    if dates.ndim != 1 or dates.dtype.kind != "U" or not len(dates):
        raise ValueError("expected a nonempty vector of ISO session dates")
    for day in dates:
        if len(day) != 10:
            raise ValueError("expected YYYY-MM-DD session dates")
        assert_not_holdout(day, label="playground session")
    if (dates[1:] <= dates[:-1]).any():
        raise ValueError("session dates must be unique and strictly increasing")
    return str(dates[-1])


def validate_daily(data: dict[str, np.ndarray]) -> str:
    if set(data) != DAILY_KEYS:
        raise ValueError("unexpected daily pack members")
    latest = max(check_dates(data[name]) for name in ("equity_dates", "crypto_dates"))
    if data["max_date"].shape != () or data["max_date"].item() != latest:
        raise ValueError("daily pack max_date does not match its calendars")
    for name in ("equity", "crypto"):
        symbols, dates, bars = (data[f"{name}_{key}"] for key in ("symbols", "dates", "bars"))
        if (
            symbols.ndim != 1
            or symbols.dtype.kind != "U"
            or not len(symbols)
            or len(set(symbols)) != len(symbols)
            or not all(re.fullmatch(r"[A-Z0-9./-]{1,24}", s) for s in symbols)
            or bars.shape != (len(dates), len(symbols), 6)
            or bars.dtype != np.float64
            or np.isinf(bars).any()
        ):
            raise ValueError(f"invalid {name} roster or OHLCV+VWAP shape")
        quoted = np.isfinite(bars[..., 0])
        if not np.array_equal(np.isfinite(bars), np.broadcast_to(quoted[..., None], bars.shape)):
            raise ValueError(f"partial {name} bar")
        marks = bars[quoted]
        if (
            (marks[:, (0, 1, 2, 3, 5)] <= 0).any()
            or (marks[:, 4] < 0).any()
            or (marks[:, 1] < np.maximum(marks[:, 0], marks[:, 3])).any()
            or (marks[:, 2] > np.minimum(marks[:, 0], marks[:, 3])).any()
        ):
            raise ValueError(f"invalid {name} bar prices or volume")
    stock_mask, baseline = data["stock_mask"], data["baseline"]
    if stock_mask.dtype != np.bool_ or stock_mask.shape != data["equity_symbols"].shape:
        raise ValueError("stock mask does not match the equity roster")
    if baseline.shape != (len(data["equity_dates"]), 2) or not np.isfinite(baseline).all() or (baseline <= -1).any():
        raise ValueError("B0 and Macro V3 returns must match every equity session")
    return latest


def load_daily(pack: DevPack, *, payload: bytes | None = None) -> dict[str, np.ndarray]:
    if payload is not None and hashlib.sha256(payload).hexdigest() != pack.manifest["files"]["daily.npz"]:
        raise ValueError("daily payload does not match the verified pack")
    source = pack.path / "daily.npz" if payload is None else BytesIO(payload)
    with np.load(source, allow_pickle=False) as archive:
        if len(archive.files) != len(DAILY_KEYS) or set(archive.files) != DAILY_KEYS:
            raise ValueError("unexpected daily pack members")
        # Admit both calendars before reading price arrays.
        for name in ("equity_dates", "crypto_dates"):
            check_dates(archive[name])
        data = dict(archive)
    if validate_daily(data) != pack.manifest["max_date"]:
        raise ValueError("daily calendars do not match the manifest")
    return data


def _verify_calendars(path: Path, latest: str, *, has_intraday: bool) -> None:
    with np.load(path / "daily.npz", allow_pickle=False) as daily:
        if len(daily.files) != len(DAILY_KEYS) or set(daily.files) != DAILY_KEYS:
            raise ValueError("unexpected daily pack members")
        maximum = max(check_dates(daily[key]) for key in ("equity_dates", "crypto_dates"))
        if maximum != latest or daily["max_date"].item() != maximum:
            raise ValueError("pack max_date does not match its calendars")
    if has_intraday:
        import pyarrow.parquet as pq

        with pq.ParquetFile(path / "intraday.parquet") as tape:
            index = tape.schema.names.index("timestamp")
            if tape.metadata.num_row_groups == 0:
                raise ValueError("intraday pack has no rows")
            for group in range(tape.metadata.num_row_groups):
                stamps = tape.metadata.row_group(group).column(index).statistics
                if stamps is None or not stamps.has_min_max or stamps.null_count:
                    raise ValueError("missing intraday timestamp bounds")
                assert_not_holdout(stamps.max[:10], dev_cutoff=latest, label="intraday row-group max_date")


def _from_export(path: Path) -> dict[str, np.ndarray]:
    with gzip.open(path, "rt", encoding="utf-8") as stream:
        payload = json.load(stream)
    if payload["schemaVersion"] != "bayn.playground.inputs.v1":
        raise ValueError("expected the registered playground dev-only export")
    data = {}
    for name in ("equity", "crypto"):
        panel = payload[name]
        data[f"{name}_dates"] = np.asarray(panel["dates"])
        check_dates(data[f"{name}_dates"])
        data[f"{name}_symbols"] = np.asarray(panel["symbols"])
        data[f"{name}_bars"] = np.asarray(
            [[bar if bar is not None else [np.nan] * 6 for bar in session] for session in panel["bars"]],
            dtype=np.float64,
        )
    data["stock_mask"] = np.isin(data["equity_symbols"], payload["stocks"])
    data["baseline"] = np.asarray(payload["baseline"], dtype=np.float64)
    data["max_date"] = np.asarray(max(data["equity_dates"][-1], data["crypto_dates"][-1]))
    if (
        len(data["equity_dates"]) != 2012
        or len(data["crypto_dates"]) != 728
        or data["stock_mask"].sum() != 138
        or (~data["stock_mask"]).sum() != 30
        or len(data["crypto_symbols"]) != 10
        or data["max_date"].item() != CANONICAL_DEV_CUTOFF
    ):
        raise ValueError("registered daily coverage changed")
    return data


def _write_intraday(source: Path, target: Path, equity_dates: np.ndarray) -> dict:
    import pyarrow as pa
    import pyarrow.compute as pc
    import pyarrow.csv as csv
    import pyarrow.parquet as pq

    names = ["symbol", "timestamp", "open", "high", "low", "close", "volume", "trades", "vwap"]
    types = [pa.string(), pa.string(), *([pa.float64()] * 4), pa.int64(), pa.int64(), pa.float64()]
    reader = csv.open_csv(
        source,
        read_options=csv.ReadOptions(column_names=names),
        parse_options=csv.ParseOptions(delimiter="\t"),
        convert_options=csv.ConvertOptions(column_types=dict(zip(names, types, strict=True))),
    )
    schema = reader.schema
    admitted = pa.array(equity_dates.tolist())
    row_count = 0
    roster: set[str] = set()
    with reader, pq.ParquetWriter(target, schema, compression="zstd") as writer:
        for rows in reader:
            # The registered TS reader has already checked RTH slots, order, and duplicates.
            dates = pc.utf8_slice_codeunits(rows.column("timestamp"), 0, 10)
            if not pc.all(pc.is_in(dates, value_set=admitted)).as_py():
                raise ValueError("intraday bars contain a date outside the verified dev calendar")
            roster.update(pc.unique(rows.column("symbol")).to_pylist())
            writer.write_batch(rows)
            row_count += rows.num_rows
    if row_count != 7_829_805 or len(roster) != 59:
        raise ValueError(f"registered 5m RTH coverage changed: {row_count} rows, {len(roster)} observed symbols")
    return {"rows": row_count, "symbols": sorted(roster), "sourceRosterSize": 62}


def _synthetic_daily() -> dict[str, np.ndarray]:
    days = np.arange(np.datetime64("2022-12-30"), np.datetime64("2023-12-30"))
    dates = days[np.is_busday(days)].astype(str)
    rng = np.random.default_rng(712)
    closes = 100 * np.exp(rng.normal(0, 0.01, (len(dates), 4)).cumsum(axis=0))
    opens = closes * np.exp(rng.normal(0, 0.004, closes.shape))
    equity = np.stack(
        (
            opens,
            np.maximum(opens, closes) * 1.01,
            np.minimum(opens, closes) * 0.99,
            closes,
            np.full(closes.shape, 10_000.0),
            (opens + closes) / 2,
        ),
        axis=-1,
    )
    return {
        "equity_dates": dates,
        "equity_symbols": np.asarray(["AAA", "BBB", "CCC", "DDD"]),
        "equity_bars": equity,
        "stock_mask": np.full(4, True),
        "crypto_dates": dates,
        "crypto_symbols": np.asarray(["DEMO/USD"]),
        "crypto_bars": equity[:, :1],
        "baseline": rng.normal(0, 0.008, (len(dates), 2)),
        "max_date": np.asarray(dates[-1]),
    }


def open_pack(path: Path, expected_sha256: str) -> DevPack:
    if not SHA256.fullmatch(expected_sha256):
        raise ValueError("expected the dev-pack SHA-256")
    manifest_path = path / "manifest.json"
    if sha256_file(manifest_path) != expected_sha256:
        raise ValueError("pack manifest SHA-256 mismatch")
    manifest = json.loads(manifest_path.read_bytes())
    if manifest["schema"] != SCHEMA or manifest["kind"] not in {"synthetic", "archive"}:
        raise ValueError("unexpected dev-pack schema or kind")
    assert_not_holdout(manifest["max_date"], label="pack max_date")
    expected = {"daily.npz"} if manifest["kind"] == "synthetic" else {"daily.npz", "intraday.parquet"}
    if set(manifest["files"]) != expected:
        raise ValueError("unexpected dev-pack files")
    for name in expected:
        if sha256_file(path / name) != manifest["files"][name]:
            raise ValueError(f"pack SHA-256 mismatch: {name}")
    _verify_calendars(path, manifest["max_date"], has_intraday=manifest["kind"] == "archive")
    return DevPack(path, expected_sha256, manifest)


def cache_dir() -> Path:
    return Path(os.environ.get("BAYN_RESEARCH_CACHE_DIR") or Path.home() / ".cache" / "bayn-research")


def build_pack(cache: Path, *, synthetic: bool = False, shared: Path | None = None) -> DevPack:
    if synthetic:
        source_key = "synthetic-v1"
    else:
        # Bind the cache index to the exporter and its replay dependency trees, not a changing branch name.
        inputs = ["HEAD:services/bayn/src", "HEAD:services/bayn/tools"]
        trees = subprocess.check_output(["git", "rev-parse", *inputs], cwd=ROOT)
        script = (ROOT / "scripts" / "alpha14-inputs.ts").read_bytes()
        source_key = hashlib.sha256(SCHEMA.encode() + trees + script).hexdigest()
    for root in [shared, cache] if shared is not None else [cache]:
        index = root / "sources" / source_key
        if index.is_file():
            key = index.read_text().strip()
            if not SHA256.fullmatch(key):
                raise ValueError("invalid dev-pack cache index")
            pack = open_pack(root / "objects" / key, key)
            if pack.manifest.get("source_key") != source_key:
                raise ValueError("dev-pack cache index points to a different source")
            return pack

    objects = cache / "objects"
    sources = cache / "sources"
    objects.mkdir(parents=True, exist_ok=True)
    sources.mkdir(parents=True, exist_ok=True)
    with TemporaryDirectory(dir=cache) as directory:
        scratch = Path(directory).resolve()
        output = scratch / "object"
        output.mkdir()
        intraday = None
        if synthetic:
            data = _synthetic_daily()
        else:
            daily, rth = scratch / "daily.json.gz", scratch / "rth.tsv"
            if not (ROOT.parent / "node_modules" / "@effect" / "platform-node").exists():
                subprocess.run(
                    [
                        "bun",
                        "install",
                        "--frozen-lockfile",
                        "--production",
                        "--ignore-scripts",
                        "--filter",
                        "@proompteng/bayn",
                    ],
                    cwd=ROOT.parents[2],
                    check=True,
                    stdout=subprocess.DEVNULL,
                )
            subprocess.run(
                ["bun", "--no-install", "research/scripts/alpha14-inputs.ts", "playground", str(daily), str(rth)],
                cwd=ROOT.parent,
                check=True,
            )
            data = _from_export(daily)
            intraday = _write_intraday(rth, output / "intraday.parquet", data["equity_dates"])
        latest = validate_daily(data)
        np.savez_compressed(output / "daily.npz", **data)
        manifest = {
            "schema": SCHEMA,
            "kind": "synthetic" if synthetic else "archive",
            "source_key": source_key,
            "max_date": latest,
            "coverage": {
                "stocks_daily": int(data["stock_mask"].sum()),
                "etfs_daily": int((~data["stock_mask"]).sum()),
                "crypto_daily": len(data["crypto_symbols"]),
                "intraday_5m_rth": intraday,
                "baselines_5bp": ["B0", "Macro V3"],
            },
            "files": {path.name: sha256_file(path) for path in output.iterdir()},
        }
        (output / "manifest.json").write_text(canonical_json_dumps(manifest), encoding="ascii")
        key = sha256_file(output / "manifest.json")
        destination = objects / key
        try:
            output.rename(destination)
        except OSError:
            if not destination.is_dir():
                raise
        pack = open_pack(destination, key)
        pointer = scratch / "source"
        pointer.write_text(key, encoding="ascii")
        pointer.replace(sources / source_key)
    return pack
