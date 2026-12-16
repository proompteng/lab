"""Score all 120 CUDA paths and compare the fixed primary to the canonical next-open oracle."""

import hashlib
import json
from collections.abc import Callable
from dataclasses import dataclass, replace
from functools import partial
from pathlib import Path
from time import monotonic

import numpy as np
import torch

from bayn_research.data.alpha34_equities import STOCKS
from bayn_research.data.alpha44 import filing_pivot, load_panel
from bayn_research.experiments.alpha44_protocol import BOOTSTRAP_SEED, COSTS, GROUPS, TEST_GROUPS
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
from bayn_research.experiments.alpha49_protocol import PHASES
from bayn_research.experiments.alpha49_worker import fold_metrics, native_reviews, price_shock
from bayn_research.experiments.alpha50_protocol import (
    CUDA_SCHEMA,
    EXPERIMENT,
    HYPOTHESIS,
    LABELS,
    PRICE_ONLY_INDICES,
    PRIMARY_INDEX,
    registration,
)
from bayn_research.models.alpha42_features import CADENCE, EMBARGO, PURGE, SEEDS, WARMUP
from bayn_research.models.alpha42_features import COSTS as FOLD_COSTS
from bayn_research.models.alpha49_tranches import Experts, constraint_audit
from bayn_research.models.alpha50_structure import targets
from bayn_research.playground.dev_pack import sha256_file
from bayn_research.validation.cpcv import generate_cpcv_splits
from bayn_research.validation.portfolio import OpeningReplay

STRATEGY = """\
from bayn_research.experiments.alpha50_worker import canonical_trials
TRIALS = canonical_trials()
"""
_builders = None


def full_review_paths(net, pooled):
    return {"family": net[:, 0].cpu().numpy(), "phase_pooled_family": pooled.cpu().numpy()}


@dataclass(frozen=True)
class Grid:
    experiment: str = EXPERIMENT
    labels: tuple[str, ...] = LABELS
    primary_index: int = PRIMARY_INDEX
    price_only: tuple[int, ...] = PRICE_ONLY_INDICES
    experts: Callable = Experts
    targets: Callable = targets
    audit: Callable = constraint_audit
    review_paths: Callable = full_review_paths
    shock: Callable = price_shock
    price_probe: str = "future_prices_and_spy"
    warmup: int = WARMUP
    comparison_start: int | None = None


DEFAULT_GRID = Grid()


class Builders:
    def __init__(self, panel, device, grid=DEFAULT_GRID):
        self.panel, self.device = panel, device
        self.grid = grid
        self.cache = {}
        self.reference = None
        self.phase_zero = native_reviews(len(panel.dates) - grid.warmup, device)[0].cpu().numpy()

    def build(self, index, dates, symbols, bars, fit):
        warmup = self.grid.warmup
        if symbols != STOCKS or not np.array_equal(dates, self.panel.dates[warmup:]):
            raise ValueError(f"canonical review calendar or roster differs from {self.grid.experiment} admission")
        if self.reference is None:
            if self.panel.stocks[warmup:].tobytes() != bars.tobytes():
                raise ValueError(f"canonical bars differ from the admitted {self.grid.experiment} panel")
            self.reference = bars
        if bars is self.reference:
            daily = self.cache[fit.tobytes()]
        else:
            altered = replace(self.panel, stocks=np.concatenate((self.panel.stocks[:warmup], bars)))
            experts = self.grid.experts(altered, self.device)
            price, _ = experts.price(fit)
            daily = self.grid.targets(price, experts.quality(altered.quality), experts.risk).cpu().numpy()
        return daily[:, index], self.phase_zero


def canonical_trials():
    if _builders is None:
        raise RuntimeError("canonical ALPHA-50 builders require the initialized CUDA worker")
    return {label: partial(_builders.build, i) for i, label in enumerate(_builders.grid.labels)}


def prefix_evidence(reference, changed, pivot, *, price_only=PRICE_ONLY_INDICES):
    differences = (reference[pivot:] != changed[pivot:]).any(dim=-1)
    offsets = native_reviews(len(reference), reference.device)[:, pivot:]
    changed_phases = (differences.T[:, None] & offsets).any(dim=-1)
    hashes = [hashlib.sha256(path[:pivot].cpu().numpy().tobytes()).hexdigest() for path in (reference, changed)]
    return {
        "bitwise_prefix": same_bits(reference[:pivot], changed[:pivot]),
        "prefix_sha256": hashes,
        "native_paths_changed": int(changed_phases.sum().item()),
        "price_only_unchanged": not bool(changed_phases[list(price_only)].any()),
    }


