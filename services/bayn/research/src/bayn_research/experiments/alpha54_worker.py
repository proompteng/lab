"""Fit the two price MLPs on CUDA and replay every ALPHA-54 path through ALPHA-50's engine."""

import json
from functools import partial
from pathlib import Path
from time import monotonic

import numpy as np
import torch

from bayn_research.data.alpha44 import load_panel
from bayn_research.experiments.alpha44_protocol import COSTS
from bayn_research.experiments.alpha44_worker import canonical_cli, write_json
from bayn_research.experiments.alpha50_worker import Builders, Grid, score
from bayn_research.experiments.alpha54_protocol import (
    COMPACT_COSTS,
    CUDA_SCHEMA,
    EXPERIMENT,
    HYPOTHESIS,
    LABELS,
    MIXES,
    PRICE_ONLY,
    PRIMARY,
    PRIMARY_INDEX,
    SEEDS,
    TAU_BP,
    WIDTH,
    compact_arrays,
    extra_pivots,
    registration,
)
from bayn_research.models.alpha42_cuda import CudaFitter, PolicyBank
from bayn_research.models.alpha42_features import CADENCE, WARMUP, Arm
from bayn_research.models.alpha49_tranches import Risk, standardize
from bayn_research.models.alpha50_structure import targets
from bayn_research.models.alpha54_sleeve4 import ANCHOR_NAMES, TAIL_NAMES, price_inputs
from bayn_research.playground.dev_pack import sha256_file
from bayn_research.validation.portfolio import performance

STRATEGY = """\
from bayn_research.experiments.alpha54_worker import canonical_trials
TRIALS = canonical_trials()
"""
_builders = None


def price_policy(device):
    tail_only = (True,) * len(TAIL_NAMES) + (False,) * len(ANCHOR_NAMES)
    return PolicyBank(
        None,
        device,
        arms=tuple(
            Arm(name, False, False, False, initial_tau_bp=TAU_BP, extra_cost_penalty=0)
            for name in ("TailLotteryExpert", "AnchorFipExpert")
        ),
        feature_masks=(tail_only, tuple(not flag for flag in tail_only)),
        seeds=SEEDS,
        width=WIDTH,
    )


def delta_score(values, available):
    values = values.transpose(1, 2)
    z = standardize(values, available[:, None])
    count = (values.isfinite() & available[:, None]).sum(dim=1)
    return torch.where(count > 0, z.sum(dim=1) / count.clamp_min(1), torch.nan)


class Experts:
    def __init__(self, panel, device):
        data = price_inputs(panel.stocks, panel.spy)
        bank = self.bank = CudaFitter(
            data, panel.stocks, panel.dates, device, model=price_policy(device), cadence=CADENCE
        )
        self.risk = Risk(
            bank.available[WARMUP:],
            torch.as_tensor(data.basis[WARMUP:], device=device),
            bank.history[WARMUP:].double(),
            bank.diagonal[WARMUP:].double(),
        )

    def price(self, fit):
        bank = self.bank
        scores, refits = [], 0
        for day, end, count in bank.evaluation_segments(fit):
            with torch.no_grad():
                scores.append(bank.model(bank.stock[day:end], bank.macro[day:end], bank.available[day:end]).double())
            refits += int(count > 0)
        return torch.cat(scores).unflatten(1, (2, len(SEEDS))), {
            "warmup_decisions": bank.last_initial_count,
            "last_warmup_decision_index": bank.last_warmup_decision,
            "refits_with_new_labels": refits,
            "final_tau_bp": (10_000 * bank.model.tau().detach().flatten()).reshape(2, len(SEEDS)).tolist(),
        }

    def quality(self, snapshots):
        return delta_score(torch.as_tensor(snapshots[WARMUP:], device=self.bank.device), self.risk.available)


GRID = Grid(EXPERIMENT, LABELS, PRIMARY_INDEX, PRICE_ONLY, Experts, partial(targets, mixes=tuple(MIXES.values())))


def canonical_trials():
    if _builders is None:
        raise RuntimeError("canonical ALPHA-54 builders require the initialized CUDA worker")
    return {label: partial(_builders.build, i) for i, label in enumerate(LABELS)}


def read_filing_probes(root, binding, panel):
    source = root / "filing-probes.npz"
    pivots = extra_pivots(len(panel.dates))
    if sha256_file(source) != binding["filing_probes_sha256"]:
        raise ValueError("ALPHA-54 filing probe digest mismatch")
    with np.load(source, allow_pickle=False) as archive:
        if archive.files != [str(pivot) for pivot in pivots]:
            raise ValueError("unexpected ALPHA-54 filing probes")
        probes = tuple((pivot, archive[str(pivot)]) for pivot in pivots)
    for pivot, values in probes:
        if (
            values.shape != panel.quality.shape
            or values.dtype != np.float64
            or np.isinf(values).any()
            or values[: pivot + 2].tobytes() != panel.quality[: pivot + 2].tobytes()
            or np.array_equal(values, panel.quality, equal_nan=True)
        ):
            raise ValueError("ALPHA-54 filing probe changed the admitted prefix or left the suffix unchanged")
    return probes


def run(root: Path, binding: dict):
    global _builders
    if not torch.cuda.is_available() or not torch.version.cuda or torch.version.hip:
        raise RuntimeError("ALPHA-54 requires NVIDIA CUDA; no CPU or ROCm fallback")
    if json.loads((root / "preregistration.json").read_bytes()) != registration():
        raise ValueError("ALPHA-54 worker preregistration mismatch")
    torch.use_deterministic_algorithms(True)
    torch.backends.cuda.matmul.allow_tf32 = False
    device = torch.device("cuda:0")
    panel = load_panel(root / "panel.npz", binding["panel_sha256"], warmup=WARMUP)
    started = monotonic()
    print(f"{EXPERIMENT} on {torch.cuda.get_device_name(0)}: admitted {len(panel.dates)} dev sessions", flush=True)
    _builders = Builders(panel, device, GRID)
    try:
        arrays, checkpoint, study = score(
            panel, _builders, device, extra_filings=read_filing_probes(root, binding, panel)
        )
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
    np.savez_compressed(
        root / "phases.npz", dates=panel.dates[WARMUP:], arms=LABELS, costs=COMPACT_COSTS, **compact_arrays(arrays)
    )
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
            "phase_pooled_development": {
                label: {str(bp): performance(net, 252) for bp, net in zip(COSTS, series, strict=True)}
                for label, series in zip(LABELS, arrays["phase_pooled_family"], strict=True)
            },
        },
    )
