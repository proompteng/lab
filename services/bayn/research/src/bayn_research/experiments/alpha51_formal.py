"""Verify ALPHA-51 CUDA and canonical evidence, then run both Bayn formal CLIs."""

from __future__ import annotations

import argparse
import json
import math
from functools import partial
from pathlib import Path

import numpy as np

from bayn_research.data.alpha34_equities import DEV_END, STOCKS
from bayn_research.data.alpha39 import FORM_COUNTS
from bayn_research.data.alpha44 import load_panel
from bayn_research.experiments.alpha33_publish import upload
from bayn_research.experiments.alpha39_colab import LEASE_MINUTES, _matches_accelerator
from bayn_research.experiments.alpha42_eval import write_json
from bayn_research.experiments.alpha42_formal import register
from bayn_research.experiments.alpha44_formal import (
    formal_replays,
    pooled_daily_turnover,
    publish,
    read_json,
    verify_source,
)
from bayn_research.experiments.alpha44_protocol import COSTS, GROUPS, TEST_GROUPS
from bayn_research.experiments.alpha49_formal import verify_audit
from bayn_research.experiments.alpha49_protocol import MAX_CORRELATION, MAX_PBO, MIN_DSR, MIN_SHARPE, PHASES
from bayn_research.experiments.alpha51_protocol import (
    ARMS,
    CUDA_SCHEMA,
    DAILY_SHA256,
    DEPTH,
    EXPERIMENT,
    LABELS,
    POLL_SECONDS,
    PRIMARY,
    PRIMARY_INDEX,
    SEC_SHA256,
    SEC_SHOCKS,
)
from bayn_research.experiments.run_alpha51 import ALPHA51, SPEC_ORDER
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
from bayn_research.playground.colab_runner import CHUNK_BYTES
from bayn_research.playground.dev_pack import open_pack, sha256_file
from bayn_research.validation.cpcv import compute_pbo, deflated_sharpe_ratio, generate_cpcv_splits
from bayn_research.validation.portfolio import performance

COHORT = "alpha51-dev-retrospective"
MEMBERS = tuple(f"{EXPERIMENT}-{i:02d}" for i in range(1, len(ARMS) + 1))
CAUSALITY = {"future_prices_and_spy", "future_original_filings", *SEC_SHOCKS.values()}


def check_gpu(transport, gpu):
    spec, probe = transport["runtime_spec"], transport["device"]
    encoder = gpu["encoding"]
    precision = "bfloat16" if probe["native_bf16"] else "float32"
    parity = gpu["replay_parity_max"]
    if (
        spec["variant"] != "VARIANT_GPU"
        or (spec["accelerator"], spec["shape"]) not in SPEC_ORDER
        or not _matches_accelerator(spec["accelerator"], probe["name"], probe["vram_bytes"])
        or not gpu["cuda"]
        or gpu["device"] != probe["name"]
        or gpu["vram_bytes"] != probe["vram_bytes"]
        or gpu["cuda"] != probe["cuda"]
        or gpu["schema"] != CUDA_SCHEMA
        or gpu["primary"] != PRIMARY
        or gpu["arms"] != list(LABELS)
        or gpu["phases"] != list(PHASES)
        or gpu["seeds"] != list(SEEDS)
        or gpu["authority_state"] != "OBSERVE"
        or gpu["crypto_observations"] != 0
        or gpu["sealed_looks"] != 0
        or set(parity) != {"returns", "turnover", "short_borrow"}
        or any(not 0 <= value <= 1e-12 for value in parity.values())
        or encoder["forms"] != FORM_COUNTS
        or encoder["filings"] != sum(FORM_COUNTS.values())
        or encoder["max_filed"] > DEV_END
        or encoder["precision"] != precision
        or encoder["fitted_parameters"] != 0
        or set(encoder["models"]) != {"answerdotai/ModernBERT-base", "ProsusAI/finbert"}
        or any(
            row["dtype"] != f"torch.{precision}" or row["retained_sections"] < encoder["filings"]
            for row in encoder["models"].values()
        )
        or set(encoder["text_shocks"]) != set(SEC_SHOCKS)
        or any(
            row["bitwise_encoder_and_feature_prefix"] is not True or row["unchanged_issuer_filings"] <= 0
            for row in encoder["text_shocks"].values()
        )
    ):
        raise ValueError("CUDA hardware, filing encoding or replay evidence does not bind ALPHA-51")


