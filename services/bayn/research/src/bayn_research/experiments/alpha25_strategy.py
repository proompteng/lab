"""Canonical next-open projection of ALPHA-25 with fresh feature and fit rebuilds."""

from __future__ import annotations

import hashlib
import os
from pathlib import Path

import numpy as np
import torch

from bayn_research.experiments.alpha25_data import HEDGE, STOCKS, load_payload, load_ranges
from bayn_research.experiments.alpha25_gpu import make_designs, subset_design
from bayn_research.models.intraday_deep_loggrowth import (
    ANNUAL_BORROW,
    HOLD,
    TRIAL_GRID,
    Design,
    fit_walk_forward,
    gk20,
    predict_path,
)

ROSTER = (*STOCKS, HEDGE)


def _scale_ratio(actual: np.ndarray, reference: np.ndarray) -> np.ndarray:
    ratio = np.ones(actual.shape, dtype=np.float64)
    same = np.isclose(actual, reference, rtol=0.0, atol=0.0, equal_nan=True)
    changed = ~same
    valid = changed & np.isfinite(actual) & np.isfinite(reference) & (reference > 0)
    ratio[valid] = actual[valid] / reference[valid]
    ratio[changed & ~valid] = np.nan
    return ratio


def _overlay_evaluator_bars(
    data: dict[str, np.ndarray],
    high: np.ndarray,
    low: np.ndarray,
    bars: np.ndarray,
    *,
    daily_cols: np.ndarray,
    intraday_cols: np.ndarray,
    roster_indices: np.ndarray,
) -> tuple[dict[str, np.ndarray], np.ndarray, np.ndarray]:
    ref_daily = data["daily_bars"][:, daily_cols]
    cols = min(bars.shape[2], ref_daily.shape[2])
    changed_rows = ~np.all(
        np.isclose(bars[..., :cols], ref_daily[..., :cols], rtol=0.0, atol=0.0, equal_nan=True), (1, 2)
    )
    if not changed_rows.any():
        return data, high, low

    rows = np.flatnonzero(changed_rows)
    perturbed = dict(data)
    daily_bars = data["daily_bars"].copy()
    daily_bars[np.ix_(rows, daily_cols, np.arange(cols))] = bars[rows, :, :cols]
    perturbed["daily_bars"] = daily_bars

    open_scale = _scale_ratio(bars[rows, :, 0], ref_daily[rows, :, 0]).astype(np.float32)
    high_scale = _scale_ratio(bars[rows, :, 1], ref_daily[rows, :, 1]).astype(np.float32)
    low_scale = _scale_ratio(bars[rows, :, 2], ref_daily[rows, :, 2]).astype(np.float32)
    close_scale = _scale_ratio(bars[rows, :, 3], ref_daily[rows, :, 3]).astype(np.float32)

    opens = data["open"].copy()
    opens[np.ix_(rows, intraday_cols)] *= open_scale
    perturbed["open"] = opens

    close = data["close"].copy()
    close[np.ix_(rows, intraday_cols)] *= close_scale[..., None]
    perturbed["close"] = close

    vwap = data["vwap"].copy()
    vwap[np.ix_(rows, intraday_cols)] *= close_scale[..., None]
    perturbed["vwap"] = vwap

    if cols > 4:
        vol_scale = _scale_ratio(bars[rows, :, 4], ref_daily[rows, :, 4]).astype(np.float32)
        volume = data["volume"].astype(np.float32, copy=True)
        sub_vol = volume[np.ix_(rows, intraday_cols)]
        volume[np.ix_(rows, intraday_cols)] = np.where(sub_vol >= 0, sub_vol * vol_scale[..., None], sub_vol)
        perturbed["volume"] = volume

    perturbed_high = high.copy()
    perturbed_high[np.ix_(rows, roster_indices)] *= high_scale
    perturbed_low = low.copy()
    perturbed_low[np.ix_(rows, roster_indices)] *= low_scale
    return perturbed, perturbed_high, perturbed_low


