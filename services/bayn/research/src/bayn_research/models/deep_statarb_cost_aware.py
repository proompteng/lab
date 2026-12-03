"""ALPHA-19 offline study. Close(t) decisions first trade at open(t+1).

The Colab entry point only accepts the canonical development panel. All model
selection statistics use a stitched path of strictly forward predictions.
"""

from __future__ import annotations

import argparse
import gzip
import hashlib
import itertools
import json
import math
import os
from dataclasses import asdict, dataclass
from pathlib import Path

import numpy as np
import torch
from numpy.lib.stride_tricks import sliding_window_view
from torch import Tensor, nn
from torch.nn import functional as F

from bayn_research.data.dev_cube import CANONICAL_DEV_CUTOFF, assert_not_holdout
from bayn_research.kernels.gpu_ops import garleanu_pedersen_rebalance, garman_klass_vol
from bayn_research.models.edgar_pead import rolling_pca_residuals_fast
from bayn_research.validation.cpcv import (
    ANNUAL_SESSIONS,
    DEFAULT_COST_SURFACE_BPS,
    annualized_sharpe,
    compute_pbo,
    deflated_sharpe_ratio,
    generate_cpcv_splits,
    pearson_corr,
)

DEV_FIRST = "2016-01-04"
DEV_SESSIONS = 2012
ASSETS = 138
SEEDS = (19, 73, 191)
PATH = 21
SMOOTH = 42
MIN_TRAIN = 252
BLOCKS = 20
PURGE = 20
EMBARGO = 5
LABEL_OFFSET = 2  # Signal, next-open fill, following-open mark.
ANNUAL_BORROW = 0.005
WEIGHT_CAP = 0.03
BATCH_DAYS = 96
EPOCHS = 4
SEASON_YEARS = 5
OU_WINDOW = 60


@dataclass(frozen=True)
class Trial:
    window: int
    factors: int
    seed: int
    seasonal: bool = True
    fit_bps: int = 10

    @property
    def name(self) -> str:
        channels = "seasonal" if self.seasonal else "residual"
        return f"w{self.window}-k{self.factors}-{channels}-tc{self.fit_bps}-s{self.seed}"


# Only this candidate may earn a holdout look; the grid and ablations cannot replace it.
REGISTERED = Trial(126, 8, SEEDS[0])
TRIALS = tuple(Trial(w, k, seed) for w in (126, 252) for k in (5, 8, 10) for seed in SEEDS) + tuple(
    trial for seed in SEEDS for trial in (Trial(126, 8, seed, seasonal=False), Trial(126, 8, seed, fit_bps=0))
)


@dataclass(frozen=True)
class DevPanel:
    dates: np.ndarray
    symbols: np.ndarray
    bars: np.ndarray  # (session, stock, open/high/low/close)
    baseline: np.ndarray  # (5/10 bp study tier, session, B0/Macro V3)

    def __post_init__(self) -> None:
        for date in self.dates:
            assert_not_holdout(str(date), label="ALPHA-19 input date")
        if (
            self.dates.shape != (DEV_SESSIONS,)
            or self.dates[0] != DEV_FIRST
            or self.dates[-1] != CANONICAL_DEV_CUTOFF
            or np.any(self.dates[1:] <= self.dates[:-1])
            or self.symbols.shape != (ASSETS,)
            or np.any(self.symbols[1:] <= self.symbols[:-1])
            or self.bars.shape != (DEV_SESSIONS, ASSETS, 4)
            or self.baseline.shape != (2, DEV_SESSIONS, 2)
            or not np.isfinite(self.baseline).all()
        ):
            raise ValueError("Expected exact ALPHA-19 development calendar, stock panel and baseline series")
        o, h, low, c = self.bars.transpose(2, 0, 1)
        present = np.isfinite(self.bars).all(axis=-1)
        if not (present | np.isnan(self.bars).all(axis=-1)).all() or np.any(
            present & ((low <= 0) | (low > np.minimum(o, c)) | (h < np.maximum(o, c)))
        ):
            raise ValueError("Invalid or partial OHLC bar")


def load_dev(path: Path) -> DevPanel:
    with np.load(path, allow_pickle=False) as archive:
        return DevPanel(**{name: archive[name] for name in ("dates", "symbols", "bars", "baseline")})


