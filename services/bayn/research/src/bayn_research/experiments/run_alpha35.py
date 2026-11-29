"""Prepare the equity-only payload, run ALPHA-35 on Colab, and expose canonical builders."""

from __future__ import annotations

import argparse
import asyncio
import base64
import gzip
import hashlib
import io
import json
import os
import random
import signal
import subprocess
import sys
import zipfile
from datetime import timedelta
from pathlib import Path

import numpy as np
import torch
from mcp import ClientSession, StdioServerParameters
from mcp.client.stdio import stdio_client
from mcp.shared.exceptions import McpError

from bayn_research.data.dev_cube import CANONICAL_DEV_CUTOFF
from bayn_research.experiments.alpha35_eval import (
    LABELS,
    PRIMARY,
    TRIALS,
    build_targets,
    load_panel,
    on_device,
    registration_bytes,
    review_mask,
)
from bayn_research.experiments.alpha35_worker import evidence_bytes, filing_panel
from bayn_research.kernels.xbrl_factor_ops import load_company_facts
from bayn_research.models import sec_nlp_finbert_packet as finbert
from bayn_research.models import sec_nlp_lazy_prices as sec
from bayn_research.models.alpha35_inputs import FUNDAMENTALS, accounting, decode_text
from bayn_research.playground.colab_runner import (
    CHUNK_BYTES,
    ColabFailure,
    Payload,
    _colab_status,
    _list_names,
    _mcp_failure,
    _run_attempt,
)
from bayn_research.playground.dev_pack import DevPack, open_pack, sha256_file

PACKAGE = Path(__file__).resolve().parents[1]
SOURCES = (
    "data/dev_cube.py",
    "experiments/alpha35_eval.py",
    "experiments/alpha35_worker.py",
    "kernels/alpha35_cuda.py",
    "kernels/gpu_ops.py",
    "kernels/xbrl_factor_ops.py",
    "models/alpha35_inputs.py",
    "models/edgar_pead.py",
    "models/sec_nlp_finbert_packet.py",
    "models/sec_nlp_lazy_prices.py",
    "validation/cpcv.py",
)
OUTPUTS = ("evaluation.json", "filing-changes.json.gz", "checkpoint.npz")
PAGE_BYTES = 24 * 1024
GPU_TIERS = ("B200", "H100", "G4", "A100", "L4", "T4")
GPU_SHAPES = ("SHAPE_HIGHMEM", "SHAPE_STANDARD")


def read_equities(pack: DevPack) -> dict[str, np.ndarray]:
    # open_pack has verified the archive and calendars. Do not decode any crypto prices.
    fields = ("equity_dates", "equity_symbols", "equity_bars", "stock_mask", "baseline")
    with np.load(pack.path / "daily.npz", allow_pickle=False) as daily:
        return {name: daily[name] for name in fields}


def prepare(pack_path: Path, sectors_path: Path, sec_path: Path, facts_path: Path, out: Path) -> dict:
    pack = open_pack(pack_path, pack_path.name)
    if pack.manifest["kind"] != "archive":
        raise ValueError("ALPHA-35 requires the registered development archive")
    data = read_equities(pack)
    dates, roster = data["equity_dates"], data["equity_symbols"]
    symbols = tuple(roster[data["stock_mask"]].tolist())
    by_sector = json.loads(sectors_path.read_bytes())
    sectors = tuple(sorted(by_sector))
    by_ticker = {ticker: index for index, sector in enumerate(sectors) for ticker in by_sector[sector]}
    if len(symbols) != 138 or set(symbols) != set(by_ticker) or sum(map(len, by_sector.values())) != 138:
        raise ValueError("Sector map does not bind the canonical 138 SP100 equity columns")
    if not {"SPY", "SHY"}.isdisjoint(symbols):
        raise ValueError("SPY and SHY may not enter the stock book")
    refs = {ticker: data["equity_bars"][:, roster.tolist().index(ticker), :][:, [0, 3]] for ticker in ("SPY", "SHY")}
    inputs = sec.load_sec_inputs(sec_path, symbols)
    if inputs.coverage["errors"]:
        raise ValueError(f"SEC archive preparation incomplete for {sorted(inputs.coverage['errors'])}")
    sources = {symbol: facts_path / f"{symbol}.json.gz" for symbol in symbols}
    factors = np.stack(
        [accounting(dates, load_company_facts(sources[symbol]), inputs.records[symbol]) for symbol in symbols], axis=1
    )
    bars = data["equity_bars"][:, data["stock_mask"]]
    out.mkdir(mode=0o700)
    path = out / "panel.npz"
    np.savez_compressed(
        path,
        dates=dates,
        symbols=symbols,
        sectors=sectors,
        sector_ids=[by_ticker[s] for s in symbols],
        opens=bars[..., 0],
        closes=bars[..., 3],
        market=refs["SPY"],
        shy=refs["SHY"],
        baseline=data["baseline"],
        factors=factors,
    )
    digest = sha256_file(path)
    load_panel(path, digest)
    text_digest = finbert.pack(sec_path, out / "text", symbols)
    decode_text(out / "text", symbols, text_digest)
    manifest = {
        "pack_sha256": pack.sha256,
        "panel_sha256": digest,
        "text_sha256": text_digest,
        "company_facts_sha256": sec._sha({s: sha256_file(f) for s, f in sources.items()}),
        "filings_by_form": inputs.coverage["filings_by_form"],
        "accounting_stock_days": dict(zip(FUNDAMENTALS, np.isfinite(factors).sum(axis=(0, 1)).tolist(), strict=True)),
    }
    (out / "inputs.json").write_bytes(evidence_bytes(manifest))
    return manifest


