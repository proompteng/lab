"""Deep conditional asset pricing and differentiable execution-aware control."""

import math

import torch
from torch import nn
from torch.nn import functional as F

from bayn_research.studies.alpha61.alpha61_protocol import (
    BORROW,
    CADENCE,
    FEE,
    HISTORY,
    LATENT,
    RECONSTRUCTION,
    REGIME_INPUTS,
    SECTOR_CAP,
    TRANCHES,
)


class CausalConv(nn.Conv1d):
    def forward(self, x):
        dilation = self.dilation[0]
        before = dilation * (self.kernel_size[0] - 1)
        padded = F.pad(x, (before, 0))
        if self.training:
            return super().forward(padded)
        # Inference uses one dot product per output date. Reduced-precision convolution
        # implementations can share transforms across temporal positions.
        windows = padded.unfold(-1, before + 1, 1)[..., ::dilation]
        return F.linear(windows.permute(0, 2, 1, 3).flatten(-2), self.weight.flatten(1), self.bias).transpose(1, 2)


class TemporalBlock(nn.Module):
    def __init__(self, branches, width=160):
        super().__init__()
        self.norm = nn.LayerNorm(width)
        self.convs = nn.ModuleList(
            CausalConv(width, out, kernel, dilation=dilation) for kernel, dilation, out in branches
        )
        self.mix = nn.Linear(sum(out for _, _, out in branches), width)
        self.channel = nn.Sequential(nn.LayerNorm(width), nn.Linear(width, 160), nn.SiLU(), nn.Linear(160, width))

    def forward(self, x):
        y = F.silu(self.norm(x)).transpose(1, 2).contiguous()
        x = x + self.mix(torch.cat([conv(y) for conv in self.convs], dim=1).transpose(1, 2))
        return x + self.channel(x)


class FilmBlock(nn.Module):
    def __init__(self):
        super().__init__()
        self.norm = nn.LayerNorm(256)
        self.signal = nn.Sequential(nn.Linear(256, 256), nn.SiLU(), nn.Linear(256, 256))
        self.film = nn.Linear(96, 512)

    def forward(self, x, m):
        scale, shift = self.film(m).chunk(2, dim=-1)
        return x + self.signal(self.norm(x) * (1 + 0.1 * scale.tanh()) + shift)


