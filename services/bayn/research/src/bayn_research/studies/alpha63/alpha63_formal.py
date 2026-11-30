"""Verify Colab evidence, run registered development replays, and publish private artifact hashes."""

import argparse
import gzip
import hashlib
import io
import json
import math
import re
import zipfile
from itertools import pairwise
from pathlib import Path

import numpy as np

from bayn_research.data.alpha34_equities import DEV_END, SECTOR_COLUMNS, STOCKS
from bayn_research.experiments.alpha33_publish import upload
from bayn_research.experiments.alpha42_eval import write_json
from bayn_research.experiments.alpha42_formal import _matches_accelerator, shadow_input
from bayn_research.experiments.alpha44_formal import (
    formal_replays,
    read_json,
    run_shadow,
)
from bayn_research.experiments.alpha44_formal import publish as publish_artifacts
from bayn_research.experiments.alpha54_formal import read_object, registered_alpha50
from bayn_research.experiments.alpha58_formal import registered_shadow
from bayn_research.experiments.alpha58_protocol import read_returns
from bayn_research.experiments.run_alpha44 import SRC
from bayn_research.experiments.study_harness import (
    evaluate_canonical_gates,
    verify_colab_transport,
    verify_cuda_invariants,
)
from bayn_research.playground.colab_runner import AUTO_ACCELERATORS, AUTO_SHAPES, CHUNK_BYTES
from bayn_research.playground.context import PROMOTION_GATES
from bayn_research.playground.dev_pack import sha256_file
from bayn_research.playground.evaluate import ANTI_OVERFIT, FOLD_COSTS
from bayn_research.studies.alpha63.alpha63_inputs import ETFS, SHY, load_market
from bayn_research.studies.alpha63.alpha63_protocol import (
    AUDIT_LIMITS,
    CADENCE,
    COHORT,
    COSTS,
    CUDA_SCHEMA,
    EMBARGO,
    EXECUTION_PLAN,
    EXPERIMENT,
    GATE_NAMES,
    HYPOTHESIS,
    LABELS,
    MARKET_SHA256,
    MAX_RESULT_BYTES,
    MAX_SECONDS,
    MEMBER_IDS,
    MIN_SECONDS,
    PEER58_INDEX,
    PRIMARY,
    PURGE,
    REFIT_SESSIONS,
    SEEDS,
    TARGET_SECONDS,
    WARMUP,
)
from bayn_research.studies.alpha63.alpha63_run import STUDY
from bayn_research.studies.alpha63.alpha63_tensor_activity import sustained_tensor_seconds
from bayn_research.validation.cpcv import compute_pbo, deflated_sharpe_ratio, generate_cpcv_splits
from bayn_research.validation.portfolio import performance

EXPERIMENT_PREFIX = "bayn-research-experiments/alpha63"
RESULT_PREFIX = f"bayn-research-results/{EXPERIMENT}"
SHA256 = re.compile(r"[a-f0-9]{64}")
PI, FEE, ZERO_FEE = LABELS.index(PRIMARY), COSTS.index(5), COSTS.index(0)


def verify_archive(cuda, proof):
    path = cuda / "result.zip"
    if (
        proof["chunk_bytes"] != CHUNK_BYTES
        or proof["lease_minutes"] != 60
        or proof["poll_seconds"] != 60
        or proof["runtimes_after_cleanup"] != []
        or not 0 <= proof["download_seconds"] < 60
        or not 0 < proof["result_bytes"] == path.stat().st_size < MAX_RESULT_BYTES
        or sha256_file(path) != proof["result_sha256"]
        or set(proof["files"]) != set(STUDY.outputs)
    ):
        raise ValueError("ALPHA-63 transport, compact archive or owned teardown is unbound")
    with zipfile.ZipFile(path) as archive:
        if (
            sorted(archive.namelist()) != sorted(STUDY.outputs)
            or sum(x.file_size for x in archive.infolist()) > 4 * 1024**2
            or any(x.compress_type != zipfile.ZIP_LZMA for x in archive.infolist())
            or any(
                sha256_file(cuda / name) != digest or hashlib.sha256(archive.read(name)).hexdigest() != digest
                for name, digest in proof["files"].items()
            )
        ):
            raise ValueError("ALPHA-63 published members do not bind the LZMA readback")


def verified_capture(cuda):
    gpu = read_json(cuda / "gpu.json")
    if gpu.get("cuda") is True:
        transport, gpu, canonical = verify_colab_transport(
            cuda, STUDY.outputs, accelerator_matcher=_matches_accelerator
        )
    else:
        # Frozen receipts recorded the CUDA version in this field. Do not rewrite
        # their bytes to fit the shared harness's boolean transport contract.
        transport, canonical = (read_json(cuda / name) for name in ("transport.json", "canonical.json"))
    verify_archive(cuda, transport)
    return transport, gpu, canonical


