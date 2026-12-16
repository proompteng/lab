"""Score all twelve ALPHA-41 arms and independently replay them through Bayn's evaluator."""

from __future__ import annotations

import argparse
import hashlib
import json
import math
import time
from dataclasses import dataclass
from pathlib import Path
from unittest.mock import patch

import numpy as np
import torch

from bayn_research.experiments.alpha35_eval import opening_replay
from bayn_research.experiments.alpha41_spec import (
    BLOCK,
    COSTS,
    DRAWS,
    FOLD_COSTS,
    HYPOTHESIS,
    LABELS,
    PRIMARY,
    SEEDS,
    TRIALS,
    WARMUP,
    fit_mask,
    folds,
)
from bayn_research.kernels import alpha35_cuda as stats
from bayn_research.kernels.alpha41_cuda import Arm, Market, build_market, require_cuda, target_weights
from bayn_research.models.alpha41_panel import read_panel
from bayn_research.playground import evaluate as evaluator
from bayn_research.playground.dev_pack import DevPack
from bayn_research.validation.portfolio import OpeningReplay

EXECUTED_OUTPUTS = ("sweep.json", "canonical.json", "paths.npz")


def write_json(path: Path, value: dict) -> None:
    with path.open("x") as handle:
        json.dump(value, handle, indent=2, sort_keys=True, allow_nan=False)
        handle.write("\n")


@dataclass(frozen=True)
class Design:
    fits: list[np.ndarray]
    windows: list

    @classmethod
    def create(cls, n: int):
        windows = folds(n)
        eval_size = n - WARMUP
        fits = [fit_mask(np.ones(eval_size, dtype=bool))]
        for fold in windows:
            tail = np.zeros(eval_size, dtype=bool)
            tail[fold.train_indices] = True
            fits.append(fit_mask(tail))
        return cls(fits, windows)


def fitted(market: Market, index: int, masks: list[np.ndarray], width: int, *, lane: int = 0):
    arm = Arm(market, TRIALS[index])
    scores = arm.scores(masks)
    if len(masks) != width:
        if len(masks) != 1 or not 0 <= lane < width:
            raise ValueError("A prefix rebuild needs a single fit and its original CUDA lane")
        # CUDA reductions are also sensitive to row alignment. Preserve the original
        # lane offset as well as the dimensions; an odd lane is not lane zero.
        scores = scores.expand(-1, width, -1).contiguous()
    elif lane != 0:
        raise ValueError("A full fit bank starts at lane zero")
    targets, review, diagnostics = target_weights(arm, scores)
    return targets[lane : lane + len(masks)], review, diagnostics


def _scenarios(market: Market, weights, masks, costs, *, shy=None):
    device = market.opens.device
    indices = torch.arange(len(weights), device=device).repeat_interleave(len(costs))
    bp = torch.tensor(costs, device=device, dtype=torch.float64).repeat(len(weights))
    net, traded, deferrals = opening_replay(
        market.dates[WARMUP:],
        market.opens[WARMUP:],
        market.closes[WARMUP:],
        weights,
        indices,
        masks[indices],
        bp,
        shy=shy,
    )
    return tuple(x.reshape(len(net), len(weights), len(costs)) for x in (net, traded, deferrals))


def _cpcv(net, traded, design: Design) -> dict:
    training, testing, activity = [], [], []
    for i, split in enumerate(design.windows):
        train = torch.as_tensor(split.train_indices, device=net.device)
        test = torch.as_tensor(split.test_indices, device=net.device)
        training.append(stats.annualized_sharpe(net[train, :, i], dim=0))
        testing.append(stats.annualized_sharpe(net[test, :, i], dim=0))
        activity.append((traded[test, :, i] > 0).sum(dim=0))
    train, test, active = map(torch.stack, (training, testing, activity))
    if not bool(torch.isfinite(train).all() & torch.isfinite(test).all()) or not bool((active > 0).all()):
        raise ValueError("Every registered arm, split and cost must have a finite noncash CPCV result")
    # Match the canonical deterministic lexical tie-break and average rank for tied OOS values.
    lexical = sorted(range(len(LABELS)), key=LABELS.__getitem__)
    tr, te = train[:, lexical], test[:, lexical]
    leader = tr.max(dim=1, keepdim=True).indices
    chosen = te.gather(1, leader)
    rank = ((te < chosen).sum(dim=1) + 0.5 * ((te == chosen).sum(dim=1) + 1)) / (len(LABELS) + 1)
    return {
        str(bp): {
            "pbo": float((rank[:, j] < 0.5).double().mean()),
            "complete_folds": True,
            "min_test_executed_events": int(active[..., j].min()),
            "train_sharpe": train[..., j].tolist(),
            "test_sharpe": test[..., j].tolist(),
        }
        for j, bp in enumerate(FOLD_COSTS)
    }


