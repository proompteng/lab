"""Verify ALPHA-47 readbacks, evaluate the full formal cohort, and publish private evidence."""

import argparse
import gzip
import hashlib
import json
import math
import re
import subprocess
from functools import partial
from pathlib import Path

import numpy as np

from bayn_research.data.alpha34_equities import DEV_END, STOCKS
from bayn_research.data.alpha44 import load_panel
from bayn_research.experiments.alpha33_publish import upload
from bayn_research.experiments.alpha42_eval import write_json
from bayn_research.experiments.alpha42_formal import (
    ADV_SESSIONS,
    DISCOVERY,
    SHADOW,
    _matches_accelerator,
    bun,
    reference_adv,
    register,
    shadow_input,
)
from bayn_research.experiments.alpha47_protocol import (
    BOOTSTRAP_SEED,
    COHORT,
    CONTROL,
    CONTROL_SHARPE,
    CONTROL_TOLERANCE,
    COSTS,
    EXPERIMENT,
    FOLD_COSTS,
    GROUPS,
    LABELS,
    MEMBERS,
    PRIMARY,
    STUDY_SCHEMA,
    TEST_GROUPS,
    registration,
)
from bayn_research.experiments.discovery import discovery_paths
from bayn_research.experiments.layout import archived_revision, committed_study_bytes
from bayn_research.experiments.run_alpha42 import LEASE_MINUTES
from bayn_research.experiments.run_alpha47 import OUTPUTS, REGISTRATION, SRC, WORKER_SOURCES
from bayn_research.models.alpha42_features import (
    BLOCK_LENGTH,
    BOOTSTRAP_DRAWS,
    CADENCE,
    EMBARGO,
    FIT_HISTORY,
    MAX_DIAGONAL_SHARE,
    PURGE,
    REFIT_EVERY,
    SEEDS,
    WARMUP,
)
from bayn_research.playground.colab_runner import AUTO_ACCELERATORS, AUTO_SHAPES, CHUNK_BYTES
from bayn_research.playground.dev_pack import ROOT, open_pack, sha256_file
from bayn_research.validation.cpcv import compute_pbo, deflated_sharpe_ratio, generate_cpcv_splits
from bayn_research.validation.portfolio import performance

PRIMARY_INDEX = LABELS.index(PRIMARY)
TOLERANCE = 5e-7  # ALPHA-42 uses a float32 orthonormal basis and target arithmetic.


def read_json(path):
    return json.loads(path.read_bytes())


def verify_source(binding):
    commit = binding["source_commit"]
    if not re.fullmatch(r"[a-f0-9]{40}", commit):
        raise ValueError("expected the complete scored Git commit")
    # A squash merge need not preserve ancestry. Read and hash the scored Git object itself.
    subprocess.run(["git", "cat-file", "-e", f"{commit}^{{commit}}"], cwd=ROOT, check=True)

    def git_file(path):
        return subprocess.check_output(["git", "show", f"{commit}:{path}"], cwd=ROOT)

    reg = committed_study_bytes(archived_revision(), REGISTRATION, cwd=ROOT)
    if hashlib.sha256(reg).hexdigest() != binding["preregistration_sha256"] or json.loads(reg) != registration():
        raise ValueError("CUDA evidence differs from the archived ALPHA-47 registration")
    digest = hashlib.sha256()
    for path in WORKER_SOURCES:
        name = f"{SRC}/bayn_research/{path}"
        digest.update(name.encode() + b"\0" + hashlib.sha256(git_file(name)).digest())
    if digest.hexdigest() != binding["source_bundle_sha256"]:
        raise ValueError("scored commit differs from the isolated CUDA bundle")


