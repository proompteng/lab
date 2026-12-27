from dataclasses import asdict, replace

import numpy as np
import pytest

from bayn_research.models import vrp_cross_asset_carry as carry


def _tape(start="2017-10-01", length=180):
    rng = np.random.default_rng(112)
    dates = np.arange(np.datetime64(start), np.datetime64(start) + np.timedelta64(length, "D"))
    market = rng.normal(0, 0.01, (length, len(carry.SYMBOLS)))
    market[:, carry.INDEX["VIXY"]] *= 2
    closes = np.cumprod(1 + market, axis=0) * 100
    cboe = np.tile([18.0, 15.0, 21.0, 120.0], (length, 1))
    fred = np.tile([1.0, 1.25, 2.0, 0.5], (length, 1))
    baseline = rng.normal(0, 0.003, (length, 2, 2))
    return carry.Tape(dates, closes, cboe, fred, baseline)


def _plan(tape, configs, **kwargs):
    returns = tape.asset_returns()
    features = carry.vol_features(tape.closes[:, carry.INDEX["SPY"]], tape.cboe)
    cross = carry._cross_asset(tape, returns)
    return carry._execution(tape, returns, features, cross, configs, **kwargs)


def test_targets_orders_and_net_returns_are_bitwise_prefix_causal():
    tape = _tape()
    seam = 153
    clips = ("dates", "closes", "cboe", "fred", "baseline")
    prefix = carry.Tape(*(getattr(tape, name)[:seam] for name in clips))
    changed = carry.Tape(*(getattr(tape, name).copy() for name in clips))
    changed.closes[seam:] *= np.linspace(1.1, 2, len(carry.SYMBOLS))
    changed.cboe[seam:, 0] *= 2
    changed.fred[seam:] *= -3
    changed.baseline[seam:] += 0.1
    configs = (
        carry.Config("calendar", 10, 1.0, "SHY", 1),
        carry.Config("blended", 21, 1.05, "GLD", 2),
        carry.Config("cross_asset", 10, 1.0, "SHY", 1),
    )
    expected_targets, expected_mask = _plan(prefix, configs)
    assert np.any(expected_targets[2])  # Exercise the already-warmed OLS path.
    expected = carry._evaluate(expected_targets, expected_mask, prefix.asset_returns(), configs, 0.05, "cpu")
    for full in (tape, changed):
        targets, mask = _plan(full, configs)
        assert targets[:, :seam].tobytes() == expected_targets.tobytes()
        assert mask[:, :seam].tobytes() == expected_mask.tobytes()
        actual = carry._evaluate(targets, mask, full.asset_returns(), configs, 0.05, "cpu")
        assert actual.net_returns[:, :, :seam].tobytes() == expected.net_returns.tobytes()


def test_backwardation_uses_first_causal_close_and_keeps_volmageddon_gap():
    tape = _tape(start="2017-12-27", length=80)
    shock = np.flatnonzero(tape.dates == np.datetime64("2018-02-05")).item()
    # Contango was last observed at the preceding close. The close-to-close
    # Feb 6 SVXY loss cannot be avoided by deciding with its Feb 6 return.
    tape.cboe[shock:, 0] = 30.0
    tape.closes[shock + 1 :, carry.INDEX["SVXY"]] *= 0.17
    tape.closes[shock + 1 :, carry.INDEX["VIXY"]] *= 1.9
    configs = (carry.Config("inverse", 10, 1.0, "SHY", 1), carry.Config("calendar", 10, 1.0, "SHY", 1))
    targets, orders = _plan(tape, configs)
    assert targets[0, shock, carry.INDEX["SVXY"]] > 0
    assert not orders[:, shock].any()
    assert orders[:, shock + 1].all()
    assert targets[0, shock + 1, carry.INDEX["SVXY"]] == 0
    assert targets[0, shock + 1, carry.INDEX["VIXM"]] > 0
    assert targets[1, shock, carry.INDEX["VIXY"]] < 0
    assert targets[1, shock + 1, carry.INDEX["VIXY"]] > 0
    result = carry._evaluate(targets, orders, tape.asset_returns(), configs, 0.05, "cpu")
    assert result.net_returns[0, 2, shock + 1] < -0.035
    assert result.net_returns[1, 2, shock + 1] < -0.035
    late_targets, late_orders = _plan(tape, configs, extra_lag=1)
    assert not late_orders[:, shock + 1].any()
    np.testing.assert_array_equal(late_targets[:, shock + 2], targets[:, shock + 1])


def test_svxy_reweights_for_leverage_change_but_does_not_rewrite_prices():
    tape = _tape()
    returns = tape.asset_returns()
    config = carry.Config("inverse", 10, 1.0, "TLT", 1)
    features = np.tile([0.15, 0.15, 8.0, 120, 0.8], (len(tape.dates), 1))
    targets, _ = carry._vol_targets(tape, returns, features, config)
    switch = np.flatnonzero(tape.dates == carry.SVXY_HALF_INVERSE).item()
    np.testing.assert_allclose(targets[[switch - 1, switch], carry.INDEX["SVXY"]], [0.10, 0.20])
    np.testing.assert_array_equal(returns, tape.asset_returns())
    assert np.all(targets >= 0)


