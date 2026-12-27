"""Fail-closed `bayn.colab-dev-cube.v1` loader, SHA-256 verifier, and OHLCV+VWAP tensor builder.

Safety contract:
  - Verifies MANIFEST.json schemaVersion == "bayn.colab-dev-cube.v1" and every file's
    SHA-256 digest and byte size BEFORE decoding any market data.
  - Refuses any devCutoff > "2023-12-29" or any row dated past devCutoff or at/after
    CANONICAL_HOLDOUT_START ("2024-01-02").
  - Produces aligned float64 OHLCV+VWAP matrices and optional PyTorch tensors without
    fabricating returns across missing bars.
"""

from __future__ import annotations

import csv
import datetime as dt
import gzip
import hashlib
import json
import math
from dataclasses import dataclass
from pathlib import Path
from typing import Any

import numpy as np

try:
    import torch  # type: ignore[import-not-found]
except ImportError:  # pragma: no cover - optional GPU accelerator
    torch = None  # type: ignore[assignment]

SCHEMA_VERSION_CUBE = "bayn.colab-dev-cube.v1"
CANONICAL_DEV_CUTOFF = "2023-12-29"
CANONICAL_HOLDOUT_START = "2024-01-02"
COLAB_BASELINE_KEYS: tuple[str, ...] = ("B0", "F4", "O1")
KNOWN_BASELINE_KEYS: tuple[str, ...] = ("B0", "Macro V3", "MACRO_V3", "F4", "O1")
OHLCV_VWAP_CHANNELS: tuple[str, ...] = ("open", "high", "low", "close", "volume", "vwap")


class CubeIntegrityError(ValueError):
    """Raised when MANIFEST.json schema, files, or SHA-256 digests fail verification."""


class HoldoutLeakageError(ValueError):
    """Raised when a cutoff or data row violates the sealed holdout boundary."""


