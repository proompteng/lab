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
    MIN_READBACK_CHUNK_BYTES,
    ColabFailure,
    Payload,
    _colab_status,
    _detached_launch_code,
    _detached_spec_sha256,
    _mcp_failure,
    payload_for,
    run_detached,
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


def _http_502_failure() -> ColabFailure:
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
    """Fake Colab MCP transport that runs real remote Python cells locally with isolated per-session namespaces."""

    def __init__(
        self,
        *,
        fail_launch_after_exec: bool = False,
        fail_launch_before_exec: bool = False,
        fail_primary_after_launch: bool = False,
        fail_poll_on_primary: int = 0,
        fail_helper_readback_once: bool = False,
        fail_all_helpers: bool = False,
        return_helper_session_name: bool = True,
        on_after_execute=None,
    ):
        self.fail_launch_after_exec = fail_launch_after_exec
        self.fail_launch_before_exec = fail_launch_before_exec
        self.fail_primary_after_launch = fail_primary_after_launch
        self.fail_poll_on_primary = fail_poll_on_primary
        self.fail_helper_readback_once = fail_helper_readback_once
        self.fail_all_helpers = fail_all_helpers
        self.return_helper_session_name = return_helper_session_name
        self.on_after_execute = on_after_execute

        self.calls: list[tuple[str, dict]] = []
        self.execute_calls: list[dict] = []
        self.runtime: str | None = None
        self.primary_session: str | None = None
        self.sessions: dict[str, dict] = {}
        self.opened_helpers: list[str] = []
        self.deleted_sessions: list[str] = []
        self._helper_seq = 0
        self._launched = False
        self._primary_poll_failures = 0
        self._helper_readback_failed = False

    def _run_in_namespace(self, namespace: dict, code: str) -> dict:
        stdout, stderr = io.StringIO(), io.StringIO()
        with redirect_stdout(stdout), redirect_stderr(stderr):
            try:
                exec(compile(code, "<fake-colab-cell>", "exec"), namespace)
            except Exception as exc:
                return {"executionError": {"name": type(exc).__name__, "value": str(exc)}}
        return {"stdout": stdout.getvalue(), "stderr": stderr.getvalue()}

    async def call(self, name: str, args: dict) -> dict:
        self.calls.append((name, dict(args)))
        if name == "list_runtimes":
            return {"runtimes": [{"name": self.runtime}] if self.runtime else []}
        if name == "list_runtime_specs":
            return {
                "runtimeSpecs": [
                    {
                        "eligible": True,
                        "key": {"accelerator": "T4", "shape": "SHAPE_STANDARD", "variant": "VARIANT_GPU"},
                    }
                ]
            }
        if name == "create_runtime":
            self.runtime = f"runtimes/run-1234567890ab-{args['runtimeId']}"
            return {"name": self.runtime}
        if name == "create_session":
            assert args["parent"] == self.runtime
            sess = f"{self.runtime}/sessions/{args['sessionId']}"
            self.primary_session = sess
            self.sessions[sess] = {}
            return {"name": sess}
        if name == "delete_session":
            sess = args["name"]
            assert sess.startswith(f"{self.runtime}/sessions/")
            self.deleted_sessions.append(sess)
            self.sessions.pop(sess, None)
            return {}
        if name == "delete_runtime":
            assert args == {"name": self.runtime, "allowMissing": True}
            self.runtime = None
            self.sessions.clear()
            return {}
        if name == "execute_code":
            # Enforce the real Colab MCP execute_code contract: exactly one of session or runtime.
            has_session = "session" in args
            has_runtime = "runtime" in args
            assert has_session ^ has_runtime, f"execute_code must set exactly one target: {list(args)}"
            self.execute_calls.append(dict(args))
            code = args["code"]
            is_launch = "launch.claim" in code and "O_EXCL" in code
            is_status = "launch.claim" in code and "O_EXCL" not in code
            is_readback = "BAYN_CHUNK_B64:" in code

            if has_runtime:
                assert args["runtime"] == self.runtime
                assert "executionId" not in args
                if self.fail_all_helpers:
                    raise _http_502_failure()
                self._helper_seq += 1
                helper_name = f"{self.runtime}/sessions/helper-{self._helper_seq}"
                self.sessions[helper_name] = {}
                reply = self._run_in_namespace(self.sessions[helper_name], code)
                if self.return_helper_session_name:
                    self.opened_helpers.append(helper_name)
                    reply["session"] = helper_name
                if self.on_after_execute is not None:
                    self.on_after_execute(args, reply)
                return reply

            sess = args["session"]
            assert sess in self.sessions, f"unknown session {sess}"
            assert isinstance(args.get("executionId"), str) and len(args["executionId"]) == 36
            if is_launch and self.fail_launch_before_exec:
                raise _http_502_failure()
            if sess == self.primary_session and self._launched and self.fail_primary_after_launch:
                raise _http_502_failure()
            if sess == self.primary_session and is_status and self._primary_poll_failures < self.fail_poll_on_primary:
                self._primary_poll_failures += 1
                raise _http_502_failure()
            if (
                sess != self.primary_session
                and is_readback
                and self.fail_helper_readback_once
                and not self._helper_readback_failed
            ):
                self._helper_readback_failed = True
                raise _http_502_failure()

            reply = self._run_in_namespace(self.sessions[sess], code)
            if is_launch:
                self._launched = True
            if self.on_after_execute is not None:
                self.on_after_execute(args, reply)
            if is_launch and self.fail_launch_after_exec:
                raise _http_502_failure()
            return reply
        pytest.fail(f"unexpected tool: {name}")

    def assert_cleaned_up(self) -> None:
        assert self.runtime is None
        assert self.sessions == {}
        assert self.calls[-2:] == [("delete_runtime", self.calls[-2][1]), ("list_runtimes", {})]
        if self.primary_session is not None:
            assert self.primary_session in self.deleted_sessions
        for helper in self.opened_helpers:
            assert helper in self.deleted_sessions


