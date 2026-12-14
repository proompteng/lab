"""Private, create-only S3 objects. A PUT or an ETag alone is not evidence."""

from __future__ import annotations

import hashlib
import json
import os
import re
from contextlib import closing
from dataclasses import dataclass
from datetime import datetime
from typing import Any

BUCKET = "agents-artifacts"
PREFIX = f"s3://{BUCKET}/"
SHA256 = re.compile("[0-9a-f]{64}")
RUN_ID = re.compile("[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}")


def canonical(value: object) -> bytes:
    return (json.dumps(value, sort_keys=True, separators=(",", ":"), allow_nan=False) + "\n").encode()


@dataclass(frozen=True)
class Artifact:
    uri: str
    sha256: str

    def __post_init__(self) -> None:
        if not self.uri.startswith(PREFIX) or not SHA256.fullmatch(self.sha256):
            raise ValueError("expected a private artifact URI and lowercase SHA-256")
        if not re.fullmatch(r"[A-Za-z0-9._/-]+", self.key) or any(p in {"", ".", ".."} for p in self.key.split("/")):
            raise ValueError("invalid private object key")

    @property
    def key(self) -> str:
        return self.uri.removeprefix(PREFIX)


def client() -> Any:
    import boto3

    kwargs: dict[str, Any] = {
        "region_name": os.getenv("AGENTS_ARTIFACTS_REGION") or os.getenv("AWS_REGION") or "us-east-1",
        "endpoint_url": os.environ["AGENTS_ARTIFACTS_ENDPOINT"],
    }
    access_key = os.getenv("AGENTS_ARTIFACTS_ACCESS_KEY_ID")
    secret_key = os.getenv("AGENTS_ARTIFACTS_SECRET_ACCESS_KEY")
    if access_key or secret_key:
        if not (access_key and secret_key):
            raise ValueError("configure both AGENTS_ARTIFACTS_ACCESS_KEY_ID and AGENTS_ARTIFACTS_SECRET_ACCESS_KEY")
        kwargs["aws_access_key_id"] = access_key
        kwargs["aws_secret_access_key"] = secret_key
        session_token = os.getenv("AGENTS_ARTIFACTS_SESSION_TOKEN")
        if session_token:
            kwargs["aws_session_token"] = session_token
    return boto3.client("s3", **kwargs)


def read(s3: Any, ref: Artifact, *, limit: int) -> tuple[bytes, datetime]:
    response = s3.get_object(Bucket=BUCKET, Key=ref.key)
    with closing(response["Body"]) as body:
        raw = body.read(limit + 1)
    if len(raw) > limit or hashlib.sha256(raw).hexdigest() != ref.sha256:
        raise ValueError(f"size or SHA-256 mismatch for {ref.uri}")
    return raw, response["LastModified"]


def publish(s3: Any, key: str, raw: bytes) -> Artifact:
    """Retrying the same write is safe. Never replace a different decision or batch."""
    from botocore.exceptions import ClientError

    ref = Artifact(PREFIX + key, hashlib.sha256(raw).hexdigest())
    try:
        s3.put_object(
            Bucket=BUCKET,
            Key=key,
            Body=raw,
            IfNoneMatch="*",
            ContentType="application/json",
            Metadata={"sha256": ref.sha256},
        )
    except ClientError as exc:
        if exc.response["ResponseMetadata"]["HTTPStatusCode"] != 412:
            raise
    read(s3, ref, limit=len(raw))
    return ref
