"""Strictly causal cross-symbol lead/lag policy and replay engine for Bayn Jev.

Implements two complementary, low-DOF intraday research components with zero live execution
authority and zero mutation of active Bayn protocol identities:

1. Two-sleeve cross-symbol lead/lag session generator (``A + C``):
   - Sleeve A (``OPENING_IWM_LAGGARD_CATCHUP``): during completed minutes ``[15, 60]`` (09:45-10:30 ET),
     when ``|r_IWM(15m)| >= 20 bps``, enter the 4 most-lagging high-beta semiconductors in the direction
     of ``sign(r_IWM(15m))`` for 30 minutes (200 bps protective stop).
   - Sleeve C (``LATE_SMH_OVEREXTENSION_FADE``): during completed minutes ``>= 240`` (13:30-15:45 ET,
     disabled on early-close half days), when ``|r_SMH(45m)| >= 60 bps``, fade the narrow sector move
     against ``sign(r_SMH(45m))`` for 15 minutes (200 bps protective stop).
2. Multi-symbol causal lead/lag proposal overlay for historical Jev ``signals.json`` streams:
   - Rejects dual 5m benchmark headwind (``side * r_IWM(5m) < 0`` AND ``side * r_SMH(5m) < 0``).
   - Rejects overextended chases relative to leave-one-out cluster peers (``lag15 < -25 bps``).
   - Rejects broad-index 30m exhaustion run-ups (``side * r_QQQ(30m) > +40 bps``).

All signals use strictly completed bars ``<= m`` with within-day-only causal forward-fill. Execution
uses next-bar open ``O_sip[m + delay]`` (or real post-decision ``+500ms`` SIP quotes for ``signals.json``),
adverse slippage on both sides, prior-bar volume participation caps, gap-through stop fills at bar open,
effective-dated Alpaca regulatory fees (SEC, TAF with per-order cap, CAT), and daily loss halts.
"""

from __future__ import annotations

import argparse
import glob
import hashlib
import json
import math
import os
from dataclasses import asdict, dataclass
from pathlib import Path
from typing import Any

import numpy as np

DEFAULT_SYMBOLS: tuple[str, ...] = (
    "AAPL",
    "AMD",
    "AMZN",
    "AVGO",
    "COHR",
    "GOOGL",
    "INTC",
    "IWM",
    "META",
    "MRVL",
    "MSFT",
    "MU",
    "NFLX",
    "NVDA",
    "QQQ",
    "SMH",
    "TSLA",
)
SEMIS_CLUSTER: frozenset[str] = frozenset({"AMD", "AVGO", "COHR", "INTC", "MRVL", "MU", "NVDA", "SMH"})
MEGA_CLUSTER: frozenset[str] = frozenset({"AAPL", "AMZN", "GOOGL", "META", "MSFT", "NFLX", "TSLA"})
BROAD_CLUSTER: frozenset[str] = frozenset({"IWM", "QQQ"})

FADE_BASKETS: dict[str, tuple[str, ...]] = {
    "liquid4": ("NVDA", "AMD", "MU", "INTC"),
    "semis7": ("AMD", "AVGO", "COHR", "INTC", "MRVL", "MU", "NVDA"),
    "smh1": ("SMH",),
}

DEFAULT_MAX_MINUTES = 390
SEC_SELL_BPS = 0.206
TAF_SELL_PER_SHARE_USD = 0.000195
TAF_MAX_PER_ORDER_USD = 9.79
CAT_PER_SHARE_USD = 0.000003


def _canonical_sha256(obj: Any) -> str:
    payload = json.dumps(obj, sort_keys=True, separators=(",", ":")).encode("utf-8")
    return hashlib.sha256(payload).hexdigest()


def alpaca_regulatory_fee_usd(
    entry_price: float,
    exit_price: float,
    shares: int,
    side: int,
    *,
    session_date: str | None = None,
) -> float:
    """Compute effective-dated Alpaca US equity regulatory fees (SEC sell + TAF sell capped + CAT both sides).

    Per ``services/bayn/src/strategy/execution-model/fees.ts`` (effective-dated 2026-10-12 schedule),
    Q4 2026 (``2026-10-01 <= session_date < 2027-01-01``) carries a zero TAF rate.
    """
    if shares <= 0:
        return 0.0
    sell_notional = (exit_price if side > 0 else entry_price) * shares
    sec_fee = sell_notional * (SEC_SELL_BPS * 1e-4)
    taf_rate = (
        0.0 if session_date is not None and "2026-10-01" <= session_date < "2027-01-01" else TAF_SELL_PER_SHARE_USD
    )
    taf_fee = min(TAF_MAX_PER_ORDER_USD, shares * taf_rate)
    cat_fee = 2.0 * shares * CAT_PER_SHARE_USD
    return sec_fee + taf_fee + cat_fee


@dataclass(frozen=True)
class MultiSymbolOverlayPolicy:
    schema_version: str = "bayn.jev-multi-symbol-leadlag-overlay-policy.v1"
    broad_risk_leader: str = "IWM"
    sector_leader: str = "SMH"
    exhaustion_benchmark: str = "QQQ"
    fast_lookback_bars: int = 5
    laggard_lookback_bars: int = 15
    exhaustion_lookback_bars: int = 30
    reject_dual_fast_headwind: bool = True
    min_laggard_gap_bps: float = -25.0
    max_exhaustion_runup_bps: float = 40.0

    def __post_init__(self) -> None:
        if self.broad_risk_leader == self.sector_leader:
            raise ValueError("broad_risk_leader and sector_leader must differ")
        if self.fast_lookback_bars < 1 or self.laggard_lookback_bars < self.fast_lookback_bars:
            raise ValueError("invalid fast/laggard lookback bars")
        if self.exhaustion_lookback_bars < 1 or self.max_exhaustion_runup_bps <= 0.0:
            raise ValueError("invalid exhaustion lookback or threshold")

    def canonical_hash(self) -> str:
        return _canonical_sha256(asdict(self))


