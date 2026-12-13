from __future__ import annotations

import asyncio
import hashlib
import io
import json
import os
import signal
import zipfile
from contextlib import redirect_stderr, redirect_stdout, suppress
from dataclasses import replace
from pathlib import Path

import numpy as np
import pytest
from mcp.shared.exceptions import McpError
from mcp.types import ErrorData

from bayn_research.playground.colab_runner import (
    MAX_CHUNK_BYTES,
    MAX_EXTRA_BYTES,
    ColabFailure,
    Payload,
    _colab_status,
    _job_launch_code,
    _job_spec_sha256,
    _mcp_failure,
    payload_for,
    run_job,
    run_payload,
)
from bayn_research.playground.dev_pack import build_pack, sha256_file

DATES = np.array(["2023-12-28", "2023-12-29"])


def _npz(**tensors):
    buffer = io.BytesIO()
    np.savez(buffer, **tensors)
    return buffer.getvalue()


def _rewrite_payload(payload, **changes):
    rebuilt = io.BytesIO()
    with zipfile.ZipFile(io.BytesIO(payload.packed)) as source, zipfile.ZipFile(rebuilt, "w") as target:
        for name in source.namelist():
            target.writestr(name, changes[name] if name in changes else source.read(name))
    raw = rebuilt.getvalue()
    return replace(payload, packed=raw, sha256=hashlib.sha256(raw).hexdigest())


def test_extra_npz_is_verified_locally_and_in_the_launcher(tmp_path, monkeypatch):
    pack = build_pack(tmp_path / "cache", synthetic=True)
    extra = tmp_path / "extra.npz"
    fundamentals = np.asfortranarray(np.arange(6).reshape(2, 3))
    extra.write_bytes(_npz(dates=DATES, fundamentals=fundamentals))
    payload = payload_for(pack, extra_npz=extra)
    with zipfile.ZipFile(io.BytesIO(payload.packed)) as bundle:
        assert bundle.read("extra.npz") == extra.read_bytes()
        worker = bundle.read("worker.py")

    remote = tmp_path / "remote.zip"
    monkeypatch.setattr(Payload, "remote_path", property(lambda _: str(remote)))
    # Keep the shipped verifier and replace only the GPU benchmark with a readback of the admitted arrays.
    probe = (
        worker
        + b"""
def benchmark(daily, program, repetitions, digest):
    assert daily["extra"]["dates"].tolist() == ["2023-12-28", "2023-12-29"]
    assert daily["extra"]["fundamentals"].tolist() == [[0, 1, 2], [3, 4, 5]]
    print(digest)
"""
    )
    valid = _rewrite_payload(payload, **{"worker.py": probe})
    remote.write_bytes(valid.packed)
    assert len(valid.launcher().encode()) < 3000
    exec(valid.launcher(), {})

    post_cutoff = _npz(dates=np.array(["2023-12-28", "2024-01-02"]), bomb=np.full(2, object(), dtype=object))
    extra.write_bytes(post_cutoff)
    with pytest.raises(ValueError, match="verified dev cutoff"):
        payload_for(pack, extra_npz=extra)
    tainted = _rewrite_payload(payload, **{"extra.npz": post_cutoff, "worker.py": probe})
    remote.write_bytes(tainted.packed)
    with pytest.raises(ValueError, match="SHA-256 mismatch"):
        exec(valid.launcher(), {})
    with pytest.raises(ValueError, match="verified dev cutoff"):
        exec(tainted.launcher(), {})


@pytest.mark.parametrize(
    ("payload", "error"),
    [
        (_npz(prices=np.zeros((2, 2))), "calendar"),
        (_npz(dates=DATES[::-1], prices=np.zeros((2, 2))), "unique, increasing"),
        (_npz(dates=DATES, prices=np.zeros((4, 2))), "shape, dtype, or byte length"),
        (_npz(dates=DATES, prices=np.full(2, "opaque")), "shape, dtype, or byte length"),
        (_npz(dates=DATES, prices=np.full(2, None, dtype=object)), "shape, dtype, or byte length"),
        (b"invalid ZIP", "invalid Colab extra NPZ"),
    ],
)
def test_extra_npz_fails_closed_on_invalid_members(tmp_path, payload, error):
    pack = build_pack(tmp_path / "cache", synthetic=True)
    path = tmp_path / "extra.npz"
    path.write_bytes(payload)
    with pytest.raises(ValueError, match=error):
        payload_for(pack, extra_npz=path)


