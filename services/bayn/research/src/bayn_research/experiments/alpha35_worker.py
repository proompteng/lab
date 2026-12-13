"""One persistent CUDA worker, invoked by the scoped Colab transport."""

from __future__ import annotations

import gzip
import json
import statistics
import time
from pathlib import Path

import numpy as np
import torch

from bayn_research.experiments.alpha35_eval import (
    BLOCK,
    COSTS,
    LABELS,
    PRIMARY,
    SEED,
    build_targets,
    evaluate_cuda,
    load_panel,
    on_device,
    registration_bytes,
)
from bayn_research.kernels import alpha35_cuda as kernels
from bayn_research.models.alpha35_inputs import decode_text, finbert_changes, lagged_filing_changes


def evidence_bytes(value: dict) -> bytes:
    return json.dumps(value, allow_nan=False, sort_keys=True, separators=(",", ":")).encode()


def filing_panel(panel, docs, changes) -> np.ndarray:
    return np.stack([lagged_filing_changes(panel.dates, docs[s], changes) for s in panel.symbols], axis=1)


def _benchmark(close, market, factors, groups, days, keep):
    risk = kernels.market_risk(close, market, days, groups, keep)
    bets = kernels.rank(factors[days, :, 1], risk.eligible).unsqueeze(-2)
    weights, _, _ = kernels.optimize(bets, torch.zeros_like(bets), risk)
    return risk.covariance, weights


def _parity(panel, filing) -> dict:
    days = np.arange(1000, 1032)
    timings, results = {}, {}
    for device in ("cuda", "cpu"):
        _, close, market, _, _, factors, groups = on_device(panel, filing, device)
        d = torch.as_tensor(days, device=device)
        keep = torch.isfinite(factors[d]).any(dim=-1)

        args = (close, market, factors, groups, d, keep)
        _benchmark(*args)
        samples = []
        for _ in range(3):
            if device == "cuda":
                torch.cuda.synchronize()
            start = time.perf_counter()
            output = _benchmark(*args)
            if device == "cuda":
                torch.cuda.synchronize()
            samples.append(time.perf_counter() - start)
        timings[device] = statistics.median(samples)
        results[device] = [tensor.cpu().numpy() for tensor in output]
    errors = [float(np.max(np.abs(g - c))) for g, c in zip(results["cuda"], results["cpu"], strict=True)]
    if errors[0] > 2e-12 or errors[1] > 2e-9:
        raise ValueError(f"ALPHA-35 CPU/CUDA parity failed: {errors}")
    return {
        "review_dates": panel.dates[days].tolist(),
        "repetitions_each": 3,
        "cpu_threads": torch.get_num_threads(),
        "seconds": timings,
        "cpu_over_gpu": timings["cpu"] / timings["cuda"],
        "max_covariance_diff": errors[0],
        "max_weight_diff": errors[1],
        "max_numerical_diff": max(errors),
    }


def _filing_causality(panel, docs, changes, original) -> dict:
    cutoff = "2020-01-03"
    altered = changes | {
        doc.filing.accession: tuple(-v for v in changes[doc.filing.accession])
        for rows in docs.values()
        for doc in rows
        if doc.filing.filed >= cutoff and doc.filing.accession in changes
    }
    shocked = filing_panel(panel, docs, altered)
    cut = int(np.searchsorted(panel.dates, cutoff, side="right")) + 1
    if original[:cut].tobytes() != shocked[:cut].tobytes():
        raise ValueError("A future filing entered the pre-filing signal")

    def rebuild(filing):
        _, c, market, _, _, factors, groups = on_device(panel, filing, "cuda")
        w, _ = build_targets(c, market, factors, groups, (LABELS.index(PRIMARY),), primary_schedule_only=True)
        return w[0].cpu().numpy()

    before, after = rebuild(original), rebuild(shocked)
    if before[:cut].tobytes() != after[:cut].tobytes() or np.array_equal(before[cut:], after[cut:]):
        raise ValueError("ALPHA-35 future filing shock did not preserve only the causal prefix")
    return {
        "first_shocked_filed_date": cutoff,
        "unchanged_through": str(panel.dates[cut - 1]),
        "prefix_bitwise_equal": True,
        "max_post_shock_weight_diff": float(np.max(np.abs(before[cut:] - after[cut:]))),
    }


def run(root: Path, manifest: dict) -> None:
    if not torch.cuda.is_available():
        raise RuntimeError("ALPHA-35 requires a live CUDA device; there is no CPU fallback")
    if (root / "preregistration.json").read_bytes() != registration_bytes():
        raise ValueError("ALPHA-35 preregistered protocol differs from the scoring program")
    device_name = torch.cuda.get_device_name(0)
    torch.set_num_threads(2)
    panel = load_panel(root / "panel.npz", manifest["panel_sha256"])
    docs = decode_text(root / "text", panel.symbols, manifest["text_sha256"])
    torch.cuda.reset_peak_memory_stats()
    changes, nlp = finbert_changes(docs)
    if set(s for s, rows in docs.items() if any(r.filing.accession in changes for r in rows)) != set(panel.symbols):
        raise ValueError("Missing FinBERT filing comparisons for one or more issuers")
    filing = filing_panel(panel, docs, changes)
    torch.cuda.synchronize()
    start, end = torch.cuda.Event(enable_timing=True), torch.cuda.Event(enable_timing=True)
    start.record()
    evaluation, checkpoint = evaluate_cuda(panel, filing)
    causal = _filing_causality(panel, docs, changes, filing)
    net = torch.as_tensor(checkpoint["base_returns"][..., COSTS.index(5)].copy(), device="cuda")
    base = torch.as_tensor(panel.baseline.mean(axis=1), device="cuda")
    draws = {"draws": 512, "block": BLOCK, "seed": SEED}
    first = kernels.bootstrap(net, base, **draws)
    second = kernels.bootstrap(net, base, **draws)
    if not all(torch.equal(row, second[name]) for name, row in first.items()):
        raise ValueError("Seeded GPU bootstrap is not bitwise deterministic")
    end.record()
    end.synchronize()
    numerical_s = start.elapsed_time(end) / 1000
    parity = _parity(panel, filing)
    evaluation |= {
        "schema": "bayn.alpha35.gpu-evaluation.v1",
        "input_manifest": manifest,
        "sealed_looks": 0,
        "finbert": nlp,
        "future_filing_causality": causal,
        "bootstrap_determinism": {"bitwise_equal": True, "draws_per_repetition": draws["draws"]},
        "compute": {
            "device_name": device_name,
            "torch": str(torch.__version__),
            "cuda": torch.version.cuda,
            "gpu_numerical_stage_seconds": numerical_s,
            "gpu_total_compute_seconds": numerical_s + nlp["inference_seconds"],
            "peak_gpu_bytes": torch.cuda.max_memory_allocated(),
            "paired_benchmark": parity,
        },
    }
    (root / "evaluation.json").write_bytes(evidence_bytes(evaluation))
    (root / "filing-changes.json.gz").write_bytes(gzip.compress(evidence_bytes(changes), mtime=0))
    np.savez_compressed(root / "checkpoint.npz", **checkpoint)