def bundle_for(directory: Path, registration: Path) -> tuple[Payload, dict, list[str]]:
    manifest = json.loads((directory / "inputs.json").read_bytes())
    panel = load_panel(directory / "panel.npz", manifest["panel_sha256"])
    decode_text(directory / "text", panel.symbols, manifest["text_sha256"])
    reg = registration.read_bytes()
    if reg != registration_bytes():
        raise ValueError("Checked-in preregistration does not match ALPHA-35's executable protocol")
    owned = [Path(__file__), registration, *(PACKAGE / name for name in SOURCES)]
    subprocess.run(["git", "diff", "--quiet", "HEAD", "--", *map(str, owned)], check=True)
    subprocess.run(
        ["git", "ls-files", "--error-unmatch", "--", *map(str, owned)], check=True, stdout=subprocess.DEVNULL
    )
    manifest |= {
        "preregistration_sha256": hashlib.sha256(reg).hexdigest(),
        "source_commit": subprocess.check_output(["git", "rev-parse", "HEAD"], text=True).strip(),
    }
    members = ["panel.npz", "preregistration.json"]
    members.extend(f"text/{s}.json.gz" for s in panel.symbols)
    members.extend(f"bayn_research/{name}" for name in SOURCES)
    handle = io.BytesIO()
    with zipfile.ZipFile(handle, "w") as archive:
        archive.writestr(zipfile.ZipInfo("panel.npz"), (directory / "panel.npz").read_bytes())
        archive.writestr(zipfile.ZipInfo("preregistration.json"), reg)
        for symbol in panel.symbols:
            name = f"text/{symbol}.json.gz"
            archive.writestr(zipfile.ZipInfo(name), (directory / name).read_bytes())
        for name in SOURCES:
            archive.writestr(
                zipfile.ZipInfo(f"bayn_research/{name}"),
                (PACKAGE / name).read_bytes(),
                compress_type=zipfile.ZIP_DEFLATED,
            )
    raw = handle.getvalue()
    if CHUNK_BYTES != 180 * 1024 or len(raw) > 100_000_000:
        raise ValueError("ALPHA-35 requires bounded 180 KiB Colab transfers")
    payload = Payload(
        raw, hashlib.sha256(raw).hexdigest(), CANONICAL_DEV_CUTOFF, 1, chunk_pause_every=6, chunk_pause_seconds=5
    )
    return payload, manifest, members


