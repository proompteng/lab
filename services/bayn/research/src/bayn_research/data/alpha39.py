"""Prepare the immutable ALPHA-39 stock panel and compact SEC periodic filing corpus."""

from __future__ import annotations

import argparse
import gzip
import io
import json
import lzma
import re
import zipfile
from collections import Counter
from dataclasses import asdict, dataclass
from datetime import date, timedelta
from pathlib import Path

import numpy as np

from bayn_research.data.alpha28 import file_sha, validate_calendar
from bayn_research.data.dev_cube import CANONICAL_DEV_CUTOFF
from bayn_research.models import sec_nlp_lazy_prices as sec

COUNT = 5_955
FACT_COUNT = 113_803
FORM_COUNTS = {"10-K": 1_488, "10-Q": 4_467}
SECTION_WORDS = 288
PACK_BYTES = 25 * 1024**2
SCHEMA = "bayn.alpha39.development.v1"
STOCKS = 138
MARKET_MANIFEST_SHA = "ffaa9d30d69d38307f69ec77f07c12cdd82c7407131a110bc3b88421b0f1676e"
# Only explicitly labelled ticker disclosures are considered. Co-mention is not proof of a supplier relationship.
MENTION = re.compile(r"\b(?:NYSE|NASDAQ|Nasdaq)\s*:\s*([A-Z][A-Z.]{1,5})\b|\$([A-Z][A-Z.]{1,5})\b")
# Unambiguous aliases already used by the reporting issuers before the cutoff. Match the literal
# company reference near supply-chain language; neither the aliases nor counts are learned from returns.
ISSUER_ALIASES = {
    "AAPL": ("Apple Inc", "Apple Computer", "Apple"),
    "AMZN": ("Amazon.com", "Amazon Web Services", "Amazon"),
    "AMD": ("Advanced Micro Devices", "AMD"),
    "BA": ("The Boeing Company", "Boeing"),
    "CAT": ("Caterpillar Inc", "Caterpillar"),
    "COST": ("Costco Wholesale", "Costco"),
    "CSCO": ("Cisco Systems", "Cisco"),
    "CVX": ("Chevron Corporation", "Chevron"),
    "DE": ("Deere & Company", "John Deere"),
    "DIS": ("The Walt Disney Company", "Walt Disney"),
    "F": ("Ford Motor Company", "Ford Motor"),
    "GE": ("General Electric",),
    "GM": ("General Motors",),
    "GOOGL": ("Google LLC", "Google Inc", "Alphabet Inc", "Google"),
    "IBM": ("International Business Machines", "IBM"),
    "INTC": ("Intel Corporation", "Intel"),
    "JPM": ("JPMorgan Chase",),
    "KO": ("The Coca-Cola Company", "Coca-Cola"),
    "LMT": ("Lockheed Martin",),
    "LOW": ("Lowe's Companies", "Lowe's"),
    "META": ("Facebook Inc", "Facebook", "Meta Platforms"),
    "MSFT": ("Microsoft Corporation", "Microsoft"),
    "NFLX": ("Netflix Inc", "Netflix"),
    "NKE": ("Nike Inc", "NIKE, Inc"),
    "NVDA": ("NVIDIA Corporation", "NVIDIA", "Nvidia"),
    "ORCL": ("Oracle Corporation", "Oracle America"),
    "PEP": ("PepsiCo",),
    "QCOM": ("Qualcomm Incorporated", "Qualcomm"),
    "RTX": ("Raytheon Technologies", "United Technologies"),
    "T": ("AT&T Inc", "AT&T"),
    "TMUS": ("T-Mobile US", "T-Mobile"),
    "TSLA": ("Tesla, Inc", "Tesla Motors", "Tesla"),
    "UPS": ("United Parcel Service",),
    "VZ": ("Verizon Communications", "Verizon"),
    "WMT": ("Wal-Mart Stores", "Walmart Inc", "Walmart"),
    "XOM": ("Exxon Mobil", "ExxonMobil"),
}
_ISSUER_BY_ALIAS = {alias: issuer for issuer, aliases in ISSUER_ALIASES.items() for alias in aliases}
_ISSUER_NAME = re.compile(
    r"(?<!\w)(" + "|".join(re.escape(a) for a in sorted(_ISSUER_BY_ALIAS, key=lambda a: (-len(a), a))) + r")(?!\w)"
)
_COMMERCIAL = re.compile(
    r"\b(?:suppliers?|supply[ -]chain|customers?|vendors?|distributors?|resellers?|offtake|"
    r"purchase agreements?|manufacturing partners?|contract manufacturers?)\b",
    re.IGNORECASE,
)
SECTIONS = ("risk", "mda", "business", "body")
MEMBERS = ("manifest.json", "equity.npz", "filings.jsonl.xz")