def pack_dev(source: Path, target: Path) -> None:
    with gzip.open(source, "rt", encoding="utf-8") as stream:
        raw = json.load(stream)
    panel = DevPanel(
        np.asarray(raw["dates"]),
        np.asarray(raw["symbols"]),
        np.asarray(raw["bars"], float),
        np.asarray(raw["baseline"]),
    )
    with target.open("xb") as stream:
        np.savez_compressed(stream, **vars(panel))


def seasonal_features(dates: np.ndarray, residuals: np.ndarray) -> np.ndarray:
    """Five annual lag returns, other-month mean and their contrast, from completed months only."""
    months = dates.astype("datetime64[M]").astype(int)
    bounds = np.r_[0, np.flatnonzero(np.diff(months)) + 1, len(months)]
    output = np.full((*residuals.shape, SEASON_YEARS + 2), np.nan)
    history: dict[int, np.ndarray] = {}
    for start, stop in itertools.pairwise(bounds):
        month = months[start]
        empty = np.full(residuals.shape[1], np.nan)
        annual = [history.get(month - 12 * year, empty) for year in range(1, SEASON_YEARS + 1)]
        other = [row for m, row in history.items() if 0 < month - m <= 12 * SEASON_YEARS and (month - m) % 12]
        nonseasonal = _available_mean(other) if other else empty
        output[start:stop] = np.stack([*annual, nonseasonal, _available_mean(annual) - nonseasonal], axis=-1)
        history[month] = residuals[start:stop].sum(axis=0)  # Incomplete stock-months remain missing.
    return output


def _available_mean(rows: list[np.ndarray]) -> np.ndarray:
    values = np.stack(rows)
    count = np.isfinite(values).sum(axis=0)
    return np.divide(np.nansum(values, axis=0), count, out=np.full(count.shape, np.nan), where=count > 0)


def _window_paths(residuals: np.ndarray, length: int) -> np.ndarray:
    result = np.full((*residuals.shape, length), np.nan)
    result[length - 1 :] = sliding_window_view(residuals, length, axis=0).cumsum(axis=-1)
    return result


@dataclass(frozen=True)
class Projection:
    inverse_vol: Tensor  # zero for ineligible stocks
    basis: Tensor  # orthonormal basis in inverse-vol risk space

    def weights(self, score: Tensor, rows: slice | None = None) -> Tensor:
        rows = slice(None) if rows is None else rows
        q, inv = self.basis[rows], self.inverse_vol[rows]
        raw = score.to(q.dtype).unsqueeze(-1)
        neutral = (raw - q @ (q.transpose(1, 2) @ raw)).squeeze(-1) * inv
        scale = torch.maximum(
            neutral.abs().sum(dim=1, keepdim=True), neutral.abs().amax(dim=1, keepdim=True) / WEIGHT_CAP
        )
        return neutral / scale.clamp_min(1.0)


@dataclass(frozen=True)
class Features:
    paths: Tensor
    calendar_channels: Tensor
    seasonal: np.ndarray
    residuals: np.ndarray
    loadings: np.ndarray
    volatility: np.ndarray
    eligible: np.ndarray
    projection: Projection

    def constraints(self, mask: np.ndarray) -> Projection:
        return make_projection(self.loadings, self.volatility, mask, self.paths.device)


def make_projection(loadings: np.ndarray, vol: np.ndarray, eligible: np.ndarray, device: torch.device) -> Projection:
    # Orthogonality of w=diag(inv_vol)*score requires removing span(diag(inv_vol)*[1, PCA]) from score.
    eligible = eligible & (eligible.sum(axis=1, keepdims=True) > loadings.shape[2] + 1)
    inv = np.divide(1.0, vol, out=np.zeros_like(vol), where=eligible)
    exposures = np.concatenate((np.ones_like(vol)[..., None], np.nan_to_num(loadings)), axis=-1)
    u, singular, _ = np.linalg.svd(exposures * inv[..., None], full_matrices=False)
    q = u * (singular > singular[:, :1] * 1e-12)[:, None, :]
    return Projection(torch.as_tensor(inv, device=device), torch.as_tensor(q, device=device))


