"""Replay the preregistered trial family on CPU or CUDA with the same execution tape."""

from __future__ import annotations

import hashlib
import json
import time
from pathlib import Path
from typing import NamedTuple

import numpy as np

from bayn_research.experiments.alpha33_supply_chain_leadlag_gpu import (
    EDGES,
    GRID,
    PRIMARY,
    SECTORS,
    SYMBOLS,
    VARIANCE_CAP,
    Graph,
    Panel,
    admit_dates,
    admit_panel,
    features,
    fit_graph,
    graph_scores,
    positions,
    sector_columns,
)
from bayn_research.validation.cpcv import annualized_sharpe, compute_pbo, generate_cpcv_splits
from bayn_research.validation.portfolio import OpeningReplay, performance

FEES = (5, 10)
BORROW = 0.005
PURGE, EMBARGO, TEST_GROUPS = 20, 5, 3
TRIAL_IDS = tuple(sorted(GRID))
PRIMARY_INDEX = TRIAL_IDS.index(PRIMARY)
BOOTSTRAP_SEEDS = (33, 3301, 3302)
BOOTSTRAP_REPLICATES, BOOTSTRAP_MEAN_BLOCK = 2_000, 20


class Replay(NamedTuple):
    returns: np.ndarray
    turnover: np.ndarray
    selected: tuple[np.ndarray, np.ndarray]
    target_audits: dict[str, dict]


class Sweep(NamedTuple):
    full: Replay
    train_sr: np.ndarray
    test_sr: np.ndarray
    omitted: dict[str, np.ndarray]


def read_equities(source) -> tuple[np.ndarray, tuple[str, ...], np.ndarray, np.ndarray]:
    with np.load(source, allow_pickle=False) as pack:
        if set(pack.files) != {"dates", "symbols", "bars", "baseline"}:
            raise ValueError("unexpected members in the equity-only payload")
        dates = pack["dates"]
        admit_dates(dates)  # Admit the calendar before decoding the price or return entries.
        symbols, bars, baseline = tuple(pack["symbols"].tolist()), pack["bars"], pack["baseline"]
    admit_panel(dates, symbols, bars)
    if baseline.shape != (len(dates), 2) or not np.isfinite(baseline).all() or (baseline <= -1).any():
        raise ValueError("expected aligned finite net B0 and Macro V3 development returns")
    return dates, symbols, bars, baseline


def family(
    tape: OpeningReplay,
    panel: Panel,
    groups: dict[str, np.ndarray],
    graphs: dict[int, Graph],
    fees: tuple[int, ...] = FEES,
    *,
    audit: bool = False,
) -> Replay:
    scorers = {cadence: graph_scores(panel.momentum, graph) for cadence, graph in graphs.items()}
    values, turnover = [], []
    selected = None
    audits = {}
    for label in TRIAL_IDS:
        signal, cadence, neutrality = GRID[label]
        aims, mask = positions(panel, scorers[cadence], groups, signal, cadence, neutrality)
        if audit:
            audits[label] = target_audit(aims, panel, groups, sector_neutral=neutrality == "sector_beta")
        path = tape.run(aims, fees, annual_borrow=BORROW, long_only=None, rebalance_mask=mask, defer_unquoted=True)
        values.append(path.returns)
        turnover.append(path.turnover)
        if label == PRIMARY:
            selected = (aims, mask)
    if selected is None:
        raise ValueError("selected trial missing from the preregistered family")
    return Replay(np.stack(values, axis=1), np.stack(turnover, axis=1), selected, audits)


def study(dates, symbols, bars, panel, groups, graphs, device: str) -> Sweep:
    tape = OpeningReplay(dates, bars[..., :4])
    full = family(tape, panel, groups, graphs, audit=True)
    folds = generate_cpcv_splits(len(dates), k_test_groups=TEST_GROUPS, purge_sessions=PURGE, embargo_sessions=EMBARGO)
    train_sr = np.empty((len(FEES), len(folds), len(TRIAL_IDS)))
    test_sr = np.empty_like(train_sr)
    for j, fold in enumerate(folds):
        train = np.zeros(len(dates), dtype=bool)
        train[fold.train_indices] = True
        path = family(tape, panel, groups, {cadence: fit_graph(panel, train, cadence, device) for cadence in graphs})
        for c in range(len(FEES)):
            for i in range(len(TRIAL_IDS)):
                train_sr[c, j, i] = annualized_sharpe(path.returns[c, i, fold.train_indices])
                test_sr[c, j, i] = annualized_sharpe(path.returns[c, i, fold.test_indices])

    train = np.ones(len(dates), dtype=bool)
    signal, cadence, neutrality = GRID[PRIMARY]
    omitted = {}
    for sector in SECTORS:
        keep = tuple(symbol for symbol in symbols if symbol not in SECTORS[sector].split())
        column = [symbols.index(symbol) for symbol in keep]
        reduced = np.ascontiguousarray(bars[:, column])
        reduced_groups = sector_columns(keep)
        reduced_panel = features(reduced, reduced_groups)
        score = graph_scores(reduced_panel.momentum, fit_graph(reduced_panel, train, cadence, device))
        aims, mask = positions(reduced_panel, score, reduced_groups, signal, cadence, neutrality)
        omitted[sector] = (
            OpeningReplay(dates, reduced[..., :4])
            .run(aims, FEES, annual_borrow=BORROW, long_only=None, rebalance_mask=mask, defer_unquoted=True)
            .returns
        )
    return Sweep(full, train_sr, test_sr, omitted)