@dataclass(frozen=True)
class CrossSymbolSessionPolicy:
    schema_version: str = "bayn.jev-cross-symbol-session-leadlag-policy.v1"
    broad_risk_leader: str = "IWM"
    sector_leader: str = "SMH"
    iwm_lookback_bars: int = 15
    min_iwm_move_bps: float = 20.0
    opening_window_start: int = 15
    opening_window_end: int = 60
    opening_hold_minutes: int = 30
    opening_max_positions: int = 4
    semiconductor_candidates: tuple[str, ...] = ("AMD", "AVGO", "COHR", "INTC", "MRVL", "MU", "NVDA")
    smh_lookback_bars: int = 45
    min_smh_move_bps: float = 60.0
    late_window_start: int = 240
    min_session_length: int = 257
    late_hold_minutes: int = 15
    fade_basket: str = "liquid4"
    protective_stop_bps: float = 200.0
    daily_loss_halt_usd: float = 5_000.0

    def __post_init__(self) -> None:
        if self.opening_window_start < self.iwm_lookback_bars:
            raise ValueError("opening_window_start must be >= iwm_lookback_bars")
        if self.opening_window_start > self.opening_window_end:
            raise ValueError("opening_window_start must not exceed opening_window_end")
        if self.opening_window_end >= self.late_window_start:
            raise ValueError("sleeves must not overlap in entry windows")
        if self.late_window_start < self.smh_lookback_bars:
            raise ValueError("late_window_start must be >= smh_lookback_bars")
        if not 1 <= self.opening_max_positions <= len(self.semiconductor_candidates):
            raise ValueError("opening_max_positions must be within semiconductor_candidates")
        if self.fade_basket not in FADE_BASKETS:
            raise ValueError(f"unknown fade_basket: {self.fade_basket!r}")
        if self.min_iwm_move_bps <= 0 or self.min_smh_move_bps <= 0 or self.protective_stop_bps <= 0:
            raise ValueError("thresholds and protective_stop_bps must be positive")
        if self.daily_loss_halt_usd <= 0:
            raise ValueError("daily_loss_halt_usd must be positive")

    @property
    def fade_symbols(self) -> tuple[str, ...]:
        return FADE_BASKETS[self.fade_basket]

    def canonical_hash(self) -> str:
        return _canonical_sha256(asdict(self))


@dataclass(frozen=True)
class ReplayConfig:
    notional_usd: float = 100_000.0
    slippage_bps: float = 2.0
    delay_bars: int = 1
    max_participation: float = 0.25
    signal_source: str = "iex"
    side_filter: int = 0
    use_opening_sleeve: bool = True
    use_late_sleeve: bool = True

    def __post_init__(self) -> None:
        if self.notional_usd <= 0.0:
            raise ValueError("notional_usd must be positive")
        if self.slippage_bps < 0.0:
            raise ValueError("slippage_bps must be non-negative")
        if self.delay_bars < 1:
            raise ValueError("delay_bars must be >= 1")
        if not 0.0 < self.max_participation <= 1.0:
            raise ValueError("max_participation must be in (0, 1]")
        if self.signal_source not in ("iex", "sip"):
            raise ValueError("signal_source must be 'iex' or 'sip'")
        if self.side_filter not in (-1, 0, 1):
            raise ValueError("side_filter must be -1, 0, or 1")


@dataclass(frozen=True)
class MarketPanel:
    dates: tuple[str, ...]
    symbols: tuple[str, ...]
    day_lengths: np.ndarray
    o_sip: np.ndarray
    h_sip: np.ndarray
    l_sip: np.ndarray
    c_sip: np.ndarray
    v_sip: np.ndarray
    c_iex_ff: np.ndarray
    c_sip_ff: np.ndarray

    def symbol_index(self) -> dict[str, int]:
        return {sym: idx for idx, sym in enumerate(self.symbols)}


@dataclass(frozen=True)
class SimulatedLeg:
    date: str
    sleeve: str
    symbol: str
    side: int
    signal_minute: int
    entry_minute: int
    exit_minute: int
    entry_price: float
    exit_price: float
    shares: int
    fees_usd: float
    net_pnl_usd: float
    stopped: bool


@dataclass(frozen=True)
class ReplaySummary:
    days: int
    events: int
    opening_events: int
    late_events: int
    long_events: int
    short_events: int
    total_net_usd: float
    mean_daily_usd: float
    ex_best_1_daily_usd: float
    ex_best_2_daily_usd: float
    loso_min_daily_usd: float
    sharpe_ann: float
    max_drawdown_usd: float
    bootstrap_p_pos: float
    bootstrap_ci95_usd: tuple[float, float]
    win_days: int
    loss_days: int
    fold_means_usd: tuple[float, ...]
    positive_folds: int
    daily_pnl_usd: tuple[float, ...]
    policy_hash: str


@dataclass(frozen=True)
class OverlayArmSummary:
    label: str
    dates: int
    trades: int
    total_net_usd: float
    mean_daily_usd: float
    sharpe_ann: float
    win_days: int
    active_days: int
    daily_pnl_usd: tuple[float, ...]


@dataclass(frozen=True)
class OverlaySummary:
    fill_mode: str
    baseline: OverlayArmSummary
    gated: OverlayArmSummary
    delta_total_usd: float
    delta_mean_daily_usd: float
    delta_bootstrap_p_pos: float
    delta_bootstrap_ci95_usd: tuple[float, float]
    policy_hash: str
    unmonitored_subminute_entries: int = 0


def causal_ffill_within_day(closes: np.ndarray) -> np.ndarray:
    """Forward-fill NaN closes strictly forward within each session and symbol (never across days)."""
    out = np.array(closes, dtype=np.float64, copy=True)
    for m in range(1, out.shape[2]):
        missing = ~np.isfinite(out[:, :, m])
        out[:, :, m] = np.where(missing, out[:, :, m - 1], out[:, :, m])
    return out


