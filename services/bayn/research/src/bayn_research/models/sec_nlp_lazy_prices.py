"""ALPHA-18: point-in-time SEC text, text-network momentum, and accounting quality.

SEC ingestion runs on Galactic. Colab receives only date-checked compact dev inputs,
never SEC submission indexes, unfiltered Company Facts, or sealed prices.
"""

from __future__ import annotations

import datetime as dt
import gzip
import hashlib
import io
import json
import math
import multiprocessing
import os
import re
import time
from bisect import bisect_left, bisect_right
from collections import Counter
from collections.abc import Callable, Collection, Mapping, Sequence
from concurrent.futures import ProcessPoolExecutor, as_completed
from dataclasses import asdict, dataclass
from http.client import IncompleteRead
from itertools import pairwise
from pathlib import Path
from urllib.error import HTTPError, URLError
from urllib.request import Request, urlopen
from zoneinfo import ZoneInfo

import numpy as np

from bayn_research.data.dev_cube import CANONICAL_DEV_CUTOFF
from bayn_research.models.edgar_pead import (
    align_edgar_filings_to_sessions,
    parse_edgar_acceptance_et,
)

SEC_USER_AGENT = "ProomptengLabResearch research@proompteng.ai"
SEC_HISTORY_START = "2013-01-01"
CIK_OVERRIDES = {"MMC": "0000062709", "BLK": "0001364742", "XOM": "0000034088"}
PERIODIC_FORMS = ("10-K", "10-Q")
FACT_FORMS = (*PERIODIC_FORMS, "10-K/A", "10-Q/A")
FORMS_AND_SECTIONS = {
    "10-K": {"business": ("1", r"business"), "risk": ("1a", r"risk factors"), "mda": ("7", r"management")},
    "10-Q": {"risk": ("1a", r"risk factors"), "mda": ("2", r"management")},
}
DIFF_SECTIONS = ("body", "mda", "risk")
TEXT_WORD_BUDGET = {"body": 1800, "mda": 800, "risk": 800, "business": 1000}
FACT_TAGS = {
    "assets": ("Assets",),
    "revenue": ("RevenueFromContractWithCustomerExcludingAssessedTax", "Revenues", "SalesRevenueNet"),
    "cost": ("CostOfRevenue", "CostOfGoodsAndServicesSold", "CostOfGoodsSold"),
    "gross": ("GrossProfit",),
    "income": ("NetIncomeLoss", "ProfitLoss"),
    "cash": (
        "NetCashProvidedByUsedInOperatingActivities",
        "NetCashProvidedByUsedInOperatingActivitiesContinuingOperations",
    ),
}
_ET = ZoneInfo("America/New_York")
_WORDS = re.compile(r"[a-z]{2,}")
_ITEM = re.compile(r"^item\s+(\d+[a-z]?)(?![\w])\s*(?:[.:\u2013\u2014-]\s*)?", re.I)
_BLOCK_TAGS = frozenset(("p", "div", "br", "li", "tr", "td", "th", "h1", "h2", "h3", "h4", "pre", "table"))
_ACC = re.compile(r"\d{10}-\d{2}-\d{6}")
_CIK = re.compile(r"\d{10}")
_PRIMARY = re.compile(r"[A-Za-z0-9_-][A-Za-z0-9_.-]{0,199}")


def _iso(value: str) -> str:
    if not isinstance(value, str) or dt.date.fromisoformat(value).isoformat() != value:
        raise ValueError(f"Expected YYYY-MM-DD, got {value!r}")
    return value


@dataclass(frozen=True)
class Filing:
    symbol: str
    cik: str
    accession: str
    form: str
    filed: str
    accepted: str | None
    period_end: str
    document: str

    def __post_init__(self) -> None:
        if (
            self.form not in PERIODIC_FORMS
            or not _CIK.fullmatch(self.cik)
            or not _ACC.fullmatch(self.accession)
            or not _PRIMARY.fullmatch(self.document)
            or _iso(self.period_end) > _iso(self.filed)
        ):
            raise ValueError(f"Invalid periodic filing: {self.symbol}/{self.accession}")

    @property
    def sec_row(self) -> dict:
        return {"form": self.form, "filingDate": self.filed, "acceptanceDateTime": self.accepted}

    @property
    def archive_url(self) -> str:
        return (
            f"https://www.sec.gov/Archives/edgar/data/{int(self.cik)}/{self.accession.replace('-', '')}/{self.document}"
        )

    def acceptance_key(self) -> tuple[dt.datetime, str]:
        raw = self.accepted or ""
        try:
            if len(raw) == 14 and raw.isdigit():
                stamp = dt.datetime.strptime(raw, "%Y%m%d%H%M%S").replace(tzinfo=_ET)
            else:
                stamp = dt.datetime.fromisoformat(raw.replace("Z", "+00:00"))
                if stamp.tzinfo is None:
                    stamp = stamp.replace(tzinfo=dt.UTC)
                if "T" not in raw:
                    raise ValueError("missing time")
        except ValueError:
            stamp = dt.datetime.combine(dt.date.fromisoformat(self.filed), dt.time.max, _ET)
        return stamp.astimezone(dt.UTC), self.accession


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
            self.concept not in FACT_TAGS
            or _iso(self.end) > _iso(self.filed)
            or (self.concept == "assets") != (self.start is None)
            or (self.start is not None and _iso(self.start) >= self.end)
            or not _ACC.fullmatch(self.accession)
            or not math.isfinite(self.value)
        ):
            raise ValueError(f"Invalid XBRL fact: {self.concept}/{self.accession}")


class SecClient:
    """One rate limiter for submissions, Company Facts, and archive GETs, including retries."""

    def __init__(self, request_clock=None) -> None:
        self._last = request_clock if request_clock is not None else multiprocessing.Value("d", 0.0)

    def read(self, url: str) -> bytes:
        request = Request(url, headers={"User-Agent": SEC_USER_AGENT, "Accept-Encoding": "gzip"})
        limit = 64_000_000
        for attempt in range(3):
            with self._last.get_lock():
                time.sleep(max(0.0, self._last.value + 1 / 6 - time.monotonic()))
                self._last.value = time.monotonic()
            try:
                with urlopen(request, timeout=25) as response:
                    raw = response.read(limit + 1)
                    if response.headers.get("Content-Encoding") == "gzip":
                        with gzip.GzipFile(fileobj=io.BytesIO(raw)) as decoded:
                            raw = decoded.read(limit + 1)
                if len(raw) > limit:
                    raise ValueError(f"SEC response exceeds in-memory limit: {url}")
                return raw
            except HTTPError as exc:
                if exc.code not in (429, 500, 502, 503, 504) or attempt == 2:
                    raise
                retry = exc.headers.get("Retry-After", "")
                delay = int(retry) if retry.isdigit() else 2**attempt
                # Stop rather than repeatedly hammering SEC during a long throttle window.
                if delay > 60:
                    raise
            except (URLError, TimeoutError, ConnectionError, IncompleteRead):
                if attempt == 2:
                    raise
                delay = 2**attempt
            time.sleep(delay)
        raise AssertionError("SEC retry loop exhausted")

    def json(self, url: str) -> dict:
        return json.loads(self.read(url))


def archive_filings(client: SecClient, symbol: str, cik: str, through: str) -> list[Filing]:
    root = "https://data.sec.gov/submissions/"
    record = client.json(f"{root}CIK{cik}.json")["filings"]
    archives = [record["recent"]]
    for page in record["files"]:
        if page["filingFrom"] <= through and page["filingTo"] >= SEC_HISTORY_START:
            name = page["name"]
            if not re.fullmatch(r"CIK\d{10}-submissions-\d+\.json", name):
                raise ValueError(f"Invalid SEC archive name: {name}")
            archives.append(client.json(root + name))
    filings = []
    for archive in archives:
        fields = ("form", "filingDate", "acceptanceDateTime", "reportDate", "accessionNumber", "primaryDocument")
        for form, filed, accepted, end, accession, document in zip(*(archive[key] for key in fields), strict=True):
            if form not in PERIODIC_FORMS or not SEC_HISTORY_START <= filed <= through:
                continue
            if parse_edgar_acceptance_et(accepted, filed)[0] <= through:
                filings.append(Filing(symbol, cik, accession, form, filed, accepted, end, document))
    return filings


def companyfacts_rows(payload: Mapping, through: str) -> list[Fact]:
    """Keep all admitted vintages. The reporting period or frame never releases a fact."""
    gaap = payload["facts"].get("us-gaap", {})
    rows = set()
    for concept, aliases in FACT_TAGS.items():
        for priority, tag in enumerate(aliases):
            for row in gaap.get(tag, {}).get("units", {}).get("USD", []):
                if row.get("form") not in FACT_FORMS or not SEC_HISTORY_START <= row["filed"] <= through:
                    continue
                end = row.get("end")
                start = row.get("start")
                if end is None or (concept == "assets") != (start is None):
                    continue
                if start == end:
                    continue
                rows.add(Fact(concept, start, end, row["filed"], row["accn"], priority, row["val"]))
    return sorted(rows, key=lambda f: (f.filed, f.accession, f.concept, f.end, f.start or "", f.priority, f.value))


def extract_sections(raw: bytes, form: str) -> dict[str, str]:
    """Strip active and hidden HTML. Prefer substantive sections over short TOC matches."""
    from lxml import etree, html

    try:
        document = html.fromstring(raw)
    except etree.ParserError as exc:
        raise ValueError("Cannot parse SEC primary document") from exc
    for el in list(document.iter()):
        tag = el.tag
        if not isinstance(tag, str):
            continue
        style = re.sub(r"\s+", "", el.get("style", "").lower())
        if el.getparent() is not None and (
            tag in ("head", "script", "style", "noscript", "ix:header", "ix:hidden")
            or el.get("hidden") is not None
            or el.get("aria-hidden") == "true"
            or "display:none" in style
            or "visibility:hidden" in style
        ):
            el.drop_tree()

    lines = []
    buf: list[str] = []

    def flush() -> None:
        if buf:
            line = " ".join("".join(buf).split())
            if line:
                lines.append(line)
            buf.clear()

    for event, el in etree.iterwalk(document, events=("start", "end")):
        if el.tag in _BLOCK_TAGS:
            flush()
        value = el.text if event == "start" else el.tail
        if value:
            buf.append(value)
    flush()
    sections = {"body": "\n".join(lines)}
    items = [(i, match) for i, line in enumerate(lines) if (match := _ITEM.match(line))]
    for section, (number, title) in FORMS_AND_SECTIONS[form].items():
        spans = []
        for index, (start, match) in enumerate(items):
            if match[1].lower() != number:
                continue
            heading = lines[start][match.end() :].strip()
            content_start = start + 1
            if not heading and content_start < len(lines):
                heading = lines[content_start]
                content_start += 1
            if not re.match(title, heading, re.I):
                continue
            stop = items[index + 1][0] if index + 1 < len(items) else len(lines)
            body = "\n".join(lines[content_start:stop])
            if len(_WORDS.findall(body.lower())) >= 16:
                spans.append(body)
        if spans:
            sections[section] = max(spans, key=len)
    return sections


