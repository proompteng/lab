"""Fixed-rank ALPHA-28 portfolios and matched PyTorch/Triton development scoring."""

from __future__ import annotations

import math
from dataclasses import dataclass
from itertools import product
from time import perf_counter

import numpy as np
import torch

from bayn_research.data.alpha28 import SIP_STOCKS, Panel
from bayn_research.validation.cpcv import generate_cpcv_splits
from bayn_research.validation.portfolio import OpeningReplay

COSTS = (0, 2, 5, 10, 15)
STRESS_COSTS = (5, 10)
NAME_CAP = 0.02
SHORT_BORROW = 0.005
MIN_DAILY_VOL = 0.005
SPACING = (21, 42)
FUNDAMENTAL_TRIALS = tuple(
    (f"{family}-R{3 * spacing}-{risk}", family, spacing, risk)
    for family, spacing, risk in product(("quality", "augmented"), SPACING, ("equal", "iv"))
)
TRIALS = (*(t[0] for t in FUNDAMENTAL_TRIALS), "sip-R21-iv", "fusion-R21-iv")
HYPOTHESIS = (
    "Filed-date quality, cash profitability, investment and net payout can diversify B0 and Macro V3, "
    "with or without a fixed SIP blend."
)


@dataclass(frozen=True)
class Aims:
    weights: torch.Tensor
    reviews: torch.Tensor


def _nanmean(values: torch.Tensor, dim: int, minimum: int = 1) -> torch.Tensor:
    valid = torch.isfinite(values)
    count = valid.sum(dim=dim)
    return torch.where(count >= minimum, torch.where(valid, values, 0.0).sum(dim=dim) / count, math.nan)


def trailing_mean(values: torch.Tensor, width: int) -> torch.Tensor:
    """Complete windows only. No prefix can depend on observations beyond its ending session."""
    return torch.cat((torch.full_like(values[: width - 1], math.nan), values.unfold(0, width, 1).mean(-1)))


def gk20(bars: torch.Tensor) -> torch.Tensor:
    o, high, low, close = bars[..., :4].unbind(-1)
    variance = (0.5 * (high / low).log().square() - (2 * math.log(2) - 1) * (close / o).log().square()).clamp_min(0)
    return trailing_mean(variance, 20).sqrt().clamp_min(MIN_DAILY_VOL)


def midrank(values: torch.Tensor) -> torch.Tensor:
    # Rank within each day's eligible cross-section and average exact ties. Rounding removes
    # numerically insignificant CPU/CUDA differences before a discrete rank decision.
    values = (values * 1e10).round() / 1e10
    valid = torch.isfinite(values)
    against = values.unsqueeze(-2)
    ref = values.unsqueeze(-1)
    less = (ref > against).sum(-1)
    same = (ref == against).sum(-1)
    return torch.where(valid, (less.to(values.dtype) + 0.5 * same) / valid.sum(-1, keepdim=True) - 0.5, math.nan)


def solve_shrunk_covariance(covariance: torch.Tensor, cross: torch.Tensor) -> torch.Tensor:
    # The 0.25 identity shrink makes the covariance strictly positive definite, so
    # elimination does not need pivoting. CUDA tensor operations also work on Turing,
    # where the installed torch.linalg.solve backend lacks a device kernel.
    n = covariance.shape[-1]
    system = torch.cat((covariance, cross), dim=-1)
    for k in range(n):
        row = system[:, k : k + 1] / system[:, k : k + 1, k : k + 1]
        column = system[:, :, k : k + 1].clone()
        column[:, k] = 0
        system.addcmul_(column, row, value=-1)
        system[:, k : k + 1] = row
    return system[:, :, n:]


