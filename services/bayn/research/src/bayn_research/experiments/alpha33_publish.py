"""Publish exact, content-addressed ALPHA-33 outputs to the private research prefixes."""

from __future__ import annotations

import argparse
import gzip
import hashlib
import json
import os
import subprocess
from pathlib import Path

from bayn_research.experiments.run_alpha33 import REGISTRATION, write_json
from bayn_research.playground.dev_pack import sha256_file
from bayn_research.playground.store import upload_receipt

_RESULT = "bayn-research-results/ALPHA-33"
_EXPERIMENT = "bayn-research-experiments/alpha33"
_UPLOAD = """
import { S3Client } from 'bun'
const [key, digest, contentType, allowExisting] = process.argv.slice(1)
const client = new S3Client({
  endpoint: Bun.env.AGENTS_ARTIFACTS_ENDPOINT,
  bucket: 'agents-artifacts',
  region: 'us-east-1',
})
const bytes = await Bun.stdin.arrayBuffer()
const request = (method, init) => fetch(client.presign(key, { method, expiresIn: 60 }), {
  ...init, method, redirect: 'error', decompress: false, signal: AbortSignal.timeout(25_000),
})
try {
  const put = await request('PUT', { headers: { 'If-None-Match': '*', 'Content-Type': contentType }, body: bytes })
  await put.body?.cancel()
  if (!put.ok && !(put.status === 412 && allowExisting === 'true')) throw new Error('PUT HTTP ' + put.status)
  const get = await request('GET')
  if (!get.ok || !get.body) throw new Error('GET HTTP ' + get.status)
  const hash = new Bun.CryptoHasher('sha256')
  let size = 0
  for await (const chunk of get.body) {
    size += chunk.byteLength
    if (size > bytes.byteLength) throw new Error('Readback length exceeded')
    hash.update(chunk)
  }
  if (size !== bytes.byteLength || hash.digest('hex') !== digest) throw new Error('Readback SHA-256 mismatch')
} catch (error) {
  const message = error instanceof Error ? error.message : ''
  // Failures from the transport may include a presigned URL.
  console.error(/^(PUT|GET) HTTP [0-9]{3}$|^Readback (length exceeded|SHA-256 mismatch)$/.test(message)
    ? message : 'Approved S3 transport failed')
  process.exitCode = 1
}
"""


def upload(data: bytes, prefix: str, label: str, content_type: str) -> dict:
    digest = hashlib.sha256(data).hexdigest()
    return put_verified(data, f"{prefix}/{digest}.{label}", content_type, allow_existing=True)


def put_verified(data: bytes, key: str, content_type: str, *, allow_existing: bool = False) -> dict:
    """Create an object conditionally, then verify its exact bytes on readback."""
    if not os.getenv("AGENTS_ARTIFACTS_ENDPOINT"):
        raise ValueError("configure the approved artifact endpoint")
    digest = hashlib.sha256(data).hexdigest()
    result = subprocess.run(
        ["bun", "--no-install", "-e", _UPLOAD, "--", key, digest, content_type, str(allow_existing).lower()],
        input=data,
        capture_output=True,
        check=False,
        timeout=60,
    )
    if result.returncode:
        raise RuntimeError(f"{key}: {result.stderr.decode().strip()}")
    return {"uri": f"s3://agents-artifacts/{key}", "sha256": digest, "bytes": len(data)}


def publish(directory: Path, *, allow_cpu_only: bool) -> dict:
    gpu_receipt, gpu_checkpoint = (directory / "gpu-receipt.json", directory / "gpu-checkpoint.npz")
    has_gpu = gpu_receipt.is_file() and gpu_checkpoint.is_file()
    if gpu_receipt.exists() != gpu_checkpoint.exists() or (not has_gpu and not allow_cpu_only):
        raise ValueError("both live GPU receipt and GPU checkpoint are required")
    if has_gpu:
        gpu = json.loads(gpu_receipt.read_bytes())
        if (
            gpu["runtimes_after_cleanup"] != []
            or gpu["checkpoint"]["sha256"] != sha256_file(gpu_checkpoint)
            or gpu["checkpoint"]["bytes"] != gpu_checkpoint.stat().st_size
        ):
            raise ValueError("GPU checkpoint or cleanup evidence disagrees with the live receipt")
    canonical = directory / "canonical.json"
    canonical_data = json.loads(canonical.read_bytes())
    prereg = json.loads(REGISTRATION.read_bytes())
    if (
        canonical_data["experiment_id"] != "ALPHA-33"
        or canonical_data["max_date"] != prereg["session_scope"]["last"]
        or canonical_data["preregistration"]["pack_sha256"] != prereg["data"]["pack_sha256"]
        or canonical_data["preregistration"]["strategy_sha256"] != prereg["strategy_sha256"]
        or not canonical_data["dev_gates"]["causality"]
    ):
        raise ValueError("publishing requires the verified canonical development result")
    source = {
        "canonical": {
            "uri": upload_receipt(canonical, "ALPHA-33"),
            "sha256": sha256_file(canonical),
            "bytes": canonical.stat().st_size,
        }
    }
    for name in ("recursive", "formal-summary"):
        source[name] = upload((directory / f"{name}.json").read_bytes(), _RESULT, f"{name}.json", "application/json")
    supplemental = {
        "registry": "registry.json",
        "recursive_input": "recursive-input.json",
        "shadow_control_input": "shadow-control-input.json",
        "shadow_control": "shadow-control.json",
        "shadow_plus_alpha33_input": "shadow-plus-alpha33-input.json",
        "shadow_plus_alpha33": "shadow-plus-alpha33.json",
        "shadow_overlap_input": "shadow-overlap-input.json",
    }
    bundle = json.dumps(
        {label: json.loads((directory / file).read_bytes()) for label, file in supplemental.items()},
        separators=(",", ":"),
        allow_nan=False,
    ).encode()
    source["formal-evidence"] = upload(
        gzip.compress(bundle, mtime=0), _EXPERIMENT, "formal-evidence.json.gz", "application/gzip"
    )
    cpu_reference = directory / "cpu-reference.json"
    source["cpu-reference"] = upload(cpu_reference.read_bytes(), _EXPERIMENT, "cpu-reference.json", "application/json")
    if has_gpu:
        source["gpu-receipt"] = upload(gpu_receipt.read_bytes(), _EXPERIMENT, "gpu-receipt.json", "application/json")
        source["gpu-checkpoint"] = upload(
            gpu_checkpoint.read_bytes(), _EXPERIMENT, "gpu-checkpoint.npz", "application/zip"
        )
    return {"source_commit": canonical_data["git_commit"], "live_gpu": has_gpu, "readbacks": source}


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("directory", type=Path)
    parser.add_argument("receipt", type=Path)
    parser.add_argument(
        "--cpu-evidence-only", action="store_true", help="publish partial evidence after denied GPU allocation"
    )
    args = parser.parse_args()
    write_json(args.receipt, publish(args.directory, allow_cpu_only=args.cpu_evidence_only))


if __name__ == "__main__":
    main()
