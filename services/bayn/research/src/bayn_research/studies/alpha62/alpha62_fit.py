"""Train the three CUDA arms and refit masked, causal calibrations."""

from __future__ import annotations

import hashlib
import math
import re
import statistics
import time
from contextlib import nullcontext
from functools import partial

import numpy as np
import torch
from torch.utils.checkpoint import checkpoint

from bayn_research.kernels.batched_spd import solve_batched_spd
from bayn_research.studies.alpha62.alpha62_microstructure import (
    Microstructure,
    exact_episode,
    time_conv,
    tranche_targets,
)
from bayn_research.studies.alpha62.alpha62_protocol import (
    ARMS,
    CAPTURE_GROUP,
    HISTORY,
    LABEL,
    MAX_WINDOW_UPDATES,
    PRETRAIN_ENDS,
    PURGE,
    REFIT,
    SEEDS,
    STAGGER,
    TARGET_CUDA_SECONDS,
    TRANCHES,
    WARMUP,
)
from bayn_research.validation.portfolio import OpeningReplay

EPISODE = STAGGER * TRANCHES
EMA = 0.97
WINDOW_CUDA_SECONDS = TARGET_CUDA_SECONDS / (len(ARMS) * len(SEEDS) * len(PRETRAIN_ENDS))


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
        return solve_batched_spd(xx + eye, xy + eye[0])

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
            # This encoder has no stochastic layers. RNG bookkeeping is not part of the captured step.
            parts.append(checkpoint(model.day_embeddings, *args, use_reentrant=False, preserve_rng_state=False))
        else:
            parts.append(model.day_embeddings(*args))
    return torch.cat(parts)


def draw_starts(rng, end, n):
    return rng.integers(MIN_TRAIN_INDEX, end - EPISODE, size=n)


def episode_indices(first, hierarchical, end):
    def days(n):
        return torch.arange(n, device=first.device)

    decisions = first + days(TRANCHES)[:, None] * STAGGER
    rows = first + days(EPISODE)[:, None] + 1
    if hierarchical:
        window = first - HISTORY + 1 + days(HISTORY + (TRANCHES - 1) * STAGGER)
        local_decisions = HISTORY - 1 + days(TRANCHES) * STAGGER
    else:
        window = days(end)
        local_decisions = decisions.flatten()
    return window, decisions, local_decisions, rows


def portfolio_loss(scores, basis, risk, active, overnight, intraday, quoted, gaps, nuisance, macro):
    targets = tranche_targets(scores, basis, risk, active, 1)
    net, turnover = exact_episode(targets, overnight, intraday, quoted, gaps)
    sharpe = net.mean(0) / net.std(0).clamp_min(1e-6)
    loss = -net.log1p().mean() - 0.002 * sharpe.mean() + 0.0001 * turnover.mean()
    if nuisance is not None:
        exposure = (targets[..., None] * nuisance).sum(-2)
        centered = net - net.mean(0)
        m = macro - macro.mean(0)
        corr = (centered * m).sum(0) / (centered.norm(dim=0) * m.norm(dim=0)).clamp_min(1e-8)
        loss = loss + 0.001 * exposure.square().mean() + 0.0005 * corr.square().mean()
    return loss


class StepTiming:
    """CUDA event nodes measure one side of the scores boundary in the captured optimizer."""

    def __init__(self, region):
        self.encoder = region == "encoder"
        self.fwd_start, self.fwd_end, self.bwd_start, self.bwd_end = (
            torch.cuda.Event(enable_timing=True, external=True) for _ in range(4)
        )

    def start_encoder(self):
        if self.encoder:
            self.fwd_start.record()

    def at_scores(self, scores):
        def score_gradient(_grad):
            (self.bwd_start if self.encoder else self.bwd_end).record()

        scores.register_hook(score_gradient)
        (self.fwd_end if self.encoder else self.fwd_start).record()

    def start_backward(self):
        if not self.encoder:
            self.fwd_end.record()
            self.bwd_start.record()

    def finish_backward(self):
        if self.encoder:
            self.bwd_end.record()

    def read(self):
        return self.fwd_start.elapsed_time(self.fwd_end), self.bwd_start.elapsed_time(self.bwd_end)


