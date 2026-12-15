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


def _cash_plan():
    a, b, *_ = study.SECTOR_COLUMNS["XLK"]
    c = study.SECTOR_COLUMNS["XLE"][0]
    weights = {s: 0.0 for s in STOCKS}
    weights[STOCKS[a]], weights[STOCKS[c]] = 0.5, -0.5
    context = {
        "sessionDate": "2025-07-07",
        "symbols": list(STOCKS),
        "risk": {"available": [i in (a, b, c) for i in range(len(STOCKS))]},
    }
    return study.ForwardPlan(_decision() | {"weights": weights, "available": 3}, context), a, b, c


def test_cash_targets_preserve_sector_budgets_and_exclude_unavailable_names():
    plan, a, b, c = _cash_plan()
    targets = study.cash_targets(plan)
    assert targets["long"] == {STOCKS[a]: 0.99}
    assert targets["sector"] == {STOCKS[a]: 0.495, STOCKS[b]: 0.495}
    assert targets["equal"] == {STOCKS[i]: 0.33 for i in (a, b, c)}
    assert plan.decision["weights"][STOCKS[c]] == -0.5
    plan.decision["weights"].update({STOCKS[a]: 0.0, STOCKS[c]: 0.0})
    assert study.cash_targets(plan) == {"long": {}, "sector": {}, "equal": targets["equal"]}


def test_cash_mark_funds_ten_independent_slots_and_buys_spy_once():
    plan, a, _, _ = _cash_plan()
    dates = ("2025-07-03", "2025-07-07", "2025-07-08")
    symbols = (*STOCKS, "SPY")
    bars = np.full((3, len(symbols), 4), 100.0)
    bars[1, a] = [100, 110, 100, 110]
    bars[1, -1] = [100, 105, 100, 105]
    bars[2, a], bars[2, -1] = 121, 105
    first = study.mark_cash([plan], dates[:2], symbols, bars[:2])
    assert first["session"] == dates[1]
    for arm, expected in (("long", 99), ("sector", 49.5), ("equal", 33)):
        assert first[arm]["net_bps"][5] == pytest.approx(expected - 0.495)
    assert first["SPY"]["net_bps"][5] == pytest.approx(495 - 4.95)

    second = study.ForwardPlan(
        plan.decision | {"as_of": dates[1], "session": dates[2], "at": "2025-07-07T20:01:00+00:00"},
        plan.shadow_input | {"sessionDate": dates[2]},
    )
    result = study.mark_cash([plan, second], dates, symbols, bars)
    fee = 0.99 * 0.0005
    assert result["long"]["net_bps"][5] == pytest.approx(10000 * (0.1089 - fee) / (10 + 0.099 - fee))
    assert result["long"]["cumulative_net_bps"][5] == pytest.approx(1000 * (0.2079 - 2 * fee))
    assert result["SPY"]["net_bps"][5] == pytest.approx(0.0)
    assert result["SPY"]["cumulative_net_bps"][5] == pytest.approx(495 - 4.95)
    bars[2, a] = np.nan
    with pytest.raises(ValueError, match="existing holding"):
        study.mark_cash([plan, second], dates, symbols, bars)


def test_cash_slots_return_to_their_own_phase_after_ten_opens():
    first, a, b, _ = _cash_plan()
    symbols = (*STOCKS, "SPY")
    calendar = study.xc.get_calendar("XNYS")
    dates = tuple(calendar.sessions_in_range("2025-07-03", "2025-07-21").strftime("%Y-%m-%d")[:12])
    plans = [first]
    for i in range(1, 11):
        d = first.decision | {
            "as_of": dates[i],
            "session": dates[i + 1],
            "at": calendar.session_close(dates[i]).isoformat(),
        }
        if i == 10:
            d["weights"] = d["weights"] | {STOCKS[a]: 0.0, STOCKS[b]: 0.5}
        plans.append(study.ForwardPlan(d, first.shadow_input | {"sessionDate": dates[i + 1]}))
    bars = np.full((len(dates), len(symbols), 4), 100.0)
    bars[-1, b] = (100, 120, 100, 120)
    last = study.mark_cash(plans, dates, symbols, bars)
    fee = 0.99 * 0.0005
    # Ten opening buys. Only the first phase sells its old position and buys the replacement.
    swap_cost = 0.0005 * (0.99 + 0.99 * (1 - fee))
    pnl = (1 - fee) * 0.99 * 0.2 - swap_cost
    assert last["long"]["net_bps"][5] == pytest.approx(10000 * pnl / (10 * (1 - fee)))
    assert last["SPY"]["net_bps"][5] == pytest.approx(0)


def test_cash_controls_defer_independently_and_refuse_unbound_inputs():
    plan, a, b, c = _cash_plan()
    dates, symbols = ("2025-07-03", "2025-07-07"), (*STOCKS, "SPY")
    bars = np.full((2, len(symbols), 4), 100.0)
    bars[1, b] = np.nan
    day = study.mark_cash([plan], dates, symbols, bars)
    assert day["long"]["net_bps"][5] == pytest.approx(-0.495)
    for name in ("equal", "sector"):
        assert day[name]["new_signal_deferred"] and day[name]["net_bps"][5] == 0
    for changed in ({"symbols": list(reversed(STOCKS))}, {"sessionDate": "2025-07-08"}):
        with pytest.raises(ValueError):
            study.cash_targets(study.ForwardPlan(plan.decision, plan.shadow_input | changed))
    with pytest.raises(ValueError):
        study.mark_cash([plan], dates, symbols[::-1], bars)
    with pytest.raises(ValueError):
        study.mark_cash([plan], ("2025-07-07", "2025-07-08"), symbols, bars)
    for value in (float("nan"), float("inf"), 1, 0.25, True):
        broken = plan.decision | {"weights": plan.decision["weights"] | {STOCKS[a]: value}}
        with pytest.raises(ValueError):
            study.cash_targets(study.ForwardPlan(broken, plan.shadow_input))
    plan.shadow_input["risk"]["available"][c] = False
    plan.decision["available"] = 2
    with pytest.raises(ValueError):
        study.cash_targets(plan)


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
