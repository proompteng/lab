"""Run the registered dev-only Sleeve #3 evaluation; never open a sealed tape."""

from __future__ import annotations

import hashlib
from collections.abc import Callable, Mapping
from dataclasses import asdict
from datetime import date
from functools import partial

import numpy as np

from bayn_research.data.dev_cube import CANONICAL_HOLDOUT_START
from bayn_research.experiments.ledger import canonical_json_dumps
from bayn_research.playground.context import PROMOTION_GATES
from bayn_research.playground.dev_pack import DevPack, load_daily
from bayn_research.playground.store import EVALUATION_SCHEMA, EXPERIMENT_ID
from bayn_research.validation.cpcv import (
    ANNUAL_SESSIONS,
    annualized_sharpe,
    compute_pbo,
    deflated_sharpe_ratio,
    generate_cpcv_splits,
    pearson_corr,
)
from bayn_research.validation.portfolio import OpeningReplay, PortfolioPath, performance

COSTS = (0, 2, 5, 10, 15)
FOLD_COSTS = (5, 10)
BORROW = 0.005
PURGE, EMBARGO = 20, 5
VOL_WINDOW = 20
STRATEGY_SHARE = 0.25
ANTI_OVERFIT = {"pbo_lt": 0.25, "dsr_min": 0.95, "positive_test_fraction_min": 0.80}
HOLDOUT_END = "2026-11-25"
Builder = Callable[[np.ndarray, tuple[str, ...], np.ndarray, np.ndarray], tuple[np.ndarray, np.ndarray]]


def _weights(build: Builder, dates, symbols, bars, train) -> tuple[np.ndarray, np.ndarray]:
    weights, mask = build(dates, symbols, bars, train)
    weights, mask = np.asarray(weights, dtype="<f8"), np.asarray(mask)
    if (
        weights.shape != bars.shape[:2]
        or not np.isfinite(weights).all()
        or mask.shape != dates.shape
        or mask.dtype != np.bool_
        or not mask[:-1].any()
    ):
        raise ValueError("builder must return finite (T,A) daily targets and a boolean (T,) rebalance_mask")
    return np.ascontiguousarray(weights), np.ascontiguousarray(mask)


def _path_hash(weights: np.ndarray, mask: np.ndarray) -> str:
    digest = hashlib.sha256()
    digest.update(weights.tobytes())
    digest.update(mask.tobytes())
    return digest.hexdigest()


def _returns(bars: np.ndarray) -> np.ndarray:
    close = bars[..., 3]
    out = np.full_like(close, np.nan)
    out[0] = np.where(np.isfinite(close[0]), 0.0, np.nan)
    np.divide(close[1:], close[:-1], out=out[1:], where=np.isfinite(close[1:]) & np.isfinite(close[:-1]))
    out[1:] -= 1
    return out


def _simulate(
    replay: OpeningReplay, weights, mask, costs=COSTS, *, realized=False, defer_unquoted=False
) -> PortfolioPath:
    return replay.run(
        weights,
        costs,
        annual_borrow=BORROW,
        long_only=None,
        rebalance_mask=mask,
        contribution_fee=5 if realized else None,
        defer_unquoted=defer_unquoted,
    )


def _rho(returns, baseline) -> float | None:
    if annualized_sharpe(returns) is None or annualized_sharpe(baseline) is None:
        return None
    return pearson_corr(returns, baseline)


def _summary(path: PortfolioPath, base: np.ndarray, costs: tuple[int, ...]) -> dict:
    index = costs.index(5)
    selection = path.returns[index]
    return {
        "cost_surface": {
            str(bp): {
                **performance(path.returns[i], ANNUAL_SESSIONS),
                "annual_short_borrow_drag": float(path.borrow[i].mean() * ANNUAL_SESSIONS),
                "annual_turnover_traded_notional": float(path.turnover[i].mean() * ANNUAL_SESSIONS),
            }
            for i, bp in enumerate(costs)
        },
        "annual_turnover_one_way": float(path.turnover[index].mean() * ANNUAL_SESSIONS / 2),
        "annual_turnover_traded_notional": float(path.turnover[index].mean() * ANNUAL_SESSIONS),
        "rho_B0": _rho(selection, base[:, 0]),
        "rho_MacroV3": _rho(selection, base[:, 1]),
    }


