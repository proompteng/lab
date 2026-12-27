"""Stage the admitted equity-only panel and run the detached ALPHA-52 Colab worker."""

from dataclasses import replace
from pathlib import Path

from bayn_research.experiments import run_alpha44
from bayn_research.experiments.alpha52_protocol import EXPERIMENT, registration
from bayn_research.experiments.run_alpha50 import ALPHA50

ALPHA52 = replace(
    ALPHA50,
    experiment=EXPERIMENT,
    protocol=registration,
    registration_path=ALPHA50.registration_path.parents[1] / "alpha52" / "preregistration.json",
    runner_path=Path(__file__),
    sources=tuple(
        sorted(
            (
                *ALPHA50.sources,
                "experiments/alpha52_protocol.py",
                "experiments/alpha52_worker.py",
                "models/alpha52_concentration.py",
            )
        )
    ),
    worker_module="bayn_research.experiments.alpha52_worker",
)


if __name__ == "__main__":
    run_alpha44.main(ALPHA52)