def audit(row):
    if any(not 0 <= row[name] <= cap for name, cap in AUDIT_LIMITS.items()):
        raise ValueError(f"ALPHA-63 hard book audit failed: {row}")


def original_training_interval(gpu):
    if "original_train_interval_seconds" not in gpu:
        return None
    wall = gpu["original_train_interval_seconds"]
    cuda = gpu["original_train_cuda_elapsed_seconds"]
    samples = gpu["original_train_gpu_utilization_series"]
    if (
        not 0 < cuda <= wall <= gpu["workload_seconds"]
        or cuda > gpu["training_cuda_elapsed_seconds"]
        or gpu["original_train_optimizer_steps"]
        != sum(row["source"] == "original" for row in gpu["fit_populations"]) * len(SEEDS) * gpu["steps_per_fit"]
        or not samples
        or not all(type(value) is int and 0 <= value <= 100 and 0 <= at < wall + 0.0005 for at, value in samples)
    ):
        raise ValueError("ALPHA-63 measured original-fit interval is inconsistent")
    times, values = zip(*samples, strict=True)
    if any(a >= b for a, b in pairwise(times)):
        raise ValueError("ALPHA-63 original-fit utilization samples are out of order")
    return {
        "wall_seconds": wall,
        "cuda_elapsed_seconds": cuda,
        "gpu_utilization_samples": len(values),
        "gpu_utilization_mean_percent": float(np.mean(values)),
        "gpu_utilization_p10_percent": float(np.percentile(values, 10)),
    }


def verify_gpu(gpu, transport, canonical, phase_count):
    spec = transport["runtime_spec"]
    device, precision = gpu["device"], gpu["precision"]
    kernels, count = gpu["profiled_tensor_kernel_names"], gpu["parameter_count"]
    fit_sets, nsteps = gpu["fit_populations"], gpu["steps_per_fit"]
    cuda_version = gpu.get("cuda_version") if gpu.get("cuda") is True else gpu.get("cuda")
    if (
        spec["variant"] != "VARIANT_GPU"
        or spec["accelerator"] not in AUTO_ACCELERATORS
        or spec["shape"] not in AUTO_SHAPES
        or not _matches_accelerator(spec["accelerator"], device)
        or precision != ("float16" if spec["accelerator"] == "T4" else "bfloat16")
        or not isinstance(cuda_version, str)
        or re.fullmatch(r"\d+\.\d+(?:\.\d+)?", cuda_version) is None
        or gpu["canonical_sha256"] != transport["files"]["canonical.json"]
        or set(count) != set(LABELS)
        or not all(type(n) is int and 2_000_000 <= n <= 2_800_000 for n in count.values())
        or not 0 < gpu["training_cuda_elapsed_seconds"] <= gpu["workload_seconds"] < 3600
        or not 0 < gpu["training_wall_seconds"] <= gpu["workload_seconds"]
        or gpu["gpu_utilization_samples"] <= 0
        or not 0 <= gpu["gpu_utilization_mean_percent"] <= 100
        or not 0 <= gpu["gpu_utilization_p50_percent"] <= 100
        or not isinstance(kernels, list)
        or not all(isinstance(name, str) and name for name in kernels)
        or gpu["peak_vram_bytes"] <= 0
        or not nsteps > 0
        or gpu["optimizer_steps"] != len(fit_sets) * len(SEEDS) * nsteps
    ):
        raise ValueError("ALPHA-63 CUDA runtime, optimizer or architecture provenance is inconsistent")
    for row in fit_sets:
        seeds = row["checkpoint_sha256"]
        if len(set(seeds)) != len(SEEDS) or any(not SHA256.fullmatch(h) for h in seeds):
            raise ValueError("a fit did not retain distinct optimizer state digests for ten seeds")
    if any(sum(row["arm"] == label and row["source"] == "original" for row in fit_sets) < 4 for label in LABELS):
        raise ValueError("the complete three-arm expanding-window family was not executed")
    if "execution_plan" in gpu["binding"]:
        verify_engineering_calibration(gpu)
    parity, keys = gpu["replay_parity"], ("returns", "turnover", "short_borrow")
    if len(parity) != len(LABELS) or any(
        set(row) != set(keys) or any(type(v) not in (int, float) or not 0 <= v <= 1e-12 for v in row.values())
        for row in parity
    ):
        raise ValueError("independent next-open replay parity is missing")
    verify_cuda_invariants(
        gpu
        | {"phases": list(range(phase_count)), "replay_parity_max": {k: max(row[k] for row in parity) for k in keys}},
        canonical,
        experiment_id=EXPERIMENT,
        hypothesis=HYPOTHESIS,
        primary=PRIMARY,
        labels=LABELS,
        phases=range(CADENCE),
        seeds=SEEDS,
        universe=STOCKS,
        dev_end=DEV_END,
        schema=CUDA_SCHEMA,
    )
    reg = canonical["preregistration"]
    if (
        canonical["git_commit"] != gpu["binding"]["source_commit"]
        or reg["commit"] != gpu["binding"]["source_commit"]
        or reg["selected"] != PRIMARY
        or reg["phase_period"] != CADENCE
        or reg["cost_bps"] != list(COSTS)
        or reg["cpcv_groups"] != 6
        or reg["cpcv_test_groups"] != 3
        or reg["purge_sessions"] != PURGE
        or reg["embargo_sessions"] != EMBARGO
        or reg.get("missing_quote_policy") != "defer the whole rebalance to the next fully quoted open"
        or set(reg["trial_path_sha256"]) != set(LABELS)
        or set(canonical["dev_gates"]) != GATE_NAMES
        or any(type(b) is not bool for b in canonical["dev_gates"].values())
        or set(canonical["cost_surface"]) != set(map(str, COSTS))
        or set(gpu["ex_sector"]) != set(SECTOR_COLUMNS)
    ):
        raise ValueError("ALPHA-63 did not submit the unchanged canonical dev gates, folds, costs and stresses")
    for value in gpu["dynamic_decay"]["min"]:
        if not 0.10 - 1e-7 <= value <= 0.45 + 1e-7:
            raise ValueError("tranche minimum out of bounds")
    if min(gpu["dynamic_decay"]["min"][0], 0.15) < 0.15 - 1e-7 or any(
        not 0.10 - 1e-7 <= v <= 0.45 + 1e-7 for v in gpu["dynamic_decay"]["max"]
    ):
        raise ValueError("dynamic tranche control exceeded its registered constraints")
    audit(gpu["constraints"])


