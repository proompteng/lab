"""Precommitted causal intraday idiosyncratic residual reversion signals (v2 shock + archived v1).

Targets flat-overnight US equity intraday panels (e.g. DEV ``core-5m-2019-2022``)
with dynamic ``bar_minutes`` and plugs directly into the single shared one-slot
replay contract (``bayn_research.intraday.one_slot_replay``). Contains NO
duplicate execution simulator.

Default candidate — ``bayn.intraday.shock-residual-reversion.v2`` (long-only primary):
1. Strict ``META`` exclusion before ``2022-06-09`` across signals, features,
   peer baskets, and tradable universe (no backfill).
2. Acute idiosyncratic downside shock over ``horizon_minutes`` (default 5m;
   ``k_bars = max(1, round(horizon_minutes / bar_minutes))``):
   - Skip opening warmup (10m; bars 0..1 on 5m) and final cutoff (60m).
   - Leave-one-out peer median excluding non-equity benchmarks (``TLT``) with
     at least ``min_peers`` valid contemporaneous peers.
   - Shock residual ``log(close[b] / close[b - k_bars]) - peer_median`` in
     ``[-600, -100]`` bp (halt cap at -600 bp), down window (``close[b] < open[b - k_bars + 1]``),
     and window dollar volume ``>= $250,000``.
3. Structural bracket computed strictly from bars ``<= b``:
   - Stop distance ``clip(1.5 * |residual|, 100 bp, 300 bp)`` below ``close[b]``.
   - Target distance ``3.0 * stop_distance`` above ``close[b]``.
   - Max hold 45m (``45 // bar_minutes`` bars), ranked by ``|residual|`` desc,
     window dollar volume desc, symbol asc.

Archived candidate — ``bayn.intraday.climax-absorption-reversion.v1`` (preserved for
reproducibility of board #45): produced 0 signals / 0 trades across 1,001 full DEV
sessions on ``core-5m-2019-2022`` due to a structural contradiction between
``wick >= 0.35`` + bullish confirmation bar and ``stop <= 85 bp`` / ``RR >= 1.35``.

CLI discovery loads enforce ``bayn_research.harness.catalog`` authority strictly
by raw file SHA-256 digest before any ``np.load`` deserialization, rejecting
unknown, mismatched, or sealed/mixed objects. No live/execution authority.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import math
import re
from collections.abc import Callable, Mapping, Sequence
from dataclasses import asdict, dataclass
from pathlib import Path
from typing import Any, Protocol

import numpy as np

from .dataset import session_date
from .history import trailing_history_windows

_SHA256_HEX_RE = re.compile(r"^[a-f0-9]{64}$")

META_ISSUER_CUTOVER = "2022-06-09"
BENCHMARK_ETFS: frozenset[str] = frozenset({"SPY", "QQQ", "SMH", "IWM", "TLT", "XBI", "SOXX", "XLK"})
NON_EQUITY_BENCHMARKS: frozenset[str] = frozenset({"TLT"})
SECTOR_GROUPS: tuple[tuple[str, frozenset[str]], ...] = (
    (
        "SEMIS",
        frozenset(
            {
                "SMH",
                "NVDA",
                "SOXX",
                "AMD",
                "AVGO",
                "MU",
                "INTC",
                "SMCI",
                "LRCX",
                "KLAC",
                "AMAT",
                "MRVL",
                "ANET",
                "ON",
                "COHR",
                "CRDO",
                "LITE",
                "SNDK",
                "WDC",
            }
        ),
    ),
    ("MEGACAP_TECH", frozenset({"QQQ", "XLK", "AAPL", "AMZN", "GOOGL", "META", "MSFT", "NFLX"})),
    ("GROWTH_BETA", frozenset({"QQQ", "TSLA", "PLTR", "COIN", "MSTR", "HOOD", "SHOP", "PANW", "NOW", "CRWD", "NET"})),
    ("BIOTECH", frozenset({"XBI", "VRTX", "REGN", "MRNA"})),
)

_SYMBOL_SECTOR: dict[str, frozenset[str]] = {}
for _name, _members in SECTOR_GROUPS:
    for _member in _members:
        _SYMBOL_SECTOR.setdefault(_member, _members)

try:
    from .one_slot_replay import SignalProposal  # type: ignore[import-not-found]
except ImportError:

    @dataclass(frozen=True)
    class SignalProposal:  # type: ignore[no-redef]
        """Structural mirror of ``bayn_research.intraday.one_slot_replay.SignalProposal``."""

        symbol_index: int
        side: int
        stop_price: float
        target_price: float
        score: float
        tie_breaker: float = 0.0
        dollar_volume: float = 0.0
        max_hold_bars: int | None = None
        tag: str = ""


class CompactPanelLike(Protocol):
    """Structural contract matching ``one_slot_replay.CompactPanel``."""

    dates: tuple[str, ...]
    symbols: tuple[str, ...]
    max_bars: np.ndarray
    open_px: np.ndarray
    ohlcvw: np.ndarray
    volume: np.ndarray
    eligible_mask: np.ndarray
    bar_minutes: int


class SessionViewLike(Protocol):
    """Structural contract matching ``one_slot_replay.SessionView``."""

    day_index: int
    session_date: str
    bar_index: int
    max_bars: int
    bar_minutes: int
    symbols: tuple[str, ...]
    eligible_mask: np.ndarray
    tradable_indices: Sequence[int]
    open_px: np.ndarray
    open: np.ndarray
    high: np.ndarray
    low: np.ndarray
    close: np.ndarray
    vwap: np.ndarray
    volume: np.ndarray
    prior_dates: tuple[str, ...]
    prior_max_bars: np.ndarray | None
    prior_open_px: np.ndarray | None
    prior_ohlcvw: np.ndarray | None
    prior_volume: np.ndarray | None
    prior_eligible_mask: np.ndarray | None


@dataclass(frozen=True)
class ClimaxReversionConfig:
    """Frozen precommitted parameters for climax-exhaustion residual absorption."""

    schema_version: str = "bayn.intraday.climax-absorption-reversion.v1"
    horizon_minutes: int = 15
    warmup_minutes: int = 45
    cutoff_minutes: int = 60
    max_hold_minutes: int = 45
    baseline_window_sessions: int = 20
    min_baseline_sessions: int = 10
    min_peers: int = 3
    sigma_idio_floor_bps: float = 20.0
    range_scale_floor_bps: float = 15.0
    min_residual_dislocation_bps: float = 75.0
    max_residual_dislocation_bps: float = 500.0
    min_negative_z_idio: float = 2.25
    min_basket_ret_bps: float = -75.0
    basket_crash_share_limit: float = 0.5
    min_climax_rvol: float = 1.80
    min_climax_range_mult: float = 1.50
    min_wick_absorption: float = 0.35
    min_vwap_discount_bps: float = 35.0
    min_confirm_dollar_volume_usd: float = 250_000.0
    min_confirm_residual_turn_bps: float = 5.0
    min_remaining_residual_bps: float = 40.0
    stop_buffer_bps: float = 5.0
    min_stop_bps: float = 25.0
    max_stop_bps: float = 85.0
    reversion_capture_fraction: float = 0.75
    max_target_bps: float = 200.0
    min_target_bps: float = 45.0
    min_reward_risk: float = 1.35
    allow_short: bool = False

    def __post_init__(self) -> None:
        if self.allow_short:
            raise ValueError("frozen primary strategy is long-only (allow_short must be False)")
        if self.horizon_minutes < 1 or self.warmup_minutes < 0 or self.cutoff_minutes < 0:
            raise ValueError("minute windows must be valid non-negative integers (horizon >= 1)")
        if self.max_hold_minutes < 1:
            raise ValueError("max_hold_minutes must be positive")
        if self.baseline_window_sessions < 1 or not 1 <= self.min_baseline_sessions <= self.baseline_window_sessions:
            raise ValueError("invalid baseline session window bounds")
        if self.min_peers < 1:
            raise ValueError("min_peers must be positive")
        if not 0.0 < self.min_wick_absorption <= 1.0:
            raise ValueError("min_wick_absorption must be in (0, 1]")
        if not 0.0 < self.min_residual_dislocation_bps < self.max_residual_dislocation_bps:
            raise ValueError("invalid residual dislocation bounds")
        if not 0.0 < self.min_stop_bps < self.max_stop_bps:
            raise ValueError("invalid stop distance bounds")
        if not 0.0 < self.min_target_bps <= self.max_target_bps:
            raise ValueError("invalid target distance bounds")
        if self.min_reward_risk <= 0.0 or self.min_negative_z_idio <= 0.0:
            raise ValueError("z-score and reward-risk thresholds must be positive")


@dataclass(frozen=True)
class ShockReversionConfig:
    """Frozen precommitted parameters for 5-minute peer-residual shock reversion (v2)."""

    schema_version: str = "bayn.intraday.shock-residual-reversion.v2"
    horizon_minutes: int = 5
    warmup_minutes: int = 10
    cutoff_minutes: int = 60
    max_hold_minutes: int = 45
    min_peers: int = 3
    min_residual_dislocation_bps: float = 100.0
    max_residual_dislocation_bps: float = 600.0
    require_down_bar: bool = True
    min_dollar_volume_usd: float = 250_000.0
    stop_residual_multiple: float = 1.5
    min_stop_bps: float = 100.0
    max_stop_bps: float = 300.0
    target_reward_risk: float = 3.0
    allow_short: bool = False

    def __post_init__(self) -> None:
        if self.allow_short:
            raise ValueError("frozen primary strategy is long-only (allow_short must be False)")
        if self.horizon_minutes < 1 or self.warmup_minutes < 0 or self.cutoff_minutes < 0:
            raise ValueError("minute windows must be valid non-negative integers (horizon >= 1)")
        if self.max_hold_minutes < 1:
            raise ValueError("max_hold_minutes must be positive")
        if self.min_peers < 1:
            raise ValueError("min_peers must be positive")
        if not 0.0 < self.min_residual_dislocation_bps < self.max_residual_dislocation_bps:
            raise ValueError("invalid residual dislocation bounds")
        if not (math.isfinite(self.min_dollar_volume_usd) and self.min_dollar_volume_usd >= 0.0):
            raise ValueError("min_dollar_volume_usd must be finite and non-negative")
        if not (math.isfinite(self.stop_residual_multiple) and self.stop_residual_multiple > 0.0):
            raise ValueError("stop_residual_multiple must be finite and positive")
        if not 0.0 < self.min_stop_bps <= self.max_stop_bps:
            raise ValueError("invalid stop distance bounds")
        if not (math.isfinite(self.target_reward_risk) and self.target_reward_risk > 0.0):
            raise ValueError("target_reward_risk must be finite and positive")


DEFAULT_CONFIG = ShockReversionConfig()
V1_CONFIG = ClimaxReversionConfig()


def rules_hash(config: ShockReversionConfig | ClimaxReversionConfig = DEFAULT_CONFIG) -> str:
    """Return canonical SHA-256 hash binding all frozen signal parameters."""
    payload = json.dumps(asdict(config), sort_keys=True, separators=(",", ":")).encode("utf-8")
    return hashlib.sha256(payload).hexdigest()


RULES_HASH = rules_hash(DEFAULT_CONFIG)
V1_RULES_HASH = rules_hash(V1_CONFIG)


@dataclass(frozen=True)
class DecodedPanel:
    """Validated pure-NumPy panel decoded identically to ``bayn_research.intraday.dataset``."""

    dates: tuple[str, ...]
    symbols: tuple[str, ...]
    max_bars: np.ndarray
    open_px: np.ndarray
    ohlcvw: np.ndarray
    volume: np.ndarray
    eligible_mask: np.ndarray
    bar_minutes: int


@dataclass(frozen=True)
class CausalBaselines:
    """Strictly lag-1 prior-session baselines aligned to ``(T, N, B)`` / ``(T, N)``."""

    med_vol: np.ndarray  # (T, N, B) float64, NaN when < min_baseline_sessions
    sigma_idio: np.ndarray  # (T, N) float64, NaN when < min_baseline_sessions
    med_range: np.ndarray  # (T, N) float64, NaN when < min_baseline_sessions
    k_bars: int
    bar_minutes: int
    dates: tuple[str, ...]
    symbols: tuple[str, ...]


@dataclass(frozen=True)
class _DayBaselines:
    """Strictly lag-1 prior-session baselines for a single session."""

    med_vol: np.ndarray  # (N, B) float64
    sigma_idio: np.ndarray  # (N,) float64
    med_range: np.ndarray  # (N,) float64
    k_bars: int
    bar_minutes: int
    session_date: str
    symbols: tuple[str, ...]


def _validate_bar_minutes(bar_minutes: int) -> int:
    if type(bar_minutes) is not int or not 1 <= bar_minutes <= 60:
        raise ValueError("bar_minutes must be an integer in [1, 60]")
    return bar_minutes


def _eligible_mask(dates: tuple[str, ...], symbols: tuple[str, ...], raw_mask: np.ndarray | None = None) -> np.ndarray:
    t, n = len(dates), len(symbols)
    if raw_mask is None:
        mask = np.ones((t, n), dtype=np.bool_)
    else:
        mask = np.asarray(raw_mask, dtype=np.bool_).copy()
        if mask.shape != (t, n):
            raise ValueError(f"eligible_mask must have shape {(t, n)}")
    for j, sym in enumerate(symbols):
        if sym == "META":
            for d, day in enumerate(dates):
                if day < META_ISSUER_CUTOVER:
                    mask[d, j] = False
    return mask


def decode_compact_panel(pack: Mapping[str, Any], *, bar_minutes: int = 5) -> DecodedPanel:
    """Decode ``core-5m-2019-2022`` style NPZ members with exact ``dataset.py`` math.

    Reconstructs ``open_px * (1 + rel_ohlcvw.astype(float32))`` and ``expm1(log1p_vol)``
    with zero backfilling and unconditional ``META < 2022-06-09`` exclusion.
    """
    bar_min = _validate_bar_minutes(bar_minutes)
    raw_dates = np.asarray(pack["dates"])
    raw_symbols = np.asarray(pack["symbols"])
    if raw_dates.ndim != 1 or raw_dates.size == 0 or raw_dates.dtype.kind != "U":
        raise ValueError("dates must be a nonempty unicode vector")
    if raw_symbols.ndim != 1 or raw_symbols.size == 0 or raw_symbols.dtype.kind != "U":
        raise ValueError("symbols must be a nonempty unicode vector")
    dates = tuple(session_date(v) for v in raw_dates.tolist())
    if dates != tuple(sorted(set(dates))):
        raise ValueError("dates must be strictly increasing")
    symbols = tuple(raw_symbols.tolist())
    if len(set(symbols)) != len(symbols) or not all(s.strip() for s in symbols):
        raise ValueError("symbols must be unique and nonempty")

    t, n = len(dates), len(symbols)
    max_bars_raw = np.asarray(pack["max_bars"])
    if max_bars_raw.dtype != np.int16 or max_bars_raw.shape != (t,):
        raise ValueError(f"expected max_bars {(t,)} int16")
    max_bars = max_bars_raw.astype(np.int64, copy=False)

    open_px_raw = np.asarray(pack["open_px"])
    if open_px_raw.dtype != np.float32 or open_px_raw.shape != (t, n):
        raise ValueError(f"expected open_px {(t, n)} float32")
    rel = np.asarray(pack["rel_ohlcvw"])
    if rel.dtype != np.float16 or rel.ndim != 4 or rel.shape[:2] != (t, n) or rel.shape[-1] != 5:
        raise ValueError("expected rel_ohlcvw (T, N, B, 5) float16")
    b = rel.shape[2]
    if not bool(((max_bars >= 1) & (max_bars <= b)).all()):
        raise ValueError("max_bars outside [1, B]")
    log_vol = np.asarray(pack["log1p_vol"])
    if log_vol.dtype != np.float16 or log_vol.shape != (t, n, b):
        raise ValueError(f"expected log1p_vol {(t, n, b)} float16")

    closed = np.arange(b)[None, :] >= max_bars[:, None]
    rel32 = rel.astype(np.float32)
    if bool((np.isfinite(rel32).any(axis=(1, 3)) & closed).any()):
        raise ValueError("finite price at or beyond max_bars")
    if bool(np.isinf(open_px_raw).any() or (open_px_raw <= 0).any() or np.isinf(rel32).any()):
        raise ValueError("invalid open_px or relative price")
    if bool((np.isfinite(rel32).any(axis=(2, 3)) & np.isnan(open_px_raw)).any()):
        raise ValueError("missing open_px for observed prices")

    prices32 = (rel32 + np.float32(1.0)) * open_px_raw[:, :, None, None]
    if bool(np.isinf(prices32).any() or (prices32 <= 0).any()):
        raise ValueError("invalid reconstructed price")
    vol32 = np.expm1(log_vol.astype(np.float32))
    if bool(np.isinf(vol32).any() or (vol32 < 0).any()):
        raise ValueError("invalid volume")

    prices = prices32.astype(np.float64)
    volume = vol32.astype(np.float64)
    volume[np.broadcast_to(closed[:, None, :], (t, n, b))] = np.nan

    eligible = _eligible_mask(dates, symbols)
    # Mask META prior to issuer cutover to guarantee zero feature or peer-basket leakage.
    ineligible = ~eligible
    if bool(ineligible.any()):
        prices[ineligible] = np.nan
        volume[ineligible] = np.nan

    return DecodedPanel(
        dates=dates,
        symbols=symbols,
        max_bars=max_bars,
        open_px=open_px_raw.astype(np.float64),
        ohlcvw=prices,
        volume=volume,
        eligible_mask=eligible,
        bar_minutes=bar_min,
    )


def _log_return(end_px: float, start_px: float) -> float:
    ratio = end_px / start_px
    return -math.log1p(start_px / end_px - 1.0) if ratio < 0.5 else math.log1p(ratio - 1.0)


def _peer_basket_return(
    symbols: tuple[str, ...],
    eligible_mask: np.ndarray,
    close_start: np.ndarray,
    close_end: np.ndarray,
    sym_idx: int,
    min_peers: int,
) -> tuple[float, float, str] | None:
    """Return ``(basket_ret, stock_ret, kind)`` using leave-one-out median peers."""
    if not bool(eligible_mask[sym_idx]):
        return None
    s_start = float(close_start[sym_idx])
    s_end = float(close_end[sym_idx])
    if not (math.isfinite(s_start) and s_start > 0.0 and math.isfinite(s_end) and s_end > 0.0):
        return None
    stock_ret = _log_return(s_end, s_start)
    sym = symbols[sym_idx]
    sector = _SYMBOL_SECTOR.get(sym)

    sector_rets: list[float] = []
    universe_rets: list[float] = []
    for p_idx, peer in enumerate(symbols):
        if p_idx == sym_idx or peer in NON_EQUITY_BENCHMARKS or not bool(eligible_mask[p_idx]):
            continue
        p_start = float(close_start[p_idx])
        p_end = float(close_end[p_idx])
        if not (math.isfinite(p_start) and p_start > 0.0 and math.isfinite(p_end) and p_end > 0.0):
            continue
        ret = _log_return(p_end, p_start)
        if sector is not None and peer in sector:
            sector_rets.append(ret)
        universe_rets.append(ret)

    if len(sector_rets) >= min_peers:
        return float(np.median(sector_rets)), stock_ret, "sector"
    if len(universe_rets) >= min_peers:
        return float(np.median(universe_rets)), stock_ret, "universe"
    return None


def _session_vwap_at(vwap_row: np.ndarray, vol_row: np.ndarray, end_bar: int) -> float | None:
    v = vwap_row[: end_bar + 1]
    q = vol_row[: end_bar + 1]
    valid = np.isfinite(v) & (v > 0.0) & np.isfinite(q) & (q > 0.0)
    if not bool(valid.any()):
        return None
    total_q = float(q[valid].sum())
    if not (math.isfinite(total_q) and total_q > 0.0):
        return None
    value = float((v[valid] * q[valid]).sum() / total_q)
    return value if math.isfinite(value) and value > 0.0 else None


def _is_valid_ohlcvw(
    o: float,
    h: float,
    low: float,
    c: float,
    v: float,
    q: float,
) -> bool:
    return (
        math.isfinite(o)
        and math.isfinite(h)
        and math.isfinite(low)
        and math.isfinite(c)
        and math.isfinite(v)
        and math.isfinite(q)
        and o > 0.0
        and h > 0.0
        and low > 0.0
        and c > 0.0
        and v > 0.0
        and q > 0.0
        and low <= h
    )


def build_causal_baselines(
    panel: CompactPanelLike | DecodedPanel,
    config: ClimaxReversionConfig = DEFAULT_CONFIG,
) -> CausalBaselines:
    """Compute strictly lag-1 trailing-session baselines via ``trailing_history_windows``."""
    dates = tuple(session_date(d) for d in panel.dates)
    symbols = tuple(panel.symbols)
    bar_min = _validate_bar_minutes(int(panel.bar_minutes))
    k_bars = max(1, round(config.horizon_minutes / bar_min))

    ohlcvw = np.asarray(panel.ohlcvw, dtype=np.float64)
    volume = np.asarray(panel.volume, dtype=np.float64)
    max_bars = np.asarray(panel.max_bars, dtype=np.int64)
    eligible = _eligible_mask(dates, symbols, np.asarray(panel.eligible_mask, dtype=np.bool_))

    t, n, b_max, _ = ohlcvw.shape
    if volume.shape != (t, n, b_max) or max_bars.shape != (t,):
        raise ValueError("inconsistent panel dimensions")

    # Ensure ineligible symbol-sessions (including META < 2022-06-09) never contribute to baselines.
    vol_clean = volume.copy()
    high_clean = ohlcvw[..., 1].copy()
    low_clean = ohlcvw[..., 2].copy()
    close_clean = ohlcvw[..., 3].copy()
    closed = np.arange(b_max)[None, :] >= max_bars[:, None]
    for arr in (vol_clean, high_clean, low_clean, close_clean):
        arr[~eligible] = np.nan
        arr[np.broadcast_to(closed[:, None, :], (t, n, b_max))] = np.nan

    # Per-session bar range fractions and k-bar peer-residual sum-of-squares/counts.
    with np.errstate(divide="ignore", invalid="ignore"):
        range_frac = np.where(
            np.isfinite(high_clean) & np.isfinite(low_clean) & np.isfinite(close_clean) & (close_clean > 0.0),
            (high_clean - low_clean) / close_clean,
            np.nan,
        )
    valid_range_day = np.isfinite(range_frac).any(axis=2)

    res_sum_sq = np.zeros((t, n), dtype=np.float64)
    res_count = np.zeros((t, n), dtype=np.int64)
    for d in range(t):
        end_b = int(max_bars[d])
        elig_d = eligible[d]
        for b in range(k_bars, end_b):
            c_start = close_clean[d, :, b - k_bars]
            c_end = close_clean[d, :, b]
            for s in range(n):
                if symbols[s] in BENCHMARK_ETFS or not bool(elig_d[s]):
                    continue
                pair = _peer_basket_return(symbols, elig_d, c_start, c_end, s, config.min_peers)
                if pair is None:
                    continue
                basket_ret, stock_ret, _ = pair
                residual = stock_ret - basket_ret
                res_sum_sq[d, s] += residual * residual
                res_count[d, s] += 1

    windows = trailing_history_windows(
        dates,
        dates,
        window=config.baseline_window_sessions,
        lag=1,
    )

    med_vol = np.full((t, n, b_max), np.nan, dtype=np.float64)
    sigma_idio = np.full((t, n), np.nan, dtype=np.float64)
    med_range = np.full((t, n), np.nan, dtype=np.float64)

    sigma_floor = config.sigma_idio_floor_bps / 10_000.0
    range_floor = config.range_scale_floor_bps / 10_000.0
    min_sess = config.min_baseline_sessions

    for d in range(t):
        prior_idx = windows.indices[d, windows.valid[d]]
        if prior_idx.size < min_sess:
            continue
        for s in range(n):
            if symbols[s] in BENCHMARK_ETFS or not bool(eligible[d, s]):
                continue
            # Restrict strictly to prior sessions where this symbol was eligible.
            sym_prior = prior_idx[eligible[prior_idx, s]]
            if sym_prior.size < min_sess:
                continue

            # Same-clock median volume across trailing prior sessions.
            v_win = vol_clean[sym_prior, s, :]
            v_pos = np.where(np.isfinite(v_win) & (v_win > 0.0), v_win, np.nan)
            v_cnt = np.isfinite(v_pos).sum(axis=0)
            ok_clock = v_cnt >= min_sess
            if bool(ok_clock.any()):
                med_vol[d, s, ok_clock] = np.nanmedian(v_pos[:, ok_clock], axis=0)

            # Causal idiosyncratic residual RMS across valid prior sessions.
            day_cnt = res_count[sym_prior, s]
            valid_res_days = day_cnt > 0
            if int(valid_res_days.sum()) >= min_sess:
                total_obs = int(day_cnt[valid_res_days].sum())
                rms = math.sqrt(float(res_sum_sq[sym_prior[valid_res_days], s].sum()) / total_obs)
                sigma_idio[d, s] = max(sigma_floor, rms)

            # Causal bar range fraction median across valid prior sessions.
            valid_rng_days = valid_range_day[sym_prior, s]
            if int(valid_rng_days.sum()) >= min_sess:
                vals = range_frac[sym_prior[valid_rng_days], s, :]
                finite_vals = vals[np.isfinite(vals) & (vals >= 0.0)]
                if finite_vals.size > 0:
                    med_range[d, s] = max(range_floor, float(np.median(finite_vals)))

    return CausalBaselines(
        med_vol=med_vol,
        sigma_idio=sigma_idio,
        med_range=med_range,
        k_bars=k_bars,
        bar_minutes=bar_min,
        dates=dates,
        symbols=symbols,
    )


def _compute_single_day_baselines(
    prior_dates: tuple[str, ...],
    symbols: tuple[str, ...],
    bar_min: int,
    prior_max_bars: np.ndarray,
    prior_ohlcvw: np.ndarray,
    prior_volume: np.ndarray,
    prior_eligible: np.ndarray,
    target_date: str,
    config: ClimaxReversionConfig,
) -> _DayBaselines:
    k_bars = max(1, round(config.horizon_minutes / bar_min))
    p_len, n, b_max, _ = prior_ohlcvw.shape
    med_vol = np.full((n, b_max), np.nan, dtype=np.float64)
    sigma_idio = np.full((n,), np.nan, dtype=np.float64)
    med_range = np.full((n,), np.nan, dtype=np.float64)

    min_sess = config.min_baseline_sessions
    if p_len < min_sess:
        return _DayBaselines(med_vol, sigma_idio, med_range, k_bars, bar_min, target_date, symbols)

    windows = trailing_history_windows(
        (*prior_dates, target_date),
        (target_date,),
        window=config.baseline_window_sessions,
        lag=1,
    )
    prior_idx = windows.indices[0, windows.valid[0]]
    if prior_idx.size < min_sess:
        return _DayBaselines(med_vol, sigma_idio, med_range, k_bars, bar_min, target_date, symbols)

    # Slice strictly to the trailing <= baseline_window_sessions prior days.
    vol_sub = np.asarray(prior_volume[prior_idx], dtype=np.float64).copy()
    high_sub = np.asarray(prior_ohlcvw[prior_idx, ..., 1], dtype=np.float64).copy()
    low_sub = np.asarray(prior_ohlcvw[prior_idx, ..., 2], dtype=np.float64).copy()
    close_sub = np.asarray(prior_ohlcvw[prior_idx, ..., 3], dtype=np.float64).copy()
    mb_sub = np.asarray(prior_max_bars[prior_idx], dtype=np.int64)
    elig_sub = np.asarray(prior_eligible[prior_idx], dtype=np.bool_)

    w_len = prior_idx.size
    closed = np.arange(b_max)[None, :] >= mb_sub[:, None]
    for arr in (vol_sub, high_sub, low_sub, close_sub):
        arr[~elig_sub] = np.nan
        arr[np.broadcast_to(closed[:, None, :], (w_len, n, b_max))] = np.nan

    with np.errstate(divide="ignore", invalid="ignore"):
        range_frac = np.where(
            np.isfinite(high_sub) & np.isfinite(low_sub) & np.isfinite(close_sub) & (close_sub > 0.0),
            (high_sub - low_sub) / close_sub,
            np.nan,
        )
    valid_range_day = np.isfinite(range_frac).any(axis=2)

    res_sum_sq = np.zeros((w_len, n), dtype=np.float64)
    res_count = np.zeros((w_len, n), dtype=np.int64)
    for local_d in range(w_len):
        end_b = int(mb_sub[local_d])
        elig_d = elig_sub[local_d]
        for b in range(k_bars, end_b):
            c_start = close_sub[local_d, :, b - k_bars]
            c_end = close_sub[local_d, :, b]
            for s in range(n):
                if symbols[s] in BENCHMARK_ETFS or not bool(elig_d[s]):
                    continue
                pair = _peer_basket_return(symbols, elig_d, c_start, c_end, s, config.min_peers)
                if pair is None:
                    continue
                basket_ret, stock_ret, _ = pair
                residual = stock_ret - basket_ret
                res_sum_sq[local_d, s] += residual * residual
                res_count[local_d, s] += 1

    sigma_floor = config.sigma_idio_floor_bps / 10_000.0
    range_floor = config.range_scale_floor_bps / 10_000.0
    for s in range(n):
        if symbols[s] in BENCHMARK_ETFS:
            continue
        if symbols[s] == "META" and target_date < META_ISSUER_CUTOVER:
            continue
        sym_mask = elig_sub[:, s]
        if int(sym_mask.sum()) < min_sess:
            continue
        sym_pos = np.flatnonzero(sym_mask)

        v_win = vol_sub[sym_pos, s, :]
        v_pos = np.where(np.isfinite(v_win) & (v_win > 0.0), v_win, np.nan)
        ok_clock = np.isfinite(v_pos).sum(axis=0) >= min_sess
        if bool(ok_clock.any()):
            med_vol[s, ok_clock] = np.nanmedian(v_pos[:, ok_clock], axis=0)

        day_cnt = res_count[sym_pos, s]
        valid_res_days = day_cnt > 0
        if int(valid_res_days.sum()) >= min_sess:
            total_obs = int(day_cnt[valid_res_days].sum())
            rms = math.sqrt(float(res_sum_sq[sym_pos[valid_res_days], s].sum()) / total_obs)
            sigma_idio[s] = max(sigma_floor, rms)

        valid_rng_days = valid_range_day[sym_pos, s]
        if int(valid_rng_days.sum()) >= min_sess:
            vals = range_frac[sym_pos[valid_rng_days], s, :]
            finite_vals = vals[np.isfinite(vals) & (vals >= 0.0)]
            if finite_vals.size > 0:
                med_range[s] = max(range_floor, float(np.median(finite_vals)))

    return _DayBaselines(med_vol, sigma_idio, med_range, k_bars, bar_min, target_date, symbols)


def compute_day_baselines_from_prior(
    view: SessionViewLike,
    config: ClimaxReversionConfig = DEFAULT_CONFIG,
) -> _DayBaselines:
    """Compute strictly lag-1 baselines from ``SessionView.prior_*`` slices."""
    bar_min = _validate_bar_minutes(int(view.bar_minutes))
    symbols = tuple(view.symbols)
    prior_dates = tuple(session_date(d) for d in view.prior_dates)
    if (
        view.prior_max_bars is None
        or view.prior_ohlcvw is None
        or view.prior_volume is None
        or view.prior_eligible_mask is None
    ):
        raise ValueError("SessionView must supply prior_* slices for panel-free residual reversion")
    p_len = len(prior_dates)
    n = len(symbols)
    prior_ohlcvw = np.asarray(view.prior_ohlcvw, dtype=np.float64)
    prior_volume = np.asarray(view.prior_volume, dtype=np.float64)
    prior_max_bars = np.asarray(view.prior_max_bars, dtype=np.int64)
    if (
        prior_ohlcvw.ndim != 4
        or prior_ohlcvw.shape[:2] != (p_len, n)
        or prior_ohlcvw.shape[3] != 5
        or prior_volume.shape != prior_ohlcvw.shape[:3]
        or prior_max_bars.shape != (p_len,)
    ):
        raise ValueError("inconsistent prior_* slice dimensions")
    prior_eligible = _eligible_mask(prior_dates, symbols, np.asarray(view.prior_eligible_mask, dtype=np.bool_))
    return _compute_single_day_baselines(
        prior_dates=prior_dates,
        symbols=symbols,
        bar_min=bar_min,
        prior_max_bars=prior_max_bars,
        prior_ohlcvw=prior_ohlcvw,
        prior_volume=prior_volume,
        prior_eligible=prior_eligible,
        target_date=session_date(view.session_date),
        config=config,
    )


def evaluate_view(
    view: SessionViewLike,
    baselines: CausalBaselines | _DayBaselines,
    config: ClimaxReversionConfig = DEFAULT_CONFIG,
) -> list[SignalProposal]:
    """Evaluate one strictly causal ``SessionView`` and return ranked ``SignalProposal`` items."""
    day_idx = int(view.day_index)
    session = view.session_date
    b = int(view.bar_index)
    max_b = int(view.max_bars)
    bar_min = _validate_bar_minutes(int(view.bar_minutes))
    if bar_min != baselines.bar_minutes:
        raise ValueError("view.bar_minutes does not match precomputed baselines")
    if isinstance(baselines, CausalBaselines):
        if day_idx < 0 or day_idx >= len(baselines.dates) or baselines.dates[day_idx] != session:
            raise ValueError("view session does not match precomputed baselines")
        day_med_vol = baselines.med_vol[day_idx]
        day_sigma_idio = baselines.sigma_idio[day_idx]
        day_med_range = baselines.med_range[day_idx]
    else:
        if baselines.session_date != session:
            raise ValueError("view session does not match day baselines")
        day_med_vol = baselines.med_vol
        day_sigma_idio = baselines.sigma_idio
        day_med_range = baselines.med_range
    if tuple(view.symbols) != baselines.symbols:
        raise ValueError("view symbols do not match precomputed baselines")

    k_bars = baselines.k_bars
    warmup_bars = math.ceil(config.warmup_minutes / bar_min)
    cutoff_bars = math.ceil(config.cutoff_minutes / bar_min)
    max_hold_bars = max(1, config.max_hold_minutes // bar_min)

    # Climax bar b - 1 must be after warmup and have k-bar lookback; entry b + 1 must precede final cutoff.
    if b - 1 < max(warmup_bars, k_bars) or b + 1 >= max_b - cutoff_bars:
        return []

    symbols = tuple(view.symbols)
    elig_raw = np.asarray(view.eligible_mask, dtype=np.bool_)
    elig = elig_raw.copy()
    if session < META_ISSUER_CUTOVER:
        for j, sym in enumerate(symbols):
            if sym == "META":
                elig[j] = False

    open_arr = np.asarray(view.open, dtype=np.float64)
    high_arr = np.asarray(view.high, dtype=np.float64)
    low_arr = np.asarray(view.low, dtype=np.float64)
    close_arr = np.asarray(view.close, dtype=np.float64)
    vwap_arr = np.asarray(view.vwap, dtype=np.float64)
    vol_arr = np.asarray(view.volume, dtype=np.float64)

    expected_cols = b + 1
    if any(arr.shape[1] < expected_cols for arr in (open_arr, high_arr, low_arr, close_arr, vwap_arr, vol_arr)):
        raise ValueError("view bar arrays must cover through bar_index")

    close_k_ext = close_arr[:, b - 1 - k_bars]
    close_ext = close_arr[:, b - 1]
    close_k_conf = close_arr[:, b - k_bars]
    close_conf = close_arr[:, b]

    min_res = config.min_residual_dislocation_bps / 10_000.0
    max_res = config.max_residual_dislocation_bps / 10_000.0
    min_basket = config.min_basket_ret_bps / 10_000.0
    vwap_disc = config.min_vwap_discount_bps / 10_000.0
    min_turn = config.min_confirm_residual_turn_bps / 10_000.0
    min_rem = config.min_remaining_residual_bps / 10_000.0
    stop_buf = config.stop_buffer_bps / 10_000.0
    min_stop = config.min_stop_bps / 10_000.0
    max_stop = config.max_stop_bps / 10_000.0
    min_target = config.min_target_bps / 10_000.0
    max_target = config.max_target_bps / 10_000.0

    tradable = set(int(idx) for idx in view.tradable_indices)
    ranked: list[tuple[tuple[float, float, float, str], SignalProposal]] = []

    for s in sorted(tradable):
        sym = symbols[s]
        if sym in BENCHMARK_ETFS or not bool(elig[s]):
            continue

        # Causal lag-1 baselines.
        sigma = float(day_sigma_idio[s])
        rng_scale = float(day_med_range[s])
        mv_ext = float(day_med_vol[s, b - 1])
        if not (
            math.isfinite(sigma)
            and sigma > 0.0
            and math.isfinite(rng_scale)
            and rng_scale > 0.0
            and math.isfinite(mv_ext)
            and mv_ext > 0.0
        ):
            continue

        o_ext = float(open_arr[s, b - 1])
        h_ext = float(high_arr[s, b - 1])
        l_ext = float(low_arr[s, b - 1])
        c_ext = float(close_ext[s])
        v_ext = float(vwap_arr[s, b - 1])
        q_ext = float(vol_arr[s, b - 1])

        o_conf = float(open_arr[s, b])
        h_conf = float(high_arr[s, b])
        l_conf = float(low_arr[s, b])
        c_conf = float(close_conf[s])
        v_conf = float(vwap_arr[s, b])
        q_conf = float(vol_arr[s, b])

        if not _is_valid_ohlcvw(o_ext, h_ext, l_ext, c_ext, v_ext, q_ext):
            continue
        if not _is_valid_ohlcvw(o_conf, h_conf, l_conf, c_conf, v_conf, q_conf):
            continue

        # Climax bar b - 1: calm peer basket & extreme idiosyncratic downside sweep.
        pair_ext = _peer_basket_return(symbols, elig, close_k_ext, close_ext, s, config.min_peers)
        if pair_ext is None:
            continue
        basket_ext, stock_ext, _ = pair_ext
        res_ext = stock_ext - basket_ext
        if not (basket_ext >= min_basket and basket_ext >= config.basket_crash_share_limit * stock_ext):
            continue
        if res_ext > -min_res or res_ext < -max_res:
            continue
        z_idio = res_ext / sigma
        if z_idio > -config.min_negative_z_idio:
            continue

        # Climax bar b - 1: same-clock RVOL, range expansion, and lower-wick absorption.
        rvol_climax = q_ext / mv_ext
        if rvol_climax < config.min_climax_rvol:
            continue
        bar_range = h_ext - l_ext
        if bar_range <= 0.0 or (bar_range / c_ext) < config.min_climax_range_mult * rng_scale:
            continue
        wick_abs = (min(o_ext, c_ext) - l_ext) / bar_range
        if wick_abs < config.min_wick_absorption:
            continue

        vwap_ext = _session_vwap_at(vwap_arr[s], vol_arr[s], b - 1)
        if vwap_ext is None or c_ext > vwap_ext * (1.0 - vwap_disc):
            continue

        # Confirmation bar b: volume decay, liquidity, higher low, bullish residual turn.
        if q_conf >= q_ext:
            continue
        confirm_dollar_vol = c_conf * q_conf
        if confirm_dollar_vol < config.min_confirm_dollar_volume_usd:
            continue
        if l_conf < l_ext or c_conf <= o_conf or c_conf <= c_ext:
            continue

        pair_1bar = _peer_basket_return(symbols, elig, close_ext, close_conf, s, config.min_peers)
        pair_conf = _peer_basket_return(symbols, elig, close_k_conf, close_conf, s, config.min_peers)
        if pair_1bar is None or pair_conf is None:
            continue
        basket_1bar, stock_1bar, _ = pair_1bar
        basket_conf, stock_conf, basket_kind = pair_conf
        bar1_res = stock_1bar - basket_1bar
        res_conf = stock_conf - basket_conf
        if bar1_res < min_turn or res_conf > -min_rem:
            continue

        vwap_conf = _session_vwap_at(vwap_arr[s], vol_arr[s], b)
        if vwap_conf is None or c_conf >= vwap_conf:
            continue

        # High-edge, low-turnover bracket geometry (computed strictly from bars <= b).
        stop_price = min(l_ext * (1.0 - stop_buf), c_conf * (1.0 - min_stop))
        stop_dist = c_conf - stop_price
        if stop_dist <= 0.0 or (stop_dist / c_conf) > max_stop:
            continue

        sector_target = c_conf * math.exp(-config.reversion_capture_fraction * res_conf)
        target_price = min(sector_target, vwap_conf, c_conf * (1.0 + max_target))
        target_dist = target_price - c_conf
        if target_dist <= 0.0 or (target_dist / c_conf) < min_target:
            continue
        if target_dist < config.min_reward_risk * stop_dist:
            continue

        proposal = SignalProposal(
            symbol_index=s,
            side=1,
            stop_price=float(stop_price),
            target_price=float(target_price),
            score=float(abs(z_idio)),
            tie_breaker=float(rvol_climax),
            dollar_volume=float(confirm_dollar_vol),
            max_hold_bars=max_hold_bars,
            tag=f"climax_absorption_long_{basket_kind}",
        )
        sort_key = (-abs(z_idio), -rvol_climax, -abs(res_conf), sym)
        ranked.append((sort_key, proposal))

    ranked.sort(key=lambda item: item[0])
    return [proposal for _, proposal in ranked]


def evaluate_shock_view(
    view: SessionViewLike,
    config: ShockReversionConfig = DEFAULT_CONFIG,
) -> list[SignalProposal]:
    """Evaluate one strictly causal ``SessionView`` for the frozen v2 peer-residual shock rule."""
    session = session_date(view.session_date)
    b = int(view.bar_index)
    max_b = int(view.max_bars)
    bar_min = _validate_bar_minutes(int(view.bar_minutes))

    k_bars = max(1, round(config.horizon_minutes / bar_min))
    warmup_bars = math.ceil(config.warmup_minutes / bar_min)
    cutoff_bars = math.ceil(config.cutoff_minutes / bar_min)
    max_hold_bars = max(1, config.max_hold_minutes // bar_min)

    if b < max(warmup_bars, k_bars) or b + 1 >= max_b - cutoff_bars:
        return []

    symbols = tuple(view.symbols)
    elig = np.asarray(view.eligible_mask, dtype=np.bool_).copy()
    if session < META_ISSUER_CUTOVER:
        for j, sym in enumerate(symbols):
            if sym == "META":
                elig[j] = False

    open_arr = np.asarray(view.open, dtype=np.float64)
    close_arr = np.asarray(view.close, dtype=np.float64)
    vol_arr = np.asarray(view.volume, dtype=np.float64)

    expected_cols = b + 1
    if any(arr.shape[1] < expected_cols for arr in (open_arr, close_arr, vol_arr)):
        raise ValueError("view bar arrays must cover through bar_index")

    win_start = b - k_bars + 1
    c_start = close_arr[:, b - k_bars]
    c_now = close_arr[:, b]
    o_win = open_arr[:, win_start]

    n_syms = len(symbols)
    valid_ret = elig & np.isfinite(c_start) & (c_start > 0.0) & np.isfinite(c_now) & (c_now > 0.0)
    rets = np.full(n_syms, np.nan, dtype=np.float64)
    for idx in np.flatnonzero(valid_ret):
        rets[idx] = _log_return(float(c_now[idx]), float(c_start[idx]))

    is_peer_pool = valid_ret & np.array([sym not in NON_EQUITY_BENCHMARKS for sym in symbols], dtype=np.bool_)
    if int(is_peer_pool.sum()) < config.min_peers:
        return []

    min_res = config.min_residual_dislocation_bps / 10_000.0
    max_res = config.max_residual_dislocation_bps / 10_000.0
    min_stop = config.min_stop_bps / 10_000.0
    max_stop = config.max_stop_bps / 10_000.0

    tradable = sorted({int(idx) for idx in view.tradable_indices})
    ranked: list[tuple[tuple[float, float, str], SignalProposal]] = []

    for s in tradable:
        sym = symbols[s]
        if sym in BENCHMARK_ETFS or not bool(valid_ret[s]):
            continue
        o_start = float(o_win[s])
        c_end = float(c_now[s])
        if not (math.isfinite(o_start) and o_start > 0.0):
            continue
        if config.require_down_bar and not (c_end < o_start):
            continue

        w_c = close_arr[s, win_start : b + 1]
        w_v = vol_arr[s, win_start : b + 1]
        if not bool((np.isfinite(w_c) & (w_c > 0.0) & np.isfinite(w_v) & (w_v > 0.0)).all()):
            continue
        dvol = float(np.sum(w_c * w_v))
        if not math.isfinite(dvol) or dvol < config.min_dollar_volume_usd:
            continue

        peer_mask = is_peer_pool.copy()
        peer_mask[s] = False
        if int(peer_mask.sum()) < config.min_peers:
            continue
        peer_med = float(np.median(rets[peer_mask]))
        res = float(rets[s]) - peer_med
        if res > -min_res or res < -max_res:
            continue

        stop_frac = min(max_stop, max(min_stop, config.stop_residual_multiple * abs(res)))
        stop_price = c_end * (1.0 - stop_frac)
        target_price = c_end * (1.0 + config.target_reward_risk * stop_frac)
        proposal = SignalProposal(
            symbol_index=s,
            side=1,
            stop_price=float(stop_price),
            target_price=float(target_price),
            score=float(abs(res) * 10_000.0),
            tie_breaker=float(dvol),
            dollar_volume=float(dvol),
            max_hold_bars=max_hold_bars,
            tag="shock_reversion_long_peer_median",
        )
        ranked.append(((-abs(res), -dvol, sym), proposal))

    ranked.sort(key=lambda item: item[0])
    return [proposal for _, proposal in ranked]


def make_residual_reversion_signal(
    panel: CompactPanelLike | DecodedPanel | None = None,
    config: ShockReversionConfig | ClimaxReversionConfig = DEFAULT_CONFIG,
) -> Callable[[SessionViewLike], list[SignalProposal]]:
    """Build a causal ``SessionView -> list[SignalProposal]`` callable.

    For the default frozen v2 ``ShockReversionConfig``, evaluates strictly contemporaneous
    and trailing window bars within each ``SessionView`` (no cross-session baselines).

    For archived v1 ``ClimaxReversionConfig``, when ``panel`` is omitted (primary
    ``one_slot_replay`` contract), lag-1 baselines are derived on demand from
    ``view.prior_*`` slices and cached for the active session/buffer so
    ``verify_one_slot_causality`` recomputes cleanly on mutated copies.
    When ``panel`` is supplied, baselines are precomputed once with ``build_causal_baselines``.
    """
    if isinstance(config, ShockReversionConfig):

        def _shock_signal(view: SessionViewLike) -> list[SignalProposal]:
            return evaluate_shock_view(view, config=config)

        return _shock_signal

    if panel is not None:
        baselines = build_causal_baselines(panel, config=config)

        def _precomputed_signal(view: SessionViewLike) -> list[SignalProposal]:
            return evaluate_view(view, baselines, config=config)

        return _precomputed_signal

    cache_key: tuple[Any, ...] | None = None
    cache_refs: tuple[np.ndarray, np.ndarray, np.ndarray, np.ndarray] | None = None
    cached_day: _DayBaselines | None = None

    def _prior_slice_signal(view: SessionViewLike) -> list[SignalProposal]:
        nonlocal cache_key, cache_refs, cached_day
        if (
            view.prior_ohlcvw is None
            or view.prior_volume is None
            or view.prior_max_bars is None
            or view.prior_eligible_mask is None
        ):
            raise ValueError("SessionView must supply prior_* slices for panel-free residual reversion")
        prior_ohlcvw = np.asarray(view.prior_ohlcvw)
        prior_volume = np.asarray(view.prior_volume)
        prior_max_bars = np.asarray(view.prior_max_bars)
        prior_eligible_mask = np.asarray(view.prior_eligible_mask)
        prior_dates = tuple(view.prior_dates)
        key = (
            int(view.day_index),
            view.session_date,
            prior_dates,
            int(prior_ohlcvw.ctypes.data),
            prior_ohlcvw.shape,
            int(prior_volume.ctypes.data),
            prior_volume.shape,
            int(prior_max_bars.ctypes.data),
            prior_max_bars.shape,
            hashlib.blake2b(np.ascontiguousarray(prior_max_bars).tobytes(), digest_size=16).digest(),
            int(prior_eligible_mask.ctypes.data),
            prior_eligible_mask.shape,
            hashlib.blake2b(np.ascontiguousarray(prior_eligible_mask).tobytes(), digest_size=16).digest(),
        )
        if key != cache_key or cached_day is None:
            cached_day = compute_day_baselines_from_prior(view, config=config)
            cache_key = key
            # Retain references for the single cached entry so freed buffer addresses cannot ABA-collide.
            cache_refs = (prior_ohlcvw, prior_volume, prior_max_bars, prior_eligible_mask)
        _ = cache_refs
        return evaluate_view(view, cached_day, config=config)

    return _prior_slice_signal


def verify_catalog_dev_file(path: str | Path, expected_sha256: str | None = None) -> tuple[str, str]:
    """Verify a local dataset file against ``bayn_research.harness.catalog`` before deserialization.

    Streams raw file bytes to compute SHA-256 without invoking ``np.load`` or inspecting filenames.
    Rejects ``s3://`` URIs, missing files, mismatched digests, unregistered digests, and any
    catalog entry marked sealed or mixed.
    """
    from bayn_research.harness.catalog import CATALOG

    raw_path = str(path)
    if raw_path.startswith(("s3://", "s3:/")):
        raise PermissionError("residual_reversion CLI only accepts locally staged catalog DEV files, not s3:// URIs")
    file_path = Path(path)
    if not file_path.is_file():
        raise FileNotFoundError(f"dataset file not found: {file_path}")

    with file_path.open("rb") as stream:
        digest = hashlib.file_digest(stream, "sha256").hexdigest()

    if expected_sha256 is not None:
        if _SHA256_HEX_RE.fullmatch(expected_sha256) is None:
            raise ValueError("expected_sha256 must be a lowercase 64-hex SHA-256 digest")
        if digest != expected_sha256:
            raise ValueError(f"SHA-256 mismatch for {file_path}: expected {expected_sha256}, got {digest}")

    for catalog_key, entry in CATALOG.items():
        if entry.sha256 == digest:
            if entry.sealed:
                raise PermissionError(
                    f"catalog entry {catalog_key!r} ({digest}) is sealed or mixed and barred from discovery"
                )
            if not entry.uri.endswith(".npz"):
                raise PermissionError(f"catalog entry {catalog_key!r} ({digest}) is not a compact .npz panel")
            return catalog_key, digest

    raise PermissionError(f"dataset SHA-256 {digest} is not registered in bayn_research.harness.catalog")


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("dataset", type=str, help="locally staged DEV compact .npz panel path")
    parser.add_argument("--sha256", help="optional expected lowercase 64-hex SHA-256 digest")
    parser.add_argument(
        "--candidate",
        choices=("v2", "v1"),
        default="v2",
        help="signal version to run (default: v2 shock-residual-reversion; v1 preserves #45 archive)",
    )
    parser.add_argument("--bar-minutes", type=int, help="override inferred bar duration in minutes")
    parser.add_argument("--include-trades", action="store_true", help="include per-trade audit records in JSON output")
    parser.add_argument("--verify-causality", action="store_true", help="run future-perturbation causality audit")
    parser.add_argument(
        "--max-notional-usd",
        type=float,
        default=18_000.0,
        help="maximum position notional USD (default: 18000; pass 18554.60 for v50 20%% of $92,773 NAV)",
    )
    parser.add_argument(
        "--max-stop-risk-usd",
        type=float,
        default=65.0,
        help="maximum planned stop risk USD per trade (default: 65; pass 166.9914 for v50 18bp of $92,773 NAV)",
    )
    parser.add_argument(
        "--strict-unpriced-exit",
        action="store_true",
        help="raise on missing flatten bar instead of recording UNPRICED_MISSING_EXIT",
    )
    args = parser.parse_args()

    catalog_key, verified_sha256 = verify_catalog_dev_file(args.dataset, args.sha256)

    try:
        from .one_slot_replay import (  # type: ignore[import-not-found]
            OneSlotReplayConfig,
            load_compact_panel,
            run_one_slot_replay,
            verify_one_slot_causality,
        )
    except ImportError as exc:
        raise RuntimeError("bayn_research.intraday.one_slot_replay is required to run residual_reversion CLI") from exc

    rules: ShockReversionConfig | ClimaxReversionConfig = DEFAULT_CONFIG if args.candidate == "v2" else V1_CONFIG
    replay_config = OneSlotReplayConfig(
        max_notional_usd=args.max_notional_usd,
        max_stop_risk_usd=args.max_stop_risk_usd,
        strict_unpriced_exit=args.strict_unpriced_exit,
    )
    panel = load_compact_panel(
        args.dataset,
        verified_sha256,
        bar_minutes=args.bar_minutes,
    )
    signal_fn = make_residual_reversion_signal(config=rules)
    report = run_one_slot_replay(
        panel,
        signal_fn,
        replay_config,
        strategy_name=rules.schema_version,
        rules_hash=rules_hash(rules),
        include_trades=args.include_trades,
    )
    report["catalog_entry"] = catalog_key
    report["rules"] = asdict(rules)
    if args.verify_causality:
        report["causality_check"] = verify_one_slot_causality(panel, signal_fn, replay_config)
    print(json.dumps(report, allow_nan=False, sort_keys=True))


if __name__ == "__main__":
    main()