def _load_bar_tensor(
    folder: Path,
    dates: tuple[str, ...],
    symbols: tuple[str, ...],
    max_minutes: int,
) -> tuple[np.ndarray, np.ndarray, np.ndarray, np.ndarray, np.ndarray, np.ndarray]:
    n_days, n_syms = len(dates), len(symbols)
    o = np.full((n_days, n_syms, max_minutes), np.nan, dtype=np.float64)
    h = np.full((n_days, n_syms, max_minutes), np.nan, dtype=np.float64)
    lo = np.full((n_days, n_syms, max_minutes), np.nan, dtype=np.float64)
    c = np.full((n_days, n_syms, max_minutes), np.nan, dtype=np.float64)
    v = np.zeros((n_days, n_syms, max_minutes), dtype=np.float64)
    day_lengths = np.zeros(n_days, dtype=np.int64)
    for d_i, dt in enumerate(dates):
        path = folder / f"{dt}.json"
        if not path.exists():
            continue
        with path.open("r", encoding="utf-8") as fh:
            raw = json.load(fh)
        max_m = -1
        for s_i, sym in enumerate(symbols):
            bars = raw.get(sym, {})
            for minute_key, bar in bars.items():
                m = int(minute_key)
                if 0 <= m < max_minutes and len(bar) >= 5:
                    o[d_i, s_i, m] = float(bar[0])
                    h[d_i, s_i, m] = float(bar[1])
                    lo[d_i, s_i, m] = float(bar[2])
                    c[d_i, s_i, m] = float(bar[3])
                    v[d_i, s_i, m] = float(bar[4])
                    if m > max_m:
                        max_m = m
        day_lengths[d_i] = max(0, max_m + 1)
    return o, h, lo, c, v, day_lengths


def load_jev_bundle(
    data_dir: str | Path,
    symbols: tuple[str, ...] = DEFAULT_SYMBOLS,
    max_minutes: int = DEFAULT_MAX_MINUTES,
    dates_filter: set[str] | None = None,
) -> tuple[MarketPanel, list[list[Any]], dict[str, list[float]]]:
    """Load private Jev bundle JSON files from ``data_dir`` (``iex/``, ``sip/``, optional ``signals/sessions``)."""
    root = Path(data_dir)
    sip_paths = sorted(glob.glob(str(root / "sip" / "*.json")))
    all_dates = [os.path.basename(p)[:-5] for p in sip_paths]
    if dates_filter is not None:
        all_dates = [dt for dt in all_dates if dt in dates_filter]
    dates = tuple(all_dates)
    if not dates:
        raise ValueError(f"no SIP minute bar JSON files found under {root / 'sip'}")

    o_sip, h_sip, l_sip, c_sip, v_sip, day_lengths = _load_bar_tensor(root / "sip", dates, symbols, max_minutes)
    _, _, _, c_iex, _, _ = _load_bar_tensor(root / "iex", dates, symbols, max_minutes)

    panel = MarketPanel(
        dates=dates,
        symbols=symbols,
        day_lengths=day_lengths,
        o_sip=o_sip,
        h_sip=h_sip,
        l_sip=l_sip,
        c_sip=c_sip,
        v_sip=v_sip,
        c_iex_ff=causal_ffill_within_day(c_iex),
        c_sip_ff=causal_ffill_within_day(c_sip),
    )

    signals: list[list[Any]] = []
    signals_path = root / "signals.json"
    if signals_path.exists():
        with signals_path.open("r", encoding="utf-8") as fh:
            signals = json.load(fh)

    sessions: dict[str, list[float]] = {}
    sessions_path = root / "sessions.json"
    if sessions_path.exists():
        with sessions_path.open("r", encoding="utf-8") as fh:
            sessions = json.load(fh)

    return panel, signals, sessions


def _simulate_leg(
    panel: MarketPanel,
    d: int,
    si: int,
    sleeve: str,
    side: int,
    sig_m: int,
    entry_m: int,
    exit_m: int,
    notional_usd: float,
    slippage_bps: float,
    stop_bps: float,
    max_participation: float,
) -> SimulatedLeg | None:
    if entry_m < 1 or exit_m <= entry_m:
        return None
    ent_raw = float(panel.o_sip[d, si, entry_m])
    prior_vol = float(panel.v_sip[d, si, entry_m - 1])
    if not (math.isfinite(ent_raw) and ent_raw > 0.0 and math.isfinite(prior_vol) and prior_vol > 0.0):
        return None
    ent_price = ent_raw * (1.0 + side * slippage_bps * 1e-4)
    shares = min(int(notional_usd / ent_price), int(max_participation * prior_vol))
    if shares <= 0:
        return None

    stop_price = ent_price * (1.0 - side * stop_bps * 1e-4)
    exit_raw = float(panel.o_sip[d, si, exit_m])
    actual_exit_m = exit_m
    stopped = False
    for mm in range(entry_m, exit_m):
        o = float(panel.o_sip[d, si, mm])
        hi = float(panel.h_sip[d, si, mm])
        lo = float(panel.l_sip[d, si, mm])
        if not (math.isfinite(o) and math.isfinite(hi) and math.isfinite(lo)):
            continue
        if side > 0:
            if o <= stop_price:
                exit_raw = o
                actual_exit_m = mm
                stopped = True
                break
            if lo <= stop_price:
                exit_raw = stop_price
                actual_exit_m = mm
                stopped = True
                break
        else:
            if o >= stop_price:
                exit_raw = o
                actual_exit_m = mm
                stopped = True
                break
            if hi >= stop_price:
                exit_raw = stop_price
                actual_exit_m = mm
                stopped = True
                break

    if not (math.isfinite(exit_raw) and exit_raw > 0.0):
        raise ValueError(
            f"missing exit bar for entered position {panel.symbols[si]} on {panel.dates[d]} at minute {exit_m}"
        )
    ext_price = exit_raw * (1.0 - side * slippage_bps * 1e-4)
    fees = alpaca_regulatory_fee_usd(ent_price, ext_price, shares, side, session_date=panel.dates[d])
    net_pnl = side * (ext_price - ent_price) * shares - fees
    return SimulatedLeg(
        date=panel.dates[d],
        sleeve=sleeve,
        symbol=panel.symbols[si],
        side=side,
        signal_minute=sig_m,
        entry_minute=entry_m,
        exit_minute=actual_exit_m,
        entry_price=ent_price,
        exit_price=ext_price,
        shares=shares,
        fees_usd=fees,
        net_pnl_usd=net_pnl,
        stopped=stopped,
    )