def _prefix_comparison(reference, rebuilt, cut: int) -> dict:
    left, right = (np.ascontiguousarray(x[:cut], dtype="<f8") for x in (reference, rebuilt))
    different = left.view("<u8") != right.view("<u8")
    rows = np.flatnonzero(different.any(axis=-1))
    return {
        "first_weight_mismatch_row": int(rows[0]) if len(rows) else None,
        "maximum_absolute_prefix_difference": float(np.abs(left - right).max()),
        "mismatched_weight_values": int(different.sum()),
    }


def _canonical(panel, manifest, design, weight_bank, masks):
    """Call the unchanged playground evaluator on the checked equity-only post-warmup view."""
    candidate = LABELS.index(PRIMARY)
    view = {
        "equity_dates": panel["dates"][WARMUP:],
        "equity_bars": panel["bars"][WARMUP:],
        "equity_symbols": panel["symbols"],
        "baseline": panel["baseline"][WARMUP:],
    }
    pack = DevPack(Path("."), manifest["pack_sha256"], {"kind": "archive", "max_date": str(view["equity_dates"][-1])})
    fit_index = {m[WARMUP:].tobytes(): i for i, m in enumerate(design.fits)}
    symbols = tuple(view["equity_symbols"].tolist())
    reference_tape = None
    probes = []

    def load(p):
        if p is not pack:
            raise ValueError("Unexpected archive passed into the ALPHA-41 evaluator view")
        return view

    def builder(i):
        def build(dates, roster, bars, training):
            nonlocal reference_tape
            if roster != symbols or not np.array_equal(dates, view["equity_dates"]):
                raise ValueError("Canonical calendar or roster mismatch")
            row = fit_index[training.tobytes()]
            if reference_tape is None:
                if not np.array_equal(bars, view["equity_bars"], equal_nan=True):
                    raise ValueError("Canonical evaluator did not start with the admitted tape")
                reference_tape = bars
            if bars is reference_tape:
                return weight_bank[i][row], masks[i]
            if i != candidate:
                raise ValueError("An unregistered canonical path requested altered input")
            altered = panel | {"bars": np.concatenate((panel["bars"][:WARMUP], bars))}
            rebuilt, review, _ = fitted(build_market(altered), i, [fit_mask(training)], len(design.fits), lane=row)
            weights = rebuilt[0].cpu().numpy()
            changed = ~(np.equal(bars, reference_tape) | (np.isnan(bars) & np.isnan(reference_tape)))
            cut = int(np.flatnonzero(changed.any(axis=(1, 2)))[0])
            probes.append({"fit": row, "shock_row": cut, **_prefix_comparison(weight_bank[i][row], weights, cut)})
            return weights, review.cpu().numpy()

        return build

    # Only the archive-view boundary is injected. All Bayn fold replays, cost charging,
    # stress calculations, prefix shocks and gate decisions are the unmodified evaluator.
    with patch.object(evaluator, "load_daily", load):
        receipt = evaluator.evaluate(
            pack,
            {label: builder(i) for i, label in enumerate(LABELS)},
            selected=PRIMARY,
            experiment_id="ALPHA-41",
            hypothesis=HYPOTHESIS,
            git_commit=manifest["source_commit"],
            strategy_sha256=manifest["source_sha256"],
            expected=(weight_bank[candidate][0], masks[candidate]),
            symbols=symbols,
            phase_period=TRIALS[candidate].control.cadence,
            cpcv_test_groups=3,
            defer_unquoted=True,
        )
    receipt["scope"] = {
        "strategy_build": "Live Colab CUDA",
        "replay": "Canonical Python/NumPy verifier on Colab",
        "warmup_sessions_excluded_from_metrics_and_cpcv": WARMUP,
        "evaluation_start": str(view["equity_dates"][0]),
    }
    receipt["eligible_to_request_sealed"] = False
    receipt["cuda_rebuild_diagnostics"] = probes
    return receipt


