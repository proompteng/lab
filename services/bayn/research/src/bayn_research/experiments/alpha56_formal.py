"""Verify CUDA evidence, replay the fixed cohort, and compare four matched allocator books."""

import argparse
import hashlib
import io
import json
import math
import re
import subprocess
from functools import partial
from pathlib import Path

import numpy as np

from bayn_research.data.alpha34_equities import DEV_END, STOCKS
from bayn_research.data.alpha56 import filing_offsets, load_study
from bayn_research.experiments.alpha33_publish import upload
from bayn_research.experiments.alpha42_eval import write_json
from bayn_research.experiments.alpha42_formal import _matches_accelerator, register, shadow_input
from bayn_research.experiments.alpha44_formal import (
    formal_replays,
    pooled_daily_turnover,
    publish,
    read_json,
    run_shadow,
    verify_source,
)
from bayn_research.experiments.alpha44_protocol import COSTS, GROUPS, TEST_GROUPS
from bayn_research.experiments.alpha49_protocol import MAX_CORRELATION, MAX_PBO, MIN_DSR, MIN_SHARPE, PHASES
from bayn_research.experiments.alpha50_formal import native_prefix_passes, verify_fold_evidence, verify_primary_surfaces
from bayn_research.experiments.alpha50_protocol import LABELS as ALPHA50_LABELS
from bayn_research.experiments.alpha50_protocol import MIN_POSITIVE_FRACTION
from bayn_research.experiments.alpha50_protocol import PRIMARY_INDEX as ALPHA50_PRIMARY
from bayn_research.experiments.alpha56_protocol import (
    ALPHA50_INDEX_SHA256,
    ALPHA50_PREFIX,
    ARMS,
    CUDA_SCHEMA,
    ETFS,
    EXPERIMENT,
    HYPOTHESIS,
    LABELS,
    NEURAL_FEATURES,
    PRICE_ONLY,
    PRICE_PROBE,
    PRIMARY,
    PRIMARY_INDEX,
    RESULT_BYTES,
    REVIEW_START,
    SEEDS,
    WIDTH,
    read_phase_returns,
)
from bayn_research.experiments.run_alpha42 import LEASE_MINUTES
from bayn_research.experiments.run_alpha56 import ALPHA56
from bayn_research.models.alpha42_features import CADENCE, EMBARGO, FIT_HISTORY, MAX_DIAGONAL_SHARE, PURGE, REFIT_EVERY
from bayn_research.models.alpha42_features import COSTS as FOLD_COSTS
from bayn_research.playground.colab_runner import CHUNK_BYTES
from bayn_research.playground.dev_pack import sha256_file
from bayn_research.validation.cpcv import deflated_sharpe_ratio
from bayn_research.validation.portfolio import performance

COHORT = "alpha56-dev-retrospective"
MEMBER_IDS = tuple(f"{EXPERIMENT}-{i:02d}" for i in range(1, len(ARMS) + 1))
CAPACITY_PARAMETERS = [
    {
        "architecture": "attention",
        "track": "B",
        "holdingsSessions": CADENCE * depth,
        "rollingFitSessions": FIT_HISTORY,
        "refitEverySessions": REFIT_EVERY,
        "varianceShareCapBps": round(MAX_DIAGONAL_SHARE * 10_000),
    }
    for _, depth in ARMS
]
GET = """
import { S3Client } from 'bun'
const [key, limit] = process.argv.slice(1)
try {
  const client = new S3Client({
    endpoint: Bun.env.AGENTS_ARTIFACTS_ENDPOINT, bucket: 'agents-artifacts', region: 'us-east-1',
  })
  const response = await fetch(client.presign(key, { method: 'GET', expiresIn: 60 }), {
    redirect: 'error', decompress: false, signal: AbortSignal.timeout(25_000),
  })
  if (!response.ok || !response.body) {
    console.error('S3 GET HTTP ' + response.status)
    process.exit(1)
  }
  let size = 0
  for await (const chunk of response.body) {
    size += chunk.byteLength
    if (size > Number(limit)) throw new Error('size')
    await Bun.write(Bun.stdout, chunk)
  }
} catch {
  console.error('Approved S3 readback failed')
  process.exitCode = 1
}
"""


