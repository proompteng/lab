"""Pure-stdlib + NumPy sector-matched 4-feature intraday return forecast parity module.

Mirrors `services/bayn/src/jev/return-forecast-policy.ts` (`bayn.jev-return-forecast-policy.v1`)
without mutating any active Jev protocol identity or reading private data directly.
"""

from __future__ import annotations

from collections.abc import Mapping, Sequence
from dataclasses import dataclass

import numpy as np

from bayn_research.jev.selection_counterfactual import calculate_session_fees_micros

MIN_VOLATILITY_FLOOR = 1e-4
STD_EPSILON = 1e-12

CLUSTERS: dict[str, str] = {
    "AMD": "SEMICONDUCTORS",
    "AVGO": "SEMICONDUCTORS",
    "COHR": "SEMICONDUCTORS",
    "CRDO": "SEMICONDUCTORS",
    "INTC": "SEMICONDUCTORS",
    "LITE": "SEMICONDUCTORS",
    "MRVL": "SEMICONDUCTORS",
    "MU": "SEMICONDUCTORS",
    "NVDA": "SEMICONDUCTORS",
    "SMH": "SEMICONDUCTORS",
    "SNDK": "SEMICONDUCTORS",
    "WDC": "SEMICONDUCTORS",
    "AAPL": "MEGACAP_TECH",
    "AMZN": "MEGACAP_TECH",
    "GOOGL": "MEGACAP_TECH",
    "META": "MEGACAP_TECH",
    "MSFT": "MEGACAP_TECH",
    "NFLX": "MEGACAP_TECH",
    "TSLA": "MEGACAP_TECH",
    "IWM": "BROAD_INDEX",
    "QQQ": "BROAD_INDEX",
    "SPY": "BROAD_INDEX",
}


@dataclass(frozen=True)
class ReturnForecastPolicy:
    schema_version: str = "bayn.jev-return-forecast-policy.v1"
    volatility_lookback_days: int = 10
    multi_day_reversal_end_lag_days: int = 5
    entry_decision_minute: int = 5
    entry_fill_delay_minutes: int = 1
    exit_minutes_before_close: int = 5
    z_score_clip: float = 3.0
    positions_per_cluster_side: int = 1
    active_clusters: tuple[str, ...] = ("SEMICONDUCTORS", "MEGACAP_TECH")
    # Max fundable dollar-neutral gross under 150% short collateral: 4 * 3_333 = 13_332 bps.
    target_gross_weight_bps: int = 13_332
    max_per_position_weight_bps: int = 5_000
    hard_halt_drawdown_bps: int = 180
    participation_cap_bps: int = 2_500
    prior_day_gap_weight: float = 1.0
    prior_day_intraday_weight: float = 1.0
    multi_day_reversal_weight: float = -1.0
    opening_move_weight: float = -1.0

    def __post_init__(self) -> None:
        if not 1 <= self.volatility_lookback_days <= 60:
            raise ValueError("volatility_lookback_days must be in [1, 60]")
        if not 2 <= self.multi_day_reversal_end_lag_days <= 60:
            raise ValueError("multi_day_reversal_end_lag_days must be in [2, 60]")
        if not 1 <= self.entry_decision_minute <= 120:
            raise ValueError("entry_decision_minute must be in [1, 120]")
        if not 1 <= self.entry_fill_delay_minutes <= 30:
            raise ValueError("entry_fill_delay_minutes must be in [1, 30]")
        if not 0 <= self.exit_minutes_before_close <= 60:
            raise ValueError("exit_minutes_before_close must be in [0, 60]")
        if not 0 < self.z_score_clip <= 10:
            raise ValueError("z_score_clip must be in (0, 10]")
        if not 1 <= self.positions_per_cluster_side <= 2:
            raise ValueError("positions_per_cluster_side must be in [1, 2]")
        if not self.active_clusters or len(set(self.active_clusters)) != len(self.active_clusters):
            raise ValueError("active_clusters must be non-empty and unique")
        if not 1 <= self.target_gross_weight_bps <= 20_000:
            raise ValueError("target_gross_weight_bps must be in [1, 20_000]")
        if not 1 <= self.max_per_position_weight_bps <= 10_000:
            raise ValueError("max_per_position_weight_bps must be in [1, 10_000]")
        if not 1 <= self.hard_halt_drawdown_bps <= 10_000:
            raise ValueError("hard_halt_drawdown_bps must be in [1, 10_000]")
        if not 1 <= self.participation_cap_bps <= 10_000:
            raise ValueError("participation_cap_bps must be in [1, 10_000]")
        if self.max_per_position_weight_bps > self.target_gross_weight_bps:
            raise ValueError("max_per_position_weight_bps cannot exceed target_gross_weight_bps")