def feature_panel(
    dates: np.ndarray, symbols: np.ndarray, bars: np.ndarray, window: int, factors: int, device: torch.device
) -> Features:
    opened, high, low, close = bars.transpose(2, 0, 1)
    close = close.copy()
    # Use the registered, announced RTX separation blackout for signals; execution uses actual tape marks.
    quarantine = (dates >= "2020-03-31") & (dates < "2020-04-06")
    close[quarantine[:, None] & (symbols == "RTX")[None, :]] = np.nan
    daily = np.vstack((np.full(close.shape[1], np.nan), close[1:] / close[:-1] - 1.0))
    residuals, loadings = rolling_pca_residuals_fast(daily, window, factors, device=str(device))
    vol = garman_klass_vol(opened, high, low, close, window=20, floor=0.05)
    paths = _window_paths(residuals, PATH)
    eligible = np.isfinite(paths).all(axis=-1) & np.isfinite(vol) & (vol > 0.0)
    eligible &= ~((dates == "2020-03-30")[:, None] & (symbols == "RTX")[None, :])
    z = np.nan_to_num(paths * math.sqrt(ANNUAL_SESSIONS) / vol[..., None]).clip(-12, 12)
    seasonal = seasonal_features(dates, residuals)
    channels = np.concatenate((np.nan_to_num(seasonal / 0.05).clip(-8, 8), np.isfinite(seasonal)), axis=-1)
    return Features(
        torch.as_tensor(z, dtype=torch.float32, device=device),
        torch.as_tensor(channels, dtype=torch.float32, device=device),
        seasonal,
        residuals,
        loadings,
        vol,
        eligible,
        make_projection(loadings, vol, eligible, device),
    )


class TemporalAllocator(nn.Module):
    """Shared stock CNN, temporal attention and a gated residual head; no stock ID or cross-date normalization."""

    def __init__(self, seasonal: bool = True) -> None:
        super().__init__()
        self.seasonal = seasonal
        width = 8
        self.conv = nn.Conv1d(1, width, kernel_size=3, padding=1)
        self.attention = nn.Linear(width, 1)
        self.residual = nn.Linear(width + (2 * (SEASON_YEARS + 2) if seasonal else 0), 2 * width)
        self.head = nn.Linear(width, 1)
        self.dropout = nn.Dropout(0.10)

    def forward(self, paths: Tensor, calendar_channels: Tensor) -> Tensor:
        hidden = F.gelu(self.conv(paths.reshape(-1, 1, PATH))).transpose(1, 2)
        attention = self.attention(hidden).softmax(dim=1)
        pooled = (attention * hidden).sum(dim=1)
        conditioning = torch.cat((pooled, calendar_channels.flatten(0, 1)), dim=1) if self.seasonal else pooled
        update, gate = self.residual(conditioning).chunk(2, dim=1)
        score = self.head(self.dropout(pooled + update.tanh() * gate.sigmoid()))
        return score.tanh().reshape(paths.shape[:2])


def decision_scores(model: TemporalAllocator, features: Features, start: int, stop: int) -> Tensor:
    """Causal smoothing on scores before current-date re-projection; no frozen stale hedges."""
    context = max(0, start - SMOOTH + 1)
    scores = model(features.paths[context:stop], features.calendar_channels[context:stop])
    scores = scores.masked_fill(features.projection.inverse_vol[context:stop] == 0, 0.0)
    padded = F.pad(scores.T.unsqueeze(0), (SMOOTH - 1 - start + context, 0))
    return F.avg_pool1d(padded, SMOOTH, stride=1).squeeze(0).T


@dataclass(frozen=True)
class PortfolioTerms:
    gross: Tensor
    traded: Tensor
    borrow: Tensor

    def net(self, bps: int) -> Tensor:
        return self.gross - self.traded * (bps / 10_000) - self.borrow


def open_labels(bars: np.ndarray, dates: np.ndarray, device: torch.device) -> tuple[Tensor, Tensor]:
    opened = bars[..., 0]
    labels = opened[2:] / opened[1:-1] - 1.0
    days = np.diff(dates.astype("datetime64[D]")).astype(float)[1:]
    return torch.as_tensor(labels, device=device), torch.as_tensor(days, device=device)


