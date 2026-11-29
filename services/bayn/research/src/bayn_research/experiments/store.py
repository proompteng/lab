"""PostgreSQL + S3 backing helpers for `public.research_experiments`.

Separates concurrent multi-agent experiment metadata (PostgreSQL `bayn-db`,
queried by Auto Ontology via `bayn_audit_ro`) from heavy backtest receipts and
tensors (Rook-Ceph S3 `bayn-research` / `agents-artifacts`, referenced by
`artifact_s3_uri` and `artifact_sha256`).
"""

from __future__ import annotations

import importlib
import os
import re
import subprocess
from typing import TYPE_CHECKING, Any

if TYPE_CHECKING:
    from bayn_research.experiments.ledger import ExperimentRecord

_S3_URI_RE = re.compile(r"^s3://[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]/[^\s]+$")

UPSERT_RESEARCH_EXPERIMENT_SQL = """
INSERT INTO public.research_experiments (
  experiment_id,
  experiment_date,
  hypothesis,
  universe,
  compute_target,
  dev_cpcv_pbo,
  dev_dsr,
  corr_vs_b0,
  corr_vs_macro_v3,
  verdict,
  holdout_cost_surface,
  artifact_s3_uri,
  artifact_sha256,
  git_commit,
  notes,
  recorded_at,
  updated_at
)
VALUES (
  %s, %s::date, %s, %s::text[], %s,
  %s, %s, %s, %s, %s,
  %s::jsonb, %s, %s, %s, %s,
  now(), now()
)
ON CONFLICT (experiment_id) DO UPDATE SET
  experiment_date = EXCLUDED.experiment_date,
  hypothesis = EXCLUDED.hypothesis,
  universe = EXCLUDED.universe,
  compute_target = EXCLUDED.compute_target,
  dev_cpcv_pbo = EXCLUDED.dev_cpcv_pbo,
  dev_dsr = EXCLUDED.dev_dsr,
  corr_vs_b0 = EXCLUDED.corr_vs_b0,
  corr_vs_macro_v3 = EXCLUDED.corr_vs_macro_v3,
  verdict = EXCLUDED.verdict,
  holdout_cost_surface = EXCLUDED.holdout_cost_surface,
  artifact_s3_uri = CASE
    WHEN EXCLUDED.artifact_s3_uri IS NOT NULL THEN EXCLUDED.artifact_s3_uri
    WHEN EXCLUDED.artifact_sha256 = public.research_experiments.artifact_sha256
      THEN public.research_experiments.artifact_s3_uri
    ELSE NULL
  END,
  artifact_sha256 = EXCLUDED.artifact_sha256,
  git_commit = EXCLUDED.git_commit,
  notes = EXCLUDED.notes,
  updated_at = now()
""".strip()

_PSQL_UPSERT_SQL = """
INSERT INTO public.research_experiments (
  experiment_id,
  experiment_date,
  hypothesis,
  universe,
  compute_target,
  dev_cpcv_pbo,
  dev_dsr,
  corr_vs_b0,
  corr_vs_macro_v3,
  verdict,
  holdout_cost_surface,
  artifact_s3_uri,
  artifact_sha256,
  git_commit,
  notes,
  recorded_at,
  updated_at
)
SELECT
  r.experiment_id,
  r.experiment_date,
  r.hypothesis,
  ARRAY(SELECT jsonb_array_elements_text(r.universe)),
  r.compute_target,
  r.dev_cpcv_pbo,
  r.dev_dsr,
  r.corr_vs_b0,
  r.corr_vs_macro_v3,
  r.verdict,
  r.holdout_cost_surface,
  r.artifact_s3_uri,
  r.artifact_sha256,
  r.git_commit,
  r.notes,
  now(),
  now()
FROM jsonb_to_record(:'payload'::jsonb) AS r(
  experiment_id text,
  experiment_date date,
  hypothesis text,
  universe jsonb,
  compute_target text,
  dev_cpcv_pbo double precision,
  dev_dsr double precision,
  corr_vs_b0 double precision,
  corr_vs_macro_v3 double precision,
  verdict text,
  holdout_cost_surface jsonb,
  artifact_s3_uri text,
  artifact_sha256 text,
  git_commit text,
  notes text
)
ON CONFLICT (experiment_id) DO UPDATE SET
  experiment_date = EXCLUDED.experiment_date,
  hypothesis = EXCLUDED.hypothesis,
  universe = EXCLUDED.universe,
  compute_target = EXCLUDED.compute_target,
  dev_cpcv_pbo = EXCLUDED.dev_cpcv_pbo,
  dev_dsr = EXCLUDED.dev_dsr,
  corr_vs_b0 = EXCLUDED.corr_vs_b0,
  corr_vs_macro_v3 = EXCLUDED.corr_vs_macro_v3,
  verdict = EXCLUDED.verdict,
  holdout_cost_surface = EXCLUDED.holdout_cost_surface,
  artifact_s3_uri = CASE
    WHEN EXCLUDED.artifact_s3_uri IS NOT NULL THEN EXCLUDED.artifact_s3_uri
    WHEN EXCLUDED.artifact_sha256 = public.research_experiments.artifact_sha256
      THEN public.research_experiments.artifact_s3_uri
    ELSE NULL
  END,
  artifact_sha256 = EXCLUDED.artifact_sha256,
  git_commit = EXCLUDED.git_commit,
  notes = EXCLUDED.notes,
  updated_at = now();
""".strip()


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


