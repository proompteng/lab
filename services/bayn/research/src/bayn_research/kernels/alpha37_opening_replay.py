"""CUDA replay of ALPHA-37's next-open fractional-share and quote-deferral contract."""

from __future__ import annotations

import torch
import triton
import triton.language as tl


@triton.jit
def _replay(
    target,
    events,
    overnight,
    intraday,
    quoted,
    borrow_fractions,
    fees,
    result,
    periods: tl.constexpr,
    assets: tl.constexpr,
    block: tl.constexpr,
):
    f = tl.program_id(0)
    fee = tl.load(fees + f)
    a = tl.arange(0, block)
    cash = tl.full((), 1.0, tl.float64)
    nav = cash
    holding = tl.full((block,), 0.0, tl.float64)
    pending = tl.full((block,), 0.0, tl.float64)
    pending_valid = tl.full((), False, tl.int1)
    tl.store(result + f * periods, 0.0)
    for t in tl.range(1, periods):
        at = t * assets + a
        can_quote = tl.load(quoted + at, a < assets, other=True)
        borrow_fraction = tl.load(borrow_fractions + t - 1)
        cash -= tl.sum(tl.maximum(-holding, 0.0), 0) * borrow_fraction
        open_value = holding * tl.load(overnight + at, a < assets, other=1.0)
        open_nav = cash + tl.sum(open_value, 0)
        if tl.load(events + t - 1):
            pending = tl.load(target + at - assets, a < assets, other=0.0)
            pending_valid = True
        blocked = tl.max((((open_value != 0.0) | (pending != 0.0)) & ~can_quote).to(tl.int32), 0) != 0
        if pending_valid & ~blocked:
            delta = open_nav * pending - open_value
            cash -= tl.sum(delta, 0) + fee * tl.sum(tl.abs(delta), 0)
            open_value += delta
            pending_valid = False
        holding = open_value * tl.load(intraday + at, a < assets, other=1.0)
        next_nav = cash + tl.sum(holding, 0)
        ret = tl.where((next_nav > 0.0) & (open_nav > 0.0), next_nav / nav - 1.0, float("nan"))
        tl.store(result + f * periods + t, ret)
        nav = next_nav


def _borrow_fractions(days, annual_borrow):
    # A Triton scalar literal times an integer day count is lowered to float32.
    # Size the calendar-day charge in float64 before it enters the replay.
    return days.to(torch.float64) * annual_borrow / 365


def opening_replay(targets, mask, tape, fees, annual_borrow):
    """Treat absent marks exactly as the canonical replay does, including whole-book deferral."""
    device = targets.device
    if device.type != "cuda" or targets.dtype != torch.float64:
        raise ValueError("ALPHA-37 execution replay requires CUDA float64 targets")
    result = targets.new_empty((len(fees), len(targets)))
    overnight, intraday, quoted, days = (
        torch.as_tensor(arr, device=device).contiguous()
        for arr in (tape.overnight, tape.intraday, tape.quoted, tape.days)
    )
    fee = targets.new_tensor(fees) / 10_000
    _replay[(len(fees),)](
        targets.contiguous(),
        mask.contiguous(),
        overnight,
        intraday,
        quoted,
        _borrow_fractions(days, annual_borrow),
        fee,
        result,
        *targets.shape,
        triton.next_power_of_2(targets.shape[1]),
        num_warps=4,
        enable_fp_fusion=False,
    )
    if not torch.isfinite(result).all().item():
        raise ValueError("CUDA opening replay had nonpositive wealth")
    return result
