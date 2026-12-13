"""Score scheduled equity fills in shares per dollar of session-opening NAV."""

from __future__ import annotations

from collections.abc import Sequence

import numpy as np
import torch

from .dataset import session_date
from .gates import COST_BPS, MAX_ACTIVE, MAX_CHANNELS, Evaluation, _metrics

_MINUTES = 390
_CUTOFF = 5
_DENSE_ACTIVE_LIMIT = 1 << 18
_BUCKETS = ((1, 2), (2, 4), (4, 8), (8, 16), (16, 32), (32, 64), (64, 128), (128, 256), (256, _MINUTES))

Vector = torch.Tensor | np.ndarray | Sequence[float]


def _vector(values: Vector, device: str, *, index: bool = False) -> torch.Tensor:
    raw = torch.as_tensor(values if isinstance(values, torch.Tensor) else np.asarray(values), device=device)
    if raw.ndim != 1 or raw.is_complex() or raw.dtype == torch.bool:
        raise ValueError("expected a one-dimensional numeric vector")
    if index and raw.numel() and raw.is_floating_point():
        raise ValueError("expected integer indices and session lengths")
    return raw.long() if index else raw


def _score_padded_changes(buf: torch.Tensor, tolerance: float) -> tuple[int, torch.Tensor]:
    """Score a (books, width) float64 change matrix in place on `buf`; return (trips, int8 delta_held)."""
    rounding = buf.abs()
    rounding.cumsum_(1).mul_(tolerance)
    buf.cumsum_(1)
    direction = (buf > rounding).to(torch.int8)
    rounding.neg_()
    direction.masked_fill_(buf < rounding, -1)
    del rounding
    if (direction[:, -1] != 0).any():
        raise ValueError("every symbol must be flat before the session cutoff")
    trips = int((direction[:, 0] != 0).sum())
    if direction.size(1) > 1:
        trips += int(((direction[:, 1:] != 0) & (direction[:, 1:] != direction[:, :-1])).sum())
    held = (direction != 0).to(torch.int8)
    del direction
    delta = torch.empty_like(held)
    delta[:, 0] = held[:, 0]
    if held.size(1) > 1:
        torch.sub(held[:, 1:], held[:, :-1], out=delta[:, 1:])
    del held
    return trips, delta


def _max_active_pairs(event_days: torch.Tensor, event_minutes: torch.Tensor, *, days: int) -> int:
    """Compute peak simultaneous active symbols when every book has exact length 2 (open, close)."""
    n_events = len(event_days)
    dm = event_days * _MINUTES + event_minutes
    if days * _MINUTES <= max(n_events * 2, _DENSE_ACTIVE_LIMIT):
        grid = torch.zeros((days, _MINUTES), dtype=torch.long, device=dm.device)
        one = torch.ones(1, dtype=torch.long, device=dm.device)
        half = n_events // 2
        grid.view(-1).scatter_add_(0, dm[0::2], one.expand(half))
        grid.view(-1).scatter_add_(0, dm[1::2], (-one).expand(half))
        return int(grid.cumsum_(1).amax())
    dm_sorted, perm = dm.sort()
    del dm
    deltas = torch.where((perm & 1) == 0, 1, -1)
    del perm
    is_last = torch.ones_like(dm_sorted, dtype=torch.bool)
    is_last[:-1] = dm_sorted[:-1] != dm_sorted[1:]
    del dm_sorted
    return int(deltas.cumsum_(0).masked_fill_(~is_last, 0).amax())


