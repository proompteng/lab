"""Run the unchanged ALPHA-61 optimizer on a reusable device-side schedule."""

import math

import numpy as np
import torch

from bayn_research.studies.alpha61.alpha61_protocol import EMA_DECAY, LEARNING_RATE, WEIGHT_DECAY

MAX_STEPS = 2048


def plan(origins, steps, seed):
    rng = np.random.default_rng(seed)
    batch = np.concatenate([rng.permutation(origins) for _ in range(math.ceil(steps / len(origins)))])[:steps]
    warm = max(1, steps // 10)
    progress = np.arange(steps, dtype=float)
    rates = np.where(
        progress < warm,
        (progress + 1) / warm,
        0.1 + 0.9 * (1 + np.cos(np.pi * (progress - warm) / max(steps - warm, 1))) / 2,
    )
    weights = (1 - EMA_DECAY) / (1 - EMA_DECAY ** (progress + 1))
    return batch, (rates * LEARNING_RATE).astype(np.float32), weights.astype(np.float32)


class CapturedRefit:
    """Stable model, optimizer and input addresses; replace every seed's state in place."""

    def __init__(self, data, model, dtype, first):
        self.data, self.model, self.dtype = data, model, dtype
        self.params = list(model.parameters())
        device = self.params[0].device
        self.index = torch.zeros(1, dtype=torch.long, device=device)
        self.origins = torch.full((MAX_STEPS,), int(first), dtype=torch.long, device=device)
        self.rates = torch.full((MAX_STEPS,), LEARNING_RATE, device=device)
        self.weights = torch.ones(MAX_STEPS, device=device)
        self.lr = torch.full((), LEARNING_RATE, device=device)
        self.good = torch.ones((), dtype=torch.bool, device=device)
        self.ema = self.vector()
        self.optimizer = torch.optim.AdamW(
            self.params, lr=self.lr, weight_decay=WEIGHT_DECAY, capturable=True, fused=True
        )
        self.loss_scale = 16.0 if dtype == torch.float16 else 1.0
        self.graph = torch.cuda.CUDAGraph()
        warm_stream = torch.cuda.Stream()
        warm_stream.wait_stream(torch.cuda.current_stream())
        with torch.cuda.stream(warm_stream):
            for _ in range(3):
                self.optimizer.zero_grad(set_to_none=True)
                self.update()
        torch.cuda.current_stream().wait_stream(warm_stream)
        self.optimizer.zero_grad(set_to_none=True)
        with torch.cuda.graph(self.graph):
            self.update()

    def update(self):
        # No CPU-scalar extraction is allowed inside a captured training step.
        row = self.origins.index_select(0, self.index).squeeze(0)
        self.lr.copy_(self.rates.index_select(0, self.index).squeeze(0))
        loss = self.data.training(self.model, row, self.dtype)
        (loss * self.loss_scale).backward()
        if self.loss_scale != 1:
            torch._foreach_mul_([param.grad for param in self.params if param.grad is not None], 1 / self.loss_scale)
        norm = torch.nn.utils.clip_grad_norm_(self.params, 1.0, foreach=True)
        self.optimizer.step()
        with torch.no_grad():
            self.ema.lerp_(self.vector(), self.weights.index_select(0, self.index).squeeze(0))
            self.good.logical_and_(loss.isfinite() & norm.isfinite())
            self.index.add_(1)

    def vector(self):
        return torch.cat([p.detach().flatten() for p in self.params])

    @torch.no_grad()
    def reset(self, state):
        self.model.train()
        self.model.load_state_dict(state)
        torch._foreach_zero_([v for state in self.optimizer.state.values() for v in state.values()])
        self.ema.copy_(self.vector())

    @torch.no_grad()
    def load_schedule(self, schedule):
        batch, lr, weight = schedule
        n = len(batch)
        if not 0 < n <= MAX_STEPS or len(lr) != n or len(weight) != n:
            raise ValueError("invalid registered CUDA graph schedule")
        self.index.zero_()
        self.good.fill_(True)
        for static, rows in zip((self.origins, self.rates, self.weights), schedule, strict=True):
            static[:n].copy_(torch.as_tensor(rows))
        return n

    def replay(self, n):
        for _ in range(n):
            self.graph.replay()
        if not self.good.item():
            raise ValueError("nonfinite CUDA loss or gradient in the ALPHA-61 graph refit")

    def checkpoint(self):
        vector = self.ema.cpu()
        sections = vector.split([p.numel() for p in self.params])
        return {
            name: values.view_as(param)
            for (name, param), values in zip(self.model.named_parameters(), sections, strict=True)
        }