def lexical_similarity(left: Counter, right: Counter) -> tuple[float, float]:
    """Pair-local smooth IDF and sublinear TF. No vocabulary fit across time."""
    common = left.keys() & right.keys()
    if not left or not right:
        raise ValueError("Lexical comparisons require two nonempty documents")
    unique_weight = (1.0 + math.log(3.0 / 2.0)) ** 2
    lhs = {word: 1.0 + math.log(count) for word, count in left.items()}
    rhs = {word: 1.0 + math.log(count) for word, count in right.items()}
    ll = math.fsum(tf * tf * (1.0 if word in common else unique_weight) for word, tf in lhs.items())
    rr = math.fsum(tf * tf * (1.0 if word in common else unique_weight) for word, tf in rhs.items())
    cosine = math.fsum(lhs[word] * rhs[word] for word in sorted(common)) / math.sqrt(ll * rr)
    return min(1.0, cosine), len(common) / (len(left) + len(right) - len(common))


def comparison_filings(current: Filing, admitted: Sequence[Filing]) -> dict[str, Filing]:
    """Consecutive comparable periods; Q1 has no 10-Q predecessor for Q4."""
    this_end = dt.date.fromisoformat(current.period_end)
    gaps = [
        ((this_end - dt.date.fromisoformat(filing.period_end)).days, filing)
        for filing in admitted
        if filing.symbol == current.symbol
        and filing.form == current.form
        and filing.acceptance_key() < current.acceptance_key()
    ]
    pairs = {}
    if current.form == "10-Q":
        last = max((f for gap, f in gaps if 60 <= gap <= 125), key=lambda f: f.period_end, default=None)
        if last is not None:
            pairs["qoq"] = last
    last_year = min(
        ((gap, f) for gap, f in gaps if 315 <= gap <= 415),
        key=lambda pair: (abs(pair[0] - 365), pair[1].accession),
        default=None,
    )
    if last_year is not None:
        pairs["yoy"] = last_year[1]
    return pairs


def _sample_text(text: str, words: int) -> str:
    # Preserve beginning, middle, and end rather than treating the first page as the filing.
    tokens = text.split()
    if len(tokens) <= words:
        return text
    width = words // 3
    middle = (len(tokens) - width) // 2
    return " ".join(tokens[:width] + tokens[middle : middle + width] + tokens[-width:])


def _sec_symbol(client: SecClient, symbol: str, ciks: Sequence[str], through: str) -> dict:
    by_acc: dict[str, Filing] = {}
    facts: list[Fact] = []
    errors = []
    for cik in ciks:
        try:
            for filing in archive_filings(client, symbol, cik, through):
                by_acc.setdefault(filing.accession, filing)
        except (OSError, ValueError, KeyError) as exc:
            errors.append(f"submissions {cik}: {exc}")
        try:
            url = f"https://data.sec.gov/api/xbrl/companyfacts/CIK{cik}.json"
            facts.extend(companyfacts_rows(client.json(url), through))
        except (OSError, ValueError, KeyError) as exc:
            errors.append(f"companyfacts {cik}: {exc}")

    docs = []
    history: dict[Filing, dict[str, Counter]] = {}
    for filing in sorted(by_acc.values(), key=Filing.acceptance_key):
        try:
            sections = extract_sections(client.read(filing.archive_url), filing.form)
        except (OSError, ValueError) as exc:
            errors.append(f"filing {filing.accession}: {exc}")
            continue
        counts = {
            key: Counter(_WORDS.findall(value.lower())) for key, value in sections.items() if key in DIFF_SECTIONS
        }
        if sum(counts["body"].values()) < 100:
            errors.append(f"filing {filing.accession}: no substantive body")
            continue
        comparisons = {}
        for mode, baseline in comparison_filings(filing, tuple(history)).items():
            paired = {
                key: lexical_similarity(counts[key], history[baseline][key])
                for key in DIFF_SECTIONS
                if counts.get(key) and history[baseline].get(key)
            }
            comparisons[mode] = {"prior": baseline.accession, "lexical": paired}
        docs.append(
            {
                "filing": asdict(filing),
                "text": {key: _sample_text(value, TEXT_WORD_BUDGET[key]) for key, value in sections.items()},
                "comparisons": comparisons,
            }
        )
        history[filing] = counts
        age_limit = dt.date.fromisoformat(filing.period_end) - dt.timedelta(days=500)
        history = {k: v for k, v in history.items() if dt.date.fromisoformat(k.period_end) >= age_limit}

    return {
        "symbol": symbol,
        "through": through,
        "records": docs,
        "facts": [asdict(f) for f in facts],
        "errors": errors,
        "discovered": len(by_acc),
        "ciks": list(ciks),
    }


_worker_request_clock = None


def _init_sec_worker(clock) -> None:
    global _worker_request_clock
    _worker_request_clock = clock


def _ingest_symbol(symbol: str, ciks: tuple[str, ...], through: str) -> dict:
    if _worker_request_clock is None:
        raise RuntimeError("SEC worker has no shared rate limiter")
    return _sec_symbol(SecClient(_worker_request_clock), symbol, ciks, through)


def prepare_sec_inputs(roster: Mapping[str, Sequence[str]], out: Path, *, through: str = CANONICAL_DEV_CUTOFF) -> None:
    """Galactic-only: write bounded gzip files of dev-qualified, extracted data (no raw HTML)."""
    _iso(through)
    if through > CANONICAL_DEV_CUTOFF:
        raise ValueError("Dev SEC ingestion cannot open the sealed holdout")
    _prepare_sec_inputs(roster, out, through)


def resolve_ciks(client: SecClient, symbols: Sequence[str]) -> dict[str, tuple[str, ...]]:
    mapping = client.json("https://www.sec.gov/files/company_tickers.json")
    by_symbol = {entry["ticker"]: str(entry["cik_str"]).zfill(10) for entry in mapping.values()}
    resolved = {}
    for symbol in symbols:
        lookup = "MRSH" if symbol == "MMC" else symbol
        ciks = tuple(dict.fromkeys(cik for cik in (by_symbol.get(lookup), CIK_OVERRIDES.get(symbol)) if cik))
        if not ciks or not all(_CIK.fullmatch(cik) for cik in ciks):
            raise ValueError(f"No verified CIK for {symbol}")
        resolved[symbol] = ciks
    return resolved


def _prepare_sec_inputs(roster: Mapping[str, Sequence[str]], out: Path, through: str) -> None:
    context = multiprocessing.get_context("spawn")
    request_clock = context.Value("d", 0.0)
    client = SecClient(request_clock)
    symbols = sorted(symbol for group in roster.values() for symbol in group)
    if not symbols or len(set(symbols)) != len(symbols) or any(not re.fullmatch(r"[A-Z.-]+", s) for s in symbols):
        raise ValueError("Invalid SEC roster")
    out.mkdir(parents=True, exist_ok=True)
    budget = 99_000_000

    by_symbol = resolve_ciks(client, symbols)
    existing = {path.name.removesuffix(".json.gz"): path for path in out.glob("*.json.gz")}
    for symbol, path in existing.items():
        prior = _read_json_gz(path)
        if symbol not in symbols or prior["symbol"] != symbol or prior["through"] != through:
            raise ValueError(f"SEC cache cannot be resumed for a different roster/cutoff: {path.name}")
    pending = [s for s in symbols if s not in existing]
    consumed = sum(path.stat().st_size for path in existing.values())
    with ProcessPoolExecutor(
        max_workers=12, mp_context=context, initializer=_init_sec_worker, initargs=(request_clock,)
    ) as pool:
        for future in as_completed(
            pool.submit(_ingest_symbol, symbol, by_symbol[symbol], through) for symbol in pending
        ):
            data = future.result()
            blob = gzip.compress(json.dumps(data, allow_nan=False, separators=(",", ":")).encode(), mtime=0)
            consumed += len(blob)
            if consumed >= budget:
                raise ValueError("SEC compact cache exceeds its byte budget")
            path = out / f"{data['symbol']}.json.gz"
            temporary = path.with_suffix(".partial")
            temporary.write_bytes(blob)
            temporary.rename(path)
            print(
                data["symbol"],
                len(data["records"]),
                data["discovered"],
                len(data["facts"]),
                len(data["errors"]),
                flush=True,
            )


def _calendar(dates: Sequence[str]) -> tuple[str, ...]:
    clean = tuple(_iso(date) for date in dates)
    if not clean or any(a >= b for a, b in pairwise(clean)):
        raise ValueError("Expected a nonempty strictly increasing session calendar")
    return clean


def align_filing_sessions(
    dates: Sequence[str],
    filings: Sequence[Filing],
    close_cutoffs: Mapping[str, tuple[int, int]] | None = None,
) -> dict[str, int]:
    """Preserve accession identities when using ALPHA-15's session alignment.

    -1 denotes observed pre-sample history, not a signal opened on the first session.
    A filing outside the end of the supplied calendar has no aligned index.
    """
    dates = _calendar(dates)
    aligned = {}
    for filing in filings:
        if filing.accession in aligned:
            raise ValueError(f"Duplicate accession: {filing.accession}")
        day, after = parse_edgar_acceptance_et(
            filing.accepted,
            filing.filed,
            session_close_cutoffs_et=close_cutoffs,
            use_default_early_closes=close_cutoffs is None,
        )
        guess = bisect_right(dates, day) if after else bisect_left(dates, day)
        if guess == len(dates):
            continue
        # Only the preceding, current, and following sessions are needed for a single event.
        left = max(0, guess - 1)
        panel = align_edgar_filings_to_sessions(
            dates[left : guess + 1],
            (filing.symbol,),
            {filing.symbol: (filing.sec_row,)},
            session_close_cutoffs_et=close_cutoffs,
            use_default_early_closes=close_cutoffs is None,
            cutoff_date=dates[-1],
        )
        rows = np.flatnonzero(panel.is_10qk[:, 0])
        # Keep the raw filing date bound as well as the precise acceptance cutoff.
        # This makes a replay ending today agree with a longer replay.
        filing_day = bisect_left(dates, filing.filed) if filing.filed >= dates[0] else -1
        if len(rows):
            aligned[filing.accession] = max(left + int(rows[0]), filing_day)
        elif panel.episode_dates_by_symbol[filing.symbol]:
            aligned[filing.accession] = filing_day
    return aligned


