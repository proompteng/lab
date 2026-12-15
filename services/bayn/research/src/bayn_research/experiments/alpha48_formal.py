"""Verify ALPHA-48 readback, run both unchanged formal CLIs, and publish private evidence."""

import argparse
import gzip
import json
import math
from dataclasses import replace
from pathlib import Path

import numpy as np

from bayn_research.data.alpha34_equities import DEV_END, STOCKS
from bayn_research.data.alpha48 import load_inputs
from bayn_research.experiments.alpha33_publish import upload
from bayn_research.experiments.alpha42_eval import write_json
from bayn_research.experiments.alpha42_formal import ADV_SESSIONS, DISCOVERY, bun, reference_adv
from bayn_research.experiments.alpha48_protocol import (
    COHORT,
    COSTS,
    EXPERIMENT,
    FIT_COSTS,
    GATES,
    LABELS,
    MEMBERS,
    PHASES,
    PRIMARY,
)
from bayn_research.experiments.discovery import discovery_paths
from bayn_research.experiments.run_alpha39 import _bun, _comparison, _shadow_request
from bayn_research.experiments.run_alpha48 import FILES, REGISTRATION
from bayn_research.models.alpha42_features import (
    CADENCE,
    EMBARGO,
    FIT_HISTORY,
    MAX_DIAGONAL_SHARE,
    PURGE,
    REFIT_EVERY,
    WARMUP,
)
from bayn_research.playground.dev_pack import sha256_file
from bayn_research.playground.store import upload_receipt


def read_json(path):
    return json.loads(path.read_bytes())


def readback(work: Path):
    binding = read_json(work / "binding.json")
    cuda, registry = work / "cuda", work / "registry"
    transport = read_json(cuda / "transport.json")
    canonical, gpu = (read_json(cuda / name) for name in ("canonical.json", "gpu.json"))
    if (
        canonical["git_commit"] != binding["source_commit"]
        or canonical["experiment_id"] != EXPERIMENT
        or canonical["max_date"] != DEV_END
        or canonical["universe"] != list(STOCKS)
        or canonical["source_archive_manifest_sha256"] != binding["pack_sha256"]
        or canonical["preregistration"]["selected"] != PRIMARY
        or canonical["preregistration"]["strategy_sha256"] != binding["worker_sha256"]
        or canonical["preregistration"]["cpcv_test_groups"] != 3
        or canonical["preregistration"]["phase_period"] != len(PHASES)
        or not canonical["preregistration"].get("missing_quote_policy")
        or canonical["eligible_to_request_sealed"]
        or gpu["binding"] != binding
        or gpu["authority_state"] != "OBSERVE"
        or gpu["sealed_looks"] != 0
        or gpu["crypto_observations"] != 0
        or len(gpu["folds"]) != 20
        or set(gpu["native_cpcv"]) != {str(bp) for bp in FIT_COSTS}
        or any(len(canonical["cpcv"][str(bp)]["selected_test_sharpe"]) != 20 for bp in FIT_COSTS)
        or not 0 <= gpu["canonical_phase0_max_daily_difference"] <= 1e-11
        or gpu["encoding"]["precision"] not in {"float32", "bfloat16"}
        or transport["device"]["name"] != gpu["device"]
        or transport["device"]["cuda"] != gpu["cuda"]
        or transport["precision"] != gpu["encoding"]["precision"]
        or transport["lease_minutes"] != 60
        or transport["chunk_bytes"] != 180 * 1024
        or transport["poll_seconds"] != 60
        or transport["runtimes_after_cleanup"] != []
        or not (transport["session_deleted"] and transport["runtime_deleted"])
        or set(transport["files"]) != set(FILES)
        or any(sha256_file(cuda / name) != transport["files"][name] for name in FILES)
        or sha256_file(REGISTRATION) != binding["preregistration_sha256"]
        or sha256_file(registry / "registry.json") != binding["registry_sha256"]
        or sha256_file(registry / "born-at.txt") != binding["birth_sha256"]
    ):
        raise ValueError("unbound ALPHA-48 CUDA, canonical or formal registration evidence")
    return binding, canonical, gpu


