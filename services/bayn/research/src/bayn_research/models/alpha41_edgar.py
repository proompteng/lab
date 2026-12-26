"""Acquire and normalize the original EDGAR evidence for ALPHA-41."""

from __future__ import annotations

import argparse
import csv
import datetime as dt
import gzip
import hashlib
import io
import json
import math
import re
import xml.etree.ElementTree as ET
from collections import Counter, defaultdict
from collections.abc import Iterable, Mapping, Sequence
from concurrent.futures import ThreadPoolExecutor
from dataclasses import asdict, astuple, dataclass
from functools import partial
from pathlib import Path
from urllib.error import HTTPError
from zipfile import ZipFile
from zoneinfo import ZoneInfo

from bayn_research.kernels.xbrl_factor_ops import parse_company_facts
from bayn_research.models.sec_nlp_lazy_prices import (
    CANONICAL_DEV_CUTOFF,
    PERIODIC_FORMS,
    SEC_HISTORY_START,
    SecClient,
    resolve_ciks,
)

SUBMISSIONS = "https://data.sec.gov/submissions/"
BULK = "https://www.sec.gov/files/structureddata/data/insider-transactions-data-sets/"
ARCHIVE = "https://www.sec.gov/Archives/edgar/data/"
EASTERN = ZoneInfo("America/New_York")
ITEMS = ("2.02", "1.01", "5.02", "4.02", "7.01", "8.01")
EARNINGS_FORMS: tuple[str, ...] = ("8-K", "8-K/A", *PERIODIC_FORMS)
EARNINGS_CATALOG_SCHEMA = "bayn.edgar-earnings-catalog.v1"
DEV_START = "2016-01-04"
ACCESSION = re.compile(r"\d{10}-\d{2}-\d{6}")
PAGE = re.compile(r"CIK\d{10}-submissions-\d+\.json")
DOCUMENT = re.compile(r"[A-Za-z0-9_-][A-Za-z0-9_.-]{0,199}\.xml", re.I)
PLAN = re.compile(r"\b10b5[\s\-\u2010\u2011\u2012\u2013\u2014\u2212]*1\b|\bpre[ -]?arranged (?:trading )?plan\b", re.I)
C_SUITE = re.compile(
    r"\b(?:chief\b.{0,44}\bofficer|president(?!\s+(?:of|and executive vice))|"
    r"ceo|cfo|coo|cto|cio|cso|cmo|cro|cpo|cdo|clo)\b",
    re.I,
)
LEAD = re.compile(r"\b(?:chief executive officer|chief financial officer|ceo|cfo)\b", re.I)


@dataclass(frozen=True, slots=True)
class Filing:
    cik: str
    accession: str
    form: str
    filed: str
    accepted: str
    period: str
    document: str
    items: tuple[str, ...]


@dataclass(frozen=True, slots=True)
class Trade:
    owner: str
    day: str
    dollars: float
    rank: float


def acceptance(stamp: str) -> dt.datetime:
    value = dt.datetime.fromisoformat(stamp.replace("Z", "+00:00"))
    if value.tzinfo is None:
        raise ValueError("EDGAR acceptance must carry an exact time and offset")
    return value.astimezone(EASTERN)


def _validate_iso_date(value: str, label: str) -> str:
    if not isinstance(value, str) or dt.date.fromisoformat(value).isoformat() != value:
        raise ValueError(f"Malformed ISO date for {label}: {value!r}")
    return value


def _normalize_items(items: object) -> tuple[str, ...]:
    """Normalize SEC EDGAR `items` from delimited strings or sequences to canonical `ITEMS`."""
    if not items:
        return ()
    if isinstance(items, str):
        codes = {tok for tok in re.split(r"[,;\s]+", items) if tok}
    elif isinstance(items, Sequence):
        codes = {str(tok).strip() for tok in items if str(tok).strip()}
    else:
        raise ValueError(f"Unsupported EDGAR items value: {type(items).__name__}")
    return tuple(k for k in ITEMS if k in codes)


