"""Run ALPHA-28 through live Colab, the canonical evaluator, and both formal tools."""

from __future__ import annotations

import argparse
import asyncio
import base64
import gzip
import hashlib
import io
import json
import subprocess
import zipfile
from dataclasses import replace
from datetime import datetime
from pathlib import Path
from unittest.mock import patch

import numpy as np
import torch

from bayn_research.data.alpha28 import CANONICAL_DEV_CUTOFF, MAX_TENSOR_BYTES, Panel, file_sha, load_panel
from bayn_research.experiments.discovery import discovery_paths
from bayn_research.experiments.layout import archived_revision, committed_study_bytes
from bayn_research.experiments.ledger import canonical_json_dumps
from bayn_research.models import alpha28_xbrl_payout_gpu as model
from bayn_research.playground import evaluate as canonical
from bayn_research.playground.colab_runner import (
    ALLOCATION_REJECTIONS,
    MAX_CHUNK_BYTES,
    ColabFailure,
    Payload,
    run_workload_on_bridge,
)
from bayn_research.playground.dev_pack import ROOT, DevPack
from bayn_research.playground.formal_gate import COHORT_REGISTRY, REPOSITORY
from bayn_research.playground.store import upload_receipt
from bayn_research.validation.cpcv import compute_pbo, pearson_corr
from bayn_research.validation.portfolio import OpeningReplay

CODE = (
    "data/alpha28.py",
    "data/dev_cube.py",
    "kernels/batched_spd.py",
    "kernels/opening_batch.py",
    "models/alpha28_xbrl_payout_gpu.py",
    "validation/cpcv.py",
    "validation/portfolio.py",
)
CPU = torch.device("cpu")
EXPERIMENT = "ALPHA-28"
SMALL_UPLOAD = 160 * 1024
MEDIUM_UPLOAD = 768 * 1024
RESULT_PAGE = 24 * 1024


def write_json(path: Path, value: dict) -> None:
    with path.open("x", encoding="utf-8") as stream:
        stream.write(canonical_json_dumps(value) + "\n")


def _payload(path: Path, expected_sha: str) -> Payload:
    if path.stat().st_size > MAX_TENSOR_BYTES:
        raise ValueError("development tensor exceeds 32 MiB")
    tensor = path.read_bytes()
    if hashlib.sha256(tensor).hexdigest() != expected_sha:
        raise ValueError("transfer input differs from the verified development tensor")
    load_panel(io.BytesIO(tensor))
    data = io.BytesIO()
    with zipfile.ZipFile(data, "w") as archive:
        archive.writestr(zipfile.ZipInfo("inputs.npz"), tensor)
        for name in CODE:
            relative = f"bayn_research/{name}"
            archive.writestr(
                zipfile.ZipInfo(relative), (ROOT / "src" / relative).read_bytes(), compress_type=zipfile.ZIP_DEFLATED
            )
    raw = data.getvalue()
    if len(raw) > MAX_TENSOR_BYTES:
        raise ValueError("code plus development tensor exceed 32 MiB")
    return Payload(raw, hashlib.sha256(raw).hexdigest(), CANONICAL_DEV_CUTOFF, 1)


def _preflight(payload: Payload) -> str:
    """Compile the actual CUDA paths before spending time transferring real prices."""
    buffer = io.BytesIO()
    with zipfile.ZipFile(io.BytesIO(payload.packed)) as full, zipfile.ZipFile(buffer, "w") as source:
        for name in CODE:
            member = f"bayn_research/{name}"
            source.writestr(member, full.read(member), compress_type=zipfile.ZIP_DEFLATED)
    encoded = base64.b64encode(buffer.getvalue()).decode()
    return f"""
import base64, io, sys, tempfile, traceback, zipfile
try:
    with tempfile.TemporaryDirectory() as d:
        with zipfile.ZipFile(io.BytesIO(base64.b64decode({encoded!r}))) as z:
            z.extractall(d)
        sys.path.insert(0, d)
        import torch
        from bayn_research.kernels.opening_batch import replay_cuda
        from bayn_research.models.alpha28_xbrl_payout_gpu import lead_lag
        cuda = torch.device("cuda")
        r = torch.randn((64, 6), dtype=torch.float64, generator=torch.Generator().manual_seed(28))
        torch.testing.assert_close(lead_lag(r.cuda()).cpu(), lead_lag(r), equal_nan=True)
        bar = torch.ones((8, 8), device=cuda, dtype=torch.float64)
        replay_cuda(bar[None] * 0, bar[:1].bool(), bar, bar, bar.bool(), bar[0, :-1].long(), (5,))
        torch.cuda.synchronize()
    print("ALPHA28_CUDA_PREFLIGHT_OK")
except Exception:
    print(traceback.format_exc(limit=14))
finally:
    sys.path.pop(0)
    for module in list(sys.modules):
        if module == "bayn_research" or module.startswith("bayn_research."):
            del sys.modules[module]
"""


