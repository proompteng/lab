import numpy as np
import pytest

from bayn_research.models import b0_intraday_lps_execution, sec_nlp_lazy_prices
from bayn_research.validation.causality import assert_strict_causality
from bayn_research.validation.portfolio import OpeningReplay

CLOSE = 3


@pytest.fixture
def bars():
    rng = np.random.default_rng(22)
    close = 100 * np.cumprod(1 + rng.normal(0.002, 0.01, (48, 6)), axis=0)
    opened = np.vstack((close[0], close[:-1]))
    return np.stack(
        (opened, np.maximum(opened, close) * 1.2, np.minimum(opened, close) * 0.8, close, close * 10, opened), axis=-1
    )


def test_rejects_future_bar_leakage(bars):
    def future_open(panel):
        return np.roll(panel[..., 0] / 100, -1, axis=0)

    with pytest.raises(AssertionError, match="future-bar shock at decision 8"):
        assert_strict_causality(future_open, bars, close_column=CLOSE, decisions=[8])


def test_rejects_same_print_close_sizing_even_with_lagged_targets(bars):
    def resize_at_fill(panel):
        close = panel[..., CLOSE]
        weights = np.full_like(close, 1 / close.shape[1])
        # A causal target weight is not a causal order. Both the NAV and the
        # price in this simulated MOC sizing rule use the print being traded.
        held = 0.001 * np.arange(1, close.shape[1] + 1)
        fill_nav = 0.25 + close @ held
        return weights * fill_nav[:, None] / close - held

    with pytest.raises(AssertionError, match="same-print close shock at decision 8"):
        assert_strict_causality(resize_at_fill, bars, close_column=CLOSE, decisions=[8])


def test_rejects_nonfinite_or_unaligned_orders(bars):
    with pytest.raises(AssertionError, match="orders must be finite"):
        assert_strict_causality(lambda panel: panel[:, :, CLOSE] * np.nan, bars, close_column=CLOSE)
    with pytest.raises(AssertionError, match="aligned"):
        assert_strict_causality(lambda panel: panel[:-1, :, CLOSE], bars, close_column=CLOSE)


def _opening_orders(panel, aims, *, long_only):
    dates = np.datetime64("2023-01-01") + np.arange(len(panel))
    orders = (
        OpeningReplay(dates, panel)
        .run(aims, (5, 10), annual_borrow=0 if long_only else 0.005, long_only=long_only, record_order_units=True)
        .order_units
    )
    assert orders is not None
    return orders.swapaxes(0, 1)


@pytest.mark.parametrize("method", ["inverse_vol", "inverse_variance", "shrinkage_rp"])
def test_two_sleeve_allocation_sizes_before_the_close(bars, method):
    panel = bars[:, :2]

    def orders(data):
        close = data[..., CLOSE]
        returns = np.vstack((np.zeros((1, 2)), close[1:] / close[:-1] - 1))
        first = b0_intraday_lps_execution.allocation_weights(returns, 5, method, 0.5)
        targets = np.column_stack((first, 1 - first))
        # These targets are already tagged with their execution session; OpeningReplay
        # expects them tagged with the session that produced the signal.
        aims = np.vstack((targets[1:], targets[-1]))
        return _opening_orders(data, aims, long_only=True)

    assert np.any(orders(panel)[5:] != 0)
    assert_strict_causality(orders, panel, close_column=CLOSE)


def test_filing_portfolio_uses_lagged_units_in_opening_replay(bars):
    def orders(panel):
        close = panel[..., CLOSE]
        gk20 = np.full_like(close, 0.02)
        loadings = np.empty((*close.shape, 0))
        sectors = np.zeros(close.shape[1], dtype=int)
        scores = close / close[0] - 1
        targets, _ = sec_nlp_lazy_prices.build_portfolio(scores, gk20, loadings, sectors, cadence=4, phase=1)
        return _opening_orders(panel, np.vstack((targets[1:], targets[-1])), long_only=False)

    observed = orders(bars)
    assert observed.min() < 0 < observed.max()
    assert_strict_causality(orders, bars, close_column=CLOSE)
