"""Causal as-of full-size top-of-book execution matching in exact int64 units."""

from __future__ import annotations

from collections.abc import Sequence
from dataclasses import dataclass
from enum import IntEnum

import numpy as np

__all__ = ["MatchStatus", "QuoteMatches", "TopOfBook"]

IntVector = np.ndarray | Sequence[int]

_INT64_MIN = np.int64(np.iinfo(np.int64).min)
_INT64_MAX = np.int64(np.iinfo(np.int64).max)


class MatchStatus(IntEnum):
    """Causal matching outcome in strict precedence order."""

    MATCHED = 0
    MISSING = 1
    STALE = 2
    AMBIGUOUS = 3
    INVALID = 4
    DEPTH = 5
    LIMIT = 6


@dataclass(frozen=True)
class QuoteMatches:
    """As-of match results aligned 1:1 with query vectors.

    ``price`` is the positive integer touch price only when ``status == MatchStatus.MATCHED``
    and ``-1`` otherwise; ``quote_ns`` and ``age_ns`` are ``-1`` only for ``MISSING``;
    ``available_shares`` is displayed touch shares on valid fresh books and ``0`` otherwise.
    """

    status: np.ndarray
    price: np.ndarray
    quote_ns: np.ndarray
    age_ns: np.ndarray
    available_shares: np.ndarray

    @property
    def matched(self) -> np.ndarray:
        return self.status == MatchStatus.MATCHED


def _is_exact_int(value: object) -> bool:
    if isinstance(value, bool):
        return False
    if isinstance(value, int):
        return True
    return isinstance(value, np.generic) and value.dtype.kind in ("i", "u")


def _int64_vector(values: object, name: str) -> np.ndarray:
    if isinstance(values, (str, bytes, bytearray, memoryview, np.ma.MaskedArray)):
        raise ValueError(f"{name} must be a 1D integer vector")
    if isinstance(values, Sequence) and not isinstance(values, np.ndarray):
        if not values:
            return np.empty(0, dtype=np.int64)
        if any(not _is_exact_int(v) or not int(_INT64_MIN) <= int(v) <= int(_INT64_MAX) for v in values):
            raise ValueError(f"{name} must contain exact int64 integers")
        return np.asarray(values, dtype=np.int64)
    arr = values if isinstance(values, np.ndarray) else np.asarray(values)
    if arr.ndim != 1 or arr.dtype.kind not in ("i", "u"):
        raise ValueError(f"{name} must be a 1D integer vector")
    if arr.size and (
        (arr.dtype.kind == "u" and arr.dtype.itemsize >= 8 and int(arr.max()) > int(_INT64_MAX))
        or (
            arr.dtype.kind == "i"
            and arr.dtype.itemsize > 8
            and (int(arr.min()) < int(_INT64_MIN) or int(arr.max()) > int(_INT64_MAX))
        )
    ):
        raise ValueError(f"{name} values must fit in int64")
    return np.ascontiguousarray(arr, dtype=np.int64)


def _int64_bound(value: object, name: str, *, length: int, minimum: int) -> int | np.ndarray:
    if _is_exact_int(value):
        scalar = int(value)  # type: ignore[arg-type]
        if not minimum <= scalar <= int(_INT64_MAX):
            raise ValueError(f"{name} out of range")
        return scalar
    vec = _int64_vector(value, name)
    if vec.size != length or (vec.size and (vec < minimum).any()):
        raise ValueError(f"{name} must match length {length} with entries >= {minimum}")
    return vec


