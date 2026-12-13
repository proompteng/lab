"""Score scheduled equity fills in shares per dollar of session-opening NAV."""

from __future__ import annotations

import math
from collections.abc import Sequence

import numpy as np
import torch

from .dataset import session_date
from .gates import COST_BPS, MAX_ACTIVE, MAX_CHANNELS, Evaluation, _metrics

_MINUTES = 390
_CUTOFF = 5
_BUCKET_BOUNDS = (2, 4, 8, 16, 32, 64, 128, 256)

Vector = torch.Tensor | np.ndarray | Sequence[float]


def _vector(values: Vector, device: str, *, index: bool = False) -> torch.Tensor:
    raw = torch.as_tensor(values if isinstance(values, torch.Tensor) else np.asarray(values), device=device)
    if raw.ndim != 1 or raw.is_complex() or raw.dtype == torch.bool:
        raise ValueError("expected a one-dimensional numeric vector")
    if index and raw.numel() and raw.is_floating_point():
        raise ValueError("expected integer indices and session lengths")
    return raw.long() if index else raw


def _score_book_group(
    flow: torch.Tensor,
    book_id: torch.Tensor,
    pos: torch.Tensor,
    num_books: int,
    width: int,
    tolerance: float,
) -> tuple[torch.Tensor, torch.Tensor, torch.Tensor]:
    """Score books of length 2..width via exact per-book left-to-right cumsum without host syncs."""
    buf = flow.new_zeros(num_books, width)
    buf[book_id, pos] = flow
    rounding = buf.abs()
    rounding.cumsum_(1).mul_(tolerance)
    buf.cumsum_(1)
    direction = (buf > rounding).to(torch.int8)
    rounding.neg_()
    direction.masked_fill_(buf < rounding, -1)
    del buf, rounding
    unflat = (direction[:, -1] != 0).any()
    extra_trips = ((direction[:, 1:] != 0) & (direction[:, 1:] != direction[:, :-1])).sum()
    held = direction.abs_()
    delta = held.clone()
    delta[:, 1:].sub_(held[:, :-1])
    del held
    return unflat, extra_trips, delta[book_id, pos]


def _max_active(dm: torch.Tensor, ev_delta: torch.Tensor) -> torch.Tensor:
    """Compute peak simultaneous active symbols via one int32 sorted (day, minute) sweep without host syncs."""
    dm_sorted, perm = dm.sort()
    deltas = ev_delta[perm].to(torch.int32)
    del perm
    deltas.cumsum_(0)
    deltas[:-1].masked_fill_(dm_sorted[:-1] == dm_sorted[1:], 0)
    del dm_sorted
    return deltas.amax()


