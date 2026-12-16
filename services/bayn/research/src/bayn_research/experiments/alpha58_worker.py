"""Train on NVIDIA CUDA and score the fixed ALPHA-58 grid and causal probes."""

import json
from dataclasses import replace
from functools import partial
from hashlib import sha256
from pathlib import Path
from time import monotonic

import numpy as np
import torch

from bayn_research.data.alpha44 import filing_pivot, load_panel
from bayn_research.experiments.alpha44_protocol import COSTS, GROUPS, TEST_GROUPS
from bayn_research.experiments.alpha44_worker import (
    canonical_cli,
    opening_inputs,
    replay_match,
    same_bits,
    sharpe,
    write_json,
)
from bayn_research.experiments.alpha49_protocol import PHASES
from bayn_research.experiments.alpha49_worker import fold_metrics, native_reviews, price_shock
from bayn_research.experiments.alpha50_protocol import LABELS, PRIMARY
from bayn_research.experiments.alpha50_worker import Builders, Grid, bootstrap_paths, prefix_evidence
from bayn_research.experiments.alpha58_protocol import (
    CUDA_SCHEMA,
    EXPERIMENT,
    HYPOTHESIS,
    PERFORMANCE_KEYS,
    compact_returns,
    probe_pivots,
    registration,
    write_phases,
)
from bayn_research.models.alpha42_features import CADENCE, EMBARGO, PURGE, SEEDS, WARMUP
from bayn_research.models.alpha42_features import COSTS as FOLD_COSTS
from bayn_research.models.alpha58_macro_orthogonal import MacroOrthogonalExperts, targets
from bayn_research.playground.dev_pack import sha256_file
from bayn_research.validation.cpcv import generate_cpcv_splits
from bayn_research.validation.portfolio import OpeningReplay, performance

GRID = Grid(experiment=EXPERIMENT, experts=MacroOrthogonalExperts, targets=targets)
STRATEGY = """\
from bayn_research.experiments.alpha58_worker import canonical_trials
TRIALS = canonical_trials()
"""
_builders = None


def canonical_trials():
    if _builders is None:
        raise RuntimeError("canonical ALPHA-58 builders require the initialized CUDA worker")
    return {label: partial(_builders.build, i) for i, label in enumerate(LABELS)}


def compact_review_paths(net, pooled):
    surface = [[performance(row, 252) for row in arm] for arm in pooled]
    return compact_returns(net, pooled) | {
        "pooled_performance": np.array(
            [[[row[key] for key in PERFORMANCE_KEYS] for row in arm] for arm in surface], dtype=np.float64
        ),
        "pooled_vol": pooled.std(axis=-1, ddof=1) * np.sqrt(252),
        "pooled_net_5bp_sha256": np.array([sha256(row.tobytes()).hexdigest() for row in pooled[:, COSTS.index(5)]]),
    }


def read_filing_probes(root, binding, panel):
    path = root / "filing-probes.npz"
    pivots = probe_pivots(len(panel.dates))
    if sha256_file(path) != binding["filing_probes_sha256"]:
        raise ValueError("ALPHA-58 filing probe digest mismatch")
    with np.load(path, allow_pickle=False) as archive:
        if archive.files != [str(pivot) for pivot in pivots]:
            raise ValueError("unexpected ALPHA-58 filing probes")
        probes = tuple((pivot, archive[str(pivot)]) for pivot in pivots)
    for pivot, values in probes:
        if (
            values.shape != panel.quality.shape
            or values.dtype != np.float64
            or np.isinf(values).any()
            or values[: pivot + 2].tobytes() != panel.quality[: pivot + 2].tobytes()
            or np.array_equal(values, panel.quality, equal_nan=True)
        ):
            raise ValueError("filing probe must change only the suffix after the full-session wait")
    return probes


def macro_shock(panel, pivot):
    baseline = panel.baseline.copy()
    rng = np.random.default_rng(58)
    baseline[pivot:, 1] += rng.uniform(-0.05, 0.05, len(baseline) - pivot)
    return replace(panel, baseline=baseline)


class CausalProbe:
    def __init__(self, panel, experts, pivot, filings):
        self.pivot = pivot - WARMUP
        self.date = str(panel.dates[pivot])
        self.shocked = MacroOrthogonalExperts(price_shock(panel, pivot), experts.bank.device)
        self.price_quality = self.shocked.quality(panel.quality)
        self.filing_quality = experts.quality(filings)
        self.macro = experts.shocked_macro_risk(macro_shock(panel, pivot))

    def evidence(self, daily, fit, price, quality, risk):
        price_alt, _ = self.shocked.price(fit)
        piv = self.pivot

        def beta_prefix(changed):
            return {
                "beta_bitwise_prefix": same_bits(risk.macro[:piv], changed.macro[:piv]),
                "beta_suffix_changed": not same_bits(risk.macro[piv:], changed.macro[piv:]),
            }

        return {
            "pivot": self.date,
            "causality": {
                "future_prices_and_spy": prefix_evidence(
                    daily, targets(price_alt, self.price_quality, self.shocked.risk), piv
                )
                | beta_prefix(self.shocked.risk),
                "future_macro_v3": prefix_evidence(daily, targets(price, quality, self.macro), piv)
                | beta_prefix(self.macro),
                "future_original_filings": prefix_evidence(daily, targets(price, self.filing_quality, risk), piv + 2),
            },
        }


