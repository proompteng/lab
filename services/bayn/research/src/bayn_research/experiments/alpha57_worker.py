"""Run the preregistered ALPHA-57 trial grid, CUDA probes and canonical replay."""

import hashlib
import json
from functools import partial
from pathlib import Path
from time import monotonic

import numpy as np
import torch

from bayn_research.data.alpha34_equities import STOCKS
from bayn_research.data.alpha44 import filing_pivot, load_filing_probes, load_panel
from bayn_research.experiments.alpha44_protocol import COSTS
from bayn_research.experiments.alpha44_worker import canonical_cli, opening_inputs, same_bits, write_json
from bayn_research.experiments.alpha49_worker import native_reviews, price_shock
from bayn_research.experiments.alpha50_protocol import LABELS, PRIMARY, PRIMARY_INDEX
from bayn_research.experiments.alpha50_worker import Builders, Grid, score
from bayn_research.experiments.alpha54_protocol import ETFS
from bayn_research.experiments.alpha57_protocol import (
    CLUSTERS,
    CUDA_SCHEMA,
    EXPERIMENT,
    HORIZON,
    HYPOTHESIS,
    SEEDS,
    WARMUP,
    WIDTH,
    extra_pivots,
    registration,
)
from bayn_research.models.alpha42_features import CADENCE
from bayn_research.models.alpha42_features import COSTS as FOLD_COSTS
from bayn_research.models.alpha42_features import WARMUP as ALPHA50_WARMUP
from bayn_research.models.alpha49_tranches import Experts
from bayn_research.models.alpha50_structure import targets as alpha50_targets
from bayn_research.models.alpha57_precision import PrecisionExperts, precision_targets
from bayn_research.playground.dev_pack import sha256_file
from bayn_research.validation.portfolio import OpeningReplay, performance

STRATEGY = """\
from bayn_research.experiments.alpha57_worker import canonical_trials
TRIALS = canonical_trials()
"""
GRID = Grid(
    experiment=EXPERIMENT,
    experts=PrecisionExperts,
    targets=precision_targets,
    warmup=WARMUP,
    comparison_start=ALPHA50_WARMUP,
)
_builders = None


def compact_full_evidence(arrays):
    """Retain exact primary paths, all zero-fee arm paths, and sufficient statistics at 5/10 bp."""
    pooled = arrays["phase_pooled_family"]
    five = COSTS.index(5)
    selected = pooled[:, [COSTS.index(bp) for bp in FOLD_COSTS]]
    daily_sharpe = selected.mean(axis=-1) / selected.std(axis=-1, ddof=1)
    return {
        **{name: values for name, values in arrays.items() if name not in {"family", "phase_pooled_family"}},
        "pooled_zero_fee": pooled[:, COSTS.index(0)],
        "pooled_primary": pooled[PRIMARY_INDEX],
        "phase_zero_primary": arrays["family"][PRIMARY_INDEX],
        "pooled_5bp_digests": np.asarray([hashlib.sha256(path.tobytes()).hexdigest() for path in pooled[:, five]]),
        "pooled_daily_sharpe": daily_sharpe.T,
        "phase_full_fills": arrays["phase_full_fills"].astype(np.int16),
    }


def cluster_shares(book):
    gross = book.abs()
    total = gross.sum(dim=-1).clamp_min(1e-12)
    return {
        name: (gross[:, [STOCKS.index(s) for s in symbols]].sum(-1) / total).mean().item()
        for name, symbols in CLUSTERS.items()
    }


def reference_rebuild(panel, targets, device):
    from bayn_research.kernels.opening_batch import replay_cuda

    # The registered ALPHA-50 archive has returns, not weights. Compare this CUDA
    # reconstruction against its registered path before relying on its cluster shares.
    dates = panel.dates[ALPHA50_WARMUP:]
    previous = Experts(panel, device)
    price, _ = previous.price(np.ones(len(dates), dtype=bool))
    baseline = alpha50_targets(price, previous.quality(panel.quality), previous.risk)[:, PRIMARY_INDEX]
    native, *_ = replay_cuda(
        baseline[None].expand(CADENCE, -1, -1).contiguous(),
        native_reviews(len(dates), device),
        *opening_inputs(OpeningReplay(dates, panel.stocks[ALPHA50_WARMUP:]), device),
        (5,),
    )
    clusters = {
        "alpha50_rebuilt": cluster_shares(baseline),
        "alpha57": cluster_shares(torch.as_tensor(targets[ALPHA50_WARMUP - WARMUP :, PRIMARY_INDEX], device=device)),
    }
    return native[:, 0].mean(dim=0).cpu().numpy(), clusters


def covariance_probes(panel, device, pivots):
    factor = PrecisionExperts(panel, device).risk.factor
    results = []
    for pivot in pivots:
        changed = PrecisionExperts(price_shock(panel, pivot), device).risk.factor
        relative = pivot - WARMUP
        results.append(
            {
                "pivot": str(panel.dates[pivot]),
                "bitwise_prefix": same_bits(factor[:relative], changed[:relative]),
                "suffix_changed": not same_bits(factor[relative:], changed[relative:]),
            }
        )
    return results


def canonical_trials():
    if _builders is None:
        raise RuntimeError("canonical ALPHA-57 builders require the initialized CUDA worker")
    return {label: partial(_builders.build, i) for i, label in enumerate(LABELS)}


def run(root: Path, binding: dict):
    global _builders
    if not torch.cuda.is_available() or not torch.version.cuda or torch.version.hip:
        raise RuntimeError("ALPHA-57 requires NVIDIA CUDA; no CPU or ROCm fallback")
    if binding["etfs"] != list(ETFS) or json.loads((root / "preregistration.json").read_bytes()) != registration():
        raise ValueError("ALPHA-57 roster or preregistration mismatch")
    torch.use_deterministic_algorithms(True)
    torch.backends.cuda.matmul.allow_tf32 = False
    device = torch.device("cuda:0")
    panel = load_panel(root / "panel.npz", binding["panel_sha256"], warmup=WARMUP)
    dates = panel.dates[WARMUP:]
    pivots = extra_pivots(len(panel.dates))
    probes = load_filing_probes(root / "filing-probes.npz", binding["filing_probes_sha256"], panel, pivots)
    started = monotonic()
    print(f"{EXPERIMENT} on {torch.cuda.get_device_name(0)}: admitted {len(panel.dates)} dev sessions", flush=True)
    _builders = Builders(panel, device, GRID)
    try:
        arrays, checkpoint, study = score(panel, _builders, device, extra_filings=probes)
        full = _builders.cache[np.ones(len(dates), dtype=bool).tobytes()]
        arrays["rebuilt_alpha50_5bp"], clusters = reference_rebuild(panel, full, device)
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
    covariance = covariance_probes(
        panel, device, tuple(sorted((*pivots, filing_pivot(len(panel.dates), warmup=WARMUP))))
    )
    torch.cuda.synchronize()
    np.savez(root / "phases.npz", dates=dates, arms=LABELS, costs=COSTS, **compact_full_evidence(arrays))
    np.savez(root / "checkpoint.npz", **checkpoint)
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
            "width": WIDTH,
            "horizon": HORIZON,
            "covariance_probes": covariance,
            "matched_cluster_gross_share": clusters,
            "arm_metrics": {
                label: {str(bp): performance(paths[i], 252) for i, bp in enumerate(COSTS)}
                for label, paths in zip(LABELS, arrays["phase_pooled_family"], strict=True)
            },
            "crypto_observations": 0,
            "sealed_looks": 0,
            "authority_state": "OBSERVE",
        },
    )
