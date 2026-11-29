"""Canonical next-open projection of the ALPHA-25 fits on the common archive roster."""

from __future__ import annotations

import os
from pathlib import Path

import numpy as np
import torch

from bayn_research.experiments.alpha25_data import HEDGE, STOCKS, load_payload, load_ranges
from bayn_research.experiments.alpha25_gpu import folds_for, make_designs, subset_design
from bayn_research.models.intraday_deep_loggrowth import HOLD, TRIAL_GRID, Design, gk20, predict_path

# This module is loaded from its actual bytes by bayn-playground evaluate, not imported for training.
root = Path(os.environ["BAYN_ALPHA25_RUN"])
data_root = Path(os.environ["BAYN_ALPHA25_DATA"])
data = load_payload(data_root / "equity.npz")
DATES = data["dates"]
ROSTER = (*STOCKS, HEDGE)
SYMBOLS = tuple(symbol for symbol in ROSTER if symbol in data["daily_symbols"])
indices = [ROSTER.index(symbol) for symbol in SYMBOLS]
available = torch.as_tensor(np.isin(ROSTER, SYMBOLS))
torch.set_num_threads(2)
panels = make_designs(data, *load_ranges(data_root / "ranges.npz", DATES), device="cpu", fused=False)
del data
_, masks = folds_for(len(DATES))
MASKS = {row.tobytes(): i for i, row in enumerate(masks)}
with np.load(root / "models.npz", allow_pickle=False) as checkpoint:
    if set(checkpoint.files) != set(TRIAL_GRID) or not all(np.isfinite(checkpoint[k]).all() for k in TRIAL_GRID):
        raise ValueError("checkpoint does not contain the complete registered ALPHA-25 grid")
    FITS = {name: torch.as_tensor(checkpoint[name]) for name in TRIAL_GRID}
DESIGNS = {(t, u): subset_design(panels, t, u, available=available) for t, _, u in TRIAL_GRID.values()}
del panels


def builder(name):
    track, architecture, subset = TRIAL_GRID[name]

    def build(dates, symbols, bars, train_mask):
        if tuple(symbols) != SYMBOLS or not np.array_equal(dates, DATES):
            raise ValueError("canonical panel does not match the verified ALPHA-25 overlap")
        if (fold := MASKS.get(train_mask.tobytes())) is None:
            raise ValueError("checkpoint was not fit against this exact CPCV train mask")
        observed = torch.as_tensor(bars.copy())
        # This is a separate next-open execution check using the canonical daily GK estimator.
        risk = DESIGNS[track, subset].risk.clone()
        risk[:, indices] = gk20(*[observed[..., i] for i in range(4)]).float()
        fitted = DESIGNS[track, subset]
        design = Design(fitted.x, risk, fitted.beta, fitted.eligible & risk.isfinite())
        path = predict_path(design, FITS[name][:, fold : fold + 1], architecture, hedged=track == "B")
        mask = np.arange(len(dates)) % HOLD == 0
        mask[-1] = False
        return path[0, :, indices].numpy(), mask

    return build


TRIALS = {name: builder(name) for name in TRIAL_GRID}