DEFAULT_SECTOR_MATCHED_POLICY = ReturnForecastPolicy()


@dataclass(frozen=True)
class SelectedLeg:
    symbol: str
    cluster: str
    side: int  # +1 long, -1 short
    weight_bps: int
    score: float


@dataclass(frozen=True)
class DaySimulationResult:
    date: str
    net_pnl: float
    gross_pnl: float
    fees: float
    halted: bool
    legs: tuple[SelectedLeg, ...]
    long_pnl: float
    short_pnl: float
    cluster_pnl: dict[str, float]
    evaluable: bool = True
    unclosed_symbols: tuple[str, ...] = ()


def compute_causal_vol(raw_daily_stds: np.ndarray, day_index: int, lookback_days: int = 10) -> np.ndarray:
    """Compute strictly causal realized volatility for each symbol using sessions strictly `< day_index`."""
    if day_index <= 0:
        return np.full(raw_daily_stds.shape[1], MIN_VOLATILITY_FLOOR, dtype=float)
    start = max(0, day_index - lookback_days)
    window = raw_daily_stds[start:day_index]
    with np.errstate(all="ignore"):
        vol = np.nanmean(window, axis=0)
    vol = np.where(np.isfinite(vol) & (vol > 0.0), vol, MIN_VOLATILITY_FLOOR)
    return np.maximum(vol, MIN_VOLATILITY_FLOOR)


def cross_sectional_zscore(values: np.ndarray, mask: np.ndarray, clip: float = 3.0) -> np.ndarray:
    """Compute population cross-sectional z-score over `mask`, clipped to `[-clip, +clip]`."""
    valid = np.isfinite(values) & mask
    out = np.zeros_like(values, dtype=float)
    if int(valid.sum()) < 3:
        return out
    mu = float(np.mean(values[valid]))
    sd = float(np.std(values[valid])) + STD_EPSILON
    z = (values - mu) / sd
    z = np.clip(z, -clip, clip)
    out[np.isfinite(values)] = z[np.isfinite(values)]
    return out


