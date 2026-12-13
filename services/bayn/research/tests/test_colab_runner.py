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
    """Fake Colab MCP transport executing real cells locally in isolated per-session namespaces."""

    def __init__(
        self,
        *,
        fail_launch_after_exec: bool = False,
        fail_launch_before_exec: bool = False,
        fail_primary_after_launch: bool = False,
        fail_poll_on_primary: int = 0,
        fail_all_helpers: bool = False,
        return_helper_session_name: bool = True,
        on_after_execute=None,
    ):
        self.fail_launch_after_exec = fail_launch_after_exec
        self.fail_launch_before_exec = fail_launch_before_exec
        self.fail_primary_after_launch = fail_primary_after_launch
        self.fail_poll_on_primary = fail_poll_on_primary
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

    def _exec_cell(self, namespace: dict, code: str) -> dict:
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
            spec = {"accelerator": "T4", "shape": "SHAPE_STANDARD", "variant": "VARIANT_GPU"}
            return {"runtimeSpecs": [{"eligible": True, "key": spec}]}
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
            has_session, has_runtime = "session" in args, "runtime" in args
            assert has_session ^ has_runtime, f"execute_code requires exactly one target: {list(args)}"
            self.execute_calls.append(dict(args))
            code = args["code"]
            is_launch = "launch.claim" in code and "O_EXCL" in code
            is_status = "launch.claim" in code and "O_EXCL" not in code
            if has_runtime:
                assert args["runtime"] == self.runtime and "executionId" not in args
                if self.fail_all_helpers:
                    raise _http_502()
                self._helper_seq += 1
                helper = f"{self.runtime}/sessions/helper-{self._helper_seq}"
                self.sessions[helper] = {}
                reply = self._exec_cell(self.sessions[helper], code)
                if self.return_helper_session_name:
                    self.opened_helpers.append(helper)
                    reply["session"] = helper
                if self.on_after_execute is not None:
                    self.on_after_execute(args, reply)
                return reply
            sess = args["session"]
            assert sess in self.sessions and len(args.get("executionId", "")) == 36
            if is_launch and self.fail_launch_before_exec:
                raise _http_502()
            if sess == self.primary_session and self._launched and self.fail_primary_after_launch:
                raise _http_502()
            if sess == self.primary_session and is_status and self._primary_poll_failures < self.fail_poll_on_primary:
                self._primary_poll_failures += 1
                raise _http_502()
            reply = self._exec_cell(self.sessions[sess], code)
            if is_launch:
                self._launched = True
            if self.on_after_execute is not None:
                self.on_after_execute(args, reply)
            if is_launch and self.fail_launch_after_exec:
                raise _http_502()
            return reply
        pytest.fail(f"unexpected tool: {name}")

    def assert_cleaned_up(self) -> None:
        assert self.runtime is None and self.sessions == {}
        assert [name for name, _ in self.calls[-2:]] == ["delete_runtime", "list_runtimes"]
        if self.primary_session is not None:
            assert self.primary_session in self.deleted_sessions
        for helper in self.opened_helpers:
            assert helper in self.deleted_sessions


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


