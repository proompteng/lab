"""Offline causal additive Jev anchor frontier study.

Pure-stdlib, exact integer-microdollar study evaluating whether newly funded
additive proposal rows (where the incumbent v49 anchor resolver produced no
funded plan) carry an economic opportunity toward $500/session net (>$1,000
stretch) at unchanged Bayn PAPER risk (18bp stop budget, 20% max weight,
1 capital slot, 45m max hold, no final-window entries).

Key invariants:
- Never invents a second-stage Jev judgment for additive rows or marks them
  as authorized for execution (`has_stage2_judgment=False`,
  `authorized_for_execution=False`).
- Strictly separates hindsight opportunity ceilings (non-tradable),
  prespecified causal screens (proposal terms + strictly prior completed tape),
  and actual realized incumbent results (`observed.json`).
- Respects causal 1-slot occupancy at decision time (`decided_min < free_at_min`)
  and explicitly tracks incumbent displacement rather than summing overlaps.
- Fails closed on malformed OHLCV, missing entry/hold bars, zero-volume hold
  bars, duplicate bars, invalid bracket geometry, or receipt overlap with
  incumbent `selected.json`.

Strictly research/diagnostic only. Never executes orders or reads credentials.
"""

from __future__ import annotations

import argparse
import bisect
import collections
import hashlib
import itertools
import json
import math
import statistics
import sys
from collections.abc import Callable, Mapping, Sequence
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta
from decimal import Decimal, InvalidOperation
from pathlib import Path
from typing import Any
from zoneinfo import ZoneInfo

MICROS_PER_DOLLAR = 1_000_000
CENT_MICROS = 10_000
BPS_SCALE = 10_000
RR_SCALE = 10_000_000  # Exact integer cross-comparison scale for ranking

PROTOCOL_V49 = "bayn.jev.protocol.v49"
FEE_SCHEDULE_LABEL = "alpaca-brokerage-effective-dated-2026-10-12"
NY_TZ = ZoneInfo("America/New_York")

FLATTEN_BEFORE_CLOSE_MINUTES = 5
DEFAULT_ENTRY_CUTOFF_MINUTES_BEFORE_CLOSE = 45
INCUMBENT_ENTRY_CUTOFF_MINUTES_BEFORE_CLOSE = 5
MAX_HOLD_MINUTES = 45
BE30_TRIGGER_BPS = 30
BE30_BUFFER_BPS = 5
BE30_LIMIT_SLIPPAGE_BPS = 5
DEFAULT_POST_STOP_COOLDOWN_MINUTES = 15
DEFAULT_STRESS_BPS_PER_SIDE = (0, 1, 2, 5)

# Reference v49/v50 paper risk envelope (diagnostic audit thresholds)
REF_MAX_NOTIONAL_MICROS = 18_600_000_000  # ~20% of ~$92.8k-$93k NAV
REF_MAX_MODELED_LOSS_MICROS = 167_000_000  # ~18bp of ~$92.8k NAV (before fee/slippage tolerance)
TARGET_NET_PER_SESSION_MICROS = 500_000_000
STRETCH_NET_PER_SESSION_MICROS = 1_000_000_000

# Exact Q4 2026 fee schedule constants (services/bayn/src/strategy/execution-model/fees.ts)
SEC_SELL_RATE_MILLI_BPS = 206_000  # 0.206 bps * 1_000_000
TAF_SELL_PER_SHARE_MICROS_STANDARD = 195
TAF_MAX_PER_ORDER_MICROS = 9_790_000
CAT_PER_SHARE_MICROS = 3

LONG_SETUPS = frozenset({"BASE_BREAKOUT", "SUPPORT_RECOVERY"})
SHORT_SETUPS = frozenset({"RESISTANCE_REJECTION", "BASE_BREAKDOWN", "ORB30_BREAKDOWN_SHORT"})
STOP_EXIT_REASONS = frozenset({"STOP", "STOP_GAP", "BE30_STOP", "BE30_STOP_GAP"})
UNPRICED_STATUSES = frozenset({"MISSING_ENTRY_BAR", "UNPRICED_MISSING_HOLD_BAR", "UNPRICED_ZERO_VOLUME_HOLD_BAR"})
PENDING_NONFILL_STATUSES = frozenset({"UNFILLABLE", "INSUFFICIENT_VOLUME"})

DATA_LIMITATIONS = (
    "Operational sample window is strictly in-sample diagnostic evidence; no out-of-sample or forward claims.",
    "Partial or shortened trading sessions (if present) are evaluated on observed regular-session boundaries "
    "without extrapolating missing hours.",
    "Additive newly funded rows have NO second-stage Jev judgment; none is invented and none is authorized.",
    "Live-hold censorship: no entry decision cuts were recorded while the live Paper account held an open position.",
    "observed.json omits terminal orderType; stop-exit cooldowns for observed trips are inferred from duration/exit.",
    "1-minute SIP OHLCV bars cannot resolve sub-minute fill/exit sequencing, queue position, or NBBO spread/depth.",
    "Stop-limit gap-through events carry unmarketability risk where realized losses can exceed the stop-limit collar.",
    "Additive replay vs observed incumbents mixes OHLCV-simulated additive fills with realized incumbent fills; "
    "see causal_pure_sim_incumbent for pure-simulation deltas and the calibration section for proxy bias.",
)

SIMULATED_PROXY_WARNING = (
    "Simulated minute-bar arms are uncalibrated research proxies, NOT executable or realized earnings. "
    "Additive rows carry NO Stage-2 Jev judgment (`has_stage2_judgment=False`, `authorized_for_execution=False`)."
)


# ---------------------------------------------------------------------------
# Exact integer & decimal arithmetic helpers
# ---------------------------------------------------------------------------


