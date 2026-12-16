"""Verify ALPHA-58 CUDA evidence and replay the unchanged Bayn formal CLIs."""

import argparse
import gzip
import json
import math
import re
from functools import partial
from hashlib import sha256
from pathlib import Path

import numpy as np

from bayn_research.data.alpha34_equities import STOCKS
from bayn_research.experiments.alpha33_publish import upload
from bayn_research.experiments.alpha42_eval import write_json
from bayn_research.experiments.alpha42_formal import register, shadow_input
from bayn_research.experiments.alpha44_formal import formal_replays, pooled_daily_turnover, read_json, run_shadow
from bayn_research.experiments.alpha44_formal import publish as publish_artifacts
from bayn_research.experiments.alpha44_protocol import COSTS
from bayn_research.experiments.alpha49_formal import verify_audit
from bayn_research.experiments.alpha50_formal import (
    development_gates,
    native_prefix_passes,
    policy_parameters,
    verify_fold_evidence,
    verify_phase_totals,
    verify_primary_surfaces,
)
from bayn_research.experiments.alpha50_formal import verify_admission as verify_alpha50_admission
from bayn_research.experiments.alpha50_protocol import LABELS, PRIMARY, PRIMARY_INDEX
from bayn_research.experiments.alpha54_formal import (
    ALPHA50_INDEX_SHA256,
    ALPHA50_PREFIX,
    read_object,
    registered_alpha50,
)
from bayn_research.experiments.alpha58_protocol import (
    ALPHA50_SHADOW_BP,
    AUDIT_LIMITS,
    CUDA_SCHEMA,
    EXPERIMENT,
    MACRO_CORRELATION_TARGET,
    PERFORMANCE_KEYS,
    RESULT_LIMIT_BYTES,
    probe_pivots,
    read_returns,
)
from bayn_research.experiments.run_alpha58 import ALPHA58, verify_panel_binding
from bayn_research.models.alpha42_features import CADENCE, WARMUP, WIDTH
from bayn_research.models.alpha42_features import COSTS as FOLD_COSTS
from bayn_research.playground.dev_pack import sha256_file
from bayn_research.validation.cpcv import deflated_sharpe_ratio
from bayn_research.validation.portfolio import performance

COHORT = "alpha58-dev-retrospective"
MEMBER_IDS = tuple(f"{EXPERIMENT}-{i:02d}" for i in range(1, len(LABELS) + 1))
FEE5 = COSTS.index(5)
INDEX_SCHEMA = "bayn.research.alpha58.formal.v1"
SHA256 = re.compile(r"[0-9a-f]{64}")


def verify_admission(pack_path, inputs, cuda):
    gpu, canonical, panel = verify_alpha50_admission(pack_path, inputs, cuda, study=ALPHA58, schema=CUDA_SCHEMA)
    transport = read_json(cuda / "transport.json")
    result = cuda / "result.zip"
    binding, prereg = gpu["binding"], canonical["preregistration"]
    verify_panel_binding(binding)
    if (
        not 0 < result.stat().st_size == transport["result_bytes"] <= RESULT_LIMIT_BYTES
        or sha256_file(result) != transport["result_sha256"]
        or sha256_file(inputs / "filing-probes.npz") != binding["filing_probes_sha256"]
        or sha256_file(inputs / "calendar.parquet") != binding["calendar_sha256"]
        or prereg["commit"] != binding["source_commit"]
        or prereg["symbols"] != list(STOCKS)
        or len(canonical["dev_gates"]) != 14
        or any(type(passed) is not bool for passed in canonical["dev_gates"].values())
    ):
        raise ValueError("ALPHA-58 archive, filing probes, or canonical gates are unbound")
    with np.load(cuda / "checkpoint.npz", allow_pickle=False) as checkpoint:
        if checkpoint["embed"].shape[-1] != WIDTH:
            raise ValueError("ALPHA-58 needs the ALPHA-50 width-12 checkpoint")
    if any(row["pivot"] != gpu["causal_pivot"] for row in (gpu, *gpu["folds"])) or [
        row["pivot"] for row in gpu["extra_causality"]
    ] != [panel.dates[i] for i in probe_pivots(len(panel.dates))]:
        raise ValueError("native causal pivots do not match the admitted panel")
    return gpu, canonical, panel


