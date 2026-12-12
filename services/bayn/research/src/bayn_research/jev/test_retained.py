import base64
import hashlib
import json
import subprocess
from copy import deepcopy
from dataclasses import replace
from datetime import UTC, datetime, timedelta

import pytest
from cooksafe.key import cache_key

from .features import Bar
from .gepa import BAYN, freeze
from .questions import wire
from .replay import Context
from .retained import _development, _selected_answers, as_of, be30_path, export_decisions, first_prints
from .study import obstruction_bounds, stage
from .test_calibration import evidence
from .test_questions import PNG


def test_only_decode_explicit_development_dates(tmp_path):
    # The sealed sentinel would fail JSON parsing; it must never be decoded.
    data = [b'{"session_date": "2026-12-07",not-json', b'{"session_date":"2026-11-25"}']
    assert _development(data) == [{"session_date": "2026-11-25"}]
    with pytest.raises(ValueError, match="ambiguous"):
        _development([b'{"session_date":"2026-11-25","session_date":"2026-12-07"}'])
    archive = tmp_path / "bad.zip"
    archive.write_bytes(b"not the retained archive")
    with pytest.raises(ValueError, match="SHA-256"):
        export_decisions(archive, tmp_path / "bad.ndjson")
    assert not (tmp_path / "bad.ndjson").exists()


def test_join_by_symbol_and_setup_not_first_available_answer():
    structure = {}
    for name in ("support", "resistance", "base"):
        structure[name + "_present"] = {"type": "noul", "noul": 0.81}
        structure[name + "_region"] = {"type": "box", "confidence": 0.73}
    answers = {}
    for setup, value in (("base_breakout", 0.1), ("support_recovery", 0.94)):
        for suffix in ("confirmed", "stop_invalidates", "target_obstructed"):
            answers[f"equity_{setup}_{suffix}"] = {"type": "noul", "noul": value}
    record = {"symbol": "INTC", "answers": answers, "visualAnswers": structure}
    data = {"resolved_answers": [{"symbol": "AAPL"}, record]}
    selected = _selected_answers(data, "INTC", "SUPPORT_RECOVERY")
    assert selected["setup.noul"] == 0.94 and selected["base_region.confidence"] == 0.73
    data["resolved_answers"].append(record)
    with pytest.raises(ValueError):
        _selected_answers(data, "INTC", "SUPPORT_RECOVERY")


def test_be30_only_arms_on_completed_in_position_bars():
    row = evidence()[0]
    fill = {"n_entry_fills": 1, "n_exit_fills": 1, "ent_vwap": 100, "side": "LONG"}
    bar = Bar(100, 101, 99, 100, 10, 100)
    # Fill at 10:00:10 ET. First fully observed minute ends at 10:02 ET.
    row = replace(row, closed=row.decision + timedelta(minutes=2))
    tape = {row.symbol: {31: bar, 32: bar, 33: bar}}
    assert be30_path(row, fill, tape) == "armed_only"
    later = replace(row, closed=row.closed + timedelta(minutes=1))
    assert be30_path(later, fill, tape) == "later_revisit"
    assert be30_path(later, fill | {"n_entry_fills": 2}, tape) == "multiple_fills"
    del tape[row.symbol][32]
    assert be30_path(later, fill, tape) == "no_complete_path"


def test_unknown_and_missing_are_not_releases():
    cell = {
        "session": "2026-11-24",
        "setup": "BASE_BREAKOUT",
        "proposals": 5,
        "allThreePass": 1,
        "onlyObstructionFails": 3,
    }
    audit = {**cell, "strata": [cell]}
    base = {"session": cell["session"], "setup": cell["setup"], "obstruction": 0.5, "soleVeto": True, "original": False}
    rows = [base | {"reference": {"status": ref}, "replacement": ref == "ABSENT"} for ref in ("UNKNOWN", "ABSENT")]
    result = obstruction_bounds(audit, rows)
    assert result["releaseBounds"] == [1, 2]
    assert result["passBounds"] == [1, 3]
    assert result["soleVetoReference"] == {"ABSENT": 1, "UNKNOWN": 1}
    assert result["gaps"] == [
        {"session": cell["session"], "setup": cell["setup"], "missing": 3, "pass": 1, "soleVeto": 1}
    ]
    assert result["known"] == 1 and result["chartBrier"] == 0.25
    with pytest.raises(ValueError, match="conflicts"):
        obstruction_bounds(audit, rows * 2)