def test_http_502_503_504_status_classification():
    assert _colab_status("Colab returned HTTP 502.") == "colab_upstream_error"
    assert _colab_status("502 Bad Gateway") == "colab_upstream_error"
    assert _colab_status("Colab returned HTTP 503.") == "UNAVAILABLE"
    assert _colab_status("HTTP 504 Gateway Timeout") == "DEADLINE_EXCEEDED"
    assert _http_502_failure().code == "colab_upstream_error"
    plain_502 = McpError(ErrorData(code=-32000, message="Colab returned HTTP 502."))
    assert _mcp_failure(plain_502).code == "colab_upstream_error"


def test_detached_502_after_launch_recovers_via_helper_session_without_duplicate_compute(tmp_path):
    counter_path = tmp_path / "run-count.log"
    local_metrics = tmp_path / "local-metrics.json"
    local_weights = tmp_path / "local-weights.bin"
    input_sha = hashlib.sha256(b"w17-2-t4-input").hexdigest()
    expected_weights = bytes((i * 37) % 256 for i in range(MIN_READBACK_CHUNK_BYTES * 2 + 123))
    expected_metrics = json.dumps({"experiment": "W17-2", "sharpe": 1.42}, sort_keys=True).encode("utf-8")

    task_code = f"""\
import json, time
from pathlib import Path

with Path({str(counter_path)!r}).open("a", encoding="utf-8") as handle:
    handle.write("run\\n")
time.sleep(0.15)
Path("metrics.json").write_bytes({expected_metrics!r})
Path("weights.bin").write_bytes({expected_weights!r})
print("W17-2 complete")
"""
    fake = LocalRuntimeFakeColab(fail_launch_after_exec=True, fail_primary_after_launch=True)
    result = asyncio.run(
        run_job(
            task_code,
            fake.call,
            input_sha256=input_sha,
            run_id="w172_t4_run_01",
            outputs=("metrics.json", "weights.bin"),
            fetch={"metrics.json": local_metrics, "weights.bin": local_weights},
            state_root=str(tmp_path / "remote-state"),
            accelerator="T4",
            max_run_seconds=30.0,
            poll_interval_seconds=0.05,
            readback_chunk_bytes=MIN_READBACK_CHUNK_BYTES,
            sleep=asyncio.sleep,
        )
    )

    # Compute ran strictly once despite HTTP 502 after launch and repeated 502s on the primary session.
    assert counter_path.read_text(encoding="utf-8").splitlines() == ["run"]
    launch_calls = [args for args in fake.execute_calls if "O_EXCL" in args["code"]]
    assert len(launch_calls) == 1
    runtime_only_calls = [args for args in fake.execute_calls if "runtime" in args]
    assert len(runtime_only_calls) == 1
    assert len(fake.opened_helpers) == 1
    helper = fake.opened_helpers[0]
    helper_session_calls = [args for args in fake.execute_calls if args.get("session") == helper]
    assert len(helper_session_calls) >= 3  # Reused helper session for status checks and multi-chunk readback.
    # Every status/readback command stayed short.
    for args in fake.execute_calls[1:]:
        assert len(args["code"].encode("utf-8")) < 4096

    assert result["run_id"] == "w172_t4_run_01"
    assert result["input_sha256"] == input_sha
    assert result["exit_code"] == 0
    assert result["timed_out"] is False
    assert result["recovered_via_helper_session"] is True
    assert result["helper_sessions_used"] == 1
    assert result["accelerator"] == "T4"
    assert result["runtimes_after_cleanup"] == []
    assert result["files"] == {
        "metrics.json": {"size": len(expected_metrics), "sha256": hashlib.sha256(expected_metrics).hexdigest()},
        "weights.bin": {"size": len(expected_weights), "sha256": hashlib.sha256(expected_weights).hexdigest()},
    }
    assert local_metrics.read_bytes() == expected_metrics
    assert local_weights.read_bytes() == expected_weights
    fake.assert_cleaned_up()


