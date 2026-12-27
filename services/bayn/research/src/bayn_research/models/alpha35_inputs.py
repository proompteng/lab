"""ALPHA-35's first-reported XBRL factors and lagged 10-K/10-Q changes."""

from __future__ import annotations

import datetime as dt
import math
from collections.abc import Mapping, Sequence
from itertools import pairwise
from pathlib import Path

import numpy as np

from bayn_research.kernels import xbrl_factor_ops as xbrl
from bayn_research.models import sec_nlp_lazy_prices as sec
from bayn_research.models.sec_nlp_finbert_packet import _batch_sha, _decode_batch

FUNDAMENTALS = ("sue", "sequential_roa", "gross_profit_assets", "operating_margin_trend", "negative_sloan_accruals")
NLP = ("finbert_similarity", "finbert_sentiment_delta")


def quarter_factors(book: xbrl.Book, end: dt.date) -> tuple[float, ...]:
    ends = sorted(book["assets"])[-16:]
    previous = {day: prior for prior, day in pairwise(ends) if 60 <= (day - prior).days <= 120}
    years = {day: xbrl._year_ago(ends, day) for day in ends}

    def assets(day):
        return book["assets"].get(day, {}).get(None, (0, math.nan))[1]

    def quarter(key, day):
        return xbrl._quarter(book[key], day, previous.get(day)) if day is not None else math.nan

    def ratio(key, day):
        return xbrl._ratio(quarter(key, day), assets(day))

    def seasonal(value):
        innovations = [value(day) - value(years[day]) for day in ends]
        history = [x for x in innovations[:-1] if math.isfinite(x)][-8:]
        return xbrl._ratio(innovations[-1], float(np.std(history, ddof=1))) if len(history) >= 4 else math.nan

    def margin(day):
        return xbrl._ratio(quarter("operating", day), quarter("revenue", day))

    revenue, cost = quarter("revenue", end), quarter("cost", end)
    gross = revenue - cost if math.isfinite(cost) else quarter("operating", end)
    return (
        seasonal(lambda day: quarter("income", day)),
        seasonal(lambda day: ratio("income", day)),
        xbrl._ratio(gross, assets(end)),
        margin(end) - margin(years[end]),
        xbrl._ratio(quarter("cash", end) - quarter("income", end), assets(end)),
    )


def accounting(dates: Sequence[str], entities: Mapping[str, Sequence[xbrl.XbrlFact]], docs: Sequence[sec.FilingText]):
    # Only admit the issuer's original periodic report for that period, not later comparatives or amendments.
    reported = {(doc.filing.cik, doc.filing.accession): (doc.filing.filed, doc.filing.period_end) for doc in docs}
    original = {
        cik: [f for f in facts if reported.get((cik, f.accession)) == (f.filed.isoformat(), f.end.isoformat())]
        for cik, facts in entities.items()
    }
    return xbrl.align_snapshots(dates, original, len(FUNDAMENTALS), quarter_factors, first_reported=True)


def lagged_filing_changes(
    dates: np.ndarray, documents: Sequence[sec.FilingText], changes: Mapping[str, Sequence[float]]
) -> np.ndarray:
    sessions = validate_calendar(dates)
    result = np.full((len(sessions), len(NLP)), np.nan)
    for doc in sorted(documents, key=lambda item: item.filing.acceptance_key()):
        filing = doc.filing
        accepted, _ = sec.parse_edgar_acceptance_et(filing.accepted, filing.filed)
        filed = max(filing.filed, accepted)
        if filed > sec.CANONICAL_DEV_CUTOFF:
            raise ValueError("Non-development filing")
        active = int(sessions.searchsorted(filed, side="right")) + 1
        if active >= len(sessions):
            continue
        expiry = (dt.date.fromisoformat(filing.period_end) + dt.timedelta(days=xbrl.STALE_DAYS)).isoformat()
        expires = int(sessions.searchsorted(expiry, side="right"))
        # A newer filing supersedes the older state, including when comparison evidence is missing.
        result[active:] = np.nan
        if filing.accession in changes and active < expires:
            pair = np.asarray(changes[filing.accession], dtype=np.float64)
            if pair.shape != (len(NLP),) or not np.isfinite(pair).all():
                raise ValueError("Invalid FinBERT comparison")
            result[active:expires] = pair
    return result


def validate_calendar(dates: np.ndarray) -> np.ndarray:
    if dates.ndim != 1 or dates.dtype.kind != "U" or not len(dates):
        raise ValueError("Expected development session dates")
    for day in dates:
        xbrl.iso(day)
        if day > sec.CANONICAL_DEV_CUTOFF:
            raise ValueError("ALPHA-35 development cutoff exceeded")
    if (dates[1:] <= dates[:-1]).any():
        raise ValueError("Expected strictly increasing sessions")
    return dates


def decode_text(directory: Path, symbols: tuple[str, ...], digest: str) -> dict[str, list[sec.FilingText]]:
    blobs = {symbol: (directory / f"{symbol}.json.gz").read_bytes() for symbol in symbols}
    if sec._sha({symbol: _batch_sha(blob) for symbol, blob in blobs.items()}) != digest:
        raise ValueError("SEC text packet SHA-256 mismatch")
    decoded = {symbol: _decode_batch(symbol, blob) for symbol, blob in blobs.items()}
    seen = set()
    for rows in decoded.values():
        history = {}
        for row in sorted(rows, key=lambda item: item.filing.acceptance_key()):
            filing = row.filing
            if filing.accession in seen:
                raise ValueError("Duplicate filing accession")
            for comparison in row.comparisons.values():
                prior = history.get(comparison["prior"])
                if (
                    prior is None
                    or prior.filing.acceptance_key() >= filing.acceptance_key()
                    or prior.filing.filed > filing.filed
                    or not comparison["lexical"].keys() <= (prior.text.keys() & row.text.keys())
                ):
                    raise ValueError(f"Noncausal or incomplete FinBERT pair for {filing.accession}")
            history[filing.accession] = row
            seen.add(filing.accession)
    return decoded


def finbert_changes(documents: Mapping[str, Sequence[sec.FilingText]]) -> tuple[dict[str, Sequence[float]], dict]:
    rows = [doc for issuer in documents.values() for doc in issuer]
    # Keep one encoding per accession/section. Joins are issuer-local and only use earlier admitted filings.
    encodings, telemetry = sec.encode_finbert(
        {(doc.filing.symbol, doc.filing.accession, name): text for doc in rows for name, text in doc.text.items()},
        device="cuda",
    )
    changes = {}
    for doc in rows:
        if any(comparison["lexical"] for comparison in doc.comparisons.values()):
            pair = sec._filing_similarity(doc, encodings, sec.DIFF_SECTIONS)[2:]
            if not np.isfinite(pair).all():
                raise ValueError(f"Missing a paired FinBERT comparison: {doc.filing.accession}")
            changes[doc.filing.accession] = pair
    return changes, telemetry | {"filings": len(rows), "comparisons": len(changes)}
