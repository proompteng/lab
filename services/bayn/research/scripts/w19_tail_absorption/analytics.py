"""Evaluation, paired W10_01_native blend, capacity/impact, SPY beta, and G1-G7 gating for W19-4."""

from __future__ import annotations

import math
from typing import Any

import numpy as np

from .engine import CausalFeatures, ReplayResult, W10Baseline, W14Panel, W16EtfPanel

SESSIONS_PER_YEAR = 252.0
SEC_FEE_BP_SELL = 0.278  # SEC Section 31 (~0.278 bp on sell notional)
FINRA_TAF_BP_SELL = 0.020  # FINRA TAF (~0.02 bp on sell notional)
PRIMARY_BPS = (2.0, 3.0, 5.0)
DIAGNOSTIC_BPS = (0.5, 1.0, 2.0, 3.0, 5.0)


def _window_masks(dates: tuple[str, ...]) -> dict[str, np.ndarray]:
    years = np.array([int(d[:4]) for d in dates], dtype=np.int32)
    return {
        "full_2019_2024": np.ones(len(dates), dtype=bool),
        "sub_2019_2022": years <= 2022,
        "sub_2023_2024": years >= 2023,
    }


def _sharpe(r: np.ndarray) -> float:
    n = len(r)
    if n < 2:
        return 0.0
    std = float(np.std(r, ddof=1))
    if not math.isfinite(std) or std <= 1e-15:
        return 0.0
    return float(math.sqrt(SESSIONS_PER_YEAR) * float(np.mean(r)) / std)


def _sharpe_batch(x: np.ndarray) -> np.ndarray:
    """Vectorized annualized Sharpe along axis=1 for shape (draws, M)."""
    mean = np.mean(x, axis=1)
    std = np.std(x, axis=1, ddof=1)
    with np.errstate(divide="ignore", invalid="ignore"):
        sr = np.where(std > 1e-15, math.sqrt(SESSIONS_PER_YEAR) * mean / std, 0.0)
    return sr


def _max_drawdown(r: np.ndarray) -> float:
    nav = np.concatenate(([1.0], np.cumprod(1.0 + r)))
    peak = np.maximum.accumulate(nav)
    dd = 1.0 - nav / peak
    return float(np.max(dd))


def compute_series_stats(
    net: np.ndarray,
    gross: np.ndarray,
    turnover: np.ndarray,
    dates: tuple[str, ...],
    *,
    mask: np.ndarray | None = None,
) -> dict[str, Any]:
    """Compute exact session-level stats including all flat/zero sessions."""
    if mask is not None:
        r = net[mask]
        g = gross[mask]
        to = turnover[mask]
        d_list = [d for d, keep in zip(dates, mask, strict=True) if keep]
    else:
        r = net
        g = gross
        to = turnover
        d_list = list(dates)

    n = len(r)
    if n == 0:
        raise ValueError("Empty return series")
    nav_end = float(np.prod(1.0 + r))
    cum_net = nav_end - 1.0
    cagr = (nav_end ** (SESSIONS_PER_YEAR / n) - 1.0) if nav_end > 0.0 else -1.0
    mean_d = float(np.mean(r))
    std_d = float(np.std(r, ddof=1)) if n > 1 else 0.0
    sr = _sharpe(r)
    downside = float(np.sqrt(np.mean(np.minimum(r, 0.0) ** 2)))
    sortino = float(math.sqrt(SESSIONS_PER_YEAR) * mean_d / downside) if downside > 1e-15 else None
    mdd = _max_drawdown(r)
    calmar = float(cagr / mdd) if mdd > 1e-15 else None
    worst_idx = int(np.argmin(r))
    worst_day = float(r[worst_idx])
    active_mask = to > 0.0
    active_days = int(active_mask.sum())
    flat_days = n - active_days
    fees = g - r

    return {
        "sessions": n,
        "active_days": active_days,
        "flat_days": flat_days,
        "cum_net": cum_net,
        "cagr": cagr,
        "sharpe": sr,
        "sortino": sortino,
        "calmar": calmar,
        "max_drawdown": mdd,
        "worst_day": worst_day,
        "worst_day_bp": worst_day * 10_000.0,
        "worst_day_date": d_list[worst_idx],
        "mean_daily_bp": mean_d * 10_000.0,
        "ann_vol": std_d * math.sqrt(SESSIONS_PER_YEAR),
        "gross_sum": float(np.sum(g)),
        "fees_sum": float(np.sum(fees)),
        "net_sum": float(np.sum(r)),
        "gross_bp_per_day": float(np.mean(g)) * 10_000.0,
        "fees_bp_per_day": float(np.mean(fees)) * 10_000.0,
        "mean_daily_turnover": float(np.mean(to)),
        "total_turnover": float(np.sum(to)),
        "win_rate_all": float(np.mean(r > 0.0)),
        "win_rate_active": float(np.mean(r[active_mask] > 0.0)) if active_days > 0 else None,
    }


