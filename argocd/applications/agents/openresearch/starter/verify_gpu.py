#!/usr/bin/env python3
"""Minimal CUDA verification script for OpenResearch Kubernetes GPU runs."""

from __future__ import annotations

import json
import math
import platform
import socket
import time
from typing import Any


def assert_within_tolerance(max_abs_error: float, tolerance: float) -> None:
    """Fail when the GPU result is non-finite or deviates beyond tolerance."""
    if not math.isfinite(max_abs_error):
        raise AssertionError(f"CUDA matmul max_abs_error is not finite: {max_abs_error}")
    if max_abs_error > tolerance:
        raise AssertionError(
            f"CUDA matmul max_abs_error {max_abs_error:.6e} exceeds tolerance {tolerance:.6e}"
        )


def verify_with_torch(
    torch_module: Any,
    *,
    size: int = 256,
    seed: int = 20261220,
    tolerance: float = 1e-4,
) -> dict[str, Any]:
    """Run a small deterministic CUDA matmul check against a CPU FP64 reference."""
    if not torch_module.cuda.is_available() or torch_module.cuda.device_count() < 1:
        raise RuntimeError("CUDA device is required; refusing CPU fallback")

    device_index = int(torch_module.cuda.current_device())
    device_count = int(torch_module.cuda.device_count())
    props = torch_module.cuda.get_device_properties(device_index)
    device_name = str(torch_module.cuda.get_device_name(device_index))
    major = int(getattr(props, "major", 0))
    minor = int(getattr(props, "minor", 0))
    total_memory_mib = round(int(getattr(props, "total_memory", 0)) / (1024 * 1024), 2)

    matmul_backend = getattr(getattr(torch_module.backends, "cuda", None), "matmul", None)
    if matmul_backend is not None and hasattr(matmul_backend, "allow_tf32"):
        matmul_backend.allow_tf32 = False

    gen = torch_module.Generator(device="cpu")
    gen.manual_seed(seed)
    a_cpu = torch_module.randn((size, size), generator=gen, dtype=torch_module.float32)
    b_cpu = torch_module.randn((size, size), generator=gen, dtype=torch_module.float32)
    ref_cpu = (a_cpu.double() @ b_cpu.double()).float()

    device_spec = f"cuda:{device_index}"
    a_gpu = a_cpu.to(device_spec)
    b_gpu = b_cpu.to(device_spec)

    _ = torch_module.matmul(a_gpu, b_gpu)
    torch_module.cuda.synchronize(device_index)

    start = time.perf_counter()
    out_gpu = torch_module.matmul(a_gpu, b_gpu)
    torch_module.cuda.synchronize(device_index)
    elapsed_ms = (time.perf_counter() - start) * 1000.0

    max_abs_error = float((out_gpu.cpu() - ref_cpu).abs().max().item())
    output_checksum = float(out_gpu.double().sum().item())
    assert_within_tolerance(max_abs_error, tolerance)

    cuda_version = getattr(getattr(torch_module, "version", None), "cuda", None)
    return {
        "status": "ok",
        "hostname": socket.gethostname(),
        "python_version": platform.python_version(),
        "torch_version": str(torch_module.__version__),
        "cuda_version": None if cuda_version is None else str(cuda_version),
        "device": {
            "index": device_index,
            "count": device_count,
            "name": device_name,
            "compute_capability": f"{major}.{minor}",
            "total_memory_mib": total_memory_mib,
        },
        "check": {
            "operation": f"fp32_matmul_{size}x{size}",
            "seed": seed,
            "max_abs_error": max_abs_error,
            "tolerance": tolerance,
            "passed": True,
            "elapsed_ms": round(elapsed_ms, 4),
            "output_checksum": output_checksum,
        },
    }


def run_verification() -> dict[str, Any]:
    import torch

    return verify_with_torch(torch)


def main() -> int:
    report = run_verification()
    print(json.dumps(report, indent=2, sort_keys=True))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
