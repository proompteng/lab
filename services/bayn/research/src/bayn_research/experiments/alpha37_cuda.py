"""Run ALPHA-37's fits, fresh canonical probes and statistical tests on one CUDA device."""

from __future__ import annotations

import hashlib
import json
import os
import sys
import zipfile
from dataclasses import replace
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

import numpy as np
import torch

from bayn_research.data.alpha37 import DEV_END, SESSIONS, STOCKS, load_panel
from bayn_research.experiments.alpha37_fit import Study, Timing, fit_sizes
from bayn_research.kernels.alpha37_bootstrap import multiplicity
from bayn_research.kernels.alpha37_opening_replay import opening_replay
from bayn_research.models.alpha37_sdf_gan_kelly import BORROW, EMBARGO, GRID, HYPOTHESIS, PRIMARY, PURGE, SEEDS
from bayn_research.playground import cli, evaluate
from bayn_research.playground.dev_pack import DevPack
from bayn_research.validation.cpcv import annualized_sharpe, generate_cpcv_splits
from bayn_research.validation.portfolio import OpeningReplay, performance

FEES = (0, 2, 5, 10, 15)
FOLD_FEES = (5, 10)
FIT_TARGET_SECONDS = 1500


def _sharpe(series: torch.Tensor) -> list[float | None]:
    std = series.std(dim=-1, correction=1)
    sr = (series.mean(dim=-1) / std) * (252**0.5)
    return [float(x) if np.isfinite(x) else None for x in sr.tolist()]


def _assert_sharpe(actual, expected, context: str) -> None:
    gpu, host = (np.asarray(value, dtype=float) for value in (actual, expected))
    if not np.allclose(gpu, host, rtol=1e-7, atol=5e-10, equal_nan=True):
        drift = np.abs(gpu - host)
        largest = float(np.max(drift[np.isfinite(drift)], initial=0))
        raise ValueError(f"{context}: CUDA/canonical Sharpe mismatch; maximum finite absolute delta {largest:.3g}")


def _budget(study: Study, masks: list[np.ndarray]) -> dict:
    original = fit_sizes(masks)
    # Three full-sample perturbations and one new world per fold. None uses the
    # unperturbed fit cache.
    probes = [size for mask in [masks[0]] * 3 + masks[1:] for size in fit_sizes([mask])]
    long = max(original)
    largest = np.flatnonzero(masks[0])[126 : 126 + long]
    sample_rows = [largest[:504], largest]
    timing = Timing()
    prior = study.timing
    study.timing = timing
    rates = {}
    predicted = 0.0
    try:
        for cad in (21, 63):
            for adv in (True, False):
                trial = next(t for t in GRID if t.cadence == cad and t.adversarial == adv)
                study.fit(largest[:504], trial, SEEDS[0], 1)
                observations = []
                for rows in sample_rows:
                    before = timing.cuda_seconds
                    study.fit(rows, trial, SEEDS[0], 3)
                    observations.append((timing.cuda_seconds - before) / 3)
                rates[trial.label] = observations
                sizes = original * 3 + (probes if trial.adversarial and trial.cadence == PRIMARY.cadence else [])
                rates_per_fit = np.interp(sizes, [504, long], observations)
                predicted += float(rates_per_fit.sum()) * len(SEEDS)
    finally:
        study.timing = prior
    return {
        "updates_per_fit": int(np.clip(round(FIT_TARGET_SECONDS / predicted), 2, 128)),
        "predicted_seconds_per_update_across_run": predicted,
        "timed_seconds_per_update": rates,
        "timing_rows": [504, long],
        "unique_original_fits_per_trial_seed": len(original),
        "fresh_probe_fits_per_primary_seed": len(probes),
    }


def _check_layout_prefix(panel, study: Study, device: torch.device) -> None:
    """Verify the observed source of prefix failure before the expensive fits."""
    pivot = len(panel.dates) // 2
    altered = panel.bars.copy(order="C")
    altered[pivot:, :, :4] *= 1.1
    probe = Study(replace(panel, bars=altered), device)
    for field in ("characteristics", "macro_windows", "beta", "variance", "eligible"):
        x, y = (getattr(item.state, field)[:pivot].contiguous().view(torch.uint8) for item in (study, probe))
        if not torch.equal(x, y):
            raise ValueError(f"CUDA layout prefix differed in {field} before {panel.dates[pivot]}")


