"""Offline turnover comparison on receipt-timed IEX prints."""

from collections.abc import Mapping, Sequence
from dataclasses import dataclass
from fractions import Fraction
from itertools import pairwise

import numpy as np

from .lagged import MAX_PRINT_DELAY, WINDOW, Gap, Tape

_CONTEXT = ("QQQ", "SPY")


@dataclass(frozen=True)
class TurnoverSignal:
    through_ns: int
    available_ns: int
    high: tuple[str, ...]
    low: tuple[str, ...]
    breadth: int
    spread_bp: float
    high_risk: bool

    def adverse(self, side: int) -> bool:
        """Flag only an existing selection in the research comparison."""
        if type(side) is not int or side not in (-1, 1):
            raise ValueError("expected a signed direction")
        return side * self.spread_bp <= -10


@dataclass(frozen=True)
class _Bar:
    opening: int
    close: int
    turnover: int


def _bars(tape: Tape, end: int) -> dict[int, _Bar]:
    start = end - 9 * WINDOW
    bounds = tape.trade_ns.searchsorted([start + i * WINDOW for i in range(10)])
    result = {}
    for i, (left, right) in enumerate(pairwise(bounds)):
        event = tape.trade_ns[left:right]
        received = tape.trade_ingest[left:right]
        delay = received - event
        known = (received < end + WINDOW) & (delay <= MAX_PRINT_DELAY)
        t = event[known]
        price = tape.price[left:right][known]
        volume = tape.volume[left:right][known]
        if (
            not t.size
            or np.any(delay[known] < 0)
            or np.any(price <= 0)
            or np.any(volume <= 0)
            or np.any(price[t == t[0]] != price[0])
            or np.any(price[t == t[-1]] != price[-1])
        ):
            continue
        # A block's microdollar turnover can exceed int64.
        total = sum(int(p) * int(q) for p, q in zip(price, volume, strict=True))
        result[i] = _Bar(int(price[0]), int(price[-1]), total)
    return result


def turnover_signal(
    tapes: Mapping[str, Tape],
    *,
    universe: Sequence[str],
    open_ns: int,
    close_ns: int,
    as_of_ns: int,
) -> TurnoverSignal:
    """Take the most recent scheduled comparison, with no reuse across gaps.

    Rank on six completed five-minute intervals. Compare subsequent returns over
    three intervals. The next interval is an embargo, even on a later replay.
    """
    if (
        any(type(x) is not int for x in (open_ns, close_ns, as_of_ns))
        or not 0 < open_ns <= as_of_ns < close_ns <= np.iinfo(np.int64).max
        or close_ns - open_ns not in (42 * WINDOW, 78 * WINDOW)
    ):
        raise ValueError("invalid session or observation clock")
    if (
        isinstance(universe, str)
        or len(universe) < 6
        or not all(isinstance(s, str) and s for s in universe)
        or len(set(universe)) != len(universe)
        or set(universe).intersection(_CONTEXT)
        or set(tapes) != set(universe).union(_CONTEXT)
    ):
        raise ValueError("expected the complete equity roster and both context tapes")
    slot = ((as_of_ns - open_ns) // WINDOW - 1) // 3 * 3
    end = open_ns + slot * WINDOW
    if slot < 9 or end + 4 * WINDOW >= close_ns:
        raise Gap("window")
    data = {s: _bars(t, end) for s, t in tapes.items()}
    if any(len(data[s]) != 9 for s in _CONTEXT):
        raise Gap("context")

    complete = {s for s in universe if len(data[s]) == 9}
    if len(complete) < 6 or 5 * len(complete) < 4 * len(universe):
        raise Gap("breadth")
    # Freeze membership before examining follow-through coverage.
    formation = range(6)
    turnover = {
        s: sum(data[s][i].turnover for i in formation) for s in universe if all(i in data[s] for i in formation)
    }
    ranked = sorted(turnover, key=lambda s: (-turnover[s], s))
    high, low = tuple(ranked[:3]), tuple(ranked[-3:])
    if not set(high + low) <= complete:
        raise Gap("member")

    def movement(symbols: tuple[str, ...]):
        return sum(Fraction(data[s][8].close, data[s][6].opening) for s in symbols)

    spread = (movement(high) - movement(low)) * 10_000 / 3
    # SPY risk is measured only during the ranking window.
    spy = (data["SPY"][i] for i in formation)
    variance = sum((Fraction(b.close - b.opening, b.opening) * 10_000) ** 2 for b in spy) / 6
    return TurnoverSignal(end, end + WINDOW, high, low, len(complete), float(spread), variance > 100)
