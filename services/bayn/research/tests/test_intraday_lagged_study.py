"""Frozen decisions, precomputed features and purged walk-forward labels."""

import json
import sys
from dataclasses import asdict
from datetime import UTC, datetime, timedelta
from hashlib import sha256
from pathlib import Path

import pytest

from bayn_research.data.dev_cube import HoldoutLeakageError
from bayn_research.harness.catalog import CATALOG
from bayn_research.intraday import lagged_study
from bayn_research.intraday.lagged import SECOND, WINDOW, Signal
from bayn_research.intraday.lagged_study import main, walk_forward

BASKET = list("ABCDE")
DAY = 86400 * SECOND


def _ns(year: int, month: int, day: int, hour: int = 0, minute: int = 0, second: int = 0) -> int:
    return int(datetime(year, month, day, hour, minute, second, tzinfo=UTC).timestamp()) * SECOND


def _dated_panel(open_dates: list[tuple[int, int, int]]) -> dict:
    sessions = []
    for i, (y, m, d) in enumerate(open_dates, start=1):
        op = _ns(y, m, d, 14, 30)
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
    with pytest.raises(HoldoutLeakageError, match="sealed holdout"):
        walk_forward(panel)


@pytest.mark.parametrize("clock", ["open", "close", "labels_at"])
@pytest.mark.parametrize(
    "stamp",
    [
        (2017, 1, 1, 0, 0, 0),
        (2017, 1, 3, 14, 30, 0),
        (2018, 12, 31, 21, 0, 0),
        (2019, 1, 1, 4, 59, 59),  # 2018-12-31 23:59:59 EST in America/New_York
    ],
)
def test_holdout_a_session_clock_rejects_entire_panel_before_scoring(clock, stamp, monkeypatch):
    panel = _dated_panel([(2019, 1, 2 + i) for i in range(9)])
    panel["sessions"][-1][clock] = _ns(*stamp)

    def unexpected_score(*args):
        pytest.fail("HOLDOUT_A panel reached scoring before complete clock preflight")

    monkeypatch.setattr(lagged_study, "_score_day", unexpected_score)
    with pytest.raises(HoldoutLeakageError, match="HOLDOUT_A"):
        walk_forward(panel)


@pytest.mark.parametrize(
    "dates",
    [
        [(2018, 12, 28), (2018, 12, 31), (2019, 1, 2), (2019, 1, 3)],  # HOLDOUT_A + DEV
        [(2023, 12, 28), (2023, 12, 29), (2024, 1, 2), (2024, 1, 3)],  # DEV + HOLDOUT_B
        [(2016, 12, 29), (2016, 12, 30), (2019, 1, 2), (2019, 1, 3)],  # 2016 + 2019 straddling HOLDOUT_A
    ],
)
def test_mixed_panels_reject_atomically_before_scoring(dates, monkeypatch):
    panel = _dated_panel(dates)

    def unexpected_score(*args):
        pytest.fail("mixed panel reached scoring before full-panel holdout check")

    monkeypatch.setattr(lagged_study, "_score_day", unexpected_score)
    with pytest.raises(HoldoutLeakageError, match="sealed holdout"):
        walk_forward(panel)


@pytest.mark.parametrize(
    "start_date",
    [
        datetime(2019, 1, 2, tzinfo=UTC),
        datetime(2023, 12, 18, tzinfo=UTC),
    ],
)
def test_valid_real_date_dev_boundary_panels_score_normally(start_date):
    dates = [(start_date + timedelta(days=i)).timetuple()[:3] for i in range(9)]
    out = walk_forward(_dated_panel(dates))
    assert len(out) == 9


@pytest.mark.parametrize(
    "stamp",
    [
        (2018, 6, 1, 14, 30, 0),  # HOLDOUT_A
        (2024, 1, 2, 14, 30, 0),  # HOLDOUT_B
    ],
)
@pytest.mark.parametrize(
    "field",
    [
        "decision_cut",
        "decision_as_of",
        "decision_created",
        "signal_cut_ns",
        "training_open_ns",
        "training_close_ns",
        "training_cut_ns",
    ],
)
def test_nested_clock_holdout_leakage_rejects_before_scoring(stamp, field, monkeypatch):
    panel = _dated_panel([(2019, 1, 2 + i) for i in range(9)])
    forged = _ns(*stamp)
    last = panel["sessions"][-1]
    if field == "decision_cut":
        last["decisions"][0]["cut"] = forged
    elif field == "decision_as_of":
        last["decisions"][0]["as_of"] = forged
    elif field == "decision_created":
        last["decisions"][0]["created"] = forged
    elif field == "signal_cut_ns":
        last["decisions"][0]["signals"]["A"]["cut_ns"] = forged
    elif field == "training_open_ns":
        last["training"][0][0]["open_ns"] = forged
    elif field == "training_close_ns":
        last["training"][0][0]["close_ns"] = forged
    elif field == "training_cut_ns":
        last["training"][0][0]["cut_ns"] = forged

    def unexpected_score(*args):
        pytest.fail("forged nested clock reached scoring before preflight")

    monkeypatch.setattr(lagged_study, "_score_day", unexpected_score)
    with pytest.raises(HoldoutLeakageError, match="sealed holdout"):
        walk_forward(panel)


@pytest.mark.parametrize(
    "entry_name",
    ["core-5m-2017-2018", "core-5m-2023-2025", "fresh-5m-2019-2024", "core-5m-2026", "w13-parity"],
)
def test_cli_rejects_sealed_catalog_sha256_before_reading_file(entry_name, tmp_path, monkeypatch):
    src = tmp_path / "renamed-panel.json"
    sealed_sha = CATALOG[entry_name].sha256
    monkeypatch.setattr(Path, "read_bytes", lambda _self: pytest.fail("sealed file must never be read"))
    monkeypatch.setattr(sys, "argv", ["study", str(src), "--sha256", sealed_sha])
    with pytest.raises(HoldoutLeakageError, match="sealed"):
        main()


@pytest.mark.parametrize("bad_sha", ["not-a-sha", "A" * 64, "0" * 63])
def test_cli_rejects_noncanonical_sha256_before_reading_file(bad_sha, tmp_path, monkeypatch):
    src = tmp_path / "panel.json"
    monkeypatch.setattr(Path, "read_bytes", lambda _self: pytest.fail("file must not be read on invalid sha256"))
    monkeypatch.setattr(sys, "argv", ["study", str(src), "--sha256", bad_sha])
    with pytest.raises(ValueError, match="64-hex"):
        main()


def test_cli_rejects_renamed_sealed_file_before_json_decode(tmp_path, monkeypatch):
    src = tmp_path / "looks-like-dev.json"
    raw = b'{"universe": [], "sessions": []}'
    src.write_bytes(raw)
    synthetic_sealed_sha = sha256(raw).hexdigest()
    monkeypatch.setitem(lagged_study._SEALED_CATALOG_SHA256, synthetic_sealed_sha, "synthetic-sealed")
    monkeypatch.setattr(json, "loads", lambda _payload: pytest.fail("sealed bytes must never be JSON-decoded"))
    monkeypatch.setattr(sys, "argv", ["study", str(src), "--sha256", "0" * 64])
    with pytest.raises(HoldoutLeakageError, match="sealed"):
        main()
