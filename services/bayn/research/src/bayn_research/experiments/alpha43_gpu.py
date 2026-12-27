"""Run the registered CUDA family and independent canonical opening replay on Colab."""

from __future__ import annotations

import argparse
import math
import time
from dataclasses import replace
from pathlib import Path
from unittest.mock import patch

import numpy as np
import torch
from torch.nn.attention import SDPBackend, sdpa_kernel

from bayn_research.data.alpha28 import file_sha
from bayn_research.data.alpha39 import CANONICAL_DEV_CUTOFF, SECTIONS, Document, coverage, effective_session
from bayn_research.data.alpha43 import Inputs, load
from bayn_research.experiments.alpha39_gpu import SHOCK_TEXT, json_file, tensor_bits
from bayn_research.experiments.alpha43_protocol import (
    COSTS,
    EMBARGO,
    ENCODER_PRECISIONS,
    EVAL_START,
    EXPERIMENT,
    HYPOTHESIS,
    PRIMARY,
    PURGE,
    TRIALS,
)
from bayn_research.kernels.alpha39_ops import bootstrap
from bayn_research.kernels.opening_batch import replay_cuda
from bayn_research.models.alpha39_sec_gat import (
    DISTRESS,
    ENCODERS,
    Encoding,
    _encode_section_rows,
    encode,
    require_cuda,
)
from bayn_research.models.alpha43_ensemble import Study, filing_features
from bayn_research.playground import evaluate as canonical
from bayn_research.playground.dev_pack import DevPack
from bayn_research.validation.cpcv import generate_cpcv_splits
from bayn_research.validation.portfolio import OpeningReplay


def _torch(value, device):
    return torch.as_tensor(value, device=device)


def _cuda_device(precision: str) -> torch.device:
    if precision == "bfloat16":
        return require_cuda()
    if (
        precision != "float32"
        or not torch.cuda.is_available()
        or "T4" not in torch.cuda.get_device_name()
        or torch.cuda.is_bf16_supported(including_emulation=False)
    ):
        raise RuntimeError("Float32 filing inference is registered only for a live CUDA T4 without native BF16")
    torch.use_deterministic_algorithms(True)
    torch.set_float32_matmul_precision("highest")
    torch.backends.cuda.matmul.allow_tf32 = False
    torch.set_num_threads(2)
    return torch.device("cuda:0")


def _encode_t4(docs: tuple[Document, ...], device: torch.device) -> Encoding:
    from transformers import AutoModel, AutoModelForSequenceClassification, AutoTokenizer

    refs = [
        (i, s, doc.sections[key]) for i, doc in enumerate(docs) for s, key in enumerate(SECTIONS) if key in doc.sections
    ]
    ix, sx, texts = zip(*refs, strict=True)
    mapped = []
    metadata = {}
    anchors = None
    for (name, revision), build in zip(ENCODERS, (AutoModel, AutoModelForSequenceClassification), strict=True):
        sentiment = build is AutoModelForSequenceClassification
        tokenizer = AutoTokenizer.from_pretrained(name, revision=revision, trust_remote_code=False)
        model = (
            build.from_pretrained(
                name, revision=revision, dtype=torch.float32, attn_implementation="sdpa", trust_remote_code=False
            )
            .to(device)
            .eval()
        )
        # Keep attention in CUDA float32 as well as model weights and dense matmuls.
        with sdpa_kernel(SDPBackend.MATH):
            values, chunks, tokens = _encode_section_rows(
                list(texts) if sentiment else [*texts, *DISTRESS], tokenizer, model, device, sentiment=sentiment
            )
        out = torch.full((len(docs), len(SECTIONS), values.shape[-1]), torch.nan, device=device)
        out[list(ix), list(sx)] = values[: len(refs)]
        mapped.append(out)
        if not sentiment:
            anchors = torch.nn.functional.normalize(values[len(refs) :], dim=-1)
        metadata[name] = {
            "revision": revision,
            "dtype": str(next(model.parameters()).dtype),
            "chunks": chunks,
            "tokens": tokens,
            "retained_sections": len(refs),
        }
        del model
    return Encoding(*mapped, anchors, metadata)


