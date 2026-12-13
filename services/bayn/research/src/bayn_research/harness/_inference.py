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
_CHUNK_BYTES = 40 * 1024 * 1024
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


def _array(x: np.ndarray, device: str | None) -> Any:
    if device is None:
        return x
    import torch

    return torch.as_tensor(x, device=device)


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
    circular = np.concatenate((table, table[: length - 1]))
    return np.lib.stride_tricks.sliding_window_view(circular, length, axis=0).sum(-1)


def _quantiles_inplace(rows: np.ndarray) -> np.ndarray:
    """Exact linear-interpolated [0.025, 0.5, 0.975] quantiles along axis 1 of contiguous (K, DRAWS)."""
    n = rows.shape[1]
    positions = [q * (n - 1) for q in _QUANTILES]
    lows = [math.floor(p) for p in positions]
    highs = [math.ceil(p) for p in positions]
    rows.partition(tuple(sorted(set(lows + highs))), axis=1)
    out = np.empty((len(_QUANTILES), rows.shape[0]), dtype=np.float64)
    for idx, (lo, hi, pos) in enumerate(zip(lows, highs, positions, strict=True)):
        frac = pos - lo
        out[idx] = rows[:, lo] + frac * (rows[:, hi] - rows[:, lo]) if frac else rows[:, lo]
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


def _stepdown_rows(null_rows: np.ndarray, observed: np.ndarray) -> tuple[np.ndarray, np.ndarray]:
    """Compute per-trial family-max and Romano-Wolf stepdown p-values from contiguous (K, DRAWS)."""
    order = np.argsort(-observed, kind="stable")
    tol = 1e-12 + 1e-12 * np.abs(observed)
    n_draws = null_rows.shape[1]
    running = np.full(n_draws, -np.inf)
    step_p = np.empty(len(observed), dtype=np.float64)
    for pos in range(len(order) - 1, -1, -1):
        idx = order[pos]
        np.maximum(running, null_rows[idx], out=running)
        step_p[pos] = (1 + np.count_nonzero((observed[idx] - running) <= tol[idx])) / (1 + n_draws)
    family_max_p = (1 + np.count_nonzero((observed[:, None] - running) <= tol[:, None], axis=1)) / (1 + n_draws)
    romano_wolf_p = np.empty_like(observed)
    romano_wolf_p[order] = np.maximum.accumulate(step_p)
    return family_max_p, romano_wolf_p


