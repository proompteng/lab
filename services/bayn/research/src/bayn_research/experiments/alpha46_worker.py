"""Score ALPHA-46's complete fixed grid and verify the unchanged canonical replay."""

from __future__ import annotations

import json
import math
import time
from dataclasses import replace
from functools import partial
from pathlib import Path

import numpy as np
import torch

from bayn_research.data.alpha34_equities import STOCKS
from bayn_research.data.alpha44 import filing_pivot, load_panel
from bayn_research.experiments.alpha44_protocol import COSTS, GROUPS, TEST_GROUPS
from bayn_research.experiments.alpha44_worker import (
    bootstrap,
    canonical_cli,
    opening_inputs,
    paired_growth,
    replay_match,
    same_bits,
    sharpe,
    write_json,
)
from bayn_research.experiments.alpha46_protocol import (
    ARMS,
    BOOTSTRAP_SEED,
    EXPERIMENT,
    HYPOTHESIS,
    LABELS,
    PHASE_BOOKS,
    PRIMARY,
    PRIMARY_INDEX,
    XBRL_BOOKS,
    registration,
)
from bayn_research.models.alpha42_features import COSTS as FOLD_COSTS
from bayn_research.models.alpha42_features import EMBARGO, PURGE, SEEDS, WARMUP
from bayn_research.models.alpha46_kelly import ENSEMBLE, VARIANTS, Experts, Plan, plan
from bayn_research.playground.dev_pack import sha256_file
from bayn_research.validation.cpcv import compute_pbo, generate_cpcv_splits
from bayn_research.validation.portfolio import OpeningReplay, performance

PHASE_ZERO = [i for i, (_, phase) in enumerate(PHASE_BOOKS) if phase == 0]
PHASE_RANGES = tuple(zip(PHASE_ZERO, [*PHASE_ZERO[1:], len(PHASE_BOOKS)], strict=True))
FEE_INDICES = [COSTS.index(cost) for cost in FOLD_COSTS]
BOOTSTRAP_FAMILIES = {
    "phase_pooled_arms": slice(0, len(ARMS)),
    "all_native_phases": slice(len(ARMS), len(ARMS) + len(PHASE_BOOKS)),
    "seed_phase_sensitivity": slice(len(ARMS) + len(PHASE_BOOKS), None),
}
SCHEMA = "bayn.research.alpha46.cuda.v1"
STRATEGY = """\
from bayn_research.experiments.alpha46_worker import canonical_trials
TRIALS = canonical_trials()
"""
_builders = None


class Builders:
    def __init__(self, panel, device):
        self.panel, self.device = panel, device
        self.cache = {}
        self.reference = None

    def build(self, index, dates, symbols, bars, fit):
        if symbols != STOCKS or not np.array_equal(dates, self.panel.dates[WARMUP:]):
            raise ValueError("canonical evaluation must use the registered review calendar and roster")
        if self.reference is None:
            if self.panel.stocks[WARMUP:].tobytes() != bars.tobytes():
                raise ValueError("canonical bars differ from the admitted development panel")
            self.reference = bars
        if bars is self.reference:
            weights, mask = self.cache[fit.tobytes()]
        else:
            altered = replace(self.panel, stocks=np.concatenate((self.panel.stocks[:WARMUP], bars)))
            expert = Experts(altered, self.device)
            price, tau, _, _ = expert.price(fit)
            raw, bands = expert.blend(price, expert.quality(altered.quality), tau)
            native, _ = plan(raw, bands, expert.risk)
            weights, mask = native.canonical(raw, bands, expert.risk)
        return weights[:, index], mask[:, index]


def canonical_trials():
    if _builders is None:
        raise RuntimeError("canonical trial builders require the initialized CUDA worker")
    return {label: partial(_builders.build, i) for i, label in enumerate(LABELS)}