def portfolio_terms(weights: Tensor, labels: Tensor, days: Tensor) -> PortfolioTerms:
    """One-open-to-open returns and L1 traded notional against prior drifted holdings."""
    observed = torch.isfinite(labels)
    if torch.any((weights != 0) & ~observed):
        raise ValueError("Missing opening execution or terminal mark for nonzero weight")
    safe_returns = labels.masked_fill(~observed, 0.0)
    gross = (weights * safe_returns).sum(dim=1)
    if torch.any(~torch.isfinite(gross) | (gross <= -1)):
        raise ValueError("Non-finite or insolvent portfolio")
    drift = weights[:-1] * (1 + safe_returns[:-1]) / (1 + gross[:-1, None])
    previous = F.pad(drift, (0, 0, 1, 0))
    traded = (weights - previous).abs().sum(dim=1)
    borrow = (-weights).clamp_min(0).sum(dim=1) * (ANNUAL_BORROW / 365) * days
    return PortfolioTerms(gross, traded, borrow)


def sharpe_loss(weights: Tensor, terms: PortfolioTerms, bps: int, *, skip: int = 0) -> Tensor:
    net = terms.net(bps)[skip:]
    variance = (net - net.mean()).square().mean()
    return (
        -math.sqrt(ANNUAL_SESSIONS) * net.mean() / (variance + 1e-12).sqrt()
        + 0.2 * weights[skip:].square().sum(1).mean()
    )


@dataclass(frozen=True)
class Fold:
    train: slice
    test: slice


def walk_forward_folds(n_decisions: int, warmup: int, min_train: int = MIN_TRAIN, blocks: int = BLOCKS) -> list[Fold]:
    gap = LABEL_OFFSET + PURGE + EMBARGO
    first = warmup + min_train + gap
    if n_decisions - first < blocks or warmup < 0 or min_train < 2 or blocks < 1:
        raise ValueError("Too few sessions for expanding purged training and nonempty test blocks")
    test_blocks = np.array_split(np.arange(first, n_decisions), blocks)
    return [Fold(slice(warmup, int(b[0]) - gap), slice(int(b[0]), int(b[-1]) + 1)) for b in test_blocks]


def fit_fold(
    features: Features, labels: Tensor, days: Tensor, trial: Trial, train: slice, *, epochs: int = EPOCHS
) -> TemporalAllocator:
    torch.manual_seed(trial.seed)
    model = TemporalAllocator(trial.seasonal).to(features.paths.device)
    optimizer = torch.optim.AdamW(model.parameters(), lr=0.002, weight_decay=0.005)
    n_batches = math.ceil((train.stop - train.start) / BATCH_DAYS)
    boundaries = np.linspace(train.start, train.stop, n_batches + 1, dtype=int)
    for _ in range(epochs):
        for start, hi in itertools.pairwise(boundaries):
            lo = max(train.start, start - 1)
            rows = slice(lo, hi)
            weights = features.projection.weights(decision_scores(model, features, lo, hi), rows)
            terms = portfolio_terms(weights, labels[rows], days[rows])
            loss = sharpe_loss(weights, terms, trial.fit_bps, skip=start - lo)
            optimizer.zero_grad(set_to_none=True)
            loss.backward()
            nn.utils.clip_grad_norm_(model.parameters(), 1.0, error_if_nonfinite=True)
            optimizer.step()
    return model.eval()


def ou_signals(residuals: np.ndarray) -> tuple[np.ndarray, np.ndarray]:
    """AR(1) on trailing residual paths, with Avellaneda-Lee entry/exit hysteresis and a GP aim."""
    path = _window_paths(residuals, OU_WINDOW)
    x, y = path[..., :-1], path[..., 1:]
    mx, my = x.mean(axis=-1), y.mean(axis=-1)
    xx, yy = x - mx[..., None], y - my[..., None]
    denom = np.sum(xx**2, axis=-1)
    phi = np.divide((xx * yy).sum(axis=-1), denom, out=np.zeros_like(denom), where=denom > 0)
    stable = (phi > 0.0) & (phi < np.exp(-8.4 / ANNUAL_SESSIONS))
    phi = np.where(stable, phi, 0.0)
    equilibrium = (my - phi * mx) / (1 - phi)
    sigma = np.sqrt(((yy - phi[..., None] * xx) ** 2).mean(axis=-1) / (1 - phi**2))
    s = np.divide(path[..., -1] - equilibrium, sigma, out=np.zeros_like(sigma), where=stable & (sigma > 0))
    ou = np.zeros_like(s)
    prev = np.zeros(s.shape[1])
    for t, score in enumerate(s):
        prev = np.where(
            score < -1.25, 1.0, np.where(score > 1.25, -1.0, np.where((prev * score < -0.6) & stable[t], prev, 0.0))
        )
        ou[t] = prev
    # Faster-decaying forecasts receive a smaller aim; trade part of the way toward it.
    speed = 1 - phi
    gp = garleanu_pedersen_rebalance(np.clip(-s, -3, 3) * speed / (1 + speed / 0.05), impact_cost=380.0)
    return ou, gp


