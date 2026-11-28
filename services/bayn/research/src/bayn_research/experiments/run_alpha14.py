"""Pack the verified dev prefix, run the registered study, or consume a sealed score once."""

from __future__ import annotations

import argparse
import gzip
import hashlib
import json
import re
import subprocess
from pathlib import Path

import numpy as np
import torch

from bayn_research.data.dev_cube import CANONICAL_DEV_CUTOFF, CANONICAL_HOLDOUT_START, assert_not_holdout
from bayn_research.experiments.alpha14 import StudyInputs, develop, score_frozen, select_finalist
from bayn_research.experiments.ontology_bridge import build_research_context_digest

HOLDOUT_END = "2026-11-25"
ROOT = Path(__file__).resolve().parents[3]
SCHEMA = "bayn.alpha14.dev-tensors.v1"
ARRAYS = {"equity_dates", "equity_bars", "stock_mask", "crypto_dates", "crypto_bars", "baseline"}
SHA256 = re.compile(r"[a-f0-9]{64}")
COMMIT = re.compile(r"[a-f0-9]{40}")


def _digest(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def _json_bytes(value: dict) -> bytes:
    return (json.dumps(value, allow_nan=False, sort_keys=True, separators=(",", ":")) + "\n").encode()


def _write_new(path: Path, data: bytes) -> None:
    with path.open("xb") as handle:
        handle.write(data)


def _validate(inputs: StudyInputs, *, sealed: bool) -> None:
    last = HOLDOUT_END if sealed else CANONICAL_DEV_CUTOFF
    for dates, start, count, bars, assets in (
        (inputs.equity_dates, "2016-01-04", 2741 if sealed else 2012, inputs.equity_bars, 164),
        (inputs.crypto_dates, "2022-01-01", 1790 if sealed else 728, inputs.crypto_bars, 10),
    ):
        if dates.dtype.kind != "U" or dates.ndim != 1:
            raise ValueError("input dates must be a vector of ISO date strings")
        if not sealed:
            for date in dates:
                assert_not_holdout(date, label="ALPHA-14 tensor date")
        if (
            len(dates) != count
            or dates[0] != start
            or dates[-1] != last
            or not np.array_equal(dates.astype("datetime64[D]").astype(str), dates)
            or np.any(dates[1:] <= dates[:-1])
            or bars.shape != (count, assets, 6)
            or bars.dtype != np.float64
            or np.any(np.isinf(bars))
        ):
            raise ValueError("unexpected ALPHA-14 panel coverage, shape or dtype")
        quoted = np.isfinite(bars[..., 0])
        if not np.array_equal(np.isfinite(bars), np.broadcast_to(quoted[..., None], bars.shape)):
            raise ValueError("partial OHLCV+VWAP bar")
        observed = bars[quoted]
        if np.any(observed[:, (0, 1, 2, 3, 5)] <= 0) or np.any(observed[:, 4] < 0):
            raise ValueError("invalid observed bar")
    if (
        inputs.stock_mask.shape != (164,)
        or inputs.stock_mask.dtype != np.bool_
        or inputs.stock_mask.sum() != 137
        or inputs.baseline.shape != (len(inputs.equity_dates), 2)
        or not np.isfinite(inputs.baseline).all()
        or (inputs.baseline <= -1).any()
    ):
        raise ValueError("invalid separate stock/ETF roster or exact baseline coverage")


def load_archive_export(source: Path, *, sealed: bool) -> StudyInputs:
    with gzip.open(source, "rt", encoding="utf-8") as handle:
        payload = json.load(handle)
    if payload["schemaVersion"] != "bayn.alpha14.inputs.v1":
        raise ValueError("invalid ALPHA-14 archive export schema")
    equity, crypto = payload["equity"], payload["crypto"]
    equity_dates, crypto_dates = np.asarray(equity["dates"]), np.asarray(crypto["dates"])
    if not sealed:
        for dates in (equity_dates, crypto_dates):
            for date in dates:
                assert_not_holdout(date, label="ALPHA-14 archive export date")

    def bars(panel: dict) -> np.ndarray:
        # The exporter uses null for a missing vector. Convert to a full NaN bar.
        return np.asarray(
            [[bar if bar is not None else [float("nan")] * 6 for bar in day] for day in panel["bars"]],
            dtype=np.float64,
        )

    stocks = set(payload["stocks"])
    if (
        len(stocks) != 137
        or len(set(equity["symbols"])) != 164
        or not stocks.issubset(equity["symbols"])
        or len(set(crypto["symbols"])) != 10
    ):
        raise ValueError("invalid panel symbols")
    inputs = StudyInputs(
        equity_dates=equity_dates,
        equity_bars=bars(equity),
        stock_mask=np.asarray([s in stocks for s in equity["symbols"]]),
        crypto_dates=crypto_dates,
        crypto_bars=bars(crypto),
        baseline=np.asarray(payload["baseline"], dtype=np.float64),
    )
    _validate(inputs, sealed=sealed)
    return inputs


def pack(source: Path, output: Path, revision: str) -> None:
    if not COMMIT.fullmatch(revision):
        raise ValueError("a full source commit is required")
    context_hash = _digest(_json_bytes(build_research_context_digest()))
    inputs = load_archive_export(source, sealed=False)
    with output.open("xb") as handle:
        np.savez_compressed(
            handle,
            schema=SCHEMA,
            sourceCommit=revision,
            contextSha256=context_hash,
            **vars(inputs),
        )


def load_dev(path: Path) -> tuple[StudyInputs, str, str]:
    with np.load(path, allow_pickle=False) as payload:
        if (
            set(payload.files) != ARRAYS | {"schema", "sourceCommit", "contextSha256"}
            or payload["schema"].item() != SCHEMA
        ):
            raise ValueError("unexpected dev tensor bundle members")
        revision, context_hash = (payload[key].item() for key in ("sourceCommit", "contextSha256"))
        if not COMMIT.fullmatch(revision) or not SHA256.fullmatch(context_hash):
            raise ValueError("missing committed source or reviewed research context digest")
        # Check both calendars before loading any price arrays from the transfer.
        for key in ("equity_dates", "crypto_dates"):
            for date in payload[key]:
                assert_not_holdout(date, label="ALPHA-14 dev archive date")
        inputs = StudyInputs(**{name: payload[name] for name in ARRAYS})
    _validate(inputs, sealed=False)
    return inputs, revision, context_hash


def run_dev(path: Path, receipt: Path, weights: Path, device: str) -> None:
    import time

    started = time.monotonic()
    inputs, revision, context_hash = load_dev(path)
    target = torch.device(device)
    if target.type == "cuda" and not torch.cuda.is_available():
        raise RuntimeError("CUDA is not available; refusing to label a CPU run as Colab")
    torch.set_num_threads(2)
    tracks, models = develop(inputs, target)
    weights_bytes = _json_bytes(models)
    _write_new(weights, weights_bytes)
    result = {
        "schemaVersion": "bayn.alpha14.development.v1",
        "sourceCommit": revision,
        "contextSha256": context_hash,
        "inputSha256": _digest(path.read_bytes()),
        "weightsSha256": _digest(weights_bytes),
        "compute": {
            "device": device,
            "torch": torch.__version__,
            "cuda": torch.version.cuda if target.type == "cuda" else None,
            "gpu": torch.cuda.get_device_name() if target.type == "cuda" else None,
            "gpuPeakBytes": torch.cuda.max_memory_allocated() if target.type == "cuda" else None,
            "elapsedSeconds": round(time.monotonic() - started, 3),
        },
        "devCutoff": CANONICAL_DEV_CUTOFF,
        "tracks": tracks,
    }
    _write_new(receipt, _json_bytes(result))


def run_sealed(receipt: Path, weights: Path, dev_tensor: Path, run_dir: Path) -> None:
    raw = receipt.read_bytes()
    study = json.loads(raw)
    if study["schemaVersion"] != "bayn.alpha14.development.v1" or study["devCutoff"] != CANONICAL_DEV_CUTOFF:
        raise ValueError("invalid development receipt")
    finalists = {name: select_finalist(study["tracks"][name], crypto=(name == "14A")) for name in ("14A", "14B")}
    if not any(finalists.values()):
        raise ValueError("no candidate cleared development gates; sealed data remains unopened")
    if study["compute"]["device"] != "cuda" or study["compute"]["gpu"] is None:
        raise ValueError("no verified CUDA development receipt; sealed data remains unopened")
    models_bytes = weights.read_bytes()
    dev, revision, context_hash = load_dev(dev_tensor)
    if (
        revision != study["sourceCommit"]
        or context_hash != study["contextSha256"]
        or study["inputSha256"] != _digest(dev_tensor.read_bytes())
        or study["weightsSha256"] != _digest(models_bytes)
        or any(study["tracks"][name]["finalist"] != winner for name, winner in finalists.items())
    ):
        raise ValueError("development sources, weights or finalists do not match receipt")
    export, score = run_dir / "sealed.json.gz", run_dir / "alpha14.sealed.json"
    if export.exists() or score.exists():
        raise ValueError("sealed evidence already exists")
    # A failed run stays consumed. Never replace a lock or retry against changed rules.
    _write_new(run_dir / "alpha14.sealed.lock", _json_bytes({"devReceiptSha256": _digest(raw), "frozen": finalists}))
    try:
        subprocess.run(
            ["bun", "research/scripts/alpha14-inputs.ts", "sealed", str(export.resolve())],
            cwd=ROOT.parent,
            check=True,
        )
        inputs = load_archive_export(export, sealed=True)
        for name in ARRAYS - {"stock_mask"}:
            prefix = getattr(dev, name)
            if not np.array_equal(getattr(inputs, name)[: len(prefix)], prefix, equal_nan=prefix.dtype.kind != "U"):
                raise ValueError(f"sealed tape changed its verified development prefix: {name}")
        if not np.array_equal(inputs.stock_mask, dev.stock_mask):
            raise ValueError("sealed tape changed its development roster")
        scores = score_frozen(
            inputs, finalists, json.loads(models_bytes), CANONICAL_HOLDOUT_START, CANONICAL_DEV_CUTOFF
        )
        _write_new(score, _json_bytes({"devReceiptSha256": _digest(raw), "scores": scores}))
    finally:
        export.unlink(missing_ok=True)


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="command", required=True)
    pack_args = commands.add_parser("pack")
    pack_args.add_argument("archive", type=Path)
    pack_args.add_argument("tensor", type=Path)
    pack_args.add_argument("--source-commit", required=True)
    dev_args = commands.add_parser("develop")
    dev_args.add_argument("tensor", type=Path)
    dev_args.add_argument("receipt", type=Path)
    dev_args.add_argument("weights", type=Path)
    dev_args.add_argument("--device", choices=("cpu", "cuda"), required=True)
    score_args = commands.add_parser("score")
    score_args.add_argument("tensor", type=Path)
    score_args.add_argument("receipt", type=Path)
    score_args.add_argument("weights", type=Path)
    args = parser.parse_args()
    if args.command == "pack":
        pack(args.archive, args.tensor, args.source_commit)
    elif args.command == "develop":
        run_dev(args.tensor, args.receipt, args.weights, args.device)
    else:
        run_sealed(args.receipt, args.weights, args.tensor, ROOT / ".work")


if __name__ == "__main__":
    main()
