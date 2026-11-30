"""Verify the ALPHA-60 CUDA record, score the unchanged formal CLIs, and publish it."""

import argparse
import json
import math
import re
from functools import partial
from pathlib import Path

import numpy as np

from bayn_research.data.alpha34_equities import DEV_END, STOCKS
from bayn_research.experiments.alpha33_publish import upload
from bayn_research.experiments.alpha42_eval import write_json
from bayn_research.experiments.alpha42_formal import _matches_accelerator, register, shadow_input
from bayn_research.experiments.alpha44_formal import (
    formal_replays,
    read_json,
    run_shadow,
    verify_bootstrap,
    verify_source,
)
from bayn_research.experiments.alpha44_formal import (
    publish as publish_artifacts,
)
from bayn_research.experiments.alpha50_formal import cpcv_cost, verify_primary_surfaces
from bayn_research.experiments.alpha54_formal import pearson, registered_alpha50_surface
from bayn_research.experiments.alpha55_protocol import AUDIT_LIMITS
from bayn_research.experiments.alpha60_inputs import load_study
from bayn_research.experiments.alpha60_protocol import (
    ALPHA50_INDEX,
    ARMS,
    CADENCE,
    COHORT,
    COSTS,
    CUDA_SCHEMA,
    EMBARGO,
    EPOCH_MAX,
    EPOCH_MIN,
    EXPERIMENT,
    FIT_DECISIONS,
    FOLD_FEES,
    GROUPS,
    HYPOTHESIS,
    LABELS,
    LEASE_MINUTES,
    MEMBER_IDS,
    MIN_TRAINING_SECONDS,
    MODELS,
    NEUTRALITY_TOL,
    PHASES,
    POLL_SECONDS,
    PRIMARY,
    PRIMARY_INDEX,
    PURGE,
    REFIT,
    REPORT_COSTS,
    RESULT_BYTES,
    SAFETY_MINUTES,
    SEEDS,
    TEST_GROUPS,
    WARMUP,
    WORKER_SECONDS,
)
from bayn_research.experiments.layout import EXPERIMENTS_DIR, ontology_delta_path, receipt_path, report_path
from bayn_research.experiments.ledger import ExperimentRecord, load_ledger, record_experiment
from bayn_research.experiments.ontology_bridge import build_knowledge_delta
from bayn_research.experiments.run_alpha60 import ALPHA60
from bayn_research.models.alpha42_features import WARMUP as ALPHA50_WARMUP
from bayn_research.playground.colab_runner import AUTO_ACCELERATORS, AUTO_SHAPES, CHUNK_BYTES
from bayn_research.playground.dev_pack import sha256_file
from bayn_research.validation.cpcv import deflated_sharpe_ratio, generate_cpcv_splits
from bayn_research.validation.portfolio import performance

FIVE = COSTS.index(5)
PREFIX = f"bayn-research-results/{EXPERIMENT}"
REPORT = report_path(EXPERIMENT)
RECEIPT = receipt_path(EXPERIMENT)
DELTA = ontology_delta_path(EXPERIMENT)
LEDGER = EXPERIMENTS_DIR / "ledger.jsonl"
SHA256 = re.compile(r"[0-9a-f]{64}")


