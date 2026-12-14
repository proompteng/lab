from __future__ import annotations

import asyncio
import hashlib
import io
import json
import os
import re
import subprocess
import sys

import numpy as np
import pytest

from bayn_research.data.alpha38 import KEYS, N_STOCKS, Panel, check_cpcv, check_dates, load_panel
from bayn_research.data.etf_regime import ETFS, SECTORS
from bayn_research.experiments import alpha38_colab as colab
from bayn_research.experiments import alpha38_worker
from bayn_research.experiments.run_alpha38 import CHECKED_FILES, _readback_chunk, _study, _unpack_readback
from bayn_research.playground.colab_runner import ColabFailure

torch = pytest.importorskip("torch")

from bayn_research.experiments.alpha38_gpu import (  # noqa: E402
    EMBARGO,
    PURGE,
    SEEDS,
    TRIALS,
    WARMUP_SESSIONS,
    Study,
    checkpoint_parity,
    fit_history,
    generate_cpcv_splits,
    make_path,
    refits,
    stationary_indices,
    validate_path,
)
from bayn_research.models.alpha38_master_factorvae import WIDTH, Attention, Inputs, Master, target  # noqa: E402


@pytest.fixture(scope="module")
def sample() -> Panel:
    rng = np.random.default_rng(38)
    dates = (np.datetime64("2020-02-14") + np.arange(82)).astype(str)
    symbols = (*[f"S{i}" for i in range(N_STOCKS - 1)], "RTX", *ETFS)
    sectors = tuple(SECTORS[i % len(SECTORS)] for i in range(N_STOCKS))
    o = 100 * np.exp(rng.normal(0, 0.02, (len(dates), len(symbols))).cumsum(axis=0))
    c = o * np.exp(rng.normal(0, 0.005, o.shape))
    bars = np.stack(
        (o, 1.01 * np.maximum(o, c), 0.99 * np.minimum(o, c), c, rng.uniform(1e3, 1e7, o.shape), (o + c) / 2),
        axis=-1,
    )
    bars[(dates >= "2020-03-31") & (dates <= "2020-04-03"), N_STOCKS - 1] = np.nan
    accounting = rng.normal(0, 0.02, (len(dates), N_STOCKS, 7))
    baseline = rng.normal(0, 0.01, (len(dates), 2))
    for arr in (dates, bars, baseline, accounting):
        arr.flags.writeable = False
    return Panel(dates, symbols, sectors, bars, baseline, accounting)


@pytest.fixture(scope="module")
def sample_inputs(sample):
    return Inputs.build(sample, sample.bars, torch.device("cpu"))


def test_cutoff_is_checked_before_untrusted_market_arrays():
    check_dates(np.asarray(["2023-12-28", "2023-12-29"]), full=False)
    raw = io.BytesIO()
    members = dict.fromkeys(KEYS, np.asarray([object()], dtype=object))
    members["dates"] = np.asarray(["2023-12-29", "2024-01-02"])
    np.savez(raw, **members)
    raw.seek(0)
    with pytest.raises(ValueError, match="2023-12-29"):
        load_panel(raw)


def test_mask_excludes_rtx_from_temporal_keys_and_stock_attention(sample, sample_inputs):
    inputs = sample_inputs
    gap = np.flatnonzero((sample.dates >= "2020-03-31") & (sample.dates <= "2020-04-03"))
    end = gap[-1] + 1
    x, market, valid, order, last = inputs.window(torch.tensor([gap[-1], end]))
    assert not valid[0, -1] and valid[1, -1]
    model = Master(x.shape[-1], market.shape[-1], factorvae=True).eval()
    with torch.inference_mode():
        before = model(x, market, valid, order, last)[0]
        modified = x.clone()
        modified[0, -1] = 10_000  # unavailable RTX query at the 2020 gap
        masked_steps = order[1, -1, last[1, -1] + 1 :]
        modified[1, -1, masked_steps] = 10_000  # unavailable keys in RTX's now-quoted history
        after = model(modified, market, valid, order, last)[0]
    assert before[0, -1].item() == 0
    assert torch.equal(before, after)


