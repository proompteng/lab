"""Check ALPHA-46 readbacks, run the formal TS CLIs, and publish private evidence."""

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
from bayn_research.experiments.alpha44_formal import formal_replays, publish, read_json, verify_source
from bayn_research.experiments.alpha44_protocol import COSTS, GROUPS, TEST_GROUPS
from bayn_research.experiments.alpha46_protocol import (
    ARMS,
    BLOCK_LENGTH,
    BOOTSTRAP_DRAWS,
    BOOTSTRAP_SEED,
    EXPERIMENT,
    LABELS,
    PHASE_BOOKS,
    PRIMARY,
    PRIMARY_INDEX,
    REGIMES,
)
from bayn_research.experiments.run_alpha42 import LEASE_MINUTES
from bayn_research.experiments.run_alpha46 import ALPHA46
from bayn_research.models.alpha42_features import (
    EMBARGO,
    FIT_HISTORY,
    GROSS_LIMIT,
    MAX_DIAGONAL_SHARE,
    PURGE,
    REFIT_EVERY,
    SEEDS,
    WARMUP,
)
from bayn_research.playground.colab_runner import AUTO_ACCELERATORS, AUTO_SHAPES, CHUNK_BYTES
from bayn_research.playground.dev_pack import open_pack, sha256_file
from bayn_research.validation.cpcv import compute_pbo, generate_cpcv_splits
from bayn_research.validation.portfolio import performance

COHORT = "alpha46-dev-retrospective"
MEMBER_IDS = tuple(f"{EXPERIMENT}-{i:02d}" for i in range(1, len(ARMS) + 1))
FOLD_COSTS = (5, 10)
CADENCES = tuple(dict.fromkeys(regime.cadence for regime in REGIMES))


def verify_bootstrap(evidence, sessions):
    if (
        evidence["sessions"] != sessions
        or evidence["draws"] != BOOTSTRAP_DRAWS
        or evidence["mean_block"] != BLOCK_LENGTH
        or evidence["seed"] != BOOTSTRAP_SEED
    ):
        raise ValueError("incomplete synchronized CUDA bootstrap")
    for family in ("phase_pooled_arms", "all_native_phases", "seed_phase_sensitivity"):
        for statistic in ("white_rc_p_5_10", "hansen_spa_p_5_10"):
            values = evidence[family][statistic]
            if len(values) != len(FOLD_COSTS) or not all(0 < p <= 1 for p in values):
                raise ValueError(f"invalid bootstrap p-values: {family}/{statistic}")


def verify_target_audit(row):
    info = row["constraints"]
    for key, limit in (
        ("max_gross", GROSS_LIMIT + 1e-12),
        ("dollar_error", 1e-12),
        ("sector_or_beta_basis_error", 1e-12),
        ("unquoted_weight", 0),
        ("risk_share", MAX_DIAGONAL_SHARE + 1e-12),
    ):
        if not 0 <= info[key] <= limit:
            raise ValueError(f"invalid target constraint {key}")
    if set(row["fitting"]) != {f"R{cadence}" for cadence in CADENCES}:
        raise ValueError("one of the registered fit clocks did not run")
    for cadence in CADENCES:
        fit = row["fitting"][f"R{cadence}"]
        regimes = tuple(r for r in REGIMES if r.cadence == cadence)
        tau = np.asarray(fit["final_tau_bp"])
        if (
            fit["expert_regimes"] != [r.name for r in regimes]
            or fit["warmup_decisions"] <= 0
            or fit["last_warmup_decision_index"] + cadence + 1 >= WARMUP - PURGE
            or fit["refits_with_new_labels"] <= 0
            or tau.shape != (len(regimes), 2, len(SEEDS))
            or not (np.isfinite(tau) & (tau > 0)).all()
        ):
            raise ValueError(f"missing mature R{cadence} expert fit evidence")


def verify_fold_arrays(paths, row, split):
    prefix = f"fold_{split.split_id}"
    train, test, train_fills, test_fills = (
        paths[f"{prefix}_{name}"] for name in ("train", "test", "train_fills", "test_fills")
    )
    expected_shape = (len(PHASE_BOOKS), len(SEEDS) + 1, len(FOLD_COSTS))
    if any(item.shape != expected_shape for item in (train, test, train_fills, test_fills)):
        raise ValueError(f"fold {split.split_id} is missing an arm, seed, cost or phase")
    if (train_fills < 0).any() or (test_fills < 0).any():
        raise ValueError(f"fold {split.split_id} contains invalid fill counts")
    complete = bool(
        np.isfinite(train[:, -1]).all()
        and np.isfinite(test[:, -1]).all()
        and (train_fills[:, -1] > 0).all()
        and (test_fills[:, -1] > 0).all()
    )
    if (
        row["split"] != split.split_id
        or row["test_groups"] != list(split.test_groups)
        or row["complete"] != complete
        or row["min_train_executions"] != train_fills[:, -1].min()
        or row["min_test_executions"] != test_fills[:, -1].min()
        or row["inactive_seed_phase_costs"] != int((test_fills[:, :-1] == 0).sum())
    ):
        raise ValueError(f"fold {split.split_id} aggregate does not match the CUDA path matrix")
    verify_bootstrap(row["bootstrap"], len(split.test_indices))
    verify_target_audit(row)


