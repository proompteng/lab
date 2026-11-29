"""CUDA filing encoders and point-in-time five-seed expanding forecasts for ALPHA-39."""

from __future__ import annotations

import hashlib
from collections import defaultdict
from dataclasses import dataclass
from functools import partial

import numpy as np
import torch
from torch import nn
from torch.nn import functional as F

from bayn_research.data.alpha39 import SECTIONS, Document, effective_session, graph_window
from bayn_research.models import sec_nlp_lazy_prices as sec

MODERNBERT = ("answerdotai/ModernBERT-base", "8949b909ec900327062f0ebf497f51aef5e6f0c8")
FINBERT = (sec.FINBERT_MODEL, sec.FINBERT_REVISION)
ENCODERS = (MODERNBERT, FINBERT)
BATCH, TOKENS = 32, 512
SEEDS = (39, 173, 1969, 8917, 15401)
WARMUP = 252
REFIT = 126
HORIZON = 21
PURGE = 20
NLP_WIDTH = 7
HEADS, WIDTH = 4, 8
EPOCHS = 12
# Fixed risk cluster descriptions, not fitted on (or selected using) development returns.
DISTRESS = (
    "Insufficient cash for debt service or ongoing operations. We may default or seek bankruptcy protection.",
    "Loss of key customers and persistent declines in demand may impair earnings and create operating losses.",
    "Concentrated suppliers and production interruptions can cause a prolonged material shortage.",
    "Substantial adverse litigation, sanctions, or regulatory action may require large unexpected payments.",
)


@dataclass(frozen=True)
class Encoding:
    vectors: torch.Tensor  # filing, section, embedding coordinate; missing sections are NaN
    sentiment: torch.Tensor  # filing, section, (positive minus negative probability, Shannon entropy)
    anchors: torch.Tensor
    metadata: dict


def require_cuda() -> torch.device:
    if not torch.cuda.is_available() or not torch.cuda.is_bf16_supported(including_emulation=False):
        raise RuntimeError("ALPHA-39 requires native CUDA BF16; there is no CPU or FP16 fallback")
    torch.use_deterministic_algorithms(True)
    torch.backends.cuda.matmul.allow_tf32 = False
    torch.set_num_threads(2)
    return torch.device("cuda:0")


