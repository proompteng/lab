"""Strictly causal intraday capital recycling & multi-wave reuse research module for Bayn Jev.

Pure stdlib + NumPy offline research engine. Zero broker, database, network, or live-authority code.
Distinguishes realized Jev PAPER history, historical ``signals.json`` replay (slot reuse and
opportunity-cost position replacement), and derived 1m-bar multi-wave capital recycling.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import math
from collections import defaultdict
from dataclasses import asdict, dataclass
from pathlib import Path
from typing import Literal

import numpy as np

DirectionMode = Literal["FOLLOW_MOVE", "FADE_MOVE"]
SideLiteral = Literal["LONG", "SHORT"]
ExecFeed = Literal["sip", "iex"]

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
SYM_IDX: dict[str, int] = {sym: idx for idx, sym in enumerate(V52_SYMBOLS)}
SEMI_SYMBOLS: frozenset[str] = frozenset({"AMD", "AVGO", "COHR", "INTC", "MRVL", "MU", "NVDA", "SMH"})
MEGA_SYMBOLS: frozenset[str] = frozenset({"AAPL", "AMZN", "GOOGL", "META", "MSFT", "NFLX", "TSLA"})
STOCK_SYMBOLS: tuple[str, ...] = tuple(s for s in V52_SYMBOLS if s not in {"IWM", "QQQ", "SMH"})
STOCK_IDX: tuple[int, ...] = tuple(SYM_IDX[s] for s in STOCK_SYMBOLS)
CLUSTER_BY_IDX: dict[int, str] = {
    idx: ("SEMI" if sym in SEMI_SYMBOLS else "MEGA" if sym in MEGA_SYMBOLS else "IDX")
    for idx, sym in enumerate(V52_SYMBOLS)
}

# Regulatory fee constants (US equities):
# - CAT: $0.0000265/share each side
# - TAF: $0.000166/share sell, capped at $8.30
# - SEC: $0.0000278 * sell_notional
CAT_PER_SHARE_SIDE = 0.0000265
TAF_PER_SHARE_SELL = 0.000166
TAF_MAX_USD = 8.30
SEC_RATE_SELL = 0.0000278


def calc_round_trip_fees(shares: int, sell_price: float) -> float:
    """Round-trip regulatory fees: CAT both sides, TAF sell (capped $8.30), SEC on sell leg."""
    if shares <= 0 or sell_price <= 0.0:
        return 0.0
    cat = shares * CAT_PER_SHARE_SIDE * 2.0
    taf = min(TAF_MAX_USD, shares * TAF_PER_SHARE_SELL)
    sec = shares * sell_price * SEC_RATE_SELL
    return cat + taf + sec


@dataclass(frozen=True)
class WaveSpec:
    wave_id: str
    direction_mode: DirectionMode
    entry_minutes: tuple[int, ...]
    hold_minutes: int | None
    min_abs_move_bps: float
    min_minutes_before_flat: int = 15

    def __post_init__(self) -> None:
        if not self.wave_id:
            raise ValueError("wave_id must be non-empty")
        if not self.entry_minutes:
            raise ValueError("entry_minutes must be non-empty")
        if any(m <= 0 for m in self.entry_minutes):
            raise ValueError("entry_minutes must be positive")
        if list(self.entry_minutes) != sorted(set(self.entry_minutes)):
            raise ValueError("entry_minutes must be strictly ascending and unique")
        if self.hold_minutes is not None and self.hold_minutes <= 0:
            raise ValueError("hold_minutes must be positive or None")
        if self.min_abs_move_bps < 0.0:
            raise ValueError("min_abs_move_bps must be non-negative")
        if self.min_minutes_before_flat < 0:
            raise ValueError("min_minutes_before_flat must be non-negative")


@dataclass(frozen=True)
class RiskEnvelope:
    max_concurrent_symbols: int = 4
    max_same_dir_per_cluster: int = 2
    max_gross_x: float = 1.5
    max_net_x: float = 1.0
    max_sym_x: float = 0.5
    max_gross_usd: float | None = None
    max_net_usd: float | None = None
    max_sym_usd: float | None = None
    vol_stop_mult: float = 1.0
    min_stop_bps: float = 150.0
    max_stop_bps: float = 500.0
    participation_cap: float = 0.25
    hard_halt_dd_bps: float = 400.0

    def __post_init__(self) -> None:
        if not (1 <= self.max_concurrent_symbols <= len(STOCK_SYMBOLS)):
            raise ValueError("max_concurrent_symbols out of bounds")
        if self.max_same_dir_per_cluster not in (1, 2):
            raise ValueError("max_same_dir_per_cluster must be 1 or 2")
        if self.max_gross_x <= 0 or self.max_net_x < 0 or self.max_sym_x <= 0:
            raise ValueError("leverage caps must be positive")
        if self.max_sym_x > self.max_gross_x or self.max_net_x > self.max_gross_x:
            raise ValueError("per-symbol and net caps cannot exceed gross cap")
        if self.min_stop_bps <= 0 or self.min_stop_bps > self.max_stop_bps:
            raise ValueError("invalid stop bps bounds")
        if not (0.0 < self.participation_cap <= 1.0):
            raise ValueError("participation_cap must be in (0, 1]")
        if self.hard_halt_dd_bps <= 0:
            raise ValueError("hard_halt_dd_bps must be positive")


@dataclass(frozen=True)
class ReplacementPolicy:
    enabled: bool = False
    min_incumbent_age_minutes: int = 5
    require_incumbent_underwater: bool = True
    max_incumbent_unrealized_bps: float = 0.0
    minimum_edge_margin_bps: float = 15.0

    def __post_init__(self) -> None:
        if self.min_incumbent_age_minutes < 0:
            raise ValueError("min_incumbent_age_minutes must be non-negative")
        if self.minimum_edge_margin_bps < 0:
            raise ValueError("minimum_edge_margin_bps must be non-negative")


@dataclass(frozen=True)
class CapitalRecyclingPolicy:
    schema_version: str
    name: str
    waves: tuple[WaveSpec, ...]
    risk: RiskEnvelope
    replacement: ReplacementPolicy

    def __post_init__(self) -> None:
        if self.schema_version != "bayn.jev-capital-recycling-policy.v1":
            raise ValueError("unsupported schema_version")
        if not self.waves:
            raise ValueError("waves must be non-empty")
        ids = [w.wave_id for w in self.waves]
        if len(ids) != len(set(ids)):
            raise ValueError("wave ids must be unique")


@dataclass(frozen=True)
class ExecutionConfig:
    slip_bps_per_side: float = 2.0
    delay_bars: int = 0
    exec_feed: ExecFeed = "sip"
    missing_scheduled_exit_policy: Literal["FAIL_CLOSED", "CARRY_TO_NEXT_BAR"] = "FAIL_CLOSED"

    def __post_init__(self) -> None:
        if self.slip_bps_per_side < 0:
            raise ValueError("slip_bps_per_side must be non-negative")
        if self.delay_bars < 0:
            raise ValueError("delay_bars must be non-negative")
        if self.exec_feed not in ("sip", "iex"):
            raise ValueError("exec_feed must be 'sip' or 'iex'")
        if self.missing_scheduled_exit_policy not in ("FAIL_CLOSED", "CARRY_TO_NEXT_BAR"):
            raise ValueError("missing_scheduled_exit_policy must be 'FAIL_CLOSED' or 'CARRY_TO_NEXT_BAR'")


def policy_hash(policy: CapitalRecyclingPolicy) -> str:
    payload = json.dumps(asdict(policy), sort_keys=True, separators=(",", ":")).encode("utf-8")
    return hashlib.sha256(payload).hexdigest()


_MORNING_WAVE = WaveSpec(
    wave_id="W1_MORNING_DRIFT",
    direction_mode="FOLLOW_MOVE",
    entry_minutes=(15, 20, 25),
    hold_minutes=120,
    min_abs_move_bps=50.0,
    min_minutes_before_flat=15,
)
_POWER_HOUR_WAVE = WaveSpec(
    wave_id="W2_POWER_HOUR_UNWIND",
    direction_mode="FADE_MOVE",
    entry_minutes=(315, 330),
    hold_minutes=None,
    min_abs_move_bps=80.0,
    min_minutes_before_flat=15,
)
_DEFAULT_REPLACEMENT = ReplacementPolicy(enabled=False)

V52_MORNING_CONTROL_POLICY = CapitalRecyclingPolicy(
    schema_version="bayn.jev-capital-recycling-policy.v1",
    name="v52_morning_control",
    waves=(_MORNING_WAVE,),
    risk=RiskEnvelope(max_gross_x=1.5, max_net_x=1.0, max_sym_x=0.5, hard_halt_dd_bps=400.0),
    replacement=_DEFAULT_REPLACEMENT,
)

V52_TWO_WAVE_RECYCLED_POLICY = CapitalRecyclingPolicy(
    schema_version="bayn.jev-capital-recycling-policy.v1",
    name="v52_two_wave_recycled",
    waves=(_MORNING_WAVE, _POWER_HOUR_WAVE),
    risk=RiskEnvelope(max_gross_x=1.5, max_net_x=1.0, max_sym_x=0.5, hard_halt_dd_bps=400.0),
    replacement=_DEFAULT_REPLACEMENT,
)

RISK_V6_TWO_WAVE_RECYCLED_POLICY = CapitalRecyclingPolicy(
    schema_version="bayn.jev-capital-recycling-policy.v1",
    name="risk_v6_two_wave_recycled",
    waves=(_MORNING_WAVE, _POWER_HOUR_WAVE),
    risk=RiskEnvelope(
        max_gross_x=1.9,
        max_net_x=1.05,
        max_sym_x=0.6,
        max_gross_usd=180_000.0,
        max_net_usd=100_000.0,
        max_sym_usd=117_000.0,
        hard_halt_dd_bps=400.0,
    ),
    replacement=_DEFAULT_REPLACEMENT,
)

# Disclosed research scenario requiring higher risk authority above bayn.execution-risk-policy.v6.
PDT_DISCLOSED_TWO_WAVE_RECYCLED_POLICY = CapitalRecyclingPolicy(
    schema_version="bayn.jev-capital-recycling-policy.v1",
    name="pdt_disclosed_two_wave_recycled",
    waves=(_MORNING_WAVE, _POWER_HOUR_WAVE),
    risk=RiskEnvelope(max_gross_x=2.8, max_net_x=1.5, max_sym_x=0.8, hard_halt_dd_bps=600.0),
    replacement=_DEFAULT_REPLACEMENT,
)

PRESETS: dict[str, CapitalRecyclingPolicy] = {
    "v52_morning_control": V52_MORNING_CONTROL_POLICY,
    "v52_two_wave_recycled": V52_TWO_WAVE_RECYCLED_POLICY,
    "risk_v6_two_wave_recycled": RISK_V6_TWO_WAVE_RECYCLED_POLICY,
    "pdt_disclosed_two_wave_recycled": PDT_DISCLOSED_TWO_WAVE_RECYCLED_POLICY,
}


@dataclass(frozen=True)
class SessionTape:
    date: str
    length_minutes: int
    opening_equity: float
    sip: np.ndarray  # (17, T, 5)
    iex: np.ndarray  # (17, T, 5)
    iex_close_ffill: np.ndarray  # (17, T)


@dataclass(frozen=True)
class TradeRecord:
    date: str
    wave_id: str
    symbol: str
    side: SideLiteral
    entry_minute: int
    exit_minute: int
    shares: int
    entry_price: float
    exit_price: float
    stop_price: float
    entry_notional: float
    fees_usd: float
    net_pnl_usd: float
    exit_reason: str


@dataclass(frozen=True)
class SessionResult:
    date: str
    opening_equity: float
    flat_minute: int
    halted: bool
    net_pnl_usd: float
    peak_gross_usd: float
    turnover_usd: float
    skipped_waves: tuple[str, ...]
    trades: tuple[TradeRecord, ...]
    wave_pnl_usd: dict[str, float]


@dataclass(frozen=True)
class EvaluationSummary:
    policy_name: str
    policy_sha256: str
    slip_bps_per_side: float
    delay_bars: int
    exec_feed: ExecFeed
    n_sessions: int
    n_trades: int
    total_net_usd: float
    mean_daily_usd: float
    ex_best_daily_usd: float
    annualized_sharpe: float
    max_drawdown_usd: float
    win_days: int
    peak_gross_usd: float
    mean_round_trip_turns: float
    long_pnl_usd: float
    short_pnl_usd: float
    long_trades: int
    short_trades: int
    wave_pnl_usd: dict[str, float]
    daily_dates: tuple[str, ...]
    daily_pnls: tuple[float, ...]
    symbol_pnl_usd: dict[str, float]


@dataclass(frozen=True)
class SignalReplaySummary:
    n_dates: int
    max_slots: int
    allow_replace: bool
    entry_mode: str
    total_net_usd: float
    mean_daily_usd: float
    dev_mean_daily_usd: float
    oos_mean_daily_usd: float
    n_trades: int
    replacements: int


def _load_single_day(data_dir: Path, date: str, equity_map: dict[str, float]) -> SessionTape:
    with (data_dir / "sip" / f"{date}.json").open() as f:
        sip_raw = json.load(f)
    with (data_dir / "iex" / f"{date}.json").open() as f:
        iex_raw = json.load(f)
    max_m = max(max((int(k) for k in sip_raw.get(sym, {})), default=0) for sym in V52_SYMBOLS)
    length = max_m + 1
    sip_arr = np.full((len(V52_SYMBOLS), length, 5), np.nan, dtype=np.float64)
    iex_arr = np.full((len(V52_SYMBOLS), length, 5), np.nan, dtype=np.float64)
    for idx, sym in enumerate(V52_SYMBOLS):
        for k, v in sip_raw.get(sym, {}).items():
            m = int(k)
            if 0 <= m < length:
                sip_arr[idx, m] = v
        for k, v in iex_raw.get(sym, {}).items():
            m = int(k)
            if 0 <= m < length:
                iex_arr[idx, m] = v
    ic = iex_arr[:, :, 3].copy()
    for idx in range(len(V52_SYMBOLS)):
        last = math.nan
        for m in range(length):
            val = ic[idx, m]
            if np.isfinite(val) and val > 0.0:
                last = float(val)
            elif math.isfinite(last):
                ic[idx, m] = last
    if date not in equity_map:
        raise ValueError(f"Missing opening equity for {date} in sessions.json")
    eq = float(equity_map[date])
    if not (math.isfinite(eq) and eq > 0.0):
        raise ValueError(f"Invalid opening equity for {date}: {eq}")
    return SessionTape(
        date=date,
        length_minutes=length,
        opening_equity=eq,
        sip=sip_arr,
        iex=iex_arr,
        iex_close_ffill=ic,
    )


def load_jevdata_sessions(
    data_dir: Path | str,
    *,
    start_date: str | None = None,
    end_date: str | None = None,
    seed_prev_dir: Path | str | None = None,
) -> tuple[list[SessionTape], bool]:
    """Load strictly chronological sessions from a jevdata bundle.

    Returns ``(sessions, has_prev_seed)``. When ``start_date`` is specified, attempts to load the
    immediately preceding date from ``data_dir`` or ``seed_prev_dir`` as a strictly causal seed
    for ``sessions[0]``. If no seed exists, ``has_prev_seed`` is ``False`` and day 0 produces zero
    trades (fail-closed, never peeking forward or fabricating a prior close).
    """
    base = Path(data_dir)
    sessions_path = base / "sessions.json"
    if not sessions_path.exists():
        raise FileNotFoundError(f"Missing sessions.json in {base}")
    with sessions_path.open() as f:
        raw_sess = json.load(f)
    equity_map = {d: float(v[0]) for d, v in raw_sess.items()}
    all_dates = sorted(p.stem for p in (base / "sip").glob("*.json"))
    selected = [d for d in all_dates if (start_date is None or d >= start_date) and (end_date is None or d <= end_date)]
    if not selected:
        return [], False
    first = selected[0]
    seed_tape: SessionTape | None = None
    prior_candidates = [d for d in all_dates if d < first]
    if prior_candidates:
        seed_tape = _load_single_day(base, prior_candidates[-1], equity_map)
    elif seed_prev_dir is not None:
        seed_base = Path(seed_prev_dir)
        seed_dates = sorted(p.stem for p in (seed_base / "sip").glob("*.json") if p.stem < first)
        if seed_dates:
            seed_sessions_path = seed_base / "sessions.json"
            if not seed_sessions_path.exists():
                raise FileNotFoundError(f"Missing sessions.json in {seed_base}")
            with seed_sessions_path.open() as f:
                seed_eq = {d: float(v[0]) for d, v in json.load(f).items()}
            seed_tape = _load_single_day(seed_base, seed_dates[-1], seed_eq)
    tapes = [_load_single_day(base, d, equity_map) for d in selected]
    if seed_tape is not None:
        return [seed_tape, *tapes], True
    return tapes, False


def _prev_day_range_bps(prev_tape: SessionTape) -> np.ndarray:
    prev_c = prev_tape.iex_close_ffill[:, -1]
    hi_bars = prev_tape.iex[:, :, 1]
    lo_bars = prev_tape.iex[:, :, 2]
    rng = np.full(len(V52_SYMBOLS), np.nan, dtype=np.float64)
    for idx in STOCK_IDX:
        pc = float(prev_c[idx])
        if not (np.isfinite(pc) and pc > 0.0):
            continue
        valid_hi = hi_bars[idx][np.isfinite(hi_bars[idx])]
        valid_lo = lo_bars[idx][np.isfinite(lo_bars[idx])]
        if valid_hi.size == 0 or valid_lo.size == 0:
            raise ValueError(
                f"Invalid prior-session range for {V52_SYMBOLS[idx]} on {prev_tape.date}: missing high/low bars"
            )
        hi = float(valid_hi.max())
        lo = float(valid_lo.min())
        if not (lo > 0.0 and hi >= lo):
            raise ValueError(
                f"Invalid prior-session range for {V52_SYMBOLS[idx]} on {prev_tape.date}: high={hi}, low={lo}"
            )
        rng[idx] = (hi - lo) / pc * 1e4
    return rng


def _cap_with_abs(weight_cap: float, abs_cap: float | None) -> float:
    return weight_cap if abs_cap is None else min(weight_cap, abs_cap)


def simulate_session(
    policy: CapitalRecyclingPolicy,
    prev_tape: SessionTape,
    tape: SessionTape,
    exec_cfg: ExecutionConfig,
    *,
    exclude_symbol: str | None = None,
) -> SessionResult:
    """Strictly causal 1-minute bar simulation for a single session."""
    risk = policy.risk
    slip = exec_cfg.slip_bps_per_side / 1e4
    prev_c = prev_tape.iex_close_ffill[:, -1]
    prev_rng_bps = _prev_day_range_bps(prev_tape)

    ex = tape.sip if exec_cfg.exec_feed == "sip" else tape.iex
    so, sh, sl, sc = ex[:, :, 0], ex[:, :, 1], ex[:, :, 2], ex[:, :, 3]
    sv = np.nan_to_num(ex[:, :, 4], nan=0.0)
    iv = np.nan_to_num(tape.iex[:, :, 4], nan=0.0)
    ic = tape.iex_close_ffill
    flat_m = max(0, tape.length_minutes - 5)

    open_pos: list[dict[str, object]] = []
    trades: list[TradeRecord] = []
    skipped_waves: list[str] = []
    wave_pnl: dict[str, float] = defaultdict(float)
    allocated_shares: dict[tuple[int, int], int] = defaultdict(int)
    realized = 0.0
    peak_eq = tape.opening_equity
    peak_gross = 0.0
    turnover = 0.0
    halted = False

    def close_pos(pos: dict[str, object], minute: int, raw_px: float, reason: str) -> None:
        nonlocal realized, turnover
        side_sign = int(pos["side_sign"])
        px = raw_px * (1.0 - slip) if side_sign == 1 else raw_px * (1.0 + slip)
        shares = int(pos["shares"])
        ent_px = float(pos["ent_px"])
        sell_px = px if side_sign == 1 else ent_px
        fees = calc_round_trip_fees(shares, sell_px)
        net = side_sign * (px - ent_px) * shares - fees
        realized += net
        turnover += shares * px
        wid = str(pos["wave_id"])
        wave_pnl[wid] += net
        trades.append(
            TradeRecord(
                date=tape.date,
                wave_id=wid,
                symbol=V52_SYMBOLS[int(pos["i"])],
                side="LONG" if side_sign == 1 else "SHORT",
                entry_minute=int(pos["ent_m"]),
                exit_minute=minute,
                shares=shares,
                entry_price=ent_px,
                exit_price=px,
                stop_price=float(pos["stop_px"]),
                entry_notional=float(pos["notional"]),
                fees_usd=fees,
                net_pnl_usd=net,
                exit_reason=reason,
            )
        )

    def open_tranche(wave: WaveSpec, sig_m: int, end_m_target: int, tranche_idx: int) -> None:
        nonlocal turnover, peak_gross
        ent_m = sig_m + 1 + exec_cfg.delay_bars
        if halted or sig_m >= flat_m - wave.min_minutes_before_flat or ent_m >= flat_m - 5:
            if tranche_idx == 0 and wave.wave_id not in skipped_waves:
                skipped_waves.append(wave.wave_id)
            return
        cands: list[tuple[float, int, int]] = []
        for idx in STOCK_IDX:
            if exclude_symbol is not None and V52_SYMBOLS[idx] == exclude_symbol:
                continue
            close_val = ic[idx, sig_m]
            pc = prev_c[idx]
            if not (np.isfinite(close_val) and np.isfinite(pc) and pc > 0.0):
                continue
            ret_bps = (close_val - pc) / pc * 1e4
            if abs(ret_bps) < wave.min_abs_move_bps:
                continue
            move_sign = 1 if ret_bps > 0 else -1
            side_sign = move_sign if wave.direction_mode == "FOLLOW_MOVE" else -move_sign
            cands.append((abs(ret_bps), side_sign, idx))
        cands.sort(key=lambda item: (-item[0], V52_SYMBOLS[item[2]]))

        tranche_picks = 0
        cl_cnt: dict[tuple[str, int], int] = defaultdict(int)
        counted_syms: set[int] = set()
        for p in open_pos:
            sym_i = int(p["i"])
            if sym_i in counted_syms:
                continue
            counted_syms.add(sym_i)
            cl_cnt[(CLUSTER_BY_IDX[sym_i], int(p["side_sign"]))] += 1

        tranche_frac = 1.0 / len(wave.entry_minutes)
        for _, side_sign, idx in cands:
            if tranche_picks >= risk.max_concurrent_symbols:
                break
            open_syms = {int(p["i"]) for p in open_pos}
            if idx not in open_syms and len(open_syms) >= risk.max_concurrent_symbols:
                continue
            if any(int(p["i"]) == idx and int(p["side_sign"]) != side_sign for p in open_pos):
                continue
            cl = CLUSTER_BY_IDX[idx]
            if idx not in open_syms and cl_cnt[(cl, side_sign)] >= risk.max_same_dir_per_cluster:
                continue
            p0 = so[idx, ent_m]
            if not (np.isfinite(p0) and p0 > 0.0 and sv[idx, ent_m] > 0.0):
                continue
            ent_px = float(p0 * (1.0 + slip) if side_sign == 1 else p0 * (1.0 - slip))
            cur_eq = tape.opening_equity + realized
            if cur_eq <= 0.0:
                break
            cur_gross = sum(float(p["notional"]) for p in open_pos)
            cur_net = sum(int(p["side_sign"]) * float(p["notional"]) for p in open_pos)
            cur_sym = sum(float(p["notional"]) for p in open_pos if int(p["i"]) == idx)
            gross_cap = _cap_with_abs(cur_eq * risk.max_gross_x, risk.max_gross_usd)
            net_cap = _cap_with_abs(cur_eq * risk.max_net_x, risk.max_net_usd)
            sym_cap = _cap_with_abs(cur_eq * risk.max_sym_x, risk.max_sym_usd)
            rem_gross = max(0.0, gross_cap - cur_gross)
            rem_net = max(0.0, net_cap - (cur_net if side_sign == 1 else -cur_net))
            rem_sym = max(0.0, sym_cap - cur_sym)
            slot_want = (gross_cap / risk.max_concurrent_symbols) * tranche_frac
            want = min(slot_want, rem_sym, rem_gross, rem_net)
            prior_vol = max(float(sv[idx, sig_m]), float(iv[idx, sig_m]))
            alloc_key = (idx, ent_m)
            already_alloc = allocated_shares[alloc_key]
            max_sh_vol = max(0, int(prior_vol * risk.participation_cap) - already_alloc)
            shares = min(int(want // ent_px), max_sh_vol)
            if shares <= 0:
                continue
            notional = shares * ent_px
            if not np.isfinite(prev_rng_bps[idx]):
                raise ValueError(f"Missing prior-session range for {V52_SYMBOLS[idx]} on {prev_tape.date}")
            sb = float(np.clip(risk.vol_stop_mult * prev_rng_bps[idx], risk.min_stop_bps, risk.max_stop_bps))
            stop_px = ent_px * (1.0 - sb / 1e4) if side_sign == 1 else ent_px * (1.0 + sb / 1e4)
            open_pos.append(
                {
                    "wave_id": wave.wave_id,
                    "i": idx,
                    "side_sign": side_sign,
                    "ent_m": ent_m,
                    "end_m": min(flat_m, end_m_target),
                    "ent_px": ent_px,
                    "last_mark": ent_px,
                    "stop_px": stop_px,
                    "shares": shares,
                    "notional": notional,
                }
            )
            allocated_shares[alloc_key] = already_alloc + shares
            if idx not in open_syms:
                cl_cnt[(cl, side_sign)] += 1
            tranche_picks += 1
            turnover += notional

    for m in range(0, flat_m + 1):
        # Record live filled gross exposure at bar open before intrabar exits (excludes pending future entries).
        live_gross = sum(float(p["notional"]) for p in open_pos if int(p["ent_m"]) <= m)
        peak_gross = max(peak_gross, live_gross)

        still: list[dict[str, object]] = []
        for p in open_pos:
            if int(p["ent_m"]) > m:
                still.append(p)
                continue
            idx = int(p["i"])
            bo, bh, bl, bc = so[idx, m], sh[idx, m], sl[idx, m], sc[idx, m]
            if not np.isfinite(bo):
                if m == int(p["end_m"]) and m < flat_m and exec_cfg.missing_scheduled_exit_policy == "FAIL_CLOSED":
                    raise ValueError(f"Missing scheduled exit bar for {V52_SYMBOLS[idx]} at minute {m} on {tape.date}")
                still.append(p)
                continue
            closed = False
            stop_px = float(p["stop_px"])
            side_sign = int(p["side_sign"])
            if side_sign == 1:
                if bo <= stop_px:
                    close_pos(p, m, float(bo), "STOP_GAP")
                    closed = True
                elif bl <= stop_px:
                    close_pos(p, m, stop_px, "STOP_INTRABAR")
                    closed = True
            else:
                if bo >= stop_px:
                    close_pos(p, m, float(bo), "STOP_GAP")
                    closed = True
                elif bh >= stop_px:
                    close_pos(p, m, stop_px, "STOP_INTRABAR")
                    closed = True
            if not closed and m >= int(p["end_m"]):
                px_raw = float(bc) if np.isfinite(bc) else float(bo)
                close_pos(p, m, px_raw, "EOD" if m >= flat_m else "TIME")
                closed = True
            if not closed:
                still.append(p)
        open_pos = still

        unr = 0.0
        for p in open_pos:
            if int(p["ent_m"]) > m:
                continue
            idx = int(p["i"])
            mark = sc[idx, m]
            if np.isfinite(mark) and mark > 0.0:
                p["last_mark"] = float(mark)
            unr += int(p["side_sign"]) * (float(p["last_mark"]) - float(p["ent_px"])) * int(p["shares"])
        cur_eq_mark = tape.opening_equity + realized + unr
        if cur_eq_mark > peak_eq:
            peak_eq = cur_eq_mark
        if not halted and peak_eq > 0.0 and (peak_eq - cur_eq_mark) / peak_eq * 1e4 >= risk.hard_halt_dd_bps:
            halted = True
            kept: list[dict[str, object]] = []
            for p in open_pos:
                if int(p["ent_m"]) > m:
                    turnover -= float(p["notional"])
                else:
                    kept.append(p)
            open_pos = kept
        if halted or m >= flat_m - 5:
            continue

        for wave in policy.waves:
            if (m + 1) in wave.entry_minutes:
                tranche_idx = wave.entry_minutes.index(m + 1)
                end_m_target = flat_m if wave.hold_minutes is None else (m + 1) + wave.hold_minutes
                open_tranche(wave, m, end_m_target, tranche_idx)

    for wave in policy.waves:
        if wave.entry_minutes[0] - 1 >= flat_m - 5 and wave.wave_id not in skipped_waves:
            skipped_waves.append(wave.wave_id)

    for p in list(open_pos):
        idx = int(p["i"])
        flat_px = sc[idx, flat_m]
        if not (np.isfinite(flat_px) and flat_px > 0.0):
            raise ValueError(f"Missing liquidation close bar for {V52_SYMBOLS[idx]} at flat_m={flat_m} on {tape.date}")
        close_pos(p, flat_m, float(flat_px), "EOD")

    return SessionResult(
        date=tape.date,
        opening_equity=tape.opening_equity,
        flat_minute=flat_m,
        halted=halted,
        net_pnl_usd=realized,
        peak_gross_usd=peak_gross,
        turnover_usd=turnover,
        skipped_waves=tuple(skipped_waves),
        trades=tuple(trades),
        wave_pnl_usd=dict(wave_pnl),
    )


def run_multiwave_backtest(
    sessions: list[SessionTape],
    policy: CapitalRecyclingPolicy,
    exec_cfg: ExecutionConfig,
    *,
    exclude_symbol: str | None = None,
) -> EvaluationSummary:
    """Run chronological multi-wave recycling backtest across ``sessions`` (using sessions[0] as prior seed)."""
    if len(sessions) < 2:
        raise ValueError("need at least 2 sessions (1 seed + >=1 evaluated)")
    daily_dates: list[str] = []
    daily_pnls: list[float] = []
    daily_turns: list[float] = []
    wave_pnl: dict[str, float] = defaultdict(float)
    symbol_pnl: dict[str, float] = defaultdict(float)
    long_pnl = 0.0
    short_pnl = 0.0
    long_trades = 0
    short_trades = 0
    peak_gross = 0.0
    total_trades = 0

    for idx in range(1, len(sessions)):
        res = simulate_session(policy, sessions[idx - 1], sessions[idx], exec_cfg, exclude_symbol=exclude_symbol)
        daily_dates.append(res.date)
        daily_pnls.append(res.net_pnl_usd)
        daily_turns.append(res.turnover_usd / (2.0 * max(res.opening_equity, 1.0)))
        peak_gross = max(peak_gross, res.peak_gross_usd)
        total_trades += len(res.trades)
        for wid, val in res.wave_pnl_usd.items():
            wave_pnl[wid] += val
        for tr in res.trades:
            symbol_pnl[tr.symbol] += tr.net_pnl_usd
            if tr.side == "LONG":
                long_pnl += tr.net_pnl_usd
                long_trades += 1
            else:
                short_pnl += tr.net_pnl_usd
                short_trades += 1

    arr = np.asarray(daily_pnls, dtype=np.float64)
    total = float(arr.sum())
    mean = float(arr.mean())
    std = float(arr.std())
    sharpe = float(mean / (std + 1e-12) * math.sqrt(252.0))
    ex_best = float((total - arr.max()) / max(1, len(arr) - 1)) if len(arr) > 1 else 0.0
    eq_curve = np.concatenate(([0.0], np.cumsum(arr)))
    mdd = float(np.max(np.maximum.accumulate(eq_curve) - eq_curve)) if len(eq_curve) else 0.0
    return EvaluationSummary(
        policy_name=policy.name,
        policy_sha256=policy_hash(policy),
        slip_bps_per_side=exec_cfg.slip_bps_per_side,
        delay_bars=exec_cfg.delay_bars,
        exec_feed=exec_cfg.exec_feed,
        n_sessions=len(arr),
        n_trades=total_trades,
        total_net_usd=total,
        mean_daily_usd=mean,
        ex_best_daily_usd=ex_best,
        annualized_sharpe=sharpe,
        max_drawdown_usd=mdd,
        win_days=int(np.sum(arr > 0.0)),
        peak_gross_usd=peak_gross,
        mean_round_trip_turns=float(np.mean(daily_turns)),
        long_pnl_usd=long_pnl,
        short_pnl_usd=short_pnl,
        long_trades=long_trades,
        short_trades=short_trades,
        wave_pnl_usd=dict(wave_pnl),
        daily_dates=tuple(daily_dates),
        daily_pnls=tuple(daily_pnls),
        symbol_pnl_usd=dict(symbol_pnl),
    )


def evaluate_replacement_opportunity(
    policy: ReplacementPolicy,
    incumbents: list[dict[str, float | int | str]],
    candidate_symbol: str,
    candidate_expected_reward_bps: float,
    current_minute: int,
) -> tuple[bool, str | None, float]:
    """Deterministic opportunity-cost replacement check."""
    if not policy.enabled:
        return False, None, 0.0
    if any(str(item["symbol"]) == candidate_symbol for item in incumbents):
        return False, None, 0.0
    eligible = []
    for item in incumbents:
        age = current_minute - int(item["entry_minute"])
        unr = float(item["unrealized_bps"])
        if age < policy.min_incumbent_age_minutes:
            continue
        if policy.require_incumbent_underwater and unr > 0.0:
            continue
        if unr <= policy.max_incumbent_unrealized_bps:
            eligible.append(item)
    if not eligible:
        return False, None, 0.0
    eligible.sort(key=lambda it: (float(it["unrealized_bps"]), str(it["symbol"])))
    worst = eligible[0]
    rem_reward = max(0.0, float(worst["remaining_reward_bps"]))
    margin = candidate_expected_reward_bps - rem_reward
    if margin < policy.minimum_edge_margin_bps:
        return False, None, margin
    return True, str(worst["symbol"]), margin


def run_signal_stream_replacement_replay(
    data_dir: Path | str,
    *,
    max_slots: int = 1,
    allow_replace: bool = False,
    entry_mode: Literal["quote_500ms", "next_open"] = "quote_500ms",
    gross_x: float = 1.5,
    sym_x: float = 0.5,
    hold_min: int = 45,
    tgt_mult: float = 1.5,
    slip_bps: float = 2.0,
    min_stop_bps: float = 30.0,
    min_tgt_bps: float = 15.0,
    replacement: ReplacementPolicy | None = None,
) -> SignalReplaySummary:
    """Replay real historical Jev ``signals.json`` proposals with slot reuse & opportunity-cost replacement."""
    if entry_mode not in ("quote_500ms", "next_open"):
        raise ValueError("entry_mode must be 'quote_500ms' or 'next_open'")
    if allow_replace and entry_mode == "quote_500ms":
        raise ValueError(
            "Opportunity-cost replacement requires bar-synchronized entry_mode='next_open'; "
            "1-minute OHLC bars cannot price intrabar incumbent liquidations in 'quote_500ms' mode"
        )
    base = Path(data_dir)
    with (base / "signals.json").open() as f:
        all_signals = json.load(f)
    rep = replacement if replacement is not None else ReplacementPolicy(enabled=allow_replace)
    dates = sorted({s[0] for s in all_signals})
    by_day: dict[str, list[list[object]]] = defaultdict(list)
    for s in all_signals:
        by_day[s[0]].append(s)
    sip_cache: dict[str, dict[str, dict[str, list[float]]]] = {}

    def get_sip(d: str) -> dict[str, dict[str, list[float]]]:
        if d not in sip_cache:
            with (base / "sip" / f"{d}.json").open() as f:
                sip_cache[d] = json.load(f)
        return sip_cache[d]

    day_pnls: list[float] = []
    repl_cnt = 0
    ntr = 0
    for d in dates:
        sip = get_sip(d)
        max_m = max(max((int(k) for k in sip[sym]), default=0) for sym in sip)
        cutoff = min(370, max_m - 15)
        rows = sorted(by_day[d], key=lambda x: float(x[1]))
        eq = float(rows[0][18])
        open_pos: list[dict[str, object]] = []
        stopped_until: dict[tuple[str, int], int] = {}
        day_pnl = 0.0

        def close_p(
            p: dict[str, object],
            m: int,
            px: float,
            reason: str,
            _stopped: dict[tuple[str, int], int] = stopped_until,
        ) -> None:
            nonlocal day_pnl, ntr
            side_sign = int(p["side"])
            ent_px = float(p["ent_px"])
            shares = int(p["shares"])
            notional = float(p["notional"])
            ret = side_sign * (px - ent_px) / ent_px
            sell_px = px if side_sign == 1 else ent_px
            fees = calc_round_trip_fees(shares, sell_px)
            day_pnl += notional * ret - fees
            ntr += 1
            if reason == "STOP":
                _stopped[(str(p["sym"]), side_sign)] = m + 15

        def adv(
            to_m: int,
            _sip: dict[str, dict[str, list[float]]] = sip,
            _date: str = d,
        ) -> None:
            nonlocal open_pos
            still: list[dict[str, object]] = []
            for p in open_pos:
                bars = _sip.get(str(p["sym"]), {})
                closed = False
                for m in range(int(p["last_m"]) + 1, min(to_m, int(p["end_m"])) + 1):
                    b = bars.get(str(m))
                    if b is None:
                        continue
                    bo, bh, bl, bc = b[0], b[1], b[2], b[3]
                    stop = float(p["stop"])
                    tgt = float(p["tgt"])
                    if bool(p["entry_close_only"]) and m == int(p["ent_m"]):
                        # In quote_500ms mode, only the entry bar's close is provably after the quoted fill.
                        if bc > 0:
                            if int(p["side"]) == 1:
                                if bc <= stop:
                                    close_p(p, m, bc * (1.0 - slip_bps / 1e4), "STOP")
                                    closed = True
                                    break
                                if bc >= tgt:
                                    close_p(p, m, tgt, "TGT")
                                    closed = True
                                    break
                            else:
                                if bc >= stop:
                                    close_p(p, m, bc * (1.0 + slip_bps / 1e4), "STOP")
                                    closed = True
                                    break
                                if bc <= tgt:
                                    close_p(p, m, tgt, "TGT")
                                    closed = True
                                    break
                        p["last_m"] = m
                        continue
                    if int(p["side"]) == 1:
                        if bo <= stop:
                            close_p(p, m, bo * (1.0 - slip_bps / 1e4), "STOP")
                            closed = True
                            break
                        if bo >= tgt:
                            close_p(p, m, tgt, "TGT")
                            closed = True
                            break
                        if bl <= stop:
                            close_p(p, m, stop * (1.0 - slip_bps / 1e4), "STOP")
                            closed = True
                            break
                        if bh >= tgt:
                            close_p(p, m, tgt, "TGT")
                            closed = True
                            break
                    else:
                        if bo >= stop:
                            close_p(p, m, bo * (1.0 + slip_bps / 1e4), "STOP")
                            closed = True
                            break
                        if bo <= tgt:
                            close_p(p, m, tgt, "TGT")
                            closed = True
                            break
                        if bh >= stop:
                            close_p(p, m, stop * (1.0 + slip_bps / 1e4), "STOP")
                            closed = True
                            break
                        if bl <= tgt:
                            close_p(p, m, tgt, "TGT")
                            closed = True
                            break
                    p["last_m"] = m
                if not closed and to_m >= int(p["end_m"]):
                    end_m = int(p["end_m"])
                    b = bars.get(str(end_m))
                    if b is None or b[3] <= 0:
                        raise ValueError(f"Missing scheduled exit bar for {p['sym']} at minute {end_m} on {_date}")
                    px = b[3] * (1.0 - slip_bps / 1e4) if int(p["side"]) == 1 else b[3] * (1.0 + slip_bps / 1e4)
                    close_p(p, end_m, px, "TIME")
                    closed = True
                if not closed:
                    still.append(p)
            open_pos = still

        for s in rows:
            tmin = float(s[1])
            sym = str(s[2])
            side = int(s[3])
            setup = str(s[4])
            ref, stop, tgt, rr = float(s[5]), float(s[6]), float(s[7]), float(s[8])
            lim = float(s[16])
            quotes = s[20]
            if tmin >= cutoff or setup in ("BASE_BREAKDOWN", "ORB30_BREAKDOWN_SHORT"):
                continue
            sb = abs(ref - stop) / ref * 1e4
            tb = abs(tgt - ref) / ref * 1e4
            if sb < min_stop_bps or tb < min_tgt_bps or (0.25 <= rr < 0.50):
                continue
            bars = sip.get(sym, {})
            if entry_mode == "quote_500ms":
                q = quotes[2] if isinstance(quotes, list) and len(quotes) > 2 else None
                if q is None:
                    continue
                ent_px = float(q[2] if side == 1 else q[1])
                if ent_px <= 0 or (side == 1 and ent_px > lim) or (side == -1 and ent_px < lim):
                    continue
                t_q = tmin + float(q[0]) / 60_000.0
                decision_m = math.floor(t_q)
                completed_m = decision_m - 1
                evict_bar_m = decision_m
                first_monitor_m = decision_m
                b = bars.get(str(decision_m))
                if b is None or b[4] <= 0:
                    continue
            else:
                decision_m = int(tmin) + 1
                completed_m = decision_m - 1
                evict_bar_m = decision_m
                first_monitor_m = decision_m
                b = bars.get(str(decision_m))
                if b is None or b[4] <= 0:
                    continue
                ent_px = b[0] * (1.0 + slip_bps / 1e4) if side == 1 else b[0] * (1.0 - slip_bps / 1e4)
            adv(completed_m)
            if stopped_until.get((sym, side), -1) > decision_m:
                continue
            if any(str(p["sym"]) == sym for p in open_pos):
                continue
            eff_tgt = ref + side * abs(tgt - ref) * tgt_mult
            if side * (ent_px - stop) <= 0 or side * (eff_tgt - ent_px) <= 0:
                continue
            if len(open_pos) >= max_slots:
                if not allow_replace:
                    continue
                incumbents: list[dict[str, float | int | str]] = []
                for p in open_pos:
                    pb = sip.get(str(p["sym"]), {}).get(str(completed_m))
                    if pb is None:
                        continue
                    unr_bps = int(p["side"]) * (pb[3] - float(p["ent_px"])) / float(p["ent_px"]) * 1e4
                    rem_bps = max(0.0, int(p["side"]) * (float(p["tgt"]) - pb[3]) / pb[3] * 1e4)
                    incumbents.append(
                        {
                            "symbol": str(p["sym"]),
                            "entry_minute": int(p["ent_m"]),
                            "unrealized_bps": unr_bps,
                            "remaining_reward_bps": rem_bps,
                        }
                    )
                cand_remaining_bps = max(0.0, side * (eff_tgt - ent_px) / ent_px * 1e4)
                should, evict_sym, _ = evaluate_replacement_opportunity(
                    rep, incumbents, sym, cand_remaining_bps, decision_m
                )
                if not should or evict_sym is None:
                    continue
                ev_p = next((p for p in open_pos if str(p["sym"]) == evict_sym), None)
                ev_b = sip.get(evict_sym, {}).get(str(evict_bar_m)) if ev_p is not None else None
                if ev_p is None or ev_b is None or ev_b[0] <= 0 or ev_b[4] <= 0:
                    continue
                ev_px = ev_b[0] * (1.0 - slip_bps / 1e4) if int(ev_p["side"]) == 1 else ev_b[0] * (1.0 + slip_bps / 1e4)
                # Verify candidate can afford >= 1 share under post-eviction exposure BEFORE closing incumbent.
                projected_gross = sum(float(p["notional"]) for p in open_pos) - float(ev_p["notional"])
                projected_want = min(
                    eq * sym_x,
                    eq * 0.0045 / max(abs(ent_px - stop) / ent_px, 0.0015),
                    max(0.0, eq * gross_x - projected_gross),
                )
                if int(projected_want // ent_px) <= 0:
                    continue
                open_pos.remove(ev_p)
                close_p(ev_p, evict_bar_m, ev_px, "REPLACE")
                repl_cnt += 1
            cur_gross = sum(float(p["notional"]) for p in open_pos)
            notional_want = min(
                eq * sym_x,
                eq * 0.0045 / max(abs(ent_px - stop) / ent_px, 0.0015),
                max(0.0, eq * gross_x - cur_gross),
            )
            shares = int(notional_want // ent_px)
            if shares <= 0:
                continue
            open_pos.append(
                {
                    "sym": sym,
                    "side": side,
                    "ent_m": decision_m,
                    "last_m": first_monitor_m - 1,
                    "entry_close_only": entry_mode == "quote_500ms",
                    "end_m": min(max_m - 5, decision_m + hold_min),
                    "ent_px": ent_px,
                    "stop": stop,
                    "tgt": eff_tgt,
                    "shares": shares,
                    "notional": shares * ent_px,
                }
            )
        adv(max_m)
        day_pnls.append(day_pnl)

    arr = np.asarray(day_pnls, dtype=np.float64)
    split = min(16, len(arr))
    return SignalReplaySummary(
        n_dates=len(arr),
        max_slots=max_slots,
        allow_replace=allow_replace,
        entry_mode=entry_mode,
        total_net_usd=float(arr.sum()),
        mean_daily_usd=float(arr.mean()) if len(arr) else 0.0,
        dev_mean_daily_usd=float(arr[:split].mean()) if split > 0 else 0.0,
        oos_mean_daily_usd=float(arr[split:].mean()) if len(arr) > split else 0.0,
        n_trades=ntr,
        replacements=repl_cnt,
    )


def paired_day_block_bootstrap(
    daily_a: tuple[float, ...] | list[float] | np.ndarray,
    daily_b: tuple[float, ...] | list[float] | np.ndarray | None = None,
    *,
    block_size: int = 3,
    draws: int = 10_000,
    seed: int = 42,
) -> dict[str, float]:
    """Deterministic paired moving-block bootstrap over daily net USD deltas."""
    a = np.asarray(daily_a, dtype=np.float64)
    diff = a if daily_b is None else a - np.asarray(daily_b, dtype=np.float64)
    n = len(diff)
    if n == 0:
        return {"mean": 0.0, "p_gt_zero": 0.0, "ci_low": 0.0, "ci_high": 0.0}
    bs = max(1, min(block_size, n))
    n_blocks = (n + bs - 1) // bs
    rng = np.random.default_rng(seed)
    means = np.empty(draws, dtype=np.float64)
    for d_idx in range(draws):
        starts = rng.integers(0, n - bs + 1, size=n_blocks)
        idx = np.concatenate([np.arange(s, s + bs) for s in starts])[:n]
        means[d_idx] = diff[idx].mean()
    return {
        "mean": float(diff.mean()),
        "p_gt_zero": float(np.mean(means > 0.0)),
        "ci_low": float(np.quantile(means, 0.025)),
        "ci_high": float(np.quantile(means, 0.975)),
    }


def leave_one_symbol_out(
    sessions: list[SessionTape],
    policy: CapitalRecyclingPolicy,
    exec_cfg: ExecutionConfig,
) -> list[tuple[str, float]]:
    out = [
        (sym, run_multiwave_backtest(sessions, policy, exec_cfg, exclude_symbol=sym).mean_daily_usd)
        for sym in STOCK_SYMBOLS
    ]
    out.sort(key=lambda item: item[1])
    return out


def monthly_attribution(summary: EvaluationSummary) -> dict[str, dict[str, float | int]]:
    by_month: dict[str, list[float]] = defaultdict(list)
    for d, pnl in zip(summary.daily_dates, summary.daily_pnls, strict=True):
        by_month[d[:7]].append(pnl)
    return {
        mo: {
            "n_days": len(vals),
            "total_usd": float(sum(vals)),
            "mean_daily_usd": float(np.mean(vals)),
            "win_days": sum(1 for v in vals if v > 0.0),
        }
        for mo, vals in sorted(by_month.items())
    }


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Evaluate strictly causal Bayn Jev multi-wave capital recycling.")
    parser.add_argument("--data-dir", required=True, help="Path to jevdata bundle directory")
    parser.add_argument("--start-date", default=None, help="Optional inclusive YYYY-MM-DD start date")
    parser.add_argument("--end-date", default=None, help="Optional inclusive YYYY-MM-DD end date")
    parser.add_argument("--seed-prev-dir", default=None, help="Optional directory containing prior session seed")
    parser.add_argument("--preset", choices=sorted(PRESETS), default="v52_two_wave_recycled")
    parser.add_argument("--slip-bps", type=float, default=2.0)
    parser.add_argument("--delay-bars", type=int, default=0)
    parser.add_argument("--exec-feed", choices=("sip", "iex"), default="sip")
    parser.add_argument("--json", action="store_true", help="Emit JSON summary")
    args = parser.parse_args(argv)

    sessions, has_seed = load_jevdata_sessions(
        args.data_dir,
        start_date=args.start_date,
        end_date=args.end_date,
        seed_prev_dir=args.seed_prev_dir,
    )
    if len(sessions) < 2:
        raise SystemExit("Need at least 2 sessions (including prior seed) to evaluate.")
    summary = run_multiwave_backtest(
        sessions,
        PRESETS[args.preset],
        ExecutionConfig(slip_bps_per_side=args.slip_bps, delay_bars=args.delay_bars, exec_feed=args.exec_feed),
    )
    if args.json:
        print(json.dumps({**asdict(summary), "has_prev_seed": has_seed}, indent=2))
    else:
        print(
            f"{summary.policy_name} ({summary.policy_sha256[:12]}) | "
            f"sessions={summary.n_sessions} (seed={has_seed}) trades={summary.n_trades} | "
            f"total={summary.total_net_usd:+,.2f} mean={summary.mean_daily_usd:+,.2f}/d "
            f"exBest={summary.ex_best_daily_usd:+,.2f}/d Sh={summary.annualized_sharpe:+.2f} "
            f"MaxDD=${summary.max_drawdown_usd:,.2f} peakGross=${summary.peak_gross_usd:,.0f} "
            f"turns={summary.mean_round_trip_turns:.2f}x | waves={summary.wave_pnl_usd}"
        )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
