"""Train the ten CUDA policies, replay every native phase, and run the canonical oracle."""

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
from bayn_research.experiments.alpha49_protocol import (
    ARMS,
    BOOTSTRAP_FAMILIES,
    CUDA_SCHEMA,
    EXPERIMENT,
    HYPOTHESIS,
    LABELS,
    MIXES,
    PHASES,
    PRIMARY,
    PRIMARY_INDEX,
    registration,
)
from bayn_research.models.alpha42_features import CADENCE, EMBARGO, PURGE, SEEDS, WARMUP
from bayn_research.models.alpha42_features import COSTS as FOLD_COSTS
from bayn_research.models.alpha49_tranches import Experts, constraint_audit, targets
from bayn_research.playground.dev_pack import sha256_file
from bayn_research.validation.cpcv import compute_pbo, generate_cpcv_splits
from bayn_research.validation.portfolio import OpeningReplay, performance

STRATEGY = """\
from bayn_research.experiments.alpha49_worker import canonical_trials
TRIALS = canonical_trials()
"""
_builders = None


def native_reviews(length, device):
    days = torch.arange(length, device=device)
    return days[None] % CADENCE == days.new_tensor(PHASES)[:, None]


class Builders:
    def __init__(self, panel, device):
        self.panel, self.device = panel, device
        self.cache = {}
        self.reference = None
        self.phase_zero = native_reviews(len(panel.dates) - WARMUP, device)[0].cpu().numpy()

    def build(self, index, dates, symbols, bars, fit):
        if symbols != STOCKS or not np.array_equal(dates, self.panel.dates[WARMUP:]):
            raise ValueError("canonical review calendar or roster differs from the admitted ALPHA-49 panel")
        if self.reference is None:
            if self.panel.stocks[WARMUP:].tobytes() != bars.tobytes():
                raise ValueError("canonical bars differ from the admitted ALPHA-49 panel")
            self.reference = bars
        if bars is self.reference:
            daily = self.cache[fit.tobytes()]
        else:
            altered = replace(self.panel, stocks=np.concatenate((self.panel.stocks[:WARMUP], bars)))
            experts = Experts(altered, self.device)
            price, _ = experts.price(fit)
            daily = targets(price, experts.quality(altered.quality), experts.risk).cpu().numpy()
        return daily[:, index], self.phase_zero


def canonical_trials():
    if _builders is None:
        raise RuntimeError("canonical ALPHA-49 builders require the initialized CUDA worker")
    return {label: partial(_builders.build, i) for i, label in enumerate(LABELS)}


def price_shock(panel, pivot):
    rng = np.random.default_rng(491)
    stocks, spy = panel.stocks.copy(), panel.spy.copy()
    stocks[pivot:, :, [0, 1, 2, 3, 5]] *= rng.uniform(0.7, 1.3, (*stocks[pivot:].shape[:2], 1))
    spy[pivot:, :4] *= rng.uniform(0.8, 1.2, (len(spy) - pivot, 1))
    return replace(panel, stocks=stocks, spy=spy)


def prefix_evidence(reference, changed, pivot):
    differences = (reference[pivot:] != changed[pivot:]).any(dim=-1)
    offsets = native_reviews(len(reference), reference.device)[:, pivot:]
    changed_phases = (differences.T[:, None] & offsets).any(dim=-1)
    price_only = [i for i, arm in enumerate(ARMS) if MIXES[arm.mix][2] == 0]
    return {
        "bitwise_prefix": same_bits(reference[:pivot], changed[:pivot]),
        "native_paths_changed": int(changed_phases.sum().item()),
        "price_only_unchanged": not bool(changed_phases[price_only].any()),
    }


def bootstrapped(net, pool, baseline, sessions):
    family = torch.cat((pool, net.flatten(0, 1)))
    return bootstrap(
        paired_growth(family, baseline),
        sessions,
        seed=BOOTSTRAP_SEED,
        primary=PRIMARY_INDEX,
        families=BOOTSTRAP_FAMILIES,
    )


