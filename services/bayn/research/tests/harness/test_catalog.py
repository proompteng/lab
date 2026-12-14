import hashlib
import io
import json
from contextlib import contextmanager
from dataclasses import replace
from datetime import UTC, datetime, timedelta

import numpy as np
import pytest
from hypothesis import given
from hypothesis import strategies as st

from bayn_research.harness import catalog
from bayn_research.harness.catalog import CATALOG, Artifact, Split, load_dataset, publish_freeze

A = CATALOG["core-5m-2017-2018"]
B = CATALOG["open-1m-2026"]


@pytest.fixture
def reads(s3, monkeypatch):
    @contextmanager
    def source(uri):
        s3.reads.append(uri)
        yield io.BytesIO(s3.objects[uri])

    monkeypatch.setattr(catalog.dataset, "_source", source)
    return s3.reads


def freeze(*entries):
    return publish_freeze(
        "test",
        frozen_at=datetime.now(UTC) - timedelta(seconds=2),
        candidate={"arm": 4},
        family_sha256="a" * 64,
        dev_result_sha256="b" * 64,
        holdouts=entries,
    )


def test_physical_coverage_and_seal_before_transport(s3, reads):
    for family in ("core-5m", "open-1m", "fresh-5m"):
        panels = [e for e in CATALOG.values() if e.family == family]
        years = [year for e in panels for year in range(int(e.start[:4]), int(e.end[:4]) + 1)]
        assert years == list(range(2017, 2027))
    assert len({entry.sha256 for entry in CATALOG.values()}) == len(CATALOG)
    assert CATALOG["core-5m-2023-2025"].splits == (Split.DEV, Split.HOLDOUT_B)
    assert CATALOG["fresh-5m-2019-2024"].splits == (Split.DEV, Split.HOLDOUT_B)
    assert CATALOG["w14-2-proof"].sha256 == "3ea6c3e22fe79958fd26faf020d7a1d572c46c5ba549a2b56714605c207851f0"
    for entry in CATALOG.values():
        if not ("2019-01-01" <= entry.start <= entry.end < "2024-01-02"):
            with pytest.raises(PermissionError):
                load_dataset(entry)
            with pytest.raises(PermissionError):
                load_dataset(entry, device="cpu")
    assert reads == []


def test_january_2024_boundary_is_sealed_before_transport(s3, reads):
    base = CATALOG["core-5m-2019-2022"]
    assert replace(base, end="2024-01-01").splits == (Split.DEV,)
    assert replace(base, end="2024-01-02").splits == (Split.DEV, Split.HOLDOUT_B)
    assert replace(base, start="2024-01-02", end="2024-01-02").splits == (Split.HOLDOUT_B,)
    with pytest.raises(PermissionError, match="sealed dataset"):
        load_dataset(CATALOG["fresh-5m-2019-2024"])
    assert reads == []


@given(st.sampled_from([e for e in CATALOG.values() if e.sealed]), st.sampled_from([None, "cpu", "cuda"]))
def test_no_relabel_or_use_data_as_freeze(entry, device):
    with pytest.raises(PermissionError):
        load_dataset(replace(entry, start="2019-01-02", end="2024-01-01"), device=device)
    with pytest.raises(PermissionError):
        load_dataset(entry, freeze_receipt=Artifact(entry.uri, entry.sha256), device=device)


def test_bad_receipts_never_open_dataset(s3, reads):
    missing = Artifact("s3://agents-artifacts/bayn-research-results/absent/freeze.json", "a" * 64)
    with pytest.raises(PermissionError):
        load_dataset(A, freeze_receipt=missing, device="cpu")
    assert reads == [missing.key]
    reads.clear()
    receipt = freeze(A)
    with pytest.raises(PermissionError):
        load_dataset(B, freeze_receipt=receipt)
    with pytest.raises(PermissionError):
        load_dataset(A, freeze_receipt=replace(receipt, sha256="0" * 64))
    obj = s3.objects[receipt.key]
    raw = obj["Body"]
    for change in [
        {"schema": "another"},
        {"candidate": {}},
        {"experiment_id": "another"},
        {"holdouts": {A.uri: B.sha256}},
        {"frozen_at": "2025-01-01"},
        {"frozen_at": "2099-01-01T00:00:00+00:00"},
        {"dev_result_sha256": "garbage"},
    ]:
        forged = catalog.canonical({**json.loads(raw), **change})
        obj["Body"] = forged
        with pytest.raises(PermissionError):
            load_dataset(A, freeze_receipt=replace(receipt, sha256=hashlib.sha256(forged).hexdigest()))
    obj["Body"] = raw
    for modified in (datetime.now(UTC) + timedelta(hours=1), datetime.now(UTC) - timedelta(days=1), None):
        obj["LastModified"] = modified
        with pytest.raises(PermissionError):
            load_dataset(A, freeze_receipt=receipt)
    assert set(reads) == {receipt.key}