def test_job_502_after_launch_recovers_via_helper_session_without_duplicate_compute(tmp_path):
    counter = tmp_path / "run-count.log"
    input_sha = hashlib.sha256(b"w17-2-t4-input").hexdigest()
    expected_metrics = json.dumps({"experiment": "W17-2", "sharpe": 1.42}, sort_keys=True).encode("utf-8")
    expected_empty = b""
    task_code = (
        f"import time\nfrom pathlib import Path\n"
        f"with Path({str(counter)!r}).open('a', encoding='utf-8') as f: f.write('run\\n')\n"
        f"time.sleep(0.12)\n"
        f"Path('metrics.json').write_bytes({expected_metrics!r})\n"
        f"Path('empty.bin').write_bytes(b'')\n"
        f"print('W17-2 complete')\n"
    )
    state_root = tmp_path / "remote-state"

    async def read_remote_via_helper(execute, receipt):
        work = state_root / f"bayn-run-{receipt['run_id']}" / "work"
        reply = await execute(f"from pathlib import Path\nprint(Path({str(work / 'metrics.json')!r}).read_text())")
        return json.loads(reply["stdout"])

    fake = LocalRuntimeFakeColab(fail_launch_after_exec=True, fail_primary_after_launch=True)
    result = asyncio.run(
        run_job(
            task_code,
            fake.call,
            input_sha256=input_sha,
            run_id="w172_t4_run_01",
            outputs=("metrics.json", "empty.bin"),
            on_complete=read_remote_via_helper,
            state_root=str(state_root),
            accelerator="T4",
            max_run_seconds=30.0,
            poll_interval_seconds=0.04,
            sleep=asyncio.sleep,
        )
    )
    assert counter.read_text(encoding="utf-8").splitlines() == ["run"]
    assert len([a for a in fake.execute_calls if "O_EXCL" in a["code"]]) == 1
    assert len([a for a in fake.execute_calls if "runtime" in a]) == 1
    assert len(fake.opened_helpers) == 1
    for args in fake.execute_calls[1:]:
        assert len(args["code"].encode("utf-8")) < 4096
    assert result["exit_code"] == 0 and result["timed_out"] is False
    assert result["recovered_via_helper_session"] is True and result["helper_sessions_used"] == 1
    assert result["completed"] == {"experiment": "W17-2", "sharpe": 1.42}
    assert result["files"] == {
        "metrics.json": {"size": len(expected_metrics), "sha256": hashlib.sha256(expected_metrics).hexdigest()},
        "empty.bin": {"size": 0, "sha256": hashlib.sha256(expected_empty).hexdigest()},
    }
    assert result["runtimes_after_cleanup"] == []
    fake.assert_cleaned_up()


def test_job_w17_2_599s_virtual_clock_recovery_across_300s_502_cutoff(tmp_path):
    state_root = tmp_path / "remote-w17"
    run_id = "w17_2_t4_599s"
    run_dir = state_root / f"bayn-run-{run_id}"
    work_dir = run_dir / "work"
    input_sha = hashlib.sha256(b"w17-2-frozen-panel").hexdigest()
    expected_out = json.dumps({"study": "W17-2", "gpu": "Tesla T4", "elapsed_s": 599.0}).encode("utf-8")
    task_code = "print('placeholder')\n"
    spec_sha = _job_spec_sha256(
        run_id, input_sha, hashlib.sha256(task_code.encode("utf-8")).hexdigest(), ("receipt.json",), str(work_dir)
    )
    now, launches = [0.0], 0
    fake = LocalRuntimeFakeColab(fail_primary_after_launch=True)

    async def virtual_sleep(seconds: float) -> None:
        now[0] += seconds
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
                "elapsed_seconds": 599.0,
                "files": {
                    "receipt.json": {"size": len(expected_out), "sha256": hashlib.sha256(expected_out).hexdigest()}
                },
            }
            tmp_done = run_dir / "done.json.tmp"
            tmp_done.write_text(json.dumps(done, sort_keys=True), encoding="utf-8")
            os.replace(tmp_done, run_dir / "done.json")

    async def transport(name: str, args: dict) -> dict:
        nonlocal launches
        if name == "execute_code" and "O_EXCL" in args["code"]:
            launches += 1
            fake.execute_calls.append(dict(args))
            fake._launched = True
            work_dir.mkdir(parents=True, exist_ok=True)
            pid = os.getpid()
            pstat = Path(f"/proc/{pid}/stat")
            st = pstat.read_text(encoding="ascii").rsplit(")", 1)[1].split()[19] if pstat.exists() else None
            meta = {"run_id": run_id, "input_sha256": input_sha, "spec_sha256": spec_sha}
            (run_dir / "launch.claim").write_text(json.dumps(meta), encoding="utf-8")
            (run_dir / "started.json").write_text(
                json.dumps({**meta, "pid": pid, "pid_starttime": st}), encoding="utf-8"
            )
            now[0] += 300.0
            raise _http_502()
        return await fake.call(name, args)

    result = asyncio.run(
        run_job(
            task_code,
            transport,
            input_sha256=input_sha,
            run_id=run_id,
            outputs=("receipt.json",),
            state_root=str(state_root),
            accelerator="T4",
            max_run_seconds=900.0,
            poll_interval_seconds=30.0,
            sleep=virtual_sleep,
            clock=lambda: now[0],
        )
    )
    assert launches == 1 and now[0] == 600.0 and result["polls"] == 10
    assert result["recovered_via_helper_session"] is True and len(fake.opened_helpers) == 1
    assert result["files"]["receipt.json"]["sha256"] == hashlib.sha256(expected_out).hexdigest()
    fake.assert_cleaned_up()


