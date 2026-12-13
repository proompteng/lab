"""Causal as-of full-size top-of-book execution matching in exact int64 units."""

from __future__ import annotations

from bisect import bisect_right
from collections.abc import Sequence
from dataclasses import dataclass
from enum import IntEnum

import numpy as np

__all__ = ["MatchStatus", "QuoteMatches", "TopOfBook"]

IntVector = np.ndarray | Sequence[int]

_INT64_MIN = np.int64(np.iinfo(np.int64).min)
_INT64_MAX = np.int64(np.iinfo(np.int64).max)
_INT64_MIN_PY = int(_INT64_MIN)
_INT64_MAX_PY = int(_INT64_MAX)
_INT64_DTYPE = np.dtype(np.int64)
_BOOL_DTYPE = np.dtype(np.bool_)
_SMALL_QUERY_THRESHOLD = 64
_SMALL_PROBE = 12
_SMALL_CHUNK_CAP = 1024
_SMALL_FALLBACK_SPAN = 8192


class MatchStatus(IntEnum):
    """Causal matching outcome in strict precedence order."""

    MATCHED = 0
    MISSING = 1
    STALE = 2
    AMBIGUOUS = 3
    INVALID = 4
    DEPTH = 5
    LIMIT = 6


_MATCHED_U8 = int(MatchStatus.MATCHED)
_MISSING_U8 = int(MatchStatus.MISSING)


