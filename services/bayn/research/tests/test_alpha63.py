"""ALPHA-63 contract checks; no CPU training is performed."""

import asyncio
import base64
import hashlib
import itertools
import json
import os
import sqlite3
import zipfile
from dataclasses import replace
from importlib.util import find_spec
from pathlib import Path

import numpy as np
import pytest

from bayn_research.data.alpha34_equities import DEV_END, DEV_START, SESSIONS, STOCKS
from bayn_research.playground.colab_runner import ColabFailure
from bayn_research.playground.dev_pack import sha256_file
from bayn_research.studies.alpha63.alpha63_colab import resume_execution
from bayn_research.studies.alpha63.alpha63_inputs import Inputs, features, load_market
from bayn_research.studies.alpha63.alpha63_protocol import AUDIT_LIMITS, ETFS, LABELS, MIN_MATURITY_GAP, SEEDS, WARMUP
from bayn_research.studies.alpha63.alpha63_run import STUDY, write_panel

HAS_TORCH = find_spec("torch") is not None
requires_torch = pytest.mark.skipif(not HAS_TORCH, reason="requires the optional PyTorch dependency")
if HAS_TORCH:
    import torch

    from bayn_research.studies.alpha63.alpha63_distribution import (
        DistributionPolicy,
        bounded_decay,
        distribution_loss,
        growth_loss,
        quantile_rule,
    )
    from bayn_research.studies.alpha63.alpha63_training import (
        HOLD,
        DeviceRows,
        Trainer,
        fit_days,
        fit_mask,
        plan,
        tranche_book,
        windows,
    )
    from bayn_research.studies.alpha63.alpha63_worker import Builders


@pytest.fixture(scope="module")
def panel():
    rng = np.random.default_rng(6363)
    days = np.linspace(np.datetime64(DEV_START).astype(int), np.datetime64(DEV_END).astype(int), SESSIONS, dtype=int)
    dates = days.astype("datetime64[D]").astype("U10")

    def bars(assets):
        prices = 100 * np.exp(rng.normal(0, 0.014, (len(dates), assets)).cumsum(axis=0))
        values = np.repeat(prices[..., None], 6, axis=-1)
        values[..., 4] = 1e6
        return values

    stocks = bars(len(STOCKS))
    stocks[(dates >= "2020-03-31") & (dates <= "2020-04-03"), STOCKS.index("RTX")] = np.nan
    etfs = bars(len(ETFS))
    base = rng.normal(0, 0.005, (len(dates), 2))
    quality = rng.normal(size=(*stocks.shape[:2], 9))
    for arr in (dates, stocks, etfs, base, quality):
        arr.flags.writeable = False
    return Inputs(dates, stocks, etfs, base, ()), quality


@pytest.fixture(scope="module")
def device_rows(panel):
    inputs, quality = panel
    return DeviceRows(inputs, quality, torch.device("cpu"))


def test_admission_rejects_non_roster_and_post_cutoff(panel, tmp_path):
    inputs, _ = panel
    path = tmp_path / "panel.npz"
    bars = np.concatenate((inputs.stocks, inputs.etfs), axis=1)

    def admit(dates, symbols):
        np.savez(path, dates=dates, symbols=symbols, bars=bars, baseline=inputs.baseline)
        return load_market(path, sha256_file(path))

    assert admit(inputs.dates, (*STOCKS, *ETFS))[1].shape[1] == 161
    with pytest.raises(ValueError, match="non-crypto ETF roster"):
        admit(inputs.dates, (*STOCKS, *ETFS[:-1], "UNREGISTERED"))
    with pytest.raises(ValueError, match="only admits development"):
        admit(np.concatenate((inputs.dates[:-1], ["2024-01-02"])), (*STOCKS, *ETFS))


def test_lossless_wire_panel_keeps_original_array_bytes(tmp_path):
    arrays = {
        "dates": np.array(["2023-12-28", "2023-12-29"]),
        "bars": np.array([[[np.nextafter(1, 2), 238.125]], [[np.nan, 0.000000002]]]),
    }
    target = tmp_path / "panel.npz"
    write_panel(target, **arrays)
    with zipfile.ZipFile(target) as archive:
        assert {member.compress_type for member in archive.infolist()} == {zipfile.ZIP_LZMA}
    with np.load(target, allow_pickle=False) as archive:
        assert archive.files == list(arrays)
        for name, expected in arrays.items():
            assert archive[name].dtype == expected.dtype
            assert archive[name].shape == expected.shape
            assert archive[name].tobytes() == expected.tobytes()