def test_detached_502_before_launch_fails_closed_without_blind_replay(tmp_path):
    counter_path = tmp_path / "never-ran.log"
    input_sha = hashlib.sha256(b"before-launch-502").hexdigest()
    fake = LocalRuntimeFakeColab(fail_launch_before_exec=True, fail_primary_after_launch=True)

    with pytest.raises(ColabFailure, match="colab_launch_unconfirmed"):
        asyncio.run(
            run_job(
                f"from pathlib import Path\nPath({str(counter_path)!r}).write_text('ran')\n",
                fake.call,
                input_sha256=input_sha,
                run_id="before502_run_01",
                state_root=str(tmp_path / "remote-state"),
                accelerator="T4",
                max_run_seconds=10.0,
                poll_interval_seconds=0.05,
                sleep=_no_delay,
            )
        )

    # Never blindly replayed launch with a fresh executionId, and never executed task code.
    assert not counter_path.exists()
    launch_calls = [args for args in fake.execute_calls if "O_EXCL" in args["code"]]
    assert len(launch_calls) == 1
    assert len(fake.opened_helpers) == 1
    fake.assert_cleaned_up()


def test_detached_idempotent_launch_guard_never_restarts_same_run_id(tmp_path):
    counter_path = tmp_path / "idempotent-count.log"
    state_dir = tmp_path / "bayn-run-idemp_run_01"
    work_dir = state_dir / "work"
    input_sha = hashlib.sha256(b"idempotent-inputs").hexdigest()
    task_code = (
        f"import time\nfrom pathlib import Path\n"
        f"with Path({str(counter_path)!r}).open('a') as f: f.write('1\\n')\n"
        f"time.sleep(0.15)\nPath('out.txt').write_text('ok')\n"
    )
    code_sha = hashlib.sha256(task_code.encode("utf-8")).hexdigest()
    spec_sha = _detached_spec_sha256("idemp_run_01", input_sha, code_sha, ("out.txt",), str(work_dir))
    launch_src = _detached_launch_code(
        state_dir=str(state_dir),
        work_dir=str(work_dir),
        run_id="idemp_run_01",
        input_sha256=input_sha,
        code_sha256=code_sha,
        spec_sha256=spec_sha,
        outputs=("out.txt",),
        max_run_seconds=15.0,
        code=task_code,
    )

    outputs = []
    for _ in range(2):
        buf = io.StringIO()
        with redirect_stdout(buf):
            exec(compile(launch_src, "<launch>", "exec"), {})
        outputs.append(buf.getvalue().strip())

    # Wait for the single detached worker to write done.json.
    for _ in range(100):
        if (state_dir / "done.json").exists():
            break
        asyncio.run(asyncio.sleep(0.02))
    assert (state_dir / "done.json").exists()
    assert counter_path.read_text(encoding="utf-8").splitlines() == ["1"]
    assert all("BAYN_DETACHED_JSON:" in line for line in outputs)


def test_detached_502_mid_poll_and_mid_readback_recovers_without_losing_results(tmp_path):
    local_out = tmp_path / "recovered.bin"
    payload_bytes = bytes((i * 17) % 256 for i in range(MIN_READBACK_CHUNK_BYTES + 2048))
    input_sha = hashlib.sha256(b"mid-poll-and-readback-502").hexdigest()
    task_code = f"""\
import time
from pathlib import Path
time.sleep(0.08)
Path("artifact.bin").write_bytes({payload_bytes!r})
"""
    fake = LocalRuntimeFakeColab(fail_poll_on_primary=1, fail_helper_readback_once=True)
    result = asyncio.run(
        run_job(
            task_code,
            fake.call,
            input_sha256=input_sha,
            run_id="mid502_run_01",
            outputs=("artifact.bin",),
            fetch={"artifact.bin": local_out},
            state_root=str(tmp_path / "remote-state"),
            accelerator="T4",
            max_run_seconds=30.0,
            poll_interval_seconds=0.04,
            readback_chunk_bytes=MIN_READBACK_CHUNK_BYTES,
            sleep=asyncio.sleep,
        )
    )
    assert result["recovered_via_helper_session"] is True
    assert len(fake.opened_helpers) == 2  # helper-1 for poll failover, helper-2 after mid-readback 502.
    assert local_out.read_bytes() == payload_bytes
    fake.assert_cleaned_up()


def test_detached_non_zero_exit_and_killed_worker_fail_closed_with_cleanup(tmp_path):
    input_sha = hashlib.sha256(b"failure-cases").hexdigest()
    local_out = tmp_path / "should-not-exist.txt"

    # Case 1: non-zero exit code writes atomic done.json with exact exit_code and never publishes partial output.
    fake_fail = LocalRuntimeFakeColab()
    failing_code = (
        "import sys\n"
        "from pathlib import Path\n"
        "Path('out.txt').write_text('partial')\n"
        "sys.stderr.write('boom\\n')\n"
        "sys.exit(7)\n"
    )
    with pytest.raises(ColabFailure, match=r"colab_execution_failed.*exit_code=7"):
        asyncio.run(
            run_job(
                failing_code,
                fake_fail.call,
                input_sha256=input_sha,
                run_id="fail_exit7_01",
                outputs=("out.txt",),
                fetch={"out.txt": local_out},
                state_root=str(tmp_path / "state-fail"),
                accelerator="T4",
                max_run_seconds=15.0,
                poll_interval_seconds=0.03,
                sleep=asyncio.sleep,
            )
        )
    assert not local_out.exists()
    done_record = json.loads((tmp_path / "state-fail" / "bayn-run-fail_exit7_01" / "done.json").read_text())
    assert done_record["exit_code"] == 7
    assert done_record["files"] == {}
    fake_fail.assert_cleaned_up()

    # Case 2: runner killed abruptly before writing done.json -> status check detects lost worker without restarting.
    state_root_kill = tmp_path / "state-kill"
    killed = False

    def kill_runner_after_launch(args, reply):
        nonlocal killed
        if not killed and "O_EXCL" in args["code"]:
            started = json.loads((state_root_kill / "bayn-run-kill_run_01" / "started.json").read_text())
            os.killpg(started["pid"], signal.SIGKILL)
            killed = True

    fake_kill = LocalRuntimeFakeColab(on_after_execute=kill_runner_after_launch)
    with pytest.raises(ColabFailure, match="colab_worker_exited_without_result"):
        asyncio.run(
            run_job(
                "import time\ntime.sleep(10)\n",
                fake_kill.call,
                input_sha256=input_sha,
                run_id="kill_run_01",
                state_root=str(state_root_kill),
                accelerator="T4",
                max_run_seconds=15.0,
                poll_interval_seconds=0.05,
                sleep=asyncio.sleep,
            )
        )
    assert killed is True
    assert len([a for a in fake_kill.execute_calls if "O_EXCL" in a["code"]]) == 1
    fake_kill.assert_cleaned_up()


