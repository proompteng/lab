from __future__ import annotations

import asyncio
import hashlib
import io
import json
import zipfile
from dataclasses import replace

import numpy as np
import pytest
from mcp.shared.exceptions import McpError
from mcp.types import ErrorData

from bayn_research.playground.colab_runner import (
    MAX_CHUNK_BYTES,
    MAX_EXTRA_BYTES,
    ColabFailure,
    Payload,
    _mcp_failure,
    payload_for,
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
