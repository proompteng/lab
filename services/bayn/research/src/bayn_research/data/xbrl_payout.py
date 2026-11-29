"""Point-in-time USD accounting inputs for ALPHA-28. Filed dates, not fiscal dates, release facts."""

from __future__ import annotations

import argparse
import gzip
import json
import math
import re
from collections import defaultdict
from collections.abc import Mapping, Sequence
from concurrent.futures import ThreadPoolExecutor
from dataclasses import asdict, dataclass
from datetime import date
from hashlib import sha256
from itertools import pairwise
from pathlib import Path

import numpy as np

from bayn_research.data.dev_cube import CANONICAL_DEV_CUTOFF
from bayn_research.models.sec_nlp_lazy_prices import FACT_FORMS, FACT_TAGS, SEC_HISTORY_START, SecClient, resolve_ciks

SECTOR_MANIFEST_SHA256 = "ffaa9d30d69d38307f69ec77f07c12cdd82c7407131a110bc3b88421b0f1676e"
TAGS = {
    **FACT_TAGS,
    "liabilities": ("Liabilities",),
    "operating": ("OperatingIncomeLoss",),
    "repurchases": ("PaymentsForRepurchaseOfCommonStock", "PaymentsForRepurchaseOfEquity"),
    "dividends": ("PaymentsOfDividendsCommonStock", "PaymentsOfDividends"),
    "issuance": ("ProceedsFromIssuanceOfCommonStock", "ProceedsFromIssuanceOfEquity"),
}
INSTANT = {"assets", "liabilities"}
PAYOUT = ("repurchases", "dividends", "issuance")
FEATURES = ("roa", "gross_margin", "low_accruals", "low_leverage", "cash_operating", "asset_growth", "net_payout")
type Book = dict[str, dict[tuple[str | None, str], tuple[int, float]]]


def iso(value: str) -> str:
    if date.fromisoformat(value).isoformat() != value:
        raise ValueError(f"expected an ISO date: {value!r}")
    return value


def dev_dates(dates: Sequence[str]) -> tuple[str, ...]:
    days = tuple(iso(d) for d in dates)
    if not days or days[-1] > CANONICAL_DEV_CUTOFF or any(a >= b for a, b in pairwise(days)):
        raise ValueError("expected a nonempty, increasing development calendar through 2023-12-29")
    return days


@dataclass(frozen=True)
class Fact:
    concept: str
    start: str | None
    end: str
    filed: str
    accession: str
    priority: int
    value: float

    def __post_init__(self) -> None:
        if (
            self.concept not in TAGS
            or (self.start is None) != (self.concept in INSTANT)
            or (self.start is not None and iso(self.start) >= self.end)
            or not iso(self.end) <= iso(self.filed) <= CANONICAL_DEV_CUTOFF
            or not re.fullmatch(r"\d{10}-\d{2}-\d{6}", self.accession)
            or not 0 <= self.priority < len(TAGS[self.concept])
            or not math.isfinite(self.value)
        ):
            raise ValueError(f"invalid or out-of-period CompanyFacts observation: {self.concept}/{self.accession}")


def parse_companyfacts(payload: Mapping) -> tuple[Fact, ...]:
    gaap = payload["facts"].get("us-gaap", {})
    facts = set()
    for concept, aliases in TAGS.items():
        for priority, tag in enumerate(aliases):
            for row in gaap.get(tag, {}).get("units", {}).get("USD", ()):
                if row.get("form") not in FACT_FORMS or not SEC_HISTORY_START <= row["filed"] <= CANONICAL_DEV_CUTOFF:
                    continue
                start, end = row.get("start"), row.get("end")
                if end is None or (start is None) != (concept in INSTANT) or start == end:
                    continue
                facts.add(Fact(concept, start, end, row["filed"], row["accn"], priority, row["val"]))
    return tuple(
        sorted(facts, key=lambda f: (f.filed, f.concept, f.end, f.start or "", f.priority, f.accession, f.value))
    )


def _days(end: str, start: str) -> int:
    return (date.fromisoformat(end) - date.fromisoformat(start)).days


def _quarter_duration(flows: Mapping[tuple[str | None, str], tuple[int, float]], end: str) -> dict[str, float]:
    direct = {start: val for (start, stop), (_, val) in flows.items() if stop == end and 60 <= _days(end, start) <= 120}
    if direct:
        return direct
    inferred: dict[str, set[float]] = defaultdict(set)
    for (start, stop), (priority, value) in flows.items():
        if stop == end and 140 <= _days(end, start) <= 400:
            for (beg, prev), (old_priority, old) in flows.items():
                if beg == start and priority == old_priority and 60 <= _days(end, prev) <= 120:
                    quarter_start = (date.fromisoformat(prev) + date.resolution).isoformat()
                    inferred[quarter_start].add(value - old)
    return {start: values.pop() for start, values in inferred.items() if len(values) == 1}


def _payout(known: Book, session: str) -> float:
    # Require a common annual period and explicit same-period USD observations for all three
    # legs. CompanyFacts omission is not a reported zero. Never use share counts.
    periods = set.intersection(*(set(known[k]) for k in PAYOUT))
    usable = [
        (start, end)
        for start, end in periods
        if 330 <= _days(end, start) <= 400
        and _days(session, end) <= 550
        and known["assets"].get((None, end), (0, 0.0))[1] > 0
    ]
    if not usable:
        return math.nan
    newest = max(end for _, end in usable)
    choices = [period for period in usable if period[1] == newest]
    if len(choices) != 1:
        return math.nan
    period = choices[0]
    repurchases, dividends, issuance = (known[leg][period][1] for leg in PAYOUT)
    return (repurchases + dividends - issuance) / known["assets"][None, newest][1]


