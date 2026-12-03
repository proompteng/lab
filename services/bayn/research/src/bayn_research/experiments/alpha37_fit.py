"""Expanding, purged PyTorch fits for the ALPHA-37 trial family."""

from __future__ import annotations

import hashlib
from dataclasses import dataclass
from io import BytesIO

import numpy as np
import torch

from bayn_research.data.alpha37 import Panel
from bayn_research.kernels.alpha37_features import LOOKBACK, market_state
from bayn_research.models.alpha37_sdf_gan_kelly import (
    GP_WEIGHT,
    LABEL_HORIZON,
    MIN_TRAIN,
    MOMENT_WEIGHT,
    PURGE,
    REFIT,
    SEEDS,
    Generator,
    Trial,
    adversary,
    kelly_loss,
    review_books,
    risk_for,
    sdf_moment_loss,
)

FIRST_REFIT = LOOKBACK + MIN_TRAIN + PURGE + LABEL_HORIZON


def refit_schedule(train: np.ndarray) -> list[tuple[int, np.ndarray]]:
    n = len(train)
    admitted = np.flatnonzero(train[:-2] & train[1:-1] & train[2:])
    admitted = admitted[admitted >= LOOKBACK]
    schedule = []
    for cut in range(FIRST_REFIT, n, REFIT):
        past = admitted[admitted + LABEL_HORIZON < cut - PURGE]
        if len(past) >= MIN_TRAIN:
            schedule.append((cut, past))
    return schedule


def _training_reviews(rows: np.ndarray, cadence: int) -> tuple[np.ndarray, np.ndarray, tuple[bool, ...], np.ndarray]:
    reset_rows = np.r_[True, np.diff(rows) != 1]
    reviews = np.flatnonzero(reset_rows | ((rows - FIRST_REFIT) % cadence == 0))
    uses = np.searchsorted(reviews, np.arange(len(rows)), side="right") - 1
    return reviews, uses, tuple(reset_rows[reviews].tolist()), reset_rows


@dataclass
class Timing:
    cuda_seconds: float = 0.0
    optimizer_updates: int = 0
    models: int = 0

    def add(self, start, end, updates):
        self.cuda_seconds += start.elapsed_time(end) / 1000
        self.optimizer_updates += updates
        self.models += 1