def test_observed_daily_turnover_is_required_and_matches_zero_fee_turnover():
    from bayn_research.studies.alpha63.alpha63_formal import ZERO_FEE, pooled_daily_turnover
    from bayn_research.studies.alpha63.alpha63_protocol import CADENCE, COSTS

    daily = np.array([[0.01, 0.03, 0.0], [0.02, 0.0, 0.04], [0.03, 0.04, 0.05]], dtype="<f4")
    annual = 252 * daily.astype(np.float64).mean(axis=-1)
    phases = np.zeros((len(LABELS), CADENCE, len(COSTS)))
    phases[:, :, ZERO_FEE] = annual[:, None]
    lanes = daily.view(np.uint8).reshape(*daily.shape, 4).swapaxes(-1, -2)
    archive = {"pooled_daily_turnover_f32_lanes": lanes}
    np.testing.assert_array_equal(pooled_daily_turnover(archive, phases, 3), daily)
    with pytest.raises(ValueError, match="missing observed daily turnover"):
        pooled_daily_turnover({}, phases, 3)
    with pytest.raises(ValueError, match="zero-fee turnover"):
        pooled_daily_turnover(archive, phases + 1, 3)


@requires_torch
def test_future_market_macro_and_filing_changes_preserve_feature_prefix(panel, device_rows):
    inputs, quality = panel
    p = WARMUP + 95
    expected = device_rows.features
    prices, etfs, baseline, filings = (x.copy() for x in (inputs.stocks, inputs.etfs, inputs.baseline, quality))
    prices[p:, ::3, :4] *= 1.2
    etfs[p:, 0, :4] *= 1.3
    baseline[p:, 1] += 0.012
    filings[p:, ::2, :4] += 2
    observed = features(replace(inputs, stocks=prices, etfs=etfs, baseline=baseline), filings)
    for name in ("values", "macro", "regime", "available", "spy_beta", "macro_beta"):
        a, b = getattr(expected, name), getattr(observed, name)
        assert a[:p].tobytes() == b[:p].tobytes(), name
    for name in ("values", "macro", "regime", "macro_beta"):
        a, b = getattr(expected, name), getattr(observed, name)
        assert a[p:].tobytes() != b[p:].tobytes(), name


@requires_torch
def test_expanding_fit_excludes_any_unadmitted_mark_and_immature_label(panel):
    inputs, _ = panel
    review = np.ones(len(inputs.dates) - WARMUP, dtype=bool)
    review[90:210] = False
    fit = fit_mask(review)
    starts = np.arange(252, len(fit) - HOLD)
    history = list(plan(fit, starts, len(fit)))
    assert len(history) == 4
    for day, _, eligible in history:
        assert eligible.max() + HOLD < day - MIN_MATURITY_GAP
        assert fit[eligible[:, None] + np.arange(HOLD + 1)[None]].all()
    for (_, _, a), (_, _, b) in itertools.pairwise(history):
        assert set(a) < set(b)


@requires_torch
def test_batch_upload_preserves_seeded_trajectory_order():
    starts = np.arange(252, 295)
    for seed in SEEDS:
        rng = np.random.default_rng(seed)
        expected = [windows(rng.choice(starts, size=2, replace=False)) for _ in range(21)]
        assert fit_days(starts, seed, 21, 2).tobytes() == np.stack(expected).tobytes()
    assert fit_days(starts, SEEDS[0], 21, 2).tobytes() != fit_days(starts, SEEDS[1], 21, 2).tobytes()


