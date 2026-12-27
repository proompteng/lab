"""Registered ALPHA-14 grids, gates and diagnostics. No transport or live broker access."""

from __future__ import annotations

import itertools
from dataclasses import asdict, dataclass
from typing import Any

import numpy as np
import torch

from bayn_research.models.crypto_trend import CryptoSpec, crypto_aims
from bayn_research.models.walk_forward_ridge import (
    HORIZONS,
    FittedPredictor,
    ModelSpec,
    build_features,
    neutral_aims,
    risk_adjusted_labels,
    walk_forward_predict,
)
from bayn_research.validation.cpcv import (
    annualized_sharpe,
    compute_pbo,
    deflated_sharpe_ratio,
    generate_cpcv_splits,
    pearson_corr,
)
from bayn_research.validation.portfolio import OpeningReplay, PortfolioPath, compound_to_sessions, performance

CRYPTO_FEES = (15, 25, 35, 50)
EQUITY_FEES = (2, 5, 10, 15, 25)
CRYPTO_FLOOR = 25
EQUITY_FLOOR = 10
SHORT_BORROW = 0.005
TURNOVER_CAP = 12.0
CRYPTO_BURN_IN = 84
EQUITY_SEED = 315
PURGE = 20
EMBARGO = 5
CRYPTO_TRIALS = {
    f"C{lookback}-{top}-{int(vol * 100)}": CryptoSpec(lookback, top, vol, drawdown)
    for lookback, (top, drawdown), vol in itertools.product((42, 84), ((2, 0.12), (4, 0.20)), (0.12, 0.20))
}


@dataclass(frozen=True)
class EquityTrial:
    universe: str
    model: ModelSpec
    impact: float


EQUITY_TRIALS = {
    f"{universe}-{family}-{i}": EquityTrial(
        universe, ModelSpec(family, l2, group if family == "gated" else 0.0), impact
    )
    for universe, family, (i, (l2, group, impact)) in itertools.product(
        ("stock", "etf"), ("ridge", "gated"), enumerate(((0.10, 0.005, 12.0), (0.50, 0.02, 36.0)))
    )
}


@dataclass(frozen=True)
class StudyInputs:
    equity_dates: np.ndarray
    equity_bars: np.ndarray
    stock_mask: np.ndarray
    crypto_dates: np.ndarray
    crypto_bars: np.ndarray
    baseline: np.ndarray  # (XNYS sessions, [Frozen B0, Macro V3]), both 5 bp one-way


def _folds(n: int, start: int):
    return generate_cpcv_splits(n - start, n_groups=6, k_test_groups=2, purge_sessions=PURGE, embargo_sessions=EMBARGO)


def _fit_mask(n: int, start: int, train: np.ndarray, test: np.ndarray) -> np.ndarray:
    mask = np.zeros(n, dtype=bool)
    # The seed predates every scored observation, including splits that test the first group.
    mask[: min(start, start + int(test[0]) - PURGE)] = True
    mask[start + train] = True
    return mask


def _paired_sample(inputs: StudyInputs, net: np.ndarray, first: str, *, crypto: bool) -> tuple[np.ndarray, np.ndarray]:
    sessions = inputs.equity_dates >= first
    base = inputs.baseline[sessions]
    if crypto:
        # Supply the preceding equity session as an interval boundary. Drop its return,
        # which includes all earlier crypto days but is outside the sample.
        offset = np.searchsorted(inputs.equity_dates, first)
        begin = max(np.searchsorted(inputs.equity_dates, inputs.crypto_dates[0]), offset - 1)
        aligned = compound_to_sessions(inputs.crypto_dates, net, inputs.equity_dates[begin:])
        paired = aligned[offset - begin :]
    else:
        paired = net[sessions]
    return paired, base


def _cost_metrics(path: PortfolioPath, selection: np.ndarray, fees: tuple[int, ...], annual: int) -> dict:
    return {
        str(fee): {
            **performance(path.returns[i, selection], annual),
            "annualTurnover": float(np.mean(path.turnover[i, selection]) * annual),
            "annualBorrowDrag": float(np.mean(path.borrow[i, selection]) * annual),
            "staleHoldingDays": int(path.stale_holding_days[i, selection].sum()),
        }
        for i, fee in enumerate(fees)
    }