def _launcher(payload: Payload, manifest: dict, members: list[str], root: str) -> str:
    return f"""
import hashlib, json, subprocess, sys, zipfile
from pathlib import Path
root = Path({root!r})
raw = Path({payload.remote_path!r}).read_bytes()
if hashlib.sha256(raw).hexdigest() != {payload.sha256!r}:
    raise ValueError("ALPHA-35 Colab payload SHA-256 mismatch")
with zipfile.ZipFile({payload.remote_path!r}) as archive:
    if sorted(archive.namelist()) != {sorted(members)!r}:
        raise ValueError("Unexpected ALPHA-35 payload members")
    archive.extractall(root)
sys.path.insert(0, str(root))
subprocess.run([sys.executable, "-m", "pip", "install", "--quiet", "transformers==4.57.3"], check=True)
from bayn_research.experiments.alpha35_worker import run
run(root, {manifest!r})
with zipfile.ZipFile(root / "result.zip", "w", compression=zipfile.ZIP_DEFLATED) as archive:
    for name in {OUTPUTS!r}:
        archive.write(root / name, name)
raw = (root / "result.zip").read_bytes()
print(json.dumps({{"bytes": len(raw), "sha256": hashlib.sha256(raw).hexdigest()}}))
"""


async def _bridge(workload) -> dict:
    server = StdioServerParameters(command="/usr/local/bin/colab-mcp-bridge", env=dict(os.environ))
    failure = None
    async with stdio_client(server) as (read, write), ClientSession(read, write) as client:
        await client.initialize()

        async def call(name, args):
            try:
                result = await client.call_tool(name, args, read_timeout_seconds=timedelta(seconds=665))
            except McpError as exc:
                raise _mcp_failure(exc) from None
            data = result.structuredContent
            if data is None and len(result.content) == 1 and result.content[0].type == "text":
                raw = result.content[0].text
                if result.isError:
                    raise ColabFailure(_colab_status(raw))
                try:
                    data = json.loads(raw)
                except ValueError:
                    raise ColabFailure("colab_tool_response_invalid") from None
            if result.isError:
                error = data.get("error", data) if isinstance(data, dict) else data
                raise ColabFailure(_colab_status(str(error)))
            if not isinstance(data, dict):
                raise ColabFailure("colab_tool_response_invalid")
            if name == "execute_code" and (error := data.get("executionError")):
                print(f"Colab {error.get('name')}: {str(error.get('value', ''))[:800]}", file=sys.stderr, flush=True)
            return data

        async def jitter(delay):
            await asyncio.sleep(delay + random.uniform(0, min(delay, 3)))

        async def retry(name, args):
            backoff = iter((15, 30, 60))
            reattach = iter((1, 2, 4, 8))
            while True:
                try:
                    return await call(name, args)
                except ColabFailure as exc:
                    if exc.code == "RATE_LIMITED" or (name == "execute_code" and exc.code == "colab_upstream_error"):
                        delay = next(backoff, None)
                    elif name != "create_runtime" and exc.code in {
                        "DEADLINE_EXCEEDED",
                        "UNAVAILABLE",
                        "colab_upstream_timeout",
                    }:
                        delay = next(reattach, None)
                    else:
                        raise
                    if delay is None:
                        raise
                    await jitter(delay)

        loop = asyncio.get_running_loop()
        task = asyncio.current_task()
        if task is None:
            raise RuntimeError("ALPHA-35 requires an owned asyncio task")
        loop.add_signal_handler(signal.SIGTERM, task.cancel)
        try:
            if _list_names(await retry("list_runtimes", {})):
                raise ColabFailure("colab_runtimes_active", "refusing to create a second runtime")
            specs = await retry("list_runtime_specs", {})
            for spec in gpu_preferences(specs):
                print(f"Requesting Colab {spec['accelerator']} {spec['shape']}", flush=True)
                receipt = await _run_attempt(
                    workload, retry, spec, create=retry, lease_minutes=60, auto=True, sleep=jitter
                )
                if receipt is not None:
                    return receipt | {"runtime_spec": spec, "lease_minutes": 60, "runtimes_after_cleanup": []}
                print(f"Allocation rejected for {spec['accelerator']} {spec['shape']}", flush=True)
            failure = ColabFailure("colab_accelerator_unavailable", "eligible GPU allocations were rejected")
        except ColabFailure as exc:
            failure = exc
        except asyncio.CancelledError:
            failure = ColabFailure("colab_interrupted")
        finally:
            loop.remove_signal_handler(signal.SIGTERM)
    raise failure or ColabFailure("colab_receipt_missing")


