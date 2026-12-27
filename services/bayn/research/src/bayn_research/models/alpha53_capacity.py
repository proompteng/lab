"""Widen the ALPHA-42 policy and pool ten seeds per expert before execution."""

from math import sqrt

import numpy as np
import torch
from torch import Tensor, nn

from bayn_research.experiments.alpha49_protocol import EXPERTS
from bayn_research.experiments.alpha53_protocol import DEPTHS, FEATURE_COUNT, POLICIES, SEEDS, WIDTH
from bayn_research.models.alpha42_cuda import PolicyBank
from bayn_research.models.alpha42_features import RESIDUAL_NAMES, RISK_NAMES, TUG_NAMES
from bayn_research.models.alpha49_tranches import Experts as Alpha49Experts
from bayn_research.models.alpha49_tranches import Risk, overlap, size
from bayn_research.models.alpha50_structure import conviction


class WidePolicyBank(PolicyBank):
    """The ALPHA-42 attention/gated residual network with a wider macro-free bank."""

    def __init__(self, device: torch.device):
        nn.Module.__init__(self)
        if device.type != "cuda":
            raise ValueError("ALPHA-53 policy initialization requires CUDA")
        self.n_policies = POLICIES
        generators = [torch.Generator(device=device).manual_seed(seed) for seed in SEEDS]

        def layer(fan_in, fan_out):
            radius = 1 / sqrt(fan_in)
            bank = torch.stack(
                [
                    torch.empty(fan_in, fan_out, device=device).uniform_(-radius, radius, generator=generator)
                    for generator in generators
                ]
            )
            return nn.Parameter(bank.repeat(len(EXPERTS), 1, 1))

        self.embed = layer(FEATURE_COUNT, WIDTH)
        self.attention = layer(WIDTH, 1)
        self.gate = layer(WIDTH, WIDTH)
        self.residual = layer(WIDTH, WIDTH)
        self.score = layer(WIDTH, 1)
        self.log_tau = nn.Parameter(torch.zeros(POLICIES, device=device))
        flags = [
            [True] * len(RISK_NAMES) + [expert.tug] * len(TUG_NAMES) + [expert.residual] * len(RESIDUAL_NAMES)
            for expert in EXPERTS
        ]
        self.register_buffer("feature_mask", torch.tensor(flags, device=device).repeat_interleave(len(SEEDS), dim=0))
        self.register_buffer(
            "tau0",
            torch.tensor([expert.initial_tau_bp / 10_000 for expert in EXPERTS], device=device).repeat_interleave(
                len(SEEDS)
            ),
        )
        self.register_buffer(
            "penalty",
            torch.tensor([expert.extra_cost_penalty for expert in EXPERTS], device=device).repeat_interleave(
                len(SEEDS)
            ),
        )

    def forward(self, stock, _macro, available):
        steps, assets, _ = stock.shape
        embed = self.embed * self.feature_mask[..., None]
        h = (stock.flatten(0, 1) @ embed).reshape(self.n_policies, steps, assets, WIDTH).tanh()

        def across_asset(x, param):
            return (x.flatten(1, 2) @ param).reshape(self.n_policies, steps, assets, -1)

        logits = across_asset(h, self.attention).masked_fill(~available[None, :, :, None], -1e4)
        u = h + (h * logits.softmax(dim=2)).sum(dim=2, keepdim=True)
        hidden = h + across_asset(u, self.gate).sigmoid() * across_asset(u, self.residual).tanh()
        return across_asset(hidden, self.score).squeeze(-1).transpose(0, 1).contiguous()


class Experts(Alpha49Experts):
    def __init__(self, panel, device):
        super().__init__(panel, device)
        # The inherited fitter owns device tensors and label admission. Replace its
        # initial bank and optimizer before warmup; only the wide bank ever fits.
        self.bank.model = WidePolicyBank(device)
        self.bank.optimizer = self.bank.new_optimizer()

    @torch.no_grad()
    def _segment(self, day, end):
        bank = self.bank
        return bank.model(bank.stock[day:end], bank.macro[day:end], bank.available[day:end]).double()

    def price(self, fit: np.ndarray) -> tuple[Tensor, dict]:
        bank = self.bank
        scores, refits = [], 0
        for day, end, count in bank.evaluation_segments(fit):
            scores.append(self._segment(day, end))
            refits += int(count > 0)
        return torch.cat(scores).unflatten(1, (len(EXPERTS), len(SEEDS))), {
            "warmup_decisions": bank.last_initial_count,
            "last_warmup_decision_index": bank.last_warmup_decision,
            "refits_with_new_labels": refits,
            "final_tau_bp": (10_000 * bank.model.tau().detach()).reshape(len(EXPERTS), len(SEEDS)).tolist(),
        }


@torch.no_grad()
def targets(price: Tensor, quality: Tensor, risk: Risk) -> Tensor:
    k1 = size(conviction(price, quality, risk.available), risk)
    k6 = size(overlap(k1, DEPTHS[1]), risk)
    return torch.stack((k1, k6), dim=2).flatten(1, 2)
