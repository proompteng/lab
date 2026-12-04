"""Admit the SHA-pinned equity and filing tapes without opening sealed or crypto data."""

import io
import json
import tempfile
import zipfile
from pathlib import Path

import numpy as np

from bayn_research.data.alpha34_equities import STOCKS, check_sessions
from bayn_research.data.alpha44 import assemble_panel, load_filing_probes, load_panel
from bayn_research.experiments.alpha58_protocol import probe_pivots, read_returns
from bayn_research.experiments.alpha65_protocol import (
    CONTROL_INDEX,
    DAILY_SHA256,
    EXACT_DAILY_MANIFEST,
    MACRO_ETFS,
    ORIGINAL_INPUT_KEY,
    ORIGINAL_INPUTS,
    PANEL_SHA256,
)
from bayn_research.models.alpha42_features import WARMUP, Panel
from bayn_research.playground.dev_pack import SHA256, sha256_file

CONTROL_PREFIX = "bayn-research-results/ALPHA-58"
LIMIT = 12 * 1024**2


def control_artifacts(*names):
    from bayn_research.experiments.alpha56_formal import read_object

    key = f"{CONTROL_PREFIX}/{CONTROL_INDEX}.artifact-index.json"
    index = json.loads(read_object(key, CONTROL_INDEX, 16_384))
    outputs = []
    for name in names:
        row = index[name]
        sha, size = row["sha256"], row["bytes"]
        key = f"{CONTROL_PREFIX}/{sha}.{name}"
        if not SHA256.fullmatch(sha) or row["uri"] != f"s3://agents-artifacts/{key}" or not 0 < size <= LIMIT:
            raise ValueError("invalid ALPHA-58 evidence descriptor")
        raw = read_object(key, sha, size)
        if len(raw) != size:
            raise ValueError(f"ALPHA-58 {name} length mismatch")
        outputs.append(raw)
    return tuple(outputs)


def verify_binding(binding):
    if (
        binding["daily_sha256"] != DAILY_SHA256
        or binding["panel_sha256"] != PANEL_SHA256
        or binding["pack_sha256"] != EXACT_DAILY_MANIFEST
        or binding["original_inputs_sha256"] != ORIGINAL_INPUTS
        or binding["control_index_sha256"] != CONTROL_INDEX
    ):
        raise ValueError("ALPHA-65 must use the registered development tape and frozen ALPHA-58 references")


def read_market(archive):
    with np.load(archive, allow_pickle=False) as data:
        dates = data["dates"]
        check_sessions(dates)
        symbols = data["symbols"]
        stock = np.isin(symbols, STOCKS)
        etfs = tuple(symbols[~stock].tolist())
        if (
            set(data.files) != {"dates", "symbols", "bars", "baseline"}
            or tuple(symbols[stock]) != STOCKS
            or not {"SPY", *MACRO_ETFS}.issubset(etfs)
            or len(etfs) != 23
            or len(set(etfs)) != len(etfs)
        ):
            raise ValueError("not the archived 138-stock, 23-ETF development slice")
        bars = data["bars"]
        return Panel(dates, bars[:, stock], etfs, bars[:, ~stock], data["baseline"])


def prepare(output: Path):
    from bayn_research.experiments.alpha42_eval import write_json
    from bayn_research.experiments.alpha56_formal import read_object
    from bayn_research.experiments.run_alpha58 import add_filing_probes

    control_inputs, control_phases = control_artifacts("inputs.json", "phases.npz")
    reference = json.loads(control_inputs)
    raw = read_object(ORIGINAL_INPUT_KEY, ORIGINAL_INPUTS, LIMIT)
    with zipfile.ZipFile(io.BytesIO(raw)) as source, tempfile.TemporaryDirectory() as directory:
        market = read_market(io.BytesIO(source.read("panel.npz")))
        facts = Path(directory)
        with zipfile.ZipFile(io.BytesIO(source.read("filings.zip"))) as filings:
            names = [f"{stock}.json.gz" for stock in STOCKS]
            if sorted(filings.namelist()) != sorted(names):
                raise ValueError("original filings archive roster mismatch")
            for stock, name in zip(STOCKS, names, strict=True):
                file = facts / name
                file.write_bytes(filings.read(name))
                if sha256_file(file) != reference["facts_sha256"][stock]:
                    raise ValueError(f"original-vintage facts differ from frozen ALPHA-58: {stock}")
        binding = assemble_panel(market, facts, output, warmup=WARMUP) | {
            "pack_sha256": reference["pack_sha256"],
            "daily_sha256": reference["daily_sha256"],
            "original_inputs_sha256": ORIGINAL_INPUTS,
            "control_index_sha256": CONTROL_INDEX,
        }
        verify_binding(binding)
        binding = add_filing_probes(facts, output, binding)
        (output / "calendar.parquet").write_bytes(source.read("calendar.parquet"))
    # Export only conditioning quotes that the SHA-verified accounting panel does not carry.
    names = [market.etf_symbols.index(symbol) for symbol in MACRO_ETFS]
    np.savez_compressed(output / "macro-etfs.npz", closes=market.etfs[:, names, 3])
    (output / "control-phases.npz").write_bytes(control_phases)
    for name, key in (
        ("macro-etfs.npz", "etf_sha256"),
        ("control-phases.npz", "control_phase_sha256"),
        ("calendar.parquet", "calendar_sha256"),
    ):
        binding[key] = sha256_file(output / name)
    write_json(output / "inputs.json", binding)
    return binding


def load_inputs(root, binding):
    verify_binding(binding)
    panel = load_panel(root / "panel.npz", binding["panel_sha256"], warmup=WARMUP)
    probes = dict(
        load_filing_probes(
            root / "filing-probes.npz",
            binding["filing_probes_sha256"],
            panel,
            probe_pivots(len(panel.dates)),
        )
    )
    for name, digest in (
        ("macro-etfs.npz", binding["etf_sha256"]),
        ("control-phases.npz", binding["control_phase_sha256"]),
    ):
        if sha256_file(root / name) != digest:
            raise ValueError(f"ALPHA-65 input digest mismatch: {name}")
    with np.load(root / "macro-etfs.npz", allow_pickle=False) as archive:
        closes = archive["closes"]
    if closes.shape != (len(panel.dates), len(MACRO_ETFS)) or not (np.isfinite(closes) & (closes > 0)).all():
        raise ValueError("missing conditioning ETF closes")
    if not np.array_equal(closes[:, MACRO_ETFS.index("SHY")], panel.shy[:, 3]):
        raise ValueError("conditioning quotes disagree with the registered SHY tape")
    with np.load(root / "control-phases.npz", allow_pickle=False) as archive:
        if not np.array_equal(archive["dates"], panel.dates[WARMUP:]):
            raise ValueError("frozen ALPHA-58 control does not match the review calendar")
        _, control, _ = read_returns(archive)
    return panel, closes, probes, control