def bootstrap_paths(net, pooled, baseline, sessions, grid=DEFAULT_GRID):
    family = torch.cat((pooled, net.flatten(0, 1)))
    return bootstrap(
        paired_growth(family, baseline),
        sessions,
        seed=BOOTSTRAP_SEED,
        primary=grid.primary_index,
        families={
            "phase_pooled_arms": slice(0, len(grid.labels)),
            "all_native_phases": slice(len(grid.labels), None),
        },
    )


def score(panel, builders, device, *, extra_filings=()):
    from bayn_research.kernels.opening_batch import replay_cuda

    grid = builders.grid
    warmup = grid.warmup
    count = len(grid.labels)
    build_targets = grid.targets
    dates = panel.dates[warmup:]
    tape = OpeningReplay(dates, panel.stocks[warmup:])
    replay = opening_inputs(tape, device)
    baseline = torch.as_tensor(panel.baseline[warmup:], device=device)
    pivot = filing_pivot(len(panel.dates), warmup=warmup)
    original, shocked = grid.experts(panel, device), grid.experts(grid.shock(panel, pivot), device)
    quality = original.quality(panel.quality)
    shocked_filings = original.quality(panel.shocked_quality)
    quality_under_price_shock = shocked.quality(panel.quality)
    reviews = native_reviews(len(dates), device).repeat(count, 1)
    fee_indices = [COSTS.index(bp) for bp in FOLD_COSTS]
    splits = generate_cpcv_splits(len(dates), GROUPS, TEST_GROUPS, PURGE, EMBARGO)
    arrays, folds, train, test = {}, [], [], []
    for split in (None, *splits):
        fit = np.full(len(dates), split is None, dtype=bool)
        if split is not None:
            fit[split.train_indices] = True
        price, fitting = original.price(fit)
        daily = build_targets(price, quality, original.risk)
        daily_cpu = builders.cache[fit.tobytes()] = daily.cpu().numpy()
        if split is None:
            checkpoint = {name: p.detach().cpu().numpy() for name, p in original.bank.model.named_parameters()}
        shocked_price, _ = shocked.price(fit)
        relative_pivot = pivot - warmup
        provenance = {
            "fitting": fitting,
            "constraints": grid.audit(daily, original.risk),
            "causality": {
                grid.price_probe: prefix_evidence(
                    daily,
                    build_targets(shocked_price, quality_under_price_shock, shocked.risk),
                    relative_pivot,
                    price_only=grid.price_only,
                ),
                "future_original_filings": prefix_evidence(
                    daily,
                    build_targets(price, shocked_filings, original.risk),
                    relative_pivot + 2,
                    price_only=grid.price_only,
                ),
            },
        }
        costs = COSTS if split is None else FOLD_COSTS
        paths = daily.movedim(1, 0).repeat_interleave(CADENCE, 0)
        native = replay_cuda(paths, reviews, *replay, costs)
        del paths
        net, turn, borrow, stale = (array.unflatten(0, (count, CADENCE)) for array in native)
        pooled = net.mean(dim=1)
        if split is None:
            extra_causality = []
            for extra_pivot, extra_quality in extra_filings:
                altered = grid.experts(grid.shock(panel, extra_pivot), device)
                alternate_price, _ = altered.price(fit)
                relative = extra_pivot - warmup
                extra_causality.append(
                    {
                        "pivot": str(panel.dates[extra_pivot]),
                        "causality": {
                            grid.price_probe: prefix_evidence(
                                daily,
                                build_targets(alternate_price, altered.quality(panel.quality), altered.risk),
                                relative,
                                price_only=grid.price_only,
                            ),
                            "future_original_filings": prefix_evidence(
                                daily,
                                build_targets(price, original.quality(extra_quality), original.risk),
                                relative + 2,
                                price_only=grid.price_only,
                            ),
                        },
                    }
                )
            parity = [
                replay_match(
                    tape,
                    (daily_cpu[:, i], builders.phase_zero),
                    (net[i, 0], turn[i, 0], borrow[i, 0]),
                    stale[i, 0],
                )
                for i in range(count)
            ]
            full = provenance | {
                "extra_causality": extra_causality,
                "replay_parity_max": {key: max(row[key] for row in parity) for key in parity[0]},
                "bootstrap": bootstrap_paths(
                    net[:, :, fee_indices], pooled[:, fee_indices], baseline, np.arange(len(dates)), grid
                ),
            }
            arrays.update(grid.review_paths(net, pooled))
            arrays.update(
                phase_full_sharpe=sharpe(net).cpu().numpy(),
                phase_full_fills=(turn > 0).sum(dim=-1).cpu().numpy(),
                phase_full_turnover=(252 * turn.mean(dim=-1)).cpu().numpy(),
                daily_turnover=turn[:, :, COSTS.index(0)].mean(dim=1).cpu().numpy(),
            )
            if grid.comparison_start is not None:
                matched = turn[grid.primary_index, :, :, grid.comparison_start - warmup :]
                arrays["matched_primary_turnover"] = (252 * matched.mean(dim=-1)).cpu().numpy()
        else:
            ix = split.test_indices
            folds.append(
                provenance
                | fold_metrics(net, turn, split, arrays)
                | {"bootstrap": bootstrap_paths(net[..., ix], pooled[..., ix], baseline[ix], ix, grid)}
            )
            train.append(sharpe(pooled[..., split.train_indices]).T.cpu().numpy())
            test.append(sharpe(pooled[..., ix]).T.cpu().numpy())
        where = "full review" if split is None else f"split {split.split_id + 1}/{len(splits)}"
        print(f"{grid.experiment} {where}: scored {count} arms x {CADENCE} native phases", flush=True)
    arrays.update(phase_pooled_train_sharpe=np.stack(train), phase_pooled_test_sharpe=np.stack(test))
    return (
        arrays,
        checkpoint,
        full
        | {
            "phases": PHASES,
            "review": [str(dates[0]), str(dates[-1])],
            "warmup": [str(panel.dates[0]), str(panel.dates[warmup - 1])],
            "causal_pivot": str(panel.dates[pivot]),
            "folds": folds,
            "complete_folds": all(row["complete"] for row in folds),
        },
    )


