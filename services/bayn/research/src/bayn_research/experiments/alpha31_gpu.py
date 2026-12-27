"""GPU sweep and CPU cross-check using the same fee-aware next-open ledger."""

from __future__ import annotations

import platform
import statistics
import time
from functools import partial

import numpy as np
import torch

from bayn_research.data.alpha31 import Alpha31Data
from bayn_research.data.etf_regime import ETFS, INTRADAY
from bayn_research.kernels.etf_vol_dispersion_ops import fold_sharpes, rth_variation
from bayn_research.models.alpha31_etf_vol_dispersion import (
    BORROW,
    FEES,
    PRIMARY,
    SECTOR_COLS,
    TRIALS,
    Paths,
    build_paths,
    regime,
)
from bayn_research.validation.cpcv import (
    annualized_sharpe,
    generate_cpcv_splits,
    pearson_corr,
)
from bayn_research.validation.portfolio import OpeningReplay, PortfolioPath


def folds(sessions: int):
    return generate_cpcv_splits(sessions, k_test_groups=3, purge_sessions=20, embargo_sessions=5)


def training_worlds(sessions: int) -> np.ndarray:
    masks = np.zeros((21, sessions), dtype=bool)
    masks[0] = True
    for mask, fold in zip(masks[1:], folds(sessions), strict=True):
        mask[fold.train_indices] = True
    return masks


def replay(tape: OpeningReplay, weights, mask, fees=FEES, *, units=False) -> PortfolioPath:
    return tape.run(
        weights,
        fees,
        annual_borrow=BORROW,
        long_only=None,
        rebalance_mask=mask,
        defer_unquoted=True,
        record_order_units=units,
    )


def _nullable(x):
    return np.where(np.isfinite(x), x, None).tolist()


def _paired_summary(path: PortfolioPath, baseline: np.ndarray, market: np.ndarray, jump: np.ndarray, shy: np.ndarray):
    equity_tail = market <= np.quantile(market, 0.05)
    prior_jump = np.r_[False, jump[:-1]]

    def excess(series, event):
        return float((series[event] - shy[event]).mean()) if event.any() else None

    return {
        str(bp): {
            "sharpe": annualized_sharpe(series),
            "rho_B0": pearson_corr(series, baseline[:, 0]) if series.std() > 0 else None,
            "rho_MacroV3": pearson_corr(series, baseline[:, 1]) if series.std() > 0 else None,
            "annual_turnover_traded_notional": float(path.turnover[i].mean() * 252),
            "log_growth_over_shy": float((np.log1p(series) - np.log1p(shy)).sum()),
            "mean_excess_on_spy_bottom_5pct": excess(series, equity_tail),
            "mean_excess_after_downside_jump": excess(series, prior_jump),
        }
        for i, (bp, series) in enumerate(zip(FEES, path.returns, strict=True))
    }


def _check_parity(first: np.ndarray, second: np.ndarray, *, atol: float, rtol: float) -> float:
    np.testing.assert_allclose(first, second, atol=atol, rtol=rtol, equal_nan=True)
    diff = np.abs(first[np.isfinite(first)] - second[np.isfinite(first)])
    return float(diff.max(initial=0))


def _timed_variation(returns: torch.Tensor) -> tuple[tuple, list[float]]:
    def synchronize():
        if returns.is_cuda:
            torch.cuda.synchronize(returns.device)

    for _ in range(2):
        rth_variation(returns)
    times = []
    for _ in range(5):
        synchronize()
        start = time.perf_counter()
        stats = rth_variation(returns)
        synchronize()
        times.append(time.perf_counter() - start)
    return tuple(stat.cpu().numpy() for stat in stats), times


def _fold_indices(splits, field: str, sessions: int) -> np.ndarray:
    rows = [getattr(split, field) for split in splits]
    return np.array([np.pad(row, (0, max(map(len, rows)) - len(row)), constant_values=sessions) for row in rows])


def _models(data: Alpha31Data, device: torch.device, train_mask: np.ndarray, *, omit: str | None = None) -> Paths:
    bars = torch.as_tensor(data.bars[..., 3].copy(), device=device)
    rth = torch.as_tensor(data.intraday, dtype=torch.float64, device=device)
    shadow = torch.as_tensor(data.shadow, device=device)
    train = torch.as_tensor(train_mask, device=device)
    return build_paths(bars, regime(rth, omit=omit), shadow, train, omit=omit)


