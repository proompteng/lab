"""Check experiment layout and report bindings using only the standard library."""

from __future__ import annotations

import argparse
import hashlib
import json
import re
from pathlib import Path

from bayn_research.research_paths import ARCHIVED_RESEARCH_PATH, EXPERIMENTS_DIR, REPO_ROOT

EXPERIMENTS = EXPERIMENTS_DIR

ALLOWED_ROOT_ENTRIES = frozenset({"README.md", "cohort-registry.json", "ledger.jsonl", "studies"})
STUDY_DIR_RE = re.compile(r"^alpha\d+[a-z]?$")
SINGLE_PHASE_FILES = frozenset(
    {
        "cohort.json",
        "evidence-index.json",
        "ontology-delta.json",
        "preregistration.json",
        "preregistration.md",
        "protocol.md",
        "receipt.json",
        "report.md",
    }
)
MULTI_PHASE_FILE_RE = re.compile(r"^[a-z0-9]+(?:-[a-z0-9]+)*-(?:receipt\.json|report\.md|ontology-delta\.json)$")
# ALPHA-14 predates the ExperimentRecord receipt layout; keep its legacy files pinned to studies/alpha14 only.
ALPHA14_AUXILIARY_NAMES = frozenset({"development-cpu.json", "knowledge-delta.json", "models-cpu.json"})

REPORT_BINDING = re.compile(
    r"\b(?:artifact_sha256|artifact (?:hash|digest))\s+"
    r"(?:binds|hashes|is the sha-?256 of)\s+(?:the\s+)?(?:(?:checked-in|archived|experiment|markdown)\s+)*report\b",
    re.IGNORECASE,
)


def is_receipt_file(path: Path) -> bool:
    name = path.name
    if name == "receipt.json" or name.endswith("-receipt.json"):
        return True
    return path.parent.name == "alpha14" and name in ALPHA14_AUXILIARY_NAMES


def report_path_for_receipt(receipt: Path) -> Path:
    if receipt.name == "receipt.json":
        return receipt.with_name("report.md")
    if receipt.name.endswith("-receipt.json"):
        prefix = receipt.name[: -len("-receipt.json")]
        return receipt.with_name(f"{prefix}-report.md")
    return receipt.with_name("report.md")


def validate_experiments_layout(experiments: Path = EXPERIMENTS) -> list[Path]:
    """Validate canonical per-study directory layout and return all study directories."""
    if not experiments.is_dir():
        raise ValueError(f"Missing experiments directory: {experiments}")

    root_entries = {entry.name for entry in experiments.iterdir()}
    unexpected_root = sorted(root_entries - ALLOWED_ROOT_ENTRIES)
    if unexpected_root:
        raise ValueError(
            f"Unexpected entries in {experiments}: {', '.join(unexpected_root)}. "
            "Place per-study artifacts under experiments/studies/<study-id>/."
        )

    studies_dir = experiments / "studies"
    if not studies_dir.is_dir():
        raise ValueError(f"Missing studies directory: {studies_dir}")

    study_dirs: list[Path] = []
    for entry in sorted(studies_dir.iterdir()):
        if not entry.is_dir():
            raise ValueError(
                f"Unexpected file in {studies_dir}: {entry.name}. "
                "Every artifact must live inside experiments/studies/<study-id>/."
            )
        if not STUDY_DIR_RE.fullmatch(entry.name):
            raise ValueError(f"Invalid study directory name {entry.name!r}; expected lowercase alpha<number>[suffix]")

        children = sorted(entry.iterdir())
        if not children:
            raise ValueError(f"Empty study directory: {entry}")
        for child in children:
            if not child.is_file():
                raise ValueError(f"Nested subdirectories are not allowed inside {entry}: {child.name}")
            name = child.name
            allowed_legacy = entry.name == "alpha14" and name in ALPHA14_AUXILIARY_NAMES
            if name not in SINGLE_PHASE_FILES and not MULTI_PHASE_FILE_RE.fullmatch(name) and not allowed_legacy:
                raise ValueError(
                    f"Unexpected file {name!r} in {entry}. Allowed names: preregistration.json, receipt.json, "
                    "report.md, ontology-delta.json, cohort.json, evidence-index.json, protocol.md, "
                    "or <phase>-{receipt.json,report.md,ontology-delta.json}."
                )
        study_dirs.append(entry)

    if not study_dirs:
        raise ValueError(f"No study directories found in {studies_dir}")
    return study_dirs


def receipt_paths(experiments: Path = EXPERIMENTS) -> list[Path]:
    study_dirs = validate_experiments_layout(experiments)
    paths = sorted(
        child for study in study_dirs for child in study.iterdir() if child.is_file() and is_receipt_file(child)
    )
    if not paths:
        raise ValueError(f"No experiment receipts in {experiments}")
    return paths


def _unique_object(pairs: list[tuple[str, object]]) -> dict[str, object]:
    fields = dict(pairs)
    if len(fields) != len(pairs):
        raise ValueError("receipt contains a duplicate JSON field")
    return fields


def read_receipt(raw: bytes) -> dict[str, object]:
    payload = json.loads(raw, object_pairs_hook=_unique_object)
    if not isinstance(payload, dict):
        raise ValueError("receipt must be a JSON object")
    return payload


def check_report_binding(payload: dict[str, object], report: Path) -> None:
    notes = payload.get("notes")
    if not isinstance(notes, str) or not REPORT_BINDING.search(notes):
        return
    if not report.is_file():
        raise ValueError(f"missing report: {report.name}")
    actual = hashlib.sha256(report.read_bytes()).hexdigest()
    if payload.get("artifact_sha256") != actual:
        raise ValueError(f"{report.name}: stale artifact_sha256 (current SHA-256: {actual})")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--archive-dir", type=Path, help="verify the records in a materialized private archive")
    args = parser.parse_args()
    if args.archive_dir is None:
        checkout = REPO_ROOT / ARCHIVED_RESEARCH_PATH
        if checkout.exists() and any(checkout.iterdir()):
            raise SystemExit("Generated Bayn experiment records belong in the private artifact bucket")
    else:
        for receipt in receipt_paths(args.archive_dir):
            try:
                check_report_binding(read_receipt(receipt.read_bytes()), report_path_for_receipt(receipt))
            except (ValueError, OSError) as error:
                raise SystemExit(f"{receipt}: {error}") from error
