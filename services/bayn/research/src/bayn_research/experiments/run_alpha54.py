"""Prepare the authenticated equity-only export and run the detached ALPHA-54 Colab worker."""

import argparse
import asyncio
import gzip
import io
import json
import re
from dataclasses import replace
from pathlib import Path

import numpy as np

from bayn_research.data.alpha34_equities import DEV_END, STOCKS, check_sessions
from bayn_research.data.alpha44 import assemble_panel, fetch_facts
from bayn_research.experiments.alpha42_eval import write_json
from bayn_research.experiments.alpha54_protocol import (
    ETFS,
    EXPERIMENT,
    LABELS,
    MAX_WAIT_SECONDS,
    PRIMARY,
    RESULT_BYTES,
    WAIT_SECONDS,
    extra_pivots,
    registration,
)
from bayn_research.experiments.run_alpha44 import run_colab
from bayn_research.experiments.run_alpha50 import ALPHA50
from bayn_research.models.alpha42_features import WARMUP, read_panel
from bayn_research.models.alpha54_sleeve4 import DELTA_NAMES, quarterly_deltas
from bayn_research.playground.colab_runner import CHUNK_BYTES, ColabFailure
from bayn_research.playground.dev_pack import ROOT, sha256_file

ALPHA54 = replace(
    ALPHA50,
    experiment=EXPERIMENT,
    primary=PRIMARY,
    labels=LABELS,
    protocol=registration,
    registration_path=ALPHA50.registration_path.parents[1] / "alpha54" / "preregistration.json",
    runner_path=Path(__file__),
    local_sources=(ROOT / "scripts" / "alpha14-inputs.ts", Path(__file__).with_name("alpha54_formal.py")),
    sources=tuple(
        sorted(
            (
                *ALPHA50.sources,
                "experiments/alpha54_protocol.py",
                "experiments/alpha54_worker.py",
                "models/alpha54_sleeve4.py",
            )
        )
    ),
    worker_module="bayn_research.experiments.alpha54_worker",
    outputs=tuple(name for name in ALPHA50.outputs if name != "progress.log"),
    max_result_bytes=RESULT_BYTES,
    result_page_bytes=CHUNK_BYTES,
    slot_wait_seconds=WAIT_SECONDS,
    max_wait_seconds=MAX_WAIT_SECONDS,
    rank_all_gpu_specs=True,
    extra_inputs=(("filing-probes.npz", "filing_probes_sha256"),),
)


def read_market(path):
    with gzip.open(path, "rt", encoding="utf-8") as stream:
        data = json.load(stream)
    if (
        set(data) != {"schemaVersion", "dates", "symbols", "bars", "baseline", "calendarWitness"}
        or data["schemaVersion"] != "bayn.alpha54.market.v1"
        or tuple(data["symbols"]) != (*STOCKS, *ETFS)
        or not re.fullmatch(rf"{DEV_END}T[0-9]{{2}}:[0-9]{{2}}:[0-9]{{2}}Z", data["calendarWitness"])
    ):
        raise ValueError("expected the registered 138-stock, 23-ETF development export")
    dates = np.asarray(data["dates"])
    check_sessions(dates)
    if any(len(row) != len(data["symbols"]) for row in data["bars"]):
        raise ValueError("wrong daily export roster width")
    bars = np.asarray(
        [[bar if bar is not None else [np.nan] * 6 for bar in row] for row in data["bars"]], dtype=np.float64
    )
    with io.BytesIO() as buffer:
        np.savez(
            buffer,
            equity_dates=dates,
            equity_symbols=data["symbols"],
            equity_bars=bars,
            stock_mask=np.arange(len(data["symbols"])) < len(STOCKS),
            baseline=np.asarray(data["baseline"], dtype=np.float64),
        )
        buffer.seek(0)
        return read_panel(buffer, etf_roster=ETFS), data["calendarWitness"]


def prepare(market, facts, output):
    import pyarrow as pa
    import pyarrow.parquet as pq

    digest = sha256_file(market)
    panel, stamp = read_market(market)
    if sha256_file(market) != digest:
        raise ValueError("market export changed while reading")
    binding = assemble_panel(
        panel,
        facts,
        output,
        warmup=WARMUP,
        evaluate=quarterly_deltas,
        factors=DELTA_NAMES,
        extra_pivots=extra_pivots(len(panel.dates)),
    )
    witness = output / "calendar.parquet"
    pq.write_table(pa.table({"timestamp": [stamp]}), witness)
    binding.update(pack_sha256=digest, calendar_sha256=sha256_file(witness), etfs=list(ETFS))
    write_json(output / "inputs.json", binding)
    return binding


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    sub = parser.add_subparsers(dest="command", required=True)
    commands = {
        "fetch-facts": (("directory",), fetch_facts),
        "prepare": (("market", "facts", "output"), prepare),
        "gpu": (("inputs", "output"), lambda *args: asyncio.run(run_colab(*args, study=ALPHA54))),
    }
    for name, (fields, _) in commands.items():
        child = sub.add_parser(name)
        for field in fields:
            child.add_argument(field, type=lambda path: Path(path).resolve())
    args = parser.parse_args()
    fields, run = commands[args.command]
    try:
        result = run(*(getattr(args, field) for field in fields))
    except (ColabFailure, OSError, ValueError) as error:
        parser.exit(1, f"{EXPERIMENT}: {error}\n")
    if result is not None:
        print(json.dumps(result, indent=2, allow_nan=False))


if __name__ == "__main__":
    main()
