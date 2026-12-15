"""Paired omission tests on a frozen set of Jev selections and settled executions.

No callbacks or portfolio simulation. Individual filters can only remove whole
slots. Cash flows, both legs and all posted fees come from the same control.
"""

import re
from collections.abc import Mapping, Sequence
from dataclasses import dataclass
from fractions import Fraction
from typing import Literal

from .lagged import WINDOW
from .lagged_replay import Candidate


def _positive(*values: int) -> bool:
    return all(type(x) is int and x > 0 for x in values)


@dataclass(frozen=True)
class Slot:
    candidate: Candidate
    as_of_ns: int
    decision_hash: str

    def __post_init__(self):
        if not isinstance(self.candidate, Candidate) or not self.candidate.selected or not _positive(self.as_of_ns):
            raise ValueError("expected an original selection and its observation clock")
        if not isinstance(self.decision_hash, str) or not re.fullmatch("[a-f0-9]{64}", self.decision_hash):
            raise ValueError("expected the decision digest")


@dataclass(frozen=True)
class Vote:
    available_ns: int
    expires_ns: int
    omit: bool

    def __post_init__(self):
        if (
            type(self.omit) is not bool
            or not _positive(self.available_ns, self.expires_ns)
            or not 0 < self.expires_ns - self.available_ns <= 3 * WINDOW
        ):
            raise ValueError("expected a time-bounded omission decision")


@dataclass(frozen=True)
class Fill:
    at_ns: int
    shares: int  # buys positive, sells negative
    price_micros: int


@dataclass(frozen=True)
class Approval:
    """Final risk-approved terms. An empty tuple requires a confirmed nonfill."""

    shares: int
    limit_micros: int
    fills: tuple[Fill, ...]


@dataclass(frozen=True)
class RiskRejection:
    """Verified terminal risk block for an original selection with zero intents and orders."""

    cycle: str
    decision_hash: str
    terminal_reason: Literal["BLOCKED_RISK"]
    intents: int
    orders: int

    def __post_init__(self):
        if (
            type(self.cycle) is not str
            or not self.cycle.strip()
            or type(self.decision_hash) is not str
            or not re.fullmatch("[a-f0-9]{64}", self.decision_hash)
        ):
            raise ValueError("expected rejected cycle and decision digest")
        if type(self.terminal_reason) is not str or self.terminal_reason != "BLOCKED_RISK":
            raise ValueError("expected terminal BLOCKED_RISK evidence")
        if type(self.intents) is not int or type(self.orders) is not int or self.intents != 0 or self.orders != 0:
            raise ValueError("expected integer zero intents and orders")


@dataclass(frozen=True)
class Book:
    filled: int
    turnover_micros: int
    net_micros: int

    def stressed(self, bp: int) -> Fraction:
        if type(bp) is not int or bp < 0:
            raise ValueError("expected nonnegative integer basis points")
        return self.net_micros - Fraction(self.turnover_micros * bp, 10_000)


def _cash(slot: Slot, order: Approval) -> Book:
    if (
        not isinstance(order, Approval)
        or not _positive(order.shares, order.limit_micros)
        or not isinstance(order.fills, tuple)
    ):
        raise ValueError("expected verified terms and frozen fills")
    side = slot.candidate.side
    prior = slot.as_of_ns
    position = cash = turnover = 0
    closing = False
    for fill in order.fills:
        if (
            not isinstance(fill, Fill)
            or not _positive(fill.at_ns, fill.price_micros)
            or fill.at_ns <= prior
            or type(fill.shares) is not int
            or fill.shares == 0
        ):
            raise ValueError("invalid or ambiguous fill")
        prior = fill.at_ns
        change = side * fill.shares
        if change > 0:
            if closing or side * (fill.price_micros - order.limit_micros) > 0:
                raise ValueError("entry violates the approval or reopens the position")
        else:
            closing = True
        position += change
        if not 0 <= position <= order.shares:
            raise ValueError("fill exceeds approved size or crosses flat")
        amount = fill.shares * fill.price_micros
        turnover += abs(amount)
        cash -= amount
    if position:
        raise ValueError("unresolved position")
    return Book(int(bool(order.fills)), turnover, cash)