def test_detached_remote_and_client_timeouts_enforce_bounds_and_cleanup(tmp_path):
    input_sha = hashlib.sha256(b"timeout-cases").hexdigest()

    # Case 1: remote bounded runner kills a hung child at max_run_seconds and writes atomic timed_out done.json.
    state_root_remote = tmp_path / "state-remote-timeout"
    fake_remote = LocalRuntimeFakeColab()
    with pytest.raises(ColabFailure, match="colab_run_timeout"):
        asyncio.run(
            run_job(
                "import time\ntime.sleep(30)\n",
                fake_remote.call,
                input_sha256=input_sha,
                run_id="timeout_rem_01",
                state_root=str(state_root_remote),
                accelerator="T4",
                max_run_seconds=0.25,
                poll_interval_seconds=0.05,
                sleep=asyncio.sleep,
            )
        )
    done_record = json.loads((state_root_remote / "bayn-run-timeout_rem_01" / "done.json").read_text())
    assert done_record["timed_out"] is True
    assert done_record["exit_code"] == 124
    fake_remote.assert_cleaned_up()

    # Case 2: client poll deadline bounds polling with virtual clock and sends a bounded stop before raising.
    state_root_client = tmp_path / "state-client-timeout"
    now = [1000.0]
    sleeps: list[float] = []
    stop_calls = 0

    async def virtual_sleep(seconds: float) -> None:
        sleeps.append(seconds)
        now[0] += seconds

    async def always_running_call(name: str, args: dict) -> dict:
        nonlocal stop_calls
        if name == "execute_code" and "os.killpg" in args["code"]:
            stop_calls += 1
            return {"stdout": ""}
        if name == "execute_code" and "O_EXCL" not in args["code"]:
            # Return valid running state without waiting on a real subprocess.
            started = json.loads((state_root_client / "bayn-run-timeout_cli_01" / "started.json").read_text())
            return {"stdout": "BAYN_DETACHED_JSON:" + json.dumps({"state": "running", "started": started})}
        return await fake_client.call(name, args)

    fake_client = LocalRuntimeFakeColab()
    with pytest.raises(ColabFailure, match="colab_run_timeout"):
        asyncio.run(
            run_job(
                "import time\ntime.sleep(30)\n",
                always_running_call,
                input_sha256=input_sha,
                run_id="timeout_cli_01",
                state_root=str(state_root_client),
                accelerator="T4",
                max_run_seconds=5.0,
                poll_interval_seconds=1.0,
                sleep=virtual_sleep,
                clock=lambda: now[0],
            )
        )
    # Kill the real test child process cleanly so nothing lingers after virtual-clock timeout.
    started = json.loads((state_root_client / "bayn-run-timeout_cli_01" / "started.json").read_text())
    with suppress(ProcessLookupError):
        os.killpg(started["pid"], signal.SIGKILL)
    assert stop_calls == 1
    assert sum(sleeps) >= 10.0  # max_run_seconds (5s) + poll_grace (5s).
    fake_client.assert_cleaned_up()


