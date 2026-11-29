"""Admit the ALPHA-39 filing corpus and original-vintage accounting for ALPHA-43."""

from __future__ import annotations

import argparse
import gzip
import json
import math
from collections import defaultdict
from collections.abc import Mapping, Sequence
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass, replace
from datetime import date, timedelta
from itertools import pairwise
from pathlib import Path

import numpy as np

from bayn_research.data import xbrl_payout
from bayn_research.data.alpha28 import SNOW_FIRST_TRADE, file_sha
from bayn_research.data.alpha39 import Panel, effective_session, json_bytes, read_pack
from bayn_research.data.alpha39 import prepare as prepare_filing_pack
from bayn_research.kernels import xbrl_factor_ops as xbrl
from bayn_research.models import sec_nlp_lazy_prices as sec

QUALITY = ("gross_profit_assets", "roa", "cash_assets", "negative_accruals", "sue_roa", "negative_asset_growth")
YIELDS = ("net_payout_to_public_float", "operating_cash_to_public_float")


@dataclass(frozen=True)
class Inputs:
    panel: Panel
    accounting: np.ndarray
    spy_close: np.ndarray
    carry: np.ndarray


def quality_snapshot(book: xbrl.Book, end: date) -> tuple[float, ...]:
    ends = sorted(day for day in book["assets"] if day <= end)[-16:]
    previous = {b: a for a, b in pairwise(ends) if 60 <= (b - a).days <= 120}

    def assets(day):
        return book["assets"].get(day, {}).get(None, (0, math.nan))[1]

    def quarter(key, day=end):
        return xbrl._quarter(book[key], day, previous.get(day)) if day is not None else math.nan

    def innovation(day):
        prior = xbrl._year_ago(ends, day)
        return xbrl._ratio(quarter("income", day), assets(day)) - xbrl._ratio(quarter("income", prior), assets(prior))

    history = [value for day in ends[:-1] if math.isfinite(value := innovation(day))][-8:]
    sue = xbrl._ratio(innovation(end), float(np.std(history, ddof=1))) if len(history) >= 4 else math.nan
    a = assets(end)
    gross, income, cash = (quarter(key) for key in ("gross", "income", "cash"))
    if not math.isfinite(gross):
        gross = quarter("revenue") - quarter("cost")
    return (
        xbrl._ratio(gross, a),
        xbrl._ratio(income, a),
        xbrl._ratio(cash, a),
        xbrl._ratio(cash - income, a),
        sue,
        1 - xbrl._ratio(a, assets(xbrl._year_ago(ends, end))),
    )


def original_quality(dates, filings: Sequence[sec.Filing], facts: Sequence[sec.Fact]) -> np.ndarray:
    original = {f.accession: f for f in filings}
    entities = defaultdict(list)
    for fact in facts:
        filing = original.get(fact.accession)
        if filing is None or (fact.filed, fact.end) != (filing.filed, filing.period_end):
            continue
        accepted = filing.acceptance_key()[0].astimezone(sec._ET).date()
        entities[filing.cik].append(
            xbrl.XbrlFact(
                fact.concept,
                date.fromisoformat(fact.start) if fact.start else None,
                date.fromisoformat(fact.end),
                max(date.fromisoformat(fact.filed), accepted),
                fact.accession,
                fact.priority,
                fact.value,
            )
        )
    return xbrl.align_snapshots(dates, entities, len(QUALITY), quality_snapshot, first_reported=True)


def annual_yields(payload: Mapping, filings: Sequence[sec.Filing], cik: str) -> dict[str, tuple[float, float]]:
    if str(payload["cik"]).zfill(10) != cik:
        raise ValueError(f"Company Facts CIK mismatch: {cik}")
    annual = {f.accession: f for f in filings if f.cik == cik and f.form == "10-K"}
    floats = defaultdict(set)
    for row in payload["facts"].get("dei", {}).get("EntityPublicFloat", {}).get("units", {}).get("USD", ()):
        filing = annual.get(row.get("accn"))
        if (
            filing is not None
            and row.get("form") == "10-K"
            and row["filed"] == filing.filed
            and 0 <= (date.fromisoformat(filing.period_end) - date.fromisoformat(row["end"])).days <= 365
            and math.isfinite(row["val"])
            and row["val"] > 0
        ):
            floats[filing.accession].add(row["val"])
    # The SIP closes are adjusted for later splits and dividends. Multiplying them by as-reported shares
    # would create an artificial valuation. Use the filed USD nonaffiliate public float instead.
    flows = defaultdict(list)
    for fact in xbrl_payout.parse_companyfacts(payload):
        filing = annual.get(fact.accession)
        if (
            filing
            and (fact.filed, fact.end) == (filing.filed, filing.period_end)
            and fact.concept in (*xbrl_payout.PAYOUT, "cash")
            and 330 <= xbrl_payout._days(fact.end, fact.start) <= 400
        ):
            flows[fact.accession, fact.concept].append(fact)

    def flow(accession: str, concept: str) -> tuple[str | None, float]:
        facts = flows[accession, concept]
        if not facts:
            return None, math.nan
        preferred = min(f.priority for f in facts)
        values = {(f.start, f.value) for f in facts if f.priority == preferred}
        return next(iter(values)) if len(values) == 1 else (None, math.nan)

    result = {}
    for accession, values in floats.items():
        if len(values) != 1:
            continue
        capitalization = next(iter(values))
        payout = [flow(accession, leg) for leg in xbrl_payout.PAYOUT]
        starts, (repurchases, dividends, issuance) = zip(*payout, strict=True)
        net = repurchases + dividends - issuance if starts[0] and len(set(starts)) == 1 else math.nan
        result[accession] = (net / capitalization, flow(accession, "cash")[1] / capitalization)
    return result