def verify_run_row(row, sessions):
    fit = row["fitting"]
    tau = np.asarray(fit["final_tau_bp"])
    if (
        fit["warmup_decisions"] <= 0
        or fit["last_warmup_decision_index"] + CADENCE + 1 >= WARMUP - PURGE
        or not any(fit["refit_decisions"])
        or tau.shape != (2, len(SEEDS))
        or not (np.isfinite(tau) & (tau > 0)).all()
    ):
        raise ValueError("missing causal expert training evidence")
    limits = {"gross": 1 + TOLERANCE, "dollar": TOLERANCE, "sector_beta": TOLERANCE, "unavailable": 0}
    limits["diagonal_share"] = MAX_DIAGONAL_SHARE + TOLERANCE
    if any(not 0 <= row["constraints"][name] <= limit for name, limit in limits.items()):
        raise ValueError(f"ALPHA-47 target violated a constraint: {row['constraints']}")
    boot = row["bootstrap"]
    if (
        boot["draws"] != BOOTSTRAP_DRAWS
        or boot["mean_block"] != BLOCK_LENGTH
        or boot["seed"] != BOOTSTRAP_SEED
        or boot["sessions"] != sessions
        or boot["costs"] != list(FOLD_COSTS)
        or boot["pooled_and_native_family_sizes"] != [len(LABELS), len(LABELS) * CADENCE]
    ):
        raise ValueError("missing synchronized CUDA resampling evidence")
    for family in ("phase_pooled_arms", "all_native_phases"):
        for stat in ("white_rc_p", "hansen_spa_p"):
            p = boot[family][stat]
            if len(p) != len(FOLD_COSTS) or not all(0 < value <= 1 for value in p):
                raise ValueError(f"invalid CUDA resampling p-values: {family}/{stat}")


def verify_paths(paths, gpu, canonical, dates):
    splits = generate_cpcv_splits(len(dates), GROUPS, TEST_GROUPS, PURGE, EMBARGO)
    if len(gpu["folds"]) != len(splits):
        raise ValueError("CUDA receipt omitted a CPCV split")
    verify_run_row(gpu, len(dates))
    for split, row in zip(splits, gpu["folds"], strict=True):
        if row["split"] != split.split_id or row["test_groups"] != list(split.test_groups):
            raise ValueError("CUDA fold does not match the registered split")
        verify_run_row(row, len(split.test_indices))

    phase_zero, pooled = paths["phase_zero"], paths["phase_pooled"]
    shape = (len(LABELS), len(COSTS), len(dates))
    phase_shape = (CADENCE, len(LABELS), len(COSTS))
    native_shape = (len(splits), CADENCE, len(LABELS), len(FOLD_COSTS))
    pooled_shape = (len(splits), len(FOLD_COSTS), len(LABELS))
    if (
        not np.array_equal(paths["dates"], dates)
        or paths["arms"].tolist() != list(LABELS)
        or paths["costs"].tolist() != list(COSTS)
        or any(x.shape != shape or not np.isfinite(x).all() for x in (phase_zero, pooled))
        or paths["phase_fills"].shape != phase_shape
        or paths["phase_sharpe"].shape != phase_shape
        or (paths["phase_fills"] < 0).any()
        or paths["phase_pooled_full_sharpe"].shape != shape[:2]
    ):
        raise ValueError("missing full-tape arm, phase, fee or date evidence")
    complete = True
    for kind in ("train", "test"):
        sharpes, fills, aggregate = (
            paths[f"native_{kind}_sharpe"],
            paths[f"native_{kind}_fills"],
            paths[f"pooled_{kind}_sharpe"],
        )
        if sharpes.shape != native_shape or fills.shape != native_shape or aggregate.shape != pooled_shape:
            raise ValueError("missing native or phase-pooled CPCV cells")
        if (fills < 0).any():
            raise ValueError("negative CUDA fill count")
        complete = complete and bool(np.isfinite(sharpes).all() and (fills > 0).all())
    if complete != gpu["complete_folds"]:
        raise ValueError("native completeness contradicts its fill and Sharpe evidence")
    for i, bp in enumerate(FOLD_COSTS):
        train, test = (paths[f"pooled_{kind}_sharpe"][:, i] for kind in ("train", "test"))
        finite = np.isfinite(train).all() and np.isfinite(test).all()
        pbo = compute_pbo(train, test, LABELS).pbo if finite else None
        row = gpu["phase_pooled_cpcv"][str(bp)]
        full = paths["phase_pooled_full_sharpe"][:, COSTS.index(bp)] / math.sqrt(252)
        dispersion = float(full.std(ddof=1)) if np.isfinite(full).all() else 0.0
        dsr, _ = deflated_sharpe_ratio(pooled[PRIMARY_INDEX, COSTS.index(bp)], len(LABELS), dispersion)
        if pbo != row["pbo"] or (
            dsr != row["dsr"] and (dsr is None or row["dsr"] is None or not math.isclose(dsr, row["dsr"]))
        ):
            raise ValueError(f"native PBO or DSR contradicts the readback at {bp} bp")
    for bp, returns in zip(COSTS, phase_zero[PRIMARY_INDEX], strict=True):
        for key, value in performance(returns, 252).items():
            other = canonical["cost_surface"][str(bp)][key]
            if value != other and (value is None or other is None or not math.isclose(value, other, abs_tol=1e-11)):
                raise ValueError(f"canonical replay disagrees with CUDA at {bp} bp: {key}")
    measured = {
        str(bp): performance(phase_zero[LABELS.index(CONTROL), COSTS.index(bp)], 252)["sharpe"] for bp in CONTROL_SHARPE
    }
    for bp, sr in measured.items():
        if sr is None or not math.isclose(sr, gpu["control_phase_zero_sharpe"][bp], rel_tol=1e-9, abs_tol=1e-11):
            raise ValueError("control evidence disagrees with the CUDA phase-zero path")
    control_pass = all(abs(measured[str(bp)] - ref) <= CONTROL_TOLERANCE for bp, ref in CONTROL_SHARPE.items())
    if control_pass != gpu["control_reproduced"]:
        raise ValueError("control gate disagrees with the preregistered tolerance")
    return phase_zero, pooled, float((paths["phase_fills"] > 0).mean())


