"""Independent price experts and a shared, neutral proximal book for each phase."""

from dataclasses import dataclass

import numpy as np
import torch
from torch import Tensor

from bayn_research.data.alpha44 import Panel
from bayn_research.experiments.alpha46_protocol import ARMS, PHASE_BOOKS, REGIMES
from bayn_research.models.alpha42_cuda import CudaFitter, aim, risk_gate, risk_share, target, trades
from bayn_research.models.alpha42_features import GROSS_LIMIT, MAX_DIAGONAL_SHARE, SEEDS, WARMUP, Arm, features
from bayn_research.models.alpha44_book import pillar

ENSEMBLE = len(SEEDS)  # Last variant; preceding slots are the paired, fixed seed paths.
VARIANTS = ENSEMBLE + 1


@dataclass(frozen=True)
class Risk:
    available: Tensor
    basis: Tensor
    history: Tensor
    diagonal: Tensor

    def take(self, days) -> "Risk":
        return Risk(self.available[days], self.basis[days], self.history[days], self.diagonal[days])

    def allocate(self, raw, previous, tau):
        return target(raw, previous, self.basis, self.available, self.diagonal, self.history, tau)


def blend_aims(price, quality, tau, regime_indices, mix):
    """Average aim vectors, not scores, returns or pre-executed expert books."""
    price_mix = mix[:, :2]
    raw = (price[:, regime_indices] * price_mix[None, :, :, None, None]).sum(dim=2)
    raw = raw + quality[:, None, None, :] * mix[None, :, 2, None, None]
    # Quality has no calibrated band of its own. A 30% quality allocation does
    # not silently shrink the effective threshold to 70% of the registered band.
    band_mix = price_mix / price_mix.sum(dim=-1, keepdim=True)
    bands = (tau[:, regime_indices] * band_mix[None, :, :, None, None]).sum(dim=2)
    return raw, bands


def price_arms(regimes):
    return tuple(
        Arm(
            ("tug" if tug else "residual") + ":" + regime.name,
            tug,
            not tug,
            False,
            regime.tau_bp,
            regime.penalty,
        )
        for regime in regimes
        for tug in (False, True)
    )


class Experts:
    def __init__(self, panel: Panel, device: torch.device):
        if device.type != "cuda":
            raise ValueError("ALPHA-46 requires CUDA for policy training and scoring")
        data = features(panel.stocks, panel.spy[:, None], ("SPY",), include_macro=False, basis_dtype=np.float64)
        self.device = device
        self.days = len(panel.dates) - WARMUP
        self.risk = Risk(
            torch.as_tensor(data.available[WARMUP:], device=device),
            torch.as_tensor(data.basis[WARMUP:], device=device),
            torch.as_tensor(np.ascontiguousarray(data.risk_history[WARMUP:]), device=device, dtype=torch.float64),
            torch.as_tensor(data.diagonal_vol[WARMUP:], device=device, dtype=torch.float64),
        )
        self.banks = []
        for cadence in dict.fromkeys(regime.cadence for regime in REGIMES):
            regimes = tuple(r for r in REGIMES if r.cadence == cadence)
            self.banks.append(
                (
                    regimes,
                    CudaFitter(data, panel.stocks, panel.dates, device, arms=price_arms(regimes), cadence=cadence),
                )
            )
        self.mix = self.risk.basis.new_tensor([arm.mix for arm in ARMS])
        self.regime_indices = [REGIMES.index(arm.regime) for arm in ARMS]

    def price(self, fit):
        aims, bands, audit, checkpoint = [], [], {}, {}
        for regimes, bank in self.banks:
            batch_aim, batch_band, refits = [], [], []
            for day, end, count in bank.evaluation_segments(fit):
                with torch.no_grad():
                    risk = self.risk.take(slice(day - WARMUP, end - WARMUP))
                    scores = bank.model(bank.stock[day:end], bank.macro[day:end], risk.available).double()
                    desired = aim(scores / risk.diagonal[:, None], risk.available, risk.basis, risk.history)
                    batch_aim.append(desired.reshape(end - day, len(regimes), 2, ENSEMBLE, -1))
                    tau = bank.model.tau().double().reshape(1, len(regimes), 2, ENSEMBLE, 1)
                    batch_band.append(tau.expand(end - day, -1, -1, -1, -1))
                    refits.append(count)
            name = f"R{bank.cadence}"
            audit[name] = {
                "expert_regimes": [r.name for r in regimes],
                "warmup_decisions": bank.last_initial_count,
                "refits_with_new_labels": sum(count > 0 for count in refits),
                "last_warmup_decision_index": bank.last_warmup_decision,
                "final_tau_bp": (batch_band[-1][-1, ..., 0] * 10_000).tolist(),
            }
            checkpoint.update({f"{name}_{key}": value.detach() for key, value in bank.model.named_parameters()})
            aims.append(torch.cat(batch_aim))
            bands.append(torch.cat(batch_band))
        return torch.cat(aims, dim=1), torch.cat(bands, dim=1), audit, checkpoint

    @torch.no_grad()
    def quality(self, data):
        quality = torch.as_tensor(data[WARMUP:], device=self.device)
        scores = pillar(quality.transpose(1, 2), self.risk.available, 2).nan_to_num()
        return aim(scores[:, None], self.risk.available, self.risk.basis, self.risk.history)[:, 0]

    def blend(self, raw, quality, tau):
        return blend_aims(raw, quality, tau, self.regime_indices, self.mix)