def read_object(key, digest, limit):
    result = subprocess.run(
        ["bun", "--no-install", "-e", GET, "--", key, str(limit)], capture_output=True, check=False, timeout=45
    )
    if result.returncode:
        raise ValueError(f"ALPHA-50 artifact {key}: {result.stderr.decode().strip()}")
    if hashlib.sha256(result.stdout).hexdigest() != digest:
        raise ValueError(f"ALPHA-50 artifact digest mismatch: {key}")
    return result.stdout


def registered_alpha50(dates):
    key = f"{ALPHA50_PREFIX}/{ALPHA50_INDEX_SHA256}.artifact-index.json"
    row = json.loads(read_object(key, ALPHA50_INDEX_SHA256, 16_384))["phases.npz"]
    digest = row["sha256"]
    key = f"{ALPHA50_PREFIX}/{digest}.phases.npz"
    if (
        not re.fullmatch(r"[0-9a-f]{64}", digest)
        or row["uri"] != f"s3://agents-artifacts/{key}"
        or type(row["bytes"]) is not int
        or not 0 < row["bytes"] <= 4 * 1024**2
    ):
        raise ValueError("invalid ALPHA-50 phase evidence index")
    raw = read_object(key, digest, row["bytes"])
    if len(raw) != row["bytes"]:
        raise ValueError("ALPHA-50 phase archive size disagrees with its index")
    with np.load(io.BytesIO(raw), allow_pickle=False) as archive:
        pooled = archive["phase_pooled_family"]
        if (
            archive["arms"].tolist() != list(ALPHA50_LABELS)
            or archive["costs"].tolist() != list(COSTS)
            or not np.array_equal(archive["dates"], dates)
            or pooled.shape != (len(ALPHA50_LABELS), len(COSTS), len(dates))
            or pooled.dtype != np.float64
        ):
            raise ValueError("ALPHA-50 does not match the registered review dates, arms or fees")
        peer = pooled[ALPHA50_PRIMARY, COSTS.index(5)]
    if not np.isfinite(peer).all() or (peer <= -1).any() or peer.std() == 0:
        raise ValueError("invalid registered ALPHA-50 return vector")
    return peer, row


def verify_result_zip(cuda, transport):
    size = (cuda / "result.zip").stat().st_size
    if not 0 < size <= RESULT_BYTES or transport["result_bytes"] != size:
        raise ValueError("compressed ALPHA-56 result exceeds the registered bound or differs from transport")
    if sha256_file(cuda / "result.zip") != transport["result_sha256"]:
        raise ValueError("ALPHA-56 readback archive digest mismatch")


