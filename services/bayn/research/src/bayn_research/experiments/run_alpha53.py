"""Run ALPHA-53 with the existing authenticated dev input and detached Colab kit."""

from dataclasses import replace
from pathlib import Path

from bayn_research.experiments import run_alpha44
from bayn_research.experiments.alpha53_protocol import EXPERIMENT, LABELS, PRIMARY, registration
from bayn_research.experiments.run_alpha50 import ALPHA50

ALPHA53 = replace(
    ALPHA50,
    experiment=EXPERIMENT,
    primary=PRIMARY,
    labels=LABELS,
    protocol=registration,
    registration_path=ALPHA50.registration_path.parents[1] / "alpha53" / "preregistration.json",
    runner_path=Path(__file__),
    sources=tuple(
        sorted(
            (
                *ALPHA50.sources,
                "experiments/alpha53_protocol.py",
                "experiments/alpha53_worker.py",
                "models/alpha53_capacity.py",
            )
        )
    ),
    worker_module="bayn_research.experiments.alpha53_worker",
)


if __name__ == "__main__":
    run_alpha44.main(ALPHA53)
