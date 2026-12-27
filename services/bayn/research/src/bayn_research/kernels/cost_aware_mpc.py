"""Three-step, dollar- and factor-neutral control in volatility-scaled coordinates."""

from __future__ import annotations

import math
from typing import NamedTuple

import torch
from torch import Tensor

HORIZON = 3
VOL_UNIT = 0.02
GAMMA = 30.0
IMPACT = 0.02
RISK_SHARE = 0.10
OBJECTIVE_SCALE = 1_000.0
ADMM_RHO = 16.0
ADMM_ITERATIONS = 144
TRADE_EPS = 1e-7


class Step(NamedTuple):
    weights: Tensor
    primal_error: Tensor
    dual_error: Tensor
    feasibility_adjustment: Tensor
    objective_gap_bp: Tensor
    deadband: Tensor


@torch.jit.script
def neutral(x: Tensor, basis: Tensor, active: Tensor) -> Tensor:
    x = x * active[:, None, :]
    return x - (x @ basis) @ basis.mT


@torch.jit.script
def _l1_ball(x: Tensor, inverse_scale: Tensor, limit: float) -> Tensor:
    """Euclidean projection onto sum(abs(x) * inverse_scale) <= limit."""
    size, order = (x.abs() / inverse_scale).sort(dim=-1, descending=True)
    weights = inverse_scale.expand_as(x).gather(-1, order).square()
    boundary = ((size * weights).cumsum(-1) - limit) / weights.cumsum(-1)
    cut = boundary.amax(-1, keepdim=True).clamp_min(0.0)
    return x.sign() * (x.abs() - cut * inverse_scale).clamp_min(0.0)


@torch.jit.script
def _risk_cone(x: Tensor, level: Tensor, share: float) -> tuple[Tensor, Tensor]:
    """Joint projection onto abs(x_i) <= sqrt(share) * level for every i."""
    slope = math.sqrt(share)
    values = x.abs().sort(dim=-1, descending=True).values
    count = torch.arange(1, x.size(-1) + 1, device=x.device, dtype=x.dtype)
    candidates = (level + slope * values.cumsum(-1)) / (1.0 + share * count)
    level = torch.maximum(level, candidates.amax(-1, keepdim=True)).clamp_min(0.0)
    cap = slope * level
    return x.clamp(-cap, cap), level


@torch.jit.script
def _normal_inverse(d: Tensor, rho: float) -> Tensor:
    """Inverse of d I + rho D'D, D the three-step first difference."""
    a, c = d + 2.0 * rho, d + rho
    ac, rr = a * c, torch.full_like(a, rho * rho)
    det = a * (ac - rr) - c * rr
    return (
        torch.stack((ac - rr, rho * c, rr, rho * c, ac, rho * a, rr, rho * a, a * a - rr), -1).view(-1, 3, 3)
        / (det[:, None, None])
    )


@torch.jit.script
def _difference(x: Tensor) -> Tensor:
    return torch.cat((x[:, :1], x[:, 1:] - x[:, :-1]), dim=1)


@torch.jit.script
def _difference_transpose(x: Tensor) -> Tensor:
    return torch.cat((x[:, :-1] - x[:, 1:], x[:, -1:]), dim=1)


@torch.jit.script
def _witness(direction: Tensor, prior: Tensor, basis: Tensor, active: Tensor, inv: Tensor) -> Tensor:
    norm = torch.linalg.vector_norm(direction, dim=-1, keepdim=True)
    alternating = (torch.arange(direction.size(-1), device=direction.device) % 2) * 2 - 1
    seed = torch.where(norm > 1e-12, direction, prior)
    seed = torch.where(torch.linalg.vector_norm(seed, dim=-1, keepdim=True) > 1e-12, seed, alternating)
    witness = neutral(seed, basis, active)
    # The witness strictly satisfies its concentration cone. Clip and reproject in
    # risk units, where diagonal variance shares are squared coordinates.
    for _ in range(8):
        bound = 0.24 * torch.linalg.vector_norm(witness, dim=-1, keepdim=True)
        witness = neutral(witness.clamp(-bound, bound), basis, active)
    gross = (witness.abs() * inv).sum(-1, keepdim=True)
    witness = 0.75 * witness / gross.clamp_min(1e-15)
    valid = witness.abs().amax(-1, keepdim=True) <= 0.30 * torch.linalg.vector_norm(witness, dim=-1, keepdim=True)
    return torch.where(valid, witness, 0.0)