def compute_reg_fees_daily(replay: ReplayResult) -> dict[str, Any]:
    """Compute SEC Section 31 and FINRA TAF regulatory fees on sell legs per day."""
    t_len = len(replay.dates)
    sec_daily = np.zeros(t_len, dtype=np.float64)
    taf_daily = np.zeros(t_len, dtype=np.float64)
    for tr in replay.trades:
        # Sell notional in opening-NAV units: exit leg for LONG (+1), entry leg for SHORT (-1)
        sell_notional = tr.weight * (tr.exit_price_mark / tr.entry_price) if tr.side > 0 else tr.weight
        sec_daily[tr.day] += sell_notional * (SEC_FEE_BP_SELL / 10_000.0)
        taf_daily[tr.day] += sell_notional * (FINRA_TAF_BP_SELL / 10_000.0)
    total_daily = sec_daily + taf_daily
    return {
        "sec_section31_sum": float(sec_daily.sum()),
        "finra_taf_sum": float(taf_daily.sum()),
        "total_reg_fees_sum": float(total_daily.sum()),
        "total_reg_fees_bp_per_day": float(total_daily.mean()) * 10_000.0,
        "daily_total": total_daily,
    }


def summarize_trade_breakdown(replay: ReplayResult, panel: W14Panel) -> dict[str, Any]:
    """Summarize trade counts, long/short split, half-day, sector, and subperiod support."""
    trades = replay.trades
    years = np.array([int(d[:4]) for d in replay.dates], dtype=np.int32)
    n_total = len(trades)
    n_sub1 = sum(1 for tr in trades if years[tr.day] <= 2022)
    n_sub2 = sum(1 for tr in trades if years[tr.day] >= 2023)
    longs = [tr for tr in trades if tr.side > 0]
    shorts = [tr for tr in trades if tr.side < 0]
    half_day_trades = [tr for tr in trades if tr.half_day]

    def _tr_stats(subset: list) -> dict[str, Any]:
        if not subset:
            return {"count": 0, "gross_bp_per_trade": None, "net2_bp_per_trade": None, "win_rate_gross": None}
        # Per-trade return on trade notional (independent of 10% weight scaling, in bp)
        g_bp = np.array([tr.gross_pnl / tr.weight * 10_000.0 for tr in subset], dtype=np.float64)
        to_mult = np.array([tr.turnover / tr.weight for tr in subset], dtype=np.float64)
        n2_bp = g_bp - to_mult * 2.0 / 2.0
        n3_bp = g_bp - to_mult * 3.0 / 2.0
        return {
            "count": len(subset),
            "gross_bp_per_trade": float(np.mean(g_bp)),
            "median_gross_bp_per_trade": float(np.median(g_bp)),
            "net2_bp_per_trade": float(np.mean(n2_bp)),
            "net3_bp_per_trade": float(np.mean(n3_bp)),
            "win_rate_gross": float(np.mean(g_bp > 0.0)),
            "total_gross_nav": float(sum(tr.gross_pnl for tr in subset)),
            "total_turnover_nav": float(sum(tr.turnover for tr in subset)),
        }

    by_sector = {}
    for sec_id, sec_name in enumerate(panel.sector_names):
        by_sector[sec_name] = _tr_stats([tr for tr in trades if tr.sector_idx == sec_id])

    by_year = {}
    for yr in sorted(set(years.tolist())):
        by_year[str(yr)] = _tr_stats([tr for tr in trades if years[tr.day] == yr])

    return {
        "total_rt_trades": n_total,
        "trades_2019_2022": n_sub1,
        "trades_2023_2024": n_sub2,
        "rt_per_year": float(n_total * SESSIONS_PER_YEAR / len(replay.dates)),
        "all_trades": _tr_stats(list(trades)),
        "long_trades": _tr_stats(longs),
        "short_trades": _tr_stats(shorts),
        "half_day_trades": _tr_stats(half_day_trades),
        "by_sector": by_sector,
        "by_year": by_year,
        "constraints": {
            "max_simultaneous_symbols": replay.max_simultaneous_symbols,
            "max_per_sector_simultaneous": replay.max_per_sector_simultaneous,
            "max_single_name_weight": replay.max_single_name_weight,
            "max_gross_exposure": replay.max_gross_exposure,
            "overnight_open_positions": replay.overnight_open_positions,
        },
        "execution_counts": {
            "total_candidates": replay.total_candidates,
            "rejected_capacity": replay.rejected_capacity,
            "rejected_quota": replay.rejected_quota,
            "rejected_already_open": replay.rejected_already_open,
            "unfilled_entries": replay.unfilled_entries,
            "rolled_exits": replay.rolled_exits,
            "unfilled_exit_outages": replay.unfilled_exit_outages,
        },
    }


