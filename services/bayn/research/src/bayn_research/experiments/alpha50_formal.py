"""Check CUDA admission, compare both CPCV views, and run the unchanged formal CLIs."""

import argparse
import json
import math
from functools import partial
from pathlib import Path

import numpy as np

from bayn_research.data.alpha34_equities import DEV_END, STOCKS
from bayn_research.data.alpha44 import filing_pivot, load_panel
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
from bayn_research.experiments.alpha49_formal import verify_audit
from bayn_research.experiments.alpha49_protocol import EXPERTS, MAX_CORRELATION, MAX_PBO, MIN_DSR, MIN_SHARPE, PHASES
from bayn_research.experiments.alpha50_protocol import (
    ARMS,
    CUDA_SCHEMA,
    EXPERIMENT,
    LABELS,
    MIN_POSITIVE_FRACTION,
    PRICE_ONLY_INDICES,
    PRIMARY,
    PRIMARY_INDEX,
)
from bayn_research.experiments.run_alpha42 import LEASE_MINUTES
from bayn_research.experiments.run_alpha50 import ALPHA50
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
from bayn_research.validation.cpcv import compute_pbo, deflated_sharpe_ratio, generate_cpcv_splits
from bayn_research.validation.portfolio import performance

COHORT = "alpha50-dev-retrospective"
MEMBER_IDS = tuple(f"{EXPERIMENT}-{i:02d}" for i in range(1, len(ARMS) + 1))