def benchmark_scores(features: Features) -> dict[str, np.ndarray]:
    annual = _available_mean(list(features.seasonal[..., :SEASON_YEARS].transpose(2, 0, 1)))
    ou, gp = ou_signals(features.residuals)
    return {
        "anniversary": np.nan_to_num(annual / 0.05),
        "seasonal-reversal": np.nan_to_num(features.seasonal[..., -1] / 0.05),
        "ou": ou,
        "ou-gp": gp,
    }


def concentration_mask(features: Features, base_weights: Tensor, rows: slice, count: int) -> np.ndarray:
    risk = np.abs(base_weights.detach().cpu().numpy()) * np.nan_to_num(features.volatility[rows])
    top = np.argsort(-risk, axis=1, kind="stable")[:, :count]
    mask = features.eligible.copy()
    mask[rows][np.arange(len(risk))[:, None], top] = False
    return mask


def _diagnostics(weights: Tensor, features: Features, rows: slice) -> dict[str, float]:
    w = weights.detach().cpu().numpy()
    exposures = (w[..., None] * np.nan_to_num(features.loadings[rows])).sum(axis=1)
    metrics = {
        "max_abs_dollar": float(np.abs(w.sum(axis=1)).max()),
        "max_abs_pca": float(np.abs(exposures).max()),
        "max_abs_weight": float(np.abs(w).max()),
        "mean_gross": float(np.abs(w).sum(axis=1).mean()),
    }
    if max(metrics["max_abs_dollar"], metrics["max_abs_pca"]) > 1e-10 or metrics["max_abs_weight"] > WEIGHT_CAP + 1e-12:
        raise ValueError(f"Projection failed: {metrics}")
    return metrics


def _score_path(
    score: Tensor, features: Features, rows: slice, labels: Tensor, days: Tensor, baseline: np.ndarray, *, stress: bool
) -> tuple[dict, dict[int, np.ndarray]]:
    def evaluate(weights: Tensor) -> tuple[dict, dict[int, np.ndarray]]:
        terms = portfolio_terms(weights, labels[rows], days[rows])
        net = {bp: terms.net(bp).cpu().numpy() for bp in DEFAULT_COST_SURFACE_BPS}
        return {
            "sharpe": {str(bp): annualized_sharpe(ret) for bp, ret in net.items()},
            "annual_one_way_turnover": float(terms.traded.mean()) * ANNUAL_SESSIONS / 2,
            "annual_borrow_drag": float(terms.borrow.mean()) * ANNUAL_SESSIONS,
            "correlation": {
                str(bp): [pearson_corr(net[bp], col) for col in baseline[i].T] for i, bp in enumerate((5, 10))
            },
            **_diagnostics(weights, features, rows),
        }, net

    with torch.no_grad():
        weights = features.projection.weights(score, rows)
        metrics, net = evaluate(weights)
        if stress:
            for count in (1, 3):
                mask = concentration_mask(features, weights, rows, count)
                stressed = features.constraints(mask).weights(score, rows)
                metrics[f"ex_top_{count}"] = evaluate(stressed)[0]
    return metrics, net


def _risk_gates(metrics: dict) -> dict[str, bool]:
    def at_least(value: float | None, threshold: float) -> bool:
        return value is not None and value >= threshold

    correlations = metrics["correlation"].values()
    return {
        "sharpe_5": at_least(metrics["sharpe"]["5"], 1.0),
        "sharpe_10": at_least(metrics["sharpe"]["10"], 0.85),
        "turnover": metrics["annual_one_way_turnover"] <= 10.0,
        "orthogonal": all(x is not None and abs(x) < 0.20 for pair in correlations for x in pair),
    }


