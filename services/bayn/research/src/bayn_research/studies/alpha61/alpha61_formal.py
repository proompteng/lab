"""Read back live ALPHA-61 evidence, run both formal CLIs, and publish private receipts."""

from __future__ import annotations

import argparse
import gzip
import hashlib
import io
import json
import math
import re
import subprocess
import zipfile
from datetime import date
from functools import partial
from pathlib import Path

import numpy as np

from bayn_research.data.alpha34_equities import DEV_END, SECTOR_COLUMNS, STOCKS
from bayn_research.experiments.alpha33_publish import upload
from bayn_research.experiments.alpha42_eval import write_json
from bayn_research.experiments.alpha42_formal import _matches_accelerator, register, shadow_input
from bayn_research.experiments.alpha44_formal import formal_replays, read_json, run_shadow, verify_source
from bayn_research.experiments.alpha54_formal import pearson, read_object
from bayn_research.experiments.alpha58_protocol import LABELS as ALPHA58_LABELS
from bayn_research.experiments.alpha58_protocol import read_returns as read_alpha58_returns
from bayn_research.experiments.layout import ontology_delta_path, receipt_path, report_path
from bayn_research.experiments.ledger import DEFAULT_LEDGER_PATH, ExperimentRecord, record_experiment
from bayn_research.experiments.ontology_bridge import build_knowledge_delta
from bayn_research.experiments.study_harness import verify_colab_transport, write_study_artifacts
from bayn_research.playground.dev_pack import ROOT, sha256_file
from bayn_research.playground.evaluate import _economic_gates
from bayn_research.playground.store import upload_receipt
from bayn_research.studies.alpha61.alpha61_panel import load_panel
from bayn_research.studies.alpha61.alpha61_protocol import (
    BASELINE_INDEX,
    CADENCE,
    COHORT,
    COSTS,
    EXPERIMENT,
    FIRST_FIT,
    GAP,
    GPU_SPECS,
    HYPOTHESIS,
    LABELS,
    MAX_PARAMETERS,
    MAX_SECONDS,
    MEMBER_IDS,
    MIN_PARAMETERS,
    MIN_SECONDS,
    REFIT,
    RESULT_BYTES,
    SEEDS,
    TRANCHES,
    UTIL_MEDIAN,
    UTIL_MIN_SAMPLES,
    UTIL_P10,
    WARMUP,
)
from bayn_research.studies.alpha61.alpha61_run import ALPHA61, OUTPUTS
from bayn_research.studies.alpha61.alpha61_scoring import phase_cpcv
from bayn_research.validation.portfolio import performance

FIVE = COSTS.index(5)
HASH = re.compile(r"[0-9a-f]{64}")
ARTIFACTS = "bayn-research-experiments/alpha61"
ALPHA58_INDEX = "7fe03c0514e8e543afbdf111e1672e328c117cc4c5a4e64180bfbd30d6ce2ebd"
GATES = frozenset(
    (
        "sharpe_5bp",
        "sharpe_10bp",
        "rho_B0",
        "rho_MacroV3",
        "distinct_trials",
        "pbo",
        "dsr",
        "positive_folds",
        "marginal_sharpe_lift",
        "causality",
        "ex_top_1",
        "inverse_vol_20",
        "one_day_execution_lag",
        "phase_average",
    )
)


def statistics(path, turnover):
    return performance(path, 252) | {
        "annualVolatility": float(np.std(path, ddof=1) * math.sqrt(252)),
        "annual_turnover_traded_notional": turnover,
    }


def hash_bytes(data):
    return hashlib.sha256(data).hexdigest()


def canonical_bytes(data):
    return json.dumps(data, sort_keys=True, separators=(",", ":"), allow_nan=False).encode()


