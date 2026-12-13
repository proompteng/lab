"""Matched-risk evaluation of synchronous (sessions, trials) decimal net returns."""

from __future__ import annotations

import math
import time
from collections.abc import Mapping, Sequence
from dataclasses import dataclass
from typing import Any

import exchange_calendars as xcals
import numpy as np

from bayn_research.validation import ANNUAL_SESSIONS

from ._inference import Inference, selection_statistics, selection_statistics_many

COST_BPS = (0.5, 1, 2, 3, 5)


@dataclass(frozen=True)
class DailyGrid:
    sessions: tuple[str, ...]
    names: tuple[str, ...]
    net: Mapping[float, Any]


@dataclass(frozen=True)
class ExecutionAudit:
    """Worst exposures over the whole family, plus one time triple per execution (UTC nanoseconds)."""

    overnight_positions: int
    crypto_exposure: float
    peak_active_iex_symbols: int
    observed_at: np.ndarray
    decided_at: np.ndarray
    filled_at: np.ndarray

    def check(self, limit: int = 10) -> None:
        if self.overnight_positions != 0 or self.crypto_exposure != 0:
            raise ValueError("overnight and crypto exposure must both be zero")
        if (
            type(limit) is not int
            or limit <= 0
            or type(self.peak_active_iex_symbols) is not int
            or not 0 <= self.peak_active_iex_symbols <= limit
        ):
            raise ValueError("active IEX symbol limit exceeded or invalid")
        clocks = [np.asarray(v) for v in (self.observed_at, self.decided_at, self.filled_at)]
        if any(c.ndim != 1 or c.shape != clocks[0].shape or c.dtype.kind not in "iu" or (c < 0).any() for c in clocks):
            raise ValueError("expected aligned integer timestamp vectors")
        observed, decided, filled = clocks
        if (
            (self.peak_active_iex_symbols and not len(filled))
            or (observed > decided).any()
            or (decided >= filled).any()
        ):
            raise ValueError("missing or non-causal timestamps")


@dataclass(frozen=True)
class Comparison:
    multiplier: np.ndarray
    metrics: dict[str, np.ndarray]
    incremental_sharpe: np.ndarray
    information_ratio: np.ndarray
    mean_daily_lift: np.ndarray


@dataclass(frozen=True)
class Tier:
    metrics: dict[str, np.ndarray]
    matched: dict[str, Comparison]
    correlation: np.ndarray
    active_overlap: np.ndarray
    inference: Inference


@dataclass(frozen=True)
class Evaluation:
    candidates: tuple[str, ...]
    controls: tuple[str, ...]
    sessions: tuple[str, ...]
    reference: str
    tiers: dict[float, Tier]
    concentration: dict[str, np.ndarray]
    device: str
    elapsed_seconds: float
    trial_sessions_per_second: float


def verify_cuda_device(device: str = "cuda") -> str:
    """Fail closed unless a synchronized FP64 matrix product executes on the requested GPU."""
    try:
        import torch
    except ImportError as exc:
        raise RuntimeError("PyTorch CUDA required") from exc
    target = torch.device(device)
    if target.type != "cuda" or not torch.version.cuda or not torch.cuda.is_available():
        raise RuntimeError("CUDA device required; no CPU fallback")
    x = torch.arange(4, dtype=torch.float64, device=target).reshape(2, 2)
    result = x @ x.T
    torch.cuda.synchronize(target)
    if not result.is_cuda or result[1, 1].item() != 13:
        raise RuntimeError("CUDA FP64 proof failed")
    return f"{result.device} {torch.cuda.get_device_name(target)} CUDA {torch.version.cuda} torch {torch.__version__}"