@torch.inference_mode()
def _encode_section_rows(texts, tokenizer, model, device, *, sentiment=False):
    ids = tokenizer(texts, add_special_tokens=False, truncation=False, return_attention_mask=False)["input_ids"]
    if tokenizer.cls_token_id is None or tokenizer.sep_token_id is None:
        raise ValueError("expected registered encoder boundary tokens")
    limit = TOKENS - 2
    lengths = [len(seq) for seq in ids]
    if min(lengths) < 1:
        raise ValueError("all retained filing sections must tokenize")
    chunks = [(i, seq[start : start + limit]) for i, seq in enumerate(ids) for start in range(0, len(seq), limit)]
    outputs = []
    for begin in range(0, len(chunks), BATCH):
        sequences = [[tokenizer.cls_token_id, *row, tokenizer.sep_token_id] for _, row in chunks[begin : begin + BATCH]]
        # Fixed input shape keeps examples bitwise independent of later filings and last-batch length.
        sequences += [sequences[0]] * (BATCH - len(sequences))
        batch = tokenizer.pad({"input_ids": sequences}, padding="max_length", max_length=TOKENS, return_tensors="pt")
        token, mask = (batch[name].to(device) for name in ("input_ids", "attention_mask"))
        output = model(input_ids=token, attention_mask=mask)
        if sentiment:
            prob = output.logits.float().softmax(dim=-1)
            label = {x.lower(): int(i) for i, x in model.config.id2label.items()}
            if set(label) != {"positive", "negative", "neutral"}:
                raise ValueError("unexpected FinBERT sentiment label map")
            values = torch.stack(
                (
                    (prob[:, label["positive"]] - prob[:, label["negative"]]),
                    -(prob * prob.clamp_min(1e-12).log()).sum(dim=-1),
                ),
                dim=-1,
            )
        else:
            hidden = output.last_hidden_state.float()
            x = torch.arange(TOKENS, device=device)[None, :]
            content = (x > 0) & (x < mask.sum(-1, keepdim=True) - 1)
            values = (hidden * content.unsqueeze(-1)).sum(dim=1) / content.sum(dim=1, keepdim=True)
        outputs.append(values[: min(len(chunks) - begin, BATCH)])
    weights = torch.tensor([len(seq) for _, seq in chunks], dtype=torch.float32, device=device)
    counts = torch.tensor([(length + limit - 1) // limit for length in lengths], device=device)
    pooled = torch.segment_reduce(torch.cat(outputs) * weights[:, None], "sum", lengths=counts)
    vectors = pooled / torch.tensor(lengths, dtype=torch.float32, device=device)[:, None]
    if not torch.isfinite(vectors).all().item():
        raise ValueError("nonfinite text encodings")
    return vectors, len(chunks), sum(lengths)


def encode(docs: tuple[Document, ...], device: torch.device) -> Encoding:
    from transformers import AutoModel, AutoModelForSequenceClassification, AutoTokenizer

    if device.type != "cuda":
        raise ValueError("transformer inference must run on CUDA")
    refs = [
        (i, s, doc.sections[key]) for i, doc in enumerate(docs) for s, key in enumerate(SECTIONS) if key in doc.sections
    ]
    ix, sx, texts = zip(*refs, strict=True)
    metadata = {}
    mapped = []
    anchors = None
    for (name, revision), build, sentiment in zip(
        ENCODERS, (AutoModel, AutoModelForSequenceClassification), (False, True), strict=True
    ):
        tokenizer = AutoTokenizer.from_pretrained(name, revision=revision, trust_remote_code=False)
        # The pinned FinBERT revision predates safetensors. The library requires a modern Torch to load it.
        model = (
            build.from_pretrained(
                name, revision=revision, dtype=torch.bfloat16, attn_implementation="sdpa", trust_remote_code=False
            )
            .to(device)
            .eval()
        )
        values, chunks, tokens = _encode_section_rows(
            list(texts) if sentiment else [*texts, *DISTRESS], tokenizer, model, device, sentiment=sentiment
        )
        out = torch.full((len(docs), len(SECTIONS), values.shape[-1]), torch.nan, device=device)
        out[list(ix), list(sx)] = values[: len(refs)]
        mapped.append(out)
        if not sentiment:
            anchors = F.normalize(values[len(refs) :], dim=-1)
        metadata[name] = {
            "revision": revision,
            "dtype": str(next(model.parameters()).dtype),
            "chunks": chunks,
            "tokens": tokens,
            "retained_sections": len(refs),
        }
        del model
    return Encoding(*mapped, anchors, metadata)


def _nanmean(tensor: torch.Tensor, dims: int) -> torch.Tensor:
    # Represent missing sections as NaN until both current and comparison sections exist.
    return torch.nanmean(tensor, dim=dims)


def _cross_section(values: torch.Tensor) -> torch.Tensor:
    good = torch.isfinite(values)
    filled = torch.where(good, values, 0)
    count = good.sum(dim=1, keepdim=True).clamp_min(1)
    centered = torch.where(good, filled - filled.sum(dim=1, keepdim=True) / count, 0)
    scale = (centered.square().sum(dim=1, keepdim=True) / count).sqrt().clamp_min(1e-6)
    return (centered / scale).clamp(-4, 4)


def _section_deltas(encoded: Encoding, index: torch.Tensor) -> torch.Tensor:
    current, prior = encoded.vectors, encoded.vectors[index.clamp_min(0)]
    # Annual Business is used for the graph, not as a substitute for paired risk/MD&A.
    comparable = torch.isfinite(current[..., 0]) & torch.isfinite(prior[..., 0]) & (index[:, None] >= 0)
    comparable[:, SECTIONS.index("business")] = False
    distance = 1 - F.cosine_similarity(current, prior, dim=-1)
    change = encoded.sentiment - encoded.sentiment[index.clamp_min(0)]
    values = torch.cat((distance.unsqueeze(-1), change), dim=-1)
    return _nanmean(torch.where(comparable[..., None], values, torch.nan), 1)


def _indices(dates, symbols, docs):
    columns = {s: i for i, s in enumerate(symbols)}
    grouped = defaultdict(list)
    for i, doc in enumerate(docs):
        grouped[doc.filing.symbol].append(i)
    latest = np.full((len(dates), len(symbols)), -1, dtype=np.int64)
    annual = latest.copy()
    qoq, yoy = (np.full(len(docs), -1, dtype=np.int64) for _ in range(2))
    for sym, rows in grouped.items():
        asset = columns[sym]
        admitted = {}
        for i in rows:
            doc = docs[i]
            start = effective_session(dates, doc.filing)
            if start < len(dates):
                for mode, filing in sec.comparison_filings(doc.filing, tuple(admitted)).items():
                    (qoq if mode == "qoq" else yoy)[i] = admitted[filing]
                expiry = np.datetime64(doc.filing.filed) + np.timedelta64(183, "D")
                stop = int(np.searchsorted(dates, str(expiry), side="right"))
                if start < stop:
                    latest[start:, asset] = -1
                    latest[start:stop, asset] = i
                admitted[doc.filing] = i
            if doc.filing.form == "10-K" and bool(doc.sections.keys() & {"business", "mda"}):
                a, b = graph_window(dates, doc)
                if a < b:
                    annual[a:b, asset] = i
    return latest, annual, yoy, qoq


def _graphs(annual, commercial, docs, encoded, sector, symbols):
    n = len(symbols)
    device = encoded.vectors.device
    company = {s: i for i, s in enumerate(symbols)}
    references = torch.zeros((len(docs), n), dtype=torch.bool, device=device)
    rows, peers = (
        zip(*[(i, company[s]) for i, d in enumerate(docs) for s in d.links], strict=True)
        if any(d.links for d in docs)
        else ((), ())
    )
    if rows:
        references[list(rows), list(peers)] = True
    vectors = F.normalize(
        _nanmean(encoded.vectors[:, [SECTIONS.index("mda"), SECTIONS.index("business")]], 1), dim=-1
    ).nan_to_num(0.0)
    sector_prior = (sector[:, None] == sector).float() * 0.10
    eye = torch.eye(n, dtype=torch.bool, device=device)
    graphs = []
    for vintage, mention in zip(annual.split(32), commercial.split(32), strict=True):
        selected = vintage.clamp_min(0)
        x = vectors[selected] * (vintage >= 0).unsqueeze(-1)
        cosine = (x @ x.transpose(-1, -2)).clamp_min(0).masked_fill(eye, 0)
        top = cosine.argsort(dim=-1, descending=True, stable=True)[..., : min(8, n)]
        peer = torch.zeros_like(cosine).scatter(-1, top, cosine.gather(-1, top))
        link = references[mention.clamp_min(0)] & (mention >= 0).unsqueeze(-1)
        economic = (link | link.transpose(-1, -2)).float() * 0.80
        graphs.append(torch.maximum(peer, peer.transpose(-1, -2)) + economic + sector_prior + eye)
    return torch.cat(graphs)


@dataclass(frozen=True)
class Features:
    text_available: torch.Tensor
    fusion_available: torch.Tensor
    values: torch.Tensor
    graph: torch.Tensor
    active_docs: torch.Tensor
    sector: torch.Tensor


def assemble(dates, symbols, sectors, docs: tuple[Document, ...], quality, encoded: Encoding) -> Features:
    device = encoded.vectors.device
    day, annual, yoy, qoq = (torch.as_tensor(a, device=device) for a in _indices(dates, symbols, docs))
    risk = encoded.vectors[:, SECTIONS.index("risk")]
    tail = (F.normalize(risk, dim=-1) @ encoded.anchors.T).amax(dim=-1, keepdim=True)
    deltas = torch.cat((_section_deltas(encoded, yoy), _section_deltas(encoded, qoq), tail), dim=-1)
    nlp = deltas[day.clamp_min(0)].masked_fill((day < 0).unsqueeze(-1), torch.nan)
    text_available = torch.isfinite(nlp[..., [0, 3]]).any(dim=-1)
    quality = torch.as_tensor(quality, device=device, dtype=torch.float32)
    fusion_available = text_available & (torch.isfinite(quality).sum(dim=-1) >= 2)
    raw = torch.cat((nlp, quality), dim=-1)
    values = torch.cat((_cross_section(raw), torch.isfinite(raw).float()), dim=-1)
    sector = torch.as_tensor(np.unique(sectors, return_inverse=True)[1], device=device)
    return Features(
        text_available, fusion_available, values, _graphs(annual, day, docs, encoded, sector, symbols), day, sector
    )


class Attention(nn.Module):
    def __init__(self, columns: int):
        super().__init__()
        self.linear = nn.Linear(columns, HEADS * WIDTH, bias=False)
        self.incoming = nn.Parameter(torch.empty(HEADS, WIDTH))
        self.outgoing = nn.Parameter(torch.empty(HEADS, WIDTH))
        nn.init.xavier_uniform_(self.incoming)
        nn.init.xavier_uniform_(self.outgoing)

    def forward(self, x, prior):
        x = self.linear(x).unflatten(-1, (HEADS, WIDTH)).transpose(-3, -2)
        left = (x * self.incoming[:, None]).sum(dim=-1)
        right = (x * self.outgoing[:, None]).sum(dim=-1)
        logits = F.leaky_relu(left.unsqueeze(-1) + right.unsqueeze(-2), 0.2) + prior.unsqueeze(1)
        return (logits.softmax(-1) @ x).transpose(-3, -2).flatten(-2)


class GAT(nn.Module):
    def __init__(self, columns: int):
        super().__init__()
        self.first = Attention(columns)
        self.second = Attention(HEADS * WIDTH)
        self.readout = nn.Linear(HEADS * WIDTH + columns, 1)

    def forward(self, x, prior):
        message = F.elu(self.first(x, prior))
        message = F.dropout(message, p=0.10, training=self.training)
        value = F.elu(self.second(message, prior))
        return self.readout(torch.cat((x, value), dim=-1)).squeeze(-1)


def label_panel(bars: np.ndarray, sector: torch.Tensor):
    """Sector-relative next-open labels, available only after all 21 holding sessions."""
    opens = torch.as_tensor(bars[..., 0], device=sector.device, dtype=torch.float32)
    outcome = (opens[HORIZON + 1 :] / opens[1:-HORIZON]).log()
    quoted = torch.isfinite(opens[1:]).unfold(0, HORIZON + 1, 1).all(dim=-1)
    outcome = outcome.masked_fill(~quoted, torch.nan)
    group = F.one_hot(sector).float()
    good = torch.isfinite(outcome)
    clean = outcome.nan_to_num(0.0)
    group_mean = ((clean @ group) / (good.float() @ group).clamp_min(1)) @ group.T
    demeaned = torch.where(good, (clean - group_mean).clamp(-0.35, 0.35) * 10, torch.nan)
    return F.pad(demeaned, (0, 0, 0, HORIZON + 1), value=torch.nan)


def mature_dates(train_mask: np.ndarray, cut: int) -> np.ndarray:
    rows = np.arange(0, max(0, cut - HORIZON - 1 - PURGE), HORIZON)
    if not len(rows):
        return rows
    good = np.lib.stride_tricks.sliding_window_view(train_mask, HORIZON + 2).all(axis=-1)
    return rows[good[rows]]


# A forecast cache miss can reach training from an inference-only caller.
@torch.enable_grad()
def fit_gat(x, graphs, target, mask, seed: int) -> GAT:
    # Device RNG is explicit. A different fold/seed cannot consume the next fit's random stream.
    with torch.random.fork_rng(devices=[x.device.index or 0] if x.is_cuda else []):
        torch.manual_seed(seed)
        with torch.device(x.device):
            model = GAT(x.shape[-1])
        optimizer = torch.optim.AdamW(model.parameters(), lr=0.004, weight_decay=0.02, fused=x.is_cuda)
        gen = torch.Generator(device=x.device).manual_seed(seed)
        for _ in range(EPOCHS):
            for keep in torch.randperm(len(x), generator=gen, device=x.device).split(8):
                optimizer.zero_grad(set_to_none=True)
                estimate = model(x[keep], graphs[keep])
                loss = (F.smooth_l1_loss(estimate, target[keep], reduction="none") * mask[keep]).sum()
                (loss / mask[keep].sum().clamp_min(1)).backward()
                nn.utils.clip_grad_norm_(model.parameters(), 1.0)
                optimizer.step()
        return model.eval()


def _ridge(x, target, valid, seed):
    design = x.flatten(0, 1).to(torch.float64)
    rand = torch.Generator(device=x.device).manual_seed(seed)
    weights = (torch.rand(len(x), generator=rand, device=x.device) * 1.5 + 0.25)[:, None] * valid
    weighted = design * weights.reshape(-1, 1)
    matrix = design.T @ weighted + 10 * torch.eye(design.shape[-1], device=x.device, dtype=design.dtype)
    return torch.linalg.solve(matrix, weighted.T @ target.flatten().to(design.dtype)).to(x.dtype)


class Forecaster:
    def __init__(self, features: Features):
        self.x = features.values
        self.text = self.x[..., [*range(NLP_WIDTH), *range(10, 10 + NLP_WIDTH)]]
        self.prior = features.graph.log()
        self.availability = (features.text_available, features.fusion_available, features.fusion_available)
        self.sector = features.sector
        self.cache = {}

    def _fit(self, labels, indices, model: int):
        cols = self.text if model == 0 else self.x
        target = labels[indices]
        clean = target.nan_to_num(0.0)
        mask = self.availability[model][indices] & torch.isfinite(target)
        # Reuse only fits with the identical mature dates and bitwise identical outcome panel.
        key = (model, indices.tobytes(), clean.cpu().numpy().tobytes(), mask.cpu().numpy().tobytes())
        if key not in self.cache:
            fitter = (
                partial(fit_gat, cols[indices], self.prior[indices], clean, mask)
                if model == 2
                else partial(_ridge, cols[indices], clean, mask)
            )
            self.cache[key] = tuple(fitter(seed) for seed in SEEDS)
        return self.cache[key]

    def predict(self, bars, train: np.ndarray, model: int):
        cols = self.text if model == 0 else self.x
        labels = label_panel(bars, self.sector)
        output = torch.full(cols.shape[:2], torch.nan, device=cols.device)
        checkpoints = {}
        live_models = ()
        for cut in range(WARMUP, len(cols), REFIT):
            indices = mature_dates(train, cut)
            if len(indices) < 4:
                continue
            live_models = self._fit(labels, indices, model)
            end = min(cut + REFIT, len(cols))
            with torch.inference_mode():
                if model == 2:
                    ensemble = torch.stack(
                        [
                            torch.cat(
                                [
                                    m(cols[p : min(p + 16, end)], self.prior[p : min(p + 16, end)])
                                    for p in range(cut, end, 16)
                                ]
                            )
                            for m in live_models
                        ]
                    )
                    # Adjacent predictions never enter another date's reduction.
                    estimate = ensemble.mean(0)
                    states = (v for m in live_models for v in m.state_dict().values())
                else:
                    estimate = (cols[cut:end] @ torch.stack(live_models).T).mean(-1)
                    states = iter(live_models)
                output[cut:end] = estimate.masked_fill(~self.availability[model][cut:end], torch.nan)
            digest = hashlib.sha256()
            for state in states:
                digest.update(state.detach().cpu().numpy().tobytes())
            checkpoints[cut] = digest.hexdigest()
        return output, checkpoints, live_models