def _diagnostics(
    inputs: StudyInputs,
    paths: dict[str, PortfolioPath],
    fold_paths: list[dict[str, np.ndarray]],
    *,
    crypto: bool,
) -> dict:
    ids = tuple(paths)
    dates = inputs.crypto_dates if crypto else inputs.equity_dates
    fees, primary, annual, first = (
        (CRYPTO_FEES, CRYPTO_FLOOR, 365, CRYPTO_BURN_IN) if crypto else (EQUITY_FEES, EQUITY_FLOOR, 252, EQUITY_SEED)
    )
    fee_i = fees.index(primary)
    folds = _folds(len(dates), first)
    train, test = (np.full((len(folds), len(ids)), np.nan) for _ in range(2))
    for i, (fold, candidates) in enumerate(zip(folds, fold_paths, strict=True)):
        for j, candidate in enumerate(ids):
            returns = candidates[candidate][first:]
            for indices, matrix in ((fold.train_indices, train), (fold.test_indices, test)):
                sharpe = annualized_sharpe(returns[indices], annual)
                if sharpe is not None:
                    matrix[i, j] = sharpe
    pbo = compute_pbo(train, test, ids)
    sharpes = [annualized_sharpe(paths[id_].returns[fee_i, first:], 1) for id_ in ids]
    sharpe_std = (
        float(np.std([s for s in sharpes if s is not None], ddof=1))
        if sum(s is not None for s in sharpes) >= 2
        else 0.0
    )

    trials = CRYPTO_TRIALS if crypto else EQUITY_TRIALS
    rows: list[dict[str, Any]] = []
    for j, (id_, path) in enumerate(paths.items()):
        net = path.returns[fee_i]
        returns, base = _paired_sample(inputs, net, dates[first], crypto=crypto)
        costs = _cost_metrics(path, np.arange(first, len(dates)), fees, annual)
        dsr, benchmark_sr = deflated_sharpe_ratio(net[first:], len(CRYPTO_TRIALS) + len(EQUITY_TRIALS), sharpe_std)
        b0, macro = pearson_corr(returns, base[:, 0]), pearson_corr(returns, base[:, 1])
        row = {
            "id": id_,
            "spec": asdict(trials[id_]),
            "dsr": dsr,
            "dsrBenchmarkDailySharpe": benchmark_sr,
            "corrB0": b0,
            "corrMacroV3": macro,
            "pairedSessions": len(base),
            "costs": costs,
            "cpcv": [
                {
                    "groups": list(fold.test_groups),
                    "trainSharpe": float(train[i, j]) if np.isfinite(train[i, j]) else None,
                    "testSharpe": float(test[i, j]) if np.isfinite(test[i, j]) else None,
                }
                for i, fold in enumerate(folds)
            ],
        }
        rows.append(row)
    ranks = sum(row["oosRelativeRank"] is not None for row in pbo.split_selections)
    complete = bool(np.isfinite(train).all() and np.isfinite(test).all())
    track = {
        "period": [str(dates[first]), str(dates[-1])],
        "selectionFeeBps": primary,
        "sessions": len(dates) - first,
        "cpcv": {
            "groups": 6,
            "testGroups": 2,
            "purge": PURGE,
            "embargo": EMBARGO,
            "pbo": pbo.pbo,
            "rankedSplits": ranks,
            "complete": complete,
            "folds": list(pbo.split_selections),
        },
        "trials": rows,
    }
    for row in rows:
        row["devGates"] = dev_gates(track, row, crypto=crypto)
    track["finalist"] = select_finalist(track, crypto=crypto)
    return track


def dev_gates(track: dict, trial: dict, *, crypto: bool) -> dict[str, bool]:
    cpcv, net = track["cpcv"], trial["costs"][str(CRYPTO_FLOOR if crypto else EQUITY_FLOOR)]
    return {
        "pbo": cpcv["complete"] and cpcv["pbo"] is not None and cpcv["pbo"] < 0.25,
        "dsr": trial["dsr"] is not None and trial["dsr"] > 0.50,
        "corrB0": trial["corrB0"] is not None and abs(trial["corrB0"]) < 0.20,
        "corrMacroV3": trial["corrMacroV3"] is not None and abs(trial["corrMacroV3"]) < 0.20,
        "netSharpe": net["sharpe"] is not None and net["sharpe"] > 0,
        "turnover": not crypto or net["annualTurnover"] <= TURNOVER_CAP + 1e-12,
    }


