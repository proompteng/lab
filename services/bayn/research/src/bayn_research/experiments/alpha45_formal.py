"""Bind ALPHA-45's Colab outputs to the archive, run the formal CLIs, and publish private proofs."""

from __future__ import annotations

import argparse
import gzip
import json
import math
from functools import partial
from pathlib import Path

import numpy as np

from bayn_research.data.alpha34_equities import DEV_END, STOCKS, SYMBOLS
from bayn_research.data.alpha45 import read_panel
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
from bayn_research.experiments.alpha45_protocol import (
    COSTS,
    EXPERIMENT,
    FIT_COSTS,
    LABELS,
    MIXES,
    PRIMARY,
    SCHEDULES,
    TURNOVER,
)
from bayn_research.experiments.discovery import discovery_paths
from bayn_research.experiments.run_alpha45 import FILES, POLL_SECONDS, REGISTRATION
from bayn_research.models.alpha42_features import (
    BOOTSTRAP_DRAWS,
    EMBARGO,
    FIT_HISTORY,
    MAX_DIAGONAL_SHARE,
    PURGE,
    REFIT_EVERY,
    SEEDS,
    WARMUP,
)
from bayn_research.playground.colab_runner import CHUNK_BYTES
from bayn_research.playground.dev_pack import open_pack, sha256_file
from bayn_research.playground.store import upload_receipt
from bayn_research.validation.cpcv import generate_cpcv_splits
from bayn_research.validation.portfolio import performance

COHORT = "alpha45-dev-retrospective"
MEMBERS = tuple(f"{EXPERIMENT}-{i:02}" for i in range(1, len(LABELS) + 1))


