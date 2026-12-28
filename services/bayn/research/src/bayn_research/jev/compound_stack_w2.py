"""Wave 2 Full-Stack Jev Compounding Shootout & Frozen v55 Blueprint.

Composes all proven Wave 1 levers on the live v54 W4 protocol rules (903d189c61)
using strictly causal two-phase bar replay on the immutable jev-compound-v1 bundle:
  - v54 W4 portfolio/risk & DZ20/wideStop90 structural filters (no symbol blacklists)
  - Exit shootout: v54 BE20+45m vs #17424 unchoked session-hold vs #17454 close-trail uncapped
  - #17456 expanding-window 2-DOF (cal_only) probability calibration + [0x, 1.5x] EV sizing
  - #17436 1-DOF 10m relative flow-exhaustion gate (>25bp vs QQQ/IWM)
  - #17428 causal cross-sectional breadth regime gate (<30% veto / <25% flip exit)
  - #17457 passive-first escalating timed exits + adaptive stop-limit collar audit
  - #17451 Reg-T 4x leveraged scaling disclosure (2.5x/3.0x/3.5x inside Account #1 BP)

Research-only module: never submits orders, reads credentials, accesses databases,
or mutates live state or pinned protocol hashes.
"""

from __future__ import annotations

import argparse
import csv
import gzip
import hashlib
import json
import math
import shlex
from collections import Counter, defaultdict
from collections.abc import Callable, Collection, Mapping, Sequence
from dataclasses import dataclass, fields, replace
from datetime import UTC, date, datetime
from decimal import Decimal
from functools import lru_cache
from pathlib import Path
from typing import Any, Literal

import exchange_calendars as xcals
import numpy as np

from bayn_research.jev.jev_metalabel_calibration import (
    BPS_SCALE,
    CHOP_BULL_SPLIT_DATE,
    DEFAULT_EQUITY_USD,
    DEFAULT_SHORT_COLLATERAL_RATIO,
    EXCLUDED_BREAKDOWN_SETUPS,
    NY_TZ,
    FittedMetaLabelModel,
    IncompleteExit,
    JevProposalRecord,
    MinuteBar,
    ReplayResult,
    SimulatedTrade,
    WalkForwardFitResult,
    _dec,
    _floor_div_shares,
    calculate_effective_regulatory_fees,
    compute_cscv_pbo,
    fit_walk_forward_models,
    is_symbol_masked,
    load_iex_bars,
    load_jev_receipts,
    run_block_bootstrap,
)

EXPECTED_MANIFEST_SHA256 = "e5fcd1adc2f1e1c9e3fc6b9341780127ec5e5cdd1d9c56968a95cebe01a2cd17"
EXPECTED_WAVE2_LEDGER_SHA256 = "c262bb3e7d0ebcb8df217cf8c03f51adcdb490ee2bb3fd806a3016767a2847f8"

