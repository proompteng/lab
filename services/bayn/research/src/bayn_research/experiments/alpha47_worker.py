"""Replay the full ALPHA-47 family on CUDA and run the unchanged canonical CLI."""

import json
import math
import shutil
import subprocess
import sys
import time
from dataclasses import replace
from functools import partial
from pathlib import Path
from unittest.mock import patch

import numpy as np
import torch

from bayn_research.data.alpha34_equities import STOCKS
from bayn_research.data.alpha44 import filing_pivot, load_panel
from bayn_research.experiments.alpha42_eval import calendar_view, write_json
from bayn_research.experiments.alpha44_worker import opening_inputs, paired_growth, replay_match, sharpe
from bayn_research.experiments.alpha47_protocol import (
    BOOTSTRAP_SEED,
    CONTROL,
    CONTROL_SHARPE,
    CONTROL_TOLERANCE,
    COSTS,
    EXPERIMENT,
    FOLD_COSTS,
    GROUPS,
    HYPOTHESIS,
    LABELS,
    PRIMARY,
    STUDY_SCHEMA,
    TEST_GROUPS,
    registration,
)
from bayn_research.models.alpha42_features import BLOCK_LENGTH, BOOTSTRAP_DRAWS, CADENCE, EMBARGO, PURGE, SEEDS, WARMUP
from bayn_research.models.alpha47_cuda import Experts, blend
from bayn_research.playground import cli
from bayn_research.playground.dev_pack import ROOT, SCHEMA, sha256_file
from bayn_research.validation.cpcv import compute_pbo, deflated_sharpe_ratio, generate_cpcv_splits
from bayn_research.validation.portfolio import OpeningReplay, performance

PRIMARY_INDEX = LABELS.index(PRIMARY)
XBRL_ARMS = [i for i, label in enumerate(LABELS) if label.startswith("res_tug_xbrl/")]
STRATEGY = "from bayn_research.experiments.alpha47_worker import canonical_trials\nTRIALS = canonical_trials()\n"
_builders = None


class Builders:
    def __init__(self, panel, device):
        self.panel, self.device = panel, device
        self.paths = {}
        self.reference = None

    def build(self, arm, dates, symbols, bars, fit):
        if symbols != STOCKS or not np.array_equal(dates, self.panel.dates[WARMUP:]):
            raise ValueError("canonical replay calendar or symbol roster differs from ALPHA-47")
        if self.reference is None:
            if bars.tobytes() != self.panel.stocks[WARMUP:].tobytes():
                raise ValueError("canonical reference bars differ from the admitted tape")
            self.reference = bars
        if bars is self.reference:
            weights, mask = self.paths[fit.tobytes()]
        else:
            # Real canonical perturbations must rebuild features and fit independently.
            changed = replace(self.panel, stocks=np.concatenate((self.panel.stocks[:WARMUP], bars)))
            expert = Experts(changed, self.device)
            price, tau, _ = expert.fit(fit)
            _, (weights, mask) = expert.plan(*blend(price, expert.quality(changed.quality), tau), canonical=True)
        return weights[:, arm], mask[:, arm]


def canonical_trials():
    if _builders is None:
        raise RuntimeError("ALPHA-47 trial builders are available only inside the CUDA worker")
    return {label: partial(_builders.build, i) for i, label in enumerate(LABELS)}


def canonical_pack(root, panel, binding):
    view = calendar_view(panel, root / "review", binding["pack_sha256"], experiment="alpha47")
    witness = root / "calendar.parquet"
    if sha256_file(witness) != binding["calendar_sha256"]:
        raise ValueError("archive calendar witness digest mismatch")
    shutil.copyfile(witness, view.path / "intraday.parquet")
    view.manifest["schema"] = SCHEMA
    view.manifest["files"]["intraday.parquet"] = binding["calendar_sha256"]
    manifest = view.path / "manifest.json"
    write_json(manifest, view.manifest)
    pack = root / sha256_file(manifest)
    view.path.rename(pack)
    return pack


