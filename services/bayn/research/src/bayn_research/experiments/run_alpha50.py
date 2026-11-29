"""Admit the registered dev-only inputs and run ALPHA-50 on one detached Colab GPU."""

from dataclasses import replace
from pathlib import Path

from bayn_research.experiments import run_alpha44
from bayn_research.experiments.alpha50_protocol import EXPERIMENT, LABELS, PRIMARY, registration
from bayn_research.experiments.run_alpha49 import ALPHA49

ALPHA50 = replace(
    ALPHA49,
    experiment=EXPERIMENT,
    primary=PRIMARY,
    labels=LABELS,
    protocol=registration,
    registration_path=ALPHA49.registration_path.parents[1] / "alpha50" / "preregistration.json",
    runner_path=Path(__file__),
    sources=tuple(
        sorted(
            (
                *ALPHA49.sources,
                "experiments/alpha50_protocol.py",
                "experiments/alpha50_worker.py",
                "models/alpha50_structure.py",
            )
        )
    ),
    worker_module="bayn_research.experiments.alpha50_worker",
)


if __name__ == "__main__":
    run_alpha44.main(ALPHA50)