@requires_torch
def test_original_fit_queue_reuses_mature_checkpoints_across_masks(tmp_path, monkeypatch):
    from types import SimpleNamespace

    trainer = object.__new__(Trainer)
    trainer.scratch = tmp_path
    trainer.refs = {}
    trainer.fit_details = []
    rows = SimpleNamespace(inputs=SimpleNamespace(dates=np.arange(WARMUP + 40)), starts=np.arange(252, 285))
    builders = object.__new__(Builders)
    builders.rows, builders.trainer, builders.steps = rows, trainer, 21
    masks = (np.ones(40, dtype=bool), np.arange(40) > 15)
    rank = torch.zeros(1)
    builders.peer_ranks = {fit.tobytes(): rank for fit in masks}
    calls = []

    def capture(data, label, seed, starts, steps, ranks):
        assert data is rows and steps == 21
        assert starts[-1] + HOLD < WARMUP - MIN_MATURITY_GAP
        assert ranks is (rank if label == LABELS[2] else None)
        calls.append((label, seed))
        return {"frozen": torch.tensor(seed)}

    monkeypatch.setattr(trainer, "fit", capture)
    builders.train_original(masks)
    assert calls == list(itertools.product(LABELS, SEEDS))
    assert len(trainer.refs) == len(trainer.fit_details) == len(LABELS)


@requires_torch
def test_quantile_head_decay_and_objective_are_differentiable():
    torch.manual_seed(63)
    model = DistributionPolicy(38, 144, dynamic=True).eval()
    assert 2_000_000 <= sum(p.numel() for p in model.parameters()) <= 2_800_000
    inputs = torch.randn(5, len(STOCKS), 38)
    stock = torch.cat((inputs, torch.ones_like(inputs)), dim=-1)
    valid = torch.ones(stock.shape[:2], dtype=torch.bool)
    regime = torch.randn(5, 3)
    q, decay = model(stock, torch.randn(5, 144), regime, valid)
    assert bool((q.diff(dim=-1) > 0).all())
    assert bool((decay[:, 0] >= 0.15).all())
    extremes = bounded_decay(torch.tensor([[100.0, -100, -100, -100], [-100.0, 100, -100, -100]]))
    assert torch.allclose(extremes.sum(dim=-1), torch.ones(2))
    assert bool(((extremes >= 0.10 - 1e-7) & (extremes <= 0.45 + 1e-7)).all())
    loss = distribution_loss(q, torch.zeros_like(q[..., 0]), valid, quantile_rule(q.device))
    grad = torch.autograd.grad(loss + decay[:, 0].mean(), (model.quantiles[-1].weight, model.decay[-1].weight))
    assert all(g.isfinite().all() and g.abs().sum() > 0 for g in grad)


@requires_torch
def test_reused_quantile_rule_preserves_masked_pinball_and_crps():
    quantiles = torch.zeros((1, 2, 9))
    rule = quantile_rule(quantiles.device)
    target = torch.tensor([[2.0, -4.0]])
    observed = torch.tensor([[True, False]])
    torch.testing.assert_close(distribution_loss(quantiles, target, observed, rule), torch.tensor(3.0))
    torch.testing.assert_close(distribution_loss(quantiles, -target, observed, rule), torch.tensor(3.0))


@requires_torch
def test_overlap_is_same_phase_and_hard_audited(device_rows):
    rows = device_rows
    torch.manual_seed(12)
    day = np.arange(WARMUP, WARMUP + 45)
    q = torch.randn(len(day), len(STOCKS), 9).sort(dim=-1).values
    coeff = bounded_decay(torch.randn(len(day), 4))
    weight = tranche_book(q, coeff, rows, day, training=False)
    assert weight.abs().sum() > 0
    audit = rows.projection(day).audit(weight.unsqueeze(1))
    assert all(audit[name] <= bound for name, bound in AUDIT_LIMITS.items())
    altered = q.clone()
    altered[2] *= -7
    shocked = tranche_book(altered, coeff, rows, day, training=False)
    changed = torch.any(weight != shocked, dim=-1).nonzero().flatten().tolist()
    assert changed == [2, 12, 22, 32]
    sampled = windows(np.array([WARMUP, WARMUP + 1]))
    opens, closes, gaps = (x[sampled[:, -3:]] for x in (rows.opens, rows.closes, rows.gaps))
    w = 0.001 * torch.randn(2, 3, len(STOCKS), dtype=torch.float64)
    w.requires_grad_(True)
    fees = w.new_tensor([0.0005])
    (gradient,) = torch.autograd.grad(growth_loss(w, opens, closes, gaps, fees), (w,))
    assert bool(gradient.isfinite().all()) and gradient.abs().sum() > 0


