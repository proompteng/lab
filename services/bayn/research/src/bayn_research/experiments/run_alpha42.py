"""Deliver the dev-only ALPHA-42 workload to one authorized Google Colab GPU."""

import argparse
import asyncio
import base64
import hashlib
import io
import json
import os
import signal
import subprocess
import time
import zipfile
from contextlib import suppress
from datetime import timedelta
from pathlib import Path

import numpy as np
from mcp import ClientSession, StdioServerParameters
from mcp.client.stdio import stdio_client
from mcp.shared.exceptions import McpError

from bayn_research.experiments.alpha42_eval import write_json
from bayn_research.models.alpha42_features import LABELS, MEMBERS, SEEDS, registration
from bayn_research.playground.colab_runner import (
    ALLOCATION_REJECTIONS,
    CHUNK_BYTES,
    ColabFailure,
    Payload,
    _accelerator_rank,
    _colab_status,
    _list_names,
    _mcp_failure,
    _run_attempt,
    _shape_rank,
)
from bayn_research.playground.dev_pack import ROOT, open_pack, sha256_file

PACKAGE = Path(__file__).resolve().parents[1]
SOURCE_ROOT = Path("services/bayn/research/src")
REGISTRATION = ROOT / "experiments" / "preregistrations" / "alpha42.json"
SOURCES = (
    "data/alpha34_equities.py",
    "data/dev_cube.py",
    "experiments/alpha42_eval.py",
    "experiments/ledger.py",
    "experiments/ontology_bridge.py",
    "experiments/store.py",
    "models/alpha42_cuda.py",
    "models/alpha42_features.py",
    "playground/context.py",
    "playground/dev_pack.py",
    "playground/evaluate.py",
    "playground/store.py",
    "validation/cpcv.py",
    "validation/portfolio.py",
)
OUTPUTS = ("canonical.json", "gpu.json", "checkpoint.npz", "returns.npz")
GPU_ORDER = (
    ("H100", "SHAPE_HIGHMEM"),
    ("H100", "SHAPE_STANDARD"),
    ("G4", "SHAPE_HIGHMEM"),
    ("G4", "SHAPE_STANDARD"),
    ("A100", "SHAPE_HIGHMEM"),
    ("A100", "SHAPE_STANDARD"),
    ("L4", "SHAPE_STANDARD"),
    ("T4", "SHAPE_HIGHMEM"),
    ("T4", "SHAPE_STANDARD"),
)
LEASE_MINUTES = 60
PAGE_BYTES = 24 * 1024


def source_commit(paths: list[Path]) -> str:
    subprocess.run(["git", "diff", "--quiet", "HEAD", "--", *paths], check=True, cwd=ROOT)
    subprocess.run(
        ["git", "ls-files", "--error-unmatch", "--", *paths], check=True, cwd=ROOT, stdout=subprocess.DEVNULL
    )
    return subprocess.check_output(["git", "rev-parse", "HEAD"], text=True, cwd=ROOT).strip()


def payload_for(pack_path: Path) -> tuple[Payload, dict, list[str]]:
    pack = open_pack(pack_path, pack_path.name)
    if pack.manifest["kind"] != "archive":
        raise ValueError("ALPHA-42 requires the verified registered development archive")
    if json.loads(REGISTRATION.read_bytes()) != registration():
        raise ValueError("Checked-in preregistration differs from the executable ALPHA-42 protocol")
    commit = source_commit([Path(__file__), REGISTRATION, *(PACKAGE / file for file in SOURCES)])
    # open_pack authenticated both calendars. Only these named equity fields are decoded.
    inputs = io.BytesIO()
    with np.load(pack.path / "daily.npz", allow_pickle=False) as original:
        np.savez_compressed(inputs, **{name: original[name] for name in sorted(MEMBERS)})
    raw_input = inputs.getvalue()
    buffer = io.BytesIO()
    # Preserve repo-relative paths for modules that derive the ledger and docs roots from __file__.
    members = ["equities.npz", *((SOURCE_ROOT / "bayn_research" / file).as_posix() for file in SOURCES)]
    source_digest = hashlib.sha256()
    with zipfile.ZipFile(buffer, mode="w") as archive:
        archive.writestr(zipfile.ZipInfo("equities.npz"), raw_input)
        for name, file in zip(members[1:], SOURCES, strict=True):
            content = (PACKAGE / file).read_bytes()
            source_digest.update(name.encode() + b"\0" + hashlib.sha256(content).digest())
            archive.writestr(zipfile.ZipInfo(name), content, compress_type=zipfile.ZIP_DEFLATED)
    raw = buffer.getvalue()
    if CHUNK_BYTES != 180 * 1024 or len(raw) > 12 * 1024 * 1024:
        raise ValueError("ALPHA-42 requires bounded equity-only 180 KiB transfers")
    binding = {
        "source_commit": commit,
        "source_pack_sha256": pack.sha256,
        "source_daily_sha256": pack.manifest["files"]["daily.npz"],
        "equity_payload_sha256": hashlib.sha256(raw_input).hexdigest(),
        "source_bundle_sha256": source_digest.hexdigest(),
        "registration_sha256": sha256_file(REGISTRATION),
    }
    return Payload(raw, hashlib.sha256(raw).hexdigest(), pack.manifest["max_date"], 1), binding, members


