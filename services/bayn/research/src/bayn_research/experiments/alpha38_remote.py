"""Score the approved equity-only projection using the unchanged canonical CLI in Colab."""

from __future__ import annotations

import hashlib
import json
import subprocess
import sys
from contextvars import ContextVar
from functools import partial
from pathlib import Path
from unittest.mock import patch

import numpy as np
import torch

from bayn_research.data.alpha38 import DEV_END, FOLD_FEES, N_STOCKS, check_cpcv
from bayn_research.experiments.alpha38_gpu import EXPERIMENT, HYPOTHESIS, PRIMARY, TRIALS, Study
from bayn_research.playground import cli
from bayn_research.playground import evaluate as canonical
from bayn_research.playground.dev_pack import DevPack

STUDY: ContextVar[Study] = ContextVar("alpha38_study")


def builders():
    return {name: partial(STUDY.get().build, name) for name in TRIALS}


def canonical_evaluate(study: Study, work: Path, admission: dict) -> dict:
    # The actual commit object supplies the CLI's revision. No credentials, worktree, or archived
    # intraday/crypto members are sent to Colab. Only adapt the pack input, not the registered evaluator.
    subprocess.run(["git", "init", "-q", str(work)], check=True, capture_output=True)
    revision = (
        subprocess.check_output(
            ["git", "-C", str(work), "hash-object", "-t", "commit", "-w", "--stdin"],
            input=(work / "commit").read_bytes(),
        )
        .decode()
        .strip()
    )
    if revision != admission["git_commit"]:
        raise ValueError("remote source commit mismatch")
    # rev-parse needs the ref and the exact commit object, not its unrelated tree or history.
    (work / ".git" / "HEAD").write_text(revision + "\n", encoding="ascii")
    strategy = work / "alpha38-strategy.py"
    pack = DevPack(work, admission["pack_sha256"], {"kind": "archive", "max_date": DEV_END})
    panel = study.scoring
    daily = dict(
        equity_dates=panel.dates,
        equity_symbols=np.asarray(panel.symbols),
        equity_bars=panel.bars,
        baseline=panel.baseline,
    )
    output = work / "canonical.json"
    argv = [
        "bayn-playground",
        "evaluate",
        "--pack",
        str(work),
        "--strategy",
        str(strategy),
        "--selected",
        PRIMARY,
        "--experiment-id",
        EXPERIMENT,
        "--hypothesis",
        HYPOTHESIS,
        "--phase-period",
        str(TRIALS[PRIMARY].cadence),
        "--cpcv-test-groups",
        "3",
        "--defer-unquoted",
        "--output",
        str(output),
    ]
    token = STUDY.set(study)
    try:
        with (
            patch.object(cli, "_pack", return_value=pack),
            patch.object(canonical, "load_daily", return_value=daily),
            patch.object(sys, "argv", argv),
        ):
            cli.main()
    finally:
        STUDY.reset(token)
    receipt = json.loads(output.read_bytes())
    if (
        receipt["preregistration"]["commit"] != revision
        or receipt["preregistration"]["pack_sha256"] != admission["pack_sha256"]
        or len(receipt["preregistration"]["trial_path_sha256"]) != len(TRIALS)
        or len(receipt["causality"]) != 23
        or not receipt["dev_gates"]["causality"]
    ):
        raise ValueError("canonical receipt binding or fresh bitwise causality failed")
    check_cpcv(receipt)
    return receipt


def finalize(study: Study, work: Path, admission: dict) -> dict:
    receipt = canonical_evaluate(study, work, admission)
    returns, turnover, train, test, bootstrap = study.replay()
    primary = list(TRIALS).index(PRIMARY)
    if not np.isfinite(train).all() or not np.isfinite(test).all():
        raise ValueError("CUDA CPCV produced incomplete trial scores")
    for j, bp in enumerate(FOLD_FEES):
        np.testing.assert_allclose(
            test[:, primary, j],
            np.asarray(receipt["cpcv"][str(bp)]["selected_test_sharpe"], dtype=float),
            rtol=1e-8,
            atol=1e-8,
            equal_nan=True,
        )
    checkpoint = study.checkpoint(work / "checkpoints.pt")
    np.savez_compressed(
        work / "returns.npz",
        dates=study.scoring.dates,
        trials=np.asarray(list(TRIALS)),
        returns=returns,
        daily_turnover=turnover,
        train_sharpe=train,
        test_sharpe=test,
    )
    prop = torch.cuda.get_device_properties(study.device)
    result = {
        "schema": "bayn.alpha38.cuda.v1",
        **admission,
        "device_name": prop.name,
        "vram_bytes": prop.total_memory,
        "torch": str(torch.__version__),
        "cuda": torch.version.cuda,
        "compute_capability": [prop.major, prop.minor],
        "autocast": str(study.dtype),
        "peak_allocated_vram_bytes": torch.cuda.max_memory_allocated(),
        "gpu_seconds": study.device_seconds + bootstrap["gpu_seconds"],
        "sessions": len(study.panel.dates),
        "warmup_sessions": len(study.panel.dates) - len(study.scoring.dates),
        "scored_sessions": len(study.scoring.dates),
        "first_scored_date": str(study.scoring.dates[0]),
        "max_date": str(study.panel.dates[-1]),
        "stocks": N_STOCKS,
        "etfs": len(study.panel.symbols) - N_STOCKS,
        "crypto": 0,
        "sealed_looks": 0,
        "primary": PRIMARY,
        "cpcv_splits": len(study.folds),
        "fold_refits": study.refit_counts,
        "calibration": study.calibration,
        "constraints": study.constraints,
        "bootstrap": bootstrap,
        "checkpoint": checkpoint,
    }
    (work / "gpu.json").write_text(json.dumps(result, allow_nan=False) + "\n", encoding="utf-8")
    paths = ("canonical.json", "returns.npz", "checkpoints.pt", "gpu.json")
    return {
        name: {"bytes": (work / name).stat().st_size, "sha256": hashlib.sha256((work / name).read_bytes()).hexdigest()}
        for name in paths
    }