def check_audit(row, sessions):
    verify_audit(row, sessions)
    if (
        set(row["causality"]) != CAUSALITY
        or any(
            item["bitwise_prefix"] is not True
            or not 0 < item["native_paths_changed"] <= len(ARMS) * CADENCE
            or item["unexposed_arms_unchanged"] is not True
            for item in row["causality"].values()
        )
        or row["constraints"]["cash_targets"] != [0] * len(ARMS)
    ):
        raise ValueError("missing bitwise causality evidence or unexpected cash targets")


def check_arrays(paths, dates, gpu):
    family, pooled = paths["family"], paths["phase_pooled_family"]
    shape = (len(ARMS), len(COSTS), len(dates))
    phase_shape = (len(ARMS), CADENCE, len(COSTS))
    phase = [paths[f"phase_full_{key}"] for key in ("sharpe", "fills", "turnover")]
    if (
        not np.array_equal(paths["dates"], dates)
        or paths["arms"].tolist() != list(LABELS)
        or paths["costs"].tolist() != list(COSTS)
        or any(array.shape != shape or not np.isfinite(array).all() for array in (family, pooled))
        or any(array.shape != phase_shape or not np.isfinite(array).all() for array in phase)
        or (phase[1] <= 0).any()
        or (phase[2] <= 0).any()
    ):
        raise ValueError("expected all registered native paths to have finite results and execute")
    check_audit(gpu, len(dates))
    splits = generate_cpcv_splits(len(dates), GROUPS, TEST_GROUPS, PURGE, EMBARGO)
    fold_shape = (len(ARMS), CADENCE, len(FOLD_COSTS))
    for split, row in zip(splits, gpu["folds"], strict=True):
        if row["split"] != split.split_id or row["test_groups"] != list(split.test_groups) or not row["complete"]:
            raise ValueError("incomplete or unregistered ALPHA-51 split")
        check_audit(row, len(split.test_indices))
        for mode in ("train", "test"):
            key = f"fold_{split.split_id}_{mode}"
            score, fills = paths[key], paths[f"{key}_fills"]
            if (
                score.shape != fold_shape
                or fills.shape != fold_shape
                or not np.isfinite(score).all()
                or not 0 < fills.min() == row[f"min_{mode}_fills"]
            ):
                raise ValueError(f"missing fills or finite Sharpe for {key}")
    train, test = (paths[f"phase_pooled_{mode}_sharpe"] for mode in ("train", "test"))
    if (
        not gpu["complete_folds"]
        or train.shape != (len(splits), len(FOLD_COSTS), len(ARMS))
        or test.shape != train.shape
        or not np.isfinite(train).all()
        or not np.isfinite(test).all()
    ):
        raise ValueError("expected complete phase-pooled Sharpe matrices")
    pbo = {str(bp): compute_pbo(train[:, i], test[:, i], LABELS).pbo for i, bp in enumerate(FOLD_COSTS)}
    if pbo != gpu["phase_pooled_pbo"] or any(value is None or not math.isfinite(value) for value in pbo.values()):
        raise ValueError("phase-pooled PBO is unavailable or disagrees with the fold matrix")
    positive = dict(zip(map(str, FOLD_COSTS), (test[:, :, PRIMARY_INDEX] > 0).mean(axis=0).tolist(), strict=True))
    return pooled, phase[2][:, :, COSTS.index(5)].mean(axis=1).tolist(), positive