def _days(end: str, start: str) -> int:
    return (dt.date.fromisoformat(end) - dt.date.fromisoformat(start)).days


def _quarter(values: Mapping[tuple[str, str], float], end: str) -> float:
    direct = [val for (start, stop), val in values.items() if stop == end and 60 <= _days(end, start) <= 120]
    if direct:
        return direct[0] if len(direct) == 1 else math.nan
    inferred = []
    for (start, stop), val in values.items():
        if stop != end or not 140 <= _days(end, start) <= 400:
            continue
        inferred.extend(
            val - old for (beg, prev), old in values.items() if beg == start and 60 <= _days(end, prev) <= 120
        )
    return inferred[0] if len(inferred) == 1 else math.nan


def _quality_snapshot(
    known: Mapping[str, Mapping[tuple[str | None, str], float]],
    *,
    seasonal_on_assets: bool = False,
) -> tuple[str, tuple[float, float, float, float]] | None:
    assets = {end: value for (_, end), value in known["assets"].items() if value > 0}
    if not assets:
        return None
    end = max(assets)
    a = assets[end]
    flows = {
        k: {(start, stop): v for (start, stop), v in known[k].items() if start is not None}
        for k in FACT_TAGS
        if k != "assets"
    }
    q = {k: _quarter(v, end) for k, v in flows.items()}
    gross = q["revenue"] - q["cost"]
    if not math.isfinite(gross):
        gross = q["gross"]
    accrual = (q["income"] - q["cash"]) / a
    # Delta-ROA is sequential fiscal-quarter improvement. SUE uses seasonal net income
    # differences (not analyst forecasts), scaled by earlier seasonal differences.
    ends = sorted({stop for _, stop in flows["income"]} & assets.keys())
    income = {stop: _quarter(flows["income"], stop) for stop in ends}
    prior = max((stop for stop in ends if 60 <= _days(end, stop) <= 120), default=None)
    delta = q["income"] / a - income[prior] / assets[prior] if prior is not None else math.nan
    level = {stop: val / assets[stop] for stop, val in income.items()} if seasonal_on_assets else income
    seasonal = {}
    for i, stop in enumerate(ends):
        comparisons = [p for p in ends[:i] if 330 <= _days(stop, p) <= 400]
        if comparisons:
            last_year = min(comparisons, key=lambda p: (abs(_days(stop, p) - 365), p))
            seasonal[stop] = level[stop] - level[last_year]
    prior_surprises = [seasonal[s] for s in ends if s < end and math.isfinite(seasonal.get(s, math.nan))][-8:]
    scale = float(np.std(prior_surprises, ddof=1)) if len(prior_surprises) >= 4 else math.nan
    sue = seasonal.get(end, math.nan) / scale if scale > 0 else math.nan
    return end, (gross / a, accrual, delta, sue)


def align_xbrl_quality(dates: Sequence[str], facts: Sequence[Fact], *, seasonal_on_assets: bool = False) -> np.ndarray:
    """Return (T, 4) gross profitability, accruals, sequential ΔROA, and seasonal SUE.

    Filed is date-only: a fact is first usable on a trading session strictly after
    that date. A same-day conflict at the preferred concept priority stays missing.
    Use seasonal_on_assets for surprises in quarterly ROA rather than net income.
    """
    dates = _calendar(dates)
    known: dict[str, dict[tuple[str | None, str], float]] = {key: {} for key in FACT_TAGS}
    by_day: dict[str, list[Fact]] = {}
    for f in facts:
        if f.filed < dates[-1]:
            by_day.setdefault(f.filed, []).append(f)
    output = np.full((len(dates), 4), np.nan)
    events = iter(sorted(by_day.items()))
    pending = next(events, None)
    snapshot = None
    for t, date in enumerate(dates):
        changed = False
        while pending is not None and pending[0] < date:
            _, batch = pending
            revisions: dict[tuple[str, str | None, str], list[Fact]] = {}
            for fact in batch:
                revisions.setdefault((fact.concept, fact.start, fact.end), []).append(fact)
            for (concept, start, end), group in revisions.items():
                priority = min(f.priority for f in group)
                choices = {f.value for f in group if f.priority == priority}
                if len(choices) == 1:
                    known[concept][start, end] = choices.pop()
                else:
                    known[concept].pop((start, end), None)
            changed = True
            pending = next(events, None)
        if changed:
            snapshot = _quality_snapshot(known, seasonal_on_assets=seasonal_on_assets)
        if snapshot is not None and _days(date, snapshot[0]) <= 183:
            output[t] = snapshot[1]
    return output


FINBERT_MODEL = "ProsusAI/finbert"
FINBERT_REVISION = "4556d13015211d73dccd3fdd39d39232506f3e43"  # Hub snapshot 2023-05-23.
FINBERT_SEQUENCE = 256
FINBERT_BATCH = 32


@dataclass(frozen=True)
class Encoding:
    vector: np.ndarray
    sentiment: float


def encode_finbert(
    texts: Mapping[tuple[str, str, str], str],
    *,
    device: str,
) -> tuple[dict[tuple[str, str, str], Encoding], dict]:
    """Frozen FinBERT, document-local token chunks, masked mean, P(pos)-P(neg)."""
    import torch
    from transformers import AutoModelForSequenceClassification, AutoTokenizer

    if device not in ("cpu", "cuda"):
        raise ValueError("FinBERT device must be cpu or cuda")
    tokenizer = AutoTokenizer.from_pretrained(FINBERT_MODEL, revision=FINBERT_REVISION)
    model = (
        AutoModelForSequenceClassification.from_pretrained(
            FINBERT_MODEL,
            revision=FINBERT_REVISION,
            use_safetensors=False,
            dtype=torch.float16 if device == "cuda" else torch.float32,
            attn_implementation="sdpa",
        )
        .to(device)
        .eval()
    )
    labels = {label.lower(): int(i) for i, label in model.config.id2label.items()}
    content = FINBERT_SEQUENCE - 2
    totals: dict[tuple[str, str, str], list] = {}
    batch = []
    chunks = 0
    tokens = 0
    elapsed_inference = 0.0
    start = time.perf_counter()

    @torch.inference_mode()
    def run_batch() -> None:
        nonlocal elapsed_inference
        ids = np.full((FINBERT_BATCH, FINBERT_SEQUENCE), tokenizer.pad_token_id, dtype=np.int64)
        attention = np.zeros_like(ids)
        pooling = np.zeros_like(ids, dtype=bool)
        for i, (_, fragment) in enumerate(batch):
            end = 1 + len(fragment)
            ids[i, 0], ids[i, 1:end], ids[i, end] = tokenizer.cls_token_id, fragment, tokenizer.sep_token_id
            attention[i, : end + 1] = 1
            pooling[i, 1:end] = True
        # Identically shaped launches, including the final batch, keep prefix encodings stable.
        mask = torch.as_tensor(pooling, device=device)[..., None]
        inference = time.perf_counter()
        output = model.bert(
            torch.as_tensor(ids, device=device),
            attention_mask=torch.as_tensor(attention, device=device),
        )
        vectors = (output.last_hidden_state.float() * mask).sum(1).cpu().numpy()
        probabilities = model.classifier(output.pooler_output).float().softmax(-1)
        sentiments = (probabilities[:, labels["positive"]] - probabilities[:, labels["negative"]]).cpu().numpy()
        elapsed_inference += time.perf_counter() - inference
        for (key, fragment), vector, sentiment in zip(
            batch, vectors[: len(batch)], sentiments[: len(batch)], strict=True
        ):
            state = totals.setdefault(key, [np.zeros(vector.shape, dtype=np.float64), 0.0, 0])
            state[0] += vector
            state[1] += float(sentiment) * len(fragment)
            state[2] += len(fragment)
        batch.clear()

    keys = list(texts)
    for offset in range(0, len(keys), 128):
        subset = keys[offset : offset + 128]
        encoded = tokenizer([texts[key] for key in subset], add_special_tokens=False, verbose=False)["input_ids"]
        for key, ids in zip(subset, encoded, strict=True):
            if not ids:
                raise ValueError(f"Empty FinBERT tokenization: {key}")
            # Sample evenly spaced complete token chunks. Never pad/truncate at a corpus-dependent length.
            starts = np.linspace(0, max(0, len(ids) - content), min(3, math.ceil(len(ids) / content)), dtype=int)
            for ix in starts:
                fragment = ids[ix : ix + content]
                batch.append((key, fragment))
                chunks += 1
                tokens += len(fragment)
                if len(batch) == FINBERT_BATCH:
                    run_batch()
    if batch:
        run_batch()
    output = {
        key: Encoding((vector / np.linalg.norm(vector)).astype(np.float32), sentiment / n)
        for key, (vector, sentiment, n) in totals.items()
    }
    if any(not np.isfinite(v.vector).all() or not math.isfinite(v.sentiment) for v in output.values()):
        raise ValueError("Nonfinite FinBERT output")
    elapsed = time.perf_counter() - start
    return output, {
        "model": FINBERT_MODEL,
        "revision": FINBERT_REVISION,
        "device": device,
        "sections": len(texts),
        "chunks": chunks,
        "tokens": tokens,
        "seconds": elapsed,
        "chunks_per_second": chunks / elapsed,
        "tokens_per_second": tokens / elapsed,
        "inference_seconds": elapsed_inference,
    }


@dataclass(frozen=True)
class FilingText:
    filing: Filing
    text: dict[str, str]
    comparisons: dict


def _filing_similarity(
    record: FilingText,
    encoded: Mapping[tuple[str, str, str], Encoding] | None,
    sections: Sequence[str],
) -> tuple[float, float, float, float]:
    modes = []
    f = record.filing
    for comparison in record.comparisons.values():
        paired = []
        for section, (tfidf, jaccard) in comparison["lexical"].items():
            if section not in sections:
                continue
            cosine, sentiment = math.nan, math.nan
            if encoded is not None:
                current = encoded[f.symbol, f.accession, section]
                past = encoded[f.symbol, comparison["prior"], section]
                cosine, sentiment = float(current.vector @ past.vector), current.sentiment - past.sentiment
            paired.append((tfidf, jaccard, cosine, sentiment))
        # Per-comparison means weight QoQ and YoY equally when their section coverage differs.
        if paired:
            modes.append(np.mean(paired, axis=0))
    return tuple(np.mean(modes, axis=0)) if modes else (math.nan,) * 4