def _nlp(inputs: Inputs, device: torch.device, precision: str) -> tuple[torch.Tensor, torch.Tensor, int, dict]:
    panel = inputs.panel
    start = time.monotonic()
    encode_docs = encode if precision == "bfloat16" else _encode_t4
    encoded = encode_docs(panel.docs, device)
    if {entry["dtype"] for entry in encoded.metadata.values()} != {f"torch.{precision}"}:
        raise ValueError("filing model dtype differs from the registered CUDA precision")
    pivot_id = next(
        i
        for i, doc in enumerate(panel.docs)
        if doc.filing.symbol == "AAPL"
        and doc.filing.filed >= "2020-01-01"
        and doc.filing.form == "10-K"
        and {"mda", "risk"} <= doc.sections.keys()
    )
    doc = panel.docs[pivot_id]
    changed = replace(doc, sections={**doc.sections, "mda": SHOCK_TEXT, "risk": SHOCK_TEXT})
    issuer_ids = [i for i, d in enumerate(panel.docs) if d.filing.symbol == doc.filing.symbol]
    audit_docs = tuple(changed if i == pivot_id else panel.docs[i] for i in issuer_ids)
    audit = encode_docs(audit_docs, device)
    pivot = effective_session(panel.dates, doc.filing) + 1
    earlier = [j for j, d in enumerate(audit_docs) if effective_session(panel.dates, d.filing) + 1 < pivot]
    original = [issuer_ids[j] for j in earlier]
    if not earlier or not (
        tensor_bits(encoded.vectors[original], audit.vectors[earlier])
        and tensor_bits(encoded.sentiment[original], audit.sentiment[earlier])
    ):
        raise ValueError(f"future issuer text changed earlier {precision} encodings")
    before = filing_features(panel.dates, panel.symbols, panel.docs, encoded)
    ix = issuer_ids.index(pivot_id)
    v, s = encoded.vectors.clone(), encoded.sentiment.clone()
    v[pivot_id], s[pivot_id] = audit.vectors[ix], audit.sentiment[ix]
    after = filing_features(panel.dates, panel.symbols, panel.docs, Encoding(v, s, encoded.anchors, {}))
    if not tensor_bits(before[:pivot], after[:pivot]) or tensor_bits(before[pivot:], after[pivot:]):
        raise ValueError("filing shock did not change the mature features or leaked backward")
    return (
        before,
        after,
        pivot,
        {
            "models": encoded.metadata,
            "encoder_precision": precision,
            "elapsed_seconds": time.monotonic() - start,
            "unchanged_issuer_filings": len(earlier),
            "first_shocked_session": str(panel.dates[pivot]),
            "bitwise_prefix": True,
            **coverage(panel.docs, set(panel.symbols.tolist())),
        },
    )


def _sharpe(returns):
    return math.sqrt(252) * returns.mean(-1) / returns.std(-1, correction=1)


