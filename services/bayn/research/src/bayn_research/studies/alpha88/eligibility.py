"""Bound the number of profitable-retry candidates without modeling any exits."""

import argparse
import json
from hashlib import sha256
from pathlib import Path

import numpy as np

BPS = 10_000
TICK = 100  # A US equity cent in the ALPHA-87 panel's price atoms.
RETRY_SECONDS = 3
EXPECTED_PANEL = "0b366bd2e97da77cb07dcfe2b623d202f81819141fe263abc5ab2781a822a4f4"
EXPECTED_SOURCE = "cd5eb28211799bf87ddafba1665cc95b0b1feb26f782a09564f2fc331efa392d"


def fresh_quote(books: np.ndarray, max_age_ms: int) -> np.ndarray:
    bid, bid_size, ask, ask_size, age = books.T
    return (bid > 0) & (ask > bid) & (bid_size > 0) & (ask_size > 0) & (age >= 0) & (age <= max_age_ms)


def retry_bounds(events, first, second, max_age_ms, cap_bps):
    """Count at most one opening per candidate even before enforcing depth or inventory."""
    long = events[:, 3] == 1
    if not np.isin(events[:, 3], [-1, 1]).all():
        raise ValueError("Invalid long/short side")
    reference = events[:, 4]
    limit = np.where(
        long,
        reference * (BPS + cap_bps) // (BPS * TICK) * TICK,
        -(-reference * (BPS - cap_bps) // (BPS * TICK)) * TICK,
    )
    first_price = np.where(long, -(-first[:, 2] // TICK) * TICK, first[:, 0] // TICK * TICK)
    next_price = np.where(long, -(-second[:, 2] // TICK) * TICK, second[:, 0] // TICK * TICK)
    missed = fresh_quote(first, max_age_ms) & np.where(long, first_price > limit, first_price < limit)
    newer = second[:, 4] < first[:, 4] + RETRY_SECONDS * 1_000
    recovered = (
        missed & fresh_quote(second, max_age_ms) & newer & np.where(long, next_price <= limit, next_price >= limit)
    )
    return missed, recovered


def evaluate(panel: Path, source: Path) -> dict:
    panel_hash = sha256(panel.read_bytes()).hexdigest()
    source_bytes = source.read_bytes()
    if panel_hash != EXPECTED_PANEL or sha256(source_bytes).hexdigest() != EXPECTED_SOURCE:
        raise ValueError("ALPHA-87 panel or protocol differs from the preregistration")
    protocol = json.loads(source_bytes)
    with np.load(panel, allow_pickle=False) as packed:
        days = packed["days"].tolist()
        if days != protocol["firstBlock"] + protocol["secondBlock"] or max(days) > "2023-12-29":
            raise ValueError("Development dates differ from the preregistration")
        if packed["protocol"].item() != EXPECTED_SOURCE:
            raise ValueError("Panel protocol digest differs")
        events, books, controls = packed["events"], packed["books"], packed["control"]

    missed, recoverable = retry_bounds(
        events,
        books[:, 0],
        books[:, RETRY_SECONDS],
        protocol["execution"]["executionQuoteAgeMs"],
        protocol["entry"]["entryLimitToleranceBps"],
    )
    upper = {}
    for phase, selections in zip(protocol["pollingPhasesSeconds"], controls, strict=True):
        upper[str(phase)] = {}
        for day_index, (day, picks) in enumerate(zip(days, selections, strict=True)):
            observed = picks[picks >= 0]
            if not (events[observed, 0] == day_index).all():
                raise ValueError(f"Candidate from a different day: {day}")
            upper[str(phase)][day] = {
                "candidates": len(observed),
                "knownLimitPriceMisses": int(missed[observed].sum()),
                "retryOpenUpperBound": int(recoverable[observed].sum()),
            }
    return {
        "experiment": "ALPHA-88",
        "scope": "Eligibility arithmetic only. No execution P&L computed.",
        "firstBlock": protocol["firstBlock"],
        "secondBlock": protocol["secondBlock"],
        "upperBoundByPhaseAndDay": upper,
    }


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("panel", type=Path)
    parser.add_argument("source", type=Path)
    args = parser.parse_args()
    print(json.dumps(evaluate(args.panel, args.source), indent=2, allow_nan=False))
