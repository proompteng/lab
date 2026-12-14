"""Measure ALPHA-62 optimizer variants on the pinned stock tape."""

from __future__ import annotations

import csv
import json
import os
import shutil
import sqlite3
import statistics
import subprocess
import sys
import time
from contextlib import closing
from functools import partial
from itertools import pairwise
from pathlib import Path

import numpy as np
import torch

from bayn_research.studies.alpha62.alpha62_fit import (
    draw_starts,
    embed,
    opening_inputs,
    portfolio_loss,
    run_step,
    train_one,
)
from bayn_research.studies.alpha62.alpha62_microstructure import (
    Microstructure,
    channels_last_time_conv,
    geometry,
    microstructure,
    time_conv,
)
from bayn_research.studies.alpha62.alpha62_protocol import (
    ACTIVATION_REPEAT,
    ARMS,
    BUSY_THRESHOLD,
    ENCODER_REPEAT,
    FUSION_REPEAT,
    PRETRAIN_ENDS,
    PRIMARY,
    PROFILE_HZ,
    SEEDS,
    activation_registration,
    encoder_registration,
    fusion_registration,
)
from bayn_research.studies.alpha62.alpha62_sip import load
from bayn_research.studies.alpha62.alpha62_worker import configure_cuda, verify_inputs, write_json
from bayn_research.validation.portfolio import OpeningReplay

ENCODERS = {
    "checkpointed": embed,
    "retained": lambda model, features, lo, hi, **_: embed(model, features, lo, hi, training=False),
    "packed": lambda model, features, lo, hi, **_: model.day_embeddings(
        features.slots[lo:hi], features.observed[lo:hi], features.daily[lo:hi]
    ),
}
TENSOR_NAMES = ("Tensor Active [Throughput %]", "Tensor Active")
SECOND = 10**9


def replay_key(mode, arm, end):
    return f"alpha62:{mode}:{arm}:{end}"