@dataclass(frozen=True)
class QuoteMatches:
    """Quote match results aligned 1:1 with query vectors.

    ``price`` is the positive integer touch price only when ``status == MatchStatus.MATCHED``
    and ``-1`` otherwise; ``quote_ns`` and ``age_ns`` are ``-1`` only for ``MISSING``
    (``age_ns`` is quote age ``target_ns - quote_ns`` for ``match`` and elapsed
    ``quote_ns - after_ns`` for ``match_first_after``); ``available_shares`` is displayed
    touch shares on valid eligible/fresh books and ``0`` otherwise.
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
    if (
        type(values) is np.ndarray
        and values.ndim == 1
        and values.dtype == _INT64_DTYPE
        and values.dtype.isnative
        and values.flags.c_contiguous
    ):
        return values
    if isinstance(values, (str, bytes, bytearray, memoryview, np.ma.MaskedArray)):
        raise ValueError(f"{name} must be a 1D integer vector")
    if isinstance(values, Sequence) and not isinstance(values, np.ndarray):
        if not values:
            return np.empty(0, dtype=np.int64)
        if any(not _is_exact_int(v) or not _INT64_MIN_PY <= int(v) <= _INT64_MAX_PY for v in values):
            raise ValueError(f"{name} must contain exact int64 integers")
        return np.asarray(values, dtype=np.int64)
    arr = values if isinstance(values, np.ndarray) else np.asarray(values)
    if arr.ndim != 1 or arr.dtype.kind not in ("i", "u"):
        raise ValueError(f"{name} must be a 1D integer vector")
    if arr.size and (
        (arr.dtype.kind == "u" and arr.dtype.itemsize >= 8 and int(arr.max()) > _INT64_MAX_PY)
        or (
            arr.dtype.kind == "i"
            and arr.dtype.itemsize > 8
            and (int(arr.min()) < _INT64_MIN_PY or int(arr.max()) > _INT64_MAX_PY)
        )
    ):
        raise ValueError(f"{name} values must fit in int64")
    return np.ascontiguousarray(arr, dtype=np.int64)


def _int64_bound(value: object, name: str, *, length: int, minimum: int) -> int | np.ndarray:
    val_type = type(value)
    if val_type is int:
        if not minimum <= value <= _INT64_MAX_PY:  # type: ignore[operator]
            raise ValueError(f"{name} out of range")
        return value  # type: ignore[return-value]
    if val_type is np.int64:
        scalar = int(value)  # type: ignore[arg-type]
        if scalar < minimum:
            raise ValueError(f"{name} out of range")
        return scalar
    if _is_exact_int(value):
        scalar = int(value)  # type: ignore[arg-type]
        if not minimum <= scalar <= _INT64_MAX_PY:
            raise ValueError(f"{name} out of range")
        return scalar
    vec = _int64_vector(value, name)
    if vec.size != length or (
        vec.size and (min(vec.tolist()) < minimum if vec.size <= _SMALL_QUERY_THRESHOLD else int(vec.min()) < minimum)
    ):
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


def _validate_queries(times: object, signed_shares: object, time_name: str) -> tuple[np.ndarray, np.ndarray]:
    t, q = _int64_vector(times, time_name), _int64_vector(signed_shares, "signed_shares")
    m = t.size
    if q.size != m:
        raise ValueError(f"{time_name} and signed_shares must have the same length")
    if m:
        if m <= _SMALL_QUERY_THRESHOLD:
            tl, ql = t.tolist(), q.tolist()
            if min(tl) < 0:
                raise ValueError(f"{time_name} must be nonnegative exchange nanoseconds")
            if min(ql) == _INT64_MIN_PY or 0 in ql:
                raise ValueError("signed_shares must be nonzero signed whole shares within int64 range")
        else:
            if int(t.min()) < 0:
                raise ValueError(f"{time_name} must be nonnegative exchange nanoseconds")
            if int(q.min()) == _INT64_MIN_PY or not bool(q.all()):
                raise ValueError("signed_shares must be nonzero signed whole shares within int64 range")
    return t, q


def _empty_matches(length: int) -> QuoteMatches:
    return QuoteMatches(
        np.full(length, MatchStatus.MISSING, dtype=np.uint8),
        np.full(length, -1, dtype=np.int64),
        np.full(length, -1, dtype=np.int64),
        np.full(length, -1, dtype=np.int64),
        np.zeros(length, dtype=np.int64),
    )


def _first_ge_via_tree(shares: np.ndarray, start: np.ndarray, req: np.ndarray) -> np.ndarray:
    """Return smallest idx >= start[i] with shares[idx] >= req[i], or -1, via binary max-tree."""
    m = start.size
    out = np.full(m, -1, dtype=np.int64)
    if m == 0 or shares.size == 0:
        return out
    levels = [shares]
    cur = shares
    while cur.size > 1:
        n_pairs = cur.size // 2
        nxt = np.maximum(cur[: 2 * n_pairs : 2], cur[1 : 2 * n_pairs : 2])
        if cur.size & 1:
            nxt = np.concatenate((nxt, cur[-1:]))
        levels.append(nxt)
        cur = nxt

    height = len(levels)
    act = np.arange(m, dtype=np.int64)
    node = start.copy()
    found_h = np.full(m, -1, dtype=np.int64)
    found_node = np.empty(m, dtype=np.int64)

    for h, lvl in enumerate(levels):
        in_bounds = node < lvl.size
        if not in_bounds.all():
            act, node = act[in_bounds], node[in_bounds]
            if act.size == 0:
                break
        if h == height - 1:
            hit = lvl[node] >= req[act]
            if hit.any():
                found_h[act[hit]], found_node[act[hit]] = h, node[hit]
            break
        odd = (node & 1) == 1
        if odd.any():
            odd_pos = np.flatnonzero(odd)
            hit = lvl[node[odd_pos]] >= req[act[odd_pos]]
            if hit.any():
                hit_pos = odd_pos[hit]
                found_h[act[hit_pos]], found_node[act[hit_pos]] = h, node[hit_pos]
                keep = np.ones(act.size, dtype=np.bool_)
                keep[hit_pos] = False
                act, node, odd = act[keep], node[keep], odd[keep]
                if act.size == 0:
                    break
            node = np.where(odd, (node + 1) >> 1, node >> 1)
        else:
            node = node >> 1

    d_act = np.empty(0, dtype=np.int64)
    d_node = np.empty(0, dtype=np.int64)
    for h in range(height - 1, -1, -1):
        if d_act.size:
            left = d_node << 1
            d_node = left + (levels[h][left] < req[d_act])
        enter = np.flatnonzero(found_h == h)
        if enter.size:
            d_act = np.concatenate((d_act, enter)) if d_act.size else enter
            d_node = np.concatenate((d_node, found_node[enter])) if d_node.size else found_node[enter]
    if d_act.size:
        out[d_act] = d_node
    return out


def _first_ge_in_window(
    ts: np.ndarray,
    sh: np.ndarray,
    after: np.ndarray,
    dead: np.int64 | np.ndarray,
    req: np.ndarray,
) -> np.ndarray:
    """Return smallest j with after[i] < ts[j] <= dead[i] and sh[j] >= req[i], else -1."""
    m = after.size
    out = np.full(m, -1, dtype=np.int64)
    if m == 0 or ts.size == 0:
        return out

    # Direct grouped searchsorted for few distinct sizes (typical 1-2 sizes/book); binary max-tree otherwise.
    uniq = req[:1] if bool((req == req[0]).all()) else np.unique(req)
    if uniq.size <= 8:
        for r in uniq:
            elig = np.flatnonzero(sh >= r)
            if not elig.size:
                continue
            sel = None if uniq.size == 1 else np.flatnonzero(req == r)
            pos = np.searchsorted(ts[elig], after if sel is None else after[sel], side="right")
            ok = pos < elig.size
            if ok.any():
                cand = elig[pos[ok]]
                idx = np.flatnonzero(ok) if sel is None else sel[ok]
                within = ts[cand] <= (dead if isinstance(dead, np.int64) else dead[idx])
                if within.any():
                    out[idx[within]] = cand[within]
        return out

    cand = _first_ge_via_tree(sh, np.searchsorted(ts, after, side="right"), req)
    ok = cand >= 0
    if ok.any():
        idx = np.flatnonzero(ok)
        cand_ok = cand[idx]
        within = ts[cand_ok] <= (dead if isinstance(dead, np.int64) else dead[idx])
        if within.any():
            out[idx[within]] = cand_ok[within]
    return out


def _scan_first_eligible_chunks(valid: np.ndarray, sh: np.ndarray, start: int, hi: int, req: int) -> int:
    """Return smallest idx in [start, hi) with valid[idx] and sh[idx] >= req, or -1."""
    pos = start
    chunk = _SMALL_CHUNK_CAP
    while pos < hi:
        end = hi if (hi - pos) <= (chunk << 1) else (pos + chunk)
        cond = valid[pos:end] & (sh[pos:end] >= req)
        if cond.any():
            return pos + int(cond.argmax())
        pos = end
        if chunk < 65536:
            chunk <<= 2
    return -1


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
        t, q = _validate_queries(target_ns, signed_shares, "target_ns")
        m = t.size
        max_age = _int64_bound(max_age_ns, "max_age_ns", length=m, minimum=0)

        lim = None if limit_price is None else _int64_vector(limit_price, "limit_price")
        if lim is not None and (lim.size != m or (m and (lim <= 0).any())):
            raise ValueError("limit_price must match target_ns length with positive integer prices")

        if m == 0 or self.timestamp_ns.size == 0:
            return _empty_matches(m)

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

    def _supports_small_path(self) -> bool:
        return (
            type(self.timestamp_ns) is np.ndarray
            and self.timestamp_ns.ndim == 1
            and self.timestamp_ns.dtype == _INT64_DTYPE
            and self.timestamp_ns.dtype.isnative
            and type(self.valid) is np.ndarray
            and self.valid.ndim == 1
            and self.valid.dtype == _BOOL_DTYPE
            and type(self.ask_shares) is np.ndarray
            and self.ask_shares.ndim == 1
            and self.ask_shares.dtype == _INT64_DTYPE
            and self.ask_shares.dtype.isnative
            and type(self.bid_shares) is np.ndarray
            and self.bid_shares.ndim == 1
            and self.bid_shares.dtype == _INT64_DTYPE
            and self.bid_shares.dtype.isnative
            and type(self.ask_price) is np.ndarray
            and self.ask_price.ndim == 1
            and self.ask_price.dtype == _INT64_DTYPE
            and self.ask_price.dtype.isnative
            and type(self.bid_price) is np.ndarray
            and self.bid_price.ndim == 1
            and self.bid_price.dtype == _INT64_DTYPE
            and self.bid_price.dtype.isnative
        )

    def _match_first_after_vectorized(
        self,
        t: np.ndarray,
        q: np.ndarray,
        dead: int | np.ndarray,
    ) -> QuoteMatches:
        m = t.size
        dead_bound = np.int64(dead) if isinstance(dead, int) else dead
        active = t < dead_bound
        if not active.any():
            return _empty_matches(m)

        ts = self.timestamp_ns
        win_lo = int(ts.searchsorted(int(t[active].min()), side="right"))
        max_dead = int(dead_bound) if isinstance(dead_bound, np.int64) else int(dead_bound[active].max())
        win_hi = int(ts.searchsorted(max_dead, side="right"))
        if win_lo >= win_hi:
            return _empty_matches(m)

        win_valid = self.valid[win_lo:win_hi]
        if bool(win_valid.all()):
            valid_idx: np.ndarray | None = None
            valid_ts = ts[win_lo:win_hi]
        else:
            local_valid = np.flatnonzero(win_valid)
            if local_valid.size == 0:
                return _empty_matches(m)
            valid_idx = win_lo + local_valid
            valid_ts = ts[valid_idx]

        res = _empty_matches(m)
        is_buy = q > 0
        abs_q = np.abs(q)

        for side_mask, side_sh, side_px in (
            (is_buy, self.ask_shares, self.ask_price),
            (~is_buy, self.bid_shares, self.bid_price),
        ):
            q_idx = np.flatnonzero(active & side_mask)
            if q_idx.size == 0:
                continue
            v_sh = side_sh[win_lo:win_hi] if valid_idx is None else side_sh[valid_idx]
            q_dead = dead_bound if isinstance(dead_bound, np.int64) else dead_bound[q_idx]
            pos = _first_ge_in_window(valid_ts, v_sh, t[q_idx], q_dead, abs_q[q_idx])
            hit = pos >= 0
            if hit.any():
                matched_q = q_idx[hit]
                book_idx = (win_lo + pos[hit]) if valid_idx is None else valid_idx[pos[hit]]
                obs_ts = ts[book_idx]
                res.status[matched_q] = MatchStatus.MATCHED
                res.price[matched_q] = side_px[book_idx]
                res.quote_ns[matched_q] = obs_ts
                res.age_ns[matched_q] = obs_ts - t[matched_q]
                res.available_shares[matched_q] = side_sh[book_idx]

        return res

    def _match_first_after_small(
        self,
        t: np.ndarray,
        q: np.ndarray,
        dead: int | np.ndarray,
    ) -> QuoteMatches:
        ts = self.timestamp_ns
        n = ts.size
        m = t.size
        ts_mv = memoryview(ts)
        tl = t.tolist()
        ql = q.tolist()
        lo_list = [bisect_right(ts_mv, tl[0])] if m == 1 else ts.searchsorted(t, side="right").tolist()
        if isinstance(dead, int):
            hi_scalar = n if dead >= ts_mv[n - 1] else bisect_right(ts_mv, dead)
            hi_list = None
        else:
            hi_scalar = 0
            hi_list = ts.searchsorted(dead, side="right").tolist()

        valid = self.valid
        valid_mv = memoryview(valid)
        ask_sh = self.ask_shares
        bid_sh = self.bid_shares
        ask_sh_mv: memoryview | None = None
        bid_sh_mv: memoryview | None = None
        ask_px_mv: memoryview | None = None
        bid_px_mv: memoryview | None = None

        status = np.empty(m, dtype=np.uint8)
        price = np.empty(m, dtype=np.int64)
        qts = np.empty(m, dtype=np.int64)
        age = np.empty(m, dtype=np.int64)
        avail = np.empty(m, dtype=np.int64)
        st_mv = memoryview(status)
        pr_mv = memoryview(price)
        qt_mv = memoryview(qts)
        ag_mv = memoryview(age)
        av_mv = memoryview(avail)

        rem: dict[int, list[int]] | None = None

        for i in range(m):
            lo = lo_list[i]
            hi = hi_scalar if hi_list is None else hi_list[i]
            if lo >= hi:
                st_mv[i] = _MISSING_U8
                pr_mv[i] = -1
                qt_mv[i] = -1
                ag_mv[i] = -1
                av_mv[i] = 0
                continue
            qi = ql[i]
            if qi > 0:
                if ask_sh_mv is None:
                    ask_sh_mv = memoryview(ask_sh)
                    ask_px_mv = memoryview(self.ask_price)
                sh_mv = ask_sh_mv
                px_mv = ask_px_mv
                req = qi
            else:
                if bid_sh_mv is None:
                    bid_sh_mv = memoryview(bid_sh)
                    bid_px_mv = memoryview(self.bid_price)
                sh_mv = bid_sh_mv
                px_mv = bid_px_mv
                req = -qi

            end_mv = min(hi, lo + _SMALL_PROBE)
            hit = -1
            for j in range(lo, end_mv):
                if valid_mv[j] and sh_mv[j] >= req:
                    hit = j
                    break
            if hit >= 0:
                obs_t = ts_mv[hit]
                st_mv[i] = _MATCHED_U8
                pr_mv[i] = px_mv[hit]
                qt_mv[i] = obs_t
                ag_mv[i] = obs_t - tl[i]
                av_mv[i] = sh_mv[hit]
            elif end_mv >= hi:
                st_mv[i] = _MISSING_U8
                pr_mv[i] = -1
                qt_mv[i] = -1
                ag_mv[i] = -1
                av_mv[i] = 0
            else:
                if rem is None:
                    rem = {}
                rem.setdefault(qi, []).append(i)

        if rem is not None:
            cap_scan = False
            if len(rem) > 8:
                min_lo = min(lo_list[i] for idxs in rem.values() for i in idxs)
                max_hi = hi_scalar if hi_list is None else max(hi_list[i] for idxs in rem.values() for i in idxs)
                cap_scan = (max_hi - min_lo) > _SMALL_FALLBACK_SPAN
            fallback_idx: list[int] = []

            for qi, idxs in rem.items():
                if qi > 0:
                    assert ask_sh_mv is not None and ask_px_mv is not None
                    sh_arr, sh_mv, px_mv, req = ask_sh, ask_sh_mv, ask_px_mv, qi
                else:
                    assert bid_sh_mv is not None and bid_px_mv is not None
                    sh_arr, sh_mv, px_mv, req = bid_sh, bid_sh_mv, bid_px_mv, -qi
                if len(idxs) > 1:
                    prev_lo = lo_list[idxs[0]]
                    for k in idxs[1:]:
                        cur_lo = lo_list[k]
                        if cur_lo < prev_lo:
                            idxs.sort(key=lo_list.__getitem__)
                            break
                        prev_lo = cur_lo
                found_idx = -1
                scanned_to = 0
                for i in idxs:
                    lo = lo_list[i] + _SMALL_PROBE
                    hi = hi_scalar if hi_list is None else hi_list[i]
                    if found_idx >= lo:
                        hit = found_idx if found_idx < hi else -1
                    else:
                        start = lo if lo > scanned_to else scanned_to
                        if start >= hi:
                            hit = -1
                        elif cap_scan and hi - start > _SMALL_CHUNK_CAP:
                            cap_end = start + _SMALL_CHUNK_CAP
                            hit = _scan_first_eligible_chunks(valid, sh_arr, start, cap_end, req)
                            if hit >= 0:
                                found_idx = hit
                                scanned_to = hit + 1
                            else:
                                found_idx = -1
                                scanned_to = cap_end
                                fallback_idx.append(i)
                                continue
                        else:
                            hit = _scan_first_eligible_chunks(valid, sh_arr, start, hi, req)
                            if hit >= 0:
                                found_idx = hit
                                scanned_to = hit + 1
                            else:
                                found_idx = -1
                                scanned_to = hi
                    if hit >= 0:
                        obs_t = ts_mv[hit]
                        st_mv[i] = _MATCHED_U8
                        pr_mv[i] = px_mv[hit]
                        qt_mv[i] = obs_t
                        ag_mv[i] = obs_t - tl[i]
                        av_mv[i] = sh_mv[hit]
                    else:
                        st_mv[i] = _MISSING_U8
                        pr_mv[i] = -1
                        qt_mv[i] = -1
                        ag_mv[i] = -1
                        av_mv[i] = 0

            if fallback_idx:
                sub_idx = np.array(fallback_idx, dtype=np.int64)
                sub_dead = dead if isinstance(dead, int) else dead[sub_idx]
                sub_res = self._match_first_after_vectorized(t[sub_idx], q[sub_idx], sub_dead)
                status[sub_idx] = sub_res.status
                price[sub_idx] = sub_res.price
                qts[sub_idx] = sub_res.quote_ns
                age[sub_idx] = sub_res.age_ns
                avail[sub_idx] = sub_res.available_shares

        return QuoteMatches(status, price, qts, age, avail)

    def match_first_after(
        self,
        after_ns: IntVector,
        signed_shares: IntVector,
        *,
        deadline_ns: int | IntVector,
    ) -> QuoteMatches:
        """Match first valid full-size update strictly after ``after_ns`` up to ``deadline_ns`` inclusive.

        Unfilled rows return ``MatchStatus.MISSING`` with ``price=-1``, ``quote_ns=-1``,
        ``age_ns=-1``, and ``available_shares=0``. Matched rows report observed ``quote_ns``,
        touch ``price``, displayed ``available_shares``, and elapsed ``quote_ns - after_ns`` in ``age_ns``.
        """
        t, q = _validate_queries(after_ns, signed_shares, "after_ns")
        m = t.size
        dead = _int64_bound(deadline_ns, "deadline_ns", length=m, minimum=0)
        if m == 0 or self.timestamp_ns.size == 0:
            return _empty_matches(m)
        if m <= _SMALL_QUERY_THRESHOLD and self._supports_small_path():
            return self._match_first_after_small(t, q, dead)
        return self._match_first_after_vectorized(t, q, dead)
