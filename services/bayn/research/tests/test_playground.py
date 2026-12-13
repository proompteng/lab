from __future__ import annotations

import asyncio
import hashlib
import io
import json
import zipfile
from dataclasses import replace
from datetime import date, timedelta

import numpy as np
import pytest
from psycopg import OperationalError

from bayn_research.data.dev_cube import HoldoutLeakageError
from bayn_research.experiments.ledger import DEFAULT_LEDGER_PATH, load_ledger
from bayn_research.playground import context, demo
from bayn_research.playground.colab_runner import (
    ColabFailure,
    Payload,
    _colab_status,
    payload_for,
    run_payload,
    run_workload,
)
from bayn_research.playground.dev_pack import build_pack, load_daily, open_pack, sha256_file, validate_daily
from bayn_research.playground.evaluate import _economic_gates, evaluate
from bayn_research.playground.store import EVALUATION_SCHEMA, store_receipt
from bayn_research.validation.cpcv import generate_cpcv_splits
from bayn_research.validation.portfolio import OpeningReplay


def test_context_keeps_falsified_families_and_explicit_source(monkeypatch):
    monkeypatch.setenv("BAYN_AUDIT_DATABASE_URL", "postgresql://redacted-test-value")

    def unavailable(*_):
        raise OperationalError("redacted-test-value")

    monkeypatch.setattr(context, "_read_audit", unavailable)
    fallback = context.context(2)
    assert fallback["source"] == "ledger + ontology"
    assert "redacted-test-value" not in json.dumps(fallback)
    assert [row["experiment_id"] for row in fallback["falsified_families"]] == [f"ALPHA-{i}" for i in range(6, 17)]
    assert fallback["reference_baselines_5bp"] == {"50/50 B0 + Macro V3": 1.924, "100% Macro V3 + 50% B0": 2.112}
    assert "|rho_B0| < 0.20" in context.markdown(fallback)

    ledger = load_ledger(DEFAULT_LEDGER_PATH)
    next_date = date.fromisoformat(max(row.date for row in ledger)) + timedelta(days=1)
    latest = replace(
        ledger[0],
        experiment_id="ALPHA-99",
        date=next_date.isoformat(),
        hypothesis="Newest evidence",
        verdict="NO_PROMOTION",
    )
    monkeypatch.setattr(context, "_read_audit", lambda *_: [latest])
    live = context.context(2)
    assert live["source"].startswith("public.research_experiments")
    assert live["recent_experiments"][0]["experiment_id"] == "ALPHA-99"
    assert live["falsified_families"] == fallback["falsified_families"]


def test_shared_pack_is_reused_and_detects_tampering(tmp_path):
    shared, empty = tmp_path / "shared", tmp_path / "empty"
    first = build_pack(shared, synthetic=True)
    again = build_pack(empty, synthetic=True, shared=shared)
    assert again == first
    assert not empty.exists()
    assert first.manifest["max_date"] == "2023-12-29"
    assert build_pack(empty, synthetic=True).sha256 == first.sha256
    with (first.path / "daily.npz").open("ab") as handle:
        handle.write(b"tampered")
    with pytest.raises(ValueError, match=r"pack SHA-256 mismatch: daily.npz"):
        build_pack(empty, synthetic=True, shared=shared)