def verify_admission(market, inputs, cuda):
    transport = read_json(cuda / "transport.json")
    verify_result_zip(cuda, transport)
    gpu, canonical = (read_json(cuda / name) for name in ("gpu.json", "canonical.json"))
    spec, binding, prereg = transport["runtime_spec"], gpu["binding"], canonical["preregistration"]
    parity = gpu["replay_parity_max"]
    if (
        transport["lease_minutes"] != LEASE_MINUTES
        or transport["chunk_bytes"] != CHUNK_BYTES
        or transport["runtimes_after_cleanup"] != []
        or set(transport["files"]) != set(ALPHA56.outputs)
        or any(sha256_file(cuda / name) != digest for name, digest in transport["files"].items())
        or spec["variant"] != "VARIANT_GPU"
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
    ):
        raise ValueError("ALPHA-56 CUDA provenance, replay accounting, and lease invariants must match")
    verify_source(binding, study=ALPHA56)
    if (
        sha256_file(market) != binding["pack_sha256"]
        or sha256_file(inputs / "calendar.parquet") != binding["calendar_sha256"]
        or binding["etfs"] != list(ETFS)
        or any(binding[key] != val for key, val in read_json(inputs / "inputs.json").items())
    ):
        raise ValueError("ALPHA-56 receipt did not bind the admitted archive and filing evidence")
    policies = len(NEURAL_FEATURES) * len(SEEDS)
    shapes = {
        "embed": (policies, sum(map(len, NEURAL_FEATURES.values())), WIDTH),
        "attention": (policies, WIDTH, 1),
        "gate": (policies, WIDTH, WIDTH),
        "residual": (policies, WIDTH, WIDTH),
        "score": (policies, WIDTH, 1),
        "log_tau": (policies,),
    }
    with np.load(cuda / "checkpoint.npz", allow_pickle=False) as checkpoint:
        if set(checkpoint.files) != set(shapes) or any(
            checkpoint[name].shape != shape or not np.isfinite(checkpoint[name]).all() for name, shape in shapes.items()
        ):
            raise ValueError("ALPHA-56 must retain a finite WIDTH=16 checkpoint for all ten policies")
    panel, _ = load_study(inputs, binding, warmup=REVIEW_START)
    dates = panel.dates[REVIEW_START:]
    pivots = [panel.dates[i] for i in filing_offsets(len(panel.dates), REVIEW_START)]
    if (
        gpu["review"] != [dates[0], dates[-1]]
        or [gpu["causal_pivot"], *(row["pivot"] for row in gpu["extra_causality"])] != pivots
        or binding["filing_shock_first_filed"] != pivots
    ):
        raise ValueError("ALPHA-56 review or causal pivots differ from the admitted calendar")
    return gpu, canonical, panel


def verify_phases(paths, dates, gpu, canonical):
    family, zero, full = read_phase_returns(paths)
    sr, fills, turnover = (paths[f"phase_full_{key}"] for key in ("sharpe", "fills", "turnover"))
    if (
        not np.array_equal(paths["dates"], dates)
        or paths["arms"].tolist() != list(LABELS)
        or paths["costs"].tolist() != list(COSTS)
        or family.shape != (len(ARMS), len(dates))
        or zero.shape != (len(COSTS), len(dates))
        or full.shape != zero.shape
        or any(not np.isfinite(v).all() or (v <= -1).any() for v in (family, zero, full))
        or any(a.shape != (len(ARMS), CADENCE, len(COSTS)) for a in (sr, fills, turnover))
        or (fills < 0).any()
        or not (np.isfinite(turnover) & (turnover >= 0)).all()
    ):
        raise ValueError("compact CUDA evidence does not cover all registered paths, dates and fees")
    primary = full[COSTS.index(5)]
    digests = gpu["phase_pooled_5bp_sha256"]
    if (
        len(digests) != len(ARMS)
        or any(not re.fullmatch(r"[0-9a-f]{64}", v) for v in digests)
        or digests[PRIMARY_INDEX] != hashlib.sha256(primary.tobytes()).hexdigest()
        or family[PRIMARY_INDEX].tobytes() != full[COSTS.index(0)].tobytes()
    ):
        raise ValueError("5 bp path identities or duplicate 0 bp primary differ from the CUDA evidence")
    verify_primary_surfaces(zero, full, canonical)
    cpcv = verify_fold_evidence(paths, dates, gpu, canonical, labels=LABELS, primary=PRIMARY_INDEX)
    metrics = gpu["phase_pooled_development"]
    if set(metrics) != set(LABELS) or any(set(row) != set(map(str, COSTS)) for row in metrics.values()):
        raise ValueError("missing phase-pooled cost surface")
    for label, series in zip(LABELS, family, strict=True):
        replayed = dict(zip(COSTS, full, strict=True)) if label == PRIMARY else {0: series}
        for bp, net in replayed.items():
            for name, value in performance(net, 252).items():
                other = metrics[label][str(bp)][name]
                if value != other and (value is None or other is None or not math.isclose(value, other, abs_tol=1e-12)):
                    raise ValueError(f"compact return vector disagrees with {label} at {bp} bp: {name}")
    for bp in FOLD_COSTS:
        sharpes = [metrics[label][str(bp)]["sharpe"] for label in LABELS]
        dispersion = float(np.std(sharpes, ddof=1) / math.sqrt(252)) if None not in sharpes else 0.0
        cpcv[str(bp)]["dsr"], _ = deflated_sharpe_ratio(full[COSTS.index(bp)], len(LABELS), dispersion)
    active = bool(np.isfinite(sr).all() and (fills > 0).all())
    return family, primary, cpcv, turnover[:, :, COSTS.index(5)].mean(axis=1), active


