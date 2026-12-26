"""Independently admit ALPHA-59 results, run the formal CLIs, and publish hashed private evidence."""

import argparse
import hashlib
import json
import math
import re
import zipfile
from functools import partial
from pathlib import Path

import numpy as np

from bayn_research.data.alpha34_equities import DEV_END, STOCKS
from bayn_research.data.alpha44 import filing_pivot
from bayn_research.experiments.alpha33_publish import upload
from bayn_research.experiments.alpha42_eval import write_json
from bayn_research.experiments.alpha42_formal import _matches_accelerator, register, shadow_input
from bayn_research.experiments.alpha44_formal import (
    formal_replays,
    pooled_daily_turnover,
    read_json,
    run_shadow,
    verify_source,
)
from bayn_research.experiments.alpha44_formal import publish as publish_artifacts
from bayn_research.experiments.alpha44_protocol import COSTS, GROUPS, TEST_GROUPS
from bayn_research.experiments.alpha49_formal import verify_audit
from bayn_research.experiments.alpha49_protocol import EXPERTS, PHASES
from bayn_research.experiments.alpha50_formal import (
    development_gates,
    native_prefix_passes,
    policy_parameters,
    verify_fold_evidence,
    verify_phase_totals,
    verify_primary_surfaces,
)
from bayn_research.experiments.alpha50_protocol import LABELS, PRIMARY
from bayn_research.experiments.alpha55_formal import baseline_evidence, compact_paths
from bayn_research.experiments.alpha59_protocol import (
    ALPHA55_SHADOW_BP,
    AUDIT_LIMITS,
    BASELINE_INDEX_SHA256,
    BASELINE_SHADOW_BP,
    BETA_FACTORS,
    CUDA_SCHEMA,
    EXPERIMENT,
    HYPOTHESIS,
    MARKET_SHA256,
    PRICE_PROBE,
    RESULT_LIMIT_BYTES,
    extra_pivots,
)
from bayn_research.experiments.run_alpha42 import LEASE_MINUTES
from bayn_research.experiments.run_alpha59 import ALPHA59, admit_inputs
from bayn_research.models.alpha42_features import (
    CADENCE,
    EMBARGO,
    PURGE,
    RESIDUAL_NAMES,
    RISK_NAMES,
    SEEDS,
    TUG_NAMES,
    WARMUP,
    WIDTH,
)
from bayn_research.models.alpha42_features import COSTS as FOLD_COSTS
from bayn_research.playground.colab_runner import CHUNK_BYTES
from bayn_research.playground.dev_pack import sha256_file
from bayn_research.validation.cpcv import deflated_sharpe_ratio

COHORT = "alpha59-dev-retrospective"
MEMBER_IDS = tuple(f"{EXPERIMENT}-{i:02d}" for i in range(1, len(LABELS) + 1))
FEE5 = COSTS.index(5)
PREFIX = f"bayn-research-results/{EXPERIMENT}"


def verify_transport(cuda, transport):
    archive = cuda / "result.zip"
    size = archive.stat().st_size
    if (
        not 0 < size <= RESULT_LIMIT_BYTES
        or transport["result_bytes"] != size
        or sha256_file(archive) != transport["result_sha256"]
        or transport["lease_minutes"] != LEASE_MINUTES
        or transport["chunk_bytes"] != CHUNK_BYTES
        or transport["runtimes_after_cleanup"] != []
        or set(transport["files"]) != set(ALPHA59.outputs)
    ):
        raise ValueError("CUDA archive, lease, or teardown evidence differs from the registered transport")
    with zipfile.ZipFile(archive) as result:
        if (
            sorted(result.namelist()) != sorted(ALPHA59.outputs)
            or sum(member.file_size for member in result.infolist()) > 4 * 1024 * 1024
            or any(
                sha256_file(cuda / name) != digest or hashlib.sha256(result.read(name)).hexdigest() != digest
                for name, digest in transport["files"].items()
            )
        ):
            raise ValueError("saved CUDA artifacts differ from the verified result archive")


