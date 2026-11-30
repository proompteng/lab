"""Admit ALPHA-44's registered equity inputs; retain filing metadata only locally."""

from __future__ import annotations

import datetime as dt
import gzip
import json
import math
from concurrent.futures import ThreadPoolExecutor
from dataclasses import astuple, dataclass, replace
from itertools import pairwise
from pathlib import Path

import numpy as np

from bayn_research.data.alpha34_equities import STOCKS, SYMBOLS, check_sessions
from bayn_research.experiments.alpha44_protocol import FACTORS, WARMUP
from bayn_research.kernels import xbrl_factor_ops as xbrl
from bayn_research.models import sec_nlp_lazy_prices as sec
from bayn_research.models.alpha42_features import read_panel
from bayn_research.playground.dev_pack import open_pack, sha256_file


@dataclass(frozen=True)
class Panel:
    dates: np.ndarray
    stocks: np.ndarray
    spy: np.ndarray
    shy: np.ndarray
    baseline: np.ndarray
    quality: np.ndarray
    shocked_quality: np.ndarray


def filing_pivot(length: int, *, warmup=WARMUP) -> int:
    return warmup + (length - warmup) // 2


def quarters(book: xbrl.Book, end: dt.date) -> tuple[float, ...]:
    ends = sorted(book["assets"])[-16:]
    previous = {day: prior for prior, day in pairwise(ends) if 60 <= (day - prior).days <= 120}

    def assets(day):
        return book["assets"].get(day, {}).get(None, (0, math.nan))[1]

    def quarter(key, day):
        return xbrl._quarter(book[key], day, previous.get(day)) if day is not None else math.nan

    def roa(day):
        return xbrl._ratio(quarter("income", day), assets(day))

    surprises = [roa(day) - roa(xbrl._year_ago(ends, day)) for day in ends]
    history = [value for value in surprises[:-1] if math.isfinite(value)][-8:]
    scale = float(np.std(history, ddof=1)) if len(history) >= 4 else math.nan
    gross = quarter("gross", end)
    if not math.isfinite(gross):
        gross = quarter("revenue", end) - quarter("cost", end)
    cash, income, a = quarter("cash", end), quarter("income", end), assets(end)
    return (
        xbrl._ratio(gross, a),
        roa(end),
        xbrl._ratio(cash, a),
        xbrl._ratio(cash - income, a),
        xbrl._ratio(surprises[-1], scale),
    )


def original_facts(
    client: sec.SecClient, symbol: str, cik: str, *, through: str = sec.CANONICAL_DEV_CUTOFF
) -> tuple[xbrl.XbrlFact, ...]:
    # ALPHA-35 accession matching, without fetching the unused filing text.
    filings = sec.archive_filings(client, symbol, cik, through)
    reported = {f.accession: (f.filed, f.period_end) for f in filings}
    facts = xbrl.parse_admitted_company_facts(
        client.json(f"https://data.sec.gov/api/xbrl/companyfacts/CIK{cik}.json"), cik, through=xbrl.iso(through)
    )
    return tuple(f for f in facts if reported.get(f.accession) == (f.filed.isoformat(), f.end.isoformat()))


def encode_original_facts(entities: dict[str, tuple[xbrl.XbrlFact, ...]]) -> bytes:
    original = {cik: [astuple(fact) for fact in facts] for cik, facts in entities.items()}
    raw = json.dumps(original, default=dt.date.isoformat, separators=(",", ":"), allow_nan=False).encode()
    return gzip.compress(raw, mtime=0)


def fetch_facts(directory: Path) -> None:
    """Galactic only: shared SEC rate limiter; persist only original dev vintages."""
    client = sec.SecClient()
    ciks = sec.resolve_ciks(client, STOCKS)
    directory.mkdir(mode=0o700, parents=True, exist_ok=True)

    def fetch(symbol: str) -> None:
        path = directory / f"{symbol}.json.gz"
        if path.exists():
            if tuple(xbrl.load_company_facts(path)) != ciks[symbol]:
                raise ValueError(f"{symbol}: cached issuer identities differ from SEC")
            return
        original = {cik: original_facts(client, symbol, cik) for cik in ciks[symbol]}
        if not any(original.values()):
            raise ValueError(f"{symbol}: no original-period SEC Company Facts")
        temporary = path.with_suffix(".partial")
        temporary.write_bytes(encode_original_facts(original))
        temporary.replace(path)

    with ThreadPoolExecutor(max_workers=6) as executor:
        list(executor.map(fetch, STOCKS))


def snapshots(dates, entities, pivot, shock, *, evaluate=quarters, width=None) -> np.ndarray:
    if shock != 1:
        # Perturb original accounting events, not precomputed daily scores. Assets
        # stay positive while income and operating cash move in opposite directions.
        entities = {
            cik: tuple(
                replace(f, value=f.value * (shock if f.concept == "income" else 1 / shock))
                if f.filed >= pivot and f.concept in {"income", "cash", "gross"}
                else f
                for f in records
            )
            for cik, records in entities.items()
        }
    return xbrl.align_snapshots(
        dates, entities, len(FACTORS) if width is None else width, evaluate, first_reported=True
    )


def prepare(pack_path: Path, facts: Path, output: Path, *, warmup=WARMUP) -> dict:
    pack = open_pack(pack_path, pack_path.name)
    if pack.manifest["kind"] != "archive":
        raise ValueError("ALPHA-44 requires the registered archive")
    # The ALPHA-42 loader independently checks the calendar, equity roster and OHLCV.
    with np.load(pack.path / "daily.npz", allow_pickle=False) as daily:
        import io

        from bayn_research.models.alpha42_features import MEMBERS

        buffer = io.BytesIO()
        np.savez(buffer, **{name: daily[name] for name in sorted(MEMBERS)})
        buffer.seek(0)
        panel = read_panel(buffer)
    return assemble_panel(panel, facts, output, warmup=warmup) | {
        "pack_sha256": pack.sha256,
        "daily_sha256": pack.manifest["files"]["daily.npz"],
    }