def validate(pack_path, inputs, cuda):
    transport = read_json(cuda / "transport.json")
    if (
        transport["lease_minutes"] != LEASE_MINUTES
        or transport["chunk_bytes"] != CHUNK_BYTES
        or transport["poll_seconds"] != POLL_SECONDS
        or transport["worker_start_new_session"] is not True
        or transport["worker_pid"] <= 0
        or transport["session_deleted"] is not True
        or transport["runtime_deleted"] is not True
        or transport["runtimes_after_cleanup"] != []
        or transport["sec_sha256"] != SEC_SHA256
        or set(transport["files"]) != set(ALPHA51.outputs)
        or any(sha256_file(cuda / name) != digest for name, digest in transport["files"].items())
    ):
        raise ValueError("missing or changed ALPHA-51 worker, lease, cleanup or file bindings")
    gpu, canonical = (read_json(cuda / name) for name in ("gpu.json", "canonical.json"))
    check_gpu(transport, gpu)
    binding, prereg = gpu["binding"], canonical["preregistration"]
    if (
        gpu["canonical_sha256"] != transport["files"]["canonical.json"]
        or canonical["experiment_id"] != EXPERIMENT
        or canonical["universe"] != list(STOCKS)
        or canonical["max_date"] != DEV_END
        or canonical["eligible_to_request_sealed"]
        or canonical["git_commit"] != binding["source_commit"]
        or canonical["source_archive_manifest_sha256"] != binding["pack_sha256"]
        or prereg["selected"] != PRIMARY
        or prereg["phase_period"] != CADENCE
        or prereg["cpcv_groups"] != GROUPS
        or prereg["cpcv_test_groups"] != TEST_GROUPS
        or prereg["purge_sessions"] != PURGE
        or prereg["embargo_sessions"] != EMBARGO
        or prereg.get("missing_quote_policy") != "defer the whole rebalance to the next fully quoted open"
        or set(prereg["trial_path_sha256"]) != set(LABELS)
        or len(set(prereg["trial_path_sha256"].values())) != len(LABELS)
    ):
        raise ValueError("canonical replay does not bind the distinct registered ALPHA-51 trial family")
    verify_source(binding, study=ALPHA51)
    pack = open_pack(pack_path, binding["pack_sha256"])
    if (
        pack.manifest["kind"] != "archive"
        or pack.manifest["files"]["daily.npz"] != DAILY_SHA256
        or binding["sec_sha256"] != SEC_SHA256
        or any(binding[key] != value for key, value in read_json(inputs / "inputs.json").items())
    ):
        raise ValueError("result does not bind the registered archive and accounting panel")
    panel = load_panel(inputs / "panel.npz", binding["panel_sha256"], warmup=WARMUP)
    with np.load(cuda / "checkpoint.npz", allow_pickle=False) as checkpoint:
        if set(checkpoint.files) != {"embed", "attention", "gate", "residual", "score", "log_tau"} or any(
            checkpoint[key].shape[0] != 2 * len(SEEDS) or not np.isfinite(checkpoint[key]).all()
            for key in checkpoint.files
        ):
            raise ValueError("invalid macro-free ten-policy checkpoint")
    with np.load(cuda / "phases.npz", allow_pickle=False) as paths:
        daily_turnover = pooled_daily_turnover(paths)
        pooled, turnover, positive = check_arrays(paths, panel.dates[WARMUP:], gpu)
    return gpu, canonical, panel, pooled, turnover, positive, daily_turnover


