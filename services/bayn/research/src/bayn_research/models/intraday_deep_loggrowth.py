"""Small cross-sectional models fit by chronological, purged log-growth optimization."""

from __future__ import annotations

import math
from dataclasses import dataclass

import numpy as np
import torch

from bayn_research.kernels.intraday_loggrowth_ops import cost_aware_log_growth

HOLD = 10
REFIT = 126
WINDOW = 756
MIN_EVENTS = 14
SEEDS = (25, 125, 225)
COST = 5 / 10_000
ANNUAL_BORROW = 0.005
MAX_VARIANCE_SHARE = 0.20
ARCHITECTURES = {"linear": 1, "bilinear": 2, "attention": 4}
EXCLUSIONS = {
    "all": frozenset(),
    "ex-mstr": frozenset({"MSTR"}),
    "ex-top3": frozenset({"MSTR", "TSLA", "NVDA"}),
}
# Fixed before scoring. Seeds are ensemble constituents, not post-sweep choices.
TRIAL_GRID = {
    f"25{track}-{arch}-{subset}": (track, arch, subset)
    for track in ("A", "B")
    for arch in ARCHITECTURES
    for subset in EXCLUSIONS
}


@dataclass(frozen=True)
class Design:
    x: torch.Tensor
    risk: torch.Tensor
    beta: torch.Tensor
    eligible: torch.Tensor

    def __getitem__(self, rows) -> Design:
        return Design(self.x[rows], self.risk[rows], self.beta[rows], self.eligible[rows])


def trail_mean(x: torch.Tensor, window: int, min_count: int) -> torch.Tensor:
    """Same-row trailing mean; consumers lag when they decide before the bar closes."""
    pad = x.new_full((window - 1, *x.shape[1:]), torch.nan)
    frames = torch.cat((pad, x)).unfold(0, window, 1)
    valid = frames.isfinite()
    count = valid.sum(-1)
    return (frames.where(valid, 0).sum(-1) / count.clamp_min(1)).where(count >= min_count, torch.nan)


def lag(x: torch.Tensor) -> torch.Tensor:
    return torch.cat((x[:1].new_full(x[:1].shape, torch.nan), x[:-1]))


def gk20(open_: torch.Tensor, high: torch.Tensor, low: torch.Tensor, close: torch.Tensor) -> torch.Tensor:
    variance = 0.5 * (high / low).log().square() - (2 * math.log(2) - 1) * (close / open_).log().square()
    return lag(trail_mean(variance.clamp_min(0), 20, 15).sqrt()).clamp_min(0.004)


def standardize(x: torch.Tensor, eligible: torch.Tensor) -> torch.Tensor:
    valid = x.isfinite() & eligible[..., None]
    count = valid.sum(-2, keepdim=True).clamp_min(1)
    centered = (x - x.where(valid, 0).sum(-2, keepdim=True) / count).where(valid, 0)
    scale = (centered.square().sum(-2, keepdim=True) / count).clamp_min(1e-12).sqrt()
    return (centered / scale).clamp(-4, 4)


def _scores(theta: torch.Tensor, x: torch.Tensor, eligible: torch.Tensor, architecture: str) -> torch.Tensor:
    blocks = ARCHITECTURES[architecture]
    parts = torch.einsum("pkf,taf->pkta", theta.reshape(len(theta), blocks, x.shape[-1]), x)
    if architecture == "linear":
        return parts[:, 0]
    if architecture == "bilinear":
        return parts[:, 0] + parts[:, 1] * x[..., 0]
    # One cross-sectional attention head. Only today's already observed assets can affect the context.
    keys = parts[:, 2].masked_fill(~eligible, -1e4)
    context = (keys.softmax(dim=-1) * parts[:, 3]).sum(dim=-1, keepdim=True)
    return parts[:, 0] + parts[:, 1] * context


def weights(theta: torch.Tensor, d: Design, architecture: str, *, hedged: bool) -> torch.Tensor:
    """Inverse-GK allocation with matched equity legs and a hard diagonal-variance limit.

    A book whose hedge or name concentration breaches the limit stays flat. Covariance
    concentration is a separate realized-path diagnostic, not implied by this bound.
    """
    eligible = d.eligible[..., :-1]
    scores = _scores(theta, d.x[..., :-1, :], eligible, architecture)
    centered = scores - scores.where(eligible, 0).sum(-1, keepdim=True) / eligible.sum(-1, keepdim=True).clamp_min(1)
    # Smooth sizing on either side of zero; no train-only cross-sectional ranks or future normalizers.
    scaled = centered.tanh().where(eligible, 0) / d.risk[..., :-1].nan_to_num(nan=1)
    long = scaled.clamp_min(0)
    short = (-scaled).clamp_min(0)
    ls, ss = long.sum(-1, keepdim=True), short.sum(-1, keepdim=True)
    matched = (ls > 1e-8) & (ss > 1e-8)
    stock = 0.35 * (long / ls.clamp_min(1e-8) - short / ss.clamp_min(1e-8)).where(matched, 0)
    hedge = -(stock * d.beta[..., :-1]).sum(-1, keepdim=True) if hedged else torch.zeros_like(stock[..., :1])
    book = torch.cat((stock, hedge), dim=-1)
    book = book * (0.85 / book.abs().sum(-1, keepdim=True).clamp_min(0.85))
    contribution = (book * d.risk.nan_to_num(nan=1)).square()
    variance = contribution.sum(-1, keepdim=True)
    concentration_ok = contribution.amax(-1, keepdim=True) <= MAX_VARIANCE_SHARE * variance
    hedge_ok = d.eligible[..., -1:] | (hedge == 0)
    return book.where(concentration_ok & hedge_ok, 0)