def _evaluate_books(
    new_book: torch.Tensor, dm: torch.Tensor, flow: torch.Tensor, *, tolerance: float
) -> tuple[int, int]:
    """Verify per-book flatness and compute (total_round_trips, max_active_symbols) in O(events) memory."""
    n_events = len(new_book)
    device = new_book.device
    idx_dtype = torch.int32 if n_events < 2**31 else torch.long
    idx = torch.arange(n_events, dtype=idx_dtype, device=device)
    starts = (idx * new_book).cummax(0).values
    idx.sub_(starts)
    del starts
    pos_in_book = idx.long()
    del idx
    book_idx = new_book.cumsum(0)
    mid_single = (new_book[1:-1] & new_book[2:]).any()
    last_book, max_pos, first_single, last_single, mid_single_flag = torch.stack(
        (book_idx[-1], pos_in_book.amax(), new_book[1], new_book[-1], mid_single)
    ).tolist()
    if first_single or last_single or mid_single_flag:
        raise ValueError("every symbol must be flat before the session cutoff")
    num_books, max_len = last_book + 1, max_pos + 1

    if max_len * num_books <= 2 * n_events:
        unflat, extra_trips, ev_delta = _score_book_group(flow, book_idx, pos_in_book, num_books, max_len, tolerance)
        del book_idx, pos_in_book
        active_t = _max_active(dm, ev_delta)
        del ev_delta
    else:
        one = torch.ones(1, dtype=torch.int32, device=device)
        book_lens = torch.zeros(num_books, dtype=torch.int32, device=device).scatter_add_(
            0, book_idx, one.expand(n_events)
        )
        bounds = torch.tensor(_BUCKET_BOUNDS, dtype=torch.int32, device=device)
        book_bucket = torch.bucketize(book_lens, bounds, out_int32=True)
        bk_sorted, bk_perm = ((book_bucket << 9) | book_lens).sort()
        del book_lens, bounds
        n_buckets = len(_BUCKET_BOUNDS) + 1
        b_ids = torch.arange(1, n_buckets + 1, dtype=torch.int32, device=device)
        bk_ends = torch.searchsorted(bk_sorted >> 9, b_ids)
        bk_max = bk_sorted[(bk_ends - 1).clamp_min(0)] & 511
        del bk_sorted

        ev_b_sorted, ev_perm = book_bucket[book_idx].sort()
        del book_bucket
        ev_ends = torch.searchsorted(ev_b_sorted, b_ids)
        del ev_b_sorted, b_ids

        book_rank = torch.empty_like(bk_perm)
        book_rank[bk_perm] = torch.arange(num_books, device=device)
        del bk_perm
        sorted_book = book_rank[book_idx[ev_perm]]
        del book_rank, book_idx
        sorted_flow = flow[ev_perm]
        sorted_pos = pos_in_book[ev_perm]
        del pos_in_book
        sorted_dm = dm[ev_perm]
        del ev_perm

        meta = torch.cat((bk_ends, ev_ends, bk_max)).tolist()
        bk_ends_l = meta[:n_buckets]
        ev_ends_l = meta[n_buckets : 2 * n_buckets]
        bk_max_l = meta[2 * n_buckets :]

        unflat = torch.zeros((), dtype=torch.bool, device=device)
        extra_trips = torch.zeros((), dtype=torch.long, device=device)
        sorted_delta = torch.empty(n_events, dtype=torch.int8, device=device)
        b0 = e0 = 0
        for b1, e1, width in zip(bk_ends_l, ev_ends_l, bk_max_l, strict=True):
            if b1 > b0:
                local_book = sorted_book[e0:e1] if b0 == 0 else sorted_book[e0:e1] - b0
                sub_unflat, sub_trips, sub_delta = _score_book_group(
                    sorted_flow[e0:e1], local_book, sorted_pos[e0:e1], b1 - b0, width, tolerance
                )
                unflat = unflat | sub_unflat
                extra_trips = extra_trips + sub_trips
                sorted_delta[e0:e1] = sub_delta
                del local_book, sub_unflat, sub_trips, sub_delta
            b0, e0 = b1, e1
        del sorted_flow, sorted_book, sorted_pos
        active_t = _max_active(sorted_dm, sorted_delta)
        del sorted_dm, sorted_delta

    unflat_flag, extra_trips_i, active = torch.stack((unflat, extra_trips, active_t)).tolist()
    if unflat_flag:
        raise ValueError("every symbol must be flat before the session cutoff")
    return num_books + extra_trips_i, active