def _causality(
    panel: DevPanel, features: Features, labels: Tensor, days: Tensor, fold: Fold, model: TemporalAllocator
) -> dict[str, bool]:
    cut = fold.test.stop - 1
    changed = panel.bars.copy()
    rng = np.random.default_rng(19)
    changed[cut + 1 :] *= rng.uniform(0.8, 1.2, (*changed[cut + 1 :].shape[:2], 1))
    trial = REGISTERED
    new = feature_panel(panel.dates, panel.symbols, changed, trial.window, trial.factors, features.paths.device)
    new_labels, new_days = open_labels(changed, panel.dates, features.paths.device)
    refit = fit_fold(new, new_labels, new_days, trial, fold.train)
    with torch.no_grad():
        old_w = features.projection.weights(decision_scores(model, features, fold.test.start, cut + 2)[:-1], fold.test)
        new_w = new.projection.weights(decision_scores(refit, new, fold.test.start, cut + 2)[:-1], fold.test)

    def same_prefix(a: np.ndarray, b: np.ndarray) -> bool:
        return np.array_equal(a[: cut + 1].view(np.uint64), b[: cut + 1].view(np.uint64))

    return {
        "pca_residuals": same_prefix(features.residuals, new.residuals),
        "pca_loadings": same_prefix(features.loadings, new.loadings),
        "seasonal_features": same_prefix(features.seasonal, new.seasonal),
        "parameters": all(
            torch.equal(x.view(torch.int32), y.view(torch.int32))
            for x, y in zip(model.parameters(), refit.parameters(), strict=True)
        ),
        "inference_weights": torch.equal(old_w.view(torch.int64), new_w.view(torch.int64)),
        "label_isolation": torch.equal(labels[fold.train].view(torch.int64), new_labels[fold.train].view(torch.int64))
        and torch.equal(days[fold.train], new_days[fold.train]),
    }


