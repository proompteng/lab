"""ALPHA-30 original periodic filings and their as-of quarterly accounting surprises."""

from __future__ import annotations

import datetime as dt
import gzip
import json
import math
from collections import defaultdict
from collections.abc import Mapping, Sequence
from concurrent.futures import ThreadPoolExecutor
from dataclasses import astuple
from itertools import groupby, pairwise
from pathlib import Path

import numpy as np

from bayn_research.data.dev_cube import CANONICAL_DEV_CUTOFF
from bayn_research.kernels.xbrl_factor_ops import (
    Book,
    XbrlFact,
    _quarter,
    _year_ago,
    iso,
    load_company_facts,
    parse_company_facts,
)
from bayn_research.models.sec_nlp_lazy_prices import Filing, SecClient, archive_filings, resolve_ciks

FEATURES = ("SUE", "SURGE", "delta_GM", "OCF_SUE")
CONCEPTS = ("assets", "income", "revenue", "gross", "cost", "cash")
HISTORY_QUARTERS = 8


def cache_filings(symbols: Sequence[str], directory: Path) -> None:
    """Cache only admitted facts and original-filing metadata, not SEC API responses."""
    client = SecClient()
    ciks = resolve_ciks(client, symbols)
    directory.mkdir(mode=0o700, parents=True, exist_ok=True)

    def cache_issuer(symbol: str) -> None:
        facts_path = directory / f"{symbol}.facts.json.gz"
        filings_path = directory / f"{symbol}.filings.json.gz"
        if facts_path.exists() and filings_path.exists():
            if tuple(load_company_facts(facts_path)) != ciks[symbol]:
                raise ValueError(f"{symbol}: cached CIKs differ from the SEC mapping")
            return
        entities = {}
        filings = []
        for cik in ciks[symbol]:
            url = f"https://data.sec.gov/api/xbrl/companyfacts/CIK{cik}.json"
            facts = parse_company_facts(client.json(url), cik)
            entities[cik] = [astuple(fact) for fact in facts if fact.concept in CONCEPTS]
            filings.extend(astuple(filing) for filing in archive_filings(client, symbol, cik, CANONICAL_DEV_CUTOFF))
        if not any(entities.values()) or not filings:
            raise ValueError(f"{symbol}: missing admitted SEC vintages or periodic filings")
        for path, content in ((facts_path, entities), (filings_path, sorted(set(filings), key=lambda row: row[2]))):
            raw = json.dumps(content, separators=(",", ":"), default=dt.date.isoformat, allow_nan=False).encode()
            temp = path.with_suffix(".partial")
            temp.write_bytes(gzip.compress(raw, mtime=0))
            temp.replace(path)

    with ThreadPoolExecutor(max_workers=6) as pool:
        list(pool.map(cache_issuer, symbols))


def load_filings(path: Path) -> tuple[Filing, ...]:
    return tuple(Filing(*row) for row in json.loads(gzip.decompress(path.read_bytes())))


def _updates(facts: Sequence[XbrlFact]) -> dict:
    updates = defaultdict(list)
    for fact in facts:
        if fact.concept in CONCEPTS:
            updates[fact.concept, fact.end, fact.start].append(fact)
    result = {}
    for key, rows in updates.items():
        priority = min(row.priority for row in rows)
        values = {row.value for row in rows if row.priority == priority}
        result[key] = (priority, next(iter(values)) if len(values) == 1 else math.nan)
    return result