def lead_lag(returns: torch.Tensor, window: int = 60) -> torch.Tensor:
    """Batched ALPHA-16 diffusion: demean, shrink on a trailing window, zero self edges, diffuse."""
    residuals = returns - _nanmean(returns, 1, 4).unsqueeze(-1)
    paths = residuals.unfold(0, window, 1).transpose(1, 2).contiguous()
    valid = torch.isfinite(paths).all(dim=1)
    paths = torch.where(valid[:, None, :], paths, 0.0)
    sigma = paths.std(dim=1, correction=1, keepdim=True)
    valid &= sigma.squeeze(1) > 1e-12
    z = (paths - paths.mean(dim=1, keepdim=True)) / torch.where(valid[:, None, :], sigma, 1.0)
    z = torch.where(valid[:, None, :], z, 0.0)
    identity = torch.eye(returns.shape[1], dtype=returns.dtype, device=returns.device)
    covariance = 0.75 * (z.transpose(1, 2) @ z) / (window - 1) + 0.25 * identity
    lags = (1, 2, 3)
    cross = sum((z[:, :-lag].transpose(1, 2) @ z[:, lag:]) / (lag * (window - lag - 1)) for lag in lags) / sum(
        1 / lag for lag in lags
    )
    solve = solve_shrunk_covariance if returns.is_cuda else torch.linalg.solve
    edges = solve(covariance, cross) * (1 - identity)
    indegree = edges.abs().sum(1)
    diffusion = (z[:, -1:, :] @ edges).squeeze(1) / indegree.clamp_min(1e-12)
    usable = valid & (valid.sum(1, keepdim=True) >= 4)
    return torch.cat((torch.full_like(returns[: window - 1], math.nan), torch.where(usable, diffusion, math.nan)))


def sip_factors(sip: torch.Tensor) -> torch.Tensor:
    levy, mid, daily, returns = sip.unbind(-1)
    rough = -(trailing_mean(mid, 20) / trailing_mean(daily, 20).clamp_min(1e-12)).sqrt()
    return torch.stack(
        (trailing_mean(levy, 20), trailing_mean(rough, 10), trailing_mean(-lead_lag(returns), 5)), dim=-1
    )


def signal_scores(factors: torch.Tensor, sectors: np.ndarray, *, fundamental: bool) -> torch.Tensor:
    scores = factors.new_full((*factors.shape[:2], 2 if fundamental else 1), math.nan)
    for sector in np.unique(sectors):
        cols = np.flatnonzero(sectors == sector).tolist()
        ranks = midrank(factors[:, cols].transpose(1, 2)).transpose(1, 2)
        if fundamental:
            quality = _nanmean(ranks[..., :4], -1, 2)
            augmented = _nanmean(ranks, -1)
            scores[:, cols] = torch.stack((quality, torch.where(torch.isfinite(quality), augmented, math.nan)), -1)
        else:
            scores[:, cols, 0] = _nanmean(ranks, -1, 3)
    return scores


def sector_book(scores: torch.Tensor, vol: torch.Tensor, sectors: np.ndarray, *, inverse: bool) -> torch.Tensor:
    """Spend at most 1 / roster per matched name. Missing quotes and caps can leave cash."""
    book = torch.zeros_like(scores)
    for sector in np.unique(sectors):
        cols = np.flatnonzero(sectors == sector).tolist()
        risk = vol[:, cols]
        eligible = torch.isfinite(risk)
        directions = midrank(torch.where(eligible, scores[:, cols], math.nan))
        longs, shorts = directions > 0, directions < 0
        budget = torch.minimum(longs.sum(1, keepdim=True), shorts.sum(1, keepdim=True)).to(scores.dtype) / len(sectors)
        basis = risk.reciprocal() if inverse else 1.0

        raw = torch.where(torch.stack((longs, shorts)), basis, 0.0).to(scores.dtype)
        buy, sell = (raw * budget / raw.sum(-1, keepdim=True).clamp_min(1e-12)).clamp_max(NAME_CAP)
        buy_sum, sell_sum = buy.sum(1, keepdim=True), sell.sum(1, keepdim=True)
        matched = torch.minimum(buy_sum, sell_sum)
        book[:, cols] = buy * (matched / buy_sum.clamp_min(1e-12)) - sell * (matched / sell_sum.clamp_min(1e-12))
    return book


