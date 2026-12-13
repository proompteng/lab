"""Causal as-of full-size top-of-book execution matching in exact int64 units."""

from __future__ import annotations

from collections.abc import Sequence
from dataclasses import dataclass
from enum import IntEnum

import numpy as np

__all__ = ["MatchStatus", "QuoteMatches", "TopOfBook"]

IntVector = np.ndarray | Sequence[int]

_INT64_MIN = np.iinfo(np.int64).min
_INT64_MAX = np.iinfo(np.int64).max


class MatchStatus(IntEnum):
    """Causal execution-matching outcome in strict precedence order."""

    MATCHED = 0
    MISSING = 1
    STALE = 2
    AMBIGUOUS = 3
    INVALID = 4
    DEPTH = 5
    LIMIT = 6


@dataclass(frozen=True, slots=True)
class QuoteMatches:
    """Vectorized as-of match outputs aligned 1:1 with caller query vectors.

    ``price`` holds the positive integer touch price only when ``status == MatchStatus.MATCHED``
    and ``-1`` for every unsupported status. ``quote_ns`` and ``age_ns`` are ``-1`` only for
    ``MatchStatus.MISSING``. ``available_shares`` holds displayed whole touch shares on the
    targeted side when the latest quote is fresh, unambiguous, and valid, and ``0`` otherwise.
    """

    status: np.ndarray
    price: np.ndarray
    quote_ns: np.ndarray
    age_ns: np.ndarray
    available_shares: np.ndarray

    @property
    def matched(self) -> np.ndarray:
        return self.status == MatchStatus.MATCHED

    def counts(self) -> dict[str, int]:
        tallies = np.bincount(self.status, minlength=len(MatchStatus))
        return {member.name: int(tallies[member]) for member in MatchStatus}

    def __len__(self) -> int:
        return int(self.status.size)


def _freeze(array: np.ndarray) -> np.ndarray:
    array.setflags(write=False)
    return array


def _int64_vector(values: object, name: str) -> np.ndarray:
    if isinstance(values, (str, bytes, bytearray, memoryview, np.ma.MaskedArray)):
        raise ValueError(f"{name} must be a 1D integer vector")
    if isinstance(values, np.ndarray):
        arr = values
    elif isinstance(values, Sequence):
        if not values:
            return np.empty(0, dtype=np.int64)
        if any(isinstance(v, (bool, np.bool_)) or not isinstance(v, (int, np.integer)) for v in values):
            raise ValueError(f"{name} must contain exact integers")
        try:
            arr = np.asarray(values, dtype=np.int64)
        except OverflowError as exc:
            raise ValueError(f"{name} values must fit in int64") from exc
    elif hasattr(values, "__array__"):
        arr = np.asarray(values)
    else:
        raise ValueError(f"{name} must be a 1D integer vector")
    if arr.ndim != 1 or not np.issubdtype(arr.dtype, np.integer):
        raise ValueError(f"{name} must be a 1D integer vector")
    if arr.dtype == np.uint64 and arr.size and int(arr.max()) > _INT64_MAX:
        raise ValueError(f"{name} values must fit in int64")
    return np.ascontiguousarray(arr, dtype=np.int64)


def _scalar_or_vector_int64(value: object, name: str, *, length: int, minimum: int) -> int | np.ndarray:
    if isinstance(value, (bool, np.bool_)):
        raise ValueError(f"{name} must be an exact integer or 1D integer vector")
    if isinstance(value, (int, np.integer)):
        scalar = int(value)
        if scalar < minimum or scalar > _INT64_MAX:
            raise ValueError(f"{name} must be in [{minimum}, {_INT64_MAX}]")
        return scalar
    vec = _int64_vector(value, name)
    if vec.size != length:
        raise ValueError(f"{name} length {vec.size} does not match expected length {length}")
    if vec.size and (vec < minimum).any():
        raise ValueError(f"{name} entries must be >= {minimum}")
    return vec


