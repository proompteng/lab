import numpy as np
import pytest

from bayn_research.models.vol_managed_carry_trend import (
    COSTS,
    RULES,
    START_NAV,
    SYMBOLS,
    TRIALS,
    _cpcv,
    _economic_gates,
    _read_benchmarks,
    blend,
    future_shock,
    replay,
    same_close_shock,
    target_weights,
)


def _bars(closes, opens=None):
    opens = closes * 0.997 if opens is None else opens
    return np.stack(
        (
            opens,
            np.maximum(opens, closes) * 1.01,
            np.minimum(opens, closes) * 0.99,
            closes,
            np.full_like(closes, 1000),
            (opens + closes) / 2,
        ),
        axis=-1,
    )


def _tape(n=240):
    # Each pair sees both trends and price variation after the carry warm-up.
    t = np.arange(n)[:, None]
    slope = np.linspace(0.0007, 0.003, len(SYMBOLS))
    closes = 100 * np.exp(t * slope + 0.035 * np.sin(t * 0.091 + np.arange(len(SYMBOLS))))
    return _bars(closes)


@pytest.mark.parametrize("kind", ["future", "same-close"])
@pytest.mark.parametrize("bps", COSTS)
def test_quantity_is_fixed_before_the_execution_close_and_unchanged_by_future_bars(kind, bps):
    bars = _tape()
    rule = RULES["metal-dollar-inflation"]
    original = replay(bars, target_weights(bars, SYMBOLS, rule), bps)
    t = int(np.flatnonzero(np.any(original.filled != 0, axis=1))[0])
    assert np.count_nonzero(original.submitted[t]) > 0
    if kind == "future":
        shocked = future_shock(bars, t)
        np.testing.assert_array_equal(
            np.sign(shocked[t + 1 :, :, 3] - shocked[t + 1 :, :, 0]),
            -np.sign(bars[t + 1 :, :, 3] - bars[t + 1 :, :, 0]),
        )
        assert np.all(shocked[t + 1 :, :, 1] >= np.maximum(shocked[t + 1 :, :, 0], shocked[t + 1 :, :, 3]))
        assert np.all(shocked[t + 1 :, :, 2] <= np.minimum(shocked[t + 1 :, :, 0], shocked[t + 1 :, :, 3]))
    else:
        shocked = same_close_shock(bars, t)
        np.testing.assert_array_equal(shocked[:t], bars[:t])
        np.testing.assert_array_equal(shocked[t + 1 :], bars[t + 1 :])
        np.testing.assert_array_equal(shocked[t, :, (0, 1, 2, 4, 5)], bars[t, :, (0, 1, 2, 4, 5)])
    changed = replay(shocked, target_weights(shocked, SYMBOLS, rule), bps)
    assert np.max(np.abs(changed.submitted[: t + 1] - original.submitted[: t + 1])) < 1e-12
    assert np.max(np.abs(changed.filled[: t + 1] - original.filled[: t + 1])) < 1e-12
    if kind == "future":
        assert changed.returns[t + 1] != pytest.approx(original.returns[t + 1])
    else:
        assert changed.returns[t] != pytest.approx(original.returns[t])


def test_the_open_prices_fixed_whole_shares_and_an_unfunded_buy_is_cancelled_not_resized():
    flat = np.full((8, 1), 100.0)
    aims = np.full_like(flat, 0.99)
    bars = _bars(flat, flat)
    path = replay(bars, aims, 10)
    shares = int(START_NAV * 0.99 / 100)
    assert path.filled[1, 0] == shares
    assert path.cash[1] == pytest.approx(START_NAV - shares * 100 * 1.001)
    assert path.one_way_turnover[1] == pytest.approx(shares * 100 / (2 * START_NAV))
    assert path.returns[1] == pytest.approx(-shares * 100 * 0.001 / START_NAV)
    assert not path.submitted[6].any()  # Second review is inside the band.

    opens = flat.copy()
    opens[1] *= 2
    gap_path = replay(_bars(flat, opens), aims, 10)
    np.testing.assert_array_equal(gap_path.submitted[1], path.submitted[1])
    assert not gap_path.filled[1].any()
    assert gap_path.buy_cancels == 1
    assert gap_path.cash[1] == START_NAV
    assert gap_path.filled[6, 0] == shares


def test_carry_hurdle_and_shy_fallback_are_not_asset_substitutions():
    rule = RULES["inflation-credit-metals"]
    t = np.arange(200)[:, None]
    slopes = np.full((1, len(SYMBOLS)), 0.0001)
    shy = SYMBOLS.index("SHY")
    slopes[0, shy] = 0.0005
    slopes[0, SYMBOLS.index("TIP")] = 0.0004  # Wins both relative horizons, but does not clear carry.
    bars = _bars(100 * np.exp(t * slopes))
    weights = target_weights(bars, SYMBOLS, rule)
    assert not weights[:126].any()
    assert weights[-1, shy] == pytest.approx(0.99)
    assert np.count_nonzero(weights[-1]) == 1
    assert not target_weights(bars, SYMBOLS, rule, excluded=("SHY",)).any()