def verify_checkpoint(gpu, canonical, phases, length):
    checkpoint = gpu["checkpoints"]
    computed = hash_bytes(canonical_bytes(checkpoint))
    if (
        computed != gpu["checkpoint_sha256"]
        or computed != canonical["alpha61"]["checkpoint_sha256"]
        or computed != phases["checkpoint_sha256"].item()
        or set(checkpoint) != set(LABELS)
        or not HASH.fullmatch(gpu["fold_checkpoint_set_sha256"])
    ):
        raise ValueError("CUDA checkpoint summary does not bind the canonical and phase evidence")
    required = list(range(WARMUP, length, REFIT))
    for rows in checkpoint.values():
        if [row["refit"] for row in rows] != required:
            raise ValueError("checkpoint summary omitted a registered refit")
        for row in rows:
            seeds = row["seed_checkpoint_sha256"]
            if (
                len(set(seeds)) != len(SEEDS)
                or len(seeds) != len(SEEDS)
                or any(not HASH.fullmatch(sha) for sha in seeds)
                or not HASH.fullmatch(row["origin_sha256"])
                or not 0 < row["origin_count"] <= row["last_label"] < row["refit"] - GAP
            ):
                raise ValueError("checkpoint summary contains an invalid seed or a non-mature label")
    return computed


def verified_files(cuda):
    transport, gpu, canonical = verify_colab_transport(cuda, OUTPUTS)
    result = cuda / "result.zip"
    if not 0 < transport["result_bytes"] == result.stat().st_size < RESULT_BYTES:
        raise ValueError("incorrect compact CUDA archive size")
    if sha256_file(result) != transport["result_sha256"] or set(transport["files"]) != set(OUTPUTS):
        raise ValueError("incorrect compact CUDA archive hash or members")
    with zipfile.ZipFile(result) as zipped:
        if sorted(zipped.namelist()) != sorted(OUTPUTS) or any(
            member.compress_type != zipfile.ZIP_LZMA for member in zipped.infolist()
        ):
            raise ValueError("non-canonical ALPHA-61 result encoding")
        for name in OUTPUTS:
            if hash_bytes(zipped.read(name)) != transport["files"][name]:
                raise ValueError(f"CUDA archive and extracted {name} disagree")
    return transport, gpu, canonical


def admit(market, inputs, cuda):
    transport, gpu, canonical = verified_files(cuda)
    binding = gpu["binding"]
    before_launch = read_json(inputs / "inputs.json")
    verify_source(binding, study=ALPHA61)
    if (
        not all(binding[key] == value for key, value in before_launch.items())
        or sha256_file(market) != binding["pack_sha256"]
        or sha256_file(inputs / "signals.npz") != binding["signals_sha256"]
        or sha256_file(inputs / "calendar.parquet") != binding["calendar_sha256"]
        or binding["sessions"] != 2012
        or set(binding["filings_sha256"]) != set(STOCKS)
        or any(not HASH.fullmatch(digest) for digest in binding["filings_sha256"].values())
    ):
        raise ValueError("CUDA evidence did not bind the prepared development packet")
    panel = load_panel(inputs / "panel.npz", binding["panel_sha256"], warmup=WARMUP)

    spec = transport["runtime_spec"]
    benchmark = gpu["warmup_benchmark"]
    params = benchmark["parameters"]
    util = gpu["training_utilization"]
    measured_sustained = bool(
        util["samples"] >= UTIL_MIN_SAMPLES
        and util["median_percent"] >= UTIL_MEDIAN
        and util["p10_percent"] >= UTIL_P10
        and benchmark["tensor_core_kernel_sample"]
    )
    registered = canonical["preregistration"]
    gpu_name = gpu["device"].replace("-", "").upper()
    if (
        gpu["schema"] != "bayn.research.alpha61.cuda.v1"
        or gpu["cuda"] is not True
        or not gpu["cuda_version"]
        or gpu["last_date"] != DEV_END
        or gpu["authority_state"] != "OBSERVE"
        or gpu["sealed_looks"] != 0
        or gpu["crypto_observations"] != 0
        or tuple(gpu["arms"]) != LABELS
        or tuple(gpu["seeds"]) != SEEDS
        or spec["variant"] != "VARIANT_GPU"
        or (spec["accelerator"], spec["shape"]) not in GPU_SPECS
        or not _matches_accelerator(spec["accelerator"], gpu_name.replace("BLACKWELL", "Blackwell"))
        or gpu["amp"] != ("torch.float16" if spec["accelerator"] == "T4" else "torch.bfloat16")
        or transport["poll_seconds"] != 60
        or not transport["worker_pid"] > 0
        or len(params) != len(LABELS)
        or any(not MIN_PARAMETERS <= p <= MAX_PARAMETERS for p in params)
        or len(gpu["steps_per_arm"]) != len(LABELS)
        or min(gpu["steps_per_arm"]) <= 0
        or gpu["max_memory_allocated"] <= 0
        or gpu["cuda_training_seconds"] > gpu["workload_seconds"]
        or not math.isclose(gpu["cuda_training_seconds"], sum(gpu["training_seconds_per_arm"]), abs_tol=1e-9)
        or benchmark["scheduling"] != "cuda-graph"
        or benchmark["bitwise_graph_reset_arms"] != len(LABELS)
        or gpu["frozen_inference_preflight_arms"] != len(LABELS)
        or util["meets_sustained_criterion"] != measured_sustained
        or gpu["bootstrap"]["draws"] != 20_000
        or gpu["selected"] not in LABELS
        or gpu["selected"] != registered["selected"]
        or canonical["alpha61"]["selected_by_preregistration"] != gpu["selection_qualified"]
        or canonical["experiment_id"] != EXPERIMENT
        or canonical["git_commit"] != binding["source_commit"]
        or canonical["max_date"] != DEV_END
        or canonical["eligible_to_request_sealed"] is not False
        or registered["strategy_sha256"] != binding["source_bundle_sha256"]
        or registered["cpcv_test_groups"] != 3
        or tuple(registered["cost_bps"]) != COSTS
        or tuple(registered["symbols"]) != STOCKS
        or set(registered["trial_path_sha256"]) != set(LABELS)
        or set(canonical["dev_gates"]) != GATES
        or not all(type(g) is bool for g in canonical["dev_gates"].values())
        or len(canonical["causality"]) != 23
        or set(gpu["ex_sector"]) != set(SECTOR_COLUMNS)
    ):
        raise ValueError("missing CUDA, canonical, or cleanup evidence for the registered ALPHA-61 study")
    return transport, gpu, canonical, panel