def _max_active(event_days: torch.Tensor, event_minutes: torch.Tensor, ev_delta: torch.Tensor, *, days: int) -> int:
    """Compute peak simultaneous active symbols from per-event int8 held transitions."""
    nz = ev_delta != 0
    if not nz.any():
        return 0
    dm = event_days[nz] * _MINUTES + event_minutes[nz]
    deltas = ev_delta[nz].long()
    del nz
    if days * _MINUTES <= max(len(dm) * 2, _DENSE_ACTIVE_LIMIT):
        grid = torch.zeros((days, _MINUTES), dtype=torch.long, device=dm.device)
        grid.view(-1).scatter_add_(0, dm, deltas)
        del dm, deltas
        return int(grid.cumsum_(1).amax())
    dm_sorted, perm = dm.sort()
    del dm
    deltas = deltas[perm]
    del perm
    is_last = torch.ones_like(dm_sorted, dtype=torch.bool)
    is_last[:-1] = dm_sorted[:-1] != dm_sorted[1:]
    del dm_sorted
    return int(deltas.cumsum_(0).masked_fill_(~is_last, 0).amax())


def _evaluate_books(
    events: torch.Tensor,
    event_days: torch.Tensor,
    flow: torch.Tensor,
    *,
    days: int,
    tolerance: float,
) -> tuple[int, int]:
    """Verify per-book flatness and compute (total_round_trips, max_active_symbols) in O(E) memory."""
    n_events = len(events)
    device = events.device
    book_keys = events // _MINUTES

    # Fast path for the common sparse case where every active book has exactly 2 nonzero events (open, close).
    if (
        n_events % 2 == 0
        and (book_keys[0::2] == book_keys[1::2]).all()
        and (n_events == 2 or (book_keys[1:-1:2] != book_keys[2::2]).all())
    ):
        del book_keys
        pair = flow.reshape(-1, 2)
        if ((pair[:, 0] + pair[:, 1]).abs() > (pair[:, 0].abs() + pair[:, 1].abs()) * tolerance).any():
            raise ValueError("every symbol must be flat before the session cutoff")
        trips = len(pair)
        del pair
        active = _max_active_pairs(event_days, events % _MINUTES, days=days)
        return trips, active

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
    max_len = int(book_lens.max())

    if max_len * num_books <= 2 * n_events:
        if (book_lens == max_len).all():
            del book_idx, book_starts, book_lens
            buf = flow.reshape(num_books, max_len).clone()
            trips, delta_mat = _score_padded_changes(buf, tolerance)
            del buf
            ev_delta = delta_mat.view(-1)
            del delta_mat
        else:
            pos_in_book = torch.arange(n_events, device=device) - book_starts[book_idx]
            del book_starts, book_lens
            buf = flow.new_zeros(num_books, max_len)
            buf[book_idx, pos_in_book] = flow
            trips, delta_mat = _score_padded_changes(buf, tolerance)
            del buf
            ev_delta = delta_mat[book_idx, pos_in_book]
            del delta_mat, book_idx, pos_in_book
    else:
        del book_starts
        trips = 0
        ev_delta = torch.empty(n_events, dtype=torch.int8, device=device)
        for lo, hi in _BUCKETS:
            if lo >= max_len:
                break
            book_mask = (book_lens > lo) & (book_lens <= hi)
            if not book_mask.any():
                continue
            event_mask = book_mask[book_idx]
            if hi == 2:
                pair = flow[event_mask].reshape(-1, 2)
                if ((pair[:, 0] + pair[:, 1]).abs() > (pair[:, 0].abs() + pair[:, 1].abs()) * tolerance).any():
                    raise ValueError("every symbol must be flat before the session cutoff")
                trips += len(pair)
                pair_delta = ev_delta.new_empty(len(pair), 2)
                pair_delta[:, 0] = 1
                pair_delta[:, 1] = -1
                ev_delta[event_mask] = pair_delta.view(-1)
                del pair, pair_delta, event_mask, book_mask
                continue
            sub_lens = book_lens[book_mask]
            width = int(sub_lens.max())
            sub_flow = flow[event_mask]
            sub_books = len(sub_lens)
            if (sub_lens == width).all():
                buf = sub_flow.reshape(sub_books, width)
                sub_trips, delta_mat = _score_padded_changes(buf, tolerance)
                ev_delta[event_mask] = delta_mat.view(-1)
                del buf, delta_mat
            else:
                local_book = torch.repeat_interleave(torch.arange(sub_books, device=device), sub_lens)
                local_starts = torch.zeros(sub_books, dtype=torch.long, device=device)
                if sub_books > 1:
                    local_starts[1:] = sub_lens[:-1].cumsum(0)
                local_pos = torch.arange(len(sub_flow), device=device) - local_starts[local_book]
                del local_starts
                buf = sub_flow.new_zeros(sub_books, width)
                buf[local_book, local_pos] = sub_flow
                sub_trips, delta_mat = _score_padded_changes(buf, tolerance)
                del buf
                ev_delta[event_mask] = delta_mat[local_book, local_pos]
                del delta_mat, local_book, local_pos
            trips += sub_trips
            del sub_lens, sub_flow, event_mask, book_mask
        del book_idx, book_lens

    active = _max_active(event_days, events % _MINUTES, ev_delta, days=days)
    return trips, active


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
    if not len(d):
        gross = qty.new_zeros(days)
        turnover = qty.new_zeros(days)
        net = gross - turnover * qty.new_tensor(COST_BPS)[:, None] / 20_000
        return Evaluation(sha256, dates, dict(zip(COST_BPS, net, strict=True)), _metrics(net), turnover, 0, 0, 0)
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

    has_duplicates = False
    if len(key) == 1 or (key[1:] > key[:-1]).all():
        events, event_px, flow = key, px, qty
        del key, px, qty
    else:
        if (key[1:] >= key[:-1]).all():
            ordered, px_ord, legs = key, px, qty
            del key, px, qty
            has_duplicates = True
        else:
            ordered, order = key.sort(stable=True)
            del key
            px_ord = px[order]
            legs = qty[order]
            del order, px, qty
            has_duplicates = bool((ordered[1:] == ordered[:-1]).any())

        if not has_duplicates:
            events, event_px, flow = ordered, px_ord, legs
            del ordered, px_ord, legs
        else:
            first = torch.ones_like(ordered, dtype=torch.bool)
            first[1:] = ordered[1:] != ordered[:-1]
            if ((~first[1:]) & (px_ord[1:] != px_ord[:-1])).any():
                raise ValueError("simultaneous fills require one price per symbol")
            events = ordered[first]
            event_px = px_ord[first]
            del ordered, px_ord
            group = first.cumsum(0) - 1
            del first
            flow = legs.new_zeros(len(events)).scatter_add_(0, group, legs)
            absolute = legs.new_zeros(len(events)).scatter_add_(0, group, legs.abs())
            del legs, group
            flow.masked_fill_(flow.abs() <= absolute * tolerance, 0)
            del absolute

    cash = flow * event_px
    del event_px
    event_days = events // (_MINUTES * names)
    gross = flow.new_zeros(days).scatter_add_(0, event_days, -cash)
    turnover = flow.new_zeros(days).scatter_add_(0, event_days, cash.abs())
    del cash

    if has_duplicates:
        nonzero = flow != 0
        if not nonzero.all():
            events = events[nonzero]
            event_days = event_days[nonzero]
            flow = flow[nonzero]
        del nonzero

    if not len(events):
        trips = 0
        active = 0
    else:
        trips, active = _evaluate_books(events, event_days, flow, days=days, tolerance=tolerance)
    del events, event_days, flow

    if active > MAX_ACTIVE or 3 * active > MAX_CHANNELS:
        raise ValueError(f"Alpaca Basic budget exceeded: {active} active symbols, {3 * active} WS channels")

    net = gross - turnover * gross.new_tensor(COST_BPS)[:, None] / 20_000
    return Evaluation(sha256, dates, dict(zip(COST_BPS, net, strict=True)), _metrics(net), turnover, trips, active, 0)