def target_audit(weights: np.ndarray, panel: Panel, groups: dict[str, np.ndarray], *, sector_neutral: bool) -> dict:
    risk = (np.nan_to_num(panel.sigma) * weights) ** 2
    total = risk.sum(axis=1, keepdims=True)
    shares = np.divide(risk, total, out=np.zeros_like(risk), where=total > 0)
    result = {
        "max_dollar_residual": float(np.abs(weights.sum(axis=1)).max()),
        "max_beta_residual": float(np.abs((weights * np.nan_to_num(panel.beta)).sum(axis=1)).max()),
        "max_sector_residual": float(max(np.abs(weights[:, cols].sum(axis=1)).max() for cols in groups.values())),
        "max_diagonal_variance_share": float(shares.max()),
        "max_gross": float(np.abs(weights).sum(axis=1).max()),
        "names_with_nonzero_target": int(np.any(weights != 0, axis=0).sum()),
    }
    if (
        max(result["max_dollar_residual"], result["max_beta_residual"]) > 1e-10
        or (sector_neutral and result["max_sector_residual"] > 1e-10)
        or result["max_diagonal_variance_share"] > VARIANCE_CAP + 1e-12
        or result["max_gross"] > 1 + 1e-12
    ):
        raise ValueError("targets violate preregistered risk constraints")
    return result


def _sparse_checkpoint(graph: Graph, cadence: int) -> dict:
    keys = {
        "anchors": graph.anchors,
        "centers": graph.centers,
        "scales": graph.scales,
        "active_targets": graph.eligible,
        "train_pairs": graph.pairs,
    }
    order = np.argsort(-np.abs(graph.weights), axis=1, kind="stable")[:, :EDGES, :]
    keys["edge_values"] = np.take_along_axis(graph.weights, order, axis=1)
    keys["edge_sources"] = order.astype(np.uint8)
    return {f"r{cadence}_{key}": value for key, value in keys.items()}


def _difference(cpu: np.ndarray, gpu: np.ndarray) -> float:
    if cpu.shape != gpu.shape or np.isinf(cpu).any() or np.isinf(gpu).any():
        raise ValueError("CPU/CUDA shape, domain or finiteness mismatch")
    if not np.array_equal(np.isnan(cpu), np.isnan(gpu)):
        raise ValueError("CPU/CUDA unavailable samples differ")
    known = np.isfinite(cpu)
    return float(np.abs(cpu[known] - gpu[known]).max(initial=0))


def _cpcv_receipt(sweep: Sweep) -> dict:
    results = {}
    for c, fee in enumerate(FEES):
        before, after = sweep.train_sr[c], sweep.test_sr[c]
        complete = bool(np.isfinite(before).all() and np.isfinite(after).all())
        result = compute_pbo(before, after, TRIAL_IDS)
        results[str(fee)] = {
            "pbo": result.pbo if complete else None,
            "complete_folds": complete,
            "undefined_training_sharpes": int((~np.isfinite(before)).sum()),
            "undefined_test_sharpes": int((~np.isfinite(after)).sum()),
            "oos_sharpes_by_trial": {
                label: [float(x) if np.isfinite(x) else None for x in after[:, i]] for i, label in enumerate(TRIAL_IDS)
            },
        }
    return results


def summary(sweep: Sweep, baseline: np.ndarray) -> dict:
    selected_net = sweep.full.returns[0, PRIMARY_INDEX]
    incumbent = baseline.mean(axis=1)
    marginal = np.log1p(0.75 * incumbent + 0.25 * selected_net) - np.log1p(incumbent)
    return {
        "targets": sweep.full.target_audits,
        "cpcv": _cpcv_receipt(sweep),
        "full_trial_sharpes": {
            label: {str(fee): annualized_sharpe(sweep.full.returns[i, j]) for i, fee in enumerate(FEES)}
            for j, label in enumerate(TRIAL_IDS)
        },
        "leave_one_sector_out": {
            sector: {str(fee): performance(r[i], 252) for i, fee in enumerate(FEES)}
            for sector, r in sweep.omitted.items()
        },
        "fixed_25pct_marginal_log_growth_5bp": float(marginal.sum()),
    }


