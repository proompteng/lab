"""Offline walk-forward scoring from frozen lagged features. No outcome or order interface."""

import argparse
import json
from dataclasses import asdict
from datetime import UTC, date, datetime
from hashlib import sha256
from math import isfinite
from pathlib import Path
from zoneinfo import ZoneInfo

from ..data.dev_cube import CANONICAL_HOLDOUT_START, HoldoutLeakageError
from ..harness._storage import SHA256
from ..harness.catalog import CATALOG
from .lagged import SECOND, WINDOW, Gap, Signal, cross_section
from .lagged_replay import Candidate, Example, forecast, match_rejection, score

_MODELS = ("ridge", "local", "context")
_CONTEXT = ("SPY", "QQQ")
_NY = ZoneInfo("America/New_York")
_HOLDOUT_A_START_NS = (date(2017, 1, 1) - date(1970, 1, 1)).days * 86400 * SECOND
# 2019-01-01T00:00:00 EST (2019-01-01T05:00:00Z): keeps 2018-12-31 NY evening clocks inside HOLDOUT_A.
_HOLDOUT_A_END_EXCLUSIVE_NS = int(datetime(2019, 1, 1, 0, 0, tzinfo=_NY).astimezone(UTC).timestamp()) * SECOND
_HOLDOUT_B_START_NS = (date.fromisoformat(CANONICAL_HOLDOUT_START) - date(1970, 1, 1)).days * 86400 * SECOND
_SEALED_CATALOG_SHA256: dict[str, str] = {entry.sha256: name for name, entry in CATALOG.items() if entry.sealed}


def _check_clock_holdout(t: int) -> None:
    if _HOLDOUT_A_START_NS <= t < _HOLDOUT_A_END_EXCLUSIVE_NS:
        raise HoldoutLeakageError("lagged replay panel enters the sealed holdout (HOLDOUT_A 2017-2018)")
    if t >= _HOLDOUT_B_START_NS:
        raise HoldoutLeakageError("lagged replay panel enters the sealed holdout (HOLDOUT_B 2024-01-02 onward)")


def _require_int_clock(value: object, *, label: str) -> int:
    if type(value) is not int:
        raise ValueError(f"expected integer {label} clock")
    return value


def _preflight_panel_clocks(days: list) -> None:
    """Validate every session and nested clock before scoring any development session."""
    min_clock: int | None = None
    max_clock: int | None = None

    def observe(raw: object, label: str) -> int:
        nonlocal min_clock, max_clock
        t = _require_int_clock(raw, label=label)
        _check_clock_holdout(t)
        if min_clock is None or t < min_clock:
            min_clock = t
        if max_clock is None or t > max_clock:
            max_clock = t
        return t

    prev_close: int | None = None
    prior_labels: list[int] = []
    for i, day in enumerate(days):
        if not isinstance(day, dict):
            raise ValueError("expected session mapping")
        op = observe(day["open"], "session")
        end = observe(day["close"], "session")
        labels_at = observe(day["labels_at"], "session")
        if not 0 < op < end or (prev_close is not None and op <= prev_close):
            raise ValueError("overlapping or unordered sessions")
        if i >= 2 and prior_labels[i - 2] >= op:
            raise ValueError("training labels were not available before fit")
        prev_close = end
        prior_labels.append(labels_at)

        decisions = day.get("decisions")
        if not isinstance(decisions, list):
            raise ValueError("expected decisions list")
        for row in decisions:
            if not isinstance(row, dict):
                raise ValueError("expected decision mapping")
            observe(row["cut"], "decision")
            observe(row["as_of"], "decision")
            observe(row["created"], "decision")
            signals = row.get("signals")
            if not isinstance(signals, dict):
                raise ValueError("expected signals mapping")
            for sig in signals.values():
                if not isinstance(sig, dict):
                    raise ValueError("expected signal mapping")
                observe(sig["cut_ns"], "signal")

        training = day.get("training")
        if not isinstance(training, list):
            raise ValueError("expected training list")
        for item in training:
            if not isinstance(item, (list, tuple)) or len(item) != 2 or not isinstance(item[0], dict):
                raise ValueError("expected training (attrs, label) pair")
            attrs = item[0]
            observe(attrs["open_ns"], "training")
            observe(attrs["close_ns"], "training")
            observe(attrs["cut_ns"], "training")

    if (
        min_clock is not None
        and max_clock is not None
        and min_clock < _HOLDOUT_A_END_EXCLUSIVE_NS
        and max_clock >= _HOLDOUT_A_START_NS
    ):
        raise HoldoutLeakageError("lagged replay panel spans the sealed holdout (HOLDOUT_A 2017-2018)")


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
    if not isinstance(panel, dict):
        raise ValueError("expected panel mapping")
    universe = set(panel["universe"])
    if len(universe) < 5 or len(universe) != len(panel["universe"]) or universe.intersection(_CONTEXT):
        raise ValueError("expected distinct eligible equities excluding context")
    days = panel["sessions"]
    if not isinstance(days, list) or not days:
        raise ValueError("empty panel")
    # Check the entire panel (session and nested clocks, both holdout windows, and span)
    # before scoring even the first development session.
    # A mixed panel is rejected, never truncated into a selectively scored cohort.
    _preflight_panel_clocks(days)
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
    if SHA256.fullmatch(args.sha256) is None:
        raise ValueError("expected lowercase 64-hex --sha256 digest")
    if args.sha256 in _SEALED_CATALOG_SHA256:
        name = _SEALED_CATALOG_SHA256[args.sha256]
        raise HoldoutLeakageError(f"refusing sealed catalog dataset {name!r} ({args.sha256})")
    payload = args.panel.read_bytes()
    digest = sha256(payload).hexdigest()
    if digest in _SEALED_CATALOG_SHA256:
        name = _SEALED_CATALOG_SHA256[digest]
        raise HoldoutLeakageError(f"refusing sealed catalog dataset {name!r} ({digest})")
    if digest != args.sha256:
        raise ValueError("input digest mismatch")
    print(
        json.dumps(
            dict(input_sha256=digest, sessions=walk_forward(json.loads(payload))), allow_nan=False, sort_keys=True
        )
    )


if __name__ == "__main__":
    main()