def submission_rows(
    cik: str,
    page: dict,
    *,
    forms: tuple[str, ...] = ("4", "8-K", *PERIODIC_FORMS),
    start_date: str = SEC_HISTORY_START,
    cutoff_date: str = CANONICAL_DEV_CUTOFF,
) -> Iterable[Filing]:
    _validate_iso_date(start_date, "start_date")
    _validate_iso_date(cutoff_date, "cutoff_date")
    if start_date > cutoff_date:
        raise ValueError(f"start_date {start_date} exceeds cutoff_date {cutoff_date}")
    allowed_forms = frozenset(forms)
    keys = ("form", "accessionNumber", "filingDate", "acceptanceDateTime", "reportDate", "primaryDocument", "items")
    for form, accession, filed, stamp, period, document, items in zip(*(page[k] for k in keys), strict=True):
        if form not in allowed_forms or not start_date <= filed <= cutoff_date:
            continue
        if not ACCESSION.fullmatch(accession) or dt.date.fromisoformat(filed).isoformat() != filed:
            raise ValueError(f"Malformed EDGAR filing identifier/date for CIK {cik}")
        if acceptance(stamp).date().isoformat() <= cutoff_date:
            yield Filing(cik, accession, form, filed, stamp, period, document, _normalize_items(items))


def issuer_filings(
    client: SecClient,
    cik: str,
    *,
    forms: tuple[str, ...] = ("4", "8-K", *PERIODIC_FORMS),
    start_date: str = SEC_HISTORY_START,
    cutoff_date: str = CANONICAL_DEV_CUTOFF,
    source_digests: dict[str, str] | None = None,
) -> tuple[Filing, ...]:
    _validate_iso_date(start_date, "start_date")
    _validate_iso_date(cutoff_date, "cutoff_date")
    if start_date > cutoff_date:
        raise ValueError(f"start_date {start_date} exceeds cutoff_date {cutoff_date}")

    def _fetch_json(name: str) -> dict:
        url = SUBMISSIONS + name
        if source_digests is None:
            return client.json(url)
        raw = client.read(url)
        source_digests[name] = hashlib.sha256(raw).hexdigest()
        return json.loads(raw)

    filings = _fetch_json(f"CIK{cik}.json")["filings"]
    rows = list(submission_rows(cik, filings["recent"], forms=forms, start_date=start_date, cutoff_date=cutoff_date))
    for page in filings["files"]:
        if page["filingFrom"] <= cutoff_date and page["filingTo"] >= start_date:
            if not PAGE.fullmatch(page["name"]):
                raise ValueError("Invalid EDGAR submissions page")
            rows.extend(
                submission_rows(
                    cik, _fetch_json(page["name"]), forms=forms, start_date=start_date, cutoff_date=cutoff_date
                )
            )
    by_accession = {row.accession: row for row in rows}
    if len(by_accession) != len(rows):
        raise ValueError(f"Duplicate EDGAR submissions for CIK {cik}")
    return tuple(sorted(rows, key=lambda row: (acceptance(row.accepted), row.accession)))


def owner_rank(is_officer: bool, is_director: bool, title: str) -> float:
    # Vice presidents do not qualify for the C-suite unless the title also identifies a chief role.
    title = re.sub(r"\b(?:\w+ )?vice president\b", "", title, flags=re.I)
    if is_officer and LEAD.search(title):
        return 2.0
    if is_officer and C_SUITE.search(title):
        return 1.5
    return 1.0 if is_director else 0.5 if is_officer else 0.0


def priced_trade(owner: str, rank: float, day: str, shares: str, price: str, code: str) -> Trade | None:
    if not shares or not price or not day or not rank:
        return None
    # XML Schema dates may carry an offset even though the transaction day is not an instant.
    if not re.fullmatch(r"\d{4}-\d{2}-\d{2}(?:Z|[+-]\d{2}:\d{2})?", day):
        raise ValueError("Invalid EDGAR transaction date")
    day = dt.date.fromisoformat(day[:10]).isoformat()
    amount, unit = float(shares), float(price)
    value = amount * unit
    if math.isfinite(value) and amount > 0 and unit > 0:
        return Trade(owner, day, value if code == "P" else -value, rank)
    return None


