"""Prepare dev-only ALPHA-44 inputs and run one detached Colab CUDA workload."""

from __future__ import annotations

import argparse
import asyncio
import base64
import hashlib
import io
import json
import os
import signal
import subprocess
import zipfile
from datetime import timedelta
from pathlib import Path

from mcp import ClientSession, StdioServerParameters
from mcp.client.stdio import stdio_client
from mcp.shared.exceptions import McpError

from bayn_research.data.alpha34_equities import DEV_END
from bayn_research.data.alpha44 import fetch_facts, load_panel, prepare
from bayn_research.experiments.alpha42_eval import write_json
from bayn_research.experiments.alpha44_protocol import LABELS, PRIMARY, WARMUP, registration
from bayn_research.experiments.run_alpha42 import LEASE_MINUTES, PAGE_BYTES, STATUS_CELL, allocate, source_commit
from bayn_research.playground.colab_runner import CHUNK_BYTES, ColabFailure, Payload, _colab_status, _mcp_failure
from bayn_research.playground.dev_pack import ROOT, open_pack, sha256_file

PACKAGE = Path(__file__).resolve().parents[1]
SRC = "services/bayn/research/src"
REGISTRATION = ROOT / "experiments" / "preregistrations" / "alpha44.json"
SOURCES = (
    "data/alpha34_equities.py",
    "data/alpha44.py",
    "data/dev_cube.py",
    "experiments/alpha44_protocol.py",
    "experiments/alpha44_worker.py",
    "experiments/ledger.py",
    "experiments/ontology_bridge.py",
    "experiments/store.py",
    "kernels/gpu_ops.py",
    "kernels/opening_batch.py",
    "kernels/xbrl_factor_ops.py",
    "models/alpha42_features.py",
    "models/alpha44_book.py",
    "models/edgar_pead.py",
    "models/sec_nlp_lazy_prices.py",
    "playground/cli.py",
    "playground/context.py",
    "playground/demo.py",
    "playground/dev_pack.py",
    "playground/evaluate.py",
    "playground/store.py",
    "validation/cpcv.py",
    "validation/portfolio.py",
)
OUTPUTS = ("canonical.json", "gpu.json", "phases.npz")
WORK = "/tmp/work"
STATUS = STATUS_CELL.replace("alpha42_worker", "alpha44_worker")


def prepare_inputs(pack_path: Path, facts: Path, output: Path) -> dict:
    import pyarrow as pa
    import pyarrow.compute as pc
    import pyarrow.parquet as pq

    binding = prepare(pack_path, facts, output)
    pack = open_pack(pack_path, binding["pack_sha256"])
    panel = load_panel(output / "panel.npz", binding["panel_sha256"])
    sessions = set(panel.dates[WARMUP:])
    # The archive CLI requires a Parquet calendar check even for daily-only evaluation.
    # Project one actual AAPL timestamp; no intraday prices or unregistered ticker enter the bundle.
    with pq.ParquetFile(pack.path / "intraday.parquet") as tape:
        for batch in tape.iter_batches(columns=["symbol", "timestamp"]):
            rows = batch.filter(pc.equal(batch.column("symbol"), "AAPL")).select(["timestamp"])
            matches = [i for i, date in enumerate(rows.column(0).to_pylist()) if date[:10] in sessions]
            if matches:
                witness = output / "calendar.parquet"
                pq.write_table(pa.Table.from_batches([rows.slice(matches[0], 1)]), witness)
                break
        else:
            raise ValueError("no registered RTH timestamp in the review calendar")
    binding["calendar_sha256"] = sha256_file(witness)
    write_json(output / "inputs.json", binding)
    return binding


def bundle(directory: Path) -> tuple[Payload, dict, list[str]]:
    binding = json.loads((directory / "inputs.json").read_bytes())
    load_panel(directory / "panel.npz", binding["panel_sha256"])
    if sha256_file(directory / "calendar.parquet") != binding["calendar_sha256"]:
        raise ValueError("calendar witness changed after preparation")
    reg = REGISTRATION.read_bytes()
    if json.loads(reg) != registration():
        raise ValueError("checked-in preregistration differs from the executable ALPHA-44 protocol")
    commit = source_commit([Path(__file__), REGISTRATION, *(PACKAGE / name for name in SOURCES)])
    members = {
        "panel.npz": (directory / "panel.npz").read_bytes(),
        "calendar.parquet": (directory / "calendar.parquet").read_bytes(),
        "preregistration.json": reg,
        "source.commit": subprocess.check_output(["git", "cat-file", "commit", commit], cwd=ROOT),
    }
    source_digest = hashlib.sha256()
    for source in SOURCES:
        name = f"{SRC}/bayn_research/{source}"
        raw = (PACKAGE / source).read_bytes()
        source_digest.update(name.encode() + b"\0" + hashlib.sha256(raw).digest())
        members[name] = raw
    result = io.BytesIO()
    with zipfile.ZipFile(result, "w") as archive:
        for name, raw in members.items():
            archive.writestr(zipfile.ZipInfo(name), raw, zipfile.ZIP_DEFLATED)
    payload = result.getvalue()
    if CHUNK_BYTES != 180 * 1024 or len(payload) > 12 * 1024 * 1024:
        raise ValueError("ALPHA-44 requires bounded 180 KiB development transfers")
    binding.update(
        {
            "source_commit": commit,
            "source_bundle_sha256": source_digest.hexdigest(),
            "preregistration_sha256": hashlib.sha256(reg).hexdigest(),
        }
    )
    return Payload(payload, hashlib.sha256(payload).hexdigest(), DEV_END, 1), binding, list(members)


