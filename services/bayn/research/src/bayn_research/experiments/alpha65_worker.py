"""Run the registered ALPHA-65 fit, fold, phase and prefix grids on Colab CUDA."""

import json
import subprocess
from contextlib import contextmanager
from hashlib import sha256
from pathlib import Path
from statistics import median
from time import monotonic

import numpy as np
import torch

from bayn_research.experiments.alpha44_worker import opening_inputs, sharpe, write_json
from bayn_research.experiments.alpha49_worker import native_reviews
from bayn_research.experiments.alpha50_worker import Grid, bootstrap_paths
from bayn_research.experiments.alpha65_fit import (
    Inputs,
    Probe,
    control_paths,
    exact,
    model_digest,
    neural_paths,
    targets,
)
from bayn_research.experiments.alpha65_inputs import load_inputs
from bayn_research.experiments.alpha65_protocol import (
    CONTROL_TOLERANCE,
    COSTS,
    EXPERIMENT,
    GROUPS,
    LABELS,
    SCHEMA,
    TEST_GROUPS,
    registration,
)
from bayn_research.models.alpha42_features import CADENCE, EMBARGO, PURGE, SEEDS, WARMUP
from bayn_research.models.alpha58_macro_orthogonal import MacroOrthogonalExperts, MacroOrthogonalRisk
from bayn_research.models.alpha65_holding import continuous_holding
from bayn_research.validation.cpcv import generate_cpcv_splits
from bayn_research.validation.portfolio import OpeningReplay

ASSESS = (5, 10)
FEE5 = COSTS.index(5)
GRID = Grid(experiment=EXPERIMENT, labels=LABELS, primary_index=0, price_only=())


@contextmanager
def sampler(path):
    with path.open("w") as stream:
        monitor = subprocess.Popen(
            ["nvidia-smi", "--id=0", "--query-gpu=utilization.gpu", "--format=csv,noheader,nounits", "--loop=1"],
            stdout=stream,
            stderr=subprocess.PIPE,
        )
        try:
            yield
        finally:
            monitor.terminate()
            try:
                _, error = monitor.communicate(timeout=5)
            except subprocess.TimeoutExpired:
                monitor.kill()
                _, error = monitor.communicate()
            if monitor.returncode not in (0, -15):
                raise RuntimeError(f"nvidia-smi telemetry failed: {error.decode().strip()}")


def require_cuda():
    if not torch.cuda.is_available() or not torch.version.cuda or torch.version.hip:
        raise RuntimeError("ALPHA-65 requires NVIDIA CUDA; no CPU or ROCm training fallback")
    if not torch.cuda.is_bf16_supported(including_emulation=False):
        raise RuntimeError("ALPHA-65 requires hardware-native BF16 Tensor Cores")
    name = torch.cuda.get_device_name(0)
    if not any(model in name for model in ("H100", "Blackwell", "G4", "A100", "L4")):
        raise RuntimeError(f"unregistered accelerator: {name}")
    return torch.device("cuda:0")


@torch.no_grad()
def replay(data, weights, costs, *, lag=0):
    count, days = weights.shape[1], len(weights)
    net = weights.new_zeros((count, CADENCE, len(costs), days))
    turnover = torch.zeros_like(net)
    for phase in range(CADENCE):
        decisions = np.arange(WARMUP + phase, len(data.panel.dates), CADENCE)
        opens, filled = data.tape.execution_days(decisions, lag=lag)
        if len(opens) < 2:
            raise ValueError(f"phase {phase} has no executable review path")
        ends = np.r_[opens[1:], len(data.panel.dates)]
        marks, sessions, visible = data.tape.intervals(opens, ends, int((ends - opens).max()), weights.device)
        w = weights[decisions[filled] - WARMUP]
        for j, bp in enumerate(costs):
            path = continuous_holding(w, marks, bp / 10_000, **({"impact": 0.0} if bp == 0 else {}))
            net[:, phase, j].index_copy_(
                1, torch.as_tensor(sessions - WARMUP, device=w.device), path.daily.movedim(1, 0)[:, visible]
            )
            turnover[:, phase, j].index_copy_(1, torch.as_tensor(opens - WARMUP, device=w.device), path.turnover.T)
    if not bool((net.isfinite() & (net > -1)).all() & turnover.isfinite().all()):
        raise ValueError("invalid CUDA replay NAV")
    return net, turnover


def prefix(path, altered, probe):
    stop = probe.pivot - WARMUP
    actual, expected = altered[:stop], path[:stop]
    if not exact(actual, expected):
        raise ValueError(f"{probe.key}: rebuilt target changed before {probe.pivot}")
    changes = ((altered[stop:] != path[stop : len(altered)]).any(dim=-1)).sum(dim=0)
    if not bool((changes > 0).all()):
        raise ValueError(f"{probe.key}: inactive suffix for an arm at {probe.pivot}: {changes.tolist()}")
    return {
        "kind": probe.key,
        "unchanged_through": str(probe.inputs.panel.dates[probe.pivot - 1]),
        "prefix_sha256": sha256(actual.cpu().numpy().tobytes()).hexdigest(),
        "changed_targets_by_arm": changes.tolist(),
    }


