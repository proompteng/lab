"""Prepare the verified dev inputs and run the complete ALPHA-37 Colab lease."""

from __future__ import annotations

import argparse
import asyncio
import hashlib
import io
import json
import subprocess
import zipfile
from pathlib import Path

import numpy as np

from bayn_research.data.alpha37 import DEV_END, MACROS, MEMBERS, check_calendar, check_roster, load_panel
from bayn_research.experiments.alpha37_colab import (
    CHUNK_PAUSE_EVERY,
    CHUNK_PAUSE_SECONDS,
    SPECS,
    UPLOAD_CHUNK,
    run_bridge,
)
from bayn_research.experiments.layout import (
    EXPERIMENTS_DIR,
    archived_repo_path,
    archived_revision,
    committed_study_bytes,
)
from bayn_research.kernels.xbrl_factor_ops import align_alpha37_quality, fetch_company_facts, load_company_facts
from bayn_research.playground.colab_runner import Payload
from bayn_research.playground.dev_pack import ROOT, open_pack, sha256_file

SOURCE = ROOT / "src" / "bayn_research"
REMOTE_MODULES = (
    "__init__.py",
    "data/alpha37.py",
    "data/dev_cube.py",
    "experiments/alpha37_cuda.py",
    "experiments/alpha37_fit.py",
    "experiments/layout.py",
    "research_paths.py",
    "experiments/ledger.py",
    "experiments/store.py",
    "experiments/ontology_bridge.py",
    "kernels/alpha37_bootstrap.py",
    "kernels/alpha37_features.py",
    "kernels/alpha37_opening_replay.py",
    "models/alpha37_sdf_gan_kelly.py",
    "playground/cli.py",
    "playground/context.py",
    "playground/demo.py",
    "playground/dev_pack.py",
    "playground/evaluate.py",
    "playground/store.py",
    "validation/cpcv.py",
    "validation/portfolio.py",
)
PROTOCOL = EXPERIMENTS_DIR / "studies/alpha37/preregistration.md"
LOCAL_MODULES = (
    "experiments/alpha37_colab.py",
    "experiments/run_alpha37.py",
    "kernels/xbrl_factor_ops.py",
    "models/sec_nlp_lazy_prices.py",
)


def _json(path: Path, value: dict) -> None:
    with path.open("x", encoding="utf-8") as stream:
        json.dump(value, stream, sort_keys=True, indent=2, allow_nan=False)
        stream.write("\n")


def prepare(pack_path: Path, sectors_path: Path, facts: Path, directory: Path) -> dict:
    pack = open_pack(pack_path, pack_path.name)
    if pack.manifest["kind"] != "archive" or pack.manifest["max_date"] != DEV_END:
        raise ValueError("ALPHA-37 requires the registered archive dev pack")
    groups = json.loads(sectors_path.read_bytes())
    by_stock = {stock: name for name, group in groups.items() for stock in group}
    if sum(map(len, groups.values())) != len(by_stock):
        raise ValueError("a sector map contains duplicate stocks")
    with np.load(pack.path / "daily.npz", allow_pickle=False) as daily:
        # The canonical container can include other markets; do not read their arrays.
        dates = daily["equity_dates"]
        check_calendar(dates)
        all_symbols = daily["equity_symbols"]
        mask = daily["stock_mask"]
        symbols = all_symbols[mask]
        sectors = np.asarray([by_stock[stock] for stock in symbols])
        check_roster(symbols, sectors)
        if set(by_stock) != set(symbols):
            raise ValueError("sector map includes unregistered stocks")
        macro_indices = [all_symbols.tolist().index(etf) for etf in MACROS]
        if mask[macro_indices].any():
            raise ValueError("ETF macro conditioning cannot enter the stock book")
        equity = daily["equity_bars"]
        bars, macro = equity[:, mask], equity[:, macro_indices][..., [0, 3]]
        baseline = daily["baseline"]

    fetch_company_facts(symbols.tolist(), facts)
    quality, hashes, counts = [], {}, {}
    for symbol in symbols:
        path = facts / f"{symbol}.json.gz"
        entities = load_company_facts(path)
        factors = align_alpha37_quality(dates, entities)
        hashes[str(symbol)] = sha256_file(path)
        counts[str(symbol)] = sum(map(len, entities.values()))
        quality.append(factors)
    array = np.stack(quality, axis=1)
    path = directory / "panel.npz"
    members = {
        "dates": dates,
        "symbols": symbols,
        "sectors": sectors,
        "bars": bars,
        "macro_symbols": np.asarray(MACROS),
        "macro": macro,
        "quality": array,
        "baseline": baseline,
    }
    if set(members) != MEMBERS:
        raise AssertionError("ALPHA-37 payload exceeded the allowlist")
    with zipfile.ZipFile(path, "x", compression=zipfile.ZIP_LZMA) as archive:
        for name, value in members.items():
            with archive.open(name + ".npy", "w") as stream:
                np.save(stream, np.asfortranarray(value), allow_pickle=False)
    load_panel(path)
    metadata = {
        "pack_sha256": pack.sha256,
        "panel_sha256": sha256_file(path),
        "sec_issuer_manifest_sha256": hashlib.sha256(json.dumps(hashes, sort_keys=True).encode()).hexdigest(),
        "sec_vintages": sum(counts.values()),
        "finite_sec_cells": np.isfinite(array).sum(axis=(0, 1)).tolist(),
        "stocks": len(symbols),
        "sessions": len(dates),
        "max_date": DEV_END,
        "sealed_looks": 0,
    }
    _json(directory / "input.json", metadata)
    return metadata