def score_cluster_day(
    day_index: int,
    symbols: Sequence[str],
    day_open: np.ndarray,
    day_close: np.ndarray,
    intraday_close: np.ndarray,
    raw_daily_stds: np.ndarray,
    policy: ReturnForecastPolicy = DEFAULT_SECTOR_MATCHED_POLICY,
    *,
    decision_minute: int | None = None,
) -> np.ndarray:
    """Compute within-cluster 4-feature composite scores for `day_index` using only causal bars."""
    t = policy.entry_decision_minute if decision_minute is None else decision_minute
    num_syms = len(symbols)
    scores = np.full(num_syms, np.nan, dtype=float)
    rev_lag = policy.multi_day_reversal_end_lag_days
    if day_index < rev_lag + 1:
        return scores

    vol = compute_causal_vol(raw_daily_stds, day_index, policy.volatility_lookback_days)
    d = day_index
    k0 = d - 1 - rev_lag

    with np.errstate(divide="ignore", invalid="ignore"):
        p1_gap = (day_open[d - 1] - day_close[d - 2]) / day_close[d - 2] / vol
        p1_oc = (day_close[d - 1] - day_open[d - 1]) / day_open[d - 1] / vol
        p_rev = (day_close[d - 2] - day_close[k0]) / day_close[k0] / vol
        cur_open = day_open[d]
        cur_close = intraday_close[d, :, t]
        r_open = (cur_close - cur_open) / cur_open / vol

    # Symbols must have finite positive prices across all 4 factors to be eligible.
    eligible = (
        np.isfinite(p1_gap)
        & np.isfinite(p1_oc)
        & np.isfinite(p_rev)
        & np.isfinite(r_open)
        & (day_open[d] > 0)
        & (cur_close > 0)
    )

    for cluster in policy.active_clusters:
        cl_mask = np.array([CLUSTERS.get(sym) == cluster for sym in symbols], dtype=bool) & eligible
        if not np.any(cl_mask):
            continue
        gz = cross_sectional_zscore(p1_gap, cl_mask, policy.z_score_clip)
        oz = cross_sectional_zscore(p1_oc, cl_mask, policy.z_score_clip)
        rz = cross_sectional_zscore(p_rev, cl_mask, policy.z_score_clip)
        opz = cross_sectional_zscore(r_open, cl_mask, policy.z_score_clip)
        comp = (
            policy.prior_day_gap_weight * gz
            + policy.prior_day_intraday_weight * oz
            + policy.multi_day_reversal_weight * rz
            + policy.opening_move_weight * opz
        )
        scores[cl_mask] = comp[cl_mask]
    return scores


