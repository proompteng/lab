"""Strictly causal two-sleeve intraday volatility expansion opportunity engine.

Offline research and candidate-generation module only. No broker, database,
inference, or deployment clients, and no mutations to active Jev protocols.

Sleeves:
1. ``ORB30_GAP`` - Gap-aligned 30-minute opening-range volatility expansion
   breakout across all 17 v52 symbols (10:00-12:30 ET), bounded ATR10 stop,
   inverse-stop-distance risk-parity sizing.
2. ``PWR_REV`` - Power-hour cross-sectional institutional unwind reversion
   across the 14 single-name v52 equities (15:00-15:55 ET, full sessions only),
   dollar-neutral pairs ranked by ATR10-normalized multi-horizon extension.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import math
import random
from collections.abc import Sequence
from dataclasses import asdict, dataclass
from pathlib import Path
from typing import Any

V52_SYMBOLS: tuple[str, ...] = (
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

V52_CLUSTERS: dict[str, str] = {
    "AMD": "SEMICONDUCTORS",
    "AVGO": "SEMICONDUCTORS",
    "COHR": "SEMICONDUCTORS",
    "INTC": "SEMICONDUCTORS",
    "MRVL": "SEMICONDUCTORS",
    "MU": "SEMICONDUCTORS",
    "NVDA": "SEMICONDUCTORS",
    "SMH": "SEMICONDUCTORS",
    "AAPL": "MEGACAP_TECH",
    "AMZN": "MEGACAP_TECH",
    "GOOGL": "MEGACAP_TECH",
    "META": "MEGACAP_TECH",
    "MSFT": "MEGACAP_TECH",
    "NFLX": "MEGACAP_TECH",
    "TSLA": "MEGACAP_TECH",
    "IWM": "BROAD_INDEX",
    "QQQ": "BROAD_INDEX",
}

V52_ETF_SYMBOLS: frozenset[str] = frozenset({"IWM", "QQQ", "SMH"})
V52_SINGLE_NAME_EQUITIES: tuple[str, ...] = tuple(sym for sym in V52_SYMBOLS if sym not in V52_ETF_SYMBOLS)

SCHEMA_VERSION = "bayn.jev.volatility-expansion-policy.v1"

Bar = tuple[float, float, float, float, float]  # (open, high, low, close, volume)


def _is_finite_pos(value: float) -> bool:
    return math.isfinite(value) and value > 0.0


def _validate_bar(bar: Bar | None) -> bool:
    if bar is None:
        return False
    op, hi, lo, cl, vol = bar
    return (
        math.isfinite(op)
        and op > 0.0
        and math.isfinite(hi)
        and math.isfinite(lo)
        and math.isfinite(cl)
        and math.isfinite(vol)
    )


@dataclass(frozen=True)
class VolatilityExpansionPolicy:
    schema_version: str = SCHEMA_VERSION
    orb_enabled: bool = True
    orb_window_minutes: int = 30
    orb_gap_min_bps: float = 50.0
    orb_entry_end_minute: int = 180
    orb_hold_minutes: int = 120
    orb_stop_atr_mult: float = 0.50
    orb_min_stop_bps: float = 50.0
    orb_max_stop_bps: float = 250.0
    orb_risk_budget_bps: float = 90.0
    pwr_enabled: bool = True
    pwr_checkpoint_minute: int = 329
    pwr_pairs: int = 2
    pwr_leg_weight: float = 0.375
    pwr_stop_atr_mult: float = 1.0
    pwr_min_stop_bps: float = 100.0
    pwr_max_stop_bps: float = 500.0
    pwr_min_session_minutes: int = 385
    atr_lookback_days: int = 10
    max_concurrent_positions: int = 4
    max_gross_weight: float = 1.50
    max_position_weight: float = 0.50
    max_same_direction_per_cluster: int = 2
    halt_drawdown_bps: float = 180.0
    flatten_minutes_before_close: int = 5

    def __post_init__(self) -> None:
        if self.schema_version != SCHEMA_VERSION:
            raise ValueError(f"Unsupported schema_version: {self.schema_version!r}")
        if self.orb_window_minutes < 1 or self.orb_window_minutes >= 180:
            raise ValueError("orb_window_minutes must be in [1, 179]")
        if self.orb_gap_min_bps < 0.0 or not math.isfinite(self.orb_gap_min_bps):
            raise ValueError("orb_gap_min_bps must be finite and >= 0")
        if self.orb_entry_end_minute < self.orb_window_minutes:
            raise ValueError("orb_entry_end_minute must be >= orb_window_minutes")
        if self.orb_hold_minutes < 1:
            raise ValueError("orb_hold_minutes must be >= 1")
        if self.orb_stop_atr_mult <= 0.0 or not math.isfinite(self.orb_stop_atr_mult):
            raise ValueError("orb_stop_atr_mult must be finite and > 0")
        if not (0.0 < self.orb_min_stop_bps <= self.orb_max_stop_bps):
            raise ValueError("orb_min_stop_bps must be > 0 and <= orb_max_stop_bps")
        if self.orb_risk_budget_bps <= 0.0 or not math.isfinite(self.orb_risk_budget_bps):
            raise ValueError("orb_risk_budget_bps must be finite and > 0")
        if self.pwr_checkpoint_minute < self.orb_window_minutes:
            raise ValueError("pwr_checkpoint_minute must be >= orb_window_minutes")
        if self.pwr_pairs < 1 or 2 * self.pwr_pairs > len(V52_SINGLE_NAME_EQUITIES):
            raise ValueError("pwr_pairs must fit inside V52_SINGLE_NAME_EQUITIES")
        if self.pwr_leg_weight <= 0.0 or not math.isfinite(self.pwr_leg_weight):
            raise ValueError("pwr_leg_weight must be finite and > 0")
        if self.pwr_stop_atr_mult <= 0.0 or not math.isfinite(self.pwr_stop_atr_mult):
            raise ValueError("pwr_stop_atr_mult must be finite and > 0")
        if not (0.0 < self.pwr_min_stop_bps <= self.pwr_max_stop_bps):
            raise ValueError("pwr_min_stop_bps must be > 0 and <= pwr_max_stop_bps")
        if self.pwr_min_session_minutes < 210:
            raise ValueError("pwr_min_session_minutes must be >= 210")
        if self.atr_lookback_days < 1:
            raise ValueError("atr_lookback_days must be >= 1")
        if self.max_concurrent_positions < 1 or self.max_concurrent_positions > len(V52_SYMBOLS):
            raise ValueError("max_concurrent_positions must be in [1, len(V52_SYMBOLS)]")
        if self.max_gross_weight <= 0.0 or not math.isfinite(self.max_gross_weight):
            raise ValueError("max_gross_weight must be finite and > 0")
        if self.max_position_weight <= 0.0 or not math.isfinite(self.max_position_weight):
            raise ValueError("max_position_weight must be finite and > 0")
        if self.max_position_weight > self.max_gross_weight:
            raise ValueError("max_position_weight cannot exceed max_gross_weight")
        if self.pwr_enabled and self.pwr_leg_weight > self.max_position_weight:
            raise ValueError("pwr_leg_weight cannot exceed max_position_weight")
        if (
            self.max_same_direction_per_cluster < 1
            or self.max_same_direction_per_cluster > self.max_concurrent_positions
        ):
            raise ValueError("max_same_direction_per_cluster must be in [1, max_concurrent_positions]")
        if self.halt_drawdown_bps <= 0.0 or not math.isfinite(self.halt_drawdown_bps):
            raise ValueError("halt_drawdown_bps must be finite and > 0")
        if self.flatten_minutes_before_close < 1:
            raise ValueError("flatten_minutes_before_close must be >= 1")

    def canonical_hash(self) -> str:
        payload = json.dumps(asdict(self), sort_keys=True, separators=(",", ":")).encode("utf-8")
        return hashlib.sha256(payload).hexdigest()


@dataclass(frozen=True)
class ReplayExecutionConfig:
    slip_bps: float = 2.0
    latency_bars: int = 1
    participation_cap: float = 0.25
    signal_source: str = "iex"
    default_equity_usd: float = 92_958.59
    sec_fee_per_million: float = 27.80
    cat_fee_per_share: float = 0.0000265
    taf_fee_per_share: float = 0.000166
    taf_cap_usd: float = 8.30

    def __post_init__(self) -> None:
        if self.slip_bps < 0.0 or not math.isfinite(self.slip_bps):
            raise ValueError("slip_bps must be finite and >= 0")
        if self.latency_bars < 1:
            raise ValueError("latency_bars must be >= 1")
        if not (0.0 < self.participation_cap <= 1.0):
            raise ValueError("participation_cap must be in (0, 1]")
        if self.signal_source not in ("iex", "sip"):
            raise ValueError("signal_source must be 'iex' or 'sip'")
        if not _is_finite_pos(self.default_equity_usd):
            raise ValueError("default_equity_usd must be finite and > 0")
        if self.sec_fee_per_million < 0.0 or not math.isfinite(self.sec_fee_per_million):
            raise ValueError("sec_fee_per_million must be finite and >= 0")
        if self.cat_fee_per_share < 0.0 or not math.isfinite(self.cat_fee_per_share):
            raise ValueError("cat_fee_per_share must be finite and >= 0")
        if self.taf_fee_per_share < 0.0 or not math.isfinite(self.taf_fee_per_share):
            raise ValueError("taf_fee_per_share must be finite and >= 0")
        if self.taf_cap_usd < 0.0 or not math.isfinite(self.taf_cap_usd):
            raise ValueError("taf_cap_usd must be finite and >= 0")


V52_STRICT_RP45_POLICY = VolatilityExpansionPolicy(
    orb_risk_budget_bps=45.0,
    max_concurrent_positions=4,
    max_gross_weight=1.50,
    max_position_weight=0.50,
    max_same_direction_per_cluster=2,
    pwr_pairs=2,
    pwr_leg_weight=0.375,
    halt_drawdown_bps=180.0,
)

V52_STRICT_RP90_POLICY = VolatilityExpansionPolicy(
    orb_risk_budget_bps=90.0,
    max_concurrent_positions=4,
    max_gross_weight=1.50,
    max_position_weight=0.50,
    max_same_direction_per_cluster=2,
    pwr_pairs=2,
    pwr_leg_weight=0.375,
    halt_drawdown_bps=180.0,
)

REGT_INTRADAY_3X_50CAP_POLICY = VolatilityExpansionPolicy(
    orb_risk_budget_bps=120.0,
    max_concurrent_positions=6,
    max_gross_weight=3.00,
    max_position_weight=0.50,
    max_same_direction_per_cluster=4,
    pwr_pairs=3,
    pwr_leg_weight=0.50,
    halt_drawdown_bps=300.0,
)

REGT_INTRADAY_3X_2PAIR_POLICY = VolatilityExpansionPolicy(
    orb_risk_budget_bps=120.0,
    max_concurrent_positions=6,
    max_position_weight=0.75,
    max_gross_weight=3.00,
    max_same_direction_per_cluster=4,
    pwr_pairs=2,
    pwr_leg_weight=0.75,
    halt_drawdown_bps=300.0,
)

POLICY_PRESETS: dict[str, VolatilityExpansionPolicy] = {
    "v52-strict-rp45": V52_STRICT_RP45_POLICY,
    "v52-strict-rp90": V52_STRICT_RP90_POLICY,
    "regt-3x-50cap": REGT_INTRADAY_3X_50CAP_POLICY,
    "regt-3x-2pair": REGT_INTRADAY_3X_2PAIR_POLICY,
}


@dataclass(frozen=True)
class SignalEvent:
    date: str
    decision_bar: int
    fill_bar: int
    symbol: str
    side: int
    sleeve: str
    score: float


@dataclass(frozen=True)
class SimulatedTrade:
    date: str
    symbol: str
    side: int
    sleeve: str
    decision_bar: int
    entry_bar: int
    exit_bar: int
    shares: int
    entry_price: float
    exit_price: float
    notional_usd: float
    gross_pnl_usd: float
    fees_usd: float
    net_pnl_usd: float
    return_bps: float
    exit_reason: str


@dataclass(frozen=True)
class DailyReplayResult:
    date: str
    opening_equity_usd: float
    session_len: int
    net_pnl_usd: float
    gross_pnl_usd: float
    fees_usd: float
    trade_count: int
    halted: bool


@dataclass(frozen=True)
class SessionDayData:
    date: str
    session_len: int
    opening_equity_usd: float | None
    iex: dict[str, dict[int, Bar]]
    sip: dict[str, dict[int, Bar]]


@dataclass(frozen=True)
class ReplaySummary:
    policy_hash: str
    eval_dates: tuple[str, ...]
    daily_results: tuple[DailyReplayResult, ...]
    trades: tuple[SimulatedTrade, ...]
    signals: tuple[SignalEvent, ...]
    total_net_pnl_usd: float
    total_gross_pnl_usd: float
    total_fees_usd: float
    mean_daily_pnl_usd: float
    sharpe_annualized: float
    max_drawdown_usd: float
    win_rate: float
    long_net_pnl_usd: float
    short_net_pnl_usd: float
    orb_net_pnl_usd: float
    pwr_net_pnl_usd: float
    positive_days: int
    active_days: int
    ex_best_day_mean_usd: float


def compute_regulatory_fees(
    shares: int,
    entry_price: float,
    exit_price: float,
    side: int,
    cfg: ReplayExecutionConfig,
) -> float:
    if shares <= 0:
        return 0.0
    cat = 2.0 * shares * cfg.cat_fee_per_share
    sell_notional = shares * (exit_price if side == 1 else entry_price)
    sec = sell_notional * cfg.sec_fee_per_million / 1_000_000.0
    taf = min(shares * cfg.taf_fee_per_share, cfg.taf_cap_usd)
    return cat + sec + taf


def _parse_symbol_bars(raw: dict[str, Any]) -> dict[str, dict[int, Bar]]:
    parsed: dict[str, dict[int, Bar]] = {}
    for sym, bars_raw in raw.items():
        if sym not in V52_CLUSTERS or not isinstance(bars_raw, dict):
            continue
        sym_bars: dict[int, Bar] = {}
        for m_str, vals in bars_raw.items():
            if not isinstance(vals, (list, tuple)) or len(vals) < 5:
                continue
            m = int(m_str)
            bar: Bar = (
                float(vals[0]),
                float(vals[1]),
                float(vals[2]),
                float(vals[3]),
                float(vals[4]),
            )
            if _validate_bar(bar):
                sym_bars[m] = bar
        parsed[sym] = sym_bars
    return parsed


def load_session_bundle(data_dir: str | Path) -> list[SessionDayData]:
    """Load chronological IEX/SIP 1m bar files and optional sessions.json equities."""
    root = Path(data_dir)
    sip_dir = root / "sip"
    iex_dir = root / "iex"
    if not sip_dir.is_dir() or not iex_dir.is_dir():
        raise FileNotFoundError(f"Expected sip/ and iex/ directories under {root}")

    sessions_meta: dict[str, float] = {}
    sessions_path = root / "sessions.json"
    if sessions_path.is_file():
        raw_meta = json.loads(sessions_path.read_text(encoding="utf-8"))
        for date_str, vals in raw_meta.items():
            if isinstance(vals, list) and vals and _is_finite_pos(float(vals[0])):
                sessions_meta[str(date_str)] = float(vals[0])

    sip_dates = {p.stem for p in sip_dir.glob("*.json")}
    iex_dates = {p.stem for p in iex_dir.glob("*.json")}
    dates = sorted(sip_dates & iex_dates)
    if not dates:
        raise ValueError(f"No overlapping IEX/SIP date files found under {root}")

    bundle: list[SessionDayData] = []
    for date_str in dates:
        sip_raw = json.loads((sip_dir / f"{date_str}.json").read_text(encoding="utf-8"))
        iex_raw = json.loads((iex_dir / f"{date_str}.json").read_text(encoding="utf-8"))
        sip_bars = _parse_symbol_bars(sip_raw)
        iex_bars = _parse_symbol_bars(iex_raw)
        max_m = max(
            (m for bars in sip_bars.values() for m in bars),
            default=-1,
        )
        session_len = max_m + 1 if max_m >= 0 else 0
        bundle.append(
            SessionDayData(
                date=date_str,
                session_len=session_len,
                opening_equity_usd=sessions_meta.get(date_str),
                iex=iex_bars,
                sip=sip_bars,
            )
        )
    return bundle


def _day_summary_stats(
    day_bars: dict[str, dict[int, Bar]],
    session_len: int,
) -> tuple[dict[str, float], dict[str, float], dict[str, float]]:
    open0: dict[str, float] = {}
    day_rng: dict[str, float] = {}
    last_close: dict[str, float] = {}

    for sym in V52_SYMBOLS:
        bars = day_bars.get(sym)
        if not bars:
            continue
        o0 = math.nan
        if 0 in bars and _is_finite_pos(bars[0][0]):
            o0 = bars[0][0]
        else:
            for m0 in range(1, 5):
                if m0 in bars and _is_finite_pos(bars[m0][0]):
                    o0 = bars[m0][0]
                    break
        if _is_finite_pos(o0):
            open0[sym] = o0

        hi = -math.inf
        lo = math.inf
        last_m = -1
        lc = math.nan
        for m, bar in bars.items():
            if m >= session_len:
                continue
            if bar[1] > hi:
                hi = bar[1]
            if bar[2] < lo:
                lo = bar[2]
            if m > last_m:
                last_m = m
                lc = bar[3]
        if last_m >= 0 and _is_finite_pos(lc):
            last_close[sym] = lc
        if _is_finite_pos(o0) and math.isfinite(hi) and math.isfinite(lo) and hi >= lo:
            day_rng[sym] = (hi - lo) / o0

    return open0, day_rng, last_close


def _sample_std(values: Sequence[float]) -> float:
    n = len(values)
    if n < 2:
        return 0.0
    mean = sum(values) / n
    var = sum((x - mean) ** 2 for x in values) / (n - 1)
    return math.sqrt(var)


def _summarize_replay(
    policy: VolatilityExpansionPolicy,
    daily_results: list[DailyReplayResult],
    trades: list[SimulatedTrade],
    signals: list[SignalEvent],
) -> ReplaySummary:
    pnls = [r.net_pnl_usd for r in daily_results]
    n_days = len(pnls)
    total_net = sum(pnls)
    total_gross = sum(r.gross_pnl_usd for r in daily_results)
    total_fees = sum(r.fees_usd for r in daily_results)
    mean_daily = total_net / n_days if n_days > 0 else 0.0
    std_daily = _sample_std(pnls)
    sharpe = (mean_daily / std_daily * math.sqrt(252.0)) if std_daily > 0.0 else 0.0

    cum = 0.0
    peak = 0.0
    max_dd = 0.0
    for pnl in pnls:
        cum += pnl
        if cum > peak:
            peak = cum
        dd = peak - cum
        if dd > max_dd:
            max_dd = dd

    win_rate = sum(1 for t in trades if t.net_pnl_usd > 0.0) / len(trades) if trades else 0.0
    long_net = sum(t.net_pnl_usd for t in trades if t.side == 1)
    short_net = sum(t.net_pnl_usd for t in trades if t.side == -1)
    orb_net = sum(t.net_pnl_usd for t in trades if t.sleeve == "ORB30_GAP")
    pwr_net = sum(t.net_pnl_usd for t in trades if t.sleeve == "PWR_REV")
    positive_days = sum(1 for p in pnls if p > 0.0)
    active_days = sum(1 for r in daily_results if r.trade_count > 0)
    ex_best_mean = (total_net - max(pnls)) / (n_days - 1) if n_days > 1 else mean_daily

    return ReplaySummary(
        policy_hash=policy.canonical_hash(),
        eval_dates=tuple(r.date for r in daily_results),
        daily_results=tuple(daily_results),
        trades=tuple(trades),
        signals=tuple(signals),
        total_net_pnl_usd=total_net,
        total_gross_pnl_usd=total_gross,
        total_fees_usd=total_fees,
        mean_daily_pnl_usd=mean_daily,
        sharpe_annualized=sharpe,
        max_drawdown_usd=max_dd,
        win_rate=win_rate,
        long_net_pnl_usd=long_net,
        short_net_pnl_usd=short_net,
        orb_net_pnl_usd=orb_net,
        pwr_net_pnl_usd=pwr_net,
        positive_days=positive_days,
        active_days=active_days,
        ex_best_day_mean_usd=ex_best_mean,
    )


def run_chronological_replay(
    sessions_data: Sequence[SessionDayData],
    policy: VolatilityExpansionPolicy = V52_STRICT_RP90_POLICY,
    cfg: ReplayExecutionConfig | None = None,
    eval_start_date: str | None = None,
    eval_end_date: str | None = None,
) -> ReplaySummary:
    """Run strictly causal chronological replay across ``sessions_data``.

    All sessions prior to ``eval_start_date`` still warm up causal ``prev_close``
    and ``ATR10`` baselines without peeking at any future bar or future session.
    """
    exec_cfg = cfg if cfg is not None else ReplayExecutionConfig()
    ordered = sorted(sessions_data, key=lambda day: day.date)
    n_sessions = len(ordered)

    sig_stats = [
        _day_summary_stats(
            day.iex if exec_cfg.signal_source == "iex" else day.sip,
            day.session_len,
        )
        for day in ordered
    ]

    daily_results: list[DailyReplayResult] = []
    all_trades: list[SimulatedTrade] = []
    all_signals: list[SignalEvent] = []
    last_known_equity = exec_cfg.default_equity_usd

    for d_idx in range(n_sessions):
        day = ordered[d_idx]
        if day.opening_equity_usd is not None and _is_finite_pos(day.opening_equity_usd):
            eq0 = day.opening_equity_usd
            last_known_equity = eq0
        else:
            eq0 = last_known_equity

        in_eval = (eval_start_date is None or day.date >= eval_start_date) and (
            eval_end_date is None or day.date <= eval_end_date
        )

        if d_idx == 0 or day.session_len <= policy.orb_window_minutes + policy.flatten_minutes_before_close:
            if in_eval:
                daily_results.append(
                    DailyReplayResult(
                        date=day.date,
                        opening_equity_usd=eq0,
                        session_len=day.session_len,
                        net_pnl_usd=0.0,
                        gross_pnl_usd=0.0,
                        fees_usd=0.0,
                        trade_count=0,
                        halted=False,
                    )
                )
            continue

        if not in_eval:
            continue

        sig_bars = day.iex if exec_cfg.signal_source == "iex" else day.sip
        exec_bars = day.sip
        open0 = sig_stats[d_idx][0]
        prev_c = sig_stats[d_idx - 1][2]
        prev2_c = sig_stats[d_idx - 2][2] if d_idx >= 2 else prev_c

        lo_d = max(0, d_idx - policy.atr_lookback_days)
        atr: dict[str, float] = {}
        for sym in V52_SYMBOLS:
            vals = [
                sig_stats[k][1][sym]
                for k in range(lo_d, d_idx)
                if sym in sig_stats[k][1] and _is_finite_pos(sig_stats[k][1][sym])
            ]
            if vals:
                atr[sym] = sum(vals) / len(vals)

        gap_bps: dict[str, float] = {}
        for sym in V52_SYMBOLS:
            if sym in open0 and sym in prev_c and _is_finite_pos(prev_c[sym]):
                gap_bps[sym] = (open0[sym] / prev_c[sym] - 1.0) * 10_000.0

        last_bar = day.session_len - policy.flatten_minutes_before_close

        or_h: dict[str, float] = {}
        or_l: dict[str, float] = {}
        pv: dict[str, float] = dict.fromkeys(V52_SYMBOLS, 0.0)
        vv: dict[str, float] = dict.fromkeys(V52_SYMBOLS, 0.0)

        for sym in V52_SYMBOLS:
            sym_sig = sig_bars.get(sym, {})
            hi = -math.inf
            lo = math.inf
            for m0 in range(policy.orb_window_minutes):
                bar = sym_sig.get(m0)
                if bar is None:
                    continue
                if bar[1] > hi:
                    hi = bar[1]
                if bar[2] < lo:
                    lo = bar[2]
                if bar[4] > 0.0:
                    pv[sym] += ((bar[1] + bar[2] + bar[3]) / 3.0) * bar[4]
                    vv[sym] += bar[4]
            if math.isfinite(hi) and math.isfinite(lo):
                or_h[sym] = hi
                or_l[sym] = lo

        triggered: set[str] = set()
        open_positions: list[dict[str, Any]] = []
        pending_entries: list[tuple[int, int, str, int, float, float, int, str]] = []
        realized_net = 0.0
        realized_gross = 0.0
        realized_fees = 0.0
        peak_eq = eq0
        halted = False
        day_trades: list[SimulatedTrade] = []
        day_signals: list[SignalEvent] = []

        for b in range(policy.orb_window_minutes, last_bar + 1):
            # 0a. Execute scheduled opening exits and gap-through opening stops BEFORE
            # checking new entry capacity so non-overlapping positions free slots cleanly.
            opening_still_open: list[dict[str, Any]] = []
            for p in open_positions:
                sym = p["symbol"]
                bar = exec_bars.get(sym, {}).get(b)
                if bar is None or not _is_finite_pos(bar[0]):
                    opening_still_open.append(p)
                    continue
                bo = bar[0]
                side = p["side"]
                ex_px: float | None = None
                ex_reason = ""
                if b >= p["exit_bar"] or b >= last_bar:
                    ex_px = bo * (1.0 - side * exec_cfg.slip_bps / 10_000.0)
                    ex_reason = "TIME"
                elif (
                    p["stop_price"] is not None
                    and b > p["entry_bar"]
                    and ((side == 1 and bo <= p["stop_price"]) or (side == -1 and bo >= p["stop_price"]))
                ):
                    ex_px = bo * (1.0 - side * exec_cfg.slip_bps / 10_000.0)
                    ex_reason = "STOP_GAP"

                if ex_px is not None:
                    gross = side * (ex_px - p["entry_price"]) * p["shares"]
                    fees = compute_regulatory_fees(p["shares"], p["entry_price"], ex_px, side, exec_cfg)
                    net = gross - fees
                    realized_gross += gross
                    realized_fees += fees
                    realized_net += net
                    day_trades.append(
                        SimulatedTrade(
                            date=day.date,
                            symbol=sym,
                            side=side,
                            sleeve=p["sleeve"],
                            decision_bar=p["decision_bar"],
                            entry_bar=p["entry_bar"],
                            exit_bar=b,
                            shares=p["shares"],
                            entry_price=p["entry_price"],
                            exit_price=ex_px,
                            notional_usd=p["notional"],
                            gross_pnl_usd=gross,
                            fees_usd=fees,
                            net_pnl_usd=net,
                            return_bps=side * (ex_px / p["entry_price"] - 1.0) * 10_000.0,
                            exit_reason=ex_reason,
                        )
                    )
                else:
                    opening_still_open.append(p)
            open_positions = opening_still_open

            # 0b. Fill scheduled pending entries at bar b open on SIP using completed-bar volume only.
            if pending_entries:
                due = [e for e in pending_entries if e[0] == b]
                pending_entries = [e for e in pending_entries if e[0] > b]
                orb_due = [e for e in due if e[7] != "PWR_REV"]
                pwr_due = [e for e in due if e[7] == "PWR_REV"]
                orb_due.sort(key=lambda x: (-x[5], x[2]))

                for (
                    _fill_b,
                    decision_b,
                    sym,
                    side,
                    atr_val,
                    _score,
                    hold_m,
                    sleeve,
                ) in orb_due:
                    if halted or len(open_positions) >= policy.max_concurrent_positions:
                        continue
                    if any(p["symbol"] == sym for p in open_positions):
                        continue
                    cluster = V52_CLUSTERS[sym]
                    if (
                        sum(1 for p in open_positions if V52_CLUSTERS[p["symbol"]] == cluster and p["side"] == side)
                        >= policy.max_same_direction_per_cluster
                    ):
                        continue
                    sym_exec = exec_bars.get(sym, {})
                    ent_bar = sym_exec.get(b)
                    if ent_bar is None or not _is_finite_pos(ent_bar[0]) or ent_bar[4] <= 0.0:
                        continue
                    ent_px = ent_bar[0] * (1.0 + side * exec_cfg.slip_bps / 10_000.0)
                    stop_bps = min(
                        max(policy.orb_stop_atr_mult * atr_val * 10_000.0, policy.orb_min_stop_bps),
                        policy.orb_max_stop_bps,
                    )
                    pos_wt = min(
                        policy.max_position_weight,
                        policy.orb_risk_budget_bps / stop_bps,
                    )
                    stop_px = ent_px * (1.0 - side * stop_bps / 10_000.0)
                    cur_gross = sum(p["notional"] for p in open_positions)
                    rem_gross = max(0.0, eq0 * policy.max_gross_weight - cur_gross)
                    target_not = min(eq0 * pos_wt, rem_gross)
                    prior_bar = sym_exec.get(b - 1)
                    prior_vol = prior_bar[4] if (prior_bar is not None and prior_bar[4] > 0.0) else 0.0
                    vol_cap_sh = int(exec_cfg.participation_cap * prior_vol)
                    shares = min(int(target_not // ent_px), vol_cap_sh)
                    if shares <= 0:
                        continue
                    open_positions.append(
                        {
                            "symbol": sym,
                            "side": side,
                            "sleeve": sleeve,
                            "decision_bar": decision_b,
                            "entry_bar": b,
                            "entry_price": ent_px,
                            "last_mark": ent_px,
                            "shares": shares,
                            "notional": shares * ent_px,
                            "stop_price": stop_px,
                            "exit_bar": min(b + hold_m, last_bar),
                        }
                    )

                if pwr_due and not halted:
                    pwr_longs = [
                        e for e in pwr_due if e[3] == 1 and not any(p["symbol"] == e[2] for p in open_positions)
                    ]
                    pwr_shorts = [
                        e for e in pwr_due if e[3] == -1 and not any(p["symbol"] == e[2] for p in open_positions)
                    ]
                    pwr_longs.sort(key=lambda x: (-x[5], x[2]))
                    pwr_shorts.sort(key=lambda x: (-x[5], x[2]))

                    def _ready_pwr_legs(
                        legs: list[tuple[int, int, str, int, float, float, int, str]],
                        side: int,
                        bars_by_sym: dict[str, dict[int, Bar]],
                        bar_idx: int,
                    ) -> list[tuple[tuple[int, int, str, int, float, float, int, str], float, int]]:
                        ready: list[tuple[tuple[int, int, str, int, float, float, int, str], float, int]] = []
                        for leg in legs:
                            sym_exec = bars_by_sym.get(leg[2], {})
                            ent_bar = sym_exec.get(bar_idx)
                            if ent_bar is None or not _is_finite_pos(ent_bar[0]) or ent_bar[4] <= 0.0:
                                continue
                            ent_px = ent_bar[0] * (1.0 + side * exec_cfg.slip_bps / 10_000.0)
                            prior_bar = sym_exec.get(bar_idx - 1)
                            prior_vol = prior_bar[4] if (prior_bar is not None and prior_bar[4] > 0.0) else 0.0
                            cap_sh = int(exec_cfg.participation_cap * prior_vol)
                            if cap_sh > 0:
                                ready.append((leg, ent_px, cap_sh))
                        return ready

                    ready_longs = _ready_pwr_legs(pwr_longs, 1, exec_bars, b)
                    ready_shorts = _ready_pwr_legs(pwr_shorts, -1, exec_bars, b)
                    free_slots = policy.max_concurrent_positions - len(open_positions)
                    max_pairs = free_slots // 2
                    cluster_counts: dict[tuple[str, int], int] = {}
                    for p in open_positions:
                        key = (V52_CLUSTERS[p["symbol"]], p["side"])
                        cluster_counts[key] = cluster_counts.get(key, 0) + 1
                    cur_gross = sum(p["notional"] for p in open_positions)
                    rem_gross = max(0.0, eq0 * policy.max_gross_weight - cur_gross)
                    used_longs: set[str] = set()
                    used_shorts: set[str] = set()
                    admitted_pairs = 0
                    for l_leg, l_px, l_cap_sh in ready_longs:
                        if admitted_pairs >= max_pairs:
                            break
                        l_key = (V52_CLUSTERS[l_leg[2]], 1)
                        if (
                            l_leg[2] in used_longs
                            or cluster_counts.get(l_key, 0) >= policy.max_same_direction_per_cluster
                        ):
                            continue
                        chosen_short: tuple[tuple[int, int, str, int, float, float, int, str], float, int] | None = None
                        for s_item in ready_shorts:
                            s_leg, _s_px, _s_cap_sh = s_item
                            s_key = (V52_CLUSTERS[s_leg[2]], -1)
                            if (
                                s_leg[2] in used_shorts
                                or s_leg[2] == l_leg[2]
                                or cluster_counts.get(s_key, 0) >= policy.max_same_direction_per_cluster
                            ):
                                continue
                            chosen_short = s_item
                            break
                        if chosen_short is None:
                            continue
                        s_leg, s_px, s_cap_sh = chosen_short
                        pair_notional = min(
                            eq0 * policy.pwr_leg_weight,
                            eq0 * policy.max_position_weight,
                            rem_gross / 2.0,
                            l_cap_sh * l_px,
                            s_cap_sh * s_px,
                        )
                        l_sh = int(pair_notional // l_px)
                        s_sh = int(pair_notional // s_px)
                        if l_sh <= 0 or s_sh <= 0:
                            continue
                        rem_gross = max(0.0, rem_gross - (l_sh * l_px + s_sh * s_px))
                        used_longs.add(l_leg[2])
                        used_shorts.add(s_leg[2])
                        s_key = (V52_CLUSTERS[s_leg[2]], -1)
                        cluster_counts[l_key] = cluster_counts.get(l_key, 0) + 1
                        cluster_counts[s_key] = cluster_counts.get(s_key, 0) + 1
                        admitted_pairs += 1
                        for leg, px, sh in ((l_leg, l_px, l_sh), (s_leg, s_px, s_sh)):
                            _fill_b, decision_b, sym, side, atr_val, _score, hold_m, sleeve = leg
                            stop_bps = min(
                                max(policy.pwr_stop_atr_mult * atr_val * 10_000.0, policy.pwr_min_stop_bps),
                                policy.pwr_max_stop_bps,
                            )
                            stop_px = px * (1.0 - side * stop_bps / 10_000.0)
                            open_positions.append(
                                {
                                    "symbol": sym,
                                    "side": side,
                                    "sleeve": sleeve,
                                    "decision_bar": decision_b,
                                    "entry_bar": b,
                                    "entry_price": px,
                                    "last_mark": px,
                                    "shares": sh,
                                    "notional": sh * px,
                                    "stop_price": stop_px,
                                    "exit_bar": min(b + hold_m, last_bar),
                                }
                            )

            # 1. Evaluate intrabar protective stops on bar b using SIP.
            still_open: list[dict[str, Any]] = []
            for p in open_positions:
                sym = p["symbol"]
                bar = exec_bars.get(sym, {}).get(b)
                if bar is None or not _is_finite_pos(bar[0]):
                    still_open.append(p)
                    continue
                _bo, bh, bl, _bc, _bv = bar
                side = p["side"]
                ex_px: float | None = None
                ex_reason = ""

                if p["stop_price"] is not None:
                    stop_px = p["stop_price"]
                    if (side == 1 and bl <= stop_px) or (side == -1 and bh >= stop_px):
                        ex_px = stop_px * (1.0 - side * exec_cfg.slip_bps / 10_000.0)
                        ex_reason = "STOP"

                if ex_px is not None:
                    gross = side * (ex_px - p["entry_price"]) * p["shares"]
                    fees = compute_regulatory_fees(p["shares"], p["entry_price"], ex_px, side, exec_cfg)
                    net = gross - fees
                    realized_gross += gross
                    realized_fees += fees
                    realized_net += net
                    day_trades.append(
                        SimulatedTrade(
                            date=day.date,
                            symbol=sym,
                            side=side,
                            sleeve=p["sleeve"],
                            decision_bar=p["decision_bar"],
                            entry_bar=p["entry_bar"],
                            exit_bar=b,
                            shares=p["shares"],
                            entry_price=p["entry_price"],
                            exit_price=ex_px,
                            notional_usd=p["notional"],
                            gross_pnl_usd=gross,
                            fees_usd=fees,
                            net_pnl_usd=net,
                            return_bps=side * (ex_px / p["entry_price"] - 1.0) * 10_000.0,
                            exit_reason=ex_reason,
                        )
                    )
                else:
                    still_open.append(p)
            open_positions = still_open

            # 2. Update causal session VWAP with completed bar b.
            vwap_b: dict[str, float] = {}
            for sym in V52_SYMBOLS:
                bar = sig_bars.get(sym, {}).get(b)
                if bar is not None and bar[4] > 0.0:
                    pv[sym] += ((bar[1] + bar[2] + bar[3]) / 3.0) * bar[4]
                    vv[sym] += bar[4]
                if vv[sym] > 0.0:
                    vwap_b[sym] = pv[sym] / vv[sym]

            # 3. Update intraday MTM drawdown halt using bar b SIP close (retaining last mark on gaps).
            mtm = realized_net
            for p in open_positions:
                c_bar = exec_bars.get(p["symbol"], {}).get(b)
                if c_bar is not None and _is_finite_pos(c_bar[3]):
                    p["last_mark"] = c_bar[3]
                mtm += p["side"] * (p["last_mark"] - p["entry_price"]) * p["shares"]
            cur_eq = eq0 + mtm
            if cur_eq > peak_eq:
                peak_eq = cur_eq
            if (peak_eq - cur_eq) / peak_eq * 10_000.0 >= policy.halt_drawdown_bps:
                halted = True

            # 4. Emit strictly causal signals at completed bar b for fill at b + latency_bars.
            fill_b = b + exec_cfg.latency_bars
            if halted or fill_b >= last_bar:
                continue

            if policy.orb_enabled and b <= min(policy.orb_entry_end_minute, last_bar - 30):
                for sym in V52_SYMBOLS:
                    if sym in triggered:
                        continue
                    bar = sig_bars.get(sym, {}).get(b)
                    if (
                        bar is None
                        or sym not in vwap_b
                        or sym not in or_h
                        or sym not in or_l
                        or sym not in atr
                        or atr[sym] <= 0.0
                    ):
                        continue
                    cb = bar[3]
                    side = 0
                    if cb > or_h[sym] and cb > vwap_b[sym]:
                        side = 1
                        triggered.add(sym)
                    elif cb < or_l[sym] and cb < vwap_b[sym]:
                        side = -1
                        triggered.add(sym)
                    if side != 0 and sym in gap_bps and side * gap_bps[sym] >= policy.orb_gap_min_bps:
                        score = abs(gap_bps[sym])
                        pending_entries.append(
                            (fill_b, b, sym, side, atr[sym], score, policy.orb_hold_minutes, "ORB30_GAP")
                        )
                        day_signals.append(
                            SignalEvent(
                                date=day.date,
                                decision_bar=b,
                                fill_bar=fill_b,
                                symbol=sym,
                                side=side,
                                sleeve="ORB30_GAP",
                                score=score,
                            )
                        )

            if (
                policy.pwr_enabled
                and day.session_len >= policy.pwr_min_session_minutes
                and b == policy.pwr_checkpoint_minute
                and d_idx >= 2
            ):
                scored: list[tuple[float, str]] = []
                for sym in V52_SINGLE_NAME_EQUITIES:
                    bar = sig_bars.get(sym, {}).get(b)
                    if (
                        bar is None
                        or sym not in prev_c
                        or sym not in prev2_c
                        or sym not in open0
                        or sym not in atr
                        or atr[sym] <= 0.0
                        or not _is_finite_pos(prev_c[sym])
                        or not _is_finite_pos(prev2_c[sym])
                        or not _is_finite_pos(open0[sym])
                    ):
                        continue
                    cb = bar[3]
                    r1 = cb / prev_c[sym] - 1.0
                    r2 = cb / prev2_c[sym] - 1.0
                    ro = cb / open0[sym] - 1.0
                    comp = (0.4 * r1 + 0.3 * r2 + 0.3 * ro) / atr[sym]
                    if math.isfinite(comp):
                        scored.append((comp, sym))
                if len(scored) >= 2 * policy.pwr_pairs:
                    scored.sort(key=lambda x: (x[0], x[1]))
                    hold_m = last_bar - fill_b
                    for comp, sym in scored[: policy.pwr_pairs]:
                        pending_entries.append((fill_b, b, sym, 1, atr[sym], abs(comp), hold_m, "PWR_REV"))
                        day_signals.append(
                            SignalEvent(
                                date=day.date,
                                decision_bar=b,
                                fill_bar=fill_b,
                                symbol=sym,
                                side=1,
                                sleeve="PWR_REV",
                                score=comp,
                            )
                        )
                    for comp, sym in scored[-policy.pwr_pairs :]:
                        pending_entries.append((fill_b, b, sym, -1, atr[sym], abs(comp), hold_m, "PWR_REV"))
                        day_signals.append(
                            SignalEvent(
                                date=day.date,
                                decision_bar=b,
                                fill_bar=fill_b,
                                symbol=sym,
                                side=-1,
                                sleeve="PWR_REV",
                                score=comp,
                            )
                        )

        # Resolve any position missing a SIP bar exactly at last_bar using the earliest
        # subsequent valid bar in the session; fail closed if no closing print exists.
        if open_positions:
            for p in open_positions:
                sym = p["symbol"]
                sym_exec = exec_bars.get(sym, {})
                fallback_bar_idx: int | None = None
                fallback_open = math.nan
                for m in sorted(sym_exec):
                    if m > last_bar and m < day.session_len and _is_finite_pos(sym_exec[m][0]):
                        fallback_bar_idx = m
                        fallback_open = sym_exec[m][0]
                        break
                if fallback_bar_idx is None:
                    raise ValueError(
                        f"Incomplete session {day.date}: open position {sym} has no SIP bar at or after "
                        f"flatten boundary {last_bar}"
                    )
                side = p["side"]
                ex_px = fallback_open * (1.0 - side * exec_cfg.slip_bps / 10_000.0)
                gross = side * (ex_px - p["entry_price"]) * p["shares"]
                fees = compute_regulatory_fees(p["shares"], p["entry_price"], ex_px, side, exec_cfg)
                net = gross - fees
                realized_gross += gross
                realized_fees += fees
                realized_net += net
                day_trades.append(
                    SimulatedTrade(
                        date=day.date,
                        symbol=sym,
                        side=side,
                        sleeve=p["sleeve"],
                        decision_bar=p["decision_bar"],
                        entry_bar=p["entry_bar"],
                        exit_bar=fallback_bar_idx,
                        shares=p["shares"],
                        entry_price=p["entry_price"],
                        exit_price=ex_px,
                        notional_usd=p["notional"],
                        gross_pnl_usd=gross,
                        fees_usd=fees,
                        net_pnl_usd=net,
                        return_bps=side * (ex_px / p["entry_price"] - 1.0) * 10_000.0,
                        exit_reason="TIME_LATE",
                    )
                )
            open_positions = []

        daily_results.append(
            DailyReplayResult(
                date=day.date,
                opening_equity_usd=eq0,
                session_len=day.session_len,
                net_pnl_usd=realized_net,
                gross_pnl_usd=realized_gross,
                fees_usd=realized_fees,
                trade_count=len(day_trades),
                halted=halted,
            )
        )
        all_trades.extend(day_trades)
        all_signals.extend(day_signals)

    return _summarize_replay(policy, daily_results, all_trades, all_signals)


def bootstrap_daily_mean(
    daily_pnls: Sequence[float],
    draws: int = 10_000,
    seed: int = 42,
) -> tuple[float, float, float]:
    """Deterministic day-block bootstrap returning ``(p_positive, ci_low, ci_high)``."""
    n = len(daily_pnls)
    if n == 0 or draws <= 0:
        return (0.0, 0.0, 0.0)
    rng = random.Random(seed)
    means: list[float] = []
    pos = 0
    for _ in range(draws):
        total = 0.0
        for _ in range(n):
            total += daily_pnls[rng.randrange(n)]
        m = total / n
        means.append(m)
        if m > 0.0:
            pos += 1
    means.sort()
    lo_idx = int(0.025 * (draws - 1))
    hi_idx = int(0.975 * (draws - 1))
    return (pos / draws, means[lo_idx], means[hi_idx])


def compute_loso_min(daily_pnls: Sequence[float]) -> tuple[float, float]:
    """Leave-one-session-out minimum ``(min_total_usd, min_mean_daily_usd)``."""
    n = len(daily_pnls)
    if n <= 1:
        tot = sum(daily_pnls)
        return (tot, tot / n if n == 1 else 0.0)
    total = sum(daily_pnls)
    min_total = min(total - p for p in daily_pnls)
    return (min_total, min_total / (n - 1))


def _perturb_bars_after(
    bars_by_sym: dict[str, dict[int, Bar]],
    cutoff_bar: int,
    mult: float,
) -> dict[str, dict[int, Bar]]:
    out: dict[str, dict[int, Bar]] = {}
    for sym, bars in bars_by_sym.items():
        new_bars: dict[int, Bar] = {}
        for m, bar in bars.items():
            if m > cutoff_bar:
                new_bars[m] = (
                    bar[0] * mult,
                    bar[1] * mult,
                    bar[2] * mult,
                    bar[3] * mult,
                    bar[4] * 10.0,
                )
            else:
                new_bars[m] = bar
        out[sym] = new_bars
    return out


def verify_zero_lookahead(
    sessions_data: Sequence[SessionDayData],
    policy: VolatilityExpansionPolicy = V52_STRICT_RP90_POLICY,
    cfg: ReplayExecutionConfig | None = None,
    target_date: str | None = None,
    checkpoint_bar: int = 120,
    eval_start_date: str | None = None,
) -> bool:
    """Verify bit-identical signals and closed trades through ``(target_date, checkpoint_bar)``."""
    exec_cfg = cfg if cfg is not None else ReplayExecutionConfig()
    ordered = sorted(sessions_data, key=lambda d: d.date)
    if len(ordered) < 2:
        raise ValueError("Need at least 2 sessions for causality verification")

    chosen_date = target_date if target_date is not None else ordered[-1].date
    base = run_chronological_replay(ordered, policy, exec_cfg, eval_start_date=eval_start_date)

    perturbed: list[SessionDayData] = []
    for day in ordered:
        if day.date < chosen_date:
            perturbed.append(day)
        elif day.date == chosen_date:
            perturbed.append(
                SessionDayData(
                    date=day.date,
                    session_len=day.session_len,
                    opening_equity_usd=day.opening_equity_usd,
                    iex=_perturb_bars_after(day.iex, checkpoint_bar, 10.0),
                    sip=_perturb_bars_after(day.sip, checkpoint_bar, 10.0),
                )
            )
        else:
            perturbed.append(
                SessionDayData(
                    date=day.date,
                    session_len=day.session_len,
                    opening_equity_usd=day.opening_equity_usd,
                    iex=_perturb_bars_after(day.iex, -1, 0.1),
                    sip=_perturb_bars_after(day.sip, -1, 0.1),
                )
            )

    alt = run_chronological_replay(perturbed, policy, exec_cfg, eval_start_date=eval_start_date)

    def _prefix_signals(summary: ReplaySummary) -> list[SignalEvent]:
        return [
            s
            for s in summary.signals
            if s.date < chosen_date or (s.date == chosen_date and s.decision_bar <= checkpoint_bar)
        ]

    def _prefix_trades(summary: ReplaySummary) -> list[SimulatedTrade]:
        return [
            t
            for t in summary.trades
            if t.date < chosen_date or (t.date == chosen_date and t.exit_bar <= checkpoint_bar)
        ]

    return _prefix_signals(base) == _prefix_signals(alt) and _prefix_trades(base) == _prefix_trades(alt)


def _format_summary(label: str, summary: ReplaySummary) -> str:
    pnls = [r.net_pnl_usd for r in summary.daily_results]
    p_pos, ci_lo, ci_hi = bootstrap_daily_mean(pnls)
    loso_tot, loso_mean = compute_loso_min(pnls)
    return (
        f"{label:28s} | Days={len(pnls):2d} (act={summary.active_days:2d}, +{summary.positive_days:2d}) "
        f"Net=${summary.total_net_pnl_usd:+9.2f} (${summary.mean_daily_pnl_usd:+7.2f}/d, "
        f"ExBest=${summary.ex_best_day_mean_usd:+7.2f}/d) "
        f"SR={summary.sharpe_annualized:+5.2f} DD=${summary.max_drawdown_usd:7.2f} "
        f"N={len(summary.trades):3d} WR={summary.win_rate * 100:4.1f}% "
        f"L=${summary.long_net_pnl_usd:+8.2f} S=${summary.short_net_pnl_usd:+8.2f} "
        f"ORB=${summary.orb_net_pnl_usd:+8.2f} PWR=${summary.pwr_net_pnl_usd:+8.2f} "
        f"Fees=${summary.total_fees_usd:6.2f} "
        f"LOSO_min=${loso_tot:+8.2f} (${loso_mean:+6.2f}/d) "
        f"BootP={p_pos * 100:5.1f}% [{ci_lo:+.0f},{ci_hi:+.0f}]"
    )


def _summary_to_dict(label: str, summary: ReplaySummary) -> dict[str, Any]:
    pnls = [r.net_pnl_usd for r in summary.daily_results]
    p_pos, ci_lo, ci_hi = bootstrap_daily_mean(pnls)
    loso_tot, loso_mean = compute_loso_min(pnls)
    return {
        "profile": label,
        "policy_hash": summary.policy_hash,
        "eval_dates": list(summary.eval_dates),
        "total_net_pnl_usd": round(summary.total_net_pnl_usd, 2),
        "total_gross_pnl_usd": round(summary.total_gross_pnl_usd, 2),
        "total_fees_usd": round(summary.total_fees_usd, 2),
        "mean_daily_pnl_usd": round(summary.mean_daily_pnl_usd, 2),
        "ex_best_day_mean_usd": round(summary.ex_best_day_mean_usd, 2),
        "sharpe_annualized": round(summary.sharpe_annualized, 4),
        "max_drawdown_usd": round(summary.max_drawdown_usd, 2),
        "trade_count": len(summary.trades),
        "win_rate": round(summary.win_rate, 4),
        "long_net_pnl_usd": round(summary.long_net_pnl_usd, 2),
        "short_net_pnl_usd": round(summary.short_net_pnl_usd, 2),
        "orb_net_pnl_usd": round(summary.orb_net_pnl_usd, 2),
        "pwr_net_pnl_usd": round(summary.pwr_net_pnl_usd, 2),
        "positive_days": summary.positive_days,
        "active_days": summary.active_days,
        "loso_min_total_usd": round(loso_tot, 2),
        "loso_min_mean_daily_usd": round(loso_mean, 2),
        "bootstrap_p_positive": round(p_pos, 4),
        "bootstrap_ci95_daily_usd": [round(ci_lo, 2), round(ci_hi, 2)],
        "daily": [asdict(r) for r in summary.daily_results],
    }


def main(argv: Sequence[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Run causal Bayn Jev volatility expansion opportunity replay.")
    parser.add_argument("--data-dir", required=True, help="Path containing iex/, sip/, and optional sessions.json")
    parser.add_argument(
        "--profile",
        default="all",
        choices=[*POLICY_PRESETS.keys(), "all"],
        help="Frozen policy preset name (or 'all').",
    )
    parser.add_argument(
        "--eval-start",
        default=None,
        help="Inclusive YYYY-MM-DD start date (earlier dates warm up ATR/prev_close).",
    )
    parser.add_argument("--eval-end", default=None, help="Inclusive YYYY-MM-DD end date.")
    parser.add_argument("--slip-bps", type=float, default=2.0, help="Adverse slippage per side in bps.")
    parser.add_argument("--latency-bars", type=int, default=1, help="Execution delay in completed 1m bars.")
    parser.add_argument(
        "--part-cap",
        type=float,
        default=0.25,
        help="Max participation fraction of completed prior bar volume.",
    )
    parser.add_argument("--sig-source", choices=["iex", "sip"], default="iex", help="Signal bar feed.")
    parser.add_argument(
        "--default-equity",
        type=float,
        default=92_958.59,
        help="Fallback opening equity USD when date absent from sessions.json.",
    )
    parser.add_argument("--json", action="store_true", help="Emit JSON output.")
    args = parser.parse_args(argv)

    bundle = load_session_bundle(args.data_dir)
    cfg = ReplayExecutionConfig(
        slip_bps=args.slip_bps,
        latency_bars=args.latency_bars,
        participation_cap=args.part_cap,
        signal_source=args.sig_source,
        default_equity_usd=args.default_equity,
    )
    names = list(POLICY_PRESETS.keys()) if args.profile == "all" else [args.profile]
    summaries = [
        (
            name,
            run_chronological_replay(
                bundle,
                POLICY_PRESETS[name],
                cfg,
                eval_start_date=args.eval_start,
                eval_end_date=args.eval_end,
            ),
        )
        for name in names
    ]

    if args.json:
        payload = {
            "config": asdict(cfg),
            "eval_start": args.eval_start,
            "eval_end": args.eval_end,
            "results": [_summary_to_dict(name, s) for name, s in summaries],
        }
        print(json.dumps(payload, indent=2))
    else:
        for name, s in summaries:
            print(_format_summary(name, s))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