def _family_paths(study: Study, tape, dates, base):
    cache = {}
    full = np.ones(len(dates), dtype=bool)
    folds = generate_cpcv_splits(len(dates), k_test_groups=3, purge_sessions=PURGE, embargo_sessions=EMBARGO)
    train_masks = [np.isin(np.arange(len(dates)), fold.train_indices) for fold in folds]
    trials = []
    phased, original, traded = [], [], []
    fold_stats = []
    for arm in TRIALS:
        started = time.monotonic()
        paths = study.paths(arm, full, arm.cadence)
        net, turnover, borrow, stale = replay_cuda(paths.weights, paths.reviews, *tape, COSTS)
        phase = net.mean(0)
        active = (turnover > 1e-12).any(-1).all(-1)
        trials.append(
            {
                "arm": arm.name,
                "cost_bps": list(COSTS),
                "offset_0_sharpe": _sharpe(net[0]).tolist(),
                "phase_average_sharpe": _sharpe(phase).tolist(),
                "offsets": arm.cadence,
                "active_offsets": int(active.sum()),
                "offset_0_annual_vol_5bp": float(net[0, COSTS.index(5)].std(correction=1) * math.sqrt(252)),
                "offset_0_annual_traded_notional_5bp": float(turnover[0, COSTS.index(5)].mean() * 252),
                "offset_0_annual_short_borrow_drag_5bp": float(borrow[0, COSTS.index(5)].mean() * 252),
                "stale_holding_sessions": int(stale[0, COSTS.index(5)]),
                "forecast_risk": paths.risk,
                "all_offsets_sharpe_5bp": _sharpe(net[:, COSTS.index(5)]).tolist(),
            }
        )
        if not bool(active.all().item()):
            raise ValueError(f"missing executable phase for {arm.name}")
        phased.append(phase)
        original.append(net[0])
        traded.append(turnover[0, COSTS.index(0)])

        def retain(fit, weight, mask, arm=arm):
            review = mask.cpu().numpy()
            cache[arm, fit.tobytes()] = weight[mask].cpu().numpy(), review

        retain(full, paths.weights[0], paths.reviews[0])
        del paths
        fold_paths = [study.paths(arm, fit, 1) for fit in train_masks]
        aim = torch.cat([p.weights for p in fold_paths])
        reviews = torch.cat([p.reviews for p in fold_paths])
        for fit, weight, mask in zip(train_masks, aim, reviews, strict=True):
            retain(fit, weight, mask)
        splits, trades, *_ = replay_cuda(aim, reviews, *tape, (5, 10))
        rows = []
        for part, f in enumerate(folds):
            train, test = f.train_indices, f.test_indices
            n_train, n_test = ((trades[part, :, idx] > 1e-12).sum(-1) for idx in (train, test))
            rows.append(torch.stack((_sharpe(splits[part, :, train]), _sharpe(splits[part, :, test]), n_train, n_test)))
        fold_stats.append(torch.stack(rows))
        print(
            f"{arm.name}: {arm.cadence} offsets and {len(folds)} CPCV splits in {time.monotonic() - started:.1f}s",
            flush=True,
        )

    values = torch.stack(fold_stats)  # arm, split, (train SR, test SR, train orders, test orders), cost
    if not torch.isfinite(values).all().item() or (values[:, :, 2:] == 0).any().item():
        raise ValueError("at least one registered CUDA arm/fold lacks finite Sharpe or noncash trades")
    # Use the canonical tie-breaker on arm ID for equal train Sharpes.
    order = sorted(range(len(TRIALS)), key=lambda i: TRIALS[i].name)
    train = values[order, :, 0]
    test = values[order, :, 1]
    choice = train.argmax(0, keepdim=True)
    selected = test.gather(0, choice)
    rank = ((test < selected).sum(0) + 0.5 * ((test == selected).sum(0) + 1)) / (len(TRIALS) + 1)
    pbo = (rank < 0.5).to(dtype=torch.float64).mean(0)
    original = torch.stack(original)
    phased = torch.stack(phased)
    paired = (0.75 * base[None, None] + 0.25 * phased).log1p() - base[None, None].log1p()
    return (
        cache,
        original,
        torch.stack(traded),
        {
            "trials": trials,
            "cpcv": {
                "complete_folds": True,
                "folds": len(folds),
                "fee_bps": [5, 10],
                "pbo": pbo.tolist(),
                "train_sharpe": values[:, :, 0].tolist(),
                "test_sharpe": values[:, :, 1].tolist(),
                "min_train_trade_sessions": int(values[:, :, 2].amin()),
                "min_test_trade_sessions": int(values[:, :, 3].amin()),
            },
            "bootstrap": bootstrap(paired),
        },
    )


