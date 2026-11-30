"""One detached Colab worker: fit the models, replay every fold, and write compact evidence."""

from __future__ import annotations

import hashlib
import json
import os
import subprocess
import time
from dataclasses import replace
from functools import partial

import numpy as np
import torch

from bayn_research.data.alpha32_sip import digest
from bayn_research.data.alpha62_sip import load
from bayn_research.experiments.alpha44_worker import bootstrap, paired_growth
from bayn_research.experiments.alpha62_fit import Calibrator, embed, fit_mask, opening_inputs, train
from bayn_research.experiments.alpha62_protocol import (
    ARCHIVE_SHA,
    ARMS,
    BARS,
    EMBARGO,
    EXPERIMENT,
    FEES,
    HYPOTHESIS,
    LAST,
    PRIMARY,
    PURGE,
    SECTOR_GROUPS,
    STAGGER,
    STOCKS,
    WARMUP,
    registration,
)
from bayn_research.kernels.opening_batch import replay_cuda
from bayn_research.models.alpha62_microstructure import geometry, microstructure, projection_audit
from bayn_research.playground.dev_pack import DevPack
from bayn_research.playground.evaluate import evaluate
from bayn_research.validation.cpcv import compute_pbo, deflated_sharpe_ratio, generate_cpcv_splits
from bayn_research.validation.portfolio import OpeningReplay, performance

CUDA_SCHEMA = "bayn.research.alpha62.cuda.v1"
OUTPUTS = ("canonical.json", "gpu.json", "paths.npz", "progress.log")
SCORED_FEES = [FEES.index(bp) for bp in (5, 10)]
PRIMARY_INDEX = ARMS.index(PRIMARY)


def write_json(path, value):
    path.write_text(json.dumps(value, sort_keys=True, separators=(",", ":"), allow_nan=False) + "\n")


def review_pack(root, data):
    path = root / "daily.npz"
    dates = data.dates[WARMUP:]
    np.savez_compressed(
        path,
        equity_dates=dates,
        equity_symbols=STOCKS,
        equity_bars=data.bars[WARMUP:],
        stock_mask=np.ones(len(STOCKS), dtype=bool),
        baseline=data.baseline[WARMUP:],
        # The existing codec requires a nonempty companion roster. This is not a market observation.
        crypto_dates=dates[:1],
        crypto_symbols=["EXCLUDED"],
        crypto_bars=np.full((1, 1, 6), np.nan),
        max_date=np.asarray(LAST),
    )
    manifest = {
        "schema": "bayn.research.alpha62.canonical-calendar-view.v1",
        "kind": "archive",
        "source_pack_sha256": ARCHIVE_SHA,
        "warmup_sessions_excluded": WARMUP,
        "max_date": LAST,
        "crypto_observations": 0,
        "files": {"daily.npz": digest(path)},
    }
    write_json(root / "review.json", manifest)
    return DevPack(root, digest(root / "review.json"), manifest)


