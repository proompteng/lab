"""Encode SEC filings, fit the equity policies, and score every registered CUDA path."""

from __future__ import annotations

import json
import math
import subprocess
import sys
import time
from dataclasses import replace
from functools import partial
from pathlib import Path

import numpy as np
import torch

from bayn_research.data import alpha39, alpha44
from bayn_research.data.alpha34_equities import STOCKS
from bayn_research.experiments.alpha39_gpu import SHOCK_TEXT
from bayn_research.experiments.alpha44_protocol import BOOTSTRAP_SEED, COSTS, GROUPS, TEST_GROUPS
from bayn_research.experiments.alpha44_worker import (
    bootstrap,
    canonical_cli,
    opening_inputs,
    paired_growth,
    replay_match,
    same_bits,
    sharpe,
    write_json,
)
from bayn_research.experiments.alpha49_protocol import PHASES
from bayn_research.experiments.alpha49_worker import fold_metrics, native_reviews, price_shock
from bayn_research.experiments.alpha51_protocol import (
    ARMS,
    CONVICTION,
    CUDA_SCHEMA,
    EXPERIMENT,
    HYPOTHESIS,
    LABELS,
    MIXES,
    PRIMARY,
    PRIMARY_INDEX,
    SEC_SHA256,
    SEC_SHOCKS,
    SHOCK_FROM,
    SHOCK_ISSUER,
    registration,
)
from bayn_research.models.alpha39_sec_gat import encode
from bayn_research.models.alpha42_features import CADENCE, EMBARGO, PURGE, SEEDS, WARMUP
from bayn_research.models.alpha42_features import COSTS as FOLD_COSTS
from bayn_research.models.alpha43_ensemble import filing_features
from bayn_research.models.alpha44_book import pillar
from bayn_research.models.alpha49_tranches import Experts, constraint_audit
from bayn_research.models.alpha51_book import targets
from bayn_research.playground.dev_pack import sha256_file
from bayn_research.validation.cpcv import compute_pbo, generate_cpcv_splits
from bayn_research.validation.portfolio import OpeningReplay, performance

STRATEGY = """\
from bayn_research.experiments.alpha51_worker import canonical_trials
TRIALS = canonical_trials()
"""
_builders = None


def sec_features(panel, device, precision):
    """Re-encode real 10-K and 10-Q text shocks, then rebuild the point-in-time feature panels."""
    if device.type != "cuda":
        raise ValueError("ALPHA-51 SEC inference requires CUDA")
    encoder = encode
    if precision == "float32":
        from bayn_research.experiments.alpha43_gpu import _encode_t4

        encoder = _encode_t4
    started = time.monotonic()
    encoded = encoder(panel.docs, device)
    if {row["dtype"] for row in encoded.metadata.values()} != {f"torch.{precision}"}:
        raise ValueError("SEC encoder precision differs from the admitted CUDA route")
    evaluation = filing_features(panel.dates, panel.symbols, panel.docs, encoded)[..., :4]
    issuer_ids = [i for i, doc in enumerate(panel.docs) if doc.filing.symbol == SHOCK_ISSUER]
    result, checks = {}, {}
    for form, key in SEC_SHOCKS.items():
        index = next(
            i
            for i in issuer_ids
            if panel.docs[i].filing.form == form
            and panel.docs[i].filing.filed >= SHOCK_FROM
            and {"mda", "risk"} <= panel.docs[i].sections.keys()
        )
        doc = panel.docs[index]
        perturbed = replace(doc, sections={**doc.sections, "mda": SHOCK_TEXT, "risk": SHOCK_TEXT})
        audit_docs = tuple(perturbed if i == index else panel.docs[i] for i in issuer_ids)
        audit = encoder(audit_docs, device)
        pivot = alpha39.effective_session(panel.dates, doc.filing) + 1
        prefix = [
            j for j, row in enumerate(audit_docs) if alpha39.effective_session(panel.dates, row.filing) + 1 < pivot
        ]
        earlier = [issuer_ids[j] for j in prefix]
        if not prefix or not (
            same_bits(encoded.vectors[earlier], audit.vectors[prefix])
            and same_bits(encoded.sentiment[earlier], audit.sentiment[prefix])
        ):
            raise ValueError(f"future {form} text changed earlier issuer encodings")
        vectors, sentiment = encoded.vectors.clone(), encoded.sentiment.clone()
        position = issuer_ids.index(index)
        vectors[index], sentiment[index] = audit.vectors[position], audit.sentiment[position]
        altered = replace(encoded, vectors=vectors, sentiment=sentiment)
        counterfactual = filing_features(panel.dates, panel.symbols, panel.docs, altered)[..., :4]
        if not same_bits(evaluation[:pivot], counterfactual[:pivot]) or same_bits(
            evaluation[pivot:], counterfactual[pivot:]
        ):
            raise ValueError(f"the {form} shock leaked or did not change any mature features")
        result[key] = (counterfactual, pivot - WARMUP)
        checks[form] = {
            "first_usable": str(panel.dates[pivot]),
            "unchanged_issuer_filings": len(prefix),
            "bitwise_encoder_and_feature_prefix": True,
        }
    torch.cuda.synchronize()
    return (
        evaluation,
        result,
        {
            **alpha39.coverage(panel.docs, set(STOCKS)),
            "fitted_parameters": 0,
            "precision": precision,
            "models": encoded.metadata,
            "text_shocks": checks,
            "seconds": round(time.monotonic() - started, 3),
        },
    )