def verify_study_audit(row, sessions, *, review_sessions):
    verify_audit(row, sessions, limits=AUDIT_LIMITS | {"max_feasible_gross_error": 1e-12})
    audit = row["constraints"]
    for key, limit in (
        ("mean_target_gross", 1),
        ("mean_target_active_names", len(STOCKS)),
        ("cash_targets", review_sessions),
    ):
        if len(audit[key]) != len(LABELS) or any(not 0 <= value <= limit for value in audit[key]):
            raise ValueError(f"invalid CUDA per-arm audit: {key}")
    ci = np.asarray(row["bootstrap"]["primary_phase_pooled_annual_log_lift_ci_5_10"])
    if ci.shape != (2, 2) or not np.isfinite(ci).all() or not (ci[:, 0] <= ci[:, 1]).all():
        raise ValueError("missing paired 25% growth confidence intervals")


def verify_paths(paths, dates, gpu, canonical):
    zero, pooled, phase_zero = read_returns(paths)
    vol, surface, hashes = (paths[key] for key in ("pooled_vol", "pooled_performance", "pooled_net_5bp_sha256"))
    shape = (len(LABELS), len(COSTS))
    turnover, active = verify_phase_totals(paths, dates)
    if (
        zero.shape != (len(LABELS), len(dates))
        or pooled.shape != (len(COSTS), len(dates))
        or phase_zero.shape != pooled.shape
        or any(not (np.isfinite(x) & (x > -1)).all() for x in (zero, pooled, phase_zero))
        or not np.array_equal(pooled[0], zero[PRIMARY_INDEX])
        or vol.shape != shape
        or not (np.isfinite(vol) & (vol >= 0)).all()
        or surface.shape != (*shape, len(PERFORMANCE_KEYS))
        or np.isinf(surface).any()
        or not np.isfinite(surface[..., [0, 2, 4]]).all()
        or hashes.shape != (len(LABELS),)
        or not all(isinstance(h, str) and SHA256.fullmatch(h) for h in hashes)
        or hashes[PRIMARY_INDEX] != sha256(pooled[FEE5].tobytes()).hexdigest()
    ):
        raise ValueError("compact evidence does not cover the registered return paths and phase matrices")
    verify_primary_surfaces(phase_zero, pooled, canonical)
    metrics = {
        label: {
            str(bp): {key: None if np.isnan(x) else float(x) for key, x in zip(PERFORMANCE_KEYS, row, strict=True)}
            for bp, row in zip(COSTS, arm, strict=True)
        }
        for label, arm in zip(LABELS, surface, strict=True)
    }
    for returns, values, expected_vol in (
        *((row, metrics[label]["0"], v) for label, row, v in zip(LABELS, zero, vol[:, 0], strict=True)),
        *((row, metrics[PRIMARY][str(bp)], v) for bp, row, v in zip(COSTS, pooled, vol[PRIMARY_INDEX], strict=True)),
    ):
        for key, actual in performance(returns, 252).items():
            expected = values[key]
            if actual != expected and not (
                actual is not None and expected is not None and math.isclose(actual, expected, abs_tol=1e-12, rel_tol=0)
            ):
                raise ValueError(f"compacted return summary disagrees at {key}")
        if not math.isclose(returns.std(ddof=1) * math.sqrt(252), expected_vol, abs_tol=1e-12, rel_tol=0):
            raise ValueError("compacted volatility summary disagrees with the exact returns")
    audit = partial(verify_study_audit, review_sessions=len(dates))
    cpcv = verify_fold_evidence(paths, dates, gpu, canonical, audit=audit)
    for bp in FOLD_COSTS:
        daily = np.array([metrics[label][str(bp)]["sharpe"] for label in LABELS], dtype=np.float64) / math.sqrt(252)
        cpcv[str(bp)]["dsr"], _ = deflated_sharpe_ratio(
            pooled[COSTS.index(bp)], len(LABELS), float(daily.std(ddof=1)) if np.isfinite(daily).all() else 0.0
        )
    return (
        zero,
        pooled,
        metrics,
        vol,
        turnover,
        cpcv,
        {
            "distinct_phase_pooled_paths": len(set(hashes)) == len(LABELS),
            "all_phases_executable": active,
        },
    )


