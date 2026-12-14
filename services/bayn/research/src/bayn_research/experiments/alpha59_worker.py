"""Compute ALPHA-59's native paths and unchanged canonical replay on live NVIDIA CUDA."""

import json
from dataclasses import astuple, replace
from pathlib import Path
from time import monotonic

import numpy as np
import torch

from bayn_research.data.alpha44 import load_panel
from bayn_research.experiments import alpha50_worker
from bayn_research.experiments.alpha44_protocol import COSTS
from bayn_research.experiments.alpha44_worker import canonical_cli, write_json
from bayn_research.experiments.alpha49_worker import price_shock as stock_spy_shock
from bayn_research.experiments.alpha50_protocol import LABELS, PRIMARY
from bayn_research.experiments.alpha55_worker import compact_review_paths
from bayn_research.experiments.alpha59_protocol import (
    CUDA_SCHEMA,
    EXPERIMENT,
    HYPOTHESIS,
    MARKET_SHA256,
    PANEL_SHA256,
    PRICE_PROBE,
    load_extras,
    registration,
)
from bayn_research.models.alpha42_features import CADENCE, SEEDS, WARMUP, WIDTH
from bayn_research.models.alpha55_beta_neutral import targets
from bayn_research.models.alpha59_etf_orthogonal import EtfOrthogonalExperts, MacroPanel
from bayn_research.playground.dev_pack import sha256_file


def price_shock(panel: MacroPanel, pivot: int) -> MacroPanel:
    changed = stock_spy_shock(panel, pivot)
    closes = panel.etf_closes.copy()
    closes[pivot:, 0] = changed.spy[pivot:, 3]
    rng = np.random.default_rng(59)
    closes[pivot:, 1:] *= rng.uniform(0.8, 1.2, size=closes[pivot:, 1:].shape)
    return replace(changed, etf_closes=closes)


GRID = alpha50_worker.Grid(
    experiment=EXPERIMENT,
    experts=EtfOrthogonalExperts,
    targets=targets,
    audit=lambda daily, risk: risk.audit(daily),
    review_paths=compact_review_paths,
    shock=price_shock,
    price_probe=PRICE_PROBE,
)


def run(root: Path, binding: dict):
    if not torch.cuda.is_available() or not torch.version.cuda or torch.version.hip:
        raise RuntimeError("ALPHA-59 requires live NVIDIA CUDA; no CPU or ROCm fallback")
    if (
        json.loads((root / "preregistration.json").read_bytes()) != registration()
        or binding["pack_sha256"] != MARKET_SHA256
        or binding["panel_sha256"] != PANEL_SHA256
    ):
        raise ValueError("ALPHA-59 preregistration or matched ALPHA-50 inputs differ from their pins")
    torch.use_deterministic_algorithms(True)
    torch.backends.cuda.matmul.allow_tf32 = False
    device = torch.device("cuda:0")
    base = load_panel(root / "panel.npz", PANEL_SHA256, warmup=WARMUP)
    etf_closes, filing_probes = load_extras(root, binding, base)
    panel = MacroPanel(*astuple(base), etf_closes)
    started = monotonic()
    print(f"{EXPERIMENT} on {torch.cuda.get_device_name(0)}: admitted {len(panel.dates)} dev sessions", flush=True)
    builders = alpha50_worker.Builders(panel, device, GRID)
    arrays, checkpoint, evidence = alpha50_worker.score(panel, builders, device, extra_filings=filing_probes)
    print(f"{EXPERIMENT} running unchanged bayn-playground evaluate --defer-unquoted", flush=True)
    alpha50_worker._builders = builders
    try:
        canonical_cli(
            root,
            panel,
            binding,
            warmup=WARMUP,
            strategy_source=alpha50_worker.STRATEGY,
            selected=PRIMARY,
            experiment=EXPERIMENT,
            hypothesis=HYPOTHESIS,
            cadence=CADENCE,
        )
    finally:
        alpha50_worker._builders = None
    torch.cuda.synchronize()
    np.savez_compressed(root / "phases.npz", dates=panel.dates[WARMUP:], arms=LABELS, costs=COSTS, **arrays)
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
        },
    )