def select_finalist(track: dict, *, crypto: bool) -> str | None:
    fee = str(CRYPTO_FLOOR if crypto else EQUITY_FLOOR)
    qualified = [trial for trial in track["trials"] if all(dev_gates(track, trial, crypto=crypto).values())]
    if not qualified:
        return None
    return min(qualified, key=lambda row: (-row["costs"][fee]["sharpe"], row["id"]))["id"]


def _replay_crypto(replay: OpeningReplay, aims: np.ndarray, fees: tuple[int, ...]) -> PortfolioPath:
    return replay.run(aims, fees, annual_borrow=0, long_only=True, annual_turnover_limit=TURNOVER_CAP)


def _replay_equity(replay: OpeningReplay, aims: np.ndarray, fees: tuple[int, ...]) -> PortfolioPath:
    return replay.run(aims, fees, annual_borrow=SHORT_BORROW, long_only=False)


def develop(inputs: StudyInputs, device: torch.device) -> tuple[dict, dict]:
    """Single registered sweep; no data source here can read the holdout."""
    crypto = torch.as_tensor(inputs.crypto_bars[..., 3], device=device)
    replay_crypto = OpeningReplay(inputs.crypto_dates, inputs.crypto_bars)
    crypto_paths = {
        id_: _replay_crypto(replay_crypto, crypto_aims(crypto, spec), CRYPTO_FEES)
        for id_, spec in CRYPTO_TRIALS.items()
    }
    fixed_paths = {id_: path.returns[CRYPTO_FEES.index(CRYPTO_FLOOR)] for id_, path in crypto_paths.items()}
    track_a = _diagnostics(inputs, crypto_paths, [fixed_paths] * len(_folds(len(crypto), CRYPTO_BURN_IN)), crypto=True)

    n = len(inputs.equity_dates)
    folds = _folds(n, EQUITY_SEED)
    masks = [_fit_mask(n, EQUITY_SEED, f.train_indices, f.test_indices) for f in folds]
    fold_paths: list[dict[str, np.ndarray]] = [{} for _ in folds]
    equity_paths, models = {}, {}
    for universe, mask in (("stock", inputs.stock_mask), ("etf", ~inputs.stock_mask)):
        bars = inputs.equity_bars[:, mask, :]
        replay = OpeningReplay(inputs.equity_dates, bars)
        tensor = torch.as_tensor(bars, device=device)
        features = build_features(tensor)
        labels = risk_adjusted_labels(tensor, features.daily_vol)
        for id_, trial in EQUITY_TRIALS.items():
            if trial.universe != universe:
                continue
            model = walk_forward_predict(features.values, labels, trial.model)
            if model.fitted is None:
                raise ValueError(f"no fitted predictor for {id_}")
            models[id_] = {"refitDate": str(inputs.equity_dates[model.last_refit]), **model.fitted.as_json()}
            equity_paths[id_] = _replay_equity(
                replay, neutral_aims(model.scores, features.returns, impact=trial.impact), EQUITY_FEES
            )
            for i, train_mask in enumerate(masks):
                scores = walk_forward_predict(features.values, labels, trial.model, train_mask=train_mask).scores
                fold_paths[i][id_] = _replay_equity(
                    replay, neutral_aims(scores, features.returns, impact=trial.impact), (EQUITY_FLOOR,)
                ).returns[0]
    return {"14A": track_a, "14B": _diagnostics(inputs, equity_paths, fold_paths, crypto=False)}, models


def holdout_gates(series: dict, b0: float | None, macro: float | None, lift: float | None, dd: float, base_dd: float):
    sharpe = series["sharpe"]
    standalone = (
        sharpe is not None and sharpe >= 0.80 and all(rho is not None and abs(rho) < 0.20 for rho in (b0, macro))
    )
    paired = lift is not None and lift >= 0.15 and dd <= base_dd
    return {"standalone": standalone, "paired": paired}


