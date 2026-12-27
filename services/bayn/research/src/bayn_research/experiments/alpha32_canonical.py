"""Fresh daily OHLCV projection for the unchanged playground evaluator."""

from functools import partial

import numpy as np

from bayn_research.experiments import alpha32_protocol as protocol
from bayn_research.experiments.alpha32_protocol import Trial
from bayn_research.experiments.alpha32_strategy import build_plan, make_signals
from bayn_research.kernels.alpha32_liquidity import prior_mean


def project_daily(trial: Trial, dates, symbols, bars: np.ndarray, train: np.ndarray) -> tuple[np.ndarray, np.ndarray]:
    """Canonical next-open surrogate. Rebuild all features and fits from this invocation's OHLCV."""
    protocol.check_dev_dates(dates)
    if tuple(symbols) != protocol.STOCKS:
        raise ValueError("ALPHA-32 daily projection requires the registered 46 stock columns")
    # The evaluator slices its reference and copies its shocks. Use the same reduction order for both.
    bars = np.ascontiguousarray(bars, dtype=np.float64)
    o, h, low, c, vol, vwap = np.moveaxis(bars, -1, 0)
    move = np.log(c / o)
    dollar = vwap * vol
    gk = np.maximum(0.5 * np.log(h / low) ** 2 - (2 * np.log(2) - 1) * move**2, 0)
    signed = np.tanh(100 * move)
    impact = np.abs(np.expm1(move)) * 1e6 / np.maximum(dollar, 1)
    # Daily bars cannot reconstruct 5m area or pre-close VWAP: use daily range/location surrogates.
    area = move * np.log(h / low) * np.tanh(dollar / np.maximum(1, prior_mean(dollar, protocol.RISK_WINDOW)))
    auction = np.log(c / vwap)
    full = np.stack((signed, abs(signed), impact, area, move, auction), -1)
    # A daily high/low midpoint supplies a second, noisier terminal-price anchor for the early-close variant.
    early = np.stack((signed, abs(signed), impact, area, move, np.log(c / np.sqrt(h * low))), -1)
    features = np.stack((full, early, full), axis=-2)
    signals = make_signals(features, gk, np.isfinite(c), o, daily=True)
    plan = build_plan(trial, signals, train)
    return plan.weights, plan.rebalance


TRIALS = {name: partial(project_daily, trial) for name, trial in protocol.TRIALS.items()}