def read_phases(paths, panel, gpu, canonical):
    selected = LABELS.index(gpu["selected"])
    dates = panel.dates[WARMUP:]
    with np.load(paths, allow_pickle=False) as phases:
        checkpoint = verify_checkpoint(gpu, canonical, phases, len(panel.dates))
        pooled, selected_paths, turnover, train, test, fills = (
            phases[key]
            for key in ("pooled", "selected_phases_5bp", "turnover", "fold_train", "fold_test", "fold_min_fills")
        )
        if (
            not np.array_equal(phases["dates"], dates)
            or tuple(phases["labels"]) != LABELS
            or tuple(phases["costs"]) != COSTS
            or pooled.shape != (len(LABELS), len(COSTS), len(dates))
            or selected_paths.shape != (CADENCE, len(dates))
            or turnover.shape != (len(LABELS), len(COSTS))
            or train.shape != test.shape
            or train.shape != (2, 20, len(LABELS))
            or fills.shape != (20, len(LABELS), 2)
            or (fills < 0).any()
            or not all(a.dtype == np.dtype("float32") for a in (pooled, selected_paths, turnover, train, test))
            or not np.isfinite(pooled).all()
            or (pooled <= -1).any()
            or (turnover < 0).any()
            or not np.isfinite(turnover).all()
            or not np.isfinite(selected_paths).all()
            or not np.allclose(selected_paths.mean(0, dtype=float), pooled[selected, FIVE], rtol=1e-6, atol=1e-10)
        ):
            raise ValueError("invalid 10-phase, five-cost or 20-fold CUDA evidence")
        daily_turnover = phases["daily_turnover"] if "daily_turnover" in phases.files else None
        if daily_turnover is not None and (
            daily_turnover.shape != (len(LABELS), len(dates))
            or daily_turnover.dtype != np.dtype("float32")
            or (daily_turnover < 0).any()
            or not np.isfinite(daily_turnover).all()
        ):
            raise ValueError("invalid per-session daily_turnover CUDA evidence")
    return (
        checkpoint,
        pooled.astype(float),
        turnover.astype(float),
        None if daily_turnover is None else daily_turnover.astype(float),
        train,
        test,
        fills,
    )


