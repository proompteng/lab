"""Device-resident iteration for the existing ALPHA-58 FP64 projection."""

import math

import torch
import triton
import triton.language as tl

from bayn_research.experiments.alpha49_protocol import REPAIR_LIMIT, REPAIR_STEPS
from bayn_research.experiments.alpha58_protocol import AUDIT_LIMITS, FEASIBILITY_STEPS, INNER_SECTOR_NET
from bayn_research.models.alpha42_cuda import forecast_vol, project
from bayn_research.models.alpha42_features import GROSS_LIMIT, MAX_DIAGONAL_SHARE, VOL_TARGET
from bayn_research.models.alpha49_tranches import unit_gross


@triton.jit
def _orthogonalize(value, active, b0, b1, b2):
    w = tl.where(active, value, 0)
    return w - (tl.sum(w * b0, 0) * b0 + tl.sum(w * b1, 0) * b1 + tl.sum(w * b2, 0) * b2)


@triton.jit
def _sector_net(w, group_mask):
    return tl.sum(tl.where(group_mask, w[None, :], 0), axis=1)


@triton.jit
def _risk_cone(
    risk_weight, active, i, CAP: tl.constexpr, LIMIT: tl.constexpr, CHOICES: tl.constexpr, BLOCK: tl.constexpr
):
    # Triton 3.8 narrows scalar operands in where/minimum before promoting
    # them. Materialize the reference's double constants before those ops.
    cap = tl.full((), CAP, tl.float64)
    limit = tl.full((), LIMIT, tl.float64)
    magnitude = tl.where(active, tl.abs(risk_weight), 0)
    descending = tl.sort(magnitude, descending=True)
    tail = tl.sqrt(tl.cumsum(descending * descending, 0, reverse=True))
    remaining = tl.sqrt(tl.maximum(1.0 - limit * i.to(tl.float64), 0))
    first = tl.min(tl.where((i < CHOICES) & (descending * remaining <= cap * tail), i, BLOCK), 0)
    k = tl.where(first < BLOCK, first, 0)
    residual = tl.sqrt(1.0 - limit * k.to(tl.float64))
    norm = tl.sum(tl.where(i == k, tail, 0), 0)
    tiny = tl.full((), 2.2250738585072014e-308, tl.float64)
    active_count = tl.sum(active.to(tl.int32), 0)
    uniform = residual / tl.sqrt(tl.maximum(active_count - k, 1).to(tl.float64))
    linear = tl.minimum(cap, magnitude * residual / tl.maximum(norm, tiny))
    direction = tl.where(active, tl.where(norm > 0, linear, tl.where(magnitude > 0, cap, uniform)), 0)
    amount = tl.sum(direction * magnitude, 0)
    return tl.where(active_count >= CHOICES, tl.where(risk_weight < 0, -amount, amount) * direction, 0)


