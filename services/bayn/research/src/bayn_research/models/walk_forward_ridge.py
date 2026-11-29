"""Causal, device-independent PyTorch forecasts for a single asset universe.

Rows are completed close observations. A decision at t can train on a row s only
when s + max(horizons) <= t, and only if s belongs to the fit mask. Forecasts
are executed at the next observed session's open, never at the signal close.
"""

from __future__ import annotations

import math
from dataclasses import dataclass
from typing import Literal

import numpy as np
import torch
from torch import Tensor

from bayn_research.kernels import garleanu_pedersen_rebalance, garman_klass_vol, rolling_pca_residuals

HORIZONS = (5, 10, 20)
RETURN_WINDOWS = (5, 20, 60, 126)
FEATURE_NAMES = ("return5", "return20", "return60", "return126", "gk_ratio", "vwap_atr", "pca8", "volume_shock")


def trailing(values: Tensor, window: int, *, maximum: bool = False) -> Tensor:
    """Full-window rolling mean or max. A missing observation invalidates the window."""
    out = torch.full_like(values, torch.nan)
    if len(values) >= window:
        rows = values.unfold(0, window, 1)
        out[window - 1 :] = rows.amax(-1) if maximum else rows.mean(-1)
    return out


def close_returns(close: Tensor) -> Tensor:
    out = torch.full_like(close, torch.nan)
    out[1:] = close[1:] / close[:-1] - 1
    return out


def lagged_return(close: Tensor, window: int) -> Tensor:
    out = torch.full_like(close, torch.nan)
    if len(close) > window:
        history = close.unfold(0, window + 1, 1)
        out[window:] = (close[window:] / close[:-window] - 1).masked_fill(~history.isfinite().all(-1), torch.nan)
    return out


def rank_normalize(values: Tensor) -> Tensor:
    """Session-wise midranks in [-1, 1], with tied values equal and NaNs excluded."""
    if values.ndim != 2:
        raise ValueError("values must have shape (sessions, assets)")
    finite = values.isfinite()
    sorted_values, order = values.masked_fill(~finite, torch.inf).sort(dim=1, stable=True)
    place = torch.arange(values.shape[1], device=values.device).expand_as(order)
    breaks = sorted_values[:, 1:] != sorted_values[:, :-1]
    start = torch.cat((torch.ones_like(finite[:, :1]), breaks), dim=1)
    end = torch.cat((breaks, torch.ones_like(finite[:, :1])), dim=1)
    first = torch.where(start, place, 0).cummax(dim=1).values
    last = torch.where(end, place, values.shape[1] - 1).flip((1,)).cummin(dim=1).values.flip((1,))
    scaled = (first + last).to(values.dtype) / (finite.sum(dim=1, keepdim=True) - 1).clamp_min(1) - 1
    scaled = torch.where(finite.sum(dim=1, keepdim=True) == 1, 0, scaled)
    return torch.empty_like(values).scatter_(1, order, scaled).masked_fill(~finite, torch.nan)


@dataclass(frozen=True)
class FeaturePanel:
    values: Tensor  # T, A, K; ranked separately within stock-only or ETF-only universe
    returns: Tensor  # T, A; close-to-close, including missing observations
    daily_vol: Tensor


@torch.no_grad()
def build_features(bars: Tensor, *, pca_window: int = 60) -> FeaturePanel:
    """Build the registered features from one (T, A, OHLCV+VWAP) panel."""
    if bars.ndim != 3 or bars.shape[-1] != 6 or not bars.is_floating_point():
        raise ValueError("bars must be a floating-point (sessions, assets, 6) tensor")
    if pca_window <= 8:
        raise ValueError("PCA window must exceed eight components")
    o, h, low, c, volume, vwap = bars.unbind(dim=-1)
    returns = close_returns(c)
    vol = trailing(returns.square(), 60).sqrt().clamp_min(0.002)
    prev_close = torch.full_like(c, torch.nan)
    prev_close[1:] = c[:-1]
    true_range = torch.maximum(h - low, torch.maximum((h - prev_close).abs(), (low - prev_close).abs()))
    atr = trailing(true_range, 20).clamp_min(1e-12)
    adv = torch.full_like(volume, torch.nan)
    adv[1:] = trailing(volume[:-1], 20)
    shock = (volume / adv).log()
    gk_short = garman_klass_vol(o, h, low, c, window=5, annualization=1)
    gk_long = garman_klass_vol(o, h, low, c, window=60, annualization=1, floor=1e-6)
    pca = rolling_pca_residuals(returns, pca_window, n_components=8, lag_loadings=True)
    raw = [
        *(lagged_return(c, d) / (vol * math.sqrt(d)) for d in RETURN_WINDOWS),
        gk_short / gk_long,
        (c - vwap) / atr,
        pca,
        shock,
    ]
    # All features rank the same eligible cross section; missing assets cannot affect a rank.
    valid = torch.stack([x.isfinite() for x in raw]).all(dim=0)
    ranked = torch.stack([rank_normalize(x.masked_fill(~valid, torch.nan)) for x in raw], dim=-1)
    return FeaturePanel(ranked, returns, vol)


