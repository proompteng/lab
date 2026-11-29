"""Three fixed-capacity cross-sectional scorers with identical inputs."""

import torch
from torch import nn
from torch.nn import functional as F

from bayn_research.experiments.alpha65_protocol import ARCHITECTURES


class SwiGLU(nn.Module):
    def __init__(self, width, hidden):
        super().__init__()
        self.up = nn.Linear(width, 2 * hidden)
        self.down = nn.Linear(hidden, width)

    def forward(self, x):
        gate, value = self.up(x).chunk(2, dim=-1)
        return self.down(F.silu(gate) * value)


class Attention(nn.Module):
    def __init__(self, width, heads):
        super().__init__()
        self.heads = heads
        self.qkv = nn.Linear(width, 3 * width)
        self.out = nn.Linear(width, width)

    def forward(self, x, quoted):
        def heads(x):
            return x.unflatten(-1, (self.heads, -1)).transpose(1, 2)

        q, k, v = map(heads, self.qkv(x).chunk(3, dim=-1))
        value = F.scaled_dot_product_attention(q, k, v, attn_mask=quoted[:, None, None, :])
        return self.out(value.transpose(1, 2).flatten(-2))


class Block(nn.Module):
    def __init__(self, width, hidden, regime_width, heads):
        super().__init__()
        self.norm = nn.LayerNorm(width)
        self.mlp = SwiGLU(width, hidden)
        self.film = nn.Linear(regime_width, 2 * width) if regime_width else None
        self.attention = Attention(width, heads) if heads else None
        if heads:
            self.attn_norm = nn.LayerNorm(width)
            self.gates = nn.Parameter(torch.zeros(2, width))

    def modulate(self, x, regime):
        if self.film is None:
            return x
        scale, shift = self.film(regime[:, None]).chunk(2, dim=-1)
        return x * (1 + scale.tanh()) + shift

    def forward(self, x, regime, quoted):
        if self.attention is not None:
            h = self.modulate(self.attn_norm(x), regime)
            x = x + self.gates[0].sigmoid() * self.attention(h, quoted)
        h = self.mlp(self.modulate(self.norm(x), regime))
        return x + (self.gates[1].sigmoid() * h if self.attention is not None else h)


class Scorer(nn.Module):
    def __init__(self, stock_features, regime_features, sectors, arm):
        super().__init__()
        width, hidden, depth, regime_width, heads = ARCHITECTURES[arm]
        self.input = nn.Linear(stock_features + (regime_features if not regime_width else 0), width)
        self.sector = nn.Embedding(sectors, width) if heads else None
        self.regime = nn.Sequential(nn.Linear(regime_features, regime_width), nn.SiLU()) if regime_width else None
        self.blocks = nn.ModuleList(Block(width, hidden, regime_width, heads) for _ in range(depth))
        self.output = nn.Sequential(nn.LayerNorm(width), nn.Linear(width, 1))

    def forward(self, stock, macro, sector, quoted):
        if self.regime is None:
            stock = torch.cat((stock, macro[:, None].expand(-1, stock.shape[1], -1)), dim=-1)
        else:
            macro = self.regime(macro)
        x = self.input(stock)
        if self.sector is not None:
            x = x + self.sector(sector).to(x.dtype)
        for block in self.blocks:
            x = block(x, macro, quoted)
        return self.output(x).squeeze(-1).masked_fill(~quoted, 0)