def _event_features(
    records: Sequence[FilingText],
    aligned: Mapping[str, int],
    encoded: Mapping[tuple[str, str, str], Encoding] | None,
    dense_diffs: Mapping[str, tuple[float, float]] | None = None,
) -> list[tuple[int, tuple[float, float, float, float]]]:
    filings = {r.filing.accession: r.filing for r in records}
    events = []
    for record in sorted(records, key=lambda r: r.filing.acceptance_key()):
        f = record.filing
        t = aligned.get(f.accession, -1)
        if t < 0:
            continue
        for comparison in record.comparisons.values():
            older = comparison["prior"]
            if older not in aligned or aligned[older] > t or filings[older].acceptance_key() >= f.acceptance_key():
                raise ValueError(f"Comparison precedes availability of {older} for {f.accession}")
        value = _filing_similarity(record, encoded, ("mda", "risk") if encoded is None else DIFF_SECTIONS)
        if dense_diffs is not None and f.accession in dense_diffs:
            value = (*value[:2], *dense_diffs[f.accession])
        events.append((t, value))
    return sorted(events, key=lambda event: event[0])


def hold_filing_signals(
    n_sessions: int, events: Sequence[tuple[int, tuple[float, float, float, float]]], hold: int
) -> np.ndarray:
    """The most recently released filing replaces, rather than stacks on, an older episode."""
    if hold <= 0:
        raise ValueError("Filing hold must be positive")
    out = np.full((n_sessions, 4), np.nan)
    for i, (start, value) in enumerate(events):
        next_start = events[i + 1][0] if i + 1 < len(events) else n_sessions
        if not 0 <= start <= next_start <= n_sessions:
            raise ValueError("Filing events must be sorted on the trading calendar")
        out[start : min(next_start, start + hold)] = value
    return out


def _description_states(
    dates: Sequence[str],
    symbols: Sequence[str],
    filings: Sequence[Filing],
    aligned: Mapping[str, int],
    available: Collection[tuple[str, str]],
) -> tuple[np.ndarray, list[tuple[str, str]]]:
    dates = _calendar(dates)
    by_symbol: dict[str, list[Filing]] = {s: [] for s in symbols}
    for f in filings:
        if f.form == "10-K" and f.accession in aligned:
            by_symbol[f.symbol].append(f)
    keys = []
    states = np.zeros((len(dates), len(symbols)), dtype=np.int32)
    for i, symbol in enumerate(symbols):
        events = sorted(by_symbol[symbol], key=lambda f: (aligned[f.accession], f.acceptance_key()))
        for j, filing in enumerate(events):
            key = (symbol, filing.accession)
            if key not in available:
                continue
            start = max(0, aligned[filing.accession])
            next_event = max(0, aligned[events[j + 1].accession]) if j + 1 < len(events) else len(dates)
            accepted, _ = parse_edgar_acceptance_et(filing.accepted, filing.filed)
            expires = (dt.date.fromisoformat(accepted) + dt.timedelta(days=550)).isoformat()
            stop = min(next_event, bisect_left(dates, expires))
            if start < stop:
                keys.append(key)
                states[start:stop, i] = len(keys)
    return states, keys


def description_history(
    dates: Sequence[str],
    symbols: Sequence[str],
    filings: Sequence[Filing],
    aligned: Mapping[str, int],
    vectors: Mapping[tuple[str, str], np.ndarray],
) -> tuple[np.ndarray, np.ndarray]:
    """Index the most recent aligned 10-K description at each close. Zero means unavailable."""
    states, keys = _description_states(dates, symbols, filings, aligned, vectors)
    dimension = next(iter(vectors.values())).size if vectors else 1
    embeddings = [np.zeros(dimension, dtype=np.float32)]
    for key in keys:
        vector = vectors[key]
        norm = np.linalg.norm(vector)
        if vector.shape != (dimension,) or not math.isfinite(norm) or norm <= 0:
            raise ValueError(f"Invalid document embedding: {key[1]}")
        embeddings.append(np.asarray(vector / norm, dtype=np.float32))
    return states, np.stack(embeddings)


def mutual_top_k(similarity: np.ndarray, sectors: Sequence[str], k: int) -> np.ndarray:
    """A symmetric cross-GICS graph with at most K neighbors per stock, no self edges."""
    n = len(sectors)
    if similarity.shape != (n, n) or k <= 0:
        raise ValueError("TNIC requires a square similarity matrix and positive K")
    sectors = np.asarray(sectors)
    admissible = (sectors[:, None] != sectors[None, :]) & (similarity > 0)
    pair_cosine = (similarity + similarity.T) * 0.5
    # Stable symbol-order tie break, followed by reciprocal neighbor truncation.
    ordered = np.argsort(-np.where(admissible, pair_cosine, 0), axis=1, kind="stable")[:, :k]
    neighbors = np.zeros((n, n), dtype=bool)
    np.put_along_axis(neighbors, ordered, True, axis=1)
    return np.where(neighbors & neighbors.T & admissible & admissible.T, pair_cosine, 0)


def trailing_returns(closes: np.ndarray, horizon: int) -> np.ndarray:
    if closes.ndim != 2 or horizon <= 0:
        raise ValueError("Expected a (time, asset) closing-price panel and positive horizon")
    valid = np.isfinite(closes) & (closes > 0)
    out = np.full(closes.shape, np.nan)
    missing = np.vstack((np.zeros(closes.shape[1], dtype=np.int64), (~valid).cumsum(axis=0)))
    if len(closes) > horizon:
        contiguous = missing[horizon + 1 :] == missing[: -horizon - 1]
        np.divide(closes[horizon:], closes[:-horizon], out=out[horizon:], where=contiguous)
        out[horizon:] -= 1.0
    return out


def _graph_changes(states: np.ndarray) -> np.ndarray:
    return np.r_[0, np.flatnonzero(np.any(states[1:] != states[:-1], axis=1)) + 1, len(states)]


def _peer_returns(graph: np.ndarray, returns: np.ndarray) -> np.ndarray:
    valid = np.isfinite(returns)
    denominator = np.einsum("tj,ij->ti", valid.astype(np.float64), graph, optimize=False)
    weighted = np.einsum("tj,ij->ti", np.where(valid, returns, 0.0), graph, optimize=False)
    peer = np.divide(weighted, denominator, out=np.full_like(returns, np.nan), where=denominator > 0)
    return peer - returns


def lexical_tnic_momentum(
    states: np.ndarray, texts: Sequence[str], sectors: Sequence[str], closes: np.ndarray, *, k: int = 8
) -> tuple[dict[int, np.ndarray], tuple[str, ...], dict]:
    """Sparse TF-IDF cosine on the current filing cross section, not on the full history."""
    from scipy.sparse import csr_matrix

    counts = [Counter(_WORDS.findall(text.lower())) for text in texts]
    # A sorted column index stores counts only. IDF and normalization use no inactive documents.
    vocabulary = {word: i for i, word in enumerate(sorted(set().union(*counts)))}
    indices, tf, pointers = [], [], [0, 0]  # row zero is the missing-description sentinel
    for doc in counts:
        indices.extend(vocabulary[word] for word in sorted(doc))
        tf.extend(1.0 + math.log(doc[word]) for word in sorted(doc))
        pointers.append(len(indices))
    bank = csr_matrix((tf, indices, pointers), shape=(1 + len(texts), len(vocabulary)))
    trailing = {h: trailing_returns(closes, h) for h in (21, 63)}
    scores = {h: np.full_like(closes, np.nan) for h in trailing}
    hashes = []
    changes = _graph_changes(states)
    covered_days = np.zeros(len(sectors), dtype=int)
    for start, stop in pairwise(changes):
        active = bank[states[start]]
        sizes = np.diff(active.indptr)
        df = np.bincount(active.indices, minlength=bank.shape[1])
        active.data *= 1.0 + np.log((1 + np.count_nonzero(sizes)) / (1 + df[active.indices]))
        norm = np.sqrt(np.asarray(active.power(2).sum(axis=1)).ravel())
        active.data /= np.repeat(norm, sizes)
        graph = mutual_top_k((active @ active.T).toarray(), sectors, k)
        covered_days += (stop - start) * np.any(graph > 0, axis=1)
        hashes.extend([hashlib.sha256(graph.tobytes()).hexdigest()] * (stop - start))
        for h, returns in trailing.items():
            scores[h][start:stop] = _peer_returns(graph, returns[start:stop])
    return (
        scores,
        tuple(hashes),
        {
            "snapshots": len(changes) - 1,
            "assets": len(sectors),
            "active_descriptions": len(texts),
            "stock_days_with_peers": int(covered_days.sum()),
            "stocks_with_peers": int(np.count_nonzero(covered_days)),
        },
    )


def tnic_momentum(
    states: np.ndarray,
    vectors: np.ndarray,
    sectors: Sequence[str],
    closes: np.ndarray,
    *,
    device: str = "cpu",
    k: int = 8,
    benchmark: bool = False,
) -> tuple[dict[int, np.ndarray], tuple[str, ...], dict]:
    """Use only eligible product peers' observed trailing returns, less own return."""
    if states.shape != closes.shape or states.shape[1] != len(sectors) or device not in ("cpu", "cuda"):
        raise ValueError("TNIC axes or device do not match")
    if np.any(states < 0) or np.any(states >= len(vectors)) or np.any(vectors[0] != 0):
        raise ValueError("Invalid TNIC embedding state")
    lookbacks = (21, 63)
    returns = {h: trailing_returns(closes, h) for h in lookbacks}
    out = {h: np.full(closes.shape, np.nan) for h in lookbacks}
    graph_digests: list[str] = []
    changes = _graph_changes(states)
    gpu_sec = cpu_sec = max_error = 0.0
    if device == "cuda":
        import torch

        bank = torch.as_tensor(vectors, device="cuda")
    width = 16
    for offset in range(0, len(changes) - 1, width):
        sessions = changes[offset : offset + width]
        sessions = sessions[sessions < len(states)]
        padded = np.pad(states[sessions], ((0, width - len(sessions)), (0, 0)))
        if device == "cpu" or benchmark:
            rows = vectors[padded]
            start = time.perf_counter()
            expected = rows @ rows.swapaxes(1, 2)
            cpu_sec += time.perf_counter() - start
        if device == "cuda":
            dense = bank[torch.as_tensor(padded, device="cuda", dtype=torch.long)]
            torch.cuda.synchronize()
            start = time.perf_counter()
            similarities = torch.bmm(dense, dense.transpose(1, 2)).cpu().numpy()
            gpu_sec += time.perf_counter() - start
            if benchmark:
                max_error = max(max_error, float(np.max(np.abs(similarities - expected))))
        else:
            similarities = expected
        for i, t in enumerate(sessions):
            graph = mutual_top_k(similarities[i], sectors, k)
            stop = int(changes[offset + i + 1])
            graph_digests.extend([hashlib.sha256(graph.tobytes()).hexdigest()] * (stop - t))
            for h, trailing in returns.items():
                out[h][t:stop] = _peer_returns(graph, trailing[t:stop])
    if benchmark and max_error > 2e-5:
        raise ValueError(f"TNIC GPU/CPU cosine parity failed: {max_error}")
    return (
        out,
        tuple(graph_digests),
        {
            "snapshots": len(changes) - 1,
            "assets": states.shape[1],
            "dimensions": vectors.shape[1],
            "cpu_seconds": cpu_sec if device == "cpu" or benchmark else None,
            "gpu_seconds": gpu_sec if device == "cuda" else None,
            "speedup": cpu_sec / gpu_sec if device == "cuda" and benchmark else None,
            "max_abs_error": max_error if device == "cuda" and benchmark else None,
        },
    )


