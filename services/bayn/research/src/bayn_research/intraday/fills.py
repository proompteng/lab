"""Score scheduled equity fills in shares per dollar of session-opening NAV."""

from __future__ import annotations

from collections.abc import Sequence

import numpy as np
import torch

from .dataset import session_date
from .gates import COST_BPS, MAX_ACTIVE, MAX_CHANNELS, Evaluation, _metrics

_MINUTES = 390
_CUTOFF = 5
_BUCKETS = ((1, 2), (2, 4), (4, 8), (8, 16), (16, 32), (32, 64), (64, 128), (128, 256), (256, _MINUTES))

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
) -> tuple[int, torch.Tensor]:
    """Score books of length <= width via exact per-book left-to-right cumsum; return (trips, int8 delta_held)."""
    buf = flow.new_zeros(num_books, width)
    buf[book_id, pos] = flow
    rounding = buf.abs()
    rounding.cumsum_(1).mul_(tolerance)
    buf.cumsum_(1)
    direction = (buf > rounding).to(torch.int8)
    rounding.neg_()
    direction.masked_fill_(buf < rounding, -1)
    del buf, rounding
    if (direction[:, -1] != 0).any():
        raise ValueError("every symbol must be flat before the session cutoff")
    trips = int((direction[:, 0] != 0).sum())
    if width > 1:
        trips += int(((direction[:, 1:] != 0) & (direction[:, 1:] != direction[:, :-1])).sum())
    held = (direction != 0).to(torch.int8)
    del direction
    delta = held.clone()
    if width > 1:
        delta[:, 1:].sub_(held[:, :-1])
    del held
    return trips, delta[book_id, pos]


def _max_active(event_days: torch.Tensor, event_minutes: torch.Tensor, ev_delta: torch.Tensor) -> int:
    """Compute peak simultaneous active symbols via a single sorted (day, minute) integer sweep."""
    nz = ev_delta != 0
    if not nz.any():
        return 0
    dm, perm = (event_days[nz] * _MINUTES + event_minutes[nz]).sort()
    deltas = ev_delta[nz][perm].long()
    del nz, perm
    is_last = torch.ones_like(dm, dtype=torch.bool)
    is_last[:-1] = dm[:-1] != dm[1:]
    del dm
    return int(deltas.cumsum_(0).masked_fill_(~is_last, 0).amax())


def _evaluate_books(
    events: torch.Tensor, event_days: torch.Tensor, flow: torch.Tensor, *, tolerance: float
) -> tuple[int, int]:
    """Verify per-book flatness and compute (total_round_trips, max_active_symbols) in O(events) memory."""
    n_events = len(events)
    device = events.device
    book_keys = events // _MINUTES
    new_book = torch.ones(n_events, dtype=torch.bool, device=device)
    new_book[1:] = book_keys[1:] != book_keys[:-1]
    del book_keys
    book_idx = new_book.cumsum(0) - 1
    book_starts = torch.nonzero(new_book, as_tuple=True)[0]
    del new_book
    num_books = len(book_starts)
    book_lens = torch.empty_like(book_starts)
    book_lens[:-1] = book_starts[1:] - book_starts[:-1]
    book_lens[-1] = n_events - book_starts[-1]
    if (book_lens == 1).any():
        raise ValueError("every symbol must be flat before the session cutoff")
    pos_in_book = torch.arange(n_events, device=device) - book_starts[book_idx]
    del book_starts
    max_len = int(book_lens.max())

    if max_len * num_books <= 2 * n_events:
        trips, ev_delta = _score_book_group(flow, book_idx, pos_in_book, num_books, max_len, tolerance)
    else:
        trips = 0
        ev_delta = torch.empty(n_events, dtype=torch.int8, device=device)
        for lo, hi in _BUCKETS:
            if lo >= max_len:
                break
            book_mask = (book_lens > lo) & (book_lens <= hi)
            if not book_mask.any():
                continue
            sub_lens = book_lens[book_mask]
            event_mask = book_mask[book_idx]
            local_book = (book_mask.cumsum(0) - 1)[book_idx[event_mask]]
            sub_trips, sub_delta = _score_book_group(
                flow[event_mask], local_book, pos_in_book[event_mask], len(sub_lens), int(sub_lens.max()), tolerance
            )
            trips += sub_trips
            ev_delta[event_mask] = sub_delta
            del sub_lens, event_mask, local_book, sub_delta, book_mask
    del book_idx, book_lens, pos_in_book
    return trips, _max_active(event_days, events % _MINUTES, ev_delta)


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
    if len(length) != days or ((length != 210) & (length != _MINUTES)).any():
        raise ValueError("expected one full or short session length per date")
    if any(len(x) != len(d) for x in (s, m, px, qty)):
        raise ValueError("fill vectors must have the same length")

    gross = qty.new_zeros(days)
    turnover = qty.new_zeros(days)
    trips = active = 0
    if len(d):
        if (d.amin() < 0) | (d.amax() >= days) | (s.amin() < 0) | (s.amax() >= names):
            raise ValueError("day or symbol index outside the tape")
        cutoff = (length - _CUTOFF).to(torch.int16)
        if (m.amin() < 0) | (m > cutoff[d]).any():
            raise ValueError("fill outside the session or past the flat cutoff")
        del cutoff, length
        if not px.isfinite().all() or (px.amin() <= 0):
            raise ValueError("expected finite positive fill prices")
        if not qty.isfinite().all() or (qty == 0).any():
            raise ValueError("expected finite nonzero signed shares")

        tolerance = 8 * torch.finfo(qty.dtype).eps
        key = (d * names + s) * _MINUTES + m
        del d, s, m
        if len(key) > 1 and (key[1:] < key[:-1]).any():
            ordered, order = key.sort(stable=True)
            del key
            px, qty = px[order], qty[order]
            del order
        else:
            ordered = key
            del key

        has_duplicates = len(ordered) > 1 and bool((ordered[1:] == ordered[:-1]).any())
        if has_duplicates:
            first = torch.ones_like(ordered, dtype=torch.bool)
            first[1:] = ordered[1:] != ordered[:-1]
            if ((~first[1:]) & (px[1:] != px[:-1])).any():
                raise ValueError("simultaneous fills require one price per symbol")
            events, event_px = ordered[first], px[first]
            del ordered, px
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
        gross.scatter_add_(0, event_days, -cash)
        turnover.scatter_add_(0, event_days, cash.abs())
        del cash

        if has_duplicates:
            nonzero = flow != 0
            if not nonzero.all():
                events, event_days, flow = events[nonzero], event_days[nonzero], flow[nonzero]
            del nonzero

        if len(events):
            trips, active = _evaluate_books(events, event_days, flow, tolerance=tolerance)
        del events, event_days, flow

        if active > MAX_ACTIVE or 3 * active > MAX_CHANNELS:
            raise ValueError(f"Alpaca Basic budget exceeded: {active} active symbols, {3 * active} WS channels")

    net = gross - turnover * gross.new_tensor(COST_BPS)[:, None] / 20_000
    return Evaluation(sha256, dates, dict(zip(COST_BPS, net, strict=True)), _metrics(net), turnover, trips, active, 0)