def summarize_arm_returns(
    replay: ReplayResult,
    panel: W14Panel,
    *,
    bps_grid: tuple[float, ...] = DIAGNOSTIC_BPS,
) -> dict[str, Any]:
    """Full standalone summary for an arm across cost grid and windows (zero days included)."""
    masks = _window_masks(replay.dates)
    reg = compute_reg_fees_daily(replay)
    by_cost: dict[str, dict[str, Any]] = {}
    for bp in bps_grid:
        net = replay.gross - replay.turnover * (bp / 20_000.0)
        key = f"{bp:g}bp"
        by_cost[key] = {
            wname: compute_series_stats(net, replay.gross, replay.turnover, replay.dates, mask=wmask)
            for wname, wmask in masks.items()
            if wmask.any()
        }
        # Year-by-year breakdown at 2bp/3bp/5bp
        if bp in PRIMARY_BPS:
            years = np.array([int(d[:4]) for d in replay.dates], dtype=np.int32)
            by_cost[key]["by_year"] = {
                str(yr): compute_series_stats(net, replay.gross, replay.turnover, replay.dates, mask=(years == yr))
                for yr in sorted(set(years.tolist()))
            }

    return {
        "arm_name": replay.arm_name,
        "entry_lag": replay.entry_lag,
        "by_cost": by_cost,
        "regulatory_fees": {k: v for k, v in reg.items() if k != "daily_total"},
        "trades": summarize_trade_breakdown(replay, panel),
    }


def circular_block_bootstrap_paired(
    blend: np.ndarray,
    base: np.ndarray,
    *,
    block: int = 5,
    draws: int = 5000,
    seed: int = 20261213,
) -> dict[str, float]:
    """Paired 5-day circular moving-block bootstrap comparing blend vs base on identical draws."""
    m = len(base)
    if len(blend) != m or m < 2:
        raise ValueError("Mismatched or too-short series for paired bootstrap")
    rng = np.random.default_rng(seed)
    n_blocks = math.ceil(m / block)
    starts = rng.integers(0, m, size=(draws, n_blocks))
    idx = (starts[..., None] + np.arange(block)[None, None, :]).reshape(draws, -1)[:, :m] % m

    diff = blend - base
    boot_diff_mean = np.mean(diff[idx], axis=1)
    boot_sr_blend = _sharpe_batch(blend[idx])
    boot_sr_base = _sharpe_batch(base[idx])
    boot_delta_sr = boot_sr_blend - boot_sr_base

    # One-sided bootstrap p-value for H0: improvement <= 0
    p_mean_gt0 = float((int(np.sum(boot_diff_mean <= 0.0)) + 1) / (draws + 1))
    p_sr_gt0 = float((int(np.sum(boot_delta_sr <= 0.0)) + 1) / (draws + 1))
    return {
        "draws": draws,
        "block": block,
        "p_value_delta_mean": p_mean_gt0,
        "p_value_delta_sharpe": p_sr_gt0,
        "prob_delta_mean_pos": float(np.mean(boot_diff_mean > 0.0)),
        "prob_delta_sharpe_pos": float(np.mean(boot_delta_sr > 0.0)),
        "delta_mean_bp_ci90": [
            float(np.quantile(boot_diff_mean, 0.05) * 10_000.0),
            float(np.quantile(boot_diff_mean, 0.95) * 10_000.0),
        ],
        "delta_sharpe_ci90": [
            float(np.quantile(boot_delta_sr, 0.05)),
            float(np.quantile(boot_delta_sr, 0.95)),
        ],
    }