def test_training_posterior_labels_do_not_change_the_prior_or_eval(sample_inputs):
    inputs = sample_inputs
    args = inputs.window(torch.tensor([60]))
    model = Master(inputs.stock.shape[-1], inputs.macro.shape[-1], factorvae=True).train()
    outcome = torch.linspace(-1, 1, N_STOCKS)[None, :]
    observed = torch.ones_like(outcome, dtype=torch.bool)
    torch.manual_seed(11)
    alpha, loss = model(*args, realized=outcome, label_valid=observed)
    torch.manual_seed(11)
    changed, changed_loss = model(*args, realized=outcome * -7, label_valid=observed)
    assert torch.equal(changed, alpha)
    assert changed_loss != loss
    assert torch.equal(model.eval()(*args)[0], alpha)
    with pytest.raises(ValueError, match="training posterior"):
        model(*args, realized=outcome, label_valid=observed)


def test_differentiable_projection_has_exact_neutrality_and_risk_cap(sample, sample_inputs):
    inputs = sample_inputs
    torch.manual_seed(71)
    alpha = (0.006 * torch.randn(len(sample.dates), N_STOCKS)).requires_grad_()
    weights = target(
        alpha, torch.zeros_like(inputs.variance[0]), inputs.variance, inputs.beta, inputs.valid, inputs.sector, 0.0005
    )
    constraints = validate_path(weights, inputs)
    assert constraints["max_gross"] > 0.1
    assert constraints["max_variance_share"] <= 0.1
    assert constraints["max_invalid_weight"] == 0
    assert max(constraints[key] for key in ("max_dollar", "max_sector", "max_beta")) < 1e-12
    (weights * torch.randn_like(weights)).sum().backward()
    assert alpha.grad is not None and torch.isfinite(alpha.grad).all() and alpha.grad.abs().sum() > 0


def test_fresh_features_and_weights_have_bitwise_unchanged_prefix(sample):
    pivot = 65
    bumped = sample.bars.copy()
    bumped[pivot:, ::2] *= 1.9
    bumped[pivot:, 1::2] *= 0.6
    device = torch.device("cpu")
    days = torch.arange(len(sample.dates))
    trial = TRIALS["master_factorvae-10bp-R5_deadband"]

    def build(bars):
        torch.manual_seed(73)
        features = Inputs.build(sample, bars, device)
        model = Master(features.stock.shape[-1], features.macro.shape[-1], factorvae=True).eval()
        with torch.inference_mode():
            alpha = torch.cat([model(*features.window(block))[0] for block in days.split(8)])
            return make_path(alpha, features, 41, trial)

    before, mask = build(sample.bars)
    after, after_mask = build(bumped)
    assert before[:pivot].numpy().tobytes() == after[:pivot].numpy().tobytes()
    assert mask[:pivot].tobytes() == after_mask[:pivot].tobytes()
    assert not torch.equal(before[pivot:], after[pivot:])


def test_all_twenty_scored_splits_start_with_causal_training_history():
    # The former full-calendar split (0, 1, 2) finished before its first valid refit.
    dates = 2012
    scored_days = dates - WARMUP_SESSIONS
    assert WARMUP_SESSIONS == 566 and scored_days == 1446
    folds = generate_cpcv_splits(scored_days, k_test_groups=3, purge_sessions=PURGE, embargo_sessions=EMBARGO)
    assert len(folds) == 20 and len(TRIALS) == 12 and len(SEEDS) == 5
    for split in folds:
        scored_mask = np.zeros(scored_days, dtype=bool)
        scored_mask[split.train_indices] = True
        allowed = fit_history(scored_mask)
        assert allowed[:WARMUP_SESSIONS].all()
        assert not allowed[split.test_indices + WARMUP_SESSIONS].any()
        for cadence in (5, 21, 63):
            schedule = refits(allowed, cadence)
            assert schedule[0].date == WARMUP_SESSIONS
            first_review = (-WARMUP_SESSIONS) % cadence
            assert (split.test_indices > first_review).any() and (split.train_indices > first_review).any()
            for fit in schedule:
                for start in fit.starts:
                    end = start + 3 * cadence + 1
                    assert allowed[start : end + 1].all() and end <= fit.date - PURGE