def fold_metrics(net, turn, split, arrays):
    row = {"split": split.split_id, "test_groups": split.test_groups}
    complete = True
    for name, indices in (("train", split.train_indices), ("test", split.test_indices)):
        sharpes = sharpe(net[..., indices])
        fills = (turn[..., indices] > 0).sum(dim=-1)
        arrays[f"fold_{split.split_id}_{name}"] = sharpes.cpu().numpy()
        arrays[f"fold_{split.split_id}_{name}_fills"] = fills.cpu().numpy().astype(np.int16)
        row[f"min_{name}_fills"] = int(fills.min().item())
        complete &= bool(sharpes.isfinite().all()) and row[f"min_{name}_fills"] > 0
    return row | {"complete": complete}


def score(panel, builders, device):
    from bayn_research.kernels.opening_batch import replay_cuda

    dates = panel.dates[WARMUP:]
    tape = OpeningReplay(dates, panel.stocks[WARMUP:])
    replay = opening_inputs(tape, device)
    baseline = torch.as_tensor(panel.baseline[WARMUP:], device=device)
    original = Experts(panel, device)
    pivot = filing_pivot(len(panel.dates), warmup=WARMUP)
    alternate = Experts(price_shock(panel, pivot), device)
    quality = original.quality(panel.quality)
    filings = original.quality(panel.shocked_quality)
    changed_quality = alternate.quality(panel.quality)
    reviews = native_reviews(len(dates), device).repeat(len(ARMS), 1)
    fee_indices = [COSTS.index(bp) for bp in FOLD_COSTS]
    splits = generate_cpcv_splits(len(dates), GROUPS, TEST_GROUPS, PURGE, EMBARGO)
    arrays, folds, train, test = {}, [], [], []
    for split in (None, *splits):
        fit = np.full(len(dates), split is None, dtype=bool)
        if split is not None:
            fit[split.train_indices] = True
        price, fitting = original.price(fit)
        daily = targets(price, quality, original.risk)
        builders.cache[fit.tobytes()] = daily.cpu().numpy()
        if split is None:
            checkpoint = {name: p.detach().cpu().numpy() for name, p in original.bank.model.named_parameters()}
        alt_price, _ = alternate.price(fit)
        prices = targets(alt_price, changed_quality, alternate.risk)
        accounting = targets(price, filings, original.risk)
        relative_pivot = pivot - WARMUP
        provenance = {
            "fitting": fitting,
            "constraints": constraint_audit(daily, original.risk),
            "causality": {
                "future_prices_and_spy": prefix_evidence(daily, prices, relative_pivot),
                "future_original_filings": prefix_evidence(daily, accounting, relative_pivot + 2),
            },
        }
        costs = COSTS if split is None else FOLD_COSTS
        paths = daily.movedim(1, 0).repeat_interleave(CADENCE, 0)
        net, turn, borrow, stale = replay_cuda(paths, reviews, *replay, costs)
        del paths
        net, turn, borrow, stale = (x.unflatten(0, (len(ARMS), CADENCE)) for x in (net, turn, borrow, stale))
        pool = net.mean(dim=1)
        if split is None:
            parity = [
                replay_match(
                    tape,
                    (builders.cache[fit.tobytes()][:, i], builders.phase_zero),
                    (net[i, 0], turn[i, 0], borrow[i, 0]),
                    stale[i, 0],
                )
                for i in range(len(ARMS))
            ]
            full = provenance | {
                "replay_parity_max": {key: max(p[key] for p in parity) for key in parity[0]},
                "bootstrap": bootstrapped(
                    net[:, :, fee_indices], pool[:, fee_indices], baseline, np.arange(len(dates))
                ),
            }
            arrays.update(
                family=net[:, 0].cpu().numpy(),
                phase_pooled_family=pool.cpu().numpy(),
                phase_full_sharpe=sharpe(net).cpu().numpy(),
                phase_full_fills=(turn > 0).sum(dim=-1).cpu().numpy(),
                phase_full_turnover=(252 * turn.mean(dim=-1)).cpu().numpy(),
                daily_turnover=turn[:, :, COSTS.index(0)].mean(dim=1).cpu().numpy(),
            )
        else:
            ix = split.test_indices
            folds.append(
                provenance
                | fold_metrics(net, turn, split, arrays)
                | {"bootstrap": bootstrapped(net[..., ix], pool[..., ix], baseline[ix], ix)}
            )
            train.append(sharpe(pool[..., split.train_indices]).T.cpu().numpy())
            test.append(sharpe(pool[..., ix]).T.cpu().numpy())
        where = "full tape" if split is None else f"fold {split.split_id + 1}/{len(splits)}"
        print(f"{EXPERIMENT} {where}: scored {len(ARMS)} arms x {CADENCE} native phases", flush=True)
    train, test = np.stack(train), np.stack(test)
    arrays["phase_pooled_train_sharpe"] = train
    arrays["phase_pooled_test_sharpe"] = test
    pbo = {
        str(bp): compute_pbo(train[:, i], test[:, i], LABELS).pbo
        if np.isfinite(train[:, i]).all() and np.isfinite(test[:, i]).all()
        else None
        for i, bp in enumerate(FOLD_COSTS)
    }
    return (
        arrays,
        checkpoint,
        full
        | {
            "phases": PHASES,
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
        raise RuntimeError("ALPHA-49 requires NVIDIA CUDA; no CPU or ROCm fallback")
    torch.use_deterministic_algorithms(True)
    torch.backends.cuda.matmul.allow_tf32 = False
    device = torch.device("cuda:0")
    if json.loads((root / "preregistration.json").read_bytes()) != registration():
        raise ValueError("ALPHA-49 worker preregistration mismatch")
    panel = load_panel(root / "panel.npz", binding["panel_sha256"], warmup=WARMUP)
    started = time.monotonic()
    print(f"{EXPERIMENT} on {torch.cuda.get_device_name(0)}: admitted {len(panel.dates)} dev sessions", flush=True)
    _builders = Builders(panel, device)
    try:
        arrays, checkpoint, study = score(panel, _builders, device)
        print(f"{EXPERIMENT} running unchanged bayn-playground evaluate --defer-unquoted", flush=True)
        canonical_cli(
            root,
            panel,
            binding,
            warmup=WARMUP,
            strategy_source=STRATEGY,
            selected=PRIMARY,
            experiment=EXPERIMENT,
            hypothesis=HYPOTHESIS,
            cadence=CADENCE,
        )
    finally:
        _builders = None
    canonical_path = root / "canonical.json"
    receipt = json.loads(canonical_path.read_bytes())
    for series, costs, surface in (
        (arrays["family"][PRIMARY_INDEX], COSTS, receipt["cost_surface"]),
        (
            arrays["phase_pooled_family"][PRIMARY_INDEX, [COSTS.index(bp) for bp in FOLD_COSTS]],
            FOLD_COSTS,
            receipt["stress"]["phase_average"]["cost_surface"],
        ),
    ):
        for bp, path in zip(costs, series, strict=True):
            for key, value in performance(path, 252).items():
                reference = surface[str(bp)][key]
                if value != reference and (
                    value is None
                    or reference is None
                    or not math.isclose(value, reference, rel_tol=1e-9, abs_tol=1e-11)
                ):
                    raise ValueError(f"CUDA and canonical replay disagree at {bp} bp: {key}")
    receipt.update(
        compute_target=f"google-colab-cuda: {torch.cuda.get_device_name(0)}",
        eligible_to_request_sealed=False,
        source_archive_manifest_sha256=binding["pack_sha256"],
    )
    write_json(canonical_path, receipt)
    torch.cuda.synchronize()
    np.savez_compressed(root / "phases.npz", dates=panel.dates[WARMUP:], arms=LABELS, costs=COSTS, **arrays)
    np.savez_compressed(root / "checkpoint.npz", **checkpoint)
    write_json(
        root / "gpu.json",
        study
        | {
            "schema": CUDA_SCHEMA,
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