def canonical(root, panel, binding, builders):
    global _builders
    pack = canonical_pack(root, panel, binding)
    # The CLI's revision check must see the actual committed Git object in the isolated ZIP checkout.
    if root not in ROOT.parents:
        raise ValueError("canonical CLI must run from the isolated worker")
    subprocess.run(["git", "init", "--quiet", str(root)], check=True)
    source = subprocess.check_output(
        ["git", "-C", str(root), "hash-object", "-t", "commit", "-w", str(root / "source.commit")], text=True
    ).strip()
    if source != binding["source_commit"]:
        raise ValueError("source commit witness mismatch")
    (root / ".git" / "HEAD").write_text(source + "\n", encoding="ascii")
    strategy = root / "strategy.py"
    strategy.write_text(STRATEGY, encoding="ascii")
    weights, mask = builders.paths[np.ones(len(panel.dates) - WARMUP, dtype=bool).tobytes()]
    expected = root / "expected.npz"
    np.savez(expected, weights=weights[:, PRIMARY_INDEX], rebalance_mask=mask[:, PRIMARY_INDEX])
    _builders = builders
    try:
        with patch.object(
            sys,
            "argv",
            [
                "bayn-playground",
                "evaluate",
                "--defer-unquoted",
                "--pack",
                str(pack),
                "--strategy",
                str(strategy),
                "--weights",
                str(expected),
                "--selected",
                PRIMARY,
                "--experiment-id",
                EXPERIMENT,
                "--hypothesis",
                HYPOTHESIS,
                "--phase-period",
                str(CADENCE),
                "--cpcv-test-groups",
                str(TEST_GROUPS),
                "--output",
                str(root / "canonical.json"),
                "--symbols",
                *STOCKS,
            ],
        ):
            cli.main()
    finally:
        _builders = None


def price_shock(panel, pivot):
    rng = np.random.default_rng(471)
    stocks, spy = panel.stocks.copy(), panel.spy.copy()
    stocks[pivot:, :, [0, 1, 2, 3, 5]] *= rng.uniform(0.65, 1.35, (*stocks[pivot:].shape[:2], 1))
    spy[pivot:, [0, 1, 2, 3, 5]] *= rng.uniform(0.75, 1.25, (len(spy) - pivot, 1))
    return replace(panel, stocks=stocks, spy=spy)


def prefix(reference, changed, pivot):
    before = reference.days < pivot
    after = (reference.days >= pivot) & (reference.days < reference.sessions)
    changed_weights = (reference.weights.view(torch.int32) != changed.weights.view(torch.int32)).any(dim=-1)
    changed_masks = reference.requests != changed.requests
    effect = changed_masks | (changed_weights & (reference.requests | changed.requests))
    by_phase = (effect & after[..., None]).any(dim=0)
    return {
        "bitwise_prefix": not bool((changed_weights[before] | changed_masks[before]).any()),
        "paths_changed": int(by_phase.sum()),
        "price_only_changed": int(by_phase[:, [i for i in range(len(LABELS)) if i not in XBRL_ARMS]].sum()),
    }