def _numeric(values: Any, *, where: np.ndarray | None = None) -> np.ndarray:
    if hasattr(values, "detach"):
        values = values.detach().cpu().numpy()
    array = np.asarray(values)
    if where is not None:
        if array.shape != where.shape:
            raise ValueError("expected aligned session/name matrices")
        array = array[where]
    if array.dtype.kind not in "fiu" or not np.isfinite(array).all():
        raise ValueError("expected finite numeric observations; keep missed sessions at zero")
    return array.astype(np.float64, copy=False)


def cost_grid(gross: Any, turnover: Any) -> dict[float, np.ndarray]:
    """Stress both sides of actual filled notional. A 2 bp RT stress charges 1 bp per side."""
    pnl, traded = _numeric(gross), _numeric(turnover)
    if pnl.ndim != 2 or pnl.shape != traded.shape or (traded < 0).any():
        raise ValueError("expected aligned (sessions, trials) gross and absolute turnover")
    return {bp: pnl - traded * (bp / 20_000) for bp in COST_BPS}


def _ratio(a: np.ndarray, b: np.ndarray) -> np.ndarray:
    return np.divide(a, b, out=np.full_like(a, np.nan), where=b != 0)


def _std(r: np.ndarray) -> np.ndarray:
    return np.where(np.ptp(r, axis=0) == 0, 0.0, r.std(axis=0, ddof=1))


def _advance_sliding_max(
    current: np.ndarray, scratch: np.ndarray, step: int, window: int
) -> tuple[np.ndarray, np.ndarray, int]:
    n = len(current)
    while step < window and step < n:
        shift = min(step, window - step)
        scratch[:shift] = current[:shift]
        np.maximum(current[shift:], current[:-shift], out=scratch[shift:])
        current, scratch = scratch, current
        step += shift
    return current, scratch, step


def _zero_risk_metrics(t: int, k: int) -> dict[str, np.ndarray]:
    if t < 2:
        raise ValueError("expected solvent daily returns for at least two sessions")
    return {
        "net": np.zeros(k, dtype=np.float64),
        "cagr": np.zeros(k, dtype=np.float64),
        "volatility": np.zeros(k, dtype=np.float64),
        "sharpe": np.zeros(k, dtype=np.float64),
        "sortino": np.full(k, np.nan, dtype=np.float64),
        "calmar": np.full(k, np.nan, dtype=np.float64),
        "maxdd": np.zeros(k, dtype=np.float64),
        "ulcer_index": np.zeros(k, dtype=np.float64),
        "max_drawdown_duration": np.zeros(k, dtype=np.int64),
        "active_sessions": np.zeros(k, dtype=np.int64),
        "cvar_95": np.zeros(k, dtype=np.float64),
        "cvar_99": np.zeros(k, dtype=np.float64),
        "worst_1d_drawdown": np.zeros(k, dtype=np.float64),
        "worst_1d_return": np.zeros(k, dtype=np.float64),
        "worst_5d_drawdown": np.zeros(k, dtype=np.float64),
        "worst_5d_return": np.zeros(k, dtype=np.float64) if t >= 5 else np.full(k, np.nan, dtype=np.float64),
        "worst_20d_drawdown": np.zeros(k, dtype=np.float64),
        "worst_20d_return": np.zeros(k, dtype=np.float64) if t >= 20 else np.full(k, np.nan, dtype=np.float64),
    }


