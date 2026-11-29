"""Bind a playground receipt to the canonical experiment store."""

from __future__ import annotations

import hashlib
import json
import re
from pathlib import Path

import psycopg

from bayn_research.experiments.ledger import ExperimentRecord
from bayn_research.experiments.store import upsert_experiment

EVALUATION_SCHEMA = "bayn.playground.evaluation.v1"
ARTIFACT_URI = re.compile(r"s3://agents-artifacts/bayn-research-results/[A-Za-z0-9._/-]+")
EXPERIMENT_ID = re.compile(r"[A-Za-z0-9][A-Za-z0-9._-]{0,63}")
CONNECT_OPTIONS = {"connect_timeout": 4, "options": "-c statement_timeout=4000", "client_encoding": "UTF8"}


def store_receipt(path: Path, artifact_uri: str, url: str) -> dict:
    if not ARTIFACT_URI.fullmatch(artifact_uri) or any(part in {"", ".", ".."} for part in artifact_uri[5:].split("/")):
        raise ValueError("expected an immutable s3://agents-artifacts/bayn-research-results/... receipt URI")
    raw = path.read_bytes()
    digest = hashlib.sha256(raw).hexdigest()
    if not artifact_uri.endswith(f"/{digest}.json"):
        raise ValueError("the receipt URI must end in /<receipt SHA-256>.json")
    receipt = json.loads(raw)
    if (
        not isinstance(receipt, dict)
        or receipt.get("schema") != EVALUATION_SCHEMA
        or receipt.get("pack_kind") != "archive"
        or receipt.get("verdict") != "NO_PROMOTION"
        or not isinstance(receipt.get("experiment_id"), str)
        or not EXPERIMENT_ID.fullmatch(receipt["experiment_id"])
        or not isinstance(receipt.get("memory_note"), str)
        or not receipt["memory_note"].strip()
        or not isinstance(receipt.get("cost_surface"), dict)
    ):
        raise ValueError("only evaluated, non-synthetic dev research may be stored")
    experiment_id = receipt["experiment_id"]
    if artifact_uri != f"s3://agents-artifacts/bayn-research-results/{experiment_id}/{digest}.json":
        raise ValueError("receipt URI must bind the experiment ID and artifact hash")
    record = ExperimentRecord.from_dict(
        {
            **{
                key: receipt.get(key)
                for key in (
                    "experiment_id",
                    "date",
                    "git_commit",
                    "compute_target",
                    "hypothesis",
                    "universe",
                    "dev_cpcv_pbo",
                    "dev_dsr",
                    "corr_vs_b0",
                    "corr_vs_macro_v3",
                    "verdict",
                )
            },
            "holdout_cost_surface": {
                "sealed_holdout": {"status": "untouched"},
                **{f"{bp}bp_dev": metrics for bp, metrics in receipt["cost_surface"].items()},
            },
            "artifact_sha256": digest,
            "notes": receipt["memory_note"],
        }
    )
    with psycopg.connect(url, **CONNECT_OPTIONS) as conn:
        # The canonical upsert supports edits, but this CLI publishes one immutable receipt per ID.
        # A concurrent insert after this snapshot makes the upsert fail with serialization_failure.
        conn.isolation_level = psycopg.IsolationLevel.REPEATABLE_READ
        existing = conn.execute(
            "SELECT artifact_sha256, artifact_s3_uri, verdict "
            "FROM public.research_experiments WHERE experiment_id = %s",
            (experiment_id,),
        ).fetchone()
        if existing is None:
            upsert_experiment(record, artifact_s3_uri=artifact_uri, connection=conn)
        elif existing != (digest, artifact_uri, record.verdict):
            raise ValueError("experiment_id already names different evidence; do not overwrite it")
    return {
        "experiment_id": experiment_id,
        "artifact_s3_uri": artifact_uri,
        "artifact_sha256": digest,
        "memory_note": f"{receipt['memory_note']} Receipt: {artifact_uri}",
    }