def registered_alpha58(dates):
    prefix = "bayn-research-results/ALPHA-58"
    index = json.loads(read_object(f"{prefix}/{ALPHA58_INDEX}.artifact-index.json", ALPHA58_INDEX, 16_384))
    row = index["phases.npz"]
    digest = row["sha256"]
    key = f"{prefix}/{digest}.phases.npz"
    if (
        not HASH.fullmatch(digest)
        or row["uri"] != f"s3://agents-artifacts/{key}"
        or not 0 < row["bytes"] <= RESULT_BYTES
    ):
        raise ValueError("invalid ALPHA-58 phase evidence identity")
    raw = read_object(key, digest, row["bytes"])
    if len(raw) != row["bytes"]:
        raise ValueError("ALPHA-58 phase object size does not match the index")
    with np.load(io.BytesIO(raw), allow_pickle=False) as bundle:
        if (
            not np.array_equal(bundle["dates"], dates)
            or tuple(bundle["costs"]) != COSTS
            or tuple(bundle["arms"]) != ALPHA58_LABELS
        ):
            raise ValueError("ALPHA-58 comparison dates, costs or arms differ from the registered tape")
        _, primary, _ = read_alpha58_returns(bundle)
    if primary.shape != (len(COSTS), len(dates)) or not np.isfinite(primary).all() or (primary <= -1).any():
        raise ValueError("ALPHA-58 comparison does not contain five valid pooled paths")
    return primary[FIVE]


def shadow(panel, chosen, output, *, compare_alpha58=False):
    dates, base, shy = panel.dates[WARMUP:], panel.baseline[WARMUP:], panel.shy[WARMUP:, 3]
    carry = np.r_[0, shy[1:] / shy[:-1] - 1]
    alpha50 = panel.alpha50[WARMUP:]
    peer = (("ALPHA-50", alpha50),)
    modes = {"control": (None, ()), "alpha50": (None, peer), "alpha61": (chosen, ()), "paired": (chosen, peer)}
    if compare_alpha58:
        alpha58 = registered_alpha58(dates)
        both = (*peer, ("ALPHA-58", alpha58))
        modes |= {"alpha50-alpha58": (None, both), "three-sleeves": (chosen, both)}
    wealth = {
        label: int(
            run_shadow(
                output,
                f"matched-{label}",
                shadow_input(dates, base, carry, treatment, experiment=EXPERIMENT, additional=additional),
            )[-1]["closingWealthMicros"]
        )
        for label, (treatment, additional) in modes.items()
    }
    scale = 252 * 10_000 / len(dates)

    def lift(left, right):
        return math.log(wealth[left] / wealth[right]) * scale

    result = {
        "terminal_wealth_micros": {k: str(v) for k, v in wealth.items()},
        "alpha50_bp_year": lift("alpha50", "control"),
        "standalone_bp_year": lift("alpha61", "control"),
        "combined_bp_year": lift("paired", "control"),
        "incremental_over_alpha50_bp_year": lift("paired", "alpha50"),
    }
    if compare_alpha58:
        result["supplemental_alpha58"] = {
            "index_sha256": ALPHA58_INDEX,
            "rho_ALPHA58": pearson(chosen, alpha58),
            "alpha50_alpha58_bp_year": lift("alpha50-alpha58", "control"),
            "three_sleeves_bp_year": lift("three-sleeves", "control"),
            "incremental_over_alpha50_alpha58_bp_year": lift("three-sleeves", "alpha50-alpha58"),
        }
    return result


