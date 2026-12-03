"""Prepare ALPHA-56 market bytes and ALPHA-44 original-vintage filing signals for ALPHA-60."""

import datetime as dt
import gzip
import json
import re
import zipfile
from dataclasses import dataclass
from pathlib import Path

import numpy as np

from bayn_research.data.alpha34_equities import DEV_END, STOCKS, check_sessions
from bayn_research.data.alpha44 import snapshots
from bayn_research.experiments.alpha60_protocol import ETFS, FACTORS, WARMUP
from bayn_research.kernels.xbrl_factor_ops import load_company_facts
from bayn_research.models.alpha42_features import Panel, read_panel
from bayn_research.playground.dev_pack import sha256_file


@dataclass(frozen=True)
class StudyPanel(Panel):
    quality: np.ndarray

    @property
    def spy(self):
        return self.etfs[:, ETFS.index("SPY")]

    @property
    def shy(self):
        return self.etfs[:, ETFS.index("SHY")]


def probe_days(length):
    return tuple(WARMUP + (length - WARMUP) * i // 4 for i in (1, 2, 3))


def load_market(path: Path, digest: str, *, warmup: int = WARMUP):
    if sha256_file(path) != digest:
        raise ValueError("ALPHA-60 market panel SHA-256 mismatch")
    market = read_panel(path, etf_roster=ETFS)
    if (
        warmup != WARMUP
        or not np.isfinite(market.baseline).all()
        or (market.baseline <= -1).any()
        or not np.isfinite(market.etfs[:, [ETFS.index(s) for s in ("SPY", "SHY", "HYG", "IEF", "TLT")]]).all()
    ):
        raise ValueError("ALPHA-60 requires complete development benchmarks and core ETF quotes")
    return market


def load_study(root, binding):
    market = load_market(root / "panel.npz", binding["panel_sha256"])
    path = root / "filings.npz"
    if sha256_file(path) != binding["filings_sha256"]:
        raise ValueError("ALPHA-60 original-vintage filing SHA-256 mismatch")
    pivots = probe_days(len(market.dates))
    with np.load(path, allow_pickle=False) as data:
        if sorted(data.files) != sorted(("quality", *map(str, pivots))):
            raise ValueError("unexpected ALPHA-60 filing packet members")
        quality = data["quality"]
        shocks = {t: data[str(t)] for t in pivots}
    shape = (len(market.dates), len(STOCKS), len(FACTORS))
    if any(a.shape != shape or a.dtype != np.float64 or np.isinf(a).any() for a in (quality, *shocks.values())):
        raise ValueError("invalid ALPHA-60 filing snapshot")
    for day, shock in shocks.items():
        if quality[: day + 2].tobytes() != shock[: day + 2].tobytes() or quality.tobytes() == shock.tobytes():
            raise ValueError("filing shock did not isolate and alter the post-filing suffix")
    return StudyPanel(market.dates, market.stocks, market.etf_symbols, market.etfs, market.baseline, quality), shocks


def write_input_panel(path, **members):
    """Keep standard NPY members; contiguous per-series storage makes LZMA effective."""
    with zipfile.ZipFile(path, "w", compression=zipfile.ZIP_LZMA) as archive:
        for name, array in members.items():
            with archive.open(f"{name}.npy", "w") as stream:
                np.lib.format.write_array(stream, np.asfortranarray(array), allow_pickle=False)


def prepare(market, facts, output):
    import pyarrow as pa
    import pyarrow.parquet as pq

    from bayn_research.experiments.alpha42_eval import write_json

    digest = sha256_file(market)
    with gzip.open(market, "rt", encoding="utf-8") as stream:
        payload = json.load(stream)
    symbols = tuple(sorted((*STOCKS, *ETFS)))
    stamp = payload["calendarWitness"]
    if (
        set(payload) != {"schemaVersion", "dates", "symbols", "stocks", "bars", "baseline", "calendarWitness"}
        or payload["schemaVersion"] != "bayn.alpha56.market.v1"
        or tuple(payload["symbols"]) != symbols
        or tuple(payload["stocks"]) != STOCKS
        or not re.fullmatch(rf"{DEV_END}T[0-9]{{2}}:[0-9]{{2}}:[0-9]{{2}}Z", stamp)
        or sha256_file(market) != digest
    ):
        raise ValueError("expected the authenticated ALPHA-56 138-stock, 23-ETF development export")
    dates = np.asarray(payload["dates"])
    check_sessions(dates)
    bars = np.asarray(
        [[bar if bar is not None else [np.nan] * 6 for bar in row] for row in payload["bars"]], dtype=np.float64
    )
    output.mkdir(mode=0o700)
    panel_path = output / "panel.npz"
    write_input_panel(
        panel_path,
        equity_dates=dates,
        equity_symbols=symbols,
        equity_bars=bars,
        stock_mask=np.isin(symbols, STOCKS),
        baseline=np.asarray(payload["baseline"], dtype=np.float64),
    )
    panel_hash = sha256_file(panel_path)
    load_market(panel_path, panel_hash)
    witness = output / "calendar.parquet"
    pq.write_table(pa.table({"timestamp": [stamp]}), witness)

    pivots = probe_days(len(dates))
    sessions = {day: dt.date.fromisoformat(dates[day]) for day in pivots}
    quality, shocks, digests = [], {day: [] for day in pivots}, {}
    rng = np.random.default_rng(60)
    for stock in STOCKS:
        path = facts / f"{stock}.json.gz"
        entities = load_company_facts(path)
        if not any(entities.values()):
            raise ValueError(f"{stock}: no original-vintage company facts")
        digests[stock] = sha256_file(path)
        quality.append(snapshots(dates, entities, sessions[pivots[0]], 1))
        for day in pivots:
            shocks[day].append(snapshots(dates, entities, sessions[day], rng.uniform(0.25, 3.5)))

    filing_path = output / "filings.npz"
    quality = np.stack(quality, axis=1)
    write_input_panel(
        filing_path, quality=quality, **{str(day): np.stack(rows, axis=1) for day, rows in shocks.items()}
    )
    binding = {
        "pack_sha256": digest,
        "panel_sha256": panel_hash,
        "calendar_sha256": sha256_file(witness),
        "filings_sha256": sha256_file(filing_path),
        "facts_sha256": digests,
        "factor_stock_sessions": dict(zip(FACTORS, np.isfinite(quality).sum(axis=(0, 1)).tolist(), strict=True)),
        "filing_probe_dates": [str(dates[day]) for day in pivots],
        "etfs": list(ETFS),
    }
    load_study(output, binding)
    write_json(output / "inputs.json", binding)
    return binding
