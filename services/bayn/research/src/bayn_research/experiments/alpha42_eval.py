"""Run ALPHA-42 against the unchanged canonical evaluator inside its CUDA session."""

import json
import os
import time
from functools import partial
from pathlib import Path

import numpy as np

from bayn_research.data.alpha34_equities import STOCKS
from bayn_research.models.alpha42_features import (
    BLOCK_LENGTH,
    BOOTSTRAP_DRAWS,
    BOOTSTRAP_SEED,
    BORROW,
    CADENCE,
    COSTS,
    EMBARGO,
    EXPERIMENT,
    HYPOTHESIS,
    LABELS,
    PRIMARY,
    PURGE,
    SEEDS,
    WARMUP,
    features,
    read_panel,
)
from bayn_research.playground.dev_pack import DevPack, sha256_file
from bayn_research.playground.evaluate import evaluate
from bayn_research.validation.cpcv import generate_cpcv_splits
from bayn_research.validation.portfolio import OpeningReplay, performance


def write_json(path: Path, value) -> None:
    path.write_text(json.dumps(value, sort_keys=True, indent=2, allow_nan=False) + "\n", encoding="utf-8")


def calendar_view(panel, directory, source_sha256, *, experiment="alpha42") -> DevPack:
    """Adapt a verified equity-only projection to the canonical reader's daily codec.

    No alternate archive or prices are supplied: the unused mandatory crypto fields
    encode exclusion, with no real ticker or price observations. Only the in-process
    daily evaluator uses this view; it is not a replacement for the archive dev pack.
    """
    directory.mkdir()
    dates = panel.dates[WARMUP:]
    max_date = str(dates[-1])
    path = directory / "daily.npz"
    np.savez_compressed(
        path,
        equity_dates=dates,
        equity_symbols=np.array(STOCKS),
        equity_bars=panel.stocks[WARMUP:],
        stock_mask=np.ones(len(STOCKS), dtype=bool),
        baseline=panel.baseline[WARMUP:, :1],
        crypto_dates=dates[-1:],
        crypto_symbols=np.array(["EXCLUDED"]),
        crypto_bars=np.full((1, 1, 6), np.nan),
        max_date=np.asarray(max_date),
    )
    manifest = {
        "schema": f"bayn.research.{experiment}.canonical-calendar-view.v1",
        "kind": "archive",
        "source_pack_sha256": source_sha256,
        "warmup_sessions_excluded": WARMUP,
        "min_date": str(dates[0]),
        "max_date": max_date,
        "crypto_observations": 0,
        "files": {"daily.npz": sha256_file(path)},
    }
    write_json(directory / "manifest.json", manifest)
    return DevPack(directory, sha256_file(directory / "manifest.json"), manifest)


class Builders:
    def __init__(self, panel, device):
        from bayn_research.models.alpha42_cuda import CudaBook

        self.panel, self.device = panel, device
        self.base_bars = None
        self.cache = {}
        self.book = CudaBook(features(panel.stocks, panel.etfs, panel.etf_symbols), panel.stocks, panel.dates, device)
        self.full_mask = np.ones(len(panel.dates) - WARMUP, dtype=bool)
        weights, mask, self.detail = self.book.path(self.full_mask, detail=True)
        self.cache[self.full_mask.tobytes()] = weights, mask

    def fresh(self, bars, fit, *, etfs=None):
        from bayn_research.models.alpha42_cuda import CudaBook

        stocks = np.concatenate((self.panel.stocks[:WARMUP], bars))
        etfs = self.panel.etfs if etfs is None else etfs
        builder = CudaBook(features(stocks, etfs, self.panel.etf_symbols), stocks, self.panel.dates, self.device)
        weights, mask, _ = builder.path(fit)
        return weights, mask

    def build(self, arm, dates, symbols, bars, fit):
        if not np.array_equal(dates, self.panel.dates[WARMUP:]) or symbols != STOCKS:
            raise ValueError("canonical builder must receive only the registered review calendar and stock symbols")
        if self.base_bars is None:
            if self.panel.stocks[WARMUP:].tobytes() != bars.tobytes():
                raise ValueError("canonical reference bars differ from the equity projection")
            self.base_bars = bars
        if bars is self.base_bars:
            key = fit.tobytes()
            if key not in self.cache:
                weights, mask, _ = self.book.path(fit)
                self.cache[key] = weights, mask
                if (len(self.cache) - 1) % 4 == 0:
                    print(f"CUDA policies built for {len(self.cache) - 1}/20 CPCV splits", flush=True)
            weights, mask = self.cache[key]
        else:
            # Do not return cached parameters or targets for altered prices.
            weights, mask = self.fresh(bars, fit)
        return weights[:, arm], mask[:, arm]