def json_bytes(value: object) -> bytes:
    return json.dumps(value, sort_keys=True, separators=(",", ":"), allow_nan=False).encode()


@dataclass(frozen=True)
class Document:
    filing: sec.Filing
    sections: dict[str, str]
    links: tuple[str, ...]


@dataclass(frozen=True)
class Panel:
    dates: np.ndarray
    symbols: np.ndarray
    sectors: np.ndarray
    bars: np.ndarray
    baseline: np.ndarray
    quality: np.ndarray
    docs: tuple[Document, ...]
    digest: str

    def daily(self) -> dict:
        # This is the equity projection consumed by the untouched evaluator, not a generic multi-asset pack.
        return {
            "equity_dates": self.dates,
            "equity_symbols": self.symbols,
            "equity_bars": self.bars,
            "baseline": self.baseline,
        }


def check_roster(symbols: np.ndarray, sectors: np.ndarray) -> None:
    if (
        symbols.shape != (STOCKS,)
        or sectors.shape != symbols.shape
        or not np.array_equal(symbols, np.unique(symbols))
        or sec._sha(dict(zip(symbols.tolist(), sectors.tolist(), strict=True))) != sec.ROSTER_SHA256
    ):
        raise ValueError("expected the registered 138-stock SIP sector roster")


def check_bars(bars: np.ndarray, shape: tuple[int, int]) -> None:
    if bars.dtype != np.float64 or bars.shape != (*shape, 6) or np.isinf(bars).any():
        raise ValueError("expected development float64 OHLCV+VWAP")
    quoted = np.isfinite(bars[..., 0])
    if not np.array_equal(np.isfinite(bars), np.broadcast_to(quoted[..., None], bars.shape)):
        raise ValueError("partial equity bar")
    b = bars[quoted]
    if (
        (b[:, (0, 1, 2, 3, 5)] <= 0).any()
        or (b[:, 4] < 0).any()
        or (b[:, 1] < np.maximum(b[:, 0], b[:, 3])).any()
        or (b[:, 2] > np.minimum(b[:, 0], b[:, 3])).any()
    ):
        raise ValueError("invalid equity marks")


def check_filing(filing: sec.Filing) -> None:
    if filing.filed > CANONICAL_DEV_CUTOFF:
        raise ValueError(f"post-development filed date for {filing.accession}")
    if filing.acceptance_key()[0].astimezone(sec._ET).date().isoformat() > CANONICAL_DEV_CUTOFF:
        raise ValueError(f"post-development filing acceptance for {filing.accession}")


def effective_session(dates: np.ndarray, filing: sec.Filing) -> int:
    """No earlier than the first session strictly after filed day and valid acceptance day."""
    check_filing(filing)
    accepted = filing.acceptance_key()[0].astimezone(sec._ET).date().isoformat() if filing.accepted else filing.filed
    return int(np.searchsorted(dates, max(filing.filed, accepted), side="right"))


def graph_window(dates: np.ndarray, doc: Document) -> tuple[int, int]:
    filing = doc.filing
    january = f"{int(filing.period_end[:4]) + 1:04d}-01-01"
    start = max(effective_session(dates, filing), int(np.searchsorted(dates, january)))
    expiry = (date.fromisoformat(filing.filed) + timedelta(days=550)).isoformat()
    return start, int(np.searchsorted(dates, expiry, side="right"))


def economic_mentions(texts, issuer: str, stocks: set[str]) -> tuple[str, ...]:
    """Explicit ticker or proper issuer name near commercial language, never a verified contract."""
    links = set()
    for text in texts:
        links.update(a or b for a, b in MENTION.findall(text))
        for match in _ISSUER_NAME.finditer(text):
            if _COMMERCIAL.search(text[max(0, match.start() - 120) : match.end() + 120]):
                links.add(_ISSUER_BY_ALIAS[match[0]])
    return tuple(sorted((links & stocks) - {issuer}))