# Exact parity with services/bayn/src/jev/v47-equity-policy.ts (17 liquid symbols, MU retained).
V54_CANDIDATE_SYMBOLS: frozenset[str] = frozenset(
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

# Includes close-anchored trailing stop reasons from #17454.
STOP_EXIT_REASONS: frozenset[str] = frozenset(
    {"STOP", "STOP_GAP", "BE_STOP", "BE_STOP_GAP", "TRAIL_STOP", "TRAIL_STOP_GAP"}
)
TIMED_EXIT_REASONS: frozenset[str] = frozenset(
    {
        "TIME",
        "TIME_DELAYED",
        "TIME_DELAYED_PASSIVE",
        "TIME_DELAYED_PASSIVE_PARTIAL",
        "TIME_DELAYED_PASSIVE_ABORT",
        "TIME_DELAYED_PASSIVE_TIMEOUT",
        "TIME_PASSIVE",
        "TIME_PASSIVE_PARTIAL",
        "TIME_PASSIVE_ABORT",
        "TIME_PASSIVE_TIMEOUT",
        "REGIME_FLIP",
        "REGIME_FLIP_PASSIVE",
        "REGIME_FLIP_PASSIVE_PARTIAL",
        "REGIME_FLIP_PASSIVE_ABORT",
        "REGIME_FLIP_PASSIVE_TIMEOUT",
    }
)
PASSIVE_FILLED_EXIT_REASONS: frozenset[str] = frozenset({"TIME_PASSIVE", "TIME_DELAYED_PASSIVE", "REGIME_FLIP_PASSIVE"})

ExitMode = Literal["v54_be20_45m", "unchoked_session", "close_trail_uncapped"]
MissingDataBehavior = Literal["fail_closed", "neutral_passthrough"]
IncompleteExitPolicy = Literal["raise", "mark_incomplete"]

# Empirical #17457 timed-exit improvement sensitivity band (bps/exit on 3yr 1m SIP).
EMPIRICAL_PASSIVE_EXIT_SENSITIVITY_BPS: tuple[float, ...] = (0.92, 1.86, 3.73)


def _sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as fh:
        for chunk in iter(lambda: fh.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def load_1m_quote_spreads(
    path: Path,
    *,
    symbols: frozenset[str] | None = None,
    min_date: str | None = None,
    max_date: str | None = None,
) -> dict[tuple[str, str, int], float]:
    """Load 1-minute median quote spreads from ``quotes_1m_spreads_*.tsv[.gz]``.

    Returns ``(symbol, session_date, minute_from_930_et) -> median_spread_bps``.
    Applies unconditional ``META < 2022-06-09`` masking and skips malformed or invalid rows.
    """
    spreads: dict[tuple[str, str, int], float] = {}
    opener = gzip.open if path.suffix == ".gz" else open
    with opener(path, "rt", encoding="utf-8") as fh:
        reader = csv.DictReader(fh, delimiter="\t")
        for row in reader:
            sym = (row.get("symbol") or "").strip()
            if not sym or (symbols is not None and sym not in symbols):
                continue
            ts_raw = (row.get("minute_utc") or "").strip()
            if not ts_raw:
                continue
            date_prefix = ts_raw[:10]
            if min_date is not None and date_prefix < min_date:
                continue
            if max_date is not None and date_prefix > max_date:
                continue
            try:
                dt_ny = datetime.fromisoformat(ts_raw.replace("Z", "+00:00")).astimezone(NY_TZ)
                med_sp = float(row.get("median_spread_bps") or "")
            except (TypeError, ValueError):
                continue
            if not math.isfinite(med_sp) or med_sp < 0.0:
                continue
            session_date = dt_ny.date().isoformat()
            if is_symbol_masked(sym, session_date):
                continue
            if min_date is not None and session_date < min_date:
                continue
            if max_date is not None and session_date > max_date:
                continue
            minute = (dt_ny.hour - 9) * 60 + (dt_ny.minute - 30)
            if 0 <= minute < 390:
                spreads[(sym, session_date, minute)] = med_sp
    return spreads


def load_sip_1m_bars(
    path: Path,
    *,
    symbols: frozenset[str] | None = None,
    min_date: str | None = None,
    max_date: str | None = None,
) -> dict[tuple[str, str], dict[int, MinuteBar]]:
    """Load headerless Consolidated SIP 1-minute RTH bars (``symbol, ts_utc, o, h, l, c, v, vwap``).

    Applies unconditional ``META < 2022-06-09`` masking and skips malformed or non-positive price rows.
    """
    bars: dict[tuple[str, str], dict[int, MinuteBar]] = defaultdict(dict)
    opener = gzip.open if path.suffix == ".gz" else open
    with opener(path, "rt", encoding="utf-8") as fh:
        for line in fh:
            parts = line.rstrip("\n").split("\t")
            if len(parts) < 8:
                continue
            sym = parts[0].strip()
            if not sym or (symbols is not None and sym not in symbols):
                continue
            ts_raw = parts[1].strip()
            if len(ts_raw) < 10:
                continue
            date_prefix = ts_raw[:10]
            if min_date is not None and date_prefix < min_date:
                continue
            if max_date is not None and date_prefix > max_date:
                continue
            try:
                dt_ny = datetime.fromisoformat(ts_raw.replace("Z", "+00:00")).astimezone(NY_TZ)
                o_px, h_px, l_px, c_px, vol, vwap = (
                    float(parts[2]),
                    float(parts[3]),
                    float(parts[4]),
                    float(parts[5]),
                    float(parts[6]),
                    float(parts[7]),
                )
            except ValueError:
                continue
            if (
                not all(math.isfinite(x) for x in (o_px, h_px, l_px, c_px, vol, vwap))
                or o_px <= 0.0
                or h_px <= 0.0
                or l_px <= 0.0
                or c_px <= 0.0
                or vol < 0.0
            ):
                continue
            session_date = dt_ny.date().isoformat()
            if is_symbol_masked(sym, session_date):
                continue
            if min_date is not None and session_date < min_date:
                continue
            if max_date is not None and session_date > max_date:
                continue
            minute = (dt_ny.hour - 9) * 60 + (dt_ny.minute - 30)
            if 0 <= minute < 390:
                bars[(sym, session_date)][minute] = MinuteBar(
                    open=o_px,
                    high=h_px,
                    low=l_px,
                    close=c_px,
                    volume=vol,
                    vwap=vwap,
                )
    return dict(bars)


def load_jev_request_counts_by_date(
    path: Path,
    *,
    symbols: Collection[str] | None = None,
    statuses: Collection[str] = frozenset({"RECEIVED"}),
    exclude_crypto: bool = True,
    dates: Collection[str] | None = None,
    min_date: str | None = None,
    max_date: str | None = None,
) -> dict[str, int]:
    """Load unique ``request_id`` counts per NY session date from Jev receipts TSV[.gz].

    Preserves ``load_jev_receipts`` calendar semantics (uses ``jev_completed_at`` when present,
    falling back to ``observed_at`` for non-``RECEIVED`` statuses when explicitly requested),
    enforces unconditional ``META < 2022-06-09`` masking, deduplicates by ``request_id`` per date
    so multi-proposal receipts are counted once, fails closed on missing required columns or
    malformed/missing fields on matched rows, and never zero-fills unobserved dates.
    """
    symbol_set = set(symbols) if symbols is not None else None
    status_set = set(statuses)
    date_set = set(dates) if dates is not None else None
    seen: dict[str, set[str]] = defaultdict(set)
    opener = gzip.open if path.suffix == ".gz" else open
    with opener(path, "rt", encoding="utf-8") as fh:
        reader = csv.DictReader(fh, delimiter="\t")
        fieldnames = set(reader.fieldnames or ())
        required_cols = {"request_id", "symbol", "jev_status"}
        missing_cols = sorted(required_cols - fieldnames)
        if missing_cols or not (fieldnames & {"jev_completed_at", "observed_at"}):
            raise ValueError(
                f"Receipt TSV missing required columns (missing={missing_cols}, "
                "requires jev_completed_at or observed_at)"
            )
        for row_num, row in enumerate(reader, start=2):
            sym = (row.get("symbol") or "").strip()
            if not sym:
                raise ValueError(f"Receipt row {row_num} is missing symbol")
            if exclude_crypto and "/" in sym:
                continue
            if symbol_set is not None and sym not in symbol_set:
                continue
            status = (row.get("jev_status") or "").strip()
            if not status:
                raise ValueError(f"Receipt row {row_num} for {sym!r} is missing jev_status")
            if status not in status_set:
                continue
            ts_raw = (row.get("jev_completed_at") or "").strip() or (row.get("observed_at") or "").strip()
            if not ts_raw:
                raise ValueError(f"Matched receipt row {row_num} for {sym!r} is missing jev_completed_at/observed_at")
            norm = ts_raw[:-1] + "+00:00" if ts_raw.endswith("Z") else ts_raw
            try:
                dt = datetime.fromisoformat(norm)
            except ValueError as exc:
                raise ValueError(f"Matched receipt row {row_num} for {sym!r} has invalid timestamp {ts_raw!r}") from exc
            if dt.tzinfo is None:
                dt = dt.replace(tzinfo=UTC)
            session_date = dt.astimezone(NY_TZ).date().isoformat()
            if is_symbol_masked(sym, session_date):
                continue
            if date_set is not None and session_date not in date_set:
                continue
            if min_date is not None and session_date < min_date:
                continue
            if max_date is not None and session_date > max_date:
                continue
            request_id = (row.get("request_id") or "").strip()
            if not request_id:
                raise ValueError(f"Matched receipt row {row_num} on {session_date} for {sym!r} is missing request_id")
            seen[session_date].add(request_id)
    return {d: len(rids) for d, rids in sorted(seen.items())}


def _resolve_request_counts_by_date(
    eval_dates: Sequence[str],
    request_counts_by_date: Mapping[str, int | None] | None,
    request_cost_usd: float,
) -> dict[str, int] | None:
    """Validate explicit unique request counts when ``request_cost_usd > 0.0``.

    Distinguishes unknown (absent key or ``None``) from certified zero (explicit ``0``).
    """
    if request_cost_usd == 0.0:
        return None
    if request_counts_by_date is None:
        raise ValueError(
            "request_counts_by_date is required when request_cost_usd > 0.0; "
            "absent request counts are unknown, not zero"
        )
    resolved: dict[str, int] = {}
    missing_dates: list[str] = []
    for d in eval_dates:
        if d not in request_counts_by_date or request_counts_by_date[d] is None:
            missing_dates.append(d)
            continue
        cnt = request_counts_by_date[d]
        if isinstance(cnt, bool) or not isinstance(cnt, int) or cnt < 0:
            raise ValueError(f"request_counts_by_date[{d!r}] must be a non-negative integer, got {cnt!r}")
        resolved[d] = cnt
    if missing_dates:
        uniq_missing = list(dict.fromkeys(missing_dates))
        raise ValueError(
            f"request_counts_by_date missing explicit count for eval date(s) {uniq_missing}; "
            "unknown request counts cannot default to zero (pass 0 only for certified zero-request sessions)"
        )
    return resolved


def _quantize_penny(price: float, direction: Literal["DOWN", "UP"], tick: float = 0.01) -> float:
    scaled = price / tick
    # Guard against binary floating-point artifacts on exact tick multiples.
    if direction == "UP":
        return math.ceil(scaled - 1e-12) * tick
    return math.floor(scaled + 1e-12) * tick


def passes_v54_structural(
    proposal: JevProposalRecord,
    *,
    morning_cutoff_minutes: float = 150.0,
) -> bool:
    """Exact parity with ``v54TimedCooldownIntradayAlphaFilterPolicy`` (DZ20 + wideStop90 + 17-symbol universe)."""
    filter_rr = proposal.modeled_rr if proposal.modeled_rr is not None else proposal.raw_rr
    return (
        proposal.symbol in V54_CANDIDATE_SYMBOLS
        and proposal.decision_minute < morning_cutoff_minutes
        and proposal.setup not in EXCLUDED_BREAKDOWN_SETUPS
        and proposal.target_bps >= 10.0
        and not (0.20 <= filter_rr < 0.50)
        and not (proposal.stop_bps >= 90.0 and filter_rr < 0.50)
    )


def _validate_proposal_timing(
    proposal: JevProposalRecord,
    expected_session_date: str | None = None,
) -> None:
    if expected_session_date is not None and proposal.session_date != expected_session_date:
        raise ValueError(
            f"Proposal {proposal.proposal_id!r} has session_date={proposal.session_date!r} "
            f"inside bucket {expected_session_date!r}"
        )
    if not math.isfinite(proposal.decision_minute) or proposal.decision_minute < 0.0:
        raise ValueError(
            f"Proposal {proposal.proposal_id!r} has invalid decision_minute={proposal.decision_minute!r}; "
            "must be finite and non-negative"
        )
    min_entry_minute = math.floor(proposal.decision_minute) + 1
    if (
        isinstance(proposal.entry_minute, bool)
        or not isinstance(proposal.entry_minute, int)
        or proposal.entry_minute < min_entry_minute
    ):
        raise ValueError(
            f"Proposal {proposal.proposal_id!r} has invalid entry_minute={proposal.entry_minute!r}; "
            f"must be an integer >= {min_entry_minute}"
        )


def filter_v54_proposals(
    all_proposals: Mapping[str, Sequence[JevProposalRecord]],
    dates: Sequence[str],
    *,
    confirmation_floor: float = 0.70,
    morning_cutoff_minutes: float = 150.0,
) -> dict[str, list[JevProposalRecord]]:
    """Apply v54 W4 structural + Stage-2 confirmation gates across ``dates``."""
    filtered: dict[str, list[JevProposalRecord]] = {}
    for d in dates:
        kept: list[JevProposalRecord] = []
        for p in all_proposals.get(d, ()):
            _validate_proposal_timing(p, expected_session_date=d)
            if passes_v54_structural(p, morning_cutoff_minutes=morning_cutoff_minutes) and p.passes_v53_confirmation(
                confirmation_floor
            ):
                kept.append(p)
        filtered[d] = kept
    return filtered


def evaluate_flow_exhaustion_gate(
    proposal: JevProposalRecord,
    rth_bars: Mapping[tuple[str, str], Mapping[int, MinuteBar]],
    *,
    benchmark_symbol: str = "QQQ",
    fallback_benchmark: str = "IWM",
    lookback_bars: int = 10,
    min_window_bars: int = 2,
    max_bar_age_minutes: float = 2.0,
    max_relative_extension_bps: float = 25.0,
    missing_data_behavior: MissingDataBehavior = "fail_closed",
) -> tuple[bool, float | None, str | None]:
    """Causal parity with ``services/bayn/src/jev/flow-exhaustion-gate.ts`` (#17436).

    Rejects entries where ``side * (own_10m_ret - bench_10m_ret) > 25 bps`` using only
    strictly completed aligned bars (``bar_end = m + 1 <= decision_minute``).
    """
    bench_sym = fallback_benchmark if proposal.symbol == benchmark_symbol else benchmark_symbol
    own_bars = rth_bars.get((proposal.symbol, proposal.session_date))
    bench_bars = rth_bars.get((bench_sym, proposal.session_date))
    passthrough = missing_data_behavior == "neutral_passthrough"

    if not own_bars or not bench_bars:
        return passthrough, None, "MISSING_FLOW_SERIES"

    dec_min = proposal.decision_minute
    last_completed_m = math.floor(dec_min) - 1
    if last_completed_m < 0:
        return passthrough, None, "INSUFFICIENT_FLOW_HISTORY"

    aligned_mins: list[int] = []
    for m in range(max(0, last_completed_m - lookback_bars + 1), last_completed_m + 1):
        bar_end = m + 1
        if bar_end > dec_min or bar_end <= dec_min - lookback_bars:
            continue
        ob = own_bars.get(m)
        bb = bench_bars.get(m)
        if ob is not None and bb is not None and ob.open > 0.0 and bb.open > 0.0 and ob.close > 0.0 and bb.close > 0.0:
            aligned_mins.append(m)

    if len(aligned_mins) < min_window_bars:
        return passthrough, None, "INSUFFICIENT_FLOW_HISTORY"

    last_end = aligned_mins[-1] + 1
    if dec_min - last_end > max_bar_age_minutes + 1e-12:
        return passthrough, None, "STALE_FLOW_BARS"

    own_first = own_bars[aligned_mins[0]]
    own_last = own_bars[aligned_mins[-1]]
    bench_first = bench_bars[aligned_mins[0]]
    bench_last = bench_bars[aligned_mins[-1]]

    own_ret = (own_last.close - own_first.open) / own_first.open
    bench_ret = (bench_last.close - bench_first.open) / bench_first.open
    signed_rel_ext_bps = proposal.direction * (own_ret - bench_ret) * BPS_SCALE

    if signed_rel_ext_bps > max_relative_extension_bps + 1e-12:
        return False, signed_rel_ext_bps, "RELATIVE_FLOW_EXTENSION_EXCEEDED"
    return True, signed_rel_ext_bps, None


def precompute_flow_exhaustion(
    proposals_by_date: Mapping[str, Sequence[JevProposalRecord]],
    rth_bars: Mapping[tuple[str, str], Mapping[int, MinuteBar]],
    dates: Sequence[str],
    *,
    max_relative_extension_bps: float = 25.0,
    missing_data_behavior: MissingDataBehavior = "fail_closed",
) -> dict[tuple[str, str], bool]:
    """Precompute causal #17436 flow-exhaustion gate admission per ``(session_date, proposal_id)``."""
    lookup: dict[tuple[str, str], bool] = {}
    for d in dates:
        for p in proposals_by_date.get(d, ()):
            _validate_proposal_timing(p, expected_session_date=d)
            admitted, _ext, _reason = evaluate_flow_exhaustion_gate(
                p,
                rth_bars,
                max_relative_extension_bps=max_relative_extension_bps,
                missing_data_behavior=missing_data_behavior,
            )
            lookup[(d, p.proposal_id)] = admitted
    return lookup


@dataclass(frozen=True)
class BreadthSnapshot:
    """Strictly causal cross-sectional breadth snapshot at completed minute ``m``."""

    sufficient: bool
    observed_symbols: int
    long_breadth_bps: int | None
    short_breadth_bps: int | None

    def aligned_bps(self, direction: int) -> int | None:
        if not self.sufficient:
            return None
        return self.long_breadth_bps if direction == 1 else self.short_breadth_bps


def _to_micros(value: float) -> int:
    """Convert a float price or volume to exact fixed-point integer micros (1e6 scale)."""
    return int((Decimal(str(value)) * Decimal(1_000_000)).to_integral_value())


@lru_cache(maxsize=4)
def _get_exchange_calendar(calendar_name: str = "XNYS") -> Any:
    return xcals.get_calendar(calendar_name)


@lru_cache(maxsize=1024)
def _resolve_session_close_minute(session_date: str, calendar_name: str = "XNYS") -> int:
    if not isinstance(session_date, str) or len(session_date) != 10:
        raise ValueError(f"Invalid ISO session_date {session_date!r}; expected YYYY-MM-DD")
    try:
        parsed = date.fromisoformat(session_date)
    except ValueError as exc:
        raise ValueError(f"Invalid ISO session_date {session_date!r}; expected YYYY-MM-DD") from exc
    if parsed.isoformat() != session_date:
        raise ValueError(f"Non-canonical ISO session_date {session_date!r}; expected {parsed.isoformat()!r}")
    cal = _get_exchange_calendar(calendar_name)
    if not cal.is_session(session_date):
        raise ValueError(f"{session_date!r} is not a scheduled {calendar_name} trading session")
    mins = int((cal.session_close(session_date) - cal.session_open(session_date)).total_seconds() // 60)
    if mins <= 0:
        raise ValueError(f"Non-positive session length {mins} for {session_date}")
    return mins


def resolve_session_close_minutes(dates: Sequence[str], calendar_name: str = "XNYS") -> dict[str, int]:
    """Derive authoritative regular-session length (minutes from open) from the exchange calendar."""
    return {d: _resolve_session_close_minute(d, calendar_name) for d in dates}


def validate_session_close_minutes(
    dates: Sequence[str],
    session_close_minutes_by_date: Mapping[str, int] | None,
    calendar_name: str = "XNYS",
) -> dict[str, int]:
    """Validate scheduled trading sessions and any caller-supplied close-minute map.

    Always verifies every date against the authoritative exchange calendar (rejecting
    holidays, weekends, and malformed dates). When ``session_close_minutes_by_date`` is
    provided, requires an explicit integer close minute in ``(5, scheduled_close]`` for
    every date so partial/empty calendars never fall back to 390 and cannot invent
    post-close hours.
    """
    unique_dates = list(dict.fromkeys(dates))
    scheduled = resolve_session_close_minutes(unique_dates, calendar_name=calendar_name)
    if session_close_minutes_by_date is None:
        return scheduled
    missing = [d for d in unique_dates if d not in session_close_minutes_by_date]
    if missing:
        raise ValueError(
            f"session_close_minutes_by_date missing explicit close minute for session date(s) {missing}; "
            "missing calendar entries cannot default to 390"
        )
    validated: dict[str, int] = {}
    for d in unique_dates:
        raw_cm = session_close_minutes_by_date[d]
        if isinstance(raw_cm, bool) or not isinstance(raw_cm, int):
            raise ValueError(f"session_close_minutes_by_date[{d!r}] must be an integer, got {raw_cm!r}")
        sched_cm = scheduled[d]
        if raw_cm <= 5 or raw_cm > sched_cm:
            raise ValueError(
                f"session_close_minutes_by_date[{d!r}]={raw_cm} must be in (5, {sched_cm}] "
                f"for scheduled {calendar_name} session"
            )
        validated[d] = raw_cm
    return validated


def precompute_causal_breadth(
    rth_bars: Mapping[tuple[str, str], Mapping[int, MinuteBar]],
    dates: Sequence[str],
    *,
    universe_symbols: frozenset[str] = V54_CANDIDATE_SYMBOLS,
    min_universe_symbols: int = 10,
    min_warmup_minutes: int = 5,
    max_minute: int = 389,
) -> dict[tuple[str, int], BreadthSnapshot]:
    """Precompute causal open+cumulative-VWAP breadth matching ``intraday-regime-policy.ts`` (#17428).

    Requires an authoritative 09:30 ET opening bar (minute 0) with positive volume.
    Uses exact integer cross-multiplication (1e6 micros scale) so VWAP ties count neither side.
    """
    snapshots: dict[tuple[str, int], BreadthSnapshot] = {}
    for session_date in dates:
        # Per-symbol exact-int running state: [open_ref_micros, last_close_micros, cum_tpv3, cum_vol_micros]
        sym_states: list[tuple[Mapping[int, MinuteBar], list[int]]] = []
        for sym in sorted(universe_symbols):
            bars = rth_bars.get((sym, session_date))
            # Match intraday-regime-policy.ts: discard zero-volume bars before requiring session-open bar 0.
            if bars is not None and 0 in bars and bars[0].open > 0.0 and bars[0].volume > 0.0:
                open_m = _to_micros(bars[0].open)
                sym_states.append((bars, [open_m, open_m, 0, 0]))

        for m in range(max_minute + 1):
            obs = 0
            long_open = 0
            short_open = 0
            long_vwap = 0
            short_vwap = 0
            for bars, st in sym_states:
                bar = bars.get(m)
                if bar is not None and bar.volume > 0.0:
                    h_m = _to_micros(bar.high)
                    l_m = _to_micros(bar.low)
                    c_m = _to_micros(bar.close)
                    v_m = _to_micros(bar.volume)
                    st[1] = c_m
                    st[2] += (h_m + l_m + c_m) * v_m
                    st[3] += v_m
                cum_vol = st[3]
                if cum_vol <= 0:
                    continue
                obs += 1
                last_close = st[1]
                open_ref = st[0]
                if last_close > open_ref:
                    long_open += 1
                elif last_close < open_ref:
                    short_open += 1
                lhs = 3 * last_close * cum_vol
                cum_tpv3 = st[2]
                if lhs > cum_tpv3:
                    long_vwap += 1
                elif lhs < cum_tpv3:
                    short_vwap += 1

            elapsed_minutes = m + 1
            if elapsed_minutes >= min_warmup_minutes and obs >= min_universe_symbols:
                long_bps = (long_open * 5000 + long_vwap * 5000) // obs
                short_bps = (short_open * 5000 + short_vwap * 5000) // obs
                snapshots[(session_date, m)] = BreadthSnapshot(
                    sufficient=True,
                    observed_symbols=obs,
                    long_breadth_bps=long_bps,
                    short_breadth_bps=short_bps,
                )
            else:
                snapshots[(session_date, m)] = BreadthSnapshot(
                    sufficient=False,
                    observed_symbols=obs,
                    long_breadth_bps=None,
                    short_breadth_bps=None,
                )
    return snapshots


def compute_adaptive_stop_collar_bps(
    prior_bar: MinuteBar | None,
    displayed_spread_bps: float,
    *,
    base_bps: float = 8.0,
    min_bps: float = 8.0,
    max_bps: float = 35.0,
    vol_mult: float = 0.75,
    spread_mult: float = 1.50,
) -> float:
    """Exact parity with ``deriveAdaptiveStopLimitCollar`` in ``exit-pricing.ts`` (#17457)."""
    prior_range_bps = (
        (prior_bar.high - prior_bar.low) / prior_bar.close * BPS_SCALE
        if (prior_bar is not None and prior_bar.close > 0.0 and prior_bar.high >= prior_bar.low)
        else 0.0
    )
    spread_term = spread_mult * max(0.0, displayed_spread_bps)
    raw = max(base_bps, vol_mult * prior_range_bps, spread_term)
    return min(max_bps, max(min_bps, raw))


def simulate_passive_first_timed_exit(
    bars: Mapping[int, MinuteBar],
    start_minute: int,
    direction: int,
    stop_price: float,
    slippage_bps_per_side: float,
    *,
    target_shares: int = 1,
    bar_participation_cap_rate: float = 0.10,
    base_reason: str = "TIME",
    is_ratcheted: bool = False,
    ratcheted_reason: str = "BE_STOP",
    ratcheted_gap_reason: str = "BE_STOP_GAP",
    max_passive_bars: int = 2,
    adverse_abort_bps: float = 8.0,
    tick_usd: float = 0.01,
    max_session_minute: int = 389,
) -> tuple[float, int, str, bool]:
    """Causal bar-level parity with ``passiveFirstEscalatingExitPolicy`` (#17457).

    Returns ``(vwap_exit_price, exit_minute, exit_reason, is_stop)``.
    Enforces ``bar_participation_cap_rate`` (default 10% matching ``barParticipationCapBps=1000``)
    per slice across passive and escalated marketable bars, checks protective stop precedence
    BEFORE passive fills, enforces strict penny trade-through, aborts on >8bp adverse open drift,
    and returns ``INCOMPLETE_EXIT`` if shares remain unfilled after ``max_session_minute``.
    """
    if target_shares <= 0:
        raise ValueError(f"target_shares must be positive, got {target_shares!r}")
    if not (0.0 < bar_participation_cap_rate <= 1.0):
        raise ValueError(f"bar_participation_cap_rate must lie in (0, 1], got {bar_participation_cap_rate!r}")

    slip = slippage_bps_per_side / BPS_SCALE
    anchor_bar = bars.get(start_minute)
    if anchor_bar is None or anchor_bar.volume <= 0.0:
        for fm in range(start_minute + 1, max_session_minute + 1):
            fb = bars.get(fm)
            if fb is not None and fb.volume > 0.0:
                anchor_bar = fb
                start_minute = fm
                break
    if anchor_bar is None or anchor_bar.volume <= 0.0:
        raise ValueError(f"No nonzero bar available for passive exit at or after minute {start_minute}")

    anchor_open = anchor_bar.open
    stop_reason = ratcheted_reason if is_ratcheted else "STOP"
    stop_gap_reason = ratcheted_gap_reason if is_ratcheted else "STOP_GAP"

    remaining = target_shares
    filled = 0
    passive_filled = 0
    marketable_filled = 0
    notional_sum = 0.0
    last_m = start_minute
    stage2_start_m = start_minute
    escalated_reason = "NONE"
    stop_triggered = False
    final_stop_reason = stop_reason

    def _finalize(exit_m: int, reason: str, is_stop: bool) -> tuple[float, int, str, bool]:
        if filled <= 0:
            return anchor_open, exit_m, "INCOMPLETE_EXIT", False
        return notional_sum / filled, exit_m, reason, is_stop

    def _fill_stop(exit_m: int, raw_stop_px: float, reason: str) -> None:
        nonlocal remaining, filled, marketable_filled, notional_sum, last_m, stop_triggered, final_stop_reason
        if remaining <= 0:
            return
        slipped = raw_stop_px * (1.0 - direction * slip)
        take = remaining
        remaining = 0
        filled += take
        marketable_filled += take
        notional_sum += take * slipped
        last_m = exit_m
        stop_triggered = True
        final_stop_reason = reason

    passive_checked = 0
    m = start_minute
    while m <= max_session_minute and passive_checked < max_passive_bars and remaining > 0:
        bar = bars.get(m)
        if bar is None or bar.volume <= 0.0:
            m += 1
            continue
        elapsed_end_ms = (m - start_minute + 1) * 60_000
        if elapsed_end_ms > max_passive_bars * 60_000:
            escalated_reason = "TIMEOUT"
            stage2_start_m = m
            break

        last_m = m

        # 1) Open gap-through stop precedence.
        if (direction == 1 and bar.open <= stop_price) or (direction == -1 and bar.open >= stop_price):
            _fill_stop(m, bar.open, stop_gap_reason)
            stage2_start_m = max_session_minute + 1
            break

        # 2) Adverse open drift abort (>8bp vs anchor open) -> escalate remaining shares immediately.
        if passive_checked > 0:
            adv_bps = direction * (anchor_open - bar.open) / anchor_open * BPS_SCALE
            if adv_bps > adverse_abort_bps + 1e-12:
                escalated_reason = "ADVERSE_REVERSAL"
                stage2_start_m = m
                break

        # 3) Intrabar stop hit BEFORE passive fill.
        if (direction == 1 and bar.low <= stop_price) or (direction == -1 and bar.high >= stop_price):
            _fill_stop(m, stop_price, stop_reason)
            stage2_start_m = max_session_minute + 1
            break

        # 4) Strict trade-through of penny-quantized resting passive limit capped by participation rate.
        passive_limit = _quantize_penny(bar.open, "UP" if direction == 1 else "DOWN", tick_usd)
        traded_through = (
            (bar.high >= passive_limit + tick_usd - 1e-12)
            if direction == 1
            else (bar.low <= passive_limit - tick_usd + 1e-12)
        )
        if traded_through:
            bar_cap = math.floor(bar.volume * bar_participation_cap_rate)
            if bar_cap > 0:
                take = min(remaining, bar_cap)
                remaining -= take
                filled += take
                passive_filled += take
                notional_sum += take * passive_limit

        passive_checked += 1
        stage2_start_m = m + 1
        m += 1

    if not stop_triggered and remaining > 0 and escalated_reason == "NONE":
        escalated_reason = "TIMEOUT"

    # Phase 2: marketable multi-slice escalation capped by bar_participation_cap_rate per bar.
    if not stop_triggered and remaining > 0:
        for fm in range(stage2_start_m, max_session_minute + 1):
            if remaining <= 0:
                break
            fb = bars.get(fm)
            if fb is None or fb.volume <= 0.0:
                continue
            last_m = fm
            if (direction == 1 and fb.open <= stop_price) or (direction == -1 and fb.open >= stop_price):
                _fill_stop(fm, fb.open, stop_gap_reason)
                break
            bar_cap = math.floor(fb.volume * bar_participation_cap_rate)
            if bar_cap > 0:
                take = min(remaining, bar_cap)
                fill_px = fb.open * (1.0 - direction * slip)
                remaining -= take
                filled += take
                marketable_filled += take
                notional_sum += take * fill_px
            if remaining > 0 and (
                (direction == 1 and fb.low <= stop_price) or (direction == -1 and fb.high >= stop_price)
            ):
                _fill_stop(fm, stop_price, stop_reason)
                break

    if stop_triggered:
        return _finalize(last_m, final_stop_reason, True)
    if remaining > 0:
        return _finalize(last_m, "INCOMPLETE_EXIT", False)
    if marketable_filled == 0:
        return _finalize(last_m, f"{base_reason}_PASSIVE", False)
    if passive_filled > 0:
        return _finalize(last_m, f"{base_reason}_PASSIVE_PARTIAL", False)
    if escalated_reason == "ADVERSE_REVERSAL":
        return _finalize(last_m, f"{base_reason}_PASSIVE_ABORT", False)
    return _finalize(last_m, f"{base_reason}_PASSIVE_TIMEOUT", False)


@dataclass(frozen=True)
class CompoundReplayConfig:
    """v54 W4 defaults with modular toggles for every Wave 1 winner."""

    starting_equity_usd: float = DEFAULT_EQUITY_USD
    slippage_bps_per_side: float = 2.0
    entry_delay_bars: int = 0
    max_participation_rate: float = 0.25
    target_extension_multiplier: float = 1.5
    exit_mode: ExitMode = "v54_be20_45m"
    be_trigger_bps: float = 20.0
    be_buffer_bps: float = 5.0
    close_trail_trigger_bps: float = 50.0
    close_trail_distance_bps: float = 50.0
    max_holding_minutes: int = 45
    flatten_minute: int = 385
    # Exact v54 W4 risk/portfolio defaults (services/bayn/src/jev/v47-equity-policy.ts).
    max_concurrent_positions: int = 4
    max_gross_weight: float = 1.80
    max_net_weight: float = 1.00
    max_position_weight: float = 1.00
    max_open_risk_bps: float = 400.0
    max_same_dir_per_cluster: int = 2
    risk_budget_bps: float = 100.0
    hard_halt_drawdown_bps: float = 400.0
    post_stop_cooldown_minutes: float = 15.0
    min_plan_stop_bps: float = 15.0
    min_effective_stop_bps: float = 15.0
    short_collateral_ratio: float = DEFAULT_SHORT_COLLATERAL_RATIO
    # Wave 1 overlay toggles.
    enable_flow_exhaustion_gate: bool = False
    enable_breadth_gate: bool = False
    breadth_entry_min_bps: int = 3_000
    enable_breadth_flip_exit: bool = False
    breadth_flip_exit_bps: int = 2_500
    enable_passive_timed_exit: bool = False
    timed_exit_bonus_bps: float = 0.0
    # Funding buying-power multiplier: None enforces 1.0x funded cash with full
    # short_collateral_ratio (1.5x) short reserve (matching buying_power_multiplier=1.0,
    # passive_entry_queue.py, and live entry-capacity.ts / mutation-authority/evaluation.ts);
    # 4.0 enforces 4x Reg-T DTBP (1.0x LONG + 1.5x SHORT).
    buying_power_multiplier: float | None = None
    allow_intraday_profit_reuse: bool = True
    incomplete_exit_policy: IncompleteExitPolicy = "mark_incomplete"
    early_inflection_setup_noul_ceiling: float | None = None
    borrow_bps_per_short_entry: float = 0.0
    request_cost_usd: float = 0.0
    max_symbol_usd_override: float | None = None
    min_plan_target_bps: float = 0.0
    normalize_positive_risk_multiplier: bool = False

    def __post_init__(self) -> None:
        if not math.isfinite(self.starting_equity_usd) or self.starting_equity_usd <= 0.0:
            raise ValueError("starting_equity_usd must be finite and positive")
        if not math.isfinite(self.min_plan_target_bps) or self.min_plan_target_bps < 0.0:
            raise ValueError("min_plan_target_bps must be finite and non-negative")
        if not math.isfinite(self.slippage_bps_per_side) or self.slippage_bps_per_side < 0.0:
            raise ValueError("slippage_bps_per_side must be finite and non-negative")
        if (
            isinstance(self.entry_delay_bars, bool)
            or not isinstance(self.entry_delay_bars, int)
            or self.entry_delay_bars < 0
        ):
            raise ValueError("entry_delay_bars must be a non-negative integer")
        if (
            isinstance(self.max_holding_minutes, bool)
            or not isinstance(self.max_holding_minutes, int)
            or self.max_holding_minutes <= 0
        ):
            raise ValueError("max_holding_minutes must be a positive integer")
        if (
            isinstance(self.flatten_minute, bool)
            or not isinstance(self.flatten_minute, int)
            or self.flatten_minute <= 0
        ):
            raise ValueError("flatten_minute must be a positive integer")
        if not math.isfinite(self.post_stop_cooldown_minutes) or self.post_stop_cooldown_minutes < 0.0:
            raise ValueError("post_stop_cooldown_minutes must be finite and non-negative")
        if self.exit_mode not in ("v54_be20_45m", "unchoked_session", "close_trail_uncapped"):
            raise ValueError(f"Unsupported exit_mode: {self.exit_mode!r}")
        if self.incomplete_exit_policy not in ("raise", "mark_incomplete"):
            raise ValueError(f"Unsupported incomplete_exit_policy: {self.incomplete_exit_policy!r}")
        if not math.isfinite(self.timed_exit_bonus_bps) or self.timed_exit_bonus_bps < 0.0:
            raise ValueError("timed_exit_bonus_bps must be finite and non-negative")
        if self.buying_power_multiplier is not None and (
            not math.isfinite(self.buying_power_multiplier) or self.buying_power_multiplier <= 0.0
        ):
            raise ValueError("buying_power_multiplier must be finite and positive when set")
        if not math.isfinite(self.short_collateral_ratio) or self.short_collateral_ratio <= 1.0:
            raise ValueError("short_collateral_ratio must be finite and > 1.0")
        if not math.isfinite(self.max_participation_rate) or not (0.0 < self.max_participation_rate <= 1.0):
            raise ValueError("max_participation_rate must lie in (0, 1]")
        if self.early_inflection_setup_noul_ceiling is not None and not (
            math.isfinite(self.early_inflection_setup_noul_ceiling)
            and 0.0 < self.early_inflection_setup_noul_ceiling <= 1.0
        ):
            raise ValueError("early_inflection_setup_noul_ceiling must lie in (0, 1]")
        if (
            not math.isfinite(self.borrow_bps_per_short_entry)
            or not math.isfinite(self.request_cost_usd)
            or self.borrow_bps_per_short_entry < 0.0
            or self.request_cost_usd < 0.0
        ):
            raise ValueError("borrow and request costs must be non-negative")
        if self.max_symbol_usd_override is not None and (
            not math.isfinite(self.max_symbol_usd_override) or self.max_symbol_usd_override <= 0.0
        ):
            raise ValueError("max_symbol_usd_override must be positive when set")


@dataclass(frozen=True)
class CompoundTradeOutcome:
    entry_minute: int
    exit_minute: int
    fill_price_usd: float
    exit_price_usd: float
    effective_stop_bps: float
    exit_reason: str
    is_stop: bool
    return_bps: float
    interior_missing_bars: int = 0
    stop_gap_bps: float = 0.0
    adaptive_collar_bps: float = 0.0
    fixed_collar_breach: bool = False
    adaptive_collar_breach: bool = False


def simulate_compound_outcome(
    proposal: JevProposalRecord,
    bars: Mapping[int, MinuteBar] | None,
    cfg: CompoundReplayConfig,
    *,
    breadth_by_date_minute: Mapping[tuple[str, int], BreadthSnapshot] | None = None,
    fixed_collar_bps: float = 20.0,
    target_shares: int = 1,
    session_close_minute: int | None = None,
) -> tuple[CompoundTradeOutcome | None, str | None]:
    """Strictly causal next-bar-open fill and exit simulator for all W2 ladder rungs."""
    _validate_proposal_timing(proposal)
    scheduled_close = _resolve_session_close_minute(proposal.session_date)
    if session_close_minute is None:
        resolved_close = scheduled_close
    else:
        if isinstance(session_close_minute, bool) or not isinstance(session_close_minute, int):
            raise ValueError(f"session_close_minute must be an integer, got {session_close_minute!r}")
        if session_close_minute <= 5 or session_close_minute > scheduled_close:
            raise ValueError(
                f"session_close_minute={session_close_minute} must be in (5, {scheduled_close}] "
                f"for scheduled XNYS session {proposal.session_date!r}"
            )
        resolved_close = session_close_minute

    effective_flatten_min = min(cfg.flatten_minute, resolved_close - 5)
    effective_max_session_min = max(effective_flatten_min, resolved_close - 1)
    m_ent = proposal.entry_minute
    if m_ent >= effective_flatten_min:
        return None, "PAST_FLATTEN_CUTOFF"

    if bars is None:
        return None, "MISSING_ENTRY_BAR"
    entry_bar = bars.get(m_ent)
    if entry_bar is None:
        return None, "MISSING_ENTRY_BAR"
    if entry_bar.volume <= 0.0:
        return None, "ZERO_VOLUME_ENTRY_BAR"

    d_sign = proposal.direction
    slip = cfg.slippage_bps_per_side / BPS_SCALE
    fill_in = entry_bar.open * (1.0 + d_sign * slip)
    if fill_in <= 0.0:
        return None, "INVALID_ENTRY_PRICE"

    eff_stop_dec = (
        (_dec(fill_in) - _dec(proposal.stop_price_usd))
        if d_sign == 1
        else (_dec(proposal.stop_price_usd) - _dec(fill_in))
    )
    eff_stop_bps = float(eff_stop_dec * 10_000 / _dec(fill_in))
    if eff_stop_dec <= 0 or eff_stop_bps < cfg.min_effective_stop_bps:
        return None, "EFFECTIVE_STOP_FLOOR"

    uncapped_runner = (
        cfg.early_inflection_setup_noul_ceiling is not None
        and proposal.setup_noul < cfg.early_inflection_setup_noul_ceiling
    )
    use_target = cfg.exit_mode != "close_trail_uncapped" and not uncapped_runner
    ext_tgt: float | None = None
    if use_target:
        tgt_dist = abs(proposal.target_price_usd - proposal.entry_proxy_usd) * cfg.target_extension_multiplier
        raw_ext = proposal.entry_proxy_usd + d_sign * tgt_dist
        # Match computeExtendedTargetPriceMicros (exit-economics.ts): LONG DOWN, SHORT UP.
        quant_ext = _quantize_penny(raw_ext, "DOWN" if d_sign == 1 else "UP")
        if d_sign == 1:
            ext_tgt = quant_ext if quant_ext > proposal.target_price_usd else proposal.target_price_usd
        else:
            ext_tgt = quant_ext if (0.0 < quant_ext < proposal.target_price_usd) else proposal.target_price_usd
        if (d_sign == 1 and fill_in >= ext_tgt) or (d_sign == -1 and fill_in <= ext_tgt):
            return None, "ALREADY_PAST_TARGET"

    max_hold = cfg.max_holding_minutes if cfg.exit_mode == "v54_be20_45m" else effective_flatten_min
    end_min = min(m_ent + max_hold, effective_flatten_min)

    cur_stop = proposal.stop_price_usd
    ratcheted = False
    peak_fav = fill_in
    peak_close = fill_in
    ratcheted_reason = "TRAIL_STOP" if cfg.exit_mode == "close_trail_uncapped" else "BE_STOP"
    ratcheted_gap_reason = "TRAIL_STOP_GAP" if cfg.exit_mode == "close_trail_uncapped" else "BE_STOP_GAP"

    flip_exit_due = False
    passive_incomplete = False
    exit_price: float | None = None
    exit_minute = m_ent
    exit_reason = "TIME"
    is_stop = False
    interior_missing = 0
    stop_gap_bps = 0.0
    adaptive_collar_bps = 0.0
    fixed_collar_breach = False
    adaptive_collar_breach = False

    def _record_stop_collar(trig_m: int, raw_fill_px: float, trigger_stop_px: float) -> None:
        nonlocal stop_gap_bps, adaptive_collar_bps, fixed_collar_breach, adaptive_collar_breach
        gap = max(0.0, d_sign * (trigger_stop_px - raw_fill_px) / trigger_stop_px * BPS_SCALE)
        prior_b = bars.get(trig_m - 1)
        ad_col = compute_adaptive_stop_collar_bps(prior_b, proposal.spread_bps)
        stop_gap_bps = gap
        adaptive_collar_bps = ad_col
        fixed_collar_breach = gap > fixed_collar_bps
        adaptive_collar_breach = gap > ad_col

    def _effective_timed_slip() -> float:
        eff_bps = max(0.0, cfg.slippage_bps_per_side - cfg.timed_exit_bonus_bps)
        return eff_bps / BPS_SCALE

    for m in range(m_ent, end_min + 1):
        bar = bars.get(m)
        if bar is None or bar.volume <= 0.0:
            if m < end_min:
                interior_missing += 1
            continue

        # 1) Stop-gap at post-entry bar open takes precedence over timed & flip exits.
        if m > m_ent and ((d_sign == 1 and bar.open <= cur_stop) or (d_sign == -1 and bar.open >= cur_stop)):
            exit_price = bar.open * (1.0 - d_sign * slip)
            exit_minute = m
            exit_reason = ratcheted_gap_reason if ratcheted else "STOP_GAP"
            is_stop = True
            _record_stop_collar(m, bar.open, cur_stop)
            break

        # 2) Scheduled holding/flatten exit or breadth flip exit at bar open.
        if m > m_ent and (m == end_min or flip_exit_due):
            base_r = "REGIME_FLIP" if flip_exit_due and m < end_min else "TIME"
            if cfg.enable_passive_timed_exit:
                exit_price, exit_minute, exit_reason, is_stop = simulate_passive_first_timed_exit(
                    bars,
                    m,
                    d_sign,
                    cur_stop,
                    cfg.slippage_bps_per_side,
                    target_shares=target_shares,
                    base_reason=base_r,
                    is_ratcheted=ratcheted,
                    ratcheted_reason=ratcheted_reason,
                    ratcheted_gap_reason=ratcheted_gap_reason,
                    max_session_minute=effective_max_session_min,
                )
                if exit_reason == "INCOMPLETE_EXIT":
                    exit_price = None
                    passive_incomplete = True
                    break
                if is_stop:
                    raw_px = bars[exit_minute].open if "GAP" in exit_reason else cur_stop
                    _record_stop_collar(exit_minute, raw_px, cur_stop)
            else:
                exit_price = bar.open * (1.0 - d_sign * _effective_timed_slip())
                exit_minute = m
                exit_reason = base_r
                is_stop = False
            break

        # 3) Post-entry gap-through target (require one penny beyond the resting limit).
        tgt_tick = 0.01
        if (
            m > m_ent
            and ext_tgt is not None
            and (
                (d_sign == 1 and bar.open >= ext_tgt + tgt_tick - 1e-12)
                or (d_sign == -1 and bar.open <= ext_tgt - tgt_tick + 1e-12)
            )
        ):
            exit_price = ext_tgt * (1.0 - d_sign * slip)
            exit_minute = m
            exit_reason = "TARGET_GAP"
            break

        # 4) Intrabar stop strictly before target on ambiguous bars.
        if (d_sign == 1 and bar.low <= cur_stop) or (d_sign == -1 and bar.high >= cur_stop):
            raw_px = (
                bar.open
                if ((d_sign == 1 and bar.open <= cur_stop) or (d_sign == -1 and bar.open >= cur_stop))
                else cur_stop
            )
            exit_price = raw_px * (1.0 - d_sign * slip)
            exit_minute = m
            exit_reason = ratcheted_reason if ratcheted else "STOP"
            is_stop = True
            _record_stop_collar(m, raw_px, cur_stop)
            break

        # 5) Intrabar resting target fill (strict penny trade-through).
        if ext_tgt is not None and (
            (d_sign == 1 and bar.high >= ext_tgt + tgt_tick - 1e-12)
            or (d_sign == -1 and bar.low <= ext_tgt - tgt_tick + 1e-12)
        ):
            exit_price = ext_tgt * (1.0 - d_sign * slip)
            exit_minute = m
            exit_reason = "TARGET"
            break

        # 5b) Match exit-economics.ts:423-425 completed-bar holding deadline (non-passive exits).
        if not cfg.enable_passive_timed_exit and m + 1 >= end_min:
            exit_price = bar.close * (1.0 - d_sign * _effective_timed_slip())
            exit_minute = m
            exit_reason = "TIME"
            is_stop = False
            break

        # 6) Causal end-of-bar ratchet update (protects m+1 onward only).
        bar_fav = bar.high if d_sign == 1 else bar.low
        if (d_sign == 1 and bar_fav > peak_fav) or (d_sign == -1 and bar_fav < peak_fav):
            peak_fav = bar_fav
        if cfg.exit_mode == "v54_be20_45m" and not ratcheted:
            fav_bps = d_sign * (peak_fav - fill_in) / fill_in * BPS_SCALE
            if fav_bps >= cfg.be_trigger_bps:
                be_stop = _quantize_penny(
                    fill_in * (1.0 + d_sign * cfg.be_buffer_bps / BPS_SCALE),
                    "UP" if d_sign == 1 else "DOWN",
                )
                cand = max(cur_stop, be_stop) if d_sign == 1 else min(cur_stop, be_stop)
                if d_sign * (cand - cur_stop) > 0.0 and d_sign * (bar.close - cand) > 0.0:
                    cur_stop = cand
                    ratcheted = True
        elif cfg.exit_mode == "close_trail_uncapped":
            if (d_sign == 1 and bar.close > peak_close) or (d_sign == -1 and bar.close < peak_close):
                peak_close = bar.close
            mfe_close_bps = d_sign * (peak_close - fill_in) / fill_in * BPS_SCALE
            if mfe_close_bps >= cfg.close_trail_trigger_bps:
                raw_cand = peak_close * (1.0 - d_sign * cfg.close_trail_distance_bps / BPS_SCALE)
                if raw_cand > 0.0:
                    cand = _quantize_penny(raw_cand, "DOWN" if d_sign == 1 else "UP")
                    if cand > 0.0 and d_sign * (cand - cur_stop) > 0.0 and d_sign * (bar.close - cand) > 0.0:
                        cur_stop = cand
                        ratcheted = True

        # 7) Causal breadth flip exit check strictly after bar m completes (executes at m+1 open).
        if cfg.enable_breadth_flip_exit and breadth_by_date_minute is not None:
            snap = breadth_by_date_minute.get((proposal.session_date, m))
            if snap is not None and snap.sufficient:
                aligned = snap.aligned_bps(d_sign)
                if aligned is not None and aligned < cfg.breadth_flip_exit_bps:
                    flip_exit_due = True

    if exit_price is None and not passive_incomplete:
        # Never backdate: scan forward up to the actual session close minute.
        for fm in range(end_min + 1, effective_max_session_min + 1):
            bar = bars.get(fm)
            if bar is not None and bar.volume > 0.0:
                if (d_sign == 1 and bar.open <= cur_stop) or (d_sign == -1 and bar.open >= cur_stop):
                    exit_price = bar.open * (1.0 - d_sign * slip)
                    exit_minute = fm
                    exit_reason = ratcheted_gap_reason if ratcheted else "STOP_GAP"
                    is_stop = True
                    _record_stop_collar(fm, bar.open, cur_stop)
                elif cfg.enable_passive_timed_exit:
                    exit_price, exit_minute, exit_reason, is_stop = simulate_passive_first_timed_exit(
                        bars,
                        fm,
                        d_sign,
                        cur_stop,
                        cfg.slippage_bps_per_side,
                        target_shares=target_shares,
                        base_reason="TIME_DELAYED",
                        is_ratcheted=ratcheted,
                        ratcheted_reason=ratcheted_reason,
                        ratcheted_gap_reason=ratcheted_gap_reason,
                        max_session_minute=effective_max_session_min,
                    )
                    if exit_reason == "INCOMPLETE_EXIT":
                        exit_price = None
                        passive_incomplete = True
                    elif is_stop:
                        raw_px = bars[exit_minute].open if "GAP" in exit_reason else cur_stop
                        _record_stop_collar(exit_minute, raw_px, cur_stop)
                else:
                    exit_price = bar.open * (1.0 - d_sign * _effective_timed_slip())
                    exit_minute = fm
                    exit_reason = "TIME_DELAYED"
                    is_stop = False
                break

    if exit_price is None:
        return (
            CompoundTradeOutcome(
                entry_minute=m_ent,
                exit_minute=m_ent,
                fill_price_usd=fill_in,
                exit_price_usd=fill_in,
                effective_stop_bps=eff_stop_bps,
                exit_reason="INCOMPLETE_EXIT",
                is_stop=False,
                return_bps=0.0,
                interior_missing_bars=interior_missing,
            ),
            "INCOMPLETE_EXIT",
        )

    return_bps = d_sign * (exit_price - fill_in) / fill_in * BPS_SCALE
    return (
        CompoundTradeOutcome(
            entry_minute=m_ent,
            exit_minute=exit_minute,
            fill_price_usd=fill_in,
            exit_price_usd=exit_price,
            effective_stop_bps=eff_stop_bps,
            exit_reason=exit_reason,
            is_stop=is_stop,
            return_bps=return_bps,
            interior_missing_bars=interior_missing,
            stop_gap_bps=stop_gap_bps,
            adaptive_collar_bps=adaptive_collar_bps,
            fixed_collar_breach=fixed_collar_breach,
            adaptive_collar_breach=adaptive_collar_breach,
        ),
        None,
    )


@dataclass(frozen=True)
class CompoundReplayResult:
    replay: ReplayResult
    peak_gross_usd: float
    peak_gross_weight: float
    peak_bp_used_usd: float
    peak_bp_utilization_pct: float
    peak_short_collateral_usd: float
    timed_exit_count: int
    passive_filled_timed_exits: int
    stop_exit_count: int
    fixed_collar_breaches: int
    adaptive_collar_breaches: int


@dataclass(frozen=True)
class _OpenPos:
    symbol: str
    direction: int
    cluster: str
    notional_usd: float
    risk_usd: float
    release_minute: float
    trade: SimulatedTrade | None


@dataclass(frozen=True)
class _PendingEnt:
    proposal: JevProposalRecord
    decision_minute: float
    entry_minute: int
    symbol: str
    direction: int
    cluster: str
    planned_shares: int
    notional_usd: float
    risk_usd: float
    trade_risk_budget: float
    trade_notional_cap: float
    prior_bar_volume: float
    multiplier: float


def _compute_compound_headroom(
    direction: int,
    open_positions: Sequence[_OpenPos],
    pending_entries: Sequence[_PendingEnt],
    eq: float,
    day_peak: float,
    cfg: CompoundReplayConfig,
    *,
    risk_multiplier: float = 1.0,
    realized_losses: float = 0.0,
) -> tuple[float, float, float, float]:
    spendable_eq = eq if cfg.allow_intraday_profit_reuse else max(0.0, cfg.starting_equity_usd + realized_losses)
    held_gross = sum(p.notional_usd for p in open_positions) + sum(pe.notional_usd for pe in pending_entries)
    open_net = sum(p.direction * p.notional_usd for p in open_positions)
    same_dir_pending = sum(pe.notional_usd for pe in pending_entries if pe.direction == direction)
    held_risk = sum(p.risk_usd for p in open_positions) + sum(pe.risk_usd for pe in pending_entries)

    open_short_collat = sum(cfg.short_collateral_ratio * p.notional_usd for p in open_positions if p.direction == -1)
    pending_short_collat = sum(
        cfg.short_collateral_ratio * pe.notional_usd for pe in pending_entries if pe.direction == -1
    )
    total_short_collat = open_short_collat + pending_short_collat

    # Unified funding accounting: buying_power_multiplier=None enforces 1.0x funded cash
    # with full short_collateral_ratio (1.5x) short reserve (matching passive_entry_queue.py
    # and live entry-capacity.ts / mutation-authority/evaluation.ts).
    eff_bp_mult = cfg.buying_power_multiplier if cfg.buying_power_multiplier is not None else 1.0
    open_long = sum(p.notional_usd for p in open_positions if p.direction == 1)
    pending_long = sum(pe.notional_usd for pe in pending_entries if pe.direction == 1)
    bp_used = open_long + pending_long + total_short_collat
    avail_bp = max(0.0, spendable_eq * eff_bp_mult - bp_used)
    funding_notional = avail_bp if direction == 1 else (avail_bp / cfg.short_collateral_ratio)

    rem_gross = max(0.0, spendable_eq * cfg.max_gross_weight - held_gross)
    rem_net = (
        max(0.0, spendable_eq * cfg.max_net_weight - open_net - same_dir_pending)
        if direction == 1
        else max(0.0, spendable_eq * cfg.max_net_weight + open_net - same_dir_pending)
    )
    rem_risk = max(0.0, spendable_eq * (cfg.max_open_risk_bps / BPS_SCALE) - held_risk)

    dd_bps = (day_peak - eq) / day_peak * BPS_SCALE if day_peak > 0.0 else 0.0
    throttle = max(0.0, 1.0 - dd_bps / cfg.hard_halt_drawdown_bps)
    trade_risk_budget = min(spendable_eq * (cfg.risk_budget_bps / BPS_SCALE) * throttle * risk_multiplier, rem_risk)
    max_sym_usd = (
        cfg.max_symbol_usd_override
        if cfg.max_symbol_usd_override is not None
        else spendable_eq * cfg.max_position_weight
    )
    notional_cap = min(max_sym_usd, rem_gross, rem_net, funding_notional)
    return trade_risk_budget, notional_cap, bp_used, total_short_collat


def _settle_open(
    cur_t: float,
    open_positions: list[_OpenPos],
    eq: float,
    day_peak: float,
    halted: bool,
    day_pnl: float,
    last_stop_complete_min: dict[tuple[str, int], float],
    hard_halt_drawdown_bps: float,
    *,
    realized_losses: float = 0.0,
) -> tuple[list[_OpenPos], float, float, bool, float, float]:
    closing = [p for p in open_positions if p.release_minute <= cur_t]
    remaining = [p for p in open_positions if p.release_minute > cur_t]
    for pos in sorted(closing, key=lambda x: x.release_minute):
        trade = pos.trade
        if trade is None:
            continue
        if trade.net_pnl_usd < 0.0:
            realized_losses += trade.net_pnl_usd
        eq += trade.net_pnl_usd
        day_pnl += trade.net_pnl_usd
        if eq > day_peak:
            day_peak = eq
        if day_peak > 0.0 and (day_peak - eq) / day_peak * BPS_SCALE >= hard_halt_drawdown_bps:
            halted = True
        if trade.is_stop:
            last_stop_complete_min[(trade.symbol, trade.direction)] = pos.release_minute
    return remaining, eq, day_peak, halted, day_pnl, realized_losses


_OutcomeCache = dict[
    tuple[JevProposalRecord, int, CompoundReplayConfig, int, int], tuple[CompoundTradeOutcome | None, str | None]
]


def replay_compound_portfolio(
    proposals_by_date: Mapping[str, Sequence[JevProposalRecord]],
    eval_dates: Sequence[str],
    rth_bars: Mapping[tuple[str, str], Mapping[int, MinuteBar]],
    multiplier_fn: Callable[[str, JevProposalRecord], float],
    cfg: CompoundReplayConfig,
    *,
    flow_exhaustion_admitted: Mapping[tuple[str, str], bool] | None = None,
    breadth_by_date_minute: Mapping[tuple[str, int], BreadthSnapshot] | None = None,
    entry_gate_fn: Callable[[str, JevProposalRecord], bool] | None = None,
    short_liquidity_gate_fn: Callable[[str, JevProposalRecord, int, float], bool] | None = None,
    exclude_symbol: str | None = None,
    only_direction: int | None = None,
    session_close_minutes_by_date: Mapping[str, int] | None = None,
    outcome_cache: _OutcomeCache | None = None,
    request_counts_by_date: Mapping[str, int | None] | None = None,
) -> CompoundReplayResult:
    """Replay on a fixed tape. Entry gates see the proposal before ranking.
    The short liquidity gate sees the funded whole-share order before submission.
    Cache reuse requires the same market data and breadth snapshots.
    When ``cfg.request_cost_usd > 0.0``, every date in ``eval_dates`` must have an
    explicit non-negative int in ``request_counts_by_date`` (unknown/absent raises).
    """
    seen_dates: set[str] = set()
    prev_date: str | None = None
    for d in eval_dates:
        if d in seen_dates:
            raise ValueError(f"eval_dates contains duplicate session date {d!r}")
        if prev_date is not None and d < prev_date:
            raise ValueError(f"eval_dates must be in chronological order ({prev_date!r} precedes {d!r})")
        seen_dates.add(d)
        prev_date = d
    resolved_close_minutes = validate_session_close_minutes(eval_dates, session_close_minutes_by_date)
    resolved_request_counts = _resolve_request_counts_by_date(eval_dates, request_counts_by_date, cfg.request_cost_usd)
    daily_pnl: dict[str, float] = {}
    day_trade_counts: dict[str, int] = dict.fromkeys(eval_dates, 0)
    all_trades: list[SimulatedTrade] = []
    incomplete_exits: list[IncompleteExit] = []
    skip_counts: Counter[str] = Counter()

    peak_gross_usd = 0.0
    peak_gross_weight = 0.0
    peak_bp_used_usd = 0.0
    peak_short_collat_usd = 0.0
    timed_exit_count = 0
    passive_filled_timed_exits = 0
    stop_exit_count = 0
    fixed_collar_breaches = 0
    adaptive_collar_breaches = 0

    def _track_utilization(open_pos: Sequence[_OpenPos], eq: float) -> None:
        nonlocal peak_gross_usd, peak_gross_weight, peak_bp_used_usd, peak_short_collat_usd
        gross = sum(p.notional_usd for p in open_pos)
        long_not = sum(p.notional_usd for p in open_pos if p.direction == 1)
        short_collat = sum(cfg.short_collateral_ratio * p.notional_usd for p in open_pos if p.direction == -1)
        bp_used = long_not + short_collat
        if gross > peak_gross_usd:
            peak_gross_usd = gross
        if eq > 0.0 and gross / eq > peak_gross_weight:
            peak_gross_weight = gross / eq
        if bp_used > peak_bp_used_usd:
            peak_bp_used_usd = bp_used
        if short_collat > peak_short_collat_usd:
            peak_short_collat_usd = short_collat

    for session_date in eval_dates:
        eq = cfg.starting_equity_usd
        day_peak = cfg.starting_equity_usd
        realized_losses = 0.0
        halted = False
        day_net = 0.0
        open_positions: list[_OpenPos] = []
        pending_entries: list[_PendingEnt] = []
        last_stop_complete_min: dict[tuple[str, int], float] = {}

        by_t: dict[float, list[JevProposalRecord]] = defaultdict(list)
        for p in proposals_by_date.get(session_date, ()):
            _validate_proposal_timing(p, expected_session_date=session_date)
            if exclude_symbol is not None and p.symbol == exclude_symbol:
                continue
            if only_direction is not None and p.direction != only_direction:
                continue
            by_t[p.decision_minute].append(p)

        decision_times = sorted(by_t.keys())
        t_idx = 0

        def _execute_due_pending(
            up_to_t: float,
            _sd: str = session_date,
            _last_stop: dict[tuple[str, int], float] = last_stop_complete_min,
        ) -> None:
            nonlocal open_positions, pending_entries, eq, day_peak, realized_losses, halted, day_net
            nonlocal timed_exit_count, passive_filled_timed_exits, stop_exit_count
            nonlocal fixed_collar_breaches, adaptive_collar_breaches
            while True:
                due = [pe for pe in pending_entries if pe.entry_minute <= up_to_t]
                if not due:
                    break
                next_exec_t = min(pe.entry_minute for pe in due)
                open_positions, eq, day_peak, halted, day_net, realized_losses = _settle_open(
                    float(next_exec_t),
                    open_positions,
                    eq,
                    day_peak,
                    halted,
                    day_net,
                    _last_stop,
                    cfg.hard_halt_drawdown_bps,
                    realized_losses=realized_losses,
                )
                batch = [pe for pe in pending_entries if pe.entry_minute == next_exec_t]
                pending_entries = [pe for pe in pending_entries if pe.entry_minute != next_exec_t]
                for pe in batch:
                    if halted:
                        skip_counts["HALTED_BEFORE_EXEC"] += 1
                        continue
                    live_risk_budget, live_notional_cap, _bp_used, _sc = _compute_compound_headroom(
                        pe.direction,
                        open_positions,
                        (),
                        eq,
                        day_peak,
                        cfg,
                        risk_multiplier=pe.multiplier,
                        realized_losses=realized_losses,
                    )
                    eff_risk_budget = min(pe.trade_risk_budget, pe.risk_usd, live_risk_budget)
                    eff_notional_cap = min(pe.trade_notional_cap, pe.notional_usd, live_notional_cap)
                    if eff_risk_budget <= 0.0 or eff_notional_cap <= 0.0:
                        skip_counts["EXEC_NO_CAPACITY"] += 1
                        continue
                    bars = rth_bars.get((pe.symbol, _sd))
                    entry_bar = bars.get(pe.entry_minute) if bars is not None else None
                    # The full entry bar is not known at its open. Only completed bars can cap size.
                    exec_prior_vol = pe.prior_bar_volume
                    if cfg.entry_delay_bars > 0:
                        prev_bar = bars.get(pe.entry_minute - 1) if bars is not None else None
                        if prev_bar is None or prev_bar.volume <= 0.0:
                            skip_counts["ZERO_PRIOR_BAR_VOLUME"] += 1
                            continue
                        exec_prior_vol = min(exec_prior_vol, prev_bar.volume)
                    max_part_shares = math.floor(exec_prior_vol * cfg.max_participation_rate)
                    if entry_bar is not None and entry_bar.open > 0.0 and entry_bar.volume > 0.0:
                        est_fill_in = entry_bar.open * (1.0 + pe.direction * cfg.slippage_bps_per_side / BPS_SCALE)
                        plan_stop_dec_pre = abs(_dec(pe.proposal.entry_proxy_usd) - _dec(pe.proposal.stop_price_usd))
                        eff_stop_dec_pre = abs(_dec(est_fill_in) - _dec(pe.proposal.stop_price_usd))
                        sizing_stop_dec_pre = max(plan_stop_dec_pre, eff_stop_dec_pre)
                        exit_shares = min(
                            pe.planned_shares,
                            _floor_div_shares(eff_risk_budget, sizing_stop_dec_pre),
                            _floor_div_shares(eff_notional_cap, est_fill_in),
                            max_part_shares,
                        )
                    else:
                        exit_shares = pe.planned_shares

                    if cfg.enable_passive_timed_exit and exit_shares < 1:
                        skip_counts["EXEC_NO_CAPACITY"] += 1
                        continue

                    close_minute = resolved_close_minutes[_sd]
                    cache_key = (
                        pe.proposal,
                        pe.entry_minute,
                        cfg,
                        close_minute,
                        exit_shares if cfg.enable_passive_timed_exit else 0,
                    )
                    if outcome_cache is not None and cache_key in outcome_cache:
                        outcome, skip_reason = outcome_cache[cache_key]
                    else:
                        exec_proposal = (
                            pe.proposal
                            if pe.proposal.entry_minute == pe.entry_minute
                            else replace(pe.proposal, entry_minute=pe.entry_minute)
                        )
                        outcome, skip_reason = simulate_compound_outcome(
                            exec_proposal,
                            bars,
                            cfg,
                            breadth_by_date_minute=breadth_by_date_minute,
                            target_shares=max(1, exit_shares),
                            session_close_minute=close_minute,
                        )
                        if outcome_cache is not None:
                            outcome_cache[cache_key] = (outcome, skip_reason)
                    if outcome is None:
                        skip_counts[skip_reason or "EXEC_SKIPPED"] += 1
                        continue

                    plan_stop_dec = abs(_dec(pe.proposal.entry_proxy_usd) - _dec(pe.proposal.stop_price_usd))
                    eff_stop_dec = abs(_dec(outcome.fill_price_usd) - _dec(pe.proposal.stop_price_usd))
                    sizing_stop_dec = max(plan_stop_dec, eff_stop_dec)
                    shares = min(
                        pe.planned_shares,
                        _floor_div_shares(eff_risk_budget, sizing_stop_dec),
                        _floor_div_shares(eff_notional_cap, outcome.fill_price_usd),
                        max_part_shares,
                    )
                    if shares < 1:
                        skip_counts["EXEC_NO_CAPACITY"] += 1
                        continue

                    notional_in = shares * outcome.fill_price_usd
                    sizing_risk_usd = shares * float(sizing_stop_dec)
                    if skip_reason == "INCOMPLETE_EXIT":
                        skip_counts["INCOMPLETE_EXIT"] += 1
                        if cfg.incomplete_exit_policy == "raise":
                            raise ValueError(f"Incomplete exit for {pe.symbol} on {_sd} entry_m={pe.entry_minute}")
                        incomplete_exits.append(
                            IncompleteExit(
                                session_date=_sd,
                                decision_minute=pe.decision_minute,
                                entry_minute=outcome.entry_minute,
                                symbol=pe.symbol,
                                direction=pe.direction,
                                shares=shares,
                                fill_price_usd=outcome.fill_price_usd,
                                notional_usd=notional_in,
                            )
                        )
                        open_positions.append(
                            _OpenPos(
                                symbol=pe.symbol,
                                direction=pe.direction,
                                cluster=pe.cluster,
                                notional_usd=notional_in,
                                risk_usd=sizing_risk_usd,
                                release_minute=math.inf,
                                trade=None,
                            )
                        )
                        _track_utilization(open_positions, eq)
                        continue

                    notional_out = shares * outcome.exit_price_usd
                    gross_pnl = pe.direction * (outcome.exit_price_usd - outcome.fill_price_usd) * shares
                    fees = calculate_effective_regulatory_fees(
                        shares,
                        notional_in,
                        notional_out,
                        pe.direction,
                        _sd,
                    )
                    borrow = (
                        notional_in * (cfg.borrow_bps_per_short_entry / BPS_SCALE)
                        if (pe.direction == -1 and cfg.borrow_bps_per_short_entry > 0.0)
                        else 0.0
                    )
                    net_pnl = gross_pnl - fees - borrow

                    if outcome.exit_reason in TIMED_EXIT_REASONS:
                        timed_exit_count += 1
                    if outcome.exit_reason in PASSIVE_FILLED_EXIT_REASONS:
                        passive_filled_timed_exits += 1
                    if outcome.is_stop:
                        stop_exit_count += 1
                        if outcome.fixed_collar_breach:
                            fixed_collar_breaches += 1
                        if outcome.adaptive_collar_breach:
                            adaptive_collar_breaches += 1

                    trade = SimulatedTrade(
                        session_date=_sd,
                        decision_minute=pe.decision_minute,
                        entry_minute=outcome.entry_minute,
                        exit_minute=outcome.exit_minute,
                        symbol=pe.symbol,
                        direction=pe.direction,
                        cluster=pe.cluster,
                        setup=pe.proposal.setup,
                        shares=shares,
                        fill_price_usd=outcome.fill_price_usd,
                        exit_price_usd=outcome.exit_price_usd,
                        notional_usd=notional_in,
                        risk_usd=sizing_risk_usd,
                        gross_pnl_usd=gross_pnl,
                        fees_usd=fees,
                        net_pnl_usd=net_pnl,
                        multiplier=pe.multiplier,
                        exit_reason=outcome.exit_reason,
                        is_stop=outcome.is_stop,
                        interior_missing_bars=outcome.interior_missing_bars,
                    )
                    open_positions.append(
                        _OpenPos(
                            symbol=pe.symbol,
                            direction=pe.direction,
                            cluster=pe.cluster,
                            notional_usd=notional_in,
                            risk_usd=sizing_risk_usd,
                            release_minute=float(outcome.exit_minute + 1),
                            trade=trade,
                        )
                    )
                    _track_utilization(open_positions, eq)
                    all_trades.append(trade)
                    day_trade_counts[_sd] += 1

        while t_idx < len(decision_times):
            cur_t = decision_times[t_idx]
            t_idx += 1
            _execute_due_pending(cur_t)
            open_positions, eq, day_peak, halted, day_net, realized_losses = _settle_open(
                cur_t,
                open_positions,
                eq,
                day_peak,
                halted,
                day_net,
                last_stop_complete_min,
                cfg.hard_halt_drawdown_bps,
                realized_losses=realized_losses,
            )
            if halted:
                skip_counts["DAY_HALTED"] += 1
                continue
            if len(open_positions) + len(pending_entries) >= cfg.max_concurrent_positions:
                skip_counts["MAX_CONCURRENT_POSITIONS"] += 1
                continue

            last_completed_m = math.floor(cur_t) - 1
            ranked: list[tuple[tuple[float, float, float, float, str, str], float, JevProposalRecord]] = []
            for p in by_t[cur_t]:
                if p.stop_bps < cfg.min_plan_stop_bps:
                    skip_counts["PLAN_STOP_FLOOR"] += 1
                    continue
                if cfg.min_plan_target_bps > 0.0 and (
                    not math.isfinite(p.target_bps) or p.target_bps < cfg.min_plan_target_bps - 1e-12
                ):
                    skip_counts["PLAN_TARGET_FLOOR"] += 1
                    continue
                if any(pos.symbol == p.symbol for pos in open_positions) or any(
                    pe.symbol == p.symbol for pe in pending_entries
                ):
                    skip_counts["SYMBOL_ALREADY_HELD"] += 1
                    continue
                cluster_dir_count = sum(
                    1 for pos in open_positions if pos.cluster == p.cluster and pos.direction == p.direction
                ) + sum(1 for pe in pending_entries if pe.cluster == p.cluster and pe.direction == p.direction)
                if cluster_dir_count >= cfg.max_same_dir_per_cluster:
                    skip_counts["CLUSTER_DIRECTION_CAP"] += 1
                    continue
                last_stop = last_stop_complete_min.get((p.symbol, p.direction))
                if last_stop is not None and cur_t - last_stop < cfg.post_stop_cooldown_minutes:
                    skip_counts["POST_STOP_COOLDOWN"] += 1
                    continue
                delayed_entry_m = math.floor(p.decision_minute) + 1 + cfg.entry_delay_bars
                sess_close_m = resolved_close_minutes[session_date]
                if delayed_entry_m >= min(cfg.flatten_minute, sess_close_m - 5):
                    skip_counts["PAST_FLATTEN_CUTOFF"] += 1
                    continue
                if (
                    cfg.enable_flow_exhaustion_gate
                    and flow_exhaustion_admitted is not None
                    and not flow_exhaustion_admitted.get((session_date, p.proposal_id), False)
                ):
                    skip_counts["FLOW_EXHAUSTION_VETO"] += 1
                    continue
                if cfg.enable_breadth_gate and breadth_by_date_minute is not None:
                    snap = breadth_by_date_minute.get((session_date, last_completed_m))
                    if snap is None or not snap.sufficient:
                        skip_counts["BREADTH_INSUFFICIENT"] += 1
                        continue
                    aligned = snap.aligned_bps(p.direction)
                    if aligned is None or aligned < cfg.breadth_entry_min_bps:
                        skip_counts["BREADTH_ADVERSE"] += 1
                        continue
                mult = multiplier_fn(session_date, p)
                if not math.isfinite(mult) or mult <= 0.0:
                    skip_counts["META_VETO"] += 1
                    continue
                eff_mult = 1.0 if cfg.normalize_positive_risk_multiplier else mult
                if entry_gate_fn is not None and not entry_gate_fn(session_date, p):
                    skip_counts["TRADE_ANCHORED_ENTRY_V2"] += 1
                    continue
                if p.composite_rank is not None:
                    rr_term = min(2.0, p.modeled_rr if p.modeled_rr is not None else p.raw_rr)
                    base_score = p.composite_rank * rr_term
                else:
                    base_score = p.p_min2 * min(2.0, p.raw_rr)
                score = eff_mult * base_score
                # Match Jev's composite tie-break before support. Historical proposals
                # only have stop distance as a proxy for modeled dollar loss.
                key = (
                    -score,
                    -(p.composite_rank or 0.0),
                    -p.p_min2,
                    p.stop_bps,
                    p.symbol,
                    p.proposal_id,
                    _proposal_sort_key(p),
                )
                ranked.append((key, eff_mult, p))

            ranked.sort(key=lambda item: item[0])
            for _, mult, p in ranked:
                if len(open_positions) + len(pending_entries) >= cfg.max_concurrent_positions:
                    break
                if any(pos.symbol == p.symbol for pos in open_positions) or any(
                    pe.symbol == p.symbol for pe in pending_entries
                ):
                    continue
                cluster_dir_count = sum(
                    1 for pos in open_positions if pos.cluster == p.cluster and pos.direction == p.direction
                ) + sum(1 for pe in pending_entries if pe.cluster == p.cluster and pe.direction == p.direction)
                if cluster_dir_count >= cfg.max_same_dir_per_cluster:
                    continue

                trade_risk_budget, notional_cap, _bp_used, _sc = _compute_compound_headroom(
                    p.direction,
                    open_positions,
                    pending_entries,
                    eq,
                    day_peak,
                    cfg,
                    risk_multiplier=mult,
                    realized_losses=realized_losses,
                )
                if trade_risk_budget <= 0.0 or notional_cap <= 0.0:
                    skip_counts["NO_HEADROOM"] += 1
                    continue

                plan_stop_dec = abs(_dec(p.entry_proxy_usd) - _dec(p.stop_price_usd))
                if plan_stop_dec <= 0:
                    continue
                max_part_shares = math.floor(p.prior_bar_volume * cfg.max_participation_rate)
                planned_shares = min(
                    _floor_div_shares(trade_risk_budget, plan_stop_dec),
                    _floor_div_shares(notional_cap, p.entry_proxy_usd),
                    max_part_shares,
                )
                if planned_shares < 1:
                    skip_counts["PLANNED_SHARES_ZERO"] += 1
                    continue

                # Exact sizing-boundary short liquidity gate (uses replay's actual planned_shares).
                if (
                    p.direction == -1
                    and short_liquidity_gate_fn is not None
                    and not short_liquidity_gate_fn(session_date, p, planned_shares, planned_shares * p.entry_proxy_usd)
                ):
                    skip_counts["SHORT_LIQUIDITY_GATE"] += 1
                    continue

                delayed_entry_m = math.floor(p.decision_minute) + 1 + cfg.entry_delay_bars
                pending_entries.append(
                    _PendingEnt(
                        proposal=p,
                        decision_minute=cur_t,
                        entry_minute=delayed_entry_m,
                        symbol=p.symbol,
                        direction=p.direction,
                        cluster=p.cluster,
                        planned_shares=planned_shares,
                        notional_usd=planned_shares * p.entry_proxy_usd,
                        risk_usd=planned_shares * float(plan_stop_dec),
                        trade_risk_budget=trade_risk_budget,
                        trade_notional_cap=notional_cap,
                        prior_bar_volume=p.prior_bar_volume,
                        multiplier=mult,
                    )
                )

        _execute_due_pending(math.inf)
        open_positions, eq, day_peak, halted, day_net, realized_losses = _settle_open(
            math.inf,
            open_positions,
            eq,
            day_peak,
            halted,
            day_net,
            last_stop_complete_min,
            cfg.hard_halt_drawdown_bps,
            realized_losses=realized_losses,
        )
        for pos in open_positions:
            if pos.trade is not None:
                incomplete_exits.append(
                    IncompleteExit(
                        session_date=session_date,
                        decision_minute=pos.trade.decision_minute,
                        entry_minute=pos.trade.entry_minute,
                        symbol=pos.symbol,
                        direction=pos.direction,
                        shares=pos.trade.shares,
                        fill_price_usd=pos.trade.fill_price_usd,
                        notional_usd=pos.trade.notional_usd,
                    )
                )
        req_cost = (
            resolved_request_counts[session_date] * cfg.request_cost_usd if resolved_request_counts is not None else 0.0
        )
        daily_pnl[session_date] = day_net - req_cost

    vals = np.array([daily_pnl[d] for d in eval_dates], dtype=float)
    equity_curve = np.insert(np.cumsum(vals), 0, 0.0)
    max_dd = float(np.max(np.maximum.accumulate(equity_curve) - equity_curve)) if len(equity_curve) else 0.0
    std = float(np.std(vals, ddof=1)) if len(vals) > 1 else 0.0
    sharpe = float(np.mean(vals) / std * math.sqrt(252.0)) if std > 0.0 else 0.0
    total_pnl = float(np.sum(vals))
    mean_daily = float(np.mean(vals)) if len(vals) else 0.0
    best_day = float(np.max(vals)) if len(vals) else 0.0
    worst_day = float(np.min(vals)) if len(vals) else 0.0
    ex_best_total = total_pnl - best_day
    ex_best_mean = ex_best_total / (len(vals) - 1) if len(vals) > 1 else 0.0
    win_rate = float(np.mean([t.net_pnl_usd > 0.0 for t in all_trades])) if all_trades else 0.0

    eff_bp_mult = cfg.buying_power_multiplier if cfg.buying_power_multiplier is not None else 1.0
    bp_cap = cfg.starting_equity_usd * eff_bp_mult
    peak_bp_util = (peak_bp_used_usd / bp_cap * 100.0) if bp_cap > 0.0 else 0.0

    replay = ReplayResult(
        complete=len(incomplete_exits) == 0,
        total_pnl_usd=total_pnl,
        mean_daily_pnl_usd=mean_daily,
        sharpe=sharpe,
        max_drawdown_usd=max_dd,
        trade_count=len(all_trades),
        win_rate=win_rate,
        positive_days=int(np.sum(vals > 0.0)),
        negative_days=int(np.sum(vals < 0.0)),
        idle_days=sum(1 for d in eval_dates if day_trade_counts[d] == 0),
        worst_day_pnl_usd=worst_day,
        best_day_pnl_usd=best_day,
        ex_best_day_total_usd=ex_best_total,
        ex_best_day_mean_usd=ex_best_mean,
        daily_pnl=daily_pnl,
        trades=tuple(all_trades),
        incomplete_exits=tuple(incomplete_exits),
        skip_counts=dict(skip_counts),
    )
    return CompoundReplayResult(
        replay=replay,
        peak_gross_usd=peak_gross_usd,
        peak_gross_weight=peak_gross_weight,
        peak_bp_used_usd=peak_bp_used_usd,
        peak_bp_utilization_pct=peak_bp_util,
        peak_short_collateral_usd=peak_short_collat_usd,
        timed_exit_count=timed_exit_count,
        passive_filled_timed_exits=passive_filled_timed_exits,
        stop_exit_count=stop_exit_count,
        fixed_collar_breaches=fixed_collar_breaches,
        adaptive_collar_breaches=adaptive_collar_breaches,
    )


def _unit_multiplier(_session_date: str, _proposal: JevProposalRecord) -> float:
    return 1.0


def _make_model_multiplier(
    models_by_date: Mapping[str, FittedMetaLabelModel],
) -> Callable[[str, JevProposalRecord], float]:
    def _fn(session_date: str, proposal: JevProposalRecord) -> float:
        model = models_by_date.get(session_date)
        if model is None:
            return 0.0
        return model.score_multiplier(proposal).multiplier

    return _fn


def _regime_split(daily_pnl: Mapping[str, float]) -> dict[str, dict[str, float | int]]:
    chop = [v for k, v in daily_pnl.items() if k < CHOP_BULL_SPLIT_DATE]
    bull = [v for k, v in daily_pnl.items() if k >= CHOP_BULL_SPLIT_DATE]
    return {
        "chop": {
            "days": len(chop),
            "totalUsd": round(float(np.sum(chop)), 2) if chop else 0.0,
            "meanDailyUsd": round(float(np.mean(chop)), 2) if chop else 0.0,
        },
        "bull": {
            "days": len(bull),
            "totalUsd": round(float(np.sum(bull)), 2) if bull else 0.0,
            "meanDailyUsd": round(float(np.mean(bull)), 2) if bull else 0.0,
        },
    }


def _daily_list(daily_pnl: Mapping[str, float], eval_dates: Sequence[str]) -> list[float]:
    return [daily_pnl[d] for d in eval_dates]


def _summarize_compound_result(cres: CompoundReplayResult) -> dict[str, Any]:
    r = cres.replay
    return {
        "complete": r.complete,
        "totalUsd": round(r.total_pnl_usd, 2),
        "meanDailyUsd": round(r.mean_daily_pnl_usd, 2),
        "sharpe": round(r.sharpe, 2),
        "maxDrawdownUsd": round(r.max_drawdown_usd, 2),
        "trades": r.trade_count,
        "winRate": round(r.win_rate, 4),
        "positiveDays": r.positive_days,
        "negativeDays": r.negative_days,
        "idleDays": r.idle_days,
        "worstDayUsd": round(r.worst_day_pnl_usd, 2),
        "bestDayUsd": round(r.best_day_pnl_usd, 2),
        "exBestDayTotalUsd": round(r.ex_best_day_total_usd, 2),
        "exBestDayMeanUsd": round(r.ex_best_day_mean_usd, 2),
        "peakGrossUsd": round(cres.peak_gross_usd, 2),
        "peakGrossWeight": round(cres.peak_gross_weight, 3),
        "peakBpUsedUsd": round(cres.peak_bp_used_usd, 2),
        "peakBpUtilizationPct": round(cres.peak_bp_utilization_pct, 2),
        "peakShortCollateralUsd": round(cres.peak_short_collateral_usd, 2),
        "timedExits": cres.timed_exit_count,
        "passiveFilledTimedExits": cres.passive_filled_timed_exits,
        "stopExits": cres.stop_exit_count,
        "fixedCollarBreaches": cres.fixed_collar_breaches,
        "adaptiveCollarBreaches": cres.adaptive_collar_breaches,
        "regimeSplits": _regime_split(r.daily_pnl),
        "skipCounts": r.skip_counts,
    }


def _canonical_field_key(value: Any) -> tuple[Any, ...]:
    if value is None:
        return (0,)
    if isinstance(value, bool):
        return (1, int(value))
    if isinstance(value, float):
        if math.isnan(value):
            return (2, 1, 0.0)
        return (2, 0, 0.0 if value == 0.0 else value)
    return (1, value)


def _proposal_sort_key(p: JevProposalRecord) -> tuple[Any, ...]:
    return (
        _canonical_field_key(p.decision_minute),
        _canonical_field_key(p.symbol),
        _canonical_field_key(p.proposal_id),
        _canonical_field_key(p.direction),
        _canonical_field_key(p.setup),
        *(
            _canonical_field_key(getattr(p, f.name))
            for f in fields(JevProposalRecord)
            if f.name not in ("decision_minute", "symbol", "proposal_id", "direction", "setup")
        ),
    )


def _run_compound_loso(
    proposals_by_date: Mapping[str, Sequence[JevProposalRecord]],
    eval_dates: Sequence[str],
    rth_bars: Mapping[tuple[str, str], Mapping[int, MinuteBar]],
    cand_mfn: Callable[[str, JevProposalRecord], float],
    cand_cfg: CompoundReplayConfig,
    ctrl_cfg: CompoundReplayConfig,
    *,
    flow_admitted: Mapping[tuple[str, str], bool] | None,
    breadth_map: Mapping[tuple[str, int], BreadthSnapshot] | None,
    entry_gate_fn: Callable[[str, JevProposalRecord], bool] | None = None,
    short_liquidity_gate_fn: Callable[[str, JevProposalRecord, int, float], bool] | None = None,
    session_close_minutes_by_date: Mapping[str, int] | None = None,
    request_counts_by_date: Mapping[str, int | None] | None = None,
) -> dict[str, Any]:
    symbols = sorted({p.symbol for d in eval_dates for p in proposals_by_date.get(d, ())})
    if not symbols:
        return {"symbolsTested": 0, "minSymbol": None, "minTotalUsd": 0.0, "minDailyUsd": 0.0, "minDeltaUsd": 0.0}
    cand_cache: _OutcomeCache = {}
    ctrl_cache: _OutcomeCache = {}
    totals: dict[str, float] = {}
    deltas: dict[str, float] = {}
    incomplete_symbols: list[str] = []
    for sym in symbols:
        rc = replay_compound_portfolio(
            proposals_by_date,
            eval_dates,
            rth_bars,
            cand_mfn,
            cand_cfg,
            flow_exhaustion_admitted=flow_admitted,
            breadth_by_date_minute=breadth_map,
            entry_gate_fn=entry_gate_fn,
            short_liquidity_gate_fn=short_liquidity_gate_fn,
            exclude_symbol=sym,
            session_close_minutes_by_date=session_close_minutes_by_date,
            outcome_cache=cand_cache,
            request_counts_by_date=request_counts_by_date,
        ).replay
        r0 = replay_compound_portfolio(
            proposals_by_date,
            eval_dates,
            rth_bars,
            _unit_multiplier,
            ctrl_cfg,
            exclude_symbol=sym,
            session_close_minutes_by_date=session_close_minutes_by_date,
            outcome_cache=ctrl_cache,
            request_counts_by_date=request_counts_by_date if ctrl_cfg.request_cost_usd > 0.0 else None,
        ).replay
        if not rc.complete or not r0.complete:
            incomplete_symbols.append(sym)
        totals[sym] = rc.total_pnl_usd
        deltas[sym] = rc.total_pnl_usd - r0.total_pnl_usd
    min_sym = min(totals, key=lambda s: totals[s])
    min_delta_sym = min(deltas, key=lambda s: deltas[s])
    n_days = max(1, len(eval_dates))
    return {
        "symbolsTested": len(symbols),
        "allComplete": len(incomplete_symbols) == 0,
        "incompleteSymbols": incomplete_symbols,
        "minSymbol": min_sym,
        "minTotalUsd": round(totals[min_sym], 2),
        "minDailyUsd": round(totals[min_sym] / n_days, 2),
        "minDeltaSymbol": min_delta_sym,
        "minDeltaUsd": round(deltas[min_delta_sym], 2),
        "perSymbolTotalUsd": {s: round(totals[s], 2) for s in symbols},
    }


def _run_compound_permutation(
    proposals_by_date: Mapping[str, Sequence[JevProposalRecord]],
    eval_dates: Sequence[str],
    rth_bars: Mapping[tuple[str, str], Mapping[int, MinuteBar]],
    cand_mfn: Callable[[str, JevProposalRecord], float],
    cand_cfg: CompoundReplayConfig,
    *,
    flow_admitted: Mapping[tuple[str, str], bool] | None,
    breadth_map: Mapping[tuple[str, int], BreadthSnapshot] | None,
    entry_gate_fn: Callable[[str, JevProposalRecord], bool] | None = None,
    short_liquidity_gate_fn: Callable[[str, JevProposalRecord, int, float], bool] | None = None,
    session_close_minutes_by_date: Mapping[str, int] | None = None,
    request_counts_by_date: Mapping[str, int | None] | None = None,
    n_draws: int = 1_000,
    seed: int = 42,
) -> dict[str, Any]:
    cache: _OutcomeCache = {}
    obs_res = replay_compound_portfolio(
        proposals_by_date,
        eval_dates,
        rth_bars,
        cand_mfn,
        cand_cfg,
        flow_exhaustion_admitted=flow_admitted,
        breadth_by_date_minute=breadth_map,
        entry_gate_fn=entry_gate_fn,
        short_liquidity_gate_fn=short_liquidity_gate_fn,
        session_close_minutes_by_date=session_close_minutes_by_date,
        outcome_cache=cache,
        request_counts_by_date=request_counts_by_date,
    ).replay
    obs = obs_res.total_pnl_usd

    keyed_by_date: dict[str, list[tuple[tuple[Any, ...], JevProposalRecord]]] = {}
    for d in eval_dates:
        keyed = sorted(((_proposal_sort_key(p), p) for p in proposals_by_date.get(d, ())), key=lambda item: item[0])
        for i in range(1, len(keyed)):
            if keyed[i][0] == keyed[i - 1][0]:
                dup = keyed[i][1]
                raise ValueError(
                    f"Ambiguous duplicate proposal in session {d!r} "
                    f"(symbol={dup.symbol!r}, proposal_id={dup.proposal_id!r}, "
                    f"decision_minute={dup.decision_minute!r}); cannot assign order-invariant permutation"
                )
        keyed_by_date[d] = keyed

    base_mults: dict[str, list[float]] = {d: [cand_mfn(d, p) for _k, p in keyed_by_date[d]] for d in eval_dates}
    rng = np.random.default_rng(seed)
    perm_totals = np.empty(n_draws, dtype=float)
    incomplete_draws = 0
    for draw in range(n_draws):
        key_lookup: dict[tuple[str, tuple[Any, ...]], float] = {}
        for d in eval_dates:
            arr = base_mults[d].copy()
            rng.shuffle(arr)
            for (k, _p), val in zip(keyed_by_date[d], arr, strict=True):
                key_lookup[(d, k)] = val

        def _perm_mfn(
            d: str,
            p: JevProposalRecord,
            lk: dict[tuple[str, tuple[Any, ...]], float] = key_lookup,
        ) -> float:
            return lk[(d, _proposal_sort_key(p))]

        draw_res = replay_compound_portfolio(
            proposals_by_date,
            eval_dates,
            rth_bars,
            _perm_mfn,
            cand_cfg,
            flow_exhaustion_admitted=flow_admitted,
            breadth_by_date_minute=breadth_map,
            entry_gate_fn=entry_gate_fn,
            short_liquidity_gate_fn=short_liquidity_gate_fn,
            session_close_minutes_by_date=session_close_minutes_by_date,
            outcome_cache=cache,
            request_counts_by_date=request_counts_by_date,
        ).replay
        if not draw_res.complete:
            incomplete_draws += 1
        perm_totals[draw] = draw_res.total_pnl_usd

    all_complete = bool(obs_res.complete and incomplete_draws == 0)
    p_value = float((np.sum(perm_totals >= obs) + 1) / (n_draws + 1)) if all_complete else 1.0
    return {
        "allComplete": all_complete,
        "incompleteDraws": incomplete_draws,
        "observedTotalUsd": round(float(obs), 2),
        "permMeanUsd": round(float(np.mean(perm_totals)), 2),
        "permStdUsd": round(float(np.std(perm_totals)), 2),
        "pValue": round(p_value, 4),
        "draws": float(n_draws),
    }


def _select_best_minimal_dof_arm(
    ladder_2bp: Mapping[str, CompoundReplayResult],
    best_exit_arm: str,
) -> tuple[str, list[str]]:
    """Select the simplest (lowest-DOF) rung delivering the strongest risk-adjusted edge."""
    notes: list[str] = []
    # Start from best exit + 2-DOF calibration (S2) if it beats the uncalibrated exit.
    chosen = best_exit_arm
    if ladder_2bp["S2"].replay.complete and (
        ladder_2bp["S2"].replay.sharpe > ladder_2bp[best_exit_arm].replay.sharpe
        or ladder_2bp["S2"].replay.mean_daily_pnl_usd > ladder_2bp[best_exit_arm].replay.mean_daily_pnl_usd * 1.05
    ):
        chosen = "S2"
        notes.append("Adopted S2 (2-DOF cal_only + EV sizing): improves risk-adjusted edge over uncalibrated exit.")
    else:
        notes.append(f"Retained {best_exit_arm}: S2 did not improve risk-adjusted edge over uncalibrated exit.")

    # Step up sequentially; adopt an extra lever ONLY if it materially improves Sharpe or PnL without DD blowup.
    for nxt, label in (
        ("S3", "#17436 flow-exhaustion gate"),
        ("S4", "#17428 causal breadth regime gate"),
    ):
        base_r = ladder_2bp[chosen].replay
        nxt_r = ladder_2bp[nxt].replay
        if not nxt_r.complete:
            notes.append(f"Rejected {nxt} ({label}): incomplete exits detected.")
            continue
        sh_improve = nxt_r.sharpe > base_r.sharpe
        pnl_improve = (
            base_r.mean_daily_pnl_usd > 0.0
            and nxt_r.mean_daily_pnl_usd >= base_r.mean_daily_pnl_usd * 1.05
            and nxt_r.sharpe >= base_r.sharpe - 0.15
            and nxt_r.max_drawdown_usd <= base_r.max_drawdown_usd * 1.20
        )
        if sh_improve or pnl_improve:
            chosen = nxt
            notes.append(
                f"Adopted {nxt} ({label}): ${base_r.mean_daily_pnl_usd:+.2f}/d (Sh {base_r.sharpe:+.2f}) -> "
                f"${nxt_r.mean_daily_pnl_usd:+.2f}/d (Sh {nxt_r.sharpe:+.2f})."
            )
        else:
            notes.append(
                f"Pruned {nxt} ({label}) for minimal-DOF simplicity: "
                f"${nxt_r.mean_daily_pnl_usd:+.2f}/d (Sh {nxt_r.sharpe:+.2f}, DD ${nxt_r.max_drawdown_usd:,.2f}) "
                f"vs {chosen} ${base_r.mean_daily_pnl_usd:+.2f}/d (Sh {base_r.sharpe:+.2f}, "
                f"DD ${base_r.max_drawdown_usd:,.2f})."
            )

    # Evaluate S5 (passive-first timed exit layer): adopt if non-degrading across execution metrics.
    base_r = ladder_2bp[chosen].replay
    s5_r = ladder_2bp["S5"].replay
    if (
        chosen == "S4"
        and s5_r.complete
        and s5_r.mean_daily_pnl_usd >= base_r.mean_daily_pnl_usd - 1e-6
        and s5_r.sharpe >= base_r.sharpe - 1e-4
    ):
        chosen = "S5"
        notes.append(
            f"Adopted S5 (#17457 passive-first timed exits): non-degrading uplift "
            f"${base_r.mean_daily_pnl_usd:+.2f}/d -> ${s5_r.mean_daily_pnl_usd:+.2f}/d."
        )
    elif chosen != "S4":
        notes.append(
            f"S5 evaluated on top of S4 (see full ladder); tested #17457 passive-first execution separately "
            f"on top of minimal-DOF {chosen} in v55 blueprint sensitivity."
        )
    return chosen, notes


def _build_ladder_configs(
    *,
    equity_usd: float,
    slippage_bps: float,
    best_exit_mode: ExitMode,
    best_exit_max_hold: int,
    allow_intraday_profit_reuse: bool = True,
) -> dict[str, tuple[CompoundReplayConfig, bool]]:
    """Return ordered ``arm -> (config, uses_cal_only_meta)`` for S0..S5 including S2_alt."""
    base = CompoundReplayConfig(
        starting_equity_usd=equity_usd,
        slippage_bps_per_side=slippage_bps,
        allow_intraday_profit_reuse=allow_intraday_profit_reuse,
    )
    alt_exit_mode: ExitMode = "close_trail_uncapped" if best_exit_mode == "unchoked_session" else "unchoked_session"
    return {
        "S0": (replace(base, exit_mode="v54_be20_45m", max_holding_minutes=45), False),
        "S1": (replace(base, exit_mode="unchoked_session", max_holding_minutes=385), False),
        "S1b": (replace(base, exit_mode="close_trail_uncapped", max_holding_minutes=385), False),
        "S2": (replace(base, exit_mode=best_exit_mode, max_holding_minutes=best_exit_max_hold), True),
        "S2_alt": (replace(base, exit_mode=alt_exit_mode, max_holding_minutes=385), True),
        "S3": (
            replace(
                base,
                exit_mode=best_exit_mode,
                max_holding_minutes=best_exit_max_hold,
                enable_flow_exhaustion_gate=True,
            ),
            True,
        ),
        "S4": (
            replace(
                base,
                exit_mode=best_exit_mode,
                max_holding_minutes=best_exit_max_hold,
                enable_flow_exhaustion_gate=True,
                enable_breadth_gate=True,
                enable_breadth_flip_exit=True,
            ),
            True,
        ),
        "S5": (
            replace(
                base,
                exit_mode=best_exit_mode,
                max_holding_minutes=best_exit_max_hold,
                enable_flow_exhaustion_gate=True,
                enable_breadth_gate=True,
                enable_breadth_flip_exit=True,
                enable_passive_timed_exit=True,
            ),
            True,
        ),
    }


def _fmt_opt(val: float | None, fmt: str = ".4f") -> str:
    return "N/A" if val is None else format(val, fmt)


def run_w2_fullstack_study(
    bundle_dir: Path,
    *,
    branch: str = "codex/jev-cmp-w2-fullstack",
    commit_sha: str = "",
    pr_number: int | None = None,
    pr_merged: bool = False,
    verify_manifest: bool = True,
    warmup_sessions: int = 5,
    confirmation_floor: float = 0.70,
    n_permutations: int = 1_000,
    n_bootstrap: int = 10_000,
    seed: int = 42,
    equity_usd: float | None = None,
    allow_intraday_profit_reuse: bool = True,
) -> tuple[str, dict[str, Any]]:
    """Execute the full W2-FULLSTACK compounding ladder and emit the frozen v55 blueprint."""
    if equity_usd is not None and (not math.isfinite(equity_usd) or equity_usd <= 0.0):
        raise ValueError(f"equity_usd must be finite and positive when set, got {equity_usd!r}")
    manifest_sha = ""
    ledger_sha = ""
    if verify_manifest:
        manifest_path = bundle_dir / "MANIFEST.json"
        ledger_path = bundle_dir / "wave2-compounding-ledger.json"
        manifest_sha = _sha256_file(manifest_path)
        ledger_sha = _sha256_file(ledger_path)
        if manifest_sha != EXPECTED_MANIFEST_SHA256:
            raise ValueError(f"MANIFEST.json SHA mismatch: {manifest_sha} != {EXPECTED_MANIFEST_SHA256}")
        if ledger_sha != EXPECTED_WAVE2_LEDGER_SHA256:
            raise ValueError(
                f"wave2-compounding-ledger.json SHA mismatch: {ledger_sha} != {EXPECTED_WAVE2_LEDGER_SHA256}"
            )
    else:
        ledger_path = bundle_dir / "wave2-compounding-ledger.json"
        if not ledger_path.exists():
            ledger_path = bundle_dir / "compounding-ledger.json"

    ledger = json.loads(ledger_path.read_text(encoding="utf-8")) if ledger_path.exists() else {}
    live_state = ledger.get("liveProductionState", {})
    raw_ledger_equity = live_state.get("account1EquityUsd")
    raw_ledger_bp = live_state.get("account1BuyingPowerUsd")
    ledger_equity_usd: float | None = float(raw_ledger_equity) if raw_ledger_equity is not None else None
    ledger_buying_power_usd: float | None = float(raw_ledger_bp) if raw_ledger_bp is not None else None
    equity_override_applied = equity_usd is not None
    simulated_equity_usd = (
        float(equity_usd)
        if equity_usd is not None
        else (ledger_equity_usd if ledger_equity_usd is not None else DEFAULT_EQUITY_USD)
    )
    simulated_regt_bp_usd = simulated_equity_usd * 4.0
    equity_usd = simulated_equity_usd
    reconciled_baseline = ledger.get("reconciledBaseline", {})

    bars_rel = "live-ch/iex_1m_bars_20260824_20261218.tsv.gz"
    receipts_rel = "live-pg/jev_completed_receipts.tsv.gz"
    bars_path = bundle_dir / bars_rel
    receipts_path = bundle_dir / receipts_rel
    if verify_manifest:
        manifest_obj = json.loads((bundle_dir / "MANIFEST.json").read_text(encoding="utf-8"))
        expected_by_path = {entry["path"]: entry["sha256"] for entry in manifest_obj.get("files", ())}
        for rel_path, file_path in ((bars_rel, bars_path), (receipts_rel, receipts_path)):
            exp_sha = expected_by_path.get(rel_path)
            if not exp_sha:
                raise ValueError(f"Missing MANIFEST.json digest entry for {rel_path}")
            actual_sha = _sha256_file(file_path)
            if actual_sha != exp_sha:
                raise ValueError(f"{rel_path} SHA mismatch: {actual_sha} != {exp_sha}")
    rth_bars, pre_bars, prev_rth_close, qqq_cum_vwap = load_iex_bars(bars_path)
    all_proposals = load_jev_receipts(receipts_path, rth_bars, pre_bars, prev_rth_close, qqq_cum_vwap)
    if all_proposals:
        min_rec_date = min(all_proposals)
        max_rec_date = max(all_proposals)
        all_dates = sorted({d for (_sym, d) in rth_bars if min_rec_date <= d <= max_rec_date})
    else:
        all_dates = []

    v54_proposals = filter_v54_proposals(all_proposals, all_dates, confirmation_floor=confirmation_floor)

    # Fit primary 2-DOF cal_only strictly expanding-window OOS (and 4-DOF cal_gap_qqq as diagnostic).
    cal_only_fit: WalkForwardFitResult = fit_walk_forward_models(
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
    if not oos_dates:
        raise ValueError(
            "Insufficient two-class training labels for OOS evaluation "
            f"(warmup={warmup_sessions}, dates={len(all_dates)})"
        )
    cal_4dof_fit: WalkForwardFitResult = fit_walk_forward_models(
        all_proposals,
        rth_bars,
        all_dates,
        warmup_sessions=warmup_sessions,
        feature_set="cal_gap_qqq",
        c_reg=0.05,
        calibrator="l2_logistic",
        train_morning_only=True,
    )

    cal_only_mfn = _make_model_multiplier(cal_only_fit.models_by_date)
    cal_4dof_mfn = _make_model_multiplier(cal_4dof_fit.models_by_date)

    # Precompute causal #17436 flow-exhaustion gate, #17428 breadth snapshots, and authoritative session closes ONCE.
    flow_admitted = precompute_flow_exhaustion(v54_proposals, rth_bars, oos_dates)
    breadth_map = precompute_causal_breadth(rth_bars, oos_dates)
    session_close_minutes = resolve_session_close_minutes(oos_dates)

    # Phase 1: compare exit modes both uncalibrated (S1, S1b) and paired with cal_only (S2_un, S2_tr)
    # so calibration/payoff alignment is captured honestly (and BOTH exit tracks stay in full-ladder CSCV PBO).
    init_cfgs = _build_ladder_configs(
        equity_usd=equity_usd,
        slippage_bps=2.0,
        best_exit_mode="unchoked_session",
        best_exit_max_hold=385,
        allow_intraday_profit_reuse=allow_intraday_profit_reuse,
    )
    s0_2 = replay_compound_portfolio(
        v54_proposals,
        oos_dates,
        rth_bars,
        _unit_multiplier,
        init_cfgs["S0"][0],
        session_close_minutes_by_date=session_close_minutes,
    )
    s1_2 = replay_compound_portfolio(
        v54_proposals,
        oos_dates,
        rth_bars,
        _unit_multiplier,
        init_cfgs["S1"][0],
        session_close_minutes_by_date=session_close_minutes,
    )
    s1b_2 = replay_compound_portfolio(
        v54_proposals,
        oos_dates,
        rth_bars,
        _unit_multiplier,
        init_cfgs["S1b"][0],
        session_close_minutes_by_date=session_close_minutes,
    )
    s2_un_2 = replay_compound_portfolio(
        v54_proposals,
        oos_dates,
        rth_bars,
        cal_only_mfn,
        init_cfgs["S1"][0],
        session_close_minutes_by_date=session_close_minutes,
    )
    s2_tr_2 = replay_compound_portfolio(
        v54_proposals,
        oos_dates,
        rth_bars,
        cal_only_mfn,
        init_cfgs["S1b"][0],
        session_close_minutes_by_date=session_close_minutes,
    )

    if s2_un_2.replay.complete and (not s2_tr_2.replay.complete or s2_un_2.replay.sharpe >= s2_tr_2.replay.sharpe):
        best_exit_arm = "S1"
        best_exit_mode: ExitMode = "unchoked_session"
        alt_exit_arm = "S1b"
        alt_exit_mode: ExitMode = "close_trail_uncapped"
    else:
        best_exit_arm = "S1b"
        best_exit_mode = "close_trail_uncapped"
        alt_exit_arm = "S1"
        alt_exit_mode = "unchoked_session"

    # Phase 2: Run full 8-arm additive ladder across 2/3/5 bps/side (S2_alt retains the runner-up exit + cal_only).
    arm_order = ("S0", "S1", "S1b", "S2", "S2_alt", "S3", "S4", "S5")
    ladder_grid: dict[str, dict[str, CompoundReplayResult]] = {}
    for slip in (2.0, 3.0, 5.0):
        bp_key = str(int(slip))
        cfgs = _build_ladder_configs(
            equity_usd=equity_usd,
            slippage_bps=slip,
            best_exit_mode=best_exit_mode,
            best_exit_max_hold=385,
            allow_intraday_profit_reuse=allow_intraday_profit_reuse,
        )
        ladder_grid[bp_key] = {}
        for arm in arm_order:
            cfg, use_meta = cfgs[arm]
            ladder_grid[bp_key][arm] = replay_compound_portfolio(
                v54_proposals,
                oos_dates,
                rth_bars,
                cal_only_mfn if use_meta else _unit_multiplier,
                cfg,
                flow_exhaustion_admitted=flow_admitted,
                breadth_by_date_minute=breadth_map,
                session_close_minutes_by_date=session_close_minutes,
            )

    best_v6_arm, selection_notes = _select_best_minimal_dof_arm(ladder_grid["2"], best_exit_arm)
    cfgs_2bp = _build_ladder_configs(
        equity_usd=equity_usd,
        slippage_bps=2.0,
        best_exit_mode=best_exit_mode,
        best_exit_max_hold=385,
        allow_intraday_profit_reuse=allow_intraday_profit_reuse,
    )
    best_v6_cfg_2bp, best_v6_uses_meta = cfgs_2bp[best_v6_arm]
    best_v6_mfn = cal_only_mfn if best_v6_uses_meta else _unit_multiplier

    # Measure #17457 bar-level passive-first timed exit uplift as an isolated ON-vs-OFF toggle on best_v6_arm.
    passive_off_best_2bp = replay_compound_portfolio(
        v54_proposals,
        oos_dates,
        rth_bars,
        best_v6_mfn,
        replace(best_v6_cfg_2bp, enable_passive_timed_exit=False),
        flow_exhaustion_admitted=flow_admitted,
        breadth_by_date_minute=breadth_map,
        session_close_minutes_by_date=session_close_minutes,
    )
    passive_on_best_2bp = replay_compound_portfolio(
        v54_proposals,
        oos_dates,
        rth_bars,
        best_v6_mfn,
        replace(best_v6_cfg_2bp, enable_passive_timed_exit=True),
        flow_exhaustion_admitted=flow_admitted,
        breadth_by_date_minute=breadth_map,
        session_close_minutes_by_date=session_close_minutes,
    )
    passive_sensitivity: dict[str, dict[str, Any]] = {}
    for bp in (2.0, 3.0, 5.0):
        bp_key = str(int(bp))
        passive_sensitivity[bp_key] = {}
        base_cfg_bp = replace(best_v6_cfg_2bp, slippage_bps_per_side=bp, enable_passive_timed_exit=False)
        bar_passive_cfg = replace(base_cfg_bp, enable_passive_timed_exit=True)
        passive_sensitivity[bp_key]["bar_level_passive"] = _summarize_compound_result(
            replay_compound_portfolio(
                v54_proposals,
                oos_dates,
                rth_bars,
                best_v6_mfn,
                bar_passive_cfg,
                flow_exhaustion_admitted=flow_admitted,
                breadth_by_date_minute=breadth_map,
                session_close_minutes_by_date=session_close_minutes,
            )
        )
        for bonus in EMPIRICAL_PASSIVE_EXIT_SENSITIVITY_BPS:
            sens_cfg = replace(base_cfg_bp, timed_exit_bonus_bps=bonus)
            passive_sensitivity[bp_key][f"bonus_{bonus:.2f}bp"] = _summarize_compound_result(
                replay_compound_portfolio(
                    v54_proposals,
                    oos_dates,
                    rth_bars,
                    best_v6_mfn,
                    sens_cfg,
                    flow_exhaustion_admitted=flow_admitted,
                    breadth_by_date_minute=breadth_map,
                    session_close_minutes_by_date=session_close_minutes,
                )
            )

    # Diagnostic comparison: 4-DOF cal_gap_qqq vs 2-DOF cal_only on best exit mode.
    s2_4dof_2bp = replay_compound_portfolio(
        v54_proposals,
        oos_dates,
        rth_bars,
        cal_4dof_mfn,
        cfgs_2bp["S2"][0],
        flow_exhaustion_admitted=flow_admitted,
        breadth_by_date_minute=breadth_map,
        session_close_minutes_by_date=session_close_minutes,
    )

    # Disclosed S6_v7 Reg-T 4x leveraged scaling ladder (2.5x, 3.0x, 3.5x inside Account #1 BP).
    leveraged_scaling: dict[str, dict[str, Any]] = {}
    for gross_mult in (2.5, 3.0, 3.5):
        g_key = f"{gross_mult:.1f}x"
        leveraged_scaling[g_key] = {}
        scale_ratio = gross_mult / 1.80
        for bp in (2.0, 3.0, 5.0):
            s6_cfg = replace(
                best_v6_cfg_2bp,
                slippage_bps_per_side=bp,
                max_gross_weight=gross_mult,
                max_net_weight=round(min(2.0, 1.00 * scale_ratio), 3),
                max_position_weight=round(min(1.50, 1.00 * scale_ratio), 3),
                risk_budget_bps=round(100.0 * scale_ratio, 2),
                max_open_risk_bps=round(400.0 * scale_ratio, 2),
                hard_halt_drawdown_bps=round(400.0 * scale_ratio, 2),
                buying_power_multiplier=4.0,
            )
            s6_res = replay_compound_portfolio(
                v54_proposals,
                oos_dates,
                rth_bars,
                best_v6_mfn,
                s6_cfg,
                flow_exhaustion_admitted=flow_admitted,
                breadth_by_date_minute=breadth_map,
                session_close_minutes_by_date=session_close_minutes,
            )
            leveraged_scaling[g_key][str(int(bp))] = _summarize_compound_result(s6_res)

    # Side splits (LONG_ONLY / SHORT_ONLY) @2bp for all ladder arms.
    side_splits: dict[str, dict[str, Any]] = {}
    for arm in dict.fromkeys((*arm_order, best_v6_arm)):
        cfg, use_meta = cfgs_2bp[arm]
        mfn = cal_only_mfn if use_meta else _unit_multiplier
        side_splits[arm] = {}
        for side_val, side_name in ((1, "LONG_ONLY"), (-1, "SHORT_ONLY")):
            sr = replay_compound_portfolio(
                v54_proposals,
                oos_dates,
                rth_bars,
                mfn,
                cfg,
                flow_exhaustion_admitted=flow_admitted,
                breadth_by_date_minute=breadth_map,
                only_direction=side_val,
                session_close_minutes_by_date=session_close_minutes,
            )
            side_splits[arm][side_name] = {
                "meanDailyUsd": round(sr.replay.mean_daily_pnl_usd, 2),
                "totalUsd": round(sr.replay.total_pnl_usd, 2),
                "sharpe": round(sr.replay.sharpe, 2),
                "maxDrawdownUsd": round(sr.replay.max_drawdown_usd, 2),
                "trades": sr.replay.trade_count,
                "winRate": round(sr.replay.win_rate, 4),
            }

    # Anti-overfit battery on best_v6_arm vs S0 @2bp.
    ctrl_2 = ladder_grid["2"]["S0"]
    cand_2 = ladder_grid["2"][best_v6_arm]
    ctrl_3 = ladder_grid["3"]["S0"]
    cand_3 = ladder_grid["3"][best_v6_arm]
    ctrl_5 = ladder_grid["5"]["S0"]
    cand_5 = ladder_grid["5"][best_v6_arm]

    cscv_2arm_s10 = compute_cscv_pbo(
        {
            "S0": _daily_list(ctrl_2.replay.daily_pnl, oos_dates),
            best_v6_arm: _daily_list(cand_2.replay.daily_pnl, oos_dates),
        },
        groups=10,
    )
    cscv_2arm_s8 = compute_cscv_pbo(
        {
            "S0": _daily_list(ctrl_2.replay.daily_pnl, oos_dates),
            best_v6_arm: _daily_list(cand_2.replay.daily_pnl, oos_dates),
        },
        groups=8,
    )
    full_ladder_daily = {arm: _daily_list(ladder_grid["2"][arm].replay.daily_pnl, oos_dates) for arm in arm_order}
    cscv_full_s10 = compute_cscv_pbo(full_ladder_daily, groups=10)
    cscv_full_s8 = compute_cscv_pbo(full_ladder_daily, groups=8)

    boot_best = run_block_bootstrap(
        _daily_list(cand_2.replay.daily_pnl, oos_dates),
        _daily_list(ctrl_2.replay.daily_pnl, oos_dates),
        n_draws=n_bootstrap,
        seed=seed,
    )
    perm_best = _run_compound_permutation(
        v54_proposals,
        oos_dates,
        rth_bars,
        best_v6_mfn,
        best_v6_cfg_2bp,
        flow_admitted=flow_admitted,
        breadth_map=breadth_map,
        session_close_minutes_by_date=session_close_minutes,
        n_draws=n_permutations,
        seed=seed,
    )
    loso_best = _run_compound_loso(
        v54_proposals,
        oos_dates,
        rth_bars,
        best_v6_mfn,
        best_v6_cfg_2bp,
        cfgs_2bp["S0"][0],
        flow_admitted=flow_admitted,
        breadth_map=breadth_map,
        session_close_minutes_by_date=session_close_minutes,
    )

    # Also compute S6_v7_disclosed 3.0x LOSO & side splits for full blueprint disclosure.
    s6_30_ratio = 3.0 / 1.80
    s6_30_cfg = replace(
        best_v6_cfg_2bp,
        max_gross_weight=3.0,
        max_net_weight=round(min(2.0, 1.00 * s6_30_ratio), 3),
        max_position_weight=round(min(1.50, 1.00 * s6_30_ratio), 3),
        risk_budget_bps=round(100.0 * s6_30_ratio, 2),
        max_open_risk_bps=round(400.0 * s6_30_ratio, 2),
        hard_halt_drawdown_bps=round(400.0 * s6_30_ratio, 2),
        buying_power_multiplier=4.0,
    )
    s6_30_loso = _run_compound_loso(
        v54_proposals,
        oos_dates,
        rth_bars,
        best_v6_mfn,
        s6_30_cfg,
        cfgs_2bp["S0"][0],
        flow_admitted=flow_admitted,
        breadth_map=breadth_map,
        session_close_minutes_by_date=session_close_minutes,
    )

    # Marginal contributions along the ladder @2bp.
    marginal_deltas: dict[str, dict[str, float]] = {}
    prev_pairs = (
        ("S1", "S0"),
        ("S1b", "S0"),
        ("S2", best_exit_arm),
        ("S2_alt", alt_exit_arm),
        ("S2", "S2_alt"),
        ("S3", "S2"),
        ("S4", "S3"),
        ("S5", "S4"),
    )
    for arm, base_arm in prev_pairs:
        a = ladder_grid["2"][arm].replay
        b = ladder_grid["2"][base_arm].replay
        marginal_deltas[f"{arm}_vs_{base_arm}"] = {
            "deltaDailyUsd": round(a.mean_daily_pnl_usd - b.mean_daily_pnl_usd, 2),
            "deltaSharpe": round(a.sharpe - b.sharpe, 2),
            "deltaMaxDrawdownUsd": round(a.max_drawdown_usd - b.max_drawdown_usd, 2),
        }

    # Honest promotion gates on the chosen minimal-DOF v6 blueprint.
    cand_reg = _regime_split(cand_2.replay.daily_pnl)
    ctrl_reg = _regime_split(ctrl_2.replay.daily_pnl)
    gates = {
        "allLadderReplaysComplete": all(
            ladder_grid[bp][arm].replay.complete for bp in ("2", "3", "5") for arm in arm_order
        ),
        "positiveAllCosts": (
            cand_2.replay.mean_daily_pnl_usd > 0.0
            and cand_3.replay.mean_daily_pnl_usd > 0.0
            and cand_5.replay.mean_daily_pnl_usd > 0.0
        ),
        "beatsV54ControlAllCosts": (
            cand_2.replay.mean_daily_pnl_usd > ctrl_2.replay.mean_daily_pnl_usd
            and cand_3.replay.mean_daily_pnl_usd > ctrl_3.replay.mean_daily_pnl_usd
            and cand_5.replay.mean_daily_pnl_usd > ctrl_5.replay.mean_daily_pnl_usd
        ),
        "positiveBothRegimes": (
            float(cand_reg["chop"]["meanDailyUsd"]) > 0.0 and float(cand_reg["bull"]["meanDailyUsd"]) > 0.0
        ),
        "beatsControlBothRegimes": (
            float(cand_reg["chop"]["meanDailyUsd"]) > float(ctrl_reg["chop"]["meanDailyUsd"])
            and float(cand_reg["bull"]["meanDailyUsd"]) > float(ctrl_reg["bull"]["meanDailyUsd"])
        ),
        "losoAndExBestDayPositive": (
            bool(loso_best.get("allComplete", True))
            and float(loso_best["minTotalUsd"]) > 0.0
            and cand_2.replay.ex_best_day_total_usd > 0.0
        ),
        "bootstrapAndPermStrong": (
            boot_best["pPositive"] > 0.95 and bool(perm_best.get("allComplete", True)) and perm_best["pValue"] < 0.05
        ),
        "twoArmCscvLow": (cscv_2arm_s10["pbo"] is not None and float(cscv_2arm_s10["pbo"]) <= 0.15),
    }

    if all(gates.values()):
        pbo_s10 = cscv_2arm_s10["pbo"]
        verdict = (
            "PROMOTE_READY"
            if (cand_2.replay.sharpe >= 3.0 and pbo_s10 is not None and float(pbo_s10) <= 0.10)
            else "INCREMENTAL_WIN"
        )
    elif gates["allLadderReplaysComplete"] and gates["beatsV54ControlAllCosts"] and gates["positiveAllCosts"]:
        verdict = "INCREMENTAL_WIN"
    else:
        verdict = "NO_PROMOTION"

    repro_args: list[str] = [
        "--bundle-dir",
        shlex.quote(str(bundle_dir)),
        "--proof-out",
        "/tmp/jev-proof.txt",
        "--metrics-out",
        "/tmp/jev-metrics.json",
        "--branch",
        shlex.quote(branch),
        "--permutations",
        str(n_permutations),
        "--bootstrap",
        str(n_bootstrap),
        "--seed",
        str(seed),
    ]
    if not verify_manifest:
        repro_args.append("--skip-manifest-check")
    if warmup_sessions != 5:
        repro_args.extend(["--warmup-sessions", str(warmup_sessions)])
    if confirmation_floor != 0.70:
        repro_args.extend(["--confirmation-floor", str(confirmation_floor)])
    if equity_override_applied:
        repro_args.extend(["--equity-usd", str(simulated_equity_usd)])
    if not allow_intraday_profit_reuse:
        repro_args.append("--no-intraday-profit-reuse")
    repro_cmd_single_line = (
        "cd services/bayn/research && uv run python -m bayn_research.jev.compound_stack_w2 " + " ".join(repro_args)
    )

    last_cal_model = cal_only_fit.models_by_date[oos_dates[-1]]
    v55_blueprint: dict[str, Any] = {
        "schemaVersion": "bayn.jev.protocol.v55.blueprint.v1",
        "selectedMinimalDofArm": best_v6_arm,
        "selectedExitMode": best_exit_mode,
        "baseEnvelope": "bayn.execution-risk-policy.v6 ($180k gross, $100k net, $117k sym)",
        "portfolioRisk": {
            "maxConcurrentPositions": best_v6_cfg_2bp.max_concurrent_positions,
            "maxGrossWeight": best_v6_cfg_2bp.max_gross_weight,
            "maxNetWeight": best_v6_cfg_2bp.max_net_weight,
            "maxPositionWeight": best_v6_cfg_2bp.max_position_weight,
            "maxOpenRiskBps": best_v6_cfg_2bp.max_open_risk_bps,
            "maxSameDirectionPerCluster": best_v6_cfg_2bp.max_same_dir_per_cluster,
            "riskBudgetBps": best_v6_cfg_2bp.risk_budget_bps,
            "hardHaltDrawdownBps": best_v6_cfg_2bp.hard_halt_drawdown_bps,
        },
        "structuralFilter": {
            "source": "v54TimedCooldownIntradayAlphaFilterPolicy",
            "morningCutoffMinutes": 150,
            "minimumTargetDistanceBps": 10,
            "excludedModeledRewardRiskRange": [0.20, 0.50],
            "wideStopMinimumRewardRiskGate": {"stopDistanceAtLeastBps": 90, "minimumRewardRisk": 0.50},
            "postStopCooldownMinutes": 15,
            "confirmationFloor": confirmation_floor,
            "candidateSymbolsCount": len(V54_CANDIDATE_SYMBOLS),
            "muRetained": True,
        },
        "exitPolicy": (
            {
                "mode": "UNCHOKED_1_5X_SESSION_HOLD",
                "targetExtensionMultiplier": 1.5,
                "beRatchet": "DISABLED",
                "maximumHoldingMinutes": 385,
                "flattenBeforeCloseMinutes": 5,
            }
            if best_exit_mode == "unchoked_session"
            else {
                "mode": "CLOSE_TRAIL_50BP_UNCAPPED_SESSION_HOLD",
                "targetExtensionMultiplier": None,
                "closeTrailTriggerBps": 50,
                "closeTrailDistanceBps": 50,
                "maximumHoldingMinutes": 385,
                "flattenBeforeCloseMinutes": 5,
            }
        ),
        "metaLabelScorer": {
            "enabled": best_v6_uses_meta,
            "featureSet": "cal_only",
            "features": ["log_raw_rr", "p_min2"],
            "dof": 2,
            "regularizationC": 0.05,
            "targetExtensionMultiplier": last_cal_model.target_extension_multiplier,
            "rrCap": last_cal_model.rr_cap,
            "costRefBps": last_cal_model.cost_ref_bps,
            "minStopBps": last_cal_model.min_stop_bps,
            "evScale": last_cal_model.ev_scale,
            "maxMultiplier": last_cal_model.max_multiplier,
            "frozenLastFoldParams": {
                "means": [float(v) for v in last_cal_model.means],
                "stds": [float(v) for v in last_cal_model.stds],
                "weights": [float(v) for v in last_cal_model.weights],
                "intercept": float(last_cal_model.intercept),
                "trainSessions": last_cal_model.train_sessions,
                "trainExamples": last_cal_model.train_examples,
                "canonicalHash": last_cal_model.canonical_hash(),
            },
        },
        "overlays": {
            "flowExhaustionGate17436": {
                "enabled": best_v6_cfg_2bp.enable_flow_exhaustion_gate,
                "lookbackBars": 10,
                "maxRelativeExtensionBps": 25,
                "benchmark": "QQQ",
                "fallbackBenchmark": "IWM",
                "missingDataBehavior": "FAIL_CLOSED",
            },
            "breadthRegimeGate17428": {
                "enabled": best_v6_cfg_2bp.enable_breadth_gate,
                "entryMinAlignedBreadthBps": best_v6_cfg_2bp.breadth_entry_min_bps,
                "flipExitAlignedBreadthBps": best_v6_cfg_2bp.breadth_flip_exit_bps,
                "minUniverseSymbols": 10,
                "minWarmupMinutes": 5,
            },
            "executionPhysics17457": {
                "passiveFirstTimedExitEnabled": best_v6_cfg_2bp.enable_passive_timed_exit,
                "maxPassiveBars": 2,
                "maxPassiveWindowMs": 120_000,
                "adverseAbortBps": 8,
                "adaptiveStopCollar": "clamp(max(8, 0.75*priorBarRangeBps, 1.5*spreadBps), 8, 35)",
                "guardedTradeAnchoredExitPricing": True,
            },
        },
        "expectedPerformanceV6": {
            "dailyUsd2bp": round(cand_2.replay.mean_daily_pnl_usd, 2),
            "dailyUsd3bp": round(cand_3.replay.mean_daily_pnl_usd, 2),
            "dailyUsd5bp": round(cand_5.replay.mean_daily_pnl_usd, 2),
            "sharpe2bp": round(cand_2.replay.sharpe, 2),
            "maxDrawdownUsd2bp": round(cand_2.replay.max_drawdown_usd, 2),
            "winRate2bp": round(cand_2.replay.win_rate, 4),
            "chopDailyUsd2bp": cand_reg["chop"]["meanDailyUsd"],
            "bullDailyUsd2bp": cand_reg["bull"]["meanDailyUsd"],
            "longOnlyDailyUsd2bp": side_splits[best_v6_arm]["LONG_ONLY"]["meanDailyUsd"],
            "shortOnlyDailyUsd2bp": side_splits[best_v6_arm]["SHORT_ONLY"]["meanDailyUsd"],
            "minLosoDailyUsd": loso_best["minDailyUsd"],
            "exBestDayMeanUsd": round(cand_2.replay.ex_best_day_mean_usd, 2),
            "twoArmCscvPboS10": cscv_2arm_s10["pbo"],
            "fullLadderCscvPboS8": cscv_full_s8["pbo"],
        },
        "expectedPerformanceV7RegT3xDisclosed": {
            "simulatedEquityUsd": round(simulated_equity_usd, 2),
            "simulatedRegT4xBuyingPowerUsd": round(simulated_regt_bp_usd, 2),
            "ledgerAccount1BuyingPowerUsd": (
                round(ledger_buying_power_usd, 2) if ledger_buying_power_usd is not None else None
            ),
            "dailyUsd2bp": leveraged_scaling["3.0x"]["2"]["meanDailyUsd"],
            "dailyUsd3bp": leveraged_scaling["3.0x"]["3"]["meanDailyUsd"],
            "dailyUsd5bp": leveraged_scaling["3.0x"]["5"]["meanDailyUsd"],
            "sharpe2bp": leveraged_scaling["3.0x"]["2"]["sharpe"],
            "maxDrawdownUsd2bp": leveraged_scaling["3.0x"]["2"]["maxDrawdownUsd"],
            "peakGrossUsd": leveraged_scaling["3.0x"]["2"]["peakGrossUsd"],
            "peakBpUtilizationPct": leveraged_scaling["3.0x"]["2"]["peakBpUtilizationPct"],
            "minLosoDailyUsd": s6_30_loso["minDailyUsd"],
        },
    }

    cost_stress_bps = {
        str(bp): {
            arm: {
                "meanDailyUsd": round(ladder_grid[str(bp)][arm].replay.mean_daily_pnl_usd, 2),
                "totalUsd": round(ladder_grid[str(bp)][arm].replay.total_pnl_usd, 2),
                "sharpe": round(ladder_grid[str(bp)][arm].replay.sharpe, 2),
                "maxDrawdownUsd": round(ladder_grid[str(bp)][arm].replay.max_drawdown_usd, 2),
                "deltaVsS0DailyUsd": round(
                    ladder_grid[str(bp)][arm].replay.mean_daily_pnl_usd
                    - ladder_grid[str(bp)]["S0"].replay.mean_daily_pnl_usd,
                    2,
                ),
            }
            for arm in arm_order
        }
        for bp in (2, 3, 5)
    }

    metrics: dict[str, Any] = {
        "arm": "W2-FULLSTACK",
        "wave": "W2",
        "branch": branch,
        "commitSha": commit_sha,
        "prNumber": pr_number,
        "prMerged": pr_merged,
        "verdict": verdict,
        "category": "grand-compounding-v55-blueprint",
        "baselineDailyUsd": round(ctrl_2.replay.mean_daily_pnl_usd, 2),
        "candidateDailyUsd": round(cand_2.replay.mean_daily_pnl_usd, 2),
        "deltaDailyUsd": round(cand_2.replay.mean_daily_pnl_usd - ctrl_2.replay.mean_daily_pnl_usd, 2),
        "sharpe": round(cand_2.replay.sharpe, 2),
        "maxDrawdownUsd": round(cand_2.replay.max_drawdown_usd, 2),
        "winRate": round(cand_2.replay.win_rate, 4),
        "minLosoUsd": loso_best["minTotalUsd"],
        "costStressBps": cost_stress_bps,
        "regimeSplits": {
            "S0_v54_control": ctrl_reg,
            "S1_unchoked": _regime_split(ladder_grid["2"]["S1"].replay.daily_pnl),
            "S1b_close_trail": _regime_split(ladder_grid["2"]["S1b"].replay.daily_pnl),
            "S2_best_exit_cal_only": _regime_split(ladder_grid["2"]["S2"].replay.daily_pnl),
            "S2_alt_exit_cal_only": _regime_split(ladder_grid["2"]["S2_alt"].replay.daily_pnl),
            "S3_plus_flow": _regime_split(ladder_grid["2"]["S3"].replay.daily_pnl),
            "S4_plus_breadth": _regime_split(ladder_grid["2"]["S4"].replay.daily_pnl),
            "S5_plus_passive_exit": _regime_split(ladder_grid["2"]["S5"].replay.daily_pnl),
            "selectedV55": cand_reg,
        },
        "reliabilityImpact": {
            "manifestSha256": manifest_sha,
            "wave2LedgerSha256": ledger_sha,
            "oosSessions": len(oos_dates),
            "oosDateRange": f"{oos_dates[0]}..{oos_dates[-1]}",
            "account1EquityUsd": ledger_equity_usd,
            "account1BuyingPowerUsd": ledger_buying_power_usd,
            "simulatedEquityUsd": simulated_equity_usd,
            "simulatedRegT4xBuyingPowerUsd": round(simulated_regt_bp_usd, 2),
            "equityOverrideApplied": equity_override_applied,
            "allowIntradayProfitReuse": allow_intraday_profit_reuse,
            "reproduceCommand": repro_cmd_single_line,
            "calOnlyOosBrier": round(cal_only_fit.cal_brier, 4) if cal_only_fit.cal_brier is not None else None,
            "calOnlyOosLogLoss": round(cal_only_fit.cal_logloss, 4) if cal_only_fit.cal_logloss is not None else None,
            "calOnlyOosEce": round(cal_only_fit.cal_ece, 4) if cal_only_fit.cal_ece is not None else None,
            "calOnlyOosAuc": round(cal_only_fit.cal_auc, 4) if cal_only_fit.cal_auc is not None else None,
            "calOnlyVs4DofDiagnostic2bp": {
                "calOnlyS2DailyUsd": round(ladder_grid["2"]["S2"].replay.mean_daily_pnl_usd, 2),
                "calOnlyS2Sharpe": round(ladder_grid["2"]["S2"].replay.sharpe, 2),
                "cal4DofS2DailyUsd": round(s2_4dof_2bp.replay.mean_daily_pnl_usd, 2),
                "cal4DofS2Sharpe": round(s2_4dof_2bp.replay.sharpe, 2),
            },
            "adaptiveCollarAudit": {
                "selectedArmStopExits": cand_2.stop_exit_count,
                "fixed20bpCollarBreaches": cand_2.fixed_collar_breaches,
                "adaptiveCollarBreaches": cand_2.adaptive_collar_breaches,
                "s5TimedExits": ladder_grid["2"]["S5"].timed_exit_count,
                "s5PassiveFilledTimedExits": ladder_grid["2"]["S5"].passive_filled_timed_exits,
                "passiveOnSelectedTimedExits": passive_on_best_2bp.timed_exit_count,
                "passiveOnSelectedPassiveFills": passive_on_best_2bp.passive_filled_timed_exits,
                "passiveOnSelectedDeltaDailyUsd": round(
                    passive_on_best_2bp.replay.mean_daily_pnl_usd - passive_off_best_2bp.replay.mean_daily_pnl_usd, 2
                ),
            },
        },
        "selectionNotes": selection_notes,
        "marginalDeltas2bp": marginal_deltas,
        "ladderResults": {
            bp_key: {arm: _summarize_compound_result(ladder_grid[bp_key][arm]) for arm in arm_order}
            for bp_key in ("2", "3", "5")
        },
        "sideSplits": side_splits,
        "passiveExitSensitivity": passive_sensitivity,
        "leveragedScaling": leveraged_scaling,
        "antiOverfit": {
            "gates": gates,
            "twoArmCscvS10": cscv_2arm_s10,
            "twoArmCscvS8": cscv_2arm_s8,
            "fullLadderCscvS10": cscv_full_s10,
            "fullLadderCscvS8": cscv_full_s8,
            "bootstrap": {k: round(v, 4) for k, v in boot_best.items()},
            "permutation": perm_best,
            "loso": {k: v for k, v in loso_best.items() if k != "perSymbolTotalUsd"},
            "losoV7RegT3x": {k: v for k, v in s6_30_loso.items() if k != "perSymbolTotalUsd"},
        },
        "v55Blueprint": v55_blueprint,
        "reconciledPaperBaseline": reconciled_baseline,
        "keyFindings": [
            (
                f"Exit shootout on v54 W4 @2bp/side ({len(oos_dates)} OOS sessions): "
                f"uncalibrated S0 (BE20+45m) ${s0_2.replay.mean_daily_pnl_usd:+.2f}/d "
                f"(Sh {s0_2.replay.sharpe:+.2f}), S1 (unchoked) ${s1_2.replay.mean_daily_pnl_usd:+.2f}/d "
                f"(Sh {s1_2.replay.sharpe:+.2f}), S1b (close-trail) ${s1b_2.replay.mean_daily_pnl_usd:+.2f}/d "
                f"(Sh {s1b_2.replay.sharpe:+.2f}); paired with 2-DOF cal_only, "
                f"{best_exit_arm} ({best_exit_mode})=${ladder_grid['2']['S2'].replay.mean_daily_pnl_usd:+.2f}/d "
                f"(Sh {ladder_grid['2']['S2'].replay.sharpe:+.2f}) beats "
                f"{alt_exit_arm} ({alt_exit_mode})=${ladder_grid['2']['S2_alt'].replay.mean_daily_pnl_usd:+.2f}/d "
                f"(Sh {ladder_grid['2']['S2_alt'].replay.sharpe:+.2f}) because cal_only labels and "
                "eff_rr = min(2.0, raw_rr * 1.5) match the 1.5x extended-target payoff distribution directly."
            ),
            (
                f"Selected minimal-DOF v55 blueprint ({best_v6_arm}) @2/3/5bp/side: "
                f"${cand_2.replay.mean_daily_pnl_usd:+.2f} / ${cand_3.replay.mean_daily_pnl_usd:+.2f} / "
                f"${cand_5.replay.mean_daily_pnl_usd:+.2f}/d "
                f"(delta vs S0 @2bp ${cand_2.replay.mean_daily_pnl_usd - ctrl_2.replay.mean_daily_pnl_usd:+.2f}/d, "
                f"Sh {cand_2.replay.sharpe:+.2f}, MaxDD ${cand_2.replay.max_drawdown_usd:,.2f}, "
                f"WR {cand_2.replay.win_rate:.3f})."
            ),
            (
                f"Regime & side splits ({best_v6_arm} @2bp): "
                f"chop ${cand_reg['chop']['meanDailyUsd']:+.2f}/d, bull ${cand_reg['bull']['meanDailyUsd']:+.2f}/d; "
                f"LONG_ONLY ${side_splits[best_v6_arm]['LONG_ONLY']['meanDailyUsd']:+.2f}/d, "
                f"SHORT_ONLY ${side_splits[best_v6_arm]['SHORT_ONLY']['meanDailyUsd']:+.2f}/d."
            ),
            (
                f"Anti-overfit ({best_v6_arm} @2bp): LOSO min drop {loso_best['minSymbol']} -> "
                f"${loso_best['minTotalUsd']:+,.2f} (${loso_best['minDailyUsd']:+,.2f}/d), "
                f"ex-best-day ${cand_2.replay.ex_best_day_mean_usd:+.2f}/d, "
                f"boot P(>0)={boot_best['pPositive']:.4f}, perm p={perm_best['pValue']:.4f}, "
                f"CSCV 2-arm(S=10)={_fmt_opt(cscv_2arm_s10['pbo'])}, "
                f"full-ladder(S=8)={_fmt_opt(cscv_full_s8['pbo'])}."
            ),
            (
                f"Disclosed Reg-T 4x scaling ({best_v6_arm} @2bp, simulated 4x BP ${simulated_regt_bp_usd:,.2f}"
                + (
                    f", ledger Account #1 BP ${ledger_buying_power_usd:,.2f}"
                    if ledger_buying_power_usd is not None
                    else ""
                )
                + "): "
                + " | ".join(
                    f"{g}=${leveraged_scaling[g]['2']['meanDailyUsd']:+.2f}/d "
                    f"(Sh {leveraged_scaling[g]['2']['sharpe']:+.2f}, "
                    f"DD ${leveraged_scaling[g]['2']['maxDrawdownUsd']:,.2f}, "
                    f"BP {leveraged_scaling[g]['2']['peakBpUtilizationPct']:.1f}%)"
                    for g in ("2.5x", "3.0x", "3.5x")
                )
                + "."
            ),
            (
                "Data caveat: displayed_bid_shares and CompositeGateEvidence structural flags remain absent "
                "from jev_completed_receipts.tsv.gz; live production cutover must preserve those fail-closed checks."
            ),
        ],
        "nextCompoundingStep": (
            f"Wave 3 production cutover: wire bayn.jev.protocol.v55 using frozen {best_v6_arm} blueprint "
            "(exit economics + 2-DOF cal_only EV scorer + retained gates + #17457 guarded/passive exit pricing), "
            "verify parity in TypeScript tests, then deploy through Kargo -> Argo CD PAPER Account #1."
        ),
    }

    # Build human-readable proof text.
    lines: list[str] = [
        "========================================================================",
        "W2-FULLSTACK PROOF — GRAND COMPOUNDING v55 BLUEPRINT SHOOTOUT",
        "========================================================================",
        f"Verdict          : {verdict}",
        f"Branch           : {branch}",
        f"Commit SHA       : {commit_sha or '(pending commit)'}",
        f"PR               : {pr_number if pr_number is not None else '(not opened)'} (merged={pr_merged})",
        f"Bundle Dir       : {bundle_dir}",
        f"MANIFEST SHA-256 : {manifest_sha or '(skipped)'}",
        f"W2 Ledger SHA-256: {ledger_sha or '(skipped)'}",
        "Ledger Account #1: "
        + (f"Equity=${ledger_equity_usd:,.2f}" if ledger_equity_usd is not None else "Equity=(absent)")
        + " | "
        + (
            f"Buying Power=${ledger_buying_power_usd:,.2f}"
            if ledger_buying_power_usd is not None
            else "Buying Power=(absent)"
        ),
        f"Simulated Replay : Equity=${simulated_equity_usd:,.2f} "
        f"({'override' if equity_override_applied else 'from ledger'}) | "
        f"1x Cash BP=${simulated_equity_usd:,.2f} | "
        f"4x Reg-T BP=${simulated_regt_bp_usd:,.2f} | "
        f"Intraday Profit Reuse={'enabled' if allow_intraday_profit_reuse else 'disabled'}",
        f"OOS Window       : {len(oos_dates)} sessions ({oos_dates[0]} .. {oos_dates[-1]}), warmup={warmup_sessions}",
        f"Selected Exit    : {best_exit_arm} ({best_exit_mode}) vs runner-up {alt_exit_arm} ({alt_exit_mode})",
        f"Selected v55 Arm : {best_v6_arm}",
        "BE20 Parity Note : S0 enforces d*(bar.close - cand) > 0 per exit-economics.ts:451 "
        "(more conservative control than #17456 Python BE20 arming; S1/S1b/S2..S5 disable BE20).",
        "",
        "Reproduce Command:",
        f"  {repro_cmd_single_line}",
        "",
        "--- 1. ADDITIVE COMPOSITION LADDER (v6 $180k ENVELOPE, REAL FEES + 150% SHORT COLLAT + 25% VOL CAP) ---",
    ]
    for bp_key in ("2", "3", "5"):
        lines.append(f"  [slippage = {bp_key} bps/side]")
        for arm in arm_order:
            cr = ladder_grid[bp_key][arm]
            r = cr.replay
            reg = _regime_split(r.daily_pnl)
            d_s0 = r.mean_daily_pnl_usd - ladder_grid[bp_key]["S0"].replay.mean_daily_pnl_usd
            lines.append(
                f"    {arm:6s}: ${r.mean_daily_pnl_usd:+7.2f}/d (tot ${r.total_pnl_usd:+9.2f} dS0={d_s0:+7.2f}/d "
                f"Sh={r.sharpe:+5.2f} DD=${r.max_drawdown_usd:7.2f} N={r.trade_count:3d} WR={r.win_rate:.3f} "
                f"exB=${r.ex_best_day_mean_usd:+6.2f}/d) [chop={reg['chop']['meanDailyUsd']:+.1f} "
                f"bull={reg['bull']['meanDailyUsd']:+.1f}]"
            )

    lines.extend(["", "--- 2. MARGINAL CONTRIBUTIONS & SELECTION RATIONALE (@2BP) ---"])
    for pair_key, md in marginal_deltas.items():
        lines.append(
            f"  {pair_key:12s}: dDaily=${md['deltaDailyUsd']:+7.2f}/d  dSh={md['deltaSharpe']:+5.2f}  "
            f"dMaxDD=${md['deltaMaxDrawdownUsd']:+8.2f}"
        )
    for note in selection_notes:
        lines.append(f"  * {note}")

    lines.extend(["", "--- 3. LONG_ONLY vs SHORT_ONLY DISCLOSURE (@2BP) ---"])
    for arm in arm_order:
        lo = side_splits[arm]["LONG_ONLY"]
        sh = side_splits[arm]["SHORT_ONLY"]
        lines.append(
            f"  {arm:6s} | LONG: ${lo['meanDailyUsd']:+7.2f}/d (Sh={lo['sharpe']:+5.2f}, N={lo['trades']:3d}) "
            f"| SHORT: ${sh['meanDailyUsd']:+7.2f}/d (Sh={sh['sharpe']:+5.2f}, N={sh['trades']:3d})"
        )

    lines.extend(["", f"--- 4. #17457 EXECUTION PHYSICS & SENSITIVITY ON {best_v6_arm} ---"])
    ac = metrics["reliabilityImpact"]["adaptiveCollarAudit"]
    lines.append(
        f"  Stop-collar breaches ({best_v6_arm} @2bp, N_stops={ac['selectedArmStopExits']}): "
        f"fixed 20bp={ac['fixed20bpCollarBreaches']} vs adaptive [8,35]bp={ac['adaptiveCollarBreaches']}"
    )
    lines.append(
        f"  Bar-level passive timed exits on {best_v6_arm} @2bp: "
        f"{ac['passiveOnSelectedPassiveFills']}/{ac['passiveOnSelectedTimedExits']} passive fills, "
        f"delta=${ac['passiveOnSelectedDeltaDailyUsd']:+.2f}/d"
    )
    for bp_key in ("2", "3", "5"):
        ps = passive_sensitivity[bp_key]
        lines.append(
            f"  slip={bp_key}bp | bar_passive=${ps['bar_level_passive']['meanDailyUsd']:+.2f}/d | "
            f"+0.92bp=${ps['bonus_0.92bp']['meanDailyUsd']:+.2f}/d | "
            f"+1.86bp=${ps['bonus_1.86bp']['meanDailyUsd']:+.2f}/d | "
            f"+3.73bp=${ps['bonus_3.73bp']['meanDailyUsd']:+.2f}/d"
        )

    lines.extend(
        [
            "",
            (
                f"--- 5. DISCLOSED S6_v7 Reg-T 4x SCALING ({best_v6_arm}, "
                f"simulated 4x BP=${simulated_regt_bp_usd:,.2f}) ---"
            ),
        ]
    )
    for g_key in ("2.5x", "3.0x", "3.5x"):
        for bp_key in ("2", "3", "5"):
            sr = leveraged_scaling[g_key][bp_key]
            lines.append(
                f"  {g_key} @ {bp_key}bp: ${sr['meanDailyUsd']:+7.2f}/d (Sh={sr['sharpe']:+5.2f} "
                f"DD=${sr['maxDrawdownUsd']:8.2f} peakGross=${sr['peakGrossUsd']:9,.0f} "
                f"BPutil={sr['peakBpUtilizationPct']:5.1f}% shortCollat=${sr['peakShortCollateralUsd']:9,.0f})"
            )

    lines.extend(
        [
            "",
            f"--- 6. ANTI-OVERFITTING AUDIT ({best_v6_arm} vs S0 @2BP) ---",
            f"  cal_only OOS      : Brier={_fmt_opt(cal_only_fit.cal_brier)} "
            f"LL={_fmt_opt(cal_only_fit.cal_logloss)} ECE={_fmt_opt(cal_only_fit.cal_ece)} "
            f"AUC={_fmt_opt(cal_only_fit.cal_auc)}",
            f"  2-DOF vs 4-DOF S2 : cal_only=${ladder_grid['2']['S2'].replay.mean_daily_pnl_usd:+.2f}/d "
            f"(Sh={ladder_grid['2']['S2'].replay.sharpe:+.2f}) vs "
            f"cal_gap_qqq=${s2_4dof_2bp.replay.mean_daily_pnl_usd:+.2f}/d "
            f"(Sh={s2_4dof_2bp.replay.sharpe:+.2f})",
            f"  LOSO min (v6)     : drop {loso_best['minSymbol']} -> ${loso_best['minTotalUsd']:+,.2f} "
            f"(${loso_best['minDailyUsd']:+,.2f}/d)",
            f"  LOSO min (v7 3.0x): drop {s6_30_loso['minSymbol']} -> ${s6_30_loso['minTotalUsd']:+,.2f} "
            f"(${s6_30_loso['minDailyUsd']:+,.2f}/d)",
            f"  Ex-best-day (v6)  : ${cand_2.replay.ex_best_day_total_usd:+,.2f} "
            f"(${cand_2.replay.ex_best_day_mean_usd:+.2f}/d)",
            f"  Block bootstrap   : P(>0)={boot_best['pPositive']:.4f} "
            f"CI95=[${boot_best['ci95LowUsd']:+.2f}, ${boot_best['ci95HighUsd']:+.2f}] ({n_bootstrap} draws)",
            f"  Permutation test  : p={perm_best['pValue']:.4f} "
            f"(obs=${perm_best['observedTotalUsd']:+,.2f} vs perm=${perm_best['permMeanUsd']:+,.2f}, "
            f"{n_permutations} draws)",
            f"  CSCV PBO          : 2-arm(S=10)={_fmt_opt(cscv_2arm_s10['pbo'])} "
            f"2-arm(S=8)={_fmt_opt(cscv_2arm_s8['pbo'])} "
            f"full-ladder(S=10)={_fmt_opt(cscv_full_s10['pbo'])} "
            f"full-ladder(S=8)={_fmt_opt(cscv_full_s8['pbo'])}",
            "  Gates:",
        ]
    )
    for gname, passed in gates.items():
        lines.append(f"    [{'PASS' if passed else 'FAIL'}] {gname}")

    lines.extend(
        [
            "",
            "--- 7. FROZEN MINIMAL-DOF v55 PROTOCOL BLUEPRINT ---",
            json.dumps(v55_blueprint, indent=2),
            "",
            f"VERDICT: {verdict}",
        ]
    )
    return "\n".join(lines) + "\n", metrics


def main(argv: Sequence[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="W2-FULLSTACK grand compounding shootout & v55 blueprint.")
    parser.add_argument("--bundle-dir", type=Path, required=True)
    parser.add_argument("--proof-out", type=Path, default=Path("/tmp/jev-proof.txt"))
    parser.add_argument("--metrics-out", type=Path, default=Path("/tmp/jev-metrics.json"))
    parser.add_argument("--branch", type=str, default="codex/jev-cmp-w2-fullstack")
    parser.add_argument("--commit-sha", type=str, default="")
    parser.add_argument("--pr-number", type=int, default=None)
    parser.add_argument("--pr-merged", action="store_true")
    parser.add_argument("--skip-manifest-check", action="store_true")
    parser.add_argument("--warmup-sessions", type=int, default=5)
    parser.add_argument("--confirmation-floor", type=float, default=0.70)
    parser.add_argument("--permutations", type=int, default=1_000)
    parser.add_argument("--bootstrap", type=int, default=10_000)
    parser.add_argument("--seed", type=int, default=42)
    parser.add_argument("--equity-usd", type=float, default=None)
    parser.add_argument("--no-intraday-profit-reuse", action="store_true")
    args = parser.parse_args(argv)

    proof_text, metrics = run_w2_fullstack_study(
        args.bundle_dir,
        branch=args.branch,
        commit_sha=args.commit_sha,
        pr_number=args.pr_number,
        pr_merged=args.pr_merged,
        verify_manifest=not args.skip_manifest_check,
        warmup_sessions=args.warmup_sessions,
        confirmation_floor=args.confirmation_floor,
        n_permutations=args.permutations,
        n_bootstrap=args.bootstrap,
        seed=args.seed,
        equity_usd=args.equity_usd,
        allow_intraday_profit_reuse=not args.no_intraday_profit_reuse,
    )
    args.proof_out.parent.mkdir(parents=True, exist_ok=True)
    args.metrics_out.parent.mkdir(parents=True, exist_ok=True)
    args.proof_out.write_text(proof_text, encoding="utf-8")
    args.metrics_out.write_text(json.dumps(metrics, indent=2, sort_keys=False) + "\n", encoding="utf-8")
    print(f"Wrote {args.proof_out} and {args.metrics_out} (verdict={metrics['verdict']})")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
