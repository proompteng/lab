"""ALPHA-24: registered ETF development trials. No sealed-input or trading path."""

import argparse
import gzip
import json
from functools import partial
from pathlib import Path
from typing import NamedTuple

import numpy as np

from bayn_research.data.dev_cube import CANONICAL_DEV_CUTOFF
from bayn_research.playground.dev_pack import check_dates, load_daily, open_pack, sha256_file
from bayn_research.validation.cpcv import (
    ANNUAL_SESSIONS,
    annualized_sharpe,
    compute_pbo,
    deflated_sharpe_ratio,
    generate_cpcv_splits,
    pearson_corr,
)
from bayn_research.validation.portfolio import performance

FLOORS = {5: 1.00, 10: 0.85}
COSTS = tuple(FLOORS)
TREND = (21, 63)
CARRY_WINDOW, VAR_WINDOW, REVIEW_SESSIONS = 126, 20, 5
VOL_TARGET, DEADBAND, CASH_RESERVE = 0.10, 0.15, 0.01
PARK = "SHY"
START_NAV = 60_000.0
ALLOCATION = 0.25
LIVE_REFERENCE = 1.924

DURATION, INFLATION, CREDIT = ("TLT", "IEF"), ("TIP", "IEF"), ("HYG", "LQD")
METALS, ENERGY, DOLLAR, INTL = ("SLV", "GLD"), ("USO", "DBC"), ("UUP", PARK), ("EEM", "EFA")


class Trial(NamedTuple):
    pairs: tuple[tuple[str, str], ...]
    defensive: bool = False


RULES = {
    "duration-credit-global": Trial((DURATION, CREDIT, INTL)),
    "metal-dollar-inflation": Trial((METALS, DOLLAR, INFLATION)),
    "energy-dollar-duration": Trial((ENERGY, DOLLAR, DURATION)),
    "inflation-credit-metals": Trial((INFLATION, CREDIT, METALS), defensive=True),
    "energy-credit-global": Trial((ENERGY, CREDIT, INTL), defensive=True),
    "metals-dollar-global": Trial((METALS, DOLLAR, INTL), defensive=True),
}
SYMBOLS = tuple(sorted({s for rule in RULES.values() for pair in rule.pairs for s in pair}))


def target_weights(bars: np.ndarray, symbols: tuple[str, ...], trial: Trial, excluded=()) -> np.ndarray:
    """Return target weights indexed by the completed signal close, not execution date."""
    if bars.ndim != 3 or bars.shape[1:] != (len(symbols), 6) or len(bars) <= CARRY_WINDOW:
        raise ValueError("ETF panel must have (sessions, symbols, 6) with a complete carry window")
    # The pack's column selection and the shock copy have different strides. Use one
    # reduction order so equal past bars produce bitwise equal targets.
    closes = np.ascontiguousarray(bars[..., 3])
    if len(set(symbols)) != len(symbols) or not np.isfinite(closes).all() or np.any(closes <= 0):
        raise ValueError("ETF signals require distinct symbols and complete positive closes")
    column = {symbol: i for i, symbol in enumerate(symbols)}
    needed = {PARK, *(symbol for pair in trial.pairs for symbol in pair)}
    if not needed.issubset(column):
        raise ValueError(f"missing registered ETF: {sorted(needed.difference(column))}")
    park = column[PARK]
    log_close = np.log(closes)
    first, end = CARRY_WINDOW, len(bars)
    carry_per_day = np.maximum(0, (log_close[first:, park] - log_close[:-first, park]) / first)
    short, long = [log_close[first:] - log_close[first - horizon : end - horizon] for horizon in TREND]
    seed = np.zeros_like(closes[first:])
    for pair in trial.pairs:
        a, b = (column[symbol] for symbol in pair)
        buy_a = (short[:, a] > short[:, b]) & (long[:, a] > long[:, b])
        buy_b = (short[:, b] > short[:, a]) & (long[:, b] > long[:, a])
        buy_a &= (short[:, a] > TREND[0] * carry_per_day) & (long[:, a] > TREND[1] * carry_per_day)
        buy_b &= (short[:, b] > TREND[0] * carry_per_day) & (long[:, b] > TREND[1] * carry_per_day)
        if b == park:
            # SHY is the relative hurdle here, not a second risk leg in a cash-only trial.
            buy_b[:] = False
        seed[:, a] += buy_a
        seed[:, b] += buy_b
        if trial.defensive:
            seed[:, park] += ~(buy_a | buy_b)
    seed /= len(trial.pairs)

    daily = closes[1:] / closes[:-1] - 1
    history = np.lib.stride_tricks.sliding_window_view(daily, VAR_WINDOW, axis=0)[first - VAR_WINDOW :]
    projected = np.einsum("tas,ta->ts", history, seed)
    variance = ANNUAL_SESSIONS * np.mean(projected**2, axis=1)
    scale = VOL_TARGET**2 / np.maximum(VOL_TARGET**2, variance)
    weights = np.zeros_like(closes)
    weights[first:] = (1 - CASH_RESERVE) * scale[:, None] * seed
    for symbol in excluded:
        weights[:, column[symbol]] = 0.0  # Send excluded target budgets to cash without rescaling survivors.
    return weights


