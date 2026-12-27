"""Freeze causal, equity-only SEC and market features for the ALPHA-41 Colab run."""

from __future__ import annotations

import datetime as dt
import math
from collections import Counter, deque
from dataclasses import replace
from itertools import pairwise
from pathlib import Path

import numpy as np

from bayn_research.kernels import xbrl_factor_ops as xbrl
from bayn_research.models.alpha41_edgar import DEV_START, ITEMS, Filing, Trade, acceptance, read_gzip
from bayn_research.models.edgar_pead import parse_edgar_acceptance_et
from bayn_research.models.sec_nlp_lazy_prices import CANONICAL_DEV_CUTOFF, PERIODIC_FORMS, ROSTER_SHA256, _sha

CLUSTERS = (5, 20, 60)
FACTORS = ("gross_profitability", "roa", "sue_roa", "negative_operating_accruals", "asset_growth")
SESSIONS, STOCKS = 2012, 138
_FIELDS = (
    "dates",
    "symbols",
    "sectors",
    "sector_ids",
    "bars",
    "spy",
    "shy",
    "baseline",
    "insiders",
    "events",
    "quality",
)


def decision_row(dates: np.ndarray, filing: Filing) -> int:
    # The parser honors NYSE early closes. An acceptance at the closing second is not pre-close.
    day, late = parse_edgar_acceptance_et(filing.accepted, filing.filed)
    if (
        day > CANONICAL_DEV_CUTOFF
        or filing.filed > CANONICAL_DEV_CUTOFF
        or day != acceptance(filing.accepted).date().isoformat()
    ):
        raise ValueError("Expected exact in-scope EDGAR acceptance")
    return max(dates.searchsorted(day, side="right" if late else "left"), dates.searchsorted(filing.filed))


def insider_features(dates: np.ndarray, events: list[tuple[Filing, list[Trade]]]) -> np.ndarray:
    buyers = [set() for _ in dates]
    result = np.zeros((len(dates), len(CLUSTERS) + 1))
    for filing, rows in events:
        if filing.filed < DEV_START:
            continue
        t = decision_row(dates, filing)
        if t >= len(dates):
            continue
        for trade in rows:
            result[t, -1] += trade.dollars * trade.rank
            if trade.dollars > 0 and trade.rank >= 1:
                buyers[t].add((filing.cik, trade.owner))
    for i, window in enumerate(CLUSTERS):
        active = Counter()
        history = deque()
        for t, new in enumerate(buyers):
            if len(history) == window:
                for owner in history.popleft():
                    active[owner] -= 1
                    if not active[owner]:
                        del active[owner]
            history.append(new)
            active.update(new)
            result[t, i] = len(active) if len(active) >= 2 else 0
    return result


def event_features(dates: np.ndarray, filings: list[Filing]) -> np.ndarray:
    result = np.zeros((len(dates), len(ITEMS)), dtype=np.uint8)
    seen = set()
    for filing in filings:
        if filing.form != "8-K" or filing.filed < DEV_START or filing.accession in seen:
            continue
        seen.add(filing.accession)
        t = decision_row(dates, filing)
        if t < len(dates):
            for item in filing.items:
                i = ITEMS.index(item)
                if result[t, i] == 255:
                    raise ValueError("Unreasonable EDGAR event count")
                result[t, i] += 1
    return result


def quality_snapshot(book: xbrl.Book, end: dt.date) -> tuple[float, ...]:
    ends = sorted(book["assets"])[-16:]
    prior = {b: a for a, b in pairwise(ends) if 60 <= (b - a).days <= 120}

    def assets(day):
        return book["assets"].get(day, {}).get(None, (0, math.nan))[1]

    def quarter(tag, day):
        return xbrl._quarter(book[tag], day, prior.get(day)) if day is not None else math.nan

    def gross(day):
        value = quarter("gross", day)
        return value if math.isfinite(value) else quarter("revenue", day) - quarter("cost", day)

    def trailing(read):
        day = end
        total = 0.0
        for _ in range(4):
            total += read(day)
            day = prior.get(day)
        return total

    def roa(day):
        return xbrl._ratio(quarter("income", day), assets(day))

    def seasonal(day):
        return roa(day) - roa(xbrl._year_ago(ends, day))

    history = [value for day in ends[:-1] if math.isfinite(value := seasonal(day))][-8:]
    denominator = float(np.std(history, ddof=1)) if len(history) >= 4 else math.nan
    income = trailing(lambda day: quarter("income", day))
    cash = trailing(lambda day: quarter("cash", day))
    year = xbrl._year_ago(ends, end)
    return (
        xbrl._ratio(trailing(gross), assets(end)),
        xbrl._ratio(income, assets(end)),
        xbrl._ratio(seasonal(end), denominator),
        xbrl._ratio(cash - income, assets(end)),
        xbrl._ratio(assets(end), assets(year)) - 1,
    )