@pytest.mark.parametrize("key", ["equity_dates", "crypto_dates"])
def test_admission_rejects_real_dates_not_just_the_claimed_max(tmp_path, key, monkeypatch):
    pack = build_pack(tmp_path / "cache", synthetic=True)
    daily = load_daily(pack)
    daily[key][-1] = "2023-12-30"
    with pytest.raises(HoldoutLeakageError, match="exceeds devCutoff"):
        validate_daily(daily)
    np.savez(pack.path / "daily.npz", **daily)
    manifest = pack.path / "manifest.json"
    manifest.write_text(json.dumps({**pack.manifest, "files": {"daily.npz": sha256_file(pack.path / "daily.npz")}}))
    with pytest.raises(HoldoutLeakageError, match="exceeds devCutoff"):
        open_pack(pack.path, sha256_file(manifest))

    # Even digest-consistent data that bypassed local admission must stop before the worker imports torch.
    archive = io.BytesIO()
    payload_file = io.BytesIO()
    np.savez(archive, **daily)
    with zipfile.ZipFile(payload_file, "w") as output:
        output.writestr("daily.npz", archive.getvalue())
        output.writestr("program.py", "")
        output.writestr("worker.py", "raise RuntimeError('worker ran before calendar verification')")
    raw = payload_file.getvalue()
    encoded = Payload(raw, hashlib.sha256(raw).hexdigest(), "2023-12-29", 1)
    remote = tmp_path / "payload.zip"
    monkeypatch.setattr(Payload, "remote_path", property(lambda _: str(remote)))
    remote.write_bytes(raw)
    with pytest.raises(ValueError, match="dev cutoff exceeded"):
        exec(encoded.launcher(), {})


def test_chunk_retry_cannot_duplicate_bytes_and_launcher_stays_small(tmp_path, monkeypatch):
    pack = build_pack(tmp_path / "cache", synthetic=True)
    payload = payload_for(pack)
    with zipfile.ZipFile(io.BytesIO(payload.packed)) as archive:
        assert archive.read("daily.npz") == (pack.path / "daily.npz").read_bytes()
    remote = tmp_path / "remote"
    monkeypatch.setattr(Payload, "remote_path", property(lambda _: str(remote)))
    chunks = list(payload.chunks(chunk_bytes=4096))
    assert len(chunks) > 2
    for code in chunks:
        exec(code, {})
        exec(code, {})
    assert sha256_file(remote) == payload.sha256
    assert len(payload.launcher().encode()) < 3000


@pytest.mark.parametrize(
    ("output", "status"),
    [
        ("colab_upstream_error: network failed", "colab_upstream_error"),
        ("Colab returned HTTP 429.", "RATE_LIMITED"),
        ("colab_runtime_limit_reached: too many runtimes", "colab_runtime_limit_reached"),
        ("Google cannot assign a GPU", "FAILED_PRECONDITION"),
        ("Precondition check failed.", "FAILED_PRECONDITION"),
        ("unknown result with a sensitive proxy URL", "colab_tool_error"),
    ],
)
def test_colab_failure_status_never_includes_raw_response(output, status):
    assert _colab_status(output) == status


@pytest.mark.parametrize("fail", ["", "execution", "create_unconfirmed"])
def test_colab_retries_same_request_and_always_deletes_owned_runtime(tmp_path, fail):
    payload = payload_for(build_pack(tmp_path, synthetic=True))
    calls, executions, creates, delays = [], [], [], []
    runtime = None

    async def sleep(delay):
        delays.append(delay)

    async def call(name, args):
        nonlocal runtime
        calls.append(name)
        if name == "list_runtimes":
            return {"runtimes": [{"name": runtime}]} if runtime else {}
        if name == "list_runtime_specs":
            return {
                "runtimeSpecs": [
                    {
                        "eligible": True,
                        "key": {
                            "accelerator": "L4",
                            "shape": "SHAPE_STANDARD",
                            "variant": "VARIANT_GPU",
                        },
                    }
                ]
            }
        if name == "create_runtime":
            creates.append(args.copy())
            runtime = f"runtimes/run-1234567890ab-{args['runtimeId']}"
            if fail == "create_unconfirmed":
                raise ColabFailure("colab_runtime_creation_unconfirmed")
            return {"name": runtime}
        if name == "create_session":
            return {"name": f"{runtime}/sessions/bayn"}
        if name == "execute_code":
            executions.append(args.copy())
            if len(executions) == 1:
                raise ColabFailure("colab_upstream_error")
            if fail == "execution":
                return {"executionError": {"name": "RuntimeError"}}
            return {
                "stdout": json.dumps(
                    {
                        "schema": "bayn.playground.colab-receipt.v1",
                        "payload_sha256": payload.sha256,
                        "max_date": payload.max_date,
                        "parity_pass": True,
                    }
                )
            }
        if name == "delete_session":
            assert args["name"] == f"{runtime}/sessions/bayn"
            return {}
        if name == "delete_runtime":
            assert args == {"name": runtime, "allowMissing": True}
            runtime = None
            return {}
        pytest.fail(f"unexpected tool: {name}")

    if fail:
        with pytest.raises(
            ColabFailure, match=f"colab_{fail.replace('create_unconfirmed', 'runtime_creation_unconfirmed')}"
        ):
            asyncio.run(run_payload(payload, call, sleep=sleep))
    else:
        assert asyncio.run(run_payload(payload, call, sleep=sleep))["runtimes_after_cleanup"] == []
    assert runtime is None
    assert calls[-2:] == ["delete_runtime", "list_runtimes"] or calls[-1] == "list_runtimes"
    assert "delete_runtime" in calls
    assert delays[0] == 0.5
    if fail == "create_unconfirmed":
        assert len(creates) == 5 and all(row == creates[0] for row in creates)
    else:
        assert executions[0] == executions[1]


