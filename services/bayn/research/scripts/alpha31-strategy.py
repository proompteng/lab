"""Canonical ALPHA-31 adapters. Rebuild each fit on the evaluator's supplied bars and mask."""

from __future__ import annotations

import os
from functools import lru_cache
from pathlib import Path

import numpy as np
import torch

from bayn_research.data.alpha31 import load_alpha31
from bayn_research.data.etf_regime import ETFS
from bayn_research.models.alpha31_etf_vol_dispersion import TRIALS as TRIAL_ORDER
from bayn_research.models.alpha31_etf_vol_dispersion import build_paths, regime


def make_trials(path: Path):
    torch.set_num_threads(4)
    data = load_alpha31(path)
    controls = regime(torch.as_tensor(data.intraday, dtype=torch.float64))
    shadow = torch.as_tensor(data.shadow)
    shape = data.bars.shape[:2]

    @lru_cache(maxsize=48)
    def build_all(close_bytes: bytes, train_bytes: bytes):
        close = torch.from_numpy(np.frombuffer(close_bytes, dtype=np.float64).copy().reshape(shape))
        train = torch.from_numpy(np.frombuffer(train_bytes, dtype=bool).copy()[None, :])
        paths = build_paths(close, controls, shadow, train)
        return paths.weights[0], paths.masks[0]

    def builder(i: int):
        def build(dates, symbols, bars, train):
            if tuple(symbols) != ETFS or not np.array_equal(dates, data.dates) or train.shape != dates.shape:
                raise ValueError("unregistered ALPHA-31 calendar, universe or training mask")
            weights, masks = build_all(bars[..., 3].tobytes(), train.tobytes())
            return weights[i], masks[i]

        return build

    return {key: builder(i) for i, key in enumerate(TRIAL_ORDER)}


TRIALS = make_trials(Path(os.environ["BAYN_ALPHA31_INPUT"])) if "BAYN_ALPHA31_INPUT" in os.environ else {}
