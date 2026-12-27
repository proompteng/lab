"""Fixed macro dispersion and crisis collar rules. Row t targets execute on t+1."""

from __future__ import annotations

from typing import NamedTuple

import numpy as np
import torch

from bayn_research.data.etf_regime import ETFS, INTRADAY, SECTORS
from bayn_research.kernels.etf_vol_dispersion_ops import (
    dollar_beta_neutral,
    prior_sum,
    rolling_macrobeta,
    rth_variation,
    sector_absorption,
)

A_PRIMARY = "31a-sip"
B_PRIMARY = "31b-marginal"
PRIMARY = (A_PRIMARY, B_PRIMARY)
TRIALS = (A_PRIMARY, "31a-macro-only", B_PRIMARY, "31b-duration", "31b-real-assets", "31b-credit-only")
BORROW = 0.005
FEES = (5, 10)
A_CADENCE, A_MAX_AGE, A_DEADBAND, A_GROSS = 21, 42, 0.06, 0.14
B_CADENCE = 5
SHY = ETFS.index("SHY")
SECTOR_COLS = [ETFS.index(s) for s in SECTORS]
MACRO = (
    {"HYG": 1, "LQD": -1},
    {"TLT": 1, "IEF": -0.5, "SHY": -0.5},
    {"TIP": 1, "IEF": -1},
    {"USO": 0.5, "GLD": 0.5, "UUP": -1},
)
DEFENSE = (
    {"TLT": 0.30, "IEF": 0.15, "GLD": 0.10, "UUP": 0.05, "SHY": 0.40},
    {"TIP": 0.20, "GLD": 0.25, "UUP": 0.15, "SHY": 0.40},
)
B_HOLDINGS = tuple(sorted(set().union(*DEFENSE)))


class Regime(NamedTuple):
    defensive_scale: torch.Tensor
    downside_jump: torch.Tensor
    absorption: torch.Tensor


class Paths(NamedTuple):
    # weights [world,trial,day,asset], masks [world,trial,day]
    weights: np.ndarray
    masks: np.ndarray
    ridge: np.ndarray
    market_beta: np.ndarray
    downside_jump: np.ndarray


def regime(returns: torch.Tensor, *, omit: str | None = None) -> Regime:
    stats = rth_variation(returns)
    sectors = [INTRADAY.index(s) for s in SECTORS if s in INTRADAY and s != omit]
    absorption = sector_absorption(returns[:, sectors]).clamp(0, 1)
    continuous = stats.continuous[:, sectors].mean(dim=-1)
    sd = continuous.sqrt().nan_to_num()
    n = prior_sum(continuous.isfinite().to(returns.dtype), 63)
    trailing = prior_sum(sd, 63) / n.clamp(min=1)
    vol_of_vol = (prior_sum(sd.square(), 63) / n.clamp(min=1) - trailing.square()).clamp(min=0).sqrt()
    short = (prior_sum(sd, 4) + sd) / 5
    n_recent = prior_sum(continuous.isfinite().to(returns.dtype), 4)
    signed = stats.signed_semivariance[:, sectors].sum(dim=-1)
    rv = stats.rv[:, sectors].sum(dim=-1)
    pressure = (-signed / rv).clamp(0, 1)
    inverse_continuous = (trailing.square() / short.square().clamp(min=1e-12)).clamp(0, 1)
    factor = inverse_continuous * (1 - absorption) * (1 - 0.5 * pressure) / (1 + vol_of_vol / trailing)
    scale = torch.where((n >= 42) & (n_recent == 4) & factor.isfinite(), factor, 0)

    market = [INTRADAY.index(s) for s in ("SPY", "QQQ") if s != omit]
    jumps = (
        (stats.jump_ratio[:, market] >= 0.25)
        & (stats.jump_z[:, market] >= 2.326)
        & (stats.signed_semivariance[:, market] < 0)
    ).any(dim=-1)
    return Regime(scale, jumps, absorption)


def _macro_impulse(log_returns: torch.Tensor, omit: str | None) -> torch.Tensor:
    # Five completed close-to-close changes in the log price ratios, expressed in percent.
    factors = []
    for legs in MACRO:
        if omit in legs:
            factors.append(torch.zeros_like(log_returns[:, 0]))
            continue
        daily = sum(log_returns[:, ETFS.index(s)] * w for s, w in legs.items())
        result = prior_sum(daily.nan_to_num(), 4) + daily
        n = prior_sum(daily.isfinite().to(daily.dtype), 4)
        factors.append(torch.where(n == 4, 100 * result, torch.nan))
    return torch.stack(factors, dim=-1)


def _review_a(weights: np.ndarray, scales: np.ndarray | None) -> np.ndarray:
    mask = np.zeros(len(weights), dtype=bool)
    last = 0
    mask[last] = True
    for t in range(A_CADENCE, len(weights), A_CADENCE):
        forced_exit = scales is not None and scales[t] == 0 and np.any(weights[last, SECTOR_COLS] != 0)
        if forced_exit or t - last >= A_MAX_AGE or np.abs(weights[t] - weights[last]).sum() >= A_DEADBAND:
            mask[t] = True
            last = t
    return mask


