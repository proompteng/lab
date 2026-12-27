"""Live CUDA evaluation for the registered ALPHA-36 family (no CPU fallback)."""

from __future__ import annotations

import json
import math
import os
import time
from pathlib import Path
from typing import NamedTuple

import numpy as np
import torch
from torch import Tensor

from bayn_research.experiments.alpha36_pca import (
    ATOL,
    DEV_END,
    GRID,
    PRIMARY,
    RTOL,
    SECTORS,
    SYMBOLS,
    check_calendar,
    check_marks,
    ou_forecast,
    risk_inputs,
    solve_paths,
)
from bayn_research.validation.cpcv import generate_cpcv_splits

COSTS = (0, 2, 5, 10, 15)
BORROW = 0.005
DRAWS = 20_000
BLOCK_LENGTH = 10
SEED = 36029
START_SEEDS = (36037, 36053)
BENCHMARK_END = 640


def read_panel(path: Path) -> tuple[np.ndarray, np.ndarray, np.ndarray]:
    with np.load(path, allow_pickle=False) as data:
        if set(data.files) != {"dates", "symbols", "marks", "baseline"}:
            raise ValueError("the CUDA panel must contain only the dev calendar, stock roster, marks and incumbents")
        dates, symbols = data["dates"], data["symbols"]
        check_calendar(dates, full=True)
        if symbols.ndim != 1 or symbols.dtype.kind != "U" or tuple(symbols) != SYMBOLS:
            raise ValueError("the CUDA panel must contain the exact 138 registered U.S. equities")
        marks, base = data["marks"], data["baseline"]
    check_marks(marks, len(dates), len(SYMBOLS))
    if (
        not np.isfinite(marks[..., 0]).any(0).all()
        or base.shape != (len(dates), 2)
        or base.dtype != np.float64
        or not np.isfinite(base).all()
        or (base <= -1).any()
    ):
        raise ValueError("invalid development quote coverage or incumbent returns")
    return dates, marks, base


class Replay(NamedTuple):
    returns: Tensor
    turnover: Tensor
    stale: Tensor


def replay(marks: Tensor, days: Tensor, targets: Tensor, event: Tensor) -> Replay:
    """Vectorized exact-fraction next-open share replay across paths and costs."""
    opens, closes = marks.unbind(-1)
    quoted = opens.isfinite()
    t, paths, assets = targets.shape
    sessions = torch.arange(t, device=marks.device)[:, None]
    last = torch.cummax(torch.where(quoted, sessions, 0), 0).values
    last_marks = closes.gather(0, last)
    overnight = torch.ones_like(opens)
    overnight[1:] = torch.where(quoted[1:] & last_marks[:-1].isfinite(), opens[1:] / last_marks[:-1], 1.0)
    intraday = torch.where(quoted, closes / opens, 1.0)
    fee = marks.new_tensor(COSTS)[:, None] / 10_000
    nav = cash = marks.new_ones((len(COSTS), paths))
    value = marks.new_zeros((len(COSTS), paths, assets))
    returns, turnover = marks.new_zeros((t, len(COSTS), paths)), marks.new_zeros((t, len(COSTS), paths))
    stale = torch.zeros_like(turnover, dtype=torch.bool)
    pending = torch.zeros_like(targets[0])
    waiting = torch.zeros_like(event[0])
    for i in range(1, t):
        cash = cash + value.clamp_max(0.0).sum(-1) * (days[i - 1] * BORROW / 365)
        value = value * overnight[i]
        opening = cash + value.sum(-1)
        held_stale = ((value != 0) & ~quoted[i]).any(-1)
        stale[i] = held_stale
        pending = torch.where(event[i - 1, :, None], targets[i - 1], pending)
        waiting = waiting | event[i - 1]
        blocked = held_stale.any(0) | ((pending != 0) & ~quoted[i]).any(-1)
        execute = waiting & ~blocked
        waiting = waiting & blocked
        delta = torch.where(execute[None, :, None], opening[..., None] * pending - value, 0.0)
        # Match OpeningReplay's funded buy limit on a long-only effective book.
        unshorted = (pending >= 0).all() & (value >= 0).all()
        buys, sells = delta.clamp_min(0).sum(-1), -delta.clamp_max(0).sum(-1)
        available = (cash + sells * (1.0 - fee)) / (1.0 + fee)
        scale = available / torch.maximum(buys, available).clamp_min(1e-15)
        delta = torch.where(unshorted & (delta > 0), delta * scale[..., None], delta)
        traded = delta.abs().sum(-1)
        cash = cash - delta.sum(-1) - fee * traded
        value = (value + delta) * intraday[i]
        next_nav = cash + value.sum(-1)
        returns[i] = next_nav / nav - 1.0
        turnover[i] = traded / opening
        nav = next_nav
    if not bool((returns.isfinite() & (returns > -1)).all()):
        raise ValueError("invalid development NAV")
    return Replay(returns, turnover, stale)


