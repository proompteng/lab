"""Training-only GPU activity and direct Tensor Core samples for the repeat."""

from __future__ import annotations

import csv
import signal
import subprocess
from contextlib import contextmanager
from datetime import datetime
from itertools import pairwise

import numpy as np

BUSY_COMMAND = [
    "nvidia-smi",
    "--query-gpu=timestamp,utilization.gpu,memory.used",
    "--format=csv,noheader,nounits",
    "-l",
    "1",
]
TENSOR_COMMAND = [
    "nvidia-smi",
    "dmon",
    "-i",
    "0",
    "-s",
    "u",
    "-o",
    "T",
    "-d",
    "1",
    "--gpm-metrics",
    "5",
    "--gpm-options",
    "d",
    "--format",
    "csv,nounit",
]


@contextmanager
def record(path, command):
    with path.open("xb") as log:
        process = subprocess.Popen(command, stdout=log, stderr=subprocess.STDOUT)
        try:
            yield
        finally:
            process.send_signal(signal.SIGINT)
            try:
                process.wait(timeout=5)
            except subprocess.TimeoutExpired:
                process.terminate()
                process.wait(timeout=5)


def percent(value):
    try:
        n = float(value.strip().rstrip("%"))
    except ValueError:
        return None
    return n if 0 <= n <= 100 else None


def tensor_column(path):
    """Require the named device-level NVML counter, never substitute aggregate GPU busy."""
    col = None
    samples = []
    for row in csv.reader(path.read_text().splitlines()):
        if row and row[0].lstrip().startswith("#"):
            labels = [item.strip().lstrip("#").strip().lower() for item in row]
            col = next((labels.index(key) for key in ("mmaact", "any_tensor_util") if key in labels), col)
        elif col is not None and len(row) > col and (value := percent(row[col])) is not None:
            samples.append(value)
    return samples


def summary(busy_path, tensor_path):
    gpu, memory, times = [], [], []
    for row in csv.reader(busy_path.read_text().splitlines()):
        if len(row) != 3 or (value := percent(row[1])) is None or not row[2].strip().isdigit():
            continue
        stamp = datetime.fromisoformat(row[0].strip().replace("/", "-"))
        gpu.append(value)
        memory.append(int(row[2]))
        times.append(stamp)
    if len(gpu) < 2 or any(b <= a for a, b in pairwise(times)):
        raise RuntimeError("no ordered live GPU utilization samples")
    tensor = tensor_column(tensor_path)
    return {
        "samples": len(gpu),
        "sample_span_seconds": (times[-1] - times[0]).total_seconds(),
        "median_gpu_busy_pct": float(np.median(gpu)),
        "p10_gpu_busy_pct": float(np.percentile(gpu, 10)),
        "samples_gpu_busy_at_least_90pct": sum(x >= 90 for x in gpu),
        "peak_device_memory_mib": max(memory),
        "tensor_counter": {
            "metric": "NVML_GPM_METRIC_ANY_TENSOR_UTIL",
            "samples": len(tensor),
            "median_pct": float(np.median(tensor)) if tensor else None,
            "p10_pct": float(np.percentile(tensor, 10)) if tensor else None,
            "samples_at_least_90pct": sum(x >= 90 for x in tensor),
        },
    }