def pearson(left, right):
    if left.shape != right.shape or left.ndim != 1 or not np.isfinite(left).all() or not np.isfinite(right).all():
        raise ValueError("Pearson requires aligned finite daily vectors")
    return None if left.std() == 0 or right.std() == 0 else float(np.corrcoef(left, right)[0, 1])


def joint_shadow(panel, primary, peer, output, single):
    dates, basis, shy = panel.dates[REVIEW_START:], panel.baseline[REVIEW_START:], panel.shy[REVIEW_START:, 3]
    carry = np.r_[0, shy[1:] / shy[:-1] - 1]
    overlays = (("ALPHA-50", peer),)
    with_peer = run_shadow(output, "alpha50", shadow_input(dates, basis, carry, additional=overlays))
    joint = run_shadow(
        output, "joint", shadow_input(dates, basis, carry, additional=(*overlays, (EXPERIMENT, primary)))
    )
    control = int(single["control_terminal_wealth_micros"])
    three = int(with_peer[-1]["closingWealthMicros"])
    four = int(joint[-1]["closingWealthMicros"])
    scale = 252 * 10_000 / len(dates)
    return {
        "alpha50_terminal_wealth_micros": str(three),
        "joint_terminal_wealth_micros": str(four),
        "alpha50_marginal_bp_per_year": math.log(three / control) * scale,
        "joint_marginal_bp_per_year": math.log(four / control) * scale,
        "alpha56_incremental_bp_per_year": math.log(four / three) * scale,
    }


def prefix_passes(row):
    return native_prefix_passes((row,), labels=LABELS, price_only=PRICE_ONLY, price_probe=PRICE_PROBE) and all(
        len(digests := probe["prefix_sha256"]) == 2
        and digests[0] == digests[1]
        and re.fullmatch(r"[0-9a-f]{64}", digests[0])
        for probe in row["causality"].values()
    )


