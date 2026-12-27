"""Verify ALPHA-55 CUDA evidence, replay the formal CLIs, and read the registered ALPHA-50 control."""

import argparse
import gzip
import hashlib
import io
import json
import math
import os
import re
import subprocess
from functools import partial
from pathlib import Path

import numpy as np

from bayn_research.data.alpha34_equities import STOCKS
from bayn_research.experiments.alpha33_publish import upload
from bayn_research.experiments.alpha42_eval import write_json
from bayn_research.experiments.alpha42_formal import register
from bayn_research.experiments.alpha44_formal import formal_replays, pooled_daily_turnover, read_json
from bayn_research.experiments.alpha44_formal import publish as publish_artifacts
from bayn_research.experiments.alpha44_protocol import COSTS
from bayn_research.experiments.alpha49_formal import verify_audit
from bayn_research.experiments.alpha50_formal import (
    development_gates,
    policy_parameters,
    verify_admission,
    verify_fold_evidence,
    verify_phase_totals,
    verify_primary_surfaces,
)
from bayn_research.experiments.alpha50_protocol import LABELS, PRIMARY, PRIMARY_INDEX
from bayn_research.experiments.alpha55_protocol import (
    AUDIT_LIMITS,
    BASELINE_INDEX_SHA256,
    BASELINE_INDEX_URI,
    BASELINE_SHADOW_BP,
    CUDA_SCHEMA,
    EXPERIMENT,
    PERFORMANCE_KEYS,
)
from bayn_research.experiments.run_alpha55 import ALPHA55, verify_panel_binding, verify_result_size
from bayn_research.models.alpha42_features import COSTS as FOLD_COSTS
from bayn_research.models.alpha42_features import WARMUP, WIDTH
from bayn_research.validation.cpcv import deflated_sharpe_ratio
from bayn_research.validation.portfolio import performance

COHORT = "alpha55-dev-retrospective"
MEMBER_IDS = tuple(f"{EXPERIMENT}-{i:02d}" for i in range(1, len(LABELS) + 1))
FEE5 = COSTS.index(5)
PREFIX = f"bayn-research-results/{EXPERIMENT}"
BUCKET_URI = "s3://agents-artifacts/"
BASELINE_PREFIX = BUCKET_URI + "bayn-research-results/ALPHA-50/"
_DOWNLOAD = """
const [key] = process.argv.slice(1)
const s3 = new Bun.S3Client({
  endpoint: Bun.env.AGENTS_ARTIFACTS_ENDPOINT, bucket: 'agents-artifacts', region: 'us-east-1',
})
try {
  const r = await fetch(s3.presign(key, { method: 'GET', expiresIn: 60 }), {
    redirect: 'error', decompress: false, signal: AbortSignal.timeout(30_000),
  })
  if (!r.ok) throw new Error('GET HTTP ' + r.status)
  await Bun.write(Bun.stdout, r)
} catch (error) {
  const message = error instanceof Error ? error.message : ''
  console.error(/^GET HTTP [0-9]{3}$/.test(message) ? message : 'Approved S3 transport failed')
  process.exitCode = 1
}
"""


def read_baseline_object(uri, digest):
    if (
        not re.fullmatch(r"[a-f0-9]{64}", digest)
        or not re.fullmatch(re.escape(BASELINE_PREFIX + digest) + r"\.[a-z0-9.-]+", uri)
        or not os.getenv("AGENTS_ARTIFACTS_ENDPOINT")
    ):
        raise ValueError("unregistered ALPHA-50 artifact or missing approved artifact endpoint")
    read = subprocess.run(
        ["bun", "--no-install", "-e", _DOWNLOAD, "--", uri.removeprefix(BUCKET_URI)],
        capture_output=True,
        check=False,
        timeout=45,
    )
    if read.returncode:
        raise RuntimeError(f"registered ALPHA-50 readback: {read.stderr.decode().strip()}")
    if hashlib.sha256(read.stdout).hexdigest() != digest:
        raise ValueError("registered ALPHA-50 artifact SHA-256 mismatch")
    return read.stdout