def evaluate(market, inputs, cuda, registry, output):
    transport, gpu, canonical, panel = admit(market, inputs, cuda)
    checkpoint_sha, paths, turnover, daily_turnover, train, test, fills = read_phases(
        cuda / "phases.npz", panel, gpu, canonical
    )
    selected = LABELS.index(gpu["selected"])
    surface = {
        arm: {str(bp): statistics(paths[i, c], turnover[i, c]) for c, bp in enumerate(COSTS)}
        for i, arm in enumerate(LABELS)
    }
    recomputed = phase_cpcv(train, test, paths, selected)
    for bp, row in recomputed.items():
        bound = gpu["phase_pooled_cpcv"][bp]
        if (
            row["pbo"] != bound["pbo"]
            or row["complete_folds"] != bound["complete_folds"]
            or row["positive_test_fraction"] != bound["positive_test_fraction"]
            or (row["dsr"] is None) != (bound["dsr"] is None)
            or (row["dsr"] is not None and not math.isclose(row["dsr"], bound["dsr"], abs_tol=1e-6))
        ):
            raise ValueError("compact arrays do not reproduce the signed phase-pooled CPCV metrics")

    primary = paths[selected, FIVE]
    formal = formal_replays(
        panel,
        paths[:, 0],
        primary,
        registry,
        output,
        gpu["binding"],
        study=ALPHA61,
        cohort_id=COHORT,
        member_ids=MEMBER_IDS,
        policy_parameters=[
            {
                "architecture": "attention",
                "track": "B",
                "holdingsSessions": CADENCE * TRANCHES,
                "rollingFitSessions": len(panel.dates) - FIRST_FIT,
                "refitEverySessions": REFIT,
                "varianceShareCapBps": 10_000,  # Schema requires a bound; no additional variance cap in ALPHA-61.
            }
            for _ in LABELS
        ],
        daily_turnover=daily_turnover,
    )
    allocation = shadow(panel, primary, output, compare_alpha58=True)
    for score in gpu["ex_sector"].values():
        if score["gates"] != _economic_gates(score):
            raise ValueError("ex-sector stress gate binding mismatch")
    rho50 = pearson(primary, panel.alpha50[WARMUP:])
    result = {
        "schema": "bayn.research.alpha61.formal.v1",
        "verdict": "NO_PROMOTION",
        "authority_state": "OBSERVE",
        "sealed_looks": 0,
        "experiment": EXPERIMENT,
        "source_commit": gpu["binding"]["source_commit"],
        "preregistration_sha256": gpu["binding"]["preregistration_sha256"],
        "canonical_sha256": sha256_file(cuda / "canonical.json"),
        "cuda_sha256": sha256_file(cuda / "gpu.json"),
        "checkpoint_sha256": checkpoint_sha,
        "selected": gpu["selected"],
        "selection_qualified": gpu["selection_qualified"],
        "canonical_gates": canonical["dev_gates"],
        "phase_pooled_cost_surface": surface,
        "phase_pooled_cpcv": recomputed,
        "rho_B0": pearson(primary, panel.baseline[WARMUP:, 0]),
        "rho_MacroV3": pearson(primary, panel.baseline[WARMUP:, 1]),
        "rho_ALPHA50": rho50,
        "alpha50_index_sha256": BASELINE_INDEX,
        "validated_fold_replays_per_arm": 20,
        "minimum_fills_per_fold_and_phase": int(fills.min()),
        "sector_stress": {
            "passes": [s for s, row in gpu["ex_sector"].items() if all(row["gates"].values())],
            "total": len(SECTOR_COLUMNS),
        },
        "source_prefix_checks_pass": all(
            f["prefix_sha256"][0] == f["prefix_sha256"][1] and f["suffix_changed"]
            for probe in gpu["source_probes"]
            for f in probe["fields"].values()
        ),
        "arm_c_abs_rho_alpha50_below_035": (
            (rho_c := pearson(paths[2, FIVE], panel.alpha50[WARMUP:])) is not None and abs(rho_c) < 0.35
        ),
        "training_duration_in_range": MIN_SECONDS <= gpu["cuda_training_seconds"] <= MAX_SECONDS,
        "download_under_minute": 0 < transport["download_seconds"] < 60,
        "training_utilization": gpu["training_utilization"],
        "tensor_core_kernel_sample": gpu["warmup_benchmark"]["tensor_core_kernel_sample"],
        "allocation": allocation,
        **formal,
    }
    write_json(output / "formal.json", result)
    return result


def publish(cuda, registry, formal, output):
    summary = read_json(formal / "formal.json")
    verified_files(cuda)
    if (
        summary["canonical_sha256"] != sha256_file(cuda / "canonical.json")
        or summary["cuda_sha256"] != sha256_file(cuda / "gpu.json")
        or summary["registry_sha256"] != sha256_file(registry / "registry.json")
    ):
        raise ValueError("cannot publish unbound ALPHA-61 results")
    canonical_uri = upload_receipt(cuda / "canonical.json", EXPERIMENT)
    files = {
        "result.zip": (cuda / "result.zip").read_bytes(),
        "transport.json": (cuda / "transport.json").read_bytes(),
        "formal.json": (formal / "formal.json").read_bytes(),
    }
    private = {
        role: {path.name: read_json(path) for path in sorted(folder.glob("*.json"))}
        for role, folder in (("registry", registry), ("formal", formal))
    }
    private["born_at"] = (registry / "born-at.txt").read_text().strip()
    files["formal-replays.json.gz"] = gzip.compress(canonical_bytes(private), mtime=0)
    result = {
        name: upload(raw, ARTIFACTS, name, "application/json" if name.endswith(".json") else "application/octet-stream")
        for name, raw in files.items()
    }
    result["canonical.json"] = {
        "uri": canonical_uri,
        "sha256": summary["canonical_sha256"],
        "bytes": (cuda / "canonical.json").stat().st_size,
    }
    result["artifact_index"] = upload(
        canonical_bytes(result), f"bayn-research-results/{EXPERIMENT}", "artifact-index.json", "application/json"
    )
    write_json(output, result)
    return result


