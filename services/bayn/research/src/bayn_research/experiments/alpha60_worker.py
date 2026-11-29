"""Run ALPHA-60 CUDA fitting, native replay, causal perturbations and canonical evaluation."""

import hashlib
import json
from dataclasses import replace
from functools import partial
from pathlib import Path
from time import monotonic

import numpy as np
import torch

from bayn_research.data.alpha34_equities import STOCKS
from bayn_research.experiments.alpha44_worker import (
    bootstrap,
    canonical_cli,
    opening_inputs,
    paired_growth,
    replay_match,
    sharpe,
    write_json,
)
from bayn_research.experiments.alpha49_worker import fold_metrics, native_reviews
from bayn_research.experiments.alpha50_worker import prefix_evidence
from bayn_research.experiments.alpha60_features import build
from bayn_research.experiments.alpha60_inputs import load_study, probe_days
from bayn_research.experiments.alpha60_protocol import (
    BLEND,
    BOOTSTRAP_SEED,
    CADENCE,
    COSTS,
    CUDA_SCHEMA,
    EMBARGO,
    EXPERIMENT,
    FOLD_FEES,
    GROUPS,
    HYPOTHESIS,
    LABELS,
    MODELS,
    PHASES,
    PRICE_ONLY,
    PRIMARY,
    PRIMARY_INDEX,
    PURGE,
    REPORT_COSTS,
    SEEDS,
    TEST_GROUPS,
    WARMUP,
    registration,
)
from bayn_research.experiments.alpha60_training import Probe, calibrate, fit_mask, fit_paths
from bayn_research.models.alpha49_tranches import overlap, standardize
from bayn_research.models.alpha56_sleeve5 import price_etf_shock
from bayn_research.playground.dev_pack import sha256_file
from bayn_research.playground.evaluate import _causality
from bayn_research.validation.cpcv import generate_cpcv_splits
from bayn_research.validation.portfolio import OpeningReplay, performance

STRATEGY = """\
from bayn_research.experiments.alpha60_worker import canonical_trials
TRIALS = canonical_trials()
"""
_builders = None


def joint_shock(panel, pivot):
    changed = price_etf_shock(panel, pivot)
    baseline = panel.baseline.copy()
    baseline[pivot:, 1] *= np.random.default_rng(600).uniform(0.75, 1.25, len(baseline) - pivot)
    return replace(changed, baseline=baseline)


def books(data, models, *, primary_only=False):
    size = len(next(iter(models.values())))
    part = slice(WARMUP, None)
    risk = data.risk.rows(part)
    padding = len(risk.available) - size
    raw = {name: torch.nn.functional.pad(path, (0, 0, 0, padding)) for name, path in models.items()}
    raw[BLEND] = 0.7 * standardize(raw["st_full"], risk.available) + 0.3 * standardize(
        data.quality[part], risk.available
    )
    zeros = torch.zeros_like(raw[BLEND])
    scores = torch.stack([standardize(raw.get(name, zeros), risk.available) for name in (*MODELS, BLEND)], dim=1)
    if not bool(scores.isfinite().all()):
        raise ValueError("non-finite ALPHA-60 scores")
    one = risk.size(scores.tanh())
    four = risk.size(overlap(one, 4))
    if primary_only:
        return four[:size, -1]
    return torch.stack((one[:size], four[:size]), dim=2).flatten(1, 2)


def prefix_canonical(dates, bars, mask, pivots):
    """Capture the canonical evaluator's exact shocks before computing its CUDA targets."""
    shocks = []
    empty = (np.zeros(bars.shape[:2]), np.ones(len(dates), dtype=bool))

    def capture(dates, symbols, altered, fit):
        shocks.append(altered)
        return empty

    _causality(capture, dates, STOCKS, bars, mask, empty, pivots)
    return shocks


class CanonicalBuilders:
    def __init__(self, panel, device):
        self.panel = panel
        self.reference = None
        self.cache = {}
        self.shocks = {}
        self.phase0 = native_reviews(len(panel.dates) - WARMUP, device)[0].cpu().numpy()

    def build(self, index, dates, symbols, bars, fit):
        if symbols != STOCKS or not np.array_equal(dates, self.panel.dates[WARMUP:]):
            raise ValueError("canonical ALPHA-60 calendar or roster changed")
        if self.reference is None:
            if bars.tobytes() != self.panel.stocks[WARMUP:].tobytes():
                raise ValueError("canonical ALPHA-60 bars differ from admitted bytes")
            self.reference = bars
        key = fit.tobytes()
        if bars is self.reference:
            daily = self.cache[key][:, index]
        else:
            if index != PRIMARY_INDEX:
                raise ValueError("unregistered canonical ALPHA-60 price probe")
            daily = self.shocks[(key, hashlib.sha256(bars.tobytes()).digest())]
        return daily, self.phase0


def canonical_trials():
    if _builders is None:
        raise RuntimeError("ALPHA-60 canonical evaluation requires verified CUDA targets")
    return {label: partial(_builders.build, index) for index, label in enumerate(LABELS)}