def evaluate_paired_blend(
    baseline: W10Baseline,
    cand_gross: np.ndarray,
    cand_turnover: np.ndarray,
    *,
    bps_grid: tuple[float, ...] = PRIMARY_BPS,
    warmup_sessions: int = 60,
    seed: int = 20261213,
    draws: int = 5000,
    block: int = 5,
) -> dict[str, Any]:
    """Evaluate 80% W10_01_native + 20% candidate * k_t (prior 60-session equal-vol cap <= 1).

    First 60 sessions (t=0..59): 100% baseline (blend = baseline).
    For t >= 60:
      k_t = 1.0 if std(cand[t-60:t], ddof=1) <= 1e-12
            else min(1.0, std(base[t-60:t], ddof=1) / std(cand[t-60:t], ddof=1))
      blend[t] = 0.80 * base[t] + 0.20 * k_t * cand[t]
    """
    t_len = len(baseline.dates)
    if len(cand_gross) != t_len or len(cand_turnover) != t_len:
        raise ValueError("Candidate length mismatch vs W10_01_native baseline")

    masks = _window_masks(baseline.dates)
    bp_to_col = {bp: i for i, bp in enumerate(baseline.bps_grid)}
    results: dict[str, Any] = {}

    for bp in bps_grid:
        if bp not in bp_to_col:
            raise ValueError(f"Cost {bp} bp not in W10_01_native grid {baseline.bps_grid}")
        col = bp_to_col[bp]
        base_net = baseline.net_returns[:, col]
        base_gross = baseline.implied_gross
        base_to = baseline.implied_turnover

        cand_net = cand_gross - cand_turnover * (bp / 20_000.0)

        k_series = np.zeros(t_len, dtype=np.float64)
        blend_net = base_net.copy()
        blend_gross = base_gross.copy()
        blend_to = base_to.copy()

        for t in range(warmup_sessions, t_len):
            sb = float(np.std(base_net[t - warmup_sessions : t], ddof=1))
            sc = float(np.std(cand_net[t - warmup_sessions : t], ddof=1))
            kt = 1.0 if sc <= 1e-12 else min(1.0, sb / sc)
            k_series[t] = kt
            blend_net[t] = 0.80 * base_net[t] + 0.20 * kt * cand_net[t]
            blend_gross[t] = 0.80 * base_gross[t] + 0.20 * kt * cand_gross[t]
            blend_to[t] = 0.80 * base_to[t] + 0.20 * kt * cand_turnover[t]

        # Sanity check exact net == gross - fees linearity
        recon_err = float(np.abs(blend_net - (blend_gross - blend_to * (bp / 20_000.0))).max())
        if recon_err > 1e-12:
            raise AssertionError(f"Blend net/gross/fees mismatch: {recon_err}")

        win_out: dict[str, Any] = {}
        for wname, wmask in masks.items():
            if int(wmask.sum()) < 2:
                continue
            b_stats = compute_series_stats(base_net, base_gross, base_to, baseline.dates, mask=wmask)
            m_stats = compute_series_stats(blend_net, blend_gross, blend_to, baseline.dates, mask=wmask)
            boot = circular_block_bootstrap_paired(
                blend_net[wmask], base_net[wmask], block=block, draws=draws, seed=seed
            )
            diff_w = blend_net[wmask] - base_net[wmask]
            # Correlation between candidate and baseline on window (post-warmup where candidate active)
            c_w = cand_net[wmask]
            b_w = base_net[wmask]
            if np.std(c_w, ddof=1) > 1e-15 and np.std(b_w, ddof=1) > 1e-15:
                corr_cb = float(np.corrcoef(c_w, b_w)[0, 1])
            else:
                corr_cb = 0.0

            win_out[wname] = {
                "baseline": b_stats,
                "blend": m_stats,
                "paired_mean_delta_bp_per_day": float(np.mean(diff_w) * 10_000.0),
                "paired_sharpe_delta": float(m_stats["sharpe"] - b_stats["sharpe"]),
                "paired_maxdd_delta": float(m_stats["max_drawdown"] - b_stats["max_drawdown"]),
                "paired_worst_day_delta_bp": float(m_stats["worst_day_bp"] - b_stats["worst_day_bp"]),
                "paired_cum_net_delta": float(m_stats["cum_net"] - b_stats["cum_net"]),
                "cand_base_corr": corr_cb,
                "bootstrap_5d_5000": boot,
            }

        k_active = k_series[warmup_sessions:]
        results[f"{bp:g}bp"] = {
            "windows": win_out,
            "k_scaling_post_warmup": {
                "mean": float(np.mean(k_active)),
                "median": float(np.median(k_active)),
                "min": float(np.min(k_active)),
                "max": float(np.max(k_active)),
                "frac_capped_below_1": float(np.mean(k_active < 1.0 - 1e-12)),
            },
            "linearity_max_err": recon_err,
        }

    return results


