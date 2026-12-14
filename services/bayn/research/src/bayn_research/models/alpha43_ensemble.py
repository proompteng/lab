"""Causal CUDA features, pillar calibration and staggered concentrated target books."""

from __future__ import annotations

import math
from dataclasses import dataclass

import numpy as np
import torch
from torch.nn import functional as F

from bayn_research.data.alpha39 import SECTIONS, Document
from bayn_research.data.alpha43 import QUALITY
from bayn_research.experiments.alpha43_protocol import CAP, EVAL_START, FIT_START, PURGE, VOL_TARGET, Arm
from bayn_research.models.alpha39_sec_gat import Encoding, _indices

BETA_WINDOW = 126
RISK_WINDOW = 63
MIN_BLEND_OBS = 63


def _windows(values: torch.Tensor, window: int, *, lag: int = 0) -> torch.Tensor:
    prefix = torch.cat((torch.zeros_like(values[:1]), values.cumsum(0)))
    right = (torch.arange(len(values), device=values.device) + 1 - lag).clamp_min(0)
    left = (right - window).clamp_min(0)
    return prefix[right] - prefix[left]


def _ratio(current: torch.Tensor, previous: torch.Tensor) -> torch.Tensor:
    return current / torch.cat((torch.full_like(previous[:1], torch.nan), previous[:-1]))


def _mean(values: torch.Tensor, window: int, fraction: float = 0.8) -> tuple[torch.Tensor, torch.Tensor]:
    observed = torch.isfinite(values)
    n = _windows(observed.to(values.dtype), window)
    mean = _windows(values.nan_to_num(), window) / n.clamp_min(1)
    return mean.masked_fill(n < math.ceil(window * fraction), torch.nan), n


def _rank(values: torch.Tensor) -> torch.Tensor:
    # Midrank ties rather than turning a constant feature into symbol-order alpha.
    ordered, indices = values.nan_to_num(nan=torch.inf).sort(dim=1, stable=True)
    n = values.shape[1]
    k = torch.arange(n, device=values.device).view(1, n, 1).expand_as(indices)
    boundary = torch.ones_like(indices[:, :1], dtype=torch.bool)
    changed = ordered[:, 1:] != ordered[:, :-1]
    left = torch.where(torch.cat((boundary, changed), dim=1), k, 0).cummax(1).values
    right = torch.where(torch.cat((changed, boundary), dim=1), k, n - 1).flip((1,)).cummin(1).values.flip((1,))
    mid = (left + right).to(values.dtype) * 0.5
    valid = torch.isfinite(values)
    counts = valid.sum(dim=1, keepdim=True)
    ranks = 2 * mid.scatter(1, indices, mid) / (counts - 1).clamp_min(1) - 1
    return ranks.masked_fill(~valid | (counts < 2), torch.nan)


def _pillars(features: torch.Tensor, minimum: int) -> torch.Tensor:
    available = torch.isfinite(features).sum(-1)
    return torch.nanmean(_rank(features), dim=-1).masked_fill(available < minimum, torch.nan)