def baseline_evidence(dates):
    index = json.loads(read_baseline_object(BASELINE_INDEX_URI, BASELINE_INDEX_SHA256))

    def artifact(name):
        record = index[name]
        raw = read_baseline_object(record["uri"], record["sha256"])
        if len(raw) != record["bytes"]:
            raise ValueError(f"registered ALPHA-50 artifact length mismatch: {name}")
        return raw

    with np.load(io.BytesIO(artifact("phases.npz")), allow_pickle=False) as paths:
        if (
            not np.array_equal(paths["dates"], dates)
            or paths["arms"].tolist() != list(LABELS)
            or paths["costs"].tolist() != list(COSTS)
        ):
            raise ValueError("ALPHA-50 and ALPHA-55 must share the registered arms, fees and exact review dates")
        returns = paths["phase_pooled_family"][PRIMARY_INDEX, FEE5]
        if returns.shape != dates.shape or not np.isfinite(returns).all() or (returns <= -1).any():
            raise ValueError("invalid ALPHA-50 primary return path")
    summary = json.loads(gzip.decompress(artifact("formal")))["formal"]["formal.json"]
    shadow = summary["shadow"]
    if (
        summary["schema"] != "bayn.research.alpha50.formal.v1"
        or summary["canonical_sha256"] != index["canonical.json"]["sha256"]
        or round(shadow["annualized_marginal_log_growth_bp"], 3) != BASELINE_SHADOW_BP
    ):
        raise ValueError("ALPHA-50 comparison differs from the registered formal shadow")
    return returns, shadow, index["phases.npz"]["sha256"]


def audit(row, sessions, *, review_sessions):
    verify_audit(row, sessions, limits=AUDIT_LIMITS | {"max_feasible_gross_error": 1e-12})
    evidence = row["constraints"]
    for key, low, high in (
        ("mean_target_gross", 0, 1),
        ("mean_target_active_names", 0, len(STOCKS)),
        ("cash_targets", 0, review_sessions),
    ):
        values = evidence[key]
        if len(values) != len(LABELS) or any(not low <= value <= high for value in values):
            raise ValueError(f"invalid ALPHA-55 audit: {key}")


def compact_paths(paths, n_sessions):
    zero_fee, pooled, phase_zero, surface, vol, hashes = (
        paths[key]
        for key in (
            "pooled_zero_fee",
            "pooled_primary",
            "phase_zero_primary",
            "pooled_performance",
            "pooled_vol",
            "pooled_net_5bp_sha256",
        )
    )
    if (
        zero_fee.shape != (len(LABELS), n_sessions)
        or any(path.shape != (len(COSTS), n_sessions) for path in (pooled, phase_zero))
        or any(not (np.isfinite(path) & (path > -1)).all() for path in (zero_fee, pooled, phase_zero))
        or not np.array_equal(zero_fee[PRIMARY_INDEX], pooled[0])
        or surface.shape != (len(LABELS), len(COSTS), len(PERFORMANCE_KEYS))
        or np.isinf(surface).any()
        or not np.isfinite(surface[..., [0, 2, 4]]).all()
        or vol.shape != surface.shape[:2]
        or not (np.isfinite(vol) & (vol >= 0)).all()
        or hashes.shape != (len(LABELS),)
        or not all(isinstance(h, str) and re.fullmatch(r"[a-f0-9]{64}", h) for h in hashes)
        or hashes[PRIMARY_INDEX] != hashlib.sha256(pooled[FEE5].tobytes()).hexdigest()
    ):
        raise ValueError("invalid compact CUDA return evidence")
    metrics = {
        label: {
            str(bp): {key: None if np.isnan(x) else float(x) for key, x in zip(PERFORMANCE_KEYS, row, strict=True)}
            for bp, row in zip(COSTS, arm, strict=True)
        }
        for label, arm in zip(LABELS, surface, strict=True)
    }

    def agrees(row, stored):
        return all(
            v == stored[key]
            or (v is not None and stored[key] is not None and math.isclose(v, stored[key], abs_tol=1e-12, rel_tol=0))
            for key, v in performance(row, 252).items()
        )

    if any(not agrees(row, metrics[label]["0"]) for label, row in zip(LABELS, zero_fee, strict=True)) or any(
        not agrees(row, metrics[PRIMARY][str(bp)]) for bp, row in zip(COSTS, pooled, strict=True)
    ):
        raise ValueError("CUDA cost summary does not match the retained exact returns")
    checks = ((vol[:, 0], zero_fee), (vol[PRIMARY_INDEX], pooled))
    if any(not np.allclose(s, r.std(axis=-1, ddof=1) * math.sqrt(252), atol=1e-12, rtol=0) for s, r in checks):
        raise ValueError("CUDA volatility summary does not match the retained exact returns")
    return zero_fee, pooled, phase_zero, metrics, vol, len(set(hashes)) == len(LABELS)