def test_detached_stale_file_and_stale_state_rejection(tmp_path):
    input_sha = hashlib.sha256(b"stale-rejection-inputs").hexdigest()
    other_sha = hashlib.sha256(b"different-inputs").hexdigest()

    # 1. Pre-existing stale output file in work_dir before launch -> rejected before worker ever starts.
    work_pre = tmp_path / "shared-work"
    work_pre.mkdir()
    (work_pre / "result.json").write_text('{"stale": true}', encoding="utf-8")
    ran_flag = tmp_path / "stale-pre-ran"
    fake_pre = LocalRuntimeFakeColab()
    with pytest.raises(ColabFailure, match="colab_stale_output"):
        asyncio.run(
            run_job(
                f"from pathlib import Path\nPath({str(ran_flag)!r}).write_text('ran')\n",
                fake_pre.call,
                input_sha256=input_sha,
                run_id="stale_pre_01",
                outputs=("result.json",),
                work_dir=str(work_pre),
                state_root=str(tmp_path / "state-pre"),
                accelerator="T4",
                max_run_seconds=10.0,
                poll_interval_seconds=0.02,
                sleep=asyncio.sleep,
            )
        )
    assert not ran_flag.exists()
    fake_pre.assert_cleaned_up()

    # 2. Stale done.json scoped to a different input_sha256 -> rejected as colab_stale_state.
    state_stale_done = tmp_path / "state-stale-done"
    stale_run_dir = state_stale_done / "bayn-run-stale_done_01"
    (stale_run_dir / "work").mkdir(parents=True)
    (stale_run_dir / "work" / "result.json").write_text('{"old": 1}', encoding="utf-8")
    (stale_run_dir / "done.json").write_text(
        json.dumps(
            {
                "schema": "bayn.colab.run-result.v1",
                "run_id": "stale_done_01",
                "input_sha256": other_sha,
                "spec_sha256": "0" * 64,
                "exit_code": 0,
                "timed_out": False,
                "error": None,
                "files": {
                    "result.json": {
                        "size": 10,
                        "sha256": hashlib.sha256(b'{"old": 1}').hexdigest(),
                    }
                },
            }
        ),
        encoding="utf-8",
    )
    fake_stale_done = LocalRuntimeFakeColab()
    with pytest.raises(ColabFailure, match="colab_stale_state"):
        asyncio.run(
            run_job(
                "from pathlib import Path\nPath('result.json').write_text('{\"new\": 2}')\n",
                fake_stale_done.call,
                input_sha256=input_sha,
                run_id="stale_done_01",
                outputs=("result.json",),
                state_root=str(state_stale_done),
                accelerator="T4",
                max_run_seconds=10.0,
                poll_interval_seconds=0.02,
                sleep=asyncio.sleep,
            )
        )
    fake_stale_done.assert_cleaned_up()

    # 3. Corrupt/partial done.json -> rejected as colab_stale_state.
    state_corrupt = tmp_path / "state-corrupt"
    corrupt_dir = state_corrupt / "bayn-run-corrupt_01"
    corrupt_dir.mkdir(parents=True)
    (corrupt_dir / "done.json").write_text("{truncated", encoding="utf-8")
    fake_corrupt = LocalRuntimeFakeColab()
    with pytest.raises(ColabFailure, match="colab_stale_state"):
        asyncio.run(
            run_job(
                "print('ok')\n",
                fake_corrupt.call,
                input_sha256=input_sha,
                run_id="corrupt_01",
                state_root=str(state_corrupt),
                accelerator="T4",
                max_run_seconds=10.0,
                poll_interval_seconds=0.02,
                sleep=asyncio.sleep,
            )
        )
    fake_corrupt.assert_cleaned_up()

    # 4. Output file overwritten with stale bytes on disk AFTER done.json is written -> checksum mismatch rejected.
    state_tamper = tmp_path / "state-tamper"
    local_tamper = tmp_path / "tampered-local.json"
    tampered = False

    def overwrite_after_done(args, reply):
        nonlocal tampered
        done_path = state_tamper / "bayn-run-tamper_01" / "done.json"
        if not tampered and done_path.exists():
            # Wait for done.json to exist, then mutate on-disk output BEFORE status check sees it.
            target = state_tamper / "bayn-run-tamper_01" / "work" / "result.json"
            target.write_bytes(b'{"stale": 999}')
            tampered = True

    fake_tamper = LocalRuntimeFakeColab()

    async def tamper_before_status_call(name: str, args: dict) -> dict:
        if name == "execute_code" and "O_EXCL" not in args["code"]:
            done_path = state_tamper / "bayn-run-tamper_01" / "done.json"
            for _ in range(100):
                if done_path.exists():
                    break
                await asyncio.sleep(0.01)
            overwrite_after_done(args, {})
        return await fake_tamper.call(name, args)

    with pytest.raises(ColabFailure, match="colab_output_checksum_mismatch"):
        asyncio.run(
            run_job(
                "from pathlib import Path\nPath('result.json').write_bytes(b'{\"fresh\": 1}')\n",
                tamper_before_status_call,
                input_sha256=input_sha,
                run_id="tamper_01",
                outputs=("result.json",),
                fetch={"result.json": local_tamper},
                state_root=str(state_tamper),
                accelerator="T4",
                max_run_seconds=10.0,
                poll_interval_seconds=0.02,
                sleep=asyncio.sleep,
            )
        )
    assert tampered is True
    assert not local_tamper.exists()
    fake_tamper.assert_cleaned_up()

    # 5. Output file mutated mid-readback between chunks -> rejected, local destination never published.
    state_mid = tmp_path / "state-mid-tamper"
    local_mid = tmp_path / "mid-tamper.bin"
    original_bin = b"A" * (MIN_READBACK_CHUNK_BYTES + 1024)
    readback_chunks = 0

    def mutate_after_first_chunk(args, reply):
        nonlocal readback_chunks
        if "BAYN_CHUNK_B64:" in args["code"]:
            readback_chunks += 1
            if readback_chunks == 1:
                target = state_mid / "bayn-run-midtamper_01" / "work" / "data.bin"
                target.write_bytes(b"B" * len(original_bin))

    fake_mid = LocalRuntimeFakeColab(on_after_execute=mutate_after_first_chunk)
    with pytest.raises(ColabFailure, match="colab_output_checksum_mismatch"):
        asyncio.run(
            run_job(
                f"from pathlib import Path\nPath('data.bin').write_bytes({original_bin!r})\n",
                fake_mid.call,
                input_sha256=input_sha,
                run_id="midtamper_01",
                outputs=("data.bin",),
                fetch={"data.bin": local_mid},
                state_root=str(state_mid),
                accelerator="T4",
                max_run_seconds=10.0,
                poll_interval_seconds=0.02,
                readback_chunk_bytes=MIN_READBACK_CHUNK_BYTES,
                sleep=asyncio.sleep,
            )
        )
    assert readback_chunks >= 2
    assert not local_mid.exists()
    fake_mid.assert_cleaned_up()

    # 6. Task exits 0 without creating expected output -> rejected as colab_output_missing.
    local_missing = tmp_path / "missing-local.json"
    fake_missing = LocalRuntimeFakeColab()
    with pytest.raises(ColabFailure, match="colab_output_missing"):
        asyncio.run(
            run_job(
                "print('forgot output')\n",
                fake_missing.call,
                input_sha256=input_sha,
                run_id="missing_out_01",
                outputs=("expected.json",),
                fetch={"expected.json": local_missing},
                state_root=str(tmp_path / "state-missing"),
                accelerator="T4",
                max_run_seconds=10.0,
                poll_interval_seconds=0.02,
                sleep=asyncio.sleep,
            )
        )
    assert not local_missing.exists()
    fake_missing.assert_cleaned_up()


