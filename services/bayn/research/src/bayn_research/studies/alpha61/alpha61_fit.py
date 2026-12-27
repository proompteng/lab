"""Independent, expanding, digest-keyed CUDA refits for the ALPHA-61 builders."""

from __future__ import annotations

import hashlib
import io
from copy import copy
from dataclasses import replace
from pathlib import Path
from time import monotonic

import numpy as np
import torch

from bayn_research.studies.alpha61.alpha61_ca5 import (
    ConditionalAutoencoder,
    control_loss,
    pool_book,
    project,
    reconstruction_loss,
    tranche,
)
from bayn_research.studies.alpha61.alpha61_graph import MAX_STEPS, CapturedRefit
from bayn_research.studies.alpha61.alpha61_graph import plan as sample_plan
from bayn_research.studies.alpha61.alpha61_panel import Inputs, adjacencies, features, safe_div
from bayn_research.studies.alpha61.alpha61_protocol import (
    CADENCE,
    FIRST_FIT,
    GAP,
    HISTORY,
    LABELS,
    MAX_PARAMETERS,
    MIN_PARAMETERS,
    RECONSTRUCTION,
    REFIT,
    SEEDS,
    TARGET_SECONDS,
    TRANCHES,
    WARMUP,
)

VINTAGE = CADENCE * (TRANCHES - 1)
LABEL_END = VINTAGE + 1 + max(RECONSTRUCTION)
DECISIONS = np.arange(-VINTAGE, VINTAGE + 1, CADENCE)
INFERENCE_BLOCK = 128


def digest(raw):
    return hashlib.sha256(raw).hexdigest()


def refits(length):
    return tuple(range(WARMUP, length, REFIT))


def eligible_origins(fit, boundary, quoted_training):
    """Every decision and all its labels must be fit-admitted and mature at the refit."""
    admitted = np.r_[np.ones(WARMUP, dtype=bool), fit]
    last_exclusive = boundary - GAP
    origins = np.arange(FIRST_FIT + VINTAGE, last_exclusive - LABEL_END, dtype=np.int64)
    rejected = np.r_[0, np.cumsum(~admitted)]
    allowed = rejected[origins + LABEL_END + 1] == rejected[origins - VINTAGE]
    return origins[allowed & quoted_training[origins]]


def revision(first_difference, used_through, variant):
    return variant if first_difference <= used_through else "reference"


