"""Tests for PostgreSQL + S3 research experiment store, `record_experiment`, and ontology bridge."""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any

import pytest

from bayn_research.experiments import (
    DEFAULT_LEDGER_PATH,
    SELECT_RESEARCH_EXPERIMENTS_SQL,
    UPSERT_RESEARCH_EXPERIMENT_SQL,
    ExperimentRecord,
    LedgerValidationError,
    build_upsert_params,
    load_ledger,
    record_experiment,
    upsert_experiment,
    validate_s3_artifact_uri,
    verify_ledger,
)
from bayn_research.experiments.ontology_bridge import build_knowledge_delta, build_research_context_digest


class _InMemoryExperimentDb:
    """Minimal behavioral DB-API double matching `public.upsert_research_experiment` semantics."""

    def __init__(self) -> None:
        self.rows: dict[str, dict[str, Any]] = {}
        self.committed = 0

    def cursor(self) -> _InMemoryCursor:
        return _InMemoryCursor(self)

    def commit(self) -> None:
        self.committed += 1


class _InMemoryCursor:
    def __init__(self, db: _InMemoryExperimentDb) -> None:
        self._db = db
        self._fetched: list[tuple[Any, ...]] = []

    def execute(self, sql: str, params: tuple[Any, ...] | None = None) -> None:
        if sql == UPSERT_RESEARCH_EXPERIMENT_SQL:
            assert params is not None
            (
                exp_id,
                exp_date,
                hypothesis,
                universe,
                compute_target,
                pbo,
                dsr,
                corr_b0,
                corr_mv3,
                verdict,
                surface_json,
                uri,
                sha,
                commit,
                notes,
            ) = params
            prev = self._db.rows.get(exp_id)
            if uri is not None:
                effective_uri = uri
            elif prev is not None and prev["artifact_sha256"] == sha:
                effective_uri = prev["artifact_s3_uri"]
            else:
                effective_uri = None
            self._db.rows[exp_id] = {
                "experiment_id": exp_id,
                "experiment_date": exp_date,
                "git_commit": commit,
                "compute_target": compute_target,
                "hypothesis": hypothesis,
                "universe": list(universe),
                "dev_cpcv_pbo": pbo,
                "dev_dsr": dsr,
                "holdout_cost_surface": json.loads(surface_json),
                "corr_vs_b0": corr_b0,
                "corr_vs_macro_v3": corr_mv3,
                "verdict": verdict,
                "artifact_sha256": sha,
                "artifact_s3_uri": effective_uri,
                "notes": notes,
            }
            self._fetched = []
            return
        if sql == SELECT_RESEARCH_EXPERIMENTS_SQL:
            self._fetched = [
                (
                    row["experiment_id"],
                    row["experiment_date"],
                    row["git_commit"],
                    row["compute_target"],
                    row["hypothesis"],
                    row["universe"],
                    row["dev_cpcv_pbo"],
                    row["dev_dsr"],
                    row["holdout_cost_surface"],
                    row["corr_vs_b0"],
                    row["corr_vs_macro_v3"],
                    row["verdict"],
                    row["artifact_sha256"],
                    row["notes"],
                )
                for row in self._db.rows.values()
                if row["verdict"] in ("PROMOTED", "NO_PROMOTION")
            ]
            return
        raise AssertionError(f"Unexpected SQL: {sql}")

    def fetchall(self) -> list[tuple[Any, ...]]:
        return list(self._fetched)

    def __enter__(self) -> _InMemoryCursor:
        return self

    def __exit__(self, *args: object) -> None:
        return None


def _sample_record(commit: str = "a" * 40, sha: str = "b" * 64) -> ExperimentRecord:
    return ExperimentRecord(
        experiment_id="ALPHA-99",
        date="2026-11-28",
        git_commit=commit,
        compute_target="colab-l4-gpu",
        hypothesis="Test Postgres experiment store",
        universe=("SPY", "QQQ"),
        dev_cpcv_pbo=0.12,
        dev_dsr=0.91,
        holdout_cost_surface={"5bp": {"sharpe": 1.25}},
        corr_vs_b0=0.04,
        corr_vs_macro_v3=-0.03,
        verdict="NO_PROMOTION",
        artifact_sha256=sha,
        notes="test note",
    )


def test_build_upsert_params_maps_verified_ledger_records() -> None:
    records = verify_ledger(DEFAULT_LEDGER_PATH)
    assert len(records) >= 13
    latest = records[-1]
    uri = "s3://bayn-research/experiments/alpha-16/receipt.json"
    params = build_upsert_params(latest, artifact_s3_uri=uri)
    assert len(params) == 15
    assert params[0] == latest.experiment_id
    assert params[1] == latest.date
    assert params[3] == list(latest.universe)
    assert json.loads(params[10]) == latest.holdout_cost_surface
    assert params[11] == uri
    assert params[12] == latest.artifact_sha256
    assert params[13] == latest.git_commit


