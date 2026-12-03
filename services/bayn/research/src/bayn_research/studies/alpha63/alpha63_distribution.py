"""Quantile network, bounded K4 control and differentiable next-open objective."""

import torch
from torch import Tensor, nn
from torch.nn import functional as F

from bayn_research.models.alpha42_cuda import interval, project
from bayn_research.models.alpha49_tranches import standardize
from bayn_research.studies.alpha63.alpha63_protocol import DROPOUT, HEADS, TAUS, TRANCHES, WIDTH


class VariableSelection(nn.Module):
    def __init__(self, features):
        super().__init__()
        self.selector = nn.Sequential(nn.Linear(2 * features, WIDTH), nn.SiLU(), nn.Linear(WIDTH, features))
        self.scale = nn.Linear(features, WIDTH, bias=False)
        self.offset = nn.Linear(features, WIDTH)

    def forward(self, x):
        values, present = x.chunk(2, dim=-1)
        weights = self.selector(x).float().masked_fill(present == 0, -1e4).softmax(dim=-1)
        return self.scale(weights * values) + self.offset(weights)


class GatedResidual(nn.Module):
    def __init__(self):
        super().__init__()
        self.norm = nn.LayerNorm(WIDTH)
        self.update = nn.Sequential(
            nn.Linear(WIDTH, 2 * WIDTH),
            nn.SiLU(),
            nn.Dropout(DROPOUT),
            nn.Linear(2 * WIDTH, WIDTH),
            nn.Linear(WIDTH, 2 * WIDTH),
            nn.GLU(dim=-1),
        )

    def forward(self, x):
        return x + self.update(self.norm(x))


class StockAttention(nn.Module):
    def __init__(self):
        super().__init__()
        self.norm = nn.LayerNorm(WIDTH)
        self.qkv = nn.Linear(WIDTH, 3 * WIDTH)
        self.out = nn.Linear(WIDTH, WIDTH)

    def forward(self, x, available):
        batch, stocks, _ = x.shape
        q, k, v = self.qkv(self.norm(x)).view(batch, stocks, 3, HEADS, WIDTH // HEADS).permute(2, 0, 3, 1, 4)
        mixed = F.scaled_dot_product_attention(q, k, v, attn_mask=available[:, None, None, :])
        return x + self.out(mixed.transpose(1, 2).reshape(batch, stocks, WIDTH))


def monotone(head: Tensor) -> Tensor:
    # The head predicts percentage-point returns. Bound the median in FP32 so
    # that even the smallest representable gap cannot disappear next to it.
    raw = head.float()
    median = 50 * (raw[..., :1] / 50).tanh()
    gaps = F.softplus(8 * (raw[..., 1:] / 8).tanh()) + 1e-4
    cumulative = F.pad(gaps.cumsum(dim=-1), (1, 0))
    return (median + (cumulative - cumulative[..., 4:5])) * 0.01


def bounded_decay(logits):
    logits = logits.float()
    freshest = 0.15 + 0.30 * (logits[..., :1] - logits[..., 1:].logsumexp(dim=-1, keepdim=True)).sigmoid()
    center = (1 - freshest) / 3
    spread = torch.minimum(1.5 * (0.45 - center), 3 * (center - 0.10))
    tail = center + spread * (logits[..., 1:].softmax(dim=-1) - 1 / 3)
    return torch.cat((freshest, tail), dim=-1)


class DistributionPolicy(nn.Module):
    def __init__(self, n_features, n_macro, dynamic):
        super().__init__()
        self.vsn = VariableSelection(n_features)
        self.film = nn.Sequential(nn.Linear(n_macro, WIDTH), nn.SiLU(), nn.Linear(WIDTH, 2 * WIDTH))
        self.grn = nn.ModuleList(GatedResidual() for _ in range(4))
        self.attention = nn.ModuleList(StockAttention() for _ in range(2))
        self.quantiles = nn.Sequential(nn.LayerNorm(WIDTH), nn.Linear(WIDTH, len(TAUS)))
        self.decay = nn.Sequential(nn.Linear(3, 32), nn.SiLU(), nn.Linear(32, TRANCHES)) if dynamic else None
        with torch.no_grad():
            self.quantiles[-1].bias[1:].fill_(0.5)

    def forward(self, stock, macro, regime, available):
        scale, shift = self.film(macro).unsqueeze(1).chunk(2, dim=-1)
        x = self.vsn(stock) * (1 + 0.25 * scale.tanh()) + shift
        for i, grn in enumerate(self.grn):
            x = grn(x)
            if i % 2:
                x = self.attention[i // 2](x, available)
        q = monotone(self.quantiles(x))
        weights = stock.new_full((len(q), TRANCHES), 0.25) if self.decay is None else bounded_decay(self.decay(regime))
        return q, weights


def certainty_equivalent(q):
    median = q[..., 4]
    skew = q[..., 7] + q[..., 1] - 2 * median
    return median + 0.25 * skew - 0.25 * (median - q[..., 0])


def quantile_rule(device):
    tau = torch.tensor(TAUS, dtype=torch.float32, device=device)
    edges = F.pad(tau, (1, 1), value=0)
    edges[-1] = 1
    # Integrate the quantile score with a nearest-node rule (constant tails).
    mass = (edges[2:] - edges[:-2]) / 2
    mass[0] += tau[0] / 2
    mass[-1] += (1 - tau[-1]) / 2
    return tau, mass


def distribution_loss(q, realized, observed, rule):
    tau, mass = rule
    error = realized.unsqueeze(-1) - q
    pinball = torch.maximum(tau * error, (tau - 1) * error) * observed.unsqueeze(-1)
    return (pinball.mean(dim=-1) + 2 * (pinball * mass).sum(dim=-1)).sum() / observed.sum().clamp_min(1)


def sized(raw, risk, *, differentiable=False):
    if raw.is_cuda:
        from bayn_research.studies.alpha63.alpha63_device_projection import size

        exact = size(raw.unsqueeze(1), risk).squeeze(1)
    else:
        exact = risk.size(raw.unsqueeze(1)).squeeze(1)
    if not differentiable:
        return exact
    # The inherited cone repair has no backward. Use its audited forward book
    # and the derivative of continuous nullspace and gross sizing.
    proxy = project(raw.double().unsqueeze(1), risk.basis, risk.available).squeeze(1)
    proxy = proxy / proxy.abs().sum(dim=-1, keepdim=True).clamp_min(1e-8)
    return exact + (proxy - proxy.detach())


def rank_penalty(book, ranks, available):
    active = available & (ranks != 0).any(dim=-2)
    left = standardize(book, active)
    right = standardize(ranks, active.unsqueeze(-2))
    rho = (left.unsqueeze(-2) * right).sum(dim=-1) / active.sum(dim=-1, keepdim=True).clamp_min(1)
    return rho.square().mean()


def growth_loss(weights, opens, closes, gaps, fees):
    """Replay three consecutive, fully quoted K4 intervals; warm prior drift with the first."""
    previous = weights.new_zeros((len(weights), 1, 1, weights.shape[-1]))
    execute = torch.ones((len(weights), 1), device=weights.device, dtype=torch.bool)
    log_returns = []
    for i, book in enumerate(weights.unbind(dim=1)):
        result, _, previous = interval(book[:, None], previous, execute, opens[:, i], closes[:, i], gaps[:, i], fees)
        if i:
            log_returns.append(result.flatten())
    increments = torch.cat(log_returns)
    tail_count = max(1, (len(increments) + 19) // 20)
    tail_loss = (-increments).topk(tail_count).values.mean()
    return -increments.mean() + 0.25 * tail_loss