def label_rows(mask: np.ndarray, start: int, end: int, *, horizon: int) -> tuple[np.ndarray, np.ndarray]:
    """Eligible event rows and terminal flags, with all label endpoints in one train run."""
    if mask.ndim != 1 or mask.dtype != np.bool_ or not 0 <= start <= end <= len(mask) or not 0 <= horizon <= HOLD:
        raise ValueError("invalid walk-forward mask, clock or label horizon")
    rows = np.arange(0, end - max(1, horizon), HOLD)
    if horizon == 0:
        rows = np.arange(0, end, HOLD)
    rows = rows[rows >= start]
    prefix = np.r_[0, np.cumsum(~mask)]
    admitted = prefix[rows + horizon + 1] == prefix[rows]
    contiguous = admitted & np.r_[admitted[1:], False] if len(rows) else admitted
    return rows[admitted], ~contiguous[admitted]


def _fit(
    d: Design,
    realized: torch.Tensor,
    borrow: torch.Tensor,
    masks: np.ndarray,
    cutoff: int,
    architecture: str,
    *,
    hedged: bool,
) -> torch.Tensor:
    """Parallel independent Adam fits across every fold and seed for a walk-forward cut."""
    width = d.x.shape[-1] * ARCHITECTURES[architecture]
    initial = torch.stack(
        [0.06 * torch.randn(width, generator=torch.Generator().manual_seed(seed)) for seed in SEEDS],
    ).to(d.x)
    train = [label_rows(mask, max(0, cutoff - WINDOW), cutoff, horizon=0 if hedged else HOLD) for mask in masks]
    rows = np.unique(np.concatenate([r for r, _ in train]))
    out = d.x.new_zeros((len(masks), len(SEEDS), width))
    if not len(rows) or all(len(r) < MIN_EVENTS for r, _ in train):
        return out
    admit = np.zeros((len(masks), len(rows)), dtype=bool)
    terminal = np.zeros_like(admit)
    for idx, (r, last) in enumerate(train):
        if len(r) >= MIN_EVENTS:
            order = np.searchsorted(rows, r)
            admit[idx, order], terminal[idx, order] = True, last
    valid = torch.as_tensor(admit, device=d.x.device).repeat_interleave(len(SEEDS), dim=0)
    liquidate = torch.as_tensor(terminal, device=d.x.device).repeat_interleave(len(SEEDS), dim=0)
    # The union may skip an event in every mask. A gap must start from cash even in that case.
    consecutive = torch.as_tensor(np.r_[False, np.diff(rows) == HOLD], device=d.x.device)
    previous_valid = torch.roll(valid, 1, dims=1) & consecutive & valid
    idx = torch.as_tensor(rows, device=d.x.device)
    block = d[idx]
    theta = initial.repeat(len(masks), 1).requires_grad_()
    optim = torch.optim.Adam((theta,), lr=0.025)
    for _ in range(36):
        optim.zero_grad()
        w = weights(theta, block, architecture, hedged=hedged)
        prev = torch.zeros_like(w) if hedged else torch.roll(w, 1, dims=1).where(previous_valid[..., None], 0)
        # Do not use split-excluded periods even in the turnover term.
        w = w.where(valid[..., None], 0)
        growth = cost_aware_log_growth(
            w, prev, realized[idx], cost=COST, borrow=borrow[idx], liquidate=True if hedged else liquidate
        )
        losses = -(growth.sum(-1) / valid.sum(-1).clamp_min(1)) + 0.0025 * theta.square().sum(-1)
        losses.sum().backward()
        optim.step()
    if not theta.isfinite().all():
        raise ValueError("non-finite training state: check label prices and log-growth domain")
    return theta.detach().reshape(out.shape).where(valid.any(dim=-1).reshape(*out.shape[:2], 1), 0)


def fit_walk_forward(
    d: Design,
    realized: torch.Tensor,
    borrow: torch.Tensor,
    masks: np.ndarray,
    architecture: str,
    *,
    hedged: bool,
) -> torch.Tensor:
    """At cut t fit only marked intervals ending before t; apply unchanged until the next cut."""
    return torch.stack(
        [_fit(d, realized, borrow, masks, t, architecture, hedged=hedged) for t in range(0, len(d.x), REFIT)]
    )


def predict_path(d: Design, fits: torch.Tensor, architecture: str, *, hedged: bool) -> torch.Tensor:
    """Score all decision days, retaining independent fit-mask paths."""
    if fits.ndim != 4 or fits.shape[2] != len(SEEDS) or len(fits) != math.ceil(len(d.x) / REFIT):
        raise ValueError("checkpoint does not cover every walk-forward window and ensemble seed")
    paths = []
    for t, theta in enumerate(fits):
        block = d[t * REFIT : (t + 1) * REFIT]
        member = weights(theta.flatten(0, 1), block, architecture, hedged=hedged)
        book = member.reshape(theta.shape[0], theta.shape[1], *member.shape[1:]).mean(dim=1)
        # Averaging risk-capped members can cancel other names and reintroduce a concentrated name.
        variance = (book * block.risk.nan_to_num(nan=1)).square()
        ok = variance.amax(-1, keepdim=True) <= MAX_VARIANCE_SHARE * variance.sum(-1, keepdim=True)
        paths.append(book.where(ok, 0))
    return torch.cat(paths, dim=1)
