import datetime as dt
import json

import numpy as np
import pytest

pytest.importorskip("torch")

from bayn_research.data.alpha34_equities import STOCKS
from bayn_research.studies import alpha50_forward as study


def _decision():
    weights = np.zeros(len(STOCKS))
    weights[:2] = 0.5, -0.5
    return {
        "session": "2025-07-07",
        "as_of": "2025-07-03",
        "at": "2025-07-03T18:00:00+00:00",
        "checkpoint": study.CHECKPOINT,
        "arm": study.PRIMARY,
        "weights": dict(zip(STOCKS, weights.tolist(), strict=True)),
    }


def test_new_phase_starts_from_cash_at_next_open_and_pays_only_actual_trades():
    # Friday is a holiday. Decisions use the Thursday early close.
    bars = np.full((2, len(STOCKS), 4), 100.0)
    bars[1, 0] = [110.0, 121.0, 110.0, 121.0]
    result = study.mark([_decision()], ("2025-07-03", "2025-07-07"), STOCKS, bars)
    assert result["traded_nav"] == pytest.approx(0.1)
    assert result["gross_bps"] == pytest.approx(50.0)
    assert result["net_bps"][5] == pytest.approx(49.5)
    assert result["net_bps"][15] == pytest.approx(48.5)
    assert result["new_signal_deferred"] == 0
    bars[1, 1] = np.nan
    deferred = study.mark([_decision()], ("2025-07-03", "2025-07-07"), STOCKS, bars)
    assert deferred["new_signal_deferred"] == 1
    assert deferred["traded_nav"] == 0 and deferred["net_bps"][5] == 0


@pytest.mark.parametrize(
    "replacement",
    [
        {"session": "2025-07-08"},
        {"at": "2025-07-07T13:30:00+00:00"},
        {"at": "2025-07-03T16:59:59+00:00"},
        {"checkpoint": "0" * 64},
        {"weights": {}},
    ],
)
def test_refuses_misdated_or_unbound_forecasts(replacement):
    bars = np.full((2, len(STOCKS), 4), 100.0)
    with pytest.raises(ValueError):
        study.mark([_decision() | replacement], ("2025-07-03", "2025-07-07"), STOCKS, bars)


def test_inference_requires_complete_past_calendar_and_bound_panel(tmp_path):
    panel = tmp_path / "panel.npz"
    np.savez(panel, dates=["2025-07-03"], symbols=[*STOCKS, "SPY"])
    with pytest.raises(ValueError, match="digest"):
        study.decide(panel, "0" * 64, tmp_path / "missing.npz", dt.datetime(2025, 7, 3, 18, tzinfo=dt.UTC))
    with pytest.raises(ValueError, match="calendar"):
        study.decide(
            panel, study.sha256_file(panel), tmp_path / "missing.npz", dt.datetime(2025, 7, 3, 18, tzinfo=dt.UTC)
        )


def test_next_slot_charges_calendar_day_borrow_without_reopening_first_slot():
    dates = ("2025-07-03", "2025-07-07", "2025-07-08")
    bars = np.full((3, len(STOCKS), 4), 100.0)
    second = _decision() | {"as_of": dates[1], "session": dates[2], "at": "2025-07-07T20:01:00+00:00"}
    decisions = [_decision(), second]
    result = study.mark(decisions, dates, STOCKS, bars)
    assert result["traded_nav"] == pytest.approx(0.1)
    assert result["gross_bps"] == pytest.approx(0.0)
    assert result["borrow_bps"] == pytest.approx(0.05 * 50 / 365)
    assert result["net_bps"][5] == pytest.approx(-0.5 - 0.05 * 50 / 365 / (1 - 0.0005))
    bars[2, 1] = np.nan
    with pytest.raises(ValueError, match="existing holding"):
        study.mark(decisions, dates, STOCKS, bars)
    bars[1, 1] = np.nan
    bars[2, 1] = 100
    recovered = study.mark(decisions, dates, STOCKS, bars)
    assert recovered["traded_nav"] == pytest.approx(0.2)
    assert recovered["net_bps"][5] == pytest.approx(-1.0)


