"""Verify compact CUDA evidence and run the unchanged Bayn formal and shadow replays."""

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
from bayn_research.data.alpha44 import filing_pivot, load_panel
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
from bayn_research.experiments.alpha50_protocol import MIN_POSITIVE_FRACTION
from bayn_research.experiments.alpha54_protocol import (
    ALPHA50_INDEX_SHA256,
    ALPHA50_PREFIX,
    ARMS,
    COMPACT_COSTS,
    CUDA_SCHEMA,
    ETFS,
    EXPERIMENT,
    LABELS,
    PRICE_ONLY,
    PRIMARY,
    PRIMARY_INDEX,
    WIDTH,
    extra_pivots,
    read_phase_returns,
)
from bayn_research.experiments.run_alpha42 import LEASE_MINUTES
from bayn_research.experiments.run_alpha54 import ALPHA54
from bayn_research.models.alpha42_features import (
    CADENCE,
    EMBARGO,
    FIT_HISTORY,
    MAX_DIAGONAL_SHARE,
    PURGE,
    REFIT_EVERY,
    WARMUP,
)
from bayn_research.models.alpha42_features import COSTS as FOLD_COSTS
from bayn_research.models.alpha54_sleeve4 import ANCHOR_NAMES, TAIL_NAMES
from bayn_research.playground.colab_runner import CHUNK_BYTES
from bayn_research.playground.dev_pack import sha256_file
from bayn_research.validation.cpcv import deflated_sharpe_ratio
from bayn_research.validation.portfolio import performance