def _snapshot(known: Book) -> tuple[str, tuple[float, ...]] | None:
    assets = {end: value for (_, end), (_, value) in known["assets"].items() if value > 0}
    if not assets:
        return None
    end = max(assets)
    a = assets[end]
    quarters = {
        k: _quarter_duration(known[k], end) for k in ("income", "revenue", "cost", "gross", "cash", "operating")
    }
    # Match the exact period across flows instead of dividing standalone quarters by YTD figures.
    common = set().union(*(set(q) for q in quarters.values()))
    latest = max(common, default=None)
    q = {k: flows.get(latest, math.nan) for k, flows in quarters.items()}
    accruals = q["income"] - q["cash"]
    gross = q["gross"] if math.isfinite(q["gross"]) else q["revenue"] - q["cost"]
    prior = min(
        (p for p in assets if 330 <= _days(end, p) <= 400),
        key=lambda p: (abs(_days(end, p) - 365), p),
        default=None,
    )
    return end, (
        q["income"] / a,
        gross / q["revenue"] if q["revenue"] > 0 else math.nan,
        -accruals / a,
        -known["liabilities"].get((None, end), (0, math.nan))[1] / a,
        (q["operating"] - accruals) / a,
        1 - a / assets[prior] if prior else math.nan,
    )


def align_facts(dates: Sequence[str], entities: Sequence[Sequence[Fact]]) -> np.ndarray:
    """Use facts at the first session close strictly after filing; size the next opening order."""
    dates = dev_dates(dates)
    batches: dict[str, list[tuple[int, Fact]]] = defaultdict(list)
    for index, facts in enumerate(entities):
        for fact in facts:
            batches[fact.filed].append((index, fact))
    events = iter(sorted(batches.items()))
    pending = next(events, None)
    books: list[Book] = [{concept: {} for concept in TAGS} for _ in entities]
    output = np.full((len(dates), len(FEATURES)), np.nan)
    chosen = None
    for i, day in enumerate(dates):
        changed = False
        while pending is not None and pending[0] < day:
            revisions: dict[tuple[int, str, str | None, str], list[Fact]] = defaultdict(list)
            for index, fact in pending[1]:
                revisions[index, fact.concept, fact.start, fact.end].append(fact)
            for (index, concept, start, end), candidates in revisions.items():
                preferred = min(f.priority for f in candidates)
                values = {f.value for f in candidates if f.priority == preferred}
                if len(values) == 1:
                    books[index][concept][start, end] = preferred, values.pop()
                else:
                    books[index][concept].pop((start, end), None)
            changed = True
            pending = next(events, None)
        if changed:
            # Resolve the latest issued balance period without combining different legal entities.
            candidates = [(snapshot, book) for book in books if (snapshot := _snapshot(book)) is not None]
            chosen = max(candidates, key=lambda row: row[0][0], default=None)
        if chosen is not None and _days(day, chosen[0][0]) <= 183:
            output[i, :-1] = chosen[0][1]
            output[i, -1] = _payout(chosen[1], day)
    return output


def sector_roster(path: Path) -> dict[str, str]:
    raw = path.read_bytes()
    if sha256(raw).hexdigest() != SECTOR_MANIFEST_SHA256:
        raise ValueError("unregistered 138-equity sector manifest")
    roster = {s: sector for sector, symbols in json.loads(raw)["sectorMap"].items() for s in symbols}
    if len(roster) != 138:
        raise ValueError("expected 138 distinct equities")
    return dict(sorted(roster.items()))


def collect_companyfacts(roster: Mapping[str, str], output: Path) -> None:
    if output.exists():
        raise FileExistsError(output)
    client = SecClient()
    ciks = resolve_ciks(client, tuple(roster))

    def issuer(symbol: str) -> dict:
        entities = []
        for cik in ciks[symbol]:
            data = client.json(f"https://data.sec.gov/api/xbrl/companyfacts/CIK{cik}.json")
            if str(data["cik"]).zfill(10) != cik:
                raise ValueError(f"CompanyFacts issuer mismatch for {symbol}")
            try:
                entities.append({"cik": cik, "facts": [asdict(f) for f in parse_companyfacts(data)]})
            except ValueError as exc:
                raise ValueError(f"cannot parse {symbol} CompanyFacts: {exc}") from exc
        if not any(entity["facts"] for entity in entities):
            raise ValueError(f"missing development CompanyFacts for {symbol}")
        return {"symbol": symbol, "entities": entities}

    with ThreadPoolExecutor(max_workers=6) as workers:
        issuers = list(workers.map(issuer, roster))
    raw = json.dumps(
        {"schema": "bayn.alpha28.companyfacts.v1", "cutoff": CANONICAL_DEV_CUTOFF, "issuers": issuers},
        allow_nan=False,
        separators=(",", ":"),
    ).encode()
    with output.open("xb") as stream:
        stream.write(gzip.compress(raw, mtime=0))


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("sector_manifest", type=Path)
    parser.add_argument("output", type=Path)
    options = parser.parse_args()
    collect_companyfacts(sector_roster(options.sector_manifest), options.output)
