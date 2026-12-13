"""Search verified research outcomes without downloading evidence or importing the scoring stack."""

from __future__ import annotations

import argparse
import fcntl
import os
from collections.abc import Sequence
from pathlib import Path
from tempfile import NamedTemporaryFile
from typing import Annotated, Any, Literal, Self
from uuid import UUID

from pydantic import BaseModel, ConfigDict, Field, StringConstraints, model_validator

from bayn_research.research_paths import require_private_directory

from ._storage import Artifact, canonical

SEED = Path(__file__).with_name("seed.jsonl")
DEFAULT_LEDGER = Path.home() / ".cache/bayn-research/harness/ledger.jsonl"
Status = Literal["FALSIFIED", "NO_PROMOTION", "CANDIDATE", "REPLICATED", "PROMOTED"]
NegativeOutcome = Literal["FALSIFIED", "NO_PROMOTION"]
Source = Literal["harness_seed", "harness_overlay", "public.research_experiments"]
Text = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1)]
Sha256 = Annotated[str, StringConstraints(pattern=r"^[0-9a-f]{64}$")]
Metrics = dict[Text, int | float | Text | None]

_SOURCE_ORDER: dict[Source, int] = {
    "harness_seed": 0,
    "harness_overlay": 1,
    "public.research_experiments": 2,
}
_REGISTRY_CONNECT_OPTIONS = {
    "connect_timeout": 4,
    "options": "-c default_transaction_read_only=on -c statement_timeout=4000",
    "client_encoding": "UTF8",
}


class PriorOutcome(BaseModel):
    """Compact, source-faithful negative outcome without schema conversion or fabricated metadata."""

    model_config = ConfigDict(extra="forbid", strict=True, frozen=True)

    source: Source
    experiment_id: Text
    outcome: NegativeOutcome
    hypothesis: Text
    evidence_digests: tuple[Sha256, ...] = Field(min_length=1)
    other_source_outcomes: dict[Source, Status] = Field(default_factory=dict)

    @model_validator(mode="after")
    def validate_outcome(self) -> Self:
        if len(set(self.evidence_digests)) != len(self.evidence_digests):
            raise ValueError("evidence_digests must be unique")
        if self.source in self.other_source_outcomes:
            raise ValueError("other_source_outcomes cannot include the record's own source")
        if any(other == self.outcome for other in self.other_source_outcomes.values()):
            raise ValueError("other_source_outcomes must record only differing outcomes")
        return self


class ExperimentRecord(BaseModel):
    """Unknown amounts stay null. Each metric key must identify its units or cost tier."""

    model_config = ConfigDict(extra="forbid", strict=True, frozen=True, allow_inf_nan=False)

    experiment_id: Text
    wave: Text
    hypothesis: Text
    family: Text
    economic_rationale: Text | None
    parent_ids: tuple[Text, ...]
    status: Status
    dev_metrics: Metrics
    holdout_metrics: dict[Text, Metrics]
    capacity_at_nav: dict[Annotated[str, StringConstraints(pattern=r"^[1-9][0-9]*$")], Metrics]
    all_in_cost_usd: float | None = Field(ge=0)
    s3_artifacts: dict[str, str] = Field(min_length=1)
    failure_modes: tuple[Text, ...]
    next_bets: tuple[Text, ...]
    tags: tuple[Text, ...]
    source_memory_id: UUID | None = None

    @model_validator(mode="after")
    def validate_evidence(self) -> Self:
        for uri, digest in self.s3_artifacts.items():
            Artifact(uri, digest)
        if self.experiment_id in self.parent_ids or len(set(self.parent_ids)) != len(self.parent_ids):
            raise ValueError("invalid experiment lineage")
        for key in ("dsr", "pbo"):
            value = self.dev_metrics.get(key)
            if value is not None and (not isinstance(value, (float, int)) or not 0 <= value <= 1):
                raise ValueError(f"{key} is a probability")
        return self

    def ontology_record(
        self,
        *,
        date: str,
        git_commit: str,
        compute_target: str,
        universe: Sequence[str],
        artifact_uri: str,
        corr_vs_b0: float | None = None,
        corr_vs_macro_v3: float | None = None,
    ) -> dict[str, Any]:
        """Build (never submit) a record_research_experiment payload under the existing store contract."""
        from bayn_research.experiments.ledger import ExperimentRecord as StoredExperiment

        if self.status not in ("NO_PROMOTION", "PROMOTED") or artifact_uri not in self.s3_artifacts:
            raise ValueError("require a terminal store verdict and an artifact pinned by this experiment")
        notes = self.model_dump(
            mode="json", include={"wave", "family", "tags", "parent_ids", "failure_modes", "next_bets"}
        )
        if not self.holdout_metrics:
            notes.update(evidence_scope="development", dev_metrics=self.dev_metrics)
        record = StoredExperiment.from_dict(
            {
                "experiment_id": self.experiment_id,
                "date": date,
                "git_commit": git_commit,
                "compute_target": compute_target,
                "hypothesis": self.hypothesis,
                "universe": universe,
                "dev_cpcv_pbo": self.dev_metrics.get("pbo"),
                "dev_dsr": self.dev_metrics.get("dsr"),
                "holdout_cost_surface": self.holdout_metrics,
                "corr_vs_b0": corr_vs_b0,
                "corr_vs_macro_v3": corr_vs_macro_v3,
                "verdict": self.status,
                "artifact_sha256": self.s3_artifacts[artifact_uri],
                "notes": canonical(notes).decode().strip(),
            }
        )
        return {**record.to_dict(), "artifact_s3_uri": artifact_uri}


