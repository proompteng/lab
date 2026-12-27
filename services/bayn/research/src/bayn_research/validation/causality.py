"""Counterfactual checks at the order-sizing boundary, not the P&L boundary."""

from __future__ import annotations

from collections.abc import Callable, Iterable

import numpy as np

UNIT_ATOL = 1e-12


def assert_strict_causality(
    preclose_orders: Callable[[np.ndarray], np.ndarray],
    bars: np.ndarray,
    *,
    close_column: int,
    decisions: Iterable[int] | None = None,
) -> None:
    """Assert that future bars and the execution close cannot change signed share/unit orders.

    Both input and output are time-major. The input's last axis holds bar fields;
    the output contains actual sized orders (zero when not trading), not weights,
    notional at the fill, or returns. Pass all time-varying strategy inputs that
    need shocking through the panel. Keep the callback deterministic and use
    fixtures that actually trade, including rebalance and liquidation dates.

    Compare the entire decision prefix after shocking later rows, and compare
    the order at t after changing only the close field at t in both directions.
    Use a fixture whose strategy accepts these counterfactual prices. Missing
    observations stay missing. By default test every row; larger/expensive
    replays can name the decision rows whose orders they need to verify.
    """
    panel = np.asarray(bars, dtype=np.float64)
    if panel.ndim < 2 or len(panel) < 2 or not 0 <= close_column < panel.shape[-1]:
        raise ValueError("expected at least two time-major bars and a valid close column")
    cuts = tuple(range(len(panel)) if decisions is None else decisions)
    if not cuts or any(t < 0 or t >= len(panel) for t in cuts):
        raise ValueError("expected at least one valid decision row")

    def run(data: np.ndarray) -> np.ndarray:
        orders = np.array(preclose_orders(data.copy()), dtype=np.float64, copy=True)
        if orders.ndim == 0 or len(orders) != len(panel) or orders.size == 0:
            raise AssertionError("expected nonempty time-major orders aligned to the bars")
        if not np.isfinite(orders).all():
            raise AssertionError("pre-close unit orders must be finite")
        return orders

    baseline = run(panel)

    def assert_unchanged(data: np.ndarray, rows: slice, shock: str, t: int) -> None:
        orders = run(data)
        if orders.shape != baseline.shape:
            raise AssertionError(f"{shock} at decision {t} changed the order shape")
        np.testing.assert_allclose(
            orders[rows], baseline[rows], rtol=0, atol=UNIT_ATOL, err_msg=f"{shock} at decision {t}"
        )

    rng = np.random.default_rng(22)
    # Vary shocks across assets and dates; uniform rescaling can hide rank and return leakage.
    future_scales = rng.uniform(0.8, 1.2, size=(*panel.shape[:-1], 1))
    close_moves = rng.uniform(0.07, 0.15, size=panel.shape[:-1])
    for t in cuts:
        if t + 1 < len(panel):
            future = panel.copy()
            future[t + 1 :] *= future_scales[t + 1 :]
            assert_unchanged(future, slice(t + 1), "future-bar shock", t)
        for direction in (-1, 1):
            same_print = panel.copy()
            same_print[t, ..., close_column] *= 1 + direction * close_moves[t]
            assert_unchanged(same_print, slice(t, t + 1), "same-print close shock", t)