def bulk_index(raw: bytes, ciks: set[str]) -> dict[tuple[str, str], tuple[Trade, ...]]:
    """Build the routine-history index from the SEC's own as-filed ownership XML extracts."""
    with ZipFile(io.BytesIO(raw)) as archive:

        def rows(name: str) -> Iterable[dict[str, str]]:
            with io.TextIOWrapper(archive.open(name + ".tsv"), encoding="utf-8", newline="") as handle:
                yield from csv.DictReader(handle, delimiter="\t")

        found = {
            row["ACCESSION_NUMBER"]: row
            for row in rows("SUBMISSION")
            if row["DOCUMENT_TYPE"] == "4" and row["ISSUERCIK"].zfill(10) in ciks
        }
        active = {
            acc
            for acc, row in found.items()
            if (row.get("AFF10B5ONE") or "").lower() not in ("1", "true") and not PLAN.search(row.get("REMARKS") or "")
        }
        for row in rows("FOOTNOTES"):
            acc = row["ACCESSION_NUMBER"]
            if acc in active and PLAN.search(row["FOOTNOTE_TXT"] or ""):
                active.remove(acc)
        owners = defaultdict(list)
        for row in rows("REPORTINGOWNER"):
            acc = row["ACCESSION_NUMBER"]
            if acc in active:
                roles = row["RPTOWNER_RELATIONSHIP"].split(",")
                owner = row["RPTOWNERCIK"].zfill(10)
                rank = owner_rank("Officer" in roles, "Director" in roles, row["RPTOWNER_TITLE"] or "")
                owners[acc].append((owner, rank))
        trades = defaultdict(list)
        for row in rows("NONDERIV_TRANS"):
            acc, code = row["ACCESSION_NUMBER"], row["TRANS_CODE"]
            if (
                code not in ("P", "S")
                or acc not in owners
                or len(owners[acc]) != 1
                or (row["EQUITY_SWAP_INVOLVED"] or "").lower() in ("1", "true")
                or row["TRANS_ACQUIRED_DISP_CD"] != ("A" if code == "P" else "D")
                or not row["TRANS_DATE"]
            ):
                continue
            owner, rank = owners[acc][0]
            if not re.fullmatch(r"\d{10}", owner) or int(owner) == 0:
                continue
            day = dt.datetime.strptime(row["TRANS_DATE"], "%d-%b-%Y").date().isoformat()
            trade = priced_trade(owner, rank, day, row["TRANS_SHARES"], row["TRANS_PRICEPERSHARE"], code)
            if trade is not None:
                trades[acc].append(trade)
    return {(row["ISSUERCIK"].zfill(10), acc): tuple(trades[acc]) for acc, row in found.items()}


def opportunistic(filings: Iterable[tuple[Filing, tuple[Trade, ...]]]) -> dict[tuple[str, str], tuple[Trade, ...]]:
    """Classify issuer/owners once a year with three completed, observable trade calendars."""
    ordered = sorted(filings, key=lambda e: (acceptance(e[0].accepted), e[0].accession))
    months = defaultdict(lambda: defaultdict(set))
    visible = defaultdict(list)
    first_known = []
    for filing, trades in ordered:
        disclosed = max(filing.filed, acceptance(filing.accepted).date().isoformat())
        first_known.extend((disclosed, filing.cik, t) for t in trades if t.day <= disclosed)
        visible[int(disclosed[:4])].append((filing, trades))
    first_known.sort(key=lambda row: row[0])
    cursor = iter(first_known)
    prior = next(cursor, None)
    scored = {}
    for year in range(int(DEV_START[:4]), int(CANONICAL_DEV_CUTOFF[:4]) + 1):
        while prior is not None and prior[0] < f"{year}-01-01":
            _, cik, trade = prior
            months[cik, trade.owner][int(trade.day[:4])].add(int(trade.day[5:7]))
            prior = next(cursor, None)
        for filing, trades in visible[year]:
            keep = []
            for trade in trades:
                history = months[filing.cik, trade.owner]
                a, b, c = (history.get(y, set()) for y in (year - 3, year - 2, year - 1))
                if a and b and c and not (a & b & c) and trade.day <= acceptance(filing.accepted).date().isoformat():
                    keep.append(trade)
            if keep:
                scored[filing.cik, filing.accession] = tuple(keep)
    return scored