def verify_engineering_calibration(gpu):
    samples = gpu["batch_calibration"]
    batches = EXECUTION_PLAN["training_batches"]
    fits = gpu["planned_model_fits"]
    memory = gpu["total_vram_bytes"] * EXECUTION_PLAN["maximum_warmup_vram_fraction"]
    if (
        gpu["binding"]["execution_plan"] != EXECUTION_PLAN
        or not 0 <= gpu["projection_reference_max_abs"] <= 1e-12
        or not samples
        or [entry["batch"] for entry in samples] != batches[: len(samples)]
        or not fits > 0
        or not 0 < gpu["peak_vram_bytes"] <= gpu["total_vram_bytes"]
        or not fits <= gpu["successful_optimizer_updates"] <= gpu["optimizer_steps"]
    ):
        raise ValueError("ALPHA-63 engineering execution plan or FP64 reference check is inconsistent")

    eligible = []
    for row in samples:
        if row["status"] == "oom":
            continue
        if (
            row["status"] != "timed"
            or not 0 < row["seconds_per_step"] <= gpu["workload_seconds"]
            or not 0 < row["peak_vram_bytes"] <= gpu["total_vram_bytes"]
            or row["steps"]
            != max(
                EXECUTION_PLAN["minimum_steps_per_fit"],
                round(TARGET_SECONDS / (fits * row["seconds_per_step"])),
            )
        ):
            raise ValueError("ALPHA-63 CUDA warmup evidence does not bind the step budget")
        wall = fits * row["steps"] * row["seconds_per_step"]
        if MIN_SECONDS <= wall <= MAX_SECONDS and row["peak_vram_bytes"] <= memory:
            eligible.append(row)
    if len(eligible) != 1:
        raise ValueError("ALPHA-63 CUDA calibration did not select the first eligible batch")
    (selected,) = eligible
    if (
        selected is not samples[-1]
        or selected["batch"] != gpu["training_batch"]
        or selected["seconds_per_step"] != gpu["warmup_seconds_per_step"]
        or selected["steps"] != gpu["steps_per_fit"]
        or original_training_interval(gpu) is None
    ):
        raise ValueError("ALPHA-63 CUDA training diverged from the measured execution plan")


def read_preregistration_proof(prereg_file):
    artifact = read_json(prereg_file)
    digest = artifact["sha256"]
    key = f"{EXPERIMENT_PREFIX}/{digest}.preregistered-inputs.json"
    if not SHA256.fullmatch(digest) or artifact["uri"] != f"s3://agents-artifacts/{key}":
        raise ValueError("invalid private preregistration reference")
    return json.loads(read_object(key, digest, 32_768))