def test_detached_helper_session_limit_and_payload_detached_recovery(tmp_path, monkeypatch):
    input_sha = hashlib.sha256(b"helper-limit").hexdigest()

    # Repeated 502s on helper sessions respect max_helper_sessions and clean up cleanly.
    fake_broken = LocalRuntimeFakeColab(fail_launch_after_exec=True, fail_all_helpers=True)
    with pytest.raises(ColabFailure, match="colab_upstream_error"):
        asyncio.run(
            run_job(
                "print('hi')\n",
                fake_broken.call,
                input_sha256=input_sha,
                run_id="helper_lim_01",
                state_root=str(tmp_path / "state-limit"),
                accelerator="T4",
                max_run_seconds=10.0,
                poll_interval_seconds=0.05,
                max_helper_sessions=2,
                sleep=_no_delay,
            )
        )
    runtime_calls = [a for a in fake_broken.execute_calls if "runtime" in a]
    assert len(runtime_calls) == 2
    fake_broken.assert_cleaned_up()

    # run_payload(..., detached=True) recovers a 502-after-launch via helper session and verifies the receipt.
    pack = build_pack(tmp_path / "cache", synthetic=True)
    base_payload = payload_for(pack)
    probe_worker = b"""
import json
def benchmark(daily, program, repetitions, digest):
    print(json.dumps({
        "schema": "bayn.playground.colab-receipt.v1",
        "payload_sha256": digest,
        "max_date": daily["max_date"].item(),
        "parity_pass": True,
    }), flush=True)
"""
    payload = _rewrite_payload(base_payload, **{"worker.py": probe_worker})
    remote_bundle = tmp_path / "remote-payload.zip"
    monkeypatch.setattr(Payload, "remote_path", property(lambda _: str(remote_bundle)))
    fake_payload = LocalRuntimeFakeColab(fail_launch_after_exec=True, fail_primary_after_launch=True)
    receipt = asyncio.run(
        run_payload(
            payload,
            fake_payload.call,
            accelerator="T4",
            detached=True,
            max_run_seconds=20.0,
            poll_interval_seconds=0.04,
            state_root=str(tmp_path / "state-payload"),
            sleep=asyncio.sleep,
        )
    )
    assert receipt["schema"] == "bayn.playground.colab-receipt.v1"
    assert receipt["payload_sha256"] == payload.sha256
    assert receipt["max_date"] == payload.max_date
    assert receipt["parity_pass"] is True
    assert receipt["recovered_via_helper_session"] is True
    assert receipt["runtimes_after_cleanup"] == []
    fake_payload.assert_cleaned_up()


def test_detached_validation_rejects_bad_inputs_before_touching_colab(tmp_path):
    fake = LocalRuntimeFakeColab()
    existing = tmp_path / "already.txt"
    existing.write_text("x", encoding="utf-8")
    valid_sha = "a" * 64

    with pytest.raises(ValueError, match="input_sha256"):
        asyncio.run(run_job("print(1)", fake.call, input_sha256="not-a-sha"))
    with pytest.raises(ValueError, match="run_id"):
        asyncio.run(run_job("print(1)", fake.call, input_sha256=valid_sha, run_id="../bad"))
    with pytest.raises(ValueError, match="invalid output path"):
        asyncio.run(run_job("print(1)", fake.call, input_sha256=valid_sha, outputs=("../escape.txt",)))
    with pytest.raises(ValueError, match="new file"):
        asyncio.run(
            run_job(
                "print(1)",
                fake.call,
                input_sha256=valid_sha,
                outputs=("out.txt",),
                fetch={"out.txt": existing},
            )
        )
    with pytest.raises(ValueError, match="max_run_seconds"):
        asyncio.run(run_job("print(1)", fake.call, input_sha256=valid_sha, max_run_seconds=0))
    assert fake.calls == []