def _compact(doc: sec.FilingText, stocks: set[str]) -> Document:
    check_filing(doc.filing)
    sections = {key: sec._sample_text(doc.text[key], SECTION_WORDS) for key in SECTIONS[:-1] if key in doc.text}
    if not sections.keys() & {"risk", "mda"}:
        sections["body"] = sec._sample_text(doc.text["body"], SECTION_WORDS)
    evidence = (doc.text[key] for key in SECTIONS[:-1] if key in doc.text)
    return Document(doc.filing, sections, economic_mentions(evidence, doc.filing.symbol, stocks))


def coverage(docs: tuple[Document, ...], stocks: set[str]) -> dict:
    forms = Counter(d.filing.form for d in docs)
    if (
        len(docs) != COUNT
        or dict(forms) != FORM_COUNTS
        or set(d.filing.symbol for d in docs) != stocks
        or len({d.filing.accession for d in docs}) != COUNT
    ):
        raise ValueError(f"expected {COUNT} unique development filings across {len(stocks)} issuers; got {dict(forms)}")
    return {
        "filings": len(docs),
        "forms": dict(forms),
        "sections": dict(Counter(key for d in docs for key in d.sections)),
        "commercial_issuer_mentions": sum(len(d.links) for d in docs),
        "issuers_with_mentions": len({d.filing.symbol for d in docs if d.links}),
        "max_filed": max(d.filing.filed for d in docs),
    }


def read_pack(path: Path, expected_sha: str) -> Panel:
    if path.stat().st_size > PACK_BYTES or file_sha(path) != expected_sha:
        raise ValueError("ALPHA-39 development payload exceeds 25 MiB or differs from its registered digest")
    with zipfile.ZipFile(path) as bundle:
        if tuple(bundle.namelist()) != MEMBERS:
            raise ValueError("unexpected ALPHA-39 payload members")
        manifest = json.loads(bundle.read(MEMBERS[0]))
        if (
            manifest["schema"] != SCHEMA
            or manifest["max_date"] != CANONICAL_DEV_CUTOFF
            or manifest["xbrl_facts"] != FACT_COUNT
            or manifest["roster_sha256"] != sec.ROSTER_SHA256
        ):
            raise ValueError("unexpected ALPHA-39 development manifest")
        with bundle.open(MEMBERS[1]) as stream, np.load(stream, allow_pickle=False) as equity:
            if set(equity.files) != {"dates", "symbols", "sectors", "bars", "baseline", "quality"}:
                raise ValueError("unexpected ALPHA-39 panel members")
            dates, symbols, sectors = (equity[key] for key in ("dates", "symbols", "sectors"))
            validate_calendar(dates)
            check_roster(symbols, sectors)
            bars, baseline, quality = (equity[key] for key in ("bars", "baseline", "quality"))
        stocks = set(symbols.tolist())
        docs = []
        with bundle.open(MEMBERS[2]) as stream, lzma.open(stream, "rt", encoding="utf-8") as filing_stream:
            for line in filing_stream:
                raw = json.loads(line)
                filing = sec.Filing(**raw["filing"])
                check_filing(filing)
                section, links = raw["sections"], tuple(raw["links"])
                if (
                    not section
                    or set(section) - set(SECTIONS)
                    or not all(
                        isinstance(s, str) and s.strip() and len(s.split()) <= SECTION_WORDS for s in section.values()
                    )
                    or ("business" in section and filing.form != "10-K")
                    or (("body" in section) == bool(section.keys() & {"risk", "mda"}))
                    or not set(links).issubset(stocks - {filing.symbol})
                    or len(links) != len(set(links))
                ):
                    raise ValueError(f"invalid compact sections or co-mentions for {filing.accession}")
                docs.append(Document(filing, section, links))
                if len(docs) > COUNT:
                    raise ValueError("unexpected extra filings")
    docs = tuple(docs)
    if not manifest["coverage"]["commercial_issuer_mentions"] or coverage(docs, stocks) != manifest["coverage"]:
        raise ValueError("filing coverage disagrees with the manifest")
    if tuple(sorted(docs, key=lambda d: (d.filing.symbol, d.filing.acceptance_key()))) != docs:
        raise ValueError("expected issuer and filing order")
    check_bars(bars, (len(dates), len(symbols)))
    if (
        quality.shape != (*bars.shape[:2], 3)
        or quality.dtype != np.float64
        or np.isinf(quality).any()
        or baseline.shape != (len(dates), 2)
        or not np.isfinite(baseline).all()
        or (baseline <= -1).any()
    ):
        raise ValueError("unmatched development XBRL and baseline panels")
    rtx = symbols.tolist().index("RTX")
    gap = (dates >= "2020-03-31") & (dates < "2020-04-06")
    if gap.sum() != 4 or np.isfinite(bars[gap, rtx]).any():
        raise ValueError("missing registered RTX execution gap")
    return Panel(dates, symbols, sectors, bars, baseline, quality, docs, expected_sha)