def _rank(values: np.ndarray) -> np.ndarray:
    """Centered cross-sectional percentile ranks; ties never create a directional bet."""
    ranked = np.full(values.shape, np.nan)
    for t, row in enumerate(values):
        good = np.flatnonzero(np.isfinite(row))
        if not len(good):
            continue
        _, inverse, count = np.unique(row[good], return_inverse=True, return_counts=True)
        centered = (count.cumsum() - 0.5 * count) / len(good) - 0.5
        ranked[t, good] = centered[inverse]
    return ranked


def _sector_directions(scores: np.ndarray, eligible: np.ndarray, sector_ids: np.ndarray) -> np.ndarray:
    directions = np.zeros(scores.shape)
    for sector in np.unique(sector_ids[eligible]):
        members = np.flatnonzero(eligible & (sector_ids == sector))
        if len(members) < 2:
            continue
        low, high = np.quantile(scores[members], (1 / 3, 2 / 3))
        if low < high:
            directions[members[scores[members] <= low]] = -1.0
            directions[members[scores[members] >= high]] = 1.0
    return directions


def inverse_vol_neutral(
    directions: np.ndarray,
    gk20: np.ndarray,
    loadings: np.ndarray,
    sector_ids: np.ndarray,
    *,
    cap: float = 0.05,
) -> np.ndarray:
    """Closest equal-risk directional aim in GK20 risk coordinates under linear neutrality.

    Equality constraints can make exact per-name risk equality infeasible. Project the
    signed unit-risk aim, never an equal-notional aim, and remove any sign reversals.
    """
    out = np.zeros_like(directions, dtype=np.float64)
    active = (directions != 0) & np.isfinite(gk20) & (gk20 > 0) & np.isfinite(loadings).all(axis=1)
    while np.count_nonzero(active) >= 2:
        sigma = gk20[active]
        side = directions[active]
        sector = sector_ids[active]
        exposure = np.column_stack((sector[:, None] == np.unique(sector), loadings[active]))
        # F'w = 0 is (F / sigma)'r = 0 for risk units r=w*sigma.
        u, s, _ = np.linalg.svd(exposure / sigma[:, None], full_matrices=False)
        basis = u[:, s > s[0] * 1e-12]
        risk = side - basis @ (basis.T @ side)
        wrong = risk * side <= 1e-10
        if np.any(wrong):
            active[np.flatnonzero(active)[wrong]] = False
            continue
        projected = risk / sigma
        projected *= min(1.0 / np.sum(np.abs(projected)), cap / np.max(np.abs(projected)))
        if np.max(np.abs(projected @ exposure)) > 1e-10:
            raise ValueError("Neutrality projection failed")
        out[active] = projected
        break
    return out


def build_portfolio(
    scores: np.ndarray,
    gk20: np.ndarray,
    loadings: np.ndarray,
    sector_ids: np.ndarray,
    *,
    cadence: int,
    phase: int,
    text_vintage: np.ndarray | None = None,
    allowed: np.ndarray | None = None,
) -> tuple[np.ndarray, np.ndarray]:
    """Review one phase, force expired/invalid exits, then execute one session later at close."""
    from bayn_research.models.edgar_pead import blend_and_rebalance_weights

    if cadence < 1 or not 0 <= phase < cadence:
        raise ValueError("Invalid rebalance cadence/phase")
    if scores.shape != gk20.shape or loadings.shape[:2] != scores.shape or sector_ids.shape != (scores.shape[1],):
        raise ValueError("Portfolio axes do not match")
    n, a = scores.shape
    eligible = np.isfinite(scores) & np.isfinite(gk20) & (gk20 > 0) & np.isfinite(loadings).all(axis=2)
    if allowed is not None:
        eligible &= allowed
    directions = np.zeros(a)
    current = np.zeros(a)
    targets = np.zeros((n, a))
    trades = np.zeros(n, dtype=bool)
    vintages = None
    for t in range(n - 1):
        if t % cadence == phase:
            directions = _sector_directions(scores[t], eligible[t], sector_ids)
            vintages = text_vintage[t] if text_vintage is not None else None
            review = True
        else:
            survived = eligible[t] if vintages is None else eligible[t] & (vintages == text_vintage[t])
            exits = (directions != 0) & ~survived
            directions[exits] = 0.0
            review = bool(exits.any())
        if review:
            current = inverse_vol_neutral(directions, gk20[t], loadings[t], sector_ids)
            trades[t + 1] = True
        targets[t + 1] = current
    return blend_and_rebalance_weights(targets, exit_zero_targets=True, re_neutralize_dollar=False), trades


COSTS = (2, 5, 10, 15, 25)
BORROW = 0.005
DEV_FIRST = "2016-01-04"
DEV_SESSIONS = 2012
HOLDOUT_FIRST = "2024-01-02"
HOLDOUT_LAST = "2026-11-25"
HOLDOUT_SESSIONS = 729
PCA_WINDOW = 126
PCA_FACTORS = 3
HORIZONS = (21, 63, 126)
CPCV = {"n_groups": 6, "k_test_groups": 3, "purge_sessions": 20, "embargo_sessions": 5}
DEV_MIN = {5: 1.0, 10: 0.85}
HOLDOUT_MIN = {5: 1.10, 10: 1.00}
HOLDOUT_BASELINE = {5: 1.924, 10: 1.471}
# Canonical symbol-to-GICS map from the verified SIP manifest, including MMC.
ROSTER_SHA256 = "3409f8ed59783456ee48a00b2c3cbecbb0f5c76dc286560419080413a0de147c"


@dataclass(frozen=True)
class Market:
    dates: tuple[str, ...]
    symbols: tuple[str, ...]
    sectors: tuple[str, ...]
    ohlc: np.ndarray
    baselines: dict[int, np.ndarray]
    early_closes: dict[str, tuple[int, int]]


@dataclass(frozen=True)
class SecInputs:
    records: dict[str, tuple[FilingText, ...]]
    facts: dict[str, tuple[Fact, ...]]
    coverage: dict


def _read_json_gz(path: Path) -> dict:
    with gzip.open(path, "rt", encoding="utf-8") as handle:
        return json.load(handle)


def load_market(path: Path, *, sealed: bool = False) -> Market:
    raw = _read_json_gz(path)
    dates = _calendar(raw["dates"])
    end = HOLDOUT_LAST if sealed else CANONICAL_DEV_CUTOFF
    expected = DEV_SESSIONS + (HOLDOUT_SESSIONS if sealed else 0)
    if (dates[0], dates[-1], len(dates)) != (DEV_FIRST, end, expected):
        raise ValueError(f"Unexpected {'sealed' if sealed else 'dev-only'} SIP calendar")
    if sealed and (dates[DEV_SESSIONS - 1], dates[DEV_SESSIONS]) != (CANONICAL_DEV_CUTOFF, HOLDOUT_FIRST):
        raise ValueError("Holdout calendar boundary differs from the registered split")
    symbols, sectors = tuple(raw["symbols"]), tuple(raw["sectors"])
    if (
        len(set(symbols)) != 138
        or tuple(sorted(set(symbols))) != symbols
        or len(sectors) != 138
        or _sha(dict(zip(symbols, sectors, strict=True))) != ROSTER_SHA256
    ):
        raise ValueError("Expected the verified 138-stock GICS roster, with no ETF legs")
    ohlc = np.asarray([[bar if bar is not None else [np.nan] * 4 for bar in row] for row in raw["ohlc"]])
    if ohlc.shape != (len(dates), len(symbols), 4):
        raise ValueError("SIP OHLC dimensions disagree with calendar/roster")
    valid = np.isfinite(ohlc)
    bars = ohlc[valid.all(axis=2)]
    if (
        np.any(valid.any(axis=2) != valid.all(axis=2))
        or np.any(bars <= 0)
        or np.any(bars[:, 1] < np.maximum(bars[:, 0], bars[:, 3]))
        or np.any(bars[:, 2] > np.minimum(bars[:, 0], bars[:, 3]))
    ):
        raise ValueError("Invalid SIP OHLC")
    reference = {bp: np.asarray(raw["baselines"][str(bp)], dtype=np.float64) for bp in DEV_MIN}
    if any(a.shape != (len(dates), 2) or not np.isfinite(a).all() for a in reference.values()):
        raise ValueError("B0 and Macro V3 must have exact-date finite returns at both costs")
    early = {}
    for date, minutes in zip(dates, raw["minutes"], strict=True):
        if minutes not in (210, 390):
            raise ValueError(f"Unexpected regular NYSE session minutes on {date}")
        if minutes == 210:
            early[date] = (13, 0)
    return Market(dates, symbols, sectors, ohlc, reference, early)


