"""ALPHA-63 contract checks; no CPU training is performed."""

import asyncio
import base64
import hashlib
import itertools
import json
from dataclasses import replace
from pathlib import Path

import numpy as np
import pytest
import torch

from bayn_research.data.alpha34_equities import DEV_END, DEV_START, SESSIONS, STOCKS
from bayn_research.playground.colab_runner import ColabFailure
from bayn_research.playground.dev_pack import sha256_file
from bayn_research.studies.alpha63.alpha63_colab import resume_execution
from bayn_research.studies.alpha63.alpha63_distribution import (
    DistributionPolicy,
    bounded_decay,
    distribution_loss,
    growth_loss,
)
from bayn_research.studies.alpha63.alpha63_inputs import Inputs, features, load_market
from bayn_research.studies.alpha63.alpha63_protocol import AUDIT_LIMITS, ETFS, MIN_MATURITY_GAP, WARMUP
from bayn_research.studies.alpha63.alpha63_run import STUDY
from bayn_research.studies.alpha63.alpha63_training import (
    HOLD,
    DeviceRows,
    Trainer,
    fit_mask,
    plan,
    tranche_book,
    windows,
)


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
    return Inputs(dates, stocks, etfs, base, ()), rng.normal(size=(*stocks.shape[:2], 9))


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


def test_future_market_macro_and_filing_changes_preserve_feature_prefix(panel):
    inputs, quality = panel
    p = WARMUP + 95
    expected = features(inputs, quality)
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


def test_quantile_head_decay_and_objective_are_differentiable():
    torch.set_num_threads(2)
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
    loss = distribution_loss(q, torch.zeros_like(q[..., 0]), valid)
    grad = torch.autograd.grad(loss + decay[:, 0].mean(), (model.quantiles[-1].weight, model.decay[-1].weight))
    assert all(g.isfinite().all() and g.abs().sum() > 0 for g in grad)


def test_overlap_is_same_phase_and_hard_audited(panel):
    inputs, quality = panel
    rows = DeviceRows(inputs, quality, torch.device("cpu"))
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
    (gradient,) = torch.autograd.grad(growth_loss(w, opens, closes, gaps), (w,))
    assert bool(gradient.isfinite().all()) and gradient.abs().sum() > 0


def test_cpu_training_is_refused(tmp_path):
    with pytest.raises(ValueError, match="CPU fallback is forbidden"):
        Trainer(tmp_path / "states", torch.device("cpu"), torch.float16)


def test_maturity_mask_keeps_one_row_per_decision_through_quote_gaps(panel):
    inputs, quality = panel
    rows = DeviceRows(inputs, quality, torch.device("cpu"))
    assert rows.label_observed.shape == rows.label.shape == (SESSIONS, len(STOCKS))
    rtx = STOCKS.index("RTX")
    gap = int(np.flatnonzero(np.isnan(inputs.stocks[:, rtx, 0]))[0])
    decisions = np.array([WARMUP, gap - STUDY.protocol()["book"]["cadence_sessions"] - 1, gap - 1, gap + 20])
    assert rows.label_observed[decisions, rtx].tolist() == [True, False, False, True]


def test_executable_preregistration_matches_source():
    path: Path = STUDY.registration_path
    assert json.loads(path.read_bytes()) == STUDY.protocol()


def test_result_receipt_binds_actual_archive_and_members(tmp_path):
    import zipfile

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