def test_frozen_inference_binds_the_last_close_and_excludes_unavailable_stocks(
    tmp_path, monkeypatch, frozen_policy_weights
):
    dates = study.xc.get_calendar("XNYS").sessions_in_range("2023-01-01", "2025-07-03")[-study.HISTORY :]
    dates = dates.strftime("%Y-%m-%d").to_numpy(dtype="U10")
    rng = np.random.default_rng(50)
    shape = (len(dates), len(STOCKS) + 1)
    close = 100 * np.exp(np.cumsum(0.01 * rng.normal(size=shape), axis=0))
    opening = close * np.exp(0.005 * rng.normal(size=shape))
    bars = np.stack(
        (
            opening,
            1.01 * np.maximum(opening, close),
            0.99 * np.minimum(opening, close),
            close,
            rng.uniform(1e6, 1e7, size=shape),
            (opening + close) / 2,
        ),
        axis=-1,
    )
    bars[-1, 0] = np.nan
    quality = rng.normal(size=(len(dates), len(STOCKS), len(study.FACTORS)))
    quality[-1, 1, 1:] = np.nan
    panel, checkpoint = tmp_path / "panel.npz", tmp_path / "checkpoint.npz"
    np.savez(panel, dates=dates, symbols=[*STOCKS, "SPY"], bars=bars, quality=quality)
    np.savez(checkpoint, **frozen_policy_weights)
    monkeypatch.setattr(study, "CHECKPOINT", study.sha256_file(checkpoint))
    digest = study.sha256_file(panel)
    forward = study.decide(panel, digest, checkpoint, dt.datetime(2025, 7, 3, 18, tzinfo=dt.UTC))
    decision = forward.decision
    assert decision["as_of"] == "2025-07-03" and decision["session"] == "2025-07-07"
    assert decision["input_sha256"] == digest and decision["arm"] == "res_tug_xbrl:K4"
    assert decision["available"] == len(STOCKS) - 1
    assert decision["filing_scores"] == len(STOCKS) - 2
    assert decision["weights"][STOCKS[0]] == 0
    weights = np.array(list(decision["weights"].values()))
    assert 0 < np.abs(weights).sum() <= 1 + 1e-12
    assert abs(weights.sum()) < 1e-12
    assert decision["audit"]["max_sector_beta_basis_error"] < 1e-12

    shadow = forward.shadow_input
    assert shadow["sessionDate"] == decision["session"]
    assert tuple(shadow["symbols"]) == STOCKS
    assert shadow["marksUsd"][0] is None
    np.testing.assert_array_equal(shadow["marksUsd"][1:], bars[-1, 1:-1, 3])
    assert shadow["xbrlQualityScores"][:2] == [None, None]
    assert shadow["risk"]["available"][:2] == [False, True]
    assert len(shadow["risk"]["returnHistory"]) == 63
    assert np.shape(shadow["residualSeedScores"]) == np.shape(shadow["tugSeedScores"]) == (5, len(STOCKS))
    assert json.loads(json.dumps(shadow, allow_nan=False)) == shadow

    # The current close cannot change any older tranche in today's blend.
    prior = shadow["priorSamePhaseTranches"]
    assert np.shape(prior) == (3, len(STOCKS))
    assert all(np.any(row) for row in prior)
    quality[-1] *= -1
    np.savez(panel, dates=dates, symbols=[*STOCKS, "SPY"], bars=bars, quality=quality)
    revised = study.decide(panel, study.sha256_file(panel), checkpoint, dt.datetime(2025, 7, 3, 18, tzinfo=dt.UTC))
    assert revised.shadow_input["priorSamePhaseTranches"] == prior
    assert revised.decision["weights"] != decision["weights"]
