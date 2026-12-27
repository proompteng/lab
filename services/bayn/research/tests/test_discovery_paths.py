"""Daily execution paths used by individual formal studies."""

import numpy as np
import pytest

from bayn_research.experiments.discovery import discovery_paths, opening_paths
from bayn_research.validation.portfolio import OpeningReplay


def test_discovery_pairs_the_selected_zero_fee_path_with_its_own_traded_notional():
    dates = np.array(["2023-01-03", "2023-01-04", "2023-01-05", "2023-01-06"])
    bars = np.full((4, 1, 4), 100.0)
    tape = OpeningReplay(dates, bars)
    paths = [
        tape.run(
            np.array(w)[:, None],
            (0, 5),
            annual_borrow=0.005,
            long_only=None,
            rebalance_mask=np.ones(len(dates), dtype=bool),
        )
        for w in ([0.0, 0.0, 0.0, 0.0], [0.3, 0.3, 0.0, 0.0])
    ]
    item = opening_paths(paths, (0, 5), 1)
    assert item["candidateReturns"] == [0.0] * 4
    assert item["familyReturnMatrix"] == [[0.0] * 4] * 2
    np.testing.assert_allclose(item["candidateDailyTurnover"], [0, 0.3, 0, 0.3])
    assert item["familyDailyTurnoverMatrix"] == [[0.0] * 4, item["candidateDailyTurnover"]]


@pytest.mark.parametrize("turnover", [[[1]], [[0, -1]], [[0, np.nan]], [[0, np.inf]], [[0, 1], [1, 0]]])
def test_discovery_refuses_invalid_traded_paths(turnover):
    with pytest.raises(ValueError, match="turnover"):
        discovery_paths([[0.1, 0.2]], turnover, 0)


def test_pead_lean_charges_impact_on_actual_trade_dates():
    pytest.importorskip("torch")
    from bayn_research.experiments.alpha30_formal import _lean_arguments

    gross = np.array([0.0, 0.001, 0.002, 0.001])
    turnover = np.array([0.0, 0.25, 0.0, 1.0])
    baseline = np.array([0.001, -0.001, 0.0, -0.002])
    ortho, capacity, net = _lean_arguments(gross, turnover, baseline, 1_000_000)
    result = [0.0, 0.001 - 0.25 * 0.0005 - 0.125 * 0.0005, 0.002, 0.0]
    assert net == pytest.approx(np.mean(result))
    assert ortho[1] == 703
    assert capacity == [1_000_000, 844, 281, 500_000]


def test_formal_scoring_uses_each_arms_trades_and_only_the_zero_fee_return(tmp_path):
    pytest.importorskip("torch")
    from bayn_research.data.alpha34_equities import STOCKS
    from bayn_research.experiments import alpha38_deliver as study

    rng = np.random.default_rng(38)
    sessions = 240
    panel = study.Panel(
        dates=np.arange(sessions),
        symbols=STOCKS,
        sectors=(),
        bars=np.full((sessions, len(STOCKS), 5), [100, 100, 100, 100, 1_000_000]),
        baseline=rng.normal(0, 0.005, (sessions, 2)),
        accounting=np.empty(0),
    )
    traded = np.zeros((len(study.TRIALS), sessions))
    traded[:, ::10] = np.arange(1, len(traded) + 1)[:, None] / len(traded)
    gross = rng.normal(0, 0.005, traded.shape)
    daily = gross[:, None] - np.array(study.FEES)[None, :, None] / 10_000 * traded[:, None]
    results = study.recursive(panel, daily, traded, "HEAD", tmp_path)["evaluation"]
    assert list(results) == list(study.TRIALS)
    for i, result in enumerate(results.values()):
        growth = result["logGrowth"]
        cost = 5 * traded[i] + 15 * np.sqrt(250_000 / 100_000_000) * traded[i] ** 1.5
        expected = np.log1p(gross[i] - cost / 10_000) - np.log1p(panel.baseline.mean(axis=1))
        assert growth["meanDailyTurnover"] == pytest.approx(traded[i].mean())
        assert growth["meanModeledPeriodCostBps"] == pytest.approx(cost.mean())
        assert growth["incrementalLogGrowthMean"] == pytest.approx(expected.mean())
