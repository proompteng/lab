"""ALPHA-62 causal, accounting and evidence boundaries. No optimizer runs on CPU."""

import asyncio
import hashlib
import json
import os
import sqlite3
import zipfile
from dataclasses import replace

import numpy as np
import pytest
from mcp.shared.exceptions import McpError
from mcp.types import ErrorData

from bayn_research.data.alpha32_sip import Tape, load_tape
from bayn_research.experiments.run_alpha42 import allocate
from bayn_research.studies.alpha62.alpha62_colab import (
    CHUNK_BYTES,
    OUTPUTS,
    STUDY,
    accept_readback,
    bridge_failure,
    checked_registration,
    colab_bridge_server,
    pace_execution,
)
from bayn_research.studies.alpha62.alpha62_formal import verify_cuda_receipt, verify_transport
from bayn_research.studies.alpha62.alpha62_protocol import (
    ACTIVATION_REPEAT,
    ARMS,
    EXPERIMENT,
    FIRST,
    FUSION_REPEAT,
    HISTORY,
    HYPOTHESIS,
    LAST,
    PRETRAIN_ENDS,
    PRIMARY,
    REPEAT,
    SEEDS,
    SESSIONS,
    STAGGER,
    STOCKS,
    TRANCHES,
    encoder_registration,
    registration_bytes,
)
from bayn_research.studies.alpha62.alpha62_telemetry import summary
from bayn_research.validation.portfolio import OpeningReplay

torch = pytest.importorskip("torch")
from bayn_research.studies.alpha62.alpha62_activation_profile import (  # noqa: E402
    ENCODERS,
    measurements,
    qualifies_nhwc,
    replay_key,
)
from bayn_research.studies.alpha62.alpha62_fit import (  # noqa: E402
    admitted_starts,
    draw_starts,
    episode_indices,
    portfolio_loss,
    train,
)
from bayn_research.studies.alpha62.alpha62_microstructure import (  # noqa: E402
    Microstructure,
    channels_last_time_conv,
    exact_episode,
    microstructure,
    neutral_basis,
    projection_audit,
    tranche_targets,
)
from bayn_research.studies.alpha62.alpha62_worker import write_result  # noqa: E402


@pytest.fixture(scope="module", autouse=True)
def small_thread_pool():
    threads = torch.get_num_threads()
    torch.set_num_threads(1)
    yield
    torch.set_num_threads(threads)


def test_preregistration_uses_exact_equity_roster():
    doc = checked_registration()
    protocol = doc["study"]
    assert protocol["source"]["stocks"] == list(STOCKS)
    assert protocol["source"]["crypto_observations"] == protocol["source"]["sealed_looks"] == 0
    # Keep the exact on-wire preregistrations for the completed Colab runs.
    for value, expected in (
        (protocol, "4be73973c159549af4798f7db5fa172bb8a84862f48e656be4462dfbf3c67f74"),
        (doc["execution_annexes"][REPEAT], "68c35c9bdd81785cabc9253349b1e4e051f4b80cb949edb957f6d9ffb985a906"),
        (
            doc["execution_annexes"][ACTIVATION_REPEAT],
            "467f163cdb6988030c9083abe1c7dd93a9184a9edf3073d5674fa34577bf3780",
        ),
        (doc["execution_annexes"][FUSION_REPEAT], "9789978048e921ea70c2670d5d62e0612a8b3a4c60b774266de305cf26f8fab0"),
    ):
        assert hashlib.sha256(registration_bytes(value)).hexdigest() == expected


def test_colab_upload_pacing_respects_the_rolling_gateway_quota():
    tick = 0.0
    requests = []

    async def pause(seconds):
        nonlocal tick
        tick += seconds

    async def call(name, args):
        if name == "execute_code":
            requests.append(tick)
        return args

    async def upload():
        execute = pace_execution(call, monotonic=lambda: tick, sleep=pause)
        for index in range(100):
            args = {"executionId": str(index)}
            assert await execute("execute_code", args) is args
        before = tick
        await execute("list_runtimes", {})
        assert tick == before

    asyncio.run(upload())
    assert len(requests) == 100
    assert all(now - seventh >= 62 for now, seventh in zip(requests[6:], requests, strict=False))


