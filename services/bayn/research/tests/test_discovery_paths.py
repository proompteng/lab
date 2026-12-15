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