def validate(pack_path, inputs, cuda):
    transport = read_json(cuda / "transport.json")
    if (
        transport["lease_minutes"] != LEASE_MINUTES
        or transport["chunk_bytes"] != CHUNK_BYTES
        or transport["runtimes_after_cleanup"] != []
        or set(transport["files"]) != set(ALPHA46.outputs)
        or any(sha256_file(cuda / name) != digest for name, digest in transport["files"].items())
    ):
        raise ValueError("ALPHA-46 result has missing or changed lease, cleanup or file bindings")
    gpu, canonical = (read_json(cuda / name) for name in ("gpu.json", "canonical.json"))
    spec, binding, prereg = transport["runtime_spec"], gpu["binding"], canonical["preregistration"]
    parity = gpu["replay_parity_max"]
    if (
        spec["variant"] != "VARIANT_GPU"
        or spec["accelerator"] not in AUTO_ACCELERATORS
        or spec["shape"] not in AUTO_SHAPES
        or not _matches_accelerator(spec["accelerator"], gpu["device"])
        or not gpu["cuda"]
        or gpu["schema"] != "bayn.research.alpha46.cuda.v1"
        or gpu["primary"] != PRIMARY
        or gpu["arms"] != list(LABELS)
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
        or prereg["phase_period"] != ARMS[PRIMARY_INDEX].regime.cadence
        or prereg["cpcv_groups"] != GROUPS
        or prereg["cpcv_test_groups"] != TEST_GROUPS
        or prereg["purge_sessions"] != PURGE
        or prereg["embargo_sessions"] != EMBARGO
        or prereg.get("missing_quote_policy") != "defer the whole rebalance to the next fully quoted open"
        or set(prereg["trial_path_sha256"]) != set(LABELS)
    ):
        raise ValueError("the live CUDA and canonical evidence do not bind the preregistered study")
    verify_source(binding, study=ALPHA46)
    pack = open_pack(pack_path, binding["pack_sha256"])
    if (
        pack.manifest["kind"] != "archive"
        or pack.manifest["files"]["daily.npz"] != binding["daily_sha256"]
        or any(binding[key] != v for key, v in read_json(inputs / "inputs.json").items())
    ):
        raise ValueError("evidence does not bind the development archive and original-vintage accounting panel")
    panel = load_panel(inputs / "panel.npz", binding["panel_sha256"], warmup=WARMUP)
    dates = panel.dates[WARMUP:]
    splits = generate_cpcv_splits(len(dates), GROUPS, TEST_GROUPS, PURGE, EMBARGO)
    if len(gpu["folds"]) != len(splits) or gpu["phase_books"] != [list(pair) for pair in PHASE_BOOKS]:
        raise ValueError("the live receipt omitted a registered split or phase")
    if gpu["complete_folds"] != all(row["complete"] for row in gpu["folds"]):
        raise ValueError("fold completeness summary contradicts per-split evidence")
    verify_bootstrap(gpu["bootstrap"], len(dates))
    verify_target_audit(gpu)
    with np.load(cuda / "phases.npz", allow_pickle=False) as paths:
        daily_turnover = paths["daily_turnover"]
        family, pooled = paths["family"], paths["phase_pooled_family"]
        expected = (len(ARMS), len(COSTS), len(dates))
        phase_shape = (len(PHASE_BOOKS), len(SEEDS) + 1, len(COSTS))
        if (
            not np.array_equal(paths["dates"], dates)
            or paths["arms"].tolist() != list(LABELS)
            or paths["costs"].tolist() != list(COSTS)
            or any(x.shape != expected or not np.isfinite(x).all() for x in (family, pooled))
            or paths["phase_full_sharpe"].shape != phase_shape
            or paths["phase_full_executions"].shape != phase_shape
            or (paths["phase_full_executions"] < 0).any()
        ):
            raise ValueError("full CUDA evidence has wrong dimensions or nonfinite returns")
        for split, row in zip(splits, gpu["folds"], strict=True):
            verify_fold_arrays(paths, row, split)
        train, test = (paths[f"phase_pooled_{mode}_sharpe"] for mode in ("train", "test"))
        if train.shape != (len(splits), len(FOLD_COSTS), len(ARMS)) or test.shape != train.shape:
            raise ValueError("invalid phase-pooled CPCV matrices")
        for i, bp in enumerate(FOLD_COSTS):
            u, v = train[:, i], test[:, i]
            pbo = compute_pbo(u, v, LABELS).pbo if np.isfinite(u).all() and np.isfinite(v).all() else None
            if pbo != gpu["phase_pooled_pbo"][str(bp)]:
                raise ValueError(f"phase-pooled PBO is inconsistent at {bp} bp")
    with np.load(cuda / "checkpoint.npz", allow_pickle=False) as checkpoint:
        expected = {
            f"R{cadence}_{name}": 2 * len(SEEDS) * sum(r.cadence == cadence for r in REGIMES)
            for cadence in CADENCES
            for name in ("embed", "attention", "gate", "residual", "score", "log_tau")
        }
        if set(checkpoint.files) != set(expected) or any(
            checkpoint[name].shape[0] != count or not np.isfinite(checkpoint[name]).all()
            for name, count in expected.items()
        ):
            raise ValueError("incomplete or nonfinite macro-free expert checkpoints")
    for bp, path in zip(COSTS, family[PRIMARY_INDEX], strict=True):
        expected = canonical["cost_surface"][str(bp)]
        for key, actual in performance(path, 252).items():
            value = expected[key]
            if actual != value and (
                actual is None or value is None or not math.isclose(actual, value, rel_tol=1e-9, abs_tol=1e-11)
            ):
                raise ValueError(f"CUDA and canonical next-open returns disagree at {bp} bp: {key}")
    return gpu, canonical, panel, family, pooled, daily_turnover