def launcher(payload, binding, members, root):
    worker = f"""
import subprocess, sys, zipfile
from importlib.util import find_spec
from pathlib import Path
root = Path({root!r})
if find_spec("psycopg") is None:
    subprocess.run([sys.executable, "-m", "pip", "install", "-q", "psycopg[binary]==3.2.12"], check=True)
sys.path.insert(0, str(root / {SOURCE_ROOT.as_posix()!r}))
from bayn_research.experiments.alpha42_eval import run
run(root, {binding!r})
with zipfile.ZipFile(root / "result.zip", "w", compression=zipfile.ZIP_DEFLATED) as archive:
    for name in {OUTPUTS!r}:
        archive.write(root / name, name)
"""
    return f"""
import hashlib, json, subprocess, sys, zipfile
from pathlib import Path
study_root = Path({root!r})
bundle = Path({payload.remote_path!r})
if hashlib.sha256(bundle.read_bytes()).hexdigest() != {payload.sha256!r}:
    raise ValueError("ALPHA-42 bundle SHA-256 mismatch")
study_root.mkdir(mode=0o700, parents=True, exist_ok=True)
entry = study_root / "worker.py"
if not entry.exists():
    with zipfile.ZipFile(bundle) as z:
        if sorted(z.namelist()) != {sorted(members)!r}:
            raise ValueError("Unregistered ALPHA-42 bundle member")
        z.extractall(study_root)
    entry.write_text({worker!r}, encoding="utf-8")
    with (study_root / "progress.log").open("wb") as log:
        alpha42_worker = subprocess.Popen(
            [sys.executable, "-u", str(entry)], cwd=study_root, stdout=log, stderr=subprocess.STDOUT,
            start_new_session=True,
        )
print(json.dumps({{"pid": alpha42_worker.pid}}))
"""


STATUS_CELL = """
code = alpha42_worker.poll()
if code is None or code != 0:
    with (study_root / "progress.log").open("rb") as f:
        f.seek(max(0, f.seek(0, 2) - 900))
        status = f.read().decode("utf-8", errors="replace").strip()
    print(json.dumps({"returncode": code, "progress": status}))
else:
    result_path = study_root / "result.zip"
    with result_path.open("rb") as f:
        digest = hashlib.file_digest(f, "sha256").hexdigest()
    print(json.dumps({"returncode": 0, "bytes": result_path.stat().st_size, "sha256": digest}))
"""


def eligible_specs(raw):
    rows = raw.get("runtimeSpecs")
    if not isinstance(rows, list) or not all(isinstance(row, dict) for row in rows):
        raise ColabFailure("colab_runtime_specs_invalid")
    eligible = []
    seen: set[tuple[str, str]] = set()
    for row in rows:
        key = row.get("key")
        if (
            row.get("eligible") is True
            and isinstance(key, dict)
            and key.get("variant") == "VARIANT_GPU"
            and isinstance(key.get("accelerator"), str)
            and isinstance(key.get("shape"), str)
        ):
            pair = (key["accelerator"], key["shape"])
            if pair not in seen:
                seen.add(pair)
                eligible.append({"accelerator": pair[0], "shape": pair[1], "variant": "VARIANT_GPU"})
    return sorted(eligible, key=lambda key: (_accelerator_rank(key["accelerator"]), _shape_rank(key["shape"])))


