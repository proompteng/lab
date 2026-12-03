"""Prepare the ALPHA-41 packet or run its CUDA sweep on an owned, leased Colab GPU."""

from __future__ import annotations

import argparse
import asyncio
import base64
import hashlib
import io
import json
import os
import re
import signal
import subprocess
import zipfile
from datetime import timedelta
from pathlib import Path

from mcp import ClientSession, StdioServerParameters
from mcp.client.stdio import stdio_client
from mcp.shared.exceptions import McpError

from bayn_research.experiments.alpha41_spec import DRAWS, LABELS, PRIMARY, SEEDS, WARMUP, registration_bytes
from bayn_research.models.alpha41_panel import SESSIONS, prepare, read_panel
from bayn_research.playground.colab_runner import (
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

PACKAGE = Path(__file__).resolve().parents[1]
REMOTE_SRC = "services/bayn/research/src"
ACCELERATORS = (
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
LEASE = 60
PAGE_BYTES = 24 * 1024
OUTPUTS = ("sweep.json", "canonical.json", "paths.npz")
SOURCES = (
    "__init__.py",
    "data/dev_cube.py",
    "experiments/alpha35_eval.py",
    "experiments/alpha41_spec.py",
    "experiments/alpha41_worker.py",
    "experiments/layout.py",
    "research_paths.py",
    "experiments/ledger.py",
    "experiments/ontology_bridge.py",
    "experiments/store.py",
    "kernels/alpha35_cuda.py",
    "kernels/alpha41_cuda.py",
    "kernels/gpu_ops.py",
    "kernels/xbrl_factor_ops.py",
    "models/alpha35_inputs.py",
    "models/alpha41_edgar.py",
    "models/alpha41_panel.py",
    "models/edgar_pead.py",
    "models/sec_nlp_finbert_packet.py",
    "models/sec_nlp_lazy_prices.py",
    "playground/context.py",
    "playground/dev_pack.py",
    "playground/evaluate.py",
    "playground/store.py",
    "validation/cpcv.py",
    "validation/portfolio.py",
)


def bundle(inputs: Path, registration: Path):
    manifest = json.loads((inputs / "inputs.json").read_bytes())
    read_panel(inputs / "panel.npz", manifest["panel_sha256"])
    reg = registration.read_bytes()
    if json.loads(reg) != json.loads(registration_bytes()):
        raise ValueError("The executable ALPHA-41 protocol must match the checked-in preregistration")
    paths = [registration, Path(__file__), *(PACKAGE / name for name in SOURCES)]
    subprocess.run(["git", "diff", "--quiet", "HEAD", "--", *map(str, paths)], check=True)
    subprocess.run(
        ["git", "ls-files", "--error-unmatch", "--", *map(str, paths)], check=True, stdout=subprocess.DEVNULL
    )
    sources = {name: (PACKAGE / name).read_bytes() for name in SOURCES}
    digests = {name: hashlib.sha256(raw).hexdigest() for name, raw in sources.items()}
    manifest |= {
        "preregistration_sha256": hashlib.sha256(reg).hexdigest(),
        "source_commit": subprocess.check_output(["git", "rev-parse", "HEAD"], text=True).strip(),
        "source_sha256": hashlib.sha256(json.dumps(digests, sort_keys=True).encode()).hexdigest(),
        "source_files": digests,
    }
    members = {
        "panel.npz": (inputs / "panel.npz").read_bytes(),
        "preregistration.json": reg,
        "manifest.json": json.dumps(manifest, sort_keys=True).encode(),
        **{f"{REMOTE_SRC}/bayn_research/{name}": raw for name, raw in sources.items()},
    }
    handle = io.BytesIO()
    with zipfile.ZipFile(handle, "w") as zip_file:
        for name, raw in members.items():
            fmt = zipfile.ZIP_STORED if name == "panel.npz" else zipfile.ZIP_DEFLATED
            zip_file.writestr(zipfile.ZipInfo(name), raw, compress_type=fmt)
    raw = handle.getvalue()
    if CHUNK_BYTES != 180 * 1024 or len(raw) > 20 * 1024 * 1024:
        raise ValueError("ALPHA-41 packet exceeds 20 MiB or uses nonregistered chunks")
    packet = Payload(raw, hashlib.sha256(raw).hexdigest(), "2023-12-29", 1)
    return packet, manifest, tuple(members)


def _matches_accelerator(accelerator: str, device: str) -> bool:
    if accelerator == "G4":
        return "Blackwell" in device or "G4" in device
    return accelerator in device


def gpu_specs(value: dict) -> list[dict]:
    rows = value.get("runtimeSpecs")
    if not isinstance(rows, list) or not all(
        isinstance(row, dict) and isinstance(row.get("key"), dict) for row in rows
    ):
        raise ColabFailure("colab_runtime_specs_invalid")
    eligible = []
    seen: set[tuple[str, str]] = set()
    for row in rows:
        key = row["key"]
        if (
            row.get("eligible") is True
            and key.get("variant") == "VARIANT_GPU"
            and isinstance(key.get("accelerator"), str)
            and isinstance(key.get("shape"), str)
        ):
            pair = (key["accelerator"], key["shape"])
            if pair not in seen:
                seen.add(pair)
                eligible.append({"accelerator": pair[0], "shape": pair[1], "variant": "VARIANT_GPU"})
    return sorted(eligible, key=lambda spec: (_accelerator_rank(spec["accelerator"]), _shape_rank(spec["shape"])))


async def allocate(workload, call, *, sleep=asyncio.sleep, now=None) -> dict:
    loop = asyncio.get_running_loop()
    clock = now or loop.time
    pace = {"create_runtime": 30.5, "execute_code": 10.2}
    allowed = {}

    async def retry(name, args):
        throttled = iter((15, 30, 60))
        uncertain = iter((5, 15, 30, 60))
        kernel_start = iter((15, 30, 60))
        if name == "create_session":
            # Observe our new lease before opening its kernel. This lets the
            # gateway reconcile the reservation when a failed kernel is deleted.
            await retry("list_runtimes", {})
        while True:
            wait = allowed.get(name, 0) - clock()
            if wait > 0:
                await sleep(wait)
            if name in pace:
                allowed[name] = clock() + pace[name]
            try:
                return await call(name, args)
            except ColabFailure as exc:
                if name == "create_runtime" and exc.code == "colab_runtime_limit_reached":
                    raise ColabFailure("RESOURCE_EXHAUSTED", "scoped gateway runtime slots occupied") from exc
                if name == "create_session" and exc.code in {
                    "NOT_FOUND",
                    "colab_tool_error",
                    "colab_upstream_error",
                    "DEADLINE_EXCEEDED",
                    "UNAVAILABLE",
                }:
                    delay = next(kernel_start, None)
                    if delay is None:
                        raise ColabFailure("colab_session_provisioning_failed", str(exc)) from exc
                    print(
                        f"Colab session not ready ({exc.code}); retrying the same session id after {delay}s", flush=True
                    )
                elif exc.code == "RATE_LIMITED":
                    delay = next(throttled, None)
                elif name != "create_runtime" and exc.code in {
                    "DEADLINE_EXCEEDED",
                    "UNAVAILABLE",
                    "colab_upstream_error",
                    "colab_upstream_timeout",
                }:
                    # An ambiguous observation is not terminal. Reattach to the identical execution ID.
                    delay = next(uncertain, None)
                else:
                    raise
                if delay is None:
                    raise
                await sleep(delay)

    if _list_names(await retry("list_runtimes", {})):
        raise ColabFailure("colab_runtimes_active", "an earlier owned runtime must be reconciled before allocation")
    while True:
        eligible = gpu_specs(await retry("list_runtime_specs", {}))
        if not eligible:
            raise ColabFailure("colab_no_eligible_gpu_specs", "no eligible CUDA GPU shapes reported")
        for spec in eligible:
            print(f"Colab create: {spec['accelerator']}/{spec['shape']}", flush=True)
            try:
                result = await _run_attempt(
                    workload, retry, spec, create=retry, lease_minutes=LEASE, auto=True, sleep=sleep
                )
            except ColabFailure as exc:
                if exc.code != "colab_session_provisioning_failed":
                    raise
                # _run_attempt proved deletion and emptiness before it raised.
                print(f"Colab could not open an owned kernel: {exc}; trying the next registered GPU", flush=True)
                continue
            if result is not None:
                return result | {"runtime_spec": spec, "lease_minutes": LEASE, "runtimes_after_cleanup": []}
            print(f"Colab definitely rejected {spec['accelerator']}/{spec['shape']}; owned inventory empty", flush=True)
        print("All eligible GPU shapes rejected; retrying the same order after 150s", flush=True)
        await sleep(150)


async def through_bridge(workload) -> dict:
    bridge = StdioServerParameters(command="/usr/local/bin/colab-mcp-bridge", env=dict(os.environ))
    async with stdio_client(bridge) as (r, w), ClientSession(r, w) as client:
        await client.initialize()

        async def invoke(name, args):
            try:
                response = await client.call_tool(name, args, read_timeout_seconds=timedelta(seconds=335))
            except McpError as exc:
                raise _mcp_failure(exc) from None
            result = response.structuredContent
            if result is None and len(response.content) == 1 and response.content[0].type == "text":
                raw = response.content[0].text
                try:
                    result = json.loads(raw)
                except ValueError:
                    if response.isError:
                        if name == "create_session":
                            detail = re.sub(r"(?:https?://|Bearer\s+)[^\s,;]+", "[redacted]", raw, flags=re.I)
                            print(f"Colab create_session rejected: {' '.join(detail.split())[:500]}", flush=True)
                        raise ColabFailure(_colab_status(raw)) from None
            if response.isError:
                code = result.get("error", result) if isinstance(result, dict) else result
                raise ColabFailure(_colab_status(str(code)))
            if not isinstance(result, dict):
                raise ColabFailure("colab_response_invalid")
            if name == "execute_code" and result.get("executionError"):
                error = result["executionError"]
                print(f"Colab kernel: {error.get('name')}: {str(error.get('value', ''))[:600]}", flush=True)
            return result

        loop = asyncio.get_running_loop()
        task = asyncio.current_task()
        if task is None:
            raise RuntimeError("Colab lease must be managed by an owned task")
        loop.add_signal_handler(signal.SIGTERM, task.cancel)
        try:
            return await allocate(workload, invoke)
        finally:
            loop.remove_signal_handler(signal.SIGTERM)


_WORKER_SHIM = """
import hashlib, importlib.util, json, subprocess, sys, zipfile
from pathlib import Path

root = Path.cwd()
status = root / "status.json"
try:
    if importlib.util.find_spec("psycopg") is None:
        subprocess.run([sys.executable, "-m", "pip", "install", "--quiet", "psycopg[binary]==3.2.10"], check=True)
    from bayn_research.experiments.alpha41_worker import run
    run(root)
    with zipfile.ZipFile(root / "result.zip", "w", compression=zipfile.ZIP_DEFLATED) as archive:
        for name in ("sweep.json", "canonical.json", "paths.npz"):
            archive.write(root / name, name)
    raw = (root / "result.zip").read_bytes()
    payload = {"state": "done", "bytes": len(raw), "sha256": hashlib.sha256(raw).hexdigest()}
except BaseException as exc:
    import traceback
    traceback.print_exc()
    frames = traceback.extract_tb(exc.__traceback__)[-4:]
    stack = " > ".join(f"{Path(f.filename).name}:{f.lineno} {f.name}" for f in frames)
    payload = {"state": "error", "kind": type(exc).__name__, "detail": (f"{stack}: {exc}")[:900]}
tmp = status.with_suffix(".tmp")
tmp.write_text(json.dumps(payload))
tmp.replace(status)
"""


def launch(packet: Payload, root: str, members: tuple[str, ...]) -> str:
    return f"""
import hashlib, json, os, subprocess, sys
from pathlib import Path
from zipfile import ZipFile
alpha41_root = Path({root!r})
alpha41_root.mkdir(mode=0o700, parents=True)
payload = Path({packet.remote_path!r})
if hashlib.sha256(payload.read_bytes()).hexdigest() != {packet.sha256!r}:
    raise ValueError("ALPHA-41 packet failed SHA-256 verification")
with ZipFile(payload) as archive:
    if sorted(archive.namelist()) != {sorted(members)!r}:
        raise ValueError("Unexpected ALPHA-41 packet members")
    archive.extractall(alpha41_root)
payload.unlink()
(alpha41_root / "worker.py").write_text({_WORKER_SHIM!r})
with (alpha41_root / "worker.log").open("wb") as log:
    alpha41_worker = subprocess.Popen(
        [sys.executable, "-u", str(alpha41_root / "worker.py")],
        cwd=alpha41_root, start_new_session=True, stdin=subprocess.DEVNULL, stdout=log, stderr=subprocess.STDOUT,
        env=dict(os.environ, PYTHONPATH=str(alpha41_root / {REMOTE_SRC!r}),
                 OPENBLAS_NUM_THREADS="1", OMP_NUM_THREADS="1",
                 CUBLAS_WORKSPACE_CONFIG=":4096:8"),
    )
print(json.dumps({{"worker_pid": alpha41_worker.pid, "started": True}}))
"""


def status_code(root: str, pid: int) -> str:
    return f"""
import json, os
from pathlib import Path
root = Path({root!r})
status = root / "status.json"
if status.exists():
    print(status.read_text())
else:
    pid = {pid}
    proc = Path(f"/proc/{{pid}}/stat")
    try:
        running = proc.read_text().rsplit(")", 1)[1].split()[0] not in ("Z", "X")
    except FileNotFoundError:
        running = False
    if status.exists():
        print(status.read_text())
    else:
        with (root / "worker.log").open("rb") as log:
            log.seek(max(0, (root / "worker.log").stat().st_size - 1400))
            tail = log.read().decode("utf-8", "replace").splitlines()
        print(json.dumps({{"state": "running" if running else "missing", "milestone": tail[-1] if tail else ""}}))
"""


def accept_readback(raw: bytes, manifest: dict, transport: dict, directory: Path) -> dict:
    if transport["result_sha256"] != hashlib.sha256(raw).hexdigest() or transport["runtimes_after_cleanup"] != []:
        raise ColabFailure("colab_receipt_invalid", "ALPHA-41 result SHA-256 or scoped cleanup mismatch")
    with zipfile.ZipFile(io.BytesIO(raw)) as file:
        if sorted(file.namelist()) != sorted(OUTPUTS):
            raise ColabFailure("colab_receipt_invalid", "ALPHA-41 output members")
        info = json.loads(file.read("sweep.json"))
        canonical = json.loads(file.read("canonical.json"))
        paths = file.read("paths.npz")
    actual = info["compute"]
    checks = {
        "input_manifest": info["input_manifest"] == manifest,
        "arm_and_seed_roster": (info["arms"], info["primary"], info["seeds"]) == (list(LABELS), PRIMARY, list(SEEDS)),
        "calendar": (info["sessions"], info["warmup_sessions"], len(info["split_membership"]))
        == (SESSIONS, WARMUP, 20),
        "research_authority": (info["sealed_looks"], info["authority"]) == (0, "OBSERVE"),
        "bootstrap_draws": info["stationary_bootstrap"]["draws_per_cost"] == DRAWS,
        "complete_folds": all(entry["complete_folds"] for entry in info["cpcv"].values()),
        "cuda_without_fallback": bool(actual["cuda"]) and not actual["cpu_training_or_sweep_fallback"],
        "actual_accelerator": _matches_accelerator(transport["runtime_spec"]["accelerator"], actual["device"]),
        "canonical_pack": canonical["preregistration"]["pack_sha256"] == manifest["pack_sha256"],
        "canonical_sealed": not canonical["eligible_to_request_sealed"],
    }
    failed = [key for key, passed in checks.items() if not passed]
    if failed:
        raise ColabFailure("colab_receipt_invalid", f"readback does not match ALPHA-41 registration: {failed}")
    directory.mkdir(mode=0o700)
    info["transport"] = transport
    info["artifact_sha256"] = {"paths.npz": hashlib.sha256(paths).hexdigest()}
    (directory / "paths.npz").write_bytes(paths)
    for name, obj in [("sweep.json", info), ("canonical.json", canonical)]:
        (directory / name).write_text(json.dumps(obj, sort_keys=True, indent=2, allow_nan=False) + "\n")
    failed_arms = [
        label
        for label, entry in info["causality"]["by_arm"].items()
        if not entry["bitwise_equal_prefix"] or not entry["changed_tail"]
    ]
    failed_probes = [probe for probe in canonical["causality"] if not probe["bitwise_equal_prefix"]]
    shares_equal = info["causality"]["by_arm"][PRIMARY]["signed_share_prefix_equal"]
    if failed_arms or failed_probes or not shares_equal:
        raise ColabFailure(
            "colab_causality_failed",
            f"arms={failed_arms}, canonical_probes={len(failed_probes)}, shares={shares_equal}; "
            "SHA-256-verified diagnostic evidence retained without promotion",
        )
    return info["compute"] | {"transport": transport}


async def run_colab(inputs: Path, registration: Path, output: Path) -> dict:
    packet, manifest, members = bundle(inputs, registration)
    root = f"/tmp/work/alpha41-{packet.sha256[:24]}"
    raw = bytearray()

    async def workload(execute):
        print(f"Uploading {len(packet.packed)} equity-only bytes in {packet.chunk_count} 180 KiB chunks", flush=True)
        for i, code in enumerate(packet.chunks(), start=1):
            await execute(code)
            if i % 12 == 0:
                print(f"Equity packet: {i}/{packet.chunk_count} chunks", flush=True)
        start = json.loads((await execute(launch(packet, root, members)))["stdout"])
        pid = start["worker_pid"]
        if type(pid) is not int or pid <= 1 or start["started"] is not True:
            raise ColabFailure("colab_worker_start_unconfirmed")
        print("Owned Colab CUDA worker started; observing once per minute", flush=True)
        milestone = None
        while True:
            await asyncio.sleep(60)
            response = json.loads((await execute(status_code(root, pid)))["stdout"])
            if response["state"] == "done":
                break
            if response["state"] != "running":
                detail = response.get("detail", response.get("milestone", ""))
                raise ColabFailure("colab_worker_" + response["state"], str(detail)[:1000])
            if response["milestone"] != milestone:
                milestone = response["milestone"]
                print(f"Colab: {milestone}", flush=True)
        size = response["bytes"]
        if type(size) is not int or not 0 < size <= 4 * 1024 * 1024:
            raise ColabFailure("colab_receipt_invalid", "invalid ALPHA-41 readback size")
        for offset in range(0, size, PAGE_BYTES):
            page = await execute(
                "from base64 import b64encode\n"
                f"with open({root + '/result.zip'!r}, 'rb') as f:\n"
                f"    _ = f.seek({offset})\n"
                f"    print(b64encode(f.read({PAGE_BYTES})).decode('ascii'))\n"
            )
            decoded = base64.b64decode(page["stdout"].strip(), validate=True)
            if len(decoded) != min(PAGE_BYTES, size - offset):
                raise ColabFailure("colab_receipt_invalid", "short ALPHA-41 readback page")
            raw.extend(decoded)
        if hashlib.sha256(raw).hexdigest() != response["sha256"]:
            raise ColabFailure("colab_receipt_invalid", "ALPHA-41 result SHA-256 mismatch")
        return {"result_sha256": response["sha256"], "result_bytes": size}

    receipt = (await through_bridge(workload)) | {
        "packet_sha256": packet.sha256,
        "chunk_bytes": CHUNK_BYTES,
        "upload_chunks": packet.chunk_count,
        "worker_heartbeat_seconds": 60,
    }
    return accept_readback(bytes(raw), manifest, receipt, output)


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    sp = parser.add_subparsers(dest="command", required=True)
    prep = sp.add_parser("prepare")
    for name in ("pack", "sectors", "sec", "output"):
        prep.add_argument(name, type=Path)
    gpu = sp.add_parser("gpu")
    for name in ("inputs", "preregistration", "output"):
        gpu.add_argument(name, type=Path)
    args = parser.parse_args()
    if args.command == "prepare":
        result = prepare(args.pack, args.sectors, args.sec, args.output)
    else:
        result = asyncio.run(run_colab(args.inputs, args.preregistration.resolve(), args.output))
    print(json.dumps(result, sort_keys=True, indent=2, allow_nan=False), flush=True)


if __name__ == "__main__":
    main()