def run_study(root: Path, binding: dict, *, grid: Grid, hypothesis, schema, protocol):
    global _builders
    experiment = grid.experiment
    primary = grid.labels[grid.primary_index]
    if not torch.cuda.is_available() or not torch.version.cuda or torch.version.hip:
        raise RuntimeError(f"{experiment} requires NVIDIA CUDA; no CPU or ROCm fallback")
    if json.loads((root / "preregistration.json").read_bytes()) != protocol():
        raise ValueError(f"{experiment} worker preregistration mismatch")
    torch.use_deterministic_algorithms(True)
    torch.backends.cuda.matmul.allow_tf32 = False
    device = torch.device("cuda:0")
    panel = load_panel(root / "panel.npz", binding["panel_sha256"], warmup=grid.warmup)
    started = monotonic()
    print(f"{experiment} on {torch.cuda.get_device_name(0)}: admitted {len(panel.dates)} dev sessions", flush=True)
    _builders = Builders(panel, device, grid)
    try:
        arrays, checkpoint, study = score(panel, _builders, device)
        print(f"{experiment} running unchanged bayn-playground evaluate --defer-unquoted", flush=True)
        canonical_cli(
            root,
            panel,
            binding,
            warmup=grid.warmup,
            strategy_source=STRATEGY,
            selected=primary,
            experiment=experiment,
            hypothesis=hypothesis,
            cadence=CADENCE,
        )
    finally:
        _builders = None
    torch.cuda.synchronize()
    np.savez_compressed(root / "phases.npz", dates=panel.dates[grid.warmup :], arms=grid.labels, costs=COSTS, **arrays)
    np.savez_compressed(root / "checkpoint.npz", **checkpoint)
    write_json(
        root / "gpu.json",
        study
        | {
            "schema": schema,
            "binding": binding,
            "device": torch.cuda.get_device_name(0),
            "capability": torch.cuda.get_device_capability(0),
            "cuda": torch.version.cuda,
            "torch": torch.__version__,
            "workload_seconds": round(monotonic() - started, 3),
            "canonical_sha256": sha256_file(root / "canonical.json"),
            "arms": grid.labels,
            "primary": primary,
            "seeds": SEEDS,
            "crypto_observations": 0,
            "sealed_looks": 0,
            "authority_state": "OBSERVE",
        },
    )


def run(root: Path, binding: dict):
    run_study(root, binding, grid=Grid(), hypothesis=HYPOTHESIS, schema=CUDA_SCHEMA, protocol=registration)
