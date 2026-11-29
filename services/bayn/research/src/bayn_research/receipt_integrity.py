"""Check report bindings using only the standard library, including in Markdown-only CI."""

from __future__ import annotations

import hashlib
import json
import re
from pathlib import Path

EXPERIMENTS = Path(__file__).resolve().parents[2] / "experiments"
REPORT_BINDING = re.compile(
    r"\b(?:artifact_sha256|artifact (?:hash|digest))\s+"
    r"(?:binds|hashes|is the sha-?256 of)\s+(?:the\s+)?(?:(?:checked-in|experiment|markdown)\s+)*report\b",
    re.IGNORECASE,
)


def receipt_paths(experiments: Path = EXPERIMENTS) -> list[Path]:
    paths = sorted((experiments / "receipts").glob("*.json"))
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
    for receipt in receipt_paths():
        try:
            check_report_binding(read_receipt(receipt.read_bytes()), EXPERIMENTS / "reports" / f"{receipt.stem}.md")
        except (ValueError, OSError) as error:
            raise SystemExit(f"{receipt}: {error}") from error
