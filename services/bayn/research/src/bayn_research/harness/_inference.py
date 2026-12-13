"""Full-family selection diagnostics. All trial columns share each time split and random draw."""

from __future__ import annotations

import itertools
import math
from collections.abc import Sequence
from dataclasses import dataclass
from typing import Any

import numpy as np

from bayn_research.validation import ANNUAL_SESSIONS, EULER_GAMMA, normal_cdf, normal_quantile

DRAWS = 10_000
BLOCK = 5
_CHUNK_BYTES = 16 * 1024 * 1024
_QUANTILES = (0.025, 0.5, 0.975)


@dataclass(frozen=True)
class Inference:
    n_eff: int
    trial_daily_sharpe_std: float
    dsr: tuple[float | None, ...]
    pbo: float | None
    bootstrap_sharpe_ci: np.ndarray
    bootstrap_prob_positive: np.ndarray
    white_p: float
    family_max_p: np.ndarray
    romano_wolf_p: np.ndarray
    seed: int
    groups: int
    purge: int
    embargo: int
    draws: int = DRAWS
    block: int = BLOCK


def _sharpe(total: np.ndarray, squares: np.ndarray, n: int | np.ndarray) -> np.ndarray:
    centered = squares - total**2 / n
    sd = np.sqrt(np.maximum(0, centered) / (n - 1))
    return np.divide(
        total * math.sqrt(ANNUAL_SESSIONS) / n, sd, out=np.zeros_like(total), where=centered > squares * 1e-14
    )


def _array(x: np.ndarray, device: str | None, *, float64: bool = False) -> Any:
    if device is None:
        return x
    import torch

    tensor = torch.as_tensor(x, device=device)
    return tensor.to(torch.float64) if float64 else tensor


def _host(x: Any) -> np.ndarray:
    return x if isinstance(x, np.ndarray) else x.cpu().numpy()