def build_trials(
    data: dict[str, np.ndarray],
    high: np.ndarray,
    low: np.ndarray,
    *,
    device: str = "cpu",
) -> dict:
    """Create fresh per-trial builders that rebuild features and fits from evaluator inputs."""
    ref_dates = data["dates"].copy()
    daily_symbols = list(data["daily_symbols"])
    intraday_symbols = list(data["symbols"])
    expected_symbols = tuple(symbol for symbol in ROSTER if symbol in daily_symbols)
    roster_indices = np.asarray([ROSTER.index(symbol) for symbol in expected_symbols], dtype=np.int64)
    daily_cols = np.asarray([daily_symbols.index(symbol) for symbol in expected_symbols], dtype=np.int64)
    intraday_cols = np.asarray([intraday_symbols.index(symbol) for symbol in expected_symbols], dtype=np.int64)
    available = torch.as_tensor(np.isin(ROSTER, expected_symbols), device=device)
    a_borrow = (np.roll(ref_dates.astype("datetime64[D]"), -HOLD) - ref_dates.astype("datetime64[D]")).astype(
        np.int64
    ).clip(min=0) * (ANNUAL_BORROW / 365)
    borrow_a = torch.as_tensor(a_borrow, dtype=torch.float32, device=device)
    borrow_b = torch.full_like(borrow_a, ANNUAL_BORROW / 252)

    # Reuse panel extraction only across identical evaluator bar bytes; any perturbation rebuilds fresh.
    panel_cache: dict[str, object] = {"digest": None, "panels": None}

    def panels_for(bars: np.ndarray):
        digest = hashlib.sha256(np.ascontiguousarray(bars, dtype=np.float64).tobytes()).digest()
        if panel_cache["digest"] != digest:
            perturbed, p_high, p_low = _overlay_evaluator_bars(
                data,
                high,
                low,
                bars,
                daily_cols=daily_cols,
                intraday_cols=intraday_cols,
                roster_indices=roster_indices,
            )
            panel_cache["panels"] = make_designs(perturbed, p_high, p_low, device=device, fused=False)
            panel_cache["digest"] = digest
        return panel_cache["panels"]

    def builder(name: str):
        track, architecture, subset = TRIAL_GRID[name]
        intraday = track == "B"

        def build(dates, symbols, bars, train_mask):
            if tuple(symbols) != expected_symbols or not np.array_equal(dates, ref_dates):
                raise ValueError("canonical panel does not match the verified ALPHA-25 overlap")
            if train_mask.shape != (len(ref_dates),) or train_mask.dtype != np.bool_:
                raise ValueError("canonical evaluation requires a boolean per-session train mask")
            torch.set_num_threads(2)
            torch.use_deterministic_algorithms(True)
            panels = panels_for(bars)
            fitted = subset_design(panels, track, subset, available=available)
            observed = torch.as_tensor(bars.copy(), device=device)
            risk = fitted.risk.clone()
            risk[:, roster_indices] = gk20(*[observed[..., i] for i in range(4)]).float()
            design = Design(fitted.x, risk, fitted.beta, fitted.eligible & risk.isfinite())
            fits = fit_walk_forward(
                design,
                panels[5 if intraday else 4],
                borrow_b if intraday else borrow_a,
                train_mask[None],
                architecture,
                hedged=intraday,
            )
            path = predict_path(design, fits, architecture, hedged=intraday)
            mask = np.arange(len(dates)) % HOLD == 0
            mask[-1] = False
            return path[0, :, roster_indices].cpu().numpy(), mask

        return build

    return {name: builder(name) for name in TRIAL_GRID}


def load_trials(data_root: Path) -> dict:
    data = load_payload(data_root / "equity.npz")
    high, low = load_ranges(data_root / "ranges.npz", data["dates"])
    return build_trials(data, high, low, device="cpu")


if "BAYN_ALPHA25_DATA" in os.environ:
    # This module is loaded from its actual bytes by bayn-playground evaluate, not imported for training.
    TRIALS = load_trials(Path(os.environ["BAYN_ALPHA25_DATA"]))