def _prefix_orders(data: Alpha31Data, device: torch.device, paths: Paths, train: np.ndarray) -> list[dict]:
    original = OpeningReplay(data.dates, data.bars)
    executions = [replay(original, w, m, units=True) for w, m in zip(paths.weights[0], paths.masks[0], strict=True)]
    # Select three nonzero, post-warmup execution opens by order count, not performance.
    active = np.flatnonzero(
        (np.abs(executions[0].order_units).sum(axis=(0, 2)) > 1e-7) & (np.arange(len(data.dates)) > 300)
    )
    pivots = active[np.linspace(0, len(active) - 1, 3, dtype=int)] if len(active) else []
    if len(set(pivots)) != 3:
        raise ValueError("insufficient nonzero trade opens for prefix causality")
    rng = np.random.default_rng(31)
    receipt = []
    for pivot in pivots:
        bars = data.bars.copy()
        bars[pivot:] *= rng.uniform(0.5, 2, size=bars[pivot:].shape[:2])[..., None]
        bars[pivot, :, 0] = data.bars[pivot, :, 0]  # the order may know this open, never its close
        rth = data.intraday.copy()
        rth[pivot:] *= -2.5
        shadow = data.shadow.copy()
        shadow[pivot:, 0] *= -0.5
        shadow[pivot:, 2] *= 2
        altered = _models(Alpha31Data(data.dates, bars, data.baseline, rth, shadow), device, train)
        if (
            paths.weights[0, :, :pivot].tobytes() != altered.weights[0, :, :pivot].tobytes()
            or paths.masks[0, :, :pivot].tobytes() != altered.masks[0, :, :pivot].tobytes()
        ):
            raise ValueError("future bars, RTH returns or shadow outcomes changed target prefixes")
        changed_tape = OpeningReplay(data.dates, bars)
        changed_mark = False
        for w, m, ref in zip(altered.weights[0], altered.masks[0], executions, strict=True):
            candidate = replay(changed_tape, w, m, units=True)
            if ref.order_units[:, : pivot + 1].tobytes() != candidate.order_units[:, : pivot + 1].tobytes():
                raise ValueError("future shocks changed orders at or before the perturbed open")
            changed_mark |= not np.array_equal(ref.returns[:, pivot], candidate.returns[:, pivot])
        if not changed_mark:
            raise ValueError("prefix probe did not perturb an execution-session return")
        receipt.append({"execution_date": str(data.dates[pivot]), "bitwise_order_prefix": True, "mark_changed": True})
    return receipt


BOOTSTRAP_SEEDS = (31, 3101, 731)
BOOTSTRAP_BLOCKS = (5, 20)
BOOTSTRAP_DRAWS = 512


def stationary_indices(sessions: int, draws: int, block_length: int, seed: int) -> np.ndarray:
    """Circular stationary bootstrap with geometric block lengths and shared draw indices."""
    rng = np.random.default_rng(seed)
    steps = np.arange(sessions)[None, :]
    starts = rng.random((draws, sessions)) < 1 / block_length
    starts[:, 0] = True
    last_start = np.maximum.accumulate(np.where(starts, steps, 0), axis=1)
    anchors = rng.integers(0, sessions, size=(draws, sessions))
    return (np.take_along_axis(anchors, last_start, axis=1) + steps - last_start) % sessions


def bootstrap_robustness(paths: np.ndarray, baseline: np.ndarray, shy: np.ndarray, device: torch.device) -> dict:
    """Resample realized net paths jointly; not a refit or an exact shadow wealth replay."""
    net = torch.as_tensor(paths, device=device)
    static = torch.as_tensor(baseline.mean(axis=1), device=device)
    carry = torch.as_tensor(shy, device=device)
    sessions = paths.shape[-1]
    quantiles = net.new_tensor((0.025, 0.5, 0.975))

    def summarize(values: torch.Tensor) -> dict:
        return {
            "q025_median_q975": torch.quantile(values, quantiles, dim=-1).movedim(0, -1).cpu().tolist(),
            "positive_fraction": (values > 0).to(net.dtype).mean(dim=-1).cpu().tolist(),
        }

    configs = []
    for seed in BOOTSTRAP_SEEDS:
        for block_length in BOOTSTRAP_BLOCKS:
            indices = torch.as_tensor(stationary_indices(sessions, BOOTSTRAP_DRAWS, block_length, seed), device=device)
            sample, reference, cash = net[..., indices], static[indices], carry[indices]
            configs.append(
                {
                    "seed": seed,
                    "mean_block_sessions": block_length,
                    "net_sharpe": summarize(sample.mean(-1) * (252**0.5) / sample.std(-1, correction=1)),
                    "annualized_log_growth_over_shy": summarize((sample.log1p() - cash.log1p()).mean(-1) * 252),
                    "annualized_log_lift_vs_static_50_50": summarize(
                        ((0.75 * reference + 0.25 * sample).log1p() - reference.log1p()).mean(-1) * 252
                    ),
                }
            )
    return {"draws_per_config": BOOTSTRAP_DRAWS, "trial_order": list(TRIALS), "fee_bps": list(FEES), "configs": configs}