def risk_adjusted_labels(bars: Tensor, vol: Tensor, horizons: tuple[int, ...] = HORIZONS) -> Tensor:
    """Use next-open to horizon-close returns and risk known at the signal close."""
    _check_horizons(horizons)
    o, c = bars[..., 0], bars[..., 3]
    labels = torch.full((*c.shape, len(horizons)), torch.nan, dtype=c.dtype, device=c.device)
    for i, h in enumerate(horizons):
        if len(c) > h:
            observed = c[1:].unfold(0, h, 1).isfinite().all(-1)
            outcome = (c[h:] / o[1 : len(c) - h + 1] - 1) / (vol[:-h] * math.sqrt(h))
            labels[:-h, :, i] = outcome.clamp(-8, 8).masked_fill(~(observed & outcome.isfinite()), torch.nan)
    return labels


def _check_horizons(horizons: tuple[int, ...]) -> None:
    if not horizons or tuple(sorted(set(horizons))) != horizons or horizons[0] < 1:
        raise ValueError("horizons must be strictly increasing positive session counts")


@dataclass(frozen=True)
class ModelSpec:
    family: Literal["ridge", "gated"] = "ridge"
    l2: float = 0.1
    group_lasso: float = 0.0
    refit_every: int = 63
    min_fit_sessions: int = 60

    def __post_init__(self) -> None:
        if (
            self.family not in ("ridge", "gated")
            or not math.isfinite(self.l2)
            or self.l2 <= 0
            or not math.isfinite(self.group_lasso)
            or self.group_lasso < 0
            or (self.family == "ridge" and self.group_lasso != 0)
            or min(self.refit_every, self.min_fit_sessions) < 1
        ):
            raise ValueError("invalid walk-forward model spec")


@dataclass(frozen=True)
class FittedPredictor:
    mean: Tensor
    scale: Tensor
    bias: Tensor
    linear: Tensor
    hidden: tuple[Tensor, Tensor, Tensor] | None

    def __post_init__(self) -> None:
        # JSON restores these coefficients in row-major order. Keep the fitted path on
        # the same GEMM layout so serialization does not change its rounding.
        object.__setattr__(self, "linear", self.linear.contiguous())

    def predict(self, values: Tensor) -> Tensor:
        x = (values - self.mean) / self.scale
        pred = x @ self.linear + self.bias
        if self.hidden is not None:
            hidden, gate, head = self.hidden
            pred = pred + (torch.tanh(x @ hidden) * torch.sigmoid(x @ gate)) @ head
        return pred

    def as_json(self) -> dict:
        return {
            "mean": self.mean.tolist(),
            "scale": self.scale.tolist(),
            "bias": self.bias.tolist(),
            "linear": self.linear.tolist(),
            "hidden": None if self.hidden is None else [tensor.tolist() for tensor in self.hidden],
        }

    @classmethod
    def from_json(cls, value: dict, *, dtype: torch.dtype) -> FittedPredictor:
        def tensor(key: str) -> Tensor:
            return torch.tensor(value[key], dtype=dtype)

        hidden = value["hidden"]
        return cls(
            tensor("mean"),
            tensor("scale"),
            tensor("bias"),
            tensor("linear"),
            None if hidden is None else tuple(torch.tensor(x, dtype=dtype) for x in hidden),
        )


def _fit(values: Tensor, labels: Tensor, spec: ModelSpec) -> FittedPredictor:
    mean = values.mean(dim=0)
    scale = values.std(dim=0, unbiased=False).clamp_min(1e-6)
    x = (values - mean) / scale
    bias = labels.mean(dim=0)
    y = labels - bias
    identity = torch.eye(x.shape[-1], dtype=x.dtype, device=x.device)
    # JSON restores row-major coefficients. Keep the live fit's layout identical so
    # GEMM does not choose a different accumulation order after checkpoint restore.
    ridge = torch.linalg.solve(x.T @ x / len(x) + spec.l2 * identity, x.T @ y / len(x)).contiguous()
    if spec.family == "ridge":
        return FittedPredictor(mean, scale, bias, ridge, None)

    # Use the same seeded initialization on both devices. Fit a small residual on the ridge signal.
    generator = torch.Generator().manual_seed(14)

    def initialized(rows: int, cols: int) -> Tensor:
        return (torch.randn(rows, cols, generator=generator, dtype=x.dtype) * 0.1).to(x.device).requires_grad_()

    with torch.enable_grad():
        linear = ridge.detach().clone().requires_grad_()
        hidden, gate, head = initialized(x.shape[1], 8), initialized(x.shape[1], 8), initialized(8, y.shape[1])
        params = (linear, hidden, gate, head)
        optimizer = torch.optim.Adam(params, lr=0.015, foreach=False)
        for _ in range(12):
            optimizer.zero_grad()
            pred = x @ linear + (torch.tanh(x @ hidden) * torch.sigmoid(x @ gate)) @ head
            l2 = sum(p.square().sum() for p in params)
            groups = torch.linalg.vector_norm(torch.cat((linear, hidden, gate), dim=1), dim=1).sum()
            loss = (pred - y).square().mean() + spec.l2 * l2 / y.shape[1] + spec.group_lasso * groups
            loss.backward()
            optimizer.step()
    return FittedPredictor(mean, scale, bias, linear.detach(), (hidden.detach(), gate.detach(), head.detach()))


