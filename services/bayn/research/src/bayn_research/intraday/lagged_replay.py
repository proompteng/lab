"""Purged predictions and shadow-only diagnostics. A veto can only remove an existing selection.

Realized bracket PnL stays outside these functions. A mark is a pair of historical
touches, neither a broker fill nor a replay of the protective order lifecycle.
"""

from collections.abc import Sequence
from dataclasses import dataclass
from math import isfinite, log
from typing import Literal

import numpy as np
from sklearn.ensemble import HistGradientBoostingRegressor
from sklearn.linear_model import Ridge
from sklearn.pipeline import make_pipeline
from sklearn.preprocessing import StandardScaler

from .lagged import QUOTE_AGE, WINDOW, Gap, Signal
from .quotes import MatchStatus, TopOfBook


@dataclass(frozen=True)
class Example:
    open_ns: int
    close_ns: int
    cut_ns: int
    symbol: str
    features: tuple[float, ...]
    context: tuple[float, float, float, float] | None

    def validate_training_clock(self):
        if not self.open_ns + 2 * WINDOW <= self.cut_ns < self.cut_ns + WINDOW < self.close_ns:
            raise ValueError("training label crosses a session or is too early")
        if (self.cut_ns - self.open_ns) % WINDOW:
            raise ValueError("training requires five minute grid")


def label(row: Example, book: TopOfBook) -> float:
    """Exchange-time forward midpoint, used for training only, never a predictor."""
    t = row.cut_ns
    if not row.open_ns + WINDOW <= t < t + WINDOW < row.close_ns:
        raise Gap("label_clock")
    when = np.array([t, t + WINDOW])
    idx = book.timestamp_ns.searchsorted(when, side="right") - 1
    if (idx < 0).any() or not book.valid[idx].all() or (when - book.timestamp_ns[idx] > QUOTE_AGE).any():
        raise Gap("label_quote")
    start, end = book.bid_price[idx].astype(float) + book.ask_price[idx]
    return 10000 * log(end / start)


@dataclass(frozen=True)
class Forecast:
    dates: tuple[int, ...]
    observations: int
    predictions: tuple[float, ...]


def forecast(
    model: Literal["ridge", "local", "context"],
    sessions: Sequence[int],
    training: Sequence[tuple[Example, float]],
    targets: Sequence[Example],
) -> Forecast:
    """One out-of-sample session. Embargo the previous session even if it had no valid labels."""
    if model not in ("ridge", "local", "context"):
        raise ValueError("unknown model")
    if not targets or len({t.open_ns for t in targets}) != 1 or sorted(set(sessions)) != list(sessions):
        raise ValueError("expected ordered sessions and one forecast session")
    target = targets[0].open_ns
    usable = set(sessions[: max(0, sessions.index(target) - 1)])
    x_train, y_train, x_target = [], [], []
    keys = set()
    for t in targets:
        if not t.open_ns + WINDOW <= t.cut_ns < t.close_ns:
            raise Gap("cut_clock")
        if model == "context" and t.context is None:
            raise Gap("context")
        x_target.append(t.features + (t.context if model == "context" else ()))
    for row, y in training:
        if row.open_ns not in usable or (model == "context" and row.context is None):
            continue
        row.validate_training_clock()
        if row.close_ns >= target:
            raise ValueError("training session overlaps target")
        key = row.open_ns, row.cut_ns, row.symbol
        if key in keys:
            raise ValueError("duplicate example")
        keys.add(key)
        x_train.append(row.features + (row.context if model == "context" else ()))
        y_train.append(y)
    dates = tuple(sorted({k[0] for k in keys}))
    if len(dates) < 6:
        raise Gap("history")
    if not all(np.all(np.isfinite(a)) for a in (x_train, y_train, x_target)):
        raise ValueError("nonfinite inputs")
    if model == "ridge":
        fit = make_pipeline(StandardScaler(), Ridge(alpha=10))
    else:
        fit = HistGradientBoostingRegressor(
            max_iter=80,
            max_depth=3,
            min_samples_leaf=64,
            learning_rate=0.05,
            l2_regularization=1,
            early_stopping=False,
            random_state=61015,
        )
    pred = fit.fit(x_train, y_train).predict(x_target)
    return Forecast(dates, len(y_train), tuple(float(p) for p in pred))