def build_paths(
    close: torch.Tensor, controls: Regime, shadow: torch.Tensor, train: torch.Tensor, *, omit: str | None = None
) -> Paths:
    # The shadow columns are observed outcomes, not forecasts. The optimization below excludes row t.
    sessions = len(close)
    market = ETFS.index("QQQ" if omit == "SPY" else "SPY")
    close = close.clone()
    if omit is not None:
        close[:, ETFS.index(omit)] = torch.nan
    log_prices = close.log()
    log_returns = torch.diff(log_prices, dim=0, prepend=torch.full_like(log_prices[:1], torch.nan))
    macro = _macro_impulse(log_returns, omit)
    lagged = torch.cat((torch.full_like(macro[:1], torch.nan), macro[:-1]))
    design = torch.cat((100 * log_returns[:, market, None], lagged), dim=1)
    sector_bars = log_returns[:, SECTOR_COLS]
    ridge, beta = rolling_macrobeta(design, sector_bars, train)
    forecast = (ridge[..., 1:] * macro.nan_to_num()[:, None, None, :]).sum(dim=-1)
    beta = torch.where(close[:, None, SECTOR_COLS].isfinite(), beta, torch.nan)
    projected = dollar_beta_neutral(forecast, beta)
    gross = projected.abs().sum(dim=-1, keepdim=True)
    sector = torch.where(gross > 1e-10, A_GROSS * projected / gross.clamp(min=1e-10), 0)
    sector = torch.where(macro.isfinite().all(dim=-1)[:, None, None], sector, 0)

    worlds = len(train)
    weights = torch.zeros((len(TRIALS), sessions, worlds, len(ETFS)), device=close.device, dtype=close.dtype)
    weights[0, ..., SECTOR_COLS] = sector * controls.defensive_scale[:, None, None]
    weights[1, ..., SECTOR_COLS] = sector
    if omit != "SHY":
        weights[:2, ..., SHY] = 1 - weights[:2].abs().sum(dim=-1)

    choices = close.new_zeros((3, len(ETFS)))
    for i, recipe in enumerate(DEFENSE):
        for symbol, allocation in recipe.items():
            if symbol != omit:
                choices[i, ETFS.index(symbol)] = allocation
    if omit != "SHY":
        choices[2, SHY] = 1

    market_price = close[:, market]
    peak = torch.cat((close.new_full((62,), torch.nan), market_price.unfold(0, 63, 1).amax(dim=-1)))
    drawdown = market_price / peak - 1
    credit = macro[:, 0]
    credit_crisis = (credit <= -0.75) & (drawdown <= -0.05)
    jump_crisis = controls.downside_jump & ((credit <= -0.25) | (drawdown <= -0.05))
    crisis = credit_crisis | jump_crisis
    active = (prior_sum(crisis.to(close.dtype), 4) + crisis) > 0
    active_credit = (prior_sum(credit_crisis.to(close.dtype), 4) + credit_crisis) > 0

    # Two tier: one 2.5% experimental stake substitutes for incumbent risk/carry.
    # Use the exact baseline shadow book's realized return, opening cap and funding return.
    # The fixed 10bp haircut on hedge-basket excess returns is a calibration hurdle, not a replay fee.
    returns = log_returns.expm1()
    unit = returns.nan_to_num() @ choices.mT
    hurdle = close.new_tensor((0.001, 0.001, 0))
    incumbent, stake, funding = shadow.unbind(dim=-1)
    log_outcomes = torch.log1p(incumbent[:, None] + stake[:, None] * (unit - hurdle - funding[:, None]))
    excess = log_outcomes[:, :2] - log_outcomes[:, 2:]
    defense_quoted = close[:, [ETFS.index(s) for s in B_HOLDINGS if s != omit]].isfinite().all(dim=-1)
    label_valid = (defense_quoted & torch.cat((defense_quoted[:1] & False, defense_quoted[:-1])))[:, None]

    def adaptive(label_regime: torch.Tensor) -> torch.Tensor:
        valid = train.T & torch.cat((torch.zeros_like(label_regime[:1]), label_regime[:-1]))[:, None] & label_valid
        score = prior_sum(torch.where(valid[..., None], excess[:, None, :], 0), 252)
        count = prior_sum(valid.to(close.dtype), 252)
        selected = torch.where((score.amax(dim=-1) > 0) & (count >= 12), score.argmax(dim=-1), 2)
        return choices[selected]

    no_hedge = choices[2]
    active = active[:, None, None] & defense_quoted[:, None, None]
    active_credit = active_credit[:, None, None] & defense_quoted[:, None, None]
    weights[2] = torch.where(active, adaptive(active[:, 0, 0]), no_hedge)
    weights[3] = torch.where(active, choices[0], no_hedge)
    weights[4] = torch.where(active, choices[1], no_hedge)
    weights[5] = torch.where(active_credit, adaptive(active_credit[:, 0, 0]), no_hedge)

    targets = weights.permute(2, 0, 1, 3).contiguous().cpu().numpy()
    scales = controls.defensive_scale.cpu().numpy()
    mask = np.zeros(targets.shape[:-1], dtype=bool)
    for w in range(worlds):
        mask[w, 0] = _review_a(targets[w, 0], scales)
        mask[w, 1] = _review_a(targets[w, 1], None)
    mask[:, 2:, ::B_CADENCE] = True
    return Paths(targets, mask, ridge.cpu().numpy(), beta.cpu().numpy(), controls.downside_jump.cpu().numpy())
