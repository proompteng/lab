"""Full-family selection diagnostics. All trial columns share each time split and random draw."""

from __future__ import annotations

import math
from dataclasses import dataclass
from typing import Any

import numpy as np

from bayn_research.validation import ANNUAL_SESSIONS, deflated_sharpe_ratio, generate_cpcv_splits

DRAWS = 10_000
BLOCK = 5


@dataclass(frozen=True)
class Inference:
    n_eff: int
    trial_daily_sharpe_std: float
    dsr: tuple[float | None, ...]
    pbo: float | None
    bootstrap_sharpe_ci: np.ndarray
    bootstrap_prob_positive: np.ndarray
    white_p: float
    family_max_p: np.ndarray
    romano_wolf_p: np.ndarray
    seed: int
    groups: int
    purge: int
    embargo: int
    draws: int = DRAWS
    block: int = BLOCK


def _sharpe(total: np.ndarray, squares: np.ndarray, n: int | np.ndarray) -> np.ndarray:
    centered = squares - total**2 / n
    sd = np.sqrt(np.maximum(0, centered) / (n - 1))
    return np.divide(
        total * math.sqrt(ANNUAL_SESSIONS) / n, sd, out=np.zeros_like(total), where=centered > squares * 1e-14
    )


def _array(x: np.ndarray, device: str | None) -> Any:
    if device is None:
        return x
    import torch

    return torch.as_tensor(x, device=device)


def _host(x: Any) -> np.ndarray:
    return x if isinstance(x, np.ndarray) else x.cpu().numpy()


