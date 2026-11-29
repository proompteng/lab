"""Tests for PostgreSQL + S3 research experiment store and `record_experiment` integration."""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any

import pytest

from bayn_research.experiments import (
    DEFAULT_LEDGER_PATH,
    UPSERT_RESEARCH_EXPERIMENT_SQL,
    ExperimentRecord,
    build_upsert_params,
    build_upsert_payload,
    record_experiment,
    upsert_experiment,
    validate_s3_artifact_uri,
    verify_ledger,
)


class _FakeCursor:
    def __init__(self, calls: list[tuple[str, tuple[Any, ...]]]) -> None:
        self._calls = calls

    def execute(self, sql: str, params: tuple[Any, ...]) -> None:
        self._calls.append((sql, params))

    def __enter__(self) -> _FakeCursor:
        return self

    def __exit__(self, *args: object) -> None:
        return None


class _FakeConnection:
    def __init__(self) -> None:
        self.calls: list[tuple[str, tuple[Any, ...]]] = []
        self.committed = 0

    def cursor(self) -> _FakeCursor:
        return _FakeCursor(self.calls)

    def commit(self) -> None:
        self.committed += 1


def _sample_record(commit: str = "52c89ae") -> ExperimentRecord:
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
        artifact_sha256="a" * 64,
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
    assert "WHEN EXCLUDED.artifact_sha256 = public.research_experiments.artifact_sha256" in (
        UPSERT_RESEARCH_EXPERIMENT_SQL
    )
    assert "ELSE NULL" in UPSERT_RESEARCH_EXPERIMENT_SQL


def test_record_experiment_writes_postgres_without_touching_jsonl_when_db_configured(tmp_path: Path) -> None:
    conn = _FakeConnection()
    rec = _sample_record(commit="52c89ae")
    uri = "s3://bayn-research/experiments/alpha-99/receipt.json"
    saved = record_experiment(rec, db_connection=conn, artifact_s3_uri=uri)
    assert saved == rec
    assert conn.committed == 1
    assert len(conn.calls) == 1
    sql, params = conn.calls[0]
    assert sql == UPSERT_RESEARCH_EXPERIMENT_SQL
    assert params[0] == "ALPHA-99"
    assert params[11] == uri
    assert params[13] == "52c89ae"

    # Explicit ledger_path still writes both when requested
    jsonl_path = tmp_path / "ledger.jsonl"
    record_experiment(rec, ledger_path=jsonl_path, db_connection=conn, artifact_s3_uri=uri)
    assert jsonl_path.is_file()
    assert conn.committed == 2


def test_upsert_experiment_builds_canonical_payload_and_requires_target(monkeypatch: pytest.MonkeyPatch) -> None:
    rec = _sample_record(commit="abcdef1")
    payload = json.loads(build_upsert_payload(rec, artifact_s3_uri="s3://agents-artifacts/alpha-99.json"))
    assert payload["experiment_id"] == "ALPHA-99"
    assert payload["git_commit"] == "abcdef1"
    assert payload["artifact_s3_uri"] == "s3://agents-artifacts/alpha-99.json"

    monkeypatch.delenv("BAYN_RESEARCH_DATABASE_URL", raising=False)
    with pytest.raises(ValueError, match="BAYN_RESEARCH_DATABASE_URL"):
        upsert_experiment(rec)


def test_validate_s3_artifact_uri_rejects_non_s3_schemes() -> None:
    assert validate_s3_artifact_uri(None) is None
    assert validate_s3_artifact_uri("s3://agents-artifacts/alpha-17/receipt.json") == (
        "s3://agents-artifacts/alpha-17/receipt.json"
    )
    for bad in ("https://example.com/a.json", "s3://bad bucket/key", "s3://x", "/tmp/local.json"):
        with pytest.raises(ValueError, match="artifact_s3_uri"):
            validate_s3_artifact_uri(bad)
