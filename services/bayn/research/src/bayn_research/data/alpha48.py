"""Admit the registered ALPHA-39 filing pack and ALPHA-44 original facts on one equity calendar."""

import json
from pathlib import Path

import numpy as np

from bayn_research.data.alpha34_equities import STOCKS
from bayn_research.data.alpha39 import Panel as SecPanel
from bayn_research.data.alpha39 import check_bars, read_pack
from bayn_research.data.alpha44 import Panel, filing_pivot, load_panel, prepare
from bayn_research.experiments.alpha44_protocol import FACTORS
from bayn_research.experiments.alpha48_protocol import SEC_PACK_SHA256
from bayn_research.playground.dev_pack import sha256_file

SUPPLEMENT = "alpha48.npz"


def stage_market(pack: Path, facts: Path, work: Path) -> dict:
    filings = read_pack(work / "study.zip", SEC_PACK_SHA256)
    market_dir = work / "market"
    metadata_path = market_dir / "inputs.json"
    if metadata_path.is_file():
        metadata = json.loads(metadata_path.read_bytes())
    else:
        metadata = prepare(pack, facts, market_dir)
        metadata_path.write_text(json.dumps(metadata, allow_nan=False, sort_keys=True))
    market = load_panel(market_dir / "panel.npz", metadata["panel_sha256"])
    # Do not overwrite a price, baseline, or transition gap to align different archive snapshots.
    if (
        metadata["pack_sha256"] != pack.name
        or tuple(filings.symbols) != STOCKS
        or not np.array_equal(filings.dates, market.dates)
        or not np.array_equal(filings.bars, market.stocks, equal_nan=True)
        or not np.array_equal(filings.baseline, market.baseline)
    ):
        raise ValueError("ALPHA-39 filing pack and registered dev-pack do not share exact market data")
    path = work / SUPPLEMENT
    np.savez_compressed(
        path, spy=market.spy, shy=market.shy, quality=market.quality, shocked_quality=market.shocked_quality
    )
    return metadata | {"sec_pack_sha256": SEC_PACK_SHA256, "supplement_sha256": sha256_file(path)}


def load_inputs(work: Path, binding: dict) -> tuple[Panel, SecPanel]:
    if binding["sec_pack_sha256"] != SEC_PACK_SHA256:
        raise ValueError("expected the registered ALPHA-39 SEC corpus")
    filings = read_pack(work / "study.zip", SEC_PACK_SHA256)
    path = work / SUPPLEMENT
    if sha256_file(path) != binding["supplement_sha256"]:
        raise ValueError("unexpected ALPHA-48 supplement digest")
    keys = ("spy", "shy", "quality", "shocked_quality")
    with np.load(path, allow_pickle=False) as archive:
        if sorted(archive.files) != sorted(keys):
            raise ValueError("unexpected ALPHA-48 supplement members")
        spy, shy, quality, shocked = (archive[name] for name in keys)
    for etf in (spy, shy):
        if etf.shape != (len(filings.dates), 6) or not np.isfinite(etf).all():
            raise ValueError("expected complete SPY and SHY reference bars")
        check_bars(etf[:, None], (len(filings.dates), 1))
    shape = (*filings.bars.shape[:2], len(FACTORS))
    if any(a.shape != shape or a.dtype != np.float64 or np.isinf(a).any() for a in (quality, shocked)):
        raise ValueError("expected aligned, original-vintage ALPHA-44 factors")
    pivot = filing_pivot(len(filings.dates))
    if (
        binding["filing_shock_first_filed"] != filings.dates[pivot]
        or quality[: pivot + 2].tobytes() != shocked[: pivot + 2].tobytes()
        or quality.tobytes() == shocked.tobytes()
    ):
        raise ValueError("expected an effective original-vintage filing shock after a full session")
    return Panel(filings.dates, filings.bars, spy, shy, filings.baseline, quality, shocked), filings