def quantize_seconds(start, stop, readings):
    """Count only fully contained, sufficiently sampled seconds; never bridge missing counter values."""
    bins = [[] for _ in range((stop - start) // SECOND)]
    for timestamp, percent in readings:
        slot = (timestamp - start) // SECOND
        if 0 <= slot < len(bins) and 0 <= percent <= 100:
            bins[slot].append(percent)
    means = [statistics.mean(values) for values in bins if len(values) >= PROFILE_HZ * 4 // 5]
    return {
        "possible_seconds": len(bins),
        "well_sampled_seconds": len(means),
        "seconds_at_least_90pct": sum(value >= BUSY_THRESHOLD for value in means),
        "median_pct": statistics.median(means) if means else None,
    }


def measurements(database, raw_file, keys):
    with closing(sqlite3.connect(f"file:{database}?mode=ro", uri=True)) as sql, raw_file.open("w", newline="") as out:
        windows = sql.execute(
            "SELECT start, end, label FROM (SELECT n.start, n.end, coalesce(n.text, s.value) AS label "
            "FROM NVTX_EVENTS n LEFT JOIN StringIds s ON n.textId=s.id) WHERE label LIKE 'alpha62:%' ORDER BY start"
        ).fetchall()
        if {key for _, _, key in windows} != keys or len(windows) != len(keys):
            raise ValueError("Nsight did not record exactly one range for each registered training window")
        if any(stop is None or stop <= start for start, stop, _ in windows) or any(
            stop > next_start for (_, stop, _), (next_start, _, _) in pairwise(windows)
        ):
            raise ValueError("Nsight optimizer ranges are incomplete or overlap")
        metrics = sql.execute("SELECT name FROM sqlite_master WHERE type='table' AND name='GPU_METRICS'").fetchone()
        tensor = (
            sql.execute(
                "SELECT typeId, metricId, metricName FROM TARGET_INFO_GPU_METRICS WHERE metricName IN (?, ?)",
                TENSOR_NAMES,
            ).fetchall()
            if metrics
            else []
        )
        if len(tensor) > 1:
            raise ValueError("expected a single direct Tensor Active counter on the dedicated device")
        writer = csv.writer(out, lineterminator="\n")
        writer.writerow(("phase", "start_ns", "stop_ns", "timestamp_ns", "tensor_active_pct"))
        results = {}
        for start, stop, key in windows:
            readings = []
            if tensor:
                readings = sql.execute(
                    "SELECT timestamp, value FROM GPU_METRICS WHERE typeId=? AND metricId=? "
                    "AND timestamp>=? AND timestamp<? AND value IS NOT NULL ORDER BY timestamp",
                    (*tensor[0][:2], start, stop),
                ).fetchall()
            writer.writerows((key, start, stop, timestamp, value) for timestamp, value in readings)
            results[key] = quantize_seconds(start, stop, readings) | {"samples": len(readings)}
        return tensor[0][2] if tensor else None, results


def variants(protocol):
    chosen = {mode for _arm, modes in protocol["plan"] for mode in modes}
    configured = {name: {"encode": encode} for name, encode in ENCODERS.items() if name in chosen}
    if "fused" in chosen:
        configured["fused"] = {
            "encode": ENCODERS["retained"],
            "loss_fn": torch.compile(
                portfolio_loss, backend="inductor", fullgraph=True, dynamic=False, options={"triton.cudagraphs": False}
            ),
        }
    if "nhwc" in chosen:
        configured["nhwc"] = configured["fused"] | {"convolution": channels_last_time_conv}
    return configured


def parity(arm, modes, reference, implementations, features, geo, inputs, macro, device, dtype):
    setups = {}
    for mode in (reference, *modes):
        options = implementations[mode].copy()
        torch.manual_seed(SEEDS[0])
        model = Microstructure(arm, convolution=options.pop("convolution", time_conv)).to(device)
        setups[mode] = (
            partial(run_step, model, arm, features, geo, inputs, macro, dtype=dtype, **options),
            tuple(model.parameters()),
        )
    solve, params = setups[reference]
    rng = np.random.default_rng(SEEDS[0])
    comparisons = []
    for end in PRETRAIN_ENDS:
        first = torch.as_tensor(draw_starts(rng, end, 1 if model.hierarchical else 32), device=device)
        loss = solve(end, first)
        ref = torch.cat([value.flatten() for value in torch.autograd.grad(loss, params)])
        denom = ref.norm().clamp_min(1e-12)
        for mode in modes:
            torch.cuda.synchronize()
            start = time.monotonic()
            trial, trial_params = setups[mode]
            trial_loss = trial(end, first)
            jac = torch.cat([value.flatten() for value in torch.autograd.grad(trial_loss, trial_params)])
            torch.cuda.synchronize()
            comparisons.append(
                {
                    "mode": mode,
                    "arm": arm,
                    "end": end,
                    "loss_abs_error": (trial_loss - loss).abs().item(),
                    "grad_relative_l2_error": ((jac - ref).norm() / denom).item(),
                    "reference_gradient_l2": denom.item(),
                    "forward_backward_wall_seconds": time.monotonic() - start,
                }
            )
    return comparisons


def protocol_for(repeat):
    if repeat == ACTIVATION_REPEAT:
        return activation_registration()
    if repeat == FUSION_REPEAT:
        return fusion_registration()
    if repeat == ENCODER_REPEAT:
        return encoder_registration()
    raise ValueError(f"unknown ALPHA-62 profile: {repeat}")


def measure(root, repeat):
    device, gpu, dtype = configure_cuda()
    protocol = protocol_for(repeat)
    reference, timed_region = {
        ACTIVATION_REPEAT: ("checkpointed", None),
        FUSION_REPEAT: ("retained", "portfolio"),
        ENCODER_REPEAT: ("fused", "encoder"),
    }[repeat]
    implementations = variants(protocol)
    print(f"{gpu.name} / {dtype}; measuring pinned SIP CUDA optimizer replays", flush=True)
    data = load(root)
    macro = torch.as_tensor(data.baseline[:, 1], device=device)
    features = microstructure(data.tape, data.bar_vwap, macro, device)
    geo = geometry(torch.as_tensor(data.bars, device=device), torch.as_tensor(data.spy, device=device), macro)
    inputs = opening_inputs(OpeningReplay(data.dates, data.bars), device)
    traces, comparisons = [], []
    for arm, modes in protocol["plan"]:
        if len(modes) > 1:
            print(f"Checking {arm} score-to-loss and gradient parity before profiling", flush=True)
            comparisons.extend(
                parity(
                    arm,
                    tuple(mode for mode in modes if mode != reference),
                    reference,
                    implementations,
                    features,
                    geo,
                    inputs,
                    macro,
                    device,
                    dtype,
                )
            )
        for mode in modes:
            torch.cuda.reset_peak_memory_stats(device)
            print(f"Measuring {arm} {mode} at each registered burn-in end", flush=True)
            model, trace = train_one(
                arm,
                SEEDS[0],
                features,
                geo,
                inputs,
                macro,
                dtype,
                **implementations[mode],
                budget=protocol["window_cuda_event_seconds"],
                range_label=mode,
                timed_region=timed_region,
            )
            traces.append(trace | {"mode": mode, "peak_allocated_bytes": torch.cuda.max_memory_allocated(device)})
            del model
    write_json(
        root / "replays.json",
        {
            "traces": traces,
            "parity": comparisons,
            "device": gpu.name,
            "dtype": str(dtype),
            "torch": torch.__version__,
            "torch_cuda": torch.version.cuda,
            "device_memory_bytes": gpu.total_memory,
            "scope": {"observed_bars": int((data.tape.dollars > 0).sum()), "last": str(data.dates[-1])},
        },
    )


def qualifies_nhwc(protocol, parity_rows, metric_name, counters):
    windows = {(arm, end) for arm, _ in protocol["plan"] for end in protocol["ends"]}
    limits = protocol["parity"]
    parity_keys = {(row["arm"], row["end"]) for row in parity_rows if row["mode"] == "nhwc"}
    if (
        parity_keys != windows
        or len(parity_rows) != len(windows)
        or not all(
            0 <= row["loss_abs_error"] <= limits["maximum_absolute_loss_difference"]
            and 0 <= row["grad_relative_l2_error"] <= limits["maximum_relative_l2_gradient_difference"]
            and 0 < row["reference_gradient_l2"] < float("inf")
            for row in parity_rows
        )
    ):
        return False
    if metric_name not in TENSOR_NAMES:
        return False
    for arm, end in windows:
        counts = counters[replay_key("nhwc", arm, end)]
        total = counts["possible_seconds"]
        if not 0 < total == counts["well_sampled_seconds"] or counts["seconds_at_least_90pct"] * 10 < total * 9:
            return False
    return True


def run(root, binding):
    start = time.monotonic()
    repeat = binding["execution_repeat"]
    protocol = protocol_for(repeat)
    verify_inputs(root, binding, protocol)
    if binding["input_sha256"] != protocol["input_sha256"] or binding["execution_repeat"] != protocol["replication"]:
        raise ValueError("activation profile must use the original development inputs and registered plan")
    nsys = shutil.which("nsys")
    if not nsys:
        raise RuntimeError("Colab runtime image has no Nsight Systems executable")
    env = os.environ | {
        "PYTHONPATH": str(Path(__file__).resolve().parents[3]),
        "TORCHINDUCTOR_COMPILE_THREADS": "4",
    }
    prefix = root / "activation"
    command = [
        nsys,
        "profile",
        "--sample=none",
        "--trace=nvtx",
        "--cpuctxsw=none",
        "--gpu-metrics-devices=0",
        f"--gpu-metrics-frequency={PROFILE_HZ}",
        "--output",
        str(prefix),
        sys.executable,
        "-u",
        "-m",
        __name__,
        str(root),
        repeat,
    ]
    subprocess.run(command, env=env, check=True, timeout=420 if repeat == ACTIVATION_REPEAT else 840)
    subprocess.run([nsys, "export", "-t", "sqlite", str(prefix.with_suffix(".nsys-rep"))], check=True, timeout=60)
    keys = {replay_key(mode, arm, end) for arm, modes in protocol["plan"] for mode in modes for end in protocol["ends"]}
    name, counters = measurements(prefix.with_suffix(".sqlite"), root / "tensor.csv", keys)
    replay = json.loads((root / "replays.json").read_bytes())
    if repeat == ENCODER_REPEAT:
        replay["qualified_for_sustained_repeat"] = qualifies_nhwc(protocol, replay["parity"], name, counters)
    write_json(
        root / "gpu.json",
        replay
        | {
            "schema": protocol["schema"],
            "binding": binding,
            "primary": PRIMARY,
            "arms": list(ARMS),
            "tensor_counter": name,
            "ranges": counters,
            "cuda": True,
            "crypto_observations": 0,
            "sealed_looks": 0,
            "authority_state": "OBSERVE",
            "workload_seconds": time.monotonic() - start,
        },
    )


if __name__ == "__main__":
    measure(Path(sys.argv[1]), sys.argv[2])