def test_job_502_before_launch_and_idempotent_double_launch_never_replay_work(tmp_path):
    input_sha = hashlib.sha256(b"no-replay").hexdigest()

    # 1. HTTP 502 before launch hits disk -> fail closed without blind replay.
    never_ran = tmp_path / "never-ran.log"
    fake = LocalRuntimeFakeColab(fail_launch_before_exec=True, fail_primary_after_launch=True)
    with pytest.raises(ColabFailure, match="colab_launch_unconfirmed"):
        asyncio.run(
            run_job(
                f"from pathlib import Path\nPath({str(never_ran)!r}).write_text('ran')\n",
                fake.call,
                input_sha256=input_sha,
                run_id="before502_run_01",
                state_root=str(tmp_path / "state-before"),
                accelerator="T4",
                max_run_seconds=10.0,
                poll_interval_seconds=0.05,
                sleep=_no_delay,
            )
        )
    assert not never_ran.exists()
    assert len([a for a in fake.execute_calls if "O_EXCL" in a["code"]]) == 1
    fake.assert_cleaned_up()

    # 2. Executing the launch cell twice for the same run_id still runs the worker strictly once.
    counter = tmp_path / "idempotent-count.log"
    state_dir = tmp_path / "bayn-run-idemp_run_01"
    work_dir = state_dir / "work"
    task_code = (
        f"import time\nfrom pathlib import Path\n"
        f"with Path({str(counter)!r}).open('a') as f: f.write('1\\n')\n"
        f"time.sleep(0.12)\nPath('out.txt').write_text('ok')\n"
    )
    code_sha = hashlib.sha256(task_code.encode("utf-8")).hexdigest()
    launch_src = _job_launch_code(
        state_dir=str(state_dir),
        work_dir=str(work_dir),
        run_id="idemp_run_01",
        input_sha256=input_sha,
        code_sha256=code_sha,
        spec_sha256=_job_spec_sha256("idemp_run_01", input_sha, code_sha, ("out.txt",), str(work_dir)),
        outputs=("out.txt",),
        max_run_seconds=15.0,
        code=task_code,
    )
    for _ in range(2):
        with redirect_stdout(io.StringIO()):
            exec(compile(launch_src, "<launch>", "exec"), {})
    for _ in range(100):
        if (state_dir / "done.json").exists():
            break
        asyncio.run(asyncio.sleep(0.02))
    assert (state_dir / "done.json").exists()
    assert counter.read_text(encoding="utf-8").splitlines() == ["1"]