@pytest.mark.parametrize("complete_folds,pbo", [(False, 0.2), (True, None), (True, float("nan"))])
def test_cpcv_receipt_rejects_incomplete_or_nonfinite_result(complete_folds, pbo):
    with pytest.raises(ValueError, match="all CPCV folds and finite PBO at 5 bp"):
        check_cpcv({"cpcv": {"5": {"complete_folds": complete_folds, "pbo": pbo}}})


def test_stationary_resample_wraps_when_resets_are_rare():
    generator = torch.Generator().manual_seed(38)
    draws = stationary_indices(2, 9, 10_000_000, torch.device("cpu"), generator)
    assert (draws[:, 1:] == (draws[:, :-1] + 1) % 9).all()
    assert (draws >= 0).all() and (draws < 9).all()


@pytest.mark.skipif(not torch.cuda.is_available(), reason="needs a CUDA device; production checkpoint checked on Colab")
def test_five_gpu_checkpoint_states_reproduce_causal_predictions(sample, tmp_path):
    device = torch.device("cuda")
    data = Inputs.build(sample, sample.bars, device)

    def load_model():
        return Master(data.stock.shape[-1], data.macro.shape[-1], factorvae=True).to(device).eval()

    models = []
    for seed in SEEDS:
        torch.manual_seed(seed)
        models.append(load_model())
    path = tmp_path / "checkpoints.pt"
    dtype = torch.bfloat16 if torch.cuda.get_device_capability()[0] >= 8 else torch.float16
    result = checkpoint_parity(models, load_model, data, dtype, path, torch.tensor([60, 61], device=device), 41)
    assert path.stat().st_size == result["bytes"]
    assert result["parity"] is True and result["prediction_count"] == 5 * 2 * N_STOCKS


def test_colab_exact_fallback_order_and_cleanup_even_if_compute_fails(monkeypatch):
    attempted, pauses, closed = [], [], []
    active = []
    now = 0.0
    expected = [("A100", "SHAPE_HIGHMEM"), ("A100", "SHAPE_STANDARD"), ("L4", "SHAPE_STANDARD")]
    specs = [dict(accelerator=a, shape=s, variant="VARIANT_GPU") for a, s in expected]

    async def sleep(seconds):
        nonlocal now
        now += seconds
        pauses.append(seconds)

    async def call(name, args):
        if name == "list_runtime_specs":
            return {"runtimeSpecs": [{"key": spec, "eligible": True} for spec in specs]}
        if name == "list_runtimes":
            return {"runtimes": [{"name": owned} for owned in active]}
        if name == "create_runtime":
            spec = args["runtime"]["runtimeSpec"]
            attempted.append((spec["accelerator"], spec["shape"]))
            assert spec["variant"] == "VARIANT_GPU"
            assert 3_598 <= int(args["runtimeId"].split("-")[2]) - int(colab.time.time()) <= 3_600
            if len(attempted) < 3:
                raise ColabFailure("FAILED_PRECONDITION")
            active.append("runtimes/" + args["runtimeId"])
            return {"name": active[0]}
        if name == "create_session":
            return {"name": active[0] + "/sessions/alpha38"}
        if name == "execute_code":
            return {"stdout": json.dumps("NVIDIA L4")}
        if name == "delete_runtime":
            active.remove(args["name"])
        closed.append(name)
        return {}

    async def work(_execute):
        raise RuntimeError("compute failed")

    monkeypatch.setattr(colab.asyncio, "sleep", sleep)
    monkeypatch.setattr(colab, "monotonic", lambda: now)
    with pytest.raises(RuntimeError, match="compute failed"):
        asyncio.run(colab.run(work, call, [], lease_minutes=60))
    assert attempted == expected and pauses == [60, 60]
    assert active == [] and closed == ["delete_session", "delete_runtime"]


