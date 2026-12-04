"""Audit turnover-weighted discovery and matched OBSERVE-only MetaAllocator paths."""

import argparse
import gzip
import json
import math
from pathlib import Path
from statistics import median

import numpy as np

from bayn_research.data.alpha34_equities import DEV_END
from bayn_research.experiments.alpha33_publish import upload
from bayn_research.experiments.alpha42_eval import write_json
from bayn_research.experiments.alpha42_formal import _matches_accelerator, shadow_input
from bayn_research.experiments.alpha44_formal import (
    formal_replays,
    read_json,
    run_shadow,
    verify_bootstrap,
    verify_source,
)
from bayn_research.experiments.alpha50_formal import cpcv_cost
from bayn_research.experiments.alpha56_formal import registered_alpha50
from bayn_research.experiments.alpha65_inputs import load_inputs
from bayn_research.experiments.alpha65_protocol import (
    BLOCK_LENGTH,
    BOOTSTRAP_DRAWS,
    BOOTSTRAP_SEED,
    COHORT,
    CONTROL_TOLERANCE,
    COSTS,
    EXPERIMENT,
    GPU_SPECS,
    GROUPS,
    LABELS,
    MEMBER_IDS,
    SCHEMA,
    TEST_GROUPS,
)
from bayn_research.experiments.run_alpha44 import bundle
from bayn_research.experiments.run_alpha65 import ALPHA65
from bayn_research.models.alpha42_features import CADENCE, EMBARGO, FIT_HISTORY, PURGE, REFIT_EVERY, SEEDS, WARMUP
from bayn_research.playground.dev_pack import SHA256, sha256_file
from bayn_research.validation.cpcv import deflated_sharpe_ratio, generate_cpcv_splits
from bayn_research.validation.portfolio import performance

ASSESS = (5, 10)
STRESSES = ("phase_average", "inverse_vol_20", "ex_top_1", "one_day_execution_lag")
PROBES = {"stock_prices", "spy", "macro_v3", "original_xbrl"}
GATES = {
    "cpcvPboPassed",
    "dsrPassed",
    "incrementalLogGrowthPassed",
    "marginalOrthogonalityPassed",
    "capacityPassed",
}