def fold_probes(panel, filing, mask, pivots, device):
    n = len(panel.dates)
    canonical = prefix_canonical(panel.dates[WARMUP:], panel.stocks[WARMUP:], mask, tuple(i - WARMUP for i in pivots))
    for day, bars in zip(pivots, canonical, strict=True):
        digest = hashlib.sha256(bars.tobytes()).digest()
        stock_only = replace(panel, stocks=np.concatenate((panel.stocks[:WARMUP], bars)))
        yield digest, Probe(f"canonical/{day}", build(stock_only, device), day, n, ("st_full",))
        yield None, Probe(f"price_etf/{day}", build(joint_shock(panel, day), device), day, min(day + 40, n), MODELS)
        filing_day = day if day in filing else probe_days(n)[1]
        yield (
            None,
            Probe(
                f"filing/{day}",
                build(replace(panel, quality=filing[filing_day]), device),
                filing_day + 2,
                min(filing_day + 66, n),
                MODELS,
            ),
        )


def reuse_bootstrap(net, pooled, baseline, dates):
    family = torch.cat((pooled, net.flatten(0, 1)))
    return bootstrap(
        paired_growth(family, baseline),
        dates,
        seed=BOOTSTRAP_SEED,
        primary=PRIMARY_INDEX,
        families={"phase_pooled_arms": slice(0, len(LABELS)), "all_native_phases": slice(len(LABELS), None)},
    )


def result_arrays(net, pooled, turn):
    others = [i for i in range(len(LABELS)) if i != PRIMARY_INDEX]
    return {
        "family_zero": pooled[:, COSTS.index(0)].cpu().numpy(),
        "arm_net_5_10": pooled[others][:, [COSTS.index(bp) for bp in FOLD_FEES]].cpu().numpy().astype("<f4"),
        "primary_pooled": pooled[PRIMARY_INDEX].cpu().numpy(),
        "primary_phase_zero": net[PRIMARY_INDEX, 0].cpu().numpy(),
        "phase_full_sharpe": sharpe(net).cpu().numpy(),
        "phase_full_fills": (turn > 0).sum(dim=-1).cpu().numpy().astype(np.int16),
        "phase_full_turnover": (252 * turn.mean(dim=-1)).cpu().numpy(),
    }


RETURN_FILES = ("family_zero", "arm_net_5_10", "primary_pooled", "primary_phase_zero")


def write_phases(path, dates, arrays):
    # The outer LZMA ZIP compresses float lanes much better than already-deflated arrays.
    for name in RETURN_FILES:
        arr = np.ascontiguousarray(arrays[name])
        arrays[name] = arr.view("u1").reshape(*arr.shape, arr.dtype.itemsize).swapaxes(-1, -2)
    np.savez(path, dates=dates, labels=LABELS, costs=COSTS, arm_daily_costs=REPORT_COSTS, **arrays)


def read_returns(paths):
    return {
        name: np.ascontiguousarray(paths[name].swapaxes(-1, -2)).view("<f4" if name == "arm_net_5_10" else "<f8")[
            ..., 0
        ]
        for name in RETURN_FILES
    }