async def colab(work: Path) -> None:
    result_path, checkpoint_path = work / "gpu.json", work / "gpu-checkpoint.npz"
    if result_path.exists() or checkpoint_path.exists():
        raise FileExistsError("ALPHA-28 live run requires fresh GPU output paths")
    tensor_sha = json.loads((work / "inputs.json").read_bytes())["sha256"]
    commit = _git("rev-parse", "HEAD")
    payload = _payload(work / "inputs.npz", tensor_sha)
    started = False

    async def workload(execute) -> dict:
        nonlocal started
        started = True
        calls = 0

        async def paced(code):
            nonlocal calls
            if calls and calls % 6 == 0:
                await asyncio.sleep(12)
            calls += 1
            return await execute(code)

        checked = (await paced(_preflight(payload)))["stdout"].strip()
        if not checked.endswith("ALPHA28_CUDA_PREFLIGHT_OK"):
            raise ColabFailure("colab_alpha28_cuda_preflight_failed", checked)
        transport_rejections = {}
        for chunk_bytes in (MAX_CHUNK_BYTES, MEDIUM_UPLOAD, SMALL_UPLOAD):
            chunks = payload.chunks(chunk_bytes=chunk_bytes)
            try:
                await paced(next(chunks))
            except ColabFailure as exc:
                if exc.code != "colab_tool_error" or chunk_bytes == SMALL_UPLOAD:
                    raise
                # The first absolute write can restart from byte zero in the same session.
                transport_rejections[str(chunk_bytes)] = exc.code
            else:
                break
        for chunk in chunks:
            await paced(chunk)
        observed = await paced(f"""
import base64, gzip, hashlib, io, json, sys, tempfile, traceback, zipfile
from pathlib import Path
import numpy as np

try:
    archive_path = Path({payload.remote_path!r})
    raw = archive_path.read_bytes()
    if hashlib.sha256(raw).hexdigest() != {payload.sha256!r}:
        raise ValueError("ALPHA-28 transport digest mismatch")
    with tempfile.TemporaryDirectory() as directory:
        with zipfile.ZipFile(io.BytesIO(raw)) as archive:
            archive.extractall(directory)
        sys.path.insert(0, directory)
        from bayn_research.data.alpha28 import load_panel
        from bayn_research.models.alpha28_xbrl_payout_gpu import study
        path = Path(directory) / "inputs.npz"
        if hashlib.sha256(path.read_bytes()).hexdigest() != {tensor_sha!r}:
            raise ValueError("ALPHA-28 tensor digest mismatch")
        panel = load_panel(path)
        metrics, checkpoint = study(panel)
    buffer = io.BytesIO()
    np.savez_compressed(buffer, **checkpoint)
    returned = {{
        "metrics": gzip.compress(json.dumps(metrics, allow_nan=False, sort_keys=True).encode(), mtime=0),
        "checkpoint": buffer.getvalue(),
    }}
    print(json.dumps({{key: {{"bytes": len(data), "sha256": hashlib.sha256(data).hexdigest()}}
                      for key, data in returned.items()}}))
except Exception:
    print(json.dumps({{"failure": traceback.format_exc(limit=12)}}))
""")
        meta = json.loads(observed["stdout"].strip().splitlines()[-1])
        if "failure" in meta:
            raise ColabFailure("colab_alpha28_failed", meta["failure"])
        output = {}
        for key in ("metrics", "checkpoint"):
            size, expected = meta[key]["bytes"], meta[key]["sha256"]
            if not 0 < size <= 2 * 1024 * 1024:
                raise ColabFailure("colab_alpha28_output_exceeds_limit", key)
            data = bytearray()
            for i in range(0, size, RESULT_PAGE):
                part = await paced(f"print(base64.b64encode(returned[{key!r}][{i}:{i + RESULT_PAGE}]).decode())")
                data.extend(base64.b64decode(part["stdout"].strip(), validate=True))
            if len(data) != size or hashlib.sha256(data).hexdigest() != expected:
                raise ColabFailure("colab_alpha28_output_digest_mismatch", key)
            output[key] = bytes(data)
        return {
            **json.loads(gzip.decompress(output["metrics"])),
            "checkpoint_bytes": output["checkpoint"],
            "checkpoint_sha256": meta["checkpoint"]["sha256"],
            "upload_chunk_bytes": chunk_bytes,
            "upload_request_rejections": transport_rejections,
        }

    l4_rejection = None
    try:
        result = await run_workload_on_bridge(workload, accelerator="L4")
    except ColabFailure as exc:
        if started or exc.code not in ALLOCATION_REJECTIONS:
            raise
        l4_rejection = exc.code
        result = await run_workload_on_bridge(workload, accelerator="T4")
    if result["accelerator"] not in result["gpu_name"] or result["runtimes_after_cleanup"]:
        raise ColabFailure("colab_alpha28_unverified_device_or_cleanup")
    with checkpoint_path.open("xb") as stream:
        stream.write(result.pop("checkpoint_bytes"))
    receipt = {
        **result,
        "experiment_id": EXPERIMENT,
        "l4_allocation_rejection": l4_rejection,
        "git_commit": commit,
        "max_date": CANONICAL_DEV_CUTOFF,
        "tensor_sha256": tensor_sha,
        "payload_sha256": payload.sha256,
        "payload_bytes": len(payload.packed),
        "payload_chunks": (len(payload.packed) + result["upload_chunk_bytes"] - 1) // result["upload_chunk_bytes"],
    }
    write_json(result_path, receipt)


