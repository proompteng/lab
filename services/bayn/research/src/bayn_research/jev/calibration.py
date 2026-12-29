"""Compare scores on closed, non-overlapping Dev fills. No replacement fills or target-first labels."""

from __future__ import annotations

import math
from dataclasses import dataclass
from datetime import datetime, time, timedelta
from itertools import pairwise
from typing import Literal
from zoneinfo import ZoneInfo

import numpy as np
from sklearn.impute import SimpleImputer
from sklearn.linear_model import LogisticRegression, Ridge
from sklearn.metrics import brier_score_loss, log_loss, roc_auc_score
from sklearn.preprocessing import StandardScaler

from bayn_research.validation import compute_series_metrics

from .features import DEVELOPMENT_CUTOFF, Features, is_equity

NY = ZoneInfo("America/New_York")
Model = Literal["raw", "linear", "logistic", "catboost"]
MODELS: tuple[Model, ...] = ("raw", "linear", "logistic", "catboost")
CORE = {"setup.noul", "stop.noul", "target_obstructed.noul", "support_present", "resistance_present", "base_present"}


@dataclass(frozen=True)
class Episode:
    key: str
    symbol: str
    decision: datetime
    filled: datetime
    closed: datetime
    session_close: datetime
    gain: int
    loss: int
    jev: dict[str, float | None]
    quant: Features
    net_return: float

    def __post_init__(self):
        if not self.key or not is_equity(self.symbol):
            raise ValueError("Expected US equity evidence")
        times = self.decision, self.filled, self.closed, self.session_close
        if any(t.tzinfo is None for t in times) or not self.decision <= self.filled < self.closed <= self.session_close:
            raise ValueError("Invalid decision/fill/close ordering")
        opening, _, _, closing = (t.astimezone(NY) for t in times)
        if (
            opening.date() != closing.date()
            or opening.weekday() >= 5
            or opening.time() < time(9, 30)
            or closing.time() > time(16)
        ):
            raise ValueError("Require flat US regular session")
        if self.session >= DEVELOPMENT_CUTOFF:
            raise ValueError("Only pre-cutoff development sessions")
        if (
            not CORE.issubset(self.jev)
            or not all(
                (x is None and k not in CORE and k.endswith(".confidence"))
                or (not isinstance(x, bool) and x is not None and 0 <= x <= 1)
                for k, x in self.jev.items()
            )
            or not any(k.endswith(".confidence") for k in self.jev)
        ):
            raise ValueError("Missing or invalid Jev evidence")
        if min(self.gain, self.loss) <= 0 or not -1 < self.net_return < math.inf:
            raise ValueError("Invalid economics")
        if any(v is not None and not math.isfinite(v) for v in self.quant.values()):
            raise ValueError("Invalid code feature")

    @property
    def session(self) -> str:
        return self.decision.astimezone(NY).date().isoformat()

    @property
    def support(self) -> float:
        return min(self.jev["setup.noul"], self.jev["stop.noul"], 1 - self.jev["target_obstructed.noul"])

    def rank(self, p: float) -> float:
        # decision.ts uses signed integer micros, not the rounded ratio or s*G/L alone.
        k = math.floor(p * 10_000 + 0.5)
        return (k * self.gain - (10_000 - k) * self.loss) / (10_000 * self.loss)


@dataclass(frozen=True)
class Fold:
    train: list[Episode]
    check: list[Episode]


def split_sessions(
    rows: list[Episode],
    *,
    folds: int,
    loso: bool = False,
    embargo: timedelta = timedelta(minutes=45),
) -> list[Fold]:
    """Purge whole label intervals, not just decision timestamps. LOSO is retrospective only."""
    if not rows or len({row.key for row in rows}) != len(rows) or embargo < timedelta(0):
        raise ValueError("Require distinct episodes and nonnegative embargo")
    if any(a.closed > b.decision for a, b in pairwise(rows)):
        raise ValueError("Expected ordered, non-overlapping positions")
    sessions = sorted({row.session for row in rows})
    if not 1 <= folds < len(sessions):
        raise ValueError("Need warm-up and disjoint check sessions")
    groups = [[s] for s in sessions] if loso else np.array_split(sessions, folds + 1)[1:]
    result = []
    for group in groups:
        check = [r for r in rows if r.session in group]
        start, end = check[0].decision - embargo, check[-1].closed + embargo
        train = [r for r in rows if r.closed < start or (loso and r.decision > end)]
        if not train or len({r.net_return > 0 for r in train}) < 2:
            raise ValueError("Insufficient training classes after purge")
        result.append(Fold(train, check))
    return result