def _features(book: Book, event_facts: Sequence[XbrlFact], end: dt.date) -> tuple[float, ...]:
    # Work on the original accession plus prior-date knowledge. Another accession filed
    # the same day lacks a reliable order in Company Facts and cannot affect this event.
    snapshot: Book = {
        concept: {day: values.copy() for day, values in series.items()} for concept, series in book.items()
    }
    current: Book = {concept: defaultdict(dict) for concept in CONCEPTS}
    for (concept, day, start), value in _updates(event_facts).items():
        snapshot[concept].setdefault(day, {})[start] = value
        current[concept][day][start] = value
    ends = sorted({day for day in snapshot["assets"] if day < end} | {end})
    # Require the last eight *consecutive* quarterly surprises, not eight arbitrarily
    # old non-missing observations. Periods outside this chain cannot enter the scale.
    previous = {day: prior for prior, day in pairwise(ends) if 60 <= (day - prior).days <= 120}
    history = []
    day = end
    for _ in range(HISTORY_QUARTERS):
        if day not in previous:
            break
        day = previous[day]
        history.append(day)

    def quarter(concept: str, day: dt.date | None) -> float:
        if day is None:
            return math.nan
        if day != end:
            return _quarter(snapshot[concept], day, previous.get(day))
        # The current quarter must be reported in the anchor accession, or inferred
        # from its YTD value with the same alias/fiscal start from an earlier quarter.
        prior = previous.get(end)
        series = {end: current[concept].get(end, {})}
        if prior is not None:
            series[prior] = snapshot[concept].get(prior, {})
        return _quarter(series, end, prior)

    def surprise(concept: str) -> float:
        if len(history) != HISTORY_QUARTERS:
            return math.nan
        past = [quarter(concept, day) - quarter(concept, _year_ago(ends, day)) for day in history]
        if not np.isfinite(past).all():
            return math.nan
        scale = float(np.std(past, ddof=1))
        return (quarter(concept, end) - quarter(concept, _year_ago(ends, end))) / scale if scale > 0 else math.nan

    def margin(day: dt.date | None) -> float:
        sales, gross = quarter("revenue", day), quarter("gross", day)
        if math.isnan(gross):
            gross = sales - quarter("cost", day)
        return gross / sales if sales > 0 else math.nan

    return (
        surprise("income"),
        surprise("revenue"),
        margin(end) - margin(_year_ago(ends, end)),
        surprise("cash"),
    )


def event_panel(
    dates: np.ndarray, entities: Mapping[str, Sequence[XbrlFact]], filings: Sequence[Filing]
) -> tuple[np.ndarray, np.ndarray]:
    """Sparse close-decision events; the canonical replay first acts at the next open.

    Code 2 denotes a filing with a same-date market close (eligible for CAR_0).
    Code 1 is a filing on a non-session: it waits for the following session close
    and has no CAR_0. Do not backdate its decision to the preceding close.
    """
    sessions = [iso(day) for day in dates]
    cutoff = iso(CANONICAL_DEV_CUTOFF)
    if not sessions or sessions != sorted(set(sessions)) or sessions[-1] > cutoff:
        raise ValueError("ALPHA-30 requires an ordered development-only calendar")
    signal = np.full((len(sessions), len(FEATURES)), np.nan)
    codes = np.zeros(len(sessions), dtype=np.uint8)
    events: dict[dt.date, list[tuple[int, tuple[float, ...]]]] = defaultdict(list)
    by_issuer: dict[str, dict[dt.date, list[Filing]]] = defaultdict(lambda: defaultdict(list))
    for filing in filings:
        filed = iso(filing.filed)
        if filed > cutoff or filing.cik not in entities:
            raise ValueError(f"ALPHA-30 out-of-scope filing: {filing.accession}")
        by_issuer[filing.cik][filed].append(filing)
    for cik, facts in entities.items():
        books: Book = {concept: defaultdict(dict) for concept in CONCEPTS}
        batches = {
            filed: tuple(batch)
            for filed, batch in groupby(sorted(facts, key=lambda fact: fact.filed), lambda f: f.filed)
        }
        issuer_filings = by_issuer[cik]
        last_period = dt.date.min
        for filed in sorted(batches.keys() | issuer_filings.keys()):
            batch = batches.get(filed, ())
            for filing in sorted(issuer_filings.get(filed, ()), key=lambda row: (row.period_end, row.accession)):
                end = iso(filing.period_end)
                if end <= last_period:
                    continue
                last_period = end
                if not sessions[0] <= filed <= sessions[-1]:
                    continue
                current = [fact for fact in batch if fact.accession == filing.accession]
                if current:
                    events[filed].append((end.toordinal(), _features(books, current, end)))
            for (concept, end, start), value in _updates(batch).items():
                books[concept][end][start] = value
    session_array = np.asarray(sessions, dtype="datetime64[D]")
    for filed, candidates in sorted(events.items()):
        # Separate CIK histories. If two entities report on the same day, prefer
        # the most recent reporting period, or leave the tie untraded.
        period = max(p for p, _ in candidates)
        strongest = [values for p, values in candidates if p == period]
        row = int(session_array.searchsorted(np.datetime64(filed)))
        codes[row] = 0
        signal[row] = np.nan
        if len(strongest) == 1:
            codes[row] = 2 if sessions[row] == filed else 1
            signal[row] = strongest[0]
    return signal, codes