def _prefix(panel, design, weight_bank, masks) -> dict:
    pivot = len(panel["dates"]) * 3 // 4
    local = pivot - WARMUP
    rng = np.random.default_rng(41)
    altered = {k: panel[k].copy() for k in ("bars", "spy", "baseline", "insiders", "events", "quality")}
    altered["bars"][pivot:] *= rng.uniform(0.8, 1.2, (*altered["bars"][pivot:].shape[:2], 1))
    altered["spy"][pivot:] *= rng.uniform(0.94, 1.06, len(altered["spy"]) - pivot)
    altered["baseline"][pivot:] *= -0.8
    altered["insiders"][pivot:] = 0
    altered["events"][pivot:] = 0
    altered["quality"][pivot:] *= -0.5
    market = build_market(panel | altered)

    result = {}
    primary = LABELS.index(PRIMARY)
    for i, label in enumerate(LABELS):
        w, m, _ = fitted(market, i, [design.fits[0]], len(design.fits))
        weights, reviews = w[0].cpu().numpy(), m.cpu().numpy()
        before = weight_bank[i][0]
        same = (
            before[:local].tobytes() == weights[:local].tobytes()
            and masks[i][:local].tobytes() == reviews[:local].tobytes()
        )
        result[label] = {
            "bitwise_equal_prefix": same,
            "changed_tail": before[local:].tobytes() != weights[local:].tobytes(),
            **_prefix_comparison(before, weights, local),
        }
        if i == primary:
            replays = []
            for prices, target, schedule in ((panel["bars"], before, masks[i]), (altered["bars"], weights, reviews)):
                path = OpeningReplay(panel["dates"][WARMUP:], prices[WARMUP:]).run(
                    target,
                    (5,),
                    annual_borrow=0.005,
                    long_only=None,
                    rebalance_mask=schedule,
                    defer_unquoted=True,
                    record_order_units=True,
                )
                replays.append(path)
            units = [p.order_units[0] for p in replays]
            result[label] |= {
                "signed_share_prefix_equal": units[0][:local].tobytes() == units[1][:local].tobytes(),
                "nonzero_prefix_orders": int(np.count_nonzero(units[0][:local])),
                "realized_pnl_tail_changed": replays[0].returns[0, local:].tobytes()
                != replays[1].returns[0, local:].tobytes(),
            }
    del market
    return {"first_perturbed_date": str(panel["dates"][pivot]), "by_arm": result}