@dataclass(frozen=True)
class Comparison:
    control: Book
    shadow: Book | None
    kept: tuple[str, ...]
    omitted: tuple[str, ...]
    gaps: tuple[tuple[str, str], ...]
    risk_rejected: tuple[str, ...]
    paired_delta_micros: int | None
    _omitted_legs: tuple[Book, ...]
    _unknown_legs: tuple[Book, ...] | None

    def net_bounds(self, bp: int) -> tuple[Fraction, Fraction] | None:
        """Hindsight limits if every missing, late or stale vote could go either way.

        Charge the original fees in every completion. Stress each round trip before
        deciding which side of the range it affects. Invalid bindings have no range.
        """
        base = self.control.stressed(bp)
        if self._unknown_legs is None:
            return None
        lower = upper = base - sum(leg.stressed(bp) for leg in self._omitted_legs)
        for leg in self._unknown_legs:
            amount = leg.stressed(bp)
            if amount > 0:
                lower -= amount
            else:
                upper -= amount
        return lower, upper


def _paired(
    control: Book,
    legs: dict[Slot, Book],
    rejected: tuple[Slot, ...],
    votes: Mapping[Slot, Vote],
) -> Comparison:
    kept, omitted, gaps = [], [], []
    rejected_slots = set(rejected)
    mismatch = (
        not all(type(slot) is Slot for slot in votes)
        or not votes.keys() <= (legs.keys() | rejected_slots)
        or any(type(votes[slot]) is not Vote for slot in rejected_slots if slot in votes)
    )
    filled, turnover, net = control.filled, control.turnover_micros, control.net_micros
    for slot, leg in legs.items():
        key = slot.candidate.cycle
        vote = votes.get(slot)
        if mismatch:
            gaps.append((key, "mismatch"))
        elif vote is None:
            gaps.append((key, "missing"))
        elif type(vote) is not Vote:
            gaps.append((key, "invalid"))
        elif vote.available_ns > slot.as_of_ns:
            gaps.append((key, "late"))
        elif vote.expires_ns <= slot.as_of_ns:
            gaps.append((key, "stale"))
        elif vote.omit:
            filled -= leg.filled
            turnover -= leg.turnover_micros
            net -= leg.net_micros
            omitted.append(key)
        else:
            kept.append(key)
    by_cycle = {slot.candidate.cycle: leg for slot, leg in legs.items()}
    boundable = not mismatch and all(why in {"missing", "late", "stale"} for _, why in gaps)
    return Comparison(
        control,
        None if gaps or mismatch else Book(filled, turnover, net),
        tuple(kept),
        tuple(omitted),
        tuple(gaps),
        tuple(slot.candidate.cycle for slot in rejected),
        net - control.net_micros if kept or omitted else None,
        tuple(by_cycle[key] for key in omitted),
        tuple(by_cycle[key] for key, _ in gaps) if boundable else None,
    )


def compare(
    roster: Sequence[Slot],
    settled: Mapping[Slot, Approval | RiskRejection],
    filters: Mapping[str, Mapping[Slot, Vote]],
    *,
    fees_micros: int,
    net_micros: int,
) -> dict[str, Comparison]:
    """Reconcile the complete control first. Assess each filter on that ledger.

    A gap prevents a full shadow result. The paired difference only describes
    slots with timely votes. Fees stay fixed even when all trades are omitted.
    """
    if type(fees_micros) is not int or fees_micros < 0 or type(net_micros) is not int:
        raise ValueError("expected posted charges and net in integer microdollars")
    if (
        not isinstance(roster, Sequence)
        or not isinstance(settled, Mapping)
        or not all(type(s) is Slot for s in roster)
        or not all(type(s) is Slot for s in settled)
        or len({s.candidate.cycle for s in roster}) != len(roster)
        or len({s.decision_hash for s in roster}) != len(roster)
        or set(roster) != settled.keys()
    ):
        raise ValueError("expected one explicit resolution per original selection")
    if not isinstance(filters, Mapping) or not filters or not all(isinstance(k, str) and k.strip() for k in filters):
        raise ValueError("expected named research filters")
    legs: dict[Slot, Book] = {}
    rejected: list[Slot] = []
    for slot in roster:
        resolution = settled[slot]
        if type(resolution) is Approval:
            legs[slot] = _cash(slot, resolution)
        elif type(resolution) is RiskRejection:
            resolution.__post_init__()
            if resolution.cycle != slot.candidate.cycle or resolution.decision_hash != slot.decision_hash:
                raise ValueError("expected risk rejection bound to the selection")
            rejected.append(slot)
        else:
            raise ValueError("expected one explicit resolution per original selection")
    control = Book(
        sum(v.filled for v in legs.values()),
        sum(v.turnover_micros for v in legs.values()),
        sum(v.net_micros for v in legs.values()) - fees_micros,
    )
    if control.net_micros != net_micros:
        raise ValueError("control does not reconcile")
    rejected_slots = tuple(rejected)
    return {name: _paired(control, legs, rejected_slots, votes) for name, votes in filters.items()}
