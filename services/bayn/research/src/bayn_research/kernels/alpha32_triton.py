"""Triton row scan used by the ALPHA-32 CUDA feature batch."""

import torch
import triton
import triton.language as tl


@triton.jit
def _prefix(
    r_ptr, v_ptr, ref_ptr, clock_ptr, signed_ptr, price_ptr, area_ptr, impact_ptr, N: tl.constexpr, B: tl.constexpr
):
    row = tl.program_id(0)
    slot = tl.arange(0, B)
    index = row * N + slot
    r = tl.load(r_ptr + index, slot < N, 0)
    dv = tl.load(v_ptr + index, slot < N, 0)
    ref = tl.load(ref_ptr + row)
    q = dv / ref
    flow = tl.where(r > 0, q, tl.where(r < 0, -q, 0.0))
    clock, signed, price = tl.cumsum(q), tl.cumsum(flow), tl.cumsum(r)
    area = tl.cumsum(0.5 * ((price - r) * q - (clock - q) * r))
    # exp(x)-1 loses precision near zero in float32.
    simple = tl.where(tl.abs(r) < 0.01, r * (1 + r * (0.5 + r / 6.0)), tl.exp(r) - 1)
    impact = tl.cumsum(tl.abs(simple) * 1e6 / tl.maximum(1.0, dv))
    tl.store(clock_ptr + index, clock, slot < N)
    tl.store(signed_ptr + index, signed, slot < N)
    tl.store(price_ptr + index, price, slot < N)
    tl.store(area_ptr + index, area, slot < N)
    tl.store(impact_ptr + index, impact, slot < N)


def prefix(returns: torch.Tensor, dollars: torch.Tensor, reference: torch.Tensor) -> tuple[torch.Tensor, ...]:
    *rows, slots = returns.shape
    arrays = tuple(torch.empty_like(returns) for _ in range(5))
    _prefix[(rows[0] * rows[1],)](returns, dollars, reference, *arrays, slots, triton.next_power_of_2(slots))
    return arrays