def verify_admission(market, inputs, cuda):
    transport = read_json(cuda / "transport.json")
    verify_transport(cuda, transport)
    gpu, canonical = (read_json(cuda / name) for name in ("gpu.json", "canonical.json"))
    spec, binding, prereg = transport["runtime_spec"], gpu["binding"], canonical["preregistration"]
    parity = gpu["replay_parity_max"]
    if (
        spec["variant"] != "VARIANT_GPU"
        or not _matches_accelerator(spec["accelerator"], gpu["device"])
        or not gpu["cuda"]
        or gpu["schema"] != CUDA_SCHEMA
        or gpu["primary"] != PRIMARY
        or gpu["arms"] != list(LABELS)
        or gpu["phases"] != list(PHASES)
        or gpu["seeds"] != list(SEEDS)
        or gpu["hidden_width"] != WIDTH
        or gpu["authority_state"] != "OBSERVE"
        or gpu["crypto_observations"] != 0
        or gpu["sealed_looks"] != 0
        or gpu["canonical_sha256"] != transport["files"]["canonical.json"]
        or set(parity) != {"returns", "turnover", "short_borrow"}
        or any(not 0 <= value <= 1e-12 for value in parity.values())
        or canonical["experiment_id"] != EXPERIMENT
        or canonical["hypothesis"] != HYPOTHESIS
        or canonical["pack_kind"] != "archive"
        or canonical["universe"] != list(STOCKS)
        or canonical["max_date"] != DEV_END
        or canonical["git_commit"] != binding["source_commit"]
        or prereg["selected"] != PRIMARY
        or prereg["phase_period"] != CADENCE
        or prereg["cpcv_groups"] != GROUPS
        or prereg["cpcv_test_groups"] != TEST_GROUPS
        or prereg["purge_sessions"] != PURGE
        or prereg["embargo_sessions"] != EMBARGO
        or prereg.get("missing_quote_policy") != "defer the whole rebalance to the next fully quoted open"
        or set(prereg["trial_path_sha256"]) != set(LABELS)
        or len(canonical["dev_gates"]) != 14
    ):
        raise ValueError("ALPHA-59 CUDA or canonical replay provenance did not match")
    verify_source(binding, study=ALPHA59)
    if (
        sha256_file(market) != MARKET_SHA256
        or any(binding[key] != value for key, value in read_json(inputs / "inputs.json").items())
        or sha256_file(inputs / "calendar.parquet") != binding["calendar_sha256"]
    ):
        raise ValueError("ALPHA-59 receipt did not bind the exact archive and filing evidence")
    panel = admit_inputs(inputs, binding)
    dates = panel.dates[WARMUP:]
    pivot = panel.dates[filing_pivot(len(panel.dates), warmup=WARMUP)]
    if (
        gpu["review"] != [dates[0], dates[-1]]
        or gpu["causal_pivot"] != pivot
        or binding["filing_shock_first_filed"] != pivot
    ):
        raise ValueError("ALPHA-59 review calendar or filing shock pivot disagrees with the admitted tape")
    policies = len(EXPERTS) * len(SEEDS)
    shape = {
        "embed": (policies, len(RISK_NAMES + RESIDUAL_NAMES + TUG_NAMES), WIDTH),
        "attention": (policies, WIDTH, 1),
        "gate": (policies, WIDTH, WIDTH),
        "residual": (policies, WIDTH, WIDTH),
        "score": (policies, WIDTH, 1),
        "log_tau": (policies,),
    }
    with np.load(cuda / "checkpoint.npz", allow_pickle=False) as ckpt:
        if set(ckpt.files) != set(shape) or any(
            ckpt[key].shape != expected or not np.isfinite(ckpt[key]).all() for key, expected in shape.items()
        ):
            raise ValueError("ALPHA-59 checkpoint does not cover the original ALPHA-50 WIDTH=12 policy bank")
    return gpu, canonical, panel