def price_shock(panel, pivot):
    rng = np.random.default_rng(461)
    stocks, spy = panel.stocks.copy(), panel.spy.copy()
    stocks[pivot:, :, [0, 1, 2, 3, 5]] *= rng.uniform(0.7, 1.3, (*stocks[pivot:].shape[:2], 1))
    spy[pivot:] *= rng.uniform(0.8, 1.2, (len(spy) - pivot, 1))
    return replace(panel, stocks=stocks, spy=spy)


def prefix_evidence(reference: Plan, changed: Plan, pivot):
    prefix = reference.days < pivot
    a, b = reference.weights.transpose(1, 2), changed.weights.transpose(1, 2)
    m, n = reference.requests.transpose(1, 2), changed.requests.transpose(1, 2)
    suffix = (reference.days >= pivot) & (reference.days < reference.sessions)
    effect = ((m != n) | ((a != b).any(dim=-1) & (m | n))) & suffix[..., None]
    by_path = effect.any(dim=1)
    price_only = [i for i in range(len(PHASE_BOOKS)) if i not in XBRL_BOOKS]
    return {
        "bitwise_prefix": same_bits(a[prefix], b[prefix]) and torch.equal(m[prefix], n[prefix]),
        "ensemble_phases_changed": int(by_path[:, ENSEMBLE].sum().item()),
        "seed_phases_changed": int(by_path[:, :ENSEMBLE].sum().item()),
        "price_only_unchanged": not bool(by_path[price_only].any()),
    }


def bootstrapped(pool, net, baseline, sessions):
    ensemble = net[:, ENSEMBLE]
    seeds = net[:, :ENSEMBLE].flatten(0, 1)
    paired = paired_growth(torch.cat((pool, ensemble, seeds)), baseline)
    return bootstrap(paired, sessions, seed=BOOTSTRAP_SEED, primary=PRIMARY_INDEX, families=BOOTSTRAP_FAMILIES)


def summarize_fold(net, turnover, pool, baseline, split, arrays):
    train, test = split.train_indices, split.test_indices
    train_sr, test_sr = (sharpe(net[..., ix]) for ix in (train, test))
    train_trades, test_trades = ((turnover[..., ix] > 0).sum(dim=-1) for ix in (train, test))
    complete = (
        train_sr[:, ENSEMBLE].isfinite().all()
        & test_sr[:, ENSEMBLE].isfinite().all()
        & (train_trades[:, ENSEMBLE] > 0).all()
        & (test_trades[:, ENSEMBLE] > 0).all()
    )
    prefix = f"fold_{split.split_id}"
    arrays.update(
        {
            f"{prefix}_train": train_sr.cpu().numpy(),
            f"{prefix}_test": test_sr.cpu().numpy(),
            f"{prefix}_train_fills": train_trades.cpu().numpy().astype(np.int16),
            f"{prefix}_test_fills": test_trades.cpu().numpy().astype(np.int16),
        }
    )
    return {
        "split": split.split_id,
        "test_groups": split.test_groups,
        "complete": bool(complete),
        "min_train_executions": int(train_trades[:, ENSEMBLE].min().item()),
        "min_test_executions": int(test_trades[:, ENSEMBLE].min().item()),
        "inactive_seed_phase_costs": (test_trades[:, :ENSEMBLE] == 0).sum().item(),
        "bootstrap": bootstrapped(pool[..., test], net[..., test], baseline[test], test),
    }