def align_yields(dates, filings, values) -> np.ndarray:
    out = np.full((len(dates), len(YIELDS)), np.nan)
    latest = ""
    for filing in sorted(filings, key=sec.Filing.acceptance_key):
        if filing.form != "10-K" or filing.period_end <= latest:
            continue
        latest = filing.period_end
        start = effective_session(dates, filing) + 1
        expiry = (date.fromisoformat(filing.period_end) + timedelta(days=550)).isoformat()
        end = np.searchsorted(dates, expiry, side="right")
        out[start:] = np.nan
        if filing.accession in values:
            out[start:end] = values[filing.accession]
    return out


def prepare(work: Path) -> dict:
    pack = work / "study.zip"
    path = work / "alpha43-market.json.gz"
    if not pack.exists():
        prepare_filing_pack(path, work / "daily-manifest.json", work / "sec", pack)
    panel = read_pack(pack, file_sha(pack))
    market = json.loads(gzip.decompress(path.read_bytes()))
    nanbar = [np.nan] * 6
    if (
        market["schemaVersion"] != "bayn.alpha43.market.v1"
        or market["stocks"] != panel.symbols.tolist()
        or [row[0] for row in market["calendar"]] != panel.dates.tolist()
        or not np.array_equal(market["baseline"], panel.baseline)
        or not np.array_equal(
            np.asarray([[bar if bar is not None else nanbar for bar in row] for row in market["bars"]]),
            panel.bars,
            equal_nan=True,
        )
    ):
        raise ValueError("ALPHA-43 benchmark export does not match the verified SEC and equity pack")
    facts = sec.load_sec_inputs(work / "sec", panel.symbols.tolist()).facts
    docs = defaultdict(list)
    for doc in panel.docs:
        docs[doc.filing.symbol].append(doc.filing)
    client = sec.SecClient()

    def issuer(symbol):
        filings = docs[symbol]
        yields = {}
        for cik in sorted({f.cik for f in filings}):
            url = f"https://data.sec.gov/api/xbrl/companyfacts/CIK{cik}.json"
            yields.update(annual_yields(client.json(url), filings, cik))
        return np.column_stack(
            (original_quality(panel.dates, filings, facts[symbol]), align_yields(panel.dates, filings, yields))
        )

    with ThreadPoolExecutor(max_workers=6) as threads:
        accounting = np.stack(list(threads.map(issuer, panel.symbols)), axis=1)
    path_out = work / "alpha43.npz"
    with path_out.open("xb") as out:
        np.savez_compressed(
            out,
            dates=panel.dates,
            symbols=panel.symbols,
            accounting=accounting,
            spy_close=np.asarray(market["spyClose"]),
            carry=np.asarray(market["carry"]),
        )
    try:
        load(pack, panel.digest, path_out, file_sha(path_out))
    except (OSError, ValueError):
        path_out.unlink()
        raise
    return {
        "market_sha256": file_sha(path),
        "study_sha256": panel.digest,
        "supplement_sha256": file_sha(path_out),
        "eligible_observations": dict(
            zip((*QUALITY, *YIELDS), np.isfinite(accounting).sum((0, 1)).tolist(), strict=True)
        ),
    }


def load(pack: Path, pack_sha: str, supplement: Path, supplement_sha: str) -> Inputs:
    panel = read_pack(pack, pack_sha)
    if supplement.stat().st_size > 12 * 1024**2 or file_sha(supplement) != supplement_sha:
        raise ValueError("unverified ALPHA-43 supplemental tensor")
    with np.load(supplement, allow_pickle=False) as d:
        if (
            set(d.files) != {"dates", "symbols", "accounting", "spy_close", "carry"}
            or not np.array_equal(d["dates"], panel.dates)
            or not np.array_equal(d["symbols"], panel.symbols)
        ):
            raise ValueError("ALPHA-43 supplemental calendar or roster mismatch")
        accounting, spy, carry = (d[k] for k in ("accounting", "spy_close", "carry"))
    if (
        accounting.dtype != np.float64
        or accounting.shape != (*panel.bars.shape[:2], len(QUALITY) + len(YIELDS))
        or np.isinf(accounting).any()
        or not np.isfinite(accounting).any(axis=(0, 1)).all()
        or any(x.shape != panel.dates.shape or not np.isfinite(x).all() for x in (spy, carry))
        or (spy <= 0).any()
        or (carry <= -1).any()
    ):
        raise ValueError("invalid fundamental or benchmark observations")
    bars = panel.bars.copy()
    bars[np.ix_(panel.dates < SNOW_FIRST_TRADE, panel.symbols == "SNOW")] = np.nan
    return Inputs(replace(panel, bars=bars), accounting, spy, carry)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("work", type=Path)
    print(json_bytes(prepare(parser.parse_args().work)).decode())