def test_only_verified_bytes_are_decoded(monkeypatch, s3, reads):
    buf = io.BytesIO()
    np.savez(buf, dates=np.array(["2017-01-03"]), open_px=np.array([12.5]))
    raw = buf.getvalue()
    entries = []
    for original in (A, CATALOG["core-5m-2019-2022"]):
        entry = replace(original, sha256=hashlib.sha256(raw).hexdigest())
        monkeypatch.setitem(catalog._BY_URI, entry.uri, entry)
        s3.objects[entry.uri] = raw
        entries.append(entry)
    held, dev = entries
    assert load_dataset(dev)["open_px"].item() == 12.5
    assert reads == [dev.uri]
    receipt = freeze(held)
    reads.clear()
    assert load_dataset(held, freeze_receipt=receipt)["open_px"].item() == 12.5
    assert reads == [receipt.key, held.uri]
    s3.objects[held.uri] = b"not an NPZ"
    with pytest.raises(ValueError, match="SHA-256"):
        load_dataset(held, freeze_receipt=receipt)
    s3.corrupt = True
    with pytest.raises(PermissionError):
        load_dataset(held, freeze_receipt=receipt)
    assert reads[-1] == receipt.key


def test_freeze_create_only(s3):
    when = datetime.now(UTC) - timedelta(seconds=1)
    args = dict(
        frozen_at=when, candidate={"selected": 2}, family_sha256="d" * 64, dev_result_sha256="e" * 64, holdouts=[A, B]
    )
    first = publish_freeze("once", **args)
    assert first == publish_freeze("once", **args)
    with pytest.raises(ValueError, match="SHA-256"):
        publish_freeze("once", **{**args, "candidate": {"selected": 1}})
    assert len(s3.objects) == 1


def test_storage_client_honors_dedicated_artifact_credentials(monkeypatch):
    import sys
    import types

    from bayn_research.harness import _storage

    calls: list[tuple[str, dict[str, object]]] = []
    fake_boto3 = types.ModuleType("boto3")

    def fake_client(service: str, **kwargs: object) -> dict[str, object]:
        calls.append((service, kwargs))
        return kwargs

    fake_boto3.client = fake_client  # type: ignore[attr-defined]
    monkeypatch.setitem(sys.modules, "boto3", fake_boto3)
    monkeypatch.setenv("AGENTS_ARTIFACTS_ENDPOINT", "https://artifacts.internal")
    monkeypatch.delenv("AGENTS_ARTIFACTS_ACCESS_KEY_ID", raising=False)
    monkeypatch.delenv("AGENTS_ARTIFACTS_SECRET_ACCESS_KEY", raising=False)
    monkeypatch.delenv("AGENTS_ARTIFACTS_SESSION_TOKEN", raising=False)
    monkeypatch.delenv("AGENTS_ARTIFACTS_REGION", raising=False)
    monkeypatch.delenv("AWS_REGION", raising=False)

    assert _storage.client() == {"region_name": "us-east-1", "endpoint_url": "https://artifacts.internal"}

    monkeypatch.setenv("AGENTS_ARTIFACTS_ACCESS_KEY_ID", "ak-test")
    with pytest.raises(ValueError, match="AGENTS_ARTIFACTS_SECRET_ACCESS_KEY"):
        _storage.client()

    monkeypatch.setenv("AGENTS_ARTIFACTS_SECRET_ACCESS_KEY", "sk-test")
    monkeypatch.setenv("AGENTS_ARTIFACTS_SESSION_TOKEN", "st-test")
    monkeypatch.setenv("AGENTS_ARTIFACTS_REGION", "us-west-2")
    assert _storage.client() == {
        "region_name": "us-west-2",
        "endpoint_url": "https://artifacts.internal",
        "aws_access_key_id": "ak-test",
        "aws_secret_access_key": "sk-test",
        "aws_session_token": "st-test",
    }
    assert [service for service, _ in calls] == ["s3", "s3"]
