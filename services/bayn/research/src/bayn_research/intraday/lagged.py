"""Offline lagged IEX features. Input prices are integer micros, clocks UTC nanoseconds.

Inputs are a single symbol and session. Nothing here knows about accounts or order routing.
Exchange time defines the window. Ingest time limits what had arrived at the cut.
"""

from dataclasses import dataclass
from math import isfinite, log, log1p

import numpy as np
from scipy.stats import rankdata

from .quotes import TopOfBook

SECOND = 1_000_000_000
WINDOW = 300 * SECOND
QUOTE_AGE = 2 * SECOND
MAX_PRINT_DELAY = 5 * SECOND
_ALL_ROWS = slice(None)


class Gap(ValueError):
    """Missing evidence. Do not impute a price for shares already entered."""

    def __init__(self, reason: str, *, open_shares: int = 0):
        super().__init__(reason)
        self.open_shares = open_shares


@dataclass(frozen=True)
class Tape:
    quote_ns: np.ndarray
    quote_ingest: np.ndarray
    bid: np.ndarray
    ask: np.ndarray
    bid_size: np.ndarray
    ask_size: np.ndarray
    trade_ns: np.ndarray
    trade_ingest: np.ndarray
    price: np.ndarray
    volume: np.ndarray

    def __post_init__(self):
        for clock, *columns in (
            (self.quote_ns, self.quote_ingest, self.bid, self.ask, self.bid_size, self.ask_size),
            (self.trade_ns, self.trade_ingest, self.price, self.volume),
        ):
            for col in [clock, *columns]:
                if col.ndim != 1 or col.dtype != np.int64 or col.size != clock.size:
                    raise ValueError("each stream requires aligned int64 columns")
            if np.any(clock < 0) or np.any(clock[1:] < clock[:-1]) or np.any(columns[0] <= 0):
                raise ValueError("expected monotone event time and positive ingest clocks")

    def book(self, rows: slice | np.ndarray = _ALL_ROWS) -> TopOfBook:
        return TopOfBook.from_quotes(
            self.quote_ns[rows],
            self.bid[rows],
            self.ask[rows],
            self.bid_size[rows],
            self.ask_size[rows],
            shares_per_unit=1,
        )


@dataclass(frozen=True)
class Signal:
    cut_ns: int
    flow: float
    count: float
    depth: float
    spread_bp: float
    effective_bp: float
    return_bp: float
    risk_bp: float
    signed: int
    nonzero: int

    def __post_init__(self):
        if not all(isfinite(x) for x in self.features()) or min(self.spread_bp, self.risk_bp, self.effective_bp) <= 0:
            raise ValueError("invalid signal prices or realized risk")
        if (
            type(self.cut_ns) is not int
            or type(self.signed) is not int
            or self.signed < 1
            or type(self.nonzero) is not int
            or self.nonzero < 20
        ):
            raise ValueError("insufficient signal evidence")

    def features(self) -> tuple[float, ...]:
        return self.flow, self.count, self.depth, self.spread_bp, self.effective_bp, self.return_bp, self.risk_bp


def _known(event: np.ndarray, ingest: np.ndarray, cut: int) -> np.ndarray:
    lo, hi = event.searchsorted([cut - WINDOW, cut])
    return np.flatnonzero(ingest[lo:hi] < cut) + lo


def measure(tape: Tape, cut_ns: int) -> Signal:
    """Compute one [cut-5 min, cut) vector, without carrying in earlier quotes.

    Trade signs are reconstructed at the cut against strictly earlier exchange
    events. An empty or ambiguous last quote cannot be skipped to reuse an older one.
    """
    book = tape.book(_known(tape.quote_ns, tape.quote_ingest, cut_ns))
    if not book.valid.size or not book.valid[-1] or cut_ns - book.timestamp_ns[-1] > QUOTE_AGE:
        raise Gap("quote")
    # Historical recovery can republish a trade on a new offset. The archive
    # lacks venue IDs, and distinct fills can share time, price and size.
    t = _known(tape.trade_ns, tape.trade_ingest, cut_ns)
    delay = tape.trade_ingest[t] - tape.trade_ns[t]
    if np.any(delay < 0):
        raise Gap("trade_clock")
    t = t[delay <= MAX_PRINT_DELAY]
    times, price, size = tape.trade_ns[t], tape.price[t], tape.volume[t]
    if not t.size or cut_ns - times[-1] > 10 * SECOND or np.any(price <= 0) or np.any(size <= 0):
        raise Gap("trade")

    prior = book.timestamp_ns.searchsorted(times, side="left") - 1
    valid = (prior >= 0) & book.valid[prior] & (times - book.timestamp_ns[prior] <= QUOTE_AGE)
    mid = (book.bid_price[prior].astype(float) + book.ask_price[prior]) / 2
    buy, sell = valid & (price > mid), valid & (price < mid)
    signed = buy | sell
    if not signed.any():
        raise Gap("unsigned")
    effective = 20_000 * np.mean(np.abs(price[signed] / mid[signed] - 1))

    second = (times - (cut_ns - WINDOW)) // SECOND
    volume = np.bincount(second, size)
    value = np.bincount(second, price.astype(float) * size)
    vwap = value[volume > 0] / volume[volume > 0]
    returns = 10_000 * np.diff(np.log(vwap))
    nonzero = np.count_nonzero(returns)
    if nonzero < 20:
        raise Gap("risk")
    bid, ask = int(book.bid_price[-1]), int(book.ask_price[-1])
    return Signal(
        cut_ns,
        log1p(size[buy].sum(dtype=float)) - log1p(size[sell].sum(dtype=float)),
        log1p(buy.sum()) - log1p(sell.sum()),
        log(book.bid_shares[-1] / book.ask_shares[-1]),
        20_000 * (ask - bid) / (ask + bid),
        float(effective),
        10_000 * log(vwap[-1] / vwap[0]),
        float(np.linalg.norm(returns)),
        int(signed.sum()),
        int(nonzero),
    )


def cross_section(signals: dict[str, Signal]) -> dict[str, np.ndarray]:
    """Pass only the eligible equities. Context symbols never enter the ranks."""
    if len(signals) < 5:
        raise Gap("breadth")
    if len({s.cut_ns for s in signals.values()}) != 1:
        raise ValueError("mixed cuts")
    raw = np.array([s.features() for s in signals.values()])
    if not np.isfinite(raw).all():
        raise ValueError("non-finite feature")
    ranks = (rankdata(raw, method="average", axis=0) - 1) / (len(raw) - 1)
    return dict(zip(signals, np.column_stack((raw, ranks)), strict=True))