def cpu_reference(source) -> dict:
    dates, symbols, bars, baseline = read_equities(source)
    groups = sector_columns(symbols)
    panel = features(bars, groups)
    train = np.ones(len(dates), dtype=bool)
    graphs = {cadence: fit_graph(panel, train, cadence, "cpu") for cadence in (10, 21)}
    result = study(dates, symbols, bars, panel, groups, graphs, "cpu")
    return {"schema": "bayn.alpha33.cpu-reference.v1", **summary(result, baseline)}


def stationary_bootstrap(
    net: np.ndarray, baseline: np.ndarray, device: str, *, reps: int = BOOTSTRAP_REPLICATES
) -> dict:
    """Resample common sessions with circular stationary blocks; do not refit or pick trials."""
    import torch

    incumbent = baseline.mean(axis=1)
    paired_log = np.log1p(0.75 * incumbent + 0.25 * net[0]) - np.log1p(incumbent)
    sample = torch.as_tensor(np.column_stack((net.T, paired_log)), device=device)
    n = len(sample)
    positions = torch.arange(n, device=device)[None, :]
    quantiles = torch.tensor([0.025, 0.5, 0.975], dtype=sample.dtype, device=device)
    labels = ("sharpe_5bp", "sharpe_10bp", "paired_log_growth_lift_5bp")
    results = {}
    for seed in BOOTSTRAP_SEEDS:
        rng = torch.Generator(device=device).manual_seed(seed)
        metrics = []
        for start in range(0, reps, 128):
            shape = (min(128, reps - start), n)
            restart = torch.rand(shape, device=device, generator=rng) < (1 / BOOTSTRAP_MEAN_BLOCK)
            origin = torch.randint(n, shape, device=device, generator=rng)
            last_start = torch.where(restart, positions, 0).cummax(dim=1).values
            indices = (origin.gather(1, last_start) + positions - last_start) % n
            boot = sample[indices]
            returns = boot[..., :2]
            std = returns.std(dim=1, correction=1)
            sharpes = torch.where(std > 0, 252**0.5 * returns.mean(dim=1) / std, float("nan"))
            metrics.append(torch.column_stack((sharpes, boot[..., 2].sum(dim=1))))
        draws = torch.cat(metrics)
        if not torch.isfinite(draws).all():
            raise ValueError("stationary bootstrap produced undefined statistics")
        percentiles = torch.quantile(draws, quantiles, dim=0).T.cpu().tolist()
        positive = (draws > 0).to(sample.dtype).mean(dim=0).cpu().tolist()
        results[str(seed)] = {
            label: {"p025": p[0], "median": p[1], "p975": p[2], "fraction_positive": above}
            for label, p, above in zip(labels, percentiles, positive, strict=True)
        }
    return {
        "method": "stationary circular blocks",
        "replicates_per_seed": reps,
        "mean_block": BOOTSTRAP_MEAN_BLOCK,
        "seeds": results,
    }