def _crypto_paired_drawdown(daily: np.ndarray, equity_indices: np.ndarray, baseline: np.ndarray) -> float:
    """Mark crypto on every UTC day while resetting 90/10 weights only on equity dates."""
    marks = np.ones(len(daily) + 1)
    anchor = 0
    for idx, base in zip(equity_indices + 1, baseline, strict=True):
        relative = np.cumprod(1 + daily[anchor:idx])
        marks[anchor + 1 : idx + 1] = marks[anchor] * (0.90 + 0.10 * relative)
        marks[idx] += marks[anchor] * 0.90 * base
        anchor = idx
    if anchor != len(daily):
        raise ValueError("paired holdout must end on an equity session")
    return float(np.max(1 - marks / np.maximum.accumulate(marks)))


def score_frozen(
    inputs: StudyInputs, finalists: dict[str, str | None], models: dict, first: str, dev_last: str
) -> dict:
    """Replay only the preselected candidates. No model learns from a sealed label."""
    results = {}
    for track, id_ in finalists.items():
        if id_ is None:
            continue
        crypto = track == "14A"
        if crypto:
            dates = inputs.crypto_dates
            fees, primary, annual = CRYPTO_FEES, CRYPTO_FLOOR, 365
            bars = inputs.crypto_bars
            path = _replay_crypto(
                OpeningReplay(dates, bars), crypto_aims(torch.as_tensor(bars[..., 3]), CRYPTO_TRIALS[id_]), fees
            )
        else:
            dates = inputs.equity_dates
            fees, primary, annual = EQUITY_FEES, EQUITY_FLOOR, 252
            spec = EQUITY_TRIALS[id_]
            mask = inputs.stock_mask if spec.universe == "stock" else ~inputs.stock_mask
            bars = inputs.equity_bars[:, mask, :]
            tensor = torch.as_tensor(bars)
            features = build_features(tensor)
            cut = np.searchsorted(dates, dev_last, side="right")
            labels = risk_adjusted_labels(tensor[:cut], features.daily_vol[:cut], HORIZONS)
            dev = walk_forward_predict(features.values[:cut], labels, spec.model)
            fit = FittedPredictor.from_json(models[id_], dtype=tensor.dtype)
            held_scores = torch.stack([fit.predict(row) for row in features.values[cut:]])
            scores = torch.cat((dev.scores, held_scores))
            aims = neutral_aims(scores, features.returns, impact=spec.impact)
            path = _replay_equity(OpeningReplay(dates, bars), aims, fees)

        net = path.returns[fees.index(primary)]
        sessions = inputs.equity_dates >= first
        base = inputs.baseline[sessions]
        baseline_returns = base.mean(axis=1)
        if crypto:
            daily_dates = dates[dates >= first]
            daily = net[dates >= first]
            returns = compound_to_sessions(daily_dates, daily, inputs.equity_dates[sessions])
        else:
            returns = net[sessions]
        b0, macro = pearson_corr(returns, base[:, 0]), pearson_corr(returns, base[:, 1])
        baseline = performance(baseline_returns, 252)
        paired = performance(0.90 * baseline_returns + 0.10 * returns, 252)
        if crypto:
            paired["maxDrawdown"] = _crypto_paired_drawdown(
                daily, np.searchsorted(daily_dates, inputs.equity_dates[sessions]), baseline_returns
            )
            paired["calmar"] = paired["cagr"] / paired["maxDrawdown"] if paired["maxDrawdown"] else None
        lift = None if baseline["sharpe"] is None or paired["sharpe"] is None else paired["sharpe"] - baseline["sharpe"]
        costs = _cost_metrics(path, np.flatnonzero(dates >= first), fees, annual)
        gates = holdout_gates(costs[str(primary)], b0, macro, lift, paired["maxDrawdown"], baseline["maxDrawdown"])
        gates["turnover"] = not crypto or costs[str(primary)]["annualTurnover"] <= TURNOVER_CAP + 1e-12
        results[track] = {
            "id": id_,
            "costs": costs,
            "corrB0": b0,
            "corrMacroV3": macro,
            "pairedSessions": len(returns),
            "baseline": baseline,
            "paired": paired,
            "pairedSharpeLift": lift,
            "holdoutGates": gates,
            "passed": gates["turnover"] and (gates["standalone"] or gates["paired"]),
        }
    return results