@pytest.mark.parametrize("admission_error", ["FAILED_PRECONDITION", "colab_runtime_limit_reached", "RATE_LIMITED"])
def test_colab_waits_then_retries_highest_and_reattaches_to_one_execution(monkeypatch, admission_error):
    specs = [
        dict(accelerator=accelerator, shape=shape, variant="VARIANT_GPU")
        for accelerator, shape in colab.PREFERENCES[:2]
    ]
    active, creates, executions = [], [], []
    now = 0.0

    async def sleep(seconds):
        nonlocal now
        now += seconds

    async def call(name, args):
        if name == "list_runtime_specs":
            return {"runtimeSpecs": [{"key": spec, "eligible": True} for spec in specs]}
        if name == "list_runtimes":
            return {"runtimes": [{"name": runtime} for runtime in active]}
        if name == "create_runtime":
            spec = args["runtime"]["runtimeSpec"]
            creates.append((spec["accelerator"], spec["shape"], now))
            if len(creates) <= (2 if admission_error == "FAILED_PRECONDITION" else 1):
                raise ColabFailure(admission_error)
            active.append("runtimes/" + args["runtimeId"])
            return {"name": active[0]}
        if name == "create_session":
            return {"name": active[0] + "/sessions/alpha38"}
        if name == "execute_code":
            if args["code"] != "full CUDA cell":
                return {"stdout": json.dumps("NVIDIA A100-SXM4-80GB")}
            executions.append(args)
            if len(executions) == 1:
                raise ColabFailure("DEADLINE_EXCEEDED")
            return {"stdout": "finished"}
        if name == "delete_runtime":
            active.remove(args["name"])
        return {}

    async def work(execute):
        return await execute("full CUDA cell")

    monkeypatch.setattr(colab.asyncio, "sleep", sleep)
    monkeypatch.setattr(colab, "monotonic", lambda: now)
    attempts = []
    receipt = asyncio.run(colab.run(work, call, attempts, lease_minutes=60))
    if admission_error == "FAILED_PRECONDITION":
        assert creates == [
            ("A100", "SHAPE_HIGHMEM", 0),
            ("A100", "SHAPE_STANDARD", 60),
            ("A100", "SHAPE_HIGHMEM", 180),
        ]
    else:
        assert creates == [("A100", "SHAPE_HIGHMEM", 0), ("A100", "SHAPE_HIGHMEM", 120)]
    assert len(executions) == 2
    assert executions[0] == executions[1]
    assert attempts[-1]["round"] == 2
    assert attempts[-1]["delete_session"] == attempts[-1]["delete_runtime"] == "confirmed"
    assert receipt["stdout"] == "finished" and receipt["runtimes_after_cleanup"] == []


def test_study_reobserves_same_worker_without_relaunch(monkeypatch):
    calls, pauses = [], []
    results = iter(
        (
            {"state": "running", "pid": 42},
            ColabFailure("colab_execution_interrupted"),
            {"state": "running", "pid": 42},
            {"state": "completed", "readbacks": {"canonical.json": {"bytes": 1}}},
        )
    )

    async def execute(code):
        calls.append(code)
        result = next(results)
        if isinstance(result, Exception):
            raise result
        return {"stdout": json.dumps(result)}

    async def sleep(seconds):
        pauses.append(seconds)

    monkeypatch.setattr(colab.asyncio, "sleep", sleep)
    assert asyncio.run(_study(execute, "/alpha38"))["readbacks"] == {"canonical.json": {"bytes": 1}}
    assert len(calls) == 4 and len(set(calls)) == 1
    assert pauses == [15]