class ConditionalAutoencoder(nn.Module):
    """Recent receptive field is 39 sessions; the separate branch supplies lags 39 through 59."""

    def __init__(self, arm, inputs, chars, macro):
        super().__init__()
        k = LATENT[arm]
        horizons = len(RECONSTRUCTION)
        self.arm = arm
        self.stem = nn.Linear(inputs, 160)
        self.temporal = nn.Sequential(
            TemporalBlock(((3, 1, 48), (7, 1, 48), (21, 1, 48))),
            TemporalBlock(((3, 2, 72), (7, 1, 72))),
            TemporalBlock(((3, 3, 72), (7, 1, 72))),
            TemporalBlock(((3, 3, 72), (7, 1, 72))),
        )
        self.older = CausalConv(inputs, 32, 21)
        self.history_mix = nn.Linear(32, 160)
        self.query = nn.Parameter(torch.zeros(1, 1, 160))
        self.pool = nn.MultiheadAttention(160, 5, batch_first=True)
        self.stock = nn.Sequential(nn.LayerNorm(320), nn.Linear(320, 160), nn.SiLU(), nn.Linear(160, 160))
        self.beta = nn.Linear(160, k)
        self.alpha = nn.Linear(160, horizons)
        self.macro = nn.Sequential(nn.Linear(macro, 96), nn.SiLU())
        self.factor_in = nn.Linear(chars * horizons, 256)
        self.factor_blocks = nn.ModuleList(FilmBlock() for _ in range(4))
        self.factor_out = nn.Linear(256, horizons * k)
        self.policy = nn.Sequential(
            nn.LayerNorm(160 + k + 2 * horizons + 96),
            nn.Linear(160 + k + 2 * horizons + 96, 96),
            nn.SiLU(),
            nn.Linear(96, 1),
        )
        if arm == 1:
            self.up = nn.Linear(160, 192)
            self.transformer = nn.Sequential(
                *[
                    nn.TransformerEncoderLayer(
                        192, 6, dim_feedforward=224, activation=F.silu, dropout=0, batch_first=True, norm_first=True
                    )
                    for _ in range(2)
                ]
            )
            self.down = nn.Linear(192, 160)
            self.gross = nn.Linear(len(REGIME_INPUTS), 1)
            # A Python tuple here materializes a CPU index during CUDA graph capture.
            self.register_buffer("regime_indices", torch.tensor(REGIME_INPUTS), persistent=False)

    def factor(self, characteristics, returns, conditioning):
        # Actual target returns are never supplied to the causal pricing forecast or control head.
        managed = (
            torch.bmm(characteristics.transpose(1, 2), 50 * returns)
            / characteristics.abs().sum(1).clamp_min(1)[..., None]
        )
        z = self.factor_in(managed.flatten(1))
        for block in self.factor_blocks:
            z = block(z, conditioning)
        return self.factor_out(z).unflatten(-1, (len(RECONSTRUCTION), -1))

    def forward(self, stock, characteristics, macro, available, trailing, rows, realized=None):
        # A fully convolutional evaluation is exactly a sliding fixed-length history. The maximum
        # receptive field is 60 even when supplied a longer block of chronological days.
        history = stock.transpose(0, 1).contiguous()  # assets, time, characteristics
        recent = self.temporal(self.stem(history))
        old_days = HISTORY - 21
        older = self.older(history.transpose(1, 2).contiguous())[..., :-old_days]
        older = F.pad(older, (old_days, 0)).transpose(1, 2)
        z = (recent[:, rows] + self.history_mix(older[:, rows])).transpose(0, 1)
        if self.arm == 1:
            # Zero unavailable tokens before and after each interaction; they are never keys.
            h = self.up(z).masked_fill(~available[..., None], 0)
            for layer in self.transformer:
                h = layer(h, src_key_padding_mask=~available).masked_fill(~available[..., None], 0)
            z = z + self.down(h)
        context = self.pool(
            self.query.expand(z.shape[0], -1, -1), z, z, key_padding_mask=~available, need_weights=False
        )[0]
        z = self.stock(torch.cat((z, context.expand_as(z)), dim=-1))
        beta = self.beta(z)
        alpha = self.alpha(z)
        conditioning = self.macro(macro)
        prior = self.factor(characteristics, trailing, conditioning)
        forecast = torch.bmm(beta, prior.transpose(1, 2)) + alpha
        score = self.policy(
            torch.cat((z, beta, alpha, forecast, conditioning[:, None, :].expand(-1, z.shape[1], -1)), dim=-1)
        ).squeeze(-1)
        gross = (
            0.75 + 0.25 * torch.sigmoid(self.gross(macro.index_select(1, self.regime_indices)))
            if self.arm == 1
            else torch.ones_like(score[:, :1])
        )
        if realized is None:
            return score, gross
        factors = self.factor(characteristics, realized, conditioning)
        posterior = torch.bmm(beta, factors.transpose(1, 2)) + alpha
        return score, gross, forecast, posterior, factors


def project(scores, basis, available, sectors, gross):
    """Repair active sector slabs in the factor null space, then enforce exact hard bounds by scaling."""
    w = scores * available

    def neutral(v):
        return v - ((v[:, None] @ basis.mT) @ basis).squeeze(1)

    w = neutral(w)
    w = gross * w / w.abs().sum(-1, keepdim=True).clamp_min(1e-12)
    counts = (available.to(w.dtype) @ sectors).clamp_min(1)
    for _ in range(3):
        net = w @ sectors
        w = neutral(w - (((net - net.clamp(-SECTOR_CAP, SECTOR_CAP)) / counts) @ sectors.mT) * available)
    cap = (w @ sectors).abs().amax(dim=-1, keepdim=True) / SECTOR_CAP
    leverage = w.abs().sum(dim=-1, keepdim=True) / gross
    return w / torch.maximum(cap, leverage).clamp_min(1)