def admitted(inputs, cuda):
    transport, gpu = (read_json(cuda / name) for name in ("transport.json", "gpu.json"))
    spec, binding = transport["runtime_spec"], gpu["binding"]
    result = cuda / "result.zip"
    if (
        spec["variant"] != "VARIANT_GPU"
        or (spec["accelerator"], spec["shape"]) not in GPU_SPECS
        or not _matches_accelerator(spec["accelerator"], gpu["device"])
        or transport["runtimes_after_cleanup"] != []
        or transport["result_bytes"] != result.stat().st_size
        or transport["result_sha256"] != sha256_file(result)
        or set(ALPHA65.outputs) != transport["files"].keys()
        or any(sha256_file(cuda / name) != digest for name, digest in transport["files"].items())
        or gpu["schema"] != SCHEMA
        or gpu["authority_state"] != "OBSERVE"
        or gpu["sealed_looks"] != 0
        or gpu["crypto_observations"] != 0
        or gpu["arms"] != list(LABELS)
        or gpu["seeds"] != list(SEEDS)
        or gpu["training_dtype"] != "bfloat16"
        or gpu["replay_dtype"] != "float64"
        or not 0 < gpu["cuda_event_minutes"] <= 60
        or gpu["review"][-1] != DEV_END
        or not 0 <= gpu["full"]["legacy_control"]["maximum_daily_return_error"] <= CONTROL_TOLERANCE
        or any(binding[key] != value for key, value in read_json(inputs / "inputs.json").items())
    ):
        raise ValueError("research receipt does not bind the registered, cleaned-up CUDA workload")
    verify_source(binding, study=ALPHA65)
    util = [int(line) for line in (cuda / "gpu-utilization.csv").read_text().splitlines() if line]
    if (
        not util
        or any(not 0 <= value <= 100 for value in util)
        or len(util) != gpu["gpu_utilization_samples"]
        or median(util) != gpu["gpu_utilization_median"]
    ):
        raise ValueError("CUDA utilization evidence does not match the recorded samples")
    panel, _, _, old = load_inputs(inputs, binding)
    dates = panel.dates[WARMUP:]
    folds = generate_cpcv_splits(len(dates), GROUPS, TEST_GROUPS, PURGE, EMBARGO)
    for row, split in zip([gpu["full"], *gpu["folds"]], [None, *folds], strict=True):
        expected_groups = [] if split is None else list(split.test_groups)
        expected_id = None if split is None else split.split_id
        expected_samples = len(dates) if split is None else len(split.test_indices)
        if (
            row["split"] != expected_id
            or row["test_groups"] != expected_groups
            or row["test_phase_min_executions"] <= 0
            or row["test_seed_phase_min_executions"] <= 0
            or [item["origin"] for item in row["refits"]] != dates[::REFIT_EVERY].tolist()
            or [len(items) for items in row["checkpoint_sha256"]] != [1, *[len(SEEDS)] * 3]
            or any(not SHA256.fullmatch(d) for digests in row["checkpoint_sha256"] for d in digests)
        ):
            raise ValueError(f"incomplete CUDA phase, seed or refit evidence: split {expected_id}")
        verify_bootstrap(row["bootstrap"], expected_samples)
        expected_probes = 3 if split is None else 1
        for name in PROBES:
            cases = [entry for entry in row["prefix"] if entry["kind"] == name]
            if len(cases) != expected_probes or any(
                not SHA256.fullmatch(entry["prefix_sha256"])
                or len(entry["changed_targets_by_arm"]) != len(LABELS)
                or min(entry["changed_targets_by_arm"]) <= 0
                for entry in cases
            ):
                raise ValueError(f"incomplete {name} causal prefix audit in {expected_id}")
    with np.load(cuda / "paths.npz", allow_pickle=False) as data:
        arrays = {name: data[name] for name in data.files}
    shapes = {
        "phase_returns": (len(LABELS), CADENCE, len(COSTS), len(dates)),
        "formal_turnover": (len(LABELS), len(dates)),
        "matched_turnover": (len(LABELS), len(dates)),
        "seed_sharpe": (len(LABELS), len(SEEDS), len(ASSESS)),
        "fold_train_sharpe": (len(folds), len(ASSESS), len(LABELS)),
        "fold_test_sharpe": (len(folds), len(ASSESS), len(LABELS)),
        "fold_seed_test_sharpe": (len(folds), len(LABELS) * len(SEEDS), len(ASSESS)),
        **dict.fromkeys(STRESSES, (len(LABELS), len(ASSESS), len(dates))),
    }
    if (
        not np.array_equal(arrays["dates"], dates)
        or arrays["arms"].tolist() != list(LABELS)
        or arrays["costs"].tolist() != list(COSTS)
        or any(arrays[key].shape != shape or not np.isfinite(arrays[key]).all() for key, shape in shapes.items())
        or (arrays["phase_returns"] <= -1).any()
        or (arrays["formal_turnover"] < 0).any()
    ):
        raise ValueError("invalid ALPHA-65 returns, turnover or fold arrays")
    return panel, gpu, old[COSTS.index(5)], arrays


def paired_ci(diff):
    """Paired stationary blocks of daily log-wealth differences, in annualized bp."""
    rng = np.random.default_rng(BOOTSTRAP_SEED)
    n = len(diff)
    position = np.arange(n)
    samples = []
    for begin in range(0, BOOTSTRAP_DRAWS, 256):
        shape = (min(256, BOOTSTRAP_DRAWS - begin), n)
        start = rng.integers(n, size=shape)
        restart = rng.random(shape) < 1 / BLOCK_LENGTH
        restart[:, 0] = True
        last = np.maximum.accumulate(np.where(restart, position, 0), axis=1)
        index = (np.take_along_axis(start, last, axis=1) + position - last) % n
        samples.append(diff[index].mean(axis=1))
    scale = 252 * 10_000
    return {
        "bp_per_year": float(diff.mean() * scale),
        "ci_95_bp_per_year": (np.quantile(np.concatenate(samples), [0.025, 0.975]) * scale).tolist(),
    }


