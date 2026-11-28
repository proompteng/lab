import json

import numpy as np
import pytest

torch = pytest.importorskip("torch")

from bayn_research.data.dev_cube import HoldoutLeakageError  # noqa: E402
from bayn_research.experiments.alpha14 import (  # noqa: E402
    _crypto_paired_drawdown,
    _fit_mask,
    _folds,
    dev_gates,
    holdout_gates,
    select_finalist,
)
from bayn_research.experiments.run_alpha14 import ARRAYS, SCHEMA, load_dev, run_sealed  # noqa: E402
from bayn_research.validation.portfolio import OpeningReplay, compound_to_sessions  # noqa: E402


def test_cpcv_seed_never_contributes_label_ending_in_test_groups():
    n, start = 600, 315
    for split in _folds(n, start):
        test = start + split.test_indices
        eligible = np.flatnonzero(_fit_mask(n, start, split.train_indices, split.test_indices))
        assert len(eligible[eligible < start]) >= 295
        assert not ((eligible[:, None] <= test) & (eligible[:, None] + 20 >= test)).any()
        assert not np.isin(start + split.embargoed_indices, eligible).any()


def _trial(id_, sharpe):
    return {
        "id": id_,
        "costs": {"25": {"sharpe": sharpe, "annualTurnover": 12}},
        "dsr": 0.51,
        "corrB0": -0.19,
        "corrMacroV3": 0.19,
    }


def test_select_one_at_realistic_cost_only_and_respect_strict_thresholds():
    best = _trial("best", 1.0)
    higher_but_correlated = {**_trial("higher", 2.0), "corrMacroV3": -0.20}
    track = {"cpcv": {"pbo": 0.24, "complete": True}, "trials": [best, higher_but_correlated]}
    assert select_finalist(track, crypto=True) == "best"
    assert not dev_gates(track, {**best, "dsr": 0.50}, crypto=True)["dsr"]
    track["cpcv"]["pbo"] = 0.25
    assert select_finalist(track, crypto=True) is None
    track["cpcv"] = {"pbo": 0.0, "complete": False}
    assert select_finalist(track, crypto=True) is None


def test_paired_drawdown_gate_and_standalone_orthogonality():
    assert holdout_gates({"sharpe": 0.80}, -0.19, 0.19, 0.16, 0.03, 0.02) == {"standalone": True, "paired": False}
    assert holdout_gates({"sharpe": 0.80}, -0.20, 0.19, 0.15, 0.02, 0.02) == {"standalone": False, "paired": True}


def test_score_does_not_open_holdout_without_nominee(tmp_path):
    receipt = tmp_path / "receipt.json"
    receipt.write_text(
        json.dumps(
            {
                "schemaVersion": "bayn.alpha14.development.v1",
                "devCutoff": "2023-12-29",
                "tracks": {"14A": {"trials": []}, "14B": {"trials": []}},
            }
        )
    )
    with pytest.raises(ValueError, match="sealed data remains unopened"):
        run_sealed(receipt, tmp_path / "no-weights", tmp_path / "no-tensor", tmp_path)
    assert not (tmp_path / "alpha14.sealed.lock").exists()


@pytest.mark.parametrize("calendar", ["equity_dates", "crypto_dates"])
@pytest.mark.parametrize("date", ["2023-12-30", "2024-01-02"])
def test_colab_input_boundary_rejects_future_dates_before_touching_price_arrays(tmp_path, calendar, date):
    path = tmp_path / "tensor.npz"
    values = {key: np.array(["2023-12-29"]) if key.endswith("_dates") else np.array(object()) for key in ARRAYS}
    values[calendar] = np.array([date])
    np.savez(path, schema=SCHEMA, contextSha256="0" * 64, sourceCommit="1" * 40, **values)
    with pytest.raises(HoldoutLeakageError):
        load_dev(path)


def test_next_open_fees_and_cash_or_crypto_turnover_budget():
    dates = np.array(["2022-01-01", "2022-01-02", "2022-01-03", "2022-01-04"])
    bars = np.full((4, 1, 6), 100.0)
    bars[0, 0, 3] = 400.0  # Not earned by a signal on the same date.
    bars[1, 0, 3] = 110
    aims = np.ones((4, 1))
    result = OpeningReplay(dates, bars).run(aims, (0, 50), annual_borrow=0, long_only=True)
    assert result.returns[0, 0] == 0
    assert result.returns[0, 1] == pytest.approx(0.10)
    assert result.returns[1, 1] == pytest.approx(1.10 / 1.005 - 1)
    capped = OpeningReplay(dates, bars).run(
        aims,
        (25, 50),
        annual_borrow=0,
        long_only=True,
        annual_turnover_limit=12,
    )
    np.testing.assert_allclose(capped.turnover[:, 1], 12 / 365)
    assert (capped.turnover <= 12 / 365 + 1e-12).all()