def _scale_shares(sizes: np.ndarray, scale: int | np.ndarray, name: str) -> np.ndarray:
    if not sizes.size:
        return np.empty(0, dtype=np.int64)
    if isinstance(scale, int):
        if scale == 1:
            return sizes
        max_ok = _INT64_MAX // scale
        min_ok = -max_ok - ((_INT64_MAX % scale + 1) // scale)
        if ((sizes > max_ok) | (sizes < min_ok)).any():
            raise ValueError(f"{name} * shares_per_unit overflows int64")
        return sizes * np.int64(scale)
    max_ok = _INT64_MAX // scale
    min_ok = -max_ok - ((_INT64_MAX % scale + 1) // scale)
    if ((sizes > max_ok) | (sizes < min_ok)).any():
        raise ValueError(f"{name} * shares_per_unit overflows int64")
    return sizes * scale


def _frozen_matches(
    status: np.ndarray,
    price: np.ndarray,
    quote_ns: np.ndarray,
    age_ns: np.ndarray,
    available_shares: np.ndarray,
) -> QuoteMatches:
    return QuoteMatches(
        status=_freeze(status),
        price=_freeze(price),
        quote_ns=_freeze(quote_ns),
        age_ns=_freeze(age_ns),
        available_shares=_freeze(available_shares),
    )


class TopOfBook:
    """Immutable sorted single-instrument top-of-book index for causal as-of matching.

    All timestamps are nonnegative ``int64`` exchange nanoseconds and all prices are exact
    integer price units. Raw ``bid_size`` and ``ask_size`` are converted to whole shares via the
    explicit caller-supplied ``shares_per_unit`` (scalar ``>= 1`` or per-row positive integer
    vector) with no time or ticker defaults.

    Identical timestamps whose normalized ``(bid_price, ask_price, bid_shares, ask_shares)`` rows
    all agree deduplicate cleanly; any disagreement at the same timestamp marks that timestamp
    ``AMBIGUOUS`` independent of row ordering. Invalid quotes (non-positive price/size or locked/
    crossed ``ask_price <= bid_price``) are retained so queries never silently rewind to an earlier
    observation.
    """

    __slots__ = (
        "_ambiguous",
        "_ask_price",
        "_ask_shares",
        "_bid_price",
        "_bid_shares",
        "_timestamp_ns",
        "_valid",
    )

    def __init__(
        self,
        timestamp_ns: IntVector,
        bid_price: IntVector,
        ask_price: IntVector,
        bid_size: IntVector,
        ask_size: IntVector,
        *,
        shares_per_unit: int | IntVector,
    ) -> None:
        ts = _int64_vector(timestamp_ns, "timestamp_ns")
        bid_px = _int64_vector(bid_price, "bid_price")
        ask_px = _int64_vector(ask_price, "ask_price")
        bid_sz = _int64_vector(bid_size, "bid_size")
        ask_sz = _int64_vector(ask_size, "ask_size")
        n = ts.size
        if any(arr.size != n for arr in (bid_px, ask_px, bid_sz, ask_sz)):
            raise ValueError("quote vectors must have the same length")
        if n and (ts < 0).any():
            raise ValueError("timestamp_ns must be nonnegative exchange nanoseconds")
        scale = _scalar_or_vector_int64(shares_per_unit, "shares_per_unit", length=n, minimum=1)

        if n == 0:
            empty_i64 = _freeze(np.empty(0, dtype=np.int64))
            empty_bool = _freeze(np.empty(0, dtype=np.bool_))
            self._assign(empty_i64, empty_i64, empty_i64, empty_i64, empty_i64, empty_bool, empty_bool)
            return

        bid_sh = _scale_shares(bid_sz, scale, "bid_size")
        ask_sh = _scale_shares(ask_sz, scale, "ask_size")

        ordered = n <= 1 or bool(np.all(ts[1:] >= ts[:-1]))
        if not ordered:
            order = np.argsort(ts, kind="quicksort")
            ts = ts[order]
            bid_px = bid_px[order]
            ask_px = ask_px[order]
            bid_sh = bid_sh[order]
            ask_sh = ask_sh[order]

        first = np.empty(n, dtype=np.bool_)
        first[0] = True
        first[1:] = ts[1:] != ts[:-1]
        starts = np.flatnonzero(first)

        if starts.size == n:
            u_ts = ts.copy() if ordered else ts
            u_bid_px = bid_px.copy() if ordered else bid_px
            u_ask_px = ask_px.copy() if ordered else ask_px
            u_bid_sh = bid_sh.copy() if (ordered and bid_sh is bid_sz) else bid_sh
            u_ask_sh = ask_sh.copy() if (ordered and ask_sh is ask_sz) else ask_sh
            ambiguous = np.zeros(n, dtype=np.bool_)
        else:
            diff = bid_px[1:] != bid_px[:-1]
            diff |= ask_px[1:] != ask_px[:-1]
            diff |= bid_sh[1:] != bid_sh[:-1]
            diff |= ask_sh[1:] != ask_sh[:-1]
            diff &= ~first[1:]
            ambiguous = np.zeros(starts.size, dtype=np.bool_)
            if diff.any():
                conflict_rows = np.flatnonzero(diff) + 1
                ambiguous[np.searchsorted(starts, conflict_rows, side="right") - 1] = True
            u_ts = ts[starts]
            u_bid_px = bid_px[starts]
            u_ask_px = ask_px[starts]
            u_bid_sh = bid_sh[starts]
            u_ask_sh = ask_sh[starts]
            if ambiguous.any():
                u_bid_px[ambiguous] = 0
                u_ask_px[ambiguous] = 0
                u_bid_sh[ambiguous] = 0
                u_ask_sh[ambiguous] = 0

        valid = (~ambiguous) & (u_bid_px > 0) & (u_ask_px > u_bid_px) & (u_bid_sh > 0) & (u_ask_sh > 0)
        self._assign(
            _freeze(u_ts),
            _freeze(u_bid_px),
            _freeze(u_ask_px),
            _freeze(u_bid_sh),
            _freeze(u_ask_sh),
            _freeze(ambiguous),
            _freeze(valid),
        )

    def _assign(
        self,
        timestamp_ns: np.ndarray,
        bid_price: np.ndarray,
        ask_price: np.ndarray,
        bid_shares: np.ndarray,
        ask_shares: np.ndarray,
        ambiguous: np.ndarray,
        valid: np.ndarray,
    ) -> None:
        object.__setattr__(self, "_timestamp_ns", timestamp_ns)
        object.__setattr__(self, "_bid_price", bid_price)
        object.__setattr__(self, "_ask_price", ask_price)
        object.__setattr__(self, "_bid_shares", bid_shares)
        object.__setattr__(self, "_ask_shares", ask_shares)
        object.__setattr__(self, "_ambiguous", ambiguous)
        object.__setattr__(self, "_valid", valid)

    def __setattr__(self, name: str, value: object) -> None:
        raise AttributeError("TopOfBook is immutable")

    def __delattr__(self, name: str) -> None:
        raise AttributeError("TopOfBook is immutable")

    @property
    def timestamp_ns(self) -> np.ndarray:
        return self._timestamp_ns

    @property
    def bid_price(self) -> np.ndarray:
        return self._bid_price

    @property
    def ask_price(self) -> np.ndarray:
        return self._ask_price

    @property
    def bid_shares(self) -> np.ndarray:
        return self._bid_shares

    @property
    def ask_shares(self) -> np.ndarray:
        return self._ask_shares

    @property
    def ambiguous(self) -> np.ndarray:
        return self._ambiguous

    @property
    def valid(self) -> np.ndarray:
        return self._valid

    def __len__(self) -> int:
        return int(self._timestamp_ns.size)

    def __repr__(self) -> str:
        return (
            f"TopOfBook(timestamps={len(self)}, valid={int(self._valid.sum())}, ambiguous={int(self._ambiguous.sum())})"
        )

    def match(
        self,
        target_ns: IntVector,
        signed_shares: IntVector,
        *,
        max_age_ns: int | IntVector,
        limit_price: IntVector | None = None,
    ) -> QuoteMatches:
        """Match signed whole-share orders against the latest quote at or before each target time.

        Positive ``signed_shares`` buy at ``ask_price`` using ``ask_shares``; negative
        ``signed_shares`` sell at ``bid_price`` using ``bid_shares``. Causal failure precedence is:
        ``MISSING`` -> ``STALE`` -> ``AMBIGUOUS`` -> ``INVALID`` -> ``DEPTH`` -> ``LIMIT`` ->
        ``MATCHED``. Age bounds (``0 <= age_ns <= max_age_ns``) and optional execution limits
        (``ask_price <= limit_price`` for buys, ``bid_price >= limit_price`` for sells) are
        inclusive.
        """
        t = _int64_vector(target_ns, "target_ns")
        q = _int64_vector(signed_shares, "signed_shares")
        m = t.size
        if q.size != m:
            raise ValueError("target_ns and signed_shares must have the same length")
        if m and (t < 0).any():
            raise ValueError("target_ns must be nonnegative exchange nanoseconds")
        if m and ((q == 0).any() or (q == _INT64_MIN).any()):
            raise ValueError("signed_shares must be nonzero signed whole shares within int64 range")
        max_age = _scalar_or_vector_int64(max_age_ns, "max_age_ns", length=m, minimum=0)

        lim: np.ndarray | None = None
        if limit_price is not None:
            lim = _int64_vector(limit_price, "limit_price")
            if lim.size != m:
                raise ValueError("limit_price must have the same length as target_ns")
            if m and (lim <= 0).any():
                raise ValueError("limit_price must be positive integer price units")

        status = np.full(m, MatchStatus.MISSING, dtype=np.uint8)
        price = np.full(m, -1, dtype=np.int64)
        quote_ns = np.full(m, -1, dtype=np.int64)
        age_ns = np.full(m, -1, dtype=np.int64)
        available_shares = np.zeros(m, dtype=np.int64)

        if m == 0 or self._timestamp_ns.size == 0:
            return _frozen_matches(status, price, quote_ns, age_ns, available_shares)

        idx = np.searchsorted(self._timestamp_ns, t, side="right") - 1
        found = idx >= 0
        if not found.any():
            return _frozen_matches(status, price, quote_ns, age_ns, available_shares)

        f_pos = np.flatnonzero(found)
        f_idx = idx[f_pos]
        f_qts = self._timestamp_ns[f_idx]
        f_age = t[f_pos] - f_qts
        quote_ns[f_pos] = f_qts
        age_ns[f_pos] = f_age

        f_max_age = max_age if isinstance(max_age, int) else max_age[f_pos]
        stale = f_age > f_max_age
        status[f_pos[stale]] = MatchStatus.STALE

        fresh_mask = ~stale
        if not fresh_mask.any():
            return _frozen_matches(status, price, quote_ns, age_ns, available_shares)

        r_pos = f_pos[fresh_mask]
        r_idx = f_idx[fresh_mask]
        ambig = self._ambiguous[r_idx]
        status[r_pos[ambig]] = MatchStatus.AMBIGUOUS

        ok_book = self._valid[r_idx]
        status[r_pos[(~ambig) & (~ok_book)]] = MatchStatus.INVALID
        if not ok_book.any():
            return _frozen_matches(status, price, quote_ns, age_ns, available_shares)

        v_pos = r_pos[ok_book]
        v_idx = r_idx[ok_book]
        v_qty = q[v_pos]
        is_buy = v_qty > 0
        req_shares = np.abs(v_qty)
        side_shares = np.where(is_buy, self._ask_shares[v_idx], self._bid_shares[v_idx])
        available_shares[v_pos] = side_shares

        short_depth = side_shares < req_shares
        status[v_pos[short_depth]] = MatchStatus.DEPTH
        has_depth = ~short_depth
        if not has_depth.any():
            return _frozen_matches(status, price, quote_ns, age_ns, available_shares)

        d_pos = v_pos[has_depth]
        d_idx = v_idx[has_depth]
        d_buy = is_buy[has_depth]
        side_price = np.where(d_buy, self._ask_price[d_idx], self._bid_price[d_idx])

        if lim is not None:
            d_lim = lim[d_pos]
            over_limit = np.where(d_buy, side_price > d_lim, side_price < d_lim)
            status[d_pos[over_limit]] = MatchStatus.LIMIT
            filled = ~over_limit
            d_pos = d_pos[filled]
            side_price = side_price[filled]

        status[d_pos] = MatchStatus.MATCHED
        price[d_pos] = side_price
        return _frozen_matches(status, price, quote_ns, age_ns, available_shares)