def test_all_six_rules_are_cash_funded_and_canonical_builders_ignore_training_membership():
    bars = _tape()
    dates = (np.datetime64("2022-01-01", "D") + np.arange(len(bars))).astype(str)
    paths = {}
    assert len(RULES) == len(TRIALS) == 6
    for name, build in TRIALS.items():
        weights, mask = build(dates, SYMBOLS, bars, np.ones(len(dates), dtype=bool))
        other, other_mask = build(dates, SYMBOLS, bars, np.zeros(len(dates), dtype=bool))
        np.testing.assert_array_equal(other, weights)
        np.testing.assert_array_equal(other_mask, mask)
        assert (weights >= 0).all()
        assert (weights.sum(axis=1) <= 0.99 + 1e-12).all()
        paths[name] = [replay(bars, weights, fee) for fee in COSTS]
        for p in paths[name]:
            assert (p.cash >= 0).all()
            assert (np.cumsum(p.filled, axis=0) >= 0).all()
        np.testing.assert_array_equal(mask[:-1], np.any(paths[name][0].submitted[1:] != 0, axis=1))
    assert len({run[0].submitted.tobytes() for run in paths.values()}) == 6
    assert len(_cpcv(paths, 1)["test_groups"]) == 20


def test_playground_future_shock_is_bitwise_causal_across_array_layouts():
    rng = np.random.default_rng(2)
    closes = 100 * np.exp(rng.normal(0.002, 0.08, (400, len(SYMBOLS))).cumsum(axis=0))
    bars = _bars(closes)[:, np.arange(len(SYMBOLS))]
    t = 210
    altered = future_shock(bars, t)
    assert bars.strides != altered.strides

    dates = (np.datetime64("2022-01-01", "D") + np.arange(len(bars))).astype(str)
    mask = np.ones(len(bars), dtype=bool)
    build = TRIALS["metal-dollar-inflation"]
    first, shocked = build(dates, SYMBOLS, bars, mask), build(dates, SYMBOLS, altered, mask)
    assert first[0][: t + 1].any()
    for before, after in zip(first, shocked, strict=True):
        assert before[: t + 1].tobytes() == after[: t + 1].tobytes()


def test_volatility_management_caps_a_winning_pair_using_only_its_completed_returns():
    col = SYMBOLS.index("SLV")
    slopes = np.full(len(SYMBOLS), 0.0001)
    slopes[col] = 0.005
    t = np.arange(180)[:, None]
    closes = 100 * np.exp(t * slopes)
    calm = target_weights(_bars(closes), SYMBOLS, RULES["metal-dollar-inflation"])
    closes[1::2, col] *= 1.15
    high_vol = target_weights(_bars(closes), SYMBOLS, RULES["metal-dollar-inflation"])
    assert calm[-1, col] == pytest.approx(0.99 / 3)
    assert 0 < high_vol[-1, col] < calm[-1, col] / 5


def test_gates_preserve_strict_thresholds_and_the_absolute_live_reference():
    good = {"rho_b0": -0.19, "rho_macro_v3": 0.19, "turnover": 8, "mix_sharpe": 1.925, "paired_lift": 0.1}
    metrics = {5: {**good, "sharpe": 1.0}, 10: {**good, "sharpe": 0.85}}
    assert all(_economic_gates(metrics).values())
    assert not _economic_gates({**metrics, 10: {**metrics[10], "rho_macro_v3": -0.20}})["rho_macro_v3"]
    assert not _economic_gates({**metrics, 5: {**metrics[5], "mix_sharpe": 1.924}})["above_published_reference_5bp"]
    assert not _economic_gates({**metrics, 10: {**metrics[10], "sharpe": None}})["sharpe"]


def test_benchmark_alignment_checks_the_calendar_and_exact_5bp_parity():
    dates = np.array(["2023-12-28", "2023-12-29"])
    b0 = [0.005, -0.001]
    macro = [[0.002, 0.3], [0.004, 0]]
    costs = [dict(bps=bp, b0=b0, macro=macro, overlay=macro) for bp in COSTS]
    base = np.c_[b0, np.array(macro)[:, 0]]
    payload = {"schemaVersion": "bayn.alpha24.benchmarks.v1", "dates": dates.tolist(), "costs": costs}
    assert set(_read_benchmarks(payload, dates, base)) == set(COSTS)
    with pytest.raises(ValueError, match="2023-12-29"):
        _read_benchmarks({**payload, "dates": ["2023-12-29", "2024-01-02"]}, dates, base)
    with pytest.raises(ValueError, match="did not reproduce"):
        _read_benchmarks(payload, dates, base + 0.00001)


def test_paired_blend_charges_both_sides_of_the_close_reset():
    returns = np.array([[0.10, 0.0], [0.0, -0.10]])
    book = blend(returns, (0.5, 0.5), 10)
    # At the first close, the reset sells 0.025 NAV of the winner and buys 0.025 of the loser.
    np.testing.assert_allclose(book, [0.05 - 0.001 * 0.05, -0.05])


def test_concentration_exclusion_preserves_original_vol_cap_for_survivors():
    # High-volatility asset driving the portfolio volatility cap must not rescale surviving weights when excluded.
    bars = _tape(240).copy()
    trial = next(iter(RULES.values()))
    first_pair_symbol = trial.pairs[0][0]
    idx = SYMBOLS.index(first_pair_symbol)
    t = np.arange(len(bars))
    high_vol_closes = 100.0 * np.exp(0.004 * t + 0.14 * np.sin(t * 0.85))
    bars[:, idx, 0] = high_vol_closes * 0.995
    bars[:, idx, 1] = high_vol_closes * 1.02
    bars[:, idx, 2] = high_vol_closes * 0.98
    bars[:, idx, 3] = high_vol_closes

    full_weights = target_weights(bars, SYMBOLS, trial)
    ex_weights = target_weights(bars, SYMBOLS, trial, excluded=(first_pair_symbol,))
    assert np.all(ex_weights[:, idx] == 0.0)
    surviving = [i for i in range(len(SYMBOLS)) if i != idx]
    np.testing.assert_array_equal(ex_weights[:, surviving], full_weights[:, surviving])
