"""Bind ALPHA-44 live CUDA evidence, apply the formal Bayn CLIs and publish private proof."""

from __future__ import annotations

import argparse
import gzip
import hashlib
import json
import math
import subprocess
from datetime import datetime
from pathlib import Path

import numpy as np

from bayn_research.data.alpha34_equities import STOCKS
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
from bayn_research.experiments.alpha44_protocol import (
    ARMS,
    BLOCK_LENGTH,
    BOOTSTRAP_DRAWS,
    BOOTSTRAP_SEED,
    COSTS,
    EMBARGO,
    EXPERIMENT,
    GROUPS,
    LABELS,
    NATIVE_BOOKS,
    PILLAR_HISTORY,
    PRIMARY,
    PURGE,
    TEST_GROUPS,
    VOL_RANGE,
    WARMUP,
)
from bayn_research.experiments.layout import archived_revision, committed_study_bytes
from bayn_research.experiments.run_alpha42 import LEASE_MINUTES
from bayn_research.experiments.run_alpha44 import ALPHA44, OUTPUTS, SRC
from bayn_research.playground.colab_runner import AUTO_ACCELERATORS, AUTO_SHAPES, CHUNK_BYTES
from bayn_research.playground.dev_pack import ROOT, open_pack, sha256_file
from bayn_research.validation.cpcv import generate_cpcv_splits
from bayn_research.validation.portfolio import performance

COHORT = "alpha44-dev-retrospective"
MEMBER_IDS = tuple(f"{EXPERIMENT}-{i:02d}" for i in range(1, len(ARMS) + 1))
PRIMARY_INDEX = ARMS.index(PRIMARY)


def read_json(path):
    return json.loads(path.read_bytes())


def register_cohort(directory):
    register(directory, cohort_id=COHORT, member_ids=MEMBER_IDS)


def verify_bootstrap(bootstrap, sessions):
    if (
        bootstrap["draws"] != BOOTSTRAP_DRAWS
        or bootstrap["mean_block"] != BLOCK_LENGTH
        or bootstrap["seed"] != BOOTSTRAP_SEED
        or bootstrap["sessions"] != sessions
    ):
        raise ValueError("missing registered synchronized CUDA bootstrap")
    for family in ("phase_pooled_arms", "all_native_phases"):
        for test in ("white_rc_p_5_10", "hansen_spa_p_5_10"):
            values = bootstrap[family][test]
            if len(values) != 2 or any(not 0 < value <= 1 for value in values):
                raise ValueError(f"invalid CUDA bootstrap p-values: {family}/{test}")


def verify_source(binding, *, study=ALPHA44):
    commit = binding["source_commit"]
    subprocess.run(["git", "merge-base", "--is-ancestor", commit, "HEAD"], check=True, cwd=ROOT)
    digest = hashlib.sha256()
    for module in study.sources:
        name = f"{SRC}/bayn_research/{module}"
        raw = subprocess.check_output(["git", "show", f"{commit}:{name}"], cwd=ROOT)
        digest.update(name.encode() + b"\0" + hashlib.sha256(raw).digest())
    reg = committed_study_bytes(archived_revision(), study.registration_path, cwd=ROOT)
    if (
        digest.hexdigest() != binding["source_bundle_sha256"]
        or hashlib.sha256(reg).hexdigest() != binding["preregistration_sha256"]
        or reg != study.registration_path.read_bytes()
    ):
        raise ValueError("CUDA evidence differs from the scored source or archived registration")