def load_results(pack_path: Path, inputs: Path, cuda: Path, registry: Path):
    transport = json.loads((cuda / "transport.json").read_bytes())
    gpu = json.loads((cuda / "gpu.json").read_bytes())
    canonical = json.loads((cuda / "canonical.json").read_bytes())
    binding = gpu["binding"]
    if (
        transport["runtimes_after_cleanup"] != []
        or transport["session_deleted"] is not True
        or transport["runtime_deleted"] is not True
        or transport["lease_minutes"] != 60
        or transport["chunk_bytes"] != CHUNK_BYTES
        or transport["poll_seconds"] != POLL_SECONDS
        or not _matches_accelerator(transport["runtime_spec"]["accelerator"], gpu["device"])
        or transport["device"]["cuda"] != gpu["cuda"]
        or transport["device"]["name"] != gpu["device"]
        or set(transport["files"]) != set(FILES)
        or any(sha256_file(cuda / f) != sha for f, sha in transport["files"].items())
        or binding != json.loads((cuda / "binding.json").read_bytes())
        or binding["preregistration_sha256"] != sha256_file(REGISTRATION)
        or binding["source_bundle_sha256"] != sha256_file(cuda / "worker.zip")
        or binding["formal_registry_sha256"] != sha256_file(registry / "registry.json")
        or binding["formal_birth_sha256"] != sha256_file(registry / "born-at.txt")
    ):
        raise ValueError("ALPHA-45 result does not bind transport, cleanup, study revision and registration")
    source = json.loads((inputs / "inputs.json").read_bytes())
    if any(binding[k] != v for k, v in source.items()):
        raise ValueError("ALPHA-45 result does not bind the admitted accounting and market packet")
    configured = canonical["preregistration"]
    if (
        canonical["experiment_id"] != EXPERIMENT
        or canonical["max_date"] != DEV_END
        or canonical["git_commit"] != binding["source_commit"]
        or canonical["source_archive_manifest_sha256"] != binding["pack_sha256"]
        or canonical["verdict"] != "NO_PROMOTION"
        or canonical["eligible_to_request_sealed"] is not False
        or configured["strategy_sha256"] != binding["source_bundle_sha256"]
        or configured["selected"] != PRIMARY
        or configured["symbols"] != list(STOCKS)
        or set(configured["trial_path_sha256"]) != set(LABELS)
        or tuple(configured["cost_bps"]) != COSTS
        or (configured["cpcv_groups"], configured["cpcv_test_groups"]) != (6, 3)
        or (configured["purge_sessions"], configured["embargo_sessions"]) != (PURGE, EMBARGO)
        or "missing_quote_policy" not in configured
        or gpu["arms"] != list(LABELS)
        or gpu["members"] != [*SEEDS, "ensemble"]
        or gpu["bootstrap"]["draws"] != BOOTSTRAP_DRAWS
        or gpu["bootstrap"]["synchronized_arms"] != list(LABELS)
        or gpu["warmup_sessions"] != WARMUP
        or len(gpu["folds"]) != 20
        or len(gpu["price_prefix"]) != 21
        or any(gpu[x] != 0 for x in ("sealed_looks", "crypto_observations", "macro_inputs", "risk_feature_inputs"))
        or any(
            section[s.name]["phases"] != s.period
            for section in (gpu["phase_replay"], *(f["schedules"] for f in gpu["folds"]))
            for s in SCHEDULES
        )
    ):
        raise ValueError("ALPHA-45 readback does not cover the registered experiment")

    pack = open_pack(pack_path, binding["pack_sha256"])
    if pack.manifest["kind"] != "archive" or binding["archive_daily_sha256"] != pack.manifest["files"]["daily.npz"]:
        raise ValueError("ALPHA-45 requires the original registered development archive")
    panel = read_panel(inputs / "panel.npz", binding["panel_sha256"])
    splits = generate_cpcv_splits(
        len(panel.dates) - WARMUP, k_test_groups=3, purge_sessions=PURGE, embargo_sessions=EMBARGO
    )
    if [(row["fold"], tuple(row["test_groups"])) for row in gpu["folds"]] != [
        (split.split_id, split.test_groups) for split in splits
    ]:
        raise ValueError("Colab result does not contain every registered CPCV split")
    with np.load(pack.path / "daily.npz", allow_pickle=False) as archive:
        universe = archive["equity_symbols"].tolist()
        if (
            not np.array_equal(archive["equity_dates"], panel.dates)
            or not np.array_equal(archive["baseline"], panel.baseline)
            or not np.array_equal(
                archive["equity_bars"][:, [universe.index(s) for s in SYMBOLS]], panel.bars, equal_nan=True
            )
        ):
            raise ValueError("ALPHA-45 calendar, bars or benchmarks do not match the authenticated pack")
    with np.load(cuda / "returns.npz", allow_pickle=False) as returns:
        dates, family, turnover = returns["dates"], returns["family"], returns["daily_turnover"]
        if (
            set(returns.files) != {"dates", "arms", "costs", "family", "daily_turnover"}
            or tuple(returns["arms"]) != LABELS
            or tuple(returns["costs"]) != (0, 5)
            or not np.array_equal(dates, panel.dates[WARMUP:])
            or family.shape != (len(LABELS), 2, len(dates))
            or not np.isfinite(family).all()
            or (family <= -1).any()
        ):
            raise ValueError("ALPHA-45 retained returns have the wrong family or calendar")
    primary = family[LABELS.index(PRIMARY), 1]
    reported = canonical["cost_surface"]["5"]["sharpe"]
    observed = performance(primary, 252)["sharpe"]
    if observed is None or reported is None or abs(observed - reported) > 1e-9:
        raise ValueError("ALPHA-45 formal series does not reproduce the canonical primary")
    return canonical, gpu, panel, family, turnover