@torch.jit.script
def _feasible(
    x: Tensor, witness: Tensor, unit: Tensor, inverse_scale: Tensor, share: float, limit: float
) -> tuple[Tensor, Tensor]:
    # Both x and the witness are exactly neutral. Radial scaling keeps it neutral.
    gross = (x.abs() * inverse_scale).sum(-1, keepdim=True)
    x = x / (gross / limit).clamp_min(1.0)
    violation = (x.abs() - math.sqrt(share) * (x * unit).sum(-1, keepdim=True)).clamp_min(0.0)
    slack = (math.sqrt(share) * (witness * unit).sum(-1, keepdim=True) - witness.abs()).clamp_min(0.0)
    fraction = (violation / (violation + slack).clamp_min(1e-30)).amax(-1, keepdim=True)
    fraction = torch.where(fraction > 0.0, (fraction + 1e-13).clamp_max(1.0), fraction)
    return x + fraction * (witness - x), fraction.squeeze(-1)


@torch.jit.script
def _admm(
    alpha: Tensor,
    previous: Tensor,
    basis: Tensor,
    active: Tensor,
    scale: Tensor,
    q: Tensor,
    cost: Tensor,
    impact: float,
    rho: float,
    share: float,
    iterations: int,
    warm: Tensor,
) -> tuple[Tensor, Tensor, Tensor, Tensor, Tensor]:
    inv = 1.0 / scale[:, None, :]
    prior = previous[:, None, :] * scale[:, None, :]
    linear = alpha * inv
    direction = neutral(linear.mean(1, keepdim=True) / q[:, None, None], basis, active)
    witness = _witness(direction, prior, basis, active, inv)
    unit = witness / torch.linalg.vector_norm(witness, dim=-1, keepdim=True).clamp_min(1e-15)
    base_inverse = _normal_inverse(q + 2.0 * rho, rho)
    # unit is neutral. Split the inverse into directions parallel and orthogonal
    # to unit, so the rank-one cone term needs only another tridiagonal inverse.
    unit_ss = unit.square().sum(-1).squeeze(1)
    unit_correction = _normal_inverse(q + 2.0 * rho + rho * unit_ss, rho) - base_inverse
    b = torch.cat((prior, torch.zeros_like(alpha[:, 1:])), 1)
    gross = prior + warm
    cone = gross
    level = (gross * unit).sum(-1, keepdim=True)
    trade = torch.zeros_like(alpha)
    u_gross, u_cone, u_trade, u_level = torch.zeros_like(gross), torch.zeros_like(cone), trade, torch.zeros_like(level)
    clip = cost[:, None, None] * inv / rho
    shrink = 1.0 / (1.0 + (impact / rho) * inv.square())
    x = gross
    dg, dc, dl, dt = gross, cone, level, trade

    for _ in range(iterations):
        rhs = linear + rho * (
            gross - u_gross + cone - u_cone + (level - u_level) * unit + _difference_transpose(trade - u_trade + b)
        )
        rhs = neutral(rhs, basis, active)
        x = base_inverse @ rhs + (unit_correction @ (rhs * unit).sum(-1, keepdim=True)) * unit
        value = (x * unit).sum(-1, keepdim=True)
        dx = _difference(x) - b
        rg, rc, rl, rt = 1.6 * x - 0.6 * gross, 1.6 * x - 0.6 * cone, 1.6 * value - 0.6 * level, 1.6 * dx - 0.6 * trade
        y = rt + u_trade
        next_trade = y.sign() * (y.abs() - clip).clamp_min(0.0) * shrink
        next_gross = _l1_ball(rg + u_gross, inv, 1.0)
        next_cone, next_level = _risk_cone(rc + u_cone, rl + u_level, share)
        dg, dc, dl, dt = next_gross - gross, next_cone - cone, next_level - level, next_trade - trade
        gross, cone, level, trade = next_gross, next_cone, next_level, next_trade
        u_gross, u_cone, u_level, u_trade = (
            u_gross + rg - gross,
            u_cone + rc - cone,
            u_level + rl - level,
            u_trade + rt - trade,
        )

    primal = torch.stack(
        (
            (x - gross).abs().amax((1, 2)),
            (x - cone).abs().amax((1, 2)),
            (_difference(x) - b - trade).abs().amax((1, 2)),
            ((x * unit).sum(-1, keepdim=True) - level).abs().amax((1, 2)),
        )
    ).amax(0)
    dual = rho * neutral(dg + dc + dl * unit + _difference_transpose(dt), basis, active).abs().amax((1, 2))
    feasible, _ = _feasible(x, witness, unit, inv, share, 1.0)
    polish = ((feasible - x) * inv).abs().sum(2).amax(1)
    trades = (_difference(feasible) - b) * inv
    upper = (0.5 * q[:, None, None] * feasible.square() - linear * feasible).sum((1, 2))
    upper = upper + (cost[:, None, None] * trades.abs() + 0.5 * impact * trades.square()).sum((1, 2))

    # The projection multipliers give a dual feasible lower bound for the convex restriction.
    yg, yc, yl, yt = rho * u_gross, rho * u_cone, rho * u_level, rho * u_trade
    yl = torch.minimum(yl, -math.sqrt(share) * yc.abs().sum(-1, keepdim=True))
    stationarity = neutral(linear - yg - yc - yl * unit - _difference_transpose(yt), basis, active)
    lower = -stationarity.square().sum((1, 2)) / (2 * q) - (yt * b).sum((1, 2))
    lower -= (yg / inv).abs().amax(-1).sum(-1)
    lower -= ((yt.abs() / inv - cost[:, None, None]).clamp_min(0.0).square()).sum((1, 2)) / (2 * impact)
    return (feasible * inv)[:, 0], primal, dual, polish, (upper - lower).clamp_min(0.0)


