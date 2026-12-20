"""Multi-slot chronological counterfactual replay & cohort calibration for Jev v50-v52.

Pure-stdlib, exact integer-microdollar implementation matching Bayn's verified TypeScript
source semantics:
- ``src/jev/decision.ts``: target extension cent quantization, capped-2R composite ranking
  with deterministic tie-breakers, concurrent disjoint headroom capping.
- ``src/jev/composite-scoring.ts``: joint confirmation and half-ceil-6dp composite rank.
- ``src/jev/intraday-alpha-filter.ts``: breakdown exclusions, ``[0.25, 0.50)`` dead-zone,
  90% short displayed bid-depth coverage, v51 ``0.05R`` floor, v52 ``10bp`` target floor and
  ``>=75bp`` wide-stop ``0.50R`` floor, and 15m same-side post-stop cooldown.
- ``src/jev/portfolio-risk-allocator.ts``: symbol cluster taxonomy and exposure caps.
- ``src/execution/be30.ts``: ``BE20`` / ``BE25`` / ``BE30`` breakeven ratchet and protective
  stop-limit collar.
- Q4 2026 Alpaca equity regulatory fee schedule (SEC/TAF/CAT).

Strictly offline diagnostic research tooling. Never executes orders, reads credentials, or
fabricates provider judgments. All run outputs must remain outside the repository checkout.
"""

from __future__ import annotations

import argparse
import collections
import dataclasses
import functools
import json
import math
import random
import statistics
import sys
from collections.abc import Iterable, Mapping, Sequence
from dataclasses import dataclass
from datetime import UTC, datetime
from decimal import Decimal, InvalidOperation
from pathlib import Path
from typing import Any

from .study_io import read_evidence, write_verified

MICROS_PER_DOLLAR = 1_000_000
CENT_MICROS = 10_000
ATOMS_PER_SHARE = 1_000_000_000
BPS_SCALE = 10_000
EV_PROBABILITY_SCALE = 10_000
MAX_COMPOSITE_RR_CAP_MULTIPLE = 2
COMPOSITE_SCORE_MAXIMUM = 4
COMPOSITE_DECIMAL_SCALE = 1_000_000

PROTOCOL_V44 = "bayn.jev.protocol.v44"
PROTOCOL_V47 = "bayn.jev.protocol.v47"
PROTOCOL_V49 = "bayn.jev.protocol.v49"
PROTOCOL_V50 = "bayn.jev.protocol.v50"
PROTOCOL_V52 = "bayn.jev.protocol.v52"

LONG_PROPOSAL_SCHEMA = "bayn.entry-proposal.v1"
SHORT_PROPOSAL_SCHEMA = "bayn.equity-short-entry-proposal.v1"
V44_EVIDENCE_SCHEMA = "bayn.jev-long-short-proposal-evidence.v2"
V49_EVIDENCE_SCHEMA = "bayn.jev-proposal-evidence.v3"

HISTORICAL_SP100_SYMBOLS = frozenset({"AAPL", "AMZN", "GOOGL", "INTC", "META", "MSFT", "MU", "NFLX", "NVDA", "TSLA"})
V52_CANDIDATE_SYMBOLS = frozenset(
    {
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
    }
)