def verify_admission(market, inputs, cuda):
    transport, gpu, canonical = (read_json(cuda / name) for name in ("transport.json", "gpu.json", "canonical.json"))
    spec, binding, registration = transport["runtime_spec"], gpu["binding"], canonical["preregistration"]
    result = cuda / "result.zip"
    if (
        transport["lease_minutes"] != LEASE_MINUTES
        or transport["chunk_bytes"] != CHUNK_BYTES
        or transport["poll_seconds"] != POLL_SECONDS
        or transport["lease_seconds_left_after_readback"] < SAFETY_MINUTES * 60
        or not 0 < gpu["workload_seconds"] <= transport["worker_budget_seconds"] <= WORKER_SECONDS
        or transport["runtimes_after_cleanup"] != []
        or transport["result_bytes"] != result.stat().st_size
        or not 0 < transport["result_bytes"] <= RESULT_BYTES
        or transport["result_sha256"] != sha256_file(result)
        or set(transport["files"]) != set(ALPHA60.outputs)
        or any(sha256_file(cuda / name) != digest for name, digest in transport["files"].items())
        or spec["variant"] != "VARIANT_GPU"
        or spec["shape"] not in AUTO_SHAPES
        or spec["accelerator"] not in AUTO_ACCELERATORS
        or not _matches_accelerator(spec["accelerator"], gpu["device"])
        or not gpu["cuda"]
        or gpu["schema"] != CUDA_SCHEMA
        or gpu["primary"] != PRIMARY
        or gpu["arms"] != list(LABELS)
        or gpu["phases"] != list(PHASES)
        or gpu["seeds"] != list(SEEDS)
        or gpu["precision"] != ("torch.float16" if spec["accelerator"] == "T4" else "torch.bfloat16")
        or gpu["authority_state"] != "OBSERVE"
        or gpu["sealed_looks"] != 0
        or gpu["crypto_observations"] != 0
        or gpu["canonical_sha256"] != transport["files"]["canonical.json"]
        or set(gpu["replay_parity_max"]) != {"returns", "turnover", "short_borrow"}
        or any(not 0 <= error <= 1e-12 for error in gpu["replay_parity_max"].values())
        or canonical["experiment_id"] != EXPERIMENT
        or canonical["hypothesis"] != HYPOTHESIS
        or canonical["git_commit"] != binding["source_commit"]
        or canonical["universe"] != list(STOCKS)
        or canonical["pack_kind"] != "archive"
        or canonical["max_date"] != DEV_END
        or registration["selected"] != PRIMARY
        or registration["phase_period"] != CADENCE
        or registration["cpcv_groups"] != GROUPS
        or registration["cpcv_test_groups"] != TEST_GROUPS
        or registration["purge_sessions"] != PURGE
        or registration["embargo_sessions"] != EMBARGO
        or registration.get("missing_quote_policy") != "defer the whole rebalance to the next fully quoted open"
        or registration["cost_bps"] != list(COSTS)
        or set(registration["trial_path_sha256"]) != set(LABELS)
        or len(canonical["dev_gates"]) != 14
    ):
        raise ValueError("CUDA transport, canonical replay or dev-only evidence did not match the ALPHA-60 protocol")
    verify_source(binding, study=ALPHA60)
    if (
        sha256_file(market) != binding["pack_sha256"]
        or sha256_file(inputs / "calendar.parquet") != binding["calendar_sha256"]
        or any(binding.get(key) != value for key, value in read_json(inputs / "inputs.json").items())
    ):
        raise ValueError("ALPHA-60 study does not bind the admitted market and original-vintage inputs")
    panel, _ = load_study(inputs, binding)
    return transport, gpu, canonical, panel