def validate(pack_path, inputs, cuda):
    transport = read_json(cuda / "transport.json")
    if (
        transport["lease_minutes"] != LEASE_MINUTES
        or transport["chunk_bytes"] != CHUNK_BYTES
        or transport["poll_seconds"] != 60
        or transport["runtimes_after_cleanup"] != []
        or set(transport["files"]) != set(OUTPUTS)
        or any(sha256_file(cuda / name) != digest for name, digest in transport["files"].items())
    ):
        raise ValueError("changed or incomplete readback evidence")
    gpu, canonical = (read_json(cuda / name) for name in ("gpu.json", "canonical.json"))
    spec, binding, prereg = transport["runtime_spec"], gpu["binding"], canonical["preregistration"]
    parity = gpu["replay_parity_max"]
    if (
        spec["variant"] != "VARIANT_GPU"
        or spec["accelerator"] not in AUTO_ACCELERATORS
        or spec["shape"] not in AUTO_SHAPES
        or not _matches_accelerator(spec["accelerator"], gpu["device"])
        or gpu["schema"] != STUDY_SCHEMA
        or not gpu["cuda"]
        or gpu["arms"] != list(LABELS)
        or gpu["seeds"] != list(SEEDS)
        or gpu["phases"] != list(range(CADENCE))
        or gpu["primary"] != PRIMARY
        or gpu["authority_state"] != "OBSERVE"
        or gpu["sealed_looks"] != 0
        or gpu["crypto_observations"] != 0
        or gpu["canonical_sha256"] != transport["files"]["canonical.json"]
        or set(parity) != {"returns", "turnover", "short_borrow"}
        or any(not 0 <= value <= 1e-12 for value in parity.values())
        or canonical["universe"] != list(STOCKS)
        or canonical["experiment_id"] != EXPERIMENT
        or canonical["max_date"] != DEV_END
        or canonical["eligible_to_request_sealed"]
        or canonical["git_commit"] != binding["source_commit"]
        or canonical["source_archive_manifest_sha256"] != binding["pack_sha256"]
        or prereg["selected"] != PRIMARY
        or prereg["phase_period"] != CADENCE
        or prereg["cpcv_groups"] != GROUPS
        or prereg["cpcv_test_groups"] != TEST_GROUPS
        or prereg["purge_sessions"] != PURGE
        or prereg["embargo_sessions"] != EMBARGO
        or prereg["missing_quote_policy"] != registration()["execution"]["missing_quote_policy"]
        or set(prereg["trial_path_sha256"]) != set(LABELS)
    ):
        raise ValueError("canonical replay and CUDA receipt do not bind the complete preregistration")
    verify_source(binding)
    pack = open_pack(pack_path, binding["pack_sha256"])
    if (
        pack.manifest["kind"] != "archive"
        or pack.manifest["files"]["daily.npz"] != binding["daily_sha256"]
        or any(binding[key] != value for key, value in read_json(inputs / "inputs.json").items())
        or sha256_file(inputs / "calendar.parquet") != binding["calendar_sha256"]
    ):
        raise ValueError("ALPHA-47 receipt does not match the authenticated development inputs")
    panel = load_panel(inputs / "panel.npz", binding["panel_sha256"])
    with np.load(cuda / "phases.npz", allow_pickle=False) as paths:
        zero, pooled, coverage = verify_paths(paths, gpu, canonical, panel.dates[WARMUP:])
        turnover = paths["daily_turnover"]
    with np.load(cuda / "checkpoint.npz", allow_pickle=False) as checkpoint:
        if set(checkpoint.files) != {"embed", "attention", "regime", "gate", "residual", "score", "log_tau"} or any(
            x.shape[0] != 2 * len(SEEDS) or not np.isfinite(x).all() for x in checkpoint.values()
        ):
            raise ValueError("missing finite checkpoint states for the ten trained policies")
    return panel, gpu, canonical, zero, pooled, turnover, coverage


