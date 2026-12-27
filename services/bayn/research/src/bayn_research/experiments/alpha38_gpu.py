"""Run the preregistered walk, CPCV, and paired family inference on one CUDA device."""

from __future__ import annotations

import hashlib
import io
import math
import time
from dataclasses import dataclass
from pathlib import Path

import numpy as np
import torch
from torch import Tensor

from bayn_research.data.alpha38 import FOLD_FEES, N_STOCKS, Panel
from bayn_research.models.alpha38_master_factorvae import LOOKBACK, Inputs, Master, correlation_penalty, target
from bayn_research.validation.cpcv import generate_cpcv_splits
from bayn_research.validation.portfolio import OpeningReplay

EXPERIMENT = "ALPHA-38"
HYPOTHESIS = (
    "An ETF-guided stock transformer with a causal FactorVAE prior adds net-of-cost Kelly log growth "
    "to B0 and Macro V3 under a dollar-, sector- and beta-neutral equity mandate."
)
SEEDS = (38001, 38002, 38003, 38004, 38005)
MIN_TRAIN, REFIT, PURGE, EMBARGO = 504, 126, 20, 5
WARMUP_SESSIONS = LOOKBACK - 1 + MIN_TRAIN + PURGE + 1
BATCH, EPISODES, REVIEWS = 24, 4, 3
FEES = (0, 2, 5, 10, 15)
BORROW = 0.005
BOOTSTRAP_DRAWS, BLOCK_MEAN = 20_000, 20
PRIMARY = "master_factorvae-10bp-R21_monthly"


@dataclass(frozen=True)
class Trial:
    factorvae: bool
    fee: int
    cadence: int
    deadband: float


TRIALS = {
    f"{arch}-{fee}bp-{label}": Trial(arch == "master_factorvae", fee, cadence, deadband)
    for arch in ("master_factorvae", "master_only")
    for fee in (10, 20)
    for label, cadence, deadband in (
        ("R21_monthly", 21, 0.0005),
        ("R5_deadband", 5, 0.0015),
        ("R63_quarterly", 63, 0.0005),
    )
}


@dataclass(frozen=True)
class Refit:
    date: int
    starts: np.ndarray
    stop: int


def refits(fits: np.ndarray, cadence: int) -> tuple[Refit, ...]:
    """Require every observation supporting an episode, including its last opening label."""
    ready = np.arange(0, len(fits), cadence)
    ready = ready[ready >= LOOKBACK - 1]
    end = ready + REVIEWS * cadence + 1
    ready, end = ready[end < len(fits)], end[end < len(fits)]
    unmarked = np.r_[0, (~fits).cumsum()]
    clean = unmarked[end + 1] == unmarked[ready]
    dates = []
    for day in range(WARMUP_SESSIONS, len(fits), REFIT):
        stop = day - PURGE + 1
        if fits[LOOKBACK - 1 : stop - 1].sum() < MIN_TRAIN:
            continue
        starts = ready[clean & (end < stop)]
        if len(starts):
            dates.append(Refit(day, starts, int(starts[-1]) + REVIEWS * cadence + 2))
    return tuple(dates)


def scoring_panel(panel: Panel) -> Panel:
    """The warmup is admissible fit history but never a scored return."""
    start = WARMUP_SESSIONS
    return Panel(
        panel.dates[start:],
        panel.symbols,
        panel.sectors,
        panel.bars[start:],
        panel.baseline[start:],
        panel.accounting[start:],
    )


def fit_history(scored_mask: np.ndarray) -> np.ndarray:
    return np.r_[np.ones(WARMUP_SESSIONS, dtype=bool), scored_mask]