def tranche(scores, gross, basis, available, sectors):
    valid = available
    # The difference of two softmax allocations starts dollar-neutral, even before projection.
    bullish = F.softmax((scores / 0.35).masked_fill(~valid, -torch.inf), dim=-1)
    bearish = F.softmax((-scores / 0.35).masked_fill(~valid, -torch.inf), dim=-1)
    return project(bullish - bearish, basis, valid, sectors, gross)


def holding_cost_path(weights, closes, next_open, day_gaps):
    """Exact 5 bp NAV cost on drifted holdings, with calendar-day borrow and daily close marks.

    Inputs are aligned to the next opening trade, with no missing quotes for any name the book
    could hold. Canonical evaluation uses the unchanged deferral policy for every real quote gap.
    """
    nav = weights.new_ones(())
    holdings = torch.zeros_like(weights[0])
    path, trades = [], []
    for j, target in enumerate(weights):
        delta = target - holdings
        fee = FEE * delta.abs().sum()
        short = (-target).clamp_min(0)
        loan = (closes[j] * short).sum(dim=-1) * day_gaps[j] * (BORROW / 365.0)
        before_close = F.pad(loan[:-1].cumsum(0), (1, 0))
        close_nav = 1 - fee + ((closes[j] - 1) * target).sum(dim=-1) - before_close
        path.append(nav * close_nav)
        trades.append((torch.sqrt(delta.square() + 1e-8) - 1e-4).sum())
        if j + 1 < TRANCHES:
            marked = target * next_open[j]
            opening_nav = 1 - fee - loan.sum() + (marked - target).sum()
            holdings = marked / opening_nav.clamp_min(1e-8)
            nav = nav * opening_nav
    wealth = torch.cat(path)
    return wealth / torch.cat((wealth.new_ones(1), wealth[:-1])) - 1, torch.stack(trades).mean()


def control_loss(weights, closes, next_open, day_gaps):
    net, turnover = holding_cost_path(weights, closes, next_open, day_gaps)
    mean = net.mean()
    daily_sharpe = mean / (net.var(correction=0) + 1e-8).sqrt()
    cvar_loss = -net.topk(math.ceil(0.05 * CADENCE * TRANCHES), largest=False).values.mean()
    return -100 * torch.log1p(net.clamp_min(-0.999)).mean() - 0.02 * daily_sharpe + 10 * cvar_loss + 0.01 * turnover


def reconstruction_loss(prior, posterior, factors, labels, valid):
    target = 50 * labels
    error = sum(((pred - target).square() * valid).sum() for pred in (prior, posterior)) / valid.sum().clamp_min(1)
    x = factors.flatten(0, 1)
    x = x - x.mean(dim=0)
    x = x / torch.linalg.vector_norm(x, dim=0).clamp_min(1e-6)
    correlation = x.mT @ x
    orthogonal = (correlation - torch.diag_embed(correlation.diagonal())).square().mean()
    return 0.15 * error + 0.02 * orthogonal


def pool_book(tranches, basis, available, sectors, gross, *, first=0):
    """Pool vintages from the same rebalance phase, never from future or different phases."""
    count = (torch.arange(len(tranches), device=tranches.device) + first) // CADENCE + 1
    out = tranches.clone()
    for lag in range(CADENCE, TRANCHES * CADENCE, CADENCE):
        out[lag:] = out[lag:] + tranches[:-lag]
    return project(out / count.clamp(max=TRANCHES)[:, None], basis, available, sectors, gross)