def compare(dates, daily, shadow, canonical_gates):
    baseline, old_shadow, phases_sha256 = baseline_evidence(dates)
    vols = [float(r.std(ddof=1) * math.sqrt(252)) for r in (daily, baseline)]
    lift = shadow["annualized_marginal_log_growth_bp"]
    previous = old_shadow["annualized_marginal_log_growth_bp"]
    if min(vols) <= 0 or shadow["control_terminal_wealth_micros"] != old_shadow["control_terminal_wealth_micros"]:
        raise ValueError("direct ALPHA-50 comparison requires nonconstant returns and the same shadow control")
    all_canonical = all(canonical_gates.values())
    return {
        "alpha50_index_sha256": BASELINE_INDEX_SHA256,
        "alpha50_paths_sha256": phases_sha256,
        "rho": float(np.corrcoef(daily, baseline)[0, 1]),
        "vol_55": vols[0],
        "vol_50": vols[1],
        "vol_ratio_55_over_50": vols[0] / vols[1],
        "alpha50_shadow_bp_per_year": previous,
        "delta_shadow_bp_per_year": lift - BASELINE_SHADOW_BP,
        "delta_shadow_bp_per_year_vs_unrounded": lift - previous,
        "all_canonical_dev_gates": all_canonical,
        "strictly_dominates_on_shadow_and_canonical": all_canonical and lift > previous,
    }


def evaluate(pack, inputs, cuda, registry, output):
    gpu, canonical, panel = verify_admission(pack, inputs, cuda, study=ALPHA55, schema=CUDA_SCHEMA)
    verify_panel_binding(gpu["binding"])
    transport = read_json(cuda / "transport.json")
    verify_result_size(transport["result_bytes"])
    if transport["session_deleted"] is not True or transport["runtime_deleted"] is not True:
        raise ValueError("owned runtime and session cleanup were not acknowledged")
    if not 0 <= gpu["projection_parity_max"] <= 1e-10:
        raise ValueError("missing float64 CPU/CUDA projection parity")
    with np.load(cuda / "checkpoint.npz", allow_pickle=False) as checkpoint:
        if checkpoint["embed"].shape[-1] != WIDTH:
            raise ValueError("unexpected ALPHA-50 expert width in the ALPHA-55 checkpoint")
    dates = panel.dates[WARMUP:]
    with np.load(cuda / "phases.npz", allow_pickle=False) as paths:
        daily_turnover = pooled_daily_turnover(paths)
        turnover, active = verify_phase_totals(paths, dates)
        cpcv = verify_fold_evidence(paths, dates, gpu, canonical, audit=partial(audit, review_sessions=len(dates)))
        zero_fee, pooled, phase_zero, metrics, vol, distinct = compact_paths(paths, len(dates))
    verify_primary_surfaces(phase_zero, pooled, canonical)
    for bp in FOLD_COSTS:
        net = pooled[COSTS.index(bp)]
        bank = np.array([metrics[arm][str(bp)]["sharpe"] for arm in LABELS], dtype=np.float64) / math.sqrt(252)
        cpcv[str(bp)]["dsr"], _ = deflated_sharpe_ratio(
            net, len(LABELS), float(bank.std(ddof=1)) if np.isfinite(bank).all() else 0.0
        )

    formal = formal_replays(
        panel,
        zero_fee,
        pooled[FEE5],
        registry,
        output,
        gpu["binding"],
        study=ALPHA55,
        daily_turnover=daily_turnover,
        cohort_id=COHORT,
        member_ids=MEMBER_IDS,
        policy_parameters=policy_parameters(),
    )
    summary = {
        "schema": "bayn.research.alpha55.formal.v1",
        "authority_state": "OBSERVE",
        "sealed_looks": 0,
        "verdict": "NO_PROMOTION",
        "source_commit": gpu["binding"]["source_commit"],
        "canonical_sha256": gpu["canonical_sha256"],
        **formal,
        "alpha50_comparison": compare(dates, pooled[FEE5], formal["shadow"], canonical["dev_gates"]),
        "annualized_phase_pooled_vol_5bp": vol[:, FEE5].tolist(),
        "annualized_mean_phase_turnover_5bp": turnover.tolist(),
        "phase_pooled_development": metrics,
        "phase_pooled_cpcv": cpcv,
        "gates": development_gates(gpu, canonical, metrics, cpcv, formal, active=active, distinct=distinct),
    }
    write_json(output / "formal.json", summary)
    return summary


def publish(cuda, registry, formal, output):
    artifacts = publish_artifacts(cuda, registry, formal, output, study=ALPHA55)
    index = upload(output.read_bytes(), PREFIX, "artifact-index.json", "application/json")
    evidence = {"artifact_index": index, "artifacts": artifacts}
    write_json(output, evidence)
    return evidence


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    sub = parser.add_subparsers(dest="command", required=True)
    commands = {
        "register": (("registry",), partial(register, cohort_id=COHORT, member_ids=MEMBER_IDS)),
        "evaluate": (("pack", "inputs", "cuda", "registry", "output"), evaluate),
        "publish": (("cuda", "registry", "formal", "output"), publish),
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