def gates(canonical, gpu, recursive, shadow):
    def passed(value, predicate):
        return isinstance(value, int | float) and math.isfinite(value) and predicate(value)

    primary = gpu["native"]["phase_average_sharpe"][LABELS.index(PRIMARY)]
    folds = tuple(gpu["native_cpcv"].values())
    sections = (gpu["native"], *gpu["folds"])
    filing = {
        kind: all(
            all(
                section["filing_prefix"][kind][key]
                for key in ("bitwise_equal_prefix", "unexposed_arms_bitwise_equal", "exposed_arms_changed")
            )
            for section in sections
        )
        for kind in ("xbrl", "sec")
    }
    return {
        "phase_sharpe_5bp": passed(primary[COSTS.index(5)], lambda s: s >= GATES["sharpe_5bp"]),
        "phase_sharpe_10bp": passed(primary[COSTS.index(10)], lambda s: s >= GATES["sharpe_10bp"]),
        "native_complete_folds": all(
            row["complete_folds"] and passed(row["pbo"], lambda p: 0 <= p <= 1) for row in folds
        ),
        "native_pbo": all(passed(row["pbo"], lambda p: p <= GATES["pbo_max"]) for row in folds),
        "native_dsr": all(passed(row["dsr"], lambda p: p >= GATES["dsr_min"]) for row in folds),
        "incumbent_correlation": all(
            passed(r, lambda x: abs(x) < GATES["incumbent_abs_rho_lt"])
            for r in gpu["native"]["phase_average_primary_5bp_correlations"]
        ),
        "all_native_phases_traded": min(gpu["native"]["min_executions_by_arm"]) > 0
        and all(min(f["min_test_executions_by_arm"]) > 0 for f in gpu["folds"]),
        "native_constraints": all(
            s["constraints"]["max_dollar_residual"] < 1e-6
            and s["constraints"]["max_sector_or_beta_residual"] < 1e-6
            and s["constraints"]["max_diagonal_share"] <= MAX_DIAGONAL_SHARE + 1e-6
            and s["constraints"]["max_gross"] <= 1 + 1e-12
            for s in sections
        ),
        "price_prefix": len(gpu["price_prefix"]) == 23
        and all(probe["all_arms_and_phases_bitwise_equal"] for probe in gpu["price_prefix"]),
        "xbrl_prefix": filing["xbrl"],
        "sec_prefix": filing["sec"],
        "shadow_positive": float(shadow["exact_marginal_log_growth"]) > GATES["shadow_marginal_log_growth_gt"],
        "recursive_retrospective": recursive["verdict"] == "DEV_DIAGNOSTIC_ONLY",
        "canonical": canonical["dev_gates"],
    }