def parse_ownership(raw: bytes, filing: Filing) -> tuple[str, tuple[Trade, ...]]:
    root = ET.fromstring(raw)
    if root.tag != "ownershipDocument" or root.findtext("documentType") != "4":
        raise ValueError(f"Ownership XML identity mismatch: {filing.accession}")
    issuer = (root.findtext("issuer/issuerCik") or "").zfill(10)
    if not re.fullmatch(r"\d{10}", issuer) or int(issuer) == 0:
        raise ValueError(f"Invalid issuer CIK: {filing.accession}")
    if issuer != filing.cik:
        return "reporter_not_issuer", ()
    flag = (root.findtext("aff10b5One") or "").strip().lower()
    if flag not in ("", "0", "1", "true", "false"):
        raise ValueError(f"Invalid Rule 10b5-1 indicator: {filing.accession}")
    plan_text = " ".join(
        [root.findtext("remarks") or "", *("".join(n.itertext()) for n in root.findall(".//footnote"))]
    )
    if flag in ("1", "true") or PLAN.search(plan_text):
        return "plan", ()
    owners = root.findall("reportingOwner")
    if len(owners) != 1:
        return "joint_or_unknown_owner", ()
    owner = (owners[0].findtext("reportingOwnerId/rptOwnerCik") or "").zfill(10)
    if not re.fullmatch(r"\d{10}", owner) or int(owner) == 0:
        raise ValueError(f"Missing owner CIK: {filing.accession}")
    relation = owners[0].find("reportingOwnerRelationship")
    if relation is None:
        return "missing_role", ()

    def marked(name: str) -> bool:
        return (relation.findtext(name) or "").strip().lower() in ("1", "true")

    rank = owner_rank(marked("isOfficer"), marked("isDirector"), relation.findtext("officerTitle") or "")
    if not rank:
        return "no_officer_or_director", ()

    result = []
    for row in root.findall("nonDerivativeTable/nonDerivativeTransaction"):
        code = row.findtext("transactionCoding/transactionCode")
        if code not in ("P", "S") or row.findtext("transactionCoding/equitySwapInvolved") in ("1", "true"):
            continue
        amounts = row.find("transactionAmounts")
        if amounts is None or amounts.findtext("transactionAcquiredDisposedCode/value") != (
            "A" if code == "P" else "D"
        ):
            continue
        shares = amounts.findtext("transactionShares/value")
        price = amounts.findtext("transactionPricePerShare/value")
        day = row.findtext("transactionDate/value")
        trade = priced_trade(owner, rank, day or "", shares or "", price or "", code)
        if trade is not None and dt.date.fromisoformat(trade.day) <= acceptance(filing.accepted).date():
            result.append(trade)
    return ("eligible" if result else "no_priced_open_market_trade"), tuple(result)


def download_form4(client: SecClient, filing: Filing) -> tuple[str, tuple[Trade, ...], str]:
    folder = f"{ARCHIVE}{int(filing.cik)}/{filing.accession.replace('-', '')}/"
    doc = filing.document.rsplit("/", 1)[-1]
    raw = None
    if DOCUMENT.fullmatch(doc):
        try:
            raw = client.read(folder + doc)
        except HTTPError as exc:
            if exc.code not in (404, 502, 503, 504):
                raise
    if raw is None:
        complete = client.read(folder + filing.accession + ".txt")
        parts = re.findall(rb"<XML>\s*(.*?)\s*</XML>", complete, flags=re.S)
        if len(parts) != 1:
            raise ValueError(f"Expected one SEC ownership XML document: {filing.accession}")
        raw = parts[0]
    status, trades = parse_ownership(raw, filing)
    return status, trades, hashlib.sha256(raw).hexdigest()


