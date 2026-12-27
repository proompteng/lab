from collections import Counter
from dataclasses import replace

import numpy as np
import pytest

from bayn_research.models.crypto_funding_carry import (
    ALPACA_SYMBOLS,
    DAILY_TURNOVER_CAP,
    DAY_MS,
    DEV_END,
    FUNDING_MS,
    ORDER_TURNOVER_CAP,
    OVERLAP_START,
    PUBLIC_START,
    SYMBOLS,
    Tape,
    _admit_archive,
    _fold_sharpes,
    _vetoes,
    close_aims,
    load_dev,
    registered_grid,
    replay,
)
from bayn_research.validation.cpcv import annualized_sharpe


@pytest.fixture(scope="module")
def tape():
    dates = np.arange(OVERLAP_START, OVERLAP_START + np.timedelta64(160, "D"))
    t = np.arange(len(dates))
    close = np.exp(t[:, None] * [0.0026, 0.0018, -0.0013] + 0.01 * np.sin(t[:, None] / [3, 4, 5]))
    prices = np.stack((close * 1.002, close), axis=-1)
    funding = np.tile([0.0003, -0.0002, -0.001], (len(t), 1))
    for arr in (dates, prices, funding):
        arr.flags.writeable = False
    return Tape(dates, ("BTC", "ETH", "LINK"), prices, funding)


@pytest.fixture(scope="module")
def baseline_replay(tape):
    trials = registered_grid()
    result = replay(tape, close_aims(tape, trials), trials)
    return trials, result


def test_registered_grid_is_bounded_and_unique():
    trials = registered_grid()
    assert len(trials) * 3 == 48
    assert len({trial.name for trial in trials}) == len(trials)
    assert Counter(trial.family for trial in trials) == {"A": 4, "B": 4, "C": 8}
    assert "BCH" in SYMBOLS and "BCH" not in ALPACA_SYMBOLS and "XRP" in ALPACA_SYMBOLS


def test_future_price_and_funding_shocks_do_not_change_submitted_units(tape, baseline_replay):
    cut = 121
    trials, before = baseline_replay
    prices, funding = tape.prices.copy(), tape.funding.copy()
    prices[cut + 1 :] *= np.array([4, 0.1, 1.8])[:, None]
    funding[cut + 1 :] = -0.02
    changed = replace(tape, prices=prices, funding=funding)
    after = replay(changed, close_aims(changed, trials), trials)
    assert np.max(np.abs(before.order_units[:, :, : cut + 1])) > 0
    assert np.max(np.abs(before.order_units[:, :, : cut + 1] - after.order_units[:, :, : cut + 1])) < 1e-12
    assert not np.array_equal(before.returns[..., cut + 1 :], after.returns[..., cut + 1 :])


def test_same_bar_close_shock_changes_nav_but_not_pre_close_order_units(tape, baseline_replay):
    trials, before = baseline_replay
    cut = next(t for t in range(115, 150) if (np.abs(before.order_units[:, :, t]) > 1e-12).any())
    prices = tape.prices.copy()
    prices[cut, :, 1] *= [8, 0.07, 2]
    changed = replace(tape, prices=prices)
    after = replay(changed, close_aims(changed, trials), trials)
    assert np.max(np.abs(before.order_units[:, :, cut] - after.order_units[:, :, cut])) < 1e-12
    assert not np.array_equal(before.returns[..., cut], after.returns[..., cut])


def test_funding_crowding_and_missing_settlement_affect_only_next_open(tape):
    cut = 121
    trials = registered_grid()[:6]
    before = close_aims(tape, trials)
    assert before[0, cut, 0] > 0
    assert before[4, cut, 1] > 0
    assert np.count_nonzero(before[4, cut]) == 1  # Negative funding without positive trend is ineligible.

    funding = tape.funding.copy()
    funding[cut, 0] = 0.07
    changed = replace(tape, funding=funding)
    after = close_aims(changed, trials)
    assert after[0, cut, 0] == 0
    assert after[1, cut, 0] == pytest.approx(before[1, cut, 0] / 2)
    assert after[4, cut].sum() == 0  # BTC/ETH aggregate spikes, despite ETH remaining negative.
    first, second = replay(tape, before, trials), replay(changed, after, trials)
    np.testing.assert_array_equal(first.order_units[:, :, : cut + 1], second.order_units[:, :, : cut + 1])
    assert not np.array_equal(first.order_units[:, :, cut + 1], second.order_units[:, :, cut + 1])

    funding[cut, 0] = np.nan
    missing = close_aims(replace(tape, funding=funding), trials)
    assert missing[0, cut, 0] == 0
    assert missing[4, cut].sum() == 0  # The aggregate market gate must not treat missing rates as zero.


def test_replay_charges_each_side_and_sizes_units_from_prior_close_nav(tape):
    trials = registered_grid()[-2:-1]  # No deadband.
    prices = np.full_like(tape.prices, 2.0)
    prices[1, 0, 1] = 3
    prices[2, 0] = 3
    aims = np.zeros((1, len(tape.dates), len(tape.symbols)))
    aims[0, 0, 0] = 1
    path = replay(replace(tape, prices=prices), aims, trials, (25,))
    fee = 25 / 10_000
    q = ORDER_TURNOVER_CAP / 2
    assert path.order_units[0, 0, 1, 0] == pytest.approx(q)
    nav = 1 + q - ORDER_TURNOVER_CAP * fee
    assert path.returns[0, 0, 1] == pytest.approx(nav - 1)
    assert path.order_units[0, 0, 2, 0] == pytest.approx(-nav * ORDER_TURNOVER_CAP / 3)
    assert path.returns[0, 0, 2] == pytest.approx(-ORDER_TURNOVER_CAP * fee)
    assert path.turnover.max() <= DAILY_TURNOVER_CAP + 1e-12
    assert np.min(np.cumsum(path.order_units, axis=2)) >= -1e-12