def _economic_gates(summary: dict) -> dict[str, bool]:
    def passes(value: float | None, threshold: float, *, correlation=False) -> bool:
        return value is not None and (abs(value) < threshold if correlation else value >= threshold)

    return {
        "sharpe_5bp": passes(summary["cost_surface"]["5"]["sharpe"], PROMOTION_GATES["sharpe_5bp_min"]),
        "sharpe_10bp": passes(summary["cost_surface"]["10"]["sharpe"], PROMOTION_GATES["sharpe_10bp_min"]),
        "rho_B0": passes(summary["rho_B0"], PROMOTION_GATES["abs_rho_b0_lt"], correlation=True),
        "rho_MacroV3": passes(summary["rho_MacroV3"], PROMOTION_GATES["abs_rho_macro_v3_lt"], correlation=True),
    }


def _same_bits(first: tuple[np.ndarray, ...], second: tuple[np.ndarray, ...], end: int | None = None) -> bool:
    return all(a[:end].tobytes() == b[:end].tobytes() for a, b in zip(first, second, strict=True))


def _causality(build: Builder, dates, symbols, bars, fits, reference, pivots: tuple[int, ...]) -> list[dict]:
    out = []
    rng = np.random.default_rng(713)
    for pivot in pivots:
        altered = bars.copy()
        tail = altered[pivot:]
        shape = tail.shape[:2]
        level = rng.uniform(0.55, 1.65, (*shape, 1))
        tail *= level
        # Perturb within-bar candle direction and price/volume ratios, not just price levels.
        swapped_open = tail[..., 3] * rng.uniform(0.90, 0.98, shape)
        swapped_close = tail[..., 0] * rng.uniform(1.02, 1.12, shape)
        flip = rng.choice(np.array([False, True]), size=shape)
        new_open = np.where(flip, swapped_close, swapped_open)
        new_close = np.where(flip, swapped_open, swapped_close)
        # Guarantee candle direction reverses when original open != close.
        was_up = tail[..., 3] > tail[..., 0]
        was_down = tail[..., 3] < tail[..., 0]
        hi_oc = np.maximum(new_open, new_close)
        lo_oc = np.minimum(new_open, new_close)
        tail[..., 0] = np.where(was_up, hi_oc, np.where(was_down, lo_oc, new_open))
        tail[..., 3] = np.where(was_up, lo_oc, np.where(was_down, hi_oc, new_close))
        tail[..., 1] = np.maximum(tail[..., 1], hi_oc) * rng.uniform(1.01, 1.07, shape)
        tail[..., 2] = np.minimum(tail[..., 2], lo_oc) * rng.uniform(0.93, 0.99, shape)
        if tail.shape[-1] > 4:
            tail[..., 4:] *= rng.uniform(0.50, 1.80, (*shape, tail.shape[-1] - 4))
        altered.flags.writeable = False
        result = _weights(build, dates, symbols, altered, fits)
        out.append(
            {"first_perturbed_date": str(dates[pivot]), "bitwise_equal_prefix": _same_bits(reference, result, pivot)}
        )
    return out


def _normalize_sides(weights: np.ndarray, scaled: np.ndarray) -> np.ndarray:
    adjusted = np.zeros_like(weights)
    for sign in (1, -1):
        side = (sign * scaled).clip(min=0)
        target = (sign * weights).clip(min=0).sum(axis=1, keepdims=True)
        total = side.sum(axis=1, keepdims=True)
        adjusted += sign * np.divide(side * target, total, out=np.zeros_like(side), where=total != 0)
    # If a reweighting drops a whole side of a long/short book, sit out instead of taking a directional bet.
    two_sided = (weights > 0).any(axis=1) & (weights < 0).any(axis=1)
    one_side_missing = ~(adjusted > 0).any(axis=1) | ~(adjusted < 0).any(axis=1)
    adjusted[two_sided & one_side_missing] = 0
    return adjusted