@torch.no_grad()
def evaluate_fills(
    sha256: str,
    *,
    dates: Sequence[str],
    symbols: Sequence[str],
    session_minutes: Vector,
    day: Vector,
    symbol: Vector,
    minute: Vector,
    price: Vector,
    shares: Vector,
    device: str = "cpu",
) -> Evaluation:
    """Net simultaneous changes at one common print before measuring fees, flips and occupied slots.

    Inputs are filled legs, including any hedge and partial exits. Indices are zero-based.
    Keep zero-trade sessions in the calendar. Signal causality and watch reservations belong to the caller.
    """
    dates = tuple(map(session_date, dates))
    if not dates or tuple(sorted(set(dates))) != dates:
        raise ValueError("expected strictly increasing session dates")
    if (
        not len(symbols)
        or any(not isinstance(s, str) or not s or s != s.strip().upper() for s in symbols)
        or len(set(symbols)) != len(symbols)
    ):
        raise ValueError("expected unique nonempty symbols")
    days, names = len(dates), len(symbols)
    length, d, s, m = (_vector(x, device, index=True) for x in (session_minutes, day, symbol, minute))
    px = _vector(price, device).double()
    qty = _vector(shares, device)
    if qty.is_floating_point() and qty.dtype != torch.float64:
        raise ValueError("fractional shares require float64 precision")
    qty = qty.double()
    if len(length) != days:
        raise ValueError("expected one full or short session length per date")
    bad_len = ((length != 210) & (length != _MINUTES)).any()
    if any(len(x) != len(d) for x in (s, m, px, qty)):
        if bad_len:
            raise ValueError("expected one full or short session length per date")
        raise ValueError("fill vectors must have the same length")

    gross = qty.new_zeros(days)
    turnover = qty.new_zeros(days)
    trips = active = 0
    if not len(d):
        if bad_len:
            raise ValueError("expected one full or short session length per date")
    else:
        d_min, d_max = d.aminmax()
        s_min, s_max = s.aminmax()
        cutoff = (length - _CUTOFF).to(torch.int16)
        bad_min = ((m < 0) | (m > cutoff[d.clamp(0, days - 1)])).any()
        del cutoff, length
        px_min, px_max = px.aminmax()
        px_ok = (px_min > 0) & (px_max < math.inf)
        q_min, q_max = qty.abs().aminmax()
        qty_ok = (q_min > 0) & (q_max < math.inf)

        tolerance = 8 * torch.finfo(qty.dtype).eps
        key = (d * names + s) * _MINUTES + m
        del d, s, m
        if len(key) > 1:
            min_step = (key[1:] - key[:-1]).amin()
            checks = (bad_len, d_min, d_max, s_min, s_max, bad_min, px_ok, qty_ok, min_step)
        else:
            checks = (bad_len, d_min, d_max, s_min, s_max, bad_min, px_ok, qty_ok)
        vals = torch.stack(checks).tolist()
        if vals[0]:
            raise ValueError("expected one full or short session length per date")
        if vals[1] < 0 or vals[2] >= days or vals[3] < 0 or vals[4] >= names:
            raise ValueError("day or symbol index outside the tape")
        if vals[5]:
            raise ValueError("fill outside the session or past the flat cutoff")
        if not vals[6]:
            raise ValueError("expected finite positive fill prices")
        if not vals[7]:
            raise ValueError("expected finite nonzero signed shares")

        unsorted = len(key) > 1 and vals[8] < 0
        has_duplicates = len(key) > 1 and vals[8] == 0
        if unsorted:
            ordered, order = key.sort(stable=True)
            del key
            px, qty = px[order], qty[order]
            del order
            has_duplicates = bool((ordered[1:] == ordered[:-1]).any())
        else:
            ordered = key
            del key

        if has_duplicates:
            first = torch.ones_like(ordered, dtype=torch.bool)
            first[1:] = ordered[1:] != ordered[:-1]
            if ((~first[1:]) & (px[1:] != px[:-1])).any():
                raise ValueError("simultaneous fills require one price per symbol")
            first_idx = torch.nonzero(first, as_tuple=True)[0]
            events, event_px = ordered[first_idx], px[first_idx]
            del ordered, px, first_idx
            group = first.cumsum(0) - 1
            del first
            flow = qty.new_zeros(len(events)).scatter_add_(0, group, qty)
            absolute = qty.new_zeros(len(events)).scatter_add_(0, group, qty.abs())
            del qty, group
            flow.masked_fill_(flow.abs() <= absolute * tolerance, 0)
            del absolute
        else:
            events, event_px, flow = ordered, px, qty
            del ordered, px, qty

        cash = flow * event_px
        del event_px
        event_days = events // (_MINUTES * names)
        cash.neg_()
        gross.scatter_add_(0, event_days, cash)
        cash.abs_()
        turnover.scatter_add_(0, event_days, cash)
        del cash

        if has_duplicates:
            nz_idx = torch.nonzero(flow, as_tuple=True)[0]
            if len(nz_idx) != len(flow):
                events, event_days, flow = events[nz_idx], event_days[nz_idx], flow[nz_idx]
            del nz_idx

        if len(events) == 1:
            raise ValueError("every symbol must be flat before the session cutoff")
        if len(events):
            book_keys = events // _MINUTES
            new_book = torch.zeros(len(events), dtype=torch.bool, device=events.device)
            new_book[1:] = book_keys[1:] != book_keys[:-1]
            del book_keys
            dm = event_days.mul_(_MINUTES).add_(events % _MINUTES).to(torch.int32)
            del events, event_days
            trips, active = _evaluate_books(new_book, dm, flow, tolerance=tolerance)
            del new_book, dm
        del flow

        if active > MAX_ACTIVE or 3 * active > MAX_CHANNELS:
            raise ValueError(f"Alpaca Basic budget exceeded: {active} active symbols, {3 * active} WS channels")

    net = gross - turnover * gross.new_tensor(COST_BPS)[:, None] / 20_000
    return Evaluation(sha256, dates, dict(zip(COST_BPS, net, strict=True)), _metrics(net), turnover, trips, active, 0)