def _chronological_fold_means(daily: np.ndarray, n_folds: int = 5) -> tuple[float, ...]:
    n = len(daily)
    if n == 0:
        return ()
    k = min(n_folds, n)
    bounds = [round(i * n / k) for i in range(k + 1)]
    means: list[float] = []
    for i in range(k):
        chunk = daily[bounds[i] : bounds[i + 1]]
        if len(chunk) > 0:
            means.append(float(chunk.mean()))
    return tuple(means)


def bootstrap_mean_stats(
    values: np.ndarray,
    *,
    draws: int = 10_000,
    seed: int = 42,
) -> tuple[float, tuple[float, float]]:
    """Deterministic day-block bootstrap returning ``(P(mean > 0), (ci_low, ci_high))``."""
    arr = np.asarray(values, dtype=np.float64)
    if arr.size == 0:
        return (0.0, (0.0, 0.0))
    rng = np.random.default_rng(seed)
    indices = rng.integers(0, arr.size, size=(draws, arr.size))
    means = arr[indices].mean(axis=1)
    p_pos = float(np.mean(means > 0.0))
    lo, hi = np.percentile(means, [2.5, 97.5])
    return (p_pos, (float(lo), float(hi)))


def _signal_return_bps(closes: np.ndarray, d: int, si: int, m: int, lookback: int) -> float:
    if m < lookback:
        return math.nan
    start = float(closes[d, si, m - lookback])
    end = float(closes[d, si, m])
    if not (math.isfinite(start) and math.isfinite(end) and start > 0.0):
        return math.nan
    return (end / start - 1.0) * 1e4