def cscv_pbo(
    returns: np.ndarray,
    *,
    groups: int,
    purge: int,
    embargo: int,
    device: str | None = None,
) -> float:
    """All equal group-count partitions. First in-sample maximum wins; OOS median ties fail."""
    t, k = returns.shape
    if k < 2 or groups % 2 or not 2 <= groups <= 14:
        raise ValueError("CSCV requires a family and 2..14 even groups")
    splits = generate_cpcv_splits(t, groups, groups // 2, purge, embargo)
    masks = np.zeros((2, len(splits), t))
    for i, split in enumerate(splits):
        masks[0, i, split.train_indices] = 1
        masks[1, i, split.test_indices] = 1
    counts = masks.sum(-1, keepdims=True)
    if np.any(counts < 2):
        raise ValueError("fewer than two sessions after purge/embargo")
    totals = _host(_array(masks, device) @ _array(np.column_stack((returns, returns**2)), device))
    train, test = _sharpe(totals[..., :k], totals[..., k:], counts)
    chosen = np.take_along_axis(test, train.argmax(axis=1, keepdims=True), axis=1)
    return float(np.mean((test > chosen).sum(1) >= (test < chosen).sum(1)))


def _window_sums(table: np.ndarray, length: int) -> np.ndarray:
    circular = np.concatenate((table, table[: length - 1]))
    return np.lib.stride_tricks.sliding_window_view(circular, length, axis=0).sum(-1)


def _resample(
    returns: np.ndarray,
    excess: np.ndarray,
    seed: int,
    device: str | None,
) -> tuple[np.ndarray, np.ndarray, np.ndarray]:
    """Circular block bootstrap and disjoint sign blocks, with the final partial block truncated to T."""
    t, k = returns.shape
    full, tail = divmod(t, BLOCK)
    bootstrap, signs = (np.random.default_rng(s) for s in np.random.SeedSequence(seed).spawn(2))
    table = np.column_stack((returns, returns**2, excess))
    windows = _array(_window_sums(table, BLOCK), device)
    if tail:
        partial = _array(_window_sums(table, tail), device)
    signed = _array(np.add.reduceat(excess, np.arange(0, t, BLOCK), axis=0), device)
    boot = np.empty((DRAWS, k))
    centered_max = np.empty(DRAWS)
    null = np.empty_like(boot)
    original = excess.sum(0)
    squares = (excess**2).sum(0)
    # Reduce repeated starts to counts. Never allocate a draws x sessions x trials cube.
    for i in range(0, DRAWS, 512):
        n = min(512, DRAWS - i)
        rows = slice(i, i + n)
        starts = bootstrap.integers(t, size=(n, full + bool(tail)))
        bins = starts[:, :full] + np.arange(n)[:, None] * t
        counts = np.bincount(bins.ravel(), minlength=n * t).reshape(n, t).astype(np.float64)
        totals = _array(counts, device) @ windows
        if tail:
            totals += partial[_array(starts[:, -1], device)]
        draws = _host(totals)
        boot[rows] = _sharpe(draws[:, :k], draws[:, k : 2 * k], t)
        centered_max[rows] = (draws[:, 2 * k :] - original).max(1)
        flips = 2.0 * signs.integers(2, size=(n, len(signed))) - 1.0
        null[rows] = _sharpe(_host(_array(flips, device) @ signed), squares, t)
    return boot, centered_max, null


def _p(null: np.ndarray, observed: np.ndarray | float) -> np.ndarray:
    exceed = (null >= observed) | np.isclose(null, observed, rtol=1e-12, atol=1e-12)
    return (1 + exceed.sum(0)) / (1 + len(null))


def _stepdown(null: np.ndarray, observed: np.ndarray) -> np.ndarray:
    order = np.argsort(-observed, kind="stable")
    maxima = np.maximum.accumulate(null[:, order[::-1]], axis=1)[:, ::-1]
    adjusted = np.empty_like(observed)
    adjusted[order] = np.maximum.accumulate(_p(maxima, observed[order]))
    return adjusted


def selection_statistics(
    returns: np.ndarray,
    excess: np.ndarray,
    *,
    n_eff: int,
    trial_daily_sharpe_std: float | None = None,
    groups: int = 10,
    purge: int = 5,
    embargo: int = 5,
    seed: int = 0,
    device: str | None = None,
) -> Inference:
    """Daily DSR/PBO and paired bootstrap inference against a specified matched benchmark."""
    t, k = returns.shape
    if (
        t < BLOCK
        or k < 1
        or type(n_eff) is not int
        or n_eff < k
        or returns.shape != excess.shape
        or not np.isfinite(returns).all()
        or not np.isfinite(excess).all()
    ):
        raise ValueError("need aligned finite returns, at least five sessions and N_eff >= family size")
    if trial_daily_sharpe_std is None:
        if k == 1 and n_eff > 1:
            raise ValueError("supply Dev trial dispersion for a locked candidate")
        daily_sr = _sharpe(returns.sum(0), (returns**2).sum(0), t) / math.sqrt(ANNUAL_SESSIONS)
        trial_daily_sharpe_std = float(daily_sr.std(ddof=1)) if k > 1 else 0.0
    if not math.isfinite(trial_daily_sharpe_std) or trial_daily_sharpe_std < 0:
        raise ValueError("invalid trial Sharpe dispersion")
    dsr = tuple(
        deflated_sharpe_ratio(column, n_eff, trial_daily_sharpe_std)[0] if np.ptp(column) else None
        for column in returns.T
    )
    pbo = cscv_pbo(returns, groups=groups, purge=purge, embargo=embargo, device=device) if k > 1 else None
    boot, centered_max, null = _resample(returns, excess, seed, device)
    observed = _sharpe(excess.sum(0), (excess**2).sum(0), t)
    return Inference(
        n_eff,
        trial_daily_sharpe_std,
        dsr,
        pbo,
        np.quantile(boot, [0.025, 0.5, 0.975], axis=0),
        (boot > 0).mean(0),
        float(_p(centered_max, excess.sum(0).max())),
        _p(null.max(1, keepdims=True), observed),
        _stepdown(null, observed),
        seed,
        groups,
        purge,
        embargo,
    )
