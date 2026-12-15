"""Check CUDA admission, compare both CPCV views, and run the unchanged formal CLIs."""

import argparse
import json
import math
from functools import partial
from pathlib import Path

import numpy as np

from bayn_research.data.alpha34_equities import DEV_END, STOCKS
from bayn_research.data.alpha44 import filing_pivot, load_panel
from bayn_research.experiments.alpha33_publish import upload
from bayn_research.experiments.alpha42_eval import write_json
from bayn_research.experiments.alpha42_formal import _matches_accelerator, register
from bayn_research.experiments.alpha44_formal import (
    formal_replays,
    pooled_daily_turnover,
    publish,
    read_json,
    verify_source,
)
from bayn_research.experiments.alpha44_protocol import COSTS, GROUPS, TEST_GROUPS
from bayn_research.experiments.alpha49_protocol import EXPERTS, MAX_CORRELATION, MAX_PBO, MIN_DSR, MIN_SHARPE, PHASES
from bayn_research.experiments.alpha50_formal import native_prefix_passes, verify_phase_evidence
from bayn_research.experiments.alpha50_protocol import (
    ARMS,
    LABELS,
    MIN_POSITIVE_FRACTION,
    PRIMARY,
    PRIMARY_INDEX,
)
from bayn_research.experiments.alpha52_protocol import CUDA_SCHEMA, EXPERIMENT, HYPOTHESIS, MIN_NAMES, THRESHOLDS
from bayn_research.experiments.run_alpha42 import LEASE_MINUTES
from bayn_research.experiments.run_alpha52 import ALPHA52
from bayn_research.models.alpha42_features import (
    CADENCE,
    EMBARGO,
    FIT_HISTORY,
    MAX_DIAGONAL_SHARE,
    PURGE,
    REFIT_EVERY,
    SEEDS,
    WARMUP,
)
from bayn_research.models.alpha42_features import COSTS as FOLD_COSTS
from bayn_research.playground.colab_runner import AUTO_ACCELERATORS, AUTO_SHAPES, CHUNK_BYTES
from bayn_research.playground.dev_pack import open_pack, sha256_file
from bayn_research.validation.portfolio import performance

COHORT = "alpha52-dev-retrospective"
MEMBER_IDS = tuple(f"{EXPERIMENT}-{i:02d}" for i in range(1, len(ARMS) + 1))