def score(panel, builders, device):
    from bayn_research.kernels.opening_batch import replay_cuda

    dates = panel.dates[WARMUP:]
    tape = OpeningReplay(dates, panel.stocks[WARMUP:])
    replay = opening_inputs(tape, device)
    baseline = torch.as_tensor(panel.baseline[WARMUP:], device=device)
    original = Experts(panel, device)
    pivot = filing_pivot(len(panel.dates), warmup=WARMUP)
    shocked = price_shock(panel, pivot)
    alternate = Experts(shocked, device)
    quality = original.quality(panel.quality)
    filings = original.quality(panel.shocked_quality)
    changed_quality = alternate.quality(panel.quality)
    splits = generate_cpcv_splits(len(dates), GROUPS, TEST_GROUPS, PURGE, EMBARGO)
    arrays = {}
    folds, train_pooled, test_pooled = [], [], []
    for split in (None, *splits):
        fit = np.ones(len(dates), dtype=bool)
        if split is not None:
            fit.fill(False)
            fit[split.train_indices] = True
        price, tau, fitting, state = original.price(fit)
        raw, bands = original.blend(price, quality, tau)
        native, constraints = plan(raw, bands, original.risk, audit=True)
        weights, mask = builders.cache[fit.tobytes()] = native.canonical(raw, bands, original.risk)
        if split is None:
            checkpoint = {name: tensor.cpu().numpy() for name, tensor in state.items()}
        alt_price, alt_tau, _, _ = alternate.price(fit)
        alt, alt_bands = alternate.blend(alt_price, changed_quality, alt_tau)
        shocked_prices, _ = plan(alt, alt_bands, alternate.risk)
        changed, filing_bands = original.blend(price, filings, tau)
        shocked_filings, _ = plan(changed, filing_bands, original.risk)
        causal = {
            "future_prices_and_spy": prefix_evidence(native, shocked_prices, pivot - WARMUP),
            "future_original_filings": prefix_evidence(native, shocked_filings, pivot + 2 - WARMUP),
        }
        del shocked_prices, shocked_filings, alt_price, alt
        # All fits and path replay use NVIDIA CUDA. Only the canonical reference
        # accounting below uses the host OpeningReplay as an independent oracle.
        costs = COSTS if split is None else FOLD_COSTS
        targets, reviews = native.replay_targets()
        net, turnover, borrow, stale = replay_cuda(targets, reviews, *replay, costs)
        del targets, reviews
        net, turnover, borrow = (x.unflatten(0, (len(PHASE_BOOKS), VARIANTS)) for x in (net, turnover, borrow))
        pool = torch.stack([net[a:b, ENSEMBLE].mean(dim=0) for a, b in PHASE_RANGES])
        provenance = {"fitting": fitting, "constraints": constraints, "causality": causal}
        if split is None:
            parity = [
                replay_match(
                    tape,
                    (weights[:, i], mask[:, i]),
                    (net[row, ENSEMBLE], turnover[row, ENSEMBLE], borrow[row, ENSEMBLE]),
                    stale.reshape(len(PHASE_BOOKS), VARIANTS, len(COSTS))[row, ENSEMBLE],
                )
                for i, row in enumerate(PHASE_ZERO)
            ]
            full = provenance | {
                "replay_parity_max": {name: max(p[name] for p in parity) for name in parity[0]},
                "annual_traded_notional_5bp": (turnover[PHASE_ZERO, ENSEMBLE, COSTS.index(5)].mean(-1) * 252).tolist(),
                "bootstrap": bootstrapped(
                    pool[:, FEE_INDICES], net[:, :, FEE_INDICES], baseline, np.arange(len(dates))
                ),
            }
            arrays.update(
                family=net[PHASE_ZERO, ENSEMBLE].cpu().numpy(),
                daily_turnover=turnover[PHASE_ZERO, ENSEMBLE, COSTS.index(0)].cpu().numpy(),
                phase_pooled_family=pool.cpu().numpy(),
                phase_full_sharpe=sharpe(net).cpu().numpy(),
                phase_full_executions=(turnover > 0).sum(dim=-1).cpu().numpy(),
            )
        else:
            folds.append(provenance | summarize_fold(net, turnover, pool, baseline, split, arrays))
            train_pooled.append(sharpe(pool[..., split.train_indices]).T.cpu().numpy())
            test_pooled.append(sharpe(pool[..., split.test_indices]).T.cpu().numpy())
        where = "full tape" if split is None else f"fold {split.split_id + 1}/{len(splits)}"
        print(f"ALPHA-46 {where}: scored {len(PHASE_BOOKS)} phase books x {VARIANTS} variants", flush=True)
    arrays["phase_pooled_train_sharpe"] = np.stack(train_pooled)
    arrays["phase_pooled_test_sharpe"] = np.stack(test_pooled)
    pbo = {}
    for i, bp in enumerate(FOLD_COSTS):
        train, test = arrays["phase_pooled_train_sharpe"][:, i], arrays["phase_pooled_test_sharpe"][:, i]
        valid = np.isfinite(train).all() and np.isfinite(test).all()
        pbo[str(bp)] = compute_pbo(train, test, LABELS).pbo if valid else None
    return (
        arrays,
        checkpoint,
        full
        | {
            "phase_books": PHASE_BOOKS,
            "review": [str(dates[0]), str(dates[-1])],
            "warmup": [str(panel.dates[0]), str(panel.dates[WARMUP - 1])],
            "causal_pivot": str(panel.dates[pivot]),
            "folds": folds,
            "complete_folds": all(row["complete"] for row in folds),
            "phase_pooled_pbo": pbo,
        },
    )


