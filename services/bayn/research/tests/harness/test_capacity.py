from dataclasses import replace

import numpy as np
import pytest
from hypothesis import given
from hypothesis import strategies as st

from bayn_research.harness.evaluator import COST_BPS, NAV_USD, Costs, capacity_curve

# Synthetic fee rates for an exact cash audit, not a regulatory rate table.
FEES = Costs(
    sec_per_million=10,
    taf_per_share=0.005,
    taf_max_per_sale=0.4,
    colab_usd=7,
    jev_api_usd=3,
    participation_limit=0.01,
    sqrt_impact=0.5,
    kyle_usd_per_share=0.001,
)


def curve(depth=None, fees=FEES):
    return capacity_curve(
        np.array([[0.1, -0.1]]),
        np.array([[100, 100]]),
        np.array([[110, 90]]),
        adv_usd=np.full((1, 2), 1e6),
        daily_volatility=np.full((1, 2), 0.02),
        full_spread_bps=np.full((1, 2), 2),
        costs=fees,
        depth_shares=depth,
    )


def test_hand_computed_partial_long_and_short_sell_fees():
    result = curve(np.array([[90, 80]]))[100_000]
    assert result.fill_ratio == pytest.approx(0.85)
    assert result.gross_usd == pytest.approx(1700)
    turnover = 9000 + 9900 + 8000 + 7200
    impact = 0.01 * sum(v * np.sqrt(v / 1e6) for v in [9000, 9900, 8000, 7200]) + 2 * 0.001 * (90**2 + 80**2)
    breakdown = {"spread": 3.41, "impact": impact, "sec": 0.179, "taf": 0.8, "colab": 7, "jev_api": 3}
    assert result.costs_usd == pytest.approx(breakdown)
    for bp in COST_BPS:
        cost = sum(breakdown.values()) + turnover * bp / 20000
        assert result.all_in_cost_usd[bp] == pytest.approx(cost)
        assert result.daily_net[bp][0] == pytest.approx((1700 - cost) / 100_000)


def test_no_quote_is_not_a_fill_and_costs_are_charged_once():
    result = curve(np.zeros((1, 2)))[1_000_000]
    assert result.fill_ratio == result.gross_usd == 0
    assert result.all_in_cost_usd[1] == 10
    assert result.daily_net[1][0] == pytest.approx(-10 / 1_000_000)
    assert curve()[1_000_000].fill_ratio == pytest.approx(0.1)
    assert curve()[1_000_000_000].fill_ratio == pytest.approx(0.0001)
    with pytest.raises(ValueError, match="participation"):
        curve(fees=replace(FEES, participation_limit=1.01))


def test_missing_quotes_on_idle_days_and_unfilled_requests_preserve_calendar():
    prices = np.array([[np.nan], [np.nan], [100.0]])
    depth = np.array([[20], [0], [100]])

    def with_depth():
        return capacity_curve(
            np.array([[0], [0.1], [0.1]]),
            prices,
            prices,
            adv_usd=prices * 10_000,
            daily_volatility=prices * 0.0002,
            full_spread_bps=prices * 0.02,
            costs=FEES,
            depth_shares=depth,
        )

    result = with_depth()[100_000]
    assert result.fill_ratio == 0.5
    assert result.daily_net[2].shape == (3,)
    np.testing.assert_allclose(result.daily_net[2][:2], -10 / 3 / 100_000)
    assert result.daily_net[2].sum() == pytest.approx(-result.all_in_cost_usd[2] / 100_000)
    depth[1] = 1
    with pytest.raises(ValueError, match="finite"):
        with_depth()


def test_date_specific_rates_and_fee_cap():
    one = np.ones((3, 1))
    result = capacity_curve(
        one * 0.01,
        one * 100,
        one * 100,
        adv_usd=one * 1e6,
        daily_volatility=one * 0,
        full_spread_bps=one * 0,
        costs=replace(
            FEES, sec_per_million=np.array([0, 5, 10]), taf_per_share=np.array([0, 0.1, 0.01]), kyle_usd_per_share=0
        ),
    )[100_000]
    assert result.costs_usd["sec"] == pytest.approx(0.015)
    assert result.costs_usd["taf"] == pytest.approx(0.5)
    assert result.all_in_cost_usd[5] == pytest.approx(10.515 + 1.5)
    assert result.daily_net[5].sum() == pytest.approx(-12.015 / 100_000)


@given(st.integers(1, 1000), st.integers(1, 10000), st.integers(1, 500))
def test_capacity_and_impact_monotonic(participation, volume, weight):
    col = np.ones((2, 1))
    points = capacity_curve(
        col * weight / 1000,
        col * 100,
        col * 100,
        adv_usd=col * volume * 1e6,
        daily_volatility=col * 0.02,
        full_spread_bps=col * 3,
        costs=replace(FEES, participation_limit=participation / 1000),
    )
    assert tuple(points) == NAV_USD == (100_000, 1_000_000, 10_000_000, 100_000_000, 1_000_000_000)
    ratios = np.array([v.fill_ratio for v in points.values()])
    assert np.all((ratios > 0) & (ratios <= 1 + 1e-14))
    assert np.all(np.diff(ratios) <= 1e-14)
    for name in ("spread", "sec", "taf", "impact"):
        assert np.all(np.diff([v.costs_usd[name] for v in points.values()]) >= -1e-12)
    for point in points.values():
        assert np.all(np.diff([point.daily_net[bp][0] for bp in COST_BPS]) < 0)
