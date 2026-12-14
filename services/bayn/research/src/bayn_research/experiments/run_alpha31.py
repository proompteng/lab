"""Prepare the admitted ETF tensor, run scoped Colab, and score all six trials on Galactic."""

from __future__ import annotations

import argparse
import asyncio
import base64
import gzip
import hashlib
import io
import json
import os
import subprocess
import sys
import zipfile
from pathlib import Path

import numpy as np
import torch

from bayn_research.data.alpha31 import load_alpha31
from bayn_research.data.etf_regime import DEV_END, ETFS, INTRADAY, SESSIONS
from bayn_research.experiments.alpha31_formal import _write, incumbent_projection, recursive, shadow_lift
from bayn_research.experiments.alpha31_gpu import develop, replay
from bayn_research.experiments.ledger import canonical_json_dumps
from bayn_research.experiments.run_alpha27 import pack_intraday
from bayn_research.models.alpha31_etf_vol_dispersion import A_MAX_AGE, A_PRIMARY, B_CADENCE, PRIMARY, TRIALS
from bayn_research.playground.colab_runner import (
    ALLOCATION_REJECTIONS,
    ColabFailure,
    Payload,
    run_workload_on_bridge,
)
from bayn_research.playground.dev_pack import ROOT, load_daily, open_pack, sha256_file
from bayn_research.validation.portfolio import OpeningReplay

STRATEGY = ROOT / "scripts" / "alpha31-strategy.py"
PACK = "pack"
HYPOTHESIS = (
    "Lagged credit, rates and real-asset shocks predict neutral sector dispersion after SIP risk controls; "
    "a jump-conditioned Treasury, gold and cash collar improves marginal compound growth under the shadow allocator."
)
REMOTE_SOURCES = (
    "data/alpha31.py",
    "data/etf_regime.py",
    "experiments/alpha31_gpu.py",
    "kernels/etf_vol_dispersion_ops.py",
    "models/alpha31_etf_vol_dispersion.py",
    "validation/cpcv.py",
    "validation/portfolio.py",
)
UPLOAD_CHUNK_BYTES = 180 * 1024
MAX_CHECKPOINT_BYTES = 128 * 1024


def _admit_pack(path: Path):
    pack = open_pack(path, path.name)
    if pack.manifest["kind"] != "archive" or pack.manifest["max_date"] != DEV_END:
        raise ValueError("ALPHA-31 requires the registered dev archive")
    daily = load_daily(pack)
    etf_mask = ~daily["stock_mask"]
    if tuple(daily["equity_symbols"][etf_mask]) != ETFS or not set(INTRADAY) <= set(
        pack.manifest["coverage"]["intraday_5m_rth"]["symbols"]
    ):
        raise ValueError("registered ETF coverage changed")
    return pack, daily["equity_dates"], np.ascontiguousarray(daily["equity_bars"][:, etf_mask]), daily["baseline"]


def prepare(source: Path, work: Path) -> dict:
    pack, dates, daily, baseline = _admit_pack(source)
    rth = pack_intraday(pack.path / "intraday.parquet", dates).astype(np.float32)
    shadow = incumbent_projection(dates, daily, baseline, work)
    output = work / "alpha31.npz"
    with output.open("xb") as stream:
        np.savez_compressed(
            stream,
            dates=dates,
            symbols=np.asarray(ETFS),
            intraday_symbols=np.asarray(INTRADAY),
            bars=np.ascontiguousarray(daily[..., :4]),
            intraday=rth,
            baseline=baseline,
            shadow=shadow,
        )
    data = load_alpha31(output)
    manifest = {
        "pack_sha256": pack.sha256,
        "tensor_sha256": sha256_file(output),
        "sessions": len(data.dates),
        "max_date": str(data.dates[-1]),
        "daily_symbols": list(ETFS),
        "intraday_symbols": list(INTRADAY),
        "sealed_looks": 0,
    }
    _write(work / "input.json", manifest)
    return manifest


def make_payload(input_path: Path) -> tuple[Payload, str]:
    raw = input_path.read_bytes()
    load_alpha31(io.BytesIO(raw))
    out = io.BytesIO()
    with zipfile.ZipFile(out, "w") as archive:
        # Empty package init avoids importing unrelated model code in the remote environment.
        archive.writestr(zipfile.ZipInfo("bayn_research/__init__.py"), b"")
        archive.writestr(zipfile.ZipInfo("alpha31.npz"), raw)
        for relative in REMOTE_SOURCES:
            name = "bayn_research/" + relative
            archive.writestr(
                zipfile.ZipInfo(name), (ROOT / "src" / name).read_bytes(), compress_type=zipfile.ZIP_DEFLATED
            )
    packed = out.getvalue()
    payload = Payload(
        packed,
        hashlib.sha256(packed).hexdigest(),
        DEV_END,
        1,
        chunk_bytes=UPLOAD_CHUNK_BYTES,
        chunk_pause_every=6,
        chunk_pause_seconds=5,
    )
    return payload, hashlib.sha256(raw).hexdigest()


