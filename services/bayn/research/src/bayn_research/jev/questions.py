"""The research wire profile is deliberately stricter than retained Bayn protocols."""

from __future__ import annotations

import json
import re
from dataclasses import dataclass
from pathlib import Path
from typing import Literal

MODEL = "jev-1.14.0"
_RULES = json.loads(Path(__file__).with_name("jaggedness.json").read_text())
_LEVELS = ("Absent", "Faint trace", "Clearly visible", "Strong", "Dominant")
_NAME = re.compile("[a-z][a-z0-9_]{0,63}")


def wire(value: object) -> str:
    # Preserve option order. An order probe must never collide with the original in the cache.
    return json.dumps(value, ensure_ascii=False, separators=(",", ":"), allow_nan=False)


def _text(value: object) -> bool:
    return isinstance(value, str) and bool(value.strip())


def _state_issues(state: object, issues: set[str], values: set[str]) -> None:
    if isinstance(state, dict):
        for key, child in state.items():
            _state_issues(key, issues, set())
            _state_issues(child, issues, values)
    elif isinstance(state, list):
        if len(state) > 12:
            issues.add("state_size")
        for child in state:
            _state_issues(child, issues, values)
    elif isinstance(state, str) and state.strip():
        values.add(state)
        if re.search(_RULES["hash"], state, re.I):
            issues.add("hash")
        if re.search(_RULES["injection"], state, re.I):
            issues.add("injection")
        if re.search(_RULES["numeric"], state, re.I):
            issues.add("numeric_state")
    elif not isinstance(state, bool):
        issues.add("numeric_state")


def lint_request(request: dict) -> list[str]:
    if not isinstance(request, dict):
        return ["request"]
    issues: set[str] = set()
    if request.get("model") != MODEL:
        issues.add("model")
    if request.keys() - {"model", "state", "questions", "assets"}:
        issues.add("request")
    if len(wire(request).encode()) > 128_000:
        issues.add("payload")
    state = request.get("state")
    values = set()
    if not isinstance(state, dict) or not state:
        issues.add("state")
    else:
        if len(wire(state).encode()) > 4096:
            issues.add("state_size")
        _state_issues(state, issues, values)
    assets = request.get("assets")
    valid_image = (
        isinstance(assets, dict)
        and len(assets) == 1
        and all(
            key in values
            and isinstance(asset, dict)
            and asset.get("type") == "image"
            and asset.get("format") == "png"
            and _text(asset.get("data_base64"))
            and re.fullmatch(r"iVBORw0KGgo[A-Za-z0-9+/]*={0,2}", asset["data_base64"])
            and len(asset["data_base64"]) % 4 == 0
            for key, asset in assets.items()
        )
    )
    if "assets" in request and not valid_image:
        issues.add("assets")
    questions = request.get("questions")
    if not isinstance(questions, dict) or not 1 <= len(questions) <= 32:
        issues.add("question_count")
    seen = set()
    for name, question in questions.items() if isinstance(questions, dict) else ():
        if not isinstance(question, dict) or not isinstance(name, str) or not _NAME.fullmatch(name):
            issues.add("question")
            continue
        if question.keys() - {"type", "instructions", "criteria"}:
            issues.add("question")
        instruction = question.get("instructions")
        prompt = " ".join((instruction if isinstance(instruction, str) else wire(instruction)).split())
        if not _text(instruction) or len(prompt) > 240 or prompt.lower() in seen:
            issues.add("literal")
        seen.add(prompt.lower())
        for code, pattern in _RULES["questions"].items():
            if re.search(pattern, prompt, re.I):
                issues.add(code)
        if re.search(_RULES["injection"], wire(question), re.I):
            issues.add("injection")
        kind = question.get("type")
        criteria = question.get("criteria")
        if kind == "box":
            if not valid_image:
                issues.add("box_asset")
            if "criteria" in question:
                issues.add("criteria")
            continue
        labels = (
            list(criteria.values()) if isinstance(criteria, dict) else criteria if isinstance(criteria, list) else []
        )
        if not all(map(_text, labels)) or len(set(v.strip().lower() for v in labels)) != len(labels):
            issues.add("criteria")
        for label in labels:
            if _text(label):
                for code in ("arithmetic", "time", "indirection", "generation", "choice_order"):
                    if re.search(_RULES["questions"][code], label, re.I):
                        issues.add(code)
        if kind == "noul":
            if (
                not isinstance(criteria, dict)
                or set(criteria) != {"true", "false"}
                or not all(map(_text, labels))
                or re.match(r"(no|false)\b", criteria["true"].strip(), re.I)
                or re.match(r"(yes|true)\b", criteria["false"].strip(), re.I)
            ):
                issues.add("polarity")
        elif kind == "score":
            if not isinstance(criteria, list) or len(labels) != 5:
                issues.add("score_levels")
        elif kind == "choice":
            if (
                not isinstance(criteria, dict)
                or not 2 <= len(criteria) <= 8
                or any(
                    not isinstance(k, str)
                    or not re.fullmatch("[a-z][a-z_]{0,63}", k)
                    or k in {"first", "second", "last"}
                    for k in criteria
                )
            ):
                issues.add("choice_order")
        else:
            issues.add("kind")
    return sorted(issues)