class Replay(NamedTuple):
    returns: np.ndarray
    one_way_turnover: np.ndarray
    submitted: np.ndarray  # Signed whole units, sized before the execution session opens.
    filled: np.ndarray
    cash: np.ndarray
    contribution: np.ndarray
    buy_cancels: int


def replay(bars: np.ndarray, aims: np.ndarray, bps: int) -> Replay:
    """Use the completed close and NAV to size shares. The open can only price or reject them."""
    opens, closes = (np.ascontiguousarray(bars[..., column]) for column in (0, 3))
    if (
        aims.shape != closes.shape
        or not np.isfinite(aims).all()
        or np.any(aims < 0)
        or np.any(aims.sum(axis=1) > 1 + 1e-12)
        or bps not in COSTS
    ):
        raise ValueError("invalid long-only ETF allocations or fees")
    if any(not np.isfinite(marks).all() or np.any(marks <= 0) for marks in (opens, closes)):
        raise ValueError("fixed-share replay requires complete positive open and close marks")

    fee = bps / 10_000
    shares = np.zeros(aims.shape[1], dtype=np.int64)
    submitted = np.zeros(aims.shape, dtype=np.int64)
    filled = np.zeros_like(submitted)
    contribution = np.zeros_like(closes)
    cash = np.full(len(aims), START_NAV)
    returns, turnover = np.zeros(len(aims)), np.zeros(len(aims))
    nav, buy_cancels = START_NAV, 0
    for t in range(1, len(aims)):
        prior, open_ = closes[t - 1], opens[t]
        cash[t] = cash[t - 1]
        previous = shares
        if (t - 1) % REVIEW_SESSIONS == 0:
            target = aims[t - 1]
            drift = target - shares * prior / nav
            if max(drift.clip(min=0).sum(), -drift.clip(max=0).sum()) >= DEADBAND:
                submitted[t] = np.floor(nav * target / prior).astype(np.int64) - shares
                sells = submitted[t].clip(max=0)
                buys = submitted[t].clip(min=0)
                proceeds = float((-sells) @ open_)
                buy_cost = float(buys @ open_) * (1 + fee)
                cash[t] += proceeds * (1 - fee)
                if buy_cost <= cash[t]:
                    cash[t] -= buy_cost
                    filled[t] = sells + buys
                else:
                    buy_cancels += 1
                    filled[t] = sells
                turnover[t] = float(np.abs(filled[t]) @ open_) / (2 * nav)
                shares = shares + filled[t]
        close = closes[t]
        contribution[t] = (previous * (open_ - prior) + shares * (close - open_)) / nav
        next_nav = cash[t] + float(shares @ close)
        if not np.isfinite(next_nav) or next_nav <= 0:
            raise ValueError(f"invalid ETF NAV at execution row {t}")
        returns[t] = next_nav / nav - 1
        nav = next_nav
    return Replay(returns, turnover, submitted, filled, cash, contribution, buy_cancels)


def _playground_builder(trial: Trial, dates, symbols, bars, _train_mask) -> tuple[np.ndarray, np.ndarray]:
    check_dates(dates)
    weights = target_weights(bars, symbols, trial)
    orders = replay(bars, weights, COSTS[0]).submitted
    # Canonical robustness pass uses the 5 bp review events and its own next-open sizing.
    return weights, np.r_[np.any(orders[1:] != 0, axis=1), False]


TRIALS = {name: partial(_playground_builder, rule) for name, rule in RULES.items()}