class CUDAData:
    def __init__(self, data: Inputs):
        self.features = values = features(data)
        op, cl = data.stocks[..., 0], data.stocks[..., 3]
        self.opens, self.closes = self.tensor(op, torch.float32), self.tensor(cl, torch.float32)
        self.x = self.tensor(values.stocks)
        self.chars = self.tensor(values.characteristics)
        self.macro = self.tensor(values.macro)
        self.available = self.tensor(values.available)
        self.basis = self.tensor(values.basis)
        self.basis32 = self.basis.float()
        self.trailing = self.tensor(values.trailing)
        self.peer = self.tensor(values.alpha50_beta)
        self.sectors = self.tensor(adjacencies())
        self.sectors32 = self.sectors.float()
        self.gaps = self.tensor(np.diff(data.dates.astype("datetime64[D]")).astype(np.float32))
        self.quote_windows = self._quote_windows(np.isfinite(op))
        self.positions = torch.as_tensor(DECISIONS, device="cuda")
        self.history_offsets = torch.arange(-VINTAGE - HISTORY + 1, VINTAGE + 1, device="cuda")
        self.local_decisions = self.positions + VINTAGE + HISTORY - 1
        self.horizons = torch.as_tensor(RECONSTRUCTION, device="cuda")
        self.holding_days = torch.arange(CADENCE, device="cuda")
        # No missing price can feed a payoff. Forecast eligibility uses the close-only available mask.
        labels = np.full((*op.shape, len(RECONSTRUCTION)), np.nan, dtype=np.float32)
        for i, h in enumerate(RECONSTRUCTION):
            labels[: -1 - h, :, i] = safe_div(op[1 + h :], op[1:-h]) - 1
        self.valid = self.tensor(np.isfinite(labels))
        self.labels = self.tensor(np.nan_to_num(labels))

    @staticmethod
    def tensor(a, dtype=None):
        return torch.as_tensor(a, dtype=dtype, device="cuda")

    @staticmethod
    def _quote_windows(quoted):
        valid = np.zeros(len(quoted), dtype=bool)
        origins = np.arange(FIRST_FIT + VINTAGE, len(quoted) - LABEL_END)
        dates = origins[:, None] + DECISIONS
        for j in range(TRANCHES):
            signal = origins + j * CADENCE
            could_hold = quoted[dates[:, j : j + TRANCHES]].any(axis=1)
            through_next_open = quoted[signal[:, None] + 1 + np.arange(CADENCE + 1)].all(axis=1)
            if j == 0:
                valid[origins] = True
            valid[origins] &= (~could_hold | through_next_open).all(axis=1)
        return valid

    def model_args(self, start, end, rows):
        local = rows - start
        return (self.x[start:end], self.chars[rows], self.macro[rows], self.available[rows], self.trailing[rows], local)

    def training(self, model, origin, dtype):
        rows = self.positions + origin
        labels, valid = self.labels[rows], self.valid[rows] & self.available[rows, :, None]
        with torch.amp.autocast("cuda", dtype=dtype, cache_enabled=False):
            scores, gross, prior, posterior, factors = model(
                self.x[origin + self.history_offsets],
                self.chars[rows],
                self.macro[rows],
                self.available[rows],
                self.trailing[rows],
                self.local_decisions,
                realized=labels,
            )
        near = slice(TRANCHES - 1, None)
        available, basis = self.available[rows], self.basis32[rows]
        scores, gross = scores.float(), gross.float()
        fresh = tranche(scores, gross, basis, available, self.sectors32)
        # Training and inference use the same rolling four-vintage allocation.
        vintages = torch.stack([fresh[j : j + TRANCHES].mean(0) for j in range(TRANCHES)])
        target = project(vintages, basis[near], available[near], self.sectors32, gross[near])
        execution = rows[near, None] + 1 + self.holding_days
        opening = self.opens[execution[:, :1]]
        close_marks = self.closes[execution] / opening
        end_marks = self.opens[execution[:, -1] + 1] / opening.squeeze(1)
        # Invalid marks can only belong to assets that are excluded from that block.
        close_marks = torch.nan_to_num(close_marks, nan=1)
        end_marks = torch.nan_to_num(end_marks, nan=1)
        loss = control_loss(target, close_marks, end_marks, self.gaps[execution])
        loss += reconstruction_loss(prior.float(), posterior.float(), factors.float(), labels, valid)
        if model.arm == 2:
            loss += 0.5 * (self.peer[rows[near]].mul(target).sum(-1)).square().mean()
        return loss


def parameters(model):
    return sum(p.numel() for p in model.parameters())


