"""Fixed-share ALPHA-25 development replay at actual RTH 5m close marks."""

from __future__ import annotations

from dataclasses import dataclass

import numpy as np

from bayn_research.experiments.alpha25_data import ENTRY

FEES = (0, 2, 5, 10, 15, 25)
BORROW = 0.005


@dataclass(frozen=True)
class Marks:
    prior: np.ndarray
    entry: np.ndarray
    close: np.ndarray

    @classmethod
    def from_cube(cls, close: np.ndarray, slots: np.ndarray) -> Marks:
        final = np.take_along_axis(close, slots[:, None, None] - 1, axis=2)[..., 0]
        return cls(close[..., ENTRY - 1], close[..., ENTRY], final)


def replay(
    dates: np.ndarray,
    marks: Marks,
    targets: np.ndarray,
    rebalance: np.ndarray,
    *,
    intraday: bool,
    probe: int | None = None,
) -> dict[str, np.ndarray]:
    """Replay independent fit masks and costs, with intent fixed at the preceding observed bar.

    Cash and fractional shares compound exactly. An unquoted fill is rejected;
    carried positions use the last mark until another observed mark arrives.
    """
    panels, sessions, assets = targets.shape
    if (
        marks.entry.shape != (sessions, assets)
        or marks.prior.shape != marks.entry.shape
        or marks.close.shape != marks.entry.shape
        or len(dates) != sessions
        or rebalance.shape != dates.shape
        or rebalance.dtype != np.bool_
        or not np.isfinite(targets).all()
        or np.any(np.abs(targets).sum(axis=-1) > 0.85 + 1e-6)
    ):
        raise ValueError("misaligned or invalid replay inputs")
    for mark in (marks.prior, marks.entry, marks.close):
        if np.isinf(mark).any() or (mark <= 0).any():
            raise ValueError("observed execution marks must be finite and positive")
    costs = np.asarray(FEES)[None, :] / 10_000
    shape = (panels, len(FEES))
    cash = np.ones(shape, dtype=np.float64)
    units = np.zeros((*shape, assets), dtype=np.float64)
    previous = cash.copy()
    returns = np.zeros((*shape, sessions), dtype=np.float64)
    turnover, borrow = np.zeros_like(returns), np.zeros_like(returns)
    unfilled = np.zeros(panels, dtype=np.int64)
    orders = np.zeros((panels, len(FEES), assets), dtype=np.float64)
    preclose_targets = np.zeros_like(orders)
    # A leave-one-name stress is already trained independently; retain actual gross attribution as a second check.
    contribution = np.zeros((panels, sessions, assets), dtype=np.float64)
    last = np.zeros(assets, dtype=np.float64)
    fee5 = FEES.index(5)
    calendar = dates.astype("datetime64[D]").astype(np.int64)

    for day in range(sessions):
        start = units[:, fee5] * last
        overnight = (-units).clip(min=0) @ last * (BORROW * (calendar[day] - calendar[max(0, day - 1)]) / 365)
        cash -= overnight
        borrow[..., day] += overnight
        last = np.where(np.isfinite(marks.prior[day]), marks.prior[day], last)
        if rebalance[day]:
            nav = cash + units @ last
            aim = np.divide(
                nav[..., None] * targets[:, day, None, :],
                marks.prior[day],
                out=np.zeros_like(units),
                where=np.isfinite(marks.prior[day]),
            )
            order = aim - units
            if day == probe:
                orders[:] = order
                preclose_targets[:] = aim
            can_fill = np.isfinite(marks.entry[day])
            unfilled += np.count_nonzero((order[:, fee5] != 0) & ~can_fill, axis=-1)
            traded = np.where(can_fill, order, 0)
            fill = np.where(can_fill, marks.entry[day], 0)
            notional = np.abs(traded) @ fill
            cash -= traded @ fill + costs * notional
            turnover[..., day] += notional
            units += traded
            start += traded[:, fee5] * fill
            if intraday:
                same_day = (-units).clip(min=0) @ np.where(can_fill, fill, last) * (BORROW / 252)
                cash -= same_day
                borrow[..., day] += same_day

        last = np.where(np.isfinite(marks.entry[day]), marks.entry[day], last)
        can_close = np.isfinite(marks.close[day])
        last = np.where(can_close, marks.close[day], last)
        closing = units * last
        contribution[:, day] = (closing[:, fee5] - start) / previous[:, fee5, None]
        if intraday or day == sessions - 1:
            unfilled += np.count_nonzero((units[:, fee5] != 0) & ~can_close, axis=-1)
            filled = np.where(can_close, closing, 0)
            notional = np.abs(filled).sum(axis=-1)
            cash += filled.sum(axis=-1) - costs * notional
            turnover[..., day] += notional
            units = np.where(can_close, 0, units)
        nav = cash + units @ last
        if np.any(~np.isfinite(nav) | (nav <= 0)):
            raise ValueError(f"non-positive marked NAV on {dates[day]}")
        returns[..., day] = nav / previous - 1
        turnover[..., day] /= previous
        borrow[..., day] /= previous
        previous = nav
    if np.any(units != 0):
        raise ValueError("positions remain unliquidated at the end of development")
    return {
        "returns": returns,
        "turnover": turnover,
        "borrow": borrow,
        "probe_orders": orders,
        "probe_targets": preclose_targets,
        "unfilled_orders_5bp": unfilled,
        "gross_contributions_5bp": contribution,
    }