def load_sec_inputs(directory: Path, symbols: Sequence[str], *, through: str = CANONICAL_DEV_CUTOFF) -> SecInputs:
    records, facts = {}, {}
    discovered, errors, by_form, by_section, by_pair = 0, {}, Counter(), Counter(), Counter()
    ciks = {}
    if sum(p.stat().st_size for p in directory.glob("*.json.gz")) >= 100_000_000:
        raise ValueError("SEC compact cache exceeds its byte budget")
    for symbol in symbols:
        data = _read_json_gz(directory / f"{symbol}.json.gz")
        if data["symbol"] != symbol or data["through"] != through:
            raise ValueError(f"SEC roster/cutoff mismatch for {symbol}")
        ciks[symbol] = data["ciks"]
        docs = []
        for row in data["records"]:
            f = Filing(**row["filing"])
            if f.symbol != symbol or f.filed > through or parse_edgar_acceptance_et(f.accepted, f.filed)[0] > through:
                raise ValueError(f"SEC filing outside its admitted roster or date range: {f.accession}")
            text = row["text"]
            if not text.get("body") or not set(text) <= {*DIFF_SECTIONS, "business"}:
                raise ValueError(f"Missing or unknown extracted section for {f.accession}")
            docs.append(FilingText(f, text, row["comparisons"]))
            by_form[f.form] += 1
            by_section.update(f"{f.form}:{key}" for key in text)
            by_pair.update(f"{f.form}:{kind}" for kind in row["comparisons"])
        rows = tuple(Fact(**f) for f in data["facts"])
        if any(f.filed > through for f in rows):
            raise ValueError(f"XBRL filed date after cutoff for {symbol}")
        records[symbol], facts[symbol] = tuple(docs), rows
        discovered += data["discovered"]
        if data["errors"]:
            errors[symbol] = data["errors"]
    coverage = {
        "discovered_filings": discovered,
        "filings_by_form": dict(by_form),
        "sections": dict(by_section),
        "comparisons": dict(by_pair),
        "symbols_with_filings": sum(bool(v) for v in records.values()),
        "symbols_with_facts": sum(bool(v) for v in facts.values()),
        "facts": sum(map(len, facts.values())),
        "resolved_ciks": {s: ciks[s] for s in CIK_OVERRIDES if s in ciks},
        "errors": errors,
    }
    return SecInputs(records, facts, coverage)


def _encode_sec(sec: SecInputs, device: str) -> tuple[dict[tuple[str, str, str], Encoding], dict]:
    return encode_finbert(
        {
            (symbol, doc.filing.accession, name): text
            for symbol, docs in sec.records.items()
            for doc in docs
            for name, text in doc.text.items()
        },
        device=device,
    )


@dataclass(frozen=True)
class Features:
    events: tuple[list[tuple[int, tuple[float, float, float, float]]], ...]
    quality: np.ndarray
    tnic: dict[int, np.ndarray]
    graph_hashes: tuple[str, ...]
    gk20: np.ndarray
    loadings: np.ndarray
    returns: np.ndarray
    closes: np.ndarray
    allowed: np.ndarray
    text_alignment: dict[str, int]
    tnic_telemetry: dict


def build_features(
    market: Market,
    sec: SecInputs,
    encodings: Mapping[tuple[str, str, str], Encoding] | None,
    *,
    device: str = "cpu",
    excluded: Sequence[str] = (),
    benchmark: bool = False,
    dense_diffs: Mapping[str, tuple[float, float]] | None = None,
) -> Features:
    from bayn_research.kernels.gpu_ops import garman_klass_vol
    from bayn_research.models.edgar_pead import rolling_pca_residuals_fast

    dates, symbols = market.dates, market.symbols
    active = set(symbols) - set(excluded)
    ohlc = market.ohlc.copy()
    allowed = np.ones(ohlc.shape[:2], dtype=bool)
    for i, symbol in enumerate(symbols):
        if symbol not in active:
            ohlc[:, i] = np.nan
            allowed[:, i] = False
        # Apply the published SIP break exclusions, including a lagged close-out.
        # Dates were public before the exit decision; never inspect tomorrow's OHLC.
        if symbol == "RTX":
            allowed[bisect_left(dates, "2020-03-27") : bisect_left(dates, "2020-04-06"), i] = False
            ohlc[bisect_left(dates, "2020-03-31") : bisect_left(dates, "2020-04-06"), i] = np.nan
        if symbol == "MMC":
            allowed[bisect_left(dates, "2026-01-12") :, i] = False
    o, hi, lo, close = ohlc.transpose(2, 0, 1)
    returns = trailing_returns(close, 1)
    gk20 = garman_klass_vol(o, hi, lo, close, window=20, floor=0)
    gk20[~np.isfinite(trailing_returns(close, 19))] = np.nan
    _, loadings = rolling_pca_residuals_fast(
        returns, window=PCA_WINDOW, n_components=PCA_FACTORS, lag_loadings=True, device="cpu"
    )
    all_filings = [r.filing for symbol in symbols if symbol in active for r in sec.records[symbol]]
    aligned = align_filing_sessions(dates, all_filings, market.early_closes)
    events = tuple(
        _event_features(sec.records[s], aligned, encodings, dense_diffs) if s in active else [] for s in symbols
    )
    quality = np.stack([align_xbrl_quality(dates, sec.facts[s] if s in active else ()) for s in symbols], axis=1)
    if encodings is None:
        descriptions = {
            (s, r.filing.accession): r.text["business"]
            for s in symbols
            if s in active
            for r in sec.records[s]
            if "business" in r.text
        }
        states, keys = _description_states(dates, symbols, all_filings, aligned, descriptions)
        tnic, hashes, telemetry = lexical_tnic_momentum(
            states, [descriptions[key] for key in keys], market.sectors, close
        )
    else:
        vectors = {
            (sym, accession): emb.vector for (sym, accession, key), emb in encodings.items() if key == "business"
        }
        states, bank = description_history(dates, symbols, all_filings, aligned, vectors)
        tnic, hashes, telemetry = tnic_momentum(states, bank, market.sectors, close, device=device, benchmark=benchmark)
    return Features(events, quality, tnic, hashes, gk20, loadings, returns, close, allowed, aligned, telemetry)


@dataclass(frozen=True)
class Candidate:
    pillars: tuple[str, ...]
    cadence: int
    hold: int = 63
    lookback: int = 63

    @property
    def id(self) -> str:
        return f"{'+'.join(self.pillars)}:R{self.cadence}:H{self.hold}:M{self.lookback}"


# Fixed before observing returns. Single pillars, text modality ablations, and leave-one-pillar-out.
CANDIDATES = (
    *(Candidate((pillar,), min(h, 63), h) for h in HORIZONS for pillar in ("lexical", "dense", "A")),
    *(Candidate(("B",), h, lookback=m) for h in (63, 126) for m in (21, 63)),
    *(Candidate(("C",), h) for h in (63, 126)),
    *(Candidate(pillars, 63) for pillars in (("A", "B"), ("A", "C"), ("B", "C"), ("A", "B", "C"))),
)


def _candidate_scores(features: Features, config: Candidate) -> tuple[np.ndarray, np.ndarray | None]:
    rows = {}
    vintage = None
    n, a = features.returns.shape
    if set(config.pillars) & {"A", "lexical", "dense"}:
        diff = np.stack([hold_filing_signals(n, e, config.hold) for e in features.events], axis=1)
        vintage = np.full((n, a), -1, dtype=np.int32)
        for i, events in enumerate(features.events):
            for start, _ in events:
                vintage[start:, i] = start
        ranks = [_rank(diff[:, :, k]) for k in range(diff.shape[2])]
        rows["lexical"] = (ranks[0] + ranks[1]) * 0.5
        rows["dense"] = (ranks[2] + ranks[3]) * 0.5
        rows["A"] = (rows["lexical"] + rows["dense"]) * 0.5
    if "B" in config.pillars:
        rows["B"] = _rank(features.tnic[config.lookback])
    if "C" in config.pillars:
        q = features.quality * np.array([1.0, -1.0, 1.0, 1.0])
        ranks = np.stack([_rank(q[:, :, k]) for k in range(q.shape[2])])
        count = np.sum(np.isfinite(ranks), axis=0)
        rows["C"] = np.divide(np.nansum(ranks, axis=0), count, out=np.full((n, a), np.nan), where=count >= 2)
    return np.mean([rows[pillar] for pillar in config.pillars], axis=0), vintage