def filing_pillar(components, risk):
    return pillar(components[WARMUP:].transpose(1, 2), risk.available, minimum=2)


class Builders:
    def __init__(self, panel, device, text):
        self.panel, self.device, self.text = panel, device, text
        self.cache = {}
        self.reference = None
        self.phase_zero = native_reviews(len(panel.dates) - WARMUP, device)[0].cpu().numpy()

    def build(self, index, dates, symbols, bars, fit):
        if symbols != STOCKS or not np.array_equal(dates, self.panel.dates[WARMUP:]):
            raise ValueError("canonical review does not match the ALPHA-51 calendar and roster")
        if self.reference is None:
            if self.panel.stocks[WARMUP:].tobytes() != bars.tobytes():
                raise ValueError("canonical bars differ from the admitted ALPHA-51 panel")
            self.reference = bars
        if bars is self.reference:
            daily = self.cache[fit.tobytes()]
        else:
            altered = replace(self.panel, stocks=np.concatenate((self.panel.stocks[:WARMUP], bars)))
            experts = Experts(altered, self.device)
            price, _ = experts.price(fit)
            nlp = filing_pillar(self.text, experts.risk)
            daily = targets(price, experts.quality(altered.quality), nlp, experts.risk)[0].cpu().numpy()
        return daily[:, index], self.phase_zero


def canonical_trials():
    if _builders is None:
        raise RuntimeError("canonical ALPHA-51 builders require the initialized CUDA worker")
    return {label: partial(_builders.build, i) for i, label in enumerate(LABELS)}


def prefix(reference, altered, pivot, unexposed=()):
    differences = (reference[pivot:] != altered[pivot:]).any(dim=-1)
    reviews = native_reviews(len(reference), reference.device)[:, pivot:]
    changes = (differences.T[:, None] & reviews).any(dim=-1)
    return {
        "bitwise_prefix": same_bits(reference[:pivot], altered[:pivot]),
        "native_paths_changed": int(changes.sum().item()),
        "unexposed_arms_unchanged": not unexposed or same_bits(reference[:, unexposed], altered[:, unexposed]),
    }


def bootstrap_family(net, pooled, baseline, indices):
    return bootstrap(
        paired_growth(torch.cat((pooled, net.flatten(0, 1))), baseline),
        indices,
        seed=BOOTSTRAP_SEED,
        primary=PRIMARY_INDEX,
        families={"phase_pooled_arms": slice(0, len(ARMS)), "all_native_phases": slice(len(ARMS), None)},
    )