def sharpe(x: Tensor) -> Tensor:
    return x.mean(0) / x.std(0, unbiased=True) * math.sqrt(252)


def _stationary_means(series: Tensor, draws: int) -> Tensor:
    t = len(series)
    rng = torch.Generator(device=series.device).manual_seed(SEED)
    position = torch.arange(t, device=series.device)
    batches = []
    for offset in range(0, draws, 256):
        shape = (min(draws - offset, 256), t)
        restart = torch.rand(shape, generator=rng, device=series.device) < 1 / BLOCK_LENGTH
        restart[:, 0] = True
        last = torch.cummax(torch.where(restart, position, 0), dim=-1).values
        starts = torch.randint(t, shape, generator=rng, device=series.device)
        idx = (starts.gather(1, last) + position - last) % t
        batches.append(series[idx].mean(1))
    return torch.cat(batches)


def superior_ability(contrasts: Tensor, *, draws: int = DRAWS) -> tuple[Tensor, Tensor]:
    """White RC and Hansen consistent SPA, group by session by strategy paired contrasts."""
    groups, n, models = contrasts.shape
    x = contrasts.transpose(0, 1).reshape(n, -1).contiguous()
    mean = x.mean(0)
    boot = _stationary_means(x, draws) - mean

    # Hansen eq. 9: expected stationary-bootstrap variance of sqrt(n) times the mean.
    fft = torch.fft.rfft(x - mean, n=2 * n, dim=0)
    acov = torch.fft.irfft(fft.abs().square(), n=2 * n, dim=0)[:n] / n
    lag = torch.arange(1, n, device=x.device, dtype=x.dtype)
    prob = 1 - 1 / BLOCK_LENGTH
    kernel = (1 - lag / n) * prob**lag + lag / n * prob ** (n - lag)
    omega = (acov[0] + 2 * (kernel[:, None] * acov[1:]).sum(0)).clamp_min(0.0).sqrt()
    if bool(((omega < 1e-14) & (mean.abs() > 1e-14)).any()):
        raise ValueError("constant nonzero candidate differential has no SPA studentizer")
    denom = torch.where(omega > 1e-14, omega, 1.0)
    adjustment = torch.where(mean < -omega * math.sqrt(2 * math.log(math.log(n)) / n), mean, 0.0)
    white = mean.view(groups, models).amax(-1)
    spa = (mean / denom).view(groups, models).amax(-1).clamp_min(0.0)
    white_null = boot.view(draws, groups, models).amax(-1)
    spa_null = ((boot + adjustment) / denom).view(draws, groups, models).amax(-1).clamp_min(0.0)
    pw = ((white_null >= white).sum(0) + 1) / (draws + 1)
    ps = ((spa_null >= spa).sum(0) + 1) / (draws + 1)
    return pw, ps


def _calendar_days(dates: np.ndarray, reference: Tensor) -> Tensor:
    return reference.new_tensor(np.diff(dates.astype("datetime64[D]")).astype(int))


