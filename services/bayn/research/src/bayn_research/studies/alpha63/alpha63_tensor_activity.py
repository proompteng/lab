"""Bound GPU hardware counters to the original fit interval."""

import shutil
import sqlite3
import subprocess
import sys
from time import monotonic, sleep

BEGIN, END = "ALPHA63_FIT_BEGIN", "ALPHA63_FIT_END"
EXCLUSIVE, MIXED = "Tensor Active", "Tensor Active / FP16 Active"
HERTZ = 10
NANOSECONDS = 1_000_000_000

# A separate process marks the observed range without tracing every training kernel
# or embedding Nsight in the optimizer process.
MARK_INTERVAL = """\
import sys
import time
from pathlib import Path
from torch.cuda.nvtx import mark
root, begin, end = Path(sys.argv[1]), sys.argv[2], sys.argv[3]
(root / "ready").touch()
for name in (begin, end):
    while not (root / name).exists():
        time.sleep(0.05)
    mark(name)
"""


def read_tensor_interval(database):
    with sqlite3.connect(f"{database.resolve().as_uri()}?mode=ro", uri=True) as db:
        marks = dict(
            db.execute(
                """
                SELECT COALESCE(event.text, strings.value), event.start
                FROM NVTX_EVENTS event LEFT JOIN StringIds strings ON event.textId = strings.id
                WHERE COALESCE(event.text, strings.value) IN (?, ?)
                """,
                (BEGIN, END),
            )
        )
        if set(marks) != {BEGIN, END} or marks[END] <= marks[BEGIN]:
            raise ValueError("Nsight did not bind both original-fit markers")
        for name in (EXCLUSIVE, MIXED):
            labels = (name, f"{name} [Throughput %]")
            observed = db.execute(
                "SELECT metricId, metricName FROM TARGET_INFO_GPU_METRICS WHERE metricName IN (?, ?)", labels
            ).fetchall()
            if not observed:
                continue
            if len(observed) != 1:
                raise ValueError(f"ambiguous Nsight metric for {name}")
            metric_id, label = observed[0]
            rows = db.execute(
                """
                SELECT (timestamp - ?) / ?, COUNT(*), AVG(value)
                FROM GPU_METRICS
                WHERE metricId = ? AND timestamp >= ? AND timestamp < ?
                GROUP BY 1 ORDER BY 1
                """,
                (marks[BEGIN], NANOSECONDS, metric_id, marks[BEGIN], marks[END]),
            ).fetchall()
            if rows:
                return {
                    "status": "collected",
                    "metric": name,
                    "metric_label": label,
                    "marked_seconds": (marks[END] - marks[BEGIN]) / NANOSECONDS,
                    "samples_hz": HERTZ,
                    "seconds": rows,
                }
    raise ValueError("Nsight exported no Tensor Active samples for the fit interval")


class TensorActivity:
    def __init__(self, root):
        self.root = root
        self.nsys = shutil.which("nsys")
        self.process = None
        self.error = None

    def __enter__(self):
        if self.nsys is None:
            self.error = "nsys executable not found"
            return self
        self.root.mkdir()
        self.log = self.root / "nsys.log"
        try:
            help_result = subprocess.run(
                [self.nsys, "profile", "--help"], capture_output=True, text=True, check=True, timeout=10
            )
            option = "--gpu-metrics-device"
            if "--gpu-metrics-devices" in help_result.stdout + help_result.stderr:
                option += "s"
            with self.log.open("wb") as output:
                self.process = subprocess.Popen(
                    [
                        self.nsys,
                        "profile",
                        "--trace=nvtx",
                        "--sample=none",
                        "--cpuctxsw=none",
                        f"{option}=0",
                        f"--gpu-metrics-frequency={HERTZ}",
                        "-o",
                        str(self.root / "tensor"),
                        sys.executable,
                        "-c",
                        MARK_INTERVAL,
                        str(self.root),
                        BEGIN,
                        END,
                    ],
                    stdin=subprocess.DEVNULL,
                    stdout=output,
                    stderr=subprocess.STDOUT,
                )
            deadline = monotonic() + 20
            while not (self.root / "ready").is_file() and self.process.poll() is None and monotonic() < deadline:
                sleep(0.05)
            if not (self.root / "ready").is_file():
                self.error = "Nsight did not start its original-fit marker process"
            (self.root / BEGIN).touch()
        except (OSError, subprocess.SubprocessError) as error:
            self.error = str(error)
        return self

    def __exit__(self, *_exc):
        if self.process is None:
            return
        (self.root / END).touch()
        try:
            self.process.wait(timeout=25)
        except subprocess.TimeoutExpired:
            self.process.terminate()
            try:
                self.process.wait(timeout=5)
            except subprocess.TimeoutExpired:
                self.process.kill()
                self.process.wait()
            self.error = "Nsight did not finish exporting the marked interval"

    def read(self):
        if self.error is None:
            try:
                prefix = self.root / "tensor"
                database = prefix.with_suffix(".sqlite")
                subprocess.run(
                    [self.nsys, "export", "-t", "sqlite", "-o", str(database), str(prefix.with_suffix(".nsys-rep"))],
                    stdin=subprocess.DEVNULL,
                    capture_output=True,
                    check=True,
                    timeout=30,
                )
                return read_tensor_interval(database)
            except (OSError, sqlite3.Error, subprocess.SubprocessError, ValueError) as error:
                self.error = str(error)
        diagnostic = self.log.read_text(errors="replace")[-700:] if self.process is not None else ""
        return {"status": "unavailable", "error": self.error, "diagnostic": diagnostic}


def sustained_tensor_seconds(evidence, wall):
    """Count adjacent complete minutes with >=90% exclusive pipe activity."""
    if evidence.get("status") != "collected" or evidence.get("metric") != EXCLUSIVE:
        return 0
    elapsed = evidence["marked_seconds"]
    if not 0 < elapsed <= wall + 2 or not elapsed >= wall - 2 or evidence["samples_hz"] != HERTZ:
        raise ValueError("Nsight markers and original training wall clock disagree")
    samples = {}
    for second, count, percent in evidence["seconds"]:
        if type(second) is not int or not 0 <= second < elapsed or second in samples or not 0 <= percent <= 100:
            raise ValueError("invalid Nsight original-fit activity sample")
        samples[second] = percent if HERTZ - 2 <= count <= HERTZ + 2 else None
    high, longest = 0, 0
    # Drop the marker margins to exclude the monitor's scheduling latency.
    for first in range(2, int(elapsed) - 61, 60):
        values = [samples.get(second) for second in range(first, first + 60)]
        high = high + 60 if all(v is not None for v in values) and sum(values) >= 60 * 90 else 0
        longest = max(longest, high)
    return longest
