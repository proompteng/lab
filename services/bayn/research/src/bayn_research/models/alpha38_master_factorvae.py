"""Causal MASTER attention, training-only FactorVAE posterior, and neutral Kelly weights."""

from __future__ import annotations

import math
from dataclasses import dataclass

import numpy as np
import torch
import torch.nn.functional as F
from torch import Tensor, nn
from torch.nn.attention import SDPBackend, sdpa_kernel

from bayn_research.data.alpha38 import N_STOCKS, Panel
from bayn_research.data.etf_regime import ETFS, SECTORS

LOOKBACK, WIDTH, HEADS, FACTORS = 42, 32, 2, 6
VARIANCE_CAP = 0.10
RHO = 0.50
VAR_FLOOR = 0.0001


def lag(x: np.ndarray, days: int) -> np.ndarray:
    return np.concatenate((np.full_like(x[:days], np.nan), x[:-days]), axis=0)


def rolling(x: np.ndarray, days: int, minimum: int) -> np.ndarray:
    present = np.isfinite(x)

    def sums(values):
        accum = np.concatenate((np.zeros_like(values[:1], dtype=np.float64), values.cumsum(axis=0, dtype=np.float64)))
        return accum[1:] - accum[np.maximum(np.arange(len(x)) + 1 - days, 0)]

    count = sums(present)
    return np.divide(
        sums(np.where(present, x, 0)), count, out=np.full_like(x, np.nan, dtype=np.float64), where=count >= minimum
    )


def feature_panel(bars: np.ndarray, accounting: np.ndarray) -> tuple[np.ndarray, ...]:
    """Close-time information only, with explicit unavailable channels and no backfill."""
    o, h, low, c, v, vwap = np.moveaxis(bars, -1, 0)
    valid = np.isfinite(c[:, :N_STOCKS])
    close_log = np.log(c)
    returns = close_log - lag(close_log, 1)
    r = returns[:, :N_STOCKS]
    etf = returns[:, N_STOCKS:]
    spy = etf[:, [ETFS.index("SPY")]]
    market = np.where(np.isfinite(r), spy, np.nan)
    market_mean = rolling(market, 63, 21)
    paired = np.where(np.isfinite(market), r, np.nan)
    cov = rolling(r * market, 63, 21) - rolling(paired, 63, 21) * market_mean
    market_var = rolling(market**2, 63, 21) - market_mean**2
    beta = np.nan_to_num(cov / np.maximum(market_var, 1e-8))
    var = np.maximum(np.nan_to_num(rolling(r**2, 42, 15), nan=4 * VAR_FLOOR), VAR_FLOOR)
    moves = [
        (close_log[:, :N_STOCKS] - lag(close_log[:, :N_STOCKS], d)) * (50 / math.sqrt(d)) for d in (1, 2, 5, 10, 20, 42)
    ]
    o, h, low, c, v, vwap = (a[:, :N_STOCKS] for a in (o, h, low, c, v, vwap))
    volume = np.log1p(v)
    stock = np.stack(
        (
            *moves,
            50 * np.log(c / o),
            50 * np.log(o / lag(c, 1)),
            50 * np.log(h / low),
            50 * np.log(c / vwap),
            50 * np.log(h / np.maximum(c, o)),
            50 * np.log(np.minimum(c, o) / low),
            *(50 * np.sqrt(rolling(r**2, d, k)) for d, k in ((5, 3), (20, 7), (42, 15))),
            volume - rolling(volume, 20, 5),
            50 * np.sqrt(np.maximum(0.5 * np.log(h / low) ** 2 - (2 * math.log(2) - 1) * np.log(c / o) ** 2, 0)),
            beta,
            *np.moveaxis(accounting * 5, -1, 0),
            np.isfinite(accounting).mean(axis=-1),
        ),
        axis=-1,
    )
    by_name = {name: etf[:, i] for i, name in enumerate(ETFS)}
    count = np.isfinite(r).sum(axis=1)
    # Compute dispersion without dividing on all-missing rows.
    cross_mean = np.nansum(r, axis=1) / count.clip(min=1)
    dispersion = np.sqrt(np.nansum((r - cross_mean[:, None]) ** 2, axis=1) / count.clip(min=1))
    spreads = np.column_stack(
        (by_name["HYG"] - by_name["LQD"], by_name["TLT"] - by_name["SHY"], by_name["IEF"] - by_name["SHY"], dispersion)
    )
    macro = np.concatenate((50 * etf, 50 * np.sqrt(rolling(etf**2, 20, 5)), np.isfinite(etf), 50 * spreads), axis=1)
    return np.nan_to_num(stock).clip(-8, 8), np.nan_to_num(macro).clip(-8, 8), valid, var, beta


