"""Causal Jev selection & qualification counterfactual replay engine.

Pure-stdlib, exact integer-microdollar implementation matching Bayn's v47/v49
qualification, composite ranking, BE30 ratchet, post-stop cooldown, and Q4 2026
equity regulatory fee arithmetic.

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
from collections.abc import Callable, Iterable, Mapping, Sequence
from dataclasses import asdict, dataclass
from datetime import UTC, datetime
from decimal import Decimal, InvalidOperation
from pathlib import Path
from typing import Any

MICROS_PER_DOLLAR = 1_000_000
CENT_MICROS = 10_000
ATOMS_PER_SHARE = 1_000_000_000
BPS_SCALE = 10_000
SCORE_SCALE = 1_000_000

PROTOCOL_V49 = "bayn.jev.protocol.v49"
PROTOCOL_V47 = "bayn.jev.protocol.v47"
LONG_PROPOSAL_SCHEMA = "bayn.entry-proposal.v1"
SHORT_PROPOSAL_SCHEMA = "bayn.equity-short-entry-proposal.v1"
FEE_SCHEDULE_LABEL = "alpaca-brokerage-effective-dated-2026-10-12"

FLATTEN_BEFORE_CLOSE_MINUTES = 5
BE30_TRIGGER_BPS = 30
BE30_BUFFER_BPS = 5
BE30_LIMIT_SLIPPAGE_BPS = 5
DEFAULT_POST_STOP_COOLDOWN_MINUTES = 15
DEFAULT_STRESS_BPS_PER_SIDE = (0, 1, 2, 5)
COMPOSITE_SCORE_MAXIMUM = 4
DEFAULT_CONFIRMATION_FLOOR = Decimal("0.70")
STOP_SUPPORT_STRICT_ABOVE = Decimal("0.50")
NEGATIVE_AT_MOST = Decimal("0.30")
VALID_JUDGMENT_REJECTIONS = frozenset(
    {
        "SETUP_UNSUPPORTED",
        "INVALIDATION_UNSUPPORTED",
        "OBJECTIVE_OBSTRUCTED",
        "JUDGMENT_UNCERTAIN",
    }
)
V49_HIDDEN_GATE_REJECTIONS = frozenset({"INVALIDATION_UNSUPPORTED", "OBJECTIVE_OBSTRUCTED", "JUDGMENT_UNCERTAIN"})
V47_HIDDEN_GATE_REJECTIONS = frozenset({"OBJECTIVE_OBSTRUCTED", "JUDGMENT_UNCERTAIN"})

# Exact Q4 2026 fee schedule constants (src/strategy/execution-model/fees.ts)
SEC_SELL_RATE_MILLI_BPS = 206_000  # 0.206 bps * 1_000_000
TAF_SELL_PER_SHARE_MICROS_STANDARD = 195
TAF_MAX_PER_ORDER_MICROS = 9_790_000
CAT_PER_SHARE_MICROS = 3

DATA_LIMITATIONS = (
    "Five sessions only (Dec 14-18, 2026): strictly in-sample operational diagnostics, no out-of-sample claims.",
    "Dec 14, 2026 is a partial v49 session (afternoon only, 18:28-20:54 UTC); Dec 14 morning is segregated under v47.",
    "Live-hold censorship: no entry decision cuts are recorded while the live Paper account held an open position.",
    "Four v49 rows pass the composite score gate yet carry UNSUPPORTED_OR_UNCERTAIN_JUDGMENTS from unserialized "
    "verified-stop or deterministic target-obstruction checks.",
    "Proposal-level qualification (judgmentSupported/judgmentRejection from evaluateSupportedEntryProposals) is "
    "enforced when present; legacy multi-sibling rows with row rejection=None and missing proposal-level "
    "qualification fail closed on ambiguity.",
    "Post-entry open-through-target exits (TARGET_GAP) fill at bar.open_micros (favorable-gap limit execution, "
    "not capped at resting target) and free the slot on the open; intrabar bars opening strictly inside "
    "(stop, target) retain conservative stop-before-target ordering.",
    "1-minute SIP OHLCV bars cannot resolve sub-minute fill/exit sequencing, queue position, "
    "or live NBBO spread/depth.",
    "Stop-limit gap-through events carry unmarketability risk where realized losses can exceed the stop-limit collar.",
)

SIMULATED_PROXY_WARNING = (
    "Simulated minute-bar arms (including actual_recorded and all challengers) are uncalibrated "
    "research proxies subject to entry-minute timing optimism, live partial-fill/cancellation gaps, "
    "and stop-limit execution slippage. Never mistake simulated proxy P&L for realized or executable earnings."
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


def units_half_ceil_6(value: float | int | str | Decimal) -> int:
    """Scale to 10^6 using half-ceil rounding (towards +inf on exact half ties).

    Matches Effect's ``BigDecimal.round(v, { scale: 6, mode: 'half-ceil' })`` in
    ``services/bayn/src/jev/composite-scoring.ts``.
    """
    dec = Decimal(str(value))
    if not dec.is_finite():
        raise ValueError(f"Non-finite score value: {value!r}")
    scaled = dec * SCORE_SCALE
    floored = math.floor(scaled)
    frac = scaled - floored
    if frac >= Decimal("0.5"):
        return floored + 1
    return floored


def micros_to_usd(micros: int | None, digits: int = 2) -> float | None:
    if micros is None:
        return None
    return round(micros / MICROS_PER_DOLLAR, digits)


def parse_utc_timestamp(ts: str) -> datetime:
    dt = datetime.fromisoformat(ts.replace("Z", "+00:00"))
    if dt.tzinfo is None:
        raise ValueError(f"Timestamp must include timezone: {ts!r}")
    return dt.astimezone(UTC)


def minute_epoch(dt: datetime) -> int:
    return int(dt.timestamp()) // 60


def sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as fh:
        for chunk in iter(lambda: fh.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


# ---------------------------------------------------------------------------
# Protocol arithmetic (v47 / v49 exact parity)
# ---------------------------------------------------------------------------


def has_joint_confirmation(
    setup_noul: float | Decimal,
    stop_noul: float | Decimal,
    floor: Decimal = DEFAULT_CONFIRMATION_FLOOR,
) -> bool:
    """Exact parity with ``hasJointConfirmation`` in ``composite-scoring.ts``."""
    s = Decimal(str(setup_noul))
    st = Decimal(str(stop_noul))
    return s >= floor and st > STOP_SUPPORT_STRICT_ABOVE and (s + st) >= (floor * 2)


def v47_confirmed(
    setup_noul: float | Decimal,
    stop_noul: float | Decimal,
    floor: Decimal = DEFAULT_CONFIRMATION_FLOOR,
) -> bool:
    s = Decimal(str(setup_noul))
    st = Decimal(str(stop_noul))
    return s >= floor and st >= floor


def composite_rank(
    *,
    setup: float | Decimal,
    stop: float | Decimal,
    cleanliness: float | Decimal,
    momentum: float | Decimal,
    path: float | Decimal,
    exhaustion: float | Decimal,
) -> int:
    """Exact numerator parity with ``compositeRank`` in ``composite-scoring.ts``."""
    return (
        COMPOSITE_SCORE_MAXIMUM
        * (units_half_ceil_6(setup) + units_half_ceil_6(stop) + SCORE_SCALE - units_half_ceil_6(exhaustion))
        + units_half_ceil_6(cleanliness)
        + units_half_ceil_6(momentum)
        + units_half_ceil_6(path)
    )


def calculate_session_fees_micros(
    *,
    session_date: str,
    sell_notional_micros: int,
    total_shares_both_sides: int,
    sell_order_shares: Sequence[int] = (),
) -> dict[str, int]:
    """Session-aggregated equity regulatory fees matching ``src/strategy/execution-model/fees.ts``."""
    if sell_notional_micros < 0 or total_shares_both_sides < 0:
        raise ValueError("Fee inputs must be non-negative")
    if session_date < "2026-07-01" or session_date >= "2029-01-01":
        raise ValueError(f"Unsupported equity fee schedule date: {session_date}")
    taf_per_share = 0 if "2026-10-01" <= session_date < "2027-01-01" else TAF_SELL_PER_SHARE_MICROS_STANDARD

    sec_den = BPS_SCALE * MICROS_PER_DOLLAR * MICROS_PER_DOLLAR
    sec_num = sell_notional_micros * SEC_SELL_RATE_MILLI_BPS * MICROS_PER_DOLLAR
    sec_micros = 0 if sec_num == 0 else ceil_div(sec_num, sec_den * CENT_MICROS) * CENT_MICROS

    if taf_per_share == 0:
        taf_micros = 0
    else:
        taf_num = sum(min(sh * taf_per_share, TAF_MAX_PER_ORDER_MICROS) for sh in sell_order_shares)
        taf_micros = 0 if taf_num == 0 else ceil_div(taf_num, CENT_MICROS) * CENT_MICROS

    cat_num = total_shares_both_sides * CAT_PER_SHARE_MICROS
    cat_micros = 0 if cat_num == 0 else ceil_div(cat_num, CENT_MICROS) * CENT_MICROS
    total = sec_micros + taf_micros + cat_micros
    return {
        "commission_micros": 0,
        "sec_micros": sec_micros,
        "taf_micros": taf_micros,
        "cat_micros": cat_micros,
        "total_micros": total,
    }


def stress_cost_micros(turnover_micros: int, stress_bps_per_side: int) -> int:
    """Round-half-up extra friction for ``stress_bps_per_side`` applied to both legs (turnover)."""
    if stress_bps_per_side == 0:
        return 0
    return round_half_up_div(turnover_micros * stress_bps_per_side, BPS_SCALE)


# ---------------------------------------------------------------------------
# Data structures
# ---------------------------------------------------------------------------


@dataclass(frozen=True)
class Bar:
    symbol: str
    minute: int
    open_micros: int
    high_micros: int
    low_micros: int
    close_micros: int
    volume: int

    def __post_init__(self) -> None:
        if isinstance(self.volume, bool) or not isinstance(self.volume, int) or self.volume < 0:
            raise ValueError(f"Malformed OHLCV volume for {self.symbol} at minute {self.minute}: {self.volume!r}")
        if min(self.open_micros, self.high_micros, self.low_micros, self.close_micros) <= 0:
            raise ValueError(f"Malformed OHLCV non-positive price for {self.symbol} at minute {self.minute}")
        if (
            self.low_micros > self.high_micros
            or self.open_micros < self.low_micros
            or self.open_micros > self.high_micros
            or self.close_micros < self.low_micros
            or self.close_micros > self.high_micros
        ):
            raise ValueError(
                f"Malformed OHLCV bounds for {self.symbol} at minute {self.minute}: "
                f"O={self.open_micros} H={self.high_micros} L={self.low_micros} C={self.close_micros}"
            )


@dataclass(frozen=True)
class ProposalScores:
    setup_noul: float
    stop_noul: float
    cleanliness: float
    momentum: float
    path: float
    exhaustion: float
    regime: str
    composite_rank: int
    v49_score_pass: bool
    v47_score_pass: bool


@dataclass(frozen=True)
class Proposal:
    protocol: str
    session: str
    decided: str
    decided_min: int
    entry_min: int
    closes_min: int
    flatten_min: int
    source_end_min: int
    symbol: str
    side: str  # "LONG" | "SHORT"
    setup: str
    schema_version: str
    shares: int
    entry_limit_micros: int
    stop_micros: int
    stop_limit_micros: int
    target_micros: int
    max_hold_minutes: int
    modeled_gain_micros: int
    modeled_loss_micros: int
    target_bps: float
    stop_bps: float
    reward_risk: float
    selected_row: bool
    rejection: str | None
    scores: ProposalScores
    ew_session_return_bps: float | None
    ew_15m_return_bps: float | None
    proposal_id: str = ""
    judgment_supported: bool | None = None
    judgment_rejection: str | None = None

    @property
    def v49_accepted(self) -> bool:
        return self.accepted_for(PROTOCOL_V49)

    @property
    def hidden_gate_rejected(self) -> bool:
        return self.hidden_gate_rejected_for(PROTOCOL_V49)

    def score_pass_for(self, protocol: str) -> bool:
        return self.scores.v49_score_pass if protocol == PROTOCOL_V49 else self.scores.v47_score_pass

    def accepted_for(self, protocol: str) -> bool:
        if self.judgment_supported is not None:
            return self.judgment_supported and self.score_pass_for(protocol)
        return self.rejection is None and self.score_pass_for(protocol)

    def hidden_gate_rejected_for(self, protocol: str) -> bool:
        if self.judgment_supported is not None:
            return (not self.judgment_supported) and self.score_pass_for(protocol)
        return self.rejection is not None and self.score_pass_for(protocol)


@dataclass(frozen=True)
class Cut:
    protocol: str
    session: str
    decided: str
    decided_min: int
    entry_min: int
    closes_min: int
    rows: tuple[dict[str, Any], ...]
    proposals: tuple[Proposal, ...]


@dataclass(frozen=True)
class SimConfig:
    name: str = "primary"
    entry_fill_mode: str = "limit_or_better"  # or "strict_trade_through_at_limit"
    stop_fill_mode: str = "stop_price"  # or "stop_limit_conservative"
    use_be30: bool = True
    post_stop_cooldown_minutes: int = DEFAULT_POST_STOP_COOLDOWN_MINUTES
    stress_bps_per_side: tuple[int, ...] = DEFAULT_STRESS_BPS_PER_SIDE

    def __post_init__(self) -> None:
        if self.entry_fill_mode not in ("limit_or_better", "strict_trade_through_at_limit"):
            raise ValueError(f"Unsupported entry_fill_mode: {self.entry_fill_mode}")
        if self.stop_fill_mode not in ("stop_price", "stop_limit_conservative"):
            raise ValueError(f"Unsupported stop_fill_mode: {self.stop_fill_mode}")
        if self.post_stop_cooldown_minutes < 0:
            raise ValueError("post_stop_cooldown_minutes must be non-negative")


@dataclass(frozen=True)
class TradeResult:
    status: str  # "FILLED" or unfillable/error reason
    proposal: Proposal
    entry_min: int | None = None
    exit_min: int | None = None
    fill_price_micros: int | None = None
    exit_price_micros: int | None = None
    exit_reason: str | None = None
    be30_armed: bool = False
    stop_limit_breached_gap: bool = False
    gross_micros: int | None = None
    turnover_micros: int | None = None
    sell_notional_micros: int | None = None
    reg_fee_approx_micros: int | None = None


@dataclass(frozen=True)
class ObservedTrip:
    symbol: str
    side: str  # "LONG" | "SHORT"
    session: str
    decided: str
    placed: str
    first_fill_at: str
    last_entry_at: str
    first_exit_at: str
    last_exit_at: str
    shares: int
    entry_micros: int
    exit_micros: int
    plan_reward_micros: int
    plan_risk_micros: int

    @property
    def key(self) -> tuple[str, str]:
        return (self.decided, self.symbol)

    @property
    def gross_micros(self) -> int:
        sgn = 1 if self.side == "LONG" else -1
        return sgn * (self.exit_micros - self.entry_micros)

    @property
    def turnover_micros(self) -> int:
        return self.entry_micros + self.exit_micros

    @property
    def sell_notional_micros(self) -> int:
        return self.exit_micros if self.side == "LONG" else self.entry_micros


@dataclass(frozen=True)
class ObservedTape:
    sha256: str
    protocol: str
    trips: tuple[ObservedTrip, ...]
    fees_micros_by_day: Mapping[str, int]


# ---------------------------------------------------------------------------
# Loading & validation
# ---------------------------------------------------------------------------


def load_ohlcv(path: Path, expected_sha256: str | None = None) -> tuple[str, dict[tuple[str, int], Bar], list[str]]:
    digest = sha256_file(path)
    if expected_sha256 is not None and digest != expected_sha256:
        raise ValueError(f"OHLCV SHA-256 mismatch: expected {expected_sha256}, got {digest}")
    raw = json.loads(path.read_text(encoding="utf-8"))
    if not isinstance(raw, list) or not raw:
        raise ValueError("OHLCV JSON must be a non-empty list of bar objects")
    bars: dict[tuple[str, int], Bar] = {}
    symbols_set: set[str] = set()
    for row in raw:
        dt = parse_utc_timestamp(row["at"])
        epoch_sec = int(dt.timestamp())
        if epoch_sec % 60 != 0 or dt.microsecond != 0:
            raise ValueError(f"OHLCV bar not aligned to exact minute: {row['at']}")
        m = epoch_sec // 60
        sym = str(row["symbol"])
        key = (sym, m)
        if key in bars:
            raise ValueError(f"Duplicate OHLCV bar for {sym} at {row['at']}")
        o = decimal_to_micros_exact(row["open"], "open")
        h = decimal_to_micros_exact(row["high"], "high")
        lo = decimal_to_micros_exact(row["low"], "low")
        c = decimal_to_micros_exact(row["close"], "close")
        vol = _require_nonneg_int(row["volume"], f"volume for {sym} at {row['at']}")
        if min(o, h, lo, c) <= 0 or lo > h or o < lo or o > h or c < lo or c > h:
            raise ValueError(f"Malformed OHLCV values for {sym} at {row['at']}")
        bars[key] = Bar(symbol=sym, minute=m, open_micros=o, high_micros=h, low_micros=lo, close_micros=c, volume=vol)
        symbols_set.add(sym)
    return digest, bars, sorted(symbols_set)


def _compute_causal_tape_features(
    bars: Mapping[tuple[str, int], Bar],
    universe: Sequence[str],
    session: str,
    last_completed_min: int,
    decided_min: int,
    entry_min: int,
) -> tuple[float | None, float | None]:
    if not (last_completed_min < decided_min < entry_min):
        raise ValueError(
            f"Causality violation: last_completed_min={last_completed_min}, "
            f"decided_min={decided_min}, entry_min={entry_min}"
        )
    # Regular-hours open for Dec 2026 (EST = UTC-5) is 14:30 UTC
    session_open_dt = parse_utc_timestamp(f"{session}T14:30:00Z")
    open_min = minute_epoch(session_open_dt)
    if last_completed_min < open_min:
        return None, None

    sess_rets: list[float] = []
    ret15_list: list[float] = []
    m15 = last_completed_min - 15
    for sym in universe:
        b_now = bars.get((sym, last_completed_min))
        if b_now is None:
            continue
        b_open = bars.get((sym, open_min))
        if b_open is not None and b_open.open_micros > 0:
            sess_rets.append((b_now.close_micros - b_open.open_micros) / b_open.open_micros * BPS_SCALE)
        if m15 >= open_min:
            b_prev = bars.get((sym, m15))
            if b_prev is not None and b_prev.close_micros > 0:
                ret15_list.append((b_now.close_micros - b_prev.close_micros) / b_prev.close_micros * BPS_SCALE)
    ew_sess = (sum(sess_rets) / len(sess_rets)) if sess_rets else None
    ew_15m = (sum(ret15_list) / len(ret15_list)) if ret15_list else None
    return ew_sess, ew_15m


def _parse_proposal_scores(answers: Mapping[str, Any], setup: str) -> ProposalScores:
    prefix = f"equity_{setup.lower()}"
    s = float(answers[f"{prefix}_confirmed"]["noul"])
    st = float(answers[f"{prefix}_stop_invalidates"]["noul"])
    cl = float(answers[f"{prefix}_setup_cleanliness"]["score"])
    mo = float(answers[f"{prefix}_momentum_conviction"]["score"])
    pa = float(answers[f"{prefix}_path_clarity"]["score"])
    regime_ans = answers["intraday_regime"]
    ex = float(regime_ans["probabilities"]["exhaustion_reversal"])
    regime = str(regime_ans["choice"])
    cr = composite_rank(setup=s, stop=st, cleanliness=cl, momentum=mo, path=pa, exhaustion=ex)
    return ProposalScores(
        setup_noul=s,
        stop_noul=st,
        cleanliness=cl,
        momentum=mo,
        path=pa,
        exhaustion=ex,
        regime=regime,
        composite_rank=cr,
        v49_score_pass=has_joint_confirmation(s, st),
        v47_score_pass=v47_confirmed(s, st),
    )


def _expected_score_rejection_reason(scores: ProposalScores) -> str:
    """Exact score-gate rejection reason matching ``evaluateSupportedEntryProposals``."""
    setup = Decimal(str(scores.setup_noul))
    stop = Decimal(str(scores.stop_noul))
    if setup <= NEGATIVE_AT_MOST:
        return "SETUP_UNSUPPORTED"
    if stop <= NEGATIVE_AT_MOST:
        return "INVALIDATION_UNSUPPORTED"
    return "JUDGMENT_UNCERTAIN"


def _build_proposal(
    row: Mapping[str, Any],
    p: Mapping[str, Any],
    bars: Mapping[tuple[str, int], Bar],
    universe: Sequence[str],
    tape_cache: dict[tuple[str, int, int, int], tuple[float | None, float | None]],
) -> Proposal:
    schema_version = str(p["schemaVersion"])
    sym = str(row["symbol"])
    if str(p["symbol"]) != sym:
        raise ValueError(f"Proposal symbol {p['symbol']} mismatches row symbol {sym}")
    funding = p["funding"]
    qty_atoms = int(funding["maximumQuantityAtoms"])
    if qty_atoms <= 0 or qty_atoms % ATOMS_PER_SHARE != 0:
        raise ValueError(f"Expected positive whole equity shares, got {qty_atoms} atoms")
    shares = qty_atoms // ATOMS_PER_SHARE

    stop_micros = int(p["stopPriceMicros"])
    stop_limit_micros = int(p["stopLimitPriceMicros"])
    target_micros = int(p["profitLimitPriceMicros"])

    if schema_version == LONG_PROPOSAL_SCHEMA:
        side = "LONG"
        entry_micros = int(p["maximumEntryPriceMicros"])
        if not (stop_limit_micros <= stop_micros < entry_micros < target_micros):
            raise ValueError(f"Invalid LONG price ordering on {sym} at {row['decided']}")
        acq = int(funding["acquisitionCostMicros"])
        modeled_gain = int(funding["estimatedTargetNetMicros"]) - acq
        modeled_loss = acq - int(funding["estimatedStopNetMicros"])
        target_bps = (target_micros - entry_micros) / entry_micros * BPS_SCALE
        stop_bps = (entry_micros - stop_micros) / entry_micros * BPS_SCALE
    elif schema_version == SHORT_PROPOSAL_SCHEMA:
        side = "SHORT"
        entry_micros = int(p["minimumEntryPriceMicros"])
        if not (target_micros < entry_micros < stop_micros <= stop_limit_micros):
            raise ValueError(f"Invalid SHORT price ordering on {sym} at {row['decided']}")
        modeled_gain = int(funding["estimatedTargetPnlMicros"])
        modeled_loss = -int(funding["estimatedStopPnlMicros"])
        target_bps = (entry_micros - target_micros) / entry_micros * BPS_SCALE
        stop_bps = (stop_micros - entry_micros) / entry_micros * BPS_SCALE
    else:
        raise ValueError(f"Unsupported proposal schema: {schema_version}")

    if modeled_gain <= 0 or modeled_loss <= 0:
        raise ValueError(f"Non-positive modeled gain/loss on {sym} at {row['decided']}")

    dec_dt = parse_utc_timestamp(str(row["decided"]))
    closes_dt = parse_utc_timestamp(str(row["closes"]))
    src_end_dt = parse_utc_timestamp(str(p["sourceEndAt"]))
    dec_min = minute_epoch(dec_dt)
    # Never trade inside the partial decision candle.
    entry_min = dec_min + 1
    closes_min = minute_epoch(closes_dt)
    flatten_min = closes_min - FLATTEN_BEFORE_CLOSE_MINUTES
    src_end_min = minute_epoch(src_end_dt)
    last_completed_min = src_end_min - 1
    if last_completed_min >= dec_min:
        # Fallback to strictly prior bar before the decision candle if sourceEndAt aligns to dec_min+1
        last_completed_min = dec_min - 1

    cache_key = (str(row["session"]), last_completed_min, dec_min, entry_min)
    if cache_key not in tape_cache:
        tape_cache[cache_key] = _compute_causal_tape_features(
            bars, universe, str(row["session"]), last_completed_min, dec_min, entry_min
        )
    ew_sess, ew_15m = tape_cache[cache_key]

    setup = str(p["source"]["setup"])
    answers = row["answers"]
    if not isinstance(answers, Mapping):
        raise ValueError(f"Proposal present without Jev answers on {sym} at {row['decided']}")
    scores = _parse_proposal_scores(answers, setup)

    raw_pid = p.get("proposalId")
    if raw_pid is None:
        proposal_id = ""
    else:
        proposal_id = str(raw_pid)
        if len(proposal_id) != 64 or any(ch not in "0123456789abcdef" for ch in proposal_id):
            raise ValueError(f"Invalid proposalId on {sym} at {row['decided']}: {proposal_id!r}")

    proto = str(row["protocol"])
    has_js = "judgmentSupported" in p
    has_jr = "judgmentRejection" in p
    if has_js != has_jr:
        raise ValueError(f"Partial proposal qualification fields on {sym} at {row['decided']}")
    js: bool | None = None
    jr: str | None = None
    if has_js:
        raw_js = p["judgmentSupported"]
        raw_jr = p["judgmentRejection"]
        if not isinstance(raw_js, bool):
            raise ValueError(f"Expected boolean judgmentSupported on {sym} at {row['decided']}, got {raw_js!r}")
        js = raw_js
        score_pass = scores.v49_score_pass if proto == PROTOCOL_V49 else scores.v47_score_pass
        if js:
            if raw_jr is not None:
                raise ValueError(
                    f"Supported proposal has non-null judgmentRejection={raw_jr!r} on {sym} at {row['decided']}"
                )
            if not score_pass:
                raise ValueError(
                    f"Proposal judgmentSupported=True disagrees with failing {proto} score gate "
                    f"on {sym} at {row['decided']}"
                )
            jr = None
        else:
            if not isinstance(raw_jr, str) or raw_jr not in VALID_JUDGMENT_REJECTIONS:
                raise ValueError(
                    f"Unsupported proposal has invalid judgmentRejection={raw_jr!r} on {sym} at {row['decided']}"
                )
            jr = raw_jr
            if not score_pass:
                expected_jr = _expected_score_rejection_reason(scores)
                if jr != expected_jr:
                    raise ValueError(
                        f"Proposal judgmentRejection={jr!r} disagrees with score gate reason {expected_jr!r} "
                        f"on {sym} at {row['decided']}"
                    )
            else:
                allowed_hidden = V49_HIDDEN_GATE_REJECTIONS if proto == PROTOCOL_V49 else V47_HIDDEN_GATE_REJECTIONS
                if jr not in allowed_hidden:
                    raise ValueError(
                        f"Score-passing unsupported proposal has invalid hidden-gate reason {jr!r} "
                        f"for {proto} on {sym} at {row['decided']}"
                    )

    return Proposal(
        protocol=proto,
        session=str(row["session"]),
        decided=str(row["decided"]),
        decided_min=dec_min,
        entry_min=entry_min,
        closes_min=closes_min,
        flatten_min=flatten_min,
        source_end_min=src_end_min,
        symbol=sym,
        side=side,
        setup=setup,
        schema_version=schema_version,
        shares=shares,
        entry_limit_micros=entry_micros,
        stop_micros=stop_micros,
        stop_limit_micros=stop_limit_micros,
        target_micros=target_micros,
        max_hold_minutes=int(p["maximumHoldingMinutes"]),
        modeled_gain_micros=modeled_gain,
        modeled_loss_micros=modeled_loss,
        target_bps=target_bps,
        stop_bps=stop_bps,
        reward_risk=modeled_gain / modeled_loss,
        selected_row=bool(row["selected"]),
        rejection=None if row["rejection"] is None else str(row["rejection"]),
        scores=scores,
        ew_session_return_bps=ew_sess,
        ew_15m_return_bps=ew_15m,
        proposal_id=proposal_id,
        judgment_supported=js,
        judgment_rejection=jr,
    )


def load_decisions(
    path: Path,
    bars: Mapping[tuple[str, int], Bar],
    universe: Sequence[str],
    expected_sha256: str | None = None,
) -> tuple[str, dict[str, list[Cut]]]:
    digest = sha256_file(path)
    if expected_sha256 is not None and digest != expected_sha256:
        raise ValueError(f"Decisions SHA-256 mismatch: expected {expected_sha256}, got {digest}")

    grouped: dict[tuple[str, str, str], list[dict[str, Any]]] = collections.defaultdict(list)
    with path.open("r", encoding="utf-8") as fh:
        for line in fh:
            line = line.strip()
            if not line:
                continue
            row = json.loads(line)
            grouped[(str(row["protocol"]), str(row["session"]), str(row["decided"]))].append(row)

    tape_cache: dict[tuple[str, int, int, int], tuple[float | None, float | None]] = {}
    by_protocol: dict[str, list[Cut]] = collections.defaultdict(list)
    saw_qualified = False
    saw_unqualified = False
    for (proto, sess, decided), crows in sorted(grouped.items()):
        syms = [str(r["symbol"]) for r in crows]
        if len(syms) != len(set(syms)):
            raise ValueError(f"Duplicate symbol in cut {proto} {sess} {decided}")
        if len(syms) != 10:
            raise ValueError(f"Expected 10 symbols per cut, got {len(syms)} in {proto} {sess} {decided}")
        if sum(1 for r in crows if r["selected"]) > 1:
            raise ValueError(f"Multiple selected symbols in cut {proto} {sess} {decided}")
        dec_dt = parse_utc_timestamp(decided)
        dec_min = minute_epoch(dec_dt)
        closes_min = minute_epoch(parse_utc_timestamp(str(crows[0]["closes"])))
        props: list[Proposal] = []
        seen_cut_pids: set[str] = set()
        for r in crows:
            if r["visualStatus"] == "READY" and r["proposals"]:
                row_props = [_build_proposal(r, p, bars, universe, tape_cache) for p in r["proposals"]]
                for prop in row_props:
                    if prop.proposal_id:
                        if prop.proposal_id in seen_cut_pids:
                            raise ValueError(f"Duplicate proposalId {prop.proposal_id} in cut {proto} {sess} {decided}")
                        seen_cut_pids.add(prop.proposal_id)
                n_qual = sum(1 for prop in row_props if prop.judgment_supported is not None)
                if 0 < n_qual < len(row_props):
                    raise ValueError(f"Mixed proposal-level qualification within row on {r['symbol']} at {decided}")
                if n_qual == len(row_props):
                    saw_qualified = True
                    any_supported = any(prop.judgment_supported for prop in row_props)
                    if any_supported:
                        if r["rejection"] is not None:
                            raise ValueError(
                                f"Row rejection={r['rejection']!r} disagrees with supported proposal "
                                f"on {r['symbol']} at {decided}"
                            )
                    else:
                        if r["rejection"] != "UNSUPPORTED_OR_UNCERTAIN_JUDGMENTS":
                            raise ValueError(
                                f"All proposals unsupported on {r['symbol']} at {decided}, expected row rejection "
                                f"'UNSUPPORTED_OR_UNCERTAIN_JUDGMENTS', got {r['rejection']!r}"
                            )
                        if r["selected"]:
                            raise ValueError(
                                f"Row selected=True disagrees with zero supported proposals "
                                f"on {r['symbol']} at {decided}"
                            )
                else:
                    saw_unqualified = True
                    score_passing = [prop for prop in row_props if prop.score_pass_for(proto)]
                    if r["rejection"] is None:
                        if len(score_passing) == 0:
                            raise ValueError(
                                f"Row rejection=None disagrees with 0 score-passing proposals "
                                f"on {r['symbol']} at {decided}"
                            )
                        if len(score_passing) > 1:
                            raise ValueError(
                                f"Ambiguous sibling proposal qualification on {r['symbol']} at {decided}: "
                                f"{len(score_passing)} score-passing proposals with row rejection=None and "
                                "missing proposal-level judgmentSupported"
                            )
                    elif r["selected"]:
                        raise ValueError(
                            f"Row selected=True disagrees with row rejection={r['rejection']!r} "
                            f"on {r['symbol']} at {decided}"
                        )
                props.extend(row_props)
            elif r["selected"]:
                raise ValueError(f"Row selected=True without READY proposals on {r['symbol']} at {decided}")
        by_protocol[proto].append(
            Cut(
                protocol=proto,
                session=sess,
                decided=decided,
                decided_min=dec_min,
                entry_min=dec_min + 1,
                closes_min=closes_min,
                rows=tuple(crows),
                proposals=tuple(props),
            )
        )
    if saw_qualified and saw_unqualified:
        raise ValueError("Mixed proposal-level qualification coverage across decisions input")
    return digest, dict(by_protocol)


# ---------------------------------------------------------------------------
# Ranking & exact protocol selection reproduction
# ---------------------------------------------------------------------------


def tie_break_key(p: Proposal, primary_desc: float | int) -> tuple[Any, ...]:
    """Exact tie-break matching ``compareSupportedEntryCandidates`` in ``src/jev/decision.ts``."""
    structural_support = min(p.scores.setup_noul, p.scores.stop_noul)
    final_tie = p.proposal_id if p.proposal_id else p.setup
    return (-primary_desc, -structural_support, p.modeled_loss_micros, p.symbol, final_tie)


def ev_proxy_score(p: Proposal) -> float:
    prob = (p.scores.setup_noul + p.scores.stop_noul) / 2.0
    return prob * p.modeled_gain_micros - (1.0 - prob) * p.modeled_loss_micros


def reproduce_selection(cuts: Sequence[Cut], protocol: str) -> dict[str, Any]:
    matched = 0
    mismatches: list[dict[str, Any]] = []
    hidden_gate_rows: list[dict[str, Any]] = []
    multi_symbol_accepted_cuts = 0

    for cut in cuts:
        actual = [str(r["symbol"]) for r in cut.rows if r["selected"]]
        accepted = [p for p in cut.proposals if p.accepted_for(protocol)]
        for p in cut.proposals:
            if p.hidden_gate_rejected_for(protocol):
                hidden_gate_rows.append(
                    {
                        "session": p.session,
                        "decided": p.decided,
                        "symbol": p.symbol,
                        "side": p.side,
                        "setup": p.setup,
                        "proposal_id": p.proposal_id,
                        "setup_noul": p.scores.setup_noul,
                        "stop_noul": p.scores.stop_noul,
                        "rejection": p.rejection,
                        "judgment_rejection": p.judgment_rejection,
                    }
                )
        distinct_syms = {p.symbol for p in accepted}
        if len(distinct_syms) >= 2:
            multi_symbol_accepted_cuts += 1
        if accepted:
            best = min(accepted, key=lambda p: tie_break_key(p, p.scores.composite_rank))
            predicted = [best.symbol]
        else:
            predicted = []
        if predicted == actual:
            matched += 1
        else:
            mismatches.append(
                {
                    "session": cut.session,
                    "decided": cut.decided,
                    "actual": actual,
                    "predicted": predicted,
                }
            )
    return {
        "protocol": protocol,
        "total_cuts": len(cuts),
        "matched_cuts": matched,
        "mismatch_count": len(mismatches),
        "mismatches": mismatches,
        "multi_symbol_accepted_cuts": multi_symbol_accepted_cuts,
        "hidden_gate_rejected_count": len(hidden_gate_rows),
        "hidden_gate_rejected_rows": hidden_gate_rows,
    }


# ---------------------------------------------------------------------------
# Causal conservative fill & exit simulator (exact integer micros)
# ---------------------------------------------------------------------------


def _be30_update(fill_micros: int, side: str, cur_stop: int, cur_stop_limit: int) -> tuple[int, int, bool]:
    """Compute BE30 tightened stop/stop-limit matching ``src/execution/be30.ts``."""
    cost_buffer = ceil_div(fill_micros * BE30_BUFFER_BPS, BPS_SCALE)
    if side == "LONG":
        new_stop = ceil_to_cent(fill_micros + cost_buffer)
        if new_stop > cur_stop:
            new_stop_limit = floor_to_cent((new_stop * (BPS_SCALE - BE30_LIMIT_SLIPPAGE_BPS)) // BPS_SCALE)
            return new_stop, min(new_stop_limit, new_stop), True
    else:
        new_stop = floor_to_cent(fill_micros - cost_buffer)
        if new_stop < cur_stop:
            new_stop_limit = ceil_to_cent(ceil_div(new_stop * (BPS_SCALE + BE30_LIMIT_SLIPPAGE_BPS), BPS_SCALE))
            return new_stop, max(new_stop_limit, new_stop), True
    return cur_stop, cur_stop_limit, False


def _stop_exit_price(bar: Bar, side: str, cur_stop: int, cur_stop_limit: int, mode: str) -> int:
    if mode == "stop_price":
        return cur_stop
    # stop_limit_conservative: fill at worse price inside [stop_limit, stop] (LONG) / [stop, stop_limit] (SHORT)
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
    """Simulate a single proposal conservatively with integer microdollars."""
    m_entry = proposal.entry_min
    m_flatten = proposal.flatten_min
    if m_entry >= m_flatten:
        return TradeResult(status="PAST_CUTOFF", proposal=proposal)
    entry_bar = bars.get((proposal.symbol, m_entry))
    if entry_bar is None:
        return TradeResult(status="MISSING_ENTRY_BAR", proposal=proposal)
    if entry_bar.volume <= 0 or entry_bar.volume < proposal.shares:
        return TradeResult(status="INSUFFICIENT_VOLUME", proposal=proposal)

    limit = proposal.entry_limit_micros
    if proposal.side == "LONG":
        if cfg.entry_fill_mode == "strict_trade_through_at_limit":
            if entry_bar.low_micros >= limit:
                return TradeResult(status="UNFILLABLE", proposal=proposal)
            fill_px = limit
        else:
            if entry_bar.low_micros > limit:
                return TradeResult(status="UNFILLABLE", proposal=proposal)
            fill_px = min(entry_bar.open_micros, limit)
    else:
        if cfg.entry_fill_mode == "strict_trade_through_at_limit":
            if entry_bar.high_micros <= limit:
                return TradeResult(status="UNFILLABLE", proposal=proposal)
            fill_px = limit
        else:
            if entry_bar.high_micros < limit:
                return TradeResult(status="UNFILLABLE", proposal=proposal)
            fill_px = max(entry_bar.open_micros, limit)

    cur_stop = proposal.stop_micros
    cur_stop_limit = proposal.stop_limit_micros
    be30_armed = False
    gap_through_limit = False
    m_max_exit = min(m_entry + proposal.max_hold_minutes, m_flatten)

    exit_px: int | None = None
    exit_min: int | None = None
    exit_reason: str | None = None

    for m in range(m_entry, m_max_exit + 1):
        bar = bars.get((proposal.symbol, m))
        if bar is None:
            return TradeResult(status="UNPRICED_MISSING_BAR", proposal=proposal)
        is_entry_bar = m == m_entry
        if not is_entry_bar and bar.volume <= 0:
            return TradeResult(status="UNPRICED_ZERO_VOLUME_BAR", proposal=proposal)

        if m == m_max_exit:
            exit_px = bar.open_micros
            exit_min = m
            exit_reason = "FLATTEN_CLOSE" if m_max_exit == m_flatten else "MAX_HOLD"
            break

        if proposal.side == "LONG":
            # 1. Open gap through stop (active on entry bar too — never assign an impossible stop fill above open)
            if bar.open_micros <= cur_stop:
                exit_px = min(bar.open_micros, cur_stop)
                gap_through_limit = bar.open_micros < cur_stop_limit
                exit_min = m
                exit_reason = "BE30_STOP_GAP" if be30_armed else "STOP_GAP"
                break
            # 2. Post-entry open already at/above resting target precedes any later intrabar stop touch.
            # Favorable-gap limit execution fills at bar.open_micros (not capped at resting target)
            # and frees the slot on the open (exit_min).
            if not is_entry_bar and bar.open_micros >= proposal.target_micros:
                exit_px = bar.open_micros
                exit_min = m
                exit_reason = "TARGET_GAP"
                break
            # 3. Intrabar stop BEFORE target (conservative ambiguous fill; also active on entry bar)
            if bar.low_micros <= cur_stop:
                exit_px = _stop_exit_price(bar, "LONG", cur_stop, cur_stop_limit, cfg.stop_fill_mode)
                exit_min = m
                exit_reason = "BE30_STOP" if be30_armed else "STOP"
                break
            # 4. Target NEVER credited on entry bar
            if not is_entry_bar and bar.high_micros >= proposal.target_micros:
                exit_px = proposal.target_micros
                exit_min = m
                exit_reason = "TARGET"
                break
            # 5. Causal BE30 ratchet arms ONLY after a completed full post-fill bar
            if cfg.use_be30 and not is_entry_bar and not be30_armed:
                trigger = ceil_div(fill_px * (BPS_SCALE + BE30_TRIGGER_BPS), BPS_SCALE)
                if bar.high_micros >= trigger:
                    cur_stop, cur_stop_limit, armed = _be30_update(fill_px, "LONG", cur_stop, cur_stop_limit)
                    be30_armed = be30_armed or armed
        else:
            if bar.open_micros >= cur_stop:
                exit_px = max(bar.open_micros, cur_stop)
                gap_through_limit = bar.open_micros > cur_stop_limit
                exit_min = m
                exit_reason = "BE30_STOP_GAP" if be30_armed else "STOP_GAP"
                break
            # Favorable-gap limit execution fills at bar.open_micros (not capped at resting target)
            # and frees the slot on the open (exit_min).
            if not is_entry_bar and bar.open_micros <= proposal.target_micros:
                exit_px = bar.open_micros
                exit_min = m
                exit_reason = "TARGET_GAP"
                break
            if bar.high_micros >= cur_stop:
                exit_px = _stop_exit_price(bar, "SHORT", cur_stop, cur_stop_limit, cfg.stop_fill_mode)
                exit_min = m
                exit_reason = "BE30_STOP" if be30_armed else "STOP"
                break
            if not is_entry_bar and bar.low_micros <= proposal.target_micros:
                exit_px = proposal.target_micros
                exit_min = m
                exit_reason = "TARGET"
                break
            if cfg.use_be30 and not is_entry_bar and not be30_armed:
                trigger = (fill_px * (BPS_SCALE - BE30_TRIGGER_BPS)) // BPS_SCALE
                if bar.low_micros <= trigger:
                    cur_stop, cur_stop_limit, armed = _be30_update(fill_px, "SHORT", cur_stop, cur_stop_limit)
                    be30_armed = be30_armed or armed

    assert exit_px is not None and exit_min is not None and exit_reason is not None
    sgn = 1 if proposal.side == "LONG" else -1
    gross = sgn * (exit_px - fill_px) * proposal.shares
    turnover = (fill_px + exit_px) * proposal.shares
    sell_notional = (exit_px if proposal.side == "LONG" else fill_px) * proposal.shares
    approx_fees = calculate_session_fees_micros(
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
        fill_price_micros=fill_px,
        exit_price_micros=exit_px,
        exit_reason=exit_reason,
        be30_armed=be30_armed,
        stop_limit_breached_gap=gap_through_limit,
        gross_micros=gross,
        turnover_micros=turnover,
        sell_notional_micros=sell_notional,
        reg_fee_approx_micros=approx_fees,
    )


# ---------------------------------------------------------------------------
# Policy replay, session aggregation, bootstrap & LOSO
# ---------------------------------------------------------------------------


@dataclass(frozen=True)
class PolicySpec:
    name: str
    description: str
    predicate: Callable[[Proposal], bool]
    rank_key: Callable[[Proposal], tuple[Any, ...]]


def _tape_aligned(p: Proposal) -> bool:
    if p.ew_session_return_bps is None:
        return False
    return (p.side == "LONG" and p.ew_session_return_bps >= 0.0) or (
        p.side == "SHORT" and p.ew_session_return_bps < 0.0
    )


def _relaxed_jev_65_long(p: Proposal) -> bool:
    if p.side != "LONG":
        return False
    setup = Decimal(str(p.scores.setup_noul))
    stop = Decimal(str(p.scores.stop_noul))
    return setup >= Decimal("0.65") and stop > STOP_SUPPORT_STRICT_ABOVE and (setup + stop) >= Decimal("1.30")


def build_policies(protocol: str) -> list[PolicySpec]:
    def accepted_pred(p: Proposal) -> bool:
        return p.accepted_for(protocol)

    def score_pred(p: Proposal) -> bool:
        return p.score_pass_for(protocol)

    def cr_key(p: Proposal) -> tuple[Any, ...]:
        return tie_break_key(p, p.scores.composite_rank)

    def gain_key(p: Proposal) -> tuple[Any, ...]:
        return tie_break_key(p, p.modeled_gain_micros)

    def rr_key(p: Proposal) -> tuple[Any, ...]:
        return tie_break_key(p, p.reward_risk)

    def ev_key(p: Proposal) -> tuple[Any, ...]:
        return tie_break_key(p, ev_proxy_score(p))

    def worst_cr_key(p: Proposal) -> tuple[Any, ...]:
        return (p.scores.composite_rank, p.symbol, p.proposal_id if p.proposal_id else p.setup)

    def actual_recorded_pred(p: Proposal) -> bool:
        return p.selected_row and accepted_pred(p)

    def accepted_long_pred(p: Proposal) -> bool:
        return accepted_pred(p) and p.side == "LONG"

    def accepted_rr_050_pred(p: Proposal) -> bool:
        return accepted_pred(p) and p.reward_risk >= 0.50

    def accepted_long_rr_050_pred(p: Proposal) -> bool:
        return accepted_pred(p) and p.side == "LONG" and p.reward_risk >= 0.50

    def accepted_long_tgt_10bp_pred(p: Proposal) -> bool:
        return accepted_pred(p) and p.side == "LONG" and p.target_bps >= 10.0

    def accepted_support_recovery_pred(p: Proposal) -> bool:
        return accepted_pred(p) and p.setup == "SUPPORT_RECOVERY"

    def accepted_tape_aligned_pred(p: Proposal) -> bool:
        return accepted_pred(p) and _tape_aligned(p)

    def all_funded_pred(_p: Proposal) -> bool:
        return True

    def all_funded_long_pred(p: Proposal) -> bool:
        return p.side == "LONG"

    def all_funded_long_rr_100_pred(p: Proposal) -> bool:
        return p.side == "LONG" and p.reward_risk >= 1.00

    def all_funded_tape_rr_050_pred(p: Proposal) -> bool:
        return _tape_aligned(p) and p.reward_risk >= 0.50

    return [
        PolicySpec(
            "actual_recorded",
            "Recorded selected==True winning qualified proposal",
            actual_recorded_pred,
            cr_key,
        ),
        PolicySpec(
            "accepted_reproduced",
            "Reproduced rejection==None & score gate + composite_rank",
            accepted_pred,
            cr_key,
        ),
        PolicySpec("accepted_rank_gain_usd", "Accepted pool ranked by modeled gain USD", accepted_pred, gain_key),
        PolicySpec("accepted_rank_rr", "Accepted pool ranked by modeled reward/risk ratio", accepted_pred, rr_key),
        PolicySpec("accepted_rank_ev_proxy", "Accepted pool ranked by mean-support EV proxy", accepted_pred, ev_key),
        PolicySpec(
            "accepted_rank_worst",
            "Accepted pool lowest composite_rank (multi-symbol lower bound)",
            accepted_pred,
            worst_cr_key,
        ),
        PolicySpec("accepted_long_only", "Accepted pool, LONG proposals only", accepted_long_pred, cr_key),
        PolicySpec("accepted_rr_ge_050", "Accepted pool, R:R >= 0.50 (v51 floor50)", accepted_rr_050_pred, cr_key),
        PolicySpec("accepted_long_rr_ge_050", "Accepted pool, LONG & R:R >= 0.50", accepted_long_rr_050_pred, cr_key),
        PolicySpec(
            "accepted_long_tgt_ge_10bp",
            "Accepted pool, LONG & target >= 10 bps",
            accepted_long_tgt_10bp_pred,
            cr_key,
        ),
        PolicySpec(
            "accepted_support_recovery_only",
            "Accepted pool, SUPPORT_RECOVERY only",
            accepted_support_recovery_pred,
            cr_key,
        ),
        PolicySpec(
            "accepted_tape_aligned",
            "Accepted pool, causal EW session return aligned",
            accepted_tape_aligned_pred,
            cr_key,
        ),
        PolicySpec("score_gate_only", "Score gate without hidden obstruction/stop verification", score_pred, cr_key),
        PolicySpec(
            "all_funded_composite_rank",
            "All funded proposals (no Jev gate), composite_rank",
            all_funded_pred,
            cr_key,
        ),
        PolicySpec(
            "all_funded_long_composite_rank",
            "All funded LONG proposals (no Jev gate), composite_rank",
            all_funded_long_pred,
            cr_key,
        ),
        PolicySpec(
            "all_funded_long_rr_ge_100",
            "All funded LONG proposals with R:R >= 1.00",
            all_funded_long_rr_100_pred,
            cr_key,
        ),
        PolicySpec(
            "all_funded_tape_aligned_rr_ge_050",
            "All funded, causal tape aligned & R:R >= 0.50",
            all_funded_tape_rr_050_pred,
            cr_key,
        ),
        PolicySpec(
            "relaxed_jev_65_long",
            "Relaxed gate (setup>=0.65, stop>0.50, mean>=0.65), LONG only",
            _relaxed_jev_65_long,
            cr_key,
        ),
    ]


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


def _breakeven_bps(net0_micros: int, turnover_micros: int) -> float | None:
    if turnover_micros <= 0:
        return None
    return round((net0_micros * BPS_SCALE) / turnover_micros, 3)


INCOMPLETE_PRICING_STATUSES = frozenset({"UNPRICED_MISSING_BAR", "MISSING_ENTRY_BAR", "UNPRICED_ZERO_VOLUME_BAR"})
UNKNOWN_SLOT_STATUS = "UNKNOWN_SLOT_AFTER_INCOMPLETE_PRICING"
OPEN_EXIT_REASONS = frozenset({"MAX_HOLD", "FLATTEN_CLOSE", "STOP_GAP", "BE30_STOP_GAP", "TARGET_GAP"})


def _slot_free_decided_min(exit_min: int, exit_reason: str) -> int:
    """Earliest cut.decided_min at which a capital slot exit is causally known.

    Open-boundary exits (MAX_HOLD, FLATTEN_CLOSE, STOP_GAP, BE30_STOP_GAP, TARGET_GAP)
    occur at ``exit_min:00`` so a cut decided inside ``exit_min`` (e.g., ``exit_min:05``)
    knows the slot is free. Intrabar exits (STOP, BE30_STOP, TARGET) have unknown
    sub-minute timing and only become causally known once bar ``exit_min`` completes
    (``exit_min + 1``).
    """
    return exit_min if exit_reason in OPEN_EXIT_REASONS else exit_min + 1


def replay_policy(
    cuts: Sequence[Cut],
    sessions: Sequence[str],
    policy: PolicySpec,
    bars: Mapping[tuple[str, int], Bar],
    cfg: SimConfig,
) -> dict[str, Any]:
    """Chronological 1-slot replay across all sessions (preserving zero-trade sessions)."""
    cuts_by_session: dict[str, list[Cut]] = {s: [] for s in sessions}
    for cut in cuts:
        cuts_by_session[cut.session].append(cut)

    stop_reasons = {"STOP", "STOP_GAP", "BE30_STOP", "BE30_STOP_GAP"}
    per_session: list[dict[str, Any]] = []
    all_trades: list[TradeResult] = []
    unpriced_exits = 0
    total_slot_occupied = 0
    total_unknown_slot = 0
    total_cooldown_blocked = 0
    total_unfillable: collections.Counter[str] = collections.Counter()
    total_incomplete: collections.Counter[str] = collections.Counter()
    exit_reasons: collections.Counter[str] = collections.Counter()

    for sess in sessions:
        slot_free_decided_min = -1
        slot_state_unknown = False
        cooldown_until: dict[tuple[str, str], int] = {}
        trades: list[TradeResult] = []
        sess_slot_occupied = 0
        sess_unknown_slot = 0
        sess_cooldown_blocked = 0
        sess_unfill: collections.Counter[str] = collections.Counter()
        sess_incomplete: collections.Counter[str] = collections.Counter()
        sess_unpriced = 0

        for cut in sorted(cuts_by_session[sess], key=lambda c: (c.decided_min, c.decided)):
            if slot_state_unknown:
                if any(policy.predicate(p) for p in cut.proposals):
                    sess_unknown_slot += 1
                continue
            if cut.decided_min < slot_free_decided_min:
                if any(policy.predicate(p) for p in cut.proposals):
                    sess_slot_occupied += 1
                continue
            eligible: list[Proposal] = []
            blocked_by_cd = False
            for p in cut.proposals:
                if not policy.predicate(p):
                    continue
                if cfg.post_stop_cooldown_minutes > 0 and cooldown_until.get((p.symbol, p.side), -1) > cut.decided_min:
                    blocked_by_cd = True
                    continue
                eligible.append(p)
            if not eligible:
                if blocked_by_cd:
                    sess_cooldown_blocked += 1
                continue
            chosen = min(eligible, key=policy.rank_key)
            res = simulate_proposal(chosen, bars, cfg)
            if res.status == "FILLED":
                trades.append(res)
                all_trades.append(res)
                assert res.exit_min is not None and res.exit_reason is not None
                slot_free_decided_min = _slot_free_decided_min(res.exit_min, res.exit_reason)
                exit_reasons[res.exit_reason] += 1
                if cfg.post_stop_cooldown_minutes > 0 and res.exit_reason in stop_reasons:
                    cd_start = _slot_free_decided_min(res.exit_min, res.exit_reason)
                    cooldown_until[(chosen.symbol, chosen.side)] = cd_start + cfg.post_stop_cooldown_minutes
            elif res.status in INCOMPLETE_PRICING_STATUSES:
                slot_state_unknown = True
                sess_unpriced += 1
                unpriced_exits += 1
                sess_incomplete[res.status] += 1
            else:
                sess_unfill[res.status] += 1

        total_slot_occupied += sess_slot_occupied
        total_unknown_slot += sess_unknown_slot
        total_cooldown_blocked += sess_cooldown_blocked
        total_unfillable.update(sess_unfill)
        total_incomplete.update(sess_incomplete)

        gross = sum(t.gross_micros for t in trades if t.gross_micros is not None)
        turnover = sum(t.turnover_micros for t in trades if t.turnover_micros is not None)
        sell_notional = sum(t.sell_notional_micros for t in trades if t.sell_notional_micros is not None)
        sell_shares = [t.proposal.shares for t in trades]
        fees = calculate_session_fees_micros(
            session_date=sess,
            sell_notional_micros=sell_notional,
            total_shares_both_sides=2 * sum(sell_shares),
            sell_order_shares=sell_shares,
        )
        complete = sess_unpriced == 0
        net_by_bps = {
            str(bps): (gross - fees["total_micros"] - stress_cost_micros(turnover, bps)) if complete else None
            for bps in cfg.stress_bps_per_side
        }
        per_session.append(
            {
                "session": sess,
                "trades_filled": len(trades),
                "wins": sum(1 for t in trades if (t.gross_micros or 0) > 0),
                "losses": sum(1 for t in trades if (t.gross_micros or 0) < 0),
                "unfillable_counts": dict(sess_unfill),
                "incomplete_pricing_counts": dict(sess_incomplete),
                "slot_occupied_skips": sess_slot_occupied,
                "unknown_slot_skips": sess_unknown_slot,
                "cooldown_skips": sess_cooldown_blocked,
                "stop_limit_gap_through_count": sum(1 for t in trades if t.stop_limit_breached_gap),
                "gross_micros": gross if complete else None,
                "gross_usd": micros_to_usd(gross) if complete else None,
                "reg_fees_micros": fees["total_micros"] if complete else None,
                "reg_fees_usd": micros_to_usd(fees["total_micros"]) if complete else None,
                "fee_breakdown_micros": fees if complete else None,
                "turnover_micros": turnover if complete else None,
                "turnover_usd": micros_to_usd(turnover) if complete else None,
                "net_micros_by_stress_bps": net_by_bps,
                "net_usd_by_stress_bps": {k: micros_to_usd(v) for k, v in net_by_bps.items()},
                "complete_net_available": complete,
            }
        )

    complete_all = unpriced_exits == 0
    n_sessions = len(sessions)
    active_sessions = sum(1 for s in per_session if s["trades_filled"] > 0)
    n_trades = len(all_trades)
    wins = sum(1 for t in all_trades if (t.gross_micros or 0) > 0)
    losses = sum(1 for t in all_trades if (t.gross_micros or 0) < 0)
    total_gross = sum(t.gross_micros for t in all_trades if t.gross_micros is not None)
    total_turnover = sum(t.turnover_micros for t in all_trades if t.turnover_micros is not None)
    total_reg_fees = sum(s["reg_fees_micros"] for s in per_session) if complete_all else None

    # Single-trade approximate net1bp for delete-best-trade concentration check
    trade_net1_list = [
        (t.gross_micros or 0) - (t.reg_fee_approx_micros or 0) - stress_cost_micros(t.turnover_micros or 0, 1)
        for t in all_trades
    ]
    best_trade_net1 = max(trade_net1_list) if trade_net1_list else None

    by_stress: dict[str, Any] = {}
    for bps in cfg.stress_bps_per_side:
        key = str(bps)
        if not complete_all:
            by_stress[key] = {"complete_net_available": False}
            continue
        daily = [int(s["net_micros_by_stress_bps"][key]) for s in per_session]
        total_net = sum(daily)
        best_sess = max(daily) if daily else 0
        worst_sess = min(daily) if daily else 0
        by_stress[key] = {
            "complete_net_available": True,
            "total_net_micros": total_net,
            "total_net_usd": micros_to_usd(total_net),
            "mean_daily_net_micros": round(total_net / n_sessions) if n_sessions else None,
            "mean_daily_net_usd": round((total_net / n_sessions) / MICROS_PER_DOLLAR, 2) if n_sessions else None,
            "positive_sessions": sum(1 for v in daily if v > 0),
            "sessions_ge_500": sum(1 for v in daily if v >= 500 * MICROS_PER_DOLLAR),
            "sessions_gt_1000": sum(1 for v in daily if v > 1000 * MICROS_PER_DOLLAR),
            "best_session_usd": micros_to_usd(best_sess) if daily else None,
            "worst_session_usd": micros_to_usd(worst_sess) if daily else None,
            "max_drawdown_usd": micros_to_usd(_max_drawdown_micros(daily)),
            "delete_best_session_net_usd": micros_to_usd(total_net - best_sess) if n_sessions >= 2 else None,
            "daily_net_micros": daily,
        }

    net0_total = by_stress.get("0", {}).get("total_net_micros")
    delete_best_trade_net1 = (
        micros_to_usd(by_stress["1"]["total_net_micros"] - best_trade_net1)
        if complete_all and "1" in by_stress and best_trade_net1 is not None
        else None
    )

    return {
        "name": policy.name,
        "description": policy.description,
        "is_simulated_proxy": True,
        "executable_earnings": False,
        "fee_schedule_label": FEE_SCHEDULE_LABEL,
        "config_name": cfg.name,
        "complete_net_available": complete_all,
        "sessions": n_sessions,
        "active_sessions": active_sessions,
        "zero_trade_sessions": n_sessions - active_sessions,
        "trades_filled": n_trades,
        "wins": wins,
        "losses": losses,
        "win_rate": round(wins / n_trades, 4) if n_trades else None,
        "unfillable_counts": dict(total_unfillable),
        "unfillable_total": sum(total_unfillable.values()),
        "incomplete_pricing_counts": dict(total_incomplete),
        "incomplete_pricing_total": sum(total_incomplete.values()),
        "slot_occupied_skips": total_slot_occupied,
        "unknown_slot_skips": total_unknown_slot,
        "cooldown_skips": total_cooldown_blocked,
        "stop_limit_gap_through_count": sum(1 for t in all_trades if t.stop_limit_breached_gap),
        "exit_reasons": dict(exit_reasons),
        "gross_usd": micros_to_usd(total_gross) if complete_all else None,
        "reg_fees_usd": micros_to_usd(total_reg_fees) if complete_all else None,
        "turnover_usd": micros_to_usd(total_turnover) if complete_all else None,
        "cost_breakeven_bps_per_side": _breakeven_bps(net0_total, total_turnover) if net0_total is not None else None,
        "best_trade_net1bp_usd": micros_to_usd(best_trade_net1) if complete_all else None,
        "delete_best_trade_net1bp_usd": delete_best_trade_net1,
        "by_stress_bps": by_stress,
        "per_session": per_session,
    }


def _quantile_sorted(values: Sequence[float], q: float) -> float:
    idx = (len(values) - 1) * q
    lo = math.floor(idx)
    hi = math.ceil(idx)
    if lo == hi:
        return values[lo]
    return values[lo] + (values[hi] - values[lo]) * (idx - lo)


def exact_bootstrap_and_loso(
    policy_daily_micros: Sequence[int],
    baseline_daily_micros: Sequence[int],
    sessions: Sequence[str],
) -> dict[str, Any]:
    """Exact N^N day-block bootstrap (zero MC noise for small N) and LOSO."""
    n = len(sessions)
    if n == 0 or len(policy_daily_micros) != n or len(baseline_daily_micros) != n:
        raise ValueError("Mismatched session vectors for bootstrap/LOSO")

    deltas = [p - b for p, b in zip(policy_daily_micros, baseline_daily_micros, strict=True)]
    mean_abs = sum(policy_daily_micros) / n / MICROS_PER_DOLLAR
    mean_delta = sum(deltas) / n / MICROS_PER_DOLLAR

    if n <= 6:
        # Exact exhaustive N^N resamples
        abs_means = sorted(
            sum(policy_daily_micros[i] for i in idxs) / n / MICROS_PER_DOLLAR
            for idxs in itertools.product(range(n), repeat=n)
        )
        delta_means = sorted(
            sum(deltas[i] for i in idxs) / n / MICROS_PER_DOLLAR for idxs in itertools.product(range(n), repeat=n)
        )
        p_delta_gt_0 = sum(1 for d in delta_means if d > 0) / len(delta_means)
        p_abs_gt_0 = sum(1 for a in abs_means if a > 0) / len(abs_means)
        bootstrap = {
            "method": "exact_exhaustive_day_block",
            "resamples": len(delta_means),
            "abs_mean_daily_usd": round(mean_abs, 2),
            "abs_ci95_usd": [
                round(_quantile_sorted(abs_means, 0.025), 2),
                round(_quantile_sorted(abs_means, 0.975), 2),
            ],
            "p_abs_gt_0": round(p_abs_gt_0, 4),
            "delta_mean_daily_usd": round(mean_delta, 2),
            "delta_ci95_usd": [
                round(_quantile_sorted(delta_means, 0.025), 2),
                round(_quantile_sorted(delta_means, 0.975), 2),
            ],
            "p_delta_gt_0": round(p_delta_gt_0, 4),
        }
    else:
        bootstrap = {"method": "skipped_large_n", "n": n}

    loso: list[dict[str, Any]] = []
    if n >= 2:
        for i, dropped in enumerate(sessions):
            rem_abs = [policy_daily_micros[j] for j in range(n) if j != i]
            rem_del = [deltas[j] for j in range(n) if j != i]
            loso.append(
                {
                    "dropped_session": dropped,
                    "mean_daily_net_usd": round(sum(rem_abs) / (n - 1) / MICROS_PER_DOLLAR, 2),
                    "mean_daily_delta_usd": round(sum(rem_del) / (n - 1) / MICROS_PER_DOLLAR, 2),
                }
            )
    return {
        "bootstrap": bootstrap,
        "loso": loso,
        "min_loso_daily_net_usd": min((x["mean_daily_net_usd"] for x in loso), default=None),
        "min_loso_daily_delta_usd": min((x["mean_daily_delta_usd"] for x in loso), default=None),
    }


# ---------------------------------------------------------------------------
# Exact 1-slot weighted-interval-scheduling hindsight oracle
# ---------------------------------------------------------------------------


def weighted_interval_oracle(
    proposals: Iterable[Proposal],
    sessions: Sequence[str],
    bars: Mapping[tuple[str, int], Bar],
    cfg: SimConfig,
) -> dict[str, Any]:
    """Exact 1-slot non-overlapping hindsight oracle matching causal decision-time slot availability.

    Uses ``next.decided_min >= _slot_free_decided_min(prev.exit_min, prev.exit_reason)``
    and per-trade approximate regulatory fees inside the DP (session rounding differs by ~$0.01/trade).
    """
    by_sess: dict[str, list[TradeResult]] = {s: [] for s in sessions}
    incomplete_by_sess: collections.Counter[str] = collections.Counter()
    for p in proposals:
        res = simulate_proposal(p, bars, cfg)
        if res.status == "FILLED":
            by_sess[p.session].append(res)
        elif res.status in INCOMPLETE_PRICING_STATUSES:
            incomplete_by_sess[p.session] += 1

    out_sessions: list[dict[str, Any]] = []
    for sess in sessions:
        filled = by_sess[sess]
        sess_complete = incomplete_by_sess[sess] == 0
        sess_res: dict[str, Any] = {
            "session": sess,
            "fillable_proposals": len(filled),
            "incomplete_pricing_proposals": incomplete_by_sess[sess],
            "complete_net_available": sess_complete,
        }
        if not sess_complete:
            for bps in (0, 1):
                sess_res[f"net_{bps}bp_usd"] = None
                sess_res[f"net_{bps}bp_trades"] = None
            out_sessions.append(sess_res)
            continue
        for bps in (0, 1):
            scored: list[tuple[int, int, int, TradeResult]] = []
            for t in filled:
                assert t.exit_min is not None and t.exit_reason is not None
                net = (
                    (t.gross_micros or 0)
                    - (t.reg_fee_approx_micros or 0)
                    - stress_cost_micros(t.turnover_micros or 0, bps)
                )
                if net > 0:
                    free_at = _slot_free_decided_min(t.exit_min, t.exit_reason)
                    scored.append((free_at, t.proposal.decided_min, net, t))
            scored.sort(key=lambda x: (x[0], x[1]))
            free_times = [x[0] for x in scored]
            dp = [0] * (len(scored) + 1)
            cnt = [0] * (len(scored) + 1)
            for i, (_free_at, start_decided, net, _t) in enumerate(scored, start=1):
                # Compatible iff prev.free_at <= start_decided -> bisect_right
                j = bisect.bisect_right(free_times, start_decided)
                take = dp[j] + net
                if take > dp[i - 1]:
                    dp[i] = take
                    cnt[i] = cnt[j] + 1
                else:
                    dp[i] = dp[i - 1]
                    cnt[i] = cnt[i - 1]
            sess_res[f"net_{bps}bp_usd"] = micros_to_usd(dp[-1])
            sess_res[f"net_{bps}bp_trades"] = cnt[-1]
        out_sessions.append(sess_res)

    incomplete_total = sum(incomplete_by_sess.values())
    complete_all = incomplete_total == 0
    tot0 = round(sum(s["net_0bp_usd"] for s in out_sessions), 2) if complete_all else None
    tot1 = round(sum(s["net_1bp_usd"] for s in out_sessions), 2) if complete_all else None
    return {
        "note": (
            "Exact causal non-overlapping 1-slot DP (next.decided_min >= free_at) "
            "with per-trade regulatory fee approximation."
        ),
        "complete_net_available": complete_all,
        "incomplete_pricing_proposals_total": incomplete_total,
        "per_session": out_sessions,
        "total_net_0bp_usd": tot0,
        "total_net_1bp_usd": tot1,
        "mean_daily_net_0bp_usd": round(tot0 / len(sessions), 2)
        if complete_all and sessions and tot0 is not None
        else None,
        "mean_daily_net_1bp_usd": round(tot1 / len(sessions), 2)
        if complete_all and sessions and tot1 is not None
        else None,
        "sessions_ge_500_1bp": sum(1 for s in out_sessions if s["net_1bp_usd"] >= 500.0) if complete_all else None,
        "sessions_gt_1000_1bp": sum(1 for s in out_sessions if s["net_1bp_usd"] > 1000.0) if complete_all else None,
    }


# ---------------------------------------------------------------------------
# Diagnostics: score correlations, multi-symbol cuts, censorship audit
# ---------------------------------------------------------------------------


def _average_ranks(vals: Sequence[float]) -> list[float]:
    n = len(vals)
    indexed = sorted(enumerate(vals), key=lambda x: x[1])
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
    if len(xs) < 3 or len(xs) != len(ys):
        return None
    rx = _average_ranks(xs)
    ry = _average_ranks(ys)
    mx = sum(rx) / len(rx)
    my = sum(ry) / len(ry)
    num = sum((a - mx) * (b - my) for a, b in zip(rx, ry, strict=True))
    dx = math.sqrt(sum((a - mx) ** 2 for a in rx))
    dy = math.sqrt(sum((b - my) ** 2 for b in ry))
    if dx == 0.0 or dy == 0.0:
        return None
    return round(num / (dx * dy), 4)


def _bucket_summary(items: Sequence[tuple[Proposal, int, int]]) -> dict[str, Any]:
    if not items:
        return {"n": 0}
    n = len(items)
    wins = sum(1 for _, g, _ in items if g > 0)
    tot_g = sum(g for _, g, _ in items)
    tot_n1 = sum(n1 for _, _, n1 in items)
    return {
        "n": n,
        "win_rate": round(wins / n, 4),
        "gross_usd": micros_to_usd(tot_g),
        "mean_gross_usd": round(tot_g / n / MICROS_PER_DOLLAR, 2),
        "net1bp_usd": micros_to_usd(tot_n1),
        "mean_net1bp_usd": round(tot_n1 / n / MICROS_PER_DOLLAR, 2),
    }


def proposal_census(
    cuts: Sequence[Cut],
    bars: Mapping[tuple[str, int], Bar],
    cfg: SimConfig,
    protocol: str = PROTOCOL_V49,
) -> dict[str, Any]:
    status_counts: collections.Counter[str] = collections.Counter()
    filled: list[tuple[Proposal, int, int]] = []
    for cut in cuts:
        for p in cut.proposals:
            res = simulate_proposal(p, bars, cfg)
            status_counts[res.status] += 1
            if res.status == "FILLED":
                g = res.gross_micros or 0
                n1 = g - (res.reg_fee_approx_micros or 0) - stress_cost_micros(res.turnover_micros or 0, 1)
                filled.append((p, g, n1))

    ys = [n1 / MICROS_PER_DOLLAR for _, _, n1 in filled]
    score_corrs = {
        "setup_noul": spearman_corr([p.scores.setup_noul for p, _, _ in filled], ys),
        "stop_noul": spearman_corr([p.scores.stop_noul for p, _, _ in filled], ys),
        "cleanliness": spearman_corr([p.scores.cleanliness for p, _, _ in filled], ys),
        "momentum": spearman_corr([p.scores.momentum for p, _, _ in filled], ys),
        "path": spearman_corr([p.scores.path for p, _, _ in filled], ys),
        "exhaustion_reversal": spearman_corr([p.scores.exhaustion for p, _, _ in filled], ys),
        "composite_rank": spearman_corr([float(p.scores.composite_rank) for p, _, _ in filled], ys),
        "reward_risk": spearman_corr([p.reward_risk for p, _, _ in filled], ys),
        "target_bps": spearman_corr([p.target_bps for p, _, _ in filled], ys),
    }

    by_gate = {
        "protocol_accepted": _bucket_summary([x for x in filled if x[0].accepted_for(protocol)]),
        "hidden_gate_rejected": _bucket_summary([x for x in filled if x[0].hidden_gate_rejected_for(protocol)]),
        "score_rejected": _bucket_summary([x for x in filled if not x[0].score_pass_for(protocol)]),
    }
    by_side = {side: _bucket_summary([x for x in filled if x[0].side == side]) for side in ("LONG", "SHORT")}
    by_setup = {
        setup: _bucket_summary([x for x in filled if x[0].setup == setup])
        for setup in sorted({x[0].setup for x in filled})
    }
    by_regime = {
        reg: _bucket_summary([x for x in filled if x[0].scores.regime == reg])
        for reg in sorted({x[0].scores.regime for x in filled})
    }
    rr_bins = [
        (0.0, 0.15, "<0.15"),
        (0.15, 0.25, "0.15-0.25"),
        (0.25, 0.50, "0.25-0.50"),
        (0.50, 0.80, "0.50-0.80"),
        (0.80, 1.20, "0.80-1.20"),
        (1.20, 1e9, ">=1.20"),
    ]
    by_rr_long = {
        lbl: _bucket_summary([x for x in filled if x[0].side == "LONG" and lo <= x[0].reward_risk < hi])
        for lo, hi, lbl in rr_bins
    }
    by_rr_short = {
        lbl: _bucket_summary([x for x in filled if x[0].side == "SHORT" and lo <= x[0].reward_risk < hi])
        for lo, hi, lbl in rr_bins
    }
    tgt_bins = [
        (0.0, 5.0, "<5bp"),
        (5.0, 10.0, "5-10bp"),
        (10.0, 20.0, "10-20bp"),
        (20.0, 40.0, "20-40bp"),
        (40.0, 1e9, ">=40bp"),
    ]
    by_tgt_long = {
        lbl: _bucket_summary([x for x in filled if x[0].side == "LONG" and lo <= x[0].target_bps < hi])
        for lo, hi, lbl in tgt_bins
    }

    return {
        "status_counts": dict(status_counts),
        "all_filled": _bucket_summary(filled),
        "by_gate": by_gate,
        "by_side": by_side,
        "by_setup": by_setup,
        "by_regime": by_regime,
        "by_rr_long": by_rr_long,
        "by_rr_short": by_rr_short,
        "by_target_bps_long": by_tgt_long,
        "spearman_corr_vs_net1bp": score_corrs,
    }


def multi_symbol_cuts_table(
    cuts: Sequence[Cut],
    bars: Mapping[tuple[str, int], Bar],
    cfg: SimConfig,
) -> list[dict[str, Any]]:
    table: list[dict[str, Any]] = []
    for cut in cuts:
        accepted = [p for p in cut.proposals if p.v49_accepted]
        by_sym: dict[str, list[Proposal]] = collections.defaultdict(list)
        for p in accepted:
            by_sym[p.symbol].append(p)
        if len(by_sym) < 2:
            continue
        entries = []
        for sym in sorted(by_sym):
            best = min(by_sym[sym], key=lambda p: tie_break_key(p, p.scores.composite_rank))
            res = simulate_proposal(best, bars, cfg)
            n1 = (
                (res.gross_micros or 0)
                - (res.reg_fee_approx_micros or 0)
                - stress_cost_micros(res.turnover_micros or 0, 1)
                if res.status == "FILLED"
                else None
            )
            entries.append(
                {
                    "symbol": sym,
                    "selected": best.selected_row,
                    "side": best.side,
                    "setup": best.setup,
                    "composite_rank": best.scores.composite_rank,
                    "setup_noul": best.scores.setup_noul,
                    "stop_noul": best.scores.stop_noul,
                    "modeled_gain_usd": micros_to_usd(best.modeled_gain_micros),
                    "modeled_rr": round(best.reward_risk, 3),
                    "status": res.status,
                    "exit_reason": res.exit_reason,
                    "net1bp_usd": micros_to_usd(n1),
                }
            )
        table.append({"session": cut.session, "decided": cut.decided, "candidates": entries})
    return table


def live_hold_censorship_audit(cuts: Sequence[Cut], sessions: Sequence[str]) -> list[dict[str, Any]]:
    out: list[dict[str, Any]] = []
    for sess in sessions:
        scuts = sorted((c for c in cuts if c.session == sess), key=lambda c: c.decided)
        gap_sel_count = 0
        gap_sel_minutes = 0.0
        gap_nosel_count = 0
        gap_nosel_minutes = 0.0
        for a, b in itertools.pairwise(scuts):
            dt_a = parse_utc_timestamp(a.decided)
            dt_b = parse_utc_timestamp(b.decided)
            gap_min = (dt_b - dt_a).total_seconds() / 60.0
            if gap_min <= 2.5:
                continue
            if any(r["selected"] for r in a.rows):
                gap_sel_count += 1
                gap_sel_minutes += gap_min
            else:
                gap_nosel_count += 1
                gap_nosel_minutes += gap_min
        out.append(
            {
                "session": sess,
                "cuts": len(scuts),
                "first_cut": scuts[0].decided if scuts else None,
                "last_cut": scuts[-1].decided if scuts else None,
                "gaps_gt_2_5m_after_selected": gap_sel_count,
                "minutes_in_gaps_after_selected": round(gap_sel_minutes, 1),
                "gaps_gt_2_5m_after_unselected": gap_nosel_count,
                "minutes_in_gaps_after_unselected": round(gap_nosel_minutes, 1),
            }
        )
    return out


# ---------------------------------------------------------------------------
# Observed-tape validation, proxy calibration & screen survival (NO replacements)
# ---------------------------------------------------------------------------


def _require_pos_int(value: Any, label: str) -> int:
    if isinstance(value, bool) or not isinstance(value, int) or value <= 0:
        raise ValueError(f"Expected positive integer for {label}, got {value!r}")
    return value


def _require_nonneg_int(value: Any, label: str) -> int:
    if isinstance(value, bool) or not isinstance(value, int) or value < 0:
        raise ValueError(f"Expected non-negative integer for {label}, got {value!r}")
    return value


def _selected_proposals_by_key(cuts: Sequence[Cut], protocol: str) -> dict[tuple[str, str], Proposal]:
    selected: dict[tuple[str, str], Proposal] = {}
    for cut in cuts:
        acc = [p for p in cut.proposals if p.selected_row and p.accepted_for(protocol)]
        if not acc:
            continue
        best = min(acc, key=lambda p: tie_break_key(p, p.scores.composite_rank))
        selected[(cut.decided, best.symbol)] = best
    return selected


def load_observed_tape(
    path: Path,
    by_protocol: Mapping[str, Sequence[Cut]],
    expected_sha256: str | None = None,
) -> ObservedTape:
    """Strictly load and cross-verify observed settled round trips against decisions.ndjson."""
    digest = sha256_file(path)
    if expected_sha256 is not None and digest != expected_sha256:
        raise ValueError(f"Observed tape SHA-256 mismatch: expected {expected_sha256}, got {digest}")

    raw = json.loads(path.read_text(encoding="utf-8"))
    if not isinstance(raw, Mapping):
        raise ValueError("Observed tape JSON must be an object")
    protocol = raw.get("protocol")
    if not isinstance(protocol, str) or not protocol:
        raise ValueError("Observed tape requires a non-empty protocol string")
    if protocol not in by_protocol:
        raise ValueError(f"Observed tape protocol {protocol!r} not present in decisions.ndjson")

    cohort_cuts = by_protocol[protocol]
    cohort_sessions = sorted({c.session for c in cohort_cuts})
    raw_fees = raw.get("feesMicrosByDay")
    if not isinstance(raw_fees, Mapping):
        raise ValueError("Observed tape requires a feesMicrosByDay mapping")
    fees_by_day: dict[str, int] = {}
    for day, fee_val in raw_fees.items():
        if not isinstance(day, str) or len(day) != 10:
            raise ValueError(f"Invalid session date in feesMicrosByDay: {day!r}")
        fees_by_day[day] = _require_nonneg_int(fee_val, f"feesMicrosByDay[{day}]")
    missing_sessions = sorted(set(cohort_sessions) - set(fees_by_day))
    if missing_sessions:
        raise ValueError(f"Observed tape feesMicrosByDay missing cohort sessions: {missing_sessions}")

    raw_trips = raw.get("trips")
    if not isinstance(raw_trips, list):
        raise ValueError("Observed tape requires a trips list")

    selected_by_key = _selected_proposals_by_key(cohort_cuts, protocol)
    seen_keys: set[tuple[str, str]] = set()
    trips: list[ObservedTrip] = []
    for idx, item in enumerate(raw_trips):
        if not isinstance(item, Mapping):
            raise ValueError(f"Observed trip #{idx} must be an object")
        sym = str(item.get("symbol", ""))
        side = str(item.get("side", ""))
        if not sym or side not in ("LONG", "SHORT"):
            raise ValueError(f"Observed trip #{idx} has invalid symbol/side: {sym!r}/{side!r}")
        decided = str(item["decided"])
        placed = str(item["placed"])
        first_fill_at = str(item["firstFillAt"])
        last_entry_at = str(item["lastEntryAt"])
        first_exit_at = str(item["firstExitAt"])
        last_exit_at = str(item["lastExitAt"])
        ts_seq = [
            parse_utc_timestamp(ts)
            for ts in (decided, placed, first_fill_at, last_entry_at, first_exit_at, last_exit_at)
        ]
        if not all(ts_seq[i] <= ts_seq[i + 1] for i in range(len(ts_seq) - 1)):
            raise ValueError(f"Observed trip #{idx} timestamps out of chronological order: {decided} {sym}")
        session = decided[:10]
        if session not in fees_by_day:
            raise ValueError(f"Observed trip #{idx} session {session!r} missing from feesMicrosByDay")
        key = (decided, sym)
        if key in seen_keys:
            raise ValueError(f"Duplicate observed trip key: {key}")
        seen_keys.add(key)

        trip = ObservedTrip(
            symbol=sym,
            side=side,
            session=session,
            decided=decided,
            placed=placed,
            first_fill_at=first_fill_at,
            last_entry_at=last_entry_at,
            first_exit_at=first_exit_at,
            last_exit_at=last_exit_at,
            shares=_require_pos_int(item["shares"], f"trips[{idx}].shares"),
            entry_micros=_require_pos_int(item["entryMicros"], f"trips[{idx}].entryMicros"),
            exit_micros=_require_pos_int(item["exitMicros"], f"trips[{idx}].exitMicros"),
            plan_reward_micros=_require_pos_int(item["planRewardMicros"], f"trips[{idx}].planRewardMicros"),
            plan_risk_micros=_require_pos_int(item["planRiskMicros"], f"trips[{idx}].planRiskMicros"),
        )
        prop = selected_by_key.get(key)
        if prop is None:
            raise ValueError(f"Observed trip {key} does not match any recorded selected accepted cut")
        if prop.side != trip.side:
            raise ValueError(f"Observed trip {key} side {trip.side} mismatches proposal side {prop.side}")
        if prop.modeled_gain_micros != trip.plan_reward_micros:
            raise ValueError(
                f"Observed trip {key} planRewardMicros {trip.plan_reward_micros} "
                f"mismatches proposal modeled_gain_micros {prop.modeled_gain_micros}"
            )
        if prop.modeled_loss_micros != trip.plan_risk_micros:
            raise ValueError(
                f"Observed trip {key} planRiskMicros {trip.plan_risk_micros} "
                f"mismatches proposal modeled_loss_micros {prop.modeled_loss_micros}"
            )
        trips.append(trip)

    return ObservedTape(
        sha256=digest,
        protocol=protocol,
        trips=tuple(trips),
        fees_micros_by_day=dict(sorted(fees_by_day.items())),
    )


def _summarize_observed_subset(
    label: str,
    pairs: Sequence[tuple[ObservedTrip, Proposal]],
    sessions: Sequence[str],
    posted_fees_by_day: Mapping[str, int],
    stress_bps: Sequence[int],
    fee_basis: str,
) -> dict[str, Any]:
    """Summarize actual settled trips under either full_posted_fees or kept_trade_reg_fees."""
    by_day: dict[str, list[ObservedTrip]] = {s: [] for s in sessions}
    for trip, _ in pairs:
        by_day[trip.session].append(trip)

    per_session: list[dict[str, Any]] = []
    total_gross = 0
    total_turnover = 0
    total_fees = 0
    trade_nets_1bp: list[int] = []

    for sess in sessions:
        dtrips = by_day[sess]
        g = sum(t.gross_micros for t in dtrips)
        turn = sum(t.turnover_micros for t in dtrips)
        if fee_basis == "full_posted_fees":
            fee = int(posted_fees_by_day[sess])
        elif fee_basis == "kept_trade_reg_fees":
            sell_notional = sum(t.sell_notional_micros for t in dtrips)
            total_shares = 2 * sum(t.shares for t in dtrips)
            fee = calculate_session_fees_micros(
                session_date=sess,
                sell_notional_micros=sell_notional,
                total_shares_both_sides=total_shares,
                sell_order_shares=[t.shares for t in dtrips],
            )["total_micros"]
        else:
            raise ValueError(f"Unsupported fee_basis: {fee_basis}")
        net_by_bps = {str(bps): g - fee - stress_cost_micros(turn, bps) for bps in stress_bps}
        total_gross += g
        total_turnover += turn
        total_fees += fee
        for t in dtrips:
            approx_fee = calculate_session_fees_micros(
                session_date=sess,
                sell_notional_micros=t.sell_notional_micros,
                total_shares_both_sides=2 * t.shares,
                sell_order_shares=(t.shares,),
            )["total_micros"]
            trade_nets_1bp.append(t.gross_micros - approx_fee - stress_cost_micros(t.turnover_micros, 1))
        per_session.append(
            {
                "session": sess,
                "trades": len(dtrips),
                "wins": sum(1 for t in dtrips if t.gross_micros > 0),
                "losses": sum(1 for t in dtrips if t.gross_micros < 0),
                "gross_usd": micros_to_usd(g),
                "fees_usd": micros_to_usd(fee),
                "turnover_usd": micros_to_usd(turn),
                "net_micros_by_stress_bps": net_by_bps,
                "net_usd_by_stress_bps": {k: micros_to_usd(v) for k, v in net_by_bps.items()},
            }
        )

    n_sessions = len(sessions)
    n_trades = len(pairs)
    best_trade_1bp = max(trade_nets_1bp) if trade_nets_1bp else None
    by_stress_out: dict[str, Any] = {}
    for bps in stress_bps:
        key = str(bps)
        daily = [int(s["net_micros_by_stress_bps"][key]) for s in per_session]
        tot = sum(daily)
        best_s = max(daily) if daily else 0
        worst_s = min(daily) if daily else 0
        by_stress_out[key] = {
            "total_net_micros": tot,
            "total_net_usd": micros_to_usd(tot),
            "mean_daily_net_usd": round((tot / n_sessions) / MICROS_PER_DOLLAR, 2) if n_sessions else None,
            "positive_sessions": sum(1 for v in daily if v > 0),
            "sessions_ge_500": sum(1 for v in daily if v >= 500 * MICROS_PER_DOLLAR),
            "sessions_gt_1000": sum(1 for v in daily if v > 1000 * MICROS_PER_DOLLAR),
            "best_session_usd": micros_to_usd(best_s) if daily else None,
            "worst_session_usd": micros_to_usd(worst_s) if daily else None,
            "max_drawdown_usd": micros_to_usd(_max_drawdown_micros(daily)),
            "delete_best_session_net_usd": micros_to_usd(tot - best_s) if n_sessions >= 2 else None,
            "daily_net_micros": daily,
        }

    net0_tot = total_gross - total_fees
    del_best_trade = (
        micros_to_usd(by_stress_out["1"]["total_net_micros"] - best_trade_1bp)
        if "1" in by_stress_out and best_trade_1bp is not None
        else None
    )
    return {
        "label": label,
        "fee_basis": fee_basis,
        "trades": n_trades,
        "wins": sum(1 for t, _ in pairs if t.gross_micros > 0),
        "losses": sum(1 for t, _ in pairs if t.gross_micros < 0),
        "win_rate": round(sum(1 for t, _ in pairs if t.gross_micros > 0) / n_trades, 4) if n_trades else None,
        "gross_micros": total_gross,
        "gross_usd": micros_to_usd(total_gross),
        "fees_micros": total_fees,
        "fees_usd": micros_to_usd(total_fees),
        "turnover_micros": total_turnover,
        "turnover_usd": micros_to_usd(total_turnover),
        "cost_breakeven_bps_per_side": _breakeven_bps(net0_tot, total_turnover),
        "delete_best_trade_net1bp_usd": del_best_trade,
        "by_stress_bps": by_stress_out,
        "per_session": per_session,
    }


def evaluate_observed_screens(
    observed: ObservedTape,
    selected_by_key: Mapping[tuple[str, str], Proposal],
    sessions: Sequence[str],
    sim_policies_by_name: Mapping[str, Mapping[str, Any]],
    stress_bps: Sequence[int],
) -> list[dict[str, Any]]:
    """Evaluate causal pre-decision screens on ACTUAL settled trades only (no replacements)."""
    paired = [(t, selected_by_key[t.key]) for t in observed.trips]
    screen_defs: list[tuple[str, str, Callable[[Proposal], bool]]] = [
        ("observed_all", "actual_recorded", lambda _p: True),
        ("observed_long_only", "accepted_long_only", lambda p: p.side == "LONG"),
        ("observed_rr_ge_050", "accepted_rr_ge_050", lambda p: p.reward_risk >= 0.50),
        ("observed_long_rr_ge_050", "accepted_long_rr_ge_050", lambda p: p.side == "LONG" and p.reward_risk >= 0.50),
        (
            "observed_long_tgt_ge_10bp",
            "accepted_long_tgt_ge_10bp",
            lambda p: p.side == "LONG" and p.target_bps >= 10.0,
        ),
        (
            "observed_support_recovery_only",
            "accepted_support_recovery_only",
            lambda p: p.setup == "SUPPORT_RECOVERY",
        ),
        ("observed_tape_aligned", "accepted_tape_aligned", _tape_aligned),
    ]

    baseline_full = _summarize_observed_subset(
        "observed_all", paired, sessions, observed.fees_micros_by_day, stress_bps, "full_posted_fees"
    )
    baseline_kept = _summarize_observed_subset(
        "observed_all", paired, sessions, observed.fees_micros_by_day, stress_bps, "kept_trade_reg_fees"
    )
    base_full_d1 = baseline_full["by_stress_bps"]["1"]["daily_net_micros"]
    base_kept_d1 = baseline_kept["by_stress_bps"]["1"]["daily_net_micros"]

    results: list[dict[str, Any]] = []
    for screen_name, sim_name, pred in screen_defs:
        kept = [(t, p) for t, p in paired if pred(p)]
        full_sum = _summarize_observed_subset(
            screen_name, kept, sessions, observed.fees_micros_by_day, stress_bps, "full_posted_fees"
        )
        kept_sum = _summarize_observed_subset(
            screen_name, kept, sessions, observed.fees_micros_by_day, stress_bps, "kept_trade_reg_fees"
        )
        full_unc = exact_bootstrap_and_loso(full_sum["by_stress_bps"]["1"]["daily_net_micros"], base_full_d1, sessions)
        kept_unc = exact_bootstrap_and_loso(kept_sum["by_stress_bps"]["1"]["daily_net_micros"], base_kept_d1, sessions)

        sim_pol = sim_policies_by_name.get(sim_name)
        sim_n1 = (
            sim_pol["by_stress_bps"]["1"]["total_net_usd"]
            if sim_pol is not None and sim_pol.get("complete_net_available")
            else None
        )
        obs_full_n1 = full_sum["by_stress_bps"]["1"]["total_net_usd"]
        obs_kept_n1 = kept_sum["by_stress_bps"]["1"]["total_net_usd"]
        obs_full_n2 = full_sum["by_stress_bps"]["2"]["total_net_usd"] if "2" in full_sum["by_stress_bps"] else None
        obs_kept_n2 = kept_sum["by_stress_bps"]["2"]["total_net_usd"] if "2" in kept_sum["by_stress_bps"] else None

        results.append(
            {
                "name": screen_name,
                "matched_sim_policy": sim_name,
                "no_replacements": True,
                "trades": len(kept),
                "wins": full_sum["wins"],
                "losses": full_sum["losses"],
                "win_rate": full_sum["win_rate"],
                "gross_usd": full_sum["gross_usd"],
                "turnover_usd": full_sum["turnover_usd"],
                "full_posted_fees_basis": {**full_sum, "uncertainty_vs_observed_all_1bp": full_unc},
                "kept_trade_reg_fees_basis": {**kept_sum, "uncertainty_vs_observed_all_1bp": kept_unc},
                "proxy_comparison": {
                    "simulated_proxy_net1bp_usd": sim_n1,
                    "observed_full_fee_net1bp_usd": obs_full_n1,
                    "observed_kept_fee_net1bp_usd": obs_kept_n1,
                    "proxy_minus_observed_kept_net1bp_usd": round(sim_n1 - obs_kept_n1, 2)
                    if sim_n1 is not None and obs_kept_n1 is not None
                    else None,
                    "survives_1bp_both_fee_bases": obs_full_n1 > 0 and obs_kept_n1 > 0,
                    "survives_2bp_both_fee_bases": (
                        obs_full_n2 is not None and obs_kept_n2 is not None and obs_full_n2 > 0 and obs_kept_n2 > 0
                    ),
                },
            }
        )
    return results


def reconcile_observed_tape(
    observed: ObservedTape,
    cuts: Sequence[Cut],
    sessions: Sequence[str],
    bars: Mapping[tuple[str, int], Bar],
    primary_cfg: SimConfig,
    sim_policies_by_name: Mapping[str, Mapping[str, Any]],
) -> dict[str, Any]:
    """Quantify exact microdollar divergence between actual_recorded sim proxy and settled ledger."""
    selected_by_key = _selected_proposals_by_key(cuts, observed.protocol)
    cuts_by_session: dict[str, list[Cut]] = {s: [] for s in sessions}
    for cut in cuts:
        cuts_by_session[cut.session].append(cut)

    # Replay actual_recorded deterministically to capture exact status and TradeResult per selected cut
    stop_reasons = {"STOP", "STOP_GAP", "BE30_STOP", "BE30_STOP_GAP"}
    sim_trades_by_key: dict[tuple[str, str], TradeResult] = {}
    sim_status_by_key: dict[tuple[str, str], str] = {}
    incomplete_sessions: set[str] = set()
    incomplete_pricing_counts: collections.Counter[str] = collections.Counter()
    unknown_slot_skips = 0
    for sess in sessions:
        slot_free_decided_min = -1
        slot_state_unknown = False
        cooldown_until: dict[tuple[str, str], int] = {}
        for cut in sorted(cuts_by_session[sess], key=lambda c: (c.decided_min, c.decided)):
            acc = [p for p in cut.proposals if p.selected_row and p.accepted_for(observed.protocol)]
            if not acc:
                continue
            chosen = min(acc, key=lambda p: tie_break_key(p, p.scores.composite_rank))
            key = (cut.decided, chosen.symbol)
            if slot_state_unknown:
                sim_status_by_key[key] = UNKNOWN_SLOT_STATUS
                unknown_slot_skips += 1
                continue
            if cut.decided_min < slot_free_decided_min:
                sim_status_by_key[key] = "SLOT_OCCUPIED"
                continue
            if (
                primary_cfg.post_stop_cooldown_minutes > 0
                and cooldown_until.get((chosen.symbol, chosen.side), -1) > cut.decided_min
            ):
                sim_status_by_key[key] = "COOLDOWN_BLOCKED"
                continue
            res = simulate_proposal(chosen, bars, primary_cfg)
            sim_status_by_key[key] = res.status
            if res.status == "FILLED":
                sim_trades_by_key[key] = res
                assert res.exit_min is not None and res.exit_reason is not None
                slot_free_decided_min = _slot_free_decided_min(res.exit_min, res.exit_reason)
                if primary_cfg.post_stop_cooldown_minutes > 0 and res.exit_reason in stop_reasons:
                    cd_start = _slot_free_decided_min(res.exit_min, res.exit_reason)
                    cooldown_until[(chosen.symbol, chosen.side)] = cd_start + primary_cfg.post_stop_cooldown_minutes
            elif res.status in INCOMPLETE_PRICING_STATUSES:
                slot_state_unknown = True
                incomplete_sessions.add(sess)
                incomplete_pricing_counts[res.status] += 1

    obs_by_key = {t.key: t for t in observed.trips}
    matched_keys = sorted(set(obs_by_key) & set(sim_trades_by_key))
    obs_only_keys = sorted(set(obs_by_key) - set(sim_trades_by_key))
    sim_only_keys = sorted(set(sim_trades_by_key) - set(obs_by_key))
    unfilled_both_keys = sorted(set(selected_by_key) - set(obs_by_key) - set(sim_trades_by_key))

    # Exact matched-trade decomposition (integer microdollars)
    matched_obs_gross = 0
    matched_sim_gross = 0
    tot_entry_adv = 0
    tot_exit_adv = 0
    tot_share_diff = 0
    share_mismatches = 0
    filled_in_dec_min = 0
    matched_diffs: list[dict[str, Any]] = []
    obs_gross_vec: list[float] = []
    sim_gross_vec: list[float] = []
    diff_vec_micros: list[int] = []

    for key in matched_keys:
        trip = obs_by_key[key]
        tr = sim_trades_by_key[key]
        assert tr.fill_price_micros is not None and tr.exit_price_micros is not None and tr.gross_micros is not None
        sgn = 1 if trip.side == "LONG" else -1
        q_o = trip.shares
        q_s = tr.proposal.shares
        e_o = trip.entry_micros
        x_o = trip.exit_micros
        p_es = tr.fill_price_micros
        p_xs = tr.exit_price_micros

        entry_adv = sgn * (e_o - q_o * p_es)
        exit_adv = sgn * (q_o * p_xs - x_o)
        share_diff = sgn * ((q_s - q_o) * (p_xs - p_es))
        g_diff = tr.gross_micros - trip.gross_micros
        if entry_adv + exit_adv + share_diff != g_diff:
            raise AssertionError(f"Matched microdollar identity failed on {key}")

        matched_obs_gross += trip.gross_micros
        matched_sim_gross += tr.gross_micros
        tot_entry_adv += entry_adv
        tot_exit_adv += exit_adv
        tot_share_diff += share_diff
        if q_o != q_s:
            share_mismatches += 1
        if trip.first_fill_at[:16] == trip.decided[:16]:
            filled_in_dec_min += 1
        obs_gross_vec.append(trip.gross_micros / MICROS_PER_DOLLAR)
        sim_gross_vec.append(tr.gross_micros / MICROS_PER_DOLLAR)
        diff_vec_micros.append(g_diff)
        matched_diffs.append(
            {
                "decided": trip.decided,
                "symbol": trip.symbol,
                "side": trip.side,
                "obs_shares": q_o,
                "sim_shares": q_s,
                "obs_gross_usd": micros_to_usd(trip.gross_micros),
                "sim_gross_usd": micros_to_usd(tr.gross_micros),
                "gross_diff_usd": micros_to_usd(g_diff),
                "abs_gross_diff_micros": abs(g_diff),
                "entry_price_advantage_usd": micros_to_usd(entry_adv),
                "exit_price_advantage_usd": micros_to_usd(exit_adv),
                "share_qty_diff_usd": micros_to_usd(share_diff),
                "sim_exit_reason": tr.exit_reason,
                "filled_inside_decision_minute": trip.first_fill_at[:16] == trip.decided[:16],
                "live_first_fill_utc": trip.first_fill_at,
                "live_last_exit_utc": trip.last_exit_at,
            }
        )

    top_divergences = [
        {k: v for k, v in row.items() if k != "abs_gross_diff_micros"}
        for row in sorted(matched_diffs, key=lambda r: -r["abs_gross_diff_micros"])[:8]
    ]

    # Unmatched breakdowns
    obs_only_status_counts: collections.Counter[str] = collections.Counter()
    obs_only_gross = 0
    obs_only_rows: list[dict[str, Any]] = []
    for key in obs_only_keys:
        trip = obs_by_key[key]
        st = sim_status_by_key.get(key, "UNKNOWN")
        obs_only_status_counts[st] += 1
        obs_only_gross += trip.gross_micros
        obs_only_rows.append(
            {
                "decided": trip.decided,
                "symbol": trip.symbol,
                "side": trip.side,
                "shares": trip.shares,
                "obs_gross_usd": micros_to_usd(trip.gross_micros),
                "sim_status": st,
                "live_first_fill_utc": trip.first_fill_at,
                "live_last_exit_utc": trip.last_exit_at,
            }
        )

    sim_only_exit_counts: collections.Counter[str] = collections.Counter()
    sim_only_gross = 0
    sim_only_rows: list[dict[str, Any]] = []
    for key in sim_only_keys:
        tr = sim_trades_by_key[key]
        assert tr.gross_micros is not None and tr.exit_reason is not None
        sim_only_exit_counts[tr.exit_reason] += 1
        sim_only_gross += tr.gross_micros
        sim_only_rows.append(
            {
                "decided": tr.proposal.decided,
                "symbol": tr.proposal.symbol,
                "side": tr.proposal.side,
                "shares": tr.proposal.shares,
                "sim_gross_usd": micros_to_usd(tr.gross_micros),
                "sim_exit_reason": tr.exit_reason,
            }
        )

    # Settled ledger summary & daily fee parity check
    paired_all = [(t, selected_by_key[t.key]) for t in observed.trips]
    ledger_sum = _summarize_observed_subset(
        "settled_ledger",
        paired_all,
        sessions,
        observed.fees_micros_by_day,
        primary_cfg.stress_bps_per_side,
        "full_posted_fees",
    )
    ledger_modeled_fees = _summarize_observed_subset(
        "settled_ledger_modeled_fee_check",
        paired_all,
        sessions,
        observed.fees_micros_by_day,
        primary_cfg.stress_bps_per_side,
        "kept_trade_reg_fees",
    )
    fee_parity_by_day = {
        s_full["session"]: {
            "posted_fees_micros": int(observed.fees_micros_by_day[s_full["session"]]),
            "modeled_fees_usd": s_mod["fees_usd"],
            "posted_minus_modeled_micros": int(observed.fees_micros_by_day[s_full["session"]])
            - round((s_mod["fees_usd"] or 0.0) * MICROS_PER_DOLLAR),
        }
        for s_full, s_mod in zip(ledger_sum["per_session"], ledger_modeled_fees["per_session"], strict=True)
    }

    # Exact aggregate gross & net1bp reconciliation identities (only when all sessions are complete)
    sim_complete_all = len(incomplete_sessions) == 0
    sim_gross_tot = sum(tr.gross_micros or 0 for tr in sim_trades_by_key.values())
    obs_gross_tot = sum(t.gross_micros for t in observed.trips)
    matched_gross_diff = matched_sim_gross - matched_obs_gross
    gross_gap = sim_gross_tot - obs_gross_tot
    if sim_complete_all and gross_gap != matched_gross_diff + sim_only_gross - obs_only_gross:
        raise AssertionError(
            f"Aggregate gross reconciliation identity failed: {gross_gap} != "
            f"{matched_gross_diff} + {sim_only_gross} - {obs_only_gross}"
        )

    sim_fees_tot = 0
    obs_fees_tot = ledger_sum["fees_micros"]
    daily_divergence: list[dict[str, Any]] = []
    for sess in sessions:
        s_complete = sess not in incomplete_sessions
        s_obs = [t for t in observed.trips if t.session == sess]
        s_sim = [tr for tr in sim_trades_by_key.values() if tr.proposal.session == sess]
        s_sim_turn = sum(tr.turnover_micros or 0 for tr in s_sim)
        s_sim_sell = sum(tr.sell_notional_micros or 0 for tr in s_sim)
        s_sim_shares = [tr.proposal.shares for tr in s_sim]
        s_sim_fee = calculate_session_fees_micros(
            session_date=sess,
            sell_notional_micros=s_sim_sell,
            total_shares_both_sides=2 * sum(s_sim_shares),
            sell_order_shares=s_sim_shares,
        )["total_micros"]
        sim_fees_tot += s_sim_fee

        s_obs_g = sum(t.gross_micros for t in s_obs)
        s_sim_g = sum(tr.gross_micros or 0 for tr in s_sim)
        s_obs_turn = sum(t.turnover_micros for t in s_obs)
        s_obs_fee = int(observed.fees_micros_by_day[sess])
        s_obs_n1 = s_obs_g - s_obs_fee - stress_cost_micros(s_obs_turn, 1)
        s_sim_n1 = s_sim_g - s_sim_fee - stress_cost_micros(s_sim_turn, 1)

        s_obs_keys = {t.key for t in s_obs}
        s_sim_keys = {(tr.proposal.decided, tr.proposal.symbol) for tr in s_sim}
        daily_divergence.append(
            {
                "session": sess,
                "sim_complete_net_available": s_complete,
                "observed_trades": len(s_obs),
                "sim_trades": len(s_sim),
                "matched_trades": len(s_obs_keys & s_sim_keys),
                "observed_only_trades": len(s_obs_keys - s_sim_keys),
                "sim_only_trades": len(s_sim_keys - s_obs_keys),
                "observed_gross_usd": micros_to_usd(s_obs_g),
                "sim_gross_usd": micros_to_usd(s_sim_g) if s_complete else None,
                "gross_gap_usd": micros_to_usd(s_sim_g - s_obs_g) if s_complete else None,
                "observed_net1bp_usd": micros_to_usd(s_obs_n1),
                "sim_net1bp_usd": micros_to_usd(s_sim_n1) if s_complete else None,
                "net1bp_gap_usd": micros_to_usd(s_sim_n1 - s_obs_n1) if s_complete else None,
            }
        )

    sim_stress1_tot = sum(
        stress_cost_micros(
            sum(tr.turnover_micros or 0 for tr in sim_trades_by_key.values() if tr.proposal.session == s), 1
        )
        for s in sessions
    )
    obs_stress1_tot = sum(
        stress_cost_micros(sum(t.turnover_micros for t in observed.trips if t.session == s), 1) for s in sessions
    )
    sim_net1_tot = sim_gross_tot - sim_fees_tot - sim_stress1_tot
    obs_net1_tot = obs_gross_tot - obs_fees_tot - obs_stress1_tot
    net1_gap = sim_net1_tot - obs_net1_tot
    if sim_complete_all and net1_gap != gross_gap + (obs_fees_tot - sim_fees_tot) + (obs_stress1_tot - sim_stress1_tot):
        raise AssertionError("Aggregate net1bp reconciliation identity failed")

    # Cross-check against replay_policy('actual_recorded')
    actual_pol = sim_policies_by_name.get("actual_recorded")
    if actual_pol is not None:
        if bool(actual_pol.get("complete_net_available")) != sim_complete_all:
            raise AssertionError(
                f"actual_recorded completeness mismatch: "
                f"{actual_pol.get('complete_net_available')} != {sim_complete_all}"
            )
        if sim_complete_all:
            pol_net1 = int(actual_pol["by_stress_bps"]["1"]["total_net_micros"])
            if pol_net1 != sim_net1_tot:
                raise AssertionError(f"actual_recorded replay mismatch: {pol_net1} != {sim_net1_tot}")

    screens = evaluate_observed_screens(
        observed, selected_by_key, sessions, sim_policies_by_name, primary_cfg.stress_bps_per_side
    )

    return {
        "observed_sha256": observed.sha256,
        "protocol": observed.protocol,
        "fee_model_parity_by_day": fee_parity_by_day,
        "fee_model_total_diff_micros": obs_fees_tot - ledger_modeled_fees["fees_micros"],
        "settled_ledger_summary": ledger_sum,
        "proxy_vs_observed_headline": {
            "selected_cut_count": len(selected_by_key),
            "sim_complete_net_available": sim_complete_all,
            "incomplete_pricing_counts": dict(incomplete_pricing_counts),
            "unknown_slot_skips": unknown_slot_skips,
            "sim_trades": len(sim_trades_by_key),
            "obs_trades": len(observed.trips),
            "sim_gross_usd": micros_to_usd(sim_gross_tot) if sim_complete_all else None,
            "obs_gross_usd": micros_to_usd(obs_gross_tot),
            "gross_gap_usd": micros_to_usd(gross_gap) if sim_complete_all else None,
            "sim_fees_usd": micros_to_usd(sim_fees_tot) if sim_complete_all else None,
            "obs_fees_usd": micros_to_usd(obs_fees_tot),
            "fee_gap_usd": micros_to_usd(obs_fees_tot - sim_fees_tot) if sim_complete_all else None,
            "sim_stress1bp_usd": micros_to_usd(sim_stress1_tot) if sim_complete_all else None,
            "obs_stress1bp_usd": micros_to_usd(obs_stress1_tot),
            "stress1bp_gap_usd": micros_to_usd(obs_stress1_tot - sim_stress1_tot) if sim_complete_all else None,
            "sim_net1bp_usd": micros_to_usd(sim_net1_tot) if sim_complete_all else None,
            "obs_net1bp_usd": micros_to_usd(obs_net1_tot),
            "net1bp_gap_usd": micros_to_usd(net1_gap) if sim_complete_all else None,
            "exact_identity_verified": sim_complete_all,
        },
        "daily_divergence": daily_divergence,
        "matched_attribution": {
            "matched_count": len(matched_keys),
            "filled_inside_decision_minute_count": filled_in_dec_min,
            "share_mismatch_count": share_mismatches,
            "obs_gross_usd": micros_to_usd(matched_obs_gross),
            "sim_gross_usd": micros_to_usd(matched_sim_gross),
            "gross_diff_usd": micros_to_usd(matched_gross_diff),
            "mean_gross_bias_usd": round((matched_gross_diff / len(matched_keys)) / MICROS_PER_DOLLAR, 2)
            if matched_keys
            else None,
            "median_gross_bias_usd": round(statistics.median(diff_vec_micros) / MICROS_PER_DOLLAR, 2)
            if diff_vec_micros
            else None,
            "entry_price_advantage_usd": micros_to_usd(tot_entry_adv),
            "exit_price_advantage_usd": micros_to_usd(tot_exit_adv),
            "share_qty_diff_usd": micros_to_usd(tot_share_diff),
            "spearman_sim_vs_obs_gross": spearman_corr(sim_gross_vec, obs_gross_vec),
            "top_divergences": top_divergences,
        },
        "unmatched_breakdown": {
            "observed_only_count": len(obs_only_keys),
            "observed_only_gross_usd": micros_to_usd(obs_only_gross),
            "observed_only_by_sim_status": dict(obs_only_status_counts),
            "observed_only_trades": obs_only_rows,
            "sim_only_count": len(sim_only_keys),
            "sim_only_gross_usd": micros_to_usd(sim_only_gross),
            "sim_only_by_exit_reason": dict(sim_only_exit_counts),
            "sim_only_trades": sim_only_rows,
            "unfilled_both_count": len(unfilled_both_keys),
        },
        "observed_screen_survival": screens,
    }


# ---------------------------------------------------------------------------
# Cohort runner & report builder
# ---------------------------------------------------------------------------


def evaluate_cohort(
    protocol: str,
    cuts: Sequence[Cut],
    bars: Mapping[tuple[str, int], Bar],
    primary_cfg: SimConfig,
    sensitivity_configs: Sequence[SimConfig],
    sensitivity_policies: Sequence[str],
    observed_tape: ObservedTape | None = None,
) -> dict[str, Any]:
    sessions = sorted({c.session for c in cuts})
    repro = reproduce_selection(cuts, protocol)
    policies = build_policies(protocol)
    policy_map = {p.name: p for p in policies}

    results: list[dict[str, Any]] = []
    results_by_name: dict[str, dict[str, Any]] = {}
    baseline_daily_1bp: list[int] | None = None
    for spec in policies:
        res = replay_policy(cuts, sessions, spec, bars, primary_cfg)
        if spec.name == "actual_recorded" and res["complete_net_available"]:
            baseline_daily_1bp = res["by_stress_bps"]["1"]["daily_net_micros"]
        results.append(res)
        results_by_name[spec.name] = res

    if baseline_daily_1bp is not None:
        for res in results:
            if res["complete_net_available"]:
                res["uncertainty_vs_actual_1bp"] = exact_bootstrap_and_loso(
                    res["by_stress_bps"]["1"]["daily_net_micros"],
                    baseline_daily_1bp,
                    sessions,
                )

    all_props = [p for c in cuts for p in c.proposals]
    accepted_props = [p for p in all_props if p.accepted_for(protocol)]
    selected_props = [p for p in accepted_props if p.selected_row]

    oracles = {
        "oracle_selected_only": weighted_interval_oracle(selected_props, sessions, bars, primary_cfg),
        "oracle_accepted_ranking_only": weighted_interval_oracle(accepted_props, sessions, bars, primary_cfg),
        "oracle_all_funded": weighted_interval_oracle(all_props, sessions, bars, primary_cfg),
    }

    sensitivity: dict[str, dict[str, Any]] = {}
    for scfg in sensitivity_configs:
        sens_entry: dict[str, Any] = {}
        for pname in sensitivity_policies:
            if pname in policy_map:
                sens_entry[pname] = replay_policy(cuts, sessions, policy_map[pname], bars, scfg)
        sensitivity[scfg.name] = sens_entry

    observed_calibration = None
    if observed_tape is not None and observed_tape.protocol == protocol:
        observed_calibration = reconcile_observed_tape(
            observed_tape, cuts, sessions, bars, primary_cfg, results_by_name
        )

    return {
        "protocol": protocol,
        "sessions": sessions,
        "cut_count": len(cuts),
        "proposal_count": len(all_props),
        "accepted_proposal_count": len(accepted_props),
        "reproduction": repro,
        "policies": results,
        "oracles": oracles,
        "sensitivity": sensitivity,
        "observed_calibration": observed_calibration,
        "census": proposal_census(cuts, bars, primary_cfg, protocol=protocol),
        "multi_symbol_accepted_cuts": multi_symbol_cuts_table(cuts, bars, primary_cfg)
        if protocol == PROTOCOL_V49
        else [],
        "live_hold_censorship": live_hold_censorship_audit(cuts, sessions),
    }


def run_analysis(
    decisions_path: Path,
    ohlcv_path: Path,
    *,
    decisions_sha256: str | None = None,
    ohlcv_sha256: str | None = None,
    observed_path: Path | None = None,
    observed_sha256: str | None = None,
) -> dict[str, Any]:
    if observed_path is None and observed_sha256 is not None:
        raise ValueError("--observed-sha256 requires --observed")
    ohlcv_digest, bars, universe = load_ohlcv(ohlcv_path, expected_sha256=ohlcv_sha256)
    dec_digest, by_protocol = load_decisions(decisions_path, bars, universe, expected_sha256=decisions_sha256)
    observed_tape = (
        load_observed_tape(observed_path, by_protocol, expected_sha256=observed_sha256)
        if observed_path is not None
        else None
    )

    primary_cfg = SimConfig(name="primary")
    sensitivity_configs = (
        SimConfig(
            name="strict_fill_and_stop_limit",
            entry_fill_mode="strict_trade_through_at_limit",
            stop_fill_mode="stop_limit_conservative",
        ),
        SimConfig(name="no_be30", use_be30=False),
        SimConfig(name="no_cooldown", post_stop_cooldown_minutes=0),
    )
    sensitivity_policies = (
        "actual_recorded",
        "accepted_reproduced",
        "accepted_long_only",
        "accepted_long_rr_ge_050",
        "accepted_rank_gain_usd",
        "all_funded_composite_rank",
    )

    cohorts: dict[str, Any] = {}
    for proto in (PROTOCOL_V49, PROTOCOL_V47):
        if proto in by_protocol:
            cohorts[proto] = evaluate_cohort(
                proto,
                by_protocol[proto],
                bars,
                primary_cfg,
                sensitivity_configs,
                sensitivity_policies,
                observed_tape=observed_tape,
            )

    all_props_loaded = [p for clist in by_protocol.values() for c in clist for p in c.proposals]
    inputs_meta: dict[str, Any] = {
        "decisions_sha256": dec_digest,
        "ohlcv_sha256": ohlcv_digest,
        "universe": universe,
        "bar_count": len(bars),
        "protocols": {k: len(v) for k, v in sorted(by_protocol.items())},
        "proposal_ids_present": bool(all_props_loaded) and all(bool(p.proposal_id) for p in all_props_loaded),
        "proposal_qualification_present": bool(all_props_loaded)
        and all(p.judgment_supported is not None for p in all_props_loaded),
    }
    if observed_tape is not None:
        inputs_meta["observed_sha256"] = observed_tape.sha256

    return {
        "schema_version": "bayn.jev-selection-counterfactual-report.v1",
        "evidence_classification": {
            "is_simulated_proxy": True,
            "is_executable_or_realized_earnings": False,
            "outcome_calibration_applied": False,
            "observed_tape_reconciled": observed_tape is not None,
            "warning": SIMULATED_PROXY_WARNING,
        },
        "fee_schedule_label": FEE_SCHEDULE_LABEL,
        "inputs": inputs_meta,
        "primary_config": {**asdict(primary_cfg), "stress_bps_per_side": list(primary_cfg.stress_bps_per_side)},
        "sensitivity_configs": [
            {**asdict(c), "stress_bps_per_side": list(c.stress_bps_per_side)} for c in sensitivity_configs
        ],
        "limitations": list(DATA_LIMITATIONS),
        "cohorts": cohorts,
    }


def _main(argv: Sequence[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Causal Jev selection & qualification counterfactual replay")
    parser.add_argument("--decisions", type=Path, required=True, help="Path to sanitized decisions.ndjson")
    parser.add_argument("--decisions-sha256", type=str, default=None, help="Expected SHA-256 of decisions.ndjson")
    parser.add_argument("--ohlcv", type=Path, required=True, help="Path to ohlcv.json")
    parser.add_argument("--ohlcv-sha256", type=str, default=None, help="Expected SHA-256 of ohlcv.json")
    parser.add_argument(
        "--observed",
        type=Path,
        default=None,
        help="Optional path to sanitized observed.json for settled-ledger calibration",
    )
    parser.add_argument(
        "--observed-sha256",
        type=str,
        default=None,
        help="Expected SHA-256 of observed.json (requires --observed)",
    )
    parser.add_argument("--output", type=Path, required=True, help="Destination JSON report path (outside git)")
    args = parser.parse_args(argv)

    report = run_analysis(
        args.decisions,
        args.ohlcv,
        decisions_sha256=args.decisions_sha256,
        ohlcv_sha256=args.ohlcv_sha256,
        observed_path=args.observed,
        observed_sha256=args.observed_sha256,
    )
    args.output.parent.mkdir(parents=True, exist_ok=True)
    args.output.write_text(json.dumps(report, indent=2, sort_keys=True) + "\n", encoding="utf-8")
    return 0


if __name__ == "__main__":
    sys.exit(_main())