def verify_preregistered(inputs, prereg_file, transport, gpu, registry):
    proof = read_preregistration_proof(prereg_file)
    b = gpu["binding"]
    if (
        b != proof["binding"]
        or b["pack_sha256"] != MARKET_SHA256
        or b["etfs"] != list(ETFS)
        or proof["payload_sha256"] != transport["payload_sha256"]
        or proof["protocol"] != STUDY.protocol()
        or proof["registry"] != read_json(registry / "registry.json")
        or proof["candidate_birth"] != (registry / "born-at.txt").read_text().strip()
        or any(b[name] != value for name, value in read_json(inputs / "inputs.json").items())
        or any(
            sha256_file(inputs / path) != b[key]
            for path, key in (
                ("panel.npz", "panel_sha256"),
                ("calendar.parquet", "calendar_sha256"),
                ("filings.zip", "filings_sha256"),
            )
        )
    ):
        raise ValueError("ALPHA-63 execution inputs do not match the pre-execution S3 and Git registration")
    return verify_input_bundle(proof, inputs)


def verify_input_bundle(proof, inputs):
    """Bind exact preregistered Git bytes even when the delivery branch has been rebased."""
    digest = proof["payload_sha256"]
    key = f"{EXPERIMENT_PREFIX}/{digest}.cuda-inputs.zip"
    size = proof["source_bytes"]
    if not SHA256.fullmatch(digest) or not 0 < size <= 12 * 1024**2:
        raise ValueError("invalid ALPHA-63 input archive identity")
    raw = read_object(key, digest, size)
    if len(raw) != size:
        raise ValueError("ALPHA-63 input archive length changed after registration")
    binding = proof["binding"]
    source_prefix = f"{SRC}/bayn_research/"
    content_digest = hashlib.sha256()
    with zipfile.ZipFile(io.BytesIO(raw)) as archive:
        commit = archive.read("source.commit")
        git_sha = hashlib.sha1(f"commit {len(commit)}\0".encode() + commit, usedforsecurity=False).hexdigest()
        preregistration = archive.read("preregistration.json")
        if (
            git_sha != binding["source_commit"]
            or hashlib.sha256(preregistration).hexdigest() != binding["preregistration_sha256"]
            or preregistration != STUDY.registration_path.read_bytes()
        ):
            raise ValueError("ALPHA-63 Git commit witness or preregistration changed")
        # Authenticate the executed source manifest, not the layout of the delivery checkout.
        names = archive.namelist()
        sources = sorted(name for name in names if name.startswith(source_prefix))
        workers = [name for name in sources if name.endswith("/alpha63_worker.py")]
        if len(set(names)) != len(names) or workers not in (
            [source_prefix + "experiments/alpha63_worker.py"],
            [source_prefix + "studies/alpha63/alpha63_worker.py"],
        ):
            raise ValueError("invalid ALPHA-63 worker source manifest")
        for name in sources:
            content_digest.update(name.encode() + b"\0" + hashlib.sha256(archive.read(name)).digest())
        for name in ("calendar.parquet", "filings.zip", "panel.npz"):
            if archive.read(name) != (inputs / name).read_bytes():
                raise ValueError(f"ALPHA-63 bound study input differs from the private archive: {name}")
    if content_digest.hexdigest() != binding["source_bundle_sha256"]:
        raise ValueError("ALPHA-63 source bundle checksum disagrees with the preregistration")
    return {"uri": f"s3://agents-artifacts/{key}", "sha256": digest, "bytes": size}


def decoded_lanes(values):
    if values.dtype != np.uint8 or values.ndim < 2 or values.shape[-2] != 4:
        raise ValueError("expected byte-laned float32 returns")
    return np.ascontiguousarray(values.swapaxes(-1, -2)).view("<f4")[..., 0].astype(np.float64)


def pooled_daily_turnover(archive, phase_turn, sessions, *, required):
    key = "pooled_daily_turnover_f32_lanes"
    if key not in archive:
        if required:
            raise ValueError("CUDA readback is missing observed daily turnover")
        return None
    daily = decoded_lanes(archive[key])
    if (
        daily.shape != (len(LABELS), sessions)
        or not (np.isfinite(daily) & (daily >= 0)).all()
        or not np.allclose(252 * daily.mean(axis=-1), phase_turn[:, :, ZERO_FEE].mean(axis=1), rtol=1e-7, atol=1e-10)
    ):
        raise ValueError("observed daily turnover does not match phase-pooled zero-fee turnover")
    return daily