def _chunk_size(draws: int, bytes_per_row: int) -> int:
    max_rows = max(1, min(draws, _CHUNK_BYTES // max(8, bytes_per_row)))
    chunks = math.ceil(draws / max_rows)
    return math.ceil(draws / chunks)


def _cscv_plan(t: int, groups: int, purge: int, embargo: int) -> tuple[np.ndarray, np.ndarray, np.ndarray]:
    """Compress all equal-group purged/embargoed CSCV masks onto atomic intervals between cutpoints."""
    if groups % 2 or not 2 <= groups <= 14:
        raise ValueError("CSCV requires a family and 2..14 even groups")
    if purge < 0 or embargo < 0:
        raise ValueError("purge_sessions and embargo_sessions must be non-negative")
    if t < groups:
        raise ValueError(f"n_sessions ({t}) must be >= n_groups ({groups})")
    base, rem = divmod(t, groups)
    edges = np.empty(groups + 1, dtype=np.intp)
    edges[0] = 0
    for g in range(groups):
        edges[g + 1] = edges[g] + base + (g < rem)
    cuts = np.unique(np.concatenate((edges, np.maximum(0, edges[:-1] - purge), np.minimum(t, edges[1:] + embargo))))
    seg_starts = cuts[:-1]
    seg_ends = cuts[1:]
    seg_lens = (seg_ends - seg_starts).astype(np.float64)

    starts_g = edges[:-1, None]
    ends_g = edges[1:, None]
    grp_seg = ((seg_starts >= starts_g) & (seg_ends <= ends_g)).astype(np.int32)
    purge_seg = ((seg_starts >= np.maximum(0, starts_g - purge)) & (seg_ends <= starts_g)).astype(np.int32)
    embargo_seg = ((seg_starts >= ends_g) & (seg_ends <= np.minimum(t, ends_g + embargo))).astype(np.int32)

    combos = np.fromiter(
        itertools.chain.from_iterable(itertools.combinations(range(groups), groups // 2)),
        dtype=np.intp,
    ).reshape(-1, groups // 2)
    test_g = np.zeros((len(combos), groups), dtype=np.int32)
    test_g[np.arange(len(combos))[:, None], combos] = 1
    is_start = test_g.copy()
    is_start[:, 1:] &= 1 - test_g[:, :-1]
    is_end = test_g.copy()
    is_end[:, :-1] &= 1 - test_g[:, 1:]

    test_m = (test_g @ grp_seg) > 0
    excl_m = ((is_start @ purge_seg) + (is_end @ embargo_seg)) > 0
    train_m = ~(test_m | excl_m)
    masks = np.stack((train_m, test_m), axis=0).astype(np.float64)
    counts = (masks @ seg_lens)[..., None]
    if np.any(counts < 2):
        raise ValueError("fewer than two sessions after purge/embargo")
    return seg_starts, masks, counts


def _cscv_pbo_many(
    returns_list: Sequence[np.ndarray],
    *,
    groups: int,
    purge: int,
    embargo: int,
    device: str | None = None,
) -> list[float]:
    normalized = [np.asarray(r, dtype=np.float64) for r in returns_list]
    t, k = normalized[0].shape
    if k < 2:
        raise ValueError("CSCV requires a family and 2..14 even groups")
    seg_starts, masks, counts = _cscv_plan(t, groups, purge, embargo)
    cols = np.hstack([x for r in normalized for x in (r, r**2)])
    seg_sums = np.add.reduceat(cols, seg_starts, axis=0)
    totals = _host(_array(masks, device) @ _array(seg_sums, device))
    totals = totals.reshape(2, masks.shape[1], len(normalized), 2, k)
    pbos: list[float] = []
    for idx in range(len(normalized)):
        train, test = _sharpe(totals[:, :, idx, 0, :], totals[:, :, idx, 1, :], counts)
        chosen = np.take_along_axis(test, train.argmax(axis=1, keepdims=True), axis=1)
        pbos.append(float(np.mean((test > chosen).sum(1) >= (test < chosen).sum(1))))
    return pbos


def cscv_pbo(
    returns: np.ndarray,
    *,
    groups: int,
    purge: int,
    embargo: int,
    device: str | None = None,
) -> float:
    """All equal group-count partitions. First in-sample maximum wins; OOS median ties fail."""
    return _cscv_pbo_many((returns,), groups=groups, purge=purge, embargo=embargo, device=device)[0]


def _window_sums(table: np.ndarray, length: int) -> np.ndarray:
    if length == 1:
        return table
    out = table.copy()
    for shift in range(1, length):
        out[:-shift] += table[shift:]
        out[-shift:] += table[:shift]
    return out


def _quantiles_from_v_inplace(rows: np.ndarray, t: int) -> np.ndarray:
    """Exact linear-interpolated [0.025, 0.5, 0.975] Sharpe quantiles from monotone v = copysign(S1^2/S2, S1)."""
    n = rows.shape[1]
    positions = [q * (n - 1) for q in _QUANTILES]
    lows = [math.floor(p) for p in positions]
    highs = [math.ceil(p) for p in positions]
    rows.partition(tuple(sorted(set(lows + highs))), axis=1)
    c_sr = math.sqrt(ANNUAL_SESSIONS * (t - 1) / t)

    def to_sharpe(v: np.ndarray) -> np.ndarray:
        av = np.abs(v)
        sr = c_sr * np.sqrt(av / (t - av))
        return np.where(av > 0.0, np.copysign(sr, v), 0.0)

    out = np.empty((len(_QUANTILES), rows.shape[0]), dtype=np.float64)
    for idx, (lo, hi, pos) in enumerate(zip(lows, highs, positions, strict=True)):
        frac = pos - lo
        s_lo = to_sharpe(rows[:, lo])
        if frac:
            s_hi = to_sharpe(rows[:, hi])
            out[idx] = s_lo + frac * (s_hi - s_lo)
        else:
            out[idx] = s_lo
    return out


def _dsr_z_factor(n_eff: int) -> float:
    if n_eff < 2:
        return 0.0
    z1 = normal_quantile(1.0 - 1.0 / n_eff)
    z2 = normal_quantile(1.0 - 1.0 / (n_eff * math.e))
    return (1.0 - EULER_GAMMA) * z1 + EULER_GAMMA * z2


def _dsr_tier(
    returns: np.ndarray,
    n_eff: int,
    trial_daily_sharpe_std: float,
    z_factor: float,
) -> tuple[float | None, ...]:
    arr = np.asarray(returns, dtype=np.float64)
    t, k = arr.shape
    ptp = np.ptp(arr, axis=0)
    mean = arr.mean(0)
    std = arr.std(axis=0, ddof=1)
    centered = arr - mean
    c2 = centered * centered
    var = c2.mean(0)
    safe_var = np.where(var > 0.0, var, 1.0)
    skew = (c2 * centered).mean(0) / (safe_var**1.5)
    kurt = (c2 * c2).mean(0) / (safe_var**2)
    sr0 = max(0.0, trial_daily_sharpe_std * z_factor) if n_eff >= 2 and trial_daily_sharpe_std > 0.0 else 0.0
    scale = math.sqrt(t - 1)
    out: list[float | None] = []
    for j in range(k):
        sd = float(std[j])
        if ptp[j] == 0.0 or not math.isfinite(sd) or sd <= 0.0 or var[j] <= 0.0:
            out.append(None)
            continue
        sr_obs = float(mean[j]) / sd
        denom = 1.0 - float(skew[j]) * sr_obs + ((float(kurt[j]) - 1.0) * (sr_obs**2)) / 4.0
        if denom <= 0.0:
            out.append(None)
            continue
        out.append(normal_cdf(((sr_obs - sr0) * scale) / math.sqrt(denom)))
    return tuple(out)


def _counts_dtype(full: int, device: str | None) -> np.dtype[Any]:
    if device is None:
        return np.dtype(np.float64)
    if full <= 255:
        return np.dtype(np.uint8)
    if full <= 32_767:
        return np.dtype(np.int16)
    return np.dtype(np.int32)


def _bootstrap_phase(
    returns_list: Sequence[np.ndarray],
    excess_list: Sequence[np.ndarray],
    originals: list[np.ndarray],
    bootstrap: np.random.Generator,
    device: str | None,
    ref_specs: Sequence[tuple[np.ndarray | None, np.ndarray]] | None,
) -> tuple[list[np.ndarray], list[np.ndarray], list[float]]:
    """Circular block bootstrap + White reality check with reused chunk buffers and monotone Sharpe quantiles."""
    m_tiers = len(returns_list)
    t, k = returns_list[0].shape
    mk = m_tiers * k
    full, tail = divmod(t, BLOCK)

    same_excess = False
    ref_indices: list[int | None] = []
    unique_refs: list[np.ndarray] = []
    if ref_specs is not None:
        for ref_col, _scale in ref_specs:
            if ref_col is None:
                ref_indices.append(None)
                continue
            found = next((i for i, prev in enumerate(unique_refs) if np.array_equal(prev, ref_col)), None)
            if found is None:
                found = len(unique_refs)
                unique_refs.append(ref_col)
            ref_indices.append(found)
        n_extra = len(unique_refs)
    else:
        same_excess = all(e is r or np.array_equal(e, r) for r, e in zip(returns_list, excess_list, strict=True))
        n_extra = 0 if same_excess else mk

    n_cols = 2 * mk + n_extra
    table = np.empty((t, n_cols), dtype=np.float64)
    for m, r in enumerate(returns_list):
        s0, s1 = m * k, (m + 1) * k
        table[:, s0:s1] = r
        np.square(r, out=table[:, mk + s0 : mk + s1])
    if ref_specs is not None:
        for ri, u in enumerate(unique_refs):
            table[:, 2 * mk + ri] = u
    elif not same_excess:
        for m, e in enumerate(excess_list):
            table[:, 2 * mk + m * k : 2 * mk + (m + 1) * k] = e

    windows = _array(_window_sums(table, BLOCK), device)
    partial = _array(_window_sums(table, tail), device) if tail else None
    del table

    obs_white = [float(orig.max()) for orig in originals]
    tol_white = [1e-12 + 1e-12 * abs(val) for val in obs_white]
    white_exceed = [0] * m_tiers
    boot = np.empty((mk, DRAWS), dtype=np.float64)
    pos_counts = np.zeros(mk, dtype=np.int64)

    all_same_ref = ref_specs is not None and len(unique_refs) == 1 and all(ri == 0 for ri in ref_indices)
    no_ref_sub = (ref_specs is not None and not unique_refs) or (ref_specs is None and same_excess)
    all_scales = np.concatenate([s for _, s in ref_specs]) if (all_same_ref and ref_specs is not None) else None
    all_orig = np.concatenate(originals)

    c_dtype = _counts_dtype(full, device)
    c_one = c_dtype.type(1)
    # Budget for both host counts buffer and widened float64 device counts so host and GPU VRAM stay bounded.
    counts_row_bytes = (8 + c_dtype.itemsize) * t if device is not None else 8 * t
    bytes_per_row = counts_row_bytes + 8 * (full + (full if tail else 0) + n_cols + mk)
    chunk = _chunk_size(DRAWS, bytes_per_row)

    offsets = np.arange(chunk, dtype=np.intp)[:, None] * t
    counts_buf = np.empty(chunk * t, dtype=c_dtype)
    bins_buf = np.empty((chunk, full), dtype=np.intp) if tail else None
    totals_buf = np.empty((chunk, n_cols), dtype=np.float64) if device is None else None
    v_buf = np.empty((chunk, mk), dtype=np.float64)
    v_lim = t * (1.0 - 1e-14)

    # Reduce repeated starts to counts in bounded chunks. Never allocate a draws x sessions x trials cube.
    for i in range(0, DRAWS, chunk):
        n = min(chunk, DRAWS - i)
        rows = slice(i, i + n)
        starts = bootstrap.integers(t, size=(n, full + bool(tail)))
        counts_1d = counts_buf[: n * t]
        counts_1d.fill(0)
        tail_idx: np.ndarray | None = None
        if bins_buf is not None:
            tail_idx = np.ascontiguousarray(starts[:, -1])
            bins = bins_buf[:n]
            np.add(starts[:, :full], offsets[:n], out=bins)
            del starts
            np.add.at(counts_1d, bins.ravel(), c_one)
        else:
            starts += offsets[:n]
            np.add.at(counts_1d, starts.ravel(), c_one)
            del starts
        counts = counts_1d.reshape(n, t)

        if totals_buf is not None:
            draws = totals_buf[:n]
            np.matmul(counts, windows, out=draws)
            if partial is not None and tail_idx is not None:
                draws += partial[tail_idx]
        else:
            totals = _array(counts, device, float64=True) @ windows
            if partial is not None and tail_idx is not None:
                totals = totals + partial[_array(tail_idx, device)]
            draws = _host(totals)
            del totals

        r_tot = draws[:, :mk]
        r2_tot = draws[:, mk : 2 * mk]
        v = v_buf[:n]
        np.multiply(r_tot, r_tot, out=v)
        pos_r2 = r2_tot > 0.0
        np.divide(v, r2_tot, out=v, where=pos_r2)
        bad = (~pos_r2) | (v >= v_lim)
        if bad.any():
            v[bad] = 0.0
            pos_counts += np.count_nonzero((r_tot > 0.0) & (~bad), axis=0)
        else:
            pos_counts += np.count_nonzero(r_tot > 0.0, axis=0)
        np.copysign(v, r_tot, out=v)
        boot[:, rows] = v.T

        if all_scales is not None:
            np.multiply(draws[:, 2 * mk : 2 * mk + 1], all_scales, out=v)
            v += all_orig
            np.subtract(r_tot, v, out=v)
            cmax_all = v.reshape(n, m_tiers, k).max(axis=2)
            for m in range(m_tiers):
                white_exceed[m] += int(np.count_nonzero((obs_white[m] - cmax_all[:, m]) <= tol_white[m]))
        elif no_ref_sub:
            np.subtract(r_tot, all_orig, out=v)
            cmax_all = v.reshape(n, m_tiers, k).max(axis=2)
            for m in range(m_tiers):
                white_exceed[m] += int(np.count_nonzero((obs_white[m] - cmax_all[:, m]) <= tol_white[m]))
        elif ref_specs is None:
            np.subtract(draws[:, 2 * mk :], all_orig, out=v)
            cmax_all = v.reshape(n, m_tiers, k).max(axis=2)
            for m in range(m_tiers):
                white_exceed[m] += int(np.count_nonzero((obs_white[m] - cmax_all[:, m]) <= tol_white[m]))
        else:
            for m in range(m_tiers):
                s0, s1 = m * k, (m + 1) * k
                ex_m = r_tot[:, s0:s1]
                ri = ref_indices[m]
                if ri is not None:
                    ex_m -= draws[:, 2 * mk + ri : 2 * mk + ri + 1] * ref_specs[m][1]
                ex_m -= originals[m]
                centered_max = ex_m.max(axis=1)
                white_exceed[m] += int(np.count_nonzero((obs_white[m] - centered_max) <= tol_white[m]))

    prob_pos = [pos_counts[m * k : (m + 1) * k] / DRAWS for m in range(m_tiers)]
    boot_ci = [_quantiles_from_v_inplace(boot[m * k : (m + 1) * k], t) for m in range(m_tiers)]
    white_p = [(1 + white_exceed[m]) / (1 + DRAWS) for m in range(m_tiers)]
    return boot_ci, prob_pos, white_p


def _signflip_phase(
    excess_list: Sequence[np.ndarray],
    originals: list[np.ndarray],
    signs: np.random.Generator,
    device: str | None,
) -> tuple[list[np.ndarray], list[np.ndarray]]:
    """Disjoint sign-block null with streaming u-space stepdown (no full M x K x DRAWS null cube)."""
    m_tiers = len(excess_list)
    t, k = excess_list[0].shape
    mk = m_tiers * k

    excess_all = excess_list[0] if m_tiers == 1 else np.hstack(excess_list)
    signed_np = np.add.reduceat(excess_all, np.arange(0, t, BLOCK), axis=0)
    del excess_all
    n_blk = len(signed_np)
    squares_list = [(e**2).sum(0) for e in excess_list]
    squares_all = np.concatenate(squares_list)

    # For fixed column squares S2, Sharpe = c_sr * u / sqrt(1 - u^2) is strictly monotone in u = S1 / sqrt(t * S2).
    c_sr = math.sqrt(ANNUAL_SESSIONS * (t - 1) / t)
    inv_norm = np.zeros(mk, dtype=np.float64)
    nz = squares_all > 0.0
    inv_norm[nz] = 1.0 / np.sqrt(t * squares_all[nz])
    signed_u = signed_np * inv_norm
    del signed_np

    orders: list[np.ndarray] = []
    u_thresh_asc = np.empty((m_tiers, k), dtype=np.float64)
    perm = np.empty(mk, dtype=np.intp)
    for m in range(m_tiers):
        obs_m = _sharpe(originals[m], squares_list[m], t)
        order_m = np.argsort(-obs_m, kind="stable")
        orders.append(order_m)
        order_asc = order_m[::-1]
        obs_asc = obs_m[order_asc]
        tol_asc = 1e-12 + 1e-12 * np.abs(obs_asc)
        y = (obs_asc - tol_asc) / c_sr
        u_thresh_asc[m] = y / np.hypot(1.0, y)
        perm[m * k : (m + 1) * k] = m * k + order_asc

    signed_u = np.ascontiguousarray(signed_u[:, perm])
    # Columns whose L1 block-sum norm < 1 - 1e-12 can never reach 1 - u^2 <= 1e-14 under any +-1 flip.
    degen_cols = np.flatnonzero(np.abs(signed_u).sum(axis=0) >= 1.0 - 1e-12)
    signed_sum = signed_u.sum(axis=0)
    signed_mat = _array(signed_u * 2.0, device)
    del signed_u

    flips_dtype = np.dtype(np.float64 if device is None else np.uint8)
    # Budget for host bits/flips and widened float64 device flips.
    flips_row_bytes = (16 + flips_dtype.itemsize) * n_blk if device is not None else 16 * n_blk
    bytes_per_row = flips_row_bytes + 8 * mk
    null_chunk = _chunk_size(DRAWS, bytes_per_row)

    flips_buf = np.empty((null_chunk, n_blk), dtype=flips_dtype)
    null_buf = np.empty((null_chunk, mk), dtype=np.float64) if device is None else None
    step_exceed = np.zeros((m_tiers, k), dtype=np.int64)
    fmax_u = np.empty((DRAWS, m_tiers), dtype=np.float64)

    for i in range(0, DRAWS, null_chunk):
        n = min(null_chunk, DRAWS - i)
        bits = signs.integers(2, size=(n, n_blk))
        flips = flips_buf[:n]
        np.copyto(flips, bits, casting="unsafe")
        del bits
        if null_buf is not None:
            null_u = null_buf[:n]
            np.matmul(flips, signed_mat, out=null_u)
        else:
            null_u = _host(_array(flips, device, float64=True) @ signed_mat)
        null_u -= signed_sum
        if len(degen_cols):
            for col_idx in degen_cols:
                col = null_u[:, col_idx]
                col[(1.0 - col * col) <= 1e-14] = 0.0
        nu3 = null_u.reshape(n, m_tiers, k)
        np.maximum.accumulate(nu3, axis=2, out=nu3)
        step_exceed += np.count_nonzero(nu3 >= u_thresh_asc, axis=0)
        fmax_u[i : i + n] = nu3[:, :, -1]

    family_max_p: list[np.ndarray] = []
    romano_wolf_p: list[np.ndarray] = []
    for m in range(m_tiers):
        fmax_sorted = np.sort(fmax_u[:, m])
        idx = np.searchsorted(fmax_sorted, u_thresh_asc[m][::-1], side="left")
        fmax = np.empty(k, dtype=np.float64)
        fmax[orders[m]] = (1 + (DRAWS - idx)) / (1 + DRAWS)
        family_max_p.append(fmax)

        step_p = (1 + step_exceed[m][::-1]) / (1 + DRAWS)
        rw = np.empty(k, dtype=np.float64)
        rw[orders[m]] = np.maximum.accumulate(step_p)
        romano_wolf_p.append(rw)
    return family_max_p, romano_wolf_p


def _resample_many(
    returns_list: Sequence[np.ndarray],
    excess_list: Sequence[np.ndarray],
    seed: int,
    device: str | None,
    ref_specs: Sequence[tuple[np.ndarray | None, np.ndarray]] | None = None,
) -> tuple[list[np.ndarray], list[np.ndarray], list[float], list[np.ndarray], list[np.ndarray]]:
    """Shared circular block bootstrap and disjoint sign blocks across tiers with bounded chunk memory."""
    bootstrap, signs = (np.random.default_rng(s) for s in np.random.SeedSequence(seed).spawn(2))
    originals = [e.sum(0) for e in excess_list]
    boot_ci, prob_pos, white_p = _bootstrap_phase(returns_list, excess_list, originals, bootstrap, device, ref_specs)
    family_max_p, romano_wolf_p = _signflip_phase(excess_list, originals, signs, device)
    return boot_ci, prob_pos, white_p, family_max_p, romano_wolf_p


def selection_statistics_many(
    returns_list: Sequence[np.ndarray],
    excess_list: Sequence[np.ndarray],
    *,
    n_eff: int,
    trial_daily_sharpe_stds: Sequence[float | None] | None = None,
    groups: int = 10,
    purge: int = 5,
    embargo: int = 5,
    seed: int = 0,
    device: str | None = None,
    ref_specs: Sequence[tuple[np.ndarray | None, np.ndarray]] | None = None,
) -> list[Inference]:
    """Full-family selection diagnostics across aligned cost tiers sharing CSCV splits and 10k draws."""
    if not returns_list or len(returns_list) != len(excess_list):
        raise ValueError("need aligned finite returns, at least five sessions and N_eff >= family size")
    t, k = returns_list[0].shape
    if t < BLOCK or k < 1 or type(n_eff) is not int or n_eff < k:
        raise ValueError("need aligned finite returns, at least five sessions and N_eff >= family size")
    stds_in = (None,) * len(returns_list) if trial_daily_sharpe_stds is None else tuple(trial_daily_sharpe_stds)
    if len(stds_in) != len(returns_list):
        raise ValueError("invalid trial Sharpe dispersion")

    normalized_returns: list[np.ndarray] = []
    normalized_excess: list[np.ndarray] = []
    resolved_stds: list[float] = []
    for r_in, e_in, std_in in zip(returns_list, excess_list, stds_in, strict=True):
        r = np.asarray(r_in, dtype=np.float64)
        e = r if e_in is r_in else np.asarray(e_in, dtype=np.float64)
        if r.shape != (t, k) or e.shape != (t, k) or not np.isfinite(r).all() or not np.isfinite(e).all():
            raise ValueError("need aligned finite returns, at least five sessions and N_eff >= family size")
        if std_in is None:
            if k == 1 and n_eff > 1:
                raise ValueError("supply Dev trial dispersion for a locked candidate")
            daily_sr = _sharpe(r.sum(0), (r**2).sum(0), t) / math.sqrt(ANNUAL_SESSIONS)
            std_val = float(daily_sr.std(ddof=1)) if k > 1 else 0.0
        else:
            std_val = std_in
        if not math.isfinite(std_val) or std_val < 0:
            raise ValueError("invalid trial Sharpe dispersion")
        normalized_returns.append(r)
        normalized_excess.append(e)
        resolved_stds.append(std_val)

    z_factor = _dsr_z_factor(n_eff)
    dsrs = [
        _dsr_tier(r, n_eff, std_val, z_factor) for r, std_val in zip(normalized_returns, resolved_stds, strict=True)
    ]
    pbos: list[float | None]
    if k > 1:
        pbos = list(_cscv_pbo_many(normalized_returns, groups=groups, purge=purge, embargo=embargo, device=device))
    else:
        pbos = [None] * len(normalized_returns)
    boot_cis, prob_pos, white_ps, family_max_ps, romano_wolf_ps = _resample_many(
        normalized_returns, normalized_excess, seed, device, ref_specs=ref_specs
    )
    return [
        Inference(
            n_eff,
            resolved_stds[m],
            dsrs[m],
            pbos[m],
            boot_cis[m],
            prob_pos[m],
            white_ps[m],
            family_max_ps[m],
            romano_wolf_ps[m],
            seed,
            groups,
            purge,
            embargo,
        )
        for m in range(len(returns_list))
    ]


def selection_statistics(
    returns: np.ndarray,
    excess: np.ndarray,
    *,
    n_eff: int,
    trial_daily_sharpe_std: float | None = None,
    groups: int = 10,
    purge: int = 5,
    embargo: int = 5,
    seed: int = 0,
    device: str | None = None,
) -> Inference:
    """Daily DSR/PBO and paired bootstrap inference against a specified matched benchmark."""
    return selection_statistics_many(
        (returns,),
        (excess,),
        n_eff=n_eff,
        trial_daily_sharpe_stds=(trial_daily_sharpe_std,),
        groups=groups,
        purge=purge,
        embargo=embargo,
        seed=seed,
        device=device,
    )[0]
