"""Fit both CUDA expert banks and score every ALPHA-56 arm and native phase."""

import hashlib
import json
from functools import partial
from pathlib import Path
from time import monotonic

import numpy as np
import torch

from bayn_research.data.alpha56 import load_study
from bayn_research.experiments.alpha44_protocol import COSTS
from bayn_research.experiments.alpha44_worker import canonical_cli, write_json
from bayn_research.experiments.alpha50_worker import Builders, Grid, score
from bayn_research.experiments.alpha56_protocol import (
    CUDA_SCHEMA,
    EXPERIMENT,
    HYPOTHESIS,
    LABELS,
    MIXES,
    NEURAL_FEATURES,
    PRICE_ONLY,
    PRICE_PROBE,
    PRIMARY,
    PRIMARY_INDEX,
    REVIEW_START,
    SEEDS,
    TAU_BP,
    WIDTH,
    registration,
    write_phases,
)
from bayn_research.models.alpha42_cuda import CudaFitter, PolicyBank
from bayn_research.models.alpha42_features import CADENCE, Arm
from bayn_research.models.alpha49_tranches import Experts as Alpha49Experts
from bayn_research.models.alpha49_tranches import Risk
from bayn_research.models.alpha50_structure import targets
from bayn_research.models.alpha56_sleeve5 import price_etf_shock, qmj_score, stock_features
from bayn_research.playground.dev_pack import sha256_file
from bayn_research.validation.portfolio import performance

STRATEGY = """\
from bayn_research.experiments.alpha56_worker import canonical_trials
TRIALS = canonical_trials()
"""
_builders = None


def feature_masks():
    sizes = tuple(map(len, NEURAL_FEATURES.values()))
    return tuple(
        tuple(i == group for group, count in enumerate(sizes) for _ in range(count)) for i in range(len(sizes))
    )


class Experts(Alpha49Experts):
    """The same walk-forward Kelly fitter, with two disjoint input masks and no regime branch."""

    def __init__(self, panel, device):
        arms = tuple(Arm(name, False, False, False, TAU_BP, 0) for name in NEURAL_FEATURES)
        model = PolicyBank(None, device, arms=arms, feature_masks=feature_masks(), width=WIDTH, seeds=SEEDS)
        data = stock_features(panel.stocks, panel.etfs, panel.etf_symbols)
        self.bank = CudaFitter(data, panel.stocks, panel.dates, device, model=model, cadence=CADENCE)
        self.risk = Risk(
            self.bank.available[REVIEW_START:],
            torch.as_tensor(data.basis[REVIEW_START:], device=device),
            self.bank.history[REVIEW_START:].double(),
            self.bank.diagonal[REVIEW_START:].double(),
        )

    def quality(self, snapshots):
        values = qmj_score(snapshots[REVIEW_START:], self.bank.host_available[REVIEW_START:])
        return torch.as_tensor(values, device=self.bank.device)


GRID = Grid(
    EXPERIMENT,
    LABELS,
    PRIMARY_INDEX,
    PRICE_ONLY,
    Experts,
    partial(targets, mixes=tuple(MIXES.values())),
    shock=price_etf_shock,
    price_probe=PRICE_PROBE,
)


def canonical_trials():
    if _builders is None:
        raise RuntimeError("canonical ALPHA-56 builders require the initialized CUDA worker")
    return {label: partial(_builders.build, i) for i, label in enumerate(LABELS)}


def run(root: Path, binding: dict):
    global _builders
    if not torch.cuda.is_available() or not torch.version.cuda or torch.version.hip:
        raise RuntimeError("ALPHA-56 requires NVIDIA CUDA; no CPU or ROCm fallback")
    if json.loads((root / "preregistration.json").read_bytes()) != registration():
        raise ValueError("ALPHA-56 worker preregistration mismatch")
    torch.use_deterministic_algorithms(True)
    torch.backends.cuda.matmul.allow_tf32 = False
    device = torch.device("cuda:0")
    panel, filing_probes = load_study(root, binding, warmup=REVIEW_START)
    started = monotonic()
    print(
        f"{EXPERIMENT} on {torch.cuda.get_device_name(0)}: admitted {len(panel.dates)} development sessions", flush=True
    )
    _builders = Builders(panel, device, GRID)
    try:
        arrays, checkpoint, evidence = score(panel, _builders, device, extra_filings=filing_probes)
        print(f"{EXPERIMENT} running unchanged bayn-playground evaluate --defer-unquoted", flush=True)
        canonical_cli(
            root,
            panel,
            binding,
            warmup=REVIEW_START,
            strategy_source=STRATEGY,
            selected=PRIMARY,
            experiment=EXPERIMENT,
            hypothesis=HYPOTHESIS,
            cadence=CADENCE,
        )
    finally:
        _builders = None
    torch.cuda.synchronize()
    write_phases(root / "phases.npz", panel.dates[REVIEW_START:], arrays)
    np.savez_compressed(root / "checkpoint.npz", **checkpoint)
    write_json(
        root / "gpu.json",
        evidence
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
            "hidden_width": WIDTH,
            "crypto_observations": 0,
            "sealed_looks": 0,
            "authority_state": "OBSERVE",
            "phase_pooled_5bp_sha256": [
                hashlib.sha256(path.tobytes()).hexdigest() for path in arrays["phase_pooled_family"][:, COSTS.index(5)]
            ],
            "phase_pooled_development": {
                label: {str(bp): performance(net, 252) for bp, net in zip(COSTS, series, strict=True)}
                for label, series in zip(LABELS, arrays["phase_pooled_family"], strict=True)
            },
        },
    )