def verify_fits(gpu, sessions):
    splits = generate_cpcv_splits(sessions, GROUPS, TEST_GROUPS, PURGE, EMBARGO)
    for split, row in zip(splits, gpu["folds"], strict=True):
        if row["split"] != split.split_id or row["test_groups"] != list(split.test_groups):
            raise ValueError("missing or misordered ALPHA-60 purged split")
        if row["min_test_fills"] < 0 or row["min_train_fills"] < 0:
            raise ValueError("invalid ALPHA-60 native fill counts")
        verify_bootstrap(row["bootstrap"], len(split.test_indices))
    if gpu["complete_folds"] != all(row["complete"] for row in gpu["folds"]):
        raise ValueError("inconsistent ALPHA-60 native phase coverage")
    verify_bootstrap(gpu["bootstrap"], sessions)
    if (
        [row["model"] for row in gpu["calibration"]] != list(MODELS)
        or not 1_000_000 <= gpu["calibration"][MODELS.index("st_full")]["parameters"] <= 2_000_000
        or not EPOCH_MIN <= gpu["epochs"] <= EPOCH_MAX
    ):
        raise ValueError("ALPHA-60 model size or epochs disagree with the registration")
    fits_per_path = len(SEEDS) * len(MODELS)
    # Each epoch consumes one minibatch per logical fit even when a causal prefix shares its checkpoint.
    expected_steps = fits_per_path * gpu["epochs"]
    telemetry = []
    for row in (gpu, *gpu["folds"]):
        fit = row["fitting"]
        if (
            fit["fit_count"] != fits_per_path
            or fit["epochs_per_seed_model"] != gpu["epochs"]
            or not SHA256.fullmatch(fit["checkpoint_sha256"])
            or fit["training_steps"] != expected_steps
            or not 0 < fit["training_cuda_seconds"] <= gpu["workload_seconds"]
            or len(fit["training_review_counts"]) != math.ceil(sessions / REFIT)
            or not all(2 <= count <= FIT_DECISIONS for count in fit["training_review_counts"])
            or any(not 0 <= row["constraints"][k] <= limit for k, limit in AUDIT_LIMITS.items())
            or not 0 <= row["constraints"]["max_macro_beta_error"] <= NEUTRALITY_TOL
            or not 0 <= row["constraints"]["max_feasible_gross_error"] <= 1e-12
        ):
            raise ValueError("ALPHA-60 model fits, risk constraints or telemetry do not match the registration")
        telemetry.extend(fit["telemetry"])
    if not telemetry or any(
        not 0 <= sample["gpu_util_pct"] <= 100 or not 0 < sample["vram_mib"] <= sample["vram_total_mib"]
        for sample in telemetry
    ):
        raise ValueError("invalid live GPU telemetry")
    fits = [row["fitting"] for row in (gpu, *gpu["folds"])]
    fields = ("training_cuda_seconds", "causality_fit_cuda_seconds")
    elapsed = {key: sum(row[key] for row in fits) for key in fields}
    if (
        any(not math.isclose(value, gpu[key], abs_tol=1e-9) for key, value in elapsed.items())
        or not 0 < sum(elapsed.values()) <= gpu["workload_seconds"]
    ):
        raise ValueError("fit timings do not reconcile with the detached CUDA worker")
    return {
        "fits": sum(row["fit_count"] for row in fits),
        **elapsed,
        "telemetry_samples": len(telemetry),
        "mean_gpu_util_pct": float(np.mean([p["gpu_util_pct"] for p in telemetry])),
        "peak_vram_mib": max(p["vram_mib"] for p in telemetry),
    }


def count_causality(gpu, canonical):
    expected = [None] * 3 + list(range(20))
    if [r.get("fold") for r in canonical["causality"]] != expected:
        raise ValueError("canonical causality must cover all three full and 20 fold pivots")
    counts = {"canonical": sum(r["bitwise_equal_prefix"] for r in canonical["causality"])}
    for name in ("price_etf", "filing"):
        rows = [row for row in gpu["causality"] if row["name"] == name]
        if [row["fold"] for row in rows] != expected:
            raise ValueError(f"missing ALPHA-60 {name} probes")
        counts[name] = sum(
            row["bitwise_prefix"]
            and len(digests := row["prefix_sha256"]) == 2
            and digests[0] == digests[1]
            and bool(SHA256.fullmatch(digests[0]))
            and row["native_paths_changed"] > 0
            and (name != "filing" or row["price_only_unchanged"])
            for row in rows
        )
    return counts