@dataclass
class Outcomes:
    open_returns: Tensor
    quoted: Tensor
    label_valid: Tensor
    borrow: Tensor
    baseline: Tensor

    @classmethod
    def build(cls, panel: Panel, bars: np.ndarray, device: torch.device) -> Outcomes:
        opens = bars[:, :N_STOCKS, 0]
        quoted = np.isfinite(opens)
        index = np.maximum.accumulate(np.where(quoted, np.arange(len(opens))[:, None], 0), axis=0)
        marks = np.take_along_axis(opens, index, axis=0)
        # Mark a stale holding at its last observed open, realizing the full gap when the stock reopens.
        returns = np.zeros_like(marks)
        np.divide(marks[1:], marks[:-1], out=returns[:-1], where=np.isfinite(marks[1:]) & np.isfinite(marks[:-1]))
        returns[:-1] -= np.isfinite(marks[1:]) & np.isfinite(marks[:-1])
        valid = np.zeros_like(quoted)
        valid[:-1] = quoted[1:] & quoted[:-1]
        days = np.r_[np.diff(panel.dates.astype("datetime64[D]")).astype(int), 0]
        values = (returns, quoted, valid, days * (BORROW / 365), panel.baseline)
        return cls(*(torch.tensor(x, device=device) for x in values))


def episode_loss(model: Master, inputs: Inputs, labels: Outcomes, starts: Tensor, trial: Trial) -> Tensor:
    cadence = trial.cadence
    device = starts.device
    days = starts[:, None] + torch.arange(REVIEWS, device=device) * cadence
    signal = days.flatten()
    opening = signal + 1
    dtype = torch.bfloat16 if torch.cuda.get_device_capability()[0] >= 8 else torch.float16
    with torch.autocast("cuda", dtype=dtype):
        if trial.factorvae:
            rv = labels.open_returns[opening].float()
            observe = labels.label_valid[opening]
            alpha, aux = model(*inputs.window(signal), realized=rv * 50, label_valid=observe)
        else:
            alpha, aux = model(*inputs.window(signal))
    alpha = alpha.view(-1, REVIEWS, N_STOCKS)
    w = torch.zeros((len(days), N_STOCKS), dtype=torch.float64, device=device)
    daily, baseline = [], []
    offsets = 1 + torch.arange(cadence, device=device)
    for i in range(REVIEWS):
        t = days[:, i]
        next_w = target(
            alpha[:, i], w, inputs.variance[t], inputs.beta[t], inputs.valid[t], inputs.sector, trial.deadband
        )
        trade = ((w == 0) & (next_w == 0) | labels.quoted[t + 1]).all(dim=1, keepdim=True)
        next_w = torch.where(trade, next_w, w)
        turnover = (next_w - w).abs().sum(dim=-1)
        indices = t[:, None] + offsets
        carry = (labels.open_returns[indices] * next_w[:, None]).sum(dim=-1)
        borrow = next_w.clamp_max(0).abs().sum(dim=-1, keepdim=True) * labels.borrow[indices]
        net = carry - borrow - (trial.fee / 10_000) * turnover[:, None] * (offsets == 1)
        daily.append(net.flatten())
        baseline.append(labels.baseline[indices].reshape(-1, 2))
        w = next_w

    net = torch.cat(daily)
    # Clip only the training utility's insolvency singularity, not the replay or its metrics.
    return -torch.log1p(net.clamp_min(-0.95)).mean() + aux + 0.002 * correlation_penalty(net, torch.cat(baseline))


def stationary_indices(draws: int, length: int, block_mean: int, device: torch.device, generator: torch.Generator):
    position = torch.arange(length, device=device)
    reset = torch.rand((draws, length), device=device, generator=generator) < 1 / block_mean
    last = torch.where(reset, position, 0).cummax(dim=1).values
    origins = torch.randint(length, (draws, length), device=device, generator=generator)
    return (origins.gather(1, last) + position - last) % length


