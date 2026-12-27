"""Bind the ALPHA-42 CUDA results, run both formal CLIs, and publish private proofs."""

import argparse
import gzip
import hashlib
import json
import math
import subprocess
from datetime import UTC, datetime
from pathlib import Path

import numpy as np

from bayn_research.data.alpha34_equities import STOCKS
from bayn_research.experiments.alpha33_publish import upload
from bayn_research.experiments.alpha42_eval import write_json
from bayn_research.experiments.discovery import discovery_paths
from bayn_research.experiments.run_alpha42 import LEASE_MINUTES, OUTPUTS, REGISTRATION
from bayn_research.models.alpha42_features import (
    BLOCK_LENGTH,
    BOOTSTRAP_DRAWS,
    CADENCE,
    COSTS,
    EMBARGO,
    EXPERIMENT,
    FIT_HISTORY,
    LABELS,
    MAX_DIAGONAL_SHARE,
    PRIMARY,
    PURGE,
    REFIT_EVERY,
    SEEDS,
    VOL_TARGET,
    WARMUP,
)
from bayn_research.playground.colab_runner import CHUNK_BYTES
from bayn_research.playground.dev_pack import ROOT, open_pack, sha256_file
from bayn_research.playground.store import upload_receipt
from bayn_research.validation.portfolio import performance

COHORT = "alpha42-dev-retrospective"
MEMBER_IDS = tuple(f"ALPHA-42-{i:02d}" for i in range(1, len(LABELS) + 1))
DISCOVERY = "tools/run-recursive-discovery.ts"
SHADOW = "tools/run-meta-allocator-shadow.ts"
ADV_SESSIONS = 63


def now():
    return datetime.now(UTC).isoformat(timespec="milliseconds").replace("+00:00", "Z")


def bun(*args):
    return subprocess.check_output(["bun", "--no-install", *map(str, args)], cwd=ROOT.parent)


def register(directory: Path, *, cohort_id=COHORT, member_ids=MEMBER_IDS):
    directory.mkdir(mode=0o700)
    request = directory / "cohort.json"
    write_json(
        request,
        {
            "cohort": {"cohortId": cohort_id, "memberIds": member_ids, "alphaNumerator": 1, "alphaDenominator": 40},
            "committedAt": now(),
            "lifetimeAlphaNumerator": 1,
            "lifetimeAlphaDenominator": 40,
        },
    )
    record = bun(DISCOVERY, "--register-cohort", request, directory / "registry.json")
    born = now()
    if born <= json.loads(record)["committedAt"]:
        raise ValueError("Candidate birth must follow formal cohort registration")
    (directory / "registration.json").write_bytes(record)
    (directory / "born-at.txt").write_text(born + "\n", encoding="ascii")


def reference_adv(trailing: np.ndarray) -> tuple[float, int]:
    # A later-listed name has no pre-review liquidity to include, not zero trading volume.
    dollars = trailing[..., 3] * trailing[..., 4]
    observed = np.isfinite(dollars).any(axis=0)
    if np.isinf(dollars).any() or not observed.any():
        raise ValueError("missing finite trailing ADV observations")
    adv = float(np.quantile(np.nanmedian(dollars[:, observed], axis=0), 0.1))
    if not np.isfinite(adv) or adv <= 0:
        raise ValueError("missing positive trailing ADV reference")
    return adv, int(observed.sum())


def _matches_accelerator(accelerator: str, device: str) -> bool:
    if accelerator == "G4":
        return "Blackwell" in device or "G4" in device
    return accelerator in device