def verify_admission(pack_path, inputs, cuda, *, study=ALPHA50, schema=CUDA_SCHEMA):
    transport = read_json(cuda / "transport.json")
    gpu, canonical = (read_json(cuda / name) for name in ("gpu.json", "canonical.json"))
    spec, binding, prereg = transport["runtime_spec"], gpu["binding"], canonical["preregistration"]
    parity = gpu["replay_parity_max"]
    if (
        transport["lease_minutes"] != LEASE_MINUTES
        or transport["chunk_bytes"] != CHUNK_BYTES
        or transport["runtimes_after_cleanup"] != []
        or set(transport["files"]) != set(study.outputs)
        or any(sha256_file(cuda / name) != digest for name, digest in transport["files"].items())
        or spec["variant"] != "VARIANT_GPU"
        or spec["accelerator"] not in AUTO_ACCELERATORS
        or spec["shape"] not in AUTO_SHAPES
        or not _matches_accelerator(spec["accelerator"], gpu["device"])
        or not gpu["cuda"]
        or gpu["schema"] != schema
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
        or canonical["experiment_id"] != study.experiment
        or canonical["hypothesis"] != study.protocol()["hypothesis"]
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
        raise ValueError(f"{study.experiment} provenance, replay, or sealed/lease invariants did not match")
    verify_source(binding, study=study)
    pack = open_pack(pack_path, binding["pack_sha256"])
    if (
        pack.manifest["kind"] != "archive"
        or pack.manifest["files"]["daily.npz"] != binding["daily_sha256"]
        or any(binding[key] != value for key, value in read_json(inputs / "inputs.json").items())
    ):
        raise ValueError(f"{study.experiment} did not bind the admitted archive and accounting panel")
    with np.load(cuda / "checkpoint.npz", allow_pickle=False) as checkpoint:
        if set(checkpoint.files) != {"embed", "attention", "gate", "residual", "score", "log_tau"} or any(
            checkpoint[key].shape[0] != len(EXPERTS) * len(SEEDS) or not np.isfinite(checkpoint[key]).all()
            for key in checkpoint.files
        ):
            raise ValueError(f"{study.experiment} requires a finite checkpoint from all ten policies")
    panel = load_panel(inputs / "panel.npz", binding["panel_sha256"], warmup=WARMUP)
    dates = panel.dates[WARMUP:]
    pivot = panel.dates[filing_pivot(len(panel.dates), warmup=WARMUP)]
    if (
        gpu["review"] != [dates[0], dates[-1]]
        or gpu["causal_pivot"] != pivot
        or binding["filing_shock_first_filed"] != pivot
    ):
        raise ValueError(f"{study.experiment} review dates or causal pivot do not match the admitted panel")
    return gpu, canonical, panel


def cpcv_cost(train, test, *, labels=LABELS, primary=PRIMARY_INDEX):
    complete = bool(np.isfinite(train).all() and np.isfinite(test).all())
    pbo = compute_pbo(train, test, labels) if complete else None
    return {
        "pbo": pbo.pbo if pbo is not None else None,
        "complete_folds": complete,
        "positive_test_fraction": float(np.mean(test[:, primary] > 0)),
        "pbo_ranks": pbo.split_selections if pbo is not None else [],
    }


def verify_phase_totals(paths, dates):
    full_shape = (len(ARMS), CADENCE, len(COSTS))
    sr, fills, turnover = (paths[f"phase_full_{key}"] for key in ("sharpe", "fills", "turnover"))
    if (
        not np.array_equal(paths["dates"], dates)
        or paths["arms"].tolist() != list(LABELS)
        or paths["costs"].tolist() != list(COSTS)
        or any(a.shape != full_shape for a in (sr, fills, turnover))
        or (fills < 0).any()
        or not (np.isfinite(turnover) & (turnover >= 0)).all()
    ):
        raise ValueError("CUDA result does not cover every registered phase, cost, and date")
    return turnover[:, :, COSTS.index(5)].mean(axis=1), bool(np.isfinite(sr).all() and (fills > 0).all())


def verify_phase_evidence(paths, dates, gpu, canonical):
    zero, pooled = paths["family"], paths["phase_pooled_family"]
    if any(a.shape != (len(ARMS), len(COSTS), len(dates)) or not np.isfinite(a).all() for a in (zero, pooled)):
        raise ValueError("CUDA result does not cover every registered arm, cost, and date")
    turnover, all_phases_active = verify_phase_totals(paths, dates)
    cpcv = verify_fold_evidence(paths, dates, gpu, canonical)
    for bp in FOLD_COSTS:
        net = pooled[:, COSTS.index(bp)]
        sd = net.std(axis=-1, ddof=1)
        cpcv[str(bp)]["dsr"], _ = deflated_sharpe_ratio(
            net[PRIMARY_INDEX], len(ARMS), float((net.mean(axis=-1) / sd).std(ddof=1)) if (sd > 0).all() else 0.0
        )
    verify_primary_surfaces(zero[PRIMARY_INDEX], pooled[PRIMARY_INDEX], canonical)
    return pooled, turnover, cpcv, all_phases_active


def verify_fold_evidence(paths, dates, gpu, canonical, *, labels=LABELS, primary=PRIMARY_INDEX, audit=verify_audit):
    splits = generate_cpcv_splits(len(dates), GROUPS, TEST_GROUPS, PURGE, EMBARGO)
    if len(canonical["causality"]) != len(splits) + 3:
        raise ValueError("canonical evidence is missing full-review or CPCV causality probes")
    fold_shape = (len(labels), CADENCE, len(FOLD_COSTS))
    zero_folds = {"train": [], "test": []}
    for split, row in zip(splits, gpu["folds"], strict=True):
        if row["split"] != split.split_id or row["test_groups"] != list(split.test_groups):
            raise ValueError("CUDA split does not match the registered purge/embargo design")
        active = True
        for mode in zero_folds:
            key = f"fold_{split.split_id}_{mode}"
            score, trades = paths[key], paths[f"{key}_fills"]
            if (
                score.shape != fold_shape
                or trades.shape != fold_shape
                or not 0 <= trades.min() == row[f"min_{mode}_fills"]
            ):
                raise ValueError(f"invalid {mode} phase matrix for split {split.split_id}")
            active &= bool(np.isfinite(score).all()) and trades.min() > 0
            zero_folds[mode].append(score[:, 0].T)
        if active != row["complete"]:
            raise ValueError("native fold completeness disagrees with the observed paths")
        audit(row, len(split.test_indices))
    if gpu["complete_folds"] != all(row["complete"] for row in gpu["folds"]):
        raise ValueError("native fold summary disagrees with the split receipts")
    audit(gpu, len(dates))
    ztrain, ztest = (np.stack(zero_folds[mode]) for mode in zero_folds)
    train, test = (paths[f"phase_pooled_{mode}_sharpe"] for mode in zero_folds)
    if train.shape != (len(splits), len(FOLD_COSTS), len(labels)) or test.shape != train.shape:
        raise ValueError("invalid phase-pooled split matrices")

    cpcv = {}
    for i, bp in enumerate(FOLD_COSTS):
        ref = canonical["cpcv"][str(bp)]
        phase_zero = cpcv_cost(ztrain[:, i], ztest[:, i], labels=labels, primary=primary)
        if any(
            phase_zero[key] != ref[key] for key in ("pbo", "complete_folds", "positive_test_fraction")
        ) or not np.allclose(
            ztest[:, i, primary], np.asarray(ref["selected_test_sharpe"], dtype=float), atol=1e-11, equal_nan=True
        ):
            raise ValueError(f"CUDA phase-zero CPCV disagrees with the canonical evaluator at {bp} bp")
        cpcv[str(bp)] = cpcv_cost(train[:, i], test[:, i], labels=labels, primary=primary)
    return cpcv


def verify_primary_surfaces(zero, pooled, canonical):
    phase_stress = canonical["stress"]["phase_average"]
    for net, surface in ((zero, canonical["cost_surface"]), (pooled, phase_stress.get("cost_surface", {}))):
        for bp, row in surface.items():
            for key, value in performance(net[COSTS.index(int(bp))], 252).items():
                if value != row[key] and (
                    value is None or row[key] is None or not math.isclose(value, row[key], abs_tol=1e-11)
                ):
                    raise ValueError(f"CUDA primary cost surface disagrees with the canonical {bp} bp {key}")


def native_prefix_passes(rows, *, labels=LABELS, price_only=PRICE_ONLY_INDICES, price_probe="future_prices_and_spy"):
    for row in rows:
        probes = row["causality"]
        price, filing = (probes[key] for key in (price_probe, "future_original_filings"))
        if not (
            price["bitwise_prefix"]
            and 0 < price["native_paths_changed"] <= len(labels) * CADENCE
            and filing["bitwise_prefix"]
            and filing["native_paths_changed"] == (len(labels) - len(price_only)) * CADENCE
            and filing["price_only_unchanged"]
        ):
            return False
    return True


def development_gates(gpu, canonical, metrics, cpcv, formal, *, active, distinct):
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
        phase_pooled_orthogonal=all(
            (rho := phase.get(key)) is not None and abs(rho) < MAX_CORRELATION for key in ("rho_B0", "rho_MacroV3")
        ),
        distinct_phase_pooled_paths=distinct,
        native_complete_folds=gpu["complete_folds"],
        native_bitwise_price_and_filing_prefix=native_prefix_passes((gpu, *gpu["folds"])),
        all_phases_executable=active and len(phase.get("phase_sharpes_5bp", [])) == phase["phases"] == CADENCE,
        positive_shadow_marginal_log_growth=formal["shadow"]["marginal_log_growth"] > 0,
        prospective_e_bh=formal["recursive"][PRIMARY].get("prospectivePromoted") is True,
    )
    return gates


