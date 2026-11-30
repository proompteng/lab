"""ALPHA-60 protocol, exact risk, causal attention and compact transport checks."""

# ruff: noqa: E402

import asyncio
import datetime as dt
import hashlib
import json
import zipfile
from dataclasses import replace

import numpy as np
import pytest

torch = pytest.importorskip("torch")

from bayn_research.data.alpha34_equities import STOCKS
from bayn_research.data.alpha44 import snapshots
from bayn_research.experiments.alpha60_features import build
from bayn_research.experiments.alpha60_inputs import StudyPanel
from bayn_research.experiments.alpha60_protocol import (
    CADENCE,
    COSTS,
    ETFS,
    FACTORS,
    LABELS,
    MIN_TRAINING_SECONDS,
    MODELS,
    PRIMARY_INDEX,
    RESULT_BYTES,
    WARMUP,
    WIDTH,
    WINDOW,
    registration,
)
from bayn_research.experiments.alpha60_training import (
    Probe,
    admissible_training,
    epoch_schedule,
    fit_mask,
    holding_loss,
)
from bayn_research.experiments.alpha60_worker import (
    books,
    joint_shock,
    prefix_canonical,
    read_returns,
    result_arrays,
    run,
    write_phases,
)
from bayn_research.experiments.run_alpha60 import ALPHA60
from bayn_research.kernels.xbrl_factor_ops import XbrlFact
from bayn_research.models.alpha60_st_transformer import Attention, FactorGraphTransformer
from bayn_research.playground.colab_runner import run_workload
from bayn_research.validation.cpcv import generate_cpcv_splits


@pytest.fixture(scope="module")
def synthetic():
    old_threads = torch.get_num_threads()
    torch.set_num_threads(2)
    rng = np.random.default_rng(60)
    days = 340
    date = np.datetime64("2021-01-01") + np.arange(days).astype("timedelta64[D]")
    dates = np.datetime_as_string(date, unit="D")

    def prices(count):
        close = 100 * np.exp(rng.normal(0, 0.01, (days, count)).cumsum(axis=0))
        return np.stack((close * 0.995, close * 1.02, close * 0.97, close, np.ones_like(close) * 50000, close), axis=-1)

    stocks = prices(len(STOCKS))
    stocks[:180, 2] = np.nan
    panel = StudyPanel(
        dates,
        stocks,
        ETFS,
        prices(len(ETFS)),
        rng.normal(0, 0.005, (days, 2)),
        rng.normal(size=(days, len(STOCKS), len(FACTORS))),
    )
    yield panel
    torch.set_num_threads(old_threads)


def test_preregistered_gpu_ladder_retries_and_cleans_owned_lease():
    raw = registration()
    assert json.loads(ALPHA60.registration_path.read_bytes()) == raw
    assert ALPHA60.rank_all_gpu_specs
    ladder = [
        ("H100", "SHAPE_STANDARD"),
        ("G4", "SHAPE_STANDARD"),
        ("A100", "SHAPE_HIGHMEM"),
        ("A100", "SHAPE_STANDARD"),
        ("L4", "SHAPE_STANDARD"),
        ("T4", "SHAPE_HIGHMEM"),
        ("T4", "SHAPE_STANDARD"),
    ]
    specs = {
        "runtimeSpecs": [
            *(
                {"eligible": True, "key": {"variant": "VARIANT_GPU", "accelerator": a, "shape": s}}
                for a, s in reversed(ladder)
            ),
            {"eligible": True, "key": {"variant": "VARIANT_CPU", "accelerator": "NONE", "shape": "SHAPE_HIGHMEM"}},
        ]
    }
    calls, delays = [], []
    runtime = None

    async def call(name, args):
        nonlocal runtime
        calls.append((name, args))
        if name == "list_runtimes":
            return {"runtimes": [] if runtime is None else [{"name": runtime}]}
        if name == "list_runtime_specs":
            return specs
        if name == "create_runtime":
            from bayn_research.playground.colab_runner import ColabFailure

            if len([1 for tool, _ in calls if tool == "create_runtime"]) <= 3 * len(ladder):
                raise ColabFailure("RESOURCE_EXHAUSTED")
            runtime = "runtimes/" + args["runtimeId"]
            return {"name": runtime}
        if name == "create_session":
            return {"name": args["parent"] + "/sessions/" + args["sessionId"]}
        if name == "delete_runtime":
            assert args["name"] == runtime
            runtime = None
        return {}

    async def sleep(seconds):
        delays.append(seconds)

    async def workload(_):
        return {"result": "native NVIDIA"}

    receipt = asyncio.run(
        run_workload(
            workload,
            call,
            sleep=sleep,
            accelerator="auto",
            lease_minutes=60,
            wait_for_capacity_seconds=ALPHA60.max_wait_seconds,
            capacity_retry_interval=ALPHA60.slot_wait_seconds,
        )
    )
    requested = [args["runtime"]["runtimeSpec"] for tool, args in calls if tool == "create_runtime"]
    assert [(spec["accelerator"], spec["shape"]) for spec in requested] == [*(ladder * 3), ladder[0]]
    assert delays.count(75) == 3
    assert receipt["lease_minutes"] == 60 and receipt["runtimes_after_cleanup"] == []
    assert [tool for tool, _ in calls[-3:]] == ["delete_session", "delete_runtime", "list_runtimes"]