def risk_metrics(returns: Any) -> dict[str, np.ndarray]:
    """Use every day and a starting wealth of one. Loss and drawdown statistics are positive for losses."""
    r = _numeric(returns)
    if r.ndim != 2 or len(r) < 2 or (r <= -1).any():
        raise ValueError("expected solvent daily returns for at least two sessions")
    t, k = r.shape
    mean = r.mean(0)
    sd = _std(r)
    annual = math.sqrt(ANNUAL_SESSIONS)
    nav = np.empty((t + 1, k), dtype=np.float64)
    nav[0] = 1.0
    np.cumprod(1 + r, axis=0, out=nav[1:])
    cagr = nav[-1] ** (ANNUAL_SESSIONS / t) - 1
    if not np.isfinite(cagr).all() or not np.isfinite(nav).all() or (nav <= 0).any():
        raise ValueError("NAV or CAGR outside representable range")
    drawdown = 1 - nav / np.maximum.accumulate(nav, axis=0)
    maximum = drawdown.max(0)
    day_dtype = np.int32 if t < 2**31 - 1 else np.int64
    days = np.arange(t + 1, dtype=day_dtype)[:, None]
    last_peak = np.maximum.accumulate(np.where(drawdown == 0, days, 0), axis=0)
    result = {
        "net": nav[-1] - 1,
        "cagr": cagr,
        "volatility": sd * annual,
        "sharpe": np.where((r == 0).all(0), 0.0, _ratio(mean * annual, sd)),
        "sortino": _ratio(mean * annual, np.sqrt(np.mean(np.minimum(0, r) ** 2, axis=0))),
        "calmar": _ratio(cagr, maximum),
        "maxdd": maximum,
        "ulcer_index": np.sqrt((drawdown[1:] ** 2).mean(0)),
        "max_drawdown_duration": (days - last_peak).max(0).astype(np.int64),
        "active_sessions": np.count_nonzero(r, axis=0),
    }
    losses = -np.sort(r, axis=0)
    for confidence in (95, 99):
        # Fractional boundary mass, not all observations tied at the VaR threshold.
        whole, rem = divmod(t * (100 - confidence), 100)
        result[f"cvar_{confidence}"] = (losses[:whole].sum(0) + losses[whole] * (rem / 100)) / (
            (whole * 100 + rem) / 100
        )
    prev = nav[:-1]
    min_1d = (nav[1:] / prev - 1).min(0)
    result["worst_1d_drawdown"] = np.maximum(0.0, -min_1d)
    result["worst_1d_return"] = min_1d
    peak, scratch, step = _advance_sliding_max(prev.copy(), np.empty_like(prev), 1, 5)
    result["worst_5d_drawdown"] = np.maximum(0.0, -(nav[1:] / peak - 1).min(0))
    result["worst_5d_return"] = (nav[5:] / nav[:-5] - 1).min(0) if t >= 5 else np.full(k, np.nan)
    peak, _, _ = _advance_sliding_max(peak, scratch, step, 20)
    result["worst_20d_drawdown"] = np.maximum(0.0, -(nav[1:] / peak - 1).min(0))
    result["worst_20d_return"] = (nav[20:] / nav[:-20] - 1).min(0) if t >= 20 else np.full(k, np.nan)
    return result


def concentration(exposures: Any, sectors: Sequence[str]) -> dict[str, np.ndarray]:
    """Absolute gross shares by trial; a cash-only trial has zero concentration."""
    weights = np.abs(_numeric(exposures))
    if (
        weights.ndim != 3
        or weights.shape[2] != len(sectors)
        or not len(sectors)
        or not all(isinstance(s, str) and s.strip() for s in sectors)
    ):
        raise ValueError("expected exposures (sessions, trials, names) and a sector per name")
    gross = weights.sum(0)
    total = gross.sum(1, keepdims=True)
    share = np.divide(gross, total, out=np.zeros_like(gross), where=total > 0)
    industry = np.column_stack([share[:, np.asarray(sectors) == s].sum(1) for s in sorted(set(sectors))])
    return {
        "name_hhi": (share**2).sum(1),
        "max_name_share": share.max(1),
        "sector_hhi": (industry**2).sum(1),
        "max_sector_share": industry.max(1),
    }


