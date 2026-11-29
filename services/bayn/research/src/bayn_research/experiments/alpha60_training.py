"""Walk-forward CUDA fitting and causal replay of ALPHA-60 model states."""

import hashlib
import math
from copy import deepcopy
from dataclasses import dataclass
from time import monotonic

import numpy as np
import torch

from bayn_research.experiments.alpha60_features import Inputs
from bayn_research.experiments.alpha60_protocol import (
    BATCH,
    BORROW,
    CADENCE,
    CLIP,
    EPOCH_MAX,
    EPOCH_MIN,
    EPOCH_TARGET,
    FEE,
    FIT_DECISIONS,
    L2,
    LR,
    MACRO_BETA,
    MODELS,
    PURGE,
    REFIT,
    SEEDS,
    WARMUP,
    WEIGHT_DECAY,
    WINDOW,
    WORKER_SECONDS,
)
from bayn_research.models.alpha49_tranches import standardize
from bayn_research.models.alpha60_st_transformer import FactorGraphTransformer, training_size

INFERENCE_BATCH = 24


def admissible_training(fit):
    """Include the entire lookback and realized holding interval, not just the review date."""
    daily = np.lib.stride_tricks.sliding_window_view(fit, WINDOW + CADENCE).all(axis=-1)
    reviews = np.flatnonzero(daily) + WINDOW - 1
    return reviews[(reviews >= MACRO_BETA) & ((reviews - WARMUP) % CADENCE == 0)]


def label_plan(fit, quotes):
    days = admissible_training(fit)

    def before(refit):
        mature = days[days + CADENCE <= refit]
        return mature[quotes[mature]][-FIT_DECISIONS:]

    return before


def fit_mask(review_fit, *, extends_purge):
    warmup = np.ones(WARMUP, dtype=bool)
    if extends_purge:
        warmup[-PURGE:] = False
    return np.concatenate((warmup, review_fit))


def refits(length):
    return np.arange(WARMUP, length, REFIT)


