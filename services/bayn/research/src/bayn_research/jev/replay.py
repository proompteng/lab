"""Read-only cookbook cache replay. No miss path to the provider."""

from __future__ import annotations

import hashlib
import json
from collections.abc import Callable
from dataclasses import dataclass
from pathlib import Path

from .questions import MODEL, Bank, build_request, lint_request, wire

Answer = Callable[[str], dict]


def replay_cache(path: Path) -> Answer:
    from cooksafe import JsonCache

    if not path.is_file():
        raise FileNotFoundError(path)

    @JsonCache(path)
    def answer(wire: str) -> dict:
        # Also fail closed when COOKSAFE_REPLAY is unset. JsonCache only writes on successful return.
        raise LookupError("Missing exact Jev request; no live fallback")

    return answer


def bind_cache(requests: Path, receipts: Path, destination: Path) -> None:
    """Bind one ordered, completed provider response to each exact preapproved request. Never dispatch."""
    from cooksafe.key import cache_key

    cache = {}
    with requests.open("rb") as bodies, receipts.open("rb") as answers:
        for line, reply in zip(bodies, answers, strict=True):
            body = line.removesuffix(b"\n")
            request, receipt = json.loads(body), json.loads(reply)
            if wire(request).encode() != body or lint_request(request):
                raise ValueError("Expected a compact linted Jev request")
            if (
                set(receipt) != {"requestSha256", "response"}
                or receipt["requestSha256"] != hashlib.sha256(body).hexdigest()
            ):
                raise ValueError("Response not bound to the expected request")
            key = cache_key("answer", {"wire": body.decode()})
            if key in cache:
                raise ValueError("Duplicate request")
            decode(request, receipt["response"])
            cache[key] = receipt["response"]
    if not cache:
        raise ValueError("Empty replay")
    data = wire(cache)
    with destination.open("x") as out:
        out.write(data + "\n")


def _unit(value: float) -> float:
    if type(value) not in (float, int) or not 0 <= value <= 1:
        raise ValueError("Expected a unit probability")
    return value


def _distribution(answer: dict, levels: dict) -> dict[str, float]:
    probs = answer["probabilities"]
    if probs.keys() != levels.keys():
        raise ValueError("Probability keys differ from the rubric")
    # Like src/jev/contract.ts, allow rounding by half the last reported decimal place.
    lower = {k: max(0, _unit(p) - 0.005) for k, p in probs.items()}
    upper = {k: min(1, p + 0.005) for k, p in probs.items()}
    if sum(lower.values()) > 1 + 1e-9 or sum(upper.values()) < 1 - 1e-9:
        raise ValueError("Invalid probability mass")
    if answer["type"] == "choice":
        if probs[answer["choice"]] < max(probs.values()) - 1e-12:
            raise ValueError("Choice contradicts its probabilities")
        return probs

    def bound(descending: bool) -> float:
        # Allocate the mass not fixed by the lower bounds to the smallest/largest levels first.
        remaining = 1 - sum(lower.values())
        total = 0.0
        for k in sorted(lower, key=int, reverse=descending):
            extra = min(remaining, upper[k] - lower[k])
            total += int(k) * (lower[k] + extra)
            remaining -= extra
        return total

    score = answer["score"]
    if (
        answer["legend"] != levels
        or type(score) not in (float, int)
        or not bound(False) - 0.005000001 <= score <= bound(True) + 0.005000001
    ):
        raise ValueError("Score contradicts its rubric or probabilities")
    return probs


def decode(request: dict, response: dict) -> dict[str, float | None]:
    questions = request["questions"]
    answers = response["answers"]
    if response["model"] != MODEL or request["model"] != MODEL or answers.keys() != questions.keys():
        raise ValueError("Wrong Jev model or unbound answers")
    for field in ("input_tokens", "output_tokens"):
        tokens = response["usage"][field]
        if type(tokens) is not int or tokens < 0:
            raise ValueError("Invalid Jev usage")
    result = {}
    for name, q in questions.items():
        a = answers[name]
        if a["type"] != q["type"]:
            raise ValueError("Wrong answer kind")
        key = "ar." + name
        if q["type"] == "noul":
            result[key] = _unit(a["noul"])
            continue
        if q["type"] == "box":
            box = a["box"]
            if _unit(box["left"]) > _unit(box["right"]) or _unit(box["top"]) > _unit(box["bottom"]):
                raise ValueError("Inverted box")
            result[key + ".confidence"] = None if a["confidence"] is None else _unit(a["confidence"])
            continue
        _unit(a["confidence"])
        if q["type"] == "choice":
            for label, p in _distribution(a, q["criteria"]).items():
                result[key + "." + label] = p
        elif q["type"] == "score":
            levels = {str(i): label for i, label in enumerate(q["criteria"])}
            _distribution(a, levels)
            result[key] = _unit(a["score"] / (len(levels) - 1))
        else:
            raise ValueError("Unsupported feature kind")
    return result


class OrderInstability(ValueError):
    """Changed choice or more than ten points of probability drift on permutation."""


@dataclass(frozen=True)
class Context:
    state: dict[str, str]
    image: str | None = None

    def requests(self, bank: Bank) -> list[dict]:
        requests = [build_request(self.state, bank, image=self.image)]
        if any(q.kind == "choice" for q in bank):
            requests.append(build_request(self.state, bank, image=self.image, reverse=True))
        return requests

    def features(self, bank: Bank, answer: Answer) -> dict[str, float | None]:
        if not bank:
            return {}
        requests = self.requests(bank)
        responses = [answer(wire(request)) for request in requests]
        values = [decode(q, a) for q, a in zip(requests, responses, strict=True)]
        for q in bank:
            if q.kind != "choice":
                continue
            choices = [r["answers"][q.name]["choice"] for r in responses]
            if choices[0] != choices[1] or any(
                abs(values[0][k] - values[1][k]) > 0.10 + 1e-12 for k in values[0] if k.startswith("ar." + q.name + ".")
            ):
                raise OrderInstability(q.name)
        return values[0]