def test_extra_npz_near_64_mib_fits_gateway_requests_and_rejects_larger_files(tmp_path, monkeypatch):
    pack = build_pack(tmp_path / "cache", synthetic=True)
    extra = tmp_path / "intraday.npz"
    np.savez(extra, dates=DATES, intraday=np.zeros((2, MAX_EXTRA_BYTES // 2 - 512), dtype="uint8"))
    assert MAX_EXTRA_BYTES - 1024 < extra.stat().st_size <= MAX_EXTRA_BYTES
    payload = payload_for(pack, extra_npz=extra)
    remote = tmp_path / "remote"
    monkeypatch.setattr(Payload, "remote_path", property(lambda _: str(remote)))
    for code in payload.chunks():
        request = {
            "jsonrpc": "2.0",
            "id": 18,
            "method": "tools/call",
            "params": {
                "name": "execute_code",
                "arguments": {
                    "session": "runtimes/run-1234567890ab-bayn-exp-1795910400-9876543210aabbcc/sessions/bayn",
                    "executionId": "a1b912dd-8bda-494f-b178-0b7cd2d04cc8",
                    "code": code,
                },
            },
        }
        assert len(json.dumps(request).encode()) < 256 * 1024
        exec(code, {})
    assert sha256_file(remote) == payload.sha256
    with extra.open("rb+") as handle:
        handle.truncate(MAX_EXTRA_BYTES + 1)
    with pytest.raises(ValueError, match="64 MiB transfer limit"):
        payload_for(pack, extra_npz=extra)


class FakeColab:
    def __init__(
        self,
        payload,
        available,
        *,
        a100_reject=(),
        reject_by_spec=None,
        specs=None,
        execution_failure=False,
        leftover=False,
    ):
        self.payload = payload
        self.available = available
        self.a100_reject = iter(a100_reject)
        self.reject_by_spec = {k: iter(v) for k, v in (reject_by_spec or {}).items()}
        self.specs = specs
        self.execution_failure = execution_failure
        self.leftover = leftover
        self.calls = []
        self.runtime = None

    async def call(self, name, args):
        self.calls.append((name, args))
        if name == "list_runtimes":
            runtime = self.runtime
            if self.leftover and any(tool == "create_runtime" for tool, _ in self.calls):
                runtime = "runtimes/unexpected"
            return {"runtimes": [{"name": runtime}] if runtime else []}
        if name == "list_runtime_specs":
            if self.specs is not None:
                return {"runtimeSpecs": self.specs}
            return {
                "runtimeSpecs": [
                    {
                        "eligible": accelerator in self.available,
                        "key": {"accelerator": accelerator, "shape": "SHAPE_STANDARD", "variant": "VARIANT_GPU"},
                    }
                    for accelerator in ("T4", "L4", "A100")
                ],
            }
        if name == "create_runtime":
            spec = args["runtime"]["runtimeSpec"]
            spec_key = (spec["accelerator"], spec["shape"])
            if spec_key in self.reject_by_spec and (reason := next(self.reject_by_spec[spec_key], None)):
                raise ColabFailure(reason)
            if spec["accelerator"] == "A100" and (reason := next(self.a100_reject, None)):
                raise ColabFailure(reason)
            self.runtime = f"runtimes/run-1234567890ab-{args['runtimeId']}"
            return {"name": self.runtime}
        if name == "create_session":
            return {"name": f"{self.runtime}/sessions/bayn"}
        if name == "execute_code":
            if self.execution_failure:
                return {"executionError": {"name": "RuntimeError"}}
            return {
                "stdout": json.dumps(
                    {
                        "schema": "bayn.playground.colab-receipt.v1",
                        "payload_sha256": self.payload.sha256,
                        "max_date": self.payload.max_date,
                        "parity_pass": True,
                    }
                )
            }
        if name == "delete_session":
            assert args == {"name": f"{self.runtime}/sessions/bayn"}
            return {}
        if name == "delete_runtime":
            assert args == {"name": self.runtime, "allowMissing": True}
            self.runtime = None
            return {}
        pytest.fail(f"unexpected tool: {name}")

    @property
    def attempts(self):
        return [args["runtime"]["runtimeSpec"]["accelerator"] for name, args in self.calls if name == "create_runtime"]


async def _no_delay(_):
    pass


@pytest.mark.parametrize(
    ("requested", "available", "rejected", "attempts"),
    [
        ("auto", ("T4", "L4", "A100"), (), ["A100"]),
        ("auto", ("T4", "L4", "A100"), ("FAILED_PRECONDITION",), ["A100", "L4"]),
        ("auto", ("T4", "L4", "A100"), ("RESOURCE_EXHAUSTED",), ["A100", "L4"]),
        ("auto", ("T4",), (), ["T4"]),
        ("L4", ("A100", "L4"), (), ["L4"]),
        ("A100", ("A100", "L4"), (), ["A100"]),
    ],
)
def test_eligible_gpu_choice_and_owned_runtime_cleanup(tmp_path, monkeypatch, requested, available, rejected, attempts):
    monkeypatch.setattr("bayn_research.playground.colab_runner.time.time", lambda: 1795920000)
    payload = payload_for(build_pack(tmp_path, synthetic=True))
    fake = FakeColab(payload, available, a100_reject=rejected)
    result = asyncio.run(run_payload(payload, fake.call, accelerator=requested, lease_minutes=60, sleep=_no_delay))
    assert result["accelerator"] == attempts[-1]
    assert result["lease_minutes"] == 60
    assert result["runtimes_after_cleanup"] == []
    assert fake.attempts == attempts
    calls = [name for name, _ in fake.calls]
    for i, (name, args) in enumerate(fake.calls):
        if name == "create_runtime":
            assert args["runtimeId"].startswith("bayn-exp-1795923600-")
            assert len(args["requestId"]) == 36
            if rejected and args["runtime"]["runtimeSpec"]["accelerator"] == "A100":
                assert calls[i + 1 : i + 3] == ["list_runtimes", "create_runtime"]
    assert calls[-3:] == ["delete_session", "delete_runtime", "list_runtimes"]


@pytest.mark.parametrize(
    ("accelerator", "available", "reject", "execution", "leftover", "error", "attempts"),
    [
        ("A100", ("L4",), (), False, False, "colab_accelerator_unavailable", []),
        ("A100", ("A100", "L4"), ("FAILED_PRECONDITION",), False, False, "FAILED_PRECONDITION", ["A100"]),
        ("auto", ("A100", "L4"), ("FAILED_PRECONDITION",), False, True, "colab_cleanup_unconfirmed", ["A100"]),
        (
            "auto",
            ("A100", "L4"),
            ("colab_runtime_creation_unconfirmed", "FAILED_PRECONDITION"),
            False,
            False,
            "colab_runtime_creation_unconfirmed",
            ["A100"],
        ),
        ("auto", ("A100", "L4"), (), True, False, "colab_execution_failed", ["A100"]),
    ],
)
def test_auto_never_downgrades_on_uncertain_creation_or_failed_execution(
    tmp_path, monkeypatch, accelerator, available, reject, execution, leftover, error, attempts
):
    monkeypatch.setattr("bayn_research.playground.colab_runner.time.time", lambda: 1795920000)
    payload = payload_for(build_pack(tmp_path, synthetic=True))
    fake = FakeColab(payload, available, a100_reject=reject, execution_failure=execution, leftover=leftover)
    with pytest.raises(ColabFailure, match=error):
        asyncio.run(run_payload(payload, fake.call, accelerator=accelerator, sleep=_no_delay))
    assert fake.attempts == attempts
    creates = [args for name, args in fake.calls if name == "create_runtime"]
    assert all(args == creates[0] and args["runtimeId"].startswith("bayn-exp-1795921800-") for args in creates)
    if execution:
        assert [name for name, _ in fake.calls[-3:]] == ["delete_session", "delete_runtime", "list_runtimes"]


def test_auto_prefers_h100_g4_and_highmem_shapes_before_standard(tmp_path, monkeypatch):
    monkeypatch.setattr("bayn_research.playground.colab_runner.time.time", lambda: 1795920000)
    payload = payload_for(build_pack(tmp_path, synthetic=True))
    specs = [
        {"eligible": True, "key": {"accelerator": "T4", "shape": "SHAPE_STANDARD", "variant": "VARIANT_GPU"}},
        {"eligible": True, "key": {"accelerator": "T4", "shape": "SHAPE_HIGHMEM", "variant": "VARIANT_GPU"}},
        {"eligible": True, "key": {"accelerator": "L4", "shape": "SHAPE_STANDARD", "variant": "VARIANT_GPU"}},
        {"eligible": True, "key": {"accelerator": "G4", "shape": "SHAPE_HIGHMEM", "variant": "VARIANT_GPU"}},
        {
            "eligible": True,
            "key": {"accelerator": "NVIDIA_H100_80GB", "shape": "SHAPE_HIGHMEM", "variant": "VARIANT_GPU"},
        },
    ]
    fake = FakeColab(
        payload,
        (),
        specs=specs,
        reject_by_spec={
            ("NVIDIA_H100_80GB", "SHAPE_HIGHMEM"): ("FAILED_PRECONDITION",),
            ("G4", "SHAPE_HIGHMEM"): ("RESOURCE_EXHAUSTED",),
            ("L4", "SHAPE_STANDARD"): ("FAILED_PRECONDITION",),
        },
    )
    result = asyncio.run(run_payload(payload, fake.call, accelerator="auto", lease_minutes=30, sleep=_no_delay))
    assert result["accelerator"] == "T4"
    attempted = [
        (args["runtime"]["runtimeSpec"]["accelerator"], args["runtime"]["runtimeSpec"]["shape"])
        for name, args in fake.calls
        if name == "create_runtime"
    ]
    assert attempted == [
        ("NVIDIA_H100_80GB", "SHAPE_HIGHMEM"),
        ("G4", "SHAPE_HIGHMEM"),
        ("L4", "SHAPE_STANDARD"),
        ("T4", "SHAPE_HIGHMEM"),
    ]


def test_explicit_accelerator_prefers_highmem_and_falls_back_to_standard(tmp_path, monkeypatch):
    monkeypatch.setattr("bayn_research.playground.colab_runner.time.time", lambda: 1795920000)
    payload = payload_for(build_pack(tmp_path, synthetic=True))
    specs = [
        {"eligible": True, "key": {"accelerator": "T4", "shape": "SHAPE_STANDARD", "variant": "VARIANT_GPU"}},
        {"eligible": True, "key": {"accelerator": "T4", "shape": "SHAPE_HIGHMEM", "variant": "VARIANT_GPU"}},
    ]
    fake = FakeColab(
        payload,
        (),
        specs=specs,
        reject_by_spec={("T4", "SHAPE_HIGHMEM"): ("FAILED_PRECONDITION",)},
    )
    result = asyncio.run(run_payload(payload, fake.call, accelerator="T4", lease_minutes=30, sleep=_no_delay))
    assert result["accelerator"] == "T4"
    attempted = [
        (args["runtime"]["runtimeSpec"]["accelerator"], args["runtime"]["runtimeSpec"]["shape"])
        for name, args in fake.calls
        if name == "create_runtime"
    ]
    assert attempted == [("T4", "SHAPE_HIGHMEM"), ("T4", "SHAPE_STANDARD")]


def test_auto_retries_rate_limited_create_and_paces_between_fallbacks(tmp_path, monkeypatch):
    monkeypatch.setattr("bayn_research.playground.colab_runner.time.time", lambda: 1795920000)
    payload = payload_for(build_pack(tmp_path, synthetic=True))
    specs = [
        {"eligible": True, "key": {"accelerator": "H100", "shape": "SHAPE_STANDARD", "variant": "VARIANT_GPU"}},
        {"eligible": True, "key": {"accelerator": "G4", "shape": "SHAPE_STANDARD", "variant": "VARIANT_GPU"}},
    ]
    delays: list[float] = []

    async def record_sleep(seconds: float) -> None:
        delays.append(seconds)

    fake = FakeColab(
        payload,
        (),
        specs=specs,
        reject_by_spec={
            ("H100", "SHAPE_STANDARD"): ("RATE_LIMITED", "FAILED_PRECONDITION"),
            ("G4", "SHAPE_STANDARD"): ("RATE_LIMITED",),
        },
    )
    result = asyncio.run(run_payload(payload, fake.call, accelerator="auto", lease_minutes=60, sleep=record_sleep))
    assert result["accelerator"] == "G4"
    assert delays == [15.0, 2.0, 15.0]


@pytest.mark.parametrize("minutes", [0, 61, True])
def test_invalid_leases_never_reach_colab(tmp_path, minutes):
    payload = payload_for(build_pack(tmp_path, synthetic=True))
    fake = FakeColab(payload, ("L4",))
    with pytest.raises(ValueError, match=r"1\.\.60 minutes"):
        asyncio.run(run_payload(payload, fake.call, lease_minutes=minutes))
    assert fake.calls == []


@pytest.mark.parametrize(
    ("local", "upstream", "message", "expected"),
    [
        ("colab_upstream_error", "RATE_LIMITED", "upstream", "RATE_LIMITED"),
        ("colab_upstream_error", None, "Colab returned HTTP 429.", "RATE_LIMITED"),
        ("colab_upstream_error", "FAILED_PRECONDITION", "upstream", "FAILED_PRECONDITION"),
        ("colab_runtime_creation_unconfirmed", "FAILED_PRECONDITION", "upstream", "colab_runtime_creation_unconfirmed"),
    ],
)
def test_structured_rpc_status_preserves_rate_limits_and_creation_uncertainty(local, upstream, message, expected):
    error = McpError(ErrorData(code=-32000, message=message, data={"code": local, "errorCode": upstream}))
    assert _mcp_failure(error).code == expected


def test_rate_limited_chunk_retries_with_same_execution_id_and_long_backoff(tmp_path):
    payload = payload_for(build_pack(tmp_path, synthetic=True))
    fake = FakeColab(payload, ("L4",))
    attempted = []
    delays = []

    async def call(name, args):
        if name == "execute_code":
            attempted.append(args)
            if len(attempted) <= 3:
                raise ColabFailure("RATE_LIMITED")
        return await fake.call(name, args)

    async def sleep(seconds):
        delays.append(seconds)

    assert asyncio.run(run_payload(payload, call, sleep=sleep))["runtimes_after_cleanup"] == []
    assert delays == [15, 30, 60]
    assert attempted[:4] == [attempted[0]] * 4
    assert attempted[4]["executionId"] != attempted[0]["executionId"]


@pytest.mark.parametrize(
    ("chunks", "interval", "seconds", "pause_after"), [(6, 6, 10, []), (13, 6, 10, [6, 12]), (8, 3, 5, [3, 6])]
)
def test_long_transfers_pause_at_chunk_boundaries(tmp_path, chunks, interval, seconds, pause_after):
    base = payload_for(build_pack(tmp_path, synthetic=True))
    raw = bytes(chunks * 1024)
    payload = replace(base, packed=raw, chunk_bytes=1024, chunk_pause_every=interval, chunk_pause_seconds=seconds)
    fake = FakeColab(payload, ("L4",))
    delays = []

    async def sleep(delay):
        delays.append((delay, sum(name == "execute_code" for name, _ in fake.calls)))

    assert payload.chunk_count == chunks
    assert asyncio.run(run_payload(payload, fake.call, sleep=sleep))["runtimes_after_cleanup"] == []
    assert delays == [(seconds, at) for at in pause_after]


def test_default_and_max_chunks_fit_a_four_mib_request():
    raw = bytes(MAX_CHUNK_BYTES + 1)
    payload = Payload(raw, hashlib.sha256(raw).hexdigest(), "2023-12-29", 1)
    large = replace(payload, chunk_bytes=MAX_CHUNK_BYTES)
    assert payload.chunk_count > large.chunk_count == 2
    for candidate in (payload, large):
        for code in candidate.chunks():
            # The remaining JSON-RPC envelope contains only small fixed-size identifiers.
            assert len(json.dumps({"code": code}).encode()) + 2048 < 4 * 1024 * 1024
    with pytest.raises(ValueError, match="chunk size"):
        replace(payload, chunk_bytes=MAX_CHUNK_BYTES + 1)


def test_wait_for_capacity_retries_full_ladder_until_slot_opens_and_respects_deadline(tmp_path, monkeypatch):
    monkeypatch.setattr("bayn_research.playground.colab_runner.time.time", lambda: 1795920000)
    payload = payload_for(build_pack(tmp_path, synthetic=True))
    specs = [
        {"eligible": True, "key": {"accelerator": "A100", "shape": "SHAPE_HIGHMEM", "variant": "VARIANT_GPU"}},
        {"eligible": True, "key": {"accelerator": "L4", "shape": "SHAPE_STANDARD", "variant": "VARIANT_GPU"}},
    ]
    delays: list[float] = []

    async def record_sleep(seconds: float) -> None:
        delays.append(seconds)

    # Round 1: both specs saturated; Round 2: L4 opens up.
    fake = FakeColab(
        payload,
        (),
        specs=specs,
        reject_by_spec={
            ("A100", "SHAPE_HIGHMEM"): ("FAILED_PRECONDITION", "FAILED_PRECONDITION"),
            ("L4", "SHAPE_STANDARD"): ("FAILED_PRECONDITION",),
        },
    )
    result = asyncio.run(
        run_payload(
            payload,
            fake.call,
            accelerator="auto",
            lease_minutes=60,
            wait_for_capacity_seconds=180,
            capacity_retry_interval=60.0,
            sleep=record_sleep,
        )
    )
    assert result["accelerator"] == "L4"
    assert fake.attempts == ["A100", "L4", "A100", "L4"]
    assert 60.0 in delays

    # Exhausting wait_for_capacity_seconds fails closed with colab_accelerator_unavailable.
    always_full = FakeColab(
        payload,
        (),
        specs=specs,
        reject_by_spec={
            ("A100", "SHAPE_HIGHMEM"): ("FAILED_PRECONDITION", "FAILED_PRECONDITION", "FAILED_PRECONDITION"),
            ("L4", "SHAPE_STANDARD"): ("FAILED_PRECONDITION", "FAILED_PRECONDITION", "FAILED_PRECONDITION"),
        },
    )
    full_delays: list[float] = []

    async def record_full_sleep(seconds: float) -> None:
        full_delays.append(seconds)

    with pytest.raises(ColabFailure, match="colab_accelerator_unavailable"):
        asyncio.run(
            run_payload(
                payload,
                always_full.call,
                accelerator="auto",
                wait_for_capacity_seconds=100,
                capacity_retry_interval=60.0,
                sleep=record_full_sleep,
            )
        )
    assert full_delays.count(60.0) == 1
    assert any(0 < d <= 40.0 for d in full_delays)

    # Unconfirmed runtime creation NEVER waits/retries another capacity round.
    uncertain_delays: list[float] = []

    async def record_uncertain_sleep(seconds: float) -> None:
        uncertain_delays.append(seconds)

    uncertain = FakeColab(
        payload,
        (),
        specs=specs,
        reject_by_spec={("A100", "SHAPE_HIGHMEM"): ("colab_runtime_creation_unconfirmed", "FAILED_PRECONDITION")},
    )
    with pytest.raises(ColabFailure, match="colab_runtime_creation_unconfirmed"):
        asyncio.run(
            run_payload(
                payload,
                uncertain.call,
                accelerator="auto",
                wait_for_capacity_seconds=180,
                capacity_retry_interval=60.0,
                sleep=record_uncertain_sleep,
            )
        )
    assert uncertain.attempts == ["A100"]
    assert uncertain_delays == []

    uncertain_l4 = FakeColab(
        payload,
        (),
        specs=[{"eligible": True, "key": {"accelerator": "L4", "shape": "SHAPE_STANDARD", "variant": "VARIANT_GPU"}}],
        reject_by_spec={("L4", "SHAPE_STANDARD"): ("colab_runtime_creation_unconfirmed", "FAILED_PRECONDITION")},
    )
    with pytest.raises(ColabFailure, match="colab_runtime_creation_unconfirmed"):
        asyncio.run(
            run_payload(
                payload,
                uncertain_l4.call,
                accelerator="L4",
                wait_for_capacity_seconds=180,
                capacity_retry_interval=60.0,
                sleep=record_uncertain_sleep,
            )
        )
    assert uncertain_l4.attempts == ["L4", "L4"]
    assert 60.0 not in uncertain_delays


def test_wait_for_capacity_waits_on_gateway_runtime_limit_without_hammering_ladder(tmp_path, monkeypatch):
    monkeypatch.setattr("bayn_research.playground.colab_runner.time.time", lambda: 1795920000)
    payload = payload_for(build_pack(tmp_path, synthetic=True))
    specs = [
        {"eligible": True, "key": {"accelerator": "A100", "shape": "SHAPE_HIGHMEM", "variant": "VARIANT_GPU"}},
        {"eligible": True, "key": {"accelerator": "L4", "shape": "SHAPE_STANDARD", "variant": "VARIANT_GPU"}},
    ]

    # Gateway runtime-slot limit breaks out of the round immediately, waits, then succeeds on round 2.
    delays: list[float] = []

    async def record_sleep(seconds: float) -> None:
        delays.append(seconds)

    gated = FakeColab(
        payload,
        (),
        specs=specs,
        reject_by_spec={("A100", "SHAPE_HIGHMEM"): ("colab_runtime_limit_reached",)},
    )
    result = asyncio.run(
        run_payload(
            payload,
            gated.call,
            accelerator="auto",
            wait_for_capacity_seconds=180,
            capacity_retry_interval=60.0,
            sleep=record_sleep,
        )
    )
    assert result["accelerator"] == "A100"
    assert gated.attempts == ["A100", "A100"]
    assert delays == [60.0]

    # Exhausting wait_for_capacity_seconds propagates colab_runtime_limit_reached cleanly.
    exhausted = FakeColab(
        payload,
        (),
        specs=[{"eligible": True, "key": {"accelerator": "L4", "shape": "SHAPE_STANDARD", "variant": "VARIANT_GPU"}}],
        reject_by_spec={
            ("L4", "SHAPE_STANDARD"): (
                "colab_runtime_limit_reached",
                "colab_runtime_limit_reached",
                "colab_runtime_limit_reached",
            )
        },
    )
    exhausted_delays: list[float] = []

    async def record_exhausted(seconds: float) -> None:
        exhausted_delays.append(seconds)

    with pytest.raises(ColabFailure, match="colab_runtime_limit_reached"):
        asyncio.run(
            run_payload(
                payload,
                exhausted.call,
                accelerator="L4",
                wait_for_capacity_seconds=100,
                capacity_retry_interval=60.0,
                sleep=record_exhausted,
            )
        )
    assert exhausted.attempts == ["L4", "L4", "L4"]
    assert exhausted_delays[0] == 60.0
    assert 0 < exhausted_delays[1] <= 40.0

    # Unconfirmed creation followed by colab_runtime_limit_reached NEVER waits; it fails closed as unconfirmed.
    uncertain_limit = FakeColab(
        payload,
        (),
        specs=[{"eligible": True, "key": {"accelerator": "L4", "shape": "SHAPE_STANDARD", "variant": "VARIANT_GPU"}}],
        reject_by_spec={
            ("L4", "SHAPE_STANDARD"): ("colab_runtime_creation_unconfirmed", "colab_runtime_limit_reached")
        },
    )
    uncertain_delays: list[float] = []

    async def record_uncertain(seconds: float) -> None:
        uncertain_delays.append(seconds)

    with pytest.raises(ColabFailure, match="colab_runtime_creation_unconfirmed"):
        asyncio.run(
            run_payload(
                payload,
                uncertain_limit.call,
                accelerator="L4",
                wait_for_capacity_seconds=180,
                capacity_retry_interval=60.0,
                sleep=record_uncertain,
            )
        )
    assert uncertain_limit.attempts == ["L4", "L4"]
    assert 60.0 not in uncertain_delays


def _http_502() -> ColabFailure:
    return _mcp_failure(
        McpError(
            ErrorData(
                code=-32000,
                message="Colab returned HTTP 502.",
                data={"code": "colab_upstream_error", "errorCode": "UPSTREAM_ERROR"},
            )
        )
    )


class LocalRuntimeFakeColab:
    """Fake Colab MCP transport executing cells locally in isolated per-session namespaces."""

    def __init__(
        self,
        *,
        fail_launch_after: bool = False,
        fail_launch_before: bool = False,
        fail_primary_after: bool = False,
        fail_poll_on_primary: int = 0,
        fail_all_helpers: bool = False,
        return_helper_name: bool = True,
        on_after=None,
    ):
        self.fail_launch_after = fail_launch_after
        self.fail_launch_before = fail_launch_before
        self.fail_primary_after = fail_primary_after
        self.fail_poll_on_primary = fail_poll_on_primary
        self.fail_all_helpers = fail_all_helpers
        self.return_helper_name = return_helper_name
        self.on_after = on_after
        self.calls: list[tuple[str, dict]] = []
        self.execute_calls: list[dict] = []
        self.runtime: str | None = None
        self.primary: str | None = None
        self.sessions: dict[str, dict] = {}
        self.helpers: list[str] = []
        self.deleted: list[str] = []
        self._seq = 0
        self._launched = False
        self._poll_fails = 0

    def _exec(self, ns: dict, code: str) -> dict:
        out, err = io.StringIO(), io.StringIO()
        with redirect_stdout(out), redirect_stderr(err):
            try:
                exec(compile(code, "<fake-colab>", "exec"), ns)
            except Exception as exc:
                return {"executionError": {"name": type(exc).__name__, "value": str(exc)}}
        return {"stdout": out.getvalue(), "stderr": err.getvalue()}

    async def call(self, name: str, args: dict) -> dict:
        self.calls.append((name, dict(args)))
        if name == "list_runtimes":
            return {"runtimes": [{"name": self.runtime}] if self.runtime else []}
        if name == "list_runtime_specs":
            spec = {"accelerator": "T4", "shape": "SHAPE_STANDARD", "variant": "VARIANT_GPU"}
            return {"runtimeSpecs": [{"eligible": True, "key": spec}]}
        if name == "create_runtime":
            self.runtime = f"runtimes/run-1234567890ab-{args['runtimeId']}"
            return {"name": self.runtime}
        if name == "create_session":
            assert args["parent"] == self.runtime
            self.primary = f"{self.runtime}/sessions/{args['sessionId']}"
            self.sessions[self.primary] = {}
            return {"name": self.primary}
        if name == "delete_session":
            sess = args["name"]
            assert sess.startswith(f"{self.runtime}/sessions/")
            self.deleted.append(sess)
            self.sessions.pop(sess, None)
            return {}
        if name == "delete_runtime":
            assert args == {"name": self.runtime, "allowMissing": True}
            self.runtime = None
            self.sessions.clear()
            return {}
        if name == "execute_code":
            has_s, has_r = "session" in args, "runtime" in args
            assert has_s ^ has_r
            self.execute_calls.append(dict(args))
            code = args["code"]
            is_launch = "O_EXCL" in code
            is_status = "launch.json" in code and not is_launch
            if has_r:
                assert args["runtime"] == self.runtime and "executionId" not in args
                if self.fail_all_helpers:
                    raise _http_502()
                self._seq += 1
                helper = f"{self.runtime}/sessions/helper-{self._seq}"
                self.sessions[helper] = {}
                reply = self._exec(self.sessions[helper], code)
                if self.return_helper_name:
                    self.helpers.append(helper)
                    reply["session"] = helper
                if self.on_after:
                    self.on_after(args, reply)
                return reply
            sess = args["session"]
            assert sess in self.sessions and len(args.get("executionId", "")) == 36
            if is_launch and self.fail_launch_before:
                raise _http_502()
            if sess == self.primary and self._launched and self.fail_primary_after:
                raise _http_502()
            if sess == self.primary and is_status and self._poll_fails < self.fail_poll_on_primary:
                self._poll_fails += 1
                raise _http_502()
            reply = self._exec(self.sessions[sess], code)
            if is_launch:
                self._launched = True
            if self.on_after:
                self.on_after(args, reply)
            if is_launch and self.fail_launch_after:
                raise _http_502()
            return reply
        pytest.fail(f"unexpected tool: {name}")

    def assert_clean(self) -> None:
        assert self.runtime is None and self.sessions == {}
        assert [n for n, _ in self.calls[-2:]] == ["delete_runtime", "list_runtimes"]
        if self.primary:
            assert self.primary in self.deleted
        for helper in self.helpers:
            assert helper in self.deleted


def test_http_502_503_504_status_classification():
    assert _colab_status("Colab returned HTTP 502.") == "colab_upstream_error"
    assert _colab_status("502 Bad Gateway") == "colab_upstream_error"
    assert _colab_status("Colab returned HTTP 503.") == "UNAVAILABLE"
    assert _colab_status("HTTP 504 Gateway Timeout") == "DEADLINE_EXCEEDED"
    assert _http_502().code == "colab_upstream_error"
    assert (
        _mcp_failure(McpError(ErrorData(code=-32000, message="Colab returned HTTP 502."))).code
        == "colab_upstream_error"
    )


def test_job_502_after_launch_recovers_via_helper_and_simulates_599s_w17_2(tmp_path):
    # 1. Live subprocess: launch returns 502 after start, primary stays 502, single helper reads outputs & cleans up.
    counter = tmp_path / "runs.log"
    input_sha = hashlib.sha256(b"w17-2-input").hexdigest()
    expected = json.dumps({"experiment": "W17-2", "sharpe": 1.42}, sort_keys=True).encode("utf-8")
    state_root = tmp_path / "state-live"
    staged_work = state_root / "bayn-run-w172_t4_run_01" / "work"
    code = (
        f"import time\nfrom pathlib import Path\nfrom staged_helper import SHARPE\n"
        f"with Path({str(counter)!r}).open('a') as f: f.write('1\\n')\n"
        f"assert SHARPE == 1.42\n"
        f"time.sleep(0.1)\nPath('metrics.json').write_bytes({expected!r})\nPath('empty.bin').write_bytes(b'')\n"
    )

    async def stage_helper(execute):
        await execute(
            f"from pathlib import Path\nPath({str(staged_work)!r}).mkdir(parents=True, exist_ok=True)\n"
            f"Path({str(staged_work / 'staged_helper.py')!r}).write_text('SHARPE = 1.42\\n')\n"
        )

    async def read_via_helper(execute, receipt):
        target = staged_work / "metrics.json"
        return json.loads(
            (await execute(f"from pathlib import Path\nprint(Path({str(target)!r}).read_text())"))["stdout"]
        )

    fake = LocalRuntimeFakeColab(fail_launch_after=True, fail_primary_after=True)
    res = asyncio.run(
        run_job(
            code,
            fake.call,
            input_sha256=input_sha,
            run_id="w172_t4_run_01",
            outputs=("metrics.json", "empty.bin"),
            prepare=stage_helper,
            on_complete=read_via_helper,
            state_root=str(state_root),
            accelerator="T4",
            max_run_seconds=30.0,
            poll_interval_seconds=0.04,
            sleep=asyncio.sleep,
        )
    )
    assert counter.read_text().splitlines() == ["1"]
    assert len([a for a in fake.execute_calls if "O_EXCL" in a["code"]]) == 1
    assert len([a for a in fake.execute_calls if "runtime" in a]) == 1
    assert len(fake.helpers) == 1
    assert all(len(a["code"].encode()) < 4096 for a in fake.execute_calls if "O_EXCL" not in a["code"])
    assert res["exit_code"] == 0 and res["recovered_via_helper_session"] is True
    assert res["completed"] == {"experiment": "W17-2", "sharpe": 1.42}
    assert res["files"] == {
        "metrics.json": {"size": len(expected), "sha256": hashlib.sha256(expected).hexdigest()},
        "empty.bin": {"size": 0, "sha256": hashlib.sha256(b"").hexdigest()},
    }
    fake.assert_clean()

    # 2. Virtual-clock W17-2: T4 finishes at 599s after 300s 502 cutoff; 10 short 30s polls on 1 reused helper session.
    w_root = tmp_path / "state-w17"
    run_id = "w17_2_t4_599s"
    run_dir, work_dir = w_root / f"bayn-run-{run_id}", w_root / f"bayn-run-{run_id}" / "work"
    w_code = "print('w17')\n"
    spec_sha = _job_spec_sha256(
        run_id, input_sha, hashlib.sha256(w_code.encode()).hexdigest(), ("receipt.json",), str(work_dir)
    )
    now, launches = [0.0], 0
    fake_w = LocalRuntimeFakeColab(fail_primary_after=True)

    async def v_sleep(sec: float) -> None:
        now[0] += sec
        if now[0] >= 599.0 and not (run_dir / "done.json").exists():
            work_dir.mkdir(parents=True, exist_ok=True)
            (work_dir / "receipt.json").write_bytes(expected)
            done = {
                "schema": "bayn.colab.run-result.v1",
                "run_id": run_id,
                "input_sha256": input_sha,
                "spec_sha256": spec_sha,
                "exit_code": 0,
                "timed_out": False,
                "error": None,
                "elapsed_seconds": 599.0,
                "files": {"receipt.json": {"size": len(expected), "sha256": hashlib.sha256(expected).hexdigest()}},
            }
            (run_dir / "done.json").write_text(json.dumps(done))

    async def w_transport(name: str, args: dict) -> dict:
        nonlocal launches
        if name == "execute_code" and "O_EXCL" in args["code"]:
            launches += 1
            fake_w.execute_calls.append(dict(args))
            fake_w._launched = True
            work_dir.mkdir(parents=True, exist_ok=True)
            pid = os.getpid()
            pstat = Path(f"/proc/{pid}/stat")
            st = pstat.read_text("ascii").rsplit(")", 1)[1].split()[19] if pstat.exists() else None
            meta = {"run_id": run_id, "input_sha256": input_sha, "spec_sha256": spec_sha}
            (run_dir / "launch.json").write_text(json.dumps(meta))
            (run_dir / "started.json").write_text(json.dumps({**meta, "pid": pid, "pid_starttime": st}))
            now[0] += 300.0
            raise _http_502()
        return await fake_w.call(name, args)

    w_res = asyncio.run(
        run_job(
            w_code,
            w_transport,
            input_sha256=input_sha,
            run_id=run_id,
            outputs=("receipt.json",),
            state_root=str(w_root),
            accelerator="T4",
            max_run_seconds=900.0,
            poll_interval_seconds=30.0,
            sleep=v_sleep,
            clock=lambda: now[0],
        )
    )
    assert launches == 1 and now[0] == 600.0 and w_res["polls"] == 10 and len(fake_w.helpers) == 1
    fake_w.assert_clean()


def test_job_no_replay_on_prelaunch_502_idempotency_rate_limit_and_helper_bounds(tmp_path):
    input_sha = hashlib.sha256(b"bounds").hexdigest()

    # 1. 502 before launch hits disk -> fail closed without blind replay.
    never_ran = tmp_path / "never.log"
    fake_pre = LocalRuntimeFakeColab(fail_launch_before=True, fail_primary_after=True)
    with pytest.raises(ColabFailure, match="colab_launch_unconfirmed"):
        asyncio.run(
            run_job(
                f"from pathlib import Path\nPath({str(never_ran)!r}).write_text('x')\n",
                fake_pre.call,
                input_sha256=input_sha,
                run_id="before502_01",
                state_root=str(tmp_path / "s-pre"),
                accelerator="T4",
                max_run_seconds=10.0,
                poll_interval_seconds=0.05,
                sleep=_no_delay,
            )
        )
    assert not never_ran.exists() and len([a for a in fake_pre.execute_calls if "O_EXCL" in a["code"]]) == 1
    fake_pre.assert_clean()

    # 2. Direct double execution of launch code for same run_id runs worker strictly once.
    counter = tmp_path / "idemp.log"
    sdir = tmp_path / "bayn-run-idemp_01"
    wdir = sdir / "work"
    tcode = (
        "import time\nfrom pathlib import Path\n"
        f"with Path({str(counter)!r}).open('a') as f: f.write('1\\n')\n"
        "time.sleep(0.1)\n"
    )
    csha = hashlib.sha256(tcode.encode()).hexdigest()
    spec = {
        "run_id": "idemp_01",
        "input_sha256": input_sha,
        "spec_sha256": _job_spec_sha256("idemp_01", input_sha, csha, (), str(wdir)),
        "state_dir": str(sdir),
        "work_dir": str(wdir),
        "outputs": [],
        "max_run_seconds": 15.0,
    }
    lsrc = _job_launch_code(spec, tcode, csha)
    for _ in range(2):
        with redirect_stdout(io.StringIO()):
            exec(compile(lsrc, "<launch>", "exec"), {})
    for _ in range(100):
        if (sdir / "done.json").exists():
            break
        asyncio.run(asyncio.sleep(0.02))
    assert (sdir / "done.json").exists() and counter.read_text().splitlines() == ["1"]

    # 3. Pre-launch HTTP 429 retries same executionId without burning max_run_seconds; mid-poll 502 fails over.
    launch_ids, delays, rl_hits = [], [], 0
    fake_rl = LocalRuntimeFakeColab(fail_poll_on_primary=1)

    async def rec_sleep(sec: float) -> None:
        delays.append(sec)
        if sec < 1.0:
            await asyncio.sleep(sec)

    async def rl_transport(name: str, args: dict) -> dict:
        nonlocal rl_hits
        if name == "execute_code" and "O_EXCL" in args["code"]:
            launch_ids.append(args["executionId"])
            if rl_hits < 2:
                rl_hits += 1
                raise ColabFailure("RATE_LIMITED")
        return await fake_rl.call(name, args)

    res = asyncio.run(
        run_job(
            "import time\nfrom pathlib import Path\ntime.sleep(0.08)\nPath('ok.txt').write_text('ok')\n",
            rl_transport,
            input_sha256=input_sha,
            run_id="rl_mid502_01",
            outputs=("ok.txt",),
            state_root=str(tmp_path / "s-rl"),
            accelerator="T4",
            max_run_seconds=15.0,
            poll_interval_seconds=0.04,
            sleep=rec_sleep,
        )
    )
    assert launch_ids == [launch_ids[0]] * 3 and delays[:2] == [15.0, 30.0] and res["recovered_via_helper_session"]
    fake_rl.assert_clean()

    # 4. Broken helpers respect max_helper_sessions; anonymous runtime-only helpers can poll > max_helper_sessions.
    fake_lim = LocalRuntimeFakeColab(fail_launch_after=True, fail_all_helpers=True)
    with pytest.raises(ColabFailure, match="colab_upstream_error"):
        asyncio.run(
            run_job(
                "print(1)\n",
                fake_lim.call,
                input_sha256=input_sha,
                run_id="hlim_0001",
                state_root=str(tmp_path / "s-lim"),
                accelerator="T4",
                max_run_seconds=10.0,
                poll_interval_seconds=0.05,
                max_helper_sessions=2,
                sleep=_no_delay,
            )
        )
    assert len([a for a in fake_lim.execute_calls if "runtime" in a]) == 2
    fake_lim.assert_clean()

    fake_anon = LocalRuntimeFakeColab(fail_launch_after=True, fail_primary_after=True, return_helper_name=False)
    anon = asyncio.run(
        run_job(
            "import time\ntime.sleep(0.12)\n",
            fake_anon.call,
            input_sha256=input_sha,
            run_id="anon_0001",
            state_root=str(tmp_path / "s-anon"),
            accelerator="T4",
            max_run_seconds=10.0,
            poll_interval_seconds=0.02,
            max_helper_sessions=2,
            sleep=asyncio.sleep,
        )
    )
    assert anon["polls"] >= 3 and anon["recovered_via_helper_session"]
    fake_anon.assert_clean()


def test_job_failure_killed_worker_and_timeouts_fail_closed_with_cleanup(tmp_path):
    input_sha = hashlib.sha256(b"fail-timeout").hexdigest()

    # 1. Non-zero exit -> atomic done.json records exit_code=7 and empty files.
    fake_fail = LocalRuntimeFakeColab()
    with pytest.raises(ColabFailure, match=r"colab_execution_failed.*exit_code=7"):
        asyncio.run(
            run_job(
                "import sys\nfrom pathlib import Path\nPath('out.txt').write_text('p')\nsys.exit(7)\n",
                fake_fail.call,
                input_sha256=input_sha,
                run_id="exit7_0001",
                outputs=("out.txt",),
                state_root=str(tmp_path / "s-fail"),
                accelerator="T4",
                max_run_seconds=15.0,
                poll_interval_seconds=0.03,
                sleep=asyncio.sleep,
            )
        )
    done = json.loads((tmp_path / "s-fail" / "bayn-run-exit7_0001" / "done.json").read_text())
    assert done["exit_code"] == 7 and done["files"] == {}
    fake_fail.assert_clean()

    # 2. Abruptly killed runner (SIGKILL) -> detected via /proc without restarting.
    s_kill, killed = tmp_path / "s-kill", False

    def kill_once(args, _reply):
        nonlocal killed
        if not killed and "O_EXCL" in args["code"]:
            os.killpg(json.loads((s_kill / "bayn-run-kill_0001" / "started.json").read_text())["pid"], signal.SIGKILL)
            killed = True

    fake_kill = LocalRuntimeFakeColab(on_after=kill_once)
    with pytest.raises(ColabFailure, match="colab_worker_exited_without_result"):
        asyncio.run(
            run_job(
                "import time\ntime.sleep(10)\n",
                fake_kill.call,
                input_sha256=input_sha,
                run_id="kill_0001",
                state_root=str(s_kill),
                accelerator="T4",
                max_run_seconds=15.0,
                poll_interval_seconds=0.04,
                sleep=asyncio.sleep,
            )
        )
    assert killed and len([a for a in fake_kill.execute_calls if "O_EXCL" in a["code"]]) == 1
    fake_kill.assert_clean()

    # 3. Remote timeout -> kills leader and any SIGTERM-ignoring process-group worker, writes timed_out done.json.
    s_rem = tmp_path / "s-rem-to"
    grandchild_pid_file = tmp_path / "grandchild.pid"
    grandchild_sigterm_file = tmp_path / "grandchild.sigterm"
    worker_src = (
        "import os, signal, time\n"
        "from pathlib import Path\n"
        f"signal.signal(signal.SIGTERM, lambda *_: Path({str(grandchild_sigterm_file)!r}).write_text('ignored'))\n"
        f"Path({str(grandchild_pid_file)!r}).write_text(str(os.getpid()))\n"
        "time.sleep(30)\n"
    )
    stubborn_task = (
        f"import subprocess, sys, time\nsubprocess.Popen([sys.executable, '-c', {worker_src!r}])\ntime.sleep(30)\n"
    )
    fake_rem = LocalRuntimeFakeColab()
    with pytest.raises(ColabFailure, match="colab_run_timeout"):
        asyncio.run(
            run_job(
                stubborn_task,
                fake_rem.call,
                input_sha256=input_sha,
                run_id="remto_0001",
                state_root=str(s_rem),
                accelerator="T4",
                max_run_seconds=1.0,
                poll_interval_seconds=0.05,
                sleep=asyncio.sleep,
            )
        )
    rem_done = json.loads((s_rem / "bayn-run-remto_0001" / "done.json").read_text())
    assert rem_done["timed_out"] is True and rem_done["exit_code"] == 124
    assert grandchild_sigterm_file.read_text() == "ignored"
    grandchild_pid = int(grandchild_pid_file.read_text().strip())
    try:
        state = Path(f"/proc/{grandchild_pid}/stat").read_text().rsplit(")", 1)[1].split()[0]
    except FileNotFoundError:
        with pytest.raises(ProcessLookupError):
            os.kill(grandchild_pid, 0)
    else:
        assert state in {"Z", "X"}
    fake_rem.assert_clean()

    # 4. Client poll deadline timeout via virtual clock.
    s_cli, now, sleeps = tmp_path / "s-cli-to", [1000.0], []
    fake_cli = LocalRuntimeFakeColab()

    async def v_sleep(sec: float) -> None:
        sleeps.append(sec)
        now[0] += sec

    async def stuck_running(name: str, args: dict) -> dict:
        if name == "execute_code" and "O_EXCL" not in args["code"]:
            st = json.loads((s_cli / "bayn-run-clito_0001" / "started.json").read_text())
            return {"stdout": "BAYN_JOB_JSON:" + json.dumps({"state": "running", "started": st})}
        return await fake_cli.call(name, args)

    with pytest.raises(ColabFailure, match="colab_run_timeout"):
        asyncio.run(
            run_job(
                "import time\ntime.sleep(30)\n",
                stuck_running,
                input_sha256=input_sha,
                run_id="clito_0001",
                state_root=str(s_cli),
                accelerator="T4",
                max_run_seconds=5.0,
                poll_interval_seconds=1.0,
                sleep=v_sleep,
                clock=lambda: now[0],
            )
        )
    with suppress(ProcessLookupError):
        os.killpg(json.loads((s_cli / "bayn-run-clito_0001" / "started.json").read_text())["pid"], signal.SIGKILL)
    assert sum(sleeps) >= 10.0
    fake_cli.assert_clean()


def test_job_stale_file_stale_state_and_input_validation_rejection(tmp_path):
    input_sha, other_sha = hashlib.sha256(b"stale-a").hexdigest(), hashlib.sha256(b"stale-b").hexdigest()

    # 1. Pre-existing output in work_dir before launch -> rejected before worker runs.
    work_pre, ran = tmp_path / "work-pre", tmp_path / "ran"
    work_pre.mkdir()
    (work_pre / "result.json").write_text('{"stale": true}')
    fake_pre = LocalRuntimeFakeColab()
    with pytest.raises(ColabFailure, match="colab_stale_output"):
        asyncio.run(
            run_job(
                f"from pathlib import Path\nPath({str(ran)!r}).write_text('1')\n",
                fake_pre.call,
                input_sha256=input_sha,
                run_id="stale_pre_01",
                outputs=("result.json",),
                work_dir=str(work_pre),
                state_root=str(tmp_path / "s-pre"),
                accelerator="T4",
                max_run_seconds=10.0,
                poll_interval_seconds=0.02,
                sleep=asyncio.sleep,
            )
        )
    assert not ran.exists()
    fake_pre.assert_clean()

    # 2. Stale done.json (wrong input_sha256) and corrupt done.json -> rejected as colab_stale_state.
    for rid, raw_done in (
        (
            "stale_done_01",
            json.dumps(
                {
                    "schema": "bayn.colab.run-result.v1",
                    "run_id": "stale_done_01",
                    "input_sha256": other_sha,
                    "spec_sha256": "0" * 64,
                    "exit_code": 0,
                    "timed_out": False,
                    "error": None,
                    "files": {"result.json": {"size": 2, "sha256": hashlib.sha256(b"{}").hexdigest()}},
                }
            ),
        ),
        ("corrupt_0001", "{truncated"),
    ):
        s_dir = tmp_path / f"s-{rid}"
        r_dir = s_dir / f"bayn-run-{rid}"
        (r_dir / "work").mkdir(parents=True)
        (r_dir / "work" / "result.json").write_text("{}")
        (r_dir / "done.json").write_text(raw_done)
        fake_s = LocalRuntimeFakeColab()
        with pytest.raises(ColabFailure, match="colab_stale_state"):
            asyncio.run(
                run_job(
                    "print(1)\n",
                    fake_s.call,
                    input_sha256=input_sha,
                    run_id=rid,
                    outputs=("result.json",),
                    state_root=str(s_dir),
                    accelerator="T4",
                    max_run_seconds=10.0,
                    poll_interval_seconds=0.02,
                    sleep=asyncio.sleep,
                )
            )
        fake_s.assert_clean()

    # 3. Output overwritten on disk AFTER done.json -> checksum mismatch rejected.
    s_tamp, tampered = tmp_path / "s-tamp", False
    fake_t = LocalRuntimeFakeColab()

    async def tamper(name: str, args: dict) -> dict:
        nonlocal tampered
        if name == "execute_code" and "O_EXCL" not in args["code"] and not tampered:
            dp = s_tamp / "bayn-run-tamper_01" / "done.json"
            for _ in range(100):
                if dp.exists():
                    break
                await asyncio.sleep(0.01)
            (s_tamp / "bayn-run-tamper_01" / "work" / "result.json").write_bytes(b'{"stale": 999}')
            tampered = True
        return await fake_t.call(name, args)

    with pytest.raises(ColabFailure, match="colab_output_checksum_mismatch"):
        asyncio.run(
            run_job(
                "from pathlib import Path\nPath('result.json').write_bytes(b'{\"fresh\": 1}')\n",
                tamper,
                input_sha256=input_sha,
                run_id="tamper_01",
                outputs=("result.json",),
                state_root=str(s_tamp),
                accelerator="T4",
                max_run_seconds=10.0,
                poll_interval_seconds=0.02,
                sleep=asyncio.sleep,
            )
        )
    assert tampered
    fake_t.assert_clean()

    # 4. Missing output or symlink escaping work_dir -> rejected as colab_output_missing.
    outside = tmp_path / "outside.txt"
    outside.write_text("secret")
    for rid, body in (
        ("missing_01", "print('no output')\n"),
        ("symlink_01", f"import os\nos.symlink({str(outside)!r}, 'expected.json')\n"),
    ):
        fake_m = LocalRuntimeFakeColab()
        with pytest.raises(ColabFailure, match="colab_output_missing"):
            asyncio.run(
                run_job(
                    body,
                    fake_m.call,
                    input_sha256=input_sha,
                    run_id=rid,
                    outputs=("expected.json",),
                    state_root=str(tmp_path / f"s-{rid}"),
                    accelerator="T4",
                    max_run_seconds=10.0,
                    poll_interval_seconds=0.02,
                    sleep=asyncio.sleep,
                )
            )
        fake_m.assert_clean()

    # 5. Upfront validation rejects bad inputs and insufficient lease headroom before touching Colab.
    fake_v = LocalRuntimeFakeColab()
    for kwargs, pattern in (
        ({"input_sha256": "bad"}, "input_sha256"),
        ({"input_sha256": input_sha, "run_id": "../bad"}, "run_id"),
        ({"input_sha256": input_sha, "outputs": ("../escape",)}, "outputs"),
        ({"input_sha256": input_sha, "max_run_seconds": 0}, "max_run_seconds"),
        ({"input_sha256": input_sha, "max_run_seconds": 1800}, "max_run_seconds"),
        ({"input_sha256": input_sha, "lease_minutes": 10, "max_run_seconds": 500}, "max_run_seconds"),
        ({"input_sha256": input_sha, "lease_minutes": 1, "poll_interval_seconds": 15}, "insufficient headroom"),
        ({"input_sha256": input_sha, "lease_minutes": 0}, "Colab lease"),
    ):
        with pytest.raises(ValueError, match=pattern):
            asyncio.run(run_job("print(1)", fake_v.call, **kwargs))
    assert fake_v.calls == []

    # Default max_run_seconds scales below lease_minutes minus poll grace and lifecycle headroom.
    s_lease = tmp_path / "s-lease-default"
    fake_lease = LocalRuntimeFakeColab()
    res_lease = asyncio.run(
        run_job(
            "print('ok')\n",
            fake_lease.call,
            input_sha256=input_sha,
            run_id="lease_0001",
            state_root=str(s_lease),
            accelerator="T4",
            lease_minutes=10,
            poll_interval_seconds=0.02,
            sleep=asyncio.sleep,
        )
    )
    assert res_lease["exit_code"] == 0
    launch_spec = json.loads((s_lease / "bayn-run-lease_0001" / "launch.json").read_text())
    assert launch_spec["max_run_seconds"] == pytest.approx(295.0)
    fake_lease.assert_clean()