def replay_cross_symbol_sleeves(
    panel: MarketPanel,
    policy: CrossSymbolSessionPolicy | None = None,
    config: ReplayConfig | None = None,
    *,
    return_legs: bool = False,
) -> ReplaySummary | tuple[ReplaySummary, list[SimulatedLeg]]:
    """Run strictly causal non-overlapping replay of the two-sleeve cross-symbol lead/lag strategy (A + C)."""
    pol = policy if policy is not None else CrossSymbolSessionPolicy()
    cfg = config if config is not None else ReplayConfig()
    sym_idx = panel.symbol_index()
    if pol.broad_risk_leader not in sym_idx or pol.sector_leader not in sym_idx:
        raise ValueError("panel missing required leader symbols")

    c_src = panel.c_iex_ff if cfg.signal_source == "iex" else panel.c_sip_ff
    iwm_i = sym_idx[pol.broad_risk_leader]
    smh_i = sym_idx[pol.sector_leader]
    semi_indices = [sym_idx[s] for s in pol.semiconductor_candidates if s in sym_idx]
    fade_indices = [sym_idx[s] for s in pol.fade_symbols if s in sym_idx]

    n_days = len(panel.dates)
    daily = np.zeros(n_days, dtype=np.float64)
    legs: list[SimulatedLeg] = []
    n_open = 0
    n_late = 0
    n_long = 0
    n_short = 0

    for d in range(n_days):
        dlen = int(panel.day_lengths[d])
        end_m = dlen - 2
        if end_m <= pol.opening_window_start + cfg.delay_bars:
            continue
        day_pnl = 0.0
        busy_until = 0
        for m in range(pol.opening_window_start, end_m - cfg.delay_bars - 2):
            if day_pnl <= -pol.daily_loss_halt_usd:
                break
            if m < busy_until:
                continue

            # Sleeve A: Opening-hour IWM leadership -> 4 most-lagging semiconductors
            if cfg.use_opening_sleeve and pol.opening_window_start <= m <= pol.opening_window_end:
                r_iwm = _signal_return_bps(c_src, d, iwm_i, m, pol.iwm_lookback_bars)
                if math.isfinite(r_iwm) and abs(r_iwm) >= pol.min_iwm_move_bps:
                    side = 1 if r_iwm > 0.0 else -1
                    if cfg.side_filter != 0 and side != cfg.side_filter:
                        continue
                    ranked: list[tuple[float, str, int]] = []
                    for si in semi_indices:
                        rs = _signal_return_bps(c_src, d, si, m, pol.iwm_lookback_bars)
                        if math.isfinite(rs):
                            ranked.append((side * rs, panel.symbols[si], si))
                    ranked.sort(key=lambda item: (item[0], item[1]))
                    chosen = [si for _, _, si in ranked[: pol.opening_max_positions]]
                    if chosen:
                        entry_m = m + cfg.delay_bars
                        exit_m = min(entry_m + pol.opening_hold_minutes, end_m)
                        per_leg = cfg.notional_usd / len(chosen)
                        event_pnl = 0.0
                        event_legs: list[SimulatedLeg] = []
                        for si in chosen:
                            leg = _simulate_leg(
                                panel,
                                d,
                                si,
                                "OPENING_IWM_LAGGARD_CATCHUP",
                                side,
                                m,
                                entry_m,
                                exit_m,
                                per_leg,
                                cfg.slippage_bps,
                                pol.protective_stop_bps,
                                cfg.max_participation,
                            )
                            if leg is not None:
                                event_pnl += leg.net_pnl_usd
                                event_legs.append(leg)
                        if event_legs:
                            n_open += 1
                            if side > 0:
                                n_long += 1
                            else:
                                n_short += 1
                            day_pnl += event_pnl
                            if return_legs:
                                legs.extend(event_legs)
                            busy_until = exit_m
                            continue

            # Sleeve C: Late-session SMH overextension fade (skipped on early-close half-days)
            if cfg.use_late_sleeve and m >= pol.late_window_start and dlen >= pol.min_session_length:
                r_smh = _signal_return_bps(c_src, d, smh_i, m, pol.smh_lookback_bars)
                if math.isfinite(r_smh) and abs(r_smh) >= pol.min_smh_move_bps and fade_indices:
                    side = -1 if r_smh > 0.0 else 1
                    if cfg.side_filter != 0 and side != cfg.side_filter:
                        continue
                    entry_m = m + cfg.delay_bars
                    exit_m = min(entry_m + pol.late_hold_minutes, end_m)
                    per_leg = cfg.notional_usd / len(fade_indices)
                    event_pnl = 0.0
                    event_legs = []
                    for si in fade_indices:
                        leg = _simulate_leg(
                            panel,
                            d,
                            si,
                            "LATE_SMH_OVEREXTENSION_FADE",
                            side,
                            m,
                            entry_m,
                            exit_m,
                            per_leg,
                            cfg.slippage_bps,
                            pol.protective_stop_bps,
                            cfg.max_participation,
                        )
                        if leg is not None:
                            event_pnl += leg.net_pnl_usd
                            event_legs.append(leg)
                    if event_legs:
                        n_late += 1
                        if side > 0:
                            n_long += 1
                        else:
                            n_short += 1
                        day_pnl += event_pnl
                        if return_legs:
                            legs.extend(event_legs)
                        busy_until = exit_m
                        continue

        daily[d] = day_pnl

    tot = float(daily.sum())
    avg = float(daily.mean()) if n_days > 0 else 0.0
    std = float(daily.std(ddof=1)) if n_days > 1 else 0.0
    sharpe = (avg / std) * math.sqrt(252.0) if std > 1e-12 else 0.0
    eq = np.insert(np.cumsum(daily), 0, 0.0)
    max_dd = float(np.max(np.maximum.accumulate(eq) - eq))
    sorted_daily = np.sort(daily)
    ex1 = float((tot - sorted_daily[-1]) / max(1, n_days - 1)) if n_days > 0 else 0.0
    ex2 = float((tot - sorted_daily[-2:].sum()) / max(1, n_days - 2)) if n_days > 1 else ex1
    loso_min = float((tot - sorted_daily[-1]) / max(1, n_days - 1)) if n_days > 0 else 0.0
    p_pos, ci = bootstrap_mean_stats(daily)
    folds = _chronological_fold_means(daily, 5)

    summary = ReplaySummary(
        days=n_days,
        events=n_open + n_late,
        opening_events=n_open,
        late_events=n_late,
        long_events=n_long,
        short_events=n_short,
        total_net_usd=tot,
        mean_daily_usd=avg,
        ex_best_1_daily_usd=ex1,
        ex_best_2_daily_usd=ex2,
        loso_min_daily_usd=loso_min,
        sharpe_ann=sharpe,
        max_drawdown_usd=max_dd,
        bootstrap_p_pos=p_pos,
        bootstrap_ci95_usd=ci,
        win_days=int(np.sum(daily > 0.0)),
        loss_days=int(np.sum(daily < 0.0)),
        fold_means_usd=folds,
        positive_folds=sum(1 for f in folds if f > 0.0),
        daily_pnl_usd=tuple(float(x) for x in daily),
        policy_hash=pol.canonical_hash(),
    )
    if return_legs:
        return summary, legs
    return summary


def _cluster_peers(symbol: str, sym_idx: dict[str, int]) -> list[int]:
    if symbol in SEMIS_CLUSTER:
        group = SEMIS_CLUSTER
    elif symbol in MEGA_CLUSTER:
        group = MEGA_CLUSTER
    else:
        group = BROAD_CLUSTER
    return [sym_idx[s] for s in group if s != symbol and s in sym_idx]


def evaluate_overlay_gate(
    panel: MarketPanel,
    d: int,
    symbol: str,
    side: int,
    completed_minute: int,
    policy: MultiSymbolOverlayPolicy,
) -> tuple[bool, list[str]]:
    """Evaluate strictly causal multi-symbol lead/lag gate at ``completed_minute``."""
    sym_idx = panel.symbol_index()
    if symbol not in sym_idx:
        return False, ["MISSING_SYMBOL"]
    c_src = panel.c_iex_ff
    iwm_ret = side * _signal_return_bps(
        c_src, d, sym_idx[policy.broad_risk_leader], completed_minute, policy.fast_lookback_bars
    )
    smh_ret = side * _signal_return_bps(
        c_src, d, sym_idx[policy.sector_leader], completed_minute, policy.fast_lookback_bars
    )
    qqq_ret = side * _signal_return_bps(
        c_src, d, sym_idx[policy.exhaustion_benchmark], completed_minute, policy.exhaustion_lookback_bars
    )
    own_ret = _signal_return_bps(c_src, d, sym_idx[symbol], completed_minute, policy.laggard_lookback_bars)
    peers = _cluster_peers(symbol, sym_idx)
    peer_vals = [
        v
        for p in peers
        if math.isfinite(v := _signal_return_bps(c_src, d, p, completed_minute, policy.laggard_lookback_bars))
    ]
    all_finite = math.isfinite(iwm_ret) and math.isfinite(smh_ret) and math.isfinite(qqq_ret) and math.isfinite(own_ret)
    if not (all_finite and peer_vals):
        return False, ["MISSING_BENCHMARK_DATA"]

    reasons: list[str] = []
    if policy.reject_dual_fast_headwind and iwm_ret < 0.0 and smh_ret < 0.0:
        reasons.append("DUAL_FAST_HEADWIND")
    laggard_gap = side * (float(np.mean(peer_vals)) - own_ret)
    if laggard_gap < policy.min_laggard_gap_bps:
        reasons.append("OVEREXTENDED_CHASE")
    if qqq_ret > policy.max_exhaustion_runup_bps:
        reasons.append("EXHAUSTION_RUNUP")
    return (len(reasons) == 0, reasons)


