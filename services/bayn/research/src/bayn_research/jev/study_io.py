"""Bind a Jev research result to the bytes parsed and the file actually saved."""

from __future__ import annotations

import hashlib
from collections.abc import Iterable
from pathlib import Path
from tempfile import NamedTemporaryFile


def read_evidence(path: Path, expected_sha256: str | None) -> tuple[bytes, str]:
    payload = path.read_bytes()
    digest = hashlib.sha256(payload).hexdigest()
    if expected_sha256 is not None and digest != expected_sha256:
        raise ValueError(f"SHA-256 mismatch for {path}")
    return payload, digest


def write_verified(path: Path, payload: bytes, *, inputs: Iterable[Path | None]) -> str:
    destination = path.resolve()
    if any(p is not None and p.resolve() == destination for p in inputs):
        raise ValueError("report output must be distinct from every input")
    path.parent.mkdir(parents=True, exist_ok=True)
    with NamedTemporaryFile(dir=path.parent, delete=False) as stream:
        staged = Path(stream.name)
        try:
            stream.write(payload)
            stream.close()
            staged.replace(path)
        finally:
            staged.unlink(missing_ok=True)
    digest = hashlib.sha256(payload).hexdigest()
    if hashlib.sha256(path.read_bytes()).hexdigest() != digest:
        raise OSError(f"SHA-256 readback mismatch for {path}")
    return digest
