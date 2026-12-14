"""Detached Colab CUDA worker for the registered distributional control study."""

import hashlib
import json
import re
import subprocess
from dataclasses import replace
from functools import partial
from pathlib import Path
from threading import Event, Thread
from time import monotonic

import numpy as np
import torch

from bayn_research.data.alpha34_equities import SECTOR_COLUMNS, STOCKS
from bayn_research.experiments.alpha44_worker import (
    bootstrap,
    canonical_cli,
    opening_inputs,
    paired_growth,
    replay_match,
)
from bayn_research.playground.dev_pack import sha256_file
from bayn_research.playground.evaluate import FOLD_COSTS, _normalize_sides, _simulate
from bayn_research.studies.alpha63.alpha63_inputs import load_inputs
from bayn_research.studies.alpha63.alpha63_protocol import (
    CADENCE,
    COSTS,
    CUDA_SCHEMA,
    EMBARGO,
    EXECUTION_PLAN,
    EXPERIMENT,
    GATE_NAMES,
    HYPOTHESIS,
    LABELS,
    MAX_SECONDS,
    MIN_SECONDS,
    PRIMARY,
    PURGE,
    SEEDS,
    TARGET_SECONDS,
    WARMUP,
    registration,
)
from bayn_research.studies.alpha63.alpha63_tensor_activity import TensorActivity
from bayn_research.studies.alpha63.alpha63_training import (
    HOLD,
    DeviceRows,
    PeerRanks,
    Trainer,
    fit_key,
    fit_mask,
    plan,
    tranche_book,
)
from bayn_research.validation.cpcv import annualized_sharpe, generate_cpcv_splits
from bayn_research.validation.portfolio import OpeningReplay

STRATEGY = """\
from bayn_research.studies.alpha63.alpha63_worker import canonical_trials
TRIALS = canonical_trials()
"""
FEE_INDICES = tuple(COSTS.index(x) for x in FOLD_COSTS)
PF = LABELS.index(PRIMARY)
BUILDERS = None


def write_json(path, value):
    path.write_text(json.dumps(value, sort_keys=True, separators=(",", ":"), allow_nan=False) + "\n", encoding="utf-8")


def current_phase(length):
    return np.arange(length) % CADENCE == 0


def trial_masks(length, splits):
    full = np.ones(length, dtype=bool)
    folds = []
    for split in splits:
        fit = np.zeros(length, dtype=bool)
        fit[split.train_indices] = True
        folds.append(fit)
    return full, *folds


