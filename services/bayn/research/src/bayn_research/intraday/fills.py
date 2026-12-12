"""Score scheduled equity fills in shares per dollar of session-opening NAV."""

from __future__ import annotations

from collections.abc import Sequence

import numpy as np
import torch

from .dataset import session_date
from .gates import COST_BPS, MAX_ACTIVE, MAX_CHANNELS, Evaluation, _metrics

_MINUTES = 390
_CUTOFF = 5

Vector = torch.Tensor | np.ndarray | Sequence[float]


def _vector(values: Vector, device: str, *, index: bool = False) -> torch.Tensor:
    raw = torch.as_tensor(values if isinstance(values, torch.Tensor) else np.asarray(values), device=device)
    if raw.ndim != 1 or raw.is_complex() or raw.dtype == torch.bool:
        raise ValueError("expected a one-dimensional numeric vector")
    if index and raw.numel() and raw.is_floating_point():
        raise ValueError("expected integer indices and session lengths")
    return raw.long() if index else raw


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
    if ((d < 0) | (d >= days) | (s < 0) | (s >= names)).any():
        raise ValueError("day or symbol index outside the tape")
    if ((m < 0) | (m > length[d] - _CUTOFF)).any():
        raise ValueError("fill outside the session or past the flat cutoff")
    if not px.isfinite().all() or (px <= 0).any():
        raise ValueError("expected finite positive fill prices")
    if not qty.isfinite().all() or (qty == 0).any():
        raise ValueError("expected finite nonzero signed shares")

    key = (d * names + s) * _MINUTES + m
    ordered, order = key.sort(stable=True)
    px = px[order]
    first = torch.ones_like(ordered, dtype=torch.bool)
    first[1:] = ordered[1:] != ordered[:-1]
    if ((~first[1:]) & (px[1:] != px[:-1])).any():
        raise ValueError("simultaneous fills require one price per symbol")
    events = ordered[first]
    group = first.cumsum(0) - 1
    legs = qty[order]
    flow = qty.new_zeros(len(events)).scatter_add_(0, group, legs)
    absolute = qty.new_zeros(len(events)).scatter_add_(0, group, legs.abs())
    tolerance = 8 * torch.finfo(qty.dtype).eps
    flow.masked_fill_(flow.abs() <= absolute * tolerance, 0)
    cash = flow * px[first]
    event_days = events // (_MINUTES * names)
    gross = qty.new_zeros(days).scatter_add_(0, event_days, -cash)
    turnover = qty.new_zeros(days).scatter_add_(0, event_days, cash.abs())

    books, row = torch.unique_consecutive(events // _MINUTES, return_inverse=True)
    changes = qty.new_zeros(len(books), _MINUTES)
    changes[row, events % _MINUTES] = flow
    holdings = changes.cumsum(1)
    rounding = changes.abs().cumsum(1) * tolerance
    direction = holdings.sign().masked_fill_(holdings.abs() <= rounding, 0)
    if (direction[:, -1] != 0).any():
        raise ValueError("every symbol must be flat before the session cutoff")
    previous = torch.nn.functional.pad(direction[:, :-1], (1, 0))
    held = direction != 0
    trips = int((held & (previous != direction)).sum())
    active = int(
        torch.zeros((days, _MINUTES), dtype=torch.long, device=device).index_add_(0, books // names, held.long()).amax()
    )
    if active > MAX_ACTIVE or 3 * active > MAX_CHANNELS:
        raise ValueError(f"Alpaca Basic budget exceeded: {active} active symbols, {3 * active} WS channels")

    net = gross - turnover * qty.new_tensor(COST_BPS)[:, None] / 20_000
    return Evaluation(sha256, dates, dict(zip(COST_BPS, net, strict=True)), _metrics(net), turnover, trips, active, 0)
