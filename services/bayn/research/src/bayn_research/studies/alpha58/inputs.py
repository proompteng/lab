"""Admit the ALPHA-58 frozen release and the Galactic-only holdout panel."""

import gzip
import json
from concurrent.futures import ThreadPoolExecutor
from datetime import date
from hashlib import sha256
from pathlib import Path

import numpy as np

from bayn_research.data.alpha34_equities import DEV_END, DEV_START, SESSIONS, STOCKS, SYMBOLS
from bayn_research.data.alpha44 import assemble_panel, encode_original_facts, load_panel, original_facts, quarters
from bayn_research.experiments.alpha44_protocol import FACTORS
from bayn_research.experiments.alpha50_protocol import LABELS, PRIMARY_INDEX
from bayn_research.experiments.alpha54_formal import read_object
from bayn_research.experiments.run_alpha58 import verify_panel_binding
from bayn_research.kernels.xbrl_factor_ops import align_admitted_filing_events
from bayn_research.models.alpha42_features import WARMUP
from bayn_research.models.alpha42_features import Panel as MarketPanel
from bayn_research.models.sec_nlp_lazy_prices import SecClient, resolve_ciks

PREFIX = "bayn-research-results/ALPHA-58"
INDEX = "7fe03c0514e8e543afbdf111e1672e328c117cc4c5a4e64180bfbd30d6ce2ebd"
FIRST, LAST, HOLDOUT_SESSIONS = "2024-01-02", "2026-11-25", 729


def stage_frozen_release(directory: Path) -> tuple[dict, dict, dict]:
    index = json.loads(read_object(f"{PREFIX}/{INDEX}.artifact-index.json", INDEX, 16_384))
    raw = {}
    for label, row in index.items():
        name = {"formal": "formal.json.gz", "preregistration": "preregistration.json"}.get(label, label)
        key = f"{PREFIX}/{row['sha256']}.{name}"
        if row["uri"] != f"s3://agents-artifacts/{key}":
            raise ValueError(f"incorrect ALPHA-58 artifact URI: {label}")
        raw[label] = read_object(key, row["sha256"], row["bytes"])
        if len(raw[label]) != row["bytes"]:
            raise ValueError(f"incorrect ALPHA-58 artifact length: {label}")
    binding = json.loads(raw["inputs.json"])
    verify_panel_binding(binding)
    (directory / "checkpoint.npz").write_bytes(raw["checkpoint.npz"])
    formal = json.loads(gzip.decompress(raw["formal"]))
    registry = formal["registry"]["registry.json"]
    (directory / "registry.json").write_text(json.dumps(registry))
    primary_id = registry["records"][0]["cohort"]["memberIds"][PRIMARY_INDEX]
    primary = formal["formal"][f"{primary_id}.input.json"]
    if primary["manifest"]["universe"] != list(STOCKS) or len(registry["records"][0]["cohort"]["memberIds"]) != len(
        LABELS
    ):
        raise ValueError("frozen recursive input does not cover the registered family")
    return index, binding, primary


def require_prefix(name: str, rebuilt: np.ndarray, registered: np.ndarray) -> None:
    prefix = rebuilt[:SESSIONS]
    if prefix.shape != registered.shape or prefix.dtype != registered.dtype or prefix.tobytes() != registered.tobytes():
        raise ValueError(f"sealed rebuild changed the registered {name} prefix")


def load_market(path: Path) -> tuple[np.ndarray, np.ndarray, np.ndarray]:
    with gzip.open(path, "rt") as stream:
        doc = json.load(stream)
    dates = np.asarray(doc["dates"])
    if (
        doc["schemaVersion"] != "bayn.alpha58.holdout-market.v1"
        or tuple(doc["symbols"]) != SYMBOLS
        or dates.shape != (SESSIONS + HOLDOUT_SESSIONS,)
        or dates[0] != DEV_START
        or dates[SESSIONS - 1] != DEV_END
        or dates[SESSIONS] != FIRST
        or dates[-1] != LAST
        or not np.array_equal(dates.astype("datetime64[D]").astype(str), dates)
        or (dates[1:] <= dates[:-1]).any()
    ):
        raise ValueError("invalid ALPHA-58 sealed SIP calendar or stock roster")
    bars = np.array(
        [[bar if bar is not None else [np.nan] * 6 for bar in day] for day in doc["bars"]], dtype=np.float64
    )
    baseline = np.asarray(doc["baseline"], dtype=np.float64)
    if (
        bars.shape != (len(dates), len(SYMBOLS), 6)
        or np.isinf(bars).any()
        or not np.array_equal(np.isfinite(bars), np.broadcast_to(np.isfinite(bars[..., :1]), bars.shape))
        or not np.isfinite(bars[:, -2:]).all()
        or baseline.shape != (len(dates), 2)
        or not np.isfinite(baseline).all()
        or (baseline <= -1).any()
    ):
        raise ValueError("invalid ALPHA-58 SIP OHLCV/VWAP or baseline coverage")
    return dates, bars, baseline


def load_quality(dates: np.ndarray, dev_facts: Path, frozen_facts: dict[str, str]) -> np.ndarray:
    client = SecClient()
    ciks = resolve_ciks(client, STOCKS)
    sessions = dates.astype("datetime64[D]")
    cutoff = date.fromisoformat(DEV_END)
    dev_facts.mkdir(mode=0o700)

    def quality(symbol: str) -> np.ndarray:
        filings = {cik: original_facts(client, symbol, cik, through=LAST) for cik in ciks[symbol]}
        raw = encode_original_facts(
            {cik: tuple(f for f in facts if f.filed <= cutoff) for cik, facts in filings.items()}
        )
        if sha256(raw).hexdigest() != frozen_facts[symbol]:
            raise ValueError(f"{symbol}: original-vintage development filing digest mismatch")
        (dev_facts / f"{symbol}.json.gz").write_bytes(raw)
        return align_admitted_filing_events(sessions, filings, len(FACTORS), quarters, first_reported=True)

    with ThreadPoolExecutor(max_workers=6) as executor:
        return np.stack(list(executor.map(quality, STOCKS)), axis=1)


def verify_development_prefix(directory, dates, bars, baseline, quality, panel_sha256):
    # Rebuild the exact development NPZ from the one export's prefix and verified dev filings.
    # The frozen digest, not the rebuilt prefix itself, is the independent reference.
    dev = MarketPanel(dates[:SESSIONS], bars[:SESSIONS, :-2], SYMBOLS[-2:], bars[:SESSIONS, -2:], baseline[:SESSIONS])
    output = directory / "dev-panel"
    assemble_panel(dev, directory / "dev-facts", output, warmup=WARMUP)
    panel = load_panel(output / "panel.npz", panel_sha256, warmup=WARMUP)
    require_prefix("original-vintage XBRL quality", quality, panel.quality)
