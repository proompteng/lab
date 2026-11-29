"""Canonical per-study artifact paths under ``services/bayn/research/experiments/``."""

from __future__ import annotations

import re
import subprocess
from pathlib import Path

RESEARCH_ROOT = Path(__file__).resolve().parents[3]
REPO_ROOT = RESEARCH_ROOT.parents[2]
EXPERIMENTS_DIR = RESEARCH_ROOT / "experiments"
STUDIES_DIR = EXPERIMENTS_DIR / "studies"
COHORT_REGISTRY_PATH = EXPERIMENTS_DIR / "cohort-registry.json"

_STUDY_ID_RE = re.compile(r"^(?:alpha[-_]?)?(\d+[a-z]?)$", re.IGNORECASE)
_STUDY_REL_RE = re.compile(r"^services/bayn/research/experiments/studies/(alpha\d+[a-z]?)/([^/]+)$")


def study_slug(experiment_id: str) -> str:
    """Normalize an experiment identifier such as ``ALPHA-58`` or ``alpha58`` to ``alpha58``."""
    match = _STUDY_ID_RE.fullmatch(experiment_id.strip())
    if not match:
        raise ValueError(f"Invalid Bayn study identifier {experiment_id!r}; expected ALPHA-<number>[suffix]")
    return f"alpha{match.group(1).lower()}"


def study_dir(experiment_id: str, *, experiments_dir: Path = EXPERIMENTS_DIR) -> Path:
    return experiments_dir / "studies" / study_slug(experiment_id)


def preregistration_path(experiment_id: str, *, suffix: str = ".json", experiments_dir: Path = EXPERIMENTS_DIR) -> Path:
    if suffix not in (".json", ".md"):
        raise ValueError(f"Unsupported preregistration suffix {suffix!r}")
    return study_dir(experiment_id, experiments_dir=experiments_dir) / f"preregistration{suffix}"


def protocol_path(experiment_id: str, *, experiments_dir: Path = EXPERIMENTS_DIR) -> Path:
    return study_dir(experiment_id, experiments_dir=experiments_dir) / "protocol.md"


def receipt_path(experiment_id: str, *, phase: str | None = None, experiments_dir: Path = EXPERIMENTS_DIR) -> Path:
    name = f"{phase}-receipt.json" if phase else "receipt.json"
    return study_dir(experiment_id, experiments_dir=experiments_dir) / name


def report_path(experiment_id: str, *, phase: str | None = None, experiments_dir: Path = EXPERIMENTS_DIR) -> Path:
    name = f"{phase}-report.md" if phase else "report.md"
    return study_dir(experiment_id, experiments_dir=experiments_dir) / name


def ontology_delta_path(
    experiment_id: str,
    *,
    phase: str | None = None,
    experiments_dir: Path = EXPERIMENTS_DIR,
) -> Path:
    name = f"{phase}-ontology-delta.json" if phase else "ontology-delta.json"
    return study_dir(experiment_id, experiments_dir=experiments_dir) / name


def cohort_path(experiment_id: str, *, experiments_dir: Path = EXPERIMENTS_DIR) -> Path:
    return study_dir(experiment_id, experiments_dir=experiments_dir) / "cohort.json"


def legacy_study_relpaths(rel_posix: str) -> tuple[str, ...]:
    """Return pre-migration repo-relative path(s) for a migrated study artifact."""
    match = _STUDY_REL_RE.fullmatch(rel_posix)
    if not match:
        return ()
    sid, name = match.group(1), match.group(2)
    base = "services/bayn/research/experiments"
    if name == "cohort.json":
        return (f"{base}/{sid}-retrospective-cohort.json",)
    if name == "preregistration.json":
        return (f"{base}/preregistrations/{sid}.json", f"{base}/{sid}-preregistration.json")
    if name == "preregistration.md":
        return (f"{base}/reports/{sid}-preregistration.md",)
    if name == "protocol.md":
        return (f"{base}/reports/{sid}-protocol.md",)
    return ()


def committed_study_bytes(
    commit: str,
    path: Path,
    *,
    repo_root: Path = REPO_ROOT,
    cwd: Path | None = None,
) -> bytes:
    """Read a study artifact from Git at ``commit``, falling back to its pre-migration path."""
    rel = path.resolve().relative_to(repo_root.resolve()).as_posix()
    run_cwd = cwd or repo_root
    first_error: subprocess.CalledProcessError | None = None
    for candidate in (rel, *legacy_study_relpaths(rel)):
        try:
            return subprocess.check_output(
                ["git", "show", f"{commit}:{candidate}"],
                cwd=run_cwd,
                stderr=subprocess.DEVNULL,
            )
        except subprocess.CalledProcessError as error:
            if first_error is None:
                first_error = error
    assert first_error is not None
    raise first_error