def test_detached_w17_2_599s_virtual_clock_recovery_via_single_reused_helper_session(tmp_path):
    """Simulate W17-2: T4 compute finishes at 599s (>300s 502 proxy cutoff) with repeated primary-session 502s."""
    state_root = tmp_path / "remote-w17"
    run_id = "w17_2_t4_599s"
    run_dir = state_root / f"bayn-run-{run_id}"
    work_dir = run_dir / "work"
    input_sha = hashlib.sha256(b"w17-2-frozen-panel").hexdigest()
    expected_out = json.dumps({"study": "W17-2", "gpu": "Tesla T4", "elapsed_s": 599.0}).encode("utf-8")
    local_out = tmp_path / "w17-2-receipt.json"
    task_code = "print('placeholder')\n"
    code_sha = hashlib.sha256(task_code.encode("utf-8")).hexdigest()
    spec_sha = _detached_spec_sha256(run_id, input_sha, code_sha, ("receipt.json",), str(work_dir))

    now = [0.0]
    compute_launches = 0
    fake = LocalRuntimeFakeColab(fail_primary_after_launch=True)

    async def virtual_sleep(seconds: float) -> None:
        now[0] += seconds
        # Materialize atomic done.json and output only once simulated GPU time reaches 599s.
        if now[0] >= 599.0 and not (run_dir / "done.json").exists():
            work_dir.mkdir(parents=True, exist_ok=True)
            (work_dir / "receipt.json").write_bytes(expected_out)
            done = {
                "schema": "bayn.colab.run-result.v1",
                "run_id": run_id,
                "input_sha256": input_sha,
                "spec_sha256": spec_sha,
                "exit_code": 0,
                "timed_out": False,
                "error": None,
                "started_at": 0.0,
                "finished_at": 599.0,
                "elapsed_seconds": 599.0,
                "files": {
                    "receipt.json": {"size": len(expected_out), "sha256": hashlib.sha256(expected_out).hexdigest()}
                },
                "stdout": {"size": 0, "sha256": hashlib.sha256(b"").hexdigest()},
                "stdout_tail": "",
                "stderr_tail": "",
            }
            tmp_done = run_dir / "done.json.tmp"
            tmp_done.write_text(json.dumps(done, sort_keys=True), encoding="utf-8")
            os.replace(tmp_done, run_dir / "done.json")

    async def transport(name: str, args: dict) -> dict:
        nonlocal compute_launches
        if name == "execute_code" and "O_EXCL" in args["code"]:
            # Simulate launch creating claim + started.json for this PID, then upstream 300s HTTP 502.
            compute_launches += 1
            fake.execute_calls.append(dict(args))
            fake._launched = True
            work_dir.mkdir(parents=True, exist_ok=True)
            (run_dir / "launch.claim").write_text(
                json.dumps(
                    {
                        "schema": "bayn.colab.run-claim.v1",
                        "run_id": run_id,
                        "input_sha256": input_sha,
                        "spec_sha256": spec_sha,
                    }
                ),
                encoding="utf-8",
            )
            pid = os.getpid()
            pstat = Path(f"/proc/{pid}/stat")
            st = pstat.read_text(encoding="ascii").rsplit(")", 1)[1].split()[19] if pstat.exists() else None
            (run_dir / "started.json").write_text(
                json.dumps(
                    {
                        "schema": "bayn.colab.run-started.v1",
                        "run_id": run_id,
                        "input_sha256": input_sha,
                        "spec_sha256": spec_sha,
                        "pid": pid,
                        "pid_starttime": st,
                        "started_at": 0.0,
                    }
                ),
                encoding="utf-8",
            )
            now[0] += 300.0
            raise _http_502_failure()
        return await fake.call(name, args)

    result = asyncio.run(
        run_job(
            task_code,
            transport,
            input_sha256=input_sha,
            run_id=run_id,
            outputs=("receipt.json",),
            fetch={"receipt.json": local_out},
            state_root=str(state_root),
            accelerator="T4",
            max_run_seconds=900.0,
            poll_interval_seconds=30.0,
            sleep=virtual_sleep,
            clock=lambda: now[0],
        )
    )
    assert compute_launches == 1
    assert now[0] == 600.0
    assert result["polls"] == 10  # 300s -> 600s in 30s short checks.
    assert result["recovered_via_helper_session"] is True
    assert result["helper_sessions_used"] == 1
    assert len(fake.opened_helpers) == 1
    assert local_out.read_bytes() == expected_out
    fake.assert_cleaned_up()