def bootstrap(differences: Tensor) -> dict:
    """White unstudentized RC and Hansen's consistent recentering, on paired log-growth differentials."""
    if not differences.is_cuda:
        raise ValueError("ALPHA-38 bootstrap requires CUDA")
    count, trials = differences.shape
    avg = differences.mean(dim=0)
    generator = torch.Generator(device=differences.device).manual_seed(38038)
    draws = []
    for start in range(0, BOOTSTRAP_DRAWS, 128):
        index = stationary_indices(min(128, BOOTSTRAP_DRAWS - start), count, BLOCK_MEAN, differences.device, generator)
        draws.append((differences[index] - avg).mean(dim=1) * math.sqrt(count))
    errors = torch.cat(draws)
    observed = math.sqrt(count) * avg
    rc = (errors.amax(dim=1) >= observed.max()).sum()
    std = errors.std(dim=0, correction=1)
    nonconstant = std > 1e-12
    divisor = torch.where(nonconstant, std, 1)
    inferior = observed < -math.sqrt(2 * math.log(math.log(count))) * std
    recenter = torch.where(inferior, observed, 0)
    spa_observed = torch.where(nonconstant, observed / divisor, 0).amax().clamp_min(0)
    spa_draw = torch.where(nonconstant, (errors + recenter) / divisor, 0).amax(dim=1).clamp_min(0)
    return {
        "draws": BOOTSTRAP_DRAWS,
        "expected_block_sessions": BLOCK_MEAN,
        "trials": trials,
        "white_reality_check_p": (int(rc) + 1) / (BOOTSTRAP_DRAWS + 1),
        "hansen_spa_consistent_p": (int((spa_draw >= spa_observed).sum()) + 1) / (BOOTSTRAP_DRAWS + 1),
        "spa_long_run_std": std.tolist(),
        "spa_inferior": inferior.tolist(),
        "mean_log_differential": avg.tolist(),
    }