def shadow_comparisons(panel, paths, leader, frozen, directory, formal):
    dates = panel.dates[WARMUP:]
    reference = panel.baseline[WARMUP:]
    shy = panel.shy[WARMUP:, 3]
    carry = np.r_[0, shy[1:] / shy[:-1] - 1]
    selected, matched = paths[leader], paths[0]
    controls = (("ALPHA-58", frozen),)
    matched_controls = (("ALPHA-58", matched),)
    treatment = (EXPERIMENT, selected)
    shadows = {
        mode: run_shadow(directory, mode, shadow_input(dates, reference, carry, additional=extras))
        for mode, extras in {
            "frozen-alpha58": controls,
            "add-to-frozen-alpha58": (*controls, treatment),
            "matched-alpha58": matched_controls,
            "add-to-matched-alpha58": (*matched_controls, treatment),
        }.items()
    }
    shadows.update(
        {mode: read_json(directory / f"shadow-{mode}.json")["snapshots"] for mode in ("control", "treatment")}
    )

    def logs(snapshots):
        wealth = np.r_[100_000_000_000, [int(row["closingWealthMicros"]) for row in snapshots]]
        return np.log(wealth[1:] / wealth[:-1])

    comparisons = {}
    for low, high in (
        ("control", "treatment"),
        ("frozen-alpha58", "add-to-frozen-alpha58"),
        ("matched-alpha58", "add-to-matched-alpha58"),
    ):
        comparisons[f"{high}_vs_{low}"] = paired_ci(logs(shadows[high]) - logs(shadows[low]))
    if not math.isclose(
        comparisons["treatment_vs_control"]["bp_per_year"],
        formal["shadow"]["annualized_marginal_log_growth_bp"],
        abs_tol=1e-9,
    ):
        raise ValueError("paired shadow logs do not telescope to the allocator's exact terminal wealth")
    peer, peer_evidence = registered_alpha50(dates)
    return {
        "correlations": {
            "rho_ALPHA58": rho(selected, frozen),
            "rho_ALPHA50": rho(selected, peer),
            "rho_B0": rho(selected, reference[:, 0]),
            "rho_MacroV3": rho(selected, reference[:, 1]),
        },
        "alpha50_source": peer_evidence,
        "terminal_wealth_micros": {mode: rows[-1]["closingWealthMicros"] for mode, rows in shadows.items()},
        "comparisons": comparisons,
    }


def rho(left, right):
    return float(np.corrcoef(left, right)[0, 1]) if left.std() and right.std() else None


def cost_report(net, train, test, leader):
    cost_index = [COSTS.index(bp) for bp in ASSESS]
    stats = [[performance(path, 252) for path in series] for series in net]
    cpcv = {str(bp): cpcv_cost(train[:, j], test[:, j], labels=LABELS, primary=leader) for j, bp in enumerate(ASSESS)}
    dsr = []
    for i in cost_index:
        dispersion = (net[:, i].mean(axis=-1) / net[:, i].std(axis=-1, ddof=1)).std(ddof=1)
        dsr.append([deflated_sharpe_ratio(path, len(LABELS), dispersion)[0] for path in net[:, i]])
    return (
        dict(zip(LABELS, stats, strict=True)),
        cpcv,
        {str(bp): values for bp, values in zip(ASSESS, dsr, strict=True)},
    )


def evaluate(inputs, cuda, registry, output):
    panel, gpu, frozen, arrays = admitted(inputs, cuda)
    pool = arrays["phase_returns"].mean(axis=1)
    f5 = COSTS.index(5)
    candidate_ranks = [performance(path, 252)["sharpe"] for path in pool[1:, f5]]
    if any(s is None for s in candidate_ranks):
        raise ValueError("selection requires a finite Sharpe for all three scaling arm ensembles")
    leader = int(np.argmax(candidate_ranks)) + 1
    formal = formal_replays(
        panel,
        pool[:, 0],
        pool[leader, f5],
        registry,
        output,
        gpu["binding"],
        study=ALPHA65,
        cohort_id=COHORT,
        member_ids=MEMBER_IDS,
        policy_parameters=[
            {
                "architecture": architecture,
                "track": "B",
                "holdingsSessions": CADENCE,
                "rollingFitSessions": FIT_HISTORY,
                "refitEverySessions": REFIT_EVERY,
                "varianceShareCapBps": 1000,
            }
            for architecture in ("attention", "bilinear", "bilinear", "attention")
        ],
        daily_turnover=arrays["formal_turnover"],
    )
    for label, row in formal["recursive"].items():
        if not GATES.issubset(row.get("gates", {})) or row["prospectivePromoted"]:
            raise ValueError(f"missing structured retrospective recursive discovery verdict: {label}")
    costs, cpcv, dsr = cost_report(pool, arrays["fold_train_sharpe"], arrays["fold_test_sharpe"], leader)
    shadow = shadow_comparisons(panel, pool[:, f5], leader, frozen, output, formal)
    reference = panel.baseline[WARMUP:]
    stress = {
        name: {
            str(fee): performance(path, 252)
            | {"rho_B0": rho(path, reference[:, 0]), "rho_MacroV3": rho(path, reference[:, 1])}
            for fee, path in zip(ASSESS, arrays[name][leader], strict=True)
        }
        for name in STRESSES
    }
    summary = {
        "schema": "bayn.research.alpha65.formal.v1",
        "source_commit": gpu["binding"]["source_commit"],
        "authority_state": "OBSERVE",
        "sealed_looks": 0,
        "verdict": "NO_PROMOTION",
        "selected_scaling_arm": LABELS[leader],
        "gpu_sha256": sha256_file(cuda / "gpu.json"),
        "path_sha256": sha256_file(cuda / "paths.npz"),
        "costs_bp": COSTS,
        "phase_pooled_cost_surface": costs,
        "cpcv": cpcv,
        "dsr": dsr,
        "annualized_phase_pooled_turnover_5bp": (252 * arrays["matched_turnover"].mean(axis=-1)).tolist(),
        "seed_sharpe_5_10": arrays["seed_sharpe"].tolist(),
        "stress": stress,
        "raw_log_growth_lift_vs_matched_control": {
            label: paired_ci(np.log1p(pool[i, f5]) - np.log1p(pool[0, f5]))
            for i, label in enumerate(LABELS[1:], start=1)
        },
        **formal,
        "matched_shadow": shadow,
    }
    write_json(output / "formal.json", summary)
    return summary


