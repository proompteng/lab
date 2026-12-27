"""Verify the Colab receipt, run both unchanged formal CLIs, and publish private evidence."""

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
from pathlib import Path

import numpy as np

from bayn_research.data.alpha32_sip import digest
from bayn_research.experiments.alpha33_publish import upload
from bayn_research.experiments.alpha42_formal import (
    DISCOVERY,
    _matches_accelerator,
    reference_adv,
    register,
    shadow_input,
)
from bayn_research.experiments.alpha44_formal import checked_daily_turnover, classify_discovery_failure, run_shadow
from bayn_research.experiments.alpha54_formal import read_object, registered_alpha50
from bayn_research.experiments.alpha58_protocol import read_returns
from bayn_research.experiments.ledger import canonical_json_dumps
from bayn_research.experiments.run_alpha44 import ROOT, SOURCES
from bayn_research.experiments.study_harness import verify_colab_transport, verify_cuda_invariants
from bayn_research.studies.alpha62.alpha62_colab import (
    CHUNK_BYTES,
    OUTPUTS,
    SPEC_ORDER,
    SRC,
    STUDY,
    checked_registration,
)
from bayn_research.studies.alpha62.alpha62_protocol import (
    ALPHA58_INDEX_SHA,
    ARCHIVE_SHA,
    ARMS,
    BARS,
    BUSY_THRESHOLD,
    CAP,
    EMBARGO,
    EXPERIMENT,
    FEES,
    GROSS,
    HYPOTHESIS,
    INPUT_HASHES,
    LAST,
    MAX_WINDOW_UPDATES,
    MIN_BUSY_SAMPLES,
    PRETRAIN_ENDS,
    PRIMARY,
    PURGE,
    REFIT,
    REPEAT,
    RESULT_LIMIT,
    SECTOR_GROUPS,
    SEEDS,
    SESSIONS,
    STAGGER,
    STOCKS,
    TRANCHES,
    WARMUP,
    registration_bytes,
)
from bayn_research.studies.alpha62.alpha62_sip import load
from bayn_research.studies.alpha62.alpha62_telemetry import summary as gpu_activity
from bayn_research.validation.cpcv import compute_pbo, deflated_sharpe_ratio, generate_cpcv_splits
from bayn_research.validation.portfolio import performance

COHORT = "alpha62-graph-repeat-dev"
MEMBER_IDS = tuple(f"ALPHA-62-GRAPH-{i:02d}" for i in range(1, len(ARMS) + 1))
CANONICAL_GATES = frozenset(
    [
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
    ]
)
SHA256 = re.compile("[0-9a-f]{64}")
PEER_PREFIX = "bayn-research-results/ALPHA-58"
FEE5 = FEES.index(5)
STRICT_REPLAY_PARITY = 1e-12
ARCHIVED_GRAPH_COMMIT = "37a58993b943bb0121cfaa4762e1c5658342cb23"
ARCHIVED_GRAPH_SOURCES = (
    *SOURCES,
    "data/alpha32_sip.py",
    "data/alpha62_sip.py",
    "experiments/alpha32_protocol.py",
    "experiments/alpha62_protocol.py",
    "experiments/alpha62_fit.py",
    "experiments/alpha62_telemetry.py",
    "experiments/alpha62_worker.py",
    "models/alpha62_microstructure.py",
)


def read(path):
    return json.loads(path.read_bytes())


def save(path, value):
    with path.open("x", encoding="utf-8") as stream:
        stream.write(json.dumps(value, sort_keys=True, indent=2, allow_nan=False) + "\n")


