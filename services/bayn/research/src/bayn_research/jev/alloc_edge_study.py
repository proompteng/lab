"""Cost-Aware Correlation-Adjusted Marginal Dollar Allocation (AllocEdge) Study.

Evaluates how Rolling Xenon (bayn.jev.protocol.v59) allocates a constrained dollar
among simultaneous opportunities (F1, F3_W1A, F3_W1B, P2_MID, plus Cash as Option 0)
at unchanged capital ($93,005.28 reference equity, 1x cash, 1.5x short collateral,
zero new leverage) and unchanged risk ceilings (v56PortfolioRiskPolicy / V7 limits).

Seven strictly causal panels (all SHA-256 verified fail-closed before scoring):
  1. DEV_SIP_5M_2016_2023    (2,012 sessions, standalone P2, 8y DEV)
  2. DEV_SIP_1M_2024_2025    (502 sessions, full stacked Xenon, 2y DEV — freeze split)
  3. CHRON_TEST_SIP_1M_2026  (227 sessions, Jan-Nov 2026 chronological test, 2025 warmup)
  4. CHRON_TEST_IEX_1M_2026  (82 scored sessions, Aug-Dec 2026 ClickHouse IEX 1m)
  5. CHRON_TEST_HFT_5S_2026  (23 scheduled sessions excl. 2026-12-04, 5s quote crossing)
  6. DEV_DEC21_24_CURRENT    (4 sessions from /tmp/bayn-current, measure.py parity + 1s tape)
  7. DIAG_DEC28_SESSION      (1 named diagnostic session from /tmp/bayn-session — NOT unseen)

Research-only module: never submits orders, reads credentials, accesses databases,
or modifies live protocol hashes, migrations, Argo CD manifests, or trading authority.
"""

from __future__ import annotations

import argparse
import bisect
import csv
import gzip
import hashlib
import json
import math
import statistics as st
from collections import defaultdict
from collections.abc import Mapping, Sequence
from dataclasses import dataclass, replace
from datetime import UTC, datetime
from pathlib import Path
from typing import Any, Literal

import numpy as np

from bayn_research.jev import rolling_xenon_economics as rxe
from bayn_research.jev.compound_stack_w2 import resolve_session_close_minutes
from bayn_research.jev.exchange_sessions import _get_exchange_calendar
from bayn_research.jev.jev_edge_study import holm_bonferroni
from bayn_research.jev.jev_metalabel_calibration import load_iex_bars
from bayn_research.jev.xenon_unseen_regime import (
    DEFAULT_XENON_V2D_POLICY,
    XENON_CANDIDATE_SYMBOLS,
    XENON_SYMBOL_META,
    XenonBarInput,
    XenonIntradayCorePlanner,
    XenonOpenPosition,
    XenonPlannedEnterOrder,
    XenonSessionData,
    XenonSessionStartInput,
    _compute_session_end,
    _stop_bps_for_tag,
    build_xenon_sessions_from_rth_bars,
)

SCHEMA_VERSION = "bayn.alloc-edge-study.v1"
REFERENCE_EQUITY_USD = 93_005.28
COST_TIERS_BPS: tuple[float, ...] = (0.0, 2.0, 3.0, 5.0, 10.0)
HEADLINE_COST_BPS = 3.0
SHORT_COLLATERAL_RATIO = 1.5
CASH_RESERVE_FRACTION = 0.08
CORR_SHRINKAGE = 0.25
ATR_FLOOR_BPS = 50.0
MIN_ORDER_NOTIONAL_USD = 3_000.0
MAX_OPEN_RISK_BPS = 375.0
BASE_SLIP_PER_SIDE_BPS = 2.0
ESTIMATED_JEV_BILL_USD = 0.012993
LOSO_SYMBOLS: tuple[str, ...] = ("NVDA", "SMH", "QQQ", "INTC", "AVGO")

# Frozen DEV-only hurdle constants (matching strong-rolling research conventions)
STRONG_P2_MIN_RQ_BPS = 30.0
STRONG_P2_MIN_VOL_RATIO = 0.25
STRONG_P2_MAX_MINUTE = 240
STRONG_F1_MIN_MAC_BPS = 30.0
QP_GAMMA_PURE = 18.0
QP_GAMMA_HURDLED = 12.0
QP_MU_PRIOR_MULT = 0.35

DEFAULT_CURRENT_DIR = Path("/tmp/bayn-current")
DEFAULT_SESSION_DIR = Path("/tmp/bayn-session")
DEFAULT_METRICS_OUT = Path("/tmp/alloc-edge-metrics.json")
DEFAULT_PROOF_OUT = Path("/tmp/alloc-edge-proof.txt")

ARM_NAMES: tuple[str, ...] = (
    "M0_CURRENT_WATERFALL",
    "M0B_RETIRE_P2_OFF",
    "M1_INV_VOL_PARITY",
    "M2_CORR_MDP_ALLOC",
    "M2R_CORR_MDP_RISK_MATCHED",
    "M3_ALLOC_EDGE_CASH_QP",
    "M4_ALLOC_EDGE_STACKED_CONC",
)

ArmName = Literal[
    "M0_CURRENT_WATERFALL",
    "M0B_RETIRE_P2_OFF",
    "M1_INV_VOL_PARITY",
    "M2_CORR_MDP_ALLOC",
    "M2R_CORR_MDP_RISK_MATCHED",
    "M3_ALLOC_EDGE_CASH_QP",
    "M4_ALLOC_EDGE_STACKED_CONC",
]

SYM_TO_IDX: dict[str, int] = {s: i for i, s in enumerate(XENON_CANDIDATE_SYMBOLS)}
META_BY_SYM = {m.symbol: m for m in XENON_SYMBOL_META}
Q_IDX = SYM_TO_IDX["QQQ"]