def verify_causality(gpu, canonical):
    rows = (gpu, *gpu["extra_causality"], *gpu["folds"])
    if len(rows) != len(canonical["causality"]) or len(rows) != 23:
        raise ValueError("missing native or canonical causal probes")
    counts = {"canonical_prices": sum(row["bitwise_equal_prefix"] is True for row in canonical["causality"])}
    keys = ("future_prices_and_spy", "future_macro_v3", "future_original_filings")
    for key in keys:
        passed = 0
        for row in rows:
            probe = row["causality"][key]
            first, second = probe["prefix_sha256"]
            same = probe["bitwise_prefix"] is True and first == second and SHA256.fullmatch(first)
            meaningful = 0 < probe["native_paths_changed"] <= len(LABELS) * CADENCE
            if key in keys[:2]:
                meaningful &= probe["beta_bitwise_prefix"] is True and probe["beta_suffix_changed"] is True
            passed += bool(same and meaningful)
        counts[key] = passed
    return counts, all(count == 23 for count in counts.values()) and native_prefix_passes(rows)


def registered_shadow():
    key = f"{ALPHA50_PREFIX}/{ALPHA50_INDEX_SHA256}.artifact-index.json"
    index = json.loads(read_object(key, ALPHA50_INDEX_SHA256, 16_384))
    row = index["formal"]
    digest = row["sha256"]
    key = f"{ALPHA50_PREFIX}/{digest}.formal.json.gz"
    if (
        not SHA256.fullmatch(digest)
        or row["uri"] != f"s3://agents-artifacts/{key}"
        or type(row["bytes"]) is not int
        or not 0 < row["bytes"] <= 4 * 1024**2
    ):
        raise ValueError("invalid ALPHA-50 formal evidence index")
    raw = read_object(key, digest, row["bytes"])
    old = json.loads(gzip.decompress(raw))["formal"]["formal.json"]
    if (
        len(raw) != row["bytes"]
        or old["schema"] != "bayn.research.alpha50.formal.v1"
        or old["canonical_sha256"] != index["canonical.json"]["sha256"]
        or round(old["shadow"]["annualized_marginal_log_growth_bp"], 3) != ALPHA50_SHADOW_BP
    ):
        raise ValueError("ALPHA-50 shadow evidence differs from the registered baseline")
    return old["shadow"]


def compare_shadow(panel, primary, directory, shadow):
    dates, reference, shy = panel.dates[WARMUP:], panel.baseline[WARMUP:], panel.shy[WARMUP:, 3]
    carry = np.r_[0, shy[1:] / shy[:-1] - 1]
    peer, evidence = registered_alpha50(dates)
    old = registered_shadow()
    if shadow["control_terminal_wealth_micros"] != old["control_terminal_wealth_micros"]:
        raise ValueError("ALPHA-50 and ALPHA-58 must share an identical matched shadow control")
    additional = (("ALPHA-50", peer),)
    alpha50 = run_shadow(directory, "alpha50", shadow_input(dates, reference, carry, additional=additional))
    joint = run_shadow(
        directory, "joint", shadow_input(dates, reference, carry, additional=(*additional, (EXPERIMENT, primary)))
    )
    control, with_peer, both = (
        int(shadow["control_terminal_wealth_micros"]),
        int(alpha50[-1]["closingWealthMicros"]),
        int(joint[-1]["closingWealthMicros"]),
    )
    if str(with_peer) != old["treatment_terminal_wealth_micros"] or primary.std() == 0:
        raise ValueError("ALPHA-50 replay did not reproduce the registered treatment, or ALPHA-58 is constant")
    scale = 252 * 10_000 / len(dates)
    alpha50_bp, alpha58_bp = old["annualized_marginal_log_growth_bp"], shadow["annualized_marginal_log_growth_bp"]
    return {
        "artifact_index_sha256": ALPHA50_INDEX_SHA256,
        "return_evidence": evidence,
        "rho": float(np.corrcoef(primary, peer)[0, 1]),
        "annualized_vol_5bp": float(peer.std(ddof=1) * math.sqrt(252)),
        "alpha50_lift_bp_per_year": alpha50_bp,
        "delta_vs_rounded_alpha50_bp_per_year": alpha58_bp - ALPHA50_SHADOW_BP,
        "delta_vs_exact_alpha50_bp_per_year": alpha58_bp - alpha50_bp,
        "joint_terminal_wealth_micros": str(both),
        "joint_lift_bp_per_year": math.log(both / control) * scale,
        "increment_over_alpha50_bp_per_year": math.log(both / with_peer) * scale,
    }