def filing_features(dates: np.ndarray, symbols: np.ndarray, docs: tuple[Document, ...], encoded: Encoding):
    latest, _, yoy, qoq = _indices(dates, symbols, docs)
    embed = encoded.vectors
    device = embed.device
    latest = torch.as_tensor(np.vstack((np.full_like(latest[:1], -1), latest[:-1])), device=device)
    sections = [SECTIONS.index(key) for key in ("mda", "risk", "business")]
    current = embed[:, sections]
    sentiment = encoded.sentiment[:, sections, 0]
    deltas = []
    for pairs in (yoy, qoq):
        ix = torch.as_tensor(pairs, device=device)
        previous = current[ix.clamp_min(0)]
        comparable = torch.isfinite(current[..., 0]) & torch.isfinite(previous[..., 0]) & (ix[:, None] >= 0)
        # Low displacement and improving FinBERT sentiment both rank higher.
        similarity = F.cosine_similarity(current, previous, dim=-1)
        mood = sentiment - sentiment[ix.clamp_min(0)]
        deltas.append(torch.stack((similarity, mood), dim=-1).masked_fill(~comparable[..., None], torch.nan))
    averages = torch.nanmean(torch.stack(deltas), dim=0).flatten(1)
    rows = torch.arange(len(dates), device=device)[:, None]
    # Lagged, independent section states: a 10-Q does not wipe the last comparable Business section.
    sources = []
    for section in range(len(sections)):
        valid = torch.isfinite(averages[:, 2 * section])[latest.clamp_min(0)] & (latest >= 0)
        change = torch.cat((torch.ones_like(valid[:1]), latest[1:] != latest[:-1]))
        event = torch.where(change & valid, rows, -1).cummax(0).values
        ix = latest.gather(0, event.clamp_min(0))
        # 63 sessions of MD&A/risk; annual Business can persist for 126 sessions.
        live = (event >= 0) & (rows - event < (126 if section == 2 else 63))
        sources.append(
            averages[ix.clamp_min(0), 2 * section : 2 * section + 2].masked_fill(~live[..., None], torch.nan)
        )
    return torch.cat(sources, dim=-1).to(dtype=torch.float64)


def _residuals(raw: torch.Tensor, market: torch.Tensor, membership: torch.Tensor) -> torch.Tensor:
    valid = torch.isfinite(raw)
    clean = raw.nan_to_num()
    counts = valid.to(raw.dtype) @ membership
    sums = clean @ membership
    residual = torch.full_like(raw, torch.nan)
    for start in range(0, raw.shape[1], 12):
        sl = slice(start, start + 12)
        y = clean[:, sl]
        m = membership[sl]
        sector_counts = counts[:, None] - valid[:, sl, None] * m
        peer = (sums[:, None] - y[..., None] * m) / sector_counts.clamp_min(1)
        factors = torch.cat((market[:, None, None].expand(*y.shape, 1), peer), dim=-1)
        usable = valid[:, sl] & (sector_counts > 0).all(-1) & torch.isfinite(market[:, None])
        x = torch.where(usable[..., None], factors, 0)
        y = torch.where(usable, y, 0)
        n = _windows(usable.to(raw.dtype), BETA_WINDOW, lag=1)
        nx = n.clamp_min(1)[..., None]
        sx = _windows(x, BETA_WINDOW, lag=1)
        sy = _windows(y, BETA_WINDOW, lag=1)
        xx = _windows(x[..., :, None] * x[..., None, :], BETA_WINDOW, lag=1)
        xy = _windows(x * y[..., None], BETA_WINDOW, lag=1)
        eye = torch.eye(x.shape[-1], device=x.device, dtype=x.dtype)
        gram = xx - (sx[..., :, None] * sx[..., None, :]) / nx[..., None]
        # Tiny fixed diagonal regularization only resolves collinearity and cold empty windows.
        cov = xy - sx * sy[..., None] / nx
        chol = torch.linalg.cholesky_ex(gram + 1e-9 * eye).L
        coef = torch.cholesky_solve(cov[..., None], chol).squeeze(-1)
        pred = sy / nx.squeeze(-1) + ((x - sx / nx) * coef).sum(-1)
        residual[:, sl] = (y - pred).masked_fill(~usable | (n < 100), torch.nan)
    return residual


def _technical(bars: torch.Tensor, spy: torch.Tensor, sector: torch.Tensor):
    close, opened = bars[..., 3], bars[..., 0]
    raw, market = _ratio(close, close) - 1, _ratio(spy, spy) - 1
    resid = _residuals(raw, market, sector)
    momentum = [_mean(resid, h)[0] * h for h in (63, 126, 252)]
    highest = F.max_pool1d(F.pad(close.T.nan_to_num(nan=-torch.inf), (251, 0), value=-torch.inf)[None], 252, stride=1)[
        0
    ].T
    coverage = _windows(torch.isfinite(close).to(close.dtype), 252)
    high = (close / highest).masked_fill(coverage < 202, torch.nan)
    mean, _ = _mean(resid, 63)
    square_mean, _ = _mean(resid.square(), 63)
    low_vol = -(square_mean - mean.square()).clamp_min(0).sqrt()
    spread, _ = _mean(_ratio(opened, close).log() - (close / opened).log(), 63)
    return torch.stack((*momentum, high, low_vol, spread), dim=-1), raw, market