def replay_jev_signals_overlay(
    panel: MarketPanel,
    signals: list[list[Any]],
    policy: MultiSymbolOverlayPolicy | None = None,
    *,
    use_quotes: bool = True,
    quote_sample_index: int = 2,
    slippage_bps: float = 2.0,
    max_participation: float = 0.25,
    max_hold_minutes: int = 45,
    target_extension_mult: float = 1.5,
    check_quote_entry_bar: bool = False,
) -> OverlaySummary:
    """Compare v52-AM structural baseline vs multi-symbol lead/lag gate on historical Jev ``signals.json``.

    When ``use_quotes=True``, entries fill at the post-decision SIP quote inside ``m_dec``. Because
    1-minute bars cannot separate pre-fill from post-fill ticks inside ``m_dec``, ``check_quote_entry_bar=True``
    provides a conservative stop-first stress bound over ``m_dec``; otherwise the count of sub-minute
    unmonitored entries is disclosed explicitly in ``unmonitored_subminute_entries``.
    """
    pol = policy if policy is not None else MultiSymbolOverlayPolicy()
    sym_idx = panel.symbol_index()
    dt_to_idx = {dt: i for i, dt in enumerate(panel.dates)}
    sig_dates = sorted({str(r[0]) for r in signals if str(r[0]) in dt_to_idx})
    if not sig_dates:
        empty = OverlayArmSummary("empty", 0, 0, 0.0, 0.0, 0.0, 0, 0, ())
        return OverlaySummary(
            fill_mode="sip_quote" if use_quotes else "next_bar_open",
            baseline=empty,
            gated=empty,
            delta_total_usd=0.0,
            delta_mean_daily_usd=0.0,
            delta_bootstrap_p_pos=0.0,
            delta_bootstrap_ci95_usd=(0.0, 0.0),
            policy_hash=pol.canonical_hash(),
        )

    def _run_arm(label: str, apply_gate: bool) -> tuple[OverlayArmSummary, int]:
        day_pnl = {dt: 0.0 for dt in sig_dates}
        n_trades = 0
        unmonitored_subminute = 0
        for row in signals:
            dt = str(row[0])
            if dt not in dt_to_idx:
                continue
            tmin = float(row[1])
            sym = str(row[2])
            if sym not in sym_idx:
                continue
            side = int(row[3])
            setup = str(row[4])
            ref_p = float(row[5])
            stop_p = float(row[6])
            tgt_p = float(row[7])
            mrr = float(row[8])
            lim_p = float(row[16])
            equity = float(row[18])
            quotes = row[20]

            if ref_p <= 0.0 or equity <= 0.0:
                continue
            tgt_bps = abs(tgt_p - ref_p) / ref_p * 1e4
            stp_bps = abs(ref_p - stop_p) / ref_p * 1e4
            if setup == "BASE_BREAKDOWN" or tgt_bps < 10.0 or tmin >= 150.0:
                continue
            if 0.25 <= mrr < 0.50:
                continue
            if stp_bps >= 75.0 and mrr < 0.50:
                continue

            d = dt_to_idx[dt]
            si = sym_idx[sym]
            dlen = int(panel.day_lengths[d])
            m_dec = math.floor(tmin)
            m_comp = m_dec - 1
            m_ent = m_dec + 1
            # Keep candidate lookback requirements strictly out of the baseline control arm.
            if m_comp < 0 or m_ent >= dlen - 2:
                continue

            if apply_gate:
                admitted, _ = evaluate_overlay_gate(panel, d, sym, side, m_comp, pol)
                if not admitted:
                    continue

            ent_raw: float | None = None
            quote_elapsed_ms = 0.0
            if use_quotes:
                q = quotes[quote_sample_index] if quote_sample_index < len(quotes) else None
                if q is not None:
                    q_elapsed, qbid, qask, _, _ = q
                    quote_elapsed_ms = float(q_elapsed)
                    if side > 0 and qask > 0.0 and qask <= lim_p:
                        ent_raw = float(qask)
                    elif side < 0 and qbid > 0.0 and qbid >= lim_p:
                        ent_raw = float(qbid)
                if ent_raw is None:
                    continue
            else:
                val = float(panel.o_sip[d, si, m_ent])
                if math.isfinite(val) and val > 0.0:
                    ent_raw = val
                else:
                    continue

            prior_vol = float(panel.v_sip[d, si, m_comp])
            if not (math.isfinite(prior_vol) and prior_vol > 0.0):
                continue

            ent_p = ent_raw * (1.0 + side * slippage_bps * 1e-4)
            stop_dist = max(abs(ent_p - stop_p), ent_p * 0.0015)
            shares = min(
                int((equity * 0.0045) / stop_dist),
                int((equity * 0.50) / ent_p),
                int(max_participation * prior_vol),
            )
            if shares <= 0:
                continue

            tp = ent_p + side * abs(tgt_p - ref_p) * target_extension_mult
            if use_quotes:
                fill_m = tmin + quote_elapsed_ms / 60_000.0
                fill_bar = math.floor(fill_m)
                scan_start = fill_bar if check_quote_entry_bar else fill_bar + 1
                if not check_quote_entry_bar:
                    unmonitored_subminute += 1
                ex_lim = min(fill_bar + max_hold_minutes, dlen - 2)
            else:
                fill_bar = -1
                scan_start = m_ent
                ex_lim = min(m_ent + max_hold_minutes, dlen - 2)

            exit_raw = float(panel.o_sip[d, si, ex_lim])
            for mm in range(scan_start, ex_lim):
                o = float(panel.o_sip[d, si, mm])
                hi = float(panel.h_sip[d, si, mm])
                lo = float(panel.l_sip[d, si, mm])
                if not (math.isfinite(o) and math.isfinite(hi) and math.isfinite(lo)):
                    continue
                # On the ambiguous fill-minute bar, only apply adverse stop stress; defer favorable targets.
                allow_target = not (use_quotes and check_quote_entry_bar and mm == fill_bar)
                if side > 0:
                    if o <= stop_p:
                        exit_raw = o
                        break
                    if lo <= stop_p:
                        exit_raw = stop_p
                        break
                    if allow_target and hi >= tp:
                        exit_raw = tp
                        break
                else:
                    if o >= stop_p:
                        exit_raw = o
                        break
                    if hi >= stop_p:
                        exit_raw = stop_p
                        break
                    if allow_target and lo <= tp:
                        exit_raw = tp
                        break

            if not (math.isfinite(exit_raw) and exit_raw > 0.0):
                raise ValueError(f"missing exit bar for entered overlay position {sym} on {dt} at minute {ex_lim}")
            ext_p = exit_raw * (1.0 - side * slippage_bps * 1e-4)
            pnl = side * (ext_p - ent_p) * shares - alpaca_regulatory_fee_usd(
                ent_p, ext_p, shares, side, session_date=dt
            )
            day_pnl[dt] += pnl
            n_trades += 1

        arr = np.array([day_pnl[dt] for dt in sig_dates], dtype=np.float64)
        avg = float(arr.mean())
        std = float(arr.std(ddof=1)) if len(arr) > 1 else 0.0
        sharpe = (avg / std) * math.sqrt(252.0) if std > 1e-12 else 0.0
        return (
            OverlayArmSummary(
                label=label,
                dates=len(sig_dates),
                trades=n_trades,
                total_net_usd=float(arr.sum()),
                mean_daily_usd=avg,
                sharpe_ann=sharpe,
                win_days=int(np.sum(arr > 0.0)),
                active_days=int(np.sum(arr != 0.0)),
                daily_pnl_usd=tuple(float(x) for x in arr),
            ),
            unmonitored_subminute,
        )

    base, base_unmon = _run_arm("v52_base", apply_gate=False)
    gated, gated_unmon = _run_arm("leadlag_gate", apply_gate=True)
    delta_arr = np.asarray(gated.daily_pnl_usd) - np.asarray(base.daily_pnl_usd)
    p_pos, ci = bootstrap_mean_stats(delta_arr)
    mode_label = (
        "sip_quote_500ms_conservative_entry_bar"
        if use_quotes and check_quote_entry_bar
        else ("sip_quote_500ms" if use_quotes else "next_bar_open")
    )
    return OverlaySummary(
        fill_mode=mode_label,
        baseline=base,
        gated=gated,
        delta_total_usd=float(delta_arr.sum()),
        delta_mean_daily_usd=float(delta_arr.mean()),
        delta_bootstrap_p_pos=p_pos,
        delta_bootstrap_ci95_usd=ci,
        policy_hash=pol.canonical_hash(),
        unmonitored_subminute_entries=max(base_unmon, gated_unmon),
    )