def evaluate(pack, inputs, cuda, registered, output):
    gpu, canonical, panel, family, pooled, daily_turnover = validate(pack, inputs, cuda)
    study = formal_replays(
        panel,
        family[:, 0],
        family[PRIMARY_INDEX, COSTS.index(5)],
        registered,
        output,
        gpu["binding"],
        study=ALPHA46,
        daily_turnover=daily_turnover,
        cohort_id=COHORT,
        member_ids=MEMBER_IDS,
        policy_parameters=[
            {
                "architecture": "attention",
                "track": "B",
                "holdingsSessions": arm.regime.cadence,
                "rollingFitSessions": FIT_HISTORY,
                "refitEverySessions": REFIT_EVERY,
                "varianceShareCapBps": round(MAX_DIAGONAL_SHARE * 10_000),
            }
            for arm in ARMS
        ],
    )
    causality = [gpu["causality"], *(fold["causality"] for fold in gpu["folds"])]
    clean_prefix = all(
        price["bitwise_prefix"]
        and price["ensemble_phases_changed"] > 0
        and filings["bitwise_prefix"]
        and filings["ensemble_phases_changed"] > 0
        and filings["price_only_unchanged"]
        for price, filings in ((r["future_prices_and_spy"], r["future_original_filings"]) for r in causality)
    )
    phases = canonical["stress"]["phase_average"]
    shadow_lift = study["shadow"]["marginal_log_growth"]
    sharpe_10 = canonical["cost_surface"]["10"]["sharpe"]
    gates = canonical["dev_gates"] | {
        "research_10bp_floor": sharpe_10 is not None and sharpe_10 >= 0.9,
        "native_complete_folds": gpu["complete_folds"],
        "native_phase_pooled_pbo": all(p is not None and p <= 0.25 for p in gpu["phase_pooled_pbo"].values()),
        "native_bitwise_price_and_filing_prefix": clean_prefix,
        "all_canonical_phases_executable": (
            "cost_surface" in phases
            and len(phases["phase_sharpes_5bp"]) == phases["phases"] == ARMS[PRIMARY_INDEX].regime.cadence
        ),
        "positive_shadow_marginal_log_growth": shadow_lift > 0,
        "prospective_e_bh": study["recursive"][PRIMARY].get("prospectivePromoted") is True,
    }
    summary = {
        "schema": "bayn.research.alpha46.formal.v1",
        "authority_state": "OBSERVE",
        "sealed_looks": 0,
        "verdict": "NO_PROMOTION",
        "source_commit": gpu["binding"]["source_commit"],
        "canonical_sha256": sha256_file(cuda / "canonical.json"),
        **study,
        "phase_zero_development": {
            label: {str(bp): performance(path, 252) for bp, path in zip(COSTS, paths, strict=True)}
            for label, paths in zip(LABELS, family, strict=True)
        },
        "phase_pooled_development": {
            label: {str(bp): performance(path, 252) for bp, path in zip(COSTS, paths, strict=True)}
            for label, paths in zip(LABELS, pooled, strict=True)
        },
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
        "publish": (("cuda", "registry", "formal", "output"), partial(publish, study=ALPHA46)),
    }
    for name, (fields, _) in commands.items():
        child = sub.add_parser(name)
        for field in fields:
            child.add_argument(field, type=lambda path: Path(path).resolve())
    args = parser.parse_args()
    fields, run = commands[args.command]
    value = run(*(getattr(args, field) for field in fields))
    if value is not None:
        print(json.dumps(value, indent=2, allow_nan=False))


if __name__ == "__main__":
    main()