def verify_transport(cuda: Path):
    transport, gpu, canonical = verify_colab_transport(cuda, OUTPUTS, accelerator_matcher=_matches_accelerator)
    status = transport["teardown"]
    runtime = status["delete_runtime"]
    result = cuda / "result.zip"
    if (
        not runtime.startswith("runtimes/")
        or status.get("delete_session") != f"{runtime}/sessions/bayn"
        or transport["poll_seconds"] != 60
        or not 0 < result.stat().st_size == transport["result_bytes"] < RESULT_LIMIT
        or digest(result) != transport["result_sha256"]
        or transport["upload_chunks"] != math.ceil(transport["payload_bytes"] / CHUNK_BYTES)
    ):
        raise ValueError("Colab result, chunk pacing, or owned runtime cleanup is unbound")
    with zipfile.ZipFile(result) as archive:
        if (
            sorted(archive.namelist()) != sorted(OUTPUTS)
            or any(info.compress_type != zipfile.ZIP_LZMA for info in archive.infolist())
            or sum(info.file_size for info in archive.infolist()) > 4 * 1024**2
        ):
            raise ValueError("unexpected ALPHA-62 result ZIP members or compression")
        for output in OUTPUTS:
            sha = hashlib.sha256(archive.read(output)).hexdigest()
            if sha != transport["files"][output]:
                raise ValueError(f"Colab output does not match the verified archive: {output}")
    return transport, gpu, canonical


def verify_cuda_receipt(gpu, canonical):
    # The frozen worker receipt records seeds per trajectory and phases as canonical replay rows.
    phase_sharpes = canonical["stress"]["phase_average"]["phase_sharpes_5bp"]
    parity = gpu["parity"]
    if parity.keys() != {"returns", "turnover", "borrow"}:
        raise ValueError("canonical and native replay errors must be measured")
    verify_cuda_invariants(
        gpu
        | {
            "seeds": list(dict.fromkeys(trace["seed"] for trace in gpu["trajectories"])),
            "phases": list(range(len(phase_sharpes))) if isinstance(phase_sharpes, list) else [],
            "replay_parity_max": {
                "returns": parity["returns"],
                "turnover": parity["turnover"],
                "short_borrow": parity["borrow"],
            },
        },
        canonical,
        experiment_id=EXPERIMENT,
        hypothesis=HYPOTHESIS,
        primary=PRIMARY,
        labels=ARMS,
        phases=range(STAGGER),
        seeds=SEEDS,
        universe=STOCKS,
        dev_end=LAST,
        schema="bayn.research.alpha62.cuda.v1",
        max_parity_error=STRICT_REPLAY_PARITY,
    )


def verify_surfaces(paths, gpu, dates):
    n = len(dates)
    expected = {
        "pooled_gross": (len(ARMS), n),
        "daily_turnover": (len(ARMS), n),
        "pooled_5bp": (len(ARMS), n),
        "train_sharpe": (20, 2, len(ARMS)),
        "test_sharpe": (20, 2, len(ARMS)),
        "review_calibration": (len(range(WARMUP, SESSIONS, REFIT)), len(ARMS) * len(SEEDS), 4),
    }
    if set(paths) != {"dates", *expected} or not np.array_equal(paths["dates"], dates):
        raise ValueError("unexpected compact paths or review dates")
    for key, shape in expected.items():
        if paths[key].shape != shape or paths[key].dtype != np.dtype("<f4") or not np.isfinite(paths[key]).all():
            raise ValueError(f"invalid compact float32 paths: {key}")
    checked_daily_turnover(paths, np.asarray(gpu["annualized_turnover"])[:, FEES.index(0)])
    for fee, key in ((0, "pooled_gross"), (5, "pooled_5bp")):
        for arm, series in zip(ARMS, paths[key], strict=True):
            measured, recorded = performance(series.astype(float), 252), gpu["surface"][arm][str(fee)]
            for stat, value in measured.items():
                expected_value = recorded[stat]
                if value != expected_value and (
                    value is None
                    or expected_value is None
                    or not math.isclose(value, expected_value, abs_tol=2e-7, rel_tol=3e-6)
                ):
                    raise ValueError(f"float32 path differs from its bound {arm}/{fee} {stat} statistic")
    primary = ARMS.index(PRIMARY)
    for i, fee in enumerate((5, 10)):
        train, test = (paths[f"{mode}_sharpe"][:, i].astype(float) for mode in ("train", "test"))
        metrics = gpu["phase_pooled_cpcv"][str(fee)]
        if (
            compute_pbo(train, test, ARMS).pbo != metrics["pbo"]
            or float((test[:, primary] > 0).mean()) != metrics["positive_test_fraction"]
        ):
            raise ValueError(f"compact CPCV paths do not reproduce the phase-pooled {fee} bp ranks")
    net = paths["pooled_5bp"].astype(float)
    daily_sharpes = net.mean(-1) / np.maximum(net.std(-1, ddof=1), 1e-20)
    dsr, _ = deflated_sharpe_ratio(net[primary], len(ARMS), float(daily_sharpes.std(ddof=1)))
    expected_dsr = gpu["phase_pooled_cpcv"]["5"]["dsr"]
    if dsr != expected_dsr and (
        dsr is None or expected_dsr is None or not math.isclose(dsr, expected_dsr, abs_tol=3e-6)
    ):
        raise ValueError("compact 5 bp returns do not reproduce the phase-pooled DSR")