def _market_beta(raw: torch.Tensor, market: torch.Tensor) -> torch.Tensor:
    valid = torch.isfinite(raw) & torch.isfinite(market[:, None])
    x, y = torch.where(valid, market[:, None], 0), raw.nan_to_num()
    n = _windows(valid.to(raw.dtype), BETA_WINDOW)
    sx, sy, xx, xy = (_windows(item, BETA_WINDOW) for item in (x, y, x.square(), x * y))
    variance = xx - sx.square() / n.clamp_min(1)
    covariance = xy - sx * sy / n.clamp_min(1)
    return (covariance / variance).masked_fill((n < 100) | (variance <= 1e-10), torch.nan)


def _fit(
    blend: torch.Tensor, opened: torch.Tensor, train: torch.Tensor
) -> tuple[torch.Tensor, torch.Tensor, torch.Tensor]:
    # Signal on t close, labels are t+1 open to t+2 open and mature at t+2.
    pos = blend.nan_to_num()
    pos = pos - torch.where(
        torch.isfinite(blend), pos.sum(1, keepdim=True) / torch.isfinite(blend).sum(1, keepdim=True).clamp_min(1), 0
    )
    pos = pos / pos.abs().sum(1, keepdim=True).clamp_min(1e-10)
    realized = opened[2:] / opened[1:-1] - 1
    coverage = (pos[:-2].abs() * torch.isfinite(realized[..., None])).sum(1)
    observations = (pos[:-2] * realized.nan_to_num()[..., None]).sum(1)
    signal = torch.arange(len(train) - 2, device=train.device)
    usable = train[:-2] & train[1:-1] & train[2:] & (signal >= FIT_START) & (coverage >= 0.90).all(-1)
    mature = F.pad(torch.where(usable[:, None], observations, 0), (0, 0, 2, 0))
    n = F.pad(usable.to(blend.dtype), (2, 0)).cumsum(0)
    mean = mature.cumsum(0) / n.clamp_min(1)[:, None]
    cov = (mature[..., :, None] * mature[..., None, :]).cumsum(0) / n.clamp_min(1)[:, None, None]
    cov = cov - mean[..., :, None] * mean[..., None, :]
    sd = cov.diagonal(dim1=-2, dim2=-1).clamp_min(1e-8).sqrt()
    precision = sd.reciprocal()
    corr = cov * precision[..., :, None] * precision[..., None, :]
    ident = torch.eye(blend.shape[-1], dtype=blend.dtype, device=blend.device)
    shrink = 0.25
    regularized = (1 - shrink) * corr + shrink * ident
    # Long-only pillar blend, with a fixed shrinkage ridge before solving inverse correlation.
    mult = torch.cholesky_solve(torch.ones_like(sd[..., None]), torch.linalg.cholesky_ex(regularized).L)
    ridge = mult.squeeze(-1).clamp_min(0) * precision
    return precision / precision.sum(-1, keepdim=True), ridge / ridge.sum(-1, keepdim=True), n


def _tails(score: torch.Tensor, allowed: torch.Tensor, previous: torch.Tensor, k: int) -> torch.Tensor:
    n = score.shape[-1]
    buffer = math.ceil(1.5 * k)
    sides = []
    order = torch.arange(n, device=score.device).expand_as(score)
    live = allowed.sum(-1, keepdim=True) >= 2 * buffer
    for sign in (1, -1):
        perm = (sign * score).masked_fill(~allowed, -torch.inf).argsort(dim=-1, descending=True, stable=True)
        ranks = torch.zeros_like(perm).scatter(-1, perm, order)
        preferred = ranks - n * ((ranks < buffer) & (previous * sign > 0))
        idx = preferred.argsort(dim=-1, stable=True)[..., :k]
        side = torch.zeros_like(score).scatter(-1, idx, 1.0) * live
        sides.append(side)
    return (sides[0] - sides[1]) / (2 * k)