def legacy_parity(panel, targets_, expected):
    from bayn_research.kernels.opening_batch import replay_cuda

    dates = panel.dates[WARMUP:]
    tape = OpeningReplay(dates, panel.stocks[WARMUP:])
    reviews = native_reviews(len(dates), targets_.device)
    paths, *_ = replay_cuda(
        targets_[:, 0].expand(CADENCE, -1, -1).contiguous(),
        reviews,
        *opening_inputs(tape, targets_.device),
        COSTS,
    )
    pooled = paths.mean(dim=0)
    reference = torch.as_tensor(expected, device=targets_.device)
    error = (pooled - reference).abs().max().item()
    if not 0 <= error <= CONTROL_TOLERANCE:
        raise ValueError(f"frozen ALPHA-58 original-economics daily parity exceeded tolerance: {error:.9g}")
    return {
        "maximum_daily_return_error": error,
        "original_sharpe_5bp": sharpe(reference[FEE5]).item(),
        "reconstructed_sharpe_5bp": sharpe(pooled[FEE5]).item(),
    }


def stress_replays(panel, data, w, reference, arrays):
    # This attribution selects the realized biggest contributor using the
    # retained opening oracle; it is an ex-post robustness stress, not a fit.
    tape = OpeningReplay(panel.dates[WARMUP:], panel.stocks[WARMUP:])
    phase = np.arange(len(w)) % CADENCE == 0
    risk = data.risk_at(slice(WARMUP, None))
    vol20 = torch.as_tensor(
        np.ascontiguousarray(
            np.lib.stride_tricks.sliding_window_view(data.risk.history.cpu().numpy()[:, -1], 20, axis=0).std(
                axis=-1, ddof=1
            )[WARMUP - 19 :]
        ),
        device=w.device,
    ).clamp_min(0.002)
    removed = torch.empty_like(w)
    ex_top = []
    for arm in range(len(LABELS)):
        contrib = tape.run(
            w[:, arm].cpu().numpy(),
            (5,),
            annual_borrow=0.005,
            long_only=None,
            rebalance_mask=phase,
            contribution_fee=5,
            defer_unquoted=True,
        ).gross_contributions
        name = int(contrib.sum(axis=0).argmax())
        eligible = risk.available.clone()
        eligible[:, name] = False
        limited = MacroOrthogonalRisk(eligible, risk.spy, risk.macro, risk.history, risk.diagonal, risk.sectors)
        removed[:, arm : arm + 1] = limited.size(w[:, arm : arm + 1])
        ex_top.append(name)
    inverse, _ = replay(data, risk.size(w / vol20[:, None]), ASSESS)
    top, _ = replay(data, removed, ASSESS)
    lagged, _ = replay(data, w, ASSESS, lag=1)
    for name, paths in {
        "phase_average": reference,
        "inverse_vol_20": inverse.mean(dim=1),
        "ex_top_1": top.mean(dim=1),
        "one_day_execution_lag": lagged.mean(dim=1),
    }.items():
        arrays[name] = paths.cpu().numpy()
    return ex_top