def evaluate(pack, inputs, cuda, registry, output):
    panel, gpu, canonical, zero, pooled, turnover, coverage = validate(pack, inputs, cuda)
    binding = gpu["binding"]
    lookup = registry / "registry.json"
    (record,) = read_json(lookup)["records"]
    born = (registry / "born-at.txt").read_text().strip()
    cohort = record["cohort"]
    if (
        sha256_file(lookup) != binding["registry_sha256"]
        or sha256_file(registry / "born-at.txt") != binding["formal_birth_sha256"]
        or cohort["memberIds"] != list(MEMBERS)
        or cohort["cohortId"] != COHORT
        or record["committedAt"] >= born
    ):
        raise ValueError("formal cohort must be the prescore registry for all 12 arms")

    output.mkdir(mode=0o700)
    dates, baseline = panel.dates[WARMUP:], panel.baseline[WARMUP:]
    shy = panel.shy[WARMUP:, 3]
    carry = np.r_[0, shy[1:] / shy[:-1] - 1]
    adv, stock_count = reference_adv(panel.stocks[WARMUP - ADV_SESSIONS : WARMUP])
    family = pooled[:, COSTS.index(0)]
    recursive = {}
    for i, (label, candidate) in enumerate(zip(LABELS, MEMBERS, strict=True)):
        request = output / f"{candidate}.input.json"
        write_json(
            request,
            {
                "manifest": {
                    "schemaVersion": "bayn.recursive-candidate-manifest.v1",
                    "candidateId": candidate,
                    "cohortId": COHORT,
                    "cohortDigest": record["cohortDigest"],
                    "generation": 1,
                    "family": "intraday-loggrowth",
                    "universe": STOCKS,
                    "parameters": {
                        "architecture": "attention",
                        "track": "B",
                        "holdingsSessions": CADENCE,
                        "rollingFitSessions": FIT_HISTORY,
                        "refitEverySessions": REFIT_EVERY,
                        "varianceShareCapBps": round(MAX_DIAGONAL_SHARE * 10_000),
                        "strategySourceSha256": binding["source_bundle_sha256"],
                        "packSha256": binding["pack_sha256"],
                    },
                    "oneWaySlippageBps": 5,
                    "impactCoeffBps": 10,
                    "targetAumUsd": 250_000,
                    "referenceAdvUsd": adv,
                    "cohortAlphaNumerator": cohort["alphaNumerator"],
                    "cohortAlphaDenominator": cohort["alphaDenominator"],
                    "bornAt": born,
                    "evaluationMode": "retrospective-only",
                },
                "registeredCohort": cohort,
                **discovery_paths(family, turnover, i),
                "incumbentSleeveReturns": baseline.T.tolist(),
                "incumbentPortfolioReturns": baseline.mean(axis=1).tolist(),
                "totalTrialsEvaluated": len(LABELS),
                "cpcvDesign": {"testGroups": TEST_GROUPS, "purgeBars": PURGE, "embargoBars": EMBARGO},
            },
        )
        raw = bun(DISCOVERY, request, "--registry", lookup)
        result = json.loads(raw)
        if (
            result["grantsLiveCapitalAuthority"] is not False
            or result["prospectivePromoted"] is not False
            or result["prospectiveSelectorEValue"] is not None
        ):
            raise ValueError("retrospective evidence cannot confer authority or supply prospective e-BH")
        (output / f"{candidate}.json").write_bytes(raw)
        recursive[label] = {key: result[key] for key in ("verdict", "rejectionReasons", "prospectivePromoted")}
    replays = {}
    primary = pooled[PRIMARY_INDEX, COSTS.index(5)]
    for mode, extra in (("control", None), ("treatment", primary)):
        request = output / f"shadow-{mode}.input.json"
        write_json(request, shadow_input(dates, baseline, carry, extra, experiment=EXPERIMENT))
        raw = bun(SHADOW, "--input", request)
        result = json.loads(raw)
        if result["grantsLiveCapitalAuthority"] is not False or len(result["snapshots"]) != len(dates):
            raise ValueError("formal shadow lacks sessions or claims authority")
        (output / f"shadow-{mode}.json").write_bytes(raw)
        replays[mode] = result["snapshots"]
    control, treatment = (int(replays[mode][-1]["closingWealthMicros"]) for mode in ("control", "treatment"))
    lift = math.log(treatment / control)
    correlations = np.corrcoef(np.column_stack((primary, baseline)).T)[0, 1:].tolist()
    native = {
        label: {str(bp): performance(path, 252) for bp, path in zip(COSTS, row, strict=True)}
        for label, row in zip(LABELS, pooled, strict=True)
    }
    thresholds = registration()["gates"]
    pbo_dsr = gpu["phase_pooled_cpcv"]
    phases = canonical["stress"]["phase_average"]
    causal = [row["causality"] for row in (gpu, *gpu["folds"])]
    price_prefix = all(row["prices"]["bitwise_prefix"] and row["prices"]["paths_changed"] > 0 for row in causal)
    filing_prefix = all(
        row["filings"]["bitwise_prefix"]
        and row["filings"]["paths_changed"] > 0
        and row["filings"]["price_only_changed"] == 0
        for row in causal
    )
    summary = {
        "schema": "bayn.research.alpha47.formal.v1",
        "source_commit": binding["source_commit"],
        "canonical_sha256": sha256_file(cuda / "canonical.json"),
        "registry_sha256": binding["registry_sha256"],
        "cohort_digest": record["cohortDigest"],
        "authority_state": "OBSERVE",
        "sealed_looks": 0,
        "verdict": "NO_PROMOTION",
        "recursive": recursive,
        "capacity_reference": {"adv_usd": adv, "trailing_sessions": ADV_SESSIONS, "stock_count": stock_count},
        "shadow": {
            "control_terminal_wealth_micros": str(control),
            "treatment_terminal_wealth_micros": str(treatment),
            "marginal_log_growth": lift,
            "annualized_marginal_log_growth_bp": lift * 252 / len(dates) * 10_000,
            "candidate_allocated_sessions": sum(
                int(item["openingPlan"]["experimentWeightMicros"]) > 0 for item in replays["treatment"]
            ),
        },
        "phase_zero": {
            label: {str(bp): performance(path, 252) for bp, path in zip(COSTS, row, strict=True)}
            for label, row in zip(LABELS, zero, strict=True)
        },
        "phase_pooled": native,
        "phase_pooled_cpcv": pbo_dsr,
        "phase_pooled_primary_correlations_5bp": correlations,
        "phase_coverage": coverage,
        "canonical_gates": canonical["dev_gates"],
        "gates": {
            "sharpe_5bp": native[PRIMARY]["5"]["sharpe"] is not None
            and native[PRIMARY]["5"]["sharpe"] >= thresholds["sharpe_5bp_min"],
            "sharpe_10bp": native[PRIMARY]["10"]["sharpe"] is not None
            and native[PRIMARY]["10"]["sharpe"] >= thresholds["sharpe_10bp_min"],
            "orthogonality": all(
                abs(value) < thresholds["absolute_benchmark_correlation_lt"] for value in correlations
            ),
            "complete_folds": gpu["complete_folds"],
            "finite_pbo": all(row["pbo"] is not None for row in pbo_dsr.values()),
            "pbo": all(row["pbo"] is not None and row["pbo"] <= thresholds["pbo_max"] for row in pbo_dsr.values()),
            "dsr": all(row["dsr"] is not None and row["dsr"] >= thresholds["dsr_min"] for row in pbo_dsr.values()),
            "all_native_phases": coverage == 1.0,
            "all_shifted_canonical_phases": len(phases.get("phase_sharpes_5bp", [])) == CADENCE,
            "price_prefix_bitwise": price_prefix,
            "filing_prefix_bitwise": filing_prefix,
            "reproduced_alpha42_control": gpu["control_reproduced"],
            "positive_shadow_marginal_log_growth": lift > 0,
            "prospective_e_bh": recursive[PRIMARY]["prospectivePromoted"],
        },
    }
    write_json(output / "formal.json", summary)
    return summary