def _stress(simulate, weights, mask, returns, symbols, base, path, phase_period):
    def simulate_stress(w, m) -> PortfolioPath | dict:
        try:
            return simulate(w, m, FOLD_COSTS)
        except ValueError as exc:
            # Stress can make an otherwise valid path unexecutable. Retain the replay error.
            return {"status": "unexecutable", "error": str(exc)}

    top = int(np.argmax(np.std(path.gross_contributions, axis=0)))
    without_top = weights.copy()
    without_top[:, top] = 0
    inverse_vol = np.zeros_like(weights)
    windows = np.lib.stride_tricks.sliding_window_view(returns, VOL_WINDOW, axis=0)
    vol = windows.std(axis=-1, ddof=1)
    np.divide(weights[VOL_WINDOW - 1 :], vol, out=inverse_vol[VOL_WINDOW - 1 :], where=(vol > 0))
    stresses = {
        "ex_top_1": (_normalize_sides(weights, without_top), mask),
        "inverse_vol_20": (_normalize_sides(weights, inverse_vol), mask),
        "one_day_execution_lag": (np.vstack((np.zeros_like(weights[:1]), weights[:-1])), np.r_[False, mask[:-1]]),
    }
    results = {}
    for label, (w, m) in stresses.items():
        outcome = simulate_stress(w, m)
        results[label] = outcome if isinstance(outcome, dict) else _summary(outcome, base, FOLD_COSTS)
    phases = []
    failed = []
    for offset in range(phase_period):
        phase_mask = mask if offset == 0 else np.r_[np.zeros(offset, dtype=bool), mask[:-offset]]
        outcome = simulate_stress(weights, phase_mask)
        if isinstance(outcome, dict):
            failed.append({"offset_sessions": offset, "error": outcome["error"]})
        else:
            phases.append(outcome.returns)
    if failed:
        # Averaging just the surviving offsets would hide failed execution.
        results["phase_average"] = {"status": "unexecutable", "phases": phase_period, "failed_offsets": failed}
    else:
        # Average phase portfolios, not Sharpe statistics. Every constituent uses its own fills and fees.
        ensemble = np.mean(phases, axis=0)
        results["phase_average"] = {
            "cost_surface": {
                str(bp): performance(r, ANNUAL_SESSIONS) for bp, r in zip(FOLD_COSTS, ensemble, strict=True)
            },
            "rho_B0": _rho(ensemble[0], base[:, 0]),
            "rho_MacroV3": _rho(ensemble[0], base[:, 1]),
            "phases": phase_period,
            "phase_sharpes_5bp": [annualized_sharpe(r[0]) for r in phases],
        }
    results["ex_top_1"]["excluded_symbol"] = symbols[top]
    return results


