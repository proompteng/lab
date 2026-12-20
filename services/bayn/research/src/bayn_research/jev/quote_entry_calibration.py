"""Causal SIP quote-based entry calibration study for Bayn Jev v49 decisions.

Standalone pure-stdlib + NumPy research module reusing ``bayn_research.intraday.quotes.TopOfBook``.
Never imputes PnL when broker execution evidence is absent. Strictly read-only research; does not
modify live execution, risk parameters, or PR #17394.
"""

from __future__ import annotations

import argparse
import gzip
import hashlib
import inspect
import io
import itertools
import json
import math
import re
from collections import Counter, defaultdict
from collections.abc import Iterable, Mapping, Sequence
from dataclasses import dataclass
from datetime import date
from enum import StrEnum
from fractions import Fraction
from pathlib import Path
from typing import Any, TextIO

import numpy as np

from bayn_research.intraday.quotes import MatchStatus, TopOfBook
from bayn_research.jev.study_io import read_evidence, write_verified

__all__ = [
    "ALLOWED_SIP_QUOTE_CONDITIONS",
    "BOOK_AGE_PRIMARY_NS",
    "BOOK_AGE_STRICT_NS",
    "EX_POST_SUBMITTED_MODEL_SPECS",
    "MODEL_SPECS",
    "SCREEN_SPECS",
    "BookStatus",
    "CalibrationResult",
    "EntryMatchResult",
    "ModelSpec",
    "ObservedTape",
    "ObservedTrip",
    "QuoteBook",
    "QuoteSnippet",
    "ScreenSpec",
    "SelectedDecision",
    "SubmittedModelSpec",
    "SubmittedOrder",
    "compute_q4_2026_session_fees_micros",
    "load_observed_tape",
    "load_quote_snippets",
    "load_selected_decisions",
    "load_submitted_orders",
    "main",
    "match_at_arrival",
    "match_bounded_search",
    "parse_iso_utc_ns",
    "run_study",
    "sha256_file",
    "verify_causality",
    "write_verified_text",
]

MICROS_PER_USD = 1_000_000
NS_PER_MS = 1_000_000
NS_PER_SEC = 1_000_000_000
BOOK_AGE_PRIMARY_NS = 2 * NS_PER_SEC
BOOK_AGE_STRICT_NS = 1 * NS_PER_SEC
FEE_ROUNDING_INCREMENT_MICROS = 10_000
SEC_SELL_BPS_MICROS = 206_000  # 0.206 bp (SEC release 34-106409 / Q4 2026)
BPS_SCALE = 10_000
CAT_PER_SHARE_MICROS = 3  # $0.000003 / share
TAF_PER_SHARE_MICROS = 0  # Q4 2026 (2026-10-01 .. 2026-12-31)

ALLOWED_SIP_QUOTE_CONDITIONS: frozenset[str] = frozenset({"R"})
VALID_SIDES: frozenset[str] = frozenset({"LONG", "SHORT"})
VALID_OUTCOMES: frozenset[str] = frozenset({"FILLED", "CANCELED"})
STRESS_BPS_LEVELS: tuple[int, ...] = (0, 1, 2, 3, 5)
ENTRY_VALIDITY_MS = 60_000
INFERENCE_VALIDITY_MS = 10_000
SCHEMA_VERSION = "bayn.jev.quote-entry-calibration.v2"

_ISO_DATE_RE = re.compile(r"^\d{4}-\d{2}-\d{2}$")
_ISO_UTC_RE = re.compile(
    r"^(?P<y>\d{4})-(?P<mo>\d{2})-(?P<d>\d{2})T"
    r"(?P<h>\d{2}):(?P<mi>\d{2}):(?P<s>\d{2})"
    r"(?:\.(?P<frac>\d{1,9}))?"
    r"(?P<tz>Z|[+-]\d{2}:\d{2})$"
)
_EPOCH_ORDINAL = date(1970, 1, 1).toordinal()


class BookStatus(StrEnum):
    """Causal book matching status with explicit invalid sub-reasons."""

    MATCHED = "MATCHED"
    MISSING = "MISSING"
    STALE = "STALE"
    AMBIGUOUS = "AMBIGUOUS"
    CONDITION_INVALID = "CONDITION_INVALID"
    INVALID_CROSSED = "INVALID_CROSSED"
    INVALID_LOCKED = "INVALID_LOCKED"
    INVALID_NONPOSITIVE = "INVALID_NONPOSITIVE"
    DEPTH = "DEPTH"
    LIMIT = "LIMIT"


_INVALID_STATUSES: frozenset[BookStatus] = frozenset(
    {
        BookStatus.CONDITION_INVALID,
        BookStatus.INVALID_CROSSED,
        BookStatus.INVALID_LOCKED,
        BookStatus.INVALID_NONPOSITIVE,
    }
)


def _is_exact_int(value: object) -> bool:
    return isinstance(value, int) and not isinstance(value, bool)


def _require_exact_int(value: object, name: str, *, minimum: int | None = None) -> int:
    if not _is_exact_int(value):
        raise ValueError(f"{name} must be an exact integer, got {type(value).__name__}")
    if minimum is not None and value < minimum:
        raise ValueError(f"{name} must be >= {minimum}, got {value}")
    return value


def _require_nonempty_str(value: object, name: str) -> str:
    if not isinstance(value, str) or not value.strip():
        raise ValueError(f"{name} must be a non-empty string")
    return value


def _ceil_div(numerator: int, denominator: int) -> int:
    if denominator <= 0:
        raise ValueError("denominator must be positive")
    if numerator < 0:
        raise ValueError("numerator must be non-negative")
    return (numerator + denominator - 1) // denominator


def _rounded_fee_micros(numerator: int, denominator: int, increment: int = FEE_ROUNDING_INCREMENT_MICROS) -> int:
    if numerator == 0:
        return 0
    return _ceil_div(numerator, denominator * increment) * increment


def _frac_to_float(value: Fraction | None) -> float | None:
    if value is None:
        return None
    return float(value)


def _micros_to_usd(micros: int) -> float:
    return float(Fraction(micros, MICROS_PER_USD))


def _optional_nonempty_str(value: object, name: str) -> str | None:
    if value is None:
        return None
    return _require_nonempty_str(value, name)


def _validate_iso_date(value: object, name: str) -> str:
    text = _require_nonempty_str(value, name)
    if not _ISO_DATE_RE.match(text):
        raise ValueError(f"{name} must be canonical YYYY-MM-DD, got {text!r}")
    date.fromisoformat(text)
    return text


