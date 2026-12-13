"""Bounded-memory CPU/CUDA matched-placebo permutation kernel.

Evaluates one matched-placebo contrast: row ``i`` has one observed finite P&L and
``counts[i]`` valid alternatives in ``alternatives[i, :counts[i]]`` of a rectangular
padded ``(n_rows, width)`` tensor. Padded slots ``counts[i]:`` are excluded and may
contain nonfinite values.

Each null draw samples one independent uniform index in ``[0, counts[i])`` per row via
Lemire's exact rejection-sampled multiply-shift rule (zero positional/modulo bias),
accumulates moments and draw totals in ``float64`` (no silent precision loss), uses a
local device ``torch.Generator`` (never touches global RNG), and counts tie-inclusive
exceedances ``null_total >= observed_total`` for ``p_value = (exceedances + 1) / (draws + 1)``.
Working memory is bounded by ``chunk_bytes`` (default 16 MiB) for full-scale runs such
as ``524,288 x 1,198 x 10``.
"""

from __future__ import annotations

import math
from dataclasses import dataclass
from typing import Literal

try:
    import torch  # type: ignore[import-not-found]
except ImportError:  # pragma: no cover - optional GPU accelerator
    torch = None  # type: ignore[assignment]

__all__ = ["DEFAULT_CHUNK_BYTES", "MatchedPlaceboResult", "matched_placebo_contrast"]

DEFAULT_CHUNK_BYTES: int = 16 * 1024 * 1024
_SAMPLE_BITS: int = 31
_SAMPLE_MOD: int = 1 << _SAMPLE_BITS
_MAX_SEED: int = (1 << 64) - 1


@dataclass(frozen=True)
class MatchedPlaceboResult:
    """Outcome of one matched-placebo contrast.

    When ``identifiable`` is ``False`` (``reason`` is ``"no_support"`` for ``n_rows == 0``
    or ``"zero_variance"`` for zero exact conditional null variance), ``exceedances`` and
    ``p_value`` are ``None`` so degenerate contrasts fail closed.
    """

    identifiable: bool
    reason: Literal["no_support", "zero_variance"] | None
    n_rows: int
    draws: int
    seed: int
    observed_total: float | None
    null_mean: float | None
    null_std: float | None
    exceedances: int | None
    p_value: float | None


def _check_int(name: str, value: int, low: int, high: int | None = None) -> None:
    if isinstance(value, bool) or not isinstance(value, int):
        raise TypeError(f"{name} must be an int")
    if value < low or (high is not None and value > high):
        bound = f">= {low}" if high is None else f"in [{low}, {high}]"
        raise ValueError(f"{name} must be {bound}")


def _validate_request(
    observations: torch.Tensor,
    alternatives: torch.Tensor,
    counts: torch.Tensor,
    *,
    draws: int,
    seed: int,
    chunk_bytes: int,
) -> tuple[int, int]:
    if torch is None:
        raise ModuleNotFoundError("PyTorch is required for matched_placebo_contrast")
    _check_int("draws", draws, 1)
    _check_int("seed", seed, 0, _MAX_SEED)
    _check_int("chunk_bytes", chunk_bytes, 1)

    if not all(isinstance(t, torch.Tensor) for t in (observations, alternatives, counts)):
        raise TypeError("observations, alternatives, and counts must be torch.Tensor instances")
    if observations.requires_grad or alternatives.requires_grad:
        raise ValueError("matched_placebo_contrast does not support autograd tensors")

    device = observations.device
    if device.type not in ("cpu", "cuda"):
        raise ValueError(f"matched_placebo_contrast supports cpu and cuda devices, got {device.type}")
    if alternatives.device != device or counts.device != device:
        raise ValueError("observations, alternatives, and counts must share the same device")

    float_dtypes = (torch.float32, torch.float64)
    count_dtypes = (torch.uint8, torch.int8, torch.int16, torch.int32, torch.int64)
    if observations.dtype not in float_dtypes or alternatives.dtype not in float_dtypes:
        raise ValueError(
            "observations and alternatives must be float32 or float64, "
            f"got {observations.dtype} and {alternatives.dtype}"
        )
    if counts.dtype not in count_dtypes:
        raise ValueError(f"counts must be an integer tensor (not bool or float), got {counts.dtype}")

    if observations.ndim != 1 or alternatives.ndim != 2 or counts.ndim != 1:
        raise ValueError(
            "expected 1D observations, 2D alternatives, and 1D counts; "
            f"got {tuple(observations.shape)}, {tuple(alternatives.shape)}, {tuple(counts.shape)}"
        )
    n_rows, width = alternatives.shape
    if observations.shape[0] != n_rows or counts.shape[0] != n_rows:
        raise ValueError(
            f"row count mismatch: observations={observations.shape[0]}, alternatives={n_rows}, counts={counts.shape[0]}"
        )
    if width > _SAMPLE_MOD:
        raise ValueError(f"alternatives width {width} exceeds maximum supported {_SAMPLE_MOD}")
    return n_rows, width


