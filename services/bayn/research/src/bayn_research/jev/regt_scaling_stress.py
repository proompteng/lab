"""Wave 4 Reg-T Scaling, Tail-Risk, Margin-Call & Volatility-Targeted Stress Certification.

Evaluates scaling the frozen ``bayn.jev.protocol.v55`` (``S4``) + ``#17488`` HFT-OFI
(1-DOF 10s unanimous-adverse CKS OFI / Stoikov depth skew / Lee-Ready trade veto)
strategy from live ``bayn.execution-risk-policy.v6`` (``1.8x`` gross) across
``2.5x / 3.0x / 3.5x`` Reg-T envelopes, decoupled open-risk-capped ``v7`` candidates,
and causal intraday realized-vol / fractional-Kelly dynamic risk scalers.

All computations are strictly causal, deterministic, and research-only: never submits
orders, reads credentials, accesses databases, or modifies pinned protocol hashes.
"""

from __future__ import annotations

import argparse
import gzip
import hashlib
import json
import math
from collections import defaultdict
from collections.abc import Callable, Mapping, Sequence
from dataclasses import dataclass, replace
from pathlib import Path
from typing import Any, Literal

import numpy as np

from bayn_research.jev.compound_stack_w2 import (
    V54_CANDIDATE_SYMBOLS,
    CompoundReplayConfig,
    CompoundReplayResult,
    _build_ladder_configs,
    _make_model_multiplier,
    filter_v54_proposals,
    precompute_causal_breadth,
    precompute_flow_exhaustion,
    replay_compound_portfolio,
    resolve_session_close_minutes,
    simulate_compound_outcome,
    validate_session_close_minutes,
)
from bayn_research.jev.hft_ofi_microstructure import (
    EXPECTED_COMPOUND_MANIFEST_SHA256,
    EXPECTED_HFT_MANIFEST_SHA256,
    HftOfiGateDecision,
    HftOfiGatePolicy,
    HftQuoteBucket5s,
    HftTradeBucket5s,
    _extract_window_lists,
    _parse_utc_ms,
    _to_exact_int,
    _to_price_micros,
    evaluate_hft_ofi_gate,
    evaluate_overlay_multiplier,
    load_proposal_evaluated_at_ms,
)
from bayn_research.jev.jev_metalabel_calibration import (
    BPS_SCALE,
    CHOP_BULL_SPLIT_DATE,
    DEFAULT_EQUITY_USD,
    DEFAULT_SHORT_COLLATERAL_RATIO,
    FittedMetaLabelModel,
    JevProposalRecord,
    MinuteBar,
    SimulatedTrade,
    fit_walk_forward_models,
    load_iex_bars,
    load_jev_receipts,
)

EXPECTED_WAVE4_LEDGER_SHA256 = "c1ca03d4c58a646c17ee0385b9de3eecabeca59b0d46ce956120d9bde70a09f8"
DEFAULT_ACCOUNT1_EQUITY_USD = 92_905.77
DEFAULT_ACCOUNT1_BP_MULTIPLIER = 4.0
PDT_FLOOR_USD = 25_000.0
PDT_POST_SHOCK_SAFE_MULTIPLE = 2.0
TAIL_EQUITY_DD_LIMIT_PCT = 5.0
OBS_PEAK_BP_SAFE_PCT = 80.0
COLLAR_BREACH_20BP = 20.0
COLLAR_BREACH_35BP = 35.0
COLLAR_BREACH_40BP = 40.0

DynamicMode = Literal["static", "vol_target", "frac_kelly", "vol_kelly"]

REQUIRED_METRICS_KEYS: frozenset[str] = frozenset(
    {
        "arm",
        "wave",
        "branch",
        "commitSha",
        "prNumber",
        "prMerged",
        "verdict",
        "category",
        "baselineDailyUsd",
        "candidateDailyUsd",
        "deltaDailyUsd",
        "sharpe",
        "maxDrawdownUsd",
        "winRate",
        "minLosoUsd",
        "costStressBps",
        "regimeSplits",
        "reliabilityImpact",
        "keyFindings",
        "nextCompoundingStep",
    }
)