@requires_torch
def test_device_repair_matches_fp64_reference_at_exact_risk_boundary(panel, device_rows):
    pytest.importorskip("triton")
    if not torch.cuda.is_available() and os.environ.get("TRITON_INTERPRET") != "1":
        pytest.skip("requires CUDA or the Triton kernel interpreter for projection-only verification")
    from bayn_research.studies.alpha63.alpha63_device_projection import size

    device = torch.device("cuda" if torch.cuda.is_available() else "cpu")
    rows = device_rows if device.type == "cpu" else DeviceRows(*panel, device)
    day = np.arange(WARMUP, WARMUP + 22)
    risk = rows.projection(day)
    raw = np.random.default_rng(63).standard_t(2, (len(day), 1, len(STOCKS)))
    raw[0] = 0
    raw[1:4, 0, 0] = 100_000
    raw[4, 0, ::2] = 3
    raw[5, 0, 8] = np.inf
    scores = torch.as_tensor(raw, device=device)
    expected = risk.size(scores)
    actual = size(scores, risk)
    assert torch.equal((actual == 0).all(dim=-1), (expected == 0).all(dim=-1))
    assert (actual - expected).abs().max().item() <= 1e-12
    audit = risk.audit(actual)
    assert all(audit[name] <= limit for name, limit in AUDIT_LIMITS.items())


@requires_torch
def test_cpu_training_is_refused(tmp_path):
    with pytest.raises(ValueError, match="CPU fallback is forbidden"):
        Trainer(tmp_path / "states", torch.device("cpu"), torch.float16)


@requires_torch
def test_book_prefix_uses_full_projection_shape_without_future_inputs(panel, device_rows, monkeypatch):
    inputs, _ = panel
    rows = device_rows
    generator = torch.Generator().manual_seed(63)
    days = np.arange(WARMUP, len(inputs.dates))
    q = torch.randn(len(days), len(STOCKS), 9, generator=generator).sort(dim=-1).values
    coeff = bounded_decay(torch.randn(len(days), 4, generator=generator))
    expected = tranche_book(q, coeff, rows, days, training=False)

    calls = []
    project = rows.projection

    def watched(decisions):
        calls.append(decisions.copy())
        return project(decisions)

    monkeypatch.setattr(rows, "projection", watched)
    cut = 513
    actual = tranche_book(q[:cut], coeff[:cut], rows, days[:cut], training=False)
    assert len(calls) == 1
    assert np.array_equal(calls[0], np.minimum(days, days[cut - 1]))
    assert actual.numpy().tobytes() == expected[:cut].numpy().tobytes()


@requires_torch
def test_maturity_mask_keeps_one_row_per_decision_through_quote_gaps(panel, device_rows):
    inputs, _ = panel
    rows = device_rows
    assert rows.label_observed.shape == rows.label.shape == (SESSIONS, len(STOCKS))
    rtx = STOCKS.index("RTX")
    gap = int(np.flatnonzero(np.isnan(inputs.stocks[:, rtx, 0]))[0])
    decisions = np.array([WARMUP, gap - STUDY.protocol()["book"]["cadence_sessions"] - 1, gap - 1, gap + 20])
    assert rows.label_observed[decisions, rtx].tolist() == [True, False, False, True]


def test_executable_preregistration_matches_source():
    path: Path = STUDY.registration_path
    assert json.loads(path.read_bytes()) == STUDY.protocol()


def test_receipt_keeps_contiguous_training_separate_from_cumulative_cuda_time():
    from bayn_research.studies.alpha63.alpha63_formal import original_training_interval

    gpu = {
        "original_train_interval_seconds": 1310,
        "original_train_cuda_elapsed_seconds": 1260,
        "original_train_optimizer_steps": 40,
        "original_train_gpu_utilization_series": [[0.8, 5], [1.82, 95], [1309.8, 99]],
        "workload_seconds": 2460,
        "training_cuda_elapsed_seconds": 1510,
        "fit_populations": [{"source": "original"}, {"source": "original"}, {"source": "canonical"}],
        "steps_per_fit": 2,
    }
    measured = original_training_interval(gpu)
    assert measured["wall_seconds"] == 1310
    assert measured["gpu_utilization_mean_percent"] == pytest.approx((5 + 95 + 99) / 3)
    assert original_training_interval({}) is None
    with pytest.raises(ValueError, match="inconsistent"):
        original_training_interval(gpu | {"original_train_optimizer_steps": 60})
    with pytest.raises(ValueError, match="out of order"):
        original_training_interval(gpu | {"original_train_gpu_utilization_series": [[2, 90], [1, 90]]})