def run(work: Path) -> None:
    if not torch.cuda.is_available() or torch.cuda.device_count() != 1:
        raise RuntimeError("ALPHA-37 requires one real Colab CUDA device and has no CPU mode")
    device = torch.device("cuda:0")
    props = torch.cuda.get_device_properties(device)
    if not any(name in props.name.upper() for name in ("H100", "RTX PRO 6000", "A100", "L4", "T4")):
        raise ValueError(f"unexpected ALPHA-37 GPU: {props.name}")
    torch.use_deterministic_algorithms(True)
    torch.set_float32_matmul_precision("highest")
    torch.backends.cudnn.allow_tf32 = False
    binding = json.loads((work / "binding.json").read_bytes())
    packet = work / "panel.npz"
    with packet.open("rb") as handle:
        digest = hashlib.file_digest(handle, "sha256").hexdigest()
    if digest != binding["panel_sha256"]:
        raise ValueError("CUDA study packet SHA-256 mismatch")
    panel = load_panel(packet)
    timing = Timing()
    study = Study(panel, device, timing)
    _check_layout_prefix(panel, study, device)
    n = len(panel.dates)
    folds = generate_cpcv_splits(n, k_test_groups=3, purge_sessions=PURGE, embargo_sessions=EMBARGO)
    masks = [np.ones(n, dtype=bool)]
    for f in folds:
        train = np.zeros(n, dtype=bool)
        train[f.train_indices] = True
        masks.append(train)
    fold_by_mask = {mask.tobytes(): fold for mask, fold in zip(masks[1:], folds, strict=True)}
    budget = _budget(study, masks)
    print(f"ALPHA-37 {props.name}, {n} sessions, {len(folds)} CPCV folds. Fit plan: {budget}", flush=True)
    full_returns, full_turnover, fold_stats, checkpoints = {}, {}, {}, {}
    reference_bars = None
    tape = OpeningReplay(panel.dates, panel.bars)
    replays, probes, max_replay_delta = 0, 0, 0.0

    def builder(trial):
        def build(dates, symbols, bars, train):
            nonlocal reference_bars, replays, probes, max_replay_delta
            if symbols != panel.symbols or not np.array_equal(dates, panel.dates):
                raise ValueError("canonical ALPHA-37 stock roster or calendar differs from the admitted packet")
            if reference_bars is None:
                np.testing.assert_array_equal(bars, panel.bars)
                reference_bars = bars
            original = bars is reference_bars
            active = study if original else Study(replace(panel, bars=bars), device, timing)
            targets, events = active.build(trial, train, budget["updates_per_fit"])
            w, m = targets.cpu().numpy(), events.cpu().numpy()
            if original:
                full = bool(train.all())
                fees = FEES if full else FOLD_FEES
                trial_returns = opening_replay(targets, events, tape, fees, BORROW)
                host = tape.run(w, fees, annual_borrow=BORROW, long_only=None, rebalance_mask=m, defer_unquoted=True)
                different = float(np.abs(trial_returns.cpu().numpy() - host.returns).max())
                max_replay_delta = max(max_replay_delta, different)
                np.testing.assert_allclose(trial_returns.cpu().numpy(), host.returns, rtol=0, atol=5e-12)
                if full:
                    full_returns[trial.label] = trial_returns
                    full_turnover[trial.label] = host.turnover[FEES.index(0)]
                    checkpoints[trial.label] = active.checkpoint(targets)
                else:
                    fold = fold_by_mask[train.tobytes()]
                    test_sharpe = _sharpe(trial_returns[:, fold.test_indices])
                    _assert_sharpe(
                        test_sharpe,
                        [annualized_sharpe(returns[fold.test_indices]) for returns in host.returns],
                        f"{trial.label} fold {fold.split_id}",
                    )
                    fold_stats.setdefault(trial.label, {})[fold.split_id] = {
                        "train_sharpe": _sharpe(trial_returns[:, fold.train_indices]),
                        "test_sharpe": test_sharpe,
                        "active_test_sessions": int((trial_returns[0, fold.test_indices] != 0).sum().item()),
                    }
                replays += 1
            else:
                probes += 1
            if timing.cuda_seconds > 2700:
                raise TimeoutError("ALPHA-37 exceeded the preregistered 45-minute CUDA compute bound")
            print(
                f"{trial.label} replay {replays}/252, fresh prefix {probes}/23, "
                f"{timing.models} seed fits, {timing.cuda_seconds:.1f} CUDA fit seconds",
                flush=True,
            )
            return w, m

        return build

    source = Path(__file__).resolve()
    strategy_sha = hashlib.sha256(source.read_bytes()).hexdigest()
    builders = {trial.label: builder(trial) for trial in GRID}
    canonical_path = work / "canonical.json"
    pack = DevPack(work, binding["pack_sha256"], {"kind": "archive", "max_date": DEV_END})
    daily = {
        "equity_dates": panel.dates,
        "equity_symbols": np.asarray(panel.symbols),
        "equity_bars": panel.bars,
        "baseline": panel.baseline,
    }
    argv = [
        "bayn-playground",
        "evaluate",
        "--pack",
        str(work),
        "--strategy",
        str(source),
        "--selected",
        PRIMARY.label,
        "--experiment-id",
        "ALPHA-37",
        "--hypothesis",
        HYPOTHESIS,
        "--cpcv-test-groups",
        "3",
        "--defer-unquoted",
        "--symbols",
        *panel.symbols,
        "--output",
        str(canonical_path),
    ]
    # The command and all evaluator arithmetic are unchanged. Replace only
    # checkout/pack I/O: no crypto arrays or Git credentials leave Galactic.
    with (
        patch.object(sys, "argv", argv),
        patch.object(cli, "_pack", return_value=pack),
        patch.object(cli, "_load_strategy", return_value=(builders, strategy_sha)),
        patch.object(cli, "subprocess", SimpleNamespace(check_output=lambda *a, **kw: binding["commit"])),
        patch.object(evaluate, "load_daily", return_value=daily),
    ):
        cli.main()
    canonical = json.loads(canonical_path.read_bytes())
    if replays != len(GRID) * (1 + len(folds)) or probes != 23:
        raise ValueError(f"incomplete canonical ALPHA-37 run: {replays} paths and {probes} prefix probes")
    failed_prefixes = [row for row in canonical["causality"] if not row["bitwise_equal_prefix"]]
    if failed_prefixes or not canonical["dev_gates"]["causality"]:
        raise ValueError(f"{len(failed_prefixes)} canonical bitwise prefix failures: {failed_prefixes[:3]}")
    if study.max_eligible != STOCKS:
        raise ValueError("not all 138 stocks reached a causal eligible state")
    for index, fee in enumerate(FOLD_FEES):
        gpu = [result["test_sharpe"][index] for result in fold_stats[PRIMARY.label].values()]
        cpu = canonical["cpcv"][str(fee)]["selected_test_sharpe"]
        _assert_sharpe(gpu, cpu, f"canonical primary {fee} bp fold summary")

    before, after = torch.cuda.Event(enable_timing=True), torch.cuda.Event(enable_timing=True)
    before.record()
    family = torch.stack([full_returns[trial.label] for trial in GRID])
    bootstrap = multiplicity(
        family[:, [FEES.index(fee) for fee in FOLD_FEES]],
        torch.tensor(panel.baseline.mean(1), device=device),
        FOLD_FEES,
    )
    after.record()
    after.synchronize()
    bootstrap_seconds = before.elapsed_time(after) / 1000
    gpu_seconds = timing.cuda_seconds + bootstrap_seconds
    if not 1200 <= gpu_seconds <= 2700:
        raise ValueError(f"CUDA optimizer and bootstrap time {gpu_seconds:.2f} s outside the 20 to 45 minute band")
    report = {
        "schema": "bayn.alpha37.cuda.v1",
        "binding": binding,
        "sessions": SESSIONS,
        "stocks": STOCKS,
        "max_date": DEV_END,
        "sealed_looks": 0,
        "device_name": props.name,
        "vram_bytes": props.total_memory,
        "pytorch": torch.__version__,
        "cuda": torch.version.cuda,
        "peak_cuda_bytes": torch.cuda.max_memory_allocated(),
        "gpu_seconds": gpu_seconds,
        "optimizer_seconds": timing.cuda_seconds,
        "bootstrap_seconds": bootstrap_seconds,
        "budget": budget,
        "trained_models": timing.models,
        "optimizer_updates": timing.optimizer_updates,
        "gpu_replay_max_absolute_day_return_delta": max_replay_delta,
        "folds": len(folds),
        "prefix_probes": probes,
        "fold_stats": fold_stats,
        "trial_order": [trial.label for trial in GRID],
        "full_performance": {
            label: {str(fee): performance(row, 252) for fee, row in zip(FEES, value.cpu().numpy(), strict=True)}
            for label, value in full_returns.items()
        },
        "target_risk_maxima": study.max_risk,
        "bootstrap": bootstrap,
        "canonical_sha256": hashlib.sha256(canonical_path.read_bytes()).hexdigest(),
        "checkpoints": {key: info for key, (_, info) in checkpoints.items()},
    }
    # Preserve the CUDA paths that passed day-by-day canonical replay parity.
    np.savez_compressed(
        work / "formal-returns.npz",
        zero_fee=family[:, FEES.index(0)].cpu().numpy(),
        daily_turnover=np.stack([full_turnover[trial.label] for trial in GRID]),
        primary=(full_returns[PRIMARY.label][[FEES.index(fee) for fee in FOLD_FEES]].cpu().numpy()),
    )
    with zipfile.ZipFile(work / "evidence.zip", "x", zipfile.ZIP_DEFLATED) as evidence:
        for name in ("canonical.json", "formal-returns.npz"):
            evidence.write(work / name, name)
        evidence.writestr("cuda.json", json.dumps(report, allow_nan=False, sort_keys=True))
        for label, (raw, _) in checkpoints.items():
            evidence.writestr(f"checkpoints/{label}.pt", raw)


if __name__ == "__main__":
    os.umask(0o077)
    run(Path(sys.argv[1]))