class Review:
    def __init__(self, data, device, dtype, models, features, g, raw, embeddings):
        self.data, self.device, self.dtype = data, device, dtype
        self.models, self.features, self.geo = models, features, g
        self.raw, self.embeddings = raw, embeddings
        self.bars = torch.as_tensor(data.bars, device=device)
        self.spy = torch.as_tensor(data.spy, device=device)
        self.macro = torch.as_tensor(data.baseline[:, 1], device=device)
        self.n = len(data.dates) - WARMUP
        self.phases = (
            torch.arange(self.n, device=device)[None, :] % STAGGER == torch.arange(STAGGER, device=device)[:, None]
        )
        self.phase_zero = self.phases[0].cpu().numpy()
        self.cache = {}
        self.canonical_shocks = []
        self.canonical_bars = None

    def geo_for(self, bars, spy=None, macro=None, include=None):
        return geometry(
            torch.as_tensor(bars, device=self.device),
            self.spy if spy is None else spy,
            self.macro if macro is None else macro,
            include,
        )

    def build(self, arm, dates, symbols, bars, fit):
        if symbols != STOCKS or not np.array_equal(dates, self.data.dates[WARMUP:]):
            raise ValueError("canonical evaluation supplied a different review roster or calendar")
        if self.canonical_bars is None:
            if self.data.bars[WARMUP:].tobytes() != bars.tobytes():
                raise ValueError("canonical evaluation did not bind the admitted SIP bars")
            self.canonical_bars = bars
        if bars is self.canonical_bars:
            daily = self.cache[fit.tobytes()]
        else:
            altered = np.concatenate((self.data.bars[:WARMUP], bars))
            geo = self.geo_for(altered)
            altered_replay = OpeningReplay(self.data.dates, altered)
            daily = Calibrator(self.raw, geo, altered_replay).book(fit_mask(fit))[0].cpu().numpy()
            ref = self.cache[fit.tobytes()]
            pivot = int(
                np.flatnonzero(np.any(altered[WARMUP:].view("u8") != self.canonical_bars.view("u8"), axis=(1, 2)))[0]
            )
            self.canonical_shocks.append(prefix_evidence(ref, daily, pivot, self.phases.cpu().numpy()))
        return np.ascontiguousarray(daily[arm]), self.phase_zero

    def native_shock(self, pivot):
        """Change active future five-minute paths, SPY and Macro V3; keep the immutable training prefix."""
        tape = self.data.tape
        moves, pressure = tape.moves.copy(), self.data.bar_vwap.copy()
        keep = tape.dollars[pivot] > 0
        moves[pivot] = np.where(keep, np.clip(45 - moves[pivot].astype(np.int16), -127, 127), 0)
        pressure[pivot] = np.where(keep, -pressure[pivot], 0)
        macro, spy = self.macro.clone(), self.spy.clone()
        macro[pivot] += 0.05
        spy[pivot:] *= 1.08
        changed = microstructure(replace(tape, moves=moves), pressure, macro, self.device)
        geo = self.geo_for(self.bars, spy, macro)
        end = min(pivot + 20, len(self.bars))
        scores = []
        with torch.autocast("cuda", dtype=self.dtype):
            for model, orig in zip(self.models, self.embeddings, strict=True):
                patched = torch.cat((orig[:pivot], embed(model, changed, pivot, end, training=False), orig[end:]))
                scores.append(model.score(patched, geo.admitted))
        return torch.stack(scores), geo

    def excluded(self, names):
        keep = torch.as_tensor([symbol not in names for symbol in STOCKS], device=self.device)
        g = self.geo_for(self.bars, include=keep)
        with torch.autocast("cuda", dtype=self.dtype):
            raw = torch.stack(
                [model.score(em, g.admitted) for model, em in zip(self.models, self.embeddings, strict=True)]
            )
        return raw, g


def prefix_evidence(original, changed, pivot, phases):
    a, b = original[:, :pivot].tobytes(), changed[:, :pivot].tobytes()
    moved = (original[:, pivot:] != changed[:, pivot:]).any(-1)
    moved_phases = (moved[:, None] & phases[None, :, pivot:]).any(-1)
    return {
        "pivot": pivot,
        "sha256": [hashlib.sha256(x).hexdigest() for x in (a, b)],
        "bitwise_equal_prefix": a == b,
        "changed_arm_phases": int(moved_phases.sum()),
    }


def book_audit(weights, geo):
    gross, names, variance, residual, missing = projection_audit(
        weights, geo.basis[WARMUP:], geo.risk[WARMUP:], geo.admitted[WARMUP:]
    )
    return {
        "max_gross": gross.max().item(),
        "max_name_gross_share": names.max().item(),
        "max_name_variance_share": variance.max().item(),
        "max_basis_error": residual.max().item(),
        "max_ineligible_weight": missing.max().item(),
        "noncash_days": (gross > 0).sum(-1).tolist(),
    }


def family_stats(path):
    return {
        name: {str(bp): performance(row, 252) for bp, row in zip(FEES, values, strict=True)}
        for name, values in zip(ARMS, path, strict=True)
    }


def sharpe(x):
    return (np.sqrt(252) * x.mean(-1) / np.maximum(x.std(-1, ddof=1), 1e-20)).T