def evaluate(
    pack: DevPack,
    trials: Mapping[str, Builder],
    *,
    selected: str,
    experiment_id: str,
    hypothesis: str,
    git_commit: str,
    strategy_sha256: str,
    expected: tuple[np.ndarray, np.ndarray] | None = None,
    symbols: tuple[str, ...] | None = None,
    phase_period: int | None = None,
    cpcv_test_groups: int = 2,
    defer_unquoted: bool = False,
    formal: dict | None = None,
) -> dict:
    if selected not in trials or not EXPERIMENT_ID.fullmatch(experiment_id) or not hypothesis.strip():
        raise ValueError("select a registered trial and provide an experiment ID and hypothesis")
    data = load_daily(pack)
    dates, all_symbols, all_bars, base = (
        data["equity_dates"],
        tuple(data["equity_symbols"].tolist()),
        data["equity_bars"],
        data["baseline"],
    )
    symbols = all_symbols if symbols is None else symbols
    if len(symbols) < 2 or len(set(symbols)) != len(symbols) or not set(symbols).issubset(all_symbols):
        raise ValueError("evaluate needs at least two distinct pack equity or ETF symbols")
    if formal is not None:
        if not isinstance(formal, dict) or formal.keys() != {"manifest", "totalTrialsEvaluated"}:
            raise ValueError("formal input requires only manifest and totalTrialsEvaluated")
        manifest = formal["manifest"]
        if (
            not isinstance(manifest, dict)
            or manifest.get("candidateId") != experiment_id
            or manifest.get("universe") != list(symbols)
        ):
            raise ValueError("formal manifest must match the experiment ID and ordered symbols")
        params = manifest.get("parameters")
        if (
            not isinstance(params, dict)
            or params.get("packSha256", pack.sha256) != pack.sha256
            or params.get("strategySourceSha256", strategy_sha256) != strategy_sha256
        ):
            raise ValueError("formal manifest parameters must match the supplied pack and strategy")
        if type(formal["totalTrialsEvaluated"]) is not int or formal["totalTrialsEvaluated"] < len(trials):
            raise ValueError("totalTrialsEvaluated cannot be smaller than the family")
    bars = all_bars[:, [all_symbols.index(symbol) for symbol in symbols]]
    dates.flags.writeable = bars.flags.writeable = False
    simulate = partial(_simulate, OpeningReplay(dates, bars), defer_unquoted=defer_unquoted)
    returns = _returns(bars)
    fits = np.ones(len(dates), dtype=bool)
    fits.flags.writeable = False
    trial_ids = sorted(trials)
    if cpcv_test_groups not in (2, 3):
        raise ValueError("playground supports two or three test groups out of six")
    windows = generate_cpcv_splits(
        len(dates), k_test_groups=cpcv_test_groups, purge_sessions=PURGE, embargo_sessions=EMBARGO
    )
    if min(min(len(fold.train_indices), len(fold.test_indices)) for fold in windows) < 2:
        raise ValueError("insufficient history for every purged and embargoed CPCV fold")
    reference = _weights(trials[selected], dates, symbols, bars, fits)
    if expected is not None:
        weights, mask = expected
        if (
            weights.shape != reference[0].shape
            or mask.dtype != np.bool_
            or mask.shape != dates.shape
            or not _same_bits((np.ascontiguousarray(weights, dtype="<f8"), mask), reference)
        ):
            raise ValueError("submitted weights and rebalance_mask do not reproduce the selected strategy")
    weights, mask = reference
    steps = np.diff(np.flatnonzero(mask))
    natural_period = int(np.median(steps)) if len(steps) else 1
    phases = natural_period if phase_period is None else phase_period
    if not natural_period <= phases <= min(63, len(dates) - 1):
        raise ValueError("phase period must cover the median rebalance gap and be at most 63 sessions")

    path = simulate(weights, mask, realized=True)
    primary = _summary(path, base, COSTS)
    train_sr = np.full((2, len(windows), len(trials)), np.nan)
    test_sr = np.full_like(train_sr, np.nan)
    full_sr = np.full((2, len(trials)), np.nan)
    trial_hashes = {}
    trade_hashes = set()
    family_returns, family_turnover = [], []
    peer_costs = (0, *FOLD_COSTS) if formal is not None else FOLD_COSTS
    causality = _causality(
        trials[selected],
        dates,
        symbols,
        bars,
        fits,
        reference,
        tuple(len(dates) * i // 4 for i in (1, 2, 3)),
    )
    for i, label in enumerate(trial_ids):
        trial = reference if label == selected else _weights(trials[label], dates, symbols, bars, fits)
        trial_hashes[label] = _path_hash(*trial)
        exec_mask = trial[1][:-1]
        trade_hashes.add(_path_hash(trial[0][:-1][exec_mask], exec_mask))
        costs = COSTS if label == selected else peer_costs
        full = path if label == selected else simulate(*trial, costs)
        if formal is not None:
            # Borrow remains in the zero-fee path. Discovery applies execution costs once.
            family_returns.append(full.returns[costs.index(0)].tolist())
            family_turnover.append(full.turnover[costs.index(0)].tolist())
        for c, fee in enumerate(FOLD_COSTS):
            series = full.returns[costs.index(fee)]
            sr = annualized_sharpe(series)
            if sr is not None:
                full_sr[c, i] = sr / np.sqrt(ANNUAL_SESSIONS)
        for j, fold in enumerate(windows):
            train = np.zeros_like(fits)
            train[fold.train_indices] = True
            train.flags.writeable = False
            fold_trial = _weights(trials[label], dates, symbols, bars, train)
            if label == selected:
                pivot = int(fold.test_indices[len(fold.test_indices) // 2])
                probes = _causality(trials[label], dates, symbols, bars, train, fold_trial, (pivot,))
                causality.extend({**probe, "fold": fold.split_id} for probe in probes)
            fold_returns = simulate(*fold_trial, FOLD_COSTS).returns
            for c, series in enumerate(fold_returns):
                train_sr[c, j, i] = annualized_sharpe(series[fold.train_indices])
                test_sr[c, j, i] = annualized_sharpe(series[fold.test_indices])

    sel = trial_ids.index(selected)
    cpcv = {}
    for c, bp in enumerate(FOLD_COSTS):
        complete = bool(np.isfinite(train_sr[c]).all() and np.isfinite(test_sr[c]).all())
        pbo = compute_pbo(train_sr[c], test_sr[c], trial_ids)
        dsr, hurdle = deflated_sharpe_ratio(
            path.returns[COSTS.index(bp)],
            len(trials),
            float(np.std(full_sr[c], ddof=1)) if len(trials) > 1 and np.isfinite(full_sr[c]).all() else 0.0,
        )
        cpcv[str(bp)] = {
            "pbo": pbo.pbo if complete else None,
            "dsr": dsr,
            "dsr_benchmark_daily_sharpe": hurdle,
            "complete_folds": complete,
            "positive_test_fraction": float(np.mean(test_sr[c, :, sel] > 0)),
            "selected_test_sharpe": [float(sr) if np.isfinite(sr) else None for sr in test_sr[c, :, sel]],
            "pbo_ranks": asdict(pbo)["split_selections"] if complete else [],
        }

    baseline = base.mean(axis=1)
    combined = (1 - STRATEGY_SHARE) * baseline + STRATEGY_SHARE * path.returns[COSTS.index(5)]
    b, m = performance(baseline, ANNUAL_SESSIONS), performance(combined, ANNUAL_SESSIONS)
    marginal = {
        key: (
            None if m[key] is None or b[key] is None else (b[key] - m[key] if key == "maxDrawdown" else m[key] - b[key])
        )
        for key in ("sharpe", "cagr", "maxDrawdown")
    }
    stress = _stress(simulate, weights, mask, returns, symbols, base, path, phases)
    gates = {
        **_economic_gates(primary),
        "distinct_trials": len(trials) >= 2 and len(trade_hashes) == len(trials),
        "pbo": all(row["pbo"] is not None and row["pbo"] < ANTI_OVERFIT["pbo_lt"] for row in cpcv.values()),
        "dsr": all(row["dsr"] is not None and row["dsr"] >= ANTI_OVERFIT["dsr_min"] for row in cpcv.values()),
        "positive_folds": all(
            row["positive_test_fraction"] >= ANTI_OVERFIT["positive_test_fraction_min"] for row in cpcv.values()
        ),
        "marginal_sharpe_lift": marginal["sharpe"] is not None and marginal["sharpe"] > 0,
        "causality": all(row["bitwise_equal_prefix"] for row in causality),
        **{name: "cost_surface" in result and all(_economic_gates(result).values()) for name, result in stress.items()},
    }
    prereg = {
        "schema": "bayn.playground.preregistration.v1",
        "experiment_id": experiment_id,
        "hypothesis": hypothesis,
        "strategy_sha256": strategy_sha256,
        "commit": git_commit,
        "pack_sha256": pack.sha256,
        "symbols": list(symbols),
        "trial_path_sha256": trial_hashes,
        "selected": selected,
        "phase_period": phases,
        "cost_bps": list(COSTS),
        "borrow_rate": BORROW,
        "execution": "next-open, full traded notional fees, calendar-day borrow",
        "inverse_vol_window": VOL_WINDOW,
        "strategy_share": STRATEGY_SHARE,
        "purge_sessions": PURGE,
        "embargo_sessions": EMBARGO,
        "cpcv_groups": 6,
        "cpcv_test_groups": cpcv_test_groups,
        "gates": {**PROMOTION_GATES, **ANTI_OVERFIT},
        "holdout": [CANONICAL_HOLDOUT_START, HOLDOUT_END],
        "holdout_location": "Galactic only",
        "maximum_holdout_openings": 1,
    }
    if defer_unquoted:
        prereg["missing_quote_policy"] = "defer the whole rebalance to the next fully quoted open"
    prereg_sha = hashlib.sha256(canonical_json_dumps(prereg).encode()).hexdigest()
    allowed = all(gates.values()) and pack.manifest["kind"] == "archive"
    failed = ", ".join(key for key, passed in gates.items() if not passed) or "none"
    report = {
        "schema": EVALUATION_SCHEMA,
        "experiment_id": experiment_id,
        "hypothesis": hypothesis,
        "date": date.today().isoformat(),
        "git_commit": git_commit,
        "universe": list(symbols),
        "compute_target": "local-cpu",
        "pack_kind": pack.manifest["kind"],
        "max_date": pack.manifest["max_date"],
        "artifact_uri": None,
        "verdict": "NO_PROMOTION",
        "dev_gates": gates,
        "eligible_to_request_sealed": allowed,
        "dev_cpcv_pbo": cpcv["5"]["pbo"],
        "dev_dsr": cpcv["5"]["dsr"],
        "corr_vs_b0": primary["rho_B0"],
        "corr_vs_macro_v3": primary["rho_MacroV3"],
        **primary,
        "cpcv": cpcv,
        "stress": stress,
        "causality": causality,
        "marginal_5bp": {"candidate_weight": STRATEGY_SHARE, "baseline": b, "combined": m, "lift": marginal},
        "preregistration": prereg,
        "preregistration_sha256": prereg_sha,
        "memory_note": f"{experiment_id} dev only. {hypothesis} Failed gates: {failed}. Preregistration: {prereg_sha}.",
    }
    if formal is not None:
        report["formal_input"] = {
            **formal,
            "developmentDates": dates.tolist(),
            "candidateReturns": family_returns[sel],
            "candidateDailyTurnover": family_turnover[sel],
            "familyReturnMatrix": family_returns,
            "familyDailyTurnoverMatrix": family_turnover,
            "incumbentSleeveReturns": base.T.tolist(),
            "incumbentPortfolioReturns": base.mean(axis=1).tolist(),
        }
    return report
