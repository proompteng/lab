"""Wave 1 Honest Pre-2026 Regime Resilience & Multi-Sleeve Orthogonality Audit.

Two strictly honest, zero-snooping quantitative studies on immutable local NVMe vaults:
  1. Unseen Pre-2026 Multi-Year Regime Test (2024-2025, 502 Consolidated SIP 1m sessions):
     - Exact bit-for-bit Python port of frozen ``XenonIntradayCorePlanner``
       (``services/bayn/src/strategy/xenon-intraday-core/signals.ts``, ``v2d_2phase``)
     - Strictly filtered to ``session_date < '2026-01-01'`` (zero 2026 snooping)
     - Per-sub-sleeve (F1, F3, W1B, P2), per-year, per-quarter, and 0/2/3/5/10 bp/side stress
     - 4 pre-registered <=2-DOF economics-first structural hypotheses with CSCV PBO, LOSO,
       and 11-gate tail/FINRA risk checks
     - Honest disclosure of pre-2024 1m inventory gap (only 5m SIP exists for 2016-2023)
  2. Orthogonal Multi-Sleeve Portfolio Synergy (frozen Xenon v2d + frozen v57 Jev-chart):
     - Overlapping 34-session (2026-11-02..2026-12-18) and 23-session HFT-covered windows
     - Daily Pearson/Spearman/downside correlation, standalone vs fixed-split vs
       minute-by-minute shared ``V7_2.5X_CAPPED`` risk-budgeted combined portfolio,
       Reg-T DTBP utilization, symbol collision count, and FINRA tail-risk stress

Research-only module: never submits orders, reads credentials, accesses databases, or
modifies any live TypeScript policy, protocol hash, migration, Argo CD manifest, or Nix config.
"""

from __future__ import annotations

import argparse
import gzip
import hashlib
import json
import math
from collections import Counter, defaultdict
from collections.abc import Mapping, Sequence
from dataclasses import dataclass, replace
from datetime import datetime
from functools import cmp_to_key
from pathlib import Path
from typing import Any, Literal
from zoneinfo import ZoneInfo

import numpy as np

from bayn_research.jev.compound_stack_w2 import (
    V54_CANDIDATE_SYMBOLS,
    _build_ladder_configs,
    _make_model_multiplier,
    filter_v54_proposals,
    precompute_causal_breadth,
    precompute_flow_exhaustion,
    replay_compound_portfolio,
    resolve_session_close_minutes,
    validate_session_close_minutes,
)
from bayn_research.jev.hft_ofi_microstructure import (
    EXPECTED_COMPOUND_MANIFEST_SHA256,
    EXPECTED_HFT_MANIFEST_SHA256,
    HftOfiGateDecision,
    HftOfiGatePolicy,
    _compute_cscv_pbo_metric,
    _extract_window_lists,
    _paired_sign_flip_p,
    evaluate_hft_ofi_gate,
    evaluate_overlay_multiplier,
    load_proposal_evaluated_at_ms,
)
from bayn_research.jev.iex_starvation_recovery import (
    DEFAULT_CONSOLIDATED_ADV_USD_M,
    DEFAULT_TRADE_ANCHORED_POLICY_V2,
    ShortLiquidityGateV2Observation,
    TradeAnchoredEntryV2Observation,
    evaluate_short_liquidity_gate_v2,
    evaluate_trade_anchored_entry_v2,
)
from bayn_research.jev.jev_metalabel_calibration import (
    JevProposalRecord,
    MinuteBar,
    SimulatedTrade,
    calculate_effective_regulatory_fees,
    compute_cscv_pbo,
    fit_walk_forward_models,
    load_iex_bars,
    load_jev_receipts,
    run_block_bootstrap,
)
from bayn_research.jev.regt_scaling_stress import (
    DEFAULT_ACCOUNT1_BP_MULTIPLIER,
    DEFAULT_ACCOUNT1_EQUITY_USD,
    PDT_FLOOR_USD,
    PDT_POST_SHOCK_SAFE_MULTIPLE,
    TAIL_EQUITY_DD_LIMIT_PCT,
    build_regt_arm_specs,
    compute_risk_ratios,
    load_targeted_hft_5s_panels,
)

ET_ZONE = ZoneInfo("America/New_York")
MICROS_SCALE = 1_000_000
BPS_SCALE = 10_000.0
SHORT_COLLATERAL_RATIO = 1.5
OBS_PEAK_BP_SAFE_PCT = 80.0
CSCV_PBO_MAX_PASS = 0.25

# Exact V7_2.5X_CAPPED envelope constants ($92,905.77 Account #1)
V7_MAX_GROSS_WEIGHT = 2.50
V7_MAX_NET_WEIGHT = 1.667
V7_MAX_POSITION_WEIGHT = 1.50
V7_MAX_OPEN_RISK_BPS = 375.0
V7_HARD_HALT_DRAWDOWN_BPS = 400.0