def run(directory: Path) -> None:
    manifest = json.loads((directory / "manifest.json").read_bytes())
    panel = read_panel(directory / "panel.npz", manifest["panel_sha256"])
    if (
        hashlib.sha256((directory / "preregistration.json").read_bytes()).hexdigest()
        != manifest["preregistration_sha256"]
    ):
        raise ValueError("ALPHA-41 preregistration digest mismatch")
    device = require_cuda()
    torch.set_float32_matmul_precision("highest")
    torch.use_deterministic_algorithms(True)
    print(f"ALPHA-41 CUDA: {torch.cuda.get_device_name(device)} / Torch {torch.__version__}", flush=True)
    torch.cuda.synchronize()
    started = time.monotonic()
    market = build_market(panel)
    design = Design.create(len(panel["dates"]))
    n_fit = len(design.fits)
    weight_bank = []
    masks = []
    risk = {}
    for i, label in enumerate(LABELS):
        weight, review, diagnostics = fitted(market, i, design.fits, n_fit)
        weight_bank.append(weight)
        masks.append(review)
        risk[label] = diagnostics
        distinct = sum(diagnostics["fit_counts"].values())
        print(f"CUDA completed fitting and control: {label}; distinct refit histories {distinct}", flush=True)
    full = torch.stack([paths[0] for paths in weight_bank])
    tail_weights = torch.cat([paths[1:] for paths in weight_bank])
    full_masks = torch.stack(masks)
    tail_masks = full_masks.repeat_interleave(n_fit - 1, dim=0)
    returns, traded, deferred = _scenarios(market, full, full_masks, COSTS)
    oos, fold_traded, _ = _scenarios(market, tail_weights, tail_masks, FOLD_COSTS)
    cpcv = _cpcv(
        oos.reshape(len(oos), len(LABELS), n_fit - 1, len(FOLD_COSTS)),
        fold_traded.reshape(len(oos), len(LABELS), n_fit - 1, len(FOLD_COSTS)),
        design,
    )
    primary = LABELS.index(PRIMARY)
    shy = torch.as_tensor(panel["shy"][WARMUP:], device=device, dtype=torch.float64)
    carry_returns, _, _ = _scenarios(
        market, full[primary : primary + 1], full_masks[primary : primary + 1], (5,), shy=shy
    )
    print(f"CUDA completed 20 CPCV replays x 12 arms; PBO 5bp={cpcv['5']['pbo']}, 10bp={cpcv['10']['pbo']}", flush=True)

    baseline = torch.as_tensor(panel["baseline"][WARMUP:].mean(axis=-1), device=device, dtype=torch.float64)
    bootstrap = {}
    for bp in FOLD_COSTS:
        # The bootstrap's FP cumsum is not a training operation; use the seeded, paired index paths.
        torch.use_deterministic_algorithms(False)
        try:
            result = stats.bootstrap(returns[..., COSTS.index(bp)], baseline, draws=DRAWS, block=BLOCK, seed=SEEDS[0])
        finally:
            torch.use_deterministic_algorithms(True)
        bootstrap[str(bp)] = {key: val.tolist() for key, val in result.items()}
        print(f"CUDA completed {DRAWS} stationary-bootstrap draws at {bp} bp", flush=True)
    torch.cuda.synchronize()
    compute_seconds = time.monotonic() - started
    moment = {
        "annual_sharpe": stats.annualized_sharpe(returns, dim=0).tolist(),
        "annual_volatility": (returns.std(dim=0, correction=1) * math.sqrt(252)).tolist(),
        "annual_traded_notional": (traded.mean(dim=0) * 252).tolist(),
        "deferred_sessions": deferred.sum(dim=0).int().tolist(),
    }
    train_hashes = [hashlib.sha256(f.tobytes()).hexdigest() for f in design.fits]
    np.savez_compressed(
        directory / "paths.npz",
        dates=panel["dates"][WARMUP:],
        symbols=panel["symbols"],
        arms=LABELS,
        returns=returns.cpu().numpy(),
        daily_turnover=traded[..., COSTS.index(0)].T.cpu().numpy(),
        carry=carry_returns[:, 0, 0].cpu().numpy(),
        active=traded[:, :, COSTS.index(5)].cpu().numpy() > 0,
        primary_weights=full[primary][full_masks[primary]].cpu().numpy(),
        primary_review=full_masks[primary].cpu().numpy(),
    )
    weights, reviews = [v.cpu().numpy() for v in weight_bank], [m.cpu().numpy() for m in masks]
    del market, weight_bank, full, tail_weights, oos, fold_traded
    print("Rebuilding bitwise prefixes under future price, benchmark, and SEC shocks", flush=True)
    causality = _prefix(panel, design, weights, reviews)
    print("Running unchanged Bayn canonical evaluate with --defer-unquoted semantics", flush=True)
    canonical = _canonical(panel, manifest, design, weights, reviews)
    for bp in FOLD_COSTS:
        entry = canonical["cpcv"][str(bp)]
        if not entry["complete_folds"] or not math.isclose(entry["pbo"], cpcv[str(bp)]["pbo"], abs_tol=1e-12):
            raise ValueError(f"Canonical and GPU CPCV differ at {bp} bp")
        if not np.allclose(
            entry["selected_test_sharpe"], np.asarray(cpcv[str(bp)]["test_sharpe"])[:, primary], rtol=0, atol=1e-8
        ):
            raise ValueError(f"Canonical and GPU next-open fold Sharpes differ at {bp} bp")
    write_json(directory / "canonical.json", canonical)
    write_json(
        directory / "sweep.json",
        {
            "schema": "bayn.alpha41.cuda-sweep.v1",
            "input_manifest": manifest,
            "arms": LABELS,
            "primary": PRIMARY,
            "seeds": SEEDS,
            "costs_bps": COSTS,
            "authority": "OBSERVE",
            "sealed_looks": 0,
            "sessions": len(panel["dates"]),
            "warmup_sessions": WARMUP,
            "evaluated_sessions": len(panel["dates"]) - WARMUP,
            "evaluation_start": str(panel["dates"][WARMUP]),
            "evaluation_end": str(panel["dates"][-1]),
            "split_membership": [
                {
                    "test_groups": fold.test_groups,
                    "train": len(fold.train_indices),
                    "test": len(fold.test_indices),
                    "first_test": str(panel["dates"][WARMUP + fold.test_indices[0]]),
                }
                for fold in design.windows
            ],
            "fit_mask_sha256": train_hashes,
            "cpcv": cpcv,
            "paths": moment,
            "risk": risk,
            "causality": causality,
            "stationary_bootstrap": {"draws_per_cost": DRAWS, "stationary_block_sessions": BLOCK, "by_cost": bootstrap},
            "compute": {
                "target": "google-colab",
                "cuda": torch.version.cuda,
                "device": torch.cuda.get_device_name(device),
                "torch": torch.__version__,
                "training_sweep_wall_s": compute_seconds,
                "elapsed_s": time.monotonic() - started,
                "cpu_training_or_sweep_fallback": False,
                "peak_cuda_memory_bytes": torch.cuda.max_memory_allocated(device),
            },
        },
    )
    print("ALPHA-41 finished all registered CUDA and canonical evaluations", flush=True)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("directory", type=Path)
    args = parser.parse_args()
    run(args.directory)