def stagger(weights: torch.Tensor, spacing: int) -> torch.Tensor:
    result = weights.clone()
    for lag in (spacing, 2 * spacing):
        result[lag:] += weights[:-lag]
    return result / 3


def signals(
    panel: Panel, device: torch.device, *, ex_mstr: bool = False
) -> tuple[torch.Tensor, torch.Tensor, np.ndarray]:
    sip_cols = panel.sip_indices
    select = np.asarray(SIP_STOCKS) != "MSTR" if ex_mstr else np.full(len(SIP_STOCKS), True)
    stocks = torch.as_tensor(panel.accounting, device=device)
    sip = torch.as_tensor(panel.sip[:, select], device=device)
    return (
        signal_scores(stocks, panel.sectors[panel.stocks], fundamental=True),
        signal_scores(sip_factors(sip), panel.sectors[sip_cols[select]], fundamental=False)[..., 0],
        sip_cols[select],
    )


def build_aims(panel: Panel, bars: torch.Tensor, scored: tuple[torch.Tensor, torch.Tensor, np.ndarray]) -> Aims:
    vols = gk20(bars)
    stock_cols = np.flatnonzero(panel.stocks).tolist()
    accounting, sip, sip_cols_arr = scored
    sip_cols = sip_cols_arr.tolist()
    n = len(bars)
    weights = bars.new_zeros((len(TRIALS), n, len(panel.symbols)))
    reviews = torch.empty((len(TRIALS), n), dtype=torch.bool, device=bars.device)
    t = torch.arange(n, device=bars.device)
    sectors = panel.sectors[panel.stocks]
    books = {
        (family, risk): sector_book(accounting[..., i], vols[:, stock_cols], sectors, inverse=risk == "iv")
        for i, family in enumerate(("quality", "augmented"))
        for risk in ("equal", "iv")
    }
    for i, (_, family, spacing, risk) in enumerate(FUNDAMENTAL_TRIALS):
        weights[i, :, stock_cols] = stagger(books[family, risk], spacing)
        reviews[i] = t % spacing == 0
    weights[-2, :, sip_cols] = sector_book(sip, vols[:, sip_cols], panel.sectors[sip_cols], inverse=True)
    weights[-1, :, stock_cols] = 0.5 * stagger(books["augmented", "iv"], SPACING[0])
    weights[-1] += 0.5 * weights[-2]
    reviews[-2:] = t % SPACING[0] == 0
    return Aims(weights, reviews)


def cpu_replay(
    tape: OpeningReplay, aims: Aims, costs: tuple[int, ...]
) -> tuple[torch.Tensor, torch.Tensor, torch.Tensor, torch.Tensor]:
    paths = [
        tape.run(w, costs, annual_borrow=SHORT_BORROW, long_only=None, rebalance_mask=m, defer_unquoted=True)
        for w, m in zip(aims.weights.numpy(), aims.reviews.numpy(), strict=True)
    ]
    metrics = tuple(
        torch.from_numpy(np.stack([getattr(path, field) for path in paths]))
        for field in ("returns", "turnover", "borrow")
    )
    stale_counts = torch.from_numpy(np.stack([path.stale_holding_days.sum(-1) for path in paths]))
    return (*metrics, stale_counts)


def cuda_replayer(tape: OpeningReplay, device: torch.device):
    from bayn_research.kernels.opening_batch import replay_cuda

    fields = tuple(
        torch.as_tensor(value, device=device) for value in (tape.overnight, tape.intraday, tape.quoted, tape.days)
    )

    def replay(aims: Aims, costs: tuple[int, ...]):
        return replay_cuda(aims.weights, aims.reviews, *fields, costs)

    return replay


def sharpe_on_masks(paths: torch.Tensor, masks: torch.Tensor) -> torch.Tensor:
    count = masks.sum(-1)
    sums = paths @ masks.T
    ss = paths.square() @ masks.T
    variance = (ss - sums.square() / count) / (count - 1)
    return torch.where(variance > 0, (sums / count) / variance.sqrt() * math.sqrt(252), math.nan)