def future_shock(bars: np.ndarray, t: int) -> np.ndarray:
    altered = bars.copy()
    tail = altered[t + 1 :]
    factors = np.random.default_rng(24).uniform(0.55, 1.65, tail.shape[:2])
    tail[..., 0] = bars[t + 1 :, :, 3] * factors
    tail[..., 3] = bars[t + 1 :, :, 0] * factors
    tail[..., 1] *= factors * 1.03
    tail[..., 2] *= factors * 0.97
    return altered


def same_close_shock(bars: np.ndarray, t: int) -> np.ndarray:
    altered = bars.copy()
    hi, lo, close = bars[t, :, 1], bars[t, :, 2], bars[t, :, 3]
    # Change the close alone, with the original OHLC range and opening mark intact.
    altered[t, :, 3] = np.where(close > (hi + lo) / 2, lo, hi)
    return altered


def _audit(dates, bars, trial, paths) -> dict:
    live = np.flatnonzero(np.any(paths[0].filled[:-1] != 0, axis=1))
    if not len(live):
        raise ValueError("quantity audit requires a review with nonzero orders and later bars")
    pivot = int(live[len(live) // 2])
    evidence = {"date": str(dates[pivot]), "nonzero_orders_5bp": int(np.count_nonzero(paths[0].submitted[pivot]))}
    for label, altered in (("future", future_shock(bars, pivot)), ("same_close", same_close_shock(bars, pivot))):
        aims = target_weights(altered, SYMBOLS, trial)
        shock_paths = [replay(altered, aims, bp) for bp in COSTS]
        evidence[label] = max(
            int(np.max(np.abs(delta[: pivot + 1])))
            for changed, path in zip(shock_paths, paths, strict=True)
            for delta in (changed.submitted - path.submitted, changed.filled - path.filled)
        )
    return evidence


def blend(returns: np.ndarray, weights: tuple[float, ...], bps: int) -> np.ndarray:
    """Constant-weight book, charged on full L1 sleeve transfers at each close except the final mark."""
    post = (1 + returns) * weights
    equity = post.sum(axis=1)
    drift = post / equity[:, None]
    fee = np.abs(drift - weights).sum(axis=1) * (bps / 10_000)
    fee[-1] = 0
    return equity * (1 - fee) - 1


def _stats(returns: np.ndarray) -> dict:
    return performance(returns, ANNUAL_SESSIONS)


def _risk_stats(returns, turnover) -> dict:
    return {**_stats(returns), "turnover": float(np.mean(turnover) * ANNUAL_SESSIONS)}


def _read_benchmarks(payload: dict, dates: np.ndarray, aligned_5bp: np.ndarray) -> dict:
    source_dates = np.asarray(payload.get("dates"))
    check_dates(source_dates)
    rows = payload.get("costs")
    if (
        payload.get("schemaVersion") != "bayn.alpha24.benchmarks.v1"
        or not np.array_equal(source_dates, dates)
        or not isinstance(rows, list)
        or any(not isinstance(row, dict) for row in rows)
        or tuple(row.get("bps") for row in rows) != COSTS
    ):
        raise ValueError("expected exact-date Macro V3 and B0 development replays at both fee tiers")
    by_cost = {}
    for row in rows:
        b0, macro, overlay = (np.asarray(row[key], dtype=np.float64) for key in ("b0", "macro", "overlay"))
        if b0.shape != dates.shape or macro.shape != (len(dates), 2) or overlay.shape != macro.shape:
            raise ValueError("benchmark replays must cover each development date")
        if (
            any(not np.isfinite(arr).all() for arr in (b0, macro, overlay))
            or np.any(np.c_[b0, macro[:, 0], overlay[:, 0]] <= -1)
            or np.any(np.c_[macro[:, 1], overlay[:, 1]] < 0)
        ):
            raise ValueError("invalid return or turnover in benchmark replays")
        by_cost[row["bps"]] = (b0, macro, overlay)
    b0, macro, _ = by_cost[5]
    if not np.array_equal(np.c_[b0, macro[:, 0]], aligned_5bp):
        raise ValueError("5 bp benchmarks did not reproduce the verified dev pack")
    return by_cost


def _metrics(path, b0, macro, bps) -> dict:
    stats = _risk_stats(path.returns, path.one_way_turnover)
    b0_sr, macro_sr = annualized_sharpe(b0), annualized_sharpe(macro)
    mixture = blend(np.c_[b0, macro, path.returns], ((1 - ALLOCATION) / 2, (1 - ALLOCATION) / 2, ALLOCATION), bps)
    mix_sr = annualized_sharpe(mixture)
    base_sr = annualized_sharpe(blend(np.c_[b0, macro], (0.5, 0.5), bps))
    return {
        **stats,
        "rho_b0": pearson_corr(path.returns, b0) if stats["sharpe"] is not None and b0_sr is not None else None,
        "rho_macro_v3": pearson_corr(path.returns, macro)
        if stats["sharpe"] is not None and macro_sr is not None
        else None,
        "mix_sharpe": mix_sr,
        "paired_lift": mix_sr - base_sr if mix_sr is not None and base_sr is not None else None,
        "buy_cancels": path.buy_cancels,
    }


def _economic_gates(metrics: dict) -> dict:
    def check(field, condition):
        return all(metrics[bp][field] is not None and condition(metrics[bp][field], bp) for bp in COSTS)

    return {
        "sharpe": check("sharpe", lambda value, bp: value >= FLOORS[bp]),
        "rho_b0": check("rho_b0", lambda value, _: abs(value) < 0.20),
        "rho_macro_v3": check("rho_macro_v3", lambda value, _: abs(value) < 0.20),
        "one_way_turnover": check("turnover", lambda value, _: value <= 8),
        "paired_lift": check("paired_lift", lambda value, _: value > 0),
        "above_published_reference_5bp": metrics[5]["mix_sharpe"] is not None
        and metrics[5]["mix_sharpe"] > LIVE_REFERENCE,
    }


def _cpcv(paths, bps_index):
    names = tuple(paths)
    series = [paths[name][bps_index].returns for name in names]
    splits = generate_cpcv_splits(len(series[0]), k_test_groups=3)
    train = np.array([[annualized_sharpe(r[split.train_indices]) for r in series] for split in splits], dtype=float)
    test = np.array([[annualized_sharpe(r[split.test_indices]) for r in series] for split in splits], dtype=float)
    complete = bool(np.isfinite(train).all() and np.isfinite(test).all())
    pbo = compute_pbo(train, test, names) if complete else None
    full_sharpes = np.array([annualized_sharpe(r) for r in series], dtype=float) / np.sqrt(ANNUAL_SESSIONS)
    dispersion = float(np.std(full_sharpes, ddof=1))
    rows = {}
    for i, (name, returns) in enumerate(zip(names, series, strict=True)):
        dsr, hurdle = (None, None)
        if np.isfinite(dispersion):
            dsr, hurdle = deflated_sharpe_ratio(returns, len(names), dispersion)
        rows[name] = {
            "test_sharpe": [float(sr) if np.isfinite(sr) else None for sr in test[:, i]],
            "dsr": dsr,
            "dsr_daily_hurdle": hurdle,
        }
    return {
        "pbo": pbo.pbo if pbo else None,
        "complete": complete,
        "pbo_ranks": pbo.split_selections if pbo else [],
        "test_groups": [split.test_groups for split in splits],
        "trials": rows,
    }


def _macro_diagnostic(benchmarks: dict) -> dict:
    results = {}
    for bps, (b0, macro, overlay) in benchmarks.items():
        base_stats, overlay_stats = (_risk_stats(path[:, 0], path[:, 1]) for path in (macro, overlay))
        base_book, overlay_book = (_stats(blend(np.c_[b0, path[:, 0]], (0.5, 0.5), bps)) for path in (macro, overlay))
        results[bps] = {
            "baseline": base_stats,
            "overlay": overlay_stats,
            "combined_baseline": base_book,
            "combined_overlay": overlay_book,
            "b0": _stats(b0),
            "improved": base_stats["sharpe"] is not None
            and overlay_stats["sharpe"] is not None
            and overlay_stats["sharpe"] > base_stats["sharpe"]
            and overlay_stats["maxDrawdown"] < base_stats["maxDrawdown"]
            and overlay_stats["turnover"] < base_stats["turnover"]
            and base_book["sharpe"] is not None
            and overlay_book["sharpe"] is not None
            and overlay_book["sharpe"] >= base_book["sharpe"]
            and overlay_book["maxDrawdown"] <= base_book["maxDrawdown"]
            and overlay_book["cagr"] >= base_book["cagr"],
        }
    return results


def develop(dates, bars, benchmarks) -> dict:
    if check_dates(dates) != CANONICAL_DEV_CUTOFF or dates[0] != "2016-01-04" or len(dates) != 2012:
        raise ValueError("ALPHA-24 requires the full registered 2016-2023 equity development calendar")
    paths = {}
    for name, rule in RULES.items():
        aims = target_weights(bars, SYMBOLS, rule)
        paths[name] = [replay(bars, aims, bp) for bp in COSTS]
    cpcv = {bp: _cpcv(paths, i) for i, bp in enumerate(COSTS)}
    distinct = len({trial[0].filled.tobytes() for trial in paths.values()}) == len(RULES)

    def evaluate(paths):
        return {
            bp: _metrics(path, benchmarks[bp][0], benchmarks[bp][1][:, 0], bp)
            for bp, path in zip(COSTS, paths, strict=True)
        }

    trials = {}
    for name, rule in RULES.items():
        metrics = evaluate(paths[name])
        vol = paths[name][0].contribution.std(axis=0)
        ranking = sorted(SYMBOLS, key=lambda symbol: (-vol[SYMBOLS.index(symbol)], symbol))
        stress = {}
        for n in (1, 3):
            removed = ranking[:n]
            aims = target_weights(bars, SYMBOLS, rule, excluded=removed)
            stressed = evaluate([replay(bars, aims, bp) for bp in COSTS])
            stress[f"ex_top_{n}"] = {"excluded": removed, "metrics": stressed, "gates": _economic_gates(stressed)}
        causality = _audit(dates, bars, rule, paths[name])
        paired_tests = zip(*(cpcv[bp]["trials"][name]["test_sharpe"] for bp in COSTS), strict=True)
        positive_splits = sum(all(sr is not None and sr > 0 for sr in scores) for scores in paired_tests)
        gates = {
            **_economic_gates(metrics),
            "distinct_trials": distinct,
            "pbo": all(fold["pbo"] is not None and fold["pbo"] < 0.25 for fold in cpcv.values()),
            "dsr": all(
                row["trials"][name]["dsr"] is not None and row["trials"][name]["dsr"] > 0 for row in cpcv.values()
            ),
            "positive_splits": positive_splits >= 16,
            **{label: all(result["gates"].values()) for label, result in stress.items()},
            "causality": causality["future"] < 1e-12 and causality["same_close"] < 1e-12,
        }
        trials[name] = {
            "metrics": metrics,
            "positive_splits": positive_splits,
            "stress": stress,
            "causality": causality,
            "gates": gates,
        }
    return {
        "schema": "bayn.alpha24.development.v1",
        "dates": [str(dates[0]), str(dates[-1])],
        "sessions": len(dates),
        "symbols": SYMBOLS,
        "cpcv": cpcv,
        "trials": trials,
        "sleeve3_dev_passes": [name for name, trial in trials.items() if all(trial["gates"].values())],
        "macro_v3_diagnostic": _macro_diagnostic(benchmarks),
        "sealed_holdout_looks": 0,
    }


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("pack", type=Path, help="hash-named registered archive dev pack")
    parser.add_argument(
        "benchmarks",
        type=Path,
        help="precomputed bayn.alpha24.benchmarks.v1 JSON from the archived ALPHA-24 revision",
    )
    parser.add_argument("output", type=Path, help="new aggregate dev-only JSON receipt")
    args = parser.parse_args()
    pack = open_pack(args.pack.resolve(), args.pack.resolve().name)
    if pack.manifest["kind"] != "archive":
        raise ValueError("ALPHA-24 requires the registered SIP archive, not the synthetic smoke pack")
    data = load_daily(pack)
    dates = data["equity_dates"]
    with gzip.open(args.benchmarks, "rt", encoding="utf-8") as handle:
        benchmarks = _read_benchmarks(json.load(handle), dates, data["baseline"])
    roster = data["equity_symbols"].tolist()
    etf_columns = [roster.index(symbol) for symbol in SYMBOLS]
    if data["stock_mask"][etf_columns].any():
        raise ValueError("ALPHA-24 may trade only registered ETFs")
    result = develop(dates, data["equity_bars"][:, etf_columns], benchmarks)
    result["pack_sha256"] = pack.sha256
    result["benchmarks_sha256"] = sha256_file(args.benchmarks)
    result["strategy_sha256"] = sha256_file(Path(__file__))
    with args.output.open("x", encoding="utf-8") as handle:
        json.dump(result, handle, indent=2, allow_nan=False)
        handle.write("\n")


if __name__ == "__main__":
    main()