def bootstrap(net, pooled, baseline, sessions):
    """Synchronized stationary blocks for 12 pooled and 120 native paths at both fees."""
    if not net.is_cuda or net.shape != (CADENCE, len(LABELS), len(FOLD_COSTS), len(sessions)):
        raise ValueError("ALPHA-47 bootstrap requires the complete NVIDIA CUDA family")
    paired = paired_growth(torch.cat((pooled, net.flatten(0, 1))), baseline)
    n = len(sessions)
    start = np.r_[0, np.flatnonzero(np.diff(sessions) != 1) + 1]
    end = np.r_[start[1:], n]
    left, width, starts = (
        torch.as_tensor(x, device=net.device)
        for x in (np.repeat(start, end - start), np.repeat(end - start, end - start), start)
    )
    position = torch.arange(n, device=net.device)
    rng = torch.Generator(device=net.device).manual_seed(BOOTSTRAP_SEED)
    numeric = paired.flatten(1).float()
    samples = []
    for low in range(0, BOOTSTRAP_DRAWS, 256):
        size = (min(BOOTSTRAP_DRAWS - low, 256), n)
        jumps = torch.rand(size, device=net.device, generator=rng) < 1 / BLOCK_LENGTH
        jumps[:, starts] = True
        anchor = torch.where(jumps, position, 0).cummax(dim=1).values
        source = torch.randint(n, size, device=net.device, generator=rng).gather(1, anchor)
        base = left[source]
        index = base + (source - base + position - anchor) % width[source]
        counts = numeric.new_zeros(size).scatter_add_(1, index, numeric.new_ones(size))
        samples.append((counts @ numeric / n).reshape(size[0], *paired.shape[1:]))
    means = torch.cat(samples).double()
    observed = paired.mean(dim=0)
    deviation = means.std(dim=0, correction=1)
    if not (deviation.isfinite() & (deviation > 0)).all():
        raise ValueError("degenerate ALPHA-47 bootstrap differential")
    centered = means - observed
    t = observed / deviation
    recenter = torch.where(t < -math.sqrt(2 * math.log(math.log(n))), observed, 0.0)
    studentized = (centered + recenter) / deviation

    def tail(null, stat):
        hits = (null.amax(dim=-1).clamp_min(0) >= stat.amax(dim=-1).clamp_min(0)).sum(dim=0)
        return ((hits + 1).double() / (BOOTSTRAP_DRAWS + 1)).tolist()

    return {
        "draws": BOOTSTRAP_DRAWS,
        "mean_block": BLOCK_LENGTH,
        "seed": BOOTSTRAP_SEED,
        "sessions": n,
        "costs": FOLD_COSTS,
        "pooled_and_native_family_sizes": [len(LABELS), len(LABELS) * CADENCE],
        "phase_pooled_arms": {
            "white_rc_p": tail(centered[..., : len(LABELS)], observed[..., : len(LABELS)]),
            "hansen_spa_p": tail(studentized[..., : len(LABELS)], t[..., : len(LABELS)]),
        },
        "all_native_phases": {
            "white_rc_p": tail(centered[..., len(LABELS) :], observed[..., len(LABELS) :]),
            "hansen_spa_p": tail(studentized[..., len(LABELS) :], t[..., len(LABELS) :]),
        },
    }