def same_prefix(row):
    a, b = row["prefix"]
    if not SHA256.fullmatch(a) or not SHA256.fullmatch(b):
        raise ValueError("missing causal prefix SHA-256 evidence")
    return a == b


def verify_prefixes(gpu, canonical, review_dates, splits):
    prices, extra = gpu["price_probes"], gpu["independent_probes"]
    expected = [
        *(str(review_dates[len(review_dates) * i // 4]) for i in (1, 2, 3)),
        *(str(review_dates[s.test_indices[len(s.test_indices) // 2]]) for s in splits),
    ]
    if (
        [row["date"] for row in prices] != expected
        or [row["first_perturbed_date"] for row in canonical["causality"]] != expected
        or len(extra) != 3 * len(expected)
    ):
        raise ValueError("missing registered full-review or CPCV probe")
    counts = {"stock_prices": 0, "etf_prices": 0, "macro_v3": 0, "original_filings": 0}
    for i, day in enumerate(expected):
        if same_prefix(prices[i]) != canonical["causality"][i]["bitwise_equal_prefix"]:
            raise ValueError("canonical and native stock prefix digests disagree")
        counts["stock_prices"] += bool(prices[i]["suffix_changed"] and same_prefix(prices[i]))
        for kind, row in zip(tuple(counts)[1:], extra[3 * i : 3 * i + 3], strict=True):
            if row["kind"] != kind or row["requested_pivot"] != day:
                raise ValueError("independent probe did not bind the registered pivot")
            counts[kind] += bool(
                row["feature_prefix_equal"]
                and row["filing_or_factor_suffix_changed"]
                and row["suffix_changed"]
                and same_prefix(row)
            )
    return counts


def verify_bootstrap(observation, sessions):
    expected = STUDY.protocol()["review"]["bootstrap"]
    if observation["sessions"] != sessions or any(observation[key] != value for key, value in expected.items()):
        raise ValueError("missing registered stationary CUDA bootstrap evidence")
    for name in ("phase_pooled_arms", "all_native_phases"):
        for statistic in ("white_rc_p_5_10", "hansen_spa_p_5_10"):
            values = observation[name][statistic]
            if len(values) != len(FOLD_COSTS) or any(not 0 < value <= 1 for value in values):
                raise ValueError(f"invalid CUDA bootstrap p-values: {name}/{statistic}")


def verify_paths(archive, gpu, canonical, dates, splits):
    pooled = decoded_lanes(archive["pooled_f32_lanes"])
    phase0 = decoded_lanes(archive["phase_zero_primary_f32_lanes"])
    shape = len(LABELS), CADENCE, len(COSTS)
    phase_sr, phase_turn, phase_fills = (archive[f"phase_{key}"] for key in ("sharpe", "turnover", "fills"))
    if (
        not np.array_equal(archive["dates"], dates)
        or archive["arms"].tolist() != list(LABELS)
        or archive["costs"].tolist() != list(COSTS)
        or pooled.shape != (len(LABELS), len(COSTS), len(dates))
        or phase0.shape != (len(COSTS), len(dates))
        or any(a.shape != shape for a in (phase_sr, phase_turn, phase_fills))
        or not all((np.isfinite(x) & (x > -1)).all() for x in (pooled, phase0))
        or not (np.isfinite(phase_turn) & (phase_turn >= 0)).all()
        or (phase_fills < 0).any()
    ):
        raise ValueError("phase archive does not cover the registered costs, arms, phases and dates")
    for i, bp in enumerate(COSTS):
        actual, reported = performance(phase0[i], 252), canonical["cost_surface"][str(bp)]
        for key, value in actual.items():
            if value is not None and (
                reported[key] is None or not math.isclose(value, reported[key], rel_tol=1e-6, abs_tol=1e-6)
            ):
                raise ValueError("retained float32 phase-zero economics do not match canonical replay")
    verify_bootstrap(gpu["bootstrap"], len(dates))
    cpcv = {}
    scores = {"train": [], "test": []}
    fold_shape = (len(LABELS), CADENCE, len(FOLD_COSTS))
    all_phases = bool((phase_fills > 0).all() and np.isfinite(phase_sr).all())
    for split, row in zip(splits, gpu["folds"], strict=True):
        if row["split"] != split.split_id or row["test_groups"] != list(split.test_groups):
            raise ValueError("native CPCV split does not match the canonical embargo")
        audit(row["constraints"])
        verify_bootstrap(row["bootstrap"], len(split.test_indices))
        for name in scores:
            prefix = f"fold_{split.split_id}_{name}"
            native, count, mean = (archive[f"{prefix}_{key}"] for key in ("native_sr", "nonzero_trades", "pooled_sr"))
            if native.shape != fold_shape or count.shape != fold_shape or mean.shape != (len(LABELS), len(FOLD_COSTS)):
                raise ValueError("incomplete native phase-by-fold matrix")
            all_phases &= bool((count > 0).all() and np.isfinite(native).all())
            scores[name].append(mean)
    train, test = np.stack(scores["train"]), np.stack(scores["test"])
    for i, bp in enumerate(FOLD_COSTS):
        index = COSTS.index(bp)
        left, right = train[..., i], test[..., i]
        valid = bool(np.isfinite(left).all() and np.isfinite(right).all())
        sigma = [performance(path, 252)["sharpe"] for path in pooled[:, index]]
        spread = float(np.std(sigma, ddof=1) / math.sqrt(252)) if None not in sigma else 0.0
        dsr, _ = deflated_sharpe_ratio(pooled[PI, index], len(LABELS), spread)
        cpcv[str(bp)] = {
            "pbo": compute_pbo(left, right, LABELS).pbo if valid else None,
            "dsr": dsr,
            "complete_folds": valid,
            "positive_test_fraction": float((right[:, PI] > 0).mean()),
        }
    daily = pooled_daily_turnover(archive, phase_turn, len(dates), required=gpu.get("cuda") is True)
    return pooled, cpcv, all_phases, phase_turn[:, :, FEE].mean(axis=1).tolist(), daily


def peer58(dates):
    prefix = "bayn-research-results/ALPHA-58"
    index = json.loads(read_object(f"{prefix}/{PEER58_INDEX}.artifact-index.json", PEER58_INDEX, 16_384))
    paths, summary = index["phases.npz"], index["formal"]

    def verified(row, suffix):
        digest = row["sha256"]
        key = f"{prefix}/{digest}.{suffix}"
        size = row["bytes"]
        if not SHA256.fullmatch(digest) or row["uri"] != f"s3://agents-artifacts/{key}" or not 0 < size <= 4 * 1024**2:
            raise ValueError("invalid ALPHA-58 comparison index")
        raw = read_object(key, digest, size)
        if len(raw) != size:
            raise ValueError("ALPHA-58 comparison length mismatch")
        return raw

    with np.load(io.BytesIO(verified(paths, "phases.npz")), allow_pickle=False) as archive:
        _, values, _ = read_returns(archive)
        if not np.array_equal(archive["dates"], dates) or archive["costs"].tolist() != list(COSTS):
            raise ValueError("ALPHA-58 peer returns differ from the development review dates")
        ret = values[FEE]
    formal = json.loads(gzip.decompress(verified(summary, "formal.json.gz")))["formal"]["formal.json"]
    if (
        formal["schema"] != "bayn.research.alpha58.formal.v1"
        or formal["canonical_sha256"] != index["canonical.json"]["sha256"]
        or ret.shape != dates.shape
        or not (np.isfinite(ret) & (ret > -1)).all()
        or ret.std() <= 0
    ):
        raise ValueError("ALPHA-58 peer returns or matching shadow evidence did not verify")
    return ret, formal["shadow"], paths


def shadow_comparisons(panel, pooled, output, single):
    dates, base, shy = panel.dates[WARMUP:], panel.baseline[WARMUP:], panel.shy[WARMUP:, 3]
    carry = np.r_[0, shy[1:] / shy[:-1] - 1]
    a50, evidence50 = registered_alpha50(dates)
    old50 = registered_shadow()
    a58, old58, evidence58 = peer58(dates)
    a50_s, a58_s = (("ALPHA-50", a50),), (("ALPHA-58", a58),)
    peer_sets = {"alpha50": a50_s, "alpha58": a58_s, "both": (*a50_s, *a58_s)}
    control = int(single["control_terminal_wealth_micros"])
    incumbents = {"none": control}
    for name, peers in peer_sets.items():
        result = run_shadow(output, name, shadow_input(dates, base, carry, additional=peers))
        incumbents[name] = int(result[-1]["closingWealthMicros"])
    if (
        single["control_terminal_wealth_micros"] != old50["control_terminal_wealth_micros"]
        or single["control_terminal_wealth_micros"] != old58["control_terminal_wealth_micros"]
        or str(incumbents["alpha50"]) != old50["treatment_terminal_wealth_micros"]
        or str(incumbents["alpha58"]) != old58["treatment_terminal_wealth_micros"]
    ):
        raise ValueError("baseline shadow replay did not reproduce registered ALPHA-50 and ALPHA-58")
    scale = 252 * 10_000 / len(dates)
    rows = {}
    for i, label in enumerate(LABELS):
        ret = pooled[i, FEE]
        standalone = (
            int(single["treatment_terminal_wealth_micros"])
            if label == PRIMARY
            else int(
                run_shadow(output, f"{label}-alone", shadow_input(dates, base, carry, ret, experiment=EXPERIMENT))[-1][
                    "closingWealthMicros"
                ]
            )
        )
        variants = {"none": standalone}
        for name, peers in peer_sets.items():
            replay = shadow_input(dates, base, carry, additional=(*peers, (EXPERIMENT, ret)))
            variants[name] = int(run_shadow(output, f"{label}-{name}", replay)[-1]["closingWealthMicros"])
        rows[label] = {
            "rho_alpha50": float(np.corrcoef(ret, a50)[0, 1]) if ret.std() else None,
            "rho_alpha58": float(np.corrcoef(ret, a58)[0, 1]) if ret.std() else None,
            "rho_macro_v3": float(np.corrcoef(ret, base[:, 1])[0, 1]) if ret.std() else None,
            "scenarios": {
                name: {
                    "terminal_wealth_micros": str(value),
                    "lift_vs_b0_macro_bp_year": math.log(value / control) * scale,
                    "increment_vs_same_peers_bp_year": math.log(value / incumbents[name]) * scale,
                }
                for name, value in variants.items()
            },
        }
    return {
        "control_terminal_wealth_micros": {name: str(value) for name, value in incumbents.items()},
        "peer_artifacts": {"ALPHA-50": evidence50, "ALPHA-58": evidence58},
        "arms": rows,
    }


def evaluate(inputs, cuda, registry, prereg, output):
    from bayn_research.data.alpha44 import Panel

    transport, gpu, canonical = verified_capture(cuda)
    with np.load(cuda / "phases.npz", allow_pickle=False) as archive:
        phase_shape = archive["phase_sharpe"].shape
    if len(phase_shape) != 3:
        raise ValueError("missing native phase evidence")
    verify_gpu(gpu, transport, canonical, phase_shape[1])
    input_artifact = verify_preregistered(inputs, prereg, transport, gpu, registry)
    when, bars, base = load_market(inputs / "panel.npz", gpu["binding"]["panel_sha256"])
    dates = when[WARMUP:]
    panel = Panel(
        when,
        bars[:, : len(STOCKS)],
        bars[:, len(STOCKS) + ETFS.index("SPY")],
        bars[:, len(STOCKS) + SHY],
        base,
        np.empty(0),
        np.empty(0),
    )
    if gpu["review"] != [str(dates[0]), str(dates[-1])]:
        raise ValueError("GPU review dates differ from the registered source panel")
    splits = generate_cpcv_splits(len(dates), 6, 3, PURGE, EMBARGO)
    probes = verify_prefixes(gpu, canonical, dates, splits)
    with np.load(cuda / "phases.npz", allow_pickle=False) as archive:
        pooled, cpcv, active, turnover, daily_turnover = verify_paths(archive, gpu, canonical, dates, splits)
    formal = formal_replays(
        panel,
        pooled[:, ZERO_FEE],
        pooled[PI, FEE],
        registry,
        output,
        gpu["binding"],
        study=STUDY,
        cohort_id=COHORT,
        member_ids=MEMBER_IDS,
        policy_parameters=tuple(
            {
                "architecture": "attention",
                "track": "B",
                "holdingsSessions": CADENCE,
                # The admitted development calendar is the upper bound on the expanding fit.
                "rollingFitSessions": len(panel.dates),
                "refitEverySessions": REFIT_SESSIONS,
                "varianceShareCapBps": round(10_000 * AUDIT_LIMITS["max_diagonal_share"]),
            }
            for _ in LABELS
        ),
        daily_turnover=daily_turnover,
    )
    comparisons = shadow_comparisons(panel, pooled, output, formal["shadow"])
    peer = comparisons["arms"][LABELS[2]]
    metrics, shared_gates, verdict = evaluate_canonical_gates(
        canonical,
        pooled,
        cpcv,
        formal,
        labels=LABELS,
        primary=PRIMARY,
        costs=COSTS,
        fold_costs=FOLD_COSTS,
        min_sharpe=tuple(PROMOTION_GATES[f"sharpe_{bp}bp_min"] for bp in FOLD_COSTS),
        max_pbo=math.nextafter(ANTI_OVERFIT["pbo_lt"], -math.inf),
        min_dsr=ANTI_OVERFIT["dsr_min"],
        min_positive_fraction=ANTI_OVERFIT["positive_test_fraction_min"],
        max_correlation=min(PROMOTION_GATES["abs_rho_b0_lt"], PROMOTION_GATES["abs_rho_macro_v3_lt"]),
        cadence=CADENCE,
        complete_folds=all(row["complete_folds"] for row in cpcv.values()),
        native_prefix_ok=all(count == len(gpu["price_probes"]) for count in probes.values()),
        all_phases_active=active,
    )
    gates = {name: shared_gates[name] for name in canonical["dev_gates"]}
    computation = {
        "within_registered_wall_and_cuda_duration": all(
            MIN_SECONDS <= gpu[key] <= MAX_SECONDS for key in ("training_wall_seconds", "training_cuda_elapsed_seconds")
        ),
        "profiled_tensor_core_kernels": bool(gpu["profiled_tensor_kernel_names"]),
    }
    if (interval := original_training_interval(gpu)) is not None:
        computation["original_training_interval"] = interval
    if "execution_plan" in gpu["binding"]:
        computation["training_batch"] = gpu["training_batch"]
        computation["projection_reference_max_abs"] = gpu["projection_reference_max_abs"]
        computation["successful_optimizer_updates"] = gpu["successful_optimizer_updates"]
        series = gpu["original_tensor_activity"]
        original = gpu["original_train_interval_seconds"]
        seconds = sustained_tensor_seconds(series, original)
        computation["tensor_activity_proof"] = {
            "status": series["status"],
            "metric": series.get("metric"),
            "error": series.get("error"),
            "longest_saturated_seconds": seconds,
            "sustained_saturation_pass": seconds >= MIN_SECONDS and MIN_SECONDS <= original <= MAX_SECONDS,
        }
    summary = formal | {
        "schema": "bayn.research.alpha63.formal.v1",
        "git_commit": gpu["binding"]["source_commit"],
        "canonical_sha256": sha256_file(cuda / "canonical.json"),
        "cuda_sha256": sha256_file(cuda / "gpu.json"),
        "preregistration_artifact": read_json(prereg),
        "input_artifact": input_artifact,
        "canonical_gate_count": [sum(gates.values()), len(gates)],
        "canonical_gates": gates,
        "phase_pooled_development": metrics,
        "phase_pooled_cpcv": cpcv,
        "all_native_phases_executable": active,
        "annual_phase_pooled_turnover": dict(zip(LABELS, turnover, strict=True)),
        "causality_probes_passed": probes,
        "compute_checks": computation,
        "comparison": comparisons,
        "peer_orthogonality_pass": all(
            peer[key] is not None and abs(peer[key]) < cutoff
            for key, cutoff in (("rho_alpha50", 0.35), ("rho_macro_v3", 0.20))
        ),
        "authority_state": "OBSERVE",
        "sealed_looks": 0,
    }
    if daily_turnover is not None:
        summary["shared_promotion_checks"] = {"gates": shared_gates, "verdict": verdict}
    write_json(output / "formal.json", summary)
    return summary


def publish(inputs, cuda, registry, formal, output):
    receipt = read_json(formal / "formal.json")
    verified_capture(cuda)
    if receipt["cuda_sha256"] != sha256_file(cuda / "gpu.json"):
        raise ValueError("formal receipt refers to a different GPU run")
    index = publish_artifacts(cuda, registry, formal, output, study=STUDY)
    index.update(
        {
            "inputs.json": upload(
                (inputs / "inputs.json").read_bytes(), EXPERIMENT_PREFIX, "inputs.json", "application/json"
            ),
            "result.zip": upload((cuda / "result.zip").read_bytes(), RESULT_PREFIX, "result.zip", "application/zip"),
            "preregistered": receipt["preregistration_artifact"],
            "cuda-inputs.zip": receipt["input_artifact"],
        }
    )
    blob = json.dumps(index, sort_keys=True, separators=(",", ":"), allow_nan=False).encode()
    artifact = upload(blob, RESULT_PREFIX, "artifact-index.json", "application/json")
    write_json(output, {"artifact_index": artifact, "artifacts": index})
    return artifact


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    commands = {
        "evaluate": (("inputs", "cuda", "registry", "prereg", "output"), evaluate),
        "publish": (("inputs", "cuda", "registry", "formal", "output"), publish),
    }
    sub = parser.add_subparsers(dest="command", required=True)
    for name, (fields, _) in commands.items():
        command = sub.add_parser(name)
        for field in fields:
            command.add_argument(field, type=lambda value: Path(value).resolve())
    args = parser.parse_args()
    fields, command = commands[args.command]
    print(json.dumps(command(*(getattr(args, field) for field in fields)), indent=2, allow_nan=False))


if __name__ == "__main__":
    main()