def original_quality(dates: np.ndarray, entities: dict, filings: list[Filing]) -> np.ndarray:
    report = {(f.cik, f.accession): f for f in filings if f.form in PERIODIC_FORMS}
    admitted = {}
    for cik, rows in entities.items():
        original = []
        for fact in rows:
            filing = report.get((cik, fact.accession))
            if filing is not None and (filing.filed, filing.period) == (fact.filed.isoformat(), fact.end.isoformat()):
                lag_from = max(fact.filed, acceptance(filing.accepted).date())
                original.append(replace(fact, filed=lag_from))
        admitted[cik] = original
    return xbrl.align_snapshots(dates, admitted, len(FACTORS), quality_snapshot, first_reported=True)


def checked_panel(data: dict[str, np.ndarray]) -> None:
    if set(data) != set(_FIELDS):
        raise ValueError("Expected exactly the ALPHA-41 equity-only keys")
    dates = data["dates"]
    if (
        dates.shape != (SESSIONS,)
        or dates.dtype.kind != "U"
        or dates[0] != DEV_START
        or dates[-1] != CANONICAL_DEV_CUTOFF
        or any(dt.date.fromisoformat(day).isoformat() != day for day in dates)
        or not (dates[1:] > dates[:-1]).all()
    ):
        raise ValueError("Unexpected ALPHA-41 development session calendar")
    symbols, sectors, groups = data["symbols"], data["sectors"], data["sector_ids"]
    if (
        symbols.shape != (STOCKS,)
        or symbols.tolist() != sorted(set(symbols.tolist()))
        or sectors.shape != (11,)
        or sectors.tolist() != sorted(set(sectors.tolist()))
        or groups.shape != (STOCKS,)
        or groups.dtype.kind not in "iu"
        or set(groups.tolist()) != set(range(len(sectors)))
        or _sha(dict(zip(symbols.tolist(), sectors[groups].tolist(), strict=True))) != ROSTER_SHA256
    ):
        raise ValueError("ALPHA-41 requires the registered 138-stock sector map")
    for name, shape in (
        ("bars", (SESSIONS, STOCKS, 6)),
        ("spy", (SESSIONS,)),
        ("shy", (SESSIONS, 2)),
        ("baseline", (SESSIONS, 2)),
        ("insiders", (SESSIONS, STOCKS, len(CLUSTERS) + 1)),
        ("events", (SESSIONS, STOCKS, len(ITEMS))),
        ("quality", (SESSIONS, STOCKS, len(FACTORS))),
    ):
        values = data[name]
        if values.shape != shape or values.dtype.kind not in "fiu" or np.isinf(values).any():
            raise ValueError(f"Invalid ALPHA-41 {name} panel")
        if name not in ("bars", "quality") and not np.isfinite(values).all():
            raise ValueError(f"Nonfinite ALPHA-41 {name} panel")
    bars = data["bars"]
    quoted = np.isfinite(bars[..., 0])
    if (
        not np.array_equal(np.isfinite(bars), np.broadcast_to(quoted[..., None], bars.shape))
        or not quoted.any(axis=0).all()
        or (bars[quoted][:, [0, 1, 2, 3, 5]] <= 0).any()
        or (bars[quoted, 4] < 0).any()
        or (data["spy"] <= 0).any()
        or (data["shy"] <= 0).any()
        or (data["baseline"] <= -1).any()
        or (data["insiders"][..., : len(CLUSTERS)] < 0).any()
        or (data["events"] < 0).any()
    ):
        raise ValueError("Invalid equity-only price, quote or event evidence")


