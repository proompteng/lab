"""Deterministic, fail-closed compressed (`lzma` + `base85`) dev-only tensor packer.

Designed for single-call Colab MCP transfers without hitting tool payload limits while
enforcing the canonical `max_date <= 2023-12-29` sealed-holdout barrier on BOTH pack
and unpack.
"""

from __future__ import annotations

import base64
import hashlib
import json
import lzma
import struct
from collections.abc import Mapping, Sequence
from dataclasses import dataclass
from typing import Any

import numpy as np

from bayn_research.data.dev_cube import (
    CANONICAL_DEV_CUTOFF,
    CANONICAL_HOLDOUT_START,
    CubeIntegrityError,
    assert_not_holdout,
)

SCHEMA_VERSION_PACK = "bayn.dev-tensor-pack.v1"
_MAGIC = b"BYNPK1\x00\x00"


@dataclass(frozen=True)
class PackedDevTensors:
    """Verified, unpacked dev-only tensor bundle."""

    schema_version: str
    dev_cutoff: str
    dates: tuple[str, ...]
    symbols: tuple[str, ...]
    tensors: dict[str, np.ndarray]
    metadata: dict[str, Any]
    sha256: str


def _validate_dev_dates(dates: Sequence[str], dev_cutoff: str) -> tuple[str, ...]:
    if not dates:
        raise CubeIntegrityError("dates must be non-empty")
    normalized: list[str] = []
    prev: str | None = None
    for raw in dates:
        assert_not_holdout(
            raw,
            dev_cutoff=dev_cutoff,
            excluded_holdout_start=CANONICAL_HOLDOUT_START,
            label="pack date",
        )
        if prev is not None and raw <= prev:
            raise CubeIntegrityError(f"dates must be strictly increasing; found {raw!r} after {prev!r}")
        normalized.append(raw)
        prev = raw
    return tuple(normalized)


def pack_dev_tensors(
    dates: Sequence[str],
    symbols: Sequence[str],
    tensors: Mapping[str, np.ndarray],
    *,
    dev_cutoff: str = CANONICAL_DEV_CUTOFF,
    metadata: Mapping[str, Any] | None = None,
    preset: int = 6,
) -> str:
    """Validate dev-only dates and deterministically pack arrays to an `lzma` + `base85` ASCII string.

    Refuses any date exceeding `dev_cutoff` or entering the canonical sealed holdout (`>= 2024-01-02`).
    """
    assert_not_holdout(
        dev_cutoff,
        dev_cutoff=CANONICAL_DEV_CUTOFF,
        excluded_holdout_start=CANONICAL_HOLDOUT_START,
        label="pack dev_cutoff",
    )
    clean_dates = _validate_dev_dates(dates, dev_cutoff)
    clean_symbols = tuple(str(s) for s in symbols)
    if not tensors:
        raise CubeIntegrityError("tensors mapping must be non-empty")

    tensor_specs: list[dict[str, Any]] = []
    payload_chunks: list[bytes] = []
    for name in sorted(tensors.keys()):
        if not isinstance(name, str) or not name.strip():
            raise CubeIntegrityError(f"Tensor name must be a non-empty string, got {name!r}")
        arr = np.ascontiguousarray(tensors[name])
        if arr.dtype == object or arr.dtype.hasobject:
            raise CubeIntegrityError(f"Object dtype is not allowed in packed tensor {name!r}")
        raw_bytes = arr.tobytes(order="C")
        tensor_specs.append(
            {
                "name": name,
                "dtype": arr.dtype.str,
                "shape": list(arr.shape),
                "nbytes": len(raw_bytes),
            }
        )
        payload_chunks.append(raw_bytes)

    body = b"".join(payload_chunks)
    body_sha256 = hashlib.sha256(body).hexdigest()
    header_obj: dict[str, Any] = {
        "schemaVersion": SCHEMA_VERSION_PACK,
        "devCutoff": dev_cutoff,
        "dates": list(clean_dates),
        "symbols": list(clean_symbols),
        "tensors": tensor_specs,
        "metadata": dict(metadata) if metadata is not None else {},
        "bodySha256": body_sha256,
    }
    header_bytes = json.dumps(
        header_obj,
        sort_keys=True,
        separators=(",", ":"),
        allow_nan=False,
        ensure_ascii=True,
    ).encode("utf-8")

    frame = _MAGIC + struct.pack("<I", len(header_bytes)) + header_bytes + body
    compressed = lzma.compress(frame, format=lzma.FORMAT_XZ, check=lzma.CHECK_SHA256, preset=preset)
    return base64.b85encode(compressed).decode("ascii")


