"""Relay dated research evidence to Bayn's recursive discovery CLI without changing its gates."""

from __future__ import annotations

import json
import math
import re
import subprocess
from datetime import date
from pathlib import Path
from tempfile import TemporaryDirectory

from bayn_research.data.dev_cube import assert_not_holdout
from bayn_research.playground.dev_pack import ROOT

REPOSITORY = ROOT.parents[2]
RUNNER = ROOT.parent / "tools" / "run-recursive-discovery.ts"
COHORT_REGISTRY = ROOT / "experiments" / "cohort-registry.json"
REQUIRED_FIELDS = {
    "manifest",
    "developmentDates",
    "candidateReturns",
    "familyReturnMatrix",
    "incumbentSleeveReturns",
    "incumbentPortfolioReturns",
    "totalTrialsEvaluated",
}
PROSPECTIVE_FIELDS = {"prospectiveDates", "prospectiveReturnDiffsMicros"}
TURNOVER_FIELDS = {"candidateDailyTurnover", "familyDailyTurnoverMatrix"}


def _session_dates(values: object, label: str) -> list[str]:
    if not isinstance(values, list) or not values:
        raise ValueError(f"{label} must be a nonempty vector of YYYY-MM-DD session dates")
    previous = ""
    for value in values:
        if not isinstance(value, str) or date.fromisoformat(value).isoformat() != value or value <= previous:
            raise ValueError(f"{label} must contain unique, increasing YYYY-MM-DD session dates")
        previous = value
    return values


def _aligned_rows(rows: list, dates: list[str], label: str) -> None:
    if any(not isinstance(row, list) or len(row) != len(dates) for row in rows):
        raise ValueError(f"{label} must have one return per development session")


def _discovery_input(payload: object, records: list[dict]) -> dict:
    if not isinstance(payload, dict) or REQUIRED_FIELDS - payload.keys():
        raise ValueError("expected a formal-eval object with a manifest, developmentDates, and all daily return arrays")
    if payload.keys() - REQUIRED_FIELDS - PROSPECTIVE_FIELDS - TURNOVER_FIELDS:
        raise ValueError("formal-eval does not accept extra fields, external e-values, or threshold overrides")
    manifest = payload["manifest"]
    if not isinstance(manifest, dict) or not isinstance(manifest.get("cohortId"), str):
        raise ValueError("manifest must name a committed cohortId")
    matches = [row["cohort"] for row in records if row["cohortId"] == manifest["cohortId"]]
    if len(matches) != 1:
        raise ValueError("manifest cohortId must identify exactly one committed cohort")

    dates = _session_dates(payload["developmentDates"], "developmentDates")
    assert_not_holdout(dates[-1], label="formal development session")
    candidate, family = payload["candidateReturns"], payload["familyReturnMatrix"]
    incumbents, portfolio = payload["incumbentSleeveReturns"], payload["incumbentPortfolioReturns"]
    if not isinstance(family, list) or not isinstance(incumbents, list) or len(incumbents) != 2:
        raise ValueError("provide a family matrix and exactly two incumbent sleeve rows, B0 then Macro V3")
    _aligned_rows([candidate, portfolio], dates, "candidate and incumbent portfolio returns")
    _aligned_rows(family, dates, "family returns")
    _aligned_rows(incumbents, dates, "incumbent sleeve returns")
    trials = payload["totalTrialsEvaluated"]
    if candidate not in family or type(trials) is not int or trials < len(family):
        raise ValueError(
            "the family must include the selected candidate; trial count cannot be smaller than the family"
        )

    turnover_fields = payload.keys() & TURNOVER_FIELDS
    if turnover_fields:
        if turnover_fields != TURNOVER_FIELDS:
            raise ValueError("candidateDailyTurnover and familyDailyTurnoverMatrix must be provided together")
        cand_turnover = payload["candidateDailyTurnover"]
        family_turnover = payload["familyDailyTurnoverMatrix"]
        if not isinstance(family_turnover, list) or len(family_turnover) != len(family):
            raise ValueError("familyDailyTurnoverMatrix must have one row per family arm")
        _aligned_rows([cand_turnover], dates, "candidate daily turnover")
        _aligned_rows(family_turnover, dates, "family daily turnover")
        for row in [cand_turnover, *family_turnover]:
            if any(
                isinstance(v, bool) or not isinstance(v, (int, float)) or not math.isfinite(v) or v < 0 for v in row
            ):
                raise ValueError("daily turnover must contain finite non-negative traded NAV fractions")
        if not any(
            arm == candidate and arm_turnover == cand_turnover
            for arm, arm_turnover in zip(family, family_turnover, strict=True)
        ):
            raise ValueError("family must include a row matching both candidateReturns and candidateDailyTurnover")

    prospective_fields = payload.keys() & PROSPECTIVE_FIELDS
    if prospective_fields:
        if prospective_fields != PROSPECTIVE_FIELDS:
            raise ValueError("prospectiveDates and prospectiveReturnDiffsMicros must be provided together")
        prospective = _session_dates(payload["prospectiveDates"], "prospectiveDates")
        born_at = manifest.get("bornAt")
        if not isinstance(born_at, str) or prospective[0] <= max(dates[-1], born_at[:10]):
            raise ValueError("prospective sessions must be strictly after development and the UTC birth date")
        differences = payload["prospectiveReturnDiffsMicros"]
        if (
            not isinstance(differences, list)
            or len(differences) != len(prospective)
            or not all(isinstance(v, str) and re.fullmatch(r"-?(?:0|[1-9][0-9]*)", v) for v in differences)
        ):
            raise ValueError("prospective returns need one signed integer micro-unit string per prospective date")

    # TypeScript verifies the manifest, registry digest, birth time, and all returns, and owns the decision.
    return {
        **{key: value for key, value in payload.items() if key != "developmentDates"},
        "registeredCohort": matches[0],
    }


def formal_evaluate(path: Path) -> bytes:
    """Return the exact RecursiveCandidateEvaluation JSON emitted by the TypeScript CLI."""
    git_path = COHORT_REGISTRY.relative_to(REPOSITORY).as_posix()
    snapshot = subprocess.run(["git", "show", f"HEAD:{git_path}"], cwd=REPOSITORY, capture_output=True, check=False)
    if snapshot.returncode:
        raise ValueError(f"no committed cohort registry at HEAD:{git_path}")
    registry = json.loads(snapshot.stdout)
    payload = _discovery_input(json.loads(path.read_bytes()), registry["records"])
    with TemporaryDirectory(prefix="bayn-formal-eval-") as directory:
        request = Path(directory) / "input.json"
        committed = Path(directory) / "cohort-registry.json"
        request.write_text(json.dumps(payload, allow_nan=False), encoding="utf-8")
        committed.write_bytes(snapshot.stdout)
        result = subprocess.run(
            ["bun", "--no-install", str(RUNNER), str(request), "--registry", str(committed)],
            cwd=REPOSITORY,
            capture_output=True,
            check=False,
        )
    if result.returncode:
        reason = (result.stderr or result.stdout).decode("utf-8", errors="replace").strip()
        raise RuntimeError(f"recursive discovery failed (exit {result.returncode})" + (f": {reason}" if reason else ""))
    return result.stdout