def _resample_many(
    returns_list: Sequence[np.ndarray],
    excess_list: Sequence[np.ndarray],
    seed: int,
    device: str | None,
    ref_specs: Sequence[tuple[np.ndarray | None, np.ndarray]] | None = None,
) -> tuple[list[np.ndarray], list[np.ndarray], list[float], list[np.ndarray], list[np.ndarray]]:
    """Shared circular block bootstrap and disjoint sign blocks across tiers with bounded chunk memory."""
    m_tiers = len(returns_list)
    t, k = returns_list[0].shape
    full, tail = divmod(t, BLOCK)
    bootstrap, signs = (np.random.default_rng(s) for s in np.random.SeedSequence(seed).spawn(2))

    # Phase 1: Circular block bootstrap + White reality check.
    same_excess = False
    ref_indices: list[int | None] = []
    if ref_specs is not None:
        unique_refs: list[np.ndarray] = []
        for ref_col, _scale in ref_specs:
            if ref_col is None:
                ref_indices.append(None)
                continue
            found = next((i for i, prev in enumerate(unique_refs) if np.array_equal(prev, ref_col)), None)
            if found is None:
                found = len(unique_refs)
                unique_refs.append(ref_col)
            ref_indices.append(found)
        parts = [x for r in returns_list for x in (r, r**2)]
        parts.extend(u[:, None] for u in unique_refs)
        table = np.hstack(parts)
        stride = 2 * k
    else:
        same_excess = all(e is r or np.array_equal(e, r) for r, e in zip(returns_list, excess_list, strict=True))
        if same_excess:
            table = np.hstack([x for r in returns_list for x in (r, r**2)])
            stride = 2 * k
        else:
            table = np.hstack([x for r, e in zip(returns_list, excess_list, strict=True) for x in (r, r**2, e)])
            stride = 3 * k

    windows = _array(_window_sums(table, BLOCK), device)
    partial = _array(_window_sums(table, tail), device) if tail else None
    originals = [e.sum(0) for e in excess_list]
    obs_white = [float(orig.max()) for orig in originals]
    tol_white = [1e-12 + 1e-12 * abs(val) for val in obs_white]
    white_exceed = [0] * m_tiers
    boot = np.empty((m_tiers, k, DRAWS), dtype=np.float64)

    chunk = _chunk_size(DRAWS, 8 * (t + 2 * full + table.shape[1] + 5 * k))
    w_one = np.broadcast_to(1.0, (chunk * full,))
    ref_offset = m_tiers * stride
    # Reduce repeated starts to counts in bounded chunks. Never allocate a draws x sessions x trials cube.
    for i in range(0, DRAWS, chunk):
        n = min(chunk, DRAWS - i)
        rows = slice(i, i + n)
        starts = bootstrap.integers(t, size=(n, full + bool(tail)))
        bins = starts[:, :full] + np.arange(n)[:, None] * t
        counts = np.bincount(bins.ravel(), weights=w_one[: n * full], minlength=n * t).reshape(n, t)
        del bins
        totals = _array(counts, device) @ windows
        del counts
        if tail:
            totals = totals + partial[_array(np.ascontiguousarray(starts[:, -1]), device)]
        del starts
        draws = _host(totals)
        del totals
        for m in range(m_tiers):
            base = m * stride
            r_tot = draws[:, base : base + k]
            r2_tot = draws[:, base + k : base + 2 * k]
            boot[m, :, rows] = _sharpe(r_tot, r2_tot, t).T
            if ref_specs is not None:
                ri = ref_indices[m]
                if ri is None:
                    ex_tot = r_tot
                else:
                    ex_tot = r_tot - draws[:, ref_offset + ri : ref_offset + ri + 1] * ref_specs[m][1]
            elif same_excess:
                ex_tot = r_tot
            else:
                ex_tot = draws[:, base + 2 * k : base + 3 * k]
            centered_max = (ex_tot - originals[m]).max(1)
            white_exceed[m] += int(np.count_nonzero((obs_white[m] - centered_max) <= tol_white[m]))
        del draws

    prob_pos = [(boot[m] > 0).mean(1) for m in range(m_tiers)]
    boot_ci = [_quantiles_inplace(boot[m]) for m in range(m_tiers)]
    white_p = [(1 + white_exceed[m]) / (1 + DRAWS) for m in range(m_tiers)]
    del boot, windows, partial, table

    # Phase 2: Disjoint sign-block null + family-max & Romano-Wolf stepdown.
    excess_all = excess_list[0] if m_tiers == 1 else np.hstack(excess_list)
    signed_np = np.add.reduceat(excess_all, np.arange(0, t, BLOCK), axis=0)
    del excess_all
    n_blk = len(signed_np)
    signed = _array(signed_np, device)
    del signed_np
    squares_list = [(e**2).sum(0) for e in excess_list]
    null = np.empty((m_tiers, k, DRAWS), dtype=np.float64)

    null_chunk = _chunk_size(DRAWS, 8 * (2 * n_blk + m_tiers * k + 5 * k))
    for i in range(0, DRAWS, null_chunk):
        n = min(null_chunk, DRAWS - i)
        rows = slice(i, i + n)
        flips = signs.integers(2, size=(n, n_blk)).astype(np.float64)
        flips *= 2.0
        flips -= 1.0
        null_tot = _host(_array(flips, device) @ signed)
        del flips
        for m in range(m_tiers):
            null[m, :, rows] = _sharpe(null_tot[:, m * k : (m + 1) * k], squares_list[m], t).T
        del null_tot
    del signed

    family_max_p: list[np.ndarray] = []
    romano_wolf_p: list[np.ndarray] = []
    for m in range(m_tiers):
        observed = _sharpe(originals[m], squares_list[m], t)
        fmax, rw = _stepdown_rows(null[m], observed)
        family_max_p.append(fmax)
        romano_wolf_p.append(rw)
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
