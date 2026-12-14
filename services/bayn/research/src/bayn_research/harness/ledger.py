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
Text = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1)]
Metrics = dict[Text, int | float | Text | None]

_SOURCE_ORDER = {"harness_seed": 0, "harness_overlay": 1, "public.research_experiments": 2}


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


def _normalize_text(text: str | None) -> str | None:
    if text is None:
        return None
    cleaned = text.strip()
    if not cleaned:
        raise ValueError("text filter must be non-empty")
    return cleaned.casefold()


def _text_matches(needle: str | None, values: Sequence[str | None]) -> bool:
    return needle is None or any(needle in value.casefold() for value in values if value)


def _harness_text_fields(r: ExperimentRecord) -> tuple[str | None, ...]:
    return (
        r.experiment_id,
        r.wave,
        r.family,
        r.status,
        r.hypothesis,
        r.economic_rationale,
        *r.failure_modes,
        *r.next_bets,
        *r.tags,
        *r.s3_artifacts.values(),
    )


def _matches_local(r: ExperimentRecord, family: str | None, required: set[str], needle: str | None) -> bool:
    return (
        r.status in ("NO_PROMOTION", "FALSIFIED")
        and (family is None or family.casefold() == r.family.casefold())
        and required.issubset(t.casefold() for t in r.tags)
        and _text_matches(needle, _harness_text_fields(r))
    )


def _load_registry_experiments(connection: Any | None = None) -> dict[str, Any]:
    from psycopg import Error as DatabaseError

    from bayn_research.experiments.store import load_experiments

    try:
        loaded = load_experiments(connection=connection)
    except DatabaseError:
        raise RuntimeError(
            "registry query failed; verify BAYN_RESEARCH_DATABASE_URL, read access, and public.research_experiments"
        ) from None

    records: dict[str, Any] = {}
    for row in loaded:
        if records.setdefault(row.experiment_id, row) != row:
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
    needle, required = _normalize_text(text), {tag.casefold() for tag in tags}
    return sorted(
        (r for r in load_ledger(path).values() if _matches_local(r, family, required, needle)),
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
) -> list[dict[str, Any]]:
    """Return compact provenance-tagged negative outcomes across seed, overlay, and opt-in PG registry."""
    if isinstance(tags, str):
        raise ValueError("supply tags as a sequence, not a single string")
    if registry_connection is not None and not include_registry:
        raise ValueError("registry_connection requires include_registry=True")
    if include_registry and (family is not None or tags):
        raise ValueError(
            "--family and --tag are unavailable for public.research_experiments; use --text with --include-registry"
        )
    needle, required = _normalize_text(text), {tag.casefold() for tag in tags}

    seed = _index(SEED.read_bytes())
    local = dict(seed)
    for exp_id, entry in _index(_overlay(path.expanduser())).items():
        if local.setdefault(exp_id, entry) != entry:
            raise ValueError(f"conflicting experiment ID: {exp_id}")
    registry = _load_registry_experiments(registry_connection) if include_registry else {}

    rows: list[dict[str, Any]] = []
    for exp_id, r in local.items():
        if not _matches_local(r, family, required, needle):
            continue
        row: dict[str, Any] = {
            "source": "harness_seed" if exp_id in seed else "harness_overlay",
            "experiment_id": r.experiment_id,
            "outcome": r.status,
            "hypothesis": r.hypothesis,
            "evidence_digests": sorted(set(r.s3_artifacts.values())),
        }
        if exp_id in registry and registry[exp_id].verdict != r.status:
            row["other_source_outcomes"] = {"public.research_experiments": registry[exp_id].verdict}
        rows.append(row)

    for exp_id, r in registry.items():
        if r.verdict != "NO_PROMOTION" or not _text_matches(
            needle,
            (
                r.experiment_id,
                r.date,
                r.git_commit,
                r.compute_target,
                r.verdict,
                r.hypothesis,
                *r.universe,
                r.artifact_sha256,
                r.notes,
            ),
        ):
            continue
        row = {
            "source": "public.research_experiments",
            "experiment_id": r.experiment_id,
            "outcome": r.verdict,
            "hypothesis": r.hypothesis,
            "evidence_digests": [r.artifact_sha256],
        }
        if exp_id in local and local[exp_id].status != r.verdict:
            row["other_source_outcomes"] = {
                "harness_seed" if exp_id in seed else "harness_overlay": local[exp_id].status
            }
        rows.append(row)

    rows.sort(key=lambda item: (item["experiment_id"], _SOURCE_ORDER[item["source"]]))
    return rows


def main(argv: Sequence[str] | None = None) -> None:
    parser = argparse.ArgumentParser(description=query_prior_falsifications.__doc__)
    parser.add_argument("--family", help="exact case-insensitive harness family (offline only)")
    parser.add_argument("--tag", action="append", default=[], help="required harness tag; repeatable (offline only)")
    parser.add_argument("--text", help="case-insensitive substring filter across available fields")
    parser.add_argument("--ledger", type=Path, default=DEFAULT_LEDGER, help="private harness overlay JSONL path")
    parser.add_argument(
        "--include-registry",
        action="store_true",
        help="also query public.research_experiments read-only via load_experiments (BAYN_RESEARCH_DATABASE_URL)",
    )
    args = parser.parse_args(argv)
    if args.include_registry and (args.family is not None or args.tag):
        parser.error(
            "--family and --tag are unavailable for public.research_experiments; use --text with --include-registry"
        )
    try:
        if args.include_registry:
            for outcome in query_prior_outcomes(text=args.text, path=args.ledger, include_registry=True):
                print(canonical(outcome).decode().strip())
        else:
            for entry in query_prior_falsifications(args.family, args.tag, text=args.text, path=args.ledger):
                print(entry.model_dump_json())
    except (OSError, ValueError) as exc:
        parser.exit(1, f"bayn-falsifications: {exc}\n")
    except RuntimeError:
        parser.exit(
            1,
            "bayn-falsifications: registry query failed; verify BAYN_RESEARCH_DATABASE_URL, read access, "
            "and public.research_experiments\n",
        )


if __name__ == "__main__":
    main()