class Study:
    def __init__(self, panel: Panel) -> None:
        if not torch.cuda.is_available() or torch.version.cuda is None:
            raise RuntimeError("ALPHA-38 requires live Colab CUDA; no CPU training or fallback")
        torch.use_deterministic_algorithms(True)
        torch.backends.cuda.matmul.allow_tf32 = False
        torch.set_num_threads(2)
        self.device = torch.device("cuda")
        self.dtype = torch.bfloat16 if torch.cuda.get_device_capability()[0] >= 8 else torch.float16
        self.panel = panel
        self.scoring = scoring_panel(panel)
        self.inputs = Inputs.build(panel, panel.bars, self.device)
        self.labels = Outcomes.build(panel, panel.bars, self.device)
        self.folds = generate_cpcv_splits(
            len(self.scoring.dates), k_test_groups=3, purge_sessions=PURGE, embargo_sessions=EMBARGO
        )
        self.masks = [np.ones(len(self.scoring.dates), dtype=bool)]
        for fold in self.folds:
            mask = np.zeros(len(self.scoring.dates), dtype=bool)
            mask[fold.train_indices] = True
            self.masks.append(mask)
        self.models: dict[tuple, list[Master]] = {}
        self.ensemble_forecasts: dict[tuple, Tensor] = {}
        self.refit_counts: dict[str, list[int]] = {name: [] for name in TRIALS}
        self.paths: dict[tuple[str, bytes], tuple[np.ndarray, np.ndarray]] = {}
        self.device_seconds = 0.0
        self.constraints: dict[str, float] = {}
        self.updates = self.calibrate()

    def fit_key(self, trial: Trial, fit: Refit, bars: np.ndarray) -> tuple:
        # Reuse only identical point-in-time input bytes and identical allowed episode rosters.
        # Accounting and the paired control returns are immutable within a Study.
        digest = hashlib.sha256(bars[: fit.stop].tobytes()).digest()
        return trial, fit.date, fit.starts.tobytes(), digest

    def new_model(self, trial: Trial) -> Master:
        return Master(self.inputs.stock.shape[-1], self.inputs.macro.shape[-1], factorvae=trial.factorvae).to(
            self.device
        )

    def optimizer_steps(self, trial, fit, seed, inputs, labels, updates) -> Master:
        torch.manual_seed(seed + 10_000 * fit.date)
        rng = np.random.default_rng(seed + 10_000 * fit.date)
        chosen = torch.as_tensor(rng.choice(fit.starts, size=(updates, EPISODES)), device=self.device)
        model = self.new_model(trial).train()
        opt = torch.optim.AdamW(model.parameters(), lr=0.0007, weight_decay=0.01, fused=True)
        for starts in chosen:
            opt.zero_grad(set_to_none=True)
            loss = episode_loss(model, inputs, labels, starts, trial)
            loss.backward()
            torch.nn.utils.clip_grad_norm_(model.parameters(), 1.0, error_if_nonfinite=True)
            opt.step()
        return model.eval()

    @torch.inference_mode()
    def forecasts(self, model: Master, inputs: Inputs, first: int, stop: int) -> Tensor:
        forecasts = []
        for start in range(first, stop, BATCH):
            days = torch.arange(start, min(start + BATCH, stop), device=self.device)
            with torch.autocast("cuda", dtype=self.dtype):
                alpha, _ = model(*inputs.window(days))
            forecasts.append(alpha)
        return torch.cat(forecasts)

    def ensemble(
        self, fit_key: tuple, models: list[Master], inputs: Inputs, start: int, stop: int, *, original: bool
    ) -> Tensor:
        key = fit_key, start, stop
        cached = self.ensemble_forecasts.get(key) if original else None
        if cached is not None:
            return cached
        forecast = torch.stack([self.forecasts(model, inputs, start, stop) for model in models]).mean(dim=0)
        if original:
            self.ensemble_forecasts[key] = forecast
        return forecast

    def calibrate(self) -> int:
        """Fix one step budget before computing any scores, using only measured kernel time."""
        bars, count = self.panel.bars, len(self.panel.dates)
        fitting = set()
        scored = 0
        for trial in TRIALS.values():
            for mask in self.masks:
                schedule = refits(fit_history(mask), trial.cadence)
                if not schedule:
                    raise ValueError("a CPCV split has no usable expanding fit")
                fitting.update(self.fit_key(trial, f, bars) for f in schedule)
                scored += count - schedule[0].date

        fit_times, pred_times = [], []
        for trial in (TRIALS[PRIMARY], TRIALS["master_only-10bp-R5_deadband"]):
            fit = refits(fit_history(self.masks[0]), trial.cadence)[0]
            model = self.optimizer_steps(trial, fit, SEEDS[0], self.inputs, self.labels, 4)
            self.forecasts(model, self.inputs, fit.date, fit.date + 2 * BATCH)
            torch.cuda.synchronize()
            now = time.monotonic()
            model = self.optimizer_steps(trial, fit, SEEDS[0], self.inputs, self.labels, 12)
            torch.cuda.synchronize()
            fit_times.append((time.monotonic() - now) / 12)
            now = time.monotonic()
            self.forecasts(model, self.inputs, fit.date, fit.date + 5 * BATCH)
            torch.cuda.synchronize()
            pred_times.append((time.monotonic() - now) / (5 * BATCH))

        # Use the uncached inference count as a conservative reservation;
        # perturbed causal paths must not reuse the original output cache.
        fit_seconds_per_update = np.mean(fit_times) * len(fitting) * len(SEEDS) * 1.10
        prediction_seconds = np.mean(pred_times) * scored * len(SEEDS) * 1.10
        updates = int(np.clip((1_650 - prediction_seconds) / fit_seconds_per_update, 4, 128))
        self.calibration = {
            "updates_per_refit_per_seed": updates,
            "registered_unique_fits": len(fitting),
            "seconds_per_update": fit_times,
            "seconds_per_inference_signal": pred_times,
            "estimated_prediction_seconds": float(prediction_seconds),
        }
        print(self.calibration, flush=True)
        return updates

    def build(self, name: str, dates: np.ndarray, symbols: tuple[str, ...], bars: np.ndarray, fits: np.ndarray):
        if (
            symbols != self.panel.symbols
            or not np.array_equal(dates, self.scoring.dates)
            or bars.shape != self.scoring.bars.shape
            or fits.shape != self.scoring.dates.shape
            or fits.dtype != np.bool_
        ):
            raise ValueError("canonical builder requires the registered scored calendar and scope")
        key = name, fits.tobytes()
        original = np.array_equal(bars, self.scoring.bars, equal_nan=True)
        if original and key in self.paths:
            return self.paths[key]

        trial = TRIALS[name]
        bars = self.panel.bars if original else np.concatenate((self.panel.bars[:WARMUP_SESSIONS], bars), axis=0)
        inputs = self.inputs if original else Inputs.build(self.panel, bars, self.device)
        labels = self.labels if original else Outcomes.build(self.panel, bars, self.device)
        schedule = refits(fit_history(fits), trial.cadence)
        if not schedule:
            raise ValueError("no causal fit for canonical builder")
        if original:
            self.refit_counts[name].append(len(schedule))
        start = torch.cuda.Event(enable_timing=True)
        end = torch.cuda.Event(enable_timing=True)
        start.record()
        alphas = torch.zeros((len(self.panel.dates), N_STOCKS), device=self.device)
        for fit, stop in zip(schedule, [f.date for f in schedule[1:]] + [len(alphas)], strict=True):
            fit_key = self.fit_key(trial, fit, bars)
            models = self.models.get(fit_key)
            if models is None:
                models = [self.optimizer_steps(trial, fit, seed, inputs, labels, self.updates) for seed in SEEDS]
                if original:
                    self.models[fit_key] = models
            alphas[fit.date : stop] = self.ensemble(fit_key, models, inputs, fit.date, stop, original=original)
        weights, mask = make_path(alphas, inputs, schedule[0].date, trial)
        if not bool(torch.isfinite(weights).all()):
            raise ValueError("invalid CUDA weight path")
        if original:
            for metric, value in validate_path(weights, inputs).items():
                self.constraints[metric] = max(self.constraints.get(metric, 0), value)
        end.record()
        end.synchronize()
        self.device_seconds += start.elapsed_time(end) / 1000
        path = np.zeros((len(dates), len(symbols)), dtype=np.float64)
        path[:, :N_STOCKS] = weights[WARMUP_SESSIONS:].cpu().numpy()
        result = path, mask[WARMUP_SESSIONS:]
        if original:
            self.paths[key] = result
        return result

    def run_fold(self, position: int) -> None:
        for name in TRIALS:
            self.build(name, self.scoring.dates, self.scoring.symbols, self.scoring.bars, self.masks[position])

    def replay(self) -> tuple[np.ndarray, np.ndarray, np.ndarray, np.ndarray, dict]:
        tape = OpeningReplay(self.scoring.dates, self.scoring.bars)
        replays = [
            tape.run(
                self.paths[label, self.masks[0].tobytes()][0],
                FEES,
                rebalance_mask=self.paths[label, self.masks[0].tobytes()][1],
                annual_borrow=BORROW,
                long_only=None,
                defer_unquoted=True,
            )
            for label in TRIALS
        ]
        full = np.stack([p.returns for p in replays])
        turnover = np.stack([p.turnover[FEES.index(0)] for p in replays])
        train_sr, test_sr = [], []
        for position, fold in enumerate(self.folds, 1):
            paths = [self.paths[label, self.masks[position].tobytes()] for label in TRIALS]
            net = torch.as_tensor(
                np.stack(
                    [
                        tape.run(
                            weights,
                            FOLD_FEES,
                            rebalance_mask=mask,
                            annual_borrow=BORROW,
                            long_only=None,
                            defer_unquoted=True,
                        ).returns
                        for weights, mask in paths
                    ]
                ),
                device=self.device,
            )
            for select, dest in ((fold.train_indices, train_sr), (fold.test_indices, test_sr)):
                r = net[..., select]
                std = r.std(dim=-1, correction=1)
                dest.append(torch.where(std > 0, r.mean(dim=-1) / std * math.sqrt(252), torch.nan))
        primary_reviews = self.paths[PRIMARY, self.masks[0].tobytes()][1]
        first = int(np.flatnonzero(primary_reviews)[0]) + 1
        base = self.scoring.baseline[first:].mean(axis=1)
        compared = 0.75 * base[:, None] + 0.25 * full[:, FEES.index(5), first:].T
        differences = torch.as_tensor(np.log1p(compared) - np.log1p(base[:, None]), device=self.device)
        start = torch.cuda.Event(enable_timing=True)
        end = torch.cuda.Event(enable_timing=True)
        start.record()
        stats = bootstrap(differences)
        end.record()
        end.synchronize()
        stats.update(
            start_date=str(self.scoring.dates[first]),
            sessions=len(differences),
            gpu_seconds=start.elapsed_time(end) / 1000,
        )
        return full, turnover, torch.stack(train_sr).cpu().numpy(), torch.stack(test_sr).cpu().numpy(), stats

    def checkpoint(self, path: Path) -> dict:
        trial = TRIALS[PRIMARY]
        fit = refits(fit_history(self.masks[0]), trial.cadence)[-1]
        models = self.models[self.fit_key(trial, fit, self.panel.bars)]
        return checkpoint_parity(
            models,
            lambda: self.new_model(trial),
            self.inputs,
            self.dtype,
            path,
            torch.arange(len(self.panel.dates) - 4, len(self.panel.dates), device=self.device),
            fit.date,
        )