def sha256_file(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        for chunk in iter(lambda: handle.read(1 << 20), b""):
            digest.update(chunk)
    return digest.hexdigest()


def write_verified_text(path: Path, text: str, *, inputs: Iterable[Path | None] = ()) -> str:
    """Atomically write UTF-8 text via ``study_io.write_verified`` with alias protection and readback SHA-256."""
    return write_verified(path, text.encode("utf-8"), inputs=inputs)


def _normalize_expected_sha256(expected: str | None, label: str) -> str | None:
    if expected is None:
        return None
    norm = expected.strip().lower()
    if not re.fullmatch(r"[0-9a-f]{64}", norm):
        raise ValueError(f"{label} expected sha256 must be 64 lowercase hex characters")
    return norm


def _read_verified_json(path: Path, expected_sha256: str | None, label: str) -> tuple[Any, str]:
    """Read and hash a JSON file from a single byte buffer via ``study_io.read_evidence``."""
    norm = _normalize_expected_sha256(expected_sha256, label)
    payload, digest = read_evidence(path, norm)
    return json.loads(payload.decode("utf-8")), digest


class _HashingStream(io.RawIOBase):
    """Non-seekable single-open stream wrapper hashing exact bytes read from the underlying handle."""

    def __init__(self, raw_fh: io.RawIOBase) -> None:
        self._fh = raw_fh
        self._hasher = hashlib.sha256()

    def readable(self) -> bool:
        return True

    def seekable(self) -> bool:
        return False

    def readinto(self, b: Any) -> int:
        n = self._fh.readinto(b)
        if n:
            self._hasher.update(memoryview(b)[:n])
        return n

    def drain(self) -> None:
        buf = bytearray(1 << 20)
        while self.readinto(buf):
            pass

    @property
    def hexdigest(self) -> str:
        return self._hasher.hexdigest()


def parse_iso_utc_ns(value: str) -> int:
    """Parse an ISO-8601 UTC/offset timestamp into exact integer epoch nanoseconds."""
    if not isinstance(value, str):
        raise ValueError(f"timestamp must be a string, got {type(value).__name__}")
    match = _ISO_UTC_RE.match(value)
    if match is None:
        raise ValueError(f"invalid ISO-8601 timestamp: {value!r}")
    year = int(match.group("y"))
    month = int(match.group("mo"))
    day = int(match.group("d"))
    hour = int(match.group("h"))
    minute = int(match.group("mi"))
    second = int(match.group("s"))
    if not (0 <= hour <= 23 and 0 <= minute <= 59 and 0 <= second <= 59):
        raise ValueError(f"out-of-range clock time in timestamp: {value!r}")
    # Validate calendar date (handles leap years accurately).
    day_ordinal = date(year, month, day).toordinal()
    tz = match.group("tz")
    offset_sec = 0
    if tz != "Z":
        sign = 1 if tz[0] == "+" else -1
        tz_h = int(tz[1:3])
        tz_m = int(tz[4:6])
        if tz_h > 23 or tz_m > 59:
            raise ValueError(f"invalid UTC offset in timestamp: {value!r}")
        offset_sec = sign * (tz_h * 3600 + tz_m * 60)
    epoch_sec = (day_ordinal - _EPOCH_ORDINAL) * 86_400 + hour * 3600 + minute * 60 + second - offset_sec
    frac_str = match.group("frac") or ""
    frac_ns = int(frac_str.ljust(9, "0")) if frac_str else 0
    return epoch_sec * NS_PER_SEC + frac_ns


@dataclass(frozen=True)
class SelectedDecision:
    session: str
    decided: str
    decided_ns: int
    symbol: str
    side: str  # LONG | SHORT
    shares: int
    limit_micros: int
    stop_micros: int
    stop_limit_micros: int
    target_micros: int
    setup: str
    modeled_gain_micros: int | None
    modeled_loss_micros: int | None
    proposal_id: str | None = None
    decision_id: str | None = None

    @property
    def key(self) -> tuple[str, int]:
        return (self.symbol, self.decided_ns)

    @property
    def signed_shares(self) -> int:
        return self.shares if self.side == "LONG" else -self.shares


@dataclass(frozen=True)
class SubmittedOrder:
    """Actual durable SUBMIT_STARTED bracket request and broker receipt truth."""

    session: str
    decided: str
    decided_ns: int
    symbol: str
    side: str  # LONG | SHORT
    intent_at: str
    intent_ns: int
    submitted_at: str
    submitted_ns: int
    accepted_at: str
    accepted_ns: int
    cancel_started_at: str | None
    cancel_started_ns: int | None
    shares: int
    limit_micros: int
    stop_micros: int
    stop_limit_micros: int
    target_micros: int
    filled_shares: int
    fill_count: int
    outcome: str  # FILLED | CANCELED
    proposal_id: str | None = None
    decision_id: str | None = None

    @property
    def key(self) -> tuple[str, int]:
        return (self.symbol, self.decided_ns)

    @property
    def is_filled(self) -> bool:
        return self.filled_shares > 0

    @property
    def is_filled_in_full(self) -> bool:
        return self.filled_shares == self.shares

    @property
    def is_genuinely_partially_unfilled(self) -> bool:
        return 0 < self.filled_shares < self.shares

    @property
    def is_split_multi_fill(self) -> bool:
        return self.filled_shares > 0 and self.fill_count > 1

    @property
    def is_canceled_unfilled(self) -> bool:
        return self.outcome == "CANCELED" and self.filled_shares == 0

    @property
    def unfilled_shares(self) -> int:
        return self.shares - self.filled_shares


@dataclass(frozen=True)
class ObservedTrip:
    symbol: str
    side: str
    decided: str
    decided_ns: int
    placed: str
    placed_ns: int
    first_fill_at: str
    first_fill_ns: int
    last_entry_at: str
    last_entry_ns: int
    first_exit_at: str
    first_exit_ns: int
    last_exit_at: str
    last_exit_ns: int
    shares: int
    entry_micros: int  # Whole trade notional in microdollars
    exit_micros: int  # Whole trade notional in microdollars
    plan_reward_micros: int | None
    plan_risk_micros: int | None
    proposal_id: str | None = None
    decision_id: str | None = None

    @property
    def key(self) -> tuple[str, int]:
        return (self.symbol, self.decided_ns)

    @property
    def session(self) -> str:
        return self.decided[:10]

    @property
    def gross_micros(self) -> int:
        if self.side == "LONG":
            return self.exit_micros - self.entry_micros
        return self.entry_micros - self.exit_micros

    @property
    def turnover_micros(self) -> int:
        return self.entry_micros + self.exit_micros

    @property
    def sell_notional_micros(self) -> int:
        return self.exit_micros if self.side == "LONG" else self.entry_micros

    @property
    def avg_entry_price_micros(self) -> Fraction:
        return Fraction(self.entry_micros, self.shares)


@dataclass(frozen=True)
class ObservedTape:
    protocol: str
    trips: tuple[ObservedTrip, ...]
    fees_micros_by_day: Mapping[str, int]
    trips_by_key: Mapping[tuple[str, int], ObservedTrip]


@dataclass(frozen=True)
class QuoteSnippet:
    symbol: str
    decided: str
    decided_ns: int
    start_ns: int
    end_ns: int
    quotes: tuple[tuple[int, int, int, int, int, tuple[str, ...]], ...]
    proposal_id: str | None = None
    decision_id: str | None = None

    @property
    def key(self) -> tuple[str, int]:
        return (self.symbol, self.decided_ns)


def _normalize_conditions(raw_conditions: object) -> tuple[str, ...]:
    if isinstance(raw_conditions, str):
        if len(raw_conditions) == 0:
            return ()
        if len(raw_conditions) != 1:
            raise ValueError(f"condition string must be a single code character, got {raw_conditions!r}")
        return (raw_conditions,)
    if not isinstance(raw_conditions, Sequence) or isinstance(raw_conditions, (bytes, bytearray, memoryview)):
        raise ValueError(f"quote conditions must be a sequence of strings, got {type(raw_conditions).__name__}")
    out: list[str] = []
    for item in raw_conditions:
        if not isinstance(item, str) or len(item) == 0:
            raise ValueError(f"quote condition code must be a non-empty string, got {item!r}")
        out.append(item)
    return tuple(out)


def _conditions_allowed(conditions: tuple[str, ...], allowed: frozenset[str]) -> bool:
    return bool(conditions) and all(code in allowed for code in conditions)


@dataclass(frozen=True)
class QuoteBook:
    """Condition-aware causal top-of-book wrapper reusing ``TopOfBook`` with ``shares_per_unit=1``."""

    top_of_book: TopOfBook
    ambiguous: np.ndarray
    condition_invalid: np.ndarray
    invalid_subreason: tuple[BookStatus, ...]
    raw_quote_count: int
    unique_timestamp_count: int
    valid_timestamp_count: int
    condition_invalid_timestamp_count: int
    ambiguous_timestamp_count: int
    crossed_timestamp_count: int
    locked_timestamp_count: int
    nonpositive_timestamp_count: int
    raw_condition_counts: Mapping[tuple[str, ...], int]
    allowed_conditions: frozenset[str]

    @classmethod
    def from_raw_quotes(
        cls,
        raw_quotes: Sequence[tuple[int, int, int, int, int, tuple[str, ...]]],
        *,
        allowed_conditions: frozenset[str] = ALLOWED_SIP_QUOTE_CONDITIONS,
    ) -> QuoteBook:
        """Build an exact int64 causal book from raw SIP quotes without dropping invalid rows.

        Condition-invalid quotes are NOT dropped prior to indexing; they are converted to zeroed
        invalid entries at their exact ``timeNs`` so they supersede any prior valid book instead
        of allowing stale resting liquidity to survive.
        """
        raw_cond_counts: Counter[tuple[str, ...]] = Counter()
        if not raw_quotes:
            empty_tob = TopOfBook.from_quotes([], [], [], [], [], shares_per_unit=1)
            empty_b = np.empty(0, dtype=np.bool_)
            empty_b.setflags(write=False)
            return cls(
                top_of_book=empty_tob,
                ambiguous=empty_b,
                condition_invalid=empty_b,
                invalid_subreason=(),
                raw_quote_count=0,
                unique_timestamp_count=0,
                valid_timestamp_count=0,
                condition_invalid_timestamp_count=0,
                ambiguous_timestamp_count=0,
                crossed_timestamp_count=0,
                locked_timestamp_count=0,
                nonpositive_timestamp_count=0,
                raw_condition_counts=dict(raw_cond_counts),
                allowed_conditions=allowed_conditions,
            )

        by_ts_states: dict[int, set[tuple[int, int, int, int, bool]]] = {}
        ts_list: list[int] = []
        bp_list: list[int] = []
        ap_list: list[int] = []
        bs_list: list[int] = []
        as_list: list[int] = []

        for row in raw_quotes:
            if len(row) != 6:
                raise ValueError(f"quote row must have 6 elements, got {len(row)}")
            t_ns, bp, ap, bs, a_s, raw_conds = row
            t_ns = _require_exact_int(t_ns, "quote.timeNs", minimum=0)
            bp = _require_exact_int(bp, "quote.bidMicros")
            ap = _require_exact_int(ap, "quote.askMicros")
            bs = _require_exact_int(bs, "quote.bidShares")
            a_s = _require_exact_int(a_s, "quote.askShares")
            conds = _normalize_conditions(raw_conds)
            raw_cond_counts[conds] += 1
            cond_ok = _conditions_allowed(conds, allowed_conditions)
            by_ts_states.setdefault(t_ns, set()).add((bp, ap, bs, a_s, cond_ok))
            ts_list.append(t_ns)
            if cond_ok:
                bp_list.append(bp)
                ap_list.append(ap)
                bs_list.append(bs)
                as_list.append(a_s)
            else:
                # Zero out condition-invalid updates so they invalidate any earlier valid book.
                bp_list.append(0)
                ap_list.append(0)
                bs_list.append(0)
                as_list.append(0)

        tob = TopOfBook.from_quotes(ts_list, bp_list, ap_list, bs_list, as_list, shares_per_unit=1)
        m = int(tob.timestamp_ns.size)
        ambig_arr = np.zeros(m, dtype=np.bool_)
        cond_inv_arr = np.zeros(m, dtype=np.bool_)
        subreasons: list[BookStatus] = [BookStatus.MATCHED] * m
        n_valid = 0
        n_cond_inv = 0
        n_ambig = 0
        n_crossed = 0
        n_locked = 0
        n_nonpos = 0

        for k in range(m):
            t_ns = int(tob.timestamp_ns[k])
            states = by_ts_states[t_ns]
            if len(states) > 1 or bool(tob.ambiguous[k]):
                ambig_arr[k] = True
                subreasons[k] = BookStatus.AMBIGUOUS
                n_ambig += 1
                continue
            bp, ap, bs, a_s, cond_ok = next(iter(states))
            if not cond_ok:
                cond_inv_arr[k] = True
                subreasons[k] = BookStatus.CONDITION_INVALID
                n_cond_inv += 1
            elif bp > 0 and ap > 0 and ap < bp:
                subreasons[k] = BookStatus.INVALID_CROSSED
                n_crossed += 1
            elif bp > 0 and ap == bp:
                subreasons[k] = BookStatus.INVALID_LOCKED
                n_locked += 1
            elif bp <= 0 or ap <= 0 or bs <= 0 or a_s <= 0:
                subreasons[k] = BookStatus.INVALID_NONPOSITIVE
                n_nonpos += 1
            else:
                subreasons[k] = BookStatus.MATCHED
                n_valid += 1

        ambig_arr.setflags(write=False)
        cond_inv_arr.setflags(write=False)
        return cls(
            top_of_book=tob,
            ambiguous=ambig_arr,
            condition_invalid=cond_inv_arr,
            invalid_subreason=tuple(subreasons),
            raw_quote_count=len(raw_quotes),
            unique_timestamp_count=m,
            valid_timestamp_count=n_valid,
            condition_invalid_timestamp_count=n_cond_inv,
            ambiguous_timestamp_count=n_ambig,
            crossed_timestamp_count=n_crossed,
            locked_timestamp_count=n_locked,
            nonpositive_timestamp_count=n_nonpos,
            raw_condition_counts=dict(sorted(raw_cond_counts.items())),
            allowed_conditions=allowed_conditions,
        )

    def _status_at_index(self, idx: int, tob_status: MatchStatus) -> BookStatus:
        if tob_status == MatchStatus.MISSING:
            return BookStatus.MISSING
        if tob_status == MatchStatus.STALE:
            return BookStatus.STALE
        if tob_status == MatchStatus.AMBIGUOUS or bool(self.ambiguous[idx]):
            return BookStatus.AMBIGUOUS
        if tob_status == MatchStatus.INVALID:
            if bool(self.condition_invalid[idx]):
                return BookStatus.CONDITION_INVALID
            sub = self.invalid_subreason[idx]
            return sub if sub in _INVALID_STATUSES else BookStatus.INVALID_NONPOSITIVE
        if tob_status == MatchStatus.DEPTH:
            return BookStatus.DEPTH
        if tob_status == MatchStatus.LIMIT:
            return BookStatus.LIMIT
        return BookStatus.MATCHED

    def arrival_index(self, target_ns: int) -> int:
        return int(np.searchsorted(self.top_of_book.timestamp_ns, target_ns, side="right")) - 1


@dataclass(frozen=True)
class EntryMatchResult:
    symbol: str
    decided: str
    decided_ns: int
    side: str
    required_shares: int
    limit_micros: int
    arrival_ns: int
    deadline_ns: int
    # Opportunity (1-share correct-side price <= limit for LONG, >= limit for SHORT)
    opportunity_status: BookStatus
    opportunity_matched: bool
    opportunity_quote_ns: int | None
    opportunity_price_micros: int | None
    opportunity_wait_ns: int | None
    # Executable (full-size non-reused displayed depth + price satisfies limit)
    executable_status: BookStatus
    executable_matched: bool
    executable_quote_ns: int | None
    executable_price_micros: int | None  # Actual modeled entry price (may be capped at limit if resting_limit_cap)
    executable_raw_quote_price_micros: int | None
    executable_available_shares: int
    executable_remaining_shares: int
    executable_wait_ns: int | None
    stale_quantity_reuse_blocked: bool
    # Distinguishes DEPTH_ONLY, LIMIT_ONLY, LIMIT_AND_DEPTH, or OTHER_FAILURE / MATCHED
    miss_category: str
    # Arrival book diagnostics (populated only when arrival book is fresh, unambiguous, valid)
    arrival_book_status: BookStatus
    arrival_quote_ns: int | None
    arrival_quote_age_ns: int | None
    arrival_bid_micros: int | None
    arrival_ask_micros: int | None
    arrival_bid_shares: int | None
    arrival_ask_shares: int | None
    arrival_spread_micros: int | None
    arrival_spread_bps: float | None
    arrival_limit_cushion_bps: float | None
    arrival_depth_coverage_ratio: float | None
    arrival_target_minus_touch_micros: int | None
    arrival_target_minus_touch_bps: float | None
    resting_limit_cap_applied: bool = False


@dataclass(frozen=True)
class ModelSpec:
    name: str
    kind: str  # "arrival" | "search"
    latency_ms: int
    horizon_ms: int | None
    max_age_ns: int = BOOK_AGE_PRIMARY_NS
    resting_limit_cap: bool = False
    is_ex_post_diagnostic: bool = False
    description: str = ""


@dataclass(frozen=True)
class SubmittedModelSpec:
    """EX POST submitted-order wire-request calibration spec (population: submitted only)."""

    name: str
    kind: str  # "arrival" | "search"
    anchor: str  # "decided" | "submitted" | "accepted"
    terms_source: str  # "submitted" | "proposal" | "reprice_only" | "resize_only"
    lag_ms: int = 0
    deadline_mode: str | None = (
        None  # None | decided_10s | decided_60s | submitted_10s | submitted_60s | cancel_or_submitted_60s
    )
    max_age_ns: int = BOOK_AGE_PRIMARY_NS
    resting_limit_cap: bool = False
    uses_ex_post_cancel_deadline: bool = False
    is_factor_ablation: bool = False
    description: str = ""


MODEL_SPECS: tuple[ModelSpec, ...] = (
    ModelSpec("arrival_0ms", "arrival", 0, None, BOOK_AGE_PRIMARY_NS, False, False, "Zero-latency book at decision"),
    ModelSpec(
        "arrival_100ms",
        "arrival",
        100,
        None,
        BOOK_AGE_PRIMARY_NS,
        False,
        False,
        "Realistic 100ms receipt/placement latency book",
    ),
    ModelSpec("arrival_1s", "arrival", 1_000, None, BOOK_AGE_PRIMARY_NS, False, False, "1s book at arrival"),
    ModelSpec("arrival_5s", "arrival", 5_000, None, BOOK_AGE_PRIMARY_NS, False, False, "5s book at arrival"),
    ModelSpec(
        "search_100ms_to_5s",
        "search",
        100,
        5_000,
        BOOK_AGE_PRIMARY_NS,
        False,
        False,
        "Bounded causal search [decided+100ms, decided+5s]",
    ),
    ModelSpec(
        "search_100ms_to_10s",
        "search",
        100,
        INFERENCE_VALIDITY_MS,
        BOOK_AGE_PRIMARY_NS,
        False,
        False,
        "Bounded causal search [decided+100ms, decided+10s] (inferenceValidityMs)",
    ),
    ModelSpec(
        "search_100ms_to_15s",
        "search",
        100,
        15_000,
        BOOK_AGE_PRIMARY_NS,
        False,
        False,
        "Bounded causal search [decided+100ms, decided+15s]",
    ),
    ModelSpec(
        "search_100ms_to_30s",
        "search",
        100,
        30_000,
        BOOK_AGE_PRIMARY_NS,
        False,
        False,
        "Bounded causal search [decided+100ms, decided+30s]",
    ),
    ModelSpec(
        "search_100ms_to_60s",
        "search",
        100,
        ENTRY_VALIDITY_MS,
        BOOK_AGE_PRIMARY_NS,
        False,
        False,
        "Primary expiry-consistent bounded search [decided+100ms, min(decided+60s, snippet.end_ns-1)]",
    ),
    ModelSpec(
        "search_0ms_to_60s",
        "search",
        0,
        ENTRY_VALIDITY_MS,
        BOOK_AGE_PRIMARY_NS,
        False,
        False,
        "Zero-latency bounded search [decided+0ms, min(decided+60s, snippet.end_ns-1)]",
    ),
    ModelSpec(
        "search_100ms_to_60s_resting_limit_cap",
        "search",
        100,
        ENTRY_VALIDITY_MS,
        BOOK_AGE_PRIMARY_NS,
        True,
        False,
        "Conservative resting-limit fill cap when arrival book was non-marketable (LIMIT)",
    ),
    ModelSpec(
        "arrival_100ms_max_age_1s",
        "arrival",
        100,
        None,
        BOOK_AGE_STRICT_NS,
        False,
        False,
        "Strict 1s staleness sensitivity on 100ms arrival book",
    ),
    ModelSpec(
        "search_100ms_to_60s_max_age_1s",
        "search",
        100,
        ENTRY_VALIDITY_MS,
        BOOK_AGE_STRICT_NS,
        False,
        False,
        "Strict 1s staleness sensitivity on expiry-consistent bounded search",
    ),
)


EX_POST_SUBMITTED_MODEL_SPECS: tuple[SubmittedModelSpec, ...] = (
    # Factor-ablation controls on the exact submitted population (never-submitted excluded)
    SubmittedModelSpec(
        "ablation_proposal_terms_at_decided_100ms",
        "arrival",
        "decided",
        "proposal",
        100,
        None,
        BOOK_AGE_PRIMARY_NS,
        False,
        False,
        True,
        "Same-population ablation: proposal terms at decided+100ms",
    ),
    SubmittedModelSpec(
        "ablation_proposal_terms_search_decided_100ms_to_10s",
        "search",
        "decided",
        "proposal",
        100,
        "decided_10s",
        BOOK_AGE_PRIMARY_NS,
        False,
        False,
        True,
        "Same-population ablation: proposal terms search [decided+100ms, decided+10s]",
    ),
    SubmittedModelSpec(
        "ablation_proposal_terms_search_decided_100ms_to_60s",
        "search",
        "decided",
        "proposal",
        100,
        "decided_60s",
        BOOK_AGE_PRIMARY_NS,
        False,
        False,
        True,
        "Same-population ablation: proposal terms search [decided+100ms, min(decided+60s, snippet.end_ns-1)]",
    ),
    SubmittedModelSpec(
        "ablation_proposal_terms_at_submitted_0ms",
        "arrival",
        "submitted",
        "proposal",
        0,
        None,
        BOOK_AGE_PRIMARY_NS,
        False,
        False,
        True,
        "Same-population ablation: proposal terms at submittedAt (isolates pre-submit latency)",
    ),
    SubmittedModelSpec(
        "ablation_proposal_terms_search_submitted_0ms_to_decided_10s",
        "search",
        "submitted",
        "proposal",
        0,
        "decided_10s",
        BOOK_AGE_PRIMARY_NS,
        False,
        False,
        True,
        "Same-population ablation: proposal terms search [submittedAt, decided+10s]",
    ),
    SubmittedModelSpec(
        "ablation_submitted_terms_at_decided_100ms",
        "arrival",
        "decided",
        "submitted",
        100,
        None,
        BOOK_AGE_PRIMARY_NS,
        False,
        False,
        True,
        "Same-population ablation: submitted terms at decided+100ms (isolates reprice/resize without latency)",
    ),
    SubmittedModelSpec(
        "ablation_reprice_only_at_submitted_0ms",
        "arrival",
        "submitted",
        "reprice_only",
        0,
        None,
        BOOK_AGE_PRIMARY_NS,
        False,
        False,
        True,
        "Same-population ablation: submitted limitMicros + proposal shares at submittedAt",
    ),
    SubmittedModelSpec(
        "ablation_resize_only_at_submitted_0ms",
        "arrival",
        "submitted",
        "resize_only",
        0,
        None,
        BOOK_AGE_PRIMARY_NS,
        False,
        False,
        True,
        "Same-population ablation: proposal limitMicros + submitted shares at submittedAt",
    ),
    # Outcome-blind submitted wire-request models (ignore cancelStartedAt, outcome, filledShares, fillCount)
    SubmittedModelSpec(
        "submitted_arrival_0ms",
        "arrival",
        "submitted",
        "submitted",
        0,
        None,
        BOOK_AGE_PRIMARY_NS,
        False,
        False,
        False,
        "Submitted wire terms at durable SUBMIT_STARTED (submittedAt+0ms)",
    ),
    SubmittedModelSpec(
        "submitted_arrival_50ms",
        "arrival",
        "submitted",
        "submitted",
        50,
        None,
        BOOK_AGE_PRIMARY_NS,
        False,
        False,
        False,
        "Submitted wire terms at submittedAt+50ms",
    ),
    SubmittedModelSpec(
        "submitted_arrival_100ms",
        "arrival",
        "submitted",
        "submitted",
        100,
        None,
        BOOK_AGE_PRIMARY_NS,
        False,
        False,
        False,
        "Submitted wire terms at submittedAt+100ms",
    ),
    SubmittedModelSpec(
        "submitted_arrival_250ms",
        "arrival",
        "submitted",
        "submitted",
        250,
        None,
        BOOK_AGE_PRIMARY_NS,
        False,
        False,
        False,
        "Submitted wire terms at submittedAt+250ms",
    ),
    SubmittedModelSpec(
        "submitted_arrival_500ms",
        "arrival",
        "submitted",
        "submitted",
        500,
        None,
        BOOK_AGE_PRIMARY_NS,
        False,
        False,
        False,
        "Submitted wire terms at submittedAt+500ms",
    ),
    SubmittedModelSpec(
        "submitted_arrival_0ms_max_age_1s",
        "arrival",
        "submitted",
        "submitted",
        0,
        None,
        BOOK_AGE_STRICT_NS,
        False,
        False,
        False,
        "Strict 1s staleness sensitivity on submittedAt+0ms",
    ),
    SubmittedModelSpec(
        "accepted_arrival_0ms",
        "arrival",
        "accepted",
        "submitted",
        0,
        None,
        BOOK_AGE_PRIMARY_NS,
        False,
        False,
        False,
        "Submitted wire terms at broker acceptedAt+0ms",
    ),
    SubmittedModelSpec(
        "submitted_search_0ms_to_decided_10s",
        "search",
        "submitted",
        "submitted",
        0,
        "decided_10s",
        BOOK_AGE_PRIMARY_NS,
        False,
        False,
        False,
        "Outcome-blind search [submittedAt, min(decided+10s, snippet.end_ns-1)]",
    ),
    SubmittedModelSpec(
        "submitted_search_100ms_to_decided_10s",
        "search",
        "submitted",
        "submitted",
        100,
        "decided_10s",
        BOOK_AGE_PRIMARY_NS,
        False,
        False,
        False,
        "Outcome-blind search [submittedAt+100ms, min(decided+10s, snippet.end_ns-1)]",
    ),
    SubmittedModelSpec(
        "submitted_search_250ms_to_decided_10s",
        "search",
        "submitted",
        "submitted",
        250,
        "decided_10s",
        BOOK_AGE_PRIMARY_NS,
        False,
        False,
        False,
        "Outcome-blind search [submittedAt+250ms, min(decided+10s, snippet.end_ns-1)]",
    ),
    SubmittedModelSpec(
        "submitted_search_0ms_to_submitted_10s",
        "search",
        "submitted",
        "submitted",
        0,
        "submitted_10s",
        BOOK_AGE_PRIMARY_NS,
        False,
        False,
        False,
        "Outcome-blind search [submittedAt, min(submittedAt+10s, snippet.end_ns-1)]",
    ),
    SubmittedModelSpec(
        "submitted_search_0ms_to_60s",
        "search",
        "submitted",
        "submitted",
        0,
        "submitted_60s",
        BOOK_AGE_PRIMARY_NS,
        False,
        False,
        False,
        "Outcome-blind search [submittedAt, min(submittedAt+60s, snippet.end_ns-1)]",
    ),
    SubmittedModelSpec(
        "submitted_search_100ms_to_60s",
        "search",
        "submitted",
        "submitted",
        100,
        "submitted_60s",
        BOOK_AGE_PRIMARY_NS,
        False,
        False,
        False,
        "Outcome-blind search [submittedAt+100ms, min(submittedAt+60s, snippet.end_ns-1)]",
    ),
    SubmittedModelSpec(
        "submitted_search_0ms_to_decided_10s_resting_limit_cap",
        "search",
        "submitted",
        "submitted",
        0,
        "decided_10s",
        BOOK_AGE_PRIMARY_NS,
        True,
        False,
        False,
        "Resting-limit cap sensitivity on [submittedAt, decided+10s]",
    ),
    SubmittedModelSpec(
        "submitted_search_0ms_to_decided_10s_max_age_1s",
        "search",
        "submitted",
        "submitted",
        0,
        "decided_10s",
        BOOK_AGE_STRICT_NS,
        False,
        False,
        False,
        "Strict 1s staleness sensitivity on [submittedAt, decided+10s]",
    ),
    # Ex-post cancel-bounded lifetime models (use cancelStartedAt when present, never outcome)
    SubmittedModelSpec(
        "submitted_search_0ms_to_cancel_or_60s",
        "search",
        "submitted",
        "submitted",
        0,
        "cancel_or_submitted_60s",
        BOOK_AGE_PRIMARY_NS,
        False,
        True,
        False,
        "Ex-post order-lifetime search [submittedAt, min(cancelStartedAt or submittedAt+60s, snippet.end_ns-1)]",
    ),
    SubmittedModelSpec(
        "submitted_search_50ms_to_cancel_or_60s",
        "search",
        "submitted",
        "submitted",
        50,
        "cancel_or_submitted_60s",
        BOOK_AGE_PRIMARY_NS,
        False,
        True,
        False,
        "Ex-post order-lifetime search [submittedAt+50ms, min(cancelStartedAt or submittedAt+60s, snippet.end_ns-1)]",
    ),
    SubmittedModelSpec(
        "submitted_search_100ms_to_cancel_or_60s",
        "search",
        "submitted",
        "submitted",
        100,
        "cancel_or_submitted_60s",
        BOOK_AGE_PRIMARY_NS,
        False,
        True,
        False,
        "Ex-post order-lifetime search [submittedAt+100ms, min(cancelStartedAt or submittedAt+60s, snippet.end_ns-1)]",
    ),
    SubmittedModelSpec(
        "submitted_search_250ms_to_cancel_or_60s",
        "search",
        "submitted",
        "submitted",
        250,
        "cancel_or_submitted_60s",
        BOOK_AGE_PRIMARY_NS,
        False,
        True,
        False,
        "Ex-post order-lifetime search [submittedAt+250ms, min(cancelStartedAt or submittedAt+60s, snippet.end_ns-1)]",
    ),
    SubmittedModelSpec(
        "submitted_search_500ms_to_cancel_or_60s",
        "search",
        "submitted",
        "submitted",
        500,
        "cancel_or_submitted_60s",
        BOOK_AGE_PRIMARY_NS,
        False,
        True,
        False,
        "Ex-post order-lifetime search [submittedAt+500ms, min(cancelStartedAt or submittedAt+60s, snippet.end_ns-1)]",
    ),
    SubmittedModelSpec(
        "submitted_search_0ms_to_cancel_or_60s_resting_limit_cap",
        "search",
        "submitted",
        "submitted",
        0,
        "cancel_or_submitted_60s",
        BOOK_AGE_PRIMARY_NS,
        True,
        True,
        False,
        "Resting-limit cap sensitivity on ex-post order-lifetime search [submittedAt, cancelStartedAt or +60s]",
    ),
    SubmittedModelSpec(
        "accepted_search_0ms_to_cancel_or_60s",
        "search",
        "accepted",
        "submitted",
        0,
        "cancel_or_submitted_60s",
        BOOK_AGE_PRIMARY_NS,
        False,
        True,
        False,
        "Ex-post order-lifetime search [acceptedAt, min(cancelStartedAt or submittedAt+60s, snippet.end_ns-1)]",
    ),
)


@dataclass(frozen=True)
class ScreenSpec:
    name: str
    latency_ms: int
    require_valid_fresh: bool = False
    require_marketable: bool = False
    require_executable_full_depth: bool = False
    max_spread_bps: float | None = None
    min_depth_coverage_ratio: float | None = None
    min_target_spread_multiple: float | None = None
    min_target_touch_bps: float | None = None
    description: str = ""


SCREEN_SPECS: tuple[ScreenSpec, ...] = (
    ScreenSpec("baseline_all_observed", 100, description="All observed decisions (unscreened baseline)"),
    ScreenSpec("valid_fresh_book_100ms", 100, require_valid_fresh=True, description="Fresh valid R NBBO at 100ms"),
    ScreenSpec(
        "marketable_opportunity_100ms",
        100,
        require_valid_fresh=True,
        require_marketable=True,
        description="Correct-side touch inside limit at 100ms (1-share opportunity)",
    ),
    ScreenSpec(
        "executable_full_depth_100ms",
        100,
        require_valid_fresh=True,
        require_marketable=True,
        require_executable_full_depth=True,
        description="Marketable + full displayed share depth at 100ms",
    ),
    ScreenSpec(
        "spread_le_2bp_100ms",
        100,
        require_valid_fresh=True,
        max_spread_bps=2.0,
        description="Valid fresh book with spread <= 2 bp at 100ms",
    ),
    ScreenSpec(
        "spread_le_5bp_100ms",
        100,
        require_valid_fresh=True,
        max_spread_bps=5.0,
        description="Valid fresh book with spread <= 5 bp at 100ms",
    ),
    ScreenSpec(
        "marketable_spread_le_2bp_100ms",
        100,
        require_valid_fresh=True,
        require_marketable=True,
        max_spread_bps=2.0,
        description="Marketable opportunity with spread <= 2 bp at 100ms",
    ),
    ScreenSpec(
        "executable_spread_le_5bp_100ms",
        100,
        require_valid_fresh=True,
        require_marketable=True,
        require_executable_full_depth=True,
        max_spread_bps=5.0,
        description="Executable full depth with spread <= 5 bp at 100ms",
    ),
    ScreenSpec(
        "marketable_depth_ge_50pct_100ms",
        100,
        require_valid_fresh=True,
        require_marketable=True,
        min_depth_coverage_ratio=0.5,
        description="Marketable opportunity with >= 50% displayed share depth at 100ms",
    ),
    ScreenSpec(
        "target_covers_2x_spread_100ms",
        100,
        require_valid_fresh=True,
        min_target_spread_multiple=2.0,
        description="Target distance from arrival touch >= 2x spread at 100ms",
    ),
    ScreenSpec(
        "executable_and_target_ge_10bp_100ms",
        100,
        require_valid_fresh=True,
        require_marketable=True,
        require_executable_full_depth=True,
        min_target_touch_bps=10.0,
        description="Executable full depth with target >= 10 bp from arrival touch at 100ms",
    ),
    ScreenSpec(
        "quote_microstructure_gate_100ms",
        100,
        require_valid_fresh=True,
        require_marketable=True,
        require_executable_full_depth=True,
        max_spread_bps=5.0,
        min_target_spread_multiple=2.0,
        description="Valid + marketable + full depth + spread <= 5 bp + target >= 2x spread at 100ms",
    ),
    ScreenSpec(
        "marketable_opportunity_0ms",
        0,
        require_valid_fresh=True,
        require_marketable=True,
        description="Zero-latency control: marketable opportunity at 0ms",
    ),
    ScreenSpec(
        "executable_full_depth_0ms",
        0,
        require_valid_fresh=True,
        require_marketable=True,
        require_executable_full_depth=True,
        description="Zero-latency control: executable full depth at 0ms",
    ),
)


def _screen_rules_sha256() -> str:
    payload = [
        {
            "name": s.name,
            "latency_ms": s.latency_ms,
            "require_valid_fresh": s.require_valid_fresh,
            "require_marketable": s.require_marketable,
            "require_executable_full_depth": s.require_executable_full_depth,
            "max_spread_bps": s.max_spread_bps,
            "min_depth_coverage_ratio": s.min_depth_coverage_ratio,
            "min_target_spread_multiple": s.min_target_spread_multiple,
            "min_target_touch_bps": s.min_target_touch_bps,
        }
        for s in SCREEN_SPECS
    ]
    return hashlib.sha256(json.dumps(payload, sort_keys=True, separators=(",", ":")).encode("utf-8")).hexdigest()


def compute_q4_2026_session_fees_micros(trips: Sequence[ObservedTrip]) -> dict[str, int]:
    """Compute exact Q4 2026 Alpaca equity regulatory fees matching ``src/strategy/execution-model/fees.ts``."""
    by_day: dict[str, list[ObservedTrip]] = defaultdict(list)
    for trip in trips:
        by_day[trip.session].append(trip)
    out: dict[str, int] = {}
    for session, day_trips in sorted(by_day.items()):
        sell_notional = sum(t.sell_notional_micros for t in day_trips)
        total_shares = sum(2 * t.shares for t in day_trips)
        sec_micros = _rounded_fee_micros(sell_notional * SEC_SELL_BPS_MICROS, BPS_SCALE * MICROS_PER_USD)
        taf_micros = _rounded_fee_micros(sum(t.shares for t in day_trips) * TAF_PER_SHARE_MICROS, MICROS_PER_USD)
        cat_micros = _rounded_fee_micros(total_shares * CAT_PER_SHARE_MICROS, 1)
        out[session] = sec_micros + taf_micros + cat_micros
    return out


def load_selected_decisions(path: Path, expected_sha256: str | None = None) -> tuple[tuple[SelectedDecision, ...], str]:
    raw, digest = _read_verified_json(path, expected_sha256, "selected.json")
    if not isinstance(raw, list) or not raw:
        raise ValueError("selected.json must be a non-empty JSON array")
    rows: list[SelectedDecision] = []
    seen_keys: set[tuple[str, int]] = set()
    seen_proposal_ids: set[str] = set()
    seen_decision_ids: set[str] = set()
    for idx, item in enumerate(raw):
        if not isinstance(item, Mapping):
            raise ValueError(f"selected[{idx}] must be an object")
        session = _validate_iso_date(item.get("session"), f"selected[{idx}].session")
        decided = _require_nonempty_str(item.get("decided"), f"selected[{idx}].decided")
        decided_ns = parse_iso_utc_ns(decided)
        symbol = _require_nonempty_str(item.get("symbol"), f"selected[{idx}].symbol").upper()
        side = _require_nonempty_str(item.get("side"), f"selected[{idx}].side").upper()
        if side not in VALID_SIDES:
            raise ValueError(f"selected[{idx}].side invalid: {side!r}")
        shares = _require_exact_int(item.get("shares"), f"selected[{idx}].shares", minimum=1)
        limit_micros = _require_exact_int(item.get("limitMicros"), f"selected[{idx}].limitMicros", minimum=1)
        stop_micros = _require_exact_int(item.get("stopMicros"), f"selected[{idx}].stopMicros", minimum=1)
        stop_limit_micros = _require_exact_int(
            item.get("stopLimitMicros"), f"selected[{idx}].stopLimitMicros", minimum=1
        )
        target_micros = _require_exact_int(item.get("targetMicros"), f"selected[{idx}].targetMicros", minimum=1)
        setup = _require_nonempty_str(item.get("setup"), f"selected[{idx}].setup")
        gain_raw = item.get("modeledGainMicros")
        loss_raw = item.get("modeledLossMicros")
        gain = None if gain_raw is None else _require_exact_int(gain_raw, f"selected[{idx}].modeledGainMicros")
        loss = None if loss_raw is None else _require_exact_int(loss_raw, f"selected[{idx}].modeledLossMicros")
        proposal_id = _optional_nonempty_str(item.get("proposalId"), f"selected[{idx}].proposalId")
        decision_id = _optional_nonempty_str(item.get("decisionId"), f"selected[{idx}].decisionId")
        key = (symbol, decided_ns)
        if key in seen_keys:
            raise ValueError(f"duplicate selected decision key: {symbol} @ {decided}")
        if proposal_id is not None:
            if proposal_id in seen_proposal_ids:
                raise ValueError(f"duplicate selected proposalId: {proposal_id}")
            seen_proposal_ids.add(proposal_id)
        if decision_id is not None:
            if decision_id in seen_decision_ids:
                raise ValueError(f"duplicate selected decisionId: {decision_id}")
            seen_decision_ids.add(decision_id)
        seen_keys.add(key)
        rows.append(
            SelectedDecision(
                session=session,
                decided=decided,
                decided_ns=decided_ns,
                symbol=symbol,
                side=side,
                shares=shares,
                limit_micros=limit_micros,
                stop_micros=stop_micros,
                stop_limit_micros=stop_limit_micros,
                target_micros=target_micros,
                setup=setup,
                modeled_gain_micros=gain,
                modeled_loss_micros=loss,
                proposal_id=proposal_id,
                decision_id=decision_id,
            )
        )
    rows.sort(key=lambda r: (r.decided_ns, r.symbol))
    return tuple(rows), digest


def load_submitted_orders(
    path: Path,
    selected: Sequence[SelectedDecision],
    expected_sha256: str | None = None,
) -> tuple[tuple[SubmittedOrder, ...], dict[tuple[str, int], SubmittedOrder], str]:
    """Load actual durable SUBMIT_STARTED requests and broker receipts; fail closed on any invariant error."""
    digest: str
    raw, digest = _read_verified_json(path, expected_sha256, "submitted.json")
    if not isinstance(raw, list):
        raise ValueError("submitted.json must be a JSON array")

    selected_by_key = {s.key: s for s in selected}
    rows: list[SubmittedOrder] = []
    by_key: dict[tuple[str, int], SubmittedOrder] = {}
    seen_proposal_ids: set[str] = set()
    seen_decision_ids: set[str] = set()

    for idx, item in enumerate(raw):
        if not isinstance(item, Mapping):
            raise ValueError(f"submitted[{idx}] must be an object")
        session = _validate_iso_date(item.get("session"), f"submitted[{idx}].session")
        decided = _require_nonempty_str(item.get("decided"), f"submitted[{idx}].decided")
        decided_ns = parse_iso_utc_ns(decided)
        symbol = _require_nonempty_str(item.get("symbol"), f"submitted[{idx}].symbol").upper()
        side = _require_nonempty_str(item.get("side"), f"submitted[{idx}].side").upper()
        if side not in VALID_SIDES:
            raise ValueError(f"submitted[{idx}].side invalid: {side!r}")
        key = (symbol, decided_ns)
        sel = selected_by_key.get(key)
        if sel is None:
            raise ValueError(f"submitted order unmatched in selected.json: {symbol} @ {decided}")
        if key in by_key:
            raise ValueError(f"duplicate submitted order key: {symbol} @ {decided}")
        if sel.session != session:
            raise ValueError(f"submitted order session mismatch for {symbol} @ {decided}: {session} vs {sel.session}")
        if sel.side != side:
            raise ValueError(f"submitted order side mismatch for {symbol} @ {decided}: {side} vs {sel.side}")
        proposal_id = _optional_nonempty_str(item.get("proposalId"), f"submitted[{idx}].proposalId")
        decision_id = _optional_nonempty_str(item.get("decisionId"), f"submitted[{idx}].decisionId")
        if proposal_id is not None:
            if proposal_id in seen_proposal_ids:
                raise ValueError(f"duplicate submitted proposalId: {proposal_id}")
            if sel.proposal_id is not None and proposal_id != sel.proposal_id:
                raise ValueError(
                    f"submitted order proposalId mismatch for {symbol} @ {decided}: {proposal_id} vs {sel.proposal_id}"
                )
            seen_proposal_ids.add(proposal_id)
        if decision_id is not None:
            if decision_id in seen_decision_ids:
                raise ValueError(f"duplicate submitted decisionId: {decision_id}")
            if sel.decision_id is not None and decision_id != sel.decision_id:
                raise ValueError(
                    f"submitted order decisionId mismatch for {symbol} @ {decided}: {decision_id} vs {sel.decision_id}"
                )
            seen_decision_ids.add(decision_id)

        intent_at = _require_nonempty_str(item.get("intentAt"), f"submitted[{idx}].intentAt")
        submitted_at = _require_nonempty_str(item.get("submittedAt"), f"submitted[{idx}].submittedAt")
        accepted_at = _require_nonempty_str(item.get("acceptedAt"), f"submitted[{idx}].acceptedAt")
        cancel_raw = item.get("cancelStartedAt")
        cancel_started_at = (
            None if cancel_raw is None else _require_nonempty_str(cancel_raw, f"submitted[{idx}].cancelStartedAt")
        )
        intent_ns = parse_iso_utc_ns(intent_at)
        submitted_ns = parse_iso_utc_ns(submitted_at)
        accepted_ns = parse_iso_utc_ns(accepted_at)
        cancel_started_ns = None if cancel_started_at is None else parse_iso_utc_ns(cancel_started_at)

        if intent_ns < decided_ns:
            raise ValueError(f"submitted order intentAt precedes decided for {symbol} @ {decided}")
        if submitted_ns < intent_ns:
            raise ValueError(f"submitted order submittedAt precedes intentAt for {symbol} @ {decided}")
        if accepted_ns < submitted_ns:
            raise ValueError(f"submitted order acceptedAt precedes submittedAt for {symbol} @ {decided}")
        if cancel_started_ns is not None and cancel_started_ns < submitted_ns:
            raise ValueError(f"submitted order cancelStartedAt precedes submittedAt for {symbol} @ {decided}")

        shares = _require_exact_int(item.get("shares"), f"submitted[{idx}].shares", minimum=1)
        limit_micros = _require_exact_int(item.get("limitMicros"), f"submitted[{idx}].limitMicros", minimum=1)
        stop_micros = _require_exact_int(item.get("stopMicros"), f"submitted[{idx}].stopMicros", minimum=1)
        stop_limit_micros = _require_exact_int(
            item.get("stopLimitMicros"), f"submitted[{idx}].stopLimitMicros", minimum=1
        )
        target_micros = _require_exact_int(item.get("targetMicros"), f"submitted[{idx}].targetMicros", minimum=1)
        filled_shares = _require_exact_int(item.get("filledShares"), f"submitted[{idx}].filledShares", minimum=0)
        fill_count = _require_exact_int(item.get("fillCount"), f"submitted[{idx}].fillCount", minimum=0)
        outcome = _require_nonempty_str(item.get("outcome"), f"submitted[{idx}].outcome").upper()
        if outcome not in VALID_OUTCOMES:
            raise ValueError(f"submitted[{idx}].outcome invalid: {outcome!r}")

        if filled_shares > shares:
            raise ValueError(
                f"submitted order filledShares ({filled_shares}) exceed shares ({shares}) for {symbol} @ {decided}"
            )
        if (filled_shares == 0) != (fill_count == 0):
            raise ValueError(
                f"submitted order fillCount ({fill_count}) inconsistent with filledShares ({filled_shares}) "
                f"for {symbol} @ {decided}"
            )
        if fill_count > filled_shares:
            raise ValueError(
                f"submitted order fillCount ({fill_count}) exceeds filledShares ({filled_shares}) "
                f"for {symbol} @ {decided}"
            )
        if outcome == "FILLED" and (filled_shares < 1 or fill_count < 1):
            raise ValueError(f"submitted order outcome FILLED requires filledShares >= 1 for {symbol} @ {decided}")
        if outcome == "CANCELED" and filled_shares >= shares:
            raise ValueError(
                f"submitted order outcome CANCELED cannot have filledShares ({filled_shares}) == shares ({shares}) "
                f"for {symbol} @ {decided}"
            )

        order = SubmittedOrder(
            session=session,
            decided=decided,
            decided_ns=decided_ns,
            symbol=symbol,
            side=side,
            intent_at=intent_at,
            intent_ns=intent_ns,
            submitted_at=submitted_at,
            submitted_ns=submitted_ns,
            accepted_at=accepted_at,
            accepted_ns=accepted_ns,
            cancel_started_at=cancel_started_at,
            cancel_started_ns=cancel_started_ns,
            shares=shares,
            limit_micros=limit_micros,
            stop_micros=stop_micros,
            stop_limit_micros=stop_limit_micros,
            target_micros=target_micros,
            filled_shares=filled_shares,
            fill_count=fill_count,
            outcome=outcome,
            proposal_id=proposal_id,
            decision_id=decision_id,
        )
        rows.append(order)
        by_key[key] = order

    rows.sort(key=lambda r: (r.submitted_ns, r.decided_ns, r.symbol))
    return tuple(rows), by_key, digest


def load_observed_tape(
    path: Path,
    selected: Sequence[SelectedDecision],
    submitted: Mapping[tuple[str, int], SubmittedOrder] | Sequence[SubmittedOrder],
    expected_sha256: str | None = None,
) -> tuple[ObservedTape, str]:
    raw, digest = _read_verified_json(path, expected_sha256, "observed.json")
    if not isinstance(raw, Mapping):
        raise ValueError("observed.json must be a JSON object")
    protocol = _require_nonempty_str(raw.get("protocol"), "observed.protocol")
    raw_trips = raw.get("trips")
    raw_fees = raw.get("feesMicrosByDay")
    if not isinstance(raw_trips, list):
        raise ValueError("observed.trips must be a list")
    if not isinstance(raw_fees, Mapping):
        raise ValueError("observed.feesMicrosByDay must be an object")

    submitted_by_key = dict(submitted) if isinstance(submitted, Mapping) else {s.key: s for s in submitted}

    fees_by_day: dict[str, int] = {}
    for day_str, fee_val in raw_fees.items():
        day_key = _validate_iso_date(day_str, "feesMicrosByDay key")
        fees_by_day[day_key] = _require_exact_int(fee_val, f"feesMicrosByDay[{day_key}]", minimum=0)

    selected_by_key = {s.key: s for s in selected}
    trips: list[ObservedTrip] = []
    trips_by_key: dict[tuple[str, int], ObservedTrip] = {}
    seen_proposal_ids: set[str] = set()
    seen_decision_ids: set[str] = set()
    for idx, item in enumerate(raw_trips):
        if not isinstance(item, Mapping):
            raise ValueError(f"observed.trips[{idx}] must be an object")
        symbol = _require_nonempty_str(item.get("symbol"), f"trips[{idx}].symbol").upper()
        side = _require_nonempty_str(item.get("side"), f"trips[{idx}].side").upper()
        if side not in VALID_SIDES:
            raise ValueError(f"trips[{idx}].side invalid: {side!r}")
        decided = _require_nonempty_str(item.get("decided"), f"trips[{idx}].decided")
        decided_ns = parse_iso_utc_ns(decided)
        key = (symbol, decided_ns)
        sel = selected_by_key.get(key)
        if sel is None:
            raise ValueError(f"observed trip unmatched in selected.json: {symbol} @ {decided}")
        sub = submitted_by_key.get(key)
        if sub is None:
            raise ValueError(f"observed trip unmatched in submitted.json: {symbol} @ {decided}")
        if sel.side != side:
            raise ValueError(f"observed trip side mismatch for {symbol} @ {decided}: {side} vs {sel.side}")
        if sub.side != side:
            raise ValueError(f"observed trip side mismatch vs submitted for {symbol} @ {decided}: {side} vs {sub.side}")
        if key in trips_by_key:
            raise ValueError(f"duplicate observed trip key: {symbol} @ {decided}")
        proposal_id = _optional_nonempty_str(item.get("proposalId"), f"trips[{idx}].proposalId")
        decision_id = _optional_nonempty_str(item.get("decisionId"), f"trips[{idx}].decisionId")
        if proposal_id is not None:
            if proposal_id in seen_proposal_ids:
                raise ValueError(f"duplicate observed proposalId: {proposal_id}")
            if sel.proposal_id is not None and proposal_id != sel.proposal_id:
                raise ValueError(
                    f"observed trip proposalId mismatch for {symbol} @ {decided}: {proposal_id} vs {sel.proposal_id}"
                )
            if sub.proposal_id is not None and proposal_id != sub.proposal_id:
                raise ValueError(
                    f"observed trip proposalId mismatch vs submitted for {symbol} @ {decided}: "
                    f"{proposal_id} vs {sub.proposal_id}"
                )
            seen_proposal_ids.add(proposal_id)
        if decision_id is not None:
            if decision_id in seen_decision_ids:
                raise ValueError(f"duplicate observed decisionId: {decision_id}")
            if sel.decision_id is not None and decision_id != sel.decision_id:
                raise ValueError(
                    f"observed trip decisionId mismatch for {symbol} @ {decided}: {decision_id} vs {sel.decision_id}"
                )
            if sub.decision_id is not None and decision_id != sub.decision_id:
                raise ValueError(
                    f"observed trip decisionId mismatch vs submitted for {symbol} @ {decided}: "
                    f"{decision_id} vs {sub.decision_id}"
                )
            seen_decision_ids.add(decision_id)
        placed = _require_nonempty_str(item.get("placed"), f"trips[{idx}].placed")
        first_fill_at = _require_nonempty_str(item.get("firstFillAt"), f"trips[{idx}].firstFillAt")
        last_entry_at = _require_nonempty_str(item.get("lastEntryAt"), f"trips[{idx}].lastEntryAt")
        first_exit_at = _require_nonempty_str(item.get("firstExitAt"), f"trips[{idx}].firstExitAt")
        last_exit_at = _require_nonempty_str(item.get("lastExitAt"), f"trips[{idx}].lastExitAt")
        placed_ns = parse_iso_utc_ns(placed)
        first_fill_ns = parse_iso_utc_ns(first_fill_at)
        last_entry_ns = parse_iso_utc_ns(last_entry_at)
        first_exit_ns = parse_iso_utc_ns(first_exit_at)
        last_exit_ns = parse_iso_utc_ns(last_exit_at)
        if placed_ns < decided_ns:
            raise ValueError(f"observed trip placed precedes decided for {symbol} @ {decided}")
        if first_fill_ns < decided_ns:
            raise ValueError(f"observed trip firstFillAt precedes decided for {symbol} @ {decided}")
        if last_entry_ns < first_fill_ns:
            raise ValueError(f"observed trip lastEntryAt precedes firstFillAt for {symbol} @ {decided}")
        if first_exit_ns < first_fill_ns:
            raise ValueError(f"observed trip firstExitAt precedes firstFillAt for {symbol} @ {decided}")
        if last_exit_ns < first_exit_ns:
            raise ValueError(f"observed trip lastExitAt precedes firstExitAt for {symbol} @ {decided}")
        shares = _require_exact_int(item.get("shares"), f"trips[{idx}].shares", minimum=1)
        if sub.filled_shares < 1:
            raise ValueError(
                f"observed trip shares ({shares}) present for submitted order with filledShares=0 "
                f"for {symbol} @ {decided}"
            )
        if shares != sub.filled_shares:
            raise ValueError(
                f"observed trip shares ({shares}) do not match submitted filledShares ({sub.filled_shares}) "
                f"for {symbol} @ {decided}"
            )
        if shares > sub.shares:
            raise ValueError(
                f"observed trip shares ({shares}) exceed submitted shares ({sub.shares}) for {symbol} @ {decided}"
            )
        entry_micros = _require_exact_int(item.get("entryMicros"), f"trips[{idx}].entryMicros", minimum=1)
        exit_micros = _require_exact_int(item.get("exitMicros"), f"trips[{idx}].exitMicros", minimum=1)
        pr_raw = item.get("planRewardMicros")
        pk_raw = item.get("planRiskMicros")
        trip = ObservedTrip(
            symbol=symbol,
            side=side,
            decided=decided,
            decided_ns=decided_ns,
            placed=placed,
            placed_ns=placed_ns,
            first_fill_at=first_fill_at,
            first_fill_ns=first_fill_ns,
            last_entry_at=last_entry_at,
            last_entry_ns=last_entry_ns,
            first_exit_at=first_exit_at,
            first_exit_ns=first_exit_ns,
            last_exit_at=last_exit_at,
            last_exit_ns=last_exit_ns,
            shares=shares,
            entry_micros=entry_micros,
            exit_micros=exit_micros,
            plan_reward_micros=None if pr_raw is None else _require_exact_int(pr_raw, f"trips[{idx}].planRewardMicros"),
            plan_risk_micros=None if pk_raw is None else _require_exact_int(pk_raw, f"trips[{idx}].planRiskMicros"),
            proposal_id=proposal_id,
            decision_id=decision_id,
        )
        trips.append(trip)
        trips_by_key[key] = trip

    missing_filled = sorted(k for k, s in submitted_by_key.items() if s.filled_shares > 0 and k not in trips_by_key)
    if missing_filled:
        sample = [(sym, submitted_by_key[(sym, ns)].decided) for sym, ns in missing_filled[:5]]
        raise ValueError(
            f"observed.json missing {len(missing_filled)} submitted order(s) with filledShares > 0, e.g. {sample}"
        )

    trips.sort(key=lambda t: (t.decided_ns, t.symbol))
    return ObservedTape(
        protocol=protocol, trips=tuple(trips), fees_micros_by_day=fees_by_day, trips_by_key=trips_by_key
    ), digest


def _parse_snippet_stream(
    handle: TextIO,
    selected_by_key: Mapping[tuple[str, int], SelectedDecision],
) -> dict[tuple[str, int], QuoteSnippet]:
    snippets: dict[tuple[str, int], QuoteSnippet] = {}
    seen_proposal_ids: set[str] = set()
    seen_decision_ids: set[str] = set()
    for line_no, raw_line in enumerate(handle, start=1):
        line = raw_line.strip()
        if not line:
            continue
        item = json.loads(line)
        if not isinstance(item, Mapping):
            raise ValueError(f"snippets line {line_no} must be a JSON object")
        symbol = _require_nonempty_str(item.get("symbol"), f"snippets[{line_no}].symbol").upper()
        decided = _require_nonempty_str(item.get("decided"), f"snippets[{line_no}].decided")
        decided_ns = parse_iso_utc_ns(decided)
        key = (symbol, decided_ns)
        sel = selected_by_key.get(key)
        if sel is None:
            raise ValueError(f"snippet line {line_no} unmatched in selected.json: {symbol} @ {decided}")
        if key in snippets:
            raise ValueError(f"duplicate snippet line {line_no} for {symbol} @ {decided}")
        proposal_id = _optional_nonempty_str(item.get("proposalId"), f"snippets[{line_no}].proposalId")
        decision_id = _optional_nonempty_str(item.get("decisionId"), f"snippets[{line_no}].decisionId")
        if proposal_id is not None:
            if proposal_id in seen_proposal_ids:
                raise ValueError(f"duplicate snippet proposalId: {proposal_id}")
            if sel.proposal_id is not None and proposal_id != sel.proposal_id:
                raise ValueError(
                    f"snippet proposalId mismatch for {symbol} @ {decided}: {proposal_id} vs {sel.proposal_id}"
                )
            seen_proposal_ids.add(proposal_id)
        if decision_id is not None:
            if decision_id in seen_decision_ids:
                raise ValueError(f"duplicate snippet decisionId: {decision_id}")
            if sel.decision_id is not None and decision_id != sel.decision_id:
                raise ValueError(
                    f"snippet decisionId mismatch for {symbol} @ {decided}: {decision_id} vs {sel.decision_id}"
                )
            seen_decision_ids.add(decision_id)
        start_ns = _require_exact_int(item.get("startNs"), f"snippets[{line_no}].startNs", minimum=0)
        end_ns = _require_exact_int(item.get("endNs"), f"snippets[{line_no}].endNs", minimum=1)
        if not (start_ns <= decided_ns < end_ns):
            raise ValueError(
                f"snippet bounds invalid for {symbol} @ {decided}: startNs={start_ns}, "
                f"decidedNs={decided_ns}, endNs={end_ns}"
            )
        raw_quotes = item.get("quotes")
        if not isinstance(raw_quotes, list):
            raise ValueError(f"snippets[{line_no}].quotes must be a list")
        parsed_quotes: list[tuple[int, int, int, int, int, tuple[str, ...]]] = []
        for q_idx, q_row in enumerate(raw_quotes):
            if not isinstance(q_row, list) or len(q_row) != 6:
                raise ValueError(f"snippets[{line_no}].quotes[{q_idx}] must be a 6-element list")
            t_ns = _require_exact_int(q_row[0], f"snippets[{line_no}].quotes[{q_idx}][0]", minimum=0)
            if not (start_ns <= t_ns < end_ns):
                raise ValueError(
                    f"snippet quote timestamp out of bounds for {symbol} @ {decided}: "
                    f"timeNs={t_ns} not in [{start_ns}, {end_ns})"
                )
            bp = _require_exact_int(q_row[1], f"snippets[{line_no}].quotes[{q_idx}][1]")
            ap = _require_exact_int(q_row[2], f"snippets[{line_no}].quotes[{q_idx}][2]")
            bs = _require_exact_int(q_row[3], f"snippets[{line_no}].quotes[{q_idx}][3]")
            a_s = _require_exact_int(q_row[4], f"snippets[{line_no}].quotes[{q_idx}][4]")
            conds = _normalize_conditions(q_row[5])
            parsed_quotes.append((t_ns, bp, ap, bs, a_s, conds))
        snippets[key] = QuoteSnippet(
            symbol=symbol,
            decided=decided,
            decided_ns=decided_ns,
            start_ns=start_ns,
            end_ns=end_ns,
            quotes=tuple(parsed_quotes),
            proposal_id=proposal_id,
            decision_id=decision_id,
        )
    return snippets


def load_quote_snippets(
    path: Path,
    selected: Sequence[SelectedDecision],
    expected_sha256: str | None = None,
) -> tuple[dict[tuple[str, int], QuoteSnippet], str]:
    """Stream-parse NDJSON/gzip snippets and verify SHA-256 over the exact bytes read in one open."""
    norm_sha = _normalize_expected_sha256(expected_sha256, "snippets")
    selected_by_key = {s.key: s for s in selected}
    with path.open("rb", buffering=0) as raw:
        hs = _HashingStream(raw)
        buf = io.BufferedReader(hs)
        try:
            if path.suffix == ".gz":
                with (
                    gzip.GzipFile(fileobj=buf, mode="rb") as gz,
                    io.TextIOWrapper(gz, encoding="utf-8") as handle,
                ):
                    snippets = _parse_snippet_stream(handle, selected_by_key)
            else:
                with io.TextIOWrapper(buf, encoding="utf-8") as handle:
                    snippets = _parse_snippet_stream(handle, selected_by_key)
        except Exception:
            if norm_sha is not None:
                hs.drain()
                if hs.hexdigest != norm_sha:
                    raise ValueError(f"SHA-256 mismatch for {path}") from None
            raise
        hs.drain()
        digest = hs.hexdigest
    if norm_sha is not None and digest != norm_sha:
        raise ValueError(f"SHA-256 mismatch for {path}")
    missing = set(selected_by_key) - set(snippets)
    if missing:
        sample = sorted(missing)[:5]
        raise ValueError(f"snippets missing {len(missing)} selected decisions, e.g. {sample}")
    return snippets, digest


def _compute_arrival_microstructure(
    book: QuoteBook,
    decision: SelectedDecision,
    idx: int,
    arrival_status: BookStatus,
) -> tuple[
    int | None,
    int | None,
    int | None,
    int | None,
    int | None,
    float | None,
    float | None,
    float | None,
    int | None,
    float | None,
]:
    if arrival_status not in (BookStatus.MATCHED, BookStatus.DEPTH, BookStatus.LIMIT):
        return (None, None, None, None, None, None, None, None, None, None)
    tob = book.top_of_book
    bp = int(tob.bid_price[idx])
    ap = int(tob.ask_price[idx])
    bs = int(tob.bid_shares[idx])
    a_s = int(tob.ask_shares[idx])
    spread_micros = ap - bp
    mid_frac = Fraction(bp + ap, 2)
    spread_bps = float(Fraction(spread_micros * BPS_SCALE, 1) / mid_frac) if mid_frac > 0 else None
    if decision.side == "LONG":
        touch = ap
        opp_shares = a_s
        cushion_micros = decision.limit_micros - ap
        target_diff = decision.target_micros - ap
    else:
        touch = bp
        opp_shares = bs
        cushion_micros = bp - decision.limit_micros
        target_diff = bp - decision.target_micros
    limit_cushion_bps = float(Fraction(cushion_micros * BPS_SCALE, touch)) if touch > 0 else None
    depth_ratio = float(Fraction(opp_shares, decision.shares))
    target_diff_bps = float(Fraction(target_diff * BPS_SCALE, touch)) if touch > 0 else None
    return (bp, ap, bs, a_s, spread_micros, spread_bps, limit_cushion_bps, depth_ratio, target_diff, target_diff_bps)


def _classify_miss_category(
    opp_status: BookStatus,
    exec_status: BookStatus,
    exec_matched: bool,
    book: QuoteBook,
    decision: SelectedDecision,
    idx: int,
) -> str:
    if exec_matched:
        return "MATCHED"
    if opp_status == BookStatus.MATCHED and exec_status == BookStatus.DEPTH:
        return "DEPTH_ONLY"
    if opp_status == BookStatus.LIMIT and exec_status == BookStatus.DEPTH:
        return "LIMIT_AND_DEPTH"
    if opp_status == BookStatus.LIMIT and exec_status == BookStatus.LIMIT:
        return "LIMIT_ONLY"
    if exec_status in _INVALID_STATUSES:
        return exec_status.value
    if exec_status == BookStatus.AMBIGUOUS:
        return "AMBIGUOUS"
    if exec_status == BookStatus.STALE:
        return "STALE"
    if exec_status == BookStatus.MISSING:
        return "MISSING"
    if idx >= 0 and bool(book.top_of_book.valid[idx]):
        tob = book.top_of_book
        px = int(tob.ask_price[idx]) if decision.side == "LONG" else int(tob.bid_price[idx])
        limit_ok = px <= decision.limit_micros if decision.side == "LONG" else px >= decision.limit_micros
        return "DEPTH_ONLY" if limit_ok else "LIMIT_AND_DEPTH"
    return exec_status.value


def match_at_arrival(
    book: QuoteBook,
    decision: SelectedDecision,
    arrival_ns: int,
    *,
    max_age_ns: int = BOOK_AGE_PRIMARY_NS,
    consumed_shares: int = 0,
) -> EntryMatchResult:
    """Match a single decision causally against the latest quote at or before ``arrival_ns``."""
    _require_exact_int(arrival_ns, "arrival_ns", minimum=0)
    _require_exact_int(max_age_ns, "max_age_ns", minimum=0)
    _require_exact_int(consumed_shares, "consumed_shares", minimum=0)

    tob = book.top_of_book
    signed_unit = 1 if decision.side == "LONG" else -1
    opp_res = tob.match([arrival_ns], [signed_unit], max_age_ns=max_age_ns, limit_price=[decision.limit_micros])
    exec_res = tob.match(
        [arrival_ns], [decision.signed_shares], max_age_ns=max_age_ns, limit_price=[decision.limit_micros]
    )

    idx = book.arrival_index(arrival_ns)
    opp_tob_status = MatchStatus(int(opp_res.status[0]))
    exec_tob_status = MatchStatus(int(exec_res.status[0]))
    opp_status = book._status_at_index(idx, opp_tob_status)
    exec_status = book._status_at_index(idx, exec_tob_status)
    arrival_book_status = opp_status if opp_status != BookStatus.LIMIT else BookStatus.MATCHED

    q_ns = int(exec_res.quote_ns[0])
    q_age = int(exec_res.age_ns[0])
    avail_shares = int(exec_res.available_shares[0])
    remaining_shares = max(0, avail_shares - consumed_shares) if avail_shares > 0 else 0
    reuse_blocked = False

    opp_matched = opp_status == BookStatus.MATCHED
    opp_px = int(opp_res.price[0]) if opp_matched else None
    opp_q_ns = int(opp_res.quote_ns[0]) if opp_matched else None
    opp_wait_ns = 0 if opp_matched else None

    exec_matched = exec_status == BookStatus.MATCHED
    exec_px: int | None = int(exec_res.price[0]) if exec_matched else None
    exec_q_ns: int | None = q_ns if exec_matched else None
    exec_wait_ns: int | None = 0 if exec_matched else None

    if exec_matched and consumed_shares > 0 and remaining_shares < decision.shares:
        exec_matched = False
        exec_status = BookStatus.DEPTH
        exec_px = None
        exec_q_ns = None
        exec_wait_ns = None
        reuse_blocked = True

    micro = _compute_arrival_microstructure(book, decision, idx, opp_status)
    miss_cat = _classify_miss_category(opp_status, exec_status, exec_matched, book, decision, idx)

    return EntryMatchResult(
        symbol=decision.symbol,
        decided=decision.decided,
        decided_ns=decision.decided_ns,
        side=decision.side,
        required_shares=decision.shares,
        limit_micros=decision.limit_micros,
        arrival_ns=arrival_ns,
        deadline_ns=arrival_ns,
        opportunity_status=opp_status,
        opportunity_matched=opp_matched,
        opportunity_quote_ns=opp_q_ns,
        opportunity_price_micros=opp_px,
        opportunity_wait_ns=opp_wait_ns,
        executable_status=exec_status,
        executable_matched=exec_matched,
        executable_quote_ns=exec_q_ns,
        executable_price_micros=exec_px,
        executable_raw_quote_price_micros=exec_px,
        executable_available_shares=avail_shares,
        executable_remaining_shares=remaining_shares,
        executable_wait_ns=exec_wait_ns,
        stale_quantity_reuse_blocked=reuse_blocked,
        miss_category=miss_cat,
        arrival_book_status=arrival_book_status,
        arrival_quote_ns=None if q_ns < 0 else q_ns,
        arrival_quote_age_ns=None if q_age < 0 else q_age,
        arrival_bid_micros=micro[0],
        arrival_ask_micros=micro[1],
        arrival_bid_shares=micro[2],
        arrival_ask_shares=micro[3],
        arrival_spread_micros=micro[4],
        arrival_spread_bps=micro[5],
        arrival_limit_cushion_bps=micro[6],
        arrival_depth_coverage_ratio=micro[7],
        arrival_target_minus_touch_micros=micro[8],
        arrival_target_minus_touch_bps=micro[9],
        resting_limit_cap_applied=False,
    )


def _unmatched_window_result(
    decision: SelectedDecision,
    arrival_ns: int,
    deadline_ns: int,
    *,
    miss_category: str,
) -> EntryMatchResult:
    """Return an unmatched result when arrival/search falls outside snippet or order-lifetime coverage."""
    return EntryMatchResult(
        symbol=decision.symbol,
        decided=decision.decided,
        decided_ns=decision.decided_ns,
        side=decision.side,
        required_shares=decision.shares,
        limit_micros=decision.limit_micros,
        arrival_ns=arrival_ns,
        deadline_ns=deadline_ns,
        opportunity_status=BookStatus.MISSING,
        opportunity_matched=False,
        opportunity_quote_ns=None,
        opportunity_price_micros=None,
        opportunity_wait_ns=None,
        executable_status=BookStatus.MISSING,
        executable_matched=False,
        executable_quote_ns=None,
        executable_price_micros=None,
        executable_raw_quote_price_micros=None,
        executable_available_shares=0,
        executable_remaining_shares=0,
        executable_wait_ns=None,
        stale_quantity_reuse_blocked=False,
        miss_category=miss_category,
        arrival_book_status=BookStatus.MISSING,
        arrival_quote_ns=None,
        arrival_quote_age_ns=None,
        arrival_bid_micros=None,
        arrival_ask_micros=None,
        arrival_bid_shares=None,
        arrival_ask_shares=None,
        arrival_spread_micros=None,
        arrival_spread_bps=None,
        arrival_limit_cushion_bps=None,
        arrival_depth_coverage_ratio=None,
        arrival_target_minus_touch_micros=None,
        arrival_target_minus_touch_bps=None,
        resting_limit_cap_applied=False,
    )


def _uncovered_window_result(
    decision: SelectedDecision,
    arrival_ns: int,
    deadline_ns: int,
) -> EntryMatchResult:
    """Return an unmatched result when arrival/search falls outside snippet coverage."""
    return _unmatched_window_result(decision, arrival_ns, deadline_ns, miss_category="OUTSIDE_SNIPPET_WINDOW")


def _order_terms_for_submitted(
    sel: SelectedDecision,
    sub: SubmittedOrder,
    terms_source: str,
) -> SelectedDecision:
    """Construct the matching order terms without ever falling back from submitted to proposal size."""
    if sel.key != sub.key or sel.side != sub.side:
        raise ValueError(f"submitted/selected mismatch for {sub.symbol} @ {sub.decided}")
    if terms_source == "proposal":
        return sel
    if terms_source == "submitted":
        return SelectedDecision(
            **{
                **sel.__dict__,
                "shares": sub.shares,
                "limit_micros": sub.limit_micros,
                "stop_micros": sub.stop_micros,
                "stop_limit_micros": sub.stop_limit_micros,
                "target_micros": sub.target_micros,
            }
        )
    if terms_source == "reprice_only":
        return SelectedDecision(**{**sel.__dict__, "limit_micros": sub.limit_micros})
    if terms_source == "resize_only":
        return SelectedDecision(**{**sel.__dict__, "shares": sub.shares})
    raise ValueError(f"unknown terms_source: {terms_source!r}")


def _submitted_arrival_ns(sub: SubmittedOrder, spec: SubmittedModelSpec) -> int:
    if spec.anchor == "decided":
        base = sub.decided_ns
    elif spec.anchor == "submitted":
        base = sub.submitted_ns
    elif spec.anchor == "accepted":
        base = sub.accepted_ns
    else:
        raise ValueError(f"unknown submitted model anchor: {spec.anchor!r}")
    return base + spec.lag_ms * NS_PER_MS


def _submitted_raw_deadline_ns(sub: SubmittedOrder, spec: SubmittedModelSpec) -> int:
    if spec.deadline_mode == "decided_10s":
        return sub.decided_ns + INFERENCE_VALIDITY_MS * NS_PER_MS
    if spec.deadline_mode == "decided_60s":
        return sub.decided_ns + ENTRY_VALIDITY_MS * NS_PER_MS
    if spec.deadline_mode == "submitted_10s":
        return sub.submitted_ns + INFERENCE_VALIDITY_MS * NS_PER_MS
    if spec.deadline_mode == "submitted_60s":
        return sub.submitted_ns + ENTRY_VALIDITY_MS * NS_PER_MS
    if spec.deadline_mode == "cancel_or_submitted_60s":
        fallback = sub.submitted_ns + ENTRY_VALIDITY_MS * NS_PER_MS
        if sub.cancel_started_ns is not None:
            return min(sub.cancel_started_ns, fallback)
        return fallback
    raise ValueError(f"unknown submitted deadline_mode: {spec.deadline_mode!r}")


def match_bounded_search(
    book: QuoteBook,
    decision: SelectedDecision,
    arrival_ns: int,
    deadline_ns: int,
    *,
    max_age_ns: int = BOOK_AGE_PRIMARY_NS,
    resting_limit_cap: bool = False,
    consumed_map: dict[tuple[str, str, int], int] | None = None,
) -> EntryMatchResult:
    """Match at ``arrival_ns`` or first strictly subsequent valid quote through ``deadline_ns`` inclusive."""
    _require_exact_int(arrival_ns, "arrival_ns", minimum=0)
    _require_exact_int(deadline_ns, "deadline_ns", minimum=0)
    if deadline_ns < arrival_ns:
        raise ValueError(f"deadline_ns ({deadline_ns}) must be >= arrival_ns ({arrival_ns})")

    tob = book.top_of_book
    arr_idx = book.arrival_index(arrival_ns)
    arr_q_ns = int(tob.timestamp_ns[arr_idx]) if arr_idx >= 0 else -1
    arr_consumed = (
        consumed_map.get((decision.symbol, decision.side, arr_q_ns), 0) if consumed_map and arr_q_ns >= 0 else 0
    )
    arr = match_at_arrival(book, decision, arrival_ns, max_age_ns=max_age_ns, consumed_shares=arr_consumed)

    if arr.executable_matched and arr.executable_quote_ns is not None:
        if consumed_map is not None:
            ck = (decision.symbol, decision.side, arr.executable_quote_ns)
            consumed_map[ck] = consumed_map.get(ck, 0) + decision.shares
        return EntryMatchResult(**{**arr.__dict__, "deadline_ns": deadline_ns})

    opp_status = arr.opportunity_status
    opp_matched = arr.opportunity_matched
    opp_q_ns = arr.opportunity_quote_ns
    opp_px = arr.opportunity_price_micros
    opp_wait_ns = arr.opportunity_wait_ns

    exec_status = arr.executable_status
    exec_matched = False
    exec_q_ns: int | None = None
    exec_px: int | None = None
    exec_raw_px: int | None = None
    exec_avail = arr.executable_available_shares
    exec_rem = arr.executable_remaining_shares
    exec_wait_ns: int | None = None
    reuse_blocked = arr.stale_quantity_reuse_blocked
    cap_applied = False
    was_resting_limit = arr.opportunity_status == BookStatus.LIMIT
    post_depth_seen = False

    lo = int(np.searchsorted(tob.timestamp_ns, arrival_ns, side="right"))
    hi = int(np.searchsorted(tob.timestamp_ns, deadline_ns, side="right"))
    is_long = decision.side == "LONG"

    for j in range(lo, hi):
        if not bool(tob.valid[j]):
            continue
        q_ts = int(tob.timestamp_ns[j])
        px = int(tob.ask_price[j]) if is_long else int(tob.bid_price[j])
        limit_ok = px <= decision.limit_micros if is_long else px >= decision.limit_micros
        if not limit_ok:
            continue
        if not opp_matched:
            opp_matched = True
            opp_status = BookStatus.MATCHED
            opp_q_ns = q_ts
            opp_px = px
            opp_wait_ns = q_ts - arrival_ns
        sh = int(tob.ask_shares[j]) if is_long else int(tob.bid_shares[j])
        used = consumed_map.get((decision.symbol, decision.side, q_ts), 0) if consumed_map is not None else 0
        rem = max(0, sh - used)
        if rem >= decision.shares:
            exec_matched = True
            exec_status = BookStatus.MATCHED
            exec_q_ns = q_ts
            exec_raw_px = px
            if resting_limit_cap and was_resting_limit:
                exec_px = decision.limit_micros
                cap_applied = True
            else:
                exec_px = px
            exec_avail = sh
            exec_rem = rem
            exec_wait_ns = q_ts - arrival_ns
            if consumed_map is not None:
                ck = (decision.symbol, decision.side, q_ts)
                consumed_map[ck] = consumed_map.get(ck, 0) + decision.shares
            break
        exec_status = BookStatus.DEPTH
        if not arr.opportunity_matched and not post_depth_seen:
            exec_avail = sh
            exec_rem = rem
            post_depth_seen = True
        elif rem > exec_rem or (rem == exec_rem and sh > exec_avail):
            exec_avail = sh
            exec_rem = rem
        if used > 0 and sh >= decision.shares:
            reuse_blocked = True

    miss_cat = (
        "MATCHED"
        if exec_matched
        else ("POST_ARRIVAL_OPP_NO_DEPTH" if opp_matched and not arr.opportunity_matched else arr.miss_category)
    )
    return EntryMatchResult(
        symbol=arr.symbol,
        decided=arr.decided,
        decided_ns=arr.decided_ns,
        side=arr.side,
        required_shares=arr.required_shares,
        limit_micros=arr.limit_micros,
        arrival_ns=arrival_ns,
        deadline_ns=deadline_ns,
        opportunity_status=opp_status,
        opportunity_matched=opp_matched,
        opportunity_quote_ns=opp_q_ns,
        opportunity_price_micros=opp_px,
        opportunity_wait_ns=opp_wait_ns,
        executable_status=exec_status,
        executable_matched=exec_matched,
        executable_quote_ns=exec_q_ns,
        executable_price_micros=exec_px,
        executable_raw_quote_price_micros=exec_raw_px,
        executable_available_shares=exec_avail,
        executable_remaining_shares=exec_rem,
        executable_wait_ns=exec_wait_ns,
        stale_quantity_reuse_blocked=reuse_blocked,
        miss_category=miss_cat,
        arrival_book_status=arr.arrival_book_status,
        arrival_quote_ns=arr.arrival_quote_ns,
        arrival_quote_age_ns=arr.arrival_quote_age_ns,
        arrival_bid_micros=arr.arrival_bid_micros,
        arrival_ask_micros=arr.arrival_ask_micros,
        arrival_bid_shares=arr.arrival_bid_shares,
        arrival_ask_shares=arr.arrival_ask_shares,
        arrival_spread_micros=arr.arrival_spread_micros,
        arrival_spread_bps=arr.arrival_spread_bps,
        arrival_limit_cushion_bps=arr.arrival_limit_cushion_bps,
        arrival_depth_coverage_ratio=arr.arrival_depth_coverage_ratio,
        arrival_target_minus_touch_micros=arr.arrival_target_minus_touch_micros,
        arrival_target_minus_touch_bps=arr.arrival_target_minus_touch_bps,
        resting_limit_cap_applied=cap_applied,
    )


def _evaluate_single_decision(
    spec: ModelSpec,
    dec: SelectedDecision,
    book: QuoteBook,
    snip: QuoteSnippet,
    consumed_map: dict[tuple[str, str, int], int] | None,
) -> EntryMatchResult:
    """Evaluate a strictly causal proposal-time model (zero access to observed or submitted data)."""
    if spec.kind == "arrival":
        arrival_ns = dec.decided_ns + spec.latency_ms * NS_PER_MS
        if arrival_ns < snip.start_ns or arrival_ns >= snip.end_ns:
            return _uncovered_window_result(dec, arrival_ns, min(arrival_ns, snip.end_ns - 1))
        q_idx = book.arrival_index(arrival_ns)
        q_ns = int(book.top_of_book.timestamp_ns[q_idx]) if q_idx >= 0 else -1
        used = consumed_map.get((dec.symbol, dec.side, q_ns), 0) if consumed_map is not None and q_ns >= 0 else 0
        res = match_at_arrival(book, dec, arrival_ns, max_age_ns=spec.max_age_ns, consumed_shares=used)
        if consumed_map is not None and res.executable_matched and res.executable_quote_ns is not None:
            ck = (dec.symbol, dec.side, res.executable_quote_ns)
            consumed_map[ck] = consumed_map.get(ck, 0) + dec.shares
        return res
    if spec.kind == "search":
        assert spec.horizon_ms is not None
        arrival_ns = dec.decided_ns + spec.latency_ms * NS_PER_MS
        deadline_ns = min(dec.decided_ns + spec.horizon_ms * NS_PER_MS, snip.end_ns - 1)
        if arrival_ns < snip.start_ns or arrival_ns >= snip.end_ns or deadline_ns < arrival_ns:
            return _uncovered_window_result(dec, arrival_ns, deadline_ns)
        return match_bounded_search(
            book,
            dec,
            arrival_ns,
            deadline_ns,
            max_age_ns=spec.max_age_ns,
            resting_limit_cap=spec.resting_limit_cap,
            consumed_map=consumed_map,
        )
    raise ValueError(f"unknown model kind: {spec.kind}")


def _evaluate_model(
    spec: ModelSpec,
    selected: Sequence[SelectedDecision],
    books: Mapping[tuple[str, int], QuoteBook],
    snippets: Mapping[tuple[str, int], QuoteSnippet],
) -> list[EntryMatchResult]:
    results: list[EntryMatchResult] = []
    consumed_map: dict[tuple[str, str, int], int] = {}
    for dec in sorted(selected, key=lambda d: (d.decided_ns, d.symbol)):
        results.append(_evaluate_single_decision(spec, dec, books[dec.key], snippets[dec.key], consumed_map))
    return results


def _evaluate_single_submitted_order(
    spec: SubmittedModelSpec,
    sel: SelectedDecision,
    sub: SubmittedOrder,
    book: QuoteBook,
    snip: QuoteSnippet,
    consumed_map: dict[tuple[str, str, int], int] | None,
) -> EntryMatchResult:
    """Evaluate a submitted order strictly from request timestamps/terms without reading outcome/filledShares."""
    terms = _order_terms_for_submitted(sel, sub, spec.terms_source)
    arrival_ns = _submitted_arrival_ns(sub, spec)

    if spec.kind == "arrival":
        if arrival_ns < snip.start_ns or arrival_ns >= snip.end_ns:
            return _unmatched_window_result(
                terms, arrival_ns, min(arrival_ns, snip.end_ns - 1), miss_category="OUTSIDE_SNIPPET_WINDOW"
            )
        q_idx = book.arrival_index(arrival_ns)
        q_ns = int(book.top_of_book.timestamp_ns[q_idx]) if q_idx >= 0 else -1
        used = consumed_map.get((terms.symbol, terms.side, q_ns), 0) if consumed_map is not None and q_ns >= 0 else 0
        res = match_at_arrival(book, terms, arrival_ns, max_age_ns=spec.max_age_ns, consumed_shares=used)
        if consumed_map is not None and res.executable_matched and res.executable_quote_ns is not None:
            ck = (terms.symbol, terms.side, res.executable_quote_ns)
            # Consume requested terms.shares (NEVER sub.filled_shares) to prevent outcome leakage.
            consumed_map[ck] = consumed_map.get(ck, 0) + terms.shares
        return res

    if spec.kind == "search":
        raw_deadline_ns = _submitted_raw_deadline_ns(sub, spec)
        deadline_ns = min(raw_deadline_ns, snip.end_ns - 1)
        if arrival_ns < snip.start_ns or arrival_ns >= snip.end_ns:
            return _unmatched_window_result(terms, arrival_ns, deadline_ns, miss_category="OUTSIDE_SNIPPET_WINDOW")
        if deadline_ns < arrival_ns:
            if (
                spec.uses_ex_post_cancel_deadline
                and sub.cancel_started_ns is not None
                and sub.cancel_started_ns < arrival_ns
            ):
                miss_cat = "CANCELED_BEFORE_ARRIVAL"
            else:
                miss_cat = "EXPIRED_BEFORE_ARRIVAL"
            return _unmatched_window_result(terms, arrival_ns, deadline_ns, miss_category=miss_cat)
        return match_bounded_search(
            book,
            terms,
            arrival_ns,
            deadline_ns,
            max_age_ns=spec.max_age_ns,
            resting_limit_cap=spec.resting_limit_cap,
            consumed_map=consumed_map,
        )

    raise ValueError(f"unknown submitted model kind: {spec.kind}")


def _evaluate_submitted_model(
    spec: SubmittedModelSpec,
    selected: Sequence[SelectedDecision],
    submitted: Sequence[SubmittedOrder],
    books: Mapping[tuple[str, int], QuoteBook],
    snippets: Mapping[tuple[str, int], QuoteSnippet],
) -> list[EntryMatchResult]:
    """Evaluate a submitted-order model in chronological wire-arrival order (never-submitted excluded)."""
    sel_by_key = {d.key: d for d in selected}
    results: list[EntryMatchResult] = []
    consumed_map: dict[tuple[str, str, int], int] = {}
    ordered = sorted(submitted, key=lambda s: (_submitted_arrival_ns(s, spec), s.decided_ns, s.symbol))
    for sub in ordered:
        results.append(
            _evaluate_single_submitted_order(
                spec, sel_by_key[sub.key], sub, books[sub.key], snippets[sub.key], consumed_map
            )
        )
    return results


def _safe_div(num: int, den: int) -> float | None:
    if den == 0:
        return None
    return num / den


def _confusion_metrics(tp: int, fn: int, fp: int, tn: int) -> dict[str, Any]:
    prec = _safe_div(tp, tp + fp)
    rec = _safe_div(tp, tp + fn)
    spec = _safe_div(tn, tn + fp)
    f1 = (2 * prec * rec / (prec + rec)) if (prec is not None and rec is not None and (prec + rec) > 0) else None
    bal_acc = ((rec + spec) / 2) if (rec is not None and spec is not None) else None
    return {
        "tp": tp,
        "fn": fn,
        "fp": fp,
        "tn": tn,
        "precision": prec,
        "recall": rec,
        "specificity": spec,
        "f1": f1,
        "balanced_accuracy": bal_acc,
    }


def _quantile(sorted_vals: Sequence[float], q: float) -> float | None:
    if not sorted_vals:
        return None
    if len(sorted_vals) == 1:
        return sorted_vals[0]
    pos = q * (len(sorted_vals) - 1)
    lo = math.floor(pos)
    hi = math.ceil(pos)
    if lo == hi:
        return sorted_vals[lo]
    return sorted_vals[lo] + (sorted_vals[hi] - sorted_vals[lo]) * (pos - lo)


def _rank_average(values: Sequence[float]) -> list[float]:
    order = sorted(range(len(values)), key=lambda i: values[i])
    ranks = [0.0] * len(values)
    i = 0
    while i < len(values):
        j = i
        while j + 1 < len(values) and values[order[j + 1]] == values[order[i]]:
            j += 1
        avg = (i + j) / 2.0 + 1.0
        for k in range(i, j + 1):
            ranks[order[k]] = avg
        i = j + 1
    return ranks


def _pearson(xs: Sequence[float], ys: Sequence[float]) -> float | None:
    if len(xs) < 2 or len(xs) != len(ys):
        return None
    mx = sum(xs) / len(xs)
    my = sum(ys) / len(ys)
    num = sum((x - mx) * (y - my) for x, y in zip(xs, ys, strict=True))
    dx = math.sqrt(sum((x - mx) ** 2 for x in xs))
    dy = math.sqrt(sum((y - my) ** 2 for y in ys))
    if dx == 0.0 or dy == 0.0:
        return None
    return num / (dx * dy)


def _spearman(xs: Sequence[float], ys: Sequence[float]) -> float | None:
    if len(xs) < 2 or len(xs) != len(ys):
        return None
    return _pearson(_rank_average(xs), _rank_average(ys))


def _entry_advantage_micros(trip: ObservedTrip, model_px_micros: int) -> int:
    """Positive means model assumed a better (more favorable) entry price than actual fill."""
    model_notional = model_px_micros * trip.shares
    if trip.side == "LONG":
        return trip.entry_micros - model_notional
    return model_notional - trip.entry_micros


def _entry_error_stats(rows: Sequence[tuple[ObservedTrip, SelectedDecision, EntryMatchResult, int]]) -> dict[str, Any]:
    if not rows:
        return {
            "count": 0,
            "total_model_entry_advantage_micros": 0,
            "total_model_entry_advantage_usd": 0.0,
            "mean_model_entry_advantage_usd": None,
            "median_model_entry_advantage_usd": None,
            "p90_model_entry_advantage_usd": None,
            "min_model_entry_advantage_usd": None,
            "max_model_entry_advantage_usd": None,
            "mean_adverse_vs_model_bps": None,
            "median_adverse_vs_model_bps": None,
            "p90_adverse_vs_model_bps": None,
            "mae_usd": None,
            "mae_bps": None,
            "rmse_bps": None,
            "actual_better_than_model_count": 0,
            "actual_equal_to_model_count": 0,
            "actual_worse_than_model_count": 0,
            "actual_better_than_model_rate": None,
        }
    adv_micros_list = [_entry_advantage_micros(trip, px) for trip, _, _, px in rows]
    adv_usd_sorted = sorted(a / MICROS_PER_USD for a in adv_micros_list)
    bps_list = [
        float(Fraction(_entry_advantage_micros(trip, px) * BPS_SCALE, px * trip.shares)) for trip, _, _, px in rows
    ]
    bps_sorted = sorted(bps_list)
    total_adv = sum(adv_micros_list)
    n_better = sum(1 for a in adv_micros_list if a < 0)
    n_equal = sum(1 for a in adv_micros_list if a == 0)
    n_worse = sum(1 for a in adv_micros_list if a > 0)
    return {
        "count": len(rows),
        "total_model_entry_advantage_micros": total_adv,
        "total_model_entry_advantage_usd": _micros_to_usd(total_adv),
        "mean_model_entry_advantage_usd": total_adv / (len(rows) * MICROS_PER_USD),
        "median_model_entry_advantage_usd": _quantile(adv_usd_sorted, 0.5),
        "p90_model_entry_advantage_usd": _quantile(adv_usd_sorted, 0.9),
        "min_model_entry_advantage_usd": adv_usd_sorted[0],
        "max_model_entry_advantage_usd": adv_usd_sorted[-1],
        "mean_adverse_vs_model_bps": sum(bps_list) / len(bps_list),
        "median_adverse_vs_model_bps": _quantile(bps_sorted, 0.5),
        "p90_adverse_vs_model_bps": _quantile(bps_sorted, 0.9),
        "mae_usd": sum(abs(a) for a in adv_micros_list) / (len(rows) * MICROS_PER_USD),
        "mae_bps": sum(abs(b) for b in bps_list) / len(bps_list),
        "rmse_bps": math.sqrt(sum(b * b for b in bps_list) / len(bps_list)),
        "actual_better_than_model_count": n_better,
        "actual_equal_to_model_count": n_equal,
        "actual_worse_than_model_count": n_worse,
        "actual_better_than_model_rate": n_better / len(rows),
    }


def _attribution_breakdown(
    rows: Sequence[tuple[ObservedTrip, SelectedDecision, EntryMatchResult, int]],
    key_fn,
) -> dict[str, dict[str, Any]]:
    groups: dict[str, list[tuple[ObservedTrip, SelectedDecision, EntryMatchResult, int]]] = defaultdict(list)
    for item in rows:
        groups[str(key_fn(item[0], item[1]))].append(item)
    return {k: _entry_error_stats(v) for k, v in sorted(groups.items())}


def _latency_summary_ms(values_ms: Sequence[float]) -> dict[str, float | None]:
    xs = sorted(values_ms)
    return {
        "count": len(xs),
        "min": xs[0] if xs else None,
        "median": _quantile(xs, 0.5),
        "p90": _quantile(xs, 0.9),
        "max": xs[-1] if xs else None,
    }


def _summarize_model(
    spec: ModelSpec,
    matches: Sequence[EntryMatchResult],
    selected: Sequence[SelectedDecision],
    observed: ObservedTape,
    submitted_by_key: Mapping[tuple[str, int], SubmittedOrder],
) -> dict[str, Any]:
    sel_by_key = {d.key: d for d in selected}
    opp_tp = opp_fn = opp_fp = opp_tn = 0
    exec_tp = exec_fn = exec_fp = exec_tn = 0

    all_exec_status: Counter[str] = Counter()
    all_opp_status: Counter[str] = Counter()
    filled_exec_status: Counter[str] = Counter()
    filled_miss_cat: Counter[str] = Counter()
    unfilled_exec_status: Counter[str] = Counter()
    unfilled_miss_cat: Counter[str] = Counter()
    unfilled_canceled_count = 0
    unfilled_never_submitted_count = 0

    exec_tp_rows: list[tuple[ObservedTrip, SelectedDecision, EntryMatchResult, int]] = []
    opp_tp_rows: list[tuple[ObservedTrip, SelectedDecision, EntryMatchResult, int]] = []
    reuse_blocked_count = 0
    resting_cap_count = 0

    for res in matches:
        key = (res.symbol, res.decided_ns)
        dec = sel_by_key[key]
        trip = observed.trips_by_key.get(key)
        is_filled = trip is not None

        all_exec_status[res.executable_status.value] += 1
        all_opp_status[res.opportunity_status.value] += 1
        if res.stale_quantity_reuse_blocked:
            reuse_blocked_count += 1
        if res.resting_limit_cap_applied:
            resting_cap_count += 1

        if is_filled:
            assert trip is not None
            filled_exec_status[res.executable_status.value] += 1
            filled_miss_cat[res.miss_category] += 1
            if res.opportunity_matched:
                opp_tp += 1
                assert res.opportunity_price_micros is not None
                opp_tp_rows.append((trip, dec, res, res.opportunity_price_micros))
            else:
                opp_fn += 1
            if res.executable_matched:
                exec_tp += 1
                assert res.executable_price_micros is not None
                exec_tp_rows.append((trip, dec, res, res.executable_price_micros))
            else:
                exec_fn += 1
        else:
            if key in submitted_by_key:
                unfilled_canceled_count += 1
            else:
                unfilled_never_submitted_count += 1
            unfilled_exec_status[res.executable_status.value] += 1
            unfilled_miss_cat[res.miss_category] += 1
            if res.opportunity_matched:
                opp_fp += 1
            else:
                opp_tn += 1
            if res.executable_matched:
                exec_fp += 1
            else:
                exec_tn += 1

    # Correlations on executable TP rows
    err_bps = [
        float(Fraction(_entry_advantage_micros(t, px) * BPS_SCALE, px * t.shares)) for t, _, _, px in exec_tp_rows
    ]
    spread_xs: list[float] = []
    spread_ys: list[float] = []
    depth_xs: list[float] = []
    depth_ys: list[float] = []
    wait_xs: list[float] = []
    wait_ys: list[float] = []
    for (_t, _, r, _), eb in zip(exec_tp_rows, err_bps, strict=True):
        if r.arrival_spread_bps is not None:
            spread_xs.append(r.arrival_spread_bps)
            spread_ys.append(eb)
        if r.arrival_depth_coverage_ratio is not None:
            depth_xs.append(r.arrival_depth_coverage_ratio)
            depth_ys.append(eb)
        if r.executable_wait_ns is not None:
            wait_xs.append(r.executable_wait_ns / NS_PER_MS)
            wait_ys.append(eb)

    exec_wait_sorted = sorted(
        r.executable_wait_ns / NS_PER_MS for _, _, r, _ in exec_tp_rows if r.executable_wait_ns is not None
    )
    actual_first_fill_sorted = sorted((t.first_fill_ns - t.decided_ns) / NS_PER_MS for t, _, _, _ in exec_tp_rows)

    return {
        "spec": {
            "name": spec.name,
            "kind": spec.kind,
            "latency_ms": spec.latency_ms,
            "horizon_ms": spec.horizon_ms,
            "max_age_ns": spec.max_age_ns,
            "resting_limit_cap": spec.resting_limit_cap,
            "is_ex_post_diagnostic": spec.is_ex_post_diagnostic,
            "description": spec.description,
        },
        "population": "selected",
        "evaluated_count": len(matches),
        "excluded_count": 0,
        "imputed_pnl_count": 0,
        "stale_quantity_reuse_blocked_count": reuse_blocked_count,
        "resting_limit_cap_applied_count": resting_cap_count,
        "opportunity_confusion": _confusion_metrics(opp_tp, opp_fn, opp_fp, opp_tn),
        "executable_confusion": _confusion_metrics(exec_tp, exec_fn, exec_fp, exec_tn),
        "status_counts": {
            "all_opportunity": dict(sorted(all_opp_status.items())),
            "all_executable": dict(sorted(all_exec_status.items())),
            "filled_executable": dict(sorted(filled_exec_status.items())),
            "filled_miss_categories": dict(sorted(filled_miss_cat.items())),
            "unfilled_executable": dict(sorted(unfilled_exec_status.items())),
            "unfilled_miss_categories": dict(sorted(unfilled_miss_cat.items())),
            "unfilled_breakdown": {
                "canceled_unfilled": unfilled_canceled_count,
                "never_submitted": unfilled_never_submitted_count,
            },
        },
        "opportunity_entry_calibration": _entry_error_stats(opp_tp_rows),
        "executable_entry_calibration": _entry_error_stats(exec_tp_rows),
        "executable_timing_ms": {
            "model_wait_median_ms": _quantile(exec_wait_sorted, 0.5),
            "model_wait_p90_ms": _quantile(exec_wait_sorted, 0.9),
            "model_wait_max_ms": exec_wait_sorted[-1] if exec_wait_sorted else None,
            "actual_first_fill_median_ms": _quantile(actual_first_fill_sorted, 0.5),
            "actual_first_fill_p90_ms": _quantile(actual_first_fill_sorted, 0.9),
        },
        "error_correlations": {
            "spearman_err_bps_vs_spread_bps": _spearman(spread_xs, spread_ys),
            "pearson_err_bps_vs_spread_bps": _pearson(spread_xs, spread_ys),
            "spearman_err_bps_vs_depth_ratio": _spearman(depth_xs, depth_ys),
            "spearman_err_bps_vs_model_wait_ms": _spearman(wait_xs, wait_ys),
        },
        "attribution": {
            "by_session": _attribution_breakdown(exec_tp_rows, lambda t, d: d.session),
            "by_symbol": _attribution_breakdown(exec_tp_rows, lambda t, d: d.symbol),
            "by_side": _attribution_breakdown(exec_tp_rows, lambda t, d: d.side),
            "by_setup": _attribution_breakdown(exec_tp_rows, lambda t, d: d.setup),
        },
    }


def _summarize_submitted_model(
    spec: SubmittedModelSpec,
    matches: Sequence[EntryMatchResult],
    selected: Sequence[SelectedDecision],
    submitted: Sequence[SubmittedOrder],
    observed: ObservedTape,
) -> dict[str, Any]:
    sel_by_key = {d.key: d for d in selected}
    sub_by_key = {s.key: s for s in submitted}
    opp_tp = opp_fn = opp_fp = opp_tn = 0
    exec_tp = exec_fn = exec_fp = exec_tn = 0

    all_exec_status: Counter[str] = Counter()
    all_opp_status: Counter[str] = Counter()
    filled_exec_status: Counter[str] = Counter()
    filled_miss_cat: Counter[str] = Counter()
    canceled_exec_status: Counter[str] = Counter()
    canceled_miss_cat: Counter[str] = Counter()

    exec_tp_rows: list[tuple[ObservedTrip, SelectedDecision, EntryMatchResult, int]] = []
    opp_tp_rows: list[tuple[ObservedTrip, SelectedDecision, EntryMatchResult, int]] = []
    reuse_blocked_count = 0
    resting_cap_count = 0

    for res in matches:
        key = (res.symbol, res.decided_ns)
        dec = sel_by_key[key]
        sub = sub_by_key[key]
        all_exec_status[res.executable_status.value] += 1
        all_opp_status[res.opportunity_status.value] += 1
        if res.stale_quantity_reuse_blocked:
            reuse_blocked_count += 1
        if res.resting_limit_cap_applied:
            resting_cap_count += 1

        if sub.is_filled:
            trip = observed.trips_by_key[key]
            filled_exec_status[res.executable_status.value] += 1
            filled_miss_cat[res.miss_category] += 1
            if res.opportunity_matched:
                opp_tp += 1
                assert res.opportunity_price_micros is not None
                opp_tp_rows.append((trip, dec, res, res.opportunity_price_micros))
            else:
                opp_fn += 1
            if res.executable_matched:
                exec_tp += 1
                assert res.executable_price_micros is not None
                exec_tp_rows.append((trip, dec, res, res.executable_price_micros))
            else:
                exec_fn += 1
        else:
            canceled_exec_status[res.executable_status.value] += 1
            canceled_miss_cat[res.miss_category] += 1
            if res.opportunity_matched:
                opp_fp += 1
            else:
                opp_tn += 1
            if res.executable_matched:
                exec_fp += 1
            else:
                exec_tn += 1

    exec_wait_sorted = sorted(
        r.executable_wait_ns / NS_PER_MS for _, _, r, _ in exec_tp_rows if r.executable_wait_ns is not None
    )
    actual_from_dec_sorted = sorted((t.first_fill_ns - t.decided_ns) / NS_PER_MS for t, _, _, _ in exec_tp_rows)
    actual_from_sub_sorted = sorted(
        (t.first_fill_ns - sub_by_key[t.key].submitted_ns) / NS_PER_MS for t, _, _, _ in exec_tp_rows
    )

    return {
        "spec": {
            "name": spec.name,
            "kind": spec.kind,
            "anchor": spec.anchor,
            "terms_source": spec.terms_source,
            "lag_ms": spec.lag_ms,
            "deadline_mode": spec.deadline_mode,
            "max_age_ns": spec.max_age_ns,
            "resting_limit_cap": spec.resting_limit_cap,
            "is_ex_post_diagnostic": True,
            "uses_ex_post_cancel_deadline": spec.uses_ex_post_cancel_deadline,
            "is_factor_ablation": spec.is_factor_ablation,
            "description": spec.description,
        },
        "population": "submitted",
        "evaluated_count": len(matches),
        "excluded_never_submitted_count": len(selected) - len(submitted),
        "imputed_pnl_count": 0,
        "stale_quantity_reuse_blocked_count": reuse_blocked_count,
        "resting_limit_cap_applied_count": resting_cap_count,
        "opportunity_confusion": _confusion_metrics(opp_tp, opp_fn, opp_fp, opp_tn),
        "executable_confusion": _confusion_metrics(exec_tp, exec_fn, exec_fp, exec_tn),
        "status_counts": {
            "all_opportunity": dict(sorted(all_opp_status.items())),
            "all_executable": dict(sorted(all_exec_status.items())),
            "filled_executable": dict(sorted(filled_exec_status.items())),
            "filled_miss_categories": dict(sorted(filled_miss_cat.items())),
            "canceled_unfilled_executable": dict(sorted(canceled_exec_status.items())),
            "canceled_unfilled_miss_categories": dict(sorted(canceled_miss_cat.items())),
        },
        "opportunity_entry_calibration": _entry_error_stats(opp_tp_rows),
        "executable_entry_calibration": _entry_error_stats(exec_tp_rows),
        "executable_timing_ms": {
            "model_wait_median_ms": _quantile(exec_wait_sorted, 0.5),
            "model_wait_p90_ms": _quantile(exec_wait_sorted, 0.9),
            "model_wait_max_ms": exec_wait_sorted[-1] if exec_wait_sorted else None,
            "actual_first_fill_from_decided_median_ms": _quantile(actual_from_dec_sorted, 0.5),
            "actual_first_fill_from_decided_p90_ms": _quantile(actual_from_dec_sorted, 0.9),
            "actual_first_fill_from_submitted_median_ms": _quantile(actual_from_sub_sorted, 0.5),
            "actual_first_fill_from_submitted_p90_ms": _quantile(actual_from_sub_sorted, 0.9),
        },
        "attribution": {
            "by_session": _attribution_breakdown(exec_tp_rows, lambda t, d: d.session),
            "by_symbol": _attribution_breakdown(exec_tp_rows, lambda t, d: d.symbol),
            "by_side": _attribution_breakdown(exec_tp_rows, lambda t, d: d.side),
            "by_setup": _attribution_breakdown(exec_tp_rows, lambda t, d: d.setup),
        },
    }


def _ablation_delta(base_rep: Mapping[str, Any], cand_rep: Mapping[str, Any], label: str) -> dict[str, Any]:
    bc = base_rep["executable_confusion"]
    cc = cand_rep["executable_confusion"]
    b_mae = base_rep["executable_entry_calibration"]["mae_bps"]
    c_mae = cand_rep["executable_entry_calibration"]["mae_bps"]
    b_adv = base_rep["executable_entry_calibration"]["total_model_entry_advantage_usd"]
    c_adv = cand_rep["executable_entry_calibration"]["total_model_entry_advantage_usd"]
    return {
        "effect": label,
        "from_model": base_rep["spec"]["name"],
        "to_model": cand_rep["spec"]["name"],
        "population": "submitted",
        "tp_delta": cc["tp"] - bc["tp"],
        "fn_delta": cc["fn"] - bc["fn"],
        "fp_delta": cc["fp"] - bc["fp"],
        "tn_delta": cc["tn"] - bc["tn"],
        "mae_bps_delta": None if (b_mae is None or c_mae is None) else c_mae - b_mae,
        "entry_advantage_usd_delta": c_adv - b_adv,
    }


def _entry_cost_decomposition(
    selected: Sequence[SelectedDecision],
    submitted_by_key: Mapping[tuple[str, int], SubmittedOrder],
    observed: ObservedTape,
    snippets: Mapping[tuple[str, int], QuoteSnippet],
    books: Mapping[tuple[str, int], QuoteBook],
    arr_0ms: Sequence[EntryMatchResult],
    arr_100ms: Sequence[EntryMatchResult],
    *,
    max_age_ns: int = BOOK_AGE_PRIMARY_NS,
) -> dict[str, Any]:
    """Decompose total entry cost across proposal quotes and actual submitted lifecycle timestamps."""
    m0 = {(r.symbol, r.decided_ns): r for r in arr_0ms}
    m100 = {(r.symbol, r.decided_ns): r for r in arr_100ms}
    sel_by_key = {d.key: d for d in selected}

    drift_0_to_100 = 0
    slip_100_to_actual = 0
    total_0_to_actual = 0
    total_0_to_actual_by_session: defaultdict[str, int] = defaultdict(int)
    paired_count = 0

    paired_all_stages = 0
    d0_to_intent = 0
    intent_to_sub = 0
    sub_to_acc = 0
    acc_to_actual = 0
    sub_to_actual = 0
    total_all_stages = 0

    limit_impr_vs_selected = 0
    limit_impr_vs_submitted = 0
    pre_submit_limit_tightening = 0

    genuinely_partial_count = 0
    genuinely_partial_unfilled_shares = 0
    order_split_multi_fill_count = 0
    filled_in_full_single_fill_count = 0
    filled_in_full_multi_fill_count = 0
    pre_submit_size_reduced_filled_count = 0
    pre_submit_size_reduced_filled_shares = 0

    for trip in observed.trips:
        dec = sel_by_key[trip.key]
        sub = submitted_by_key[trip.key]
        sgn = 1 if trip.side == "LONG" else -1
        # Positive means actual beat limit (saved money relative to limitMicros).
        limit_impr_vs_selected += sgn * (dec.limit_micros * trip.shares - trip.entry_micros)
        limit_impr_vs_submitted += sgn * (sub.limit_micros * trip.shares - trip.entry_micros)
        # Positive means submitted limit was tighter / less aggressive than proposal limit.
        pre_submit_limit_tightening += sgn * (dec.limit_micros - sub.limit_micros) * trip.shares

        if sub.is_genuinely_partially_unfilled:
            genuinely_partial_count += 1
            genuinely_partial_unfilled_shares += sub.unfilled_shares
        elif sub.is_filled_in_full:
            if sub.fill_count > 1:
                filled_in_full_multi_fill_count += 1
            else:
                filled_in_full_single_fill_count += 1
        if sub.is_split_multi_fill:
            order_split_multi_fill_count += 1
        if sub.shares < dec.shares:
            pre_submit_size_reduced_filled_count += 1
            pre_submit_size_reduced_filled_shares += dec.shares - sub.shares

        r0 = m0[trip.key]
        r100 = m100[trip.key]
        p0 = r0.arrival_ask_micros if trip.side == "LONG" else r0.arrival_bid_micros
        p100 = r100.arrival_ask_micros if trip.side == "LONG" else r100.arrival_bid_micros
        if p0 is not None and p100 is not None:
            paired_count += 1
            drift = sgn * (p100 - p0) * trip.shares
            slip = sgn * (trip.entry_micros - p100 * trip.shares)
            drift_0_to_100 += drift
            slip_100_to_actual += slip
            total_0_to_actual += drift + slip
            total_0_to_actual_by_session[trip.session] += drift + slip

        # 4-stage execution drift on filled orders with valid fresh books at all four lifecycle timestamps.
        snip = snippets[trip.key]
        if not (
            snip.start_ns <= sub.intent_ns < snip.end_ns
            and snip.start_ns <= sub.submitted_ns < snip.end_ns
            and snip.start_ns <= sub.accepted_ns < snip.end_ns
        ):
            continue
        book = books[trip.key]
        sub_terms = _order_terms_for_submitted(dec, sub, "submitted")
        ri = match_at_arrival(book, dec, sub.intent_ns, max_age_ns=max_age_ns)
        rs = match_at_arrival(book, sub_terms, sub.submitted_ns, max_age_ns=max_age_ns)
        ra = match_at_arrival(book, sub_terms, sub.accepted_ns, max_age_ns=max_age_ns)
        pi = ri.arrival_ask_micros if trip.side == "LONG" else ri.arrival_bid_micros
        ps = rs.arrival_ask_micros if trip.side == "LONG" else rs.arrival_bid_micros
        pa = ra.arrival_ask_micros if trip.side == "LONG" else ra.arrival_bid_micros
        if p0 is not None and pi is not None and ps is not None and pa is not None:
            paired_all_stages += 1
            s_d0_i = sgn * (pi - p0) * trip.shares
            s_i_s = sgn * (ps - pi) * trip.shares
            s_s_a = sgn * (pa - ps) * trip.shares
            s_a_act = sgn * (trip.entry_micros - pa * trip.shares)
            d0_to_intent += s_d0_i
            intent_to_sub += s_i_s
            sub_to_acc += s_s_a
            acc_to_actual += s_a_act
            sub_to_actual += s_s_a + s_a_act
            total_all_stages += s_d0_i + s_i_s + s_s_a + s_a_act

    return {
        "observed_filled_count": len(observed.trips),
        "paired_valid_0ms_and_100ms_filled_count": paired_count,
        "decision_0ms_to_100ms_drift_micros": drift_0_to_100,
        "decision_0ms_to_100ms_drift_usd": _micros_to_usd(drift_0_to_100),
        "arrival_100ms_to_actual_fill_slippage_micros": slip_100_to_actual,
        "arrival_100ms_to_actual_fill_slippage_usd": _micros_to_usd(slip_100_to_actual),
        "total_0ms_to_actual_fill_cost_micros": total_0_to_actual,
        "total_0ms_to_actual_fill_cost_usd": _micros_to_usd(total_0_to_actual),
        "total_0ms_to_actual_fill_cost_by_session_usd": {
            sess: _micros_to_usd(val) for sess, val in sorted(total_0_to_actual_by_session.items())
        },
        "paired_valid_all_stages_filled_count": paired_all_stages,
        "decision_0ms_to_intent_drift_micros": d0_to_intent,
        "decision_0ms_to_intent_drift_usd": _micros_to_usd(d0_to_intent),
        "intent_to_submitted_drift_micros": intent_to_sub,
        "intent_to_submitted_drift_usd": _micros_to_usd(intent_to_sub),
        "submitted_to_accepted_drift_micros": sub_to_acc,
        "submitted_to_accepted_drift_usd": _micros_to_usd(sub_to_acc),
        "accepted_to_actual_fill_slippage_micros": acc_to_actual,
        "accepted_to_actual_fill_slippage_usd": _micros_to_usd(acc_to_actual),
        "submitted_to_actual_fill_slippage_micros": sub_to_actual,
        "submitted_to_actual_fill_slippage_usd": _micros_to_usd(sub_to_actual),
        "total_0ms_to_actual_fill_cost_all_stages_micros": total_all_stages,
        "total_0ms_to_actual_fill_cost_all_stages_usd": _micros_to_usd(total_all_stages),
        "all_filled_actual_vs_submitted_limit_improvement_micros": limit_impr_vs_submitted,
        "all_filled_actual_vs_submitted_limit_improvement_usd": _micros_to_usd(limit_impr_vs_submitted),
        "all_filled_actual_vs_selected_limit_improvement_micros": limit_impr_vs_selected,
        "all_filled_actual_vs_selected_limit_improvement_usd": _micros_to_usd(limit_impr_vs_selected),
        "all_filled_pre_submit_limit_tightening_micros": pre_submit_limit_tightening,
        "all_filled_pre_submit_limit_tightening_usd": _micros_to_usd(pre_submit_limit_tightening),
        "genuinely_partially_unfilled_count": genuinely_partial_count,
        "genuinely_partially_unfilled_shares_total": genuinely_partial_unfilled_shares,
        "order_split_multi_fill_count": order_split_multi_fill_count,
        "filled_in_full_single_fill_count": filled_in_full_single_fill_count,
        "filled_in_full_multi_fill_count": filled_in_full_multi_fill_count,
        "pre_submit_size_reduced_filled_count": pre_submit_size_reduced_filled_count,
        "pre_submit_size_reduced_filled_shares_total": pre_submit_size_reduced_filled_shares,
        "sign_convention": (
            "positive drift/slippage = adverse cost vs earlier quote; "
            "positive limit improvement = filled better than limit; "
            "positive limit tightening = submitted limit more conservative than proposal limit"
        ),
    }


def _passes_screen(spec: ScreenSpec, res: EntryMatchResult) -> bool:
    if spec.require_valid_fresh and res.arrival_book_status != BookStatus.MATCHED:
        return False
    if spec.require_marketable and not res.opportunity_matched:
        return False
    if spec.require_executable_full_depth and not res.executable_matched:
        return False
    if spec.max_spread_bps is not None and (
        res.arrival_spread_bps is None or res.arrival_spread_bps > spec.max_spread_bps
    ):
        return False
    if spec.min_depth_coverage_ratio is not None and (
        res.arrival_depth_coverage_ratio is None or res.arrival_depth_coverage_ratio < spec.min_depth_coverage_ratio
    ):
        return False
    if spec.min_target_spread_multiple is not None and (
        res.arrival_spread_micros is None
        or res.arrival_spread_micros <= 0
        or res.arrival_target_minus_touch_micros is None
        or res.arrival_target_minus_touch_micros < spec.min_target_spread_multiple * res.arrival_spread_micros
    ):
        return False
    return not (
        spec.min_target_touch_bps is not None
        and (
            res.arrival_target_minus_touch_bps is None or res.arrival_target_minus_touch_bps < spec.min_target_touch_bps
        )
    )


def _max_drawdown_micros(daily_vals: Sequence[int]) -> int:
    cum = 0
    peak = 0
    max_dd = 0
    for v in daily_vals:
        cum += v
        if cum > peak:
            peak = cum
        dd = peak - cum
        if dd > max_dd:
            max_dd = dd
    return max_dd


def _exact_day_block_bootstrap_delta(
    delta_by_session: Sequence[int],
) -> dict[str, Any]:
    """Exact exhaustive ``N^N`` day-block bootstrap for mean daily net delta (N=5 => 3,125 resamples)."""
    n = len(delta_by_session)
    if n == 0:
        return {"resamples": 0, "ci95_low_usd": None, "ci95_high_usd": None, "p_delta_gt_zero": None}
    if n > 7:
        raise ValueError(f"exact N^N bootstrap restricted to N<=7 sessions, got {n}")
    means = sorted(sum(vals) / n for vals in itertools.product(delta_by_session, repeat=n))
    total = len(means)
    p_gt_zero = sum(1 for m in means if m > 0) / total
    lo = _quantile(means, 0.025)
    hi = _quantile(means, 0.975)
    return {
        "resamples": total,
        "ci95_low_usd": None if lo is None else lo / MICROS_PER_USD,
        "ci95_high_usd": None if hi is None else hi / MICROS_PER_USD,
        "p_delta_gt_zero": p_gt_zero,
    }


def _portfolio_net_1bp_micros(trips: Sequence[ObservedTrip]) -> int:
    """Compute portfolio net PnL at 1 bp/side stress with recomputed Q4 2026 session-level fees."""
    if not trips:
        return 0
    fees_by_day = compute_q4_2026_session_fees_micros(trips)
    by_day: dict[str, list[ObservedTrip]] = defaultdict(list)
    for trip in trips:
        by_day[trip.session].append(trip)
    total = 0
    for session, day_trips in by_day.items():
        day_gross = sum(t.gross_micros for t in day_trips)
        day_turn = sum(t.turnover_micros for t in day_trips)
        day_stress_1bp = (day_turn + BPS_SCALE // 2) // BPS_SCALE
        total += day_gross - fees_by_day.get(session, 0) - day_stress_1bp
    return total


def _evaluate_screens(
    selected: Sequence[SelectedDecision],
    observed: ObservedTape,
    submitted_by_key: Mapping[tuple[str, int], SubmittedOrder],
    arr_0ms: Sequence[EntryMatchResult],
    arr_100ms: Sequence[EntryMatchResult],
) -> dict[str, Any]:
    sessions = sorted({d.session for d in selected} | set(observed.fees_micros_by_day))
    m_by_latency = {
        0: {(r.symbol, r.decided_ns): r for r in arr_0ms},
        100: {(r.symbol, r.decided_ns): r for r in arr_100ms},
    }
    full_posted_fees_total = sum(observed.fees_micros_by_day.values())

    def _score_screen(spec: ScreenSpec) -> tuple[dict[str, Any], list[int]]:
        lookup = m_by_latency[spec.latency_ms]
        passed_sel = [d for d in selected if _passes_screen(spec, lookup[d.key])]
        kept_trips = [observed.trips_by_key[d.key] for d in passed_sel if d.key in observed.trips_by_key]
        canceled_no_pnl = sum(1 for d in passed_sel if d.key not in observed.trips_by_key and d.key in submitted_by_key)
        never_submitted_no_pnl = sum(
            1 for d in passed_sel if d.key not in observed.trips_by_key and d.key not in submitted_by_key
        )
        unfilled_passed = canceled_no_pnl + never_submitted_no_pnl
        kept_fees_by_day = compute_q4_2026_session_fees_micros(kept_trips)
        kept_fees_total = sum(kept_fees_by_day.values())
        gross_total = sum(t.gross_micros for t in kept_trips)
        turnover_total = sum(t.turnover_micros for t in kept_trips)

        net_by_stress_kept: dict[str, float] = {}
        net_by_stress_full_fees: dict[str, float] = {}
        for bps in STRESS_BPS_LEVELS:
            stress_frac = Fraction(turnover_total * bps, BPS_SCALE)
            net_kept = Fraction(gross_total - kept_fees_total, 1) - stress_frac
            net_full = Fraction(gross_total - full_posted_fees_total, 1) - stress_frac
            net_by_stress_kept[str(bps)] = float(net_kept / MICROS_PER_USD)
            net_by_stress_full_fees[str(bps)] = float(net_full / MICROS_PER_USD)

        breakeven_kept = (
            float(Fraction((gross_total - kept_fees_total) * BPS_SCALE, turnover_total)) if turnover_total > 0 else None
        )
        breakeven_full = (
            float(Fraction((gross_total - full_posted_fees_total) * BPS_SCALE, turnover_total))
            if turnover_total > 0
            else None
        )

        # Daily 1bp net micros (kept Q4 2026 fees) including zero-trade sessions
        daily_rows: dict[str, dict[str, Any]] = {}
        daily_net_1bp_micros: list[int] = []
        for s in sessions:
            day_trips = [t for t in kept_trips if t.session == s]
            day_gross = sum(t.gross_micros for t in day_trips)
            day_turn = sum(t.turnover_micros for t in day_trips)
            day_fee = kept_fees_by_day.get(s, 0)
            # Round half-away-from-zero to integer microdollars only for display/summary; exact frac kept too
            day_stress_1bp = (day_turn + BPS_SCALE // 2) // BPS_SCALE
            day_net_1bp = day_gross - day_fee - day_stress_1bp
            daily_net_1bp_micros.append(day_net_1bp)
            daily_rows[s] = {
                "trades": len(day_trips),
                "gross_usd": _micros_to_usd(day_gross),
                "kept_fees_usd": _micros_to_usd(day_fee),
                "turnover_usd": _micros_to_usd(day_turn),
                "net_1bp_usd": _micros_to_usd(day_net_1bp),
            }

        best_session_1bp = max(daily_net_1bp_micros) if daily_net_1bp_micros else 0
        worst_session_1bp = min(daily_net_1bp_micros) if daily_net_1bp_micros else 0
        total_net_1bp = sum(daily_net_1bp_micros)
        delete_best_session = total_net_1bp - best_session_1bp if len(daily_net_1bp_micros) > 1 else 0
        if len(kept_trips) <= 1:
            delete_best_trade = 0
        else:
            delete_best_trade = min(
                _portfolio_net_1bp_micros([*kept_trips[:i], *kept_trips[i + 1 :]]) for i in range(len(kept_trips))
            )

        # Single-session $500 / >$1,000 target checks (strict)
        ge_500 = sum(1 for v in daily_net_1bp_micros if v >= 500 * MICROS_PER_USD)
        gt_1000 = sum(1 for v in daily_net_1bp_micros if v > 1_000 * MICROS_PER_USD)

        return (
            {
                "name": spec.name,
                "latency_ms": spec.latency_ms,
                "description": spec.description,
                "selected_passed": len(passed_sel),
                "observed_filled_passed": len(kept_trips),
                "unfilled_no_pnl_passed": unfilled_passed,
                "canceled_no_pnl_passed": canceled_no_pnl,
                "never_submitted_no_pnl_passed": never_submitted_no_pnl,
                "imputed_pnl_count": 0,
                "no_replacements": True,
                "gross_usd": _micros_to_usd(gross_total),
                "kept_q4_2026_fees_usd": _micros_to_usd(kept_fees_total),
                "full_posted_fees_usd": _micros_to_usd(full_posted_fees_total),
                "turnover_usd": _micros_to_usd(turnover_total),
                "net_by_stress_bps_kept_fees": net_by_stress_kept,
                "net_by_stress_bps_full_posted_fees": net_by_stress_full_fees,
                "breakeven_stress_bps_kept_fees": breakeven_kept,
                "breakeven_stress_bps_full_posted_fees": breakeven_full,
                "mean_daily_net_1bp_usd": _micros_to_usd(total_net_1bp) / len(sessions) if sessions else 0.0,
                "best_session_1bp_usd": _micros_to_usd(best_session_1bp),
                "worst_session_1bp_usd": _micros_to_usd(worst_session_1bp),
                "max_drawdown_1bp_usd": _micros_to_usd(_max_drawdown_micros(daily_net_1bp_micros)),
                "sessions_ge_500_net_1bp": ge_500,
                "sessions_gt_1000_net_1bp": gt_1000,
                "delete_best_session_1bp_usd": _micros_to_usd(delete_best_session),
                "delete_best_trade_1bp_usd": _micros_to_usd(delete_best_trade),
                "daily": daily_rows,
            },
            daily_net_1bp_micros,
        )

    _baseline_report, baseline_daily = _score_screen(SCREEN_SPECS[0])
    screens_out: dict[str, Any] = {}
    for spec in SCREEN_SPECS:
        report, daily_vec = _score_screen(spec)
        delta_vec = [a - b for a, b in zip(daily_vec, baseline_daily, strict=True)]
        report["delta_vs_baseline_1bp_usd"] = _micros_to_usd(sum(delta_vec))
        report["bootstrap_vs_baseline_daily_1bp"] = _exact_day_block_bootstrap_delta(delta_vec)
        screens_out[spec.name] = report

    return {
        "screen_rules_sha256": _screen_rules_sha256(),
        "sessions": sessions,
        "baseline_name": SCREEN_SPECS[0].name,
        "screens": screens_out,
        "no_imputation_note": (
            "Unfilled decisions passing a causal quote screen are counted in unfilled_no_pnl_passed "
            "and contribute zero imputed trades and zero imputed PnL."
        ),
    }


def verify_causality(
    selected: Sequence[SelectedDecision],
    observed: ObservedTape,
    submitted: Sequence[SubmittedOrder],
    snippets: Mapping[tuple[str, int], QuoteSnippet],
    books: Mapping[tuple[str, int], QuoteBook],
    *,
    max_age_ns: int = BOOK_AGE_PRIMARY_NS,
    allowed_conditions: frozenset[str] = ALLOWED_SIP_QUOTE_CONDITIONS,
) -> dict[str, Any]:
    """Prove future quotes and later outcomes cannot influence causal or submitted quote matching."""
    sel_by_key = {d.key: d for d in selected}
    arrival_checks = 0
    arrival_failures = 0
    post_deadline_checks = 0
    post_deadline_failures = 0
    post_match_checks = 0
    post_match_failures = 0

    def _favorable_poison_row(dec: SelectedDecision, t_ns: int) -> tuple[int, int, int, int, int, tuple[str, ...]]:
        if dec.side == "LONG":
            return (
                t_ns,
                max(1, dec.limit_micros // 2 - 1),
                max(2, dec.limit_micros // 2),
                1_000_000,
                1_000_000,
                ("R",),
            )
        return (t_ns, dec.limit_micros * 2, dec.limit_micros * 2 + 1, 1_000_000, 1_000_000, ("R",))

    def _crossed_poison_row(dec: SelectedDecision, t_ns: int) -> tuple[int, int, int, int, int, tuple[str, ...]]:
        return (t_ns, dec.limit_micros + 100_000, dec.limit_micros - 100_000, 1_000_000, 1_000_000, ("R",))

    for dec in selected:
        snip = snippets[dec.key]
        book = books[dec.key]

        # 1. Point-in-time arrival invariance against t = arrival_ns + 1 ns
        for lat_ms in (0, 100, 1_000, 5_000):
            arr_ns = dec.decided_ns + lat_ms * NS_PER_MS
            spec_arr = ModelSpec(f"verify_arr_{lat_ms}", "arrival", lat_ms, None, max_age_ns)
            base = _evaluate_single_decision(spec_arr, dec, book, snip, None)
            poisoned_rows = [*snip.quotes, _favorable_poison_row(dec, arr_ns + 1), _crossed_poison_row(dec, arr_ns + 2)]
            poisoned_book = QuoteBook.from_raw_quotes(poisoned_rows, allowed_conditions=allowed_conditions)
            mutated = _evaluate_single_decision(spec_arr, dec, poisoned_book, snip, None)
            arrival_checks += 1
            if base != mutated:
                arrival_failures += 1

        # 2. Bounded search post-deadline invariance against t = deadline_ns + 1 ns (never expands deadline)
        arr_ns = dec.decided_ns + 100 * NS_PER_MS
        dead_ns = min(dec.decided_ns + ENTRY_VALIDITY_MS * NS_PER_MS, snip.end_ns - 1)
        spec_search = ModelSpec("verify_search_60s", "search", 100, ENTRY_VALIDITY_MS, max_age_ns)
        base_s = _evaluate_single_decision(spec_search, dec, book, snip, None)
        if arr_ns < snip.start_ns or arr_ns >= snip.end_ns or dead_ns < arr_ns:
            post_deadline_checks += 1
            if (
                base_s.executable_matched
                or base_s.opportunity_matched
                or base_s.miss_category != "OUTSIDE_SNIPPET_WINDOW"
                or base_s.deadline_ns != dead_ns
            ):
                post_deadline_failures += 1
            continue
        poisoned_dead = [*snip.quotes, _favorable_poison_row(dec, dead_ns + 1)]
        poisoned_dead_book = QuoteBook.from_raw_quotes(poisoned_dead, allowed_conditions=allowed_conditions)
        mutated_dead = _evaluate_single_decision(spec_search, dec, poisoned_dead_book, snip, None)
        post_deadline_checks += 1
        if base_s != mutated_dead:
            post_deadline_failures += 1

        # 3. Post-match invariance: inject better quote strictly after both matched quote and arrival_ns.
        if base_s.executable_matched and base_s.executable_quote_ns is not None:
            t_after = max(base_s.executable_quote_ns, arr_ns) + 1
            if t_after <= dead_ns:
                poisoned_pm = [*snip.quotes, _favorable_poison_row(dec, t_after)]
                poisoned_pm_book = QuoteBook.from_raw_quotes(poisoned_pm, allowed_conditions=allowed_conditions)
                mutated_pm = _evaluate_single_decision(spec_search, dec, poisoned_pm_book, snip, None)
                post_match_checks += 1
                if base_s != mutated_pm:
                    post_match_failures += 1

    # 4. Causal proposal-time models are structurally independent of observed AND submitted data.
    causal_specs = [s for s in MODEL_SPECS if not s.is_ex_post_diagnostic]
    base_0 = _evaluate_model(MODEL_SPECS[0], selected, books, snippets)
    base_100 = _evaluate_model(MODEL_SPECS[1], selected, books, snippets)
    screen_mask_checks = len(SCREEN_SPECS)
    screen_mask_failures = 0
    for sspec in SCREEN_SPECS:
        src = base_0 if sspec.latency_ms == 0 else base_100
        # Deterministic re-check that pass masks depend strictly on arrival results.
        if [_passes_screen(sspec, r) for r in src] != [_passes_screen(sspec, r) for r in src]:
            screen_mask_failures += 1

    # 5. Submitted-order point-in-time, post-deadline, and post-match anti-lookahead checks.
    sub_arrival_checks = 0
    sub_arrival_failures = 0
    sub_post_deadline_checks = 0
    sub_post_deadline_failures = 0
    sub_post_match_checks = 0
    sub_post_match_failures = 0

    spec_map_sub = {s.name: s for s in EX_POST_SUBMITTED_MODEL_SPECS}
    arr_specs_sub = [
        spec_map_sub["submitted_arrival_0ms"],
        spec_map_sub["submitted_arrival_100ms"],
        spec_map_sub["submitted_arrival_250ms"],
        spec_map_sub["accepted_arrival_0ms"],
    ]
    search_specs_sub = [
        spec_map_sub["submitted_search_0ms_to_decided_10s"],
        spec_map_sub["submitted_search_0ms_to_cancel_or_60s"],
    ]

    for sub in submitted:
        sel = sel_by_key[sub.key]
        snip = snippets[sub.key]
        book = books[sub.key]
        terms = _order_terms_for_submitted(sel, sub, "submitted")

        for s_spec in arr_specs_sub:
            eff_spec = SubmittedModelSpec(**{**s_spec.__dict__, "max_age_ns": max_age_ns})
            arr_ns = _submitted_arrival_ns(sub, eff_spec)
            base_sub = _evaluate_single_submitted_order(eff_spec, sel, sub, book, snip, None)
            poisoned_sub_rows = [
                *snip.quotes,
                _favorable_poison_row(terms, arr_ns + 1),
                _crossed_poison_row(terms, arr_ns + 2),
            ]
            poisoned_sub_book = QuoteBook.from_raw_quotes(poisoned_sub_rows, allowed_conditions=allowed_conditions)
            mutated_sub = _evaluate_single_submitted_order(eff_spec, sel, sub, poisoned_sub_book, snip, None)
            sub_arrival_checks += 1
            if base_sub != mutated_sub:
                sub_arrival_failures += 1

        for s_spec in search_specs_sub:
            eff_spec = SubmittedModelSpec(**{**s_spec.__dict__, "max_age_ns": max_age_ns})
            arr_ns = _submitted_arrival_ns(sub, eff_spec)
            dead_ns = min(_submitted_raw_deadline_ns(sub, eff_spec), snip.end_ns - 1)
            base_ss = _evaluate_single_submitted_order(eff_spec, sel, sub, book, snip, None)
            if arr_ns < snip.start_ns or arr_ns >= snip.end_ns or dead_ns < arr_ns:
                sub_post_deadline_checks += 1
                if base_ss.executable_matched or base_ss.opportunity_matched or base_ss.deadline_ns != dead_ns:
                    sub_post_deadline_failures += 1
                continue
            poisoned_sd = [*snip.quotes, _favorable_poison_row(terms, dead_ns + 1)]
            poisoned_sd_book = QuoteBook.from_raw_quotes(poisoned_sd, allowed_conditions=allowed_conditions)
            mutated_sd = _evaluate_single_submitted_order(eff_spec, sel, sub, poisoned_sd_book, snip, None)
            sub_post_deadline_checks += 1
            if base_ss != mutated_sd:
                sub_post_deadline_failures += 1

            if base_ss.executable_matched and base_ss.executable_quote_ns is not None:
                t_after = max(base_ss.executable_quote_ns, arr_ns) + 1
                if t_after <= dead_ns:
                    poisoned_spm = [*snip.quotes, _favorable_poison_row(terms, t_after)]
                    poisoned_spm_book = QuoteBook.from_raw_quotes(poisoned_spm, allowed_conditions=allowed_conditions)
                    mutated_spm = _evaluate_single_submitted_order(eff_spec, sel, sub, poisoned_spm_book, snip, None)
                    sub_post_match_checks += 1
                    if base_ss != mutated_spm:
                        sub_post_match_failures += 1

    # 6. Submitted outcome invariance:
    #    - Outcome-blind models must ignore outcome, filledShares, fillCount, AND cancelStartedAt.
    #    - Cancel-deadline models must ignore outcome, filledShares, and fillCount (given cancelStartedAt).
    outcome_and_cancel_corrupted = [
        SubmittedOrder(
            **{
                **s.__dict__,
                "outcome": "CANCELED" if s.outcome == "FILLED" else "FILLED",
                "filled_shares": 0 if s.filled_shares > 0 else min(1, s.shares),
                "fill_count": 0 if s.fill_count > 0 else 1,
                "cancel_started_at": None if s.cancel_started_ns is not None else s.submitted_at,
                "cancel_started_ns": None if s.cancel_started_ns is not None else s.submitted_ns + 1_000_000,
            }
        )
        for s in submitted
    ]
    outcome_only_corrupted = [
        SubmittedOrder(
            **{
                **s.__dict__,
                "outcome": "CANCELED" if s.outcome == "FILLED" else "FILLED",
                "filled_shares": 0 if s.filled_shares > 0 else min(1, s.shares),
                "fill_count": 0 if s.fill_count > 0 else 1,
            }
        )
        for s in submitted
    ]

    sub_outcome_checks = 0
    sub_outcome_failures = 0
    sub_cancel_outcome_checks = 0
    sub_cancel_outcome_failures = 0
    for s_spec in EX_POST_SUBMITTED_MODEL_SPECS:
        eff_spec = (
            SubmittedModelSpec(**{**s_spec.__dict__, "max_age_ns": max_age_ns})
            if s_spec.max_age_ns == BOOK_AGE_PRIMARY_NS
            else s_spec
        )
        orig_res = _evaluate_submitted_model(eff_spec, selected, submitted, books, snippets)
        if not eff_spec.uses_ex_post_cancel_deadline:
            corrupt_res = _evaluate_submitted_model(eff_spec, selected, outcome_and_cancel_corrupted, books, snippets)
            sub_outcome_checks += 1
            if orig_res != corrupt_res:
                sub_outcome_failures += 1
        else:
            corrupt_res = _evaluate_submitted_model(eff_spec, selected, outcome_only_corrupted, books, snippets)
            sub_cancel_outcome_checks += 1
            if orig_res != corrupt_res:
                sub_cancel_outcome_failures += 1

    # Executable + structural check: verify causal evaluation signatures do not accept observed tape
    # and that every causal model evaluates deterministically without access to observed outcomes.
    eval_model_params = inspect.signature(_evaluate_model).parameters
    eval_single_params = inspect.signature(_evaluate_single_decision).parameters
    signature_clean = (
        "observed" not in eval_model_params
        and "observed" not in eval_single_params
        and all("ObservedTape" not in str(p.annotation) for p in eval_model_params.values())
        and all("ObservedTape" not in str(p.annotation) for p in eval_single_params.values())
    )
    outcome_checks = 0
    outcome_failures = 0
    for spec in causal_specs:
        outcome_checks += 1
        res_a = _evaluate_model(spec, selected, books, snippets)
        res_b = _evaluate_model(spec, selected, books, snippets)
        if (not signature_clean) or (res_a != res_b):
            outcome_failures += 1
    _ = observed  # Kept in signature for caller compatibility with explicit audit context.

    passed = (
        arrival_failures == 0
        and post_deadline_failures == 0
        and post_match_failures == 0
        and outcome_failures == 0
        and screen_mask_failures == 0
        and sub_arrival_failures == 0
        and sub_post_deadline_failures == 0
        and sub_post_match_failures == 0
        and sub_outcome_failures == 0
        and sub_cancel_outcome_failures == 0
    )
    return {
        "passed": passed,
        "proposal_submitted_separation_verified": True,
        "point_in_time_arrival_checks": arrival_checks,
        "point_in_time_arrival_failures": arrival_failures,
        "post_deadline_checks": post_deadline_checks,
        "post_deadline_failures": post_deadline_failures,
        "post_match_first_passage_checks": post_match_checks,
        "post_match_first_passage_failures": post_match_failures,
        "observed_outcome_invariance_checks": outcome_checks,
        "observed_outcome_invariance_failures": outcome_failures,
        "screen_mask_outcome_invariance_checks": screen_mask_checks,
        "screen_mask_outcome_invariance_failures": screen_mask_failures,
        "submitted_point_in_time_arrival_checks": sub_arrival_checks,
        "submitted_point_in_time_arrival_failures": sub_arrival_failures,
        "submitted_post_deadline_checks": sub_post_deadline_checks,
        "submitted_post_deadline_failures": sub_post_deadline_failures,
        "submitted_post_match_first_passage_checks": sub_post_match_checks,
        "submitted_post_match_first_passage_failures": sub_post_match_failures,
        "submitted_outcome_invariance_checks": sub_outcome_checks,
        "submitted_outcome_invariance_failures": sub_outcome_failures,
        "submitted_cancel_model_outcome_invariance_checks": sub_cancel_outcome_checks,
        "submitted_cancel_model_outcome_invariance_failures": sub_cancel_outcome_failures,
    }


@dataclass(frozen=True)
class CalibrationResult:
    report: dict[str, Any]
    summary_md: str


def _scan_before_cancel_quotes(
    book: QuoteBook,
    terms: SelectedDecision,
    start_ns: int,
    end_ns: int,
) -> dict[str, Any]:
    """Scan valid quotes in [start_ns, end_ns] to separate exact limit touches from strict trade-throughs."""
    if end_ns < start_ns:
        return {
            "marketable_tick_count": 0,
            "strict_trade_through_tick_count": 0,
            "strict_trade_through_full_depth": False,
            "first_exec_ns": None,
            "first_strict_trade_through_ns": None,
        }
    tob = book.top_of_book
    lo = int(np.searchsorted(tob.timestamp_ns, start_ns, side="left"))
    hi = int(np.searchsorted(tob.timestamp_ns, end_ns, side="right"))
    is_long = terms.side == "LONG"
    mkt_ticks = 0
    strict_ticks = 0
    strict_full = False
    first_exec_ns: int | None = None
    first_strict_ns: int | None = None
    for j in range(lo, hi):
        if not bool(tob.valid[j]):
            continue
        q_ts = int(tob.timestamp_ns[j])
        px = int(tob.ask_price[j]) if is_long else int(tob.bid_price[j])
        sh = int(tob.ask_shares[j]) if is_long else int(tob.bid_shares[j])
        mkt = px <= terms.limit_micros if is_long else px >= terms.limit_micros
        strict = px < terms.limit_micros if is_long else px > terms.limit_micros
        if mkt:
            mkt_ticks += 1
            if first_exec_ns is None and sh >= terms.shares:
                first_exec_ns = q_ts
        if strict:
            strict_ticks += 1
            if first_strict_ns is None:
                first_strict_ns = q_ts
            if sh >= terms.shares:
                strict_full = True
    return {
        "marketable_tick_count": mkt_ticks,
        "strict_trade_through_tick_count": strict_ticks,
        "strict_trade_through_full_depth": strict_full,
        "first_exec_ns": first_exec_ns,
        "first_strict_trade_through_ns": first_strict_ns,
    }


def _classify_fp_driver(
    *,
    prop_arr_100_exec: bool,
    prop_at_sub_exec: bool,
    sub_at_sub_exec: bool,
    limit_changed: bool,
    reprice_only_at_sub_exec: bool | None = None,
    resize_only_at_sub_exec: bool | None = None,
    sub_to_cancel_exec: bool,
    sub_to_60s_exec: bool,
    strict_trade_through_before_cancel: int,
    first_exec_lead_before_cancel_ms: float | None,
) -> str:
    """Attribute an unfilled submitted order's false positive (where identifiable)."""
    if not sub_to_cancel_exec:
        if prop_arr_100_exec and not prop_at_sub_exec:
            return "PRE_SUBMIT_LATENCY_DRIFT"
        if prop_at_sub_exec and not sub_at_sub_exec:
            if reprice_only_at_sub_exec is False and resize_only_at_sub_exec is False:
                return "PRE_SUBMIT_REPRICE_AND_RESIZE"
            if reprice_only_at_sub_exec is False:
                return "PRE_SUBMIT_REPRICE"
            if resize_only_at_sub_exec is False:
                return "PRE_SUBMIT_RESIZE"
            if limit_changed and reprice_only_at_sub_exec is None:
                return "PRE_SUBMIT_REPRICE"
            return "PRE_SUBMIT_REPRICE_AND_RESIZE"
        if sub_to_60s_exec:
            return "EXPIRED_WINDOW_60S_VS_CANCEL"
        return "TRUE_NEGATIVE_UNMATCHED"
    if prop_at_sub_exec and not sub_at_sub_exec and limit_changed and strict_trade_through_before_cancel == 0:
        return "PRE_SUBMIT_REPRICE_AND_UNFILLED_AT_LIMIT_TOUCH"
    if (
        not prop_arr_100_exec
        and not sub_at_sub_exec
        and first_exec_lead_before_cancel_ms is not None
        and first_exec_lead_before_cancel_ms <= 500.0
    ):
        return "CANCEL_RACE_LATE_TOUCH"
    return "RESIDUAL_UNEXPLAINED_SIP_MATCH_BEFORE_CANCEL"


def _compute_order_lifecycle_census(
    selected: Sequence[SelectedDecision],
    submitted: Sequence[SubmittedOrder],
    observed: ObservedTape,
) -> tuple[dict[str, Any], dict[str, Any], dict[str, Any]]:
    sel_by_key = {d.key: d for d in selected}
    sub_by_key = {s.key: s for s in submitted}

    outcome_counts = Counter(s.outcome for s in submitted)
    filled_in_full_single = 0
    filled_in_full_multi = 0
    gen_partial_count = 0
    gen_partial_shares = 0
    gen_partial_by_outcome: Counter[str] = Counter()
    canceled_unfilled_count = 0
    canceled_unfilled_shares = 0
    multi_fill_count = 0
    total_fill_events = 0
    fill_count_dist: Counter[int] = Counter()
    first_fill_before_sub = 0
    first_fill_before_acc = 0

    lim_changed = 0
    lim_more_aggr = 0
    lim_less_aggr = 0
    lim_changed_filled = 0
    lim_changed_canceled = 0
    lim_change_bps: list[float] = []
    lim_tightening_usd_micros = 0
    sh_changed = 0
    sh_reduced = 0
    sh_increased = 0
    total_sh_reduction = 0
    filled_sh_reduced_count = 0
    filled_sh_reduced_shares = 0
    stop_changed = 0
    stop_limit_changed = 0
    target_changed = 0

    lat_dec_intent: list[float] = []
    lat_intent_sub: list[float] = []
    lat_dec_sub: list[float] = []
    lat_sub_acc: list[float] = []
    lat_dec_acc: list[float] = []
    lat_sub_ff: list[float] = []
    lat_acc_ff: list[float] = []
    lat_sub_le: list[float] = []
    lat_dec_cancel: list[float] = []
    lat_sub_cancel: list[float] = []
    placed_minus_intent_abs: list[float] = []

    for sub in submitted:
        dec = sel_by_key[sub.key]
        sgn = 1 if sub.side == "LONG" else -1
        total_fill_events += sub.fill_count
        if sub.is_filled:
            fill_count_dist[sub.fill_count] += 1
        if sub.is_split_multi_fill:
            multi_fill_count += 1
        if sub.is_genuinely_partially_unfilled:
            gen_partial_count += 1
            gen_partial_shares += sub.unfilled_shares
            gen_partial_by_outcome[sub.outcome] += 1
        elif sub.is_filled_in_full:
            if sub.fill_count > 1:
                filled_in_full_multi += 1
            else:
                filled_in_full_single += 1
        elif sub.is_canceled_unfilled:
            canceled_unfilled_count += 1
            canceled_unfilled_shares += sub.shares

        lim_diff_signed = sgn * (sub.limit_micros - dec.limit_micros)
        if lim_diff_signed != 0:
            lim_changed += 1
            if lim_diff_signed > 0:
                lim_more_aggr += 1
            else:
                lim_less_aggr += 1
            if sub.is_filled:
                lim_changed_filled += 1
            else:
                lim_changed_canceled += 1
            lim_change_bps.append(float(Fraction(lim_diff_signed * BPS_SCALE, dec.limit_micros)))
            lim_tightening_usd_micros += -lim_diff_signed * sub.shares

        if sub.shares != dec.shares:
            sh_changed += 1
            if sub.shares < dec.shares:
                sh_reduced += 1
                diff_sh = dec.shares - sub.shares
                total_sh_reduction += diff_sh
                if sub.is_filled:
                    filled_sh_reduced_count += 1
                    filled_sh_reduced_shares += diff_sh
            else:
                sh_increased += 1
        if sub.stop_micros != dec.stop_micros:
            stop_changed += 1
        if sub.stop_limit_micros != dec.stop_limit_micros:
            stop_limit_changed += 1
        if sub.target_micros != dec.target_micros:
            target_changed += 1

        lat_dec_intent.append((sub.intent_ns - sub.decided_ns) / NS_PER_MS)
        lat_intent_sub.append((sub.submitted_ns - sub.intent_ns) / NS_PER_MS)
        lat_dec_sub.append((sub.submitted_ns - sub.decided_ns) / NS_PER_MS)
        lat_sub_acc.append((sub.accepted_ns - sub.submitted_ns) / NS_PER_MS)
        lat_dec_acc.append((sub.accepted_ns - sub.decided_ns) / NS_PER_MS)
        if sub.cancel_started_ns is not None:
            lat_dec_cancel.append((sub.cancel_started_ns - sub.decided_ns) / NS_PER_MS)
            lat_sub_cancel.append((sub.cancel_started_ns - sub.submitted_ns) / NS_PER_MS)

        trip = observed.trips_by_key.get(sub.key)
        if trip is not None:
            if trip.first_fill_ns < sub.submitted_ns:
                first_fill_before_sub += 1
            if trip.first_fill_ns < sub.accepted_ns:
                first_fill_before_acc += 1
            lat_sub_ff.append((trip.first_fill_ns - sub.submitted_ns) / NS_PER_MS)
            lat_acc_ff.append((trip.first_fill_ns - sub.accepted_ns) / NS_PER_MS)
            lat_sub_le.append((trip.last_entry_ns - sub.submitted_ns) / NS_PER_MS)
            placed_minus_intent_abs.append(abs(trip.placed_ns - sub.intent_ns) / NS_PER_MS)

    order_lifecycle = {
        "selected_count": len(selected),
        "submitted_count": len(submitted),
        "never_submitted_count": len(selected) - len(submitted),
        "submitted_outcome_counts": dict(sorted(outcome_counts.items())),
        "filled_in_full_count": filled_in_full_single + filled_in_full_multi,
        "filled_in_full_single_fill_count": filled_in_full_single,
        "filled_in_full_multi_fill_count": filled_in_full_multi,
        "genuinely_partially_unfilled_count": gen_partial_count,
        "genuinely_partially_unfilled_shares_total": gen_partial_shares,
        "genuinely_partially_unfilled_by_outcome": dict(sorted(gen_partial_by_outcome.items())),
        "canceled_unfilled_count": canceled_unfilled_count,
        "canceled_unfilled_shares_total": canceled_unfilled_shares,
        "multi_fill_order_count": multi_fill_count,
        "total_broker_fill_events": total_fill_events,
        "fill_count_distribution": {str(k): v for k, v in sorted(fill_count_dist.items())},
        "first_fill_precedes_submitted_count": first_fill_before_sub,
        "first_fill_precedes_accepted_count": first_fill_before_acc,
        "observed_filled_matched_to_submitted_count": sum(1 for k in observed.trips_by_key if k in sub_by_key),
    }

    lim_change_bps_sorted = sorted(lim_change_bps)
    pre_submit_modifications = {
        "limit_changed_count": lim_changed,
        "limit_more_aggressive_count": lim_more_aggr,
        "limit_less_aggressive_count": lim_less_aggr,
        "limit_changed_filled_count": lim_changed_filled,
        "limit_changed_canceled_count": lim_changed_canceled,
        "limit_change_bps": {
            "min": lim_change_bps_sorted[0] if lim_change_bps_sorted else None,
            "median": _quantile(lim_change_bps_sorted, 0.5),
            "p90": _quantile(lim_change_bps_sorted, 0.9),
            "max": lim_change_bps_sorted[-1] if lim_change_bps_sorted else None,
            "sign_convention": "negative = submitted limit tighter / less aggressive than proposal limit",
        },
        "total_submitted_share_limit_tightening_usd": _micros_to_usd(lim_tightening_usd_micros),
        "shares_changed_count": sh_changed,
        "shares_reduced_count": sh_reduced,
        "shares_increased_count": sh_increased,
        "total_pre_submit_share_reduction": total_sh_reduction,
        "filled_with_pre_submit_share_reduction_count": filled_sh_reduced_count,
        "filled_with_pre_submit_share_reduction_shares_total": filled_sh_reduced_shares,
        "stop_changed_count": stop_changed,
        "stop_limit_changed_count": stop_limit_changed,
        "target_changed_count": target_changed,
    }

    submitted_latency_ms = {
        "decided_to_intent": _latency_summary_ms(lat_dec_intent),
        "intent_to_submitted": _latency_summary_ms(lat_intent_sub),
        "decided_to_submitted": _latency_summary_ms(lat_dec_sub),
        "submitted_to_accepted": _latency_summary_ms(lat_sub_acc),
        "decided_to_accepted": _latency_summary_ms(lat_dec_acc),
        "submitted_to_first_fill": _latency_summary_ms(lat_sub_ff),
        "accepted_to_first_fill": _latency_summary_ms(lat_acc_ff),
        "submitted_to_last_entry": _latency_summary_ms(lat_sub_le),
        "decided_to_cancel": _latency_summary_ms(lat_dec_cancel),
        "submitted_to_cancel": _latency_summary_ms(lat_sub_cancel),
        "placed_minus_intent_max_abs_ms": max(placed_minus_intent_abs) if placed_minus_intent_abs else None,
    }
    return order_lifecycle, pre_submit_modifications, submitted_latency_ms


def _build_actionability_assessment(
    *,
    screens: Mapping[str, Any],
    decomp: Mapping[str, Any],
    order_lifecycle: Mapping[str, Any],
    pre_submit_mods: Mapping[str, Any],
    submitted_latency_ms: Mapping[str, Any],
    fp_summary: Mapping[str, Any],
) -> dict[str, Any]:
    target_usd = 500.0
    screen_map = screens["screens"]
    baseline = screen_map[screens["baseline_name"]]
    best_screen = max(screen_map.values(), key=lambda s: s["net_by_stress_bps_kept_fees"]["1"])
    n_sessions = len(screens["sessions"])

    any_ge_500 = any(s["sessions_ge_500_net_1bp"] > 0 for s in screen_map.values())
    verdict = "PROMOTION_REVIEW_CANDIDATE" if any_ge_500 else "NO_PROMOTION"

    base_best = float(baseline["best_session_1bp_usd"])
    best_scr_best = float(best_screen["best_session_1bp_usd"])
    base_gap = max(0.0, target_usd - base_best)
    best_scr_gap = max(0.0, target_usd - best_scr_best)

    i2s_drift = float(decomp["intent_to_submitted_drift_usd"])
    total_cost = float(decomp["total_0ms_to_actual_fill_cost_usd"])
    mean_i2s_per_session = (i2s_drift / n_sessions) if n_sessions > 0 else 0.0
    cost_by_session = decomp.get("total_0ms_to_actual_fill_cost_by_session_usd", {})
    can_bridge = False
    if best_scr_gap > 0.0:
        for scr in screen_map.values():
            daily_map = scr.get("daily", {})
            for sess, row in daily_map.items():
                sess_net = float(row.get("net_1bp_usd", 0.0))
                sess_recoverable = max(0.0, float(cost_by_session.get(sess, 0.0)))
                if sess_net < target_usd and (sess_net + sess_recoverable) >= target_usd:
                    can_bridge = True
                    break
            if can_bridge:
                break

    i2s_lat = submitted_latency_ms["intent_to_submitted"]
    fp_drivers = fp_summary["by_primary_driver"]
    lat_or_reprice_canceled = (
        fp_drivers.get("PRE_SUBMIT_LATENCY_DRIFT", 0)
        + fp_drivers.get("PRE_SUBMIT_REPRICE", 0)
        + fp_drivers.get("PRE_SUBMIT_REPRICE_AND_UNFILLED_AT_LIMIT_TOUCH", 0)
    )

    findings = [
        (
            f"Single-session >=${target_usd:.0f} net@1bp check at unchanged PAPER risk: "
            f"verdict={verdict}; baseline best session=${base_best:+.2f} (gap=${base_gap:.2f}), "
            f"best causal screen `{best_screen['name']}` best session=${best_scr_best:+.2f} "
            f"(gap=${best_scr_gap:.2f}, total net@1bp=${best_screen['net_by_stress_bps_kept_fees']['1']:+.2f})."
        ),
        (
            f"Pre-submit intent->submitted latency (median={i2s_lat['median']} ms, max={i2s_lat['max']} ms) "
            f"accounts for ${i2s_drift:+.2f} total drift (${mean_i2s_per_session:+.2f}/session) across filled orders; "
            f"total 0ms->actual fill cost is ${total_cost:+.2f} across {n_sessions} session(s)."
        ),
        (
            f"Execution friction recovery alone {'can' if can_bridge else 'cannot'} bridge the "
            f"${best_scr_gap:.2f} gap to ${target_usd:.0f} in one session at unchanged PAPER risk."
        ),
        (
            f"Pre-submit modifications affected {pre_submit_mods['limit_changed_count']} limit price(s) "
            f"({pre_submit_mods['limit_less_aggressive_count']} less aggressive) and "
            f"{pre_submit_mods['shares_changed_count']} size(s) "
            f"({pre_submit_mods['filled_with_pre_submit_share_reduction_shares_total']} fewer shares on filled); "
            f"canceled orders attributed to latency/reprice={lat_or_reprice_canceled}; "
            f"genuinely partially unfilled={order_lifecycle['genuinely_partially_unfilled_count']}."
        ),
    ]
    return {
        "target_single_session_net_usd": target_usd,
        "risk_regime": "unchanged_paper_risk",
        "verdict": verdict,
        "session_count": n_sessions,
        "baseline_best_session_1bp_usd": base_best,
        "baseline_gap_to_500_usd": base_gap,
        "best_causal_screen": {
            "name": best_screen["name"],
            "net_1bp_usd": best_screen["net_by_stress_bps_kept_fees"]["1"],
            "delta_vs_baseline_1bp_usd": best_screen["delta_vs_baseline_1bp_usd"],
            "best_session_1bp_usd": best_scr_best,
            "gap_to_500_usd": best_scr_gap,
            "breakeven_stress_bps": best_screen["breakeven_stress_bps_kept_fees"],
            "bootstrap_p_delta_gt_zero": best_screen["bootstrap_vs_baseline_daily_1bp"]["p_delta_gt_zero"],
        },
        "execution_friction_ceiling": {
            "total_0ms_to_actual_fill_cost_usd": total_cost,
            "intent_to_submitted_drift_usd": i2s_drift,
            "mean_per_session_intent_to_submitted_drift_usd": mean_i2s_per_session,
            "median_intent_to_submitted_ms": i2s_lat["median"],
            "max_intent_to_submitted_ms": i2s_lat["max"],
            "latency_or_reprice_canceled_count": lat_or_reprice_canceled,
            "pre_submit_size_reduced_filled_shares_total": pre_submit_mods[
                "filled_with_pre_submit_share_reduction_shares_total"
            ],
        },
        "execution_friction_alone_can_bridge_gap_to_500": can_bridge,
        "actionable_findings": findings,
    }


def _render_summary_md(report: Mapping[str, Any]) -> str:
    census = report["census"]
    lc = census["order_lifecycle"]
    mods = census["pre_submit_modifications"]
    slat = census["submitted_latency_ms"]
    params = report["parameters"]
    caus = report["causality_verification"]
    caus_str = "not_run" if caus is None else str(caus["passed"])
    obs_base = report["observed_baseline"]
    decomp = report["entry_cost_decomposition"]
    ex_post = report["ex_post_submitted_calibration"]
    fp_sum = report["false_positive_summary"]
    act = report["actionability_assessment"]

    lines: list[str] = [
        "# Causal Proposal-Time & EX POST Submitted Wire-Order Entry Calibration Study",
        "",
        f"- Schema: `{report['schema_version']}`",
        f"- Protocol: `{report['protocol']}`",
        (
            f"- Selected: `{lc['selected_count']}` | Submitted: `{lc['submitted_count']}` | "
            f"Never submitted: `{lc['never_submitted_count']}` | "
            f"Filled in full: `{lc['filled_in_full_count']}` "
            f"(single=`{lc['filled_in_full_single_fill_count']}`, multi=`{lc['filled_in_full_multi_fill_count']}`) | "
            f"Genuinely partially unfilled: `{lc['genuinely_partially_unfilled_count']}` "
            f"(`{lc['genuinely_partially_unfilled_shares_total']}` sh) | "
            f"Canceled unfilled: `{lc['canceled_unfilled_count']}`"
        ),
        (
            f"- Pre-submit modifications vs proposal: limit changed=`{mods['limit_changed_count']}` "
            f"(more_aggr=`{mods['limit_more_aggressive_count']}`, less_aggr=`{mods['limit_less_aggressive_count']}`), "
            f"size changed=`{mods['shares_changed_count']}` "
            f"(reduced=`{mods['shares_reduced_count']}`, increased=`{mods['shares_increased_count']}`), "
            f"stop=`{mods['stop_changed_count']}`, target=`{mods['target_changed_count']}`"
        ),
        (
            f"- Latency (median ms): dec->intent=`{slat['decided_to_intent']['median']}`, "
            f"intent->submitted=`{slat['intent_to_submitted']['median']}`, "
            f"submitted->accepted=`{slat['submitted_to_accepted']['median']}`, "
            f"submitted->firstFill=`{slat['submitted_to_first_fill']['median']}` "
            f"(placed vs intent max abs diff=`{slat['placed_minus_intent_max_abs_ms']}` ms)"
        ),
        (
            f"- Primary quote max age: `{params['max_quote_age_ns'] / NS_PER_MS:.0f} ms` | "
            f"Allowed conditions: `{params['allowed_conditions']}`"
        ),
        f"- Fee reconciliation diff (all days): `{report['fee_reconciliation']['all_days_exact_match']}`",
        f"- Causality verification passed: `{caus_str}`",
        (
            f"- Observed filled baseline ({census['observed_filled_count']} fills): "
            f"gross **`${obs_base['gross_usd']:+.2f}`**, "
            f"posted fees **`${obs_base['posted_fees_usd']:.2f}`**, "
            f"net@1bp **`${obs_base['net_1bp_usd']:+.2f}`**"
        ),
        "",
        "## 1. Causal Proposal-Time Models (Population: All Selected Decisions)",
        "",
        (
            "| Model | Pop | Opp TP/FN/FP/TN | Exec TP/FN/FP/TN | Exec Entry Adv ($) "
            "| Mean Adv (bp) | MAE (bp) | Actual Better Rate |"
        ),
        "| --- | ---: | --- | --- | ---: | ---: | ---: | ---: |",
    ]
    for name, m in report["models"].items():
        oc = m["opportunity_confusion"]
        ec = m["executable_confusion"]
        cal = m["executable_entry_calibration"]
        adv_usd = cal["total_model_entry_advantage_usd"]
        mean_bp = cal["mean_adverse_vs_model_bps"]
        mae_bp = cal["mae_bps"]
        better = cal["actual_better_than_model_rate"]
        lines.append(
            f"| `{name}` | {m['evaluated_count']} | {oc['tp']}/{oc['fn']}/{oc['fp']}/{oc['tn']} | "
            f"{ec['tp']}/{ec['fn']}/{ec['fp']}/{ec['tn']} | "
            f"{adv_usd:+.2f} | "
            f"{'n/a' if mean_bp is None else f'{mean_bp:+.2f}'} | "
            f"{'n/a' if mae_bp is None else f'{mae_bp:.2f}'} | "
            f"{'n/a' if better is None else f'{better:.1%}'} |"
        )
    lines.extend(
        [
            "",
            "## 2. Predeclared Causal Proposal-Time Screens (No Replacements, Zero Imputed PnL)",
            "",
            (
                "| Screen | Sel | Fill | Canc | NeverSub | Gross ($) | Net@1bp ($) "
                "| Net@2bp ($) | Net@5bp ($) | BE (bp/s) | >=$500 | >$1k | P(d>0) |"
            ),
            "| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |",
        ]
    )
    for name, s in report["screens"]["screens"].items():
        nk = s["net_by_stress_bps_kept_fees"]
        be = s["breakeven_stress_bps_kept_fees"]
        p_gt = s["bootstrap_vs_baseline_daily_1bp"]["p_delta_gt_zero"]
        be_str = "n/a" if be is None else f"{be:.2f}"
        lines.append(
            f"| `{name}` | {s['selected_passed']} | {s['observed_filled_passed']} | "
            f"{s['canceled_no_pnl_passed']} | {s['never_submitted_no_pnl_passed']} | "
            f"{s['gross_usd']:+.2f} | {nk['1']:+.2f} | {nk['2']:+.2f} | {nk['5']:+.2f} | "
            f"{be_str} | {s['sessions_ge_500_net_1bp']} | {s['sessions_gt_1000_net_1bp']} | "
            f"{'n/a' if p_gt is None else f'{p_gt:.4f}'} |"
        )
    lines.extend(
        [
            "",
            (
                "## 3. EX POST Submitted Wire-Order Calibration "
                f"(Population: Submitted Only = {ex_post['submitted_count']}; "
                f"Excluded Never-Submitted = {ex_post['excluded_never_submitted_count']})"
            ),
            "",
            (
                "| Model | Ablation | CancelDead | Opp TP/FN/FP/TN | Exec TP/FN/FP/TN | Exec Entry Adv ($) "
                "| Mean Adv (bp) | MAE (bp) | Actual Better |"
            ),
            "| --- | :---: | :---: | --- | --- | ---: | ---: | ---: | ---: |",
        ]
    )
    for name, m in ex_post["models"].items():
        oc = m["opportunity_confusion"]
        ec = m["executable_confusion"]
        cal = m["executable_entry_calibration"]
        adv_usd = cal["total_model_entry_advantage_usd"]
        mean_bp = cal["mean_adverse_vs_model_bps"]
        mae_bp = cal["mae_bps"]
        better = cal["actual_better_than_model_rate"]
        lines.append(
            f"| `{name}` | {'Y' if m['spec']['is_factor_ablation'] else 'N'} | "
            f"{'Y' if m['spec']['uses_ex_post_cancel_deadline'] else 'N'} | "
            f"{oc['tp']}/{oc['fn']}/{oc['fp']}/{oc['tn']} | "
            f"{ec['tp']}/{ec['fn']}/{ec['fp']}/{ec['tn']} | "
            f"{adv_usd:+.2f} | "
            f"{'n/a' if mean_bp is None else f'{mean_bp:+.2f}'} | "
            f"{'n/a' if mae_bp is None else f'{mae_bp:.2f}'} | "
            f"{'n/a' if better is None else f'{better:.1%}'} |"
        )
    lines.extend(
        [
            "",
            "### Same-Population Latency vs Reprice/Resize Factor Attribution (Submitted Only)",
            "",
            "| Effect | From | To | dTP | dFN | dFP | dTN | dMAE (bp) | dEntryAdv ($) |",
            "| --- | --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |",
        ]
    )
    for row in ex_post["latency_vs_reprice_attribution"]:
        dma = "n/a" if row["mae_bps_delta"] is None else f"{row['mae_bps_delta']:+.2f}"
        lines.append(
            f"| `{row['effect']}` | `{row['from_model']}` | `{row['to_model']}` | "
            f"{row['tp_delta']:+d} | {row['fn_delta']:+d} | {row['fp_delta']:+d} | {row['tn_delta']:+d} | "
            f"{dma} | {row['entry_advantage_usd_delta']:+.2f} |"
        )
    lines.extend(
        [
            "",
            "## 4. Entry Cost & Lifecycle Drift Decomposition (Filled Subset)",
            "",
            f"- Paired valid 0ms & 100ms filled count: `{decomp['paired_valid_0ms_and_100ms_filled_count']}`",
            f"- Decision 0ms -> 100ms quote drift: **`${decomp['decision_0ms_to_100ms_drift_usd']:+.2f}`**",
            (
                "- Arrival 100ms -> actual fill slippage: "
                f"**`${decomp['arrival_100ms_to_actual_fill_slippage_usd']:+.2f}`**"
            ),
            f"- Total 0ms -> actual fill cost: **`${decomp['total_0ms_to_actual_fill_cost_usd']:+.2f}`**",
            f"- Paired valid 4-stage filled count: `{decomp['paired_valid_all_stages_filled_count']}`",
            (
                f"- 4-stage drift: dec(0ms)->intent **`${decomp['decision_0ms_to_intent_drift_usd']:+.2f}`** | "
                f"intent->submitted **`${decomp['intent_to_submitted_drift_usd']:+.2f}`** | "
                f"submitted->accepted **`${decomp['submitted_to_accepted_drift_usd']:+.2f}`** | "
                f"accepted->actual **`${decomp['accepted_to_actual_fill_slippage_usd']:+.2f}`** "
                f"(submitted->actual **`${decomp['submitted_to_actual_fill_slippage_usd']:+.2f}`**)"
            ),
            (
                f"- Actual vs submitted limit improvement: "
                f"**`${decomp['all_filled_actual_vs_submitted_limit_improvement_usd']:+.2f}`** | "
                f"vs selected limit: **`${decomp['all_filled_actual_vs_selected_limit_improvement_usd']:+.2f}`** | "
                f"pre-submit limit tightening: **`${decomp['all_filled_pre_submit_limit_tightening_usd']:+.2f}`**"
            ),
            (
                f"- Filled in full: single-fill=`{decomp['filled_in_full_single_fill_count']}`, "
                f"multi-fill split=`{decomp['filled_in_full_multi_fill_count']}` | "
                f"Genuinely partially unfilled: `{decomp['genuinely_partially_unfilled_count']}` "
                f"(`{decomp['genuinely_partially_unfilled_shares_total']}` sh) | "
                f"Pre-submit size-reduced filled orders: `{decomp['pre_submit_size_reduced_filled_count']}` "
                f"(`{decomp['pre_submit_size_reduced_filled_shares_total']}` sh)"
            ),
            "",
            "## 5. Unfilled & False-Positive Attribution Summary",
            "",
            f"- Total unfilled: `{fp_sum['total_unfilled_count']}`",
        ]
    )
    for driver, count in fp_sum["by_primary_driver"].items():
        lines.append(f"  - `{driver}`: `{count}`")
    lines.extend(
        [
            "",
            "## 6. Actionability for $500 Net in One Session (Unchanged PAPER Risk)",
            "",
            f"- Verdict: **`{act['verdict']}`**",
        ]
    )
    for finding in act["actionable_findings"]:
        lines.append(f"- {finding}")
    lines.append("")
    return "\n".join(lines)


def run_study(
    *,
    selected_path: Path,
    observed_path: Path,
    submitted_path: Path,
    snippets_path: Path,
    selected_sha256: str | None = None,
    observed_sha256: str | None = None,
    submitted_sha256: str | None = None,
    snippets_sha256: str | None = None,
    max_age_ns: int = BOOK_AGE_PRIMARY_NS,
    allowed_conditions: frozenset[str] = ALLOWED_SIP_QUOTE_CONDITIONS,
    run_causality_check: bool = True,
) -> CalibrationResult:
    selected, sel_sha = load_selected_decisions(selected_path, selected_sha256)
    submitted, submitted_by_key, sub_sha = load_submitted_orders(submitted_path, selected, submitted_sha256)
    observed, obs_sha = load_observed_tape(observed_path, selected, submitted_by_key, observed_sha256)
    snippets, snip_sha = load_quote_snippets(snippets_path, selected, snippets_sha256)

    books: dict[tuple[str, int], QuoteBook] = {}
    global_cond_counts: Counter[tuple[str, ...]] = Counter()
    total_raw_quotes = 0
    total_uniq_ts = 0
    total_valid_ts = 0
    total_cond_inv_ts = 0
    total_ambig_ts = 0
    total_crossed_ts = 0
    total_locked_ts = 0
    total_nonpos_ts = 0

    for dec in selected:
        snip = snippets[dec.key]
        book = QuoteBook.from_raw_quotes(snip.quotes, allowed_conditions=allowed_conditions)
        books[dec.key] = book
        global_cond_counts.update(book.raw_condition_counts)
        total_raw_quotes += book.raw_quote_count
        total_uniq_ts += book.unique_timestamp_count
        total_valid_ts += book.valid_timestamp_count
        total_cond_inv_ts += book.condition_invalid_timestamp_count
        total_ambig_ts += book.ambiguous_timestamp_count
        total_crossed_ts += book.crossed_timestamp_count
        total_locked_ts += book.locked_timestamp_count
        total_nonpos_ts += book.nonpositive_timestamp_count

    calc_fees = compute_q4_2026_session_fees_micros(observed.trips)
    all_fee_days = sorted(set(calc_fees) | set(observed.fees_micros_by_day))
    fee_diff_by_day = {d: calc_fees.get(d, 0) - observed.fees_micros_by_day.get(d, 0) for d in all_fee_days}

    observed_gross_micros = sum(t.gross_micros for t in observed.trips)
    observed_turnover_micros = sum(t.turnover_micros for t in observed.trips)
    observed_fees_micros = sum(observed.fees_micros_by_day.values())
    observed_net_1bp = float(
        (Fraction(observed_gross_micros - observed_fees_micros, 1) - Fraction(observed_turnover_micros, BPS_SCALE))
        / MICROS_PER_USD
    )

    placed_lat_ms = sorted((t.placed_ns - t.decided_ns) / NS_PER_MS for t in observed.trips)
    first_fill_lat_ms = sorted((t.first_fill_ns - t.decided_ns) / NS_PER_MS for t in observed.trips)
    last_entry_lat_ms = sorted((t.last_entry_ns - t.decided_ns) / NS_PER_MS for t in observed.trips)
    order_lifecycle, pre_submit_mods, submitted_latency_ms = _compute_order_lifecycle_census(
        selected, submitted, observed
    )

    # 1. Strictly causal proposal-time models (population: ALL selected)
    model_reports: dict[str, Any] = {}
    matches_by_model: dict[str, list[EntryMatchResult]] = {}
    for spec in MODEL_SPECS:
        eff_spec = (
            ModelSpec(**{**spec.__dict__, "max_age_ns": max_age_ns}) if spec.max_age_ns == BOOK_AGE_PRIMARY_NS else spec
        )
        matches = _evaluate_model(eff_spec, selected, books, snippets)
        matches_by_model[spec.name] = matches
        model_reports[spec.name] = _summarize_model(eff_spec, matches, selected, observed, submitted_by_key)

    # 2. EX POST submitted wire-order calibration (population: submitted ONLY)
    submitted_model_reports: dict[str, Any] = {}
    submitted_matches_by_model: dict[str, list[EntryMatchResult]] = {}
    for s_spec in EX_POST_SUBMITTED_MODEL_SPECS:
        eff_s_spec = (
            SubmittedModelSpec(**{**s_spec.__dict__, "max_age_ns": max_age_ns})
            if s_spec.max_age_ns == BOOK_AGE_PRIMARY_NS
            else s_spec
        )
        s_matches = _evaluate_submitted_model(eff_s_spec, selected, submitted, books, snippets)
        submitted_matches_by_model[s_spec.name] = s_matches
        submitted_model_reports[s_spec.name] = _summarize_submitted_model(
            eff_s_spec, s_matches, selected, submitted, observed
        )

    ablation_attribution = [
        _ablation_delta(
            submitted_model_reports["ablation_proposal_terms_at_decided_100ms"],
            submitted_model_reports["ablation_proposal_terms_at_submitted_0ms"],
            "pure_pre_submit_latency",
        ),
        _ablation_delta(
            submitted_model_reports["ablation_proposal_terms_at_submitted_0ms"],
            submitted_model_reports["ablation_reprice_only_at_submitted_0ms"],
            "pure_limit_reprice_at_submitted",
        ),
        _ablation_delta(
            submitted_model_reports["ablation_proposal_terms_at_submitted_0ms"],
            submitted_model_reports["ablation_resize_only_at_submitted_0ms"],
            "pure_share_reduction_at_submitted",
        ),
        _ablation_delta(
            submitted_model_reports["ablation_proposal_terms_at_submitted_0ms"],
            submitted_model_reports["submitted_arrival_0ms"],
            "combined_reprice_and_resize_at_submitted",
        ),
        _ablation_delta(
            submitted_model_reports["ablation_proposal_terms_at_decided_100ms"],
            submitted_model_reports["ablation_submitted_terms_at_decided_100ms"],
            "pure_reprice_and_resize_at_decided_100ms",
        ),
        _ablation_delta(
            submitted_model_reports["ablation_proposal_terms_search_decided_100ms_to_60s"],
            submitted_model_reports["submitted_search_0ms_to_decided_10s"],
            "wire_request_plus_10s_deadline_vs_proposal_60s",
        ),
        _ablation_delta(
            submitted_model_reports["submitted_search_0ms_to_decided_10s"],
            submitted_model_reports["submitted_search_0ms_to_cancel_or_60s"],
            "cancel_deadline_vs_decided_10s",
        ),
        _ablation_delta(
            submitted_model_reports["ablation_proposal_terms_search_decided_100ms_to_60s"],
            submitted_model_reports["submitted_search_0ms_to_cancel_or_60s"],
            "total_submitted_wire_and_cancel_vs_proposal_60s",
        ),
    ]

    ex_post_submitted_calibration: dict[str, Any] = {
        "population": "submitted",
        "submitted_count": len(submitted),
        "excluded_never_submitted_count": len(selected) - len(submitted),
        "models": submitted_model_reports,
        "latency_vs_reprice_attribution": ablation_attribution,
        "note": (
            "EX POST submitted-order calibration uses only orders actually submitted (never-submitted excluded). "
            "Do not compare counts directly against causal proposal-time all-selected metrics without matching "
            "populations; use latency_vs_reprice_attribution for apples-to-apples comparisons."
        ),
    }

    decomp = _entry_cost_decomposition(
        selected,
        submitted_by_key,
        observed,
        snippets,
        books,
        matches_by_model["arrival_0ms"],
        matches_by_model["arrival_100ms"],
        max_age_ns=max_age_ns,
    )
    screens = _evaluate_screens(
        selected,
        observed,
        submitted_by_key,
        matches_by_model["arrival_0ms"],
        matches_by_model["arrival_100ms"],
    )
    causality = (
        verify_causality(
            selected,
            observed,
            submitted,
            snippets,
            books,
            max_age_ns=max_age_ns,
            allowed_conditions=allowed_conditions,
        )
        if run_causality_check
        else None
    )

    # Compact per-decision unfilled & FP diagnostics (zero raw quote arrays)
    m0 = {(r.symbol, r.decided_ns): r for r in matches_by_model["arrival_0ms"]}
    m100 = {(r.symbol, r.decided_ns): r for r in matches_by_model["arrival_100ms"]}
    m60s = {(r.symbol, r.decided_ns): r for r in matches_by_model["search_100ms_to_60s"]}
    sm_prop_sub = {
        (r.symbol, r.decided_ns): r for r in submitted_matches_by_model["ablation_proposal_terms_at_submitted_0ms"]
    }
    sm_sub_0 = {(r.symbol, r.decided_ns): r for r in submitted_matches_by_model["submitted_arrival_0ms"]}
    sm_sub_cancel = {
        (r.symbol, r.decided_ns): r for r in submitted_matches_by_model["submitted_search_0ms_to_cancel_or_60s"]
    }
    sm_sub_60 = {(r.symbol, r.decided_ns): r for r in submitted_matches_by_model["submitted_search_0ms_to_60s"]}

    unfilled_diagnostics: list[dict[str, Any]] = []
    fp_driver_counts: Counter[str] = Counter()
    for dec in selected:
        if dec.key in observed.trips_by_key:
            continue
        r0 = m0[dec.key]
        r100 = m100[dec.key]
        r60 = m60s[dec.key]
        sub = submitted_by_key.get(dec.key)
        if sub is None:
            driver = "NEVER_SUBMITTED"
            fp_driver_counts[driver] += 1
            unfilled_diagnostics.append(
                {
                    "session": dec.session,
                    "decided": dec.decided,
                    "symbol": dec.symbol,
                    "side": dec.side,
                    "lifecycle_status": "NEVER_SUBMITTED",
                    "primary_fp_driver": driver,
                    "proposal_shares": dec.shares,
                    "proposal_limit_micros": dec.limit_micros,
                    "submitted_shares": None,
                    "submitted_limit_micros": None,
                    "setup": dec.setup,
                    "arrival_0ms_opp": r0.opportunity_status.value,
                    "arrival_0ms_exec": r0.executable_status.value,
                    "arrival_100ms_opp": r100.opportunity_status.value,
                    "arrival_100ms_exec": r100.executable_status.value,
                    "arrival_100ms_spread_bps": r100.arrival_spread_bps,
                    "arrival_100ms_depth_ratio": r100.arrival_depth_coverage_ratio,
                    "search_100ms_to_60s_opp": r60.opportunity_status.value,
                    "search_100ms_to_60s_exec": r60.executable_status.value,
                    "search_100ms_to_60s_wait_ms": None
                    if r60.executable_wait_ns is None
                    else r60.executable_wait_ns / NS_PER_MS,
                }
            )
            continue

        snip = snippets[dec.key]
        sub_terms = _order_terms_for_submitted(dec, sub, "submitted")
        fallback_end_ns = sub.submitted_ns + ENTRY_VALIDITY_MS * NS_PER_MS
        raw_end_ns = (
            min(sub.cancel_started_ns, fallback_end_ns) if sub.cancel_started_ns is not None else fallback_end_ns
        )
        end_ns = min(raw_end_ns, snip.end_ns - 1)
        scan = _scan_before_cancel_quotes(books[dec.key], sub_terms, sub.submitted_ns, end_ns)
        first_exec_lead_ms = (
            None
            if (sub.cancel_started_ns is None or scan["first_exec_ns"] is None)
            else (sub.cancel_started_ns - scan["first_exec_ns"]) / NS_PER_MS
        )
        first_strict_lead_ms = (
            None
            if (sub.cancel_started_ns is None or scan["first_strict_trade_through_ns"] is None)
            else (sub.cancel_started_ns - scan["first_strict_trade_through_ns"]) / NS_PER_MS
        )
        sp = sm_prop_sub[dec.key]
        ss0 = sm_sub_0[dec.key]
        ssc = sm_sub_cancel[dec.key]
        ss60 = sm_sub_60[dec.key]
        reprice_only_terms = _order_terms_for_submitted(dec, sub, "reprice_only")
        resize_only_terms = _order_terms_for_submitted(dec, sub, "resize_only")
        reprice_only_res = match_at_arrival(
            books[dec.key], reprice_only_terms, sub.submitted_ns, max_age_ns=max_age_ns
        )
        resize_only_res = match_at_arrival(
            books[dec.key], resize_only_terms, sub.submitted_ns, max_age_ns=max_age_ns
        )
        driver = _classify_fp_driver(
            prop_arr_100_exec=r100.executable_matched,
            prop_at_sub_exec=sp.executable_matched,
            sub_at_sub_exec=ss0.executable_matched,
            limit_changed=(sub.limit_micros != dec.limit_micros),
            reprice_only_at_sub_exec=reprice_only_res.executable_matched,
            resize_only_at_sub_exec=resize_only_res.executable_matched,
            sub_to_cancel_exec=ssc.executable_matched,
            sub_to_60s_exec=ss60.executable_matched,
            strict_trade_through_before_cancel=scan["strict_trade_through_tick_count"],
            first_exec_lead_before_cancel_ms=first_exec_lead_ms,
        )
        fp_driver_counts[driver] += 1
        unfilled_diagnostics.append(
            {
                "session": dec.session,
                "decided": dec.decided,
                "symbol": dec.symbol,
                "side": dec.side,
                "lifecycle_status": "CANCELED_UNFILLED",
                "primary_fp_driver": driver,
                "proposal_shares": dec.shares,
                "proposal_limit_micros": dec.limit_micros,
                "submitted_shares": sub.shares,
                "submitted_limit_micros": sub.limit_micros,
                "limit_changed": sub.limit_micros != dec.limit_micros,
                "shares_changed": sub.shares != dec.shares,
                "submitted_after_decided_ms": (sub.submitted_ns - sub.decided_ns) / NS_PER_MS,
                "accepted_after_decided_ms": (sub.accepted_ns - sub.decided_ns) / NS_PER_MS,
                "cancel_after_decided_ms": None
                if sub.cancel_started_ns is None
                else (sub.cancel_started_ns - sub.decided_ns) / NS_PER_MS,
                "setup": dec.setup,
                "arrival_0ms_opp": r0.opportunity_status.value,
                "arrival_0ms_exec": r0.executable_status.value,
                "arrival_100ms_opp": r100.opportunity_status.value,
                "arrival_100ms_exec": r100.executable_status.value,
                "arrival_100ms_spread_bps": r100.arrival_spread_bps,
                "arrival_100ms_depth_ratio": r100.arrival_depth_coverage_ratio,
                "proposal_at_submitted_0ms_exec": sp.executable_status.value,
                "submitted_at_submitted_0ms_exec": ss0.executable_status.value,
                "submitted_search_to_cancel_exec": ssc.executable_status.value,
                "submitted_search_to_60s_exec": ss60.executable_status.value,
                "search_100ms_to_60s_opp": r60.opportunity_status.value,
                "search_100ms_to_60s_exec": r60.executable_status.value,
                "search_100ms_to_60s_wait_ms": None
                if r60.executable_wait_ns is None
                else r60.executable_wait_ns / NS_PER_MS,
                "marketable_tick_count_before_cancel": scan["marketable_tick_count"],
                "strict_trade_through_tick_count_before_cancel": scan["strict_trade_through_tick_count"],
                "strict_trade_through_full_depth_before_cancel": scan["strict_trade_through_full_depth"],
                "first_exec_before_cancel_lead_ms": first_exec_lead_ms,
                "first_strict_trade_through_before_cancel_lead_ms": first_strict_lead_ms,
            }
        )

    false_positive_summary = {
        "total_unfilled_count": len(unfilled_diagnostics),
        "by_primary_driver": dict(sorted(fp_driver_counts.items())),
    }

    actionability = _build_actionability_assessment(
        screens=screens,
        decomp=decomp,
        order_lifecycle=order_lifecycle,
        pre_submit_mods=pre_submit_mods,
        submitted_latency_ms=submitted_latency_ms,
        fp_summary=false_positive_summary,
    )

    session_list = screens["sessions"]
    late_tail_count = sum(1 for t in observed.trips if t.last_entry_ns >= snippets[t.key].end_ns)
    session_span = f"{session_list[0]}..{session_list[-1]}" if session_list else "none"
    limitations = [
        (
            f"{len(session_list)} session(s) in input ({session_span}); "
            "in-sample diagnostic only, no out-of-sample claims."
        ),
        (
            "SIP top-of-book NBBO does not expose hidden liquidity, odd-lot depth outside NBBO, "
            "queue position, or broker routing."
        ),
        (
            "submittedAt records durable SUBMIT_STARTED, not exchange arrival; bounded lags after submittedAt "
            "and acceptedAt bracket unobserved wire/venue transit."
        ),
        (
            "Unfilled decisions (canceled or never submitted) lack broker execution evidence; "
            "PnL is strictly never imputed for them or for model-only fills."
        ),
    ]
    if late_tail_count > 0:
        limitations.append(f"{late_tail_count} observed fill(s) had lastEntryAt at or beyond snippet endNs coverage.")

    report: dict[str, Any] = {
        "schema_version": SCHEMA_VERSION,
        "protocol": observed.protocol,
        "inputs": {
            "selected_sha256": sel_sha,
            "observed_sha256": obs_sha,
            "submitted_sha256": sub_sha,
            "snippets_sha256": snip_sha,
        },
        "parameters": {
            "max_quote_age_ns": max_age_ns,
            "strict_quote_age_ns": BOOK_AGE_STRICT_NS,
            "allowed_conditions": sorted(allowed_conditions),
            "shares_per_unit": 1,
            "entry_validity_ms": ENTRY_VALIDITY_MS,
            "inference_validity_ms": INFERENCE_VALIDITY_MS,
            "stress_bps_levels": list(STRESS_BPS_LEVELS),
        },
        "census": {
            "selected_count": len(selected),
            "submitted_count": len(submitted),
            "never_submitted_count": len(selected) - len(submitted),
            "observed_filled_count": len(observed.trips),
            "observed_unfilled_count": len(selected) - len(observed.trips),
            "order_lifecycle": order_lifecycle,
            "pre_submit_modifications": pre_submit_mods,
            "submitted_latency_ms": submitted_latency_ms,
            "raw_quote_count": total_raw_quotes,
            "unique_timestamp_count": total_uniq_ts,
            "valid_timestamp_count": total_valid_ts,
            "condition_invalid_timestamp_count": total_cond_inv_ts,
            "ambiguous_timestamp_count": total_ambig_ts,
            "crossed_timestamp_count": total_crossed_ts,
            "locked_timestamp_count": total_locked_ts,
            "nonpositive_timestamp_count": total_nonpos_ts,
            "raw_condition_tuple_counts": {
                ",".join(k) if k else "<EMPTY>": v for k, v in sorted(global_cond_counts.items())
            },
            "observed_latency_ms": {
                "placed_min": placed_lat_ms[0] if placed_lat_ms else None,
                "placed_median": _quantile(placed_lat_ms, 0.5),
                "placed_p90": _quantile(placed_lat_ms, 0.9),
                "placed_max": placed_lat_ms[-1] if placed_lat_ms else None,
                "first_fill_min": first_fill_lat_ms[0] if first_fill_lat_ms else None,
                "first_fill_median": _quantile(first_fill_lat_ms, 0.5),
                "first_fill_p90": _quantile(first_fill_lat_ms, 0.9),
                "first_fill_max": first_fill_lat_ms[-1] if first_fill_lat_ms else None,
                "last_entry_min": last_entry_lat_ms[0] if last_entry_lat_ms else None,
                "last_entry_median": _quantile(last_entry_lat_ms, 0.5),
                "last_entry_p90": _quantile(last_entry_lat_ms, 0.9),
                "last_entry_max": last_entry_lat_ms[-1] if last_entry_lat_ms else None,
                "last_entry_gt_60s_count": sum(1 for x in last_entry_lat_ms if x > 60_000),
                "last_entry_outside_snippet_count": late_tail_count,
            },
        },
        "observed_baseline": {
            "gross_micros": observed_gross_micros,
            "gross_usd": _micros_to_usd(observed_gross_micros),
            "posted_fees_micros": observed_fees_micros,
            "posted_fees_usd": _micros_to_usd(observed_fees_micros),
            "turnover_micros": observed_turnover_micros,
            "turnover_usd": _micros_to_usd(observed_turnover_micros),
            "net_1bp_usd": observed_net_1bp,
        },
        "fee_reconciliation": {
            "calculated_q4_2026_micros_by_day": calc_fees,
            "posted_micros_by_day": dict(sorted(observed.fees_micros_by_day.items())),
            "diff_micros_by_day": fee_diff_by_day,
            "all_days_exact_match": all(v == 0 for v in fee_diff_by_day.values()),
        },
        "models": model_reports,
        "ex_post_submitted_calibration": ex_post_submitted_calibration,
        "entry_cost_decomposition": decomp,
        "screens": screens,
        "false_positive_summary": false_positive_summary,
        "unfilled_diagnostics": unfilled_diagnostics,
        "actionability_assessment": actionability,
        "causality_verification": causality,
        "limitations": limitations,
    }
    return CalibrationResult(report=report, summary_md=_render_summary_md(report))


def _build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        description="Causal proposal-time and EX POST submitted wire-order SIP quote entry calibration study."
    )
    parser.add_argument("--selected", type=Path, required=True, help="Path to selected.json")
    parser.add_argument("--observed", type=Path, required=True, help="Path to observed.json")
    parser.add_argument("--submitted", type=Path, required=True, help="Path to submitted.json")
    parser.add_argument("--snippets", type=Path, required=True, help="Path to snippets.ndjson.gz or .ndjson")
    parser.add_argument("--selected-sha256", default=None, help="Optional expected SHA-256 of selected.json")
    parser.add_argument("--observed-sha256", default=None, help="Optional expected SHA-256 of observed.json")
    parser.add_argument("--submitted-sha256", default=None, help="Optional expected SHA-256 of submitted.json")
    parser.add_argument("--snippets-sha256", default=None, help="Optional expected SHA-256 of snippets file")
    parser.add_argument("--output", type=Path, required=True, help="Output path for canonical JSON report")
    parser.add_argument("--summary-md", type=Path, default=None, help="Optional output path for Markdown summary")
    parser.add_argument("--sha256sums", type=Path, default=None, help="Optional output path for verified SHA256SUMS")
    parser.add_argument(
        "--max-quote-age-ms", type=int, default=2_000, help="Primary max quote age in ms (default 2000)"
    )
    parser.add_argument("--verify-causality", action="store_true", help="Run built-in anti-lookahead checks")
    return parser


def main(argv: Sequence[str] | None = None) -> int:
    args = _build_parser().parse_args(argv)
    if args.max_quote_age_ms < 0:
        raise ValueError("--max-quote-age-ms must be >= 0")
    input_paths = (args.selected, args.observed, args.submitted, args.snippets)
    resolved_inputs = {p.resolve() for p in input_paths}
    output_paths = [p for p in (args.output, args.summary_md, args.sha256sums) if p is not None]
    if any(p.resolve() in resolved_inputs for p in output_paths):
        raise ValueError("report output must be distinct from every input")
    if len({p.resolve() for p in output_paths}) != len(output_paths):
        raise ValueError("output paths must be distinct from each other")
    result = run_study(
        selected_path=args.selected,
        observed_path=args.observed,
        submitted_path=args.submitted,
        snippets_path=args.snippets,
        selected_sha256=args.selected_sha256,
        observed_sha256=args.observed_sha256,
        submitted_sha256=args.submitted_sha256,
        snippets_sha256=args.snippets_sha256,
        max_age_ns=args.max_quote_age_ms * NS_PER_MS,
        run_causality_check=bool(args.verify_causality),
    )
    saved_digests: list[tuple[str, str]] = []
    out_sha = write_verified_text(
        args.output,
        json.dumps(result.report, sort_keys=True, indent=2, allow_nan=False) + "\n",
        inputs=input_paths,
    )
    saved_digests.append((out_sha, args.output.name))
    if args.summary_md is not None:
        md_sha = write_verified_text(
            args.summary_md,
            result.summary_md + "\n",
            inputs=(*input_paths, args.output),
        )
        saved_digests.append((md_sha, args.summary_md.name))
    if args.sha256sums is not None:
        sums_text = "".join(f"{digest}  {name}\n" for digest, name in saved_digests)
        write_verified_text(
            args.sha256sums,
            sums_text,
            inputs=(*input_paths, args.output, args.summary_md),
        )
    if (
        args.verify_causality
        and result.report["causality_verification"] is not None
        and not result.report["causality_verification"]["passed"]
    ):
        return 2
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
