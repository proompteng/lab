"""Causal strictly-prior top-of-book at-touch trade print classification in exact int64 units."""

from __future__ import annotations

from collections.abc import Sequence
from enum import IntEnum

import numpy as np

from .quotes import IntVector, TopOfBook, _int64_bound, _int64_vector

__all__ = ["PrintClass", "classify_prints"]

_ALLOWED_CONDITIONS: frozenset[str] = frozenset((" ", "@", "F", "I"))
_NON_SEQUENCE_TYPES = (str, bytes, bytearray, memoryview, range)


class PrintClass(IntEnum):
    """At-touch trade classification against the latest strictly earlier top-of-book quote.

    Classifies trade price position relative to the selected quote only; does not infer
    true buyer or seller initiation. Precedence applies from highest exclusion code (9)
    down to at-touch/inside outcomes (-1, 0, +1).
    """

    AT_BID = -1
    INSIDE = 0
    AT_ASK = 1
    OUTSIDE = 2
    INVALID = 3
    AMBIGUOUS = 4
    STALE = 5
    MISSING = 6
    CONDITION = 7
    NONPOSITIVE = 8
    CUTOFF = 9


def _validate_book(book: object) -> TopOfBook:
    if not isinstance(book, TopOfBook):
        raise ValueError("book must be a TopOfBook")
    int_fields = (book.timestamp_ns, book.bid_price, book.ask_price, book.bid_shares, book.ask_shares)
    bool_fields = (book.ambiguous, book.valid)
    if any(
        not isinstance(arr, np.ndarray) or isinstance(arr, np.ma.MaskedArray) or arr.ndim != 1
        for arr in (*int_fields, *bool_fields)
    ):
        raise ValueError("book fields must be 1D numpy arrays")
    n = book.timestamp_ns.size
    if any(arr.size != n for arr in (*int_fields[1:], *bool_fields)):
        raise ValueError("book fields must have the same length")
    if any(arr.dtype != np.int64 for arr in int_fields) or any(arr.dtype != np.bool_ for arr in bool_fields):
        raise ValueError("book fields have invalid dtypes")
    return book


def _validate_conditions(conditions: object, length: int) -> np.ndarray:
    if isinstance(conditions, np.ndarray):
        if isinstance(conditions, np.ma.MaskedArray) or conditions.ndim != 1 or conditions.dtype != object:
            raise ValueError("conditions must be a 1D sequence of code sequences")
        seq: Sequence[object] | np.ndarray = conditions
    elif isinstance(conditions, Sequence) and not isinstance(conditions, _NON_SEQUENCE_TYPES):
        seq = conditions
    else:
        raise ValueError("conditions must be a 1D sequence of code sequences")

    if len(seq) != length:
        raise ValueError("trade vectors and conditions must have the same length")

    buf = bytearray(length)
    allowed = _ALLOWED_CONDITIONS
    for i, entry in enumerate(seq):
        entry_type = type(entry)
        if entry_type is list or entry_type is tuple:
            pass
        elif entry_type is np.ndarray:
            if entry.ndim != 1 or entry.dtype.kind not in ("O", "U", "T"):
                raise ValueError("each trade condition entry must be a 1D sequence of single-character strings")
            entry = entry.tolist()
        elif isinstance(entry, np.ndarray):
            if isinstance(entry, np.ma.MaskedArray) or entry.ndim != 1 or entry.dtype.kind not in ("O", "U", "T"):
                raise ValueError("each trade condition entry must be a 1D sequence of single-character strings")
            entry = entry.tolist()
        elif isinstance(entry, Sequence) and not isinstance(entry, _NON_SEQUENCE_TYPES):
            pass
        else:
            raise ValueError("each trade condition entry must be a 1D sequence of single-character strings")

        if not entry:
            continue

        ok = 1
        for code in entry:
            if type(code) is str:
                if code not in allowed:
                    if len(code) != 1:
                        raise ValueError("condition codes must be single-character strings")
                    ok = 0
            else:
                if not isinstance(code, str) or len(code) != 1:
                    raise ValueError("condition codes must be single-character strings")
                if code not in allowed:
                    ok = 0
        if ok:
            buf[i] = 1

    return np.frombuffer(buf, dtype=np.bool_)


