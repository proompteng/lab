"""Verify ALPHA-49 CUDA evidence and run both formal CLIs on the phase-pooled family."""

from __future__ import annotations

import argparse
import json
import math
from functools import partial
from pathlib import Path

import numpy as np

from bayn_research.data.alpha34_equities import DEV_END, STOCKS
from bayn_research.data.alpha44 import load_panel
from bayn_research.experiments.alpha42_eval import write_json
from bayn_research.experiments.alpha42_formal import _matches_accelerator, register
from bayn_research.experiments.alpha44_formal import (
    formal_replays,
    pooled_daily_turnover,
    publish,
    read_json,
    verify_bootstrap,
    verify_source,
)
from bayn_research.experiments.alpha44_protocol import COSTS, GROUPS, TEST_GROUPS
from bayn_research.experiments.alpha49_protocol import (
    ARMS,
    CUDA_SCHEMA,
    EXPERIMENT,
    EXPERTS,
    LABELS,
    MAX_CORRELATION,
    MAX_PBO,
    MIN_DSR,
    MIN_SHARPE,
    PHASES,
    PRIMARY,
    PRIMARY_INDEX,
)
from bayn_research.experiments.run_alpha42 import LEASE_MINUTES
from bayn_research.experiments.run_alpha49 import ALPHA49
from bayn_research.models.alpha42_features import (
    CADENCE,
    EMBARGO,
    FIT_HISTORY,
    GROSS_LIMIT,
    MAX_DIAGONAL_SHARE,
    PURGE,
    REFIT_EVERY,
    SEEDS,
    VOL_TARGET,
    WARMUP,
)
from bayn_research.models.alpha42_features import COSTS as FOLD_COSTS
from bayn_research.playground.colab_runner import AUTO_ACCELERATORS, AUTO_SHAPES, CHUNK_BYTES
from bayn_research.playground.dev_pack import open_pack, sha256_file
from bayn_research.validation.cpcv import compute_pbo, deflated_sharpe_ratio, generate_cpcv_splits
from bayn_research.validation.portfolio import performance

COHORT = "alpha49-dev-retrospective"
MEMBER_IDS = tuple(f"{EXPERIMENT}-{i:02d}" for i in range(1, len(ARMS) + 1))


def verify_audit(row, sessions, *, limits=None, warmup=WARMUP, label_sessions=CADENCE + 1):
    limits = (
        limits
        if limits is not None
        else {
            "max_gross": GROSS_LIMIT + 1e-12,
            "max_forecast_vol": VOL_TARGET + 1e-12,
            "max_diagonal_share": MAX_DIAGONAL_SHARE + 1e-12,
            "max_dollar_error": 1e-12,
            "max_sector_beta_basis_error": 1e-12,
            "max_unavailable_weight": 0,
            "max_feasible_gross_error": 1e-12,
        }
    )
    if any(not 0 <= row["constraints"][key] <= limit for key, limit in limits.items()):
        raise ValueError("CUDA target constraint evidence is invalid")
    fit = row["fitting"]
    tau = np.asarray(fit["final_tau_bp"])
    if (
        fit["warmup_decisions"] <= 0
        or fit["last_warmup_decision_index"] + label_sessions >= warmup - PURGE
        or fit["refits_with_new_labels"] <= 0
        or tau.shape != (len(EXPERTS), len(SEEDS))
        or not (np.isfinite(tau) & (tau > 0)).all()
    ):
        raise ValueError("missing evidence of mature residual and tug fits")
    verify_bootstrap(row["bootstrap"], sessions)