def evaluate_paired_vs_placebo(
    cand_gross: np.ndarray,
    cand_turnover: np.ndarray,
    placebo_gross: np.ndarray,
    placebo_turnover: np.ndarray,
    *,
    bps_grid: tuple[float, ...] = PRIMARY_BPS,
    seed: int = 20261213,
    draws: int = 5000,
    block: int = 5,
) -> dict[str, Any]:
    out: dict[str, Any] = {}
    for bp in bps_grid:
        c_net = cand_gross - cand_turnover * (bp / 20_000.0)
        p_net = placebo_gross - placebo_turnover * (bp / 20_000.0)
        boot = circular_block_bootstrap_paired(c_net, p_net, block=block, draws=draws, seed=seed)
        out[f"{bp:g}bp"] = {
            "paired_mean_delta_bp_per_day": float(np.mean(c_net - p_net) * 10_000.0),
            "paired_sharpe_delta": float(_sharpe(c_net) - _sharpe(p_net)),
            "bootstrap_5d_5000": boot,
        }
    return out


def evaluate_capacity(
    replay: ReplayResult,
    panel: W14Panel,
    features: CausalFeatures,
    *,
    navs_usd: tuple[float, ...] = (93_000.0, 1_000_000.0, 10_000_000.0, 100_000_000.0),
    bps_grid: tuple[float, ...] = PRIMARY_BPS,
    y_values: tuple[float, ...] = (0.5, 1.0),
) -> dict[str, Any]:
    """Evaluate ADV/bar-DV clipping, temporary impact (Y=0.5/1.0), whole-share rounding, and reg fees."""
    t_len = len(replay.dates)
    out: dict[str, Any] = {}

    for nav in navs_usd:
        nav_key = f"${int(nav):,}"
        for mode in ("fractional", "whole_share"):
            # Whole-share rounding required at target NAVs ($93k, $1M); also cheap to run for all NAVs
            gross_d = np.zeros(t_len, dtype=np.float64)
            to_d = np.zeros(t_len, dtype=np.float64)
            reg_d = np.zeros(t_len, dtype=np.float64)
            imp_d = {y: np.zeros(t_len, dtype=np.float64) for y in y_values}
            imp_realized_d = {y: np.zeros(t_len, dtype=np.float64) for y in y_values}

            n_clipped = 0
            n_skipped_zero_sh = 0
            total_target_usd = 0.0
            total_actual_usd = 0.0
            max_single_w_actual = 0.0
            adv_util_list: list[float] = []
            bardv_util_list: list[float] = []

            for tr in replay.trades:
                target_usd = tr.weight * nav
                total_target_usd += target_usd

                adv20 = float(features.adv20[tr.day, tr.symbol_idx])
                mb = int(panel.max_bars[tr.day])
                dv_bar_en = float(features.dv20_bar[tr.day, tr.symbol_idx, tr.entry_bar])
                if not (math.isfinite(dv_bar_en) and dv_bar_en > 0.0):
                    dv_bar_en = adv20 / mb
                dv_bar_ex = float(features.dv20_bar[tr.day, tr.symbol_idx, tr.actual_exit_bar])
                if not (math.isfinite(dv_bar_ex) and dv_bar_ex > 0.0):
                    dv_bar_ex = adv20 / mb

                cap_usd = min(0.0025 * adv20, 0.01 * dv_bar_en)
                clipped_usd = min(target_usd, cap_usd)
                if clipped_usd < target_usd - 1e-6:
                    n_clipped += 1

                if mode == "whole_share":
                    # Strictly causal share count using decision_close
                    shares = math.floor(clipped_usd / tr.decision_close)
                    if shares <= 0:
                        n_skipped_zero_sh += 1
                        continue
                    # Enforce single-name weight <= 15% even if entry_price gaps vs decision_close
                    entry_usd = shares * tr.entry_price
                    w_eff = entry_usd / nav
                else:
                    entry_usd = clipped_usd
                    w_eff = entry_usd / nav

                if w_eff > max_single_w_actual:
                    max_single_w_actual = w_eff
                total_actual_usd += entry_usd
                adv_util_list.append(entry_usd / adv20)
                bardv_util_list.append(entry_usd / dv_bar_en)

                scale = w_eff / tr.weight
                gross_d[tr.day] += tr.gross_pnl * scale
                to_d[tr.day] += tr.turnover * scale

                exit_mult = tr.exit_price_mark / tr.entry_price
                sell_notional_nav = w_eff * exit_mult if tr.side > 0 else w_eff
                reg_d[tr.day] += sell_notional_nav * ((SEC_FEE_BP_SELL + FINRA_TAF_BP_SELL) / 10_000.0)

                sigma_b = float(features.sigma_bar_20[tr.day, tr.symbol_idx])
                if not (math.isfinite(sigma_b) and sigma_b >= 0.0):
                    sigma_b = 0.0
                exit_usd = entry_usd * exit_mult

                # Realized bar DV diagnostic (fallback to causal dv_bar)
                real_dv_en = float(features.bar_dv[tr.day, tr.symbol_idx, tr.entry_bar])
                if not (math.isfinite(real_dv_en) and real_dv_en > 0.0):
                    real_dv_en = dv_bar_en
                real_dv_ex = float(features.bar_dv[tr.day, tr.symbol_idx, tr.actual_exit_bar])
                if not (math.isfinite(real_dv_ex) and real_dv_ex > 0.0):
                    real_dv_ex = dv_bar_ex

                for y in y_values:
                    imp_en = y * sigma_b * math.sqrt(entry_usd / dv_bar_en)
                    imp_ex = y * sigma_b * math.sqrt(exit_usd / dv_bar_ex)
                    imp_d[y][tr.day] += w_eff * imp_en + w_eff * exit_mult * imp_ex

                    r_imp_en = y * sigma_b * math.sqrt(entry_usd / real_dv_en)
                    r_imp_ex = y * sigma_b * math.sqrt(exit_usd / real_dv_ex)
                    imp_realized_d[y][tr.day] += w_eff * r_imp_en + w_eff * exit_mult * r_imp_ex

            mode_summary: dict[str, Any] = {
                "trades_clipped_by_adv_or_bardv": n_clipped,
                "trades_skipped_zero_shares": n_skipped_zero_sh,
                "notional_fill_ratio": float(total_actual_usd / total_target_usd) if total_target_usd > 0 else 1.0,
                "max_single_name_weight_actual": max_single_w_actual,
                "max_adv20_pct": float(max(adv_util_list) * 100.0) if adv_util_list else 0.0,
                "p95_bardv20_pct": float(np.quantile(bardv_util_list, 0.95) * 100.0) if bardv_util_list else 0.0,
                "max_bardv20_pct": float(max(bardv_util_list) * 100.0) if bardv_util_list else 0.0,
                "reg_fees_sum": float(reg_d.sum()),
                "impact_cost_sum": {f"Y={y:.1f}": float(imp_d[y].sum()) for y in y_values},
                "impact_cost_realized_dv_sum": {f"Y={y:.1f}": float(imp_realized_d[y].sum()) for y in y_values},
                "all_in": {},
            }

            for bp in bps_grid:
                bp_key = f"{bp:g}bp"
                mode_summary["all_in"][bp_key] = {}
                for y in y_values:
                    net_all = gross_d - to_d * (bp / 20_000.0) - imp_d[y] - reg_d
                    st = compute_series_stats(net_all, gross_d, to_d, replay.dates)
                    mode_summary["all_in"][bp_key][f"Y={y:.1f}"] = {
                        "sharpe": st["sharpe"],
                        "cum_net": st["cum_net"],
                        "max_drawdown": st["max_drawdown"],
                        "worst_day_bp": st["worst_day_bp"],
                        "mean_daily_bp": st["mean_daily_bp"],
                        "impact_bp_per_day": float(imp_d[y].mean() * 10_000.0),
                        "reg_fees_bp_per_day": float(reg_d.mean() * 10_000.0),
                    }
                    # Also check realized-DV impact at Y=0.5 / 1.0
                    net_real = gross_d - to_d * (bp / 20_000.0) - imp_realized_d[y] - reg_d
                    mode_summary["all_in"][bp_key][f"Y={y:.1f}_realized_dv_sharpe"] = _sharpe(net_real)

            out.setdefault(nav_key, {})[mode] = mode_summary

    return out