def gpu_preferences(specs: dict) -> list[dict]:
    rows = specs.get("runtimeSpecs")
    if not isinstance(rows, list) or not all(isinstance(row, dict) for row in rows):
        raise ColabFailure("colab_runtime_specs_invalid")
    eligible = []
    for shape in GPU_SHAPES:
        for accelerator in GPU_TIERS:
            spec = {"accelerator": accelerator, "shape": shape, "variant": "VARIANT_GPU"}
            if any(row.get("eligible") is True and row.get("key") == spec for row in rows):
                eligible.append(spec)
    return eligible


def emit_for_mcp(directory: Path, registration: Path, output: Path) -> dict:
    payload, manifest, members = bundle_for(directory, registration)
    root = f"/tmp/alpha35-{payload.sha256}"
    output.mkdir(mode=0o700)
    for n, code in enumerate(payload.chunks(), start=1):
        (output / f"chunk-{n:04}.py").write_text(code, encoding="ascii")
    (output / "launcher.py").write_text(_launcher(payload, manifest, members, root), encoding="utf-8")
    meta = {
        "input_manifest": manifest,
        "remote_result": f"{root}/result.zip",
        "payload_sha256": payload.sha256,
        "chunks": payload.chunk_count,
        "chunk_bytes": CHUNK_BYTES,
        "chunk_pause_every": payload.chunk_pause_every,
        "chunk_pause_seconds": payload.chunk_pause_seconds,
    }
    (output / "manifest.json").write_bytes(evidence_bytes(meta))
    return meta


def accept_readback(raw: bytes, manifest: dict, transport: dict, output: Path) -> dict:
    if hashlib.sha256(raw).hexdigest() != transport.get("colab_result_sha256"):
        raise ColabFailure("colab_receipt_invalid", "ALPHA-35 output SHA-256 mismatch")
    with zipfile.ZipFile(io.BytesIO(raw)) as archive:
        if sorted(archive.namelist()) != sorted(OUTPUTS):
            raise ColabFailure("colab_receipt_invalid", "ALPHA-35 result members")
        evidence = json.loads(archive.read("evaluation.json"))
        if (
            evidence["input_manifest"] != manifest
            or evidence["trials"] != list(LABELS)
            or evidence["sessions"] != 2012
            or evidence["sealed_looks"] != 0
            or evidence["compute"]["gpu_total_compute_seconds"] < 10
            or not evidence["compute"]["device_name"]
            or not evidence["compute"]["cuda"]
            or transport.get("runtimes_after_cleanup") != []
        ):
            raise ColabFailure("colab_receipt_invalid", "ALPHA-35 scoring proof does not match request")
        blobs = {name: archive.read(name) for name in OUTPUTS[1:]}
    evidence["transport"] = transport
    evidence["files"] = {name: hashlib.sha256(blob).hexdigest() for name, blob in blobs.items()}
    output.mkdir(mode=0o700)
    for name, blob in blobs.items():
        (output / name).write_bytes(blob)
    (output / "evaluation.json").write_bytes(evidence_bytes(evidence))
    return evidence["compute"] | {"transport": evidence["transport"]}


async def run_colab(directory: Path, registration: Path, output: Path) -> dict:
    payload, manifest, members = bundle_for(directory, registration)
    root = f"/tmp/alpha35-{payload.sha256}"
    raw_result = bytearray()

    async def workload(execute):
        print(f"Uploading {len(payload.packed)} bytes in {payload.chunk_count} equity-only chunks", flush=True)
        for n, code in enumerate(payload.chunks(), start=1):
            await execute(code)
            if n % payload.chunk_pause_every == 0:
                if n % 24 == 0:
                    print(f"Uploaded {n}/{payload.chunk_count} Colab chunks", flush=True)
                await asyncio.sleep(payload.chunk_pause_seconds)
        print("Executing FinBERT, portfolio grid, stress paths and stationary bootstrap in one session", flush=True)
        result = await execute(_launcher(payload, manifest, members, root))
        descriptor = json.loads(result["stdout"].strip().splitlines()[-1])
        size = descriptor["bytes"]
        if type(size) is not int or not 0 < size <= 8 * 1024 * 1024:
            raise ColabFailure("colab_receipt_invalid", "ALPHA-35 readback size")
        for counter, start in enumerate(range(0, size, PAGE_BYTES), start=1):
            response = await execute(
                "from base64 import b64encode\n"
                f"with open({root + '/result.zip'!r}, 'rb') as f:\n"
                f"    _ = f.seek({start})\n"
                f"    print(b64encode(f.read({PAGE_BYTES})).decode('ascii'))\n"
            )
            page = base64.b64decode(response["stdout"].strip(), validate=True)
            if len(page) != min(PAGE_BYTES, size - start):
                raise ColabFailure("colab_receipt_invalid", "ALPHA-35 short readback page")
            raw_result.extend(page)
            if counter % 6 == 0:
                await asyncio.sleep(payload.chunk_pause_seconds)
        if hashlib.sha256(raw_result).hexdigest() != descriptor["sha256"]:
            raise ColabFailure("colab_receipt_invalid", "ALPHA-35 output SHA-256 mismatch")
        return {"colab_result_sha256": descriptor["sha256"]}

    transport = (await _bridge(workload)) | {
        "payload_sha256": payload.sha256,
        "chunk_bytes": CHUNK_BYTES,
        "chunk_pause_every": payload.chunk_pause_every,
        "chunk_pause_seconds": payload.chunk_pause_seconds,
    }
    return accept_readback(bytes(raw_result), manifest, transport, output)