def score(panel, builders, device):
    from bayn_research.kernels.opening_batch import replay_cuda

    tape = OpeningReplay(panel.dates[WARMUP:], panel.stocks[WARMUP:])
    replay = opening_inputs(tape, device)
    baseline = torch.as_tensor(panel.baseline[WARMUP:], device=device)
    n = len(baseline)
    pivot = filing_pivot(len(panel.dates))
    experts = Experts(panel, device)
    stressed = Experts(price_shock(panel, pivot), device)
    quality, filing_quality, price_quality = (
        experts.quality(panel.quality),
        experts.quality(panel.shocked_quality),
        stressed.quality(panel.quality),
    )
    splits = generate_cpcv_splits(n, GROUPS, TEST_GROUPS, PURGE, EMBARGO)
    rows, arrays = [], {}
    for split in (None, *splits):
        fit = np.ones(n, dtype=bool)
        if split is not None:
            fit.fill(False)
            fit[split.train_indices] = True
        price, tau, fitting = experts.fit(fit)
        targets, phase_zero = experts.plan(*blend(price, quality, tau), canonical=True)
        builders.paths[fit.tobytes()] = phase_zero
        if split is None:
            checkpoint = {name: x.detach().cpu().numpy() for name, x in experts.book.model.named_parameters()}
        stressed_price, stressed_tau, _ = stressed.fit(fit)
        changed, _ = stressed.plan(*blend(stressed_price, price_quality, stressed_tau))
        filings, _ = experts.plan(*blend(price, filing_quality, tau))
        causal = {
            "prices": prefix(targets, changed, pivot - WARMUP),
            "filings": prefix(targets, filings, pivot + 2 - WARMUP),
        }

        weights, mask = targets.replay_targets()
        costs = COSTS if split is None else FOLD_COSTS
        net, turnover, borrow, stale = replay_cuda(weights, mask, *replay, costs)
        del weights, mask
        net, turnover, borrow, stale = (x.unflatten(0, (CADENCE, len(LABELS))) for x in (net, turnover, borrow, stale))
        pooled = net.mean(dim=0)
        evidence = {"fitting": fitting, "constraints": targets.audit, "causality": causal}
        if split is None:
            fees = [COSTS.index(bp) for bp in FOLD_COSTS]
            parity = [
                replay_match(
                    tape,
                    (phase_zero[0][:, i], phase_zero[1][:, i]),
                    (net[0, i], turnover[0, i], borrow[0, i]),
                    stale[0, i],
                )
                for i in range(len(LABELS))
            ]
            full = evidence | {
                "replay_parity_max": {key: max(row[key] for row in parity) for key in parity[0]},
                "phase_pooled_annual_traded_notional_5bp": (
                    turnover[:, :, COSTS.index(5)].mean(dim=(0, 2)) * 252
                ).tolist(),
                "phase_pooled_annual_borrow_5bp": (borrow[:, :, COSTS.index(5)].mean(dim=(0, 2)) * 252).tolist(),
                "bootstrap": bootstrap(net[:, :, fees], pooled[:, fees], baseline, np.arange(n)),
            }
            arrays.update(
                phase_zero=net[0].cpu().numpy(),
                phase_pooled=pooled.cpu().numpy(),
                daily_turnover=turnover[:, :, COSTS.index(0)].mean(dim=0).cpu().numpy(),
                phase_sharpe=sharpe(net).cpu().numpy(),
                phase_fills=(turnover > 0).sum(dim=-1).cpu().numpy(),
                phase_pooled_full_sharpe=sharpe(pooled).cpu().numpy(),
            )
        else:
            train, test = split.train_indices, split.test_indices
            for kind, indices in (("train", train), ("test", test)):
                arrays.setdefault(f"native_{kind}_sharpe", []).append(sharpe(net[..., indices]).cpu().numpy())
                fills = ((turnover[..., indices] > 0).sum(dim=-1)).cpu().numpy()
                arrays.setdefault(f"native_{kind}_fills", []).append(fills)
                arrays.setdefault(f"pooled_{kind}_sharpe", []).append(sharpe(pooled[..., indices]).T.cpu().numpy())
            rows.append(
                evidence
                | {
                    "split": split.split_id,
                    "test_groups": split.test_groups,
                    "bootstrap": bootstrap(net[..., test], pooled[..., test], baseline[test], test),
                }
            )
        point = "full review" if split is None else f"split {split.split_id + 1}/{len(splits)}"
        print(f"ALPHA-47 {point}: scored {len(LABELS)} arms x {CADENCE} native phases", flush=True)
    return {key: np.asarray(value) for key, value in arrays.items()}, checkpoint, full | {"folds": rows}


def native_cpcv(arrays):
    complete = all(np.isfinite(arrays[f"native_{kind}_sharpe"]).all() for kind in ("train", "test")) and all(
        (arrays[f"native_{kind}_fills"] > 0).all() for kind in ("train", "test")
    )
    result = {}
    for c, bp in enumerate(FOLD_COSTS):
        train, test = (arrays[f"pooled_{kind}_sharpe"][:, c] for kind in ("train", "test"))
        finite = np.isfinite(train).all() and np.isfinite(test).all()
        full = arrays["phase_pooled_full_sharpe"][:, COSTS.index(bp)] / math.sqrt(252)
        dispersion = float(full.std(ddof=1)) if np.isfinite(full).all() else 0.0
        dsr, hurdle = deflated_sharpe_ratio(
            arrays["phase_pooled"][PRIMARY_INDEX, COSTS.index(bp)], len(LABELS), dispersion
        )
        result[str(bp)] = {
            "pbo": compute_pbo(train, test, LABELS).pbo if finite else None,
            "dsr": dsr,
            "dsr_benchmark_daily_sharpe": hurdle,
            "positive_test_fraction": float((test[:, PRIMARY_INDEX] > 0).mean()),
        }
    return bool(complete), result