@dataclass(frozen=True)
class Candidate:
    cycle: str
    symbol: str
    proposal: str
    selected: bool
    side: int
    shares: int
    limit: int
    spread_bp: float

    def __post_init__(self):
        if type(self.selected) is not bool or not all(
            isinstance(k, str) and k.strip() for k in (self.cycle, self.symbol, self.proposal)
        ):
            raise ValueError("missing decision identity")
        if (
            type(self.side) is not int
            or self.side not in (-1, 1)
            or not all(type(v) is int and v > 0 for v in (self.shares, self.limit))
        ):
            raise ValueError("invalid funded proposal")
        if not isfinite(self.spread_bp) or self.spread_bp <= 0:
            raise ValueError("invalid decision spread")


@dataclass(frozen=True)
class Score:
    edge_bp: float
    verdict: Literal["rejected", "veto", "retain"]


def score(row: Candidate, signal: Signal, prediction_bp: float, fee_bp: float) -> Score:
    spreads = row.spread_bp, signal.spread_bp, signal.effective_bp
    if not all(map(isfinite, (*spreads, fee_bp, prediction_bp))) or min(*spreads, fee_bp) < 0:
        raise ValueError("invalid price or cost")
    edge = prediction_bp * row.side - max(spreads) - 2 - fee_bp
    if not row.selected:
        return Score(edge, "rejected")
    return Score(edge, "retain" if edge > 0 else "veto")


def match_rejection(control: Candidate, rejected: Sequence[Candidate]) -> Candidate | None:
    """Match on direction and observed spread. No future prices or scores available."""
    if not control.selected:
        raise ValueError("expected original selection")
    eligible = (
        r
        for r in rejected
        if not r.selected and r.cycle == control.cycle and r.symbol != control.symbol and r.side == control.side
    )
    return min(eligible, key=lambda r: (abs(control.spread_bp - r.spread_bp), r.symbol, r.proposal), default=None)


@dataclass(frozen=True)
class Mark:
    shares: int
    request: int
    entry: int
    exit: int
    request_quote_ns: int
    entry_quote_ns: int
    exit_quote_ns: int
    net: float


def mark(
    row: Candidate,
    book: TopOfBook,
    created_ns: int,
    request_lag_ns: int,
    fill_lag_ns: int,
    close_ns: int,
    *,
    fee_bp: float,
    slippage_bp: float = 1.0,
    depth: float = 1.0,
    one_share: bool = False,
    horizon_ns: int = WINDOW,
) -> Mark:
    """Measure crossing at request and fill. Both clocks start at decision creation.

    Size is fixed using entry liquidity only. A later gap leaves that quantity
    unpriced. Slippage is charged separately from a limit-respecting touch.
    """
    clocks = (created_ns, request_lag_ns, fill_lag_ns, close_ns, horizon_ns)
    if (
        not all(type(t) is int for t in clocks)
        or created_ns <= 0
        or not 0 <= request_lag_ns <= fill_lag_ns
        or horizon_ns <= 0
    ):
        raise ValueError("invalid execution clock")
    if not 0 < depth <= 1 or not all(isfinite(v) and v >= 0 for v in (fee_bp, slippage_bp)):
        raise ValueError("invalid costs or depth")
    request_time = created_ns + request_lag_ns
    entry_time = created_ns + fill_lag_ns
    exit_time = entry_time + horizon_ns
    if exit_time >= close_ns - WINDOW:
        raise Gap("close")
    hits = book.match([request_time, entry_time, exit_time], [row.side, row.side, -row.side], max_age_ns=QUOTE_AGE)
    for i, leg in enumerate(("request", "entry")):
        if not hits.matched[i]:
            raise Gap(leg + "_" + MatchStatus(hits.status[i]).name.lower())
        if row.side * (int(hits.price[i]) - row.limit) > 0:
            raise Gap(leg + "_limit")
    qty = min(1 if one_share else row.shares, int(depth * int(hits.available_shares[1])))
    if qty < 1:
        raise Gap("entry_depth")
    if not hits.matched[2]:
        raise Gap("exit_" + MatchStatus(hits.status[2]).name.lower(), open_shares=qty)
    if int(depth * int(hits.available_shares[2])) < qty:
        raise Gap("exit_depth", open_shares=qty)
    request, entry, exit_px = map(int, hits.price)
    sell = entry if row.side < 0 else exit_px
    cost = (slippage_bp * (entry + exit_px) + fee_bp * sell) / 10000
    net = qty * (row.side * (exit_px - entry) - cost) / 1e6
    return Mark(qty, request, entry, exit_px, *map(int, hits.quote_ns), net)