def evaluate(pack, inputs, cuda, registry, output):
    gpu, canonical, panel = verify_admission(pack, inputs, cuda)
    dates = panel.dates[WARMUP:]
    with np.load(cuda / "phases.npz", allow_pickle=False) as paths:
        daily_turnover = pooled_daily_turnover(paths)
        zero, pooled, metrics, vol, turnover, cpcv, phases = verify_paths(paths, dates, gpu, canonical)
    counts, causal = verify_causality(gpu, canonical)
    formal = formal_replays(
        panel,
        zero,
        pooled[FEE5],
        registry,
        output,
        gpu["binding"],
        study=ALPHA58,
        daily_turnover=daily_turnover,
        cohort_id=COHORT,
        member_ids=MEMBER_IDS,
        policy_parameters=policy_parameters(),
    )
    comparison = compare_shadow(panel, pooled[FEE5], output, formal["shadow"])
    phase = canonical["stress"]["phase_average"]
    gates = development_gates(
        gpu,
        canonical,
        metrics,
        cpcv,
        formal,
        active=phases["all_phases_executable"],
        distinct=phases["distinct_phase_pooled_paths"],
    )
    gates["native_bitwise_price_macro_and_filing_prefix"] = causal
    summary = {
        "schema": INDEX_SCHEMA,
        "authority_state": "OBSERVE",
        "sealed_looks": 0,
        "verdict": "NO_PROMOTION",
        "source_commit": gpu["binding"]["source_commit"],
        "canonical_sha256": gpu["canonical_sha256"],
        "cuda_sha256": sha256_file(cuda / "gpu.json"),
        **formal,
        "alpha50_comparison": comparison,
        "absolute_macro_correlation_below_0_10": (
            phase.get("rho_MacroV3") is not None and abs(phase["rho_MacroV3"]) < MACRO_CORRELATION_TARGET
        ),
        "causality_pass_counts": counts,
        "annualized_phase_pooled_vol_5bp": vol[:, FEE5].tolist(),
        "annualized_mean_phase_turnover_5bp": turnover.tolist(),
        "phase_pooled_development": metrics,
        "phase_pooled_cpcv": cpcv,
        "gates": gates,
    }
    write_json(output / "formal.json", summary)
    return summary


def publish(inputs, cuda, registry, formal, output):
    summary = read_json(formal / "formal.json")
    transport = read_json(cuda / "transport.json")
    result = cuda / "result.zip"
    if (
        summary["cuda_sha256"] != sha256_file(cuda / "gpu.json")
        or transport["result_sha256"] != sha256_file(result)
        or not 0 < result.stat().st_size == transport["result_bytes"] <= RESULT_LIMIT_BYTES
    ):
        raise ValueError("ALPHA-58 compressed result is unbound")
    prefix = f"bayn-research-results/{EXPERIMENT}"
    entries = publish_artifacts(cuda, registry, formal, output, study=ALPHA58)
    entries["inputs.json"] = upload((inputs / "inputs.json").read_bytes(), prefix, "inputs.json", "application/json")
    entries["result.zip"] = upload(result.read_bytes(), prefix, "result.zip", "application/zip")
    data = json.dumps(entries, sort_keys=True, separators=(",", ":"), allow_nan=False).encode()
    index = upload(data, prefix, "artifact-index.json", "application/json")
    evidence = {"artifact_index": index, "artifacts": entries}
    write_json(output, evidence)
    return evidence


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    sub = parser.add_subparsers(dest="command", required=True)
    commands = {
        "register": (("registry",), partial(register, cohort_id=COHORT, member_ids=MEMBER_IDS)),
        "evaluate": (("pack", "inputs", "cuda", "registry", "output"), evaluate),
        "publish": (("inputs", "cuda", "registry", "formal", "output"), publish),
    }
    for name, (fields, _) in commands.items():
        child = sub.add_parser(name)
        for field in fields:
            child.add_argument(field, type=lambda path: Path(path).resolve())
    args = parser.parse_args()
    fields, execute = commands[args.command]
    if (result := execute(*(getattr(args, field) for field in fields))) is not None:
        print(json.dumps(result, indent=2, allow_nan=False))


if __name__ == "__main__":
    main()
