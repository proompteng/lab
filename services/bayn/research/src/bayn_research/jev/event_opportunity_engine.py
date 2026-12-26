"""Causal event-driven intraday opportunity selection and sector propagation engine.

Shadow-only research module for Bayn Jev (`services/bayn/research/src/bayn_research/jev/`).
Replaces bar-only attention shocks with real, timestamped ex-ante public events:
  - SEC EDGAR `8-K` (Item 2.02 earnings and material events), `10-Q`/`10-K`, and foreign `6-K`/`20-F`
    filings aligned strictly on `acceptanceDateTime` in `America/New_York`.
  - Official scheduled Federal Reserve FOMC statement releases (`14:00:00 ET`).

Evaluates opportunity selection, sector propagation, matched non-event and time-shifted
placebo controls, drift-matched benchmarks, and hindsight ceilings at fixed current
Account #1 capital (`$93,005.28`, `1.0x` gross cap, `150%` short collateral, no leverage
expansion) across all 5 feed-separated Bayn panels:
  1. `DEV_SIP_5M_2016_2023` (2,012 sessions, 59 symbols, bounded first gzip member)
  2. `DEV_SIP_1M_2024_2025` (502 sessions, 21 symbols, strictly < 2026-01-01)
  3. `OOT_SIP_1M_2026` (227 sessions, 21 symbols, 2026-01-01..2026-11-25)
  4. `LIVE_IEX_1M_SPREAD_2026` (83 sessions, 22 symbols + observed 1m spreads on 67 dates)
  5. `LIVE_HFT_5S_QUOTE_2026` (23 quote-covered sessions, 5s top-of-book crossing & latency)

Safety invariants:
  - Strictly research/shadow-only: `SHADOW_ONLY = True`, `AUTHORIZED_FOR_EXECUTION = False`.
  - Never submits orders, reads credentials, accesses databases, or modifies live policies.
  - Enforces unconditional `DEV_CUTOFF_DATE = "2026-12-24"` and point-in-time symbol masking
    (`META < 2022-06-09`, `COHR < 2022-07-01`, `SNDK < 2025-02-24`).
"""

from __future__ import annotations

import argparse
import bisect
import datetime as dt
import gzip
import hashlib
import io
import json
import math
import re
import time
import zlib
from collections import Counter, defaultdict
from collections.abc import Iterable, Mapping, Sequence
from dataclasses import asdict, dataclass, replace
from pathlib import Path
from typing import Any, Literal
from urllib.error import HTTPError, URLError
from urllib.request import Request, urlopen
from zoneinfo import ZoneInfo

import numpy as np

from bayn_research.jev.hft_ofi_microstructure import (
    HftQuoteBucket5s,
    HftTradeBucket5s,
    _compute_cscv_pbo_metric,
    _session_open_utc_ms,
)
from bayn_research.jev.jev_metalabel_calibration import (
    MinuteBar,
    load_iex_bars,
    load_jev_receipts,
)
from bayn_research.jev.rolling_xenon_economics import (
    calculate_historical_regulatory_fees,
    circular_block_bootstrap_ci,
    deflated_sharpe_ratio,
    load_hft_5s_panels_for_dates,
    paired_block_sign_flip_p,
)
from bayn_research.jev.study_io import read_evidence, write_verified

# ---------------------------------------------------------------------------
# Constants, safety boundaries, and sector propagation graph
# ---------------------------------------------------------------------------

NY_TZ = ZoneInfo("America/New_York")
UTC = dt.UTC

SCHEMA_VERSION_CATALOG = "bayn.jev-event-catalog.v1"
SCHEMA_VERSION_REPORT = "bayn.jev-event-opportunity-report.v1"

DEFAULT_EQUITY_USD = 93_005.28
DEV_CUTOFF_DATE = "2026-12-24"
SHADOW_ONLY = True
AUTHORIZED_FOR_EXECUTION = False

DEFAULT_COMPOUND_VAULT = Path("/var/cache/agents-shared/bayn/jev-compound-v1")
DEFAULT_HFT_VAULT = Path("/var/cache/agents-shared/bayn/jev-hft-pack-v1")
HFT_MISSING_QUOTE_DATE = "2026-12-04"

EXPECTED_COMPOUND_MANIFEST_SHA256 = "e5fcd1adc2f1e1c9e3fc6b9341780127ec5e5cdd1d9c56968a95cebe01a2cd17"
EXPECTED_HFT_MANIFEST_SHA256 = "28e2d5c81a1f7f890e2db52a13e3552bfa4e51d3931f872e2e0a48ffc6b688ee"

SEC_USER_AGENT = "ProomptengLabResearch research@proompteng.ai"
SEC_RATE_LIMIT_INTERVAL_S = 1.0 / 5.5  # <= 6 req/s well within SEC fair-access policy
SEC_MAX_RESPONSE_BYTES = 64_000_000
MATERIAL_8K_ITEMS: frozenset[str] = frozenset({"1.01", "1.02", "2.01", "2.05", "2.06", "5.02", "7.01", "8.01"})

COST_TIERS_BPS: tuple[float, ...] = (0.0, 2.0, 3.0, 5.0, 10.0)
HEADLINE_COST_BPS = 3.0
BPS_SCALE = 10_000.0
BOOTSTRAP_DRAWS = 2_000
BOOTSTRAP_BLOCK_LEN = 5
BOOTSTRAP_SEED = 20261226

# Point-in-time symbol eligibility start dates (masking ticker changes / mergers / spinoffs).
SYMBOL_ELIGIBLE_START_DATES: dict[str, str] = {
    "META": "2022-06-09",  # FB -> META ticker change
    "COHR": "2022-07-01",  # II-VI / Coherent merger continuity
    "SNDK": "2025-02-24",  # WDC spinoff
}

EventSource = Literal["SEC_EDGAR", "FOMC"]
EventType = Literal[
    "EARNINGS_8K_202",
    "PERIODIC_10QK",
    "FOREIGN_6K",
    "MATERIAL_8K",
    "FOMC_STATEMENT",
]
TimingBucket = Literal["OVERNIGHT_PRE_OPEN", "INTRADAY_RTH"]

EVENT_SECTOR_MAP: dict[str, str] = {
    # Semiconductors & optical/memory supply chain
    "NVDA": "SEMICONDUCTORS",
    "AVGO": "SEMICONDUCTORS",
    "AMD": "SEMICONDUCTORS",
    "MU": "SEMICONDUCTORS",
    "INTC": "SEMICONDUCTORS",
    "MRVL": "SEMICONDUCTORS",
    "SMH": "SEMICONDUCTORS",
    "TSM": "SEMICONDUCTORS",
    "ASML": "SEMICONDUCTORS",
    "AMAT": "SEMICONDUCTORS",
    "LRCX": "SEMICONDUCTORS",
    "KLAC": "SEMICONDUCTORS",
    "ARM": "SEMICONDUCTORS",
    "SMCI": "SEMICONDUCTORS",
    "COHR": "SEMICONDUCTORS",
    "CRDO": "SEMICONDUCTORS",
    "LITE": "SEMICONDUCTORS",
    "WDC": "SEMICONDUCTORS",
    "SNDK": "SEMICONDUCTORS",
    # Megacap tech, cloud, SaaS, AI platform
    "MSFT": "MEGACAP_CLOUD_AI",
    "GOOGL": "MEGACAP_CLOUD_AI",
    "AMZN": "MEGACAP_CLOUD_AI",
    "META": "MEGACAP_CLOUD_AI",
    "AAPL": "MEGACAP_CLOUD_AI",
    "NFLX": "MEGACAP_CLOUD_AI",
    "ORCL": "MEGACAP_CLOUD_AI",
    "NOW": "MEGACAP_CLOUD_AI",
    "SNOW": "MEGACAP_CLOUD_AI",
    "CRWD": "MEGACAP_CLOUD_AI",
    "PANW": "MEGACAP_CLOUD_AI",
    "NET": "MEGACAP_CLOUD_AI",
    "PLTR": "MEGACAP_CLOUD_AI",
    "ANET": "MEGACAP_CLOUD_AI",
    "APP": "MEGACAP_CLOUD_AI",
    "SHOP": "MEGACAP_CLOUD_AI",
    "SPOT": "MEGACAP_CLOUD_AI",
    "UBER": "MEGACAP_CLOUD_AI",
    # Auto / EV discretionary
    "TSLA": "AUTO_EV_DISCRETIONARY",
    "XLY": "AUTO_EV_DISCRETIONARY",
    # Crypto / Fintech
    "COIN": "CRYPTO_FINTECH",
    "HOOD": "CRYPTO_FINTECH",
    "MSTR": "CRYPTO_FINTECH",
    "SOFI": "CRYPTO_FINTECH",
    # Power / datacenter infrastructure
    "CEG": "POWER_INFRA",
    "VST": "POWER_INFRA",
    "VRT": "POWER_INFRA",
    # Broad index / sector ETFs
    "QQQ": "BROAD_INDEX",
    "SPY": "BROAD_INDEX",
    "IWM": "BROAD_INDEX",
    "XLK": "BROAD_INDEX",
    "XLF": "BROAD_INDEX",
    "XLE": "BROAD_INDEX",
    "XLI": "BROAD_INDEX",
    "XLV": "BROAD_INDEX",
    "XBI": "BROAD_INDEX",
    "ARKK": "BROAD_INDEX",
    "GLD": "BROAD_INDEX",
    "TLT": "BROAD_INDEX",
    "IEF": "BROAD_INDEX",
    "USO": "BROAD_INDEX",
}

SECTOR_BENCHMARK_ETF: dict[str, str] = {
    "SEMICONDUCTORS": "SMH",
    "MEGACAP_CLOUD_AI": "QQQ",
    "AUTO_EV_DISCRETIONARY": "XLY",
    "CRYPTO_FINTECH": "QQQ",
    "POWER_INFRA": "XLI",
    "BROAD_INDEX": "SPY",
}

ETF_SYMBOLS: frozenset[str] = frozenset(
    {
        "ARKK",
        "GLD",
        "IEF",
        "IWM",
        "QQQ",
        "SMH",
        "SPY",
        "TLT",
        "USO",
        "XBI",
        "XLE",
        "XLF",
        "XLI",
        "XLK",
        "XLV",
        "XLY",
    }
)

SIP59_SYMBOLS: tuple[str, ...] = (
    "AAPL",
    "AMAT",
    "AMD",
    "AMZN",
    "ANET",
    "APP",
    "ARKK",
    "ARM",
    "ASML",
    "AVGO",
    "CEG",
    "COHR",
    "COIN",
    "CRDO",
    "CRWD",
    "GLD",
    "GOOGL",
    "HOOD",
    "IEF",
    "INTC",
    "IWM",
    "KLAC",
    "LITE",
    "LRCX",
    "META",
    "MRVL",
    "MSFT",
    "MSTR",
    "MU",
    "NET",
    "NFLX",
    "NOW",
    "NVDA",
    "ORCL",
    "PANW",
    "PLTR",
    "QQQ",
    "SHOP",
    "SMCI",
    "SMH",
    "SNOW",
    "SOFI",
    "SPOT",
    "SPY",
    "TLT",
    "TSLA",
    "TSM",
    "UBER",
    "USO",
    "VRT",
    "VST",
    "WDC",
    "XBI",
    "XLE",
    "XLF",
    "XLI",
    "XLK",
    "XLV",
    "XLY",
)

BAYN21_SYMBOLS: tuple[str, ...] = (
    "AAPL",
    "AMD",
    "AMZN",
    "AVGO",
    "COHR",
    "GOOGL",
    "INTC",
    "IWM",
    "LITE",
    "META",
    "MRVL",
    "MSFT",
    "MU",
    "NFLX",
    "NVDA",
    "QQQ",
    "SMH",
    "SNDK",
    "SPY",
    "TSLA",
    "WDC",
)

IEX22_SYMBOLS: tuple[str, ...] = tuple(sorted({*BAYN21_SYMBOLS, "CRDO"}))

TRADABLE_ARMS: tuple[str, ...] = (
    "E1_OWN_EARNINGS_CONT",
    "E2_OWN_EARNINGS_FADE",
    "E3_SECTOR_PROP_CONT",
    "E4_SECTOR_PROP_HEDGED",
    "E5_INTRADAY_8K_SHOCK",
    "E6_FOMC_POST1400_DRIFT",
    "E7_EVENT_COMPOSITE_SELECT",
)
CONTROL_ARMS: tuple[str, ...] = (
    "C1_NON_EVENT_SHOCK_MATCHED",
    "C2_SHIFTED_EVENT_PLACEBO",
    "C3_DRIFT_MATCHED_BENCHMARK",
)
ORACLE_ARMS: tuple[str, ...] = ("O1_HINDSIGHT_EVENT_CEILING",)
ALL_ARMS: tuple[str, ...] = (*TRADABLE_ARMS, *CONTROL_ARMS, *ORACLE_ARMS)

# Scheduled 2-day FOMC statement release dates (day 2, 14:00:00 ET) audited fallback only.
# Primary source is live fetch from federalreserve.gov; this list is only used if HTML parsing
# fails and is explicitly tagged in catalog provenance.
_AUDITED_FOMC_DATES_FALLBACK: tuple[str, ...] = (
    "2016-01-27",
    "2016-03-16",
    "2016-04-27",
    "2016-06-15",
    "2016-07-27",
    "2016-09-21",
    "2016-11-02",
    "2016-12-14",
    "2017-02-01",
    "2017-03-15",
    "2017-05-03",
    "2017-06-14",
    "2017-07-26",
    "2017-09-20",
    "2017-11-01",
    "2017-12-13",
    "2018-01-31",
    "2018-03-21",
    "2018-05-02",
    "2018-06-13",
    "2018-08-01",
    "2018-09-26",
    "2018-11-08",
    "2018-12-19",
    "2019-01-30",
    "2019-03-20",
    "2019-05-01",
    "2019-06-19",
    "2019-07-31",
    "2019-09-18",
    "2019-10-30",
    "2019-12-11",
    "2020-01-29",
    "2020-03-18",
    "2020-04-29",
    "2020-06-10",
    "2020-07-29",
    "2020-09-16",
    "2020-11-05",
    "2020-12-16",
    "2021-01-27",
    "2021-03-17",
    "2021-04-28",
    "2021-06-16",
    "2021-07-28",
    "2021-09-22",
    "2021-11-03",
    "2021-12-15",
    "2022-01-26",
    "2022-03-16",
    "2022-05-04",
    "2022-06-15",
    "2022-07-27",
    "2022-09-21",
    "2022-11-02",
    "2022-12-14",
    "2023-02-01",
    "2023-03-22",
    "2023-05-03",
    "2023-06-14",
    "2023-07-26",
    "2023-09-20",
    "2023-11-01",
    "2023-12-13",
    "2024-01-31",
    "2024-03-20",
    "2024-05-01",
    "2024-06-12",
    "2024-07-31",
    "2024-09-18",
    "2024-11-07",
    "2024-12-18",
    "2025-01-29",
    "2025-03-19",
    "2025-05-07",
    "2025-06-18",
    "2025-07-30",
    "2025-09-17",
    "2025-10-29",
    "2025-12-10",
    "2026-01-28",
    "2026-03-18",
    "2026-04-29",
    "2026-06-17",
    "2026-07-29",
    "2026-09-16",
    "2026-10-28",
    "2026-12-09",
)

_MONTH_NUM: dict[str, int] = {
    "jan": 1,
    "january": 1,
    "feb": 2,
    "february": 2,
    "mar": 3,
    "march": 3,
    "apr": 4,
    "april": 4,
    "may": 5,
    "jun": 6,
    "june": 6,
    "jul": 7,
    "july": 7,
    "aug": 8,
    "august": 8,
    "sep": 9,
    "sept": 9,
    "september": 9,
    "oct": 10,
    "october": 10,
    "nov": 11,
    "november": 11,
    "dec": 12,
    "december": 12,
}


# ---------------------------------------------------------------------------
# Data models
# ---------------------------------------------------------------------------


@dataclass(frozen=True)
class EventRecord:
    """Single immutable ex-ante public event record with verified timestamp provenance."""

    event_id: str
    source: EventSource
    symbol: str
    cik: str | None
    sector: str
    event_type: EventType
    form: str
    items: tuple[str, ...]
    filing_date: str
    acceptance_utc: str | None
    acceptance_utc_ms: int | None


@dataclass(frozen=True)
class EventCatalog:
    """Serializable, SHA-256 verifiable catalog of ex-ante public events."""

    schema_version: str
    cutoff_date: str
    created_at_utc: str
    sources: dict[str, str]
    symbol_ciks: dict[str, str]
    events: tuple[EventRecord, ...]


@dataclass(frozen=True)
class AlignedEvent:
    """Strictly causal mapping of an `EventRecord` onto an exchange session and bar."""

    event: EventRecord
    effective_session_date: str
    timing_bucket: TimingBucket
    acceptance_et_iso: str | None
    eligible_minute_et: int
    is_after_prior_close: bool


@dataclass(frozen=True)
class EventSessionData:
    """Single RTH session of OHLCV+VWAP bars (1m or 5m resolution)."""

    date: str
    total_minutes: int
    bar_minutes: int
    bars_by_sym: dict[str, dict[int, MinuteBar]]