def validate(pack_path, inputs, cuda):
    transport = read_json(cuda / "transport.json")
    gpu, receipt = (read_json(cuda / name) for name in ("gpu.json", "canonical.json"))
    spec, binding = transport["runtime_spec"], gpu["binding"]
    prereg = receipt["preregistration"]
    if (
        transport["lease_minutes"] != LEASE_MINUTES
        or transport["chunk_bytes"] != CHUNK_BYTES
        or transport["runtimes_after_cleanup"] != []
        or set(transport["files"]) != set(OUTPUTS)
        or any(sha256_file(cuda / name) != digest for name, digest in transport["files"].items())
        or spec["variant"] != "VARIANT_GPU"
        or spec["accelerator"] not in AUTO_ACCELERATORS
        or spec["shape"] not in AUTO_SHAPES
        or not _matches_accelerator(spec["accelerator"], gpu["device"])
        or not gpu["cuda"]
        or gpu["primary"] != PRIMARY.label
        or gpu["arms"] != list(LABELS)
        or gpu["authority_state"] != "OBSERVE"
        or gpu["sealed_looks"] != 0
        or gpu["crypto_observations"] != 0
        or gpu["schema"] != "bayn.research.alpha44.cuda.v1"
        or gpu["git_preregistration_before_score"] != binding["source_commit"]
        or gpu["canonical_sha256"] != transport["files"]["canonical.json"]
        or set(gpu["replay_parity"]) != {"returns", "turnover", "short_borrow"}
        or any(not 0 <= error <= 1e-12 for error in gpu["replay_parity"].values())
        or not 0 <= gpu["phase_zero_target_max_abs_error"] <= 1e-11
        or receipt["git_commit"] != binding["source_commit"]
        or receipt["experiment_id"] != EXPERIMENT
        or receipt["universe"] != list(STOCKS)
        or prereg["selected"] != PRIMARY.label
        or prereg["phase_period"] != PRIMARY.cadence
        or prereg["cpcv_groups"] != GROUPS
        or prereg["cpcv_test_groups"] != TEST_GROUPS
        or prereg["purge_sessions"] != PURGE
        or prereg["embargo_sessions"] != EMBARGO
        or "missing_quote_policy" not in prereg
        or set(prereg["trial_path_sha256"]) != set(LABELS)
    ):
        raise ValueError("live CUDA transport or canonical receipt does not bind ALPHA-44")
    verify_source(binding)
    pack = open_pack(pack_path, binding["pack_sha256"])
    if (
        pack.manifest["kind"] != "archive"
        or pack.manifest["files"]["daily.npz"] != binding["daily_sha256"]
        or any(binding[key] != value for key, value in read_json(inputs / "inputs.json").items())
    ):
        raise ValueError("CUDA evidence does not bind the admitted development archive and accounting panel")
    panel = load_panel(inputs / "panel.npz", binding["panel_sha256"])
    dates = panel.dates[WARMUP:]
    n = len(dates)
    folds = generate_cpcv_splits(n, GROUPS, TEST_GROUPS, PURGE, EMBARGO)
    expected_books = [[i, offset] for i, arm in enumerate(ARMS) for offset in range(arm.cadence)]
    if len(gpu["folds"]) != len(folds) or gpu["phase_books"] != expected_books or not gpu["complete_folds"]:
        raise ValueError("CUDA evidence must cover the full native phase grid in every fold")
    verify_bootstrap(gpu["bootstrap"], n)
    with np.load(cuda / "phases.npz", allow_pickle=False) as phases:
        daily_turnover = phases["daily_turnover"]
        family, pooled = phases["family"], phases["phase_pooled_family"]
        expected = (len(ARMS), len(COSTS), n)
        if (
            not np.array_equal(phases["dates"], dates)
            or phases["arms"].tolist() != list(LABELS)
            or phases["costs"].tolist() != list(COSTS)
            or any(data.shape != expected or not np.isfinite(data).all() for data in (family, pooled))
            or phases["phase_full_sharpe"].shape != (NATIVE_BOOKS, len(COSTS))
            or not np.isfinite(phases["phase_full_sharpe"]).all()
            or phases["phase_full_executions"].shape != (NATIVE_BOOKS, len(COSTS))
            or (phases["phase_full_executions"] <= 0).any()
        ):
            raise ValueError("CUDA returns omit a registered arm, phase or date")
        for split, row in zip(folds, gpu["folds"], strict=True):
            verify_bootstrap(row["bootstrap"], len(split.test_indices))
            prefix = f"fold_{split.split_id}"
            counts = phases[f"{prefix}_trades"]
            sharpes = [phases[f"{prefix}_{mode}"] for mode in ("train", "test")]
            if (
                row["split"] != split.split_id
                or row["test_groups"] != list(split.test_groups)
                or not row["complete"]
                or row["min_train_executions"] <= 0
                or counts.shape != (NATIVE_BOOKS, 2)
                or counts.min() <= 0
                or counts.min() != row["min_test_executions"]
                or any(surface.shape != counts.shape or not np.isfinite(surface).all() for surface in sharpes)
            ):
                raise ValueError(f"CUDA fold {split.split_id} is incomplete or all cash")
    for bp, path in zip(COSTS, family[PRIMARY_INDEX], strict=True):
        expected = receipt["cost_surface"][str(bp)]
        for key, actual in performance(path, 252).items():
            value = expected[key]
            if actual != value and (
                actual is None
                or value is None
                or not math.isclose(
                    actual,
                    value,
                    rel_tol=1e-9,
                    abs_tol=1e-11,
                )
            ):
                raise ValueError(f"CUDA next-open and canonical replay disagree: {bp} bp {key}")
    return transport, gpu, receipt, panel, family, pooled, daily_turnover