def test_colab_run_workload_reattaches_rate_limited_calls():
    spec = {"accelerator": "A100", "shape": "SHAPE_STANDARD", "variant": "VARIANT_GPU"}
    runtime = None
    commands, delays, calls = [], [], []

    async def call(name, args):
        nonlocal runtime
        calls.append(name)
        if name == "list_runtimes":
            return {"runtimes": [{"name": runtime}] if runtime else []}
        if name == "list_runtime_specs":
            return {"runtimeSpecs": [{"eligible": True, "key": spec}]}
        if name == "create_runtime":
            runtime = f"runtimes/{args['runtimeId']}"
            return {"name": runtime}
        if name == "create_session":
            return {"name": runtime + "/sessions/bayn"}
        if name == "execute_code":
            commands.append(args)
            if 7 <= len(commands) <= 9:
                raise ColabFailure("RATE_LIMITED")
            return {}
        if name == "delete_runtime":
            runtime = None
        return {}

    async def workload(execute):
        for i in range(7):
            await execute(str(i))
        return {"complete": True}

    async def sleep(seconds):
        delays.append(seconds)

    result = asyncio.run(run_workload(workload, call, accelerator="A100", sleep=sleep))
    assert result == {"complete": True, "accelerator": "A100", "lease_minutes": 30, "runtimes_after_cleanup": []}
    assert delays == [15.0, 30.0, 60.0]
    assert commands[6] == commands[7] == commands[8] == commands[9]
    assert calls[-3:] == ["delete_session", "delete_runtime", "list_runtimes"]


def test_next_open_fee_and_weekend_borrow_have_exact_accounting():
    dates = np.array(["2023-12-28", "2023-12-29", "2024-01-01"])
    bars = np.full((3, 2, 6), 100.0)
    bars[0, 0, 3] = 70  # The order cannot capture signal-day close-to-next-open move.
    bars[1, 0, 3] = 110
    bars[2, 0, (0, 3)] = 110
    targets = np.array([[0.5, -0.5], [-0.5, 0.5], [0.5, -0.5]])
    mask = np.array([True, False, False])
    replay = OpeningReplay(dates, bars)
    path = replay.run(targets, (0, 5), annual_borrow=0.005, long_only=None, rebalance_mask=mask, contribution_fee=5)
    assert path.returns[:, 0].tolist() == [0.0, 0.0]
    assert path.returns[:, 1] == pytest.approx([0.05, 0.0495])
    assert path.turnover[:, 1:].tolist() == [[1.0, 0.0], [1.0, 0.0]]
    assert path.borrow[1, 2] == pytest.approx((0.5 * 0.005 * 3 / 365) / 1.0495)
    assert path.gross_contributions[1].tolist() == pytest.approx([0.05, 0.0])