def neutral_book(aim: torch.Tensor, beta: torch.Tensor) -> torch.Tensor:
    """Preserve signs and support. Use maximum feasible gross, then interpolate to beta zero."""
    long, short = aim > 0, aim < 0
    count = torch.minimum(long.sum(-1, keepdim=True), short.sum(-1, keepdim=True))
    budget = (count.to(aim.dtype) * CAP).clamp_max(0.5)
    r = torch.arange(aim.shape[-1], device=aim.device, dtype=aim.dtype)
    beta = beta.nan_to_num()

    def order(side, sign):
        return (beta * sign).masked_fill(~side, torch.inf).argsort(dim=-1, stable=True)

    ll, lh = order(long, 1), order(long, -1)
    sl, sh = order(short, 1), order(short, -1)
    # The minimum and negative maximum beta of a capped book are convex, piecewise linear
    # in its side budget. Their zero crossings bound the last feasible gross.
    for a, b, sign in ((ll, sh, 1), (lh, sl, -1)):
        slope = sign * (beta.gather(-1, a) - beta.gather(-1, b))
        level = (CAP * slope).cumsum(-1)
        prior = F.pad(level[..., :-1], (1, 0))
        crossing = (r < count) & (level > 0) & (prior <= 0) & (slope > 0)
        root = CAP * r - prior / torch.where(crossing, slope, 1)
        budget = torch.minimum(budget, root.masked_fill(~crossing, torch.inf).amin(-1, keepdim=True).clamp_min(0))

    def base(side, magnitude):
        requested = magnitude / magnitude.sum(-1, keepdim=True).clamp_min(1e-12) * budget
        clipped = requested.clamp_max(CAP)
        headroom = torch.where(side, CAP - clipped, 0)
        missing = budget - clipped.sum(-1, keepdim=True)
        return clipped + missing * headroom / headroom.sum(-1, keepdim=True).clamp_min(1e-12)

    base_book = base(long, aim.clamp_min(0)) - base(short, (-aim).clamp_min(0))
    ladder = (budget - CAP * r).clamp(0, CAP)
    error = (base_book * beta).sum(-1, keepdim=True)
    pos = torch.where(error > 0, ll, lh)
    neg = torch.where(error > 0, sh, sl)
    edge = torch.zeros_like(aim).scatter(-1, pos, ladder) - torch.zeros_like(aim).scatter(-1, neg, ladder)
    edge_error = (edge * beta).sum(-1, keepdim=True)
    share = (error.abs() / (error - edge_error).abs().clamp_min(1e-15)).clamp_max(1)
    w = base_book + share * (edge - base_book)
    # Suppress numerical dust, but do not drop real positions that establish neutrality.
    return torch.where(budget > 1e-10, w, 0)


@dataclass(frozen=True)
class Paths:
    weights: torch.Tensor
    reviews: torch.Tensor
    risk: dict


