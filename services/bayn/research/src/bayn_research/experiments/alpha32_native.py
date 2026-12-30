"""Run and audit the registered native five-minute grid on an isolated Colab GPU."""

from __future__ import annotations

import json
import os
import platform
from dataclasses import replace
from pathlib import Path
from time import perf_counter

import numpy as np

from bayn_research.data.alpha32_sip import FINAL, LAST_PRINT, OPEN, Tape, load_tape
from bayn_research.experiments import alpha32_protocol as protocol
from bayn_research.experiments.alpha32_replay import Replay, replay
from bayn_research.experiments.alpha32_robustness import SEEDS, stationary_bootstrap
from bayn_research.experiments.alpha32_strategy import build_plan, listing_mask, native_signals, variance_share
from bayn_research.kernels.alpha32_liquidity import features, tensor_inputs
from bayn_research.validation.cpcv import (
    annualized_sharpe,
    compute_pbo,
    deflated_sharpe_ratio,
    generate_cpcv_splits,
)
from bayn_research.validation.portfolio import performance

FIVE = protocol.FEES.index(5)
FOLD_COSTS = (5, 10)


def feature_parity(tape: Tape, *, device: str, repetitions: int = 5) -> tuple[np.ndarray, dict]:
    import torch

    torch.set_num_threads(min(4, len(os.sched_getaffinity(0))))
    inputs = {target: tensor_inputs(tape, target) for target in dict.fromkeys(("cpu", device))}

    def measure(target: str) -> tuple[np.ndarray, float]:
        gpu = target == "cuda"
        values = features(*inputs[target], fused=gpu)
        samples = []
        for _ in range(repetitions):
            if gpu:
                torch.cuda.synchronize()
            start = perf_counter()
            values = features(*inputs[target], fused=gpu)
            if gpu:
                torch.cuda.synchronize()
            samples.append(perf_counter() - start)
        return values.cpu().numpy(), float(np.median(samples) * 1000)

    cpu, cpu_ms = measure("cpu")
    if device == "cpu":
        return cpu, {"cpu_ms": cpu_ms, "cpu_threads": torch.get_num_threads(), "torch": torch.__version__}
    gpu, gpu_ms = measure(device)
    np.testing.assert_allclose(gpu, cpu, atol=protocol.ATOL, rtol=protocol.RTOL, equal_nan=True)
    import triton

    return gpu, {
        "device": torch.cuda.get_device_name(),
        "torch": torch.__version__,
        "triton": triton.__version__,
        "cuda": torch.version.cuda,
        "cpu_threads": torch.get_num_threads(),
        "cpu_arch": platform.machine(),
        "cpu_ms": cpu_ms,
        "gpu_ms": gpu_ms,
        "speedup": cpu_ms / gpu_ms,
        "repetitions": repetitions,
        "shape": list(tape.moves.shape),
        "atol": protocol.ATOL,
        "rtol": protocol.RTOL,
        "max_absolute_error_by_clock_feature": np.nanmax(np.abs(gpu - cpu), axis=(0, 1)).tolist(),
    }


def _surface(path: Replay) -> dict:
    return {
        str(bp): {
            **performance(path.returns[i], 252),
            "log_growth": float(np.log1p(path.returns[i]).sum()),
            "annual_traded_notional_turnover": float(path.turnover[i].mean() * 252),
            "annual_short_borrow": float(path.borrow[i].mean() * 252),
        }
        for i, bp in enumerate(protocol.FEES)
    }


def _summary(path: Replay, weights: np.ndarray, sigma: np.ndarray, mask: np.ndarray) -> dict:
    return {
        "cost_surface": _surface(path),
        "nonzero_decisions": int(np.count_nonzero(mask & np.any(weights != 0, axis=1))),
        "max_target_diagonal_share": float(variance_share(weights, sigma).max()),
        "max_filled_diagonal_share_5bp": path.max_filled_diagonal_share,
        "unfilled_5bp": path.unfilled,
        "nonfinal_close_fills_5bp": path.nonfinal_close_fills,
        "unexpected_overnight_name_sessions_5bp": path.unintended_overnight_name_sessions,
        "terminal_open_names_5bp": path.terminal_open_names,
    }


def _bits(a: np.ndarray, b: np.ndarray) -> bool:
    return a.shape == b.shape and a.dtype == b.dtype and a.tobytes() == b.tobytes()