def run_step(
    model, arm, features, g, inputs, macro, end, first, dtype, *, encode=embed, loss_fn=portfolio_loss, timing=None
):
    window, decisions, local_decisions, rows = episode_indices(first, model.hierarchical, end)
    if model.hierarchical:
        local = type(features)(
            *(x.index_select(0, window) for x in (features.slots, features.observed, features.daily))
        )
        eligible = g.admitted.index_select(0, window)
        stop = len(window)
    else:
        local, eligible, stop = features, g.admitted[:end], end
    if timing is not None:
        timing.start_encoder()
    with torch.autocast(device_type="cuda", dtype=dtype, cache_enabled=False):
        em = encode(model, local, 0, stop, training=True)
        scores = model.score(em, eligible, local_decisions).reshape(TRANCHES, len(first), -1)
    if timing is not None and timing.encoder:
        timing.at_scores(scores)
    basis, risk, active = g.basis[decisions].float(), g.risk[decisions].float(), g.admitted[decisions]
    o, i, q, days = inputs
    opening = (o[rows].float(), i[rows].float(), q[rows], days[rows - 1])
    penalty = (g.nuisance[decisions].float(), macro[rows].float()) if arm == ARMS[2] else (None, None)
    if timing is not None and not timing.encoder:
        timing.at_scores(scores)
    return loss_fn(scores, basis, risk, active, *opening, *penalty)


MIN_TRAIN_INDEX = 100


def checksum(model):
    sha = hashlib.sha256()
    for name, p in model.state_dict().items():
        sha.update(name.encode() + b"\0")
        sha.update(p.detach().cpu().contiguous().numpy().tobytes())
    return sha.hexdigest()


