"""Train and infer on CUDA; evaluate all preregistered arms with the canonical Bayn evaluator."""

from __future__ import annotations

import json
import subprocess
import threading
from dataclasses import replace
from functools import partial
from pathlib import Path
from time import monotonic

import numpy as np
import torch

from bayn_research.data.alpha34_equities import DEV_END, SECTOR_COLUMNS, STOCKS
from bayn_research.experiments.alpha42_eval import calendar_view, write_json
from bayn_research.experiments.alpha44_worker import bootstrap, opening_inputs, paired_growth
from bayn_research.playground.evaluate import (
    FOLD_COSTS,
    _causality,
    _economic_gates,
    _normalize_sides,
    _summary,
    evaluate,
)
from bayn_research.studies.alpha61.alpha61_fit import CUDAData, RefitEngine, digest
from bayn_research.studies.alpha61.alpha61_panel import features, load_panel, save_npz
from bayn_research.studies.alpha61.alpha61_protocol import (
    CADENCE,
    COSTS,
    EMBARGO,
    EXPERIMENT,
    HYPOTHESIS,
    LABELS,
    PURGE,
    SECTOR_CAP,
    SEEDS,
    UTIL_MEDIAN,
    UTIL_MIN_SAMPLES,
    UTIL_P10,
    WARMUP,
)
from bayn_research.studies.alpha61.alpha61_scoring import phase_cpcv, selection
from bayn_research.validation.cpcv import annualized_sharpe, generate_cpcv_splits
from bayn_research.validation.portfolio import OpeningReplay

FIVE = COSTS.index(5)
SCHEMA = "bayn.research.alpha61.cuda.v1"


def cuda_device():
    if not torch.cuda.is_available() or torch.version.cuda is None or torch.version.hip:
        raise RuntimeError("ALPHA-61 requires live NVIDIA CUDA for training and seeded inference")
    device = torch.cuda.get_device_name()
    arch = torch.cuda.get_device_capability()
    t4 = "T4" in device and arch == (7, 5)
    if not t4 and not torch.cuda.is_bf16_supported(including_emulation=False):
        raise RuntimeError(f"{device} does not support native bf16")
    return device, arch, torch.float16 if t4 else torch.bfloat16


class Telemetry:
    def __init__(self):
        self.done = threading.Event()
        self.samples = []
        self.thread = threading.Thread(target=self.collect, daemon=True)

    def collect(self):
        while not self.done.wait(10):
            result = subprocess.run(
                [
                    "nvidia-smi",
                    "--query-gpu=utilization.gpu,utilization.memory,power.draw",
                    "--format=csv,noheader,nounits",
                    "--id=0",
                ],
                text=True,
                capture_output=True,
                check=False,
                timeout=5,
            )
            if result.returncode == 0:
                fields = result.stdout.strip().split(",")
                if len(fields) == 3:
                    try:
                        self.samples.append((monotonic(), *map(float, fields)))
                    except ValueError:
                        continue

    def __enter__(self):
        self.thread.start()
        return self.samples

    def __exit__(self, *_):
        self.done.set()
        self.thread.join()


class Builders:
    def __init__(self, engine):
        self.engine = engine
        self.reference_bars = engine.inputs.stocks[WARMUP:]
        self.reference_dates = engine.inputs.dates[WARMUP:]
        self.native_masks = np.arange(len(self.reference_dates)) % CADENCE == np.arange(CADENCE)[:, None]
        self.cache = {}
        self.checkpoint_paths = {}
        self.changes = {}

    def build(self, arm, dates, symbols, bars, fit):
        if symbols != STOCKS or not np.array_equal(dates, self.reference_dates):
            raise ValueError("canonical ALPHA-61 builder received a different roster or calendar")
        cached = self.changes.get(id(bars))
        if cached is None or cached[0] is not bars:
            equal = (bars == self.reference_bars) | (np.isnan(bars) & np.isnan(self.reference_bars))
            pivot = np.flatnonzero(~equal.all(axis=(1, 2)))
            changed = (len(bars), "reference") if not len(pivot) else (int(pivot[0]), digest(bars.tobytes()))
            # Retain only the last input identity; the cache itself keys on bytes and fit mask.
            self.changes = {id(bars): (bars, changed)}
        else:
            changed = cached[1]
        pivot, revision = changed
        key = arm, fit.tobytes(), revision
        if key not in self.cache:
            book, trace = self.engine.path(
                arm, fit, alternate=bars if pivot < len(bars) else None, pivot=WARMUP + pivot
            )
            self.cache[key] = book
            if revision == "reference":
                self.checkpoint_paths[arm, fit.tobytes()] = trace
        return self.cache[key], self.native_masks[0]