@torch.inference_mode()
def develop(data: Alpha31Data, device: torch.device) -> dict:
    torch.set_num_threads(4)
    start = time.perf_counter()
    n = len(data.dates)
    cpu = torch.device("cpu")
    train = training_worlds(n)
    cpu_variation, cpu_seconds = _timed_variation(torch.as_tensor(data.intraday, dtype=torch.float64))
    target_variation, device_seconds = _timed_variation(
        torch.as_tensor(data.intraday, dtype=torch.float64, device=device)
    )
    variation_delta = [
        _check_parity(a, b, atol=2e-11, rtol=1e-9) for a, b in zip(cpu_variation, target_variation, strict=True)
    ]
    models = _models(data, device, train)
    reference = _models(data, cpu, train) if device.type == "cuda" else models
    targets_delta = _check_parity(models.weights, reference.weights, atol=1e-10, rtol=1e-9)
    ridge_delta = _check_parity(models.ridge, reference.ridge, atol=1e-11, rtol=1e-9)
    beta_delta = _check_parity(models.market_beta, reference.market_beta, atol=1e-10, rtol=1e-9)
    if models.masks.tobytes() != reference.masks.tobytes():
        raise ValueError("CPU and CUDA rebalance dates differ")
    sector = models.weights[:, :2][..., SECTOR_COLS]
    dollar_error = float(np.abs(sector.sum(axis=-1)).max())
    beta_error = float(np.abs((sector * np.nan_to_num(models.market_beta.transpose(1, 0, 2))[:, None]).sum(-1)).max())
    if max(dollar_error, beta_error) > 1e-12:
        raise ValueError("sector weights are not dollar and beta neutral")

    tape = OpeningReplay(data.dates, data.bars)
    # Reuse exact per-open fees, quote deferral and borrow. Batch the CPCV metrics on CUDA.
    inputs = zip(models.weights.reshape(-1, *data.bars.shape[:2]), models.masks.reshape(-1, n), strict=True)
    results = [replay(tape, w, m) for w, m in inputs]
    paths = np.stack([r.returns for r in results]).reshape(len(train), len(TRIALS), len(FEES), n)
    padded = np.pad(paths[1:], ((0, 0), (0, 0), (0, 0), (0, 1)))
    split = folds(n)
    training = _fold_indices(split, "train_indices", n)
    testing = _fold_indices(split, "test_indices", n)
    scores = {}
    for name, indices in (("train", training), ("test", testing)):
        actual = fold_sharpes(torch.as_tensor(padded, device=device), torch.as_tensor(indices, device=device))
        expected = fold_sharpes(torch.from_numpy(padded), torch.from_numpy(indices))
        _check_parity(actual.cpu().numpy(), expected.numpy(), atol=1e-10, rtol=1e-9)
        scores[name] = _nullable(actual.cpu().numpy())

    def relative(symbol):
        prices = data.bars[:, ETFS.index(symbol), 3]
        return np.r_[0.0, prices[1:] / prices[:-1] - 1]

    spy, shy = relative("SPY"), relative("SHY")
    summarize = partial(_paired_summary, baseline=data.baseline, market=spy, jump=models.downside_jump, shy=shy)

    leave_out = {}
    for symbol in ETFS:
        # Removing a holding also removes the corresponding factor or SIP input, not the benchmark.
        paths_loo = _models(data, device, train[:1], omit=symbol)
        leave_out[symbol] = {
            key: summarize(replay(tape, paths_loo.weights[0, i], paths_loo.masks[0, i]))
            for key in PRIMARY
            for i in (TRIALS.index(key),)
        }

    reference_orders = _prefix_orders(data, cpu, reference, train[:1])
    device_orders = _prefix_orders(data, device, models, train[:1]) if device.type == "cuda" else None
    checkpoints = (252, n // 4, n // 2, 3 * n // 4, n - 2)
    return {
        "schema": "bayn.alpha31.gpu-checkpoint.v1",
        "device": torch.cuda.get_device_name(device) if device.type == "cuda" else "CPU reference",
        "device_type": device.type,
        "torch": torch.__version__,
        "cuda": torch.version.cuda if device.type == "cuda" else None,
        "cpu_arch": platform.machine(),
        "sessions": n,
        "first_date": str(data.dates[0]),
        "max_date": str(data.dates[-1]),
        "sealed_looks": 0,
        "cpcv_folds": len(split),
        "fee_bps": list(FEES),
        "trial_order": list(TRIALS),
        "intraday_return_counts": dict(zip(INTRADAY, cpu_variation[-1].sum(axis=0).tolist(), strict=True)),
        "downside_jump_sessions": int(models.downside_jump.sum()),
        "variation_cpu_seconds": cpu_seconds,
        "variation_device_seconds": device_seconds,
        "variation_device_speedup": statistics.median(cpu_seconds) / statistics.median(device_seconds),
        "max_abs_cpu_gpu_error": {
            "rth_variation_by_field": variation_delta,
            "targets": targets_delta,
            "ridge": ridge_delta,
            "beta": beta_delta,
        },
        "max_sector_target_error": {"dollar": dollar_error, "beta": beta_error},
        "cpcv_sharpes": scores,
        "causal_orders": {"cpu": reference_orders, "device": device_orders},
        "trials": {key: summarize(results[i]) for i, key in enumerate(TRIALS)},
        "leave_one_etf_out": leave_out,
        "stationary_bootstrap": bootstrap_robustness(paths[0], data.baseline, shy, device),
        "checkpoints": {
            "dates": data.dates[list(checkpoints)].tolist(),
            "targets": models.weights[0][:, checkpoints].tolist(),
            "ridge": models.ridge[list(checkpoints), 0].tolist(),
            "market_beta": _nullable(models.market_beta[list(checkpoints), 0]),
        },
        "sweep_wall_seconds": time.perf_counter() - start,
    }
