"""Canonical playground builders for the fixed ALPHA-36 family."""

from functools import partial

import numpy as np
import torch

from bayn_research.experiments.alpha36_pca import (
    GRID,
    SYMBOLS,
    Trial,
    check_calendar,
    check_marks,
    ou_forecast,
    risk_inputs,
    solve_paths,
)

torch.set_num_threads(1)
_original = None
_original_inputs = None
_paths = {}


def _inputs(bars):
    array = np.ascontiguousarray(bars[..., (0, 3)])
    data = torch.from_numpy(array)
    return data, risk_inputs(data)


def _build(trial: Trial, dates, symbols, bars, train_mask):
    global _original, _original_inputs
    check_calendar(dates, full=True)
    if tuple(symbols) != SYMBOLS:
        raise ValueError("use all 138 ALPHA-36 equity columns in their registered order")
    check_marks(bars[..., (0, 3)], len(dates), len(symbols))
    training = torch.from_numpy(train_mask.copy())[:, None]
    if _original is None:
        # The canonical evaluator passes one immutable reference tape. Only it is
        # memoized; each future-shock probe supplies a new tape and refits from cash.
        if bars.flags.writeable:
            raise ValueError("ALPHA-36 requires a read-only canonical market tape")
        _original, _original_inputs = bars, _inputs(bars)
    if bars is not _original:
        marks, risk = _inputs(bars)
        forecast = {trial.factors: ou_forecast(risk, trial.factors, training)}
        paths = solve_paths(marks, risk, forecast, (trial,), (0,))
        return paths.weights[:, 0].numpy(), paths.events[:, 0].numpy()
    key = train_mask.tobytes()
    if key not in _paths:
        marks, risk = _original_inputs
        forecast = {k: ou_forecast(risk, k, training) for k in (3, 5)}
        paths = solve_paths(marks, risk, forecast, GRID, (0,) * len(GRID))
        _paths[key] = paths.weights.numpy(), paths.events.numpy()
    weights, mask = _paths[key]
    i = GRID.index(trial)
    return weights[:, i], mask[:, i]


TRIALS = {t.label: partial(_build, t) for t in GRID}