def score(panel, builders, device, extra_filings):
    from bayn_research.kernels.opening_batch import replay_cuda

    dates = panel.dates[WARMUP:]
    tape = OpeningReplay(dates, panel.stocks[WARMUP:])
    replay = opening_inputs(tape, device)
    baseline = torch.as_tensor(panel.baseline[WARMUP:], device=device)
    experts = MacroOrthogonalExperts(panel, device)
    quality = experts.quality(panel.quality)
    midpoint = filing_pivot(len(panel.dates), warmup=WARMUP)
    probe = CausalProbe(panel, experts, midpoint, panel.shocked_quality)
    reviews = native_reviews(len(dates), device).repeat(len(LABELS), 1)
    fee_indices = [COSTS.index(bp) for bp in FOLD_COSTS]
    splits = generate_cpcv_splits(len(dates), GROUPS, TEST_GROUPS, PURGE, EMBARGO)
    arrays, folds, train, test = {}, [], [], []
    for split in (None, *splits):
        fit = np.full(len(dates), split is None, dtype=bool)
        if split is not None:
            fit[split.train_indices] = True
        price, fitting = experts.price(fit)
        daily = targets(price, quality, experts.risk)
        daily_cpu = builders.cache[fit.tobytes()] = daily.cpu().numpy()
        provenance = {
            "fitting": fitting,
            "constraints": experts.risk.audit(daily),
            **probe.evidence(daily, fit, price, quality, experts.risk),
        }
        costs = COSTS if split is None else FOLD_COSTS
        native = replay_cuda(daily.movedim(1, 0).repeat_interleave(CADENCE, 0), reviews, *replay, costs)
        net, turn, borrow, stale = (array.unflatten(0, (len(LABELS), CADENCE)) for array in native)
        pooled = net.mean(dim=1)
        if split is None:
            checkpoint = {name: p.detach().cpu().numpy() for name, p in experts.bank.model.named_parameters()}
            parity = [
                replay_match(
                    tape, (daily_cpu[:, i], builders.phase_zero), (net[i, 0], turn[i, 0], borrow[i, 0]), stale[i, 0]
                )
                for i in range(len(LABELS))
            ]
            full = provenance | {
                "extra_causality": [
                    CausalProbe(panel, experts, pivot, filings).evidence(daily, fit, price, quality, experts.risk)
                    for pivot, filings in extra_filings
                ],
                "replay_parity_max": {key: max(row[key] for row in parity) for key in parity[0]},
                "bootstrap": bootstrap_paths(
                    net[:, :, fee_indices], pooled[:, fee_indices], baseline, np.arange(len(dates)), GRID
                ),
            }
            arrays.update(
                compact_review_paths(net.cpu().numpy(), pooled.cpu().numpy()),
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
                | {"bootstrap": bootstrap_paths(net[..., ix], pooled[..., ix], baseline[ix], ix, GRID)}
            )
            train.append(sharpe(pooled[..., split.train_indices]).T.cpu().numpy())
            test.append(sharpe(pooled[..., ix]).T.cpu().numpy())
        where = "full review" if split is None else f"split {split.split_id + 1}/{len(splits)}"
        print(f"{EXPERIMENT} {where}: scored {len(LABELS)} arms x {CADENCE} native phases", flush=True)
    arrays.update(phase_pooled_train_sharpe=np.stack(train), phase_pooled_test_sharpe=np.stack(test))
    return (
        arrays,
        checkpoint,
        full
        | {
            "phases": PHASES,
            "review": [str(dates[0]), str(dates[-1])],
            "warmup": [str(panel.dates[0]), str(panel.dates[WARMUP - 1])],
            "causal_pivot": str(panel.dates[midpoint]),
            "folds": folds,
            "complete_folds": all(row["complete"] for row in folds),
        },
    )


def run(root: Path, binding: dict):
    global _builders
    if not torch.cuda.is_available() or not torch.version.cuda or torch.version.hip:
        raise RuntimeError("ALPHA-58 requires NVIDIA CUDA; no CPU or ROCm fallback")
    if json.loads((root / "preregistration.json").read_bytes()) != registration():
        raise ValueError("ALPHA-58 worker preregistration mismatch")
    torch.use_deterministic_algorithms(True)
    torch.backends.cuda.matmul.allow_tf32 = False
    device = torch.device("cuda:0")
    panel = load_panel(root / "panel.npz", binding["panel_sha256"], warmup=WARMUP)
    probes = read_filing_probes(root, binding, panel)
    started = monotonic()
    print(f"{EXPERIMENT} on {torch.cuda.get_device_name(0)}: admitted {len(panel.dates)} dev sessions", flush=True)
    _builders = Builders(panel, device, GRID)
    try:
        arrays, checkpoint, study = score(panel, _builders, device, probes)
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
    write_phases(root / "phases.npz", panel.dates[WARMUP:], arrays)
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
            "workload_seconds": round(monotonic() - started, 3),
            "canonical_sha256": sha256_file(root / "canonical.json"),
            "arms": LABELS,
            "primary": PRIMARY,
            "seeds": SEEDS,
            "crypto_observations": 0,
            "sealed_looks": 0,
            "authority_state": "OBSERVE",
        },
    )