@triton.jit
def _repair(
    Initial,
    Available,
    Diagonal,
    Basis,
    Group,
    Output,
    ASSETS: tl.constexpr,
    BLOCK: tl.constexpr,
    SECTORS: tl.constexpr,
    SECTOR_BLOCK: tl.constexpr,
    RISK_MAX: tl.constexpr,
    SECTOR_INNER: tl.constexpr,
    TOL: tl.constexpr,
    CONE_LIMIT: tl.constexpr,
    CONE_CAP: tl.constexpr,
    CONE_CHOICES: tl.constexpr,
    CONE_STEPS: tl.constexpr,
    STEPS: tl.constexpr,
):
    row = tl.program_id(0)
    i = tl.arange(0, BLOCK)
    j = tl.arange(0, SECTOR_BLOCK)
    idx = row * ASSETS + i
    mask = i < ASSETS
    w = tl.load(Initial + idx, mask, other=0)
    live = tl.load(Available + idx, mask, other=False)
    diag = tl.load(Diagonal + idx, mask, other=1)
    basis_index = (row * 3) * ASSETS + i
    b0 = tl.load(Basis + basis_index, mask, other=0)
    b1 = tl.load(Basis + basis_index + ASSETS, mask, other=0)
    b2 = tl.load(Basis + basis_index + 2 * ASSETS, mask, other=0)
    group = tl.load(Group + i, mask, other=SECTORS)
    membership = (group[None, :] == j[:, None]) & (j[:, None] < SECTORS)
    counts = tl.maximum(_sector_net(live.to(tl.float64), membership), 1.0)
    risk_limit = tl.full((), RISK_MAX, tl.float64)
    risk_floor = tl.full((), 1e-20, tl.float64)
    sector_limit = tl.full((), SECTOR_INNER, tl.float64)
    sector_trigger = tl.full((), SECTOR_INNER + TOL, tl.float64)
    step = 0
    cones = 0
    pending = tl.full((), True, tl.int1)
    while (step < STEPS) & pending:
        gross = tl.sum(tl.abs(w), 0)
        net = _sector_net(w, membership)
        risk = (w * diag) * (w * diag)
        over = (tl.max(risk, 0) / tl.maximum(tl.sum(risk, 0), risk_floor) > risk_limit) & (cones < CONE_STEPS)
        pending = over | (tl.max(tl.abs(net), 0) > sector_trigger * gross)
        if pending:
            if over:
                w = _risk_cone(w * diag, live, i, CONE_CAP, CONE_LIMIT, CONE_CHOICES, BLOCK) / diag
                cones += 1
                net = _sector_net(w, membership)
                gross = tl.sum(tl.abs(w), 0)
            cap = sector_limit * gross
            gap = (net - tl.maximum(-cap, tl.minimum(net, cap))) / counts
            correction = tl.sum(tl.where(membership, gap[:, None], 0), 0)
            w = _orthogonalize(w - correction, live, b0, b1, b2)
        step += 1
    tl.store(Output + idx, w, mask)


@torch.no_grad()
def size(raw, risk):
    """Make only the iterative cone and sector repair device-controlled."""
    active = risk.available[:, None]
    raw = torch.where(active, raw.double(), 0.0)
    valid = raw.isfinite().all(dim=-1) & risk.valid[:, None]
    w = unit_gross(project(torch.where(valid[..., None], raw, 0.0), risk.basis, risk.available))
    result = torch.empty(w.shape, dtype=w.dtype, device=w.device)
    n, _, assets = w.shape
    sectors = risk.sectors.shape[1]
    groups = torch.where(risk.sectors.any(dim=1), risk.sectors.argmax(dim=1), sectors).to(torch.int32)
    _repair[(n,)](
        w.contiguous(),
        risk.available.contiguous(),
        risk.diagonal.contiguous(),
        risk.basis.contiguous(),
        groups,
        result,
        assets,
        triton.next_power_of_2(assets),
        sectors,
        triton.next_power_of_2(sectors),
        MAX_DIAGONAL_SHARE,
        INNER_SECTOR_NET,
        1e-12,
        REPAIR_LIMIT,
        math.sqrt(REPAIR_LIMIT),
        math.floor(1 / REPAIR_LIMIT) + 1,
        REPAIR_STEPS,
        FEASIBILITY_STEPS,
        enable_fp_fusion=False,
    )
    w = project(result, risk.basis, risk.available)
    gross, vol = w.abs().sum(dim=-1), forecast_vol(w, risk.history)
    ceiling = GROSS_LIMIT - 4 * torch.finfo(w.dtype).eps
    scale = torch.minimum(ceiling / gross.clamp_min(1e-12), VOL_TARGET / vol.clamp_min(1e-12))
    w = w * scale[..., None]
    valid &= gross > 1e-12
    for name, observed in risk.constraints(w).items():
        valid &= (observed >= 0) & (observed <= AUDIT_LIMITS[name])
    return torch.where(valid[..., None], w, 0.0)
