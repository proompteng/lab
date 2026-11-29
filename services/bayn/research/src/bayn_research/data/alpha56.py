"""Admit only the registered development equity/ETF matrix and filing-derived snapshots."""

import datetime as dt
from dataclasses import dataclass
from pathlib import Path

import numpy as np

from bayn_research.data.alpha34_equities import STOCKS
from bayn_research.data.alpha44 import filing_pivot, snapshots
from bayn_research.experiments.alpha56_protocol import ETFS, QMJ_NAMES, extra_pivots
from bayn_research.kernels.xbrl_factor_ops import load_company_facts
from bayn_research.models.alpha42_features import Panel, read_panel
from bayn_research.models.alpha56_sleeve5 import qmj_quarters
from bayn_research.playground.dev_pack import sha256_file


@dataclass(frozen=True)
class StudyPanel(Panel):
    quality: np.ndarray
    shocked_quality: np.ndarray

    @property
    def spy(self):
        return self.etfs[:, ETFS.index("SPY")]

    @property
    def shy(self):
        return self.etfs[:, ETFS.index("SHY")]


def load_market_panel(path: Path, digest: str, *, warmup: int) -> Panel:
    if sha256_file(path) != digest:
        raise ValueError("ALPHA-56 market panel digest mismatch")
    panel = read_panel(path, etf_roster=ETFS)
    if not np.isfinite(panel.baseline[:warmup]).all():
        raise ValueError("ALPHA-56 missing development warmup baseline")
    for symbol in ("SHY", "SPY", "TLT", "HYG", "IEF", "USO", "GLD", "IWM", "QQQ", "DIA", "UUP"):
        if not np.isfinite(panel.etfs[:, ETFS.index(symbol)]).all():
            raise ValueError(f"ALPHA-56 missing required ETF quotes: {symbol}")
    if np.isfinite(
        panel.stocks[(panel.dates >= "2020-03-31") & (panel.dates < "2020-04-06"), STOCKS.index("RTX")]
    ).any():
        raise ValueError("ALPHA-56 RTX merger quote gap not preserved")
    return panel


def filing_offsets(length, warmup):
    return (filing_pivot(length, warmup=warmup), *extra_pivots(length))


def qmj_snapshots(dates, entities, pivot, shock=1):
    return snapshots(dates, entities, pivot, shock, evaluate=qmj_quarters, width=len(QMJ_NAMES))


def build_filings(dates, facts: Path, dest: Path, *, warmup: int) -> dict:
    offsets = filing_offsets(len(dates), warmup)
    pivots = tuple(dt.date.fromisoformat(dates[i]) for i in offsets)
    factors, shocks, digests = [], tuple([] for _ in pivots), {}
    rng = np.random.default_rng(56)
    for symbol in STOCKS:
        path = facts / f"{symbol}.json.gz"
        entities = load_company_facts(path)
        if not any(entities.values()):
            raise ValueError(f"{symbol}: no original-vintage filings")
        factors.append(qmj_snapshots(dates, entities, pivots[0]))
        for pivot, rows in zip(pivots, shocks, strict=True):
            rows.append(qmj_snapshots(dates, entities, pivot, rng.uniform(0.25, 3.5)))
        digests[symbol] = sha256_file(path)
    factors = np.stack(factors, axis=1)
    np.savez_compressed(
        dest,
        quality=factors,
        **{str(offset): np.stack(rows, axis=1) for offset, rows in zip(offsets, shocks, strict=True)},
    )
    return {
        "filings_sha256": sha256_file(dest),
        "facts_sha256": digests,
        "factor_stock_sessions": dict(zip(QMJ_NAMES, np.isfinite(factors).sum(axis=(0, 1)).tolist(), strict=True)),
        "filing_shock_first_filed": list(str(dates[i]) for i in offsets),
    }


def load_study(directory: Path, binding: dict, *, warmup: int):
    panel = load_market_panel(directory / "panel.npz", binding["panel_sha256"], warmup=warmup)
    offsets = filing_offsets(len(panel.dates), warmup)
    path = directory / "filings.npz"
    if sha256_file(path) != binding["filings_sha256"]:
        raise ValueError("ALPHA-56 filing snapshots changed after preparation")
    with np.load(path, allow_pickle=False) as archive:
        if archive.files != ["quality", *map(str, offsets)]:
            raise ValueError("unexpected ALPHA-56 filing snapshot members")
        quality = archive["quality"]
        shocks = tuple((i, archive[str(i)]) for i in offsets)
    expected = (len(panel.dates), len(STOCKS), len(QMJ_NAMES))
    if any(
        arr.shape != expected or arr.dtype != np.float64 or np.isinf(arr).any()
        for arr in (quality, *(v for _, v in shocks))
    ):
        raise ValueError("invalid ALPHA-56 quality snapshot shape or values")
    for i, changed in shocks:
        # The first potentially affected feature follows a complete subsequent trading session.
        if quality[: i + 2].tobytes() != changed[: i + 2].tobytes() or np.array_equal(quality, changed, equal_nan=True):
            raise ValueError("ALPHA-56 original-vintage shock did not isolate the post-filing suffix")
    return StudyPanel(
        panel.dates, panel.stocks, panel.etf_symbols, panel.etfs, panel.baseline, quality, shocks[0][1]
    ), shocks[1:]