@dataclass
class Inputs:
    """Device-resident features; compact valid time positions before causal FlashAttention."""

    stock: Tensor
    macro: Tensor
    valid: Tensor
    variance: Tensor
    beta: Tensor
    sector: Tensor
    history: Tensor
    order: Tensor
    last: Tensor

    @classmethod
    def build(cls, panel: Panel, bars: np.ndarray, device: torch.device) -> Inputs:
        stock, macro, valid, variance, beta = feature_panel(bars, panel.accounting)
        history = np.arange(len(bars))[:, None] + np.arange(1 - LOOKBACK, 1)[None, :]
        visible = valid[np.maximum(history, 0)] & (history >= 0)[..., None]
        visible = visible.transpose(0, 2, 1)
        order = np.argsort(~visible, axis=-1, kind="stable")
        sector = np.equal.outer(panel.sectors, SECTORS)
        values = (
            stock,
            macro,
            valid,
            variance,
            beta,
            sector,
            np.maximum(history, 0),
            order,
            np.maximum(visible.sum(axis=-1) - 1, 0),
        )
        dtypes = (
            torch.float32,
            torch.float32,
            torch.bool,
            torch.float64,
            torch.float64,
            torch.float64,
            torch.long,
            torch.long,
            torch.long,
        )
        return cls(*(torch.as_tensor(x, dtype=d, device=device) for x, d in zip(values, dtypes, strict=True)))

    def window(self, days: Tensor) -> tuple[Tensor, ...]:
        x = self.stock[self.history[days]].transpose(1, 2)
        return x, self.macro[days], self.valid[days], self.order[days], self.last[days]