def _canonical(inputs, filing, factory, cache, selected, commit, digest, gpu):
    panel = inputs.panel
    dates = panel.dates[EVAL_START:]
    bars = panel.bars[EVAL_START:]
    names = tuple(panel.symbols.tolist())
    fits = np.ones(len(dates), dtype=bool)

    def builder(arm):
        def build(calendar, symbols, market, train):
            if not np.array_equal(calendar, dates) or symbols != names:
                raise ValueError("canonical calendar or universe differs from the preregistration")
            if np.array_equal(market, bars, equal_nan=True):
                aims, review = cache[arm, train.tobytes()]
                daily = np.zeros_like(bars[..., 0])
                daily[review] = aims
                rows = np.maximum.accumulate(np.where(review, np.arange(len(review)), 0))
                return daily[rows], review
            perturbed = np.concatenate((panel.bars[:EVAL_START], market))
            paths = factory(perturbed, filing).paths(arm, train, 1)
            return paths.weights[0].cpu().numpy(), paths.reviews[0].cpu().numpy()

        return build

    pack = DevPack(Path("study.zip"), digest, {"kind": "archive", "max_date": CANONICAL_DEV_CUTOFF})

    def daily(supplied):
        if supplied != pack:
            raise ValueError("canonical input not bound to the registered pack")
        return {
            "equity_dates": dates,
            "equity_symbols": panel.symbols,
            "equity_bars": bars,
            "baseline": panel.baseline[EVAL_START:],
        }

    start = time.monotonic()
    with patch.object(canonical, "load_daily", daily):
        result = canonical.evaluate(
            pack,
            {arm.name: builder(arm) for arm in TRIALS},
            selected=PRIMARY.name,
            experiment_id=EXPERIMENT,
            hypothesis=HYPOTHESIS,
            git_commit=commit,
            strategy_sha256=file_sha(Path(__file__)),
            phase_period=PRIMARY.step,
            cpcv_test_groups=3,
            defer_unquoted=True,
        )
    for i, fee in enumerate((5, 10)):
        assert result["cpcv"][str(fee)]["complete_folds"], result["cpcv"][str(fee)]
        if abs(result["cpcv"][str(fee)]["pbo"] - gpu["cpcv"]["pbo"][i]) > 1e-12:
            raise ValueError("canonical and CUDA fold rankings disagree")
        np.testing.assert_allclose(
            result["cpcv"][str(fee)]["selected_test_sharpe"],
            np.asarray(gpu["cpcv"]["test_sharpe"])[TRIALS.index(PRIMARY), :, i],
            atol=2e-9,
            rtol=2e-8,
        )
    if not result["dev_gates"]["causality"]:
        raise ValueError("canonical causal price/fold prefix check failed")
    w, m = builder(PRIMARY)(dates, names, bars, fits)
    verify = OpeningReplay(dates, bars).run(
        w, COSTS, annual_borrow=0.005, long_only=None, rebalance_mask=m, defer_unquoted=True
    )
    np.testing.assert_allclose(verify.returns, selected, atol=2e-12, rtol=1e-9)
    result["alpha43"] = {
        "canonical_elapsed_seconds": time.monotonic() - start,
        "first_evaluated_session": str(dates[0]),
        "warmup_sessions": EVAL_START,
        "device": gpu["device"],
        "encoder_precision": gpu["encoder_precision"],
        "sealed_looks": 0,
        "checkpoint_sha256": gpu["checkpoint_sha256"],
        "full_offset_cuda_stress_in_gpu_receipt": True,
    }
    return result