def _scaled_row_std(
    delta: torch.Tensor, counts_f64: torch.Tensor, row_const: torch.Tensor, *, factor: float = 1.0
) -> torch.Tensor:
    scale = delta.abs().amax(dim=1)
    safe = torch.where(scale > 0.0, scale, 1.0)
    unit_std = ((delta / safe.unsqueeze(1)).square().sum(dim=1) / counts_f64).sqrt()
    return torch.where(row_const, 0.0, (scale * unit_std) * factor)


def _exact_moments(
    obs_f64: torch.Tensor,
    clean_alts: torch.Tensor,
    counts_i64: torch.Tensor,
    valid_mask: torch.Tensor,
) -> tuple[torch.Tensor, float, float, float, bool]:
    """Compute observed total and exact conditional mean/std from valid alternatives."""
    first = clean_alts[:, :1]
    row_const = (~valid_mask | (clean_alts == first)).all(dim=1)
    counts_f64 = counts_i64.to(torch.float64)

    shifted = torch.where(valid_mask, clean_alts - first, 0.0)
    shifted_ok = torch.isfinite(shifted).all(dim=1)
    shifted_safe = torch.where(shifted_ok.unsqueeze(1), shifted, 0.0)
    shifted_mean = shifted_safe.sum(dim=1) / counts_f64
    use_shifted = shifted_ok & torch.isfinite(shifted_mean)
    safe_shifted_mean = torch.where(use_shifted, shifted_mean, 0.0)
    row_mean_shifted = first.squeeze(1) + safe_shifted_mean
    row_mean_div = (clean_alts / counts_f64.unsqueeze(1)).sum(dim=1)
    row_mean = torch.where(
        row_const,
        first.squeeze(1),
        torch.where(use_shifted & torch.isfinite(row_mean_shifted), row_mean_shifted, row_mean_div),
    )

    # Match draw reduction axis (dim=1) so a draw equal to observations reduces identically.
    observed_total_t = obs_f64.unsqueeze(0).sum(dim=1)[0]
    null_mean_t = row_mean.sum()

    if bool(row_const.all().item()):
        observed_total, null_mean = torch.stack((observed_total_t, null_mean_t)).tolist()
        if not (math.isfinite(observed_total) and math.isfinite(null_mean)):
            raise ValueError("contrast moments overflowed float64")
        return observed_total_t, observed_total, null_mean, 0.0, True

    # Center in shifted coordinates before adding back the large offset (avoids adjacent-float rounding loss).
    shifted_centered = torch.where(valid_mask, shifted_safe - safe_shifted_mean.unsqueeze(1), 0.0)
    use_shifted_std = use_shifted & torch.isfinite(shifted_centered).all(dim=1)
    abs_centered = torch.where(valid_mask, clean_alts - row_mean.unsqueeze(1), 0.0)
    centered = torch.where(use_shifted_std.unsqueeze(1), shifted_centered, abs_centered)
    if bool(torch.isfinite(centered).all().item()):
        row_std = _scaled_row_std(centered, counts_f64, row_const)
    else:
        half_centered = torch.where(valid_mask, clean_alts * 0.5 - (row_mean * 0.5).unsqueeze(1), 0.0)
        row_std = _scaled_row_std(
            torch.where(use_shifted_std.unsqueeze(1), shifted_centered * 0.5, half_centered),
            counts_f64,
            row_const,
            factor=2.0,
        )

    max_std = row_std.amax()
    safe_max = torch.where(max_std > 0.0, max_std, 1.0)
    null_std_t = torch.where(max_std > 0.0, max_std * (row_std / safe_max).square().sum().sqrt(), 0.0)

    observed_total, null_mean, null_std = torch.stack((observed_total_t, null_mean_t, null_std_t)).tolist()
    if not (math.isfinite(observed_total) and math.isfinite(null_mean) and math.isfinite(null_std)):
        raise ValueError("contrast moments overflowed float64")
    return observed_total_t, observed_total, null_mean, null_std, null_std == 0.0


