"""Offline walk-forward scoring from frozen lagged features. No outcome or order interface."""

import argparse
import json
from dataclasses import asdict
from datetime import date
from hashlib import sha256
from math import isfinite
from pathlib import Path

from ..data.dev_cube import CANONICAL_HOLDOUT_START, HoldoutLeakageError
from .lagged import SECOND, WINDOW, Gap, Signal, cross_section
from .lagged_replay import Candidate, Example, forecast, match_rejection, score

_MODELS = ("ridge", "local", "context")
_CONTEXT = ("SPY", "QQQ")
_HOLDOUT_START_NS = (date.fromisoformat(CANONICAL_HOLDOUT_START) - date(1970, 1, 1)).days * 86400 * SECOND


def _candidates(row, universe):
    choices = [Candidate(**c) for c in row["candidates"]]
    if not choices or any(c.cycle != row["cycle"] or c.symbol not in universe for c in choices):
        raise ValueError("expected funded choices on the same eligible decision")
    if (
        len({c.proposal for c in choices}) != len(choices)
        or len({(c.symbol, c.side) for c in choices}) != len(choices)
        or sum(c.selected for c in choices) > 1
    ):
        raise ValueError("ambiguous choice")
    return choices


def _inputs(day, universe):
    examples, missing, known = {}, {}, {}
    choices = {}
    for row in day["decisions"]:
        cut, cid = row["cut"], row["cycle"]
        if not all(type(t) is int for t in (cut, row["as_of"], row["created"])):
            raise ValueError("expected integer decision clocks")
        if not day["open"] <= cut <= row["as_of"] <= row["created"] < day["close"] or cid in choices:
            raise ValueError("invalid decision clock or repeated cycle")
        choices[cid] = _candidates(row, universe)
        signals = {s: Signal(**v) for s, v in row["signals"].items()}
        if not signals.keys() <= universe.union(_CONTEXT) or any(s.cut_ns != cut for s in signals.values()):
            raise ValueError("wrong universe or cut")
        equity = {s: v for s, v in signals.items() if s in universe}
        ranks = cross_section(equity) if len(equity) >= 5 else {}
        context = None
        if all(s in signals for s in _CONTEXT):
            context = tuple(f for s in _CONTEXT for f in (signals[s].return_bp, signals[s].risk_bp))
        for c in choices[cid]:
            k = (cid, c.symbol)
            if c.symbol in row["gaps"]:
                reason = row["gaps"][c.symbol]
                if not isinstance(reason, str) or not reason or reason in ("retain", "veto", "rejected"):
                    raise ValueError("invalid gap reason")
                missing[k] = reason
            elif cut < day["open"] + WINDOW:
                missing[k] = "window"
            elif c.symbol not in equity:
                missing[k] = "signal"
            elif not ranks:
                missing[k] = "breadth"
            else:
                known[k] = equity[c.symbol]
                examples[k] = Example(day["open"], day["close"], cut, c.symbol, tuple(ranks[c.symbol]), context)
    return choices, examples, known, missing