def worker_entry(binding: dict) -> str:
    return f"""\
import os, subprocess, sys, zipfile
from importlib.util import find_spec
from pathlib import Path
root = Path({WORK!r})
if find_spec("psycopg") is None:
    subprocess.run([sys.executable, "-m", "pip", "install", "-q", "psycopg[binary]==3.2.12"], check=True)
os.environ["CUBLAS_WORKSPACE_CONFIG"] = ":4096:8"
sys.path.insert(0, str(root / {SRC!r}))
from bayn_research.experiments.alpha44_worker import run
run(root, {binding!r})
with zipfile.ZipFile(root / "result.zip", "w", compression=zipfile.ZIP_DEFLATED) as archive:
    for name in {OUTPUTS!r}:
        archive.write(root / name, name)
"""


def launcher(payload: Payload, binding: dict, members: list[str]) -> str:
    return f"""\
import hashlib, json, subprocess, sys, zipfile
from pathlib import Path
study_root = Path({WORK!r})
raw = Path({payload.remote_path!r})
with raw.open("rb") as stream:
    if hashlib.file_digest(stream, "sha256").hexdigest() != {payload.sha256!r}:
        raise ValueError("ALPHA-44 payload checksum mismatch")
study_root.mkdir(mode=0o700, exist_ok=True, parents=True)
if "alpha44_worker" not in globals():
    with zipfile.ZipFile(raw) as archive:
        if sorted(archive.namelist()) != {sorted(members)!r}:
            raise ValueError("unregistered ALPHA-44 bundle member")
        archive.extractall(study_root)
    entry = study_root / "worker.py"
    entry.write_text({worker_entry(binding)!r}, encoding="utf-8")
    with (study_root / "progress.log").open("wb") as log:
        alpha44_worker = subprocess.Popen(
            [sys.executable, "-u", str(entry)], cwd=study_root, stdout=log, stderr=subprocess.STDOUT,
            start_new_session=True,
        )
print(json.dumps({{"pid": alpha44_worker.pid}}))
"""


async def run_colab(directory: Path, output: Path) -> dict:
    if output.exists():
        raise ValueError("ALPHA-44 output already exists")
    payload, binding, members = bundle(directory)
    raw = bytearray()

    async def work(execute):
        for i, cell in enumerate(payload.chunks(), start=1):
            await execute(cell)
            if i % 6 == 0 or i == payload.chunk_count:
                print(f"Uploaded {i}/{payload.chunk_count} verified dev chunks", flush=True)
        result = await execute(launcher(payload, binding, members))
        pid = json.loads(result["stdout"])["pid"]
        if type(pid) is not int or pid <= 0:
            raise ColabFailure("colab_receipt_invalid", "detached worker PID")
        print(f"Detached Colab worker PID {pid}; polling at 60s", flush=True)
        previous = None
        while True:
            await asyncio.sleep(60)
            result = json.loads((await execute(STATUS))["stdout"])
            if result["returncode"] == 0:
                break
            progress = result["progress"]
            if result["returncode"] is not None:
                raise ColabFailure("colab_execution_failed", f"worker exited {result['returncode']}: {progress}")
            if previous != progress:
                print(progress, flush=True)
                previous = progress
        size = result["bytes"]
        if type(size) is not int or not 0 < size <= 4 * 1024 * 1024:
            raise ColabFailure("colab_receipt_invalid", "result ZIP size")
        for position in range(0, size, PAGE_BYTES):
            reply = await execute(
                "from base64 import b64encode\n"
                "with (study_root / 'result.zip').open('rb') as f:\n"
                f"    _ = f.seek({position})\n"
                f"    print(b64encode(f.read({PAGE_BYTES})).decode('ascii'))\n"
            )
            page = base64.b64decode(reply["stdout"].strip(), validate=True)
            if len(page) != min(PAGE_BYTES, size - position):
                raise ColabFailure("colab_receipt_invalid", "readback page length")
            raw.extend(page)
        if hashlib.sha256(raw).hexdigest() != result["sha256"]:
            raise ColabFailure("colab_receipt_invalid", "readback SHA-256")
        return {"payload_sha256": payload.sha256, "result_sha256": result["sha256"], "chunk_bytes": CHUNK_BYTES}

    server = StdioServerParameters(command="/usr/local/bin/colab-mcp-bridge", env=dict(os.environ))
    receipt, failure = None, None
    async with stdio_client(server) as (source, sink), ClientSession(source, sink) as client:

        async def call(name, args):
            try:
                response = await client.call_tool(name, args, read_timeout_seconds=timedelta(seconds=665))
            except McpError as error:
                raise _mcp_failure(error) from None
            data = response.structuredContent
            if response.isError:
                raise ColabFailure(_colab_status(str(data or response.content)))
            if data is None and len(response.content) == 1 and response.content[0].type == "text":
                data = json.loads(response.content[0].text)
            if not isinstance(data, dict):
                raise ColabFailure("colab_tool_response_invalid")
            if name == "execute_code" and (error := data.get("executionError")):
                raise ColabFailure("colab_execution_failed", f"{error.get('name')}: {error.get('value')}")
            return data

        loop, task = asyncio.get_running_loop(), asyncio.current_task()
        if task is None:
            raise RuntimeError("Colab transport has no owning task")
        loop.add_signal_handler(signal.SIGTERM, task.cancel)
        try:
            await client.initialize()
            receipt = await allocate(work, call, courtesy_seconds=150)
        except ColabFailure as exc:
            failure = exc
        except asyncio.CancelledError:
            failure = ColabFailure("colab_interrupted")
        finally:
            loop.remove_signal_handler(signal.SIGTERM)
    if failure:
        raise failure
    if receipt is None:
        raise ColabFailure("colab_receipt_missing")
    return accept_readback(raw, {"binding": binding, "payload_sha256": payload.sha256}, receipt, output)