def formal(pack: Path, inputs: Path, cuda: Path, registry: Path, output: Path) -> dict:
    canonical, gpu, panel, family, turnover = load_results(pack, inputs, cuda, registry)
    binding = gpu["binding"]
    lookup = registry / "registry.json"
    (record,) = json.loads(lookup.read_bytes())["records"]
    cohort = record["cohort"]
    birth = (registry / "born-at.txt").read_text().strip()
    if cohort["cohortId"] != COHORT or tuple(cohort["memberIds"]) != MEMBERS or birth <= record["committedAt"]:
        raise ValueError("The formal registry must precede ALPHA-45 candidate birth")
    dates, baseline = panel.dates[WARMUP:], panel.baseline[WARMUP:]
    carry_marks = panel.bars[WARMUP - 1 :, SYMBOLS.index("SHY"), 3]
    carry = carry_marks[1:] / carry_marks[:-1] - 1
    adv, count = reference_adv(panel.stocks[WARMUP - ADV_SESSIONS : WARMUP])
    output.mkdir(mode=0o700)
    recursive = {}
    gross = family[:, 0]
    for i, (label, candidate) in enumerate(zip(LABELS, MEMBERS, strict=True)):
        schedule = SCHEDULES[i // len(MIXES)]
        manifest = {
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
                "holdingsSessions": schedule.period,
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
            "bornAt": birth,
            "evaluationMode": "retrospective-only",
        }
        args = output / f"{candidate}.input.json"
        write_json(
            args,
            {
                "manifest": manifest,
                "registeredCohort": cohort,
                **discovery_paths(gross, turnover, i),
                "incumbentSleeveReturns": baseline.T.tolist(),
                "incumbentPortfolioReturns": baseline.mean(axis=1).tolist(),
                "totalTrialsEvaluated": len(MEMBERS),
                "cpcvDesign": {"testGroups": 3, "purgeBars": PURGE, "embargoBars": EMBARGO},
            },
        )
        raw = bun(DISCOVERY, args, "--registry", lookup)
        (output / f"{candidate}.json").write_bytes(raw)
        result = json.loads(raw)
        if (
            result["grantsLiveCapitalAuthority"]
            or result["prospectivePromoted"]
            or result["prospectiveSelectorEValue"] is not None
        ):
            raise ValueError("Retrospective research cannot count as prospective evidence or capital authority")
        recursive[label] = {
            k: result[k] for k in ("verdict", "prospectiveSelectorEValue", "prospectivePromoted", "rejectionReasons")
        }

    snapshots = {}
    for mode, extra in (("control", None), ("treatment", family[LABELS.index(PRIMARY), 1])):
        args = output / f"shadow-{mode}.input.json"
        write_json(args, shadow_input(dates, baseline, carry, extra, experiment=EXPERIMENT))
        raw = bun(SHADOW, "--input", args)
        result = json.loads(raw)
        if result["grantsLiveCapitalAuthority"] is not False or len(result["snapshots"]) != len(dates):
            raise ValueError("The shadow comparison must cover every review session without capital authority")
        (output / f"shadow-{mode}.json").write_bytes(raw)
        snapshots[mode] = result["snapshots"]
    control, treatment = (int(snapshots[k][-1]["closingWealthMicros"]) for k in ("control", "treatment"))
    lift = math.log(treatment / control)

    cuda_sections = (gpu["phase_replay"], *(f["schedules"] for f in gpu["folds"]))
    prefix = [
        probe for section in cuda_sections for detail in section.values() for probe in detail["filing_prefix"].values()
    ]
    price_prefix = [
        ok for entry in gpu["price_prefix"] for by_schedule in entry.values() for ok in by_schedule.values()
    ]
    expected_prefixes = (3 + len(gpu["folds"])) * len(SCHEDULES)
    if len(prefix) != expected_prefixes or len(price_prefix) != expected_prefixes:
        raise ValueError("Colab result is missing registered causality probes")
    summary = {
        "schema": "bayn.research.alpha45.formal.v1",
        "authority_state": "OBSERVE",
        "sealed_looks": 0,
        "study_commit": binding["source_commit"],
        "cohort_digest": record["cohortDigest"],
        "canonical_sha256": sha256_file(cuda / "canonical.json"),
        "registry_sha256": sha256_file(lookup),
        "gpu_sha256": sha256_file(cuda / "gpu.json"),
        "capacity_reference": {"adv_usd": adv, "stock_count": count, "trailing_sessions": ADV_SESSIONS},
        "recursive": recursive,
        "shadow": {
            "control_terminal_wealth_micros": str(control),
            "treatment_terminal_wealth_micros": str(treatment),
            "marginal_log_growth": lift,
            "annualized_marginal_log_growth_bp": lift * 252 / len(dates) * 10_000,
            "candidate_allocated_sessions": sum(
                int(row["openingPlan"]["experimentWeightMicros"]) > 0 for row in snapshots["treatment"]
            ),
        },
        "checks": {
            "canonical": canonical["dev_gates"],
            "turnover_target": TURNOVER[0] <= canonical["annual_turnover_traded_notional"] <= TURNOVER[1],
            "native_complete_folds": all(
                gpu["native_cpcv"][str(bp)]["complete_folds"] and gpu["native_cpcv"][str(bp)]["pbo"] is not None
                for bp in FIT_COSTS
            ),
            "native_constraints": all(
                constraint["max_dollar_residual"] < 1e-6
                and constraint["max_sector_or_beta_residual"] < 1e-6
                and constraint["max_diagonal_share"] <= MAX_DIAGONAL_SHARE + 1e-6
                and constraint["max_gross"] <= 1 + 1e-12
                for section in cuda_sections
                for constraint in (detail["constraints"] for detail in section.values())
            ),
            "price_prefix": all(price_prefix),
            "filing_prefix": all(all(probe.values()) for probe in prefix),
            "shadow_positive": lift > 0,
        },
    }
    write_json(output / "formal.json", summary)
    return summary


def publish(cuda: Path, registry: Path, formal_dir: Path, index: Path):
    files = json.loads((cuda / "transport.json").read_bytes())["files"]
    summary = json.loads((formal_dir / "formal.json").read_bytes())
    if (
        summary["canonical_sha256"] != files["canonical.json"]
        or summary["gpu_sha256"] != files["gpu.json"]
        or summary["registry_sha256"] != sha256_file(registry / "registry.json")
        or any(sha256_file(cuda / name) != digest for name, digest in files.items())
    ):
        raise ValueError("refusing to publish changed result artifacts")
    prefix = f"bayn-research-results/{EXPERIMENT}"
    canonical = cuda / "canonical.json"
    inventory = {"canonical": {"uri": upload_receipt(canonical, EXPERIMENT), "sha256": files[canonical.name]}}
    for name in (*FILES[1:], "transport.json", "binding.json"):
        kind = {".json": "application/json", ".log": "text/plain"}.get(Path(name).suffix, "application/octet-stream")
        inventory[name] = upload((cuda / name).read_bytes(), prefix, name, kind)
    proof = {
        group: {path.name: json.loads(path.read_bytes()) for path in sorted(directory.glob("*.json"))}
        for group, directory in (("registry", registry), ("formal", formal_dir))
    }
    proof["born_at"] = (registry / "born-at.txt").read_text().strip()
    raw = gzip.compress(json.dumps(proof, sort_keys=True, allow_nan=False).encode(), mtime=0)
    inventory["formal"] = upload(raw, prefix, "formal.json.gz", "application/gzip")
    write_json(index, inventory)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    sub = parser.add_subparsers(dest="action", required=True)
    commands = (
        ("register", partial(register, cohort_id=COHORT, member_ids=MEMBERS), ("registry",)),
        ("evaluate", formal, ("pack", "inputs", "cuda", "registry", "output")),
        ("publish", publish, ("cuda", "registry", "formal", "index")),
    )
    for action, fn, args in commands:
        command = sub.add_parser(action)
        command.set_defaults(fn=fn, args=args)
        for arg in args:
            command.add_argument(arg, type=Path)
    values = parser.parse_args()
    values.fn(*(getattr(values, name).resolve() for name in values.args))


if __name__ == "__main__":
    main()