def unpack_dev_tensors(
    encoded: str,
    *,
    dev_cutoff: str = CANONICAL_DEV_CUTOFF,
) -> PackedDevTensors:
    """Decode, integrity-verify, and holdout-check a packed dev-only tensor payload."""
    assert_not_holdout(
        dev_cutoff,
        dev_cutoff=CANONICAL_DEV_CUTOFF,
        excluded_holdout_start=CANONICAL_HOLDOUT_START,
        label="unpack dev_cutoff",
    )
    if not isinstance(encoded, str) or not encoded.strip():
        raise CubeIntegrityError("Packed payload must be a non-empty base85 string")

    try:
        compressed = base64.b85decode(encoded.strip().encode("ascii"))
        frame = lzma.decompress(compressed)
    except Exception as exc:
        raise CubeIntegrityError("Failed to decode base85/lzma packed tensor payload") from exc

    if len(frame) < len(_MAGIC) + 4 or frame[: len(_MAGIC)] != _MAGIC:
        raise CubeIntegrityError("Invalid packed tensor magic header")

    header_len = struct.unpack("<I", frame[len(_MAGIC) : len(_MAGIC) + 4])[0]
    header_start = len(_MAGIC) + 4
    header_end = header_start + header_len
    if header_end > len(frame):
        raise CubeIntegrityError("Truncated packed tensor header")

    try:
        header = json.loads(frame[header_start:header_end].decode("utf-8"))
    except (UnicodeDecodeError, json.JSONDecodeError) as exc:
        raise CubeIntegrityError("Malformed JSON header in packed tensor payload") from exc

    if not isinstance(header, dict) or header.get("schemaVersion") != SCHEMA_VERSION_PACK:
        got_ver = header.get("schemaVersion") if isinstance(header, dict) else None
        raise CubeIntegrityError(f"Unsupported packed tensor schemaVersion: {got_ver!r}")

    packed_cutoff = header.get("devCutoff")
    if not isinstance(packed_cutoff, str):
        raise CubeIntegrityError("Missing devCutoff in packed tensor header")
    assert_not_holdout(
        packed_cutoff,
        dev_cutoff=dev_cutoff,
        excluded_holdout_start=CANONICAL_HOLDOUT_START,
        label="packed devCutoff",
    )

    raw_dates = header.get("dates")
    if not isinstance(raw_dates, list) or not all(isinstance(d, str) for d in raw_dates):
        raise CubeIntegrityError("Invalid dates list in packed tensor header")
    clean_dates = _validate_dev_dates(raw_dates, min(dev_cutoff, packed_cutoff))

    raw_symbols = header.get("symbols")
    if not isinstance(raw_symbols, list) or not all(isinstance(s, str) for s in raw_symbols):
        raise CubeIntegrityError("Invalid symbols list in packed tensor header")
    clean_symbols = tuple(raw_symbols)

    body = frame[header_end:]
    expected_sha = header.get("bodySha256")
    actual_sha = hashlib.sha256(body).hexdigest()
    if not isinstance(expected_sha, str) or actual_sha != expected_sha:
        raise CubeIntegrityError(f"Packed tensor body SHA-256 mismatch: expected {expected_sha!r}, got {actual_sha!r}")

    specs = header.get("tensors")
    if not isinstance(specs, list) or not specs:
        raise CubeIntegrityError("Packed tensor header contains no tensor entries")

    arrays: dict[str, np.ndarray] = {}
    cursor = 0
    for spec in specs:
        if not isinstance(spec, dict):
            raise CubeIntegrityError(f"Malformed tensor spec: {spec!r}")
        name = spec.get("name")
        dtype_str = spec.get("dtype")
        shape = spec.get("shape")
        nbytes = spec.get("nbytes")
        if (
            not isinstance(name, str)
            or not isinstance(dtype_str, str)
            or not isinstance(shape, list)
            or not all(isinstance(dim, int) and dim >= 0 for dim in shape)
            or not isinstance(nbytes, int)
            or nbytes < 0
        ):
            raise CubeIntegrityError(f"Malformed tensor spec fields: {spec!r}")
        dtype = np.dtype(dtype_str)
        if dtype.kind == "O" or dtype.hasobject:
            raise CubeIntegrityError(f"Refusing object dtype for packed tensor {name!r}")
        end = cursor + nbytes
        if end > len(body):
            raise CubeIntegrityError(f"Truncated tensor buffer for {name!r}")
        arr = np.frombuffer(body[cursor:end], dtype=dtype).reshape(tuple(shape)).copy()
        arrays[name] = arr
        cursor = end

    if cursor != len(body):
        raise CubeIntegrityError(f"Trailing bytes in packed tensor body: consumed {cursor} of {len(body)}")

    raw_meta = header.get("metadata", {})
    if not isinstance(raw_meta, dict):
        raise CubeIntegrityError("Packed tensor metadata must be a JSON object")

    return PackedDevTensors(
        schema_version=SCHEMA_VERSION_PACK,
        dev_cutoff=packed_cutoff,
        dates=clean_dates,
        symbols=clean_symbols,
        tensors=arrays,
        metadata=raw_meta,
        sha256=hashlib.sha256(frame).hexdigest(),
    )