@dataclass(frozen=True)
class EventEngineConfig:
    """Configuration for causal opportunity selection and portfolio replay."""

    equity_usd: float = DEFAULT_EQUITY_USD
    max_gross_weight: float = 1.0
    max_concurrent_positions: int = 3
    max_same_dir_per_sector: int = 2
    short_collateral_ratio: float = 1.5
    prior_bar_volume_cap: float = 0.05
    flatten_before_close_minutes: int = 5
    cost_bps_per_side: float = HEADLINE_COST_BPS
    decision_latency_seconds: int = 60
    open_confirm_minutes: int = 15
    intraday_cutoff_minutes_before_close: int = 30
    own_cont_min_gap_bps: float = 150.0
    own_cont_min_rvol: float = 1.5
    own_fade_min_gap_bps: float = 250.0
    sector_leader_min_shock_bps: float = 200.0
    sector_peer_max_gap_ratio: float = 0.70
    sector_peer_min_align_bps: float = -25.0
    intraday_8k_min_bar_ret_bps: float = 40.0
    intraday_8k_min_rvol: float = 2.0
    fomc_min_move_bps: float = 25.0
    stop_min_bps: float = 50.0
    stop_max_bps: float = 250.0
    stop_range_mult: float = 1.5
    target_rr: float | None = None
    max_spread_bps_cap: float | None = None
    spread_field: Literal["fixed", "median_half", "p75_half"] = "fixed"
    hft_entry_latency_ms: int = 5_000
    hft_max_spread_bps: float = 25.0


@dataclass(frozen=True)
class EventSelectionDecision:
    """Shadow-only decision emitted by the event opportunity engine."""

    session_date: str
    arm_name: str
    symbol: str
    direction: int
    decision_minute_et: int
    entry_minute_et: int
    event_id: str
    event_source: str
    event_type: str
    catalyst_symbol: str
    event_acceptance_utc: str | None
    causality_lag_seconds: float | None
    signal_score_bps: float
    stop_distance_bps: float
    target_distance_bps: float | None
    shadow_only: bool = SHADOW_ONLY
    authorized_for_execution: bool = AUTHORIZED_FOR_EXECUTION


@dataclass(frozen=True)
class EventTradeRecord:
    """Executed simulated trade record paying fees, friction, and participation caps."""

    session_date: str
    arm_name: str
    symbol: str
    direction: int
    event_id: str
    event_type: str
    catalyst_symbol: str
    decision_minute_et: int
    entry_minute_et: int
    exit_minute_et: int
    shares: int
    entry_price: float
    exit_price: float
    notional_usd: float
    turnover_usd: float
    gross_pnl_usd: float
    fees_usd: float
    slippage_cost_usd: float
    net_pnl_usd: float
    exit_reason: str
    observed_spread_bps: float | None = None
    quote_crossed: bool = False
    is_hindsight_oracle: bool = False


@dataclass(frozen=True)
class ArmReplayResult:
    """Complete chronological replay output for one arm on one panel."""

    panel_name: str
    arm_name: str
    dates: tuple[str, ...]
    daily_gross: dict[str, float]
    daily_turnover: dict[str, float]
    daily_fees: dict[str, float]
    daily_observed_slip: dict[str, float]
    decisions: tuple[EventSelectionDecision, ...]
    trades: tuple[EventTradeRecord, ...]
    active_event_dates: frozenset[str]
    rejections: dict[str, int]
    peak_concurrent_positions: int
    peak_gross_weight: float
    peak_bp_utilization_pct: float
    is_hindsight_oracle: bool = False
    uses_observed_spread: bool = False

    def daily_net_series(self, cost_bps_per_side: float) -> list[float]:
        if self.uses_observed_spread:
            return [self.daily_gross[d] - self.daily_fees[d] - self.daily_observed_slip[d] for d in self.dates]
        rate = cost_bps_per_side / BPS_SCALE
        return [self.daily_gross[d] - self.daily_fees[d] - self.daily_turnover[d] * rate for d in self.dates]


# ---------------------------------------------------------------------------
# Symbol masking & exact timestamp parsing helpers
# ---------------------------------------------------------------------------


def is_symbol_eligible(symbol: str, session_date: str) -> bool:
    """Return True iff `symbol` is point-in-time eligible on `session_date`."""
    start = SYMBOL_ELIGIBLE_START_DATES.get(symbol.upper())
    if start is not None and session_date < start:
        return False
    return session_date <= DEV_CUTOFF_DATE


def normalize_sec_items(raw_items: Any) -> tuple[str, ...]:
    """Normalize SEC EDGAR `items` field across both list and comma-delimited string forms."""
    if raw_items is None:
        return ()
    tokens: list[str] = []
    if isinstance(raw_items, str):
        parts = raw_items.split(",")
    elif isinstance(raw_items, Iterable) and not isinstance(raw_items, (bytes, bytearray, Mapping)):
        parts = [str(p) for p in raw_items]
    else:
        return ()
    for part in parts:
        clean = str(part).strip()
        if clean:
            tokens.append(clean)
    return tuple(dict.fromkeys(tokens))


def parse_acceptance_timestamp(raw_acceptance: str | None) -> tuple[str | None, int | None, dt.datetime | None]:
    """Parse SEC EDGAR `acceptanceDateTime` to `(utc_iso, utc_ms, et_datetime)`.

    Handles:
      - ISO-8601 UTC (`2026-11-17T21:20:51.000Z`) or explicit timezone offset
      - Legacy 14-digit EDGAR timestamps (`YYYYMMDDHHMMSS`, interpreted in `America/New_York`)
      - Missing or malformed timestamps fail closed returning `(None, None, None)`
    """
    raw = (raw_acceptance or "").strip()
    if not raw:
        return None, None, None

    parsed_utc: dt.datetime | None = None
    if len(raw) == 14 and raw.isdigit():
        try:
            parsed_et = dt.datetime(
                int(raw[0:4]),
                int(raw[4:6]),
                int(raw[6:8]),
                int(raw[8:10]),
                int(raw[10:12]),
                int(raw[12:14]),
                tzinfo=NY_TZ,
            )
            parsed_utc = parsed_et.astimezone(UTC)
        except ValueError:
            return None, None, None
    elif "T" in raw:
        iso = raw[:-1] + "+00:00" if raw.endswith("Z") else raw
        try:
            parsed = dt.datetime.fromisoformat(iso)
            parsed_utc = parsed.replace(tzinfo=UTC) if parsed.tzinfo is None else parsed.astimezone(UTC)
        except ValueError:
            return None, None, None
    else:
        return None, None, None

    utc_ms = round(parsed_utc.timestamp() * 1000.0)
    utc_iso = parsed_utc.isoformat(timespec="milliseconds").replace("+00:00", "Z")
    return utc_iso, utc_ms, parsed_utc.astimezone(NY_TZ)


def classify_sec_form(form: str, items: Sequence[str]) -> EventType | None:
    """Classify an SEC filing into our event taxonomy, or return None if irrelevant."""
    upper = form.strip().upper()
    if upper == "8-K":
        item_set = set(items)
        if "2.02" in item_set:
            return "EARNINGS_8K_202"
        if item_set & MATERIAL_8K_ITEMS:
            return "MATERIAL_8K"
        return None
    if upper in ("10-Q", "10-K"):
        return "PERIODIC_10QK"
    if upper in ("6-K", "20-F"):
        return "FOREIGN_6K"
    return None


def _is_nyse_early_close(iso_date: str) -> bool:
    """Return True for standard NYSE 13:00 ET half-days."""
    try:
        d = dt.date.fromisoformat(iso_date)
    except ValueError:
        return False
    wd = d.weekday()
    if d.month == 7 and d.day == 3 and wd < 4:
        return True
    if d.month == 12 and d.day == 24 and wd < 4:
        return True
    return d.month == 11 and wd == 4 and 23 <= d.day <= 29


# ---------------------------------------------------------------------------
# Ex-ante SEC EDGAR & Federal Reserve FOMC ingestion + caching
# ---------------------------------------------------------------------------


class _RateLimitedHttpClient:
    """Simple rate-limited HTTP GET client with gzip decoding and bounded retries."""

    def __init__(self, user_agent: str = SEC_USER_AGENT, min_interval_s: float = SEC_RATE_LIMIT_INTERVAL_S) -> None:
        self._user_agent = user_agent
        self._min_interval_s = min_interval_s
        self._last_req = 0.0

    def get_bytes(self, url: str, *, timeout_s: float = 20.0, accept_gzip: bool = True) -> bytes:
        headers = {"User-Agent": self._user_agent}
        if accept_gzip:
            headers["Accept-Encoding"] = "gzip"
        req = Request(url, headers=headers)
        for attempt in range(3):
            wait = self._min_interval_s - (time.monotonic() - self._last_req)
            if wait > 0:
                time.sleep(wait)
            self._last_req = time.monotonic()
            try:
                with urlopen(req, timeout=timeout_s) as resp:
                    raw = resp.read(SEC_MAX_RESPONSE_BYTES + 1)
                    if resp.headers.get("Content-Encoding") == "gzip":
                        with gzip.GzipFile(fileobj=io.BytesIO(raw)) as dec:
                            raw = dec.read(SEC_MAX_RESPONSE_BYTES + 1)
                if len(raw) > SEC_MAX_RESPONSE_BYTES:
                    raise ValueError(f"Response exceeds size limit for {url}")
                return raw
            except HTTPError as exc:
                if exc.code not in (429, 500, 502, 503, 504) or attempt == 2:
                    raise
                retry_after = exc.headers.get("Retry-After", "")
                delay = int(retry_after) if retry_after.isdigit() else 2**attempt
                if delay > 30:
                    raise
                time.sleep(delay)
            except (URLError, TimeoutError, ConnectionError):
                if attempt == 2:
                    raise
                time.sleep(2**attempt)
        raise AssertionError("HTTP retry loop exhausted")

    def get_json(self, url: str) -> Any:
        return json.loads(self.get_bytes(url).decode("utf-8"))


def _extract_events_from_submission_block(
    symbol: str,
    cik: str,
    block: Mapping[str, Any],
    *,
    start_date: str,
    cutoff_date: str,
) -> list[EventRecord]:
    forms = block.get("form", ())
    filing_dates = block.get("filingDate", ())
    acceptances = block.get("acceptanceDateTime", ())
    accessions = block.get("accessionNumber", ())
    items_col = block.get("items", ())
    sector = EVENT_SECTOR_MAP.get(symbol, "BROAD_INDEX")
    records: list[EventRecord] = []

    n = len(forms)
    for i in range(n):
        fdate = str(filing_dates[i]).strip() if i < len(filing_dates) else ""
        if not fdate or fdate < start_date or fdate > cutoff_date:
            continue
        form = str(forms[i]).strip().upper()
        raw_items = items_col[i] if i < len(items_col) else ()
        items = normalize_sec_items(raw_items)
        event_type = classify_sec_form(form, items)
        if event_type is None:
            continue
        raw_acc = str(acceptances[i]).strip() if i < len(acceptances) and acceptances[i] else None
        acc_utc_iso, acc_utc_ms, acc_et = parse_acceptance_timestamp(raw_acc)
        if acc_et is not None and acc_et.date().isoformat() > cutoff_date:
            continue
        acc_num = str(accessions[i]).strip() if i < len(accessions) else f"{fdate}-{i}"
        event_id = f"SEC:{symbol}:{acc_num}"
        records.append(
            EventRecord(
                event_id=event_id,
                source="SEC_EDGAR",
                symbol=symbol,
                cik=cik,
                sector=sector,
                event_type=event_type,
                form=form,
                items=items,
                filing_date=fdate,
                acceptance_utc=acc_utc_iso,
                acceptance_utc_ms=acc_utc_ms,
            )
        )
    return records


def parse_fomc_dates_from_html(html_text: str, *, default_year: int | None = None) -> list[str]:
    """Parse scheduled 2-day FOMC statement release dates (day 2) from Federal Reserve HTML."""
    found: set[str] = set()
    # Pattern A: fomccalendars.htm blocks with "fomc-meeting__month" / "fomc-meeting__date"
    year_sections = re.split(r"(\b20\d{2}\s+FOMC\s+Meetings\b)", html_text, flags=re.IGNORECASE)
    if len(year_sections) >= 3:
        for idx in range(1, len(year_sections), 2):
            ym = re.search(r"(20\d{2})", year_sections[idx])
            year = int(ym.group(1)) if ym else default_year
            if year is None:
                continue
            body = year_sections[idx + 1]
            # Strip HTML tags inside meeting blocks
            for match in re.finditer(
                r"fomc-meeting__month[^>]*>\s*<strong>([^<]+)</strong>.*?"
                r"fomc-meeting__date[^>]*>([^<]+)<",
                body,
                flags=re.IGNORECASE | re.DOTALL,
            ):
                month_raw = match.group(1).strip().lower().rstrip(".")
                date_raw = match.group(2).strip()
                # Skip unscheduled notation meetings or notation votes
                if "*" in date_raw and "statement" not in body[match.start() : match.end() + 400].lower():
                    pass
                # Take the second month if meeting spans two months (e.g., "Jan/Feb" or "October/November")
                month_part = month_raw.split("/")[-1].strip().rstrip(".")
                month_num = _MONTH_NUM.get(month_part)
                if month_num is None:
                    continue
                nums = re.findall(r"\d{1,2}", date_raw)
                if not nums:
                    continue
                day_num = int(nums[-1])
                try:
                    found.add(dt.date(year, month_num, day_num).isoformat())
                except ValueError:
                    continue
    # Pattern B: generic "Month D1-D2, YYYY" statement headers for historical pages
    if not found and default_year is not None:
        for m in re.finditer(
            r"(January|February|March|April|May|June|July|August|September|October|November|December)"
            r"\s+(\d{1,2})\s*[-\u2013]\s*(?:(January|February|March|April|May|June|July|August|September|October|November|December)\s+)?(\d{1,2}),?\s+(20\d{2})",
            html_text,
            flags=re.IGNORECASE,
        ):
            m_name = (m.group(3) or m.group(1)).lower()
            month_num = _MONTH_NUM.get(m_name)
            day_num = int(m.group(4))
            yr = int(m.group(5))
            if month_num is not None and yr == default_year:
                try:
                    found.add(dt.date(yr, month_num, day_num).isoformat())
                except ValueError:
                    continue
    return sorted(found)


def fetch_fomc_calendar(
    *,
    start_date: str = "2016-01-01",
    cutoff_date: str = DEV_CUTOFF_DATE,
    valid_session_dates: frozenset[str] | None = None,
    http_client: _RateLimitedHttpClient | None = None,
) -> tuple[list[EventRecord], str]:
    """Fetch official scheduled FOMC statement release timestamps (`14:00:00 ET`)."""
    client = http_client or _RateLimitedHttpClient()
    parsed_dates: set[str] = set()
    provenance = "federalreserve.gov:fomccalendars.htm"
    try:
        html_cur = client.get_bytes(
            "https://www.federalreserve.gov/monetarypolicy/fomccalendars.htm",
            timeout_s=15.0,
        ).decode("utf-8", "replace")
        parsed_dates.update(parse_fomc_dates_from_html(html_cur))
    except Exception:
        pass

    start_yr = int(start_date[:4])
    end_yr = int(cutoff_date[:4])
    needed_years = [y for y in range(start_yr, end_yr + 1) if not any(d.startswith(f"{y}-") for d in parsed_dates)]
    if needed_years:
        # Check historical year pages for older years not shown on fomccalendars.htm
        for yr in needed_years:
            if yr >= 2021:
                continue
            try:
                hist_html = client.get_bytes(
                    f"https://www.federalreserve.gov/monetarypolicy/fomchistorical{yr}.htm",
                    timeout_s=12.0,
                ).decode("utf-8", "replace")
                parsed_dates.update(parse_fomc_dates_from_html(hist_html, default_year=yr))
            except Exception:
                continue
        if any(not any(d.startswith(f"{y}-") for d in parsed_dates) for y in range(start_yr, end_yr + 1)):
            parsed_dates.update(_AUDITED_FOMC_DATES_FALLBACK)
            provenance = "federalreserve.gov+audited_fallback"
        else:
            provenance = "federalreserve.gov:fomccalendars+historical"

    records: list[EventRecord] = []
    for ds in sorted(parsed_dates):
        if ds < start_date or ds > cutoff_date:
            continue
        if valid_session_dates is not None and ds not in valid_session_dates:
            continue
        d_obj = dt.date.fromisoformat(ds)
        rel_et = dt.datetime(d_obj.year, d_obj.month, d_obj.day, 14, 0, 0, tzinfo=NY_TZ)
        rel_utc = rel_et.astimezone(UTC)
        utc_iso = rel_utc.isoformat(timespec="milliseconds").replace("+00:00", "Z")
        utc_ms = round(rel_utc.timestamp() * 1000.0)
        records.append(
            EventRecord(
                event_id=f"FOMC:{ds}",
                source="FOMC",
                symbol="MACRO_FOMC",
                cik=None,
                sector="BROAD_INDEX",
                event_type="FOMC_STATEMENT",
                form="FOMC",
                items=("14:00ET",),
                filing_date=ds,
                acceptance_utc=utc_iso,
                acceptance_utc_ms=utc_ms,
            )
        )
    return records, provenance