def evaluate(market, inputs, cuda, registry, output):
    gpu, canonical, panel = verify_admission(market, inputs, cuda)
    dates = panel.dates[REVIEW_START:]
    peer, peer_evidence = registered_alpha50(dates)
    with np.load(cuda / "phases.npz", allow_pickle=False) as paths:
        daily_turnover = pooled_daily_turnover(paths)
        family, primary, cpcv, turnover, active = verify_phases(paths, dates, gpu, canonical)
    correlations = {
        key: pearson(primary, subject)
        for key, subject in zip(
            ("rho_B0", "rho_MacroV3", "rho_ALPHA50"), (*panel.baseline[REVIEW_START:].T, peer), strict=True
        )
    }
    formal = formal_replays(
        panel,
        family,
        primary,
        registry,
        output,
        gpu["binding"],
        study=ALPHA56,
        daily_turnover=daily_turnover,
        cohort_id=COHORT,
        member_ids=MEMBER_IDS,
        policy_parameters=CAPACITY_PARAMETERS,
    )
    joint = joint_shadow(panel, primary, peer, output, formal["shadow"])
    native = tuple(prefix_passes(row) for row in (gpu, *gpu["extra_causality"], *gpu["folds"]))
    metrics, phase = gpu["phase_pooled_development"], canonical["stress"]["phase_average"]
    gates = canonical["dev_gates"] | {
        f"phase_pooled_sharpe_{bp}bp": (sr := metrics[PRIMARY][str(bp)]["sharpe"]) is not None and sr >= floor
        for bp, floor in zip(FOLD_COSTS, MIN_SHARPE, strict=True)
    }
    gates.update(
        phase_pooled_pbo=all(row["pbo"] is not None and row["pbo"] <= MAX_PBO for row in cpcv.values()),
        phase_pooled_dsr=all(row["dsr"] is not None and row["dsr"] >= MIN_DSR for row in cpcv.values()),
        phase_pooled_positive_folds=all(
            row["positive_test_fraction"] >= MIN_POSITIVE_FRACTION for row in cpcv.values()
        ),
        phase_pooled_orthogonal=all(rho is not None and abs(rho) < MAX_CORRELATION for rho in correlations.values()),
        distinct_phase_pooled_paths=len(set(gpu["phase_pooled_5bp_sha256"])) == len(ARMS),
        native_complete_folds=gpu["complete_folds"],
        native_bitwise_price_and_filing_prefix=len(native) == len(canonical["causality"]) == 23 and all(native),
        all_phases_executable=active and len(phase.get("phase_sharpes_5bp", [])) == phase["phases"] == CADENCE,
        positive_shadow_marginal_log_growth=formal["shadow"]["marginal_log_growth"] > 0,
        positive_joint_marginal_log_growth=joint["joint_marginal_bp_per_year"] > 0,
        positive_joint_incremental_log_growth=joint["alpha56_incremental_bp_per_year"] > 0,
        prospective_e_bh=formal["recursive"][PRIMARY].get("prospectivePromoted") is True,
    )
    summary = {
        "schema": "bayn.research.alpha56.formal.v1",
        "authority_state": "OBSERVE",
        "sealed_looks": 0,
        "verdict": "NO_PROMOTION",
        "source_commit": gpu["binding"]["source_commit"],
        "canonical_sha256": gpu["canonical_sha256"],
        "cuda_sha256": sha256_file(cuda / "gpu.json"),
        **formal,
        "joint_shadow": joint,
        "correlations_5bp": correlations,
        "alpha50_index_sha256": ALPHA50_INDEX_SHA256,
        "alpha50_return_evidence": peer_evidence,
        "phase_pooled_development": metrics,
        "phase_pooled_cpcv": cpcv,
        "annualized_mean_phase_turnover_5bp": turnover.tolist(),
        "native_joint_prefix_passes": sum(native),
        "gates": gates,
    }
    write_json(output / "formal.json", summary)
    return summary


def publish_index(inputs, cuda, registry, formal, output):
    summary, transport = read_json(formal / "formal.json"), read_json(cuda / "transport.json")
    verify_result_zip(cuda, transport)
    if summary["cuda_sha256"] != sha256_file(cuda / "gpu.json"):
        raise ValueError("ALPHA-56 CUDA receipt has changed since formal verification")
    entries = publish(cuda, registry, formal, output, study=ALPHA56)
    prefix = f"bayn-research-results/{EXPERIMENT}"
    entries["inputs.json"] = upload((inputs / "inputs.json").read_bytes(), prefix, "inputs.json", "application/json")
    entries["result.zip"] = upload((cuda / "result.zip").read_bytes(), prefix, "result.zip", "application/zip")
    raw = json.dumps(entries, sort_keys=True, separators=(",", ":"), allow_nan=False).encode()
    index = upload(raw, prefix, "artifact-index.json", "application/json")
    write_json(output, index)
    return index


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    sub = parser.add_subparsers(dest="command", required=True)
    commands = {
        "register": (("registry",), partial(register, cohort_id=COHORT, member_ids=MEMBER_IDS)),
        "evaluate": (("market", "inputs", "cuda", "registry", "output"), evaluate),
        "publish": (("inputs", "cuda", "registry", "formal", "output"), publish_index),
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