def _git(*args: str) -> bytes:
    return subprocess.check_output(["git", *args], cwd=ROOT.parents[2])


def _binding(directory: Path) -> tuple[dict, dict[str, bytes]]:
    commit = _git("rev-parse", "HEAD").decode().strip()
    metadata = json.loads((directory / "input.json").read_bytes())
    if sha256_file(directory / "panel.npz") != metadata["panel_sha256"]:
        raise ValueError("ALPHA-37 panel does not match prepared inputs")
    revision = (
        _git("log", "--follow", "-1", "--diff-filter=A", "--format=%H", "--", str(archived_repo_path(PROTOCOL)))
        .decode()
        .strip()
    )
    if not revision:
        raise ValueError("commit the ALPHA-37 preregistration before scoring")
    files, hashes = {}, {}
    for path in (*[SOURCE / module for module in (*REMOTE_MODULES, *LOCAL_MODULES)], PROTOCOL):
        relative = archived_repo_path(path).as_posix()
        raw = committed_study_bytes(archived_revision() if path == PROTOCOL else commit, path)
        if raw != path.read_bytes():
            raise ValueError(f"worktree differs from committed ALPHA-37 source: {relative}")
        hashes[relative] = hashlib.sha256(raw).hexdigest()
        if path != PROTOCOL and path.relative_to(SOURCE).as_posix() in REMOTE_MODULES:
            # The unchanged canonical CLI resolves repo-relative paths on import.
            files[relative] = raw
    metadata.update({"commit": commit, "preregistration_commit": revision, "source_sha256": hashes})
    return metadata, files


def _gpu(
    directory: Path,
    *,
    a100_first: bool = False,
    resume_runtime: str | None = None,
    uploaded: int = 0,
    recover_result: bool = False,
) -> dict:
    packet = directory / "panel.npz"
    load_panel(packet)
    binding, files = _binding(directory)
    output = directory / "evidence.zip"
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w", zipfile.ZIP_DEFLATED) as archive:
        archive.write(packet, "panel.npz", compress_type=zipfile.ZIP_STORED)
        archive.writestr("binding.json", json.dumps(binding, sort_keys=True, allow_nan=False))
        for name, raw in files.items():
            archive.writestr(name, raw)
    raw = buf.getvalue()
    payload = Payload(
        raw,
        hashlib.sha256(raw).hexdigest(),
        DEV_END,
        1,
        chunk_bytes=UPLOAD_CHUNK,
        chunk_pause_every=CHUNK_PAUSE_EVERY,
        chunk_pause_seconds=CHUNK_PAUSE_SECONDS,
    )
    specs = SPECS[2:] if a100_first else SPECS
    result = asyncio.run(
        run_bridge(
            payload,
            output,
            specs=specs,
            resume_runtime=resume_runtime,
            uploaded=uploaded,
            recover_result=recover_result,
        )
    )
    _json(directory / "transport.json", result)
    return result


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="command", required=True)
    prep = commands.add_parser("prepare")
    prep.add_argument("pack", type=Path)
    prep.add_argument("sectors", type=Path)
    prep.add_argument("facts", type=Path)
    prep.add_argument("directory", type=Path)
    gpu = commands.add_parser("gpu")
    gpu.add_argument("directory", type=Path)
    gpu.add_argument("--a100-first", action="store_true", help="skip H100 and G4 during a regional capacity dip")
    gpu.add_argument("--resume-runtime", help="resume an existing ALPHA-37 run before worker submission")
    gpu.add_argument("--uploaded", type=int, default=0, help="first confirmed upload slices in that runtime")
    gpu.add_argument("--recover-result", action="store_true", help="continue observing the same detached CUDA worker")
    args = parser.parse_args()
    directory = args.directory.resolve()
    result = (
        prepare(args.pack, args.sectors, args.facts, directory)
        if args.command == "prepare"
        else _gpu(
            directory,
            a100_first=args.a100_first,
            resume_runtime=args.resume_runtime,
            uploaded=args.uploaded,
            recover_result=args.recover_result,
        )
    )
    print(json.dumps(result, indent=2, allow_nan=False))


if __name__ == "__main__":
    main()