def evaluate(pack, inputs, cuda, registry, output):
    gpu, canonical, panel, paths, turnover, positive, daily_turnover = validate(pack, inputs, cuda)
    formal = formal_replays(
        panel,
        paths[:, 0],
        paths[PRIMARY_INDEX, COSTS.index(5)],
        registry,
        output,
        gpu["binding"],
        study=ALPHA51,
        daily_turnover=daily_turnover,
        cohort_id=COHORT,
        member_ids=MEMBERS,
        policy_parameters=[
            {
                "architecture": "attention",
                "track": "B",
                "holdingsSessions": DEPTH * CADENCE,
                "rollingFitSessions": FIT_HISTORY,
                "refitEverySessions": REFIT_EVERY,
                "varianceShareCapBps": round(MAX_DIAGONAL_SHARE * 10_000),
            }
            for _ in ARMS
        ],
    )
    stress = canonical["stress"]["phase_average"]
    dsr = {}
    for bp in FOLD_COSTS:
        family = paths[:, COSTS.index(bp)]
        rates = family.mean(axis=1) / family.std(axis=1, ddof=1)
        dsr[str(bp)], _ = deflated_sharpe_ratio(family[PRIMARY_INDEX], len(ARMS), float(rates.std(ddof=1)))
    metrics = {
        a: {str(bp): performance(path, 252) for bp, path in zip(COSTS, returns, strict=True)}
        for a, returns in zip(LABELS, paths, strict=True)
    }
    gates = canonical["dev_gates"] | {
        f"phase_pooled_sharpe_{bp}bp": (sr := metrics[PRIMARY][str(bp)]["sharpe"]) is not None and sr >= floor
        for bp, floor in zip(FOLD_COSTS, MIN_SHARPE, strict=True)
    }
    gates.update(
        phase_pooled_dsr=all(value is not None and value >= MIN_DSR for value in dsr.values()),
        phase_pooled_pbo=all(value <= MAX_PBO for value in gpu["phase_pooled_pbo"].values()),
        phase_pooled_orthogonal=all(
            (rho := stress.get(key)) is not None and abs(rho) < MAX_CORRELATION for key in ("rho_B0", "rho_MacroV3")
        ),
        phase_pooled_positive_folds=all(value >= 0.8 for value in positive.values()),
        native_complete_folds=True,
        native_bitwise_prefix=True,
        all_phases_executable=len(stress.get("phase_sharpes_5bp", [])) == stress.get("phases") == CADENCE,
        positive_shadow_marginal_log_growth=formal["shadow"]["marginal_log_growth"] > 0,
        prospective_e_bh=formal["recursive"][PRIMARY].get("prospectivePromoted") is True,
    )
    summary = {
        "schema": "bayn.research.alpha51.formal.v1",
        "authority_state": "OBSERVE",
        "sealed_looks": 0,
        "verdict": "NO_PROMOTION",
        "source_commit": gpu["binding"]["source_commit"],
        "canonical_sha256": sha256_file(cuda / "canonical.json"),
        **formal,
        "annualized_phase_pooled_vol_5bp": (paths[:, COSTS.index(5)].std(axis=-1, ddof=1) * math.sqrt(252)).tolist(),
        "annualized_mean_phase_turnover_5bp": turnover,
        "phase_pooled_development": metrics,
        "phase_pooled_positive_folds": positive,
        "phase_pooled_dsr": dsr,
        "gates": gates,
    }
    write_json(output / "formal.json", summary)
    return summary


def publish_results(cuda, registry, formal, output):
    publish(cuda, registry, formal, output, study=ALPHA51)
    return upload(output.read_bytes(), f"bayn-research-results/{EXPERIMENT}", "artifact-index.json", "application/json")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    sub = parser.add_subparsers(dest="command", required=True)
    commands = {
        "register": (("registry",), partial(register, cohort_id=COHORT, member_ids=MEMBERS)),
        "evaluate": (("pack", "inputs", "cuda", "registry", "output"), evaluate),
        "publish": (("cuda", "registry", "formal", "output"), publish_results),
    }
    for name, (fields, _) in commands.items():
        child = sub.add_parser(name)
        for field in fields:
            child.add_argument(field, type=lambda path: Path(path).resolve())
    args = parser.parse_args()
    fields, run = commands[args.command]
    if (result := run(*(getattr(args, field) for field in fields))) is not None:
        print(json.dumps(result, indent=2, allow_nan=False))


if __name__ == "__main__":
    main()
