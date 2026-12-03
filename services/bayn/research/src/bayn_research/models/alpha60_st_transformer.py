"""ALPHA-60 temporal and factor-graph attention, with an exact next-open risk book."""

import math
from copy import copy

import torch
from torch import Tensor, nn
from torch.nn import functional as F

from bayn_research.experiments.alpha60_protocol import (
    DROP_PATH,
    DROPOUT,
    ETFS,
    FACTORS,
    HEADS,
    HIDDEN,
    LAYERS,
    MODELS,
    NEUTRALITY_TOL,
    PRICE_CHANNELS,
    STRIDE,
    WIDTH,
    WINDOW,
)
from bayn_research.models.alpha42_cuda import aim
from bayn_research.models.alpha55_beta_neutral import SectorCappedBetaNeutral


def positions():
    times = torch.arange(STRIDE - 1, WINDOW, STRIDE).float()[:, None]
    frequency = torch.exp(-math.log(10_000) * torch.arange(0, WIDTH, 2).float() / WIDTH)
    angles = times * frequency[None]
    return torch.stack((angles.sin(), angles.cos()), dim=-1).flatten(1)


class Attention(nn.Module):
    def __init__(self, *, graph: bool):
        super().__init__()
        self.qkv = nn.Linear(WIDTH, 3 * WIDTH)
        self.projection = nn.Linear(WIDTH, WIDTH)
        self.edges = nn.Parameter(torch.zeros(2, HEADS)) if graph else None

    def forward(self, x, *, latest=False, correlation=None, sectors=None, available=None):
        q, k, v = self.qkv(x).unflatten(-1, (3, HEADS, WIDTH // HEADS)).permute(2, 0, 3, 1, 4).unbind()
        dropout = DROPOUT if self.training else 0
        if self.edges is None:
            attn = F.scaled_dot_product_attention(q, k, v, dropout_p=dropout, is_causal=True)
        else:
            logits = (q @ k.mT).float() / math.sqrt(WIDTH // HEADS)
            logits = logits + self.edges[0, :, None, None] * sectors
            logits = logits + self.edges[1, :, None, None] * correlation[:, None]
            # All-missing rows must remain finite, and unavailable keys cannot influence live queries.
            logits = logits.masked_fill(~available[:, None, None, :], torch.finfo(logits.dtype).min)
            probability = F.dropout(logits.softmax(dim=-1).to(v.dtype), dropout, self.training)
            attn = probability @ v
        if latest:
            attn = attn[..., -1:, :]
        return self.projection(attn.transpose(1, 2).flatten(-2))


def feedforward():
    return nn.Sequential(
        nn.Linear(WIDTH, HIDDEN), nn.GELU(approximate="tanh"), nn.Dropout(DROPOUT), nn.Linear(HIDDEN, WIDTH)
    )


class TransformerUnit(nn.Module):
    def __init__(self, probability, *, graph):
        super().__init__()
        self.probability = probability
        self.attn_norm = nn.LayerNorm(WIDTH)
        self.attention = Attention(graph=graph)
        self.ff_norm = nn.LayerNorm(WIDTH)
        self.ff = feedforward()

    def residual(self, x, update):
        if self.training:
            keep = 1 - self.probability
            mask = torch.rand((x.shape[0], *((1,) * (x.ndim - 1))), device=x.device) < keep
            update = F.dropout(update, DROPOUT) * mask / keep
        return x + update

    def forward(self, x, *, latest=False, **graph):
        attended = self.attention(self.attn_norm(x), latest=latest, **graph)
        x = self.residual(x[..., -1:, :] if latest else x, attended)
        return self.residual(x, self.ff(self.ff_norm(x)))


class FactorBlock(nn.Module):
    def __init__(self, layer, *, temporal, graph, macro):
        super().__init__()
        probability = DROP_PATH * (layer + 1) / LAYERS
        self.latest = layer == LAYERS - 1
        self.temporal = TransformerUnit(probability, graph=False) if temporal else None
        self.graph = TransformerUnit(probability, graph=True) if graph else None
        self.film = (
            nn.Sequential(nn.Linear(WIDTH, WIDTH), nn.GELU(approximate="tanh"), nn.Linear(WIDTH, 2 * WIDTH))
            if macro
            else None
        )

    def forward(self, x, regime, graph):
        batch, stocks = x.shape[:2]
        if self.temporal is not None:
            # The last block has no later temporal reader. Keep the complete causal
            # attention, but project and feed forward only its consumed output token.
            x = self.temporal(x.flatten(0, 1), latest=self.latest).unflatten(0, (batch, stocks))
        close = x[..., -1, :]
        if self.graph is not None:
            close = self.graph(close, **graph)
        if self.film is not None:
            gamma, beta = self.film(regime).chunk(2, dim=-1)
            close = close * (1 + gamma[:, None].tanh()) + beta[:, None]
        if x.shape[-2] == 1:
            return close.unsqueeze(-2)
        # Graph and macro inputs are dated today; never inject them into historical tokens.
        return torch.cat((x[..., :-1, :], close.unsqueeze(-2)), dim=-2)


class MacroTokens(nn.Module):
    def __init__(self):
        super().__init__()
        self.names = nn.Parameter(torch.randn(len(ETFS), WIDTH) / math.sqrt(WIDTH))
        self.input = nn.Linear(3, WIDTH)
        self.context = nn.Linear(3, WIDTH)
        self.norm = nn.LayerNorm(WIDTH)
        self.readout = nn.Linear(WIDTH, 1)
        self.ff = feedforward()

    def forward(self, tokens, context, present):
        hidden = self.input(tokens)
        hidden = self.norm(hidden + self.names.to(hidden.dtype))
        logits = self.readout(hidden).squeeze(-1).float().masked_fill(~present, -1e9)
        pooled = (logits.softmax(dim=-1).to(hidden.dtype)[..., None] * hidden).sum(dim=1)
        pooled = pooled + self.context(context)
        return pooled + self.ff(pooled)


class FactorGraphTransformer(nn.Module):
    def __init__(self, structure="st_full"):
        super().__init__()
        if structure not in MODELS:
            raise ValueError(f"unknown ALPHA-60 structure: {structure}")
        self.temporal = structure != "graph_only"
        self.with_xbrl = structure != "st_no_xbrl"
        self.channels = len(PRICE_CHANNELS) + (len(FACTORS) if self.with_xbrl else 0)
        use_macro = structure != "st_no_macro"
        self.macro = MacroTokens() if use_macro else None
        self.input = nn.Linear(self.channels, WIDTH)
        self.register_buffer("positions", positions(), persistent=False)
        self.blocks = nn.ModuleList(
            FactorBlock(i, temporal=self.temporal, graph=structure != "temporal_only", macro=use_macro)
            for i in range(LAYERS)
        )
        self.output = nn.LayerNorm(WIDTH)
        self.alpha = nn.Linear(WIDTH, 1)
        self.logvar = nn.Linear(WIDTH, 1)

    def forward(self, stock, quoted, correlation, sectors, macro, context, macro_present, available):
        x = self.input(stock[..., : self.channels])
        if self.temporal:
            x = (x + self.positions.to(x.dtype)) * quoted[..., None]
        regime = self.macro(macro, context, macro_present) if self.macro is not None else None
        graph = {"correlation": correlation, "sectors": sectors, "available": available}
        for block in self.blocks:
            x = block(x, regime, graph)
        hidden = self.output(x[..., -1, :])
        alpha = self.alpha(hidden).squeeze(-1).float()
        logvar = self.logvar(hidden).squeeze(-1).float()
        return (alpha * torch.sigmoid(-logvar).sqrt()).masked_fill(~available, 0)


def extend_basis(basis: Tensor, available: Tensor, beta_macro: Tensor) -> Tensor:
    macro = torch.where(available, beta_macro.double(), 0.0).unsqueeze(-2)
    tolerance = torch.linalg.vector_norm(macro, dim=-1, keepdim=True) * (
        torch.finfo(macro.dtype).eps * available.shape[-1]
    )
    for _ in range(2):
        macro = macro - (macro @ basis.mT) @ basis
    norm = torch.linalg.vector_norm(macro, dim=-1, keepdim=True)
    row = torch.where(norm > tolerance, macro / norm.clamp_min(torch.finfo(macro.dtype).tiny), 0.0)
    return torch.cat((basis, row), dim=-2)


class MacroNeutralBook(SectorCappedBetaNeutral):
    def __init__(self, available, beta, beta_macro, history, diagonal, sectors):
        super().__init__(available, beta, history, diagonal, sectors)
        self.valid &= torch.where(available, beta_macro.isfinite(), True).all(dim=-1)
        self.macro_beta = torch.where(available & beta_macro.isfinite(), beta_macro.double(), 0.0)
        self.basis = extend_basis(self.basis, available, self.macro_beta)

    def rows(self, index):
        book = copy(self)
        for name in ("available", "valid", "beta", "macro_beta", "basis", "history", "diagonal", "counts"):
            setattr(book, name, getattr(self, name)[index])
        return book

    def audit(self, w):
        evidence = super().audit(w)
        macro_error = ((w * self.macro_beta[:, None]).sum(dim=-1)).abs().amax().item()
        if not 0 <= macro_error <= NEUTRALITY_TOL:
            raise ValueError(f"ALPHA-60 Macro V3 beta constraint breached: {macro_error}")
        return evidence | {"max_macro_beta_error": macro_error}


def training_size(raw, risk):
    """Use exact feasible weights forward; differentiate the underlying projected aim."""
    # AMP must not lower the precision of the three-constraint projection.
    raw = raw.double()
    smooth = aim(raw, risk.available, risk.basis, risk.history)
    exact = risk.size(raw)
    return exact + (smooth - smooth.detach())