def _scale_shares(sizes: np.ndarray, scale: int | np.ndarray, name: str) -> np.ndarray:
    if not sizes.size or (isinstance(scale, int) and scale == 1):
        return sizes
    factor = np.int64(scale) if isinstance(scale, int) else scale
    max_ok = _INT64_MAX // factor
    min_ok = -max_ok - ((_INT64_MAX % factor + 1) // factor)
    if ((sizes > max_ok) | (sizes < min_ok)).any():
        raise ValueError(f"{name} * shares_per_unit overflows int64")
    return sizes * factor


@dataclass(frozen=True)
class TopOfBook:
    """Sorted single-instrument top-of-book index for causal as-of execution matching."""

    timestamp_ns: np.ndarray
    bid_price: np.ndarray
    ask_price: np.ndarray
    bid_shares: np.ndarray
    ask_shares: np.ndarray
    ambiguous: np.ndarray
    valid: np.ndarray

    @classmethod
    def from_quotes(
        cls,
        timestamp_ns: IntVector,
        bid_price: IntVector,
        ask_price: IntVector,
        bid_size: IntVector,
        ask_size: IntVector,
        *,
        shares_per_unit: int | IntVector,
    ) -> TopOfBook:
        """Index raw quote columns using nonnegative int64 ns, integer prices, and explicit lot units."""
        ts, bid_px, ask_px, bid_sz, ask_sz = (
            _int64_vector(v, k)
            for k, v in (
                ("timestamp_ns", timestamp_ns),
                ("bid_price", bid_price),
                ("ask_price", ask_price),
                ("bid_size", bid_size),
                ("ask_size", ask_size),
            )
        )
        n = ts.size
        if any(arr.size != n for arr in (bid_px, ask_px, bid_sz, ask_sz)):
            raise ValueError("quote vectors must have the same length")
        if n and (ts < 0).any():
            raise ValueError("timestamp_ns must be nonnegative exchange nanoseconds")
        scale = _int64_bound(shares_per_unit, "shares_per_unit", length=n, minimum=1)
        if n == 0:
            z, b = np.empty(0, dtype=np.int64), np.empty(0, dtype=np.bool_)
            z.setflags(write=False)
            b.setflags(write=False)
            return cls(z, z, z, z, z, b, b)

        bid_sh, ask_sh = _scale_shares(bid_sz, scale, "bid_size"), _scale_shares(ask_sz, scale, "ask_size")
        ordered = n <= 1 or bool(np.all(ts[1:] >= ts[:-1]))
        if not ordered:
            order = np.argsort(ts, kind="quicksort")
            ts, bid_px, ask_px, bid_sh, ask_sh = ts[order], bid_px[order], ask_px[order], bid_sh[order], ask_sh[order]

        first = np.ones(n, dtype=np.bool_)
        first[1:] = ts[1:] != ts[:-1]
        if first.all():
            ambiguous = np.zeros(n, dtype=np.bool_)
            if ordered:
                ts, bid_px, ask_px = ts.copy(), bid_px.copy(), ask_px.copy()
                bid_sh = bid_sh.copy() if bid_sh is bid_sz else bid_sh
                ask_sh = ask_sh.copy() if ask_sh is ask_sz else ask_sh
        else:
            starts = np.flatnonzero(first)
            diff = (
                (bid_px[1:] != bid_px[:-1])
                | (ask_px[1:] != ask_px[:-1])
                | (bid_sh[1:] != bid_sh[:-1])
                | (ask_sh[1:] != ask_sh[:-1])
            ) & ~first[1:]
            ambiguous = np.zeros(starts.size, dtype=np.bool_)
            if diff.any():
                ambiguous[np.searchsorted(starts, np.flatnonzero(diff) + 1, side="right") - 1] = True
            ts, bid_px, ask_px = ts[starts], bid_px[starts], ask_px[starts]
            bid_sh, ask_sh = bid_sh[starts], ask_sh[starts]
            if ambiguous.any():
                bid_px[ambiguous] = ask_px[ambiguous] = bid_sh[ambiguous] = ask_sh[ambiguous] = 0

        valid = (~ambiguous) & (bid_px > 0) & (ask_px > bid_px) & (bid_sh > 0) & (ask_sh > 0)
        arrays = (ts, bid_px, ask_px, bid_sh, ask_sh, ambiguous, valid)
        for arr in arrays:
            arr.setflags(write=False)
        return cls(*arrays)

    def match(
        self,
        target_ns: IntVector,
        signed_shares: IntVector,
        *,
        max_age_ns: int | IntVector,
        limit_price: IntVector | None = None,
    ) -> QuoteMatches:
        """Match signed whole-share orders (+ buy at ask, - sell at bid) as of ``target_ns`` inclusive."""
        t, q = _int64_vector(target_ns, "target_ns"), _int64_vector(signed_shares, "signed_shares")
        m = t.size
        if q.size != m:
            raise ValueError("target_ns and signed_shares must have the same length")
        if m and (t < 0).any():
            raise ValueError("target_ns must be nonnegative exchange nanoseconds")
        if m and ((q == 0).any() or (q == _INT64_MIN).any()):
            raise ValueError("signed_shares must be nonzero signed whole shares within int64 range")
        max_age = _int64_bound(max_age_ns, "max_age_ns", length=m, minimum=0)

        lim = None if limit_price is None else _int64_vector(limit_price, "limit_price")
        if lim is not None and (lim.size != m or (m and (lim <= 0).any())):
            raise ValueError("limit_price must match target_ns length with positive integer prices")

        if m == 0 or self.timestamp_ns.size == 0:
            return QuoteMatches(
                np.full(m, MatchStatus.MISSING, dtype=np.uint8),
                np.full(m, -1, dtype=np.int64),
                np.full(m, -1, dtype=np.int64),
                np.full(m, -1, dtype=np.int64),
                np.zeros(m, dtype=np.int64),
            )

        idx = np.searchsorted(self.timestamp_ns, t, side="right") - 1
        found = idx >= 0
        safe = np.maximum(idx, 0)
        qts = np.where(found, self.timestamp_ns[safe], -1)
        age = np.where(found, t - self.timestamp_ns[safe], -1)
        fresh = found & (age <= max_age)
        ambig = fresh & self.ambiguous[safe]
        ok_book = fresh & self.valid[safe]
        is_buy = q > 0
        avail = np.where(ok_book, np.where(is_buy, self.ask_shares[safe], self.bid_shares[safe]), 0)
        has_depth = ok_book & (avail >= np.abs(q))
        side_px = np.where(is_buy, self.ask_price[safe], self.bid_price[safe])
        in_limit = has_depth if lim is None else has_depth & np.where(is_buy, side_px <= lim, side_px >= lim)

        status = np.full(m, MatchStatus.MISSING, dtype=np.uint8)
        status[found & ~fresh] = MatchStatus.STALE
        status[ambig] = MatchStatus.AMBIGUOUS
        status[fresh & ~ambig & ~ok_book] = MatchStatus.INVALID
        status[ok_book & ~has_depth] = MatchStatus.DEPTH
        status[has_depth & ~in_limit] = MatchStatus.LIMIT
        status[in_limit] = MatchStatus.MATCHED
        return QuoteMatches(status, np.where(in_limit, side_px, -1), qts, age, avail)
