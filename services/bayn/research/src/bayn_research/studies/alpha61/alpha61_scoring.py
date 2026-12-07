"""Preregistered selection and independent phase-pooled CPCV scoring."""

import numpy as np

from bayn_research.playground.evaluate import FOLD_COSTS
from bayn_research.studies.alpha61.alpha61_protocol import COSTS, LABELS
from bayn_research.validation.cpcv import annualized_sharpe, compute_pbo, deflated_sharpe_ratio
from bayn_research.validation.portfolio import performance

FIVE = COSTS.index(5)


def selection(phase_paths, baseline, causality):
    metrics = []
    for i, paths in enumerate(phase_paths):
        net = paths[FIVE]
        summary = performance(net, 252)
        rho = float(np.corrcoef(net, baseline[:, 1])[0, 1]) if summary["sharpe"] is not None else None
        metrics.append(
            {
                "sharpe": summary["sharpe"],
                "log_growth": float(np.log1p(net).sum()),
                "rho_MacroV3": rho,
                "price_prefix": causality[i],
            }
        )
    eligible = [
        i
        for i, m in enumerate(metrics)
        if m["sharpe"] is not None
        and m["rho_MacroV3"] is not None
        and abs(m["rho_MacroV3"]) < 0.2
        and all(row["bitwise_equal_prefix"] for row in m["price_prefix"])
    ]
    selected = max(
        eligible or range(len(LABELS)),
        key=lambda i: (
            metrics[i]["sharpe"] if metrics[i]["sharpe"] is not None else -np.inf,
            metrics[i]["log_growth"],
            -i,
        ),
    )
    return selected, bool(eligible), dict(zip(LABELS, metrics, strict=True))


def phase_cpcv(train, test, pooled, selected):
    out = {}
    for cost, bp in enumerate(FOLD_COSTS):
        complete = np.isfinite(train[cost]).all() and np.isfinite(test[cost]).all()
        ranks = compute_pbo(train[cost], test[cost], LABELS)
        paths = pooled[:, COSTS.index(bp)]
        sharpe = [annualized_sharpe(path) for path in paths]
        spread = float(np.std(sharpe, ddof=1) / np.sqrt(252)) if all(x is not None for x in sharpe) else 0.0
        dsr, hurdle = deflated_sharpe_ratio(paths[selected], len(LABELS), spread)
        out[str(bp)] = {
            "pbo": ranks.pbo if complete else None,
            "dsr": dsr,
            "dsr_benchmark_daily_sharpe": hurdle,
            "positive_test_fraction": float(np.mean(test[cost, :, selected] > 0)),
            "complete_folds": bool(complete),
            "selected_test_sharpe": [float(x) if np.isfinite(x) else None for x in test[cost, :, selected]],
        }
    return out
