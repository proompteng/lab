"""Offline paired TabICLv2 calibration for aranzal-iex-grid-1.

Input is three verified Alpaca IEX sessions in chronological order. The caller
owns calendar authority, causal features, protected paths and receipt checks.
"""
from __future__ import annotations

import heapq
import json
from dataclasses import dataclass
from datetime import datetime
from hashlib import file_digest, sha256
from importlib.metadata import distribution, version
from pathlib import Path
from zoneinfo import ZoneInfo

import numpy as np

SECOND = 1_000_000_000
NY = ZoneInfo("America/New_York")
GRID_AXES = ("cost_bps", "relative_300s_z", "lag_60s_bps", "peer_ofi", "ofi", "burst")
COLUMNS = (47, 38, 30, 22, 3, 50)  # vector.NAMES uses hurdle_bps for cost_bps.
BATCH = 64
ORIGIN = "stekien/TabICLv2-mlx@c801782d2addcc08228774477f3353b34779129d/regressor.safetensors"
WEIGHTS_SHA256 = "76123b65882b0c8e2f1ae40ed1265dcd2e45394ab9e163ab094c1562fad5455b"
SOURCE_SHA256 = "6ab195371bd43ca566921e6a112022f33bda70eff8625c2d152f7e9307a33d82"


@dataclass(frozen=True)
class Day:
    yyyymmdd: str
    symbol: np.ndarray       # int64, index 0 reserved for SPY
    decision_ns: np.ndarray  # int64, Unix nanoseconds
    x: np.ndarray            # float64 [N,64] native feature order
    y: np.ndarray            # float64 [N,2] net and excess bp, paired NaNs when unobserved
    close_ns: int