def test_evaluate_refits_purged_masks_runs_stresses_and_binds_preregistration(tmp_path):
    pack = build_pack(tmp_path, synthetic=True)
    seen = []

    def selected(dates, symbols, bars, train_mask):
        seen.append(train_mask.copy())
        return demo.TRIALS["momentum"](dates, symbols, bars, train_mask)

    inputs = dict(
        selected="momentum", experiment_id="TEST", hypothesis="Dev only", git_commit="a" * 40, strategy_sha256="b" * 64
    )
    trials = {**demo.TRIALS, "momentum": selected}
    report = evaluate(pack, trials, **inputs)
    folds = generate_cpcv_splits(len(seen[0]), purge_sessions=20, embargo_sessions=5)
    assert seen[0].all()
    assert len(seen) == 4 + 2 * len(folds)
    for fit, fold in zip(seen[4::2], folds, strict=True):
        assert np.array_equal(np.flatnonzero(fit), fold.train_indices)
        assert not fit[fold.test_indices].any()
    assert set(report["cost_surface"]) == {"0", "2", "5", "10", "15"}
    assert report["cost_surface"]["5"]["annual_short_borrow_drag"] > 0
    assert set(report["stress"]) == {"ex_top_1", "inverse_vol_20", "one_day_execution_lag", "phase_average"}
    assert report["stress"]["phase_average"]["phases"] == 5
    assert report["dev_cpcv_pbo"] is not None
    assert report["dev_dsr"] is not None
    assert report["dev_gates"]["causality"]
    assert report["preregistration"]["holdout_location"] == "Galactic only"
    assert not report["eligible_to_request_sealed"]
    assert evaluate(pack, demo.TRIALS, **inputs)["preregistration_sha256"] == report["preregistration_sha256"]
    changed = evaluate(pack, demo.TRIALS, **{**inputs, "strategy_sha256": "c" * 64})
    assert changed["preregistration_sha256"] != report["preregistration_sha256"]

    data = load_daily(pack)
    dates, symbols, bars = (data["equity_" + key] for key in ("dates", "symbols", "bars"))
    weights, mask = selected(dates, symbols, bars, np.ones_like(dates, dtype=bool))
    with pytest.raises(ValueError, match="do not reproduce"):
        evaluate(pack, trials, expected=(-weights, mask), **inputs)


def test_future_dependent_builder_and_unranked_pbo_cannot_pass(tmp_path):
    pack = build_pack(tmp_path, synthetic=True)

    def leaky(dates, symbols, bars, train_mask):
        weights, mask = demo.TRIALS["momentum"](dates, symbols, bars, train_mask)
        return weights * (bars[-1, 0, 3] / (1000 + bars[-1, 0, 3])), mask

    report = evaluate(
        pack,
        {"leak": leaky},
        selected="leak",
        experiment_id="LEAK",
        hypothesis="Leak test",
        git_commit="a" * 40,
        strategy_sha256="b" * 64,
    )
    assert not report["dev_gates"]["causality"]
    assert report["dev_cpcv_pbo"] is None
    assert not report["dev_gates"]["pbo"]
    assert not report["eligible_to_request_sealed"]

    # Next-session candle direction leak (close[t+1] > open[t+1]) must also fail causality probes.
    def candle_direction_leak(dates, symbols, bars, train_mask):
        weights, mask = demo.TRIALS["momentum"](dates, symbols, bars, train_mask)
        leaked = weights.copy()
        next_up = np.zeros_like(weights, dtype=bool)
        next_up[:-1] = bars[1:, :, 3] > bars[1:, :, 0]
        leaked = np.where(next_up, np.abs(leaked), -np.abs(leaked))
        return leaked, mask

    candle_report = evaluate(
        pack,
        {"candle_leak": candle_direction_leak},
        selected="candle_leak",
        experiment_id="CANDLE_LEAK",
        hypothesis="Next-session candle direction leak test",
        git_commit="a" * 40,
        strategy_sha256="b" * 64,
    )
    assert not candle_report["dev_gates"]["causality"]

    # Two trials differing only on the unexecuted terminal target must fail distinct_trials.
    def terminal_only_variant(dates, symbols, bars, train_mask):
        weights, mask = demo.TRIALS["momentum"](dates, symbols, bars, train_mask)
        alt_w = weights.copy()
        alt_m = mask.copy()
        alt_w[-1] = -alt_w[-1] + 0.25
        alt_m[-1] = True
        return alt_w, alt_m

    dup_report = evaluate(
        pack,
        {"base": demo.TRIALS["momentum"], "terminal_only": terminal_only_variant},
        selected="base",
        experiment_id="TERMINAL_DUP",
        hypothesis="Terminal unexecuted target duplicate test",
        git_commit="a" * 40,
        strategy_sha256="b" * 64,
    )
    assert not dup_report["dev_gates"]["distinct_trials"]
    assert not dup_report["eligible_to_request_sealed"]

    gates = _economic_gates(
        {
            "cost_surface": {"5": {"sharpe": 1.10}, "10": {"sharpe": 1.00}},
            "rho_B0": -0.20,
            "rho_MacroV3": 0.20,
        }
    )
    assert gates == {"sharpe_5bp": True, "sharpe_10bp": True, "rho_B0": False, "rho_MacroV3": False}