def causal_probe(tape: Tape, observed: np.ndarray, device: str, *, day: int) -> list[dict]:
    """Rebuild on late same-day prints and future sessions, then compare real nonzero order bytes."""
    train = np.ones(len(tape.dates), dtype=bool)
    original = native_signals(tape, observed)
    out = []
    for name, trial in protocol.TRIALS.items():
        plan = build_plan(trial, original, train, device)
        alternatives = np.flatnonzero(
            plan.rebalance & np.any(plan.weights != 0, axis=1) & (np.arange(len(train)) >= day)
        )
        if not len(alternatives):
            raise ValueError(f"no active causality probe for {name}")
        cut_day = int(alternatives[0])
        cut_slot = (
            0 if trial.clock == "next-open" else int(tape.slots[cut_day] - 1) if trial.clock == "overnight" else 6
        )
        raw_moves, dv, tail = tape.moves.copy(), tape.dollars.copy(), tape.vwap_delta.copy()
        marks, gk, daily_dv, opening = tape.marks.copy(), tape.gk.copy(), tape.dv.copy(), tape.opening.copy()
        original_order = replay(tape, trial, plan, original.sigma, costs=(5,), probe=cut_day).orders_at_probe
        for future_only in (False, True):
            beginning = cut_day + int(future_only)
            move_selection = np.arange(raw_moves.shape[-1])[None, None, :] >= cut_slot
            day_moves = np.where(move_selection, -raw_moves[cut_day], raw_moves[cut_day])
            if not future_only:
                raw_moves[cut_day] = day_moves
                tail[cut_day, :, -1:] *= -1
                if trial.clock == "next-open":
                    tail[cut_day] *= -1
                    opening[cut_day] *= -1
                    marks[cut_day] *= 1.09
                elif trial.clock == "overnight":
                    marks[cut_day, :, 4:] *= 1.09
                else:
                    marks[cut_day, :, [1, FINAL, LAST_PRINT]] *= 1.09
            raw_moves[cut_day + 1 :] *= -1
            tail[cut_day + 1 :] *= -1
            marks[cut_day + 1 :] *= 1.09
            opening[cut_day + 1 :] *= -1
            gk[beginning:] *= 1.35
            daily_dv[beginning:] *= 1.30
            if future_only:
                # Restore the probe session, changing only what follows it.
                for source, altered in (
                    (tape.moves, raw_moves),
                    (tape.vwap_delta, tail),
                    (tape.marks, marks),
                    (tape.opening, opening),
                    (tape.gk, gk),
                    (tape.dv, daily_dv),
                ):
                    altered[cut_day] = source[cut_day]
            modified = replace(
                tape, moves=raw_moves, dollars=dv, vwap_delta=tail, marks=marks, gk=gk, dv=daily_dv, opening=opening
            )
            changed = features(*tensor_inputs(modified, device), fused=device == "cuda").cpu().numpy()
            rebuild = native_signals(modified, changed)
            test = build_plan(trial, rebuild, train, device)
            order = replay(modified, trial, test, rebuild.sigma, costs=(5,), probe=cut_day).orders_at_probe
            equal = (
                original_order is not None
                and order is not None
                and bool(np.any(original_order))
                and _bits(original_order, order)
                and _bits(plan.weights[: cut_day + 1], test.weights[: cut_day + 1])
                and _bits(plan.rebalance[: cut_day + 1], test.rebalance[: cut_day + 1])
            )
            if not equal:
                raise ValueError(
                    f"nonzero pre-entry order or target changed under shock: {name}, {tape.dates[cut_day]}"
                )
            out.append(
                {
                    "trial": name,
                    "date": str(tape.dates[cut_day]),
                    "shock": "future" if future_only else "entry_and_later",
                    "nonzero_orders": int(np.count_nonzero(original_order)),
                    "bitwise_equal_orders_and_prefix": equal,
                }
            )
    return out