@dataclass(frozen=True)
class JevFeatureSpec:
    name: str
    kind: Literal["score", "noul", "choice", "box"]
    question: str
    criteria: tuple[str, ...] | dict[str, str] | None = None

    def __post_init__(self) -> None:
        # Validate proposed edits before any cache lookups or evaluation.
        if self.kind == "box":
            if self.criteria is not None:
                raise ValueError("Box has no criteria")
        elif self.kind == "score" and self.criteria is not None and not isinstance(self.criteria, tuple):
            raise ValueError("Expected five ordered Score levels")
        elif self.criteria is None and self.kind != "score":
            raise ValueError("Missing criteria")
        issues = lint_request({"model": MODEL, "state": {"side": "long"}, "questions": {self.name: self.definition()}})
        if set(issues) - {"box_asset"}:
            raise ValueError(", ".join(issues))

    def definition(self, reverse: bool = False) -> dict:
        q = {"type": self.kind, "instructions": self.question}
        if self.kind == "score":
            q["criteria"] = list(_LEVELS if self.criteria is None else self.criteria)
        elif self.kind == "choice" and reverse and isinstance(self.criteria, dict):
            q["criteria"] = dict(reversed(self.criteria.items()))
        elif isinstance(self.criteria, dict):
            q["criteria"] = self.criteria.copy()
        return q


Bank = tuple[JevFeatureSpec, ...]


def build_request(state: dict, bank: Bank, *, image: str | None = None, reverse: bool = False) -> dict:
    questions = {spec.name: spec.definition(reverse) for spec in bank}
    if len(questions) != len(bank):
        raise ValueError("Duplicate question name")
    request = {"model": MODEL, "questions": questions, "state": state}
    if image is not None:
        request["state"] = {**state, "chart": "completed_candles"}
        request["assets"] = {"completed_candles": {"type": "image", "format": "png", "data_base64": image}}
    issues = lint_request(request)
    if issues:
        raise ValueError(", ".join(issues))
    return request


def _presence(name: str, question: str, yes: str, no: str) -> JevFeatureSpec:
    return JevFeatureSpec(name, "noul", question, {"true": yes, "false": no})


BANK: Bank = (
    JevFeatureSpec(
        "rejection",
        "score",
        "How pronounced is the rejection wick supporting the proposed side?",
        (
            "No rejection",
            "Tiny tail",
            "Distinct wick",
            "Long wick with a retreat",
            "Forceful rejection dominates the candle",
        ),
    ),
    JevFeatureSpec(
        "compression",
        "score",
        "How tightly do the candle bodies cluster near the recent base?",
        ("No base", "Loose grouping", "Noticeable overlap", "Tight band", "Very narrow persistent cluster"),
    ),
    JevFeatureSpec(
        "follow_through",
        "score",
        "How persistent is the latest push in the proposed direction?",
        ("Absent", "Isolated attempt", "Some continuation", "Sustained push", "Uninterrupted directional drive"),
    ),
    JevFeatureSpec(
        "participation",
        "score",
        "How strongly does volume reinforce the latest push?",
        (
            "No reinforcement",
            "Weak activity",
            "Clear participation",
            "Strong volume expansion",
            "Exceptional sustained activity",
        ),
    ),
    JevFeatureSpec(
        "exhaustion",
        "score",
        "How pronounced is stalling at the leading edge of the move?",
        ("No stalling", "Brief hesitation", "Clear pause", "Repeated failed progress", "Decisive loss of momentum"),
    ),
    JevFeatureSpec(
        "book_friction",
        "score",
        "How fragile does the displayed bid look for this setup?",
        ("Deep bid", "Comfortable coverage", "Marginal cushion", "Thin bid", "Severe lack of depth"),
    ),
    _presence(
        "defended_shelf",
        "Is a defended shelf visible on the proposed side?",
        "A visible reaction defends the proposed direction.",
        "The shelf is absent or gives way.",
    ),
    _presence(
        "failed_break",
        "Is a failed range escape visible?",
        "Price visibly retreats into the range.",
        "There is no failed excursion.",
    ),
    _presence(
        "orb_retest",
        "Is the opening range escape finding acceptance?",
        "The retest holds outside the opening range.",
        "The escape fails or has no visible retest.",
    ),
    _presence(
        "vwap_reclaim",
        "Does the VWAP context show a reclaim for the proposed side?",
        "The stock recovers from the adverse side to the favorable side.",
        "The stock stays on the same side or the context is missing.",
    ),
    _presence(
        "leader_lag",
        "Does the stock look like a laggard in a shared impulse?",
        "The leader move is coherent with a lagging follower.",
        "There is divergence or insufficient evidence.",
    ),
    JevFeatureSpec(
        "phase",
        "choice",
        "Which phase best describes the latest structure?",
        {
            "drive": "Directional expansion",
            "balance": "Overlapping consolidation",
            "reversal": "An established move is turning",
            "unclear": "Ambiguous structure",
        },
    ),
    JevFeatureSpec(
        "breadth",
        "choice",
        "Which market regime best fits the supplied dispersion context?",
        {"shared": "Broad direction", "scattered": "Stock-specific moves", "unclear": "Insufficient context"},
    ),
    JevFeatureSpec(
        "pressure",
        "choice",
        "Which side shows sustained pressure near the decision edge?",
        {"buyers": "Demand dominates", "sellers": "Supply dominates", "balanced": "Mixed or absent pressure"},
    ),
)
