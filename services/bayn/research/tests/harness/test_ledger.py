import json
import subprocess
import sys
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

import pytest
from pydantic import ValidationError

from bayn_research.harness.catalog import CATALOG
from bayn_research.harness.ledger import (
    SEED,
    ExperimentRecord,
    append_record,
    load_ledger,
    query_prior_falsifications,
)


def record(**changes):
    attrs = dict(
        experiment_id="test-1",
        wave="test",
        family="drift",
        hypothesis="Compare drift after costs.",
        economic_rationale=None,
        parent_ids=(),
        status="FALSIFIED",
        dev_metrics={"pbo": 0.5},
        holdout_metrics={},
        capacity_at_nav={},
        all_in_cost_usd=None,
        s3_artifacts={"s3://agents-artifacts/bayn-research/test/receipt.json": "a" * 64},
        failure_modes=("spread",),
        next_bets=(),
        tags=("drift", "costs"),
    )
    return ExperimentRecord(**{**attrs, **changes})


def test_historical_seed_ids_pins_and_unknowns(tmp_path):
    entries = load_ledger(tmp_path / "ledger.jsonl")
    assert len(entries) == len(SEED.read_bytes().splitlines())
    assert all(r.source_memory_id and set(r.parent_ids) <= set(entries) for r in entries.values())
    for wave in range(4, 15):
        assert any(r.wave.split("-")[0].rstrip("A") == f"W{wave}" for r in entries.values())
    last = entries["BAYN-W14-2-VOL-SCALING-REGIME-CUDA-20261212"]
    assert str(last.source_memory_id) == "a5b4477a-fda3-42e4-b822-e3901c7aea9a"
    assert last.status == "NO_PROMOTION"
    assert last.dev_metrics["pbo_failures"] == 105 and last.dev_metrics["pbo_splits"] == 252
    proof = CATALOG["w14-2-proof"]
    assert last.s3_artifacts[proof.uri] == proof.sha256
    assert last.all_in_cost_usd is None and not last.capacity_at_nav
    assert not entries["BAYN-W7-4-5M-LEADLAG-CROSSIMPACT-20261212"].holdout_metrics
    sec = entries["ALPHA-15"]
    assert "Item 2.02" in sec.hypothesis
    assert sec.holdout_metrics == {"5bp": {"sharpe": 0.119}, "10bp": {"sharpe": -0.088}}
    assert sec.status == "NO_PROMOTION"
    for exp_id in (
        "BAYN-W14-3R-LPS-FLOW-CUDA-20261213",
        "BAYN-W16-1R-ETF-INTRADAY-CUDA-20261213",
        "BAYN-W17-5-BLACKWELL-SEMIVAR-EOD-GK-20261213",
        "BAYN-W17-3-PASSIVE-EXECUTION-20261213",
    ):
        assert entries[exp_id].status == "NO_PROMOTION"
    assert not entries["BAYN-W16-1R-ETF-INTRADAY-CUDA-20261213"].holdout_metrics
    assert not entries["BAYN-W17-5-BLACKWELL-SEMIVAR-EOD-GK-20261213"].holdout_metrics
    assert not entries["BAYN-W17-3-PASSIVE-EXECUTION-20261213"].holdout_metrics


@pytest.mark.parametrize(
    "changes",
    [
        {"wave": " "},
        {"status": "WINNER"},
        {"parent_ids": ("test-1",)},
        {"dev_metrics": {"pbo": 1.1}},
        {"dev_metrics": {"sharpe": float("nan")}},
        {"all_in_cost_usd": -1},
        {"all_in_cost_usd": float("inf")},
        {"capacity_at_nav": {"unknown": {"fill_ratio": 1.0}}},
        {"s3_artifacts": {"s3://agents-artifacts/object": "a" * 63}},
        {"s3_artifacts": {"https://example.com/receipt": "a" * 64}},
        {"s3_artifacts": {"s3://agents-artifacts/../bucket/key": "a" * 64}},
    ],
)
def test_malformed_ledger_record_rejected(changes):
    with pytest.raises(ValidationError):
        record(**changes)


def test_concurrent_retry_conflicts_and_seed_collision(tmp_path):
    path = tmp_path / "new" / "ledger.jsonl"
    r = record()
    with ThreadPoolExecutor(max_workers=6) as pool:
        assert sum(pool.map(lambda _: append_record(r, path), range(18))) == 1
    before = path.read_bytes()
    assert ExperimentRecord.model_validate_json(before) == r
    with pytest.raises(ValueError, match="conflicting"):
        append_record(record(status="CANDIDATE"), path)
    seed = load_ledger(path)["ALPHA-15"]
    assert not append_record(seed, path)
    with pytest.raises(ValueError, match="conflicting"):
        append_record(record(experiment_id=seed.experiment_id), path)
    assert path.read_bytes() == before
    path.write_bytes(before + record(status="CANDIDATE").model_dump_json().encode())
    with pytest.raises(ValueError, match="conflicting"):
        load_ledger(path)


def test_all_tags_private_overlay_and_cli(tmp_path):
    path = tmp_path / "ledger.jsonl"
    r = record()
    append_record(r, path)
    for status in ("CANDIDATE", "REPLICATED", "PROMOTED"):
        append_record(record(experiment_id=status, status=status), path)
    assert query_prior_falsifications("Drift", ["COSTS", "drift"], path=path) == [r]
    assert query_prior_falsifications("drift", ["costs", "gap"], path=path) == []
    output = subprocess.check_output(
        [
            sys.executable,
            "-m",
            "bayn_research.harness.ledger",
            "--ledger",
            str(path),
            "--family",
            "earnings-drift",
            "--tag",
            "SEC",
            "--tag",
            "costs",
        ],
        text=True,
    )
    assert json.loads(output)["experiment_id"] == "ALPHA-15"
    with pytest.raises(ValueError, match="outside"):
        append_record(r, Path(__file__).with_suffix(".jsonl"))


def test_ontology_bridge_obeys_existing_verdict_and_pin_contract():
    uri = next(iter(record().s3_artifacts))
    kwargs = dict(date="2026-12-12", git_commit="c" * 40, compute_target="test-cpu", universe=["SPY"], artifact_uri=uri)
    with pytest.raises(ValueError):
        record().ontology_record(**kwargs)
    terminal = record(status="NO_PROMOTION", holdout_metrics={"2bp": {"sharpe": 0}})
    payload = terminal.ontology_record(**kwargs)
    assert payload["dev_cpcv_pbo"] == 0.5 and payload["dev_dsr"] is None
    assert payload["artifact_s3_uri"] == uri and payload["artifact_sha256"] == "a" * 64
    assert payload["verdict"] == "NO_PROMOTION"
    assert payload["holdout_cost_surface"] == terminal.holdout_metrics
    with pytest.raises(ValueError):
        terminal.ontology_record(**{**kwargs, "artifact_uri": uri + ".other"})


def test_development_rejection_exports_the_measurements_without_a_holdout():
    rejection = record(status="NO_PROMOTION", dev_metrics={"net_5bp_usd": -10.25, "attempts": 5, "dsr": None})
    payload = rejection.ontology_record(
        date="2026-12-12",
        git_commit="c" * 40,
        compute_target="test-cpu",
        universe=["SPY"],
        artifact_uri=next(iter(rejection.s3_artifacts)),
    )
    assert payload["holdout_cost_surface"] == {}
    evidence = json.loads(payload["notes"])
    assert evidence["evidence_scope"] == "development"
    assert evidence["dev_metrics"] == rejection.dev_metrics
    assert evidence["failure_modes"] == ["spread"]
    assert evidence["family"] == rejection.family
