import numpy as np
import pytest

from bayn_research.validation.fractional import rebalance


def _book():
    # Two strategy rows, one starting in cash and one holding ten shares.
    return {
        "cash": np.array([100.0, 0.0]),
        "shares": np.array([[0.0, 0.0], [10.0, 0.0]]),
        "previous": np.array([[0.0, 0.0], [120.0, 0.0]]),
        "weights": np.array([[0.005, 0.985], [0.0, 0.99]]),
        "cost_bps": np.array([0.0, 5.0]),
        "decision": np.array([10.0, 50.0]),
        "sell_bid": np.array([9.0, 49.0]),
        "sell_depth": np.array([50, 100]),
        "buy_ask": np.array([11.0, 51.0]),
        "buy_depth": np.array([50, 100]),
    }


def test_fractional_sales_fund_buys_only_after_fees_with_no_borrowing():
    args = _book()
    result = rebalance(**args)
    # The first row skips fifty cents. The second loses a dollar per share before the sell fills.
    np.testing.assert_allclose(result.buy_usd, [[0, 98.5], [0, 89.91]])
    np.testing.assert_allclose(result.sell_usd, [[0, 0], [90, 0]])
    np.testing.assert_allclose(result.shares, [[0, 98.5 / 51], [0, 89.91 / 51]])
    np.testing.assert_allclose(result.cash, [1.5, 90 * 0.9995 - 89.91 * 1.0005])
    np.testing.assert_array_equal(args["shares"], [[0, 0], [10, 0]])


def test_sale_does_not_depend_on_buy_quote_and_unfilled_buys_do_not_fund_others():
    args = _book()
    args["weights"][0] = [0.5, 0.5]
    args["buy_ask"][1] = 0
    args["buy_depth"][1] = 0
    result = rebalance(**args)
    np.testing.assert_allclose(result.buy_usd, [[50, 0], [0, 0]])
    np.testing.assert_allclose(result.requested_usd, [[50, 50], [0, 89.91]])
    np.testing.assert_allclose(result.cash, [50, 90 * 0.9995])
    np.testing.assert_allclose(result.sell_usd[1], [90, 0])


def test_unquoted_holdings_keep_the_prior_mark_without_funding_buys():
    args = _book()
    args["decision"][0] = 0
    args["cash"][1] = 100
    args["weights"][1] = [0.0, 0.25]
    result = rebalance(**args)
    np.testing.assert_allclose(result.sell_usd, 0)
    assert result.shares[1, 0] == 10
    assert result.buy_usd[1, 1] == 55


def test_rounding_and_depth_never_create_cash_or_short_sales():
    args = _book()
    args["sell_depth"][0] = 3
    args["buy_depth"][1] = 1
    args["buy_ask"][1] = 51.1456
    result = rebalance(**args)
    np.testing.assert_allclose(result.sell_usd[1], [27, 0])
    np.testing.assert_allclose(result.buy_usd[:, 1], [51.14, 26.97])
    assert result.shares[1, 0] == 7
    args["shares"][1, 0] = 0.3333339
    partial = rebalance(**args)
    assert partial.sell_usd[1, 0] == pytest.approx(0.333333 * 9)
    assert partial.shares[1, 0] == pytest.approx(0.0000009)


def test_missing_sell_cannot_finance_a_purchase():
    args = _book()
    args["sell_bid"][0] = args["sell_depth"][0] = 0
    result = rebalance(**args)
    assert result.shares[1].tolist() == [10, 0]
    assert result.cash[1] == 0


@pytest.mark.parametrize(
    ("name", "bad"),
    [
        ("buy_ask", [np.nan, 5]),
        ("buy_depth", [0, 2]),
        ("sell_depth", [2.5, 2]),
        ("weights", [[0.5, 0.51], [0, 0]]),
        ("weights", [[-0.2, 0.5], [0, 0]]),
        ("decision", [5]),
        ("cash", [10, -1]),
        ("shares", [[0, 0], [-1, 0]]),
        ("cost_bps", [0, np.inf]),
    ],
)
def test_bad_execution_inputs_are_rejected(name, bad):
    args = _book()
    args[name] = np.asarray(bad)
    with pytest.raises(ValueError):
        rebalance(**args)


@pytest.mark.parametrize("dtype", [np.uint8, np.int16, np.float32, np.float64])
def test_numerical_storage_does_not_turn_a_sale_into_a_buy(dtype):
    args = _book()
    args["weights"] = np.array([[1, 0], [0, 1]])
    args["shares"][1, 0] = 30
    result = rebalance(**{k: v.astype(dtype) for k, v in args.items()})
    # 30 shares at the bid release $270 before costs. Unsigned subtraction
    # and narrow products must not wrap when dollar targets fall.
    np.testing.assert_allclose(result.sell_usd[1], [270.0, 0.0], rtol=0, atol=1e-9)
    np.testing.assert_allclose(result.buy_usd[1], [0.0, 269.73], rtol=0, atol=1e-9)
    np.testing.assert_allclose(result.shares[1], [0.0, 269.73 / 51], rtol=0, atol=1e-9)


def test_batched_portfolios_do_not_share_capital_or_liquidity():
    config = _book()
    batched = rebalance(**config)
    for row in (0, 1):
        one = {
            k: v if k in ("decision", "sell_bid", "buy_ask", "sell_depth", "buy_depth") else v[row : row + 1]
            for k, v in config.items()
        }
        expected = rebalance(**one)
        for field in ("shares", "cash", "sell_usd", "requested_usd", "buy_usd"):
            np.testing.assert_array_equal(getattr(batched, field)[row], getattr(expected, field)[0])


@pytest.mark.parametrize(
    ("cash", "spend", "residual"), [(8398538.94, 8385960.00, 0.0), (8398538.939, 8385959.99, 0.009015)]
)
def test_exact_budget_and_real_shortfall_on_a_large_book(cash, spend, residual):
    result = rebalance(
        cash=np.array([cash]),
        shares=np.zeros((1, 1)),
        previous=np.zeros((1, 1)),
        weights=np.ones((1, 1)),
        cost_bps=np.array([15]),
        decision=np.ones(1),
        sell_bid=np.ones(1),
        sell_depth=np.ones(1),
        buy_ask=np.ones(1),
        buy_depth=np.array([10_000_000]),
    )
    assert result.buy_usd[0, 0] == spend
    assert result.cash[0] == pytest.approx(residual, abs=2e-9)
