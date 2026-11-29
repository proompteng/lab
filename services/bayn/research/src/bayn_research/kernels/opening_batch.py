"""Triton batch replay of OpeningReplay's quote-deferred next-open policy."""

from __future__ import annotations

import torch
import triton
import triton.language as tl


@triton.jit
def _next_open(
    aims,
    reviews,
    overnight,
    intraday,
    quoted,
    days,
    fees,
    net,
    turnover,
    borrow,
    stale_count,
    failed,
    T: tl.constexpr,
    A: tl.constexpr,
    C: tl.constexpr,
    BLOCK: tl.constexpr,
):
    scenario, cost = tl.program_id(0), tl.program_id(1)
    a = tl.arange(0, BLOCK)
    fee = tl.load(fees + cost)
    row = scenario * C + cost
    output = row * T
    position = tl.full((BLOCK,), 0.0, tl.float64)
    cash = tl.full((), 1.0, tl.float64)
    nav = cash
    requested = -1
    stale_days = 0
    invalid = 0
    for t in range(1, T):
        loc = t * A + a
        is_quoted = tl.load(quoted + loc, a < A, other=False)
        gap = tl.load(overnight + loc, a < A, other=1.0)
        session = tl.load(intraday + loc, a < A, other=1.0)
        span = tl.load(days + t - 1)
        loan = -tl.sum(tl.minimum(position, 0.0), 0) * (0.005 * span / 365.0)
        cash -= loan
        marked = position * gap
        opening_nav = cash + tl.sum(marked, 0)
        held_stale = tl.sum(((marked != 0) & ~is_quoted).to(tl.int32), 0) > 0
        stale_days += held_stale.to(tl.int32)
        if tl.load(reviews + scenario * T + t - 1):
            requested = t - 1
        amount = tl.full((), 0.0, tl.float64)
        if (requested >= 0) & ~held_stale:
            target = tl.load(aims + (scenario * T + requested) * A + a, a < A, other=0.0)
            if tl.sum(((target != 0) & ~is_quoted).to(tl.int32), 0) == 0:
                delta = opening_nav * target - marked
                amount = tl.sum(tl.abs(delta), 0)
                cash -= tl.sum(delta, 0) + fee * amount
                marked += delta
                requested = -1
        position = marked * session
        close_nav = cash + tl.sum(position, 0)
        invalid |= ((opening_nav <= 0) | (close_nav <= 0) | (close_nav != close_nav)).to(tl.int32)
        tl.store(net + output + t, close_nav / nav - 1.0)
        tl.store(turnover + output + t, amount / opening_nav)
        tl.store(borrow + output + t, loan / nav)
        nav = close_nav
    tl.store(stale_count + row, stale_days)
    tl.store(failed + row, invalid)


def replay_cuda(
    aims: torch.Tensor,
    reviews: torch.Tensor,
    overnight: torch.Tensor,
    intraday: torch.Tensor,
    quoted: torch.Tensor,
    days: torch.Tensor,
    costs: tuple[int, ...],
) -> tuple[torch.Tensor, torch.Tensor, torch.Tensor, torch.Tensor]:
    scenarios, sessions, assets = aims.shape
    net = aims.new_zeros((scenarios, len(costs), sessions))
    turnover, borrow = torch.zeros_like(net), torch.zeros_like(net)
    flags = torch.empty(net.shape[:2], device=aims.device, dtype=torch.int32)
    stale = torch.empty_like(flags)
    fees = aims.new_tensor(costs) / 10_000
    _next_open[(scenarios, len(costs))](
        aims.contiguous(),
        reviews.contiguous(),
        overnight.contiguous(),
        intraday.contiguous(),
        quoted.contiguous(),
        days.contiguous(),
        fees,
        net,
        turnover,
        borrow,
        stale,
        flags,
        sessions,
        assets,
        len(costs),
        triton.next_power_of_2(assets),
        enable_fp_fusion=False,
    )
    if flags.any().item() or not torch.isfinite(net).all().item():
        raise ValueError("non-positive or invalid CUDA NAV")
    return net, turnover, borrow, stale