def ceil_div(numerator: int, denominator: int) -> int:
    if denominator <= 0:
        raise ValueError("denominator must be positive")
    return -((-numerator) // denominator)


def ceil_to_cent(micros: int) -> int:
    return ceil_div(micros, CENT_MICROS) * CENT_MICROS


def floor_to_cent(micros: int) -> int:
    return (micros // CENT_MICROS) * CENT_MICROS


def round_half_up_div(numerator: int, denominator: int) -> int:
    if denominator <= 0:
        raise ValueError("denominator must be positive")
    if numerator >= 0:
        return (numerator + denominator // 2) // denominator
    return -((-numerator + denominator // 2) // denominator)


def decimal_to_micros_exact(value: Any, label: str = "price") -> int:
    if isinstance(value, bool) or not isinstance(value, (int, float, str, Decimal)):
        raise ValueError(f"Invalid numeric value for {label}: {value!r}")
    try:
        dec = Decimal(str(value))
    except InvalidOperation as exc:
        raise ValueError(f"Cannot parse decimal for {label}: {value!r}") from exc
    if not dec.is_finite():
        raise ValueError(f"Non-finite {label}: {value!r}")
    scaled = dec * MICROS_PER_DOLLAR
    rounded = int(scaled)
    if scaled != rounded:
        raise ValueError(f"Sub-microdollar precision in {label}: {value!r}")
    return rounded


def stress_cost_micros(turnover_micros: int, bps_per_side: int) -> int:
    if turnover_micros < 0 or bps_per_side < 0:
        raise ValueError("turnover and bps must be non-negative")
    if bps_per_side == 0 or turnover_micros == 0:
        return 0
    return round_half_up_div(turnover_micros * bps_per_side, BPS_SCALE)


def micros_to_usd(micros: int | None, digits: int = 2) -> float | None:
    if micros is None:
        return None
    return round(micros / MICROS_PER_DOLLAR, digits)


def parse_utc_timestamp(ts: str, *, require_z: bool = False) -> datetime:
    if not isinstance(ts, str) or not ts:
        raise ValueError(f"Invalid timestamp: {ts!r}")
    if require_z and not ts.endswith("Z"):
        raise ValueError(f"Timestamp must end with 'Z': {ts!r}")
    dt = datetime.fromisoformat(ts.replace("Z", "+00:00"))
    if dt.tzinfo is None:
        raise ValueError(f"Timestamp must include timezone: {ts!r}")
    return dt.astimezone(UTC)


def minute_epoch(dt: datetime) -> int:
    return math.floor(dt.timestamp() / 60)


def sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as fh:
        for chunk in iter(lambda: fh.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def verify_file_sha256(path: Path, expected: str | None, label: str) -> str:
    actual = sha256_file(path)
    if expected is not None:
        norm = expected.strip().lower()
        if len(norm) != 64 or any(c not in "0123456789abcdef" for c in norm):
            raise ValueError(f"Invalid expected SHA-256 for {label}: {expected!r}")
        if actual != norm:
            raise ValueError(f"SHA-256 mismatch for {label}: expected {norm}, got {actual}")
    return actual


def write_and_verify_text(path: Path, content: str, *, expect_json: bool = False) -> str:
    """Write UTF-8 text, read back from disk, verify bytes/SHA-256 (and optional JSON), return digest."""
    expected_bytes = content.encode("utf-8")
    expected_sha = hashlib.sha256(expected_bytes).hexdigest()
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(expected_bytes)
    readback_bytes = path.read_bytes()
    actual_sha = hashlib.sha256(readback_bytes).hexdigest()
    if readback_bytes != expected_bytes or actual_sha != expected_sha:
        raise OSError(
            f"Readback verification failed for {path}: expected sha256={expected_sha}, got sha256={actual_sha}"
        )
    if expect_json:
        try:
            json.loads(readback_bytes.decode("utf-8"))
        except (UnicodeDecodeError, json.JSONDecodeError) as exc:
            raise OSError(f"JSON readback verification failed for {path}: {exc}") from exc
    return actual_sha


def calculate_session_fees_micros(
    *,
    session_date: str,
    sell_notional_micros: int,
    total_shares_both_sides: int,
    sell_order_shares: Sequence[int] = (),
) -> dict[str, int]:
    """Session-aggregated equity regulatory fees matching ``fees.ts``.

    Implements ``alpaca-brokerage-effective-dated-2026-10-12``:
    - SEC sell fee: 0.206 bps of sell notional, ceil to $0.01
    - TAF sell fee: $0 in Q4 2026 (2026-10-01..2026-12-31), else 195 micros/sell-share
      capped at $9.79 per sell order, ceil to $0.01
    - CAT fee: 3 micros/share across both sides, ceil to $0.01
    """
    if sell_notional_micros < 0 or total_shares_both_sides < 0:
        raise ValueError("Fee inputs must be non-negative")
    if session_date < "2026-07-01" or session_date >= "2029-01-01":
        raise ValueError(f"Unsupported equity fee schedule date: {session_date}")
    taf_per_share = 0 if "2026-10-01" <= session_date < "2027-01-01" else TAF_SELL_PER_SHARE_MICROS_STANDARD

    sec_den = BPS_SCALE * MICROS_PER_DOLLAR * MICROS_PER_DOLLAR
    sec_num = sell_notional_micros * SEC_SELL_RATE_MILLI_BPS * MICROS_PER_DOLLAR
    sec_micros = 0 if sec_num == 0 else ceil_div(sec_num, sec_den * CENT_MICROS) * CENT_MICROS

    if taf_per_share == 0 or not sell_order_shares:
        taf_micros = 0
    else:
        taf_raw = sum(min(int(sh) * taf_per_share, TAF_MAX_PER_ORDER_MICROS) for sh in sell_order_shares if sh > 0)
        taf_micros = 0 if taf_raw == 0 else ceil_to_cent(taf_raw)

    cat_raw = total_shares_both_sides * CAT_PER_SHARE_MICROS
    cat_micros = 0 if cat_raw == 0 else ceil_to_cent(cat_raw)

    total = sec_micros + taf_micros + cat_micros
    return {
        "commission_micros": 0,
        "sec_micros": sec_micros,
        "taf_micros": taf_micros,
        "cat_micros": cat_micros,
        "total_micros": total,
    }


def _require_int(obj: Mapping[str, Any], key: str, *, positive: bool = False, non_negative: bool = False) -> int:
    if key not in obj:
        raise ValueError(f"Missing required integer field {key!r}")
    val = obj[key]
    if isinstance(val, bool) or not isinstance(val, int):
        raise ValueError(f"Expected integer for {key!r}, got {val!r}")
    if positive and val <= 0:
        raise ValueError(f"Expected positive integer for {key!r}, got {val}")
    if non_negative and val < 0:
        raise ValueError(f"Expected non-negative integer for {key!r}, got {val}")
    return val


def _require_str(obj: Mapping[str, Any], key: str) -> str:
    if key not in obj:
        raise ValueError(f"Missing required string field {key!r}")
    val = obj[key]
    if not isinstance(val, str) or not val:
        raise ValueError(f"Expected non-empty string for {key!r}, got {val!r}")
    return val


def parse_early_closes(raw_items: Sequence[str] | None) -> dict[str, int]:
    """Parse ``YYYY-MM-DD=HH:MM`` UTC early-close overrides into close minute_epoch."""
    overrides: dict[str, int] = {}
    if not raw_items:
        return overrides
    for item in raw_items:
        if "=" not in item:
            raise ValueError(f"Invalid --early-close format (expected YYYY-MM-DD=HH:MM): {item!r}")
        date_str, hm_str = item.split("=", 1)
        if date_str in overrides:
            raise ValueError(f"Duplicate --early-close date: {date_str}")
        dt = parse_utc_timestamp(f"{date_str}T{hm_str}:00Z", require_z=True)
        overrides[date_str] = minute_epoch(dt)
    return overrides


def session_bounds_utc(session_date: str, early_closes: Mapping[str, int] | None = None) -> tuple[int, int]:
    """Return ``(open_min, close_min)`` UTC minute epochs for a regular US equity session."""
    year, month, day = (int(x) for x in session_date.split("-"))
    ny_open = datetime(year, month, day, 9, 30, tzinfo=NY_TZ).astimezone(UTC)
    ny_close = datetime(year, month, day, 16, 0, tzinfo=NY_TZ).astimezone(UTC)
    open_min = minute_epoch(ny_open)
    close_min = early_closes[session_date] if early_closes and session_date in early_closes else minute_epoch(ny_close)
    if close_min <= open_min + FLATTEN_BEFORE_CLOSE_MINUTES:
        raise ValueError(f"Invalid session bounds for {session_date}: open_min={open_min}, close_min={close_min}")
    return open_min, close_min


# ---------------------------------------------------------------------------
# Data models
# ---------------------------------------------------------------------------


@dataclass(frozen=True)
class Bar:
    symbol: str
    at: str
    session: str
    minute: int
    open_micros: int
    high_micros: int
    low_micros: int
    close_micros: int
    volume: int


@dataclass(frozen=True)
class CausalFeatures:
    ew_session_ret_bps: float | None
    ew_15m_ret_bps: float | None
    sym_session_ret_bps: float | None
    sym_15m_ret_bps: float | None
    sym_vs_vwap_bps: float | None
    sym_rvol_15m: float | None
    limit_vs_last_close_bps: float | None


@dataclass(frozen=True)
class Proposal:
    source: str  # "ADDITIVE" | "SELECTED"
    session: str
    decided: str
    decided_dt: datetime
    decided_min: int
    entry_min: int
    session_open_min: int
    session_close_min: int
    flatten_min: int
    minutes_to_close: float
    symbol: str
    side: str  # "LONG" | "SHORT"
    shares: int
    limit_micros: int
    stop_micros: int
    stop_limit_micros: int
    target_micros: int
    setup: str
    modeled_gain_micros: int
    modeled_loss_micros: int
    notional_micros: int
    stop_bps: float
    target_bps: float
    modeled_rr: float
    modeled_rr_scaled: int
    has_stage2_judgment: bool
    authorized_for_execution: bool
    features: CausalFeatures | None = None

    @property
    def receipt_key(self) -> tuple[str, str, str]:
        return (self.session, self.decided, self.symbol)

    @property
    def cut_key(self) -> tuple[str, str]:
        return (self.session, self.decided)


@dataclass(frozen=True)
class ObservedTrip:
    session: str
    symbol: str
    side: str
    decided: str
    decided_dt: datetime
    decided_min: int
    placed: str
    first_fill_at: str
    first_fill_dt: datetime
    last_entry_at: str
    first_exit_at: str
    last_exit_at: str
    last_exit_dt: datetime
    obs_entry_min: int
    obs_free_at_min: int
    shares: int
    entry_notional_micros: int
    exit_notional_micros: int
    gross_micros: int
    turnover_micros: int
    sell_notional_micros: int
    reg_fee_approx_micros: int
    plan_reward_micros: int
    plan_risk_micros: int
    inferred_stop_exit: bool
    matched_selected: Proposal


@dataclass(frozen=True)
class SimConfig:
    fill_model: str = "realistic_adverse"  # "realistic_adverse" | "strict" | "optimistic"
    use_be30: bool = True
    post_stop_cooldown_minutes: int = DEFAULT_POST_STOP_COOLDOWN_MINUTES
    additive_entry_cutoff_minutes_before_close: int = DEFAULT_ENTRY_CUTOFF_MINUTES_BEFORE_CLOSE
    incumbent_entry_cutoff_minutes_before_close: int = INCUMBENT_ENTRY_CUTOFF_MINUTES_BEFORE_CLOSE

    def __post_init__(self) -> None:
        if self.fill_model not in {"realistic_adverse", "strict", "optimistic"}:
            raise ValueError(f"Unsupported fill_model: {self.fill_model!r}")
        if self.post_stop_cooldown_minutes < 0:
            raise ValueError("post_stop_cooldown_minutes must be non-negative")
        if self.additive_entry_cutoff_minutes_before_close < FLATTEN_BEFORE_CLOSE_MINUTES:
            raise ValueError("additive_entry_cutoff_minutes_before_close must be >= flatten cutoff")
        if self.incumbent_entry_cutoff_minutes_before_close < FLATTEN_BEFORE_CLOSE_MINUTES:
            raise ValueError("incumbent_entry_cutoff_minutes_before_close must be >= flatten cutoff")


@dataclass(frozen=True)
class TradeResult:
    status: str
    proposal: Proposal
    entry_min: int | None = None
    exit_min: int | None = None
    free_at_min: int | None = None
    fill_price_micros: int | None = None
    exit_price_micros: int | None = None
    exit_reason: str | None = None
    be30_armed: bool = False
    stop_limit_breached_gap: bool = False
    gross_micros: int = 0
    turnover_micros: int = 0
    sell_notional_micros: int = 0
    reg_fee_approx_micros: int = 0

    def net_approx_micros(self, bps_per_side: int) -> int:
        return self.gross_micros - self.reg_fee_approx_micros - stress_cost_micros(self.turnover_micros, bps_per_side)


@dataclass(frozen=True)
class ExecutedTrade:
    session: str
    origin: str  # "INCUMBENT_OBSERVED" | "INCUMBENT_SIM" | "ADDITIVE_SIM"
    symbol: str
    side: str
    setup: str
    decided: str
    decided_min: int
    entry_min: int
    exit_min: int
    free_at_min: int
    shares: int
    gross_micros: int
    turnover_micros: int
    sell_notional_micros: int
    reg_fee_approx_micros: int
    exit_reason: str
    be30_armed: bool = False
    stop_limit_breached_gap: bool = False
    fill_price_micros: int | None = None
    exit_price_micros: int | None = None
    modeled_gain_micros: int = 0
    modeled_loss_micros: int = 0
    has_stage2_judgment: bool = False
    authorized_for_execution: bool = False
    entry_dt: datetime | None = None
    free_at_dt: datetime | None = None

    def net_approx_micros(self, bps_per_side: int) -> int:
        return self.gross_micros - self.reg_fee_approx_micros - stress_cost_micros(self.turnover_micros, bps_per_side)


# ---------------------------------------------------------------------------
# Strict input loaders & validators
# ---------------------------------------------------------------------------


def load_ohlcv(
    path: Path,
    *,
    expected_sha256: str | None = None,
    early_closes: Mapping[str, int] | None = None,
) -> tuple[str, dict[tuple[str, int], Bar], list[str], dict[str, dict[str, Any]]]:
    digest = verify_file_sha256(path, expected_sha256, "ohlcv")
    raw = json.loads(path.read_text(encoding="utf-8"))
    if not isinstance(raw, list) or not raw:
        raise ValueError("OHLCV input must be a non-empty JSON array")

    bars: dict[tuple[str, int], Bar] = {}
    symbols_set: set[str] = set()
    session_mins: dict[str, list[int]] = collections.defaultdict(list)
    session_counts: dict[str, int] = collections.Counter()

    for idx, row in enumerate(raw):
        if not isinstance(row, Mapping):
            raise ValueError(f"OHLCV row {idx} must be an object")
        symbol = _require_str(row, "symbol")
        at = _require_str(row, "at")
        dt = parse_utc_timestamp(at, require_z=True)
        if dt.second != 0 or dt.microsecond != 0:
            raise ValueError(f"OHLCV bar not aligned to whole minute at row {idx}: {at!r}")
        m = minute_epoch(dt)
        key = (symbol, m)
        if key in bars:
            raise ValueError(f"Duplicate OHLCV bar for {symbol} at {at}")

        op = decimal_to_micros_exact(row.get("open"), f"open[{idx}]")
        hi = decimal_to_micros_exact(row.get("high"), f"high[{idx}]")
        lo = decimal_to_micros_exact(row.get("low"), f"low[{idx}]")
        cl = decimal_to_micros_exact(row.get("close"), f"close[{idx}]")
        if op <= 0 or hi <= 0 or lo <= 0 or cl <= 0:
            raise ValueError(f"Non-positive OHLC price on {symbol} at {at}")
        if lo > hi or hi < max(op, cl) or lo > min(op, cl):
            raise ValueError(f"Malformed OHLC geometry on {symbol} at {at}: O={op} H={hi} L={lo} C={cl}")

        vol_raw = row.get("volume")
        if isinstance(vol_raw, bool) or not isinstance(vol_raw, int) or vol_raw < 0:
            raise ValueError(f"Invalid integer volume on {symbol} at {at}: {vol_raw!r}")

        ny_date = dt.astimezone(NY_TZ).strftime("%Y-%m-%d")
        bars[key] = Bar(
            symbol=symbol,
            at=at,
            session=ny_date,
            minute=m,
            open_micros=op,
            high_micros=hi,
            low_micros=lo,
            close_micros=cl,
            volume=vol_raw,
        )
        symbols_set.add(symbol)
        session_mins[ny_date].append(m)
        session_counts[ny_date] += 1

    session_info: dict[str, dict[str, Any]] = {}
    for sess in sorted(session_mins):
        open_min, close_min = session_bounds_utc(sess, early_closes)
        obs_min = min(session_mins[sess])
        obs_max = max(session_mins[sess])
        shortened_detected = obs_max < close_min - 30
        session_info[sess] = {
            "open_min": open_min,
            "close_min": close_min,
            "flatten_min": close_min - FLATTEN_BEFORE_CLOSE_MINUTES,
            "observed_min_bar": obs_min,
            "observed_max_bar": obs_max,
            "total_bars": session_counts[sess],
            "shortened_detected": shortened_detected,
        }
    return digest, bars, sorted(symbols_set), session_info


def _compute_causal_features(
    *,
    bars: Mapping[tuple[str, int], Bar],
    universe: Sequence[str],
    symbol: str,
    side: str,
    limit_micros: int,
    session_open_min: int,
    decided_min: int,
    entry_min: int,
    cache: dict[tuple[str, int, int], tuple[float | None, float | None]],
) -> CausalFeatures:
    last_completed_min = decided_min - 1
    if not (last_completed_min < decided_min < entry_min):
        raise ValueError(
            f"Causality violation: last_completed_min={last_completed_min}, "
            f"decided_min={decided_min}, entry_min={entry_min}"
        )
    if last_completed_min < session_open_min:
        return CausalFeatures(None, None, None, None, None, None, None)

    cache_key = ("__BASKET__", session_open_min, last_completed_min)
    if cache_key in cache:
        ew_sess, ew_15m = cache[cache_key]
    else:
        sess_rets: list[float] = []
        ret15_list: list[float] = []
        m15 = last_completed_min - 15
        for sym in universe:
            b_now = bars.get((sym, last_completed_min))
            if b_now is None or b_now.volume <= 0:
                continue
            b_open = bars.get((sym, session_open_min))
            if b_open is not None and b_open.open_micros > 0:
                sess_rets.append((b_now.close_micros - b_open.open_micros) / b_open.open_micros * BPS_SCALE)
            if m15 >= session_open_min:
                b_prev = bars.get((sym, m15))
                if b_prev is not None and b_prev.close_micros > 0:
                    ret15_list.append((b_now.close_micros - b_prev.close_micros) / b_prev.close_micros * BPS_SCALE)
        ew_sess = (sum(sess_rets) / len(sess_rets)) if sess_rets else None
        ew_15m = (sum(ret15_list) / len(ret15_list)) if ret15_list else None
        cache[cache_key] = (ew_sess, ew_15m)

    sym_now = bars.get((symbol, last_completed_min))
    sym_sess_ret: float | None = None
    sym_15m_ret: float | None = None
    limit_vs_close: float | None = None
    if sym_now is not None and sym_now.close_micros > 0:
        b_open = bars.get((symbol, session_open_min))
        if b_open is not None and b_open.open_micros > 0:
            sym_sess_ret = (sym_now.close_micros - b_open.open_micros) / b_open.open_micros * BPS_SCALE
        m15 = last_completed_min - 15
        if m15 >= session_open_min:
            b_prev = bars.get((symbol, m15))
            if b_prev is not None and b_prev.close_micros > 0:
                sym_15m_ret = (sym_now.close_micros - b_prev.close_micros) / b_prev.close_micros * BPS_SCALE
        if side == "LONG":
            limit_vs_close = (limit_micros - sym_now.close_micros) / sym_now.close_micros * BPS_SCALE
        else:
            limit_vs_close = (sym_now.close_micros - limit_micros) / sym_now.close_micros * BPS_SCALE

    # Causal cumulative VWAP (typical price (H+L+C)/3) across [session_open_min, last_completed_min]
    sym_vs_vwap: float | None = None
    if sym_now is not None and sym_now.close_micros > 0:
        num = 0
        den = 0
        for mm in range(session_open_min, last_completed_min + 1):
            bb = bars.get((symbol, mm))
            if bb is not None and bb.volume > 0:
                typ_x3 = bb.high_micros + bb.low_micros + bb.close_micros
                num += typ_x3 * bb.volume
                den += 3 * bb.volume
        if den > 0:
            vwap = num / den
            if vwap > 0:
                sym_vs_vwap = (sym_now.close_micros - vwap) / vwap * BPS_SCALE

    # Causal RVOL: mean volume [m-4..m] / median volume [m-19..m-5] (>=10 positive-volume baseline bars)
    sym_rvol: float | None = None
    cur_vols: list[int] = []
    for mm in range(max(session_open_min, last_completed_min - 4), last_completed_min + 1):
        bb = bars.get((symbol, mm))
        if bb is not None and bb.volume > 0:
            cur_vols.append(bb.volume)
    base_vols: list[int] = []
    for mm in range(max(session_open_min, last_completed_min - 19), last_completed_min - 4):
        if mm < session_open_min:
            continue
        bb = bars.get((symbol, mm))
        if bb is not None and bb.volume > 0:
            base_vols.append(bb.volume)
    if len(cur_vols) >= 3 and len(base_vols) >= 10:
        med = statistics.median(base_vols)
        if med > 0:
            sym_rvol = (sum(cur_vols) / len(cur_vols)) / med

    return CausalFeatures(
        ew_session_ret_bps=ew_sess,
        ew_15m_ret_bps=ew_15m,
        sym_session_ret_bps=sym_sess_ret,
        sym_15m_ret_bps=sym_15m_ret,
        sym_vs_vwap_bps=sym_vs_vwap,
        sym_rvol_15m=sym_rvol,
        limit_vs_last_close_bps=limit_vs_close,
    )


def load_proposals(
    path: Path,
    *,
    source: str,
    label: str,
    expected_sha256: str | None = None,
    early_closes: Mapping[str, int] | None = None,
    bars: Mapping[tuple[str, int], Bar] | None = None,
    universe: Sequence[str] = (),
) -> tuple[str, list[Proposal]]:
    if source not in {"ADDITIVE", "SELECTED"}:
        raise ValueError(f"Invalid proposal source: {source!r}")
    digest = verify_file_sha256(path, expected_sha256, label)
    raw = json.loads(path.read_text(encoding="utf-8"))
    if not isinstance(raw, list):
        raise ValueError(f"{label} input must be a JSON array")

    proposals: list[Proposal] = []
    cache: dict[tuple[str, int, int], tuple[float | None, float | None]] = {}
    has_stage2 = source == "SELECTED"
    for idx, row in enumerate(raw):
        if not isinstance(row, Mapping):
            raise ValueError(f"{label}[{idx}] must be an object")
        session = _require_str(row, "session")
        decided = _require_str(row, "decided")
        symbol = _require_str(row, "symbol")
        side = _require_str(row, "side")
        setup = _require_str(row, "setup")

        if side not in {"LONG", "SHORT"}:
            raise ValueError(f"{label}[{idx}] invalid side: {side!r}")
        if side == "LONG" and setup not in LONG_SETUPS:
            raise ValueError(f"{label}[{idx}] side/setup mismatch: LONG with {setup}")
        if side == "SHORT" and setup not in SHORT_SETUPS:
            raise ValueError(f"{label}[{idx}] side/setup mismatch: SHORT with {setup}")

        dec_dt = parse_utc_timestamp(decided)
        ny_date = dec_dt.astimezone(NY_TZ).strftime("%Y-%m-%d")
        if ny_date != session:
            raise ValueError(f"{label}[{idx}] session {session} mismatches ET trading date {ny_date} for {decided}")

        shares = _require_int(row, "shares", positive=True)
        limit_micros = _require_int(row, "limitMicros", positive=True)
        stop_micros = _require_int(row, "stopMicros", positive=True)
        stop_limit_micros = _require_int(row, "stopLimitMicros", positive=True)
        target_micros = _require_int(row, "targetMicros", positive=True)
        modeled_gain = _require_int(row, "modeledGainMicros", positive=True)
        modeled_loss = _require_int(row, "modeledLossMicros", positive=True)

        if side == "LONG":
            if not (stop_limit_micros <= stop_micros < limit_micros < target_micros):
                raise ValueError(
                    f"{label}[{idx}] invalid LONG bracket geometry on {symbol} {decided}: "
                    f"stopLimit={stop_limit_micros} stop={stop_micros} limit={limit_micros} target={target_micros}"
                )
            stop_bps = (limit_micros - stop_micros) / limit_micros * BPS_SCALE
            target_bps = (target_micros - limit_micros) / limit_micros * BPS_SCALE
        else:
            if not (target_micros < limit_micros < stop_micros <= stop_limit_micros):
                raise ValueError(
                    f"{label}[{idx}] invalid SHORT bracket geometry on {symbol} {decided}: "
                    f"target={target_micros} limit={limit_micros} stop={stop_micros} stopLimit={stop_limit_micros}"
                )
            stop_bps = (stop_micros - limit_micros) / limit_micros * BPS_SCALE
            target_bps = (limit_micros - target_micros) / limit_micros * BPS_SCALE

        open_min, close_min = session_bounds_utc(session, early_closes)
        flatten_min = close_min - FLATTEN_BEFORE_CLOSE_MINUTES
        dec_min = minute_epoch(dec_dt)
        entry_min = dec_min + 1
        close_dt = datetime.fromtimestamp(close_min * 60, tz=UTC)
        minutes_to_close = (close_dt - dec_dt).total_seconds() / 60.0

        features: CausalFeatures | None = None
        if bars is not None and universe:
            features = _compute_causal_features(
                bars=bars,
                universe=universe,
                symbol=symbol,
                side=side,
                limit_micros=limit_micros,
                session_open_min=open_min,
                decided_min=dec_min,
                entry_min=entry_min,
                cache=cache,
            )

        proposals.append(
            Proposal(
                source=source,
                session=session,
                decided=decided,
                decided_dt=dec_dt,
                decided_min=dec_min,
                entry_min=entry_min,
                session_open_min=open_min,
                session_close_min=close_min,
                flatten_min=flatten_min,
                minutes_to_close=minutes_to_close,
                symbol=symbol,
                side=side,
                shares=shares,
                limit_micros=limit_micros,
                stop_micros=stop_micros,
                stop_limit_micros=stop_limit_micros,
                target_micros=target_micros,
                setup=setup,
                modeled_gain_micros=modeled_gain,
                modeled_loss_micros=modeled_loss,
                notional_micros=shares * limit_micros,
                stop_bps=stop_bps,
                target_bps=target_bps,
                modeled_rr=modeled_gain / modeled_loss,
                modeled_rr_scaled=(modeled_gain * RR_SCALE) // modeled_loss,
                has_stage2_judgment=has_stage2,
                authorized_for_execution=False,
                features=features,
            )
        )
    return digest, proposals


def validate_disjoint_receipts(additive: Sequence[Proposal], selected: Sequence[Proposal]) -> None:
    """Fail closed if any (session, decided, symbol) overlaps between additive and selected."""
    sel_receipts = {p.receipt_key for p in selected}
    overlap = sorted({p.receipt_key for p in additive} & sel_receipts)
    if overlap:
        raise ValueError(f"Additive/selected receipt overlap detected ({len(overlap)}): first={overlap[0]}")
    if len(sel_receipts) != len(selected):
        raise ValueError("Duplicate (session, decided, symbol) inside selected.json")
    sel_cuts = {p.cut_key for p in selected}
    if len(sel_cuts) != len(selected):
        raise ValueError("Multiple selected rows share the same (session, decided) cut")


def load_observed(
    path: Path,
    *,
    selected: Sequence[Proposal],
    expected_sha256: str | None = None,
) -> tuple[str, list[ObservedTrip], dict[str, int], dict[str, Any]]:
    digest = verify_file_sha256(path, expected_sha256, "observed")
    raw = json.loads(path.read_text(encoding="utf-8"))
    if not isinstance(raw, Mapping):
        raise ValueError("observed.json must be a JSON object")
    protocol = _require_str(raw, "protocol")
    if protocol != PROTOCOL_V49:
        raise ValueError(f"Unsupported observed protocol: expected {PROTOCOL_V49}, got {protocol}")
    trips_raw = raw.get("trips")
    fees_raw = raw.get("feesMicrosByDay")
    if not isinstance(trips_raw, list):
        raise ValueError("observed.json 'trips' must be a list")
    if not isinstance(fees_raw, Mapping):
        raise ValueError("observed.json 'feesMicrosByDay' must be an object")

    fees_by_day: dict[str, int] = {}
    for day, val in sorted(fees_raw.items()):
        if not isinstance(day, str) or isinstance(val, bool) or not isinstance(val, int) or val < 0:
            raise ValueError(f"Invalid feesMicrosByDay entry: {day!r}={val!r}")
        fees_by_day[day] = val

    selected_by_key = {(p.decided, p.symbol, p.side): p for p in selected}
    trips: list[ObservedTrip] = []
    seen_keys: set[tuple[str, str, str]] = set()
    by_session: dict[str, list[ObservedTrip]] = collections.defaultdict(list)

    for idx, t in enumerate(trips_raw):
        if not isinstance(t, Mapping):
            raise ValueError(f"observed.trips[{idx}] must be an object")
        symbol = _require_str(t, "symbol")
        side = _require_str(t, "side")
        if side not in {"LONG", "SHORT"}:
            raise ValueError(f"observed.trips[{idx}] invalid side: {side!r}")
        decided = _require_str(t, "decided")
        placed = _require_str(t, "placed")
        first_fill_at = _require_str(t, "firstFillAt")
        last_entry_at = _require_str(t, "lastEntryAt")
        first_exit_at = _require_str(t, "firstExitAt")
        last_exit_at = _require_str(t, "lastExitAt")

        key = (decided, symbol, side)
        if key in seen_keys:
            raise ValueError(f"Duplicate observed trip key: {key}")
        seen_keys.add(key)
        matched = selected_by_key.get(key)
        if matched is None:
            raise ValueError(f"Observed trip {key} has no matching row in selected.json")

        dec_dt = parse_utc_timestamp(decided)
        first_fill_dt = parse_utc_timestamp(first_fill_at)
        last_exit_dt = parse_utc_timestamp(last_exit_at)
        if not (dec_dt <= first_fill_dt <= last_exit_dt):
            raise ValueError(f"Invalid observed trip chronology on {key}: {decided} / {first_fill_at} / {last_exit_at}")

        shares = _require_int(t, "shares", positive=True)
        entry_notional = _require_int(t, "entryMicros", positive=True)
        exit_notional = _require_int(t, "exitMicros", positive=True)
        plan_reward = _require_int(t, "planRewardMicros", positive=True)
        plan_risk = _require_int(t, "planRiskMicros", positive=True)

        if side == "LONG":
            gross = exit_notional - entry_notional
            sell_notional = exit_notional
            avg_exit_px = exit_notional // shares
            hit_stop_px = avg_exit_px <= matched.stop_micros
        else:
            gross = entry_notional - exit_notional
            sell_notional = entry_notional
            avg_exit_px = ceil_div(exit_notional, shares)
            hit_stop_px = avg_exit_px >= matched.stop_micros

        turnover = entry_notional + exit_notional
        reg_fee_approx = calculate_session_fees_micros(
            session_date=matched.session,
            sell_notional_micros=sell_notional,
            total_shares_both_sides=2 * shares,
            sell_order_shares=(shares,),
        )["total_micros"]

        hold_seconds = (last_exit_dt - first_fill_dt).total_seconds()
        inferred_stop = hit_stop_px or (gross < 0 and hold_seconds < 44 * 60)

        obs_entry_min = minute_epoch(first_fill_dt)
        if last_exit_dt.second == 0 and last_exit_dt.microsecond == 0:
            obs_free_at_min = minute_epoch(last_exit_dt)
        else:
            obs_free_at_min = minute_epoch(last_exit_dt) + 1

        trip = ObservedTrip(
            session=matched.session,
            symbol=symbol,
            side=side,
            decided=decided,
            decided_dt=dec_dt,
            decided_min=minute_epoch(dec_dt),
            placed=placed,
            first_fill_at=first_fill_at,
            first_fill_dt=first_fill_dt,
            last_entry_at=last_entry_at,
            first_exit_at=first_exit_at,
            last_exit_at=last_exit_at,
            last_exit_dt=last_exit_dt,
            obs_entry_min=obs_entry_min,
            obs_free_at_min=obs_free_at_min,
            shares=shares,
            entry_notional_micros=entry_notional,
            exit_notional_micros=exit_notional,
            gross_micros=gross,
            turnover_micros=turnover,
            sell_notional_micros=sell_notional,
            reg_fee_approx_micros=reg_fee_approx,
            plan_reward_micros=plan_reward,
            plan_risk_micros=plan_risk,
            inferred_stop_exit=inferred_stop,
            matched_selected=matched,
        )
        trips.append(trip)
        by_session[matched.session].append(trip)

    trips.sort(key=lambda tr: (tr.session, tr.first_fill_dt, tr.symbol, tr.side))

    # Reconcile posted session fees & verify observed trips do not overlap each other
    all_sessions = sorted({p.session for p in selected} | set(fees_by_day))
    fee_reconciliation: dict[str, dict[str, int]] = {}
    observed_overlaps: list[dict[str, Any]] = []
    for sess in all_sessions:
        if sess not in fees_by_day:
            raise ValueError(f"Missing feesMicrosByDay entry for session {sess}")
        st = sorted(by_session.get(sess, ()), key=lambda tr: (tr.first_fill_dt, tr.symbol))
        for prev_t, cur_t in itertools.pairwise(st):
            if cur_t.first_fill_dt < prev_t.last_exit_dt:
                observed_overlaps.append(
                    {
                        "session": sess,
                        "prev_symbol": prev_t.symbol,
                        "prev_exit": prev_t.last_exit_at,
                        "cur_symbol": cur_t.symbol,
                        "cur_entry": cur_t.first_fill_at,
                    }
                )
        sell_notional = sum(tr.sell_notional_micros for tr in st)
        total_shares = sum(2 * tr.shares for tr in st)
        sell_order_shares = tuple(tr.shares for tr in st)
        calc = calculate_session_fees_micros(
            session_date=sess,
            sell_notional_micros=sell_notional,
            total_shares_both_sides=total_shares,
            sell_order_shares=sell_order_shares,
        )["total_micros"]
        posted = fees_by_day[sess]
        fee_reconciliation[sess] = {
            "posted_micros": posted,
            "calculated_micros": calc,
            "diff_micros": posted - calc,
        }

    # Check if any recorded selected.json cut falls strictly inside an open observed trip
    selected_inside_obs = 0
    for sel in selected:
        for tr in by_session.get(sel.session, ()):
            if tr.decided_dt < sel.decided_dt <= tr.last_exit_dt:
                selected_inside_obs += 1
                break

    audit = {
        "protocol": protocol,
        "trip_count": len(trips),
        "unfilled_selected_count": len(selected) - len(trips),
        "inferred_stop_exit_count": sum(1 for tr in trips if tr.inferred_stop_exit),
        "fee_reconciliation_by_session": fee_reconciliation,
        "total_fee_diff_micros": sum(v["diff_micros"] for v in fee_reconciliation.values()),
        "observed_self_overlap_count": len(observed_overlaps),
        "observed_self_overlaps": observed_overlaps,
        "selected_cuts_inside_observed_hold": selected_inside_obs,
    }
    return digest, trips, fees_by_day, audit


# ---------------------------------------------------------------------------
# Causal chronology-safe 1-minute simulator (exact integer micros)
# ---------------------------------------------------------------------------


def _be30_update(
    fill_micros: int, side: str, cur_stop: int, cur_stop_limit: int, target_micros: int
) -> tuple[int, int, bool]:
    """Compute BE30 tightened stop/stop-limit matching ``src/execution/be30.ts``."""
    cost_buffer = ceil_div(fill_micros * BE30_BUFFER_BPS, BPS_SCALE)
    if side == "LONG":
        new_stop = ceil_to_cent(fill_micros + cost_buffer)
        if new_stop > cur_stop and (target_micros - new_stop) >= CENT_MICROS:
            new_stop_limit = floor_to_cent((new_stop * (BPS_SCALE - BE30_LIMIT_SLIPPAGE_BPS)) // BPS_SCALE)
            return new_stop, min(new_stop_limit, new_stop), True
    else:
        new_stop = floor_to_cent(fill_micros - cost_buffer)
        if new_stop < cur_stop and (new_stop - target_micros) >= CENT_MICROS:
            new_stop_limit = ceil_to_cent(ceil_div(new_stop * (BPS_SCALE + BE30_LIMIT_SLIPPAGE_BPS), BPS_SCALE))
            return new_stop, max(new_stop_limit, new_stop), True
    return cur_stop, cur_stop_limit, False


def _stop_exit_price(bar: Bar, side: str, cur_stop: int, cur_stop_limit: int, fill_model: str) -> int:
    if fill_model == "optimistic":
        return cur_stop
    # Conservative stop-limit fill inside [stop_limit, stop] (LONG) / [stop, stop_limit] (SHORT)
    if side == "LONG":
        if bar.low_micros <= cur_stop_limit:
            return cur_stop_limit
        return min(cur_stop, max(bar.low_micros, cur_stop_limit))
    if bar.high_micros >= cur_stop_limit:
        return cur_stop_limit
    return max(cur_stop, min(bar.high_micros, cur_stop_limit))


def simulate_proposal(
    proposal: Proposal,
    bars: Mapping[tuple[str, int], Bar],
    cfg: SimConfig,
) -> TradeResult:
    """Simulate one proposal with exact integer micros and open-of-bar chronology."""
    m_entry = proposal.entry_min
    m_flatten = proposal.flatten_min
    if m_entry >= m_flatten:
        return TradeResult(status="PAST_CUTOFF", proposal=proposal)

    entry_bar = bars.get((proposal.symbol, m_entry))
    if entry_bar is None:
        return TradeResult(status="MISSING_ENTRY_BAR", proposal=proposal)
    if entry_bar.volume < proposal.shares:
        return TradeResult(status="INSUFFICIENT_VOLUME", proposal=proposal)

    limit = proposal.limit_micros
    if proposal.side == "LONG":
        if cfg.fill_model == "strict":
            if entry_bar.low_micros >= limit:
                return TradeResult(status="UNFILLABLE", proposal=proposal)
            if entry_bar.open_micros <= proposal.stop_micros:
                fill_px = entry_bar.open_micros
            elif entry_bar.high_micros < limit:
                fill_px = entry_bar.high_micros
            else:
                fill_px = limit
        elif cfg.fill_model == "realistic_adverse":
            if entry_bar.low_micros > limit:
                return TradeResult(status="UNFILLABLE", proposal=proposal)
            if entry_bar.open_micros <= proposal.stop_micros:
                fill_px = entry_bar.open_micros
            elif entry_bar.high_micros < limit:
                fill_px = entry_bar.high_micros
            else:
                fill_px = limit
        else:  # optimistic
            if entry_bar.low_micros > limit:
                return TradeResult(status="UNFILLABLE", proposal=proposal)
            fill_px = min(entry_bar.open_micros, limit)
    else:
        if cfg.fill_model == "strict":
            if entry_bar.high_micros <= limit:
                return TradeResult(status="UNFILLABLE", proposal=proposal)
            if entry_bar.open_micros >= proposal.stop_micros:
                fill_px = entry_bar.open_micros
            elif entry_bar.low_micros > limit:
                fill_px = entry_bar.low_micros
            else:
                fill_px = limit
        elif cfg.fill_model == "realistic_adverse":
            if entry_bar.high_micros < limit:
                return TradeResult(status="UNFILLABLE", proposal=proposal)
            if entry_bar.open_micros >= proposal.stop_micros:
                fill_px = entry_bar.open_micros
            elif entry_bar.low_micros > limit:
                fill_px = entry_bar.low_micros
            else:
                fill_px = limit
        else:  # optimistic
            if entry_bar.high_micros < limit:
                return TradeResult(status="UNFILLABLE", proposal=proposal)
            fill_px = max(entry_bar.open_micros, limit)

    cur_stop = proposal.stop_micros
    cur_stop_limit = proposal.stop_limit_micros
    be30_armed = False
    gap_through_limit = False
    m_max_exit = min(m_entry + MAX_HOLD_MINUTES, m_flatten)

    exit_px: int | None = None
    exit_min: int | None = None
    free_at_min: int | None = None
    exit_reason: str | None = None

    for m in range(m_entry, m_max_exit + 1):
        bar = bars.get((proposal.symbol, m))
        if bar is None:
            return TradeResult(status="UNPRICED_MISSING_HOLD_BAR", proposal=proposal, entry_min=m_entry)
        is_entry_bar = m == m_entry
        if not is_entry_bar and bar.volume <= 0:
            return TradeResult(status="UNPRICED_ZERO_VOLUME_HOLD_BAR", proposal=proposal, entry_min=m_entry)

        if is_entry_bar:
            # Never credit target or arm BE30 on the entry bar.
            if proposal.side == "LONG":
                if bar.open_micros <= cur_stop:
                    exit_px = bar.open_micros
                    gap_through_limit = bar.open_micros < cur_stop_limit
                    exit_min = m
                    free_at_min = m + 1
                    exit_reason = "STOP_GAP"
                    break
                if bar.low_micros <= cur_stop:
                    exit_px = _stop_exit_price(bar, "LONG", cur_stop, cur_stop_limit, cfg.fill_model)
                    exit_min = m
                    free_at_min = m + 1
                    exit_reason = "STOP"
                    break
            else:
                if bar.open_micros >= cur_stop:
                    exit_px = bar.open_micros
                    gap_through_limit = bar.open_micros > cur_stop_limit
                    exit_min = m
                    free_at_min = m + 1
                    exit_reason = "STOP_GAP"
                    break
                if bar.high_micros >= cur_stop:
                    exit_px = _stop_exit_price(bar, "SHORT", cur_stop, cur_stop_limit, cfg.fill_model)
                    exit_min = m
                    free_at_min = m + 1
                    exit_reason = "STOP"
                    break
            continue

        # Post-entry bar: evaluate observable OPEN-OF-BAR chronology FIRST
        # (1) Stop gap / exact touch at open (conservative priority)
        if proposal.side == "LONG" and bar.open_micros <= cur_stop:
            exit_px = bar.open_micros
            gap_through_limit = bar.open_micros < cur_stop_limit
            exit_min = m
            free_at_min = m
            exit_reason = "BE30_STOP_GAP" if be30_armed else "STOP_GAP"
            break
        if proposal.side == "SHORT" and bar.open_micros >= cur_stop:
            exit_px = bar.open_micros
            gap_through_limit = bar.open_micros > cur_stop_limit
            exit_min = m
            free_at_min = m
            exit_reason = "BE30_STOP_GAP" if be30_armed else "STOP_GAP"
            break

        # (2) Target crossed / exact touch at open precedes intrabar stop & deadline flatten
        if proposal.side == "LONG" and bar.open_micros >= proposal.target_micros:
            exit_px = bar.open_micros if cfg.fill_model == "optimistic" else proposal.target_micros
            exit_min = m
            free_at_min = m
            exit_reason = "TARGET_OPEN"
            break
        if proposal.side == "SHORT" and bar.open_micros <= proposal.target_micros:
            exit_px = bar.open_micros if cfg.fill_model == "optimistic" else proposal.target_micros
            exit_min = m
            free_at_min = m
            exit_reason = "TARGET_OPEN"
            break

        # (3) Deadline flatten (open is strictly inside bracket)
        if m == m_max_exit:
            exit_px = bar.open_micros
            exit_min = m
            free_at_min = m
            exit_reason = "FLATTEN_CLOSE" if m_max_exit == m_flatten else "MAX_HOLD"
            break

        # (4) Intrabar stop BEFORE intrabar target (adverse collision order)
        if proposal.side == "LONG":
            if bar.low_micros <= cur_stop:
                exit_px = _stop_exit_price(bar, "LONG", cur_stop, cur_stop_limit, cfg.fill_model)
                exit_min = m
                free_at_min = m + 1
                exit_reason = "BE30_STOP" if be30_armed else "STOP"
                break
            hit_target = (
                bar.high_micros > proposal.target_micros
                if cfg.fill_model == "strict"
                else bar.high_micros >= proposal.target_micros
            )
            if hit_target:
                exit_px = proposal.target_micros
                exit_min = m
                free_at_min = m + 1
                exit_reason = "TARGET"
                break
            if cfg.use_be30 and not be30_armed:
                trigger = ceil_div(fill_px * (BPS_SCALE + BE30_TRIGGER_BPS), BPS_SCALE)
                if bar.high_micros >= trigger:
                    cur_stop, cur_stop_limit, armed = _be30_update(
                        fill_px, "LONG", cur_stop, cur_stop_limit, proposal.target_micros
                    )
                    be30_armed = be30_armed or armed
        else:
            if bar.high_micros >= cur_stop:
                exit_px = _stop_exit_price(bar, "SHORT", cur_stop, cur_stop_limit, cfg.fill_model)
                exit_min = m
                free_at_min = m + 1
                exit_reason = "BE30_STOP" if be30_armed else "STOP"
                break
            hit_target = (
                bar.low_micros < proposal.target_micros
                if cfg.fill_model == "strict"
                else bar.low_micros <= proposal.target_micros
            )
            if hit_target:
                exit_px = proposal.target_micros
                exit_min = m
                free_at_min = m + 1
                exit_reason = "TARGET"
                break
            if cfg.use_be30 and not be30_armed:
                trigger = (fill_px * (BPS_SCALE - BE30_TRIGGER_BPS)) // BPS_SCALE
                if bar.low_micros <= trigger:
                    cur_stop, cur_stop_limit, armed = _be30_update(
                        fill_px, "SHORT", cur_stop, cur_stop_limit, proposal.target_micros
                    )
                    be30_armed = be30_armed or armed

    assert exit_px is not None and exit_min is not None and free_at_min is not None and exit_reason is not None
    sgn = 1 if proposal.side == "LONG" else -1
    gross = sgn * (exit_px - fill_px) * proposal.shares
    turnover = (fill_px + exit_px) * proposal.shares
    sell_notional = (exit_px if proposal.side == "LONG" else fill_px) * proposal.shares
    reg_fee_approx = calculate_session_fees_micros(
        session_date=proposal.session,
        sell_notional_micros=sell_notional,
        total_shares_both_sides=2 * proposal.shares,
        sell_order_shares=(proposal.shares,),
    )["total_micros"]
    return TradeResult(
        status="FILLED",
        proposal=proposal,
        entry_min=m_entry,
        exit_min=exit_min,
        free_at_min=free_at_min,
        fill_price_micros=fill_px,
        exit_price_micros=exit_px,
        exit_reason=exit_reason,
        be30_armed=be30_armed,
        stop_limit_breached_gap=gap_through_limit,
        gross_micros=gross,
        turnover_micros=turnover,
        sell_notional_micros=sell_notional,
        reg_fee_approx_micros=reg_fee_approx,
    )


# ---------------------------------------------------------------------------
# Frozen prespecified causal screens (15 screens — zero post-hoc retuning)
# ---------------------------------------------------------------------------


@dataclass(frozen=True)
class ScreenSpec:
    name: str
    description: str
    includes_additive: bool
    predicate: Callable[[Proposal], bool]
    primary_rank: Callable[[Proposal], int]


def _rr_ge(p: Proposal, min_bps: int) -> bool:
    return p.modeled_gain_micros * BPS_SCALE >= p.modeled_loss_micros * min_bps


def _tape_session_aligned(p: Proposal) -> bool:
    if p.features is None or p.features.ew_session_ret_bps is None:
        return False
    return (p.side == "LONG" and p.features.ew_session_ret_bps >= 0.0) or (
        p.side == "SHORT" and p.features.ew_session_ret_bps < 0.0
    )


def _tape_15m_vwap_aligned(p: Proposal) -> bool:
    if p.features is None or p.features.ew_15m_ret_bps is None or p.features.sym_vs_vwap_bps is None:
        return False
    if p.side == "LONG":
        return p.features.ew_15m_ret_bps >= 0.0 and p.features.sym_vs_vwap_bps >= 0.0
    return p.features.ew_15m_ret_bps <= 0.0 and p.features.sym_vs_vwap_bps <= 0.0


def _rvol_125_tape_aligned(p: Proposal) -> bool:
    if p.features is None or p.features.sym_rvol_15m is None:
        return False
    return p.features.sym_rvol_15m >= 1.25 and _tape_session_aligned(p)


def additive_tie_break_key(p: Proposal, primary_desc: int) -> tuple[Any, ...]:
    return (
        -primary_desc,
        -p.modeled_gain_micros,
        -p.modeled_rr_scaled,
        p.modeled_loss_micros,
        p.symbol,
        p.side,
        p.setup,
        p.limit_micros,
        p.target_micros,
        p.stop_micros,
    )


FROZEN_SCREENS: tuple[ScreenSpec, ...] = (
    ScreenSpec(
        name="incumbent_only_sim",
        description="Control: untouched incumbent selected.json only (no additive entries).",
        includes_additive=False,
        predicate=lambda _p: False,
        primary_rank=lambda p: p.modeled_gain_micros,
    ),
    ScreenSpec(
        name="additive_all_max_gain",
        description="All eligible additive proposals; rank by modeledGainMicros desc.",
        includes_additive=True,
        predicate=lambda _p: True,
        primary_rank=lambda p: p.modeled_gain_micros,
    ),
    ScreenSpec(
        name="additive_all_max_rr",
        description="All eligible additive proposals; rank by modeled reward-to-risk desc.",
        includes_additive=True,
        predicate=lambda _p: True,
        primary_rank=lambda p: p.modeled_rr_scaled,
    ),
    ScreenSpec(
        name="additive_rr_ge_050_max_gain",
        description="Existing Bayn floor50 (modeled RR >= 0.50); rank by modeledGainMicros desc.",
        includes_additive=True,
        predicate=lambda p: _rr_ge(p, 5_000),
        primary_rank=lambda p: p.modeled_gain_micros,
    ),
    ScreenSpec(
        name="additive_rr_ge_100_max_gain",
        description="modeled RR >= 1.00; rank by modeledGainMicros desc.",
        includes_additive=True,
        predicate=lambda p: _rr_ge(p, 10_000),
        primary_rank=lambda p: p.modeled_gain_micros,
    ),
    ScreenSpec(
        name="additive_rr_ge_050_tgt_ge_20bp",
        description="modeled RR >= 0.50 and target distance >= 20 bp; rank by modeledGainMicros desc.",
        includes_additive=True,
        predicate=lambda p: _rr_ge(p, 5_000) and p.target_bps >= 20.0,
        primary_rank=lambda p: p.modeled_gain_micros,
    ),
    ScreenSpec(
        name="additive_rr_ge_100_tgt_ge_30bp",
        description="modeled RR >= 1.00 and target distance >= 30 bp; rank by modeledGainMicros desc.",
        includes_additive=True,
        predicate=lambda p: _rr_ge(p, 10_000) and p.target_bps >= 30.0,
        primary_rank=lambda p: p.modeled_gain_micros,
    ),
    ScreenSpec(
        name="additive_long_only_rr_ge_050",
        description="LONG only and modeled RR >= 0.50; rank by modeledGainMicros desc.",
        includes_additive=True,
        predicate=lambda p: p.side == "LONG" and _rr_ge(p, 5_000),
        primary_rank=lambda p: p.modeled_gain_micros,
    ),
    ScreenSpec(
        name="additive_short_only_rr_ge_050",
        description="SHORT only and modeled RR >= 0.50; rank by modeledGainMicros desc.",
        includes_additive=True,
        predicate=lambda p: p.side == "SHORT" and _rr_ge(p, 5_000),
        primary_rank=lambda p: p.modeled_gain_micros,
    ),
    ScreenSpec(
        name="additive_setup_base_breakout",
        description="setup == BASE_BREAKOUT; rank by modeledGainMicros desc.",
        includes_additive=True,
        predicate=lambda p: p.setup == "BASE_BREAKOUT",
        primary_rank=lambda p: p.modeled_gain_micros,
    ),
    ScreenSpec(
        name="additive_setup_support_recovery",
        description="setup == SUPPORT_RECOVERY; rank by modeledGainMicros desc.",
        includes_additive=True,
        predicate=lambda p: p.setup == "SUPPORT_RECOVERY",
        primary_rank=lambda p: p.modeled_gain_micros,
    ),
    ScreenSpec(
        name="additive_tape_aligned_rr_ge_050",
        description="Causal prior session basket alignment and modeled RR >= 0.50.",
        includes_additive=True,
        predicate=lambda p: _tape_session_aligned(p) and _rr_ge(p, 5_000),
        primary_rank=lambda p: p.modeled_gain_micros,
    ),
    ScreenSpec(
        name="additive_tape_15m_vwap_rr_ge_050",
        description="Causal prior 15m basket + symbol VWAP alignment and modeled RR >= 0.50.",
        includes_additive=True,
        predicate=lambda p: _tape_15m_vwap_aligned(p) and _rr_ge(p, 5_000),
        primary_rank=lambda p: p.modeled_gain_micros,
    ),
    ScreenSpec(
        name="additive_rvol_125_tape_rr_ge_050",
        description="Causal prior RVOL >= 1.25 + session basket alignment and modeled RR >= 0.50.",
        includes_additive=True,
        predicate=lambda p: _rvol_125_tape_aligned(p) and _rr_ge(p, 5_000),
        primary_rank=lambda p: p.modeled_gain_micros,
    ),
    ScreenSpec(
        name="additive_gain_ge_50usd_rr_ge_050",
        description="modeledGainMicros >= $50 and modeled RR >= 0.50.",
        includes_additive=True,
        predicate=lambda p: p.modeled_gain_micros >= 50_000_000 and _rr_ge(p, 5_000),
        primary_rank=lambda p: p.modeled_gain_micros,
    ),
)

KEY_SENSITIVITY_SCREENS = frozenset(
    {
        "incumbent_only_sim",
        "additive_all_max_gain",
        "additive_rr_ge_050_max_gain",
        "additive_rr_ge_100_max_gain",
        "additive_rr_ge_050_tgt_ge_20bp",
        "additive_long_only_rr_ge_050",
        "additive_tape_aligned_rr_ge_050",
        "additive_gain_ge_50usd_rr_ge_050",
    }
)


# ---------------------------------------------------------------------------
# Aggregation, robustness, LOSO & exact day-block bootstrap
# ---------------------------------------------------------------------------


def _trade_decided_dt(trade: ExecutedTrade) -> datetime:
    if trade.decided:
        return parse_utc_timestamp(trade.decided)
    return datetime.fromtimestamp(trade.decided_min * 60, tz=UTC)


def _trade_entry_dt(trade: ExecutedTrade) -> datetime:
    if trade.entry_dt is not None:
        return trade.entry_dt
    return datetime.fromtimestamp(trade.entry_min * 60, tz=UTC)


def _trade_free_at_dt(trade: ExecutedTrade) -> datetime:
    if trade.free_at_dt is not None:
        return trade.free_at_dt
    return datetime.fromtimestamp(trade.free_at_min * 60, tz=UTC)


def _assert_non_overlapping(trades: Sequence[ExecutedTrade], label: str) -> bool:
    by_sess: dict[str, list[ExecutedTrade]] = collections.defaultdict(list)
    for tr in trades:
        by_sess[tr.session].append(tr)
    for sess, st in by_sess.items():
        st_sorted = sorted(
            st,
            key=lambda t: (_trade_entry_dt(t), _trade_decided_dt(t), t.entry_min, t.decided_min, t.symbol),
        )
        for prev_t, cur_t in itertools.pairwise(st_sorted):
            prev_free_dt = _trade_free_at_dt(prev_t)
            cur_entry_dt = _trade_entry_dt(cur_t)
            if cur_entry_dt < prev_free_dt:
                raise AssertionError(
                    f"Slot overlap in {label} on {sess}: "
                    f"{prev_t.symbol} free_at={prev_free_dt.isoformat()} "
                    f"vs {cur_t.symbol} entry={cur_entry_dt.isoformat()}"
                )
    return True


def _session_metrics(
    *,
    session_date: str,
    trades: Sequence[ExecutedTrade],
    complete_net_available: bool,
    posted_fees_micros: int | None = None,
    stress_bps: Sequence[int] = DEFAULT_STRESS_BPS_PER_SIDE,
) -> dict[str, Any]:
    gross = sum(t.gross_micros for t in trades)
    turnover = sum(t.turnover_micros for t in trades)
    sell_notional = sum(t.sell_notional_micros for t in trades)
    total_shares = sum(2 * t.shares for t in trades)
    sell_order_shares = tuple(t.shares for t in trades)
    calc_fees = calculate_session_fees_micros(
        session_date=session_date,
        sell_notional_micros=sell_notional,
        total_shares_both_sides=total_shares,
        sell_order_shares=sell_order_shares,
    )["total_micros"]
    fees = posted_fees_micros if posted_fees_micros is not None else calc_fees
    net_by_bps: dict[str, int | None] = {}
    for bps in stress_bps:
        key = str(bps)
        net_by_bps[key] = gross - fees - stress_cost_micros(turnover, bps) if complete_net_available else None
    wins = sum(1 for t in trades if t.gross_micros > 0)
    return {
        "session": session_date,
        "trade_count": len(trades),
        "incumbent_count": sum(1 for t in trades if t.origin != "ADDITIVE_SIM"),
        "additive_count": sum(1 for t in trades if t.origin == "ADDITIVE_SIM"),
        "wins": wins,
        "complete_net_available": complete_net_available,
        "gross_micros": gross if complete_net_available else None,
        "fees_micros": fees if complete_net_available else None,
        "calculated_fees_micros": calc_fees if complete_net_available else None,
        "turnover_micros": turnover if complete_net_available else None,
        "net_micros_by_bps": net_by_bps,
    }


def _max_drawdown_micros(daily_nets: Sequence[int]) -> int:
    equity = 0
    peak = 0
    max_dd = 0
    for val in daily_nets:
        equity += val
        if equity > peak:
            peak = equity
        dd = peak - equity
        if dd > max_dd:
            max_dd = dd
    return max_dd


def _breakeven_bps_per_side(gross_micros: int, fees_micros: int, turnover_micros: int) -> float | None:
    if turnover_micros <= 0:
        return None
    return (gross_micros - fees_micros) / turnover_micros * BPS_SCALE


def _summarize_trades(
    *,
    name: str,
    sessions: Sequence[str],
    trades: Sequence[ExecutedTrade],
    session_complete: Mapping[str, bool],
    posted_fees_by_day: Mapping[str, int] | None = None,
    stress_bps: Sequence[int] = DEFAULT_STRESS_BPS_PER_SIDE,
    extra: Mapping[str, Any] | None = None,
    is_hindsight_oracle: bool = False,
    is_ex_post_diagnostic: bool = False,
    is_observed_realized: bool = False,
) -> dict[str, Any]:
    _assert_non_overlapping(trades, name)
    by_sess: dict[str, list[ExecutedTrade]] = collections.defaultdict(list)
    for tr in trades:
        by_sess[tr.session].append(tr)

    daily: list[dict[str, Any]] = []
    for sess in sessions:
        st = by_sess.get(sess, ())
        posted = None
        if posted_fees_by_day is not None and is_observed_realized:
            if sess in posted_fees_by_day:
                posted = posted_fees_by_day[sess]
            elif not st:
                posted = 0
            else:
                raise ValueError(f"Missing feesMicrosByDay entry for observed session {sess} with {len(st)} trips")
        daily.append(
            _session_metrics(
                session_date=sess,
                trades=st,
                complete_net_available=session_complete.get(sess, True),
                posted_fees_micros=posted,
                stress_bps=stress_bps,
            )
        )

    all_complete = all(d["complete_net_available"] for d in daily)
    n_sessions = len(sessions)
    totals_by_bps: dict[str, int | None] = {}
    daily_mean_by_bps: dict[str, int | None] = {}
    if all_complete:
        total_gross = sum(int(d["gross_micros"]) for d in daily)
        total_fees = sum(int(d["fees_micros"]) for d in daily)
        total_turnover = sum(int(d["turnover_micros"]) for d in daily)
        for bps in stress_bps:
            k = str(bps)
            tot = sum(int(d["net_micros_by_bps"][k]) for d in daily)
            totals_by_bps[k] = tot
            daily_mean_by_bps[k] = round_half_up_div(tot, n_sessions) if n_sessions > 0 else 0
        be_bps = _breakeven_bps_per_side(total_gross, total_fees, total_turnover)

        daily_1bp = [int(d["net_micros_by_bps"]["1"]) for d in daily]
        pos_days_1bp = sum(1 for v in daily_1bp if v > 0)
        ge_500_1bp = sum(1 for v in daily_1bp if v >= TARGET_NET_PER_SESSION_MICROS)
        gt_1000_1bp = sum(1 for v in daily_1bp if v > STRETCH_NET_PER_SESSION_MICROS)
        ge_500_0bp = sum(1 for d in daily if int(d["net_micros_by_bps"]["0"]) >= TARGET_NET_PER_SESSION_MICROS)
        gt_1000_0bp = sum(1 for d in daily if int(d["net_micros_by_bps"]["0"]) > STRETCH_NET_PER_SESSION_MICROS)
        best_sess_1bp = max(daily_1bp) if daily_1bp else 0
        worst_sess_1bp = min(daily_1bp) if daily_1bp else 0
        dd_1bp = _max_drawdown_micros(daily_1bp)
        net_excl_best_session_1bp = (sum(daily_1bp) - best_sess_1bp) if daily_1bp else 0
        min_loso_daily_mean_1bp = (
            round_half_up_div(net_excl_best_session_1bp, n_sessions - 1) if n_sessions > 1 else None
        )

        # Remove single best trade at 1bp/side (exact session fee recomputation)
        if trades:
            best_trade = max(trades, key=lambda t: t.net_approx_micros(1))
            reduced = [t for t in trades if t is not best_trade]
            red_by_sess: dict[str, list[ExecutedTrade]] = collections.defaultdict(list)
            for t in reduced:
                red_by_sess[t.session].append(t)
            net_excl_best_trade_1bp = 0
            for sess in sessions:
                st = red_by_sess.get(sess, ())
                red_sm = _session_metrics(
                    session_date=sess,
                    trades=st,
                    complete_net_available=True,
                    posted_fees_micros=None,
                    stress_bps=(1,),
                )
                net_excl_best_trade_1bp += int(red_sm["net_micros_by_bps"]["1"])
            best_trade_net_1bp = best_trade.net_approx_micros(1)
        else:
            net_excl_best_trade_1bp = 0
            best_trade_net_1bp = 0
    else:
        total_gross = None
        total_fees = None
        total_turnover = None
        for bps in stress_bps:
            k = str(bps)
            totals_by_bps[k] = None
            daily_mean_by_bps[k] = None
        be_bps = None
        pos_days_1bp = None
        ge_500_1bp = None
        gt_1000_1bp = None
        ge_500_0bp = None
        gt_1000_0bp = None
        best_sess_1bp = None
        worst_sess_1bp = None
        dd_1bp = None
        net_excl_best_session_1bp = None
        min_loso_daily_mean_1bp = None
        net_excl_best_trade_1bp = None
        best_trade_net_1bp = None

    total_trades = len(trades)
    wins = sum(1 for t in trades if t.gross_micros > 0)
    exit_reasons = dict(sorted(collections.Counter(t.exit_reason for t in trades).items()))
    result: dict[str, Any] = {
        "name": name,
        "is_hindsight_oracle": is_hindsight_oracle,
        "tradable": False,
        "is_ex_post_diagnostic": is_ex_post_diagnostic,
        "is_observed_realized": is_observed_realized,
        "is_simulated_proxy": not is_observed_realized,
        "executable_earnings": is_observed_realized,
        "has_stage2_judgment_for_additive": False,
        "authorized_for_execution": False,
        "overlap_invariant_verified": True,
        "complete_net_available": all_complete,
        "session_count": n_sessions,
        "trade_count": total_trades,
        "incumbent_trade_count": sum(1 for t in trades if t.origin != "ADDITIVE_SIM"),
        "additive_trade_count": sum(1 for t in trades if t.origin == "ADDITIVE_SIM"),
        "win_count": wins,
        "win_rate": round(wins / total_trades, 4) if total_trades > 0 else None,
        "stop_limit_breached_gap_count": sum(1 for t in trades if t.stop_limit_breached_gap),
        "be30_armed_count": sum(1 for t in trades if t.be30_armed),
        "exit_reasons": exit_reasons,
        "gross_micros": total_gross,
        "fees_micros": total_fees,
        "turnover_micros": total_turnover,
        "net_micros_by_bps": totals_by_bps,
        "daily_mean_net_micros_by_bps": daily_mean_by_bps,
        "breakeven_bps_per_side": round(be_bps, 4) if be_bps is not None else None,
        "positive_sessions_1bp": pos_days_1bp,
        "sessions_ge_500_usd_0bp": ge_500_0bp,
        "sessions_gt_1000_usd_0bp": gt_1000_0bp,
        "sessions_ge_500_usd_1bp": ge_500_1bp,
        "sessions_gt_1000_usd_1bp": gt_1000_1bp,
        "best_session_net_1bp_micros": best_sess_1bp,
        "worst_session_net_1bp_micros": worst_sess_1bp,
        "max_session_drawdown_1bp_micros": dd_1bp,
        "best_trade_net_1bp_micros": best_trade_net_1bp,
        "net_excl_best_session_1bp_micros": net_excl_best_session_1bp,
        "min_loso_daily_mean_1bp_micros": min_loso_daily_mean_1bp,
        "net_excl_best_trade_1bp_micros": net_excl_best_trade_1bp,
        "daily": daily,
    }
    if extra:
        result.update(extra)
    return result


def exact_day_block_bootstrap_delta(
    arm_daily_micros: Sequence[int],
    baseline_daily_micros: Sequence[int],
) -> dict[str, Any]:
    """Exact exhaustive N^N day-block bootstrap of daily-mean delta (arm - baseline)."""
    if len(arm_daily_micros) != len(baseline_daily_micros) or not arm_daily_micros:
        raise ValueError("Daily series must be non-empty and equal length")
    n = len(arm_daily_micros)
    deltas = [a - b for a, b in zip(arm_daily_micros, baseline_daily_micros, strict=True)]
    observed_mean = round_half_up_div(sum(deltas), n)
    loso_means = [round_half_up_div(sum(deltas) - deltas[i], n - 1) for i in range(n)] if n > 1 else [observed_mean]

    if n <= 6:
        sample_means: list[int] = []
        pos_count = 0
        for combo in itertools.product(deltas, repeat=n):
            m = round_half_up_div(sum(combo), n)
            sample_means.append(m)
            if m > 0:
                pos_count += 1
        sample_means.sort()
        total_draws = len(sample_means)
        lo_idx = int(0.025 * (total_draws - 1))
        hi_idx = int(0.975 * (total_draws - 1))
        return {
            "method": "exact_exhaustive_day_block_bootstrap",
            "draws": total_draws,
            "observed_daily_mean_delta_micros": observed_mean,
            "ci95_low_micros": sample_means[lo_idx],
            "ci95_high_micros": sample_means[hi_idx],
            "p_delta_gt_0": round(pos_count / total_draws, 4),
            "min_loso_daily_mean_delta_micros": min(loso_means),
            "max_loso_daily_mean_delta_micros": max(loso_means),
        }

    return {
        "method": "loso_only_large_n",
        "draws": 0,
        "observed_daily_mean_delta_micros": observed_mean,
        "ci95_low_micros": None,
        "ci95_high_micros": None,
        "p_delta_gt_0": None,
        "min_loso_daily_mean_delta_micros": min(loso_means),
        "max_loso_daily_mean_delta_micros": max(loso_means),
    }


def _attach_bootstrap_vs_baseline(arm: dict[str, Any], baseline: dict[str, Any], baseline_name: str) -> dict[str, Any]:
    if not arm["complete_net_available"] or not baseline["complete_net_available"]:
        arm["delta_vs_baseline_1bp"] = {"baseline": baseline_name, "available": False}
        return arm
    arm_daily = [int(d["net_micros_by_bps"]["1"]) for d in arm["daily"]]
    base_daily = [int(d["net_micros_by_bps"]["1"]) for d in baseline["daily"]]
    boot = exact_day_block_bootstrap_delta(arm_daily, base_daily)
    boot["baseline"] = baseline_name
    boot["available"] = True
    boot["total_delta_1bp_micros"] = sum(a - b for a, b in zip(arm_daily, base_daily, strict=True))
    arm["delta_vs_baseline_1bp"] = boot
    return arm


# ---------------------------------------------------------------------------
# Chronological replay engine (4 occupancy modes)
# ---------------------------------------------------------------------------


def _observed_to_executed(tr: ObservedTrip) -> ExecutedTrade:
    return ExecutedTrade(
        session=tr.session,
        origin="INCUMBENT_OBSERVED",
        symbol=tr.symbol,
        side=tr.side,
        setup=tr.matched_selected.setup,
        decided=tr.decided,
        decided_min=tr.decided_min,
        entry_min=tr.obs_entry_min,
        exit_min=minute_epoch(tr.last_exit_dt),
        free_at_min=tr.obs_free_at_min,
        shares=tr.shares,
        gross_micros=tr.gross_micros,
        turnover_micros=tr.turnover_micros,
        sell_notional_micros=tr.sell_notional_micros,
        reg_fee_approx_micros=tr.reg_fee_approx_micros,
        exit_reason="OBSERVED_STOP_INFERRED" if tr.inferred_stop_exit else "OBSERVED_EXIT",
        fill_price_micros=tr.entry_notional_micros // tr.shares,
        exit_price_micros=tr.exit_notional_micros // tr.shares,
        modeled_gain_micros=tr.plan_reward_micros,
        modeled_loss_micros=tr.plan_risk_micros,
        has_stage2_judgment=True,
        authorized_for_execution=True,
        entry_dt=tr.first_fill_dt,
        free_at_dt=tr.last_exit_dt,
    )


def _sim_to_executed(res: TradeResult, origin: str) -> ExecutedTrade:
    assert res.status == "FILLED"
    assert res.entry_min is not None and res.exit_min is not None and res.free_at_min is not None
    assert res.exit_reason is not None
    p = res.proposal
    return ExecutedTrade(
        session=p.session,
        origin=origin,
        symbol=p.symbol,
        side=p.side,
        setup=p.setup,
        decided=p.decided,
        decided_min=p.decided_min,
        entry_min=res.entry_min,
        exit_min=res.exit_min,
        free_at_min=res.free_at_min,
        shares=p.shares,
        gross_micros=res.gross_micros,
        turnover_micros=res.turnover_micros,
        sell_notional_micros=res.sell_notional_micros,
        reg_fee_approx_micros=res.reg_fee_approx_micros,
        exit_reason=res.exit_reason,
        be30_armed=res.be30_armed,
        stop_limit_breached_gap=res.stop_limit_breached_gap,
        fill_price_micros=res.fill_price_micros,
        exit_price_micros=res.exit_price_micros,
        modeled_gain_micros=p.modeled_gain_micros,
        modeled_loss_micros=p.modeled_loss_micros,
        has_stage2_judgment=p.has_stage2_judgment,
        authorized_for_execution=False,
    )


def _record_cooldown(
    cooldown_until: dict[tuple[str, str], tuple[int, datetime | None, str]],
    key: tuple[str, str],
    until_min: int,
    until_dt: datetime | None,
    owner: str,
) -> None:
    """Record the latest post-stop cooldown expiry, preferring ADDITIVE ownership on ties."""
    new_eff = until_dt if until_dt is not None else datetime.fromtimestamp(until_min * 60, tz=UTC)
    existing = cooldown_until.get(key)
    if existing is None:
        cooldown_until[key] = (until_min, until_dt, owner)
        return
    old_eff = existing[1] if existing[1] is not None else datetime.fromtimestamp(existing[0] * 60, tz=UTC)
    if new_eff > old_eff or (new_eff == old_eff and owner == "ADDITIVE"):
        cooldown_until[key] = (until_min, until_dt, owner)


def _is_in_cooldown(
    cd: tuple[int, datetime | None, str] | None,
    dec_min: int,
    dec_dt: datetime,
) -> bool:
    if cd is None:
        return False
    if cd[1] is not None:
        return dec_dt < cd[1]
    return dec_min < cd[0]


def _window_overlaps_incumbent_for_strict_retain(
    *,
    cand_prop: Proposal,
    cand_free_min: int,
    cand_exit_min: int | None,
    cand_exit_reason: str | None,
    inc_selected: Sequence[Proposal],
    inc_observed_by_key: Mapping[tuple[str, str, str], ObservedTrip] | None,
    inc_sim_by_key: Mapping[tuple[str, str, str], TradeResult] | None,
    post_stop_cooldown_minutes: int = 0,
) -> bool:
    """Return True if occupying [cand_prop.decided_dt, cand_free_min) overlaps or cools down any incumbent."""
    cand_dec_min = cand_prop.decided_min
    cand_dec_dt = cand_prop.decided_dt
    cand_cd_end = (
        cand_free_min + post_stop_cooldown_minutes
        if (post_stop_cooldown_minutes > 0 and cand_exit_reason in STOP_EXIT_REASONS and cand_exit_min is not None)
        else None
    )
    for sel in inc_selected:
        if sel.session != cand_prop.session:
            continue
        # Block if any incumbent decision falls inside candidate's occupied window [decided_dt, free_at_min)
        if cand_dec_dt <= sel.decided_dt and sel.decided_min < cand_free_min:
            return True
        if (
            cand_cd_end is not None
            and cand_exit_min is not None
            and sel.symbol == cand_prop.symbol
            and sel.side == cand_prop.side
            and cand_dec_dt <= sel.decided_dt
            and sel.decided_min < cand_cd_end
        ):
            return True
        if inc_observed_by_key is not None:
            obs = inc_observed_by_key.get((sel.decided, sel.symbol, sel.side))
            if obs is not None and obs.obs_entry_min < cand_free_min and cand_dec_dt < obs.last_exit_dt:
                return True
        if inc_sim_by_key is not None:
            sres = inc_sim_by_key.get(sel.receipt_key)
            if sres is not None:
                if (
                    sres.status == "FILLED"
                    and sres.entry_min is not None
                    and sres.free_at_min is not None
                    and sres.entry_min < cand_free_min
                    and cand_dec_min < sres.free_at_min
                ):
                    return True
                if (
                    sres.status in PENDING_NONFILL_STATUSES
                    and sel.decided_min < cand_free_min
                    and cand_dec_min < sel.entry_min + 1
                ):
                    return True
    return False


def _overlaps_incumbent_for_strict_retain(
    candidate_res: TradeResult,
    inc_selected: Sequence[Proposal],
    inc_observed_by_key: Mapping[tuple[str, str, str], ObservedTrip] | None,
    inc_sim_by_key: Mapping[tuple[str, str, str], TradeResult] | None,
    *,
    post_stop_cooldown_minutes: int = 0,
) -> bool:
    """Return True if entering candidate_res would overlap or cool down ANY known incumbent decision."""
    assert candidate_res.free_at_min is not None
    return _window_overlaps_incumbent_for_strict_retain(
        cand_prop=candidate_res.proposal,
        cand_free_min=candidate_res.free_at_min,
        cand_exit_min=candidate_res.exit_min,
        cand_exit_reason=candidate_res.exit_reason,
        inc_selected=inc_selected,
        inc_observed_by_key=inc_observed_by_key,
        inc_sim_by_key=inc_sim_by_key,
        post_stop_cooldown_minutes=post_stop_cooldown_minutes,
    )


def replay_screen(
    *,
    screen: ScreenSpec,
    mode: str,
    sessions: Sequence[str],
    additive: Sequence[Proposal],
    selected: Sequence[Proposal],
    observed_trips: Sequence[ObservedTrip],
    sim_cache: Mapping[int, TradeResult],
    bars: Mapping[tuple[str, int], Bar],
    cfg: SimConfig,
    posted_fees_by_day: Mapping[str, int] | None = None,
) -> dict[str, Any]:
    """Chronological 1-slot replay for one (screen, occupancy_mode, SimConfig)."""
    valid_modes = {
        "causal_hybrid_observed_incumbent",
        "causal_pure_sim_incumbent",
        "strict_retain_incumbent_ex_post",
        "strict_retain_pure_sim_ex_post",
        "additive_standalone_empty_cuts",
    }
    if mode not in valid_modes:
        raise ValueError(f"Unsupported replay mode: {mode!r}")

    def _sim(p: Proposal) -> TradeResult:
        res = sim_cache.get(id(p))
        if res is not None and res.proposal is p:
            return res
        return simulate_proposal(p, bars, cfg)

    selected_by_cut: dict[tuple[str, str], Proposal] = {p.cut_key: p for p in selected}
    additive_by_cut: dict[tuple[str, str], list[Proposal]] = collections.defaultdict(list)
    for p in additive:
        additive_by_cut[p.cut_key].append(p)

    obs_by_key: dict[tuple[str, str, str], ObservedTrip] = {
        (tr.decided, tr.symbol, tr.side): tr for tr in observed_trips
    }
    inc_sim_by_receipt: dict[tuple[str, str, str], TradeResult] = {}
    if mode == "strict_retain_pure_sim_ex_post":
        for p in selected:
            inc_sim_by_receipt[p.receipt_key] = _sim(p)

    all_cuts_by_sess: dict[str, list[tuple[str, str]]] = collections.defaultdict(list)
    for sess in sessions:
        cut_set: set[tuple[str, str]] = set()
        if mode != "additive_standalone_empty_cuts":
            for p in selected:
                if p.session == sess:
                    cut_set.add(p.cut_key)
        for p in additive:
            if p.session == sess:
                cut_set.add(p.cut_key)
        all_cuts_by_sess[sess] = sorted(cut_set, key=lambda ck: (parse_utc_timestamp(ck[1]), ck[1]))

    executed: list[ExecutedTrade] = []
    session_complete: dict[str, bool] = {}
    counters: dict[str, int] = collections.Counter()
    displaced_obs_gross_micros = 0
    displaced_obs_net1bp_approx_micros = 0
    displaced_sim_gross_micros = 0
    displaced_sim_net1bp_approx_micros = 0
    displaced_incumbents: list[dict[str, Any]] = []

    is_strict_retain = mode in {"strict_retain_incumbent_ex_post", "strict_retain_pure_sim_ex_post"}
    uses_obs_incumbent = mode in {"causal_hybrid_observed_incumbent", "strict_retain_incumbent_ex_post"}

    def _record_displacement(inc_prop: Proposal, reason: str) -> None:
        nonlocal displaced_obs_gross_micros, displaced_obs_net1bp_approx_micros
        nonlocal displaced_sim_gross_micros, displaced_sim_net1bp_approx_micros
        obs_tr = obs_by_key.get((inc_prop.decided, inc_prop.symbol, inc_prop.side))
        sim_tr = _sim(inc_prop)
        if obs_tr is not None:
            displaced_obs_gross_micros += obs_tr.gross_micros
            displaced_obs_net1bp_approx_micros += (
                obs_tr.gross_micros - obs_tr.reg_fee_approx_micros - stress_cost_micros(obs_tr.turnover_micros, 1)
            )
        if sim_tr.status == "FILLED":
            displaced_sim_gross_micros += sim_tr.gross_micros
            displaced_sim_net1bp_approx_micros += sim_tr.net_approx_micros(1)
        displaced_incumbents.append(
            {
                "session": inc_prop.session,
                "decided": inc_prop.decided,
                "symbol": inc_prop.symbol,
                "side": inc_prop.side,
                "displacement_reason": reason,
                "had_observed_fill": obs_tr is not None,
                "observed_gross_micros": obs_tr.gross_micros if obs_tr is not None else None,
                "sim_status": sim_tr.status,
                "sim_gross_micros": sim_tr.gross_micros if sim_tr.status == "FILLED" else None,
            }
        )

    for sess in sessions:
        slot_free_at_min = -1
        slot_free_at_dt: datetime | None = None
        slot_owner: str | None = None
        slot_is_pending = False
        slot_state_unknown = False
        session_ok = True
        cooldown_until: dict[tuple[str, str], tuple[int, datetime | None, str]] = {}
        sess_selected = [p for p in selected if p.session == sess]

        for ck in all_cuts_by_sess[sess]:
            dec_dt = parse_utc_timestamp(ck[1])
            dec_min = minute_epoch(dec_dt)
            inc_prop = selected_by_cut.get(ck)
            add_props = additive_by_cut.get(ck, [])

            if slot_state_unknown:
                counters["blocked_unknown_slot_state"] += 1
                if inc_prop is not None:
                    counters["incumbent_blocked_unknown_slot_state"] += 1
                continue

            # Exact causal occupancy check at decision time:
            # - After a realized observed trip (exact UTC last_exit_dt known), compare dec_dt < slot_free_at_dt
            #   for both incumbent and additive cuts (additive enters at dec_min + 1 >= obs_free_at_min).
            # - After a 1-minute simulated trade or pending entry attempt, use conservative dec_min < slot_free_at_min.
            if slot_free_at_dt is not None and mode != "additive_standalone_empty_cuts":
                slot_occupied = dec_dt < slot_free_at_dt
            else:
                slot_occupied = dec_min < slot_free_at_min

            if inc_prop is not None and mode != "additive_standalone_empty_cuts":
                if slot_occupied:
                    if slot_owner == "ADDITIVE":
                        counters["incumbent_displaced_by_additive"] += 1
                        _record_displacement(inc_prop, "PENDING_ENTRY_SLOT" if slot_is_pending else "SLOT_OCCUPIED")
                    else:
                        counters["incumbent_skipped_slot_occupied_by_incumbent"] += 1
                    continue

                if add_props:
                    counters["additive_skipped_same_cut_as_incumbent"] += len(add_props)

                # Incumbent takes priority on its own cut
                if inc_prop.minutes_to_close < cfg.incumbent_entry_cutoff_minutes_before_close:
                    counters["incumbent_past_entry_cutoff"] += 1
                    continue

                # Apply replay post-stop cooldowns before admitting incumbent entries.
                # In strict-retain modes, overlapping/cooling additive stops were already filtered out;
                # incumbent-owned cooldowns still apply in pure-simulation strict-retain mode.
                if cfg.post_stop_cooldown_minutes > 0:
                    cd = cooldown_until.get((inc_prop.symbol, inc_prop.side))
                    if _is_in_cooldown(cd, inc_prop.decided_min, inc_prop.decided_dt):
                        assert cd is not None
                        if not is_strict_retain and cd[2] == "ADDITIVE":
                            counters["incumbent_displaced_by_additive_cooldown"] += 1
                            _record_displacement(inc_prop, "ADDITIVE_COOLDOWN")
                            continue
                        if cd[2] == "INCUMBENT" and not uses_obs_incumbent:
                            counters["incumbent_blocked_cooldown_by_incumbent"] += 1
                            continue

                if uses_obs_incumbent:
                    obs_tr = obs_by_key.get((inc_prop.decided, inc_prop.symbol, inc_prop.side))
                    if obs_tr is None:
                        counters["incumbent_unfilled_observed"] += 1
                        continue
                    executed.append(_observed_to_executed(obs_tr))
                    slot_free_at_min = obs_tr.obs_free_at_min
                    slot_free_at_dt = obs_tr.last_exit_dt
                    slot_owner = "INCUMBENT"
                    slot_is_pending = False
                    if obs_tr.inferred_stop_exit and cfg.post_stop_cooldown_minutes > 0:
                        _record_cooldown(
                            cooldown_until,
                            (obs_tr.symbol, obs_tr.side),
                            obs_tr.obs_free_at_min + cfg.post_stop_cooldown_minutes,
                            obs_tr.last_exit_dt + timedelta(minutes=cfg.post_stop_cooldown_minutes),
                            "INCUMBENT",
                        )
                else:
                    sres = _sim(inc_prop)
                    if sres.status in UNPRICED_STATUSES:
                        counters[f"incumbent_{sres.status.lower()}"] += 1
                        slot_state_unknown = True
                        session_ok = False
                        continue
                    if sres.status != "FILLED":
                        counters[f"incumbent_{sres.status.lower()}"] += 1
                        if sres.status in PENDING_NONFILL_STATUSES:
                            slot_free_at_min = inc_prop.entry_min + 1
                            slot_free_at_dt = None
                            slot_owner = "INCUMBENT"
                            slot_is_pending = True
                            counters["incumbent_pending_slot_reserved"] += 1
                        continue
                    ex = _sim_to_executed(sres, "INCUMBENT_SIM")
                    executed.append(ex)
                    slot_free_at_min = ex.free_at_min
                    slot_free_at_dt = None
                    slot_owner = "INCUMBENT"
                    slot_is_pending = False
                    if ex.exit_reason in STOP_EXIT_REASONS and cfg.post_stop_cooldown_minutes > 0:
                        _record_cooldown(
                            cooldown_until,
                            (ex.symbol, ex.side),
                            ex.free_at_min + cfg.post_stop_cooldown_minutes,
                            None,
                            "INCUMBENT",
                        )
                continue

            # Empty incumbent cut: evaluate additive proposals if screen enables them
            if not screen.includes_additive or not add_props:
                continue
            if inc_prop is not None and mode == "additive_standalone_empty_cuts":
                counters["additive_skipped_same_cut_as_incumbent"] += len(add_props)
                continue
            if slot_occupied:
                counters["additive_skipped_slot_occupied"] += 1
                continue

            eligible: list[Proposal] = []
            for p in add_props:
                if p.minutes_to_close < cfg.additive_entry_cutoff_minutes_before_close:
                    counters["additive_blocked_entry_cutoff"] += 1
                    continue
                if cfg.post_stop_cooldown_minutes > 0:
                    cd = cooldown_until.get((p.symbol, p.side))
                    if _is_in_cooldown(cd, p.decided_min, p.decided_dt):
                        counters["additive_blocked_cooldown"] += 1
                        continue
                if not screen.predicate(p):
                    continue
                eligible.append(p)
            if not eligible:
                continue

            chosen = min(eligible, key=lambda p: additive_tie_break_key(p, screen.primary_rank(p)))
            ares = _sim(chosen)
            if ares.status in UNPRICED_STATUSES:
                counters[f"additive_{ares.status.lower()}"] += 1
                slot_state_unknown = True
                session_ok = False
                continue
            if ares.status != "FILLED":
                if ares.status in PENDING_NONFILL_STATUSES:
                    if is_strict_retain and _window_overlaps_incumbent_for_strict_retain(
                        cand_prop=chosen,
                        cand_free_min=chosen.entry_min + 1,
                        cand_exit_min=None,
                        cand_exit_reason=None,
                        inc_selected=sess_selected,
                        inc_observed_by_key=obs_by_key if uses_obs_incumbent else None,
                        inc_sim_by_key=inc_sim_by_receipt if not uses_obs_incumbent else None,
                        post_stop_cooldown_minutes=cfg.post_stop_cooldown_minutes,
                    ):
                        counters["additive_blocked_would_displace_incumbent"] += 1
                        continue
                    counters[f"additive_{ares.status.lower()}"] += 1
                    slot_free_at_min = chosen.entry_min + 1
                    slot_free_at_dt = None
                    slot_owner = "ADDITIVE"
                    slot_is_pending = True
                    counters["additive_pending_slot_reserved"] += 1
                    continue
                counters[f"additive_{ares.status.lower()}"] += 1
                continue

            if is_strict_retain:
                would_overlap = _overlaps_incumbent_for_strict_retain(
                    ares,
                    sess_selected,
                    obs_by_key if uses_obs_incumbent else None,
                    inc_sim_by_receipt if not uses_obs_incumbent else None,
                    post_stop_cooldown_minutes=cfg.post_stop_cooldown_minutes,
                )
                if would_overlap:
                    counters["additive_blocked_would_displace_incumbent"] += 1
                    continue

            ex = _sim_to_executed(ares, "ADDITIVE_SIM")
            executed.append(ex)
            slot_free_at_min = ex.free_at_min
            slot_free_at_dt = None
            slot_owner = "ADDITIVE"
            slot_is_pending = False
            if ex.exit_reason in STOP_EXIT_REASONS and cfg.post_stop_cooldown_minutes > 0:
                _record_cooldown(
                    cooldown_until,
                    (ex.symbol, ex.side),
                    ex.free_at_min + cfg.post_stop_cooldown_minutes,
                    None,
                    "ADDITIVE",
                )

        session_complete[sess] = session_ok

    # Use exact posted fees strictly on the observed-only incumbent baseline.
    # Whenever additive trades are included, aggregate regulatory fees across all executed trades.
    is_obs_only = mode == "causal_hybrid_observed_incumbent" and not screen.includes_additive
    exact_posted = posted_fees_by_day if is_obs_only else None

    extra = {
        "screen": screen.name,
        "screen_description": screen.description,
        "mode": mode,
        "fill_model": cfg.fill_model,
        "use_be30": cfg.use_be30,
        "post_stop_cooldown_minutes": cfg.post_stop_cooldown_minutes,
        "additive_entry_cutoff_minutes_before_close": cfg.additive_entry_cutoff_minutes_before_close,
        "incumbent_entry_cutoff_minutes_before_close": cfg.incumbent_entry_cutoff_minutes_before_close,
        "counters": dict(sorted(counters.items())),
        "displaced_incumbent_count": len(displaced_incumbents),
        "displaced_observed_gross_micros": displaced_obs_gross_micros,
        "displaced_observed_net1bp_approx_micros": displaced_obs_net1bp_approx_micros,
        "displaced_sim_gross_micros": displaced_sim_gross_micros,
        "displaced_sim_net1bp_approx_micros": displaced_sim_net1bp_approx_micros,
        "displaced_incumbents": displaced_incumbents,
    }
    return _summarize_trades(
        name=f"{screen.name}__{mode}",
        sessions=sessions,
        trades=executed,
        session_complete=session_complete,
        posted_fees_by_day=exact_posted,
        stress_bps=DEFAULT_STRESS_BPS_PER_SIDE,
        extra=extra,
        is_hindsight_oracle=False,
        is_ex_post_diagnostic=is_strict_retain,
        is_observed_realized=is_obs_only,
    )


# ---------------------------------------------------------------------------
# Exact weighted-interval-scheduling hindsight oracles (non-tradable)
# ---------------------------------------------------------------------------


def _is_stop_trade(trade: ExecutedTrade) -> bool:
    return trade.exit_reason in STOP_EXIT_REASONS or trade.exit_reason == "OBSERVED_STOP_INFERRED"


def _trade_stop_cooldown_conflict(prev: ExecutedTrade, cur: ExecutedTrade, cooldown_minutes: int) -> bool:
    """Return True if a stop exit on ``prev`` places ``cur`` inside its post-stop cooldown window."""
    if cooldown_minutes <= 0 or not _is_stop_trade(prev):
        return False
    if prev.symbol != cur.symbol or prev.side != cur.side:
        return False
    prev_free_dt = _trade_free_at_dt(prev)
    return prev_free_dt <= _trade_decided_dt(cur) < prev_free_dt + timedelta(minutes=cooldown_minutes)


def _solve_wis_1slot_relaxed(ordered: Sequence[ExecutedTrade], bps_per_side: int) -> tuple[int, list[ExecutedTrade]]:
    """Exact O(n log n) 1-slot weighted interval scheduling DP (no post-stop cooldown)."""
    if not ordered:
        return 0, []
    ends = [_trade_free_at_dt(c) for c in ordered]
    n = len(ordered)
    dp = [0] * (n + 1)
    take = [False] * n
    for i, item in enumerate(ordered):
        # Compatible predecessor must have exact release timestamp <= item decision timestamp
        j = bisect.bisect_right(ends, _trade_decided_dt(item), 0, i)
        val_take = dp[j] + item.net_approx_micros(bps_per_side)
        if val_take > dp[i]:
            dp[i + 1] = val_take
            take[i] = True
        else:
            dp[i + 1] = dp[i]

    chosen: list[ExecutedTrade] = []
    idx = n
    while idx > 0:
        if take[idx - 1]:
            item = ordered[idx - 1]
            chosen.append(item)
            idx = bisect.bisect_right(ends, _trade_decided_dt(item), 0, idx - 1)
        else:
            idx -= 1
    chosen.reverse()
    return dp[n], chosen


def _solve_wis_1slot(
    candidates: Sequence[ExecutedTrade],
    bps_per_side: int,
    *,
    post_stop_cooldown_minutes: int = 0,
) -> list[ExecutedTrade]:
    """Exact 1-slot weighted interval scheduling maximizing net_approx_micros(bps).

    When ``post_stop_cooldown_minutes > 0``, uses exact branch-and-bound over the
    relaxed WIS DP upper bound to enforce same-symbol same-side post-stop cooldowns.
    """
    positive = [c for c in candidates if c.net_approx_micros(bps_per_side) > 0]
    if not positive:
        return []
    ordered = sorted(
        positive,
        key=lambda c: (
            _trade_free_at_dt(c),
            _trade_decided_dt(c),
            c.entry_min,
            c.symbol,
            c.side,
            c.setup,
            c.origin,
        ),
    )
    if post_stop_cooldown_minutes <= 0:
        _, chosen = _solve_wis_1slot_relaxed(ordered, bps_per_side)
        return chosen

    best_val = 0
    best_chosen: list[ExecutedTrade] = []

    def _search(pool: list[ExecutedTrade]) -> None:
        nonlocal best_val, best_chosen
        if not pool:
            return
        val, picked = _solve_wis_1slot_relaxed(pool, bps_per_side)
        if val <= best_val:
            return
        conflict: tuple[ExecutedTrade, ExecutedTrade] | None = None
        for i in range(len(picked)):
            if not _is_stop_trade(picked[i]):
                continue
            for j in range(i + 1, len(picked)):
                if _trade_stop_cooldown_conflict(picked[i], picked[j], post_stop_cooldown_minutes):
                    conflict = (picked[i], picked[j])
                    break
            if conflict is not None:
                break
        if conflict is None:
            best_val = val
            best_chosen = picked
            return

        stop_trade = conflict[0]
        without_stop = [c for c in pool if c is not stop_trade]
        without_cooled = [
            c
            for c in pool
            if c is stop_trade or not _trade_stop_cooldown_conflict(stop_trade, c, post_stop_cooldown_minutes)
        ]
        if len(without_cooled) >= len(without_stop):
            _search(without_cooled)
            _search(without_stop)
        else:
            _search(without_stop)
            _search(without_cooled)

    _search(ordered)
    return best_chosen


def compute_hindsight_oracles(
    *,
    sessions: Sequence[str],
    additive_results: Sequence[TradeResult],
    selected_cut_keys: set[tuple[str, str]],
    selected_props: Sequence[Proposal],
    observed_trips: Sequence[ObservedTrip],
    cfg: SimConfig,
) -> dict[str, dict[str, Any]]:
    """Compute exact 1-slot DP hindsight ceilings (explicitly non-tradable)."""
    all_cut_unpriced_by_sess: dict[str, int] = collections.Counter()
    empty_cut_unpriced_by_sess: dict[str, int] = collections.Counter()
    strict_retain_unpriced_by_sess: dict[str, int] = collections.Counter()
    for res in additive_results:
        if res.status not in UNPRICED_STATUSES:
            continue
        p = res.proposal
        if p.minutes_to_close < cfg.additive_entry_cutoff_minutes_before_close:
            continue
        all_cut_unpriced_by_sess[p.session] += 1
        if p.cut_key in selected_cut_keys:
            continue
        empty_cut_unpriced_by_sess[p.session] += 1
        inside_obs = any(
            obs.session == p.session and obs.decided_dt <= p.decided_dt < obs.last_exit_dt for obs in observed_trips
        )
        if not inside_obs:
            strict_retain_unpriced_by_sess[p.session] += 1

    empty_cut_filled = [
        _sim_to_executed(r, "ADDITIVE_SIM")
        for r in additive_results
        if r.status == "FILLED"
        and r.proposal.cut_key not in selected_cut_keys
        and r.proposal.minutes_to_close >= cfg.additive_entry_cutoff_minutes_before_close
    ]
    all_cut_filled = [
        _sim_to_executed(r, "ADDITIVE_SIM")
        for r in additive_results
        if r.status == "FILLED" and r.proposal.minutes_to_close >= cfg.additive_entry_cutoff_minutes_before_close
    ]
    obs_exec = [_observed_to_executed(tr) for tr in observed_trips]

    # Strict-retain: filter additive candidates that do not overlap ANY known incumbent decision or observed trip
    obs_by_key = {(tr.decided, tr.symbol, tr.side): tr for tr in observed_trips}
    strict_retain_filled: list[ExecutedTrade] = []
    for r in additive_results:
        if r.status != "FILLED":
            continue
        if r.proposal.cut_key in selected_cut_keys:
            continue
        if r.proposal.minutes_to_close < cfg.additive_entry_cutoff_minutes_before_close:
            continue
        if cfg.post_stop_cooldown_minutes > 0 and any(
            obs.session == r.proposal.session
            and obs.inferred_stop_exit
            and obs.symbol == r.proposal.symbol
            and obs.side == r.proposal.side
            and obs.last_exit_dt
            <= r.proposal.decided_dt
            < obs.last_exit_dt + timedelta(minutes=cfg.post_stop_cooldown_minutes)
            for obs in observed_trips
        ):
            continue
        if not _overlaps_incumbent_for_strict_retain(
            r,
            selected_props,
            obs_by_key,
            None,
            post_stop_cooldown_minutes=cfg.post_stop_cooldown_minutes,
        ):
            strict_retain_filled.append(_sim_to_executed(r, "ADDITIVE_SIM"))

    # Helper to solve per session at target bps=1 (and report all bps on chosen set, plus per-bps oracle summary)
    def _build_1slot_oracle(
        name: str,
        desc: str,
        pool: Sequence[ExecutedTrade],
        unpriced_by_sess: Mapping[str, int],
        fixed_obs: Sequence[ExecutedTrade] = (),
    ) -> dict[str, Any]:
        session_complete = {s: unpriced_by_sess.get(s, 0) == 0 for s in sessions}
        by_sess_pool: dict[str, list[ExecutedTrade]] = collections.defaultdict(list)
        for tr in pool:
            by_sess_pool[tr.session].append(tr)
        by_sess_fixed: dict[str, list[ExecutedTrade]] = collections.defaultdict(list)
        for tr in fixed_obs:
            by_sess_fixed[tr.session].append(tr)

        chosen_1bp: list[ExecutedTrade] = []
        oracle_totals_by_bps: dict[str, int | None] = {}
        oracle_ge500_by_bps: dict[str, int | None] = {}
        oracle_gt1000_by_bps: dict[str, int | None] = {}
        all_ok = all(session_complete.get(s, True) for s in sessions)

        for bps in DEFAULT_STRESS_BPS_PER_SIDE:
            tot = 0
            ge500 = 0
            gt1000 = 0
            for sess in sessions:
                if not session_complete.get(sess, True):
                    continue
                picked = _solve_wis_1slot(
                    by_sess_pool.get(sess, ()),
                    bps,
                    post_stop_cooldown_minutes=cfg.post_stop_cooldown_minutes,
                )
                full_sess = sorted(
                    list(by_sess_fixed.get(sess, ())) + picked,
                    key=lambda t: (_trade_entry_dt(t), _trade_decided_dt(t), t.symbol),
                )
                if bps == 1:
                    chosen_1bp.extend(full_sess)
                sm = _session_metrics(
                    session_date=sess,
                    trades=full_sess,
                    complete_net_available=True,
                    stress_bps=(bps,),
                )
                v = int(sm["net_micros_by_bps"][str(bps)])
                tot += v
                if v >= TARGET_NET_PER_SESSION_MICROS:
                    ge500 += 1
                if v > STRETCH_NET_PER_SESSION_MICROS:
                    gt1000 += 1
            oracle_totals_by_bps[str(bps)] = tot if all_ok else None
            oracle_ge500_by_bps[str(bps)] = ge500 if all_ok else None
            oracle_gt1000_by_bps[str(bps)] = gt1000 if all_ok else None

        return _summarize_trades(
            name=name,
            sessions=sessions,
            trades=chosen_1bp,
            session_complete=session_complete,
            stress_bps=DEFAULT_STRESS_BPS_PER_SIDE,
            extra={
                "description": desc,
                "fill_model": cfg.fill_model,
                "post_stop_cooldown_minutes": cfg.post_stop_cooldown_minutes,
                "cooldown_enforced": True,
                "pool_size": len(pool),
                "unpriced_count": sum(unpriced_by_sess.values()),
                "optimized_at_bps": 1,
                "reoptimized_net_micros_by_bps": oracle_totals_by_bps,
                "reoptimized_sessions_ge_500_by_bps": oracle_ge500_by_bps,
                "reoptimized_sessions_gt_1000_by_bps": oracle_gt1000_by_bps,
            },
            is_hindsight_oracle=True,
            is_ex_post_diagnostic=bool(fixed_obs),
        )

    # Unconstrained per-receipt upper bound (ignores 1-slot constraint completely!)
    empty_session_complete = {s: empty_cut_unpriced_by_sess.get(s, 0) == 0 for s in sessions}
    best_per_receipt_by_bps: dict[str, int | None] = {}
    unconstrained_ge500_by_bps: dict[str, int | None] = {}
    unconstrained_gt1000_by_bps: dict[str, int | None] = {}
    all_ok = all(empty_session_complete.get(s, True) for s in sessions)
    by_receipt: dict[tuple[str, str, str], list[TradeResult]] = collections.defaultdict(list)
    for r in additive_results:
        if (
            r.status == "FILLED"
            and r.proposal.cut_key not in selected_cut_keys
            and r.proposal.minutes_to_close >= cfg.additive_entry_cutoff_minutes_before_close
        ):
            by_receipt[r.proposal.receipt_key].append(r)

    unconstrained_daily_1bp: list[dict[str, Any]] = []
    for bps in DEFAULT_STRESS_BPS_PER_SIDE:
        if not all_ok:
            best_per_receipt_by_bps[str(bps)] = None
            unconstrained_ge500_by_bps[str(bps)] = None
            unconstrained_gt1000_by_bps[str(bps)] = None
            continue
        sess_nets: dict[str, int] = dict.fromkeys(sessions, 0)
        sess_counts: dict[str, int] = dict.fromkeys(sessions, 0)
        for _rk, rlist in by_receipt.items():
            best_r = max(rlist, key=lambda r: r.net_approx_micros(bps))
            net_v = best_r.net_approx_micros(bps)
            if net_v > 0:
                sess_nets[best_r.proposal.session] += net_v
                sess_counts[best_r.proposal.session] += 1
        best_per_receipt_by_bps[str(bps)] = sum(sess_nets.values())
        unconstrained_ge500_by_bps[str(bps)] = sum(1 for v in sess_nets.values() if v >= TARGET_NET_PER_SESSION_MICROS)
        unconstrained_gt1000_by_bps[str(bps)] = sum(1 for v in sess_nets.values() if v > STRETCH_NET_PER_SESSION_MICROS)
        if bps == 1:
            unconstrained_daily_1bp = [
                {"session": s, "trade_count": sess_counts[s], "net_1bp_micros": sess_nets[s]} for s in sessions
            ]

    unconstrained_oracle = {
        "name": "oracle_additive_unconstrained_per_receipt",
        "description": (
            "Theoretical upper bound: best positive-net trade per unique empty receipt, IGNORING 1-slot occupancy."
        ),
        "is_hindsight_oracle": True,
        "is_ex_post_diagnostic": True,
        "is_simulated_proxy": True,
        "executable_earnings": False,
        "has_stage2_judgment_for_additive": False,
        "authorized_for_execution": False,
        "tradable": False,
        "ignores_slot_constraint": True,
        "complete_net_available": all_ok,
        "unpriced_count": sum(empty_cut_unpriced_by_sess.values()),
        "fill_model": cfg.fill_model,
        "eligible_receipt_count": len(by_receipt),
        "net_micros_by_bps": best_per_receipt_by_bps,
        "sessions_ge_500_by_bps": unconstrained_ge500_by_bps,
        "sessions_gt_1000_by_bps": unconstrained_gt1000_by_bps,
        "daily_1bp": unconstrained_daily_1bp,
    }

    return {
        "oracle_additive_empty_cuts_1slot": _build_1slot_oracle(
            "oracle_additive_empty_cuts_1slot",
            "Exact 1-slot DP hindsight ceiling on empty-incumbent additive cuts (respecting entry cutoff).",
            empty_cut_filled,
            empty_cut_unpriced_by_sess,
        ),
        "oracle_additive_all_cuts_1slot": _build_1slot_oracle(
            "oracle_additive_all_cuts_1slot",
            "Exact 1-slot DP hindsight ceiling on ALL additive cuts including cuts shared with incumbent.",
            all_cut_filled,
            all_cut_unpriced_by_sess,
        ),
        "oracle_combined_with_observed_incumbent_1slot": _build_1slot_oracle(
            "oracle_combined_with_observed_incumbent_1slot",
            (
                "Exact 1-slot DP hindsight ceiling allowing additive trades to compete with and displace "
                "observed incumbent trips."
            ),
            empty_cut_filled + obs_exec,
            empty_cut_unpriced_by_sess,
        ),
        "oracle_additive_strict_retain_observed_1slot": _build_1slot_oracle(
            "oracle_additive_strict_retain_observed_1slot",
            "Strict ex-post ceiling: locks all observed incumbent trips and optimizes additive trades in free gaps.",
            strict_retain_filled,
            strict_retain_unpriced_by_sess,
            fixed_obs=obs_exec,
        ),
        "oracle_additive_unconstrained_per_receipt": unconstrained_oracle,
    }


# ---------------------------------------------------------------------------
# Diagnostics: calibration, census, risk audit & Spearman correlation
# ---------------------------------------------------------------------------


def _average_ranks(values: Sequence[float]) -> list[float]:
    n = len(values)
    indexed = sorted(enumerate(values), key=lambda x: x[1])
    ranks = [0.0] * n
    i = 0
    while i < n:
        j = i
        while j + 1 < n and indexed[j + 1][1] == indexed[i][1]:
            j += 1
        avg = (i + j) / 2.0 + 1.0
        for k in range(i, j + 1):
            ranks[indexed[k][0]] = avg
        i = j + 1
    return ranks


def spearman_corr(xs: Sequence[float], ys: Sequence[float]) -> float | None:
    if len(xs) != len(ys) or len(xs) < 3:
        return None
    rx = _average_ranks(xs)
    ry = _average_ranks(ys)
    mx = sum(rx) / len(rx)
    my = sum(ry) / len(ry)
    num = sum((a - mx) * (b - my) for a, b in zip(rx, ry, strict=True))
    dx = sum((a - mx) ** 2 for a in rx)
    dy = sum((b - my) ** 2 for b in ry)
    if dx <= 0 or dy <= 0:
        return None
    return round(num / math.sqrt(dx * dy), 4)


def calibrate_selected_vs_observed(
    *,
    sessions: Sequence[str],
    selected: Sequence[Proposal],
    observed_trips: Sequence[ObservedTrip],
    bars: Mapping[tuple[str, int], Bar],
    posted_fees_by_day: Mapping[str, int],
) -> dict[str, Any]:
    obs_by_key = {(tr.decided, tr.symbol, tr.side): tr for tr in observed_trips}
    models: dict[str, Any] = {}
    for fm in ("realistic_adverse", "strict", "optimistic"):
        cfg = SimConfig(
            fill_model=fm,
            use_be30=True,
            post_stop_cooldown_minutes=DEFAULT_POST_STOP_COOLDOWN_MINUTES,
            additive_entry_cutoff_minutes_before_close=DEFAULT_ENTRY_CUTOFF_MINUTES_BEFORE_CLOSE,
            incumbent_entry_cutoff_minutes_before_close=INCUMBENT_ENTRY_CUTOFF_MINUTES_BEFORE_CLOSE,
        )
        matched_count = 0
        obs_only = 0
        sim_only = 0
        unfilled_both = 0
        entry_adv_micros = 0  # Positive means sim got better entry than observed
        exit_adv_micros = 0
        share_diff_micros = 0
        matched_obs_gross = 0
        matched_sim_gross = 0
        obs_only_gross = 0
        sim_only_gross = 0
        obs_vals: list[float] = []
        sim_vals: list[float] = []
        for p in selected:
            res = simulate_proposal(p, bars, cfg)
            obs = obs_by_key.get((p.decided, p.symbol, p.side))
            if obs is not None and res.status == "FILLED":
                matched_count += 1
                assert res.fill_price_micros is not None and res.exit_price_micros is not None
                matched_obs_gross += obs.gross_micros
                matched_sim_gross += res.gross_micros
                obs_vals.append(float(obs.gross_micros))
                sim_vals.append(float(res.gross_micros))
                sgn = 1 if p.side == "LONG" else -1
                obs_entry_px = obs.entry_notional_micros / obs.shares
                obs_exit_px = obs.exit_notional_micros / obs.shares
                entry_adv_micros += round(sgn * (obs_entry_px - res.fill_price_micros) * obs.shares)
                exit_adv_micros += round(sgn * (res.exit_price_micros - obs_exit_px) * obs.shares)
                share_diff_micros += res.gross_micros - round(
                    sgn * (res.exit_price_micros - res.fill_price_micros) * obs.shares
                )
            elif obs is not None:
                obs_only += 1
                obs_only_gross += obs.gross_micros
            elif res.status == "FILLED":
                sim_only += 1
                sim_only_gross += res.gross_micros
            else:
                unfilled_both += 1

        # Also run full 1-slot simulated incumbent control under this fill model
        sim_cache = {id(p): simulate_proposal(p, bars, cfg) for p in selected}
        inc_arm = replay_screen(
            screen=FROZEN_SCREENS[0],
            mode="causal_pure_sim_incumbent",
            sessions=sessions,
            additive=(),
            selected=selected,
            observed_trips=observed_trips,
            sim_cache=sim_cache,
            bars=bars,
            cfg=cfg,
            posted_fees_by_day=posted_fees_by_day,
        )
        models[fm] = {
            "matched_count": matched_count,
            "obs_only_count": obs_only,
            "sim_only_count": sim_only,
            "unfilled_both_count": unfilled_both,
            "matched_obs_gross_micros": matched_obs_gross,
            "matched_sim_gross_micros": matched_sim_gross,
            "matched_gross_diff_sim_minus_obs_micros": matched_sim_gross - matched_obs_gross,
            "entry_advantage_sim_minus_obs_micros": entry_adv_micros,
            "exit_advantage_sim_minus_obs_micros": exit_adv_micros,
            "share_diff_micros": share_diff_micros,
            "obs_only_gross_micros": obs_only_gross,
            "sim_only_gross_micros": sim_only_gross,
            "matched_gross_spearman": spearman_corr(obs_vals, sim_vals),
            "incumbent_1slot_sim_gross_micros": inc_arm["gross_micros"],
            "incumbent_1slot_sim_net1bp_micros": inc_arm["net_micros_by_bps"]["1"],
            "incumbent_1slot_sim_trade_count": inc_arm["trade_count"],
        }
    return models


def build_receipt_census(
    *,
    additive: Sequence[Proposal],
    selected: Sequence[Proposal],
    additive_results: Sequence[TradeResult],
    cfg: SimConfig,
) -> dict[str, Any]:
    sel_cuts = {p.cut_key for p in selected}
    shared_cut_rows = sum(1 for p in additive if p.cut_key in sel_cuts)
    empty_cut_rows = len(additive) - shared_cut_rows
    final_45m_rows = sum(1 for p in additive if p.minutes_to_close < 45.0)
    final_60m_rows = sum(1 for p in additive if p.minutes_to_close < 60.0)
    final_5m_rows = sum(1 for p in additive if p.minutes_to_close < 5.0)

    notional_over_ref = sum(1 for p in additive if p.notional_micros > REF_MAX_NOTIONAL_MICROS)
    loss_over_ref = sum(1 for p in additive if p.modeled_loss_micros > REF_MAX_MODELED_LOSS_MICROS)
    max_notional = max((p.notional_micros for p in additive), default=0)
    max_loss = max((p.modeled_loss_micros for p in additive), default=0)

    status_counts = dict(sorted(collections.Counter(r.status for r in additive_results).items()))
    filled = [r for r in additive_results if r.status == "FILLED"]
    filled_empty_in_window = [
        r
        for r in filled
        if r.proposal.cut_key not in sel_cuts
        and r.proposal.minutes_to_close >= cfg.additive_entry_cutoff_minutes_before_close
    ]

    # Spearman correlations against individual trade net@1bp (diagnostic only, no retuning)
    corrs: dict[str, float | None] = {}
    if filled_empty_in_window:
        ys = [float(r.net_approx_micros(1)) for r in filled_empty_in_window]
        corrs["modeled_gain_micros"] = spearman_corr(
            [float(r.proposal.modeled_gain_micros) for r in filled_empty_in_window], ys
        )
        corrs["modeled_loss_micros"] = spearman_corr(
            [float(r.proposal.modeled_loss_micros) for r in filled_empty_in_window], ys
        )
        corrs["modeled_rr"] = spearman_corr([r.proposal.modeled_rr for r in filled_empty_in_window], ys)
        corrs["stop_bps"] = spearman_corr([r.proposal.stop_bps for r in filled_empty_in_window], ys)
        corrs["target_bps"] = spearman_corr([r.proposal.target_bps for r in filled_empty_in_window], ys)
        for feat_name in (
            "ew_session_ret_bps",
            "ew_15m_ret_bps",
            "sym_session_ret_bps",
            "sym_vs_vwap_bps",
            "sym_rvol_15m",
            "limit_vs_last_close_bps",
        ):
            pairs = [
                (float(getattr(r.proposal.features, feat_name)), float(r.net_approx_micros(1)))
                for r in filled_empty_in_window
                if r.proposal.features is not None and getattr(r.proposal.features, feat_name) is not None
            ]
            corrs[feat_name] = spearman_corr([x for x, _ in pairs], [y for _, y in pairs]) if pairs else None

    net1_vals = sorted(r.net_approx_micros(1) for r in filled_empty_in_window)
    pos_single = sum(1 for v in net1_vals if v > 0)
    return {
        "additive_proposal_count": len(additive),
        "unique_additive_cuts": len({p.cut_key for p in additive}),
        "unique_additive_receipts": len({p.receipt_key for p in additive}),
        "shared_with_selected_cut_proposals": shared_cut_rows,
        "empty_cut_proposals": empty_cut_rows,
        "final_45m_proposals": final_45m_rows,
        "final_60m_proposals": final_60m_rows,
        "final_5m_proposals": final_5m_rows,
        "by_session": dict(sorted(collections.Counter(p.session for p in additive).items())),
        "by_symbol": dict(sorted(collections.Counter(p.symbol for p in additive).items())),
        "by_side_setup": {
            f"{k[0]}:{k[1]}": v for k, v in sorted(collections.Counter((p.side, p.setup) for p in additive).items())
        },
        "rr_buckets": {
            "lt_025": sum(1 for p in additive if not _rr_ge(p, 2_500)),
            "in_025_050": sum(1 for p in additive if _rr_ge(p, 2_500) and not _rr_ge(p, 5_000)),
            "ge_050": sum(1 for p in additive if _rr_ge(p, 5_000)),
            "ge_100": sum(1 for p in additive if _rr_ge(p, 10_000)),
        },
        "risk_envelope_audit": {
            "ref_max_notional_micros": REF_MAX_NOTIONAL_MICROS,
            "max_notional_micros": max_notional,
            "proposals_above_ref_notional": notional_over_ref,
            "ref_max_modeled_loss_micros": REF_MAX_MODELED_LOSS_MICROS,
            "max_modeled_loss_micros": max_loss,
            "proposals_above_ref_modeled_loss": loss_over_ref,
            "note": "modeledLossMicros includes estimated fees/slippage on top of 18bp stop risk.",
        },
        "single_trade_status_counts": status_counts,
        "filled_empty_in_window_count": len(filled_empty_in_window),
        "filled_empty_in_window_positive_1bp_count": pos_single,
        "filled_empty_in_window_net1bp_quantiles_micros": {
            "min": net1_vals[0] if net1_vals else None,
            "p25": net1_vals[len(net1_vals) // 4] if net1_vals else None,
            "median": net1_vals[len(net1_vals) // 2] if net1_vals else None,
            "p75": net1_vals[(3 * len(net1_vals)) // 4] if net1_vals else None,
            "max": net1_vals[-1] if net1_vals else None,
        },
        "spearman_vs_net1bp_empty_in_window": corrs,
    }


# ---------------------------------------------------------------------------
# Full study runner & markdown summary renderer
# ---------------------------------------------------------------------------


def _fmt_usd(micros: int | None) -> str:
    if micros is None:
        return "N/A"
    sign = "+" if micros > 0 else ""
    return f"{sign}${micros / MICROS_PER_DOLLAR:,.2f}"


def _derive_verdict(
    *,
    oracles: Mapping[str, Mapping[str, Any]],
    primary_arms: Mapping[str, Mapping[str, Any]],
) -> dict[str, Any]:
    empty_oracle = oracles.get("oracle_additive_empty_cuts_1slot", {})
    strict_oracle = oracles.get("oracle_additive_strict_retain_observed_1slot", {})
    combined_oracle = oracles.get("oracle_combined_with_observed_incumbent_1slot", {})
    best_causal: dict[str, Any] | None = None
    qualifying_screens: list[dict[str, Any]] = []
    for key, arm in primary_arms.items():
        if key.startswith("incumbent_only_sim__"):
            continue
        if arm["mode"] != "causal_hybrid_observed_incumbent":
            continue
        if not arm["complete_net_available"]:
            continue
        v = arm["net_micros_by_bps"]["1"]
        if v is None:
            continue
        if best_causal is None or v > best_causal["net_micros_by_bps"]["1"]:
            best_causal = arm
        if (
            arm["sessions_ge_500_usd_1bp"] is not None
            and arm["sessions_ge_500_usd_1bp"] >= 1
            and arm["net_excl_best_session_1bp_micros"] > 0
            and arm["net_excl_best_trade_1bp_micros"] > 0
        ):
            qualifying_screens.append(arm)

    qualifying_screens.sort(key=lambda arm: (-int(arm["net_micros_by_bps"]["1"]), str(arm["screen"])))
    meets_causal_500 = bool(qualifying_screens)
    return {
        "verdict": "PROMISING_FOR_STAGE2_STUDY" if meets_causal_500 else "NO_PROMOTION",
        "best_causal_hybrid_screen": best_causal["screen"] if best_causal else None,
        "best_causal_hybrid_net1bp_micros": best_causal["net_micros_by_bps"]["1"] if best_causal else None,
        "best_causal_hybrid_ge500_1bp": best_causal["sessions_ge_500_usd_1bp"] if best_causal else None,
        "qualifying_causal_hybrid_screens": [arm["screen"] for arm in qualifying_screens],
        "oracle_empty_1slot_net1bp_micros": empty_oracle.get("net_micros_by_bps", {}).get("1"),
        "oracle_empty_1slot_ge500_1bp": empty_oracle.get("sessions_ge_500_usd_1bp"),
        "oracle_strict_retain_net1bp_micros": strict_oracle.get("net_micros_by_bps", {}).get("1"),
        "oracle_strict_retain_ge500_1bp": strict_oracle.get("sessions_ge_500_usd_1bp"),
        "oracle_combined_net1bp_micros": combined_oracle.get("net_micros_by_bps", {}).get("1"),
        "oracle_combined_ge500_1bp": combined_oracle.get("sessions_ge_500_usd_1bp"),
        "note": (
            "Verdict requires at least one prespecified causal hybrid screen reaching >=$500 net@1bp in a session "
            "AND remaining positive after removing the best session and best trade. Additive rows have NO Stage-2 "
            "Jev judgment and are NOT authorized for execution regardless of verdict."
        ),
    }


def render_markdown_summary(report: Mapping[str, Any]) -> str:
    lines: list[str] = []
    meta = report["metadata"]
    verdict = report["verdict"]
    obs = report["observed_baseline"]
    sessions = meta["sessions"]
    window_label = f"{sessions[0]} to {sessions[-1]}" if len(sessions) > 1 else (sessions[0] if sessions else "empty")
    obs_count = report["observed_audit"]["trip_count"]
    sel_count = obs_count + report["observed_audit"]["unfilled_selected_count"]
    lines.append(f"# Additive Jev Anchor Frontier Study ({window_label})")
    lines.append("")
    lines.append(f"- **Verdict**: `{verdict['verdict']}`")
    lines.append(f"- **Schema**: `{meta['schema_version']}`")
    lines.append(f"- **Protocol baseline**: `{meta['observed_protocol']}` (untouched incumbent)")
    lines.append("- **Additive authority**: `has_stage2_judgment=False`, `authorized_for_execution=False`")
    lines.append(
        f"- **Primary fill model**: `{meta['primary_fill_model']}` "
        "(BE30 on, 15m cooldown, 45m additive entry cutoff, 45m max hold)"
    )
    lines.append(f"- **Proxy warning**: {SIMULATED_PROXY_WARNING}")
    lines.append("")

    lines.append(f"## 1. Observed Incumbent Baseline (`observed.json`, {obs['trade_count']} realized trips)")
    lines.append("")
    lines.append(
        f"- Gross: **{_fmt_usd(obs['gross_micros'])}** | Posted fees: **{_fmt_usd(obs['fees_micros'])}** "
        f"(fee recon diff: `{report['observed_audit']['total_fee_diff_micros']}` micros) | "
        f"Turnover: **{_fmt_usd(obs['turnover_micros'])}**"
    )
    lines.append(
        f"- Net @ 0/1/2/5 bp/side: **{_fmt_usd(obs['net_micros_by_bps']['0'])}** / "
        f"**{_fmt_usd(obs['net_micros_by_bps']['1'])}** / "
        f"**{_fmt_usd(obs['net_micros_by_bps']['2'])}** / "
        f"**{_fmt_usd(obs['net_micros_by_bps']['5'])}** | "
        f"BE: `{obs['breakeven_bps_per_side']}` bp/side | "
        f"Sessions >=$500 @1bp: `{obs['sessions_ge_500_usd_1bp']}/{obs['session_count']}`"
    )
    lines.append("")

    lines.append(f"### Sim-vs-Observed Calibration (`selected.json` {sel_count} vs `observed.json` {obs_count})")
    lines.append("")
    lines.append(
        "| Fill model | Matched | Obs-only | Sim-only | Matched Obs | Matched Sim "
        "| Entry Adv (sim-obs) | Exit Adv | Spearman | 1-Slot Sim Net@1bp |"
    )
    lines.append("|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|")
    for fm in ("realistic_adverse", "strict", "optimistic"):
        c = report["calibration"][fm]
        lines.append(
            f"| `{fm}` | {c['matched_count']} | {c['obs_only_count']} | {c['sim_only_count']} | "
            f"{_fmt_usd(c['matched_obs_gross_micros'])} | {_fmt_usd(c['matched_sim_gross_micros'])} | "
            f"{_fmt_usd(c['entry_advantage_sim_minus_obs_micros'])} | "
            f"{_fmt_usd(c['exit_advantage_sim_minus_obs_micros'])} | "
            f"{c['matched_gross_spearman']} | {_fmt_usd(c['incumbent_1slot_sim_net1bp_micros'])} |"
        )
    lines.append("")

    lines.append("## 2. Hindsight Opportunity Ceilings (NON-TRADABLE, `realistic_adverse`)")
    lines.append("")
    lines.append(
        "| Oracle | Trades | Net@0bp | Net@1bp | Net@2bp | Daily@1bp "
        "| >=$500 (0/1bp) | >$1k (0/1bp) | Ex-Best Day (1bp) |"
    )
    lines.append("|---|---:|---:|---:|---:|---:|---:|---:|---:|")
    for name in (
        "oracle_additive_empty_cuts_1slot",
        "oracle_additive_all_cuts_1slot",
        "oracle_combined_with_observed_incumbent_1slot",
        "oracle_additive_strict_retain_observed_1slot",
    ):
        o = report["hindsight_oracles"][name]
        lines.append(
            f"| `{name}` | {o['trade_count']} | {_fmt_usd(o['net_micros_by_bps']['0'])} | "
            f"{_fmt_usd(o['net_micros_by_bps']['1'])} | {_fmt_usd(o['net_micros_by_bps']['2'])} | "
            f"{_fmt_usd(o['daily_mean_net_micros_by_bps']['1'])} | "
            f"{o['sessions_ge_500_usd_0bp']}/{o['sessions_ge_500_usd_1bp']} | "
            f"{o['sessions_gt_1000_usd_0bp']}/{o['sessions_gt_1000_usd_1bp']} | "
            f"{_fmt_usd(o['net_excl_best_session_1bp_micros'])} |"
        )
    unc = report["hindsight_oracles"]["oracle_additive_unconstrained_per_receipt"]
    lines.append(
        f"| `oracle_additive_unconstrained_per_receipt` (no slot) | {unc['eligible_receipt_count']} rcpts | "
        f"{_fmt_usd(unc['net_micros_by_bps']['0'])} | {_fmt_usd(unc['net_micros_by_bps']['1'])} | "
        f"{_fmt_usd(unc['net_micros_by_bps']['2'])} | — | "
        f"{unc['sessions_ge_500_by_bps']['0']}/{unc['sessions_ge_500_by_bps']['1']} | "
        f"{unc['sessions_gt_1000_by_bps']['0']}/{unc['sessions_gt_1000_by_bps']['1']} | — |"
    )
    lines.append("")

    lines.append("## 3. Frozen Causal Screens — Primary Mode (`causal_hybrid_observed_incumbent`, `realistic_adverse`)")
    lines.append("")
    lines.append(
        "| Screen | N (inc/add) | Displ | Net@0bp | Net@1bp | Net@2bp "
        "| BE (bp) | >=$500 | Ex-BestD | Ex-BestT | dCI95 vs Obs | P(d>0) |"
    )
    lines.append("|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|")
    for spec in FROZEN_SCREENS:
        key = f"{spec.name}__causal_hybrid_observed_incumbent"
        a = report["primary_arms"][key]
        d = a.get("delta_vs_baseline_1bp", {})
        ci = (
            f"[{_fmt_usd(d.get('ci95_low_micros'))}, {_fmt_usd(d.get('ci95_high_micros'))}]"
            if d.get("available")
            else "N/A"
        )
        pgt = f"{d.get('p_delta_gt_0'):.3f}" if d.get("available") and d.get("p_delta_gt_0") is not None else "N/A"
        lines.append(
            f"| `{spec.name}` | {a['trade_count']} ({a['incumbent_trade_count']}/{a['additive_trade_count']}) | "
            f"{a['displaced_incumbent_count']} | {_fmt_usd(a['net_micros_by_bps']['0'])} | "
            f"{_fmt_usd(a['net_micros_by_bps']['1'])} | {_fmt_usd(a['net_micros_by_bps']['2'])} | "
            f"{a['breakeven_bps_per_side']} | {a['sessions_ge_500_usd_1bp']} | "
            f"{_fmt_usd(a['net_excl_best_session_1bp_micros'])} | {_fmt_usd(a['net_excl_best_trade_1bp_micros'])} | "
            f"{ci} | {pgt} |"
        )
    lines.append("")

    lines.append(
        "## 4. Occupancy Mode Comparison "
        "(Key Screens, `realistic_adverse`, Net@1bp; Strict Retain is ex-post non-causal diagnostic)"
    )
    lines.append("")
    lines.append("| Screen | Hybrid (Obs Inc) | Pure Sim (Sim Inc) | Strict Retain Obs (Ex-Post) | Standalone Empty |")
    lines.append("|---|---:|---:|---:|---:|")
    for sname in sorted(KEY_SENSITIVITY_SCREENS):
        if sname == "incumbent_only_sim":
            continue
        h = report["primary_arms"][f"{sname}__causal_hybrid_observed_incumbent"]
        ps = report["primary_arms"][f"{sname}__causal_pure_sim_incumbent"]
        sr = report["primary_arms"][f"{sname}__strict_retain_incumbent_ex_post"]
        sa = report["primary_arms"][f"{sname}__additive_standalone_empty_cuts"]
        lines.append(
            f"| `{sname}` | {_fmt_usd(h['net_micros_by_bps']['1'])} ({h['displaced_incumbent_count']}d) | "
            f"{_fmt_usd(ps['net_micros_by_bps']['1'])} ({ps['displaced_incumbent_count']}d) | "
            f"{_fmt_usd(sr['net_micros_by_bps']['1'])} (+{sr['additive_trade_count']}a) | "
            f"{_fmt_usd(sa['net_micros_by_bps']['1'])} ({sa['trade_count']}t) |"
        )
    lines.append("")

    lines.append("## 5. Fill-Model & Ablation Sensitivity (`causal_hybrid_observed_incumbent`, Net@1bp)")
    lines.append("")
    sens_keys = list(report["sensitivity"].keys())
    lines.append("| Screen | " + " | ".join(f"`{k}`" for k in sens_keys) + " |")
    lines.append("|---|" + "---:|" * len(sens_keys))
    for sname in (
        "additive_all_max_gain",
        "additive_rr_ge_050_max_gain",
        "additive_rr_ge_100_max_gain",
        "additive_rr_ge_050_tgt_ge_20bp",
        "additive_long_only_rr_ge_050",
        "additive_tape_aligned_rr_ge_050",
        "additive_gain_ge_50usd_rr_ge_050",
    ):
        vals = [_fmt_usd(report["sensitivity"][k]["hybrid_arms"][sname]["net_micros_by_bps"]["1"]) for k in sens_keys]
        lines.append(f"| `{sname}` | " + " | ".join(vals) + " |")
    lines.append("")

    lines.append("## 6. Limitations")
    lines.append("")
    for lim in DATA_LIMITATIONS:
        lines.append(f"- {lim}")
    lines.append("")
    return "\n".join(lines)


def run_study(
    *,
    additive_path: Path,
    selected_path: Path,
    observed_path: Path,
    ohlcv_path: Path,
    additive_sha256: str | None = None,
    selected_sha256: str | None = None,
    observed_sha256: str | None = None,
    ohlcv_sha256: str | None = None,
    early_closes_raw: Sequence[str] | None = None,
) -> dict[str, Any]:
    early_closes = parse_early_closes(early_closes_raw)
    ohlcv_sha, bars, universe, session_info = load_ohlcv(
        ohlcv_path, expected_sha256=ohlcv_sha256, early_closes=early_closes
    )
    additive_sha, additive = load_proposals(
        additive_path,
        source="ADDITIVE",
        label="additive",
        expected_sha256=additive_sha256,
        early_closes=early_closes,
        bars=bars,
        universe=universe,
    )
    selected_sha, selected = load_proposals(
        selected_path,
        source="SELECTED",
        label="selected",
        expected_sha256=selected_sha256,
        early_closes=early_closes,
        bars=bars,
        universe=universe,
    )
    validate_disjoint_receipts(additive, selected)
    observed_sha, observed_trips, posted_fees_by_day, obs_audit = load_observed(
        observed_path, selected=selected, expected_sha256=observed_sha256
    )

    sessions = sorted({p.session for p in additive} | {p.session for p in selected} | set(posted_fees_by_day))
    if not sessions:
        raise ValueError("No trading sessions found in inputs")
    selected_cut_keys = {p.cut_key for p in selected}

    # Observed realized baseline
    obs_baseline = _summarize_trades(
        name="observed_realized_baseline",
        sessions=sessions,
        trades=[_observed_to_executed(tr) for tr in observed_trips],
        session_complete={s: True for s in sessions},
        posted_fees_by_day=posted_fees_by_day,
        stress_bps=DEFAULT_STRESS_BPS_PER_SIDE,
        extra={
            "description": (
                f"Actual realized {obs_audit['protocol']} round trips from observed.json "
                f"({len(observed_trips)} trips, posted session fees)."
            )
        },
        is_observed_realized=True,
    )

    primary_cfg = SimConfig(
        fill_model="realistic_adverse",
        use_be30=True,
        post_stop_cooldown_minutes=DEFAULT_POST_STOP_COOLDOWN_MINUTES,
        additive_entry_cutoff_minutes_before_close=DEFAULT_ENTRY_CUTOFF_MINUTES_BEFORE_CLOSE,
        incumbent_entry_cutoff_minutes_before_close=INCUMBENT_ENTRY_CUTOFF_MINUTES_BEFORE_CLOSE,
    )

    # Pre-simulate every proposal under primary config (keyed cleanly by proposal object id)
    all_props = list(selected) + list(additive)
    primary_sim_by_id = {id(p): simulate_proposal(p, bars, primary_cfg) for p in all_props}
    additive_results = [primary_sim_by_id[id(p)] for p in additive]

    primary_sim_cache = primary_sim_by_id

    # Calibration of selected.json vs observed.json
    calibration = calibrate_selected_vs_observed(
        sessions=sessions,
        selected=selected,
        observed_trips=observed_trips,
        bars=bars,
        posted_fees_by_day=posted_fees_by_day,
    )

    # Receipt-level diagnostic census
    census = build_receipt_census(
        additive=additive, selected=selected, additive_results=additive_results, cfg=primary_cfg
    )

    # Exact hindsight opportunity ceilings (non-tradable)
    hindsight_oracles = compute_hindsight_oracles(
        sessions=sessions,
        additive_results=additive_results,
        selected_cut_keys=selected_cut_keys,
        selected_props=selected,
        observed_trips=observed_trips,
        cfg=primary_cfg,
    )

    # Primary 15-screen x 5-mode matrix under realistic_adverse
    modes = (
        "causal_hybrid_observed_incumbent",
        "causal_pure_sim_incumbent",
        "strict_retain_incumbent_ex_post",
        "strict_retain_pure_sim_ex_post",
        "additive_standalone_empty_cuts",
    )
    primary_arms: dict[str, dict[str, Any]] = {}
    pure_sim_control: dict[str, Any] | None = None
    for spec in FROZEN_SCREENS:
        for mode in modes:
            arm = replay_screen(
                screen=spec,
                mode=mode,
                sessions=sessions,
                additive=additive,
                selected=selected,
                observed_trips=observed_trips,
                sim_cache=primary_sim_cache,
                bars=bars,
                cfg=primary_cfg,
                posted_fees_by_day=posted_fees_by_day,
            )
            primary_arms[arm["name"]] = arm
            if spec.name == "incumbent_only_sim" and mode == "causal_pure_sim_incumbent":
                pure_sim_control = arm

    assert pure_sim_control is not None
    for arm in primary_arms.values():
        if arm["mode"] in {"causal_pure_sim_incumbent", "strict_retain_pure_sim_ex_post"}:
            _attach_bootstrap_vs_baseline(arm, pure_sim_control, "incumbent_only_sim__causal_pure_sim_incumbent")
        else:
            _attach_bootstrap_vs_baseline(arm, obs_baseline, "observed_realized_baseline")

    # Sensitivity matrix (fill models + ablations on key representative screens + oracles)
    sens_configs: dict[str, SimConfig] = {
        "strict": SimConfig(
            fill_model="strict",
            use_be30=True,
            post_stop_cooldown_minutes=15,
            additive_entry_cutoff_minutes_before_close=45,
            incumbent_entry_cutoff_minutes_before_close=5,
        ),
        "optimistic": SimConfig(
            fill_model="optimistic",
            use_be30=True,
            post_stop_cooldown_minutes=15,
            additive_entry_cutoff_minutes_before_close=45,
            incumbent_entry_cutoff_minutes_before_close=5,
        ),
        "no_be30": SimConfig(
            fill_model="realistic_adverse",
            use_be30=False,
            post_stop_cooldown_minutes=15,
            additive_entry_cutoff_minutes_before_close=45,
            incumbent_entry_cutoff_minutes_before_close=5,
        ),
        "no_cooldown": SimConfig(
            fill_model="realistic_adverse",
            use_be30=True,
            post_stop_cooldown_minutes=0,
            additive_entry_cutoff_minutes_before_close=45,
            incumbent_entry_cutoff_minutes_before_close=5,
        ),
        "cutoff_60m": SimConfig(
            fill_model="realistic_adverse",
            use_be30=True,
            post_stop_cooldown_minutes=15,
            additive_entry_cutoff_minutes_before_close=60,
            incumbent_entry_cutoff_minutes_before_close=5,
        ),
        "cutoff_5m": SimConfig(
            fill_model="realistic_adverse",
            use_be30=True,
            post_stop_cooldown_minutes=15,
            additive_entry_cutoff_minutes_before_close=5,
            incumbent_entry_cutoff_minutes_before_close=5,
        ),
        "both_cutoff_45m": SimConfig(
            fill_model="realistic_adverse",
            use_be30=True,
            post_stop_cooldown_minutes=15,
            additive_entry_cutoff_minutes_before_close=45,
            incumbent_entry_cutoff_minutes_before_close=45,
        ),
    }
    key_specs = [s for s in FROZEN_SCREENS if s.name in KEY_SENSITIVITY_SCREENS]
    sensitivity: dict[str, dict[str, Any]] = {}
    for label, scfg in sens_configs.items():
        scache = {id(p): simulate_proposal(p, bars, scfg) for p in all_props}
        s_add_res = [scache[id(p)] for p in additive]
        s_oracles = compute_hindsight_oracles(
            sessions=sessions,
            additive_results=s_add_res,
            selected_cut_keys=selected_cut_keys,
            selected_props=selected,
            observed_trips=observed_trips,
            cfg=scfg,
        )
        hybrid_arms: dict[str, Any] = {}
        pure_sim_arms: dict[str, Any] = {}
        for spec in key_specs:
            h = replay_screen(
                screen=spec,
                mode="causal_hybrid_observed_incumbent",
                sessions=sessions,
                additive=additive,
                selected=selected,
                observed_trips=observed_trips,
                sim_cache=scache,
                bars=bars,
                cfg=scfg,
                posted_fees_by_day=posted_fees_by_day,
            )
            ps = replay_screen(
                screen=spec,
                mode="causal_pure_sim_incumbent",
                sessions=sessions,
                additive=additive,
                selected=selected,
                observed_trips=observed_trips,
                sim_cache=scache,
                bars=bars,
                cfg=scfg,
                posted_fees_by_day=posted_fees_by_day,
            )
            # Keep sensitivity compact while preserving full economics
            for d in (h, ps):
                d.pop("displaced_incumbents", None)
            hybrid_arms[spec.name] = h
            pure_sim_arms[spec.name] = ps
        sensitivity[label] = {
            "config": {
                "fill_model": scfg.fill_model,
                "use_be30": scfg.use_be30,
                "post_stop_cooldown_minutes": scfg.post_stop_cooldown_minutes,
                "additive_entry_cutoff_minutes_before_close": scfg.additive_entry_cutoff_minutes_before_close,
                "incumbent_entry_cutoff_minutes_before_close": scfg.incumbent_entry_cutoff_minutes_before_close,
            },
            "hindsight_oracles": {
                k: {
                    "trade_count": v.get("trade_count"),
                    "eligible_receipt_count": v.get("eligible_receipt_count"),
                    "complete_net_available": v["complete_net_available"],
                    "net_micros_by_bps": v["net_micros_by_bps"],
                    "sessions_ge_500_usd_1bp": v.get("sessions_ge_500_usd_1bp"),
                    "sessions_gt_1000_usd_1bp": v.get("sessions_gt_1000_usd_1bp"),
                }
                for k, v in s_oracles.items()
            },
            "hybrid_arms": hybrid_arms,
            "pure_sim_arms": pure_sim_arms,
        }

    verdict = _derive_verdict(oracles=hindsight_oracles, primary_arms=primary_arms)
    report: dict[str, Any] = {
        "metadata": {
            "schema_version": "bayn.jev-additive-frontier-study.v1",
            "fee_schedule": FEE_SCHEDULE_LABEL,
            "observed_protocol": obs_audit["protocol"],
            "sessions": sessions,
            "session_window": f"{sessions[0]}..{sessions[-1]} ({len(sessions)} session(s))",
            "session_info": session_info,
            "universe": universe,
            "primary_fill_model": primary_cfg.fill_model,
            "stress_bps_per_side": list(DEFAULT_STRESS_BPS_PER_SIDE),
            "target_net_per_session_micros": TARGET_NET_PER_SESSION_MICROS,
            "stretch_net_per_session_micros": STRETCH_NET_PER_SESSION_MICROS,
            "has_stage2_judgment_for_additive": False,
            "authorized_for_execution": False,
            "inputs": {
                "additive_sha256": additive_sha,
                "selected_sha256": selected_sha,
                "observed_sha256": observed_sha,
                "ohlcv_sha256": ohlcv_sha,
            },
            "proxy_warning": SIMULATED_PROXY_WARNING,
            "limitations": list(DATA_LIMITATIONS),
        },
        "verdict": verdict,
        "observed_audit": obs_audit,
        "observed_baseline": obs_baseline,
        "calibration": calibration,
        "receipt_census": census,
        "hindsight_oracles": hindsight_oracles,
        "primary_arms": primary_arms,
        "sensitivity": sensitivity,
    }
    return report


def _build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(description="Offline causal additive Jev anchor frontier study.")
    parser.add_argument("--additive", type=Path, required=True, help="Path to additive.json")
    parser.add_argument("--selected", type=Path, required=True, help="Path to selected.json")
    parser.add_argument("--observed", type=Path, required=True, help="Path to observed.json")
    parser.add_argument("--ohlcv", type=Path, required=True, help="Path to ohlcv.json")
    parser.add_argument("--additive-sha256", type=str, default=None)
    parser.add_argument("--selected-sha256", type=str, default=None)
    parser.add_argument("--observed-sha256", type=str, default=None)
    parser.add_argument("--ohlcv-sha256", type=str, default=None)
    parser.add_argument(
        "--early-close",
        action="append",
        default=[],
        help="Optional UTC early close override as YYYY-MM-DD=HH:MM (repeatable).",
    )
    parser.add_argument("--output-json", type=Path, required=True, help="Output JSON report path")
    parser.add_argument("--output-md", type=Path, default=None, help="Optional Markdown summary output path")
    return parser


def main(argv: Sequence[str] | None = None) -> int:
    args = _build_parser().parse_args(argv)
    report = run_study(
        additive_path=args.additive,
        selected_path=args.selected,
        observed_path=args.observed,
        ohlcv_path=args.ohlcv,
        additive_sha256=args.additive_sha256,
        selected_sha256=args.selected_sha256,
        observed_sha256=args.observed_sha256,
        ohlcv_sha256=args.ohlcv_sha256,
        early_closes_raw=args.early_close,
    )
    write_and_verify_text(args.output_json, json.dumps(report, indent=2) + "\n", expect_json=True)
    if args.output_md is not None:
        write_and_verify_text(args.output_md, render_markdown_summary(report))
    return 0


if __name__ == "__main__":
    sys.exit(main())
