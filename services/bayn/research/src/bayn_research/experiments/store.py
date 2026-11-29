"""PostgreSQL + S3 backing helpers for `public.research_experiments`.

Separates concurrent multi-agent experiment metadata (PostgreSQL `bayn-db`,
queried by Auto Ontology via `bayn_audit_ro`) from heavy backtest receipts and
tensors (Rook-Ceph S3 `bayn-research` / `agents-artifacts`, referenced by
`artifact_s3_uri` and `artifact_sha256`).
"""

from __future__ import annotations

import re
from typing import Any

from bayn_research.experiments.ledger import ExperimentRecord, canonical_json_dumps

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
  artifact_s3_uri = COALESCE(EXCLUDED.artifact_s3_uri, public.research_experiments.artifact_s3_uri),
  artifact_sha256 = EXCLUDED.artifact_sha256,
  git_commit = EXCLUDED.git_commit,
  notes = EXCLUDED.notes,
  updated_at = now()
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