def run(args):
    device = _cuda_device(args.encoder_precision)
    start = time.monotonic()
    inputs = load(Path("study.zip"), args.study_sha256, Path("alpha43.npz"), args.supplement_sha256)
    panel = inputs.panel
    filing, altered_filing, pivot, encoder = _nlp(inputs, device, args.encoder_precision)
    json_file(Path("encoding.json"), encoder)
    print(f"Encoded {encoder['filings']} filings with CUDA {args.encoder_precision}", flush=True)

    membership = _torch((panel.sectors[:, None] == np.unique(panel.sectors)[None]).astype(np.float64), device)
    spy, accounting = (_torch(value, device) for value in (inputs.spy_close, inputs.accounting))
    if membership.shape[1] != 11:
        raise ValueError("ALPHA-43 expects all 11 registered GICS sectors")

    def factory(prices, text, benchmark=spy, facts=accounting):
        return Study(_torch(prices, device), benchmark, membership, facts, text)

    study = factory(panel.bars, filing)
    dates, bars = (a[EVAL_START:] for a in (panel.dates, panel.bars))
    tape = OpeningReplay(dates, bars)
    tensors = tuple(_torch(a, device) for a in (tape.overnight, tape.intraday, tape.quoted, tape.days))
    base = _torch(panel.baseline[EVAL_START:].mean(-1), device)
    cache, original, traded, gpu = _family_paths(study, tensors, dates, base)

    altered = accounting.clone()
    altered[pivot:] *= -2
    spy_shock = spy.clone()
    spy_shock[pivot:] *= 1.3
    check = factory(panel.bars, altered_filing, spy_shock, altered)
    fits = np.ones(len(dates), dtype=bool)
    n = pivot - EVAL_START
    for arm in TRIALS:
        a = study.paths(arm, fits, 1)
        b = check.paths(arm, fits, 1)
        if not tensor_bits(a.weights[:, :n], b.weights[:, :n]) or not tensor_bits(a.reviews[:, :n], b.reviews[:, :n]):
            raise ValueError(f"future market, accounting or filing shock leaked into {arm.name}")
    del check
    print("All 12 arms passed the future SPY, XBRL and filing prefix rebuild", flush=True)

    review_targets, review = cache[PRIMARY, fits.tobytes()]
    returns = original.cpu().numpy()
    chosen = returns[TRIALS.index(PRIMARY)]
    np.savez_compressed(
        "checkpoint.npz",
        dates=dates,
        ids=np.asarray([arm.name for arm in TRIALS]),
        review=review,
        targets=review_targets,
        primary_costs=chosen,
        family_0bp=returns[:, COSTS.index(0)],
        daily_turnover=traded.cpu().numpy(),
    )
    with np.load("checkpoint.npz", allow_pickle=False) as data:
        if data["targets"].tobytes() != review_targets.tobytes() or data["review"].tobytes() != review.tobytes():
            raise ValueError("checkpoint round trip changed scheduled targets")
    gpu.update(
        {
            "experiment_id": EXPERIMENT,
            "commit": args.commit,
            "device": torch.cuda.get_device_name(device),
            "encoder_precision": args.encoder_precision,
            "torch": str(torch.__version__),
            "cuda": torch.version.cuda,
            "gpu_peak_allocated_bytes": torch.cuda.max_memory_allocated(device),
            "study_sha256": args.study_sha256,
            "supplement_sha256": args.supplement_sha256,
            "checkpoint_sha256": file_sha(Path("checkpoint.npz")),
            "encoding_sha256": file_sha(Path("encoding.json")),
            "sealed_looks": 0,
            "crypto_assets": 0,
            "warmup_sessions": EVAL_START,
            "first_evaluated_session": str(dates[0]),
            "last_evaluated_session": str(dates[-1]),
            "bitwise_filing_accounting_spy_prefix_for_all_arms": True,
            "elapsed_seconds": time.monotonic() - start,
        }
    )
    json_file(Path("gpu.json"), gpu)
    print("Starting independent canonical replays with RTX quote deferral", flush=True)
    json_file(
        Path("canonical.json"), _canonical(inputs, filing, factory, cache, chosen, args.commit, args.pack_sha256, gpu)
    )
    print("Canonical replay and CUDA parity succeeded", flush=True)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    for opt in ("commit", "study_sha256", "supplement_sha256", "pack_sha256"):
        parser.add_argument(opt)
    parser.add_argument("encoder_precision", choices=ENCODER_PRECISIONS)
    run(parser.parse_args())