def test_store_verifies_content_id_and_does_not_overwrite_evidence(tmp_path, monkeypatch):
    path = tmp_path / "receipt.json"
    receipt = {
        "schema": EVALUATION_SCHEMA,
        "pack_kind": "archive",
        "verdict": "NO_PROMOTION",
        "experiment_id": "TEST",
        "memory_note": "facts",
        "dev_gates": {"costs": False, "causality": True},
        "date": "2026-11-29",
        "git_commit": "a" * 40,
        "compute_target": "local-cpu",
        "hypothesis": "Evaluate for development only",
        "universe": ["AAA", "BBB"],
        "cost_surface": {"5": {"sharpe": 0.25}},
    }
    path.write_text(json.dumps(receipt))
    key = sha256_file(path)
    uri = f"s3://agents-artifacts/bayn-research-results/TEST/{key}.json"
    writes = []

    class Connection:
        def __enter__(self):
            return self

        def __exit__(self, *_):
            return None

        def execute(self, _sql, args):
            assert args == ("TEST",)
            return self

        def fetchone(self):
            return (key, uri, "NO_PROMOTION") if writes else None

    def upsert(record, *, artifact_s3_uri, connection):
        assert connection.isolation_level.name == "REPEATABLE_READ"
        assert artifact_s3_uri == uri
        assert record.artifact_sha256 == key
        assert record.holdout_cost_surface == {}
        assert json.loads(record.notes) == {
            "evidence_scope": "development",
            "dev_metrics": {"5bp.sharpe": 0.25},
            "failure_modes": ["costs"],
            "summary": "facts",
        }
        writes.append(record)

    monkeypatch.setattr("bayn_research.playground.store.psycopg.connect", lambda *_a, **_kw: Connection())
    monkeypatch.setattr("bayn_research.playground.store.upsert_experiment", upsert)
    assert store_receipt(path, uri, "unused")["memory_note"] == f"facts Receipt: {uri}"
    assert store_receipt(path, uri, "unused")["artifact_sha256"] == key
    assert len(writes) == 1
    with pytest.raises(ValueError, match="receipt SHA-256"):
        store_receipt(path, uri + "/changed", "unused")
    path.write_text(json.dumps({**receipt, "memory_note": "changed"}))
    other = f"s3://agents-artifacts/bayn-research-results/TEST/{sha256_file(path)}.json"
    with pytest.raises(ValueError, match="already names different evidence"):
        store_receipt(path, other, "unused")