def _sha256_bytes(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def _sha256_file(path: Path) -> tuple[str, int]:
    digest = hashlib.sha256()
    total = 0
    with path.open("rb") as handle:
        while True:
            chunk = handle.read(1 << 16)
            if not chunk:
                break
            digest.update(chunk)
            total += len(chunk)
    return digest.hexdigest(), total


def _parse_iso_date(raw_date: Any, label: str) -> str:
    if not isinstance(raw_date, str) or len(raw_date) != 10:
        raise CubeIntegrityError(f"Malformed ISO date for {label}: {raw_date!r}")
    try:
        parsed = dt.date.fromisoformat(raw_date)
    except ValueError as exc:
        raise CubeIntegrityError(f"Invalid ISO date for {label}: {raw_date!r}") from exc
    return parsed.isoformat()


def assert_not_holdout(
    date: str,
    dev_cutoff: str = CANONICAL_DEV_CUTOFF,
    excluded_holdout_start: str = CANONICAL_HOLDOUT_START,
    label: str = "cube row",
) -> None:
    """Fail closed if `date` exceeds `dev_cutoff` or enters the sealed holdout (`>= 2024-01-02`)."""
    iso_date = _parse_iso_date(date, label)
    if (
        iso_date > dev_cutoff
        or iso_date >= excluded_holdout_start
        or iso_date > CANONICAL_DEV_CUTOFF
        or iso_date >= CANONICAL_HOLDOUT_START
    ):
        raise HoldoutLeakageError(
            f"Refusing {label} on {iso_date}: exceeds devCutoff ({dev_cutoff}) or enters "
            f"sealed holdout ({excluded_holdout_start} / canonical {CANONICAL_HOLDOUT_START})"
        )


def _parse_optional_positive(row: dict[str, Any], field: str, symbol: str, date: str) -> float:
    raw = row.get(field)
    if raw is None or raw == "":
        return float("nan")
    value = float(raw)
    if not math.isfinite(value) or value <= 0.0:
        raise CubeIntegrityError(f"Invalid {field} for {symbol} on {date}: {value}")
    return value


def _parse_optional_non_negative(row: dict[str, Any], field: str, symbol: str, date: str) -> float:
    raw = row.get(field)
    if raw is None or raw == "":
        return float("nan")
    value = float(raw)
    if not math.isfinite(value) or value < 0.0:
        raise CubeIntegrityError(f"Invalid {field} for {symbol} on {date}: {value}")
    return value


@dataclass(frozen=True)
class DevCubeData:
    """Verified dev-split OHLCV+VWAP panel and aligned baseline return series."""

    manifest: dict[str, Any]
    dev_cube_sha256: str
    dev_cutoff: str
    excluded_holdout_start: str
    source_commit: str
    dates: tuple[str, ...]
    symbols: tuple[str, ...]
    opens: np.ndarray  # shape (T, A), float64
    highs: np.ndarray  # shape (T, A), float64
    lows: np.ndarray  # shape (T, A), float64
    closes: np.ndarray  # shape (T, A), float64
    volumes: np.ndarray  # shape (T, A), float64
    vwaps: np.ndarray  # shape (T, A), float64
    valid_close_mask: np.ndarray  # shape (T, A), bool
    returns: np.ndarray  # shape (T, A), float64 (NaN where current or prior close is missing)
    baselines: dict[str, np.ndarray]  # optional B0/Macro V3/F4/O1 series of shape (T,)

    def to_ohlcv_vwap_tensor(
        self,
        *,
        as_torch: bool = False,
        device: Any = None,
        dtype: Any = None,
    ) -> Any:
        """Build a `(T, A, 6)` tensor ordered as `[open, high, low, close, volume, vwap]`."""
        return build_ohlcv_vwap_tensor(self, as_torch=as_torch, device=device, dtype=dtype)


def build_ohlcv_vwap_tensor(
    cube: DevCubeData,
    *,
    as_torch: bool = False,
    device: Any = None,
    dtype: Any = None,
) -> Any:
    """Stack verified cube OHLCV+VWAP arrays into a `(T, A, 6)` NumPy array or PyTorch tensor."""
    stacked = np.stack(
        [cube.opens, cube.highs, cube.lows, cube.closes, cube.volumes, cube.vwaps],
        axis=-1,
    )
    if as_torch or device is not None:
        if torch is None:
            raise RuntimeError("PyTorch tensor requested, but torch is not installed")
        target_dtype = torch.float64 if dtype is None else dtype
        return torch.as_tensor(stacked, dtype=target_dtype, device=device)
    if dtype is not None:
        return stacked.astype(dtype, copy=False)
    return stacked


def verify_and_load_dev_cube(cube_dir: Path) -> DevCubeData:
    """Verify MANIFEST.json digests and load verified dev-only OHLCV+VWAP bars and baselines."""
    cube_root = Path(cube_dir)
    manifest_path = cube_root / "MANIFEST.json"
    if not manifest_path.is_file():
        raise CubeIntegrityError(f"Missing MANIFEST.json in {cube_root}")

    manifest_bytes = manifest_path.read_bytes()
    dev_cube_sha256 = _sha256_bytes(manifest_bytes)
    try:
        manifest = json.loads(manifest_bytes.decode("utf-8"))
    except (UnicodeDecodeError, json.JSONDecodeError) as exc:
        raise CubeIntegrityError("Invalid JSON in MANIFEST.json") from exc

    if not isinstance(manifest, dict) or manifest.get("schemaVersion") != SCHEMA_VERSION_CUBE:
        got_version = manifest.get("schemaVersion") if isinstance(manifest, dict) else None
        raise CubeIntegrityError(
            f"Unsupported manifest schemaVersion: {got_version!r}; expected {SCHEMA_VERSION_CUBE!r}"
        )

    raw_dev_cutoff = manifest.get("devCutoff")
    raw_holdout_start = manifest.get("excludedHoldoutStart", CANONICAL_HOLDOUT_START)
    if not isinstance(raw_dev_cutoff, str) or not raw_dev_cutoff:
        raise HoldoutLeakageError(f"Missing manifest devCutoff: {raw_dev_cutoff!r}")
    dev_cutoff = _parse_iso_date(raw_dev_cutoff, "manifest devCutoff")
    excluded_holdout_start = _parse_iso_date(raw_holdout_start, "manifest excludedHoldoutStart")
    if (
        dev_cutoff > CANONICAL_DEV_CUTOFF
        or dev_cutoff >= excluded_holdout_start
        or dev_cutoff >= CANONICAL_HOLDOUT_START
    ):
        raise HoldoutLeakageError(
            f"Invalid manifest devCutoff={dev_cutoff!r} vs canonical {CANONICAL_DEV_CUTOFF!r} "
            f"/ holdout {excluded_holdout_start!r}"
        )

    files = manifest.get("files")
    if not isinstance(files, list) or not files:
        raise CubeIntegrityError("MANIFEST.json contains no files")

    resolved_root = cube_root.resolve()
    by_kind: dict[str, Path] = {}
    for entry in files:
        if not isinstance(entry, dict):
            raise CubeIntegrityError(f"Malformed file entry in MANIFEST.json: {entry!r}")
        rel_path = entry.get("path")
        expected_sha = entry.get("sha256")
        expected_bytes = entry.get("bytes")
        kind = entry.get("kind")
        if (
            not isinstance(rel_path, str)
            or not isinstance(expected_sha, str)
            or not isinstance(expected_bytes, int)
            or isinstance(expected_bytes, bool)
        ):
            raise CubeIntegrityError(f"Malformed file entry in MANIFEST.json: {entry!r}")
        full_path = (cube_root / rel_path).resolve()
        if resolved_root not in full_path.parents or not full_path.is_file():
            raise CubeIntegrityError(f"Missing or invalid cube file path: {rel_path}")
        actual_sha, actual_bytes = _sha256_file(full_path)
        if actual_sha != expected_sha or actual_bytes != expected_bytes:
            raise CubeIntegrityError(
                f"SHA-256 or size mismatch for {rel_path}: "
                f"expected ({expected_sha}, {expected_bytes}), got ({actual_sha}, {actual_bytes})"
            )
        if isinstance(kind, str):
            by_kind[kind] = full_path

    if "daily_bars" not in by_kind:
        raise CubeIntegrityError("MANIFEST.json is missing required 'daily_bars' cube file")

    cube_format = manifest.get("format", "jsonl.gz")

    def iter_rows(path: Path) -> list[dict[str, Any]]:
        with gzip.open(path, "rt", encoding="utf-8", newline="") as handle:
            if cube_format == "jsonl.gz" or path.name.endswith(".jsonl.gz"):
                return [json.loads(line) for line in handle if line.strip()]
            if cube_format == "csv.gz" or path.name.endswith(".csv.gz"):
                return list(csv.DictReader(handle))
            raise CubeIntegrityError(f"Unsupported cube format: {cube_format!r}")

    calendar_dates: tuple[str, ...] | None = None
    calendar_dates_set: set[str] | None = None
    if "calendar" in by_kind:
        calendar_rows = iter_rows(by_kind["calendar"])
        if not calendar_rows:
            raise CubeIntegrityError("calendar cube contains zero rows")
        calendar_dates_set = set()
        for row in calendar_rows:
            raw_date = row.get("date")
            if not isinstance(raw_date, str) or not raw_date:
                raise CubeIntegrityError(f"Malformed calendar session row: {row!r}")
            assert_not_holdout(raw_date, dev_cutoff, excluded_holdout_start, "calendar session")
            if raw_date in calendar_dates_set:
                raise CubeIntegrityError(f"Duplicate calendar session: {raw_date}")
            calendar_dates_set.add(raw_date)
        calendar_dates = tuple(sorted(calendar_dates_set))

    if "intraday_bars" in by_kind:
        for row in iter_rows(by_kind["intraday_bars"]):
            raw_date = row.get("date")
            symbol = str(row.get("symbol", ""))
            assert_not_holdout(str(raw_date), dev_cutoff, excluded_holdout_start, f"intraday bar ({symbol})")
            if calendar_dates_set is not None and raw_date not in calendar_dates_set:
                raise CubeIntegrityError(f"Intraday bar for {symbol} on {raw_date} is not in cube calendar")

    daily_rows = iter_rows(by_kind["daily_bars"])
    if not daily_rows:
        raise CubeIntegrityError("daily_bars cube contains zero rows")

    dates_set: set[str] = set()
    symbols_set: set[str] = set()
    bar_map: dict[tuple[str, str], tuple[float, float, float, float, float, float]] = {}
    for row in daily_rows:
        date = str(row["date"])
        symbol = str(row["symbol"])
        assert_not_holdout(date, dev_cutoff, excluded_holdout_start, f"daily bar ({symbol})")
        if calendar_dates_set is not None and date not in calendar_dates_set:
            raise CubeIntegrityError(f"Daily bar for {symbol} on {date} is not in cube calendar")
        close_val = float(row["close"])
        if not math.isfinite(close_val) or close_val <= 0.0:
            raise CubeIntegrityError(f"Invalid close price for {symbol} on {date}: {close_val}")
        open_val = _parse_optional_positive(row, "open", symbol, date)
        high_val = _parse_optional_positive(row, "high", symbol, date)
        low_val = _parse_optional_positive(row, "low", symbol, date)
        vol_val = _parse_optional_non_negative(row, "volume", symbol, date)
        vwap_val = _parse_optional_positive(row, "vwap", symbol, date)
        if math.isfinite(high_val) and math.isfinite(low_val) and high_val < low_val:
            raise CubeIntegrityError(f"Invalid OHLC bar (high < low) for {symbol} on {date}: {high_val} < {low_val}")
        key = (date, symbol)
        if key in bar_map:
            raise CubeIntegrityError(f"Duplicate daily bar for {symbol} on {date}")
        bar_map[key] = (open_val, high_val, low_val, close_val, vol_val, vwap_val)
        dates_set.add(date)
        symbols_set.add(symbol)

    dates = calendar_dates if calendar_dates is not None else tuple(sorted(dates_set))
    symbols = tuple(sorted(symbols_set))
    t_len = len(dates)
    a_len = len(symbols)
    opens = np.full((t_len, a_len), np.nan, dtype=np.float64)
    highs = np.full((t_len, a_len), np.nan, dtype=np.float64)
    lows = np.full((t_len, a_len), np.nan, dtype=np.float64)
    closes = np.full((t_len, a_len), np.nan, dtype=np.float64)
    volumes = np.full((t_len, a_len), np.nan, dtype=np.float64)
    vwaps = np.full((t_len, a_len), np.nan, dtype=np.float64)

    for ti, d in enumerate(dates):
        for ai, s in enumerate(symbols):
            bar = bar_map.get((d, s))
            if bar is not None:
                opens[ti, ai], highs[ti, ai], lows[ti, ai], closes[ti, ai], volumes[ti, ai], vwaps[ti, ai] = bar

    valid_close_mask = np.isfinite(closes) & (closes > 0.0)
    returns = np.full((t_len, a_len), np.nan, dtype=np.float64)
    if t_len > 0:
        returns[0] = np.where(valid_close_mask[0], 0.0, np.nan)
    if t_len > 1:
        prev = closes[:-1]
        curr = closes[1:]
        valid = valid_close_mask[:-1] & valid_close_mask[1:]
        returns[1:] = np.where(valid, curr / prev - 1.0, np.nan)

    manifest_has_baselines = manifest.get("hasBaselines")
    raw_declared_series = manifest.get("baselineSeries")
    declared_baseline_series: tuple[str, ...] | None = None
    if raw_declared_series is not None:
        if not isinstance(raw_declared_series, list) or any(
            not isinstance(item, str) or not item.strip() for item in raw_declared_series
        ):
            raise CubeIntegrityError(
                f"MANIFEST.json baselineSeries must be a list of non-empty strings, got {raw_declared_series!r}"
            )
        declared_baseline_series = tuple(dict.fromkeys(raw_declared_series))

    if manifest_has_baselines is True:
        if "baseline_returns" not in by_kind:
            raise CubeIntegrityError("MANIFEST.json declares hasBaselines=true but omits 'baseline_returns' file")
        if not declared_baseline_series:
            raise CubeIntegrityError(
                "MANIFEST.json declares hasBaselines=true without a non-empty 'baselineSeries' list"
            )
    if manifest_has_baselines is False:
        if "baseline_returns" in by_kind:
            raise CubeIntegrityError("MANIFEST.json declares hasBaselines=false but includes 'baseline_returns' file")
        if declared_baseline_series:
            raise CubeIntegrityError(
                f"MANIFEST.json declares hasBaselines=false but lists baselineSeries={list(declared_baseline_series)!r}"
            )

    baselines: dict[str, np.ndarray] = {}
    if "baseline_returns" in by_kind:
        date_to_idx = {d: i for i, d in enumerate(dates)}
        base_rows = iter_rows(by_kind["baseline_returns"])
        if not base_rows:
            raise CubeIntegrityError("baseline_returns cube contains zero rows")
        raw_series: dict[str, np.ndarray] = {}
        seen_baseline_dates: set[str] = set()
        for row in base_rows:
            date = str(row["date"])
            assert_not_holdout(date, dev_cutoff, excluded_holdout_start, "baseline return row")
            if date in seen_baseline_dates:
                raise CubeIntegrityError(f"Duplicate baseline return row on {date}")
            seen_baseline_dates.add(date)
            idx = date_to_idx.get(date)
            if idx is None:
                if calendar_dates_set is not None:
                    raise CubeIntegrityError(f"Baseline return row on {date} is not in cube calendar")
                continue
            for bkey, raw_val in row.items():
                if bkey == "date":
                    continue
                if raw_val is not None and raw_val != "":
                    val = float(raw_val)
                    if not math.isfinite(val):
                        raise CubeIntegrityError(f"Non-finite baseline return {bkey} on {date}")
                    if bkey not in raw_series:
                        raw_series[bkey] = np.full(t_len, np.nan, dtype=np.float64)
                    raw_series[bkey][idx] = val
        if declared_baseline_series:
            missing_declared = [bkey for bkey in declared_baseline_series if bkey not in raw_series]
            if missing_declared:
                raise CubeIntegrityError(
                    f"Missing declared baseline return series in baseline_returns: {missing_declared}"
                )
        if not raw_series:
            raise CubeIntegrityError("baseline_returns cube contains zero populated baseline series")
        for bkey, series in raw_series.items():
            missing_count = int(np.sum(~np.isfinite(series)))
            if missing_count > 0:
                raise CubeIntegrityError(
                    f"Incomplete baseline return series {bkey}: missing {missing_count} of {t_len} sessions"
                )
            baselines[bkey] = series

    return DevCubeData(
        manifest=manifest,
        dev_cube_sha256=dev_cube_sha256,
        dev_cutoff=dev_cutoff,
        excluded_holdout_start=excluded_holdout_start,
        source_commit=str(manifest.get("sourceCommit", "")),
        dates=dates,
        symbols=symbols,
        opens=opens,
        highs=highs,
        lows=lows,
        closes=closes,
        volumes=volumes,
        vwaps=vwaps,
        valid_close_mask=valid_close_mask,
        returns=returns,
        baselines=baselines,
    )
