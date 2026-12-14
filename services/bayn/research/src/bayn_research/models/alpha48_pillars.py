"""Unfitted XBRL quality and frozen-encoder SEC displacement aims for ALPHA-48."""

import time
from dataclasses import replace

import numpy as np
import torch

from bayn_research.data.alpha39 import SECTIONS, coverage, effective_session
from bayn_research.experiments.alpha39_gpu import SHOCK_TEXT, tensor_bits
from bayn_research.experiments.alpha48_protocol import SEC_REFRESH
from bayn_research.models.alpha39_sec_gat import _indices, _section_deltas, encode
from bayn_research.models.alpha42_cuda import aim
from bayn_research.models.alpha42_features import WARMUP
from bayn_research.models.alpha44_book import pillar


def fundamental_score(factors, eligible):
    return pillar(factors.transpose(1, 2), eligible, 2)


def sec_score(dates, symbols, docs, encoding):
    _, _, yoy, qoq = _indices(dates, symbols, docs)
    vectors = encoding.vectors.clone()
    vectors[:, SECTIONS.index("body")] = torch.nan
    section_pairs = replace(encoding, vectors=vectors)
    device = vectors.device
    deltas = [_section_deltas(section_pairs, torch.as_tensor(index, device=device))[:, :2] for index in (yoy, qoq)]
    # Lazy Prices: larger displacement is bearish; improving FinBERT tone is bullish.
    signals = torch.cat(deltas, dim=-1) * vectors.new_tensor((-1, 1, -1, 1))
    rows = WARMUP + np.arange(len(dates) - WARMUP) // SEC_REFRESH * SEC_REFRESH
    scores, covered = [], []
    # Track each form separately so an intervening 10-Q cannot erase the 10-K pillar.
    for form in ("10-K", "10-Q"):
        ids = np.array([i for i, doc in enumerate(docs) if doc.filing.form == form])
        latest, _, _, _ = _indices(dates, symbols, tuple(docs[i] for i in ids))
        # The first session strictly after filing/acceptance must fully elapse.
        local = latest[rows - 1]
        valid = torch.as_tensor(local >= 0, device=device)
        current = torch.as_tensor(ids[local.clip(min=0)], device=device)
        scores.append(signals[current].masked_fill(~valid[..., None], torch.nan))
        covered.append(valid)
    return pillar(torch.cat(scores, dim=-1).transpose(1, 2), covered[0] | covered[1], 1)


def constrained(signal, score):
    review = slice(WARMUP, None)
    score = score.nan_to_num(0.0).to(dtype=signal.diag.dtype) / signal.diag[review]
    return aim(score[:, None], signal.available[review], signal.basis[review], signal.history[review]).squeeze(1)


def encode_and_shock(panel, device, precision):
    if device.type != "cuda" or precision not in {"float32", "bfloat16"}:
        raise ValueError("ALPHA-48 filing encoders require NVIDIA CUDA BF16 or FP32")
    from bayn_research.experiments.alpha43_gpu import _encode_t4

    start = time.monotonic()
    # ALPHA-43's T4 encoder uses CUDA FP32 math attention; this implementation works on every admitted tier.
    encoder = _encode_t4 if precision == "float32" else encode
    encoded = encoder(panel.docs, device)
    if {model["dtype"] for model in encoded.metadata.values()} != {f"torch.{precision}"}:
        raise ValueError("unexpected CUDA encoder precision")
    index = next(
        i
        for i, doc in enumerate(panel.docs)
        if doc.filing.symbol == "AAPL"
        and doc.filing.form == "10-K"
        and doc.filing.filed >= "2020-01-01"
        and {"risk", "mda"} <= doc.sections.keys()
    )
    doc = panel.docs[index]
    changed = replace(doc, sections={**doc.sections, "risk": SHOCK_TEXT, "mda": SHOCK_TEXT})
    issuer = [i for i, d in enumerate(panel.docs) if d.filing.symbol == doc.filing.symbol]
    altered = tuple(changed if i == index else panel.docs[i] for i in issuer)
    audit = encoder(altered, device)
    release = effective_session(panel.dates, doc.filing) + 1
    prior = [i for i, d in enumerate(altered) if effective_session(panel.dates, d.filing) + 1 < release]
    original = [issuer[i] for i in prior]
    shocked_i = issuer.index(index)
    if not prior or not (
        tensor_bits(encoded.vectors[original], audit.vectors[prior])
        and tensor_bits(encoded.sentiment[original], audit.sentiment[prior])
        and not tensor_bits(encoded.vectors[index], audit.vectors[shocked_i])
    ):
        raise ValueError("earlier SEC vectors changed, or the future text shock did not change its vector")
    base = sec_score(panel.dates, panel.symbols, panel.docs, encoded)
    vectors, sentiment = encoded.vectors.clone(), encoded.sentiment.clone()
    vectors[index], sentiment[index] = audit.vectors[shocked_i], audit.sentiment[shocked_i]
    docs = (*panel.docs[:index], changed, *panel.docs[index + 1 :])
    shocked = sec_score(panel.dates, panel.symbols, docs, replace(encoded, vectors=vectors, sentiment=sentiment))
    pivot = release - WARMUP
    if not tensor_bits(base[:pivot], shocked[:pivot]) or tensor_bits(base[pivot:], shocked[pivot:]):
        raise ValueError("the admitted SEC shock leaked into prior scores or produced no score change")
    return (
        base,
        shocked,
        pivot,
        {
            "precision": precision,
            "elapsed_seconds": time.monotonic() - start,
            "models": encoded.metadata,
            "prior_embeddings_bitwise_equal": len(prior),
            "shock_first_usable": str(panel.dates[release]),
            **coverage(panel.docs, set(panel.symbols.tolist())),
        },
    )
