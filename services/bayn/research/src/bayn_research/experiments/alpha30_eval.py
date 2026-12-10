"""Development scoring shared by the Colab and local ALPHA-30 runners."""

from __future__ import annotations

import hashlib
import json
import time
import zipfile
from dataclasses import replace
from pathlib import Path

import numpy as np

from bayn_research.experiments.alpha30_panel import Panel
from bayn_research.kernels.pead_ops import (
    FEES,
    HORIZONS,
    PRIMARY,
    SIGNALS,
    TRIALS,
    VARIANCE_CAP,
    decay_events,
    opening_batch,
    portfolio_targets,
    risk_weights,
    target_changes,
)
from bayn_research.validation.cpcv import (
    ANNUAL_SESSIONS,
    annualized_sharpe,
    compute_pbo,
    deflated_sharpe_ratio,
    generate_cpcv_splits,
    pearson_corr,
)
from bayn_research.validation.portfolio import OpeningReplay, performance

PURGE, EMBARGO, TEST_GROUPS = max(HORIZONS), 5, 3
SHOCK_SEED = 307
NULL_BLOCK, NULL_REPS, NULL_SEED = 21, 63, 30
ROBUSTNESS_SEEDS = (NULL_SEED, 31, 32)
BOOTSTRAP_REPS = 499
PARITY_ATOL = 2e-10
PHASES = 5
HYPOTHESIS = (
    "New 10-Q/10-K accounting surprises, confirmed by filing-date price reaction, "
    "add post-filing net log growth to a B0 + Macro V3 incumbent."
)
TRIAL_NAMES = tuple(t.name for t in TRIALS)
PRIMARY_INDEX = TRIALS.index(PRIMARY)


def tensor(array, device):
    import torch

    return torch.as_tensor(np.array(array, copy=True), device=device)


def membership(sectors, device):
    group_names, group_ids = np.unique(sectors, return_inverse=True)
    return group_names, tensor(np.eye(len(group_names))[group_ids], device)


def build(panel: Panel, device: str, trials=TRIALS):
    _, members = membership(panel.sectors, device)
    return portfolio_targets(
        tensor(panel.bars, device), tensor(panel.events, device), tensor(panel.codes, device), members, trials
    )


def opening_inputs(panel, device):
    tape = OpeningReplay(panel.dates, panel.bars)
    return tuple(tensor(x, device) for x in (tape.quoted, tape.overnight, tape.intraday, tape.days))


def _target_proof(targets, sigma, members):
    risk = (targets * sigma.nan_to_num(nan=0)).square()
    total = risk.sum(-1)
    share = risk.amax(-1) / total.clamp_min(1e-30)
    gross = targets.abs().sum(-1)
    proof = {
        "max_diagonal_variance_share": float(share.max()),
        "max_abs_sector_net": float((targets @ members).abs().max()),
        "max_abs_dollar_net": float(targets.sum(-1).abs().max()),
        "max_gross": float(gross.max()),
    }
    if (
        proof["max_diagonal_variance_share"] > VARIANCE_CAP + 1e-15
        or max(proof["max_abs_sector_net"], proof["max_abs_dollar_net"]) > 1e-12
        or proof["max_gross"] > 1 + 1e-12
        or not bool((gross > 0).any(-1).all())
    ):
        raise ValueError(f"Invalid or empty ALPHA-30 targets: {proof}")
    return proof


def _same_bits(lhs, rhs) -> bool:
    return lhs.cpu().contiguous().numpy().tobytes() == rhs.cpu().contiguous().numpy().tobytes()