def test_approved_colab_bridge_overrides_are_forwarded_to_the_child(monkeypatch):
    env = {"COLAB_MCP_GATEWAY_URL": "http://localhost:8080/mcp", "COLAB_MCP_TOKEN_PATH": "/test/token"}
    for name, value in env.items():
        monkeypatch.setenv(name, value)
    monkeypatch.setenv("ALPHA62_UNRELATED_ENV", "not forwarded")
    assert colab_bridge_server().env == env


def test_colab_gateway_outage_and_http_429_reattach_the_exact_execute_request():
    spec = {"variant": "VARIANT_GPU", "accelerator": "L4", "shape": "SHAPE_STANDARD"}
    names, execute_args, pauses = [], [], []

    async def call(name, args):
        if name == "list_runtimes":
            return {"runtimes": [{"name": name} for name in names]}
        if name == "list_runtime_specs":
            return {"runtimeSpecs": [{"eligible": True, "key": spec}]}
        if name == "create_runtime":
            names.append("runtimes/" + args["runtimeId"])
            return {"name": names[0]}
        if name == "create_session":
            return {"name": names[0] + "/sessions/bayn"}
        if name == "execute_code":
            execute_args.append(args)
            if len(execute_args) == 1:
                raise bridge_failure(
                    McpError(
                        ErrorData(code=-32603, message="Unable to connect. Is the computer able to access the url?")
                    )
                )
            if len(execute_args) == 2:
                raise bridge_failure("colab_upstream_error: Colab returned HTTP 429.")
            return {"stdout": "upload acknowledged"}
        if name == "delete_session":
            assert args["name"] == names[0] + "/sessions/bayn"
            return {}
        assert name == "delete_runtime" and args["name"] == names.pop()
        return {}

    async def workload(execute):
        return await execute("registered absolute chunk write")

    async def sleep(seconds):
        pauses.append(seconds)

    receipt = asyncio.run(allocate(workload, call, sleep=sleep, allowed_specs={("L4", "SHAPE_STANDARD")}))
    assert receipt["stdout"] == "upload acknowledged" and names == []
    assert len(execute_args) == 3 and execute_args[0] == execute_args[1] == execute_args[2]
    assert execute_args[0]["executionId"] and 1 in pauses and 15 in pauses
    assert bridge_failure(McpError(ErrorData(code=-32000, message="Colab returned HTTP 429."))).code == "RATE_LIMITED"
    assert bridge_failure("PERMISSION_DENIED: Colab returned HTTP 429.").code == "PERMISSION_DENIED"


def test_profile_counts_only_direct_tensor_counter_inside_optimizer_range(tmp_path):
    database, raw = tmp_path / "profile.sqlite", tmp_path / "tensor.csv"
    phase = "alpha62:test"
    start = 800_000_000
    conn = sqlite3.connect(database)
    with conn:
        conn.executescript(
            "CREATE TABLE StringIds (id, value);"
            "CREATE TABLE NVTX_EVENTS (start, end, text, textId);"
            "CREATE TABLE TARGET_INFO_GPU_METRICS (typeId, metricId, metricName);"
            "CREATE TABLE GPU_METRICS (typeId, metricId, timestamp, value);"
        )
        conn.execute("INSERT INTO StringIds VALUES (10, ?)", (phase,))
        conn.execute("INSERT INTO NVTX_EVENTS VALUES (?, ?, NULL, 10)", (start, start + 3_500_000_000))
        conn.executemany(
            "INSERT INTO TARGET_INFO_GPU_METRICS VALUES (?, ?, ?)",
            [(5, 1, "Tensor Active [Throughput %]"), (5, 2, "SMs Active"), (5, 3, "Tensor Active / FP16 Active")],
        )
        conn.executemany(
            "INSERT INTO GPU_METRICS VALUES (5, ?, ?, ?)",
            [
                (1, start + 1_000_000_000 * second + i * 50_000_000, value)
                for second, count, value in [(-1, 20, 99), (0, 20, 92), (1, 15, 100), (2, 16, 8), (3, 9, 100)]
                for i in range(count)
            ]
            + [(2, start + i * 50_000_000, 100) for i in range(65)],
        )
    try:
        name, regions = measurements(database, raw, {phase})
        assert name == "Tensor Active [Throughput %]"
        assert regions[phase] == {
            "possible_seconds": 3,
            "well_sampled_seconds": 2,
            "median_pct": 50.0,
            "seconds_at_least_90pct": 1,
            "samples": 60,
        }
        with conn:
            conn.execute("DELETE FROM TARGET_INFO_GPU_METRICS WHERE metricId=1")
        name, regions = measurements(database, raw, {phase})
        assert name is None and regions[phase]["seconds_at_least_90pct"] == 0
    finally:
        conn.close()


