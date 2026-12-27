"""Load compact RTH panels without inferring the session close from the last print."""

from __future__ import annotations

import hashlib
import os
import shutil
from collections.abc import Iterator
from contextlib import contextmanager
from dataclasses import dataclass
from datetime import date
from pathlib import Path
from tempfile import TemporaryFile
from typing import TYPE_CHECKING, BinaryIO
from urllib.parse import urlsplit

import numpy as np

if TYPE_CHECKING:
    import torch


@dataclass(frozen=True)
class Panel:
    dates: tuple[str, ...]
    symbols: tuple[str, ...]
    max_bars: torch.Tensor
    open_px: torch.Tensor
    ohlcvw: torch.Tensor
    volume: torch.Tensor
    sha256: str

    @property
    def open(self) -> torch.Tensor:
        return self.ohlcvw[..., 0]

    @property
    def close(self) -> torch.Tensor:
        return self.ohlcvw[..., 3]


@contextmanager
def _source(path: str | Path) -> Iterator[BinaryIO]:
    if not str(path).startswith("s3://"):
        with Path(path).open("rb") as stream:
            yield stream
        return

    # Stage on the caller, never in Colab. NPZ readers and chunk retries both need seek().
    from pyarrow.fs import S3FileSystem

    uri = urlsplit(str(path))
    if not uri.netloc or not uri.path.strip("/") or uri.query or uri.fragment:
        raise ValueError("expected s3://bucket/key")
    options = {}
    if uri.netloc == "agents-artifacts" and os.getenv("AGENTS_ARTIFACTS_ENDPOINT"):
        endpoint = urlsplit(os.environ["AGENTS_ARTIFACTS_ENDPOINT"])
        options = dict(endpoint_override=endpoint.netloc, scheme=endpoint.scheme, region="us-east-1")
        if os.getenv("AGENTS_ARTIFACTS_ACCESS_KEY_ID"):
            options.update(
                access_key=os.environ["AGENTS_ARTIFACTS_ACCESS_KEY_ID"],
                secret_key=os.environ["AGENTS_ARTIFACTS_SECRET_ACCESS_KEY"],
            )
    fs = S3FileSystem(**options)
    with TemporaryFile() as stream:
        with fs.open_input_stream(uri.netloc + uri.path, compression=None) as source:
            shutil.copyfileobj(source, stream, 1024 * 1024)
        stream.seek(0)
        yield stream


@contextmanager
def verified_file(path: str | Path, expected_sha256: str | None) -> Iterator[tuple[BinaryIO, str]]:
    if str(path).startswith("s3://") and not expected_sha256:
        raise ValueError("S3 inputs require a pinned SHA-256")
    with _source(path) as stream:
        digest = hashlib.file_digest(stream, "sha256").hexdigest()
        if expected_sha256 is not None and digest != expected_sha256:
            raise ValueError(f"SHA-256 mismatch for {path}")
        stream.seek(0)
        yield stream, digest


def session_date(value: str) -> str:
    if not isinstance(value, str) or date.fromisoformat(value).isoformat() != value:
        raise ValueError("expected a YYYY-MM-DD session date")
    return value


def _labels(values: np.ndarray, name: str) -> tuple[str, ...]:
    if values.ndim != 1 or not values.size or values.dtype.kind != "U":
        raise ValueError(f"{name} must be a nonempty string vector")
    labels = tuple(values.tolist())
    if len(set(labels)) != len(labels) or not all(label.strip() for label in labels):
        raise ValueError(f"{name} must be unique and nonempty")
    return labels


def load_dataset(
    path: str | Path,
    expected_sha256: str | None = None,
    *,
    device: str | torch.device = "cpu",
    dev_end: str | None = None,
) -> Panel:
    """Decode price / session_open - 1 and log1p(volume). Check OOS dates before decoding any bars."""
    import torch

    with verified_file(path, expected_sha256) as (stream, digest), np.load(stream, allow_pickle=False) as pack:
        if len(set(pack.files)) != len(pack.files):
            raise ValueError("duplicate NPZ member")
        dates = tuple(map(session_date, _labels(pack["dates"], "dates")))
        if dates != tuple(sorted(dates)):
            raise ValueError("dates must be strictly increasing")
        if dev_end is not None and session_date(dev_end) >= dates[0]:
            raise ValueError("physical split requires dev_end < oos_start")

        symbols = _labels(pack["symbols"], "symbols")
        t, n = len(dates), len(symbols)

        def tensor(key: str, dtype: type, shape: tuple[int, ...]) -> torch.Tensor:
            data = pack[key]
            if data.dtype != dtype or data.shape != shape:
                raise ValueError(f"expected {key} {shape} {dtype.__name__}")
            return torch.as_tensor(data, device=device)

        bars = tensor("max_bars", np.int16, (t,)).long()
        base = tensor("open_px", np.float32, (t, n))
        rel = pack["rel_ohlcvw"]
        if rel.dtype != np.float16 or rel.ndim != 4 or rel.shape[:2] != (t, n) or rel.shape[-1] != 5:
            raise ValueError("expected rel_ohlcvw (T, N, B, 5) float16")
        b = rel.shape[2]
        if not ((bars >= 1) & (bars <= b)).all():
            raise ValueError("max_bars outside [1, B]")
        closed = torch.arange(b, device=device) >= bars[:, None]
        prices = torch.as_tensor(rel, dtype=torch.float32, device=device)
        del rel
        # Inspect the encoded values first: a missing base must not hide a late finite price.
        if (prices.isfinite().any(dim=(1, 3)) & closed).any():
            raise ValueError("finite price at or beyond max_bars")
        if base.isinf().any() or (base <= 0).any() or prices.isinf().any():
            raise ValueError("invalid open_px or relative price")
        if (prices.isfinite().any(dim=(2, 3)) & base.isnan()).any():
            raise ValueError("missing open_px for observed prices")
        prices.add_(1).mul_(base[..., None, None])
        if prices.isinf().any() or (prices <= 0).any():
            raise ValueError("invalid reconstructed price")
        volume = tensor("log1p_vol", np.float16, (t, n, b)).float().expm1_()
        if volume.isinf().any() or (volume < 0).any():
            raise ValueError("invalid volume")
        volume.masked_fill_(closed[:, None, :], torch.nan)
    return Panel(dates, symbols, bars, base, prices, volume, digest)