async def allocate(
    workload,
    call,
    *,
    sleep=asyncio.sleep,
    courtesy_seconds=None,
    allowed_specs=None,
    max_wait_seconds=None,
    fallback_pause_seconds=0,
):
    due: dict[str, float] = {}
    interval = {"create_runtime": 31.0, "execute_code": 10.25}
    deadline = None if max_wait_seconds is None else time.monotonic() + max_wait_seconds

    def remaining_wait():
        return float("inf") if deadline is None else max(0, deadline - time.monotonic())

    async def wait_for_slot(seconds):
        wait = min(remaining_wait(), seconds)
        if wait <= 0:
            raise ColabFailure("colab_accelerator_unavailable", "CUDA lease wait expired")
        await sleep(wait)

    async def retry(name, args):
        reattachments = iter((1, 2, 4, 8, 16, 30, 30))
        throttles = iter((15, 30, 60))
        uncertain_create = False
        while True:
            if name in interval:
                await sleep(max(0, due.get(name, 0) - time.monotonic()))
                due[name] = time.monotonic() + interval[name]
            try:
                if name == "create_runtime" and courtesy_seconds is not None:
                    active = await check_slot()
                    owned_suffix = args["runtimeId"]
                    if any(not runtime.endswith(("/" + owned_suffix, "-" + owned_suffix)) for runtime in active):
                        raise ColabFailure("colab_runtimes_active", "refusing to overwrite an existing lease")
                return await call(name, args)
            except ColabFailure as error:
                if name == "create_runtime" and uncertain_create and error.code in ALLOCATION_REJECTIONS:
                    raise ColabFailure("colab_runtime_creation_unconfirmed") from error
                if error.code == "RATE_LIMITED":
                    delay = next(throttles, None)
                elif error.code in {
                    "DEADLINE_EXCEEDED",
                    "UNAVAILABLE",
                    "colab_upstream_timeout",
                    "colab_runtime_creation_unconfirmed",
                    "colab_upstream_error",
                }:
                    uncertain_create = name == "create_runtime"
                    delay = next(reattachments, None)
                else:
                    raise
                if delay is None:
                    raise
                # In particular, keep the original executionId if a long call is still running.
                await sleep(delay)

    async def check_slot():
        active = _list_names(await retry("list_runtimes", {}))
        while courtesy_seconds is not None and len(active) >= 2:
            await wait_for_slot(courtesy_seconds)
            active = _list_names(await retry("list_runtimes", {}))
        return active

    async def create(name, args):
        while True:
            if not remaining_wait():
                raise ColabFailure("colab_accelerator_unavailable", "CUDA lease wait expired")
            try:
                # A lease can be created after the local caller is interrupted. Let the
                # allocation settle before the attempt's finalizer inventories owned leases.
                creation = asyncio.create_task(retry(name, args))
                try:
                    return await asyncio.shield(creation)
                except asyncio.CancelledError:
                    with suppress(ColabFailure):
                        await creation
                    raise
            except ColabFailure as error:
                if courtesy_seconds is None or error.code != "colab_runtime_limit_reached":
                    raise
                # The bridge only lists this run's leases. A shared-account rejection is authoritative too.
                print(f"Colab GPU slots occupied; retrying in {courtesy_seconds}s", flush=True)
                await wait_for_slot(courtesy_seconds)
                if await check_slot():
                    raise ColabFailure("colab_runtimes_active", "refusing to overwrite an existing lease") from error

    while True:
        if await check_slot():
            raise ColabFailure("colab_runtimes_active", "refusing to overwrite an existing lease")
        specs = eligible_specs(await retry("list_runtime_specs", {}))
        if allowed_specs is not None:
            specs = [spec for spec in specs if (spec["accelerator"], spec["shape"]) in allowed_specs]
        if not specs:
            raise ColabFailure("colab_accelerator_unavailable", "no requested spec is eligible")
        for position, spec in enumerate(specs):
            if position and fallback_pause_seconds:
                await wait_for_slot(fallback_pause_seconds)
            print(f"Requesting Colab {spec['accelerator']} {spec['shape']}", flush=True)
            receipt = await _run_attempt(
                workload, retry, spec, create=create, lease_minutes=LEASE_MINUTES, auto=True, sleep=sleep
            )
            if receipt is not None:
                return receipt | {"runtime_spec": spec, "lease_minutes": LEASE_MINUTES, "runtimes_after_cleanup": []}
            print(f"Colab allocation rejected: {spec['accelerator']} {spec['shape']}", flush=True)
        delay = courtesy_seconds if max_wait_seconds is not None and courtesy_seconds is not None else 180
        print(f"All eligible CUDA specs temporarily rejected; retrying in {delay}s", flush=True)
        await wait_for_slot(delay)