def _git(*args: str) -> str:
    return subprocess.check_output(["git", *args], cwd=REPOSITORY, text=True).strip()


def _float_bits(a: np.ndarray, b: np.ndarray) -> bool:
    return np.ascontiguousarray(a).tobytes() == np.ascontiguousarray(b).tobytes()


def audit_open_prefix(panel: Panel, original: model.Aims, selected: int) -> list[dict]:
    """Shock current closes and later prices/5m statistics; compare intents and opening fills as bytes."""
    rng = np.random.default_rng(280)
    tape = OpeningReplay(panel.dates, panel.bars)
    w0, m0 = original.weights[selected].numpy(), original.reviews[selected].numpy()

    def orders(replay, weights, mask):
        path = replay.run(
            weights,
            (5,),
            annual_borrow=model.SHORT_BORROW,
            long_only=None,
            rebalance_mask=mask,
            record_order_units=True,
            defer_unquoted=True,
        )
        return path.order_units[0]

    reference = orders(tape, w0, m0)
    active = np.flatnonzero(np.any(reference != 0, axis=1))
    pivots = active[[len(active) // 4, len(active) // 2, len(active) * 3 // 4]]
    audit = []
    for t in pivots:
        bars = panel.bars.copy()
        bars[t + 1 :] *= rng.uniform(0.85, 1.15, (*bars[t + 1 :].shape[:2], 1))
        # The first open is known at execution. Its later close and feature prints are not.
        bars[t, :, 3] *= 1.1
        bars[t, :, 1] = np.maximum(bars[t, :, 1], bars[t, :, 3])
        sip = panel.sip.copy()
        sip[t:, ..., 0] *= 1.2
        sip[t:, ..., 1:3] *= rng.uniform(0.8, 1.2, sip[t:, ..., 1:3].shape)
        sip[t:, ..., 3] *= -1.2
        accounting = panel.accounting.copy()
        accounting[t:] *= rng.uniform(-1, 2, accounting[t:].shape)
        edited = replace(panel, bars=bars, sip=sip, accounting=accounting)
        rebuilt = model.build_aims(edited, torch.as_tensor(bars), model.signals(edited, CPU))
        w, m = rebuilt.weights[selected].numpy(), rebuilt.reviews[selected].numpy()
        altered = orders(OpeningReplay(panel.dates, bars), w, m)
        audit.append(
            {
                "execution_date": str(panel.dates[t]),
                "nonzero_orders_at_open": int(np.count_nonzero(reference[t])),
                "intent_prefix_equal_bits": _float_bits(w[:t], w0[:t]) and _float_bits(m[:t], m0[:t]),
                "open_order_prefix_equal_bits": _float_bits(altered[: t + 1], reference[: t + 1]),
            }
        )
    if not all(row["intent_prefix_equal_bits"] and row["open_order_prefix_equal_bits"] for row in audit):
        raise ValueError("ALPHA-28 pre-open prefix changed under future shocks")
    return audit


def _canonical(panel: Panel, panel_path: Path, aim: model.Aims, selected: int, commit: str) -> dict:
    scored = model.signals(panel, CPU)
    symbols = tuple(panel.symbols.tolist())
    reference_bars = None

    def builder(i):
        def build(dates, names, bars, _training):
            nonlocal reference_bars
            if not np.array_equal(dates, panel.dates) or names != symbols:
                raise ValueError("canonical runner changed the ALPHA-28 calendar or cohort")
            if reference_bars is None:
                reference_bars = bars
            edited = torch.from_numpy(bars.copy(order="C")) if bars is not reference_bars else None
            result = aim if edited is None else model.build_aims(panel, edited, scored)
            return result.weights[i].numpy(), result.reviews[i].numpy()

        return build

    strategy = ROOT / "src" / "bayn_research" / "models" / "alpha28_xbrl_payout_gpu.py"
    paths = {label: builder(i) for i, label in enumerate(model.TRIALS)}
    pack = DevPack(panel_path, file_sha(panel_path), {"kind": "archive", "max_date": CANONICAL_DEV_CUTOFF})

    def load(registered):
        if registered is not pack:
            raise ValueError("unexpected canonical ALPHA-28 pack")
        return {
            "equity_dates": panel.dates.copy(),
            "equity_symbols": panel.symbols,
            "equity_bars": panel.bars,
            "baseline": panel.baseline,
        }

    # Isolate the adapter to this call. The public evaluator still owns all economics, folds,
    # perturbations, missing-quote deferral, stress schedules and gates.
    with patch.object(canonical, "load_daily", load):
        return canonical.evaluate(
            pack,
            paths,
            selected=model.TRIALS[selected],
            experiment_id=EXPERIMENT,
            hypothesis=model.HYPOTHESIS,
            git_commit=commit,
            strategy_sha256=file_sha(strategy),
            defer_unquoted=True,
        )


def _formal_input(
    panel: Panel,
    checkpoint: dict,
    turnover: np.ndarray,
    tape: OpeningReplay,
    aim: model.Aims,
    selected: int,
    commit: str,
):
    w, mask = aim.weights[selected].numpy(), aim.reviews[selected].numpy()
    replay = tape.run(
        w,
        (0,),
        annual_borrow=model.SHORT_BORROW,
        long_only=None,
        rebalance_mask=mask,
        record_order_units=True,
        defer_unquoted=True,
    )
    units = replay.order_units[0]
    orders = units != 0
    position = units.cumsum(axis=0)
    before = np.vstack((np.zeros_like(position[:1]), position[:-1]))
    # A reopen after a suspension can admit an existing position's exit without
    # establishing capacity for a new order. Never credit missing daily volume.
    risk_increasing = (np.abs(position) > np.abs(before) + 1e-12) | (position * before < -1e-24)
    dv = np.nan_to_num(panel.bars[..., 4] * panel.bars[..., 5], nan=0.0)
    trailing_adv = np.lib.stride_tricks.sliding_window_view(dv, 20, axis=0)[:-1].mean(-1)
    adv = trailing_adv[risk_increasing[20:]]
    if risk_increasing[:20].any() or not len(adv) or not np.isfinite(adv).all() or adv.min() <= 0:
        raise ValueError("formal input has risk-increasing executions without conservative prior-20-session ADV")
    liquidity = {
        "reopen_exits_without_trailing_adv": int(np.count_nonzero(orders[20:] & (trailing_adv <= 0))),
        "risk_increasing_fills": len(adv),
        "reference_adv_usd": float(adv.min()),
    }
    registry = json.loads(committed_study_bytes(archived_revision(), COHORT_REGISTRY))
    (record,) = registry["records"]
    born_at = datetime.fromisoformat(_git("show", "-s", "--format=%cI", commit)).isoformat(timespec="milliseconds")
    born_at = born_at.replace("+00:00", "Z")
    return {
        "manifest": {
            "schemaVersion": "bayn.recursive-candidate-manifest.v1",
            "candidateId": EXPERIMENT,
            "evaluationMode": "retrospective-only",
            "cohortId": record["cohortId"],
            "cohortDigest": record["cohortDigest"],
            "cohortAlphaNumerator": record["cohort"]["alphaNumerator"],
            "cohortAlphaDenominator": record["cohort"]["alphaDenominator"],
            "generation": 1,
            "family": "fundamental-xbrl" if selected < len(model.FUNDAMENTAL_TRIALS) else "cross-sectional-carry",
            "universe": panel.symbols[orders.any(axis=0)].tolist(),
            "parameters": {
                "lookbackSessions": model.FUNDAMENTAL_TRIALS[selected][2] * 3
                if selected < len(model.FUNDAMENTAL_TRIALS)
                else 63,
                "bandMultiplierBps": 10_000,
                "rebalanceDeadbandBps": 500,
                "stopAtrMultipleBps": 15_000,
                "collarFloorBps": 50,
                "collarCapBps": 150,
                "volTargetBps": 1_500,
            },
            "oneWaySlippageBps": 5,
            "impactCoeffBps": 15,
            "targetAumUsd": 100_000,
            "referenceAdvUsd": float(adv.min()),
            "bornAt": born_at,
        },
        "developmentDates": panel.dates.tolist(),
        **discovery_paths(checkpoint["returns_0bp"], turnover, selected),
        "incumbentSleeveReturns": panel.baseline.T.tolist(),
        "incumbentPortfolioReturns": panel.baseline.mean(axis=1).tolist(),
        "totalTrialsEvaluated": len(model.TRIALS),
    }, liquidity


def _shadow_input(panel: Panel, selected: np.ndarray, traded_symbols: list[str], *, include: bool) -> dict:
    def micro(value: float) -> str:
        return str(round(float(value) * 1_000_000))

    def sleeve(name, symbols, score, cap):
        return {
            "sleeveId": name,
            "ownedSymbols": symbols,
            "manifestGen": 0,
            "initialScoreMicros": score,
            "maxWeightMicros": cap,
        }

    # Incumbent returns are aggregate account series, not a claim of single-account symbol
    # ownership. Their replay-only units cannot be submitted to a broker.
    sleeves = [
        sleeve("B0", ["B0.UNIT"], "2000000", "250000"),
        sleeve("Macro V3", ["MV3.UNIT"], "1000000", "650000"),
    ]
    if include:
        sleeves.append(sleeve(EXPERIMENT, traded_symbols, "1000000", "25000"))
    actions = [
        {"_tag": tag, "sleeveId": s["sleeveId"], **extra}
        for s in sleeves[:2]
        for tag, extra in (
            ("ApplyEvidence", {"evidenceGen": 0}),
            ("QualifyPaper", {}),
            ("PromoteShadow", {"killEpoch": 0}),
        )
    ]
    if include:
        actions.append({"_tag": "AuthorizeMicroExperiment", "sleeveId": EXPERIMENT, "killEpoch": 0})
    returns = np.column_stack((panel.baseline, selected)) if include else panel.baseline
    return {
        "schemaVersion": "bayn.shadow-compounding-replay.v1",
        "config": {
            "initialWealthMicros": "100000000000",
            "initialPeakMicros": "100000000000",
            "maxDrawdownMicros": "150000",
            "maxStepLossMicros": "50000",
            "maxLeverageMicros": "1000000",
            "maxStepCostMicros": "1000000",
            "aggregateExperimentCapMicros": "50000",
            "shadowMicroCapMicros": "25000",
            "floorScoreMicros": "100000",
            "learningRateMicros": "500000",
            "decay": {"returnBoundMicros": "500000", "betMicros": "1000000", "thresholdMultiplier": "2"},
            "sleeves": sleeves,
        },
        "sessions": [
            {
                "sessionDate": str(day),
                "marketAvailable": True,
                "actions": actions if i == 0 else [],
                "carryReturnMicros": micro(carry),
                "realizedCostMicros": "0",
                "observations": [
                    {
                        "sleeveId": s["sleeveId"],
                        "returnMicros": micro(ret),
                        "decayDiffMicros": micro(ret - carry),
                        "manifestGen": 0,
                        "hasPendingExposure": False,
                    }
                    for s, ret in zip(sleeves, values, strict=True)
                ],
            }
            for i, (day, carry, values) in enumerate(zip(panel.dates, panel.carry, returns, strict=True))
        ],
    }


def score(work: Path) -> None:
    torch.set_num_threads(2)
    panel_path = work / "inputs.npz"
    panel = load_panel(panel_path)
    gpu = json.loads((work / "gpu.json").read_bytes())
    checkpoint_path = work / "gpu-checkpoint.npz"
    if file_sha(panel_path) != gpu["tensor_sha256"] or file_sha(checkpoint_path) != gpu["checkpoint_sha256"]:
        raise ValueError("GPU checkpoint or development tensor digest mismatch")
    if gpu["runtimes_after_cleanup"] != []:
        raise ValueError("score only after verified runtime cleanup")
    if _payload(panel_path, gpu["tensor_sha256"]).sha256 != gpu["payload_sha256"]:
        raise ValueError("the current Colab code and data must exactly reproduce the measured payload")
    commit = _git("rev-parse", "HEAD")
    with np.load(checkpoint_path, allow_pickle=False) as data:
        checkpoint = dict(data)
    if not np.array_equal(checkpoint["dates"], panel.dates) or tuple(checkpoint["trial_ids"]) != model.TRIALS:
        raise ValueError("GPU checkpoint roster or calendar mismatch")
    selected = model.TRIALS.index(gpu["selected"])
    if selected != model.select_trial(np.array([gpu["all_cost_sharpe"][label] for label in model.TRIALS])):
        raise ValueError("GPU selection does not match the preregistered order")
    tape = OpeningReplay(panel.dates, panel.bars)
    aim = model.build_aims(panel, torch.as_tensor(panel.bars), model.signals(panel, CPU))
    paths, traded, *_ = model.cpu_replay(tape, aim, model.COSTS)
    cpu = paths.numpy()
    np.testing.assert_allclose(cpu[:, 0], checkpoint["returns_0bp"], atol=1e-9, rtol=1e-9)
    np.testing.assert_allclose(cpu[selected], checkpoint["selected_returns"], atol=1e-9, rtol=1e-9)
    reviews = aim.reviews[selected].numpy()
    np.testing.assert_array_equal(panel.dates[reviews], checkpoint["selected_review_dates"])
    np.testing.assert_allclose(
        aim.weights[selected].numpy()[reviews], checkpoint["selected_review_weights"], atol=1e-10, rtol=1e-9
    )
    prefix_audit = audit_open_prefix(panel, aim, selected)
    receipt = _canonical(panel, panel_path, aim, selected, commit)
    if "cost_surface" not in receipt["stress"]["phase_average"] or not receipt["dev_gates"]["causality"]:
        raise ValueError("canonical phase execution or causal checks failed")
    np.testing.assert_allclose(
        [receipt["cost_surface"][str(bp)]["sharpe"] for bp in model.COSTS],
        gpu["all_cost_sharpe"][gpu["selected"]],
        atol=1e-8,
    )
    for key, stressed in (("phase_average", "phase_average_sharpe"), ("one_day_execution_lag", "lag_1")):
        np.testing.assert_allclose(
            [receipt["stress"][key]["cost_surface"][str(bp)]["sharpe"] for bp in model.STRESS_COSTS],
            gpu[stressed],
            atol=1e-8,
        )
    for cost, bp in enumerate(model.STRESS_COSTS):
        masks = checkpoint["fold_sharpe"][:, cost]
        train, test = np.split(masks.T, 2)
        np.testing.assert_allclose(test[:, selected], receipt["cpcv"][str(bp)]["selected_test_sharpe"], atol=1e-8)
        if compute_pbo(train, test, model.TRIALS).pbo != receipt["cpcv"][str(bp)]["pbo"]:
            raise ValueError(f"CUDA and canonical CPCV selection disagree at {bp} bp")
    write_json(work / "canonical.json", receipt)
    write_json(work / "prefix-audit.json", {"pre_open": prefix_audit})
    formal, liquidity = _formal_input(
        panel, checkpoint, traded[:, model.COSTS.index(0)].numpy(), tape, aim, selected, gpu["git_commit"]
    )
    write_json(work / "formal-input.json", formal)
    write_json(work / "liquidity.json", liquidity)
    for name, include in (("control", False), ("with-alpha28", True)):
        shadow = _shadow_input(
            panel, checkpoint["selected_returns"][2], formal["manifest"]["universe"], include=include
        )
        write_json(work / f"shadow-{name}-input.json", shadow)
    write_json(
        work / "fusion.json",
        {
            "rho_standalone_vs_augmented_5bp": pearson_corr(cpu[-2, 2], cpu[model.TRIALS.index("augmented-R63-iv"), 2]),
            "rho_sip_vs_B0_5bp": pearson_corr(cpu[-2, 2], panel.baseline[:, 0]),
            "rho_sip_vs_MacroV3_5bp": pearson_corr(cpu[-2, 2], panel.baseline[:, 1]),
            "rho_fusion_vs_B0_5bp": pearson_corr(cpu[-1, 2], panel.baseline[:, 0]),
            "rho_fusion_vs_MacroV3_5bp": pearson_corr(cpu[-1, 2], panel.baseline[:, 1]),
        },
    )


_UPLOAD = """
import { S3Client } from "bun"
const [key, sha] = process.argv.slice(1)
try {
  const s3 = new S3Client({
    endpoint: Bun.env.AGENTS_ARTIFACTS_ENDPOINT, bucket: "agents-artifacts", region: "us-east-1",
  })
  const body = await Bun.stdin.arrayBuffer()
  const request = (method, options = {}) => fetch(s3.presign(key, {method, expiresIn: 120}), {
    ...options, method, redirect: "error", decompress: false, signal: AbortSignal.timeout(45_000)
  })
  const put = await request("PUT", {body, headers: {"If-None-Match": "*"}})
  await put.body?.cancel()
  if (!put.ok && put.status !== 412) throw new Error(`PUT HTTP ${put.status}`)
  const get = await request("GET")
  if (!get.ok) throw new Error(`GET HTTP ${get.status}`)
  const bytes = await get.arrayBuffer()
  if (bytes.byteLength !== body.byteLength || new Bun.CryptoHasher("sha256").update(bytes).digest("hex") !== sha)
    throw new Error("readback digest or size mismatch")
} catch (e) {
  const safe = /^(?:PUT|GET) HTTP [0-9]{3}$|^readback digest or size mismatch$/u
  console.error(safe.test(e.message) ? e.message : "S3 artifact transport failed")
  process.exit(1)
}
"""


def publish(work: Path) -> None:
    canonical_uri = upload_receipt(work / "canonical.json", EXPERIMENT)
    receipts = {"canonical.json": canonical_uri}
    for name in (
        "formal.json",
        "prefix-audit.json",
        "fusion.json",
        "gpu.json",
        "gpu-checkpoint.npz",
        "inputs.json",
        "liquidity.json",
        "shadow-control.json",
        "shadow-with-alpha28.json",
    ):
        raw = (work / name).read_bytes()
        suffix = ".npz" if name.endswith(".npz") else ".json.gz"
        content = raw if suffix == ".npz" else gzip.compress(raw, mtime=0)
        digest = hashlib.sha256(content).hexdigest()
        key = f"bayn-research-experiments/alpha28/{digest}{suffix}"
        subprocess.run(
            ["bun", "--no-install", "-e", _UPLOAD, "--", key, digest], input=content, check=True, timeout=100
        )
        receipts[name] = f"s3://agents-artifacts/{key}"
    write_json(work / "artifacts.json", receipts)


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("step", choices=("colab", "score", "publish"))
    parser.add_argument("work", type=Path)
    args = parser.parse_args()
    if args.step == "colab":
        asyncio.run(colab(args.work))
    elif args.step == "score":
        score(args.work)
    else:
        publish(args.work)


if __name__ == "__main__":
    main()
