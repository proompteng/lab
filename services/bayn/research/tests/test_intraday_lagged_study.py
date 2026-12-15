"""Frozen decisions, precomputed features and purged walk-forward labels."""

import json
import sys
from dataclasses import asdict
from hashlib import sha256

import pytest

from bayn_research.intraday import lagged_study
from bayn_research.intraday.lagged import SECOND, WINDOW, Signal
from bayn_research.intraday.lagged_study import main, walk_forward

BASKET = list("ABCDE")
DAY = 86400 * SECOND


def prepared():
    sessions = []
    for i in range(1, 10):
        op = i * DAY
        cut = op + 2 * WINDOW
        close = op + 5 * WINDOW
        cycle = f"c{i}"
        signals = {s: asdict(Signal(cut, 0.0, 0.0, 0.0, 1.0, 1.0, 1.0, 5.0, 3, 50)) for s in [*BASKET, "SPY", "QQQ"]}
        rows = [
            dict(cycle=cycle, proposal=s, symbol=s, side=1, selected=s == "A", spread_bp=1.0, shares=3, limit=10000000)
            for s in BASKET[:2]
        ]
        snap = dict(cut=cut, as_of=cut + 5, created=cut + 10, cycle=cycle, candidates=rows, signals=signals, gaps={})
        sample = dict(open_ns=op, close_ns=close, cut_ns=cut, symbol="C", features=[1.0] * 14, context=[1.0] * 4)
        sessions.append(
            dict(open=op, close=close, fee_bp=0.25, labels_at=close + 1, training=[[sample, 5.0]], decisions=[snap])
        )
    return dict(universe=BASKET, sessions=sessions)


def test_walk_respects_the_embargo_and_never_activates_rejections():
    panel = prepared()
    for day in panel["sessions"][-2:]:
        day["training"][0][1] = -1e6
    out = walk_forward(panel)
    assert out[6]["decisions"][0]["scores"]["A"]["local"] == {"reason": "history"}
    assert out[-1]["models"]["local"]["sessions"] == [n * DAY for n in range(1, 8)]
    assert out[-1]["models"]["context"]["observations"] == 7
    dec = out[-1]["decisions"][0]
    assert dec["pair"] == "B" and dec["selected"] == "A"
    assert dec["rank"] == {"ridge": 1, "local": 1, "context": 1}
    assert dec["scores"]["A"]["local"] == {"edge_bp": 1.75, "verdict": "retain", "prediction_bp": 5.0}
    assert dec["scores"]["B"]["local"]["verdict"] == "rejected"
    panel["sessions"][-1]["decisions"][0]["gaps"]["B"] = "quotes_stale"
    panel["sessions"][-1]["decisions"][0]["signals"].pop("SPY")
    dec = walk_forward(panel)[-1]["decisions"][0]
    assert dec["pair"] == "B" and dec["rank"]["local"] is None
    assert dec["scores"]["B"]["local"] == {"reason": "quotes_stale"}
    assert dec["scores"]["A"]["context"] == {"reason": "context"}
    assert dec["scores"]["A"]["local"]["verdict"] == "retain"


def test_decision_without_a_valid_choice_or_breadth_is_unscored():
    panel = prepared()
    dec = panel["sessions"][-1]["decisions"][0]
    dec["signals"].pop("E")
    dec["candidates"][0]["selected"] = False
    out = walk_forward(panel)[-1]["decisions"][0]
    assert out["selected"] is None and out["pair"] is None
    assert out["scores"]["A"]["ridge"] == {"reason": "breadth"}
    assert all(rank is None for rank in out["rank"].values())


@pytest.mark.parametrize(
    "bad", ["future", "wrong_cut", "duplicate", "conflicting", "extra", "training", "labels_at", "universe", "time"]
)
def test_fail_closed(bad):
    panel = prepared()
    day = panel["sessions"][0]
    dec = day["decisions"][0]
    if bad == "future":
        dec["as_of"] = dec["cut"] - 1
    if bad == "wrong_cut":
        dec["signals"]["B"]["cut_ns"] += 1
    if bad == "duplicate":
        day["decisions"].append(dec)
    if bad == "conflicting":
        dec["candidates"][1]["selected"] = True
    if bad == "extra":
        dec["candidates"][0]["symbol"] = "SPY"
    if bad == "training":
        day["training"][0][0]["open_ns"] += 1
    if bad == "labels_at":
        day["labels_at"] = panel["sessions"][2]["open"]
    if bad == "universe":
        panel["universe"] = ["A", "B", "C", "D", "SPY"]
    if bad == "time":
        panel["sessions"][2]["open"] = panel["sessions"][1]["open"]
    with pytest.raises(ValueError):
        walk_forward(panel)


def test_cli_rejects_changed_inputs(tmp_path, monkeypatch, capsys):
    src = tmp_path / "input.json"
    src.write_text(json.dumps(prepared()))
    digest = sha256(src.read_bytes()).hexdigest()
    monkeypatch.setattr(sys, "argv", ["study", str(src), "--sha256", digest])
    main()
    result = json.loads(capsys.readouterr().out)
    assert result["input_sha256"] == digest and len(result["sessions"]) == 9
    src.write_text("{}")
    with pytest.raises(ValueError, match="digest"):
        main()


@pytest.mark.parametrize(
    "bad",
    ["fractional", "no_flow", "zero_risk", "same_bar", "no_breadth", "label_clock", "stale_sentinel", "no_history"],
)
def test_malformed_panel_cannot_earn_a_score(bad):
    panel = prepared()
    day = panel["sessions"][-1]
    row = day["decisions"][0]
    if bad == "fractional":
        row["as_of"] = float(row["as_of"])
    if bad == "no_flow":
        row["signals"]["A"]["signed"] = 0
    if bad == "zero_risk":
        row["signals"]["A"]["risk_bp"] = 0
    if bad == "same_bar":
        day["training"][0][0]["cut_ns"] = day["close"] - WINDOW
    if bad == "no_breadth":
        day["training"][0][0]["features"][-1] = None
    if bad == "label_clock":
        day["labels_at"] = float("nan")
    if bad == "stale_sentinel":
        row["gaps"]["A"] = "retain"
    if bad == "no_history":
        day["training"].append(day["training"][0])
    with pytest.raises(ValueError):
        walk_forward(panel)


@pytest.mark.parametrize("clock", ["open", "close", "labels_at"])
def test_sealed_session_clock_rejects_entire_panel_before_scoring(clock, monkeypatch):
    panel = prepared()
    panel["sessions"][-1][clock] = 1704153600 * SECOND  # 2024-01-02T00:00:00Z

    def unexpected_score(*args):
        pytest.fail("protected panel reached scoring before its complete metadata was checked")

    monkeypatch.setattr(lagged_study, "_score_day", unexpected_score)
    with pytest.raises(ValueError, match="sealed holdout"):
        walk_forward(panel)