def verify_phase_arrays(paths, dates, gpu):
    family, pooled = paths["family"], paths["phase_pooled_family"]
    expected = (len(ARMS), len(COSTS), len(dates))
    full_shape = (len(ARMS), CADENCE, len(COSTS))
    if (
        not np.array_equal(paths["dates"], dates)
        or paths["arms"].tolist() != list(LABELS)
        or paths["costs"].tolist() != list(COSTS)
        or any(a.shape != expected or not np.isfinite(a).all() for a in (family, pooled))
        or any(paths[f"phase_full_{k}"].shape != full_shape for k in ("sharpe", "fills", "turnover"))
        or (paths["phase_full_fills"] < 0).any()
        or not (np.isfinite(paths["phase_full_turnover"]) & (paths["phase_full_turnover"] >= 0)).all()
    ):
        raise ValueError("CUDA return evidence must cover every arm, phase, fee and review date")
    splits = generate_cpcv_splits(len(dates), GROUPS, TEST_GROUPS, PURGE, EMBARGO)
    fold_shape = (len(ARMS), CADENCE, len(FOLD_COSTS))
    for split, row in zip(splits, gpu["folds"], strict=True):
        if row["split"] != split.split_id or row["test_groups"] != list(split.test_groups):
            raise ValueError("CUDA fold differs from the registered CPCV design")
        active = True
        for mode in ("train", "test"):
            key = f"fold_{split.split_id}_{mode}"
            sr, fills = paths[key], paths[f"{key}_fills"]
            if (
                sr.shape != fold_shape
                or fills.shape != fold_shape
                or (fills < 0).any()
                or fills.min() != row[f"min_{mode}_fills"]
            ):
                raise ValueError(f"incomplete {mode} fold matrix: {split.split_id}")
            active &= bool(np.isfinite(sr).all()) and fills.min() > 0
        if active != row["complete"]:
            raise ValueError("native fold completeness does not match fills and Sharpe")
        verify_audit(row, len(split.test_indices))
    train, test = (paths[f"phase_pooled_{mode}_sharpe"] for mode in ("train", "test"))
    if train.shape != (len(splits), len(FOLD_COSTS), len(ARMS)) or test.shape != train.shape:
        raise ValueError("invalid phase-pooled CPCV matrices")
    for i, bp in enumerate(FOLD_COSTS):
        a, b = train[:, i], test[:, i]
        pbo = compute_pbo(a, b, LABELS).pbo if np.isfinite(a).all() and np.isfinite(b).all() else None
        if pbo != gpu["phase_pooled_pbo"][str(bp)]:
            raise ValueError(f"CUDA PBO differs from the fold matrix at {bp} bp")
    return family, pooled


def validate(pack_path, inputs, cuda):
    transport = read_json(cuda / "transport.json")
    if (
        transport["lease_minutes"] != LEASE_MINUTES
        or transport["chunk_bytes"] != CHUNK_BYTES
        or transport["runtimes_after_cleanup"] != []
        or set(transport["files"]) != set(ALPHA49.outputs)
        or any(sha256_file(cuda / name) != digest for name, digest in transport["files"].items())
    ):
        raise ValueError("ALPHA-49 result has missing or changed lease, cleanup or file bindings")
    gpu, canonical = (read_json(cuda / name) for name in ("gpu.json", "canonical.json"))
    spec, binding, prereg = transport["runtime_spec"], gpu["binding"], canonical["preregistration"]
    parity = gpu["replay_parity_max"]
    if (
        spec["variant"] != "VARIANT_GPU"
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
        or any(not 0 <= v <= 1e-12 for v in parity.values())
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
    ):
        raise ValueError("the CUDA and canonical receipts do not bind the ALPHA-49 protocol")
    verify_source(binding, study=ALPHA49)
    pack = open_pack(pack_path, binding["pack_sha256"])
    if (
        pack.manifest["kind"] != "archive"
        or pack.manifest["files"]["daily.npz"] != binding["daily_sha256"]
        or any(binding[key] != v for key, v in read_json(inputs / "inputs.json").items())
    ):
        raise ValueError("result does not bind the registered archive and accounting panel")
    panel = load_panel(inputs / "panel.npz", binding["panel_sha256"], warmup=WARMUP)
    dates = panel.dates[WARMUP:]
    if gpu["complete_folds"] != all(fold["complete"] for fold in gpu["folds"]):
        raise ValueError("fold completeness summary contradicts the split receipts")
    verify_audit(gpu, len(dates))
    with np.load(cuda / "checkpoint.npz", allow_pickle=False) as checkpoint:
        if set(checkpoint.files) != {"embed", "attention", "gate", "residual", "score", "log_tau"} or any(
            checkpoint[k].shape[0] != len(EXPERTS) * len(SEEDS) or not np.isfinite(checkpoint[k]).all()
            for k in checkpoint.files
        ):
            raise ValueError("invalid macro-free bank checkpoint")
    with np.load(cuda / "phases.npz", allow_pickle=False) as paths:
        daily_turnover = pooled_daily_turnover(paths)
        _, pooled = verify_phase_arrays(paths, dates, gpu)
        turnover = paths["phase_full_turnover"][:, :, COSTS.index(5)]
        all_phases_active = bool(
            np.isfinite(paths["phase_full_sharpe"]).all() and (paths["phase_full_fills"] > 0).all()
        )
    return gpu, canonical, panel, pooled, turnover, all_phases_active, daily_turnover