def classify_discovery_failure(result: subprocess.CompletedProcess, *, cash: bool) -> dict:
    """Retain an actual DSR rejection of a cash arm without declaring it scored."""
    reason = "DSR undefined for zero-variance return series"
    message = (result.stdout + result.stderr).decode("utf-8", errors="replace")
    if result.returncode != 1 or not cash or reason not in message:
        raise RuntimeError(f"recursive discovery exited {result.returncode}: {message}")
    return {
        "status": "cli_rejected",
        "reason": reason,
        "exit_code": result.returncode,
        "diagnostic": message,
    }


def checked_daily_turnover(paths, annual):
    if "daily_turnover" not in paths:
        raise ValueError("missing zero-fee daily_turnover")
    daily = paths["daily_turnover"]
    if (
        daily.ndim != 2
        or daily.shape[0] != len(annual)
        or not daily.shape[1]
        or not np.isfinite(daily).all()
        or (daily < 0).any()
        or not np.allclose(daily.mean(axis=1, dtype=float) * 252, annual, rtol=1e-6, atol=1e-10)
    ):
        raise ValueError("daily_turnover must reproduce annual zero-fee traded notional")
    return daily


def pooled_daily_turnover(paths):
    annual = paths["phase_full_turnover"][:, :, COSTS.index(0)].mean(axis=1)
    return checked_daily_turnover(paths, annual)


