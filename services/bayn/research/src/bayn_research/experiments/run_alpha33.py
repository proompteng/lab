"""Prepare the equity-only ALPHA-33 payload, then run the registered Colab and formal replays."""

from __future__ import annotations

import argparse
import asyncio
import base64
import hashlib
import io
import json
import zipfile
from pathlib import Path

import numpy as np

from bayn_research.experiments import alpha33_supply_chain_leadlag_gpu as model
from bayn_research.experiments import alpha33_workload as workload
from bayn_research.experiments.layout import EXPERIMENTS_DIR
from bayn_research.playground.colab_runner import Payload, run_workload_on_bridge
from bayn_research.playground.dev_pack import open_pack, sha256_file

RESEARCH = Path(__file__).resolve().parents[3]
ROOT = RESEARCH.parents[2]
SOURCE = Path(model.__file__).parent.parent
REGISTRATION = EXPERIMENTS_DIR / "studies" / "alpha33" / "preregistration.json"
GPU_FILES = (
    "experiments/alpha33_supply_chain_leadlag_gpu.py",
    "experiments/alpha33_workload.py",
    "validation/cpcv.py",
    "validation/portfolio.py",
)
DOWNLOAD_BYTES = 512 * 1024
MAX_CHECKPOINT_BYTES = 8 * 1024 * 1024
# The 4 MiB Agents gateway ceiling is not the upstream execute_code limit (see #16665).
CHUNK_BYTES, CHUNK_PAUSE_EVERY, CHUNK_PAUSE_SECONDS = 184_320, 6, 5


def write_json(path: Path, value: dict) -> None:
    with path.open("x", encoding="utf-8") as handle:
        handle.write(json.dumps(value, indent=2, allow_nan=False) + "\n")


def prepare(pack_path: Path, sector_manifest: Path, output: Path) -> dict:
    manifest_bytes = sector_manifest.read_bytes()
    if hashlib.sha256(manifest_bytes).hexdigest() != model.SECTOR_MANIFEST_SHA:
        raise ValueError("unregistered GICS sector map")
    retained = json.loads(manifest_bytes)["sectorMap"]
    if retained != {sector: names.split() for sector, names in model.SECTORS.items()}:
        raise ValueError("preregistered sector assignments differ from the registered SP100 manifest")
    pack = open_pack(pack_path, pack_path.name)
    if pack.manifest["kind"] != "archive":
        raise ValueError("ALPHA-33 requires the archive development pack")
    with np.load(pack.path / "daily.npz", allow_pickle=False) as daily:
        dates = daily["equity_dates"]
        model.admit_dates(dates)
        symbols = daily["equity_symbols"][daily["stock_mask"]]
        bars = np.ascontiguousarray(daily["equity_bars"][:, daily["stock_mask"], :5])
        baseline = daily["baseline"]
    model.admit_panel(dates, tuple(symbols.tolist()), bars)
    rtx = model.SYMBOLS.index("RTX")
    if not np.isnan(bars[dates == "2020-03-31", rtx]).all():
        raise ValueError("registered RTX unquoted observation changed")
    with output.open("xb") as handle:
        np.savez_compressed(handle, dates=dates, symbols=symbols, bars=bars, baseline=baseline)
    workload.read_equities(output)
    # Use only the first decision's available trailing history for the formal capacity reference.
    trailing = bars[model.WARMUP - model.LIQUIDITY : model.WARMUP]
    dollars = trailing[..., 3] * trailing[..., 4]
    observed = np.isfinite(dollars).sum(axis=0)
    adv = float(np.median(np.nansum(dollars, axis=0)[observed > 0] / observed[observed > 0]))
    if not np.isfinite(adv) or adv <= 0:
        raise ValueError("no development ADV reference")
    return {"pack_sha256": pack.sha256, "equities_sha256": sha256_file(output), "reference_adv_usd": round(adv)}


def read_registration(equities: Path) -> dict:
    prereg = json.loads(REGISTRATION.read_bytes())
    if (
        prereg["data"]["equities_sha256"] != sha256_file(equities)
        or prereg["strategy_sha256"] != sha256_file(Path(model.__file__))
        or prereg["workload_sha256"] != sha256_file(Path(workload.__file__))
        or prereg["trial_ids"] != list(workload.TRIAL_IDS)
        or prereg["selected"] != model.PRIMARY
    ):
        raise ValueError("source, equity payload or candidate selection disagrees with the frozen registration")
    return prereg


def payload_for(equities: Path, *, chunk_bytes: int) -> Payload:
    read_registration(equities)
    workload.read_equities(equities)
    buffer = io.BytesIO()
    with zipfile.ZipFile(buffer, "w") as archive:
        archive.writestr(zipfile.ZipInfo("equities.npz"), equities.read_bytes())
        for prefix in ("bayn_research", "bayn_research/experiments", "bayn_research/validation"):
            archive.writestr(zipfile.ZipInfo(f"{prefix}/__init__.py"), "")
        for file in GPU_FILES:
            archive.writestr(
                zipfile.ZipInfo(f"bayn_research/{file}"),
                (SOURCE / file).read_bytes(),
                compress_type=zipfile.ZIP_DEFLATED,
            )
    raw = buffer.getvalue()
    return Payload(
        raw,
        hashlib.sha256(raw).hexdigest(),
        model.LAST,
        1,
        chunk_bytes=chunk_bytes,
        chunk_pause_every=CHUNK_PAUSE_EVERY,
        chunk_pause_seconds=CHUNK_PAUSE_SECONDS,
    )


def _stdout(result: dict) -> str:
    value = result.get("stdout")
    if not isinstance(value, str):
        raise ValueError("Colab response does not contain stdout")
    return value.strip()