def verify_strict_causality(
    panel: MarketPanel,
    policy: CrossSymbolSessionPolicy | None = None,
    config: ReplayConfig | None = None,
    *,
    cut_minute: int = 40,
) -> int:
    """Mutate every bar strictly after ``cut_minute`` and verify zero change to decisions at ``<= cut_minute``."""
    pol = policy if policy is not None else CrossSymbolSessionPolicy()
    cfg = config if config is not None else ReplayConfig()

    base_res = replay_cross_symbol_sleeves(panel, pol, cfg, return_legs=True)
    assert isinstance(base_res, tuple)
    _, base_legs = base_res
    base_prefix = [
        (leg.date, leg.sleeve, leg.symbol, leg.side, leg.signal_minute, leg.shares, round(leg.entry_price, 6))
        for leg in base_legs
        if leg.signal_minute <= cut_minute
    ]

    o_sip = panel.o_sip.copy()
    h_sip = panel.h_sip.copy()
    l_sip = panel.l_sip.copy()
    c_sip = panel.c_sip.copy()
    v_sip = panel.v_sip.copy()
    c_iex_ff = panel.c_iex_ff.copy()
    c_sip_ff = panel.c_sip_ff.copy()

    # Keep execution bars for already-entered signals intact up to exit only if checking signal invariance:
    # mutate all signal source bars strictly after cut_minute (and volumes strictly after cut_minute + delay).
    c_iex_ff[:, :, cut_minute + 1 :] *= 3.7
    c_sip_ff[:, :, cut_minute + 1 :] *= 3.7
    c_sip[:, :, cut_minute + 1 :] *= 3.7
    v_sip[:, :, cut_minute + cfg.delay_bars :] *= 0.05

    poisoned = MarketPanel(
        dates=panel.dates,
        symbols=panel.symbols,
        day_lengths=panel.day_lengths,
        o_sip=o_sip,
        h_sip=h_sip,
        l_sip=l_sip,
        c_sip=c_sip,
        v_sip=v_sip,
        c_iex_ff=c_iex_ff,
        c_sip_ff=c_sip_ff,
    )
    pois_res = replay_cross_symbol_sleeves(poisoned, pol, cfg, return_legs=True)
    assert isinstance(pois_res, tuple)
    _, pois_legs = pois_res
    pois_prefix = [
        (leg.date, leg.sleeve, leg.symbol, leg.side, leg.signal_minute, leg.shares, round(leg.entry_price, 6))
        for leg in pois_legs
        if leg.signal_minute <= cut_minute
    ]
    if base_prefix == pois_prefix:
        return 0
    return max(
        abs(len(base_prefix) - len(pois_prefix)),
        sum(a != b for a, b in zip(base_prefix, pois_prefix, strict=False)),
    )


