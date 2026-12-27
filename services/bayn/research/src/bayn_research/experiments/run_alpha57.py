"""Admit the 138-stock, 23-ETF development export and launch one owned Colab GPU."""

import argparse
import asyncio
import json
import zipfile
from dataclasses import replace
from pathlib import Path

from bayn_research.data.alpha44 import assemble_panel, fetch_facts
from bayn_research.experiments.alpha42_eval import write_json
from bayn_research.experiments.alpha50_protocol import LABELS, PRIMARY
from bayn_research.experiments.alpha54_protocol import ETFS
from bayn_research.experiments.alpha57_protocol import (
    EXPERIMENT,
    MAX_RESULT_BYTES,
    RETRY_SECONDS,
    WARMUP,
    extra_pivots,
    registration,
)
from bayn_research.experiments.run_alpha44 import run_colab
from bayn_research.experiments.run_alpha50 import ALPHA50
from bayn_research.experiments.run_alpha54 import read_market
from bayn_research.playground.colab_runner import CHUNK_BYTES, ColabFailure
from bayn_research.playground.dev_pack import ROOT, sha256_file

ALPHA57 = replace(
    ALPHA50,
    experiment=EXPERIMENT,
    primary=PRIMARY,
    labels=LABELS,
    warmup=WARMUP,
    protocol=registration,
    registration_path=ALPHA50.registration_path.parents[1] / "alpha57" / "preregistration.json",
    runner_path=Path(__file__),
    local_sources=(ROOT / "scripts" / "alpha14-inputs.ts", Path(__file__).with_name("run_alpha54.py")),
    sources=tuple(
        sorted(
            (
                *ALPHA50.sources,
                "experiments/alpha54_protocol.py",
                "experiments/alpha57_protocol.py",
                "experiments/alpha57_worker.py",
                "models/alpha54_sleeve4.py",
                "models/alpha57_precision.py",
            )
        )
    ),
    worker_module="bayn_research.experiments.alpha57_worker",
    max_result_bytes=MAX_RESULT_BYTES + 1,
    result_compression=zipfile.ZIP_LZMA,
    result_page_bytes=CHUNK_BYTES,
    slot_wait_seconds=RETRY_SECONDS,
    max_wait_seconds=60 * 60,
    rank_all_gpu_specs=True,
    extra_inputs=(("filing-probes.npz", "filing_probes_sha256"),),
)


def prepare(market, facts, output):
    import pyarrow as pa
    import pyarrow.parquet as pq

    digest = sha256_file(market)
    panel, stamp = read_market(market)
    if sha256_file(market) != digest:
        raise ValueError("market export changed while reading")
    binding = assemble_panel(panel, facts, output, warmup=WARMUP, extra_pivots=extra_pivots(len(panel.dates)))
    witness = output / "calendar.parquet"
    pq.write_table(pa.table({"timestamp": [stamp]}), witness)
    binding.update(pack_sha256=digest, calendar_sha256=sha256_file(witness), etfs=list(ETFS))
    write_json(output / "inputs.json", binding)
    return binding


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    commands = {
        "fetch-facts": (("directory",), fetch_facts),
        "prepare": (("market", "facts", "output"), prepare),
        "gpu": (("inputs", "output"), lambda *args: asyncio.run(run_colab(*args, study=ALPHA57))),
    }
    sub = parser.add_subparsers(dest="command", required=True)
    for name, (fields, _) in commands.items():
        command = sub.add_parser(name)
        for field in fields:
            command.add_argument(field, type=lambda path: Path(path).resolve())
    args = parser.parse_args()
    fields, run = commands[args.command]
    try:
        result = run(*(getattr(args, field) for field in fields))
    except (ColabFailure, ValueError, OSError) as error:
        parser.exit(1, f"{EXPERIMENT}: {error}\n")
    if result is not None:
        print(json.dumps(result, indent=2, allow_nan=False))


if __name__ == "__main__":
    main()