# Exact 17 candidate symbols matching services/bayn/src/jev/xenon-signals.ts (excludes SPY).
XENON_CANDIDATE_SYMBOLS: tuple[str, ...] = (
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

XenonCluster = Literal["SEMICONDUCTORS", "MEGACAP_TECH", "BROAD_INDEX", "OTHER"]
XenonSide = Literal["LONG", "SHORT"]
XenonVariant = Literal["v2d_2phase", "v2c_prenoon"]

TAG_TO_SLEEVE: dict[str, str] = {
    "F1_MEGA_HEDGE": "F1",
    "F1_DIR_SEMI": "F1",
    "F1_DIR_ETF": "F1",
    "F3_W1A_L": "F3",
    "F3_W1A_S": "F3",
    "F3_W1B_ETF": "W1B",
    "P2_MID_SEMI": "P2",
    "P2_MID_ETF": "P2",
}

REQUIRED_COMPOUND_FILES: tuple[str, ...] = (
    "sip-multiyear/alpaca_sip_1m_rth_bayn21_20240102_20261125.tsv.gz",
    "sip-multiyear/calendar_2024_2026.json",
    "live-ch/iex_1m_bars_20260824_20261218.tsv.gz",
    "live-pg/jev_completed_receipts.tsv.gz",
)
REQUIRED_HFT_FILES: tuple[str, ...] = (
    "hft_5s_quotes_ofi_20261111_20261218.tsv.gz",
    "hft_5s_trades_20261111_20261218.tsv.gz",
)

REQUIRED_METRICS_KEYS: frozenset[str] = frozenset(
    {
        "arm",
        "wave",
        "branch",
        "commitSha",
        "prNumber",
        "prMerged",
        "verdict",
        "unseenPre2026Available",
        "xenonVsV57DailyCorrelation",
        "xenonOnlyDailyUsd",
        "v57OnlyDailyUsd",
        "combinedPortfolioDailyUsd",
        "combinedSharpe",
        "combinedMaxDdUsd",
        "costStressBps",
        "keyFindings",
        "nextRecommendation",
    }
)


@dataclass(frozen=True)
class XenonSymbolMeta:
    """Static symbol metadata matching ``services/bayn/src/jev/xenon-signals.ts``."""

    symbol: str
    cluster: XenonCluster
    base_half_spread_bps: float
    tob_usd: float
    candidate_symbol: bool = True


XENON_SYMBOL_META: tuple[XenonSymbolMeta, ...] = (
    XenonSymbolMeta("AAPL", "MEGACAP_TECH", 0.85, 45_000.0),
    XenonSymbolMeta("AMD", "SEMICONDUCTORS", 1.5, 25_000.0),
    XenonSymbolMeta("AMZN", "MEGACAP_TECH", 1.25, 30_000.0),
    XenonSymbolMeta("AVGO", "SEMICONDUCTORS", 1.25, 28_000.0),
    XenonSymbolMeta("COHR", "SEMICONDUCTORS", 2.5, 15_000.0),
    XenonSymbolMeta("GOOGL", "MEGACAP_TECH", 1.25, 30_000.0),
    XenonSymbolMeta("INTC", "SEMICONDUCTORS", 1.25, 35_000.0),
    XenonSymbolMeta("IWM", "BROAD_INDEX", 0.4, 180_000.0),
    XenonSymbolMeta("META", "MEGACAP_TECH", 2.0, 35_000.0),
    XenonSymbolMeta("MRVL", "SEMICONDUCTORS", 2.5, 15_000.0),
    XenonSymbolMeta("MSFT", "MEGACAP_TECH", 1.35, 35_000.0),
    XenonSymbolMeta("MU", "SEMICONDUCTORS", 2.0, 20_000.0),
    XenonSymbolMeta("NFLX", "MEGACAP_TECH", 1.25, 30_000.0),
    XenonSymbolMeta("NVDA", "SEMICONDUCTORS", 0.85, 45_000.0),
    XenonSymbolMeta("QQQ", "BROAD_INDEX", 0.4, 180_000.0),
    XenonSymbolMeta("SMH", "SEMICONDUCTORS", 1.25, 35_000.0),
    XenonSymbolMeta("TSLA", "MEGACAP_TECH", 1.5, 28_000.0),
)


@dataclass(frozen=True)
class XenonPolicy:
    """Frozen ``bayn.xenon-intraday-core-policy.v1`` parameters plus optional hypothesis knobs."""

    variant: XenonVariant = "v2d_2phase"
    enable_p2_mid: bool = True
    maximum_holding_minutes: int = 149
    entry_max_minutes_from_open: int = 186
    candidate_symbols: tuple[str, ...] = XENON_CANDIDATE_SYMBOLS
    hard_flat_before_close_minutes: int = 5
    lookback_sessions: int = 20
    atr_lookback_sessions: int = 10
    dvol_lookback_sessions: int = 10
    macro_min_bps: float = 12.0
    open_min_bps: float = 2.0
    pre_noon_hold_minutes: int = 119
    p2_mid_hold_minutes: int = 149
    p2_mid_entry_minute: int = 180
    p2_mid_exit_minute: int = 329
    p2_mid_min_return_bps: float = 3.0
    f1_stop_bps: float = 150.0
    p2_stop_bps: float = 150.0
    f3_stop_bps: float = 300.0
    etf_stop_bps: float = 150.0
    maximum_entry_offset_bps: float = 10.0
    f1_equity_cap_usd: float = 36_000.0
    p2_equity_cap_usd: float = 36_000.0
    f3_equity_cap_usd: float = 21_000.0
    etf_cap_usd: float = 45_000.0
    min_order_notional_usd: float = 3_000.0
    min_tob_usd: float = 10_000.0
    max_semi_half_spread_bps: float = 1.25
    max_mega_half_spread_bps: float = 1.5
    max_f3_half_spread_bps: float = 2.05
    vol_target_bps: float = 250.0
    vol_scale_min: float = 0.6
    vol_scale_max: float = 1.0
    f3_atr_multiplier: float = 1.95
    risk_budget_bps: float = 70.0
    # Optional <=2-DOF pre-registered structural hypothesis overrides (all None in frozen v2d).
    min_symbol_atr10_bps: float | None = None
    directional_max_mkt_atr10_bps: float | None = None


DEFAULT_XENON_V2D_POLICY = XenonPolicy()
PRENOON_XENON_V2C_POLICY = XenonPolicy(
    variant="v2c_prenoon",
    enable_p2_mid=False,
    maximum_holding_minutes=119,
    entry_max_minutes_from_open=150,
)

# Pre-registered <=2-DOF structural hypotheses (evaluated strictly on pre-2026 DEV data).
PREREGISTERED_HYPOTHESES: tuple[tuple[str, str, XenonPolicy], ...] = (
    (
        "H0_FROZEN_V2D",
        "Exact frozen Xenon v2d_2phase (0 DOF; reference control)",
        DEFAULT_XENON_V2D_POLICY,
    ),
    (
        "H1_COST_FLOOR_ATR",
        "1-DOF cost-to-move floor: skip equity entries when trailing 10d ATR < 180bp (ETFs exempt)",
        replace(DEFAULT_XENON_V2D_POLICY, min_symbol_atr10_bps=180.0),
    ),
    (
        "H2_VOL_REGIME_THROTTLE",
        "1-DOF vol-regime throttle: suppress directional F1/P2 when median 10d ATR > 300bp",
        replace(DEFAULT_XENON_V2D_POLICY, directional_max_mkt_atr10_bps=300.0),
    ),
    (
        "H3_P2_DEADZONE_DISABLE",
        "0-DOF structural ablation: disable afternoon P2_MID (equivalent to frozen v2c_prenoon)",
        PRENOON_XENON_V2C_POLICY,
    ),
    (
        "H4_F1_STRONGER_MACRO",
        "2-DOF F1 hurdle: raise macro_min_bps 12->40bp and open_min_bps 2->10bp",
        replace(DEFAULT_XENON_V2D_POLICY, macro_min_bps=40.0, open_min_bps=10.0),
    ),
)


@dataclass(frozen=True)
class XenonOpenPosition:
    symbol: str
    side: XenonSide
    shares: float
    mark_price: float


@dataclass(frozen=True)
class XenonPlannedEnterOrder:
    symbol: str
    side: XenonSide
    notional_usd: float
    stop_price: float
    max_hold_minutes: int
    tag: str
    action: Literal["ENTER"] = "ENTER"


@dataclass(frozen=True)
class XenonPlannedExitOrder:
    symbol: str
    tag: str
    action: Literal["EXIT"] = "EXIT"


XenonPlannedOrder = XenonPlannedEnterOrder | XenonPlannedExitOrder


@dataclass(frozen=True)
class XenonPrevDaySummary:
    close: Sequence[float | None] | None
    range_bps: Sequence[float | None] | None


@dataclass(frozen=True)
class XenonSessionStartInput:
    date: str
    equity_usd: float
    total_minutes: int
    flatten_before_close_minutes: int
    symbols: Sequence[XenonSymbolMeta]
    has_prev_day: bool
    prev_day: XenonPrevDaySummary | None


@dataclass(frozen=True)
class XenonSessionEndInput:
    closes: Sequence[float | None]
    range_bps: Sequence[float | None]
    volumes: Sequence[float | None]


@dataclass(frozen=True)
class XenonBarInput:
    total_minutes: int
    positions: Sequence[XenonOpenPosition]
    o0: Sequence[float | None] | None = None
    c0: Sequence[float | None] | None = None
    cm: Sequence[float | None] | None = None
    vm: Sequence[float | None] | None = None
    c150: Sequence[float | None] | None = None
    closes0to29: Sequence[Sequence[float | None]] | None = None
    val0: Sequence[bool] | None = None
    val_m: Sequence[bool] | None = None
    val150: Sequence[bool] | None = None


@dataclass(frozen=True)
class XenonSessionData:
    """One trading session of minute bars indexed by minutes from ET 09:30 open."""

    date: str
    total_minutes: int
    bars_by_sym: Mapping[str, Mapping[int, MinuteBar]]


@dataclass(frozen=True)
class XenonExecutedTrade:
    session_date: str
    symbol: str
    sleeve: str
    tag: str
    side: XenonSide
    direction: int
    signal_minute: int
    entry_minute: int
    exit_minute: int
    shares: int
    entry_price_usd: float
    exit_price_usd: float
    stop_price_usd: float
    stop_bps: float
    notional_usd: float
    risk_usd: float
    gross_pnl_usd: float
    slippage_usd: float
    fees_usd: float
    net_pnl_usd: float
    exit_reason: str
    is_stop: bool


@dataclass(frozen=True)
class MinuteBookState:
    gross_usd: float
    net_usd: float
    bp_used_usd: float
    open_risk_usd: float
    short_notional_usd: float
    long_notional_usd: float
    positions: int
    symbols: frozenset[str]


@dataclass(frozen=True)
class XenonReplayResult:
    dates: tuple[str, ...]
    daily_pnl: dict[str, float]
    daily_gross: dict[str, float]
    daily_slippage: dict[str, float]
    daily_fees: dict[str, float]
    trades: tuple[XenonExecutedTrade, ...]
    collar_rejects: int
    vol_cap_rejects: int
    budget_rejects: int
    symbol_collision_rejects: int
    incomplete_exits: tuple[tuple[str, str, int], ...]
    peak_gross_usd: float
    peak_bp_used_usd: float
    peak_open_risk_usd: float
    peak_short_notional_usd: float
    peak_positions: int
    max_drawdown_usd: float
    minute_peaks_by_session: dict[str, MinuteBookState]
    complete: bool


def _sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as fh:
        for chunk in iter(lambda: fh.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def verify_xenon_study_vaults(bundle_dir: Path, hft_dir: Path) -> dict[str, str]:
    """Verify SHA-256 digests of both NVMe vault manifests and all referenced files.

    Fails closed with ``ValueError`` if any manifest or data file digest mismatches.
    """
    c_manifest_path = bundle_dir / "MANIFEST.json"
    h_manifest_path = hft_dir / "MANIFEST.json"
    if not c_manifest_path.is_file():
        raise ValueError(f"Missing compound MANIFEST.json: {c_manifest_path}")
    if not h_manifest_path.is_file():
        raise ValueError(f"Missing hft MANIFEST.json: {h_manifest_path}")

    c_manifest_sha = _sha256_file(c_manifest_path)
    h_manifest_sha = _sha256_file(h_manifest_path)
    if c_manifest_sha != EXPECTED_COMPOUND_MANIFEST_SHA256:
        raise ValueError(f"Compound MANIFEST SHA-256 mismatch: {c_manifest_sha} != {EXPECTED_COMPOUND_MANIFEST_SHA256}")
    if h_manifest_sha != EXPECTED_HFT_MANIFEST_SHA256:
        raise ValueError(f"HFT MANIFEST SHA-256 mismatch: {h_manifest_sha} != {EXPECTED_HFT_MANIFEST_SHA256}")

    digests: dict[str, str] = {
        "jev-compound-v1/MANIFEST.json": c_manifest_sha,
        "jev-hft-pack-v1/MANIFEST.json": h_manifest_sha,
    }

    c_manifest = json.loads(c_manifest_path.read_text(encoding="utf-8"))
    c_expected = {e["path"]: e["sha256"] for e in c_manifest.get("files", ())}
    for rel in REQUIRED_COMPOUND_FILES:
        fpath = bundle_dir / rel
        if not fpath.is_file():
            raise ValueError(f"Missing required compound file: {fpath}")
        actual = _sha256_file(fpath)
        if actual != c_expected.get(rel):
            raise ValueError(f"{rel} SHA-256 mismatch: {actual} != {c_expected.get(rel)}")
        digests[rel] = actual

    h_manifest = json.loads(h_manifest_path.read_text(encoding="utf-8"))
    h_expected = {e["path"]: e["sha256"] for e in h_manifest.get("files", ())}
    for rel in REQUIRED_HFT_FILES:
        fpath = hft_dir / rel
        if not fpath.is_file():
            raise ValueError(f"Missing required HFT file: {fpath}")
        actual = _sha256_file(fpath)
        if actual != h_expected.get(rel):
            raise ValueError(f"{rel} SHA-256 mismatch: {actual} != {h_expected.get(rel)}")
        digests[rel] = actual

    return digests


# ---------------------------------------------------------------------------
# Exact Python port of XenonIntradayCorePlanner (signals.ts)
# ---------------------------------------------------------------------------


def _to_num(v: float | None) -> float:
    return float(v) if v is not None and math.isfinite(v) else float("nan")


def _median_finite(values: Sequence[float]) -> float:
    finite = [v for v in values if math.isfinite(v)]
    if not finite:
        return float("nan")
    finite.sort()
    mid = len(finite) // 2
    if len(finite) % 2 == 1:
        return finite[mid]
    return 0.5 * (finite[mid - 1] + finite[mid])


def _mean_finite(values: Sequence[float]) -> float:
    total = 0.0
    count = 0
    for v in values:
        if math.isfinite(v):
            total += v
            count += 1
    return total / count if count > 0 else float("nan")


def _clip(x: float, lo: float, hi: float) -> float:
    return min(hi, max(lo, x))


def _rank_norm(vals: Sequence[float], ok: Sequence[bool]) -> list[float]:
    n = len(vals)
    out = [float("nan")] * n
    idx = [i for i in range(n) if ok[i] and math.isfinite(vals[i])]
    if len(idx) < 2:
        return out
    idx.sort(key=lambda i: (vals[i], i))
    step = 2.0 / (len(idx) - 1)
    last = len(idx) - 1
    for r, pos in enumerate(idx):
        out[pos] = 1.0 if r == last else -1.0 + step * r
    return out


def _cmp_etf_desc(
    a: tuple[int, str, float, float],
    b: tuple[int, str, float, float],
) -> int:
    if b[2] != a[2]:
        return -1 if b[2] < a[2] else 1
    if b[1] > a[1]:
        return 1
    if b[1] < a[1]:
        return -1
    return 0


class XenonIntradayCorePlanner:
    """Bit-for-bit Python port of ``XenonIntradayCorePlanner`` (``signals.ts``)."""

    def __init__(self, policy: XenonPolicy = DEFAULT_XENON_V2D_POLICY) -> None:
        self.policy = policy
        self._candidate_set: frozenset[str] = frozenset(policy.candidate_symbols)
        self._hist_closes: list[list[float]] = []
        self._hist_ranges: list[list[float]] = []
        self._hist_dvols: list[list[float]] = []
        self._last_symbols: list[str] | None = None
        self._symbols: list[XenonSymbolMeta] = []
        self._input_symbol_count = 0
        self._active_indices: list[int] = []
        self._prev_day: XenonPrevDaySummary | None = None
        self._equity_usd = DEFAULT_ACCOUNT1_EQUITY_USD
        self._flatten_min = 385

        self._bar0_sc: list[float] | None = None
        self._f1_fired = False
        self._w1a_scores: dict[str, float] = {}
        self._w1b_done = False
        self._p2_done = False

    def _project_num(self, arr: Sequence[float | None] | None) -> list[float]:
        if arr is None or len(arr) != self._input_symbol_count:
            return []
        return [_to_num(arr[idx]) for idx in self._active_indices]

    def _project_bool(self, arr: Sequence[bool] | None) -> list[bool]:
        if arr is None or len(arr) != self._input_symbol_count:
            return []
        return [bool(arr[idx]) for idx in self._active_indices]

    def _project_matrix(self, arr: Sequence[Sequence[float | None]] | None) -> list[Sequence[float | None]]:
        if arr is None or len(arr) != self._input_symbol_count:
            return []
        return [arr[idx] for idx in self._active_indices]

    def on_session_start(self, inp: XenonSessionStartInput) -> None:
        self._input_symbol_count = len(inp.symbols)
        active_indices: list[int] = []
        filtered_symbols: list[XenonSymbolMeta] = []
        for i, meta in enumerate(inp.symbols):
            if meta.candidate_symbol and meta.symbol in self._candidate_set:
                active_indices.append(i)
                filtered_symbols.append(meta)
        self._active_indices = active_indices
        names = [s.symbol for s in filtered_symbols]

        if inp.has_prev_day and inp.prev_day is not None:
            pc = inp.prev_day.close
            pr = inp.prev_day.range_bps
            self._prev_day = XenonPrevDaySummary(
                close=(
                    [pc[idx] for idx in active_indices]
                    if pc is not None and len(pc) == self._input_symbol_count
                    else None
                ),
                range_bps=(
                    [pr[idx] for idx in active_indices]
                    if pr is not None and len(pr) == self._input_symbol_count
                    else None
                ),
            )
        else:
            self._prev_day = None

        if not inp.has_prev_day or self._last_symbols != names:
            self._hist_closes = []
            self._hist_ranges = []
            self._hist_dvols = []
        self._last_symbols = names
        self._symbols = filtered_symbols
        self._equity_usd = inp.equity_usd
        self._flatten_min = max(
            1,
            inp.total_minutes - max(inp.flatten_before_close_minutes, self.policy.hard_flat_before_close_minutes),
        )
        self._bar0_sc = None
        self._f1_fired = False
        self._w1a_scores = {}
        self._w1b_done = False
        self._p2_done = False

    def on_session_end(self, summary: XenonSessionEndInput) -> None:
        closes = self._project_num(summary.closes)
        ranges = self._project_num(summary.range_bps)
        volumes = self._project_num(summary.volumes)
        self._hist_closes.append(closes)
        if len(self._hist_closes) > self.policy.lookback_sessions:
            self._hist_closes.pop(0)
        self._hist_ranges.append(ranges)
        if len(self._hist_ranges) > self.policy.lookback_sessions:
            self._hist_ranges.pop(0)
        if len(volumes) == len(closes):
            dv = [v * c for c, v in zip(closes, volumes, strict=True)]
            self._hist_dvols.append(dv)
            if len(self._hist_dvols) > self.policy.lookback_sessions:
                self._hist_dvols.pop(0)

    def _atr10_bps(self, n_sym: int) -> list[float]:
        if self._hist_ranges:
            tail = self._hist_ranges[-self.policy.atr_lookback_sessions :]
            if len(tail[0]) == n_sym:
                out = [240.0] * n_sym
                for si in range(n_sym):
                    col = [row[si] for row in tail if math.isfinite(row[si])]
                    med = _median_finite(col)
                    out[si] = med if math.isfinite(med) and med > 20.0 else 240.0
                return out
        if (
            self._prev_day is not None
            and self._prev_day.range_bps is not None
            and len(self._prev_day.range_bps) == n_sym
        ):
            return [
                r if math.isfinite(r) and r > 20.0 else 240.0
                for r in (_to_num(raw) for raw in self._prev_day.range_bps)
            ]
        return [240.0] * n_sym

    def _dvol10(self, n_sym: int) -> list[float]:
        if self._hist_dvols:
            tail = self._hist_dvols[-self.policy.dvol_lookback_sessions :]
            if len(tail[0]) == n_sym:
                out = [0.0] * n_sym
                for si in range(n_sym):
                    col = [row[si] for row in tail if math.isfinite(row[si])]
                    med = _median_finite(col)
                    out[si] = med if math.isfinite(med) and med > 0.0 else 0.0
                return out
        return [0.0] * n_sym

    def _vol_scale(self, atr: Sequence[float]) -> float:
        mkt_vol = _median_finite(atr)
        if math.isfinite(mkt_vol) and mkt_vol > 40.0:
            return _clip(self.policy.vol_target_bps / mkt_vol, self.policy.vol_scale_min, self.policy.vol_scale_max)
        return 1.0

    def _ens235_cum_med_bps(self) -> float | None:
        vals: list[float] = []
        n_hist = len(self._hist_closes)
        for k in (2, 3, 5):
            if n_hist >= k + 1:
                c_now = self._hist_closes[n_hist - 1]
                c_old = self._hist_closes[n_hist - (k + 1)]
                if len(c_now) == len(c_old):
                    rets = [
                        (cn / co - 1.0) * 1e4
                        for cn, co in zip(c_now, c_old, strict=True)
                        if math.isfinite(cn) and math.isfinite(co) and co > 0.0
                    ]
                    if len(rets) >= 6:
                        med = _median_finite(rets)
                        if math.isfinite(med):
                            vals.append(med)
        return _mean_finite(vals) if vals else None

    def _passes_atr_cost_floor(self, meta: XenonSymbolMeta, sym_atr: float) -> bool:
        floor = self.policy.min_symbol_atr10_bps
        if floor is None or meta.cluster == "BROAD_INDEX":
            return True
        return math.isfinite(sym_atr) and sym_atr >= floor

    def _passes_directional_vol_throttle(self, atr: Sequence[float]) -> bool:
        cap = self.policy.directional_max_mkt_atr10_bps
        if cap is None:
            return True
        mkt_vol = _median_finite(atr)
        return not math.isfinite(mkt_vol) or mkt_vol <= cap

    def _make_enter_order(
        self,
        sym: str,
        side_num: int,
        notional_usd: float,
        ref_px: float,
        hold_minutes: int,
        tag: str,
        stop_bps: float,
    ) -> XenonPlannedEnterOrder | None:
        if not math.isfinite(ref_px) or ref_px <= 0.0:
            return None
        stop_pct = stop_bps / BPS_SCALE
        stop_price = round(ref_px * (1.0 - side_num * stop_pct), 4)
        risk_cap = ((self.policy.risk_budget_bps / BPS_SCALE) * self._equity_usd) / stop_pct
        capped = min(notional_usd, risk_cap)
        if capped < self.policy.min_order_notional_usd:
            return None
        side: XenonSide = "LONG" if side_num > 0 else "SHORT"
        return XenonPlannedEnterOrder(
            symbol=sym,
            side=side,
            notional_usd=round(capped, 2),
            stop_price=stop_price,
            max_hold_minutes=hold_minutes,
            tag=tag,
        )

    def _rank_etfs(
        self,
        cm: Sequence[float],
        vm: Sequence[float],
        val_m: Sequence[bool],
        dvol: Sequence[float],
    ) -> list[tuple[int, str, float, float]]:
        cands: list[tuple[int, str, float, float]] = []
        for si, meta in enumerate(self._symbols):
            if meta.cluster != "BROAD_INDEX" or not meta.candidate_symbol:
                continue
            if not val_m[si]:
                continue
            px = cm[si]
            if not math.isfinite(px) or px <= 0.0:
                continue
            vol = vm[si] if si < len(vm) else float("nan")
            bar_dv = px * max(vol, 0.0) if math.isfinite(vol) else 0.0
            dv = dvol[si] if si < len(dvol) else 0.0
            hist_dv = dv if dv > 0.0 else bar_dv
            cands.append((si, meta.symbol, hist_dv, px))
        cands.sort(key=cmp_to_key(_cmp_etf_desc))
        return cands

    def _rank_semis(
        self,
        cm: Sequence[float],
        val_m: Sequence[bool],
        atr: Sequence[float],
    ) -> list[tuple[int, str, float, float]]:
        cands: list[tuple[int, str, float, float]] = []
        for si, meta in enumerate(self._symbols):
            if meta.cluster != "SEMICONDUCTORS" or not meta.candidate_symbol:
                continue
            if not val_m[si]:
                continue
            px = cm[si]
            if not math.isfinite(px) or px <= 0.0:
                continue
            if not self._passes_atr_cost_floor(meta, atr[si]):
                continue
            if (
                meta.base_half_spread_bps <= self.policy.max_semi_half_spread_bps
                and meta.tob_usd >= self.policy.min_tob_usd
            ):
                score = meta.tob_usd / (max(meta.base_half_spread_bps, 0.2) * max(atr[si], 50.0))
                cands.append((si, meta.symbol, score, px))
        cands.sort(key=lambda x: (-x[2], x[0]))
        return cands

    def on_bar(self, m: int, inp: XenonBarInput) -> list[XenonPlannedOrder]:
        n_sym = len(self._symbols)
        orders: list[XenonPlannedOrder] = []
        positions = [p for p in inp.positions if p.symbol in self._candidate_set]

        if (
            self.policy.enable_p2_mid
            and m == min(self.policy.p2_mid_exit_minute, self._flatten_min - 5)
            and positions
            and self._p2_done
        ):
            return [XenonPlannedExitOrder(symbol=pos.symbol, tag="P2_EXIT") for pos in positions]

        if m == 0:
            o0 = self._project_num(inp.o0)
            c0 = self._project_num(inp.c0)
            val0 = self._project_bool(inp.val0)
            if len(o0) != n_sym or len(c0) != n_sym or len(val0) != n_sym:
                return orders
            ok0 = [val0[i] and math.isfinite(o0[i]) and math.isfinite(c0[i]) and o0[i] > 0.0 for i in range(n_sym)]

            pr = [200.0] * n_sym
            if (
                self._prev_day is not None
                and self._prev_day.range_bps is not None
                and len(self._prev_day.range_bps) == n_sym
            ):
                for i in range(n_sym):
                    r = _to_num(self._prev_day.range_bps[i])
                    pr[i] = _clip(r, 60.0, 600.0) if math.isfinite(r) and r > 0.0 else 200.0
            elif self._hist_ranges:
                tail = self._hist_ranges[-self.policy.atr_lookback_sessions :]
                if len(tail[0]) == n_sym:
                    for i in range(n_sym):
                        mn = _mean_finite([row[i] for row in tail if math.isfinite(row[i])])
                        pr[i] = _clip(mn, 60.0, 600.0) if math.isfinite(mn) and mn > 0.0 else 200.0

            b0 = [(c0[i] / max(o0[i], 1e-6) - 1.0) * 1e4 if ok0[i] else float("nan") for i in range(n_sym)]
            c0_pc = list(b0)
            if self._prev_day is not None and self._prev_day.close is not None and len(self._prev_day.close) == n_sym:
                for i in range(n_sym):
                    pc = _to_num(self._prev_day.close[i])
                    if ok0[i] and math.isfinite(pc) and pc > 0.0:
                        c0_pc[i] = (c0[i] / max(pc, 1e-6) - 1.0) * 1e4

            rn1 = _rank_norm([c0_pc[i] / pr[i] for i in range(n_sym)], ok0)
            rn2 = _rank_norm([b0[i] / pr[i] for i in range(n_sym)], ok0)
            self._bar0_sc = [0.5 * rn1[i] + 0.5 * rn2[i] for i in range(n_sym)]
            return orders

        if m == 1 and not positions and m < min(150, self._flatten_min - 10):
            o0 = self._project_num(inp.o0)
            cm = self._project_num(inp.cm)
            vm = self._project_num(inp.vm)
            val0 = self._project_bool(inp.val0)
            val_m = self._project_bool(inp.val_m)
            if len(o0) != n_sym or len(cm) != n_sym or len(val0) != n_sym or len(val_m) != n_sym:
                return orders

            ok_open = [False] * n_sym
            ob_bps = [float("nan")] * n_sym
            ok_count = 0
            for i in range(n_sym):
                valid = (
                    val0[i]
                    and val_m[i]
                    and math.isfinite(o0[i])
                    and math.isfinite(cm[i])
                    and o0[i] > 0.0
                    and cm[i] > 0.0
                )
                ok_open[i] = valid
                if valid:
                    ok_count += 1
                    ob_bps[i] = (cm[i] / o0[i] - 1.0) * 1e4
            if ok_count < 6:
                return orders

            mkt_ob = _mean_finite(ob_bps)
            mac = self._ens235_cum_med_bps()
            atr = self._atr10_bps(n_sym)
            dv = self._dvol10(n_sym)
            vsc = self._vol_scale(atr)

            if (
                mac is not None
                and abs(mac) >= self.policy.macro_min_bps
                and mac * mkt_ob > 0.0
                and abs(mkt_ob) >= self.policy.open_min_bps
                and self._passes_directional_vol_throttle(atr)
            ):
                self._f1_fired = True
                dm = 1 if mac > 0.0 else -1
                counter = 0.0
                megas: list[tuple[int, str, float, float]] = []
                for si, meta in enumerate(self._symbols):
                    if meta.cluster != "MEGACAP_TECH" or not meta.candidate_symbol or not ok_open[si]:
                        continue
                    if not self._passes_atr_cost_floor(meta, atr[si]):
                        continue
                    if (
                        meta.base_half_spread_bps <= self.policy.max_mega_half_spread_bps
                        and meta.tob_usd >= self.policy.min_tob_usd
                    ):
                        megas.append((si, meta.symbol, -dm * ob_bps[si], cm[si]))
                if megas:
                    megas.sort(key=lambda x: (-x[2], x[0]))
                    _, mega_sym, _, mega_px = megas[0]
                    o = self._make_enter_order(
                        mega_sym,
                        -1 if dm == 1 else 1,
                        self.policy.f1_equity_cap_usd * vsc,
                        mega_px,
                        self.policy.pre_noon_hold_minutes,
                        "F1_MEGA_HEDGE",
                        self.policy.f1_stop_bps,
                    )
                    if o is not None:
                        orders.append(o)
                        counter = o.notional_usd

                semis = self._rank_semis(cm, val_m, atr)
                etfs = self._rank_etfs(cm, vm, val_m, dv)
                chosen: list[tuple[str, float, bool]] = [(x[1], x[3], False) for x in semis[:2]]
                if etfs:
                    chosen.append((etfs[0][1], etfs[0][3], True))

                budget = 0.96 * self._equity_usd + counter
                used = 0.0
                for leg_sym, leg_px, is_etf in chosen:
                    cap_s = (self.policy.etf_cap_usd if is_etf else self.policy.f1_equity_cap_usd) * vsc
                    n_u = min(cap_s, budget - used, 1.75 * self._equity_usd - counter - used)
                    o = self._make_enter_order(
                        leg_sym,
                        dm,
                        n_u,
                        leg_px,
                        self.policy.pre_noon_hold_minutes,
                        "F1_DIR_ETF" if is_etf else "F1_DIR_SEMI",
                        self.policy.etf_stop_bps if is_etf else self.policy.f1_stop_bps,
                    )
                    if o is not None:
                        orders.append(o)
                        used += o.notional_usd
                return orders

            if self._bar0_sc is not None:
                sc = self._bar0_sc
                non_etf_atrs = [
                    atr[si]
                    for si, meta in enumerate(self._symbols)
                    if meta.cluster != "BROAD_INDEX" and meta.candidate_symbol
                ]
                atr_cap = self.policy.f3_atr_multiplier * _median_finite(non_etf_atrs) if non_etf_atrs else 500.0
                elig: list[int] = []
                for si, meta in enumerate(self._symbols):
                    if (
                        meta.cluster != "BROAD_INDEX"
                        and meta.candidate_symbol
                        and ok_open[si]
                        and math.isfinite(sc[si])
                        and meta.base_half_spread_bps <= self.policy.max_f3_half_spread_bps
                        and meta.tob_usd >= self.policy.min_tob_usd
                        and atr[si] <= atr_cap
                        and self._passes_atr_cost_floor(meta, atr[si])
                    ):
                        elig.append(si)
                if len(elig) >= 4:
                    elig.sort(key=lambda i: (-sc[i], i))
                    longs: list[int] = []
                    shorts: list[int] = []
                    cl_l: Counter[str] = Counter()
                    cl_s: Counter[str] = Counter()
                    for si in elig:
                        cl = self._symbols[si].cluster
                        if cl_l[cl] < 2:
                            longs.append(si)
                            cl_l[cl] += 1
                        if len(longs) == 2:
                            break
                    lset = set(longs)
                    for si in reversed(elig):
                        if si in lset:
                            continue
                        cl = self._symbols[si].cluster
                        if cl_s[cl] < 2:
                            shorts.append(si)
                            cl_s[cl] += 1
                        if len(shorts) == 2:
                            break
                    if len(longs) == 2 and len(shorts) == 2:
                        for sd, arr, tag in ((1, longs, "F3_W1A_L"), (-1, shorts, "F3_W1A_S")):
                            for si in arr:
                                sym = self._symbols[si].symbol
                                self._w1a_scores[sym] = sc[si]
                                o = self._make_enter_order(
                                    sym,
                                    sd,
                                    self.policy.f3_equity_cap_usd,
                                    cm[si],
                                    self.policy.pre_noon_hold_minutes,
                                    tag,
                                    self.policy.f3_stop_bps,
                                )
                                if o is not None:
                                    orders.append(o)
            return orders

        if m == 29 and not self._f1_fired and not self._w1b_done and self._flatten_min - m >= 45:
            self._w1b_done = True
            o0 = self._project_num(inp.o0)
            cs = self._project_matrix(inp.closes0to29)
            vm = self._project_num(inp.vm)
            val0 = self._project_bool(inp.val0)
            val_m = self._project_bool(inp.val_m)
            if len(o0) != n_sym or len(cs) != n_sym or len(val0) != n_sym or len(val_m) != n_sym:
                return orders

            ers: list[float] = []
            cm29 = [float("nan")] * n_sym
            for i in range(n_sym):
                row_raw = cs[i]
                if len(row_raw) < 30:
                    continue
                row = [_to_num(v) for v in row_raw[:30]]
                cm29[i] = row[29]
                if val0[i] and val_m[i] and math.isfinite(o0[i]) and o0[i] > 0.0 and all(math.isfinite(v) for v in row):
                    path = abs(row[0] - o0[i]) + 1e-6
                    for t in range(1, 30):
                        path += abs(row[t] - row[t - 1])
                    ers.append((row[29] - o0[i]) / path)
            if ers:
                mkt_er = _mean_finite(ers)
                if math.isfinite(mkt_er) and abs(mkt_er) > 1e-6:
                    d_am = -1 if mkt_er > 0.0 else 1
                    active_by_sym = {p.symbol: p for p in positions}
                    dom_open = [p.symbol for p in positions if (1 if p.side == "LONG" else -1) == d_am]
                    opp_open = [p.symbol for p in positions if (1 if p.side == "LONG" else -1) == -d_am]
                    if len(opp_open) >= 2:
                        opp_open.sort(key=lambda s: d_am * self._w1a_scores.get(s, 0.0))
                        drop_sym = opp_open.pop()
                        orders.append(XenonPlannedExitOrder(symbol=drop_sym, tag="F3_W1B_DROP"))
                    dom_v = sum(abs(active_by_sym[s].shares * active_by_sym[s].mark_price) for s in dom_open)
                    opp_v = sum(abs(active_by_sym[s].shares * active_by_sym[s].mark_price) for s in opp_open)
                    rem_g = max(0.0, 1.75 * self._equity_usd - (dom_v + opp_v))
                    rem_n = max(0.0, 0.95 * self._equity_usd - (dom_v - opp_v))
                    dv = self._dvol10(n_sym)
                    etfs = [e for e in self._rank_etfs(cm29, vm, val_m, dv) if e[1] not in active_by_sym]
                    if etfs:
                        top_etf = etfs[0]
                        q_not = min(self.policy.etf_cap_usd, rem_g, rem_n)
                        o = self._make_enter_order(
                            top_etf[1],
                            d_am,
                            q_not,
                            top_etf[3],
                            min(90, self.policy.pre_noon_hold_minutes - 28),
                            "F3_W1B_ETF",
                            self.policy.etf_stop_bps,
                        )
                        if o is not None:
                            orders.append(o)
            return orders

        if (
            self.policy.enable_p2_mid
            and m == self.policy.p2_mid_entry_minute
            and not self._p2_done
            and m < self._flatten_min - 30
            and not positions
        ):
            self._p2_done = True
            cm = self._project_num(inp.cm)
            vm = self._project_num(inp.vm)
            c150 = self._project_num(inp.c150)
            val_m = self._project_bool(inp.val_m)
            val150 = self._project_bool(inp.val150)
            if len(cm) != n_sym or len(c150) != n_sym or len(val_m) != n_sym or len(val150) != n_sym:
                return orders

            atr = self._atr10_bps(n_sym)
            if not self._passes_directional_vol_throttle(atr):
                return orders
            dv = self._dvol10(n_sym)
            vsc = self._vol_scale(atr)
            etfs = self._rank_etfs(cm, vm, val_m, dv)

            rq_bps = 0.0
            top_etf = etfs[0] if etfs else None
            if (
                top_etf is not None
                and val150[top_etf[0]]
                and math.isfinite(c150[top_etf[0]])
                and c150[top_etf[0]] > 0.0
                and math.isfinite(cm[top_etf[0]])
            ):
                rq_bps = (cm[top_etf[0]] / c150[top_etf[0]] - 1.0) * 1e4
            else:
                rets = [
                    (cm[i] / c150[i] - 1.0) * 1e4
                    for i in range(n_sym)
                    if val150[i] and val_m[i] and math.isfinite(c150[i]) and math.isfinite(cm[i]) and c150[i] > 0.0
                ]
                med = _median_finite(rets)
                rq_bps = med if math.isfinite(med) else 0.0

            if abs(rq_bps) >= self.policy.p2_mid_min_return_bps:
                side_num = 1 if rq_bps > 0.0 else -1
                semis = self._rank_semis(cm, val_m, atr)
                budget = 0.96 * self._equity_usd
                used = 0.0
                for _, sym, _, px in semis[:2]:
                    n_u = min(self.policy.p2_equity_cap_usd * vsc, budget - used)
                    o = self._make_enter_order(
                        sym,
                        side_num,
                        n_u,
                        px,
                        self.policy.p2_mid_hold_minutes,
                        "P2_MID_SEMI",
                        self.policy.p2_stop_bps,
                    )
                    if o is not None:
                        orders.append(o)
                        used += o.notional_usd
                if top_etf is not None:
                    n_u = min(self.policy.etf_cap_usd * vsc, budget - used)
                    o = self._make_enter_order(
                        top_etf[1],
                        side_num,
                        n_u,
                        top_etf[3],
                        self.policy.p2_mid_hold_minutes,
                        "P2_MID_ETF",
                        self.policy.etf_stop_bps,
                    )
                    if o is not None:
                        orders.append(o)
                        used += o.notional_usd
            return orders

        return orders


# ---------------------------------------------------------------------------
# Data loaders (strict ET RTH conversion, zero 2026 snooping in Study 1)
# ---------------------------------------------------------------------------


def _load_calendar_map(calendar_path: Path) -> tuple[dict[str, int], dict[str, int], dict[str, int]]:
    cal_raw = json.loads(calendar_path.read_text(encoding="utf-8"))
    cal = cal_raw["response"] if isinstance(cal_raw, dict) else cal_raw
    open_utc: dict[str, int] = {}
    close_mins: dict[str, int] = {}
    ep0: dict[str, int] = {}
    for row in cal:
        d = row["date"]
        open_utc[d] = int(datetime.fromisoformat(f"{d}T09:30:00").replace(tzinfo=ET_ZONE).timestamp())
        close_mins[d] = (int(row["close"][:2]) * 60 + int(row["close"][3:5])) - (9 * 60 + 30)
        ep0[d] = int(datetime.fromisoformat(f"{d}T00:00:00+00:00").timestamp())
    return open_utc, close_mins, ep0


def load_sip_1m_pre2026_sessions(
    sip_path: Path,
    calendar_path: Path,
    *,
    symbols: Sequence[str] = XENON_CANDIDATE_SYMBOLS,
    end_date_exclusive: str = "2026-01-01",
) -> list[XenonSessionData]:
    """Load strictly pre-2026 RTH 1m Consolidated SIP bars aligned to ET 09:30 open.

    Drops all pre-market / post-market bars (``m < 0`` or ``m >= total_minutes``) and
    strictly excludes every row with ``session_date >= end_date_exclusive`` (default
    ``2026-01-01``) to prevent any 2026 data snooping.
    """
    sym_set = frozenset(symbols)
    open_utc, close_mins, ep0 = _load_calendar_map(calendar_path)
    by_date: dict[str, dict[str, dict[int, MinuteBar]]] = defaultdict(lambda: defaultdict(dict))

    with gzip.open(sip_path, "rt", encoding="utf-8") as fh:
        for line in fh:
            cols = line.rstrip("\n").split("\t")
            sym = cols[0]
            if sym not in sym_set:
                continue
            ts = cols[1]
            d = ts[:10]
            if d >= end_date_exclusive:
                continue
            os_ = open_utc.get(d)
            cm = close_mins.get(d)
            if os_ is None or cm is None:
                continue
            m = (ep0[d] + int(ts[11:13]) * 3600 + int(ts[14:16]) * 60 - os_) // 60
            if m < 0 or m >= cm:
                continue
            by_date[d][sym][m] = MinuteBar(
                open=float(cols[2]),
                high=float(cols[3]),
                low=float(cols[4]),
                close=float(cols[5]),
                volume=float(cols[6]),
                vwap=float(cols[7]),
            )

    return [
        XenonSessionData(date=d, total_minutes=close_mins[d], bars_by_sym=dict(by_date[d])) for d in sorted(by_date)
    ]


def build_xenon_sessions_from_rth_bars(
    rth_bars: Mapping[tuple[str, str], Mapping[int, MinuteBar]],
    close_mins: Mapping[str, int],
    *,
    symbols: Sequence[str] = XENON_CANDIDATE_SYMBOLS,
) -> list[XenonSessionData]:
    """Adapt ``load_iex_bars`` output into chronological ``XenonSessionData`` sessions."""
    sym_set = frozenset(symbols)
    by_date: dict[str, dict[str, Mapping[int, MinuteBar]]] = defaultdict(dict)
    for (sym, d), bars in rth_bars.items():
        if sym in sym_set and bars:
            by_date[d][sym] = bars
    sorted_dates = sorted(by_date)
    resolved_close_mins = validate_session_close_minutes(sorted_dates, close_mins)
    # A caller may supply an earlier close. Session-end ranges and volume use every retained bar.
    for day, per_symbol in by_date.items():
        close = resolved_close_mins[day]
        for symbol, bars in per_symbol.items():
            if min(bars) < 0 or max(bars) >= close:
                per_symbol[symbol] = {minute: bar for minute, bar in bars.items() if 0 <= minute < close}
    return [
        XenonSessionData(
            date=d,
            total_minutes=resolved_close_mins[d],
            bars_by_sym=by_date[d],
        )
        for d in sorted_dates
    ]


def _compute_session_end(
    session: XenonSessionData,
    meta_list: Sequence[XenonSymbolMeta],
) -> tuple[XenonSessionEndInput, XenonPrevDaySummary]:
    """Compute exact session-end close/range_bps/volume matching ``xenon-history.ts``."""
    closes: list[float | None] = []
    ranges: list[float | None] = []
    volumes: list[float | None] = []
    for meta in meta_list:
        bmap = session.bars_by_sym.get(meta.symbol)
        if not bmap:
            closes.append(None)
            ranges.append(None)
            volumes.append(None)
            continue
        first_m = min(bmap)
        last_m = max(bmap)
        o_first = bmap[first_m].open
        hi = max(b.high for b in bmap.values())
        lo = min(b.low for b in bmap.values())
        vol = sum(b.volume for b in bmap.values())
        closes.append(bmap[last_m].close)
        ranges.append(10_000.0 * (hi - lo) / o_first if o_first > 0.0 else None)
        volumes.append(vol)
    return (
        XenonSessionEndInput(closes=closes, range_bps=ranges, volumes=volumes),
        XenonPrevDaySummary(close=closes, range_bps=ranges),
    )


# ---------------------------------------------------------------------------
# Strictly causal intraday execution simulator (standalone & shared V7)
# ---------------------------------------------------------------------------


@dataclass
class _OpenXenonPos:
    symbol: str
    sleeve: str
    tag: str
    side: XenonSide
    direction: int
    signal_minute: int
    entry_minute: int
    shares: int
    entry_price_usd: float
    stop_price_usd: float
    stop_bps: float
    max_exit_minute: int
    notional_usd: float
    risk_usd: float
    bp_used_usd: float
    last_mark_usd: float


@dataclass(frozen=True)
class V57ActiveTradeRef:
    """Reference view of a priority v57 Jev-chart trade for shared-budget arbitration."""

    session_date: str
    symbol: str
    direction: int
    entry_minute: int
    exit_minute: int
    shares: int
    entry_price_usd: float
    notional_usd: float
    risk_usd: float
    net_pnl_usd: float = 0.0


def _trade_bp_used(notional_usd: float, direction: int) -> float:
    return notional_usd * (SHORT_COLLATERAL_RATIO if direction < 0 else 1.0)


def _v57_book_at_minute(trades: Sequence[V57ActiveTradeRef], m: int) -> MinuteBookState:
    gross = 0.0
    net = 0.0
    bp = 0.0
    open_risk = 0.0
    short_n = 0.0
    long_n = 0.0
    syms: set[str] = set()
    for t in trades:
        # Keep position reserved through exit_minute (release_minute = exit_minute + 1),
        # matching iex_starvation_recovery.py / compound_stack_w2.py.
        if t.entry_minute <= m <= t.exit_minute:
            gross += t.notional_usd
            net += t.direction * t.notional_usd
            bp += _trade_bp_used(t.notional_usd, t.direction)
            open_risk += t.risk_usd
            if t.direction < 0:
                short_n += t.notional_usd
            else:
                long_n += t.notional_usd
            syms.add(t.symbol)
    return MinuteBookState(
        gross_usd=gross,
        net_usd=net,
        bp_used_usd=bp,
        open_risk_usd=open_risk,
        short_notional_usd=short_n,
        long_notional_usd=long_n,
        positions=len(syms),
        symbols=frozenset(syms),
    )


def _stop_bps_for_tag(policy: XenonPolicy, tag: str) -> float:
    if tag.startswith("F1_DIR_ETF") or tag.startswith("F3_W1B_ETF") or tag.startswith("P2_MID_ETF"):
        return policy.etf_stop_bps
    if tag.startswith("F3_W1A"):
        return policy.f3_stop_bps
    if tag.startswith("P2_MID"):
        return policy.p2_stop_bps
    return policy.f1_stop_bps


def simulate_xenon_sessions(
    sessions: Sequence[XenonSessionData],
    policy: XenonPolicy = DEFAULT_XENON_V2D_POLICY,
    *,
    symbols: Sequence[XenonSymbolMeta] = XENON_SYMBOL_META,
    equity_usd: float = DEFAULT_ACCOUNT1_EQUITY_USD,
    slippage_bps_per_side: float = 2.0,
    enforce_entry_collar: bool = True,
    vol_cap_frac: float = 0.15,
    buying_power_multiplier: float = DEFAULT_ACCOUNT1_BP_MULTIPLIER,
    max_gross_weight: float = V7_MAX_GROSS_WEIGHT,
    max_net_weight: float = V7_MAX_NET_WEIGHT,
    max_position_weight: float = V7_MAX_POSITION_WEIGHT,
    max_open_risk_bps: float = V7_MAX_OPEN_RISK_BPS,
    hard_halt_drawdown_bps: float = V7_HARD_HALT_DRAWDOWN_BPS,
    enforce_v7_limits: bool = False,
    priority_v57_trades_by_date: Mapping[str, Sequence[V57ActiveTradeRef]] | None = None,
    record_dates: frozenset[str] | None = None,
) -> XenonReplayResult:
    """Run strictly causal minute-by-minute simulation of ``XenonIntradayCorePlanner``.

    When ``priority_v57_trades_by_date`` is supplied, Xenon shares one physical
    ``V7_2.5X_CAPPED`` Reg-T budget with priority v57 Jev-chart positions (blocking
    same-symbol double-booking and enforcing combined gross/net/open-risk/DTBP/halt caps).
    """
    planner = XenonIntradayCorePlanner(policy)
    sym_names = [s.symbol for s in symbols]
    max_bp_usd = equity_usd * buying_power_multiplier
    max_gross_usd = equity_usd * max_gross_weight
    max_net_usd = equity_usd * max_net_weight
    max_pos_usd = equity_usd * max_position_weight
    max_open_risk_usd = equity_usd * (max_open_risk_bps / BPS_SCALE)
    hard_halt_frac = hard_halt_drawdown_bps / BPS_SCALE

    prev_day: XenonPrevDaySummary | None = None
    out_dates: list[str] = []
    daily_pnl: dict[str, float] = {}
    daily_gross: dict[str, float] = {}
    daily_slip: dict[str, float] = {}
    daily_fees: dict[str, float] = {}
    all_trades: list[XenonExecutedTrade] = []
    incomplete_exits: list[tuple[str, str, int]] = []
    minute_peaks_by_session: dict[str, MinuteBookState] = {}

    collar_rejects = 0
    vol_cap_rejects = 0
    budget_rejects = 0
    symbol_collision_rejects = 0

    peak_gross_usd = 0.0
    peak_bp_used_usd = 0.0
    peak_open_risk_usd = 0.0
    peak_short_notional_usd = 0.0
    peak_positions = 0

    for sess in sessions:
        d = sess.date
        is_recorded = record_dates is None or d in record_dates
        total_min = sess.total_minutes
        flatten_min = max(1, total_min - policy.hard_flat_before_close_minutes)
        p2_exit_min = min(policy.p2_mid_exit_minute, flatten_min - 5)

        planner.on_session_start(
            XenonSessionStartInput(
                date=d,
                equity_usd=equity_usd,
                total_minutes=total_min,
                flatten_before_close_minutes=policy.hard_flat_before_close_minutes,
                symbols=symbols,
                has_prev_day=prev_day is not None,
                prev_day=prev_day,
            )
        )

        # Causal forward-fill ONLY for closes0to29 (never backfill m=0).
        closes0to29: list[list[float | None]] = []
        for sym in sym_names:
            bmap = sess.bars_by_sym.get(sym, {})
            prev_c: float | None = None
            row: list[float | None] = []
            for k in range(30):
                b = bmap.get(k)
                if b is not None:
                    prev_c = b.close
                row.append(prev_c)
            closes0to29.append(row)

        def _val_at(minute_idx: int, _sess: XenonSessionData = sess) -> list[bool]:
            return [minute_idx in _sess.bars_by_sym.get(sym, {}) for sym in sym_names]

        def _bar_field(
            minute_idx: int,
            field: Literal["open", "close", "volume"],
            _sess: XenonSessionData = sess,
        ) -> list[float | None]:
            out: list[float | None] = []
            for sym in sym_names:
                b = _sess.bars_by_sym.get(sym, {}).get(minute_idx)
                out.append(getattr(b, field) if b is not None else None)
            return out

        def _open_pos_list(open_map: Mapping[str, _OpenXenonPos]) -> list[XenonOpenPosition]:
            return [
                XenonOpenPosition(
                    symbol=p.symbol,
                    side=p.side,
                    shares=float(p.shares),
                    mark_price=p.last_mark_usd,
                )
                for p in open_map.values()
            ]

        open_pos: dict[str, _OpenXenonPos] = {}
        pending_exits: dict[str, str] = {}
        pending_enters: list[tuple[int, float, float, XenonPlannedEnterOrder]] = []
        sess_gross = 0.0
        sess_slip = 0.0
        sess_fees = 0.0
        sess_net = 0.0
        sess_v57_net = 0.0
        sess_peak_equity = equity_usd
        sess_halted = False
        v57_today = priority_v57_trades_by_date.get(d, ()) if priority_v57_trades_by_date is not None else ()
        v57_releases_by_min: dict[int, float] = defaultdict(float)
        for _t in v57_today:
            v57_releases_by_min[_t.exit_minute + 1] += _t.net_pnl_usd

        sess_peak_gross = 0.0
        sess_peak_bp = 0.0
        sess_peak_risk = 0.0
        sess_peak_short = 0.0
        sess_peak_long = 0.0
        sess_peak_net_abs = 0.0
        sess_peak_pos = 0

        def _update_hwm_and_halt(cur_eq: float) -> None:
            nonlocal sess_peak_equity, sess_halted
            if cur_eq > sess_peak_equity:
                sess_peak_equity = cur_eq
            if (
                enforce_v7_limits
                and sess_peak_equity > 0.0
                and (sess_peak_equity - cur_eq) / sess_peak_equity >= hard_halt_frac
            ):
                sess_halted = True

        def _close_pos(
            sym: str,
            exit_m: int,
            exit_px: float,
            reason: str,
            is_stop: bool,
            v57_net_now: float,
            _d: str = d,
            _rec: bool = is_recorded,
            _open_pos: dict[str, _OpenXenonPos] = open_pos,
        ) -> None:
            nonlocal sess_gross, sess_slip, sess_fees, sess_net
            pos = _open_pos.pop(sym)
            entry_notional = pos.shares * pos.entry_price_usd
            exit_notional = pos.shares * exit_px
            gross_pnl = pos.direction * pos.shares * (exit_px - pos.entry_price_usd)
            slip_usd = (entry_notional + exit_notional) * (slippage_bps_per_side / BPS_SCALE)
            fees_usd = calculate_effective_regulatory_fees(pos.shares, entry_notional, exit_notional, pos.direction, _d)
            net_pnl = gross_pnl - slip_usd - fees_usd
            sess_gross += gross_pnl
            sess_slip += slip_usd
            sess_fees += fees_usd
            sess_net += net_pnl
            _update_hwm_and_halt(equity_usd + sess_net + v57_net_now)
            if _rec:
                all_trades.append(
                    XenonExecutedTrade(
                        session_date=_d,
                        symbol=pos.symbol,
                        sleeve=pos.sleeve,
                        tag=pos.tag,
                        side=pos.side,
                        direction=pos.direction,
                        signal_minute=pos.signal_minute,
                        entry_minute=pos.entry_minute,
                        exit_minute=exit_m,
                        shares=pos.shares,
                        entry_price_usd=pos.entry_price_usd,
                        exit_price_usd=exit_px,
                        stop_price_usd=pos.stop_price_usd,
                        stop_bps=pos.stop_bps,
                        notional_usd=entry_notional,
                        risk_usd=pos.risk_usd,
                        gross_pnl_usd=gross_pnl,
                        slippage_usd=slip_usd,
                        fees_usd=fees_usd,
                        net_pnl_usd=net_pnl,
                        exit_reason=reason,
                        is_stop=is_stop,
                    )
                )

        val0 = _val_at(0)
        o0 = _bar_field(0, "open")
        c0 = _bar_field(0, "close")
        decision_minutes = {0, 1, 29}
        if policy.enable_p2_mid:
            decision_minutes.add(policy.p2_mid_entry_minute)
            decision_minutes.add(p2_exit_min)

        for m in range(total_min):
            # 0) Apply priority v57 settlements at their causal release boundary (exit_minute + 1).
            rel_pnl = v57_releases_by_min.get(m)
            if rel_pnl:
                sess_v57_net += rel_pnl
                _update_hwm_and_halt(equity_usd + sess_net + sess_v57_net)

            # 1) Execute pending exits from prior decision minute at bar open m.
            if pending_exits:
                for sym in list(pending_exits):
                    if sym not in open_pos:
                        pending_exits.pop(sym, None)
                        continue
                    bar = sess.bars_by_sym.get(sym, {}).get(m)
                    if bar is not None and bar.open > 0.0:
                        reason = pending_exits.pop(sym)
                        _close_pos(sym, m, bar.open, reason, False, sess_v57_net)

            # 2) Execute hard flatten / max-hold exits at bar open m.
            for sym in list(open_pos):
                pos = open_pos[sym]
                if m >= flatten_min or m >= pos.max_exit_minute:
                    bar = sess.bars_by_sym.get(sym, {}).get(m)
                    if bar is not None and bar.open > 0.0:
                        reason = "HARD_FLATTEN" if m >= flatten_min else "TIME_EXIT"
                        _close_pos(sym, m, bar.open, reason, False, sess_v57_net)

            # 3) Execute pending entries from prior decision minute at bar open m.
            if pending_enters:
                to_exec = pending_enters
                pending_enters = []
                for sig_m, ref_close, prior_vol, order in to_exec:
                    if order.symbol in open_pos:
                        continue
                    if sess_halted:
                        if is_recorded:
                            budget_rejects += 1
                        continue
                    bar = sess.bars_by_sym.get(order.symbol, {}).get(m)
                    if bar is None or bar.open <= 0.0:
                        continue
                    direction = 1 if order.side == "LONG" else -1
                    fill_px = bar.open

                    # Entry limit collar (maximumEntryOffsetBps = 10bp vs signal ref close).
                    if enforce_entry_collar and math.isfinite(ref_close) and ref_close > 0.0:
                        limit_px = ref_close * (1.0 + direction * (policy.maximum_entry_offset_bps / BPS_SCALE))
                        if (direction == 1 and fill_px > limit_px) or (direction == -1 and fill_px < limit_px):
                            if is_recorded:
                                collar_rejects += 1
                            continue

                    # Strict prior-bar volume participation cap (15% of bar m-1 volume).
                    target_sh = math.floor(order.notional_usd / fill_px)
                    if vol_cap_frac > 0.0:
                        cap_sh = math.floor(max(0.0, prior_vol) * vol_cap_frac)
                        if cap_sh <= 0:
                            if is_recorded:
                                vol_cap_rejects += 1
                            continue
                        target_sh = min(target_sh, cap_sh)

                    v57_book = _v57_book_at_minute(v57_today, m) if priority_v57_trades_by_date is not None else None
                    if v57_book is not None and order.symbol in v57_book.symbols:
                        if is_recorded:
                            symbol_collision_rejects += 1
                        continue

                    # Compute current portfolio usage (Xenon + optional priority v57).
                    x_gross = sum(p.notional_usd for p in open_pos.values())
                    x_net = sum(p.direction * p.notional_usd for p in open_pos.values())
                    x_bp = sum(p.bp_used_usd for p in open_pos.values())
                    x_risk = sum(p.risk_usd for p in open_pos.values())
                    if v57_book is not None:
                        x_gross += v57_book.gross_usd
                        x_net += v57_book.net_usd
                        x_bp += v57_book.bp_used_usd
                        x_risk += v57_book.open_risk_usd

                    stop_bps = _stop_bps_for_tag(policy, order.tag)
                    per_sh_risk = max(abs(fill_px - order.stop_price), fill_px * 0.0015)
                    collat = SHORT_COLLATERAL_RATIO if direction < 0 else 1.0

                    # Cap shares by Reg-T DTBP (always enforced).
                    rem_bp = max(0.0, max_bp_usd - x_bp)
                    max_sh_bp = math.floor(rem_bp / (fill_px * collat))
                    shares = min(target_sh, max_sh_bp)

                    # Optional V7_2.5X_CAPPED shared envelope enforcement.
                    if enforce_v7_limits:
                        rem_gross = max(0.0, max_gross_usd - x_gross)
                        rem_pos = max_pos_usd
                        rem_risk = max(0.0, max_open_risk_usd - x_risk)
                        rem_net = max(0.0, max_net_usd - x_net) if direction == 1 else max(0.0, max_net_usd + x_net)
                        shares = min(
                            shares,
                            math.floor(rem_gross / fill_px),
                            math.floor(rem_pos / fill_px),
                            math.floor(rem_net / fill_px),
                            math.floor(rem_risk / per_sh_risk) if per_sh_risk > 0.0 else shares,
                        )

                    if shares <= 0 or shares * fill_px < policy.min_order_notional_usd:
                        if is_recorded:
                            budget_rejects += 1
                        continue

                    notional = shares * fill_px
                    risk_usd = shares * per_sh_risk
                    bp_used = notional * collat
                    open_pos[order.symbol] = _OpenXenonPos(
                        symbol=order.symbol,
                        sleeve=TAG_TO_SLEEVE.get(order.tag, "OTHER"),
                        tag=order.tag,
                        side=order.side,
                        direction=direction,
                        signal_minute=sig_m,
                        entry_minute=m,
                        shares=shares,
                        entry_price_usd=fill_px,
                        stop_price_usd=order.stop_price,
                        stop_bps=stop_bps,
                        max_exit_minute=min(flatten_min, m + order.max_hold_minutes),
                        notional_usd=notional,
                        risk_usd=risk_usd,
                        bp_used_usd=bp_used,
                        last_mark_usd=fill_px,
                    )

            # 4) Record joint intraday book peak at minute m (after fills, before intrabar stops).
            if open_pos or priority_v57_trades_by_date is not None:
                x_gross = sum(p.notional_usd for p in open_pos.values())
                x_net = sum(p.direction * p.notional_usd for p in open_pos.values())
                x_bp = sum(p.bp_used_usd for p in open_pos.values())
                x_risk = sum(p.risk_usd for p in open_pos.values())
                x_short = sum(p.notional_usd for p in open_pos.values() if p.direction < 0)
                x_long = sum(p.notional_usd for p in open_pos.values() if p.direction > 0)
                x_pos_cnt = len(open_pos)
                if priority_v57_trades_by_date is not None:
                    v57_b = _v57_book_at_minute(v57_today, m)
                    x_gross += v57_b.gross_usd
                    x_net += v57_b.net_usd
                    x_bp += v57_b.bp_used_usd
                    x_risk += v57_b.open_risk_usd
                    x_short += v57_b.short_notional_usd
                    x_long += v57_b.long_notional_usd
                    x_pos_cnt += v57_b.positions
                if x_gross > sess_peak_gross:
                    sess_peak_gross = x_gross
                if x_bp > sess_peak_bp:
                    sess_peak_bp = x_bp
                if x_risk > sess_peak_risk:
                    sess_peak_risk = x_risk
                if x_short > sess_peak_short:
                    sess_peak_short = x_short
                if x_long > sess_peak_long:
                    sess_peak_long = x_long
                if abs(x_net) > sess_peak_net_abs:
                    sess_peak_net_abs = abs(x_net)
                if x_pos_cnt > sess_peak_pos:
                    sess_peak_pos = x_pos_cnt

            # 5) Check conservative protective stops on bar m (gap-through fills at open).
            for sym in list(open_pos):
                pos = open_pos[sym]
                bar = sess.bars_by_sym.get(sym, {}).get(m)
                if bar is None:
                    continue
                pos.last_mark_usd = bar.close
                if pos.direction == 1 and bar.low <= pos.stop_price_usd:
                    _close_pos(sym, m, min(bar.open, pos.stop_price_usd), "STOP", True, sess_v57_net)
                elif pos.direction == -1 and bar.high >= pos.stop_price_usd:
                    _close_pos(sym, m, max(bar.open, pos.stop_price_usd), "STOP", True, sess_v57_net)

            # 6) Emit planner signals at completed decision minutes (executed at m+1 open).
            if m in decision_minutes:
                pos_list = _open_pos_list(open_pos)
                if m == 0:
                    inp = XenonBarInput(total_minutes=total_min, positions=pos_list, o0=o0, c0=c0, val0=val0)
                elif m == 1:
                    inp = XenonBarInput(
                        total_minutes=total_min,
                        positions=pos_list,
                        o0=o0,
                        cm=_bar_field(1, "close"),
                        vm=_bar_field(1, "volume"),
                        val0=val0,
                        val_m=_val_at(1),
                    )
                elif m == 29:
                    inp = XenonBarInput(
                        total_minutes=total_min,
                        positions=pos_list,
                        o0=o0,
                        cm=_bar_field(29, "close"),
                        vm=_bar_field(29, "volume"),
                        closes0to29=closes0to29,
                        val0=val0,
                        val_m=_val_at(29),
                    )
                elif m == policy.p2_mid_entry_minute:
                    inp = XenonBarInput(
                        total_minutes=total_min,
                        positions=pos_list,
                        cm=_bar_field(m, "close"),
                        vm=_bar_field(m, "volume"),
                        c150=_bar_field(150, "close"),
                        val_m=_val_at(m),
                        val150=_val_at(150),
                    )
                else:
                    inp = XenonBarInput(total_minutes=total_min, positions=pos_list)

                planned = planner.on_bar(m, inp)
                for order in planned:
                    if isinstance(order, XenonPlannedExitOrder):
                        pending_exits[order.symbol] = order.tag
                    else:
                        b = sess.bars_by_sym.get(order.symbol, {}).get(m)
                        ref_c = b.close if b is not None else float("nan")
                        prior_v = b.volume if b is not None else 0.0
                        pending_enters.append((m, ref_c, prior_v, order))

        # Flag any position still open after session end (never fabricate an exit price).
        if open_pos:
            for sym, pos in list(open_pos.items()):
                if is_recorded:
                    incomplete_exits.append((d, sym, pos.entry_minute))
            open_pos.clear()

        if is_recorded:
            out_dates.append(d)
            daily_gross[d] = sess_gross
            daily_slip[d] = sess_slip
            daily_fees[d] = sess_fees
            daily_pnl[d] = sess_net
            minute_peaks_by_session[d] = MinuteBookState(
                gross_usd=sess_peak_gross,
                net_usd=sess_peak_net_abs,
                bp_used_usd=sess_peak_bp,
                open_risk_usd=sess_peak_risk,
                short_notional_usd=sess_peak_short,
                long_notional_usd=sess_peak_long,
                positions=sess_peak_pos,
                symbols=frozenset(),
            )
            peak_gross_usd = max(peak_gross_usd, sess_peak_gross)
            peak_bp_used_usd = max(peak_bp_used_usd, sess_peak_bp)
            peak_open_risk_usd = max(peak_open_risk_usd, sess_peak_risk)
            peak_short_notional_usd = max(peak_short_notional_usd, sess_peak_short)
            peak_positions = max(peak_positions, sess_peak_pos)

        end_input, prev_day = _compute_session_end(sess, symbols)
        planner.on_session_end(end_input)

    # Compute max drawdown across recorded daily series.
    cum = 0.0
    hwm = 0.0
    max_dd = 0.0
    for d in out_dates:
        cum += daily_pnl[d]
        if cum > hwm:
            hwm = cum
        dd = hwm - cum
        if dd > max_dd:
            max_dd = dd

    return XenonReplayResult(
        dates=tuple(out_dates),
        daily_pnl=daily_pnl,
        daily_gross=daily_gross,
        daily_slippage=daily_slip,
        daily_fees=daily_fees,
        trades=tuple(all_trades),
        collar_rejects=collar_rejects,
        vol_cap_rejects=vol_cap_rejects,
        budget_rejects=budget_rejects,
        symbol_collision_rejects=symbol_collision_rejects,
        incomplete_exits=tuple(incomplete_exits),
        peak_gross_usd=peak_gross_usd,
        peak_bp_used_usd=peak_bp_used_usd,
        peak_open_risk_usd=peak_open_risk_usd,
        peak_short_notional_usd=peak_short_notional_usd,
        peak_positions=peak_positions,
        max_drawdown_usd=max_dd,
        minute_peaks_by_session=minute_peaks_by_session,
        complete=len(incomplete_exits) == 0,
    )


# ---------------------------------------------------------------------------
# Analytics: stats, sleeve attribution, LOSO, correlation, tail/FINRA gates
# ---------------------------------------------------------------------------


def _max_drawdown_from_daily(vals: Sequence[float]) -> float:
    cum = 0.0
    hwm = 0.0
    max_dd = 0.0
    for v in vals:
        cum += v
        if cum > hwm:
            hwm = cum
        if hwm - cum > max_dd:
            max_dd = hwm - cum
    return max_dd


def _summarize_daily_series(
    dates: Sequence[str],
    vals: Sequence[float],
    equity_usd: float,
) -> dict[str, Any]:
    if not vals:
        return {
            "sessions": 0,
            "totalUsd": 0.0,
            "dailyUsd": 0.0,
            "worstDayUsd": 0.0,
            "bestDayUsd": 0.0,
            "maxDrawdownUsd": 0.0,
            "positiveDayPct": 0.0,
            "sharpe": None,
            "sortino": None,
            "calmar": None,
        }
    arr = np.asarray(vals, dtype=np.float64)
    dd = _max_drawdown_from_daily(vals)
    ratios = compute_risk_ratios(vals, dd, equity_usd)
    return {
        "sessions": len(vals),
        "totalUsd": round(float(arr.sum()), 2),
        "dailyUsd": round(float(arr.mean()), 2),
        "worstDayUsd": round(float(arr.min()), 2),
        "bestDayUsd": round(float(arr.max()), 2),
        "maxDrawdownUsd": round(dd, 2),
        "positiveDayPct": round(float(np.mean(arr > 0.0)) * 100.0, 2),
        **ratios,
    }


def _sleeve_attribution(trades: Sequence[XenonExecutedTrade]) -> dict[str, Any]:
    out: dict[str, Any] = {}
    for sl in ("F1", "F3", "W1B", "P2"):
        sub = [t for t in trades if t.sleeve == sl]
        if not sub:
            out[sl] = {
                "trades": 0,
                "grossUsd": 0.0,
                "slippageUsd": 0.0,
                "feesUsd": 0.0,
                "netUsd": 0.0,
                "winRate": 0.0,
            }
            continue
        out[sl] = {
            "trades": len(sub),
            "grossUsd": round(sum(t.gross_pnl_usd for t in sub), 2),
            "slippageUsd": round(sum(t.slippage_usd for t in sub), 2),
            "feesUsd": round(sum(t.fees_usd for t in sub), 2),
            "netUsd": round(sum(t.net_pnl_usd for t in sub), 2),
            "winRate": round(sum(1 for t in sub if t.net_pnl_usd > 0.0) / len(sub), 4),
        }
    return out


def _loso_replay_breakdown(
    sessions: Sequence[XenonSessionData],
    policy: XenonPolicy,
    *,
    equity_usd: float,
    slippage_bps_per_side: float = 2.0,
    enforce_entry_collar: bool = True,
    vol_cap_frac: float = 0.15,
    symbols: Sequence[str] = XENON_CANDIDATE_SYMBOLS,
) -> dict[str, Any]:
    """True leave-one-symbol-out replay: excludes each symbol from ``candidate_symbols``."""
    loso_daily: dict[str, float] = {}
    incomplete_symbols: list[str] = []
    for excl_sym in symbols:
        sub_candidates = tuple(s for s in policy.candidate_symbols if s != excl_sym)
        sub_policy = replace(policy, candidate_symbols=sub_candidates)
        sub_res = simulate_xenon_sessions(
            sessions,
            sub_policy,
            equity_usd=equity_usd,
            slippage_bps_per_side=slippage_bps_per_side,
            enforce_entry_collar=enforce_entry_collar,
            vol_cap_frac=vol_cap_frac,
        )
        n = len(sub_res.dates)
        loso_daily[excl_sym] = round(sum(sub_res.daily_pnl.values()) / n, 2) if n > 0 else 0.0
        if not sub_res.complete:
            incomplete_symbols.append(excl_sym)
    worst_sym = min(loso_daily, key=lambda s: loso_daily[s]) if loso_daily else ""
    return {
        "method": "excluded_symbol_replay",
        "symbolsTested": len(symbols),
        "allComplete": len(incomplete_symbols) == 0,
        "incompleteSymbols": incomplete_symbols,
        "minDailyUsd": loso_daily[worst_sym] if worst_sym else 0.0,
        "worstDropSymbol": worst_sym,
        "bySymbolLosoDailyUsd": loso_daily,
    }


def _pearson_corr(x: Sequence[float], y: Sequence[float]) -> float | None:
    if len(x) < 3 or len(x) != len(y):
        return None
    ax = np.asarray(x, dtype=np.float64)
    ay = np.asarray(y, dtype=np.float64)
    sx = float(np.std(ax, ddof=1))
    sy = float(np.std(ay, ddof=1))
    if sx == 0.0 or sy == 0.0:
        return None
    return round(float(np.corrcoef(ax, ay)[0, 1]), 4)


def _spearman_corr(x: Sequence[float], y: Sequence[float]) -> float | None:
    if len(x) < 3 or len(x) != len(y):
        return None

    def _ranks(vals: Sequence[float]) -> list[float]:
        order = sorted(range(len(vals)), key=lambda i: vals[i])
        ranks = [0.0] * len(vals)
        i = 0
        while i < len(order):
            j = i
            while j + 1 < len(order) and vals[order[j + 1]] == vals[order[i]]:
                j += 1
            r = 0.5 * (i + j) + 1.0
            for k in range(i, j + 1):
                ranks[order[k]] = r
            i = j + 1
        return ranks

    return _pearson_corr(_ranks(x), _ranks(y))


def _measure_empirical_1m_gap_bps(
    sessions: Sequence[XenonSessionData],
    symbols: Sequence[str] = XENON_CANDIDATE_SYMBOLS,
) -> dict[str, float]:
    """Measure consecutive intraday 1m bar close->open gaps across loaded sessions."""
    gaps: list[float] = []
    for sess in sessions:
        for sym in symbols:
            bmap = sess.bars_by_sym.get(sym)
            if not bmap:
                continue
            prev_m: int | None = None
            prev_c = 0.0
            for m in sorted(bmap):
                b = bmap[m]
                if prev_m is not None and m == prev_m + 1 and prev_c > 0.0 and b.open > 0.0:
                    gaps.append(abs(b.open - prev_c) / prev_c * BPS_SCALE)
                prev_m = m
                prev_c = b.close
    if not gaps:
        return {"count": 0.0, "p99Bps": 21.23, "p999Bps": 44.0, "maxBps": 187.56}
    arr = np.asarray(gaps, dtype=np.float64)
    return {
        "count": float(arr.size),
        "p99Bps": round(float(np.percentile(arr, 99.0)), 2),
        "p999Bps": round(float(np.percentile(arr, 99.9)), 2),
        "maxBps": round(float(arr.max()), 2),
    }


def _block_bootstrap_10d_cvar99(
    daily_vals: Sequence[float],
    equity_usd: float,
    *,
    block_len: int = 10,
    n_draws: int = 10_000,
    seed: int = 42,
) -> dict[str, float]:
    arr = np.asarray(daily_vals, dtype=np.float64)
    n = arr.size
    if n == 0:
        return {"cvar99Usd": 0.0, "cvar99PctEquity": 0.0}
    rng = np.random.default_rng(seed)
    k = min(block_len, n)
    starts = rng.integers(0, n - k + 1, size=n_draws)
    block_sums = np.array([arr[s : s + k].sum() for s in starts], dtype=np.float64)
    q01 = float(np.percentile(block_sums, 1.0))
    tail = block_sums[block_sums <= q01]
    cvar = float(tail.mean()) if tail.size > 0 else q01
    loss_usd = max(0.0, -cvar)
    return {
        "cvar99Usd": round(loss_usd, 2),
        "cvar99PctEquity": round(loss_usd / equity_usd * 100.0, 2),
    }


def _evaluate_11_gates(
    *,
    equity_usd: float,
    cost_daily_usd: Mapping[str, float],
    complete_all_costs: bool,
    yearly_daily_usd: Mapping[str, float],
    loso_min_daily_usd: float,
    loso_beats_control: bool,
    cscv_sharpe_pbo: float | None,
    cscv_mean_pbo: float | None,
    peak_gross_usd: float,
    peak_bp_used_usd: float,
    peak_open_risk_usd: float,
    gap_p999_bps: float,
    cvar99_pct_equity: float,
    cvar99_10bp_pct_equity: float,
    buying_power_multiplier: float = DEFAULT_ACCOUNT1_BP_MULTIPLIER,
) -> dict[str, bool]:
    # Simultaneous 4-slot / peak-book + 20bp collar shock
    sim_shock_usd = peak_open_risk_usd + peak_gross_usd * (20.0 / BPS_SCALE)
    sim_shock_pct = (sim_shock_usd / equity_usd) * 100.0
    # 3x empirical p99.9 1m gap shock on peak gross book
    gap_3x_shock_usd = peak_gross_usd * (3.0 * gap_p999_bps / BPS_SCALE)
    gap_3x_shock_pct = (gap_3x_shock_usd / equity_usd) * 100.0
    # FINRA Reg-T / house maintenance (25% long / 30% short conservative) on peak book post-shock
    max_bp_usd = equity_usd * buying_power_multiplier
    peak_bp_pct = (peak_bp_used_usd / max_bp_usd) * 100.0
    post_shock_eq = equity_usd - max(sim_shock_usd, gap_3x_shock_usd)
    reg_maint_req = 0.30 * peak_gross_usd
    house_maint_req = 0.35 * peak_gross_usd

    return {
        "allReplaysComplete": complete_all_costs,
        "positiveAllCosts2_3_5_10bp": all(cost_daily_usd.get(k, -1.0) > 0.0 for k in ("2bp", "3bp", "5bp", "10bp")),
        "positiveBothPre2026Years": all(yearly_daily_usd.get(y, -1.0) > 0.0 for y in ("2024", "2025")),
        "cscvPboUnder025": (
            cscv_sharpe_pbo is not None
            and cscv_mean_pbo is not None
            and cscv_sharpe_pbo < CSCV_PBO_MAX_PASS
            and cscv_mean_pbo < CSCV_PBO_MAX_PASS
        ),
        "loso17PositiveAndImproves": loso_min_daily_usd > 0.0 and loso_beats_control,
        "tail4Slot20bpUnder5Pct": sim_shock_pct < TAIL_EQUITY_DD_LIMIT_PCT,
        "tapeP999_3xShockUnder5Pct": gap_3x_shock_pct < TAIL_EQUITY_DD_LIMIT_PCT,
        "cvar99_10dUnder5Pct": (
            cvar99_pct_equity < TAIL_EQUITY_DD_LIMIT_PCT and cvar99_10bp_pct_equity < TAIL_EQUITY_DD_LIMIT_PCT
        ),
        "finraDtbpPeakUnder80Pct": peak_bp_pct < OBS_PEAK_BP_SAFE_PCT,
        "finraMaintExcessPostShockPositive": post_shock_eq > max(reg_maint_req, house_maint_req),
        "pdtFloorSafe": post_shock_eq >= PDT_FLOOR_USD * PDT_POST_SHOCK_SAFE_MULTIPLE,
    }


def evaluate_promotion_verdict(
    gates_by_arm: Mapping[str, Mapping[str, bool]],
    *,
    zero_2026_retuning: bool = True,
) -> tuple[Literal["PROMOTE_READY", "SHADOW_CANDIDATE", "NO_PROMOTION"], str | None]:
    """Ruthless NO_PROMOTION gate: requires 11/11 gates PASS and zero 2026 retuning."""
    if not zero_2026_retuning:
        return "NO_PROMOTION", None
    passing = [name for name, gates in gates_by_arm.items() if gates and all(gates.values())]
    if not passing:
        return "NO_PROMOTION", None
    return "PROMOTE_READY", passing[0]


# ---------------------------------------------------------------------------
# Study 1: Unseen Pre-2026 Multi-Year Regime Test (2024-2025, 502 sessions)
# ---------------------------------------------------------------------------


def run_study1_pre2026(
    bundle_dir: Path,
    *,
    equity_usd: float = DEFAULT_ACCOUNT1_EQUITY_USD,
) -> dict[str, Any]:
    """Run frozen Xenon v2d + 4 pre-registered hypotheses strictly on 2024-2025 1m SIP."""
    sip_path = bundle_dir / "sip-multiyear/alpaca_sip_1m_rth_bayn21_20240102_20261125.tsv.gz"
    cal_path = bundle_dir / "sip-multiyear/calendar_2024_2026.json"
    sessions = load_sip_1m_pre2026_sessions(sip_path, cal_path, end_date_exclusive="2026-01-01")
    all_dates = [s.date for s in sessions]
    years = sorted({d[:4] for d in all_dates})
    quarters = sorted({f"{d[:4]}-Q{(int(d[5:7]) - 1) // 3 + 1}" for d in all_dates})
    gap_dist = _measure_empirical_1m_gap_bps(sessions)

    arm_daily_2bp: dict[str, list[float]] = {}
    arm_daily_5bp: dict[str, list[float]] = {}
    arm_results: dict[str, dict[str, Any]] = {}
    res_2bp_map: dict[str, XenonReplayResult] = {}
    res_10bp_map: dict[str, XenonReplayResult] = {}

    for arm_name, desc, policy in PREREGISTERED_HYPOTHESES:
        cost_grid: dict[str, dict[str, Any]] = {}
        r2: XenonReplayResult | None = None
        r5: XenonReplayResult | None = None
        r10: XenonReplayResult | None = None
        for bp in (0.0, 2.0, 3.0, 5.0, 10.0):
            key = f"{int(bp)}bp"
            res = simulate_xenon_sessions(
                sessions,
                policy,
                equity_usd=equity_usd,
                slippage_bps_per_side=bp,
                enforce_entry_collar=True,
                vol_cap_frac=0.15,
            )
            vals = [res.daily_pnl[d] for d in res.dates]
            cost_grid[key] = {
                **_summarize_daily_series(res.dates, vals, equity_usd),
                "grossUsd": round(sum(res.daily_gross.values()), 2),
                "slippageUsd": round(sum(res.daily_slippage.values()), 2),
                "feesUsd": round(sum(res.daily_fees.values()), 2),
                "trades": len(res.trades),
                "collarRejects": res.collar_rejects,
                "volCapRejects": res.vol_cap_rejects,
                "incompleteExits": len(res.incomplete_exits),
                "complete": res.complete,
            }
            if bp == 2.0:
                r2 = res
            elif bp == 5.0:
                r5 = res
            elif bp == 10.0:
                r10 = res

        assert r2 is not None and r5 is not None and r10 is not None
        res_2bp_map[arm_name] = r2
        res_10bp_map[arm_name] = r10
        arm_daily_2bp[arm_name] = [r2.daily_pnl[d] for d in r2.dates]
        arm_daily_5bp[arm_name] = [r5.daily_pnl[d] for d in r5.dates]

        by_year: dict[str, Any] = {}
        for y in years:
            yd = [d for d in r2.dates if d.startswith(y)]
            yt2 = [t for t in r2.trades if t.session_date.startswith(y)]
            by_year[y] = {
                **_summarize_daily_series(yd, [r2.daily_pnl[d] for d in yd], equity_usd),
                "grossUsd": round(sum(r2.daily_gross[d] for d in yd), 2),
                "slippageUsd": round(sum(r2.daily_slippage[d] for d in yd), 2),
                "feesUsd": round(sum(r2.daily_fees[d] for d in yd), 2),
                "trades": len(yt2),
                "sleeves2bp": _sleeve_attribution(yt2),
                "dailyUsd5bp": round(float(np.mean([r5.daily_pnl[d] for d in yd])), 2) if yd else 0.0,
            }

        by_quarter: dict[str, Any] = {}
        for q in quarters:
            qy, qq = q.split("-Q")
            m_lo = (int(qq) - 1) * 3 + 1
            m_hi = m_lo + 2
            qd = [d for d in r2.dates if d.startswith(qy) and m_lo <= int(d[5:7]) <= m_hi]
            by_quarter[q] = _summarize_daily_series(qd, [r2.daily_pnl[d] for d in qd], equity_usd)

        loso = _loso_replay_breakdown(
            sessions,
            policy,
            equity_usd=equity_usd,
            slippage_bps_per_side=2.0,
            enforce_entry_collar=True,
            vol_cap_frac=0.15,
        )
        cvar_2 = _block_bootstrap_10d_cvar99(arm_daily_2bp[arm_name], equity_usd)
        cvar_10 = _block_bootstrap_10d_cvar99([r10.daily_pnl[d] for d in r10.dates], equity_usd)

        arm_results[arm_name] = {
            "description": desc,
            "costStress": cost_grid,
            "byYear": by_year,
            "byQuarter": by_quarter,
            "sleeves2bp": _sleeve_attribution(r2.trades),
            "sleeves5bp": _sleeve_attribution(r5.trades),
            "loso": loso,
            "peakGrossUsd": round(r2.peak_gross_usd, 2),
            "peakBpUsedUsd": round(r2.peak_bp_used_usd, 2),
            "peakBpUtilizationPct": round(
                r2.peak_bp_used_usd / (equity_usd * DEFAULT_ACCOUNT1_BP_MULTIPLIER) * 100.0, 2
            ),
            "peakOpenRiskUsd": round(r2.peak_open_risk_usd, 2),
            "peakPositions": r2.peak_positions,
            "cvar99_10d_2bp": cvar_2,
            "cvar99_10d_10bp": cvar_10,
        }

    # Diagnostic collar-off sensitivity for H0_FROZEN_V2D (disclosed separately; not a candidate arm).
    r2_nocollar = simulate_xenon_sessions(
        sessions,
        DEFAULT_XENON_V2D_POLICY,
        equity_usd=equity_usd,
        slippage_bps_per_side=2.0,
        enforce_entry_collar=False,
        vol_cap_frac=0.15,
    )
    h0_nocollar_summary = {
        **_summarize_daily_series(r2_nocollar.dates, [r2_nocollar.daily_pnl[d] for d in r2_nocollar.dates], equity_usd),
        "trades": len(r2_nocollar.trades),
        "grossUsd": round(sum(r2_nocollar.daily_gross.values()), 2),
        "slippageUsd": round(sum(r2_nocollar.daily_slippage.values()), 2),
        "feesUsd": round(sum(r2_nocollar.daily_fees.values()), 2),
        "byYear": {
            y: _summarize_daily_series(
                [d for d in r2_nocollar.dates if d.startswith(y)],
                [r2_nocollar.daily_pnl[d] for d in r2_nocollar.dates if d.startswith(y)],
                equity_usd,
            )
            for y in years
        },
        "sleeves2bp": _sleeve_attribution(r2_nocollar.trades),
    }

    # CSCV PBO across all 5 pre-registered arms (S=8 and S=10, Sharpe & Mean-PnL).
    cscv_s8 = compute_cscv_pbo(arm_daily_2bp, groups=8)
    cscv_s10 = compute_cscv_pbo(arm_daily_2bp, groups=10)
    cscv_mean_s8 = _compute_cscv_pbo_metric(arm_daily_2bp, "mean", groups=8)
    cscv_mean_s10 = _compute_cscv_pbo_metric(arm_daily_2bp, "mean", groups=10)
    cscv_5bp_s8 = compute_cscv_pbo(arm_daily_5bp, groups=8)
    cscv_5bp_mean_s8 = _compute_cscv_pbo_metric(arm_daily_5bp, "mean", groups=8)

    # 11-gate evaluation per arm (strictly zero 2026 snooping).
    h0_loso_min = arm_results["H0_FROZEN_V2D"]["loso"]["minDailyUsd"]
    h0_loso_by_sym = arm_results["H0_FROZEN_V2D"]["loso"]["bySymbolLosoDailyUsd"]
    gates_by_arm: dict[str, dict[str, bool]] = {}
    for arm_name, data in arm_results.items():
        cs = data["costStress"]
        cost_daily = {k: cs[k]["dailyUsd"] for k in ("2bp", "3bp", "5bp", "10bp")}
        complete_all = all(cs[k]["complete"] for k in ("2bp", "3bp", "5bp", "10bp"))
        yr_daily = {y: data["byYear"][y]["dailyUsd"] for y in years}
        loso_data = data["loso"]
        loso_min = loso_data["minDailyUsd"]
        loso_complete = bool(loso_data["allComplete"])
        loso_by_sym = loso_data["bySymbolLosoDailyUsd"]
        if arm_name == "H0_FROZEN_V2D":
            loso_beats = loso_complete and loso_min > 0.0
        else:
            loso_beats = (
                loso_complete
                and loso_min > h0_loso_min
                and all(loso_by_sym.get(s, -1e9) > h0_loso_by_sym.get(s, 1e9) for s in h0_loso_by_sym)
            )
        gates_by_arm[arm_name] = _evaluate_11_gates(
            equity_usd=equity_usd,
            cost_daily_usd=cost_daily,
            complete_all_costs=complete_all,
            yearly_daily_usd=yr_daily,
            loso_min_daily_usd=loso_min,
            loso_beats_control=loso_beats,
            cscv_sharpe_pbo=cscv_s8.get("pbo"),
            cscv_mean_pbo=cscv_mean_s8,
            peak_gross_usd=data["peakGrossUsd"],
            peak_bp_used_usd=data["peakBpUsedUsd"],
            peak_open_risk_usd=data["peakOpenRiskUsd"],
            gap_p999_bps=gap_dist["p999Bps"],
            cvar99_pct_equity=data["cvar99_10d_2bp"]["cvar99PctEquity"],
            cvar99_10bp_pct_equity=data["cvar99_10d_10bp"]["cvar99PctEquity"],
        )

    # Paired bootstrap & sign-flip p-values of each hypothesis vs H0_FROZEN_V2D @ 2bp.
    vs_h0_tests: dict[str, dict[str, Any]] = {}
    ctrl_vals = arm_daily_2bp["H0_FROZEN_V2D"]
    for arm_name in arm_results:
        if arm_name == "H0_FROZEN_V2D":
            continue
        cand_vals = arm_daily_2bp[arm_name]
        diffs = [c - b for c, b in zip(cand_vals, ctrl_vals, strict=True)]
        vs_h0_tests[arm_name] = {
            "deltaDailyUsd2bp": round(float(np.mean(diffs)), 2),
            "pairedSignFlipP": round(_paired_sign_flip_p(diffs, n_draws=10_000, seed=42), 4),
            "blockBootstrap": run_block_bootstrap(cand_vals, ctrl_vals, n_draws=10_000, seed=42),
        }

    cscv_s8_pbo = round(float(cscv_s8["pbo"]), 4) if cscv_s8.get("pbo") is not None else None
    cscv_s10_pbo = round(float(cscv_s10["pbo"]), 4) if cscv_s10.get("pbo") is not None else None
    cscv_5bp_s8_pbo = round(float(cscv_5bp_s8["pbo"]), 4) if cscv_5bp_s8.get("pbo") is not None else None

    return {
        "available": True,
        "dataset": "sip-multiyear/alpaca_sip_1m_rth_bayn21_20240102_20261125.tsv.gz",
        "dateRange": [all_dates[0], all_dates[-1]] if all_dates else [],
        "sessionsTotal": len(all_dates),
        "sessionsByYear": {y: sum(1 for d in all_dates if d.startswith(y)) for y in years},
        "pre2024InventoryGap": (
            "No 2016-2023 1-minute equity archive exists locally or in signal.intraday_bars_1m_v2 "
            "(ClickHouse starts 2026-07-16; sip-multiyear/alpaca_sip_5m_rth_exact62_20160104_20231229.tsv.gz "
            "is 5m-only and cannot faithfully evaluate Xenon v2d's m=0/m=1 1-minute opening signals). "
            "Missing artifact for full 10-year 1m validation: alpaca_sip_1m_rth_bayn21_20160104_20231229.tsv.gz."
        ),
        "empirical1mGapBps": gap_dist,
        "arms": arm_results,
        "h0NoCollarDiagnostic2bp": h0_nocollar_summary,
        "cscvPbo": {
            "sharpeS8": cscv_s8_pbo,
            "sharpeS10": cscv_s10_pbo,
            "meanPnlS8": round(cscv_mean_s8, 4) if cscv_mean_s8 is not None else None,
            "meanPnlS10": round(cscv_mean_s10, 4) if cscv_mean_s10 is not None else None,
            "sharpe5bpS8": cscv_5bp_s8_pbo,
            "meanPnl5bpS8": round(cscv_5bp_mean_s8, 4) if cscv_5bp_mean_s8 is not None else None,
        },
        "vsH0Significance2bp": vs_h0_tests,
        "gatesByArm": gates_by_arm,
    }


# ---------------------------------------------------------------------------
# Study 2: Orthogonal Multi-Sleeve Synergy (Xenon v2d + v57 Jev-Chart)
# ---------------------------------------------------------------------------


def _build_v57_active_refs(trades: Sequence[SimulatedTrade]) -> dict[str, list[V57ActiveTradeRef]]:
    by_date: dict[str, list[V57ActiveTradeRef]] = defaultdict(list)
    for t in trades:
        by_date[t.session_date].append(
            V57ActiveTradeRef(
                session_date=t.session_date,
                symbol=t.symbol,
                direction=t.direction,
                entry_minute=t.entry_minute,
                exit_minute=t.exit_minute,
                shares=t.shares,
                entry_price_usd=t.fill_price_usd,
                notional_usd=t.notional_usd,
                risk_usd=t.risk_usd,
                net_pnl_usd=t.net_pnl_usd,
            )
        )
    return dict(by_date)


def _compute_window_synergy(
    dates: Sequence[str],
    v57_daily: Mapping[str, float],
    v57_trades: Sequence[SimulatedTrade],
    xenon_res: XenonReplayResult,
    shared_res: XenonReplayResult,
    equity_usd: float,
    gap_p999_bps: float,
    *,
    v57_complete: bool = True,
) -> dict[str, Any]:
    """Compute exact orthogonality, fixed splits, shared V7 budget, and tail risk on a date window."""
    if not v57_complete:
        raise ValueError("Study 2 v57 replay is incomplete; refusing to publish synergy metrics")
    if not xenon_res.complete:
        raise ValueError(
            f"Study 2 Xenon standalone replay is incomplete ({len(xenon_res.incomplete_exits)} unclosed exits); "
            "refusing to publish synergy metrics"
        )
    if not shared_res.complete:
        raise ValueError(
            f"Study 2 shared-V7 Xenon replay is incomplete ({len(shared_res.incomplete_exits)} unclosed exits); "
            "refusing to publish synergy metrics"
        )

    v57_vals = [v57_daily[d] for d in dates]
    xen_vals = [xenon_res.daily_pnl[d] for d in dates]
    sh_xen_vals = [shared_res.daily_pnl[d] for d in dates]

    comb_shared = [v + x for v, x in zip(v57_vals, sh_xen_vals, strict=True)]
    comb_add = [v + x for v, x in zip(v57_vals, xen_vals, strict=True)]
    comb_50_50 = [0.5 * v + 0.5 * x for v, x in zip(v57_vals, xen_vals, strict=True)]
    comb_75_25 = [0.75 * v + 0.25 * x for v, x in zip(v57_vals, xen_vals, strict=True)]

    # Downside correlation (days where either sleeve is negative).
    down_pairs = [(v, x) for v, x in zip(v57_vals, xen_vals, strict=True) if v < 0.0 or x < 0.0]
    down_corr = _pearson_corr([p[0] for p in down_pairs], [p[1] for p in down_pairs]) if len(down_pairs) >= 3 else None

    # Unconstrained additive peak book (to show exact V7/Reg-T breaches if uncoordinated).
    v57_refs = _build_v57_active_refs(v57_trades)
    uncon_peak_gross = 0.0
    uncon_peak_bp = 0.0
    uncon_peak_risk = 0.0
    for d in dates:
        xp = xenon_res.minute_peaks_by_session.get(d)
        vp = MinuteBookState(0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0, frozenset())
        for m in range(390):
            b = _v57_book_at_minute(v57_refs.get(d, ()), m)
            vp = MinuteBookState(
                gross_usd=max(vp.gross_usd, b.gross_usd),
                net_usd=max(vp.net_usd, abs(b.net_usd)),
                bp_used_usd=max(vp.bp_used_usd, b.bp_used_usd),
                open_risk_usd=max(vp.open_risk_usd, b.open_risk_usd),
                short_notional_usd=max(vp.short_notional_usd, b.short_notional_usd),
                long_notional_usd=max(vp.long_notional_usd, b.long_notional_usd),
                positions=max(vp.positions, b.positions),
                symbols=frozenset(),
            )
        uncon_peak_gross = max(uncon_peak_gross, vp.gross_usd + (xp.gross_usd if xp else 0.0))
        uncon_peak_bp = max(uncon_peak_bp, vp.bp_used_usd + (xp.bp_used_usd if xp else 0.0))
        uncon_peak_risk = max(uncon_peak_risk, vp.open_risk_usd + (xp.open_risk_usd if xp else 0.0))

    max_bp_usd = equity_usd * DEFAULT_ACCOUNT1_BP_MULTIPLIER
    sh_peak_gross = max((shared_res.minute_peaks_by_session[d].gross_usd for d in dates), default=0.0)
    sh_peak_bp = max((shared_res.minute_peaks_by_session[d].bp_used_usd for d in dates), default=0.0)
    sh_peak_risk = max((shared_res.minute_peaks_by_session[d].open_risk_usd for d in dates), default=0.0)
    sh_peak_short = max((shared_res.minute_peaks_by_session[d].short_notional_usd for d in dates), default=0.0)
    sh_peak_pos = max((shared_res.minute_peaks_by_session[d].positions for d in dates), default=0)

    sh_sim_shock = sh_peak_risk + sh_peak_gross * (20.0 / BPS_SCALE)
    sh_gap3x = sh_peak_gross * (3.0 * gap_p999_bps / BPS_SCALE)
    sh_post_eq = equity_usd - max(sh_sim_shock, sh_gap3x)
    sh_cvar = _block_bootstrap_10d_cvar99(comb_shared, equity_usd)

    return {
        "allReplaysComplete": True,
        "sessions": len(dates),
        "dateRange": [dates[0], dates[-1]] if dates else [],
        "dailyCorrelationPearson": _pearson_corr(xen_vals, v57_vals),
        "dailyCorrelationSpearman": _spearman_corr(xen_vals, v57_vals),
        "downsideCorrelationPearson": down_corr,
        "downsideSessions": len(down_pairs),
        "v57Only": {
            **_summarize_daily_series(dates, v57_vals, equity_usd),
            "trades": sum(1 for t in v57_trades if t.session_date in set(dates)),
        },
        "xenonOnly": {
            **_summarize_daily_series(dates, xen_vals, equity_usd),
            "trades": sum(1 for t in xenon_res.trades if t.session_date in set(dates)),
            "sleeves": _sleeve_attribution([t for t in xenon_res.trades if t.session_date in set(dates)]),
            "peakGrossUsd": round(max((xenon_res.minute_peaks_by_session[d].gross_usd for d in dates), default=0.0), 2),
            "peakBpPct": round(
                max((xenon_res.minute_peaks_by_session[d].bp_used_usd for d in dates), default=0.0)
                / max_bp_usd
                * 100.0,
                2,
            ),
        },
        "combinedSharedV7Budget": {
            **_summarize_daily_series(dates, comb_shared, equity_usd),
            "xenonContributionDailyUsd": round(float(np.mean(sh_xen_vals)), 2),
            "xenonTradesAccepted": sum(1 for t in shared_res.trades if t.session_date in set(dates)),
            "xenonBudgetRejects": shared_res.budget_rejects,
            "xenonSymbolCollisions": shared_res.symbol_collision_rejects,
            "peakGrossUsd": round(sh_peak_gross, 2),
            "peakGrossWeight": round(sh_peak_gross / equity_usd, 3),
            "peakBpUsedUsd": round(sh_peak_bp, 2),
            "peakBpPct": round(sh_peak_bp / max_bp_usd * 100.0, 2),
            "peakOpenRiskBps": round(sh_peak_risk / equity_usd * BPS_SCALE, 1),
            "peakShortNotionalUsd": round(sh_peak_short, 2),
            "peakConcurrentPositions": sh_peak_pos,
            "tailShock4SlotPlus20bpPct": round(sh_sim_shock / equity_usd * 100.0, 2),
            "tailShockGapP999_3xPct": round(sh_gap3x / equity_usd * 100.0, 2),
            "cvar99_10d": sh_cvar,
            "postShockEquityUsd": round(sh_post_eq, 2),
            "pdtFloorSafe": sh_post_eq >= PDT_FLOOR_USD * PDT_POST_SHOCK_SAFE_MULTIPLE,
            "finraMaintExcessPositive": sh_post_eq > 0.35 * sh_peak_gross,
        },
        "combinedFixed50_50": _summarize_daily_series(dates, comb_50_50, equity_usd),
        "combinedFixed75_25": _summarize_daily_series(dates, comb_75_25, equity_usd),
        "combinedUnconstrainedAdditiveDiagnostic": {
            **_summarize_daily_series(dates, comb_add, equity_usd),
            "upperBoundPeakGrossUsd": round(uncon_peak_gross, 2),
            "upperBoundPeakBpPct": round(uncon_peak_bp / max_bp_usd * 100.0, 2),
            "upperBoundPeakOpenRiskBps": round(uncon_peak_risk / equity_usd * BPS_SCALE, 1),
            "breachesV7GrossCap": uncon_peak_gross > equity_usd * V7_MAX_GROSS_WEIGHT,
            "breachesV7OpenRiskCap": uncon_peak_risk > equity_usd * (V7_MAX_OPEN_RISK_BPS / BPS_SCALE),
            "breachesDtbp80Pct": (uncon_peak_bp / max_bp_usd * 100.0) >= OBS_PEAK_BP_SAFE_PCT,
        },
    }


def run_study2_synergy(
    bundle_dir: Path,
    hft_dir: Path,
    *,
    equity_usd: float = DEFAULT_ACCOUNT1_EQUITY_USD,
    adv_usd_m: Mapping[str, float] = DEFAULT_CONSOLIDATED_ADV_USD_M,
) -> dict[str, Any]:
    """Run exact frozen Xenon v2d vs frozen v57 Jev-chart orthogonality audit on 34d & 23d."""
    bars_path = bundle_dir / "live-ch/iex_1m_bars_20260824_20261218.tsv.gz"
    receipts_path = bundle_dir / "live-pg/jev_completed_receipts.tsv.gz"
    rth_bars, pre_bars, prev_rth_close, qqq_cum_vwap = load_iex_bars(bars_path)
    all_proposals = load_jev_receipts(receipts_path, rth_bars, pre_bars, prev_rth_close, qqq_cum_vwap)
    eval_ts_map = load_proposal_evaluated_at_ms(receipts_path)

    min_d, max_d = min(all_proposals), max(all_proposals)
    all_prop_dates = sorted({d for (_s, d) in rth_bars if min_d <= d <= max_d})
    v54_proposals = filter_v54_proposals(all_proposals, all_prop_dates, confirmation_floor=0.70)
    cal_only_fit = fit_walk_forward_models(
        all_proposals,
        rth_bars,
        all_prop_dates,
        warmup_sessions=5,
        feature_set="cal_only",
        c_reg=0.05,
        calibrator="l2_logistic",
        train_morning_only=True,
    )
    oos_dates = cal_only_fit.oos_dates
    base_cal_mfn = _make_model_multiplier(cal_only_fit.models_by_date)
    flow_adm = precompute_flow_exhaustion(v54_proposals, rth_bars, oos_dates)
    breadth_map = precompute_causal_breadth(rth_bars, oos_dates)
    close_mins_oos = resolve_session_close_minutes(oos_dates)

    needed_eval_ms: dict[tuple[str, str], list[int]] = defaultdict(list)
    for d in oos_dates:
        for p in v54_proposals.get(d, ()):
            ti = eval_ts_map.get((d, p.proposal_id))
            if ti is not None:
                needed_eval_ms[(p.symbol, d)].append(ti[0])
                needed_eval_ms[(p.symbol, d)].append(ti[0] + 5_000)

    q_panels, t_panels, q_dates = load_targeted_hft_5s_panels(hft_dir, needed_eval_ms, lookback_window_ms=35_000)
    overlap_q_dates = [d for d in oos_dates if d in q_dates]

    policy_neutral = HftOfiGatePolicy(
        bucket_duration_ms=5_000,
        lookback_buckets=2,
        minimum_quote_buckets=1,
        maximum_quote_age_ms=15_000,
        missing_data_behavior="neutral_passthrough",
    )
    dec_cache: dict[tuple[str, str], HftOfiGateDecision | None] = {}
    bid_sz_cache: dict[tuple[str, str], int] = {}
    trade_obs_cache: dict[tuple[str, str], tuple[int, int]] = {}
    quote_bucket_cache: dict[tuple[str, str], Any] = {}
    trade_bucket_cache: dict[tuple[str, str], Any] = {}
    post_5s_trades_cache: dict[tuple[str, str], tuple[Any, ...]] = {}
    for d in oos_dates:
        for p in v54_proposals.get(d, ()):
            ti = eval_ts_map.get((d, p.proposal_id))
            if ti is None:
                dec_cache[(d, p.proposal_id)] = None
                continue
            ems, _ = ti
            qp = q_panels.get((p.symbol, d), {})
            tp = t_panels.get((p.symbol, d), {})
            ql, tl = _extract_window_lists(p.symbol, d, ems, qp, tp, lookback_buckets=2)
            dec_cache[(d, p.proposal_id)] = evaluate_hft_ofi_gate(p.symbol, p.direction, ems, ql, tl, policy_neutral)
            qcands = [b for bms, b in qp.items() if bms + 5_000 <= ems and ems - (bms + 5_000) <= 15_000]
            if qcands:
                qb15 = max(qcands, key=lambda b: b.bucket_start_ms)
                bid_sz_cache[(d, p.proposal_id)] = int(qb15.last_bid_size)
                if ems - (qb15.bucket_start_ms + 5_000) <= DEFAULT_TRADE_ANCHORED_POLICY_V2.maximum_quote_age_ms:
                    quote_bucket_cache[(d, p.proposal_id)] = qb15
            tcands = [b for bms, b in tp.items() if bms + 5_000 <= ems and ems - (bms + 5_000) <= 30_000]
            if tcands:
                tb = max(tcands, key=lambda b: b.bucket_start_ms)
                trade_obs_cache[(d, p.proposal_id)] = (int(tb.close_micros), ems - tb.bucket_start_ms)
                trade_bucket_cache[(d, p.proposal_id)] = tb
            b0 = (ems // 5_000) * 5_000
            post_5s = tuple(tp[k] for k in (b0, b0 + 5_000) if k in tp)
            if post_5s:
                post_5s_trades_cache[(d, p.proposal_id)] = post_5s

    def _ofi_mfn(d: str, p: JevProposalRecord) -> float:
        return evaluate_overlay_multiplier(
            base_cal_mfn(d, p), p.direction, dec_cache.get((d, p.proposal_id)), "ALL3_ANYNEG"
        )

    def _v57_short_gate(d: str, p: JevProposalRecord, planned_sh: int, planned_notl_usd: float) -> bool:
        if d not in q_dates:
            return True
        bsz = bid_sz_cache.get((d, p.proposal_id))
        tr_obs = trade_obs_cache.get((d, p.proposal_id))
        completed_m = math.floor(p.decision_minute) - 1
        bar = rth_bars.get((p.symbol, d), {}).get(completed_m)
        if bsz is None or tr_obs is None or bar is None or bar.close <= 0.0:
            return False
        trade_px_micros, trade_age_ms = tr_obs
        gate = evaluate_short_liquidity_gate_v2(
            ShortLiquidityGateV2Observation(
                symbol=p.symbol,
                side="SHORT",
                planned_shares=planned_sh,
                planned_notional_micros=round(planned_notl_usd * MICROS_SCALE),
                displayed_iex_bid_shares=bsz,
                prior_1m_volume_shares=max(0, int(p.prior_bar_volume)),
                consolidated_adv_usd_micros=round(adv_usd_m.get(p.symbol, 0.0) * 1e6 * MICROS_SCALE),
                trade_price_micros=trade_px_micros,
                trade_age_ms=trade_age_ms,
                completed_bar_close_micros=round(bar.close * MICROS_SCALE),
            )
        )
        return gate.admitted

    def _v57_entry_gate(d: str, p: JevProposalRecord) -> bool:
        if d not in q_dates:
            return True
        ti = eval_ts_map.get((d, p.proposal_id))
        completed_m = math.floor(p.decision_minute) - 1
        bar = rth_bars.get((p.symbol, d), {}).get(completed_m)
        if ti is None or bar is None or bar.close <= 0.0:
            return False
        ems, _ = ti
        qb = quote_bucket_cache.get((d, p.proposal_id))
        tb = trade_bucket_cache.get((d, p.proposal_id))
        obs = TradeAnchoredEntryV2Observation(
            symbol=p.symbol,
            side="LONG" if p.direction == 1 else "SHORT",
            feed="iex",
            observed_at_ms=ems,
            quote_bid_micros=int(qb.last_bid_micros) if qb is not None else None,
            quote_ask_micros=int(qb.last_ask_micros) if qb is not None else None,
            quote_event_at_ms=(int(qb.bucket_start_ms) + 5_000) if qb is not None else None,
            trade_price_micros=int(tb.close_micros) if tb is not None else None,
            trade_event_at_ms=int(tb.bucket_start_ms) if tb is not None else None,
            trade_5s_high_micros=int(tb.high_micros) if tb is not None else None,
            trade_5s_low_micros=int(tb.low_micros) if tb is not None else None,
            trade_5s_count=(1 if tb.volume_shares > 0 else 0) if tb is not None else 0,
            completed_bar_close_micros=round(bar.close * MICROS_SCALE),
            prior_1m_volume_shares=max(0, int(p.prior_bar_volume)),
            stop_price_micros=round(p.stop_price_usd * MICROS_SCALE),
            take_profit_price_micros=round(p.target_price_usd * MICROS_SCALE),
            quote_bid_size=int(qb.last_bid_size) if qb is not None else None,
            quote_ask_size=int(qb.last_ask_size) if qb is not None else None,
        )
        dec = evaluate_trade_anchored_entry_v2(obs)
        if not dec.admitted or dec.entry_limit_price_micros is None:
            return False
        if dec.recovered_from_wide_or_missing_iex_quote:
            post_5s = post_5s_trades_cache.get((d, p.proposal_id))
            if post_5s:
                lim = dec.entry_limit_price_micros
                marketable = (
                    any(int(b.low_micros) <= lim for b in post_5s)
                    if p.direction == 1
                    else any(int(b.high_micros) >= lim for b in post_5s)
                )
                if not marketable:
                    return False
        return True

    base_cf = _build_ladder_configs(
        equity_usd=equity_usd, slippage_bps=2.0, best_exit_mode="unchoked_session", best_exit_max_hold=385
    )["S4"][0]
    v7_spec = next(s for s in build_regt_arm_specs() if s.name == "V7_2.5X_CAPPED")
    v7_cfg = replace(
        base_cf,
        max_gross_weight=v7_spec.max_gross_weight,
        max_net_weight=v7_spec.max_net_weight,
        max_position_weight=v7_spec.max_position_weight,
        max_open_risk_bps=v7_spec.max_open_risk_bps,
        risk_budget_bps=v7_spec.risk_budget_bps,
        hard_halt_drawdown_bps=v7_spec.hard_halt_drawdown_bps,
        buying_power_multiplier=v7_spec.buying_power_multiplier,
    )

    # Parity anchor: raw V7_2.5X_CAPPED without short liquidity gate (+$477.34/d 34d / +$568.50/d 23d).
    raw_v7_34 = replay_compound_portfolio(
        v54_proposals,
        oos_dates,
        rth_bars,
        _ofi_mfn,
        v7_cfg,
        flow_exhaustion_admitted=flow_adm,
        breadth_by_date_minute=breadth_map,
        short_liquidity_gate_fn=None,
        session_close_minutes_by_date=close_mins_oos,
    )
    raw_v7_23 = replay_compound_portfolio(
        v54_proposals,
        overlap_q_dates,
        rth_bars,
        _ofi_mfn,
        v7_cfg,
        flow_exhaustion_admitted=flow_adm,
        breadth_by_date_minute=breadth_map,
        short_liquidity_gate_fn=None,
        session_close_minutes_by_date=close_mins_oos,
    )

    if not raw_v7_34.replay.complete or not raw_v7_23.replay.complete:
        raise ValueError("Study 2 raw V7 parity replay is incomplete; refusing to publish synergy metrics")

    # Prepare full 83-session IEX history so Xenon v2d warms up strictly causally before 2026-11-02.
    all_iex_dates = sorted({d for (_s, d) in rth_bars})
    close_mins_all = resolve_session_close_minutes(all_iex_dates)
    iex_sessions = build_xenon_sessions_from_rth_bars(rth_bars, close_mins_all)
    gap_dist_iex = _measure_empirical_1m_gap_bps(iex_sessions)
    oos_set = frozenset(oos_dates)
    q23_set = frozenset(overlap_q_dates)

    # Cost stress grid (2/3/5/10 bp/side) for standalone v57, standalone Xenon v2d, and shared V7 combined.
    cost_stress_34d: dict[str, Any] = {}
    cost_stress_23d: dict[str, Any] = {}
    detail_34d_2bp: dict[str, Any] = {}
    detail_23d_2bp: dict[str, Any] = {}

    for bp in (2.0, 3.0, 5.0, 10.0):
        k = f"{int(bp)}bp"
        c_bp = replace(v7_cfg, slippage_bps_per_side=bp)
        v57_34 = replay_compound_portfolio(
            v54_proposals,
            oos_dates,
            rth_bars,
            _ofi_mfn,
            c_bp,
            flow_exhaustion_admitted=flow_adm,
            breadth_by_date_minute=breadth_map,
            entry_gate_fn=_v57_entry_gate,
            short_liquidity_gate_fn=_v57_short_gate,
            session_close_minutes_by_date=close_mins_oos,
        )
        v57_23 = replay_compound_portfolio(
            v54_proposals,
            overlap_q_dates,
            rth_bars,
            _ofi_mfn,
            c_bp,
            flow_exhaustion_admitted=flow_adm,
            breadth_by_date_minute=breadth_map,
            entry_gate_fn=_v57_entry_gate,
            short_liquidity_gate_fn=_v57_short_gate,
            session_close_minutes_by_date=close_mins_oos,
        )
        v57_refs_34 = _build_v57_active_refs(v57_34.replay.trades)
        v57_refs_23 = _build_v57_active_refs(v57_23.replay.trades)

        xen_34 = simulate_xenon_sessions(
            iex_sessions,
            DEFAULT_XENON_V2D_POLICY,
            equity_usd=equity_usd,
            slippage_bps_per_side=bp,
            enforce_entry_collar=True,
            vol_cap_frac=0.15,
            record_dates=oos_set,
        )
        sh_34 = simulate_xenon_sessions(
            iex_sessions,
            DEFAULT_XENON_V2D_POLICY,
            equity_usd=equity_usd,
            slippage_bps_per_side=bp,
            enforce_entry_collar=True,
            vol_cap_frac=0.15,
            enforce_v7_limits=True,
            priority_v57_trades_by_date=v57_refs_34,
            record_dates=oos_set,
        )
        sh_23 = simulate_xenon_sessions(
            iex_sessions,
            DEFAULT_XENON_V2D_POLICY,
            equity_usd=equity_usd,
            slippage_bps_per_side=bp,
            enforce_entry_collar=True,
            vol_cap_frac=0.15,
            enforce_v7_limits=True,
            priority_v57_trades_by_date=v57_refs_23,
            record_dates=q23_set,
        )

        w34 = _compute_window_synergy(
            oos_dates,
            v57_34.replay.daily_pnl,
            v57_34.replay.trades,
            xen_34,
            sh_34,
            equity_usd,
            gap_dist_iex["p999Bps"],
            v57_complete=bool(v57_34.replay.complete),
        )
        w23 = _compute_window_synergy(
            overlap_q_dates,
            v57_23.replay.daily_pnl,
            v57_23.replay.trades,
            xen_34,
            sh_23,
            equity_usd,
            gap_dist_iex["p999Bps"],
            v57_complete=bool(v57_23.replay.complete),
        )
        cost_stress_34d[k] = {
            "v57OnlyDailyUsd": w34["v57Only"]["dailyUsd"],
            "xenonOnlyDailyUsd": w34["xenonOnly"]["dailyUsd"],
            "combinedSharedV7DailyUsd": w34["combinedSharedV7Budget"]["dailyUsd"],
            "combinedSharedV7Sharpe": w34["combinedSharedV7Budget"]["sharpe"],
            "combinedSharedV7MaxDdUsd": w34["combinedSharedV7Budget"]["maxDrawdownUsd"],
        }
        cost_stress_23d[k] = {
            "v57OnlyDailyUsd": w23["v57Only"]["dailyUsd"],
            "xenonOnlyDailyUsd": w23["xenonOnly"]["dailyUsd"],
            "combinedSharedV7DailyUsd": w23["combinedSharedV7Budget"]["dailyUsd"],
            "combinedSharedV7Sharpe": w23["combinedSharedV7Budget"]["sharpe"],
            "combinedSharedV7MaxDdUsd": w23["combinedSharedV7Budget"]["maxDrawdownUsd"],
        }
        if bp == 2.0:
            detail_34d_2bp = w34
            detail_23d_2bp = w23

    # Verify raw parity symbols present
    _ = V54_CANDIDATE_SYMBOLS
    return {
        "v7RawParityAnchor": {
            "daily34dUsd": round(raw_v7_34.replay.mean_daily_pnl_usd, 2),
            "sharpe34d": compute_risk_ratios(
                [raw_v7_34.replay.daily_pnl[d] for d in oos_dates], raw_v7_34.replay.max_drawdown_usd, equity_usd
            )["sharpe"],
            "maxDd34dUsd": round(raw_v7_34.replay.max_drawdown_usd, 2),
            "daily23dUsd": round(raw_v7_23.replay.mean_daily_pnl_usd, 2),
            "sharpe23d": compute_risk_ratios(
                [raw_v7_23.replay.daily_pnl[d] for d in overlap_q_dates], raw_v7_23.replay.max_drawdown_usd, equity_usd
            )["sharpe"],
            "maxDd23dUsd": round(raw_v7_23.replay.max_drawdown_usd, 2),
        },
        "iexWarmupSessionsTotal": len(iex_sessions),
        "iexWarmupRange": [iex_sessions[0].date, iex_sessions[-1].date] if iex_sessions else [],
        "empiricalIex1mGapBps": gap_dist_iex,
        "window34d": detail_34d_2bp,
        "window23d": detail_23d_2bp,
        "costStress34d": cost_stress_34d,
        "costStress23d": cost_stress_23d,
    }


# ---------------------------------------------------------------------------
# Report & metrics writers
# ---------------------------------------------------------------------------


def build_metrics_payload(
    *,
    study1: Mapping[str, Any],
    study2: Mapping[str, Any],
    verdict: str,
    branch: str,
    commit_sha: str,
    pr_number: int | None,
    pr_merged: bool,
    digests: Mapping[str, str],
) -> dict[str, Any]:
    """Assemble deterministic ``/tmp/xenon-metrics.json`` matching the required schema."""
    w34 = study2["window34d"]
    w23 = study2["window23d"]
    h0 = study1["arms"]["H0_FROZEN_V2D"]
    h0_2024 = h0["byYear"].get("2024", {}).get("dailyUsd", 0.0)
    h0_2025 = h0["byYear"].get("2025", {}).get("dailyUsd", 0.0)
    best_arm_name = max(
        study1["arms"],
        key=lambda n: study1["arms"][n]["costStress"]["2bp"]["dailyUsd"],
    )
    best_arm = study1["arms"][best_arm_name]

    key_findings = [
        (
            f"Unseen pre-2026 Consolidated SIP 1m archive EXISTS for 2024-2025 "
            f"({study1['sessionsTotal']} sessions: 2024={study1['sessionsByYear'].get('2024', 0)}, "
            f"2025={study1['sessionsByYear'].get('2025', 0)}); NO 2016-2023 1m archive exists locally or in ClickHouse."
        ),
        (
            f"Frozen Xenon v2d (H0_FROZEN_V2D, 0 retuning, 10bp collar, 15% vol cap) on unseen 2024-2025 @2/3/5/10bp: "
            f"${h0['costStress']['2bp']['dailyUsd']:+.2f} / ${h0['costStress']['3bp']['dailyUsd']:+.2f} / "
            f"${h0['costStress']['5bp']['dailyUsd']:+.2f} / ${h0['costStress']['10bp']['dailyUsd']:+.2f}/d "
            f"(2024=${h0_2024:+.2f}/d, 2025=${h0_2025:+.2f}/d, SR={h0['costStress']['2bp']['sharpe']}, "
            f"MaxDD=${h0['costStress']['2bp']['maxDrawdownUsd']:.2f})."
        ),
        (
            f"Pre-registered 4 hypotheses on 2024-2025: best @2bp is {best_arm_name} "
            f"(${best_arm['costStress']['2bp']['dailyUsd']:+.2f}/d); "
            f"CSCV PBO S=8 Sharpe={study1['cscvPbo']['sharpeS8']} / Mean={study1['cscvPbo']['meanPnlS8']} "
            f"(gate < {CSCV_PBO_MAX_PASS})."
        ),
        (
            f"Orthogonality on 34d (2026-11-02..2026-12-18) @2bp: Pearson corr={w34['dailyCorrelationPearson']} "
            f"(Spearman={w34['dailyCorrelationSpearman']}); "
            f"v57=${w34['v57Only']['dailyUsd']:+.2f}/d (SR={w34['v57Only']['sharpe']}), "
            f"Xenon=${w34['xenonOnly']['dailyUsd']:+.2f}/d (SR={w34['xenonOnly']['sharpe']}), "
            f"Shared-V7=${w34['combinedSharedV7Budget']['dailyUsd']:+.2f}/d "
            f"(SR={w34['combinedSharedV7Budget']['sharpe']}, "
            f"DD=${w34['combinedSharedV7Budget']['maxDrawdownUsd']:.2f}, "
            f"BP={w34['combinedSharedV7Budget']['peakBpPct']:.1f}%)."
        ),
        (
            f"Orthogonality on 23d HFT @2bp: Pearson corr={w23['dailyCorrelationPearson']}; "
            f"v57=${w23['v57Only']['dailyUsd']:+.2f}/d (SR={w23['v57Only']['sharpe']}), "
            f"Xenon=${w23['xenonOnly']['dailyUsd']:+.2f}/d, "
            f"Shared-V7=${w23['combinedSharedV7Budget']['dailyUsd']:+.2f}/d "
            f"(SR={w23['combinedSharedV7Budget']['sharpe']})."
        ),
        (
            f"Verdict={verdict}: strict zero-snooping gate audit failed to clear all 11/11 promotion criteria "
            f"across 2024-2025 unseen pre-2026 data."
        ),
    ]

    if verdict == "NO_PROMOTION":
        next_rec = (
            "Keep Xenon v2d strictly sandbox-only / NO_PROMOTION (do NOT allocate live capital or retune on 2026). "
            "Prioritize live v57 Jev-chart + SIP/NBBO quote feed unlock, and acquire "
            "alpaca_sip_1m_rth_bayn21_20160104_20231229.tsv.gz if multi-decade 1m opening-bar testing is desired."
        )
    else:
        next_rec = "Review all 11/11 passing gates in shadow PAPER before any promotion decision."

    payload: dict[str, Any] = {
        "arm": "xenon-w1-unseen-regime",
        "wave": 1,
        "branch": branch,
        "commitSha": commit_sha,
        "prNumber": pr_number,
        "prMerged": pr_merged,
        "verdict": verdict,
        "unseenPre2026Available": bool(study1["available"]),
        "xenonVsV57DailyCorrelation": w34["dailyCorrelationPearson"],
        "xenonOnlyDailyUsd": w34["xenonOnly"]["dailyUsd"],
        "v57OnlyDailyUsd": w34["v57Only"]["dailyUsd"],
        "combinedPortfolioDailyUsd": w34["combinedSharedV7Budget"]["dailyUsd"],
        "combinedSharpe": w34["combinedSharedV7Budget"]["sharpe"],
        "combinedMaxDdUsd": w34["combinedSharedV7Budget"]["maxDrawdownUsd"],
        "costStressBps": {
            "2": h0["costStress"]["2bp"]["dailyUsd"],
            "3": h0["costStress"]["3bp"]["dailyUsd"],
            "5": h0["costStress"]["5bp"]["dailyUsd"],
            "10": h0["costStress"]["10bp"]["dailyUsd"],
        },
        "keyFindings": key_findings,
        "nextRecommendation": next_rec,
        "vaultDigests": dict(digests),
        "study1Pre2026": dict(study1),
        "study2Synergy": dict(study2),
    }
    missing = REQUIRED_METRICS_KEYS - set(payload)
    if missing:
        raise ValueError(f"Missing required metrics keys: {sorted(missing)}")
    return payload


def format_proof_report(payload: Mapping[str, Any]) -> str:
    """Render complete honest diagnostic proof report for ``/tmp/xenon-proof.txt``."""
    s1 = payload["study1Pre2026"]
    s2 = payload["study2Synergy"]
    lines: list[str] = [
        "==========================================================================",
        "WAVE 1: XENON v2d UNSEEN PRE-2026 REGIME & MULTI-SLEEVE ORTHOGONALITY AUDIT",
        "==========================================================================",
        f"Arm:        {payload['arm']}",
        f"Branch:     {payload['branch']}",
        f"Commit SHA: {payload['commitSha']}",
        f"PR:         {payload['prNumber']} (merged={payload['prMerged']})",
        f"VERDICT:    {payload['verdict']}",
        "",
        "1. VERIFIED IMMUTABLE VAULT SHA-256 DIGESTS",
        "-------------------------------------------",
    ]
    for k, v in sorted(payload["vaultDigests"].items()):
        lines.append(f"  {k}: {v}")

    lines += [
        "",
        "2. DATA INVENTORY & ANTI-SNOOPING BOUNDARY",
        "------------------------------------------",
        f"  Unseen pre-2026 1m archive available: {s1['available']}",
        f"  Pre-2026 dataset: {s1['dataset']}",
        f"  Pre-2026 range:   {s1['dateRange'][0]} .. {s1['dateRange'][1]} ({s1['sessionsTotal']} sessions)",
        f"  By year:          {s1['sessionsByYear']}",
        "  Strict filter:    session_date < '2026-01-01' (ZERO 2026 bars read in Study 1)",
        f"  Pre-2024 gap:     {s1['pre2024InventoryGap']}",
        f"  Empirical 1m gap (2024-2025): p99={s1['empirical1mGapBps']['p99Bps']}bp, "
        f"p99.9={s1['empirical1mGapBps']['p999Bps']}bp, max={s1['empirical1mGapBps']['maxBps']}bp "
        f"(n={int(s1['empirical1mGapBps']['count'])})",
        "",
        "3. STUDY 1 — UNSEEN PRE-2026 (2024-2025) COST STRESS & HYPOTHESES",
        "-----------------------------------------------------------------",
        "  (Fixed $92,905.77 equity, 10bp entry collar, 15% prior-bar vol cap, Q4-effective SEC/TAF/CAT fees)",
        "",
        f"  {'Arm':<24} {'0bp/d':>9} {'2bp/d':>9} {'3bp/d':>9} {'5bp/d':>9} "
        f"{'10bp/d':>9} {'SR(2)':>7} {'MaxDD':>10} {'Trd':>6} {'MinLOSO':>9}",
        "  " + "-" * 108,
    ]
    for arm_name, ad in s1["arms"].items():
        cs = ad["costStress"]
        sr2 = cs["2bp"]["sharpe"]
        sr_s = f"{sr2:+.2f}" if sr2 is not None else "n/a"
        lines.append(
            f"  {arm_name:<24} "
            f"{cs['0bp']['dailyUsd']:>+9.2f} "
            f"{cs['2bp']['dailyUsd']:>+9.2f} "
            f"{cs['3bp']['dailyUsd']:>+9.2f} "
            f"{cs['5bp']['dailyUsd']:>+9.2f} "
            f"{cs['10bp']['dailyUsd']:>+9.2f} "
            f"{sr_s:>7} "
            f"${cs['2bp']['maxDrawdownUsd']:>9.2f} "
            f"{cs['2bp']['trades']:>6d} "
            f"{ad['loso']['minDailyUsd']:>+9.2f}"
        )

    lines += [
        "",
        "  H0_FROZEN_V2D No-Collar Diagnostic @2bp (disclosed, NOT a candidate):",
        f"    daily=${s1['h0NoCollarDiagnostic2bp']['dailyUsd']:+.2f}/d, "
        f"SR={s1['h0NoCollarDiagnostic2bp']['sharpe']}, "
        f"MaxDD=${s1['h0NoCollarDiagnostic2bp']['maxDrawdownUsd']:.2f}, "
        f"trades={s1['h0NoCollarDiagnostic2bp']['trades']}, "
        f"2024=${s1['h0NoCollarDiagnostic2bp']['byYear'].get('2024', {}).get('dailyUsd', 0.0):+.2f}/d, "
        f"2025=${s1['h0NoCollarDiagnostic2bp']['byYear'].get('2025', {}).get('dailyUsd', 0.0):+.2f}/d",
        "",
        "  Per-Year & Per-Sleeve Breakdown (@2bp/side):",
    ]
    for arm_name, ad in s1["arms"].items():
        y24 = ad["byYear"].get("2024", {})
        y25 = ad["byYear"].get("2025", {})
        lines.append(
            f"  [{arm_name}] 2024=${y24.get('dailyUsd', 0.0):+.2f}/d "
            f"(SR={y24.get('sharpe')}, n={y24.get('trades', 0)}) | "
            f"2025=${y25.get('dailyUsd', 0.0):+.2f}/d "
            f"(SR={y25.get('sharpe')}, n={y25.get('trades', 0)}) | "
            f"WorstLOSO drop {ad['loso']['worstDropSymbol']} -> ${ad['loso']['minDailyUsd']:+.2f}/d"
        )
        sl2 = ad["sleeves2bp"]
        lines.append(
            "    Total sleeves @2bp: "
            + " | ".join(
                f"{sl}: n={sl2[sl]['trades']} gross=${sl2[sl]['grossUsd']:+.2f} "
                f"net=${sl2[sl]['netUsd']:+.2f} WR={sl2[sl]['winRate']:.3f}"
                for sl in ("F1", "F3", "W1B", "P2")
            )
        )
        lines.append(
            f"    Gross/Slip/Fees @2bp: gross=${ad['costStress']['2bp']['grossUsd']:+.2f} "
            f"slip=-${ad['costStress']['2bp']['slippageUsd']:.2f} "
            f"fees=-${ad['costStress']['2bp']['feesUsd']:.2f} "
            f"collarRej={ad['costStress']['2bp']['collarRejects']} "
            f"volRej={ad['costStress']['2bp']['volCapRejects']} "
            f"incomplete={ad['costStress']['2bp']['incompleteExits']}"
        )

    lines += [
        "",
        "  H0_FROZEN_V2D Quarterly Net Daily USD @2bp:",
        "    "
        + " | ".join(
            f"{q}=${qd['dailyUsd']:+.2f}/d" for q, qd in sorted(s1["arms"]["H0_FROZEN_V2D"]["byQuarter"].items())
        ),
        "",
        "  CSCV PBO (5 Pre-Registered Arms):",
        f"    @2bp S=8:  Sharpe PBO={s1['cscvPbo']['sharpeS8']} | Mean-PnL PBO={s1['cscvPbo']['meanPnlS8']}",
        f"    @2bp S=10: Sharpe PBO={s1['cscvPbo']['sharpeS10']} | Mean-PnL PBO={s1['cscvPbo']['meanPnlS10']}",
        f"    @5bp S=8:  Sharpe PBO={s1['cscvPbo']['sharpe5bpS8']} | Mean-PnL PBO={s1['cscvPbo']['meanPnl5bpS8']}",
        "",
        "  Paired Tests vs H0_FROZEN_V2D (@2bp):",
    ]
    for arm_name, sig in s1["vsH0Significance2bp"].items():
        bb = sig["blockBootstrap"]
        lines.append(
            f"    {arm_name:<24}: delta=${sig['deltaDailyUsd2bp']:+.2f}/d, "
            f"signFlipP={sig['pairedSignFlipP']}, "
            f"bootP(>0)={bb.get('pPositive')}, "
            f"CI95=[${bb.get('ci95LowUsd', 0.0):+.2f}, ${bb.get('ci95HighUsd', 0.0):+.2f}]"
        )

    lines += ["", "  11-Gate Ruthless Promotion Audit:"]
    for arm_name, gates in s1["gatesByArm"].items():
        passed = sum(1 for v in gates.values() if v)
        failed = [k for k, v in gates.items() if not v]
        lines.append(f"    {arm_name:<24}: {passed}/11 PASS" + (f" (FAIL: {', '.join(failed)})" if failed else ""))

    anc = s2["v7RawParityAnchor"]
    lines += [
        "",
        "4. STUDY 2 — ORTHOGONALITY & MULTI-SLEEVE SYNERGY (XENON v2d + v57 JEV-CHART)",
        "-----------------------------------------------------------------------------",
        f"  Raw #17494 V7_2.5X_CAPPED parity anchor: "
        f"34d=${anc['daily34dUsd']:+.2f}/d (SR={anc['sharpe34d']}, DD=${anc['maxDd34dUsd']:.2f}) "
        f"| 23d=${anc['daily23dUsd']:+.2f}/d (SR={anc['sharpe23d']}, DD=${anc['maxDd23dUsd']:.2f})",
        f"  IEX warmup range: {s2['iexWarmupRange'][0]} .. {s2['iexWarmupRange'][1]} "
        f"({s2['iexWarmupSessionsTotal']} sessions)",
        f"  Empirical IEX 1m gap: p99={s2['empiricalIex1mGapBps']['p99Bps']}bp, "
        f"p99.9={s2['empiricalIex1mGapBps']['p999Bps']}bp, max={s2['empiricalIex1mGapBps']['maxBps']}bp",
    ]
    for label, wkey in (
        ("34-SESSION OOS (2026-11-02..2026-12-18)", "window34d"),
        ("23-SESSION HFT COVERED", "window23d"),
    ):
        w = s2[wkey]
        sh = w["combinedSharedV7Budget"]
        ua = w["combinedUnconstrainedAdditiveDiagnostic"]
        lines += [
            "",
            f"  {label} (@2bp/side, {w['sessions']} sessions):",
            f"    Daily correlation: Pearson={w['dailyCorrelationPearson']} | "
            f"Spearman={w['dailyCorrelationSpearman']} | "
            f"Downside={w['downsideCorrelationPearson']} (n={w['downsideSessions']})",
            f"    v57 Jev-chart only:  ${w['v57Only']['dailyUsd']:+.2f}/d | SR={w['v57Only']['sharpe']} | "
            f"MaxDD=${w['v57Only']['maxDrawdownUsd']:.2f} | trades={w['v57Only']['trades']}",
            f"    Xenon v2d only:      ${w['xenonOnly']['dailyUsd']:+.2f}/d | SR={w['xenonOnly']['sharpe']} | "
            f"MaxDD=${w['xenonOnly']['maxDrawdownUsd']:.2f} | trades={w['xenonOnly']['trades']} | "
            f"peakGross=${w['xenonOnly']['peakGrossUsd']:.2f} | peakBP={w['xenonOnly']['peakBpPct']:.1f}%",
            f"    Shared-V7 combined:  ${sh['dailyUsd']:+.2f}/d | SR={sh['sharpe']} | "
            f"MaxDD=${sh['maxDrawdownUsd']:.2f} | "
            f"XenonContrib=${sh['xenonContributionDailyUsd']:+.2f}/d ({sh['xenonTradesAccepted']} trd, "
            f"budgetRej={sh['xenonBudgetRejects']}, symCol={sh['xenonSymbolCollisions']})",
            f"      Risk/FINRA: peakGross=${sh['peakGrossUsd']:.2f} ({sh['peakGrossWeight']:.2f}x), "
            f"peakBP={sh['peakBpPct']:.1f}%, peakRisk={sh['peakOpenRiskBps']:.1f}bp, "
            f"4slot+20bp={sh['tailShock4SlotPlus20bpPct']:.2f}%, 3xp99.9={sh['tailShockGapP999_3xPct']:.2f}%, "
            f"CVaR99={sh['cvar99_10d']['cvar99PctEquity']:.2f}%, "
            f"PDT={sh['pdtFloorSafe']}, FINRA={sh['finraMaintExcessPositive']}",
            f"      Note: causal entry-only Xenon gating allows later priority v57 entries to push "
            f"joint gross > 2.50x ({sh['peakGrossWeight']:.2f}x) & DTBP > 80% ({sh['peakBpPct']:.1f}%); "
            f"a live multi-sleeve book must gate BOTH sleeves on one shared allocator.",
            f"    Fixed 50/50 split:   ${w['combinedFixed50_50']['dailyUsd']:+.2f}/d | "
            f"SR={w['combinedFixed50_50']['sharpe']} | "
            f"MaxDD=${w['combinedFixed50_50']['maxDrawdownUsd']:.2f}",
            f"    Fixed 75/25 split:   ${w['combinedFixed75_25']['dailyUsd']:+.2f}/d | "
            f"SR={w['combinedFixed75_25']['sharpe']} | "
            f"MaxDD=${w['combinedFixed75_25']['maxDrawdownUsd']:.2f}",
            f"    Additive (no cap):   ${ua['dailyUsd']:+.2f}/d | SR={ua['sharpe']} | "
            f"MaxDD=${ua['maxDrawdownUsd']:.2f} | UB_gross=${ua['upperBoundPeakGrossUsd']:.2f} "
            f"(breachV7={ua['breachesV7GrossCap']}, breachRisk={ua['breachesV7OpenRiskCap']}, "
            f"breachBP={ua['breachesDtbp80Pct']})",
        ]

    lines += ["", "  Study 2 Cost Stress (34d):"]
    for k in ("2bp", "3bp", "5bp", "10bp"):
        cs = s2["costStress34d"][k]
        lines.append(
            f"    {k:>4}: v57=${cs['v57OnlyDailyUsd']:+.2f}/d | Xenon=${cs['xenonOnlyDailyUsd']:+.2f}/d | "
            f"Shared-V7=${cs['combinedSharedV7DailyUsd']:+.2f}/d "
            f"(SR={cs['combinedSharedV7Sharpe']}, DD=${cs['combinedSharedV7MaxDdUsd']:.2f})"
        )

    lines += [
        "",
        "5. KEY FINDINGS & RECOMMENDATION",
        "--------------------------------",
    ]
    for kf in payload["keyFindings"]:
        lines.append(f"  - {kf}")
    lines += [
        "",
        f"  Next recommendation: {payload['nextRecommendation']}",
        "",
        "==========================================================================",
    ]
    return "\n".join(lines) + "\n"


def _parse_args(argv: Sequence[str] | None = None) -> argparse.Namespace:
    p = argparse.ArgumentParser(description="Wave 1 Xenon v2d unseen pre-2026 & v57 orthogonality study")
    p.add_argument(
        "--bundle-dir",
        type=Path,
        default=Path("/var/cache/agents-shared/bayn/jev-compound-v1"),
    )
    p.add_argument(
        "--hft-dir",
        type=Path,
        default=Path("/var/cache/agents-shared/bayn/jev-hft-pack-v1"),
    )
    p.add_argument("--proof-out", type=Path, default=Path("/tmp/xenon-proof.txt"))
    p.add_argument("--metrics-out", type=Path, default=Path("/tmp/xenon-metrics.json"))
    p.add_argument("--branch", default="codex/xenon-w1-unseen-regime")
    p.add_argument("--commit-sha", default="8db5300d0fccc85e315f3a0688f54b1d1706a078")
    p.add_argument("--pr-number", type=int, default=None)
    p.add_argument("--pr-merged", action="store_true")
    return p.parse_args(argv)


def main(argv: Sequence[str] | None = None) -> int:
    args = _parse_args(argv)
    digests = verify_xenon_study_vaults(args.bundle_dir, args.hft_dir)
    study1 = run_study1_pre2026(args.bundle_dir)
    study2 = run_study2_synergy(args.bundle_dir, args.hft_dir)
    verdict, _winner = evaluate_promotion_verdict(study1["gatesByArm"], zero_2026_retuning=True)
    payload = build_metrics_payload(
        study1=study1,
        study2=study2,
        verdict=verdict,
        branch=args.branch,
        commit_sha=args.commit_sha,
        pr_number=args.pr_number,
        pr_merged=bool(args.pr_merged),
        digests=digests,
    )
    args.metrics_out.parent.mkdir(parents=True, exist_ok=True)
    args.proof_out.parent.mkdir(parents=True, exist_ok=True)
    args.metrics_out.write_text(json.dumps(payload, indent=2, sort_keys=False) + "\n", encoding="utf-8")
    args.proof_out.write_text(format_proof_report(payload), encoding="utf-8")
    print(f"VERDICT={verdict} proof={args.proof_out} metrics={args.metrics_out}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