def phase_replay(tape, weights, masks):
    from bayn_research.kernels.opening_batch import replay_cuda

    w = torch.as_tensor(weights, device="cuda")
    plans = w.expand(len(masks), -1, -1)
    reviews = torch.as_tensor(masks, device="cuda")
    paths, turnover, _, _ = replay_cuda(plans, reviews, *opening_inputs(tape, "cuda"), COSTS)
    return paths, turnover


def sector_stress(tape, weights, mask, baseline):
    result = {}
    for sector, columns in SECTOR_COLUMNS.items():
        reduced = weights.copy()
        reduced[:, columns] = 0
        # Match the canonical leave-one-out stress: restore long and short gross separately.
        reduced = _normalize_sides(weights, reduced)
        path = tape.run(
            reduced, FOLD_COSTS, annual_borrow=0.005, long_only=None, rebalance_mask=mask, defer_unquoted=True
        )
        stats = _summary(path, baseline, FOLD_COSTS)
        result[sector] = {"gates": _economic_gates(stats), **stats}
    return result


def target_audit(weights, gpu):
    stocks = gpu.features
    w = np.asarray(weights)
    sectors = gpu.sectors.cpu().numpy()
    checks = {
        "max_gross": np.abs(w).sum(axis=-1).max().item(),
        "max_dollar_error": np.abs(w.sum(axis=-1)).max().item(),
        "max_sector_net": np.abs(w @ sectors).max().item(),
        "max_spy_beta_error": np.abs((w * stocks.spy_beta[WARMUP:]).sum(axis=-1)).max().item(),
        "max_macro_beta_error": np.abs((w * stocks.macro_beta[WARMUP:]).sum(axis=-1)).max().item(),
        "max_unavailable_weight": np.abs(w * ~stocks.available[WARMUP:]).max().item(),
    }
    if (
        checks["max_gross"] > 1 + 1e-12
        or checks["max_sector_net"] > SECTOR_CAP + 1e-12
        or max(checks[k] for k in ("max_dollar_error", "max_spy_beta_error", "max_macro_beta_error")) > 1e-10
        or checks["max_unavailable_weight"] != 0
    ):
        raise ValueError(f"ALPHA-61 neutrality and limits failed: {checks}")
    return checks


def native_prefix(inputs, reference, root):
    reports = []
    with np.load(root / "signals.npz", allow_pickle=False) as extras:
        for i in (1, 2, 3):
            pivot = WARMUP + (len(inputs.dates) - WARMUP) * i // 4
            market = inputs.market
            etfs = market.etfs.copy()
            etfs[pivot:, :, :4] *= np.linspace(0.7, 1.2, len(etfs) - pivot)[:, None, None]
            baseline = market.baseline.copy()
            baseline[pivot:, 1] *= -1.7
            altered = features(
                replace(
                    inputs,
                    quality=extras[f"filing_pivot_{pivot}"],
                    market=replace(market, etfs=etfs, baseline=baseline),
                    alpha50=np.r_[inputs.alpha50[:pivot], inputs.alpha50[pivot:] * -2],
                )
            )
            fields = ("stocks", "macro", "basis", "alpha50_beta")
            rows = {}
            for field in fields:
                a, b = getattr(reference, field), getattr(altered, field)
                first, second = (digest(x[:pivot].tobytes()) for x in (a, b))
                rows[field] = {
                    "prefix_sha256": [first, second],
                    "suffix_changed": a[pivot:].tobytes() != b[pivot:].tobytes(),
                }
            reports.append({"pivot": str(inputs.dates[pivot]), "fields": rows})
    return reports


def inference_preflight(engine, market, panel, full, first_pivot):
    """Exercise the canonical future-price perturbation on frozen CUDA checkpoints before the long sweep."""
    dates = market.dates[WARMUP:]
    altered_bars = None
    empty = np.zeros_like(market.stocks[WARMUP:, :, 0])
    mask = np.arange(len(dates)) % CADENCE == 0

    def capture(_, __, bars, ___):
        nonlocal altered_bars
        altered_bars = bars
        return empty, mask

    # Reuse the actual canonical shock construction; the real test below compares CUDA outputs.
    _causality(capture, dates, STOCKS, market.stocks[WARMUP:], full, (empty, mask), (first_pivot,))
    if altered_bars is None:
        raise ValueError("missing canonical perturbation")
    pivot = WARMUP + first_pivot
    changed = CUDAData(
        replace(
            panel,
            market=replace(market, stocks=np.concatenate((market.stocks[:WARMUP], altered_bars))),
        )
    )
    start, end = pivot - 16, pivot + 16
    with torch.no_grad():
        for arm, label in enumerate(LABELS):
            state = engine.trainers[arm].checkpoint()
            reference = engine.forecast(engine.data, arm, state, start, end)[0]
            perturbed = engine.forecast(changed, arm, state, start, end)[0]
            limit = pivot - start
            prefix_error = float((reference[:limit] - perturbed[:limit]).abs().max())
            suffix_error = float((reference[limit:] - perturbed[limit:]).abs().max())
            print(
                f"{label} frozen inference preflight: prefix {prefix_error:.3e}, suffix {suffix_error:.3e}", flush=True
            )
            if not torch.equal(reference[:limit], perturbed[:limit]) or not suffix_error > 0:
                raise ValueError(f"{label}: frozen CUDA forecast failed the strict price-prefix preflight")
    engine.load_graph_inputs(engine.data)


