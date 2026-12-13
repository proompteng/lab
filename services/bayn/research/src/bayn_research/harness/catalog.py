"""Pinned intraday inputs. Classify entire physical objects, not names or requested row slices."""

from __future__ import annotations

import json
from collections.abc import Sequence
from dataclasses import dataclass
from datetime import UTC, datetime
from enum import StrEnum
from types import MappingProxyType
from typing import TYPE_CHECKING

import numpy as np
from botocore.exceptions import ClientError

from bayn_research.intraday import dataset

from . import _storage
from ._storage import PREFIX, RUN_ID, SHA256, Artifact, canonical

if TYPE_CHECKING:
    from bayn_research.intraday.dataset import Panel


class Split(StrEnum):
    DEV = "DEV"
    HOLDOUT_A = "HOLDOUT_A"
    HOLDOUT_B = "HOLDOUT_B"


@dataclass(frozen=True)
class Entry(Artifact):
    family: str
    start: str
    end: str

    @property
    def splits(self) -> tuple[Split, ...]:
        return tuple(
            split
            for split, start, end in (
                (Split.HOLDOUT_A, "2017-01-01", "2018-12-31"),
                (Split.DEV, "2019-01-01", "2024-01-01"),
                (Split.HOLDOUT_B, "2024-01-02", "2026-12-31"),
            )
            if self.start <= end and self.end >= start
        )

    @property
    def sealed(self) -> bool:
        return self.splits != (Split.DEV,)


_ROOT = PREFIX + "bayn-research/2026-12-12/"
_ALL = ("2017-01-03", "2026-12-11")
_PARITY = "65090865b0270b8761ac6a1e7c458c955b1bef2188a15bf9600c7df2d5c65c1a"

# W14-2 preregistration (4555da8d...) binds the eleven W10 source hashes.
# Keep entire objects overlapping the 2024-01-02 holdout boundary sealed,
# regardless of historical filenames, including the parity export and proofs.
CATALOG = MappingProxyType(
    {
        "core-5m-2017-2018": Entry(
            _ROOT + "wave10/w10_5m_pre2019_2017_2018.npz",
            "c8e335a00d0f6afcc3dbf2439af18d1581dd628aabb32b9e55b0c96e8ed773cd",
            "core-5m",
            "2017-01-03",
            "2018-12-31",
        ),
        "core-5m-2019-2022": Entry(
            _ROOT + "wave9/w9_5m_pre2023_2019_2022.npz",
            "83de6569fe6e8131f21df0b30dc28882e7fa337e6f0d6677af8597efa2fc2f42",
            "core-5m",
            "2019-01-02",
            "2022-12-30",
        ),
        "core-5m-2023-2025": Entry(
            _ROOT + "wave7/w7_5m_dev_2023_2025.npz",
            "aab9bd56b482efe1441683027d2e28a2a7c0e0b0e712def873bd59ae88027312",
            "core-5m",
            "2023-01-03",
            "2025-12-31",
        ),
        "core-5m-2026": Entry(
            _ROOT + "wave7/w7_5m_oos_2026.npz",
            "1b026af824800711a6fdcfc939b9edb2db5dca31cdefce24d1be2c9594e82d25",
            "core-5m",
            "2026-01-02",
            "2026-12-11",
        ),
        "open-1m-2017-2018": Entry(
            _ROOT + "wave10/w10_1m_open2h_pre2019_2017_2018.npz",
            "727f7c9a020244c64086f3580729f3ca08edb13dea44e173f2d9dc359e110107",
            "open-1m",
            "2017-01-03",
            "2018-12-31",
        ),
        "open-1m-2019-2022": Entry(
            _ROOT + "wave9/w9_1m_open2h_pre2023_2019_2022.npz",
            "dc8808c0d27dedb99b2075a48f5936bfe5f6826328246034e667f3e9f9a3eb5b",
            "open-1m",
            "2019-01-02",
            "2022-12-30",
        ),
        "open-1m-2023-2025": Entry(
            _ROOT + "wave8/w8_1m_open2h_dev_2023_2025.npz",
            "252b067a4629b8617a8f08f2b035fd1cf69d07eaf2dd946f5772575db2f1b567",
            "open-1m",
            "2023-01-03",
            "2025-12-31",
        ),
        "open-1m-2026": Entry(
            _ROOT + "wave8/w8_1m_open2h_oos_2026.npz",
            "45b67218372b5e67e416c31f0caac7f8d9f2a0ca6b3086d5ee0e24595a7f730e",
            "open-1m",
            "2026-01-02",
            "2026-12-11",
        ),
        "fresh-5m-2017-2018": Entry(
            _ROOT + "wave10/w10_5m_fresh_sectors_pre2019_2017_2018.npz",
            "6ad05b49729f3435f8c701500bd9e719f1defe98c0e04eb9691196af0d793e32",
            "fresh-5m",
            "2017-01-03",
            "2018-12-31",
        ),
        "fresh-5m-2019-2024": Entry(
            _ROOT + "wave9/w9_5m_fresh_sectors_dev_2019_2024.npz",
            "bebc4f2e327234f73f0d4da169c0a0ad1974ec2c9ed463ba7ef6eeb9cb2990d0",
            "fresh-5m",
            "2019-01-02",
            "2024-12-31",
        ),
        "fresh-5m-2025-2026": Entry(
            _ROOT + "wave9/w9_5m_fresh_sectors_oos_2025_2026.npz",
            "df87315b09cb07249a37be4980e2832b4af9d08b6bd36a3f254c52b6906065e6",
            "fresh-5m",
            "2025-01-02",
            "2026-12-11",
        ),
        "w10-1-proof": Entry(
            _ROOT + "wave10/w10-1-4sleeve-orthogonal-intraday/proof.zip",
            "4d13f53f9b04e29d4b861ca781a7e4a604c4119205f1d99e99c84ab3409e35f5",
            "proof",
            *_ALL,
        ),
        "w13-parity": Entry(
            _ROOT + f"wave13/w13-1-deterministic-intraday-core/{_PARITY}/w10-panels.ndjson.gz",
            _PARITY,
            "parity",
            *_ALL,
        ),
        "w14-2-proof": Entry(
            _ROOT + "wave14/w14-2-vol-scaling-regime-cuda/proof.zip",
            "3ea6c3e22fe79958fd26faf020d7a1d572c46c5ba549a2b56714605c207851f0",
            "proof",
            *_ALL,
        ),
    }
)
_BY_URI = {entry.uri: entry for entry in CATALOG.values()}
_FREEZE = "bayn-research-results/{}/freeze.json"
_MAX_FREEZE = 1 << 20


