"""Typed, canonical-JSON, append-only experiment ledger for Bayn quant research.

Every research study appends one canonical JSON object line to
`services/bayn/research/experiments/ledger.jsonl` with strict schema enforcement
so autonomous agents inherit complete institutional memory across runs.
"""

from __future__ import annotations

import datetime as dt
import fcntl
import json
import math
import os
import re
import threading
from collections.abc import Mapping, Sequence
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Literal

from bayn_research.experiments.layout import EXPERIMENTS_DIR, require_private_directory

_IN_PROCESS_LEDGER_LOCK = threading.Lock()

Verdict = Literal["PROMOTED", "NO_PROMOTION"]

VALID_VERDICTS: tuple[Verdict, ...] = ("PROMOTED", "NO_PROMOTION")
REQUIRED_LEDGER_FIELDS: tuple[str, ...] = (
    "experiment_id",
    "date",
    "git_commit",
    "compute_target",
    "hypothesis",
    "universe",
    "dev_cpcv_pbo",
    "dev_dsr",
    "holdout_cost_surface",
    "corr_vs_b0",
    "corr_vs_macro_v3",
    "verdict",
    "artifact_sha256",
)

DEFAULT_LEDGER_PATH = EXPERIMENTS_DIR / "ledger.jsonl"

_HEX_COMMIT_RE = re.compile(r"^[0-9a-f]{7,40}$")
_SHA256_RE = re.compile(r"^[0-9a-f]{64}$")


class LedgerValidationError(ValueError):
    """Raised when an experiment ledger record violates schema or append-only invariants."""


def _require_non_empty_str(value: Any, field: str) -> str:
    if not isinstance(value, str) or not value.strip():
        raise LedgerValidationError(f"{field} must be a non-empty string, got {value!r}")
    return value.strip()


def _validate_iso_date(value: Any) -> str:
    text = _require_non_empty_str(value, "date")
    if len(text) != 10:
        raise LedgerValidationError(f"date must be YYYY-MM-DD, got {value!r}")
    try:
        return dt.date.fromisoformat(text).isoformat()
    except ValueError as exc:
        raise LedgerValidationError(f"Invalid ISO date: {value!r}") from exc


def _validate_optional_bounded_float(value: Any, field: str, lo: float, hi: float) -> float | None:
    if value is None:
        return None
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        raise LedgerValidationError(f"{field} must be a float or None, got {value!r}")
    fval = float(value)
    if not math.isfinite(fval) or not (lo <= fval <= hi):
        raise LedgerValidationError(f"{field} must lie in [{lo}, {hi}], got {fval}")
    return fval


def _validate_universe(value: Any) -> tuple[str, ...]:
    if not isinstance(value, Sequence) or isinstance(value, (str, bytes)) or len(value) == 0:
        raise LedgerValidationError(f"universe must be a non-empty list of strings, got {value!r}")
    normalized: list[str] = []
    for item in value:
        normalized.append(_require_non_empty_str(item, "universe item"))
    return tuple(normalized)


Metric = float | int | str | None


def _validate_metrics(metrics: Any, field: str) -> dict[str, Metric]:
    if not isinstance(metrics, Mapping) or not metrics:
        raise LedgerValidationError(f"{field} must be a non-empty mapping")
    cleaned: dict[str, Metric] = {}
    for name, metric in metrics.items():
        key = _require_non_empty_str(name, f"{field} metric key")
        if isinstance(metric, bool):
            raise LedgerValidationError(f"{field}[{key!r}] cannot be bool")
        if isinstance(metric, (int, float)):
            if not math.isfinite(metric):
                raise LedgerValidationError(f"{field}[{key!r}] must be finite")
        elif metric is not None and not isinstance(metric, str):
            raise LedgerValidationError(f"Unsupported metric type for {field}[{key!r}]: {type(metric).__name__}")
        cleaned[key] = metric
    return cleaned


def development_cost_notes(surface: Mapping[str, Any], gates: Mapping[str, bool], summary: str) -> str:
    """Keep development costs in the experiment notes when the holdout is unopened."""
    if not isinstance(gates, Mapping) or not gates or not all(type(passed) is bool for passed in gates.values()):
        raise LedgerValidationError("expected development gate results")
    failures = [name for name, passed in gates.items() if not passed]
    metrics = {}
    for bp, row in surface.items():
        if not isinstance(bp, str) or not bp.isdecimal():
            raise LedgerValidationError("expected a cost tier in basis points")
        for key, value in _validate_metrics(row, f"cost_surface[{bp!r}]").items():
            metrics[f"{bp}bp.{key}"] = value
    return canonical_json_dumps(
        {
            "evidence_scope": "development",
            "dev_metrics": metrics,
            "failure_modes": failures or ["No sealed evaluation."],
            "summary": summary,
        }
    )