def _sample(day: Day, count: int):
    date = day.yyyymmdd
    if not isinstance(date, str) or len(date) != 8 or not date.isascii() or not date.isdigit():
        raise ValueError("expected YYYYMMDD")
    local = datetime.strptime(date, "%Y%m%d").replace(tzinfo=NY)

    def stamp(hour, minute=0):
        return int(local.replace(hour=hour, minute=minute).timestamp()) * SECOND

    if (local.weekday() >= 5 or not isinstance(day.close_ns, (int, np.int64))
            or day.close_ns not in (stamp(13), stamp(16))):
        raise ValueError("expected same-date regular or early close")
    close = int(day.close_ns)
    s, t, x, y = day.symbol, day.decision_ns, day.x, day.y
    if not all(isinstance(v, np.ndarray) for v in (s, t, x, y)):
        raise ValueError("expected numeric arrays")
    n = s.size
    if (s.shape != (n,) or t.shape != (n,) or s.dtype != np.int64 or t.dtype != np.int64
            or x.shape != (n, 64) or y.shape != (n, 2) or x.dtype != np.float64 or y.dtype != np.float64):
        raise ValueError("expected int64 identifiers and clocks, float64 states and responses")
    if (np.any((s < 1) | (s >= count)) or np.any(t < stamp(9, 36))
            or np.any(t >= close - 300 * SECOND - 394_000_000)):
        raise ValueError("invalid stock or decision cutoff")
    if np.unique((t // SECOND) * count + s).size != n:
        raise ValueError("duplicate stock-second")
    if (not np.isfinite(x).all() or (x[:, 47] <= 0).any()
            or (np.abs(x[:, COLUMNS[1:]]) > [8, 1000, 1, 1, 5]).any()):
        raise ValueError("invalid state")
    if np.isinf(y).any() or np.any(np.isnan(y[:, 0]) != np.isnan(y[:, 1])):
        raise ValueError("incomplete response pair")
    observed = np.flatnonzero(np.isfinite(y[:, 0]))
    if len(observed) < 32:
        raise ValueError("insufficient daily observations")
    iso = local.date().isoformat()

    def key(i):
        return sha256(f"{iso}/{s[i]}/{t[i]}".encode("ascii")).hexdigest()

    keep = heapq.nsmallest(341, observed, key=key)
    keys = sha256("".join(map(key, keep)).encode("ascii")).hexdigest()
    data = np.column_stack((x[np.ix_(keep, COLUMNS)], y[keep].clip(-100, 100)))
    return data, dict(date=date, close_ns=close, total=n, observed=len(observed), kept=len(keep), keys=keys)


def _context(days, symbol_count):
    if type(symbol_count) is not int or not 10 <= symbol_count <= 64:
        raise ValueError("expected 10 to 64 symbols including SPY")
    parts, receipts = [], []
    for day in days:
        if len(parts) == 3:
            raise ValueError("extra calibration session")
        rows, info = _sample(day, symbol_count)
        if receipts and info["date"] <= receipts[-1]["date"]:
            raise ValueError("sessions must be strictly chronological")
        parts.append(rows)
        receipts.append(info)
    if len(parts) != 3:
        raise ValueError("three complete sessions required")
    data = np.vstack(parts)
    if np.any(np.ptp(data[:, 6:].astype(np.float32), axis=0) == 0):
        raise ValueError("constant response")
    return data, receipts


def _runtime(weights: Path):
    path = Path(weights).resolve()
    if path.suffix != ".safetensors" or not path.is_file():
        raise ValueError("expected an explicit local safetensors file")
    with path.open("rb") as f:
        if file_digest(f, "sha256").hexdigest() != WEIGHTS_SHA256:
            raise ValueError("TabICLv2 weight digest mismatch")
    package = distribution("mlx-tabularfm")
    root = package.locate_file("mlx_tabularfm").resolve()
    source = sha256()
    for file in sorted(root.rglob("*.py")):
        source.update(file.relative_to(root.parent).as_posix().encode() + b"\0")
        source.update(sha256(file.read_bytes()).digest())
    if package.version != "0.1.0" or version("mlx") != "0.33.0" or source.hexdigest() != SOURCE_SHA256:
        raise ValueError("unverified MLX or TabICL runtime")
    import mlx_tabularfm

    if Path(mlx_tabularfm.__file__).resolve().parent != root:
        raise ValueError("unexpected TabICL import location")
    return mlx_tabularfm.TabICLMLXRegressor(
        weights=str(path), local_files_only=True, dtype="float16", seed=42,
        n_estimators=2, estimator_batch_size=2, query_batch_size=BATCH,
    )


def _score(model, nodes):
    values = np.empty(len(nodes), dtype=np.float64)
    for start in range(0, len(nodes), BATCH):
        q = model.predict_all_quantiles(nodes[start:start + BATCH])
        if q.shape != (BATCH, 999) or not np.isfinite(q).all():
            raise ValueError("invalid TabICL quantiles")
        values[start:start + BATCH] = q.mean(axis=1, dtype=np.float64)
    return values


def _table(weights, bins, target):
    y = target.astype(np.float32)
    model = _runtime(weights)
    model.fit(bins, y)
    nodes = np.indices((4,) * 6, dtype=np.float32).reshape(6, -1).T.copy()
    values = _score(model, nodes)
    order = np.random.default_rng(302019).permutation(len(nodes))
    if not np.array_equal(values[order].view("u8"), _score(model, nodes[order]).view("u8")):
        raise ValueError("query-order-dependent scores")
    for i in range(0, len(nodes), BATCH):
        actual = _score(model, np.repeat(nodes[i:i + BATCH], BATCH, axis=0))
        expected = np.repeat(values[i:i + BATCH], BATCH)
        if not np.array_equal(actual.view("u8"), expected.view("u8")):
            raise ValueError("batch-dependent scores")
    return values


def fit_grid(days, weights: Path, *, symbol_count: int = 64) -> tuple[bytes, dict]:
    """Export independent [net, excess] forecasts. Rust owns admission and horizon."""
    data, sessions = _context(days, symbol_count)
    x = data[:, :6]
    edges = np.quantile(x, (.25, .5, .75), axis=0, method="inverted_cdf").T
    bins = (x[:, :, None] > edges).sum(axis=2).astype(np.float32)
    values = np.column_stack([_table(weights, bins, y) for y in data[:, 6:].T])
    through = sessions[-1]["close_ns"]
    artifact = dict(version="aranzal-iex-grid-1", through_ns=through, names=GRID_AXES,
                    edges=edges.tolist(), values=values.tolist())
    wire = (json.dumps(artifact, separators=(",", ":"), allow_nan=False) + "\n").encode("ascii")
    metadata = dict(sha256=sha256(wire).hexdigest(), origin=ORIGIN, weights_sha256=WEIGHTS_SHA256,
                    source_sha256=SOURCE_SHA256, mlx="0.33.0", mlx_tabularfm="0.1.0",
                    through_ns=through, days=sessions, symbol_count=symbol_count,
                    context_sha256=sha256(data.astype("<f8").tobytes()).hexdigest(),
                    heads={k: sha256(v.astype("<f8").tobytes()).hexdigest()
                           for k, v in zip(("net", "excess"), values.T)})
    return wire, metadata