def score(panel, builders, device, changed_text):
    from bayn_research.kernels.opening_batch import replay_cuda

    dates = panel.dates[WARMUP:]
    tape = OpeningReplay(dates, panel.stocks[WARMUP:])
    replay = opening_inputs(tape, device)
    baseline = torch.as_tensor(panel.baseline[WARMUP:], device=device)
    original = Experts(panel, device)
    pivot = alpha44.filing_pivot(len(panel.dates), warmup=WARMUP)
    alternate = Experts(price_shock(panel, pivot), device)
    quality = original.quality(panel.quality)
    text = filing_pillar(builders.text, original.risk)
    changed_quality = alternate.quality(panel.quality)
    alternate_text = filing_pillar(builders.text, alternate.risk)
    shocks = {
        "future_original_filings": (original.quality(panel.shocked_quality), text, pivot - WARMUP + 2, 2),
        **{
            key: (quality, filing_pillar(features, original.risk), day, 3)
            for key, (features, day) in changed_text.items()
        },
    }
    schedules = native_reviews(len(dates), device).repeat(len(ARMS), 1)
    fee_indices = [COSTS.index(bp) for bp in FOLD_COSTS]
    splits = generate_cpcv_splits(len(dates), GROUPS, TEST_GROUPS, PURGE, EMBARGO)
    arrays, folds, train, test = {}, [], [], []
    for split in (None, *splits):
        fit = np.full(len(dates), split is None, dtype=bool)
        if split is not None:
            fit[split.train_indices] = True
        price, fitting = original.price(fit)
        daily, threshold, names = targets(price, quality, text, original.risk)
        builders.cache[fit.tobytes()] = daily.cpu().numpy()
        if split is None:
            checkpoint = {name: p.detach().cpu().numpy() for name, p in original.bank.model.named_parameters()}
        alt_price, _ = alternate.price(fit)
        altered = targets(alt_price, changed_quality, alternate_text, alternate.risk)[0]
        causality = {"future_prices_and_spy": prefix(daily, altered, pivot - WARMUP)}
        for key, (xbrl, nlp, day, column) in shocks.items():
            unexposed = [i for i, (mix, _) in enumerate(ARMS) if MIXES[mix][column] == 0]
            causality[key] = prefix(daily, targets(price, xbrl, nlp, original.risk)[0], day, unexposed)
        if not all(
            item["bitwise_prefix"] and item["native_paths_changed"] > 0 and item["unexposed_arms_unchanged"]
            for item in causality.values()
        ):
            raise ValueError(f"ALPHA-51 counterfactual causality did not bind: {causality}")
        audit = {
            "fitting": fitting,
            "constraints": constraint_audit(daily, original.risk),
            "causality": causality,
            "threshold_fallback_days": (threshold < threshold.new_tensor([CONVICTION[c][0][0] for _, c in ARMS]))
            .sum(dim=0)
            .tolist(),
            "mean_input_conviction_names": names.double().mean(dim=0).tolist(),
        }
        paths = daily.movedim(1, 0).repeat_interleave(CADENCE, 0)
        net, turn, borrow, stale = replay_cuda(paths, schedules, *replay, COSTS if split is None else FOLD_COSTS)
        del paths
        net, turn, borrow, stale = (v.unflatten(0, (len(ARMS), CADENCE)) for v in (net, turn, borrow, stale))
        pooled = net.mean(dim=1)
        if split is None:
            parity = [
                replay_match(
                    tape,
                    (builders.cache[fit.tobytes()][:, i], builders.phase_zero),
                    (net[i, 0], turn[i, 0], borrow[i, 0]),
                    stale[i, 0],
                )
                for i in range(len(ARMS))
            ]
            full = audit | {
                "replay_parity_max": {key: max(p[key] for p in parity) for key in parity[0]},
                "bootstrap": bootstrap_family(
                    net[:, :, fee_indices], pooled[:, fee_indices], baseline, np.arange(len(dates))
                ),
            }
            arrays.update(
                family=net[:, 0].cpu().numpy(),
                phase_pooled_family=pooled.cpu().numpy(),
                phase_full_sharpe=sharpe(net).cpu().numpy(),
                phase_full_fills=(turn > 0).sum(dim=-1).cpu().numpy(),
                phase_full_turnover=(252 * turn.mean(dim=-1)).cpu().numpy(),
                daily_turnover=turn[:, :, COSTS.index(0)].mean(dim=1).cpu().numpy(),
            )
        else:
            ix = split.test_indices
            fold_bootstrap = bootstrap_family(net[..., ix], pooled[..., ix], baseline[ix], ix)
            folds.append(audit | fold_metrics(net, turn, split, arrays) | {"bootstrap": fold_bootstrap})
            train.append(sharpe(pooled[..., split.train_indices]).T.cpu().numpy())
            test.append(sharpe(pooled[..., ix]).T.cpu().numpy())
        where = "full review" if split is None else f"fold {split.split_id + 1}/{len(splits)}"
        print(f"{EXPERIMENT} {where}: scored {len(ARMS)} arms x {CADENCE} native phases", flush=True)
    train, test = np.stack(train), np.stack(test)
    arrays["phase_pooled_train_sharpe"], arrays["phase_pooled_test_sharpe"] = train, test
    pbo = {
        str(bp): compute_pbo(train[:, i], test[:, i], LABELS).pbo
        if np.isfinite(train[:, i]).all() and np.isfinite(test[:, i]).all()
        else None
        for i, bp in enumerate(FOLD_COSTS)
    }
    return (
        arrays,
        checkpoint,
        full
        | {
            "phases": PHASES,
            "review": [str(dates[0]), str(dates[-1])],
            "warmup": [str(panel.dates[0]), str(panel.dates[WARMUP - 1])],
            "causal_pivot": str(panel.dates[pivot]),
            "folds": folds,
            "complete_folds": all(row["complete"] for row in folds),
            "phase_pooled_pbo": pbo,
        },
    )


