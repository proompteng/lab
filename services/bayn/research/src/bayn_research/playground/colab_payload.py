"""Colab worker source. Runs only after the launcher verifies the dev calendars."""

from __future__ import annotations

import json
from statistics import median
from time import perf_counter

import numpy as np


def benchmark(daily, program: str, repeats: int, digest: str) -> None:
    import torch
    import triton

    if not torch.cuda.is_available():
        raise RuntimeError("expected a real Colab CUDA device")
    torch.set_num_threads(1)
    env: dict = {"__name__": "bayn_colab_program"}
    exec(compile(program, "bayn_colab_program.py", "exec"), env)
    run = env["run"]

    def timed(device):
        result, seconds = None, []
        for i in range(repeats + 1):
            if device == "cuda":
                torch.cuda.synchronize()
            before = perf_counter()
            result = run(daily, device)
            if device == "cuda":
                torch.cuda.synchronize()
            if i:
                seconds.append(perf_counter() - before)
        if isinstance(result, torch.Tensor):
            result = result.detach().cpu().numpy()
        return np.asarray(result, dtype=np.float64), median(seconds)

    cpu, cpu_seconds = timed("cpu")
    gpu, gpu_seconds = timed("cuda")
    if cpu.shape != gpu.shape or cpu.size == 0 or not np.isfinite(cpu).all() or not np.isfinite(gpu).all():
        raise ValueError("CPU/GPU comparison requires matching, nonempty, finite outputs")
    maximum_difference = float(np.max(np.abs(cpu - gpu)))
    parity = bool(np.allclose(cpu, gpu, rtol=1e-5, atol=1e-7))
    print(
        json.dumps(
            {
                "schema": "bayn.playground.colab-receipt.v1",
                "payload_sha256": digest,
                "max_date": daily["max_date"].item(),
                "device": torch.cuda.get_device_name(0),
                "cuda": torch.version.cuda,
                "pytorch": torch.__version__,
                "triton": triton.__version__,
                "cpu_threads": torch.get_num_threads(),
                "output_shape": list(gpu.shape),
                "timed_repetitions": repeats,
                "cpu_seconds": cpu_seconds,
                "gpu_seconds": gpu_seconds,
                "speedup": cpu_seconds / gpu_seconds,
                "parity_max_abs_diff": maximum_difference,
                "parity_pass": parity,
            },
            allow_nan=False,
        ),
        flush=True,
    )
    if not parity:
        raise RuntimeError("CPU/GPU parity outside rtol=1e-5 and atol=1e-7")