def test_record_load_and_ontology_bridge_round_trip_via_postgres(tmp_path: Path) -> None:
    db = _InMemoryExperimentDb()
    commit = "1234567890abcdef1234567890abcdef12345678"
    rec = _sample_record(commit=commit)
    uri = "s3://bayn-research/experiments/alpha-99/receipt.json"

    saved = record_experiment(rec, db_connection=db, artifact_s3_uri=uri)
    assert saved == rec
    assert db.committed == 1

    # An unfinished RUNNING experiment row in Postgres must not break completed-record readers.
    db.rows["ALPHA-RUNNING"] = {**db.rows["ALPHA-99"], "experiment_id": "ALPHA-RUNNING", "verdict": "RUNNING"}

    loaded = load_ledger(db_connection=db)
    assert loaded == [rec]

    digest = build_research_context_digest(db_connection=db)
    assert [row["experiment_id"] for row in digest["experiments"]] == ["ALPHA-99"]

    delta = build_knowledge_delta(
        "ALPHA-99",
        "Verified against Postgres experiment store.",
        acronyms=(
            {
                "name": "Alpha99",
                "description": "Synthetic verification acronym.",
                "sources": ["https://github.com/proompteng/lab/pull/16617"],
            },
        ),
        db_connection=db,
    )
    assert delta["sourceCommit"] == commit

    # Explicit ledger_path still writes both when requested
    jsonl_path = tmp_path / "ledger.jsonl"
    record_experiment(rec, ledger_path=jsonl_path, db_connection=db, artifact_s3_uri=uri)
    assert jsonl_path.is_file()
    assert db.committed == 2


def test_upsert_experiment_requires_database_url_without_connection(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.delenv("BAYN_RESEARCH_DATABASE_URL", raising=False)
    with pytest.raises(ValueError, match="BAYN_RESEARCH_DATABASE_URL"):
        upsert_experiment(_sample_record())


def test_validate_s3_artifact_uri_rejects_non_s3_schemes() -> None:
    assert validate_s3_artifact_uri(None) is None
    assert validate_s3_artifact_uri("s3://agents-artifacts/alpha-17/receipt.json") == (
        "s3://agents-artifacts/alpha-17/receipt.json"
    )
    for bad in ("https://example.com/a.json", "s3://bad bucket/key", "s3://x", "/tmp/local.json"):
        with pytest.raises(ValueError, match="artifact_s3_uri"):
            validate_s3_artifact_uri(bad)


def _development_notes(**changes: Any) -> str:
    return json.dumps(
        {
            "evidence_scope": "development",
            "dev_metrics": {"pnl_usd": 0, "sharpe": None, "trial": "first"},
            "failure_modes": ["Costs erased gross returns."],
            **changes,
        }
    )


def test_development_rejection_round_trips_through_the_existing_postgres_writer() -> None:
    db = _InMemoryExperimentDb()
    payload = _sample_record().to_dict() | {"holdout_cost_surface": {}, "notes": _development_notes()}
    rec = ExperimentRecord.from_dict(payload)
    record_experiment(rec, db_connection=db, artifact_s3_uri="s3://bayn-research/rejections/sample.json")
    assert db.rows[rec.experiment_id]["holdout_cost_surface"] == {}
    assert load_ledger(db_connection=db) == [rec]
    assert json.loads(db.rows[rec.experiment_id]["notes"])["dev_metrics"]["pnl_usd"] == 0


@pytest.mark.parametrize(
    "changes",
    [
        {"verdict": "PROMOTED"},
        {"verdict": "PROMOTED", "holdout_cost_surface": {"sealed_holdout": {"status": "untouched"}}, "notes": None},
        {"holdout_cost_surface": {"5bp": {"pnl_usd": -5}}},
        {"holdout_cost_surface": []},
        {"notes": "development only"},
        {"notes": None},
        {"notes": "{}"},
        {"notes": _development_notes(evidence_scope="validation")},
        {"notes": _development_notes(dev_metrics={})},
        {"notes": _development_notes(dev_metrics={"count": None})},
        {"notes": _development_notes(dev_metrics={"pnl_usd": "unknown"})},
        {"notes": _development_notes(dev_metrics={"count": 1, "bad": True})},
        {"notes": _development_notes(dev_metrics={"count": 1, "bad": []})},
        {"notes": _development_notes(dev_metrics={"count": 1, "bad": float("nan")})},
        {"notes": _development_notes(dev_metrics={"  ": 3})},
        {"notes": _development_notes(failure_modes=[])},
        {"notes": _development_notes(failure_modes=["  "])},
        {"notes": _development_notes(failure_modes="missing list")},
    ],
)
def test_empty_holdout_requires_a_measured_development_rejection(changes: dict[str, Any]) -> None:
    payload = _sample_record().to_dict() | {"holdout_cost_surface": {}, "notes": _development_notes()} | changes
    with pytest.raises(LedgerValidationError):
        ExperimentRecord.from_dict(payload)