class RefitEngine:
    def __init__(self, inputs, directory: Path, dtype):
        self.inputs = inputs
        self.data = CUDAData(inputs)
        self.directory = directory
        directory.mkdir()
        self.dtype = dtype
        self.steps = None
        self.per_arm = [0.0] * len(LABELS)
        self.training_intervals = []
        self.step_counts = [0] * len(LABELS)
        self.forecasts = {}
        self.checkpoints = {}
        self.shape = (self.data.x.shape[-1], self.data.chars.shape[-1], self.data.macro.shape[-1])
        self.calibration = None
        self.graph_data = copy(self.data)
        self.graph_fields = tuple(name for name, tensor in vars(self.data).items() if isinstance(tensor, torch.Tensor))
        for name in self.graph_fields:
            setattr(self.graph_data, name, getattr(self.data, name).clone())
        self.graph_input = self.data
        self.trainers = []
        self.predictors = []

    def model(self, arm, seed, *, device="cuda"):
        torch.manual_seed(seed)
        return ConditionalAutoencoder(arm, *self.shape).to(device)

    def load_graph_inputs(self, gpu):
        if self.graph_input is gpu:
            return
        for name in self.graph_fields:
            getattr(self.graph_data, name).copy_(getattr(gpu, name))
        self.graph_input = gpu

    def plan(self, fit, changes, variant, gpu):
        previous = None
        ancestors = []
        for start in refits(len(self.inputs.dates)):
            origins = eligible_origins(fit, start, gpu.quote_windows)
            if not len(origins):
                raise ValueError("no mature four-tranche training trajectory at registered refit")
            change = revision(changes, int(origins[-1] + LABEL_END), variant)
            # Identical training origins without an intervening data change do not justify another fit.
            fingerprint = digest(origins.tobytes() + change.encode())
            if not ancestors or fingerprint != ancestors[-1][0]:
                name = digest(f"{previous or ''}:{fingerprint}".encode())
                ancestors.append((fingerprint, name, previous, origins))
                previous = name
            yield start, ancestors[-1][1:]

    def calibrate(self, mask, folds, probes):
        valid = eligible_origins(mask, WARMUP, self.data.quote_windows)
        seconds, counts, events, profiled = [], [], [], []
        for arm in range(len(LABELS)):
            model = self.model(arm, SEEDS[0])
            count = parameters(model)
            if not MIN_PARAMETERS <= count <= MAX_PARAMETERS:
                raise ValueError(f"{LABELS[arm]}: {count} parameters outside the preregistered scale")
            counts.append(count)
            trainer = CapturedRefit(self.graph_data, model, self.dtype, valid[0])
            self.trainers.append(trainer)
            self.predictors.append(self.model(arm, SEEDS[0]).eval())
            initial = self.model(arm, SEEDS[0], device="cpu").state_dict()
            sample = sample_plan(valid, 16, SEEDS[0])
            trainer.reset(initial)
            n = trainer.load_schedule(sample)
            trainer.replay(n)
            expected = trainer.ema.clone()
            trainer.reset(initial)
            n = trainer.load_schedule(sample)
            if arm == 0:
                with torch.profiler.profile(
                    activities=[torch.profiler.ProfilerActivity.CPU, torch.profiler.ProfilerActivity.CUDA]
                ) as profile:
                    trainer.replay(n)
                profiled = sorted(
                    {
                        event.name
                        for event in profile.events()
                        if event.device_type == torch.autograd.DeviceType.CUDA
                        and any(
                            name in event.name.lower() for name in ("xmma", "hmma", "tensorop", "mma.sync", "wgmma")
                        )
                    }
                )[:8]
            else:
                trainer.replay(n)
            if not torch.equal(trainer.ema, expected):
                raise ValueError(f"{LABELS[arm]} graph state reset does not reproduce the independently seeded update")
            timed = sample_plan(valid, 64, SEEDS[1])
            trainer.reset(initial)
            n = trainer.load_schedule(timed)
            begin, end = torch.cuda.Event(enable_timing=True), torch.cuda.Event(enable_timing=True)
            torch.cuda.synchronize()
            begin.record()
            clock = monotonic()
            trainer.replay(n)
            end.record()
            torch.cuda.synchronize()
            seconds.append((monotonic() - clock) / n)
            events.append(begin.elapsed_time(end) / (1000 * n))
            print(f"{LABELS[arm]} CUDA graph reset reproduced, {seconds[-1]:.5f} s/update", flush=True)

        def keys(fit, pivot, tag):
            return {plan[0] for _, plan in self.plan(fit, pivot, tag, self.data)}

        original = keys(mask, len(self.inputs.dates), "reference")
        for fit in folds:
            original |= keys(fit, len(self.inputs.dates), "reference")
        full_probes, fold_probes = set(), set()
        for i, (fit, pivot, full) in enumerate(probes):
            group = full_probes if full else fold_probes
            group.update(keys(fit, pivot, f"probe-{i}") - original)
        # All arms get the same nominal work budget, reserving fitting for the selected arm's fold probes.
        estimated = (len(original) + len(full_probes) + len(fold_probes) / len(LABELS)) * len(SEEDS)
        self.steps = [
            max(4, min(MAX_STEPS, round(TARGET_SECONDS / (len(LABELS) * estimated * sec)))) for sec in seconds
        ]
        self.calibration = {
            "steps_per_refit": self.steps,
            "step_wall_seconds": seconds,
            "step_cuda_event_seconds": events,
            "parameters": counts,
            "reference_refit_keys": len(original),
            "full_price_probe_keys": len(full_probes),
            "selected_fold_probe_keys": len(fold_probes),
            "tensor_core_kernel_sample": profiled,
            "scheduling": "cuda-graph",
            "bitwise_graph_reset_arms": len(LABELS),
        }
        print("warmup_benchmark", self.calibration, flush=True)

    def fit(self, gpu, arm, seed, plan):
        name, previous, origins = plan
        key = (arm, seed, name)
        path = self.directory / f"{arm}-{seed}-{name}.pt"
        if key in self.checkpoints:
            return torch.load(path, weights_only=True, mmap=True)
        if previous:
            parent = self.directory / f"{arm}-{seed}-{previous}.pt"
            initial = torch.load(parent, weights_only=True, mmap=True)
        else:
            initial = self.model(arm, seed, device="cpu").state_dict()
        self.load_graph_inputs(gpu)
        trainer = self.trainers[arm]
        trainer.reset(initial)
        steps = self.steps[arm]
        count = trainer.load_schedule(sample_plan(origins, steps, seed))
        torch.cuda.synchronize()
        clock = monotonic()
        trainer.replay(count)
        end = monotonic()
        self.training_intervals.append((clock, end))
        self.per_arm[arm] += end - clock
        self.step_counts[arm] += steps
        state = trainer.checkpoint()
        with io.BytesIO() as stream:
            torch.save(state, stream)
            raw = stream.getvalue()
            path.write_bytes(raw)
            self.checkpoints[key] = digest(raw)
        return state

    @torch.no_grad()
    def forecast(self, gpu, arm, state, start, end):
        # Cached and new fits use the identical frozen inference model and input addresses.
        self.load_graph_inputs(gpu)
        model = self.predictors[arm]
        model.load_state_dict(state)
        return self.infer(self.graph_data, model, start, end)

    @torch.no_grad()
    def infer(self, gpu, model, start, end):
        model.eval()
        x, gain = [], []
        for first in range(start, end, INFERENCE_BLOCK):
            last = min(first + INFERENCE_BLOCK, end)
            rows = torch.arange(first, last, device="cuda")
            with torch.amp.autocast("cuda", dtype=self.dtype):
                scores, gross = model(*gpu.model_args(first - HISTORY + 1, last, rows))
            x.append(tranche(scores.double(), gross.double(), gpu.basis[rows], gpu.available[rows], gpu.sectors))
            gain.append(gross.double())
        return torch.cat(x), torch.cat(gain)

    def path(self, arm, fit, *, alternate=None, pivot=None):
        if alternate is None:
            gpu, pivot, variant = self.data, len(self.inputs.dates), "reference"
        else:
            variant = digest(alternate.tobytes())
            stocks = np.concatenate((self.inputs.stocks[:WARMUP], alternate))
            gpu = CUDAData(replace(self.inputs, market=replace(self.inputs.market, stocks=stocks)))
        bounds = (*refits(len(self.inputs.dates))[1:], len(self.inputs.dates))
        tranches, gross, audit = [], [], []
        for (start, plan), end in zip(self.plan(fit, pivot, variant, gpu), bounds, strict=True):
            name, _, origins = plan
            key = (arm, start, name, revision(pivot, end - 1, variant))
            if key not in self.forecasts:
                weight, gate = None, None
                for seed in SEEDS:
                    state = self.fit(gpu, arm, seed, plan)
                    w, g = self.forecast(gpu, arm, state, start, end)
                    weight, gate = (w, g) if weight is None else (weight + w, gate + g)
                    del state
                self.forecasts[key] = ((weight / len(SEEDS)).cpu().numpy(), (gate / len(SEEDS)).cpu().numpy())
                print(
                    f"{LABELS[arm]} refit {start} on {len(origins)} origins; "
                    f"{sum(self.step_counts)} updates, {sum(self.per_arm):.1f}s training",
                    flush=True,
                )
            w, g = self.forecasts[key]
            tranches.append(w)
            gross.append(g)
            audit.append(
                {
                    "refit": start,
                    "origin_count": len(origins),
                    "last_label": int(origins[-1] + LABEL_END),
                    "origin_sha256": digest(origins.tobytes()),
                    "seed_checkpoint_sha256": [self.checkpoints[arm, seed, name] for seed in SEEDS],
                }
            )
        with torch.no_grad():
            book = (
                pool_book(
                    self.data.tensor(np.concatenate(tranches)),
                    gpu.basis[WARMUP:],
                    gpu.available[WARMUP:],
                    gpu.sectors,
                    self.data.tensor(np.concatenate(gross)),
                )
                .cpu()
                .numpy()
            )
        return book, audit
