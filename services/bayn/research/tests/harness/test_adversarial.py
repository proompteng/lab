import numpy as np
import pytest

from bayn_research.harness.adversarial import Replay, check_replication, run_stresses


def policy(px, params):
    out = np.zeros_like(px)
    out[:, 0, 0] = params["size"]
    out[:, 1, 0] = -params["size"]
    return out


def independent(px, params):
    return np.broadcast_to(
        np.array([1.0, -1.0])[None, :, None] * (np.arange(px.shape[2]) == 0) * params["size"], px.shape
    )


def study(seed=0, replica=independent):
    px = np.tile([[99, 100, 110, 100, 105], [100, 100, 90, 100, 95]], (500, 1, 1))
    return run_stresses(px, np.full(500, 5), policy, replica, {"size": 0.005}, seed=seed)


def test_one_at_a_time_stress_sensitivity_and_repeatability():
    outcomes = study()
    base = outcomes["baseline"]
    np.testing.assert_allclose(base.gross, 0.1)
    np.testing.assert_allclose(base.turnover, 2)
    np.testing.assert_allclose(base.net, 0.0998)
    np.testing.assert_allclose(outcomes["cost_2x"].net, 0.0996)
    np.testing.assert_allclose(outcomes["cost_3x"].net, 0.0994)
    np.testing.assert_allclose(outcomes["latency_1bar"].gross, -0.1)
    np.testing.assert_allclose(outcomes["size_0.9x"].net, base.net * 0.9)
    np.testing.assert_allclose(outcomes["size_1.1x"].net, base.net * 1.1)
    for name in ("missing_5pct", "no_borrow_20pct"):
        assert outcomes[name].net.mean() < base.net.mean()
        np.testing.assert_array_equal(outcomes[name].net, study()[name].net)
        assert (outcomes[name].net != study(2)[name].net).any()
    # Only the short leg is denied. These sessions must retain the full long.
    np.testing.assert_allclose(np.unique(outcomes["no_borrow_20pct"].gross), [0.05, 0.1])


def test_independent_replay_detects_position_and_cash_divergence():
    with pytest.raises(ValueError, match="separate"):
        study(replica=policy)
    with pytest.raises(ValueError, match="replication target"):
        study(replica=lambda p, a: independent(p, a) * 0.9)
    zeros = np.zeros((1, 1, 3))
    bad = Replay(np.zeros(1), np.zeros(1), np.ones(1))
    with pytest.raises(ValueError, match="replication net"):
        check_replication(zeros + 1, np.array([3]), zeros, zeros, bad, 2)


def test_late_orders_cancel_at_session_boundary_and_missing_exit_fails():
    px = np.tile([[100, 100, 110, 200], [100, 100, 90, 20]], (2, 1, 1)).astype(float)
    counts = np.array([3, 4])
    results = run_stresses(px, counts, policy, independent, {"size": 0.005})
    np.testing.assert_allclose(results["latency_1bar"].gross, [0, 0.8])
    np.testing.assert_allclose(results["baseline"].gross, [0.1, 0.1])
    px[0, 1, 2] = np.nan
    with pytest.raises(ValueError, match="liquidation"):
        run_stresses(px, counts, policy, independent, {"size": 0.005})