FEATURE_COUNT = len(TAIL_NAMES) + len(ANCHOR_NAMES)
COHORT = "alpha54-dev-retrospective"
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
GET_OBJECT = """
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
    attempt = subprocess.run(
        ["bun", "--no-install", "-e", GET_OBJECT, "--", key, str(limit)],
        check=False,
        capture_output=True,
        timeout=45,
    )
    if attempt.returncode:
        raise ValueError(f"ALPHA-50 artifact {key}: {attempt.stderr.decode().strip()}")
    if hashlib.sha256(attempt.stdout).hexdigest() != digest:
        raise ValueError(f"ALPHA-50 artifact digest mismatch: {key}")
    return attempt.stdout


def registered_alpha50(dates):
    net, _, evidence = registered_alpha50_surface(dates)
    return net[COSTS.index(5)], evidence


def registered_alpha50_surface(dates):
    index = json.loads(
        read_object(f"{ALPHA50_PREFIX}/{ALPHA50_INDEX_SHA256}.artifact-index.json", ALPHA50_INDEX_SHA256, 16_384)
    )
    row = index["phases.npz"]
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
        from bayn_research.experiments.alpha50_protocol import LABELS as PEERS
        from bayn_research.experiments.alpha50_protocol import PRIMARY_INDEX as PEER_PRIMARY

        pooled = archive["phase_pooled_family"]
        if (
            archive["arms"].tolist() != list(PEERS)
            or archive["costs"].tolist() != list(COSTS)
            or not np.array_equal(archive["dates"], dates)
            or pooled.shape != (len(PEERS), len(COSTS), len(dates))
        ):
            raise ValueError("ALPHA-50 phase archive differs from the preregistered review dates, arms or costs")
        peer = pooled[PEER_PRIMARY]
        turnover = archive["phase_full_turnover"]
        if turnover.shape != (len(PEERS), CADENCE, len(COSTS)) or not (np.isfinite(turnover) & (turnover >= 0)).all():
            raise ValueError("invalid ALPHA-50 phase turnover evidence")
        mean_turnover = turnover[PEER_PRIMARY].mean(axis=0)
    if not np.isfinite(peer).all() or (peer <= -1).any() or (peer.std(axis=1) == 0).any():
        raise ValueError("ALPHA-50 registered return vector is undefined")
    return peer, mean_turnover, row


def verify_admission(
    market,
    inputs,
    cuda,
    *,
    study=ALPHA54,
    schema=CUDA_SCHEMA,
    width=WIDTH,
    feature_count=FEATURE_COUNT,
    filing_pivots=extra_pivots,
):
    registration = study.protocol()
    seeds = registration["training"]["seeds"]
    transport = read_json(cuda / "transport.json")
    gpu, canonical = (read_json(cuda / name) for name in ("gpu.json", "canonical.json"))
    spec, binding, prereg = transport["runtime_spec"], gpu["binding"], canonical["preregistration"]
    parity = gpu["replay_parity_max"]
    result = cuda / "result.zip"
    if (
        transport["lease_minutes"] != LEASE_MINUTES
        or transport["chunk_bytes"] != CHUNK_BYTES
        or transport["runtimes_after_cleanup"] != []
        or not 0 < result.stat().st_size == transport["result_bytes"] < study.max_result_bytes
        or sha256_file(result) != transport["result_sha256"]
        or set(transport["files"]) != set(study.outputs)
        or any(sha256_file(cuda / name) != digest for name, digest in transport["files"].items())
        or spec["variant"] != "VARIANT_GPU"
        or not _matches_accelerator(spec["accelerator"], gpu["device"])
        or not gpu["cuda"]
        or gpu["schema"] != schema
        or gpu["primary"] != study.primary
        or gpu["arms"] != list(study.labels)
        or gpu["phases"] != list(PHASES)
        or gpu["seeds"] != seeds
        or gpu["authority_state"] != "OBSERVE"
        or gpu["crypto_observations"] != 0
        or gpu["sealed_looks"] != 0
        or gpu["canonical_sha256"] != transport["files"]["canonical.json"]
        or set(parity) != {"returns", "turnover", "short_borrow"}
        or any(not 0 <= value <= 1e-12 for value in parity.values())
        or canonical["experiment_id"] != study.experiment
        or canonical["hypothesis"] != registration["hypothesis"]
        or canonical["pack_kind"] != "archive"
        or canonical["universe"] != list(STOCKS)
        or canonical["max_date"] != DEV_END
        or canonical["git_commit"] != binding["source_commit"]
        or prereg["commit"] != binding["source_commit"]
        or prereg["symbols"] != list(STOCKS)
        or not re.fullmatch(r"[0-9a-f]{64}", prereg["pack_sha256"])
        or prereg["selected"] != study.primary
        or prereg["phase_period"] != CADENCE
        or prereg["cpcv_groups"] != GROUPS
        or prereg["cpcv_test_groups"] != TEST_GROUPS
        or prereg["purge_sessions"] != PURGE
        or prereg["embargo_sessions"] != EMBARGO
        or prereg.get("missing_quote_policy") != "defer the whole rebalance to the next fully quoted open"
        or set(prereg["trial_path_sha256"]) != set(study.labels)
    ):
        raise ValueError(f"{study.experiment} provenance, replay, or sealed/lease invariants did not match")
    verify_source(binding, study=study)
    if (
        binding["etfs"] != list(ETFS)
        or sha256_file(market) != binding["pack_sha256"]
        or sha256_file(inputs / "filing-probes.npz") != binding["filing_probes_sha256"]
        or sha256_file(inputs / "calendar.parquet") != binding["calendar_sha256"]
        or any(binding[key] != value for key, value in read_json(inputs / "inputs.json").items())
    ):
        raise ValueError(f"{study.experiment} did not bind the admitted archive and original-vintage inputs")
    with np.load(cuda / "checkpoint.npz", allow_pickle=False) as checkpoint:
        expected = {
            "embed": (2 * len(seeds), feature_count, width),
            "attention": (2 * len(seeds), width, 1),
            "gate": (2 * len(seeds), width, width),
            "residual": (2 * len(seeds), width, width),
            "score": (2 * len(seeds), width, 1),
            "log_tau": (2 * len(seeds),),
        }
        if set(checkpoint.files) != expected.keys() or any(
            checkpoint[key].shape != shape or not np.isfinite(checkpoint[key]).all() for key, shape in expected.items()
        ):
            raise ValueError(f"{study.experiment} requires a finite checkpoint from both five-seed MLP banks")
    panel = load_panel(inputs / "panel.npz", binding["panel_sha256"], warmup=study.warmup)
    dates = panel.dates[study.warmup :]
    pivot = panel.dates[filing_pivot(len(panel.dates), warmup=study.warmup)]
    if (
        gpu["review"] != [dates[0], dates[-1]]
        or gpu["causal_pivot"] != pivot
        or binding["filing_shock_first_filed"] != pivot
        or [row["pivot"] for row in gpu["extra_causality"]] != [panel.dates[i] for i in filing_pivots(len(panel.dates))]
    ):
        raise ValueError(f"{study.experiment} review or causal pivot differs from the admitted panel")
    return gpu, canonical, panel


def verify_phases(paths, dates, gpu, canonical):
    family, zero, extra = read_phase_returns(paths)
    sr, fills, turnover = (paths[f"phase_full_{key}"] for key in ("sharpe", "fills", "turnover"))
    if (
        not np.array_equal(paths["dates"], dates)
        or paths["arms"].tolist() != list(LABELS)
        or paths["costs"].tolist() != list(COMPACT_COSTS)
        or family.shape != (len(ARMS), len(COMPACT_COSTS), len(dates))
        or zero.shape != (len(COSTS), len(dates))
        or extra.shape != (len(COSTS) - len(COMPACT_COSTS), len(dates))
        or any(v.dtype != np.float64 or not np.isfinite(v).all() or (v <= -1).any() for v in (family, zero, extra))
        or any(a.shape != (len(ARMS), CADENCE, len(COSTS)) for a in (sr, fills, turnover))
        or (fills < 0).any()
        or not (np.isfinite(turnover) & (turnover >= 0)).all()
    ):
        raise ValueError("CUDA evidence does not cover all registered paths, dates and fees")
    full = np.empty_like(zero)
    full[[COSTS.index(bp) for bp in COMPACT_COSTS]] = family[PRIMARY_INDEX]
    full[[i for i, bp in enumerate(COSTS) if bp not in COMPACT_COSTS]] = extra
    verify_primary_surfaces(zero, full, canonical)
    cpcv = verify_fold_evidence(paths, dates, gpu, canonical, labels=LABELS, primary=PRIMARY_INDEX)
    metrics = gpu["phase_pooled_development"]
    if set(metrics) != set(LABELS) or any(set(row) != set(map(str, COSTS)) for row in metrics.values()):
        raise ValueError("missing phase-pooled cost surface")
    for label, series in zip(LABELS, family, strict=True):
        for bp, net in zip(COMPACT_COSTS, series, strict=True):
            for key, value in performance(net, 252).items():
                other = metrics[label][str(bp)][key]
                if value != other and (value is None or other is None or not math.isclose(value, other, abs_tol=1e-12)):
                    raise ValueError(f"compact return vector disagrees with {label} at {bp} bp: {key}")
    for bp in FOLD_COSTS:
        daily_sharpes = [metrics[label][str(bp)]["sharpe"] for label in LABELS]
        dispersion = np.std(daily_sharpes, ddof=1) / math.sqrt(252) if None not in daily_sharpes else 0.0
        cpcv[str(bp)]["dsr"], _ = deflated_sharpe_ratio(full[COSTS.index(bp)], len(LABELS), float(dispersion))
    return family, cpcv, turnover[:, :, COSTS.index(5)].mean(axis=1), bool(np.isfinite(sr).all() and (fills > 0).all())


def pearson(left, right):
    if left.shape != right.shape or left.ndim != 1 or not np.isfinite(left).all() or not np.isfinite(right).all():
        raise ValueError("Pearson requires aligned finite daily vectors")
    if left.std() == 0 or right.std() == 0:
        return None
    return float(np.corrcoef(left, right)[0, 1])


def joint_shadow(panel, primary, peer, directory, single):
    dates, basis, shy = panel.dates[WARMUP:], panel.baseline[WARMUP:], panel.shy[WARMUP:, 3]
    carry = np.r_[0, shy[1:] / shy[:-1] - 1]
    peer_overlay = (("ALPHA-50", peer),)
    with_peer = run_shadow(directory, "alpha50", shadow_input(dates, basis, carry, additional=peer_overlay))
    joint = run_shadow(
        directory, "joint", shadow_input(dates, basis, carry, primary, experiment=EXPERIMENT, additional=peer_overlay)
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
        "alpha54_incremental_bp_per_year": math.log(four / three) * scale,
    }


def passes_prefix(rows):
    return native_prefix_passes(rows, labels=LABELS, price_only=PRICE_ONLY) and all(
        len(digests := entry["prefix_sha256"]) == 2
        and digests[0] == digests[1]
        and re.fullmatch(r"[0-9a-f]{64}", digests[0])
        for row in rows
        for entry in row["causality"].values()
    )


def evaluate(market, inputs, cuda, registry, output):
    gpu, canonical, panel = verify_admission(market, inputs, cuda)
    dates = panel.dates[WARMUP:]
    peer, peer_evidence = registered_alpha50(dates)
    with np.load(cuda / "phases.npz", allow_pickle=False) as paths:
        daily_turnover = pooled_daily_turnover(paths)
        family, cpcv, turnover, active = verify_phases(paths, dates, gpu, canonical)
    primary = family[PRIMARY_INDEX, COMPACT_COSTS.index(5)]
    correlations = dict(
        zip(
            ("rho_B0", "rho_MacroV3", "rho_ALPHA50"),
            (pearson(primary, v) for v in (*panel.baseline[WARMUP:].T, peer)),
            strict=True,
        )
    )
    formal = formal_replays(
        panel,
        family[:, COMPACT_COSTS.index(0)],
        primary,
        registry,
        output,
        gpu["binding"],
        study=ALPHA54,
        daily_turnover=daily_turnover,
        cohort_id=COHORT,
        member_ids=MEMBER_IDS,
        policy_parameters=CAPACITY_PARAMETERS,
    )
    joint = joint_shadow(panel, primary, peer, output, formal["shadow"])
    rows = (gpu, *gpu["extra_causality"], *gpu["folds"])
    metrics = gpu["phase_pooled_development"]
    phase = canonical["stress"]["phase_average"]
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
        distinct_phase_pooled_paths=np.unique(family[:, COMPACT_COSTS.index(5)], axis=0).shape[0] == len(ARMS),
        native_complete_folds=gpu["complete_folds"],
        native_bitwise_price_and_filing_prefix=len(rows) == len(canonical["causality"]) == 23 and passes_prefix(rows),
        all_phases_executable=active and len(phase.get("phase_sharpes_5bp", [])) == phase["phases"] == CADENCE,
        positive_shadow_marginal_log_growth=formal["shadow"]["marginal_log_growth"] > 0,
        positive_joint_incremental_log_growth=joint["alpha54_incremental_bp_per_year"] > 0,
        prospective_e_bh=formal["recursive"][PRIMARY].get("prospectivePromoted") is True,
    )
    summary = {
        "schema": "bayn.research.alpha54.formal.v1",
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
        "gates": gates,
    }
    write_json(output / "formal.json", summary)
    return summary


def publish_index(inputs, cuda, registry, formal, output, *, study=ALPHA54):
    summary = read_json(formal / "formal.json")
    transport = read_json(cuda / "transport.json")
    if (
        summary["cuda_sha256"] != sha256_file(cuda / "gpu.json")
        or transport["result_sha256"] != sha256_file(cuda / "result.zip")
        or (cuda / "result.zip").stat().st_size >= study.max_result_bytes
    ):
        raise ValueError(f"{study.experiment} compressed result is unbound")
    entries = publish(cuda, registry, formal, output, study=study)
    prefix = f"bayn-research-results/{study.experiment}"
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
    fields, run = commands[args.command]
    result = run(*(getattr(args, field) for field in fields))
    if result is not None:
        print(json.dumps(result, indent=2, allow_nan=False))


if __name__ == "__main__":
    main()
