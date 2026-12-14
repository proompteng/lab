"""Build reviewable Auto Ontology proposals and bounded prompt context from verified experiment evidence.

This bridge cannot write to the catalog. It consumes the checked-in JSON Schema
generated from the TypeScript contract; SQL semantics still require Bayn dry-run.
"""

from __future__ import annotations

import json
from collections.abc import Mapping, Sequence
from dataclasses import fields
from pathlib import Path
from typing import Any

from jsonschema import Draft202012Validator

from bayn_research.experiments.layout import REPO_ROOT
from bayn_research.experiments.ledger import (
    _UNSET,
    ExperimentRecord,
    LedgerValidationError,
    load_ledger,
)

ONTOLOGY_DIR = REPO_ROOT / "docs" / "bayn" / "ontology"
DEFAULT_SCHEMA = ONTOLOGY_DIR / "knowledge-delta.schema.json"
DEFAULT_KNOWLEDGE = ONTOLOGY_DIR / "bayn-knowledge.json"
_KINDS = (("acronyms", "acronym"), ("rules", "rule"), ("analyses", "analysis"))


class KnowledgeValidationError(ValueError):
    """Invalid ledger evidence or proposed ontology knowledge, without echoing raw inputs."""


def _read_json(path: Path) -> Any:
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError) as exc:
        raise KnowledgeValidationError(f"cannot read {path.name}") from exc


def _ledger(
    path: Path | None = _UNSET,
    *,
    database_url: str | None = None,
    db_connection: Any | None = None,
) -> list[ExperimentRecord]:
    try:
        rows = load_ledger(path, database_url=database_url, db_connection=db_connection)
    except (OSError, LedgerValidationError, ValueError, RuntimeError):
        raise KnowledgeValidationError("cannot load the verified experiment ledger") from None
    if not rows:
        raise KnowledgeValidationError("an experiment ledger with verified rows is required")
    return rows


def _validate(value: Any, schema: dict, label: str) -> None:
    error = next(Draft202012Validator(schema).iter_errors(value), None)
    if error is not None:
        location = ".".join(str(part) for part in error.absolute_path)
        raise KnowledgeValidationError(f"{label}{'.' + location if location else ''} failed {error.validator}")


def build_knowledge_delta(
    experiment_id: str,
    verification_note: str,
    *,
    acronyms: Sequence[Mapping[str, Any]] = (),
    rules: Sequence[Mapping[str, Any]] = (),
    analyses: Sequence[Mapping[str, Any]] = (),
    referenced_tables: Sequence[str] = (),
    ledger_path: Path | None = _UNSET,
    database_url: str | None = None,
    db_connection: Any | None = None,
    schema_path: Path = DEFAULT_SCHEMA,
) -> dict:
    """Use the selected ledger row's actual source commit to propose explicitly verified changes."""
    records = [
        row
        for row in _ledger(ledger_path, database_url=database_url, db_connection=db_connection)
        if row.experiment_id == experiment_id
    ]
    if len(records) != 1:
        raise KnowledgeValidationError("expected exactly one matching ledger experiment")
    schema = _read_json(schema_path)
    changes: list[dict] = []
    for entries, (_, kind) in zip((acronyms, rules, analyses), _KINDS, strict=True):
        for entry in entries:
            if "kind" in entry:
                raise KnowledgeValidationError("provide entries without a kind; the bridge sets it")
            changes.append({"kind": kind, **entry})
    delta = {
        "schemaVersion": "bayn.ontology.knowledge-delta.v1",
        "sourceCommit": records[0].git_commit,
        "referencedTables": list(referenced_tables),
        "verificationNote": verification_note,
        "changes": changes,
    }
    _validate(delta, schema, "knowledge delta")
    for entry in changes:
        if entry["kind"] == "analysis" and not set(entry["referencedTables"]).issubset(referenced_tables):
            raise KnowledgeValidationError("every analysis relation must be listed in the delta referencedTables")
    return delta


def build_research_context_digest(
    *,
    ledger_path: Path | None = _UNSET,
    database_url: str | None = None,
    db_connection: Any | None = None,
    knowledge_path: Path = DEFAULT_KNOWLEDGE,
    schema_path: Path = DEFAULT_SCHEMA,
    limit: int = 8,
) -> dict:
    """Return JSON-ready reviewed definitions and recent evidence, without executable SQL."""
    if not 1 <= limit <= 25:
        raise ValueError("limit must be between 1 and 25")
    schema = _read_json(schema_path)["properties"]
    notes_schema = schema["verificationNote"]
    notes_validator = Draft202012Validator(notes_schema)
    changes = schema["changes"]["items"]
    knowledge = _read_json(knowledge_path)
    if not isinstance(knowledge, dict) or knowledge.get("schemaVersion") != "bayn.ontology.knowledge.v1":
        raise KnowledgeValidationError("expected the reviewed Bayn knowledge catalog")
    context: dict = {"schemaVersion": "bayn.research.context-digest.v1", "experiments": []}
    for collection, kind in _KINDS:
        entries = knowledge.get(collection)
        if not isinstance(entries, list):
            raise KnowledgeValidationError(f"expected catalog {collection} array")
        context[collection] = []
        for entry in entries:
            if not isinstance(entry, dict) or "kind" in entry:
                raise KnowledgeValidationError(f"invalid catalog {collection} entry")
            _validate({"kind": kind, **entry}, changes, f"catalog {collection}")
            context[collection].append({key: value for key, value in entry.items() if key != "sql"})

    all_records = _ledger(ledger_path, database_url=database_url, db_connection=db_connection)
    promoted = [record for record in reversed(all_records) if record.verdict == "PROMOTED"]
    others = [record for record in reversed(all_records) if record.verdict != "PROMOTED"]
    for record in (promoted + others)[:limit]:
        row = {
            f.name: getattr(record, f.name)
            for f in fields(record)
            if f.name not in {"holdout_cost_surface", "universe"}
        }
        if not record.holdout_cost_surface:
            # Leave the full measurements in the ledger. Only the primary reason enters bounded prompt context.
            row["evidence_scope"] = "development"
            row["notes"] = json.loads(record.notes)["failure_modes"][0]
        # Full ledger notes can include artifact links or lengthy diagnostics. Never truncate
        # unsafe text into the prompt. Keep the record and explicitly flag the omission.
        if row["notes"] is not None and not notes_validator.is_valid(row["notes"]):
            row["notes"] = None
            row["notes_withheld"] = True
        for key, value in row.items():
            if key != "notes" and isinstance(value, str):
                _validate(value, notes_schema, f"ledger {key}")
        context["experiments"].append(row)
    return context
