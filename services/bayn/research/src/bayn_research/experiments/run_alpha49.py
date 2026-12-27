"""Prepare ALPHA-49's equity-only inputs and launch one detached Colab CUDA worker."""

from pathlib import Path

from bayn_research.experiments import run_alpha44
from bayn_research.experiments.alpha49_protocol import EXPERIMENT, LABELS, PRIMARY, registration
from bayn_research.experiments.layout import EXPERIMENTS_DIR
from bayn_research.experiments.run_alpha44 import Study
from bayn_research.models.alpha42_features import WARMUP

ALPHA49 = Study(
    experiment=EXPERIMENT,
    primary=PRIMARY,
    labels=LABELS,
    warmup=WARMUP,
    protocol=registration,
    registration_path=EXPERIMENTS_DIR / "studies" / "alpha49" / "preregistration.json",
    runner_path=Path(__file__),
    sources=tuple(
        sorted(
            (
                *run_alpha44.SOURCES,
                "experiments/alpha49_protocol.py",
                "experiments/alpha49_worker.py",
                "kernels/alpha35_cuda.py",
                "models/alpha42_cuda.py",
                "models/alpha49_tranches.py",
            )
        )
    ),
    worker_module="bayn_research.experiments.alpha49_worker",
    outputs=(*run_alpha44.OUTPUTS, "checkpoint.npz", "progress.log"),
)


if __name__ == "__main__":
    run_alpha44.main(ALPHA49)