def audit(row, sessions, *, review_sessions):
    verify_audit(row, sessions, limits=AUDIT_LIMITS | {"max_feasible_gross_error": 1e-12})
    evidence = row["constraints"]
    if evidence["min_basis_rank"] != 1 + len(BETA_FACTORS):
        raise ValueError("the admitted book did not span all four registered directions")
    for key, high in (
        ("mean_target_gross", 1),
        ("mean_target_forecast_vol", AUDIT_LIMITS["max_forecast_vol"]),
        ("mean_target_active_names", len(STOCKS)),
        ("cash_targets", review_sessions),
    ):
        if len(evidence[key]) != len(LABELS) or any(not 0 <= value <= high for value in evidence[key]):
            raise ValueError(f"invalid ALPHA-59 audit: {key}")
    ci = np.asarray(row["bootstrap"]["primary_phase_pooled_annual_log_lift_ci_5_10"])
    if ci.shape != (2, 2) or not np.isfinite(ci).all() or (ci[:, 0] > ci[:, 1]).any():
        raise ValueError("missing paired 25% CUDA bootstrap intervals")


def verify_prefixes(gpu, panel):
    extras = gpu["extra_causality"]
    if [row["pivot"] for row in extras] != [panel.dates[i] for i in extra_pivots(len(panel.dates))]:
        raise ValueError("missing or displaced full-review ETF and filing shock pivots")
    rows = (gpu, *extras, *gpu["folds"])
    if len(rows) != 23 or not native_prefix_passes(rows, price_probe=PRICE_PROBE):
        raise ValueError("joint stock/ETF and filing probes changed a prefix or did not perturb the suffix")
    for row in rows:
        for probe in row["causality"].values():
            first, second = probe["prefix_sha256"]
            if first != second or not re.fullmatch(r"[0-9a-f]{64}", first):
                raise ValueError("a causal target prefix did not bind matching byte digests")
    return len(rows)


def compare_controls(panel, primary, output, single):
    dates, reference = panel.dates[WARMUP:], panel.baseline[WARMUP:]
    peer, old_shadow, digest = baseline_evidence(dates)
    if primary.std() == 0 or peer.std() == 0:
        raise ValueError("matched ALPHA-50 comparison requires nonconstant paths")
    shy = panel.shy[WARMUP:, 3]
    carry = np.r_[0, shy[1:] / shy[:-1] - 1]
    overlays = (("ALPHA-50", peer),)
    alpha50 = run_shadow(output, "alpha50", shadow_input(dates, reference, carry, additional=overlays))
    joint = run_shadow(
        output, "joint", shadow_input(dates, reference, carry, additional=(*overlays, (EXPERIMENT, primary)))
    )
    control = int(single["control_terminal_wealth_micros"])
    three = int(alpha50[-1]["closingWealthMicros"])
    four = int(joint[-1]["closingWealthMicros"])
    if (str(control), str(three)) != (
        old_shadow["control_terminal_wealth_micros"],
        old_shadow["treatment_terminal_wealth_micros"],
    ):
        raise ValueError("matched control must reproduce both registered ALPHA-50 terminal wealths")
    scale = 252 * 10_000 / len(dates)
    lift = single["annualized_marginal_log_growth_bp"]
    return {
        "alpha50_index_sha256": BASELINE_INDEX_SHA256,
        "alpha50_paths_sha256": digest,
        "rho_alpha59_alpha50": float(np.corrcoef(primary, peer)[0, 1]),
        "alpha50_annualized_vol": float(peer.std(ddof=1) * math.sqrt(252)),
        "alpha50_terminal_wealth_micros": str(three),
        "joint_terminal_wealth_micros": str(four),
        "alpha50_marginal_bp_per_year": math.log(three / control) * scale,
        "joint_marginal_bp_per_year": math.log(four / control) * scale,
        "alpha59_incremental_vs_alpha50_bp_per_year": math.log(four / three) * scale,
        "delta_vs_reported_alpha50_bp_per_year": lift - BASELINE_SHADOW_BP,
        "delta_vs_reported_alpha55_bp_per_year": lift - ALPHA55_SHADOW_BP,
    }