def verify_admission(pack_path, inputs, cuda):
    transport = read_json(cuda / "transport.json")
    gpu, canonical = (read_json(cuda / name) for name in ("gpu.json", "canonical.json"))
    spec, binding, prereg = transport["runtime_spec"], gpu["binding"], canonical["preregistration"]
    parity = gpu["replay_parity_max"]
    if (
        transport["lease_minutes"] != LEASE_MINUTES
        or transport["chunk_bytes"] != CHUNK_BYTES
        or transport["runtimes_after_cleanup"] != []
        or set(transport["files"]) != set(ALPHA52.outputs)
        or any(sha256_file(cuda / name) != digest for name, digest in transport["files"].items())
        or spec["variant"] != "VARIANT_GPU"
        or spec["accelerator"] not in AUTO_ACCELERATORS
        or spec["shape"] not in AUTO_SHAPES
        or not _matches_accelerator(spec["accelerator"], gpu["device"])
        or not gpu["cuda"]
        or gpu["schema"] != CUDA_SCHEMA
        or gpu["primary"] != PRIMARY
        or gpu["arms"] != list(LABELS)
        or gpu["phases"] != list(PHASES)
        or gpu["seeds"] != list(SEEDS)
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
        raise ValueError("ALPHA-52 provenance, replay, or sealed/lease invariants did not match")
    verify_source(binding, study=ALPHA52)
    pack = open_pack(pack_path, binding["pack_sha256"])
    if (
        pack.manifest["kind"] != "archive"
        or pack.manifest["files"]["daily.npz"] != binding["daily_sha256"]
        or any(binding[key] != value for key, value in read_json(inputs / "inputs.json").items())
    ):
        raise ValueError("ALPHA-52 did not bind the admitted archive and accounting panel")
    with np.load(cuda / "checkpoint.npz", allow_pickle=False) as checkpoint:
        if set(checkpoint.files) != {"embed", "attention", "gate", "residual", "score", "log_tau"} or any(
            checkpoint[key].shape[0] != len(EXPERTS) * len(SEEDS) or not np.isfinite(checkpoint[key]).all()
            for key in checkpoint.files
        ):
            raise ValueError("ALPHA-52 requires a finite checkpoint from all ten policies")
    panel = load_panel(inputs / "panel.npz", binding["panel_sha256"], warmup=WARMUP)
    dates = panel.dates[WARMUP:]
    pivot = panel.dates[filing_pivot(len(panel.dates), warmup=WARMUP)]
    if (
        gpu["review"] != [dates[0], dates[-1]]
        or gpu["causal_pivot"] != pivot
        or binding["filing_shock_first_filed"] != pivot
    ):
        raise ValueError("ALPHA-52 review dates or causal pivot do not match the admitted panel")
    return gpu, canonical, panel


def concentration_evidence(observed, sessions, splits):
    if observed.shape != (splits + 1, 3, sessions, len(LABELS)) or observed.dtype != np.uint8:
        raise ValueError("concentration evidence must cover every review date, arm and fold")
    levels, conviction, targets = observed.transpose(1, 0, 2, 3)
    if (
        (levels >= len(THRESHOLDS)).any()
        or (levels[..., 1::2] < levels[..., ::2]).any()
        or ((conviction < MIN_NAMES) | (conviction > len(STOCKS))).any()
        or ((targets == 0) | (targets > len(STOCKS))).any()
        or (targets[..., ::2] > conviction[..., ::2]).any()
    ):
        raise ValueError("invalid threshold choice or number of active ALPHA-52 names")

    def histogram(values):
        cases, counts = np.unique(values, return_counts=True)
        return dict(zip(map(str, cases), map(int, counts), strict=True))

    def summarize(bucket):
        return {
            label: {
                "effective_threshold_counts": {
                    str(c): int(np.count_nonzero(levels[bucket, :, i] == step)) for step, c in enumerate(THRESHOLDS)
                },
                "conviction_name_count_histogram": histogram(conviction[bucket, :, i]),
                "target_name_count_histogram": histogram(targets[bucket, :, i]),
            }
            for i, label in enumerate(LABELS)
        }

    return {"full_review": summarize(0), "all_fold_targets": summarize(slice(1, None))}


def evaluate(pack, inputs, cuda, registry, output):
    gpu, canonical, panel = verify_admission(pack, inputs, cuda)
    dates = panel.dates[WARMUP:]
    with np.load(cuda / "phases.npz", allow_pickle=False) as paths:
        daily_turnover = pooled_daily_turnover(paths)
        pooled, turnover, cpcv, active = verify_phase_evidence(paths, dates, gpu, canonical)
        concentration = concentration_evidence(paths["concentration"], len(dates), len(gpu["folds"]))
    formal = formal_replays(
        panel,
        pooled[:, 0],
        pooled[PRIMARY_INDEX, COSTS.index(5)],
        registry,
        output,
        gpu["binding"],
        study=ALPHA52,
        daily_turnover=daily_turnover,
        cohort_id=COHORT,
        member_ids=MEMBER_IDS,
        policy_parameters=[
            {
                "architecture": "attention",
                "track": "B",
                "holdingsSessions": CADENCE * depth,
                "rollingFitSessions": FIT_HISTORY,
                "refitEverySessions": REFIT_EVERY,
                "varianceShareCapBps": round(MAX_DIAGONAL_SHARE * 10_000),
            }
            for _, depth in ARMS
        ],
    )
    metrics = {
        label: {str(bp): performance(net, 252) for bp, net in zip(COSTS, series, strict=True)}
        for label, series in zip(LABELS, pooled, strict=True)
    }
    phase = canonical["stress"]["phase_average"]
    observed_vol = pooled[:, COSTS.index(5)].std(axis=-1, ddof=1) * math.sqrt(252)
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
        phase_pooled_orthogonal=all(
            (rho := phase.get(key)) is not None and abs(rho) < MAX_CORRELATION for key in ("rho_B0", "rho_MacroV3")
        ),
        distinct_phase_pooled_paths=np.unique(pooled[:, COSTS.index(5)], axis=0).shape[0] == len(ARMS),
        native_complete_folds=gpu["complete_folds"],
        native_bitwise_price_and_filing_prefix=native_prefix_passes((gpu, *gpu["folds"])),
        all_phases_executable=active and len(phase.get("phase_sharpes_5bp", [])) == phase["phases"] == CADENCE,
        positive_shadow_marginal_log_growth=formal["shadow"]["marginal_log_growth"] > 0,
        prospective_e_bh=formal["recursive"][PRIMARY].get("prospectivePromoted") is True,
    )
    ci = gpu["bootstrap"]["primary_phase_pooled_annual_log_lift_ci_5_10"]
    if len(ci) != len(FOLD_COSTS) or any(
        len(row) != 2 or not all(map(math.isfinite, row)) or row[0] > row[1] for row in ci
    ):
        raise ValueError("missing paired log-growth confidence intervals")
    comparisons = ALPHA52.protocol()["comparisons"]
    low, high = comparisons["phase_pooled_realized_vol_target"]
    turn_low, turn_high = comparisons["full_traded_nav_per_year_target"]
    significance = comparisons["bootstrap_significance"]
    lift = formal["shadow"]["annualized_marginal_log_growth_bp"]
    pooled_test = gpu["bootstrap"]["phase_pooled_arms"]
    summary = {
        "schema": "bayn.research.alpha52.formal.v1",
        "authority_state": "OBSERVE",
        "sealed_looks": 0,
        "verdict": "PROMOTED" if all(gates.values()) else "NO_PROMOTION",
        "source_commit": gpu["binding"]["source_commit"],
        "canonical_sha256": gpu["canonical_sha256"],
        **formal,
        "annualized_phase_pooled_vol_5bp": observed_vol.tolist(),
        "annualized_mean_phase_turnover_5bp": turnover.tolist(),
        "phase_pooled_development": metrics,
        "phase_pooled_cpcv": cpcv,
        "concentration": concentration,
        "research_targets": {
            "realized_vol_in_registered_range": bool(low <= observed_vol[PRIMARY_INDEX] <= high),
            "turnover_in_registered_range": bool(turn_low <= turnover[PRIMARY_INDEX] <= turn_high),
            "zero_pbo_at_both_costs": all(row["pbo"] == 0 for row in cpcv.values()),
            "exceeds_alpha50_shadow_lift": lift > comparisons["alpha50_shadow_bp_per_year"],
            "positive_ci_and_significant_pooled_white_rc_and_spa": {
                str(bp): ci[i][0] > 0
                and pooled_test["white_rc_p_5_10"][i] <= significance
                and pooled_test["hansen_spa_p_5_10"][i] <= significance
                for i, bp in enumerate(FOLD_COSTS)
            },
        },
        "gates": gates,
    }
    write_json(output / "formal.json", summary)
    return summary


def publish_evidence(cuda, registry, formal, output):
    artifacts = publish(cuda, registry, formal, output, study=ALPHA52)
    prefix = f"bayn-research-results/{EXPERIMENT}"
    index = upload(output.read_bytes(), prefix, "artifact-index.json", "application/json")
    return {"index": index, "artifacts": artifacts}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    sub = parser.add_subparsers(dest="command", required=True)
    commands = {
        "register": (("registry",), partial(register, cohort_id=COHORT, member_ids=MEMBER_IDS)),
        "evaluate": (("pack", "inputs", "cuda", "registry", "output"), evaluate),
        "publish": (("cuda", "registry", "formal", "output"), publish_evidence),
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