def evaluate(panel, etfs, filings, expected, target, device):
    data = Inputs.build(panel, etfs, device)
    original = MacroOrthogonalExperts(panel, device)
    middle = WARMUP + (len(panel.dates) - WARMUP) // 2
    filing_map = filings | {middle: panel.shocked_quality}
    probes = {p: tuple(Probe.build(data, etfs, p, changed, device)) for p, changed in filing_map.items()}
    dates = panel.dates[WARMUP:]
    baseline = torch.as_tensor(panel.baseline[WARMUP:], device=device)
    splits = generate_cpcv_splits(len(dates), GROUPS, TEST_GROUPS, PURGE, EMBARGO)
    initial, arrays, records = None, {}, []
    metrics, fit_sr, test_sr = [], [], []
    fee_ix = [COSTS.index(bp) for bp in ASSESS]
    for fold in (None, *splits):
        fit = np.full(len(dates), fold is None, dtype=bool)
        if fold is not None:
            fit[fold.train_indices] = True
        candidates = probes[middle] if fold is not None else tuple(p for group in probes.values() for p in group)
        pred, other, initial, refits, checkpoints, params = neural_paths(
            data, fit, candidates, initial, diagnostic=fold is None
        )
        control, control_other = control_paths(original, fit, candidates)
        aim, seeded, audit = targets(data, control, pred, seed_paths=True)
        evidence = [prefix(aim, targets(p.inputs, control_other[id(p)], other[id(p)]), p) for p in candidates]
        costs = COSTS if fold is None else ASSESS
        net, turn = replay(data, aim, costs)
        seed_net, seed_turn = replay(data, seeded.flatten(1, 2), ASSESS)
        pool = net.mean(dim=1)
        sampled = np.arange(len(dates)) if fold is None else fold.test_indices
        ix = fee_ix if fold is None else slice(None)
        row = {
            "split": None if fold is None else fold.split_id,
            "test_groups": [] if fold is None else list(fold.test_groups),
            "risk": audit,
            "prefix": evidence,
            "refits": refits,
            "checkpoint_sha256": [[model_digest(original.bank.model)], *checkpoints],
            "bootstrap": bootstrap_paths(
                net[:, :, ix][..., sampled], pool[:, ix][..., sampled], baseline[sampled], sampled, GRID
            ),
            "test_phase_min_executions": int((turn[..., sampled] > 0).sum(dim=-1).min().item()),
            "test_seed_phase_min_executions": int((seed_turn[..., sampled] > 0).sum(dim=-1).min().item()),
        }
        if fold is None:
            arrays.update(
                dates=dates,
                arms=np.asarray(LABELS),
                costs=np.asarray(COSTS),
                phase_returns=net.cpu().numpy(),
                formal_turnover=turn[:, :, 0].mean(dim=1).cpu().numpy(),
                matched_turnover=turn[:, :, FEE5].mean(dim=1).cpu().numpy(),
                seed_sharpe=sharpe(seed_net.mean(dim=1)).unflatten(0, (len(LABELS), len(SEEDS))).cpu().numpy(),
            )
            ex_top = stress_replays(panel, data, aim, pool[:, fee_ix], arrays)
            full = row | {"legacy_control": legacy_parity(panel, aim, expected), "ex_top": ex_top}
            torch.save(
                {"initial_small_first_seed": initial[0][0], "control_final": original.bank.model.state_dict()},
                target / "checkpoint.pt",
            )
        else:
            records.append(row)
            fit_sr.append(sharpe(pool[..., fold.train_indices]).T.cpu().numpy())
            test_sr.append(sharpe(pool[..., sampled]).T.cpu().numpy())
            metrics.append(sharpe(seed_net[..., sampled].mean(dim=1)).cpu().numpy())
        print(f"{EXPERIMENT}: {('full' if fold is None else f'fold {fold.split_id + 1}/20')} verified", flush=True)
    arrays |= {
        "fold_train_sharpe": np.asarray(fit_sr),
        "fold_test_sharpe": np.asarray(test_sr),
        "fold_seed_test_sharpe": np.asarray(metrics),
    }
    np.savez_compressed(target / "paths.npz", **arrays)
    return {"review": [str(dates[0]), str(dates[-1])], "full": full, "folds": records, "parameters": params}


def run(root: Path, binding: dict):
    device = require_cuda()
    if json.loads((root / "preregistration.json").read_bytes()) != registration():
        raise ValueError("ALPHA-65 worker preregistration mismatch")
    torch.use_deterministic_algorithms(True)
    torch.backends.cuda.matmul.allow_tf32 = False
    torch.backends.cudnn.allow_tf32 = False
    base, etfs, filings, expected = load_inputs(root, binding)
    print(f"{EXPERIMENT}: {torch.cuda.get_device_name(0)}, {len(base.dates)} admitted development sessions", flush=True)
    start, end = (torch.cuda.Event(enable_timing=True) for _ in range(2))
    wall = monotonic()
    with sampler(root / "gpu-utilization.csv"):
        start.record()
        stats = evaluate(base, etfs, filings, expected, root, device)
        end.record()
        end.synchronize()
    values = [int(line) for line in (root / "gpu-utilization.csv").read_text().splitlines() if line]
    if not values or not all(0 <= v <= 100 for v in values):
        raise ValueError("missing or invalid GPU device utilization")
    write_json(
        root / "gpu.json",
        stats
        | {
            "schema": SCHEMA,
            "arms": LABELS,
            "primary": LABELS[0],
            "seeds": SEEDS,
            "device": torch.cuda.get_device_name(0),
            "capability": torch.cuda.get_device_capability(0),
            "cuda": torch.version.cuda,
            "torch": str(torch.__version__),
            "training_dtype": "bfloat16",
            "replay_dtype": "float64",
            "cuda_event_minutes": start.elapsed_time(end) / 60_000,
            "workload_seconds": monotonic() - wall,
            "gpu_utilization_median": median(values),
            "gpu_utilization_samples": len(values),
            "binding": binding,
            "authority_state": "OBSERVE",
            "sealed_looks": 0,
            "crypto_observations": 0,
        },
    )