def deliver(cuda, formal, published, git_source_commit):
    gpu, canonical = (read_json(cuda / name) for name in ("gpu.json", "canonical.json"))
    summary, artifacts = read_json(formal / "formal.json"), read_json(published)
    if (
        summary["canonical_sha256"] != artifacts["canonical.json"]["sha256"]
        or summary["canonical_sha256"] != sha256_file(cuda / "canonical.json")
        or summary["cuda_sha256"] != sha256_file(cuda / "gpu.json")
        or summary["source_commit"] != gpu["binding"]["source_commit"]
    ):
        raise ValueError("cannot write ledger without bound canonical, formal and published evidence")
    source = summary["source_commit"]
    if not re.fullmatch(r"[0-9a-f]{40}", git_source_commit):
        raise ValueError("expected a complete published Git commit hash")

    def tree(commit):
        return subprocess.check_output(["git", "show", "-s", "--format=%T", commit], cwd=ROOT, text=True).strip()

    if tree(git_source_commit) != tree(source):
        raise ValueError("published source tree differs from the executed Git source tree")
    selected, device = summary["selected"], gpu["device"]
    evidence = artifacts["artifact_index"]["uri"]
    count = sum(summary["canonical_gates"].values())
    pbo, dsr = canonical["dev_cpcv_pbo"], canonical["dev_dsr"]
    record = ExperimentRecord.from_dict(
        {
            "experiment_id": EXPERIMENT,
            "date": date.today().isoformat(),
            "git_commit": git_source_commit,
            "compute_target": f"Google Colab CUDA: {device}",
            "hypothesis": HYPOTHESIS,
            "universe": list(STOCKS),
            "dev_cpcv_pbo": pbo,
            "dev_dsr": dsr,
            "corr_vs_b0": canonical["rho_B0"],
            "corr_vs_macro_v3": canonical["rho_MacroV3"],
            "verdict": "NO_PROMOTION",
            "holdout_cost_surface": {
                "sealed_holdout": {"status": "untouched"},
                **{f"{bp}bp_dev": row for bp, row in canonical["cost_surface"].items()},
            },
            "artifact_sha256": summary["canonical_sha256"],
            "notes": (
                f"{count}/14 canonical gates; {selected}. OBSERVE, zero sealed looks. "
                f"Verified private index: {evidence.removeprefix('s3://')}"
            ),
        }
    )
    report = report_path(EXPERIMENT)
    receipt = receipt_path(EXPERIMENT)
    delta = ontology_delta_path(EXPERIMENT)
    if any(p.exists() for p in (report, receipt, delta)):
        raise ValueError("refusing to replace existing ALPHA-61 delivery files")
    text = report_text(gpu, canonical, summary, artifacts, source, git_source_commit)
    formatted = subprocess.check_output(
        ["bunx", "oxfmt", "--stdin-filepath", str(report)],
        input=text.encode(),
        cwd=ROOT.parents[2],
    ).decode()
    written = write_study_artifacts(EXPERIMENT, report_markdown=formatted, record_fields=record.to_dict())
    record = record_experiment(json.loads(written["ledger_line"]), ledger_path=DEFAULT_LEDGER_PATH)
    tree_url = f"https://github.com/proompteng/lab/blob/{git_source_commit}/services/bayn/research"
    note = (
        f"ALPHA-61 result: {count}/14 canonical gates on {device}; {selected}. OBSERVE, zero sealed looks. "
        "The shadow and recursive replays do not establish prospective promotion."
    )
    changes = build_knowledge_delta(
        experiment_id=EXPERIMENT,
        referenced_tables=["public.research_experiments"],
        verification_note=note,
        rules=[
            {
                "key": "alpha61-separate-pricing-from-control-labels",
                "searchTerm": "research_experiments",
                "description": "Keep realized characteristic-managed returns inside the reconstruction branch. "
                "Only the causal forecast branch feeds the policy. Report matched-date allocator lift after fees.",
                "sources": [
                    f"{tree_url}/experiments/studies/alpha61/preregistration.json",
                    f"{tree_url}/src/bayn_research/studies/alpha61/alpha61_ca5.py",
                ],
            }
        ],
        ledger_path=DEFAULT_LEDGER_PATH,
    )
    write_json(delta, changes)
    return {"verdict": record.verdict, "canonical_passed": count, "artifact_index": evidence}