def _validate_cost_surface(value: Any, verdict: Verdict, notes: str | None) -> dict[str, dict[str, Metric]]:
    if not isinstance(value, Mapping):
        raise LedgerValidationError("holdout_cost_surface must be a mapping keyed by cost tier")
    try:
        evidence = json.loads(notes) if notes else None
    except json.JSONDecodeError:
        evidence = None  # Holdout records may have free-text notes.
    if isinstance(evidence, dict) and evidence.get("evidence_scope") == "development":
        if value or verdict != "NO_PROMOTION":
            raise LedgerValidationError("development evidence requires NO_PROMOTION and an empty holdout_cost_surface")
        failures = evidence.get("failure_modes")
        if (
            not isinstance(failures, list)
            or not failures
            or not all(isinstance(x, str) and x.strip() for x in failures)
        ):
            raise LedgerValidationError("development evidence requires non-empty failure_modes")
        metrics = _validate_metrics(evidence.get("dev_metrics"), "dev_metrics")
        if not any(isinstance(metric, (int, float)) for metric in metrics.values()):
            raise LedgerValidationError("development evidence requires a numeric measurement in dev_metrics")
        return {}

    if not value:
        raise LedgerValidationError("holdout_cost_surface must be a non-empty mapping keyed by cost tier")
    cleaned = {}
    for tier, metrics in value.items():
        key = _require_non_empty_str(tier, "holdout_cost_surface tier key")
        cleaned[key] = _validate_metrics(metrics, f"holdout_cost_surface[{key!r}]")
    if verdict == "PROMOTED" and not any(
        isinstance(value, (int, float)) for metrics in cleaned.values() for value in metrics.values()
    ):
        raise LedgerValidationError("promotion requires a numeric holdout measurement")
    return cleaned