def publish(cuda, registry, output, index):
    transport, formal = read_json(cuda / "transport.json"), read_json(output / "formal.json")
    preregistration = REGISTRATION.read_bytes()
    if (
        formal["canonical_sha256"] != sha256_file(cuda / "canonical.json")
        or formal["registry_sha256"] != sha256_file(registry / "registry.json")
        or any(sha256_file(cuda / name) != digest for name, digest in transport["files"].items())
        or hashlib.sha256(preregistration).hexdigest()
        != read_json(cuda / "gpu.json")["binding"]["preregistration_sha256"]
    ):
        raise ValueError("cannot publish changed evidence")
    prefix = f"bayn-research-results/{EXPERIMENT}"
    artifacts = {
        name: upload(
            (cuda / name).read_bytes(),
            prefix,
            name,
            "application/json" if name.endswith(".json") else "application/octet-stream",
        )
        for name in (*OUTPUTS, "transport.json")
    }
    files = {
        subdir: {p.name: read_json(p) for p in sorted(directory.glob("*.json"))}
        for subdir, directory in (("registry", registry), ("formal", output))
    }
    files["born_at"] = (registry / "born-at.txt").read_text().strip()
    data = gzip.compress(json.dumps(files, sort_keys=True, allow_nan=False).encode(), mtime=0)
    artifacts["formal"] = upload(data, prefix, "formal.json.gz", "application/gzip")
    artifacts["preregistration"] = upload(preregistration, prefix, "preregistration.json", "application/json")
    write_json(index, artifacts)
    return artifacts


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    sub = parser.add_subparsers(dest="command", required=True)
    commands = {
        "register": (("registry",), partial(register, cohort_id=COHORT, member_ids=MEMBERS)),
        "evaluate": (("pack", "inputs", "cuda", "registry", "output"), evaluate),
        "publish": (("cuda", "registry", "output", "index"), publish),
    }
    for name, (fields, _) in commands.items():
        child = sub.add_parser(name)
        for field in fields:
            child.add_argument(field, type=lambda path: Path(path).resolve())
    args = parser.parse_args()
    fields, run = commands[args.command]
    result = run(*(getattr(args, field) for field in fields))
    if result is not None:
        print(json.dumps(result, allow_nan=False, indent=2))


if __name__ == "__main__":
    main()
