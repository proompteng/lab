"""Materialize the verified legacy Bayn research archive in private scratch space."""

from __future__ import annotations

import argparse
import hashlib
import io
import json
import os
import shutil
import subprocess
from pathlib import Path, PurePosixPath
from tempfile import TemporaryDirectory
from zipfile import ZipFile

from bayn_research.experiments.layout import (
    ARCHIVE_POINTER,
    ARCHIVED_RESEARCH_PATH,
    EXPERIMENTS_DIR,
    require_private_directory,
)

_FETCH = """
import { S3Client } from "bun"
const [key, limitText] = process.argv.slice(1)
const limit = Number(limitText)
try {
  const client = new S3Client({
    endpoint: Bun.env.AGENTS_ARTIFACTS_ENDPOINT,
    accessKeyId: Bun.env.AGENTS_ARTIFACTS_ACCESS_KEY_ID ?? Bun.env.AWS_ACCESS_KEY_ID,
    secretAccessKey: Bun.env.AGENTS_ARTIFACTS_SECRET_ACCESS_KEY ?? Bun.env.AWS_SECRET_ACCESS_KEY,
    bucket: "agents-artifacts",
    region: "us-east-1",
  })
  const result = await fetch(client.presign(key), {redirect:"error", signal:AbortSignal.timeout(25000)})
  if (!result.ok || !result.body) throw Error()
  let size = 0
  for await (const chunk of result.body) {
    size += chunk.byteLength
    if (size > limit) throw Error()
    await Bun.write(Bun.stdout, chunk)
  }
  if (size !== limit) throw Error()
} catch {
  console.error("Private experiment archive download failed")
  process.exit(1)
}
"""


def fetch(destination: Path, pointer: dict) -> None:
    if not os.getenv("AGENTS_ARTIFACTS_ENDPOINT"):
        raise ValueError("Use the existing artifact-store connection or supply a downloaded ZIP with --archive")
    prefix = "s3://agents-artifacts/bayn-research-results/legacy-archive/"
    expected_uri = prefix + f"{pointer['sha256']}.zip"
    if pointer["uri"] != expected_uri:
        raise ValueError("Unexpected private experiment archive URI")
    with TemporaryDirectory(prefix="bayn-artifact-download-") as directory:
        downloaded = Path(directory) / "archive.zip"
        with downloaded.open("xb") as stream:
            subprocess.run(
                [
                    "bun",
                    "--no-install",
                    "-e",
                    _FETCH,
                    "--",
                    expected_uri.split("/", 3)[3],
                    str(pointer["archiveBytes"]),
                ],
                stdout=stream,
                check=True,
                timeout=35,
            )
        materialize(downloaded, destination, pointer)


def verify_archive_tree(path: Path, pointer: dict) -> None:
    members = {
        (ARCHIVED_RESEARCH_PATH / member.relative_to(path)).as_posix(): hashlib.sha256(member.read_bytes()).hexdigest()
        for member in path.rglob("*")
        if member.is_file()
    }
    serialized = json.dumps(members, sort_keys=True, separators=(",", ":")).encode()
    if len(members) != pointer["files"] or hashlib.sha256(serialized).hexdigest() != pointer["membersSha256"]:
        raise ValueError("Experiment archive members differ from the pinned inventory")


def materialize(archive: Path, destination: Path, pointer: dict) -> None:
    destination = destination.resolve()
    require_private_directory(destination)
    if destination.exists():
        raise FileExistsError(f"Choose a new private destination: {destination}")
    with archive.open("rb") as stream:
        wire = stream.read(pointer["archiveBytes"] + 1)
    if len(wire) != pointer["archiveBytes"] or hashlib.sha256(wire).hexdigest() != pointer["sha256"]:
        raise ValueError("Experiment archive SHA-256 or length differs")
    prefix = PurePosixPath(ARCHIVED_RESEARCH_PATH.as_posix())
    destination.parent.mkdir(parents=True, exist_ok=True)
    with TemporaryDirectory(prefix=".bayn-experiment-archive-", dir=destination.parent) as staging:
        extracted = Path(staging) / "experiments"
        extracted.mkdir()
        with ZipFile(io.BytesIO(wire)) as bundle:
            for member in bundle.infolist():
                if member.is_dir():
                    continue
                relative = PurePosixPath(member.filename).relative_to(prefix)
                if relative == PurePosixPath(".") or ".." in relative.parts:
                    raise ValueError("Experiment archive member escapes the archive root")
                output = extracted.joinpath(*relative.parts)
                output.parent.mkdir(parents=True, exist_ok=True)
                with bundle.open(member) as source, output.open("xb") as target:
                    shutil.copyfileobj(source, target)
        verify_archive_tree(extracted, pointer)
        extracted.rename(destination)


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--destination", type=Path, default=EXPERIMENTS_DIR)
    mode = parser.add_mutually_exclusive_group(required=True)
    mode.add_argument("--archive", type=Path, help="ZIP downloaded from the private archive URI")
    mode.add_argument("--fetch", action="store_true", help="download through the existing artifact-store connection")
    mode.add_argument("--verify-tree", action="store_true", help="verify bytes of an already materialized archive")
    args = parser.parse_args()
    pointer = json.loads(ARCHIVE_POINTER.read_bytes())
    if args.verify_tree:
        verify_archive_tree(args.destination, pointer)
    elif args.fetch:
        fetch(args.destination, pointer)
    else:
        materialize(args.archive, args.destination, pointer)


if __name__ == "__main__":
    main()