def test_missing_trade_holds_mark_and_borrow_charges_elapsed_calendar_days():
    dates = np.array(["2023-12-07", "2023-12-08", "2023-12-11", "2023-12-12"])
    bars = np.full((4, 2, 6), 100.0)
    bars[2, 0] = np.nan
    bars[3, 0, 0] = bars[3, 0, 3] = 120
    aims = np.tile([0.25, -0.25], (len(dates), 1))
    result = OpeningReplay(dates, bars).run(aims, (0,), annual_borrow=0.005, long_only=False)
    assert result.stale_holding_days[0, 2]
    assert result.turnover[0, 2] == 0
    assert result.returns[0, 2] == pytest.approx(-0.25 * 0.005 * 3 / 365)
    assert result.returns[0, 3] == pytest.approx(0.05, abs=5e-6)


def test_deferred_equity_liquidation_retries_once_missing_quote_returns():
    dates = np.array(["2023-12-07", "2023-12-08", "2023-12-11", "2023-12-12", "2023-12-13"])
    bars = np.full((5, 2, 6), 100.0)
    bars[2, 0] = np.nan  # Held asset 0 unquoted on day 2 when aim switches to flat.
    bars[4, 0, 0] = bars[4, 0, 3] = 150.0  # Price jump on day 4 must NOT affect already-liquidated book.
    aims = np.array(
        [
            [0.25, -0.25],  # trades at t=1
            [0.0, 0.0],  # suppressed at t=2 (held_stale)
            [0.0, 0.0],  # MUST execute deferred liquidation at t=3 when quotes return
            [0.0, 0.0],  # stays flat at t=4
            [0.0, 0.0],
        ]
    )
    result = OpeningReplay(dates, bars).run(aims, (0,), annual_borrow=0.0, long_only=False)
    assert result.stale_holding_days[0, 2]
    assert result.turnover[0, 2] == 0.0
    assert result.turnover[0, 3] == pytest.approx(0.5)
    assert result.returns[0, 4] == pytest.approx(0.0)


def test_quote_filtered_equity_entry_retries_once_quote_returns():
    dates = np.array(["2023-12-07", "2023-12-08", "2023-12-11", "2023-12-12", "2023-12-13"])
    bars = np.full((5, 2, 6), 100.0)
    bars[1, 0] = np.nan  # Unquoted at t=1 opening; flat book stays flat.
    bars[2, 0] = np.nan  # Still unquoted at t=2; must stay flat with zero turnover.
    bars[3, 0, 3] = 120.0  # Quote returns at t=3 open=100, close=120 -> +20% on +0.25 leg = +0.05 NAV.
    aims = np.tile([0.25, -0.25], (len(dates), 1))
    result = OpeningReplay(dates, bars).run(aims, (0,), annual_borrow=0.0, long_only=False)
    assert result.turnover[0, 1] == 0.0
    assert result.turnover[0, 2] == 0.0
    assert result.turnover[0, 3] == pytest.approx(0.5)
    assert result.returns[0, 3] == pytest.approx(0.05)


def test_weekend_pnl_compounds_into_the_next_equity_session():
    dates = np.array(["2023-12-08", "2023-12-09", "2023-12-10", "2023-12-11"])
    result = compound_to_sessions(dates, np.array([0.1, -0.1, 0.3, 0.2]), dates[[0, 3]])
    np.testing.assert_allclose(result, [0.1, 0.9 * 1.3 * 1.2 - 1])
    with pytest.raises(ValueError, match="complete"):
        compound_to_sessions(dates[[0, 2, 3]], np.zeros(3), dates[[0, 3]])


def test_crypto_paired_drawdown_includes_weekend_risk_not_seen_by_session_sharpe():
    # The crypto sleeve fully recovers on Monday; Friday and Monday NAV both equal 1.
    drawdown = _crypto_paired_drawdown(np.array([0, -0.5, 0, 1]), np.array([0, 3]), np.zeros(2))
    assert drawdown == pytest.approx(0.05)
