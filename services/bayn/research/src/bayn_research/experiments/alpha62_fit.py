"""Train the three CUDA arms and refit masked, causal calibrations."""

from __future__ import annotations

import hashlib
import math
import re
import time
from functools import partial

import numpy as np
import torch
from torch.utils.checkpoint import checkpoint

from bayn_research.experiments.alpha62_protocol import (
    ARMS,
    HISTORY,
    LABEL,
    PRETRAIN_ENDS,
    PURGE,
    REFIT,
    SEEDS,
    STAGGER,
    TARGET_CUDA_SECONDS,
    TRANCHES,
    WARMUP,
)
from bayn_research.models.alpha62_microstructure import Microstructure, exact_episode, tranche_targets
from bayn_research.validation.portfolio import OpeningReplay

EPISODE = STAGGER * TRANCHES
EMA = 0.97


def opening_inputs(replay, device):
    return tuple(
        torch.as_tensor(x, device=device) for x in (replay.overnight, replay.intraday, replay.quoted, replay.days)
    )


def fit_mask(review):
    fit = np.zeros(WARMUP + len(review), dtype=bool)
    fit[: PRETRAIN_ENDS[-1]] = True
    fit[WARMUP:] = review
    return fit


def calibration_labels(replay, device):
    overnight, intraday, quoted, _ = opening_inputs(replay, device)
    session = (overnight * intraday).log()
    last = session[2:].unfold(0, LABEL - 1, 1).sum(-1)
    net = 50 * (intraday[1 : 1 + len(last)].log() + last).clamp(-0.4, 0.4)
    good = quoted.unfold(0, LABEL + 1, 1).all(-1)
    return net, good


def complete_labels(train, horizon=LABEL):
    return torch.as_tensor(train).unfold(0, horizon + 1, 1).all(-1)


def admitted_starts(train, refit, horizon=LABEL):
    """A label is known only when its far endpoint precedes the fit gap."""
    complete = complete_labels(train, horizon)
    return complete & (torch.arange(len(complete), device=complete.device) + horizon < refit - PURGE)


def center(scores, listed):
    n = listed.sum(-1, keepdim=True).clamp_min(1)
    centered = torch.where(listed, scores - scores.sum(-1, keepdim=True) / n, 0)
    return (centered / (centered.square().sum(-1, keepdim=True) / n).clamp_min(1e-9).sqrt()).clamp(-4, 4)