def assemble_panel(panel, facts, output, *, warmup, evaluate=quarters, factors=FACTORS, extra_pivots=()) -> dict:
    offsets = (filing_pivot(len(panel.dates), warmup=warmup), *extra_pivots)
    pivots = [dt.date.fromisoformat(panel.dates[i]) for i in offsets]
    base, facts_sha256 = [], {}
    shocks = [[] for _ in offsets]
    rngs = [np.random.default_rng(44 + i) for i in range(len(offsets))]
    for symbol in STOCKS:
        path = facts / f"{symbol}.json.gz"
        entities = xbrl.load_company_facts(path)
        if not any(entities.values()):
            raise ValueError(f"{symbol}: no original-period SEC Company Facts")
        base.append(snapshots(panel.dates, entities, pivots[0], 1, evaluate=evaluate, width=len(factors)))
        for pivot, rng, changed in zip(pivots, rngs, shocks, strict=True):
            changed.append(
                snapshots(panel.dates, entities, pivot, rng.uniform(0.25, 3.5), evaluate=evaluate, width=len(factors))
            )
        facts_sha256[symbol] = sha256_file(path)
    quality = np.stack(base, axis=1)
    output.mkdir(mode=0o700)
    target = output / "panel.npz"
    np.savez_compressed(
        target,
        dates=panel.dates,
        symbols=SYMBOLS,
        bars=np.concatenate(
            (panel.stocks, panel.etfs[:, [panel.etf_symbols.index(s) for s in ("SPY", "SHY")]]), axis=1
        ),
        baseline=panel.baseline,
        quality=quality,
        shocked_quality=np.stack(shocks[0], axis=1),
    )
    digest = sha256_file(target)
    load_panel(target, digest, warmup=warmup)
    binding = {
        "panel_sha256": digest,
        "facts_sha256": facts_sha256,
        "factor_stock_sessions": dict(zip(factors, np.isfinite(quality).sum(axis=(0, 1)).tolist(), strict=True)),
        "filing_shock_first_filed": pivots[0].isoformat(),
    }
    if extra_pivots:
        target = output / "filing-probes.npz"
        np.savez_compressed(
            target, **{str(i): np.stack(rows, axis=1) for i, rows in zip(extra_pivots, shocks[1:], strict=True)}
        )
        binding["filing_probes_sha256"] = sha256_file(target)
    return binding


def load_panel(path: Path, digest: str, *, warmup=WARMUP) -> Panel:
    if sha256_file(path) != digest:
        raise ValueError("ALPHA-44 equity and XBRL input digest mismatch")
    with np.load(path, allow_pickle=False) as archive:
        expected = {"dates", "symbols", "bars", "baseline", "quality", "shocked_quality"}
        if len(archive.files) != len(expected) or set(archive.files) != expected:
            raise ValueError("unexpected equity or accounting members")
        dates = archive["dates"]
        check_sessions(dates)
        if tuple(archive["symbols"].tolist()) != SYMBOLS:
            raise ValueError("panel is not the registered 138 stocks plus SPY and SHY")
        bars, baseline, quality, changed = (archive[key] for key in ("bars", "baseline", "quality", "shocked_quality"))
    if (
        bars.shape != (len(dates), len(SYMBOLS), 6)
        or not np.array_equal(np.isfinite(bars), np.broadcast_to(np.isfinite(bars[..., :1]), bars.shape))
        or not np.isfinite(bars[:, -2:]).all()
        or np.isinf(bars).any()
        or (bars[..., [0, 1, 2, 3, 5]][np.isfinite(bars[..., 0])] <= 0).any()
        or baseline.shape != (len(dates), 2)
        or not np.isfinite(baseline).all()
        or (baseline <= -1).any()
        or quality.shape != (len(dates), len(STOCKS), len(FACTORS))
        or changed.shape != quality.shape
        or any(arr.dtype != np.float64 or np.isinf(arr).any() for arr in (bars, baseline, quality, changed))
    ):
        raise ValueError("invalid ALPHA-44 panel shapes, quotes, baseline or factors")
    if np.isfinite(bars[(dates >= "2020-03-31") & (dates <= "2020-04-03"), STOCKS.index("RTX"), 0]).any():
        raise ValueError("RTX corporate-action gap was not preserved")
    pivot = filing_pivot(len(dates), warmup=warmup)
    if quality[: pivot + 2].tobytes() != changed[: pivot + 2].tobytes() or np.array_equal(
        quality, changed, equal_nan=True
    ):
        raise ValueError("future filing shock must change the suffix only after a full session")
    return Panel(dates, bars[:, :-2], bars[:, -2], bars[:, -1], baseline, quality, changed)


def load_filing_probes(path, digest, panel, pivots):
    if sha256_file(path) != digest:
        raise ValueError("filing probe digest mismatch")
    with np.load(path, allow_pickle=False) as archive:
        if archive.files != [str(pivot) for pivot in pivots]:
            raise ValueError("unexpected filing probes")
        probes = tuple((pivot, archive[str(pivot)]) for pivot in pivots)
    for pivot, values in probes:
        if (
            values.shape != panel.quality.shape
            or values.dtype != np.float64
            or np.isinf(values).any()
            or values[: pivot + 2].tobytes() != panel.quality[: pivot + 2].tobytes()
            or np.array_equal(values, panel.quality, equal_nan=True)
        ):
            raise ValueError("filing probe changed the admitted prefix or left the suffix unchanged")
    return probes