@pytest.mark.skipif(not hasattr(os, "pidfd_open"), reason="Colab worker observation uses Linux pidfds")
def test_worker_survives_detached_observer_and_has_one_launch(monkeypatch, tmp_path):
    real_popen = subprocess.Popen
    trace = []
    child_code = """
import pathlib, sys, time
work = pathlib.Path(sys.argv[1])
deadline = time.monotonic() + 5.0
while not (work / 'release').exists() and time.monotonic() < deadline:
    time.sleep(0.005)
with (work / 'worker-result.json').open('x') as result:
    result.write('{"state":"completed","readbacks":{"canonical.json":{"bytes":1}}}')
"""

    def launch(_command, **kwargs):
        assert kwargs["start_new_session"] is True
        trace.append("launch")
        return real_popen([sys.executable, "-c", child_code, str(tmp_path)], **kwargs)

    monkeypatch.setattr(alpha38_worker.subprocess, "Popen", launch)
    monkeypatch.setattr(alpha38_worker, "WAIT_SECONDS", 0.0)
    assert alpha38_worker.observe(tmp_path)["state"] == "running"
    (tmp_path / "release").write_text("go")
    monkeypatch.setattr(alpha38_worker, "WAIT_SECONDS", 2.0)
    expected = {"state": "completed", "readbacks": {"canonical.json": {"bytes": 1}}}
    assert alpha38_worker.observe(tmp_path) == expected
    assert alpha38_worker.observe(tmp_path) == expected
    assert trace == ["launch"]


def test_readback_chooses_largest_verified_untruncated_output():
    lengths = []

    async def execute(source):
        chars = int(re.fullmatch(r"print\('A' \* (\d+)\)", source)[1])
        lengths.append(chars)
        if len(lengths) == 1:
            raise ColabFailure("colab_output_truncated")
        return {"stdout": "A" * chars + "\n"}

    assert asyncio.run(_readback_chunk(execute)) == 18_000
    assert lengths == [48_000, 24_000]


def test_compressed_transport_preserves_and_checks_every_artifact(tmp_path):
    payload = {name: bytes([i, 0, 255]) * 256 for i, name in enumerate(CHECKED_FILES)}
    meta = {name: {"bytes": len(raw), "sha256": hashlib.sha256(raw).hexdigest()} for name, raw in payload.items()}
    for name, raw in payload.items():
        (tmp_path / name).write_bytes(raw)
    transport = alpha38_worker.pack_readback(tmp_path, meta)
    result = {"archive": transport, "readbacks": meta}
    packed = (tmp_path / alpha38_worker.ARTIFACT_ARCHIVE).read_bytes()
    output = tmp_path / "decoded"
    output.mkdir()
    assert _unpack_readback(output, packed, result) == meta
    assert {name: (output / name).read_bytes() for name in CHECKED_FILES} == payload
    with pytest.raises(ColabFailure, match="colab_alpha38_readback_mismatch"):
        _unpack_readback(output, packed[:-1], result)


def test_turing_terminal_query_matches_full_causal_layer_and_gradient():
    torch.manual_seed(38038)
    layer = Attention()
    indices = torch.tensor([0, 13, 41])
    features = torch.randn(len(indices), 42, WIDTH, requires_grad=True)
    query = indices[:, None, None].expand(-1, 1, WIDTH)
    dense = layer(features, causal=True).gather(1, query)
    terminal = layer(features, causal=True, terminal=indices)
    torch.testing.assert_close(terminal, dense, atol=2e-6, rtol=2e-6)
    parameters = (features, *tuple(layer.parameters()))
    dense_grad = torch.autograd.grad(dense.square().mean(), parameters)
    terminal_grad = torch.autograd.grad(terminal.square().mean(), parameters)
    for actual, reference in zip(terminal_grad, dense_grad, strict=True):
        torch.testing.assert_close(actual, reference, atol=2e-6, rtol=2e-6)


def test_cuda_ensemble_reuses_only_identical_unperturbed_inputs(monkeypatch):
    study = object.__new__(Study)
    study.ensemble_forecasts = {}
    calls = []

    def forecast(model, inputs, start, stop):
        calls.append((model, inputs, start, stop))
        return torch.full((stop - start, N_STOCKS), model + inputs, dtype=torch.float32)

    monkeypatch.setattr(study, "forecasts", forecast)
    fit = ("same fit",)
    first = study.ensemble(fit, SEEDS, 1, 566, 569, original=True)
    same = study.ensemble(fit, SEEDS, 1, 566, 569, original=True)
    changed = study.ensemble(fit, SEEDS, 2, 566, 569, original=False)
    assert torch.equal(first, same)
    torch.testing.assert_close(changed, first + 1)
    assert len(calls) == 2 * len(SEEDS)