def stationary_distribution(primary, paired, *, draws=BOOTSTRAP_DRAWS, seed=BOOTSTRAP_SEED):
    """Joint stationary blocks; Hansen consistent SPA on studentized paired log-return differences."""
    import torch

    if primary.device.type != "cuda" or paired.device != primary.device:
        raise ValueError("ALPHA-42 bootstrap requires the same CUDA device as the study")
    n = len(primary)
    if paired.shape != (n, len(LABELS)) or n < BLOCK_LENGTH:
        raise ValueError("SPA requires all registered arms on the same review calendar")
    device = primary.device
    generator = torch.Generator(device=device).manual_seed(seed)
    position = torch.arange(n, device=device)
    means, sharpe = [], []
    for start in range(0, draws, 128):
        batch = min(draws - start, 128)
        jumps = torch.rand((batch, n), device=device, generator=generator) < 1 / BLOCK_LENGTH
        jumps[:, 0] = True
        block_start = torch.where(jumps, position, 0).cummax(dim=1).values
        sources = torch.randint(n, (batch, n), device=device, generator=generator)
        indices = (sources.gather(1, block_start) + position - block_start) % n
        values = primary[indices]
        sharpe.append(values.mean(dim=1) / values.std(dim=1).clamp(min=1e-12) * np.sqrt(252))
        means.append(paired[indices].mean(dim=1))
    means, sharpe = torch.cat(means), torch.cat(sharpe)
    mean = paired.mean(dim=0)
    se = means.std(dim=0)
    if not (torch.isfinite(se) & (se > 0)).all():
        raise ValueError("SPA needs nondegenerate stationary-bootstrap variation in every arm")
    t = mean / se
    # Retain the negative mean only for arms shown to be inferior under the consistent null.
    recenter = torch.where(t < -np.sqrt(2 * np.log(np.log(n))), mean, torch.zeros_like(mean))
    observed = t.amax().clamp(min=0)
    spa_null = ((means - mean + recenter) / se).amax(dim=1).clamp(min=0)
    q = primary.new_tensor([0.025, 0.5, 0.975])
    return {
        "draws": draws,
        "block_length": BLOCK_LENGTH,
        "seed": seed,
        "n": n,
        "sharpe_interval": sharpe.quantile(q).tolist(),
        "annualized_log_lift_interval": (means[:, LABELS.index(PRIMARY)] * 252).quantile(q).tolist(),
        "spa_consistent_p": (int((spa_null >= observed).sum()) + 1) / (draws + 1),
        "spa_observed": observed.item(),
    }