def fetch_sec_edgar_event_catalog(
    symbols: Sequence[str],
    *,
    cutoff_date: str = DEV_CUTOFF_DATE,
    start_date: str = "2015-10-01",
    valid_session_dates: frozenset[str] | None = None,
    cache_path: Path | None = None,
) -> EventCatalog:
    """Fetch (or load cached) SEC EDGAR + FOMC ex-ante event catalog strictly <= `cutoff_date`."""
    if cutoff_date > DEV_CUTOFF_DATE:
        raise ValueError(f"cutoff_date {cutoff_date!r} exceeds canonical dev cutoff {DEV_CUTOFF_DATE!r}")
    if cache_path is not None and cache_path.is_file():
        return load_event_catalog(cache_path)

    client = _RateLimitedHttpClient()
    tickers_json = client.get_json("https://www.sec.gov/files/company_tickers.json")
    ticker_to_cik: dict[str, str] = {
        str(row["ticker"]).upper(): f"{int(row['cik_str']):010d}" for row in tickers_json.values()
    }

    equities = sorted({s.upper() for s in symbols if s.upper() not in ETF_SYMBOLS})
    symbol_ciks: dict[str, str] = {}
    all_events: dict[str, EventRecord] = {}
    missing_tickers: list[str] = []

    for sym in equities:
        cik = ticker_to_cik.get(sym)
        if not cik:
            missing_tickers.append(sym)
            continue
        symbol_ciks[sym] = cik
        sub = client.get_json(f"https://data.sec.gov/submissions/CIK{cik}.json")
        filings_obj = sub.get("filings", {})
        blocks: list[Mapping[str, Any]] = [filings_obj.get("recent", {})]
        for archive in filings_obj.get("files", ()):
            f_from = str(archive.get("filingFrom", ""))
            f_to = str(archive.get("filingTo", ""))
            if f_from <= cutoff_date and f_to >= start_date:
                name = str(archive.get("name", ""))
                if not re.fullmatch(r"CIK\d{10}-submissions-\d+\.json", name):
                    raise ValueError(f"Invalid SEC submissions archive name: {name!r}")
                blocks.append(client.get_json(f"https://data.sec.gov/submissions/{name}"))
        for block in blocks:
            for rec in _extract_events_from_submission_block(
                sym,
                cik,
                block,
                start_date=start_date,
                cutoff_date=cutoff_date,
            ):
                all_events[rec.event_id] = rec

    fomc_events, fomc_prov = fetch_fomc_calendar(
        start_date=max(start_date, "2016-01-01"),
        cutoff_date=cutoff_date,
        valid_session_dates=valid_session_dates,
        http_client=client,
    )
    for rec in fomc_events:
        all_events[rec.event_id] = rec

    ordered_events = tuple(
        sorted(
            all_events.values(),
            key=lambda e: (e.acceptance_utc_ms if e.acceptance_utc_ms is not None else -1, e.filing_date, e.event_id),
        )
    )
    sources = {
        "sec_edgar": "https://data.sec.gov/submissions/CIK{cik}.json",
        "sec_tickers": "https://www.sec.gov/files/company_tickers.json",
        "fomc": fomc_prov,
    }
    if missing_tickers:
        sources["missing_equity_tickers"] = ",".join(missing_tickers)

    catalog = EventCatalog(
        schema_version=SCHEMA_VERSION_CATALOG,
        cutoff_date=cutoff_date,
        created_at_utc=dt.datetime.now(UTC).isoformat(timespec="seconds").replace("+00:00", "Z"),
        sources=sources,
        symbol_ciks=dict(sorted(symbol_ciks.items())),
        events=ordered_events,
    )
    if cache_path is not None:
        save_event_catalog(catalog, cache_path)
    return catalog


def save_event_catalog(catalog: EventCatalog, path: Path) -> str:
    """Persist `EventCatalog` atomically as deterministic gzip JSON and return SHA-256."""
    payload_obj = {
        "schema_version": catalog.schema_version,
        "cutoff_date": catalog.cutoff_date,
        "created_at_utc": catalog.created_at_utc,
        "sources": catalog.sources,
        "symbol_ciks": catalog.symbol_ciks,
        "events": [asdict(e) for e in catalog.events],
    }
    raw_json = json.dumps(payload_obj, sort_keys=True, separators=(",", ":")).encode("utf-8")
    compressed = gzip.compress(raw_json, mtime=0)
    return write_verified(path, compressed, inputs=())


def load_event_catalog(path: Path, *, expected_sha256: str | None = None) -> EventCatalog:
    """Load and verify `EventCatalog` from gzip JSON."""
    compressed, _digest = read_evidence(path, expected_sha256)
    obj = json.loads(gzip.decompress(compressed).decode("utf-8"))
    if obj.get("schema_version") != SCHEMA_VERSION_CATALOG:
        raise ValueError(f"Unexpected event catalog schema: {obj.get('schema_version')!r}")
    events = tuple(
        EventRecord(
            event_id=str(row["event_id"]),
            source=row["source"],
            symbol=str(row["symbol"]),
            cik=row.get("cik"),
            sector=str(row["sector"]),
            event_type=row["event_type"],
            form=str(row["form"]),
            items=tuple(row.get("items", ())),
            filing_date=str(row["filing_date"]),
            acceptance_utc=row.get("acceptance_utc"),
            acceptance_utc_ms=row.get("acceptance_utc_ms"),
        )
        for row in obj.get("events", ())
    )
    return EventCatalog(
        schema_version=obj["schema_version"],
        cutoff_date=str(obj["cutoff_date"]),
        created_at_utc=str(obj["created_at_utc"]),
        sources=dict(obj.get("sources", {})),
        symbol_ciks=dict(obj.get("symbol_ciks", {})),
        events=events,
    )


# ---------------------------------------------------------------------------
# Strictly causal event -> trading session & bar alignment
# ---------------------------------------------------------------------------


