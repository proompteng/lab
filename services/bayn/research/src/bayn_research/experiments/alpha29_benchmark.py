"""Shared live Colab timing, device parity and fitted checkpoint procedure for ALPHA-29."""

from __future__ import annotations

import hashlib
import time
from pathlib import Path
from statistics import median

import numpy as np
import torch

from bayn_research.experiments.alpha29_statarb import ATOL, CPU_THREADS, GRID, PRIMARY, RTOL, SYMBOLS, Study, read_panel

REPETITIONS = 3
CHECKPOINT_DATES = ("2017-12-29", "2020-03-30", "2020-03-31", "2021-12-31", "2023-12-29")


def path_sha256(path: tuple[np.ndarray, np.ndarray]) -> str:
    weights, events = path
    h = hashlib.sha256(np.asarray(weights, dtype="<f8").tobytes())
    h.update(events.tobytes())
    return h.hexdigest()


def measure(bars: np.ndarray, device: str):
    def synchronize():
        if device == "cuda":
            torch.cuda.synchronize()

    def fit(panel):
        study = Study(panel, device=device)
        return study, {trial.label: study.fit(trial) for trial in GRID}

    fit(bars[:192])
    times = []
    for _ in range(REPETITIONS):
        synchronize()
        start = time.perf_counter()
        study, fits = fit(bars)
        synchronize()
        kernel = time.perf_counter() - start
        paths = {trial.label: study.build(trial) for trial in GRID}
        times.append({"fit_wall_seconds": kernel, "full_wall_seconds": time.perf_counter() - start})
    return fits, paths, times


def benchmark(panel: Path, checkpoint: Path) -> dict:
    dates, bars = read_panel(panel)
    if not torch.cuda.is_available():
        raise RuntimeError("ALPHA-29 requires a real CUDA device")
    torch.set_num_threads(CPU_THREADS)
    gpu_fit, gpu_paths, gpu_times = measure(bars, "cuda")
    cpu_fit, cpu_paths, cpu_times = measure(bars, "cpu")
    max_error = {}
    for trial in GRID:
        key = trial.label
        for metric, gpu, cpu in zip(gpu_fit[key]._fields, gpu_fit[key], cpu_fit[key], strict=True):
            if metric == "eligible":
                np.testing.assert_array_equal(gpu, cpu, err_msg=f"{key} eligible mask")
            else:
                np.testing.assert_allclose(gpu, cpu, rtol=RTOL, atol=ATOL, err_msg=f"{key} {metric}")
                max_error[metric] = max(max_error.get(metric, 0), float(np.max(np.abs(gpu - cpu))))
        gpu_w, gpu_m = gpu_paths[key]
        cpu_w, cpu_m = cpu_paths[key]
        np.testing.assert_allclose(gpu_w, cpu_w, rtol=RTOL, atol=ATOL, err_msg=f"{key} weights")
        np.testing.assert_array_equal(gpu_m, cpu_m, err_msg=f"{key} rebalance mask")
        max_error["weights"] = max(max_error.get("weights", 0), float(np.max(np.abs(gpu_w - cpu_w))))

    key = PRIMARY.label
    primary_w, primary_m = gpu_paths[key]
    pivot = len(dates) // 2
    altered = bars.copy()
    shock = np.random.default_rng(29).uniform(0.8, 1.2, altered[pivot:].shape[:2])
    altered[pivot:] *= shock[..., None]
    shocked_w, shocked_m = Study(altered, device="cuda").build(PRIMARY)
    end = pivot + 1  # A decision row uses strictly past bars; even the shocked row is unchanged.
    if (
        not np.any(primary_w[:end])
        or primary_w[:end].tobytes() != shocked_w[:end].tobytes()
        or primary_m[:end].tobytes() != shocked_m[:end].tobytes()
        or np.array_equal(primary_w[end:], shocked_w[end:])
    ):
        raise ValueError("ALPHA-29 CUDA future-shock prefix probe failed")

    rows = np.searchsorted(dates, CHECKPOINT_DATES)
    if (rows >= len(dates)).any() or tuple(dates[rows]) != CHECKPOINT_DATES:
        raise ValueError("checkpoint sessions are absent from the development calendar")
    selected_fits = {metric: val[rows] for metric, val in gpu_fit[key]._asdict().items()}
    np.savez_compressed(
        checkpoint,
        dates=dates[rows],
        symbols=np.asarray(SYMBOLS),
        weights=primary_w[rows],
        rebalance_mask=primary_m[rows],
        **selected_fits,
    )
    timing = {
        label: median(row[label] for row in cpu_times) / median(row[label] for row in gpu_times)
        for label in cpu_times[0]
    }
    return {
        "schema": "bayn.alpha29.cuda-receipt.v1",
        "device": torch.cuda.get_device_name(),
        "torch": str(torch.__version__),
        "cuda": torch.version.cuda,
        "sessions": len(dates),
        "stock_count": len(SYMBOLS),
        "min_date": str(dates[0]),
        "max_date": str(dates[-1]),
        "sealed_looks": 0,
        "parity": {"atol": ATOL, "rtol": RTOL, "max_absolute_error": max_error, "pass": True},
        "gpu_causality": {"first_shocked_date": str(dates[pivot]), "bitwise_through_shocked_row": True},
        "timing": {"cpu_threads": CPU_THREADS, "cpu": cpu_times, "cuda": gpu_times, "cpu_over_cuda": timing},
        "trial_gpu_paths_sha256": {trial.label: path_sha256(gpu_paths[trial.label]) for trial in GRID},
        "trial_cpu_paths_sha256": {trial.label: path_sha256(cpu_paths[trial.label]) for trial in GRID},
    }
