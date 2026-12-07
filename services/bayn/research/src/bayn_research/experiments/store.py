"""PostgreSQL + S3 backing helpers for `public.research_experiments`.

Separates concurrent multi-agent experiment metadata (PostgreSQL `bayn-db`,
queried by Auto Ontology via `bayn_audit_ro`) from heavy backtest receipts and
tensors (Rook-Ceph S3 `bayn-research` / `agents-artifacts`, referenced by
`artifact_s3_uri` and `artifact_sha256`).
"""

from __future__ import annotations

import datetime as dt
import json
import os
import re
from typing import TYPE_CHECKING, Any

import psycopg

if TYPE_CHECKING:
    from bayn_research.experiments.ledger import ExperimentRecord

_S3_URI_RE = re.compile(r"^s3://[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]/[^\s]+$")

UPSERT_RESEARCH_EXPERIMENT_SQL = """
SELECT public.upsert_research_experiment(
  %s::text,
  %s::date,
  %s::text,
  %s::text[],
  %s::text,
  %s::double precision,
  %s::double precision,
  %s::double precision,
  %s::double precision,
  %s::text,
  %s::jsonb,
  %s::text,
  %s::text,
  %s::text,
  %s::text
)
""".strip()

SELECT_RESEARCH_EXPERIMENTS_SQL = """
SELECT
  experiment_id,
  experiment_date,
  git_commit,
  compute_target,
  hypothesis,
  universe,
  dev_cpcv_pbo,
  dev_dsr,
  holdout_cost_surface,
  corr_vs_b0,
  corr_vs_macro_v3,
  verdict,
  artifact_sha256,
  notes
FROM public.research_experiments
WHERE verdict IN ('PROMOTED', 'NO_PROMOTION')
ORDER BY recorded_at ASC, experiment_id ASC
""".strip()


def resolve_database_url(database_url: str | None = None) -> str | None:
    """Resolve an explicit or environment-configured PostgreSQL connection URI."""
    candidate = database_url if database_url is not None else os.environ.get("BAYN_RESEARCH_DATABASE_URL")
    if candidate is None:
        return None
    cleaned = candidate.strip()
    return cleaned if cleaned else None


def validate_s3_artifact_uri(uri: str | None) -> str | None:
    """Validate an optional S3 URI pointing to an immutable experiment receipt bundle."""
    if uri is None:
        return None
    cleaned = uri.strip()
    if not _S3_URI_RE.match(cleaned):
        raise ValueError(f"artifact_s3_uri must be a valid s3://<bucket>/<key> URI, got {uri!r}")
    return cleaned


def build_upsert_params(
    record: ExperimentRecord,
    *,
    artifact_s3_uri: str | None = None,
) -> tuple[Any, ...]:
    """Return strictly ordered SQL parameters for `UPSERT_RESEARCH_EXPERIMENT_SQL`."""
    from bayn_research.experiments.ledger import canonical_json_dumps

    validated_uri = validate_s3_artifact_uri(artifact_s3_uri)
    return (
        record.experiment_id,
        record.date,
        record.hypothesis,
        list(record.universe),
        record.compute_target,
        record.dev_cpcv_pbo,
        record.dev_dsr,
        record.corr_vs_b0,
        record.corr_vs_macro_v3,
        record.verdict,
        canonical_json_dumps(record.holdout_cost_surface),
        validated_uri,
        record.artifact_sha256,
        record.git_commit,
        record.notes,
    )


def upsert_experiment(
    record: ExperimentRecord,
    *,
    database_url: str | None = None,
    artifact_s3_uri: str | None = None,
    connection: Any | None = None,
) -> ExperimentRecord:
    """Persist a validated experiment record into PostgreSQL `public.research_experiments`."""
    params = build_upsert_params(record, artifact_s3_uri=artifact_s3_uri)
    if connection is not None:
        with connection.cursor() as cursor:
            cursor.execute(UPSERT_RESEARCH_EXPERIMENT_SQL, params)
        if hasattr(connection, "commit"):
            connection.commit()
        return record

    effective_url = resolve_database_url(database_url)
    if effective_url is None:
        raise ValueError("database_url or BAYN_RESEARCH_DATABASE_URL is required to upsert into PostgreSQL")

    with psycopg.connect(effective_url) as conn:
        with conn.cursor() as cursor:
            cursor.execute(UPSERT_RESEARCH_EXPERIMENT_SQL, params)
        conn.commit()
    return record


def _row_to_experiment_record(row: tuple[Any, ...]) -> ExperimentRecord:
    from bayn_research.experiments.ledger import ExperimentRecord

    (
        experiment_id,
        experiment_date,
        git_commit,
        compute_target,
        hypothesis,
        universe,
        dev_cpcv_pbo,
        dev_dsr,
        holdout_cost_surface,
        corr_vs_b0,
        corr_vs_macro_v3,
        verdict,
        artifact_sha256,
        notes,
    ) = row
    date_str = experiment_date.isoformat() if isinstance(experiment_date, dt.date) else str(experiment_date)
    surface = json.loads(holdout_cost_surface) if isinstance(holdout_cost_surface, str) else holdout_cost_surface
    return ExperimentRecord.from_dict(
        {
            "experiment_id": experiment_id,
            "date": date_str,
            "git_commit": git_commit,
            "compute_target": compute_target,
            "hypothesis": hypothesis,
            "universe": list(universe),
            "dev_cpcv_pbo": dev_cpcv_pbo,
            "dev_dsr": dev_dsr,
            "holdout_cost_surface": surface,
            "corr_vs_b0": corr_vs_b0,
            "corr_vs_macro_v3": corr_vs_macro_v3,
            "verdict": verdict,
            "artifact_sha256": artifact_sha256,
            "notes": notes,
        }
    )


def load_experiments(
    *,
    database_url: str | None = None,
    connection: Any | None = None,
) -> list[ExperimentRecord]:
    """Load validated `ExperimentRecord` rows from PostgreSQL `public.research_experiments`."""
    if connection is not None:
        with connection.cursor() as cursor:
            cursor.execute(SELECT_RESEARCH_EXPERIMENTS_SQL)
            rows = cursor.fetchall()
        return [_row_to_experiment_record(tuple(row)) for row in rows]

    effective_url = resolve_database_url(database_url)
    if effective_url is None:
        raise ValueError("database_url or BAYN_RESEARCH_DATABASE_URL is required to load from PostgreSQL")

    with psycopg.connect(effective_url) as conn, conn.cursor() as cursor:
        cursor.execute(SELECT_RESEARCH_EXPERIMENTS_SQL)
        rows = cursor.fetchall()
    return [_row_to_experiment_record(tuple(row)) for row in rows]
