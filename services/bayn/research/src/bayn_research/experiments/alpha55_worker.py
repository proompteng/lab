"""Score ALPHA-55 on CUDA and retain exact paths needed by the formal CLIs."""

import json
from hashlib import sha256
from pathlib import Path

import numpy as np
import torch

from bayn_research.experiments.alpha44_protocol import COSTS
from bayn_research.experiments.alpha44_worker import write_json
from bayn_research.experiments.alpha50_protocol import PRIMARY_INDEX
from bayn_research.experiments.alpha50_worker import Grid, run_study
from bayn_research.experiments.alpha55_protocol import (
    CUDA_SCHEMA,
    EXPERIMENT,
    HYPOTHESIS,
    PERFORMANCE_KEYS,
    registration,
)
from bayn_research.models.alpha55_beta_neutral import SectorCappedBetaNeutral, SectorCappedExperts, targets
from bayn_research.validation.portfolio import performance


def compact_review_paths(net, pooled):
    # Replay NAV is fee-dependent. Keep exact retained paths rather than inferring net returns from turnover.
    pooled = pooled.cpu().numpy()
    surface = [[performance(row, 252) for row in arm] for arm in pooled]
    return {
        "pooled_zero_fee": pooled[:, COSTS.index(0)],
        "pooled_primary": pooled[PRIMARY_INDEX],
        "phase_zero_primary": net[PRIMARY_INDEX, 0].cpu().numpy(),
        "pooled_performance": np.array(
            [[[row[key] for key in PERFORMANCE_KEYS] for row in arm] for arm in surface], dtype=np.float64
        ),
        "pooled_vol": pooled.std(axis=-1, ddof=1) * np.sqrt(252),
        "pooled_net_5bp_sha256": np.array([sha256(row.tobytes()).hexdigest() for row in pooled[:, COSTS.index(5)]]),
    }


def audit(daily, risk):
    return risk.audit(daily)


def projection_probe(device):
    # This small math oracle, not a training or replay fallback, exercises both repairs.
    x = torch.arange(48, dtype=torch.float64, device=device)
    sectors = torch.eye(6, dtype=torch.float64, device=device).repeat_interleave(8, dim=0)
    available = (x != 7)[None]
    beta = (1 + 0.3 * x.cos())[None]
    history = (0.004 * torch.sin(x + x[:, None] / 5))[None]
    diagonal = (0.01 + 0.0002 * x)[None]
    risk = SectorCappedBetaNeutral(available, beta, history, diagonal, sectors)
    sector_tilt = sectors @ x.new_tensor([20, 5, 2, -18, -6, -3])
    concentration = 220.0 * (x == 47)
    w = risk.size(torch.stack((x.sin() + sector_tilt, x.sin() + concentration))[None])
    if min(risk.audit(w)["mean_target_gross"]) < 0.99:
        raise ValueError("projection parity probe did not exercise a noncash repaired book")
    return w.cpu()


def run(root: Path, binding: dict):
    run_study(
        root,
        binding,
        grid=Grid(
            experiment=EXPERIMENT,
            experts=SectorCappedExperts,
            targets=targets,
            audit=audit,
            review_paths=compact_review_paths,
        ),
        hypothesis=HYPOTHESIS,
        schema=CUDA_SCHEMA,
        protocol=registration,
    )
    difference = float((projection_probe("cuda:0") - projection_probe("cpu")).abs().max().item())
    if not 0 <= difference <= 1e-10:
        raise ValueError(f"float64 CPU/CUDA projection parity error: {difference}")
    receipt = root / "gpu.json"
    write_json(receipt, json.loads(receipt.read_bytes()) | {"projection_parity_max": difference})