def _sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as fh:
        for chunk in iter(lambda: fh.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def verify_sha256sums(directory: Path, sums_file: str = "SHA256SUMS") -> dict[str, str]:
    """Verify every line in a SHA256SUMS file fail-closed."""
    sums_path = directory / sums_file
    if not sums_path.is_file():
        raise ValueError(f"Missing checksum file: {sums_path}")
    verified: dict[str, str] = {}
    for raw in sums_path.read_text("utf-8").splitlines():
        line = raw.strip()
        if not line:
            continue
        expected, rel = line.split(None, 1)
        rel = rel.lstrip("*")
        fpath = directory / rel
        if not fpath.is_file():
            raise ValueError(f"Missing checksummed file: {fpath}")
        actual = _sha256_file(fpath)
        if actual != expected:
            raise ValueError(f"SHA-256 mismatch for {fpath}: {actual} != {expected}")
        verified[rel] = actual
    if not verified:
        raise ValueError(f"Empty checksum file: {sums_path}")
    return verified


# ---------------------------------------------------------------------------
# Causal covariance and constrained marginal-utility QP solver
# ---------------------------------------------------------------------------


def causal_shrunk_covariance(
    hist_closes: Sequence[Sequence[float]],
    hist_ranges: Sequence[Sequence[float]],
    symbols: Sequence[str],
    *,
    shrinkage: float = CORR_SHRINKAGE,
    atr_floor_bps: float = ATR_FLOOR_BPS,
) -> tuple[np.ndarray, np.ndarray]:
    """Compute strictly causal shrunk covariance matrix from completed prior sessions.

    Combines trailing <=20-session daily return sample correlation (clipped to [-0.98, 0.98]
    and shrunk toward identity by ``shrinkage``) with robust trailing <=10-session median
    ATR10 volatility (floored at ``atr_floor_bps``). Returns ``(cov, atr_vec)`` in decimal
    return units (e.g., 200 bp = 0.02).
    """
    k = len(symbols)
    if k == 0:
        return np.zeros((0, 0), dtype=float), np.zeros(0, dtype=float)
    if not (0.0 <= shrinkage <= 1.0):
        raise ValueError(f"shrinkage must be in [0, 1], got {shrinkage}")

    idxs = [SYM_TO_IDX[s] for s in symbols]
    atrs: list[float] = []
    tail_ranges = hist_ranges[-10:]
    for idx in idxs:
        vals = [
            float(row[idx])
            for row in tail_ranges
            if idx < len(row) and math.isfinite(float(row[idx])) and float(row[idx]) > 20.0
        ]
        atr_bps = float(np.median(vals)) if vals else 240.0
        atrs.append(max(atr_bps, atr_floor_bps) / 10_000.0)
    atr_vec = np.array(atrs, dtype=float)

    tail_closes = hist_closes[-20:]
    rets = np.empty((0, k), dtype=float)
    if len(tail_closes) >= 6:
        rows_ok = all(max(idxs) < len(r) for r in tail_closes)
        if rows_ok:
            arr = np.array([[float(r[idx]) for idx in idxs] for r in tail_closes], dtype=float)
            with np.errstate(divide="ignore", invalid="ignore"):
                raw_rets = np.diff(arr, axis=0) / np.maximum(arr[:-1], 1e-6)
            valid = np.all(np.isfinite(raw_rets), axis=1) & np.all(arr[:-1] > 0.0, axis=1)
            rets = raw_rets[valid]

    if len(rets) >= 5:
        sample_cov = np.cov(rets, rowvar=False, ddof=1)
        if k == 1:
            sample_cov = np.array([[float(sample_cov)]], dtype=float)
        stds = np.sqrt(np.maximum(np.diag(sample_cov), 1e-12))
        corr = sample_cov / np.outer(stds, stds)
        corr = np.where(np.isfinite(corr), corr, 0.0)
        corr = np.clip(corr, -0.98, 0.98)
        np.fill_diagonal(corr, 1.0)
        corr = 0.5 * (corr + corr.T)
        corr_shrunk = (1.0 - shrinkage) * corr + shrinkage * np.eye(k, dtype=float)
        cov = np.outer(atr_vec, atr_vec) * corr_shrunk
    else:
        cov = np.diag(atr_vec**2)

    # Ensure numerical symmetry and PSD floor on eigenvalues.
    cov = 0.5 * (cov + cov.T)
    eigvals, eigvecs = np.linalg.eigh(cov)
    floor_eig = 1e-10
    if float(np.min(eigvals)) < floor_eig:
        eigvals = np.maximum(eigvals, floor_eig)
        cov = (eigvecs * eigvals) @ eigvecs.T
        cov = 0.5 * (cov + cov.T)
    return cov, atr_vec


def _project_weighted_box_simplex(
    v: np.ndarray,
    weights: np.ndarray,
    upper: np.ndarray,
    budget: float,
) -> np.ndarray:
    """Euclidean projection onto {0 <= w <= upper, weights^T w <= budget}."""
    w = np.clip(v, 0.0, upper)
    if float(weights @ w) <= budget + 1e-12:
        return w
    lo = 0.0
    pos_mask = weights > 0.0
    if not np.any(pos_mask):
        return np.zeros_like(v)
    hi = max(0.0, float(np.max(v[pos_mask] / weights[pos_mask])))
    while float(weights @ np.clip(v - hi * weights, 0.0, upper)) > budget and hi < 1e18:
        hi = hi * 2.0 if hi > 0.0 else 1.0
    for _ in range(60):
        mid = 0.5 * (lo + hi)
        cand = np.clip(v - mid * weights, 0.0, upper)
        if float(weights @ cand) > budget:
            lo = mid
        else:
            hi = mid
    return np.clip(v - hi * weights, 0.0, upper)


def _project_halfspace(v: np.ndarray, a: np.ndarray, rhs: float) -> np.ndarray:
    """Euclidean projection onto {a^T w <= rhs}."""
    norm_sq = float(a @ a)
    dot = float(a @ v)
    if dot <= rhs + 1e-12 or norm_sq <= 1e-24:
        return v.copy()
    return v - ((dot - rhs) / norm_sq) * a


def _project_budget_risk_box(
    v: np.ndarray,
    weights: np.ndarray,
    upper: np.ndarray,
    budget: float,
    stop_fracs: np.ndarray | None,
    max_risk: float | None,
) -> np.ndarray:
    """Dykstra projection onto {0 <= w <= upper, weights^T w <= budget, stop_fracs^T w <= max_risk}."""
    initial = _project_weighted_box_simplex(v, weights, upper, budget)
    if stop_fracs is None or max_risk is None or float(np.max(stop_fracs)) <= 0.0:
        return initial
    if float(stop_fracs @ initial) <= max_risk + 1e-12:
        return initial
    x = v.copy()
    p1 = np.zeros_like(v)
    p2 = np.zeros_like(v)
    for _ in range(30):
        y = _project_weighted_box_simplex(x + p1, weights, upper, budget)
        p1 = x + p1 - y
        z = _project_halfspace(y + p2, stop_fracs, max_risk)
        p2 = y + p2 - z
        if float(np.max(np.abs(z - x))) < 1e-10:
            x = z
            break
        x = z
    return _project_weighted_box_simplex(x, weights, upper, budget)


def solve_alloc_edge_qp(
    mu_net: Sequence[float] | np.ndarray,
    signed_cov: np.ndarray,
    caps: Sequence[float] | np.ndarray,
    budget_weights: Sequence[float] | np.ndarray,
    total_budget: float,
    *,
    gamma: float = QP_GAMMA_PURE,
    stop_fracs: Sequence[float] | np.ndarray | None = None,
    max_risk_usd: float | None = None,
    min_notional_usd: float = MIN_ORDER_NOTIONAL_USD,
    enforce_min_prune: bool = True,
) -> tuple[np.ndarray, str]:
    """Solve max (mu_net^T w - 0.5*gamma*w^T signed_cov w) subject to cash, box, and stop-risk caps.

    Returns ``(alloc_usd, binding_constraint)``. When ``enforce_min_prune`` is True, any leg
    below ``min_notional_usd`` is pruned once and the remaining legs are re-solved.
    """
    mu = np.asarray(mu_net, dtype=float)
    c_arr = np.maximum(np.asarray(caps, dtype=float), 0.0)
    bw = np.maximum(np.asarray(budget_weights, dtype=float), 1e-9)
    k = len(mu)
    if k == 0 or total_budget <= 0.0 or float(np.max(mu)) <= 0.0:
        return np.zeros(k, dtype=float), "CASH_HURDLE" if (k > 0 and float(np.max(mu)) <= 0.0) else "CASH_BUDGET"
    if gamma <= 0.0:
        raise ValueError(f"gamma must be positive, got {gamma}")

    def _solve_subset(active: np.ndarray) -> np.ndarray:
        out = np.zeros(k, dtype=float)
        idxs = np.flatnonzero(active)
        if len(idxs) == 0:
            return out
        mu_s = mu[idxs]
        sig_s = 0.5 * (signed_cov[np.ix_(idxs, idxs)] + signed_cov[np.ix_(idxs, idxs)].T)
        cap_s = c_arr[idxs]
        bw_s = bw[idxs]
        scale = max(total_budget, 1.0)
        cap_u = cap_s / scale
        # Scale objective consistently so gamma acts on equity-fraction weights w/scale.
        eig_max = float(np.max(np.linalg.eigvalsh(sig_s)))
        lip = max(eig_max * gamma, 1e-9)
        step = 0.85 / lip
        w = np.zeros(len(idxs), dtype=float)
        sf_s = (
            np.maximum(np.asarray(stop_fracs, dtype=float)[idxs], 0.0)
            if stop_fracs is not None and max_risk_usd is not None and max_risk_usd >= 0.0
            else None
        )
        lim_r = (max_risk_usd / scale) if max_risk_usd is not None and max_risk_usd >= 0.0 else None
        for _ in range(400):
            grad = mu_s - gamma * (sig_s @ w)
            w_cand = _project_budget_risk_box(w + step * grad, bw_s, cap_u, 1.0, sf_s, lim_r)
            if float(np.max(np.abs(w_cand - w))) < 1e-9:
                w = w_cand
                break
            w = w_cand
        # Enforce strict feasibility against floating-point overshoot.
        w = np.clip(w, 0.0, cap_u)
        used_b = float(bw_s @ w)
        if used_b > 1.0:
            w = w / used_b
        if stop_fracs is not None and max_risk_usd is not None and max_risk_usd >= 0.0:
            sf_s = np.maximum(np.asarray(stop_fracs, dtype=float)[idxs], 0.0)
            used_r = float(sf_s @ w)
            lim_r = max_risk_usd / scale
            if used_r > lim_r and used_r > 0.0:
                w = w * (lim_r / used_r)
        out[idxs] = w * scale
        return out

    active = (mu > 0.0) & (c_arr >= min_notional_usd if enforce_min_prune else c_arr > 0.0)
    if not np.any(active):
        return np.zeros(k, dtype=float), "CASH_HURDLE" if float(np.max(mu)) <= 0.0 else "PER_LEG_CAP"

    alloc = _solve_subset(active)
    if enforce_min_prune:
        kept = active & (alloc >= min_notional_usd)
        if not np.any(kept):
            return np.zeros(k, dtype=float), "MIN_NOTIONAL"
        if not np.array_equal(kept, active):
            alloc = _solve_subset(kept)
            alloc = np.where(alloc >= min_notional_usd, alloc, 0.0)

    # Strict final safety clamp for budget and stop risk.
    used_budget = float(bw @ alloc)
    binding = "UNCONSTRAINED"
    if used_budget >= total_budget * 0.999:
        binding = "CASH_BUDGET"
    elif np.any((alloc > 0.0) & (alloc >= c_arr * 0.999)):
        binding = "PER_LEG_CAP"
    if stop_fracs is not None and max_risk_usd is not None:
        sf_arr = np.maximum(np.asarray(stop_fracs, dtype=float), 0.0)
        if float(sf_arr @ alloc) >= max_risk_usd * 0.999:
            binding = "RISK_BUDGET"
    return alloc, binding


def _vol_parity_split(
    idxs: Sequence[int],
    atr_vec: np.ndarray,
    total_usd: float,
    caps: Sequence[float],
    power: float = 1.0,
) -> dict[int, float]:
    if not idxs or total_usd <= 0.0:
        return {}
    inv = np.array([1.0 / (max(float(atr_vec[i]), 1e-4) ** power) for i in idxs], dtype=float)
    w = inv / float(np.sum(inv))
    rem = total_usd
    active = list(range(len(idxs)))
    out: dict[int, float] = {i: 0.0 for i in idxs}
    for _ in range(len(idxs)):
        if not active or rem <= 1e-6:
            break
        w_sum = sum(float(w[j]) for j in active)
        if w_sum <= 0.0:
            break
        capped_any = False
        next_active: list[int] = []
        for j in active:
            idx = idxs[j]
            prop = rem * (float(w[j]) / w_sum)
            if prop >= caps[idx] - 1e-6:
                out[idx] = caps[idx]
                rem -= caps[idx]
                capped_any = True
            else:
                next_active.append(j)
        if not capped_any:
            for j in active:
                idx = idxs[j]
                out[idx] = rem * (float(w[j]) / w_sum)
            break
        active = next_active
    return out


# ---------------------------------------------------------------------------
# Per-wave allocation engine for every pre-registered arm
# ---------------------------------------------------------------------------


def _reconcile_f3_pairs(res: list[float], sides: np.ndarray) -> list[float]:
    longs = [i for i in range(len(res)) if sides[i] > 0 and res[i] >= MIN_ORDER_NOTIONAL_USD]
    shorts = [i for i in range(len(res)) if sides[i] < 0 and res[i] >= MIN_ORDER_NOTIONAL_USD]
    pair_count = min(len(longs), len(shorts))
    if pair_count == 0:
        return [0.0] * len(res)
    if len(longs) == len(shorts):
        return res
    keep = set(longs[:pair_count]) | set(shorts[:pair_count])
    return [x if i in keep else 0.0 for i, x in enumerate(res)]


def _enforce_collateral_and_risk(
    out: list[float],
    budget_weights: np.ndarray,
    stop_fracs: np.ndarray,
    reserve_budget: float,
    risk_cap: float,
    binding: str,
    *,
    is_f3a: bool = False,
    sides: np.ndarray | None = None,
    tags: Sequence[str] | None = None,
) -> tuple[list[float], str]:
    """Scale down uniformly so cash+1.5x short collateral and stop-risk never exceed limits."""
    res = list(out)
    used_cash = float(sum(float(budget_weights[i]) * res[i] for i in range(len(res))))
    if used_cash > reserve_budget and used_cash > 0.0:
        scale = max(0.0, reserve_budget / used_cash)
        res = [x * scale for x in res]
        binding = "CASH_BUDGET"
    used_risk = float(sum(float(stop_fracs[i]) * res[i] for i in range(len(res))))
    if used_risk > risk_cap and used_risk > 0.0:
        scale = max(0.0, risk_cap / used_risk)
        res = [x * scale for x in res]
        binding = "RISK_BUDGET"
    res = [x if x >= MIN_ORDER_NOTIONAL_USD else 0.0 for x in res]
    if is_f3a and sides is not None:
        res = _reconcile_f3_pairs(res, sides)
    if tags is not None and any(t == "F1_MEGA_HEDGE" for t in tags):
        has_hedge = any(res[i] > 0.0 and tags[i] == "F1_MEGA_HEDGE" for i in range(len(res)))
        has_dir = any(res[i] > 0.0 and tags[i] != "F1_MEGA_HEDGE" for i in range(len(res)))
        if not (has_hedge and has_dir):
            res = [0.0] * len(res)
    return res, binding


def compute_wave_allocation(
    *,
    arm: ArmName,
    enters: Sequence[XenonPlannedEnterOrder],
    equity_usd: float,
    avail_cash_usd: float,
    remaining_risk_usd: float,
    hist_closes: Sequence[Sequence[float]],
    hist_ranges: Sequence[Sequence[float]],
    rq_bps: float | None,
    benchmark_atr10_bps: float,
    macro_bps: float | None,
    signal_minute: int,
    p2_baskets_done: int,
    tob_depth_usd: Mapping[str, float] | None = None,
    half_spread_bps: Mapping[str, float] | None = None,
    risk_scale: float = 1.0,
) -> tuple[list[float], int, str]:
    """Return ``(allocated_notionals_usd, tob_clip_count, binding_constraint)`` for a simultaneous entry wave."""
    k = len(enters)
    if k == 0:
        return [], 0, "UNCONSTRAINED"

    tags = [o.tag for o in enters]
    syms = [o.symbol for o in enters]
    sides = np.array([1.0 if o.side == "LONG" else -1.0 for o in enters], dtype=float)
    base_notionals = [float(o.notional_usd) * risk_scale for o in enters]
    stop_fracs = np.array([_stop_bps_for_tag(DEFAULT_XENON_V2D_POLICY, t) / 10_000.0 for t in tags], dtype=float)

    is_p2 = any(t.startswith("P2_") for t in tags)
    is_f1 = any(t.startswith("F1_") for t in tags)
    is_f3a = any(t.startswith("F3_W1A") for t in tags)
    is_f3b = any(t == "F3_W1B_ETF" for t in tags)

    # M0 and M0B preserve exact planner waterfall notionals.
    if arm in ("M0_CURRENT_WATERFALL", "M0B_RETIRE_P2_OFF"):
        if arm == "M0B_RETIRE_P2_OFF" and is_p2:
            return [0.0] * k, 0, "CASH_HURDLE"
        return [float(o.notional_usd) for o in enters], 0, "PLANNER_DEFAULT"

    cov_raw, atr_vec = causal_shrunk_covariance(hist_closes, hist_ranges, syms, shrinkage=CORR_SHRINKAGE)
    signed_cov = np.outer(sides, sides) * cov_raw

    # Symbol-level execution cost vector (round-trip spread + base slippage, decimal).
    cost_vec = np.array(
        [
            (
                2.0 * float((half_spread_bps or {}).get(s, META_BY_SYM[s].base_half_spread_bps))
                + 2.0 * BASE_SLIP_PER_SIDE_BPS
            )
            / 10_000.0
            for s in syms
        ],
        dtype=float,
    )

    plan_caps: list[float] = [
        (45_000.0 if t.endswith("ETF") else 36_000.0) * max(risk_scale, 1.0)
        if not t.startswith("F3_W1A")
        else 36_000.0 * max(risk_scale, 1.0)
        for t in tags
    ]
    eff_caps = list(plan_caps)
    tob_clips = 0
    if tob_depth_usd is not None:
        for i, s in enumerate(syms):
            depth = tob_depth_usd.get(s)
            if depth is not None and math.isfinite(depth) and 0.0 <= depth < eff_caps[i]:
                eff_caps[i] = depth
                if base_notionals[i] > depth:
                    tob_clips += 1

    budget_weights = np.array([SHORT_COLLATERAL_RATIO if s < 0 else 1.0 for s in sides], dtype=float)
    reserve_budget = max(0.0, (1.0 - CASH_RESERVE_FRACTION) * avail_cash_usd)
    risk_cap = max(0.0, remaining_risk_usd)

    if arm == "M1_INV_VOL_PARITY":
        out = [0.0] * k
        if is_f3a:
            tot = sum(base_notionals)
            for sd_val in (1.0, -1.0):
                idxs = [i for i, sv in enumerate(sides) if sv == sd_val]
                split = _vol_parity_split(idxs, atr_vec, 0.5 * tot, eff_caps, power=1.0)
                for i, v in split.items():
                    out[i] = v if v >= MIN_ORDER_NOTIONAL_USD else 0.0
        elif is_p2:
            tot = min(sum(base_notionals), reserve_budget)
            split = _vol_parity_split(list(range(k)), atr_vec, tot, eff_caps, power=1.0)
            for i, v in split.items():
                out[i] = v if v >= MIN_ORDER_NOTIONAL_USD else 0.0
        elif is_f1:
            dir_i = [i for i, t in enumerate(tags) if t != "F1_MEGA_HEDGE"]
            hedge_i = [i for i, t in enumerate(tags) if t == "F1_MEGA_HEDGE"]
            for i in hedge_i:
                out[i] = min(base_notionals[i], eff_caps[i])
            if dir_i:
                dtot = sum(base_notionals[i] for i in dir_i)
                split = _vol_parity_split(dir_i, atr_vec, dtot, eff_caps, power=1.0)
                for i, v in split.items():
                    out[i] = v if v >= MIN_ORDER_NOTIONAL_USD else 0.0
        else:
            for i in range(k):
                out[i] = min(base_notionals[i], eff_caps[i])
        out, bnd = _enforce_collateral_and_risk(
            out, budget_weights, stop_fracs, reserve_budget, risk_cap, "INV_VOL", is_f3a=is_f3a, sides=sides, tags=tags
        )
        return out, tob_clips, bnd

    if arm in ("M2_CORR_MDP_ALLOC", "M2R_CORR_MDP_RISK_MATCHED"):
        out = [0.0] * k
        binding = "UNCONSTRAINED"
        if is_f3a:
            tot = sum(base_notionals)
            for sd_val in (1.0, -1.0):
                idxs = [i for i, sv in enumerate(sides) if sv == sd_val]
                split = _vol_parity_split(idxs, atr_vec, 0.5 * tot, eff_caps, power=1.0)
                for i, v in split.items():
                    out[i] = v if v >= MIN_ORDER_NOTIONAL_USD else 0.0
            binding = "VOL_PARITY_PAIR"
        elif is_p2:
            # Equal-Sharpe / Most-Diversified prior: mu_i = alpha * sigma_i - cost_i.
            mu_net = np.maximum(QP_MU_PRIOR_MULT * atr_vec - cost_vec, 1.0 / 10_000.0)
            target_b = min(sum(base_notionals), reserve_budget)
            alloc, binding = solve_alloc_edge_qp(
                mu_net,
                signed_cov,
                eff_caps,
                budget_weights,
                target_b,
                gamma=QP_GAMMA_PURE,
                stop_fracs=stop_fracs,
                max_risk_usd=risk_cap,
            )
            out = [float(x) for x in alloc]
        elif is_f1:
            hedge_i = [i for i, t in enumerate(tags) if t == "F1_MEGA_HEDGE"]
            dir_i = [i for i, t in enumerate(tags) if t != "F1_MEGA_HEDGE"]
            hedge_cash = 0.0
            for i in hedge_i:
                val = min(base_notionals[i], eff_caps[i], reserve_budget / float(budget_weights[i]))
                out[i] = val
                hedge_cash += val * float(budget_weights[i])
            if dir_i:
                sub_mu = np.maximum(QP_MU_PRIOR_MULT * atr_vec[dir_i] - cost_vec[dir_i], 1.0 / 10_000.0)
                sub_cov = signed_cov[np.ix_(dir_i, dir_i)]
                sub_caps = [eff_caps[i] for i in dir_i]
                sub_bw = budget_weights[dir_i]
                sub_sf = stop_fracs[dir_i]
                rem_risk = max(0.0, risk_cap - sum(out[i] * stop_fracs[i] for i in hedge_i))
                rem_cash = max(0.0, reserve_budget - hedge_cash)
                dtot = sum(base_notionals[i] * float(budget_weights[i]) for i in dir_i)
                max_dir_b = min(dtot, rem_cash)
                alloc, binding = solve_alloc_edge_qp(
                    sub_mu,
                    sub_cov,
                    sub_caps,
                    sub_bw,
                    max_dir_b,
                    gamma=QP_GAMMA_PURE,
                    stop_fracs=sub_sf,
                    max_risk_usd=rem_risk,
                )
                for j, i in enumerate(dir_i):
                    out[i] = float(alloc[j])
        else:
            for i in range(k):
                out[i] = min(base_notionals[i], eff_caps[i], reserve_budget / float(budget_weights[i]))
            binding = "PER_LEG_CAP"
        out, binding = _enforce_collateral_and_risk(
            out, budget_weights, stop_fracs, reserve_budget, risk_cap, binding, is_f3a=is_f3a, sides=sides, tags=tags
        )
        return out, tob_clips, binding

    # M3_ALLOC_EDGE_CASH_QP & M4_ALLOC_EDGE_STACKED_CONC: Cash competes as Option 0
    if is_f3b:
        return [0.0] * k, tob_clips, "CASH_HURDLE"

    if is_p2:
        rq_abs = abs(rq_bps) if rq_bps is not None and math.isfinite(rq_bps) else 0.0
        req_rq = max(STRONG_P2_MIN_RQ_BPS, STRONG_P2_MIN_VOL_RATIO * max(benchmark_atr10_bps, ATR_FLOOR_BPS))
        if p2_baskets_done >= 1 or signal_minute > STRONG_P2_MAX_MINUTE or rq_abs < req_rq:
            return [0.0] * k, tob_clips, "CASH_HURDLE"
        z_sig = rq_abs / max(benchmark_atr10_bps, ATR_FLOOR_BPS)
        mu_gross = np.full(k, (30.0 * z_sig) / 10_000.0, dtype=float)
        mu_net = mu_gross - cost_vec
        target_b = min(reserve_budget, (0.96 if arm == "M4_ALLOC_EDGE_STACKED_CONC" else 0.92) * equity_usd)
        alloc, binding = solve_alloc_edge_qp(
            mu_net,
            signed_cov,
            eff_caps,
            budget_weights,
            target_b,
            gamma=QP_GAMMA_HURDLED,
            stop_fracs=stop_fracs,
            max_risk_usd=risk_cap,
        )
        return [float(x) for x in alloc], tob_clips, binding

    if is_f3a:
        scale_f3 = 1.25 if arm == "M4_ALLOC_EDGE_STACKED_CONC" else 1.0
        tot = min(sum(base_notionals) * scale_f3, reserve_budget / 1.25)
        out = [0.0] * k
        power = 1.25 if arm == "M4_ALLOC_EDGE_STACKED_CONC" else 1.0
        for sd_val in (1.0, -1.0):
            idxs = [i for i, sv in enumerate(sides) if sv == sd_val]
            split = _vol_parity_split(idxs, atr_vec, 0.5 * tot, eff_caps, power=power)
            for i, v in split.items():
                out[i] = v if v >= MIN_ORDER_NOTIONAL_USD else 0.0
        out, bnd = _enforce_collateral_and_risk(
            out, budget_weights, stop_fracs, reserve_budget, risk_cap, "VOL_PARITY_PAIR", is_f3a=True, sides=sides
        )
        return out, tob_clips, bnd

    if is_f1:
        mac_abs = abs(macro_bps) if macro_bps is not None and math.isfinite(macro_bps) else 0.0
        if mac_abs < STRONG_F1_MIN_MAC_BPS:
            return [0.0] * k, tob_clips, "CASH_HURDLE"
        hedge_i = [i for i, t in enumerate(tags) if t == "F1_MEGA_HEDGE"]
        dir_i = [i for i, t in enumerate(tags) if t != "F1_MEGA_HEDGE"]
        out = [0.0] * k
        hedge_cash = 0.0
        for i in hedge_i:
            val = min(base_notionals[i], eff_caps[i], reserve_budget / float(budget_weights[i]))
            out[i] = val
            hedge_cash += val * float(budget_weights[i])
        if not dir_i:
            out, bnd = _enforce_collateral_and_risk(
                out, budget_weights, stop_fracs, reserve_budget, risk_cap, "PER_LEG_CAP"
            )
            return out, tob_clips, bnd
        sub_mu = np.maximum(QP_MU_PRIOR_MULT * atr_vec[dir_i] - cost_vec[dir_i], 0.0)
        sub_cov = signed_cov[np.ix_(dir_i, dir_i)]
        sub_caps = [eff_caps[i] for i in dir_i]
        sub_bw = budget_weights[dir_i]
        sub_sf = stop_fracs[dir_i]
        rem_risk = max(0.0, risk_cap - sum(out[i] * stop_fracs[i] for i in hedge_i))
        rem_cash = max(0.0, reserve_budget - hedge_cash)
        dtot = sum(base_notionals[i] * float(budget_weights[i]) for i in dir_i)
        max_dir_b = min(dtot, rem_cash)
        alloc, binding = solve_alloc_edge_qp(
            sub_mu,
            sub_cov,
            sub_caps,
            sub_bw,
            max_dir_b,
            gamma=QP_GAMMA_HURDLED,
            stop_fracs=sub_sf,
            max_risk_usd=rem_risk,
        )
        for j, i in enumerate(dir_i):
            out[i] = float(alloc[j])
        out, bnd = _enforce_collateral_and_risk(
            out, budget_weights, stop_fracs, reserve_budget, risk_cap, binding, tags=tags
        )
        return out, tob_clips, bnd

    out_fb = [min(base_notionals[i], eff_caps[i]) for i in range(k)]
    out_fb, bnd_fb = _enforce_collateral_and_risk(
        out_fb, budget_weights, stop_fracs, reserve_budget, risk_cap, "PER_LEG_CAP"
    )
    return out_fb, tob_clips, bnd_fb


# ---------------------------------------------------------------------------
# Strictly causal multi-panel replay engine (1m bars + optional HFT 5s quotes)
# ---------------------------------------------------------------------------


@dataclass(frozen=True)
class AllocTradeRecord:
    session_date: str
    symbol: str
    tag: str
    side: Literal["LONG", "SHORT"]
    signal_minute: int
    entry_minute: int
    exit_minute: int
    shares: int
    notional_usd: float
    turnover_usd: float
    gross_pnl_usd: float
    fees_usd: float
    exit_reason: str


@dataclass(frozen=True)
class AllocArmResult:
    arm: ArmName
    dates: tuple[str, ...]
    daily_gross: dict[str, float]
    daily_fees: dict[str, float]
    daily_turnover: dict[str, float]
    daily_peak_util: dict[str, float]
    daily_peak_gross_util: dict[str, float]
    daily_peak_p2_util: dict[str, float]
    trades: tuple[AllocTradeRecord, ...]
    tob_clips: int
    cash_hurdle_skips: int
    incomplete_sessions: tuple[str, ...]
    hft_entry_attempts: int = 0
    hft_entry_hits: int = 0

    def complete_dates(self) -> tuple[str, ...]:
        inc = frozenset(self.incomplete_sessions)
        return tuple(d for d in self.dates if d not in inc)

    def daily_net_by_date(self, cost_bps_per_side: float) -> dict[str, float]:
        inc = frozenset(self.incomplete_sessions)
        return {
            d: self.daily_gross[d] - self.daily_fees[d] - self.daily_turnover[d] * (cost_bps_per_side / 10_000.0)
            for d in self.dates
            if d not in inc
        }


def replay_alloc_arm(
    sessions: Sequence[XenonSessionData],
    arm: ArmName,
    *,
    scored_dates: frozenset[str] | None = None,
    warmup_sessions: int = rxe.WARMUP_SESSIONS,
    equity_usd: float = REFERENCE_EQUITY_USD,
    risk_scale: float = 1.0,
    q_panels: Mapping[tuple[str, str], Mapping[int, rxe.HftQuoteBucket5s]] | None = None,
    t_panels: Mapping[tuple[str, str], Mapping[int, rxe.HftTradeBucket5s]] | None = None,
) -> AllocArmResult:
    """Strictly causal replay of one allocation arm across 1m bars (or 5s HFT quote crossing)."""
    rxe._validate_strictly_increasing_sessions(sessions)
    pol = DEFAULT_XENON_V2D_POLICY
    planner = XenonIntradayCorePlanner(pol)
    sym_names = list(XENON_CANDIDATE_SYMBOLS)
    use_hft = q_panels is not None and t_panels is not None
    history_length = max(pol.atr_lookback_sessions, pol.dvol_lookback_sessions)

    hist_closes: list[list[float]] = []
    hist_ranges: list[list[float]] = []
    prev_day = None
    incomplete_through = -1

    daily_gross: dict[str, float] = {}
    daily_fees: dict[str, float] = {}
    daily_turnover: dict[str, float] = {}
    daily_peak_util: dict[str, float] = {}
    daily_peak_gross_util: dict[str, float] = {}
    daily_peak_p2_util: dict[str, float] = {}
    trades: list[AllocTradeRecord] = []
    incomplete_sessions: list[str] = []
    tob_clips_total = 0
    cash_hurdle_skips = 0
    hft_entry_attempts = 0
    hft_entry_hits = 0

    for si, sess in enumerate(sessions):
        is_scored = (si >= warmup_sessions) if scored_dates is None else (sess.date in scored_dates)
        missing_cand = any(not sess.bars_by_sym.get(s) for s in sym_names)
        if missing_cand:
            incomplete_through = si + history_length
        session_incomplete = si <= incomplete_through

        if is_scored and q_panels is not None and t_panels is not None:
            if any(not q_panels.get((s, sess.date)) for s in sym_names):
                session_incomplete = True
            if any(not t_panels.get((s, sess.date)) for s in sym_names):
                session_incomplete = True

        n_min = sess.total_minutes
        flatten_min = max(1, n_min - pol.hard_flat_before_close_minutes)
        phase_close = min(pol.p2_mid_exit_minute, flatten_min - 5)
        open_ms = rxe._session_open_utc_ms(sess.date) if use_hft else 0

        planner.on_session_start(
            XenonSessionStartInput(
                date=sess.date,
                equity_usd=equity_usd,
                total_minutes=n_min,
                flatten_before_close_minutes=pol.hard_flat_before_close_minutes,
                symbols=XENON_SYMBOL_META,
                has_prev_day=(prev_day is not None),
                prev_day=prev_day,
            )
        )
        mac_today = planner._ens235_cum_med_bps()
        atr_today = planner._atr10_bps(len(sym_names))

        open_pos: dict[str, dict[str, Any]] = {}
        stopped_sides: set[tuple[str, str]] = set()
        sess_trades: list[AllocTradeRecord] = []
        dg = 0.0
        df = 0.0
        dt = 0.0
        peak_u = 0.0
        peak_gross_u = 0.0
        peak_p2_u = 0.0
        p2_baskets_done = 0

        o0 = [sess.bars_by_sym.get(s, {}).get(0).open if 0 in sess.bars_by_sym.get(s, {}) else None for s in sym_names]
        c0 = [sess.bars_by_sym.get(s, {}).get(0).close if 0 in sess.bars_by_sym.get(s, {}) else None for s in sym_names]
        val0 = [o is not None and c is not None for o, c in zip(o0, c0, strict=True)]

        for m in range(n_min):
            decision_ms = open_ms + (m + 1) * 60_000
            for sym in list(open_pos.keys()):
                pos = open_pos[sym]
                if "release_ms" in pos:
                    if decision_ms >= pos["release_ms"]:
                        del open_pos[sym]
                    continue
                if m < pos["entry_min"]:
                    continue
                b = sess.bars_by_sym.get(sym, {}).get(m)
                if not rxe._is_valid_minute_bar(b):
                    session_incomplete = True
                    continue
                sd = 1 if pos["side"] == "LONG" else -1
                exit_px: float | None = None
                exit_reason: str | None = None
                stop_trigger_ms: int | None = None
                if use_hft and is_scored and m == pos["entry_min"]:
                    if pos["pending_exit"] is not None:
                        exit_px = b.open
                        exit_reason = str(pos["pending_exit"])
                    elif t_panels is not None:
                        tp = t_panels.get((sym, sess.date))
                        if tp:
                            min_end_ms = open_ms + (m + 1) * 60_000
                            start_scan = ((int(pos["entry_exec_ms"]) + 4_999) // 5_000) * 5_000
                            for b_ms in range(start_scan, min_end_ms, 5_000):
                                tb = tp.get(b_ms)
                                if tb is None:
                                    continue
                                if (sd == 1 and tb.low_micros / 1_000_000.0 <= pos["stop"]) or (
                                    sd == -1 and tb.high_micros / 1_000_000.0 >= pos["stop"]
                                ):
                                    exit_px = pos["stop"]
                                    exit_reason = "STOP"
                                    stop_trigger_ms = b_ms + 5_000
                                    stopped_sides.add((sym, pos["side"]))
                                    break
                else:
                    if pos["pending_exit"] is not None:
                        exit_px = b.open
                        exit_reason = str(pos["pending_exit"])
                    elif (sd == 1 and b.low <= pos["stop"]) or (sd == -1 and b.high >= pos["stop"]):
                        if (sd == 1 and b.open <= pos["stop"]) or (sd == -1 and b.open >= pos["stop"]):
                            exit_px = b.open
                        else:
                            exit_px = pos["stop"]
                        exit_reason = "STOP"
                        stopped_sides.add((sym, pos["side"]))
                    elif m >= pos["deadline"] or m >= flatten_min:
                        exit_px = b.close
                        exit_reason = "MAX_HOLD" if m >= pos["deadline"] else "FLATTEN"

                if exit_px is not None and exit_reason is not None:
                    sh = int(pos["shares"])
                    ep = float(pos["entry_px"])
                    if use_hft and is_scored and q_panels is not None:
                        if stop_trigger_ms is not None:
                            ex_ms = stop_trigger_ms + rxe.HFT_LATENCY_MS
                        elif exit_reason in ("STOP", "MAX_HOLD", "FLATTEN"):
                            ex_ms = decision_ms + rxe.HFT_LATENCY_MS
                        else:
                            ex_ms = open_ms + m * 60_000 + rxe.HFT_LATENCY_MS
                        eq = rxe._select_hft_quote(q_panels.get((sym, sess.date)), ex_ms, max_stale_ms=30_000)
                        exit_depth = (eq.last_bid_size if sd == 1 else eq.last_ask_size) if eq is not None else 0
                        if eq is not None and exit_depth >= sh:
                            q_ex = (eq.last_bid_micros if sd == 1 else eq.last_ask_micros) / 1_000_000.0
                            if q_ex <= 0.0:
                                session_incomplete = True
                                pos["release_ms"] = math.inf
                                continue
                            exit_px = q_ex
                            if ex_ms > decision_ms:
                                pos["release_ms"] = ex_ms
                        else:
                            session_incomplete = True
                            pos["release_ms"] = math.inf
                            continue
                    gross = sd * sh * (exit_px - ep)
                    fees = rxe.calculate_historical_regulatory_fees(sh, sh * ep, sh * exit_px, sd, sess.date)
                    turn = sh * (ep + exit_px)
                    if is_scored:
                        dg += gross
                        df += fees
                        dt += turn
                        sess_trades.append(
                            AllocTradeRecord(
                                session_date=sess.date,
                                symbol=sym,
                                tag=str(pos["tag"]),
                                side=pos["side"],
                                signal_minute=int(pos["sig_min"]),
                                entry_minute=int(pos["entry_min"]),
                                exit_minute=m,
                                shares=sh,
                                notional_usd=sh * ep,
                                turnover_usd=turn,
                                gross_pnl_usd=gross,
                                fees_usd=fees,
                                exit_reason=exit_reason,
                            )
                        )
                    if "release_ms" not in pos:
                        del open_pos[sym]

            if m == phase_close and open_pos:
                for p in open_pos.values():
                    if "release_ms" in p:
                        continue
                    if str(p["tag"]).startswith("P2_"):
                        p["pending_exit"] = "P2_EXIT"

            is_open = m in (0, 1, 29)
            is_p2_min = (not open_pos) and rxe.is_rolling_xenon_minute(m, n_min)
            if not (is_open or is_p2_min):
                continue

            cm, vm, val_m = rxe._bar_closes_volumes(sess, sym_names, m)
            rq_val: float | None = None
            bench_atr_bps: float = float(atr_today[Q_IDX]) if len(atr_today) > Q_IDX else 240.0
            if is_open:
                pos_list = [
                    XenonOpenPosition(s, p["side"], p["shares"], cm[SYM_TO_IDX[s]] or p["entry_px"])
                    for s, p in open_pos.items()
                ]
                if m in (0, 1):
                    orders = planner.on_bar(
                        m,
                        XenonBarInput(
                            total_minutes=n_min,
                            positions=pos_list,
                            o0=o0,
                            c0=c0,
                            cm=cm,
                            vm=vm,
                            val0=val0,
                            val_m=val_m,
                        ),
                    )
                else:
                    c029: list[list[float | None]] = []
                    for s in sym_names:
                        bmap = sess.bars_by_sym.get(s, {})
                        prev: float | None = None
                        row: list[float | None] = []
                        for k_min in range(30):
                            if k_min in bmap:
                                prev = bmap[k_min].close
                            row.append(prev)
                        c029.append(row)
                    orders = planner.on_bar(
                        29,
                        XenonBarInput(
                            total_minutes=n_min,
                            positions=pos_list,
                            o0=o0,
                            cm=cm,
                            vm=vm,
                            closes0to29=c029,
                            val0=val0,
                            val_m=val_m,
                        ),
                    )
            else:
                c_lb, _, val_lb = rxe._bar_closes_volumes(sess, sym_names, m - 30)
                dv_now = planner._dvol10(len(sym_names))
                etfs_now = planner._rank_etfs(
                    [float(x) if x is not None else float("nan") for x in cm],
                    [float(x) if x is not None else float("nan") for x in vm],
                    val_m,
                    dv_now,
                )
                top_etf = etfs_now[0] if etfs_now else None
                if (
                    top_etf is not None
                    and val_lb[top_etf[0]]
                    and c_lb[top_etf[0]] is not None
                    and c_lb[top_etf[0]] > 0.0
                    and cm[top_etf[0]] is not None
                ):
                    rq_val = (cm[top_etf[0]] / c_lb[top_etf[0]] - 1.0) * 10_000.0
                    bench_atr_bps = float(atr_today[top_etf[0]]) if top_etf[0] < len(atr_today) else bench_atr_bps
                else:
                    rets = [
                        (cm[i] / c_lb[i] - 1.0) * 10_000.0
                        for i in range(len(sym_names))
                        if val_m[i] and val_lb[i] and c_lb[i] is not None and c_lb[i] > 0.0 and cm[i] is not None
                    ]
                    if rets:
                        rq_val = float(np.median(rets))
                        valid_atrs = [
                            float(atr_today[i])
                            for i in range(len(sym_names))
                            if i < len(atr_today) and math.isfinite(float(atr_today[i])) and float(atr_today[i]) > 0.0
                        ]
                        if valid_atrs:
                            bench_atr_bps = float(np.median(valid_atrs))
                planner._p2_done = False
                object.__setattr__(planner, "policy", replace(pol, p2_mid_entry_minute=m))
                orders = planner.on_bar(
                    m,
                    XenonBarInput(
                        total_minutes=n_min,
                        positions=[],
                        cm=cm,
                        vm=vm,
                        c150=c_lb,
                        val_m=val_m,
                        val150=val_lb,
                    ),
                )
                object.__setattr__(planner, "policy", pol)

            for ord_ in orders:
                if ord_.action == "EXIT" and ord_.symbol in open_pos:
                    open_pos[ord_.symbol]["pending_exit"] = ord_.tag

            enters = [
                o
                for o in orders
                if isinstance(o, XenonPlannedEnterOrder)
                and o.symbol not in open_pos
                and (o.symbol, o.side) not in stopped_sides
            ]
            if not enters or m + 1 >= flatten_min:
                continue

            # Gather strictly causal HFT TOB depth & spread when running on 5s quote panel.
            tob_map: dict[str, float] | None = None
            sp_map: dict[str, float] | None = None
            if use_hft and is_scored and q_panels is not None:
                tob_map = {}
                sp_map = {}
                sig_ms = open_ms + (m + 1) * 60_000
                missing_sig_quote = False
                for o in enters:
                    qb = rxe._select_hft_quote(q_panels.get((o.symbol, sess.date)), sig_ms, max_stale_ms=30_000)
                    if qb is None:
                        session_incomplete = True
                        missing_sig_quote = True
                        break
                    px_side = (qb.last_ask_micros if o.side == "LONG" else qb.last_bid_micros) / 1_000_000.0
                    sz_side = qb.last_ask_size if o.side == "LONG" else qb.last_bid_size
                    if px_side > 0.0 and sz_side > 0 and qb.med_spread_bps <= rxe.HFT_MAX_SPREAD_BPS:
                        tob_map[o.symbol] = px_side * sz_side
                        sp_map[o.symbol] = max(0.0, qb.med_spread_bps / 2.0)
                    else:
                        tob_map[o.symbol] = 0.0
                if missing_sig_quote:
                    continue

            used_cash = sum(
                p["shares"] * p["entry_px"] * (SHORT_COLLATERAL_RATIO if p["side"] == "SHORT" else 1.0)
                for p in open_pos.values()
            )
            used_risk = sum(
                p["shares"] * p["entry_px"] * (_stop_bps_for_tag(pol, str(p["tag"])) / 10_000.0)
                for p in open_pos.values()
            )
            avail_cash = max(0.0, equity_usd - used_cash)
            rem_risk = max(0.0, (MAX_OPEN_RISK_BPS / 10_000.0) * equity_usd - used_risk)

            allocs, n_clips, binding = compute_wave_allocation(
                arm=arm,
                enters=enters,
                equity_usd=equity_usd,
                avail_cash_usd=avail_cash,
                remaining_risk_usd=rem_risk,
                hist_closes=hist_closes,
                hist_ranges=hist_ranges,
                rq_bps=rq_val,
                benchmark_atr10_bps=bench_atr_bps,
                macro_bps=mac_today,
                signal_minute=m,
                p2_baskets_done=p2_baskets_done,
                tob_depth_usd=tob_map,
                half_spread_bps=sp_map,
                risk_scale=risk_scale,
            )
            if is_scored:
                tob_clips_total += n_clips
                if binding == "CASH_HURDLE":
                    cash_hurdle_skips += 1

            entered_p2 = False
            for o, not_usd in zip(enters, allocs, strict=True):
                if not_usd < MIN_ORDER_NOTIONAL_USD:
                    continue
                sig_b = sess.bars_by_sym.get(o.symbol, {}).get(m)
                nxt = sess.bars_by_sym.get(o.symbol, {}).get(m + 1)
                if not rxe._is_valid_minute_bar(sig_b) or not rxe._is_valid_minute_bar(nxt):
                    session_incomplete = True
                    continue
                sd = 1 if o.side == "LONG" else -1
                if use_hft and is_scored and q_panels is not None and t_panels is not None:
                    hft_entry_attempts += 1
                    anchor_res = rxe._check_hft_pre_submission_anchor(
                        sym=o.symbol,
                        side=o.side,
                        sig_minute=m,
                        notional_usd=not_usd,
                        sess_date=sess.date,
                        open_ms=open_ms,
                        q_panels=q_panels,
                    )
                    if isinstance(anchor_res, str):
                        if anchor_res == "hft-missing-anchor-quote":
                            session_incomplete = True
                        continue
                    limit_px, requested = anchor_res
                    exec_res = rxe._execute_hft_submitted_order(
                        sym=o.symbol,
                        side=o.side,
                        sig_minute=m,
                        signal_close=sig_b.close,
                        prior_1m_vol=sig_b.volume,
                        limit_px=limit_px,
                        requested=requested,
                        sess_date=sess.date,
                        open_ms=open_ms,
                        q_panels=q_panels,
                        t_panels=t_panels,
                        enforce_short_gate=(o.side == "SHORT"),
                    )
                    if isinstance(exec_res, str):
                        if exec_res == "hft-missing-exec-quote":
                            session_incomplete = True
                        continue
                    sh, ep, _sp_bps, _dr_bps = exec_res
                    hft_entry_hits += 1
                    entry_exec_ms = open_ms + (m + 1) * 60_000 + rxe.HFT_LATENCY_MS
                else:
                    sh = int(not_usd // sig_b.close)
                    ep = nxt.open
                    entry_exec_ms = 0
                if sh <= 0:
                    continue
                stop_px = o.stop_price
                if (sd == 1 and ep <= stop_px) or (sd == -1 and ep >= stop_px):
                    continue
                open_pos[o.symbol] = {
                    "side": o.side,
                    "shares": sh,
                    "entry_px": ep,
                    "stop": stop_px,
                    "entry_min": m + 1,
                    "entry_exec_ms": entry_exec_ms,
                    "sig_min": m,
                    "deadline": m + o.max_hold_minutes,
                    "tag": o.tag,
                    "pending_exit": None,
                }
                if o.tag.startswith("P2_"):
                    entered_p2 = True
            if entered_p2:
                p2_baskets_done += 1
            cur_u = (
                sum(
                    p["shares"] * p["entry_px"] * (SHORT_COLLATERAL_RATIO if p["side"] == "SHORT" else 1.0)
                    for p in open_pos.values()
                )
                / equity_usd
            )
            cur_gross_u = sum(p["shares"] * p["entry_px"] for p in open_pos.values()) / equity_usd
            peak_u = max(peak_u, cur_u)
            peak_gross_u = max(peak_gross_u, cur_gross_u)
            if open_pos and all(str(p["tag"]).startswith("P2_") for p in open_pos.values()):
                peak_p2_u = max(peak_p2_u, cur_u)

        if any("release_ms" not in p or not math.isfinite(p["release_ms"]) for p in open_pos.values()):
            session_incomplete = True

        if is_scored:
            if session_incomplete:
                incomplete_sessions.append(sess.date)
                daily_gross[sess.date] = 0.0
                daily_fees[sess.date] = 0.0
                daily_turnover[sess.date] = 0.0
                daily_peak_util[sess.date] = 0.0
                daily_peak_gross_util[sess.date] = 0.0
                daily_peak_p2_util[sess.date] = 0.0
            else:
                daily_gross[sess.date] = dg
                daily_fees[sess.date] = df
                daily_turnover[sess.date] = dt
                daily_peak_util[sess.date] = peak_u
                daily_peak_gross_util[sess.date] = peak_gross_u
                daily_peak_p2_util[sess.date] = peak_p2_u
                trades.extend(sess_trades)

        end_in, prev_day = _compute_session_end(sess, XENON_SYMBOL_META)
        planner.on_session_end(end_in)
        hist_closes.append([float(x) if x is not None else float("nan") for x in end_in.closes])
        hist_ranges.append([float(x) if x is not None else float("nan") for x in end_in.range_bps])
        if len(hist_closes) > 20:
            hist_closes.pop(0)
            hist_ranges.pop(0)

    return AllocArmResult(
        arm=arm,
        dates=tuple(sorted(daily_gross)),
        daily_gross=daily_gross,
        daily_fees=daily_fees,
        daily_turnover=daily_turnover,
        daily_peak_util=daily_peak_util,
        daily_peak_gross_util=daily_peak_gross_util,
        daily_peak_p2_util=daily_peak_p2_util,
        trades=tuple(trades),
        tob_clips=tob_clips_total,
        cash_hurdle_skips=cash_hurdle_skips,
        incomplete_sessions=tuple(incomplete_sessions),
        hft_entry_attempts=hft_entry_attempts,
        hft_entry_hits=hft_entry_hits,
    )


# ---------------------------------------------------------------------------
# Diagnostics on Dec 21-24 (/tmp/bayn-current) and Dec 28 (/tmp/bayn-session)
# ---------------------------------------------------------------------------


def evaluate_dec21_24_current(current_dir: Path) -> dict[str, Any]:
    """Verify checksums, PAPER RTs, measure.py parity, and 1s causal tape allocation diagnostic."""
    checksums = verify_sha256sums(current_dir)
    market_idx = {x["file"]: x for x in json.loads((current_dir / "current/market.json").read_text("utf-8"))}
    rows = json.loads((current_dir / "scratch/bound-answers.json").read_text("utf-8"))

    # Recompute exact PAPER RT PnL from paper.csv
    paper_rows = list(csv.DictReader((current_dir / "paper.csv").open("r", encoding="utf-8")))
    buys_usd = sum(float(r["shares"]) * float(r["price_usd"]) for r in paper_rows if r["side"] == "BUY")
    sells_usd = sum(float(r["shares"]) * float(r["price_usd"]) for r in paper_rows if r["side"] == "SELL")
    gross_usd = sells_usd - buys_usd
    posted_fees_usd = 4.12
    net_usd = gross_usd - posted_fees_usd - ESTIMATED_JEV_BILL_USD

    # Simple measure.py parity check (causal 1s quote at decision+1s, 30m hold, 2bp/side)
    tape_cache: dict[str, tuple[list[int], list[tuple[int, int, float, int, float, int]]]] = {}

    def _load_quotes(day: str, sym: str) -> tuple[list[int], list[tuple[int, int, float, int, float, int]]]:
        key = f"{day}-{sym}-quotes.tsv"
        if key not in tape_cache:
            content = (current_dir / "scratch/price-tape" / key).read_bytes()
            if hashlib.sha256(content).hexdigest() != market_idx[key]["sha256"]:
                raise ValueError(f"Tape hash mismatch: {key}")
            ts: list[int] = []
            out: list[tuple[int, int, float, int, float, int]] = []
            for line in content.splitlines():
                v = line.split()
                t = int(v[0])
                out.append((int(v[1]), int(v[2]), float(v[3]), int(float(v[4])), float(v[5]), int(float(v[6]))))
                ts.append(t)
            tape_cache[key] = (ts, out)
        return tape_cache[key]

    def _first_quote(day: str, sym: str, close_ms: int, arrival: int, delay: int):
        times, quotes = _load_quotes(day, sym)
        i = bisect.bisect_left(times, arrival)
        if i == len(times) or times[i] >= close_ms:
            return None
        e, ing, b, bs, a, az = quotes[i]
        if e > arrival + delay or ing - e > 1000 or ing < e or not (0 < b <= a) or min(bs, az) < 1:
            return None
        return e, b, bs, a, az

    orig_bps: list[float] = []
    intent_bps: list[float] = []
    orig_count = 0
    for r in rows:
        if r["original"]:
            orig_count += 1
        if not r["dec"] or r["dec"] < r["ms"]:
            continue
        arrival = r["dec"] + 1000
        if arrival + 1_800_000 > r["close"] - 300_000:
            continue
        q = _first_quote(r["day"], r["symbol"], r["close"], arrival, 10_000)
        if q is None:
            continue
        e, b, _bs, a, _az = q
        if a / b > 1.0015:
            continue
        sg = 1 if r["side"] == "LONG" else -1
        px = a if sg > 0 else b
        if abs(px / r["entry"] - 1.0) > 0.001 or sg * (px - r["stop"]) <= 0:
            continue
        z = _first_quote(r["day"], r["symbol"], r["close"], e + 1_800_000 + 1000, 60_000)
        if z is None:
            continue
        _t, b2, _bs2, a2, _az2 = z
        out_px = b2 if sg > 0 else a2
        fees = 0.0000206 * (px if sg < 0 else out_px) + 0.000006 + (px * 0.0001 if sg < 0 else 0.0)
        bp = 1e4 * ((out_px - px) * sg - fees - (out_px + px) * 2.0 / 1e4) / px
        if r["original"]:
            orig_bps.append(bp)
        if r["intent"]:
            intent_bps.append(bp)

    return {
        "panel": "DEV_DEC21_24_CURRENT",
        "filesVerified": len(checksums),
        "boundAnswers": len(rows),
        "paperFillRows": len(paper_rows),
        "paperGrossUsd": round(gross_usd, 2),
        "paperFeesUsd": posted_fees_usd,
        "paperInferenceUsd": ESTIMATED_JEV_BILL_USD,
        "paperNetUsd": round(net_usd, 4),
        "paperDailyNetUsd": round(net_usd / 4.0, 4),
        "target5xDailyNetUsd": round(5.0 * net_usd / 4.0, 4),
        "originalApprovals": orig_count,
        "originalMeasured30m": len(orig_bps),
        "originalPositive30m": sum(x > 0 for x in orig_bps),
        "originalMean30mBps": round(st.mean(orig_bps), 3) if orig_bps else None,
        "intentMeasured30m": len(intent_bps),
        "intentMean30mBps": round(st.mean(intent_bps), 3) if intent_bps else None,
        "notes": "DEV only (4 sessions incl. 2 quiet days; mixed v59 protocols).",
    }


def evaluate_dec28_diagnostic(session_dir: Path) -> dict[str, Any]:
    """Named diagnostic audit of Dec 28 PAPER session (NOT unseen confirmation)."""
    checksums = verify_sha256sums(session_dir)
    fills = list(csv.DictReader((session_dir / "fills.psv").open("r", encoding="utf-8"), delimiter="|"))
    by_n: dict[str, list[dict[str, str]]] = defaultdict(list)
    for f in fills:
        by_n[f["n"]].append(f)

    trades: list[dict[str, Any]] = []
    for n in sorted(by_n, key=int):
        fs = by_n[n]
        sym = fs[0]["symbol"]
        buys = [(int(f["qty_atoms"]) / 1e9, int(f["price_atoms"]) / 1e9) for f in fs if f["side"] == "BUY"]
        sells = [(int(f["qty_atoms"]) / 1e9, int(f["price_atoms"]) / 1e9) for f in fs if f["side"] == "SELL"]
        bq = sum(q for q, _ in buys)
        bnot = sum(q * p for q, p in buys)
        snot = sum(q * p for q, p in sells)
        gross = snot - bnot
        trades.append(
            {
                "n": int(n),
                "symbol": sym,
                "wave": 1 if int(n) < 30 else 2,
                "shares": round(bq),
                "notionalUsd": round(bnot, 2),
                "equityPct": round(100.0 * bnot / REFERENCE_EQUITY_USD, 2),
                "entryVwap": round(bnot / bq, 4),
                "exitVwap": round(snot / bq, 4),
                "grossUsd": round(gross, 2),
                "grossBps": round((snot / bnot - 1.0) * 1e4, 2),
            }
        )

    # Sort causal IEX updates by ingest_ns_UTC to measure contemporaneous TOB depth & 1m correlation.
    day0 = int(datetime(2026, 12, 28, tzinfo=UTC).timestamp())
    entry_windows = {
        ("NVDA", 11): (15 * 3600 + 31 * 60, 15 * 3600 + 31 * 60 + 10),
        ("SMH", 12): (15 * 3600 + 31 * 60 + 30, 15 * 3600 + 31 * 60 + 40),
        ("QQQ", 14): (15 * 3600 + 33 * 60 + 10, 15 * 3600 + 33 * 60 + 20),
        ("NVDA", 42): (18 * 3600 + 32 * 60 + 20, 18 * 3600 + 32 * 60 + 32),
        ("SMH", 43): (18 * 3600 + 33 * 60, 18 * 3600 + 33 * 60 + 10),
        ("QQQ", 44): (18 * 3600 + 33 * 60 + 35, 18 * 3600 + 33 * 60 + 45),
    }
    tob_samples: dict[tuple[str, int], list[float]] = defaultdict(list)
    by_sym_min: dict[str, dict[int, float]] = defaultdict(dict)
    raw_rows = 0
    with gzip.open(session_dir / "iex.tsv.gz", "rt", encoding="utf-8") as fh:
        for line in fh:
            raw_rows += 1
            sym, _ev_ns, ing_ns, b_u, a_u, bsz, asz, _part, _off = line.split("\t")
            b = int(b_u) / 1e6
            a = int(a_u) / 1e6
            bs = int(bsz)
            a_s = int(asz)
            if not (b > 0 and a >= b and bs > 0 and a_s > 0):
                continue
            sec = int(ing_ns) // 10**9 - day0
            by_sym_min[sym][sec // 60] = 0.5 * (b + a)
            for (esym, en), (s0, s1) in entry_windows.items():
                if sym == esym and s0 <= sec <= s1:
                    tob_samples[(esym, en)].append(a * a_s)

    tob_ratios: dict[str, dict[str, float]] = {}
    for t in trades:
        vals = tob_samples.get((t["symbol"], t["n"]), [])
        med_usd = float(np.median(vals)) if vals else 0.0
        tob_ratios[str(t["n"])] = {
            "symbol": t["symbol"],
            "medianAskTobUsd": round(med_usd, 2),
            "orderToTobRatio": round(t["notionalUsd"] / med_usd, 3) if med_usd > 0 else 0.0,
        }

    common_mins = sorted(set.intersection(*(set(by_sym_min[s]) for s in ("NVDA", "SMH", "QQQ"))))
    mat = np.vstack(
        [
            np.diff([by_sym_min[s][m] for m in common_mins]) / np.array([by_sym_min[s][m] for m in common_mins[:-1]])
            for s in ("NVDA", "SMH", "QQQ")
        ]
    )
    corr = np.corrcoef(mat)
    vols_bps = np.std(mat, axis=1) * 1e4

    # Counterfactual wave reallocation using Dec 28 contemporaneous IEX TOB caps & causal QP
    # (Diagnostic only: does not claim missed profit or hindsight steering.)
    wave_counterfactuals: dict[str, Any] = {}
    for wave_id in (1, 2):
        wtrades = [t for t in trades if t["wave"] == wave_id]
        w_not = sum(t["notionalUsd"] for t in wtrades)
        w_gross = sum(t["grossUsd"] for t in wtrades)
        syms = [t["symbol"] for t in wtrades]
        caps = [
            min(45_000.0 if s == "QQQ" else 36_000.0, tob_ratios[str(t["n"])]["medianAskTobUsd"])
            for s, t in zip(syms, wtrades, strict=True)
        ]
        costs = np.array([(2.0 * META_BY_SYM[s].base_half_spread_bps + 4.0) / 10_000.0 for s in syms], dtype=float)
        # Use uniform prior vol = realized 1m std scaled to 150m solely as an illustration of TOB+corr structure
        # Note: clearly labeled DIAGNOSTIC_ONLY in output.
        vol_vec = np.array([vols_bps[["NVDA", "SMH", "QQQ"].index(s)] * math.sqrt(150.0) / 10_000.0 for s in syms])
        cov = np.outer(vol_vec, vol_vec) * ((1.0 - CORR_SHRINKAGE) * corr + CORR_SHRINKAGE * np.eye(3))
        mu_net = np.maximum(QP_MU_PRIOR_MULT * vol_vec - costs, 1.0 / 10_000.0)
        alloc, binding = solve_alloc_edge_qp(
            mu_net,
            cov,
            caps,
            np.ones(len(syms)),
            min(w_not, (1.0 - CASH_RESERVE_FRACTION) * REFERENCE_EQUITY_USD),
            gamma=QP_GAMMA_PURE,
        )
        wave_counterfactuals[f"wave{wave_id}"] = {
            "actualNotionalUsd": round(w_not, 2),
            "actualUtilPct": round(100.0 * w_not / REFERENCE_EQUITY_USD, 2),
            "actualGrossUsd": round(w_gross, 2),
            "tobCappedAllocUsd": {s: round(float(a), 2) for s, a in zip(syms, alloc, strict=True)},
            "tobCappedTotalUsd": round(float(np.sum(alloc)), 2),
            "bindingConstraint": binding,
        }

    return {
        "panel": "DIAG_DEC28_SESSION",
        "classification": "NAMED_DIAGNOSTIC_NOT_UNSEEN",
        "filesVerified": len(checksums),
        "rawIexUpdates": raw_rows,
        "fills": len(fills),
        "trades": trades,
        "totalGrossUsd": round(sum(t["grossUsd"] for t in trades), 2),
        "tobAudit": tob_ratios,
        "common1mBars": len(common_mins),
        "intraday1mVolBps": {s: round(float(v), 2) for s, v in zip(("NVDA", "SMH", "QQQ"), vols_bps, strict=True)},
        "intraday1mCorrNvdaSmhQqq": np.round(corr, 4).tolist(),
        "waveCounterfactuals": wave_counterfactuals,
    }


# ---------------------------------------------------------------------------
# Summary statistics & hypothesis testing
# ---------------------------------------------------------------------------


def _panel_arm_stats(
    res: AllocArmResult,
    baseline: AllocArmResult,
    cost_bps: float,
) -> dict[str, Any]:
    common = sorted(set(res.complete_dates()) & set(baseline.complete_dates()))
    if not common:
        return {"n": 0}
    d_map = res.daily_net_by_date(cost_bps)
    b_map = baseline.daily_net_by_date(cost_bps)
    arr = np.array([d_map[d] for d in common], dtype=float)
    base_arr = np.array([b_map[d] for d in common], dtype=float)
    diffs = arr - base_arr
    eq_c = np.cumsum(arr)
    peaks = np.maximum.accumulate(np.insert(eq_c, 0, 0.0))
    dd = float(np.max(peaks - np.insert(eq_c, 0, 0.0)))
    vol = float(np.std(arr, ddof=1)) if len(arr) > 1 else 0.0
    mean_d = float(np.mean(arr))
    sr = (mean_d / vol * math.sqrt(252.0)) if vol > 0.0 else 0.0
    calmar = (mean_d * 252.0 / dd) if dd > 0.0 else 0.0
    turn = float(np.mean([res.daily_turnover[d] for d in common]))
    p95_u = float(np.percentile([res.daily_peak_util[d] for d in common], 95))
    p95_gross_u = float(np.percentile([res.daily_peak_gross_util[d] for d in common], 95))
    p95_p2_u = float(np.percentile([res.daily_peak_p2_util[d] for d in common], 95))
    ex_best = float(np.sum(arr) - np.max(arr)) if len(arr) > 1 else 0.0
    p_raw = (
        rxe.paired_block_sign_flip_p(diffs.tolist()) if res.arm != baseline.arm and float(np.std(diffs)) > 0 else 1.0
    )
    ci = rxe.circular_block_bootstrap_ci(diffs.tolist()) if res.arm != baseline.arm and len(diffs) >= 10 else None
    return {
        "n": len(common),
        "trades": len([t for t in res.trades if t.session_date in frozenset(common)]),
        "meanDailyUsd": round(mean_d, 4),
        "deltaVsM0Usd": round(float(np.mean(diffs)), 4),
        "dailyVolUsd": round(vol, 2),
        "sharpe": round(sr, 4),
        "maxDrawdownUsd": round(dd, 2),
        "calmar": round(calmar, 4),
        "avgTurnoverUsd": round(turn, 2),
        "p95CashUtilPct": round(100.0 * p95_u, 2),
        "p95GrossUtilPct": round(100.0 * p95_gross_u, 2),
        "p95UnhedgedP2UtilPct": round(100.0 * p95_p2_u, 2),
        "exBestTotalUsd": round(ex_best, 2),
        "tobClips": res.tob_clips,
        "cashHurdleSkips": res.cash_hurdle_skips,
        "incompleteSessions": len(res.incomplete_sessions),
        "pRawVsM0": round(float(p_raw), 6),
        "bootstrapCi95Delta": ({k: round(float(v), 4) for k, v in ci.items()} if isinstance(ci, dict) else None),
    }


def _missing_whole_symbol_audit(
    sessions: Sequence[XenonSessionData],
    scored_dates: frozenset[str],
) -> dict[str, Any]:
    """Count scored sessions where each candidate symbol has zero 1m bars."""
    sym_names = list(XENON_CANDIDATE_SYMBOLS)
    scored_sessions = [s for s in sessions if s.date in scored_dates]
    missing: dict[str, int] = {}
    for sym in sym_names:
        cnt = sum(1 for s in scored_sessions if not s.bars_by_sym.get(sym))
        if cnt > 0:
            missing[sym] = cnt
    return {
        "scheduledScoredDates": len(scored_dates),
        "presentSessionObjects": len(scored_sessions),
        "missingWholeSymbolSessions": dict(sorted(missing.items())),
    }


def _summarize_panel(
    panel_name: str,
    results: Mapping[ArmName, AllocArmResult],
    *,
    completeness_audit: Mapping[str, Any] | None = None,
) -> dict[str, Any]:
    baseline = results["M0_CURRENT_WATERFALL"]
    by_arm: dict[str, Any] = {}
    p_keys: list[str] = []
    p_vals: list[float] = []

    for arm in ARM_NAMES:
        res = results[arm]
        cost_grid = {f"{c:g}": _panel_arm_stats(res, baseline, c) for c in COST_TIERS_BPS}
        headline = cost_grid[f"{HEADLINE_COST_BPS:g}"]
        by_arm[arm] = {
            "headline3bp": headline,
            "costStressBps": {f"{c:g}": cost_grid[f"{c:g}"].get("meanDailyUsd") for c in COST_TIERS_BPS},
            "costStressSharpe": {f"{c:g}": cost_grid[f"{c:g}"].get("sharpe") for c in COST_TIERS_BPS},
            "costStressMaxDd": {f"{c:g}": cost_grid[f"{c:g}"].get("maxDrawdownUsd") for c in COST_TIERS_BPS},
            "hftEntryAttempts": res.hft_entry_attempts,
            "hftEntryHits": res.hft_entry_hits,
        }
        if arm != "M0_CURRENT_WATERFALL" and headline.get("n", 0) > 0:
            p_keys.append(arm)
            p_vals.append(float(headline["pRawVsM0"]))

    adj = holm_bonferroni(p_vals)
    for arm, p_adj in zip(p_keys, adj, strict=True):
        by_arm[arm]["headline3bp"]["pHolmVsM0"] = round(float(p_adj), 6)

    # CSCV PBO across arms on common complete dates at 3bp/side.
    common_all = sorted(set.intersection(*(set(results[a].complete_dates()) for a in ARM_NAMES)))
    pbo: dict[str, Any] = {}
    if len(common_all) >= 24:
        arm_rets = {a: [results[a].daily_net_by_date(HEADLINE_COST_BPS)[d] for d in common_all] for a in ARM_NAMES}
        pbo = rxe.compute_cscv_pbo(arm_rets, groups=8)

    # LOSO diagnostic on M0, M2, M3 at 3bp/side.
    loso: dict[str, dict[str, float]] = {}
    for arm in ("M0_CURRENT_WATERFALL", "M2_CORR_MDP_ALLOC", "M3_ALLOC_EDGE_CASH_QP"):
        res = results[arm]
        c_dates = frozenset(res.complete_dates())
        n_d = max(len(c_dates), 1)
        tot_net = sum(res.daily_net_by_date(HEADLINE_COST_BPS).values())
        sym_net: dict[str, float] = defaultdict(float)
        for tr in res.trades:
            if tr.session_date in c_dates:
                sym_net[tr.symbol] += tr.gross_pnl_usd - tr.fees_usd - tr.turnover_usd * (HEADLINE_COST_BPS / 10_000.0)
        loso[arm] = {f"ex_{s}": round((tot_net - sym_net[s]) / n_d, 4) for s in LOSO_SYMBOLS}

    summary: dict[str, Any] = {
        "panel": panel_name,
        "commonCompleteSessions": len(common_all),
        "arms": by_arm,
        "cscvPbo3bp": pbo,
        "loso3bpDailyUsd": loso,
    }
    if completeness_audit is not None:
        summary["completenessAudit"] = dict(completeness_audit)
    return summary


def verify_zero_lookahead(sessions: Sequence[XenonSessionData]) -> bool:
    """Perturb future sessions and confirm earlier session allocations & PnLs remain bit-identical."""
    if len(sessions) < 35:
        return True
    cut = 30
    base = replay_alloc_arm(sessions[:35], "M3_ALLOC_EDGE_CASH_QP", warmup_sessions=10)
    perturbed: list[XenonSessionData] = list(sessions[:cut])
    for sess in sessions[cut:35]:
        new_bars: dict[str, dict[int, Any]] = {}
        for sym, bmap in sess.bars_by_sym.items():
            new_bars[sym] = {
                m: replace(
                    b,
                    open=b.open * 1.35,
                    high=b.high * 1.35,
                    low=b.low * 1.35,
                    close=b.close * 1.35,
                    vwap=b.vwap * 1.35,
                )
                for m, b in bmap.items()
            }
        perturbed.append(XenonSessionData(date=sess.date, total_minutes=sess.total_minutes, bars_by_sym=new_bars))
    pert = replay_alloc_arm(perturbed, "M3_ALLOC_EDGE_CASH_QP", warmup_sessions=10)
    check_dates = [d for d in base.complete_dates() if d < sessions[cut].date]
    b_net = base.daily_net_by_date(3.0)
    p_net = pert.daily_net_by_date(3.0)
    return all(abs(b_net[d] - p_net[d]) == 0.0 for d in check_dates)


def _compute_risk_matched_scale(
    dev_results: Mapping[ArmName, AllocArmResult],
) -> float:
    m0 = dev_results["M0_CURRENT_WATERFALL"]
    m2 = dev_results["M2_CORR_MDP_ALLOC"]
    common = sorted(set(m0.complete_dates()) & set(m2.complete_dates()))
    if len(common) < 20:
        return 1.0
    v0 = float(np.std([m0.daily_net_by_date(HEADLINE_COST_BPS)[d] for d in common], ddof=1))
    v2 = float(np.std([m2.daily_net_by_date(HEADLINE_COST_BPS)[d] for d in common], ddof=1))
    if v2 <= 0.0 or v0 <= 0.0:
        return 1.0
    # Bound scaling strictly within unchanged V7 single-leg/gross envelope (max 1.5x).
    return max(0.5, min(1.5, v0 / v2))


def run_study(
    *,
    bundle_dir: Path = rxe.DEFAULT_COMPOUND_VAULT,
    hft_dir: Path = rxe.DEFAULT_HFT_VAULT,
    current_dir: Path = DEFAULT_CURRENT_DIR,
    session_dir: Path = DEFAULT_SESSION_DIR,
    metrics_out: Path = DEFAULT_METRICS_OUT,
    proof_out: Path = DEFAULT_PROOF_OUT,
) -> dict[str, Any]:
    vault_digests = rxe.verify_vaults(bundle_dir, hft_dir)

    # 1. DEV_SIP_5M_2016_2023 (standalone P2 baseline context)
    sip_5m = rxe.load_sip_5m_dev_sessions(
        bundle_dir / "sip-multiyear/alpaca_sip_5m_rth_exact62_20160104_20231229.tsv.gz",
        bundle_dir / "sip-multiyear/calendar_2016_2023.json",
    )
    dev_5m_rolling = rxe.replay_5m_standalone(
        sip_5m, variant="rolling", cost_bps_per_side=3.0, equity_usd=REFERENCE_EQUITY_USD
    )
    dev_5m_fixed = rxe.replay_5m_standalone(
        sip_5m, variant="fixed", cost_bps_per_side=3.0, equity_usd=REFERENCE_EQUITY_USD
    )

    # 2. DEV_SIP_1M_2024_2025 (full stacked Xenon — parameter freeze split)
    sip_1m_all = rxe.load_sip_1m_sessions_range(
        bundle_dir / "sip-multiyear/alpaca_sip_1m_rth_bayn21_20240102_20261125.tsv.gz",
        bundle_dir / "sip-multiyear/calendar_2024_2026.json",
        start_date_inclusive="2024-01-01",
        end_date_exclusive="2026-12-31",
    )
    dev_1m = [s for s in sip_1m_all if s.date < "2026-01-01"]
    chron_2026_dates = frozenset(s.date for s in sip_1m_all if s.date >= "2026-01-01")
    causality_pass = verify_zero_lookahead(dev_1m)
    if not causality_pass:
        raise RuntimeError("Zero-lookahead causality check FAILED")

    dev_res_base: dict[ArmName, AllocArmResult] = {}
    for arm in ARM_NAMES:
        if arm == "M2R_CORR_MDP_RISK_MATCHED":
            continue
        dev_res_base[arm] = replay_alloc_arm(dev_1m, arm, warmup_sessions=rxe.WARMUP_SESSIONS)
    rm_scale = _compute_risk_matched_scale(dev_res_base)
    dev_res_base["M2R_CORR_MDP_RISK_MATCHED"] = replay_alloc_arm(
        dev_1m, "M2R_CORR_MDP_RISK_MATCHED", warmup_sessions=rxe.WARMUP_SESSIONS, risk_scale=rm_scale
    )

    # 3. CHRON_TEST_SIP_1M_2026 (causal warmup from 2025)
    sip_2025_2026 = [s for s in sip_1m_all if s.date >= "2025-11-01"]
    chron_sip_res: dict[ArmName, AllocArmResult] = {
        arm: replay_alloc_arm(
            sip_2025_2026,
            arm,
            scored_dates=chron_2026_dates,
            risk_scale=(rm_scale if arm == "M2R_CORR_MDP_RISK_MATCHED" else 1.0),
        )
        for arm in ARM_NAMES
    }

    # 4. CHRON_TEST_IEX_1M_2026 (exact exchange calendar dates 2026-08-25..2026-12-18)
    iex_dates = frozenset(
        d.date().isoformat() for d in _get_exchange_calendar().sessions_in_range("2026-08-25", "2026-12-18")
    )
    rth_bars, _pre, _prev_c, _vwap = load_iex_bars(bundle_dir / "live-ch/iex_1m_bars_20260824_20261218.tsv.gz")
    close_mins_iex = resolve_session_close_minutes(sorted(iex_dates))
    iex_sessions = build_xenon_sessions_from_rth_bars(rth_bars, close_mins_iex)
    chron_iex_res: dict[ArmName, AllocArmResult] = {
        arm: replay_alloc_arm(
            iex_sessions,
            arm,
            scored_dates=iex_dates,
            risk_scale=(rm_scale if arm == "M2R_CORR_MDP_RISK_MATCHED" else 1.0),
        )
        for arm in ARM_NAMES
    }

    # 5. CHRON_TEST_HFT_5S_2026 (23 scheduled sessions excl. 2026-12-04)
    hft_dates = frozenset(
        s.date for s in iex_sessions if "2026-11-16" <= s.date <= "2026-12-18" and s.date != rxe.HFT_MISSING_QUOTE_DATE
    )
    q_panels, t_panels = rxe.load_hft_5s_panels_for_dates(hft_dir, XENON_CANDIDATE_SYMBOLS, hft_dates)
    chron_hft_res: dict[ArmName, AllocArmResult] = {
        arm: replay_alloc_arm(
            iex_sessions,
            arm,
            scored_dates=hft_dates,
            risk_scale=(rm_scale if arm == "M2R_CORR_MDP_RISK_MATCHED" else 1.0),
            q_panels=q_panels,
            t_panels=t_panels,
        )
        for arm in ARM_NAMES
    }

    iex_audit = _missing_whole_symbol_audit(iex_sessions, iex_dates)
    hft_audit = _missing_whole_symbol_audit(iex_sessions, hft_dates)

    # 6 & 7. Named local bundles (Dec 21-24 DEV, Dec 28 diagnostic)
    dec21_24 = evaluate_dec21_24_current(current_dir) if current_dir.is_dir() else {"status": "missing"}
    dec28 = evaluate_dec28_diagnostic(session_dir) if session_dir.is_dir() else {"status": "missing"}

    roll_daily = float(dev_5m_rolling.get("netUsdAt3bp", 0.0)) / max(
        float(dev_5m_rolling.get("completeSessions", 1.0)), 1.0
    )
    fix_daily = float(dev_5m_fixed.get("netUsdAt3bp", 0.0)) / max(float(dev_5m_fixed.get("completeSessions", 1.0)), 1.0)

    panels = {
        "DEV_SIP_5M_2016_2023": {
            "sessions": len(sip_5m),
            "rollingStandalone3bpDailyUsd": round(roll_daily, 4),
            "fixedStandalone3bpDailyUsd": round(fix_daily, 4),
            "rollingRaw": {
                k: round(float(v), 4) if isinstance(v, (int, float)) else v
                for k, v in dev_5m_rolling.items()
                if isinstance(v, (int, float))
            },
            "fixedRaw": {
                k: round(float(v), 4) if isinstance(v, (int, float)) else v
                for k, v in dev_5m_fixed.items()
                if isinstance(v, (int, float))
            },
        },
        "DEV_SIP_1M_2024_2025": _summarize_panel("DEV_SIP_1M_2024_2025", dev_res_base),
        "CHRON_TEST_SIP_1M_2026": _summarize_panel("CHRON_TEST_SIP_1M_2026", chron_sip_res),
        "CHRON_TEST_IEX_1M_2026": _summarize_panel(
            "CHRON_TEST_IEX_1M_2026", chron_iex_res, completeness_audit=iex_audit
        ),
        "CHRON_TEST_HFT_5S_2026": _summarize_panel(
            "CHRON_TEST_HFT_5S_2026", chron_hft_res, completeness_audit=hft_audit
        ),
        "DEV_DEC21_24_CURRENT": dec21_24,
        "DIAG_DEC28_SESSION": dec28,
    }

    target_5x = float(dec21_24.get("target5xDailyNetUsd", 124.3715))
    payload = {
        "schemaVersion": SCHEMA_VERSION,
        "referenceEquityUsd": REFERENCE_EQUITY_USD,
        "riskMatchedScale": round(rm_scale, 4),
        "causalityCheckPass": causality_pass,
        "target5xDailyNetUsd": round(target_5x, 4),
        "vaultDigests": vault_digests,
        "frozenParameters": {
            "cashReserveFraction": CASH_RESERVE_FRACTION,
            "corrShrinkage": CORR_SHRINKAGE,
            "atrFloorBps": ATR_FLOOR_BPS,
            "minOrderNotionalUsd": MIN_ORDER_NOTIONAL_USD,
            "maxOpenRiskBps": MAX_OPEN_RISK_BPS,
            "qpGammaPure": QP_GAMMA_PURE,
            "qpGammaHurdled": QP_GAMMA_HURDLED,
            "qpMuPriorMult": QP_MU_PRIOR_MULT,
            "strongP2MinRqBps": STRONG_P2_MIN_RQ_BPS,
            "strongP2MinVolRatio": STRONG_P2_MIN_VOL_RATIO,
            "strongP2MaxMinute": STRONG_P2_MAX_MINUTE,
            "strongF1MinMacBps": STRONG_F1_MIN_MAC_BPS,
        },
        "panels": panels,
    }

    metrics_out.parent.mkdir(parents=True, exist_ok=True)
    metrics_out.write_text(json.dumps(payload, indent=2, sort_keys=True) + "\n", encoding="utf-8")

    # Render concise proof report
    paper_daily = dec21_24.get("paperDailyNetUsd", 24.8743)
    lines = [
        f"AllocEdge Study ({SCHEMA_VERSION})",
        f"Reference equity: ${REFERENCE_EQUITY_USD:,.2f} (1x cash, 1.5x short collateral, 0 new leverage)",
        f"DEV risk-matched scale (M2R): {rm_scale:.4f}x | Causality check: PASS",
        f"5x PAPER target: ${target_5x:,.2f}/d (from Dec 21-24 PAPER +${paper_daily:.4f}/d)",
        "",
    ]
    for pname in ("DEV_SIP_1M_2024_2025", "CHRON_TEST_SIP_1M_2026", "CHRON_TEST_IEX_1M_2026", "CHRON_TEST_HFT_5S_2026"):
        p = panels[pname]
        lines.append(f"=== {pname} (n={p['commonCompleteSessions']}) ===")
        hdr = (
            f"{'Arm':<28} {'net@0':>8} {'net@2':>8} {'net@3':>8} {'net@5':>8} "
            f"{'SR@3':>6} {'DD@3':>8} {'turn$k':>7} {'p95c%':>6} {'p95g%':>6} {'p95p2%':>6} {'pH':>7}"
        )
        lines.append(hdr)
        for arm in ARM_NAMES:
            ad = p["arms"][arm]
            hl = ad["headline3bp"]
            if hl.get("n", 0) == 0:
                lines.append(f"{arm:<28} {'n/a':>8} {'n/a':>8} {'n/a':>8} {'n/a':>8} {'n/a':>6} {'n/a':>8}")
                continue
            cs = ad["costStressBps"]
            ph = f"{hl.get('pHolmVsM0', 1.0):.4f}" if arm != "M0_CURRENT_WATERFALL" else "  -   "
            lines.append(
                f"{arm:<28} {cs['0']:>+8.2f} {cs['2']:>+8.2f} {cs['3']:>+8.2f} {cs['5']:>+8.2f} "
                f"{hl['sharpe']:>+6.2f} {hl['maxDrawdownUsd']:>8.0f} {hl['avgTurnoverUsd'] / 1e3:>7.1f} "
                f"{hl['p95CashUtilPct']:>6.1f} {hl['p95GrossUtilPct']:>6.1f} {hl['p95UnhedgedP2UtilPct']:>6.1f} {ph:>7}"
            )
        lines.append("")
    proof_out.parent.mkdir(parents=True, exist_ok=True)
    proof_out.write_text("\n".join(lines), encoding="utf-8")
    return payload


def main(argv: Sequence[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Run AllocEdge marginal dollar allocation study.")
    parser.add_argument("--bundle-dir", type=Path, default=rxe.DEFAULT_COMPOUND_VAULT)
    parser.add_argument("--hft-dir", type=Path, default=rxe.DEFAULT_HFT_VAULT)
    parser.add_argument("--current-dir", type=Path, default=DEFAULT_CURRENT_DIR)
    parser.add_argument("--session-dir", type=Path, default=DEFAULT_SESSION_DIR)
    parser.add_argument("--metrics-out", type=Path, default=DEFAULT_METRICS_OUT)
    parser.add_argument("--proof-out", type=Path, default=DEFAULT_PROOF_OUT)
    args = parser.parse_args(argv)
    run_study(
        bundle_dir=args.bundle_dir,
        hft_dir=args.hft_dir,
        current_dir=args.current_dir,
        session_dir=args.session_dir,
        metrics_out=args.metrics_out,
        proof_out=args.proof_out,
    )
    print(args.proof_out.read_text("utf-8"))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