def validate_results(pack_path: Path, cuda: Path):
    transport = json.loads((cuda / "transport.json").read_bytes())
    if (
        transport["runtimes_after_cleanup"] != []
        or transport["lease_minutes"] != LEASE_MINUTES
        or transport["chunk_bytes"] != CHUNK_BYTES
        or set(transport["files"]) != set(OUTPUTS)
    ):
        raise ValueError("CUDA evidence does not bind the entire transport and cleanup")
    for name, digest in transport["files"].items():
        if sha256_file(cuda / name) != digest:
            raise ValueError(f"CUDA artifact changed: {name}")
    gpu = json.loads((cuda / "gpu.json").read_bytes())
    canonical = json.loads((cuda / "canonical.json").read_bytes())
    spec = transport["runtime_spec"]
    binding = gpu["binding"]
    if (
        spec["variant"] != "VARIANT_GPU"
        or not isinstance(spec.get("accelerator"), str)
        or not spec["accelerator"]
        or not isinstance(spec.get("shape"), str)
        or not spec["shape"]
        or not isinstance(gpu.get("device"), str)
        or not _matches_accelerator(spec["accelerator"], gpu["device"])
        or not gpu["cuda"]
        or gpu["sealed_looks"] != 0
        or gpu["crypto_observations"] != 0
        or gpu["arms"] != list(LABELS)
        or gpu["seeds"] != list(SEEDS)
        or gpu["bootstrap"]["draws"] != BOOTSTRAP_DRAWS
        or gpu["bootstrap"]["block_length"] != BLOCK_LENGTH
        or canonical["preregistration"]["selected"] != PRIMARY
        or canonical["preregistration"]["cpcv_test_groups"] != 3
        or canonical["preregistration"]["phase_period"] != CADENCE
        or canonical["preregistration"]["strategy_sha256"] != binding["source_bundle_sha256"]
        or canonical["source_archive_manifest_sha256"] != binding["source_pack_sha256"]
        or canonical["git_commit"] != binding["source_commit"]
        or sha256_file(REGISTRATION) != binding["registration_sha256"]
        or canonical["eligible_to_request_sealed"]
        or canonical["universe"] != list(STOCKS)
    ):
        raise ValueError("CUDA outputs and canonical provenance do not match the registered protocol")
    pack = open_pack(pack_path, binding["source_pack_sha256"])
    if pack.manifest["kind"] != "archive" or pack.manifest["files"]["daily.npz"] != binding["source_daily_sha256"]:
        raise ValueError("Formal evaluation requires the authenticated original dev pack")
    with np.load(pack.path / "daily.npz", allow_pickle=False) as daily:
        # The original pack calendars are attested by open_pack; no crypto prices enter the formal adapter.
        dates, baseline = daily["equity_dates"][WARMUP:], daily["baseline"][WARMUP:]
        symbols, bars, stock_mask = daily["equity_symbols"].tolist(), daily["equity_bars"], daily["stock_mask"]
    with np.load(cuda / "returns.npz", allow_pickle=False) as result:
        family, turnover = result["family"], result["daily_turnover"]
        if (
            not np.array_equal(result["dates"], dates)
            or result["arms"].tolist() != list(LABELS)
            or result["costs"].tolist() != [0, *COSTS]
            or family.shape != (len(LABELS), len(COSTS) + 1, len(dates))
            or not np.isfinite(family).all()
        ):
            raise ValueError("CUDA returns do not bind every registered arm and review date")
    with np.load(cuda / "checkpoint.npz", allow_pickle=False) as checkpoint:
        if not checkpoint.files or any(
            array.shape[0] != len(LABELS) * len(SEEDS) or not np.isfinite(array).all() for array in checkpoint.values()
        ):
            raise ValueError("CUDA checkpoint is incomplete")
    primary = LABELS.index(PRIMARY)
    for ci, bp in enumerate((0, *COSTS)):
        actual = performance(family[primary, ci], 252)
        expected = canonical["cost_surface"][str(bp)]
        # The file checksum binds exact path bytes. The independent metric check may
        # use a different platform libm than Colab.
        for key, value in actual.items():
            other = expected[key]
            matches = (
                value == other
                if value is None or other is None
                else math.isclose(value, other, rel_tol=1e-10, abs_tol=1e-12)
            )
            if not matches:
                raise ValueError(f"Read-back returns contradict canonical {bp} bp {key}")
    shy = bars[WARMUP:, symbols.index("SHY"), 3]
    carry = np.r_[0, shy[1:] / shy[:-1] - 1]
    if not np.isfinite(carry).all():
        raise ValueError("missing admitted SHY carry")
    adv, adv_stock_count = reference_adv(bars[WARMUP - ADV_SESSIONS : WARMUP, stock_mask])
    return canonical, gpu, dates, baseline, carry, family, turnover, adv, adv_stock_count