def _as_json(values: Tensor) -> list:
    a = values.detach().cpu().numpy()
    return np.where(np.isfinite(a), a, None).tolist()


class LiveStudy:
    """Keep all experiment state on one Colab worker until verified checkpoints are read."""

    def __init__(self, panel: Path):
        if not torch.cuda.is_available():
            raise RuntimeError("ALPHA-36 refuses a CPU-only runtime")
        os.environ.setdefault("CUBLAS_WORKSPACE_CONFIG", ":4096:8")
        torch.use_deterministic_algorithms(True, warn_only=True)
        torch.set_num_threads(2)
        self.dates, self.host_marks, base = read_panel(panel)
        self.marks = torch.from_numpy(self.host_marks).to("cuda")
        self.base = torch.from_numpy(base).to("cuda")
        self.days = _calendar_days(self.dates, self.marks)
        self.splits = generate_cpcv_splits(len(self.dates), k_test_groups=3)
        self.train = torch.ones((len(self.dates), 21), dtype=torch.bool, device="cuda")
        for i, split in enumerate(self.splits, 1):
            self.train[:, i] = False
            self.train[split.train_indices, i] = True
        self.seconds: dict[str, float] = {}
        self.risk = self.timed("main_risk", lambda: risk_inputs(self.marks))
        self.full = self.targets = None
        self.fit_sessions = None
        self.folds: dict[int, tuple[Tensor, Tensor]] = {}
        self.bounds: dict[int, Tensor] = {}
        self.omissions: dict[str, list] = {}
        self.seed_stress: dict[int, list] = {}

    def timed(self, name: str, work):
        before, after = torch.cuda.Event(enable_timing=True), torch.cuda.Event(enable_timing=True)
        before.record()
        result = work()
        after.record()
        after.synchronize()
        self.seconds[name] = before.elapsed_time(after) / 1_000
        return result

    def benchmark(self) -> dict:
        n = BENCHMARK_END
        marks = self.marks[:n].contiguous()
        mask = self.train[:n, :1].contiguous()
        cpu = torch.from_numpy(self.host_marks[:n].copy())

        def sample(data: Tensor, fits: Tensor):
            risk = risk_inputs(data)
            ou = {k: ou_forecast(risk, k, fits) for k in (3, 5)}
            p = solve_paths(data, risk, ou, GRID, (0,) * len(GRID))
            return p, ou[3].gap

        # The first build includes graph setup; use the same boundary on both devices.
        start = time.perf_counter()
        gpu, gpu_ou = self.timed("benchmark_gpu", lambda: sample(marks, mask))
        gpu_wall = time.perf_counter() - start
        start = time.perf_counter()
        host, cpu_ou = sample(cpu, mask.cpu())
        cpu_wall = time.perf_counter() - start
        delta = (gpu.weights.cpu() - host.weights).abs().max().item()
        ou_delta = (gpu_ou.cpu() - cpu_ou).abs().max().item()
        if (
            not torch.allclose(gpu.weights.cpu(), host.weights, atol=ATOL, rtol=RTOL)
            or not torch.allclose(gpu_ou.cpu(), cpu_ou, atol=ATOL, rtol=RTOL)
            or not torch.equal(gpu.events.cpu(), host.events)
        ):
            raise RuntimeError(f"CPU/CUDA parity failed: weights {delta}, OU {ou_delta}")
        pivot = n - 35
        changed = marks.clone()
        changed[pivot:, ::2, :] *= 1.7
        changed_paths, _ = self.timed("cuda_prefix_rebuild", lambda: sample(changed, mask))
        if (
            not torch.equal(gpu.weights[:pivot], changed_paths.weights[:pivot])
            or not torch.equal(gpu.events[:pivot], changed_paths.events[:pivot])
            or torch.equal(gpu.weights[pivot:], changed_paths.weights[pivot:])
        ):
            raise RuntimeError("CUDA prefix failed to isolate a bar shock")
        return {
            "sessions": n,
            "cpu_threads": 2,
            "cpu_wall_seconds": cpu_wall,
            "gpu_wall_seconds": gpu_wall,
            "speedup": cpu_wall / gpu_wall,
            "max_weight_diff": delta,
            "max_ou_gap_diff": ou_delta,
            "submissions": gpu.diagnostics[:, 9].sum().item(),
            "prefix_pivot": str(self.dates[pivot]),
            "parity_pass": True,
        }

    def walk(self, first: int, end: int) -> list[int]:
        if not 0 <= first < end <= 21 or set(range(first, end)) & self.bounds.keys():
            raise ValueError("fold batch must be new and in the registered range")
        index = tuple(range(first, end))
        base_count = len(GRID) * len(index)
        seeded = tuple(i - first for i in index if i > 0)
        trials = GRID * len(index) + (PRIMARY,) * (len(seeded) * len(START_SEEDS))
        f = tuple(i for i in range(len(index)) for _ in GRID) + seeded * len(START_SEEDS)
        starts = (None,) * base_count + tuple(seed for seed in START_SEEDS for _ in seeded)

        def solve():
            forecast = {k: ou_forecast(self.risk, k, self.train[:, first:end]) for k in (3, 5)}
            paths = solve_paths(self.marks, self.risk, forecast, trials, f, start_seeds=starts)
            net = replay(self.marks, self.days, paths.weights, paths.events)
            if first == 0:
                self.fit_sessions = {str(k): int((forecast[k].gap[:, 0] != 0).any(-1).any(1).sum()) for k in (3, 5)}
            return paths, net

        paths, net = self.timed(f"fold_batch_{first}_{end}", solve)
        for j in index:
            sub = slice((j - first) * len(GRID), (j - first + 1) * len(GRID))
            self.bounds[j] = paths.diagnostics[sub].clone()
            if j == 0:
                primary = GRID.index(PRIMARY)
                # Save executed intents for the primary, not daily unused shadow weights for all trials.
                rows = paths.events[:, primary].nonzero()[:, 0]
                self.targets = (rows, paths.weights[rows, primary].clone())
                self.full = Replay(*(a[..., sub].clone() for a in net))
            else:
                split = self.splits[j - 1]
                self.folds[j] = (
                    sharpe(net.returns[split.train_indices][:, [2, 3], sub]),
                    sharpe(net.returns[split.test_indices][:, [2, 3], sub]),
                )
                seeded_columns = [
                    base_count + len(seeded) * k + seeded.index(j - first) for k in range(len(START_SEEDS))
                ]
                self.seed_stress[j] = _as_json(sharpe(net.returns[split.test_indices][:, [2, 3]][:, :, seeded_columns]))
        return list(index)

    def omit(self, sectors: list[str]) -> list[str]:
        for sector in sectors:
            if sector in self.omissions:
                raise ValueError("sector omission was already run")
            names = set(SECTORS[sector].split())
            assets = [i for i, name in enumerate(SYMBOLS) if name not in names]
            marks = self.marks[:, assets]

            def run(data=marks):
                risk = risk_inputs(data)
                fitted = {k: ou_forecast(risk, k, self.train[:, :1]) for k in (3, 5)}
                paths = solve_paths(data, risk, fitted, GRID, (0,) * len(GRID))
                result = replay(data, self.days, paths.weights, paths.events)
                return _as_json(torch.stack((sharpe(result.returns[:, 2]), sharpe(result.returns[:, 3]))))

            self.omissions[sector] = self.timed(f"omit_{sector}", run)
        return sectors

    def finish(self, output: Path, prereg_sha: str, parity: dict) -> dict:
        if (
            set(self.omissions) != SECTORS.keys()
            or self.full is None
            or self.targets is None
            or set(self.folds) != set(range(1, 21))
        ):
            raise ValueError("some registered ALPHA-36 walks are missing")
        sharpe_by_cost = sharpe(self.full.returns)
        turnover = self.full.turnover.mean(0) * 252
        log_net = torch.log1p(self.full.returns[:, [2, 3]])
        incumbent = self.base.mean(1)[:, None, None]
        funded = (0.75 * incumbent + 0.25 * self.full.returns[:, [2, 3]]).log1p() - incumbent.log1p()
        contrasts = torch.cat((log_net, funded), dim=1).transpose(0, 1)
        pw, ps = self.timed("stationary_bootstrap", lambda: superior_ability(contrasts))
        bounds = torch.stack([self.bounds[i] for i in range(21)]).amax((0, 1))
        if not bool((bounds[:5] <= bounds.new_tensor((1e-11, 1e-11, 1e-11, 1 + 1e-12, 0.10 + 1e-10))).all()):
            raise RuntimeError(f"CUDA targets violate a hard constraint: {_as_json(bounds)}")
        train, test = (torch.stack([self.folds[i][j] for i in range(1, 21)]) for j in (0, 1))
        rows, targets = self.targets
        np.savez_compressed(
            output / "checkpoint.npz",
            dates=self.dates,
            trial_ids=np.array([t.label for t in GRID]),
            primary_submissions=rows.cpu().numpy(),
            primary_targets=targets.cpu().numpy(),
            net_returns=self.full.returns[:, [2, 3]].cpu().numpy(),
            train_sharpe=train.cpu().numpy(),
            test_sharpe=test.cpu().numpy(),
        )
        summary = {
            "experiment_id": "ALPHA-36",
            "prereg_sha256": prereg_sha,
            "device_name": torch.cuda.get_device_name(0),
            "torch": torch.__version__,
            "cuda": torch.version.cuda,
            "cuda_elapsed_seconds": sum(self.seconds.values()),
            "cuda_stages_seconds": self.seconds,
            "parity": parity,
            "sessions": len(self.dates),
            "trials": len(GRID),
            "cpcv_folds": len(self.folds),
            "primary_initialization_stress": {
                "seeds": list(START_SEEDS),
                "fold_oos_sharpe_5_10bp": [self.seed_stress[i] for i in range(1, 21)],
            },
            "stock_count": len(SYMBOLS),
            "max_date": DEV_END,
            "sealed_looks": 0,
            "pca_diagnostics": {
                "factors_computed": [3, 5, 10],
                "ou_eligible_sessions": self.fit_sessions,
                "finite_top10": bool(self.risk.factors.isfinite().all()),
            },
            "costs_bp_per_side": list(COSTS),
            "full_sharpe_by_cost": _as_json(sharpe_by_cost),
            "full_turnover_all_legs_annual_by_cost": _as_json(turnover),
            "net_sharpe_change_per_bp_5_to_10": _as_json((sharpe_by_cost[3] - sharpe_by_cost[2]) / 5.0),
            "stale_days_by_cost": _as_json(self.full.stale.sum(0)),
            "omissions_sharpe_5_10bp": self.omissions,
            "diagnostics_columns": [
                "dollar",
                "market_beta",
                "orthogonalized_constraint",
                "gross",
                "diagonal_variance_share",
                "primal_max_abs_scaled",
                "dual_max_abs_scaled",
                "feasible_polish_l1",
                "convex_duality_gap_bp",
                "submissions",
                "deadbands",
            ],
            "worst_across_all_folds": _as_json(bounds),
            "full_trial_diagnostics": _as_json(self.bounds[0]),
            "bootstrap": {
                "draws": DRAWS,
                "mean_block_sessions": BLOCK_LENGTH,
                "seed": SEED,
                "benchmarks": [
                    "5bp vs cash",
                    "10bp vs cash",
                    "5bp 25% funded vs incumbents",
                    "10bp 25% funded vs incumbents",
                ],
                "white_reality_check_p": _as_json(pw),
                "hansen_spa_consistent_p": _as_json(ps),
            },
        }
        (output / "gpu.json").write_text(json.dumps(summary, indent=2, allow_nan=False) + "\n")
        return summary
