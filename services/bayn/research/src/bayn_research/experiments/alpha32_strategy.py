"""Causal ALPHA-32 signal and allocation builders shared by the two replays."""

from dataclasses import dataclass

import numpy as np
from scipy.stats import rankdata

from bayn_research.data.alpha32_sip import TEN, Tape
from bayn_research.experiments import alpha32_protocol as protocol
from bayn_research.experiments.alpha32_protocol import Trial
from bayn_research.kernels.alpha32_liquidity import (
    AMIHUD,
    AREA,
    CLOSE,
    EARLY_CLOSE,
    IMBALANCE,
    MOVE,
    OPENING,
    SIGNED,
    VPIN,
    prior_mean,
)


@dataclass(frozen=True)
class Signals:
    sigma: np.ndarray
    eligible: np.ndarray
    close: np.ndarray
    early_close: np.ndarray
    opening: np.ndarray
    hysteresis: np.ndarray
    pillars: np.ndarray
    label_prices: np.ndarray
    label_delay: int


@dataclass(frozen=True)
class Plan:
    weights: np.ndarray
    rebalance: np.ndarray
    coefficients: np.ndarray | None = None


def listing_mask(observed: np.ndarray) -> np.ndarray:
    """An empty prior session restarts the history; no row uses today's listing or final sample coverage."""
    eligible = np.zeros_like(observed, dtype=bool)
    h = protocol.HISTORY
    if len(observed) > h:
        eligible[h:] = np.lib.stride_tricks.sliding_window_view(observed[:-1], h, axis=0).all(axis=-1)
    return eligible


def _lag(values: np.ndarray) -> np.ndarray:
    out = np.full_like(values, np.nan)
    out[1:] = values[:-1]
    return out


def _rank(values: np.ndarray, eligible: np.ndarray) -> np.ndarray:
    values = np.where(eligible, values, np.nan)
    count = np.count_nonzero(np.isfinite(values), axis=1, keepdims=True)
    rank = rankdata(values, axis=1, nan_policy="omit")
    return (2 * rank - count - 1) / np.maximum(1, count - 1)


def _closing(data: np.ndarray, eligible: np.ndarray) -> np.ndarray:
    move, auction = _rank(data[..., MOVE], eligible), _rank(data[..., IMBALANCE], eligible)
    impact = _rank(data[..., AMIHUD], eligible)
    prior = prior_mean(data[..., VPIN], 5)
    current = data[..., VPIN]
    toxicity = _rank(np.where(np.isfinite(prior), (prior * 5 + current) / 6, current), eligible)
    return -0.5 * (move + auction) * (1 + 0.5 * impact) * (1 - 0.5 * toxicity)


def make_signals(
    values: np.ndarray,
    gk: np.ndarray,
    observed: np.ndarray,
    label_prices: np.ndarray,
    *,
    exclude: np.ndarray | None = None,
    daily: bool = False,
) -> Signals:
    sigma = np.sqrt(prior_mean(gk, protocol.RISK_WINDOW))
    eligible = listing_mask(observed) & np.isfinite(sigma) & (sigma > 0)
    if exclude is not None:
        eligible &= ~exclude[None, :]
    opened = values[..., OPENING, :]
    prior = values[..., CLOSE, :] if daily else _lag(values[..., CLOSE, :])
    closed = _closing(prior, eligible)
    early = _closing(values[..., EARLY_CLOSE, :], eligible)
    first = -_rank(opened[..., MOVE], eligible) * (1 + np.abs(opened[..., SIGNED])) * (1.25 - 0.5 * opened[..., VPIN])
    flow = _rank(-opened[..., SIGNED], eligible)
    area = _rank(prior[..., AREA], eligible)
    close_rank = _rank(closed, eligible)
    blended = (flow + area + close_rank) / 3
    # Five completed decisions including the current cut, and no cross-name imputation.
    trailing = np.full_like(blended, np.nan)
    if len(trailing) >= 5:
        trailing[4:] = np.lib.stride_tricks.sliding_window_view(blended, 5, axis=0).mean(axis=-1)
    raw_pillars = np.stack((close_rank, _rank(first, eligible), (flow + area) / 2), axis=-1)
    common = np.isfinite(raw_pillars).all(axis=-1)
    raw_pillars[~common] = 0
    # The forecast risk of each raw rank divided by sigma is its L2 norm.
    size = np.linalg.norm(raw_pillars, axis=1, keepdims=True)
    pillars = np.where(common[..., None], raw_pillars / np.where(size > 0, size, 1), np.nan)
    return Signals(sigma, eligible, closed, early, first, trailing, pillars, label_prices, int(daily))


def native_signals(tape: Tape, features: np.ndarray, exclude: np.ndarray | None = None) -> Signals:
    return make_signals(features, tape.gk, tape.last_slot >= 0, tape.marks[..., TEN], exclude=exclude)


def variance_share(weights: np.ndarray, sigma: np.ndarray) -> np.ndarray:
    risk = (weights * np.nan_to_num(sigma, nan=0.0)) ** 2
    total = risk.sum(axis=-1, keepdims=True)
    return np.divide(risk, total, out=np.zeros_like(risk), where=total > 0)