def score(panel, filing, root, dtype, started):
    from bayn_research.kernels.opening_batch import replay_cuda

    device = torch.device("cuda:0")
    data = build(panel, device)
    dates = panel.dates[WARMUP:]
    tape = OpeningReplay(dates, panel.stocks[WARMUP:])
    replay = opening_inputs(tape, device)
    baseline = torch.as_tensor(panel.baseline[WARMUP:], device=device)
    reviews = native_reviews(len(dates), device).repeat(len(LABELS), 1)
    splits = generate_cpcv_splits(len(dates), GROUPS, TEST_GROUPS, PURGE, EMBARGO)
    full_fit = np.ones(len(dates), dtype=bool)
    epochs, calibration = calibrate(
        data, fit_mask(full_fit, extends_purge=False), dtype, started, splits=len(splits) + 1
    )
    fee_indices = [COSTS.index(bp) for bp in FOLD_FEES]

    arrays, fold_rows, train, test, probes = {}, [], [], [], []
    for split in (None, *splits):
        fit = full_fit if split is None else np.isin(np.arange(len(dates)), split.train_indices)
        withdraw = split is not None and split.test_groups[0] == 0
        scope = "review" if split is None else f"fold {split.split_id + 1}/{len(splits)}"
        pivots = (
            probe_days(len(panel.dates))
            if split is None
            else (WARMUP + split.test_indices[len(split.test_indices) // 2],)
        )
        plan = list(fold_probes(panel, filing, fit, pivots, device))
        scores, fitting = fit_paths(
            data,
            fit_mask(fit, extends_purge=withdraw),
            [p for _, p in plan],
            epochs=epochs,
            dtype=dtype,
            label=scope,
            started=started,
        )
        daily = books(data, scores["base"])
        _builders.cache[fit.tobytes()] = daily.cpu().numpy()
        constraints = data.risk.rows(slice(WARMUP, None)).audit(daily)
        for digest, probe in plan:
            changed = books(probe.data, scores[probe.name], primary_only=digest is not None)
            end = probe.pivot - WARMUP
            if digest is not None:
                _builders.shocks[(fit.tobytes(), digest)] = changed.cpu().numpy()
                continue
            evidence = prefix_evidence(daily[: len(changed)], changed, end, price_only=PRICE_ONLY)
            probes.append(
                {
                    "name": probe.name.split("/", 1)[0],
                    "fold": None if split is None else split.split_id,
                    "first_perturbed": str(panel.dates[probe.pivot]),
                    **evidence,
                }
            )
        del plan, scores

        costs = COSTS if split is None else FOLD_FEES
        weights = daily.movedim(1, 0).repeat_interleave(CADENCE, 0)
        values = replay_cuda(weights, reviews, *replay, costs)
        del weights
        net, turn, borrow, stale = (x.unflatten(0, (len(LABELS), CADENCE)) for x in values)
        pooled = net.mean(dim=1)
        detail = {"fitting": fitting, "constraints": constraints}
        if split is None:
            parity = [
                replay_match(
                    tape,
                    (_builders.cache[fit.tobytes()][:, i], _builders.phase0),
                    (net[i, 0], turn[i, 0], borrow[i, 0]),
                    stale[i, 0],
                )
                for i in range(len(LABELS))
            ]
            arrays.update(result_arrays(net, pooled, turn))
            full = detail | {
                "replay_parity_max": {key: max(row[key] for row in parity) for key in parity[0]},
                "bootstrap": reuse_bootstrap(
                    net[:, :, fee_indices], pooled[:, fee_indices], baseline, np.arange(len(dates))
                ),
                "phase_pooled_development": {
                    label: {str(bp): performance(path, 252) for bp, path in zip(COSTS, series, strict=True)}
                    for label, series in zip(LABELS, pooled.cpu().numpy(), strict=True)
                },
            }
        else:
            ix = split.test_indices
            native = fold_metrics(net, turn, split, {})
            fold_rows.append(
                detail | native | {"bootstrap": reuse_bootstrap(net[..., ix], pooled[..., ix], baseline[ix], ix)}
            )
            train.append(sharpe(pooled[..., split.train_indices]).T.cpu().numpy())
            test.append(sharpe(pooled[..., ix]).T.cpu().numpy())
        print(f"{EXPERIMENT} {scope}: replayed {len(LABELS)} arms x {CADENCE} native offsets", flush=True)
    arrays.update(train_sharpe=np.stack(train), test_sharpe=np.stack(test))
    write_phases(root / "phases.npz", dates, arrays)
    return full | {
        "folds": fold_rows,
        "complete_folds": all(row["complete"] for row in fold_rows),
        "causality": probes,
        "calibration": calibration,
        "epochs": epochs,
        "phases": PHASES,
        "training_cuda_seconds": full["fitting"]["training_cuda_seconds"]
        + sum(row["fitting"]["training_cuda_seconds"] for row in fold_rows),
        "causality_fit_cuda_seconds": full["fitting"]["causality_fit_cuda_seconds"]
        + sum(row["fitting"]["causality_fit_cuda_seconds"] for row in fold_rows),
    }


def run(root: Path, binding: dict):
    global _builders

    if not torch.cuda.is_available() or not torch.version.cuda or torch.version.hip:
        raise RuntimeError("ALPHA-60 requires NVIDIA CUDA; no CPU or ROCm fallback")
    capability = torch.cuda.get_device_capability(0)
    if capability < (7, 5):
        raise RuntimeError("ALPHA-60 requires Turing or newer NVIDIA CUDA")
    dtype = torch.bfloat16 if capability[0] >= 8 else torch.float16
    if dtype == torch.bfloat16 and not torch.cuda.is_bf16_supported(including_emulation=False):
        raise RuntimeError("selected device does not support native bfloat16")
    if json.loads((root / "preregistration.json").read_bytes()) != registration():
        raise ValueError("ALPHA-60 worker preregistration mismatch")
    torch.set_num_threads(2)
    torch.use_deterministic_algorithms(True)
    torch.backends.cuda.matmul.allow_tf32 = False
    panel, filing = load_study(root, binding)
    started = monotonic()
    print(f"{EXPERIMENT} {torch.cuda.get_device_name(0)} {dtype}: {len(panel.dates)} dev sessions", flush=True)
    _builders = CanonicalBuilders(panel, "cuda")
    try:
        result = score(panel, filing, root, dtype, started)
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
    torch.cuda.synchronize()
    write_json(
        root / "gpu.json",
        result
        | {
            "schema": CUDA_SCHEMA,
            "binding": binding,
            "device": torch.cuda.get_device_name(0),
            "capability": capability,
            "precision": str(dtype),
            "cuda": torch.version.cuda,
            "torch": torch.__version__,
            "seeds": SEEDS,
            "arms": LABELS,
            "primary": PRIMARY,
            "workload_seconds": round(monotonic() - started, 3),
            "canonical_sha256": sha256_file(root / "canonical.json"),
            "sealed_looks": 0,
            "crypto_observations": 0,
            "authority_state": "OBSERVE",
        },
    )