def epoch_schedule(epochs, stages):
    return np.diff(np.arange(stages + 1) * epochs // stages)


def holding_loss(weights, days, labels, borrow):
    # Every contiguous path pays its opening trade. Never net a training trade across a fold gap.
    prev = torch.nn.functional.pad(weights[:-1], (0, 0, 1, 0))
    connected = torch.nn.functional.pad(torch.diff(days) == CADENCE, (1, 0))
    turnover = (weights - prev * connected[:, None]).abs().sum(dim=-1)
    returns = (weights * labels).sum(dim=-1) - FEE * turnover
    net = returns - BORROW * borrow * weights.clamp(max=0).abs().sum(dim=-1)
    return -net.mean() / (net.var(correction=0) + 1e-8).sqrt() - 0.5 * torch.log1p(net).mean()


def training_tranches(score, days, risk):
    tranche = training_size(score.tanh()[:, None], risk).squeeze(1)
    offsets = torch.arange(4, device=days.device)
    source = (torch.arange(len(days), device=days.device)[:, None] - offsets).clamp_min(0)
    adjacent = days[source] == days[:, None] - CADENCE * offsets
    overlapping = (tranche[source] * adjacent[..., None]).sum(dim=1) / adjacent.sum(dim=1, keepdim=True)
    return training_size(overlapping[:, None], risk).squeeze(1)


@dataclass
class Trainer:
    network: FactorGraphTransformer
    optimizer: torch.optim.AdamW
    scaler: torch.amp.GradScaler
    dtype: torch.dtype
    parameters: int

    @classmethod
    def open(cls, structure, seed, dtype):
        torch.manual_seed(seed)
        network = FactorGraphTransformer(structure).to("cuda")
        parameters = sum(p.numel() for p in network.parameters())
        return cls(
            network,
            torch.optim.AdamW(network.parameters(), lr=LR, weight_decay=WEIGHT_DECAY, fused=True),
            torch.amp.GradScaler("cuda", enabled=(dtype == torch.float16)),
            dtype,
            parameters,
        )

    def step(self, data, days):
        self.optimizer.zero_grad(set_to_none=True)
        with torch.autocast("cuda", dtype=self.dtype):
            score = self.network(*data.inputs(days))
        target = training_tranches(score, days, data.risk.rows(days))
        loss = holding_loss(target, days, data.labels[days], data.borrow[days])
        l2 = torch.stack([p.square().sum() for p in self.network.parameters()]).sum() / self.parameters
        loss = loss + L2 * l2
        self.scaler.scale(loss).backward()
        self.scaler.unscale_(self.optimizer)
        torch.nn.utils.clip_grad_norm_(self.network.parameters(), CLIP, foreach=True)
        self.scaler.step(self.optimizer)
        self.scaler.update()
        return loss.detach()

    def fit(self, data, batches, start_epoch, count, total_epochs, seed):
        self.network.train()
        events = [torch.cuda.Event(enable_timing=True) for _ in range(2)]
        events[0].record()
        for epoch in range(start_epoch, start_epoch + count):
            torch.manual_seed(seed + 10_000 * (1 + epoch))
            self.optimizer.param_groups[0]["lr"] = LR * (1 + math.cos(math.pi * epoch / total_epochs)) / 2
            for days in batches:
                loss = self.step(data, days)
        events[1].record()
        events[1].synchronize()
        value = loss.item()
        if not math.isfinite(value):
            raise ValueError("non-finite ALPHA-60 portfolio objective")
        return events[0].elapsed_time(events[1]) / 1000, value

    @torch.inference_mode()
    def predict(self, data, start, stop, end):
        self.network.eval()
        predictions = []
        with torch.autocast("cuda", dtype=self.dtype):
            for left in range(start, min(end, stop), INFERENCE_BATCH):
                right = min(left + INFERENCE_BATCH, stop)
                days = torch.arange(left, right, device="cuda")
                predictions.append(self.network(*data.inputs(days))[: max(0, min(right, end) - left)])
        return torch.cat(predictions)


def batches(days):
    return tuple(torch.as_tensor(days[i : i + BATCH], device="cuda") for i in range(0, len(days), BATCH))


@dataclass(frozen=True)
class Probe:
    name: str
    data: Inputs
    pivot: int
    end: int
    models: tuple[str, ...]

    def check_prefix(self, base):
        # A shared checkpoint is legal only when every tensor consumed by its causal prefix matches.
        pairs = [
            (getattr(base, name)[: self.pivot], getattr(self.data, name)[: self.pivot])
            for name in ("stock", "quoted", "correlation", "macro", "context", "macro_present", "quality")
        ]
        pairs.extend(
            (getattr(base.risk, name)[: self.pivot], getattr(self.data.risk, name)[: self.pivot])
            for name in ("available", "beta", "macro_beta", "basis", "history", "diagonal")
        )
        maturity = self.pivot - CADENCE
        pairs.append((base.labels[:maturity], self.data.labels[:maturity]))
        pairs.append((base.borrow[:maturity], self.data.borrow[:maturity]))

        def equal(left, right):
            return torch.equal(left.contiguous().view(torch.uint8), right.contiguous().view(torch.uint8))

        if not all(equal(left, right) for left, right in pairs) or not np.array_equal(
            base.label_quoted[:maturity], self.data.label_quoted[:maturity]
        ):
            raise ValueError(f"{self.name} altered an input in the unperturbed training or inference prefix")


def calibrate(data, mask, dtype, started, *, splits):
    """Calibrate the 35-45 epoch budget on the admitted CUDA graph, without selecting on outcomes."""
    settings = []
    for structure in MODELS:
        trainer = Trainer.open(structure, SEEDS[0], dtype)
        indices = label_plan(mask, data.label_quoted)(refits(len(mask))[len(refits(len(mask))) // 2])
        subset = batches(indices)[0:1]
        trainer.fit(data, subset, 0, 2, EPOCH_TARGET, SEEDS[0])
        elapsed, _ = trainer.fit(data, subset, 0, 4, EPOCH_TARGET, SEEDS[0])
        torch.cuda.synchronize()
        start = monotonic()
        trainer.predict(data, WARMUP, WARMUP + 2 * INFERENCE_BATCH, len(mask))
        torch.cuda.synchronize()
        settings.append(
            {
                "model": structure,
                "parameters": trainer.parameters,
                "training_batch_seconds": elapsed / 4,
                "inference_batch_seconds": (monotonic() - start) / 2,
            }
        )
    step = sum(row["training_batch_seconds"] for row in settings)
    predict = sum(row["inference_batch_seconds"] for row in settings)
    # Detailed probes execute only crossing/suffix batches. The stock-only canonical probe
    # continues a changed model to the end, so allow extra time for that fit and for replay.
    fits = splits * len(SEEDS)
    inference = math.ceil((len(mask) - WARMUP) / INFERENCE_BATCH) * predict * fits
    count = fits * math.ceil(FIT_DECISIONS / BATCH)
    projected = {epoch: inference * 1.4 + count * step * epoch * 1.3 for epoch in range(EPOCH_MIN, EPOCH_MAX + 1)}
    remaining = WORKER_SECONDS - (monotonic() - started) - 120
    # Aim for the nominal schedule; lengthen to the maximum when there is time.
    safe = [epoch for epoch, seconds in projected.items() if seconds <= remaining]
    epochs = max(safe, default=EPOCH_MIN)
    print(f"CUDA calibration: {settings}; {epochs} epochs, estimated {projected[epochs]:.1f}s", flush=True)
    return epochs, settings


def digest_state(model):
    h = hashlib.sha256()
    for name, p in model.state_dict().items():
        h.update(name.encode() + b"\0")
        h.update(p.detach().cpu().contiguous().numpy().tobytes())
    return h.hexdigest()


def stats_gpu():
    import subprocess

    query = "utilization.gpu,memory.used,memory.total"
    output = subprocess.check_output(
        ["nvidia-smi", f"--query-gpu={query}", "--format=csv,noheader,nounits", "--id=0"],
        text=True,
        timeout=5,
    )
    used, vram, total = map(int, output.strip().split(","))
    return dict(gpu_util_pct=used, vram_mib=vram, vram_total_mib=total)


def fit_paths(data, mask, probes, *, epochs, dtype, label, started):
    """Only diverge from a bitwise-checked checkpoint once a changed label has matured."""
    for probe in probes:
        probe.check_prefix(data)
    starts = refits(len(mask))
    stops = np.r_[starts[1:], len(mask)]
    schedule = epoch_schedule(epochs, len(starts))
    plans = {
        "base": label_plan(mask, data.label_quoted),
        **{probe.name: label_plan(mask, probe.data.label_quoted) for probe in probes},
    }
    indices = {name: [f(begin) for begin in starts] for name, f in plans.items()}
    if any(len(i) < 2 for i in indices["base"]):
        raise ValueError(f"{label} has no mature quote-complete training trajectory")
    paths = {"base": {}}
    paths.update({probe.name: {} for probe in probes})
    states, training_seconds, alternate_seconds, steps = [], 0.0, 0.0, 0
    last_telemetry = 0.0
    telemetry = []
    for structure in MODELS:
        applicable = [p for p in probes if structure in p.models]
        means = {name: [] for name in ("base", *(p.name for p in applicable))}
        for seed in SEEDS:
            trainer = Trainer.open(structure, seed, dtype)
            alternatives = {}
            streamed = {name: [] for name in means}
            epoch = 0
            for j, (begin, stop, count) in enumerate(zip(starts, stops, schedule, strict=True)):
                if monotonic() - started > WORKER_SECONDS:
                    raise TimeoutError("ALPHA-60 worker reached the reserved live lease margin")
                reviews = indices["base"][j]
                for probe in applicable:
                    if begin < probe.end and probe.name not in alternatives:
                        changed = indices[probe.name][j]
                        if (
                            not np.array_equal(reviews, changed)
                            or max(reviews.max(), changed.max()) + CADENCE >= probe.pivot
                        ):
                            alternatives[probe.name] = deepcopy(trainer)
                base_batches = batches(reviews)
                seconds, loss = trainer.fit(data, base_batches, epoch, count, epochs, seed)
                training_seconds += seconds
                steps += len(base_batches) * count
                current = trainer.predict(data, begin, stop, len(mask))
                streamed["base"].append(current)
                for probe in applicable:
                    if begin >= probe.end:
                        continue
                    if stop <= probe.pivot:
                        streamed[probe.name].append(current)
                        continue
                    handle = alternatives.get(probe.name, trainer)
                    if handle is not trainer:
                        probe_batches = batches(indices[probe.name][j])
                        if not probe_batches:
                            raise ValueError(f"{probe.name} eliminated every quote-complete training decision")
                        time, _ = handle.fit(probe.data, probe_batches, epoch, count, epochs, seed)
                        alternate_seconds += time
                    streamed[probe.name].append(handle.predict(probe.data, begin, stop, probe.end))
                epoch += count
                if monotonic() - last_telemetry >= 30:
                    last_telemetry = monotonic()
                    sample = stats_gpu() | {"worker_seconds": round(last_telemetry - started, 2)}
                    telemetry.append(sample)
                    print(
                        f"{label} {structure} seed={seed} epoch={epoch}/{epochs} loss={loss:.6f} "
                        f"train_s={training_seconds:.1f} {sample}",
                        flush=True,
                    )
            for name, pieces in streamed.items():
                value = torch.cat(pieces)
                bank = data if name == "base" else next(p.data for p in applicable if p.name == name)
                means[name].append(standardize(value, bank.risk.available[WARMUP : WARMUP + len(value)]))
            states.append(digest_state(trainer.network))
        for name, scores in means.items():
            paths[name][structure] = torch.stack(scores).mean(dim=0)
    return paths, {
        "fit_count": len(states),
        "checkpoint_sha256": hashlib.sha256("".join(states).encode()).hexdigest(),
        "training_cuda_seconds": round(training_seconds, 3),
        "causality_fit_cuda_seconds": round(alternate_seconds, 3),
        "training_steps": int(steps),
        "telemetry": telemetry,
        "epochs_per_seed_model": epochs,
        "first_training_review": int(indices["base"][0][0]),
        "last_training_review": int(indices["base"][-1][-1]),
        "training_review_counts": [len(i) for i in indices["base"]],
    }