def run(root: Path, binding: dict):
    device, arch, dtype = cuda_device()
    print(f"{EXPERIMENT}: {device}, compute capability {arch}, AMP {dtype}", flush=True)
    torch.use_deterministic_algorithms(True)
    torch.backends.mha.set_fastpath_enabled(False)
    torch.backends.cuda.enable_cudnn_sdp(False)
    torch.backends.cudnn.allow_tf32 = False
    torch.set_float32_matmul_precision("highest")
    started = monotonic()
    with Telemetry() as samples:
        train_and_evaluate(root, binding, device, arch, dtype, started, samples)


def train_and_evaluate(root, binding, device, arch, dtype, started, samples):
    inputs = load_panel(root / "panel.npz", binding["panel_sha256"], warmup=WARMUP)
    if inputs.dates[-1] != DEV_END:
        raise ValueError("ALPHA-61 development calendar mismatch")
    engine = RefitEngine(inputs, root / "checkpoints", dtype)
    builders = Builders(engine)
    dates, bars = builders.reference_dates, builders.reference_bars
    base = inputs.baseline[WARMUP:]
    tape = OpeningReplay(dates, bars)
    full = np.ones(len(dates), dtype=bool)
    folds = generate_cpcv_splits(len(dates), k_test_groups=3, purge_sessions=PURGE, embargo_sessions=EMBARGO)
    masks = [np.isin(np.arange(len(dates)), f.train_indices) for f in folds]
    pivots = tuple(len(dates) * i // 4 for i in (1, 2, 3))
    probes = [(full, WARMUP + p, True) for p in pivots] + [
        (fit, WARMUP + int(fold.test_indices[len(fold.test_indices) // 2]), False)
        for fold, fit in zip(folds, masks, strict=True)
    ]
    engine.calibrate(full, masks, probes)
    inference_preflight(engine, inputs.market, inputs, full, pivots[0])

    paths, phase_paths, turnover, daily_turnover, causal = [], [], [], [], []
    trials = {label: partial(builders.build, a) for a, label in enumerate(LABELS)}
    for arm, label in enumerate(LABELS):
        path = builders.build(arm, dates, STOCKS, bars, full)
        paths.append(path[0])
        returns, changes = phase_replay(tape, path[0], builders.native_masks)
        phase_paths.append(returns)
        turnover.append(changes.mean(dim=(0, 2)).cpu().numpy() * 252)
        daily_turnover.append(changes[:, 0, :].mean(dim=0).cpu().numpy())
        causal.append(_causality(trials[label], dates, STOCKS, bars, full, path, pivots))
    phase_paths = torch.stack(phase_paths)
    pooled = phase_paths.mean(dim=1).cpu().numpy()
    chosen, eligible, objectives = selection(pooled, base, causal)
    print(f"Registered objective selects {LABELS[chosen]}; qualifying full-prefix arm: {eligible}", flush=True)

    canonical = evaluate(
        calendar_view(inputs, root / "calendar", binding["pack_sha256"], experiment="alpha61"),
        trials,
        selected=LABELS[chosen],
        experiment_id=EXPERIMENT,
        hypothesis=HYPOTHESIS,
        git_commit=binding["source_commit"],
        strategy_sha256=binding["source_bundle_sha256"],
        expected=(paths[chosen], builders.native_masks[0]),
        symbols=STOCKS,
        phase_period=CADENCE,
        cpcv_test_groups=3,
        defer_unquoted=True,
    )
    canonical["compute_target"] = "google-colab-cuda"
    # ALPHA-61 never requests sealed authority even if every canonical development gate passes.
    canonical["eligible_to_request_sealed"] = False

    train, test = (np.full((len(FOLD_COSTS), len(folds), len(LABELS)), np.nan) for _ in range(2))
    min_fills = np.zeros((len(folds), len(LABELS), 2), dtype=np.int16)
    for j, (fold, fit) in enumerate(zip(folds, masks, strict=True)):
        for arm in range(len(LABELS)):
            book, _ = builders.build(arm, dates, STOCKS, bars, fit)
            returns, changes = phase_replay(tape, book, builders.native_masks)
            paths_by_fee = returns.mean(0).cpu().numpy()
            for part, (limit, table) in enumerate(((fold.train_indices, train), (fold.test_indices, test))):
                counts = (changes[:, FIVE, limit] > 0).sum(dim=-1)
                min_fills[j, arm, part] = int(counts.min().item())
                for c, bp in enumerate(FOLD_COSTS):
                    score = annualized_sharpe(paths_by_fee[COSTS.index(bp), limit])
                    table[c, j, arm] = score if score is not None else np.nan

    fees = [COSTS.index(bp) for bp in FOLD_COSTS]
    family = torch.cat((phase_paths.mean(1), phase_paths.flatten(0, 1)))[:, fees]
    resampling = bootstrap(
        paired_growth(family, torch.as_tensor(base, device="cuda")),
        np.arange(len(dates)),
        draws=20_000,
        seed=61059,
        primary=chosen,
        families={"pooled_arms": slice(0, len(LABELS)), "native_phases": slice(len(LABELS), None)},
    )
    checkpoint = {label: builders.checkpoint_paths[arm, full.tobytes()] for arm, label in enumerate(LABELS)}
    summary_digest = digest(json.dumps(checkpoint, sort_keys=True, separators=(",", ":")).encode())
    save_npz(
        root / "phases.npz",
        pooled=pooled.astype("<f4"),
        selected_phases_5bp=phase_paths[chosen, :, FIVE].cpu().numpy().astype("<f4"),
        turnover=np.asarray(turnover, dtype="<f4"),
        daily_turnover=np.asarray(daily_turnover, dtype="<f4"),
        fold_train=train.astype("<f4"),
        fold_test=test.astype("<f4"),
        fold_min_fills=min_fills,
        dates=dates,
        labels=LABELS,
        costs=COSTS,
        checkpoint_sha256=summary_digest,
    )
    verified_selection = eligible and canonical["dev_gates"]["causality"]
    canonical["alpha61"] = {"selected_by_preregistration": verified_selection, "checkpoint_sha256": summary_digest}
    write_json(root / "canonical.json", canonical)
    now_samples = np.asarray(samples, dtype=float)
    training_util = [u for t, u, *_ in samples if any(start <= t <= end for start, end in engine.training_intervals)]
    training_median = float(np.median(training_util)) if training_util else None
    training_p10 = float(np.quantile(training_util, 0.10)) if training_util else None
    gpu = {
        "schema": SCHEMA,
        "binding": binding,
        "cuda": True,
        "device": device,
        "arch": arch,
        "torch": str(torch.__version__),
        "cuda_version": torch.version.cuda,
        "amp": str(dtype),
        "max_memory_allocated": torch.cuda.max_memory_allocated(),
        "gpu_utilization_sample_count": len(samples),
        "gpu_utilization_percent_median": float(np.median(now_samples[:, 1])) if len(samples) else None,
        "gpu_utilization_percent_p10": float(np.quantile(now_samples[:, 1], 0.10)) if len(samples) else None,
        "training_utilization": {
            "samples": len(training_util),
            "median_percent": training_median,
            "p10_percent": training_p10,
            "meets_sustained_criterion": bool(
                len(training_util) >= UTIL_MIN_SAMPLES
                and training_median >= UTIL_MEDIAN
                and training_p10 >= UTIL_P10
                and engine.calibration["tensor_core_kernel_sample"]
            ),
        },
        "primary": "preregistered-phase-pooled-selection",
        "selected": LABELS[chosen],
        "arms": LABELS,
        "seeds": SEEDS,
        "authority_state": "OBSERVE",
        "sealed_looks": 0,
        "crypto_observations": 0,
        "last_date": DEV_END,
        "workload_seconds": monotonic() - started,
        "training_seconds_per_arm": engine.per_arm,
        "cuda_training_seconds": sum(engine.per_arm),
        "steps_per_arm": engine.step_counts,
        "warmup_benchmark": engine.calibration,
        "checkpoints": checkpoint,
        "frozen_inference_preflight_arms": len(LABELS),
        "checkpoint_sha256": summary_digest,
        "fold_checkpoint_set_sha256": digest(
            json.dumps(
                [builders.checkpoint_paths[a, m.tobytes()] for m in masks for a in range(len(LABELS))],
                sort_keys=True,
                separators=(",", ":"),
            ).encode()
        ),
        "source_probes": native_prefix(inputs, engine.data.features, root),
        "arm_objectives": objectives,
        "selection_qualified": verified_selection,
        "phase_pooled_cpcv": phase_cpcv(train, test, pooled, chosen),
        "ex_sector": sector_stress(tape, paths[chosen], builders.native_masks[0], base),
        "projection_audit": target_audit(paths, engine.data),
        "bootstrap": resampling,
    }
    gpu["workload_seconds"] = monotonic() - started
    write_json(root / "gpu.json", gpu)
    print(f"CUDA training {gpu['cuda_training_seconds']:.3f}s; peak {gpu['max_memory_allocated']} bytes", flush=True)