@dataclass(frozen=True)
class Plan:
    days: Tensor  # (native path, decision ordinal), right padded past the calendar
    weights: Tensor  # (native path, variant, decision ordinal, stock)
    requests: Tensor  # (native path, variant, decision ordinal)
    sessions: int

    def replay_targets(self):
        """Expand sparse decisions only at the existing CUDA opening-replay boundary."""
        phases, variants, _, assets = self.weights.shape
        targets = self.weights.new_zeros((phases, variants, self.sessions, assets))
        mask = self.requests.new_zeros(targets.shape[:-1])
        rows, steps = (self.days < self.sessions).nonzero(as_tuple=True)
        days = self.days[rows, steps]
        targets[rows, :, days] = self.weights[rows, :, steps]
        mask[rows, :, days] = self.requests[rows, :, steps]
        return targets.flatten(0, 1), mask.flatten(0, 1)

    def canonical(self, desired, bands, risk):
        """Use genuine phase-zero requests; non-review rows are close-known shadows."""
        phase_zero = [i for i, (_, offset) in enumerate(PHASE_BOOKS) if offset == 0]
        cadence = self.days.new_tensor([arm.regime.cadence for arm in ARMS])
        indices = torch.arange(self.sessions, device=self.days.device)
        ordinal = indices[:, None] // cadence
        step = indices[:, None] % cadence == 0
        requested = self.weights[phase_zero].permute(2, 0, 1, 3)
        requests = self.requests[phase_zero, ENSEMBLE].T
        arms = torch.arange(len(ARMS), device=indices.device)
        prior = requested[(ordinal - 1).clamp_min(0), arms, :ENSEMBLE]
        prior = torch.where(ordinal[..., None, None] > 0, prior, 0.0)
        shadow = risk.allocate(desired.flatten(1, 2), prior.flatten(1, 2), bands.flatten(1, 2)).reshape_as(desired)
        shadow = risk_gate(shadow.mean(dim=2), risk.diagonal)
        shadow = torch.where(step[..., None], requested[ordinal, arms, ENSEMBLE], shadow)
        return shadow.cpu().numpy(), (step & requests[ordinal, arms]).cpu().numpy()


@torch.no_grad()
def plan(desired, bands, risk, *, audit=False):
    count, _, _, assets = desired.shape
    arm, offset = desired.new_tensor(PHASE_BOOKS, dtype=torch.long).T
    cadence = desired.new_tensor([a.regime.cadence for a in ARMS], dtype=torch.long)[arm]
    shortest = min(a.regime.cadence for a in ARMS)
    ordinals = torch.arange((count + shortest - 1) // shortest, device=desired.device)
    days = offset[:, None] + cadence[:, None] * ordinals
    previous = desired.new_zeros((len(PHASE_BOOKS), VARIANTS, assets))
    weights, requests = [], []
    maxima = desired.new_zeros(5)
    for ordinal in range(days.shape[1]):
        day = days[:, ordinal]
        active = day < count
        day = day.clamp(max=count - 1)
        constraints = risk.take(day)
        proposed_seeds = constraints.allocate(desired[day, arm], previous[:, :ENSEMBLE], bands[day, arm])
        # As in ALPHA-42, the ensemble averages constrained seed proposals before previewing
        # one physical fill. Each seed applied its deadband only after expert netting.
        ensemble = risk_gate(proposed_seeds.mean(dim=1, keepdim=True), constraints.diagonal)
        proposals = torch.cat((proposed_seeds, ensemble), dim=1)
        moved = active[:, None] & (trades(proposals, previous) | (ordinal == 0))
        previous = torch.where(moved[..., None], proposals, previous)
        weights.append(previous)
        requests.append(moved)
        if audit:
            sent = torch.where(moved[..., None], previous, 0.0)
            values = torch.stack(
                (
                    sent.abs().sum(dim=-1).amax(),
                    sent.sum(dim=-1).abs().amax(),
                    (sent @ constraints.basis.transpose(-1, -2)).abs().amax(),
                    (sent * ~constraints.available[:, None]).abs().amax(),
                    risk_share(sent, constraints.diagonal).amax(),
                )
            )
            maxima = torch.maximum(maxima, values)
    evidence = None
    if audit:
        maxima = maxima.tolist()
        if (
            maxima[0] > GROSS_LIMIT + 1e-12
            or max(maxima[1:4]) > 1e-12
            or maxima[4] > MAX_DIAGONAL_SHARE + 1e-12
            or not all(np.isfinite(maxima))
        ):
            raise ValueError(f"ALPHA-46 target violated neutrality, availability, gross or risk bounds: {maxima}")
        evidence = dict(
            zip(
                ("max_gross", "dollar_error", "sector_or_beta_basis_error", "unquoted_weight", "risk_share"),
                maxima,
                strict=True,
            )
        )
    return Plan(days, torch.stack(weights, dim=2), torch.stack(requests, dim=2), count), evidence