async def run_colab(pack, output):
    payload, binding, members = payload_for(pack)
    root = f"/tmp/work/bayn-alpha42-{payload.sha256}"
    result = bytearray()

    async def workload(execute):
        print(f"Uploading {len(payload.packed)} dev-equity bytes in {payload.chunk_count} chunks", flush=True)
        for index, chunk in enumerate(payload.chunks(), 1):
            await execute(chunk)
            if index % 10 == 0 or index == payload.chunk_count:
                print(f"Verified remote transfer: {index}/{payload.chunk_count} chunks", flush=True)
        response = await execute(launcher(payload, binding, members, root))
        started = json.loads(response["stdout"].strip().splitlines()[-1])
        if type(started.get("pid")) is not int or started["pid"] <= 0:
            raise ColabFailure("colab_receipt_invalid", "ALPHA-42 worker did not start")
        print(f"Started a single Colab CUDA study process (PID {started['pid']}); checking every 60s", flush=True)
        last_progress = None
        while True:
            await asyncio.sleep(60)
            response = await execute(STATUS_CELL)
            descriptor = json.loads(response["stdout"].strip().splitlines()[-1])
            code = descriptor["returncode"]
            if code == 0:
                break
            progress = descriptor["progress"]
            if code is not None:
                raise ColabFailure("colab_execution_failed", f"worker exited {code}: {progress}")
            if progress and last_progress != progress:
                print(progress, flush=True)
                last_progress = progress
        size = descriptor["bytes"]
        if type(size) is not int or not 0 < size <= 3 * 1024 * 1024:
            raise ColabFailure("colab_receipt_invalid", "ALPHA-42 result size")
        for start in range(0, size, PAGE_BYTES):
            page = await execute(
                "from base64 import b64encode\n"
                f"with open({root + '/result.zip'!r}, 'rb') as f:\n"
                f"    _ = f.seek({start})\n"
                f"    print(b64encode(f.read({PAGE_BYTES})).decode('ascii'))\n"
            )
            decoded = base64.b64decode(page["stdout"].strip(), validate=True)
            if len(decoded) != min(PAGE_BYTES, size - start):
                raise ColabFailure("colab_receipt_invalid", "ALPHA-42 readback page length")
            result.extend(decoded)
        if hashlib.sha256(result).hexdigest() != descriptor["sha256"]:
            raise ColabFailure("colab_receipt_invalid", "ALPHA-42 result checksum")
        return {
            "source_payload_sha256": payload.sha256,
            "result_sha256": descriptor["sha256"],
            "chunk_bytes": CHUNK_BYTES,
        }

    server = StdioServerParameters(command="/usr/local/bin/colab-mcp-bridge", env=dict(os.environ))
    failure, transport = None, None
    async with stdio_client(server) as (read, write), ClientSession(read, write) as client:

        async def call(name, args):
            try:
                response = await client.call_tool(name, args, read_timeout_seconds=timedelta(seconds=665))
            except McpError as error:
                raise _mcp_failure(error) from None
            value = response.structuredContent
            if value is None and len(response.content) == 1 and response.content[0].type == "text":
                message = response.content[0].text
                if response.isError:
                    raise ColabFailure(_colab_status(message))
                value = json.loads(message)
            if response.isError:
                raise ColabFailure(_colab_status(str(value)))
            if not isinstance(value, dict):
                raise ColabFailure("colab_tool_response_invalid")
            if name == "execute_code" and (error := value.get("executionError")):
                raise ColabFailure("colab_execution_failed", f"{error.get('name')}: {str(error.get('value'))[:350]}")
            return value

        loop, task = asyncio.get_running_loop(), asyncio.current_task()
        if task is None:
            raise RuntimeError("ALPHA-42 Colab calls require a scoped asyncio task")
        loop.add_signal_handler(signal.SIGTERM, task.cancel)
        try:
            await client.initialize()
            transport = await allocate(workload, call)
        except ColabFailure as error:
            failure = error
        except McpError as error:
            failure = _mcp_failure(error)
        except asyncio.CancelledError:
            failure = ColabFailure("colab_interrupted")
        finally:
            loop.remove_signal_handler(signal.SIGTERM)
    if failure:
        raise failure
    if transport is None:
        raise ColabFailure("colab_receipt_missing")

    with zipfile.ZipFile(io.BytesIO(result)) as archive:
        if sorted(archive.namelist()) != sorted(OUTPUTS):
            raise ValueError("unexpected ALPHA-42 result fields")
        files = {name: archive.read(name) for name in OUTPUTS}
    gpu = json.loads(files["gpu.json"])
    if (
        gpu["binding"] != binding
        or gpu["arms"] != list(LABELS)
        or gpu["seeds"] != list(SEEDS)
        or not gpu["cuda"]
        or not gpu["device"]
        or gpu["sealed_looks"] != 0
        or gpu["crypto_observations"] != 0
        or len(gpu["fold_activity"]) != 20
        or gpu["bootstrap"]["draws"] != 20_000
    ):
        raise ValueError("Colab result does not bind the full registered CUDA study")
    output.mkdir(mode=0o700)
    for name, data in files.items():
        (output / name).write_bytes(data)
    write_json(
        output / "transport.json",
        transport | {"files": {name: sha256_file(output / name) for name in OUTPUTS}},
    )
    return gpu["device"], gpu["workload_seconds"]


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--pack", type=Path, required=True)
    parser.add_argument("--output", type=Path, required=True)
    args = parser.parse_args()
    try:
        device, seconds = asyncio.run(run_colab(args.pack.resolve(), args.output.resolve()))
    except (ColabFailure, ValueError, OSError) as error:
        parser.exit(1, f"ALPHA-42: {error}\n")
    print(f"Completed registered ALPHA-42 on {device} in {seconds:.1f}s; owned Colab list is empty.")


if __name__ == "__main__":
    main()
