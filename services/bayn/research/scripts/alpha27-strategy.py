"""Canonical bayn-playground builder entry point for the frozen ALPHA-27 sweep."""

import os
from pathlib import Path

import torch

from bayn_research.experiments.run_alpha27 import checkpoint_trials

torch.set_num_threads(4)
TRIALS = checkpoint_trials(Path(os.environ["BAYN_ALPHA27_INPUT"]), Path(os.environ["BAYN_ALPHA27_SWEEP"]))