def _candidate_targets(
    market: Market, features: Features, config: Candidate
) -> tuple[np.ndarray, np.ndarray, np.ndarray]:
    scores, vintage = _candidate_scores(features, config)
    phases = (0, config.cadence // 3, 2 * config.cadence // 3)
    paths = [
        build_portfolio(
            scores,
            features.gk20,
            features.loadings,
            np.asarray(market.sectors),
            cadence=config.cadence,
            phase=phase,
            text_vintage=vintage,
            allowed=features.allowed,
        )
        for phase in phases
    ]
    return np.stack([w for w, _ in paths]), np.stack([r for _, r in paths]), np.isfinite(scores)


def _run_candidate(
    market: Market, features: Features, config: Candidate
) -> tuple[np.ndarray, np.ndarray, np.ndarray, np.ndarray]:
    from bayn_research.validation.cpcv import simulate_cost_surface

    targets, reviews, _ = _candidate_targets(market, features, config)
    simulation = simulate_cost_surface(
        targets,
        reviews,
        features.returns,
        cost_bps=COSTS,
        short_borrow_annual_rate=BORROW,
        valid_close_mask=np.isfinite(features.closes),
        dates=market.dates,
        symbols=market.symbols,
        return_realized_weights=True,
    )
    realized = simulation.realized_weights
    assert realized is not None
    # Rank concentration by independent names' squared, realized daily P&L contributions.
    carried = np.concatenate((np.zeros_like(realized[:, :1]), realized[:, :-1]), axis=1)
    contribution = np.where(np.isfinite(features.returns), features.returns, 0) * carried
    return (
        simulation.net_returns.mean(axis=0),
        simulation.daily_turnover.mean(axis=0),
        simulation.daily_short_notional.mean(axis=0),
        (contribution**2).mean(axis=(0, 1)),
    )


def _split_sharpes(net: np.ndarray, masks: np.ndarray, device: str) -> np.ndarray:
    """Fold Sharpe matrix (cost, fold, candidate) with identical CPU/GPU reductions."""
    # Shift by a per-series constant before reducing to preserve variance precision.
    x = net.transpose(1, 0, 2)
    location = x.mean(axis=-1)
    x = x - location[..., None]
    if device == "cuda":
        import torch

        data, mask, loc = (torch.as_tensor(a, device="cuda") for a in (x, masks, location))
        count = mask.sum(dim=1)[:, None]
        total = mask @ data.transpose(-2, -1)
        squared = mask @ data.square().transpose(-2, -1)
        var = (squared - total.square() / count) / (count - 1)
        return (
            torch.where(var > 0, math.sqrt(252) * (loc[:, None, :] + total / count) / var.sqrt(), torch.nan)
            .cpu()
            .numpy()
        )
    if device != "cpu":
        raise ValueError(f"Unknown CPCV device: {device}")
    count = masks.sum(axis=1)[:, None]
    total = masks @ x.swapaxes(-1, -2)
    squared = masks @ (x**2).swapaxes(-1, -2)
    var = (squared - total**2 / count) / (count - 1)
    return np.divide(
        math.sqrt(252) * (location[:, None, :] + total / count),
        np.sqrt(np.maximum(var, 0)),
        out=np.full_like(total, np.nan),
        where=var > 0,
    )


def _split_masks(n: int) -> np.ndarray:
    from bayn_research.validation.cpcv import generate_cpcv_splits

    folds = generate_cpcv_splits(n, **CPCV)
    mask = np.zeros((2 * len(folds), n))
    for i, fold in enumerate(folds):
        mask[i, fold.train_indices] = 1
        mask[i + len(folds), fold.test_indices] = 1
    return mask


def _fold_benchmark(net: np.ndarray, masks: np.ndarray, device: str) -> tuple[np.ndarray, dict]:
    folds = _split_sharpes(net, masks, device)
    times: dict[str, list[float]] = {"cpu": [], "cuda": []}
    max_error = 0.0
    if device == "cuda":
        _split_sharpes(net, masks, "cpu")
        for _ in range(5):
            for side in ("cpu", "cuda"):
                start = time.perf_counter()
                got = _split_sharpes(net, masks, side)
                times[side].append(time.perf_counter() - start)
                np.testing.assert_allclose(got, folds, atol=1e-9, rtol=0)
                error = np.abs(got - folds)
                max_error = max(max_error, float(np.nanmax(error)) if np.isfinite(error).any() else 0.0)
    return folds, {
        "timings_seconds": times,
        "max_abs_error": max_error,
        "speedup": float(np.median(times["cpu"]) / np.median(times["cuda"])) if times["cuda"] else None,
    }


def _metrics(
    net: np.ndarray, turnover: np.ndarray, short: np.ndarray, market: Market, selection: slice | None = None
) -> dict:
    from bayn_research.validation.cpcv import annualized_sharpe, compute_series_metrics

    selection = slice(None) if selection is None else selection

    out = {}
    for i, bp in enumerate(COSTS):
        series = net[i, selection]
        line = compute_series_metrics(series, turnover[selection], short[selection], BORROW)
        if bp in market.baselines:
            refs = market.baselines[bp][selection]
            base = refs.mean(axis=1)
            base_sr = annualized_sharpe(base)
            blend_sr = annualized_sharpe(0.75 * base + 0.25 * series)

            rhos = [
                float(np.corrcoef(series, ref)[0, 1]) if np.std(series) > 0 and np.std(ref) > 0 else None
                for ref in refs.T
            ]
            line.update(
                {
                    "rho_b0": rhos[0],
                    "rho_macro_v3": rhos[1],
                    "baseline_sharpe": base_sr,
                    "marginal_sharpe_lift": blend_sr - base_sr
                    if blend_sr is not None and base_sr is not None
                    else None,
                }
            )
        out[str(bp)] = line
    return out


def _audit_prefix(
    market: Market,
    sec: SecInputs,
    encodings: Mapping[tuple[str, str, str], Encoding],
    original: Features,
    device: str,
) -> dict:
    from dataclasses import replace

    cut = len(market.dates) // 2
    cut_date = market.dates[cut]
    suffix_market = market.ohlc.copy()
    # Actual future perturbation, with non-constant returns, not a second identical run.
    suffix_market[cut + 1 :, ::2] *= 1.0 + (np.arange(len(market.dates) - cut - 1) % 7)[:, None, None] / 20
    later_docs = {
        (s, r.filing.accession)
        for s, rows in sec.records.items()
        for r in rows
        if original.text_alignment.get(r.filing.accession, -1) > cut
    }
    altered = {k: Encoding(-v.vector, -v.sentiment) if k[:2] in later_docs else v for k, v in encodings.items()}
    fact_count = sum(f.filed >= cut_date for rows in sec.facts.values() for f in rows)
    amended = {
        s: tuple(replace(f, value=f.value * 2) if f.filed >= cut_date else f for f in rows)
        for s, rows in sec.facts.items()
    }
    perturbed = build_features(replace(market, ohlc=suffix_market), replace(sec, facts=amended), altered, device=device)
    end = cut + 1

    def bitwise(a: np.ndarray, b: np.ndarray) -> None:
        if a.shape != b.shape or a.dtype != b.dtype or a.tobytes() != b.tobytes():
            raise ValueError("ALPHA-18 prefix is not bitwise invariant")

    filings = [r.filing for rows in sec.records.values() for r in rows]
    if align_filing_sessions(market.dates[:end], filings, market.early_closes) != {
        k: t for k, t in original.text_alignment.items() if t <= cut
    }:
        raise ValueError("Filing alignment changed in the prefix")
    if perturbed.graph_hashes[:end] != original.graph_hashes[:end]:
        raise ValueError("TNIC graph changed in the prefix")
    for left, right in (
        (perturbed.quality, original.quality),
        (perturbed.gk20, original.gk20),
        (perturbed.loadings, original.loadings),
        (perturbed.tnic[21], original.tnic[21]),
        (perturbed.tnic[63], original.tnic[63]),
    ):
        bitwise(left[:end], right[:end])
    for config in (CANDIDATES[0], CANDIDATES[-1]):
        s1, v1 = _candidate_scores(original, config)
        s2, v2 = _candidate_scores(perturbed, config)
        bitwise(s2[:end], s1[:end])
        for phase in (0, config.cadence // 3, 2 * config.cadence // 3):
            common = {"sector_ids": np.asarray(market.sectors), "phase": phase, "cadence": config.cadence}
            w1, trades1 = build_portfolio(
                s1, original.gk20, original.loadings, text_vintage=v1, allowed=original.allowed, **common
            )
            w2, trades2 = build_portfolio(
                s2, perturbed.gk20, perturbed.loadings, text_vintage=v2, allowed=perturbed.allowed, **common
            )
            bitwise(w2[:end], w1[:end])
            bitwise(trades2[:end], trades1[:end])
    return {
        "bitwise_pass": True,
        "cut_date": cut_date,
        "prefix_sessions": end,
        "perturbed_future_filing_encodings": len(later_docs),
        "perturbed_future_fact_vintages": fact_count,
        "perturbed_future_price_sessions": len(market.dates) - end,
        "compared": ["acceptance", "xbrl_filed", "tnic_graph", "tnic_returns", "gk20", "pca", "weights"],
    }


def _sha(value: object) -> str:
    return hashlib.sha256(
        json.dumps(value, sort_keys=True, allow_nan=False, separators=(",", ":")).encode()
    ).hexdigest()


def protocol() -> dict:
    """Return the behavior fixed before looking at any ALPHA-18 return."""
    return {
        "version": "bayn.alpha18.v1",
        "roster_sha256": ROSTER_SHA256,
        "candidates": [asdict(c) for c in CANDIDATES],
        "costs": COSTS,
        "borrow": BORROW,
        "finbert": [FINBERT_MODEL, FINBERT_REVISION, FINBERT_SEQUENCE, FINBERT_BATCH],
        "cpcv": CPCV,
        "dev_sharpe": DEV_MIN,
        "holdout_sharpe": HOLDOUT_MIN,
        "max_pbo": 0.25,
        "min_dsr": 0,
        "min_positive_splits": 16,
        "max_correlation": 0.20,
        "max_annual_turnover": 8.0,
        "lag": 1,
        "pca": [PCA_WINDOW, PCA_FACTORS],
        "risk": "inverse-GK20, signed risk-coordinate projection",
        "phases": "0, floor(cadence/3), floor(2*cadence/3); equal phase return and cost average",
        "selection": "highest SR@10bp then SR@5bp then ID among full dev qualifiers; stress that finalist only",
        "ex_top_1": "daily squared P&L contribution rank; both original Sharpe floors must hold on rerun",
        "holdout_baseline": HOLDOUT_BASELINE,
        "holdout_mix": [0.375, 0.375, 0.25],
    }


def _at_least(value: float | None, threshold: float) -> bool:
    return value is not None and math.isfinite(value) and value >= threshold


def _abs_below(value: float | None, threshold: float) -> bool:
    return value is not None and math.isfinite(value) and abs(value) < threshold


def dev_gates(row: Mapping, pbo: Mapping, *, complete_inputs: bool) -> dict[str, bool]:
    cost, dsr = row["cost_surface"], row["dsr"]
    return {
        "complete_verified_inputs": complete_inputs,
        "sharpe": all(_at_least(cost[str(bp)]["sharpe"], floor) for bp, floor in DEV_MIN.items()),
        "pbo": all(_abs_below(pbo[str(bp)], 0.25) and pbo[str(bp)] >= 0 for bp in DEV_MIN),
        "dsr": all(dsr[str(bp)] is not None and 0 < dsr[str(bp)] <= 1 for bp in DEV_MIN),
        "positive_splits": all(row["positive_splits"][str(bp)] >= 16 for bp in DEV_MIN),
        "b0": all(_abs_below(cost[str(bp)]["rho_b0"], 0.20) for bp in DEV_MIN),
        "macro_v3": all(_abs_below(cost[str(bp)]["rho_macro_v3"], 0.20) for bp in DEV_MIN),
        "turnover": bool(cost["5"]["annual_one_way_turnover"] <= 8.0),
    }


def _data_digest(market_path: Path, sec_dir: Path, symbols: Sequence[str]) -> str:
    # Hash only the admitted market and SEC cache constituent bytes, never raw responses.
    return _sha(
        {
            p.name: hashlib.sha256(p.read_bytes()).hexdigest()
            for p in (market_path, *(sec_dir / f"{s}.json.gz" for s in symbols))
        }
    )


def _require_cuda(*, l4_only: bool = False):
    import torch

    os.environ.setdefault("CUBLAS_WORKSPACE_CONFIG", ":4096:8")
    if not torch.cuda.is_available():
        raise RuntimeError("ALPHA-18 requires CUDA for FinBERT")
    if l4_only and torch.cuda.get_device_name() != "NVIDIA L4":
        raise RuntimeError("ALPHA-18 development requires NVIDIA L4, no CPU/T4 substitution")
    torch.use_deterministic_algorithms(True)
    torch.set_float32_matmul_precision("highest")
    return torch


def _score_candidates(
    market: Market,
    candidates: Sequence[Candidate],
    payoffs: Sequence[tuple[np.ndarray, np.ndarray, np.ndarray]],
    *,
    device: str,
    complete_inputs: bool,
) -> tuple[list[dict], dict, dict]:
    from bayn_research.validation.cpcv import annualized_sharpe, compute_pbo, deflated_sharpe_ratio

    net = np.stack([s[0] for s in payoffs])
    folds, cpcv_telemetry = _fold_benchmark(net, _split_masks(len(market.dates)), device)
    train, test = np.split(folds, 2, axis=1)
    ids = [c.id for c in candidates]
    pbo = {}
    for bp in DEV_MIN:
        estimate = compute_pbo(train[COSTS.index(bp)], test[COSTS.index(bp)], ids)
        pbo[str(bp)] = (
            estimate.pbo if all(s["oosRelativeRank"] is not None for s in estimate.split_selections) else None
        )
    dsr = {}
    for bp in DEV_MIN:
        daily = net[:, COSTS.index(bp)]
        trials = [annualized_sharpe(row) for row in daily]
        daily_sharpes = [sr / math.sqrt(252) for sr in trials if sr is not None]
        dispersion = float(np.std(daily_sharpes, ddof=1)) if len(daily_sharpes) >= 2 else 0.0
        dsr[bp] = [deflated_sharpe_ratio(row, len(candidates), dispersion)[0] for row in daily]
    rows = []
    for i, ((path, turnover, short), candidate) in enumerate(zip(payoffs, candidates, strict=True)):
        cost_surface = _metrics(path, turnover, short, market)
        shards = {}
        for b, bp in enumerate(COSTS):
            oos = test[b, :, i]
            valid = oos[np.isfinite(oos)]
            cost_surface[str(bp)].update(
                {
                    "annual_one_way_turnover": 252 * float(turnover.mean()),
                    "cpcv_median": float(np.median(valid)) if len(valid) else None,
                }
            )
            shards[str(bp)] = int(np.count_nonzero(oos > 0))
        row = {
            "id": candidate.id,
            "config": asdict(candidate),
            "cost_surface": cost_surface,
            "positive_splits": shards,
            "dsr": {str(bp): dsr[bp][i] for bp in DEV_MIN},
        }
        row["gates"] = dev_gates(row, pbo, complete_inputs=complete_inputs)
        rows.append(row)
    return rows, pbo, cpcv_telemetry


def _sharpe_order(row: Mapping) -> tuple[float, float, str]:
    surface = row["cost_surface"]
    a, b = surface["10"]["sharpe"], surface["5"]["sharpe"]
    return (-a if a is not None else math.inf, -b if b is not None else math.inf, row["id"])


def develop(market_path: Path, sec_dir: Path, *, expected_inputs_sha256: str) -> dict:
    """Run the registered full-roster dev protocol on an NVIDIA L4; no holdout reader."""

    market = load_market(market_path)
    sec = load_sec_inputs(sec_dir, market.symbols)
    digest = _data_digest(market_path, sec_dir, market.symbols)
    if digest != expected_inputs_sha256:
        raise ValueError("Dev market/SEC packet does not match Galactic's digest")
    torch = _require_cuda(l4_only=True)
    device = "cuda"
    torch.cuda.reset_peak_memory_stats()
    start = time.perf_counter()
    encodings, telemetry = _encode_sec(sec, device)
    features = build_features(market, sec, encodings, device=device, benchmark=True)
    audit = _audit_prefix(market, sec, encodings, features, device)
    simulations = [_run_candidate(market, features, candidate) for candidate in CANDIDATES]
    complete = (
        not sec.coverage["errors"]
        and sec.coverage["symbols_with_filings"] == len(market.symbols)
        and sec.coverage["symbols_with_facts"] == len(market.symbols)
    )
    rows, pbo, cpcv_telemetry = _score_candidates(
        market,
        CANDIDATES,
        [s[:3] for s in simulations],
        device=device,
        complete_inputs=complete and audit["bitwise_pass"],
    )

    qualifying = [i for i, row in enumerate(rows) if all(row["gates"].values())]
    finalist = min(qualifying or range(len(rows)), key=lambda i: _sharpe_order(rows[i]))
    by_risk = np.argsort(-simulations[finalist][3], kind="stable")
    top = [market.symbols[i] for i in by_risk[:3]]
    stress = {}
    for n in (1, 3):
        held_out = build_features(market, sec, encodings, device=device, excluded=top[:n])
        p, t, b, _ = _run_candidate(market, held_out, CANDIDATES[finalist])
        stress[f"ex_top_{n}"] = {
            "excluded": top[:n],
            "cost_surface": _metrics(p, t, b, market),
            "annual_one_way_turnover": 252 * float(t.mean()),
        }
    survives = all(
        _at_least(stress["ex_top_1"]["cost_surface"][str(bp)]["sharpe"], floor) for bp, floor in DEV_MIN.items()
    )
    protocol_sha = _sha(protocol())
    code_sha = hashlib.sha256(Path(__file__).read_bytes()).hexdigest()
    frozen = {
        "config": asdict(CANDIDATES[finalist]),
        "protocol_sha256": protocol_sha,
        "dev_inputs_sha256": digest,
        "study_code_sha256": code_sha,
    }
    return {
        "max_date": market.dates[-1],
        "sessions": len(market.dates),
        "symbols": market.symbols,
        "protocol": protocol(),
        "protocol_sha256": protocol_sha,
        "study_code_sha256": code_sha,
        "input_sha256": digest,
        "coverage": sec.coverage,
        "causality_audit": audit,
        "candidates": rows,
        "pbo": pbo,
        "finalist_id": rows[finalist]["id"],
        "stress": stress,
        "ex_top_1_survived": survives,
        "freeze": {**frozen, "config_sha256": _sha(frozen)} if finalist in qualifying and survives else None,
        "sealed_holdout": {"status": "untouched", "looks_consumed": 0},
        "telemetry": {
            "gpu": torch.cuda.get_device_name(),
            "torch": torch.__version__,
            "cuda": torch.version.cuda,
            "vram_total_bytes": torch.cuda.get_device_properties(0).total_memory,
            "peak_allocated_bytes": torch.cuda.max_memory_allocated(),
            "embedding": telemetry,
            "tnic": features.tnic_telemetry,
            "cpcv": cpcv_telemetry,
            "elapsed_seconds": time.perf_counter() - start,
        },
    }


def holdout_gates(surface: Mapping) -> dict[str, bool]:
    return {
        "sharpe": all(_at_least(surface[str(bp)]["sharpe"], floor) for bp, floor in HOLDOUT_MIN.items()),
        "b0": all(_abs_below(surface[str(bp)]["rho_b0"], 0.20) for bp in HOLDOUT_MIN),
        "macro_v3": all(_abs_below(surface[str(bp)]["rho_macro_v3"], 0.20) for bp in HOLDOUT_MIN),
        "lift": all(
            _at_least(surface[str(bp)]["marginal_sharpe_lift"], 0) and surface[str(bp)]["marginal_sharpe_lift"] > 0
            for bp in HOLDOUT_MIN
        ),
        "baseline_identity": all(
            surface[str(bp)]["baseline_sharpe"] is not None and abs(surface[str(bp)]["baseline_sharpe"] - sr) < 0.0005
            for bp, sr in HOLDOUT_BASELINE.items()
        ),
    }


def score_sealed(
    dev: Mapping,
    lock_path: Path,
    load_verified_sip: Callable[[], Path],
    sealed_sec_dir: Path,
) -> dict:
    """Galactic only. The loader is not called before validating and claiming a single look.

    The SIP exporter must verify the receipts and return the local market packet path.
    Retain the lock even if the exporter, model, or score fails.
    """
    freeze = dev.get("freeze")
    if not freeze or dev.get("sealed_holdout") != {"status": "untouched", "looks_consumed": 0}:
        raise ValueError("No authenticated dev finalist; holdout stays sealed")
    if (
        os.getenv("COLAB_RELEASE_TAG")
        or os.getenv("COLAB_GPU")
        or os.getenv("AGENTS_ARTIFACTS_ENDPOINT") != "http://rook-ceph-rgw-objectstore.rook-ceph.svc:80"
    ):
        raise RuntimeError("Sealed scoring is restricted to Galactic")
    source = {key: value for key, value in freeze.items() if key != "config_sha256"}
    if (
        freeze["config_sha256"] != _sha(source)
        or source["protocol_sha256"] != _sha(protocol())
        or source["study_code_sha256"] != hashlib.sha256(Path(__file__).read_bytes()).hexdigest()
    ):
        raise ValueError("Frozen candidate configuration hash mismatch")
    raw = source["config"]
    config = Candidate(tuple(raw["pillars"]), raw["cadence"], raw["hold"], raw["lookback"])
    row = next((r for r in dev["candidates"] if r["id"] == config.id), None)
    if (
        config not in CANDIDATES
        or row is None
        or dev["finalist_id"] != config.id
        or dev["telemetry"]["gpu"] != "NVIDIA L4"
        or source["dev_inputs_sha256"] != dev["input_sha256"]
        or not all(dev_gates(row, dev["pbo"], complete_inputs=row["gates"]["complete_verified_inputs"]).values())
        or not all(
            _at_least(dev["stress"]["ex_top_1"]["cost_surface"][str(bp)]["sharpe"], floor)
            for bp, floor in DEV_MIN.items()
        )
    ):
        raise ValueError("Frozen candidate did not clear the registered dev gates")
    _require_cuda()
    with lock_path.open("x", encoding="utf-8") as lock:
        json.dump({"config_sha256": freeze["config_sha256"], "looks_consumed": 1}, lock, sort_keys=True)
        lock.flush()
        os.fsync(lock.fileno())

    market = load_market(load_verified_sip(), sealed=True)
    roster: dict[str, list[str]] = {}
    for symbol, sector in zip(market.symbols, market.sectors, strict=True):
        roster.setdefault(sector, []).append(symbol)
    _prepare_sec_inputs(roster, sealed_sec_dir, HOLDOUT_LAST)
    sec = load_sec_inputs(sealed_sec_dir, market.symbols, through=HOLDOUT_LAST)
    if sec.coverage["errors"] or any(not sec.records[s] or not sec.facts[s] for s in market.symbols):
        raise ValueError("Sealed SEC evidence is incomplete")
    encodings, _ = _encode_sec(sec, "cuda")
    features = build_features(market, sec, encodings, device="cuda")
    path, turnover, short, _ = _run_candidate(market, features, config)
    surface = _metrics(path, turnover, short, market, slice(DEV_SESSIONS, None))
    gates = holdout_gates(surface)
    return {
        "sealed_holdout": {"status": "evaluated", "looks_consumed": 1},
        "config_sha256": freeze["config_sha256"],
        "holdout_cost_surface": surface,
        "promotion_gates": gates,
        "verdict": "PROMOTED" if all(gates.values()) else "NO_PROMOTION",
    }