def predict(fold: Fold, model: Model) -> tuple[np.ndarray, dict]:
    if model == "raw":
        return np.array([r.support for r in fold.check]), {}
    if model not in MODELS:
        raise ValueError("Unknown combiner")
    train, check = fold.train, fold.check
    if any(r.jev.keys() != train[0].jev.keys() or r.quant.keys() != train[0].quant.keys() for r in train + check):
        raise ValueError("Inconsistent feature schema")
    names = sorted(k for k in train[0].jev if any(r.jev[k] is not None for r in train))
    quant = [] if model == "linear" else sorted(k for k in train[0].quant if any(r.quant[k] is not None for r in train))

    def matrix(rows: list[Episode]) -> np.ndarray:
        return np.array([[r.jev[k] for k in names] + [r.quant[k] for k in quant] for r in rows], dtype=float)

    x, test = matrix(train), matrix(check)
    y = np.array([r.net_return > 0 for r in train], dtype=int)
    if model == "catboost":
        from catboost import CatBoostClassifier

        tree = CatBoostClassifier(
            iterations=64,
            depth=3,
            learning_rate=0.05,
            random_seed=12,
            thread_count=1,
            allow_writing_files=False,
            verbose=False,
        )
        tree.fit(x, y)
        return tree.predict_proba(test)[:, 1], {
            "importance": dict(zip(names + quant, tree.feature_importances_, strict=True))
        }

    # The affine Brier fit uses Jev alone. No check-fold labels enter weights, scaling or missingness statistics.
    impute = SimpleImputer(strategy="median", add_indicator=True)
    x = impute.fit_transform(x)
    scale = StandardScaler().fit(x)
    estimator = Ridge(alpha=10) if model == "linear" else LogisticRegression(C=0.1, max_iter=1000)
    estimator.fit(scale.transform(x), y)
    transformed = scale.transform(impute.transform(test))
    p = estimator.predict(transformed).clip(0, 1) if model == "linear" else estimator.predict_proba(transformed)[:, 1]
    columns = impute.get_feature_names_out(names + quant)
    weights = estimator.coef_.reshape(-1) / scale.scale_
    return p, {
        "weights": dict(zip(columns, weights, strict=True)),
        "intercept": float(np.asarray(estimator.intercept_).item() - weights @ scale.mean_),
        "medians": dict(zip(names + quant, impute.statistics_, strict=True)),
    }


def metrics(rows: list[Episode], probabilities: np.ndarray) -> dict:
    y = np.array([r.net_return > 0 for r in rows], dtype=int)
    p = np.asarray(probabilities, dtype=float)
    if not len(rows) or p.shape != y.shape or not np.all((p >= 0) & (p <= 1)):
        raise ValueError("Missing or invalid OOF predictions")
    ranks = np.array([r.rank(prob) for r, prob in zip(rows, p, strict=True)])
    daily: dict[str, float] = {}
    for row, rank in zip(rows, ranks, strict=True):
        daily.setdefault(row.session, 0.0)
        if rank > 0:
            daily[row.session] += row.net_return
    returns = np.array(list(daily.values()))
    if np.any(returns <= -1):
        raise ValueError("Insolvent session")
    summary = compute_series_metrics(returns)
    dd, cagr = summary["maxDrawdown"], summary["cagr"]
    both = len(set(y)) == 2
    return {
        "n": len(rows),
        "positive": int(y.sum()),
        "kept": int(sum(ranks > 0)),
        "brier": float(brier_score_loss(y, p)),
        "logLoss": float(log_loss(y, p, labels=[0, 1])),
        "auc": float(roc_auc_score(y, p)) if both else None,
        "rankAuc": float(roc_auc_score(y, ranks)) if both else None,
        "gainOnlyAuc": float(roc_auc_score(y, p * [r.gain / r.loss for r in rows])) if both else None,
        "daily": daily,
        "sharpe": summary["sharpe"],
        "maxDrawdown": dd,
        "calmar": cagr / dd if dd and cagr is not None else None,
    }


