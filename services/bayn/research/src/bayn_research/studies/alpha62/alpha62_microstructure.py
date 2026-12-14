"""ALPHA-62 close-known tensors, hierarchical encoders and portfolio geometry."""

from __future__ import annotations

import math
from dataclasses import dataclass

import torch
from torch import nn
from torch.nn import functional as F

from bayn_research.data.alpha32_sip import FINAL, LATE_OPEN, SLOTS
from bayn_research.studies.alpha62.alpha62_protocol import (
    ARMS,
    BETA_WINDOW,
    BORROW,
    CAP,
    GROSS,
    INNER_CAP,
    MIN_PAIRS,
    STAGGER,
    TRANCHES,
)

SLOT_CHANNELS, DAY_CHANNELS = 9, 14
REPAIR_STEPS = 24


def log_move(code):
    return code.sign().float() * torch.expm1(code.float().abs() * (math.log(2) / 8)) / 100_000


def log_ratio(a, b):
    return torch.nan_to_num((a / b).log(), nan=0, posinf=0, neginf=0)


def trailing_mean(x, window):
    return F.pad(x, (window - 1, 0)).unfold(-1, window, 1).mean(-1)


@dataclass(frozen=True)
class Features:
    slots: torch.Tensor
    observed: torch.Tensor
    daily: torch.Tensor


def microstructure(tape, bar_vwap, macro, device):
    def put(value):
        return torch.as_tensor(value, device=device)

    mov = log_move(put(tape.moves))
    dollar_code = put(tape.dollars)
    observed = dollar_code > 0
    dollars = torch.where(observed, torch.exp2((dollar_code.float() - 1) / 6), 0)
    share = dollars / dollars.sum(-1, keepdim=True).clamp_min(1)
    skew = log_move(put(bar_vwap))
    signed_share = mov.sign() * share
    sq = mov.square()
    root_var = sq.sum(-1).sqrt()
    # A jump is a relative excursion inside the completed session, not a trade classification.
    jumps = mov.abs() > 4 * root_var[..., None] / observed.sum(-1, keepdim=True).clamp_min(1).sqrt()
    slot = torch.arange(SLOTS, device=device)
    clock = 2 * math.pi * slot / SLOTS
    sin, cos = (x.expand_as(mov) for x in (clock.sin(), clock.cos()))
    slots = torch.stack(
        (
            200 * mov,
            torch.log1p(78 * share),
            50 * mov.cumsum(-1),
            500 * skew,
            30 * signed_share,
            jumps.float() * mov.sign(),
            sin,
            cos,
            observed.float(),
        ),
        dim=-1,
    ).clamp(-8, 8)
    slots.masked_fill_(~observed[..., None], 0)
    official = put(tape.slots)[:, None, None]
    late = (slot >= official - 6) & (slot < official)
    middle = (slot >= 6) & (slot < official - 6)
    marks = put(tape.marks).float()
    prev = F.pad(marks[:-1, :, -1], (0, 0, 1, 0), value=float("nan"))
    gap = log_ratio(marks[..., 0], prev)
    closing = log_ratio(marks[..., FINAL], marks[..., LATE_OPEN])
    vpin = signed_share.reshape(*signed_share.shape[:2], 13, 6).sum(-1).abs().sum(-1)
    vol = trailing_mean(macro.to(torch.float32).square(), 20).sqrt()[:, None].expand_as(gap)
    day = torch.stack(
        (
            80 * gap,
            80 * closing,
            60 * torch.nan_to_num(put(tape.opening).float(), nan=0),
            60 * (mov * middle).sum(-1),
            60 * (mov * late).sum(-1),
            100 * (sq * (mov > 0)).sum(-1).sqrt(),
            100 * (sq * (mov < 0)).sum(-1).sqrt(),
            100 * torch.nan_to_num(put(tape.gk).float(), nan=0).sqrt(),
            500 * (skew * share).sum(-1),
            3 * vpin,
            torch.log1p((mov.abs().sum(-1) * 1e8) / put(tape.dv).float().clamp_min(1) * 100),
            800 * (sq * jumps * mov.sign()).sum(-1),
            80 * mov.sum(-1),
            80 * vol,
        ),
        dim=-1,
    ).clamp(-8, 8)
    return Features(slots, observed, day)