def align_events_to_sessions(
    catalog: EventCatalog,
    session_dates: Sequence[str],
    session_close_minutes: Mapping[str, int] | None = None,
    *,
    bar_minutes: int = 1,
    decision_latency_seconds: int = 60,
    flatten_before_close_minutes: int = 5,
    cutoff_date: str = DEV_CUTOFF_DATE,
) -> tuple[AlignedEvent, ...]:
    """Map ex-ante events to exact causal `(effective_session_date, eligible_minute_et)`.

    Causality guarantees:
      - Events with `filing_date > cutoff_date` or `effective_session_date > cutoff_date` are dropped.
      - Events prior to `SYMBOL_ELIGIBLE_START_DATES[symbol]` (META/COHR/SNDK) are dropped.
      - Missing/unparseable `acceptance_utc` fails closed to after-close (next trading session).
      - Filings accepted at or after `close_et` (including 13:00 ET early closes) roll strictly
        to the NEXT trading session as `OVERNIGHT_PRE_OPEN` (`eligible_minute_et = 0`).
      - Weekend/holiday filings roll strictly to the NEXT trading session as `OVERNIGHT_PRE_OPEN`.
      - Intraday RTH filings accepted during `[09:30 ET, close_et - flatten_minutes)` become
        eligible strictly at the next bar boundary AFTER `acceptance + decision_latency_seconds`.
    """
    dates_sorted = tuple(sorted(session_dates))
    if not dates_sorted:
        return ()
    date_to_idx = {d: i for i, d in enumerate(dates_sorted)}
    effective_cutoff = min(cutoff_date, catalog.cutoff_date, DEV_CUTOFF_DATE)
    aligned: list[AlignedEvent] = []

    for event in catalog.events:
        if event.filing_date > effective_cutoff:
            continue
        sym = event.symbol.upper()
        if sym != "MACRO_FOMC" and not is_symbol_eligible(sym, event.filing_date):
            # Still allow if effective session rolls into eligibility? No, fail closed on pre-eligibility filing.
            continue

        _acc_utc_iso, _acc_ms, acc_et = parse_acceptance_timestamp(event.acceptance_utc)
        if acc_et is None:
            # Fail closed: treat unknown timestamp as after-close on filing_date -> next session
            et_date = event.filing_date
            if et_date > effective_cutoff:
                continue
            if et_date in date_to_idx:
                next_idx = date_to_idx[et_date] + 1
            else:
                next_idx = bisect.bisect_right(dates_sorted, et_date)
            if next_idx >= len(dates_sorted):
                continue
            eff_date = dates_sorted[next_idx]
            if eff_date > effective_cutoff or (sym != "MACRO_FOMC" and not is_symbol_eligible(sym, eff_date)):
                continue
            aligned.append(
                AlignedEvent(
                    event=event,
                    effective_session_date=eff_date,
                    timing_bucket="OVERNIGHT_PRE_OPEN",
                    acceptance_et_iso=None,
                    eligible_minute_et=0,
                    is_after_prior_close=True,
                )
            )
            continue

        et_date = acc_et.date().isoformat()
        if et_date > effective_cutoff:
            continue
        acc_et_iso = acc_et.isoformat(timespec="seconds")

        if et_date not in date_to_idx:
            # Weekend or market holiday -> next trading session
            next_idx = bisect.bisect_right(dates_sorted, et_date)
            if next_idx >= len(dates_sorted):
                continue
            eff_date = dates_sorted[next_idx]
            if eff_date > effective_cutoff or (sym != "MACRO_FOMC" and not is_symbol_eligible(sym, eff_date)):
                continue
            aligned.append(
                AlignedEvent(
                    event=event,
                    effective_session_date=eff_date,
                    timing_bucket="OVERNIGHT_PRE_OPEN",
                    acceptance_et_iso=acc_et_iso,
                    eligible_minute_et=0,
                    is_after_prior_close=True,
                )
            )
            continue

        # Trading session date: check time vs [09:30 ET, close_et)
        idx = date_to_idx[et_date]
        if session_close_minutes is not None and et_date in session_close_minutes:
            total_mins = session_close_minutes[et_date]
        else:
            total_mins = 210 if _is_nyse_early_close(et_date) else 390
        open_sec = 9 * 3600 + 30 * 60
        close_sec = open_sec + total_mins * 60
        cur_sec = acc_et.hour * 3600 + acc_et.minute * 60 + acc_et.second

        if cur_sec < open_sec:
            if sym != "MACRO_FOMC" and not is_symbol_eligible(sym, et_date):
                continue
            aligned.append(
                AlignedEvent(
                    event=event,
                    effective_session_date=et_date,
                    timing_bucket="OVERNIGHT_PRE_OPEN",
                    acceptance_et_iso=acc_et_iso,
                    eligible_minute_et=0,
                    is_after_prior_close=False,
                )
            )
        elif cur_sec >= close_sec:
            next_idx = idx + 1
            if next_idx >= len(dates_sorted):
                continue
            eff_date = dates_sorted[next_idx]
            if eff_date > effective_cutoff or (sym != "MACRO_FOMC" and not is_symbol_eligible(sym, eff_date)):
                continue
            aligned.append(
                AlignedEvent(
                    event=event,
                    effective_session_date=eff_date,
                    timing_bucket="OVERNIGHT_PRE_OPEN",
                    acceptance_et_iso=acc_et_iso,
                    eligible_minute_et=0,
                    is_after_prior_close=True,
                )
            )
        else:
            # Strictly intraday RTH filing: action only AFTER acceptance + latency completes a bar.
            elapsed_sec = (cur_sec - open_sec) + max(0, decision_latency_seconds)
            bar_sec = bar_minutes * 60
            # Wait for the next full bar boundary strictly after elapsed_sec
            eligible_min = ((elapsed_sec + bar_sec - 1) // bar_sec) * bar_minutes
            if eligible_min >= total_mins - flatten_before_close_minutes:
                # Too close to close to act intraday; roll conservatively to next session
                next_idx = idx + 1
                if next_idx >= len(dates_sorted):
                    continue
                eff_date = dates_sorted[next_idx]
                if eff_date > effective_cutoff or (sym != "MACRO_FOMC" and not is_symbol_eligible(sym, eff_date)):
                    continue
                aligned.append(
                    AlignedEvent(
                        event=event,
                        effective_session_date=eff_date,
                        timing_bucket="OVERNIGHT_PRE_OPEN",
                        acceptance_et_iso=acc_et_iso,
                        eligible_minute_et=0,
                        is_after_prior_close=True,
                    )
                )
            else:
                if sym != "MACRO_FOMC" and not is_symbol_eligible(sym, et_date):
                    continue
                aligned.append(
                    AlignedEvent(
                        event=event,
                        effective_session_date=et_date,
                        timing_bucket="INTRADAY_RTH",
                        acceptance_et_iso=acc_et_iso,
                        eligible_minute_et=eligible_min,
                        is_after_prior_close=False,
                    )
                )

    return tuple(aligned)


def shift_catalog_for_placebo(
    catalog: EventCatalog,
    session_dates: Sequence[str],
    *,
    shift_sessions: int = -7,
) -> EventCatalog:
    """Create a deterministic time-shifted placebo catalog for negative-control testing."""
    dates_sorted = tuple(sorted(session_dates))
    if not dates_sorted:
        return catalog
    date_to_idx = {d: i for i, d in enumerate(dates_sorted)}
    n = len(dates_sorted)
    shifted_events: list[EventRecord] = []

    for event in catalog.events:
        _acc_utc_iso, _acc_ms, acc_et = parse_acceptance_timestamp(event.acceptance_utc)
        base_date = acc_et.date().isoformat() if acc_et is not None else event.filing_date
        idx = date_to_idx[base_date] if base_date in date_to_idx else bisect.bisect_left(dates_sorted, base_date)
        new_idx = (idx + shift_sessions) % n
        new_date = dates_sorted[new_idx]
        if acc_et is not None:
            nd = dt.date.fromisoformat(new_date)
            new_et = dt.datetime(nd.year, nd.month, nd.day, acc_et.hour, acc_et.minute, acc_et.second, tzinfo=NY_TZ)
            new_utc = new_et.astimezone(UTC)
            new_utc_iso = new_utc.isoformat(timespec="milliseconds").replace("+00:00", "Z")
            new_utc_ms = round(new_utc.timestamp() * 1000.0)
        else:
            new_utc_iso = None
            new_utc_ms = None
        shifted_events.append(
            replace(
                event,
                event_id=f"PLACEBO:{event.event_id}",
                filing_date=new_date,
                acceptance_utc=new_utc_iso,
                acceptance_utc_ms=new_utc_ms,
            )
        )

    return EventCatalog(
        schema_version=catalog.schema_version,
        cutoff_date=catalog.cutoff_date,
        created_at_utc=catalog.created_at_utc,
        sources={**catalog.sources, "placebo_shift_sessions": str(shift_sessions)},
        symbol_ciks=dict(catalog.symbol_ciks),
        events=tuple(shifted_events),
    )


# ---------------------------------------------------------------------------
# Feed-separated market data loaders (all 5 Bayn panels)
# ---------------------------------------------------------------------------


def load_exchange_calendar_map(calendar_path: Path) -> tuple[dict[str, int], dict[str, int], dict[str, int]]:
    """Load exchange calendar JSON (both list format and `{"response": [...]}` format).

    Returns `(open_utc_sec, close_mins, epoch_day0_utc)`.
    """
    raw = json.loads(calendar_path.read_text("utf-8"))
    rows = raw["response"] if isinstance(raw, Mapping) and "response" in raw else raw
    open_utc: dict[str, int] = {}
    close_mins: dict[str, int] = {}
    ep0: dict[str, int] = {}
    for row in rows:
        ds = str(row["date"])
        o_str = str(row["open"])
        c_str = str(row["close"])
        d_obj = dt.date.fromisoformat(ds)
        oh, om = int(o_str[:2]), int(o_str[3:5])
        ch, cm = int(c_str[:2]), int(c_str[3:5])
        open_et = dt.datetime(d_obj.year, d_obj.month, d_obj.day, oh, om, tzinfo=NY_TZ)
        close_et = dt.datetime(d_obj.year, d_obj.month, d_obj.day, ch, cm, tzinfo=NY_TZ)
        open_utc[ds] = int(open_et.timestamp())
        close_mins[ds] = int((close_et - open_et).total_seconds() // 60)
        ep0[ds] = int(dt.datetime(d_obj.year, d_obj.month, d_obj.day, tzinfo=UTC).timestamp())
    return open_utc, close_mins, ep0


def _iter_bounded_first_gzip_member_lines(path: Path) -> Iterable[bytes]:
    """Read lines from the first gzip member only, tolerating trailing non-gzip bytes.

    Required for `alpaca_sip_5m_rth_exact62_20160104_20231229.tsv.gz`, where Python's
    `gzip.open` fails with `BadGzipFile` after member 1 completes.
    """
    decomp = zlib.decompressobj(16 + zlib.MAX_WBITS)
    buf = b""
    with path.open("rb") as fh:
        while not decomp.eof:
            chunk = fh.read(1 << 20)
            if not chunk:
                break
            buf += decomp.decompress(chunk)
            lines = buf.split(b"\n")
            buf = lines.pop()
            yield from lines
    if buf:
        yield buf


def load_sip_5m_sessions(
    sip_5m_path: Path,
    calendar_path: Path,
    *,
    symbols: Sequence[str] = SIP59_SYMBOLS,
) -> list[EventSessionData]:
    """Load 2016-2023 5m SIP sessions using bounded first gzip member."""
    sym_set = frozenset(symbols)
    open_utc, close_mins, ep0 = load_exchange_calendar_map(calendar_path)
    by_date: dict[str, dict[str, dict[int, MinuteBar]]] = defaultdict(lambda: defaultdict(dict))
    header_skipped = False

    for raw in _iter_bounded_first_gzip_member_lines(sip_5m_path):
        if not raw:
            continue
        if not header_skipped:
            header_skipped = True
            if raw.startswith(b"symbol\t"):
                continue
        cols = raw.decode("ascii").split("\t")
        if len(cols) < 9:
            continue
        sym = cols[0]
        if sym not in sym_set:
            continue
        ts = cols[1]
        ds = ts[:10]
        if not is_symbol_eligible(sym, ds):
            continue
        os_ = open_utc.get(ds)
        cm = close_mins.get(ds)
        if os_ is None or cm is None:
            continue
        m = (ep0[ds] + int(ts[11:13]) * 3600 + int(ts[14:16]) * 60 - os_) // 60
        if 0 <= m < cm:
            by_date[ds][sym][m] = MinuteBar(
                open=float(cols[2]),
                high=float(cols[3]),
                low=float(cols[4]),
                close=float(cols[5]),
                volume=float(cols[6]),
                vwap=float(cols[8]),
            )

    return [
        EventSessionData(date=d, total_minutes=close_mins[d], bar_minutes=5, bars_by_sym=dict(by_date[d]))
        for d in sorted(by_date)
    ]


def load_sip_1m_sessions(
    sip_1m_path: Path,
    calendar_path: Path,
    *,
    start_date: str = "2024-01-01",
    end_date_exclusive: str = "2027-01-01",
    symbols: Sequence[str] = BAYN21_SYMBOLS,
) -> list[EventSessionData]:
    """Load 2024-2026 1m SIP sessions within `[start_date, end_date_exclusive)`."""
    sym_set = frozenset(symbols)
    open_utc, close_mins, ep0 = load_exchange_calendar_map(calendar_path)
    by_date: dict[str, dict[str, dict[int, MinuteBar]]] = defaultdict(lambda: defaultdict(dict))
    with gzip.open(sip_1m_path, "rt", encoding="ascii") as fh:
        for line in fh:
            if not line:
                continue
            cols = line.rstrip("\n").split("\t")
            if len(cols) < 8:
                continue
            sym = cols[0]
            if sym not in sym_set:
                continue
            ts = cols[1]
            ds = ts[:10]
            if ds < start_date or ds >= end_date_exclusive:
                continue
            if not is_symbol_eligible(sym, ds):
                continue
            os_ = open_utc.get(ds)
            cm = close_mins.get(ds)
            if os_ is None or cm is None:
                continue
            m = (ep0[ds] + int(ts[11:13]) * 3600 + int(ts[14:16]) * 60 - os_) // 60
            if 0 <= m < cm:
                by_date[ds][sym][m] = MinuteBar(
                    open=float(cols[2]),
                    high=float(cols[3]),
                    low=float(cols[4]),
                    close=float(cols[5]),
                    volume=float(cols[6]),
                    vwap=float(cols[7]),
                )

    return [
        EventSessionData(date=d, total_minutes=close_mins[d], bar_minutes=1, bars_by_sym=dict(by_date[d]))
        for d in sorted(by_date)
    ]


def load_iex_1m_and_spreads(
    iex_1m_path: Path,
    quotes_1m_spreads_path: Path | None = None,
    calendar_path: Path | None = None,
) -> tuple[list[EventSessionData], dict[tuple[str, str, int], tuple[float, float]]]:
    """Load deduplicated live IEX 1m bars plus minute-keyed observed spread observations.

    Returns `(sessions, spread_map)` where `spread_map[(sym, date, minute)] = (median_bps, p75_bps)`.
    """
    rth_bars, _pre, _prev_c, _vwap = load_iex_bars(iex_1m_path)
    all_dates = sorted({d for (_s, d) in rth_bars})
    close_mins: dict[str, int] = {}
    open_utc: dict[str, int] = {}
    ep0: dict[str, int] = {}
    if calendar_path is not None and calendar_path.is_file():
        open_utc, close_mins, ep0 = load_exchange_calendar_map(calendar_path)
    for d in all_dates:
        if d not in close_mins:
            close_mins[d] = 210 if _is_nyse_early_close(d) else 390
        if d not in open_utc:
            d_obj = dt.date.fromisoformat(d)
            open_utc[d] = int(dt.datetime(d_obj.year, d_obj.month, d_obj.day, 9, 30, tzinfo=NY_TZ).timestamp())
            ep0[d] = int(dt.datetime(d_obj.year, d_obj.month, d_obj.day, tzinfo=UTC).timestamp())

    by_date: dict[str, dict[str, dict[int, MinuteBar]]] = defaultdict(dict)
    for (sym, ds), bars in rth_bars.items():
        if not is_symbol_eligible(sym, ds):
            continue
        by_date[ds][sym] = dict(bars)

    sessions = [
        EventSessionData(date=d, total_minutes=close_mins[d], bar_minutes=1, bars_by_sym=by_date[d]) for d in all_dates
    ]

    spread_map: dict[tuple[str, str, int], tuple[float, float]] = {}
    if quotes_1m_spreads_path is not None and quotes_1m_spreads_path.is_file():
        with gzip.open(quotes_1m_spreads_path, "rt", encoding="ascii") as fh:
            header = fh.readline().rstrip("\n").split("\t")
            idx = {k: i for i, k in enumerate(header)}
            i_sym = idx["symbol"]
            i_ts = idx["minute_utc"]
            i_med = idx["median_spread_bps"]
            i_p75 = idx["p75_spread_bps"]
            for line in fh:
                cols = line.rstrip("\n").split("\t")
                if len(cols) <= max(i_sym, i_ts, i_med, i_p75):
                    continue
                sym = cols[i_sym]
                ts = cols[i_ts]
                ds = ts[:10]
                if ds not in open_utc:
                    continue
                m = (ep0[ds] + int(ts[11:13]) * 3600 + int(ts[14:16]) * 60 - open_utc[ds]) // 60
                if 0 <= m < close_mins[ds]:
                    try:
                        med = float(cols[i_med])
                        p75 = float(cols[i_p75])
                    except ValueError:
                        continue
                    if math.isfinite(med) and math.isfinite(p75) and med >= 0.0 and p75 >= 0.0:
                        spread_map[(sym, ds, m)] = (med, p75)

    return sessions, spread_map


# ---------------------------------------------------------------------------
# Internal causal state & trade execution helpers
# ---------------------------------------------------------------------------


def _regulatory_fees(
    shares: int,
    entry_notional: float,
    exit_notional: float,
    direction: int,
    session_date: str,
) -> float:
    return calculate_historical_regulatory_fees(shares, entry_notional, exit_notional, direction, session_date)


def _select_hft_quote_bucket(
    q_map: Mapping[int, HftQuoteBucket5s] | None,
    target_ms: int,
    *,
    max_age_ms: int = 30_000,
) -> HftQuoteBucket5s | None:
    """Return latest completed 5s quote bucket strictly at or before `target_ms`."""
    if not q_map:
        return None
    best_ms = -1
    for bms in q_map:
        if bms + 5_000 <= target_ms and target_ms - (bms + 5_000) <= max_age_ms and bms > best_ms:
            best_ms = bms
    return q_map.get(best_ms) if best_ms >= 0 else None


@dataclass
class _OpenEventPos:
    symbol: str
    sector: str
    direction: int
    event_id: str
    event_type: str
    catalyst_symbol: str
    decision_minute_et: int
    entry_minute_et: int
    shares: int
    entry_price: float
    stop_price: float
    target_price: float | None
    notional_usd: float
    entry_slip_usd: float
    observed_spread_bps: float | None
    quote_crossed: bool


@dataclass(frozen=True)
class _CandidateSignal:
    priority: int
    symbol: str
    sector: str
    direction: int
    decision_minute_et: int
    entry_minute_et: int
    event_id: str
    event_source: str
    event_type: str
    catalyst_symbol: str
    event_acceptance_utc: str | None
    causality_lag_seconds: float | None
    signal_score_bps: float
    stop_distance_bps: float
    target_distance_bps: float | None
    slot_fraction: float = 1.0
    hedge_symbol: str | None = None
    is_hindsight_oracle: bool = False


def _clamp_stop_bps(raw_bps: float, cfg: EventEngineConfig) -> float:
    return max(cfg.stop_min_bps, min(cfg.stop_max_bps, raw_bps))


def _window_return_and_volume(
    bars: Mapping[int, MinuteBar],
    start_min: int,
    end_min_exclusive: int,
    bar_minutes: int,
) -> tuple[float, float, float, float] | None:
    """Return `(open_px, close_px, total_vol, range_bps)` over `[start_min, end_min_exclusive)`."""
    first_bar: MinuteBar | None = None
    last_bar: MinuteBar | None = None
    hi = -math.inf
    lo = math.inf
    vol = 0.0
    for m in range(start_min, end_min_exclusive, bar_minutes):
        b = bars.get(m)
        if b is None or b.open <= 0.0 or b.close <= 0.0:
            continue
        if first_bar is None:
            first_bar = b
        last_bar = b
        hi = max(hi, b.high)
        lo = min(lo, b.low)
        vol += max(0.0, b.volume)
    if first_bar is None or last_bar is None or first_bar.open <= 0.0:
        return None
    range_bps = ((hi - lo) / first_bar.open) * BPS_SCALE if hi >= lo else 0.0
    return first_bar.open, last_bar.close, vol, range_bps


def _mean_positive(values: Sequence[float]) -> float | None:
    pos = [v for v in values if v > 0.0 and math.isfinite(v)]
    if not pos:
        return None
    return sum(pos) / len(pos)


# ---------------------------------------------------------------------------
# Strictly causal replay engine across all 11 pre-registered arms
# ---------------------------------------------------------------------------


def replay_event_arm(
    panel_name: str,
    sessions: Sequence[EventSessionData],
    catalog: EventCatalog,
    arm_name: str,
    *,
    config: EventEngineConfig | None = None,
    scored_dates: frozenset[str] | None = None,
    spread_map: Mapping[tuple[str, str, int], tuple[float, float]] | None = None,
    q_panels: Mapping[tuple[str, str], Mapping[int, HftQuoteBucket5s]] | None = None,
    t_panels: Mapping[tuple[str, str], Mapping[int, HftTradeBucket5s]] | None = None,
    benchmark_reference: ArmReplayResult | None = None,
) -> ArmReplayResult:
    """Run a strictly causal chronological replay for one arm on one panel."""
    if arm_name not in ALL_ARMS:
        raise ValueError(f"Unknown arm_name: {arm_name!r}")
    cfg = config or EventEngineConfig()
    if arm_name == "C2_SHIFTED_EVENT_PLACEBO":
        placebo_res = replay_event_arm(
            panel_name,
            sessions,
            shift_catalog_for_placebo(catalog, [s.date for s in sessions], shift_sessions=-7),
            "E7_EVENT_COMPOSITE_SELECT",
            config=cfg,
            scored_dates=scored_dates,
            spread_map=spread_map,
            q_panels=q_panels,
            t_panels=t_panels,
        )
        return replace(placebo_res, arm_name="C2_SHIFTED_EVENT_PLACEBO")

    if not sessions:
        return ArmReplayResult(
            panel_name=panel_name,
            arm_name=arm_name,
            dates=(),
            daily_gross={},
            daily_turnover={},
            daily_fees={},
            daily_observed_slip={},
            decisions=(),
            trades=(),
            active_event_dates=frozenset(),
            rejections={},
            peak_concurrent_positions=0,
            peak_gross_weight=0.0,
            peak_bp_utilization_pct=0.0,
            is_hindsight_oracle=(arm_name in ORACLE_ARMS),
            uses_observed_spread=(cfg.spread_field != "fixed" or q_panels is not None),
        )

    bar_minutes = sessions[0].bar_minutes
    all_session_dates = [s.date for s in sessions]
    close_mins_map = {s.date: s.total_minutes for s in sessions}
    scored_set = scored_dates if scored_dates is not None else frozenset(all_session_dates)

    # For C3_DRIFT_MATCHED_BENCHMARK: replay exact same active entry/exit intervals on QQQ long.
    if arm_name == "C3_DRIFT_MATCHED_BENCHMARK":
        return _replay_drift_matched_benchmark(panel_name, sessions, cfg, scored_set, benchmark_reference)

    aligned = align_events_to_sessions(
        catalog,
        all_session_dates,
        close_mins_map,
        bar_minutes=bar_minutes,
        decision_latency_seconds=cfg.decision_latency_seconds,
        flatten_before_close_minutes=cfg.flatten_before_close_minutes,
        cutoff_date=DEV_CUTOFF_DATE,
    )
    overnight_by_date_sym: dict[str, dict[str, list[AlignedEvent]]] = defaultdict(lambda: defaultdict(list))
    intraday_by_date_min: dict[str, dict[int, list[AlignedEvent]]] = defaultdict(lambda: defaultdict(list))
    fomc_dates: dict[str, AlignedEvent] = {}
    any_event_sym_date: set[tuple[str, str]] = set()
    date_to_idx = {d: i for i, d in enumerate(all_session_dates)}

    for ae in aligned:
        d = ae.effective_session_date
        sym = ae.event.symbol.upper()
        if sym == "MACRO_FOMC" and ae.event.event_type == "FOMC_STATEMENT":
            fomc_dates[d] = ae
            continue
        any_event_sym_date.add((sym, d))
        idx = date_to_idx.get(d)
        if idx is not None and idx + 1 < len(all_session_dates):
            # Also exclude t+1 from non-event control to prevent residual contamination
            any_event_sym_date.add((sym, all_session_dates[idx + 1]))
        if ae.timing_bucket == "OVERNIGHT_PRE_OPEN":
            overnight_by_date_sym[d][sym].append(ae)
        else:
            intraday_by_date_min[d][ae.eligible_minute_et].append(ae)

    # Strictly causal trailing histories (updated ONLY at end of each session!)
    prev_close: dict[str, float] = {}
    hist_open_vol: dict[str, list[float]] = defaultdict(list)
    hist_daily_range_bps: dict[str, list[float]] = defaultdict(list)

    daily_gross: dict[str, float] = {}
    daily_turnover: dict[str, float] = {}
    daily_fees: dict[str, float] = {}
    daily_observed_slip: dict[str, float] = {}
    decisions: list[EventSelectionDecision] = []
    trades: list[EventTradeRecord] = []
    active_event_dates: set[str] = set()
    rejections: Counter[str] = Counter()
    peak_conc = 0
    peak_gross_w = 0.0
    peak_bp_pct = 0.0

    use_hft = q_panels is not None and t_panels is not None
    uses_obs_slip = cfg.spread_field != "fixed" or use_hft
    open_win_mins = max(bar_minutes, ((cfg.open_confirm_minutes + bar_minutes - 1) // bar_minutes) * bar_minutes)
    max_slot_notional = cfg.equity_usd * cfg.max_gross_weight / max(1, cfg.max_concurrent_positions)
    buying_power_usd = cfg.equity_usd * 2.0  # Conservative unleveraged/2x Reg-T ceiling check

    for sess in sessions:
        ds = sess.date
        is_scored = ds in scored_set
        total_m = sess.total_minutes
        flatten_m = max(bar_minutes, ((total_m - cfg.flatten_before_close_minutes) // bar_minutes) * bar_minutes)
        entry_cutoff_m = max(
            open_win_mins,
            ((total_m - cfg.intraday_cutoff_minutes_before_close) // bar_minutes) * bar_minutes,
        )
        open_ms = _session_open_utc_ms(ds) if use_hft else 0

        if is_scored:
            daily_gross[ds] = 0.0
            daily_turnover[ds] = 0.0
            daily_fees[ds] = 0.0
            daily_observed_slip[ds] = 0.0

        open_positions: dict[str, _OpenEventPos] = {}
        day_entered_syms: set[str] = set()

        def _close_pos(
            pos: _OpenEventPos,
            exit_minute: int,
            raw_exit_px: float,
            reason: str,
            *,
            _ds: str = ds,
            _is_scored: bool = is_scored,
            _open_ms: int = open_ms,
            _sess: EventSessionData = sess,
        ) -> None:
            exit_px = raw_exit_px
            exit_slip_usd = 0.0
            quote_crossed = pos.quote_crossed
            if use_hft and q_panels is not None:
                q_map = q_panels.get((pos.symbol, _ds))
                t_ms = _open_ms + (exit_minute + bar_minutes) * 60_000
                qb = _select_hft_quote_bucket(q_map, t_ms)
                if qb is not None and qb.last_bid_micros > 0 and qb.last_ask_micros > 0:
                    bid = qb.last_bid_micros / 1_000_000.0
                    ask = qb.last_ask_micros / 1_000_000.0
                    mid = 0.5 * (bid + ask)
                    exit_px = bid if pos.direction == 1 else ask
                    exit_slip_usd = abs(exit_px - mid) * pos.shares
                    quote_crossed = True
            elif cfg.spread_field != "fixed" and spread_map is not None:
                sp_obs = spread_map.get((pos.symbol, _ds, exit_minute))
                if sp_obs is not None:
                    sp_bps = sp_obs[0] if cfg.spread_field == "median_half" else sp_obs[1]
                    exit_slip_usd = raw_exit_px * pos.shares * (0.5 * sp_bps / BPS_SCALE)

            entry_notional = pos.entry_price * pos.shares
            exit_notional = exit_px * pos.shares
            gross_pnl = pos.direction * (exit_px - pos.entry_price) * pos.shares
            fees = _regulatory_fees(pos.shares, entry_notional, exit_notional, pos.direction, _ds)
            turnover = entry_notional + exit_notional
            tot_slip = pos.entry_slip_usd + exit_slip_usd
            net_pnl = gross_pnl - fees - (tot_slip if uses_obs_slip else turnover * (cfg.cost_bps_per_side / BPS_SCALE))

            if _is_scored:
                daily_gross[_ds] += gross_pnl
                daily_turnover[_ds] += turnover
                daily_fees[_ds] += fees
                daily_observed_slip[_ds] += tot_slip
                trades.append(
                    EventTradeRecord(
                        session_date=_ds,
                        arm_name=arm_name,
                        symbol=pos.symbol,
                        direction=pos.direction,
                        event_id=pos.event_id,
                        event_type=pos.event_type,
                        catalyst_symbol=pos.catalyst_symbol,
                        decision_minute_et=pos.decision_minute_et,
                        entry_minute_et=pos.entry_minute_et,
                        exit_minute_et=exit_minute,
                        shares=pos.shares,
                        entry_price=pos.entry_price,
                        exit_price=exit_px,
                        notional_usd=entry_notional,
                        turnover_usd=turnover,
                        gross_pnl_usd=gross_pnl,
                        fees_usd=fees,
                        slippage_cost_usd=tot_slip if uses_obs_slip else turnover * (cfg.cost_bps_per_side / BPS_SCALE),
                        net_pnl_usd=net_pnl,
                        exit_reason=reason,
                        observed_spread_bps=pos.observed_spread_bps,
                        quote_crossed=quote_crossed,
                        is_hindsight_oracle=(arm_name in ORACLE_ARMS),
                    )
                )

        def _try_enter_signal(
            sig: _CandidateSignal,
            *,
            _ds: str = ds,
            _is_scored: bool = is_scored,
            _open_ms: int = open_ms,
            _sess: EventSessionData = sess,
            _open_positions: dict[str, _OpenEventPos] = open_positions,
            _day_entered_syms: set[str] = day_entered_syms,
        ) -> bool:
            nonlocal peak_conc, peak_gross_w, peak_bp_pct
            if sig.symbol in _open_positions or sig.symbol in _day_entered_syms:
                return False
            if len(_open_positions) >= cfg.max_concurrent_positions:
                if _is_scored:
                    rejections["MAX_CONCURRENT_POSITIONS"] += 1
                return False
            same_dir_sector = sum(
                1 for p in _open_positions.values() if p.sector == sig.sector and p.direction == sig.direction
            )
            if same_dir_sector >= cfg.max_same_dir_per_sector:
                if _is_scored:
                    rejections["SECTOR_DIRECTION_CAP"] += 1
                return False

            bars = _sess.bars_by_sym.get(sig.symbol)
            if not bars:
                return False
            # Require authoritative 09:30 ET bar
            if 0 not in bars:
                if _is_scored:
                    rejections["MISSING_OPEN_BAR"] += 1
                return False
            entry_bar = bars.get(sig.entry_minute_et)
            if entry_bar is None or entry_bar.open <= 0.0:
                if _is_scored:
                    rejections["MISSING_ENTRY_BAR"] += 1
                return False
            prior_bar = bars.get(sig.entry_minute_et - bar_minutes)
            if prior_bar is None or prior_bar.volume <= 0.0:
                if _is_scored:
                    rejections["MISSING_PRIOR_VOL"] += 1
                return False

            cur_gross = sum(p.notional_usd for p in _open_positions.values())
            avail_gross = max(0.0, cfg.equity_usd * cfg.max_gross_weight - cur_gross)
            target_notional = min(max_slot_notional * sig.slot_fraction, avail_gross)
            if target_notional <= 0.0:
                if _is_scored:
                    rejections["GROSS_CAP_EXHAUSTED"] += 1
                return False

            entry_px = entry_bar.open
            entry_slip_usd = 0.0
            obs_spread_bps: float | None = None
            quote_crossed = False
            max_disp_shares: int | None = None

            if use_hft and q_panels is not None:
                q_map = q_panels.get((sig.symbol, _ds))
                t_ms = _open_ms + sig.entry_minute_et * 60_000 + cfg.hft_entry_latency_ms
                qb = _select_hft_quote_bucket(q_map, t_ms)
                if qb is None or qb.last_bid_micros <= 0 or qb.last_ask_micros <= 0:
                    if _is_scored:
                        rejections["HFT_QUOTE_MISSING"] += 1
                    return False
                bid = qb.last_bid_micros / 1_000_000.0
                ask = qb.last_ask_micros / 1_000_000.0
                mid = 0.5 * (bid + ask)
                sp_bps = ((ask - bid) / mid) * BPS_SCALE if mid > 0.0 else 9_999.0
                if sp_bps > cfg.hft_max_spread_bps:
                    if _is_scored:
                        rejections["HFT_SPREAD_CAP"] += 1
                    return False
                obs_spread_bps = sp_bps
                entry_px = ask if sig.direction == 1 else bid
                max_disp_shares = int(qb.last_ask_size if sig.direction == 1 else qb.last_bid_size)
                entry_slip_usd = abs(entry_px - mid) * 1.0  # multiplied by shares below
                quote_crossed = True
            elif cfg.spread_field != "fixed" and spread_map is not None:
                sp_obs = spread_map.get((sig.symbol, _ds, sig.entry_minute_et))
                if sp_obs is None:
                    if _is_scored:
                        rejections["IEX_SPREAD_MISSING"] += 1
                    return False
                sp_bps = sp_obs[0] if cfg.spread_field == "median_half" else sp_obs[1]
                if cfg.max_spread_bps_cap is not None and sp_bps > cfg.max_spread_bps_cap:
                    if _is_scored:
                        rejections["IEX_SPREAD_CAP"] += 1
                    return False
                obs_spread_bps = sp_bps
                entry_slip_usd = entry_px * (0.5 * sp_bps / BPS_SCALE)  # multiplied by shares below

            # Short collateral check (150% notional segregation)
            cur_used_bp = sum(
                p.notional_usd * (cfg.short_collateral_ratio if p.direction == -1 else 1.0)
                for p in _open_positions.values()
            )
            collateral_mult = cfg.short_collateral_ratio if sig.direction == -1 else 1.0
            max_by_bp = max(0.0, buying_power_usd - cur_used_bp) / collateral_mult
            final_notional_budget = min(target_notional, max_by_bp)

            shares = int(final_notional_budget // entry_px)
            vol_cap_shares = int(prior_bar.volume * cfg.prior_bar_volume_cap)
            if max_disp_shares is not None and max_disp_shares > 0:
                vol_cap_shares = min(vol_cap_shares, max_disp_shares)
            shares = min(shares, vol_cap_shares)
            if shares <= 0:
                if _is_scored:
                    rejections["PARTICIPATION_OR_SIZE_ZERO"] += 1
                return False

            stop_frac = sig.stop_distance_bps / BPS_SCALE
            stop_px = entry_px * (1.0 - stop_frac) if sig.direction == 1 else entry_px * (1.0 + stop_frac)
            target_px: float | None = None
            if sig.target_distance_bps is not None:
                tgt_frac = sig.target_distance_bps / BPS_SCALE
                target_px = entry_px * (1.0 + tgt_frac) if sig.direction == 1 else entry_px * (1.0 - tgt_frac)

            pos = _OpenEventPos(
                symbol=sig.symbol,
                sector=sig.sector,
                direction=sig.direction,
                event_id=sig.event_id,
                event_type=sig.event_type,
                catalyst_symbol=sig.catalyst_symbol,
                decision_minute_et=sig.decision_minute_et,
                entry_minute_et=sig.entry_minute_et,
                shares=shares,
                entry_price=entry_px,
                stop_price=stop_px,
                target_price=target_px,
                notional_usd=entry_px * shares,
                entry_slip_usd=entry_slip_usd * shares,
                observed_spread_bps=obs_spread_bps,
                quote_crossed=quote_crossed,
            )
            _open_positions[sig.symbol] = pos
            _day_entered_syms.add(sig.symbol)

            if _is_scored:
                active_event_dates.add(_ds)
                decisions.append(
                    EventSelectionDecision(
                        session_date=_ds,
                        arm_name=arm_name,
                        symbol=sig.symbol,
                        direction=sig.direction,
                        decision_minute_et=sig.decision_minute_et,
                        entry_minute_et=sig.entry_minute_et,
                        event_id=sig.event_id,
                        event_source=sig.event_source,
                        event_type=sig.event_type,
                        catalyst_symbol=sig.catalyst_symbol,
                        event_acceptance_utc=sig.event_acceptance_utc,
                        causality_lag_seconds=sig.causality_lag_seconds,
                        signal_score_bps=sig.signal_score_bps,
                        stop_distance_bps=sig.stop_distance_bps,
                        target_distance_bps=sig.target_distance_bps,
                        shadow_only=SHADOW_ONLY,
                        authorized_for_execution=AUTHORIZED_FOR_EXECUTION,
                    )
                )
                peak_conc = max(peak_conc, len(_open_positions))
                new_gross_w = sum(p.notional_usd for p in _open_positions.values()) / cfg.equity_usd
                peak_gross_w = max(peak_gross_w, new_gross_w)
                new_bp_pct = (
                    sum(
                        p.notional_usd * (cfg.short_collateral_ratio if p.direction == -1 else 1.0)
                        for p in _open_positions.values()
                    )
                    / buying_power_usd
                    * 100.0
                )
                peak_bp_pct = max(peak_bp_pct, new_bp_pct)
            return True

        # --- Chronological bar loop ---
        for minute in range(0, total_m, bar_minutes):
            # 1. Manage existing open positions on this completed bar
            for sym in list(open_positions):
                pos = open_positions[sym]
                if minute < pos.entry_minute_et:
                    continue
                b = sess.bars_by_sym.get(sym, {}).get(minute)
                if b is None or b.open <= 0.0:
                    continue
                if minute >= flatten_m:
                    _close_pos(pos, minute, b.open, "SESSION_FLATTEN")
                    del open_positions[sym]
                    continue
                # Conservative stop-before-target ordering & gap-through open fills
                if pos.direction == 1:
                    if b.open <= pos.stop_price:
                        _close_pos(pos, minute, b.open, "STOP_GAP")
                        del open_positions[sym]
                        continue
                    if b.low <= pos.stop_price:
                        _close_pos(pos, minute, pos.stop_price, "STOP")
                        del open_positions[sym]
                        continue
                    if pos.target_price is not None and b.open >= pos.target_price:
                        _close_pos(pos, minute, b.open, "TARGET_GAP")
                        del open_positions[sym]
                        continue
                    if pos.target_price is not None and b.high >= pos.target_price:
                        _close_pos(pos, minute, pos.target_price, "TARGET")
                        del open_positions[sym]
                        continue
                else:
                    if b.open >= pos.stop_price:
                        _close_pos(pos, minute, b.open, "STOP_GAP")
                        del open_positions[sym]
                        continue
                    if b.high >= pos.stop_price:
                        _close_pos(pos, minute, pos.stop_price, "STOP")
                        del open_positions[sym]
                        continue
                    if pos.target_price is not None and b.open <= pos.target_price:
                        _close_pos(pos, minute, b.open, "TARGET_GAP")
                        del open_positions[sym]
                        continue
                    if pos.target_price is not None and b.low <= pos.target_price:
                        _close_pos(pos, minute, pos.target_price, "TARGET")
                        del open_positions[sym]
                        continue

            if minute >= entry_cutoff_m or minute + bar_minutes >= flatten_m:
                continue

            # 2. Generate strictly causal candidate signals at end of bar `minute - bar_minutes`
            # (meaning entry executes at `minute` open, using ONLY bars < `minute`).
            candidates: list[_CandidateSignal] = []

            # --- Opening window signals (evaluated exactly once at minute == open_win_mins) ---
            if minute == open_win_mins:
                ev_syms_today = overnight_by_date_sym.get(ds, {})
                for sym, bars in sess.bars_by_sym.items():
                    if not is_symbol_eligible(sym, ds) or 0 not in bars:
                        continue
                    pc = prev_close.get(sym)
                    if pc is None or pc <= 0.0:
                        continue
                    win = _window_return_and_volume(bars, 0, open_win_mins, bar_minutes)
                    if win is None:
                        continue
                    open_px, win_close, win_vol, win_range_bps = win
                    gap_bps = ((open_px - pc) / pc) * BPS_SCALE
                    win_ret_bps = ((win_close - open_px) / open_px) * BPS_SCALE
                    avg_vol = _mean_positive(hist_open_vol.get(sym, ())[-10:])
                    rvol = (win_vol / avg_vol) if (avg_vol is not None and avg_vol > 0.0) else 0.0
                    atr_bps = _mean_positive(hist_daily_range_bps.get(sym, ())[-10:]) or win_range_bps * 2.0
                    stop_bps = _clamp_stop_bps(max(win_range_bps, atr_bps * 0.45) * cfg.stop_range_mult, cfg)
                    tgt_bps = stop_bps * cfg.target_rr if cfg.target_rr is not None else None
                    sector = EVENT_SECTOR_MAP.get(sym, "BROAD_INDEX")

                    sym_evs = [
                        ae
                        for ae in ev_syms_today.get(sym, ())
                        if ae.event.event_type in ("EARNINGS_8K_202", "PERIODIC_10QK", "FOREIGN_6K")
                    ]
                    has_own_earnings = bool(sym_evs)
                    is_non_event = (sym, ds) not in any_event_sym_date

                    # E1 / E7: Own earnings continuation
                    if (
                        arm_name in ("E1_OWN_EARNINGS_CONT", "E7_EVENT_COMPOSITE_SELECT")
                        and has_own_earnings
                        and sym not in ETF_SYMBOLS
                        and abs(gap_bps) >= cfg.own_cont_min_gap_bps
                        and gap_bps * win_ret_bps > 0.0
                        and rvol >= cfg.own_cont_min_rvol
                    ):
                        ae = sym_evs[0]
                        direction = 1 if gap_bps > 0.0 else -1
                        candidates.append(
                            _CandidateSignal(
                                priority=1,
                                symbol=sym,
                                sector=sector,
                                direction=direction,
                                decision_minute_et=open_win_mins - bar_minutes,
                                entry_minute_et=open_win_mins,
                                event_id=ae.event.event_id,
                                event_source=ae.event.source,
                                event_type=ae.event.event_type,
                                catalyst_symbol=sym,
                                event_acceptance_utc=ae.event.acceptance_utc,
                                causality_lag_seconds=None,
                                signal_score_bps=abs(gap_bps) + abs(win_ret_bps),
                                stop_distance_bps=stop_bps,
                                target_distance_bps=tgt_bps,
                            )
                        )

                    # E2: Own earnings gap fade
                    if (
                        arm_name == "E2_OWN_EARNINGS_FADE"
                        and has_own_earnings
                        and sym not in ETF_SYMBOLS
                        and abs(gap_bps) >= cfg.own_fade_min_gap_bps
                        and gap_bps * win_ret_bps < 0.0
                        and rvol >= cfg.own_cont_min_rvol
                    ):
                        ae = sym_evs[0]
                        direction = -1 if gap_bps > 0.0 else 1
                        candidates.append(
                            _CandidateSignal(
                                priority=1,
                                symbol=sym,
                                sector=sector,
                                direction=direction,
                                decision_minute_et=open_win_mins - bar_minutes,
                                entry_minute_et=open_win_mins,
                                event_id=ae.event.event_id,
                                event_source=ae.event.source,
                                event_type=ae.event.event_type,
                                catalyst_symbol=sym,
                                event_acceptance_utc=ae.event.acceptance_utc,
                                causality_lag_seconds=None,
                                signal_score_bps=abs(gap_bps) + abs(win_ret_bps),
                                stop_distance_bps=stop_bps,
                                target_distance_bps=tgt_bps,
                            )
                        )

                    # C1: Matched non-event opening shock control
                    if (
                        arm_name == "C1_NON_EVENT_SHOCK_MATCHED"
                        and is_non_event
                        and sym not in ETF_SYMBOLS
                        and abs(gap_bps) >= cfg.own_cont_min_gap_bps
                        and gap_bps * win_ret_bps > 0.0
                        and rvol >= cfg.own_cont_min_rvol
                    ):
                        direction = 1 if gap_bps > 0.0 else -1
                        candidates.append(
                            _CandidateSignal(
                                priority=1,
                                symbol=sym,
                                sector=sector,
                                direction=direction,
                                decision_minute_et=open_win_mins - bar_minutes,
                                entry_minute_et=open_win_mins,
                                event_id=f"NONEVENT:{sym}:{ds}",
                                event_source="NONE",
                                event_type="NON_EVENT_CONTROL",
                                catalyst_symbol=sym,
                                event_acceptance_utc=None,
                                causality_lag_seconds=None,
                                signal_score_bps=abs(gap_bps) + abs(win_ret_bps),
                                stop_distance_bps=stop_bps,
                                target_distance_bps=tgt_bps,
                            )
                        )

                    # O1: Non-tradable hindsight oracle on verified earnings events
                    if (
                        arm_name == "O1_HINDSIGHT_EVENT_CEILING"
                        and has_own_earnings
                        and sym not in ETF_SYMBOLS
                        and abs(gap_bps) >= cfg.own_cont_min_gap_bps
                        and rvol >= cfg.own_cont_min_rvol
                    ):
                        eb = bars.get(open_win_mins)
                        fb = bars.get(flatten_m)
                        if eb is not None and fb is not None and eb.open > 0.0:
                            future_ret = fb.open - eb.open
                            direction = 1 if future_ret >= 0.0 else -1
                            ae = sym_evs[0]
                            candidates.append(
                                _CandidateSignal(
                                    priority=1,
                                    symbol=sym,
                                    sector=sector,
                                    direction=direction,
                                    decision_minute_et=open_win_mins - bar_minutes,
                                    entry_minute_et=open_win_mins,
                                    event_id=ae.event.event_id,
                                    event_source=ae.event.source,
                                    event_type=ae.event.event_type,
                                    catalyst_symbol=sym,
                                    event_acceptance_utc=ae.event.acceptance_utc,
                                    causality_lag_seconds=None,
                                    signal_score_bps=abs(future_ret / eb.open) * BPS_SCALE,
                                    stop_distance_bps=stop_bps,
                                    target_distance_bps=None,
                                    is_hindsight_oracle=True,
                                )
                            )

                # E3 / E4 / E7: Sector propagation from reporting leader -> non-reporting peers
                if arm_name in ("E3_SECTOR_PROP_CONT", "E4_SECTOR_PROP_HEDGED", "E7_EVENT_COMPOSITE_SELECT"):
                    sector_leaders: dict[str, tuple[float, AlignedEvent, str, float]] = {}
                    for lsym, ev_list in ev_syms_today.items():
                        earn_evs = [
                            ae
                            for ae in ev_list
                            if ae.event.event_type in ("EARNINGS_8K_202", "PERIODIC_10QK", "FOREIGN_6K")
                        ]
                        if not earn_evs or lsym in ETF_SYMBOLS:
                            continue
                        lbars = sess.bars_by_sym.get(lsym)
                        lpc = prev_close.get(lsym)
                        if not lbars or lpc is None or lpc <= 0.0 or 0 not in lbars:
                            continue
                        lwin = _window_return_and_volume(lbars, 0, open_win_mins, bar_minutes)
                        if lwin is None:
                            continue
                        l_open, l_close, _l_vol, _l_rng = lwin
                        l_gap_bps = ((l_open - lpc) / lpc) * BPS_SCALE
                        l_shock_bps = ((l_close - lpc) / lpc) * BPS_SCALE
                        if abs(l_shock_bps) < cfg.sector_leader_min_shock_bps:
                            continue
                        l_sec = EVENT_SECTOR_MAP.get(lsym, "BROAD_INDEX")
                        prev_best = sector_leaders.get(l_sec)
                        if prev_best is None or abs(l_shock_bps) > abs(prev_best[0]):
                            sector_leaders[l_sec] = (l_shock_bps, earn_evs[0], lsym, l_gap_bps)

                    for l_sec, (l_shock_bps, ae, lsym, l_gap_bps) in sector_leaders.items():
                        lead_dir = 1 if l_shock_bps > 0.0 else -1
                        hedge_etf = SECTOR_BENCHMARK_ETF.get(l_sec, "QQQ")
                        for psym, pbars in sess.bars_by_sym.items():
                            if psym == lsym or not is_symbol_eligible(psym, ds) or 0 not in pbars:
                                continue
                            if EVENT_SECTOR_MAP.get(psym, "BROAD_INDEX") != l_sec:
                                continue
                            # Require peer to be non-reporting today
                            if any(
                                e.event.event_type in ("EARNINGS_8K_202", "PERIODIC_10QK", "FOREIGN_6K")
                                for e in ev_syms_today.get(psym, ())
                            ):
                                continue
                            ppc = prev_close.get(psym)
                            if ppc is None or ppc <= 0.0:
                                continue
                            pwin = _window_return_and_volume(pbars, 0, open_win_mins, bar_minutes)
                            if pwin is None:
                                continue
                            p_open, p_close, p_vol, p_rng = pwin
                            p_gap_bps = ((p_open - ppc) / ppc) * BPS_SCALE
                            p_ret_bps = ((p_close - p_open) / p_open) * BPS_SCALE
                            if p_ret_bps * lead_dir < cfg.sector_peer_min_align_bps:
                                continue
                            if abs(l_gap_bps) > 0.0 and abs(p_gap_bps) >= cfg.sector_peer_max_gap_ratio * abs(
                                l_gap_bps
                            ):
                                continue
                            atr_bps = _mean_positive(hist_daily_range_bps.get(psym, ())[-10:]) or p_rng * 2.0
                            stop_bps = _clamp_stop_bps(max(p_rng, atr_bps * 0.45) * cfg.stop_range_mult, cfg)
                            tgt_bps = stop_bps * cfg.target_rr if cfg.target_rr is not None else None
                            # Score prioritizes liquid peers with room left to catch up
                            catchup_bps = abs(l_shock_bps) - abs(p_gap_bps)
                            if psym in ETF_SYMBOLS:
                                catchup_bps *= 0.85
                            candidates.append(
                                _CandidateSignal(
                                    priority=3,
                                    symbol=psym,
                                    sector=l_sec,
                                    direction=lead_dir,
                                    decision_minute_et=open_win_mins - bar_minutes,
                                    entry_minute_et=open_win_mins,
                                    event_id=ae.event.event_id,
                                    event_source=ae.event.source,
                                    event_type=ae.event.event_type,
                                    catalyst_symbol=lsym,
                                    event_acceptance_utc=ae.event.acceptance_utc,
                                    causality_lag_seconds=None,
                                    signal_score_bps=catchup_bps + 0.01 * math.log1p(p_vol),
                                    stop_distance_bps=stop_bps,
                                    target_distance_bps=tgt_bps,
                                    slot_fraction=0.5 if arm_name == "E4_SECTOR_PROP_HEDGED" else 1.0,
                                    hedge_symbol=(
                                        hedge_etf if arm_name == "E4_SECTOR_PROP_HEDGED" and psym != hedge_etf else None
                                    ),
                                )
                            )

            # --- E5 / E7: Strictly intraday RTH 8-K shock ---
            if arm_name in ("E5_INTRADAY_8K_SHOCK", "E7_EVENT_COMPOSITE_SELECT"):
                # Event at eligible_minute_et == minute - bar_minutes completes one reaction bar before `minute`
                eval_min = minute - bar_minutes
                intraday_evs = intraday_by_date_min.get(ds, {}).get(eval_min, ())
                for ae in intraday_evs:
                    if ae.event.event_type not in ("EARNINGS_8K_202", "MATERIAL_8K"):
                        continue
                    sym = ae.event.symbol.upper()
                    bars = sess.bars_by_sym.get(sym)
                    if not bars or eval_min not in bars:
                        continue
                    b = bars[eval_min]
                    if b.open <= 0.0:
                        continue
                    ret_bps = ((b.close - b.open) / b.open) * BPS_SCALE
                    if abs(ret_bps) < cfg.intraday_8k_min_bar_ret_bps:
                        continue
                    # Trailing 20-bar volume strictly prior to `eval_min`
                    prior_vols = [
                        bars[pm].volume
                        for pm in range(max(0, eval_min - 20 * bar_minutes), eval_min, bar_minutes)
                        if pm in bars and bars[pm].volume > 0.0
                    ]
                    avg_bv = _mean_positive(prior_vols)
                    if avg_bv is None or b.volume < cfg.intraday_8k_min_rvol * avg_bv:
                        continue
                    bar_rng_bps = ((b.high - b.low) / b.open) * BPS_SCALE if b.high >= b.low else 0.0
                    stop_bps = _clamp_stop_bps(max(bar_rng_bps * 1.5, cfg.stop_min_bps), cfg)
                    lag_s: float | None = None
                    if ae.event.acceptance_utc_ms is not None:
                        entry_utc_ms = _session_open_utc_ms(ds) + minute * 60_000
                        lag_s = max(0.0, (entry_utc_ms - ae.event.acceptance_utc_ms) / 1000.0)
                    candidates.append(
                        _CandidateSignal(
                            priority=2,
                            symbol=sym,
                            sector=EVENT_SECTOR_MAP.get(sym, "BROAD_INDEX"),
                            direction=1 if ret_bps > 0.0 else -1,
                            decision_minute_et=eval_min,
                            entry_minute_et=minute,
                            event_id=ae.event.event_id,
                            event_source=ae.event.source,
                            event_type=ae.event.event_type,
                            catalyst_symbol=sym,
                            event_acceptance_utc=ae.event.acceptance_utc,
                            causality_lag_seconds=lag_s,
                            signal_score_bps=abs(ret_bps),
                            stop_distance_bps=stop_bps,
                            target_distance_bps=stop_bps * cfg.target_rr if cfg.target_rr is not None else None,
                        )
                    )

            # --- E6 / E7: Scheduled FOMC 14:00-14:15 ET post-release drift ---
            # 14:00 ET = minute 270; 14:15 ET = minute 285
            if (
                arm_name in ("E6_FOMC_POST1400_DRIFT", "E7_EVENT_COMPOSITE_SELECT")
                and ds in fomc_dates
                and total_m >= 390
                and minute == 285
            ):
                ae = fomc_dates[ds]
                for idx_sym in ("QQQ", "SPY", "SMH"):
                    ibars = sess.bars_by_sym.get(idx_sym)
                    if not ibars:
                        continue
                    fwin = _window_return_and_volume(ibars, 270, 285, bar_minutes)
                    if fwin is None:
                        continue
                    f_open, f_close, _f_vol, f_rng = fwin
                    f_ret_bps = ((f_close - f_open) / f_open) * BPS_SCALE
                    if abs(f_ret_bps) < cfg.fomc_min_move_bps:
                        continue
                    stop_bps = _clamp_stop_bps(max(f_rng, cfg.stop_min_bps), cfg)
                    lag_s = (
                        max(0.0, (_session_open_utc_ms(ds) + 285 * 60_000 - ae.event.acceptance_utc_ms) / 1000.0)
                        if ae.event.acceptance_utc_ms is not None
                        else 900.0
                    )
                    candidates.append(
                        _CandidateSignal(
                            priority=4,
                            symbol=idx_sym,
                            sector="BROAD_INDEX",
                            direction=1 if f_ret_bps > 0.0 else -1,
                            decision_minute_et=285 - bar_minutes,
                            entry_minute_et=285,
                            event_id=ae.event.event_id,
                            event_source=ae.event.source,
                            event_type=ae.event.event_type,
                            catalyst_symbol="MACRO_FOMC",
                            event_acceptance_utc=ae.event.acceptance_utc,
                            causality_lag_seconds=lag_s,
                            signal_score_bps=abs(f_ret_bps),
                            stop_distance_bps=stop_bps,
                            target_distance_bps=stop_bps * cfg.target_rr if cfg.target_rr is not None else None,
                        )
                    )

            # 3. Deterministic priority + score ranking & entry commitment
            if candidates:
                candidates.sort(key=lambda c: (c.priority, -c.signal_score_bps, c.symbol))
                for sig in candidates:
                    if sig.hedge_symbol is not None:
                        # Simultaneously allocate paired stock + opposite ETF hedge inside gross budget
                        if len(open_positions) + 2 > cfg.max_concurrent_positions:
                            if is_scored:
                                rejections["MAX_CONCURRENT_POSITIONS"] += 1
                            continue
                        entered_stock = _try_enter_signal(sig)
                        if entered_stock:
                            hedge_sig = _CandidateSignal(
                                priority=sig.priority,
                                symbol=sig.hedge_symbol,
                                sector="BROAD_INDEX",
                                direction=-sig.direction,
                                decision_minute_et=sig.decision_minute_et,
                                entry_minute_et=sig.entry_minute_et,
                                event_id=sig.event_id,
                                event_source=sig.event_source,
                                event_type=sig.event_type,
                                catalyst_symbol=sig.catalyst_symbol,
                                event_acceptance_utc=sig.event_acceptance_utc,
                                causality_lag_seconds=sig.causality_lag_seconds,
                                signal_score_bps=sig.signal_score_bps,
                                stop_distance_bps=cfg.stop_max_bps,
                                target_distance_bps=None,
                                slot_fraction=sig.slot_fraction,
                            )
                            _try_enter_signal(hedge_sig)
                    else:
                        _try_enter_signal(sig)

        # Force close any remaining positions at end of session
        for sym in list(open_positions):
            pos = open_positions.pop(sym)
            bars = sess.bars_by_sym.get(sym, {})
            if bars:
                last_m = max(bars)
                _close_pos(pos, last_m, bars[last_m].close, "EOD_FALLBACK")

        # Update strictly causal trailing session statistics AFTER session ends
        for sym, bars in sess.bars_by_sym.items():
            if not bars:
                continue
            last_m = max(bars)
            last_c = bars[last_m].close
            if last_c > 0.0:
                prev_close[sym] = last_c
            win = _window_return_and_volume(bars, 0, open_win_mins, bar_minutes)
            if win is not None and win[2] > 0.0:
                hist_open_vol[sym].append(win[2])
            if 0 in bars and bars[0].open > 0.0:
                day_hi = max(b.high for b in bars.values())
                day_lo = min(b.low for b in bars.values())
                hist_daily_range_bps[sym].append(((day_hi - day_lo) / bars[0].open) * BPS_SCALE)

    scored_order = tuple(d for d in all_session_dates if d in scored_set)
    return ArmReplayResult(
        panel_name=panel_name,
        arm_name=arm_name,
        dates=scored_order,
        daily_gross=daily_gross,
        daily_turnover=daily_turnover,
        daily_fees=daily_fees,
        daily_observed_slip=daily_observed_slip,
        decisions=tuple(decisions),
        trades=tuple(trades),
        active_event_dates=frozenset(active_event_dates),
        rejections=dict(sorted(rejections.items())),
        peak_concurrent_positions=peak_conc,
        peak_gross_weight=peak_gross_w,
        peak_bp_utilization_pct=peak_bp_pct,
        is_hindsight_oracle=(arm_name in ORACLE_ARMS),
        uses_observed_spread=uses_obs_slip,
    )


def _replay_drift_matched_benchmark(
    panel_name: str,
    sessions: Sequence[EventSessionData],
    cfg: EventEngineConfig,
    scored_set: frozenset[str],
    reference: ArmReplayResult | None,
) -> ArmReplayResult:
    """Equal-notional passive long QQQ benchmark matched to `reference`'s exact active trade windows."""
    sess_map = {s.date: s for s in sessions}
    scored_order = tuple(s.date for s in sessions if s.date in scored_set)
    daily_gross: dict[str, float] = dict.fromkeys(scored_order, 0.0)
    daily_turnover: dict[str, float] = dict.fromkeys(scored_order, 0.0)
    daily_fees: dict[str, float] = dict.fromkeys(scored_order, 0.0)
    daily_obs_slip: dict[str, float] = dict.fromkeys(scored_order, 0.0)
    trades: list[EventTradeRecord] = []
    active_dates: set[str] = set()

    if reference is not None:
        for tr in reference.trades:
            if tr.session_date not in daily_gross:
                continue
            sess = sess_map.get(tr.session_date)
            if sess is None:
                continue
            qbars = sess.bars_by_sym.get("QQQ", {})
            eb = qbars.get(tr.entry_minute_et)
            xb = qbars.get(tr.exit_minute_et)
            if eb is None or xb is None or eb.open <= 0.0 or xb.open <= 0.0:
                continue
            shares = int(tr.notional_usd // eb.open)
            if shares <= 0:
                continue
            entry_not = shares * eb.open
            exit_not = shares * xb.open
            gross = (xb.open - eb.open) * shares
            fees = _regulatory_fees(shares, entry_not, exit_not, 1, tr.session_date)
            turnover = entry_not + exit_not
            daily_gross[tr.session_date] += gross
            daily_turnover[tr.session_date] += turnover
            daily_fees[tr.session_date] += fees
            active_dates.add(tr.session_date)
            trades.append(
                EventTradeRecord(
                    session_date=tr.session_date,
                    arm_name="C3_DRIFT_MATCHED_BENCHMARK",
                    symbol="QQQ",
                    direction=1,
                    event_id=tr.event_id,
                    event_type="DRIFT_MATCHED_QQQ",
                    catalyst_symbol="QQQ",
                    decision_minute_et=tr.decision_minute_et,
                    entry_minute_et=tr.entry_minute_et,
                    exit_minute_et=tr.exit_minute_et,
                    shares=shares,
                    entry_price=eb.open,
                    exit_price=xb.open,
                    notional_usd=entry_not,
                    turnover_usd=turnover,
                    gross_pnl_usd=gross,
                    fees_usd=fees,
                    slippage_cost_usd=turnover * (cfg.cost_bps_per_side / BPS_SCALE),
                    net_pnl_usd=gross - fees - turnover * (cfg.cost_bps_per_side / BPS_SCALE),
                    exit_reason="MATCHED_WINDOW",
                )
            )

    return ArmReplayResult(
        panel_name=panel_name,
        arm_name="C3_DRIFT_MATCHED_BENCHMARK",
        dates=scored_order,
        daily_gross=daily_gross,
        daily_turnover=daily_turnover,
        daily_fees=daily_fees,
        daily_observed_slip=daily_obs_slip,
        decisions=(),
        trades=tuple(trades),
        active_event_dates=frozenset(active_dates),
        rejections={},
        peak_concurrent_positions=reference.peak_concurrent_positions if reference else 0,
        peak_gross_weight=reference.peak_gross_weight if reference else 0.0,
        peak_bp_utilization_pct=reference.peak_bp_utilization_pct if reference else 0.0,
    )


# ---------------------------------------------------------------------------
# Causality perturbation audit
# ---------------------------------------------------------------------------


def verify_causality_perturbation(
    sessions: Sequence[EventSessionData],
    catalog: EventCatalog,
    *,
    arm_name: str = "E7_EVENT_COMPOSITE_SELECT",
    config: EventEngineConfig | None = None,
    cut_session_idx: int | None = None,
    cut_minute_et: int = 60,
) -> dict[str, Any]:
    """Mutate future bars AND inject future SEC events strictly after cut; assert bit-for-bit parity."""
    if not sessions:
        return {"passed": True, "decisions_checked": 0, "mismatches": 0}
    c_idx = cut_session_idx if cut_session_idx is not None else len(sessions) // 2
    c_idx = max(0, min(len(sessions) - 1, c_idx))
    cut_date = sessions[c_idx].date
    cfg = config or EventEngineConfig()

    base = replay_event_arm("CAUSALITY_AUDIT", sessions, catalog, arm_name, config=cfg)

    # Mutate all bars strictly after `(cut_date, cut_minute_et)`
    mutated_sessions: list[EventSessionData] = []
    for s in sessions:
        if s.date < cut_date:
            mutated_sessions.append(s)
        elif s.date == cut_date:
            new_sym_bars: dict[str, dict[int, MinuteBar]] = {}
            for sym, bars in s.bars_by_sym.items():
                new_bars: dict[int, MinuteBar] = {}
                for m, b in bars.items():
                    if m <= cut_minute_et:
                        new_bars[m] = b
                    else:
                        new_bars[m] = MinuteBar(
                            open=b.open * 3.7,
                            high=b.high * 4.2,
                            low=b.low * 0.25,
                            close=b.close * 3.1,
                            volume=b.volume * 99.0 + 10_000.0,
                            vwap=b.vwap * 3.4,
                        )
                new_sym_bars[sym] = new_bars
            mutated_sessions.append(replace(s, bars_by_sym=new_sym_bars))
        else:
            new_sym_bars = {
                sym: {
                    m: MinuteBar(
                        open=b.open * 0.31,
                        high=b.high * 0.41,
                        low=b.low * 0.21,
                        close=b.close * 0.35,
                        volume=b.volume * 50.0 + 5_000.0,
                        vwap=b.vwap * 0.33,
                    )
                    for m, b in bars.items()
                }
                for sym, bars in s.bars_by_sym.items()
            }
            mutated_sessions.append(replace(s, bars_by_sym=new_sym_bars))

    # Inject synthetic future SEC filings strictly after `(cut_date, cut_minute_et)`
    cut_d = dt.date.fromisoformat(cut_date)
    inj_et = dt.datetime(cut_d.year, cut_d.month, cut_d.day, 9, 30, tzinfo=NY_TZ) + dt.timedelta(
        minutes=cut_minute_et + 10
    )
    inj_utc = inj_et.astimezone(UTC)
    synthetic_future = (
        EventRecord(
            event_id="SYNTH_FUTURE:NVDA:1",
            source="SEC_EDGAR",
            symbol="NVDA",
            cik="0001045810",
            sector="SEMICONDUCTORS",
            event_type="EARNINGS_8K_202",
            form="8-K",
            items=("2.02", "9.01"),
            filing_date=cut_date,
            acceptance_utc=inj_utc.isoformat(timespec="milliseconds").replace("+00:00", "Z"),
            acceptance_utc_ms=round(inj_utc.timestamp() * 1000.0),
        ),
    )
    mutated_catalog = replace(catalog, events=(*catalog.events, *synthetic_future))
    perturbed = replay_event_arm("CAUSALITY_AUDIT", mutated_sessions, mutated_catalog, arm_name, config=cfg)

    def _prefix(res: ArmReplayResult) -> list[tuple[Any, ...]]:
        out: list[tuple[Any, ...]] = []
        for d in res.decisions:
            if d.session_date < cut_date or (d.session_date == cut_date and d.entry_minute_et <= cut_minute_et):
                out.append(
                    (
                        d.session_date,
                        d.symbol,
                        d.direction,
                        d.decision_minute_et,
                        d.entry_minute_et,
                        d.event_id,
                        d.catalyst_symbol,
                        round(d.signal_score_bps, 9),
                        round(d.stop_distance_bps, 9),
                    )
                )
        return out

    p_base = _prefix(base)
    p_mut = _prefix(perturbed)
    mismatches = sum(1 for a, b in zip(p_base, p_mut, strict=False) if a != b) + abs(len(p_base) - len(p_mut))
    return {
        "passed": mismatches == 0,
        "cut_date": cut_date,
        "cut_minute_et": cut_minute_et,
        "decisions_checked": len(p_base),
        "mismatches": mismatches,
    }


# ---------------------------------------------------------------------------
# Statistical summary, concentration, and Jev v56 overlap diagnostics
# ---------------------------------------------------------------------------


def summarize_arm_result(
    res: ArmReplayResult,
    *,
    cost_bps_per_side: float = HEADLINE_COST_BPS,
    n_trials: int = len(TRADABLE_ARMS),
) -> dict[str, Any]:
    """Compute full economic, risk, concentration, and era-transfer metrics for one arm."""
    daily = res.daily_net_series(cost_bps_per_side)
    n_days = len(daily)
    arr = np.asarray(daily, dtype=np.float64)
    total_net = float(arr.sum()) if n_days else 0.0
    mean_daily = float(arr.mean()) if n_days else 0.0
    std_daily = float(arr.std(ddof=1)) if n_days > 1 else 0.0
    sharpe = (mean_daily / std_daily) * math.sqrt(252.0) if std_daily > 0.0 else 0.0
    downside = arr[arr < 0.0]
    down_std = float(math.sqrt(np.mean(downside**2))) if downside.size > 0 else 0.0
    sortino = (mean_daily / down_std) * math.sqrt(252.0) if down_std > 0.0 else 0.0

    cum = np.cumsum(arr) if n_days else np.asarray([], dtype=np.float64)
    peak = np.maximum.accumulate(np.concatenate(([0.0], cum)))[1:] if n_days else np.asarray([], dtype=np.float64)
    max_dd = float(np.max(peak - cum)) if n_days else 0.0
    calmar = (mean_daily * 252.0) / max_dd if max_dd > 0.0 else 0.0

    n_active_days = len(res.active_event_dates)
    cond_mean = total_net / n_active_days if n_active_days > 0 else 0.0
    total_turnover = sum(res.daily_turnover.values())
    total_fees = sum(res.daily_fees.values())
    total_gross = sum(res.daily_gross.values())

    # Trade-level attribution
    trade_nets: list[float] = []
    long_net = 0.0
    short_net = 0.0
    long_n = 0
    short_n = 0
    sym_pnl: dict[str, float] = defaultdict(float)
    hold_mins: list[int] = []
    trade_bps: list[float] = []
    for tr in res.trades:
        slip = tr.slippage_cost_usd if res.uses_observed_spread else tr.turnover_usd * (cost_bps_per_side / BPS_SCALE)
        tnet = tr.gross_pnl_usd - tr.fees_usd - slip
        trade_nets.append(tnet)
        if tr.direction == 1:
            long_net += tnet
            long_n += 1
        else:
            short_net += tnet
            short_n += 1
        sym_pnl[tr.symbol] += tnet
        hold_mins.append(max(0, tr.exit_minute_et - tr.entry_minute_et))
        if tr.notional_usd > 0.0:
            trade_bps.append((tnet / tr.notional_usd) * BPS_SCALE)

    win_rate = (sum(1 for x in trade_nets if x > 0.0) / len(trade_nets)) if trade_nets else 0.0

    # LOSO concentration
    if sym_pnl and n_days:
        worst_drop_sym = max(sym_pnl, key=lambda s: sym_pnl[s])
        min_loso_total = total_net - sym_pnl[worst_drop_sym]
        min_loso_daily = min_loso_total / n_days
        top1_share = (sym_pnl[worst_drop_sym] / total_net) if total_net > 0.0 else None
    else:
        worst_drop_sym = None
        min_loso_daily = mean_daily
        top1_share = None

    sorted_days = sorted(daily, reverse=True)
    ex_best_day_daily = (sum(sorted_days[1:]) / n_days) if n_days > 1 else 0.0
    ex_top5_days_daily = (sum(sorted_days[5:]) / n_days) if n_days > 5 else 0.0

    by_year: dict[str, list[float]] = defaultdict(list)
    for d, val in zip(res.dates, daily, strict=True):
        by_year[d[:4]].append(val)
    yearly_daily = {yr: round(sum(vs) / len(vs), 2) for yr, vs in sorted(by_year.items())}

    dsr = float(deflated_sharpe_ratio(daily, n_trials=n_trials)) if n_days >= 10 and std_daily > 0.0 else 0.0

    cost_surface: dict[str, dict[str, float]] = {}
    if not res.uses_observed_spread:
        for bps in COST_TIERS_BPS:
            ser = res.daily_net_series(bps)
            mu = float(np.mean(ser)) if ser else 0.0
            sd = float(np.std(ser, ddof=1)) if len(ser) > 1 else 0.0
            sr = (mu / sd) * math.sqrt(252.0) if sd > 0.0 else 0.0
            cost_surface[f"{int(bps)}bp"] = {
                "totalNetUsd": round(float(sum(ser)), 2),
                "meanDailyUsd": round(mu, 2),
                "sharpe": round(sr, 3),
            }

    return {
        "panel": res.panel_name,
        "arm": res.arm_name,
        "nSessions": n_days,
        "nActiveEventSessions": n_active_days,
        "nTrades": len(res.trades),
        "totalGrossUsd": round(total_gross, 2),
        "totalFeesUsd": round(total_fees, 2),
        "totalTurnoverUsd": round(total_turnover, 2),
        "totalNetUsd": round(total_net, 2),
        "meanDailyUsd": round(mean_daily, 2),
        "conditionalActiveDayUsd": round(cond_mean, 2),
        "sharpe": round(sharpe, 3),
        "sortino": round(sortino, 3),
        "maxDrawdownUsd": round(max_dd, 2),
        "calmar": round(calmar, 3),
        "winRate": round(win_rate, 4),
        "avgTradeBps": round(float(np.mean(trade_bps)), 2) if trade_bps else 0.0,
        "avgHoldMinutes": round(float(np.mean(hold_mins)), 1) if hold_mins else 0.0,
        "longTrades": long_n,
        "longNetUsd": round(long_net, 2),
        "shortTrades": short_n,
        "shortNetUsd": round(short_net, 2),
        "worstDropSymbol": worst_drop_sym,
        "minLosoDailyUsd": round(min_loso_daily, 2),
        "top1SymbolShare": round(top1_share, 4) if top1_share is not None else None,
        "exBestDayDailyUsd": round(ex_best_day_daily, 2),
        "exTop5DaysDailyUsd": round(ex_top5_days_daily, 2),
        "peakConcurrentPositions": res.peak_concurrent_positions,
        "peakGrossWeight": round(res.peak_gross_weight, 4),
        "peakBpUtilizationPct": round(res.peak_bp_utilization_pct, 2),
        "dsr": round(dsr, 4),
        "yearlyDailyUsd": yearly_daily,
        "costSurface": cost_surface,
        "rejections": res.rejections,
        "isHindsightOracle": res.is_hindsight_oracle,
        "usesObservedSpread": res.uses_observed_spread,
        "shadowOnly": SHADOW_ONLY,
        "authorizedForExecution": AUTHORIZED_FOR_EXECUTION,
    }


def paired_comparison(
    candidate: ArmReplayResult,
    control: ArmReplayResult,
    *,
    cost_bps_per_side: float = HEADLINE_COST_BPS,
) -> dict[str, Any]:
    """Paired session-level delta, t-stat, circular block bootstrap CI, and sign-flip p-value."""
    c_map = dict(zip(candidate.dates, candidate.daily_net_series(cost_bps_per_side), strict=True))
    b_map = dict(zip(control.dates, control.daily_net_series(cost_bps_per_side), strict=True))
    common_dates = sorted(set(c_map) & set(b_map))
    if not common_dates:
        return {"nDates": 0, "meanDeltaUsd": 0.0, "pairedT": 0.0, "pSignFlip": 1.0, "bootPPos": 0.0}
    diffs = [c_map[d] - b_map[d] for d in common_dates]
    arr = np.asarray(diffs, dtype=np.float64)
    mu = float(arr.mean())
    sd = float(arr.std(ddof=1)) if len(diffs) > 1 else 0.0
    t_stat = mu / (sd / math.sqrt(len(diffs))) if sd > 0.0 else 0.0
    boot = circular_block_bootstrap_ci(
        diffs, block_len=BOOTSTRAP_BLOCK_LEN, n_draws=BOOTSTRAP_DRAWS, seed=BOOTSTRAP_SEED
    )
    p_flip = paired_block_sign_flip_p(
        diffs, block_len=BOOTSTRAP_BLOCK_LEN, n_draws=BOOTSTRAP_DRAWS, seed=BOOTSTRAP_SEED
    )
    return {
        "nDates": len(common_dates),
        "meanDeltaUsd": round(mu, 2),
        "totalDeltaUsd": round(float(arr.sum()), 2),
        "pairedT": round(t_stat, 3),
        "bootCi95LowUsd": round(boot["ci95Low"], 2),
        "bootCi95HighUsd": round(boot["ci95High"], 2),
        "bootPPos": round(boot["pPositive"], 4),
        "pSignFlip": round(p_flip, 4),
    }


def compute_jev_overlap_summary(
    bundle_dir: Path,
    event_decisions: Sequence[EventSelectionDecision],
) -> dict[str, Any]:
    """Measure date/symbol overlap between shadow event selections and live Jev receipts."""
    receipts_path = bundle_dir / "live-pg/jev_completed_receipts.tsv.gz"
    iex_path = bundle_dir / "live-ch/iex_1m_bars_20260824_20261218.tsv.gz"
    if not receipts_path.is_file() or not iex_path.is_file():
        return {"available": False}
    rth_bars, pre_bars, prev_close, qqq_vwap = load_iex_bars(iex_path)
    proposals_by_date = load_jev_receipts(receipts_path, rth_bars, pre_bars, prev_close, qqq_vwap)
    jev_sym_dates = {(p.symbol, p.session_date) for plist in proposals_by_date.values() for p in plist}
    jev_dates = set(proposals_by_date)
    ev_in_window = [d for d in event_decisions if d.session_date in jev_dates]
    overlap = sum(1 for d in ev_in_window if (d.symbol, d.session_date) in jev_sym_dates)
    return {
        "available": True,
        "jevReceiptSessions": len(jev_dates),
        "jevUniqueSymbolDays": len(jev_sym_dates),
        "eventSelectionsInJevWindow": len(ev_in_window),
        "overlappingSymbolDays": overlap,
        "orthogonalNewSymbolDays": len(ev_in_window) - overlap,
    }


# ---------------------------------------------------------------------------
# Full 5-panel empirical study runner & report generator
# ---------------------------------------------------------------------------


def _evaluate_panel(
    panel_name: str,
    sessions: Sequence[EventSessionData],
    catalog: EventCatalog,
    *,
    config: EventEngineConfig,
    scored_dates: frozenset[str] | None = None,
    spread_map: Mapping[tuple[str, str, int], tuple[float, float]] | None = None,
    q_panels: Mapping[tuple[str, str], Mapping[int, HftQuoteBucket5s]] | None = None,
    t_panels: Mapping[tuple[str, str], Mapping[int, HftTradeBucket5s]] | None = None,
) -> tuple[dict[str, Any], dict[str, ArmReplayResult]]:
    arm_results: dict[str, ArmReplayResult] = {}
    for arm in (*TRADABLE_ARMS, "C1_NON_EVENT_SHOCK_MATCHED", "C2_SHIFTED_EVENT_PLACEBO", *ORACLE_ARMS):
        arm_results[arm] = replay_event_arm(
            panel_name,
            sessions,
            catalog,
            arm,
            config=config,
            scored_dates=scored_dates,
            spread_map=spread_map,
            q_panels=q_panels,
            t_panels=t_panels,
        )
    arm_results["C3_DRIFT_MATCHED_BENCHMARK"] = replay_event_arm(
        panel_name,
        sessions,
        catalog,
        "C3_DRIFT_MATCHED_BENCHMARK",
        config=config,
        scored_dates=scored_dates,
        benchmark_reference=arm_results["E7_EVENT_COMPOSITE_SELECT"],
    )

    summaries = {
        arm: summarize_arm_result(res, cost_bps_per_side=config.cost_bps_per_side, n_trials=len(TRADABLE_ARMS))
        for arm, res in arm_results.items()
    }
    e7 = arm_results["E7_EVENT_COMPOSITE_SELECT"]
    comparisons = {
        "E7_vs_C1_NON_EVENT": paired_comparison(
            e7, arm_results["C1_NON_EVENT_SHOCK_MATCHED"], cost_bps_per_side=config.cost_bps_per_side
        ),
        "E7_vs_C2_PLACEBO": paired_comparison(
            e7, arm_results["C2_SHIFTED_EVENT_PLACEBO"], cost_bps_per_side=config.cost_bps_per_side
        ),
        "E7_vs_C3_DRIFT": paired_comparison(
            e7, arm_results["C3_DRIFT_MATCHED_BENCHMARK"], cost_bps_per_side=config.cost_bps_per_side
        ),
        "E1_vs_C1_NON_EVENT": paired_comparison(
            arm_results["E1_OWN_EARNINGS_CONT"],
            arm_results["C1_NON_EVENT_SHOCK_MATCHED"],
            cost_bps_per_side=config.cost_bps_per_side,
        ),
        "E3_vs_C2_PLACEBO": paired_comparison(
            arm_results["E3_SECTOR_PROP_CONT"],
            arm_results["C2_SHIFTED_EVENT_PLACEBO"],
            cost_bps_per_side=config.cost_bps_per_side,
        ),
    }

    # CSCV PBO across the 7 tradable arms
    tradable_map = {a: arm_results[a].daily_net_series(config.cost_bps_per_side) for a in TRADABLE_ARMS}
    pbo_sortino = None
    pbo_mean = None
    if tradable_map and len(next(iter(tradable_map.values()))) >= 16:
        raw_sortino = _compute_cscv_pbo_metric(tradable_map, metric="sortino", groups=8)
        raw_mean = _compute_cscv_pbo_metric(tradable_map, metric="mean", groups=8)
        pbo_sortino = round(float(raw_sortino), 4) if raw_sortino is not None else None
        pbo_mean = round(float(raw_mean), 4) if raw_mean is not None else None

    panel_obj = {
        "panel": panel_name,
        "nSessions": len(arm_results["E7_EVENT_COMPOSITE_SELECT"].dates),
        "barMinutes": sessions[0].bar_minutes if sessions else 0,
        "arms": summaries,
        "comparisons": comparisons,
        "cscvPboTradableArms": {"sortinoS8": pbo_sortino, "meanS8": pbo_mean},
    }
    return panel_obj, arm_results


def _verify_vault_sha256(bundle_dir: Path, hft_dir: Path) -> dict[str, str]:
    digests: dict[str, str] = {}
    for label, root, expected in (
        ("jev-compound-v1", bundle_dir, EXPECTED_COMPOUND_MANIFEST_SHA256),
        ("jev-hft-pack-v1", hft_dir, EXPECTED_HFT_MANIFEST_SHA256),
    ):
        mp = root / "MANIFEST.json"
        raw, sha = read_evidence(mp, expected)
        digests[f"{label}/MANIFEST.json"] = sha
        _ = raw
    return digests


def run_full_event_study(
    bundle_dir: Path = DEFAULT_COMPOUND_VAULT,
    hft_dir: Path = DEFAULT_HFT_VAULT,
    *,
    event_cache_path: Path | None = None,
    equity_usd: float = DEFAULT_EQUITY_USD,
    refresh_events: bool = False,
) -> tuple[dict[str, Any], str]:
    """Run the full 5-panel causal event-driven opportunity selection study at `$93,005.28`."""
    vault_digests = _verify_vault_sha256(bundle_dir, hft_dir)

    sip_5m_path = bundle_dir / "sip-multiyear/alpaca_sip_5m_rth_exact62_20160104_20231229.tsv.gz"
    cal_1623_path = bundle_dir / "sip-multiyear/calendar_2016_2023.json"
    sip_1m_path = bundle_dir / "sip-multiyear/alpaca_sip_1m_rth_bayn21_20240102_20261125.tsv.gz"
    cal_2426_path = bundle_dir / "sip-multiyear/calendar_2024_2026.json"
    iex_1m_path = bundle_dir / "live-ch/iex_1m_bars_20260824_20261218.tsv.gz"
    quotes_1m_path = bundle_dir / "sip-multiyear/quotes_1m_spreads_20260824_20261125.tsv.gz"

    # Build combined exchange session date set for FOMC validation
    _, cm1623, _ = load_exchange_calendar_map(cal_1623_path)
    _, cm2426, _ = load_exchange_calendar_map(cal_2426_path)
    all_valid_dates = frozenset({*cm1623.keys(), *cm2426.keys()})

    if refresh_events and event_cache_path is not None and event_cache_path.exists():
        event_cache_path.unlink()
    catalog = fetch_sec_edgar_event_catalog(
        sorted({*SIP59_SYMBOLS, *IEX22_SYMBOLS}),
        cutoff_date=DEV_CUTOFF_DATE,
        start_date="2015-10-01",
        valid_session_dates=all_valid_dates,
        cache_path=event_cache_path,
    )
    catalog_sha = hashlib.sha256(event_cache_path.read_bytes()).hexdigest() if event_cache_path else None

    type_counts = Counter(e.event_type for e in catalog.events)
    src_counts = Counter(e.source for e in catalog.events)
    aligned_all = align_events_to_sessions(
        catalog,
        sorted(all_valid_dates),
        {**cm1623, **cm2426},
        bar_minutes=1,
        decision_latency_seconds=60,
    )
    bucket_counts = Counter(ae.timing_bucket for ae in aligned_all)

    panels: dict[str, Any] = {}

    # Panel 1: DEV_SIP_5M_2016_2023 (59 symbols, 2,012 sessions)
    s_5m = load_sip_5m_sessions(sip_5m_path, cal_1623_path, symbols=SIP59_SYMBOLS)
    cfg_5m = EventEngineConfig(
        equity_usd=equity_usd,
        max_gross_weight=1.0,
        decision_latency_seconds=300,
        cost_bps_per_side=HEADLINE_COST_BPS,
    )
    panels["DEV_SIP_5M_2016_2023"], _ = _evaluate_panel("DEV_SIP_5M_2016_2023", s_5m, catalog, config=cfg_5m)
    causality_5m = verify_causality_perturbation(s_5m, catalog, config=cfg_5m, cut_minute_et=60)
    del s_5m

    # Panel 2: DEV_SIP_1M_2024_2025 (strictly < 2026-01-01)
    s_dev_1m = load_sip_1m_sessions(
        sip_1m_path, cal_2426_path, start_date="2024-01-01", end_date_exclusive="2026-01-01", symbols=BAYN21_SYMBOLS
    )
    cfg_1m = EventEngineConfig(
        equity_usd=equity_usd,
        max_gross_weight=1.0,
        decision_latency_seconds=60,
        cost_bps_per_side=HEADLINE_COST_BPS,
    )
    panels["DEV_SIP_1M_2024_2025"], _ = _evaluate_panel("DEV_SIP_1M_2024_2025", s_dev_1m, catalog, config=cfg_1m)
    causality_1m = verify_causality_perturbation(s_dev_1m, catalog, config=cfg_1m, cut_minute_et=60)

    # Panel 3: OOT_SIP_1M_2026 (2026-01-01..2026-11-25, causal warmup from tail of 2025)
    s_oot_raw = load_sip_1m_sessions(
        sip_1m_path, cal_2426_path, start_date="2026-01-01", end_date_exclusive="2027-01-01", symbols=BAYN21_SYMBOLS
    )
    warmup = s_dev_1m[-20:]
    oot_dates = frozenset(s.date for s in s_oot_raw)
    panels["OOT_SIP_1M_2026"], _ = _evaluate_panel(
        "OOT_SIP_1M_2026",
        [*warmup, *s_oot_raw],
        catalog,
        config=cfg_1m,
        scored_dates=oot_dates,
    )
    del s_dev_1m, s_oot_raw

    # Panel 4: LIVE_IEX_1M_SPREAD_2026 (83 sessions fixed cost + 67 spread-covered observed half-spread)
    s_iex, spread_map = load_iex_1m_and_spreads(iex_1m_path, quotes_1m_path, cal_2426_path)
    panels["LIVE_IEX_1M_FIXED_2026"], iex_arms = _evaluate_panel(
        "LIVE_IEX_1M_FIXED_2026", s_iex, catalog, config=cfg_1m
    )
    spread_dates = frozenset({d for (_s, d, _m) in spread_map})
    cfg_iex_obs = replace(cfg_1m, spread_field="median_half", max_spread_bps_cap=25.0)
    panels["LIVE_IEX_1M_OBS_SPREAD_2026"], _ = _evaluate_panel(
        "LIVE_IEX_1M_OBS_SPREAD_2026",
        s_iex,
        catalog,
        config=cfg_iex_obs,
        scored_dates=spread_dates,
        spread_map=spread_map,
    )

    # Panel 5: LIVE_HFT_5S_QUOTE_2026 (23 quote-covered sessions + latency sweep +5s/+10s/+60s)
    hft_dates = frozenset(s.date for s in s_iex if s.date >= "2026-11-16" and s.date != HFT_MISSING_QUOTE_DATE)
    q_panels, t_panels, q_dates = load_hft_5s_panels_for_dates(hft_dir, IEX22_SYMBOLS, hft_dates)
    active_hft_dates = frozenset(d for d in hft_dates if d in q_dates)
    cfg_hft_5s = replace(cfg_1m, hft_entry_latency_ms=5_000, hft_max_spread_bps=25.0)
    panels["LIVE_HFT_5S_QUOTE_2026"], _ = _evaluate_panel(
        "LIVE_HFT_5S_QUOTE_2026",
        s_iex,
        catalog,
        config=cfg_hft_5s,
        scored_dates=active_hft_dates,
        q_panels=q_panels,
        t_panels=t_panels,
    )
    hft_latency_sweep: dict[str, dict[str, Any]] = {}
    for lat_ms in (5_000, 10_000, 60_000):
        lat_cfg = replace(cfg_hft_5s, hft_entry_latency_ms=lat_ms)
        lat_res = replay_event_arm(
            "LIVE_HFT_5S_QUOTE_2026",
            s_iex,
            catalog,
            "E7_EVENT_COMPOSITE_SELECT",
            config=lat_cfg,
            scored_dates=active_hft_dates,
            q_panels=q_panels,
            t_panels=t_panels,
        )
        hft_latency_sweep[f"{lat_ms // 1000}s"] = summarize_arm_result(lat_res)

    jev_overlap = compute_jev_overlap_summary(bundle_dir, iex_arms["E7_EVENT_COMPOSITE_SELECT"].decisions)

    # Honest strict promotion gate evaluation
    best_dev5m = max((panels["DEV_SIP_5M_2016_2023"]["arms"][a]["meanDailyUsd"] for a in TRADABLE_ARMS), default=-999.0)
    best_dev1m = max((panels["DEV_SIP_1M_2024_2025"]["arms"][a]["meanDailyUsd"] for a in TRADABLE_ARMS), default=-999.0)
    best_oot1m = max((panels["OOT_SIP_1M_2026"]["arms"][a]["meanDailyUsd"] for a in TRADABLE_ARMS), default=-999.0)
    e7_vs_c2_dev5m = panels["DEV_SIP_5M_2016_2023"]["comparisons"]["E7_vs_C2_PLACEBO"]
    e7_vs_c1_dev5m = panels["DEV_SIP_5M_2016_2023"]["comparisons"]["E7_vs_C1_NON_EVENT"]
    e7_iex_obs = panels["LIVE_IEX_1M_OBS_SPREAD_2026"]["arms"]["E7_EVENT_COMPOSITE_SELECT"]
    e7_hft = panels["LIVE_HFT_5S_QUOTE_2026"]["arms"]["E7_EVENT_COMPOSITE_SELECT"]
    gates = {
        "causality_5m_passed": bool(causality_5m["passed"]),
        "causality_1m_passed": bool(causality_1m["passed"]),
        "dev_5m_positive_3bp": best_dev5m > 0.0,
        "dev_1m_positive_3bp": best_dev1m > 0.0,
        "oot_1m_2026_positive_3bp": best_oot1m > 0.0,
        "beats_placebo_dev5m_p_le_005": (e7_vs_c2_dev5m["meanDeltaUsd"] > 0.0 and e7_vs_c2_dev5m["pSignFlip"] <= 0.05),
        "beats_non_event_dev5m": e7_vs_c1_dev5m["meanDeltaUsd"] > 0.0,
        "live_iex_obs_spread_positive": e7_iex_obs["meanDailyUsd"] > 0.0,
        "live_hft_5s_quote_positive": e7_hft["meanDailyUsd"] > 0.0,
        "approaches_target_scale_gt_200_per_day": best_oot1m >= 200.0 and best_dev5m >= 200.0,
    }
    verdict = "PROMOTE_SHADOW_CANDIDATE" if all(gates.values()) else "NO_PROMOTION"

    report: dict[str, Any] = {
        "schemaVersion": SCHEMA_VERSION_REPORT,
        "verdict": verdict,
        "gates": gates,
        "shadowOnly": SHADOW_ONLY,
        "authorizedForExecution": AUTHORIZED_FOR_EXECUTION,
        "capitalUsd": equity_usd,
        "grossCapWeight": 1.0,
        "devCutoffDate": DEV_CUTOFF_DATE,
        "headlineCostBpsPerSide": HEADLINE_COST_BPS,
        "vaultDigests": vault_digests,
        "eventCatalog": {
            "schemaVersion": catalog.schema_version,
            "sha256": catalog_sha,
            "totalEvents": len(catalog.events),
            "symbolCikCount": len(catalog.symbol_ciks),
            "bySource": dict(sorted(src_counts.items())),
            "byEventType": dict(sorted(type_counts.items())),
            "byTimingBucket": dict(sorted(bucket_counts.items())),
            "sources": catalog.sources,
        },
        "causalityAudit": {"dev_5m": causality_5m, "dev_1m": causality_1m},
        "panels": panels,
        "hftLatencySweepE7": hft_latency_sweep,
        "jevV56Overlap": jev_overlap,
        "limitations": [
            "SEC EDGAR covers 44 equities (ETFs lack 8-K filings); foreign ADRs TSM/ASML emit 6-K/20-F.",
            "2016-2023 SIP history is 5m bars (59 symbols); 2024-2026 SIP is 1m bars (21 symbols).",
            "Live IEX quotes reflect one venue (wide spreads); modeled results are NOT actual fills.",
            "Auto Ontology ask_question timed out at 90s; events use direct SEC EDGAR and Fed sources.",
            "New decision rules remain strictly shadow-only pending live forward evidence and review.",
        ],
    }

    md = render_markdown_report(report)
    return report, md


def render_markdown_report(report: Mapping[str, Any]) -> str:
    """Render a compact, readable Markdown summary of the 5-panel event study."""
    c5 = report["causalityAudit"]["dev_5m"]
    c1 = report["causalityAudit"]["dev_1m"]
    ec = report["eventCatalog"]
    lines = [
        "# Bayn Jev Wave 2: Event-Driven Intraday Opportunity Selection Study",
        "",
        f"- **Verdict**: `{report['verdict']}` (shadow-only; `authorizedForExecution={report['authorizedForExecution']}`)",  # noqa: E501
        f"- **Capital**: `${report['capitalUsd']:,.2f}` fixed (`{report['grossCapWeight']:.1f}x` gross, 150% short)",
        f"- **Headline Cost**: `{report['headlineCostBpsPerSide']} bp/side` + SEC/CAT/TAF fees + prior-bar vol caps",
        f"- **Dev Cutoff**: `<= {report['devCutoffDate']}`",
        f"- **Event Catalog**: `{ec['totalEvents']:,}` verified ex-ante events ({ec['byEventType']})",
        f"- **Timing Buckets**: `{ec['byTimingBucket']}`",
        f"- **Causality Audit**: 5m passed=`{c5['passed']}` (checked `{c5['decisions_checked']}`, "
        f"mismatches `{c5['mismatches']}`), 1m passed=`{c1['passed']}` "
        f"(checked `{c1['decisions_checked']}`, mismatches `{c1['mismatches']}`)",
        "",
        "## Headline Results Across All Panels (`$/session` unconditional, incl. non-event days)",
        "",
        "| Panel | Arm | Days | Active | Trades | $/day | Act $/d | SR | MaxDD $ | WR | MinLOSO | ExBest |",
        "|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|",
    ]
    for pname, pobj in report["panels"].items():
        for arm in (
            "E1_OWN_EARNINGS_CONT",
            "E2_OWN_EARNINGS_FADE",
            "E3_SECTOR_PROP_CONT",
            "E4_SECTOR_PROP_HEDGED",
            "E5_INTRADAY_8K_SHOCK",
            "E6_FOMC_POST1400_DRIFT",
            "E7_EVENT_COMPOSITE_SELECT",
            "C1_NON_EVENT_SHOCK_MATCHED",
            "C2_SHIFTED_EVENT_PLACEBO",
            "C3_DRIFT_MATCHED_BENCHMARK",
            "O1_HINDSIGHT_EVENT_CEILING",
        ):
            a = pobj["arms"][arm]
            lines.append(
                f"| `{pname}` | `{arm}` | {a['nSessions']} | {a['nActiveEventSessions']} | {a['nTrades']} | "
                f"{a['meanDailyUsd']:.2f} | {a['conditionalActiveDayUsd']:.2f} | {a['sharpe']:.2f} | "
                f"{a['maxDrawdownUsd']:.0f} | {a['winRate']:.3f} | {a['minLosoDailyUsd']:.2f} | "
                f"{a['exBestDayDailyUsd']:.2f} |"
            )

    lines.extend(
        [
            "",
            "## Paired Controls (`E7_EVENT_COMPOSITE_SELECT` deltas at headline cost)",
            "",
            "| Panel | Comparison | Mean Delta $/d | Paired t | 95% Boot CI | Boot P(>0) | Sign-Flip p |",
            "|---|---|---:|---:|---|---:|---:|",
        ]
    )
    for pname, pobj in report["panels"].items():
        for cname, c in pobj["comparisons"].items():
            lines.append(
                f"| `{pname}` | `{cname}` | {c['meanDeltaUsd']:.2f} | {c['pairedT']:.2f} | "
                f"[{c.get('bootCi95LowUsd', 0.0):.2f}, {c.get('bootCi95HighUsd', 0.0):.2f}] | "
                f"{c['bootPPos']:.3f} | {c['pSignFlip']:.4f} |"
            )

    lines.extend(["", "## Gates", ""])
    for gk, gv in report["gates"].items():
        lines.append(f"- `{gk}`: `{'PASS' if gv else 'FAIL'}`")
    lines.extend(["", "## HFT 5s Latency Sweep (`E7_EVENT_COMPOSITE_SELECT`)", ""])
    for lat, a in report["hftLatencySweepE7"].items():
        lines.append(f"- `+{lat}`: `{a['nTrades']}` trades, `${a['meanDailyUsd']:.2f}/d`, SR `{a['sharpe']:.2f}`")
    lines.extend(["", "## Limitations", ""])
    for lim in report["limitations"]:
        lines.append(f"- {lim}")
    return "\n".join(lines) + "\n"


def main(argv: Sequence[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--bundle-dir", type=Path, default=DEFAULT_COMPOUND_VAULT)
    parser.add_argument("--hft-dir", type=Path, default=DEFAULT_HFT_VAULT)
    parser.add_argument("--event-cache", type=Path, default=Path("/tmp/bayn-event-work/events_2016_20261224.json.gz"))
    parser.add_argument("--output-dir", type=Path, default=Path("/tmp/bayn-event-work/study_out"))
    parser.add_argument("--equity-usd", type=float, default=DEFAULT_EQUITY_USD)
    parser.add_argument("--refresh-events", action="store_true")
    args = parser.parse_args(argv)

    report, md = run_full_event_study(
        args.bundle_dir,
        args.hft_dir,
        event_cache_path=args.event_cache,
        equity_usd=args.equity_usd,
        refresh_events=args.refresh_events,
    )
    args.output_dir.mkdir(parents=True, exist_ok=True)
    json_path = args.output_dir / "study_summary.json"
    md_path = args.output_dir / "study_report.md"
    json_bytes = (json.dumps(report, indent=2, sort_keys=True) + "\n").encode("utf-8")
    j_sha = write_verified(json_path, json_bytes, inputs=())
    m_sha = write_verified(md_path, md.encode("utf-8"), inputs=())
    print(f"verdict={report['verdict']}")
    print(f"events={report['eventCatalog']['totalEvents']} cache_sha256={report['eventCatalog']['sha256']}")
    print(f"summary_json={json_path} sha256={j_sha}")
    print(f"report_md={md_path} sha256={m_sha}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