@dataclass(frozen=True)
class WalkForwardResult:
    scores: Tensor
    fitted: FittedPredictor | None
    last_refit: int | None


DEFAULT_MODEL_SPEC = ModelSpec()


@torch.no_grad()
def walk_forward_predict(
    features: Tensor,
    labels: Tensor,
    spec: ModelSpec = DEFAULT_MODEL_SPEC,
    *,
    horizons: tuple[int, ...] = HORIZONS,
    train_mask: np.ndarray | None = None,
) -> WalkForwardResult:
    """Fit only mature label rows in the expanding, optionally CPCV-masked prefix."""
    _check_horizons(horizons)
    if features.ndim != 3 or labels.shape != (*features.shape[:2], len(horizons)):
        raise ValueError("expected (T, A, features) and (T, A, horizons) tensors")
    if features.device != labels.device or features.dtype != labels.dtype:
        raise ValueError("features and labels must have the same device and dtype")
    n = len(features)
    if train_mask is not None and (train_mask.shape != (n,) or train_mask.dtype != np.bool_):
        raise ValueError("train_mask must be a boolean vector over sessions")
    train = features.isfinite().all(dim=-1) & labels.isfinite().all(dim=-1)
    if train_mask is not None:
        train &= torch.as_tensor(train_mask, device=features.device)[:, None]
    scores = torch.full_like(labels, torch.nan)
    fit = None
    last_refit = None
    for t in range(0, n, spec.refit_every):
        mature = max(0, t + 1 - horizons[-1])
        valid = train[:mature]
        if int(valid.any(dim=1).sum()) >= spec.min_fit_sessions:
            fit = _fit(features[:mature][valid], labels[:mature][valid], spec)
            last_refit = t
        if fit is not None:
            # Per-session matrix shape stays fixed even when an input prefix ends mid-block.
            for s in range(t, min(t + spec.refit_every, n)):
                scores[s] = fit.predict(features[s])
    return WalkForwardResult(scores, fit, last_refit)


def neutral_aims(scores: Tensor, returns: Tensor, *, impact: float, step: int = 5) -> np.ndarray:
    """Dollar-neutral long/short aims in one universe with a 7% trailing risk cap.

    Estimate portfolio variance directly from the trailing projected return series
    (equivalent to w' Σ w) with 25% diagonal shrinkage. Apply the GP partial
    adjustment on scheduled reviews. Execution and price drift are separate.
    """
    if scores.ndim != 3 or returns.shape != scores.shape[:2] or step < 1:
        raise ValueError("expected aligned forecasts and returns, and a positive review interval")
    ranks = rank_normalize(scores.mean(dim=-1)).detach().cpu().numpy()
    past = returns.detach().cpu().numpy()
    aims = np.zeros_like(ranks)
    prev = np.zeros(ranks.shape[1])
    for t in range(59, len(ranks)):
        eligible = np.isfinite(ranks[t]) & np.isfinite(past[t - 59 : t + 1]).all(axis=0)
        if t % step == 0 or np.any(prev[~eligible]):
            # Paired tails rank only the stocks (or ETFs) in this book, never against the other universe.
            rank = np.where(eligible, ranks[t], 0)
            raw = np.sign(rank) * np.maximum(np.abs(rank) - 0.6, 0)
            aim = _cap_neutral(raw, 1.0)
            prev = garleanu_pedersen_rebalance(aim, impact_cost=impact, initial_weights=prev)
            prev[~eligible] = 0
            prev = _cap_neutral(prev, np.abs(prev).sum())
            window = past[t - 59 : t + 1, eligible]
            if window.size:
                weights = prev[eligible]
                projected = window @ weights
                variance = 0.75 * projected.var(ddof=1) + 0.25 * (window.var(axis=0, ddof=1) @ weights**2)
                prev *= min(1.0, 0.07 / max(math.sqrt(252 * variance), 1e-12))
        aims[t] = prev
    return aims


def _cap_neutral(weights: np.ndarray, gross: float) -> np.ndarray:
    positive = weights.clip(min=0)
    negative = (-weights).clip(min=0)
    long = positive.sum()
    short = negative.sum()
    matched = min(long, short, gross / 2)
    if matched == 0:
        return np.zeros_like(weights)
    return positive * (matched / long) - negative * (matched / short)