def _classify_eligible(
    book: TopOfBook,
    t: np.ndarray,
    px: np.ndarray,
    max_age: np.int64 | np.ndarray,
) -> np.ndarray:
    idx = np.searchsorted(book.timestamp_ns, t, side="left") - 1
    found = idx >= 0
    safe = np.maximum(idx, 0)
    age = t - book.timestamp_ns[safe]
    fresh = found & (age <= max_age)
    ambig = fresh & book.ambiguous[safe]
    valid = fresh & (~ambig) & book.valid[safe]
    bp = book.bid_price[safe]
    ap = book.ask_price[safe]

    res = np.full(t.size, PrintClass.MISSING, dtype=np.int8)
    res[found & ~fresh] = PrintClass.STALE
    res[ambig] = PrintClass.AMBIGUOUS
    res[fresh & ~ambig & ~valid] = PrintClass.INVALID
    res[valid] = PrintClass.INSIDE
    res[valid & ((px < bp) | (px > ap))] = PrintClass.OUTSIDE
    res[valid & (px == ap)] = PrintClass.AT_ASK
    res[valid & (px == bp)] = PrintClass.AT_BID
    return res


def classify_prints(
    book: TopOfBook,
    timestamp_ns: IntVector,
    price: IntVector,
    shares: IntVector,
    conditions: Sequence[Sequence[str] | np.ndarray] | np.ndarray,
    *,
    end_ns: int | IntVector,
    max_age_ns: int | IntVector,
) -> np.ndarray:
    """Classify trades against the latest unique quote timestamp strictly before each trade.

    Returns a 1D ``np.int8`` array aligned with the input trades using :class:`PrintClass`
    codes in strict precedence order: 9 (at/beyond ``end_ns``), 8 (nonpositive price or
    shares), 7 (empty or disallowed condition codes), 6 (no strictly earlier quote),
    5 (quote age > ``max_age_ns``), 4 (ambiguous quote), 3 (invalid quote), 2 (price
    outside ``[bid_price, ask_price]``), 0 (strictly inside), +1 (at ask), -1 (at bid).
    """
    _validate_book(book)
    t = _int64_vector(timestamp_ns, "timestamp_ns")
    px = _int64_vector(price, "price")
    sh = _int64_vector(shares, "shares")
    m = t.size
    if px.size != m or sh.size != m:
        raise ValueError("timestamp_ns, price, and shares must have the same length")
    if m and (t < 0).any():
        raise ValueError("timestamp_ns must be nonnegative exchange nanoseconds")

    end = _int64_bound(end_ns, "end_ns", length=m, minimum=0)
    max_age = _int64_bound(max_age_ns, "max_age_ns", length=m, minimum=0)
    cond_ok = _validate_conditions(conditions, m)

    if m == 0:
        return np.empty(0, dtype=np.int8)

    end_bound = np.int64(end) if isinstance(end, int) else end
    max_age_bound = np.int64(max_age) if isinstance(max_age, int) else max_age

    at_cutoff = t >= end_bound
    bad_trade = (px <= 0) | (sh <= 0)
    elig = (~at_cutoff) & (~bad_trade) & cond_ok

    if bool(elig.all()):
        if book.timestamp_ns.size == 0:
            return np.full(m, PrintClass.MISSING, dtype=np.int8)
        return _classify_eligible(book, t, px, max_age_bound)

    out = np.full(m, PrintClass.CONDITION, dtype=np.int8)
    out[bad_trade] = PrintClass.NONPOSITIVE
    out[at_cutoff] = PrintClass.CUTOFF
    if not elig.any():
        return out
    if book.timestamp_ns.size == 0:
        out[elig] = PrintClass.MISSING
        return out

    elig_idx = np.flatnonzero(elig)
    elig_age = max_age_bound if isinstance(max_age_bound, np.int64) else max_age_bound[elig_idx]
    out[elig_idx] = _classify_eligible(book, t[elig_idx], px[elig_idx], elig_age)
    return out
