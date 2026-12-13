"""Causal date-aligned trailing history windows with contiguous era resets.

Maps scored decision dates onto exact source calendar dates and returns safe
``int64`` index and ``bool`` validity arrays for the trailing scheduled window
``[t - lag - window + 1 .. t - lag]`` in trading sessions.

Offline era-pooled label example (independent per era, never indexing future rows)::

    import numpy as np
    from bayn_research.intraday.history import trailing_history_windows

    windows = trailing_history_windows(
        source_dates,
        decision_dates,
        window=120,
        lag=2,
        source_eras=source_eras,
        decision_eras=decision_eras,
        eligible=source_eligible,
    )
    # Invalid slots hold safe index 0 (never -1) and are excluded via windows.valid.
    pooled = labels[windows.indices]
    mask = windows.valid & np.isfinite(pooled)
    count = mask.sum(axis=1)
    era_pooled_mean = np.divide(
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
from .quotes import _INT64_MAX_PY, _INT64_MIN_PY, _int64_vector, _is_exact_int

__all__ = ["HistoryWindows", "trailing_history_windows"]

DateAxis = np.ndarray | Sequence[str] | Sequence[int]
EraAxis = np.ndarray | Sequence[int] | Sequence[str]
BoolVector = np.ndarray | Sequence[bool]

_EPOCH_ORDINAL = date(1970, 1, 1).toordinal()
_MIN_ISO_DAY = date.min.toordinal() - _EPOCH_ORDINAL
_MAX_ISO_DAY = date.max.toordinal() - _EPOCH_ORDINAL
_NON_SEQUENCE_TYPES = (str, bytes, bytearray, memoryview)
_DIRECT_TABLE_MAX_SPAN = 262_144


@dataclass(frozen=True)
class HistoryWindows:
    """Safe trailing scheduled history indices and validity mask aligned 1:1 with decisions.

    ``indices`` has shape ``(M, W)`` and dtype ``int64``, storing chronological positions
    ``t - lag - W + 1 .. t - lag`` in ``source_dates``. Missing, out-of-era, or ineligible
    slots remain uncompacted holes with ``valid[i, k] == False`` and safe index ``0``
    (never ``-1``); callers must filter or mask with ``valid``.
    ``decision_index`` has shape ``(M,)`` and dtype ``int64``, storing each decision's exact
    position on the scheduled calendar (``source_dates`` when ``calendar_dates`` is omitted,
    otherwise ``calendar_dates``).
    """

    indices: np.ndarray
    valid: np.ndarray
    decision_index: np.ndarray

    @property
    def counts(self) -> np.ndarray:
        """Number of valid history positions per decision row, shape ``(M,)``."""
        return self.valid.sum(axis=1, dtype=np.int64)


def _positive_int(value: object, name: str) -> int:
    if not _is_exact_int(value):
        raise ValueError(f"{name} must be a positive integer")
    scalar = int(value)  # type: ignore[arg-type]
    if not 1 <= scalar <= _INT64_MAX_PY:
        raise ValueError(f"{name} must be in [1, {_INT64_MAX_PY}]")
    return scalar


def _parse_iso_sequence(values: Sequence[object], name: str) -> np.ndarray:
    cache: dict[str, int] = {}
    out = np.empty(len(values), dtype=np.int64)
    for i, item in enumerate(values):
        if not isinstance(item, str):
            raise ValueError(f"{name} must contain canonical YYYY-MM-DD strings")
        day = cache.get(item)
        if day is None:
            try:
                session_date(item)
            except ValueError:
                raise ValueError(f"{name} must contain canonical YYYY-MM-DD dates") from None
            day = date.fromisoformat(item).toordinal() - _EPOCH_ORDINAL
            cache[item] = day
        out[i] = day
    return out


def _int_day_keys(values: object, name: str) -> np.ndarray:
    arr = _int64_vector(values, name)
    if arr.size and int(arr.min()) == _INT64_MIN_PY:
        raise ValueError(f"{name} must not contain int64 min sentinel")
    return arr


def _date_keys(values: object, name: str) -> tuple[np.ndarray, str]:
    if isinstance(values, (*_NON_SEQUENCE_TYPES, np.ma.MaskedArray)):
        raise ValueError(f"{name} must be a 1D date or integer day-key axis")
    if isinstance(values, np.ndarray):
        if values.ndim != 1:
            raise ValueError(f"{name} must be a 1D date or integer day-key axis")
        kind = values.dtype.kind
        if kind in ("i", "u"):
            return _int_day_keys(values, name), "int"
        if kind == "M":
            if np.datetime_data(values.dtype) != ("D", 1):
                raise ValueError(f"{name} datetime64 values must have unit 'D'")
            if values.size and bool(np.isnat(values).any()):
                raise ValueError(f"{name} must not contain NaT")
            days = np.ascontiguousarray(values, dtype=np.dtype("datetime64[D]")).view(np.int64)
            return days, "date"
        if kind == "U":
            if values.size == 0:
                return np.empty(0, dtype=np.int64), "date"
            try:
                dt = values.astype("datetime64[D]")
            except ValueError:
                raise ValueError(f"{name} must contain canonical YYYY-MM-DD dates") from None
            if bool(np.isnat(dt).any()):
                raise ValueError(f"{name} must contain canonical YYYY-MM-DD dates")
            days = np.ascontiguousarray(dt, dtype=np.dtype("datetime64[D]")).view(np.int64)
            if (
                int(days.min()) < _MIN_ISO_DAY
                or int(days.max()) > _MAX_ISO_DAY
                or not np.array_equal(dt.astype(str), values)
            ):
                raise ValueError(f"{name} must contain canonical YYYY-MM-DD dates")
            return days, "date"
        if kind == "T":
            if values.size == 0:
                return np.empty(0, dtype=np.int64), "date"
            return _parse_iso_sequence(values.tolist(), name), "date"
        if kind == "O":
            if values.size == 0:
                raise ValueError(f"{name} object array must be non-empty")
            seq = values.tolist()
            if isinstance(seq[0], str):
                return _parse_iso_sequence(seq, name), "date"
            if _is_exact_int(seq[0]):
                return _int_day_keys(seq, name), "int"
            raise ValueError(f"{name} must contain canonical YYYY-MM-DD strings or exact integers")
        raise ValueError(f"{name} must be a 1D date or integer day-key axis")
    if isinstance(values, Sequence):
        if len(values) == 0:
            if isinstance(values, range):
                return np.empty(0, dtype=np.int64), "int"
            return np.empty(0, dtype=np.int64), "empty"
        first = values[0]
        if isinstance(first, str):
            return _parse_iso_sequence(values, name), "date"
        if _is_exact_int(first):
            return _int_day_keys(values, name), "int"
        raise ValueError(f"{name} must contain canonical YYYY-MM-DD strings or exact integers")
    raise ValueError(f"{name} must be a 1D date or integer day-key axis")


def _bool_vector(values: object, name: str, expected_len: int) -> np.ndarray:
    if isinstance(values, (*_NON_SEQUENCE_TYPES, range, np.ma.MaskedArray)):
        raise ValueError(f"{name} must be a 1D boolean vector")
    if isinstance(values, np.ndarray):
        if values.ndim != 1 or values.dtype != np.bool_:
            raise ValueError(f"{name} must be a 1D boolean vector")
        arr = np.ascontiguousarray(values, dtype=np.bool_)
    elif isinstance(values, Sequence):
        if any(not isinstance(v, (bool, np.bool_)) for v in values):
            raise ValueError(f"{name} must contain only booleans")
        arr = np.asarray(values, dtype=np.bool_)
    else:
        raise ValueError(f"{name} must be a 1D boolean vector")
    if arr.size != expected_len:
        raise ValueError(f"{name} must match length {expected_len}")
    return arr


def _string_era_array(values: Sequence[object], name: str) -> np.ndarray:
    if any(not isinstance(v, str) or not v.strip() or "\x00" in v for v in values):
        raise ValueError(f"{name} string labels must be non-empty without NUL bytes")
    return np.asarray(values, dtype=str)


def _era_vector(values: object, name: str, expected_len: int) -> tuple[np.ndarray, str]:
    if isinstance(values, (*_NON_SEQUENCE_TYPES, np.ma.MaskedArray)):
        raise ValueError(f"{name} must be a 1D integer or string era axis")
    if isinstance(values, np.ndarray):
        if values.ndim != 1 or values.size != expected_len:
            raise ValueError(f"{name} must be a 1D era axis of length {expected_len}")
        kind = values.dtype.kind
        if kind in ("i", "u"):
            return _int64_vector(values, name), "int"
        if kind == "U":
            return np.ascontiguousarray(values), "str"
        if kind == "T":
            if values.size == 0:
                return np.empty(0, dtype="U1"), "str"
            return _string_era_array(values.tolist(), name), "str"
        if kind == "O":
            if values.size == 0:
                raise ValueError(f"{name} object array must be non-empty")
            seq = values.tolist()
            if isinstance(seq[0], str):
                return _string_era_array(seq, name), "str"
            if _is_exact_int(seq[0]):
                return _int64_vector(seq, name), "int"
            raise ValueError(f"{name} must contain exact integers or non-empty strings")
        raise ValueError(f"{name} must be a 1D integer or string era axis")
    if isinstance(values, Sequence):
        if len(values) != expected_len:
            raise ValueError(f"{name} must match length {expected_len}")
        if expected_len == 0:
            if isinstance(values, range):
                return np.empty(0, dtype=np.int64), "int"
            return np.empty(0, dtype=np.int64), "empty"
        first = values[0]
        if isinstance(first, str):
            return _string_era_array(values, name), "str"
        if _is_exact_int(first):
            return _int64_vector(values, name), "int"
        raise ValueError(f"{name} must contain exact integers or non-empty strings")
    raise ValueError(f"{name} must be a 1D integer or string era axis")


def _exact_lookup_sorted(sorted_keys: np.ndarray, query_keys: np.ndarray, message: str) -> np.ndarray:
    n = sorted_keys.size
    if query_keys.size == 0:
        return np.empty(0, dtype=np.int64)
    if n == 0:
        raise ValueError(message)
    pos = np.searchsorted(sorted_keys, query_keys, side="left")
    safe = np.minimum(pos, n - 1)
    if not bool(np.all((pos < n) & (sorted_keys[safe] == query_keys))):
        raise ValueError(message)
    return pos


def _map_decision_eras(
    dec_eras: np.ndarray,
    dec_kind: str,
    run_labels: np.ndarray,
    src_kind: str,
) -> np.ndarray:
    num_eras = run_labels.size
    m = dec_eras.size
    if m == 0:
        return np.empty(0, dtype=np.int64)
    if num_eras == 0:
        raise ValueError("decision_eras contains an unknown era")
    if src_kind == "int":
        if bool(np.array_equal(run_labels, np.arange(num_eras, dtype=np.int64))):
            if int(dec_eras.min()) < 0 or int(dec_eras.max()) >= num_eras:
                raise ValueError("decision_eras contains an unknown era")
            return dec_eras
        order = np.argsort(run_labels, kind="mergesort")
        sorted_labels = run_labels[order]
        pos = _exact_lookup_sorted(sorted_labels, dec_eras, "decision_eras contains an unknown era")
        return order[pos]
    assert dec_kind == "str"
    lookup = {label: idx for idx, label in enumerate(run_labels.tolist())}
    try:
        return np.array([lookup[label] for label in dec_eras.tolist()], dtype=np.int64)
    except KeyError:
        raise ValueError("decision_eras contains an unknown era") from None


def _era_groups(dec_era_ord: np.ndarray, num_eras: int) -> list[tuple[int, np.ndarray | None]]:
    if dec_era_ord.size == 0:
        return []
    first = int(dec_era_ord[0])
    if bool(np.all(dec_era_ord == first)):
        return [(first, None)]
    if num_eras <= 8:
        groups: list[tuple[int, np.ndarray | None]] = []
        for era_ord in range(num_eras):
            q_idx = np.flatnonzero(dec_era_ord == era_ord)
            if q_idx.size:
                groups.append((era_ord, q_idx))
        return groups
    order = np.argsort(dec_era_ord, kind="mergesort")
    sorted_ord = dec_era_ord[order]
    cuts = np.flatnonzero(sorted_ord[1:] != sorted_ord[:-1]) + 1
    starts = np.concatenate(([0], cuts))
    ends = np.concatenate((cuts, [sorted_ord.size]))
    return [(int(sorted_ord[s]), order[s:e]) for s, e in zip(starts.tolist(), ends.tolist(), strict=True)]


def _validate_runs(
    src_keys: np.ndarray,
    source_eras: EraAxis | None,
) -> tuple[np.ndarray, np.ndarray, np.ndarray, str]:
    s = src_keys.size
    if source_eras is None:
        if s > 1 and not bool(np.all(src_keys[1:] > src_keys[:-1])):
            raise ValueError("source_dates must be strictly increasing")
        if s == 0:
            return np.empty(0, dtype=np.int64), np.empty(0, dtype=np.int64), np.empty(0, dtype=np.int64), "empty"
        return np.array([0], dtype=np.int64), np.array([s], dtype=np.int64), np.array([0], dtype=np.int64), "int"

    era_arr, era_kind = _era_vector(source_eras, "source_eras", s)
    if s == 0:
        return np.empty(0, dtype=np.int64), np.empty(0, dtype=np.int64), era_arr, era_kind

    splits = np.flatnonzero(era_arr[1:] != era_arr[:-1]) + 1
    run_starts = np.concatenate(([0], splits))
    run_ends = np.concatenate((splits, [s]))
    run_labels = era_arr[run_starts]
    label_list = run_labels.tolist()
    if era_kind == "str" and any(not isinstance(lbl, str) or not lbl.strip() or "\x00" in lbl for lbl in label_list):
        raise ValueError("source_eras string labels must be non-empty without NUL bytes")
    if len(set(label_list)) != len(label_list):
        raise ValueError("source_eras must form contiguous runs per era")
    if s > 1:
        same_era = era_arr[1:] == era_arr[:-1]
        if bool(np.any(same_era & (src_keys[1:] <= src_keys[:-1]))):
            raise ValueError("source_dates must be strictly increasing within each era")
    return run_starts, run_ends, run_labels, era_kind


def _empty_windows(win: int) -> HistoryWindows:
    return HistoryWindows(
        indices=np.empty((0, win), dtype=np.int64),
        valid=np.empty((0, win), dtype=np.bool_),
        decision_index=np.empty(0, dtype=np.int64),
    )


def _global_unique_lookup(src_keys: np.ndarray, query_keys: np.ndarray, missing_message: str) -> np.ndarray:
    s = src_keys.size
    if s > 1 and bool(np.all(src_keys[1:] > src_keys[:-1])):
        return _exact_lookup_sorted(src_keys, query_keys, missing_message)
    order = np.argsort(src_keys, kind="mergesort")
    sorted_keys = src_keys[order]
    if s > 1 and not bool(np.all(sorted_keys[1:] > sorted_keys[:-1])):
        raise ValueError("overlapping source_dates across eras require decision_eras")
    pos = _exact_lookup_sorted(sorted_keys, query_keys, missing_message)
    return order[pos]


def trailing_history_windows(
    source_dates: DateAxis,
    decision_dates: DateAxis,
    *,
    window: int,
    lag: int,
    source_eras: EraAxis | None = None,
    decision_eras: EraAxis | None = None,
    eligible: BoolVector | None = None,
    calendar_dates: DateAxis | None = None,
) -> HistoryWindows:
    """Map decision dates onto exact source dates and return trailing scheduled history windows.

    For each decision date ``D`` at scheduled session position ``t`` within its contiguous era,
    returns the ``window`` chronological positions ``[t - lag - window + 1 .. t - lag]`` in
    ``source_dates``. Missing, pre-era, or ineligible sessions remain uncompacted holes with
    ``valid == False`` and safe index ``0`` (never ``-1``).

    Args:
        source_dates: 1D date axis (ISO ``YYYY-MM-DD`` strings, ``datetime64[D]``, or exact
            ``int64`` day keys), strictly increasing within each contiguous era.
        decision_dates: 1D query date axis in the same representation as ``source_dates``.
            May contain duplicates or arbitrary query order; every date must match an exact
            scheduled session without rounding.
        window: Number of trailing scheduled trading sessions per decision (``>= 1``).
        lag: Causal gap in trading sessions before each decision (``>= 1``; e.g., ``window=120``
            and ``lag=2`` selects ``t - 121`` through ``t - 2``).
        source_eras: Optional 1D contiguous era IDs (exact ints or non-empty strings) aligned
            with ``source_dates``. History resets at every era boundary.
        decision_eras: Optional 1D era IDs aligned with ``decision_dates``. Required when
            ``source_eras`` has overlapping dates across eras or when ``calendar_dates`` has
            unobserved decision dates across multiple eras; rejected if ``source_eras`` is omitted.
        eligible: Optional 1D strict boolean vector aligned with ``source_dates``. Ineligible
            source sessions remain holes in the returned window without compacting.
        calendar_dates: Optional 1D strictly increasing scheduled trading calendar when
            ``source_dates`` omits missing observations or decisions fall on unobserved scheduled
            sessions. Both ``source_dates`` and ``decision_dates`` must be exact members.

    Returns:
        :class:`HistoryWindows` containing safe ``indices`` ``(M, W)``, ``valid`` ``(M, W)``,
        and ``decision_index`` ``(M,)``.
    """
    win = _positive_int(window, "window")
    gap = _positive_int(lag, "lag")
    if gap > _INT64_MAX_PY - (win - 1):
        raise ValueError("lag + window exceeds int64 range")

    src_keys, src_kind = _date_keys(source_dates, "source_dates")
    dec_keys, dec_kind = _date_keys(decision_dates, "decision_dates")
    cal_keys: np.ndarray | None = None
    cal_kind = "empty"
    if calendar_dates is not None:
        cal_keys, cal_kind = _date_keys(calendar_dates, "calendar_dates")
        if cal_keys.size == 0:
            raise ValueError("calendar_dates must be non-empty")
        if cal_keys.size > 1 and not bool(np.all(cal_keys[1:] > cal_keys[:-1])):
            raise ValueError("calendar_dates must be strictly increasing")

    kinds = {k for k in (src_kind, dec_kind, cal_kind) if k != "empty"}
    if len(kinds) > 1:
        raise ValueError("date axes must share one date representation")

    s, m = src_keys.size, dec_keys.size
    elig = None if eligible is None else _bool_vector(eligible, "eligible", s)

    if decision_eras is not None and source_eras is None:
        raise ValueError("decision_eras requires source_eras")

    run_starts, run_ends, run_labels, era_kind = _validate_runs(src_keys, source_eras)
    num_eras = run_starts.size

    dec_era_ord: np.ndarray | None = None
    if decision_eras is not None:
        dec_era_arr, dec_era_kind = _era_vector(decision_eras, "decision_eras", m)
        if era_kind != "empty" and dec_era_kind != "empty" and era_kind != dec_era_kind:
            raise ValueError("source_eras and decision_eras must share one era representation")
        dec_era_ord = _map_decision_eras(dec_era_arr, dec_era_kind, run_labels, era_kind)

    if s == 0:
        if m > 0:
            raise ValueError("cannot map decision_dates onto an empty source_dates axis")
        return _empty_windows(win)

    if cal_keys is None:
        if m == 0:
            if num_eras > 1 and decision_eras is None:
                _global_unique_lookup(src_keys, dec_keys, "decision_dates must match exact source_dates")
            return _empty_windows(win)

        offsets = np.arange(-gap - win + 1, -gap + 1, dtype=np.int64)
        if num_eras == 1:
            pos = _exact_lookup_sorted(src_keys, dec_keys, "decision_dates must match exact source_dates")
            era_floor: np.ndarray | None = None
        elif dec_era_ord is None:
            pos = _global_unique_lookup(src_keys, dec_keys, "decision_dates must match exact source_dates")
            era_idx = np.searchsorted(run_starts, pos, side="right") - 1
            era_floor = run_starts[era_idx]
        else:
            pos = np.empty(m, dtype=np.int64)
            era_floor = np.empty(m, dtype=np.int64)
            for era_ord, q_idx in _era_groups(dec_era_ord, num_eras):
                s_e = int(run_starts[era_ord])
                e_e = int(run_ends[era_ord])
                q_keys = dec_keys if q_idx is None else dec_keys[q_idx]
                local = _exact_lookup_sorted(
                    src_keys[s_e:e_e], q_keys, "decision_dates must match exact source_dates in the requested era"
                )
                if q_idx is None:
                    pos[:] = s_e + local
                    era_floor[:] = s_e
                else:
                    pos[q_idx] = s_e + local
                    era_floor[q_idx] = s_e

        indices = pos[:, None] + offsets[None, :]
        valid = indices >= (0 if era_floor is None else era_floor[:, None])
        indices[~valid] = 0
        if elig is not None:
            elig_hit = elig[indices]
            if not bool(elig_hit.all()):
                valid &= elig_hit
                indices[~valid] = 0
        return HistoryWindows(indices=indices, valid=valid, decision_index=pos)

    src_cal = _exact_lookup_sorted(cal_keys, src_keys, "source_dates must match exact calendar_dates")
    dec_cal = _exact_lookup_sorted(cal_keys, dec_keys, "decision_dates must match exact calendar_dates")

    if num_eras == 1:
        dec_era_ord = np.zeros(m, dtype=np.int64)
    elif dec_era_ord is None:
        src_pos = _global_unique_lookup(
            src_keys,
            dec_keys,
            "decision_eras is required with multiple eras when decision_dates contains unobserved sessions",
        )
        dec_era_ord = np.searchsorted(run_starts, src_pos, side="right") - 1

    if m == 0:
        return _empty_windows(win)

    offsets = np.arange(-gap - win + 1, -gap + 1, dtype=np.int64)
    groups = _era_groups(dec_era_ord, num_eras)
    single_group = len(groups) == 1 and groups[0][1] is None
    indices = np.empty((0, win), dtype=np.int64) if single_group else np.zeros((m, win), dtype=np.int64)
    valid = np.empty((0, win), dtype=np.bool_) if single_group else np.zeros((m, win), dtype=np.bool_)
    for era_ord, q_idx in groups:
        s_e = int(run_starts[era_ord])
        e_e = int(run_ends[era_ord])
        era_src_cal = src_cal[s_e:e_e]
        q_dec_cal = dec_cal if q_idx is None else dec_cal[q_idx]
        raw_cal = q_dec_cal[:, None] + offsets[None, :]
        min_c = int(era_src_cal[0])
        max_c = int(era_src_cal[-1])
        span = max_c - min_c + 1
        if span <= _DIRECT_TABLE_MAX_SPAN:
            cal_to_src = np.full(span, -1, dtype=np.int64)
            src_ids = np.arange(s_e, e_e, dtype=np.int64)
            if elig is None:
                cal_to_src[era_src_cal - min_c] = src_ids
            else:
                era_elig = elig[s_e:e_e]
                cal_to_src[era_src_cal[era_elig] - min_c] = src_ids[era_elig]
            in_span = (raw_cal >= min_c) & (raw_cal <= max_c)
            raw_cal[~in_span] = min_c
            raw_cal -= min_c
            mapped = cal_to_src[raw_cal]
            del raw_cal
            hit = in_span & (mapped >= 0)
            mapped[~hit] = 0
        else:
            src_ids = np.arange(s_e, e_e, dtype=np.int64)
            if elig is not None:
                era_elig = elig[s_e:e_e]
                era_src_cal = era_src_cal[era_elig]
                src_ids = src_ids[era_elig]
            if era_src_cal.size == 0:
                if q_idx is None:
                    indices = np.zeros((m, win), dtype=np.int64)
                    valid = np.zeros((m, win), dtype=np.bool_)
                continue
            pos = np.searchsorted(era_src_cal, raw_cal, side="left")
            in_bounds = pos < era_src_cal.size
            safe_pos = np.where(in_bounds, pos, 0)
            hit = in_bounds & (era_src_cal[safe_pos] == raw_cal)
            mapped = np.where(hit, src_ids[safe_pos], 0)

        if q_idx is None:
            indices = mapped
            valid = hit
        else:
            indices[q_idx] = mapped
            valid[q_idx] = hit

    return HistoryWindows(indices=indices, valid=valid, decision_index=dec_cal)