async def colab(input_path: Path, output: Path) -> dict:
    if output.exists():
        raise ValueError("use a new GPU checkpoint path")
    payload, tensor_sha256 = make_payload(input_path)
    workload_started = False

    async def workload(execute) -> dict:
        nonlocal workload_started
        workload_started = True
        for index, chunk in enumerate(payload.chunks(), start=1):
            await execute(chunk)
            if index < payload.chunk_count and index % payload.chunk_pause_every == 0:
                print(f"ALPHA-31 uploaded {index}/{payload.chunk_count} chunks", file=sys.stderr, flush=True)
                await asyncio.sleep(payload.chunk_pause_seconds)
        print("ALPHA-31 admitted archive uploaded; starting CUDA evaluation", file=sys.stderr, flush=True)
        response = await execute(f"""
import base64, gzip, hashlib, io, json, sys, tempfile, traceback, zipfile
from pathlib import Path
try:
    bundle = Path({payload.remote_path!r}).read_bytes()
    if hashlib.sha256(bundle).hexdigest() != {payload.sha256!r}:
        raise ValueError("ALPHA-31 payload identity mismatch")
    with tempfile.TemporaryDirectory() as work, zipfile.ZipFile(io.BytesIO(bundle)) as archive:
        archive.extractall(work)
        sys.path.insert(0, work)
        from bayn_research.data.alpha31 import load_alpha31
        data = load_alpha31(Path(work) / "alpha31.npz")
        import torch
        from bayn_research.experiments.alpha31_gpu import develop
        checkpoint = develop(data, torch.device("cuda"))
    encoded = gzip.compress(json.dumps(checkpoint, allow_nan=False, sort_keys=True).encode(), mtime=0)
    print(json.dumps({{"length": len(encoded), "sha256": hashlib.sha256(encoded).hexdigest()}}))
except Exception:
    print(json.dumps({{"failure": traceback.format_exc(limit=10)}}))
""")
        metadata = json.loads(response["stdout"].strip().splitlines()[-1])
        if "failure" in metadata:
            raise ColabFailure("colab_alpha31_execution", metadata["failure"])
        size = metadata["length"]
        if type(size) is not int or not 0 < size <= MAX_CHECKPOINT_BYTES:
            raise ColabFailure("colab_alpha31_checkpoint_size")
        raw = bytearray()
        for start in range(0, size, 9_000):
            piece = await execute(f"print(base64.b64encode(encoded[{start}:{start + 9_000}]).decode())")
            raw.extend(base64.b64decode(piece["stdout"].strip(), validate=True))
        if len(raw) != size or hashlib.sha256(raw).hexdigest() != metadata["sha256"]:
            raise ColabFailure("colab_alpha31_checkpoint_mismatch")
        checkpoint = json.loads(gzip.decompress(raw))
        _check_checkpoint(checkpoint)
        return {**checkpoint, "remote_checkpoint_sha256": metadata["sha256"]}

    try:
        result = await run_workload_on_bridge(workload, accelerator="L4", pace_opaque_execute_errors=True)
    except ColabFailure as failure:
        # The bridge verifies cleanup before it can relay an allocation rejection.
        if workload_started or failure.code not in {
            *ALLOCATION_REJECTIONS,
            "colab_capacity_rejected",
            "colab_accelerator_unavailable",
        }:
            raise
        print(f"L4 allocation rejected: {failure.code}; requesting T4", file=sys.stderr, flush=True)
        result = await run_workload_on_bridge(workload, accelerator="T4", pace_opaque_execute_errors=True)
        result["l4_allocation_rejection"] = failure.code
    if result.get("runtimes_after_cleanup") != [] or result["accelerator"] not in result["device"]:
        raise ColabFailure("colab_alpha31_device_or_cleanup")
    result.update(
        tensor_sha256=tensor_sha256,
        payload_sha256=payload.sha256,
        payload_bytes=len(payload.packed),
        chunk_bytes=payload.chunk_bytes,
        chunk_pause_every=payload.chunk_pause_every,
        chunk_pause_seconds=payload.chunk_pause_seconds,
        upload_execute_code_calls=payload.chunk_count,
    )
    _save_checkpoint(output, result)
    return {k: result[k] for k in ("device", "payload_bytes", "upload_execute_code_calls", "runtimes_after_cleanup")}


def _save_checkpoint(path: Path, result: dict):
    with path.open("xb") as stream:
        stream.write(gzip.compress(canonical_json_dumps(result).encode(), mtime=0))


def _check_checkpoint(result: dict):
    if (
        result["schema"] != "bayn.alpha31.gpu-checkpoint.v1"
        or result["max_date"] != DEV_END
        or result["sessions"] != SESSIONS
        or result["sealed_looks"] != 0
        or result["trial_order"] != list(TRIALS)
        or result["cpcv_folds"] != 20
        or set(result["leave_one_etf_out"]) != set(ETFS)
    ):
        raise ValueError("checkpoint does not describe the registered ALPHA-31 sweep")


