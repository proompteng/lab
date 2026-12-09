"""Prepare the registered stock-only ALPHA-45 packet, including filing-shock controls."""

from __future__ import annotations

import gzip
import hashlib
import json
from collections.abc import Sequence
from concurrent.futures import ThreadPoolExecutor
from dataclasses import asdict, dataclass, replace
from pathlib import Path
from typing import TYPE_CHECKING

import numpy as np

from bayn_research.data.alpha34_equities import DEV_END, SECTOR_COLUMNS, STOCKS, SYMBOLS, check_sessions
from bayn_research.models.alpha42_features import WARMUP
from bayn_research.playground.dev_pack import open_pack, sha256_file

if TYPE_CHECKING:
    from bayn_research.models import sec_nlp_lazy_prices as sec

FACTORS = ("gross_profit_assets", "roa", "cash_assets", "negative_accruals", "sue_roa")
PROBES = (1, 2, 3)
MEMBERS = {"dates", "symbols", "bars", "baseline", "quality", "filing_shocks"}
SECTOR_IDS = np.empty(len(STOCKS), dtype=np.int32)
for group, indices in enumerate(SECTOR_COLUMNS.values()):
    SECTOR_IDS[list(indices)] = group


@dataclass(frozen=True)
class Panel:
    dates: np.ndarray
    bars: np.ndarray
    baseline: np.ndarray
    quality: np.ndarray
    filing_shocks: np.ndarray

    @property
    def stocks(self) -> np.ndarray:
        return self.bars[:, : len(STOCKS)]

    @property
    def spy(self) -> np.ndarray:
        return self.bars[:, len(STOCKS) : len(STOCKS) + 1]