def deadband(
    alpha: Tensor, previous: Tensor, basis: Tensor, active: Tensor, scale: Tensor, q: Tensor, cost: Tensor
) -> Tensor:
    """Sufficient KKT certificate for the constant plan, including future trade gradients."""
    risk = previous * scale
    excess = alpha - q[:, None, None] * (previous * scale.square())[:, None, :]
    gradient = excess.flip((1,)).cumsum(1).flip((1,))
    return (
        (gradient.abs().amax((1, 2)) <= cost)
        & (neutral(risk[:, None], basis, active)[:, 0] - risk).abs().amax(1).le(1e-12)
        & previous.abs().sum(1).le(1.0 + 1e-12)
        & risk.square().amax(1).le(RISK_SHARE * risk.square().sum(1) + 1e-20)
    )


def _gp(
    alpha: Tensor,
    previous: Tensor,
    basis: Tensor,
    active: Tensor,
    scale: Tensor,
    q: Tensor,
    cost: Tensor,
    rho_gp: Tensor,
) -> Tensor:
    inv = 1 / scale[:, None, :]
    horizon = torch.arange(HORIZON, device=alpha.device, dtype=alpha.dtype)
    discount = (1 - rho_gp[:, None]) ** horizon
    aim = (alpha * discount[:, :, None]).sum(1, keepdim=True) / discount.sum(1)[:, None, None]
    # The proportional-cost screen precedes the quadratic aim. The exact L1 arm,
    # unlike this comparator, solves jointly for future trades.
    marginal = aim - q[:, None, None] * (previous * scale.square())[:, None, :]
    move = marginal.sign() * (marginal.abs() - cost[:, None, None]).clamp_min(0)
    prior = previous[:, None, :] * scale[:, None, :]
    proposal = neutral(prior + rho_gp[:, None, None] * move * inv / q[:, None, None], basis, active)
    witness = _witness(proposal, prior, basis, active, inv)
    unit = witness / torch.linalg.vector_norm(witness, dim=-1, keepdim=True).clamp_min(1e-15)
    feasible, _ = _feasible(proposal, witness, unit, inv, RISK_SHARE, 1.0)
    return (feasible * inv)[:, 0]


def control(
    alpha: Tensor,
    previous: Tensor,
    basis: Tensor,
    active: Tensor,
    scale: Tensor,
    risk: Tensor,
    cost: Tensor,
    gp_rate: Tensor | None = None,
    *,
    iterations: int = ADMM_ITERATIONS,
    warm: Tensor | None = None,
) -> Step:
    """Solve the convex certified problem; retain a KKT-certified prior bit for bit."""
    alpha, risk, cost = alpha * OBJECTIVE_SCALE, risk * OBJECTIVE_SCALE, cost * OBJECTIVE_SCALE
    keep = deadband(alpha, previous, basis, active, scale, risk, cost)
    if not alpha.is_cuda and bool(keep.all()):
        zero = torch.zeros_like(cost)
        return Step(previous, zero, zero, zero, zero, keep)
    if gp_rate is None:
        next_w, p, d, polish, gap = _admm(
            alpha,
            previous,
            basis,
            active,
            scale,
            risk,
            cost,
            IMPACT * OBJECTIVE_SCALE,
            ADMM_RHO,
            RISK_SHARE,
            iterations,
            torch.zeros_like(alpha) if warm is None else warm,
        )
    else:
        next_w = _gp(alpha, previous, basis, active, scale, risk, cost, gp_rate)
        p = d = polish = gap = torch.zeros_like(cost)
    return Step(
        torch.where(keep[:, None], previous, next_w),
        *(torch.where(keep, 0.0, x) for x in (p, d, polish, gap * (10_000 / OBJECTIVE_SCALE))),
        keep,
    )