def make_path(alpha: Tensor, inputs: Inputs, first: int, trial: Trial) -> tuple[Tensor, np.ndarray]:
    mask = np.arange(len(alpha)) % trial.cadence == 0
    mask[:first] = mask[-1] = False
    shadows = torch.zeros_like(inputs.variance)
    previous = torch.zeros_like(inputs.variance[0])
    # Carry the last review target; on all other sessions calculate a shadow target for phase replays.
    for start, stop in zip([first, *np.flatnonzero(mask)], [*np.flatnonzero(mask), len(alpha)], strict=True):
        if start == stop:
            continue
        new = target(
            alpha[start:stop],
            previous,
            inputs.variance[start:stop],
            inputs.beta[start:stop],
            inputs.valid[start:stop],
            inputs.sector,
            trial.deadband,
        )
        if mask[start]:
            previous = new[0]
            if stop > start + 1:
                new[1:] = target(
                    alpha[start + 1 : stop],
                    previous,
                    inputs.variance[start + 1 : stop],
                    inputs.beta[start + 1 : stop],
                    inputs.valid[start + 1 : stop],
                    inputs.sector,
                    trial.deadband,
                )
        shadows[start:stop] = new
    return shadows, mask


def validate_path(weights: Tensor, inputs: Inputs) -> dict:
    energy = weights.square() * inputs.variance
    share = energy.amax(dim=1) / energy.sum(dim=1).clamp_min(1e-100)
    dollar, sector, beta, gross, risk, invalid = [
        float(x.detach())
        for x in (
            weights.sum(dim=1).abs().max(),
            (weights @ inputs.sector).abs().max(),
            (weights * inputs.beta).sum(dim=1).abs().max(),
            weights.abs().sum(dim=1).max(),
            share.max(),
            torch.where(inputs.valid, 0, weights).abs().max(),
        )
    ]
    if max(dollar, sector, beta) > 1e-10 or gross > 1 + 1e-10 or risk > 0.10 + 1e-10 or invalid != 0:
        raise ValueError("CUDA target escaped the registered projection or validity constraints")
    return dict(
        max_dollar=dollar,
        max_sector=sector,
        max_beta=beta,
        max_gross=gross,
        max_variance_share=risk,
        max_invalid_weight=invalid,
    )