def write_gzip(path: Path, value) -> None:
    raw = json.dumps(value, sort_keys=True, separators=(",", ":"), allow_nan=False, default=dt.date.isoformat).encode()
    temp = path.with_suffix(".tmp")
    temp.write_bytes(gzip.compress(raw, mtime=0))
    temp.replace(path)


def read_gzip(path: Path):
    return json.loads(gzip.decompress(path.read_bytes()))


def _is_earnings_filing(row: Filing) -> bool:
    return (row.form in ("8-K", "8-K/A") and "2.02" in row.items) or row.form in PERIODIC_FORMS


def collect_earnings_catalog(
    symbols: Sequence[str],
    out_path: Path,
    *,
    cutoff_date: str = CANONICAL_DEV_CUTOFF,
    start_date: str = SEC_HISTORY_START,
    client: SecClient | None = None,
    ciks_by_symbol: Mapping[str, Sequence[str]] | None = None,
    max_workers: int = 8,
) -> dict:
    """Collect a compact, SHA-256-indexed SEC EDGAR earnings catalog (`8-K/A 2.02`, `10-Q`, `10-K`).

    Uses the existing `SecClient` rate limiter and `resolve_ciks` mapping with zero invented
    sources, contacts, or timestamps. Output rows match `edgar_pead.align_edgar_filings_to_sessions`
    and `edgar_pead.align_edgar_intraday_events` directly.
    """
    _validate_iso_date(start_date, "start_date")
    _validate_iso_date(cutoff_date, "cutoff_date")
    if start_date > cutoff_date:
        raise ValueError(f"start_date {start_date} exceeds cutoff_date {cutoff_date}")
    clean_symbols = tuple(sorted({str(s).strip().upper() for s in symbols if str(s).strip()}))
    if not clean_symbols:
        raise ValueError("symbols must be non-empty")

    sec_client = client if client is not None else SecClient()
    if ciks_by_symbol is None:
        resolved = resolve_ciks(sec_client, clean_symbols)
    else:
        resolved = {}
        for sym in clean_symbols:
            raw_ciks = tuple(dict.fromkeys(str(c).strip().zfill(10) for c in ciks_by_symbol.get(sym, ())))
            if not raw_ciks or not all(re.fullmatch(r"\d{10}", c) and int(c) > 0 for c in raw_ciks):
                raise ValueError(f"Invalid or missing CIKs for {sym}")
            resolved[sym] = raw_ciks

    all_ciks = sorted(set(sum(resolved.values(), ())))

    def _fetch_cik(cik: str) -> tuple[str, tuple[Filing, ...], dict[str, str]]:
        digests: dict[str, str] = {}
        filings = issuer_filings(
            sec_client,
            cik,
            forms=EARNINGS_FORMS,
            start_date=start_date,
            cutoff_date=cutoff_date,
            source_digests=digests,
        )
        return cik, tuple(row for row in filings if _is_earnings_filing(row)), digests

    by_cik: dict[str, tuple[Filing, ...]] = {}
    source_digests: dict[str, str] = {}
    workers = max(1, min(max_workers, len(all_ciks)))
    if workers == 1:
        results = [_fetch_cik(cik) for cik in all_ciks]
    else:
        with ThreadPoolExecutor(max_workers=workers) as pool:
            results = list(pool.map(_fetch_cik, all_ciks))
    for cik, filings, digests in results:
        by_cik[cik] = filings
        source_digests.update(digests)

    filings_by_symbol: dict[str, list[dict]] = {}
    form_counts: Counter[str] = Counter()
    all_dates: list[str] = []
    for sym in clean_symbols:
        dedup: dict[tuple[str, str], Filing] = {}
        for cik in resolved[sym]:
            for row in by_cik[cik]:
                dedup[(row.cik, row.accession)] = row
        ordered = sorted(dedup.values(), key=lambda r: (acceptance(r.accepted), r.accession))
        rows_out = []
        for row in ordered:
            key = f"{row.form}_2.02" if row.form in ("8-K", "8-K/A") else row.form
            form_counts[key] += 1
            all_dates.append(row.filed)
            rows_out.append(
                {
                    "cik": row.cik,
                    "accession": row.accession,
                    "form": row.form,
                    "filingDate": row.filed,
                    "acceptanceDateTime": row.accepted,
                    "reportDate": row.period,
                    "items": list(row.items),
                }
            )
        filings_by_symbol[sym] = rows_out

    coverage = {
        "symbols_total": len(clean_symbols),
        "symbols_with_filings": sum(1 for rows in filings_by_symbol.values() if rows),
        "symbols_zero_filings": sorted(sym for sym, rows in filings_by_symbol.items() if not rows),
        "filings_total": sum(len(rows) for rows in filings_by_symbol.values()),
        "form_counts": dict(sorted(form_counts.items())),
        "min_filing_date": min(all_dates) if all_dates else None,
        "max_filing_date": max(all_dates) if all_dates else None,
    }
    payload = {
        "schema_version": EARNINGS_CATALOG_SCHEMA,
        "start_date": start_date,
        "cutoff_date": cutoff_date,
        "ciks": {sym: list(ciks) for sym, ciks in sorted(resolved.items())},
        "filings_by_symbol": filings_by_symbol,
        "source_digests": dict(sorted(source_digests.items())),
        "coverage": coverage,
    }
    out_path.parent.mkdir(parents=True, exist_ok=True)
    write_gzip(out_path, payload)
    catalog_sha256 = hashlib.sha256(out_path.read_bytes()).hexdigest()
    return {
        "catalog_sha256": catalog_sha256,
        "coverage": coverage,
        "source_digests": payload["source_digests"],
    }


