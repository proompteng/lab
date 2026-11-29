"""Unit tests for fail-closed dev-cube verification and holdout leakage guards."""

from __future__ import annotations

import csv
import datetime as dt
import gzip
import hashlib
import io
import json
from pathlib import Path
from typing import Any

import numpy as np
import pytest

from bayn_research.data import (
    CANONICAL_DEV_CUTOFF,
    CANONICAL_HOLDOUT_START,
    OHLCV_VWAP_CHANNELS,
    SCHEMA_VERSION_CUBE,
    CubeIntegrityError,
    HoldoutLeakageError,
    assert_not_holdout,
    verify_and_load_dev_cube,
)


def _business_dates(count: int, start: dt.date = dt.date(2023, 1, 3)) -> list[str]:
    dates: list[str] = []
    cur = start
    while len(dates) < count:
        if cur.weekday() < 5:
            dates.append(cur.isoformat())
        cur += dt.timedelta(days=1)
    return dates


def _write_cube(
    cube_dir: Path,
    *,
    n_sessions: int = 30,
    fmt: str = "jsonl.gz",
    dev_cutoff: str = CANONICAL_DEV_CUTOFF,
    excluded_holdout_start: str = CANONICAL_HOLDOUT_START,
    extra_calendar_rows: list[dict[str, Any]] | None = None,
    extra_daily_rows: list[dict[str, Any]] | None = None,
    extra_baseline_rows: list[dict[str, Any]] | None = None,
    intraday_rows: list[dict[str, Any]] | None = None,
    drop_daily_keys: set[tuple[str, str]] | None = None,
    include_macro_v3: bool = True,
) -> Path:
    rng = np.random.default_rng(17)
    dates = _business_dates(n_sessions)
    symbols = ("QQQ", "SMH", "SPY")
    prices = {sym: 100.0 for sym in symbols}

    calendar_rows: list[dict[str, Any]] = [
        {"date": d, "openMs": 1_700_000_000_000 + i * 86_400_000, "minutes": 390} for i, d in enumerate(dates)
    ]
    if extra_calendar_rows:
        calendar_rows.extend(extra_calendar_rows)

    daily_rows: list[dict[str, Any]] = []
    baseline_rows: list[dict[str, Any]] = []
    for d in dates:
        for sym in symbols:
            prices[sym] = max(1.0, prices[sym] * (1.0 + 0.01 * float(rng.standard_normal())))
            p = round(prices[sym], 4)
            if drop_daily_keys and (d, sym) in drop_daily_keys:
                continue
            daily_rows.append(
                {
                    "date": d,
                    "symbol": sym,
                    "open": round(p * 0.998, 4),
                    "high": round(p * 1.006, 4),
                    "low": round(p * 0.994, 4),
                    "close": p,
                    "volume": 1_500_000,
                    "vwap": round(p * 1.001, 4),
                }
            )
        row: dict[str, Any] = {
            "date": d,
            "B0": float(0.0002 + 0.005 * rng.standard_normal()),
            "F4": float(0.0003 + 0.004 * rng.standard_normal()),
            "O1": float(0.0002 + 0.0045 * rng.standard_normal()),
        }
        if include_macro_v3:
            row["Macro V3"] = float(0.00035 + 0.0035 * rng.standard_normal())
        baseline_rows.append(row)

    if extra_daily_rows:
        daily_rows.extend(extra_daily_rows)
    if extra_baseline_rows:
        baseline_rows.extend(extra_baseline_rows)

    def write_gz(name: str, rows: list[dict[str, Any]], cols: list[str]) -> dict[str, Any]:
        buf = io.BytesIO()
        with gzip.GzipFile(filename="", mode="wb", fileobj=buf, mtime=0) as gz:
            if fmt == "jsonl.gz":
                text = "\n".join(json.dumps({c: r[c] for c in cols}) for r in rows) + ("\n" if rows else "")
                gz.write(text.encode("utf-8"))
            else:
                sio = io.StringIO()
                writer = csv.DictWriter(sio, fieldnames=cols)
                writer.writeheader()
                for r in rows:
                    writer.writerow({c: r[c] for c in cols})
                gz.write(sio.getvalue().encode("utf-8"))
        raw = buf.getvalue()
        (cube_dir / name).write_bytes(raw)
        return {
            "kind": name.split(".")[0],
            "path": name,
            "sha256": hashlib.sha256(raw).hexdigest(),
            "bytes": len(raw),
            "rowCount": len(rows),
        }

    baseline_cols = ["date", "B0", "F4", "O1"] + (["Macro V3"] if include_macro_v3 else [])
    files = [
        write_gz(f"calendar.{fmt}", calendar_rows, ["date", "openMs", "minutes"]),
        write_gz(
            f"daily_bars.{fmt}",
            daily_rows,
            ["date", "symbol", "open", "high", "low", "close", "volume", "vwap"],
        ),
        write_gz(f"baseline_returns.{fmt}", baseline_rows, baseline_cols),
    ]
    if intraday_rows is not None:
        files.append(
            write_gz(
                f"intraday_bars.{fmt}",
                intraday_rows,
                ["date", "symbol", "slot", "open", "high", "low", "close", "volume", "vwap"],
            )
        )

    manifest = {
        "schemaVersion": SCHEMA_VERSION_CUBE,
        "format": fmt,
        "devCutoff": dev_cutoff,
        "canonicalDevCutoff": CANONICAL_DEV_CUTOFF,
        "excludedHoldoutStart": excluded_holdout_start,
        "sourceCommit": "a" * 40,
        "hasBaselines": True,
        "baselineSeries": baseline_cols[1:],
        "files": files,
    }
    (cube_dir / "MANIFEST.json").write_text(json.dumps(manifest, indent=2) + "\n", encoding="utf-8")
    return cube_dir