def train_one(
    arm,
    seed,
    features,
    g,
    inputs,
    macro,
    dtype,
    *,
    profile=False,
    convolution=time_conv,
    encode=embed,
    loss_fn=portfolio_loss,
    budget=WINDOW_CUDA_SECONDS,
    range_label=None,
    timed_region=None,
):
    device = features.slots.device
    torch.manual_seed(seed)
    model = Microstructure(arm, convolution=convolution).to(device)
    params = list(model.parameters())
    average = [p.detach().clone() for p in params]
    rate = torch.full((), 6e-5, device=device)
    optimizer = torch.optim.AdamW(params, lr=rate, weight_decay=0.02, fused=True, capturable=True)
    scaler = torch.amp.GradScaler("cuda", enabled=dtype == torch.float16, init_scale=256)
    rng = np.random.default_rng(seed)
    seconds, stage_steps, stage_events, stage_graphs = 0.0, [], [], []
    kernels = []
    step = partial(run_step, model, arm, features, g, inputs, macro, dtype=dtype, encode=encode, loss_fn=loss_fn)
    start, stop = (torch.cuda.Event(enable_timing=True) for _ in range(2))
    stream = torch.cuda.Stream(device=device)

    def train_step(end, starts, cursor, timing=None):
        # All replay-dependent state lives on CUDA. Only the learning rate and the queued count are set by the host.
        first = starts.index_select(0, cursor).squeeze(0)
        cursor.add_(1)
        loss = step(end, first, timing=timing)
        if timing is not None:
            timing.start_backward()
        scaler.scale(loss).backward()
        if timing is not None:
            timing.finish_backward()
        scaler.unscale_(optimizer)
        torch.nn.utils.clip_grad_norm_(params, 1.0)
        scaler.step(optimizer)
        scaler.update()
        with torch.no_grad():
            torch._foreach_lerp_(average, params, 1 - EMA)
        return loss.detach()

    for index, end in enumerate(PRETRAIN_ENDS):
        starts = torch.as_tensor(
            draw_starts(rng, end, (MAX_WINDOW_UPDATES, 1 if model.hierarchical else 32)), device=device
        )
        cursor = torch.zeros(1, device=device, dtype=torch.int64)
        rate.fill_(6e-5)
        stream.wait_stream(torch.cuda.current_stream())
        with torch.cuda.stream(stream):
            for _ in range(3):
                optimizer.zero_grad(set_to_none=True)
                train_step(end, starts, cursor)
            start.record()
            for _ in range(4):
                optimizer.zero_grad(set_to_none=True)
                train_step(end, starts, cursor)
            stop.record()
        torch.cuda.current_stream().wait_stream(stream)
        stop.synchronize()
        eager_step = start.elapsed_time(stop) / 4_000
        warmup_steps = 7
        if profile and index == 0:
            with torch.profiler.profile(activities=[torch.profiler.ProfilerActivity.CUDA]) as prof:
                optimizer.zero_grad(set_to_none=True)
                train_step(end, starts, cursor)
                torch.cuda.synchronize()
            kernels = sorted(
                {event.name[:200] for event in prof.events() if re.search(r"[hx]?mma|tensorop", event.name, re.I)}
            )[:12]
            warmup_steps += 1

        prior_updates = optimizer.state[params[0]]["step"].clone()
        optimizer.zero_grad(set_to_none=True)
        wall = time.monotonic()
        graph = torch.cuda.CUDAGraph()
        timing = StepTiming(timed_region) if timed_region else None
        with torch.cuda.graph(graph, stream=stream):
            loss = train_step(end, starts, cursor, timing=timing)
        capture_wall = time.monotonic() - wall
        duration, steps, per_step = 0.0, 0, max(1e-4, eager_step)
        forward, backward = [], []
        region = torch.cuda.nvtx.range(f"alpha62:{range_label}:{arm}:{end}") if range_label else nullcontext()
        with region:
            while duration < budget:
                progress = min(1, duration / budget)
                scale = (
                    max(0.1, progress / 0.1) if progress < 0.1 else 0.1 + 0.9 * (1 + math.cos(math.pi * progress)) / 2
                )
                rate.fill_(2e-4 * scale)
                n = min(CAPTURE_GROUP, max(1, int((budget - duration) / per_step)))
                if warmup_steps + steps + n > MAX_WINDOW_UPDATES:
                    raise RuntimeError("captured stage exhausted its registered episode table")
                start.record()
                for _ in range(n):
                    graph.replay()
                stop.record()
                stop.synchronize()
                elapsed = start.elapsed_time(stop) / 1000
                duration, steps = duration + elapsed, steps + n
                per_step = 0.75 * per_step + 0.25 * (elapsed / n)
                if timing is not None:
                    fwd, bwd = timing.read()
                    forward.append(fwd)
                    backward.append(bwd)
        if not torch.isfinite(loss).item():
            raise ValueError(f"nonfinite {arm}/{seed} loss at refit {end}")
        updates = int((optimizer.state[params[0]]["step"] - prior_updates).item())
        if not 3 <= updates <= steps or (dtype != torch.float16 and updates != steps):
            raise RuntimeError("captured AdamW state does not account for the actual replayed updates")
        seconds += duration
        stage_steps.append(updates)
        stage_events.append(round(duration, 3))
        stage_graphs.append(
            {
                "attempts": steps,
                "updates": updates,
                "eager_warmup_attempts": warmup_steps,
                "eager_seconds_per_step": eager_step,
                "graph_seconds_per_step": duration / steps,
                "graph_setup_seconds": capture_wall,
            }
        )
        if timing is not None:
            stage_graphs[-1][f"{timed_region}_timing"] = {
                "samples": len(forward),
                "forward_ms": statistics.median(forward),
                "backward_ms": statistics.median(backward),
            }
        print(
            f"{time.time():.0f} fit {arm} {seed} end={end} graph_updates={updates} cuda_seconds={duration:.2f} "
            f"eager_ms={eager_step * 1000:.2f} graph_ms={duration * 1000 / steps:.2f}",
            flush=True,
        )
        optimizer.zero_grad(set_to_none=True)
        del loss, graph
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
        "graph_stages": stage_graphs,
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