def load_earnings_catalog(
    path: Path,
    *,
    expected_sha256: str | None = None,
    cutoff_date: str | None = None,
    strict_cutoff: bool = True,
) -> dict:
    """Read and SHA-256-verify a normalized SEC EDGAR earnings catalog offline."""
    raw_bytes = path.read_bytes()
    actual_sha256 = hashlib.sha256(raw_bytes).hexdigest()
    if expected_sha256 is not None and actual_sha256 != expected_sha256:
        raise ValueError(f"EDGAR earnings catalog SHA-256 mismatch: {actual_sha256} != {expected_sha256}")
    payload = json.loads(gzip.decompress(raw_bytes))
    if not isinstance(payload, dict) or payload.get("schema_version") != EARNINGS_CATALOG_SCHEMA:
        raise ValueError(f"Unexpected EDGAR earnings catalog schema: {payload.get('schema_version')!r}")

    filings_by_symbol = payload.get("filings_by_symbol")
    if not isinstance(filings_by_symbol, dict):
        raise ValueError("EDGAR earnings catalog missing filings_by_symbol mapping")

    filtered: dict[str, list[dict]] = {}
    if cutoff_date is not None:
        _validate_iso_date(cutoff_date, "cutoff_date")
        for sym, rows in filings_by_symbol.items():
            kept = []
            for row in rows:
                fdate = _validate_iso_date(str(row.get("filingDate", "")), f"{sym}.filingDate")
                acc_date = acceptance(str(row.get("acceptanceDateTime", ""))).date().isoformat()
                if fdate > cutoff_date or acc_date > cutoff_date:
                    if strict_cutoff:
                        raise ValueError(
                            f"EDGAR earnings catalog filing exceeds cutoff {cutoff_date}: "
                            f"{sym}/{row.get('accession')} ({fdate}, {acc_date})"
                        )
                    continue
                kept.append(row)
            filtered[sym] = kept
    else:
        filtered = {sym: list(rows) for sym, rows in filings_by_symbol.items()}

    result = dict(payload)
    result["filings_by_symbol"] = filtered
    result["catalog_sha256"] = actual_sha256
    return result