def score(source: Path, work: Path, checkpoint_path: Path) -> dict:
    input_path = work / "alpha31.npz"
    data = load_alpha31(input_path)
    with gzip.open(checkpoint_path, "rt", encoding="utf-8") as stream:
        checkpoint = json.load(stream)
    _check_checkpoint(checkpoint)
    pack, dates, daily, baseline = _admit_pack(source)
    admission = json.loads((work / "input.json").read_bytes())
    if (
        not np.array_equal(dates, data.dates)
        or not np.array_equal(daily[..., :4], data.bars, equal_nan=True)
        or not np.array_equal(baseline, data.baseline)
        or sha256_file(input_path) != admission["tensor_sha256"]
        or admission["tensor_sha256"] != checkpoint["tensor_sha256"]
        or pack.sha256 != admission["pack_sha256"]
    ):
        raise ValueError("archive pack, checkpoint and local tensor do not match")

    env = {**os.environ, "BAYN_ALPHA31_INPUT": str(input_path)}
    revision = subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=ROOT, text=True).strip()
    canonical = {}
    for trial in PRIMARY:
        path = work / f"canonical-{trial}.json"
        subprocess.run(
            [
                sys.executable,
                "-m",
                "bayn_research.playground.cli",
                "evaluate",
                "--pack",
                source,
                "--strategy",
                STRATEGY,
                "--selected",
                trial,
                "--symbols",
                *ETFS,
                "--experiment-id",
                "ALPHA-31",
                "--hypothesis",
                HYPOTHESIS,
                "--cpcv-test-groups",
                "3",
                "--phase-period",
                str(A_MAX_AGE if trial == A_PRIMARY else B_CADENCE),
                "--defer-unquoted",
                "--output",
                path,
            ],
            check=True,
            env=env,
        )
        receipt = canonical[trial] = json.loads(path.read_bytes())
        if receipt["preregistration"]["commit"] != revision or not receipt["dev_gates"]["causality"]:
            raise ValueError("canonical scoring revision or bitwise causality failed")
        for c, bp in enumerate(("5", "10")):
            j = TRIALS.index(trial)
            np.testing.assert_allclose(
                np.asarray(checkpoint["cpcv_sharpes"]["test"], dtype=float)[:, j, c],
                np.asarray(receipt["cpcv"][bp]["selected_test_sharpe"], dtype=float),
                atol=2e-9,
                rtol=1e-9,
                equal_nan=True,
            )
            np.testing.assert_allclose(
                checkpoint["trials"][trial][bp]["sharpe"],
                receipt["cost_surface"][bp]["sharpe"],
                atol=2e-9,
                rtol=1e-9,
            )

    from runpy import run_path

    # The formal paths come from the exact same canonical builders and execution ledger.
    builders = run_path(str(STRATEGY))["make_trials"](input_path)
    tape = OpeningReplay(data.dates, data.bars)
    outcomes = {
        key: replay(tape, *build(data.dates, ETFS, daily, np.ones(len(data.dates), dtype=bool)), fees=(0, 5, 10))
        for key, build in builders.items()
    }
    registration = subprocess.check_output(
        [
            "git",
            "log",
            "--follow",
            "-1",
            "--diff-filter=A",
            "--format=%H",
            "--",
            "experiments/studies/alpha31/preregistration.md",
        ],
        cwd=ROOT,
        text=True,
    ).strip()
    formal = recursive(
        data.dates,
        data.baseline,
        data.bars,
        daily[..., 4],
        {key: value.returns[0] for key, value in outcomes.items()},
        work,
        registration,
    )
    shadow = shadow_lift(
        data.dates,
        data.baseline,
        data.bars,
        {
            f"{key}-{bp}bp": value.returns[c]
            for key, value in outcomes.items()
            if key in PRIMARY
            for c, bp in ((1, 5), (2, 10))
        },
        work,
    )
    result = {
        "schema": "bayn.alpha31.formal-evaluation.v1",
        "git_commit": revision,
        "input": admission,
        "checkpoint_sha256": sha256_file(checkpoint_path),
        "recursive_discovery": formal,
        "shadow_meta_allocator": shadow,
        "grants_live_capital_authority": False,
        "sealed_looks": 0,
    }
    _write(work / "formal.json", result)
    return {key: receipt["dev_gates"] for key, receipt in canonical.items()}


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="command", required=True)
    for action, fields in {
        "prepare": (PACK, "work"),
        "colab": ("input", "output"),
        "reference": ("input", "output"),
        "score": (PACK, "work", "checkpoint"),
    }.items():
        sub = commands.add_parser(action)
        for field in fields:
            sub.add_argument(field, type=lambda raw: Path(raw).resolve())
    args = parser.parse_args()
    if args.command == "prepare":
        receipt = prepare(args.pack, args.work)
    elif args.command == "colab":
        receipt = asyncio.run(colab(args.input, args.output))
    elif args.command == "reference":
        receipt = develop(load_alpha31(args.input), torch.device("cpu"))
        receipt["tensor_sha256"] = sha256_file(args.input)
        _save_checkpoint(args.output, receipt)
        receipt = {"device": receipt["device"], "checkpoint_sha256": sha256_file(args.output)}
    else:
        torch.set_num_threads(4)
        receipt = score(args.pack, args.work, args.checkpoint)
    print(canonical_json_dumps(receipt))


if __name__ == "__main__":
    main()
