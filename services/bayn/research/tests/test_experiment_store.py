"""Tests for PostgreSQL + S3 research experiment store helpers."""

from __future__ import annotations

import json

import pytest

from bayn_research.experiments import (
    DEFAULT_LEDGER_PATH,
    UPSERT_RESEARCH_EXPERIMENT_SQL,
    build_upsert_params,
    validate_s3_artifact_uri,
    verify_ledger,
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
    assert "ON CONFLICT (experiment_id) DO UPDATE" in UPSERT_RESEARCH_EXPERIMENT_SQL


def test_validate_s3_artifact_uri_rejects_non_s3_schemes() -> None:
    assert validate_s3_artifact_uri(None) is None
    assert validate_s3_artifact_uri("s3://agents-artifacts/alpha-17/receipt.json") == (
        "s3://agents-artifacts/alpha-17/receipt.json"
    )
    for bad in ("https://example.com/a.json", "s3://bad bucket/key", "s3://x", "/tmp/local.json"):
        with pytest.raises(ValueError, match="artifact_s3_uri"):
            validate_s3_artifact_uri(bad)
