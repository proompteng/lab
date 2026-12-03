"""Walk-forward CUDA fitting and causal replay of ALPHA-60 model states."""

import hashlib
import math
from collections import Counter, defaultdict
from copy import deepcopy
from dataclasses import dataclass
from time import monotonic

import numpy as np
import torch

from bayn_research.experiments.alpha60_features import Inputs
from bayn_research.experiments.alpha60_protocol import (
    BORROW,
    CADENCE,
    CLIP,
    EPOCH_HEADROOM,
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

    def step(self, inputs, days, risk, labels, borrow):
        self.optimizer.zero_grad(set_to_none=True)
        with torch.autocast("cuda", dtype=self.dtype):
            score = self.network(*inputs)
        target = training_tranches(score, days, risk)
        loss = holding_loss(target, days, labels, borrow)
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
        prepared = [
            (
                data.inputs(days, temporal=self.network.temporal),
                days,
                data.risk.rows(days),
                data.labels[days],
                data.borrow[days],
            )
            for days in batches
        ]
        events = [torch.cuda.Event(enable_timing=True) for _ in range(2)]
        events[0].record()
        for epoch in range(start_epoch, start_epoch + count):
            torch.manual_seed(seed + 10_000 * (1 + epoch))
            self.optimizer.param_groups[0]["lr"] = LR * (1 + math.cos(math.pi * epoch / total_epochs)) / 2
            for batch in prepared:
                loss = self.step(*batch)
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
                predictions.append(
                    self.network(*data.inputs(days, temporal=self.network.temporal))[: max(0, min(right, end) - left)]
                )
        return torch.cat(predictions)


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
            for name in (
                "stock",
                "quoted",
                "paired_stock",
                "paired_quoted",
                "correlation",
                "macro",
                "context",
                "macro_present",
                "quality",
            )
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


@dataclass(frozen=True)
class Path:
    # A variant is one byte-identified perturbed input, not a fold or a logical fit.
    variant: str
    data: Inputs
    pivot: int
    end: int
    models: tuple[str, ...]
    reviews: tuple[tuple[int, ...], ...]

    @classmethod
    def plan(cls, variant, data, pivot, end, models, mask):
        ready = label_plan(mask, data.label_quoted)
        reviews = tuple(tuple(map(int, ready(day))) for day in refits(len(mask)))
        if any(len(r) < 2 for r in reviews):
            raise ValueError(f"{variant} has no mature quote-complete review path")
        return cls(variant, data, pivot, end, models, reviews)


@dataclass
class Stage:
    begin: int
    stop: int
    # Parent, training input identity and exact calendar are the complete update key.
    children: dict[tuple, list[tuple[int, str]]]


def shared_stages(paths, model, length):
    parents = dict.fromkeys(paths, None)
    starts = refits(length)
    for stage, (begin, stop) in enumerate(zip(starts, np.r_[starts[1:], length], strict=True)):
        children = defaultdict(list)
        for ident, path in paths.items():
            if begin >= path.end or model not in path.models:
                continue
            days = path.reviews[stage]
            information = path.variant if days[-1] + CADENCE >= path.pivot else "base"
            children[(parents[ident], information, days)].append(ident)
        for index, cases in enumerate(children.values()):
            for ident in cases:
                parents[ident] = index
        yield Stage(int(begin), int(stop), dict(children))


def inference_groups(paths, cases, stage):
    variants = defaultdict(list)
    for ident in cases:
        path = paths[ident]
        variants[path.variant if stage.stop > path.pivot else "base"].append(ident)
    return variants


def select_epochs(projected, remaining):
    # Calibration uses fresh short fits. Walk-forward optimizer forks and changing
    # portfolio repair costs are slower than those samples.
    safe = [epoch for epoch, seconds in projected.items() if seconds * EPOCH_HEADROOM <= remaining]
    if not safe:
        raise TimeoutError(
            f"{EPOCH_MIN} registered epochs require about {projected[EPOCH_MIN] * EPOCH_HEADROOM:.0f}s; "
            f"{remaining:.0f}s available"
        )
    return max(safe)


def calibrate(paths, data, length, dtype, started, budget):
    settings = []
    stages = {model: list(shared_stages(paths, model, length)) for model in MODELS}
    for structure in MODELS:
        trainer = Trainer.open(structure, SEEDS[0], dtype)
        fit_days = torch.tensor(paths[(0, "base")].reviews[-1], device="cuda")
        batch = (fit_days,)
        trainer.fit(data, batch, 0, 2, EPOCH_TARGET, SEEDS[0])
        elapsed, _ = trainer.fit(data, batch, 0, 4, EPOCH_TARGET, SEEDS[0])
        trainer.predict(data, WARMUP, WARMUP + INFERENCE_BATCH, length)
        torch.cuda.synchronize()
        start = monotonic()
        trainer.predict(data, WARMUP, WARMUP + 4 * INFERENCE_BATCH, length)
        torch.cuda.synchronize()
        prediction = (monotonic() - start) / 4
        settings.append(
            {
                "model": structure,
                "parameters": trainer.parameters,
                "training_batch_seconds": elapsed / 4,
                "inference_batch_seconds": prediction,
            }
        )
    projected = {}
    for epochs in range(EPOCH_MIN, EPOCH_MAX + 1):
        durations = [0.0, 0.0]
        for setting in settings:
            plan = stages[setting["model"]]
            for stage, count in zip(plan, epoch_schedule(epochs, len(plan)), strict=True):
                for (_parent, _variant, days), cases in stage.children.items():
                    durations[0] += (
                        count * setting["training_batch_seconds"] * (0.30 + 0.70 * len(days) / FIT_DECISIONS)
                    )
                    for subcases in inference_groups(paths, cases, stage).values():
                        end = min(stage.stop, max(paths[case].end for case in subcases))
                        durations[1] += (
                            math.ceil((end - stage.begin) / INFERENCE_BATCH) * setting["inference_batch_seconds"]
                        )
        projected[epochs] = sum(durations) * len(SEEDS)
    remaining = budget - (monotonic() - started) - 110
    print(f"CUDA calibration: {settings}; modeled {projected}; available {remaining:.1f}s", flush=True)
    return select_epochs(projected, remaining), settings, stages


def fit_paths(paths, sources, length, *, dtype, started, budget):
    epochs, calibration, stages = calibrate(paths, sources["base"], length, dtype, started, budget)
    output = {key: {} for key in paths}
    baselines = [key for key in paths if key[1] == "base"]
    evidence = {
        key: {
            "training_cuda_seconds": 0.0,
            "causality_fit_cuda_seconds": 0.0,
            "training_steps": 0,
            "epochs_per_seed_model": epochs,
            "telemetry": [],
            "checkpoints": [],
            "training_review_counts": [len(days) for days in paths[key].reviews],
            "first_training_review": paths[key].reviews[0][0],
            "last_training_review": paths[key].reviews[-1][-1],
        }
        for key in baselines
    }
    last_telemetry = 0.0
    for mode in MODELS:
        seeds = {case: [] for case, path in paths.items() if mode in path.models}
        for seed in SEEDS:
            models = {None: Trainer.open(mode, seed, dtype)}
            forecasts = {case: [] for case in seeds}
            stage_list = stages[mode]
            epoch = 0
            for stage, count in zip(stage_list, epoch_schedule(epochs, len(stage_list)), strict=True):
                pending = Counter(parent for parent, _, _ in stage.children)
                successors = {}
                for index, ((parent, variant, days), cases) in enumerate(stage.children.items()):
                    if monotonic() - started > budget:
                        raise TimeoutError("ALPHA-60 worker reached the reserved lease margin")
                    # Always clone before a sibling has mutated the shared parent.
                    state = deepcopy(models[parent]) if pending[parent] > 1 else models.pop(parent)
                    pending[parent] -= 1
                    choices = (torch.as_tensor(days, device="cuda"),)
                    seconds, loss = state.fit(sources[variant], choices, epoch, count, epochs, seed)
                    successors[index] = state
                    original = [case for case in cases if case[1] == "base"]
                    owner = original[0] if original else (cases[0][0], "base")
                    metric = "training_cuda_seconds" if original else "causality_fit_cuda_seconds"
                    evidence[owner][metric] += seconds
                    for case in original:
                        evidence[case]["training_steps"] += int(count)
                    for variant, siblings in inference_groups(paths, cases, stage).items():
                        end = max(paths[case].end for case in siblings)
                        inference = state.predict(sources[variant], stage.begin, stage.stop, end)
                        for case in siblings:
                            forecasts[case].append(inference[: paths[case].end - stage.begin])
                    if monotonic() - last_telemetry >= 25:
                        last_telemetry = monotonic()
                        sample = stats_gpu() | {"worker_seconds": round(last_telemetry - started, 2)}
                        evidence[owner]["telemetry"].append(sample)
                        print(
                            f"fold {owner[0]}/20 {mode} seed={seed} epoch={epoch + count}/{epochs} "
                            f"loss={loss:.6f} {sample}",
                            flush=True,
                        )
                models = successors
                epoch += count
            final_cases = {
                case: index for index, cases in enumerate(stage_list[-1].children.values()) for case in cases
            }
            final_hashes = {final_cases[case]: digest_state(models[final_cases[case]].network) for case in baselines}
            for case in baselines:
                evidence[case]["checkpoints"].append(final_hashes[final_cases[case]])
            for case, fragments in forecasts.items():
                score = torch.cat(fragments)
                scoped = paths[case].data.risk.available[WARMUP : WARMUP + len(score)]
                seeds[case].append(standardize(score, scoped))
        for case, runs in seeds.items():
            output[case][mode] = torch.stack(runs).mean(dim=0)
    for row in evidence.values():
        states = row.pop("checkpoints")
        row.update(
            fit_count=len(states),
            checkpoint_sha256=hashlib.sha256("".join(states).encode()).hexdigest(),
            training_cuda_seconds=round(row["training_cuda_seconds"], 3),
            causality_fit_cuda_seconds=round(row["causality_fit_cuda_seconds"], 3),
        )
    return output, evidence, epochs, calibration
