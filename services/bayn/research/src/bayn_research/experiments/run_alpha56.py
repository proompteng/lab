"""Prepare the registered equity-only export and run one detached ALPHA-56 Colab CUDA worker."""

import argparse
import asyncio
import gzip
import json
import re
import zipfile
from dataclasses import replace
from pathlib import Path

import numpy as np

from bayn_research.data.alpha34_equities import DEV_END, STOCKS, check_sessions
from bayn_research.data.alpha44 import fetch_facts
from bayn_research.data.alpha56 import build_filings, load_market_panel, load_study
from bayn_research.experiments.alpha42_eval import write_json
from bayn_research.experiments.alpha56_protocol import (
    ETFS,
    EXPERIMENT,
    LABELS,
    MAX_WAIT_SECONDS,
    PRIMARY,
    RESULT_BYTES,
    REVIEW_START,
    WAIT_SECONDS,
    registration,
)
from bayn_research.experiments.run_alpha44 import run_colab
from bayn_research.experiments.run_alpha50 import ALPHA50
from bayn_research.playground.colab_runner import CHUNK_BYTES, ColabFailure
from bayn_research.playground.dev_pack import ROOT, sha256_file

ALPHA56 = replace(
    ALPHA50,
    experiment=EXPERIMENT,
    primary=PRIMARY,
    labels=LABELS,
    protocol=registration,
    registration_path=ALPHA50.registration_path.parents[1] / "alpha56" / "preregistration.json",
    runner_path=Path(__file__),
    local_sources=(
        ROOT / "scripts" / "alpha14-inputs.ts",
        Path(__file__).with_name("run_alpha42.py"),
        Path(__file__).with_name("alpha56_formal.py"),
    ),
    sources=tuple(
        sorted(
            (
                *ALPHA50.sources,
                "data/alpha56.py",
                "experiments/alpha56_protocol.py",
                "experiments/alpha56_worker.py",
                "models/alpha56_sleeve5.py",
            )
        )
    ),
    worker_module="bayn_research.experiments.alpha56_worker",
    max_result_bytes=RESULT_BYTES + 1,
    result_compression=zipfile.ZIP_LZMA,
    result_page_bytes=CHUNK_BYTES,
    slot_wait_seconds=WAIT_SECONDS,
    max_wait_seconds=MAX_WAIT_SECONDS,
    rank_all_gpu_specs=True,
    extra_inputs=(("filings.npz", "filings_sha256"),),
    panel_loader=load_market_panel,
)


def prepare(market: Path, facts: Path, output: Path):
    import pyarrow as pa
    import pyarrow.parquet as pq

    digest = sha256_file(market)
    with gzip.open(market, "rt", encoding="utf-8") as stream:
        payload = json.load(stream)
    symbols = tuple(sorted((*STOCKS, *ETFS)))
    if (
        set(payload) != {"schemaVersion", "dates", "symbols", "stocks", "bars", "baseline", "calendarWitness"}
        or payload["schemaVersion"] != "bayn.alpha56.market.v1"
        or tuple(payload["symbols"]) != symbols
        or tuple(payload["stocks"]) != STOCKS
        or not re.fullmatch(rf"{DEV_END}T[0-9]{{2}}:[0-9]{{2}}:[0-9]{{2}}Z", payload["calendarWitness"])
        or sha256_file(market) != digest
    ):
        raise ValueError("expected the authenticated ALPHA-56 138-stock, 23-ETF development export")
    dates = np.asarray(payload["dates"])
    check_sessions(dates)
    bars = np.asarray(
        [[bar if bar is not None else [np.nan] * 6 for bar in session] for session in payload["bars"]],
        dtype=np.float64,
    )
    output.mkdir(mode=0o700)
    path = output / "panel.npz"
    np.savez_compressed(
        path,
        equity_dates=dates,
        equity_symbols=symbols,
        equity_bars=bars,
        stock_mask=np.isin(symbols, STOCKS),
        baseline=np.asarray(payload["baseline"], dtype=np.float64),
    )
    panel_hash = sha256_file(path)
    load_market_panel(path, panel_hash, warmup=REVIEW_START)
    witness = output / "calendar.parquet"
    pq.write_table(pa.table({"timestamp": [payload["calendarWitness"]]}), witness)
    binding = {
        "pack_sha256": digest,
        "panel_sha256": panel_hash,
        "calendar_sha256": sha256_file(witness),
        "etfs": list(ETFS),
        **build_filings(dates, facts, output / "filings.npz", warmup=REVIEW_START),
    }
    load_study(output, binding, warmup=REVIEW_START)
    write_json(output / "inputs.json", binding)
    return binding


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    sub = parser.add_subparsers(dest="command", required=True)
    commands = {
        "fetch-facts": (("directory",), fetch_facts),
        "prepare": (("market", "facts", "output"), prepare),
        "gpu": (("inputs", "output"), lambda *args: asyncio.run(run_colab(*args, study=ALPHA56))),
    }
    for name, (fields, _) in commands.items():
        cmd = sub.add_parser(name)
        for field in fields:
            cmd.add_argument(field, type=lambda path: Path(path).resolve())
    args = parser.parse_args()
    fields, run = commands[args.command]
    try:
        result = run(*(getattr(args, field) for field in fields))
    except asyncio.CancelledError:
        parser.exit(1, f"{EXPERIMENT}: interrupted\n")
    except (ColabFailure, OSError, ValueError) as error:
        parser.exit(1, f"{EXPERIMENT}: {error}\n")
    if result is not None:
        print(json.dumps(result, indent=2, allow_nan=False))


if __name__ == "__main__":
    main()
