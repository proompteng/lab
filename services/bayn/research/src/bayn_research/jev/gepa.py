"""Compile, but never submit, a bounded native study with the registered one-string editor."""

from __future__ import annotations

import json
import runpy
import subprocess
from datetime import datetime, time
from pathlib import Path

from .calibration import NY
from .features import DEVELOPMENT_CUTOFF, is_equity
from .questions import MODEL
from .retained import verify

_REPOSITORY = "registry.ide-newton.ts.net/lab/bayn"
BAYN = Path(__file__).resolve().parents[4]


def _check_task(task: dict) -> dict:
    native = task["input"]
    inference = native["inference"]
    if (
        native["schemaVersion"] != "bayn.backtest.v11"
        or native["policy"] != "JEV"
        or native["build"]["imageRepository"] != _REPOSITORY
        or native["latencyStress"] is not None
        or inference["mode"] != "measured-providers"
        or inference["models"] != {"jev": MODEL}
    ):
        raise ValueError("Expected native Jev evaluation inputs")
    start, end = [datetime.fromisoformat(native["interval"][field]) for field in ("startAt", "endAt")]
    if start.tzinfo is None or end.tzinfo is None:
        raise ValueError("Supply absolute timestamps")
    start, end = start.astimezone(NY), end.astimezone(NY)
    if (
        start.date() != end.date()
        or start.weekday() >= 5
        or start.time() < time(9, 30)
        or end.time() > time(16)
        or end.date().isoformat() >= DEVELOPMENT_CUTOFF
    ):
        raise ValueError("Study must stay in a regular development session")
    sources = native["source"]["marketSources"]
    if not sources or any(not source["symbols"] or not all(map(is_equity, source["symbols"])) for source in sources):
        raise ValueError("Only equity sources allowed")
    rates = inference["costs"]["rates"]
    if not any(
        r["provider"] == "typesafe"
        and r["model"] == MODEL
        and r["currency"] == "USD"
        and r["inputMicrosPerMillionTokens"] == "42000"
        and r["outputMicrosPerMillionTokens"] == "0"
        and r["effectiveFrom"] <= native["interval"]["startAt"]
        and r["effectiveUntil"] > native["interval"]["endAt"]
        for r in rates
    ):
        raise ValueError("Missing registered Jev price")
    receipt = Path(task["sourceReceiptPath"])
    verify(receipt, task["sourceReceiptSha256"])
    verify(Path(task["arrivalsPath"]), native["source"]["dataSha256"])
    return {
        "input": native,
        "receipt": receipt.read_bytes().decode(),
        "digest": task["sourceReceiptSha256"],
        "operatingAllocations": task["operatingAllocations"],
    }


def freeze(editor: dict, blocks: dict) -> dict:
    """Use the real runner's study validator. Native source, broker and compiler checks still apply at execution."""
    if set(blocks) != {"sourceRevision", "imageDigest", "development", "evaluation"} or set(editor) != {
        "baseline",
        "editor",
    }:
        raise ValueError("Supply only the native editor and reviewed bindings")
    policy = editor["editor"]["policy"]
    if policy["harness"] != "opencode" or policy["model"] != "glm-5.3-flash-free" or policy["maximumModelCalls"] != 1:
        raise ValueError("Use the registered OpenCode proposer")
    # Two distinct development candidates, followed by baseline, challenger and unchanged repeat.
    calls = sum(
        multiplier * task["input"]["inference"]["maximumCalls"]
        for group, multiplier in (("development", 2), ("evaluation", 3))
        for task in blocks[group]
    )
    manifest = {
        **blocks,
        **editor,
        "schemaVersion": "bayn.jev-gepa-study.v1",
        "imageRepository": _REPOSITORY,
        "seed": 12,
        "maximumSearchEvaluations": 2,
        "maximumEditorCalls": 1,
        "maximumNativeCalls": calls,
        "maximumWallSeconds": 3600,
    }
    runpy.run_path(str(BAYN / "gepa" / "runner.py"))["validate_study"](manifest)
    packets = [_check_task(task) for task in blocks["development"] + blocks["evaluation"]]
    subprocess.run(
        ["bun", "tools/jev/autoresearch/preflight.ts"], cwd=BAYN, check=True, input=json.dumps(packets).encode()
    )
    return manifest