class Study:
    def __init__(self, bars, spy, membership, accounting, filing):
        self.bars = bars
        tech, self.returns, market = _technical(bars, spy, membership)
        self.beta = _market_beta(self.returns, market)
        self.rank = torch.stack(
            (
                _pillars(accounting[..., : len(QUALITY)], 3),
                _pillars(filing, 2),
                _pillars(accounting[..., len(QUALITY) :], 1),
                _pillars(tech, 4),
            ),
            dim=-1,
        )
        self.allowed = (
            torch.isfinite(bars[..., 3])
            & torch.isfinite(self.beta)
            & (torch.isfinite(self.rank).sum(-1) >= 2)
            & torch.isfinite(self.rank[..., 3])
        )
        self._fits = {}

    def calibration(self, evaluated_train: np.ndarray):
        key = evaluated_train.tobytes()
        if key not in self._fits:
            train = np.r_[np.ones(EVAL_START - PURGE, dtype=bool), np.zeros(PURGE, dtype=bool), evaluated_train]
            precision, ridge, n = _fit(self.rank, self.bars[..., 0], torch.as_tensor(train, device=self.bars.device))
            if n[EVAL_START].item() < MIN_BLEND_OBS:
                raise ValueError(f"insufficient mature warmup observations: {int(n[EVAL_START])}")
            self._fits[key] = precision, ridge, n
        return self._fits[key]

    def paths(self, arm: Arm, train: np.ndarray, phases: int) -> Paths:
        precision, ridge, n = self.calibration(train)
        mix = precision if arm.weighting == "precision" else ridge
        scores = (self.rank.nan_to_num() * mix[:, None]).sum(-1)
        length, assets = self.allowed.shape
        offsets = torch.arange(phases, device=scores.device)
        target = scores.new_zeros((phases, length - EVAL_START, assets))
        mask = torch.zeros(target.shape[:2], device=scores.device, dtype=torch.bool)
        cohorts = [torch.zeros_like(target[:, 0]) for _ in range(arm.tranches)]
        risk = []
        risk_offsets = torch.arange(1 - RISK_WINDOW, 1, device=scores.device)
        for j, start in enumerate(range(EVAL_START, length - 1, arm.step)):
            rows = start + offsets
            safe = rows.clamp_max(length - 1)
            active = rows < length - 1
            slot = j % arm.tranches
            eligible = self.allowed[safe]
            cohorts[slot] = _tails(scores[safe], eligible, cohorts[slot], arm.k)
            netted = torch.stack(cohorts).mean(0)
            beta = self.beta[safe].nan_to_num()
            projected = neutral_book(netted.masked_fill(~eligible, 0), beta)
            history = self.returns[safe[:, None] + risk_offsets]
            realized = (history.nan_to_num() * projected[:, None]).sum(-1)
            usable = (torch.isfinite(history) | (projected[:, None] == 0)).all(-1)
            count = usable.sum(-1)
            value = realized.masked_fill(~usable, 0)
            variance = (value.square().sum(-1) - value.sum(-1).square() / count.clamp_min(1)) / (count - 1).clamp_min(1)
            forecast = (252 * variance.clamp_min(0)).sqrt()
            scale = (VOL_TARGET / forecast.clamp_min(1e-9)).clamp_max(1).masked_fill(count < 40, 0)
            w = projected * scale[:, None]
            # Ramp distinct tranches rather than normalizing one launch tranche into the whole book.
            w = w * (min(j + 1, arm.tranches) / arm.tranches)
            target[offsets[active], rows[active] - EVAL_START] = w[active]
            mask[offsets[active], rows[active] - EVAL_START] = True
            risk.append(
                torch.stack(
                    (
                        w.abs().sum(-1),
                        w.abs().amax(-1),
                        w.sum(-1).abs(),
                        (w * beta).sum(-1).abs(),
                        (w != 0).sum(-1),
                        forecast * scale,
                    ),
                    dim=-1,
                )[active]
            )
        # Return the current aim on unreviewed sessions for canonical timing stresses.
        days = torch.arange(mask.shape[1], device=scores.device)[None, :].expand_as(mask)
        last = torch.where(mask, days, 0).cummax(1).values
        target = target.gather(1, last[..., None].expand_as(target))
        observed = torch.cat(risk)
        maxi = observed.amax(0).tolist()
        if not np.isfinite(maxi).all() or maxi[0] > 1 + 1e-12 or maxi[1] > CAP + 1e-12 or max(maxi[2:4]) > 1e-10:
            raise ValueError(f"infeasible ALPHA-43 target: {maxi}")
        valid = observed[:, 0] > 1e-10
        return Paths(
            target,
            mask,
            {
                **dict(
                    zip(("gross", "name_cap", "dollar_abs", "beta_abs", "names", "forecast_vol"), maxi, strict=True)
                ),
                "cash_reviews": int((~valid).sum()),
                "median_noncash_gross": float(observed[valid, 0].median()),
                "warmup_mature_observations": int(n[EVAL_START]),
            },
        )