def study(review, data, binding, root):
    n, device = review.n, review.device
    dates = data.dates[WARMUP:]
    replay = OpeningReplay(dates, data.bars[WARMUP:])
    overnight, intraday, quoted, days = opening_inputs(replay, device)
    # A float64 span keeps the borrowed cash calculation in the same precision as NAV.
    opening = overnight, intraday, quoted, days.double()
    train_opening = OpeningReplay(data.dates, data.bars)
    cal = Calibrator(review.raw, review.geo, train_opening)
    splits = generate_cpcv_splits(n, k_test_groups=3, purge_sessions=PURGE, embargo_sessions=EMBARGO)
    full = np.ones(n, dtype=bool)
    phase_np = review.phases.cpu().numpy()
    baseline = torch.as_tensor(data.baseline[WARMUP:], device=device)
    folds, native, test_sr, train_sr = [], [], [], []
    pivots = [(n * j // 4, full) for j in (1, 2, 3)]

    for split in (None, *splits):
        fit = full
        if split is not None:
            fit = np.zeros(n, dtype=bool)
            fit[split.train_indices] = True
            pivots.append((int(split.test_indices[len(split.test_indices) // 2]), fit))
        daily, coeff = cal.book(fit_mask(fit))
        review.cache[fit.tobytes()] = daily.cpu().numpy()
        aims = daily[:, None].expand(-1, STAGGER, -1, -1).flatten(0, 1)
        net, turnover, borrow, _ = replay_cuda(aims, review.phases.repeat(len(ARMS), 1), *opening, FEES)
        net = net.reshape(len(ARMS), STAGGER, len(FEES), n)
        pooled = net.mean(1)
        boot_inputs = torch.cat((pooled, net.flatten(0, 1)))[:, SCORED_FEES]
        ix = np.arange(n) if split is None else split.test_indices
        boot = bootstrap(
            paired_growth(boot_inputs[..., ix], baseline[ix]),
            ix,
            primary=PRIMARY_INDEX,
            families={"pooled": slice(0, len(ARMS)), "native": slice(len(ARMS), None)},
        )
        audit = book_audit(daily, review.geo)
        if split is None:
            paths = pooled.cpu().numpy()
            cpu = replay.run(
                review.cache[fit.tobytes()][PRIMARY_INDEX],
                FEES,
                annual_borrow=0.005,
                long_only=None,
                rebalance_mask=review.phase_zero,
                defer_unquoted=True,
            )
            p = PRIMARY_INDEX * STAGGER
            parity = {
                "returns": float(np.max(np.abs(net[PRIMARY_INDEX, 0].cpu().numpy() - cpu.returns))),
                "turnover": float(np.max(np.abs(turnover[p].cpu().numpy() - cpu.turnover))),
                "borrow": float(np.max(np.abs(borrow[p].cpu().numpy() - cpu.borrow))),
            }
            summary = {
                "audit": audit,
                "bootstrap": boot,
                "surface": family_stats(paths),
                "parity": parity,
                "annualized_turnover": (turnover.reshape(len(ARMS), STAGGER, len(FEES), n).mean((1, 3)) * 252).tolist(),
                "phases_with_fills": (turnover[:, FEES.index(5)] > 0)
                .any(-1)
                .reshape(len(ARMS), STAGGER)
                .sum(-1)
                .tolist(),
            }
            result = {
                "dates": dates,
                "pooled_gross": paths[:, FEES.index(0)].astype("<f4"),
                "pooled_5bp": paths[:, FEES.index(5)].astype("<f4"),
                "review_calibration": coeff.cpu().numpy().astype("<f4"),
            }
        else:
            fold_returns = pooled[:, SCORED_FEES].cpu().numpy()
            train_sr.append(sharpe(fold_returns[..., split.train_indices]))
            test_sr.append(sharpe(fold_returns[..., split.test_indices]))
            fills = turnover[:, FEES.index(5)]
            folds.append(
                {
                    "split": split.split_id,
                    "test_groups": list(split.test_groups),
                    "audit": audit,
                    "phases_with_train_fills": int((fills[:, split.train_indices] > 0).any(-1).sum().item()),
                    "phases_with_test_fills": int((fills[:, split.test_indices] > 0).any(-1).sum().item()),
                    "bootstrap": boot,
                }
            )
        print(f"evaluated fold {len(folds)}/20 with all 30 paths", flush=True)

    last_shock = {}
    for pivot, fit in pivots:
        # Different splits can share a midpoint. Cache only the common causal features, not the fit.
        if pivot not in last_shock:
            raw, g = review.native_shock(pivot + WARMUP)
            last_shock = {pivot: Calibrator(raw, g, train_opening)}
        altered = last_shock[pivot].book(fit_mask(fit))[0].cpu().numpy()
        native.append(prefix_evidence(review.cache[fit.tobytes()], altered, pivot, phase_np))
        print(f"verified native SIP/reference probe {len(native)}/{len(pivots)}", flush=True)

    pack = review_pack(root, data)
    canonical = evaluate(
        pack,
        {label: partial(review.build, i) for i, label in enumerate(ARMS)},
        selected=PRIMARY,
        experiment_id=EXPERIMENT,
        hypothesis=HYPOTHESIS,
        git_commit=binding["source_commit"],
        strategy_sha256=binding["source_bundle_sha256"],
        phase_period=STAGGER,
        cpcv_test_groups=3,
        defer_unquoted=True,
    )
    canonical.update(
        compute_target="google-colab-cuda: " + torch.cuda.get_device_name(device),
        eligible_to_request_sealed=False,
        calendar_view=pack.manifest,
    )
    write_json(root / "canonical.json", canonical)
    ex = {}
    for sector, stocks in SECTOR_GROUPS.items():
        shock, g = review.excluded(set(stocks.split()))
        daily = Calibrator(shock, g, train_opening).book(fit_mask(full))[0]
        book = daily[PRIMARY_INDEX, None].expand(STAGGER, -1, -1)
        net = replay_cuda(book, review.phases, *opening, FEES)[0].mean(0).cpu().numpy()
        ex[sector] = {str(bp): performance(row, 252) for bp, row in zip(FEES, net, strict=True)}
    cpcv = {}
    a, b = (np.stack(x) for x in (train_sr, test_sr))
    for j, cost in enumerate((5, 10)):
        values = paths[:, FEES.index(cost)]
        sr = values.mean(-1) / np.maximum(values.std(-1, ddof=1), 1e-20)
        cpcv[str(cost)] = {
            "pbo": compute_pbo(a[:, j], b[:, j], ARMS).pbo,
            "dsr": deflated_sharpe_ratio(values[PRIMARY_INDEX], len(ARMS), float(sr.std(ddof=1)))[0],
            "positive_test_fraction": float((b[:, j, PRIMARY_INDEX] > 0).mean()),
        }
    return (
        summary
        | {
            "folds": folds,
            "phase_pooled_cpcv": cpcv,
            "ex_sector": ex,
            "native_prefix": native,
            "canonical_prefix": review.canonical_shocks,
        },
        result | {"train_sharpe": a.astype("<f4"), "test_sharpe": b.astype("<f4")},
    )


def telemetry(path):
    utilized, memory = [], []
    for row in path.read_text().splitlines():
        fields = row.split(", ")
        if len(fields) == 2 and all(x.isdigit() for x in fields):
            gpu, mem = map(int, fields)
            utilized.append(gpu)
            memory.append(mem)
    if not utilized:
        raise RuntimeError("no live NVIDIA utilization samples")
    return {
        "samples": len(utilized),
        "median_gpu_busy_pct": float(np.median(utilized)),
        "p10_gpu_busy_pct": float(np.percentile(utilized, 10)),
        "samples_gpu_busy_at_least_90pct": sum(x >= 90 for x in utilized),
        "peak_device_memory_mib": max(memory),
    }


def write_result(root, evidence, audit, arrays, *, workload_seconds):
    write_json(
        root / "gpu.json",
        evidence | audit | {"canonical_sha256": digest(root / "canonical.json"), "workload_seconds": workload_seconds},
    )
    np.savez(root / "paths.npz", **arrays)


def run(root, binding):
    started = time.monotonic()
    if any(digest(root / name) != sha for name, sha in binding["input_sha256"].items()):
        raise ValueError("SIP worker input failed its SHA-256 binding")
    if json.loads((root / "preregistration.json").read_bytes()) != registration():
        raise ValueError("SIP worker preregistration mismatch")
    if not torch.cuda.is_available() or torch.cuda.device_count() != 1:
        raise RuntimeError("ALPHA-62 requires a dedicated Google Colab GPU; CPU fallback is prohibited")
    os.environ.setdefault("CUBLAS_WORKSPACE_CONFIG", ":4096:8")
    torch.backends.cuda.matmul.allow_tf32 = False
    torch.backends.cudnn.allow_tf32 = False
    torch.use_deterministic_algorithms(True)
    torch.backends.cuda.enable_cudnn_sdp(False)
    device = torch.device("cuda:0")
    gpu = torch.cuda.get_device_properties(device)
    dtype = torch.float16 if "T4" in gpu.name else torch.bfloat16
    if dtype == torch.bfloat16 and not torch.cuda.is_bf16_supported(including_emulation=False):
        raise RuntimeError(f"registered accelerator requires native BF16: {gpu.name}")
    print(f"{gpu.name} {dtype} on {torch.__version__} CUDA {torch.version.cuda}; admitting full SIP cube", flush=True)
    data = load(root)
    macro = torch.as_tensor(data.baseline[:, 1], device=device)
    features = microstructure(data.tape, data.bar_vwap, macro, device)
    g = geometry(torch.as_tensor(data.bars, device=device), torch.as_tensor(data.spy, device=device), macro)
    with (root / "nvidia.csv").open("wb") as log:
        monitor = subprocess.Popen(
            ["nvidia-smi", "--query-gpu=utilization.gpu,memory.used", "--format=csv,noheader,nounits", "-l", "1"],
            stdout=log,
            stderr=subprocess.STDOUT,
        )
        start = time.monotonic()
        try:
            models, traces = train(data, features, g, dtype)
        finally:
            monitor.terminate()
            monitor.wait(timeout=10)
    seconds = sum(t["cuda_seconds"] for t in traces)
    if not 1_200 <= seconds <= 2_400:
        raise ValueError(f"registered training duration not met: {seconds:.1f} CUDA-event seconds")
    evidence = {
        "schema": CUDA_SCHEMA,
        "binding": binding,
        "device": gpu.name,
        "dtype": str(dtype),
        "cuda": True,
        "arms": list(ARMS),
        "primary": PRIMARY,
        "authority_state": "OBSERVE",
        "crypto_observations": 0,
        "sealed_looks": 0,
        "torch": torch.__version__,
        "torch_cuda": torch.version.cuda,
        "device_memory_bytes": gpu.total_memory,
        "peak_allocated_vram_bytes": torch.cuda.max_memory_allocated(device),
        "training_cuda_seconds": seconds,
        "training_wall_seconds": time.monotonic() - start,
        "training_utilization": telemetry(root / "nvidia.csv"),
        "trajectories": traces,
        "scope": {
            "start": str(data.dates[0]),
            "end": LAST,
            "sessions": len(data.dates),
            "observed_bars": BARS,
            "authority_state": "OBSERVE",
            "crypto_observations": 0,
            "sealed_looks": 0,
        },
    }
    print(f"fitted all {len(traces)} models in {seconds:.2f} CUDA-event seconds; starting frozen review", flush=True)
    with torch.no_grad():
        with torch.autocast("cuda", dtype=dtype):
            embeddings = [embed(model, features, 0, len(data.dates), training=False) for model in models]
            raw = torch.stack([model.score(em, g.admitted) for model, em in zip(models, embeddings, strict=True)])
        audit, arrays = study(Review(data, device, dtype, models, features, g, raw, embeddings), data, binding, root)
    write_result(root, evidence, audit, arrays, workload_seconds=time.monotonic() - started)