def test_packet_price_and_order_binding(tmp_path):
    row = evidence()[0]
    path = tmp_path / "requests"
    plan = stage(path, [row], {row.key: Context({"side": "long"}, PNG)}, {row.key: 1000})
    bodies = path.read_text().splitlines()
    assert len(bodies) == plan["requests"] == 2
    assert plan["sha256"] == hashlib.sha256(path.read_bytes()).hexdigest()
    assert json.loads(bodies[0]) == json.loads(bodies[1]) and bodies[0] != bodies[1]
    for body, binding in zip(bodies, plan["bindings"], strict=True):
        assert binding["cacheKey"] == cache_key("answer", {"wire": body})
        assert row.key not in body
    assert plan["estimatedInputTokens"] == sum(1000 + (b["nonAssetBytes"] + 3) // 4 for b in plan["bindings"])
    assert float(plan["estimatedInputUsd"]) == pytest.approx(plan["estimatedInputTokens"] * 0.042 / 1_000_000)
    with pytest.raises(FileExistsError):
        stage(path, [row], {row.key: Context({"side": "long"}, PNG)}, {row.key: 1000})


def test_native_freeze_checks_real_runner_boundaries_and_source_bytes(tmp_path):
    # Exercise the existing deterministic equity fixture through both native validators, without dispatch.
    fixture = json.loads(
        subprocess.check_output(
            [
                "bun",
                "-e",
                """
      import { frozenControlFixture, compressedControlFixture } from './src/intraday-replay/control-study.test-support'
      import { nativeEditor } from './tools/jev/autoresearch/cli'
      const {input,receipt,retained}=frozenControlFixture()
      console.log(JSON.stringify({input:input.backtest,receipt:receipt.value,editor:nativeEditor(),
        compressed:compressedControlFixture(retained.body).toString('base64')}))
    """,
            ],
            cwd=BAYN,
        )
    )
    editor = fixture["editor"]
    path = tmp_path / "arrivals"
    path.write_bytes(base64.b64decode(fixture["compressed"]))
    receipt = tmp_path / "source.json"
    receipt.write_text(wire(fixture["receipt"]))
    build = fixture["input"]["build"]

    def task(name, date):
        return {
            "id": name,
            "arrivalsPath": str(path),
            "sourceReceiptPath": str(receipt),
            "sourceReceiptSha256": hashlib.sha256(receipt.read_bytes()).hexdigest(),
            "operatingAllocations": [{"sessionDate": date, "infrastructure": None, "research": None}],
            "input": fixture["input"]
            | {"interval": {"startAt": date + "T13:30:00.000Z", "endAt": date + "T20:00:00.000Z"}},
        }

    blocks = {
        "sourceRevision": build["sourceRevision"],
        "imageDigest": build["imageDigest"],
        "development": [task("dev", "2026-09-04")],
        "evaluation": [task("check", "2026-09-08")],
    }
    manifest = freeze(editor, blocks)
    assert manifest["schemaVersion"] == "bayn.jev-gepa-study.v1"
    assert manifest["maximumNativeCalls"] == 5000 and manifest["maximumEditorCalls"] == 1
    bad = deepcopy(blocks)
    bad["evaluation"][0]["input"]["interval"] = bad["development"][0]["input"]["interval"]
    with pytest.raises(ValueError, match="Evaluation must follow"):
        freeze(editor, bad)
    bad = deepcopy(blocks)
    bad["evaluation"][0]["input"]["source"]["marketSources"][0]["symbols"].append("BTC/USD")
    with pytest.raises(ValueError, match="equity"):
        freeze(editor, bad)
    bad = deepcopy(blocks)
    bad["evaluation"][0]["input"]["inference"]["costs"]["rates"] = []
    with pytest.raises(ValueError, match="price"):
        freeze(editor, bad)
    path.write_text("changed")
    with pytest.raises(ValueError, match="SHA-256"):
        freeze(editor, blocks)


def test_bar_availability_requires_completion_and_ingestion_at_the_observation_cut():
    opening = datetime(2026, 11, 24, 14, 30, tzinfo=UTC)
    start = int(opening.timestamp())
    candle = [start, str(start * 1000 + 62_005), [100, 105, 95, 100, 1000, 100.5]]
    page = {"rows": [{"symbol": "SPY", "bars": [candle]}]}
    data = first_prints([page])["2026-11-24"]
    assert not as_of(data, opening + timedelta(seconds=62, milliseconds=5))["SPY"]
    assert as_of(data, opening + timedelta(seconds=62, milliseconds=6))["SPY"][1].vwap == 100.5
    with pytest.raises(ValueError, match="first print"):
        first_prints([page, page])
    candle[1] = str(start * 1000 + 59_000)
    with pytest.raises(ValueError, match="first print"):
        first_prints([page])