def shadow_input(dates, basis, carry, extra=None, *, experiment=EXPERIMENT, additional=()):
    overlays = (() if extra is None else ((experiment, extra),)) + tuple(additional)
    names = ("B0", "Macro V3", *(name for name, _ in overlays))
    # Ownership labels identify mathematical sleeves, not actual broker holdings or grants.
    sleeves = [
        dict(sleeveId=name, ownedSymbols=[symbol], initialScoreMicros=score, maxWeightMicros=cap, manifestGen=0)
        for name, symbol, score, cap in zip(
            names,
            ("B0-INDEX", "MACRO-V3-INDEX", *(f"{name.replace('-', '')}-INDEX" for name, _ in overlays)),
            ("2000000", *("1000000" for _ in names[1:])),
            ("250000", "650000", *("25000" for _ in overlays)),
            strict=True,
        )
    ]
    returns = np.column_stack((basis, *(net for _, net in overlays)))

    def micros(value):
        return str(round(float(value) * 1_000_000))

    incumbents = [
        {"_tag": action, "sleeveId": name, **fields}
        for name in names[:2]
        for action, fields in (
            ("ApplyEvidence", {"evidenceGen": 0}),
            ("QualifyPaper", {}),
            ("PromoteShadow", {"killEpoch": 0}),
        )
    ]
    sessions = []
    for i, (date, daily, short_rate) in enumerate(zip(dates, returns, carry, strict=True)):
        actions = incumbents if i == 0 else []
        if i == 1:
            actions = [{"_tag": "AuthorizeMicroExperiment", "sleeveId": name, "killEpoch": 0} for name, _ in overlays]
        sessions.append(
            {
                "sessionDate": str(date),
                "marketAvailable": True,
                "actions": actions,
                "observations": [
                    {
                        "sleeveId": name,
                        "manifestGen": 0,
                        "returnMicros": micros(r),
                        "decayDiffMicros": micros(r),
                        "hasPendingExposure": False,
                    }
                    for name, r in zip(names, daily, strict=True)
                ],
                "realizedCostMicros": "0",
                "carryReturnMicros": micros(short_rate),
            }
        )
    return {
        "schemaVersion": "bayn.shadow-compounding-replay.v1",
        "config": {
            "initialWealthMicros": "100000000000",
            "initialPeakMicros": "100000000000",
            "maxDrawdownMicros": "150000",
            "maxStepLossMicros": "50000",
            "maxLeverageMicros": "1000000",
            "maxStepCostMicros": "0",
            "aggregateExperimentCapMicros": "50000",
            "shadowMicroCapMicros": "25000",
            "floorScoreMicros": "100000",
            "learningRateMicros": "50000",
            "decay": {"returnBoundMicros": "200000", "betMicros": "1000000", "thresholdMultiplier": "2"},
            "sleeves": sleeves,
        },
        "sessions": sessions,
    }


def formal(pack: Path, cuda: Path, registry: Path, output: Path):
    canonical, gpu, dates, baseline, carry, family, turnover, adv, adv_stock_count = validate_results(pack, cuda)
    lookup = registry / "registry.json"
    (record,) = json.loads(lookup.read_bytes())["records"]
    born = (registry / "born-at.txt").read_text().strip()
    cohort = record["cohort"]
    if tuple(cohort["memberIds"]) != MEMBER_IDS or cohort["cohortId"] != COHORT or not record["committedAt"] < born:
        raise ValueError("formal proof requires the registered ordered cohort and birth")
    output.mkdir(mode=0o700)
    results = {}
    gross = family[:, 0]
    for i, (label, candidate) in enumerate(zip(LABELS, MEMBER_IDS, strict=True)):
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
                "holdingsSessions": CADENCE,
                "rollingFitSessions": FIT_HISTORY,
                "refitEverySessions": REFIT_EVERY,
                "varianceShareCapBps": round(MAX_DIAGONAL_SHARE * 10_000),
                "strategySourceSha256": gpu["binding"]["source_bundle_sha256"],
                "packSha256": gpu["binding"]["source_pack_sha256"],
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
        path = output / f"{candidate}.input.json"
        write_json(
            path,
            {
                "manifest": manifest,
                "registeredCohort": cohort,
                **discovery_paths(gross, turnover, i),
                "incumbentSleeveReturns": baseline.T.tolist(),
                "incumbentPortfolioReturns": baseline.mean(axis=1).tolist(),
                "totalTrialsEvaluated": len(LABELS),
                "cpcvDesign": {"testGroups": 3, "purgeBars": PURGE, "embargoBars": EMBARGO},
            },
        )
        raw = bun(DISCOVERY, path, "--registry", lookup)
        (output / f"{candidate}.json").write_bytes(raw)
        result = json.loads(raw)
        if result["grantsLiveCapitalAuthority"] or result["prospectiveSelectorEValue"] is not None:
            raise ValueError("retrospective tape cannot be used for live authority or prospective e-BH")
        results[label] = {
            key: result[key]
            for key in ("verdict", "rejectionReasons", "prospectiveSelectorEValue", "prospectivePromoted")
        }
    reports = {}
    primary = LABELS.index(PRIMARY)
    for mode, extra in (("control", None), ("treatment", family[primary, 1])):
        path = output / f"shadow-{mode}.input.json"
        write_json(path, shadow_input(dates, baseline, carry, extra))
        raw = bun(SHADOW, "--input", path)
        result = json.loads(raw)
        if result["grantsLiveCapitalAuthority"] is not False or len(result["snapshots"]) != len(dates):
            raise ValueError("formal shadow must have every review session and no capital authority")
        (output / f"shadow-{mode}.json").write_bytes(raw)
        reports[mode] = result["snapshots"]
    control, treatment = (int(reports[mode][-1]["closingWealthMicros"]) for mode in ("control", "treatment"))
    lift = math.log(treatment / control)
    summary = {
        "schema": "bayn.research.alpha42.formal.v1",
        "authority_state": "OBSERVE",
        "source_commit": gpu["binding"]["source_commit"],
        "canonical_sha256": sha256_file(cuda / "canonical.json"),
        "registry_sha256": sha256_file(lookup),
        "cohort_digest": record["cohortDigest"],
        "capacity_reference": {"adv_usd": adv, "trailing_sessions": ADV_SESSIONS, "stock_count": adv_stock_count},
        "recursive": results,
        "shadow": {
            "control_terminal_wealth_micros": str(control),
            "treatment_terminal_wealth_micros": str(treatment),
            "marginal_log_growth": lift,
            "annualized_marginal_log_growth_bp": lift * 252 / len(dates) * 1e4,
            "candidate_allocated_sessions": sum(
                int(item["openingPlan"]["experimentWeightMicros"]) > 0 for item in reports["treatment"]
            ),
        },
        "registered_nonzero_folds": sum(all(f["test_executions_by_arm"]) for f in gpu["fold_activity"]),
        "registered_pbo_finite": all(
            entry["complete_folds"] and entry["pbo"] is not None for entry in canonical["cpcv"].values()
        ),
        "volatility_target": VOL_TARGET,
    }
    write_json(output / "formal.json", summary)
    return summary