def develop(panel: DevPanel, device: torch.device) -> tuple[dict, TemporalAllocator]:
    labels, days = open_labels(panel.bars, panel.dates, device)
    folds = walk_forward_folds(len(labels), 252 + max(PATH, OU_WINDOW))
    start = folds[0].test.start
    rows = slice(start, len(labels))
    cpcv = generate_cpcv_splits(
        len(labels) - start, n_groups=6, k_test_groups=3, purge_sessions=PURGE, embargo_sessions=EMBARGO
    )
    baseline = panel.baseline[:, start + LABEL_OFFSET :]
    paths: dict[str, dict[int, np.ndarray]] = {}
    candidates = {}
    causal = None
    registered_model = None

    def evaluate(name: str, score: Tensor, features: Features, *, stress: bool = False) -> None:
        metrics, net = _score_path(score, features, rows, labels, days, baseline, stress=stress)
        paths[name] = net
        metrics["cpcv_sharpe"] = {str(bp): [annualized_sharpe(net[bp][s.test_indices]) for s in cpcv] for bp in (5, 10)}
        metrics["walk_forward_sharpe"] = {
            str(bp): [annualized_sharpe(net[bp][f.test.start - start : f.test.stop - start]) for f in folds]
            for bp in (5, 10)
        }
        candidates[name] = metrics

    for window, factors in dict.fromkeys((trial.window, trial.factors) for trial in TRIALS):
        features = feature_panel(panel.dates, panel.symbols, panel.bars, window, factors, device)
        if (window, factors) == (REGISTERED.window, REGISTERED.factors):
            for name, score in benchmark_scores(features).items():
                evaluate(name, torch.as_tensor(score[rows], device=device), features, stress=True)
        for trial in (t for t in TRIALS if (t.window, t.factors) == (window, factors)):
            predictions = []
            for i, fold in enumerate(folds):
                model = fit_fold(features, labels, days, trial, fold.train)
                if trial == REGISTERED and i == 0:
                    causal = _causality(panel, features, labels, days, fold, model)
                    if not all(causal.values()):
                        raise ValueError(f"Future perturbation changed prefix: {causal}")
                with torch.no_grad():
                    predictions.append(decision_scores(model, features, fold.test.start, fold.test.stop))
            evaluate(trial.name, torch.cat(predictions), features, stress=trial == REGISTERED)
            if trial == REGISTERED:
                registered_model = model
    assert registered_model is not None and causal is not None

    pbo = {}
    for bp in (5, 10):
        train_sr = np.array([[annualized_sharpe(p[bp][s.train_indices]) for p in paths.values()] for s in cpcv], float)
        test_sr = np.array([[annualized_sharpe(p[bp][s.test_indices]) for p in paths.values()] for s in cpcv], float)
        if not np.isfinite(train_sr).all() or not np.isfinite(test_sr).all():
            raise ValueError("PBO requires a rankable return path for every registered trial and split")
        pbo[str(bp)] = asdict(compute_pbo(train_sr, test_sr, candidate_ids=tuple(paths)))
    sharpes = np.asarray([annualized_sharpe(p[5]) for p in paths.values()], float)
    dsr, hurdle = deflated_sharpe_ratio(
        paths[REGISTERED.name][5], len(paths), float(sharpes.std(ddof=1) / np.sqrt(252))
    )
    primary = candidates[REGISTERED.name]
    positive = {bp: sum(sr is not None and sr > 0 for sr in primary["cpcv_sharpe"][bp]) for bp in ("5", "10")}
    gates = {
        **_risk_gates(primary),
        "pbo": all(p["pbo"] is not None and p["pbo"] < 0.25 for p in pbo.values()),
        "dsr": dsr is not None and dsr > 0,
        "positive_splits": min(positive.values()) >= 16,
        "ex_top_1": all(_risk_gates(primary["ex_top_1"]).values()),
        "seed_stability": all(all(_risk_gates(candidates[Trial(126, 8, seed).name]).values()) for seed in SEEDS),
        "causality": all(causal.values()),
    }
    fold_receipts = [
        {
            "train_start": str(panel.dates[f.train.start]),
            "train_last_decision": str(panel.dates[f.train.stop - 1]),
            "train_last_label": str(panel.dates[f.train.stop - 1 + LABEL_OFFSET]),
            "test_first_decision": str(panel.dates[f.test.start]),
            "test_last_mark": str(panel.dates[f.test.stop - 1 + LABEL_OFFSET]),
        }
        for f in folds
    ]
    result = {
        "registered": REGISTERED.name,
        "trials": [asdict(t) for t in TRIALS],
        "folds": fold_receipts,
        "sessions": len(labels) - start,
        "candidates": candidates,
        "pbo": pbo,
        "dsr_at_5bp": dsr,
        "dsr_daily_sharpe_hurdle": hurdle,
        "positive_cpcv_splits": positive,
        "gates": gates,
        "dev_pass": all(gates.values()),
        "causality": causal,
    }
    return result, registered_model


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    run = parser.add_subparsers(dest="command", required=True)
    pack = run.add_parser("pack")
    pack.add_argument("source", type=Path)
    pack.add_argument("target", type=Path)
    dev = run.add_parser("develop")
    dev.add_argument("panel", type=Path)
    dev.add_argument("output", type=Path)
    args = parser.parse_args()
    if args.command == "pack":
        pack_dev(args.source, args.target)
        return
    panel = load_dev(args.panel)
    if not torch.cuda.is_available() or "NVIDIA L4" not in torch.cuda.get_device_name():
        raise ValueError("ALPHA-19 empirical development requires an NVIDIA L4")
    if torch.__version__ != "2.14.1+cu130":
        raise ValueError(f"Expected PyTorch 2.14.1+cu130, got {torch.__version__}")
    os.environ.setdefault("CUBLAS_WORKSPACE_CONFIG", ":4096:8")
    torch.use_deterministic_algorithms(True)
    result, model = develop(panel, torch.device("cuda"))
    result.update(
        max_date=str(panel.dates[-1]),
        input_sha256=hashlib.sha256(args.panel.read_bytes()).hexdigest(),
        source_sha256=hashlib.sha256(Path(__file__).read_bytes()).hexdigest(),
        torch=torch.__version__,
        gpu=torch.cuda.get_device_name(),
    )
    if result["dev_pass"]:
        checkpoint = args.output.with_suffix(".pt")
        with checkpoint.open("xb") as stream:
            torch.save(
                {"trial": asdict(REGISTERED), "source_sha256": result["source_sha256"], "model": model.state_dict()},
                stream,
            )
        result["checkpoint_sha256"] = hashlib.sha256(checkpoint.read_bytes()).hexdigest()
    with args.output.open("x", encoding="utf-8") as stream:
        json.dump(result, stream, indent=2, sort_keys=True, allow_nan=False)
        stream.write("\n")


if __name__ == "__main__":
    main()