def study(tape: Tape, values: np.ndarray, device: str) -> tuple[dict, dict[str, np.ndarray]]:
    train = np.ones(len(tape.dates), dtype=bool)
    signals = native_signals(tape, values)
    paths = {}
    stats = {}
    gross, traded = [], []
    scores = np.full((2, len(protocol.TRIALS), len(tape.dates)), np.nan)
    windows = generate_cpcv_splits(
        len(train), k_test_groups=3, purge_sessions=protocol.PURGE, embargo_sessions=protocol.EMBARGO
    )
    fit_sr = np.full((2, len(windows), len(protocol.TRIALS)), np.nan)
    test_sr = np.full_like(fit_sr, np.nan)
    coefficients = None
    for i, (name, trial) in enumerate(protocol.TRIALS.items()):
        plan = build_plan(trial, signals, train, device)
        path = replay(tape, trial, plan, signals.sigma)
        paths[name] = path.returns[FIVE]
        gross.append(path.returns[protocol.FEES.index(0)])
        traded.append(path.turnover[protocol.FEES.index(0)])
        stats[name] = _summary(path, plan.weights, signals.sigma, plan.rebalance)
        top = int(np.argmax(np.abs(path.gross_contributions.sum(axis=0))))
        for tag, remove in (("ex_mstr", "MSTR"), ("ex_top1", protocol.STOCKS[top])):
            shrunk = native_signals(tape, values, np.asarray(protocol.STOCKS) == remove)
            stress = build_plan(trial, shrunk, train, device)
            sample = replay(tape, trial, stress, shrunk.sigma)
            stats[name][tag] = {
                "excluded": remove,
                **_summary(sample, stress.weights, shrunk.sigma, stress.rebalance),
            }
        strict = replay(tape, trial, plan, signals.sigma, exact_close=True)
        stats[name]["strict_final_slot"] = _summary(strict, plan.weights, signals.sigma, plan.rebalance)
        if trial.clock == "next-open":
            gap = tape.marks[1:, :, OPEN] / tape.marks[:-1, :, FINAL] - 1
            available = np.isfinite(gap)
            live_weights = plan.weights[1:]
            relevant = np.any(live_weights != 0, axis=1) & np.all(available | (live_weights == 0), axis=1)
            response = (live_weights * np.where(available, gap, 0)).sum(axis=1)
            stats[name]["nontradable_gap_diagnostic"] = {
                "sessions": int(relevant.sum()),
                "average_bps": float(response[relevant].mean() * 10000),
            }
        if trial.signal == "shrink":
            coefficients = plan.coefficients
        full = path.returns[[protocol.FEES.index(bp) for bp in FOLD_COSTS]]
        scores[:, i] = full
        for j, fold in enumerate(windows):
            if trial.signal == "shrink":
                fit = np.zeros_like(train)
                fit[fold.train_indices] = True
                fit_plan = build_plan(trial, signals, fit, device)
                sample = replay(tape, trial, fit_plan, signals.sigma, costs=FOLD_COSTS).returns
            else:
                sample = full
            for c, row in enumerate(sample):
                fit_sr[c, j, i] = annualized_sharpe(row[fold.train_indices])
                test_sr[c, j, i] = annualized_sharpe(row[fold.test_indices])
    selected = max(paths, key=lambda name: stats[name]["cost_surface"]["5"]["log_growth"])
    cpcv = {}
    chosen = list(paths).index(selected)
    for c, bp in enumerate(FOLD_COSTS):
        pbo = compute_pbo(fit_sr[c], test_sr[c], tuple(paths))
        full_sr = [annualized_sharpe(x) for x in scores[c]]
        variance = float(np.std(full_sr, ddof=1) / np.sqrt(252)) if None not in full_sr else 0.0
        dsr, _ = deflated_sharpe_ratio(scores[c, chosen], len(paths), variance)
        cpcv[str(bp)] = {
            "pbo": pbo.pbo,
            "dsr": dsr,
            "folds": len(windows),
            "positive_selected_fraction": float(np.mean(test_sr[c, :, chosen] > 0)),
        }
    seeded_fits = []
    shrink = next(trial for trial in protocol.TRIALS.values() if trial.signal == "shrink")
    for seed in SEEDS:
        plan = build_plan(shrink, signals, train, device, seed=seed)
        sample = replay(tape, shrink, plan, signals.sigma, costs=FOLD_COSTS).returns
        seeded_fits.append(
            {
                "seed": seed,
                "max_coefficient_delta": float(np.max(np.abs(plan.coefficients - coefficients))),
                "sharpe": {str(bp): annualized_sharpe(r) for bp, r in zip(FOLD_COSTS, sample, strict=True)},
            }
        )
    history = listing_mask(tape.last_slot >= 0)
    pair = signals.pillars.reshape(-1, 3)
    pair = pair[np.isfinite(pair).all(axis=1)]
    output = {
        "selected": selected,
        "stationary_bootstrap": stationary_bootstrap(scores, tuple(paths), FOLD_COSTS, device),
        "seeded_shrinkage_fits": seeded_fits,
        "trials": stats,
        "native_cpcv": cpcv,
        "sealed_looks": 0,
        "first_eligible_by_stock": {
            name: str(tape.dates[days[0]]) if len(days := np.flatnonzero(history[:, i])) else None
            for i, name in enumerate(protocol.STOCKS)
        },
        "standalone_rank_correlations": np.corrcoef(pair.T).tolist(),
    }
    checkpoint = {
        "dates": tape.dates,
        "names": np.asarray(tuple(paths)),
        "net5": np.stack(list(paths.values())),
        "gross": np.stack(gross),
        "daily_turnover": np.stack(traded),
        "shrink_coefficients": coefficients,
        "fit_sharpe": fit_sr,
        "test_sharpe": test_sr,
    }
    return output, checkpoint


def run(payload: Path, output: Path, *, device: str = "cuda") -> None:
    import torch

    tape = load_tape(payload)
    if device == "cuda" and not torch.cuda.is_available():
        raise RuntimeError("ALPHA-32 requires live CUDA")
    values, compute = feature_parity(tape, device=device)
    print(f"ALPHA-32 {device} feature batch completed", flush=True)
    probes = causal_probe(tape, values, device, day=len(tape.dates) // 2)
    result, checkpoint = study(tape, values, device)
    (output / "native.json").write_text(
        json.dumps({**result, "compute": compute, "backend": device, "causality": probes}, allow_nan=False) + "\n"
    )
    np.savez_compressed(output / "checkpoint.npz", **checkpoint)