@pytest.mark.parametrize("hierarchical", [True, False])
def test_device_episode_addresses_match_eager_causal_windows(hierarchical):
    rng = np.random.default_rng(42)
    for end in PRETRAIN_ENDS:
        starts = draw_starts(rng, end, 1 if hierarchical else 32)
        first = torch.as_tensor(starts)
        window, decisions, local, labels = episode_indices(first, hierarchical, end)
        expected = starts[None, :] + np.arange(TRANCHES)[:, None] * STAGGER
        np.testing.assert_array_equal(decisions.numpy(), expected)
        np.testing.assert_array_equal(window[local].numpy(), expected.flatten())
        assert int(labels.max()) < end
        assert int(window[0]) == (int(starts[0]) - HISTORY + 1 if hierarchical else 0)


def test_tensor_proof_does_not_substitute_busy_or_unavailable_values(tmp_path):
    busy, tensor = tmp_path / "busy.csv", tmp_path / "tensor.csv"
    busy.write_text("2026/11/29 22:34:00.000, 99, 2048\n2026/11/29 22:34:01.000, 98, 2051\n")
    tensor.write_text("# Time, gpu, sm, mmaact\n22:34:00, 0, 99, -\n22:34:01, 0, 98, 44.5\n")
    result = summary(busy, tensor)
    assert result["samples_gpu_busy_at_least_90pct"] == 2
    assert result["tensor_counter"]["samples"] == 1
    assert result["tensor_counter"]["samples_at_least_90pct"] == 0
    assert result["tensor_counter"]["median_pct"] == 44.5
    tensor.write_text("# Time, gpu, sm\n22:34:00, 0, 99\n")
    missing = summary(busy, tensor)["tensor_counter"]
    assert missing["samples"] == 0 and missing["median_pct"] is None


@pytest.mark.parametrize("attack", ["symbol", "date"])
def test_tape_rejects_crypto_and_sealed_calendars_before_decoding_prices(tmp_path, attack):
    available = np.arange(np.datetime64(FIRST, "D"), np.datetime64(LAST, "D") + np.timedelta64(1, "D"))
    dates = available[np.linspace(0, len(available) - 1, SESSIONS, dtype=int)].astype(str)
    symbols = list(STOCKS)
    if attack == "symbol":
        symbols[-1] = "ETH/USD"
    else:
        dates[-1] = "2024-01-02"
    tape = tmp_path / "equity.npz"
    # No price arrays are needed to reject an out-of-scope transport.
    np.savez(tape, dates=dates, symbols=symbols)
    with pytest.raises(ValueError, match="46-stock roster" if attack == "symbol" else "development"):
        load_tape(tape)


def tensors(n=26, a=5):
    rng = np.random.default_rng(322)
    slots = np.full(n, 78)
    slots[11] = 42
    observed = np.broadcast_to((np.arange(78) < slots[:, None])[:, None, :], (n, a, 78))
    shape = observed.shape
    return Tape(
        dates=np.arange(
            np.datetime64("2020-01-01", "D"), np.datetime64("2020-01-01", "D") + np.timedelta64(n, "D")
        ).astype(str),
        slots=slots,
        moves=np.where(observed, rng.integers(-75, 75, shape), 0).astype(np.int8),
        dollars=np.where(observed, rng.integers(15, 166, shape), 0).astype(np.uint8),
        vwap_delta=np.zeros((n, a, 7), dtype=np.int8),
        opening=rng.normal(0, 0.002, (n, a)),
        marks=rng.uniform(25, 26, (n, a, 7)),
        last_slot=np.broadcast_to((slots - 1)[:, None], (n, a)).copy(),
        gk=rng.uniform(0.00005, 0.00010, (n, a)),
        dv=rng.uniform(1e6, 2e6, (n, a)),
    )


