"""Stress a frozen rule on open marks (session, symbol, bar). Targets are shares per initial NAV."""

from __future__ import annotations

import math
from collections.abc import Callable, Mapping
from dataclasses import dataclass

import numpy as np

Signal = Callable[[np.ndarray, Mapping[str, float]], np.ndarray]


@dataclass(frozen=True)
class Replay:
    gross: np.ndarray
    turnover: np.ndarray
    net: np.ndarray


def _targets(signal: Signal, visible: np.ndarray, params: Mapping[str, float]) -> np.ndarray:
    targets = np.asarray(signal(visible.copy(), dict(params)), dtype=np.float64)
    if targets.shape != visible.shape or not np.isfinite(targets).all():
        raise ValueError("signal must return finite share targets on the original bar grid")
    return targets


def check_replication(
    prices: np.ndarray,
    max_bars: np.ndarray,
    independent_targets: np.ndarray,
    filled: np.ndarray,
    baseline: Replay,
    rt_bps: float,
) -> None:
    """Rebuild each base execution with a separate scalar ledger. Do not reuse the simulated fills to price it."""
    for day, end in enumerate(max_bars):
        cash = []
        for name, tape in enumerate(prices[day]):
            shares = 0.0
            for bar in range(1, end):
                if bar == end - 1:
                    target = 0.0
                elif math.isfinite(tape[bar - 1]) and math.isfinite(tape[bar]):
                    target = independent_targets[day, name, bar - 1]
                else:
                    target = shares
                if not math.isclose(target, filled[day, name, bar], abs_tol=1e-12, rel_tol=0):
                    raise ValueError(f"replication target mismatch at {day}/{name}/{bar}")
                if target != shares:
                    cash.append((shares - target) * tape[bar])
                    shares = target
        gross = math.fsum(cash)
        turnover = math.fsum(map(abs, cash))
        for metric, expected in (("gross", gross), ("turnover", turnover), ("net", gross - turnover * rt_bps / 20_000)):
            if not math.isclose(expected, getattr(baseline, metric)[day], abs_tol=1e-12, rel_tol=0):
                raise ValueError(f"replication {metric} mismatch at {day}")


def run_stresses(
    prices: np.ndarray,
    max_bars: np.ndarray,
    signal: Signal,
    replica: Signal,
    parameters: Mapping[str, float],
    *,
    rt_bps: float = 2.0,
    seed: int = 0,
) -> dict[str, Replay]:
    """Require independent base targets, then shock one assumption at a time without refitting.

    The last scheduled open is reserved for liquidation, including on short days.
    Missed observations and missed fills retain the previous position, never tomorrow's price.
    """
    px = np.asarray(prices, dtype=np.float64)
    count = np.asarray(max_bars)
    if (
        px.ndim != 3
        or not px.size
        or count.shape != (len(px),)
        or count.dtype.kind not in "iu"
        or (count < 3).any()
        or (count > px.shape[2]).any()
    ):
        raise ValueError("expected (sessions, names, bars) and scheduled session lengths")
    if signal is replica:
        raise ValueError("supply a separate clean-room implementation")
    if (
        not math.isfinite(rt_bps)
        or rt_bps <= 0
        or not parameters
        or any(isinstance(v, bool) or not math.isfinite(v) for v in parameters.values())
    ):
        raise ValueError("require a positive RT cost and finite tunable parameters")
    bar = np.arange(px.shape[2])
    last = count[:, None, None] - 1
    px = np.where(bar <= last, px, np.nan)
    if np.isinf(px).any() or (px <= 0).any():
        raise ValueError("invalid execution marks")

    def replay(
        visible: np.ndarray, params: Mapping[str, float], *, delay: int = 1, borrow: np.ndarray | None = None
    ) -> tuple[Replay, np.ndarray]:
        orders = _targets(signal, visible, params)
        if borrow is not None:
            orders = np.where(borrow, orders, np.maximum(orders, 0))
        events = np.zeros_like(px)
        events[..., delay:] = orders[..., :-delay]
        seen = np.isfinite(visible)
        can_fill = np.zeros_like(seen)
        can_fill[..., delay:] = seen[..., :-delay] & seen[..., delay:]
        previous = np.maximum.accumulate(np.where(can_fill, bar, 0), axis=2)
        filled = np.where(bar < last, np.take_along_axis(events, previous, axis=2), 0)
        flow = np.diff(filled, axis=2, prepend=0.0)
        if ((flow != 0) & ~np.isfinite(px)).any():
            raise ValueError("no execution mark at required liquidation")
        notional = np.where(flow != 0, flow * px, 0)
        gross = -notional.sum((1, 2))
        turnover = np.abs(notional).sum((1, 2))
        return Replay(gross, turnover, gross - turnover * rt_bps / 20_000), filled

    base, filled = replay(px, parameters)
    check_replication(px, count, _targets(replica, px, parameters), filled, base, rt_bps)
    results = {"baseline": base}
    for factor in (2, 3):
        results[f"cost_{factor}x"] = Replay(
            base.gross, base.turnover, base.gross - factor * base.turnover * rt_bps / 20_000
        )
    results["latency_1bar"] = replay(px, parameters, delay=2)[0]
    rng = np.random.default_rng(seed)
    drop = (rng.random(px.shape) < 0.05) & (bar < last)
    results["missing_5pct"] = replay(np.where(drop, np.nan, px), parameters)[0]
    borrow = rng.random((*px.shape[:2], 1)) >= 0.20
    results["no_borrow_20pct"] = replay(px, parameters, borrow=borrow)[0]
    for name, value in parameters.items():
        for scale in (0.9, 1.1):
            results[f"{name}_{scale:.1f}x"] = replay(px, {**parameters, name: value * scale})[0]
    return results
