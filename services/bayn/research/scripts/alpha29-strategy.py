"""Canonical playground builders for the preregistered ALPHA-29 trial family."""

import torch

from bayn_research.experiments.alpha29_statarb import CPU_THREADS, GRID, SYMBOLS, Study, check_calendar, check_ohlc

torch.set_num_threads(CPU_THREADS)

_reference_bars = None
_reference_study = None
_paths = {}


def _builder(trial):
    def build(dates, symbols, bars, train_mask):
        global _reference_bars, _reference_study
        if symbols != SYMBOLS:
            raise ValueError("ALPHA-29 must be evaluated on the exact ordered equity roster")
        # There is no across-fold fit or outcome label. The only estimation is the strictly
        # lagged unsupervised window. CPCV selects using train scores, not future input prices.
        if bars is _reference_bars:
            if trial not in _paths:
                _paths[trial] = _reference_study.build(trial)
            return _paths[trial]
        ohlc = bars[..., :4]
        check_calendar(dates, full=True)
        check_ohlc(ohlc, len(dates), len(symbols))
        study = Study(ohlc, device="cpu")
        if _reference_bars is None:
            _reference_bars, _reference_study = bars, study
            return build(dates, symbols, bars, train_mask)
        return study.build(trial)

    return build


TRIALS = {trial.label: _builder(trial) for trial in GRID}