@dataclass(frozen=True)
class ExperimentRecord:
    """Validated, immutable record in Bayn's append-only quant experiment ledger."""

    experiment_id: str
    date: str
    git_commit: str
    compute_target: str
    hypothesis: str
    universe: tuple[str, ...]
    dev_cpcv_pbo: float | None
    dev_dsr: float | None
    holdout_cost_surface: dict[str, dict[str, float | int | str | None]]
    corr_vs_b0: float | None
    corr_vs_macro_v3: float | None
    verdict: Verdict
    artifact_sha256: str
    notes: str | None = None

    def __post_init__(self) -> None:
        exp_id = _require_non_empty_str(self.experiment_id, "experiment_id")
        iso_date = _validate_iso_date(self.date)
        commit = _require_non_empty_str(self.git_commit, "git_commit").lower()
        if not _HEX_COMMIT_RE.match(commit):
            raise LedgerValidationError(f"git_commit must be 7-40 lowercase hex chars, got {self.git_commit!r}")
        target = _require_non_empty_str(self.compute_target, "compute_target")
        hyp = _require_non_empty_str(self.hypothesis, "hypothesis")
        univ = _validate_universe(self.universe)
        pbo = _validate_optional_bounded_float(self.dev_cpcv_pbo, "dev_cpcv_pbo", 0.0, 1.0)
        dsr = _validate_optional_bounded_float(self.dev_dsr, "dev_dsr", 0.0, 1.0)
        corr_b0 = _validate_optional_bounded_float(self.corr_vs_b0, "corr_vs_b0", -1.0, 1.0)
        corr_mv3 = _validate_optional_bounded_float(self.corr_vs_macro_v3, "corr_vs_macro_v3", -1.0, 1.0)
        if self.verdict not in VALID_VERDICTS:
            raise LedgerValidationError(f"verdict must be one of {VALID_VERDICTS}, got {self.verdict!r}")
        sha = _require_non_empty_str(self.artifact_sha256, "artifact_sha256").lower()
        if not _SHA256_RE.match(sha):
            raise LedgerValidationError(f"artifact_sha256 must be 64 lowercase hex chars, got {self.artifact_sha256!r}")
        notes = None if self.notes is None else _require_non_empty_str(self.notes, "notes")
        surface = _validate_cost_surface(self.holdout_cost_surface, self.verdict, notes)

        object.__setattr__(self, "experiment_id", exp_id)
        object.__setattr__(self, "date", iso_date)
        object.__setattr__(self, "git_commit", commit)
        object.__setattr__(self, "compute_target", target)
        object.__setattr__(self, "hypothesis", hyp)
        object.__setattr__(self, "universe", univ)
        object.__setattr__(self, "dev_cpcv_pbo", pbo)
        object.__setattr__(self, "dev_dsr", dsr)
        object.__setattr__(self, "holdout_cost_surface", surface)
        object.__setattr__(self, "corr_vs_b0", corr_b0)
        object.__setattr__(self, "corr_vs_macro_v3", corr_mv3)
        object.__setattr__(self, "artifact_sha256", sha)
        object.__setattr__(self, "notes", notes)

    def to_dict(self) -> dict[str, Any]:
        payload: dict[str, Any] = {
            "experiment_id": self.experiment_id,
            "date": self.date,
            "git_commit": self.git_commit,
            "compute_target": self.compute_target,
            "hypothesis": self.hypothesis,
            "universe": list(self.universe),
            "dev_cpcv_pbo": self.dev_cpcv_pbo,
            "dev_dsr": self.dev_dsr,
            "holdout_cost_surface": self.holdout_cost_surface,
            "corr_vs_b0": self.corr_vs_b0,
            "corr_vs_macro_v3": self.corr_vs_macro_v3,
            "verdict": self.verdict,
            "artifact_sha256": self.artifact_sha256,
        }
        if self.notes is not None:
            payload["notes"] = self.notes
        return payload

    def to_canonical_json(self) -> str:
        return canonical_json_dumps(self.to_dict())

    @classmethod
    def from_dict(cls, payload: Mapping[str, Any]) -> ExperimentRecord:
        if not isinstance(payload, Mapping):
            raise LedgerValidationError(f"Ledger entry must be a JSON object, got {type(payload).__name__}")
        missing = [field for field in REQUIRED_LEDGER_FIELDS if field not in payload]
        if missing:
            raise LedgerValidationError(f"Ledger entry missing required fields: {missing}")
        allowed = set(REQUIRED_LEDGER_FIELDS) | {"notes"}
        unknown = sorted(set(payload.keys()) - allowed)
        if unknown:
            raise LedgerValidationError(f"Ledger entry contains unsupported fields: {unknown}")
        return cls(
            experiment_id=payload["experiment_id"],
            date=payload["date"],
            git_commit=payload["git_commit"],
            compute_target=payload["compute_target"],
            hypothesis=payload["hypothesis"],
            universe=payload["universe"],
            dev_cpcv_pbo=payload["dev_cpcv_pbo"],
            dev_dsr=payload["dev_dsr"],
            holdout_cost_surface=payload["holdout_cost_surface"],
            corr_vs_b0=payload["corr_vs_b0"],
            corr_vs_macro_v3=payload["corr_vs_macro_v3"],
            verdict=payload["verdict"],
            artifact_sha256=payload["artifact_sha256"],
            notes=payload.get("notes"),
        )


def canonical_json_dumps(payload: Mapping[str, Any]) -> str:
    """Serialize a mapping to deterministic single-line canonical JSON without NaN/Infinity."""
    return json.dumps(payload, sort_keys=True, separators=(",", ":"), allow_nan=False, ensure_ascii=True)


def _parse_ledger_text(text: str, path: Path) -> list[ExperimentRecord]:
    records: list[ExperimentRecord] = []
    seen_ids: set[str] = set()
    for line_no, raw_line in enumerate(text.splitlines(), start=1):
        if not raw_line.strip():
            raise LedgerValidationError(f"Blank line in ledger {path} at line {line_no}")
        try:
            parsed = json.loads(raw_line)
        except json.JSONDecodeError as exc:
            raise LedgerValidationError(f"Invalid JSON in ledger {path} at line {line_no}") from exc
        record = ExperimentRecord.from_dict(parsed)
        if record.experiment_id in seen_ids:
            raise LedgerValidationError(f"Duplicate experiment_id {record.experiment_id!r} at line {line_no}")
        seen_ids.add(record.experiment_id)
        records.append(record)
    return records


_UNSET: Any = object()