class Study:
    def __init__(self, panel: Panel, device: torch.device, timing: Timing | None = None) -> None:
        self.device, self.timing = device, timing
        self.panel = panel
        self.cache: dict[bytes, tuple[Generator, ...]] = {}
        self.last_trial: Trial | None = None
        self.max_risk = {key: 0.0 for key in ("gross", "sector", "dollar", "beta", "variance_share")}
        self.max_eligible = 0
        self.tail: tuple[int, tuple[Generator, ...]] | None = None

        def tensor(array):
            # Advanced column selection and the canonical perturbation copy
            # have different strides. Keep the floating-point reduction order.
            return torch.tensor(np.ascontiguousarray(array), device=device)

        bars, macro = tensor(panel.bars), tensor(panel.macro)
        self.state = market_state(bars, macro, tensor(panel.quality))
        self.sectors = tensor(panel.sectors)
        self.n_sectors = int(panel.sectors.max()) + 1
        op = bars[..., 0]
        i = torch.arange(len(op), device=device)[:, None]
        asof = torch.where(torch.isfinite(op), i, 0).cummax(0).values
        marks = op.gather(0, asof)
        self.returns = (marks[2:] / marks[1:-1] - 1).nan_to_num().float()
        rf = macro[2:, -1, 0] / macro[1:-1, -1, 0] - 1
        self.excess = self.returns - rf[:, None].float()
        self.borrow_days = tensor(np.diff(panel.dates.astype("datetime64[D]")).astype(np.float32)[1:])
        self.baseline = tensor(panel.baseline[2:]).float()

    def condition(self, model, rows):
        return model.condition(self.state.characteristics[rows], self.state.macro_windows[rows].contiguous())

    def risk(self, rows):
        return risk_for(
            self.state.beta[rows], self.state.variance[rows], self.state.eligible[rows], self.sectors, self.n_sectors
        )

    def fit(self, rows: np.ndarray, trial: Trial, seed: int, updates: int) -> Generator:
        dev = self.device
        with torch.random.fork_rng(devices=[dev] if dev.type == "cuda" else []):
            torch.manual_seed(seed)
            model = Generator(self.state.macro_windows.shape[-1]).to(dev)
            opt = torch.optim.Adam(model.parameters(), lr=0.002)
            test = adversary().to(dev) if trial.adversarial else None
            dual = torch.optim.Adam(test.parameters(), lr=0.002) if test is not None else None
            reviews, uses, resets, start = _training_reviews(rows, trial.cadence)
            review = torch.as_tensor(reviews, device=dev)
            gather = torch.as_tensor(uses, device=dev)
            first = torch.as_tensor(start, device=dev)[:, None]
            ref = torch.as_tensor(rows, device=dev)
            risk = self.risk(ref[review])
            stock_ret, excess = self.returns[ref], self.excess[ref]
            days, base = self.borrow_days[ref], self.baseline[ref]
            eligible = self.state.eligible[ref, :, None]
            count = eligible.sum(1, keepdim=True).clamp_min(1)
            if self.timing is not None:
                begin, end = torch.cuda.Event(enable_timing=True), torch.cuda.Event(enable_timing=True)
                begin.record()
            for _ in range(updates):
                opt.zero_grad(set_to_none=True)
                condition = self.condition(model, ref)
                weights = risk.project(model.raw(condition[review]))
                weights = review_books(weights, resets, trial.deadband)[0][gather]
                prev = torch.where(first, 0.0, torch.roll(weights, 1, dims=0))
                loss = kelly_loss(weights, prev, stock_ret, days, base, trial.fee_bp / 10_000)
                if test is not None and dual is not None:
                    test.train().requires_grad_(True)
                    dual.zero_grad(set_to_none=True)
                    source = condition.detach().requires_grad_(True)
                    output = test(source) * eligible
                    signs = 1.0 - 2.0 * torch.randint(2, output.shape, device=dev)
                    gradient = torch.autograd.grad((output * signs).sum(), source, create_graph=True)[0]
                    gradient_penalty = gradient.square().sum(-1).mean()
                    dual_loss = GP_WEIGHT * gradient_penalty - MOMENT_WEIGHT * sdf_moment_loss(
                        weights.detach(), excess, output / count
                    )
                    dual_loss.backward()
                    dual.step()
                    test.eval().requires_grad_(False)
                    loss = loss + MOMENT_WEIGHT * sdf_moment_loss(weights, excess, test(condition) * eligible / count)
                loss.backward()
                opt.step()
            if self.timing is not None:
                end.record()
                end.synchronize()
                self.timing.add(begin, end, updates)
            if not torch.isfinite(loss).item() or not all(torch.isfinite(p).all().item() for p in model.parameters()):
                raise ValueError(f"{trial.label}: non-finite Kelly/SDF fit at row {rows[-1]}, seed {seed}")
        return model.eval().requires_grad_(False)

    @torch.no_grad()
    def targets(self, models: tuple[Generator, ...], rows: torch.Tensor) -> torch.Tensor:
        risk = self.risk(rows)
        # Variance share is nonlinear; projecting only the individual seeds is insufficient.
        weights = [risk.project(model.raw(self.condition(model, rows)).double()) for model in models]
        return risk.project(torch.stack(weights).mean(0))

    def _check_risk(self, targets: torch.Tensor) -> None:
        state = self.state
        variance = targets.square() * state.variance
        share = variance.amax(1) / variance.sum(1).clamp_min(1e-30)
        exposures = {
            "gross": targets.abs().sum(1).max(),
            "sector": (targets @ torch.nn.functional.one_hot(self.sectors, self.n_sectors).double()).abs().max(),
            "dollar": targets.sum(1).abs().max(),
            "beta": (targets * state.beta).sum(1).abs().max(),
            "variance_share": share.max(),
        }
        actual = {key: value.item() for key, value in exposures.items()}
        if (
            not torch.isfinite(targets).all().item()
            or (targets[~state.eligible] != 0).any().item()
            or actual["gross"] > 1 + 1e-12
            or actual["variance_share"] > 0.10 + 1e-12
            or max(actual[k] for k in ("sector", "dollar", "beta")) > 1e-10
        ):
            raise ValueError(f"invalid ALPHA-37 projected target: {actual}")
        self.max_risk = {k: max(v, actual[k]) for k, v in self.max_risk.items()}
        self.max_eligible = int(state.eligible.any(0).sum().item())

    def build(self, trial: Trial, train: np.ndarray, updates: int) -> tuple[torch.Tensor, torch.Tensor]:
        if self.last_trial != trial:
            self.cache.clear()
            self.last_trial = trial
        n, n_stocks = self.state.eligible.shape
        targets = torch.zeros((n, n_stocks), dtype=torch.float64, device=self.device)
        self.tail = None
        schedule = refit_schedule(train)
        for k, (cut, rows) in enumerate(schedule):
            end = schedule[k + 1][0] if k + 1 < len(schedule) else n
            key = rows.tobytes()
            if key not in self.cache:
                self.cache[key] = tuple(self.fit(rows, trial, seed, updates) for seed in SEEDS)
            models = self.cache[key]
            # Fixed-size one-refit batches preserve the same CUDA algorithm on prefix rebuilds.
            for start in range(cut, end, REFIT):
                days = torch.arange(start, start + REFIT, device=self.device).clamp_max(n - 1)
                targets[start : min(start + REFIT, end)] = self.targets(models, days)[: min(REFIT, end - start)]
            self.tail = cut, models
        self._check_risk(targets)
        reviews = torch.arange(FIRST_REFIT, n, trial.cadence, device=self.device)
        mask = torch.zeros(n, device=self.device, dtype=torch.bool)
        if len(reviews):
            events = review_books(targets[reviews], (False,) * len(reviews), trial.deadband)[1]
            mask[reviews] = events
        if n >= FIRST_REFIT:
            # Explicitly initialize in cash; this does not depend on later reviews.
            mask[FIRST_REFIT - 1] = True
        return targets, mask

    @torch.no_grad()
    def checkpoint(self, path: torch.Tensor | None = None) -> tuple[bytes, dict]:
        if self.tail is None:
            raise ValueError("no ensemble to checkpoint")
        cut, models = self.tail
        output = BytesIO()
        torch.save({"refit_row": cut, "seeds": SEEDS, "generator": [model.state_dict() for model in models]}, output)
        raw = output.getvalue()
        states = torch.load(BytesIO(raw), map_location=self.device, weights_only=True)
        loaded = tuple(Generator(self.state.macro_windows.shape[-1]).to(self.device).eval() for _ in SEEDS)
        for model, state in zip(loaded, states["generator"], strict=True):
            model.load_state_dict(state, strict=True)
        n = len(self.panel.dates)
        days = torch.arange(cut, cut + REFIT, device=self.device).clamp_max(n - 1)
        before, after = (self.targets(ensemble, days)[: n - cut] for ensemble in (models, loaded))
        if not torch.equal(before, after) or (path is not None and not torch.equal(path[cut:], after)):
            raise ValueError("CUDA checkpoint changed model targets")
        return raw, {
            "sha256": hashlib.sha256(raw).hexdigest(),
            "refit_row": cut,
            "refit_session": str(self.panel.dates[cut]),
            "seeds": list(SEEDS),
            "parity_rows": len(after),
            "bitwise_target_parity": True,
        }


def fit_sizes(masks: list[np.ndarray]) -> list[int]:
    # Each (trial, admitted training prefix) is reused only on the unchanged tape.
    worlds = {rows.tobytes(): len(rows) for mask in masks for _, rows in refit_schedule(mask)}
    return list(worlds.values())