def _prepare_sampler(counts_i64: torch.Tensor, *, bits: int = _SAMPLE_BITS) -> tuple[torch.Tensor, bool]:
    """Validate bit-width support ``1 <= counts <= 2**bits`` and return Lemire rejection thresholds."""
    _check_int("bits", bits, 1, _SAMPLE_BITS)
    mod = 1 << bits
    if not bool(((counts_i64 >= 1) & (counts_i64 <= mod)).all().item()):
        raise ValueError(f"counts must satisfy 1 <= count <= {mod} for {bits}-bit sampling")
    thresh = torch.remainder(torch.tensor(mod, device=counts_i64.device, dtype=torch.int64), counts_i64)
    return thresh, bool((thresh != 0).any().item())


def _fill_uniform_indices(
    m_buf: torch.Tensor,
    low_buf: torch.Tensor,
    rej_buf: torch.Tensor | None,
    counts_i64: torch.Tensor,
    thresh: torch.Tensor,
    gen: torch.Generator,
    *,
    has_reject: bool,
    bits: int = _SAMPLE_BITS,
    validate: bool = True,
) -> None:
    """Fill ``m_buf`` of shape ``(n, n_rows)`` with exact unbiased uniform indices in ``[0, counts)``."""
    _check_int("bits", bits, 1, _SAMPLE_BITS)
    mod = 1 << bits
    mask = mod - 1
    if validate:
        expected_thresh, expected_reject = _prepare_sampler(counts_i64, bits=bits)
        if not bool(torch.equal(thresh, expected_thresh)) or (expected_reject and not has_reject):
            raise ValueError("rejection thresholds do not match counts and sampling bit width")

    n, n_rows = m_buf.shape
    n1 = (n + 1) // 2
    n2 = n - n1
    torch.randint(0, 1 << (2 * bits), (n1, n_rows), out=low_buf[:n1], generator=gen)
    torch.bitwise_and(low_buf[:n1], mask, out=m_buf[:n1])
    if n2:
        torch.bitwise_right_shift(low_buf[:n2], bits, out=m_buf[n1:])
    m_buf.mul_(counts_i64)

    if has_reject:
        if rej_buf is None:
            raise ValueError("rej_buf must be provided when has_reject is True")
        torch.bitwise_and(m_buf, mask, out=low_buf)
        torch.lt(low_buf, thresh, out=rej_buf)
        while bool(rej_buf.any().item()):
            r_rows, r_cols = rej_buf.nonzero(as_tuple=True)
            u_new = torch.randint(0, mod, (r_rows.numel(),), dtype=torch.int64, device=m_buf.device, generator=gen)
            m_new = u_new * counts_i64[r_cols]
            m_buf[r_rows, r_cols] = m_new
            rej_buf[r_rows, r_cols] = (m_new & mask) < thresh[r_cols]

    m_buf.bitwise_right_shift_(bits)