def evaluate(work: Path):
    binding, canonical, gpu = readback(work)
    panel, filings = load_inputs(work, binding)
    registry = work / "registry"
    lookup = registry / "registry.json"
    (record,) = read_json(lookup)["records"]
    cohort = record["cohort"]
    born = (registry / "born-at.txt").read_text().strip()
    if cohort["cohortId"] != COHORT or tuple(cohort["memberIds"]) != MEMBERS or born <= record["committedAt"]:
        raise ValueError("wrong retrospective registry, or candidate birth does not follow the committed cohort")
    dates, baseline = panel.dates[WARMUP:], panel.baseline[WARMUP:]
    carry_closes = panel.shy[WARMUP - 1 :, 3]
    carry = carry_closes[1:] / carry_closes[:-1] - 1
    adv, count = reference_adv(panel.stocks[WARMUP - ADV_SESSIONS : WARMUP])
    with np.load(work / "cuda" / "returns.npz", allow_pickle=False) as data:
        family, turnover = data["family"], data["daily_turnover"]
        if (
            not np.array_equal(data["dates"], dates)
            or data["arms"].tolist() != list(LABELS)
            or data["costs"].tolist() != [0, 5]
            or family.shape != (len(LABELS), 2, len(dates))
            or not np.isfinite(family).all()
            or (family <= -1).any()
        ):
            raise ValueError("CUDA return paths do not cover the registered family and dates")
    output = work / "formal"
    output.mkdir(mode=0o700)
    gross = family[:, 0]
    incumbents = baseline.T.tolist()
    base = baseline.mean(axis=1).tolist()
    results = {}
    for i, (label, key) in enumerate(zip(LABELS, MEMBERS, strict=True)):
        manifest = {
            "schemaVersion": "bayn.recursive-candidate-manifest.v1",
            "candidateId": key,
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
                "strategySourceSha256": binding["worker_sha256"],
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
        request = output / f"{key}.input.json"
        write_json(
            request,
            {
                "manifest": manifest,
                "registeredCohort": cohort,
                **discovery_paths(gross, turnover, i),
                "incumbentSleeveReturns": incumbents,
                "incumbentPortfolioReturns": base,
                "totalTrialsEvaluated": len(MEMBERS),
                "cpcvDesign": {"testGroups": 3, "purgeBars": PURGE, "embargoBars": EMBARGO},
            },
        )
        raw = bun(DISCOVERY, request, "--registry", lookup)
        (output / f"{key}.json").write_bytes(raw)
        result = json.loads(raw)
        if (
            result["grantsLiveCapitalAuthority"] is not False
            or result["prospectivePromoted"]
            or result["prospectiveSelectorEValue"] is not None
        ):
            raise ValueError("retrospective evaluation cannot mint prospective evidence or live authority")
        results[label] = {k: result[k] for k in ("verdict", "prospectiveSelectorEValue", "rejectionReasons")}

    primary = family[LABELS.index(PRIMARY), 1]
    first = int(np.flatnonzero(primary != 0)[0])
    review = replace(filings, dates=dates, baseline=baseline)
    shadow = {}
    for label, include in (("control", False), ("treatment", True)):
        request = output / f"shadow-{label}.input.json"
        write_json(
            request, _shadow_request(review, primary, first, include=include, experiment=EXPERIMENT, carry=carry)
        )
        shadow[label] = _bun("run-meta-allocator-shadow.ts", output / f"shadow-{label}.json", "--input", request)
    comparison = _comparison(shadow["control"], shadow["treatment"], dates, first, experiment=EXPERIMENT)
    summary = {
        "schema": "bayn.research.alpha48.formal.v1",
        "authority_state": "OBSERVE",
        "sealed_looks": 0,
        "source_commit": binding["source_commit"],
        "cohort_digest": record["cohortDigest"],
        "canonical_sha256": sha256_file(work / "cuda" / "canonical.json"),
        "gpu_sha256": sha256_file(work / "cuda" / "gpu.json"),
        "registry_sha256": binding["registry_sha256"],
        "capacity_reference": {"adv_usd": adv, "stock_count": count, "trailing_sessions": ADV_SESSIONS},
        "recursive": results,
        "shadow": comparison
        | {
            "first_nonzero_session": str(dates[first]),
            "annualized_marginal_log_growth_bp": float(comparison["exact_marginal_log_growth"])
            * 252
            / len(dates)
            * 10_000,
        },
        "gates": gates(canonical, gpu, results[PRIMARY], comparison),
    }
    write_json(output / "formal.json", summary)


def publish(work: Path):
    binding, _, _ = readback(work)
    cuda, formal, registry = (work / name for name in ("cuda", "formal", "registry"))
    summary = read_json(formal / "formal.json")
    if (
        summary["gpu_sha256"] != sha256_file(cuda / "gpu.json")
        or summary["canonical_sha256"] != sha256_file(cuda / "canonical.json")
        or summary["registry_sha256"] != binding["registry_sha256"]
    ):
        raise ValueError("formal CLI evidence is not bound to the verified CUDA receipts")
    canonical = cuda / "canonical.json"
    index = {"canonical": {"uri": upload_receipt(canonical, EXPERIMENT), "sha256": sha256_file(canonical)}}
    prefix = f"bayn-research-results/{EXPERIMENT}"
    types = {".json": "application/json", ".log": "text/plain"}
    for path in (
        work / "binding.json",
        *(cuda / name for name in FILES if name != canonical.name),
        cuda / "transport.json",
    ):
        index[path.name] = upload(
            path.read_bytes(), prefix, path.name, types.get(path.suffix, "application/octet-stream")
        )
    proof = {
        directory.name: {file.name: read_json(file) for file in sorted(directory.glob("*.json"))}
        for directory in (formal, registry)
    }
    proof["birth"] = (registry / "born-at.txt").read_text().strip()
    raw = gzip.compress(json.dumps(proof, sort_keys=True, allow_nan=False).encode(), mtime=0)
    index["formal"] = upload(raw, prefix, "formal.json.gz", "application/gzip")
    write_json(work / "artifacts.json", index)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("command", choices=("evaluate", "publish"))
    parser.add_argument("work", type=Path)
    args = parser.parse_args()
    (evaluate if args.command == "evaluate" else publish)(args.work)