def test_assert_not_holdout_rejects_2024_01_02_and_spoofed_cutoffs() -> None:
    assert_not_holdout("2023-12-29")
    for leaked in ("2023-12-30", "2024-01-01", "2024-01-02", "2025-06-15"):
        with pytest.raises(HoldoutLeakageError):
            assert_not_holdout(leaked, dev_cutoff="2026-12-31", excluded_holdout_start="2027-01-01")


def test_dev_cube_rejects_holdout_in_manifest_calendar_daily_intraday_and_baselines(tmp_path: Path) -> None:
    # 1. Manifest devCutoff >= 2024-01-02 (even with spoofed excludedHoldoutStart)
    d1 = tmp_path / "c1"
    d1.mkdir()
    _write_cube(d1, dev_cutoff="2024-01-02", excluded_holdout_start="2025-01-01")
    with pytest.raises(HoldoutLeakageError):
        verify_and_load_dev_cube(d1)

    # 2. Calendar row on 2024-01-02
    d2 = tmp_path / "c2"
    d2.mkdir()
    _write_cube(d2, extra_calendar_rows=[{"date": "2024-01-02", "openMs": 1_704_205_800_000, "minutes": 390}])
    with pytest.raises(HoldoutLeakageError):
        verify_and_load_dev_cube(d2)

    # 3. Daily bar row on 2024-01-02
    d3 = tmp_path / "c3"
    d3.mkdir()
    leaked_bar = {
        "date": "2024-01-02",
        "symbol": "SPY",
        "open": 470.0,
        "high": 472.0,
        "low": 469.0,
        "close": 471.0,
        "volume": 1_000_000,
        "vwap": 470.5,
    }
    _write_cube(d3, extra_daily_rows=[leaked_bar])
    with pytest.raises(HoldoutLeakageError):
        verify_and_load_dev_cube(d3)

    # 4. Baseline row on 2024-01-02
    d4 = tmp_path / "c4"
    d4.mkdir()
    leaked_baseline = {"date": "2024-01-02", "B0": 0.001, "F4": 0.001, "O1": 0.001, "Macro V3": 0.001}
    _write_cube(d4, extra_baseline_rows=[leaked_baseline])
    with pytest.raises(HoldoutLeakageError):
        verify_and_load_dev_cube(d4)

    # 5. Intraday bar row on 2024-01-02
    d5 = tmp_path / "c5"
    d5.mkdir()
    leaked_intraday = {
        "date": "2024-01-02",
        "symbol": "QQQ",
        "slot": 0,
        "open": 400.0,
        "high": 401.0,
        "low": 399.5,
        "close": 400.5,
        "volume": 50_000,
        "vwap": 400.2,
    }
    _write_cube(d5, intraday_rows=[leaked_intraday])
    with pytest.raises(HoldoutLeakageError):
        verify_and_load_dev_cube(d5)


def test_dev_cube_verifies_sha256_before_reading_and_builds_ohlcv_vwap_tensor(tmp_path: Path) -> None:
    for fmt in ("jsonl.gz", "csv.gz"):
        cdir = tmp_path / fmt.replace(".", "_")
        cdir.mkdir()
        dates = _business_dates(20)
        _write_cube(cdir, n_sessions=20, fmt=fmt, drop_daily_keys={(dates[5], "SMH")})
        cube = verify_and_load_dev_cube(cdir)
        assert cube.dev_cutoff == CANONICAL_DEV_CUTOFF
        assert cube.excluded_holdout_start == CANONICAL_HOLDOUT_START
        assert cube.symbols == ("QQQ", "SMH", "SPY")
        assert len(cube.dev_cube_sha256) == 64
        assert set(cube.baselines.keys()) == {"B0", "F4", "O1", "Macro V3"}

        # Missing bar produces NaN close and NaN returns on t and t+1 (never fabricated 0.0%)
        smh_idx = cube.symbols.index("SMH")
        assert not bool(cube.valid_close_mask[5, smh_idx])
        assert np.isnan(cube.returns[5, smh_idx])
        assert np.isnan(cube.returns[6, smh_idx])

        tensor = cube.to_ohlcv_vwap_tensor()
        assert tensor.shape == (20, 3, len(OHLCV_VWAP_CHANNELS))
        assert np.array_equal(tensor[:, :, 0], cube.opens, equal_nan=True)
        assert np.array_equal(tensor[:, :, 3], cube.closes, equal_nan=True)
        assert np.array_equal(tensor[:, :, 5], cube.vwaps, equal_nan=True)

        # Flipping one byte triggers fail-closed CubeIntegrityError
        bars = cdir / f"daily_bars.{fmt}"
        tampered = bytearray(bars.read_bytes())
        tampered[-1] ^= 0xFF
        bars.write_bytes(bytes(tampered))
        with pytest.raises(CubeIntegrityError, match="SHA-256"):
            verify_and_load_dev_cube(cdir)