def _compare(r: np.ndarray, control: np.ndarray, *, sd: np.ndarray | None = None) -> tuple[Comparison, np.ndarray]:
    # Cash cannot be levered to nonzero volatility. Keep it at zero.
    if sd is None:
        sd = _std(r)
    base_vol = _std(control)
    annual = math.sqrt(ANNUAL_SESSIONS)
    if base_vol > 0:
        scale = sd / base_vol
        matched = control[:, None] * scale
        diff = r - matched
        diff_mean = diff.mean(0)
        return Comparison(
            scale,
            risk_metrics(matched),
            annual * _ratio(diff_mean, sd),
            annual * _ratio(diff_mean, _std(diff)),
            diff_mean,
        ), diff
    scale = np.zeros_like(sd)
    diff_mean = r.mean(0)
    return Comparison(
        scale,
        _zero_risk_metrics(len(r), r.shape[1]),
        annual * _ratio(diff_mean, sd),
        annual * _ratio(diff_mean, sd),
        diff_mean,
    ), r


def _tier_metrics(
    r: np.ndarray,
    controls: np.ndarray,
    names: tuple[str, ...],
    reference: str,
) -> tuple[
    dict[str, np.ndarray],
    dict[str, Comparison],
    np.ndarray,
    np.ndarray,
    np.ndarray,
    tuple[np.ndarray | None, np.ndarray],
]:
    if controls[:, names.index("cash")].any():
        raise ValueError("cash must be the zero-return control")
    sd = _std(r)
    matched = {}
    ref_col: np.ndarray | None = None
    ref_scale = np.zeros_like(sd)
    for j, name in enumerate(names):
        col = controls[:, j]
        if col.any() and _std(col) == 0:
            raise ValueError(f"cannot volatility match a constant {name} series")
        matched[name], diff = _compare(r, col, sd=sd)
        if name == reference:
            excess = diff
            ref_scale = matched[name].multiplier
            ref_col = col if col.any() else None
    joint = np.column_stack((r, controls))
    active = (joint != 0).astype(np.float64)
    centered = joint - joint.mean(0)
    norms = np.where(np.ptp(joint, axis=0) == 0, 0.0, np.linalg.norm(centered, axis=0))
    corr = _ratio(centered.T @ centered, np.outer(norms, norms))
    return risk_metrics(joint), matched, corr, active.T @ active / len(r), excess, (ref_col, ref_scale)


def _tier(
    r: np.ndarray,
    controls: np.ndarray,
    names: tuple[str, ...],
    reference: str,
    **inference: Any,
) -> Tier:
    metrics, matched, corr, overlap, excess, _ = _tier_metrics(r, controls, names, reference)
    return Tier(metrics, matched, corr, overlap, selection_statistics(r, excess, **inference))