def test_opening_gap_can_cancel_a_fixed_order_but_cannot_resize_it(tape):
    trials = registered_grid()[-2:-1]
    prices = np.full_like(tape.prices, 2.0)
    aims = np.zeros((1, len(tape.dates), len(tape.symbols)))
    aims[0, 0, 0] = 1
    reference = replay(replace(tape, prices=prices), aims, trials, (25,))
    prices[1, 0, 0] *= 1.3  # Beyond the opening turnover guard.
    gapped = replay(replace(tape, prices=prices), aims, trials, (25,))
    np.testing.assert_array_equal(reference.order_units[:, :, 1], gapped.order_units[:, :, 1])
    assert reference.turnover[0, 0, 1] > 0
    assert gapped.turnover[0, 0, 1] == 0
    assert gapped.returns[0, 0, 1] == 0


def test_deadband_skips_small_orders_and_stale_holding_blocks_rebalance(tape):
    unbanded, banded = registered_grid()[-2:]
    prices = np.full_like(tape.prices, 2.0)
    prices[3, 0] = np.nan
    aims = np.zeros((2, len(tape.dates), len(tape.symbols)))
    aims[:, :4, 0] = [0.02, 0.021, 0.0, 0.0]
    aims[:, 2, 1] = 0.02
    path = replay(replace(tape, prices=prices), aims, (unbanded, banded), (0,))
    assert path.order_units[0, 0, 2, 0] > 0
    assert path.order_units[1, 0, 2, 0] == 0
    assert (path.order_units[:, :, 3, 0] < 0).all()
    np.testing.assert_array_equal(path.turnover[:, :, 3], 0)  # Missing today: submit, then reject.
    np.testing.assert_array_equal(path.order_units[:, :, 4], 0)  # Stale at submission: no order.
    assert (path.order_units[:, :, 5, 0] < 0).all()


def test_archive_admission_needs_each_distinct_8h_slot_and_skips_december_suffix():
    length = int((DEV_END - PUBLIC_START).astype(int)) + 1
    prices, slots = np.full((length, 2), np.nan), np.full((length, 3), np.nan)
    t = int(DEV_END.astype(int)) * DAY_MS
    # The suffix values are deliberately unparsable. Only the local script sees their timestamps.
    rows = [[str(t + offset), "8", rate] for offset, rate in ((0, "0.002"), (FUNDING_MS + 3, "-0.001"))]
    rows += [[str(t + 2 * FUNDING_MS + 60_000), "8", "0.5"], [str(t + DAY_MS), "invalid", "invalid"]]
    stats = Counter()
    _admit_archive("funding", "2023-12", rows, prices, slots, stats)
    assert np.isnan(slots[-1].sum())
    assert stats == {
        "non_8h_or_off_schedule_settlements": 1,
        "off_schedule_funding_days": 1,
        "funding_out_of_window_rows": 1,
    }
    final = [str(t + 2 * FUNDING_MS), "8", "0.003"]
    _admit_archive("funding", "2023-12", [*rows[:2], final], prices, slots, stats)
    assert slots[-1].sum() == pytest.approx(0.004)
    with pytest.raises(ValueError, match="duplicate"):
        _admit_archive("funding", "2023-12", [final, final], prices, slots, stats)


@pytest.mark.parametrize("calendar", ["public_dates", "alpaca_dates", "baseline_dates"])
def test_bundle_rejects_any_post_dev_calendar_before_scoring(tmp_path, calendar):
    dates = {
        "public_dates": np.arange(PUBLIC_START, DEV_END + np.timedelta64(1, "D")),
        "alpaca_dates": np.arange(OVERLAP_START, DEV_END + np.timedelta64(1, "D")),
        "baseline_dates": np.array(["2018-01-02", "2023-12-29"], dtype="datetime64[D]"),
    }
    dates[calendar][-1] = np.datetime64("2023-12-30")
    bundle = tmp_path / "invalid.npz"
    np.savez_compressed(bundle, **dates, baseline_returns=np.zeros((2, 2)))
    with pytest.raises(ValueError, match="no later than 2023-12-29"):
        load_dev(bundle)


def test_batched_fold_sharpes_match_sliced_paths_and_keep_cash_undefined():
    net = np.array([[[0.01, -0.005, 0.008, 0.0]], [[0.0, 0.0, 0.0, 0.0]]])
    masks = np.array([[True, False, True, True], [False, True, False, True]])
    result = _fold_sharpes(net, masks, "cpu")
    expected = [annualized_sharpe(net[0, 0, mask], annual_sessions=365) for mask in masks]
    np.testing.assert_allclose(result[:, 0, 0], expected, atol=1e-12)
    assert np.isnan(result[:, 1]).all()


def test_promotion_vetoes_use_strict_pbo_correlation_and_lift_thresholds():
    row = {
        "positive_splits": 16,
        "cost_floor_splits": 16,
        "dsr": 0.90,
        "drawdown_2022_25bp": 0.15,
        "costs": {
            "15": {"sharpe": 1.15, "sharpe_lift": 0.01},
            "25": {"sharpe": 1.00, "sharpe_lift": 0.01, "rho_b0": -0.19, "rho_macro_v3": 0.19},
        },
    }
    assert _vetoes(row, 0.20, 20) == []
    assert _vetoes(row, 0.20, 19) == ["pbo"]
    row["costs"]["25"].update(sharpe_lift=0.0, rho_b0=-0.20, rho_macro_v3=0.20)
    assert _vetoes(row, 0.25, 20) == ["pbo", "rho_b0", "rho_macro_v3", "sharpe_lift"]