def evaluate_spy_beta(
    w16: W16EtfPanel,
    arm_daily_gross: dict[str, np.ndarray],
    arm_daily_turnover: dict[str, np.ndarray],
) -> dict[str, Any]:
    """Diagnostic intraday market-beta check against SPY open-to-close return (not traded)."""
    spy_idx = w16.symbols.index("SPY")
    t_len = len(w16.dates)
    spy_ret = np.full(t_len, np.nan, dtype=np.float64)
    for t in range(t_len):
        mb = int(w16.max_bars[t])
        op0 = w16.open[t, 0, spy_idx]
        cl_end = w16.close[t, mb - 1, spy_idx]
        if math.isfinite(op0) and op0 > 0 and math.isfinite(cl_end) and cl_end > 0:
            spy_ret[t] = cl_end / op0 - 1.0

    valid = np.isfinite(spy_ret)
    x = spy_ret[valid]
    var_x = float(np.var(x, ddof=1))

    out: dict[str, Any] = {
        "spy_valid_sessions": int(valid.sum()),
        "spy_mean_bp_per_day": float(np.mean(x) * 10_000.0),
        "spy_ann_vol": float(np.std(x, ddof=1) * math.sqrt(SESSIONS_PER_YEAR)),
        "arms": {},
    }
    for name, gross in arm_daily_gross.items():
        net2 = gross - arm_daily_turnover[name] * (2.0 / 20_000.0)
        arm_rep = {}
        for label, series in (("gross", gross), ("net_2bp", net2)):
            y = series[valid]
            if np.std(y, ddof=1) <= 1e-15 or var_x <= 1e-15:
                arm_rep[label] = {"beta": 0.0, "alpha_bp_per_day": float(np.mean(y) * 10_000.0), "r2": 0.0, "corr": 0.0}
            else:
                cov = float(np.cov(x, y, ddof=1)[0, 1])
                beta = cov / var_x
                alpha = float(np.mean(y) - beta * np.mean(x))
                corr = float(np.corrcoef(x, y)[0, 1])
                arm_rep[label] = {
                    "beta": beta,
                    "alpha_bp_per_day": alpha * 10_000.0,
                    "r2": corr * corr,
                    "corr": corr,
                }
        out["arms"][name] = arm_rep
    return out