def prefix_probes(panel: Panel, device: str) -> list[dict]:
    """Shock the execution day's close and all later prices and filings; compare pre-open orders."""
    rng = np.random.default_rng(SHOCK_SEED)
    bars, events = panel.bars, panel.events
    original, *_ = build(panel, device, (PRIMARY,))
    mask = target_changes(original)
    opens = tensor(bars[..., 0], device)
    reference = opening_batch(original, mask, *opening_inputs(panel, device), costs=(5,), opens=opens)
    pivots = np.flatnonzero(reference.filled[0].cpu().numpy())
    if len(pivots) < 4:
        raise ValueError("ALPHA-30 needs actual fills for the prefix probes")
    results = []
    for pivot in pivots[len(pivots) * np.arange(1, 4) // 4]:
        altered = bars.copy()
        altered[pivot + 1 :] *= rng.uniform(0.8, 1.2, (*bars[pivot + 1 :].shape[:2], 1))
        altered[pivot, :, 3] = (altered[pivot, :, 3] + altered[pivot, :, 1]) / 2
        revised = events.copy()
        revised[pivot:] *= -1
        shock = replace(panel, bars=altered, events=revised)
        targets, *_ = build(shock, device, (PRIMARY,))
        marks = target_changes(targets)
        replay = opening_batch(
            targets, marks, *opening_inputs(shock, device), costs=(5,), opens=tensor(altered[..., 0], device)
        )
        proof = {
            "first_perturbed_date": str(panel.dates[pivot]),
            "target_and_mask_bitwise": _same_bits(original[:, :pivot], targets[:, :pivot])
            and _same_bits(mask[:, :pivot], marks[:, :pivot]),
            "order_units_through_perturbed_open_bitwise": _same_bits(
                reference.order_units[:, :, : pivot + 1], replay.order_units[:, :, : pivot + 1]
            ),
            "non_vacuous": bool((reference.order_units[:, :, pivot] != 0).any())
            and not _same_bits(reference.returns[:, :, pivot:], replay.returns[:, :, pivot:]),
        }
        if not all(value for key, value in proof.items() if key != "first_perturbed_date"):
            raise ValueError(f"ALPHA-30 pre-open causality challenge failed: {proof}")
        results.append(proof)
    return results


def _sharpe(samples):
    from math import sqrt

    sigma = samples.std(dim=-1, correction=1)
    return (sqrt(ANNUAL_SESSIONS) * samples.mean(-1) / sigma).masked_fill(sigma <= 0, float("nan"))


def cpcv(returns, splits) -> dict:
    import torch

    def rows(attribute):
        return (
            torch.stack(
                [_sharpe(returns.index_select(-1, tensor(getattr(fold, attribute), returns.device))) for fold in splits]
            )
            .cpu()
            .numpy()
            .transpose(1, 0, 2)
        )

    train, test = rows("train_indices"), rows("test_indices")
    series = returns.cpu().numpy()
    daily_sr = _sharpe(returns).cpu().numpy() / ANNUAL_SESSIONS**0.5
    results = {}

    def report_sharpes(values):
        return [float(value) if np.isfinite(value) else None for value in values]

    for i, bp in enumerate(FEES):
        # As in the canonical evaluator, an all-cash slice has undefined Sharpe.
        # Do not promote its rank to zero or calculate PBO on a reduced trial set.
        complete = np.isfinite(train[i]).all(1) & np.isfinite(test[i]).all(1)
        pbo = compute_pbo(train[i], test[i], TRIAL_NAMES) if complete.all() else None
        results[str(bp)] = {
            "pbo": pbo.pbo if pbo is not None else None,
            "complete_split_count": int(complete.sum()),
            "selected_ranks": pbo.split_selections if pbo is not None else [],
            "trials": {
                trial: {
                    "dsr": deflated_sharpe_ratio(series[i, j], len(TRIALS), float(daily_sr[i].std(ddof=1)))[0],
                    "test_sharpe": report_sharpes(test[i, :, j]),
                    "train_sharpe": report_sharpes(train[i, :, j]),
                }
                for j, trial in enumerate(TRIAL_NAMES)
            },
        }
    return {"purge_sessions": PURGE, "embargo_sessions": EMBARGO, "splits": len(splits), "by_cost": results}


def block_permutations(sessions: int, seed: int):
    rng = np.random.default_rng(seed)
    blocks = np.arange(sessions // NULL_BLOCK * NULL_BLOCK).reshape(-1, NULL_BLOCK)
    tail = np.arange(blocks.size, sessions)
    for _ in range(NULL_REPS):
        yield np.r_[blocks[rng.permutation(len(blocks))].ravel(), tail]


def stationary_indices(sessions: int, seed: int, *, repetitions: int = BOOTSTRAP_REPS) -> np.ndarray:
    """Circular stationary-bootstrap indices with geometric block lengths of mean NULL_BLOCK."""
    rng = np.random.default_rng(seed)
    columns = np.arange(sessions)
    restart = rng.random((repetitions, sessions)) < 1 / NULL_BLOCK
    restart[:, 0] = True
    anchors = rng.integers(0, sessions, size=restart.shape)
    block_origins = np.maximum.accumulate(np.where(restart, columns, 0), axis=1)
    return (np.take_along_axis(anchors, block_origins, axis=1) + columns - block_origins) % sessions


def stationary_bootstrap(primary, baseline, *, repetitions: int = BOOTSTRAP_REPS) -> dict:
    import torch

    # Resample the paired paths, not each sleeve separately. This retains same-date
    # dependence in both the comparison and the fixed-allocation candidate mix.
    daily_lift = (0.75 * baseline + 0.25 * primary).log1p() - baseline.log1p()
    limits = torch.tensor([0.025, 0.975], dtype=primary.dtype, device=primary.device)
    by_seed = {}
    for seed in ROBUSTNESS_SEEDS:
        sample = tensor(stationary_indices(len(primary), seed, repetitions=repetitions), primary.device)
        sharpes = _sharpe(primary[sample])
        lift = daily_lift[sample].mean(-1) * (10_000 * ANNUAL_SESSIONS)
        good = sharpes.isfinite()
        by_seed[str(seed)] = {
            "sharpe_valid_draws": int(good.sum()),
            "sharpe_95pct": torch.quantile(sharpes[good], limits).tolist() if bool(good.any()) else None,
            "annual_log_lift_bp_95pct": torch.quantile(lift, limits).tolist(),
            "fraction_nonpositive_lift": float((lift <= 0).sum()) / repetitions,
        }
    return {
        "mean_block_sessions": NULL_BLOCK,
        "replications_per_seed": repetitions,
        "fixed_candidate_allocation": 0.25,
        "observed_annual_log_lift_bp": float(daily_lift.mean()) * (10_000 * ANNUAL_SESSIONS),
        "by_seed": by_seed,
    }


def _stress(pulses, sigma, decayed, equal, stocks, groups, marks, observed):
    leaveout = {}
    for idx, group in enumerate(groups):
        others = risk_weights(decayed.masked_fill(stocks[:, idx] != 0, 0), sigma, stocks, equal)
        stress = opening_batch(others, target_changes(others), *marks, costs=(5, 10))
        leaveout[str(group)] = {
            name: {str(fee): annualized_sharpe(stress.returns[i, c].cpu().numpy()) for c, fee in enumerate((5, 10))}
            for i, name in enumerate(TRIAL_NAMES)
        }

    # Move the whole cross-section together and retain the within-block sequence.
    # Rebuild decay, risk targets, fills, fees and borrow against the unchanged price tape.
    pulse = pulses[SIGNALS.index(PRIMARY.signal)]
    null_seeds = {}
    for seed in ROBUSTNESS_SEEDS:
        sampled = tensor(np.stack(list(block_permutations(len(pulse), seed))), pulse.device)
        null = []
        for indices in sampled.split(12):
            targets = risk_weights(decay_events(pulse[indices], PRIMARY.horizon), sigma, stocks, equal[PRIMARY_INDEX])
            stress = opening_batch(targets, target_changes(targets), *marks, costs=(5,))
            null.extend(_sharpe(stress.returns[:, 0]).cpu().tolist())
        if not np.isfinite(null).all():
            raise ValueError(f"degenerate Sharpe in the ALPHA-30 block permutation null (seed {seed})")
        null_seeds[str(seed)] = {
            "null_sharpe": null,
            "one_sided_p": (1 + sum(value >= observed for value in null)) / (1 + len(null)),
        }
    return {
        "leave_one_sector_out": leaveout,
        "block_permutation": {
            "trial": PRIMARY.name,
            "cost_bp": 5,
            "block": NULL_BLOCK,
            "replications_per_seed": NULL_REPS,
            "observed_sharpe": observed,
            "by_seed": null_seeds,
        },
    }


def _digest_tensor(tensor_value) -> str:
    return hashlib.sha256(tensor_value.cpu().contiguous().numpy().tobytes()).hexdigest()


def _benchmark(panel: Panel, device: str, repetitions: int):
    import torch

    def run():
        targets, pulses, sigma, decayed, equal = build(panel, device)
        mask = target_changes(targets)
        replay = opening_batch(targets, mask, *opening_inputs(panel, device))
        return targets, pulses, sigma, decayed, equal, mask, replay

    def sync():
        if device == "cuda":
            torch.cuda.synchronize()

    warm = run()
    sync()
    del warm
    times = []
    for _ in range(repetitions):
        start = time.perf_counter()
        result = run()
        sync()
        times.append(time.perf_counter() - start)
    return result, times


def score(panel: Panel, gpu_output: Path, *, repetitions: int = 3) -> dict:
    import torch

    if not torch.cuda.is_available() or repetitions < 1:
        raise ValueError("ALPHA-30 scoring needs the allocated live Colab CUDA runtime")
    torch.set_num_threads(4)
    torch.use_deterministic_algorithms(True)
    cpu, cpu_seconds = _benchmark(panel, "cpu", repetitions)
    torch.cuda.reset_peak_memory_stats()
    gpu, gpu_seconds = _benchmark(panel, "cuda", repetitions)
    targets, pulses, sigma, decayed, equal, mask, replay = gpu
    compare = {
        "targets": (targets.cpu(), cpu[0]),
        "daily_returns": (replay.returns.cpu(), cpu[-1].returns),
        "turnover": (replay.turnover.cpu(), cpu[-1].turnover),
        "borrow": (replay.borrow.cpu(), cpu[-1].borrow),
    }
    parity = {key: float((actual - expected).abs().max()) for key, (actual, expected) in compare.items()}
    exact_schedule = (
        torch.equal(mask.cpu(), cpu[-2])
        and torch.equal(replay.filled.cpu(), cpu[-1].filled)
        and torch.equal(replay.deferred.cpu(), cpu[-1].deferred)
    )
    if not exact_schedule or max(parity.values()) > PARITY_ATOL:
        raise ValueError(f"ALPHA-30 CPU/CUDA parity failed: {parity}, schedules equal: {exact_schedule}")
    sectors, members = membership(panel.sectors, "cuda")
    folds = generate_cpcv_splits(
        len(panel.dates), k_test_groups=TEST_GROUPS, purge_sessions=PURGE, embargo_sessions=EMBARGO
    )
    annual = replay.returns.cpu().numpy()
    base = panel.incumbents.mean(axis=1)
    primary_return = annual[PRIMARY_INDEX, FEES.index(5)]
    observed = annualized_sharpe(primary_return)
    if observed is None:
        raise ValueError("ALPHA-30 primary has no return variance")
    stress = _stress(pulses, sigma, decayed, equal, members, sectors, opening_inputs(panel, "cuda"), observed)
    stress["stationary_bootstrap"] = stationary_bootstrap(
        replay.returns[PRIMARY_INDEX, FEES.index(5)], tensor(base, "cuda")
    )
    probes = prefix_probes(panel, "cuda")
    summary = {
        "schema": "bayn.alpha30.gpu-study.v1",
        "dates": [str(panel.dates[0]), str(panel.dates[-1])],
        "symbols": panel.symbols.tolist(),
        "sealed_looks": 0,
        "primary": PRIMARY.name,
        "benchmark": {
            "device": torch.cuda.get_device_name(),
            "torch": torch.__version__,
            "cuda": torch.version.cuda,
            "cpu_threads": torch.get_num_threads(),
            "cpu_seconds": cpu_seconds,
            "gpu_seconds": gpu_seconds,
            "gpu_speedup": float(np.median(cpu_seconds) / np.median(gpu_seconds)),
            "peak_cuda_bytes": torch.cuda.max_memory_allocated(),
        },
        "parity": {"max_absolute": parity, "absolute_tolerance": PARITY_ATOL, "bitwise_schedules": exact_schedule},
        "risk": _target_proof(targets, sigma, members),
        "prefix_probes": probes,
        "cpcv": cpcv(replay.returns.permute(1, 0, 2), folds),
        "stress": stress,
        "fixed_25pct_annual_log_lift_bp": stress["stationary_bootstrap"]["observed_annual_log_lift_bp"],
        "trials": {
            name: {
                "cost_surface": {
                    str(bp): {
                        **performance(annual[i, k], ANNUAL_SESSIONS),
                        "turnover_one_way_annual": float(replay.turnover[i, k].mean()) * ANNUAL_SESSIONS / 2,
                    }
                    for k, bp in enumerate(FEES)
                },
                "rho_B0": pearson_corr(annual[i, FEES.index(5)], panel.incumbents[:, 0]),
                "rho_MacroV3": pearson_corr(annual[i, FEES.index(5)], panel.incumbents[:, 1]),
                "target_sha256": _digest_tensor(targets[i]),
                "deferred_opens": panel.dates[replay.deferred[i].cpu().numpy()].tolist(),
            }
            for i, name in enumerate(TRIAL_NAMES)
        },
    }
    # There are no fitted parameters. Keep exact returns for both downstream formal replays,
    # execution schedules and fold-end targets for audit instead of calling these model weights.
    rows = np.unique(np.r_[np.asarray([fold.test_indices[-1] for fold in folds]), len(panel.dates) - 1])
    with zipfile.ZipFile(gpu_output, "x", compression=zipfile.ZIP_DEFLATED) as output:
        output.writestr("study.json", json.dumps(summary, allow_nan=False, separators=(",", ":")))
        with output.open("checkpoints.npz", "w") as stream:
            # Write to a seekable temporary buffer; the outer ZIP handles compression.
            from io import BytesIO

            buffer = BytesIO()
            np.savez(
                buffer,
                dates=panel.dates,
                trial_ids=np.array(TRIAL_NAMES),
                gross=annual[:, 0],
                net5=annual[:, FEES.index(5)],
                filled=replay.filled.cpu().numpy(),
                deferred=replay.deferred.cpu().numpy(),
                rows=rows,
                targets=targets[:, rows].cpu().numpy(),
            )
            stream.write(buffer.getvalue())
    return summary
