"""Exact ALPHA-42 expert fits; independent anchors for each ALPHA-47 native phase."""

from dataclasses import dataclass, replace

import numpy as np
import torch
from torch import Tensor

from bayn_research.data.alpha44 import Panel
from bayn_research.experiments.alpha47_protocol import EXPERTS, LABELS, MIXES, SPEEDS, TRIALS
from bayn_research.models.alpha42_cuda import (
    CudaFitter,
    aim,
    forecast_vol,
    gross_cap,
    project,
    risk_gate,
    risk_share,
    target,
    trades,
)
from bayn_research.models.alpha42_features import CADENCE, ETF_STATES, SEEDS, VOL_TARGET, WARMUP, features
from bayn_research.models.alpha44_book import pillar

DEADBAND = tuple(i for i, (_, rule) in enumerate(TRIALS) if SPEEDS[rule] is None)
LINEAR = tuple(i for i, (_, rule) in enumerate(TRIALS) if SPEEDS[rule] is not None)


def partial_target(raw, previous, basis, available, diagonal, history, rate):
    anchor = project(previous, basis, available)
    trade = project(rate * (raw - anchor), basis, available)
    weights = gross_cap(anchor + trade)
    scale = (VOL_TARGET / forecast_vol(weights, history).clamp(min=1e-6)).clamp(max=1)
    return risk_gate(weights * scale[..., None], diagonal)


def blend(price, quality, tau):
    """Net aim vectors within a seed, before any of the four execution rules."""
    res, tug = price.unbind(dim=1)
    rt, tt = tau.unbind(dim=1)
    aims, bands = {}, {}
    for name, (r, t, x) in MIXES.items():
        aims[name] = r * res + t * tug + x * quality
        bands[name] = (r * rt + t * tt) / (r + t)
    return (
        torch.stack([aims[mix] for mix, _ in TRIALS], dim=1),
        torch.stack([bands[mix] for mix, _ in TRIALS], dim=1),
    )


@dataclass(frozen=True)
class Plan:
    days: Tensor  # (decision ordinal, phase); last row can extend past review
    weights: Tensor  # (ordinal, phase, arm, stock)
    requests: Tensor  # (ordinal, phase, arm)
    sessions: int
    audit: dict

    def replay_targets(self):
        steps, phases = (self.days < self.sessions).nonzero(as_tuple=True)
        dates = self.days[steps, phases]
        targets = torch.zeros(
            (CADENCE, self.weights.shape[2], self.sessions, self.weights.shape[-1]),
            dtype=torch.float64,
            device=self.weights.device,
        )
        mask = self.requests.new_zeros(targets.shape[:-1])
        targets[phases, :, dates] = gross_cap(self.weights[steps, phases].double())
        mask[phases, :, dates] = self.requests[steps, phases]
        return targets.flatten(0, 1), mask.flatten(0, 1)