def _score_day(day, universe, sessions, history):
    choices, examples, signals, gaps = _inputs(day, universe)
    fee = day["fee_bp"]
    info = {}
    results = {}
    for cid, basket in choices.items():
        control = next((c for c in basket if c.selected), None)
        pair = match_rejection(control, basket) if control else None
        results[cid] = dict(
            cycle=cid,
            selected=control.proposal if control else None,
            pair=pair.proposal if pair else None,
            scores={c.proposal: {} for c in basket},
            rank={},
        )
    for model in _MODELS:
        targets = {k: v for k, v in examples.items() if model != "context" or v.context is not None}
        predicted = {}
        info[model] = dict(sessions=[], observations=0)
        if targets:
            try:
                fit = forecast(model, sessions, history, list(targets.values()))
            except Gap as exc:
                if str(exc) != "history":
                    raise
            else:
                predicted = dict(zip(targets, fit.predictions, strict=True))
                info[model] = dict(sessions=list(fit.dates), observations=fit.observations)
        for cid, basket in choices.items():
            row = results[cid]
            scores = row["scores"]
            for c in basket:
                key = cid, c.symbol
                if key in gaps:
                    vote = dict(reason=gaps[key])
                elif key not in targets:
                    vote = dict(reason="context")
                elif key not in predicted:
                    vote = dict(reason="history")
                elif fee is None:
                    vote = dict(reason="fee")
                else:
                    decision = score(c, signals[key], predicted[key], fee)
                    vote = dict(prediction_bp=predicted[key], **asdict(decision))
                scores[c.proposal][model] = vote
            chosen = next((c for c in basket if c.selected), None)
            rank = None
            if chosen and "edge_bp" in scores[chosen.proposal][model]:
                others = [scores[c.proposal][model] for c in basket if c.side == chosen.side and not c.selected]
                if others and all("edge_bp" in other for other in others):
                    rank = 1 + sum(v["edge_bp"] > scores[chosen.proposal][model]["edge_bp"] for v in others)
            row["rank"][model] = rank
    return dict(open=day["open"], models=info, decisions=list(results.values()))


def walk_forward(panel: dict) -> list[dict]:
    """Forecast chronologically. A full session separates training from scoring."""
    universe = set(panel["universe"])
    if len(universe) < 5 or len(universe) != len(panel["universe"]) or universe.intersection(_CONTEXT):
        raise ValueError("expected distinct eligible equities excluding context")
    days = panel["sessions"]
    if not days:
        raise ValueError("empty panel")
    # Check the entire panel before scoring even the first development session.
    # A mixed panel is rejected, never truncated into a selectively scored cohort.
    for day in days:
        clocks = (day["open"], day["close"], day["labels_at"])
        if not all(type(t) is int for t in clocks):
            raise ValueError("expected integer session clocks")
        if any(t >= _HOLDOUT_START_NS for t in clocks):
            raise HoldoutLeakageError("lagged replay panel enters the sealed holdout")
    opens = [day["open"] for day in days]
    history, results = [], []
    seen = set()
    for i, day in enumerate(days):
        op, end = day["open"], day["close"]
        if not 0 < op < end or (i and op <= days[i - 1]["close"]):
            raise ValueError("overlapping or unordered sessions")
        if i >= 2 and days[i - 2]["labels_at"] >= op:
            raise ValueError("training labels were not available before fit")
        if day["fee_bp"] is not None and not (isfinite(day["fee_bp"]) and day["fee_bp"] >= 0):
            raise ValueError("invalid trailing cost")
        out = _score_day(day, universe, opens[: i + 1], history)
        for row in out["decisions"]:
            if row["cycle"] in seen:
                raise ValueError("reused decision")
            seen.add(row["cycle"])
        results.append(out)
        # Only consume labels after freezing the session's predictions.
        labels = set()
        for attrs, y in day["training"]:
            x = Example(
                **{
                    **attrs,
                    "features": tuple(attrs["features"]),
                    "context": tuple(attrs["context"]) if attrs["context"] is not None else None,
                }
            )
            x.validate_training_clock()
            key = x.cut_ns, x.symbol
            if key in labels:
                raise ValueError("duplicate training point")
            labels.add(key)
            if (
                x.open_ns != op
                or x.close_ns != end
                or x.symbol not in universe
                or len(x.features) != 14
                or (x.context is not None and len(x.context) != 4)
                or x.cut_ns + WINDOW > day["labels_at"]
                or not all(type(v) in (int, float) and isfinite(v) for v in (y, *x.features, *(x.context or ())))
            ):
                raise ValueError("invalid training binding")
            history.append((x, y))
    return results


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("panel", type=Path)
    parser.add_argument("--sha256", required=True)
    args = parser.parse_args()
    payload = args.panel.read_bytes()
    digest = sha256(payload).hexdigest()
    if digest != args.sha256:
        raise ValueError("input digest mismatch")
    print(
        json.dumps(
            dict(input_sha256=digest, sessions=walk_forward(json.loads(payload))), allow_nan=False, sort_keys=True
        )
    )


if __name__ == "__main__":
    main()