def risk_books(scores: np.ndarray, sigma: np.ndarray) -> np.ndarray:
    """Dollar-neutral inverse-GK20 on equal-sized tails; fewer than nine per side cannot trade."""
    weights = np.zeros_like(scores, dtype=np.float64)
    for out, row, vol in zip(weights, scores, sigma, strict=True):
        ids = np.flatnonzero(np.isfinite(row) & np.isfinite(vol) & (vol > 0))
        if len(ids) < 18:
            continue
        # Stable sorting fixes symbol ties before any returns are observed.
        ordered = ids[np.argsort(row[ids], kind="stable")]
        k = min(len(ids) // 2, max(9, len(ids) // 3))
        if row[ordered[-k]] <= row[ordered[k - 1]]:
            continue
        for side, direction in ((ordered[:k], -1), (ordered[-k:], 1)):
            inverse = 1 / vol[side]
            out[side] = direction * protocol.GROSS / 2 * inverse / inverse.sum()
    if variance_share(weights, sigma).max(initial=0) > protocol.VARIANCE_CAP:
        raise ValueError("ALPHA-32 target breached the registered 12% diagonal variance cap")
    return weights


def _training_books(signals: Signals, train: np.ndarray) -> tuple[np.ndarray, np.ndarray]:
    n = len(train)
    horizon = protocol.MIN_HOLD
    delay = signals.label_delay
    start, end = np.arange(n - horizon - delay) + delay, np.arange(n - horizon - delay) + delay + horizon
    returns = signals.label_prices[end] / signals.label_prices[start] - 1
    prediction_books = np.stack(
        [risk_books(signals.pillars[..., k], signals.sigma)[: len(start)] for k in range(3)], axis=-1
    )
    fills = np.isfinite(returns)
    complete = np.all(fills[..., None] | (prediction_books == 0), axis=(1, 2))
    committed = (np.abs(prediction_books).sum(axis=1) > 0).all(axis=-1)
    outcomes = np.sum(prediction_books * np.where(fills, returns, 0)[..., None], axis=1)
    marked = np.lib.stride_tricks.sliding_window_view(train, horizon + delay + 1).all(axis=-1)
    good = marked & complete & committed
    if (outcomes[good] <= -1).any():
        raise ValueError("three-session training book has non-positive mark-to-market growth")
    return outcomes, good


def fit_blend(signals: Signals, train: np.ndarray, device: str, *, seed: int | None = None) -> np.ndarray:
    """Fit trailing simplex log-growth with a fixed equal-blend shrinkage penalty."""
    import torch

    n = len(train)
    if n <= protocol.MIN_HOLD + signals.label_delay:
        return np.full((n, 3), 1 / 3)
    outcomes, good = _training_books(signals, train)
    cuts = np.arange(0, n, protocol.REFIT)
    history = cuts[:, None] - np.arange(protocol.TRAIN, 0, -1)
    in_range = (history >= 0) & (history < len(outcomes))
    use = history.clip(0, len(outcomes) - 1)
    mature = history + protocol.MIN_HOLD + signals.label_delay < cuts[:, None]
    valid = in_range & mature & good[use]
    samples = torch.as_tensor(np.where(valid[..., None], outcomes[use], 0), device=device)
    count = torch.as_tensor(valid.sum(axis=1, keepdims=True).clip(min=1), device=device)
    coeff = torch.full((len(cuts), 3), 1 / 3, dtype=samples.dtype, device=device)
    if seed is not None:
        generator = torch.Generator(device=device).manual_seed(seed)
        noise = torch.rand(coeff.shape, generator=generator, device=device, dtype=coeff.dtype) - 0.5
        coeff = torch.softmax(0.1 * noise, dim=-1)
    for _ in range(12):
        growth = 1 + (samples * coeff[:, None, :]).sum(-1, keepdim=True)
        gradient = (samples / growth).sum(1) / count - 0.01 * (coeff - 1 / 3)
        coeff = torch.softmax(coeff.log() + 12 * gradient, dim=-1)
    return coeff.cpu().numpy()[np.arange(n) // protocol.REFIT]


def _schedule(weights: np.ndarray, sigma: np.ndarray, eligible: np.ndarray) -> np.ndarray:
    changed = np.zeros(len(weights), dtype=bool)
    current = np.zeros(weights.shape[1])
    last = -protocol.MAX_HOLD
    for day, target in enumerate(weights):
        age = day - last
        forced = (
            np.any((current != 0) & ~eligible[day]) or variance_share(current, sigma[day]).max() > protocol.VARIANCE_CAP
        )
        if (
            forced
            or age >= protocol.MAX_HOLD
            or (age >= protocol.MIN_HOLD and np.abs(current - target).sum() >= protocol.DEAD_BAND)
        ):
            changed[day] = True
            current, last = target, day
    return changed


def build_plan(
    trial: Trial, signals: Signals, train: np.ndarray, device: str = "cpu", *, seed: int | None = None
) -> Plan:
    coefficients = None
    if trial.signal in ("erc", "shrink"):
        coefficients = (
            fit_blend(signals, train, device, seed=seed)
            if trial.signal == "shrink"
            else np.full((len(train), 3), 1 / 3)
        )
        score = (signals.pillars * coefficients[:, None, :]).sum(-1)
    else:
        score = getattr(signals, trial.signal)
    weights = risk_books(score, signals.sigma)
    mask = (
        _schedule(weights, signals.sigma, signals.eligible)
        if trial.clock == "carry"
        else np.ones(len(weights), dtype=bool)
    )
    return Plan(weights, mask, coefficients)
