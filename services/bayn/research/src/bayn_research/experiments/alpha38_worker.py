"""Launch one CUDA study and observe its completion without owning its signal group."""

from __future__ import annotations

import hashlib
import json
import os
import select
import subprocess
import sys
import zipfile
from contextlib import suppress
from pathlib import Path

WAIT_SECONDS = 240
ARTIFACT_ARCHIVE = "readback.zip"


def write_status(path: Path, status: dict) -> None:
    pending = path.with_suffix(".tmp")
    pending.write_text(json.dumps(status, allow_nan=False), encoding="utf-8")
    pending.replace(path)


def run(work: Path) -> None:
    # The notebook releases a detached observation without stopping this process.
    result = work / "worker-result.json"
    try:
        from bayn_research.data.alpha38 import load_panel
        from bayn_research.experiments.alpha38_gpu import Study
        from bayn_research.experiments.alpha38_remote import finalize

        admission = json.loads((work / "admission.json").read_bytes())
        study = Study(load_panel(work / "panel.npz"))
        for fold in range(1 + len(study.folds)):
            study.run_fold(fold)
            write_status(
                work / "worker-progress.json",
                {"completed_paths": fold + 1, "cuda_seconds": round(study.device_seconds, 1)},
            )
        readbacks = finalize(study, work, admission)
        status = {"state": "completed", "readbacks": readbacks, "archive": pack_readback(work, readbacks)}
    except Exception as exc:
        status = {"state": "failed", "error": f"{type(exc).__name__}: {exc}"[:2000]}
    write_status(result, status)


def pack_readback(work: Path, readbacks: dict) -> dict:
    # Reduce elapsed transfer under the gateway's execute_code budget, without
    # rounding or re-serializing the canonical receipt, paths, or weights.
    path = work / ARTIFACT_ARCHIVE
    with zipfile.ZipFile(path, "x", compression=zipfile.ZIP_LZMA) as archive:
        for name in readbacks:
            archive.write(work / name, arcname=name)
    raw = path.read_bytes()
    return {"bytes": len(raw), "sha256": hashlib.sha256(raw).hexdigest()}


def observe(work: Path) -> dict:
    """Launch exactly once per lease; wait on the worker's exit event, not its files."""
    claim, pid_path = work / "worker-started", work / "worker.pid"
    result = work / "worker-result.json"
    try:
        claim.touch(exist_ok=False)
    except FileExistsError:
        pass
    else:
        source = str(work / "src")
        with (work / "worker.log").open("xb") as log:
            worker = subprocess.Popen(
                [sys.executable, "-u", "-m", __name__, str(work)],
                env={**os.environ, "PYTHONPATH": source},
                stdin=subprocess.DEVNULL,
                stdout=log,
                stderr=subprocess.STDOUT,
                start_new_session=True,
            )
        pid_path.write_text(str(worker.pid), encoding="ascii")
    if result.is_file():
        return json.loads(result.read_bytes())
    if not pid_path.is_file():
        raise RuntimeError("ALPHA-38 worker launch was not confirmed; refusing to relaunch")
    pid = int(pid_path.read_text(encoding="ascii"))
    try:
        descriptor = os.pidfd_open(pid)
    except ProcessLookupError:
        pass
    else:
        try:
            if not select.select([descriptor], [], [], WAIT_SECONDS)[0]:
                progress = work / "worker-progress.json"
                status = json.loads(progress.read_bytes()) if progress.is_file() else {}
                return {"state": "running", "pid": pid, "progress": status}
        finally:
            os.close(descriptor)
        with suppress(ChildProcessError):
            os.waitpid(pid, os.WNOHANG)
    if not result.is_file():
        raise RuntimeError("ALPHA-38 worker exited without a result")
    return json.loads(result.read_bytes())


if __name__ == "__main__":
    run(Path(sys.argv[1]))
