"""Prepare exact matched equity and original-vintage inputs and run detached ALPHA-59 on Colab CUDA."""

import argparse
import asyncio
import gzip
import hashlib
import json
import re
import zipfile
from dataclasses import replace
from pathlib import Path

import numpy as np

from bayn_research.data.alpha34_equities import DEV_END, STOCKS, check_sessions
from bayn_research.data.alpha44 import assemble_panel, fetch_facts, load_panel
from bayn_research.experiments import run_alpha44
from bayn_research.experiments.alpha42_eval import write_json
from bayn_research.experiments.alpha55_protocol import LEASE_WAIT_MINUTES, SLOT_WAIT_SECONDS
from bayn_research.experiments.alpha56_protocol import ETFS
from bayn_research.experiments.alpha59_protocol import (
    ETF_LEGS,
    EXPERIMENT,
    EXTRA_INPUTS,
    MARKET_SHA256,
    PANEL_SHA256,
    RESULT_LIMIT_BYTES,
    extra_pivots,
    load_extras,
    registration,
)
from bayn_research.experiments.run_alpha50 import ALPHA50
from bayn_research.models.alpha42_features import WARMUP, Panel
from bayn_research.playground.colab_runner import CHUNK_BYTES, ColabFailure
from bayn_research.playground.dev_pack import ROOT, sha256_file

ALPHA59 = replace(
    ALPHA50,
    experiment=EXPERIMENT,
    protocol=registration,
    registration_path=ALPHA50.registration_path.parents[1] / "alpha59" / "preregistration.json",
    runner_path=Path(__file__),
    local_sources=(
        ROOT / "scripts" / "alpha14-inputs.ts",
        Path(__file__).with_name("run_alpha42.py"),
        Path(__file__).with_name("alpha56_protocol.py"),
        Path(__file__).with_name("alpha59_formal.py"),
    ),
    sources=tuple(
        sorted(
            (
                *ALPHA50.sources,
                "experiments/alpha55_protocol.py",
                "experiments/alpha55_worker.py",
                "experiments/alpha59_protocol.py",
                "experiments/alpha59_worker.py",
                "models/alpha55_beta_neutral.py",
                "models/alpha59_etf_orthogonal.py",
            )
        )
    ),
    worker_module="bayn_research.experiments.alpha59_worker",
    extra_inputs=EXTRA_INPUTS,
    max_result_bytes=RESULT_LIMIT_BYTES + 1,
    result_compression=zipfile.ZIP_LZMA,
    result_page_bytes=CHUNK_BYTES,
    slot_wait_seconds=SLOT_WAIT_SECONDS,
    max_wait_seconds=LEASE_WAIT_MINUTES * 60,
    rank_all_gpu_specs=True,
)


def prepare(market: Path, facts: Path, output: Path) -> dict:
    import pyarrow as pa
    import pyarrow.parquet as pq

    raw = market.read_bytes()
    if hashlib.sha256(raw).hexdigest() != MARKET_SHA256:
        raise ValueError("expected the registered pinned ALPHA-56 dev-only market export")
    export = json.loads(gzip.decompress(raw))
    symbols = tuple(sorted((*STOCKS, *ETFS)))
    if (
        set(export) != {"schemaVersion", "dates", "symbols", "stocks", "bars", "baseline", "calendarWitness"}
        or export["schemaVersion"] != "bayn.alpha56.market.v1"
        or tuple(export["symbols"]) != symbols
        or tuple(export["stocks"]) != STOCKS
        or not re.fullmatch(rf"{DEV_END}T[0-9]{{2}}:[0-9]{{2}}:[0-9]{{2}}Z", export["calendarWitness"])
    ):
        raise ValueError("invalid registered ALPHA-56 roster or SIP calendar witness")
    dates = np.asarray(export["dates"])
    check_sessions(dates)
    index = {symbol: i for i, symbol in enumerate(symbols)}
    etfs = (*ETF_LEGS, "SHY")
    columns = [index[symbol] for symbol in (*STOCKS, *etfs)]
    bars = np.asarray(
        [[row[i] if row[i] is not None else [np.nan] * 6 for i in columns] for row in export["bars"]],
        dtype=np.float64,
    )
    panel = Panel(dates, bars[:, : len(STOCKS)], etfs, bars[:, len(STOCKS) :], np.asarray(export["baseline"]))
    binding = assemble_panel(panel, facts, output, warmup=WARMUP, extra_pivots=extra_pivots(len(dates)))
    if binding["panel_sha256"] != PANEL_SHA256:
        raise ValueError("market and original-vintage quality must reproduce the exact ALPHA-50 panel")
    witness = output / "calendar.parquet"
    pq.write_table(pa.table({"timestamp": [export["calendarWitness"]]}), witness)
    closes = output / "etf-closes.npz"
    np.savez_compressed(closes, dates=dates, symbols=ETF_LEGS, closes=panel.etfs[:, : len(ETF_LEGS), 3])
    binding.update(
        pack_sha256=MARKET_SHA256,
        calendar_sha256=sha256_file(witness),
        etf_closes_sha256=sha256_file(closes),
    )
    admit_inputs(output, binding)
    write_json(output / "inputs.json", binding)
    return binding


def admit_inputs(inputs, binding):
    if binding["pack_sha256"] != MARKET_SHA256 or binding["panel_sha256"] != PANEL_SHA256:
        raise ValueError("ALPHA-59 must bind the registered market export and exact ALPHA-50 panel")
    panel = load_panel(inputs / "panel.npz", binding["panel_sha256"], warmup=WARMUP)
    load_extras(inputs, binding, panel)
    return panel


async def launch(inputs, output):
    admit_inputs(inputs, json.loads((inputs / "inputs.json").read_bytes()))
    return await run_alpha44.run_colab(inputs, output, study=ALPHA59)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    sub = parser.add_subparsers(dest="command", required=True)
    commands = {
        "fetch-facts": (("directory",), fetch_facts),
        "prepare": (("market", "facts", "output"), prepare),
        "gpu": (("inputs", "output"), lambda *args: asyncio.run(launch(*args))),
    }
    for name, (fields, _) in commands.items():
        child = sub.add_parser(name)
        for field in fields:
            child.add_argument(field, type=lambda path: Path(path).resolve())
    args = parser.parse_args()
    fields, execute = commands[args.command]
    try:
        result = execute(*(getattr(args, field) for field in fields))
    except (ColabFailure, OSError, ValueError) as error:
        parser.exit(1, f"{EXPERIMENT}: {error}\n")
    if result is not None:
        print(json.dumps(result, indent=2, allow_nan=False))


if __name__ == "__main__":
    main()