def verify_paths(paths, dates, gpu, canonical):
    from bayn_research.experiments.alpha60_worker import read_returns

    paths_data = read_returns(paths)
    primary, phase_zero, family, others = (
        paths_data[key] for key in ("primary_pooled", "primary_phase_zero", "family_zero", "arm_net_5_10")
    )
    n = len(dates)
    if (
        not np.array_equal(paths["dates"], dates)
        or paths["labels"].tolist() != list(LABELS)
        or paths["costs"].tolist() != list(COSTS)
        or paths["arm_daily_costs"].tolist() != list(REPORT_COSTS)
        or primary.shape != (len(COSTS), n)
        or phase_zero.shape != primary.shape
        or family.shape != (len(LABELS), n)
        or others.shape != (len(LABELS) - 1, len(FOLD_FEES), n)
        or any(not np.isfinite(arr).all() or (arr <= -1).any() for arr in paths_data.values())
        or family[PRIMARY_INDEX].tobytes() != primary[0].tobytes()
    ):
        raise ValueError("invalid compact ALPHA-60 development returns")
    verify_primary_surfaces(phase_zero, primary, canonical)
    phase_sharpe, fills, turnover = (paths[f"phase_full_{key}"] for key in ("sharpe", "fills", "turnover"))
    if (
        any(arr.shape != (len(LABELS), CADENCE, len(COSTS)) for arr in (phase_sharpe, fills, turnover))
        or (fills < 0).any()
        or not np.isfinite(turnover).all()
        or (turnover < 0).any()
    ):
        raise ValueError("malformed ALPHA-60 native phase summaries")
    train, test = paths["train_sharpe"], paths["test_sharpe"]
    if train.shape != (20, len(FOLD_FEES), len(LABELS)) or test.shape != train.shape:
        raise ValueError("malformed ALPHA-60 pooled split Sharpe matrices")
    metrics = gpu["phase_pooled_development"]
    if set(metrics) != set(LABELS) or any(set(row) != set(map(str, COSTS)) for row in metrics.values()):
        raise ValueError("CUDA output skipped an ALPHA-60 arm or fee")
    for fee, path in zip(COSTS, primary, strict=True):
        observed, replayed = metrics[PRIMARY][str(fee)], performance(path, 252)
        if set(observed) != set(replayed) or any(
            other != value and (other is None or value is None or not math.isclose(other, value, abs_tol=1e-12))
            for key, value in replayed.items()
            for other in [observed[key]]
        ):
            raise ValueError(f"primary daily returns disagree with the reported {fee} bp pooled performance")
    cpcv = {}
    for i, bp in enumerate(FOLD_FEES):
        cpcv[str(bp)] = cpcv_cost(train[:, i], test[:, i], labels=LABELS, primary=PRIMARY_INDEX)
        sharpes = np.array([metrics[label][str(bp)]["sharpe"] for label in LABELS], dtype=float)
        deviation = float(sharpes.std(ddof=1) / math.sqrt(252)) if np.isfinite(sharpes).all() else 0.0
        cpcv[str(bp)]["dsr"], _ = deflated_sharpe_ratio(primary[COSTS.index(bp)], len(LABELS), deviation)
        for j, label in enumerate(label for label in LABELS if label != PRIMARY):
            expected = performance(others[j, i].astype(np.float64), 252)["sharpe"]
            actual = metrics[label][str(bp)]["sharpe"]
            if actual != expected and (
                actual is None or expected is None or not math.isclose(actual, expected, abs_tol=1e-7)
            ):
                raise ValueError(f"{label} daily return path disagrees with its {bp} bp pooled Sharpe")
    distinct = np.unique(np.concatenate((others[:, 0], primary[FIVE][None].astype(np.float32)), axis=0), axis=0).shape[
        0
    ]
    return (
        primary,
        family,
        cpcv,
        turnout_summary(turnover),
        {
            "distinct_pooled_paths": distinct == len(LABELS),
            "all_review_native_paths_active": bool(np.isfinite(phase_sharpe).all() and (fills > 0).all()),
        },
    )


def turnout_summary(turnover):
    return dict(zip(LABELS, turnover[:, :, FIVE].mean(axis=1).tolist(), strict=True))