def pivots(length, splits):
    return (
        *(WARMUP + length * i // 4 for i in (1, 2, 3)),
        *(WARMUP + int(s.test_indices[len(s.test_indices) // 2]) for s in splits),
    )


def peer_key(fit, sample):
    # The latest label end is a conservative bound on the last rank's training history.
    return hashlib.sha256(fit[: max(0, sample[-1] + HOLD - WARMUP + 1)].tobytes()).hexdigest()


def planned_fits(starts, masks, cuts, length):
    clean, peer, changed = set(), set(), set()
    for i, fit in enumerate(masks):
        for _, _, sample in plan(fit_mask(fit), starts, length):
            clean.add(sample.tobytes())
            peer.add((sample.tobytes(), peer_key(fit, sample)))
            for p in cuts[:3] if i == 0 else (cuts[i + 2],):
                if sample[-1] + HOLD >= p:
                    changed.add((p, sample.tobytes()))
    return (2 * len(clean) + len(peer)) * len(SEEDS), len(changed) * len(SEEDS)


class Builders:
    def __init__(self, rows, trainer, quality, steps):
        self.rows, self.trainer, self.quality, self.steps = rows, trainer, quality, steps
        self.review = slice(WARMUP, None)
        self.panel = rows.inputs.peer_panel(quality)
        self.peer = PeerRanks(rows.inputs, quality, rows.device)
        self.peer_ranks = {}
        self.clean = {}
        self.canonical_probes = []

    def prepare_peers(self, masks):
        for fit in masks:
            self.peer_ranks[fit.tobytes()] = torch.as_tensor(self.peer.build(fit), device=self.rows.device)

    def train_original(self, masks):
        # Finish the original checkpoint populations before running inference,
        # replays or bootstrap. Each key still uses its own matured samples.
        rows, trainer = self.rows, self.trainer
        for fit in masks:
            spans = tuple(plan(fit_mask(fit), rows.starts, len(rows.inputs.dates)))
            for label in LABELS:
                ranks = self.peer_ranks[fit.tobytes()] if label == LABELS[2] else None
                for _, _, sample in spans:
                    key = fit_key(label, sample, peer_key=peer_key(fit, sample) if ranks is not None else "")
                    trainer.checkpoints(rows, sample, self.steps, ranks, key)

    def path(self, rows, fit, label, *, until=None, source="original", pivot=None, peer=None):
        stop = len(rows.inputs.dates) if until is None else until
        outputs = []
        ranks = torch.as_tensor(peer, device=rows.device) if peer is not None else None
        for start, end, sample in plan(fit_mask(fit), rows.starts, stop):
            outputs.append(
                self.trainer.segment(
                    rows,
                    label,
                    start,
                    end,
                    sample,
                    self.steps,
                    source=source,
                    pivot=pivot,
                    ranks=ranks,
                    peer_key=peer_key(fit, sample) if ranks is not None else "",
                )
            )
        q = torch.cat([a for a, _ in outputs])
        coefficients = torch.cat([b for _, b in outputs])
        weight = tranche_book(q, coefficients, rows, np.arange(WARMUP, stop), training=False)
        return weight, coefficients

    def score(self, fit):
        peers = self.peer_ranks[fit.tobytes()]
        scores = [self.path(self.rows, fit, label, peer=peers if i == 2 else None) for i, label in enumerate(LABELS)]
        books = torch.stack([w for w, _ in scores], dim=1)
        self.clean[fit.tobytes()] = books.cpu().numpy()
        return books, scores[PF][1]

    def build(self, label, dates, symbols, bars, fit):
        if symbols != STOCKS or not np.array_equal(dates, self.panel.dates[self.review]):
            raise ValueError("canonical CLI did not bind the registered stock review")
        reference = self.panel.stocks[self.review]
        mask = current_phase(len(dates))
        cached = self.clean[fit.tobytes()][:, LABELS.index(label)]
        if bars.tobytes() == reference.tobytes():
            return cached, mask
        equal = (bars == reference) | (np.isnan(bars) & np.isnan(reference))
        first = int(np.flatnonzero(~equal.all(axis=(1, 2)))[0])
        stocks = np.concatenate((self.panel.stocks[:WARMUP], bars))
        rows = DeviceRows(replace(self.rows.inputs, stocks=stocks), self.quality, self.rows.device)
        digest = hashlib.sha256(bars.tobytes()).hexdigest()
        prefix = WARMUP + first
        changed, _ = self.path(rows, fit, label, source=f"canonical:{digest}", pivot=prefix)
        rebuilt = changed.cpu().numpy()
        self.canonical_probes.append(probe(cached, rebuilt, first, dates[first]))
        return rebuilt, mask


def canonical_trials():
    if BUILDERS is None:
        raise ValueError("canonical ALPHA-63 requires the initialized CUDA study")
    return {label: partial(BUILDERS.build, label) for label in LABELS}


def probe(reference, changed, first, date):
    return {
        "date": str(date),
        "prefix": [hashlib.sha256(x[:first].tobytes()).hexdigest() for x in (reference, changed)],
        "suffix_changed": changed[first:].tobytes() != reference[first : len(changed)].tobytes(),
    }


def independent_probes(builders, masks, cuts):
    rows, quality = builders.rows, builders.quality
    rng = np.random.default_rng(6363)
    results = []
    for j, cut in enumerate(cuts):
        fit = masks[0 if j < 3 else j - 2]
        reference = builders.clean[fit.tobytes()][:, PF]
        etfs = rows.inputs.etfs.copy()
        etfs[cut:] *= rng.uniform(0.75, 1.25, (*etfs[cut:].shape[:2], 1))
        macro = rows.inputs.baseline.copy()
        macro[cut:, 1] += rng.uniform(-0.04, 0.04, len(macro) - cut)
        for name, inputs, filings, first in (
            ("etf_prices", replace(rows.inputs, etfs=etfs), quality, cut),
            ("macro_v3", replace(rows.inputs, baseline=macro), quality, cut),
            ("original_filings", rows.inputs, rows.inputs.quality(cut), cut + 2),
        ):
            if name == "original_filings":
                # A filing shock is sparse. Score through the first real change, not
                # an arbitrary number of sessions that may contain no filing.
                indices = np.flatnonzero(
                    ~((filings == quality) | (np.isnan(filings) & np.isnan(quality))).all(axis=(1, 2))
                )
                if not len(indices) or indices[0] < first:
                    raise ValueError("original filing shock must preserve the full-session lag and change the suffix")
                end = min(len(rows.inputs.dates), indices[0] + 2, cut + 42)
            else:
                end = min(len(rows.inputs.dates), cut + 2)
            alt = DeviceRows(inputs, filings, rows.device)
            changed, _ = builders.path(alt, fit, PRIMARY, until=end, source=f"{name}:{cut}", pivot=cut)
            reference_prefixes = (
                rows.features.values[:first].tobytes(),
                rows.features.macro[:first].tobytes(),
                rows.features.regime[:first].tobytes(),
                rows.features.macro_beta[:first].tobytes(),
            )
            perturbed_prefixes = (
                alt.features.values[:first].tobytes(),
                alt.features.macro[:first].tobytes(),
                alt.features.regime[:first].tobytes(),
                alt.features.macro_beta[:first].tobytes(),
            )
            results.append(
                probe(reference, changed.cpu().numpy(), first - WARMUP, rows.inputs.dates[first])
                | {
                    "kind": name,
                    "feature_prefix_equal": reference_prefixes == perturbed_prefixes,
                    "filing_or_factor_suffix_changed": (
                        filings[first:].tobytes() != quality[first:].tobytes()
                        if name == "original_filings"
                        else (alt.features.macro if name == "etf_prices" else alt.features.macro_beta)[first:].tobytes()
                        != (rows.features.macro if name == "etf_prices" else rows.features.macro_beta)[first:].tobytes()
                    ),
                    "requested_pivot": str(rows.inputs.dates[cut]),
                }
            )
        if (j + 1) % 5 == 0:
            print(f"Independent close-known prefix probes: {j + 1}/{len(cuts)} cuts", flush=True)
    return results


def native_paths(books, tape, replay, device, costs):
    from bayn_research.kernels.opening_batch import replay_cuda

    daily = torch.arange(books.shape[0], device=device)
    reviews = (daily % CADENCE == torch.arange(CADENCE, device=device)[:, None]).repeat(len(LABELS), 1)
    observed = replay_cuda(books.movedim(1, 0).repeat_interleave(CADENCE, 0), reviews, *replay, costs)
    net, turn, borrow, stale = (x.unflatten(0, (len(LABELS), CADENCE)) for x in observed)
    parity = (
        [
            replay_match(
                tape,
                (books[:, i].cpu().numpy(), current_phase(len(daily))),
                (net[i, 0], turn[i, 0], borrow[i, 0]),
                stale[i, 0],
            )
            for i in range(len(LABELS))
        ]
        if costs == COSTS
        else []
    )
    return net, turn, parity


def sr_array(x):
    return (x.mean(dim=-1) * 252**0.5 / x.std(dim=-1, correction=1)).cpu().numpy()


def cpcv_evidence(net, turn, split):
    arrays = {}
    pooled = net.mean(dim=1)
    for label, sample in (("train", split.train_indices), ("test", split.test_indices)):
        arrays[f"fold_{split.split_id}_{label}_native_sr"] = sr_array(net[..., sample]).astype(np.float32)
        arrays[f"fold_{split.split_id}_{label}_pooled_sr"] = sr_array(pooled[..., sample])
        arrays[f"fold_{split.split_id}_{label}_nonzero_trades"] = (turn[..., sample] > 0).sum(dim=-1).cpu().numpy()
    return arrays


def boot(net, pooled, base, sample):
    panel = torch.cat((pooled, net.flatten(0, 1)))
    return bootstrap(
        paired_growth(panel, base),
        sample,
        seed=6363,
        primary=PF,
        families={"phase_pooled_arms": slice(0, len(LABELS)), "all_native_phases": slice(len(LABELS), None)},
    )


def ex_sector(tape, target, dates):
    mask = current_phase(len(dates))
    outcomes = {}
    for sector, indices in SECTOR_COLUMNS.items():
        changed = target.copy()
        changed[:, indices] = 0
        replay = _simulate(tape, _normalize_sides(target, changed), mask, defer_unquoted=True)
        outcomes[sector] = {str(bp): annualized_sharpe(r) for bp, r in zip(COSTS, replay.returns, strict=True)}
    return outcomes


def byte_lanes(array):
    value = np.ascontiguousarray(array, dtype="<f4")
    return np.ascontiguousarray(value.view(np.uint8).reshape(*value.shape, 4).swapaxes(-1, -2))


def observed_tensor_kernels(trainer, rows, warm):
    from torch.profiler import ProfilerActivity, profile

    pattern = re.compile(r"tensorop|hmma|xmma|s168(?:8|16)|[hs]884gemm|flash_fwd", re.IGNORECASE)
    with profile(activities=[ProfilerActivity.CPU, ProfilerActivity.CUDA]) as trace:
        wall = trainer.fit(rows, PRIMARY, SEEDS[0], warm, 6, benchmark=True)
    cuda = [event for event in trace.events() if event.device_type.name == "CUDA"]
    tensor = [event for event in cuda if pattern.search(event.name)]
    return sorted({event.name[:180] for event in tensor})[:12], {
        "training_wall_seconds": wall,
        "cuda_kernel_seconds": sum(event.self_device_time_total for event in cuda) / 1e6,
        "matched_tensor_kernel_seconds": sum(event.self_device_time_total for event in tensor) / 1e6,
    }


def verify_device_projection(rows, warm):
    from bayn_research.studies.alpha63.alpha63_device_projection import size

    sample = warm[np.linspace(0, len(warm) - 1, 48, dtype=int)]
    risk = rows.projection(sample)
    rng = np.random.default_rng(6363)
    raw = rng.standard_t(2, size=(len(sample), 1, len(STOCKS)))
    raw[:2] = 0
    raw[2:6, ..., 0] = 100_000.0
    scores = torch.as_tensor(raw, device=rows.device)
    reference = risk.size(scores)
    candidate = size(scores, risk)
    delta = (reference - candidate).abs().max().item()
    if not 0 <= delta <= 1e-12 or not torch.equal((reference != 0).any(dim=-1), (candidate != 0).any(dim=-1)):
        raise ValueError(f"ALPHA-63 device projection diverged from its FP64 reference: {delta}")
    risk.audit(candidate)
    return delta


def calibrate_optimizer(trainer, rows, warm, fits):
    peak_limit = (
        EXECUTION_PLAN["maximum_warmup_vram_fraction"] * torch.cuda.get_device_properties(rows.device).total_memory
    )
    minimum = EXECUTION_PLAN["minimum_steps_per_fit"]
    samples = []
    for batch in EXECUTION_PLAN["training_batches"]:
        if len(warm) < batch:
            continue
        trainer.batch = batch
        try:
            trainer.fit(rows, PRIMARY, SEEDS[0], warm, 3, benchmark=True)
            torch.cuda.reset_peak_memory_stats(rows.device)
            elapsed = trainer.fit(rows, PRIMARY, SEEDS[0], warm, 12, benchmark=True)
        except torch.cuda.OutOfMemoryError:
            samples.append({"batch": batch, "status": "oom"})
            continue
        per_step = elapsed / 12
        peak = torch.cuda.max_memory_allocated(rows.device)
        steps = max(minimum, round(TARGET_SECONDS / (fits * per_step)))
        estimate = fits * steps * per_step
        samples.append(
            {"batch": batch, "status": "timed", "seconds_per_step": per_step, "peak_vram_bytes": peak, "steps": steps}
        )
        if MIN_SECONDS <= estimate <= MAX_SECONDS and peak <= peak_limit:
            return per_step, steps, samples
    raise ValueError(f"no ALPHA-63 registered CUDA batch fits the available training window and memory: {samples}")


def utilization(trainer, done, samples):
    while not done.wait(1):
        sampled_at, training = monotonic(), trainer.busy
        check = subprocess.run(
            ["nvidia-smi", "--query-gpu=utilization.gpu", "--format=csv,noheader,nounits", "--id=0"],
            capture_output=True,
            text=True,
            timeout=5,
            check=False,
        )
        if check.returncode == 0 and check.stdout.strip().isdigit():
            samples.append((sampled_at, training, int(check.stdout.strip())))


def run(root: Path, binding: dict):
    global BUILDERS
    if not torch.cuda.is_available() or not torch.version.cuda or torch.version.hip:
        raise RuntimeError("ALPHA-63 requires live NVIDIA CUDA, with no CPU fallback")
    if (
        json.loads((root / "preregistration.json").read_bytes()) != registration()
        or binding.get("execution_plan") != EXECUTION_PLAN
    ):
        raise ValueError("ALPHA-63 worker preregistration mismatch")
    torch.use_deterministic_algorithms(True)
    torch.backends.cuda.matmul.allow_tf32 = False
    torch.set_num_threads(2)
    device = torch.device("cuda:0")
    capability = torch.cuda.get_device_capability(device)
    amp = torch.bfloat16 if capability[0] >= 8 and torch.cuda.is_bf16_supported() else torch.float16
    started = monotonic()
    inputs = load_inputs(root, binding)
    quality = inputs.quality()
    rows = DeviceRows(inputs, quality, device)
    fit_trainer = Trainer(root / "states", device, amp)
    counts = {label: fit_trainer.measure(rows, label) for label in LABELS}
    if not all(2_000_000 <= n <= 2_800_000 for n in counts.values()):
        raise ValueError(f"parameter target not met: {counts}")
    dates = inputs.dates[WARMUP:]
    splits = generate_cpcv_splits(len(dates), 6, 3, PURGE, EMBARGO)
    masks, cuts = trial_masks(len(dates), splits), pivots(len(dates), splits)
    _, _, warm = next(plan(fit_mask(masks[0]), rows.starts, len(inputs.dates)))
    original_fits, perturbed_fits = planned_fits(rows.starts, masks, cuts, len(inputs.dates))
    fits = original_fits + perturbed_fits
    projection_parity = verify_device_projection(rows, warm)
    benchmark, steps, calibration = calibrate_optimizer(fit_trainer, rows, warm, fits)
    kernels, kernel_timing = observed_tensor_kernels(fit_trainer, rows, warm)
    print(
        f"{EXPERIMENT}: {torch.cuda.get_device_name(device)}, {amp}, params={counts}, "
        f"{benchmark:.5f}s CUDA training step at batch {fit_trainer.batch}; {fits} planned fits x {steps} steps",
        flush=True,
    )
    BUILDERS = Builders(rows, fit_trainer, quality, steps)
    BUILDERS.prepare_peers(masks)
    tape = OpeningReplay(dates, inputs.stocks[WARMUP:])
    replay = opening_inputs(tape, device)
    base = torch.as_tensor(inputs.baseline[WARMUP:], device=device)
    full, arrays, details = {}, {}, []
    done, samples = Event(), []
    watcher = Thread(target=utilization, args=(fit_trainer, done, samples), daemon=True)
    watcher.start()
    try:
        with TensorActivity(root / "tensor-counter") as recorder:
            original_start = monotonic()
            BUILDERS.train_original(masks)
            original_stop = monotonic()
        tensor_activity = recorder.read()
        original_wall = original_stop - original_start
        original_cuda = fit_trainer.cuda_seconds
        original_steps = fit_trainer.steps
        if original_steps != original_fits * steps:
            raise ValueError("ALPHA-63 original checkpoint population disagrees with the causal fit plan")
        print(
            f"{EXPERIMENT}: original checkpoint populations trained before replay "
            f"({original_steps} steps, {original_wall:.1f}s wall, {original_cuda:.1f}s CUDA)",
            flush=True,
        )
        for split, fit in zip((None, *splits), masks, strict=True):
            books, decay = BUILDERS.score(fit)
            audit = rows.projection(np.arange(WARMUP, len(inputs.dates))).audit(books)
            if split is None:
                net, turn, parity = native_paths(books, tape, replay, device, COSTS)
                pooled = net.mean(dim=1)
                arrays.update(
                    dates=dates,
                    arms=np.asarray(LABELS),
                    costs=np.asarray(COSTS),
                    pooled_f32_lanes=byte_lanes(pooled.cpu().numpy()),
                    phase_zero_primary_f32_lanes=byte_lanes(net[PF, 0].cpu().numpy()),
                    phase_sharpe=sr_array(net),
                    phase_turnover=(252 * turn.mean(dim=-1)).cpu().numpy(),
                    pooled_daily_turnover_f32_lanes=byte_lanes(turn[:, :, COSTS.index(0)].mean(dim=1).cpu().numpy()),
                    phase_fills=(turn > 0).sum(dim=-1).cpu().numpy(),
                    pooled_performance_input_sha256=np.asarray(
                        [hashlib.sha256(x.cpu().numpy().tobytes()).hexdigest() for x in pooled]
                    ),
                )
                full = {
                    "constraints": audit,
                    "replay_parity": parity,
                    "dynamic_decay": {
                        "min": decay.amin(dim=0).tolist(),
                        "max": decay.amax(dim=0).tolist(),
                        "mean": decay.mean(dim=0).tolist(),
                    },
                    "bootstrap": boot(
                        net[:, :, FEE_INDICES, :], pooled[:, FEE_INDICES, :], base, np.arange(len(dates))
                    ),
                    "ex_sector": ex_sector(tape, books[:, PF].cpu().numpy(), dates),
                }
            else:
                net, turn, _ = native_paths(books, tape, replay, device, FOLD_COSTS)
                arrays.update(cpcv_evidence(net, turn, split))
                sample = split.test_indices
                details.append(
                    {
                        "split": split.split_id,
                        "test_groups": list(split.test_groups),
                        "constraints": audit,
                        "bootstrap": boot(net[..., sample], net[..., sample].mean(dim=1), base[sample], sample),
                    }
                )
            print(
                f"{EXPERIMENT}: {'full sample' if split is None else split.split_id} complete; "
                f"training {fit_trainer.runtime_seconds:.1f}s, {fit_trainer.steps} steps",
                flush=True,
            )
        print(f"{EXPERIMENT}: canonical 14-gate replay and price-prefix builds", flush=True)
        canonical_cli(
            root,
            BUILDERS.panel,
            binding,
            warmup=WARMUP,
            strategy_source=STRATEGY,
            selected=PRIMARY,
            experiment=EXPERIMENT,
            hypothesis=HYPOTHESIS,
            cadence=CADENCE,
        )
        canonical = json.loads((root / "canonical.json").read_bytes())
        if set(canonical["dev_gates"]) != GATE_NAMES:
            raise ValueError("canonical gate set changed")
        other_probes = independent_probes(BUILDERS, masks, cuts)
        price_probes = BUILDERS.canonical_probes
    finally:
        done.set()
        watcher.join()
        BUILDERS = None
    activity = [value for _, training, value in samples if training]
    original_activity = [
        (round(at - original_start, 3), value) for at, _, value in samples if original_start <= at < original_stop
    ]
    if not activity or not original_activity:
        raise ValueError("no live GPU utilization samples during training")
    elapsed = fit_trainer.runtime_seconds
    evidence = {
        "schema": CUDA_SCHEMA,
        "binding": binding,
        "primary": PRIMARY,
        "arms": LABELS,
        "seeds": SEEDS,
        "device": torch.cuda.get_device_name(device),
        "cuda": True,
        "cuda_version": torch.version.cuda,
        "torch": torch.__version__,
        "capability": capability,
        "precision": str(amp).removeprefix("torch."),
        "profiled_tensor_kernel_names": kernels,
        "warmup_kernel_timing": kernel_timing,
        "parameter_count": counts,
        "peak_vram_bytes": torch.cuda.max_memory_allocated(device),
        "total_vram_bytes": torch.cuda.get_device_properties(device).total_memory,
        "training_cuda_elapsed_seconds": fit_trainer.cuda_seconds,
        "training_wall_seconds": elapsed,
        "original_train_interval_seconds": original_wall,
        "original_train_cuda_elapsed_seconds": original_cuda,
        "original_train_optimizer_steps": original_steps,
        "original_train_gpu_utilization_series": original_activity,
        "original_tensor_activity": tensor_activity,
        "workload_seconds": monotonic() - started,
        "gpu_utilization_samples": len(activity),
        "gpu_utilization_mean_percent": float(np.mean(activity)),
        "gpu_utilization_p50_percent": float(np.median(activity)),
        "duration_in_bounds": MIN_SECONDS <= elapsed <= MAX_SECONDS,
        "warmup_seconds_per_step": benchmark,
        "training_batch": fit_trainer.batch,
        "batch_calibration": calibration,
        "projection_reference_max_abs": projection_parity,
        "planned_model_fits": fits,
        "steps_per_fit": steps,
        "optimizer_steps": fit_trainer.steps,
        "successful_optimizer_updates": fit_trainer.optimizer_updates,
        "fit_populations": fit_trainer.fit_details,
        "canonical_sha256": sha256_file(root / "canonical.json"),
        "authority_state": "OBSERVE",
        "sealed_looks": 0,
        "crypto_observations": 0,
        "review": [str(dates[0]), str(dates[-1])],
        "folds": details,
        "price_probes": price_probes,
        "independent_probes": other_probes,
    } | full
    np.savez(root / "phases.npz", **arrays)
    write_json(root / "gpu.json", evidence)
    print(
        f"{EXPERIMENT}: {elapsed:.1f}s training, {fit_trainer.cuda_seconds:.1f}s CUDA stream elapsed, "
        f"{len(activity)} GPU samples averaging {np.mean(activity):.1f}%, "
        f"peak allocation {evidence['peak_vram_bytes']} bytes",
        flush=True,
    )