def prepare(market: Path, market_manifest: Path, sec_dir: Path, target: Path) -> dict:
    if file_sha(market_manifest) != MARKET_MANIFEST_SHA:
        raise ValueError("market sector map does not match the registered SIP manifest")
    source = json.loads(gzip.decompress(market.read_bytes()))
    if source["schemaVersion"] not in {"bayn.alpha28.market.v1", "bayn.alpha43.market.v1"}:
        raise ValueError("expected the registered stock-only development export")
    dates = np.asarray([row[0] for row in source["calendar"]])
    symbols = np.asarray(source["stocks"])
    mapping = {sym: s for s, group in json.loads(market_manifest.read_bytes())["sectorMap"].items() for sym in group}
    sectors = np.asarray([mapping[sym] for sym in symbols])
    validate_calendar(dates)
    check_roster(symbols, sectors)
    bars = np.asarray([[bar if bar is not None else [np.nan] * 6 for bar in row] for row in source["bars"]])
    check_bars(bars, (len(dates), len(symbols)))
    sec_inputs = sec.load_sec_inputs(sec_dir, symbols.tolist())
    if sec_inputs.coverage["errors"] or sec_inputs.coverage["facts"] != FACT_COUNT:
        counts = {**sec_inputs.coverage, "errors": sorted(sec_inputs.coverage["errors"])}
        raise ValueError(f"incomplete ALPHA-18 SEC corpus: {counts}")
    stocks = set(symbols.tolist())
    docs = tuple(_compact(d, stocks) for sym in symbols for d in sec_inputs.records[sym])
    xbrl = np.stack(
        [sec.align_xbrl_quality(dates.tolist(), sec_inputs.facts[sym], seasonal_on_assets=True) for sym in symbols],
        axis=1,
    )
    # GP/A, negative Sloan accruals, seasonal standardized ROA change.
    quality = xbrl[..., [0, 1, 3]] * [1, -1, 1]
    manifest = {
        "schema": SCHEMA,
        "max_date": CANONICAL_DEV_CUTOFF,
        "roster_sha256": sec.ROSTER_SHA256,
        "market_sha256": file_sha(market),
        "xbrl_facts": FACT_COUNT,
        "sec_and_market_sha256": sec._data_digest(market, sec_dir, symbols),
        "coverage": coverage(docs, stocks),
    }
    panel = io.BytesIO()
    np.savez_compressed(
        panel,
        dates=dates,
        symbols=symbols,
        sectors=sectors,
        bars=np.asfortranarray(bars),
        baseline=np.asarray(source["baseline"]),
        quality=np.asfortranarray(quality),
    )
    with zipfile.ZipFile(target, "x") as bundle:
        bundle.writestr(MEMBERS[0], json_bytes(manifest))
        bundle.writestr(MEMBERS[1], panel.getvalue())
        with bundle.open(MEMBERS[2], "w") as stream, lzma.open(stream, "wb", preset=6) as writer:
            for doc in docs:
                writer.write(json_bytes(asdict(doc)) + b"\n")
    digest = file_sha(target)
    read_pack(target, digest)
    return {**manifest, "sha256": digest, "bytes": target.stat().st_size}


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ("market", "market_manifest", "sec_dir", "target"):
        parser.add_argument(name, type=Path)
    args = parser.parse_args()
    print(json_bytes(prepare(args.market, args.market_manifest, args.sec_dir, args.target)).decode())


if __name__ == "__main__":
    main()