def collect(sectors_path: Path, out: Path) -> dict:
    groups = json.loads(sectors_path.read_bytes())
    symbols = sorted(s for group in groups.values() for s in group)
    if len(groups) != 11 or len(symbols) != 138 or len(set(symbols)) != 138:
        raise ValueError("Expected the registered 138-stock, 11-sector roster")
    out.mkdir(mode=0o700, exist_ok=True)
    client = SecClient()
    resolved = resolve_ciks(client, symbols)
    ciks = set(sum(resolved.values(), ()))

    def get_issuer(cik: str) -> tuple[str, tuple[Filing, ...]]:
        file = out / f"submissions-{cik}.json.gz"
        if file.exists():
            return cik, tuple(Filing(**(row | {"items": tuple(row["items"])})) for row in read_gzip(file))
        filings = issuer_filings(client, cik)
        write_gzip(file, [asdict(row) for row in filings])
        return cik, filings

    def get_bulk(name: str):
        file = out / f"history-{name}.json.gz"
        if file.exists():
            items, digest = read_gzip(file)
            return {(cik, acc): tuple(Trade(*row) for row in rows) for cik, acc, rows in items}, digest
        raw = client.read(f"{BULK}{name}_form345.zip")
        result = bulk_index(raw, ciks)
        digest = hashlib.sha256(raw).hexdigest()
        write_gzip(file, [[(c, a, [astuple(r) for r in rows]) for (c, a), rows in sorted(result.items())], digest])
        return result, digest

    def get_facts(cik: str) -> None:
        file = out / f"facts-{cik}.json.gz"
        if not file.exists():
            payload = client.json(f"https://data.sec.gov/api/xbrl/companyfacts/CIK{cik}.json")
            write_gzip(file, {cik: [astuple(row) for row in parse_company_facts(payload, cik)]})

    def get_ownership(filing: Filing):
        file = out / "xml" / f"{filing.cik}-{filing.accession}.json.gz"
        if file.exists():
            status, rows, digest = read_gzip(file)
            return status, tuple(Trade(**row) for row in rows), digest
        status, trades, digest = download_form4(client, filing)
        rows = [asdict(row) for row in trades]
        write_gzip(file, [status, rows, digest])
        return status, trades, digest

    bulk_names = [f"{y}q{q}" for y in range(2013, 2024) for q in range(1, 5)]
    with ThreadPoolExecutor(max_workers=8) as pool:
        by_cik = dict(pool.map(get_issuer, sorted(ciks)))
        list(pool.map(get_facts, sorted(ciks)))
        print(f"SEC: {len(ciks)} issuer histories and Company Facts cached", flush=True)
        history, bulk_hashes = {}, {}
        for name, (known, digest) in zip(bulk_names, pool.map(get_bulk, bulk_names), strict=True):
            for key, value in known.items():
                if key in history and sorted(history[key], key=astuple) != sorted(value, key=astuple):
                    raise ValueError(f"Conflicting SEC bulk extracts for {key[1]}")
                history[key] = value
            bulk_hashes[name] = digest
        forms4 = [f for rows in by_cik.values() for f in rows if f.form == "4"]
        ownership = {(f.cik, f.accession): f for f in forms4}
        # Cross-check the independent discovery source. The flat file does not have acceptance times.
        # Reconcile bulk P/S absent from issuer submissions from the complete EDGAR header.
        missing = sorted(k for k, trades in history.items() if trades and k not in ownership)
        for key, f in zip(missing, pool.map(partial(ownership_header, client), missing), strict=True):
            if f is not None:
                ownership[key] = f
        (out / "xml").mkdir(mode=0o700, exist_ok=True)
        checked = {}

        def verify(keys):
            keys = sorted(keys)
            print(f"SEC: verifying {len(keys)} original XML files; {len(checked)} checked", flush=True)
            failures = {}

            def request(key):
                try:
                    return get_ownership(ownership[key])
                except (OSError, ValueError, ET.ParseError) as exc:
                    return exc

            for start in range(0, len(keys), 96):
                batch = keys[start : start + 96]
                for key, result in zip(batch, pool.map(request, batch), strict=True):
                    if isinstance(result, Exception):
                        failures[key] = result
                        if len(failures) >= 16:
                            raise ValueError(f"EDGAR unresolved Form 4 {key[1]}: {result}") from result
                        continue
                    status, rows, digest = result
                    checked[key] = (status, digest)
                    history[key] = rows
                    if len(checked) % 500 == 0:
                        print(f"SEC: {len(checked)} original XML files checked", flush=True)
            for key in tuple(failures):
                result = request(key)
                if isinstance(result, Exception):
                    print(f"SEC: unresolved Form 4 {key[0]}/{key[1]}: {result}", flush=True)
                    continue
                del failures[key]
                status, rows, digest = result
                checked[key] = (status, digest)
                history[key] = rows
            if failures:
                raise ValueError(f"{len(failures)} original SEC XML filings could not be verified")

        print(f"SEC: {len(ownership)} Form 4 originals in the exact-timestamp inventory", flush=True)
        verify(ownership.keys() - history.keys())
        while True:
            scored = opportunistic((f, history[key]) for key, f in ownership.items())
            unresolved = scored.keys() - checked.keys()
            if not unresolved:
                break
            # An original XML correction can change another filing's three-year classification.
            verify(unresolved)

    events = defaultdict(list)
    for key, rows in sorted(scored.items()):
        events[key[0]].append([asdict(ownership[key]), [asdict(row) for row in rows]])
    counts = Counter(status for status, _ in checked.values())
    xml_digest = hashlib.sha256()
    for (cik, acc), (_, digest) in sorted(checked.items()):
        xml_digest.update(f"{cik}/{acc}/{digest}\n".encode())

    stats = {
        "issuer_ciks": len(ciks),
        "form4_original": len(ownership),
        "form4_xml": len(checked),
        "form4_scored_xml": len(scored),
        "form4_scored_transactions": sum(map(len, scored.values())),
        "form4_xml_status": dict(counts),
        "form4_xml_sha256": xml_digest.hexdigest(),
        "form4_restored_from_bulk": len(ownership) - len(forms4),
        "form8k_items": dict(Counter(k for rows in by_cik.values() for f in rows if f.form == "8-K" for k in f.items)),
        "bulk_index_sha256": bulk_hashes,
    }
    write_gzip(out / "edgar.json.gz", {"ciks": resolved, "trades": events, "coverage": stats})
    return stats