class Attention(nn.Module):
    def __init__(self) -> None:
        super().__init__()
        self.norm = nn.LayerNorm(WIDTH)
        self.qkv = nn.Linear(WIDTH, 3 * WIDTH)
        self.out = nn.Linear(WIDTH, WIDTH)
        self.ff = nn.Sequential(
            nn.LayerNorm(WIDTH), nn.Linear(WIDTH, 2 * WIDTH), nn.GELU(), nn.Linear(2 * WIDTH, WIDTH)
        )

    def forward(
        self, x: Tensor, *, causal: bool, valid: Tensor | None = None, terminal: Tensor | None = None
    ) -> Tensor:
        batch, count, _ = x.shape
        q, k, v = self.qkv(self.norm(x)).view(batch, count, 3, HEADS, WIDTH // HEADS).permute(2, 0, 3, 1, 4).unbind()
        if terminal is not None:
            # The only consumed query is the final valid token. Its causal keys
            # are precisely the compact prefix; older queries cannot affect it.
            q = q.gather(2, terminal[:, None, None, None].expand(-1, HEADS, 1, WIDTH // HEADS))
            x = x.gather(1, terminal[:, None, None].expand(-1, 1, WIDTH))
            valid = torch.arange(count, device=x.device) <= terminal[:, None]
            causal = False
        mask = None if valid is None else valid[:, None, None, :]
        # Flash accepts a structural causal mask, not arbitrary missing cross-sectional keys.
        backend = SDPBackend.FLASH_ATTENTION if causal and x.is_cuda and q.dtype == torch.bfloat16 else SDPBackend.MATH
        with sdpa_kernel(backend):
            mixed = F.scaled_dot_product_attention(q, k, v, attn_mask=mask, is_causal=causal)
        x = x + self.out(mixed.transpose(1, 2).reshape(batch, x.size(1), WIDTH))
        return x + self.ff(x)


class Master(nn.Module):
    def __init__(self, features: int, market_features: int, *, factorvae: bool) -> None:
        super().__init__()
        self.gate = nn.Sequential(nn.Linear(market_features, WIDTH), nn.GELU(), nn.Linear(WIDTH, features))
        self.project = nn.Linear(features, WIDTH)
        self.temporal, self.cross = Attention(), Attention()
        self.alpha = nn.Linear(WIDTH, 1)
        if factorvae:
            self.prior = nn.Linear(WIDTH, 2 * FACTORS)
            self.factor_portfolios = nn.Linear(WIDTH, FACTORS)
            self.posterior = nn.Linear(WIDTH + FACTORS, 2 * FACTORS)
            self.loadings = nn.Linear(WIDTH, FACTORS)
        else:
            self.prior = None
        angle = torch.arange(LOOKBACK)[:, None] / (10_000 ** (torch.arange(0, WIDTH, 2) / WIDTH))
        self.register_buffer("position", torch.stack((angle.sin(), angle.cos()), dim=-1).flatten(1), persistent=False)

    def forward(
        self,
        x: Tensor,
        macro: Tensor,
        valid: Tensor,
        order: Tensor,
        last: Tensor,
        realized: Tensor | None = None,
        label_valid: Tensor | None = None,
    ) -> tuple[Tensor, Tensor]:
        if realized is not None and (not self.training or label_valid is None or self.prior is None):
            raise ValueError("a realized label is only valid in the FactorVAE training posterior")
        batch, stocks, steps, _ = x.shape
        gate = self.gate(macro).float().softmax(dim=-1) * x.shape[-1]
        h = self.project(x * gate[:, None, None]) + self.position.to(dtype=self.project.weight.dtype)
        h = h.gather(2, order[..., None].expand(-1, -1, -1, WIDTH))
        history = h.reshape(batch * stocks, steps, WIDTH)
        if h.is_cuda and torch.cuda.get_device_capability(h.device)[0] < 8:
            # Turing uses math SDPA; do not materialize the discarded causal queries.
            h = self.temporal(history, causal=True, terminal=last.flatten()).reshape(batch, stocks, WIDTH)
        else:
            # BF16 FlashAttention accepts the structural causal mask.
            h = self.temporal(history, causal=True).reshape(batch, stocks, steps, WIDTH)
            h = h.gather(2, last[..., None, None].expand(-1, -1, -1, WIDTH)).squeeze(2)
        h = torch.where(valid[..., None], h, 0)
        h = self.cross(h, causal=False, valid=valid)
        h = torch.where(valid[..., None], h, 0)
        alpha = self.alpha(h).squeeze(-1).float()
        auxiliary = alpha.new_zeros(())
        if self.prior is not None:
            pooled = (h.float() * valid[..., None]).sum(dim=1) / valid.sum(dim=1, keepdim=True).clamp_min(1)
            mean, logvar = self.prior(pooled).float().chunk(2, dim=-1)
            logvar = logvar.clamp(-6, 3)
            exposures = self.loadings(h).float() / math.sqrt(FACTORS)
            if realized is not None:
                observed = valid & label_valid
                logits = self.factor_portfolios(h).float().masked_fill(~observed[..., None], -1e6)
                portfolios = logits.softmax(dim=1) * observed[..., None]
                factor_returns = (portfolios * realized[..., None]).sum(dim=1)
                qm, qv = self.posterior(torch.cat((pooled, factor_returns), dim=1)).float().chunk(2, dim=-1)
                qv = qv.clamp(-6, 3)
                z = qm + torch.randn_like(qm) * (qv / 2).exp()
                reconstruction = alpha + (exposures * z[:, None]).sum(-1)
                error = ((reconstruction - realized).square() * observed).sum() / observed.sum().clamp_min(1)
                kl = ((logvar - qv) + ((qm - mean).square() + qv.exp()) * (-logvar).exp() - 1).mean() / 2
                auxiliary = 0.002 * error + 0.001 * kl
            alpha = alpha + (exposures * mean[:, None]).sum(-1)
        return torch.where(valid, 0.01 * alpha.tanh(), 0), auxiliary


def neutral(weights: Tensor, variance: Tensor, beta: Tensor, valid: Tensor, sector: Tensor) -> Tensor:
    """Diagonal-risk projection; sector indicators span the dollar constraint."""
    precision = torch.where(valid, variance.reciprocal(), 0)
    sector_precision = (precision @ sector).clamp_min(1e-15)
    beta_center = (precision * beta @ sector / sector_precision) @ sector.T
    centered = beta - beta_center
    beta_direction = precision * centered
    beta_norm = (beta_direction * centered).sum(dim=-1, keepdim=True).clamp_min(1e-15)

    def project(x):
        x = torch.where(valid, x, 0)
        x = x - precision * ((x @ sector / sector_precision) @ sector.T)
        return x - beta_direction * ((x * centered).sum(dim=-1, keepdim=True) / beta_norm)

    w = project(weights)
    # Taper in risk coordinates, not independently on gross after projection.
    for _ in range(3):
        risk = w.square() * variance
        scale = (0.065 * risk.sum(dim=-1, keepdim=True) / risk.clamp_min(1e-25)).clamp(1e-12, 1).sqrt()
        w = project(w * scale)
    w = w / w.abs().sum(dim=-1, keepdim=True).clamp_min(1)
    energy = w.square() * variance
    inside = energy.amax(dim=-1, keepdim=True) <= VARIANCE_CAP * energy.sum(dim=-1, keepdim=True)
    return torch.where(inside, w, 0)


def target(
    alpha: Tensor, previous: Tensor, variance: Tensor, beta: Tensor, valid: Tensor, sector: Tensor, deadband: float
) -> Tensor:
    aims = neutral(0.025 * alpha.double() / variance, variance, beta, valid, sector)
    delta = aims - previous
    update = delta.sign() * (delta.abs() - deadband).relu()
    return neutral(previous + RHO * update, variance, beta, valid, sector)


def correlation_penalty(net: Tensor, baseline: Tensor) -> Tensor:
    x, y = net[..., None] - net.mean(), baseline - baseline.mean(dim=0)
    moment = (x * y).mean(dim=0).square()
    return (moment / (x.square().mean() * y.square().mean(dim=0)).clamp_min(1e-14)).sum()