def evaluate_rejection_criteria(
    arm_name: str,
    standalone_summary: dict[str, Any],
    delay_summary: dict[str, Any],
    control_summaries: dict[str, dict[str, Any]],
    paired_vs_placebo: dict[str, Any],
    paired_blend_w10: dict[str, Any],
    capacity_summary: dict[str, Any],
    causality_passed: bool,
) -> dict[str, Any]:
    """Evaluate all 7 pre-registered rejection gates G1..G7 strictly without modification."""
    tr = standalone_summary["trades"]
    g1 = tr["total_rt_trades"] >= 100 and tr["trades_2019_2022"] > 0 and tr["trades_2023_2024"] > 0

    s2_full = standalone_summary["by_cost"]["2bp"]["full_2019_2024"]
    s3_full = standalone_summary["by_cost"]["3bp"]["full_2019_2024"]
    s5_full = standalone_summary["by_cost"]["5bp"]["full_2019_2024"]
    g2 = (s2_full["sharpe"] > 0.50) and (s3_full["sharpe"] > 0.25) and (s5_full["cum_net"] > 0.0)

    s2_sub1 = standalone_summary["by_cost"]["2bp"]["sub_2019_2022"]
    s2_sub2 = standalone_summary["by_cost"]["2bp"]["sub_2023_2024"]
    g3 = (s2_sub1["sharpe"] > 0.0) and (s2_sub2["sharpe"] > 0.0)

    d2_full = delay_summary["by_cost"]["2bp"]["full_2019_2024"]
    d3_full = delay_summary["by_cost"]["3bp"]["full_2019_2024"]
    g4 = (d2_full["sharpe"] > 0.0) and (d3_full["sharpe"] > 0.0)

    ctrl_sr2 = {k: v["by_cost"]["2bp"]["full_2019_2024"]["sharpe"] for k, v in control_summaries.items()}
    ctrl_sr3 = {k: v["by_cost"]["3bp"]["full_2019_2024"]["sharpe"] for k, v in control_summaries.items()}
    beats_ctrl_sr2 = all(s2_full["sharpe"] > v for v in ctrl_sr2.values())
    beats_ctrl_sr3 = all(s3_full["sharpe"] > v for v in ctrl_sr3.values())
    placebo_delta2 = paired_vs_placebo["2bp"]["paired_mean_delta_bp_per_day"]
    placebo_delta3 = paired_vs_placebo["3bp"]["paired_mean_delta_bp_per_day"]
    g5 = beats_ctrl_sr2 and beats_ctrl_sr3 and (placebo_delta2 > 0.0) and (placebo_delta3 > 0.0)

    w10_2 = paired_blend_w10["2bp"]["windows"]
    w10_3 = paired_blend_w10["3bp"]["windows"]
    g6 = (
        w10_2["full_2019_2024"]["paired_sharpe_delta"] > 0.0
        and w10_2["full_2019_2024"]["paired_mean_delta_bp_per_day"] > 0.0
        and w10_3["full_2019_2024"]["paired_sharpe_delta"] > 0.0
        and w10_3["full_2019_2024"]["paired_mean_delta_bp_per_day"] > 0.0
        and w10_2["sub_2019_2022"]["paired_sharpe_delta"] >= 0.0
        and w10_2["sub_2023_2024"]["paired_sharpe_delta"] >= 0.0
        and w10_3["sub_2019_2022"]["paired_sharpe_delta"] >= 0.0
        and w10_3["sub_2023_2024"]["paired_sharpe_delta"] >= 0.0
    )

    c = tr["constraints"]
    locked_ok = (
        c["max_simultaneous_symbols"] <= 10
        and c["max_per_sector_simultaneous"] <= 2
        and c["max_single_name_weight"] <= 0.15 + 1e-12
        and c["max_gross_exposure"] <= 1.0 + 1e-12
        and c["overnight_open_positions"] == 0
    )
    cap_93k_sr = capacity_summary["$93,000"]["whole_share"]["all_in"]["2bp"]["Y=0.5"]["sharpe"]
    cap_1m_sr = capacity_summary["$1,000,000"]["whole_share"]["all_in"]["2bp"]["Y=0.5"]["sharpe"]
    g7 = causality_passed and locked_ok and (cap_93k_sr > 0.0) and (cap_1m_sr > 0.0)

    gates = {
        "G1_sparsity_support": {
            "passed": bool(g1),
            "total_rt": tr["total_rt_trades"],
            "sub1": tr["trades_2019_2022"],
            "sub2": tr["trades_2023_2024"],
        },
        "G2_standalone_net_sharpe": {
            "passed": bool(g2),
            "sr_2bp": s2_full["sharpe"],
            "sr_3bp": s3_full["sharpe"],
            "net_5bp": s5_full["cum_net"],
        },
        "G3_subperiod_stability": {
            "passed": bool(g3),
            "sr_2bp_2019_2022": s2_sub1["sharpe"],
            "sr_2bp_2023_2024": s2_sub2["sharpe"],
        },
        "G4_adverse_delay_survival": {
            "passed": bool(g4),
            "delay_sr_2bp": d2_full["sharpe"],
            "delay_sr_3bp": d3_full["sharpe"],
        },
        "G5_beat_all_controls": {
            "passed": bool(g5),
            "arm_sr_2bp": s2_full["sharpe"],
            "arm_sr_3bp": s3_full["sharpe"],
            "ctrl_sr_2bp": ctrl_sr2,
            "ctrl_sr_3bp": ctrl_sr3,
            "paired_mean_delta_vs_placebo_2bp_bp_day": placebo_delta2,
            "paired_mean_delta_vs_placebo_3bp_bp_day": placebo_delta3,
        },
        "G6_paired_blend_w10": {
            "passed": bool(g6),
            "delta_sr_2bp_full": w10_2["full_2019_2024"]["paired_sharpe_delta"],
            "delta_mean_2bp_full_bp": w10_2["full_2019_2024"]["paired_mean_delta_bp_per_day"],
            "delta_sr_3bp_full": w10_3["full_2019_2024"]["paired_sharpe_delta"],
            "delta_mean_3bp_full_bp": w10_3["full_2019_2024"]["paired_mean_delta_bp_per_day"],
            "delta_sr_2bp_sub1": w10_2["sub_2019_2022"]["paired_sharpe_delta"],
            "delta_sr_2bp_sub2": w10_2["sub_2023_2024"]["paired_sharpe_delta"],
            "delta_sr_3bp_sub1": w10_3["sub_2019_2022"]["paired_sharpe_delta"],
            "delta_sr_3bp_sub2": w10_3["sub_2023_2024"]["paired_sharpe_delta"],
        },
        "G7_integrity_and_capacity": {
            "passed": bool(g7),
            "causality_passed": bool(causality_passed),
            "locked_constraints_ok": bool(locked_ok),
            "all_in_sr_2bp_Y05_93k_whole": cap_93k_sr,
            "all_in_sr_2bp_Y05_1m_whole": cap_1m_sr,
        },
    }
    failed = [k for k, v in gates.items() if not v["passed"]]
    return {
        "arm_name": arm_name,
        "all_dev_gates_passed": len(failed) == 0,
        "failed_gates": failed,
        "gates": gates,
        "qualification": "NONE_DEV_ONLY",
    }