def publish(cuda: Path, registry: Path, formal_dir: Path, output: Path):
    transport = json.loads((cuda / "transport.json").read_bytes())
    summary = json.loads((formal_dir / "formal.json").read_bytes())
    canonical_path = cuda / "canonical.json"
    if (
        summary["canonical_sha256"] != sha256_file(canonical_path)
        or summary["registry_sha256"] != sha256_file(registry / "registry.json")
        or any(sha256_file(cuda / name) != digest for name, digest in transport["files"].items())
    ):
        raise ValueError("cannot publish unbound or changed study evidence")
    prefix = f"bayn-research-results/{EXPERIMENT}"
    canonical_uri = upload_receipt(canonical_path, EXPERIMENT)
    artifacts = {"canonical": {"uri": canonical_uri, "sha256": sha256_file(canonical_path)}}
    for name in ("gpu.json", "transport.json", "checkpoint.npz", "returns.npz"):
        content_type = "application/json" if name.endswith(".json") else "application/octet-stream"
        artifacts[name] = upload((cuda / name).read_bytes(), prefix, name, content_type)
    formal_evidence = {
        section: {file.name: json.loads(file.read_bytes()) for file in sorted(directory.glob("*.json"))}
        for section, directory in (("registry", registry), ("formal", formal_dir))
    }
    formal_evidence["born_at"] = (registry / "born-at.txt").read_text().strip()
    raw = gzip.compress(json.dumps(formal_evidence, sort_keys=True, allow_nan=False).encode(), mtime=0)
    artifacts["formal"] = upload(raw, prefix, "formal.json.gz", "application/gzip")
    if hashlib.sha256(raw).hexdigest() != artifacts["formal"]["sha256"]:
        raise ValueError("formal artifact digest disagrees with its readback")
    write_json(output, artifacts)
    return artifacts


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    subs = parser.add_subparsers(dest="command", required=True)
    commands = {
        "register": (("registry",), register),
        "evaluate": (("pack", "cuda", "registry", "output"), formal),
        "publish": (("cuda", "registry", "formal_dir", "output"), publish),
    }
    for name, (paths, _) in commands.items():
        child = subs.add_parser(name)
        for path in paths:
            child.add_argument(path, type=lambda text: Path(text).resolve())
    args = parser.parse_args()
    fields, run = commands[args.command]
    report = run(*(getattr(args, field) for field in fields))
    if report is not None:
        print(json.dumps(report, indent=2, allow_nan=False))


if __name__ == "__main__":
    main()
