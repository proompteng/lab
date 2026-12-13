"""Causal ISO-date trailing history windows with contiguous era resets.

Maps scored ``YYYY-MM-DD`` decision dates onto an ordered unique ``source_dates`` calendar
(matching ``Panel.dates`` / ``dataset.session_date``) and returns safe ``int64`` indices and
``bool`` validity masks for trailing scheduled sessions ``[t - lag - window + 1 .. t - lag]``.

Offline era-pooled label example (independent per era, never indexing future rows)::

    w = trailing_history_windows(
        source_dates, decision_dates, window=120, lag=2, eligible=source_eligible, era_reset=era_reset
    )
    pooled = labels[w.indices]  # invalid slots use safe index 0 (never -1)
    mask = w.valid & np.isfinite(pooled)
    count = mask.sum(axis=1)
    era_mean = np.divide(
        np.where(mask, pooled, 0.0).sum(axis=1),
        count,
        out=np.full(len(decision_dates), np.nan, dtype=np.float64),
        where=count > 0,
    )
"""

from __future__ import annotations

from collections.abc import Sequence
from dataclasses import dataclass
from datetime import date

import numpy as np

from .dataset import session_date
from .quotes import _INT64_MAX_PY, _is_exact_int

__all__ = ["HistoryWindows", "trailing_history_windows"]

DateAxis = np.ndarray | Sequence[str]
BoolVector = np.ndarray | Sequence[bool]
_NON_SEQUENCE_TYPES = (str, bytes, bytearray, memoryview, range)


@dataclass(frozen=True)
class HistoryWindows:
    """Safe ``(M, W)`` indices (``0`` on holes, never ``-1``), ``valid`` mask, and ``decision_index``."""

    indices: np.ndarray
    valid: np.ndarray
    decision_index: np.ndarray

    @property
    def counts(self) -> np.ndarray:
        return self.valid.sum(axis=1, dtype=np.int64)


def _positive_int(value: object, name: str) -> int:
    if not _is_exact_int(value) or not 1 <= int(value) <= _INT64_MAX_PY:  # type: ignore[arg-type]
        raise ValueError(f"{name} must be an integer in [1, {_INT64_MAX_PY}]")
    return int(value)  # type: ignore[arg-type]


def _iso_dates(values: object, name: str) -> np.ndarray:
    if isinstance(values, np.ndarray) and not isinstance(values, np.ma.MaskedArray):
        if values.ndim != 1 or values.dtype.kind != "U":
            raise ValueError(f"{name} must be a 1D unicode array of YYYY-MM-DD strings")
        seq: Sequence[object] = values.tolist()
    elif isinstance(values, Sequence) and not isinstance(values, _NON_SEQUENCE_TYPES):
        seq = values
    else:
        raise ValueError(f"{name} must be a 1D sequence of YYYY-MM-DD strings")

    cache: dict[str, int] = {}
    out = np.empty(len(seq), dtype=np.int64)
    for i, item in enumerate(seq):
        day = cache.get(item) if isinstance(item, str) else None
        if day is None:
            try:
                session_date(item)  # type: ignore[arg-type]
            except ValueError:
                raise ValueError(f"{name} must contain canonical YYYY-MM-DD dates") from None
            day = date.fromisoformat(item).toordinal()  # type: ignore[arg-type]
            cache[item] = day  # type: ignore[index]
        out[i] = day
    return out


def _bool_vector(values: object, name: str, expected_len: int) -> np.ndarray:
    if isinstance(values, np.ndarray) and not isinstance(values, np.ma.MaskedArray):
        if values.ndim != 1 or values.dtype != np.bool_:
            raise ValueError(f"{name} must be a 1D boolean vector")
        arr = np.ascontiguousarray(values, dtype=np.bool_)
    elif isinstance(values, Sequence) and not isinstance(values, _NON_SEQUENCE_TYPES):
        if any(not isinstance(v, (bool, np.bool_)) for v in values):
            raise ValueError(f"{name} must contain only booleans")
        arr = np.asarray(values, dtype=np.bool_)
    else:
        raise ValueError(f"{name} must be a 1D boolean vector")
    if arr.size != expected_len:
        raise ValueError(f"{name} must match length {expected_len}")
    return arr


def trailing_history_windows(
    source_dates: DateAxis,
    decision_dates: DateAxis,
    *,
    window: int,
    lag: int,
    eligible: BoolVector | None = None,
    era_reset: BoolVector | None = None,
) -> HistoryWindows:
    """Map ISO decision dates onto exact ``source_dates`` and return trailing history windows."""
    win = _positive_int(window, "window")
    gap = _positive_int(lag, "lag")
    if gap > _INT64_MAX_PY - (win - 1):
        raise ValueError("lag + window exceeds int64 range")

    src = _iso_dates(source_dates, "source_dates")
    dec = _iso_dates(decision_dates, "decision_dates")
    s, m = src.size, dec.size
    if s > 1 and not bool(np.all(src[1:] > src[:-1])):
        raise ValueError("source_dates must be strictly increasing")

    elig = None if eligible is None else _bool_vector(eligible, "eligible", s)
    reset = None if era_reset is None else _bool_vector(era_reset, "era_reset", s)

    if m == 0:
        return HistoryWindows(np.empty((0, win), np.int64), np.empty((0, win), np.bool_), np.empty(0, np.int64))
    if s == 0:
        raise ValueError("cannot map decision_dates onto an empty source_dates axis")

    pos = np.searchsorted(src, dec, side="left")
    if not bool(np.all((pos < s) & (src[np.minimum(pos, s - 1)] == dec))):
        raise ValueError("decision_dates must match exact source_dates")

    offsets = np.arange(-gap - win + 1, -gap + 1, dtype=np.int64)
    indices = pos[:, None] + offsets[None, :]
    if reset is None:
        valid = indices >= 0
    else:
        floor = np.maximum.accumulate(np.where(reset, np.arange(s, dtype=np.int64), 0))
        valid = indices >= floor[pos][:, None]

    indices[~valid] = 0
    if elig is not None:
        elig_hit = elig[indices]
        if not bool(elig_hit.all()):
            valid &= elig_hit
            indices[~valid] = 0
    return HistoryWindows(indices=indices, valid=valid, decision_index=pos)
