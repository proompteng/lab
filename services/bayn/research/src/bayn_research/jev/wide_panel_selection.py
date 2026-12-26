"""Point-in-time wide-panel selection and persistent idiosyncratic move study.

Evaluates opportunity-set expansion beyond the 21 Bayn symbols across:
  1. Immutable Consolidated SIP 5m ``exact62`` (59 actual symbols: 43 equities + 16 ETFs,
     2016-2020 DEV & 2021-2023 OOT, 2,012 sessions) vs matched narrower ``BAYN_EQ16``.
  2. Immutable Consolidated SIP 1m->5m ``bayn21`` (21 symbols: 17 equities + 4 ETFs,
     2024-2025 & 2026 OOT, 729 sessions).
  3. Free multi-sector Yahoo Finance v8 chart panels (202 symbols: 181 equities across
     11 GICS sectors + 21 ETFs; 2y 1h and 60d 5m through ``2026-12-24`` dev cutoff),
     cross-validated against Consolidated SIP ``bayn21`` on overlapping sessions.

Design invariants:
  - Strictly causal point-in-time eligibility, scoring, and sizing: slices only
    ``[:, :day_idx, :]`` and ``[:, day_idx, :decision_bar_idx + 1]``.
  - Zero phantom PnL clipping: stops are simulated bar-by-bar with gap-through fills;
    real tail losses flow verbatim to daily PnL, max drawdown, and min day.
  - Exact ``V7_2.5X_CAPPED`` risk envelope at fixed ``$93,005.28`` equity (4 slots,
    2.50x gross, 1.667x net, 1.50x per-position, <=2 same-direction per cluster,
    167bp risk budget, 375bp aggregate open risk, 150% short collateral inside 4.0x DTBP,
    and 5% prior-bar dollar-volume participation cap).
  - Explicitly separates ``unavailable_data`` from ``survivorship_disclosure``.
  - Shadow-only research module (``authorized_for_execution = False``). Never submits
    orders, reads credentials, touches databases, or mutates live policies.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import math
import subprocess
import time
import urllib.request
from collections import Counter
from collections.abc import Callable, Mapping, Sequence
from dataclasses import asdict, dataclass
from datetime import UTC, datetime
from pathlib import Path
from typing import Any, Literal
from zoneinfo import ZoneInfo

import numpy as np

from bayn_research.jev.hft_ofi_microstructure import (
    EXPECTED_COMPOUND_MANIFEST_SHA256,
    _sha256_file,
)
from bayn_research.jev.jev_metalabel_calibration import (
    calculate_effective_regulatory_fees,
    compute_cscv_pbo,
    run_block_bootstrap,
)

ET_ZONE = ZoneInfo("America/New_York")

DEFAULT_EQUITY_USD = 93_005.28
DEFAULT_COMPOUND_VAULT = Path("/var/cache/agents-shared/bayn/jev-compound-v1")
DEFAULT_YAHOO_CACHE_DIR = Path("/tmp/bayn_wide_panel_cache")
DEFAULT_PROOF_OUT = Path("/tmp/wide-panel-proof.txt")
DEFAULT_METRICS_OUT = Path("/tmp/wide-panel-metrics.json")

META_TICKER_CUTOFF_DATE = "2022-06-09"
DEV_CUTOFF_DATE = "2026-12-24"
TARGET_NET_PER_DAY_USD = 1_000.0
COST_TIERS_BPS: tuple[float, ...] = (0.0, 2.0, 3.0, 5.0, 10.0)
HEADLINE_COST_BPS = 3.0
BPS_SCALE = 10_000.0
BOOTSTRAP_DRAWS = 10_000
BOOTSTRAP_SEED = 20261226
DELISTING_DRAG_ANNUAL_PCTS: tuple[float, ...] = (0.0, 0.5, 1.0, 2.0)

EXACT62_REL_PATH = "sip-multiyear/alpaca_sip_5m_rth_exact62_20160104_20231229.tsv.gz"
CAL_2016_2023_REL_PATH = "sip-multiyear/calendar_2016_2023.json"
BAYN21_REL_PATH = "sip-multiyear/alpaca_sip_1m_rth_bayn21_20240102_20261125.tsv.gz"
CAL_2024_2026_REL_PATH = "sip-multiyear/calendar_2024_2026.json"
QUOTES_1M_REL_PATH = "sip-multiyear/quotes_1m_spreads_20260824_20261125.tsv.gz"

# Nominal 62 minus 59 present = 3 missing tickers documented as unavailable data.
EXACT62_NOMINAL_COUNT = 62
VERIFIED_DELISTED_404_PROBES: tuple[str, ...] = ("TWTR", "ATVI", "SIVB", "PXD")

SideMode = Literal["BOTH", "LONG", "SHORT", "LS_NEUTRAL"]

ETF_SYMBOLS: frozenset[str] = frozenset(
    {
        "SPY",
        "QQQ",
        "IWM",
        "SMH",
        "XLK",
        "XLF",
        "XLE",
        "XLV",
        "XLI",
        "XLY",
        "XLP",
        "XLU",
        "XLC",
        "XLB",
        "XLRE",
        "ARKK",
        "XBI",
        "GLD",
        "TLT",
        "IEF",
        "USO",
    }
)

BAYN_EQUITIES: frozenset[str] = frozenset(
    {
        "AAPL",
        "AMD",
        "AMZN",
        "AVGO",
        "COHR",
        "GOOGL",
        "INTC",
        "LITE",
        "META",
        "MRVL",
        "MSFT",
        "MU",
        "NFLX",
        "NVDA",
        "SNDK",
        "TSLA",
        "WDC",
    }
)

EXACT62_EQUITIES: frozenset[str] = frozenset(
    {
        "AAPL",
        "AMAT",
        "AMD",
        "AMZN",
        "ANET",
        "APP",
        "ARM",
        "ASML",
        "AVGO",
        "CEG",
        "COHR",
        "COIN",
        "CRDO",
        "CRWD",
        "GOOGL",
        "HOOD",
        "INTC",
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
        "SHOP",
        "SMCI",
        "SNDK",
        "SNOW",
        "SOFI",
        "SPOT",
        "TSLA",
        "TSM",
        "UBER",
        "VRT",
        "VST",
        "WDC",
    }
)

# 181 multi-sector liquid US equities mapped to their GICS / industry benchmark ETF.
_SECTOR_GROUPS: dict[str, tuple[str, ...]] = {
    "SMH": (
        "AMD",
        "AMAT",
        "ARM",
        "ASML",
        "AVGO",
        "COHR",
        "CRDO",
        "INTC",
        "KLAC",
        "LITE",
        "LRCX",
        "MRVL",
        "MU",
        "NVDA",
        "QCOM",
        "SMCI",
        "SNDK",
        "TSM",
        "TXN",
        "WDC",
    ),
    "XLK": (
        "AAPL",
        "ACN",
        "ADBE",
        "ADSK",
        "ANET",
        "APP",
        "CDNS",
        "CRM",
        "CRWD",
        "CSCO",
        "DDOG",
        "FTNT",
        "IBM",
        "INTU",
        "MSFT",
        "MSTR",
        "NET",
        "NOW",
        "ORCL",
        "PANW",
        "PLTR",
        "SHOP",
        "SNOW",
        "SNPS",
        "ZS",
    ),
    "XLY": (
        "AMZN",
        "BKNG",
        "CCL",
        "CMG",
        "F",
        "GM",
        "HD",
        "HLT",
        "LOW",
        "LULU",
        "MAR",
        "MCD",
        "NKE",
        "RCL",
        "SBUX",
        "TGT",
        "TSLA",
    ),
    "XLC": (
        "CHTR",
        "CMCSA",
        "DIS",
        "GOOGL",
        "META",
        "NFLX",
        "SPOT",
        "T",
        "TMUS",
        "VZ",
    ),
    "XLF": (
        "AIG",
        "AXP",
        "BAC",
        "BLK",
        "BX",
        "C",
        "CB",
        "COF",
        "COIN",
        "GS",
        "HOOD",
        "JPM",
        "KKR",
        "MA",
        "MS",
        "PGR",
        "PNC",
        "PYPL",
        "SCHW",
        "SOFI",
        "USB",
        "V",
        "WFC",
    ),
    "XLI": (
        "BA",
        "CAT",
        "CSX",
        "DE",
        "EMR",
        "ETN",
        "FDX",
        "GD",
        "GE",
        "HON",
        "LMT",
        "MMM",
        "NOC",
        "NSC",
        "PH",
        "RTX",
        "UBER",
        "UNP",
        "UPS",
        "URI",
        "VRT",
        "WM",
    ),
    "XLU": ("AEP", "CEG", "DUK", "EXC", "NEE", "SO", "VST"),
    "XLV": (
        "ABBV",
        "ABT",
        "AMGN",
        "BMY",
        "BSX",
        "CI",
        "DHR",
        "ELV",
        "GILD",
        "HCA",
        "ISRG",
        "JNJ",
        "LLY",
        "MRK",
        "PFE",
        "REGN",
        "SYK",
        "TMO",
        "UNH",
        "VRTX",
    ),
    "XLE": (
        "BKR",
        "COP",
        "CVX",
        "DVN",
        "EOG",
        "FANG",
        "HAL",
        "KMI",
        "MPC",
        "OXY",
        "PSX",
        "SLB",
        "VLO",
        "WMB",
        "XOM",
    ),
    "XLP": ("CL", "COST", "KO", "MDLZ", "MO", "PEP", "PG", "PM", "WMT"),
    "XLB": ("APD", "DD", "DOW", "FCX", "LIN", "NEM", "NUE", "SHW"),
    "XLRE": ("AMT", "EQIX", "O", "PLD", "SPG"),
}

SECTOR_ETF_BY_SYMBOL: dict[str, str] = {sym: etf for etf, members in _SECTOR_GROUPS.items() for sym in members}

WIDE_UNIVERSE_SYMBOLS: tuple[str, ...] = tuple(sorted(ETF_SYMBOLS | set(SECTOR_ETF_BY_SYMBOL.keys())))

# Empirical 1-minute SIP/IEX fallback constants calibrated on quotes_1m_spreads_20260824_20261125.tsv.gz
# where SPY/QQQ/IWM ~0.5-0.8bp, mega-cap liquid ~1.4-4bp, mid-ADV high-vol names scale with 1/sqrt(ADV).
_REF_ADV_USD = 5_000_000_000.0
_REF_SPREAD_FLOOR_BPS = 1.0
_REF_SPREAD_COEF_BPS = 1.5
_REF_SPREAD_ATR_SLOPE = 0.004
_REF_SPREAD_CAP_BPS = 25.0


@dataclass(frozen=True)
class V7RiskEnvelope:
    """Exact ``bayn.jev-portfolio-risk-policy.v2`` (``V7_2.5X_CAPPED``) envelope."""

    equity_usd: float = DEFAULT_EQUITY_USD
    max_concurrent_positions: int = 4
    max_gross_weight: float = 2.50
    max_net_weight: float = 1.667
    max_position_weight: float = 1.50
    max_same_direction_per_cluster: int = 2
    risk_budget_bps: float = 167.0
    max_aggregate_open_risk_bps: float = 375.0
    hard_halt_drawdown_bps: float = 400.0  # Causal entry halt reference only; never clips PnL.
    short_collateral_ratio: float = 1.50
    dtbp_multiplier: float = 4.0
    max_prior_bar_vol_participation: float = 0.05


@dataclass(frozen=True)
class UnavailableDataReport:
    """Explicit inventory of missing, truncated, or masked market data."""

    dataset_id: str
    nominal_symbol_count: int
    present_symbol_count: int
    missing_symbols_count: int
    late_listing_symbols: dict[str, str]
    meta_pre_cutoff_masked_bars: int
    meta_pre_cutoff_masked_sessions: int
    missing_open_session_pairs: int
    window_start: str
    window_end: str
    notes: tuple[str, ...]


@dataclass(frozen=True)
class SurvivorshipDisclosure:
    """Explicit survivorship bias audit separate from unavailable-data gaps."""

    is_survivorship_free: bool
    delisted_symbol_count: int
    verified_delisted_404_probes: tuple[str, ...]
    universe_selection_basis: str
    limitations: tuple[str, ...]


@dataclass(frozen=True)
class PanelProvenance:
    """Combined data provenance separating unavailable data from survivorship bias."""

    source_name: str
    bar_resolution: str
    feed: str
    unavailable_data: UnavailableDataReport
    survivorship_disclosure: SurvivorshipDisclosure


@dataclass(frozen=True)
class BarPanel:
    """Dense RTH OHLCV tensor of shape ``(S, D, B)`` with explicit provenance."""

    open: np.ndarray
    high: np.ndarray
    low: np.ndarray
    close: np.ndarray
    volume: np.ndarray
    symbols: tuple[str, ...]
    dates: tuple[str, ...]
    close_bar_index: np.ndarray
    bar_minutes: int
    provenance: PanelProvenance

    def __post_init__(self) -> None:
        shape = self.open.shape
        if len(shape) != 3:
            raise ValueError(f"Expected 3D panel arrays, got shape {shape}")
        for name, arr in (
            ("high", self.high),
            ("low", self.low),
            ("close", self.close),
            ("volume", self.volume),
        ):
            if arr.shape != shape:
                raise ValueError(f"Array {name} shape {arr.shape} != open shape {shape}")
        if shape[0] != len(self.symbols):
            raise ValueError(f"Symbol count mismatch: {shape[0]} != {len(self.symbols)}")
        if shape[1] != len(self.dates):
            raise ValueError(f"Date count mismatch: {shape[1]} != {len(self.dates)}")
        if self.close_bar_index.shape != (shape[1],):
            raise ValueError("close_bar_index length must equal number of dates")


@dataclass(frozen=True)
class SelectionConfig:
    """Strictly causal point-in-time selection and execution parameters."""

    decision_bar_idx: int = 5
    min_history_sessions: int = 18
    lookback_sessions: int = 20
    min_adv_usd: float = 25_000_000.0
    min_atr_bps: float = 50.0
    min_rvol: float = 1.3
    min_efficiency: float = 0.45
    min_abs_clv: float = 0.45
    min_idio_move_bps: float = 75.0
    min_gap_idio_bps: float = 100.0
    max_slots: int = 2
    fill_delay_bars: int = 0
    stop_atr_mult: float | None = None
    side_mode: SideMode = "BOTH"
    require_gap_confirm: bool = False
    static_survivors_only: bool = False
    use_bar_efficiency: bool = True


@dataclass
class EligibilityAudit:
    """Counts accounting for every symbol-session evaluated at decision time."""

    eligible: int = 0
    meta_masked: int = 0
    insufficient_history: int = 0
    low_adv: int = 0
    missing_open: int = 0
    missing_decision_bar: int = 0
    low_atr: int = 0
    static_cohort_excluded: int = 0

    def merge(self, other: EligibilityAudit) -> None:
        self.eligible += other.eligible
        self.meta_masked += other.meta_masked
        self.insufficient_history += other.insufficient_history
        self.low_adv += other.low_adv
        self.missing_open += other.missing_open
        self.missing_decision_bar += other.missing_decision_bar
        self.low_atr += other.low_atr
        self.static_cohort_excluded += other.static_cohort_excluded


@dataclass(frozen=True)
class CandidateScore:
    """Causal candidate score computed strictly at ``decision_bar_idx``."""

    symbol_idx: int
    symbol: str
    cluster: str
    side: int
    score: float
    r_idio_bps: float
    r_open_bps: float
    g_idio_bps: float
    rvol: float
    efficiency: float
    clv: float
    atr_bps: float
    adv_usd: float
    prior_bar_dv: float


@dataclass(frozen=True)
class SizedLeg:
    """Sized leg honoring every constraint of ``V7RiskEnvelope``."""

    candidate: CandidateScore
    weight: float
    notional_usd: float
    stop_bps: float | None


@dataclass(frozen=True)
class LegFill:
    """Realized simulated bar-by-bar fill and PnL decomposition for one leg."""

    symbol: str
    cluster: str
    side: int
    shares: int
    entry_bar: int
    exit_bar: int
    entry_price: float
    exit_price: float
    entry_notional: float
    exit_notional: float
    exit_reason: Literal["OPEN_TIME_EXIT", "STOP", "STOP_GAP"]
    gross_pnl_usd: float
    reg_fee_usd: float
    slippage_usd: float
    net_pnl_usd: float


@dataclass(frozen=True)
class DaySelectionResult:
    """Output of strictly causal point-in-time selection for one session."""

    session_date: str
    audit: EligibilityAudit
    eligible_symbols: tuple[str, ...]
    candidates: tuple[CandidateScore, ...]
    selected_legs: tuple[SizedLeg, ...]
    gross_weight: float
    net_weight: float
    aggregate_open_risk_bps: float
    bp_used_ratio: float


def _empty_provenance(
    source_name: str,
    bar_resolution: str,
    feed: str,
    symbols: Sequence[str],
    dates: Sequence[str],
) -> PanelProvenance:
    w0 = dates[0] if dates else ""
    w1 = dates[-1] if dates else ""
    return PanelProvenance(
        source_name=source_name,
        bar_resolution=bar_resolution,
        feed=feed,
        unavailable_data=UnavailableDataReport(
            dataset_id=source_name,
            nominal_symbol_count=len(symbols),
            present_symbol_count=len(symbols),
            missing_symbols_count=0,
            late_listing_symbols={},
            meta_pre_cutoff_masked_bars=0,
            meta_pre_cutoff_masked_sessions=0,
            missing_open_session_pairs=0,
            window_start=w0,
            window_end=w1,
            notes=(),
        ),
        survivorship_disclosure=SurvivorshipDisclosure(
            is_survivorship_free=False,
            delisted_symbol_count=0,
            verified_delisted_404_probes=VERIFIED_DELISTED_404_PROBES,
            universe_selection_basis="synthetic-or-static-panel",
            limitations=("Survivorship-free point-in-time delisted equity tape is unavailable.",),
        ),
    )


def estimate_empirical_spread_bps_per_side(adv_usd: float, atr_bps: float) -> float:
    """Estimate conservative per-side half-spread + impact proxy in bps.

    Calibrated monotonically in inverse sqrt(ADV) and daily volatility range from
    local ``quotes_1m_spreads_20260824_20261125.tsv.gz`` observations (half of quoted
    median spread on liquid consolidated venues; excludes sparse single-venue IEX artifacts).
    """
    safe_adv = max(1_000_000.0, float(adv_usd))
    safe_atr = max(0.0, float(atr_bps))
    inv_liq = math.sqrt(_REF_ADV_USD / safe_adv)
    est = max(_REF_SPREAD_FLOOR_BPS, _REF_SPREAD_COEF_BPS * inv_liq + _REF_SPREAD_ATR_SLOPE * safe_atr)
    return min(_REF_SPREAD_CAP_BPS, est)


def load_observed_spread_medians(bundle_dir: Path = DEFAULT_COMPOUND_VAULT) -> dict[str, float]:
    """Load median quoted 1m spread (full bid-ask, bps) per symbol from the local vault."""
    path = bundle_dir / QUOTES_1M_REL_PATH
    if not path.exists():
        return {}
    buckets: dict[str, list[float]] = {}
    proc = subprocess.Popen(["gzip", "-dc", str(path)], stdout=subprocess.PIPE, text=True, bufsize=1 << 18)
    assert proc.stdout is not None
    hdr = proc.stdout.readline().strip().split("\t")
    si = hdr.index("symbol")
    mi = hdr.index("median_spread_bps")
    for line in proc.stdout:
        parts = line.split("\t")
        if len(parts) <= max(si, mi):
            continue
        try:
            val = float(parts[mi])
        except ValueError:
            continue
        if math.isfinite(val) and val > 0.0:
            buckets.setdefault(parts[si], []).append(val)
    rc = proc.wait()
    if rc != 0:
        raise RuntimeError(f"gzip -dc failed on {path} with exit code {rc}")
    return {sym: float(np.median(vals)) for sym, vals in sorted(buckets.items()) if vals}


def _verify_compound_manifest(bundle_dir: Path) -> str:
    manifest_path = bundle_dir / "MANIFEST.json"
    digest = _sha256_file(manifest_path)
    if digest != EXPECTED_COMPOUND_MANIFEST_SHA256:
        raise ValueError(f"compound MANIFEST mismatch: {digest} != {EXPECTED_COMPOUND_MANIFEST_SHA256}")
    return digest


def _parse_calendar_close_minutes(cal_path: Path, max_date: str | None = None) -> dict[str, int]:
    raw = json.loads(cal_path.read_text(encoding="utf-8"))
    rows = raw["response"] if isinstance(raw, dict) and "response" in raw else raw
    if not isinstance(rows, list):
        raise ValueError(f"Unsupported calendar JSON shape in {cal_path}")
    out: dict[str, int] = {}
    for row in rows:
        d = str(row["date"])
        if max_date is not None and d > max_date:
            continue
        hh, mm = map(int, str(row["close"]).split(":"))
        out[d] = hh * 60 + mm - 570  # minutes after 09:30 ET
    return out


def _build_date_utc_offsets(dates: Sequence[str]) -> dict[str, int]:
    offsets: dict[str, int] = {}
    for d in dates:
        dt = datetime(int(d[:4]), int(d[5:7]), int(d[8:10]), 16, 0, tzinfo=UTC).astimezone(ET_ZONE)
        off = dt.utcoffset()
        offsets[d] = int(off.total_seconds() // 60) if off is not None else -300
    return offsets


def _summarize_missing_and_late(
    open_arr: np.ndarray,
    symbols: Sequence[str],
    dates: Sequence[str],
    *,
    meta_masked_bars: int,
    meta_masked_sessions: int,
) -> tuple[dict[str, str], int]:
    valid_open = np.isfinite(open_arr[:, :, 0]) & (open_arr[:, :, 0] > 0.0)
    missing_open_pairs = int(np.sum(~valid_open))
    late_listing: dict[str, str] = {}
    first_global = dates[0] if dates else ""
    for si, sym in enumerate(symbols):
        valid_days = np.where(valid_open[si])[0]
        if len(valid_days) == 0:
            late_listing[sym] = "NO_VALID_OPEN"
            continue
        first_d = dates[int(valid_days[0])]
        if first_d > first_global and not (sym == "META" and first_d == META_TICKER_CUTOFF_DATE):
            late_listing[sym] = first_d
    _ = meta_masked_bars, meta_masked_sessions
    return late_listing, missing_open_pairs


def load_exact62_5m_panel(
    bundle_dir: Path = DEFAULT_COMPOUND_VAULT,
    *,
    verify_manifest: bool = True,
) -> BarPanel:
    """Load immutable Consolidated SIP 5m ``exact62`` (2016-2023) via streaming ``gzip -dc``.

    Uses ``gzip -dc`` instead of Python ``gzip.open`` because the archive contains
    concatenated gzip members that trigger ``BadGzipFile`` mid-stream in stdlib ``gzip``.
    Unconditionally masks ``META < 2022-06-09``.
    """
    if verify_manifest:
        _verify_compound_manifest(bundle_dir)
    cal_close = _parse_calendar_close_minutes(bundle_dir / CAL_2016_2023_REL_PATH)
    dates = tuple(sorted(cal_close.keys()))
    d_idx = {d: i for i, d in enumerate(dates)}
    offsets = _build_date_utc_offsets(dates)
    close_bar_idx = np.array([min(77, max(0, (cal_close[d] // 5) - 1)) for d in dates], dtype=np.int64)

    tsv_path = bundle_dir / EXACT62_REL_PATH
    # First pass streams rows into compact per-symbol dicts only after header inspection.
    sym_rows: dict[str, list[tuple[int, int, float, float, float, float, float]]] = {}
    meta_masked_bars = 0
    meta_masked_sessions: set[str] = set()

    proc = subprocess.Popen(["gzip", "-dc", str(tsv_path)], stdout=subprocess.PIPE, text=True, bufsize=1 << 20)
    assert proc.stdout is not None
    hdr = proc.stdout.readline().strip().split("\t")
    si_col = hdr.index("symbol")
    ti_col = hdr.index("t")
    oi_col, hi_col, li_col, ci_col, vi_col = (
        hdr.index("o"),
        hdr.index("h"),
        hdr.index("l"),
        hdr.index("c"),
        hdr.index("v"),
    )
    for line in proc.stdout:
        parts = line.split("\t")
        sym = parts[si_col]
        ts = parts[ti_col]
        d = ts[:10]
        di = d_idx.get(d)
        if di is None:
            continue
        if sym == "META" and d < META_TICKER_CUTOFF_DATE:
            meta_masked_bars += 1
            meta_masked_sessions.add(d)
            continue
        em = int(ts[11:13]) * 60 + int(ts[14:16]) + offsets[d] - 570
        if em < 0 or em >= cal_close[d] or (em % 5) != 0:
            continue
        bi = em // 5
        if bi >= 78:
            continue
        sym_rows.setdefault(sym, []).append(
            (
                di,
                bi,
                float(parts[oi_col]),
                float(parts[hi_col]),
                float(parts[li_col]),
                float(parts[ci_col]),
                float(parts[vi_col]),
            )
        )
    rc = proc.wait()
    if rc != 0:
        raise RuntimeError(f"gzip -dc failed on {tsv_path} with exit code {rc}")

    symbols = tuple(sorted(sym_rows.keys()))
    s_len, d_len, b_len = len(symbols), len(dates), 78
    open_arr = np.full((s_len, d_len, b_len), np.nan, dtype=np.float64)
    high_arr = np.full((s_len, d_len, b_len), np.nan, dtype=np.float64)
    low_arr = np.full((s_len, d_len, b_len), np.nan, dtype=np.float64)
    close_arr = np.full((s_len, d_len, b_len), np.nan, dtype=np.float64)
    vol_arr = np.zeros((s_len, d_len, b_len), dtype=np.float64)

    for si, sym in enumerate(symbols):
        for di, bi, o, h, lo, c, v in sym_rows[sym]:
            open_arr[si, di, bi] = o
            high_arr[si, di, bi] = h
            low_arr[si, di, bi] = lo
            close_arr[si, di, bi] = c
            vol_arr[si, di, bi] = v

    late_listing, missing_open_pairs = _summarize_missing_and_late(
        open_arr,
        symbols,
        dates,
        meta_masked_bars=meta_masked_bars,
        meta_masked_sessions=len(meta_masked_sessions),
    )
    missing_nominal = max(0, EXACT62_NOMINAL_COUNT - len(symbols))
    provenance = PanelProvenance(
        source_name="alpaca_sip_5m_rth_exact62_20160104_20231229",
        bar_resolution="5m",
        feed="SIP",
        unavailable_data=UnavailableDataReport(
            dataset_id="exact62_5m_sip_2016_2023",
            nominal_symbol_count=EXACT62_NOMINAL_COUNT,
            present_symbol_count=len(symbols),
            missing_symbols_count=missing_nominal,
            late_listing_symbols=late_listing,
            meta_pre_cutoff_masked_bars=meta_masked_bars,
            meta_pre_cutoff_masked_sessions=len(meta_masked_sessions),
            missing_open_session_pairs=missing_open_pairs,
            window_start=dates[0],
            window_end=dates[-1],
            notes=(
                "Archive filename denotes 62 nominal tickers; 59 unique symbols exist (43 equities + 16 ETFs).",
                "5m bars cannot resolve sub-5m intrabar stop/fill sequencing or live NBBO quotes/depth.",
                "SNDK spinoff history does not begin until 2025-02-13 (absent in 2016-2023).",
            ),
        ),
        survivorship_disclosure=SurvivorshipDisclosure(
            is_survivorship_free=False,
            delisted_symbol_count=0,
            verified_delisted_404_probes=VERIFIED_DELISTED_404_PROBES,
            universe_selection_basis="retrospective-bayn-and-tech-ai-growth-exact62-list",
            limitations=(
                "Zero delisted/bankrupt/acquired names included; results carry positive survivorship bias.",
                "Static equity selection over-weights post-2020 tech/semiconductor winners.",
                "META < 2022-06-09 is unconditionally masked to exclude pre-rebrand FB ticker contamination.",
            ),
        ),
    )
    return BarPanel(
        open=open_arr,
        high=high_arr,
        low=low_arr,
        close=close_arr,
        volume=vol_arr,
        symbols=symbols,
        dates=dates,
        close_bar_index=close_bar_idx,
        bar_minutes=5,
        provenance=provenance,
    )


def load_bayn21_5m_panel(
    bundle_dir: Path = DEFAULT_COMPOUND_VAULT,
    *,
    verify_manifest: bool = True,
    max_date: str = "2026-11-25",
) -> BarPanel:
    """Aggregate headerless Consolidated SIP 1m ``bayn21`` (2024-2026) into 5m RTH bars."""
    if verify_manifest:
        _verify_compound_manifest(bundle_dir)
    cal_close = _parse_calendar_close_minutes(bundle_dir / CAL_2024_2026_REL_PATH, max_date=max_date)
    dates = tuple(sorted(cal_close.keys()))
    d_idx = {d: i for i, d in enumerate(dates)}
    offsets = _build_date_utc_offsets(dates)
    close_bar_idx = np.array([min(77, max(0, (cal_close[d] // 5) - 1)) for d in dates], dtype=np.int64)

    symbols = tuple(sorted(BAYN_EQUITIES | {"SPY", "QQQ", "IWM", "SMH"}))
    s_idx = {s: i for i, s in enumerate(symbols)}
    s_len, d_len, b_len = len(symbols), len(dates), 78
    open_arr = np.full((s_len, d_len, b_len), np.nan, dtype=np.float64)
    high_arr = np.full((s_len, d_len, b_len), np.nan, dtype=np.float64)
    low_arr = np.full((s_len, d_len, b_len), np.nan, dtype=np.float64)
    close_arr = np.full((s_len, d_len, b_len), np.nan, dtype=np.float64)
    vol_arr = np.zeros((s_len, d_len, b_len), dtype=np.float64)

    tsv_path = bundle_dir / BAYN21_REL_PATH
    proc = subprocess.Popen(["gzip", "-dc", str(tsv_path)], stdout=subprocess.PIPE, text=True, bufsize=1 << 20)
    assert proc.stdout is not None
    # Headerless TSV: symbol, t, o, h, l, c, v, vw
    for line in proc.stdout:
        parts = line.split("\t")
        if len(parts) < 7:
            continue
        si = s_idx.get(parts[0])
        if si is None:
            continue
        ts = parts[1]
        d = ts[:10]
        di = d_idx.get(d)
        if di is None:
            continue
        em = int(ts[11:13]) * 60 + int(ts[14:16]) + offsets[d] - 570
        if em < 0 or em >= cal_close[d]:
            continue
        bi = em // 5
        if bi >= b_len:
            continue
        o, h, lo, c, v = float(parts[2]), float(parts[3]), float(parts[4]), float(parts[5]), float(parts[6])
        if math.isnan(open_arr[si, di, bi]):
            open_arr[si, di, bi] = o
            high_arr[si, di, bi] = h
            low_arr[si, di, bi] = lo
        else:
            if h > high_arr[si, di, bi]:
                high_arr[si, di, bi] = h
            if lo < low_arr[si, di, bi]:
                low_arr[si, di, bi] = lo
        close_arr[si, di, bi] = c
        vol_arr[si, di, bi] += v
    rc = proc.wait()
    if rc != 0:
        raise RuntimeError(f"gzip -dc failed on {tsv_path} with exit code {rc}")

    late_listing, missing_open_pairs = _summarize_missing_and_late(
        open_arr,
        symbols,
        dates,
        meta_masked_bars=0,
        meta_masked_sessions=0,
    )
    provenance = PanelProvenance(
        source_name="alpaca_sip_1m_rth_bayn21_20240102_20261125",
        bar_resolution="5m_agg_from_1m",
        feed="SIP",
        unavailable_data=UnavailableDataReport(
            dataset_id="bayn21_5m_sip_2024_2026",
            nominal_symbol_count=len(symbols),
            present_symbol_count=len(symbols),
            missing_symbols_count=0,
            late_listing_symbols=late_listing,
            meta_pre_cutoff_masked_bars=0,
            meta_pre_cutoff_masked_sessions=0,
            missing_open_session_pairs=missing_open_pairs,
            window_start=dates[0],
            window_end=dates[-1],
            notes=(
                "Aggregated from headerless 1m SIP RTH bars; SNDK begins 2025-02-13.",
                "No historical SIP NBBO quote depth exists for 2024-01..2026-08 in this vault.",
            ),
        ),
        survivorship_disclosure=SurvivorshipDisclosure(
            is_survivorship_free=False,
            delisted_symbol_count=0,
            verified_delisted_404_probes=VERIFIED_DELISTED_404_PROBES,
            universe_selection_basis="bayn21-active-equity-and-etf-universe",
            limitations=("Fixed active 21-name list without delisted equities.",),
        ),
    )
    return BarPanel(
        open=open_arr,
        high=high_arr,
        low=low_arr,
        close=close_arr,
        volume=vol_arr,
        symbols=symbols,
        dates=dates,
        close_bar_index=close_bar_idx,
        bar_minutes=5,
        provenance=provenance,
    )


def _fetch_yahoo_chart_json(sym: str, interval: str, range_str: str, out_path: Path) -> bool:
    url = f"https://query1.finance.yahoo.com/v8/finance/chart/{sym}?range={range_str}&interval={interval}"
    req = urllib.request.Request(url, headers={"User-Agent": "Mozilla/5.0"})
    for attempt in range(3):
        try:
            with urllib.request.urlopen(req, timeout=10) as resp:
                raw = resp.read()
                payload = json.loads(raw)
                res = payload.get("chart", {}).get("result")
                if not res or not res[0].get("timestamp"):
                    return False
                out_path.parent.mkdir(parents=True, exist_ok=True)
                out_path.write_bytes(raw)
                return True
        except Exception:
            time.sleep(0.5 * (attempt + 1))
    return False


def load_yahoo_wide_panel(
    cache_dir: Path = DEFAULT_YAHOO_CACHE_DIR,
    *,
    symbols: Sequence[str] = WIDE_UNIVERSE_SYMBOLS,
    interval: Literal["5m", "1h"] = "5m",
    range_str: str = "60d",
    max_date: str = DEV_CUTOFF_DATE,
    allow_network: bool = False,
) -> BarPanel:
    """Load cached free Yahoo Finance v8 chart JSONs into a dense RTH ``BarPanel``.

    Strictly enforces ``date <= max_date`` (default ``2026-12-24`` development cutoff).
    Never performs network calls unless ``allow_network=True``.
    """
    step_min = 5 if interval == "5m" else 60
    n_bars = 78 if interval == "5m" else 7

    available: list[tuple[str, Path]] = []
    missing_syms: list[str] = []
    for sym in sorted(set(symbols)):
        fp = cache_dir / f"{sym}_{interval}_{range_str}.json"
        if not fp.exists() and allow_network:
            _fetch_yahoo_chart_json(sym, interval, range_str, fp)
        if fp.exists() and fp.stat().st_size > 100:
            available.append((sym, fp))
        else:
            missing_syms.append(sym)

    if not available:
        raise FileNotFoundError(f"No cached Yahoo {interval}/{range_str} files found in {cache_dir}")

    spy_path = next((fp for s, fp in available if s == "SPY"), available[0][1])
    spy_res = json.loads(spy_path.read_text(encoding="utf-8"))["chart"]["result"][0]
    date_set: set[str] = set()
    for ts in spy_res.get("timestamp", []):
        dt = datetime.fromtimestamp(int(ts), tz=UTC).astimezone(ET_ZONE)
        d = dt.strftime("%Y-%m-%d")
        if d <= max_date:
            date_set.add(d)
    dates = tuple(sorted(date_set))
    d_idx = {d: i for i, d in enumerate(dates)}

    present_syms = tuple(s for s, _ in available)
    s_len, d_len = len(present_syms), len(dates)
    open_arr = np.full((s_len, d_len, n_bars), np.nan, dtype=np.float64)
    high_arr = np.full((s_len, d_len, n_bars), np.nan, dtype=np.float64)
    low_arr = np.full((s_len, d_len, n_bars), np.nan, dtype=np.float64)
    close_arr = np.full((s_len, d_len, n_bars), np.nan, dtype=np.float64)
    vol_arr = np.zeros((s_len, d_len, n_bars), dtype=np.float64)

    for si, (_sym, fp) in enumerate(available):
        res = json.loads(fp.read_text(encoding="utf-8"))["chart"]["result"][0]
        ts_list = res.get("timestamp", [])
        quote = res["indicators"]["quote"][0]
        opens = quote["open"]
        highs = quote["high"]
        lows = quote["low"]
        closes = quote["close"]
        vols = quote["volume"]
        for k, ts in enumerate(ts_list):
            dt = datetime.fromtimestamp(int(ts), tz=UTC).astimezone(ET_ZONE)
            d = dt.strftime("%Y-%m-%d")
            di = d_idx.get(d)
            if di is None:
                continue
            em = dt.hour * 60 + dt.minute - 570
            if em < 0 or em >= 390:
                continue
            bi = em // step_min
            if bi >= n_bars:
                continue
            o, h, lo, c, v = opens[k], highs[k], lows[k], closes[k], vols[k]
            if o is None or c is None:
                continue
            open_arr[si, di, bi] = float(o)
            high_arr[si, di, bi] = float(h) if h is not None else float(o)
            low_arr[si, di, bi] = float(lo) if lo is not None else float(o)
            close_arr[si, di, bi] = float(c)
            vol_arr[si, di, bi] = float(v) if v is not None else 0.0

    # Derive per-session close bar index from SPY (handles early closes such as Nov 27 & Dec 24).
    spy_si = present_syms.index("SPY") if "SPY" in present_syms else 0
    close_bar_idx = np.full(d_len, n_bars - 1, dtype=np.int64)
    for di in range(d_len):
        valid_b = np.where(np.isfinite(open_arr[spy_si, di]))[0]
        if len(valid_b) > 0:
            close_bar_idx[di] = int(valid_b[-1])

    late_listing, missing_open_pairs = _summarize_missing_and_late(
        open_arr,
        present_syms,
        dates,
        meta_masked_bars=0,
        meta_masked_sessions=0,
    )
    provenance = PanelProvenance(
        source_name=f"yahoo_v8_chart_wide_{interval}_{range_str}",
        bar_resolution=interval,
        feed="YAHOO_FREE_CONSOLIDATED_PROXY",
        unavailable_data=UnavailableDataReport(
            dataset_id=f"yahoo_wide_{interval}_{range_str}",
            nominal_symbol_count=len(set(symbols)),
            present_symbol_count=len(present_syms),
            missing_symbols_count=len(missing_syms),
            late_listing_symbols=late_listing,
            meta_pre_cutoff_masked_bars=0,
            meta_pre_cutoff_masked_sessions=0,
            missing_open_session_pairs=missing_open_pairs,
            window_start=dates[0],
            window_end=dates[-1],
            notes=(
                "Free Yahoo v8 chart API caps 5m bars to ~60 trading days and 1h bars to ~2 years.",
                "Truncated strictly at <= 2026-12-24 development cutoff; no NBBO quotes or depth available.",
                f"Missing symbols at load time: {len(missing_syms)}.",
            ),
        ),
        survivorship_disclosure=SurvivorshipDisclosure(
            is_survivorship_free=False,
            delisted_symbol_count=0,
            verified_delisted_404_probes=VERIFIED_DELISTED_404_PROBES,
            universe_selection_basis="multi-sector-liquid-us-equities-active-2026-12",
            limitations=(
                "Yahoo v8 returns HTTP 404 for verified delisted symbols (TWTR, ATVI, SIVB, PXD).",
                "Zero bankrupt/acquired/delisted equities exist in this panel (positive survivorship bias).",
            ),
        ),
    )
    return BarPanel(
        open=open_arr,
        high=high_arr,
        low=low_arr,
        close=close_arr,
        volume=vol_arr,
        symbols=present_syms,
        dates=dates,
        close_bar_index=close_bar_idx,
        bar_minutes=step_min,
        provenance=provenance,
    )


def cross_validate_panels(
    panel_a: BarPanel,
    panel_b: BarPanel,
    *,
    start_date: str | None = None,
    end_date: str | None = None,
) -> dict[str, Any]:
    """Compare overlapping ``(symbol, date, bar)`` open/close prices across two panels in bps."""
    if panel_a.bar_minutes != panel_b.bar_minutes:
        raise ValueError(f"bar_minutes mismatch: {panel_a.bar_minutes} != {panel_b.bar_minutes}")
    common_syms = sorted(set(panel_a.symbols) & set(panel_b.symbols))
    common_dates = sorted(
        d
        for d in (set(panel_a.dates) & set(panel_b.dates))
        if (start_date is None or d >= start_date) and (end_date is None or d <= end_date)
    )
    if not common_syms or not common_dates:
        return {"overlapSymbols": len(common_syms), "overlapDates": len(common_dates), "nPairs": 0}

    sa = {s: i for i, s in enumerate(panel_a.symbols)}
    sb = {s: i for i, s in enumerate(panel_b.symbols)}
    da = {d: i for i, d in enumerate(panel_a.dates)}
    db = {d: i for i, d in enumerate(panel_b.dates)}
    b_len = min(panel_a.open.shape[2], panel_b.open.shape[2])

    idx_sa = [sa[s] for s in common_syms]
    idx_sb = [sb[s] for s in common_syms]
    idx_da = [da[d] for d in common_dates]
    idx_db = [db[d] for d in common_dates]

    oa = panel_a.open[np.ix_(idx_sa, idx_da, range(b_len))]
    ob = panel_b.open[np.ix_(idx_sb, idx_db, range(b_len))]
    ca = panel_a.close[np.ix_(idx_sa, idx_da, range(b_len))]
    cb = panel_b.close[np.ix_(idx_sb, idx_db, range(b_len))]

    ok_o = np.isfinite(oa) & np.isfinite(ob) & (ob > 0.0)
    ok_c = np.isfinite(ca) & np.isfinite(cb) & (cb > 0.0)
    diff_o = np.abs(oa[ok_o] - ob[ok_o]) / ob[ok_o] * BPS_SCALE
    diff_c = np.abs(ca[ok_c] - cb[ok_c]) / cb[ok_c] * BPS_SCALE

    def _pcts(arr: np.ndarray) -> dict[str, float | None]:
        if len(arr) == 0:
            return {"p50": None, "p90": None, "p95": None}
        return {
            "p50": round(float(np.median(arr)), 4),
            "p90": round(float(np.percentile(arr, 90)), 4),
            "p95": round(float(np.percentile(arr, 95)), 4),
        }

    return {
        "panelA": panel_a.provenance.source_name,
        "panelB": panel_b.provenance.source_name,
        "overlapSymbols": len(common_syms),
        "overlapDates": len(common_dates),
        "dateRange": [common_dates[0], common_dates[-1]],
        "nOpenPairs": len(diff_o),
        "nClosePairs": len(diff_c),
        "openAbsDiffBps": _pcts(diff_o),
        "closeAbsDiffBps": _pcts(diff_c),
    }


def _symbol_cluster(sym: str) -> str:
    return SECTOR_ETF_BY_SYMBOL.get(sym, "OTHER")


def size_v7_basket(
    candidates: Sequence[CandidateScore],
    cfg: SelectionConfig,
    risk: V7RiskEnvelope,
) -> tuple[list[SizedLeg], float, float, float, float]:
    """Select and size a basket strictly inside ``V7RiskEnvelope``."""
    ranked = sorted(candidates, key=lambda c: (-abs(c.score), c.symbol))
    picked: list[CandidateScore] = []
    cluster_side_counts: Counter[tuple[str, int]] = Counter()

    def _try_add(cand: CandidateScore, target_limit: int) -> None:
        if len(picked) >= target_limit:
            return
        key = (cand.cluster, cand.side)
        if cluster_side_counts[key] >= risk.max_same_direction_per_cluster:
            return
        cluster_side_counts[key] += 1
        picked.append(cand)

    cap_slots = min(cfg.max_slots, risk.max_concurrent_positions)
    if cfg.side_mode == "LS_NEUTRAL":
        half = max(1, cap_slots // 2)
        longs = [c for c in ranked if c.side > 0]
        shorts = [c for c in ranked if c.side < 0]
        if not longs or not shorts:
            return [], 0.0, 0.0, 0.0, 0.0
        for c in longs:
            if sum(1 for p in picked if p.side > 0) >= half:
                break
            _try_add(c, half)
        target_total = min(cap_slots, len(picked) + half)
        for c in shorts:
            if sum(1 for p in picked if p.side < 0) >= half:
                break
            _try_add(c, target_total)
        if not any(p.side > 0 for p in picked) or not any(p.side < 0 for p in picked):
            return [], 0.0, 0.0, 0.0, 0.0
    else:
        for c in ranked:
            if cfg.side_mode == "LONG" and c.side < 0:
                continue
            if cfg.side_mode == "SHORT" and c.side > 0:
                continue
            _try_add(c, cap_slots)

    if not picked:
        return [], 0.0, 0.0, 0.0, 0.0

    stops: list[float | None] = []
    risk_denoms: list[float] = []
    weights: list[float] = []
    for c in picked:
        stp = max(100.0, min(350.0, cfg.stop_atr_mult * c.atr_bps)) if cfg.stop_atr_mult is not None else None
        denom = stp if stp is not None else max(100.0, c.atr_bps)
        stops.append(stp)
        risk_denoms.append(denom)
        w = min(risk.max_position_weight, risk.risk_budget_bps / denom)
        w_vol = (risk.max_prior_bar_vol_participation * c.prior_bar_dv) / risk.equity_usd if c.prior_bar_dv > 0 else 0.0
        weights.append(max(0.0, min(w, w_vol)))

    # Enforce all V7_2.5X_CAPPED constraints jointly via proportional scaling.
    gross = sum(weights)
    if gross > risk.max_gross_weight and gross > 0.0:
        scale = risk.max_gross_weight / gross
        weights = [w * scale for w in weights]

    net = abs(sum(w * c.side for w, c in zip(weights, picked, strict=True)))
    if net > risk.max_net_weight and net > 0.0:
        scale = risk.max_net_weight / net
        weights = [w * scale for w in weights]

    agg_risk = sum(w * denom for w, denom in zip(weights, risk_denoms, strict=True))
    if agg_risk > risk.max_aggregate_open_risk_bps and agg_risk > 0.0:
        scale = risk.max_aggregate_open_risk_bps / agg_risk
        weights = [w * scale for w in weights]

    bp_used = sum(
        w * (risk.short_collateral_ratio if c.side < 0 else 1.0) for w, c in zip(weights, picked, strict=True)
    )
    if bp_used > risk.dtbp_multiplier and bp_used > 0.0:
        scale = risk.dtbp_multiplier / bp_used
        weights = [w * scale for w in weights]

    sized = [
        SizedLeg(candidate=c, weight=w, notional_usd=risk.equity_usd * w, stop_bps=stp)
        for c, w, stp in zip(picked, weights, stops, strict=True)
        if w > 0.0
    ]
    final_gross = sum(leg.weight for leg in sized)
    final_net = abs(sum(leg.weight * leg.candidate.side for leg in sized))
    final_risk = sum(
        leg.weight * (leg.stop_bps if leg.stop_bps is not None else max(100.0, leg.candidate.atr_bps)) for leg in sized
    )
    final_bp = sum(leg.weight * (risk.short_collateral_ratio if leg.candidate.side < 0 else 1.0) for leg in sized)
    return sized, final_gross, final_net, final_risk, final_bp


def evaluate_point_in_time_day(
    panel: BarPanel,
    day_idx: int,
    cohort_indices: Sequence[int],
    cfg: SelectionConfig,
    risk: V7RiskEnvelope,
    *,
    static_cohort_mask: frozenset[int] | None = None,
) -> DaySelectionResult:
    """Strictly causal point-in-time eligibility, scoring, and V7 basket sizing.

    Reads ONLY ``panel[:, :day_idx, :]`` (prior sessions) and
    ``panel[:, day_idx, :decision_bar_idx + 1]`` (bars closed by decision clock).
    Never reads any bar ``> decision_bar_idx`` or any session ``> day_idx``.
    """
    b_dec = cfg.decision_bar_idx
    if day_idx < 0 or day_idx >= len(panel.dates):
        raise IndexError(f"day_idx {day_idx} out of range for panel length {len(panel.dates)}")
    if b_dec < 0 or b_dec >= panel.open.shape[2]:
        raise IndexError(f"decision_bar_idx {b_dec} out of range for bar count {panel.open.shape[2]}")

    session_date = panel.dates[day_idx]
    audit = EligibilityAudit()
    if day_idx < cfg.lookback_sessions:
        audit.insufficient_history = len(cohort_indices)
        return DaySelectionResult(session_date, audit, (), (), (), 0.0, 0.0, 0.0, 0.0)

    # Structural causal slices: future bars & sessions are completely unreachable below.
    hist_o = panel.open[:, day_idx - cfg.lookback_sessions : day_idx, :]
    hist_h = panel.high[:, day_idx - cfg.lookback_sessions : day_idx, :]
    hist_l = panel.low[:, day_idx - cfg.lookback_sessions : day_idx, :]
    hist_c = panel.close[:, day_idx - cfg.lookback_sessions : day_idx, :]
    hist_v = panel.volume[:, day_idx - cfg.lookback_sessions : day_idx, :]

    cur_o = panel.open[:, day_idx, : b_dec + 1]
    cur_h = panel.high[:, day_idx, : b_dec + 1]
    cur_l = panel.low[:, day_idx, : b_dec + 1]
    cur_c = panel.close[:, day_idx, : b_dec + 1]
    cur_v = panel.volume[:, day_idx, : b_dec + 1]

    s2i = {s: i for i, s in enumerate(panel.symbols)}
    spy_si = s2i.get("SPY")

    def _prev_close(si: int) -> float:
        row = hist_c[si, -1, :]
        idx = np.where(np.isfinite(row))[0]
        return float(row[idx[-1]]) if len(idx) > 0 else float("nan")

    def _open_ret(si: int) -> float | None:
        if spy_si is None and si not in s2i.values():
            return None
        o0 = cur_o[si, 0]
        cb = cur_c[si, b_dec]
        if not (np.isfinite(o0) and o0 > 0.0 and np.isfinite(cb)):
            return None
        return float((cb - o0) / o0)

    spy_r = _open_ret(spy_si) if spy_si is not None else None
    if spy_r is None:
        audit.missing_open = len(cohort_indices)
        return DaySelectionResult(session_date, audit, (), (), (), 0.0, 0.0, 0.0, 0.0)

    spy_prev_c = _prev_close(spy_si) if spy_si is not None else float("nan")
    spy_gap = (
        float((cur_o[spy_si, 0] - spy_prev_c) / spy_prev_c)
        if (spy_si is not None and np.isfinite(spy_prev_c) and spy_prev_c > 0.0 and np.isfinite(cur_o[spy_si, 0]))
        else 0.0
    )

    eligible_syms: list[str] = []
    candidates: list[CandidateScore] = []

    for si in cohort_indices:
        sym = panel.symbols[si]
        if sym == "META" and session_date < META_TICKER_CUTOFF_DATE:
            audit.meta_masked += 1
            continue
        if cfg.static_survivors_only and static_cohort_mask is not None and si not in static_cohort_mask:
            audit.static_cohort_excluded += 1
            continue
        o0 = cur_o[si, 0]
        if not (np.isfinite(o0) and o0 > 0.0):
            audit.missing_open += 1
            continue
        cb = cur_c[si, b_dec]
        vb = cur_v[si, b_dec]
        if not (np.isfinite(cb) and cb > 0.0 and np.isfinite(vb) and vb > 0.0):
            audit.missing_decision_bar += 1
            continue

        hist_valid_o = np.isfinite(hist_o[si, :, 0]) & (hist_o[si, :, 0] > 0.0)
        if int(np.sum(hist_valid_o)) < cfg.min_history_sessions:
            audit.insufficient_history += 1
            continue

        hist_dv = np.nansum(hist_c[si] * hist_v[si], axis=1)
        adv_usd = float(np.median(hist_dv[hist_valid_o]))
        if not math.isfinite(adv_usd) or adv_usd < cfg.min_adv_usd:
            audit.low_adv += 1
            continue

        with np.errstate(all="ignore"):
            day_hi = np.nanmax(hist_h[si], axis=1)
            day_lo = np.nanmin(hist_l[si], axis=1)
            day_tr = (day_hi - day_lo) / np.where(hist_o[si, :, 0] > 0.0, hist_o[si, :, 0], np.nan)
        valid_tr = day_tr[np.isfinite(day_tr)]
        if len(valid_tr) == 0:
            audit.low_atr += 1
            continue
        atr_bps = float(np.median(valid_tr)) * BPS_SCALE
        if not math.isfinite(atr_bps) or atr_bps < cfg.min_atr_bps:
            audit.low_atr += 1
            continue

        audit.eligible += 1
        eligible_syms.append(sym)

        v_now = float(np.nansum(cur_v[si, : b_dec + 1]))
        v_hist_win = np.nansum(hist_v[si, :, : b_dec + 1], axis=1)
        v_med = float(np.median(v_hist_win[hist_valid_o]))
        rvol = (v_now / v_med) if v_med > 0.0 else 0.0
        if rvol < cfg.min_rvol:
            continue

        if cfg.use_bar_efficiency and b_dec >= 1:
            if np.any(~np.isfinite(cur_c[si])) or np.any(~np.isfinite(cur_o[si])):
                continue
            denom = float(np.sum(np.abs(cur_c[si] - cur_o[si])))
            efficiency = (abs(float(cb - o0)) / denom) if denom > 1e-9 else 0.0
        else:
            efficiency = 1.0
        if efficiency < cfg.min_efficiency:
            continue

        with np.errstate(all="ignore"):
            hi_w = float(np.nanmax(cur_h[si]))
            lo_w = float(np.nanmin(cur_l[si]))
        clv = (
            (2.0 * float(cb) - hi_w - lo_w) / (hi_w - lo_w)
            if (math.isfinite(hi_w) and math.isfinite(lo_w) and hi_w > lo_w)
            else 0.0
        )
        if abs(clv) < cfg.min_abs_clv:
            continue

        r_open = float((cb - o0) / o0)
        cluster = _symbol_cluster(sym)
        bench_si = s2i.get(cluster)
        bench_r = _open_ret(bench_si) if bench_si is not None else None
        if bench_r is None:
            bench_r = spy_r
        r_idio = r_open - bench_r
        if r_idio * r_open <= 0.0 or r_idio * clv <= 0.0:
            continue
        if abs(r_idio) * BPS_SCALE < cfg.min_idio_move_bps:
            continue

        prev_c = _prev_close(si)
        sym_gap = float((o0 - prev_c) / prev_c) if (math.isfinite(prev_c) and prev_c > 0.0) else 0.0
        g_idio = sym_gap - spy_gap
        if cfg.require_gap_confirm and (g_idio * r_idio <= 0.0 or abs(g_idio) * BPS_SCALE < cfg.min_gap_idio_bps):
            continue

        score = r_idio * efficiency * abs(clv) * math.sqrt(min(rvol, 10.0))
        candidates.append(
            CandidateScore(
                symbol_idx=si,
                symbol=sym,
                cluster=cluster,
                side=1 if score > 0.0 else -1,
                score=float(score),
                r_idio_bps=float(r_idio * BPS_SCALE),
                r_open_bps=float(r_open * BPS_SCALE),
                g_idio_bps=float(g_idio * BPS_SCALE),
                rvol=float(rvol),
                efficiency=float(efficiency),
                clv=float(clv),
                atr_bps=float(atr_bps),
                adv_usd=float(adv_usd),
                prior_bar_dv=float(cb * vb),
            )
        )

    sized, gross_w, net_w, open_risk, bp_used = size_v7_basket(candidates, cfg, risk)
    return DaySelectionResult(
        session_date=session_date,
        audit=audit,
        eligible_symbols=tuple(eligible_syms),
        candidates=tuple(sorted(candidates, key=lambda c: (-abs(c.score), c.symbol))),
        selected_legs=tuple(sized),
        gross_weight=gross_w,
        net_weight=net_w,
        aggregate_open_risk_bps=open_risk,
        bp_used_ratio=bp_used,
    )


def simulate_leg_bar_by_bar(
    panel: BarPanel,
    day_idx: int,
    leg: SizedLeg,
    *,
    entry_bar: int,
    cost_bps_per_side: float,
    use_empirical_spread: bool = False,
) -> LegFill | None:
    """Simulate one leg strictly bar-by-bar with zero phantom PnL clipping."""
    si = leg.candidate.symbol_idx
    side = leg.candidate.side
    exit_bar = int(panel.close_bar_index[day_idx])
    if entry_bar >= exit_bar or entry_bar >= panel.open.shape[2]:
        return None
    en_px = float(panel.open[si, day_idx, entry_bar])
    if not (math.isfinite(en_px) and en_px > 0.0) or leg.notional_usd <= 0.0:
        return None
    shares = int(leg.notional_usd // en_px)
    if shares <= 0:
        return None

    stop_px = en_px * (1.0 - side * leg.stop_bps / BPS_SCALE) if leg.stop_bps is not None else None
    ex_px = float("nan")
    ex_bar = exit_bar
    ex_reason: Literal["OPEN_TIME_EXIT", "STOP", "STOP_GAP"] = "OPEN_TIME_EXIT"

    if stop_px is not None:
        for b in range(entry_bar, exit_bar):
            bo = float(panel.open[si, day_idx, b])
            bh = float(panel.high[si, day_idx, b])
            bl = float(panel.low[si, day_idx, b])
            if not (math.isfinite(bo) and math.isfinite(bh) and math.isfinite(bl)):
                continue
            if (side == 1 and bo <= stop_px) or (side == -1 and bo >= stop_px):
                ex_px = bo
                ex_bar = b
                ex_reason = "STOP_GAP"
                break
            if (side == 1 and bl <= stop_px) or (side == -1 and bh >= stop_px):
                ex_px = stop_px
                ex_bar = b
                ex_reason = "STOP"
                break

    if not math.isfinite(ex_px):
        cand_ex = float(panel.open[si, day_idx, exit_bar])
        if not math.isfinite(cand_ex) and exit_bar > 0:
            cand_ex = float(panel.close[si, day_idx, exit_bar - 1])
        ex_px = cand_ex
    if not (math.isfinite(ex_px) and ex_px > 0.0):
        return None

    en_notional = shares * en_px
    ex_notional = shares * ex_px
    gross_pnl = side * (ex_notional - en_notional)
    reg_fee = calculate_effective_regulatory_fees(shares, en_notional, ex_notional, side, panel.dates[day_idx])
    per_side_bps = (
        estimate_empirical_spread_bps_per_side(leg.candidate.adv_usd, leg.candidate.atr_bps)
        if use_empirical_spread
        else cost_bps_per_side
    )
    slippage = (en_notional + ex_notional) * (per_side_bps / BPS_SCALE)
    net_pnl = gross_pnl - reg_fee - slippage
    return LegFill(
        symbol=leg.candidate.symbol,
        cluster=leg.candidate.cluster,
        side=side,
        shares=shares,
        entry_bar=entry_bar,
        exit_bar=ex_bar,
        entry_price=en_px,
        exit_price=ex_px,
        entry_notional=en_notional,
        exit_notional=ex_notional,
        exit_reason=ex_reason,
        gross_pnl_usd=float(gross_pnl),
        reg_fee_usd=float(reg_fee),
        slippage_usd=float(slippage),
        net_pnl_usd=float(net_pnl),
    )


def verify_future_bar_invariance(
    panel: BarPanel,
    day_idx: int,
    cohort_indices: Sequence[int],
    cfg: SelectionConfig,
    risk: V7RiskEnvelope,
) -> bool:
    """Assert bit-for-bit identical selection after mutating all bars > decision_bar and future days."""
    baseline = evaluate_point_in_time_day(panel, day_idx, cohort_indices, cfg, risk)

    po = panel.open.copy()
    ph = panel.high.copy()
    pl = panel.low.copy()
    pc = panel.close.copy()
    pv = panel.volume.copy()

    b_cut = cfg.decision_bar_idx + 1
    po[:, day_idx, b_cut:] = po[:, day_idx, b_cut:] * 3.7 + 11.0
    ph[:, day_idx, b_cut:] = ph[:, day_idx, b_cut:] * 4.2 + 23.0
    pl[:, day_idx, b_cut:] = pl[:, day_idx, b_cut:] * 0.19 + 0.5
    pc[:, day_idx, b_cut:] = pc[:, day_idx, b_cut:] * 2.9 + 7.0
    pv[:, day_idx, b_cut:] = pv[:, day_idx, b_cut:] * 19.0 + 100_000.0
    if day_idx + 1 < po.shape[1]:
        po[:, day_idx + 1 :, :] = 9999.0
        ph[:, day_idx + 1 :, :] = 12000.0
        pl[:, day_idx + 1 :, :] = 1.0
        pc[:, day_idx + 1 :, :] = 5000.0
        pv[:, day_idx + 1 :, :] = 1e9

    perturbed = BarPanel(
        open=po,
        high=ph,
        low=pl,
        close=pc,
        volume=pv,
        symbols=panel.symbols,
        dates=panel.dates,
        close_bar_index=panel.close_bar_index,
        bar_minutes=panel.bar_minutes,
        provenance=panel.provenance,
    )
    after = evaluate_point_in_time_day(perturbed, day_idx, cohort_indices, cfg, risk)
    return (
        baseline.eligible_symbols == after.eligible_symbols
        and baseline.candidates == after.candidates
        and baseline.selected_legs == after.selected_legs
        and baseline.gross_weight == after.gross_weight
        and baseline.net_weight == after.net_weight
        and baseline.aggregate_open_risk_bps == after.aggregate_open_risk_bps
        and baseline.bp_used_ratio == after.bp_used_ratio
    )


def _compute_series_stats(daily_pnl: Sequence[float]) -> dict[str, Any]:
    arr = np.asarray(daily_pnl, dtype=np.float64)
    n = len(arr)
    if n == 0:
        return {"days": 0, "meanDailyUsd": 0.0, "totalUsd": 0.0, "sharpe": 0.0, "maxDrawdownUsd": 0.0}
    mean_d = float(np.mean(arr))
    std_d = float(np.std(arr, ddof=1)) if n > 1 else 0.0
    sr = (mean_d / std_d * math.sqrt(252.0)) if std_d > 1e-12 else 0.0
    cum = np.cumsum(arr)
    peaks = np.maximum.accumulate(cum)
    max_dd = float(np.max(peaks - cum)) if n > 0 else 0.0
    active = arr[arr != 0.0]
    win_rate = float(np.mean(active > 0.0)) if len(active) > 0 else 0.0
    return {
        "days": n,
        "activeDays": len(active),
        "meanDailyUsd": round(mean_d, 2),
        "totalUsd": round(float(np.sum(arr)), 2),
        "sharpe": round(sr, 3),
        "maxDrawdownUsd": round(max_dd, 2),
        "minDayUsd": round(float(np.min(arr)), 2),
        "maxDayUsd": round(float(np.max(arr)), 2),
        "winRateActive": round(win_rate, 4),
    }


def _compute_concentration_and_loso(sym_pnl: Mapping[str, float], total_days: int) -> dict[str, Any]:
    if not sym_pnl or total_days <= 0:
        return {"symbolsTraded": 0, "top1ShareAbs": 0.0, "top3ShareAbs": 0.0, "hhiAbs": 0.0, "minLosoDailyUsd": 0.0}
    total_pnl = sum(sym_pnl.values())
    abs_vals = sorted((abs(v) for v in sym_pnl.values()), reverse=True)
    sum_abs = sum(abs_vals)
    top1 = (abs_vals[0] / sum_abs) if sum_abs > 0 else 0.0
    top3 = (sum(abs_vals[:3]) / sum_abs) if sum_abs > 0 else 0.0
    hhi = sum((v / sum_abs) ** 2 for v in abs_vals) if sum_abs > 0 else 0.0
    loso_means = [(total_pnl - v) / total_days for v in sym_pnl.values()]
    return {
        "symbolsTraded": len(sym_pnl),
        "top1ShareAbs": round(float(top1), 4),
        "top3ShareAbs": round(float(top3), 4),
        "hhiAbs": round(float(hhi), 4),
        "minLosoDailyUsd": round(float(min(loso_means)), 2),
    }


def _paired_sign_flip_p(diffs: Sequence[float], *, n_draws: int = 2_000, seed: int = BOOTSTRAP_SEED) -> float:
    arr = np.asarray(diffs, dtype=np.float64)
    if len(arr) == 0:
        return 1.0
    obs = abs(float(np.mean(arr)))
    if obs <= 1e-12:
        return 1.0
    rng = np.random.default_rng(seed)
    signs = rng.choice((-1.0, 1.0), size=(n_draws, len(arr)))
    perm_means = np.abs(signs @ arr) / len(arr)
    return float((1 + np.sum(perm_means >= obs)) / (n_draws + 1))


def _default_strategy_configs(decision_bar_idx: int, use_bar_efficiency: bool) -> dict[str, SelectionConfig]:
    return {
        "PIMM_BI_TOP2_VOLTGT": SelectionConfig(
            decision_bar_idx=decision_bar_idx, max_slots=2, side_mode="BOTH", use_bar_efficiency=use_bar_efficiency
        ),
        "PIMM_BI_TOP4_VOLTGT": SelectionConfig(
            decision_bar_idx=decision_bar_idx, max_slots=4, side_mode="BOTH", use_bar_efficiency=use_bar_efficiency
        ),
        "PIMM_BI_TOP4_STOP_15ATR": SelectionConfig(
            decision_bar_idx=decision_bar_idx,
            max_slots=4,
            stop_atr_mult=1.5,
            side_mode="BOTH",
            use_bar_efficiency=use_bar_efficiency,
        ),
        "PIMM_LONG_TOP2_VOLTGT": SelectionConfig(
            decision_bar_idx=decision_bar_idx, max_slots=2, side_mode="LONG", use_bar_efficiency=use_bar_efficiency
        ),
        "PIMM_GAP_CONFIRMED_BI": SelectionConfig(
            decision_bar_idx=decision_bar_idx,
            max_slots=2,
            side_mode="BOTH",
            require_gap_confirm=True,
            use_bar_efficiency=use_bar_efficiency,
        ),
        "PIMM_LS_2V2_VOLTGT": SelectionConfig(
            decision_bar_idx=decision_bar_idx,
            max_slots=4,
            side_mode="LS_NEUTRAL",
            use_bar_efficiency=use_bar_efficiency,
        ),
    }


def _evaluate_control_day(
    panel: BarPanel,
    day_idx: int,
    eligible_indices: Sequence[int],
    decision_bar_idx: int,
    entry_bar: int,
    risk: V7RiskEnvelope,
    cost_bps: float,
    mode: Literal["RANDOM_BI", "EQWT_LONG", "SHUFFLED_SCORE"],
    rng: np.random.Generator,
    template_legs: Sequence[SizedLeg],
) -> float:
    if not eligible_indices:
        return 0.0
    if mode == "EQWT_LONG":
        n = len(eligible_indices)
        raw_w = min(risk.max_position_weight, risk.max_net_weight / n, risk.max_gross_weight / n)
        legs: list[SizedLeg] = []
        for si in eligible_indices:
            cb = float(panel.close[si, day_idx, decision_bar_idx])
            vb = float(panel.volume[si, day_idx, decision_bar_idx])
            w_vol = (risk.max_prior_bar_vol_participation * cb * vb) / risk.equity_usd if (cb > 0 and vb > 0) else 0.0
            w = min(raw_w, w_vol)
            if w <= 0.0:
                continue
            cand = CandidateScore(
                si,
                panel.symbols[si],
                _symbol_cluster(panel.symbols[si]),
                1,
                1.0,
                0.0,
                0.0,
                0.0,
                1.0,
                1.0,
                0.0,
                150.0,
                1e9,
                cb * vb,
            )
            legs.append(SizedLeg(cand, w, risk.equity_usd * w, None))
        return sum(
            f.net_pnl_usd
            for leg in legs
            if (f := simulate_leg_bar_by_bar(panel, day_idx, leg, entry_bar=entry_bar, cost_bps_per_side=cost_bps))
            is not None
        )

    if mode == "SHUFFLED_SCORE":
        if not template_legs or len(eligible_indices) < len(template_legs):
            return 0.0
        picks = rng.choice(eligible_indices, size=len(template_legs), replace=False)
        total = 0.0
        for idx_i, tmpl in enumerate(template_legs):
            si = int(picks[idx_i])
            cb = float(panel.close[si, day_idx, decision_bar_idx])
            vb = float(panel.volume[si, day_idx, decision_bar_idx])
            cand = CandidateScore(
                si,
                panel.symbols[si],
                _symbol_cluster(panel.symbols[si]),
                tmpl.candidate.side,
                tmpl.candidate.score,
                0.0,
                0.0,
                0.0,
                1.0,
                1.0,
                0.0,
                tmpl.candidate.atr_bps,
                tmpl.candidate.adv_usd,
                cb * vb,
            )
            leg = SizedLeg(cand, tmpl.weight, tmpl.notional_usd, tmpl.stop_bps)
            fill = simulate_leg_bar_by_bar(panel, day_idx, leg, entry_bar=entry_bar, cost_bps_per_side=cost_bps)
            if fill is not None:
                total += fill.net_pnl_usd
        return total

    # RANDOM_BI: 2 random eligible names with random +/-1 signs sized under V7 caps.
    k = min(2, len(eligible_indices))
    picks = rng.choice(eligible_indices, size=k, replace=False)
    sides = rng.choice((-1, 1), size=k)
    cands: list[CandidateScore] = []
    for si_raw, side_raw in zip(picks, sides, strict=True):
        si = int(si_raw)
        cb = float(panel.close[si, day_idx, decision_bar_idx])
        vb = float(panel.volume[si, day_idx, decision_bar_idx])
        cands.append(
            CandidateScore(
                si,
                panel.symbols[si],
                _symbol_cluster(panel.symbols[si]),
                int(side_raw),
                1.0,
                0.0,
                0.0,
                0.0,
                1.0,
                1.0,
                0.0,
                150.0,
                1e9,
                cb * vb,
            )
        )
    sized, *_ = size_v7_basket(cands, SelectionConfig(decision_bar_idx=decision_bar_idx, max_slots=2), risk)
    return sum(
        f.net_pnl_usd
        for leg in sized
        if (f := simulate_leg_bar_by_bar(panel, day_idx, leg, entry_bar=entry_bar, cost_bps_per_side=cost_bps))
        is not None
    )


def _compute_hindsight_ceiling(
    panel: BarPanel,
    day_indices: Sequence[int],
    cohort_indices: Sequence[int],
    entry_bar: int,
    risk: V7RiskEnvelope,
    cost_bps: float,
) -> dict[str, Any]:
    s2i = {s: i for i, s in enumerate(panel.symbols)}
    spy_si = s2i.get("SPY")
    best1_usd: list[float] = []
    top4_usd: list[float] = []
    idio_ge_200 = idio_ge_300 = idio_ge_500 = 0
    for di in day_indices:
        eb = int(panel.close_bar_index[di])
        if entry_bar >= eb:
            continue
        spy_r = 0.0
        if spy_si is not None:
            so, se = float(panel.open[spy_si, di, entry_bar]), float(panel.open[spy_si, di, eb])
            if math.isfinite(so) and so > 0.0 and math.isfinite(se):
                spy_r = (se - so) / so
        abs_rets: list[float] = []
        abs_idios: list[float] = []
        for si in cohort_indices:
            en, ex = float(panel.open[si, di, entry_bar]), float(panel.open[si, di, eb])
            if not (math.isfinite(en) and en > 0.0 and math.isfinite(ex)):
                continue
            r = (ex - en) / en
            abs_rets.append(abs(r))
            abs_idios.append(abs(r - spy_r))
        if not abs_rets:
            continue
        abs_rets.sort(reverse=True)
        abs_idios.sort(reverse=True)
        best1_usd.append(max(0.0, (abs_rets[0] - 2.0 * cost_bps / BPS_SCALE) * risk.equity_usd))
        k = min(4, len(abs_rets))
        w = min(risk.max_position_weight, risk.max_gross_weight / k)
        top4_usd.append(sum(max(0.0, (r - 2.0 * cost_bps / BPS_SCALE) * risk.equity_usd * w) for r in abs_rets[:k]))
        if abs_idios[0] >= 0.02:
            idio_ge_200 += 1
        if abs_idios[0] >= 0.03:
            idio_ge_300 += 1
        if abs_idios[0] >= 0.05:
            idio_ge_500 += 1
    n = len(best1_usd)
    if n == 0:
        return {"days": 0}
    return {
        "days": n,
        "nonTradableHindsight1Slot1xUsd": round(float(np.mean(best1_usd)), 2),
        "nonTradableHindsight4SlotV7Usd": round(float(np.mean(top4_usd)), 2),
        "pIdioGe200bps": round(idio_ge_200 / n, 4),
        "pIdioGe300bps": round(idio_ge_300 / n, 4),
        "pIdioGe500bps": round(idio_ge_500 / n, 4),
    }


def evaluate_panel_study(
    panel: BarPanel,
    cohorts: Mapping[str, Callable[[str], bool]],
    *,
    start_date: str,
    end_date: str,
    decision_bar_idx: int = 5,
    use_bar_efficiency: bool = True,
    risk: V7RiskEnvelope | None = None,
    headline_cost_bps: float = HEADLINE_COST_BPS,
    cost_tiers_bps: Sequence[float] = COST_TIERS_BPS,
    seed: int = BOOTSTRAP_SEED,
    study_name: str = "panel_study",
) -> dict[str, Any]:
    """Run full paired cohort study with controls, cost/latency/survivorship stress, and causality check."""
    env = risk if risk is not None else V7RiskEnvelope()
    day_indices = [i for i, d in enumerate(panel.dates) if d >= start_date and d <= end_date and i >= 20]
    if not day_indices:
        raise ValueError(f"No evaluable sessions in [{start_date}, {end_date}] after 20-day warmup")

    s2i = {s: i for i, s in enumerate(panel.symbols)}
    strategies = _default_strategy_configs(decision_bar_idx, use_bar_efficiency)
    entry_bar_base = decision_bar_idx + 1

    cohort_results: dict[str, Any] = {}
    cohort_headline_series: dict[str, dict[str, list[float]]] = {}
    causality_verified = True

    for cname, sym_pred in cohorts.items():
        eq_idx = [s2i[s] for s in panel.symbols if sym_pred(s)]
        # Static survivors mask: symbols with valid opens on >= 95% of scored sessions.
        static_mask = frozenset(
            si
            for si in eq_idx
            if float(np.mean(np.isfinite(panel.open[si, day_indices, 0]) & (panel.open[si, day_indices, 0] > 0.0)))
            >= 0.95
        )
        # Spot-check future-bar perturbation invariance on 3 spread-out sessions.
        probe_days = sorted({day_indices[0], day_indices[len(day_indices) // 2], day_indices[-1]})
        probe_cfg = strategies["PIMM_BI_TOP2_VOLTGT"]
        for pday in probe_days:
            if not verify_future_bar_invariance(panel, pday, eq_idx, probe_cfg, env):
                causality_verified = False

        day_selections: dict[str, list[DaySelectionResult]] = {name: [] for name in strategies}
        audit_total = EligibilityAudit()
        for di in day_indices:
            for name, scfg in strategies.items():
                sel = evaluate_point_in_time_day(panel, di, eq_idx, scfg, env)
                day_selections[name].append(sel)
                if name == "PIMM_BI_TOP2_VOLTGT":
                    audit_total.merge(sel.audit)

        # Headline arm PnLs, concentration, LOSO, coexisting slots, fees/slippage decomposition.
        arms_summary: dict[str, Any] = {}
        headline_map: dict[str, list[float]] = {}
        for name, scfg in strategies.items():
            daily_net: list[float] = []
            daily_gross: list[float] = []
            sym_pnl: Counter[str] = Counter()
            slot_counts: list[int] = []
            stop_exits = gap_stops = total_fills = 0
            tot_fees = tot_slip = 0.0
            for di, sel in zip(day_indices, day_selections[name], strict=True):
                d_net = 0.0
                d_gross = 0.0
                d_fills = 0
                for leg in sel.selected_legs:
                    fill = simulate_leg_bar_by_bar(
                        panel,
                        di,
                        leg,
                        entry_bar=entry_bar_base + scfg.fill_delay_bars,
                        cost_bps_per_side=headline_cost_bps,
                    )
                    if fill is None:
                        continue
                    d_fills += 1
                    total_fills += 1
                    d_net += fill.net_pnl_usd
                    d_gross += fill.gross_pnl_usd
                    tot_fees += fill.reg_fee_usd
                    tot_slip += fill.slippage_usd
                    sym_pnl[fill.symbol] += fill.net_pnl_usd
                    if fill.exit_reason == "STOP":
                        stop_exits += 1
                    elif fill.exit_reason == "STOP_GAP":
                        gap_stops += 1
                daily_net.append(d_net)
                daily_gross.append(d_gross)
                slot_counts.append(d_fills)

            cost_surface: dict[str, Any] = {}
            for tier in cost_tiers_bps:
                tier_daily = [
                    sum(
                        f.net_pnl_usd
                        for leg in sel.selected_legs
                        if (
                            f := simulate_leg_bar_by_bar(
                                panel, di, leg, entry_bar=entry_bar_base, cost_bps_per_side=tier
                            )
                        )
                        is not None
                    )
                    for di, sel in zip(day_indices, day_selections[name], strict=True)
                ]
                cost_surface[f"{int(tier) if tier.is_integer() else tier}bp"] = _compute_series_stats(tier_daily)

            emp_daily = [
                sum(
                    f.net_pnl_usd
                    for leg in sel.selected_legs
                    if (
                        f := simulate_leg_bar_by_bar(
                            panel,
                            di,
                            leg,
                            entry_bar=entry_bar_base,
                            cost_bps_per_side=headline_cost_bps,
                            use_empirical_spread=True,
                        )
                    )
                    is not None
                )
                for di, sel in zip(day_indices, day_selections[name], strict=True)
            ]
            cost_surface["empirical_spread"] = _compute_series_stats(emp_daily)

            headline_map[name] = daily_net
            arms_summary[name] = {
                "headline": _compute_series_stats(daily_net),
                "grossMeanDailyUsd": round(float(np.mean(daily_gross)), 2),
                "totalRegFeesUsd": round(tot_fees, 2),
                "totalSlippageUsd": round(tot_slip, 2),
                "fills": total_fills,
                "stopExits": stop_exits,
                "stopGapExits": gap_stops,
                "maxConcurrentFills": max(slot_counts) if slot_counts else 0,
                "meanConcurrentFillsActive": round(
                    float(np.mean([c for c in slot_counts if c > 0])) if any(c > 0 for c in slot_counts) else 0.0, 3
                ),
                "concentration": _compute_concentration_and_loso(sym_pnl, len(day_indices)),
                "costSurface": cost_surface,
            }

        # No-skill controls on exact paired dates.
        rng_rand = np.random.default_rng(seed)
        rng_shuf = np.random.default_rng(seed + 17)
        controls: dict[str, list[float]] = {"C0_RANDOM_BI": [], "C1_EQWT_LONG": [], "C2_SHUFFLED_SCORE": []}
        ref_selections = day_selections["PIMM_BI_TOP2_VOLTGT"]
        for di, sel in zip(day_indices, ref_selections, strict=True):
            elig_si = [s2i[s] for s in sel.eligible_symbols]
            controls["C0_RANDOM_BI"].append(
                _evaluate_control_day(
                    panel,
                    di,
                    elig_si,
                    decision_bar_idx,
                    entry_bar_base,
                    env,
                    headline_cost_bps,
                    "RANDOM_BI",
                    rng_rand,
                    (),
                )
            )
            controls["C1_EQWT_LONG"].append(
                _evaluate_control_day(
                    panel,
                    di,
                    elig_si,
                    decision_bar_idx,
                    entry_bar_base,
                    env,
                    headline_cost_bps,
                    "EQWT_LONG",
                    rng_rand,
                    (),
                )
            )
            controls["C2_SHUFFLED_SCORE"].append(
                _evaluate_control_day(
                    panel,
                    di,
                    elig_si,
                    decision_bar_idx,
                    entry_bar_base,
                    env,
                    headline_cost_bps,
                    "SHUFFLED_SCORE",
                    rng_shuf,
                    sel.selected_legs,
                )
            )
        for ck, carr in controls.items():
            headline_map[ck] = carr

        # Latency sensitivity (+0 / +1 / +2 bars) on headline PIMM_BI_TOP2_VOLTGT.
        latency: dict[str, Any] = {}
        for delay in (0, 1, 2):
            ld = [
                sum(
                    f.net_pnl_usd
                    for leg in sel.selected_legs
                    if (
                        f := simulate_leg_bar_by_bar(
                            panel, di, leg, entry_bar=entry_bar_base + delay, cost_bps_per_side=headline_cost_bps
                        )
                    )
                    is not None
                )
                for di, sel in zip(day_indices, ref_selections, strict=True)
            ]
            latency[f"delay_plus_{delay * panel.bar_minutes}m"] = _compute_series_stats(ld)

        # Survivorship sensitivity: static>=95%-history cohort vs dynamic PIT + synthetic delisting drag.
        static_cfg = SelectionConfig(
            decision_bar_idx=decision_bar_idx,
            max_slots=2,
            side_mode="BOTH",
            static_survivors_only=True,
            use_bar_efficiency=use_bar_efficiency,
        )
        static_daily = [
            sum(
                f.net_pnl_usd
                for leg in evaluate_point_in_time_day(
                    panel, di, eq_idx, static_cfg, env, static_cohort_mask=static_mask
                ).selected_legs
                if (
                    f := simulate_leg_bar_by_bar(
                        panel, di, leg, entry_bar=entry_bar_base, cost_bps_per_side=headline_cost_bps
                    )
                )
                is not None
            )
            for di in day_indices
        ]
        drag_results: dict[str, float] = {}
        base_series = np.asarray(headline_map["PIMM_BI_TOP2_VOLTGT"], dtype=np.float64)
        for pct in DELISTING_DRAG_ANNUAL_PCTS:
            drag_per_day = env.equity_usd * (pct / 100.0) / 252.0
            drag_results[f"annual_drag_{pct}pct"] = round(float(np.mean(base_series - drag_per_day)), 2)

        # CSCV PBO across the 6 pre-registered strategy arms.
        cscv = compute_cscv_pbo({k: headline_map[k] for k in strategies}, groups=8)
        cohort_headline_series[cname] = headline_map
        cohort_results[cname] = {
            "symbolCount": len(eq_idx),
            "static95PctCount": len(static_mask),
            "eligibilityAudit": asdict(audit_total),
            "hindsightCeiling": _compute_hindsight_ceiling(
                panel, day_indices, eq_idx, entry_bar_base, env, headline_cost_bps
            ),
            "arms": arms_summary,
            "controls": {ck: _compute_series_stats(cv) for ck, cv in controls.items()},
            "latencySensitivity": latency,
            "survivorshipStress": {
                "dynamicPitMeanDailyUsd": round(float(np.mean(base_series)), 2),
                "static95PctMeanDailyUsd": round(float(np.mean(static_daily)), 2),
                "syntheticDelistingDragMeanDailyUsd": drag_results,
            },
            "cscvPboHeadlineArms": cscv,
        }

    # Paired Wide-vs-Narrow comparisons & Strategy-vs-Control bootstrap tests on exact paired dates.
    cohort_names = list(cohorts.keys())
    paired_comparisons: dict[str, Any] = {}
    if len(cohort_names) >= 2:
        narrow = cohort_names[0]
        for wider in cohort_names[1:]:
            for arm in ("PIMM_BI_TOP2_VOLTGT", "PIMM_BI_TOP4_VOLTGT", "PIMM_BI_TOP4_STOP_15ATR"):
                cand_s = cohort_headline_series[wider][arm]
                ctrl_s = cohort_headline_series[narrow][arm]
                boot = run_block_bootstrap(cand_s, ctrl_s, n_draws=BOOTSTRAP_DRAWS, seed=seed)
                p_sf = _paired_sign_flip_p([a - b for a, b in zip(cand_s, ctrl_s, strict=True)], seed=seed)
                paired_comparisons[f"{wider}_vs_{narrow}:{arm}"] = {
                    **boot,
                    "pairedSignFlipP": round(p_sf, 5),
                }

    # Strategy vs no-skill controls on widest cohort.
    widest = cohort_names[-1]
    vs_controls: dict[str, Any] = {}
    for ctrl in ("C0_RANDOM_BI", "C1_EQWT_LONG", "C2_SHUFFLED_SCORE"):
        cand_s = cohort_headline_series[widest]["PIMM_BI_TOP2_VOLTGT"]
        ctrl_s = cohort_headline_series[widest][ctrl]
        boot = run_block_bootstrap(cand_s, ctrl_s, n_draws=BOOTSTRAP_DRAWS, seed=seed)
        p_sf = _paired_sign_flip_p([a - b for a, b in zip(cand_s, ctrl_s, strict=True)], seed=seed)
        vs_controls[f"{widest}:PIMM_BI_TOP2_VOLTGT_vs_{ctrl}"] = {
            **boot,
            "pairedSignFlipP": round(p_sf, 5),
        }

    return {
        "studyName": study_name,
        "dateRange": [panel.dates[day_indices[0]], panel.dates[day_indices[-1]]],
        "scoredSessions": len(day_indices),
        "barMinutes": panel.bar_minutes,
        "decisionBarIdx": decision_bar_idx,
        "headlineCostBpsPerSide": headline_cost_bps,
        "riskEnvelope": asdict(env),
        "futureBarInvariancePass": causality_verified,
        "provenance": asdict(panel.provenance),
        "cohorts": cohort_results,
        "pairedCohortComparisons": paired_comparisons,
        "widestVsNoSkillControls": vs_controls,
    }


def _evaluate_verdict(panels: Mapping[str, Any]) -> tuple[str, dict[str, bool]]:
    """Honest promotion gates requiring durable OOT edge, control outperformance, and $1k/d target."""
    oot_exact = panels["OOT_2021_2023_EXACT62_5M"]["cohorts"]["EXACT62_EQ43"]["arms"]["PIMM_BI_TOP2_VOLTGT"]["headline"]
    dev_exact = panels["DEV_2016_2020_EXACT62_5M"]["cohorts"]["EXACT62_EQ43"]["arms"]["PIMM_BI_TOP2_VOLTGT"]["headline"]
    b24_25 = panels["OOT_2024_2025_BAYN21_5M"]["cohorts"]["BAYN_EQ17"]["arms"]["PIMM_BI_TOP2_VOLTGT"]["headline"]
    b26 = panels["OOT_2026_BAYN21_5M"]["cohorts"]["BAYN_EQ17"]["arms"]["PIMM_BI_TOP2_VOLTGT"]["headline"]
    y1h = panels["OOT_2025_2026_WIDE202_1H"]["cohorts"]["WIDE_MULTISEC_181"]["arms"]["PIMM_BI_TOP2_VOLTGT"]["headline"]
    y5m = panels["RECENT_2026_WIDE202_5M"]["cohorts"]["WIDE_MULTISEC_181"]["arms"]["PIMM_BI_TOP2_VOLTGT"]["headline"]
    gates = {
        "dev_exact62_pos_3bp": dev_exact["meanDailyUsd"] > 0.0,
        "oot_2021_2023_exact62_pos_3bp": oot_exact["meanDailyUsd"] > 0.0,
        "oot_2024_2025_bayn21_pos_3bp": b24_25["meanDailyUsd"] > 0.0,
        "oot_2026_bayn21_pos_3bp": b26["meanDailyUsd"] > 0.0,
        "wide202_1h_pos_3bp": y1h["meanDailyUsd"] > 0.0,
        "wide202_5m_pos_3bp": y5m["meanDailyUsd"] > 0.0,
        "reaches_1k_per_day_oot": min(oot_exact["meanDailyUsd"], b24_25["meanDailyUsd"], y1h["meanDailyUsd"])
        >= TARGET_NET_PER_DAY_USD,
        "survivorship_free_panel": False,
    }
    verdict = "PROMOTE_SHADOW_CANDIDATE" if all(gates.values()) else "NO_PROMOTION"
    return verdict, gates


def format_proof(metrics: Mapping[str, Any]) -> str:
    """Render concise deterministic text proof from structured study metrics."""
    lines = [
        "=== BAYN JEV WIDE-PANEL POINT-IN-TIME SELECTION PROOF ===",
        f"verdict: {metrics['verdict']}",
        f"authorized_for_execution: {metrics['authorized_for_execution']}",
        f"equity_usd: ${metrics['equityUsd']:,.2f} (V7_2.5X_CAPPED, zero post-hoc PnL clipping)",
        f"dev_cutoff_date: {metrics['devCutoffDate']}",
        f"cross_val_yahoo_vs_sip: {json.dumps(metrics['crossValidationYahoo5mVsSip'], sort_keys=True)}",
        "",
        "gates:",
    ]
    for k, v in metrics["gates"].items():
        lines.append(f"  - {k}: {v}")
    lines.append("")
    for pname, pdata in metrics["panels"].items():
        lines.append(
            f"[{pname}] {pdata['dateRange'][0]}..{pdata['dateRange'][1]} "
            f"(N={pdata['scoredSessions']}d, causal={pdata['futureBarInvariancePass']})"
        )
        prov = pdata["provenance"]
        ud = prov["unavailable_data"]
        sd = prov["survivorship_disclosure"]
        lines.append(
            f"  unavailable: present={ud['present_symbol_count']}/{ud['nominal_symbol_count']} "
            f"(missing={ud['missing_symbols_count']}), meta_masked_bars={ud['meta_pre_cutoff_masked_bars']}, "
            f"missing_open_pairs={ud['missing_open_session_pairs']}"
        )
        lines.append(
            f"  survivorship: is_free={sd['is_survivorship_free']}, delisted={sd['delisted_symbol_count']}, "
            f"basis={sd['universe_selection_basis']}"
        )
        for cname, cdata in pdata["cohorts"].items():
            hs = cdata["hindsightCeiling"]
            a2 = cdata["arms"]["PIMM_BI_TOP2_VOLTGT"]["headline"]
            a4s = cdata["arms"]["PIMM_BI_TOP4_STOP_15ATR"]["headline"]
            c0 = cdata["controls"]["C0_RANDOM_BI"]
            c1 = cdata["controls"]["C1_EQWT_LONG"]
            lines.append(
                f"  {cname} (n={cdata['symbolCount']}): "
                f"PIMM2=${a2['meanDailyUsd']:+.2f}/d "
                f"(SR={a2['sharpe']:+.2f}, DD=${a2['maxDrawdownUsd']:.0f}, min=${a2['minDayUsd']:+.0f}) | "
                f"PIMM4_STP=${a4s['meanDailyUsd']:+.2f}/d (SR={a4s['sharpe']:+.2f}, DD=${a4s['maxDrawdownUsd']:.0f}) | "
                f"C0_RAND=${c0['meanDailyUsd']:+.2f}/d | C1_EQWT=${c1['meanDailyUsd']:+.2f}/d | "
                f"hindsight4=${hs.get('nonTradableHindsight4SlotV7Usd', 0.0):.0f}/d"
            )
        lines.append("")
    return "\n".join(lines) + "\n"


def run_full_wide_panel_study(
    *,
    bundle_dir: Path = DEFAULT_COMPOUND_VAULT,
    yahoo_cache_dir: Path = DEFAULT_YAHOO_CACHE_DIR,
    allow_network: bool = False,
    verify_manifest: bool = True,
) -> tuple[dict[str, Any], str]:
    """Run deterministic multi-panel opportunity-set expansion study across all 4 panels."""
    exact62 = load_exact62_5m_panel(bundle_dir, verify_manifest=verify_manifest)
    bayn21 = load_bayn21_5m_panel(bundle_dir, verify_manifest=verify_manifest)
    yahoo_5m = load_yahoo_wide_panel(
        yahoo_cache_dir, interval="5m", range_str="60d", max_date=DEV_CUTOFF_DATE, allow_network=allow_network
    )
    yahoo_1h = load_yahoo_wide_panel(
        yahoo_cache_dir, interval="1h", range_str="2y", max_date=DEV_CUTOFF_DATE, allow_network=allow_network
    )

    cross_val = cross_validate_panels(yahoo_5m, bayn21, start_date="2026-10-01", end_date="2026-11-25")

    panels: dict[str, Any] = {
        "DEV_2016_2020_EXACT62_5M": evaluate_panel_study(
            exact62,
            {
                "BAYN_EQ16": lambda s: s in BAYN_EQUITIES,
                "EXACT62_EQ43": lambda s: s not in ETF_SYMBOLS,
            },
            start_date="2016-01-01",
            end_date="2020-12-31",
            decision_bar_idx=5,
            use_bar_efficiency=True,
            study_name="DEV_2016_2020_EXACT62_5M",
        ),
        "OOT_2021_2023_EXACT62_5M": evaluate_panel_study(
            exact62,
            {
                "BAYN_EQ16": lambda s: s in BAYN_EQUITIES,
                "EXACT62_EQ43": lambda s: s not in ETF_SYMBOLS,
            },
            start_date="2021-01-01",
            end_date="2023-12-31",
            decision_bar_idx=5,
            use_bar_efficiency=True,
            study_name="OOT_2021_2023_EXACT62_5M",
        ),
        "OOT_2024_2025_BAYN21_5M": evaluate_panel_study(
            bayn21,
            {"BAYN_EQ17": lambda s: s in BAYN_EQUITIES},
            start_date="2024-01-01",
            end_date="2025-12-31",
            decision_bar_idx=5,
            use_bar_efficiency=True,
            study_name="OOT_2024_2025_BAYN21_5M",
        ),
        "OOT_2026_BAYN21_5M": evaluate_panel_study(
            bayn21,
            {"BAYN_EQ17": lambda s: s in BAYN_EQUITIES},
            start_date="2026-01-01",
            end_date="2026-11-25",
            decision_bar_idx=5,
            use_bar_efficiency=True,
            study_name="OOT_2026_BAYN21_5M",
        ),
        "OOT_2025_2026_WIDE202_1H": evaluate_panel_study(
            yahoo_1h,
            {
                "BAYN_EQ17": lambda s: s in BAYN_EQUITIES,
                "EXACT62_EQ44": lambda s: s in EXACT62_EQUITIES,
                "WIDE_MULTISEC_181": lambda s: s not in ETF_SYMBOLS,
            },
            start_date="2025-01-01",
            end_date=DEV_CUTOFF_DATE,
            decision_bar_idx=0,
            use_bar_efficiency=False,
            study_name="OOT_2025_2026_WIDE202_1H",
        ),
        "RECENT_2026_WIDE202_5M": evaluate_panel_study(
            yahoo_5m,
            {
                "BAYN_EQ17": lambda s: s in BAYN_EQUITIES,
                "EXACT62_EQ44": lambda s: s in EXACT62_EQUITIES,
                "WIDE_MULTISEC_181": lambda s: s not in ETF_SYMBOLS,
            },
            start_date="2026-10-01",
            end_date=DEV_CUTOFF_DATE,
            decision_bar_idx=5,
            use_bar_efficiency=True,
            study_name="RECENT_2026_WIDE202_5M",
        ),
    }

    verdict, gates = _evaluate_verdict(panels)
    metrics: dict[str, Any] = {
        "schemaVersion": "bayn.wide-panel-selection.v1",
        "authorized_for_execution": False,
        "shadowOnly": True,
        "verdict": verdict,
        "gates": gates,
        "equityUsd": DEFAULT_EQUITY_USD,
        "devCutoffDate": DEV_CUTOFF_DATE,
        "compoundManifestSha256Verified": EXPECTED_COMPOUND_MANIFEST_SHA256 if verify_manifest else None,
        "crossValidationYahoo5mVsSip": cross_val,
        "panels": panels,
    }
    proof = format_proof(metrics)
    return metrics, proof


def _write_and_sha256(path: Path, text: str) -> str:
    data = text.encode("utf-8")
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(data)
    readback = path.read_bytes()
    digest = hashlib.sha256(readback).hexdigest()
    if readback != data:
        raise OSError(f"Readback verification failed for {path}")
    return digest


def main(argv: Sequence[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Bayn Jev point-in-time wide-panel selection study")
    parser.add_argument("--bundle-dir", type=Path, default=DEFAULT_COMPOUND_VAULT)
    parser.add_argument("--yahoo-cache-dir", type=Path, default=DEFAULT_YAHOO_CACHE_DIR)
    parser.add_argument("--proof-out", type=Path, default=DEFAULT_PROOF_OUT)
    parser.add_argument("--metrics-out", type=Path, default=DEFAULT_METRICS_OUT)
    parser.add_argument("--fetch-yahoo", action="store_true")
    parser.add_argument("--skip-manifest-check", action="store_true")
    args = parser.parse_args(argv)

    metrics, proof = run_full_wide_panel_study(
        bundle_dir=args.bundle_dir,
        yahoo_cache_dir=args.yahoo_cache_dir,
        allow_network=args.fetch_yahoo,
        verify_manifest=not args.skip_manifest_check,
    )
    metrics_text = json.dumps(metrics, indent=2, sort_keys=True) + "\n"
    proof_sha = _write_and_sha256(args.proof_out, proof)
    metrics_sha = _write_and_sha256(args.metrics_out, metrics_text)
    print(f"verdict={metrics['verdict']} proof_sha256={proof_sha} metrics_sha256={metrics_sha}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
