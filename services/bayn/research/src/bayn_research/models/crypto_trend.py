"""Long-only crypto momentum with cash, volatility sizing and a high-water haircut."""

from __future__ import annotations

import math
from dataclasses import dataclass

import numpy as np
import torch
from torch import Tensor

from bayn_research.models.walk_forward_ridge import close_returns, lagged_return, trailing


@dataclass(frozen=True)
class CryptoSpec:
    lookback: int
    top: int
    target_vol: float
    drawdown_limit: float


@torch.no_grad()
def crypto_aims(close: Tensor, spec: CryptoSpec) -> np.ndarray:
    """Review positive risk-scaled momentum weekly; cut exposure on daily 42-day drawdowns."""
    if (
        close.ndim != 2
        or not 1 <= spec.top <= close.shape[1]
        or spec.lookback < 1
        or not 0 < spec.target_vol <= 1
        or not 0 < spec.drawdown_limit < 1
    ):
        raise ValueError("invalid crypto panel or strategy specification")
    momentum = lagged_return(close, spec.lookback)
    vol = trailing(close_returns(close).square(), 20).sqrt().clamp_min(0.002)
    rank_signal = momentum / vol
    eligible = (rank_signal > 0) & rank_signal.isfinite()
    order = rank_signal.masked_fill(~eligible, -torch.inf).argsort(dim=1, descending=True, stable=True)
    chosen = torch.zeros_like(eligible).scatter_(1, order[:, : spec.top], True) & eligible
    raw = torch.where(chosen, spec.target_vol / (spec.top * math.sqrt(365) * vol), 0)
    allocation = raw / (raw.sum(dim=1, keepdim=True) / 0.95).clamp_min(1)
    # Reduce each sleeve as soon as it moves below its trailing high. No missing-price entries.
    drawdown = 1 - close / trailing(close, 42, maximum=True)
    haircut = (1 - drawdown / spec.drawdown_limit).clamp(0, 1).nan_to_num(nan=0.0)
    review = torch.arange(len(close), device=close.device) // 7 * 7
    return (allocation[review] * haircut).cpu().numpy()
