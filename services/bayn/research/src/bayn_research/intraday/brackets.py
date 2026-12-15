"""Offline exchange-time labels for alternative profit limits on one filled bracket.

The entry, protective stop, size and deadline are identical across variants. Prices
use one integer unit throughout (e.g. microdollars), timestamps are UTC nanoseconds.
A touch is a conditional price, never evidence of a fill or a confirmed cancellation.
"""

from collections.abc import Mapping, Sequence
from dataclasses import dataclass
from typing import Literal

import numpy as np

from .prints import PrintClass, classify_prints
from .quotes import IntVector, TopOfBook, _int64_vector

_SECOND = 1_000_000_000


def _positive(value: int) -> bool:
    return type(value) is int and 0 < value < 2**63


@dataclass(frozen=True)
class Bracket:
    shares: int  # Positive long, negative short.
    limit: int
    target: int
    stop: int
    stop_limit: int
    first_ns: int
    last_ns: int
    deadline_ns: int

    def __post_init__(self):
        if type(self.shares) is not int or not _positive(abs(self.shares)):
            raise ValueError("expected a signed, nonzero whole share quantity")
        if not all(_positive(p) for p in (self.limit, self.target, self.stop, self.stop_limit)):
            raise ValueError("invalid bracket prices")
        if self.shares > 0:
            valid = self.stop_limit <= self.stop < self.limit < self.target
        else:
            valid = self.stop_limit >= self.stop > self.limit > self.target
        if not valid:
            raise ValueError("crossed bracket")
        if (
            not all(_positive(t) for t in (self.first_ns, self.last_ns, self.deadline_ns))
            or not self.first_ns <= self.last_ns < self.deadline_ns
        ):
            raise ValueError("bracket must be filled before its deadline")


@dataclass(frozen=True)
class Exit:
    """at_ns is the time of the touch or the first unresolved event, never a slot release."""

    reason: Literal["target", "stop", "during_entry", "insufficient_depth", "stop_unresolved", "deadline", "gap"]
    at_ns: int
    price: int | None = None
    elected_ns: int | None = None


def _expiry(clock: np.ndarray, position: Bracket, age: int) -> int:
    """A late recovery cannot repair a gap on a path that may already have exited."""
    begin = clock.searchsorted(position.first_ns, "left") - 1
    if begin < 0:
        return position.first_ns
    finish = clock.searchsorted(position.deadline_ns, "left")
    times = clock[begin:finish]
    holes = np.flatnonzero(np.diff(times) > age)
    last = int(times[holes[0]] if holes.size else times[-1])
    return max(position.first_ns, last + age + 1)


def compare_targets(
    position: Bracket,
    book: TopOfBook,
    trade_ns: IntVector,
    trade_price: IntVector,
    trade_size: IntVector,
    conditions: Sequence[Sequence[str]],
    *,
    targets: Mapping[str, int],
) -> dict[str, Exit]:
    """Compare precommitted targets against the original control, using one symbol's tape.

    Pass a complete regular-session book in shares and condition-coded prints, including
    pre-entry history. Require fresh evidence through each label (5 s quotes, 10 s prints).
    Only in-spread @ and F prints backed by a strictly preceding quote within 1 s may
    elect a stop. It wins ties, then needs a new full-size touch within 20 s. A thinner
    touch may have partially filled. No second sale or assumed discretionary close follows.
    """
    long = position.shares > 0
    baseline = position.target
    arms = {"control": baseline}
    for name, goal in targets.items():
        if not isinstance(name, str) or not name.strip() or name in arms:
            raise ValueError("expected a unique variant distinct from control")
        if not _positive(goal) or (goal < baseline if long else goal > baseline):
            raise ValueError("only an unchanged or farther profit limit is allowed")
        arms[name] = goal

    times = _int64_vector(trade_ns, "trade_ns")
    prices = _int64_vector(trade_price, "trade_price")
    if np.any(times[1:] < times[:-1]):
        raise ValueError("print times must be ordered")
    begin, end = position.first_ns, position.deadline_ns
    labels = classify_prints(book, times, prices, trade_size, conditions, end_ns=end, max_age_ns=_SECOND)
    regular = np.fromiter((tuple(c) in (("@",), ("F",), ("@", "F"), ("F", "@")) for c in conditions), dtype=bool)
    qualified = regular & (labels <= PrintClass.AT_ASK)
    beyond = prices <= position.stop if long else prices >= position.stop
    adverse = regular & beyond & (times >= begin) & (times < end)
    elections = np.flatnonzero(adverse & qualified)
    stop = int(times[elections[0]]) if elections.size else end
    uncertain = np.flatnonzero(adverse & (labels >= PrintClass.INVALID) & (labels <= PrintClass.MISSING))
    t = book.timestamp_ns
    # An invalid book at entry or afterwards can hide a partial fill, even with a unique timestamp.
    prior = max(0, t.searchsorted(begin, "left") - 1)
    invalid = np.flatnonzero(~book.valid[prior : t.searchsorted(end, "left")])
    gap = min(
        max(begin, int(t[prior + invalid[0]])) if invalid.size else end,
        _expiry(t[book.valid], position, 5 * _SECOND),
        _expiry(times[qualified], position, 10 * _SECOND),
        int(times[uncertain[0]]) if uncertain.size else end,
    )
    price, depth = (book.bid_price, book.bid_shares) if long else (book.ask_price, book.ask_shares)
    active = book.valid & (t >= begin) & (t < end)

    def touch(limit: int, mask: np.ndarray) -> int | None:
        crossed = price >= limit if long else price <= limit
        hits = np.flatnonzero(active & mask & crossed)
        return int(hits[0]) if hits.size else None

    def mark(goal: int) -> Exit:
        j = touch(goal, t < stop)
        hit = int(t[j]) if j is not None else stop
        if gap < end and gap <= hit:
            return Exit("gap", gap)
        if hit == end:
            return Exit("deadline", end)
        if hit <= position.last_ns:
            return Exit("during_entry", hit)
        if j is not None:
            if depth[j] < abs(position.shares):
                return Exit("insufficient_depth", hit)
            return Exit("target", hit, goal)
        until = min(end, stop + 20 * _SECOND)
        k = touch(position.stop_limit, (t > stop) & (t <= until))
        when = int(t[k]) if k is not None else until
        if gap < end and gap <= when:
            return Exit("gap", gap, elected_ns=stop)
        if k is None:
            return Exit("stop_unresolved", until, elected_ns=stop)
        if depth[k] < abs(position.shares):
            return Exit("insufficient_depth", when, elected_ns=stop)
        return Exit("stop", when, position.stop_limit, stop)

    return {name: mark(goal) for name, goal in arms.items()}