def fmt(value, precision=6):
    return "undefined" if value is None else f"{value:+.{precision}f}"


def report_text(gpu, canonical, summary, artifacts, source, published):
    gates = summary["canonical_gates"]
    selected = summary["selected"]
    allocations = summary["allocation"]
    w = gpu["warmup_benchmark"]
    supplemental = allocations["supplemental_alpha58"]
    failed = ", ".join(f"`{k}`" for k, v in gates.items() if not v) or "none"
    lines = [
        "# ALPHA-61: Deep CA5 and four-tranche control",
        "",
        f"**NO_PROMOTION.** {sum(gates.values())}/14 canonical development gates passed. Selected: `{selected}`.",
        f"Preregistered selection qualified: **{summary['selection_qualified']}**. Failed canonical gates: {failed}.",
        "Authority remains `OBSERVE`. The run made zero sealed looks and contained no crypto observations.",
        "",
        "[Preregistration](preregistration.json) · [Receipt](receipt.json) · [Ontology proposal](ontology-delta.json)",
        "",
        "The review uses 138 stocks, 23 non-traded ETF conditioning series, original-period SEC Company Facts and "
        "the exact registered ALPHA-50 phase path. A realized-return branch is trained for reconstruction only. "
        "The policy sees the same-day characteristics and trailing data. It rolls four 10-session books and "
        "reprojects the average on the decision close. All refits end at least 20 sessions after the last label.",
        "",
        "## Phase-pooled development costs",
        "",
        "Each path is the mean of 10 independently executed next-open portfolios, not the mean of their Sharpes.",
        "",
        "| Arm | Fee | Sharpe | Volatility | Full traded NAV / year |",
        "| --- | ---: | ---: | ---: | ---: |",
    ]
    for arm, rows in summary["phase_pooled_cost_surface"].items():
        for bp in COSTS:
            stats = rows[str(bp)]
            lines.append(
                f"| `{arm}` | {bp} bp | {fmt(stats['sharpe'])} | {fmt(stats['annualVolatility'])} | "
                f"{fmt(stats['annual_turnover_traded_notional'])} |"
            )
    lines += [
        "",
        "## Disconfirmation",
        "",
        f"5 bp pooled correlations: B0 **{fmt(summary['rho_B0'])}**, Macro V3 "
        f"**{fmt(summary['rho_MacroV3'])}**, ALPHA-50 **{fmt(summary['rho_ALPHA50'])}**.",
        f"The canonical PBO was {fmt(canonical['dev_cpcv_pbo'])} and DSR was {fmt(canonical['dev_dsr'])}.",
        "",
        "| Cost | 20-fold pooled PBO | Pooled DSR | Positive folds |",
        "| --- | ---: | ---: | ---: |",
    ]
    for bp, row in summary["phase_pooled_cpcv"].items():
        lines.append(f"| {bp} bp | {fmt(row['pbo'])} | {fmt(row['dsr'])} | {row['positive_test_fraction']:.0%} |")
    lines += [
        "",
        f"The canonical price probes passed "
        f"{sum(probe['bitwise_equal_prefix'] for probe in canonical['causality'])}/23. "
        f"The original filing/macro/peer feature probes passed: **{summary['source_prefix_checks_pass']}**.",
        f"Canonical economic gates survived {len(summary['sector_stress']['passes'])}/11 sector removals.",
        f"Recursive discovery for the selected arm: `{summary['recursive'][selected].get('verdict', 'CLI_REJECTED')}`.",
        "Stationary bootstrap, all sector results and projection maxima are retained in the private GPU receipt.",
        "",
        "## Matched MetaAllocator shadow",
        "",
        "| Added sleeves | Annual log-growth lift vs B0 + Macro V3 |",
        "| --- | ---: |",
        f"| ALPHA-50 | {fmt(allocations['alpha50_bp_year'])} bp |",
        f"| ALPHA-61 | {fmt(allocations['standalone_bp_year'])} bp |",
        f"| ALPHA-50 + ALPHA-61 | {fmt(allocations['combined_bp_year'])} bp |",
        "",
        f"ALPHA-61 increment over ALPHA-50: **{fmt(allocations['incremental_over_alpha50_bp_year'])} bp/year**.",
        "",
        "The supplemental replay keeps the same 5% aggregate experimental cap when it includes ALPHA-58.",
        f"With ALPHA-50 and ALPHA-58 already present, ALPHA-61 adds "
        f"**{fmt(supplemental['incremental_over_alpha50_alpha58_bp_year'])} bp/year**. "
        f"The three sleeves' lift vs the control is {fmt(supplemental['three_sleeves_bp_year'])} bp/year.",
        "",
        "## Compute and private evidence",
        "",
        f"Google Colab `{gpu['device']}`, `{gpu['amp']}`: "
        f"{gpu['cuda_training_seconds']:.3f} s synchronized CUDA training.",
        f"Total worker: {gpu['workload_seconds']:.3f} s. Peak allocator memory: {gpu['max_memory_allocated']:,} bytes.",
        f"Parameter counts: {', '.join(f'{n:,}' for n in w['parameters'])}. "
        f"Calibrated seconds/update: {', '.join(f'{t:.5f}' for t in w['step_wall_seconds'])}.",
        f"GPU utilization: median {gpu['gpu_utilization_percent_median']}% "
        f"over {gpu['gpu_utilization_sample_count']} samples; mixed-precision kernels sampled: "
        f"{len(w['tensor_core_kernel_sample'])}. The utilization sample measures the GPU as a whole.",
        f"Execution SHA: `{source}`. Published source SHA: `{published}` (same Git tree).",
        f"Checkpoint summary SHA-256: `{summary['checkpoint_sha256']}`.",
        "",
        f"- [Canonical evaluation]({artifacts['canonical.json']['uri']})",
        f"- [LZMA result archive]({artifacts['result.zip']['uri']})",
        f"- [Private artifact index]({artifacts['artifact_index']['uri']})",
        "",
        "Every uploaded object passed SHA-256 readback. Owned Colab session and runtime cleanup was verified.",
        "",
        "## Reproduce",
        "",
        "From `services/bayn` with the approved credentials:",
        "",
        "```sh",
        "umask 077",
        "export PYTHONPATH=research/src OPENBLAS_NUM_THREADS=2 OMP_NUM_THREADS=2",
        "W=$(mktemp -d)",
        'bun --no-install research/scripts/alpha14-inputs.ts alpha54 "$W/market.json.gz"',
        'python3 -m bayn_research.experiments.run_alpha57 fetch-facts "$W/facts"',
        'python3 -m bayn_research.studies.alpha61.alpha61_run prepare "$W/market.json.gz" "$W/facts" "$W/inputs"',
        'formal() { python3 -m bayn_research.studies.alpha61.alpha61_formal "$@"; }',
        'formal register "$W/registry"',
        'python3 -m bayn_research.studies.alpha61.alpha61_run gpu "$W/inputs" "$W/cuda"',
        'formal evaluate "$W/market.json.gz" "$W/inputs" "$W/cuda" "$W/registry" "$W/formal"',
        'formal publish "$W/cuda" "$W/registry" "$W/formal" "$W/artifacts.json"',
        "```",
        "",
    ]
    return "\n".join(lines)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    sub = parser.add_subparsers(dest="command", required=True)
    commands = {
        "register": (("registry",), partial(register, cohort_id=COHORT, member_ids=MEMBER_IDS)),
        "evaluate": (("market", "inputs", "cuda", "registry", "output"), evaluate),
        "publish": (("cuda", "registry", "formal", "output"), publish),
        "deliver": (("cuda", "formal", "published", "git_source_commit"), deliver),
    }
    for name, (fields, _) in commands.items():
        child = sub.add_parser(name)
        for field in fields:
            child.add_argument(field, type=str if field == "git_source_commit" else Path)
    args = parser.parse_args()
    fields, call = commands[args.command]
    result = call(*(getattr(args, field) for field in fields))
    if result is not None:
        print(json.dumps(result, indent=2, allow_nan=False))


if __name__ == "__main__":
    main()
