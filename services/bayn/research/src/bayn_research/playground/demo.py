"""Causal, intentionally unqualified example strategies for the synthetic smoke."""

import numpy as np


def _momentum(dates, symbols, bars, train_mask):
    del symbols, train_mask  # No fitted parameters or labels.
    close = bars[..., 3]
    move = np.zeros_like(close)
    move[1:] = close[1:] / close[:-1] - 1
    scores = np.tanh(move * 35)
    scores -= scores.mean(axis=1, keepdims=True)
    weights = scores / np.maximum(np.abs(scores).sum(axis=1, keepdims=True), 1.0)
    return weights, np.arange(len(dates)) % 5 == 0


def _reversal(dates, symbols, bars, train_mask):
    weights, mask = _momentum(dates, symbols, bars, train_mask)
    return -weights, mask


TRIALS = {"momentum": _momentum, "reversal": _reversal}