# Exact cluster taxonomy from src/jev/portfolio-risk-allocator.ts
CLUSTER_BY_SYMBOL: Mapping[str, str] = {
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

EXCLUDED_BREAKDOWN_SETUPS = frozenset({"BASE_BREAKDOWN", "ORB30_BREAKDOWN_SHORT"})
LONG_SETUPS = frozenset({"BASE_BREAKOUT", "SUPPORT_RECOVERY"})
SHORT_SETUPS = frozenset({"RESISTANCE_REJECTION", "BASE_BREAKDOWN", "ORB30_BREAKDOWN_SHORT"})

SHORT_BID_DEPTH_MIN_COVERAGE_BPS = 9_000
DEAD_ZONE_MIN_BPS = 2_500
DEAD_ZONE_MAX_BPS = 5_000
V51_MIN_RR_BPS = 500
V52_MIN_TARGET_BPS = 10
V52_WIDE_STOP_BPS = 75
V52_WIDE_STOP_MIN_RR_BPS = 5_000

FLATTEN_BEFORE_CLOSE_MINUTES = 5
BE_BUFFER_BPS = 5
BE_LIMIT_SLIPPAGE_BPS = 5
DEFAULT_POST_STOP_COOLDOWN_MINUTES = 15
DEFAULT_STRESS_BPS_PER_SIDE = (0, 1, 2, 3, 5)
DEFAULT_EQUITY_MICROS = 92_900_000_000

# Q4 2026 regulatory fee schedule constants (src/strategy/execution-model/fees.ts)
SEC_SELL_RATE_MILLI_BPS = 206_000
TAF_SELL_PER_SHARE_MICROS = 195
TAF_MAX_PER_ORDER_MICROS = 9_790_000
CAT_PER_SHARE_MICROS = 3

VALID_STOP_MODES = frozenset({"stop_price", "stop_limit_conservative"})
VALID_ENTRY_MODES = frozenset({"limit_or_better", "strict_trade_through_at_limit"})
VALID_ALPHA_MODES = frozenset({"none", "v50", "v51", "v52", "v52_min_target_only", "v52_wide_stop_only"})
VALID_RANK_MODES = frozenset({"native", "capped2r", "ev"})
VALID_V44_GATES = frozenset({"v44_strict", "v49_joint"})
VALID_V44_OBS_FILTERS = frozenset({"none", "obs_lt_070", "obs_le_030"})
VALID_DEPTH_MODES = frozenset({"none", "planned_shares", "reference_18bp"})

NON_JEV_EARLY_CLOSE_DATE = "2026-11-27"
NON_JEV_ZERO_FILL_DATES = ("2026-11-30", "2026-12-01")
DEFAULT_REGULAR_CLOSE_HHMM_UTC = "21:00:00Z"

REPORTED_V52_DOC_CLAIM: Mapping[str, Any] = {
    "source": "docs/bayn/v52-intraday-10x-candidate.md",
    "net_2bp_14d_usd": 4495,
    "net_3bp_14d_usd": 4030,
    "true_oos_2bp_usd": 1581,
    "true_oos_3bp_usd": 1423,
    "sharpe_2bp": 10.52,
    "max_dd_usd": 262,
    "min_loso_usd": 3154,
}


# ---------------------------------------------------------------------------
# Exact integer & decimal arithmetic helpers
# ---------------------------------------------------------------------------


def ceil_div(numerator: int, denominator: int) -> int:
    if denominator <= 0:
        raise ValueError("denominator must be positive")
    return -((-numerator) // denominator)


def floor_to_cent(micros: int) -> int:
    return (micros // CENT_MICROS) * CENT_MICROS


def ceil_to_cent(micros: int) -> int:
    return ceil_div(micros, CENT_MICROS) * CENT_MICROS


def units_half_ceil_6(value: float | int | str | Decimal) -> int:
    """Round value to 6 decimal places using half-ceil, returning scaled integer."""
    try:
        dec = Decimal(str(value))
    except InvalidOperation as exc:
        raise ValueError(f"Invalid decimal value: {value!r}") from exc
    if not dec.is_finite():
        raise ValueError(f"Non-finite decimal value: {value!r}")
    scaled = dec * COMPOSITE_DECIMAL_SCALE
    floored = math.floor(scaled)
    return floored + 1 if (scaled - floored) >= Decimal("0.5") else floored


def composite_rank(
    *,
    setup: float | int | str | Decimal,
    stop: float | int | str | Decimal,
    cleanliness: float | int | str | Decimal,
    momentum: float | int | str | Decimal,
    path: float | int | str | Decimal,
    exhaustion: float | int | str | Decimal,
) -> int:
    """Exact numerator of the six-way composite mean over 24,000,000."""
    return (
        COMPOSITE_SCORE_MAXIMUM
        * (units_half_ceil_6(setup) + units_half_ceil_6(stop) + units_half_ceil_6(1) - units_half_ceil_6(exhaustion))
        + units_half_ceil_6(cleanliness)
        + units_half_ceil_6(momentum)
        + units_half_ceil_6(path)
    )


def parse_utc_minute(ts: str) -> int:
    """Parse an ISO-8601 UTC timestamp into integer epoch minutes."""
    if not isinstance(ts, str) or not ts:
        raise ValueError(f"Invalid UTC timestamp: {ts!r}")
    parsed = datetime.fromisoformat(ts.replace("Z", "+00:00"))
    if parsed.tzinfo is None:
        raise ValueError(f"Timestamp must include timezone: {ts!r}")
    return int(parsed.astimezone(UTC).timestamp()) // 60


def decimal_to_micros_exact(value: Any, label: str = "price") -> int:
    if isinstance(value, bool) or not isinstance(value, (int, float, str, Decimal)):
        raise ValueError(f"Invalid numeric value for {label}: {value!r}")
    try:
        dec = Decimal(str(value))
    except InvalidOperation as exc:
        raise ValueError(f"Invalid decimal for {label}: {value!r}") from exc
    if not dec.is_finite():
        raise ValueError(f"Non-finite decimal for {label}: {value!r}")
    scaled = dec * MICROS_PER_DOLLAR
    if scaled != int(scaled):
        rounded = int(scaled.to_integral_value())
        if abs(scaled - rounded) > Decimal("1e-6"):
            raise ValueError(f"Sub-microdollar precision in {label}: {value!r}")
        return rounded
    return int(scaled)


def calculate_reg_fees_micros(*, shares: int, sell_notional_micros: int) -> int:
    """Exact Q4 2026 regulatory equity fees (SEC + TAF sell + CAT both legs)."""
    if shares <= 0 or sell_notional_micros < 0:
        raise ValueError(f"Invalid fee inputs: shares={shares}, sell_notional_micros={sell_notional_micros}")
    sec_fee = (sell_notional_micros * SEC_SELL_RATE_MILLI_BPS) // (BPS_SCALE * MICROS_PER_DOLLAR)
    taf_fee = min(shares * TAF_SELL_PER_SHARE_MICROS, TAF_MAX_PER_ORDER_MICROS)
    cat_fee = shares * CAT_PER_SHARE_MICROS * 2
    return sec_fee + taf_fee + cat_fee


def extend_target_micros(
    *,
    side: str,
    entry_micros: int,
    original_target_micros: int,
    multiplier_bps: int,
) -> int:
    """Exact parity with ``exitPlanForProtocol`` in ``src/jev/decision.ts:250-304``."""
    if side not in ("LONG", "SHORT"):
        raise ValueError(f"Unsupported side: {side!r}")
    if entry_micros <= 0 or original_target_micros <= 0 or multiplier_bps <= 0:
        raise ValueError("entry, target, and multiplier_bps must be positive")
    if multiplier_bps == BPS_SCALE:
        return original_target_micros
    if side == "LONG":
        if original_target_micros <= entry_micros:
            return original_target_micros
        raw = entry_micros + ((original_target_micros - entry_micros) * multiplier_bps) // BPS_SCALE
        quantized = floor_to_cent(raw)
        return quantized if quantized > original_target_micros else original_target_micros
    # SHORT
    if original_target_micros >= entry_micros:
        return original_target_micros
    raw = entry_micros - ((entry_micros - original_target_micros) * multiplier_bps) // BPS_SCALE
    if raw <= 0:
        return original_target_micros
    quantized = ceil_to_cent(raw)
    return quantized if 0 < quantized < original_target_micros else original_target_micros


# ---------------------------------------------------------------------------
# Data models
# ---------------------------------------------------------------------------


@dataclass(frozen=True)
class Bar1m:
    open_micros: int
    high_micros: int
    low_micros: int
    close_micros: int
    volume: int


@dataclass(frozen=True)
class CandidateProposal:
    protocol: str
    cohort: str
    session: str
    cycle_id: str
    decision_at: str
    decision_minute: int
    entry_minute: int
    closes_minute: int
    equity_micros: int
    symbol: str
    proposal_id: str
    side: str
    setup: str
    entry_micros: int
    stop_micros: int
    target_micros: int
    max_hold_minutes: int
    modeled_gain_micros: int
    modeled_loss_micros: int
    rr_bps: int
    target_distance_micros: int
    stop_distance_micros: int
    planned_shares: int
    structural_support: float
    composite_rank: int | None
    v44_score: float
    obstruction_noul: float | None
    bid_depth_coverage: str | None
    short_bid_size: int | None
    selected_live: bool


@dataclass(frozen=True)
class DecisionCut:
    session: str
    decision_minute: int
    closes_minute: int
    equity_micros: int
    decision_at: str
    protocol: str
    cohort: str
    cycle_id: str
    proposals: tuple[CandidateProposal, ...]


@dataclass(frozen=True)
class ObservedEpisode:
    session: str
    cycle_id: str
    symbol: str
    side: str
    shares: int
    gross_micros: int
    turnover_micros: int
    entry_notional_micros: int
    exit_notional_micros: int
    first_fill_at: str
    last_exit_at: str


@dataclass(frozen=True)
class ArmConfig:
    name: str
    max_positions: int = 1
    risk_budget_bps: int = 18
    symbol_cap_bps: int = 2_000
    gross_cap_bps: int = 15_000
    net_cap_bps: int = 10_000
    open_risk_cap_bps: int | None = None
    max_same_dir_per_cluster: int = 2
    hard_halt_dd_bps: int | None = None
    entry_cutoff_before_close_min: int = 5
    be_trigger_bps: int = 30
    be_buffer_bps: int = BE_BUFFER_BPS
    be_limit_slip_bps: int = BE_LIMIT_SLIPPAGE_BPS
    stop_limit_slip_bps: int = 5
    target_extension_bps: int = BPS_SCALE
    alpha_mode: str = "v50"
    rank_mode: str = "native"
    cooldown_minutes: int = DEFAULT_POST_STOP_COOLDOWN_MINUTES
    stop_mode: str = "stop_price"
    entry_mode: str = "limit_or_better"
    v44_max_hold_override: int | None = None
    v44_depth_mode: str = "planned_shares"
    v49_require_bid_depth_full: bool = False

    def validate(self) -> None:
        if self.max_positions < 1 or self.max_positions > 22:
            raise ValueError(f"max_positions out of range: {self.max_positions}")
        if self.risk_budget_bps <= 0 or self.symbol_cap_bps <= 0:
            raise ValueError("risk_budget_bps and symbol_cap_bps must be positive")
        if self.gross_cap_bps <= 0 or self.net_cap_bps < 0:
            raise ValueError("gross_cap_bps must be > 0 and net_cap_bps >= 0")
        if self.max_same_dir_per_cluster not in (1, 2):
            raise ValueError(f"max_same_dir_per_cluster must be 1 or 2, got {self.max_same_dir_per_cluster}")
        if self.alpha_mode not in VALID_ALPHA_MODES:
            raise ValueError(f"Unsupported alpha_mode: {self.alpha_mode!r}")
        if self.rank_mode not in VALID_RANK_MODES:
            raise ValueError(f"Unsupported rank_mode: {self.rank_mode!r}")
        if self.stop_mode not in VALID_STOP_MODES:
            raise ValueError(f"Unsupported stop_mode: {self.stop_mode!r}")
        if self.entry_mode not in VALID_ENTRY_MODES:
            raise ValueError(f"Unsupported entry_mode: {self.entry_mode!r}")
        if self.v44_depth_mode not in VALID_DEPTH_MODES:
            raise ValueError(f"Unsupported v44_depth_mode: {self.v44_depth_mode!r}")


@dataclass(frozen=True)
class TradeResult:
    filled: bool
    reason: str
    gross_micros: int = 0
    turnover_micros: int = 0
    fee_micros: int = 0
    free_minute: int = 0
    entry_fill_micros: int = 0
    exit_fill_micros: int = 0
    entry_notional_micros: int = 0
    return_bps: float = 0.0
    stopped: bool = False


@dataclass(frozen=True)
class AlphaEvaluation:
    admitted: bool
    reason: str | None


@dataclass(frozen=True)
class HeadroomResult:
    allowed_shares: int
    blocked_reason: str | None


# ---------------------------------------------------------------------------
# Strict loaders & cohort compatibility audit
# ---------------------------------------------------------------------------


def load_iex_bars(path: Path, expected_sha256: str | None = None) -> tuple[dict[tuple[str, int], Bar1m], str]:
    """Load validated 1-minute regular-session IEX bars keyed by ``(symbol, epoch_minute)``."""
    raw_bytes, digest = read_evidence(path, expected_sha256)
    doc = json.loads(raw_bytes.decode("utf-8"))
    if not isinstance(doc, Mapping):
        raise ValueError("Bars JSON must be an object keyed by session date")
    bars_root = doc["bars"] if "bars" in doc and isinstance(doc["bars"], Mapping) else doc
    out: dict[tuple[str, int], Bar1m] = {}
    for session, sym_map in sorted(bars_root.items()):
        if not isinstance(session, str) or not isinstance(sym_map, Mapping):
            raise ValueError(f"Invalid session entry in bars file: {session!r}")
        for sym, rows in sorted(sym_map.items()):
            if not isinstance(sym, str) or not isinstance(rows, list):
                raise ValueError(f"Invalid bars list for {session}/{sym}")
            prev_ts = -1
            for row in rows:
                if not isinstance(row, list) or len(row) != 6:
                    raise ValueError(f"Malformed bar row for {session}/{sym}: {row!r}")
                ts_sec, op, hi, lo, cl, vol = row
                if isinstance(ts_sec, bool) or not isinstance(ts_sec, int):
                    raise ValueError(f"Bar timestamp must be integer seconds for {session}/{sym}: {ts_sec!r}")
                if ts_sec <= prev_ts:
                    raise ValueError(f"Non-monotonic bar timestamp for {session}/{sym}: {ts_sec} <= {prev_ts}")
                prev_ts = ts_sec
                o_m = decimal_to_micros_exact(op, f"{sym}.open")
                h_m = decimal_to_micros_exact(hi, f"{sym}.high")
                l_m = decimal_to_micros_exact(lo, f"{sym}.low")
                c_m = decimal_to_micros_exact(cl, f"{sym}.close")
                if min(o_m, h_m, l_m, c_m) <= 0:
                    raise ValueError(f"Non-positive bar price for {session}/{sym}@{ts_sec}")
                if h_m < max(o_m, c_m, l_m) or l_m > min(o_m, c_m, h_m):
                    raise ValueError(f"Invalid OHLC bounds for {session}/{sym}@{ts_sec}")
                if isinstance(vol, bool) or not isinstance(vol, (int, float)) or vol < 0:
                    raise ValueError(f"Invalid bar volume for {session}/{sym}@{ts_sec}: {vol!r}")
                out[(sym, ts_sec // 60)] = Bar1m(o_m, h_m, l_m, c_m, int(vol))
    if not out:
        raise ValueError("Bars dataset is empty")
    return out, digest


def load_observed_round_trips(
    path: Path, expected_sha256: str | None = None
) -> tuple[list[ObservedEpisode], dict[str, int], str]:
    """Load reconciled Alpaca round-trip episodes and posted daily fees."""
    raw_bytes, digest = read_evidence(path, expected_sha256)
    doc = json.loads(raw_bytes.decode("utf-8"))
    if not isinstance(doc, Mapping) or "episodes" not in doc or "posted_fees_micros_by_day" not in doc:
        raise ValueError("observed_round_trips JSON missing required 'episodes' or 'posted_fees_micros_by_day'")
    raw_eps = doc["episodes"]
    raw_fees = doc["posted_fees_micros_by_day"]
    if not isinstance(raw_eps, list) or not isinstance(raw_fees, Mapping):
        raise ValueError("Invalid types in observed_round_trips JSON")
    episodes: list[ObservedEpisode] = []
    for ep in raw_eps:
        if not isinstance(ep, Mapping):
            raise ValueError(f"Malformed episode entry: {ep!r}")
        side = str(ep["side"]).upper()
        if side not in ("LONG", "SHORT"):
            raise ValueError(f"Invalid episode side: {side!r}")
        shares = int(ep["shares"])
        if shares <= 0:
            raise ValueError(f"Episode shares must be positive: {ep!r}")
        episodes.append(
            ObservedEpisode(
                session=str(ep["session"]),
                cycle_id=str(ep["cycle_id"]),
                symbol=str(ep["symbol"]),
                side=side,
                shares=shares,
                gross_micros=int(ep["gross_micros"]),
                turnover_micros=int(ep["turnover_micros"]),
                entry_notional_micros=int(ep["entry_notional_micros"]),
                exit_notional_micros=int(ep["exit_notional_micros"]),
                first_fill_at=str(ep["first_fill_at"]),
                last_exit_at=str(ep["last_exit_at"]),
            )
        )
    fees = {str(day): int(amount) for day, amount in raw_fees.items()}
    return episodes, fees, digest


def load_cohort_decisions(
    paths: Sequence[Path],
    *,
    short_quotes_path: Path | None = None,
    expected_sha256_by_path: Mapping[Path, str | None] | None = None,
) -> tuple[list[dict[str, Any]], dict[tuple[str, str], int], dict[str, str]]:
    """Load unified or split v44/v49 decision JSON files plus optional authentic short quotes."""
    digests: dict[str, str] = {}
    rows: list[dict[str, Any]] = []
    quotes: dict[tuple[str, str], int] = {}

    for path in paths:
        expected = expected_sha256_by_path.get(path) if expected_sha256_by_path else None
        raw_bytes, digest = read_evidence(path, expected)
        digests[str(path)] = digest
        doc = json.loads(raw_bytes.decode("utf-8"))
        if isinstance(doc, list):
            extracted = doc
        elif isinstance(doc, Mapping) and isinstance(doc.get("rows"), list):
            extracted = doc["rows"]
        else:
            raise ValueError(f"Decision file {path} must be a JSON list or an object with a 'rows' list")
        for rec in extracted:
            if not isinstance(rec, Mapping) or "cycle_id" not in rec or "session" not in rec or "protocol" not in rec:
                raise ValueError(f"Malformed decision record in {path}")
            row_copy = dict(rec)
            # Harvest embedded authentic short quotes from unified file if present
            embedded = row_copy.get("short_quotes")
            if isinstance(embedded, Mapping):
                for sym, qrec in embedded.items():
                    if isinstance(qrec, Mapping) and "bid_size" in qrec:
                        quotes[(str(row_copy["cycle_id"]), str(sym))] = int(qrec["bid_size"])
            rows.append(row_copy)

    if short_quotes_path is not None:
        expected_q = expected_sha256_by_path.get(short_quotes_path) if expected_sha256_by_path else None
        raw_q, q_digest = read_evidence(short_quotes_path, expected_q)
        digests[str(short_quotes_path)] = q_digest
        q_doc = json.loads(raw_q.decode("utf-8"))
        q_list = q_doc["quotes"] if isinstance(q_doc, Mapping) and isinstance(q_doc.get("quotes"), list) else q_doc
        if not isinstance(q_list, list):
            raise ValueError(f"Invalid short quotes schema in {short_quotes_path}")
        for qrec in q_list:
            if (
                not isinstance(qrec, Mapping)
                or "cycle_id" not in qrec
                or "symbol" not in qrec
                or "bid_size" not in qrec
            ):
                raise ValueError(f"Malformed short quote record in {short_quotes_path}")
            quotes[(str(qrec["cycle_id"]), str(qrec["symbol"]))] = int(qrec["bid_size"])

    if not rows:
        raise ValueError("Decision dataset is empty")
    return rows, quotes, digests


def audit_cohort_compatibility(
    raw_rows: Sequence[Mapping[str, Any]],
    episodes: Sequence[ObservedEpisode],
) -> dict[str, Any]:
    """Audit schema, model, universe, hold-window, and live-hold censorship across cohorts."""
    models = collections.Counter(str(r.get("m") or "UNKNOWN") for r in raw_rows)
    protocols = collections.Counter(str(r.get("protocol") or "UNKNOWN") for r in raw_rows)
    sessions_by_proto: dict[str, set[str]] = collections.defaultdict(set)
    symbols_seen: set[str] = set()
    hold_mins_by_proto: dict[str, collections.Counter[int]] = collections.defaultdict(collections.Counter)
    depth_buckets_v49: collections.Counter[str] = collections.Counter()
    det_obs_v49: collections.Counter[str] = collections.Counter()

    for r in raw_rows:
        proto = str(r.get("protocol") or "UNKNOWN")
        sessions_by_proto[proto].add(str(r.get("session")))
        if r.get("sym"):
            symbols_seen.add(str(r["sym"]))
        gate_map = r.get("gate") if isinstance(r.get("gate"), Mapping) else {}
        for p in r.get("props") or []:
            if not isinstance(p, Mapping):
                continue
            mh = p.get("maximumHoldingMinutes")
            if mh is not None:
                hold_mins_by_proto[proto][int(mh)] += 1
            if proto == PROTOCOL_V49:
                setup = (p.get("source") or {}).get("setup")
                g = gate_map.get(setup, {}) if isinstance(gate_map, Mapping) else {}
                mb = g.get("microstructureBuckets") if isinstance(g, Mapping) else {}
                bc = mb.get("bidDepthCoverage") if isinstance(mb, Mapping) else None
                depth_buckets_v49[str(bc or "MISSING")] += 1
                det_obs_v49[str(g.get("deterministicTargetObstruction") or "MISSING")] += 1

    # Estimate live-hold censorship minutes per regular session
    censored_mins_by_day: dict[str, int] = collections.defaultdict(int)
    for ep in episodes:
        if ep.session == NON_JEV_EARLY_CLOSE_DATE:
            continue
        start_m = parse_utc_minute(ep.first_fill_at)
        end_m = parse_utc_minute(ep.last_exit_at)
        censored_mins_by_day[ep.session] += max(0, end_m - start_m)

    missing_v52_symbols = sorted(V52_CANDIDATE_SYMBOLS - symbols_seen)
    live_v50_sessions = sorted(sessions_by_proto.get(PROTOCOL_V50, set()))
    live_v52_sessions = sorted(sessions_by_proto.get(PROTOCOL_V52, set()))

    return {
        "row_count": len(raw_rows),
        "models": dict(sorted(models.items())),
        "protocols": dict(sorted(protocols.items())),
        "sessions_by_protocol": {k: sorted(v) for k, v in sorted(sessions_by_proto.items())},
        "live_v50_jev116_session_count": len(live_v50_sessions),
        "live_v52_session_count": len(live_v52_sessions),
        "symbols_observed": sorted(symbols_seen),
        "historical_universe_size": len(symbols_seen),
        "v52_universe_size": len(V52_CANDIDATE_SYMBOLS),
        "missing_v52_symbols": missing_v52_symbols,
        "max_hold_minutes_by_protocol": {k: dict(sorted(v.items())) for k, v in sorted(hold_mins_by_proto.items())},
        "v49_bid_depth_buckets": dict(sorted(depth_buckets_v49.items())),
        "v49_deterministic_target_obstruction": dict(sorted(det_obs_v49.items())),
        "schema_differences": {
            PROTOCOL_V44: f"{V44_EVIDENCE_SCHEMA}: 3 Nouls only (confirmed, stop_invalidates, target_obstructed); "
            "no composite scores/regime/microstructureBuckets; maxHold=15m.",
            PROTOCOL_V49: f"{V49_EVIDENCE_SCHEMA}: 2 Nouls + 3 Scores + intraday_regime + compositeGateEvidence; "
            "maxHold=45m.",
        },
        "live_hold_censorship": {
            "total_censored_minutes_14d": sum(censored_mins_by_day.values()),
            "total_session_minutes_14d": 14 * 390,
            "censored_fraction": round(sum(censored_mins_by_day.values()) / (14 * 390), 4),
            "by_session_minutes": dict(sorted(censored_mins_by_day.items())),
        },
        "compatibility_warnings": [
            "Zero live v50 (jev-1.16.0) sessions exist in the historical cohort; 100% of rows used jev-1.14.0.",
            f"{len(missing_v52_symbols)} of 17 v52CandidateSymbols have zero historical Jev evaluations: "
            + ", ".join(missing_v52_symbols),
            "v44 uses 15m native maxHold and v2 3-Noul evidence; v49 uses 45m maxHold and v3 composite evidence.",
            "Live-hold censorship removes candidate cuts during active Paper positions, limiting replacement fidelity.",
        ],
    }


# ---------------------------------------------------------------------------
# Decision cut construction (cohort-faithful gates)
# ---------------------------------------------------------------------------


def build_decision_cuts(
    raw_rows: Sequence[Mapping[str, Any]],
    *,
    short_quotes: Mapping[tuple[str, str], int] | None = None,
    v44_gate: str = "v44_strict",
    v44_obs_filter: str = "obs_le_030",
    v44_max_hold_override: int | None = None,
) -> list[DecisionCut]:
    """Build chronological qualified decision cuts using cohort-faithful gate rules."""
    if v44_gate not in VALID_V44_GATES:
        raise ValueError(f"Invalid v44_gate: {v44_gate!r}")
    if v44_obs_filter not in VALID_V44_OBS_FILTERS:
        raise ValueError(f"Invalid v44_obs_filter: {v44_obs_filter!r}")

    by_cycle: dict[str, list[Mapping[str, Any]]] = collections.defaultdict(list)
    for rec in raw_rows:
        by_cycle[str(rec["cycle_id"])].append(rec)

    quotes = short_quotes or {}
    cuts: list[DecisionCut] = []

    for cid, crows in by_cycle.items():
        r0 = crows[0]
        session = str(r0["session"])
        proto = str(r0["protocol"])
        cohort = str(r0.get("cohort") or ("v49" if proto == PROTOCOL_V49 else "v44"))
        decision_at = str(r0["dt"])
        dec_min = parse_utc_minute(decision_at)
        closes_min = parse_utc_minute(f"{session}T{DEFAULT_REGULAR_CLOSE_HHMM_UTC}")
        eq_raw = r0.get("eq")
        eq_micros = int(eq_raw) if eq_raw else DEFAULT_EQUITY_MICROS

        props: list[CandidateProposal] = []
        for r in crows:
            ans = r.get("ans") if isinstance(r.get("ans"), Mapping) else {}
            gate_map = r.get("gate") if isinstance(r.get("gate"), Mapping) else {}
            sym = str(r["sym"])
            sel = r.get("sel") or []
            selected_live = sym in sel

            for p in r.get("props") or []:
                if not isinstance(p, Mapping):
                    continue
                setup = str((p.get("source") or {}).get("setup") or "")
                schema_ver = str(p.get("schemaVersion") or "")
                if schema_ver == LONG_PROPOSAL_SCHEMA:
                    side = "LONG"
                elif schema_ver == SHORT_PROPOSAL_SCHEMA:
                    side = "SHORT"
                else:
                    continue
                pfx = f"equity_{setup.lower()}"
                sn = ans.get(f"{pfx}_confirmed")
                stn = ans.get(f"{pfx}_stop_invalidates")
                obs_n = ans.get(f"{pfx}_target_obstructed")
                if sn is None or stn is None:
                    continue
                sd = Decimal(str(sn))
                std = Decimal(str(stn))

                if proto == PROTOCOL_V49:
                    score_ok = sd >= Decimal("0.70") and std > Decimal("0.50") and (sd + std) >= Decimal("1.40")
                    g = gate_map.get(setup, {}) if isinstance(gate_map, Mapping) else {}
                    supported = (
                        score_ok
                        and g.get("stopBeyondStructure") is True
                        and g.get("stopTouchedSinceStructure") is False
                        and g.get("deterministicTargetObstruction") == "ABSENT"
                    )
                    mb = g.get("microstructureBuckets") if isinstance(g, Mapping) else {}
                    bid_cov = (
                        str(mb.get("bidDepthCoverage"))
                        if isinstance(mb, Mapping) and mb.get("bidDepthCoverage")
                        else None
                    )
                    cl, mo, pa, exh = (
                        ans.get(f"{pfx}_setup_cleanliness"),
                        ans.get(f"{pfx}_momentum_conviction"),
                        ans.get(f"{pfx}_path_clarity"),
                        ans.get("intraday_regime"),
                    )
                    cr = (
                        composite_rank(setup=sn, stop=stn, cleanliness=cl, momentum=mo, path=pa, exhaustion=exh)
                        if None not in (cl, mo, pa, exh)
                        else None
                    )
                    mh = int(p["maximumHoldingMinutes"])
                    v44_score = min(float(sd), float(std))
                    obs_float = None
                else:
                    if v44_gate == "v44_strict":
                        score_ok = sd >= Decimal("0.70") and std >= Decimal("0.70")
                    else:
                        score_ok = sd >= Decimal("0.70") and std > Decimal("0.50") and (sd + std) >= Decimal("1.40")
                    if v44_obs_filter == "obs_le_030":
                        if obs_n is None or Decimal(str(obs_n)) > Decimal("0.30"):
                            score_ok = False
                    elif (
                        v44_obs_filter == "obs_lt_070" and obs_n is not None and Decimal(str(obs_n)) >= Decimal("0.70")
                    ):
                        score_ok = False
                    supported = score_ok
                    bid_cov = None
                    cr = None
                    mh = v44_max_hold_override if v44_max_hold_override is not None else int(p["maximumHoldingMinutes"])
                    obs_float = float(obs_n) if obs_n is not None else None
                    v44_score = (
                        min(float(sd), float(std), 1.0 - obs_float)
                        if obs_float is not None
                        else min(float(sd), float(std))
                    )

                if not supported:
                    continue

                entry_raw = p.get("maximumEntryPriceMicros") if side == "LONG" else p.get("minimumEntryPriceMicros")
                if entry_raw is None:
                    continue
                entry = int(entry_raw)
                stop = int(p["stopPriceMicros"])
                target = int(p["profitLimitPriceMicros"])
                funding = p.get("funding") or {}
                if side == "LONG":
                    gain = int(funding["estimatedTargetNetMicros"]) - int(funding["acquisitionCostMicros"])
                    loss = int(funding["acquisitionCostMicros"]) - int(funding["estimatedStopNetMicros"])
                    tgt_dist = target - entry
                    stp_dist = entry - stop
                else:
                    gain = int(funding["estimatedTargetPnlMicros"])
                    loss = -int(funding["estimatedStopPnlMicros"])
                    tgt_dist = entry - target
                    stp_dist = stop - entry
                if entry <= 0 or gain <= 0 or loss <= 0 or tgt_dist <= 0 or stp_dist <= 0:
                    continue
                rr_bps = (gain * BPS_SCALE) // loss
                planned_shares = int(funding["maximumQuantityAtoms"]) // ATOMS_PER_SHARE
                short_bid_sz = quotes.get((cid, sym)) if side == "SHORT" else None

                props.append(
                    CandidateProposal(
                        protocol=proto,
                        cohort=cohort,
                        session=session,
                        cycle_id=cid,
                        decision_at=decision_at,
                        decision_minute=dec_min,
                        entry_minute=dec_min + 1,
                        closes_minute=closes_min,
                        equity_micros=eq_micros,
                        symbol=sym,
                        proposal_id=str(p.get("proposalId") or ""),
                        side=side,
                        setup=setup,
                        entry_micros=entry,
                        stop_micros=stop,
                        target_micros=target,
                        max_hold_minutes=mh,
                        modeled_gain_micros=gain,
                        modeled_loss_micros=loss,
                        rr_bps=rr_bps,
                        target_distance_micros=tgt_dist,
                        stop_distance_micros=stp_dist,
                        planned_shares=planned_shares,
                        structural_support=min(float(sd), float(std)),
                        composite_rank=cr,
                        v44_score=v44_score,
                        obstruction_noul=obs_float,
                        bid_depth_coverage=bid_cov,
                        short_bid_size=short_bid_sz,
                        selected_live=selected_live,
                    )
                )

        if props:
            cuts.append(
                DecisionCut(
                    session=session,
                    decision_minute=dec_min,
                    closes_minute=closes_min,
                    equity_micros=eq_micros,
                    decision_at=decision_at,
                    protocol=proto,
                    cohort=cohort,
                    cycle_id=cid,
                    proposals=tuple(props),
                )
            )

    cuts.sort(key=lambda c: (c.session, c.decision_minute, c.decision_at, c.cycle_id))
    return cuts


# ---------------------------------------------------------------------------
# Bayn parity: alpha filter, ranker, headroom sizing, trade simulation
# ---------------------------------------------------------------------------


def evaluate_alpha_filter(
    prop: CandidateProposal,
    *,
    alpha_mode: str,
    depth_shares: int | None = None,
    enforce_v44_short_depth: bool = True,
    enforce_v49_short_depth_full: bool = False,
) -> AlphaEvaluation:
    """Exact cross-multiplied integer parity with ``src/jev/intraday-alpha-filter.ts``."""
    if alpha_mode == "none":
        return AlphaEvaluation(True, None)

    expected_ok = prop.setup in (LONG_SETUPS if prop.side == "LONG" else SHORT_SETUPS)
    if not expected_ok:
        return AlphaEvaluation(False, "SIDE_SETUP_MISMATCH")
    if prop.setup in EXCLUDED_BREAKDOWN_SETUPS:
        return AlphaEvaluation(False, "SETUP_EXCLUDED")

    # 90% displayed IEX short bid-depth coverage gate
    if prop.side == "SHORT":
        if prop.protocol == PROTOCOL_V49 and enforce_v49_short_depth_full and prop.bid_depth_coverage != "FULL":
            return AlphaEvaluation(False, "SHORT_DISPLAYED_BID_DEPTH_INSUFFICIENT")
        if (
            prop.protocol != PROTOCOL_V49
            and enforce_v44_short_depth
            and depth_shares is not None
            and prop.short_bid_size is not None
            and prop.short_bid_size * BPS_SCALE < depth_shares * SHORT_BID_DEPTH_MIN_COVERAGE_BPS
        ):
            return AlphaEvaluation(False, "SHORT_DISPLAYED_BID_DEPTH_INSUFFICIENT")

    scaled_gain = prop.modeled_gain_micros * BPS_SCALE
    if alpha_mode in ("v52", "v52_min_target_only") and (
        prop.target_distance_micros * BPS_SCALE < prop.entry_micros * V52_MIN_TARGET_BPS
    ):
        return AlphaEvaluation(False, "TARGET_DISTANCE_BELOW_MINIMUM")

    if alpha_mode in ("v52", "v52_wide_stop_only"):
        is_wide_stop = prop.stop_distance_micros * BPS_SCALE >= prop.entry_micros * V52_WIDE_STOP_BPS
        if is_wide_stop and scaled_gain < prop.modeled_loss_micros * V52_WIDE_STOP_MIN_RR_BPS:
            return AlphaEvaluation(False, "WIDE_STOP_REWARD_RISK_TOO_LOW")

    if alpha_mode == "v51" and scaled_gain < prop.modeled_loss_micros * V51_MIN_RR_BPS:
        return AlphaEvaluation(False, "MODELED_REWARD_RISK_BELOW_MINIMUM")

    in_dead_zone = (
        scaled_gain >= prop.modeled_loss_micros * DEAD_ZONE_MIN_BPS
        and scaled_gain < prop.modeled_loss_micros * DEAD_ZONE_MAX_BPS
    )
    if in_dead_zone:
        return AlphaEvaluation(False, "MODELED_REWARD_RISK_IN_DEAD_ZONE")

    return AlphaEvaluation(True, None)


def compare_candidates(left: CandidateProposal, right: CandidateProposal, *, rank_mode: str) -> int:
    """Exact parity with ``compareSupportedEntryCandidates`` in ``src/jev/decision.ts:80-126``."""
    if rank_mode not in VALID_RANK_MODES:
        raise ValueError(f"Unsupported rank_mode: {rank_mode!r}")

    if left.composite_rank is not None and right.composite_rank is not None:
        if rank_mode == "capped2r":
            left_scorable = left.modeled_gain_micros > 0 and left.modeled_loss_micros > 0
            right_scorable = right.modeled_gain_micros > 0 and right.modeled_loss_micros > 0
            if left_scorable != right_scorable:
                return -1 if left_scorable else 1
            if left_scorable and right_scorable:
                left_cap = min(left.modeled_gain_micros, left.modeled_loss_micros * MAX_COMPOSITE_RR_CAP_MULTIPLE)
                right_cap = min(right.modeled_gain_micros, right.modeled_loss_micros * MAX_COMPOSITE_RR_CAP_MULTIPLE)
                left_score = left.composite_rank * left_cap * right.modeled_loss_micros
                right_score = right.composite_rank * right_cap * left.modeled_loss_micros
                if left_score != right_score:
                    return -1 if left_score > right_score else 1
        if left.composite_rank != right.composite_rank:
            return -1 if left.composite_rank > right.composite_rank else 1
    elif rank_mode in ("capped2r", "ev") and left.modeled_loss_micros > 0 and right.modeled_loss_micros > 0:
        if rank_mode == "capped2r":
            left_cap = min(left.modeled_gain_micros, left.modeled_loss_micros * MAX_COMPOSITE_RR_CAP_MULTIPLE)
            right_cap = min(right.modeled_gain_micros, right.modeled_loss_micros * MAX_COMPOSITE_RR_CAP_MULTIPLE)
            left_prob = round(left.v44_score * EV_PROBABILITY_SCALE)
            right_prob = round(right.v44_score * EV_PROBABILITY_SCALE)
            left_ev = left_prob * left_cap - (EV_PROBABILITY_SCALE - left_prob) * left.modeled_loss_micros
            right_ev = right_prob * right_cap - (EV_PROBABILITY_SCALE - right_prob) * right.modeled_loss_micros
        else:
            left_prob = round(left.structural_support * EV_PROBABILITY_SCALE)
            right_prob = round(right.structural_support * EV_PROBABILITY_SCALE)
            left_ev = (
                left_prob * left.modeled_gain_micros - (EV_PROBABILITY_SCALE - left_prob) * left.modeled_loss_micros
            )
            right_ev = (
                right_prob * right.modeled_gain_micros - (EV_PROBABILITY_SCALE - right_prob) * right.modeled_loss_micros
            )
        diff = right_ev * left.modeled_loss_micros - left_ev * right.modeled_loss_micros
        if diff != 0:
            return 1 if diff > 0 else -1

    if left.structural_support != right.structural_support:
        return -1 if left.structural_support > right.structural_support else 1
    if left.modeled_loss_micros != right.modeled_loss_micros:
        return -1 if left.modeled_loss_micros < right.modeled_loss_micros else 1
    if left.symbol != right.symbol:
        return -1 if left.symbol < right.symbol else 1
    if left.proposal_id != right.proposal_id:
        return -1 if left.proposal_id < right.proposal_id else 1
    return 0


def capped_2r_rank_key(candidates: Sequence[CandidateProposal]) -> list[CandidateProposal]:
    """Return candidates ordered by Bayn's exact capped-2R comparator."""
    return sorted(candidates, key=functools.cmp_to_key(lambda a, b: compare_candidates(a, b, rank_mode="capped2r")))


def planned_shares_for_budget(
    *,
    equity_micros: int,
    entry_micros: int,
    stop_micros: int,
    risk_budget_bps: int,
    symbol_cap_bps: int,
) -> int:
    per_share_risk = abs(entry_micros - stop_micros)
    if equity_micros <= 0 or entry_micros <= 0 or per_share_risk <= 0:
        return 0
    max_risk_shares = ((equity_micros * risk_budget_bps) // BPS_SCALE) // per_share_risk
    max_notional_shares = ((equity_micros * symbol_cap_bps) // BPS_SCALE) // entry_micros
    return max(0, min(max_risk_shares, max_notional_shares))


def headroom_shares(
    *,
    side: str,
    symbol: str,
    equity_micros: int,
    entry_micros: int,
    stop_micros: int,
    risk_budget_bps: int,
    symbol_cap_bps: int,
    gross_cap_bps: int,
    net_cap_bps: int,
    open_risk_cap_bps: int | None,
    max_same_dir_per_cluster: int,
    held_positions: Sequence[Mapping[str, Any]],
) -> HeadroomResult:
    """Exact integer headroom sizing matching ``src/jev/decision.ts:460-523``."""
    base_shares = planned_shares_for_budget(
        equity_micros=equity_micros,
        entry_micros=entry_micros,
        stop_micros=stop_micros,
        risk_budget_bps=risk_budget_bps,
        symbol_cap_bps=symbol_cap_bps,
    )
    if base_shares < 1:
        return HeadroomResult(0, "headroom_zero")

    for pos in held_positions:
        if pos["symbol"] == symbol:
            return HeadroomResult(0, "symbol_held")

    cluster = CLUSTER_BY_SYMBOL.get(symbol)
    if cluster is not None:
        same_dir_count = sum(
            1 for pos in held_positions if CLUSTER_BY_SYMBOL.get(pos["symbol"]) == cluster and pos["side"] == side
        )
        if same_dir_count >= max_same_dir_per_cluster:
            return HeadroomResult(0, "cluster_capped")

    held_gross = sum(int(pos["notional_micros"]) for pos in held_positions)
    held_net = sum(
        int(pos["notional_micros"]) if pos["side"] == "LONG" else -int(pos["notional_micros"]) for pos in held_positions
    )
    held_open_risk = sum(int(pos["stop_risk_micros"]) for pos in held_positions)

    max_gross = (equity_micros * gross_cap_bps) // BPS_SCALE
    max_net = (equity_micros * net_cap_bps) // BPS_SCALE
    rem_gross = max(0, max_gross - held_gross)
    rem_net = max(0, max_net - held_net) if side == "LONG" else max(0, max_net + held_net)
    exposure_headroom = min(rem_gross, rem_net)
    if exposure_headroom <= 0:
        return HeadroomResult(0, "headroom_zero")

    per_share_risk = abs(entry_micros - stop_micros)
    allowed = min(base_shares, exposure_headroom // entry_micros)

    if open_risk_cap_bps is not None:
        max_open_risk = (equity_micros * open_risk_cap_bps) // BPS_SCALE
        rem_open_risk = max(0, max_open_risk - held_open_risk)
        if rem_open_risk <= 0:
            return HeadroomResult(0, "headroom_zero")
        allowed = min(allowed, rem_open_risk // per_share_risk)

    if allowed < 1:
        return HeadroomResult(0, "headroom_zero")
    return HeadroomResult(allowed, None)


def simulate_trade(
    prop: CandidateProposal,
    bars: Mapping[tuple[str, int], Bar1m],
    *,
    shares: int,
    be_trigger_bps: int = 30,
    be_buffer_bps: int = BE_BUFFER_BPS,
    be_limit_slip_bps: int = BE_LIMIT_SLIPPAGE_BPS,
    stop_limit_slip_bps: int = 5,
    target_extension_bps: int = BPS_SCALE,
    stop_mode: str = "stop_price",
    entry_mode: str = "limit_or_better",
    max_hold_override: int | None = None,
) -> TradeResult:
    """Deterministic 1m bar execution with BE ratchet, open-gap handling, and stop-before-target ordering."""
    if shares <= 0:
        return TradeResult(False, "ZERO_SHARES")
    is_long = prop.side == "LONG"
    sym = prop.symbol
    entry_lim = prop.entry_micros
    stop = prop.stop_micros
    target = extend_target_micros(
        side=prop.side,
        entry_micros=entry_lim,
        original_target_micros=prop.target_micros,
        multiplier_bps=target_extension_bps,
    )
    if is_long:
        sl_raw = (stop * (BPS_SCALE - stop_limit_slip_bps) + BPS_SCALE - 1) // BPS_SCALE
        stop_lim = ceil_to_cent(sl_raw)
    else:
        sl_raw = (stop * (BPS_SCALE + stop_limit_slip_bps)) // BPS_SCALE
        stop_lim = floor_to_cent(sl_raw)

    b0 = bars.get((sym, prop.entry_minute))
    if b0 is None or b0.volume <= 0:
        return TradeResult(False, "NO_BAR")

    if is_long:
        if entry_mode == "limit_or_better":
            if b0.low_micros > entry_lim:
                return TradeResult(False, "UNFILL", free_minute=prop.entry_minute + 1)
            fill = min(b0.open_micros, entry_lim)
        else:
            if b0.low_micros >= entry_lim:
                return TradeResult(False, "UNFILL", free_minute=prop.entry_minute + 1)
            fill = entry_lim
    else:
        if entry_mode == "limit_or_better":
            if b0.high_micros < entry_lim:
                return TradeResult(False, "UNFILL", free_minute=prop.entry_minute + 1)
            fill = max(b0.open_micros, entry_lim)
        else:
            if b0.high_micros <= entry_lim:
                return TradeResult(False, "UNFILL", free_minute=prop.entry_minute + 1)
            fill = entry_lim

    cur_stop = stop
    cur_stop_lim = stop_lim
    armed = False
    max_hold = max_hold_override if max_hold_override is not None else prop.max_hold_minutes
    flatten_min = prop.closes_minute - FLATTEN_BEFORE_CLOSE_MINUTES
    end_min = min(prop.entry_minute + max_hold, flatten_min)

    exit_px: int | None = None
    reason = "NO_BAR"
    exit_min = prop.entry_minute

    for m in range(prop.entry_minute, end_min + 1):
        bm = bars.get((sym, m))
        if bm is None:
            continue
        if m == flatten_min:
            exit_px, reason, exit_min = bm.open_micros, "FLATTEN", m
            break
        if m == prop.entry_minute + max_hold:
            exit_px, reason, exit_min = bm.open_micros, "MAX_HOLD", m
            break
        if m > prop.entry_minute:
            if is_long:
                if bm.open_micros <= cur_stop:
                    exit_px = cur_stop_lim if stop_mode == "stop_limit_conservative" else min(bm.open_micros, cur_stop)
                    reason = "BE_STOP_GAP" if armed else "STOP_GAP"
                    exit_min = m
                    break
                if bm.open_micros >= target:
                    exit_px, reason, exit_min = bm.open_micros, "TARGET_GAP", m
                    break
            else:
                if bm.open_micros >= cur_stop:
                    exit_px = cur_stop_lim if stop_mode == "stop_limit_conservative" else max(bm.open_micros, cur_stop)
                    reason = "BE_STOP_GAP" if armed else "STOP_GAP"
                    exit_min = m
                    break
                if bm.open_micros <= target:
                    exit_px, reason, exit_min = bm.open_micros, "TARGET_GAP", m
                    break
        # Conservative intrabar ordering: stop checked before target and before BE arm
        if is_long:
            if bm.low_micros <= cur_stop:
                exit_px = cur_stop_lim if stop_mode == "stop_limit_conservative" else cur_stop
                reason = "BE_STOP" if armed else "STOP"
                exit_min = m
                break
            if bm.high_micros >= target:
                exit_px, reason, exit_min = target, "TARGET", m
                break
            if (
                be_trigger_bps > 0
                and not armed
                and bm.high_micros >= (fill * (BPS_SCALE + be_trigger_bps)) // BPS_SCALE
            ):
                new_stop = (fill * (BPS_SCALE + be_buffer_bps) + BPS_SCALE - 1) // BPS_SCALE
                if new_stop > cur_stop:
                    cur_stop = new_stop
                    cur_stop_lim = (new_stop * (BPS_SCALE - be_limit_slip_bps) + BPS_SCALE - 1) // BPS_SCALE
                    armed = True
        else:
            if bm.high_micros >= cur_stop:
                exit_px = cur_stop_lim if stop_mode == "stop_limit_conservative" else cur_stop
                reason = "BE_STOP" if armed else "STOP"
                exit_min = m
                break
            if bm.low_micros <= target:
                exit_px, reason, exit_min = target, "TARGET", m
                break
            if be_trigger_bps > 0 and not armed and bm.low_micros <= (fill * (BPS_SCALE - be_trigger_bps)) // BPS_SCALE:
                new_stop = (fill * (BPS_SCALE - be_buffer_bps)) // BPS_SCALE
                if new_stop < cur_stop:
                    cur_stop = new_stop
                    cur_stop_lim = (new_stop * (BPS_SCALE + be_limit_slip_bps)) // BPS_SCALE
                    armed = True

    if exit_px is None:
        for m in range(end_min, prop.entry_minute - 1, -1):
            bm = bars.get((sym, m))
            if bm is not None:
                exit_px, reason, exit_min = bm.close_micros, "EOD", m
                break
    if exit_px is None:
        return TradeResult(False, "NO_BAR")

    sign = 1 if is_long else -1
    gross = sign * (exit_px - fill) * shares
    turnover = (fill + exit_px) * shares
    sell_notional = (exit_px if is_long else fill) * shares
    fee = calculate_reg_fees_micros(shares=shares, sell_notional_micros=sell_notional)
    free_min = exit_min if reason in ("MAX_HOLD", "FLATTEN", "STOP_GAP", "BE_STOP_GAP", "TARGET_GAP") else exit_min + 1
    ret_bps = (sign * (exit_px - fill) * BPS_SCALE) / fill
    return TradeResult(
        filled=True,
        reason=reason,
        gross_micros=gross,
        turnover_micros=turnover,
        fee_micros=fee,
        free_minute=free_min,
        entry_fill_micros=fill,
        exit_fill_micros=exit_px,
        entry_notional_micros=fill * shares,
        return_bps=ret_bps,
        stopped=(reason in ("STOP", "STOP_GAP")),
    )


# ---------------------------------------------------------------------------
# Multi-slot chronological replay engine & statistics
# ---------------------------------------------------------------------------


def _compute_portfolio_stats(
    daily_micros: Mapping[str, int],
    days: Sequence[str],
    *,
    wins: int,
    trades: int,
    gross_micros: int,
    fees_micros: int,
    turnover_micros: int,
) -> dict[str, Any]:
    series = [daily_micros.get(d, 0) / MICROS_PER_DOLLAR for d in days]
    total = sum(series)
    equity = 0.0
    peak = 0.0
    max_dd = 0.0
    for pnl in series:
        equity += pnl
        peak = max(peak, equity)
        max_dd = max(max_dd, peak - equity)
    if len(series) >= 2:
        stdev = statistics.stdev(series)
        sharpe = (statistics.mean(series) / stdev * math.sqrt(252.0)) if stdev > 0 else 0.0
    else:
        sharpe = 0.0
    min_loso = min((total - pnl for pnl in series), default=0.0)
    win_rate = (wins / trades * 100.0) if trades > 0 else 0.0
    return {
        "trades": trades,
        "wins": wins,
        "win_rate_pct": round(win_rate, 2),
        "gross_usd": round(gross_micros / MICROS_PER_DOLLAR, 2),
        "fees_usd": round(fees_micros / MICROS_PER_DOLLAR, 2),
        "turnover_usd": round(turnover_micros / MICROS_PER_DOLLAR, 2),
        "net_usd": round(total, 2),
        "mean_daily_usd": round(total / len(days), 2) if days else 0.0,
        "max_dd_usd": round(max_dd, 2),
        "sharpe_ann": round(sharpe, 2),
        "min_loso_usd": round(min_loso, 2),
        "daily_usd": {d: round(daily_micros.get(d, 0) / MICROS_PER_DOLLAR, 2) for d in days},
    }


def replay_arm(
    cuts: Sequence[DecisionCut],
    bars: Mapping[tuple[str, int], Bar1m],
    days: Sequence[str],
    config: ArmConfig,
    *,
    stress_levels_bps: Sequence[int] = DEFAULT_STRESS_BPS_PER_SIDE,
) -> dict[str, Any]:
    """Replay one strategy arm chronologically across sessions with 1..N concurrent disjoint slots."""
    config.validate()
    day_set = set(days)
    v44_days = sorted({c.session for c in cuts if c.session in day_set and c.cohort == "v44"})
    v49_days = sorted({c.session for c in cuts if c.session in day_set and c.cohort == "v49"})

    daily_by_stress: dict[int, dict[str, int]] = {s: {d: 0 for d in days} for s in stress_levels_bps}
    displacements = {
        "slot_occupied": 0,
        "symbol_held": 0,
        "cluster_capped": 0,
        "cooldown_blocked": 0,
        "headroom_zero": 0,
        "hard_halt_blocked": 0,
        "unfilled_entries": 0,
    }
    exit_reasons: collections.Counter[str] = collections.Counter()
    alpha_rejects: collections.Counter[str] = collections.Counter()
    trades = 0
    wins_by_stress: dict[int, int] = dict.fromkeys(stress_levels_bps, 0)
    gross_total = 0
    fees_total = 0
    turnover_total = 0
    trade_log: list[dict[str, Any]] = []

    cuts_by_day: dict[str, list[DecisionCut]] = collections.defaultdict(list)
    for cut in cuts:
        if cut.session in day_set:
            cuts_by_day[cut.session].append(cut)

    for day in days:
        active: list[dict[str, Any]] = []
        cooldown_until: dict[tuple[str, str], int] = {}
        day_realized_micros = 0
        day_peak_micros = 0
        halted = False

        for cut in cuts_by_day.get(day, []):
            if cut.decision_minute >= cut.closes_minute - config.entry_cutoff_before_close_min:
                continue

            # Release exited positions at or before decision minute
            still_active: list[dict[str, Any]] = []
            for pos in active:
                if pos["free_min"] <= cut.decision_minute:
                    if pos["stopped"] and config.cooldown_minutes > 0:
                        key = (pos["symbol"], pos["side"])
                        cooldown_until[key] = max(cooldown_until.get(key, 0), pos["free_min"] + config.cooldown_minutes)
                    day_realized_micros += pos["net_ref_micros"]
                    day_peak_micros = max(day_peak_micros, day_realized_micros)
                else:
                    still_active.append(pos)
            active = still_active

            if config.hard_halt_dd_bps is not None and not halted:
                dd_limit = (cut.equity_micros * config.hard_halt_dd_bps) // BPS_SCALE
                if day_peak_micros - day_realized_micros >= dd_limit:
                    halted = True

            if halted:
                displacements["hard_halt_blocked"] += 1
                continue

            if len(active) >= config.max_positions:
                displacements["slot_occupied"] += 1
                continue

            eligible: list[tuple[CandidateProposal, int]] = []
            for prop in cut.proposals:
                depth_ref_shares: int | None
                if config.v44_depth_mode == "none":
                    depth_ref_shares = None
                elif config.v44_depth_mode == "reference_18bp":
                    depth_ref_shares = planned_shares_for_budget(
                        equity_micros=cut.equity_micros,
                        entry_micros=prop.entry_micros,
                        stop_micros=prop.stop_micros,
                        risk_budget_bps=18,
                        symbol_cap_bps=2_000,
                    )
                else:
                    depth_ref_shares = planned_shares_for_budget(
                        equity_micros=cut.equity_micros,
                        entry_micros=prop.entry_micros,
                        stop_micros=prop.stop_micros,
                        risk_budget_bps=config.risk_budget_bps,
                        symbol_cap_bps=config.symbol_cap_bps,
                    )

                alpha_res = evaluate_alpha_filter(
                    prop,
                    alpha_mode=config.alpha_mode,
                    depth_shares=depth_ref_shares,
                    enforce_v44_short_depth=(config.v44_depth_mode != "none"),
                    enforce_v49_short_depth_full=config.v49_require_bid_depth_full,
                )
                if not alpha_res.admitted:
                    alpha_rejects[str(alpha_res.reason)] += 1
                    continue

                if config.cooldown_minutes > 0 and cut.decision_minute < cooldown_until.get(
                    (prop.symbol, prop.side), -1
                ):
                    displacements["cooldown_blocked"] += 1
                    continue

                hr = headroom_shares(
                    side=prop.side,
                    symbol=prop.symbol,
                    equity_micros=cut.equity_micros,
                    entry_micros=prop.entry_micros,
                    stop_micros=prop.stop_micros,
                    risk_budget_bps=config.risk_budget_bps,
                    symbol_cap_bps=config.symbol_cap_bps,
                    gross_cap_bps=config.gross_cap_bps,
                    net_cap_bps=config.net_cap_bps,
                    open_risk_cap_bps=config.open_risk_cap_bps,
                    max_same_dir_per_cluster=config.max_same_dir_per_cluster,
                    held_positions=active,
                )
                if hr.allowed_shares < 1:
                    if hr.blocked_reason in displacements:
                        displacements[hr.blocked_reason] += 1
                    continue
                eligible.append((prop, hr.allowed_shares))

            if not eligible:
                continue

            eligible.sort(
                key=functools.cmp_to_key(lambda a, b: compare_candidates(a[0], b[0], rank_mode=config.rank_mode))
            )
            chosen, shares = eligible[0]
            res = simulate_trade(
                chosen,
                bars,
                shares=shares,
                be_trigger_bps=config.be_trigger_bps,
                be_buffer_bps=config.be_buffer_bps,
                be_limit_slip_bps=config.be_limit_slip_bps,
                stop_limit_slip_bps=config.stop_limit_slip_bps,
                target_extension_bps=config.target_extension_bps,
                stop_mode=config.stop_mode,
                entry_mode=config.entry_mode,
                max_hold_override=config.v44_max_hold_override if chosen.cohort == "v44" else None,
            )
            if not res.filled:
                if res.reason == "UNFILL":
                    displacements["unfilled_entries"] += 1
                continue

            trades += 1
            gross_total += res.gross_micros
            fees_total += res.fee_micros
            turnover_total += res.turnover_micros
            exit_reasons[res.reason] += 1
            for s_bps in stress_levels_bps:
                stress_cost = (res.turnover_micros * s_bps) // BPS_SCALE
                net_s = res.gross_micros - res.fee_micros - stress_cost
                daily_by_stress[s_bps][day] += net_s
                if net_s > 0:
                    wins_by_stress[s_bps] += 1

            net_ref = res.gross_micros - res.fee_micros - (res.turnover_micros * 2) // BPS_SCALE
            stop_risk = abs(chosen.entry_micros - chosen.stop_micros) * shares
            active.append(
                {
                    "symbol": chosen.symbol,
                    "side": chosen.side,
                    "shares": shares,
                    "notional_micros": res.entry_notional_micros,
                    "stop_risk_micros": stop_risk,
                    "free_min": res.free_minute,
                    "stopped": res.stopped,
                    "net_ref_micros": net_ref,
                }
            )
            trade_log.append(
                {
                    "session": day,
                    "cohort": chosen.cohort,
                    "cycle_id": chosen.cycle_id,
                    "symbol": chosen.symbol,
                    "side": chosen.side,
                    "setup": chosen.setup,
                    "shares": shares,
                    "reason": res.reason,
                    "gross_micros": res.gross_micros,
                    "fee_micros": res.fee_micros,
                    "turnover_micros": res.turnover_micros,
                }
            )

    def _cohort_slice(c_days: Sequence[str], stress_bps: int) -> dict[str, Any]:
        c_set = set(c_days)
        c_trades = [t for t in trade_log if t["session"] in c_set]
        c_wins = sum(
            1
            for t in c_trades
            if (t["gross_micros"] - t["fee_micros"] - (t["turnover_micros"] * stress_bps) // BPS_SCALE) > 0
        )
        return _compute_portfolio_stats(
            daily_by_stress[stress_bps],
            c_days,
            wins=c_wins,
            trades=len(c_trades),
            gross_micros=sum(t["gross_micros"] for t in c_trades),
            fees_micros=sum(t["fee_micros"] for t in c_trades),
            turnover_micros=sum(t["turnover_micros"] for t in c_trades),
        )

    by_stress = {
        str(s_bps): _compute_portfolio_stats(
            daily_by_stress[s_bps],
            days,
            wins=wins_by_stress[s_bps],
            trades=trades,
            gross_micros=gross_total,
            fees_micros=fees_total,
            turnover_micros=turnover_total,
        )
        for s_bps in stress_levels_bps
    }
    return {
        "name": config.name,
        "config": dataclasses.asdict(config),
        "by_stress_bps_per_side": by_stress,
        "cohorts_at_2bp": {
            "v44": _cohort_slice(v44_days, 2) if v44_days else None,
            "v49": _cohort_slice(v49_days, 2) if v49_days else None,
        },
        "displacements": displacements,
        "exit_reasons": dict(sorted(exit_reasons.items())),
        "alpha_rejections": dict(sorted(alpha_rejects.items())),
    }


def _pearson(xs: Sequence[float], ys: Sequence[float]) -> float:
    n = len(xs)
    if n < 2:
        return 0.0
    mx, my = statistics.mean(xs), statistics.mean(ys)
    num = sum((x - mx) * (y - my) for x, y in zip(xs, ys, strict=True))
    dx = math.sqrt(sum((x - mx) ** 2 for x in xs))
    dy = math.sqrt(sum((y - my) ** 2 for y in ys))
    return (num / (dx * dy)) if dx > 0 and dy > 0 else 0.0


def _ranks(xs: Sequence[float]) -> list[float]:
    indexed = sorted(enumerate(xs), key=lambda kv: kv[1])
    ranks = [0.0] * len(xs)
    i = 0
    while i < len(indexed):
        j = i
        while j + 1 < len(indexed) and indexed[j + 1][1] == indexed[i][1]:
            j += 1
        avg_rank = (i + j) / 2.0 + 1.0
        for k in range(i, j + 1):
            ranks[indexed[k][0]] = avg_rank
        i = j + 1
    return ranks


def _match_episode_proposal(
    ep: ObservedEpisode,
    selected_by_cycle: Mapping[str, Mapping[str, Any]],
) -> tuple[CandidateProposal | None, Mapping[str, Any] | None]:
    rec = selected_by_cycle.get(ep.cycle_id)
    if rec is None:
        return None, None
    props = rec.get("props") or []
    best: Mapping[str, Any] | None = None
    for p in props:
        side = "LONG" if p.get("schemaVersion") == LONG_PROPOSAL_SCHEMA else "SHORT"
        if side != ep.side:
            continue
        if int((p.get("funding") or {}).get("maximumQuantityAtoms", 0)) // ATOMS_PER_SHARE == ep.shares:
            best = p
            break
    if best is None:
        for p in props:
            side = "LONG" if p.get("schemaVersion") == LONG_PROPOSAL_SCHEMA else "SHORT"
            if side == ep.side:
                best = p
                break
    if best is None:
        return None, None
    is_long = ep.side == "LONG"
    entry = int(best["maximumEntryPriceMicros"] if is_long else best["minimumEntryPriceMicros"])
    stop = int(best["stopPriceMicros"])
    target = int(best["profitLimitPriceMicros"])
    funding = best.get("funding") or {}
    if is_long:
        gain = int(funding["estimatedTargetNetMicros"]) - int(funding["acquisitionCostMicros"])
        loss = int(funding["acquisitionCostMicros"]) - int(funding["estimatedStopNetMicros"])
        tgt_dist = target - entry
        stp_dist = entry - stop
    else:
        gain = int(funding["estimatedTargetPnlMicros"])
        loss = -int(funding["estimatedStopPnlMicros"])
        tgt_dist = entry - target
        stp_dist = stop - entry
    dec_min = parse_utc_minute(str(rec["dt"]))
    closes_min = parse_utc_minute(f"{ep.session}T{DEFAULT_REGULAR_CLOSE_HHMM_UTC}")
    eq = int(rec["eq"]) if rec.get("eq") else DEFAULT_EQUITY_MICROS
    prop = CandidateProposal(
        protocol=str(rec["protocol"]),
        cohort=str(rec.get("cohort") or ("v49" if rec["protocol"] == PROTOCOL_V49 else "v44")),
        session=ep.session,
        cycle_id=ep.cycle_id,
        decision_at=str(rec["dt"]),
        decision_minute=dec_min,
        entry_minute=dec_min + 1,
        closes_minute=closes_min,
        equity_micros=eq,
        symbol=ep.symbol,
        proposal_id=str(best.get("proposalId") or ""),
        side=ep.side,
        setup=str((best.get("source") or {}).get("setup") or ""),
        entry_micros=entry,
        stop_micros=stop,
        target_micros=target,
        max_hold_minutes=int(best["maximumHoldingMinutes"]),
        modeled_gain_micros=max(1, gain),
        modeled_loss_micros=max(1, loss),
        rr_bps=(gain * BPS_SCALE) // loss if loss > 0 else 0,
        target_distance_micros=max(1, tgt_dist),
        stop_distance_micros=max(1, stp_dist),
        planned_shares=ep.shares,
        structural_support=0.70,
        composite_rank=None,
        v44_score=0.70,
        obstruction_noul=None,
        bid_depth_coverage=None,
        short_bid_size=None,
        selected_live=True,
    )
    return prop, best


def calibrate_against_observed(
    episodes: Sequence[ObservedEpisode],
    raw_rows: Sequence[Mapping[str, Any]],
    bars: Mapping[tuple[str, int], Bar1m],
) -> dict[str, Any]:
    """Compare simulated 1m IEX bar fills against authentic Alpaca realized fills."""
    selected_by_cycle: dict[str, Mapping[str, Any]] = {}
    for r in raw_rows:
        if r.get("sym") in (r.get("sel") or []):
            selected_by_cycle[str(r["cycle_id"])] = r

    v44_days = {str(r["session"]) for r in raw_rows if r.get("protocol") == PROTOCOL_V44}
    v49_days = {str(r["session"]) for r in raw_rows if r.get("protocol") == PROTOCOL_V49}

    subsets = {
        "all_14d": [e for e in episodes if e.session != NON_JEV_EARLY_CLOSE_DATE],
        "v44_9d": [e for e in episodes if e.session in v44_days],
        "v49_5d": [e for e in episodes if e.session in v49_days],
    }
    results: dict[str, Any] = {}
    for label, eps in subsets.items():
        real_bps: list[float] = []
        sim_bps: list[float] = []
        errs: list[float] = []
        unfilled = 0
        unmatched = 0
        for ep in eps:
            prop, _ = _match_episode_proposal(ep, selected_by_cycle)
            if prop is None:
                unmatched += 1
                continue
            res = simulate_trade(
                prop,
                bars,
                shares=ep.shares,
                be_trigger_bps=30,
                stop_limit_slip_bps=5,
                target_extension_bps=BPS_SCALE,
                stop_mode="stop_price",
                entry_mode="limit_or_better",
            )
            if not res.filled:
                unfilled += 1
                continue
            real_b = (ep.gross_micros * BPS_SCALE) / ep.entry_notional_micros if ep.entry_notional_micros > 0 else 0.0
            real_bps.append(real_b)
            sim_bps.append(res.return_bps)
            errs.append(res.return_bps - real_b)
        n = len(real_bps)
        results[label] = {
            "matched_filled": n,
            "unfilled_in_bar_sim": unfilled,
            "unmatched_decisions": unmatched,
            "pearson_r": round(_pearson(real_bps, sim_bps), 4),
            "spearman_rho": round(_pearson(_ranks(real_bps), _ranks(sim_bps)), 4),
            "mean_real_bps": round(statistics.mean(real_bps), 2) if n else 0.0,
            "mean_sim_bps": round(statistics.mean(sim_bps), 2) if n else 0.0,
            "mean_optimism_bias_bps": round(statistics.mean(errs), 2) if n else 0.0,
            "median_error_bps": round(statistics.median(errs), 2) if n else 0.0,
            "mae_bps": round(statistics.mean(abs(e) for e in errs), 2) if n else 0.0,
        }
    return results


def observed_filter_comparison(
    episodes: Sequence[ObservedEpisode],
    raw_rows: Sequence[Mapping[str, Any]],
    bars: Mapping[tuple[str, int], Bar1m],
    posted_fees: Mapping[str, int],
    days: Sequence[str],
) -> dict[str, Any]:
    """Explicitly segregated observed-trade-filter proxy (NOT a chronological replacement portfolio)."""
    selected_by_cycle: dict[str, Mapping[str, Any]] = {}
    for r in raw_rows:
        if r.get("sym") in (r.get("sel") or []):
            selected_by_cycle[str(r["cycle_id"])] = r

    matched: list[tuple[ObservedEpisode, CandidateProposal]] = []
    for ep in episodes:
        if ep.session == NON_JEV_EARLY_CLOSE_DATE:
            continue
        prop, _ = _match_episode_proposal(ep, selected_by_cycle)
        if prop is not None:
            matched.append((ep, prop))

    def _is_am(p: CandidateProposal) -> bool:
        return p.decision_minute < p.closes_minute - 240

    def _v50_alpha(p: CandidateProposal) -> bool:
        return p.setup not in EXCLUDED_BREAKDOWN_SETUPS and not (DEAD_ZONE_MIN_BPS <= p.rr_bps < DEAD_ZONE_MAX_BPS)

    def _v52_alpha(p: CandidateProposal) -> bool:
        tgt_ok = p.target_distance_micros * BPS_SCALE >= p.entry_micros * V52_MIN_TARGET_BPS
        wide_ok = (
            p.stop_distance_micros * BPS_SCALE < p.entry_micros * V52_WIDE_STOP_BPS
            or p.modeled_gain_micros * BPS_SCALE >= p.modeled_loss_micros * V52_WIDE_STOP_MIN_RR_BPS
        )
        return _v50_alpha(p) and tgt_ok and wide_ok

    def _summarize(
        label: str, cond: Any, ext_bps: int | None, be_bps: int, risk_bps: int, sym_cap: int
    ) -> dict[str, Any]:
        tot0 = 0
        tot2 = 0
        n = 0
        for ep, prop in matched:
            if not cond(prop):
                continue
            if ext_bps is None:
                gross = ep.gross_micros
                to = ep.turnover_micros
                fee = 0
            else:
                sh = (
                    ep.shares
                    if risk_bps == 18
                    else planned_shares_for_budget(
                        equity_micros=prop.equity_micros,
                        entry_micros=prop.entry_micros,
                        stop_micros=prop.stop_micros,
                        risk_budget_bps=risk_bps,
                        symbol_cap_bps=sym_cap,
                    )
                )
                res = simulate_trade(
                    prop,
                    bars,
                    shares=sh,
                    be_trigger_bps=be_bps,
                    stop_limit_slip_bps=20,
                    target_extension_bps=ext_bps,
                )
                if not res.filled:
                    continue
                gross, to, fee = res.gross_micros, res.turnover_micros, res.fee_micros
            tot0 += gross - fee
            tot2 += gross - fee - (to * 2) // BPS_SCALE
            n += 1
        if ext_bps is None and label == "obs_real_all_14d":
            posted = sum(posted_fees.get(d, 0) for d in days)
            tot0 -= posted
            tot2 -= posted
        return {
            "label": label,
            "is_replacement_portfolio": False,
            "trades": n,
            "net_0bp_usd": round(tot0 / MICROS_PER_DOLLAR, 2),
            "net_2bp_usd": round(tot2 / MICROS_PER_DOLLAR, 2),
        }

    return {
        "warning": (
            "Observed-trade filters condition on already-selected Paper trades; never treat as a replacement portfolio."
        ),
        "rows": [
            _summarize("obs_real_all_14d", lambda p: True, None, 0, 18, 2_000),
            _summarize("obs_real_am240", _is_am, None, 0, 18, 2_000),
            _summarize("obs_real_am240_v52_alpha", lambda p: _is_am(p) and _v52_alpha(p), None, 0, 18, 2_000),
            _summarize(
                "obs_sim_am240_v52_be20_1.5x_45bp", lambda p: _is_am(p) and _v52_alpha(p), 15_000, 20, 45, 5_000
            ),
            _summarize(
                "obs_sim_am240_v50a_be20_1.0x_45bp", lambda p: _is_am(p) and _v50_alpha(p), 10_000, 20, 45, 5_000
            ),
            _summarize(
                "obs_sim_am240_v50a_be20_1.5x_45bp", lambda p: _is_am(p) and _v50_alpha(p), 15_000, 20, 45, 5_000
            ),
        ],
    }


def paired_day_bootstrap(
    cand_daily_usd: Mapping[str, float],
    base_daily_usd: Mapping[str, float],
    days: Sequence[str],
    *,
    draws: int = 100_000,
    seed: int = 42,
) -> dict[str, Any]:
    """Paired day-block bootstrap of ``sum(cand - base)`` across sessions."""
    diffs = [cand_daily_usd.get(d, 0.0) - base_daily_usd.get(d, 0.0) for d in days]
    n = len(diffs)
    if n == 0 or draws <= 0:
        raise ValueError("days and draws must be non-empty / positive")
    rng = random.Random(seed)
    samples = [0.0] * draws
    pos = 0
    for i in range(draws):
        total = 0.0
        for _ in range(n):
            total += diffs[rng.randrange(n)]
        samples[i] = total
        if total > 0.0:
            pos += 1
    samples.sort()
    lo_idx = int(draws * 0.025)
    hi_idx = min(draws - 1, int(draws * 0.975))
    return {
        "delta_usd": round(sum(diffs), 2),
        "p_positive": round(pos / draws, 4),
        "ci95_low_usd": round(samples[lo_idx], 2),
        "ci95_high_usd": round(samples[hi_idx], 2),
        "draws": draws,
        "seed": seed,
    }


def observed_realized_summary(
    episodes: Sequence[ObservedEpisode],
    posted_fees: Mapping[str, int],
    *,
    days_14: Sequence[str],
    v44_days: Sequence[str],
    v49_days: Sequence[str],
) -> dict[str, Any]:
    """Summarize reconciled real Alpaca fills across 14 regular Jev sessions and all 17 sessions."""

    def _agg(target_days: Sequence[str], include_non_jev_bug: bool = False) -> dict[str, Any]:
        tset = set(target_days)
        eps = [
            e for e in episodes if e.session in tset and (include_non_jev_bug or e.session != NON_JEV_EARLY_CLOSE_DATE)
        ]
        gross = sum(e.gross_micros for e in eps)
        turnover = sum(e.turnover_micros for e in eps)
        fees = sum(posted_fees.get(d, 0) for d in target_days if include_non_jev_bug or d != NON_JEV_EARLY_CLOSE_DATE)
        by_stress = {
            str(s): round((gross - fees - (turnover * s) // BPS_SCALE) / MICROS_PER_DOLLAR, 2)
            for s in DEFAULT_STRESS_BPS_PER_SIDE
        }
        return {
            "sessions": len(target_days),
            "episodes": len(eps),
            "gross_usd": round(gross / MICROS_PER_DOLLAR, 2),
            "fees_usd": round(fees / MICROS_PER_DOLLAR, 2),
            "turnover_usd": round(turnover / MICROS_PER_DOLLAR, 2),
            "net_by_stress_bps_per_side": by_stress,
            "mean_daily_0bp_usd": round((gross - fees) / MICROS_PER_DOLLAR / len(target_days), 2)
            if target_days
            else 0.0,
        }

    all_17_days = sorted({*days_14, NON_JEV_EARLY_CLOSE_DATE, *NON_JEV_ZERO_FILL_DATES})
    return {
        "regular_jev_14d": _agg(days_14, include_non_jev_bug=False),
        "v44_9d": _agg(v44_days, include_non_jev_bug=False),
        "v49_5d": _agg(v49_days, include_non_jev_bug=False),
        "all_17_sessions_incl_nov27_bug": _agg(all_17_days, include_non_jev_bug=True),
        "mean_sign_note": (
            "All-17-session historical net mean is negative (-$3.26 total / -$0.19/day). "
            "Report dollar improvement over historical baseline, never a misleading multiple."
        ),
    }


def default_arm_matrix() -> list[ArmConfig]:
    """Full forensic reproduction, single-lever ablations, primary AM240+BE30, exploratory BE25, and strict stress."""
    return [
        # Baselines & v52 claims
        ArmConfig(name="v50_base_1s_18bp", v44_depth_mode="planned_shares"),
        ArmConfig(name="v50_base_1s_18bp_no_v44_depth", v44_depth_mode="none"),
        ArmConfig(
            name="v52_same_risk_1s_18bp",
            max_positions=1,
            risk_budget_bps=18,
            symbol_cap_bps=2_000,
            entry_cutoff_before_close_min=240,
            be_trigger_bps=20,
            stop_limit_slip_bps=20,
            target_extension_bps=15_000,
            alpha_mode="v52",
            rank_mode="capped2r",
            v44_depth_mode="planned_shares",
        ),
        ArmConfig(
            name="v52_same_risk_1s_18bp_no_v44_depth",
            max_positions=1,
            risk_budget_bps=18,
            symbol_cap_bps=2_000,
            entry_cutoff_before_close_min=240,
            be_trigger_bps=20,
            stop_limit_slip_bps=20,
            target_extension_bps=15_000,
            alpha_mode="v52",
            rank_mode="capped2r",
            v44_depth_mode="none",
        ),
        ArmConfig(
            name="v52_full_4s_45bp",
            max_positions=4,
            risk_budget_bps=45,
            symbol_cap_bps=5_000,
            gross_cap_bps=15_000,
            net_cap_bps=10_000,
            open_risk_cap_bps=180,
            hard_halt_dd_bps=180,
            entry_cutoff_before_close_min=240,
            be_trigger_bps=20,
            stop_limit_slip_bps=20,
            target_extension_bps=15_000,
            alpha_mode="v52",
            rank_mode="capped2r",
            v44_depth_mode="planned_shares",
        ),
        ArmConfig(
            name="v52_full_4s_45bp_no_v44_depth",
            max_positions=4,
            risk_budget_bps=45,
            symbol_cap_bps=5_000,
            gross_cap_bps=15_000,
            net_cap_bps=10_000,
            open_risk_cap_bps=180,
            hard_halt_dd_bps=180,
            entry_cutoff_before_close_min=240,
            be_trigger_bps=20,
            stop_limit_slip_bps=20,
            target_extension_bps=15_000,
            alpha_mode="v52",
            rank_mode="capped2r",
            v44_depth_mode="none",
        ),
        # Single-lever ablations on v50 (no_v44_depth isolates pure rule delta)
        ArmConfig(name="ablate_cutoff_240m", entry_cutoff_before_close_min=240, v44_depth_mode="none"),
        ArmConfig(name="ablate_be20_20bp_collar", be_trigger_bps=20, stop_limit_slip_bps=20, v44_depth_mode="none"),
        ArmConfig(name="ablate_v52_alpha", alpha_mode="v52", v44_depth_mode="none"),
        ArmConfig(name="ablate_min_target_10bp", alpha_mode="v52_min_target_only", v44_depth_mode="none"),
        ArmConfig(name="ablate_wide_stop_75bp", alpha_mode="v52_wide_stop_only", v44_depth_mode="none"),
        ArmConfig(name="ablate_target_ext_1.5x", target_extension_bps=15_000, v44_depth_mode="none"),
        ArmConfig(name="ablate_capped2r_rank", rank_mode="capped2r", v44_depth_mode="none"),
        # Primary defensible candidate: AM240 + v50 alpha + BE30 + 1.0x + native rank (1 DOF)
        ArmConfig(
            name="primary_am240_v50a_be30_1s_18bp",
            entry_cutoff_before_close_min=240,
            v44_depth_mode="planned_shares",
        ),
        ArmConfig(
            name="primary_am240_v50a_be30_1s_18bp_no_v44_depth",
            entry_cutoff_before_close_min=240,
            v44_depth_mode="none",
        ),
        ArmConfig(
            name="primary_am240_v50a_be30_1s_45bp",
            max_positions=1,
            risk_budget_bps=45,
            symbol_cap_bps=5_000,
            entry_cutoff_before_close_min=240,
            v44_depth_mode="planned_shares",
        ),
        ArmConfig(
            name="primary_am240_v50a_be30_4s_18bp",
            max_positions=4,
            risk_budget_bps=18,
            symbol_cap_bps=2_000,
            gross_cap_bps=15_000,
            net_cap_bps=10_000,
            open_risk_cap_bps=72,
            entry_cutoff_before_close_min=240,
            v44_depth_mode="planned_shares",
        ),
        ArmConfig(
            name="primary_am240_v50a_be30_4s_45bp",
            max_positions=4,
            risk_budget_bps=45,
            symbol_cap_bps=5_000,
            gross_cap_bps=15_000,
            net_cap_bps=10_000,
            open_risk_cap_bps=180,
            hard_halt_dd_bps=180,
            entry_cutoff_before_close_min=240,
            v44_depth_mode="planned_shares",
        ),
        ArmConfig(
            name="primary_am240_v50a_be30_4s_45bp_no_v44_depth",
            max_positions=4,
            risk_budget_bps=45,
            symbol_cap_bps=5_000,
            gross_cap_bps=15_000,
            net_cap_bps=10_000,
            open_risk_cap_bps=180,
            hard_halt_dd_bps=180,
            entry_cutoff_before_close_min=240,
            v44_depth_mode="none",
        ),
        ArmConfig(
            name="primary_am240_v50a_be30_4s_60bp",
            max_positions=4,
            risk_budget_bps=60,
            symbol_cap_bps=7_500,
            gross_cap_bps=15_000,
            net_cap_bps=10_000,
            open_risk_cap_bps=240,
            hard_halt_dd_bps=240,
            entry_cutoff_before_close_min=240,
            v44_depth_mode="planned_shares",
        ),
        # Secondary exploratory sensitivity ONLY (BE25 gained solely on 5d v49 OOS)
        ArmConfig(
            name="exploratory_am240_v50a_be25_1s_18bp",
            entry_cutoff_before_close_min=240,
            be_trigger_bps=25,
            v44_depth_mode="planned_shares",
        ),
        ArmConfig(
            name="exploratory_am240_v50a_be25_4s_45bp",
            max_positions=4,
            risk_budget_bps=45,
            symbol_cap_bps=5_000,
            gross_cap_bps=15_000,
            net_cap_bps=10_000,
            open_risk_cap_bps=180,
            hard_halt_dd_bps=180,
            entry_cutoff_before_close_min=240,
            be_trigger_bps=25,
            v44_depth_mode="planned_shares",
        ),
        ArmConfig(
            name="exploratory_am240_v50a_be25_4s_60bp",
            max_positions=4,
            risk_budget_bps=60,
            symbol_cap_bps=7_500,
            gross_cap_bps=15_000,
            net_cap_bps=10_000,
            open_risk_cap_bps=240,
            hard_halt_dd_bps=240,
            entry_cutoff_before_close_min=240,
            be_trigger_bps=25,
            v44_depth_mode="planned_shares",
        ),
        # Execution-realism stress arms (strict trade-through limit fills)
        ArmConfig(
            name="strict_v50_base_stop_limit_5bp",
            stop_mode="stop_limit_conservative",
            entry_mode="strict_trade_through_at_limit",
            v44_depth_mode="planned_shares",
        ),
        ArmConfig(
            name="strict_primary_am240_be30_1s_18bp_stop_price",
            entry_cutoff_before_close_min=240,
            entry_mode="strict_trade_through_at_limit",
            v44_depth_mode="planned_shares",
        ),
        ArmConfig(
            name="strict_primary_am240_be30_4s_45bp_stop_price",
            max_positions=4,
            risk_budget_bps=45,
            symbol_cap_bps=5_000,
            gross_cap_bps=15_000,
            net_cap_bps=10_000,
            open_risk_cap_bps=180,
            hard_halt_dd_bps=180,
            entry_cutoff_before_close_min=240,
            entry_mode="strict_trade_through_at_limit",
            v44_depth_mode="planned_shares",
        ),
        ArmConfig(
            name="strict_v52_full_4s_45bp_stop_price",
            max_positions=4,
            risk_budget_bps=45,
            symbol_cap_bps=5_000,
            gross_cap_bps=15_000,
            net_cap_bps=10_000,
            open_risk_cap_bps=180,
            hard_halt_dd_bps=180,
            entry_cutoff_before_close_min=240,
            be_trigger_bps=20,
            stop_limit_slip_bps=20,
            target_extension_bps=15_000,
            alpha_mode="v52",
            rank_mode="capped2r",
            entry_mode="strict_trade_through_at_limit",
            v44_depth_mode="planned_shares",
        ),
    ]


def run_study(
    *,
    bars_path: Path,
    observed_path: Path,
    decision_paths: Sequence[Path],
    short_quotes_path: Path | None = None,
    bootstrap_draws: int = 100_000,
    bootstrap_seed: int = 42,
    expected_sha256_by_path: Mapping[Path, str | None] | None = None,
) -> dict[str, Any]:
    """Run the full v50/v52 counterfactual replay, cohort calibration, and bootstrap comparison."""
    exp = expected_sha256_by_path or {}
    bars, bars_sha = load_iex_bars(bars_path, exp.get(bars_path))
    episodes, posted_fees, obs_sha = load_observed_round_trips(observed_path, exp.get(observed_path))
    raw_rows, short_quotes, dec_digests = load_cohort_decisions(
        decision_paths,
        short_quotes_path=short_quotes_path,
        expected_sha256_by_path=exp,
    )

    cuts = build_decision_cuts(raw_rows, short_quotes=short_quotes, v44_gate="v44_strict", v44_obs_filter="obs_le_030")
    cuts_relaxed = build_decision_cuts(raw_rows, short_quotes=short_quotes, v44_gate="v49_joint", v44_obs_filter="none")

    v44_days = sorted({r["session"] for r in raw_rows if r.get("protocol") == PROTOCOL_V44})
    v49_days = sorted({r["session"] for r in raw_rows if r.get("protocol") == PROTOCOL_V49})
    days_14 = sorted({*v44_days, *v49_days})

    arms_out: dict[str, Any] = {}
    for cfg in default_arm_matrix():
        arms_out[cfg.name] = replay_arm(cuts, bars, days_14, cfg)

    # Also test relaxed v44 gate sensitivity (no obs<=0.30 veto) for full v52
    relaxed_full_v52 = replay_arm(
        cuts_relaxed,
        bars,
        days_14,
        ArmConfig(
            name="sensitivity_v52_full_relaxed_v44_no_obs_veto",
            max_positions=4,
            risk_budget_bps=45,
            symbol_cap_bps=5_000,
            gross_cap_bps=15_000,
            net_cap_bps=10_000,
            open_risk_cap_bps=180,
            hard_halt_dd_bps=180,
            entry_cutoff_before_close_min=240,
            be_trigger_bps=20,
            stop_limit_slip_bps=20,
            target_extension_bps=15_000,
            alpha_mode="v52",
            rank_mode="capped2r",
            v44_depth_mode="none",
        ),
    )
    arms_out[relaxed_full_v52["name"]] = relaxed_full_v52

    def _d2(arm_name: str) -> dict[str, float]:
        return arms_out[arm_name]["by_stress_bps_per_side"]["2"]["daily_usd"]

    bootstraps = {
        "primary_am240_be30_1s_vs_v50_base_1s": paired_day_bootstrap(
            _d2("primary_am240_v50a_be30_1s_18bp"),
            _d2("v50_base_1s_18bp"),
            days_14,
            draws=bootstrap_draws,
            seed=bootstrap_seed,
        ),
        "primary_am240_be30_1s_vs_v52_same_risk_1s": paired_day_bootstrap(
            _d2("primary_am240_v50a_be30_1s_18bp"),
            _d2("v52_same_risk_1s_18bp"),
            days_14,
            draws=bootstrap_draws,
            seed=bootstrap_seed,
        ),
        "primary_am240_be30_4s_45bp_vs_v52_full_4s_45bp": paired_day_bootstrap(
            _d2("primary_am240_v50a_be30_4s_45bp"),
            _d2("v52_full_4s_45bp"),
            days_14,
            draws=bootstrap_draws,
            seed=bootstrap_seed,
        ),
        "primary_am240_be30_1s_no_depth_vs_v50_no_depth": paired_day_bootstrap(
            _d2("primary_am240_v50a_be30_1s_18bp_no_v44_depth"),
            _d2("v50_base_1s_18bp_no_v44_depth"),
            days_14,
            draws=bootstrap_draws,
            seed=bootstrap_seed,
        ),
        "exploratory_be25_4s_45bp_vs_v52_full_4s_45bp": paired_day_bootstrap(
            _d2("exploratory_am240_v50a_be25_4s_45bp"),
            _d2("v52_full_4s_45bp"),
            days_14,
            draws=bootstrap_draws,
            seed=bootstrap_seed,
        ),
    }

    return {
        "schema_version": "bayn.jev.v52_counterfactual_report.v1",
        "generated_at": datetime.now(UTC).isoformat(),
        "input_digests": {
            "bars": {"path": str(bars_path), "sha256": bars_sha},
            "observed_round_trips": {"path": str(observed_path), "sha256": obs_sha},
            "decisions_and_quotes": dec_digests,
            "short_quotes_loaded": len(short_quotes),
        },
        "reported_v52_doc_claim": dict(REPORTED_V52_DOC_CLAIM),
        "observed_realized": observed_realized_summary(
            episodes, posted_fees, days_14=days_14, v44_days=v44_days, v49_days=v49_days
        ),
        "cohort_compatibility": audit_cohort_compatibility(raw_rows, episodes),
        "calibration_vs_observed_fills": calibrate_against_observed(episodes, raw_rows, bars),
        "observed_filter_proxy": observed_filter_comparison(episodes, raw_rows, bars, posted_fees, days_14),
        "arms": arms_out,
        "paired_day_bootstrap_at_2bp": bootstraps,
        "execution_realism_warning": (
            "Bar-fill simulation exhibits +2.46 to +3.90 bps round-trip optimism bias vs authentic Alpaca fills. "
            "Under strict_trade_through_at_limit fills, v50 and primary AM240+BE30 arms turn negative at +2bp/side "
            "(strict_v52_full_4s_45bp_stop_price stays modestly positive on n=16 only because 24/39 v44 shorts fail "
            "the 45bp displayed depth check, and turns negative at +5bp/side). "
            "BE25 is reported strictly as a secondary exploratory sensitivity because it tied BE30 on v44 Dev."
        ),
    }


def render_markdown_summary(report: Mapping[str, Any]) -> str:
    obs = report["observed_realized"]
    all17 = obs["all_17_sessions_incl_nov27_bug"]
    reg14 = obs["regular_jev_14d"]
    lines = [
        "# Jev v50 / v52 Counterfactual Replay Summary",
        "",
        f"- All-17-session realized net (incl. Nov 27 early-close bug): "
        f"`${all17['net_by_stress_bps_per_side']['0']:+.2f}` "
        f"(`0bp`), mean `${all17['mean_daily_0bp_usd']:+.2f}/day` -- negative mean, report dollar delta only.",
        f"- Regular 14-session Jev realized net: `0bp=${reg14['net_by_stress_bps_per_side']['0']:+.2f}`, "
        f"`2bp=${reg14['net_by_stress_bps_per_side']['2']:+.2f}`, "
        f"`3bp=${reg14['net_by_stress_bps_per_side']['3']:+.2f}`.",
        f"- Reported v52 doc claim (`+2bp/side`): `${report['reported_v52_doc_claim']['net_2bp_14d_usd']:+.2f}`.",
        "",
        "| Arm | n | WR% | 0bp | 1bp | 2bp | 3bp | 5bp | MaxDD | Sharpe | MinLOSO | v44(2bp) | v49(2bp) |",
        "| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |",
    ]
    for name, arm in report["arms"].items():
        b = arm["by_stress_bps_per_side"]
        s2 = b["2"]
        c44 = arm["cohorts_at_2bp"]["v44"]
        c49 = arm["cohorts_at_2bp"]["v49"]
        v44_str = f"${c44['net_usd']:+.0f}({c44['trades']})" if c44 else "n/a"
        v49_str = f"${c49['net_usd']:+.0f}({c49['trades']})" if c49 else "n/a"
        lines.append(
            f"| `{name}` | {s2['trades']} | {s2['win_rate_pct']:.1f} | "
            f"${b['0']['net_usd']:+.0f} | ${b['1']['net_usd']:+.0f} | ${s2['net_usd']:+.0f} | "
            f"${b['3']['net_usd']:+.0f} | ${b['5']['net_usd']:+.0f} | "
            f"${s2['max_dd_usd']:.0f} | {s2['sharpe_ann']:.2f} | ${s2['min_loso_usd']:+.0f} | "
            f"{v44_str} | {v49_str} |"
        )
    lines.extend(["", "## Paired Day Bootstrap (+2bp/side)", ""])
    for key, bs in report["paired_day_bootstrap_at_2bp"].items():
        lines.append(
            f"- `{key}`: delta `${bs['delta_usd']:+.2f}`, P(>0) `{bs['p_positive']:.4f}`, "
            f"95% CI `[${bs['ci95_low_usd']:+.2f}, ${bs['ci95_high_usd']:+.2f}]`"
        )
    lines.extend(["", f"> {report['execution_realism_warning']}", ""])
    return "\n".join(lines)


def _build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(description="Multi-slot Jev v50/v52 counterfactual replay & cohort calibration.")
    parser.add_argument("--bars", type=Path, required=True, help="Path to validated 1m IEX bars JSON.")
    parser.add_argument("--observed", type=Path, required=True, help="Path to reconciled observed_round_trips JSON.")
    parser.add_argument(
        "--decisions",
        type=Path,
        nargs="+",
        required=True,
        help="One unified decisions JSON or separate v44/v49 decision JSON files.",
    )
    parser.add_argument("--short-quotes", type=Path, default=None, help="Optional v44 AM short quotes JSON.")
    parser.add_argument("--out-json", type=Path, required=True, help="Output path for SHA-256-verified JSON report.")
    parser.add_argument("--out-md", type=Path, default=None, help="Optional output path for Markdown summary.")
    parser.add_argument("--bars-sha256", type=str, default=None)
    parser.add_argument("--observed-sha256", type=str, default=None)
    parser.add_argument("--short-quotes-sha256", type=str, default=None)
    parser.add_argument("--bootstrap-draws", type=int, default=100_000)
    parser.add_argument("--bootstrap-seed", type=int, default=42)
    return parser


def main(argv: Sequence[str] | None = None) -> int:
    args = _build_parser().parse_args(argv)
    exp: dict[Path, str | None] = {
        args.bars: args.bars_sha256,
        args.observed: args.observed_sha256,
    }
    if args.short_quotes is not None:
        exp[args.short_quotes] = args.short_quotes_sha256
    report = run_study(
        bars_path=args.bars,
        observed_path=args.observed,
        decision_paths=args.decisions,
        short_quotes_path=args.short_quotes,
        bootstrap_draws=args.bootstrap_draws,
        bootstrap_seed=args.bootstrap_seed,
        expected_sha256_by_path=exp,
    )
    inputs: Iterable[Path | None] = [args.bars, args.observed, *args.decisions, args.short_quotes]
    json_bytes = (json.dumps(report, indent=2, sort_keys=True) + "\n").encode("utf-8")
    json_sha = write_verified(args.out_json, json_bytes, inputs=inputs)
    print(f"Wrote {args.out_json} (sha256={json_sha})")
    if args.out_md is not None:
        md_bytes = render_markdown_summary(report).encode("utf-8")
        md_sha = write_verified(args.out_md, md_bytes, inputs=[*inputs, args.out_json])
        print(f"Wrote {args.out_md} (sha256={md_sha})")
    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