def test_detached_rate_limit_zero_byte_symlink_truncation_and_standalone_cleanup(tmp_path):
    input_sha = hashlib.sha256(b"edge-cases").hexdigest()

    # 1. Launch RATE_LIMITED retries the exact same executionId, handles 0-byte file, and halves truncated readback.
    local_empty = tmp_path / "empty.bin"
    local_big = tmp_path / "big.bin"
    big_bytes = bytes((i * 13) % 256 for i in range(MIN_READBACK_CHUNK_BYTES * 2 + 55))
    rate_limit_hits = 0
    truncated_once = False
    launch_exec_ids: list[str] = []
    delays: list[float] = []

    async def sleep_record(seconds: float) -> None:
        delays.append(seconds)
        if seconds < 1.0:
            await asyncio.sleep(seconds)

    fake_rl = LocalRuntimeFakeColab()

    async def rl_transport(name: str, args: dict) -> dict:
        nonlocal rate_limit_hits, truncated_once
        if name == "execute_code" and "O_EXCL" in args["code"]:
            launch_exec_ids.append(args["executionId"])
            if rate_limit_hits < 2:
                rate_limit_hits += 1
                raise ColabFailure("RATE_LIMITED")
        if name == "execute_code" and "BAYN_CHUNK_B64:" in args["code"] and not truncated_once:
            truncated_once = True
            return {"stdout": "partial", "outputTruncated": True}
        return await fake_rl.call(name, args)

    rl_code = (
        f"from pathlib import Path\nPath('empty.bin').write_bytes(b'')\nPath('big.bin').write_bytes({big_bytes!r})\n"
    )
    result = asyncio.run(
        run_job(
            rl_code,
            rl_transport,
            input_sha256=input_sha,
            run_id="rl_trunc_01",
            outputs=("empty.bin", "big.bin"),
            fetch={"empty.bin": local_empty, "big.bin": local_big},
            state_root=str(tmp_path / "state-rl"),
            accelerator="T4",
            max_run_seconds=15.0,
            poll_interval_seconds=0.03,
            readback_chunk_bytes=MIN_READBACK_CHUNK_BYTES * 2,
            sleep=sleep_record,
        )
    )
    assert launch_exec_ids == [launch_exec_ids[0]] * 3  # Same executionId retried on HTTP 429.
    assert delays[:2] == [15.0, 30.0]
    assert truncated_once is True
    assert local_empty.read_bytes() == b""
    assert local_big.read_bytes() == big_bytes
    assert result["files"]["empty.bin"] == {"size": 0, "sha256": hashlib.sha256(b"").hexdigest()}
    fake_rl.assert_cleaned_up()

    # 2. Symlink output pointing outside work_dir is rejected (never hashed or downloaded).
    secret_outside = tmp_path / "outside-secret.txt"
    secret_outside.write_text("do-not-read", encoding="utf-8")
    local_sym = tmp_path / "sym-out.txt"
    fake_sym = LocalRuntimeFakeColab()
    with pytest.raises(ColabFailure, match="colab_output_missing"):
        asyncio.run(
            run_job(
                f"import os\nos.symlink({str(secret_outside)!r}, 'escape.txt')\n",
                fake_sym.call,
                input_sha256=input_sha,
                run_id="symlink_esc_01",
                outputs=("escape.txt",),
                fetch={"escape.txt": local_sym},
                state_root=str(tmp_path / "state-sym"),
                accelerator="T4",
                max_run_seconds=10.0,
                poll_interval_seconds=0.02,
                sleep=asyncio.sleep,
            )
        )
    assert not local_sym.exists()
    fake_sym.assert_cleaned_up()

    # 3. Standalone run_detached (without run_job) closes its own opened helper session on exit,
    #    and runtime-only replies without a returned session name can poll > max_helper_sessions times.
    fake_standalone = LocalRuntimeFakeColab(fail_launch_after_exec=True, fail_primary_after_launch=True)
    runtime = asyncio.run(
        fake_standalone.call("create_runtime", {"runtimeId": "bayn-exp-1795923600-abcdef0123456789"})
    )["name"]
    primary = asyncio.run(fake_standalone.call("create_session", {"parent": runtime, "sessionId": "bayn"}))["name"]
    standalone_res = asyncio.run(
        run_detached(
            fake_standalone.call,
            runtime=runtime,
            session=primary,
            code="import time\ntime.sleep(0.06)\nprint('standalone ok')\n",
            input_sha256=input_sha,
            run_id="standalone_01",
            state_root=str(tmp_path / "state-standalone"),
            max_run_seconds=10.0,
            poll_interval_seconds=0.02,
            sleep=asyncio.sleep,
        )
    )
    assert standalone_res["recovered_via_helper_session"] is True
    assert len(fake_standalone.opened_helpers) == 1
    assert fake_standalone.opened_helpers[0] in fake_standalone.deleted_sessions

    fake_anon_helper = LocalRuntimeFakeColab(
        fail_launch_after_exec=True,
        fail_primary_after_launch=True,
        return_helper_session_name=False,
    )
    anon_res = asyncio.run(
        run_job(
            "import time\ntime.sleep(0.12)\nprint('anon helper ok')\n",
            fake_anon_helper.call,
            input_sha256=input_sha,
            run_id="anon_helper_01",
            state_root=str(tmp_path / "state-anon"),
            accelerator="T4",
            max_run_seconds=10.0,
            poll_interval_seconds=0.02,
            max_helper_sessions=2,
            sleep=asyncio.sleep,
        )
    )
    assert anon_res["polls"] >= 3  # Exceeded max_helper_sessions=2 cleanly because runtime-only calls succeeded.
    assert anon_res["recovered_via_helper_session"] is True
    fake_anon_helper.assert_cleaned_up()
