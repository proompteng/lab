"""Batched five-minute SIP features; Triton fuses the row-local prefix moments."""

from __future__ import annotations

import numpy as np

from bayn_research.data.alpha32_sip import Tape, decode_dollars, decode_moves
from bayn_research.experiments.alpha32_protocol import RISK_WINDOW

OPENING, EARLY_CLOSE, CLOSE = range(3)
SIGNED, VPIN, AMIHUD, AREA, MOVE, IMBALANCE = range(6)
BUCKETS = 8
VOLUME_TICKS = 1 << 20


def prior_mean(values: np.ndarray, window: int) -> np.ndarray:
    result = np.full_like(values, np.nan, dtype=np.float64)
    if len(values) > window:
        windows = np.lib.stride_tricks.sliding_window_view(values, window, axis=0)
        result[window:] = windows[:-1].mean(axis=-1)
    return result


def tensor_inputs(tape: Tape, device: str, *, exact: tuple[np.ndarray, ...] | None = None):
    import torch

    dr, dv, tail = (
        exact
        if exact is not None
        else (
            decode_moves(tape.moves),
            decode_dollars(tape.dollars),
            decode_moves(tape.vwap_delta),
        )
    )
    source = (
        np.nan_to_num(dr, nan=0.0),
        dv,
        np.nan_to_num(tail, nan=0.0),
        tape.opening,
        prior_mean(np.where(tape.dv > 0, tape.dv, np.nan), RISK_WINDOW),
    )
    return (
        *(torch.as_tensor(x, device=device, dtype=torch.float32).contiguous() for x in source),
        torch.as_tensor(tape.slots, device=device, dtype=torch.int64),
    )


def _torch_prefix(returns, dollars, ticks):
    import torch

    signed = ticks * torch.sign(returns).to(torch.int64)
    clock, signed_flow, price = ticks.cumsum(-1), signed.cumsum(-1), returns.cumsum(-1)
    q = ticks.to(returns.dtype) / VOLUME_TICKS
    earlier = (clock - ticks).to(returns.dtype) / VOLUME_TICKS
    area = 0.5 * ((price - returns) * q - earlier * returns)
    amihud = torch.expm1(returns).abs() * 1e6 / dollars.clamp_min(1)
    return clock, signed_flow, price, area.cumsum(-1), amihud.cumsum(-1)


def features(returns, dollars, tail_vwap, opening, reference, slots, *, fused: bool = False):
    """Return [session, stock, decision clock, feature] without mixing decision clocks."""
    import torch

    volume_clock_known = torch.isfinite(reference) & (reference > 0)
    reference = torch.where(volume_clock_known, reference, 1.0)
    # Fixed-point boundaries keep CPU and CUDA from disagreeing about a whole bucket at an exact edge.
    ticks = (dollars.double() / reference[..., None].double() * VOLUME_TICKS).round().to(torch.int64)
    ticks = torch.where(volume_clock_known[..., None], ticks, 0)
    if fused:
        from bayn_research.kernels.alpha32_triton import prefix

        clock, signed, price, area, amihud = prefix(returns, dollars, ticks, VOLUME_TICKS)
    else:
        clock, signed, price, area, amihud = _torch_prefix(returns, dollars, ticks)
    observed = (dollars > 0).to(torch.int32)
    seen = observed.cumsum(-1)
    rows = returns.shape[:2]
    offsets = torch.arange(6, device=returns.device)
    boundaries = torch.arange(-BUCKETS, 1, device=returns.device)
    bucket_ticks = VOLUME_TICKS // BUCKETS
    outputs = []

    def gather(series, idx):
        return series.gather(-1, idx.expand(*rows, idx.shape[-1]))

    for mode in (OPENING, EARLY_CLOSE, CLOSE):
        cut = torch.full_like(slots, 6) if mode == OPENING else slots - int(mode == EARLY_CLOSE)
        end = (cut - 1)[:, None, None]
        total = gather(clock, end)
        total_signed = gather(signed, end)
        whole = total // bucket_ticks
        levels = (whole + boundaries).clamp_min(0) * bucket_ticks
        index = torch.searchsorted(clock, levels).clamp_max(returns.shape[-1] - 1)
        before = (index - 1).clamp_min(0)
        base = torch.where(index > 0, clock.gather(-1, before), 0)
        prior_signed = torch.where(index > 0, signed.gather(-1, before), 0)
        remainder = torch.minimum((levels - base).clamp_min(0), ticks.gather(-1, index))
        flow = prior_signed + remainder * torch.sign(returns.gather(-1, index)).to(torch.int64)
        bucket_flow = flow.diff(dim=-1).to(returns.dtype) / bucket_ticks
        count = whole.clamp(1, BUCKETS)[..., 0]
        partial = (total_signed.to(returns.dtype) / total.clamp_min(1))[..., 0]
        signed_proxy = torch.where(whole[..., 0] >= 1, bucket_flow.sum(-1) / count, partial).clamp(-1, 1)
        vpin = torch.where(whole[..., 0] >= 1, bucket_flow.abs().sum(-1) / count, partial.abs()).clamp(0, 1)
        trades = gather(seen, end)[..., 0]
        impact = gather(amihud, end)[..., 0] / trades.clamp_min(1)
        levy = gather(area, end)[..., 0]
        if mode == OPENING:
            valid = trades == 6
            move, imbalance = opening, torch.zeros_like(opening)
        else:
            window = end - 5 + offsets
            valid = gather(observed, window).sum(-1) == 6
            dv = gather(dollars, window)
            amount = dv.sum(-1).clamp_min(1)
            move = (dv * torch.expm1(gather(returns, window))).sum(-1) / amount
            log_relative = (
                gather(price, window)
                - gather(price, end)
                + (tail_vwap[..., :-1] if mode == EARLY_CLOSE else tail_vwap[..., 1:])
            )
            imbalance = ((dv * torch.exp(-log_relative)).sum(-1).clamp_min(1) / amount).log()
        # The full-session flow/area features remain measurable across sparse tails.
        output = torch.stack((signed_proxy, vpin, impact, levy, move, imbalance), -1)
        valid_flow = (trades > 0) & volume_clock_known
        valid_columns = torch.stack((valid_flow, valid_flow, trades > 0, valid_flow, valid, valid), -1)
        outputs.append(torch.where(valid_columns, output, torch.nan))
    return torch.stack(outputs, dim=-2)
