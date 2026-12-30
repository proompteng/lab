"""Wave 12-2: keep structural opportunity coverage separate from observed fill economics."""

from __future__ import annotations

import hashlib
from collections import Counter
from dataclasses import replace
from decimal import Decimal
from pathlib import Path

from .calibration import Episode, evaluate
from .questions import BANK, MODEL, Bank, wire
from .replay import Answer, Context
from .retained import DEV, contribution_counts, development


def obstruction_bounds(readback: dict, rows: list[dict]) -> dict:
    # The aggregate includes requests outside the committed shadow decisions. Bound, don't extrapolate.
    observed = [r for r in rows if r["session"] in DEV[:2]]
    missing = missed_pass = missed_veto = 0
    gaps = []
    for cell in readback["strata"]:
        group = [r for r in observed if (r["session"], r["setup"]) == (cell["session"], cell["setup"])]
        n = cell["proposals"] - len(group)
        passed = cell["allThreePass"] - sum(r["original"] for r in group)
        veto = cell["onlyObstructionFails"] - sum(r["soleVeto"] for r in group)
        if min(passed, veto, n - passed - veto) < 0:
            raise ValueError("Projection conflicts with contribution readback")
        if n:
            gaps.append(
                {"session": cell["session"], "setup": cell["setup"], "missing": n, "pass": passed, "soleVeto": veto}
            )
        missing += n
        missed_pass += passed
        missed_veto += veto
    if missing + len(observed) != readback["proposals"]:
        raise ValueError("Unexpected proposal strata")
    released = sum(r["soleVeto"] and r["replacement"] for r in observed)
    replacement = sum(r["replacement"] for r in observed)
    known = [r for r in observed if r["reference"]["status"] != "UNKNOWN"]
    return {
        "readback": readback,
        "observed": len(observed),
        "missing": missing,
        "gaps": gaps,
        "observedPass": readback["allThreePass"] - missed_pass,
        "observedSoleVeto": readback["onlyObstructionFails"] - missed_veto,
        "observedReplacement": replacement,
        "observedReleased": released,
        "soleVetoReference": dict(Counter(r["reference"]["status"] for r in observed if r["soleVeto"])),
        "originalPassReference": dict(Counter(r["reference"]["status"] for r in observed if r["original"])),
        "known": len(known),
        "chartBrier": sum((r["obstruction"] - (r["reference"]["status"] == "PRESENT")) ** 2 for r in known) / len(known)
        if known
        else None,
        "releaseBounds": [released, released + missed_veto],
        "passBounds": [replacement, replacement + missed_pass + missed_veto],
    }


def _price(tokens: int) -> str:
    return format(Decimal(tokens) * Decimal("0.042") / 1_000_000, "f")


def stage(
    output: Path, rows: list[Episode], contexts: dict[str, Context], meters: dict[str, int], *, bank: Bank = BANK
) -> dict:
    from cooksafe.key import cache_key

    # Estimate only. Native metering includes the original image AND original chart prompt.
    # Count new text again rather than pretend to know the provider's unpublished image tokenizer.
    plan = []
    digest = hashlib.sha256()
    with output.open("xb") as stream:
        for row in rows:
            for index, request in enumerate(contexts[row.key].requests(bank)):
                if "assets" not in request or meters[row.key] <= 0:
                    raise ValueError("Need a metered chart")
                body = wire(request)
                line = body.encode() + b"\n"
                stream.write(line)
                digest.update(line)
                text = wire({k: v for k, v in request.items() if k != "assets"}).encode()
                estimate = meters[row.key] + (len(text) + 3) // 4
                if estimate > 32_000:
                    raise ValueError("Over the conservative single-question context estimate")
                plan.append(
                    {
                        "proposalId": row.key,
                        "order": "primary" if index == 0 else "reversed",
                        "sha256": hashlib.sha256(body.encode()).hexdigest(),
                        "cacheKey": cache_key("answer", {"wire": body}),
                        "originalChartTokens": meters[row.key],
                        "nonAssetBytes": len(text),
                        "estimatedInputTokens": estimate,
                    }
                )
    estimate = sum(p["estimatedInputTokens"] for p in plan)
    return {
        "schemaVersion": "bayn.jev-autoresearch-replay-plan.v1",
        "model": MODEL,
        "header": {"TypeSafe-Danger-Zone-Images": "true"},
        "sha256": digest.hexdigest(),
        "requests": len(plan),
        "retries": 0,
        "questionsPerRequest": len(bank),
        "estimatedInputTokens": estimate,
        "inputUsdPerMillion": "0.042",
        "estimatedInputUsd": _price(estimate),
        "outputUsd": "0",
        "perCallCeiledMicros": sum((p["estimatedInputTokens"] * 42000 + 999999) // 1000000 for p in plan),
        "budgetAt65536TokensPerRequestUsd": _price(len(plan) * 65536),
        "bindings": plan,
    }


def study(
    bundle: Path,
    contributions: Path,
    audit: dict,
    projection: dict,
    prints: list[dict],
    output: Path,
    answer: Answer | None = None,
) -> dict:
    rows, contexts, counts = development(bundle, audit, projection, prints)
    proposals = audit["rows"] + projection["rows"]
    labels = {r["proposalId"]: r["reference"]["status"] for r in proposals}
    bank = stage(output / "requests.ndjson", rows, contexts, {r["proposalId"]: r["chartTokens"] for r in proposals})
    (output / "plan.json").write_text(wire(bank) + "\n")
    report = {
        "schemaVersion": "bayn.jev-autoresearch-development.v1",
        "decision": "NO_PROMOTION",
        "providerCalls": 0,
        "spendUsd": "0",
        "protocol": "v44",
        "model": "jev-1.14.0",
        "native": {k: v for k, v in audit.items() if k != "rows"},
        "projected": {k: v for k, v in projection.items() if k != "rows"},
        "obstruction": obstruction_bounds(contribution_counts(contributions), proposals),
        "coverage": {
            **counts,
            "eligible": len(rows),
            "firstPrints": sum(len(s["bars"]) for page in prints for s in page["rows"]),
            "shortsBelowG1": sum(contexts[r.key].state["side"] == "short" and r.quant["g1"] < 0.9 for r in rows),
            "roomForBE30": sum(r.quant["be30_room"] == 1 for r in rows),
            "eligibleByObstruction": {
                key: sum(labels[r.key] == key for r in rows) for key in ("PRESENT", "ABSENT", "UNKNOWN")
            },
            "perFeature": {key: sum(row.quant[key] is not None for row in rows) for key in sorted(rows[0].quant)},
        },
        "staged": {k: v for k, v in bank.items() if k != "bindings"},
        # Keep the analysis matrix and outcomes out of the operator's question packet.
        "episodes": [
            {
                "proposalId": row.key,
                "symbol": row.symbol,
                "decision": row.decision.isoformat(),
                "filled": row.filled.isoformat(),
                "closed": row.closed.isoformat(),
                "sessionClose": row.session_close.isoformat(),
                "jev": row.jev,
                "quant": row.quant,
                "gainMicros": row.gain,
                "lossMicros": row.loss,
                "netReturn": row.net_return,
            }
            for row in rows
        ],
        "walkForward": evaluate(rows, folds=3),
        "loso": evaluate(rows, folds=3, loso=True),
        "bankReplay": None,
    }
    if answer is not None:
        augmented = [replace(r, jev=r.jev | contexts[r.key].features(BANK, answer)) for r in rows]
        report["bankReplay"] = evaluate(augmented, folds=3)
    return report