class TokenBlock(nn.Module):
    def __init__(self, width, multiplier):
        super().__init__()
        self.norm = nn.LayerNorm(width)
        self.qkv = nn.Linear(width, 3 * width)
        self.out = nn.Linear(width, width)
        self.feed = nn.Sequential(
            nn.LayerNorm(width), nn.Linear(width, multiplier * width), nn.GELU(), nn.Linear(multiplier * width, width)
        )

    def forward(self, x, keep):
        b, tokens, width = x.shape
        q, k, v = self.qkv(self.norm(x)).view(b, tokens, 3, 4, width // 4).permute(2, 0, 3, 1, 4)
        keep = keep | ~keep.any(-1, keepdim=True)
        # Align the bias stride for fused CUDA attention without adding visible tokens.
        padded = F.pad(keep, (0, -tokens % 8))
        bias = q.new_zeros(padded.shape).masked_fill_(~padded, -torch.inf)[:, None, None, :tokens]
        attention = F.scaled_dot_product_attention(q, k, v, attn_mask=bias)
        x = x + self.out(attention.transpose(1, 2).reshape(b, tokens, width))
        return x + self.feed(x)


def time_conv(signal, conv, left, right):
    return conv(F.pad(signal, (left, right))).transpose(1, 2)


def channels_last_time_conv(signal, conv, left, right):
    # Keep the time-major activation layout all the way into the convolution backend.
    padded = F.pad(signal.transpose(1, 2), (0, 0, left, right)).transpose(1, 2).unsqueeze(2)
    signal = padded.contiguous(memory_format=torch.channels_last)
    filt = conv.weight.unsqueeze(2).contiguous(memory_format=torch.channels_last)
    return (
        F.conv2d(
            signal, filt, conv.bias, stride=(1, conv.stride[0]), dilation=(1, conv.dilation[0]), groups=conv.groups
        )
        .squeeze(2)
        .transpose(1, 2)
    )


class DilatedResidual(nn.Module):
    def __init__(self, width, kernel, dilation, convolution):
        super().__init__()
        self.conv = nn.Conv1d(width, width, kernel, dilation=dilation)
        self.norm = nn.LayerNorm(width)
        self.left = (kernel - 1) * dilation
        self.convolution = convolution

    def forward(self, x):
        return x + F.gelu(self.convolution(self.norm(x).transpose(1, 2), self.conv, self.left, 0))


class Microstructure(nn.Module):
    def __init__(self, arm, *, convolution=time_conv):
        super().__init__()
        self.hierarchical = arm != ARMS[1]
        self.convolution = convolution
        width = 160 if self.hierarchical else 192
        if self.hierarchical:
            self.slot_in = nn.Linear(SLOT_CHANNELS, 128)
            self.scale = nn.ModuleList(nn.Conv1d(128, 128, k) for k in (3, 6, 12))
            self.slot_blocks = nn.ModuleList(TokenBlock(128, 4) for _ in range(3))
            self.pool = nn.Linear(128, 1)
            self.day_in = nn.Linear(128 + DAY_CHANNELS, width)
            self.temporal = nn.Sequential(
                *(DilatedResidual(width, k, d, convolution) for k, d in ((2, 1), (3, 3), (3, 6)))
            )
            self.cross = nn.ModuleList(TokenBlock(width, 4) for _ in range(2))
        else:
            self.day_in = nn.Linear(DAY_CHANNELS, width)
            self.temporal = nn.Sequential(
                *(DilatedResidual(width, k, d, convolution) for k, d in ((2, 1), (3, 2), (3, 3), (3, 4)))
            )
            self.cross = nn.ModuleList(TokenBlock(width, 3) for _ in range(4))
            self.vol_gate = nn.Linear(1, width)
        self.head = nn.Sequential(nn.LayerNorm(width), nn.Linear(width, 3 * width), nn.GELU(), nn.Linear(3 * width, 1))

    def day_embeddings(self, intraday, observed, daily):
        if not self.hierarchical:
            return self.day_in(daily) * (0.5 + self.vol_gate(daily[..., -1:]).sigmoid())
        days, names, nslot, channels = intraday.shape
        keep = observed.reshape(days * names, nslot)
        x = self.slot_in(intraday.reshape(days * names, nslot, channels))
        # Preserve the common backward reduction shared by the three slot scales.
        signal = x.transpose(1, 2)
        acc = x
        for conv in self.scale:
            pad = conv.kernel_size[0] - 1
            acc = acc + F.gelu(self.convolution(signal, conv, pad // 2, (pad + 1) // 2)) / 3
        for block in self.slot_blocks:
            acc = block(acc, keep)
        weight = self.pool(acc).squeeze(-1).float().masked_fill(~keep, -1e4).softmax(-1)
        emb = (acc * (weight * keep).to(acc.dtype)[..., None]).sum(1).reshape(days, names, -1)
        return self.day_in(torch.cat((emb, daily), -1))

    def score(self, embeddings, eligible, decisions=None):
        x = self.temporal(embeddings.transpose(0, 1)).transpose(0, 1)
        if decisions is not None:
            x, eligible = x.index_select(0, decisions), eligible.index_select(0, decisions)
        for block in self.cross:
            x = block(x, eligible)
        return self.head(x).squeeze(-1).float().masked_fill(~eligible, 0)


@dataclass(frozen=True)
class Geometry:
    risk: torch.Tensor
    basis: torch.Tensor
    admitted: torch.Tensor
    nuisance: torch.Tensor
    context: torch.Tensor


def geometry(bars, spy, macro, include=None):
    close = bars[..., 3]
    available = torch.isfinite(close)
    ratios = close[1:] / close[:-1] - 1
    returns = F.pad(ratios.T, (BETA_WINDOW, 0), value=float("nan")).unfold(-1, BETA_WINDOW, 1).transpose(0, 1)
    paired = torch.isfinite(returns)
    n = paired.sum(-1).clamp_min(1)
    ret = returns.nan_to_num()
    centered = torch.where(paired, ret - ret.sum(-1, keepdim=True) / n[..., None], 0)
    macro = macro.to(bars.dtype)
    refs = (F.pad(spy[1:] / spy[:-1] - 1, (1, 0)), macro)
    betas = []
    for series in refs:
        window = F.pad(series, (BETA_WINDOW - 1, 0)).unfold(-1, BETA_WINDOW, 1)[:, None, :]
        window = torch.where(paired, window, 0)
        window = torch.where(paired, window - window.sum(-1, keepdim=True) / n[..., None], 0)
        betas.append((centered * window).sum(-1) / window.square().sum(-1).clamp_min(1e-12))
    admitted = available & (n >= MIN_PAIRS)
    if include is not None:
        admitted = admitted & include
    risk = (centered.square().sum(-1) / n).clamp_min(1e-6).sqrt()

    def lag_return(d):
        return F.pad(log_ratio(close[d:], close[:-d]), (0, 0, d, 0)) * 10

    nuisance = torch.stack((-lag_return(5), lag_return(21)), -1).clamp(-2, 2)
    overnight = F.pad(log_ratio(bars[1:, :, 0], close[:-1]), (0, 0, 1, 0))
    vwap = log_ratio(close, bars[..., 5])
    context = torch.stack(
        (torch.ones_like(close), (40 * overnight).tanh(), (80 * vwap).tanh(), (20 * risk).tanh()),
        dim=-1,
    )
    return Geometry(risk, neutral_basis(admitted, *betas), admitted, nuisance, context)


def neutral_basis(eligible, beta_spy, beta_macro):
    q = []
    for raw in (torch.ones_like(beta_spy), beta_spy, beta_macro):
        v = torch.where(eligible, raw, 0)
        for _ in range(2):
            for basis in q:
                v = v - (v * basis).sum(-1, keepdim=True) * basis
        norm = v.norm(dim=-1, keepdim=True)
        q.append(torch.where(norm > 1e-8, v / norm.clamp_min(1e-8), 0))
    return torch.stack(q, dim=-2)


def projection_audit(w, basis, risk, eligible):
    gross = w.abs().sum(-1)
    v = (w * risk).square()
    factors = (basis * w[..., None, :]).sum(-1).abs()
    denominator = gross.clamp_min(1e-25)
    return (
        gross,
        w.abs().amax(-1) / denominator,
        v.amax(-1) / v.sum(-1).clamp_min(1e-25),
        factors.amax(-1),
        w.abs().masked_fill(eligible, 0).amax(-1),
    )


def project(raw, basis, risk, eligible, *, resize):
    def neutral(w):
        return w - ((w[..., None, :] * basis).sum(-1, keepdim=True) * basis).sum(-2)

    w = neutral(raw.masked_fill(~eligible, 0))
    for _ in range(REPAIR_STEPS):
        v = (w * risk).square()
        cap = ((v.sum(-1, keepdim=True) - v).clamp_min(1e-25) * (INNER_CAP / (1 - INNER_CAP))).sqrt() / risk
        cap = torch.minimum(cap, INNER_CAP * w.abs().sum(-1, keepdim=True))
        w = neutral(torch.minimum(torch.maximum(w, -cap), cap))
    gross = w.abs().sum(-1, keepdim=True)
    denom = gross.clamp_min(1e-12)
    scale = GROSS / (denom if resize else denom.clamp_min(GROSS))
    w = w * scale
    _, name, diag, resid, _ = projection_audit(w, basis, risk, eligible)
    tol = 1e-10 if w.dtype == torch.float64 else 1e-5
    return torch.where(((gross.squeeze(-1) > 1e-7) & (name <= CAP) & (diag <= CAP) & (resid <= tol))[..., None], w, 0)


def tranche_targets(scores, basis, risk, eligible, cadence):
    """Project both the new tranche and the average still-live targets, at today's betas."""
    tickets = project((scores / 0.75).tanh(), basis, risk, eligible, resize=True)
    tranche_sum = tickets
    for j in range(1, TRANCHES):
        lag = cadence * j
        if lag < len(tickets):
            tranche_sum = tranche_sum + torch.cat((torch.zeros_like(tickets[:lag]), tickets[:-lag]), 0)
    return project(tranche_sum / TRANCHES, basis, risk, eligible, resize=False)


def exact_episode(targets, overnight, intraday, quoted, gaps):
    """Differentiable analogue of OpeningReplay for a neutral K4 episode that starts in cash."""
    value = torch.zeros_like(targets[0])
    cash = nav = torch.ones_like(value[..., 0])
    pending, is_pending = value, torch.zeros_like(cash, dtype=torch.bool)
    returns, turnover = [], []
    for j in range(len(overnight)):
        if j % STAGGER == 0:
            pending, is_pending = targets[j // STAGGER], torch.ones_like(is_pending)
        cash = cash - (-value.clamp_max(0)).sum(-1) * (BORROW * gaps[j] / 365)
        at_open = value * overnight[j]
        open_nav = cash + at_open.sum(-1)
        executable = is_pending & ~((~quoted[j]) & ((at_open != 0) | (pending != 0))).any(-1)
        delta = torch.where(executable[..., None], open_nav[..., None] * pending - at_open, 0)
        traded = delta.abs().sum(-1)
        is_pending = is_pending & ~executable
        cash = cash - delta.sum(-1) - 0.0005 * traded
        value = (at_open + delta) * intraday[j]
        next_nav = cash + value.sum(-1)
        returns.append(next_nav / nav - 1)
        turnover.append(traded / open_nav)
        nav = next_nav
    return torch.stack(returns), torch.stack(turnover)