def ownership_header(client: SecClient, key: tuple[str, str]) -> Filing | None:
    cik, acc = key
    if not ACCESSION.fullmatch(acc):
        raise ValueError("Invalid bulk Form 4 accession")
    path = f"{ARCHIVE}{int(cik)}/{acc.replace('-', '')}/{acc}.txt"
    raw = client.read(path)
    accepted = re.search(rb"<ACCEPTANCE-DATETIME>(\d{14})", raw)
    filed = re.search(rb"FILED AS OF DATE:\s*(\d{8})", raw)
    if not accepted or not filed:
        raise ValueError(f"Missing original EDGAR header timestamps: {acc}")
    stamp = dt.datetime.strptime(accepted[1].decode(), "%Y%m%d%H%M%S").replace(tzinfo=EASTERN)
    day = dt.datetime.strptime(filed[1].decode(), "%Y%m%d").date().isoformat()
    if (
        min(day, stamp.date().isoformat()) < SEC_HISTORY_START
        or max(day, stamp.date().isoformat()) > CANONICAL_DEV_CUTOFF
    ):
        return None
    return Filing(cik, acc, "4", day, stamp.isoformat(), "", "", ())


if __name__ == "__main__":
    cli = argparse.ArgumentParser(description=__doc__)
    cli.add_argument("sectors", type=Path)
    cli.add_argument("output", type=Path)
    args = cli.parse_args()
    print(json.dumps(collect(args.sectors, args.output), indent=2))