def test_calibration_receipt_rejects_skipping_a_larger_eligible_batch():
    from bayn_research.studies.alpha63.alpha63_formal import verify_engineering_calibration
    from bayn_research.studies.alpha63.alpha63_protocol import EXECUTION_PLAN

    rejected = {"batch": 96, "status": "timed", "seconds_per_step": 0.30, "peak_vram_bytes": 4000, "steps": 8}
    selected = {"batch": 48, "status": "timed", "seconds_per_step": 0.14, "peak_vram_bytes": 3000, "steps": 10}
    gpu = {
        "binding": {"execution_plan": EXECUTION_PLAN},
        "training_batch": 48,
        "projection_reference_max_abs": 1.4e-15,
        "batch_calibration": [rejected, selected],
        "steps_per_fit": 10,
        "planned_model_fits": 1110,
        "optimizer_steps": 11100,
        "successful_optimizer_updates": 11098,
        "warmup_seconds_per_step": 0.14,
        "fit_populations": [{"source": "original"}] * 93,
        "workload_seconds": 2440,
        "original_train_interval_seconds": 1312,
        "original_train_cuda_elapsed_seconds": 1290,
        "original_train_optimizer_steps": 9300,
        "original_train_gpu_utilization_series": [[0.8, 95], [1.82, 95], [1309.8, 99]],
        "training_cuda_elapsed_seconds": 1500,
        "total_vram_bytes": 6000,
        "peak_vram_bytes": 4500,
    }
    verify_engineering_calibration(gpu)
    with pytest.raises(ValueError, match="first eligible batch"):
        verify_engineering_calibration(gpu | {"batch_calibration": [selected | {"batch": 96}, selected]})
    with pytest.raises(ValueError, match="FP64 reference"):
        verify_engineering_calibration(gpu | {"projection_reference_max_abs": 1e-8})


