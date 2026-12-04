"""Stage and execute the registered ALPHA-65 live CUDA workload."""

import argparse
import asyncio
import json
from dataclasses import replace
from functools import partial
from pathlib import Path

from bayn_research.experiments import run_alpha44
from bayn_research.experiments.alpha42_formal import register
from bayn_research.experiments.alpha65_inputs import prepare
from bayn_research.experiments.alpha65_protocol import COHORT, EXPERIMENT, GPU_SPECS, LABELS, MEMBER_IDS, registration
from bayn_research.experiments.run_alpha58 import ALPHA58
from bayn_research.playground.colab_runner import ColabFailure

ALPHA65 = replace(
    ALPHA58,
    experiment=EXPERIMENT,
    labels=LABELS,
    primary=LABELS[0],
    protocol=registration,
    registration_path=ALPHA58.registration_path.with_name("alpha65.json"),
    runner_path=Path(__file__),
    worker_module="bayn_research.experiments.alpha65_worker",
    sources=tuple(
        sorted(
            (
                *ALPHA58.sources,
                "experiments/alpha65_fit.py",
                "experiments/alpha65_inputs.py",
                "experiments/alpha65_protocol.py",
                "experiments/alpha65_worker.py",
                "models/alpha65_holding.py",
                "models/alpha65_scaling.py",
            )
        )
    ),
    outputs=("gpu.json", "paths.npz", "gpu-utilization.csv", "checkpoint.pt"),
    max_result_bytes=4 * 1024**2 + 1,
    slot_wait_seconds=90,
    max_wait_seconds=15 * 60,
    allowed_specs=GPU_SPECS,
    fallback_pause_seconds=15,
    extra_inputs=(
        *ALPHA58.extra_inputs,
        ("macro-etfs.npz", "etf_sha256"),
        ("control-phases.npz", "control_phase_sha256"),
    ),
)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    sub = parser.add_subparsers(dest="command", required=True)
    commands = {
        "prepare": (("output",), prepare),
        "register": (("registry",), partial(register, cohort_id=COHORT, member_ids=MEMBER_IDS)),
        "gpu": (("inputs", "output"), lambda *args: asyncio.run(run_alpha44.run_colab(*args, study=ALPHA65))),
    }
    for name, (fields, _) in commands.items():
        cmd = sub.add_parser(name)
        for field in fields:
            cmd.add_argument(field, type=lambda value: Path(value).resolve())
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