def probe_days(n: int) -> tuple[int, ...]:
    return tuple(WARMUP + (n - WARMUP) * q // 4 for q in PROBES)


def read_panel(path: Path, digest: str) -> Panel:
    if sha256_file(path) != digest:
        raise ValueError("ALPHA-45 input digest mismatch")
    with np.load(path, allow_pickle=False) as archive:
        if len(archive.files) != len(MEMBERS) or set(archive.files) != MEMBERS:
            raise ValueError("unexpected ALPHA-45 input members")
        dates, symbols = archive["dates"], archive["symbols"]
        check_sessions(dates)  # Admit the actual calendar before reading prices or scores.
        if symbols.dtype.kind != "U" or tuple(symbols) != SYMBOLS:
            raise ValueError("ALPHA-45 needs exactly 138 registered stocks, SPY and SHY")
        bars, baseline, quality, shocks = (archive[k] for k in ("bars", "baseline", "quality", "filing_shocks"))
    seen = np.isfinite(bars)
    if (
        bars.shape != (len(dates), len(SYMBOLS), 6)
        or bars.dtype != np.float64
        or np.isinf(bars).any()
        or not (seen == seen[..., :1]).all()
        or not seen[:, -2:].all()
        or not seen[:, :-2, 0].any(axis=0).all()
    ):
        raise ValueError("malformed equity quotes or missing reference series")
    observed = bars[seen[..., 0]]
    if (
        (observed[:, (0, 1, 2, 3, 5)] <= 0).any()
        or (observed[:, 4] < 0).any()
        or (observed[:, 1] < np.maximum(observed[:, 0], observed[:, 3])).any()
        or (observed[:, 2] > np.minimum(observed[:, 0], observed[:, 3])).any()
        or baseline.shape != (len(dates), 2)
        or not np.isfinite(baseline).all()
        or (baseline <= -1).any()
    ):
        raise ValueError("invalid equity bars or aligned 5 bp baselines")
    if (
        quality.shape != (len(dates), len(STOCKS))
        or shocks.shape != (len(PROBES), *quality.shape)
        or any(x.dtype != np.float32 or not np.isfinite(x).all() or (np.abs(x) > 1).any() for x in (quality, shocks))
        or not quality[WARMUP:].any(axis=0).all()
    ):
        raise ValueError("incomplete or malformed first-vintage quality scores")
    for day, shock in zip(probe_days(len(dates)), shocks, strict=True):
        if shock[:day].tobytes() != quality[:day].tobytes() or np.array_equal(shock[day:], quality[day:]):
            raise ValueError("filing shock must change the suffix only")
    return Panel(dates, bars, baseline, quality, shocks)


def shock_facts(facts: Sequence[sec.Fact], filings: Sequence[sec.Filing], pivot: str) -> list[sec.Fact]:
    from bayn_research.models.sec_nlp_lazy_prices import parse_edgar_acceptance_et

    # Preserve accession, calendar, and denominators. Shock flows in real future filings
    # before the original-vintage filter and full-session lag see them.
    later = {f.accession for f in filings if max(f.filed, parse_edgar_acceptance_et(f.accepted, f.filed)[0]) >= pivot}
    return [replace(f, value=-2 * f.value) if f.accession in later and f.concept != "assets" else f for f in facts]


def quality_scores(factors: np.ndarray) -> np.ndarray:
    from bayn_research.kernels.xbrl_factor_ops import sector_ranks

    ranks = sector_ranks(factors, SECTOR_IDS)
    count = np.isfinite(ranks).sum(axis=-1)
    return np.divide(np.nansum(ranks, axis=-1), count, out=np.zeros(count.shape, dtype=np.float32), where=count >= 2)


def fetch_accounting(directory: Path) -> None:
    """Pin only cutoff-qualified XBRL facts and periodic accession metadata; no filing text."""
    from bayn_research.models import sec_nlp_lazy_prices as sec

    directory.mkdir(mode=0o700)
    client = sec.SecClient()
    ciks = sec.resolve_ciks(client, STOCKS)

    def save(symbol: str) -> None:
        issuers = []
        for cik in ciks[symbol]:
            filings = sec.archive_filings(client, symbol, cik, DEV_END)
            packet = client.json(f"https://data.sec.gov/api/xbrl/companyfacts/CIK{cik}.json")
            if str(packet["cik"]).zfill(10) != cik:
                raise ValueError(f"Company Facts issuer does not match {symbol}")
            original = {(f.accession, f.filed, f.period_end) for f in filings}
            facts = [f for f in sec.companyfacts_rows(packet, DEV_END) if (f.accession, f.filed, f.end) in original]
            issuers.append({"cik": cik, "filings": [asdict(f) for f in filings], "facts": [asdict(f) for f in facts]})
        raw = json.dumps(issuers, sort_keys=True, separators=(",", ":"), allow_nan=False).encode()
        (directory / f"{symbol}.json.gz").write_bytes(gzip.compress(raw, mtime=0))

    with ThreadPoolExecutor(max_workers=6) as pool:
        list(pool.map(save, STOCKS))


def prepare(pack_path: Path, accounting: Path, output: Path) -> dict:
    from bayn_research.data.alpha43 import QUALITY, original_quality
    from bayn_research.models import sec_nlp_lazy_prices as sec

    pack = open_pack(pack_path, pack_path.name)
    if pack.manifest["kind"] != "archive":
        raise ValueError("ALPHA-45 requires the verified development archive")
    with np.load(pack.path / "daily.npz", allow_pickle=False) as archive:
        dates = archive["equity_dates"]
        check_sessions(dates)
        symbols, mask = archive["equity_symbols"], archive["stock_mask"]
        if tuple(sorted(symbols[mask])) != STOCKS:
            raise ValueError("registered ALPHA-45 universe changed")
        index = {s: i for i, s in enumerate(symbols)}
        bars = archive["equity_bars"][:, [index[s] for s in SYMBOLS]]
        baseline = archive["baseline"]

    probes = probe_days(len(dates))
    digests = {}
    by_stock = []
    for symbol in STOCKS:
        raw = (accounting / f"{symbol}.json.gz").read_bytes()
        digests[symbol] = hashlib.sha256(raw).hexdigest()
        filings, facts = [], []
        for issuer in json.loads(gzip.decompress(raw)):
            original = [sec.Filing(**f) for f in issuer["filings"]]
            if any(
                f.symbol != symbol
                or f.cik != issuer["cik"]
                or f.filed > DEV_END
                or sec.parse_edgar_acceptance_et(f.accepted, f.filed)[0] > DEV_END
                for f in original
            ):
                raise ValueError(f"unexpected filing provenance for {symbol}")
            keys = {(f.accession, f.filed, f.period_end) for f in original}
            vintages = [sec.Fact(**f) for f in issuer["facts"]]
            if any((f.accession, f.filed, f.end) not in keys for f in vintages):
                raise ValueError(f"non-original filing vintage for {symbol}")
            filings.extend(original)
            facts.extend(vintages)
        if not facts or len({f.accession for f in filings}) != len(filings):
            raise ValueError(f"missing original-vintage facts or duplicate filing for {symbol}")
        variants = [facts, *(shock_facts(facts, filings, str(dates[i])) for i in probes)]
        columns = [QUALITY.index(factor) for factor in FACTORS]
        by_stock.append([original_quality(dates, filings, variant)[:, columns] for variant in variants])

    factors = np.asarray(by_stock).transpose(1, 2, 0, 3)
    quality, *shocks = map(quality_scores, factors)
    output.mkdir(mode=0o700)
    path = output / "panel.npz"
    np.savez_compressed(
        path, dates=dates, symbols=SYMBOLS, bars=bars, baseline=baseline, quality=quality, filing_shocks=shocks
    )
    digest = sha256_file(path)
    read_panel(path, digest)
    result = {
        "pack_sha256": pack.sha256,
        "archive_daily_sha256": pack.manifest["files"]["daily.npz"],
        "panel_sha256": digest,
        "issuer_sources_sha256": sec._sha(digests),
        "factor_observations": dict(zip(FACTORS, np.isfinite(factors[0]).sum(axis=(0, 1)).tolist(), strict=True)),
        "n_origins": len(digests),
    }
    (output / "inputs.json").write_text(json.dumps(result, indent=2, sort_keys=True) + "\n")
    return result