def fold_masks(sessions: int) -> np.ndarray:
    folds = generate_cpcv_splits(sessions, purge_sessions=20, embargo_sessions=5)
    masks = np.zeros((2, len(folds), sessions), dtype=np.float64)
    for i, fold in enumerate(folds):
        masks[0, i, fold.train_indices] = 1
        masks[1, i, fold.test_indices] = 1
    return masks


def select_trial(sharpe: np.ndarray) -> int:
    if sharpe.shape != (len(TRIALS), len(COSTS)) or not np.isfinite(sharpe).all():
        raise ValueError("ALPHA-28 selection requires executable metrics for every registered trial")
    return min(range(len(TRIALS)), key=lambda i: (-sharpe[i, 2], -sharpe[i, 3], TRIALS[i]))


def study(panel: Panel) -> tuple[dict, dict[str, np.ndarray]]:
    """Evaluate the complete fixed family, then GPU stress the locked selection and test MSTR exclusion."""
    import triton

    cuda, cpu = torch.device("cuda"), torch.device("cpu")
    if not torch.cuda.is_available():
        raise RuntimeError("ALPHA-28 requires a live CUDA runtime")
    torch.set_num_threads(2)
    tape = OpeningReplay(panel.dates, panel.bars)
    replay_gpu = cuda_replayer(tape, cuda)
    masks = fold_masks(len(panel.dates))
    bars = {device: torch.as_tensor(panel.bars, device=device) for device in (cpu, cuda)}
    mask_bank = {
        device: torch.as_tensor(
            np.vstack((np.ones(len(panel.dates)), masks.reshape(-1, len(panel.dates)))), device=device
        )
        for device in (cpu, cuda)
    }

    def sweep(device):
        aims = build_aims(panel, bars[device], signals(panel, device))
        output = replay_gpu(aims, COSTS) if device.type == "cuda" else cpu_replay(tape, aims, COSTS)
        sr = sharpe_on_masks(output[0], mask_bank[device])
        return aims, output, sr

    cpu_aims, cpu_path, cpu_sr = sweep(cpu)
    gpu_aims, path, sr = sweep(cuda)
    torch.testing.assert_close(cpu_aims.weights, gpu_aims.weights.cpu(), atol=1e-10, rtol=1e-9)
    for actual, expected in zip(path, cpu_path, strict=True):
        torch.testing.assert_close(actual.cpu(), expected, atol=1e-9, rtol=1e-9, check_dtype=False)
    torch.testing.assert_close(sr.cpu(), cpu_sr, atol=1e-8, rtol=1e-8, equal_nan=True)
    timings = {"cpu": [], "cuda": []}
    for _ in range(3):
        for device in (cpu, cuda):
            start = perf_counter()
            sweep(device)
            if device.type == "cuda":
                torch.cuda.synchronize()
            timings[device.type].append(perf_counter() - start)
    timing_medians = {device: float(np.median(samples)) for device, samples in timings.items()}
    selected = select_trial(sr[..., 0].cpu().numpy())
    aim, review = gpu_aims.weights[selected], gpu_aims.reviews[selected]
    spacing = FUNDAMENTAL_TRIALS[selected][2] if selected < len(FUNDAMENTAL_TRIALS) else SPACING[0]
    prefix_zeros = torch.zeros_like(review[:1])
    phases = Aims(
        aim.expand(spacing, -1, -1),
        torch.stack([torch.cat((torch.zeros_like(review[:i]), review[: len(review) - i])) for i in range(spacing)]),
    )
    lag = Aims(torch.cat((torch.zeros_like(aim[:1]), aim[:-1]))[None], torch.cat((prefix_zeros, review[:-1]))[None])
    parity_cpu = tape.run(
        cpu_aims.weights[selected].numpy(),
        STRESS_COSTS,
        annual_borrow=SHORT_BORROW,
        long_only=None,
        rebalance_mask=review.cpu().numpy(),
        contribution_fee=5,
        defer_unquoted=True,
    )
    top = int(np.argmax(np.std(parity_cpu.gross_contributions, axis=0)))
    drop = ~torch.eye(len(panel.symbols), device=cuda, dtype=torch.bool)
    loo = Aims(aim[None] * drop[:, None], review.expand(len(drop), -1))
    ex_mstr = build_aims(panel, bars[cuda], signals(panel, cuda, ex_mstr=True))
    mstr_probe = Aims(ex_mstr.weights[-2:], ex_mstr.reviews[-2:])
    phase_path = replay_gpu(phases, STRESS_COSTS)[0]
    lag_path = replay_gpu(lag, STRESS_COSTS)[0]
    loo_path = replay_gpu(loo, STRESS_COSTS)[0]
    mstr_path = replay_gpu(mstr_probe, COSTS)[0]
    # Baseline, lag, all phases and the empirically largest contribution exclusion have an independent CPU replay.
    for stress, actual in (
        (phases, phase_path),
        (lag, lag_path),
        (Aims(loo.weights[top : top + 1], loo.reviews[top : top + 1]), loo_path[top : top + 1]),
    ):
        expected = cpu_replay(tape, Aims(stress.weights.cpu(), stress.reviews.cpu()), STRESS_COSTS)[0]
        torch.testing.assert_close(actual.cpu(), expected, atol=1e-9, rtol=1e-9)
    props = torch.cuda.get_device_properties(cuda)
    full_mask = mask_bank[cuda][:1]
    metrics = {
        "gpu_name": props.name,
        "cuda": torch.version.cuda,
        "torch": torch.__version__,
        "triton": triton.__version__,
        "compute_capability": [props.major, props.minor],
        "gpu_memory_bytes": props.total_memory,
        "peak_allocated_bytes": torch.cuda.max_memory_allocated(),
        "cpu_threads": torch.get_num_threads(),
        "timings_seconds": timings,
        "median_speedup": timing_medians["cpu"] / timing_medians["cuda"],
        "parity_max_abs_return": float((path[0].cpu() - cpu_path[0]).abs().max()),
        "parity_max_abs_weight": float((gpu_aims.weights.cpu() - cpu_aims.weights).abs().max()),
        "parity_max_abs_fold_sharpe": float((sr.cpu() - cpu_sr).nan_to_num().abs().max()),
        "selected": TRIALS[selected],
        "all_cost_sharpe": dict(zip(TRIALS, sr[..., 0].cpu().tolist(), strict=True)),
        "phase_sharpe": sharpe_on_masks(phase_path, full_mask).squeeze(-1).cpu().tolist(),
        "phase_average_sharpe": sharpe_on_masks(phase_path.mean(0), full_mask).flatten().cpu().tolist(),
        "lag_1": sharpe_on_masks(lag_path, full_mask).flatten().cpu().tolist(),
        "loo_sharpe": dict(
            zip(panel.symbols.tolist(), sharpe_on_masks(loo_path, full_mask).squeeze(-1).cpu().tolist(), strict=True)
        ),
        "top_contributor": str(panel.symbols[top]),
        "ex_mstr_sharpe": sharpe_on_masks(mstr_path, full_mask).squeeze(-1).cpu().tolist(),
        "selected_max_target_weight": float(aim.abs().max()),
        "selected_stale_days": path[3][selected].cpu().tolist(),
        "selected_annual_turnover_one_way_5bp": float(path[1][selected, 2].mean() * 126),
    }
    checkpoint = {
        "dates": panel.dates,
        "trial_ids": np.asarray(TRIALS),
        "returns_0bp": path[0][:, 0].cpu().numpy(),
        "selected_returns": path[0][selected].cpu().numpy(),
        "fusion_returns_5bp": path[0][-1, 2].cpu().numpy(),
        "sip_returns_5bp": path[0][-2, 2].cpu().numpy(),
        "fold_sharpe": sr[:, 2:4, 1:].cpu().numpy(),
        "selected_review_weights": aim[review].cpu().numpy(),
        "selected_review_dates": panel.dates[review.cpu().numpy()],
    }
    return metrics, checkpoint