def run_remote(source, checkpoint: Path, expected_accelerator: str, payload_sha256: str) -> dict:
    dates, symbols, bars, baseline = read_equities(source)
    # No dependency or accelerator loads before admission of the transferred calendar and exact roster.
    import torch
    from threadpoolctl import threadpool_limits

    if not torch.cuda.is_available() or expected_accelerator not in torch.cuda.get_device_name(0).split():
        raise ValueError(f"expected a live Colab {expected_accelerator} GPU")
    torch.use_deterministic_algorithms(True)
    cpu_threads = 2
    torch.set_num_threads(cpu_threads)
    with threadpool_limits(limits=cpu_threads, user_api="blas"):
        groups = sector_columns(symbols)
        panel = features(bars, groups)
        train = np.ones(len(dates), dtype=bool)

        def graphs(device):
            return {cadence: fit_graph(panel, train, cadence, device) for cadence in (10, 21)}

        # Warm both solvers. Measure the same full R10 + R21 FP64 operation and materialize results on host.
        cuda_graphs, cpu_graphs = graphs("cuda"), graphs("cpu")

        def timed_graph(device):
            elapsed = []
            for _ in range(3):
                start = time.perf_counter()
                graphs(device)
                if device == "cuda":
                    torch.cuda.synchronize()
                elapsed.append(time.perf_counter() - start)
            return elapsed

        cpu_times, gpu_times = timed_graph("cpu"), timed_graph("cuda")
        start = time.perf_counter()
        gpu = study(dates, symbols, bars, panel, groups, cuda_graphs, "cuda")
        cuda_seconds = time.perf_counter() - start
        start = time.perf_counter()
        cpu = study(dates, symbols, bars, panel, groups, cpu_graphs, "cpu")
        cpu_seconds = time.perf_counter() - start

        parity = {
            "max_graph_coefficient_difference": max(
                _difference(cpu_graphs[c].weights, cuda_graphs[c].weights) for c in cuda_graphs
            ),
            "max_weight_difference": _difference(cpu.full.selected[0], gpu.full.selected[0]),
            "max_daily_return_difference": _difference(cpu.full.returns, gpu.full.returns),
            "max_fold_sharpe_difference": max(
                _difference(cpu.train_sr, gpu.train_sr), _difference(cpu.test_sr, gpu.test_sr)
            ),
            "max_omitted_sector_daily_return_difference": max(
                _difference(cpu.omitted[s], gpu.omitted[s]) for s in SECTORS
            ),
        }
        if max(parity.values()) > 1e-8 or not np.array_equal(cpu.full.selected[1], gpu.full.selected[1]):
            raise ValueError(f"CPU/CUDA parity failure: {parity}")

        bootstrap = stationary_bootstrap(gpu.full.returns[:, PRIMARY_INDEX], baseline, "cuda")
        selected, mask = gpu.full.selected
        pivot = len(dates) // 2
        shocked = bars.copy()
        rng = np.random.default_rng(1933)
        shocked[pivot:, :, :4] *= rng.uniform(0.6, 1.4, (len(dates) - pivot, len(symbols), 1))
        shocked_panel = features(shocked, groups)
        signal, cadence, neutrality = GRID[PRIMARY]
        shocked_graph = fit_graph(shocked_panel, train, cadence, "cuda")
        shocked_targets = positions(
            shocked_panel, graph_scores(shocked_panel.momentum, shocked_graph), groups, signal, cadence, neutrality
        )
        registered_graph = cuda_graphs[cadence]
        prefix = registered_graph.anchors <= pivot
        if (
            registered_graph.weights[prefix].tobytes() != shocked_graph.weights[prefix].tobytes()
            or selected[: pivot + 1].tobytes() != shocked_targets[0][: pivot + 1].tobytes()
            or mask[: pivot + 1].tobytes() != shocked_targets[1][: pivot + 1].tobytes()
            or selected[pivot + 1 :].tobytes() == shocked_targets[0][pivot + 1 :].tobytes()
        ):
            raise ValueError("fresh CUDA future-shock prefix check failed")

    arrays = {}
    for cadence, graph in cuda_graphs.items():
        if (
            np.any(graph.weights.diagonal(axis1=1, axis2=2) != 0)
            or np.count_nonzero(graph.weights, axis=1).max() > EDGES
        ):
            raise ValueError("CUDA checkpoint contains a self-edge or exceeds the incoming edge cap")
        arrays.update(_sparse_checkpoint(graph, cadence))
    np.savez_compressed(
        checkpoint,
        dates=dates,
        symbols=np.asarray(SYMBOLS),
        weights=selected,
        rebalance_mask=mask,
        train_sharpe=gpu.train_sr,
        test_sharpe=gpu.test_sr,
        **arrays,
    )
    return {
        "schema": "bayn.alpha33.cuda-receipt.v1",
        "payload_sha256": payload_sha256,
        "calendar": {"first": str(dates[0]), "last": str(dates[-1]), "sessions": len(dates)},
        "scope": {"names": len(symbols), "gics_sectors": len(groups), "crypto": 0, "sealed_looks": 0},
        "gpu": torch.cuda.get_device_name(0),
        "torch": torch.__version__,
        "cuda": torch.version.cuda,
        "cpu_threads": cpu_threads,
        "timing": {
            "graph_cpu_seconds": cpu_times,
            "graph_gpu_seconds": gpu_times,
            "graph_speedup": float(np.median(cpu_times) / np.median(gpu_times)),
            "sweep_cpu_seconds": cpu_seconds,
            "sweep_gpu_seconds": cuda_seconds,
            "sweep_speedup": cpu_seconds / cuda_seconds,
        },
        "parity": parity,
        "weights_sha256": hashlib.sha256(selected.tobytes() + mask.tobytes()).hexdigest(),
        "cuda_prefix_probe": {"first_shocked_bar": str(dates[pivot]), "bitwise_through_shocked_bar": True},
        "stationary_bootstrap": bootstrap,
        **summary(gpu, baseline),
        "checkpoint": {
            "bytes": checkpoint.stat().st_size,
            "sha256": hashlib.sha256(checkpoint.read_bytes()).hexdigest(),
        },
    }


def print_receipt(source, checkpoint: Path, accelerator: str, payload_sha256: str) -> None:
    print(json.dumps(run_remote(source, checkpoint, accelerator, payload_sha256), allow_nan=False))