def evaluate(
    candidates: DailyGrid,
    controls: DailyGrid,
    *,
    audit: ExecutionAudit,
    exposures: Any,
    sectors: Sequence[str],
    n_eff: int,
    trial_daily_sharpe_std: Mapping[float, float] | None = None,
    reference: str = "cash",
    groups: int = 10,
    purge: int = 5,
    embargo: int = 5,
    seed: int = 0,
    iex_limit: int = 10,
    device: str = "cpu",
) -> Evaluation:
    """Evaluate the entire registered family at every cost. Never align by intersection or by active dates."""
    started = time.perf_counter()
    audit.check(iex_limit)
    dates = candidates.sessions
    if (
        not dates
        or dates != controls.sessions
        or dates != tuple(xcals.get_calendar("XNYS").sessions_in_range(dates[0], dates[-1]).strftime("%Y-%m-%d"))
    ):
        raise ValueError("expected identical, complete XNYS sessions")
    labels = candidates.names + controls.names
    if (
        not candidates.names
        or not all(isinstance(name, str) and name.strip() for name in labels)
        or len(set(labels)) != len(labels)
        or reference not in controls.names
        or not {"SPY", "QQQ", "cash"}.issubset(controls.names)
        or not {"v47", "W10-01"}.intersection(controls.names)
    ):
        raise ValueError("require unique candidates, an incumbent, SPY, QQQ and cash")
    if any(set(g.net) != set(COST_BPS) for g in (candidates, controls)):
        raise ValueError("incomplete round-trip cost grid")
    if trial_daily_sharpe_std is not None and set(trial_daily_sharpe_std) != set(COST_BPS):
        raise ValueError("expected daily trial dispersion per cost")
    if device == "cpu" and any(
        getattr(matrix, "is_cuda", False) for g in (candidates, controls) for matrix in g.net.values()
    ):
        raise ValueError("select a CUDA device explicitly for GPU inputs")
    proof = verify_cuda_device(device) if device != "cpu" else "cpu"
    t, k = len(dates), len(candidates.names)
    weights = _numeric(exposures)
    if weights.shape[:2] != (t, k):
        raise ValueError("exposures do not match candidates")
    shares = concentration(weights, sectors)
    prepared: list[
        tuple[
            float,
            np.ndarray,
            np.ndarray,
            tuple[np.ndarray | None, np.ndarray],
            float | None,
            str | None,
            dict[str, np.ndarray],
            dict[str, Comparison],
            np.ndarray,
            np.ndarray,
        ]
    ] = []
    for bp in COST_BPS:
        r, b = _numeric(candidates.net[bp]), _numeric(controls.net[bp])
        if r.shape != (t, k) or b.shape != (t, len(controls.names)):
            raise ValueError("daily returns do not match the registered sessions and labels")
        if (not len(audit.filled_at) or audit.peak_active_iex_symbols == 0) and (r.any() or weights.any()):
            raise ValueError("nonempty strategy requires execution timestamps")
        backend = device if device != "cpu" or hasattr(candidates.net[bp], "detach") else None
        metrics, matched, corr, overlap, excess, ref_spec = _tier_metrics(r, b, controls.names, reference)
        std_val = trial_daily_sharpe_std[bp] if trial_daily_sharpe_std is not None else None
        prepared.append((bp, r, excess, ref_spec, std_val, backend, metrics, matched, corr, overlap))

    inferences: dict[float, Inference] = {}
    backends = list(dict.fromkeys(item[5] for item in prepared))
    for backend in backends:
        group = [item for item in prepared if item[5] == backend]
        results = selection_statistics_many(
            [item[1] for item in group],
            [item[2] for item in group],
            n_eff=n_eff,
            trial_daily_sharpe_stds=[item[4] for item in group],
            groups=groups,
            purge=purge,
            embargo=embargo,
            seed=seed,
            device=backend,
            ref_specs=[item[3] for item in group],
        )
        for item, inf in zip(group, results, strict=True):
            inferences[item[0]] = inf

    tiers = {
        bp: Tier(metrics, matched, corr, overlap, inferences[bp])
        for bp, _, _, _, _, _, metrics, matched, corr, overlap in prepared
    }
    if device != "cpu":
        import torch

        torch.cuda.synchronize(device)
    elapsed = time.perf_counter() - started
    return Evaluation(
        candidates.names,
        controls.names,
        dates,
        reference,
        tiers,
        shares,
        proof,
        elapsed,
        t * k * len(COST_BPS) / elapsed,
    )


NAV_USD = (100_000, 1_000_000, 10_000_000, 100_000_000, 1_000_000_000)


@dataclass(frozen=True)
class Costs:
    """Use the rate on each sale date (scalar or T-vector). Fixed study costs are USD, not bps."""

    sec_per_million: float | np.ndarray
    taf_per_share: float | np.ndarray
    taf_max_per_sale: float | np.ndarray
    colab_usd: float
    jev_api_usd: float
    participation_limit: float
    sqrt_impact: float
    kyle_usd_per_share: float


@dataclass(frozen=True)
class Capacity:
    fill_ratio: float
    gross_usd: float
    costs_usd: dict[str, float]
    all_in_cost_usd: dict[float, float]
    daily_net: dict[float, np.ndarray]


