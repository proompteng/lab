"""Prepare the matched development inputs and run one detached Colab CUDA worker."""

import argparse
import asyncio
import datetime as dt
import json
from dataclasses import replace
from pathlib import Path

import numpy as np

from bayn_research.data.alpha34_equities import STOCKS
from bayn_research.data.alpha44 import fetch_facts, load_panel, snapshots
from bayn_research.experiments import run_alpha44
from bayn_research.experiments.alpha42_eval import write_json
from bayn_research.experiments.alpha58_protocol import (
    DAILY_SHA256,
    EXPERIMENT,
    MAX_WAIT_SECONDS,
    PANEL_SHA256,
    RESULT_LIMIT_BYTES,
    WAIT_SECONDS,
    probe_pivots,
    registration,
)
from bayn_research.experiments.run_alpha50 import ALPHA50
from bayn_research.kernels.xbrl_factor_ops import load_company_facts
from bayn_research.playground.colab_runner import ColabFailure
from bayn_research.playground.dev_pack import open_pack, sha256_file

ALPHA58 = replace(
    ALPHA50,
    experiment=EXPERIMENT,
    protocol=registration,
    registration_path=ALPHA50.registration_path.parents[1] / "alpha58" / "preregistration.json",
    runner_path=Path(__file__),
    sources=tuple(
        sorted(
            (
                *ALPHA50.sources,
                "experiments/alpha58_protocol.py",
                "experiments/alpha58_worker.py",
                "models/alpha58_macro_orthogonal.py",
            )
        )
    ),
    worker_module="bayn_research.experiments.alpha58_worker",
    max_result_bytes=RESULT_LIMIT_BYTES + 1,  # The shared transport expresses an exclusive limit.
    result_page_bytes=72 * 1024,
    slot_wait_seconds=WAIT_SECONDS,
    max_wait_seconds=MAX_WAIT_SECONDS,
    rank_all_gpu_specs=True,
    extra_inputs=(("filing-probes.npz", "filing_probes_sha256"),),
)


def verify_panel_binding(binding):
    if binding["daily_sha256"] != DAILY_SHA256 or binding["panel_sha256"] != PANEL_SHA256:
        raise ValueError("ALPHA-58 requires the exact ALPHA-50/55 daily and equity/accounting panel digests")


def add_filing_probes(facts, output, binding):
    verify_panel_binding(binding)
    panel = load_panel(output / "panel.npz", binding["panel_sha256"], warmup=ALPHA58.warmup)
    pivots = probe_pivots(len(panel.dates))
    rng = [np.random.default_rng(45 + i) for i in range(len(pivots))]
    probes = {str(pivot): [] for pivot in pivots}
    for symbol in STOCKS:
        path = facts / f"{symbol}.json.gz"
        if sha256_file(path) != binding["facts_sha256"][symbol]:
            raise ValueError(f"original-vintage filing bytes changed for {symbol}")
        entries = load_company_facts(path)
        for pivot, generator in zip(pivots, rng, strict=True):
            when = dt.date.fromisoformat(panel.dates[pivot])
            probes[str(pivot)].append(snapshots(panel.dates, entries, when, generator.uniform(0.25, 3.5)))
    path = output / "filing-probes.npz"
    np.savez_compressed(path, **{pivot: np.stack(rows, axis=1) for pivot, rows in probes.items()})
    binding = binding | {"filing_probes_sha256": sha256_file(path)}
    write_json(output / "inputs.json", binding)
    return binding


def prepare(pack, facts, output):
    archive = open_pack(pack, pack.name)
    if archive.manifest["files"]["daily.npz"] != DAILY_SHA256:
        raise ValueError("ALPHA-58 requires the registered ALPHA-50 daily archive")
    binding = run_alpha44.prepare_inputs(pack, facts, output, study=ALPHA58)
    return add_filing_probes(facts, output, binding)


async def launch(inputs, output):
    verify_panel_binding(json.loads((inputs / "inputs.json").read_bytes()))
    return await run_alpha44.run_colab(inputs, output, study=ALPHA58)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    sub = parser.add_subparsers(dest="command", required=True)
    commands = {
        "fetch-facts": (("directory",), fetch_facts),
        "prepare": (("pack", "facts", "output"), prepare),
        "gpu": (("inputs", "output"), lambda *args: asyncio.run(launch(*args))),
    }
    for name, (fields, _) in commands.items():
        command = sub.add_parser(name)
        for field in fields:
            command.add_argument(field, type=lambda path: Path(path).resolve())
    args = parser.parse_args()
    fields, execute = commands[args.command]
    try:
        result = execute(*(getattr(args, field) for field in fields))
    except (ColabFailure, ValueError, OSError, asyncio.CancelledError) as exc:
        parser.exit(1, f"{EXPERIMENT}: {exc}\n")
    if result is not None:
        print(json.dumps(result, indent=2, allow_nan=False))


if __name__ == "__main__":
    main()