def check_canonical(paths, receipt):
    for series, costs, surface in (
        (paths["family"][PRIMARY_INDEX], COSTS, receipt["cost_surface"]),
        (
            paths["phase_pooled_family"][PRIMARY_INDEX, [COSTS.index(bp) for bp in FOLD_COSTS]],
            FOLD_COSTS,
            receipt["stress"]["phase_average"]["cost_surface"],
        ),
    ):
        for bp, path in zip(costs, series, strict=True):
            for key, value in performance(path, 252).items():
                reference = surface[str(bp)][key]
                if value != reference and (
                    value is None
                    or reference is None
                    or not math.isclose(value, reference, rel_tol=1e-9, abs_tol=1e-11)
                ):
                    raise ValueError(f"CUDA and canonical next-open replay disagree at {bp} bp: {key}")


def run(root: Path, binding: dict):
    global _builders
    if not torch.cuda.is_available() or not torch.version.cuda or torch.version.hip:
        raise RuntimeError("ALPHA-51 requires NVIDIA CUDA; no CPU or ROCm fallback")
    torch.use_deterministic_algorithms(True)
    torch.set_float32_matmul_precision("highest")
    torch.backends.cuda.matmul.allow_tf32 = False
    torch.backends.cudnn.allow_tf32 = False
    torch.set_num_threads(2)
    device = torch.device("cuda:0")
    precision = "bfloat16" if torch.cuda.is_bf16_supported(including_emulation=False) else "float32"
    if (
        json.loads((root / "preregistration.json").read_bytes()) != registration()
        or binding["sec_sha256"] != SEC_SHA256
    ):
        raise ValueError("ALPHA-51 worker preregistration mismatch")
    panel = alpha44.load_panel(root / "panel.npz", binding["panel_sha256"], warmup=WARMUP)
    filings = alpha39.read_pack(root / "study.zip", SEC_SHA256)
    if tuple(filings.symbols) != STOCKS or not np.array_equal(filings.dates, panel.dates):
        raise ValueError("SEC filing corpus does not align with the registered equity panel")
    started = time.monotonic()
    print(
        f"{EXPERIMENT} on {torch.cuda.get_device_name(0)}: encoding {len(filings.docs)} filings in {precision}",
        flush=True,
    )
    deps = root / "deps"
    subprocess.run(
        [
            sys.executable,
            "-m",
            "pip",
            "install",
            "-q",
            "--target",
            str(deps),
            "--no-deps",
            "transformers==4.57.3",
            "tokenizers==0.22.1",
            "huggingface-hub==0.36.0",
        ],
        check=True,
    )
    sys.path.insert(0, str(deps))
    try:
        nlp, shocks, encoding = sec_features(filings, device, precision)
    finally:
        sys.path.remove(str(deps))
    print(f"{EXPERIMENT} finished filing inference and two text shocks in {encoding['seconds']}s", flush=True)
    _builders = Builders(panel, device, nlp)
    try:
        arrays, checkpoint, study = score(panel, _builders, device, shocks)
        print(f"{EXPERIMENT} running unchanged bayn-playground evaluate --defer-unquoted", flush=True)
        canonical_cli(
            root,
            panel,
            binding,
            warmup=WARMUP,
            strategy_source=STRATEGY,
            selected=PRIMARY,
            experiment=EXPERIMENT,
            hypothesis=HYPOTHESIS,
            cadence=CADENCE,
        )
    finally:
        _builders = None
    canonical_path = root / "canonical.json"
    receipt = json.loads(canonical_path.read_bytes())
    check_canonical(arrays, receipt)
    receipt.update(
        compute_target=f"google-colab-cuda: {torch.cuda.get_device_name(0)}",
        eligible_to_request_sealed=False,
        source_archive_manifest_sha256=binding["pack_sha256"],
    )
    write_json(canonical_path, receipt)
    torch.cuda.synchronize()
    np.savez_compressed(root / "phases.npz", dates=panel.dates[WARMUP:], arms=LABELS, costs=COSTS, **arrays)
    np.savez_compressed(root / "checkpoint.npz", **checkpoint)
    write_json(
        root / "gpu.json",
        study
        | {
            "schema": CUDA_SCHEMA,
            "binding": binding,
            "device": torch.cuda.get_device_name(0),
            "capability": torch.cuda.get_device_capability(0),
            "vram_bytes": torch.cuda.get_device_properties(0).total_memory,
            "cuda": torch.version.cuda,
            "torch": torch.__version__,
            "encoding": encoding,
            "workload_seconds": round(time.monotonic() - started, 3),
            "canonical_sha256": sha256_file(canonical_path),
            "arms": LABELS,
            "primary": PRIMARY,
            "seeds": SEEDS,
            "crypto_observations": 0,
            "sealed_looks": 0,
            "authority_state": "OBSERVE",
        },
    )