async def run_colab(equities: Path, output: Path) -> dict:
    payload = payload_for(equities, chunk_bytes=CHUNK_BYTES)
    checkpoint = f"/tmp/alpha33-{payload.sha256}.npz"
    local_checkpoint = output / "gpu-checkpoint.npz"
    if local_checkpoint.exists() or (output / "gpu-receipt.json").exists():
        raise FileExistsError("the output directory already has GPU evidence")

    async def run(execute):
        for index, code in enumerate(payload.chunks(), start=1):
            await execute(code)
            if index < payload.chunk_count and index % payload.chunk_pause_every == 0:
                await asyncio.sleep(payload.chunk_pause_seconds)
        print(f"Uploaded {payload.chunk_count} chunks; starting CUDA sweep.", flush=True)
        launch = f"""
import hashlib, io, json, os, sys, traceback, zipfile
from pathlib import Path
p = Path({payload.remote_path!r})
if hashlib.sha256(p.read_bytes()).hexdigest() != {payload.sha256!r}:
    raise ValueError("ALPHA-33 payload hash mismatch")
os.environ["CUBLAS_WORKSPACE_CONFIG"] = ":4096:8"
sys.path.insert(0, str(p))
try:
    import torch
    from bayn_research.experiments.alpha33_workload import print_receipt

    if not torch.cuda.is_available() or torch.version.cuda is None:
        raise ValueError("ALPHA-33 requires a CUDA GPU")
    # The digest-pinned workload checks an observed name token. Allocation aliases like G4
    # need not appear in the CUDA name, which the receipt records in full.
    device_token = torch.cuda.get_device_name(0).split()[0]
    with zipfile.ZipFile(p) as archive:
        equity_input = io.BytesIO(archive.read("equities.npz"))
        print_receipt(equity_input, Path({checkpoint!r}), device_token, {payload.sha256!r})
except Exception:
    print(json.dumps({{"runtime_error": traceback.format_exc(limit=8)}}))
"""
        reply = json.loads(_stdout(await execute(launch)).splitlines()[-1])
        if "runtime_error" in reply:
            raise ValueError(f"Colab CUDA workload failed:\n{reply['runtime_error']}")
        if (
            reply["schema"] != "bayn.alpha33.cuda-receipt.v1"
            or reply["payload_sha256"] != payload.sha256
            or reply["calendar"] != {"first": model.FIRST, "last": model.LAST, "sessions": model.SESSIONS}
            or reply["scope"]
            != {"names": len(model.SYMBOLS), "gics_sectors": len(model.SECTORS), "crypto": 0, "sealed_looks": 0}
        ):
            raise ValueError("Colab receipt violates the preregistered data scope")
        result = reply["checkpoint"]
        if type(result["bytes"]) is not int or not 0 < result["bytes"] <= MAX_CHECKPOINT_BYTES:
            raise ValueError("unexpected CUDA checkpoint length")
        data = bytearray()
        for start in range(0, result["bytes"], DOWNLOAD_BYTES):
            code = f"""from base64 import b64encode
with open({checkpoint!r}, "rb") as f:
    _ = f.seek({start})
    print(b64encode(f.read({DOWNLOAD_BYTES})).decode("ascii"))
"""
            data.extend(base64.b64decode(_stdout(await execute(code)), validate=True))
        if len(data) != result["bytes"] or hashlib.sha256(data).hexdigest() != result["sha256"]:
            raise ValueError("CUDA checkpoint failed SHA-256 readback")
        return {**reply, "checkpoint_data": data}

    print(
        f"Colab: {len(payload.packed)} bytes in {payload.chunk_count} equity-only upload calls.",
        flush=True,
    )
    # This bridge owns the try/finally cleanup, handles SIGTERM, and fails unless list_runtimes is empty.
    receipt = await run_workload_on_bridge(run, accelerator="auto", lease_minutes=60, pace_opaque_execute_errors=True)
    if receipt["runtimes_after_cleanup"] != []:
        raise ValueError("Colab runtime cleanup is unconfirmed")
    with local_checkpoint.open("xb") as handle:
        handle.write(receipt.pop("checkpoint_data"))
    receipt["upload"] = {
        "bytes": len(payload.packed),
        "chunk_bytes": payload.chunk_bytes,
        "chunks": payload.chunk_count,
        "pause_every": payload.chunk_pause_every,
        "pause_seconds": payload.chunk_pause_seconds,
    }
    write_json(output / "gpu-receipt.json", receipt)
    return receipt


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    sub = parser.add_subparsers(dest="command", required=True)
    prep = sub.add_parser("prepare")
    prep.add_argument("pack", type=Path)
    prep.add_argument("sector_manifest", type=Path)
    prep.add_argument("equities", type=Path)
    gpu = sub.add_parser("gpu")
    gpu.add_argument("equities", type=Path)
    gpu.add_argument("output", type=Path)
    cpu = sub.add_parser("cpu-reference")
    cpu.add_argument("equities", type=Path)
    cpu.add_argument("output", type=Path)
    args = parser.parse_args()
    if args.command == "prepare":
        print(json.dumps(prepare(args.pack, args.sector_manifest, args.equities)))
    elif args.command == "cpu-reference":
        registration = read_registration(args.equities)
        receipt = workload.cpu_reference(args.equities)
        receipt["registration_sha256"] = sha256_file(REGISTRATION)
        receipt["data"] = registration["data"]
        write_json(args.output, receipt)
    else:
        receipt = asyncio.run(run_colab(args.equities, args.output))
        print(json.dumps(receipt["timing"], indent=2))


if __name__ == "__main__":
    main()
