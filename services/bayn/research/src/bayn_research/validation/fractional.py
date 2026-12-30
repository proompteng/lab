"""Cash-only, quote-priced fractional rebalances for independent research books."""

from dataclasses import dataclass

import numpy as np


@dataclass(frozen=True)
class Rebalance:
    cash: np.ndarray
    shares: np.ndarray
    sell_usd: np.ndarray
    requested_usd: np.ndarray
    buy_usd: np.ndarray


def _checked(shape: tuple[int, ...], *arrays: np.ndarray) -> tuple[np.ndarray, ...]:
    for x in arrays:
        if x.shape != shape or x.dtype.kind not in "iuf" or not np.isfinite(x).all() or np.any(x < 0):
            raise ValueError("Expected finite nonnegative inputs on matching axes")
    # Signed differences and price * depth can wrap in the input storage type.
    return tuple(x.astype(np.float64, copy=False) for x in arrays)


def _floor(value: np.ndarray, scale: int) -> np.ndarray:
    # Restore exact decimal boundaries such as 0.29 * 100 after binary conversion.
    return np.floor(np.nextafter(value * scale, np.inf)) / scale


def rebalance(
    *,
    cash: np.ndarray,
    shares: np.ndarray,
    previous: np.ndarray,
    weights: np.ndarray,
    cost_bps: np.ndarray,
    decision: np.ndarray,
    sell_bid: np.ndarray,
    sell_depth: np.ndarray,
    buy_ask: np.ndarray,
    buy_depth: np.ndarray,
) -> Rebalance:
    """Rebalance each row independently. Columns are instruments. Depth is in shares.

    Use a decision midpoint, then a later bid for sales, then an ask for purchases.
    A zero price means no quote. Carry the previous dollar value of an unpriced
    position for sizing only. A missed sale releases no buying power.
    """
    if shares.ndim != 2 or not shares.size:
        raise ValueError("Expected a nonempty matrix of share counts")
    rows, names = shares.shape
    cash, cost_bps = _checked((rows,), cash, cost_bps)
    shares, previous, weights = _checked((rows, names), shares, previous, weights)
    decision, sell_bid, sell_depth, buy_ask, buy_depth = _checked(
        (names,), decision, sell_bid, sell_depth, buy_ask, buy_depth
    )
    if np.any(weights.sum(axis=1) > 1 + 1e-12) or np.any(cost_bps >= 10_000):
        raise ValueError("Invalid cash budget or cost")
    for price, depth in ((sell_bid, sell_depth), (buy_ask, buy_depth)):
        if np.any((price > 0) != (depth > 0)) or np.any(depth != np.floor(depth)):
            raise ValueError("Expected a price and whole-share depth together")

    tradable = decision > 0
    marked = np.where(tradable, shares * decision, previous)
    equity = cash + marked.sum(axis=1)
    change = np.where(tradable, weights * equity[:, None] - marked, 0)
    cost = cost_bps / 10_000

    sell = np.divide(-change, decision, out=np.zeros_like(change, dtype=float), where=change <= -1)
    quantity = np.minimum(_floor(np.minimum(sell, shares), 1_000_000), np.minimum(shares, sell_depth))
    quantity = np.where(quantity * sell_bid >= 1, quantity, 0)
    proceeds = quantity * sell_bid
    available = cash + proceeds.sum(axis=1) * (1 - cost)

    # Reserve all requested purchases before using any later ask or displayed size.
    budget = available / (1 + cost)
    demand = np.where(change >= 1, change, 0)
    total = demand.sum(axis=1)
    scale = np.divide(budget, total, out=np.ones_like(budget), where=total > budget)
    requested = _floor(demand * scale[:, None], 100)
    requested = np.where(requested >= 1, requested, 0)
    paid = np.minimum(requested, _floor(buy_ask * buy_depth, 100))
    paid = np.where(paid >= 1, paid, 0)
    bought = np.divide(paid, buy_ask, out=np.zeros_like(paid), where=buy_ask > 0)
    remaining = available - paid.sum(axis=1) * (1 + cost)
    # The divide, sum and fee multiplication each round. Allow a few units
    # of last-place error per book, capped at one hundredth of a cent.
    roundoff = np.minimum(8 * np.spacing(available), 0.0001)
    if not np.isfinite(remaining).all() or np.any(remaining < -roundoff):
        raise ArithmeticError("Cash budget exceeded")
    return Rebalance(remaining.clip(min=0), shares - quantity + bought, proceeds, requested, paid)