def test_job_mid_poll_502_rate_limit_backoff_and_helper_bounds(tmp_path):
    input_sha = hashlib.sha256(b"poll-and-rate-limit").hexdigest()

    # 1. Pre-launch HTTP 429 retries the same executionId without burning max_run_seconds; mid-poll 502 fails over.
    launch_ids, delays, rate_hits = [], [], 0
    fake = LocalRuntimeFakeColab(fail_poll_on_primary=1)

    async def record_sleep(seconds: float) -> None:
        delays.append(seconds)
        if seconds < 1.0:
            await asyncio.sleep(seconds)

    async def transport(name: str, args: dict) -> dict:
        nonlocal rate_hits
        if name == "execute_code" and "O_EXCL" in args["code"]:
            launch_ids.append(args["executionId"])
            if rate_hits < 2:
                rate_hits += 1
                raise ColabFailure("RATE_LIMITED")
        return await fake.call(name, args)

    res = asyncio.run(
        run_job(
            "import time\nfrom pathlib import Path\ntime.sleep(0.08)\nPath('ok.txt').write_text('done')\n",
            transport,
            input_sha256=input_sha,
            run_id="rl_mid502_01",
            outputs=("ok.txt",),
            state_root=str(tmp_path / "state-rl"),
            accelerator="T4",
            max_run_seconds=15.0,
            poll_interval_seconds=0.04,
            sleep=record_sleep,
        )
    )
    assert launch_ids == [launch_ids[0]] * 3 and delays[:2] == [15.0, 30.0]
    assert res["recovered_via_helper_session"] is True and len(fake.opened_helpers) == 1
    fake.assert_cleaned_up()

    # 2. Repeated 502s on helper sessions respect max_helper_sessions and clean up.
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
    assert len([a for a in fake_broken.execute_calls if "runtime" in a]) == 2
    fake_broken.assert_cleaned_up()

    # 3. Runtime-only replies without a returned session name can poll past max_helper_sessions cleanly.
    fake_anon = LocalRuntimeFakeColab(
        fail_launch_after_exec=True, fail_primary_after_launch=True, return_helper_session_name=False
    )
    anon = asyncio.run(
        run_job(
            "import time\ntime.sleep(0.12)\nprint('ok')\n",
            fake_anon.call,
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
    assert anon["polls"] >= 3 and anon["recovered_via_helper_session"] is True
    fake_anon.assert_cleaned_up()


def test_job_failure_and_killed_worker_fail_closed_with_cleanup(tmp_path):
    input_sha = hashlib.sha256(b"failure-cases").hexdigest()

    # 1. Non-zero exit writes atomic done.json with exact exit_code and empty files manifest.
    fake_fail = LocalRuntimeFakeColab()
    fail_code = (
        "import sys\nfrom pathlib import Path\n"
        "Path('out.txt').write_text('partial')\nsys.stderr.write('boom\\n')\nsys.exit(7)\n"
    )
    with pytest.raises(ColabFailure, match=r"colab_execution_failed.*exit_code=7"):
        asyncio.run(
            run_job(
                fail_code,
                fake_fail.call,
                input_sha256=input_sha,
                run_id="fail_exit7_01",
                outputs=("out.txt",),
                state_root=str(tmp_path / "state-fail"),
                accelerator="T4",
                max_run_seconds=15.0,
                poll_interval_seconds=0.03,
                sleep=asyncio.sleep,
            )
        )
    done = json.loads((tmp_path / "state-fail" / "bayn-run-fail_exit7_01" / "done.json").read_text())
    assert done["exit_code"] == 7 and done["files"] == {}
    fake_fail.assert_cleaned_up()

    # 2. Worker killed abruptly (SIGKILL) before done.json -> status detects dead PID without restarting.
    state_kill = tmp_path / "state-kill"
    killed = False

    def kill_after_launch(args, _reply):
        nonlocal killed
        if not killed and "O_EXCL" in args["code"]:
            started = json.loads((state_kill / "bayn-run-kill_run_01" / "started.json").read_text())
            os.killpg(started["pid"], signal.SIGKILL)
            killed = True

    fake_kill = LocalRuntimeFakeColab(on_after_execute=kill_after_launch)
    with pytest.raises(ColabFailure, match="colab_worker_exited_without_result"):
        asyncio.run(
            run_job(
                "import time\ntime.sleep(10)\n",
                fake_kill.call,
                input_sha256=input_sha,
                run_id="kill_run_01",
                state_root=str(state_kill),
                accelerator="T4",
                max_run_seconds=15.0,
                poll_interval_seconds=0.05,
                sleep=asyncio.sleep,
            )
        )
    assert killed and len([a for a in fake_kill.execute_calls if "O_EXCL" in a["code"]]) == 1
    fake_kill.assert_cleaned_up()


def test_job_remote_and_client_timeouts_enforce_bounds_and_cleanup(tmp_path):
    input_sha = hashlib.sha256(b"timeout-cases").hexdigest()

    # 1. Remote runner kills hung child at max_run_seconds and writes atomic timed_out done.json.
    state_rem = tmp_path / "state-rem-timeout"
    fake_rem = LocalRuntimeFakeColab()
    with pytest.raises(ColabFailure, match="colab_run_timeout"):
        asyncio.run(
            run_job(
                "import time\ntime.sleep(30)\n",
                fake_rem.call,
                input_sha256=input_sha,
                run_id="timeout_rem_01",
                state_root=str(state_rem),
                accelerator="T4",
                max_run_seconds=0.25,
                poll_interval_seconds=0.05,
                sleep=asyncio.sleep,
            )
        )
    done = json.loads((state_rem / "bayn-run-timeout_rem_01" / "done.json").read_text())
    assert done["timed_out"] is True and done["exit_code"] == 124
    fake_rem.assert_cleaned_up()

    # 2. Client poll deadline bounds polling via virtual clock and cleans up runtime.
    state_cli = tmp_path / "state-cli-timeout"
    now, sleeps = [1000.0], []
    fake_cli = LocalRuntimeFakeColab()

    async def virtual_sleep(seconds: float) -> None:
        sleeps.append(seconds)
        now[0] += seconds

    async def always_running(name: str, args: dict) -> dict:
        if name == "execute_code" and "O_EXCL" not in args["code"]:
            started = json.loads((state_cli / "bayn-run-timeout_cli_01" / "started.json").read_text())
            return {"stdout": "BAYN_JOB_JSON:" + json.dumps({"state": "running", "started": started})}
        return await fake_cli.call(name, args)

    with pytest.raises(ColabFailure, match="colab_run_timeout"):
        asyncio.run(
            run_job(
                "import time\ntime.sleep(30)\n",
                always_running,
                input_sha256=input_sha,
                run_id="timeout_cli_01",
                state_root=str(state_cli),
                accelerator="T4",
                max_run_seconds=5.0,
                poll_interval_seconds=1.0,
                sleep=virtual_sleep,
                clock=lambda: now[0],
            )
        )
    started = json.loads((state_cli / "bayn-run-timeout_cli_01" / "started.json").read_text())
    with suppress(ProcessLookupError):
        os.killpg(started["pid"], signal.SIGKILL)
    assert sum(sleeps) >= 10.0
    fake_cli.assert_cleaned_up()


def test_job_stale_file_and_stale_state_rejection(tmp_path):
    input_sha = hashlib.sha256(b"stale-inputs").hexdigest()
    other_sha = hashlib.sha256(b"other-inputs").hexdigest()

    # 1. Pre-existing stale output file in work_dir before launch -> rejected before worker runs.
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

    # 2. Stale done.json from different inputs -> rejected as colab_stale_state.
    state_stale = tmp_path / "state-stale-done"
    stale_dir = state_stale / "bayn-run-stale_done_01"
    (stale_dir / "work").mkdir(parents=True)
    (stale_dir / "work" / "result.json").write_text('{"old": 1}', encoding="utf-8")
    (stale_dir / "done.json").write_text(
        json.dumps(
            {
                "schema": "bayn.colab.run-result.v1",
                "run_id": "stale_done_01",
                "input_sha256": other_sha,
                "spec_sha256": "0" * 64,
                "exit_code": 0,
                "timed_out": False,
                "error": None,
                "files": {"result.json": {"size": 10, "sha256": hashlib.sha256(b'{"old": 1}').hexdigest()}},
            }
        ),
        encoding="utf-8",
    )
    fake_stale = LocalRuntimeFakeColab()
    with pytest.raises(ColabFailure, match="colab_stale_state"):
        asyncio.run(
            run_job(
                "from pathlib import Path\nPath('result.json').write_text('{\"new\": 2}')\n",
                fake_stale.call,
                input_sha256=input_sha,
                run_id="stale_done_01",
                outputs=("result.json",),
                state_root=str(state_stale),
                accelerator="T4",
                max_run_seconds=10.0,
                poll_interval_seconds=0.02,
                sleep=asyncio.sleep,
            )
        )
    fake_stale.assert_cleaned_up()

    # 3. Corrupt/partial done.json -> rejected as colab_stale_state.
    state_corrupt = tmp_path / "state-corrupt"
    (state_corrupt / "bayn-run-corrupt_01").mkdir(parents=True)
    (state_corrupt / "bayn-run-corrupt_01" / "done.json").write_text("{truncated", encoding="utf-8")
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

    # 4. Output file overwritten with stale bytes on disk AFTER done.json -> checksum mismatch rejected.
    state_tamper = tmp_path / "state-tamper"
    fake_tamper = LocalRuntimeFakeColab()
    tampered = False

    async def tamper_before_status(name: str, args: dict) -> dict:
        nonlocal tampered
        if name == "execute_code" and "O_EXCL" not in args["code"] and not tampered:
            done_p = state_tamper / "bayn-run-tamper_01" / "done.json"
            for _ in range(100):
                if done_p.exists():
                    break
                await asyncio.sleep(0.01)
            (state_tamper / "bayn-run-tamper_01" / "work" / "result.json").write_bytes(b'{"stale": 999}')
            tampered = True
        return await fake_tamper.call(name, args)

    with pytest.raises(ColabFailure, match="colab_output_checksum_mismatch"):
        asyncio.run(
            run_job(
                "from pathlib import Path\nPath('result.json').write_bytes(b'{\"fresh\": 1}')\n",
                tamper_before_status,
                input_sha256=input_sha,
                run_id="tamper_01",
                outputs=("result.json",),
                state_root=str(state_tamper),
                accelerator="T4",
                max_run_seconds=10.0,
                poll_interval_seconds=0.02,
                sleep=asyncio.sleep,
            )
        )
    assert tampered
    fake_tamper.assert_cleaned_up()

    # 5. Missing output or symlink escaping work_dir -> rejected as colab_output_missing.
    outside = tmp_path / "outside-secret.txt"
    outside.write_text("secret", encoding="utf-8")
    for rid, body in (
        ("missing_out_01", "print('no output')\n"),
        ("symlink_esc_01", f"import os\nos.symlink({str(outside)!r}, 'expected.json')\n"),
    ):
        fake_miss = LocalRuntimeFakeColab()
        with pytest.raises(ColabFailure, match="colab_output_missing"):
            asyncio.run(
                run_job(
                    body,
                    fake_miss.call,
                    input_sha256=input_sha,
                    run_id=rid,
                    outputs=("expected.json",),
                    state_root=str(tmp_path / f"state-{rid}"),
                    accelerator="T4",
                    max_run_seconds=10.0,
                    poll_interval_seconds=0.02,
                    sleep=asyncio.sleep,
                )
            )
        fake_miss.assert_cleaned_up()


def test_job_validation_rejects_bad_inputs_before_touching_colab():
    fake = LocalRuntimeFakeColab()
    valid_sha = "a" * 64
    with pytest.raises(ValueError, match="input_sha256"):
        asyncio.run(run_job("print(1)", fake.call, input_sha256="not-a-sha"))
    with pytest.raises(ValueError, match="run_id"):
        asyncio.run(run_job("print(1)", fake.call, input_sha256=valid_sha, run_id="../bad"))
    with pytest.raises(ValueError, match="outputs"):
        asyncio.run(run_job("print(1)", fake.call, input_sha256=valid_sha, outputs=("../escape.txt",)))
    with pytest.raises(ValueError, match="max_run_seconds"):
        asyncio.run(run_job("print(1)", fake.call, input_sha256=valid_sha, max_run_seconds=0))
    assert fake.calls == []