def run(root: Path, binding: dict):
    global _builders
    if not torch.cuda.is_available() or not torch.version.cuda or torch.version.hip:
        raise RuntimeError("ALPHA-46 requires NVIDIA CUDA; no CPU or ROCm fallback")
    torch.use_deterministic_algorithms(True)
    torch.backends.cuda.matmul.allow_tf32 = False
    device = torch.device("cuda:0")
    if json.loads((root / "preregistration.json").read_bytes()) != registration():
        raise ValueError("ALPHA-46 worker preregistration mismatch")
    panel = load_panel(root / "panel.npz", binding["panel_sha256"], warmup=WARMUP)
    started = time.monotonic()
    print(f"ALPHA-46 on {torch.cuda.get_device_name(0)}: admitted {len(panel.dates)} dev sessions", flush=True)
    _builders = Builders(panel, device)
    try:
        arrays, checkpoint, study = score(panel, _builders, device)
        print("ALPHA-46 running unchanged bayn-playground evaluate --defer-unquoted", flush=True)
        canonical_cli(
            root,
            panel,
            binding,
            warmup=WARMUP,
            strategy_source=STRATEGY,
            selected=PRIMARY,
            experiment=EXPERIMENT,
            hypothesis=HYPOTHESIS,
            cadence=ARMS[PRIMARY_INDEX].regime.cadence,
        )
    finally:
        _builders = None
    canonical_path = root / "canonical.json"
    receipt = json.loads(canonical_path.read_bytes())
    receipt.update(
        compute_target=f"google-colab-cuda: {torch.cuda.get_device_name(0)}",
        eligible_to_request_sealed=False,
        source_archive_manifest_sha256=binding["pack_sha256"],
    )
    for bp, path in zip(COSTS, arrays["family"][PRIMARY_INDEX], strict=True):
        for key, value in performance(path, 252).items():
            reference = receipt["cost_surface"][str(bp)][key]
            if value != reference and (
                value is None or reference is None or not math.isclose(value, reference, rel_tol=1e-9, abs_tol=1e-11)
            ):
                raise ValueError(f"CUDA and canonical replay disagree at {bp} bp: {key}")
    write_json(canonical_path, receipt)
    torch.cuda.synchronize()
    np.savez_compressed(root / "phases.npz", dates=panel.dates[WARMUP:], arms=LABELS, costs=COSTS, **arrays)
    np.savez_compressed(root / "checkpoint.npz", **checkpoint)
    write_json(
        root / "gpu.json",
        study
        | {
            "schema": SCHEMA,
            "binding": binding,
            "device": torch.cuda.get_device_name(0),
            "capability": torch.cuda.get_device_capability(0),
            "cuda": torch.version.cuda,
            "torch": torch.__version__,
            "workload_seconds": round(time.monotonic() - started, 3),
            "canonical_sha256": sha256_file(canonical_path),
            "arms": LABELS,
            "primary": PRIMARY,
            "seeds": SEEDS,
            "crypto_observations": 0,
            "sealed_looks": 0,
            "authority_state": "OBSERVE",
        },
    )