def test_epoch_selection_reserves_headroom_without_moving_the_35_epoch_floor():
    from bayn_research.experiments.alpha60_training import select_epochs

    projected = {35: 2174.55, 36: 2184.63, 37: 2267.05, 38: 2295.24}
    assert select_epochs(projected, 2520) == 36
    assert select_epochs(projected, 2501) == 35
    with pytest.raises(TimeoutError, match="35 registered epochs"):
        select_epochs(projected, 2330)


def test_cpcv_windows_and_refit_maturity():
    n = 1760
    splits = generate_cpcv_splits(n, 6, 3, 20, 5)
    assert len(splits) == 20
    index = np.arange(n)
    for split in splits:
        mask = fit_mask(np.isin(index, split.train_indices), extends_purge=0 in split.test_groups)
        decisions = admissible_training(mask)
        assert len(decisions) > 20
        for t in decisions:
            assert mask[t - WINDOW + 1 : t + CADENCE + 1].all()
        i = split.test_indices[len(split.test_indices) // 2] + WARMUP
        assert not ((decisions >= i - CADENCE) & (decisions < i + WINDOW)).any()
    for epochs in range(35, 46):
        schedule = epoch_schedule(epochs, 8)
        assert schedule.sum() == epochs
        assert schedule.min() >= 4 and schedule.max() <= 6


def test_full_model_size_and_masked_attention(synthetic):
    torch.manual_seed(60)
    net = FactorGraphTransformer().eval()
    assert 1_200_000 <= sum(p.numel() for p in net.parameters()) <= 2_000_000
    assert len(net.blocks) == 4 and all(b.graph is not None and b.temporal is not None for b in net.blocks)
    assert all(b.graph is None for b in FactorGraphTransformer("temporal_only").blocks)
    assert all(b.temporal is None for b in FactorGraphTransformer("graph_only").blocks)
    temporal = Attention(graph=False).eval()
    x = torch.randn(3, 30, WIDTH)
    changed = x.clone()
    changed[:, 15:] *= -7
    with torch.no_grad():
        a, b = temporal(x), temporal(changed)
        assert torch.equal(a[:, :15], b[:, :15]) and not torch.equal(a[:, 15:], b[:, 15:])
        data = build(synthetic, "cpu")
        args = list(data.inputs(torch.tensor([WARMUP, WARMUP + 1])))
        args[-1][:, 0] = False
        base = net(*args)
        args[0] = args[0].clone()
        args[0][:, 0] += 12  # That stock cannot contribute a key at the current graph date.
        assert torch.equal(base, net(*args))
        assert base.shape == (2, len(STOCKS))


def test_final_temporal_query_matches_full_causal_block():
    model = FactorGraphTransformer().eval()
    last = model.blocks[-1].temporal
    x = torch.randn(3, 30, WIDTH, requires_grad=True)
    params = tuple(last.parameters())
    latest = last(x, latest=True)
    full = last(x)[:, -1:]
    assert latest.shape == full.shape == (3, 1, WIDTH)
    torch.testing.assert_close(latest, full)
    actual_grads = torch.autograd.grad(latest.square().sum(), (x, *params))
    expected_grads = torch.autograd.grad(full.square().sum(), (x, *params))
    for actual, expected in zip(actual_grads, expected_grads, strict=True):
        torch.testing.assert_close(actual, expected, atol=2e-5, rtol=1e-4)


def test_exact_neutral_book_and_differentiable_cost(synthetic):
    data = build(synthetic, "cpu")
    generator = torch.Generator().manual_seed(60)
    scores = torch.randn(len(synthetic.dates) - WARMUP, len(STOCKS), dtype=torch.float64, generator=generator)
    risk = data.risk.rows(slice(WARMUP, None))
    weighted = books(data, {name: scores * (i + 1) for i, name in enumerate(MODELS)})
    assert weighted.shape == (len(scores), len(LABELS), len(STOCKS))
    assert (weighted.abs().sum(dim=-1) > 0.9).any()
    audit = risk.audit(weighted)
    assert audit["max_dollar_error"] <= 1e-10
    assert audit["max_beta_error"] <= 1e-10
    assert audit["max_macro_beta_error"] <= 1e-10
    assert audit["max_sector_net"] <= 0.15
    assert audit["max_diagonal_share"] <= 0.10
    assert torch.equal(weighted[:, PRIMARY_INDEX], books(data, {"st_full": scores * 5}, primary_only=True))
    w = weighted[:3, PRIMARY_INDEX].detach().clone().requires_grad_()
    days = torch.tensor([WARMUP, WARMUP + CADENCE, WARMUP + 3 * CADENCE])
    loss = holding_loss(w, days, data.labels[days], data.borrow[days])
    assert loss.isfinite()
    (gradient,) = torch.autograd.grad(loss, w)
    assert gradient.isfinite().all() and bool(gradient.abs().sum() > 0)


def test_price_etf_and_original_filing_shocks_are_bitwise_causal(synthetic):
    t = WARMUP + 20
    base = build(synthetic, "cpu")
    changed = joint_shock(synthetic, t)
    assert not np.array_equal(changed.etfs[t:], synthetic.etfs[t:])
    shock = build(changed, "cpu")
    Probe("price", shock, t, t + CADENCE, MODELS).check_prefix(base)
    assert not torch.equal(base.correlation[t:], shock.correlation[t:])
    assert not torch.equal(base.macro[t:], shock.macro[t:])

    filed = dt.date.fromisoformat(synthetic.dates[t])
    start, end = dt.date(2021, 7, 1), dt.date(2021, 9, 30)
    facts = tuple(
        XbrlFact(name, start if name != "assets" else None, end, filed, "0000320193-21-000001", 0, value)
        for name, value in {"assets": 100, "gross": 23, "cash": 15, "income": 12}.items()
    )
    originals = snapshots(synthetic.dates, {"cik": facts}, filed, 1)
    altered = snapshots(synthetic.dates, {"cik": facts}, filed, 2)
    assert originals[: t + 2].tobytes() == altered[: t + 2].tobytes()
    assert originals[t + 2 :].tobytes() != altered[t + 2 :].tobytes()
    quality = synthetic.quality.copy()
    quality[:, 0] = originals
    unaltered = build(replace(synthetic, quality=quality), "cpu")
    quality[:, 0] = altered
    xbrl = build(replace(synthetic, quality=quality), "cpu")
    Probe("filing", xbrl, t + 2, t + 12, MODELS).check_prefix(unaltered)
    assert not torch.equal(unaltered.stock[t + 2 :], xbrl.stock[t + 2 :])
    bars = synthetic.stocks[WARMUP:]
    (perturbed,) = prefix_canonical(synthetic.dates[WARMUP:], bars, np.arange(len(bars)) < 50, (t - WARMUP,))
    assert perturbed[: t - WARMUP].tobytes() == bars[: t - WARMUP].tobytes()
    assert perturbed[t - WARMUP :].tobytes() != bars[t - WARMUP :].tobytes()


def test_compact_zip_preserves_exact_primary_and_fold_layout(tmp_path):
    rng = np.random.default_rng(60)
    n = 1760
    gross = rng.normal(0, 0.002, size=(len(LABELS), 10, 1, n))
    costs = rng.exponential(0.08, size=gross.shape)
    net = torch.as_tensor(gross - costs * (np.asarray(COSTS)[None, None, :, None] * 1e-4))
    pooled = net.mean(dim=1)
    arrays = result_arrays(net, pooled, torch.ones_like(net))
    original = {k: arrays[k].copy() for k in ("primary_phase_zero", "primary_pooled", "family_zero")}
    arrays["test_sharpe"] = rng.normal(size=(20, 2, 12))
    arrays["train_sharpe"] = arrays["test_sharpe"].copy()
    write_phases(tmp_path / "phases.npz", np.arange(n), arrays)
    with zipfile.ZipFile(tmp_path / "result.zip", mode="w", compression=zipfile.ZIP_LZMA) as result:
        result.write(tmp_path / "phases.npz", "phases.npz")
        result.writestr("gpu.json", json.dumps({"warm_cuda_training_seconds": MIN_TRAINING_SECONDS}))
    assert (tmp_path / "result.zip").stat().st_size <= RESULT_BYTES
    with np.load(tmp_path / "phases.npz", allow_pickle=False) as raw:
        returns = read_returns(raw)
        assert raw["test_sharpe"].shape == (20, 2, 12)
        for key, expected in original.items():
            assert returns[key].tobytes() == expected.tobytes()


def test_worker_refuses_cpu_training(monkeypatch, tmp_path):
    monkeypatch.setattr(torch.cuda, "is_available", lambda: False)
    with pytest.raises(RuntimeError, match="no CPU or ROCm fallback"):
        run(tmp_path, {})


def test_market_admission_rejects_sealed_calendar(tmp_path):
    from bayn_research.experiments.alpha60_inputs import load_market
    from bayn_research.playground.dev_pack import sha256_file

    market = tmp_path / "market.npz"
    np.savez(
        market,
        equity_dates=np.array(["2023-12-29", "2024-01-02"]),
        equity_symbols=np.empty(0),
        equity_bars=np.empty(0),
        stock_mask=np.empty(0),
        baseline=np.empty(0),
    )
    with pytest.raises(ValueError, match=r"session|calendar|development"):
        load_market(market, sha256_file(market))


def test_causality_receipt_requires_every_probe_and_a_real_suffix_shock():
    from bayn_research.experiments.alpha60_formal import count_causality

    folds = [None] * 3 + list(range(20))
    digests = ["a" * 64] * 2
    canonical = {"causality": [{"fold": fold, "bitwise_equal_prefix": True} for fold in folds]}
    gpu = {
        "causality": [
            {
                "name": name,
                "fold": fold,
                "bitwise_prefix": True,
                "prefix_sha256": digests,
                "native_paths_changed": 10,
                "price_only_unchanged": True,
            }
            for name in ("price_etf", "filing")
            for fold in folds
        ]
    }
    assert count_causality(gpu, canonical) == {"canonical": 23, "price_etf": 23, "filing": 23}
    gpu["causality"][-1]["native_paths_changed"] = 0
    assert count_causality(gpu, canonical)["filing"] == 22
    gpu["causality"].pop()
    with pytest.raises(ValueError, match="missing ALPHA-60 filing probes"):
        count_causality(gpu, canonical)


def test_formal_rejects_a_skipped_optimization_step(monkeypatch):
    from bayn_research.experiments import alpha60_formal as formal

    monkeypatch.setattr(formal, "verify_bootstrap", lambda *_: None)
    sessions, epochs = 4 * formal.REFIT, formal.EPOCH_MIN
    fits = len(formal.SEEDS) * len(formal.MODELS)
    row = {
        "fitting": {
            "fit_count": fits,
            "epochs_per_seed_model": epochs,
            "training_steps": fits * epochs,
            "checkpoint_sha256": "a" * 64,
            "training_cuda_seconds": 40.0,
            "causality_fit_cuda_seconds": 5.0,
            "training_review_counts": [formal.FIT_DECISIONS] * 4,
            "telemetry": [{"gpu_util_pct": 89, "vram_mib": 3000, "vram_total_mib": 16000}],
        },
        "constraints": dict.fromkeys((*formal.AUDIT_LIMITS, "max_macro_beta_error", "max_feasible_gross_error"), 0),
        "complete": True,
        "min_test_fills": 1,
        "min_train_fills": 1,
        "bootstrap": {},
    }
    splits = formal.generate_cpcv_splits(sessions, formal.GROUPS, formal.TEST_GROUPS, formal.PURGE, formal.EMBARGO)
    folds = [
        row | {"split": split.split_id, "test_groups": list(split.test_groups), "fitting": row["fitting"].copy()}
        for split in splits
    ]
    gpu = row | {
        "folds": folds,
        "complete_folds": True,
        "epochs": epochs,
        "calibration": [{"model": name, "parameters": 1_400_000} for name in formal.MODELS],
        "training_cuda_seconds": 40.0 * (1 + len(splits)),
        "causality_fit_cuda_seconds": 5.0 * (1 + len(splits)),
        "workload_seconds": 1500,
    }
    assert formal.verify_fits(gpu, sessions)["fits"] == fits * (1 + len(splits))
    folds[0]["fitting"]["training_steps"] -= 1
    with pytest.raises(ValueError, match="model fits"):
        formal.verify_fits(gpu, sessions)


def test_bind_review_writes_only_local_sha_bound_artifacts(tmp_path, monkeypatch):
    from bayn_research.experiments import alpha60_formal as formal
    from bayn_research.experiments import store

    monkeypatch.setenv("BAYN_RESEARCH_DATABASE_URL", "postgresql://invalid/test")
    monkeypatch.setattr(store, "upsert_experiment", lambda *args, **kwargs: pytest.fail("unexpected database write"))
    for name, filename in {
        "REPORT": "report.md",
        "RECEIPT": "receipt.json",
        "LEDGER": "ledger.jsonl",
        "DELTA": "ontology-delta.json",
    }.items():
        monkeypatch.setattr(formal, name, tmp_path / filename)
    formal.REPORT.write_text("# Development review\n", encoding="utf-8")
    witness = {
        "date": "2023-12-29",
        "source_commit": "b" * 40,
        "phase_pooled_development": {formal.PRIMARY: {"5": {"sharpe": 1.0}, "10": {"sharpe": 0.5}}},
        "phase_pooled_cpcv": {"5": {"pbo": 0.1, "dsr": 0.9}},
        "gpu": {"device": "NVIDIA A100", "shape": "SHAPE_STANDARD"},
        "alpha50_comparison": {"rho_alpha50_5bp": 0.1, "incremental_over_alpha50_bp": 1.2},
        "canonical_gates": {"causality": True},
        "causality": {"canonical": 23, "price_etf": 23, "filing": 23},
        "rho_b0": 0.1,
        "rho_macro_v3": 0.2,
    }
    formal.write_json(tmp_path / "formal.json", witness)
    digest = "a" * 64
    index = tmp_path / "index.json"
    formal.write_json(
        index,
        {
            "artifact_index": {
                "sha256": digest,
                "uri": f"s3://agents-artifacts/{formal.PREFIX}/{digest}.artifact-index.json",
            }
        },
    )
    formal.append_review_receipts(tmp_path, index)
    formal.append_review_receipts(tmp_path, index)
    receipt = formal.read_json(formal.RECEIPT)
    assert receipt["artifact_sha256"] == hashlib.sha256(formal.REPORT.read_bytes()).hexdigest()
    assert formal.LEDGER.read_text().splitlines() == [formal.load_ledger(formal.LEDGER)[0].to_canonical_json()]
    assert formal.read_json(formal.DELTA)["sourceCommit"] == witness["source_commit"]


def test_detached_worker_imports_from_transferred_source_only(tmp_path):
    import os
    import shutil
    import subprocess
    import sys
    from pathlib import Path

    from bayn_research.experiments.run_alpha44 import PACKAGE

    for source in ALPHA60.sources:
        path = tmp_path / "bayn_research" / source
        path.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(PACKAGE / source, path)
    torch_site = Path(torch.__file__).resolve().parents[1]
    code = "from bayn_research.experiments.alpha60_worker import run; assert callable(run)"
    checked = subprocess.run(
        [sys.executable, "-c", code],
        cwd=tmp_path,
        env=os.environ | {"PYTHONPATH": os.pathsep.join((str(tmp_path), str(torch_site)))},
        capture_output=True,
        text=True,
        timeout=30,
        check=False,
    )
    assert checked.returncode == 0, checked.stderr


def test_next_open_objective_backpropagates_to_both_heads_and_graph(synthetic):
    from bayn_research.experiments.alpha60_training import training_tranches

    torch.manual_seed(61)
    data = build(synthetic, "cpu")
    t = torch.arange(WARMUP, WARMUP + 20, CADENCE)
    network = FactorGraphTransformer().eval()
    score = network(*data.inputs(t))
    target = training_tranches(score, t, data.risk.rows(t))
    net_loss = holding_loss(target, t, data.labels[t], data.borrow[t])
    graph = network.blocks[0].graph
    assert graph is not None
    edges = graph.attention.edges
    assert edges is not None
    for gradient in torch.autograd.grad(net_loss, (network.alpha.weight, network.logvar.weight, edges)):
        assert gradient.isfinite().all()
        assert gradient.abs().sum().item() > 0


def test_fit_state_sharing_respects_ancestry_training_dates_and_shock_maturity():
    from bayn_research.experiments.alpha60_training import Path, shared_stages

    length = WARMUP + 440
    model = ("st_full",)
    common = ((WARMUP - 40, WARMUP - 30), (WARMUP + 30, WARMUP + 40))
    other = ((WARMUP - 60, WARMUP - 50), common[1])
    cases = {
        (0, "base"): Path("base", None, length, length, model, common),
        (1, "base"): Path("base", None, length, length, model, common),
        (2, "base"): Path("base", None, length, length, model, other),
        (0, "shock"): Path("shock", None, WARMUP + 40, length, model, common),
    }
    first, second = shared_stages(cases, "st_full", length)
    assert list(first.children.values()) == [[(0, "base"), (1, "base"), (0, "shock")], [(2, "base")]]
    assert list(second.children.values()) == [[(0, "base"), (1, "base")], [(2, "base")], [(0, "shock")]]
    assert list(second.children)[-1][1] == "shock"


def test_input_archive_reorders_storage_without_changing_values(tmp_path):
    from bayn_research.experiments.alpha60_inputs import write_input_panel

    values = np.arange(138 * 3 * 5, dtype=np.float64).reshape(5, 138, 3)
    values[1, 2, :] = [np.nan, -0.0, 0.0]
    f = tmp_path / "panel.npz"
    write_input_panel(f, prices=values, dates=np.arange(len(values)).astype("U"))
    with np.load(f, allow_pickle=False) as read:
        assert read["prices"].tobytes() == values.tobytes()
        assert read["prices"].flags.f_contiguous


def test_opaque_observation_is_reattached_without_reallocating_or_cleaning_early():
    from bayn_research.experiments.run_alpha60 import tool_failure
    from bayn_research.playground.colab_runner import ColabFailure

    state = {}
    executions, events = [], []

    async def call(name, args):
        events.append(name)
        if name == "list_runtimes":
            return {"runtimes": [{"name": state["runtime"]}] if "runtime" in state else []}
        if name == "list_runtime_specs":
            return {
                "runtimeSpecs": [
                    {
                        "eligible": True,
                        "key": {"accelerator": "A100", "shape": "SHAPE_STANDARD", "variant": "VARIANT_GPU"},
                    }
                ]
            }
        if name == "create_runtime":
            state["runtime"] = "runtimes/" + args["runtimeId"]
            return {"name": state["runtime"]}
        if name == "create_session":
            return {"name": args["parent"] + "/sessions/" + args["sessionId"]}
        if name == "execute_code":
            executions.append(args["executionId"])
            if len(executions) <= 2:
                failure = "colab_tool_error" if len(executions) == 1 else "RATE_LIMITED"
                raise tool_failure(name, ColabFailure(failure))
            return {"stdout": "verified"}
        if name == "delete_runtime":
            del state["runtime"]
        return {}

    async def sleep(_):
        return None

    async def work(execute):
        assert (await execute("poll owned worker"))["stdout"] == "verified"
        return {}

    receipt = asyncio.run(run_workload(work, call, accelerator="auto", pace_opaque_execute_errors=True, sleep=sleep))
    assert events.count("create_runtime") == 1
    assert len(executions) == 3 and len(set(executions)) == 1
    assert events[-3:] == ["delete_session", "delete_runtime", "list_runtimes"]
    assert receipt["runtimes_after_cleanup"] == []
    assert tool_failure("create_runtime", ColabFailure("colab_tool_error")).code == "colab_tool_error"