class Calibrator:
    """Reuse only immutable, close-known embeddings; remake all fit statistics for shocked inputs."""

    def __init__(self, raw, geo, replay):
        self.geo = geo
        self.raw = center(raw.double().masked_fill(~geo.admitted, 0), geo.admitted)
        self.design = self.raw[..., None] * geo.context
        labels, good = calibration_labels(replay, raw.device)
        x = self.design[:, : len(labels)]
        keep = good & geo.admitted[: len(labels)]
        target = center(labels.masked_fill(~keep, 0), keep)
        self.xx = torch.einsum("stni,stnj->stij", x, torch.where(keep[..., None], x, 0))
        self.xy = torch.einsum("stni,tn->sti", x, target)

    def coefficients(self, fit, checkpoints):
        train = torch.as_tensor(fit, device=self.raw.device)
        allowed = torch.stack([admitted_starts(train, time_index) for time_index in checkpoints]).to(self.raw.dtype)
        xx = torch.einsum("rt,stij->rsij", allowed, self.xx)
        xy = torch.einsum("rt,sti->rsi", allowed, self.xy)
        # Shrink toward the unchanged neural score, with the same prior in every fold.
        eye = torch.eye(xx.shape[-1], dtype=xx.dtype, device=xx.device) * 128
        return torch.linalg.solve(xx + eye, (xy + eye[0])[..., None]).squeeze(-1)

    def book(self, fit):
        checkpoints = tuple(range(WARMUP, self.design.shape[1], REFIT))
        coefficients = self.coefficients(fit, checkpoints)
        coef_day = torch.arange(len(self.geo.risk), device=self.raw.device)
        coef_day = ((coef_day - WARMUP) // REFIT).clamp_min(0)
        scores = torch.einsum("stni,tsi->stn", self.design, coefficients[coef_day])
        scores = center(scores, self.geo.admitted).reshape(len(ARMS), len(SEEDS), *scores.shape[1:]).mean(1)
        scores = scores[:, WARMUP:]
        g = self.geo
        geo = (g.basis[WARMUP:], g.risk[WARMUP:], g.admitted[WARMUP:])
        weights = torch.stack([tranche_targets(s, *geo, STAGGER) for s in scores])
        return weights, coefficients


def embed(model, features, start, stop, *, training):
    parts = []
    for lo in range(start, stop, 10 if model.hierarchical else stop - start):
        d = slice(lo, min(lo + 10, stop) if model.hierarchical else stop)
        args = features.slots[d], features.observed[d], features.daily[d]
        if training and model.hierarchical:
            parts.append(checkpoint(model.day_embeddings, *args, use_reentrant=False))
        else:
            parts.append(model.day_embeddings(*args))
    return torch.cat(parts)


def run_step(model, arm, features, g, inputs, macro, end, rng, dtype):
    device = g.risk.device
    n = 1 if model.hierarchical else 32
    first = rng.integers(MIN_TRAIN_INDEX, end - EPISODE, size=n)
    decisions = torch.as_tensor(first[None, :] + np.arange(TRANCHES)[:, None] * STAGGER, device=device)
    if model.hierarchical:
        lo, hi = int(first[0]) - HISTORY + 1, int(first[0]) + (TRANCHES - 1) * STAGGER + 1
    else:
        lo, hi = 0, end
    with torch.autocast(device_type="cuda", dtype=dtype):
        em = embed(model, features, lo, hi, training=True)
        scores = model.score(em, g.admitted[lo:hi], decisions.flatten() - lo).reshape(TRANCHES, n, -1)
    basis, risk, active = g.basis[decisions].float(), g.risk[decisions].float(), g.admitted[decisions]
    targets = tranche_targets(scores, basis, risk, active, 1)
    rows = torch.as_tensor(first[None, :] + np.arange(1, EPISODE + 1)[:, None], device=device)
    o, i, q, days = inputs
    net, turnover = exact_episode(targets, o[rows].float(), i[rows].float(), q[rows], days[rows - 1])
    sharpe = net.mean(0) / net.std(0).clamp_min(1e-6)
    loss = -net.log1p().mean() - 0.002 * sharpe.mean() + 0.0001 * turnover.mean()
    if arm == ARMS[2]:
        exposure = (targets[..., None] * g.nuisance[decisions].float()).sum(-2)
        m = macro[rows].float()
        centered = net - net.mean(0)
        m = m - m.mean(0)
        corr = (centered * m).sum(0) / (centered.norm(dim=0) * m.norm(dim=0)).clamp_min(1e-8)
        loss = loss + 0.001 * exposure.square().mean() + 0.0005 * corr.square().mean()
    return loss


MIN_TRAIN_INDEX = 100


def checksum(model):
    sha = hashlib.sha256()
    for name, p in model.state_dict().items():
        sha.update(name.encode() + b"\0")
        sha.update(p.detach().cpu().contiguous().numpy().tobytes())
    return sha.hexdigest()


def train_one(arm, seed, features, g, inputs, macro, dtype, *, profile=False):
    device = features.slots.device
    torch.manual_seed(seed)
    model = Microstructure(arm).to(device)
    params = list(model.parameters())
    average = [p.detach().clone() for p in params]
    optimizer = torch.optim.AdamW(params, lr=2e-4, weight_decay=0.02, fused=True)
    scaler = torch.amp.GradScaler("cuda", enabled=dtype == torch.float16, init_scale=256)
    rng = np.random.default_rng(seed)
    seconds, stage_steps, stage_events = 0.0, [], []
    kernels = []
    step = partial(run_step, model, arm, features, g, inputs, macro, rng=rng, dtype=dtype)
    start, stop = (torch.cuda.Event(enable_timing=True) for _ in range(2))

    def train_step(end, lr):
        optimizer.param_groups[0]["lr"] = lr
        optimizer.zero_grad(set_to_none=True)
        loss = step(end)
        scaler.scale(loss).backward()
        scaler.unscale_(optimizer)
        torch.nn.utils.clip_grad_norm_(params, 1.0)
        scaler.step(optimizer)
        scaler.update()
        with torch.no_grad():
            torch._foreach_lerp_(average, params, 1 - EMA)
        return loss.detach()

    budget = TARGET_CUDA_SECONDS / (len(ARMS) * len(SEEDS) * len(PRETRAIN_ENDS))
    for index, end in enumerate(PRETRAIN_ENDS):
        start.record()
        loss = train_step(end, 6e-5)
        stop.record()
        stop.synchronize()
        per_step = max(1e-4, start.elapsed_time(stop) / 1000)
        duration, steps = per_step, 1
        # At least three actual updates per window; never repeat dummy kernels to meet the budget.
        while duration < budget or steps < 3:
            progress = min(1, duration / budget)
            scale = progress / 0.1 if progress < 0.1 else 0.1 + 0.9 * (1 + math.cos(math.pi * progress)) / 2
            n = min(8, max(1, int((budget - duration) / per_step)))
            start.record()
            for _ in range(n):
                loss = train_step(end, 2e-4 * scale)
            stop.record()
            stop.synchronize()
            elapsed = start.elapsed_time(stop) / 1000
            duration, steps = duration + elapsed, steps + n
            per_step = 0.75 * per_step + 0.25 * (elapsed / n)
        if not torch.isfinite(loss).item():
            raise ValueError(f"nonfinite {arm}/{seed} loss at refit {end}")
        if profile and index == 0:
            # A real additional optimizer update exercises the same kernels as the timed path.
            with torch.profiler.profile(activities=[torch.profiler.ProfilerActivity.CUDA]) as prof:
                train_step(end, 2e-5)
                torch.cuda.synchronize()
            kernels = sorted(
                {event.name[:200] for event in prof.events() if re.search(r"[hx]?mma|tensorop", event.name, re.I)}
            )[:12]
            steps += 1
        seconds += duration
        stage_steps.append(steps)
        stage_events.append(round(duration, 3))
        print(f"{time.time():.0f} fit {arm} {seed} end={end} steps={steps} cuda_seconds={duration:.2f}", flush=True)
    with torch.no_grad():
        torch._foreach_copy_(params, average)
    model.eval()
    return model, {
        "arm": arm,
        "seed": seed,
        "parameters": sum(p.numel() for p in params),
        "checkpoint_sha256": checksum(model),
        "steps": stage_steps,
        "stage_cuda_seconds": stage_events,
        "cuda_seconds": seconds,
        "tensor_core_kernel_samples": kernels,
    }


def train(data, features, g, dtype):
    if features.slots.device.type != "cuda" or not torch.cuda.is_available():
        raise RuntimeError("ALPHA-62 has no CPU training path")
    models, traces = [], []
    device = features.slots.device
    opening = opening_inputs(OpeningReplay(data.dates, data.bars), device)
    macro = torch.as_tensor(data.baseline[:, 1], device=device)
    for arm in ARMS:
        for seed in SEEDS:
            model, trace = train_one(arm, seed, features, g, opening, macro, dtype, profile=seed == SEEDS[0])
            models.append(model)
            traces.append(trace)
    return models, traces