def build_upsert_payload(
    record: ExperimentRecord,
    *,
    artifact_s3_uri: str | None = None,
) -> str:
    """Serialize one experiment row as canonical JSON for parameterized PostgreSQL upserts."""
    from bayn_research.experiments.ledger import canonical_json_dumps

    validated_uri = validate_s3_artifact_uri(artifact_s3_uri)
    return canonical_json_dumps(
        {
            "artifact_s3_uri": validated_uri,
            "artifact_sha256": record.artifact_sha256,
            "compute_target": record.compute_target,
            "corr_vs_b0": record.corr_vs_b0,
            "corr_vs_macro_v3": record.corr_vs_macro_v3,
            "dev_cpcv_pbo": record.dev_cpcv_pbo,
            "dev_dsr": record.dev_dsr,
            "experiment_date": record.date,
            "experiment_id": record.experiment_id,
            "git_commit": record.git_commit,
            "holdout_cost_surface": record.holdout_cost_surface,
            "hypothesis": record.hypothesis,
            "notes": record.notes,
            "universe": list(record.universe),
            "verdict": record.verdict,
        }
    )


def _connect_postgres(database_url: str) -> Any | None:
    for module_name in ("psycopg", "psycopg2"):
        try:
            driver = importlib.import_module(module_name)
        except ImportError:
            continue
        return driver.connect(database_url)
    return None


def upsert_experiment(
    record: ExperimentRecord,
    *,
    database_url: str | None = None,
    artifact_s3_uri: str | None = None,
    connection: Any | None = None,
) -> ExperimentRecord:
    """Persist a validated experiment record into PostgreSQL `public.research_experiments`.

    Uses an injected DB-API connection when supplied, otherwise connects via `psycopg`/`psycopg2`
    or falls back to parameterized `psql` (`:'payload'::jsonb`) without exposing credentials in errors.
    """
    params = build_upsert_params(record, artifact_s3_uri=artifact_s3_uri)
    if connection is not None:
        with connection.cursor() as cursor:
            cursor.execute(UPSERT_RESEARCH_EXPERIMENT_SQL, params)
        if hasattr(connection, "commit"):
            connection.commit()
        return record

    effective_url = database_url if database_url is not None else os.environ.get("BAYN_RESEARCH_DATABASE_URL")
    if not effective_url or not effective_url.strip():
        raise ValueError("database_url or BAYN_RESEARCH_DATABASE_URL is required to upsert into PostgreSQL")

    conn = _connect_postgres(effective_url.strip())
    if conn is not None:
        try:
            with conn.cursor() as cursor:
                cursor.execute(UPSERT_RESEARCH_EXPERIMENT_SQL, params)
            conn.commit()
            return record
        finally:
            conn.close()

    payload_json = build_upsert_payload(record, artifact_s3_uri=artifact_s3_uri)
    # Pass connection URI via libpq PGDATABASE env var instead of argv so credentials stay out of ps.
    psql_env = {**os.environ, "PGDATABASE": effective_url.strip()}
    proc = subprocess.run(
        [
            "psql",
            "-X",
            "-v",
            "ON_ERROR_STOP=1",
            "-v",
            f"payload={payload_json}",
        ],
        input=_PSQL_UPSERT_SQL,
        env=psql_env,
        text=True,
        capture_output=True,
        check=False,
    )
    if proc.returncode != 0:
        raise RuntimeError(f"PostgreSQL upsert failed for {record.experiment_id} (psql exit {proc.returncode})")
    return record