def matched_placebo_contrast(
    observations: torch.Tensor,
    alternatives: torch.Tensor,
    counts: torch.Tensor,
    *,
    draws: int,
    seed: int,
    chunk_bytes: int = DEFAULT_CHUNK_BYTES,
) -> MatchedPlaceboResult:
    """Evaluate one variable-support matched-placebo contrast on CPU or CUDA.

    Args:
        observations: 1D ``float32``/``float64`` tensor ``(n_rows,)`` of finite observed P&Ls.
        alternatives: 2D ``float32``/``float64`` tensor ``(n_rows, width)`` with valid
            alternatives in ``alternatives[i, :counts[i]]``; padding columns are ignored.
        counts: 1D integer tensor ``(n_rows,)`` with ``1 <= counts[i] <= width``.
        draws: Positive integer Monte Carlo draw count.
        seed: Fixed integer seed in ``[0, 2**64 - 1]`` for a local device generator.
        chunk_bytes: Working-buffer byte budget (default 16 MiB).

    Returns:
        :class:`MatchedPlaceboResult` with exact conditional moments, tie-inclusive
        exceedance count, ``(exceedances + 1) / (draws + 1)`` p-value, and explicit
        ``identifiable=False`` status for ``"no_support"`` or ``"zero_variance"``.
    """
    n_rows, width = _validate_request(
        observations, alternatives, counts, draws=draws, seed=seed, chunk_bytes=chunk_bytes
    )
    if n_rows == 0:
        return MatchedPlaceboResult(False, "no_support", 0, draws, seed, None, None, None, None, None)

    device = observations.device
    with torch.no_grad():
        obs_f64 = observations.to(dtype=torch.float64)
        alts_f64 = alternatives.to(dtype=torch.float64)
        counts_i64 = counts.to(dtype=torch.int64)

        valid_mask = torch.arange(width, device=device, dtype=torch.int64).unsqueeze(0) < counts_i64.unsqueeze(1)
        ok_counts, ok_obs_finite, ok_alt_finite = torch.stack(
            (
                ((counts_i64 >= 1) & (counts_i64 <= width)).all(),
                torch.isfinite(obs_f64).all(),
                (torch.isfinite(alts_f64) | ~valid_mask).all(),
            )
        ).tolist()
        if not ok_counts:
            raise ValueError("counts must satisfy 1 <= count <= alternatives.shape[1]")
        if not ok_obs_finite:
            raise ValueError("observations must be finite")
        if not ok_alt_finite:
            raise ValueError("valid alternatives must be finite")

        clean_alts = torch.where(valid_mask, alts_f64, 0.0)
        observed_total_t, observed_total, null_mean, null_std, zero_variance = _exact_moments(
            obs_f64, clean_alts, counts_i64, valid_mask
        )
        if zero_variance:
            return MatchedPlaceboResult(
                False, "zero_variance", n_rows, draws, seed, observed_total, null_mean, 0.0, None, None
            )

        check_draw_overflow = not bool(torch.isfinite(clean_alts.abs().amax(dim=1).sum()).item())
        thresh, has_reject = _prepare_sampler(counts_i64)
        bytes_per_elem = 17 if has_reject else 16
        chunk_draws = max(1, min(draws, chunk_bytes // (bytes_per_elem * n_rows)))
        if 2 <= chunk_draws < draws:
            chunk_draws -= chunk_draws & 1

        alt_t = clean_alts.T.contiguous()
        m_buf = torch.empty((chunk_draws, n_rows), dtype=torch.int64, device=device)
        val_buf = torch.empty((chunk_draws, n_rows), dtype=torch.float64, device=device)
        low_buf = val_buf.view(torch.int64)
        rej_buf = torch.empty((chunk_draws, n_rows), dtype=torch.bool, device=device) if has_reject else None

        gen = torch.Generator(device=device).manual_seed(seed)
        exceedances_dev = torch.zeros((), dtype=torch.int64, device=device)

        for start in range(0, draws, chunk_draws):
            n = min(chunk_draws, draws - start)
            _fill_uniform_indices(
                m_buf[:n],
                low_buf[:n],
                None if rej_buf is None else rej_buf[:n],
                counts_i64,
                thresh,
                gen,
                has_reject=has_reject,
                validate=False,
            )
            vals = val_buf[:n]
            torch.gather(alt_t, 0, m_buf[:n], out=vals)
            totals = vals.sum(dim=1)
            if check_draw_overflow and not bool(torch.isfinite(totals).all().item()):
                raise ValueError("null draw sum overflowed float64")
            exceedances_dev.add_((totals >= observed_total_t).sum(dtype=torch.int64))

        exceedances = int(exceedances_dev.item())
        return MatchedPlaceboResult(
            True,
            None,
            n_rows,
            draws,
            seed,
            observed_total,
            null_mean,
            null_std,
            exceedances,
            (exceedances + 1) / (draws + 1),
        )
