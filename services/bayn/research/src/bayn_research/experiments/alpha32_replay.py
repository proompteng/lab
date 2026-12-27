"""Fixed-share research replay on exact observed SIP prices and causal order clocks."""

from __future__ import annotations

from dataclasses import dataclass

import numpy as np

from bayn_research.data.alpha32_sip import FINAL, LAST_PRINT, LATE_OPEN, NINE55, OPEN, PENULTIMATE, TEN, Tape
from bayn_research.experiments.alpha32_protocol import BORROW, FEES, GROSS, Trial
from bayn_research.experiments.alpha32_strategy import Plan, variance_share


@dataclass(frozen=True)
class Replay:
    returns: np.ndarray
    turnover: np.ndarray
    borrow: np.ndarray
    gross_contributions: np.ndarray
    orders_at_probe: np.ndarray | None
    unfilled: int
    nonfinal_close_fills: int
    unintended_overnight_name_sessions: int
    terminal_open_names: int
    max_filled_diagonal_share: float


def replay(
    tape: Tape,
    trial: Trial,
    plan: Plan,
    sigma: np.ndarray,
    *,
    costs: tuple[int, ...] = FEES,
    exact_close: bool = False,
    probe: int | None = None,
) -> Replay:
    dates, marks = tape.dates, tape.marks
    t, a = sigma.shape
    if (
        marks.shape != (t, a, 7)
        or plan.weights.shape != (t, a)
        or plan.rebalance.shape != (t,)
        or not np.isfinite(plan.weights).all()
        or np.any(np.abs(plan.weights).sum(axis=1) > GROSS + 1e-12)
    ):
        raise ValueError("misaligned ALPHA-32 replay")
    cash = np.ones(len(costs))
    fees = np.asarray(costs) / 10_000
    units = np.zeros((len(costs), a))
    last = np.zeros(a)
    prior_nav = cash.copy()
    returns, turnover, borrow = (np.zeros((len(costs), t)) for _ in range(3))
    contribution = np.zeros((t, a))
    unfilled = nonfinal = unexpected = 0
    filled_share = 0.0
    probe_orders = None
    five = costs.index(5) if 5 in costs else 0
    calendar = dates.astype("datetime64[D]").astype(np.int64)
    overnight, flat = trial.clock == "overnight", trial.clock in ("next-open", "intraday")

    def execute(
        day: int, traded_value: np.ndarray, order: np.ndarray, price: np.ndarray, *, closing: bool = False
    ) -> None:
        nonlocal last, unfilled, nonfinal
        quoted = np.isfinite(price)
        wanted = order[five] != 0
        unfilled += int(np.count_nonzero(wanted & ~quoted))
        if closing:
            nonfinal += int(np.count_nonzero(wanted & quoted & ~np.isfinite(marks[day, :, FINAL])))
        trade = np.where(quoted, order, 0)
        gains = trade * np.where(quoted, price, 0)
        traded_value[:] += gains[five]
        notional = np.abs(gains).sum(axis=-1)
        cash[:] -= gains.sum(axis=-1) + fees * notional
        turnover[:, day] += notional
        units[:] += trade
        last = np.where(quoted, price, last)

    for day in range(t):
        start = units[five] * last
        traded_value = np.zeros(a)
        prior_short_charge = ((-units).clip(min=0) @ last) * (
            BORROW * (calendar[day] - calendar[max(0, day - 1)]) / 365
        )
        cash -= prior_short_charge
        borrow[:, day] = prior_short_charge

        if overnight and day:
            execute(day, traded_value, -units, marks[day, :, OPEN])

        if trial.clock == "next-open":
            ref = marks[day - 1, :, FINAL] if day else np.full(a, np.nan)
            entry = marks[day, :, OPEN]
        elif overnight:
            ref, entry = marks[day, :, PENULTIMATE], marks[day, :, LATE_OPEN]
        else:
            ref, entry = marks[day, :, NINE55], marks[day, :, TEN]
        if plan.rebalance[day] and not (overnight and day == t - 1):
            # Hold the unpriced units; do not invent order size from a subsequent execution mark.
            last = np.where(np.isfinite(ref), ref, last)
            nav = cash + units @ last
            target = np.divide(nav[:, None] * plan.weights[day], ref, out=units.copy(), where=np.isfinite(ref))
            order = target - units
            if day == probe:
                probe_orders = order.copy()
            execute(day, traded_value, order, entry)
            risk = variance_share(units[five] * last, sigma[day])
            filled_share = max(filled_share, float(risk.max()))
            if flat:
                cost = (-units).clip(min=0) @ last * (BORROW / 252)
                cash -= cost
                borrow[:, day] += cost
        close = marks[day, :, FINAL]
        if not exact_close:
            # Same-session recovery uses only a real close in the registered final half hour.
            close = np.where(tape.last_slot[day] >= tape.slots[day] - 6, marks[day, :, LAST_PRINT], close)
        if flat or day == t - 1:
            execute(day, traded_value, -units, close, closing=True)
        if flat:
            unexpected += int(np.count_nonzero(units[five]))
        # The last real close may mark unresolved holdings, but only execute() changes share ownership.
        last = np.where(np.isfinite(marks[day, :, LAST_PRINT]), marks[day, :, LAST_PRINT], last)
        closing = units * last
        nav = cash + closing.sum(axis=1)
        if not np.isfinite(nav).all() or np.any(nav <= 0):
            raise ValueError(f"non-positive ALPHA-32 NAV on {dates[day]}")
        contribution[day] = (closing[five] - start - traded_value) / prior_nav[five]
        returns[:, day] = nav / prior_nav - 1
        turnover[:, day] /= prior_nav
        borrow[:, day] /= prior_nav
        prior_nav = nav
    return Replay(
        returns,
        turnover,
        borrow,
        contribution,
        probe_orders,
        unfilled,
        nonfinal,
        unexpected,
        int(np.count_nonzero(units[five])),
        filled_share,
    )