def evaluate(pack, inputs, cuda, registered, output):
    gpu, canonical, panel, pooled, turnover, all_phases_active, daily_turnover = validate(pack, inputs, cuda)
    formal = formal_replays(
        panel,
        pooled[:, 0],
        pooled[PRIMARY_INDEX, COSTS.index(5)],
        registered,
        output,
        gpu["binding"],
        study=ALPHA49,
        daily_turnover=daily_turnover,
        cohort_id=COHORT,
        member_ids=MEMBER_IDS,
        policy_parameters=[
            {
                "architecture": "attention",
                "track": "B",
                "holdingsSessions": CADENCE * arm.depth,
                "rollingFitSessions": FIT_HISTORY,
                "refitEverySessions": REFIT_EVERY,
                "varianceShareCapBps": round(MAX_DIAGONAL_SHARE * 10_000),
            }
            for arm in ARMS
        ],
    )
    phase_stress = canonical["stress"]["phase_average"]
    dsr = {}
    for bp in FOLD_COSTS:
        paths = pooled[:, COSTS.index(bp)]
        sd = paths.std(axis=1, ddof=1)
        dsr[str(bp)], _ = deflated_sharpe_ratio(
            paths[PRIMARY_INDEX], len(ARMS), float((paths.mean(axis=1) / sd).std(ddof=1)) if (sd > 0).all() else 0.0
        )
    clean_prefix = all(
        price["bitwise_prefix"]
        and price["native_paths_changed"] > 0
        and filings["bitwise_prefix"]
        and filings["native_paths_changed"] > 0
        and filings["price_only_unchanged"]
        for price, filings in (
            (c["future_prices_and_spy"], c["future_original_filings"])
            for c in (row["causality"] for row in (gpu, *gpu["folds"]))
        )
    )
    pooled_metrics = {
        a: {str(bp): performance(path, 252) for bp, path in zip(COSTS, paths, strict=True)}
        for a, paths in zip(LABELS, pooled, strict=True)
    }
    gates = canonical["dev_gates"] | {
        f"phase_pooled_sharpe_{bp}bp": (sr := pooled_metrics[PRIMARY][str(bp)]["sharpe"]) is not None and sr >= floor
        for bp, floor in zip(FOLD_COSTS, MIN_SHARPE, strict=True)
    }
    gates.update(
        phase_pooled_dsr=all(p is not None and p >= MIN_DSR for p in dsr.values()),
        phase_pooled_pbo=all(p is not None and p <= MAX_PBO for p in gpu["phase_pooled_pbo"].values()),
        phase_pooled_orthogonal=all(
            (rho := phase_stress.get(k)) is not None and abs(rho) < MAX_CORRELATION for k in ("rho_B0", "rho_MacroV3")
        ),
        native_complete_folds=gpu["complete_folds"],
        native_bitwise_price_and_filing_prefix=clean_prefix,
        all_phases_executable=(
            all_phases_active
            and "cost_surface" in phase_stress
            and len(phase_stress["phase_sharpes_5bp"]) == phase_stress["phases"] == CADENCE
        ),
        positive_shadow_marginal_log_growth=formal["shadow"]["marginal_log_growth"] > 0,
        prospective_e_bh=formal["recursive"][PRIMARY].get("prospectivePromoted") is True,
    )
    summary = {
        "schema": "bayn.research.alpha49.formal.v1",
        "authority_state": "OBSERVE",
        "sealed_looks": 0,
        "verdict": "NO_PROMOTION",
        "source_commit": gpu["binding"]["source_commit"],
        "canonical_sha256": sha256_file(cuda / "canonical.json"),
        **formal,
        "annualized_phase_pooled_vol_5bp": (pooled[:, COSTS.index(5)].std(axis=-1, ddof=1) * math.sqrt(252)).tolist(),
        "annualized_mean_phase_turnover_5bp": turnover.mean(axis=1).tolist(),
        "phase_pooled_development": pooled_metrics,
        "phase_pooled_dsr": dsr,
        "gates": gates,
    }
    write_json(output / "formal.json", summary)
    return summary


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    sub = parser.add_subparsers(dest="command", required=True)
    commands = {
        "register": (("registry",), partial(register, cohort_id=COHORT, member_ids=MEMBER_IDS)),
        "evaluate": (("pack", "inputs", "cuda", "registered", "output"), evaluate),
        "publish": (("cuda", "registry", "formal", "output"), partial(publish, study=ALPHA49)),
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