class Experts:
    def __init__(self, panel: Panel, device: torch.device):
        if device.type != "cuda":
            raise ValueError("ALPHA-47 requires NVIDIA CUDA for fitting and scoring")
        self.panel = panel
        data = features(panel.stocks, panel.spy[:, None], ("SPY",), include_macro=False)
        # PolicyBank draws the (masked) regime layer before gate, residual and score.
        # Zero features of the original width preserve the ALPHA-42 seed streams.
        data = replace(data, macro=np.zeros((len(panel.dates), 30 * len(ETF_STATES)), dtype=np.float32))
        self.book = CudaFitter(data, panel.stocks, panel.dates, device, arms=EXPERTS, cadence=CADENCE)
        self.rate = self.book.stock.new_tensor([SPEEDS[TRIALS[i][1]] for i in LINEAR]).repeat_interleave(len(SEEDS))

    def fit(self, mask):
        price, bands, counts = [], [], []
        for day, end, count in self.book.evaluation_segments(mask):
            with torch.no_grad():
                price.append(self.book.desired(slice(day, end)).unflatten(1, (len(EXPERTS), len(SEEDS))))
                tau = self.book.model.tau().unflatten(1, (len(EXPERTS), len(SEEDS)))
                bands.append(tau.expand(end - day, -1, -1, -1))
            if day > WARMUP:
                counts.append(count)
        return (
            torch.cat(price),
            torch.cat(bands),
            {
                "warmup_decisions": self.book.last_initial_count,
                "last_warmup_decision_index": self.book.last_warmup_decision,
                "refit_decisions": counts,
                "final_tau_bp": (bands[-1][-1, ..., 0] * 10_000).tolist(),
            },
        )

    @torch.no_grad()
    def quality(self, quality):
        rows = slice(WARMUP, None)
        book = self.book
        values = torch.as_tensor(quality[rows], device=book.device)
        ranks = pillar(values.transpose(1, 2), book.available[rows], 2)
        count = ranks.isfinite().sum(dim=-1, keepdim=True).clamp_min(1)
        score = ranks.nan_to_num()
        z = score / (score.square().sum(dim=-1, keepdim=True) / count).clamp_min(1e-12).sqrt()
        return aim(
            (z.float() / book.diagonal[rows])[:, None, :], book.available[rows], book.basis[rows], book.history[rows]
        )

    def propose(self, raw, previous, tau, day):
        book = self.book
        ix = day + WARMUP
        risk = (book.basis[ix], book.available[ix], book.diagonal[ix], book.history[ix])
        result = torch.empty_like(raw)
        result[:, DEADBAND] = target(
            raw[:, DEADBAND].flatten(1, 2),
            previous[:, DEADBAND].flatten(1, 2),
            *risk,
            tau[:, DEADBAND].flatten(1, 2),
        ).unflatten(1, (len(DEADBAND), len(SEEDS)))
        result[:, LINEAR] = partial_target(
            raw[:, LINEAR].flatten(1, 2),
            previous[:, LINEAR].flatten(1, 2),
            *risk,
            self.rate[None, :, None],
        ).unflatten(1, (len(LINEAR), len(SEEDS)))
        return result

    @torch.no_grad()
    def plan(self, raw, bands, *, canonical=False):
        book = self.book
        n, arms, seeds, assets = raw.shape
        rows = torch.arange(n, device=raw.device)
        days = rows[::CADENCE, None] + rows[:CADENCE]
        previous = raw.new_zeros((CADENCE, arms, seeds, assets))
        held = raw.new_zeros((CADENCE, arms, assets))
        weights, requests, anchors = [], [], []
        max_errors = raw.new_zeros(5)
        for days_by_phase in days:
            day = days_by_phase.clamp(max=n - 1)
            available, diagonal, basis = (x[day + WARMUP] for x in (book.available, book.diagonal, book.basis))
            if canonical:
                anchors.append(previous[0])
            proposed = self.propose(raw[day], previous, bands[day], day)
            active = days_by_phase < n
            moved = (proposed - previous).abs().amax(dim=-1) > 1e-6
            previous = torch.where((active[:, None, None] & moved)[..., None], proposed, previous)
            ensemble = risk_gate(proposed.mean(dim=2), diagonal)
            request = active[:, None] & trades(ensemble, held)
            held = torch.where(request[..., None], ensemble, held)
            weights.append(ensemble)
            requests.append(request)
            max_errors = torch.maximum(
                max_errors,
                torch.stack(
                    (
                        ensemble.abs().sum(-1).amax(),
                        ensemble.sum(-1).abs().amax(),
                        (ensemble @ basis.transpose(-1, -2)).abs().amax(),
                        (ensemble * ~available[:, None]).abs().amax(),
                        risk_share(ensemble, diagonal).amax(),
                    )
                ),
            )
        audit = dict(
            zip(("gross", "dollar", "sector_beta", "unavailable", "diagonal_share"), max_errors.tolist(), strict=True)
        )
        plan = Plan(days, torch.stack(weights), torch.stack(requests), n, audit)
        if not canonical:
            return plan, None
        # The unchanged CLI may shift the mask for a stress test. Supply close-known
        # shadows on nondecision rows using the same prior seed targets as phase 0.
        prior = torch.stack(anchors)[rows // CADENCE]
        shadow = self.propose(raw, prior, bands, rows).mean(dim=2)
        shadow = risk_gate(shadow, book.diagonal[WARMUP:])
        shadow[::CADENCE] = plan.weights[:, 0]
        mask = torch.zeros((n, len(LABELS)), dtype=torch.bool, device=raw.device)
        mask[::CADENCE] = plan.requests[:, 0]
        return plan, (gross_cap(shadow.double()).cpu().numpy(), mask.cpu().numpy())