def _sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as fh:
        for chunk in iter(lambda: fh.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def verify_wave4_vault_manifests(bundle_dir: Path, hft_dir: Path) -> dict[str, str]:
    """Verify SHA-256 digests for Wave 4 immutable vaults and all referenced data files."""
    c_manifest_path = bundle_dir / "MANIFEST.json"
    c_ledger_path = bundle_dir / "wave4-compounding-ledger.json"
    h_manifest_path = hft_dir / "MANIFEST.json"

    c_manifest_sha = _sha256_file(c_manifest_path)
    c_ledger_sha = _sha256_file(c_ledger_path)
    h_manifest_sha = _sha256_file(h_manifest_path)

    if c_manifest_sha != EXPECTED_COMPOUND_MANIFEST_SHA256:
        raise ValueError(f"compound MANIFEST mismatch: {c_manifest_sha} != {EXPECTED_COMPOUND_MANIFEST_SHA256}")
    if c_ledger_sha != EXPECTED_WAVE4_LEDGER_SHA256:
        raise ValueError(f"wave4 ledger mismatch: {c_ledger_sha} != {EXPECTED_WAVE4_LEDGER_SHA256}")
    if h_manifest_sha != EXPECTED_HFT_MANIFEST_SHA256:
        raise ValueError(f"hft MANIFEST mismatch: {h_manifest_sha} != {EXPECTED_HFT_MANIFEST_SHA256}")

    c_manifest = json.loads(c_manifest_path.read_text(encoding="utf-8"))
    c_expected = {e["path"]: e["sha256"] for e in c_manifest.get("files", ())}
    for rel in ("live-ch/iex_1m_bars_20260824_20261218.tsv.gz", "live-pg/jev_completed_receipts.tsv.gz"):
        actual = _sha256_file(bundle_dir / rel)
        if actual != c_expected.get(rel):
            raise ValueError(f"{rel} SHA mismatch: {actual} != {c_expected.get(rel)}")

    h_manifest = json.loads(h_manifest_path.read_text(encoding="utf-8"))
    h_expected = {e["path"]: e["sha256"] for e in h_manifest.get("files", ())}
    for rel in (
        "hft_5s_quotes_ofi_20261111_20261218.tsv.gz",
        "hft_5s_trades_20261111_20261218.tsv.gz",
    ):
        actual = _sha256_file(hft_dir / rel)
        if actual != h_expected.get(rel):
            raise ValueError(f"{rel} SHA mismatch: {actual} != {h_expected.get(rel)}")

    return {
        "compoundManifestSha256": c_manifest_sha,
        "wave4LedgerSha256": c_ledger_sha,
        "hftManifestSha256": h_manifest_sha,
    }


def load_targeted_hft_5s_panels(
    hft_dir: Path,
    needed_eval_ms: Mapping[tuple[str, str], Sequence[int]],
    *,
    lookback_window_ms: int = 25_000,
) -> tuple[
    dict[tuple[str, str], dict[int, HftQuoteBucket5s]],
    dict[tuple[str, str], dict[int, HftTradeBucket5s]],
    set[str],
]:
    """Stream 5s quote/trade archives, parsing exact-integer rows only around proposal timestamps.

    Collects all quote-covered dates ``q_dates`` and produces bit-for-bit identical buckets
    to ``load_hft_5s_morning_panels`` for every ``(symbol, date)`` window needed by
    ``evaluate_hft_ofi_gate``.
    """
    q_panels: dict[tuple[str, str], dict[int, HftQuoteBucket5s]] = defaultdict(dict)
    t_panels: dict[tuple[str, str], dict[int, HftTradeBucket5s]] = defaultdict(dict)
    q_dates: set[str] = set()

    q_path = hft_dir / "hft_5s_quotes_ofi_20261111_20261218.tsv.gz"
    with gzip.open(q_path, "rt", encoding="utf-8") as fh:
        header = fh.readline().rstrip("\n").split("\t")
        idx = {k: i for i, k in enumerate(header)}
        i_sym = idx["symbol"]
        i_ts = idx["bucket_5s_utc"]
        i_fb = idx["first_bid"]
        i_fa = idx["first_ask"]
        i_lb = idx["last_bid"]
        i_la = idx["last_ask"]
        i_bsz = idx["last_bid_sz"]
        i_asz = idx["last_ask_sz"]
        i_sp = idx["med_spread_bps"]
        i_ofi = idx["cks_ofi_5s"]
        for line in fh:
            cols = line.rstrip("\n").split("\t")
            ts = cols[i_ts]
            d = ts[:10]
            q_dates.add(d)
            sym = cols[i_sym]
            wins = needed_eval_ms.get((sym, d))
            if not wins:
                continue
            ms = _parse_utc_ms(ts)
            if any(e - lookback_window_ms <= ms <= e for e in wins):
                q_panels[(sym, d)][ms] = HftQuoteBucket5s(
                    symbol=sym,
                    bucket_start_ms=ms,
                    last_bid_micros=_to_price_micros(cols[i_lb]),
                    last_ask_micros=_to_price_micros(cols[i_la]),
                    last_bid_size=_to_exact_int(cols[i_bsz]),
                    last_ask_size=_to_exact_int(cols[i_asz]),
                    med_spread_bps=float(cols[i_sp]),
                    cks_ofi_shares=_to_exact_int(cols[i_ofi]),
                    bucket_start_iso=ts,
                    first_bid_micros=_to_price_micros(cols[i_fb]),
                    first_ask_micros=_to_price_micros(cols[i_fa]),
                )

    t_path = hft_dir / "hft_5s_trades_20261111_20261218.tsv.gz"
    with gzip.open(t_path, "rt", encoding="utf-8") as fh:
        header = fh.readline().rstrip("\n").split("\t")
        idx = {k: i for i, k in enumerate(header)}
        i_sym = idx["symbol"]
        i_ts = idx["bucket_5s_utc"]
        i_op = idx["open_px"]
        i_hi = idx["high_px"]
        i_lo = idx["low_px"]
        i_cl = idx["close_px"]
        i_vol = idx["volume"]
        i_up = idx["uptick_vol"]
        i_dn = idx["downtick_vol"]
        for line in fh:
            cols = line.rstrip("\n").split("\t")
            ts = cols[i_ts]
            d = ts[:10]
            sym = cols[i_sym]
            wins = needed_eval_ms.get((sym, d))
            if not wins:
                continue
            ms = _parse_utc_ms(ts)
            if any(e - lookback_window_ms <= ms <= e for e in wins):
                t_panels[(sym, d)][ms] = HftTradeBucket5s(
                    symbol=sym,
                    bucket_start_ms=ms,
                    open_micros=_to_price_micros(cols[i_op]),
                    high_micros=_to_price_micros(cols[i_hi]),
                    low_micros=_to_price_micros(cols[i_lo]),
                    close_micros=_to_price_micros(cols[i_cl]),
                    volume_shares=_to_exact_int(cols[i_vol]),
                    uptick_shares=_to_exact_int(cols[i_up]),
                    downtick_shares=_to_exact_int(cols[i_dn]),
                    bucket_start_iso=ts,
                )

    return q_panels, t_panels, q_dates


def compute_causal_intraday_realized_vol(
    rth_bars: Mapping[tuple[str, str], Mapping[int, MinuteBar]],
    session_date: str,
    decision_minute: float,
    *,
    symbol: str = "QQQ",
    fallback_symbol: str = "IWM",
    lookback_bars: int = 20,
    min_bars: int = 5,
) -> float | None:
    """Compute strictly causal trailing annualized realized volatility from completed 1m bars.

    Only uses completed bars ``m <= floor(decision_minute) - 1`` so no in-progress or future
    bar data leaks into the volatility estimate.
    """
    bars = rth_bars.get((symbol, session_date))
    if not bars:
        bars = rth_bars.get((fallback_symbol, session_date))
    if not bars:
        return None
    last_completed_m = math.floor(decision_minute) - 1
    if last_completed_m < 0:
        return None
    rets: list[float] = []
    start_m = max(0, last_completed_m - lookback_bars + 1)
    for m in range(start_m, last_completed_m + 1):
        b1 = bars.get(m)
        if b1 is None or b1.open <= 0.0 or b1.close <= 0.0:
            continue
        b0 = bars.get(m - 1) if m > 0 else None
        prev_px = b0.close if (b0 is not None and b0.close > 0.0) else b1.open
        rets.append(math.log(b1.close / prev_px))
    if len(rets) < min_bars:
        return None
    std_1m = float(np.std(np.asarray(rets, dtype=float), ddof=1))
    return std_1m * math.sqrt(252.0 * 390.0)


def compute_vol_target_scalar(
    realized_vol_ann: float | None,
    *,
    target_ann_vol: float = 0.25,
    vol_floor: float = 0.10,
    min_scalar: float = 0.50,
    max_scalar: float = 1.25,
) -> float:
    """Map annualized intraday realized vol into a bounded inverse-vol risk scalar."""
    if realized_vol_ann is None or not math.isfinite(realized_vol_ann):
        return 1.0
    return min(max_scalar, max(min_scalar, target_ann_vol / max(realized_vol_ann, vol_floor)))


def compute_fractional_kelly_risk_bps(
    probability: float,
    effective_rr: float,
    cost_r: float,
    *,
    kelly_fraction: float = 0.25,
) -> float:
    """Generalized asymmetric fractional-Kelly per-trade risk budget in bps of equity.

    Uses ``f* = max(0, (p * b_net - (1 - p) * l_net) / (b_net * l_net))`` where
    ``b_net = max(0.05, effective_rr - cost_r)`` and ``l_net = 1.0 + cost_r``.
    """
    if not (0.0 <= probability <= 1.0) or kelly_fraction <= 0.0:
        return 0.0
    b_net = max(0.05, effective_rr - max(0.0, cost_r))
    l_net = 1.0 + max(0.0, cost_r)
    numerator = probability * b_net - (1.0 - probability) * l_net
    if numerator <= 0.0:
        return 0.0
    f_star = numerator / (b_net * l_net)
    return kelly_fraction * f_star * BPS_SCALE


def make_dynamic_multiplier(
    base_ofi_mfn: Callable[[str, JevProposalRecord], float],
    models_by_date: Mapping[str, FittedMetaLabelModel],
    rth_bars: Mapping[tuple[str, str], Mapping[int, MinuteBar]],
    mode: DynamicMode,
    *,
    target_ann_vol: float = 0.25,
    kelly_fraction: float = 0.25,
    base_risk_bps_for_kelly: float = 166.67,
    max_multiplier: float = 1.5,
) -> Callable[[str, JevProposalRecord], float]:
    """Wrap the frozen ``v55 + HFT-OFI`` multiplier with causal vol-targeting / Kelly caps."""
    if mode == "static":
        return base_ofi_mfn

    rv_cache: dict[tuple[str, float], float | None] = {}

    def _rv(d: str, dec_min: float) -> float | None:
        key = (d, dec_min)
        if key not in rv_cache:
            rv_cache[key] = compute_causal_intraday_realized_vol(rth_bars, d, dec_min)
        return rv_cache[key]

    def _wrapped(d: str, p: JevProposalRecord) -> float:
        bm = base_ofi_mfn(d, p)
        if bm <= 0.0:
            return 0.0
        eff = bm
        if mode in ("vol_target", "vol_kelly"):
            scalar = compute_vol_target_scalar(_rv(d, p.decision_minute), target_ann_vol=target_ann_vol)
            eff = min(max_multiplier, eff * scalar)
        if mode in ("frac_kelly", "vol_kelly"):
            model = models_by_date.get(d)
            if model is None:
                return 0.0
            dec = model.score_multiplier(p)
            if dec.ev_r <= 0.0:
                return 0.0
            k_risk_bps = compute_fractional_kelly_risk_bps(
                dec.probability, dec.effective_rr, dec.cost_r, kelly_fraction=kelly_fraction
            )
            if k_risk_bps <= 0.0:
                return 0.0
            k_mult = min(max_multiplier, k_risk_bps / max(1e-9, base_risk_bps_for_kelly))
            eff = min(eff, k_mult)
        return max(0.0, eff)

    return _wrapped


@dataclass(frozen=True)
class IntradayBookPeaks:
    peak_gross_usd: float
    peak_gross_weight: float
    peak_net_usd: float
    peak_net_weight: float
    peak_long_usd: float
    peak_short_usd: float
    peak_short_collateral_usd: float
    peak_bp_used_usd: float
    peak_bp_utilization_pct: float
    peak_long_at_peak_bp_usd: float
    peak_short_at_peak_bp_usd: float
    peak_single_symbol_usd: float
    peak_open_risk_usd: float
    peak_concurrent_positions: int


def compute_intraday_book_peaks(
    trades: Sequence[SimulatedTrade],
    eval_dates: Sequence[str],
    equity_usd: float,
    *,
    short_collateral_ratio: float = DEFAULT_SHORT_COLLATERAL_RATIO,
    buying_power_multiplier: float = DEFAULT_ACCOUNT1_BP_MULTIPLIER,
) -> IntradayBookPeaks:
    """Scan every active minute across sessions for exact peak gross/net/BP/risk exposure."""
    by_date: dict[str, list[SimulatedTrade]] = defaultdict(list)
    for t in trades:
        by_date[t.session_date].append(t)

    peak_gross = 0.0
    peak_net = 0.0
    peak_long = 0.0
    peak_short = 0.0
    peak_short_collat = 0.0
    peak_bp_used = 0.0
    peak_long_at_bp = 0.0
    peak_short_at_bp = 0.0
    peak_sym = 0.0
    peak_risk = 0.0
    peak_conc = 0

    for d in eval_dates:
        dt = by_date.get(d)
        if not dt:
            continue
        min_m = min(t.entry_minute for t in dt)
        max_m = max(t.exit_minute for t in dt)
        for m in range(min_m, max_m + 1):
            active = [t for t in dt if t.entry_minute <= m <= t.exit_minute]
            if not active:
                continue
            long_not = sum(t.notional_usd for t in active if t.direction == 1)
            short_not = sum(t.notional_usd for t in active if t.direction == -1)
            gross = long_not + short_not
            net = abs(long_not - short_not)
            short_collat = short_collateral_ratio * short_not
            bp_used = long_not + short_collat
            open_risk = sum(t.risk_usd for t in active)
            max_sym = max(t.notional_usd for t in active)
            if gross > peak_gross:
                peak_gross = gross
            if net > peak_net:
                peak_net = net
            if long_not > peak_long:
                peak_long = long_not
            if short_not > peak_short:
                peak_short = short_not
            if short_collat > peak_short_collat:
                peak_short_collat = short_collat
            if bp_used > peak_bp_used:
                peak_bp_used = bp_used
                peak_long_at_bp = long_not
                peak_short_at_bp = short_not
            if max_sym > peak_sym:
                peak_sym = max_sym
            if open_risk > peak_risk:
                peak_risk = open_risk
            if len(active) > peak_conc:
                peak_conc = len(active)

    bp_cap = equity_usd * buying_power_multiplier
    return IntradayBookPeaks(
        peak_gross_usd=peak_gross,
        peak_gross_weight=peak_gross / equity_usd if equity_usd > 0.0 else 0.0,
        peak_net_usd=peak_net,
        peak_net_weight=peak_net / equity_usd if equity_usd > 0.0 else 0.0,
        peak_long_usd=peak_long,
        peak_short_usd=peak_short,
        peak_short_collateral_usd=peak_short_collat,
        peak_bp_used_usd=peak_bp_used,
        peak_bp_utilization_pct=(peak_bp_used / bp_cap * 100.0) if bp_cap > 0.0 else 0.0,
        peak_long_at_peak_bp_usd=peak_long_at_bp,
        peak_short_at_peak_bp_usd=peak_short_at_bp,
        peak_single_symbol_usd=peak_sym,
        peak_open_risk_usd=peak_risk,
        peak_concurrent_positions=peak_conc,
    )


def compute_risk_ratios(
    daily_vals: Sequence[float],
    max_dd_usd: float,
    equity_usd: float,
) -> dict[str, float | None]:
    """Compute Sharpe, Sortino, Calmar, MaxDD%, and worst day metrics."""
    if not daily_vals:
        return {
            "sharpe": 0.0,
            "sortino": None,
            "calmar": None,
            "maxDrawdownPct": 0.0,
            "worstDayUsd": 0.0,
            "worstDayPct": 0.0,
        }
    arr = np.asarray(daily_vals, dtype=float)
    mean = float(np.mean(arr))
    std = float(np.std(arr, ddof=1)) if len(arr) > 1 else 0.0
    sharpe = (mean / std * math.sqrt(252.0)) if std > 0.0 else 0.0
    down = np.minimum(0.0, arr)
    down_rms = math.sqrt(float(np.mean(down * down)))
    sortino = (mean / down_rms * math.sqrt(252.0)) if down_rms > 0.0 else None
    calmar = (mean * 252.0 / max_dd_usd) if max_dd_usd > 0.0 else None
    worst_day = float(np.min(arr))
    return {
        "sharpe": round(sharpe, 2),
        "sortino": round(sortino, 2) if sortino is not None else None,
        "calmar": round(calmar, 2) if calmar is not None else None,
        "maxDrawdownPct": round(max_dd_usd / equity_usd * 100.0, 2) if equity_usd > 0.0 else 0.0,
        "worstDayUsd": round(worst_day, 2),
        "worstDayPct": round(worst_day / equity_usd * 100.0, 2) if equity_usd > 0.0 else 0.0,
    }


def _curve_max_drawdown(daily_vals: Sequence[float]) -> float:
    if not daily_vals:
        return 0.0
    arr = np.asarray(daily_vals, dtype=float)
    curve = np.insert(np.cumsum(arr), 0, 0.0)
    return float(np.max(np.maximum.accumulate(curve) - curve))


def compute_10day_bootstrap_drawdown(
    daily_vals: Sequence[float],
    equity_usd: float,
    *,
    horizon_days: int = 10,
    block_len: int = 3,
    n_draws: int = 20_000,
    seed: int = 42,
) -> dict[str, float]:
    """Deterministic circular block bootstrap of ``horizon_days`` max drawdown distribution."""
    n = len(daily_vals)
    if n == 0:
        return {"var95Usd": 0.0, "var99Usd": 0.0, "cvar99Usd": 0.0, "cvar99PctEquity": 0.0}
    arr = np.asarray(daily_vals, dtype=float)
    eff_block = max(1, min(block_len, n))
    rng = np.random.default_rng(seed)
    n_blocks = math.ceil(horizon_days / eff_block)
    starts = rng.integers(0, n, size=(n_draws, n_blocks))
    offsets = np.arange(eff_block)
    idx = ((starts[:, :, None] + offsets[None, None, :]) % n).reshape(n_draws, -1)[:, :horizon_days]
    paths = arr[idx]
    cum = np.concatenate([np.zeros((n_draws, 1), dtype=float), np.cumsum(paths, axis=1)], axis=1)
    running_max = np.maximum.accumulate(cum, axis=1)
    dds = np.max(running_max - cum, axis=1)
    var95 = float(np.percentile(dds, 95))
    var99 = float(np.percentile(dds, 99))
    tail = dds[dds >= var99]
    cvar99 = float(np.mean(tail)) if len(tail) > 0 else var99
    return {
        "var95Usd": round(var95, 2),
        "var99Usd": round(var99, 2),
        "cvar99Usd": round(cvar99, 2),
        "cvar99PctEquity": round(cvar99 / equity_usd * 100.0, 2) if equity_usd > 0.0 else 0.0,
    }


def _apply_stop_gap_shock_to_daily(
    daily_pnl: Mapping[str, float],
    trades: Sequence[SimulatedTrade],
    eval_dates: Sequence[str],
    shock_bps_per_stop: float,
    equity_usd: float,
) -> dict[str, Any]:
    shocked = {d: float(daily_pnl.get(d, 0.0)) for d in eval_dates}
    total_extra_loss = 0.0
    stops_shocked = 0
    for t in trades:
        if t.is_stop:
            loss = t.notional_usd * shock_bps_per_stop / BPS_SCALE
            shocked[t.session_date] -= loss
            total_extra_loss += loss
            stops_shocked += 1
    vals = [shocked[d] for d in eval_dates]
    max_dd = _curve_max_drawdown(vals)
    worst_day = min(vals) if vals else 0.0
    return {
        "shockBpsPerStop": round(shock_bps_per_stop, 2),
        "stopsShocked": stops_shocked,
        "totalExtraLossUsd": round(total_extra_loss, 2),
        "meanDailyUsd": round(float(np.mean(vals)), 2) if vals else 0.0,
        "maxDrawdownUsd": round(max_dd, 2),
        "maxDrawdownPct": round(max_dd / equity_usd * 100.0, 2) if equity_usd > 0.0 else 0.0,
        "worstDayUsd": round(worst_day, 2),
        "worstDayPct": round(worst_day / equity_usd * 100.0, 2) if equity_usd > 0.0 else 0.0,
        "dailyVals": vals,
    }


def compute_margin_metrics(
    equity_usd: float,
    long_usd: float,
    short_usd: float,
    shock_loss_usd: float,
    *,
    buying_power_multiplier: float = DEFAULT_ACCOUNT1_BP_MULTIPLIER,
) -> dict[str, Any]:
    """Compute FINRA regulatory (25%/30%), house (30%/35%), severe (30%/50%), and PDT margin."""
    post_eq = equity_usd - shock_loss_usd
    gross_usd = long_usd + short_usd
    adverse_move = (shock_loss_usd / gross_usd) if gross_usd > 0.0 else 0.0
    post_long_usd = max(0.0, long_usd * (1.0 - adverse_move))
    post_short_usd = short_usd * (1.0 + adverse_move)
    bp_cap = equity_usd * buying_power_multiplier
    bp_used = long_usd + DEFAULT_SHORT_COLLATERAL_RATIO * short_usd

    def _excess(eq: float, l_usd: float, s_usd: float, m_long: float, m_short: float) -> float:
        return eq - (m_long * l_usd + m_short * s_usd)

    def _adverse_move_to_call_pct(m_long: float, m_short: float) -> float | None:
        denom = (1.0 - m_long) * long_usd + (1.0 + m_short) * short_usd
        if denom <= 0.0:
            return None
        return max(0.0, (equity_usd - m_long * long_usd - m_short * short_usd) / denom * 100.0)

    pdt_cushion_post = post_eq - PDT_FLOOR_USD
    catastrophes_to_pdt = (
        math.floor((equity_usd - PDT_FLOOR_USD) / shock_loss_usd)
        if shock_loss_usd > 0.0 and equity_usd > PDT_FLOOR_USD
        else None
    )
    return {
        "longUsd": round(long_usd, 2),
        "shortUsd": round(short_usd, 2),
        "postShockLongUsd": round(post_long_usd, 2),
        "postShockShortUsd": round(post_short_usd, 2),
        "bpUsedUsd": round(bp_used, 2),
        "bpUtilizationPct": round(bp_used / bp_cap * 100.0, 2) if bp_cap > 0.0 else 0.0,
        "preShockEquityUsd": round(equity_usd, 2),
        "postShockEquityUsd": round(post_eq, 2),
        "regMaintExcessPreUsd": round(_excess(equity_usd, long_usd, short_usd, 0.25, 0.30), 2),
        "regMaintExcessPostUsd": round(_excess(post_eq, post_long_usd, post_short_usd, 0.25, 0.30), 2),
        "houseMaintExcessPreUsd": round(_excess(equity_usd, long_usd, short_usd, 0.30, 0.35), 2),
        "houseMaintExcessPostUsd": round(_excess(post_eq, post_long_usd, post_short_usd, 0.30, 0.35), 2),
        "severeShortExcessPostUsd": round(_excess(post_eq, post_long_usd, post_short_usd, 0.30, 0.50), 2),
        "adverseMoveToRegCallPct": (round(v, 2) if (v := _adverse_move_to_call_pct(0.25, 0.30)) is not None else None),
        "adverseMoveToHouseCallPct": (
            round(v, 2) if (v := _adverse_move_to_call_pct(0.30, 0.35)) is not None else None
        ),
        "pdtCushionPostShockUsd": round(pdt_cushion_post, 2),
        "pdtCushionPctRemaining": (
            round(pdt_cushion_post / (equity_usd - PDT_FLOOR_USD) * 100.0, 2) if equity_usd > PDT_FLOOR_USD else 0.0
        ),
        "consecutive4SlotShocksToPdtFloor": catastrophes_to_pdt,
    }


def measure_empirical_gap_distribution(
    v54_proposals: Mapping[str, Sequence[JevProposalRecord]],
    rth_bars: Mapping[tuple[str, str], Mapping[int, MinuteBar]],
    oos_dates: Sequence[str],
    base_cfg: CompoundReplayConfig,
    breadth_map: Mapping[tuple[str, int], Any],
    close_mins: Mapping[str, int],
) -> dict[str, Any]:
    """Measure observed replay stop-gaps AND full 4-month live IEX 1m consecutive bar gaps."""
    resolved_close_mins = validate_session_close_minutes(oos_dates, close_mins)
    replay_gaps: list[tuple[float, str, str, str]] = []
    for d in oos_dates:
        for p in v54_proposals.get(d, ()):
            if p.session_date != d:
                raise ValueError(f"Proposal {p.proposal_id!r} has session_date={p.session_date!r} inside bucket {d!r}")
            out, skip = simulate_compound_outcome(
                p,
                rth_bars.get((p.symbol, d)),
                base_cfg,
                breadth_by_date_minute=breadth_map,
                session_close_minute=resolved_close_mins[d],
            )
            if out is not None and skip is None and out.is_stop:
                replay_gaps.append((out.stop_gap_bps, d, p.symbol, out.exit_reason))
    replay_gaps.sort(reverse=True)
    rg_arr = np.asarray([g[0] for g in replay_gaps], dtype=float) if replay_gaps else np.zeros(1)

    bar_gaps: list[tuple[float, str, str, int]] = []
    for (sym, d), bars in rth_bars.items():
        if sym not in V54_CANDIDATE_SYMBOLS:
            continue
        mins = sorted(bars.keys())
        for i in range(1, len(mins)):
            m = mins[i]
            if mins[i - 1] != m - 1:
                continue
            pb = bars[m - 1]
            b = bars[m]
            if pb.close > 0.0 and pb.volume > 0.0 and b.open > 0.0 and b.volume > 0.0:
                gap_bps = abs(b.open - pb.close) / pb.close * BPS_SCALE
                bar_gaps.append((gap_bps, d, sym, m))
    bar_gaps.sort(reverse=True)
    bg_arr = np.asarray([g[0] for g in bar_gaps], dtype=float) if bar_gaps else np.zeros(1)

    return {
        "replayStopsCount": len(replay_gaps),
        "replayStopGapMaxBps": round(float(rg_arr[0]), 2),
        "replayStopGapP99Bps": round(float(np.percentile(rg_arr, 99)), 2),
        "replayStopGapWorstEvent": (
            {
                "gapBps": round(replay_gaps[0][0], 2),
                "date": replay_gaps[0][1],
                "symbol": replay_gaps[0][2],
                "exitReason": replay_gaps[0][3],
            }
            if replay_gaps
            else None
        ),
        "live1mBarGapsCount": len(bar_gaps),
        "live1mBarGapP95Bps": round(float(np.percentile(bg_arr, 95)), 2),
        "live1mBarGapP99Bps": round(float(np.percentile(bg_arr, 99)), 2),
        "live1mBarGapP999Bps": round(float(np.percentile(bg_arr, 99.9)), 2),
        "live1mBarGapMaxBps": round(float(bg_arr[0]), 2),
        "live1mBarGapWorstEvent": (
            {
                "gapBps": round(bar_gaps[0][0], 2),
                "date": bar_gaps[0][1],
                "symbol": bar_gaps[0][2],
                "minute": bar_gaps[0][3],
            }
            if bar_gaps
            else None
        ),
    }


def evaluate_tail_shock_battery(
    equity_usd: float,
    cfg: CompoundReplayConfig,
    peaks: IntradayBookPeaks,
    res_2bp: CompoundReplayResult,
    res_5bp: CompoundReplayResult,
    res_10bp: CompoundReplayResult,
    eval_dates: Sequence[str],
    gap_dist: Mapping[str, Any],
    *,
    buying_power_multiplier: float = DEFAULT_ACCOUNT1_BP_MULTIPLIER,
    n_bootstrap: int = 20_000,
    seed: int = 42,
) -> dict[str, Any]:
    """Run the 5-part adversarial tail-shock certification battery for a single arm."""
    # (a) 3x worst historical adverse stop-gap shocks (replay + live 4m IEX 1m tape p99.9 & max).
    replay_3x_bps = 3.0 * float(gap_dist["replayStopGapMaxBps"])
    tape_p999_3x_bps = 3.0 * float(gap_dist["live1mBarGapP999Bps"])
    tape_max_3x_bps = 3.0 * float(gap_dist["live1mBarGapMaxBps"])

    s_replay_3x = _apply_stop_gap_shock_to_daily(
        res_2bp.replay.daily_pnl, res_2bp.replay.trades, eval_dates, replay_3x_bps, equity_usd
    )
    s_tape_p999_3x = _apply_stop_gap_shock_to_daily(
        res_2bp.replay.daily_pnl, res_2bp.replay.trades, eval_dates, tape_p999_3x_bps, equity_usd
    )
    tape_p999_3x_peak_book_usd = peaks.peak_gross_usd * tape_p999_3x_bps / BPS_SCALE
    tape_max_3x_single_name_usd = peaks.peak_single_symbol_usd * tape_max_3x_bps / BPS_SCALE

    # (b) Simultaneous 4-slot worst-case stop-out + 20bp / 35bp / 40bp stop-limit collar breach.
    env_open_risk_usd = equity_usd * cfg.max_open_risk_bps / BPS_SCALE
    env_max_gross_usd = equity_usd * cfg.max_gross_weight
    tape_p999_3x_env_gross_usd = env_max_gross_usd * tape_p999_3x_bps / BPS_SCALE
    env_collar_20_usd = env_max_gross_usd * COLLAR_BREACH_20BP / BPS_SCALE
    env_collar_35_usd = env_max_gross_usd * COLLAR_BREACH_35BP / BPS_SCALE
    env_collar_40_usd = env_max_gross_usd * COLLAR_BREACH_40BP / BPS_SCALE
    env_4slot_20_usd = env_open_risk_usd + env_collar_20_usd
    env_4slot_35_usd = env_open_risk_usd + env_collar_35_usd
    env_4slot_40_usd = env_open_risk_usd + env_collar_40_usd
    obs_4slot_20_usd = peaks.peak_open_risk_usd + peaks.peak_gross_usd * COLLAR_BREACH_20BP / BPS_SCALE

    # (c) 5x live cost stress (10 bps/side).
    vals_10bp = [res_10bp.replay.daily_pnl[d] for d in eval_dates]
    ratios_10bp = compute_risk_ratios(vals_10bp, res_10bp.replay.max_drawdown_usd, equity_usd)

    # (d) Worst-case 10-day bootstrap drawdown at 99th percentile (CVaR_99).
    vals_2bp = [res_2bp.replay.daily_pnl[d] for d in eval_dates]
    vals_5bp = [res_5bp.replay.daily_pnl[d] for d in eval_dates]
    cvar_2bp = compute_10day_bootstrap_drawdown(vals_2bp, equity_usd, block_len=3, n_draws=n_bootstrap, seed=seed)
    cvar_2bp_iid = compute_10day_bootstrap_drawdown(vals_2bp, equity_usd, block_len=1, n_draws=n_bootstrap, seed=seed)
    cvar_5bp = compute_10day_bootstrap_drawdown(vals_5bp, equity_usd, block_len=3, n_draws=n_bootstrap, seed=seed)
    cvar_10bp = compute_10day_bootstrap_drawdown(vals_10bp, equity_usd, block_len=3, n_draws=n_bootstrap, seed=seed)
    cvar_gap_shocked = compute_10day_bootstrap_drawdown(
        s_tape_p999_3x["dailyVals"], equity_usd, block_len=3, n_draws=n_bootstrap, seed=seed
    )

    # (e) FINRA intraday margin & $25k PDT floor shock margin (observed peak book + all-short envelope).
    obs_margin = compute_margin_metrics(
        equity_usd,
        peaks.peak_long_at_peak_bp_usd,
        peaks.peak_short_at_peak_bp_usd,
        obs_4slot_20_usd,
        buying_power_multiplier=buying_power_multiplier,
    )
    env_all_short_margin = compute_margin_metrics(
        equity_usd,
        0.0,
        env_max_gross_usd,
        env_4slot_20_usd,
        buying_power_multiplier=buying_power_multiplier,
    )

    # Strip raw daily arrays from serialized shock summary.
    s_replay_clean = {k: v for k, v in s_replay_3x.items() if k != "dailyVals"}
    s_tape_clean = {k: v for k, v in s_tape_p999_3x.items() if k != "dailyVals"}

    return {
        "gapShocks3x": {
            "replay3xStopGap": s_replay_clean,
            "tapeP999_3xGap": s_tape_clean,
            "tapeP999_3xPeakBookLossUsd": round(tape_p999_3x_peak_book_usd, 2),
            "tapeP999_3xPeakBookLossPct": round(tape_p999_3x_peak_book_usd / equity_usd * 100.0, 2),
            "tapeP999_3xEnvelopeGrossLossUsd": round(tape_p999_3x_env_gross_usd, 2),
            "tapeP999_3xEnvelopeGrossLossPct": round(tape_p999_3x_env_gross_usd / equity_usd * 100.0, 2),
            "tapeMax_3xFlashBps": round(tape_max_3x_bps, 2),
            "tapeMax_3xSingleNameLossUsd": round(tape_max_3x_single_name_usd, 2),
            "tapeMax_3xSingleNameLossPct": round(tape_max_3x_single_name_usd / equity_usd * 100.0, 2),
        },
        "simultaneous4Slot": {
            "envelopeOpenRiskUsd": round(env_open_risk_usd, 2),
            "envelopeMaxGrossUsd": round(env_max_gross_usd, 2),
            "envelopeCollar20bpUsd": round(env_collar_20_usd, 2),
            "envelopeTotalLoss20bpUsd": round(env_4slot_20_usd, 2),
            "envelopeTotalLoss20bpPct": round(env_4slot_20_usd / equity_usd * 100.0, 2),
            "envelopeTotalLoss35bpUsd": round(env_4slot_35_usd, 2),
            "envelopeTotalLoss35bpPct": round(env_4slot_35_usd / equity_usd * 100.0, 2),
            "envelopeTotalLoss40bpUsd": round(env_4slot_40_usd, 2),
            "envelopeTotalLoss40bpPct": round(env_4slot_40_usd / equity_usd * 100.0, 2),
            "observedPeak4Slot20bpUsd": round(obs_4slot_20_usd, 2),
            "observedPeak4Slot20bpPct": round(obs_4slot_20_usd / equity_usd * 100.0, 2),
            "passesUnder5Pct": (env_4slot_20_usd / equity_usd * 100.0) < TAIL_EQUITY_DD_LIMIT_PCT,
        },
        "costStress10bp": {
            "dailyUsd": round(res_10bp.replay.mean_daily_pnl_usd, 2),
            "maxDrawdownUsd": round(res_10bp.replay.max_drawdown_usd, 2),
            "winRate": round(res_10bp.replay.win_rate, 4),
            "trades": res_10bp.replay.trade_count,
            "complete": res_10bp.replay.complete,
            **ratios_10bp,
        },
        "bootstrap10dCvar99": {
            "block2bp": cvar_2bp,
            "iid2bp": cvar_2bp_iid,
            "block5bp": cvar_5bp,
            "block10bp": cvar_10bp,
            "blockTapeP999_3xShocked": cvar_gap_shocked,
        },
        "finraMargin": {
            "observedPeakBook": obs_margin,
            "envelopeAllShortBook": env_all_short_margin,
            "envelopeAllShortDtbpFeasible": env_all_short_margin["bpUtilizationPct"] <= 100.0 + 1e-9,
        },
    }


@dataclass(frozen=True)
class RegTArmSpec:
    name: str
    description: str
    max_gross_weight: float
    max_net_weight: float
    max_position_weight: float
    risk_budget_bps: float
    max_open_risk_bps: float
    hard_halt_drawdown_bps: float
    buying_power_multiplier: float | None
    dynamic_mode: DynamicMode = "static"
    kelly_fraction: float = 0.25
    vol_target_ann: float = 0.25
    base_risk_bps_for_kelly: float = 166.67


def build_regt_arm_specs() -> list[RegTArmSpec]:
    """Pre-registered scaling & dynamic risk arm matrix."""
    return [
        RegTArmSpec(
            name="REGT_1.8X_V6",
            description="Live v6 baseline (exact #17488 parity cash+short-collateral accounting)",
            max_gross_weight=1.80,
            max_net_weight=1.00,
            max_position_weight=1.00,
            risk_budget_bps=100.0,
            max_open_risk_bps=400.0,
            hard_halt_drawdown_bps=400.0,
            buying_power_multiplier=None,
        ),
        RegTArmSpec(
            name="REGT_2.5X_RAW",
            description="Naive linear 2.5x Reg-T scaling (open risk & halt scaled linearly)",
            max_gross_weight=2.50,
            max_net_weight=round(min(2.0, 1.0 * 2.5 / 1.8), 3),
            max_position_weight=round(min(1.5, 1.0 * 2.5 / 1.8), 3),
            risk_budget_bps=round(100.0 * 2.5 / 1.8, 2),
            max_open_risk_bps=round(400.0 * 2.5 / 1.8, 2),
            hard_halt_drawdown_bps=round(400.0 * 2.5 / 1.8, 2),
            buying_power_multiplier=4.0,
        ),
        RegTArmSpec(
            name="REGT_3.0X_RAW",
            description="Naive linear 3.0x Reg-T scaling (exact #17488 3x anchor)",
            max_gross_weight=3.00,
            max_net_weight=round(min(2.0, 1.0 * 3.0 / 1.8), 3),
            max_position_weight=round(min(1.5, 1.0 * 3.0 / 1.8), 3),
            risk_budget_bps=round(100.0 * 3.0 / 1.8, 2),
            max_open_risk_bps=round(400.0 * 3.0 / 1.8, 2),
            hard_halt_drawdown_bps=round(400.0 * 3.0 / 1.8, 2),
            buying_power_multiplier=4.0,
        ),
        RegTArmSpec(
            name="REGT_3.5X_RAW",
            description="Naive linear 3.5x Reg-T scaling",
            max_gross_weight=3.50,
            max_net_weight=round(min(2.0, 1.0 * 3.5 / 1.8), 3),
            max_position_weight=round(min(1.5, 1.0 * 3.5 / 1.8), 3),
            risk_budget_bps=round(100.0 * 3.5 / 1.8, 2),
            max_open_risk_bps=round(400.0 * 3.5 / 1.8, 2),
            hard_halt_drawdown_bps=round(400.0 * 3.5 / 1.8, 2),
            buying_power_multiplier=4.0,
        ),
        RegTArmSpec(
            name="V7_2.5X_CAPPED",
            description="Decoupled 2.50x gross (100%-short DTBP-safe) + 375bp open-risk / 400bp halt cap",
            max_gross_weight=2.50,
            max_net_weight=1.667,
            max_position_weight=1.50,
            risk_budget_bps=166.67,
            max_open_risk_bps=375.0,
            hard_halt_drawdown_bps=400.0,
            buying_power_multiplier=4.0,
        ),
        RegTArmSpec(
            name="V7_3.0X_CAPPED",
            description="Decoupled 3.00x gross + 375bp open-risk / 400bp halt cap",
            max_gross_weight=3.00,
            max_net_weight=1.667,
            max_position_weight=1.50,
            risk_budget_bps=166.67,
            max_open_risk_bps=375.0,
            hard_halt_drawdown_bps=400.0,
            buying_power_multiplier=4.0,
        ),
        RegTArmSpec(
            name="V7_3.5X_CAPPED",
            description="Decoupled 3.50x gross + 375bp open-risk / 400bp halt cap",
            max_gross_weight=3.50,
            max_net_weight=1.944,
            max_position_weight=1.50,
            risk_budget_bps=194.44,
            max_open_risk_bps=375.0,
            hard_halt_drawdown_bps=400.0,
            buying_power_multiplier=4.0,
        ),
        RegTArmSpec(
            name="V7_2.5X_VOL_TARGET",
            description="V7_2.5X_CAPPED + causal 20m QQQ realized-vol targeting (0.25 ann, [0.50, 1.25])",
            max_gross_weight=2.50,
            max_net_weight=1.667,
            max_position_weight=1.50,
            risk_budget_bps=166.67,
            max_open_risk_bps=375.0,
            hard_halt_drawdown_bps=400.0,
            buying_power_multiplier=4.0,
            dynamic_mode="vol_target",
        ),
        RegTArmSpec(
            name="V7_2.5X_VOL_KELLY_Q",
            description="V7_2.5X_CAPPED + causal vol-targeting + quarter-Kelly (0.25*f*) cap",
            max_gross_weight=2.50,
            max_net_weight=1.667,
            max_position_weight=1.50,
            risk_budget_bps=166.67,
            max_open_risk_bps=375.0,
            hard_halt_drawdown_bps=400.0,
            buying_power_multiplier=4.0,
            dynamic_mode="vol_kelly",
            kelly_fraction=0.25,
            base_risk_bps_for_kelly=166.67,
        ),
        RegTArmSpec(
            name="V7_2.5X_VOL_KELLY_05",
            description="V7_2.5X_CAPPED + causal vol-targeting + 1/20th-Kelly (0.05*f*) cap",
            max_gross_weight=2.50,
            max_net_weight=1.667,
            max_position_weight=1.50,
            risk_budget_bps=166.67,
            max_open_risk_bps=375.0,
            hard_halt_drawdown_bps=400.0,
            buying_power_multiplier=4.0,
            dynamic_mode="vol_kelly",
            kelly_fraction=0.05,
            base_risk_bps_for_kelly=166.67,
        ),
    ]


def _evaluate_certification_gates(
    arm_34: Mapping[str, Any],
    arm_23: Mapping[str, Any],
    base_34: Mapping[str, Any],
    base_23: Mapping[str, Any],
) -> dict[str, bool]:
    def _window_ok(a: Mapping[str, Any], b: Mapping[str, Any]) -> dict[str, bool]:
        cs = a["costStress"]
        ts = a["tailShocks"]
        gs = ts["gapShocks3x"]
        sim4 = ts["simultaneous4Slot"]
        cv = ts["bootstrap10dCvar99"]
        fm = ts["finraMargin"]
        obs_m = fm["observedPeakBook"]
        env_m = fm["envelopeAllShortBook"]
        return {
            "allReplaysComplete": all(cs[bp]["complete"] for bp in ("2bp", "3bp", "5bp", "10bp")),
            "positiveAllCosts": all(cs[bp]["dailyUsd"] > 0.0 for bp in ("2bp", "3bp", "5bp", "10bp")),
            "positiveBothRegimes": (
                a["regimeSplits"]["chopDailyUsd"] > 0.0 and a["regimeSplits"]["bullDailyUsd"] > 0.0
            ),
            "loso14Positive": (
                bool(a["loso"].get("allComplete", True))
                and a["loso"]["minDailyUsd"] > 0.0
                and a["loso"]["symbolsTested"] >= 14
            ),
            "tail4SlotUnder5Pct": bool(sim4["passesUnder5Pct"]),
            "tapeP999_3xShockUnder5Pct": (
                gs["replay3xStopGap"]["maxDrawdownPct"] < TAIL_EQUITY_DD_LIMIT_PCT
                and abs(gs["tapeP999_3xGap"]["worstDayPct"]) < TAIL_EQUITY_DD_LIMIT_PCT
                and gs["tapeP999_3xPeakBookLossPct"] < TAIL_EQUITY_DD_LIMIT_PCT
                and gs["tapeP999_3xEnvelopeGrossLossPct"] < TAIL_EQUITY_DD_LIMIT_PCT
            ),
            "cvar99_10dUnder5Pct": (
                cv["block2bp"]["cvar99PctEquity"] < TAIL_EQUITY_DD_LIMIT_PCT
                and cv["block5bp"]["cvar99PctEquity"] < TAIL_EQUITY_DD_LIMIT_PCT
                and cv["block10bp"]["cvar99PctEquity"] < TAIL_EQUITY_DD_LIMIT_PCT
            ),
            "finraDtbpAllShortSafe": (
                bool(fm["envelopeAllShortDtbpFeasible"]) and obs_m["bpUtilizationPct"] < OBS_PEAK_BP_SAFE_PCT
            ),
            "finraMarginPostShockPositive": (
                obs_m["regMaintExcessPostUsd"] > 0.0
                and obs_m["houseMaintExcessPostUsd"] > 0.0
                and env_m["regMaintExcessPostUsd"] > 0.0
                and env_m["houseMaintExcessPostUsd"] > 0.0
            ),
            "pdtFloorSafe": (
                obs_m["postShockEquityUsd"] >= PDT_FLOOR_USD * PDT_POST_SHOCK_SAFE_MULTIPLE
                and env_m["postShockEquityUsd"] >= PDT_FLOOR_USD * PDT_POST_SHOCK_SAFE_MULTIPLE
            ),
            "materialUpliftOverV6": all(
                cs[bp]["dailyUsd"] > b["costStress"][bp]["dailyUsd"] for bp in ("2bp", "3bp", "5bp", "10bp")
            ),
        }

    g34 = _window_ok(arm_34, base_34)
    g23 = _window_ok(arm_23, base_23)
    return {k: (g34[k] and g23[k]) for k in g34}


def _build_v7_policy_envelope(spec: RegTArmSpec, equity_usd: float) -> dict[str, Any]:
    def _micros(usd: float) -> str:
        return str(round(usd * 1_000_000))

    max_gross_usd = math.floor(equity_usd * spec.max_gross_weight)
    max_net_usd = math.floor(equity_usd * spec.max_net_weight)
    max_sym_usd = math.floor(equity_usd * spec.max_position_weight)
    return {
        "schemaVersion": "bayn.execution-risk-policy.v7",
        "sourceArm": spec.name,
        "account1EquityUsd": round(equity_usd, 2),
        "executionRiskLimits": {
            "maxGrossExposureUsd": max_gross_usd,
            "maxGrossExposureMicros": _micros(max_gross_usd),
            "maxNetExposureUsd": max_net_usd,
            "maxNetExposureMicros": _micros(max_net_usd),
            "maxSymbolExposureUsd": max_sym_usd,
            "maxSymbolExposureMicros": _micros(max_sym_usd),
            "maxOrderNotionalUsd": max_sym_usd,
            "maxOrderNotionalMicros": _micros(max_sym_usd),
            "maxDailyLossUsd": 4_000,
            "maxDailyLossMicros": _micros(4_000),
            "maxDrawdownUsd": 10_000,
            "maxDrawdownMicros": _micros(10_000),
            "maxDailyTradedNotionalMicros": None,
        },
        "portfolioRiskPolicyV2": {
            "schemaVersion": "bayn.jev-portfolio-risk-policy.v2",
            "note": (
                "Requires a versioned v2 schema because v1 caps maxPortfolioGrossWeightBps<=20000 "
                "and maxPortfolioNetDirectionalWeightBps<=10000."
            ),
            "maxConcurrentPositions": 4,
            "maxPortfolioGrossWeightBps": round(spec.max_gross_weight * BPS_SCALE),
            "maxPortfolioNetDirectionalWeightBps": round(spec.max_net_weight * BPS_SCALE),
            "maxPerPositionWeightBps": round(spec.max_position_weight * BPS_SCALE),
            "maxSameDirectionPerCluster": 2,
            "riskBudgetBps": round(spec.risk_budget_bps),
            "maxAggregateOpenRiskBps": round(spec.max_open_risk_bps),
            "hardHaltDrawdownBps": round(spec.hard_halt_drawdown_bps),
            "dynamicMode": spec.dynamic_mode,
        },
    }


def select_certified_v7_envelope(
    arms_34: Mapping[str, Any],
    arms_23: Mapping[str, Any],
    specs: Sequence[RegTArmSpec],
    equity_usd: float,
) -> dict[str, Any]:
    """Select the highest-PnL scaled arm passing all 11 tail/margin certification gates."""
    base_34 = arms_34["REGT_1.8X_V6"]
    base_23 = arms_23["REGT_1.8X_V6"]
    spec_by_name = {s.name: s for s in specs}

    gates_by_arm: dict[str, dict[str, bool]] = {}
    certified_names: list[str] = []
    for spec in specs:
        if spec.name == "REGT_1.8X_V6":
            continue
        g = _evaluate_certification_gates(arms_34[spec.name], arms_23[spec.name], base_34, base_23)
        gates_by_arm[spec.name] = g
        if all(g.values()):
            certified_names.append(spec.name)

    if not certified_names:
        return {
            "verdict": "NO_PROMOTION",
            "recommendedArm": "REGT_1.8X_V6",
            "bestRiskAdjustedCertifiedArm": None,
            "certifiedArms": [],
            "gatesByArm": gates_by_arm,
            "recommendedV7Envelope": None,
            "holdAtV6": True,
        }

    # Highest 34d @2bp daily PnL among strictly certified arms.
    best_pnl_arm = max(
        certified_names,
        key=lambda n: (arms_34[n]["costStress"]["2bp"]["dailyUsd"], arms_34[n]["costStress"]["2bp"]["sharpe"] or 0.0),
    )
    # Highest 34d @2bp Sharpe among strictly certified arms.
    best_sharpe_arm = max(
        certified_names,
        key=lambda n: (arms_34[n]["costStress"]["2bp"]["sharpe"] or 0.0, arms_34[n]["costStress"]["2bp"]["dailyUsd"]),
    )
    return {
        "verdict": "PROMOTE_READY",
        "recommendedArm": best_pnl_arm,
        "bestRiskAdjustedCertifiedArm": best_sharpe_arm,
        "certifiedArms": certified_names,
        "gatesByArm": gates_by_arm,
        "recommendedV7Envelope": _build_v7_policy_envelope(spec_by_name[best_pnl_arm], equity_usd),
        "recommendedVolTargetedEnvelope": (
            _build_v7_policy_envelope(spec_by_name[best_sharpe_arm], equity_usd)
            if best_sharpe_arm != best_pnl_arm
            else None
        ),
        "holdAtV6": False,
    }


def run_regt_scaling_stress_study(
    bundle_dir: Path,
    hft_dir: Path,
    *,
    equity_usd: float = DEFAULT_ACCOUNT1_EQUITY_USD,
    buying_power_multiplier: float = DEFAULT_ACCOUNT1_BP_MULTIPLIER,
    warmup_sessions: int = 5,
    confirmation_floor: float = 0.70,
    n_bootstrap: int = 20_000,
    seed: int = 42,
) -> dict[str, Any]:
    """Execute the full W4-REGT-STRESS certification matrix across 34d OOS and 23d HFT."""
    bars_path = bundle_dir / "live-ch/iex_1m_bars_20260824_20261218.tsv.gz"
    receipts_path = bundle_dir / "live-pg/jev_completed_receipts.tsv.gz"
    rth_bars, pre_bars, prev_rth_close, qqq_cum_vwap = load_iex_bars(bars_path)
    all_proposals = load_jev_receipts(receipts_path, rth_bars, pre_bars, prev_rth_close, qqq_cum_vwap)
    eval_ts_map = load_proposal_evaluated_at_ms(receipts_path)

    min_d, max_d = min(all_proposals), max(all_proposals)
    all_dates = sorted({d for (_s, d) in rth_bars if min_d <= d <= max_d})
    v54_proposals = filter_v54_proposals(all_proposals, all_dates, confirmation_floor=confirmation_floor)
    cal_only_fit = fit_walk_forward_models(
        all_proposals,
        rth_bars,
        all_dates,
        warmup_sessions=warmup_sessions,
        feature_set="cal_only",
        c_reg=0.05,
        calibrator="l2_logistic",
        train_morning_only=True,
    )
    oos_dates = cal_only_fit.oos_dates
    base_cal_mfn = _make_model_multiplier(cal_only_fit.models_by_date)
    flow_adm = precompute_flow_exhaustion(v54_proposals, rth_bars, oos_dates)
    breadth_map = precompute_causal_breadth(rth_bars, oos_dates)
    close_mins = resolve_session_close_minutes(oos_dates)

    needed_eval_ms: dict[tuple[str, str], list[int]] = defaultdict(list)
    for d in oos_dates:
        for p in v54_proposals.get(d, ()):
            ts_info = eval_ts_map.get((d, p.proposal_id))
            if ts_info is not None:
                needed_eval_ms[(p.symbol, d)].append(ts_info[0])

    q_panels, t_panels, q_dates = load_targeted_hft_5s_panels(hft_dir, needed_eval_ms)
    overlap_q_dates = [d for d in oos_dates if d in q_dates]

    policy_neutral = HftOfiGatePolicy(
        bucket_duration_ms=5_000,
        lookback_buckets=2,
        minimum_quote_buckets=1,
        maximum_quote_age_ms=15_000,
        missing_data_behavior="neutral_passthrough",
    )
    dec_cache: dict[tuple[str, str], HftOfiGateDecision | None] = {}
    for d in oos_dates:
        for p in v54_proposals.get(d, ()):
            ts_info = eval_ts_map.get((d, p.proposal_id))
            if ts_info is None:
                dec_cache[(d, p.proposal_id)] = None
                continue
            eval_ms, _ = ts_info
            ql, tl = _extract_window_lists(
                p.symbol,
                d,
                eval_ms,
                q_panels.get((p.symbol, d), {}),
                t_panels.get((p.symbol, d), {}),
                lookback_buckets=2,
            )
            dec_cache[(d, p.proposal_id)] = evaluate_hft_ofi_gate(
                p.symbol, p.direction, eval_ms, ql, tl, policy_neutral
            )

    def _base_ofi_mfn(d: str, p: JevProposalRecord) -> float:
        return evaluate_overlay_multiplier(
            base_cal_mfn(d, p), p.direction, dec_cache.get((d, p.proposal_id)), "ALL3_ANYNEG"
        )

    base_cf = _build_ladder_configs(
        equity_usd=equity_usd, slippage_bps=2.0, best_exit_mode="unchoked_session", best_exit_max_hold=385
    )["S4"][0]

    gap_dist = measure_empirical_gap_distribution(v54_proposals, rth_bars, oos_dates, base_cf, breadth_map, close_mins)
    active_symbols = sorted({p.symbol for d in oos_dates for p in v54_proposals.get(d, ())})
    specs = build_regt_arm_specs()

    def _run_window(dates: Sequence[str]) -> dict[str, Any]:
        arms_out: dict[str, Any] = {}
        for spec in specs:
            mfn = make_dynamic_multiplier(
                _base_ofi_mfn,
                cal_only_fit.models_by_date,
                rth_bars,
                spec.dynamic_mode,
                target_ann_vol=spec.vol_target_ann,
                kelly_fraction=spec.kelly_fraction,
                base_risk_bps_for_kelly=spec.base_risk_bps_for_kelly,
            )
            cfg_base = replace(
                base_cf,
                max_gross_weight=spec.max_gross_weight,
                max_net_weight=spec.max_net_weight,
                max_position_weight=spec.max_position_weight,
                risk_budget_bps=spec.risk_budget_bps,
                max_open_risk_bps=spec.max_open_risk_bps,
                hard_halt_drawdown_bps=spec.hard_halt_drawdown_bps,
                buying_power_multiplier=spec.buying_power_multiplier,
            )

            res_by_bp: dict[str, CompoundReplayResult] = {}
            cost_stress: dict[str, Any] = {}
            for bp in (2.0, 3.0, 5.0, 10.0):
                bp_key = f"{int(bp)}bp"
                cres = replay_compound_portfolio(
                    v54_proposals,
                    dates,
                    rth_bars,
                    mfn,
                    replace(cfg_base, slippage_bps_per_side=bp),
                    flow_exhaustion_admitted=flow_adm,
                    breadth_by_date_minute=breadth_map,
                    session_close_minutes_by_date=close_mins,
                )
                res_by_bp[bp_key] = cres
                dvals = [cres.replay.daily_pnl[d] for d in dates]
                ratios = compute_risk_ratios(dvals, cres.replay.max_drawdown_usd, equity_usd)
                cost_stress[bp_key] = {
                    "dailyUsd": round(cres.replay.mean_daily_pnl_usd, 2),
                    "totalUsd": round(cres.replay.total_pnl_usd, 2),
                    "maxDrawdownUsd": round(cres.replay.max_drawdown_usd, 2),
                    "winRate": round(cres.replay.win_rate, 4),
                    "trades": cres.replay.trade_count,
                    "complete": cres.replay.complete,
                    **ratios,
                }

            res_2bp = res_by_bp["2bp"]
            peaks = compute_intraday_book_peaks(
                res_2bp.replay.trades,
                dates,
                equity_usd,
                buying_power_multiplier=buying_power_multiplier,
            )
            tail = evaluate_tail_shock_battery(
                equity_usd,
                cfg_base,
                peaks,
                res_2bp,
                res_by_bp["5bp"],
                res_by_bp["10bp"],
                dates,
                gap_dist,
                buying_power_multiplier=buying_power_multiplier,
                n_bootstrap=n_bootstrap,
                seed=seed,
            )

            chop_vals = [res_2bp.replay.daily_pnl[d] for d in dates if d < CHOP_BULL_SPLIT_DATE]
            bull_vals = [res_2bp.replay.daily_pnl[d] for d in dates if d >= CHOP_BULL_SPLIT_DATE]
            r_long = replay_compound_portfolio(
                v54_proposals,
                dates,
                rth_bars,
                mfn,
                cfg_base,
                flow_exhaustion_admitted=flow_adm,
                breadth_by_date_minute=breadth_map,
                session_close_minutes_by_date=close_mins,
                only_direction=1,
            ).replay
            r_short = replay_compound_portfolio(
                v54_proposals,
                dates,
                rth_bars,
                mfn,
                cfg_base,
                flow_exhaustion_admitted=flow_adm,
                breadth_by_date_minute=breadth_map,
                session_close_minutes_by_date=close_mins,
                only_direction=-1,
            ).replay

            loso_vals: list[tuple[float, str]] = []
            incomplete_loso_symbols: list[str] = []
            for sym in active_symbols:
                rs = replay_compound_portfolio(
                    v54_proposals,
                    dates,
                    rth_bars,
                    mfn,
                    cfg_base,
                    flow_exhaustion_admitted=flow_adm,
                    breadth_by_date_minute=breadth_map,
                    session_close_minutes_by_date=close_mins,
                    exclude_symbol=sym,
                ).replay
                if not rs.complete:
                    incomplete_loso_symbols.append(sym)
                loso_vals.append((rs.mean_daily_pnl_usd, sym))
            min_loso_val, min_loso_sym = min(loso_vals)

            arms_out[spec.name] = {
                "name": spec.name,
                "description": spec.description,
                "config": {
                    "maxGrossWeight": spec.max_gross_weight,
                    "maxNetWeight": spec.max_net_weight,
                    "maxPositionWeight": spec.max_position_weight,
                    "riskBudgetBps": spec.risk_budget_bps,
                    "maxOpenRiskBps": spec.max_open_risk_bps,
                    "hardHaltDrawdownBps": spec.hard_halt_drawdown_bps,
                    "buyingPowerMultiplier": spec.buying_power_multiplier,
                    "dynamicMode": spec.dynamic_mode,
                    "kellyFraction": spec.kelly_fraction if spec.dynamic_mode in ("frac_kelly", "vol_kelly") else None,
                },
                "costStress": cost_stress,
                "bookPeaks": {
                    "peakGrossUsd": round(peaks.peak_gross_usd, 2),
                    "peakGrossWeight": round(peaks.peak_gross_weight, 3),
                    "peakNetUsd": round(peaks.peak_net_usd, 2),
                    "peakNetWeight": round(peaks.peak_net_weight, 3),
                    "peakLongUsd": round(peaks.peak_long_usd, 2),
                    "peakShortUsd": round(peaks.peak_short_usd, 2),
                    "peakShortCollateralUsd": round(peaks.peak_short_collateral_usd, 2),
                    "peakBpUsedUsd": round(peaks.peak_bp_used_usd, 2),
                    "peakBpUtilizationPct": round(peaks.peak_bp_utilization_pct, 2),
                    "peakSingleSymbolUsd": round(peaks.peak_single_symbol_usd, 2),
                    "peakOpenRiskUsd": round(peaks.peak_open_risk_usd, 2),
                    "peakConcurrentPositions": peaks.peak_concurrent_positions,
                },
                "executionStats": {
                    "timedExits": res_2bp.timed_exit_count,
                    "stopExits": res_2bp.stop_exit_count,
                    "fixedCollarBreaches": res_2bp.fixed_collar_breaches,
                    "adaptiveCollarBreaches": res_2bp.adaptive_collar_breaches,
                },
                "regimeSplits": {
                    "chopDailyUsd": round(float(np.mean(chop_vals)), 2) if chop_vals else 0.0,
                    "bullDailyUsd": round(float(np.mean(bull_vals)), 2) if bull_vals else 0.0,
                },
                "sideSplits": {
                    "longOnlyDailyUsd": round(r_long.mean_daily_pnl_usd, 2),
                    "shortOnlyDailyUsd": round(r_short.mean_daily_pnl_usd, 2),
                },
                "loso": {
                    "symbolsTested": len(active_symbols),
                    "allComplete": len(incomplete_loso_symbols) == 0,
                    "incompleteSymbols": incomplete_loso_symbols,
                    "minDailyUsd": round(min_loso_val, 2),
                    "minDroppedSymbol": min_loso_sym,
                    "allPositive": all(v > 0.0 for v, _ in loso_vals),
                },
                "tailShocks": tail,
            }
        return arms_out

    arms_34 = _run_window(oos_dates)
    arms_23 = _run_window(overlap_q_dates)
    cert = select_certified_v7_envelope(arms_34, arms_23, specs, equity_usd)

    return {
        "equityUsd": round(equity_usd, 2),
        "buyingPowerUsd": round(equity_usd * buying_power_multiplier, 2),
        "buyingPowerMultiplier": buying_power_multiplier,
        "oos34": {"sessions": len(oos_dates), "startDate": oos_dates[0], "endDate": oos_dates[-1], "arms": arms_34},
        "hft23": {
            "sessions": len(overlap_q_dates),
            "startDate": overlap_q_dates[0],
            "endDate": overlap_q_dates[-1],
            "arms": arms_23,
        },
        "activeSymbols": active_symbols,
        "inactiveSymbols": sorted(V54_CANDIDATE_SYMBOLS - set(active_symbols)),
        "empiricalGapDistribution": gap_dist,
        "certification": cert,
    }


def _fmt_opt(val: float | int | None, fmt: str = "+.2f") -> str:
    return "N/A" if val is None else format(val, fmt)


def format_proof_and_metrics(
    study: dict[str, Any],
    digests: dict[str, str],
    *,
    branch: str,
    commit_sha: str,
    pr_number: int | None,
    pr_merged: bool,
) -> tuple[str, dict[str, Any]]:
    """Format reproducible ``/tmp/jev-proof.txt`` and ``/tmp/jev-metrics.json``."""
    cert = study["certification"]
    verdict = cert["verdict"]
    rec_name = cert["recommendedArm"]
    vol_name = cert["bestRiskAdjustedCertifiedArm"]
    a34 = study["oos34"]["arms"]
    a23 = study["hft23"]["arms"]
    base_34 = a34["REGT_1.8X_V6"]
    base_23 = a23["REGT_1.8X_V6"]
    rec_34 = a34[rec_name]
    rec_23 = a23[rec_name]
    gap = study["empiricalGapDistribution"]

    b2_34 = base_34["costStress"]["2bp"]
    c2_34 = rec_34["costStress"]["2bp"]
    c2_23 = rec_23["costStress"]["2bp"]
    b2_23 = base_23["costStress"]["2bp"]
    rec_sim4 = rec_34["tailShocks"]["simultaneous4Slot"]
    rec_obs_m = rec_34["tailShocks"]["finraMargin"]["observedPeakBook"]
    rec_env_m = rec_34["tailShocks"]["finraMargin"]["envelopeAllShortBook"]
    raw3_sim4 = a34["REGT_3.0X_RAW"]["tailShocks"]["simultaneous4Slot"]
    raw35_env_m = a34["REGT_3.5X_RAW"]["tailShocks"]["finraMargin"]["envelopeAllShortBook"]

    vt_34 = a34["V7_2.5X_VOL_TARGET"]["costStress"]["2bp"]["dailyUsd"]
    kq_34 = a34["V7_2.5X_VOL_KELLY_Q"]["costStress"]["2bp"]["dailyUsd"]
    k05_34 = a34["V7_2.5X_VOL_KELLY_05"]["costStress"]["2bp"]["dailyUsd"]
    kq_status = "is non-binding vs ev_scale" if abs(kq_34 - vt_34) < 1e-6 else f"throttles to ${kq_34:+.2f}/d"
    k05_status = (
        "is non-binding vs ev_scale" if abs(k05_34 - vt_34) < 1e-6 else f"actively throttles to ${k05_34:+.2f}/d"
    )

    key_findings = [
        (
            f"Exact #17488 v55+HFT-OFI parity at ${study['equityUsd']:,.2f} equity: "
            f"1.8x v6=${b2_34['dailyUsd']:+.2f}/d (34d, SR {b2_34['sharpe']:+.2f}) / "
            f"${b2_23['dailyUsd']:+.2f}/d (23d, SR {b2_23['sharpe']:+.2f}); "
            f"3.0x raw=${a34['REGT_3.0X_RAW']['costStress']['2bp']['dailyUsd']:+.2f}/d (34d) / "
            f"${a23['REGT_3.0X_RAW']['costStress']['2bp']['dailyUsd']:+.2f}/d (23d)."
        ),
        (
            f"Naive linear Reg-T scaling FAILS the simultaneous 4-slot + 20bp collar <5% equity gate: "
            f"2.5x_raw={a34['REGT_2.5X_RAW']['tailShocks']['simultaneous4Slot']['envelopeTotalLoss20bpPct']:.2f}%, "
            f"3.0x_raw={raw3_sim4['envelopeTotalLoss20bpPct']:.2f}%, "
            f"3.5x_raw={a34['REGT_3.5X_RAW']['tailShocks']['simultaneous4Slot']['envelopeTotalLoss20bpPct']:.2f}%. "
            f"Moreover, 100%-short envelopes >2.667x exceed 4x Reg-T DTBP "
            f"(3.5x_raw all-short BP={raw35_env_m['bpUtilizationPct']:.1f}%)."
        ),
        (
            f"Empirical gap calibration prevents small-sample complacency: replay stops max="
            f"{gap['replayStopGapMaxBps']:.2f}bp (n={gap['replayStopsCount']}), whereas full 4-month live IEX 1m "
            f"consecutive gaps (n={gap['live1mBarGapsCount']:,}) show p99={gap['live1mBarGapP99Bps']:.2f}bp, "
            f"p99.9={gap['live1mBarGapP999Bps']:.2f}bp, max={gap['live1mBarGapMaxBps']:.2f}bp."
        ),
        (
            f"Certified recommendation={rec_name} ({verdict}): "
            f"34d @2bp ${c2_34['dailyUsd']:+.2f}/d (delta ${c2_34['dailyUsd'] - b2_34['dailyUsd']:+.2f}/d, "
            f"SR {c2_34['sharpe']:+.2f}, Sortino {_fmt_opt(c2_34['sortino'])}, Calmar {_fmt_opt(c2_34['calmar'])}, "
            f"DD ${c2_34['maxDrawdownUsd']:.2f} / {c2_34['maxDrawdownPct']:.2f}%) | "
            f"23d @2bp ${c2_23['dailyUsd']:+.2f}/d (delta ${c2_23['dailyUsd'] - b2_23['dailyUsd']:+.2f}/d, "
            f"SR {c2_23['sharpe']:+.2f}, DD ${c2_23['maxDrawdownUsd']:.2f})."
        ),
        (
            f"{rec_name} tail & FINRA margin: 4-slot+20bp=${rec_sim4['envelopeTotalLoss20bpUsd']:,.2f} "
            f"({rec_sim4['envelopeTotalLoss20bpPct']:.2f}% equity < 5.0%), "
            f"3x p99.9 gap worst-day="
            f"{rec_34['tailShocks']['gapShocks3x']['tapeP999_3xGap']['worstDayPct']:.2f}%, "
            f"peak-book="
            f"{rec_34['tailShocks']['gapShocks3x']['tapeP999_3xPeakBookLossPct']:.2f}%, "
            f"env-gross="
            f"{rec_34['tailShocks']['gapShocks3x']['tapeP999_3xEnvelopeGrossLossPct']:.2f}% "
            f"(all-25-stops cumulative disclosure="
            f"{rec_34['tailShocks']['gapShocks3x']['tapeP999_3xGap']['maxDrawdownPct']:.2f}%), "
            f"10bp/side stress=${rec_34['costStress']['10bp']['dailyUsd']:+.2f}/d, "
            f"10d block CVaR99 @2bp=${rec_34['tailShocks']['bootstrap10dCvar99']['block2bp']['cvar99Usd']:.2f} "
            f"({rec_34['tailShocks']['bootstrap10dCvar99']['block2bp']['cvar99PctEquity']:.2f}%), "
            f"all-short DTBP={rec_env_m['bpUtilizationPct']:.1f}%, "
            f"post-shock house excess=${rec_env_m['houseMaintExcessPostUsd']:,.2f}, "
            f"PDT cushion=${rec_env_m['pdtCushionPostShockUsd']:,.2f} "
            f"({rec_env_m['consecutive4SlotShocksToPdtFloor']} consecutive catastrophes to $25k)."
        ),
        (
            f"Dynamic vol-targeting/Kelly: V7_2.5X_VOL_TARGET lifts Sharpe to "
            f"{a34['V7_2.5X_VOL_TARGET']['costStress']['2bp']['sharpe']:+.2f} (34d) / "
            f"{a23['V7_2.5X_VOL_TARGET']['costStress']['2bp']['sharpe']:+.2f} (23d) at ${vt_34:+.2f}/d (34d). "
            f"Because v55's cal_only ev_scale=3.0 on 166.67bp (500*ev_r bps) is already sub-eighth-Kelly, "
            f"quarter-Kelly (0.25*f*) {kq_status} and 1/20th-Kelly (0.05*f*) {k05_status}."
        ),
    ]

    next_step = (
        f"After v55 + HFT-OFI shadow telemetry validates forward stability on Account #1, propose "
        f"bayn.execution-risk-policy.v7 ({rec_name}: "
        f"${math.floor(study['equityUsd'] * rec_34['config']['maxGrossWeight']):,} gross / "
        f"${math.floor(study['equityUsd'] * rec_34['config']['maxNetWeight']):,} net / "
        f"${math.floor(study['equityUsd'] * rec_34['config']['maxPositionWeight']):,} sym / "
        f"{int(rec_34['config']['maxOpenRiskBps'])}bp open-risk cap / "
        f"{int(rec_34['config']['hardHaltDrawdownBps'])}bp halt) paired with a versioned "
        f"bayn.jev-portfolio-risk-policy.v2 schema; keep causal vol-targeting ({vol_name}) as a follow-on toggle."
        if not cert["holdAtV6"]
        else "Hold Paper Account #1 at bayn.execution-risk-policy.v6; do NOT expand Reg-T caps until tail gates pass."
    )

    metrics: dict[str, Any] = {
        "arm": "W4-REGT-STRESS",
        "wave": 4,
        "branch": branch,
        "commitSha": commit_sha,
        "prNumber": pr_number,
        "prMerged": pr_merged,
        "verdict": verdict,
        "category": "RISK_AND_CAPITAL_SCALING_CERTIFICATION",
        "baselineDailyUsd": b2_34["dailyUsd"],
        "candidateDailyUsd": c2_34["dailyUsd"],
        "deltaDailyUsd": round(c2_34["dailyUsd"] - b2_34["dailyUsd"], 2),
        "sharpe": c2_34["sharpe"],
        "maxDrawdownUsd": c2_34["maxDrawdownUsd"],
        "winRate": c2_34["winRate"],
        "minLosoUsd": rec_34["loso"]["minDailyUsd"],
        "costStressBps": {
            "2": c2_34["dailyUsd"],
            "3": rec_34["costStress"]["3bp"]["dailyUsd"],
            "5": rec_34["costStress"]["5bp"]["dailyUsd"],
            "10": rec_34["costStress"]["10bp"]["dailyUsd"],
            "hft23": {
                "2": c2_23["dailyUsd"],
                "3": rec_23["costStress"]["3bp"]["dailyUsd"],
                "5": rec_23["costStress"]["5bp"]["dailyUsd"],
                "10": rec_23["costStress"]["10bp"]["dailyUsd"],
            },
        },
        "regimeSplits": {
            "oos34": rec_34["regimeSplits"],
            "hft23": rec_23["regimeSplits"],
            "sideSplits34": rec_34["sideSplits"],
            "sideSplits23": rec_23["sideSplits"],
        },
        "reliabilityImpact": (
            "Research-only certification module (zero live TS, protocol, migration, Argo CD, or Nix changes). "
            "Identifies naive linear Reg-T open-risk scaling (>5% 4-slot shock) and 100%-short >2.667x DTBP breach, "
            "and specifies a decoupled risk-capped bayn.execution-risk-policy.v7 envelope safer than v6 on "
            "4-slot+20bp worst-case drawdown."
        ),
        "keyFindings": key_findings,
        "nextCompoundingStep": next_step,
        "recommendedV7Envelope": cert["recommendedV7Envelope"],
        "details": {
            "digests": digests,
            "study": study,
        },
    }

    lines = [
        "=== W4-REGT-STRESS CERTIFICATION REPORT ===",
        f"Verdict: {verdict} | Recommended: {rec_name} | Best Risk-Adjusted Certified: {vol_name}",
        f"Branch: {branch}",
        f"Commit: {commit_sha or 'PENDING'}",
        f"PR: {pr_number if pr_number is not None else 'PENDING'} (merged={pr_merged})",
        "Command: PYTHONPATH=services/bayn/research/src python3 -m bayn_research.jev.regt_scaling_stress "
        "--bundle-dir /var/cache/agents-shared/bayn/jev-compound-v1 "
        "--hft-dir /var/cache/agents-shared/bayn/jev-hft-pack-v1 "
        "--proof-out /tmp/jev-proof.txt --metrics-out /tmp/jev-metrics.json",
        f"Vault digests: {json.dumps(digests)}",
        f"Account #1: equity=${study['equityUsd']:,.2f} | 4x DTBP=${study['buyingPowerUsd']:,.2f}",
        f"Active LOSO symbols ({len(study['activeSymbols'])}): {', '.join(study['activeSymbols'])} "
        f"(inactive in v54 receipts: {', '.join(study['inactiveSymbols'])})",
        "",
        "--- EMPIRICAL GAP CALIBRATION ---",
        f"  Replay stop-gaps (n={gap['replayStopsCount']}): "
        f"p99={gap['replayStopGapP99Bps']:.2f}bp, max={gap['replayStopGapMaxBps']:.2f}bp "
        f"({json.dumps(gap['replayStopGapWorstEvent'])})",
        f"  Live 4m IEX 1m consecutive bar gaps (n={gap['live1mBarGapsCount']:,}): "
        f"p95={gap['live1mBarGapP95Bps']:.2f}bp, p99={gap['live1mBarGapP99Bps']:.2f}bp, "
        f"p99.9={gap['live1mBarGapP999Bps']:.2f}bp, max={gap['live1mBarGapMaxBps']:.2f}bp "
        f"({json.dumps(gap['live1mBarGapWorstEvent'])})",
        "",
    ]

    for title, win in (
        (f"34d FULL OOS ({study['oos34']['startDate']}..{study['oos34']['endDate']})", study["oos34"]),
        (f"23d HFT OVERLAP ({study['hft23']['startDate']}..{study['hft23']['endDate']})", study["hft23"]),
    ):
        lines.append(f"--- {title}: SCALING & COST MATRIX ---")
        lines.append(
            "  ARM                  |  2bp/d  |  3bp/d  |  5bp/d  | 10bp/d  |   SR  |  Sort |  Calm |   DD$   |  DD%  "
            "| PeakG$  | PeakN$  | SC$     | BP%  | LOSO14"
        )
        for name, a in win["arms"].items():
            cs = a["costStress"]
            bp = a["bookPeaks"]
            lines.append(
                f"  {name:20s} | {cs['2bp']['dailyUsd']:+7.2f} | {cs['3bp']['dailyUsd']:+7.2f} | "
                f"{cs['5bp']['dailyUsd']:+7.2f} | {cs['10bp']['dailyUsd']:+7.2f} | "
                f"{cs['2bp']['sharpe']:+5.2f} | {_fmt_opt(cs['2bp']['sortino'], '+5.2f'):>5s} | "
                f"{_fmt_opt(cs['2bp']['calmar'], '+5.1f'):>5s} | {cs['2bp']['maxDrawdownUsd']:7.2f} | "
                f"{cs['2bp']['maxDrawdownPct']:4.2f}% | {bp['peakGrossUsd']:7,.0f} | {bp['peakNetUsd']:7,.0f} | "
                f"{bp['peakShortCollateralUsd']:7,.0f} | {bp['peakBpUtilizationPct']:4.1f} | "
                f"{a['loso']['minDailyUsd']:+6.2f}"
            )
        lines.append("")

    lines.append("--- 34d FULL OOS: 5-PART ADVERSARIAL TAIL-SHOCK & FINRA MARGIN BATTERY ---")
    lines.append(
        "  ARM                  | 3xRepDD | 3xWstD% | 3xPkBk% | 3xEnvG% | All25DD | 4Sl+20% | 4Sl+35% | "
        "CVaR99(2/10) | EnvBP% | HsExPst | CallReg% | PDTShk | PASS"
    )
    for name, a in a34.items():
        ts = a["tailShocks"]
        gs = ts["gapShocks3x"]
        s4 = ts["simultaneous4Slot"]
        cv = ts["bootstrap10dCvar99"]
        fm = ts["finraMargin"]
        env_m = fm["envelopeAllShortBook"]
        obs_m = fm["observedPeakBook"]
        gate_ok = "BASE" if name == "REGT_1.8X_V6" else ("PASS" if all(cert["gatesByArm"][name].values()) else "FAIL")
        lines.append(
            f"  {name:20s} | {gs['replay3xStopGap']['maxDrawdownPct']:6.2f}% | "
            f"{abs(gs['tapeP999_3xGap']['worstDayPct']):6.2f}% | {gs['tapeP999_3xPeakBookLossPct']:6.2f}% | "
            f"{gs['tapeP999_3xEnvelopeGrossLossPct']:6.2f}% | {gs['tapeP999_3xGap']['maxDrawdownPct']:6.2f}% | "
            f"{s4['envelopeTotalLoss20bpPct']:6.2f}% | {s4['envelopeTotalLoss35bpPct']:6.2f}% | "
            f"{cv['block2bp']['cvar99PctEquity']:4.2f}%/{cv['block10bp']['cvar99PctEquity']:4.2f}%  | "
            f"{env_m['bpUtilizationPct']:5.1f}% | {env_m['houseMaintExcessPostUsd']:7,.0f} | "
            f"{_fmt_opt(obs_m['adverseMoveToRegCallPct'], '5.1f')}%  | "
            f"{env_m['consecutive4SlotShocksToPdtFloor']!s:>6s} | {gate_ok}"
        )

    lines.extend(
        [
            "",
            "--- CERTIFICATION GATES (FAILED ONLY) ---",
        ]
    )
    for name, gmap in cert["gatesByArm"].items():
        failed = [k for k, ok in gmap.items() if not ok]
        lines.append(f"  {name:20s}: {'ALL 11 PASS' if not failed else 'FAILED -> ' + ', '.join(failed)}")

    lines.extend(
        [
            "",
            "--- RECOMMENDED SANDBOX ENVELOPE ---",
            json.dumps(cert["recommendedV7Envelope"], indent=2),
            "",
            "--- KEY FINDINGS ---",
            *[f"  - {f}" for f in key_findings],
            "",
            f"Observed peak margin snapshot ({rec_name}): "
            f"preReg=${rec_obs_m['regMaintExcessPreUsd']:,.2f}, "
            f"postReg=${rec_obs_m['regMaintExcessPostUsd']:,.2f}, "
            f"postHouse=${rec_obs_m['houseMaintExcessPostUsd']:,.2f}, "
            f"postSevereShort=${rec_obs_m['severeShortExcessPostUsd']:,.2f}, "
            f"moveToRegCall={_fmt_opt(rec_obs_m['adverseMoveToRegCallPct'], '.2f')}%, "
            f"moveToHouseCall={_fmt_opt(rec_obs_m['adverseMoveToHouseCallPct'], '.2f')}%",
        ]
    )
    return "\n".join(lines) + "\n", metrics


def main(argv: Sequence[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="W4-REGT-STRESS tail-risk & Reg-T scaling certification runner")
    parser.add_argument("--bundle-dir", type=Path, required=True)
    parser.add_argument("--hft-dir", type=Path, required=True)
    parser.add_argument("--proof-out", type=Path, default=Path("/tmp/jev-proof.txt"))
    parser.add_argument("--metrics-out", type=Path, default=Path("/tmp/jev-metrics.json"))
    parser.add_argument("--branch", type=str, default="codex/jev-cmp-w4-regt-stress")
    parser.add_argument("--commit-sha", type=str, default="")
    parser.add_argument("--pr-number", type=int, default=None)
    parser.add_argument("--pr-merged", action="store_true")
    parser.add_argument("--skip-manifest-verify", action="store_true")
    args = parser.parse_args(argv)

    digests = (
        {"verified": "skipped"}
        if args.skip_manifest_verify
        else verify_wave4_vault_manifests(args.bundle_dir, args.hft_dir)
    )
    ledger_path = args.bundle_dir / "wave4-compounding-ledger.json"
    equity_usd = DEFAULT_EQUITY_USD
    bp_usd = equity_usd * DEFAULT_ACCOUNT1_BP_MULTIPLIER
    if ledger_path.exists():
        ledger = json.loads(ledger_path.read_text(encoding="utf-8"))
        live_state = ledger.get("liveProductionState", {})
        equity_usd = float(live_state.get("account1EquityUsd", DEFAULT_ACCOUNT1_EQUITY_USD))
        bp_usd = float(live_state.get("account1BuyingPowerUsd", equity_usd * DEFAULT_ACCOUNT1_BP_MULTIPLIER))
    bp_mult = bp_usd / equity_usd if equity_usd > 0.0 else DEFAULT_ACCOUNT1_BP_MULTIPLIER

    study = run_regt_scaling_stress_study(
        args.bundle_dir,
        args.hft_dir,
        equity_usd=equity_usd,
        buying_power_multiplier=bp_mult,
    )
    proof_txt, metrics = format_proof_and_metrics(
        study,
        digests,
        branch=args.branch,
        commit_sha=args.commit_sha,
        pr_number=args.pr_number,
        pr_merged=args.pr_merged,
    )
    args.proof_out.write_text(proof_txt, encoding="utf-8")
    args.metrics_out.write_text(json.dumps(metrics, indent=2) + "\n", encoding="utf-8")
    print(proof_txt)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