def formal_replays(
    panel,
    zero_fee,
    primary_5bp,
    registered,
    directory,
    binding,
    *,
    study,
    cohort_id,
    member_ids,
    policy_parameters,
    daily_turnover,
):
    registry = registered / "registry.json"
    (record,) = read_json(registry)["records"]
    born = (registered / "born-at.txt").read_text().strip()
    cohort = record["cohort"]
    if (
        tuple(cohort["memberIds"]) != member_ids
        or cohort["cohortId"] != cohort_id
        or not datetime.fromisoformat(record["committedAt"]) < datetime.fromisoformat(born)
    ):
        raise ValueError("formal evidence must bind the complete cohort and its candidate birth")
    directory.mkdir(mode=0o700)
    dates, reference = panel.dates[study.warmup :], panel.baseline[study.warmup :]
    shy = panel.shy[study.warmup :, 3]
    carry = np.r_[0, shy[1:] / shy[:-1] - 1]
    adv, stocks = reference_adv(panel.stocks[study.warmup - ADV_SESSIONS : study.warmup])
    zero_fee_rows = zero_fee.tolist()  # Still charges borrow; the formal CLI adds its own execution model.
    turnover_array = np.asarray(daily_turnover, dtype=np.float64)
    if (
        turnover_array.shape != np.asarray(zero_fee).shape
        or not (np.isfinite(turnover_array) & (turnover_array >= 0)).all()
    ):
        raise ValueError("daily_turnover must align with zero_fee and contain finite non-negative traded NAV fractions")
    turnover_rows = turnover_array.tolist()
    discovery = {}
    for i, (label, candidate, parameters) in enumerate(zip(study.labels, member_ids, policy_parameters, strict=True)):
        path = directory / f"{candidate}.input.json"
        manifest = {
            "schemaVersion": "bayn.recursive-candidate-manifest.v1",
            "candidateId": candidate,
            "cohortId": cohort_id,
            "cohortDigest": record["cohortDigest"],
            "generation": 1,
            "family": "intraday-loggrowth",
            "universe": STOCKS,
            "parameters": {
                **parameters,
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
        }
        payload = {
            "manifest": manifest,
            "registeredCohort": cohort,
            "candidateReturns": zero_fee_rows[i],
            "familyReturnMatrix": zero_fee_rows,
            "candidateDailyTurnover": turnover_rows[i],
            "familyDailyTurnoverMatrix": turnover_rows,
            "incumbentSleeveReturns": reference.T.tolist(),
            "incumbentPortfolioReturns": reference.mean(axis=1).tolist(),
            "totalTrialsEvaluated": len(study.labels),
            "cpcvDesign": {"testGroups": TEST_GROUPS, "purgeBars": PURGE, "embargoBars": EMBARGO},
        }
        write_json(path, payload)
        attempt = subprocess.run(
            ["bun", "--no-install", DISCOVERY, str(path), "--registry", str(registry)],
            cwd=ROOT.parent,
            capture_output=True,
            check=False,
        )
        if attempt.returncode:
            failure = classify_discovery_failure(attempt, cash=not any(zero_fee_rows[i]))
            write_json(directory / f"{candidate}.json", failure)
            discovery[label] = {key: value for key, value in failure.items() if key != "diagnostic"}
            continue
        result = json.loads(attempt.stdout)
        if (
            result["grantsLiveCapitalAuthority"] is not False
            or result["prospectiveSelectorEValue"] is not None
            or result["prospectivePromoted"]
        ):
            raise ValueError("retrospective tape cannot yield prospective selector or capital authority")
        (directory / f"{candidate}.json").write_bytes(attempt.stdout)
        discovery[label] = {
            k: result[k] for k in ("verdict", "rejectionReasons", "prospectiveSelectorEValue", "prospectivePromoted")
        }

    shadows = {}
    for mode, extra in (("control", None), ("treatment", primary_5bp)):
        shadows[mode] = run_shadow(
            directory, mode, shadow_input(dates, reference, carry, extra, experiment=study.experiment)
        )
    control, treatment = (int(shadows[mode][-1]["closingWealthMicros"]) for mode in ("control", "treatment"))
    lift = math.log(treatment / control)
    return {
        "registry_sha256": sha256_file(registry),
        "cohort_digest": record["cohortDigest"],
        "capacity_reference": {"adv_usd": adv, "trailing_sessions": ADV_SESSIONS, "stock_count": stocks},
        "recursive": discovery,
        "shadow": {
            "control_terminal_wealth_micros": str(control),
            "treatment_terminal_wealth_micros": str(treatment),
            "marginal_log_growth": lift,
            "annualized_marginal_log_growth_bp": lift * 252 / len(dates) * 10_000,
            "candidate_allocated_sessions": sum(
                int(session["openingPlan"]["experimentWeightMicros"]) > 0 for session in shadows["treatment"]
            ),
        },
    }


def run_shadow(directory, mode, replay):
    path = directory / f"shadow-{mode}.input.json"
    write_json(path, replay)
    raw = bun(SHADOW, "--input", path)
    result = json.loads(raw)
    expected_dates = [session["sessionDate"] for session in replay["sessions"]]
    if (
        result["grantsLiveCapitalAuthority"] is not False
        or [session["sessionDate"] for session in result["snapshots"]] != expected_dates
    ):
        raise ValueError("missing formal shadow sessions or unexpected authority")
    (directory / f"shadow-{mode}.json").write_bytes(raw)
    return result["snapshots"]


def run_formal(pack, inputs, cuda, registered, directory):
    _, gpu, receipt, panel, family, pooled, daily_turnover = validate(pack, inputs, cuda)
    formal = formal_replays(
        panel,
        family[:, 0],
        family[PRIMARY_INDEX, COSTS.index(5)],
        registered,
        directory,
        gpu["binding"],
        study=ALPHA44,
        daily_turnover=daily_turnover,
        cohort_id=COHORT,
        member_ids=MEMBER_IDS,
        policy_parameters=[
            {
                "architecture": "linear",
                "track": "B",
                "holdingsSessions": arm.cadence,
                "rollingFitSessions": PILLAR_HISTORY,
                "refitEverySessions": 1,
                # The manifest requires this field. ALPHA-44 caps dollars, not diagonal variance.
                "varianceShareCapBps": 10_000,
            }
            for arm in ARMS
        ],
    )
    volatility = float(family[PRIMARY_INDEX, COSTS.index(5)].std(ddof=1) * math.sqrt(252))
    causal = [gpu["causality"], *(row["causality"] for row in gpu["folds"])]
    bitwise = all(
        result["future_prices_and_spy"]["bitwise_prefix"]
        and result["future_prices_and_spy"]["paths_changed_after_pivot"] > 0
        and result["future_original_filings"]["bitwise_prefix"]
        and result["future_original_filings"]["paths_changed_after_pivot"] > 0
        and result["future_original_filings"]["equal_price_family_unchanged"]
        for result in causal
    )
    canonical_stress = receipt["stress"]["phase_average"]
    gates = receipt["dev_gates"] | {
        "native_complete_folds": gpu["complete_folds"],
        "native_phase_pooled_pbo": all(
            value is not None and value <= 0.25 for value in gpu["phase_pooled_pbo"].values()
        ),
        "native_bitwise_price_and_filing_prefix": bitwise,
        "native_all_canonical_phases_executable": (
            canonical_stress["phases"] == PRIMARY.cadence and "cost_surface" in canonical_stress
        ),
        "realized_volatility_target": VOL_RANGE[0] <= volatility <= VOL_RANGE[1],
        "positive_shadow_marginal_log_growth": formal["shadow"]["marginal_log_growth"] > 0,
        "prospective_e_bh": formal["recursive"][PRIMARY.label].get("prospectivePromoted") is True,
    }
    summary = {
        "schema": "bayn.research.alpha44.formal.v1",
        "authority_state": "OBSERVE",
        "sealed_looks": 0,
        "verdict": "NO_PROMOTION",
        "source_commit": gpu["binding"]["source_commit"],
        "canonical_sha256": sha256_file(cuda / "canonical.json"),
        **formal,
        "annualized_volatility_5bp": volatility,
        "phase_zero_development": {
            label: {str(bp): performance(path, 252) for bp, path in zip(COSTS, paths, strict=True)}
            for label, paths in zip(LABELS, family, strict=True)
        },
        "phase_pooled_development": {
            label: {str(bp): performance(path, 252) for bp, path in zip(COSTS, paths, strict=True)}
            for label, paths in zip(LABELS, pooled, strict=True)
        },
        "gates": gates,
    }
    write_json(directory / "formal.json", summary)
    return summary


def publish(cuda, registry, formal, output, *, study=ALPHA44):
    transport, summary = read_json(cuda / "transport.json"), read_json(formal / "formal.json")
    if (
        summary["canonical_sha256"] != sha256_file(cuda / "canonical.json")
        or summary["registry_sha256"] != sha256_file(registry / "registry.json")
        or any(sha256_file(cuda / name) != digest for name, digest in transport["files"].items())
    ):
        raise ValueError("cannot publish changed or unbound study results")
    prefix = f"bayn-research-results/{study.experiment}"
    artifacts = {}
    for name in (*study.outputs, "transport.json"):
        content_type = "application/json" if name.endswith(".json") else "application/octet-stream"
        artifacts[name] = upload((cuda / name).read_bytes(), prefix, name, content_type)
    formal_archive = {
        role: {path.name: read_json(path) for path in sorted(folder.glob("*.json"))}
        for role, folder in (("registry", registry), ("formal", formal))
    }
    formal_archive["born_at"] = (registry / "born-at.txt").read_text().strip()
    data = gzip.compress(json.dumps(formal_archive, sort_keys=True, allow_nan=False).encode(), mtime=0)
    artifacts["formal"] = upload(data, prefix, "formal.json.gz", "application/gzip")
    artifacts["preregistration"] = upload(
        study.registration_path.read_bytes(), prefix, "preregistration.json", "application/json"
    )
    write_json(output, artifacts)
    return artifacts


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    sub = parser.add_subparsers(dest="command", required=True)
    commands = {
        "register": (("registry",), register_cohort),
        "evaluate": (("pack", "inputs", "cuda", "registered", "output"), run_formal),
        "publish": (("cuda", "registry", "formal", "output"), publish),
    }
    for name, (fields, _) in commands.items():
        cmd = sub.add_parser(name)
        for field in fields:
            cmd.add_argument(field, type=lambda value: Path(value).resolve())
    args = parser.parse_args()
    fields, run = commands[args.command]
    value = run(*(getattr(args, field) for field in fields))
    if value is not None:
        print(json.dumps(value, indent=2, allow_nan=False))


if __name__ == "__main__":
    main()