def _freeze_bytes(
    experiment_id: str,
    frozen_at: datetime,
    candidate: dict,
    family_sha256: str,
    dev_result_sha256: str,
    holdouts: dict[str, str],
) -> bytes:
    if (
        not RUN_ID.fullmatch(experiment_id)
        or frozen_at.utcoffset() is None
        or not isinstance(candidate, dict)
        or not candidate
        or not SHA256.fullmatch(family_sha256)
        or not SHA256.fullmatch(dev_result_sha256)
        or not holdouts
        or any(
            uri not in _BY_URI or not _BY_URI[uri].sealed or digest != _BY_URI[uri].sha256
            for uri, digest in holdouts.items()
        )
    ):
        raise ValueError("invalid freeze decision or holdout bindings")
    raw = canonical(
        {
            "schema": "bayn.harness.freeze.v1",
            "experiment_id": experiment_id,
            "frozen_at": frozen_at.astimezone(UTC).isoformat(),
            "candidate": candidate,
            "family_sha256": family_sha256,
            "dev_result_sha256": dev_result_sha256,
            "holdouts": holdouts,
        }
    )
    if len(raw) > _MAX_FREEZE:
        raise ValueError("store large Dev results separately")
    return raw


def publish_freeze(
    experiment_id: str,
    *,
    frozen_at: datetime,
    candidate: dict,
    family_sha256: str,
    dev_result_sha256: str,
    holdouts: Sequence[Entry],
) -> Artifact:
    """Pin one decision per run. Reuse its original timestamp for an idempotent retry."""
    raw = _freeze_bytes(
        experiment_id,
        frozen_at,
        candidate,
        family_sha256,
        dev_result_sha256,
        {entry.uri: entry.sha256 for entry in holdouts},
    )
    if frozen_at >= datetime.now(UTC):
        raise ValueError("freeze must not be in the future")
    return _storage.publish(_storage.client(), _FREEZE.format(experiment_id), raw)


def _authorize(entry: Entry, receipt: Artifact | None) -> None:
    # Resolve trust from the registry, never a caller-provided split or a file name.
    if type(entry) is not Entry or entry != _BY_URI.get(entry.uri):
        raise PermissionError("unregistered or altered dataset")
    if not entry.sealed:
        return
    before_access = datetime.now(UTC)
    if type(receipt) is not Artifact:
        raise PermissionError("sealed dataset requires an S3 freeze.json and SHA-256")
    # Prevent an arbitrary GET (even of the sealed object itself) disguised as a receipt.
    run = receipt.key.split("/")[-2] if "/" in receipt.key else ""
    if not RUN_ID.fullmatch(run) or receipt.key != _FREEZE.format(run):
        raise PermissionError("invalid freeze location")
    try:
        raw, modified = _storage.read(_storage.client(), receipt, limit=_MAX_FREEZE)
        doc = json.loads(raw)
        frozen = datetime.fromisoformat(doc["frozen_at"])
        expected = _freeze_bytes(
            run, frozen, doc["candidate"], doc["family_sha256"], doc["dev_result_sha256"], doc["holdouts"]
        )
        if (
            expected != raw
            or doc["holdouts"].get(entry.uri) != entry.sha256
            or frozen >= before_access
            or modified >= before_access
            or frozen.replace(microsecond=0) > modified
        ):
            raise ValueError("unbound or late freeze")
    except (ClientError, ValueError, TypeError, KeyError, AttributeError) as exc:
        raise PermissionError("invalid S3 freeze readback") from exc


def load_dataset(
    entry: Entry,
    *,
    freeze_receipt: Artifact | None = None,
    device: str | None = None,
) -> dict[str, np.ndarray] | Panel | bytes:
    """Authenticate before any data I/O. Return compact NumPy members, or the existing Torch Panel on request.

    Proof ZIPs and the compressed parity export are returned as verified bytes, never executed or extracted.
    """
    _authorize(entry, freeze_receipt)
    if device is not None:
        if not entry.uri.endswith(".npz"):
            raise ValueError("only compact panels can be decoded on a device")
        return dataset.load_dataset(entry.uri, entry.sha256, device=device)
    with dataset.verified_file(entry.uri, entry.sha256) as (stream, _):
        if not entry.uri.endswith(".npz"):
            return stream.read()
        with np.load(stream, allow_pickle=False) as pack:
            return {key: pack[key] for key in pack.files}