def accept_readback(raw, manifest: dict, receipt: dict, output: Path) -> dict:
    """Admit exact bytes after either scoped bridge or connected Colab MCP cleanup."""
    if (
        not 0 < len(raw) <= 4 * 1024 * 1024
        or hashlib.sha256(raw).hexdigest() != receipt["result_sha256"]
        or receipt["payload_sha256"] != manifest["payload_sha256"]
        or receipt["chunk_bytes"] != CHUNK_BYTES
        or receipt["lease_minutes"] != LEASE_MINUTES
        or receipt["runtimes_after_cleanup"] != []
    ):
        raise ValueError("ALPHA-44 readback checksum, lease or cleanup mismatch")
    binding = manifest["binding"]
    with zipfile.ZipFile(io.BytesIO(raw)) as archive:
        if (
            sorted(archive.namelist()) != sorted(OUTPUTS)
            or sum(member.file_size for member in archive.infolist()) > 4 * 1024 * 1024
        ):
            raise ValueError("unexpected ALPHA-44 output members")
        files = {name: archive.read(name) for name in OUTPUTS}
    gpu = json.loads(files["gpu.json"])
    if (
        gpu["binding"] != binding
        or gpu["primary"] != PRIMARY.label
        or gpu["arms"] != list(LABELS)
        or gpu["authority_state"] != "OBSERVE"
        or gpu["sealed_looks"] != 0
        or gpu["crypto_observations"] != 0
        or not gpu["cuda"]
        or not gpu["device"]
    ):
        raise ValueError("Colab receipt did not bind the registered CUDA study")
    output.mkdir(mode=0o700)
    for name, content in files.items():
        (output / name).write_bytes(content)
    write_json(
        output / "transport.json",
        receipt
        | {
            "files": {name: sha256_file(output / name) for name in OUTPUTS},
        },
    )
    return {"device": gpu["device"], "seconds": gpu["workload_seconds"], **receipt}


def emit(directory: Path, output: Path) -> dict:
    payload, binding, members = bundle(directory)
    output.mkdir(mode=0o700)
    for i, cell in enumerate(payload.chunks()):
        (output / f"chunk-{i:03d}.py").write_text(cell, encoding="ascii")
    (output / "launcher.py").write_text(launcher(payload, binding, members), encoding="ascii")
    (output / "status.py").write_text(STATUS, encoding="ascii")
    manifest = {"chunks": payload.chunk_count, "payload_sha256": payload.sha256, "binding": binding}
    write_json(output / "manifest.json", manifest)
    return manifest


def accept_manual(emitted: Path, result: Path, transport: Path, output: Path) -> dict:
    return accept_readback(
        result.read_bytes(),
        json.loads((emitted / "manifest.json").read_bytes()),
        json.loads(transport.read_bytes()),
        output,
    )


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    subs = parser.add_subparsers(dest="command", required=True)
    commands = {
        "fetch-facts": (("directory",), fetch_facts),
        "prepare": (("pack", "facts", "output"), prepare_inputs),
        "gpu": (("inputs", "output"), lambda *args: asyncio.run(run_colab(*args))),
        "emit": (("inputs", "output"), emit),
        "accept": (("emitted", "result", "transport", "output"), accept_manual),
    }
    for name, (fields, _) in commands.items():
        cmd = subs.add_parser(name)
        for field in fields:
            cmd.add_argument(field, type=lambda value: Path(value).resolve())
    args = parser.parse_args()
    fields, run = commands[args.command]
    try:
        result = run(*(getattr(args, field) for field in fields))
    except asyncio.CancelledError:
        parser.exit(1, "ALPHA-44: interrupted\n")
    except (ColabFailure, ValueError, OSError) as error:
        parser.exit(1, f"ALPHA-44: {error}\n")
    if result is not None:
        print(json.dumps(result, indent=2, allow_nan=False))


if __name__ == "__main__":
    main()