def stage(inputs, registry, output):
    """Freeze private source/input bytes separately from any run or economic result."""
    payload, binding, _ = bundle(inputs, study=ALPHA65)
    record = read_json(registry / "registration.json")
    born_at = (registry / "born-at.txt").read_text().strip()
    if (
        record["cohort"]["cohortId"] != COHORT
        or record["cohort"]["memberIds"] != list(MEMBER_IDS)
        or not record["committedAt"] < born_at
    ):
        raise ValueError("not the registered ALPHA-65 cohort")
    prefix = f"bayn-research-results/{EXPERIMENT}"
    packet = upload(payload.packed, prefix, "cuda-inputs.zip", "application/zip")
    if packet["sha256"] != payload.sha256:
        raise ValueError("S3 readback did not preserve the prepared CUDA payload")
    proof = {
        "schema": "bayn.research.alpha65.preexecution.v1",
        "authority_state": "OBSERVE",
        "cuda_executed": False,
        "crypto_observations": 0,
        "sealed_looks": 0,
        "binding": binding,
        "payload": packet,
        "registry": read_json(registry / "registry.json"),
        "born_at": born_at,
    }
    data = json.dumps(proof, sort_keys=True, separators=(",", ":"), allow_nan=False).encode()
    artifact = upload(data, prefix, "preexecution.json", "application/json")
    write_json(output, {"artifact": artifact, "payload": packet, "source_commit": binding["source_commit"]})
    return artifact


def publish(inputs, cuda, registry, formal, output):
    report = read_json(formal / "formal.json")
    _, gpu, _, _ = admitted(inputs, cuda)
    if (
        report["gpu_sha256"] != sha256_file(cuda / "gpu.json")
        or report["source_commit"] != gpu["binding"]["source_commit"]
    ):
        raise ValueError("formal output does not bind the verified CUDA receipt")
    prefix = f"bayn-research-results/{EXPERIMENT}"
    objects = {
        name: upload((cuda / name).read_bytes(), prefix, name, content_type)
        for name, content_type in {
            "result.zip": "application/zip",
            "transport.json": "application/json",
        }.items()
    }
    bundles = {
        folder.name: {p.name: read_json(p) for p in sorted(folder.glob("*.json"))} for folder in (registry, formal)
    }
    bundles["inputs"] = read_json(inputs / "inputs.json")
    payload = gzip.compress(
        json.dumps(bundles, sort_keys=True, separators=(",", ":"), allow_nan=False).encode(), mtime=0
    )
    objects["formal"] = upload(payload, prefix, "formal.json.gz", "application/gzip")
    raw = json.dumps(objects, sort_keys=True, separators=(",", ":")).encode()
    proof = {"index": upload(raw, prefix, "artifact-index.json", "application/json"), "objects": objects}
    write_json(output, proof)
    return proof


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    sub = parser.add_subparsers(dest="command", required=True)
    commands = {
        "stage": (("inputs", "registry", "output"), stage),
        "evaluate": (("inputs", "cuda", "registry", "output"), evaluate),
        "publish": (("inputs", "cuda", "registry", "formal", "output"), publish),
    }
    for name, (fields, _) in commands.items():
        cmd = sub.add_parser(name)
        for field in fields:
            cmd.add_argument(field, type=lambda value: Path(value).resolve())
    args = parser.parse_args()
    fields, execute = commands[args.command]
    result = execute(*(getattr(args, field) for field in fields))
    print(json.dumps(result, indent=2, allow_nan=False))


if __name__ == "__main__":
    main()