def test_borrow_is_charged_on_held_shorts_not_long_only_positions():
    tape = _tape()
    configs = (carry.Config("inverse", 10, 1.0, "SHY", 1), carry.Config("calendar", 10, 1.0, "SHY", 1))
    weights = np.zeros((2, len(tape.dates), len(carry.SYMBOLS)))
    weights[:, :, carry.INDEX["VIXM"]] = 0.25
    weights[1, :, carry.INDEX["VIXY"]] = -0.10
    orders = np.ones(weights.shape[:2], dtype=bool)
    returns = tape.asset_returns()
    base = carry._evaluate(weights, orders, returns, configs, 0.02, "cpu")
    stress = carry._evaluate(weights, orders, returns, configs, 0.05, "cpu")
    np.testing.assert_array_equal(base.net_returns[0], stress.net_returns[0])
    np.testing.assert_array_equal(base.net_returns[1, :, 0], stress.net_returns[1, :, 0])
    np.testing.assert_allclose(base.net_returns[1, :, 1:] - stress.net_returns[1, :, 1:], 0.10 * 0.03 / 252)
    assert stress.annual_short_borrow_drag[0] == 0


def test_ols_cancels_estimable_betas_with_tradeable_weights():
    tape = _tape()
    returns = tape.asset_returns()
    positions = carry._cross_asset(tape, returns)[1]
    t = len(returns) - 1
    history = returns[t - carry.OLS_WINDOW + 1 : t + 1]
    factors = np.column_stack((history[:, carry.INDEX["SPY"]], tape.baseline[-carry.OLS_WINDOW :, 0, 1]))
    assert np.linalg.norm(positions[t]) > 0
    assert factors.std(axis=0).min() > 0
    np.testing.assert_allclose(
        np.cov(np.column_stack((factors, history @ positions[t])), rowvar=False)[:2, 2], 0, atol=1e-12
    )
    assert np.abs(positions).sum(axis=1).max() <= 0.70 + 1e-12
    singular = tape.baseline.copy()
    singular[:, 0, 1] = returns[:, carry.INDEX["SPY"]]
    np.testing.assert_array_equal(carry._cross_asset(replace(tape, baseline=singular), returns)[1], 0)


def test_fred_lag_never_uses_same_day_print_or_stale_values():
    rates = np.array([[5.0], [9.0], [np.nan], [np.nan], [np.nan], [np.nan], [np.nan], [np.nan], [12.0], [14.0]])
    actual = carry._lag_fred(rates).ravel()
    np.testing.assert_array_equal(actual, [np.nan, 5.0, 9.0, 9.0, 9.0, 9.0, 9.0, np.nan, np.nan, 12.0])


def test_window_gate_rejects_post_dev_on_cpu_before_any_cuda_call():
    tape = _tape(start="2024-01-02")
    with pytest.raises(ValueError, match="Post-dev date refused before device transfer"):
        carry.develop(tape, device="cuda")
    with pytest.raises(ValueError, match="strictly increasing"):
        replace(tape, dates=tape.dates[::-1])
    with pytest.raises(ValueError, match="positive"):
        replace(tape, closes=np.zeros_like(tape.closes))


def test_grid_and_split_contract():
    assert len({c.sha256 for c in carry.GRID}) == len(carry.GRID) == 60
    splits = carry.generate_cpcv_splits(2012, **carry.CPCV)
    assert len(splits) == 20
    for split in splits:
        assert len(split.test_groups) == 3
        assert not np.intersect1d(split.train_indices, split.test_indices).size
        assert not np.intersect1d(split.train_indices, split.purged_indices).size
        assert not np.intersect1d(split.train_indices, split.embargoed_indices).size


def test_sealed_is_untouched_without_qualified_candidate(monkeypatch, tmp_path):
    tape = _tape()
    lock = tmp_path / "sealed.lock"
    monkeypatch.setattr(carry, "require_dev", lambda _: None)
    monkeypatch.setattr(carry, "SEALED_LOCK", lock)
    receipt = {"compute_target": "colab-nvidia-l4", "selected_config_sha256": None}
    with pytest.raises(ValueError, match="No L4-qualified frozen candidate"):
        carry.score_sealed(tape, receipt, lambda: pytest.fail("read sealed before dev gates"))
    assert not lock.exists()


def test_interrupted_sealed_attempt_spends_look(monkeypatch, tmp_path):
    tape = _tape()
    config = carry.GRID[0]
    candidate = {
        "config_sha256": config.sha256,
        "config": asdict(config),
        "failures": [],
        "scenarios": {"borrow_500bp_lag_1": {"cost_surface": {"10": {"sharpe": 1.1}}}},
    }
    receipt = {
        "compute_target": "colab-nvidia-l4",
        "dev_tape_sha256": tape.sha256,
        "grid_sha256": "registered-grid",
        "selected_config_sha256": config.sha256,
        "candidates": [candidate],
    }
    lock = tmp_path / "sealed.lock"
    monkeypatch.setattr(carry, "require_dev", lambda _: None)
    monkeypatch.setattr(carry, "SEALED_LOCK", lock)
    monkeypatch.setattr(carry, "develop", lambda _, device: receipt)
    monkeypatch.setenv("KUBERNETES_SERVICE_HOST", "galactic")
    monkeypatch.delenv("COLAB_RELEASE_TAG", raising=False)

    def failed_load():
        assert config.sha256 in lock.read_text()
        raise OSError("read interrupted")

    with pytest.raises(OSError, match="read interrupted"):
        carry.score_sealed(tape, receipt, failed_load)
    with pytest.raises(FileExistsError):
        carry.score_sealed(tape, receipt, lambda: pytest.fail("attempted second holdout read"))
