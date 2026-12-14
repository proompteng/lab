"""Single-edit AutoResearch with a fresh chronological check block per proposal."""

from __future__ import annotations

import json
import math
from collections.abc import Callable
from copy import deepcopy
from dataclasses import asdict, dataclass, replace
from typing import Literal

from .calibration import Episode, Fold, Model, metrics, predict, split_sessions
from .questions import Bank, JevFeatureSpec, wire
from .replay import Answer, Context, OrderInstability


@dataclass(frozen=True)
class Edit:
    action: Literal["add", "revise", "drop"]
    name: str
    spec: JevFeatureSpec | None = None

    def apply(self, bank: Bank) -> Bank:
        current = {q.name: q for q in bank}
        if len(current) != len(bank):
            raise ValueError("Duplicate question name")
        if self.action == "drop":
            if self.spec is not None or self.name not in current:
                raise ValueError("Drop one existing feature")
            del current[self.name]
        elif self.action in ("add", "revise"):
            if (
                (self.action == "add") == (self.name in current)
                or self.spec is None
                or self.spec.name != self.name
                or self.spec == current.get(self.name)
            ):
                raise ValueError("Expected one new or changed feature")
            current[self.name] = self.spec
        else:
            raise ValueError("Unknown edit")
        if len(current) > 32:
            raise ValueError("question_count")
        return tuple(current.values())


Proposer = Callable[[Bank, dict], Edit]


def gepa_revision(name: str, propose: Callable[[dict, dict, list[str]], dict]) -> Proposer:
    """Adapt a local/replayed Study.propose envelope to one offline wording edit, never a worker registration."""

    def revision(bank: Bank, feedback: dict) -> Edit:
        (old,) = [q for q in bank if q.name == name]
        result = propose({"current_candidate": wire({"entry": old.question})}, feedback, ["current_candidate"])
        if set(result) != {"current_candidate"}:
            raise ValueError("Unexpected GEPA components")
        document = json.loads(result["current_candidate"])
        if not isinstance(document, dict) or set(document) != {"entry"}:
            raise ValueError("Only an entry instruction is editable")
        return Edit("revise", name, replace(old, question=document["entry"]))

    return revision


def improves(baseline: dict, candidate: dict) -> bool:
    for metric, sign in (("sharpe", 1), ("logLoss", -1), ("brier", -1)):
        before, after = baseline[metric], candidate[metric]
        if (
            before is None
            or after is None
            or not (math.isfinite(before) and math.isfinite(after) and sign * (after - before) > 0)
        ):
            return False
    return True


def discover(
    rows: list[Episode],
    contexts: dict[str, Context],
    *,
    initial: Bank,
    propose: Proposer,
    answer: Answer,
    folds: int,
    model: Model = "logistic",
) -> tuple[Bank, list[dict]]:
    if model == "raw" or any(k.startswith("ar.") for row in rows for k in row.jev):
        raise ValueError("Need a fitted combiner and unaugmented Jev evidence")
    splits = split_sessions(rows, folds=folds)
    if any(len({row.session for row in fold.check}) < 2 for fold in splits):
        raise ValueError("Need at least two sessions per unseen Sharpe check")

    def augment(group: list[Episode], bank: Bank) -> list[Episode]:
        return [replace(r, jev=r.jev | contexts[r.key].features(bank, answer)) for r in group]

    bank = deepcopy(initial)
    journal = []
    for fold in splits:
        train = augment(fold.train, bank)
        p, fit = predict(Fold(train, train), model)
        # No current check requests, outcomes or dates are available to the proposer.
        diagnostics = metrics(train, p)
        diagnostics.pop("daily")
        feedback = {
            "training": diagnostics,
            "fit": fit,
            "previousAccepted": journal[-1]["accepted"] if journal else None,
        }
        edit = deepcopy(propose(deepcopy(bank), deepcopy(feedback)))
        trial = edit.apply(bank)

        def score(fitted: list[Episode], specs: Bank, check: list[Episode] = fold.check) -> dict:
            probabilities, _ = predict(Fold(fitted, augment(check, specs)), model)
            return metrics(check, probabilities)

        baseline = score(train, bank)
        record = {"edit": asdict(edit), "baseline": baseline, "accepted": False}
        try:
            candidate = score(augment(fold.train, trial), trial)
            record["candidate"] = candidate
            if improves(baseline, candidate):
                bank = trial
                record["accepted"] = True
        except OrderInstability as e:
            record["rejectedForOrder"] = str(e)
        journal.append(record)
    return bank, journal