def canonical_trials(directory: Path, outputs: Path) -> dict:
    """Rebuild from admitted evidence and the canonical builder's current price tape."""
    evidence = json.loads((outputs / "evaluation.json").read_bytes())
    manifest = evidence["input_manifest"]
    panel = load_panel(directory / "panel.npz", manifest["panel_sha256"])
    docs = decode_text(directory / "text", panel.symbols, manifest["text_sha256"])
    raw = (outputs / "filing-changes.json.gz").read_bytes()
    if hashlib.sha256(raw).hexdigest() != evidence["files"]["filing-changes.json.gz"]:
        raise ValueError("ALPHA-35 FinBERT readback SHA-256 mismatch")
    changes = json.loads(gzip.decompress(raw))
    filing = filing_panel(panel, docs, changes)
    _, _, market, _, _, factors, groups = on_device(panel, filing, "cpu")
    torch.set_num_threads(2)
    baseline_targets = None

    def builder(trial):
        def build(dates, symbols, bars, _fit):
            nonlocal baseline_targets
            if not np.array_equal(dates, panel.dates) or symbols != panel.symbols:
                raise ValueError("Canonical ALPHA-35 calendar or equity order mismatch")
            close = torch.as_tensor(bars[..., 3].copy(), dtype=torch.float64)
            if np.array_equal(bars[..., 3], panel.closes, equal_nan=True):
                # There is no fit or target label. Identical tape and exogenous signals imply the same
                # fixed path for every fold; an altered tape always runs a fresh build below.
                if baseline_targets is None:
                    primary = LABELS.index(PRIMARY)
                    baseline_targets, _ = build_targets(close, market, factors, groups)
                    primary_targets, _ = build_targets(close, market, factors, groups, (primary,))
                    baseline_targets[primary] = primary_targets[0]
                target = baseline_targets[trial]
            else:
                rebuilt, _ = build_targets(close, market, factors, groups, (trial,))
                target = rebuilt[0]
            return target.numpy().copy(), review_mask(len(dates), TRIALS[trial][2])

        return build

    return {label: builder(i) for i, label in enumerate(LABELS)}


def main() -> None:
    cli = argparse.ArgumentParser(description=__doc__)
    sub = cli.add_subparsers(dest="command", required=True)
    register = sub.add_parser("preregister")
    register.add_argument("output", type=Path)
    prep = sub.add_parser("prepare")
    for name in ("pack", "sectors", "sec", "facts", "output"):
        prep.add_argument(name, type=Path)
    for command in ("gpu", "emit"):
        gpu = sub.add_parser(command)
        for name in ("inputs", "preregistration", "output"):
            gpu.add_argument(name, type=Path)
    args = cli.parse_args()
    if args.command == "preregister":
        with args.output.open("xb") as file:
            file.write(registration_bytes())
        value = {"primary": PRIMARY, "preregistration_sha256": sha256_file(args.output)}
    elif args.command == "prepare":
        value = prepare(args.pack, args.sectors, args.sec, args.facts, args.output)
    elif args.command == "emit":
        value = emit_for_mcp(args.inputs, args.preregistration, args.output)
    else:
        value = asyncio.run(run_colab(args.inputs, args.preregistration, args.output))
    print(json.dumps(value, indent=2, allow_nan=False))


if __name__ == "__main__":
    main()
