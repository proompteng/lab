"""Prepare the verified ALPHA-60 inputs and run the detached 60-minute Colab study."""

import argparse
import asyncio
import json
import sys
import zipfile
from dataclasses import replace
from pathlib import Path

from bayn_research.data.alpha44 import fetch_facts
from bayn_research.experiments.alpha60_inputs import load_market, prepare
from bayn_research.experiments.alpha60_protocol import (
    EXPERIMENT,
    LABELS,
    PRIMARY,
    RESULT_BYTES,
    RETRY_SECONDS,
    WARMUP,
    registration,
)
from bayn_research.experiments.run_alpha44 import OUTPUTS, accept_manual, emit, run_colab
from bayn_research.experiments.run_alpha50 import ALPHA50
from bayn_research.playground.colab_runner import CHUNK_BYTES, ColabFailure
from bayn_research.playground.dev_pack import ROOT

ALPHA60 = replace(
    ALPHA50,
    experiment=EXPERIMENT,
    primary=PRIMARY,
    labels=LABELS,
    warmup=WARMUP,
    protocol=registration,
    registration_path=ALPHA50.registration_path.with_name("alpha60.json"),
    runner_path=Path(__file__),
    local_sources=(ROOT / "scripts" / "alpha14-inputs.ts",),
    sources=tuple(
        sorted(
            (
                *ALPHA50.sources,
                "experiments/alpha54_protocol.py",
                "experiments/alpha55_protocol.py",
                "experiments/alpha56_protocol.py",
                "experiments/alpha60_features.py",
                "experiments/alpha60_inputs.py",
                "experiments/alpha60_protocol.py",
                "experiments/alpha60_training.py",
                "experiments/alpha60_worker.py",
                "models/alpha55_beta_neutral.py",
                "models/alpha56_sleeve5.py",
                "models/alpha60_st_transformer.py",
            )
        )
    ),
    worker_module="bayn_research.experiments.alpha60_worker",
    outputs=OUTPUTS,
    max_result_bytes=RESULT_BYTES + 1,
    result_page_bytes=CHUNK_BYTES,
    result_compression=zipfile.ZIP_LZMA,
    slot_wait_seconds=RETRY_SECONDS,
    max_wait_seconds=sys.maxsize,
    rank_all_gpu_specs=True,
    extra_inputs=(("filings.npz", "filings_sha256"),),
    panel_loader=load_market,
)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    commands = {
        "fetch-facts": (("directory",), fetch_facts),
        "prepare": (("market", "facts", "output"), prepare),
        "gpu": (("inputs", "output"), lambda *args: asyncio.run(run_colab(*args, study=ALPHA60))),
        "emit": (("inputs", "output"), lambda *args: emit(*args, study=ALPHA60)),
        "accept": (("emitted", "result", "transport", "output"), lambda *args: accept_manual(*args, study=ALPHA60)),
    }
    sub = parser.add_subparsers(dest="command", required=True)
    for name, (fields, _) in commands.items():
        command = sub.add_parser(name)
        for field in fields:
            command.add_argument(field, type=lambda path: Path(path).resolve())
    args = parser.parse_args()
    fields, action = commands[args.command]
    try:
        result = action(*(getattr(args, field) for field in fields))
    except (ColabFailure, ValueError, OSError) as error:
        parser.exit(1, f"{EXPERIMENT}: {error}\n")
    if result is not None:
        print(json.dumps(result, indent=2, allow_nan=False))


if __name__ == "__main__":
    main()