def _rewrite_baseline_file(
    cube_dir: Path,
    *,
    fmt: str,
    rows: list[dict[str, Any]],
    cols: list[str],
    declared_series: list[str],
    has_baselines: bool = True,
) -> None:
    name = f"baseline_returns.{fmt}"
    buf = io.BytesIO()
    with gzip.GzipFile(filename="", mode="wb", fileobj=buf, mtime=0) as gz:
        if fmt == "jsonl.gz":
            text = "\n".join(json.dumps({c: r.get(c) for c in cols}) for r in rows) + ("\n" if rows else "")
            gz.write(text.encode("utf-8"))
        else:
            sio = io.StringIO()
            writer = csv.DictWriter(sio, fieldnames=cols)
            writer.writeheader()
            for r in rows:
                writer.writerow({c: "" if r.get(c) is None else r.get(c) for c in cols})
            gz.write(sio.getvalue().encode("utf-8"))
    raw = buf.getvalue()
    (cube_dir / name).write_bytes(raw)
    manifest_path = cube_dir / "MANIFEST.json"
    manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    manifest["hasBaselines"] = has_baselines
    manifest["baselineSeries"] = declared_series
    for entry in manifest["files"]:
        if entry["kind"] == "baseline_returns":
            entry["sha256"] = hashlib.sha256(raw).hexdigest()
            entry["bytes"] = len(raw)
            entry["rowCount"] = len(rows)
    manifest_path.write_text(json.dumps(manifest, indent=2) + "\n", encoding="utf-8")


def test_dev_cube_rejects_empty_or_partially_populated_declared_baseline_series(tmp_path: Path) -> None:
    dates = _business_dates(12)
    for fmt in ("jsonl.gz", "csv.gz"):
        # 1. Empty baseline_returns file with hasBaselines=true MUST fail closed
        empty_dir = tmp_path / f"empty_{fmt.replace('.', '_')}"
        empty_dir.mkdir()
        _write_cube(empty_dir, n_sessions=len(dates), fmt=fmt, include_macro_v3=False)
        _rewrite_baseline_file(
            empty_dir,
            fmt=fmt,
            rows=[],
            cols=["date", "B0", "F4", "O1"],
            declared_series=["B0", "F4", "O1"],
        )
        with pytest.raises(CubeIntegrityError, match="zero rows"):
            verify_and_load_dev_cube(empty_dir)

        # 2. Declared F4/O1 series completely unpopulated (None/"") MUST fail closed
        missing_series_dir = tmp_path / f"missing_series_{fmt.replace('.', '_')}"
        missing_series_dir.mkdir()
        _write_cube(missing_series_dir, n_sessions=len(dates), fmt=fmt, include_macro_v3=False)
        _rewrite_baseline_file(
            missing_series_dir,
            fmt=fmt,
            rows=[{"date": d, "B0": 0.001, "F4": None, "O1": None} for d in dates],
            cols=["date", "B0", "F4", "O1"],
            declared_series=["B0", "F4", "O1"],
        )
        with pytest.raises(CubeIntegrityError, match="Missing declared baseline return series"):
            verify_and_load_dev_cube(missing_series_dir)

        # 3. Partial session coverage for a declared series MUST fail closed
        partial_dir = tmp_path / f"partial_{fmt.replace('.', '_')}"
        partial_dir.mkdir()
        _write_cube(partial_dir, n_sessions=len(dates), fmt=fmt, include_macro_v3=False)
        partial_rows = [
            {"date": d, "B0": 0.001, "F4": None if i == 3 else 0.002, "O1": 0.0015} for i, d in enumerate(dates)
        ]
        _rewrite_baseline_file(
            partial_dir,
            fmt=fmt,
            rows=partial_rows,
            cols=["date", "B0", "F4", "O1"],
            declared_series=["B0", "F4", "O1"],
        )
        with pytest.raises(CubeIntegrityError, match="Incomplete baseline return series F4"):
            verify_and_load_dev_cube(partial_dir)

        # 4. hasBaselines=true with empty baselineSeries list MUST fail closed
        no_declared_dir = tmp_path / f"no_declared_{fmt.replace('.', '_')}"
        no_declared_dir.mkdir()
        _write_cube(no_declared_dir, n_sessions=len(dates), fmt=fmt, include_macro_v3=False)
        _rewrite_baseline_file(
            no_declared_dir,
            fmt=fmt,
            rows=[{"date": d, "B0": 0.001, "F4": 0.002, "O1": 0.0015} for d in dates],
            cols=["date", "B0", "F4", "O1"],
            declared_series=[],
        )
        with pytest.raises(CubeIntegrityError, match="baselineSeries"):
            verify_and_load_dev_cube(no_declared_dir)