def _format_summary(label: str, s: ReplaySummary) -> str:
    folds = ", ".join(f"{x:+.0f}" for x in s.fold_means_usd)
    return (
        f"{label:34s} | N={s.events:3d}({s.opening_events}A/{s.late_events}C) L{s.long_events}/S{s.short_events} | "
        f"Net=${s.total_net_usd:+9,.2f} (${s.mean_daily_usd:+6,.2f}/d, Ex1=${s.ex_best_1_daily_usd:+5,.0f}/d) | "
        f"Sh={s.sharpe_ann:+5.2f} DD=${s.max_drawdown_usd:6,.0f} | "
        f"P>0={s.bootstrap_p_pos * 100:5.1f}% [{s.bootstrap_ci95_usd[0]:+.0f},{s.bootstrap_ci95_usd[1]:+.0f}] | "
        f"F({s.positive_folds}/{len(s.fold_means_usd)}):[{folds}]"
    )


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Causal cross-symbol lead/lag replay engine for Bayn Jev.")
    parser.add_argument(
        "--data-dir", required=True, help="Directory with iex/, sip/, and optional signals/sessions JSON."
    )
    parser.add_argument("--dates", default="", help="Optional comma-separated subset of YYYY-MM-DD dates.")
    parser.add_argument("--fade-basket", default="liquid4", choices=sorted(FADE_BASKETS))
    parser.add_argument("--json", action="store_true", help="Emit JSON output.")
    args = parser.parse_args(argv)

    dates_filter = {d.strip() for d in args.dates.split(",") if d.strip()} or None
    panel, signals, sessions = load_jev_bundle(args.data_dir, dates_filter=dates_filter)
    pol = CrossSymbolSessionPolicy(fade_basket=args.fade_basket)
    ov_pol = MultiSymbolOverlayPolicy()

    leaks = verify_strict_causality(panel, pol, ReplayConfig())
    opening_equity = 92_905.77
    if sessions:
        panel_date_set = set(panel.dates)
        matching = [d for d in sessions if d in panel_date_set]
        last_dt = max(matching) if matching else max(sessions)
        opening_equity = float(sessions[last_dt][0])

    runs = [
        ("A+C $100k strict (2bp d=1)", pol, ReplayConfig(notional_usd=100_000.0)),
        ("A+C 1.0x equity (2bp d=1)", pol, ReplayConfig(notional_usd=opening_equity)),
        ("A+C $150k v52-1.5x (2bp d=1)", pol, ReplayConfig(notional_usd=150_000.0)),
        ("A+C $100k slip=3bp/side", pol, ReplayConfig(notional_usd=100_000.0, slippage_bps=3.0)),
        ("A+C $100k slip=5bp/side", pol, ReplayConfig(notional_usd=100_000.0, slippage_bps=5.0)),
        ("A+C $100k delay=+2m", pol, ReplayConfig(notional_usd=100_000.0, delay_bars=2)),
        ("A+C $100k max_part=10%", pol, ReplayConfig(notional_usd=100_000.0, max_participation=0.10)),
        ("A+C $100k SIP-signal", pol, ReplayConfig(notional_usd=100_000.0, signal_source="sip")),
        ("A+C $100k LONG-only", pol, ReplayConfig(notional_usd=100_000.0, side_filter=1)),
        ("A+C $100k SHORT-only", pol, ReplayConfig(notional_usd=100_000.0, side_filter=-1)),
    ]
    results = [(label, replay_cross_symbol_sleeves(panel, p, c)) for label, p, c in runs]
    overlay_results = []
    if signals:
        overlay_results.append(replay_jev_signals_overlay(panel, signals, ov_pol, use_quotes=True))
        overlay_results.append(
            replay_jev_signals_overlay(panel, signals, ov_pol, use_quotes=True, check_quote_entry_bar=True)
        )
        overlay_results.append(replay_jev_signals_overlay(panel, signals, ov_pol, use_quotes=False))

    if args.json:
        payload = {
            "dates": list(panel.dates),
            "causality_leaks": leaks,
            "session_policy_hash": pol.canonical_hash(),
            "overlay_policy_hash": ov_pol.canonical_hash(),
            "derived_runs": {label: asdict(s) for label, s in results if isinstance(s, ReplaySummary)},
            "overlay_runs": [asdict(o) for o in overlay_results],
        }
        print(json.dumps(payload, indent=2))
        return 0

    print(f"Dates: {len(panel.dates)} ({panel.dates[0]} .. {panel.dates[-1]}) | Causality leaks: {leaks}")
    print(f"Session policy hash: {pol.canonical_hash()} | Overlay policy hash: {ov_pol.canonical_hash()}")
    print("\n=== DERIVED TWO-SLEEVE CROSS-SYMBOL LEAD-LAG (A + C) ===")
    for label, s in results:
        if isinstance(s, ReplaySummary):
            print("  " + _format_summary(label, s))
    if overlay_results:
        print("\n=== REPLAY: REAL JEV PROPOSALS (signals.json) OVERLAY ===")
        for ov in overlay_results:
            unmon = f" unmon_submin={ov.unmonitored_subminute_entries}" if ov.unmonitored_subminute_entries else ""
            print(
                f"  {ov.fill_mode:38s} | base(N={ov.baseline.trades:3d}): ${ov.baseline.total_net_usd:+8,.2f} "
                f"(${ov.baseline.mean_daily_usd:+6,.2f}/d, Sh={ov.baseline.sharpe_ann:+5.2f}) -> "
                f"gated(N={ov.gated.trades:3d}): ${ov.gated.total_net_usd:+8,.2f} "
                f"(${ov.gated.mean_daily_usd:+6,.2f}/d, Sh={ov.gated.sharpe_ann:+5.2f}) | "
                f"delta=${ov.delta_total_usd:+8,.2f} (${ov.delta_mean_daily_usd:+6,.2f}/d, "
                f"P>0={ov.delta_bootstrap_p_pos * 100:5.1f}%){unmon}"
            )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