def select_cluster_pairs(
    symbols: Sequence[str],
    scores: np.ndarray,
    valid_mask: np.ndarray,
    policy: ReturnForecastPolicy = DEFAULT_SECTOR_MATCHED_POLICY,
) -> tuple[SelectedLeg, ...]:
    """Select `positions_per_cluster_side` LONG and SHORT legs inside each active cluster."""
    pairs: list[tuple[str, str, int, float]] = []
    k = policy.positions_per_cluster_side
    for cluster in policy.active_clusters:
        indices = [
            i
            for i, sym in enumerate(symbols)
            if CLUSTERS.get(sym) == cluster and valid_mask[i] and np.isfinite(scores[i])
        ]
        if len(indices) < 2 * k:
            continue
        by_desc = sorted(indices, key=lambda i: (-float(scores[i]), symbols[i]))
        by_asc = sorted(indices, key=lambda i: (float(scores[i]), symbols[i]))
        longs = by_desc[:k]
        long_set = set(longs)
        shorts = [i for i in by_asc if i not in long_set][:k]
        if len(longs) == k and len(shorts) == k:
            for i in longs:
                pairs.append((symbols[i], cluster, 1, float(scores[i])))
            for i in shorts:
                pairs.append((symbols[i], cluster, -1, float(scores[i])))

    total = len(pairs)
    if total == 0:
        return ()
    weight_bps = min(policy.max_per_position_weight_bps, policy.target_gross_weight_bps // total)
    if weight_bps <= 0:
        return ()
    return tuple(SelectedLeg(symbol=s, cluster=c, side=sd, weight_bps=weight_bps, score=sc) for s, c, sd, sc in pairs)


def compute_alpaca_fees(shares: int, sell_notional: float, *, session_date: str = "2026-12-10") -> float:
    """Effective-dated Alpaca regulatory fee schedule matching `src/strategy/execution-model/fees.ts`."""
    if shares <= 0:
        return 0.0
    result = calculate_session_fees_micros(
        session_date=session_date,
        sell_notional_micros=round(max(0.0, sell_notional) * 1_000_000),
        total_shares_both_sides=2 * shares,
        sell_order_shares=(shares,),
    )
    return result["total_micros"] / 1_000_000.0


def simulate_day(
    *,
    date: str,
    day_index: int,
    equity: float,
    symbols: Sequence[str],
    day_len: int,
    exec_open: np.ndarray,
    exec_close_ff: np.ndarray,
    exec_vol: np.ndarray,
    scores: np.ndarray,
    policy: ReturnForecastPolicy = DEFAULT_SECTOR_MATCHED_POLICY,
    slip_bps: float = 2.0,
    delay_minutes: int | None = None,
    gross_mult_override: float | None = None,
) -> DaySimulationResult:
    """Simulate a single trading session strictly causally with Alpaca fees, participation cap, and daily halt."""
    delay = policy.entry_fill_delay_minutes if delay_minutes is None else delay_minutes
    t_fill = policy.entry_decision_minute + delay
    if day_len <= 0 or t_fill >= day_len:
        return DaySimulationResult(
            date=date,
            net_pnl=0.0,
            gross_pnl=0.0,
            fees=0.0,
            halted=False,
            legs=(),
            long_pnl=0.0,
            short_pnl=0.0,
            cluster_pnl={},
        )
    t_exit = min(day_len - 1, max(t_fill, day_len - policy.exit_minutes_before_close))

    # Select pairs using strictly decision-time eligibility (no peeking at t_fill or t_exit bars).
    decision_eligible = np.isfinite(scores)
    legs = select_cluster_pairs(symbols, scores, decision_eligible, policy)
    if not legs:
        return DaySimulationResult(
            date=date,
            net_pnl=0.0,
            gross_pnl=0.0,
            fees=0.0,
            halted=False,
            legs=(),
            long_pnl=0.0,
            short_pnl=0.0,
            cluster_pnl={},
        )

    sym_to_idx = {s: i for i, s in enumerate(symbols)}
    slip = slip_bps * 1e-4
    scale = (
        (gross_mult_override / (policy.target_gross_weight_bps / 10_000.0)) if gross_mult_override is not None else 1.0
    )
    cap_frac = policy.participation_cap_bps / 10_000.0

    # Fill already-selected legs only if entry bar has executable price & volume (no retrospective replacement),
    # enforcing sequential cash and 150% short-collateral funding matching `portfolio-risk-allocator.ts`.
    ledger_cash = equity
    buying_power = equity
    short_collateral = 0.0
    gross_notional = 0.0
    gross_limit = equity * (policy.target_gross_weight_bps / 10_000.0) * scale
    pos_limit = equity * (policy.max_per_position_weight_bps / 10_000.0)
    sell_notional_micros = 0
    total_shares_both_sides = 0
    sell_order_shares: list[int] = []

    positions: list[tuple[SelectedLeg, int, int, float]] = []
    for leg in legs:
        si = sym_to_idx[leg.symbol]
        raw_o = float(exec_open[day_index, si, t_fill])
        bar_v = float(exec_vol[day_index, si, t_fill])
        if not (np.isfinite(raw_o) and raw_o > 0.0 and np.isfinite(bar_v) and bar_v > 0.0):
            continue
        ent_px = raw_o * (1.0 + slip) if leg.side == 1 else raw_o * (1.0 - slip)
        weight = (leg.weight_bps / 10_000.0) * scale
        available_cash = ledger_cash - short_collateral
        available_funding = min(available_cash, buying_power)
        if available_funding <= 0.0:
            continue
        max_funding_notional = (available_funding / 0.5) if leg.side == -1 else available_funding
        rem_gross = max(0.0, gross_limit - gross_notional)
        target_shares = int(equity * weight / ent_px)
        cap_shares = int(cap_frac * bar_v)
        shares = min(
            target_shares,
            cap_shares,
            int(pos_limit / ent_px),
            int(max_funding_notional / ent_px),
            int(rem_gross / ent_px),
        )
        if shares > 0:
            notional = shares * ent_px
            if leg.side == -1:
                ledger_cash += notional
                short_collateral += 1.5 * notional
                buying_power -= 0.5 * notional
                sell_notional_micros += round(notional * 1_000_000)
                sell_order_shares.append(shares)
            else:
                ledger_cash -= notional
                buying_power -= notional
            total_shares_both_sides += shares
            gross_notional += notional
            positions.append((leg, si, shares, ent_px))

    # Peak-equity drawdown halt matching v52 `observeDrawdown` in `portfolio-risk-allocator.ts`.
    peak_equity = equity
    halted_at: int | None = None
    if positions and policy.hard_halt_drawdown_bps > 0:
        halt_frac = policy.hard_halt_drawdown_bps / 10_000.0
        for t in range(t_fill, t_exit):
            mtm = sum(leg.side * sh * (float(exec_close_ff[day_index, si, t]) - ep) for leg, si, sh, ep in positions)
            cur_equity = equity + mtm
            if cur_equity > peak_equity:
                peak_equity = cur_equity
            if peak_equity - cur_equity >= peak_equity * halt_frac:
                halted_at = min(t + 1, day_len - 1)
                break

    gross_pnl = 0.0
    pos_gross: list[tuple[SelectedLeg, int, float]] = []
    unclosed: list[str] = []

    for leg, si, sh, ep in positions:
        remaining = sh
        leg_gp = 0.0
        filled_exit = 0
        start_k = halted_at if halted_at is not None else t_exit
        for k in range(start_k, day_len):
            cand_px = float(exec_open[day_index, si, k] if halted_at is not None else exec_close_ff[day_index, si, k])
            cand_v = float(exec_vol[day_index, si, k])
            if not (np.isfinite(cand_px) and cand_px > 0.0 and np.isfinite(cand_v) and cand_v > 0.0):
                continue
            bar_cap = int(cap_frac * cand_v)
            fill_sh = min(remaining, bar_cap)
            if fill_sh <= 0:
                continue
            ex_px = cand_px * (1.0 - slip) if leg.side == 1 else cand_px * (1.0 + slip)
            leg_gp += leg.side * fill_sh * (ex_px - ep)
            total_shares_both_sides += fill_sh
            filled_exit += fill_sh
            if leg.side == 1:
                sell_notional_micros += round(fill_sh * ex_px * 1_000_000)
                sell_order_shares.append(fill_sh)
            remaining -= fill_sh
            if remaining == 0:
                break

        if remaining > 0:
            unclosed.append(leg.symbol)
        gross_pnl += leg_gp
        pos_gross.append((leg, sh + filled_exit, leg_gp))

    total_fees = (
        calculate_session_fees_micros(
            session_date=date,
            sell_notional_micros=sell_notional_micros,
            total_shares_both_sides=total_shares_both_sides,
            sell_order_shares=sell_order_shares,
        )["total_micros"]
        / 1_000_000.0
        if total_shares_both_sides > 0
        else 0.0
    )

    long_pnl = 0.0
    short_pnl = 0.0
    cluster_pnl: dict[str, float] = {}
    allocated_fees = 0.0
    for idx, (leg, pos_shares, leg_gp) in enumerate(pos_gross):
        if idx == len(pos_gross) - 1:
            pos_fee = total_fees - allocated_fees
        elif total_shares_both_sides > 0:
            pos_fee = total_fees * (pos_shares / total_shares_both_sides)
        else:
            pos_fee = 0.0
        allocated_fees += pos_fee
        npnl = leg_gp - pos_fee
        if leg.side == 1:
            long_pnl += npnl
        else:
            short_pnl += npnl
        cluster_pnl[leg.cluster] = cluster_pnl.get(leg.cluster, 0.0) + npnl

    return DaySimulationResult(
        date=date,
        net_pnl=gross_pnl - total_fees,
        gross_pnl=gross_pnl,
        fees=total_fees,
        halted=halted_at is not None,
        legs=legs,
        long_pnl=long_pnl,
        short_pnl=short_pnl,
        cluster_pnl=cluster_pnl,
        evaluable=len(unclosed) == 0,
        unclosed_symbols=tuple(unclosed),
    )


def evaluate_panel(
    *,
    dates: Sequence[str],
    symbols: Sequence[str],
    day_lengths: np.ndarray,
    sig_open: np.ndarray,
    sig_close: np.ndarray,
    sig_intraday_close_ff: np.ndarray,
    raw_daily_stds: np.ndarray,
    exec_open: np.ndarray,
    exec_close_ff: np.ndarray,
    exec_vol: np.ndarray,
    opening_equities: Mapping[str, float],
    day_indices: Sequence[int],
    policy: ReturnForecastPolicy = DEFAULT_SECTOR_MATCHED_POLICY,
    slip_bps: float = 2.0,
    delay_minutes: int | None = None,
    gross_mult_override: float | None = None,
    sign_flip: bool = False,
) -> list[DaySimulationResult]:
    """Run chronological day-by-day simulation across `day_indices`."""
    results: list[DaySimulationResult] = []
    for di in day_indices:
        date = dates[di]
        eq = float(opening_equities[date])
        sc = score_cluster_day(di, symbols, sig_open, sig_close, sig_intraday_close_ff, raw_daily_stds, policy)
        if sign_flip:
            sc = -sc
        results.append(
            simulate_day(
                date=date,
                day_index=di,
                equity=eq,
                symbols=symbols,
                day_len=int(day_lengths[di]),
                exec_open=exec_open,
                exec_close_ff=exec_close_ff,
                exec_vol=exec_vol,
                scores=sc,
                policy=policy,
                slip_bps=slip_bps,
                delay_minutes=delay_minutes,
                gross_mult_override=gross_mult_override,
            )
        )
    return results


def within_cluster_permutation_test(
    observed_total: float,
    sym_long_pnl: np.ndarray,
    sym_short_pnl: np.ndarray,
    symbols: Sequence[str],
    day_indices: Sequence[int],
    *,
    draws: int = 5_000,
    seed: int = 12_345,
) -> dict[str, float]:
    """Exact within-cluster random 1L+1S pair permutation test."""
    rng = np.random.default_rng(seed)
    semi = np.array([i for i, s in enumerate(symbols) if CLUSTERS.get(s) == "SEMICONDUCTORS"])
    mega = np.array([i for i, s in enumerate(symbols) if CLUSTERS.get(s) == "MEGACAP_TECH"])
    null_totals = np.zeros(draws, dtype=float)
    for b in range(draws):
        tot = 0.0
        for di in day_indices:
            ps = rng.choice(semi, size=2, replace=False)
            pm = rng.choice(mega, size=2, replace=False)
            tot += (
                float(sym_long_pnl[di, ps[0]])
                + float(sym_short_pnl[di, ps[1]])
                + float(sym_long_pnl[di, pm[0]])
                + float(sym_short_pnl[di, pm[1]])
            )
        null_totals[b] = tot
    return {
        "observed": float(observed_total),
        "null_mean": float(null_totals.mean()),
        "null_std": float(null_totals.std()),
        "p_value": float((null_totals >= observed_total).mean()),
    }


def day_block_bootstrap(daily_pnls: Sequence[float], *, draws: int = 10_000, seed: int = 12_345) -> dict[str, float]:
    """Non-parametric day-block bootstrap of daily mean PnL."""
    arr = np.asarray(daily_pnls, dtype=float)
    if arr.size == 0:
        return {"prob_positive": 0.0, "ci_low": 0.0, "ci_high": 0.0}
    rng = np.random.default_rng(seed)
    means = np.array([float(rng.choice(arr, size=arr.size, replace=True).mean()) for _ in range(draws)])
    return {
        "prob_positive": float((means > 0.0).mean()),
        "ci_low": float(np.percentile(means, 2.5)),
        "ci_high": float(np.percentile(means, 97.5)),
    }