def verify_causality(gpu, canonical, dates, splits):
    n = len(dates)
    pivots = [n * j // 4 for j in (1, 2, 3)]
    pivots.extend(int(split.test_indices[len(split.test_indices) // 2]) for split in splits)
    probes = canonical["causality"]
    if len(probes) != 23 or [row["first_perturbed_date"] for row in probes] != [dates[i] for i in pivots]:
        raise ValueError("canonical causality is missing registered full-review or fold-specific pivots")
    passed = {}
    for key in ("native_prefix", "canonical_prefix"):
        rows = gpu[key]
        if [r["pivot"] for r in rows] != pivots:
            raise ValueError(f"unregistered or missing {key} pivot")
        passed[key] = sum(
            r["bitwise_equal_prefix"] is True
            and r["sha256"][0] == r["sha256"][1]
            and bool(SHA256.fullmatch(r["sha256"][0]))
            and 0 < r["changed_arm_phases"] <= len(ARMS) * STAGGER
            for r in rows
        )
    passed["canonical_gate_prefix"] = sum(row["bitwise_equal_prefix"] is True for row in probes)
    return passed


def verify_strategy(binding):
    source = binding["source_commit"]
    if not re.fullmatch("[0-9a-f]{40}", source):
        raise ValueError("expected the full preregistered Git commit")
    sha = hashlib.sha256()
    # The historical CUDA Graph bundle is immutable and predates the per-study layout.
    sources = ARCHIVED_GRAPH_SOURCES if source == ARCHIVED_GRAPH_COMMIT else STUDY.sources
    for module in sources:
        path = f"{SRC}/bayn_research/{module}"
        raw = subprocess.check_output(["git", "show", f"{source}:{path}"], cwd=ROOT)
        sha.update(path.encode() + b"\0" + hashlib.sha256(raw).digest())
    if sha.hexdigest() != binding["source_bundle_sha256"]:
        raise ValueError("GPU worker source does not match the registered Git commit")


def verify_result(work):
    cuda = work / "cuda"
    transport, gpu, canonical = verify_transport(cuda)
    verify_cuda_receipt(gpu, canonical)
    binding, prereg = gpu["binding"], canonical["preregistration"]
    source = binding["source_commit"]
    scope = gpu["scope"]
    spec = transport["runtime_spec"]
    data = load(work)
    document = checked_registration()
    if (
        hashlib.sha256(registration_bytes(document["study"])).hexdigest() != binding["preregistration_sha256"]
        or hashlib.sha256(registration_bytes(document["execution_annexes"][REPEAT])).hexdigest()
        != binding["execution_annex_sha256"]
        or binding["execution_repeat"] != REPEAT
        or binding["archive_sha256"] != ARCHIVE_SHA
        or binding["input_sha256"] != INPUT_HASHES
        or {name: digest(work / name) for name in INPUT_HASHES} != INPUT_HASHES
        or transport["files"]["canonical.json"] != gpu["canonical_sha256"]
        or (spec["accelerator"], spec["shape"]) not in SPEC_ORDER
        or gpu["dtype"] != ("torch.float16" if "T4" in gpu["device"] else "torch.bfloat16")
        or scope
        != {
            "start": str(data.dates[0]),
            "end": LAST,
            "sessions": SESSIONS,
            "observed_bars": BARS,
            "authority_state": "OBSERVE",
            "crypto_observations": 0,
            "sealed_looks": 0,
        }
        or canonical["git_commit"] != source
        or canonical["eligible_to_request_sealed"] is not False
        or prereg["strategy_sha256"] != binding["source_bundle_sha256"]
        or prereg["commit"] != source
        or hashlib.sha256(canonical_json_dumps(prereg).encode()).hexdigest() != canonical["preregistration_sha256"]
        or prereg["symbols"] != list(STOCKS)
        or prereg["selected"] != PRIMARY
        or prereg["phase_period"] != STAGGER
        or prereg["cpcv_test_groups"] != 3
        or prereg["purge_sessions"] != PURGE
        or prereg["embargo_sessions"] != EMBARGO
        or prereg.get("missing_quote_policy") != "defer the whole rebalance to the next fully quoted open"
        or set(prereg["trial_path_sha256"]) != set(ARMS)
        or canonical["dev_gates"].keys() != CANONICAL_GATES
        or any(type(v) is not bool for v in canonical["dev_gates"].values())
        or set(canonical["cost_surface"]) != {str(bp) for bp in FEES}
        or any(len(canonical["cpcv"][str(bp)]["selected_test_sharpe"]) != 20 for bp in (5, 10))
        or set(gpu["ex_sector"]) != SECTOR_GROUPS.keys()
    ):
        raise ValueError("invalid ALPHA-62 device, registration, development scope, or canonical gates")
    verify_strategy(binding)
    trajectories = gpu["trajectories"]
    if [(t["arm"], t["seed"]) for t in trajectories] != [(a, s) for a in ARMS for s in SEEDS]:
        raise ValueError("GPU receipt omitted a registered trajectory")
    for trace in trajectories:
        if (
            not 1_800_000 <= trace["parameters"] <= 2_500_000
            or not SHA256.fullmatch(trace["checkpoint_sha256"])
            or len(trace["steps"]) != len(PRETRAIN_ENDS)
            or len(trace["stage_cuda_seconds"]) != len(PRETRAIN_ENDS)
            or min(trace["steps"]) < 3
            or min(trace["stage_cuda_seconds"]) <= 0
            or len(trace["graph_stages"]) != len(PRETRAIN_ENDS)
            or any(
                g["updates"] != count
                or not 3 <= g["updates"] <= g["attempts"] <= MAX_WINDOW_UPDATES
                or not all(
                    0 < g[k] < 2000 for k in ("eager_seconds_per_step", "graph_seconds_per_step", "graph_setup_seconds")
                )
                for count, g in zip(trace["steps"], trace["graph_stages"], strict=True)
            )
        ):
            raise ValueError("insufficient deep model, training or checkpoint evidence")
    if gpu_activity(cuda / "nvidia.csv", cuda / "tensor.csv") != gpu["training_utilization"]:
        raise ValueError("CUDA utilization summary does not match the training-only samples")
    if not (
        1200 <= gpu["training_cuda_seconds"] <= 2400
        and math.isclose(sum(t["cuda_seconds"] for t in trajectories), gpu["training_cuda_seconds"], abs_tol=1e-8)
        and 0 < gpu["peak_allocated_vram_bytes"] <= gpu["device_memory_bytes"]
    ):
        raise ValueError("CUDA duration or VRAM evidence is missing")
    splits = generate_cpcv_splits(SESSIONS - WARMUP, k_test_groups=3, purge_sessions=PURGE, embargo_sessions=EMBARGO)
    if [(f["split"], f["test_groups"]) for f in gpu["folds"]] != [(s.split_id, list(s.test_groups)) for s in splits]:
        raise ValueError("native fold matrix does not match the 20 registered splits")
    expected_paths = {
        "max_gross": GROSS + 1e-12,
        "max_name_gross_share": CAP,
        "max_name_variance_share": CAP,
        "max_basis_error": 1e-10,
        "max_ineligible_weight": 0,
    }
    for result in (gpu, *gpu["folds"]):
        if any(not 0 <= result["audit"][key] <= limit for key, limit in expected_paths.items()):
            raise ValueError("projection broke a target constraint")
        if result["bootstrap"]["draws"] != 20_000 or result["bootstrap"]["mean_block"] != 20:
            raise ValueError("full stationary-bootstrap evidence is required")
    dates = data.dates[WARMUP:]
    with np.load(cuda / "paths.npz", allow_pickle=False) as npz:
        paths = dict(npz)
    verify_surfaces(paths, gpu, dates)
    probes = verify_causality(gpu, canonical, dates, splits)
    return data, gpu, canonical, transport, paths, probes


def peer_paths(dates):
    alpha50, row50 = registered_alpha50(dates)
    index = json.loads(read_object(f"{PEER_PREFIX}/{ALPHA58_INDEX_SHA}.artifact-index.json", ALPHA58_INDEX_SHA, 16_384))
    row58 = index["phases.npz"]
    key = f"{PEER_PREFIX}/{row58['sha256']}.phases.npz"
    if (
        not SHA256.fullmatch(row58["sha256"])
        or row58["uri"] != f"s3://agents-artifacts/{key}"
        or not 0 < row58["bytes"] <= 4 * 1024**2
    ):
        raise ValueError("ALPHA-58 index does not name the registered phase artifact")
    raw = read_object(key, row58["sha256"], row58["bytes"])
    if len(raw) != row58["bytes"]:
        raise ValueError("ALPHA-58 phase artifact has the wrong length")
    with np.load(io.BytesIO(raw), allow_pickle=False) as npz:
        if not np.array_equal(npz["dates"], dates) or npz["costs"].tolist() != list(FEES):
            raise ValueError("ALPHA-58 requires the exact matched review dates and cost tiers")
        _, pooled, _ = read_returns(npz)
        alpha58 = pooled[FEE5]
    if alpha58.shape != dates.shape or not (np.isfinite(alpha58) & (alpha58 > -1)).all() or alpha58.std() == 0:
        raise ValueError("ALPHA-58 reference returns are incomplete")
    return (("ALPHA-50", alpha50), ("ALPHA-58", alpha58)), {"ALPHA-50": row50, "ALPHA-58": row58}


def discovery(work, output, data, paths, binding):
    gross, turnover = paths["pooled_gross"], paths["daily_turnover"]
    directory = work / "registry"
    registry = directory / "registry.json"
    (record,) = read(registry)["records"]
    cohort = record["cohort"]
    born = (directory / "born-at.txt").read_text().strip()
    if tuple(cohort["memberIds"]) != MEMBER_IDS or cohort["cohortId"] != COHORT or record["committedAt"] >= born:
        raise ValueError("recursive roster did not precede the three registered candidate births")
    adv, names = reference_adv(data.bars[WARMUP - 63 : WARMUP])
    basis = data.baseline[WARMUP:]
    result = {}
    for i, (arm, member) in enumerate(zip(ARMS, MEMBER_IDS, strict=True)):
        manifest = {
            "schemaVersion": "bayn.recursive-candidate-manifest.v1",
            "candidateId": member,
            "cohortId": COHORT,
            "cohortDigest": record["cohortDigest"],
            "generation": 1,
            "family": "intraday-loggrowth",
            "universe": list(STOCKS),
            "parameters": {
                "architecture": "attention",
                "track": "B",
                "holdingsSessions": STAGGER * TRANCHES,
                "rollingFitSessions": SESSIONS,  # Expanding fit, bounded by the registered tape.
                "refitEverySessions": REFIT,
                "varianceShareCapBps": round(CAP * 10_000),
                "strategySourceSha256": binding["source_bundle_sha256"],
                "packSha256": binding["archive_sha256"],
            },
            "oneWaySlippageBps": 5,
            "impactCoeffBps": 10,
            "targetAumUsd": 250_000,
            "referenceAdvUsd": adv,
            "cohortAlphaNumerator": cohort["alphaNumerator"],
            "cohortAlphaDenominator": cohort["alphaDenominator"],
            "bornAt": born,
            "evaluationMode": "retrospective-only",
        }
        input_path = output / f"{member}.input.json"
        save(
            input_path,
            {
                "manifest": manifest,
                "registeredCohort": cohort,
                "candidateReturns": gross[i].tolist(),
                "familyReturnMatrix": gross.tolist(),
                "candidateDailyTurnover": turnover[i].tolist(),
                "familyDailyTurnoverMatrix": turnover.tolist(),
                "incumbentSleeveReturns": basis.T.tolist(),
                "incumbentPortfolioReturns": basis.mean(axis=1).tolist(),
                "totalTrialsEvaluated": len(ARMS),
                "cpcvDesign": {"testGroups": 3, "purgeBars": PURGE, "embargoBars": EMBARGO},
            },
        )
        attempt = subprocess.run(
            ["bun", "--no-install", DISCOVERY, str(input_path), "--registry", str(registry)],
            cwd=ROOT.parent,
            capture_output=True,
            check=False,
        )
        if attempt.returncode:
            row = classify_discovery_failure(attempt, cash=not gross[i].any())
            save(output / f"{member}.json", row)
            result[arm] = {"status": row["status"], "reason": row["reason"]}
            continue
        row = json.loads(attempt.stdout)
        if (
            row["grantsLiveCapitalAuthority"] is not False
            or row["prospectivePromoted"]
            or row["prospectiveSelectorEValue"] is not None
        ):
            raise ValueError("retrospective evidence cannot grant prospective or live authority")
        (output / f"{member}.json").write_bytes(attempt.stdout)
        result[arm] = {
            key: row[key] for key in ("verdict", "rejectionReasons", "prospectivePromoted", "prospectiveSelectorEValue")
        }
    return {
        "registry_sha256": digest(registry),
        "cohort_digest": record["cohortDigest"],
        "reference_adv_usd": adv,
        "reference_stocks": names,
        "arms": result,
    }


def allocator(output, data, net):
    dates = data.dates[WARMUP:]
    carry = data.carry[WARMUP:].copy()
    carry[0] = 0
    peers, evidence = peer_paths(dates)
    candidate = (EXPERIMENT, net[ARMS.index(PRIMARY)])
    scenarios = {
        "control": (),
        "alpha50": peers[:1],
        "alpha58": peers[1:],
        "incumbent_stack": peers,
        "standalone": (candidate,),
        "all_three": (*peers, candidate),
    }
    results = {}
    for name, extras in scenarios.items():
        sessions = run_shadow(output, name, shadow_input(dates, data.baseline[WARMUP:], carry, additional=extras))
        results[name] = int(sessions[-1]["closingWealthMicros"])
    scale = 252 * 10_000 / len(dates)

    def lift(treatment, control="control"):
        return math.log(results[treatment] / results[control]) * scale

    def correlation(a, b):
        return float(np.corrcoef(a, b)[0, 1]) if a.std() > 0 and b.std() > 0 else None

    return {
        "peer_artifacts": evidence,
        "annualized_log_lift_bp": {name: lift(name) for name in scenarios if name != "control"}
        | {"alpha62_increment_over_both": lift("all_three", "incumbent_stack")},
        "closing_wealth_micros": {name: str(value) for name, value in results.items()},
        "rho_5bp": {
            arm: {peer: correlation(series, other) for peer, other in peers}
            for arm, series in zip(ARMS, net, strict=True)
        },
    }


def run(work):
    data, gpu, canonical, transport, paths, probes = verify_result(work)
    out = work / "formal"
    out.mkdir(mode=0o700)
    u = gpu["training_utilization"]
    busy = u["samples_gpu_busy_at_least_90pct"] >= MIN_BUSY_SAMPLES and all(
        gpu["trajectories"][i * len(SEEDS)]["tensor_core_kernel_samples"] for i in range(len(ARMS))
    )
    tensor = u["tensor_counter"]
    saturated = (
        busy
        and tensor["samples_at_least_90pct"] >= MIN_BUSY_SAMPLES
        and tensor["p10_pct"] is not None
        and tensor["p10_pct"] >= BUSY_THRESHOLD
    )
    report = {
        "schema": "bayn.research.alpha62.formal.v1",
        "binding": gpu["binding"],
        "cuda_sha256": transport["files"]["gpu.json"],
        "canonical_sha256": gpu["canonical_sha256"],
        "gate_counts": {"passed": sum(canonical["dev_gates"].values()), "total": len(CANONICAL_GATES)},
        "prefix_checks": probes,
        "full_phase_execution": gpu["phases_with_fills"] == [STAGGER] * len(ARMS),
        "all_fold_phases_trade": all(
            r["phases_with_train_fills"] == r["phases_with_test_fills"] == STAGGER * len(ARMS) for r in gpu["folds"]
        ),
        "observed_busy_cuda_training": busy,
        "tensor_core_saturation_verified": saturated,
        "download_within_60s": 0 < transport["download_seconds"] < 60,
        "strict_replay_parity": all(err <= STRICT_REPLAY_PARITY for err in gpu["parity"].values()),
        "recursive": discovery(work, out, data, paths, gpu["binding"]),
        "shadow": allocator(out, data, paths["pooled_5bp"]),
        "authority_state": "OBSERVE",
        "sealed_looks": 0,
    }
    save(out / "formal.json", report)
    return report


def publish(work):
    _, gpu, _, transport, _, _ = verify_result(work)
    out = work / "formal"
    formal = read(out / "formal.json")
    if formal["cuda_sha256"] != transport["files"]["gpu.json"] or formal["binding"] != gpu["binding"]:
        raise ValueError("formal receipts do not bind the same CUDA run")
    run_prefix = "bayn-research-experiments/alpha62/cuda-graph-repeat"
    result_prefix = "bayn-research-results/ALPHA-62/cuda-graph-repeat"
    members = {}
    for name in ("result.zip", "transport.json", *OUTPUTS):
        path = work / "cuda" / name
        members[name] = upload(
            path.read_bytes(),
            result_prefix if name == "canonical.json" else run_prefix,
            name,
            "application/octet-stream",
        )
    formal_files = {path.name: read(path) for path in sorted(out.glob("*.json"))}
    registry = read(work / "registry" / "registry.json")
    contents = canonical_json_dumps({"formal": formal_files, "registry": registry}).encode()
    members["formal.json.gz"] = upload(
        gzip.compress(contents, mtime=0), run_prefix, "formal.json.gz", "application/gzip"
    )
    bundle = work / "source.bundle"
    if bundle.is_file():
        members["source.bundle"] = upload(bundle.read_bytes(), run_prefix, "source.bundle", "application/octet-stream")
    annex = registration_bytes(checked_registration()["execution_annexes"][REPEAT])
    members["compute-annex.json"] = upload(annex, run_prefix, "compute-annex.json", "application/json")
    index = upload(canonical_json_dumps(members).encode(), result_prefix, "artifact-index.json", "application/json")
    save(work / "published.json", {"index": index, "objects": members})
    return index


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("command", choices=("register", "evaluate", "publish"))
    parser.add_argument("work", type=Path)
    args = parser.parse_args()
    work = args.work.resolve()
    if args.command == "register":
        register(work / "registry", cohort_id=COHORT, member_ids=MEMBER_IDS)
    elif args.command == "evaluate":
        print(json.dumps(run(work), indent=2))
    else:
        print(json.dumps(publish(work), indent=2))


if __name__ == "__main__":
    main()