def run(directory: Path, binding: dict) -> None:
    os.environ["CUBLAS_WORKSPACE_CONFIG"] = ":4096:8"
    import torch

    if not torch.cuda.is_available():
        raise RuntimeError("ALPHA-42 requires Colab CUDA; CPU fallback is prohibited")
    torch.use_deterministic_algorithms(True)
    torch.backends.cuda.matmul.allow_tf32 = False
    device = torch.device("cuda", 0)

    input_path = directory / "equities.npz"
    if sha256_file(input_path) != binding["equity_payload_sha256"]:
        raise ValueError("Equity input SHA-256 mismatch")
    panel = read_panel(input_path)
    view = calendar_view(panel, directory / "review", binding["source_pack_sha256"])
    started = time.monotonic()
    print(f"Loaded verified development equities on {torch.cuda.get_device_name(0)}", flush=True)
    builders = Builders(panel, device)
    print("Completed the 60 causal warmup and review policy paths", flush=True)
    review_dates = panel.dates[WARMUP:]
    replay = OpeningReplay(review_dates, panel.stocks[WARMUP:])
    anchor, anchor_mask = builders.cache[builders.full_mask.tobytes()]
    primary = LABELS.index(PRIMARY)
    canonical = evaluate(
        view,
        {label: partial(builders.build, i) for i, label in enumerate(LABELS)},
        selected=PRIMARY,
        experiment_id=EXPERIMENT,
        hypothesis=HYPOTHESIS,
        git_commit=binding["source_commit"],
        strategy_sha256=binding["source_bundle_sha256"],
        expected=(anchor[:, primary], anchor_mask[:, primary]),
        symbols=STOCKS,
        phase_period=CADENCE,
        cpcv_test_groups=3,
        defer_unquoted=True,
    )
    canonical["compute_target"] = f"google-colab-cuda: {torch.cuda.get_device_name(0)}"
    canonical["eligible_to_request_sealed"] = False
    canonical["source_archive_manifest_sha256"] = binding["source_pack_sha256"]
    canonical["calendar_view"] = view.manifest

    print("Canonical stress and prefix rechecks complete; replaying executions", flush=True)

    def simulate(weights, mask, costs):
        return replay.run(
            weights, costs, annual_borrow=BORROW, long_only=None, rebalance_mask=mask, defer_unquoted=True
        )

    folds = generate_cpcv_splits(len(review_dates), k_test_groups=3, purge_sessions=PURGE, embargo_sessions=EMBARGO)
    if len(builders.cache) != len(folds) + 1:
        raise ValueError("the CUDA builder did not execute every independent fold")
    fold_activity = []
    for fold in folds:
        fit = np.zeros_like(builders.full_mask)
        fit[fold.train_indices] = True
        targets, mask = builders.cache[fit.tobytes()]
        executions = [
            simulate(targets[:, i], mask[:, i], (5,)).turnover[0, fold.test_indices] for i in range(len(LABELS))
        ]
        fold_activity.append(
            {
                "fold": fold.split_id,
                "test_groups": fold.test_groups,
                "first_test": str(review_dates[fold.test_indices[0]]),
                "test_executions_by_arm": np.count_nonzero(executions, axis=1).tolist(),
            }
        )
    paths = [simulate(anchor[:, i], anchor_mask[:, i], (0, *COSTS)) for i in range(len(LABELS))]
    family = np.stack([p.returns for p in paths])
    turnover = np.stack([p.turnover[0] for p in paths])
    seed_weights, seed_masks, checkpoint, metrics = builders.detail
    seed_scores = {
        label: {
            str(seed): {
                str(bp): performance(series, 252)
                for bp, series in zip(
                    COSTS,
                    simulate(seed_weights[:, i * len(SEEDS) + j], seed_masks[:, i * len(SEEDS) + j], COSTS).returns,
                    strict=True,
                )
            }
            for j, seed in enumerate(SEEDS)
        }
        for i, label in enumerate(LABELS)
    }

    pivot = WARMUP + len(review_dates) // 2
    changed = panel.etfs.copy()
    rng = np.random.default_rng(
        425,
    )
    changed[pivot:] *= rng.uniform(0.7, 1.3, (*changed[pivot:].shape[:2], 1))
    alt, alt_mask = builders.fresh(panel.stocks[WARMUP:], builders.full_mask, etfs=changed)
    macro_prefix = all(
        original[: pivot - WARMUP].tobytes() == synthetic[: pivot - WARMUP].tobytes()
        for original, synthetic in ((anchor, alt), (anchor_mask, alt_mask))
    )

    incumbent = panel.baseline[WARMUP:].mean(axis=1)
    net5 = torch.as_tensor(family[:, 1].T, device=device)
    base = torch.as_tensor(incumbent[:, None], device=device)
    paired = (0.75 * base + 0.25 * net5).log1p() - base.log1p()
    print("Running 20,000 GPU stationary bootstrap draws and Hansen SPA", flush=True)
    bootstrap = stationary_distribution(net5[:, primary], paired)
    torch.cuda.synchronize()
    gpu = {
        "schema": "bayn.research.alpha42.cuda.v1",
        "binding": binding,
        "cuda": torch.version.cuda,
        "torch": torch.__version__,
        "device": torch.cuda.get_device_name(0),
        "device_capability": torch.cuda.get_device_capability(0),
        "workload_seconds": round(time.monotonic() - started, 3),
        "arms": LABELS,
        "seeds": SEEDS,
        "warmup": [str(panel.dates[0]), str(panel.dates[WARMUP - 1])],
        "review": [str(review_dates[0]), str(review_dates[-1])],
        "review_sessions": len(review_dates),
        "sealed_looks": 0,
        "crypto_observations": 0,
        "etf_state_symbols": panel.etf_symbols,
        "fold_activity": fold_activity,
        "macro_prefix": {"first_perturbed_date": str(panel.dates[pivot]), "bitwise_equal_prefix": macro_prefix},
        "seed_development": seed_scores,
        "portfolio_constraints": metrics,
        "bootstrap": bootstrap,
        "paired_log_growth_5bp": paired.sum(dim=0).tolist(),
    }
    write_json(directory / "canonical.json", canonical)
    write_json(directory / "gpu.json", gpu)
    np.savez_compressed(directory / "checkpoint.npz", **checkpoint)
    np.savez_compressed(
        directory / "returns.npz",
        dates=review_dates,
        arms=LABELS,
        costs=(0, *COSTS),
        family=family,
        daily_turnover=turnover,
    )