@pytest.fixture(scope="module")
def masked_microstructure():
    tape = tensors(n=12, a=2)
    tape.dollars[1, 1] = 0  # An entirely masked stock-day and the early close both cross the same encoder.
    features = microstructure(tape, tape.moves // 2, torch.zeros(len(tape.dates)), "cpu")
    return tape, replace(features, slots=features.slots.double(), daily=features.daily.double())


def test_retaining_activations_preserves_encoder_values_and_gradients(masked_microstructure):
    tape, features = masked_microstructure
    previous = torch.get_num_threads()
    torch.set_num_threads(min(3, os.cpu_count() or 1))
    try:
        torch.manual_seed(321)
        model = Microstructure(PRIMARY).double()
        packed = {}
        for mode, encode in ENCODERS.items():
            out = encode(model, features, 0, len(tape.dates), training=True)
            grads = torch.autograd.grad(out.square().mean(), model.scale.parameters())
            packed[mode] = out, torch.cat([g.flatten() for g in grads])
        for mode in ("retained", "packed"):
            torch.testing.assert_close(packed[mode], packed["checkpointed"], rtol=1e-11, atol=1e-13)
    finally:
        torch.set_num_threads(previous)


@pytest.mark.parametrize("arm", ARMS)
def test_channels_last_encoder_preserves_same_filters_scores_and_gradients(arm, masked_microstructure):
    _, f = masked_microstructure
    listed = f.observed.any(-1)
    previous = torch.get_num_threads()
    torch.set_num_threads(min(3, os.cpu_count() or 1))
    try:
        torch.manual_seed(42)
        reference = Microstructure(arm).double()
        torch.manual_seed(42)
        trial = Microstructure(arm, convolution=channels_last_time_conv).double()
        torch.testing.assert_close(reference.state_dict(), trial.state_dict(), rtol=0, atol=0)

        def values(model):
            emb = model.day_embeddings(f.slots, f.observed, f.daily)
            scores = model.score(emb, listed).double()
            grads = torch.autograd.grad(scores.square().mean(), tuple(model.parameters()))
            return emb, scores, grads

        torch.testing.assert_close(values(trial), values(reference), rtol=1e-8, atol=1e-11)
    finally:
        torch.set_num_threads(previous)


def test_nhwc_requires_parity_and_complete_direct_tensor_coverage_for_each_window():
    protocol = encoder_registration()
    parity = [
        {
            "mode": "nhwc",
            "arm": arm,
            "end": end,
            "loss_abs_error": 1e-7,
            "grad_relative_l2_error": 0.002,
            "reference_gradient_l2": 0.01,
        }
        for arm, _ in protocol["plan"]
        for end in protocol["ends"]
    ]
    counter = "Tensor Active [Throughput %]"
    counts = {"possible_seconds": 10, "well_sampled_seconds": 10, "seconds_at_least_90pct": 9}
    windows = {replay_key("nhwc", row["arm"], row["end"]): counts.copy() for row in parity}
    assert qualifies_nhwc(protocol, parity, counter, windows)
    assert not qualifies_nhwc(protocol, parity, "Tensor Active / FP16 Active", windows)
    assert not qualifies_nhwc(protocol, parity[:-1], counter, windows)
    assert not qualifies_nhwc(protocol, [*parity[:-1], parity[-1] | {"grad_relative_l2_error": 0.03}], counter, windows)
    first = next(iter(windows))
    assert not qualifies_nhwc(protocol, parity, counter, windows | {first: counts | {"seconds_at_least_90pct": 8}})
    assert not qualifies_nhwc(protocol, parity, counter, windows | {first: counts | {"well_sampled_seconds": 9}})


@pytest.mark.parametrize("arm", ARMS)
def test_rebuilt_intraday_and_macro_suffix_cannot_change_neural_prefix(arm):
    tape = tensors()
    pivot = 19
    pressure = tape.moves // 2
    macro = torch.linspace(-0.03, 0.03, len(pressure))
    stock_mask = torch.ones((len(pressure), tape.moves.shape[1]), dtype=torch.bool)
    model = Microstructure(arm).eval()
    assert 1_800_000 <= sum(p.numel() for p in model.parameters()) <= 2_500_000

    def score(src, bar_vwap, ref):
        f = microstructure(src, bar_vwap, ref, torch.device("cpu"))
        assert f.observed[11].sum().item() == 42 * stock_mask.shape[1]
        assert (f.slots[11, :, 42:] == 0).all()
        with torch.no_grad():
            return model.score(model.day_embeddings(f.slots, f.observed, f.daily), stock_mask)

    first = score(tape, pressure, macro)
    changed, v, m = tape.moves.copy(), pressure.copy(), macro.clone()
    changed[pivot:] = np.clip(-changed[pivot:].astype(np.int16) + 30, -127, 127)
    v[pivot:] *= -1
    m[pivot:] -= 0.07
    other = score(replace(tape, moves=changed), v, m)
    assert first[:pivot].numpy().tobytes() == other[:pivot].numpy().tobytes()
    assert not torch.equal(first[pivot:], other[pivot:])


def test_maturity_and_interior_fold_masks():
    mask = np.ones(160, dtype=bool)
    mask[72:90] = False
    usable = admitted_starts(mask, 132).numpy()
    assert usable[51]  # Endpoint 71, before the held-out segment.
    assert not usable[52:90].any()  # Neither endpoint checks nor row-count tolerances let a crossing label through.
    assert usable[91]
    assert not usable[92:].any()  # Endpoint 112 or later violates the independent 20-session cutoff.


def test_k4_average_reprojects_to_current_dollar_and_two_betas():
    generator = torch.Generator().manual_seed(42)
    rows, names = 90, 46
    opts = {"generator": generator, "dtype": torch.float64}
    scores = torch.randn((rows, names), **opts)
    spy, macro = torch.randn((2, rows, names), **opts)
    risk = 0.01 + 0.02 * torch.rand((rows, names), **opts)
    eligible = torch.ones_like(risk, dtype=torch.bool)
    eligible[:40, :10] = False
    eligible[60:, 7:12] = False
    basis = neutral_basis(eligible, spy, macro)
    weights = tranche_targets(scores, basis, risk, eligible, STAGGER)
    gross, name, diag, residual, unavailable = projection_audit(weights, basis, risk, eligible)
    assert (gross[30:] > 0).all()
    assert gross[0] <= 0.8 / TRANCHES + 1e-12
    assert gross.max() <= 0.8 + 1e-12
    assert name.max() <= 0.12
    assert diag.max() <= 0.12
    assert residual.max() < 1e-10
    assert unavailable.max() == 0
    for raw_basis in (torch.ones_like(risk), spy, macro):
        assert (weights * raw_basis).sum(-1).abs().amax().item() < 1e-10

    # A later change cannot alter a target or its trailing tranche stack before the cutoff.
    scores[61:] *= -3
    changed = tranche_targets(scores, basis, risk, eligible, STAGGER)
    assert changed[:61].numpy().tobytes() == weights[:61].numpy().tobytes()
    assert not torch.equal(changed[61:], weights[61:])


def test_training_pnl_matches_quote_deferred_replay_and_is_differentiable():
    n = STAGGER * TRANCHES + 1
    rng = np.random.default_rng(41)
    dates = np.busday_offset("2020-01-02", np.arange(n))
    price = 20 * np.exp(rng.normal(0, 0.01, (n, 4)).cumsum(0))
    bars = np.stack((price * 0.999, price * 1.02, price * 0.98, price), -1)
    bars[1, 0] = np.nan  # The first order must wait rather than becoming directional on day one.
    replay = OpeningReplay(dates, bars)
    targets = torch.tensor(
        [
            [0.15, -0.12, -0.05, 0.02],
            [-0.10, 0.09, 0.06, -0.05],
            [0.04, 0.06, -0.08, -0.02],
            [-0.12, 0.10, -0.04, 0.06],
        ],
        dtype=torch.float64,
        requires_grad=True,
    )
    net, turnover = exact_episode(
        targets,
        *(torch.from_numpy(x[1:]) for x in (replay.overnight, replay.intraday, replay.quoted)),
        torch.from_numpy(replay.days).to(targets.dtype),
    )
    aims = np.zeros((n, targets.shape[-1]))
    pick = (np.arange(n) % STAGGER == 0) & (np.arange(n) < n - 1)
    aims[pick] = targets.detach().numpy()
    expected = replay.run(aims, (5,), annual_borrow=0.005, long_only=None, rebalance_mask=pick, defer_unquoted=True)
    assert turnover[0] == 0 and turnover[1] > 0
    np.testing.assert_allclose(net.detach().numpy(), expected.returns[0, 1:], rtol=0, atol=2e-15)
    np.testing.assert_allclose(turnover.detach().numpy(), expected.turnover[0, 1:], rtol=0, atol=2e-15)
    (net.log1p().mean() - 0.001 * turnover.mean()).backward()
    assert torch.isfinite(targets.grad).all()
    assert targets.grad.abs().sum() > 0


def test_training_has_no_cpu_fallback():
    tape = tensors()
    features = microstructure(tape, tape.moves // 2, torch.zeros(len(tape.dates)), torch.device("cpu"))
    with pytest.raises(RuntimeError, match="no CPU training path"):
        train(None, features, None, torch.bfloat16)


def test_portfolio_loss_compiles_as_one_graph_and_preserves_the_score_gradient():
    # A synthetic accounting/gradient check, not model training or a CPU fallback.
    rng = torch.Generator().manual_seed(62)
    batch, names = 2, len(STOCKS)
    days = STAGGER * TRANCHES

    def noise(*shape):
        return torch.randn(*shape, generator=rng)

    risk = 0.02 + 0.001 * noise(TRANCHES, batch, names)
    eligible = torch.ones_like(risk, dtype=torch.bool)
    eligible[:, :, -3:] = False
    basis = neutral_basis(eligible, noise(*risk.shape), noise(*risk.shape))
    quoted = torch.ones(days, batch, names, dtype=torch.bool)
    quoted[0, 0, :10] = False  # The first basket must wait for the whole order to be executable.
    quoted[STAGGER, 1, :10] = False
    args = (
        basis,
        risk,
        eligible,
        1 + noise(days, batch, names) * 0.007,
        1 + noise(days, batch, names) * 0.007,
        quoted,
        torch.ones(days, batch, dtype=torch.int64),
        noise(*risk.shape, 2) * 0.1,
        noise(days, batch) * 0.01,
    )
    # Verify a complete forward/backward graph without requiring GPU compiler tooling locally.
    compiled = torch.compile(portfolio_loss, backend="aot_eager", dynamic=False, fullgraph=True)
    scores = noise(*risk.shape).requires_grad_()
    value = portfolio_loss(scores, *args)
    grad = torch.autograd.grad(value, scores)[0]
    other = compiled(scores, *args)
    other_grad = torch.autograd.grad(other, scores)[0]
    assert torch.isfinite(value) and grad.abs().max() > 0
    assert torch.count_nonzero(grad[..., -3:]) == 0
    torch.testing.assert_close(other, value, atol=1e-7, rtol=1e-5)
    torch.testing.assert_close(other_grad, grad, atol=1e-7, rtol=1e-5)


def test_receipt_binds_compact_result_members_and_exact_cleanup(tmp_path):
    runtime = "runtimes/bayn-exp-1231231231-0123456789abcdef"
    result = tmp_path / "result.zip"
    gpu = {"cuda": True, "device": "NVIDIA A100-SXM4-40GB"}
    canonical = {"experiment_id": EXPERIMENT}
    contents = {"gpu.json": json.dumps(gpu).encode(), "canonical.json": json.dumps(canonical).encode()}
    files = {}
    with zipfile.ZipFile(result, "w", compression=zipfile.ZIP_LZMA) as archive:
        for name in OUTPUTS:
            data = contents.get(name, name.encode())
            (tmp_path / name).write_bytes(data)
            archive.writestr(name, data)
            files[name] = hashlib.sha256(data).hexdigest()
    manifest = {
        "runtime_spec": {"variant": "VARIANT_GPU", "accelerator": "A100", "shape": "SHAPE_STANDARD"},
        "teardown": {"delete_runtime": runtime, "delete_session": f"{runtime}/sessions/bayn"},
        "runtimes_after_cleanup": [],
        "lease_minutes": 60,
        "poll_seconds": 60,
        "chunk_bytes": CHUNK_BYTES,
        "result_bytes": result.stat().st_size,
        "result_sha256": hashlib.sha256(result.read_bytes()).hexdigest(),
        "payload_bytes": 99 * CHUNK_BYTES + 1,
        "upload_chunks": 100,
        "files": files,
    }
    transport = tmp_path / "transport.json"
    transport.write_text(json.dumps(manifest))
    assert verify_transport(tmp_path) == (manifest, gpu, canonical)
    replacement = json.dumps(gpu | {"tampered": True}).encode()
    (tmp_path / "gpu.json").write_bytes(replacement)
    with pytest.raises(ValueError, match="output digest verification failed"):
        verify_transport(tmp_path)
    files["gpu.json"] = hashlib.sha256(replacement).hexdigest()
    transport.write_text(json.dumps(manifest))
    with pytest.raises(ValueError, match=r"does not match the verified archive: gpu\.json"):
        verify_transport(tmp_path)
    (tmp_path / "gpu.json").write_bytes(contents["gpu.json"])
    files["gpu.json"] = hashlib.sha256(contents["gpu.json"]).hexdigest()
    manifest["teardown"]["delete_session"] = "runtimes/someone-else/sessions/bayn"
    transport.write_text(json.dumps(manifest))
    with pytest.raises(ValueError, match="runtime cleanup"):
        verify_transport(tmp_path)


def test_cuda_admission_uses_measured_axes_and_replay_errors():
    gpu = {
        "schema": "bayn.research.alpha62.cuda.v1",
        "primary": PRIMARY,
        "arms": list(ARMS),
        "trajectories": [{"arm": arm, "seed": seed} for arm in ARMS for seed in SEEDS],
        "parity": {"returns": 1e-14, "turnover": 2e-14, "borrow": 0},
        "authority_state": "OBSERVE",
        "crypto_observations": 0,
        "sealed_looks": 0,
    }
    canonical = {
        "experiment_id": EXPERIMENT,
        "hypothesis": HYPOTHESIS,
        "universe": list(STOCKS),
        "pack_kind": "archive",
        "max_date": LAST,
        "stress": {"phase_average": {"phase_sharpes_5bp": [0.0] * STAGGER}},
    }
    verify_cuda_receipt(gpu, canonical)
    for changed in (
        {"parity": gpu["parity"] | {"turnover": 1e-11}},
        {"sealed_looks": 1},
        {"crypto_observations": 1},
        {"trajectories": [row for row in gpu["trajectories"] if row["seed"] != SEEDS[-1]]},
    ):
        with pytest.raises(ValueError, match="CUDA provenance"):
            verify_cuda_receipt(gpu | changed, canonical)
    with pytest.raises(ValueError, match="CUDA provenance"):
        verify_cuda_receipt(gpu, canonical | {"stress": {"phase_average": {"phase_sharpes_5bp": [0.0]}}})


def test_worker_receipt_completes_the_shared_colab_reader(tmp_path):
    binding = {"test_binding": "test"}
    (tmp_path / "canonical.json").write_text("{}\n")
    (tmp_path / "progress.log").write_text("test worker\n")
    (tmp_path / "nvidia.csv").write_text("device samples\n")
    (tmp_path / "tensor.csv").write_text("tensor samples\n")
    write_result(
        tmp_path,
        {
            "binding": binding,
            "primary": PRIMARY,
            "arms": list(ARMS),
            "authority_state": "OBSERVE",
            "sealed_looks": 0,
            "crypto_observations": 0,
            "cuda": True,
            "device": "test device label",
        },
        {},
        {},
        workload_seconds=4.5,
    )
    result = tmp_path / "result.zip"
    with zipfile.ZipFile(result, "w", compression=zipfile.ZIP_LZMA) as archive:
        for name in OUTPUTS:
            archive.write(tmp_path / name, name)
    raw = result.read_bytes()
    accepted = accept_readback(
        raw,
        {"binding": binding, "payload_sha256": "a" * 64},
        {
            "payload_sha256": "a" * 64,
            "result_sha256": hashlib.sha256(raw).hexdigest(),
            "chunk_bytes": CHUNK_BYTES,
            "lease_minutes": 60,
            "runtimes_after_cleanup": [],
        },
        tmp_path / "accepted",
        study=STUDY,
    )
    assert accepted["seconds"] == 4.5