def capacity_curve(
    weights: np.ndarray,
    entry: np.ndarray,
    exit_price: np.ndarray,
    *,
    adv_usd: np.ndarray,
    daily_volatility: np.ndarray,
    full_spread_bps: np.ndarray,
    costs: Costs,
    depth_shares: np.ndarray | None = None,
) -> dict[int, Capacity]:
    """Stress one signed round trip per session/name cell at constant starting NAV.

    Cap entry shares against prior ADV and optionally remaining SIP depth. A zero
    depth means a missed order: include the request but require no execution mark.
    Use unimpacted mids, scale both legs and charge one sale per filled cell.
    """
    w = _numeric(weights)
    if w.ndim != 2 or not w.size:
        raise ValueError("expected nonempty session/name weights")
    if not 0 < costs.participation_limit <= 1 or any(
        not math.isfinite(c) or c < 0
        for c in (costs.colab_usd, costs.jev_api_usd, costs.sqrt_impact, costs.kyle_usd_per_share)
    ):
        raise ValueError("invalid participation or cost assumption")

    eligible = w != 0
    if depth_shares is not None:
        depth = _numeric(depth_shares)
        if depth.shape != w.shape or (depth < 0).any():
            raise ValueError("invalid remaining displayed shares")
        eligible &= depth > 0
    day = np.nonzero(eligible)[0]
    orders = w[eligible]
    missed = np.abs(w[~eligible]).sum()
    px, close, adv, vol, spread = (
        _numeric(v, where=eligible) for v in (entry, exit_price, adv_usd, daily_volatility, full_spread_bps)
    )
    if any((v <= 0).any() for v in (px, close, adv)) or (vol < 0).any() or (spread < 0).any():
        raise ValueError("invalid prices, ADV, volatility or spread")

    def daily_total(values: np.ndarray) -> np.ndarray:
        return np.bincount(day, weights=values, minlength=len(w))

    def rate(value: float | np.ndarray) -> np.ndarray:
        r = _numeric(value)
        if r.shape not in ((), (len(w),)) or (r < 0).any():
            raise ValueError("expected nonnegative scalar or per-session fee rates")
        return np.broadcast_to(r, (len(w),))[day]

    sec, taf, cap = map(rate, (costs.sec_per_million, costs.taf_per_share, costs.taf_max_per_sale))
    available = costs.participation_limit * adv
    if depth_shares is not None:
        available = np.minimum(available, depth[eligible] * px)

    curve = {}
    for nav in NAV_USD:
        requested = nav * np.abs(orders)
        requested_usd = requested.sum() + nav * missed
        filled = np.minimum(requested, available)
        qty = filled / px
        buy_or_cover = np.where(orders > 0, filled, qty * close)
        sell = np.where(orders > 0, qty * close, filled)
        turnover = buy_or_cover + sell
        # Per-side impact: Y sigma sqrt(dollars/ADV) plus lambda dollars per additional share.
        impact = costs.sqrt_impact * vol * (buy_or_cover * np.sqrt(buy_or_cover / adv) + sell * np.sqrt(sell / adv))
        impact += 2 * costs.kyle_usd_per_share * qty**2
        daily = {
            "spread": daily_total(turnover * spread / 20_000),
            "impact": daily_total(impact),
            "sec": daily_total(sell * sec / 1_000_000),
            "taf": daily_total(np.minimum(qty * taf, cap)),
            "colab": np.full(len(w), costs.colab_usd / len(w)),
            "jev_api": np.full(len(w), costs.jev_api_usd / len(w)),
        }
        gross = daily_total(sell - buy_or_cover)
        base_cost = np.sum(list(daily.values()), axis=0)
        traded = daily_total(turnover)
        net = cost_grid(((gross - base_cost) / nav)[:, None], (traded / nav)[:, None])
        curve[nav] = Capacity(
            float(filled.sum() / requested_usd) if requested_usd else 0.0,
            float(gross.sum()),
            {name: float(arr.sum()) for name, arr in daily.items()},
            {bp: float(base_cost.sum() + bp * traded.sum() / 20_000) for bp in COST_BPS},
            {bp: values[:, 0] for bp, values in net.items()},
        )
    return curve