def matched_shadow(panel, primary, output):
    dates, basis = panel.dates[ALPHA50_WARMUP:], panel.baseline[ALPHA50_WARMUP:]
    shy = panel.shy[ALPHA50_WARMUP:, 3]
    carry = np.r_[0, shy[1:] / shy[:-1] - 1]
    peer, _, evidence = registered_alpha50_surface(dates)
    current = primary[:, ALPHA50_WARMUP - WARMUP :]
    overlay = (("ALPHA-50", peer[FIVE]),)
    terminal = {}
    scenarios = {
        "matched-control": (None, ()),
        "matched-alpha50": (None, overlay),
        "matched-alpha60": (current[FIVE], ()),
        "matched-joint": (current[FIVE], overlay),
    }
    for key, (candidate, additional) in scenarios.items():
        replay = shadow_input(dates, basis, carry, candidate, experiment=EXPERIMENT, additional=additional)
        terminal[key] = int(run_shadow(output, key, replay)[-1]["closingWealthMicros"])
    control, alpha50, alpha60, joint = terminal.values()
    factor = 252 * 10_000 / len(dates)
    return {
        "dates": dates[[0, -1]].tolist(),
        "sessions": len(dates),
        "alpha50_index": ALPHA50_INDEX,
        "alpha50_returns": evidence,
        "rho_alpha50_5bp": pearson(current[FIVE], peer[FIVE]),
        "alpha50_cost_surface": {str(bp): performance(v, 252) for bp, v in zip(COSTS, peer, strict=True)},
        "alpha60_cost_surface": {str(bp): performance(v, 252) for bp, v in zip(COSTS, current, strict=True)},
        "terminal_wealth_micros": {key: str(value) for key, value in terminal.items()},
        "alpha50_vs_control_bp": math.log(alpha50 / control) * factor,
        "alpha60_vs_control_bp": math.log(alpha60 / control) * factor,
        "joint_vs_control_bp": math.log(joint / control) * factor,
        "incremental_over_alpha50_bp": math.log(joint / alpha50) * factor,
    }


def evaluate(market, inputs, cuda, registry, output):
    transport, gpu, canonical, panel = verify_admission(market, inputs, cuda)
    dates = panel.dates[WARMUP:]
    compute = verify_fits(gpu, len(dates))
    causality = count_causality(gpu, canonical)
    with np.load(cuda / "phases.npz", allow_pickle=False) as paths:
        primary, family, cpcv, turnover, coverage = verify_paths(paths, dates, gpu, canonical)
    metrics = gpu["phase_pooled_development"]
    formal = formal_replays(
        panel,
        family,
        primary[FIVE],
        registry,
        output,
        gpu["binding"],
        study=ALPHA60,
        cohort_id=COHORT,
        member_ids=MEMBER_IDS,
        policy_parameters=[
            {
                "architecture": "attention",
                "track": "B",
                "holdingsSessions": CADENCE * depth,
                "rollingFitSessions": CADENCE * FIT_DECISIONS,
                "refitEverySessions": REFIT,
                "varianceShareCapBps": 1000,
            }
            for _, depth in ARMS
        ],
    )
    comparison = matched_shadow(panel, primary, output)
    rho_b0, rho_macro = (pearson(primary[FIVE], panel.baseline[WARMUP:, col]) for col in (0, 1))
    realized_vol = float(primary[FIVE].std(ddof=1) * math.sqrt(252))
    gates = canonical["dev_gates"]
    rho50 = comparison["rho_alpha50_5bp"]
    standout = (
        all(gates.values())
        and realized_vol >= 0.045
        and realized_vol <= 0.060
        and all(
            (sr := metrics[PRIMARY][str(bp)]["sharpe"]) is not None and sr >= threshold
            for bp, threshold in zip(FOLD_FEES, (1.65, 1.55), strict=True)
        )
        and formal["shadow"]["annualized_marginal_log_growth_bp"] >= 15
    )
    complement = rho50 is not None and abs(rho50) < 0.65 and comparison["incremental_over_alpha50_bp"] > 0
    result = {
        "schema": "bayn.research.alpha60.formal.v1",
        "date": canonical["date"],
        "source_commit": gpu["binding"]["source_commit"],
        "canonical_sha256": gpu["canonical_sha256"],
        "authority_state": "OBSERVE",
        "sealed_looks": 0,
        "verdict": "NO_PROMOTION",
        "review": dates[[0, -1]].tolist(),
        "review_sessions": len(dates),
        "gpu": compute
        | {
            "device": gpu["device"],
            "shape": transport["runtime_spec"]["shape"],
            "precision": gpu["precision"],
            "cuda": gpu["cuda"],
            "torch": gpu["torch"],
            "parameters": gpu["calibration"][MODELS.index("st_full")]["parameters"],
            "epochs": gpu["epochs"],
            "seconds": gpu["workload_seconds"],
            "result_bytes": transport["result_bytes"],
            "download_seconds": transport["download_seconds"],
            "lease_seconds_left_after_readback": transport["lease_seconds_left_after_readback"],
        },
        "causality": causality,
        "constraints": gpu["constraints"],
        "phase_pooled_cpcv": cpcv,
        "phase_pooled_development": metrics,
        "phase_pooled_turnover_5bp": turnover,
        "rho_b0": rho_b0,
        "rho_macro_v3": rho_macro,
        "realized_vol_5bp": realized_vol,
        "canonical_gates": gates,
        "canonical_stress": canonical["stress"],
        "bootstrap": gpu["bootstrap"],
        "alpha50_comparison": comparison,
        "study_checks": coverage
        | {
            "all_native_cpcv_paths_active": gpu["complete_folds"],
            "all_causal_prefixes_bitwise": all(count == 23 for count in causality.values()),
            "training_seconds_900_to_2400": MIN_TRAINING_SECONDS <= compute["training_cuda_seconds"] <= 2400,
            "readback_under_60_seconds": transport["download_seconds"] < 60,
            "met_standalone_hypothesis": standout,
            "met_complement_hypothesis": complement,
        },
        **formal,
    }
    write_json(output / "formal.json", result)
    return result