def cscv(paths: dict[str, dict[str, float]], groups: int = 4) -> dict:
    """Symmetric selection diagnostic over complete OOF daily series; never a training split."""
    if groups < 4 or groups % 2 or groups > 12 or len(paths) < 2:
        raise ValueError("Need an even 4..12 blocks and multiple arms")
    dates = sorted(next(iter(paths.values())))
    if any(sorted(path) != dates for path in paths.values()):
        raise ValueError("CSCV arms must cover identical sessions")
    if len(dates) < groups:
        return {"pbo": None, "reason": "insufficient OOF sessions", "sessions": len(dates)}
    import torch

    from bayn_research.intraday.gates import cscv_pbo

    series = torch.tensor([[path[d] for d in dates] for path in paths.values()], dtype=torch.float64)
    # Fixed flat blocks, not a refit. Follow Bayn's Wave 7 convention for zero-variance halves and ties.
    pbo = cscv_pbo(series, groups=groups, purge=0, embargo=0)
    return {"pbo": pbo, "splits": math.comb(groups, groups // 2), "groups": groups, "arms": list(paths)}


def half_session_cscv(rows: list[Episode], predictions: dict[str, np.ndarray]) -> dict:
    """Secondary sensitivity only: halves of the same day are dependent, not additional sessions."""
    paths = {model: {} for model in predictions}
    purged = 0
    for i, row in enumerate(rows):
        start = row.decision.astimezone(NY).replace(hour=9, minute=30, second=0, microsecond=0)
        mid = start + (row.session_close - start) / 2
        for path in paths.values():
            path.setdefault(row.session + "-am", 0.0)
            path.setdefault(row.session + "-pm", 0.0)
        if row.decision < mid < row.closed:
            purged += 1
            continue
        key = row.session + ("-am" if row.decision < mid else "-pm")
        for name, probs in predictions.items():
            if row.rank(probs[i]) > 0:
                paths[name][key] += row.net_return
    return {**cscv(paths, groups=6), "purged": purged, "returns": paths}


def evaluate(rows: list[Episode], *, folds: int, loso: bool = False) -> dict:
    splits = split_sessions(rows, folds=folds, loso=loso)
    checked = [r for split in splits for r in split.check]
    scores, fits, predictions = {}, {}, {}
    for model in MODELS:
        outputs = [predict(split, model) for split in splits]
        predictions[model] = np.concatenate([p for p, _ in outputs])
        scores[model] = metrics(checked, predictions[model])
        fits[model] = [recipe for _, recipe in outputs]
    rates = [sum(r.net_return > 0 for r in fold.train) / len(fold.train) for fold in splits]
    frequency = np.repeat(rates, [len(fold.check) for fold in splits])
    labels = [row.net_return > 0 for row in checked]
    return {
        "method": "retrospective_loso" if loso else "purged_walk_forward",
        "folds": [
            {"train": sorted({r.session for r in s.train}), "check": sorted({r.session for r in s.check})}
            for s in splits
        ],
        "trainingPrevalenceReference": {
            "rates": rates,
            "brier": float(brier_score_loss(labels, frequency)),
            "logLoss": float(log_loss(labels, frequency, labels=[0, 1])),
        },
        "scores": scores,
        "fits": fits,
        "oof": [
            {
                "proposalId": row.key,
                "session": row.session,
                "netReturn": row.net_return,
                "gainMicros": row.gain,
                "lossMicros": row.loss,
                "p": {name: probs[i] for name, probs in predictions.items()},
            }
            for i, row in enumerate(checked)
        ],
        "halfSessionCscv": half_session_cscv(checked, predictions),
        "cscv": cscv({model: result["daily"] for model, result in scores.items()}),
    }