def _index(*sources: bytes) -> dict[str, ExperimentRecord]:
    records: dict[str, ExperimentRecord] = {}
    for raw in sources:
        for line in raw.splitlines():
            entry = ExperimentRecord.model_validate_json(line)
            previous = records.setdefault(entry.experiment_id, entry)
            if previous != entry:
                raise ValueError(f"conflicting experiment ID: {entry.experiment_id}")
    return records


def _overlay(path: Path) -> bytes:
    try:
        return path.read_bytes()
    except FileNotFoundError:
        return b""


def load_ledger(path: Path = DEFAULT_LEDGER) -> dict[str, ExperimentRecord]:
    """Return the unique evidence by experiment ID, including positive and replication records."""
    return _index(SEED.read_bytes(), _overlay(path.expanduser()))


def append_record(record: ExperimentRecord, path: Path = DEFAULT_LEDGER) -> bool:
    """Append once across processes. Retrying an identical record is a no-op; changed facts need a new ID."""
    path = path.expanduser().resolve()
    require_private_directory(path.parent)
    path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    line = canonical(record.model_dump(mode="json"))
    with path.with_suffix(path.suffix + ".lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        current = _overlay(path)
        existing = _index(SEED.read_bytes(), current)
        validated = ExperimentRecord.model_validate_json(line)
        if validated.experiment_id in existing:
            if existing[validated.experiment_id] != validated:
                raise ValueError(f"conflicting experiment ID: {validated.experiment_id}")
            return False
        with NamedTemporaryFile(dir=path.parent, delete=False) as tmp:
            try:
                tmp.write(current)
                if current and not current.endswith(b"\n"):
                    tmp.write(b"\n")
                tmp.write(line)
                tmp.flush()
                os.fsync(tmp.fileno())
                os.replace(tmp.name, path)
            finally:
                Path(tmp.name).unlink(missing_ok=True)
    return True


def _load_local_sources(
    path: Path = DEFAULT_LEDGER,
) -> dict[str, tuple[Literal["harness_seed", "harness_overlay"], ExperimentRecord]]:
    seed_records = _index(SEED.read_bytes())
    overlay_records = _index(_overlay(path.expanduser()))
    combined: dict[str, tuple[Literal["harness_seed", "harness_overlay"], ExperimentRecord]] = {
        exp_id: ("harness_seed", entry) for exp_id, entry in seed_records.items()
    }
    for exp_id, entry in overlay_records.items():
        if exp_id in combined:
            if combined[exp_id][1] != entry:
                raise ValueError(f"conflicting experiment ID: {exp_id}")
            continue
        combined[exp_id] = ("harness_overlay", entry)
    return combined


def _normalize_text(text: str | None) -> str | None:
    if text is None:
        return None
    if not isinstance(text, str):
        raise ValueError("text filter must be a string")
    cleaned = text.strip()
    if not cleaned:
        raise ValueError("text filter must be non-empty")
    return cleaned.casefold()


def _matches_harness_text(record: ExperimentRecord, needle: str) -> bool:
    fields = (
        record.experiment_id,
        record.wave,
        record.family,
        record.status,
        record.hypothesis,
        record.economic_rationale or "",
        *record.failure_modes,
        *record.next_bets,
        *record.tags,
        *record.s3_artifacts.keys(),
        *record.s3_artifacts.values(),
        str(record.source_memory_id) if record.source_memory_id is not None else "",
    )
    return any(needle in value.casefold() for value in fields)


def _matches_registry_text(record: Any, needle: str) -> bool:
    fields = (
        record.experiment_id,
        record.date,
        record.git_commit,
        record.compute_target,
        record.verdict,
        record.hypothesis,
        *record.universe,
        record.artifact_sha256,
        record.notes or "",
    )
    return any(needle in value.casefold() for value in fields)


def _incompatible_registry_filter_message(family: str | None, tags: Sequence[str]) -> str | None:
    incompatible = [flag for flag, active in (("--family", family is not None), ("--tag", bool(tags))) if active]
    if not incompatible:
        return None
    return (
        f"{' and '.join(incompatible)} cannot be used with --include-registry because "
        "public.research_experiments does not define family or tags; use --text instead"
    )


def _resolve_registry_database_url() -> tuple[str, str]:
    """Resolve the read-only registry destination from existing environment configuration."""
    from bayn_research.experiments.store import resolve_database_url

    audit_url = os.environ.get("BAYN_AUDIT_DATABASE_URL")
    if audit_url is not None and audit_url.strip():
        return "BAYN_AUDIT_DATABASE_URL", audit_url.strip()
    research_url = resolve_database_url()
    if research_url is not None:
        return "BAYN_RESEARCH_DATABASE_URL", research_url
    raise ValueError("configure BAYN_AUDIT_DATABASE_URL or BAYN_RESEARCH_DATABASE_URL for --include-registry")


def _load_registry_experiments(*, connection: Any | None = None) -> dict[str, Any]:
    import psycopg

    from bayn_research.experiments.store import load_experiments

    source_label = "registry_connection"
    try:
        if connection is not None:
            rows = load_experiments(connection=connection)
        else:
            source_label, url = _resolve_registry_database_url()
            with psycopg.connect(url, **_REGISTRY_CONNECT_OPTIONS) as conn:
                conn.read_only = True
                rows = load_experiments(connection=conn)
    except psycopg.Error as exc:
        detail = exc.sqlstate or "connection"
        raise RuntimeError(
            f"read-only registry query failed ({detail}); verify {source_label}, read-only access, "
            "and public.research_experiments"
        ) from None

    records: dict[str, Any] = {}
    for row in rows:
        previous = records.setdefault(row.experiment_id, row)
        if previous != row:
            raise ValueError(f"conflicting experiment ID in public.research_experiments: {row.experiment_id}")
    return records


def query_prior_falsifications(
    family: str | None = None,
    tags: Sequence[str] = (),
    *,
    text: str | None = None,
    path: Path = DEFAULT_LEDGER,
) -> list[ExperimentRecord]:
    """Match family, all requested tags, and optional text, case-insensitively, across seed and private overlay."""
    if isinstance(tags, str):
        raise ValueError("supply tags as a sequence, not a single string")
    needle = _normalize_text(text)
    required = {tag.casefold() for tag in tags}
    records = load_ledger(path)
    return sorted(
        (
            r
            for r in records.values()
            if r.status in ("NO_PROMOTION", "FALSIFIED")
            and (family is None or family.casefold() == r.family.casefold())
            and required.issubset(t.casefold() for t in r.tags)
            and (needle is None or _matches_harness_text(r, needle))
        ),
        key=lambda r: r.experiment_id,
    )


def query_prior_outcomes(
    family: str | None = None,
    tags: Sequence[str] = (),
    *,
    text: str | None = None,
    path: Path = DEFAULT_LEDGER,
    include_registry: bool = False,
    registry_connection: Any | None = None,
) -> list[PriorOutcome]:
    """Return compact provenance-tagged negative outcomes across harness seed/overlay and opt-in PG registry."""
    if isinstance(tags, str):
        raise ValueError("supply tags as a sequence, not a single string")
    if registry_connection is not None and not include_registry:
        raise ValueError("registry_connection requires include_registry=True")
    if include_registry:
        mismatch = _incompatible_registry_filter_message(family, tags)
        if mismatch is not None:
            raise ValueError(mismatch)
    needle = _normalize_text(text)
    required = {tag.casefold() for tag in tags}

    local_sources = _load_local_sources(path)
    registry_records = _load_registry_experiments(connection=registry_connection) if include_registry else {}

    outcomes: list[PriorOutcome] = []
    for exp_id, (source, record) in local_sources.items():
        if record.status not in ("NO_PROMOTION", "FALSIFIED"):
            continue
        if family is not None and family.casefold() != record.family.casefold():
            continue
        if not required.issubset(t.casefold() for t in record.tags):
            continue
        if needle is not None and not _matches_harness_text(record, needle):
            continue
        other: dict[Source, Status] = {}
        if exp_id in registry_records and registry_records[exp_id].verdict != record.status:
            other["public.research_experiments"] = registry_records[exp_id].verdict
        outcomes.append(
            PriorOutcome(
                source=source,
                experiment_id=record.experiment_id,
                outcome=record.status,
                hypothesis=record.hypothesis,
                evidence_digests=tuple(sorted(set(record.s3_artifacts.values()))),
                other_source_outcomes=other,
            )
        )

    for exp_id, record in registry_records.items():
        if record.verdict != "NO_PROMOTION":
            continue
        if needle is not None and not _matches_registry_text(record, needle):
            continue
        other = {}
        if exp_id in local_sources:
            local_source, local_record = local_sources[exp_id]
            if local_record.status != record.verdict:
                other[local_source] = local_record.status
        outcomes.append(
            PriorOutcome(
                source="public.research_experiments",
                experiment_id=record.experiment_id,
                outcome=record.verdict,
                hypothesis=record.hypothesis,
                evidence_digests=(record.artifact_sha256,),
                other_source_outcomes=other,
            )
        )

    outcomes.sort(key=lambda item: (item.experiment_id, _SOURCE_ORDER[item.source]))
    return outcomes


def main(argv: Sequence[str] | None = None) -> None:
    parser = argparse.ArgumentParser(description=query_prior_falsifications.__doc__)
    parser.add_argument("--family", help="exact case-insensitive harness family (offline only)")
    parser.add_argument("--tag", action="append", default=[], help="required harness tag; repeatable (offline only)")
    parser.add_argument("--text", help="case-insensitive substring filter across available fields")
    parser.add_argument("--ledger", type=Path, default=DEFAULT_LEDGER, help="private harness overlay JSONL path")
    parser.add_argument(
        "--include-registry",
        action="store_true",
        help=(
            "opt into a read-only query of public.research_experiments via "
            "BAYN_AUDIT_DATABASE_URL or BAYN_RESEARCH_DATABASE_URL and emit compact provenance records"
        ),
    )
    args = parser.parse_args(argv)
    if args.include_registry:
        mismatch = _incompatible_registry_filter_message(args.family, args.tag)
        if mismatch is not None:
            parser.error(mismatch)
    try:
        if args.include_registry:
            for outcome in query_prior_outcomes(text=args.text, path=args.ledger, include_registry=True):
                print(outcome.model_dump_json(exclude_defaults=True))
        else:
            for entry in query_prior_falsifications(args.family, args.tag, text=args.text, path=args.ledger):
                print(entry.model_dump_json())
    except (OSError, ValueError, RuntimeError) as exc:
        parser.exit(1, f"bayn-falsifications: {exc}\n")


if __name__ == "__main__":
    main()
