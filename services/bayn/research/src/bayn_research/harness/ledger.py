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


def query_prior_falsifications(
    family: str | None = None,
    tags: Sequence[str] = (),
    *,
    path: Path = DEFAULT_LEDGER,
) -> list[ExperimentRecord]:
    """Match family and all requested tags, case-insensitively, across the seed and a private overlay."""
    if isinstance(tags, str):
        raise ValueError("supply tags as a sequence, not a single string")
    required = {tag.casefold() for tag in tags}
    records = load_ledger(path)
    return [
        r
        for r in records.values()
        if r.status in ("NO_PROMOTION", "FALSIFIED")
        and (family is None or family.casefold() == r.family.casefold())
        and required.issubset(t.casefold() for t in r.tags)
    ]


def main() -> None:
    parser = argparse.ArgumentParser(description=query_prior_falsifications.__doc__)
    parser.add_argument("--family")
    parser.add_argument("--tag", action="append", default=[])
    parser.add_argument("--ledger", type=Path, default=DEFAULT_LEDGER)
    args = parser.parse_args()
    for entry in query_prior_falsifications(args.family, args.tag, path=args.ledger):
        print(entry.model_dump_json())


if __name__ == "__main__":
    main()