def policy_parameters():
    return [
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


def evaluate(pack, inputs, cuda, registry, output):
    gpu, canonical, panel = verify_admission(pack, inputs, cuda)
    with np.load(cuda / "phases.npz", allow_pickle=False) as paths:
        daily_turnover = pooled_daily_turnover(paths)
        pooled, turnover, cpcv, active = verify_phase_evidence(paths, panel.dates[WARMUP:], gpu, canonical)
    formal = formal_replays(
        panel,
        pooled[:, 0],
        pooled[PRIMARY_INDEX, COSTS.index(5)],
        registry,
        output,
        gpu["binding"],
        study=ALPHA50,
        daily_turnover=daily_turnover,
        cohort_id=COHORT,
        member_ids=MEMBER_IDS,
        policy_parameters=policy_parameters(),
    )
    metrics = {
        label: {str(bp): performance(net, 252) for bp, net in zip(COSTS, series, strict=True)}
        for label, series in zip(LABELS, pooled, strict=True)
    }
    distinct = np.unique(pooled[:, COSTS.index(5)], axis=0).shape[0] == len(ARMS)
    summary = {
        "schema": "bayn.research.alpha50.formal.v1",
        "authority_state": "OBSERVE",
        "sealed_looks": 0,
        "verdict": "NO_PROMOTION",
        "source_commit": gpu["binding"]["source_commit"],
        "canonical_sha256": gpu["canonical_sha256"],
        **formal,
        "annualized_phase_pooled_vol_5bp": (pooled[:, COSTS.index(5)].std(axis=-1, ddof=1) * math.sqrt(252)).tolist(),
        "annualized_mean_phase_turnover_5bp": turnover.tolist(),
        "phase_pooled_development": metrics,
        "phase_pooled_cpcv": cpcv,
        "gates": development_gates(gpu, canonical, metrics, cpcv, formal, active=active, distinct=distinct),
    }
    write_json(output / "formal.json", summary)
    return summary


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    sub = parser.add_subparsers(dest="command", required=True)
    commands = {
        "register": (("registry",), partial(register, cohort_id=COHORT, member_ids=MEMBER_IDS)),
        "evaluate": (("pack", "inputs", "cuda", "registry", "output"), evaluate),
        "publish": (("cuda", "registry", "formal", "output"), partial(publish, study=ALPHA50)),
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