def run(root: Path, binding: dict):
    if not torch.cuda.is_available() or not torch.version.cuda or torch.version.hip:
        raise RuntimeError("ALPHA-47 requires NVIDIA CUDA; no CPU or ROCm fallback")
    torch.use_deterministic_algorithms(True)
    torch.backends.cuda.matmul.allow_tf32 = False
    if json.loads((root / "preregistration.json").read_bytes()) != registration():
        raise ValueError("ALPHA-47 worker preregistration mismatch")
    compile(STRATEGY, "strategy.py", "exec")
    panel = load_panel(root / "panel.npz", binding["panel_sha256"])
    started = time.monotonic()
    device = torch.device("cuda:0")
    name = torch.cuda.get_device_name(device)
    builders = Builders(panel, device)
    print(f"ALPHA-47 on {name}: admitted {len(panel.dates)} development sessions", flush=True)
    arrays, checkpoint, study = score(panel, builders, device)
    print("ALPHA-47 running bayn-playground evaluate --defer-unquoted", flush=True)
    canonical(root, panel, binding, builders)
    canonical_path = root / "canonical.json"
    receipt = json.loads(canonical_path.read_bytes())
    receipt.update(
        compute_target=f"google-colab-cuda: {name}",
        eligible_to_request_sealed=False,
        source_archive_manifest_sha256=binding["pack_sha256"],
    )
    for bp, path in zip(COSTS, arrays["phase_zero"][PRIMARY_INDEX], strict=True):
        for key, actual in performance(path, 252).items():
            other = receipt["cost_surface"][str(bp)][key]
            if actual != other and (actual is None or other is None or not math.isclose(actual, other, abs_tol=1e-11)):
                raise ValueError(f"CUDA and canonical phase-zero replay disagree at {bp} bp: {key}")
    write_json(canonical_path, receipt)

    control = LABELS.index(CONTROL)
    control_sharpe = {str(bp): float(arrays["phase_sharpe"][0, control, COSTS.index(bp)]) for bp in CONTROL_SHARPE}
    complete, cpcv = native_cpcv(arrays)
    torch.cuda.synchronize()
    np.savez_compressed(root / "phases.npz", dates=panel.dates[WARMUP:], arms=LABELS, costs=COSTS, **arrays)
    np.savez_compressed(root / "checkpoint.npz", **checkpoint)
    write_json(
        root / "gpu.json",
        study
        | {
            "schema": STUDY_SCHEMA,
            "binding": binding,
            "device": name,
            "capability": torch.cuda.get_device_capability(0),
            "cuda": torch.version.cuda,
            "torch": str(torch.__version__),
            "workload_seconds": round(time.monotonic() - started, 3),
            "canonical_sha256": sha256_file(canonical_path),
            "review": [str(panel.dates[WARMUP]), str(panel.dates[-1])],
            "price_and_filing_shock_pivot": str(panel.dates[filing_pivot(len(panel.dates))]),
            "arms": LABELS,
            "phases": list(range(CADENCE)),
            "primary": PRIMARY,
            "seeds": SEEDS,
            "complete_folds": complete,
            "phase_pooled_cpcv": cpcv,
            "control_phase_zero_sharpe": control_sharpe,
            "control_reproduced": all(
                abs(control_sharpe[str(bp)] - expected) <= CONTROL_TOLERANCE for bp, expected in CONTROL_SHARPE.items()
            ),
            "crypto_observations": 0,
            "sealed_looks": 0,
            "authority_state": "OBSERVE",
        },
    )