def evaluate(market, inputs, cuda, registry, output):
    gpu, canonical, panel = verify_admission(market, inputs, cuda)
    dates = panel.dates[WARMUP:]
    with np.load(cuda / "phases.npz", allow_pickle=False) as paths:
        daily_turnover = pooled_daily_turnover(paths)
        turnover, active = verify_phase_totals(paths, dates)
        cpcv = verify_fold_evidence(paths, dates, gpu, canonical, audit=partial(audit, review_sessions=len(dates)))
        zero_fee, pooled, phase_zero, metrics, vol, distinct = compact_paths(paths, len(dates))
    verify_primary_surfaces(phase_zero, pooled, canonical)
    probes = verify_prefixes(gpu, panel)
    for bp in FOLD_COSTS:
        net = pooled[COSTS.index(bp)]
        sharpe = np.array([metrics[arm][str(bp)]["sharpe"] for arm in LABELS], dtype=np.float64) / math.sqrt(252)
        width = float(sharpe.std(ddof=1)) if np.isfinite(sharpe).all() else 0.0
        cpcv[str(bp)]["dsr"], _ = deflated_sharpe_ratio(net, len(LABELS), width)
    formal = formal_replays(
        panel,
        zero_fee,
        pooled[FEE5],
        registry,
        output,
        gpu["binding"],
        study=ALPHA59,
        daily_turnover=daily_turnover,
        cohort_id=COHORT,
        member_ids=MEMBER_IDS,
        policy_parameters=policy_parameters(),
    )

    # The shared gate reads the historical SPY probe key. This probe also shocks TLT, HYG, and IEF.
    def shared_row(row):
        return row | {"causality": row["causality"] | {"future_prices_and_spy": row["causality"][PRICE_PROBE]}}

    shared_gpu = shared_row(gpu) | {"folds": [shared_row(row) for row in gpu["folds"]]}
    gates = development_gates(shared_gpu, canonical, metrics, cpcv, formal, active=active, distinct=distinct)
    summary = {
        "schema": "bayn.research.alpha59.formal.v1",
        "authority_state": "OBSERVE",
        "sealed_looks": 0,
        "verdict": "NO_PROMOTION",
        "source_commit": gpu["binding"]["source_commit"],
        "canonical_sha256": gpu["canonical_sha256"],
        "cuda_sha256": sha256_file(cuda / "gpu.json"),
        **formal,
        "matched_comparison": compare_controls(panel, pooled[FEE5], output, formal["shadow"]),
        "annualized_phase_pooled_vol_5bp": vol[:, FEE5].tolist(),
        "annualized_mean_phase_turnover_5bp": turnover.tolist(),
        "phase_pooled_development": metrics,
        "phase_pooled_cpcv": cpcv,
        "native_joint_prefix_passes": probes,
        "gates": gates,
    }
    write_json(output / "formal.json", summary)
    return summary


def publish(inputs, cuda, registry, formal, output):
    summary, transport = read_json(formal / "formal.json"), read_json(cuda / "transport.json")
    verify_transport(cuda, transport)
    if summary["cuda_sha256"] != sha256_file(cuda / "gpu.json") or any(
        read_json(cuda / "gpu.json")["binding"][key] != val for key, val in read_json(inputs / "inputs.json").items()
    ):
        raise ValueError("input or CUDA evidence changed since formal replay")
    artifacts = publish_artifacts(cuda, registry, formal, output, study=ALPHA59)
    for path, content_type in (
        (inputs / "inputs.json", "application/json"),
        (cuda / "result.zip", "application/zip"),
    ):
        artifacts[path.name] = upload(path.read_bytes(), PREFIX, path.name, content_type)
    raw = json.dumps(artifacts, sort_keys=True, separators=(",", ":"), allow_nan=False).encode()
    index = upload(raw, PREFIX, "artifact-index.json", "application/json")
    receipt = {"artifact_index": index, "artifacts": artifacts}
    write_json(output, receipt)
    return receipt


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    sub = parser.add_subparsers(dest="command", required=True)
    commands = {
        "register": (("registry",), partial(register, cohort_id=COHORT, member_ids=MEMBER_IDS)),
        "evaluate": (("market", "inputs", "cuda", "registry", "output"), evaluate),
        "publish": (("inputs", "cuda", "registry", "formal", "output"), publish),
    }
    for name, (fields, _) in commands.items():
        child = sub.add_parser(name)
        for field in fields:
            child.add_argument(field, type=lambda path: Path(path).resolve())
    args = parser.parse_args()
    fields, execute = commands[args.command]
    try:
        result = execute(*(getattr(args, field) for field in fields))
    except (ValueError, OSError) as error:
        parser.exit(1, f"{EXPERIMENT}: {error}\n")
    if result is not None:
        print(json.dumps(result, indent=2, allow_nan=False))


if __name__ == "__main__":
    main()