def load_ledger(
    ledger_path: Path | None = _UNSET,
    *,
    database_url: str | None = None,
    db_connection: Any | None = None,
) -> list[ExperimentRecord]:
    """Load and validate experiment records from PostgreSQL or an append-only JSONL ledger.

    When `database_url`, `BAYN_RESEARCH_DATABASE_URL`, or `db_connection` is supplied and no
    explicit `ledger_path` is passed, reads directly from `public.research_experiments`.
    """
    from bayn_research.experiments.store import load_experiments, resolve_database_url

    effective_db_url = resolve_database_url(database_url)
    use_postgres = (db_connection is not None or effective_db_url is not None) and (
        ledger_path is _UNSET or ledger_path is None
    )
    if use_postgres:
        return load_experiments(database_url=effective_db_url, connection=db_connection)

    target_path = DEFAULT_LEDGER_PATH if ledger_path is _UNSET else ledger_path
    if target_path is None:
        raise ValueError("Either ledger_path or a PostgreSQL target (database_url/db_connection) is required")
    path = Path(target_path)
    if not path.exists():
        return []
    return _parse_ledger_text(path.read_text(encoding="utf-8"), path)


def verify_ledger(ledger_path: Path = DEFAULT_LEDGER_PATH) -> list[ExperimentRecord]:
    """Verify schema compliance, unique experiment IDs, and canonical JSON line formatting."""
    path = Path(ledger_path)
    if not path.is_file():
        raise LedgerValidationError(f"Ledger file does not exist: {path}")
    raw_lines = path.read_text(encoding="utf-8").splitlines()
    records = load_ledger(path)
    for line_no, (raw_line, record) in enumerate(zip(raw_lines, records, strict=True), start=1):
        expected = record.to_canonical_json()
        if raw_line != expected:
            raise LedgerValidationError(
                f"Non-canonical JSON formatting at {path}:{line_no} for {record.experiment_id!r}"
            )
    return records


def record_experiment(
    record: ExperimentRecord | Mapping[str, Any],
    *,
    ledger_path: Path | None = _UNSET,
    database_url: str | None = None,
    artifact_s3_uri: str | None = None,
    db_connection: Any | None = None,
) -> ExperimentRecord:
    """Validate and persist an experiment record to PostgreSQL and/or a local JSONL ledger.

    When `database_url`, `BAYN_RESEARCH_DATABASE_URL`, or `db_connection` is configured,
    upserts directly into `public.research_experiments` (avoiding Git merge contention on
    `ledger.jsonl` unless an explicit `ledger_path` is also requested). When no database
    target is configured, appends atomically to `ledger_path` (defaulting to `DEFAULT_LEDGER_PATH`).
    """
    from bayn_research.experiments.store import resolve_database_url, upsert_experiment

    validated = record if isinstance(record, ExperimentRecord) else ExperimentRecord.from_dict(record)
    effective_db_url = resolve_database_url(database_url)
    use_postgres = db_connection is not None or effective_db_url is not None

    if use_postgres:
        upsert_experiment(
            validated,
            database_url=effective_db_url,
            artifact_s3_uri=artifact_s3_uri,
            connection=db_connection,
        )
        if ledger_path is _UNSET or ledger_path is None:
            return validated

    target_path = DEFAULT_LEDGER_PATH if ledger_path is _UNSET else ledger_path
    if target_path is None:
        raise ValueError("Either ledger_path or a PostgreSQL target (database_url/db_connection) is required")

    path = Path(target_path)
    require_private_directory(path.parent)
    path.parent.mkdir(parents=True, exist_ok=True)
    with _IN_PROCESS_LEDGER_LOCK, path.open("a+b") as handle:
        fcntl.flock(handle.fileno(), fcntl.LOCK_EX)
        try:
            handle.seek(0)
            raw_bytes = handle.read()
            existing = _parse_ledger_text(raw_bytes.decode("utf-8"), path)
            if any(item.experiment_id == validated.experiment_id for item in existing):
                raise LedgerValidationError(
                    f"Duplicate experiment_id {validated.experiment_id!r} already exists in {path}"
                )
            needs_leading_newline = bool(raw_bytes) and not raw_bytes.endswith(b"\n")
            payload_bytes = (
                (b"\n" if needs_leading_newline else b"") + validated.to_canonical_json().encode("utf-8") + b"\n"
            )
            handle.seek(0, os.SEEK_END)
            handle.write(payload_bytes)
            handle.flush()
            os.fsync(handle.fileno())
        finally:
            fcntl.flock(handle.fileno(), fcntl.LOCK_UN)
    return validated