def test_nsight_counter_is_bound_to_markers_and_contiguous_time(tmp_path):
    from bayn_research.studies.alpha63.alpha63_tensor_activity import (
        BEGIN,
        END,
        EXCLUSIVE,
        MIXED,
        NANOSECONDS,
        read_tensor_interval,
        sustained_tensor_seconds,
    )

    database = tmp_path / "nsight.sqlite"
    with pytest.raises(sqlite3.OperationalError):
        read_tensor_interval(database)
    assert not database.exists()
    begin, elapsed = 3 * NANOSECONDS, 1205
    with sqlite3.connect(database) as db:
        db.executescript(
            """
            CREATE TABLE NVTX_EVENTS (start INTEGER, text TEXT, textId INTEGER);
            CREATE TABLE StringIds (id INTEGER, value TEXT);
            CREATE TABLE TARGET_INFO_GPU_METRICS (metricId INTEGER, metricName TEXT);
            CREATE TABLE GPU_METRICS (timestamp INTEGER, metricId INTEGER, value REAL);
            """
        )
        db.executemany(
            "INSERT INTO NVTX_EVENTS VALUES (?, ?, NULL)",
            [(begin, BEGIN), (begin + elapsed * NANOSECONDS, END)],
        )
        db.execute("INSERT INTO TARGET_INFO_GPU_METRICS VALUES (1, ?)", (f"{EXCLUSIVE} [Throughput %]",))
        db.executemany(
            "INSERT INTO GPU_METRICS VALUES (?, 1, 92)",
            [(begin + i * NANOSECONDS // 10,) for i in range(-10, (elapsed + 1) * 10)],
        )
    activity = read_tensor_interval(database)
    assert len(activity["seconds"]) == elapsed
    assert activity["metric_label"] == f"{EXCLUSIVE} [Throughput %]"
    assert sustained_tensor_seconds(activity, elapsed) == 1200
    assert sustained_tensor_seconds(activity | {"metric": MIXED}, elapsed) == 0
    gapped = activity | {"seconds": [row for row in activity["seconds"] if row[0] != 602]}
    assert sustained_tensor_seconds(gapped, elapsed) == 600
    with pytest.raises(ValueError, match="wall clock disagree"):
        sustained_tensor_seconds(activity, elapsed - 10)


def test_result_receipt_binds_actual_archive_and_members(tmp_path):
    from bayn_research.playground.colab_runner import CHUNK_BYTES
    from bayn_research.studies.alpha63.alpha63_formal import verify_archive

    result = tmp_path / "result.zip"
    files = {}
    with zipfile.ZipFile(result, "w", compression=zipfile.ZIP_LZMA) as archive:
        for name in STUDY.outputs:
            member = tmp_path / name
            member.write_bytes(name.encode())
            archive.write(member, name)
            files[name] = sha256_file(member)
    transport = {
        "chunk_bytes": CHUNK_BYTES,
        "lease_minutes": 60,
        "poll_seconds": 60,
        "runtimes_after_cleanup": [],
        "download_seconds": 11.5,
        "result_bytes": result.stat().st_size,
        "result_sha256": sha256_file(result),
        "files": files,
    }
    verify_archive(tmp_path, transport)
    with pytest.raises(ValueError, match="owned teardown"):
        verify_archive(tmp_path, transport | {"runtimes_after_cleanup": ["runtimes/unreleased"]})
    (tmp_path / "gpu.json").write_bytes(b"changed")
    with pytest.raises(ValueError, match="do not bind"):
        verify_archive(tmp_path, transport)


def test_new_capture_uses_shared_cuda_transport_verification(tmp_path):
    from bayn_research.playground.colab_runner import CHUNK_BYTES
    from bayn_research.studies.alpha63.alpha63_formal import verified_capture

    gpu = {"cuda": True, "cuda_version": "13.0", "device": "NVIDIA A100-SXM4-40GB"}
    canonical = {"experiment_id": "ALPHA-63"}
    (tmp_path / "gpu.json").write_text(json.dumps(gpu))
    (tmp_path / "canonical.json").write_text(json.dumps(canonical))
    for name in ("phases.npz", "progress.log"):
        (tmp_path / name).write_bytes(name.encode())
    result = tmp_path / "result.zip"
    with zipfile.ZipFile(result, "w", compression=zipfile.ZIP_LZMA) as archive:
        for name in STUDY.outputs:
            archive.write(tmp_path / name, name)
    transport = {
        "chunk_bytes": CHUNK_BYTES,
        "lease_minutes": 60,
        "poll_seconds": 60,
        "runtimes_after_cleanup": [],
        "download_seconds": 1.0,
        "result_bytes": result.stat().st_size,
        "result_sha256": sha256_file(result),
        "runtime_spec": {"accelerator": "A100", "shape": "SHAPE_STANDARD", "variant": "VARIANT_GPU"},
        "files": {name: sha256_file(tmp_path / name) for name in STUDY.outputs},
    }
    receipt = tmp_path / "transport.json"
    receipt.write_text(json.dumps(transport))
    assert verified_capture(tmp_path) == (transport, gpu, canonical)
    receipt.write_text(json.dumps(transport | {"runtime_spec": transport["runtime_spec"] | {"accelerator": "T4"}}))
    with pytest.raises(ValueError, match="GPU runtime spec"):
        verified_capture(tmp_path)


@pytest.mark.parametrize(
    ("name", "code", "failures", "expected_delays"),
    [
        ("execute_code", "colab_tool_error", 3, [15, 30, 60]),
        ("execute_code", "colab_tool_error", 4, [15, 30, 60]),
        ("execute_code", "colab_execution_failed", 1, []),
        ("create_runtime", "colab_tool_error", 1, []),
    ],
)
def test_opaque_colab_execution_reattaches_only_the_same_request(name, code, failures, expected_delays):
    args = {"session": "runtimes/example/sessions/study", "executionId": "stable-id", "code": "print('done')"}
    calls, delayed = [], []

    async def call(tool, request):
        assert tool == name
        assert request is args
        calls.append(request["executionId"])
        if len(calls) <= failures:
            raise ColabFailure(code)
        return {"stdout": "done"}

    async def sleep(delay):
        delayed.append(delay)

    operation = resume_execution(call, name, args, sleep=sleep)
    if failures == 3:
        assert asyncio.run(operation) == {"stdout": "done"}
    else:
        with pytest.raises(ColabFailure, match=code):
            asyncio.run(operation)
    assert calls == ["stable-id"] * (1 + len(expected_delays))
    assert delayed == expected_delays


def test_frozen_registration_cannot_fetch_an_unregistered_object(tmp_path, monkeypatch):
    from bayn_research.studies.alpha63 import alpha63_formal

    receipt = tmp_path / "registration.json"
    receipt.write_text(json.dumps({"uri": "s3://agents-artifacts/unregistered.json", "sha256": "a" * 64}))

    def unexpected_read(*_):
        pytest.fail("invalid preregistration reached the archive")

    monkeypatch.setattr(alpha63_formal, "read_object", unexpected_read)
    with pytest.raises(ValueError, match="invalid private preregistration reference"):
        alpha63_formal.read_preregistration_proof(receipt)


@pytest.mark.parametrize("cleanup_denied", [False, True])
def test_colab_reconnects_and_spools_before_cleanup(tmp_path, monkeypatch, cleanup_denied):
    from bayn_research.playground.colab_runner import Payload
    from bayn_research.studies.alpha63 import alpha63_colab

    packed, result = b"selected input", b"verified result page fixture"
    payload = Payload(packed, hashlib.sha256(packed).hexdigest(), DEV_END, 1)
    output = tmp_path / "results"
    spool = output.with_name("results.verified-readback")
    runtime = None
    calls, upload_ids = [], []
    prepared = {"bytes": len(result), "sha256": hashlib.sha256(result).hexdigest(), "returncode": 0}

    async def request(_server, method, args):
        nonlocal runtime
        calls.append(method)
        if method == "list_runtimes":
            return {"runtimes": [{"name": runtime}] if runtime else []}
        if method == "list_runtime_specs":
            return {
                "runtimeSpecs": [
                    {
                        "eligible": True,
                        "key": {"variant": "VARIANT_GPU", "accelerator": "L4", "shape": "SHAPE_STANDARD"},
                    }
                ]
            }
        if method == "create_runtime":
            runtime = f"runtimes/{args['runtimeId']}"
            return {"name": runtime}
        if method == "create_session":
            return {"name": f"{args['parent']}/sessions/{args['sessionId']}"}
        if method == "delete_session":
            assert (spool / "result.zip").read_bytes() == result
            return {}
        if method == "delete_runtime":
            assert args["name"] == runtime
            if cleanup_denied:
                raise ColabFailure("PERMISSION_DENIED")
            runtime = None
            return {}
        code = args["code"]
        if "b64decode" in code and "f.write" in code:
            upload_ids.append(args["executionId"])
            if len(upload_ids) == 1:
                raise ColabFailure("colab_tool_error")
            if len(upload_ids) == 2:
                raise ColabFailure("colab_upstream_error")
            return {"stdout": ""}
        if code == alpha63_colab.STATUS:
            return {"stdout": json.dumps(prepared)}
        if "b64encode" in code:
            return {"stdout": base64.b64encode(result).decode("ascii")}
        return {"stdout": json.dumps({"pid": 42})}

    async def sleep(_seconds):
        return None

    def admit(raw, manifest, receipt, path, *, study):
        assert not cleanup_denied
        assert raw == result and manifest["payload_sha256"] == payload.sha256
        assert path == output and study == STUDY
        assert receipt["runtimes_after_cleanup"] == [] and calls[-1] == "list_runtimes"
        return {"admitted": True}

    monkeypatch.setattr(alpha63_colab, "accept_readback", admit)
    operation = alpha63_colab.run_colab(payload, {}, [], output, study=STUDY, request=request, sleep=sleep)
    if cleanup_denied:
        with pytest.raises(ColabFailure, match=r"colab_cleanup_unconfirmed.*PERMISSION_DENIED"):
            asyncio.run(operation)
        assert (spool / "result.zip").read_bytes() == result
    else:
        assert asyncio.run(operation) == {"admitted": True}
        assert not spool.exists()
    assert len(upload_ids) == 3 and len(set(upload_ids)) == 1
    assert calls.count("create_runtime") == 1