def read_panel(path: Path, digest: str) -> dict[str, np.ndarray]:
    from hashlib import file_digest

    with path.open("rb") as handle:
        if file_digest(handle, "sha256").hexdigest() != digest:
            raise ValueError("ALPHA-41 panel SHA-256 mismatch")
    with np.load(path, allow_pickle=False) as raw:
        if len(raw.files) != len(_FIELDS) or set(raw.files) != set(_FIELDS):
            raise ValueError("Unexpected ALPHA-41 development panel members")
        data = dict(raw)
    checked_panel(data)
    return data


def prepare(pack_path: Path, sector_path: Path, sec_path: Path, output: Path) -> dict:
    import json

    from bayn_research.playground.dev_pack import open_pack, sha256_file

    pack = open_pack(pack_path, pack_path.name)
    if pack.manifest["kind"] != "archive":
        raise ValueError("ALPHA-41 requires the registered archive")
    with np.load(pack.path / "daily.npz", allow_pickle=False) as daily:
        dates = daily["equity_dates"]
        roster, mask = daily["equity_symbols"], daily["stock_mask"]
        symbols, bars, base = roster[mask], daily["equity_bars"], daily["baseline"]
    sectors = json.loads(sector_path.read_bytes())
    group_ids = {symbol: i for i, sector in enumerate(sorted(sectors)) for symbol in sectors[sector]}
    raw = read_gzip(sec_path / "edgar.json.gz")
    if set(raw["ciks"]) != set(symbols.tolist()) or set(group_ids) != set(symbols.tolist()):
        raise ValueError("Market, accounting and SEC rosters differ")
    fields, quality, events = [], [], []
    files = [sec_path / "edgar.json.gz"]
    for symbol in symbols:
        ciks = raw["ciks"][symbol]
        issuer_trades, filings, entities = [], [], {}
        for cik in ciks:
            paths = [sec_path / f"submissions-{cik}.json.gz", sec_path / f"facts-{cik}.json.gz"]
            files.extend(paths)
            filings.extend(Filing(**row) for row in read_gzip(paths[0]))
            entities.update(xbrl.load_company_facts(paths[1]))
            issuer_trades.extend(
                (Filing(**f), [Trade(**t) for t in trades]) for f, trades in raw["trades"].get(cik, ())
            )
        fields.append(insider_features(dates, issuer_trades))
        events.append(event_features(dates, filings))
        quality.append(original_quality(dates, entities, filings))

    data = {
        "dates": dates,
        "symbols": symbols,
        "sectors": np.asarray(sorted(sectors)),
        "sector_ids": np.asarray([group_ids[s] for s in symbols]),
        "bars": bars[:, mask],
        "spy": bars[:, roster.tolist().index("SPY"), 3],
        "shy": bars[:, roster.tolist().index("SHY")][:, [0, 3]],
        "baseline": base,
        "insiders": np.stack(fields, axis=1),
        "events": np.stack(events, axis=1),
        "quality": np.stack(quality, axis=1),
    }
    checked_panel(data)
    output.mkdir(mode=0o700)
    np.savez_compressed(output / "panel.npz", **data)
    manifest = {
        "pack_sha256": pack.sha256,
        "panel_sha256": sha256_file(output / "panel.npz"),
        "sec_inputs_sha256": _sha({file.name: sha256_file(file) for file in sorted(set(files))}),
        "sec_coverage": raw["coverage"],
        "clusters_stock_days": dict(
            zip(map(str, CLUSTERS), (data["insiders"][..., :-1] > 0).sum((0, 1)).tolist(), strict=True)
        ),
        "stock_days_with_net_insider_flow": int(np.count_nonzero(data["insiders"][..., -1])),
        "accounting_stock_days": dict(zip(FACTORS, np.isfinite(data["quality"]).sum((0, 1)).tolist(), strict=True)),
        "form8k_item_stock_date_events": dict(zip(ITEMS, data["events"].sum((0, 1)).tolist(), strict=True)),
    }
    (output / "inputs.json").write_text(json.dumps(manifest, sort_keys=True, indent=2, allow_nan=False) + "\n")
    return manifest