def publish(inputs, cuda, registry, formal, worker_log, output):
    artifacts = publish_artifacts(cuda, registry, formal, output, study=ALPHA60)
    transport = read_json(cuda / "transport.json")
    if not 0 < worker_log.stat().st_size <= 1024 * 1024:
        raise ValueError("missing or oversized detached run trace")
    additional = {
        "progress.log": (worker_log, "text/plain"),
        "result.zip": (cuda / "result.zip", "application/zip"),
        "inputs.json": (inputs / "inputs.json", "application/json"),
    }
    if sha256_file(cuda / "result.zip") != transport["result_sha256"]:
        raise ValueError("cannot publish an unbound CUDA result ZIP")
    for name, (path, media) in additional.items():
        artifacts[name] = upload(path.read_bytes(), PREFIX, name, media)
    write_json(output, artifacts)
    index = upload(output.read_bytes(), PREFIX, "artifact-index.json", "application/json")
    write_json(output, {"artifact_index": index, "artifacts": artifacts})
    return index


def append_review_receipts(formal, index):
    result, index = read_json(formal / "formal.json"), read_json(index)["artifact_index"]
    if (
        not REPORT.is_file()
        or not SHA256.fullmatch(index["sha256"])
        or index["uri"] != f"s3://agents-artifacts/{PREFIX}/{index['sha256']}.artifact-index.json"
    ):
        raise ValueError("write and format the readback-backed Markdown report before binding it")
    costs, cpcv = result["phase_pooled_development"][PRIMARY], result["phase_pooled_cpcv"]
    gpu, peer = result["gpu"], result["alpha50_comparison"]
    gates, causal = result["canonical_gates"], result["causality"]

    def fmt(value, places):
        return "undefined" if value is None else f"{value:+.{places}f}"

    notes = (
        f"{PRIMARY}: pooled Sharpe {fmt(costs['5']['sharpe'], 4)}/{fmt(costs['10']['sharpe'], 4)} at 5/10 bp; "
        f"{sum(gates.values())}/{len(gates)} canonical gates; rho_ALPHA50 {fmt(peer['rho_alpha50_5bp'], 6)}; "
        f"4-sleeve incremental shadow {peer['incremental_over_alpha50_bp']:+.6f} bp/year. "
        "OBSERVE; no sealed looks. artifact_sha256 binds the checked-in Markdown report."
    )
    row = ExperimentRecord(
        experiment_id=EXPERIMENT,
        date=result["date"],
        git_commit=result["source_commit"],
        compute_target=f"Google Colab CUDA ({gpu['device']}, {gpu['shape']})",
        hypothesis=HYPOTHESIS,
        universe=STOCKS,
        dev_cpcv_pbo=cpcv["5"]["pbo"],
        dev_dsr=cpcv["5"]["dsr"],
        holdout_cost_surface={"sealed_holdout": {"looks_consumed": 0, "status": "untouched"}},
        corr_vs_b0=result["rho_b0"],
        corr_vs_macro_v3=result["rho_macro_v3"],
        verdict="NO_PROMOTION",
        notes=notes,
        artifact_sha256=sha256_file(REPORT),
    )
    existing = next((r for r in load_ledger(LEDGER) if r.experiment_id == EXPERIMENT), None)
    if existing is None:
        # Binding the Git artifacts must not also write through an ambient database URL.
        record_experiment(row, ledger_path=LEDGER, database_url="")
    elif existing != row:
        raise ValueError("existing ALPHA-60 ledger row is bound to different evidence")
    write_json(RECEIPT, row.to_dict())
    source = f"https://github.com/proompteng/lab/blob/{row.git_commit}/services/bayn/research/"
    delta = build_knowledge_delta(
        EXPERIMENT,
        notes,
        ledger_path=LEDGER,
        rules=[
            {
                "key": "alpha60-graph-windows-and-training-maturity",
                "description": (
                    f"The ALPHA-60 fit admits a training example only when all sessions in [t-59,t+10] "
                    f"are in the fit mask and the last close has matured. Observed canonical / price-ETF / "
                    f"filing bitwise probe counts: {causal['canonical']}/{causal['price_etf']}/"
                    f"{causal['filing']} of 23 each."
                ),
                "searchTerm": "research_experiments",
                "sources": [
                    source + "src/bayn_research/experiments/alpha60_protocol.py",
                    source + "src/bayn_research/experiments/alpha60_training.py",
                ],
            },
            {
                "key": "alpha60-match-dates-and-allocator-control",
                "description": (
                    f"The ALPHA-60 study matched ALPHA-50 on the registered 5 bp calendar. Incremental annual shadow "
                    "log growth over B0 plus Macro V3 plus ALPHA-50 was "
                    f"{peer['incremental_over_alpha50_bp']:+.6f} bp. "
                    "This development replay grants no execution authority."
                ),
                "searchTerm": "research_experiments",
                "sources": [source + "src/bayn_research/experiments/alpha60_protocol.py"],
            },
        ],
    )
    write_json(DELTA, delta)
    return notes


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    sub = parser.add_subparsers(dest="command", required=True)
    commands = {
        "register": (("registry",), partial(register, cohort_id=COHORT, member_ids=MEMBER_IDS)),
        "evaluate": (("market", "inputs", "cuda", "registry", "output"), evaluate),
        "publish": (("inputs", "cuda", "registry", "formal", "worker_log", "output"), publish),
        "bind-review": (("formal", "index"), append_review_receipts),
    }
    for name, (fields, _) in commands.items():
        command = sub.add_parser(name)
        for field in fields:
            command.add_argument(field, type=lambda path: Path(path).resolve())
    args = parser.parse_args()
    fields, run = commands[args.command]
    result = run(*(getattr(args, field) for field in fields))
    if result is not None:
        print(json.dumps(result, indent=2, allow_nan=False))


if __name__ == "__main__":
    main()