@torch.inference_mode()
def checkpoint_parity(models, new_model, inputs, dtype, path: Path, days: Tensor, refit_day: int) -> dict:
    payload = {
        "seeds": SEEDS,
        "refit_day": refit_day,
        "states": [model.state_dict() for model in models],
    }
    b = io.BytesIO()
    torch.save(payload, b)
    raw = b.getvalue()
    restored = torch.load(io.BytesIO(raw), map_location=days.device, weights_only=True)
    reloaded = []
    for state in restored["states"]:
        model = new_model().eval()
        model.load_state_dict(state, strict=True)
        reloaded.append(model)
    with torch.autocast("cuda", dtype=dtype, enabled=days.is_cuda):
        args = inputs.window(days)
        before = torch.stack([model(*args)[0] for model in models])
        after = torch.stack([model(*args)[0] for model in reloaded])
    if before.shape[0] != len(SEEDS) or not torch.equal(before, after):
        raise ValueError("restored five-seed checkpoint did not reproduce CUDA prior outputs bitwise")
    path.write_bytes(raw)
    return {
        "parity": True,
        "bytes": len(raw),
        "sha256": hashlib.sha256(raw).hexdigest(),
        "refit_day": refit_day,
        "seeds": list(SEEDS),
        "prediction_count": before.numel(),
    }
