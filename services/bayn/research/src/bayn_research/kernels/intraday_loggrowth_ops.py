"""Parallel 5m path reductions and the exact differentiable ALPHA-25 objective."""

from __future__ import annotations

import torch

try:
    import triton
    import triton.language as tl
    from triton.language.extra.cuda import libdevice
except ImportError:  # The PyTorch reference also runs without Triton.
    triton = None

EPS = 1e-12
FEATURES = (
    "levy_pv",
    "levy_pv_normalized",
    "levy_vwap",
    "close_path",
    "opening_imbalance",
    "midday_reversion",
    "closing_volume_surge",
    "closing_vwap_imbalance",
    "rough_vol_30m_5m",
)


if triton is not None:

    @triton.jit
    def _session_scan(C, V, W, Slots, Out, A: tl.constexpr, S: tl.constexpr, N: tl.constexpr, B: tl.constexpr):
        row = tl.program_id(0)
        n = tl.load(Slots + row // A)
        i = tl.arange(0, B)
        mask = (i < S) & (i < n)
        c = tl.load(C + row * S + i, mask, other=0).to(tl.float64)
        v = tl.load(V + row * S + i, mask, other=-1).to(tl.float64)
        vw = tl.load(W + row * S + i, mask, other=0).to(tl.float64)
        valid = mask & (c > 0) & (c < float("inf")) & (v >= 0) & (v < float("inf")) & (vw > 0) & (vw < float("inf"))
        v = tl.where(valid, v, 0.0)
        total = tl.sum(v, 0)
        vwap_dollar = v * (tl.where(valid, c, 1.0) / tl.where(valid, vw, 1.0) - 1.0)
        first = tl.min(tl.where(valid, i, B), 0)
        last = tl.max(tl.where(valid, i, 0), 0)
        c0 = tl.sum(tl.where((i == first) & valid, c, 0.0), 0)
        x = libdevice.log(libdevice.div_rn(tl.where(valid, c, 1.0), tl.where(c0 > 0.0, c0, 1.0)))

        # Inclusive last-observed index makes the price increment span a sparse gap once.
        carried = tl.associative_scan(tl.where(valid, i, 0), 0, _maximum)
        prev_index = tl.gather(carried, tl.maximum(i - 1, 0), 0)
        prev = tl.gather(x, prev_index, 0)
        active = valid & (i > first)
        dx = tl.where(active, x - prev, 0.0)
        u = tl.cumsum(v) - v
        y = tl.cumsum(vwap_dollar) - vwap_dollar
        divisor = tl.where(total > 0.0, 2.0 * total, 1.0)
        area = libdevice.div_rn(tl.sum(tl.where(active, dx * u - v * prev, 0.0), 0), divisor)
        area_vwap = libdevice.div_rn(tl.sum(tl.where(active, dx * y - vwap_dollar * prev, 0.0), 0), divisor)
        rv = tl.sum(dx * dx, 0)
        ok = (tl.sum(valid.to(tl.int32), 0) >= 12) & (total > 0)
        nan = float("nan")
        tl.store(Out + row * N, tl.where(ok, area, nan))
        tl.store(Out + row * N + 1, tl.where(ok & (rv > 1e-24), libdevice.div_rn(area, libdevice.sqrt(rv)), nan))
        tl.store(Out + row * N + 2, tl.where(ok, area_vwap, nan))
        tl.store(Out + row * N + 3, tl.where(ok, tl.sum(tl.where(i == last, x, 0.0), 0), nan))

        opening = i < 6
        closing = i >= n - 6
        open_vol = tl.sum(tl.where(opening, v, 0.0), 0)
        end_vol = tl.sum(tl.where(closing, v, 0.0), 0)
        opening_imbalance = libdevice.div_rn(tl.sum(tl.where(opening, vwap_dollar, 0.0), 0), open_vol)
        closing_imbalance = libdevice.div_rn(tl.sum(tl.where(closing, vwap_dollar, 0.0), 0), end_vol)
        middle_index = n // 2 - 1
        endpoints = tl.sum((valid & ((i == 5) | (i == middle_index))).to(tl.int32), 0)
        reversion = tl.sum(tl.where(i == middle_index, x, tl.where(i == 5, -x, 0.0)), 0)
        tl.store(Out + row * N + 4, tl.where(open_vol > 0, opening_imbalance, nan))
        tl.store(Out + row * N + 5, tl.where(endpoints == 2, reversion, nan))
        tl.store(Out + row * N + 6, tl.where(ok, libdevice.div_rn(end_vol * n, total * 6), nan))
        tl.store(Out + row * N + 7, tl.where(end_vol > 0, closing_imbalance, nan))

        old = tl.maximum(i - 6, 0)
        coarse_valid = valid & (i >= 6) & (i % 6 == 5) & tl.gather(valid.to(tl.int32), old, 0).to(tl.int1)
        coarse = x - tl.gather(x, old, 0)
        coarse_rv = tl.sum(tl.where(coarse_valid, coarse * coarse, 0.0), 0)
        tl.store(Out + row * N + 8, tl.where(ok & (rv > 1e-24), libdevice.div_rn(coarse_rv, rv), nan))

    @triton.jit
    def _maximum(left, right):
        return tl.maximum(left, right)

    @triton.jit
    def _net_log_growth(W, P, R, Borrow, Flat, Net, Log, FEE: tl.constexpr, A: tl.constexpr, B: tl.constexpr):
        row = tl.program_id(0)
        i = tl.arange(0, B)
        offset = row * A + i
        w = tl.load(W + offset, i < A, 0)
        previous = tl.load(P + offset, i < A, 0)
        returns = tl.load(R + offset, i < A, 0)
        borrow = tl.load(Borrow + row)
        flat = tl.load(Flat + row)
        turnover = tl.sum(tl.abs(w - previous) + tl.where(flat, tl.abs(w), 0.0), 0)
        net = tl.sum(w * returns, 0) - FEE * turnover - borrow * tl.sum(tl.maximum(-w, 0.0), 0)
        tl.store(Net + row, net)
        tl.store(Log + row, libdevice.log1p(net))


class _CudaLogGrowth(torch.autograd.Function):
    @staticmethod
    def forward(ctx, weights, previous, returns, cost, borrow, liquidate):
        shape = weights.shape[:-1]
        assets = weights.shape[-1]
        w, p, r = (t.broadcast_to(weights.shape).contiguous() for t in (weights, previous, returns))
        b, flat = (t.broadcast_to(shape).contiguous() for t in (borrow, liquidate))
        net, log = w.new_empty(shape), w.new_empty(shape)
        _net_log_growth[(log.numel(),)](
            w, p, r, b, flat, net, log, cost, assets, triton.next_power_of_2(assets), enable_fp_fusion=False
        )
        ctx.save_for_backward(w, p, r, b, flat, net)
        ctx.cost = cost
        ctx.input_shapes = (previous.shape, returns.shape, borrow.shape)
        return log

    @staticmethod
    def backward(ctx, cotangent):
        w, p, r, borrow, flat, net = ctx.saved_tensors
        cost = ctx.cost
        scale = (cotangent / (1 + net))[..., None]
        dw = (w - p).sign()
        subgradient = r - cost * (dw + flat[..., None] * w.sign()) + borrow[..., None] * (w < 0)
        p_shape, r_shape, borrow_shape = ctx.input_shapes
        return (
            scale * subgradient,
            (scale * cost * dw).sum_to_size(p_shape),
            (scale * w).sum_to_size(r_shape),
            None,
            (-(scale * (-w).relu()).sum(-1)).sum_to_size(borrow_shape),
            None,
        )


def session_features(
    close: torch.Tensor,
    volume: torch.Tensor,
    vwap: torch.Tensor,
    slots: torch.Tensor,
    *,
    fused: bool | None = None,
) -> torch.Tensor:
    """Return same-session reductions, including a prefix-only first-30m imbalance.

    Full-session columns must be lagged before a decision inside that session.
    Missing bars change neither the volume clock nor the last observed mark.
    """
    if close.ndim != 3 or close.shape != volume.shape or close.shape != vwap.shape:
        raise ValueError("session bars must share a (sessions, assets, slots) shape")
    t, a, s = close.shape
    if not t or not a or not 12 <= s <= 128 or slots.shape != (t,):
        raise ValueError("invalid session clock")
    if fused is None:
        fused = close.is_cuda and triton is not None
    if fused:
        if not close.is_cuda or triton is None:
            raise ValueError("fused session features require CUDA and Triton")
        out = torch.empty((t, a, len(FEATURES)), dtype=torch.float64, device=close.device)
        _session_scan[(t * a,)](
            close.contiguous(),
            volume.contiguous(),
            vwap.contiguous(),
            slots.contiguous(),
            out,
            a,
            s,
            len(FEATURES),
            triton.next_power_of_2(s),
            enable_fp_fusion=False,
        )
        return out
    i = torch.arange(s, device=close.device)
    n = slots[:, None, None]
    c, v, vw = close.double(), volume.double(), vwap.double()
    valid = (i < n) & torch.isfinite(c) & (c > 0) & torch.isfinite(v) & (v >= 0) & torch.isfinite(vw) & (vw > 0)
    v = v.where(valid, 0)
    total = v.sum(dim=-1)
    vwap_dollar = v * (c.where(valid, 1) / vw.where(valid, 1) - 1)
    first = valid.int().argmax(dim=-1, keepdim=True)
    last = torch.where(valid, i, 0).amax(dim=-1, keepdim=True)
    c0 = c.gather(-1, first)
    x = (c.where(valid, 1) / c0.where(c0 > 0, 1)).log()
    carried = torch.where(valid, i, 0).cummax(dim=-1).values
    prev = x.gather(-1, carried[..., (i - 1).clamp_min(0)])
    active = valid & (i > first)
    dx = (x - prev).where(active, 0)
    u = v.cumsum(dim=-1) - v
    y = vwap_dollar.cumsum(dim=-1) - vwap_dollar
    area = (dx * u - v * prev).where(active, 0).sum(dim=-1) / (2 * total)
    area_vwap = (dx * y - vwap_dollar * prev).where(active, 0).sum(dim=-1) / (2 * total)
    rv = dx.square().sum(dim=-1)
    ok = (valid.sum(dim=-1) >= 12) & (total > 0)

    def imbalance(mask: torch.Tensor) -> torch.Tensor:
        mass = v.where(mask, 0).sum(dim=-1)
        return (vwap_dollar.where(mask, 0).sum(dim=-1) / mass).where(mass > 0, torch.nan)

    middle = (n // 2 - 1).expand(t, a, 1)
    reversion = (x.gather(-1, middle).squeeze(-1) - x[..., 5]).where(
        valid.gather(-1, middle).squeeze(-1) & valid[..., 5], torch.nan
    )
    old = (i - 6).clamp_min(0)
    coarse_valid = valid & valid[..., old] & (i >= 6) & (i % 6 == 5)
    coarse_rv = (x - x[..., old]).where(coarse_valid, 0).square().sum(dim=-1)
    closing = i >= n - 6
    rows = (
        area.where(ok, torch.nan),
        (area / rv.sqrt()).where(ok & (rv > 1e-24), torch.nan),
        area_vwap.where(ok, torch.nan),
        x.gather(-1, last).squeeze(-1).where(ok, torch.nan),
        imbalance(i < 6),
        reversion,
        (v.where(closing, 0).sum(dim=-1) * slots[:, None] / (6 * total)).where(ok, torch.nan),
        imbalance(closing),
        (coarse_rv / rv).where(ok & (rv > 1e-24), torch.nan),
    )
    return torch.stack(rows, dim=-1)


def cost_aware_log_growth(
    weights: torch.Tensor,
    previous: torch.Tensor,
    returns: torch.Tensor,
    *,
    cost: float,
    borrow: torch.Tensor | float,
    liquidate: torch.Tensor | bool = False,
    fused: bool | None = None,
) -> torch.Tensor:
    """Exact per-period log wealth. Weights are fractions of starting equity.

    An explicit liquidation incurs another full traded leg. No epsilon or clamp hides ruin.
    """
    borrow = torch.as_tensor(borrow, device=weights.device, dtype=weights.dtype)
    liquidate = torch.as_tensor(liquidate, device=weights.device, dtype=torch.bool)
    if fused is None:
        fused = weights.is_cuda and triton is not None
    if fused:
        if not weights.is_cuda or triton is None:
            raise ValueError("fused log growth requires CUDA and Triton")
        return _CudaLogGrowth.apply(weights, previous, returns, cost, borrow, liquidate)
    turnover = (weights - previous).abs().sum(dim=-1) + weights.abs().sum(dim=-1) * liquidate
    net = (weights * returns).sum(dim=-1) - cost * turnover - borrow * (-weights).relu().sum(dim=-1)
    return torch.log1p(net)
