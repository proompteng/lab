"""Causal 1-minute opening-microstructure replay, opportunity frontier, and harness integration.

Pure NumPy (no PyTorch dependency). Evaluates strictly pre-frozen intraday hypotheses
under Bayn PAPER risk limits (one capital slot, 20% of NAV, max 45-minute hold, no leverage,
zero overnight exposure) with explicit regulatory fees, per-side execution cost stress,
unconditional META pre-2022-06-09 isolation, and clean-room future-mutation causality checks.
"""

from __future__ import annotations

import hashlib
import math
from collections.abc import Sequence
from dataclasses import asdict, dataclass
from datetime import UTC, datetime, timedelta
from typing import Any, Literal
from zoneinfo import ZoneInfo

import numpy as np

from bayn_research.harness._storage import SHA256, canonical
from bayn_research.harness.catalog import CATALOG, Split
from bayn_research.harness.evaluator import (
    COST_BPS as HARNESS_RT_BPS,
)
from bayn_research.harness.evaluator import (
    DailyGrid,
    ExecutionAudit,
)
from bayn_research.harness.evaluator import (
    evaluate as harness_evaluate,
)
from bayn_research.intraday.dataset import session_date, verified_file

__all__ = [
    "CORE_5M_SHA256",
    "DEV_CATALOG_CADENCE",
    "DEV_CATALOG_MAX_BARS",
    "DISCOVERY_END_DATE",
    "HARNESS_RT_BPS",
    "JEV_PRIMARY_SYMBOLS",
    "JEV_SECTORS",
    "MAX_HOLD_MINUTES",
    "MAX_SLOT_WEIGHT",
    "META_CUTOVER_DATE",
    "MIN_EFFECTIVE_STOP_BPS",
    "NAV_USD",
    "OPEN_1M_SHA256",
    "PER_SIDE_STRESS_BPS",
    "PRE_FROZEN_ARMS",
    "UNCONSTRAINED_DIAGNOSTIC_ARMS",
    "V50_ELIGIBLE_ARMS",
    "V50_RISK_BUDGET_BPS",
    "VALIDATION_START_DATE",
    "ArmResult",
    "ArmSpec",
    "DevPanel",
    "UnpricedExitRecord",
    "compute_opportunity_ceiling",
    "evaluate_family_with_harness",
    "family_sha256",
    "load_dev_panel",
    "load_synthetic_panel_for_test",
    "replay_arm",
    "run_arm_adversarial_stresses",
    "slice_panel",
    "validate_selection_eligible_arm",
    "verify_strict_causality",
]

NAV_USD = 92_773.0
MAX_SLOT_WEIGHT = 0.20
V50_RISK_BUDGET_BPS = 18.0
MIN_EFFECTIVE_STOP_BPS = 15.0
MIN_BAR_DOLLAR_VOLUME_USD = 250_000.0
MAX_HOLD_MINUTES = 45

JEV_PRIMARY_SYMBOLS: tuple[str, ...] = (
    "AAPL",
    "AMZN",
    "GOOGL",
    "INTC",
    "META",
    "MSFT",
    "MU",
    "NFLX",
    "NVDA",
    "TSLA",
)
JEV_SECTORS: dict[str, str] = {
    "AAPL": "mega_tech",
    "AMZN": "mega_tech",
    "GOOGL": "mega_tech",
    "MSFT": "mega_tech",
    "META": "mega_tech",
    "NFLX": "mega_tech",
    "NVDA": "semis",
    "MU": "semis",
    "INTC": "semis",
    "TSLA": "auto_ev",
}

META_CUTOVER_DATE = "2022-06-09"
DISCOVERY_END_DATE = "2021-06-30"
VALIDATION_START_DATE = "2021-07-01"

OPEN_1M_SHA256 = "dc8808c0d27dedb99b2075a48f5936bfe5f6826328246034e667f3e9f9a3eb5b"
CORE_5M_SHA256 = "83de6569fe6e8131f21df0b30dc28882e7fa337e6f0d6677af8597efa2fc2f42"

# Authorized whole-object DEV panels registered in bayn_research.harness.catalog.CATALOG.
DEV_CATALOG_CADENCE: dict[str, int] = {
    "open-1m-2019-2022": 1,
    "core-5m-2019-2022": 5,
}
DEV_CATALOG_MAX_BARS: dict[str, int] = {
    "open-1m-2019-2022": 120,
    "core-5m-2019-2022": 78,
}
_SEALED_CATALOG_SHA256S = frozenset(entry.sha256 for entry in CATALOG.values() if entry.sealed)

PER_SIDE_STRESS_BPS: tuple[float, ...] = (0.0, 0.5, 1.0, 2.0, 3.0, 5.0)
ANNUAL_SESSIONS = 252

# Effective-dated Alpaca 2026-10-12 regulatory fee proxy (mirrors services/bayn/src/strategy/execution-model/fees.ts)
SEC_SELL_BPS = 0.206
TAF_2026_SELL_PER_SHARE_USD = 0.0
CAT_PER_SHARE_USD = 3e-6
FEE_ROUNDING_INCREMENT_USD = 0.01

# Historical 2023 TAF sensitivity (SEC 34-94644 / FINRA SR-FINRA-2020-032)
TAF_2023_SELL_PER_SHARE_USD = 0.000145
TAF_2023_MAX_PER_ORDER_USD = 7.27

_NY_TZ = ZoneInfo("America/New_York")
_ETF_EXCLUSIONS = frozenset({"SPY", "QQQ", "IWM", "SMH", "XLK", "TLT"})


@dataclass(frozen=True)
class ArmSpec:
    """Immutable specification of a single pre-frozen intraday strategy arm."""

    name: str
    panel: Literal["open-1m", "core-5m"]
    mode: Literal["bar0", "idio_vwap", "hybrid"]
    bar0_thr_bps: float | None = None
    bar0_hold_min: int = 15
    vwap_thr_bps: float | None = None
    stop_bps: float = 250.0
    max_hold_min: int = 45
    risk_budget_bps: float | None = None
    max_trades_day: int = 4
    cooldown_min: int = 15
    min_dec_bar: int = 5
    max_dec_bar: int | None = 74
    no_new_entry_last_min: int = 60
    skip_early_closes: bool = False
    allow_longs: bool = True
    allow_shorts: bool = True
    target_price_offset_bps: float | None = None
    benchmark_symbol: str = "QQQ"
    min_dollar_volume_usd: float = MIN_BAR_DOLLAR_VOLUME_USD
    eligible_for_selection: bool = True


def validate_selection_eligible_arm(arm: ArmSpec) -> None:
    """Fail closed unless `arm` satisfies live v50 risk-parity, hold, and selection constraints."""
    if not arm.eligible_for_selection:
        raise ValueError(f"arm {arm.name!r} is marked diagnostic-only (not eligible for selection)")
    if arm.risk_budget_bps is None or not (0.0 < arm.risk_budget_bps <= V50_RISK_BUDGET_BPS):
        raise ValueError(
            f"arm {arm.name!r} violates v50 risk budget: expected 0 < risk_budget_bps <= {V50_RISK_BUDGET_BPS}, "
            f"got {arm.risk_budget_bps!r}"
        )
    if not (1 <= arm.max_hold_min <= MAX_HOLD_MINUTES) or not (1 <= arm.bar0_hold_min <= MAX_HOLD_MINUTES):
        raise ValueError(
            f"arm {arm.name!r} exceeds v50 max hold ({MAX_HOLD_MINUTES}m): "
            f"bar0_hold_min={arm.bar0_hold_min}, max_hold_min={arm.max_hold_min}"
        )
    if not (math.isfinite(arm.stop_bps) and arm.stop_bps > 0.0):
        raise ValueError(f"arm {arm.name!r} requires finite stop_bps > 0, got {arm.stop_bps!r}")
    if arm.max_trades_day < 1:
        raise ValueError(f"arm {arm.name!r} requires max_trades_day >= 1, got {arm.max_trades_day!r}")
    if arm.cooldown_min < 0:
        raise ValueError(f"arm {arm.name!r} requires cooldown_min >= 0, got {arm.cooldown_min!r}")
    if arm.min_dec_bar < 0:
        raise ValueError(f"arm {arm.name!r} requires min_dec_bar >= 0, got {arm.min_dec_bar!r}")
    if arm.max_dec_bar is not None and arm.max_dec_bar < arm.min_dec_bar:
        raise ValueError(
            f"arm {arm.name!r} requires max_dec_bar >= min_dec_bar, "
            f"got max_dec_bar={arm.max_dec_bar!r} < min_dec_bar={arm.min_dec_bar!r}"
        )
    if arm.target_price_offset_bps is not None and not (
        math.isfinite(arm.target_price_offset_bps) and arm.target_price_offset_bps > 0.0
    ):
        raise ValueError(
            f"arm {arm.name!r} requires finite target_price_offset_bps > 0, got {arm.target_price_offset_bps!r}"
        )


# Selection-eligible v50-sized family: unchanged signals/thresholds/stops/holds, strictly 18bp portfolio stop risk.
V50_ELIGIBLE_ARMS: tuple[ArmSpec, ...] = (
    ArmSpec(
        name="V50_M1_BAR0_100_15M",
        panel="open-1m",
        mode="bar0",
        bar0_thr_bps=100.0,
        bar0_hold_min=15,
        vwap_thr_bps=None,
        stop_bps=250.0,
        max_hold_min=15,
        risk_budget_bps=V50_RISK_BUDGET_BPS,
        max_trades_day=1,
        min_dec_bar=0,
        max_dec_bar=0,
        eligible_for_selection=True,
    ),
    ArmSpec(
        name="V50_M1_BAR0_125_15M",
        panel="open-1m",
        mode="bar0",
        bar0_thr_bps=125.0,
        bar0_hold_min=15,
        vwap_thr_bps=None,
        stop_bps=250.0,
        max_hold_min=15,
        risk_budget_bps=V50_RISK_BUDGET_BPS,
        max_trades_day=1,
        min_dec_bar=0,
        max_dec_bar=0,
        eligible_for_selection=True,
    ),
    ArmSpec(
        name="V50_M1_BAR0_100_30M_S150",
        panel="open-1m",
        mode="bar0",
        bar0_thr_bps=100.0,
        bar0_hold_min=30,
        vwap_thr_bps=None,
        stop_bps=150.0,
        max_hold_min=30,
        risk_budget_bps=V50_RISK_BUDGET_BPS,
        max_trades_day=1,
        min_dec_bar=0,
        max_dec_bar=0,
        eligible_for_selection=True,
    ),
    ArmSpec(
        name="V50_M2_IDIO_VWAP_150_1M",
        panel="open-1m",
        mode="idio_vwap",
        bar0_thr_bps=None,
        vwap_thr_bps=150.0,
        stop_bps=250.0,
        max_hold_min=45,
        risk_budget_bps=V50_RISK_BUDGET_BPS,
        max_trades_day=4,
        cooldown_min=15,
        min_dec_bar=5,
        max_dec_bar=74,
        eligible_for_selection=True,
    ),
    ArmSpec(
        name="V50_M2_IDIO_VWAP_200_1M",
        panel="open-1m",
        mode="idio_vwap",
        bar0_thr_bps=None,
        vwap_thr_bps=200.0,
        stop_bps=250.0,
        max_hold_min=45,
        risk_budget_bps=V50_RISK_BUDGET_BPS,
        max_trades_day=4,
        cooldown_min=15,
        min_dec_bar=5,
        max_dec_bar=74,
        eligible_for_selection=True,
    ),
    ArmSpec(
        name="V50_M2_IDIO_VWAP_200_1M_S150",
        panel="open-1m",
        mode="idio_vwap",
        bar0_thr_bps=None,
        vwap_thr_bps=200.0,
        stop_bps=150.0,
        max_hold_min=45,
        risk_budget_bps=V50_RISK_BUDGET_BPS,
        max_trades_day=4,
        cooldown_min=15,
        min_dec_bar=5,
        max_dec_bar=74,
        eligible_for_selection=True,
    ),
    ArmSpec(
        name="V50_M3_HYBRID_OPEN_1M",
        panel="open-1m",
        mode="hybrid",
        bar0_thr_bps=100.0,
        bar0_hold_min=15,
        vwap_thr_bps=200.0,
        stop_bps=250.0,
        max_hold_min=45,
        risk_budget_bps=V50_RISK_BUDGET_BPS,
        max_trades_day=4,
        cooldown_min=15,
        min_dec_bar=5,
        max_dec_bar=74,
        eligible_for_selection=True,
    ),
    ArmSpec(
        name="V50_M4_IDIO_VWAP_200_5M",
        panel="core-5m",
        mode="idio_vwap",
        bar0_thr_bps=None,
        vwap_thr_bps=200.0,
        stop_bps=250.0,
        max_hold_min=45,
        risk_budget_bps=V50_RISK_BUDGET_BPS,
        max_trades_day=6,
        cooldown_min=15,
        min_dec_bar=1,
        max_dec_bar=None,
        no_new_entry_last_min=60,
        skip_early_closes=True,
        eligible_for_selection=True,
    ),
)

# Diagnostic-only unconstrained slot-cap arms (risk_budget_bps=None). NEVER eligible for selection or freeze.
UNCONSTRAINED_DIAGNOSTIC_ARMS: tuple[ArmSpec, ...] = (
    ArmSpec(
        name="M1_BAR0_100_15M",
        panel="open-1m",
        mode="bar0",
        bar0_thr_bps=100.0,
        bar0_hold_min=15,
        vwap_thr_bps=None,
        stop_bps=250.0,
        max_hold_min=15,
        risk_budget_bps=None,
        max_trades_day=1,
        min_dec_bar=0,
        max_dec_bar=0,
        eligible_for_selection=False,
    ),
    ArmSpec(
        name="M1_BAR0_125_15M",
        panel="open-1m",
        mode="bar0",
        bar0_thr_bps=125.0,
        bar0_hold_min=15,
        vwap_thr_bps=None,
        stop_bps=250.0,
        max_hold_min=15,
        risk_budget_bps=None,
        max_trades_day=1,
        min_dec_bar=0,
        max_dec_bar=0,
        eligible_for_selection=False,
    ),
    ArmSpec(
        name="M2_IDIO_VWAP_150_1M",
        panel="open-1m",
        mode="idio_vwap",
        bar0_thr_bps=None,
        vwap_thr_bps=150.0,
        stop_bps=250.0,
        max_hold_min=45,
        risk_budget_bps=None,
        max_trades_day=4,
        cooldown_min=15,
        min_dec_bar=5,
        max_dec_bar=74,
        eligible_for_selection=False,
    ),
    ArmSpec(
        name="M2_IDIO_VWAP_200_1M",
        panel="open-1m",
        mode="idio_vwap",
        bar0_thr_bps=None,
        vwap_thr_bps=200.0,
        stop_bps=250.0,
        max_hold_min=45,
        risk_budget_bps=None,
        max_trades_day=4,
        cooldown_min=15,
        min_dec_bar=5,
        max_dec_bar=74,
        eligible_for_selection=False,
    ),
    ArmSpec(
        name="M3_HYBRID_OPEN_1M",
        panel="open-1m",
        mode="hybrid",
        bar0_thr_bps=100.0,
        bar0_hold_min=15,
        vwap_thr_bps=200.0,
        stop_bps=250.0,
        max_hold_min=45,
        risk_budget_bps=None,
        max_trades_day=4,
        cooldown_min=15,
        min_dec_bar=5,
        max_dec_bar=74,
        eligible_for_selection=False,
    ),
    ArmSpec(
        name="M4_IDIO_VWAP_200_5M",
        panel="core-5m",
        mode="idio_vwap",
        bar0_thr_bps=None,
        vwap_thr_bps=200.0,
        stop_bps=250.0,
        max_hold_min=45,
        risk_budget_bps=None,
        max_trades_day=6,
        cooldown_min=15,
        min_dec_bar=1,
        max_dec_bar=None,
        no_new_entry_last_min=60,
        skip_early_closes=True,
        eligible_for_selection=False,
    ),
)

PRE_FROZEN_ARMS: tuple[ArmSpec, ...] = V50_ELIGIBLE_ARMS


def family_sha256(arms: Sequence[ArmSpec] = PRE_FROZEN_ARMS) -> str:
    """Return canonical SHA-256 digest over an ordered family of frozen arm specs."""
    payload = [asdict(arm) for arm in arms]
    return hashlib.sha256(canonical(payload)).hexdigest()


@dataclass(frozen=True)
class DevPanel:
    """Verified, float64-decoded intraday panel with META pre-2022-06-09 unconditionally masked."""

    dates: tuple[str, ...]
    symbols: tuple[str, ...]
    max_bars: np.ndarray  # (T,) int64
    open_px: np.ndarray  # (T, N) float64
    prev_close: np.ndarray | None  # (T, N) float64 or None
    ohlcvw: np.ndarray  # (T, N, B, 5) float64: open, high, low, close, vwap
    volume: np.ndarray  # (T, N, B) float64
    eligible_mask: np.ndarray  # (T, N) bool
    bar_minutes: int
    sha256: str
    meta_masked_sessions: int

    @property
    def num_sessions(self) -> int:
        return len(self.dates)

    @property
    def num_symbols(self) -> int:
        return len(self.symbols)

    @property
    def num_bars(self) -> int:
        return int(self.ohlcvw.shape[2])


def _labels(values: np.ndarray, name: str) -> tuple[str, ...]:
    if values.ndim != 1 or not values.size or values.dtype.kind != "U":
        raise ValueError(f"{name} must be a nonempty string vector")
    labels = tuple(str(v) for v in values.tolist())
    if len(set(labels)) != len(labels) or not all(label.strip() for label in labels):
        raise ValueError(f"{name} must be unique and nonempty")
    return labels


def _mask_meta_pre_cutover(
    dates: tuple[str, ...],
    symbols: tuple[str, ...],
    open_px: np.ndarray,
    prev_close: np.ndarray | None,
    ohlcvw: np.ndarray,
    volume: np.ndarray,
    eligible_mask: np.ndarray,
) -> int:
    """Unconditionally wipe META observations prior to 2022-06-09 (issuer ambiguity)."""
    if "META" not in symbols:
        return 0
    meta_idx = symbols.index("META")
    masked = 0
    for t, dstr in enumerate(dates):
        if dstr < META_CUTOVER_DATE:
            open_px[t, meta_idx] = np.nan
            if prev_close is not None:
                prev_close[t, meta_idx] = np.nan
            ohlcvw[t, meta_idx, :, :] = np.nan
            volume[t, meta_idx, :] = np.nan
            eligible_mask[t, meta_idx] = False
            masked += 1
    return masked


def _decode_verified_npz(
    path: str,
    expected_sha256: str,
    *,
    bar_minutes: int,
    start_date: str | None = None,
    end_date: str | None = None,
) -> DevPanel:
    """Verify SHA-256 before decoding a compact NPZ panel and mask META before 2022-06-09."""
    if not isinstance(expected_sha256, str) or not SHA256.fullmatch(expected_sha256):
        raise PermissionError("expected a pinned 64-character lowercase SHA-256 digest")
    if bar_minutes not in (1, 5):
        raise ValueError("bar_minutes must be 1 or 5")
    if start_date is not None:
        session_date(start_date)
    if end_date is not None:
        session_date(end_date)

    with verified_file(path, expected_sha256) as (stream, digest), np.load(stream, allow_pickle=False) as pack:
        if len(set(pack.files)) != len(pack.files):
            raise ValueError("duplicate NPZ member")
        dates = tuple(session_date(d) for d in _labels(pack["dates"], "dates"))
        if dates != tuple(sorted(dates)):
            raise ValueError("dates must be strictly increasing")
        symbols = _labels(pack["symbols"], "symbols")
        t, n = len(dates), len(symbols)

        max_bars_raw = pack["max_bars"]
        if max_bars_raw.dtype != np.int16 or max_bars_raw.shape != (t,):
            raise ValueError(f"expected max_bars ({t},) int16")
        max_bars = max_bars_raw.astype(np.int64)

        open_px_raw = pack["open_px"]
        if open_px_raw.dtype != np.float32 or open_px_raw.shape != (t, n):
            raise ValueError(f"expected open_px ({t}, {n}) float32")
        rel_raw = pack["rel_ohlcvw"]
        if rel_raw.dtype != np.float16 or rel_raw.ndim != 4 or rel_raw.shape[:2] != (t, n) or rel_raw.shape[-1] != 5:
            raise ValueError(f"expected rel_ohlcvw ({t}, {n}, B, 5) float16")
        b = int(rel_raw.shape[2])
        if not bool(((max_bars >= 1) & (max_bars <= b)).all()):
            raise ValueError("max_bars outside [1, B]")

        closed = np.arange(b, dtype=np.int64)[None, :] >= max_bars[:, None]
        rel_f32 = rel_raw.astype(np.float32)
        if bool((np.isfinite(rel_f32).any(axis=(1, 3)) & closed).any()):
            raise ValueError("finite price at or beyond max_bars")
        if bool(np.isinf(open_px_raw).any() or (open_px_raw <= 0).any() or np.isinf(rel_f32).any()):
            raise ValueError("invalid open_px or relative price")
        if bool((np.isfinite(rel_f32).any(axis=(2, 3)) & np.isnan(open_px_raw)).any()):
            raise ValueError("missing open_px for observed prices")

        prices = ((1.0 + rel_f32) * open_px_raw[:, :, None, None]).astype(np.float64)
        if bool(np.isinf(prices).any() or (np.isfinite(prices) & (prices <= 0.0)).any()):
            raise ValueError("invalid reconstructed price")

        log_vol_raw = pack["log1p_vol"]
        if log_vol_raw.dtype != np.float16 or log_vol_raw.shape != (t, n, b):
            raise ValueError(f"expected log1p_vol ({t}, {n}, {b}) float16")
        volume = np.expm1(log_vol_raw.astype(np.float32)).astype(np.float64)
        if bool(np.isinf(volume).any() or (np.isfinite(volume) & (volume < 0.0)).any()):
            raise ValueError("invalid volume")
        volume[:, :, :] = np.where(closed[:, None, :], np.nan, volume)

        prev_close: np.ndarray | None = None
        if "prev_close" in pack.files:
            pc_raw = pack["prev_close"]
            if pc_raw.dtype != np.float32 or pc_raw.shape != (t, n):
                raise ValueError(f"expected prev_close ({t}, {n}) float32")
            prev_close = pc_raw.astype(np.float64)

        open_px = open_px_raw.astype(np.float64)
        eligible = np.isfinite(open_px) & (open_px > 0.0)
        masked = _mask_meta_pre_cutover(dates, symbols, open_px, prev_close, prices, volume, eligible)

    panel = DevPanel(
        dates=dates,
        symbols=symbols,
        max_bars=max_bars,
        open_px=open_px,
        prev_close=prev_close,
        ohlcvw=prices,
        volume=volume,
        eligible_mask=eligible,
        bar_minutes=bar_minutes,
        sha256=digest,
        meta_masked_sessions=masked,
    )
    if start_date is not None or end_date is not None:
        return slice_panel(panel, start_date=start_date, end_date=end_date)
    return panel


def load_dev_panel(
    path: str,
    catalog_name: str,
    *,
    expected_sha256: str | None = None,
    bar_minutes: int | None = None,
    start_date: str | None = None,
    end_date: str | None = None,
) -> DevPanel:
    """Enforce the registered DEV catalog BEFORE any disk I/O, then decode and mask META."""
    if catalog_name not in CATALOG:
        raise PermissionError(f"unregistered catalog object: {catalog_name}")
    entry = CATALOG[catalog_name]
    if entry.sealed or entry.splits != (Split.DEV,):
        raise PermissionError(f"sealed or mixed-split catalog object refused: {catalog_name}")
    if catalog_name not in DEV_CATALOG_CADENCE:
        raise PermissionError(f"unsupported DEV catalog cadence: {catalog_name}")
    expected_cadence = DEV_CATALOG_CADENCE[catalog_name]
    if bar_minutes is not None and bar_minutes != expected_cadence:
        raise ValueError(f"cadence mismatch for {catalog_name}: expected {expected_cadence}m, got {bar_minutes}m")
    if expected_sha256 is not None and (not expected_sha256 or expected_sha256 != entry.sha256):
        raise PermissionError(f"expected_sha256 does not match registered DEV catalog digest for {catalog_name}")

    panel = _decode_verified_npz(
        path,
        entry.sha256,
        bar_minutes=expected_cadence,
        start_date=None,
        end_date=None,
    )
    if panel.dates[0] < entry.start or panel.dates[-1] > entry.end:
        raise ValueError(
            f"panel date bounds [{panel.dates[0]}, {panel.dates[-1]}] exceed registered {catalog_name} "
            f"[{entry.start}, {entry.end}]"
        )
    if panel.num_bars > DEV_CATALOG_MAX_BARS[catalog_name]:
        raise ValueError(
            f"panel bar count {panel.num_bars} exceeds registered {catalog_name} cap "
            f"{DEV_CATALOG_MAX_BARS[catalog_name]}"
        )
    if start_date is not None or end_date is not None:
        return slice_panel(panel, start_date=start_date, end_date=end_date)
    return panel


def load_synthetic_panel_for_test(
    path: str,
    expected_sha256: str,
    *,
    bar_minutes: int,
    start_date: str | None = None,
    end_date: str | None = None,
) -> DevPanel:
    """Decode a SHA-pinned synthetic fixture for unit tests (refuses sealed catalog digests)."""
    if not isinstance(expected_sha256, str) or not SHA256.fullmatch(expected_sha256):
        raise PermissionError("synthetic fixture requires a valid 64-character lowercase SHA-256")
    if expected_sha256 in _SEALED_CATALOG_SHA256S:
        raise PermissionError("sealed catalog digest refused in synthetic test loader")
    return _decode_verified_npz(
        path,
        expected_sha256,
        bar_minutes=bar_minutes,
        start_date=start_date,
        end_date=end_date,
    )


def slice_panel(panel: DevPanel, *, start_date: str | None = None, end_date: str | None = None) -> DevPanel:
    """Return an immutable contiguous date slice without re-reading disk."""
    keep = np.ones(panel.num_sessions, dtype=bool)
    if start_date is not None:
        session_date(start_date)
        keep &= np.asarray([d >= start_date for d in panel.dates], dtype=bool)
    if end_date is not None:
        session_date(end_date)
        keep &= np.asarray([d <= end_date for d in panel.dates], dtype=bool)
    idx = np.flatnonzero(keep)
    if idx.size == 0:
        raise ValueError(f"empty panel slice [{start_date}, {end_date}]")
    sub_dates = tuple(panel.dates[i] for i in idx.tolist())
    masked = sum(1 for d in sub_dates if d < META_CUTOVER_DATE) if "META" in panel.symbols else 0
    return DevPanel(
        dates=sub_dates,
        symbols=panel.symbols,
        max_bars=panel.max_bars[idx].copy(),
        open_px=panel.open_px[idx].copy(),
        prev_close=None if panel.prev_close is None else panel.prev_close[idx].copy(),
        ohlcvw=panel.ohlcvw[idx].copy(),
        volume=panel.volume[idx].copy(),
        eligible_mask=panel.eligible_mask[idx].copy(),
        bar_minutes=panel.bar_minutes,
        sha256=panel.sha256,
        meta_masked_sessions=masked,
    )


def _ceil_cent(amount_usd: float) -> float:
    if amount_usd <= 0.0:
        return 0.0
    return math.ceil((amount_usd - 1e-12) / FEE_ROUNDING_INCREMENT_USD) * FEE_ROUNDING_INCREMENT_USD


def _bar_open_utc_ns(session_day: str, bar_index: int, bar_minutes: int) -> int:
    year, month, day = (int(p) for p in session_day.split("-"))
    rth_open = datetime(year, month, day, 9, 30, tzinfo=_NY_TZ) + timedelta(minutes=bar_index * bar_minutes)
    utc_dt = rth_open.astimezone(UTC)
    return int(utc_dt.timestamp() * 1_000_000_000)


@dataclass(frozen=True)
class TradeRecord:
    session_date: str
    symbol: str
    side: int  # +1 long, -1 short
    shares: int
    decision_bar: int
    entry_bar: int
    exit_bar: int
    entry_px: float
    exit_px: float
    stop_px: float
    gross_usd: float
    turnover_usd: float
    exit_reason: str
    entry_trigger: str


@dataclass(frozen=True)
class UnpricedExitRecord:
    session_date: str
    symbol: str
    side: int  # +1 long, -1 short
    shares: int
    decision_bar: int
    entry_bar: int
    entry_px: float
    stop_px: float
    deadline_bar: int
    reason: str  # "UNPRICED_MISSING_HOLD_BAR" or "UNPRICED_MISSING_EXIT"
    first_missing_hold_bar: int | None
    first_missing_cause: str
    missing_bars_during_hold: int


@dataclass(frozen=True)
class ArmResult:
    arm: ArmSpec
    dates: tuple[str, ...]
    nav_usd: float
    daily_gross_usd: np.ndarray
    daily_fees_usd: np.ndarray
    daily_fees_taf2023_usd: np.ndarray
    daily_turnover_usd: np.ndarray
    daily_trades: np.ndarray
    daily_exposures: np.ndarray  # (T, N_jev) max gross weight held per symbol-day
    daily_net_by_side_bp: dict[float, np.ndarray]
    daily_decimal_net_rt: dict[float, np.ndarray]
    observed_at_ns: np.ndarray
    decided_at_ns: np.ndarray
    filled_at_ns: np.ndarray
    peak_active_symbols: int
    trades: tuple[TradeRecord, ...]
    unpriced_exits: tuple[UnpricedExitRecord, ...]
    decision_events: tuple[tuple[str, str, int, int, int, float, float], ...]
    entry_events: tuple[tuple[str, str, int, int, int, int, float, float], ...]
    skipped_early_closes: int
    unpriced_exit_count: int
    unpriced_session_mask: np.ndarray
    complete_net_available: bool
    execution_gaps: dict[str, int]
    by_exit_reason: dict[str, int]
    by_symbol: dict[str, dict[str, float | int | bool | None]]
    by_year: dict[str, dict[str, float | int | bool | None]]
    long_summary: dict[str, float | int | bool | None]
    short_summary: dict[str, float | int | bool | None]
    tier_metrics: dict[str, dict[str, float | int | bool | None]]

    def coverage_summary(self) -> dict[str, Any]:
        total_sessions = len(self.dates)
        incomplete_sessions = int(self.unpriced_session_mask.sum())
        complete_sessions = total_sessions - incomplete_sessions
        causes: dict[str, int] = {}
        reasons: dict[str, int] = {}
        for rec in self.unpriced_exits:
            causes[rec.first_missing_cause] = causes.get(rec.first_missing_cause, 0) + 1
            reasons[rec.reason] = reasons.get(rec.reason, 0) + 1
        return {
            "total_sessions": total_sessions,
            "complete_sessions": complete_sessions,
            "incomplete_sessions": incomplete_sessions,
            "complete_session_coverage_pct": round(100.0 * complete_sessions / max(total_sessions, 1), 4),
            "priced_trades": int(self.daily_trades.sum()),
            "unpriced_exits": self.unpriced_exit_count,
            "affected_sessions": sorted({rec.session_date for rec in self.unpriced_exits}),
            "affected_symbols": sorted({rec.symbol for rec in self.unpriced_exits}),
            "unpriced_causes": dict(sorted(causes.items())),
            "unpriced_reasons": dict(sorted(reasons.items())),
        }

    def summary_dict(self, *, include_trades: bool = False) -> dict[str, Any]:
        complete = self.complete_net_available
        gross_total = float(self.daily_gross_usd.sum()) if complete else None
        out: dict[str, Any] = {
            "arm": asdict(self.arm),
            "sessions": len(self.dates),
            "start_date": self.dates[0],
            "end_date": self.dates[-1],
            "nav_usd": self.nav_usd,
            "total_trades": int(self.daily_trades.sum()),
            "active_sessions": int((self.daily_trades > 0).sum()),
            "skipped_early_closes": self.skipped_early_closes,
            "unpriced_exit_count": self.unpriced_exit_count,
            "complete_net_available": complete,
            "coverage": self.coverage_summary(),
            "unpriced_exits": [asdict(u) for u in self.unpriced_exits],
            "total_gross_usd": None if gross_total is None else round(gross_total, 4),
            "total_fees_usd_2026_proxy": None if not complete else round(float(self.daily_fees_usd.sum()), 4),
            "total_fees_usd_taf2023_sens": None if not complete else round(float(self.daily_fees_taf2023_usd.sum()), 4),
            "total_turnover_usd": None if not complete else round(float(self.daily_turnover_usd.sum()), 2),
            "gross_bps_per_rt": None
            if gross_total is None
            else _safe_bps(gross_total, float(self.daily_turnover_usd.sum())),
            "tier_metrics_per_side_bp": self.tier_metrics,
            "long_summary": self.long_summary,
            "short_summary": self.short_summary,
            "by_year": self.by_year,
            "by_symbol": self.by_symbol,
            "by_exit_reason": self.by_exit_reason,
            "execution_gaps": self.execution_gaps,
        }
        if include_trades:
            out["trades"] = [asdict(t) for t in self.trades]
        return out


def _safe_bps(pnl_usd: float, turnover_usd: float) -> float | None:
    rt_notional = turnover_usd / 2.0
    if rt_notional <= 0.0:
        return None
    return round((pnl_usd / rt_notional) * 1e4, 4)


def _compute_cvar(sorted_losses_desc: np.ndarray, confidence_pct: int) -> float:
    n = sorted_losses_desc.size
    if n == 0:
        return 0.0
    whole, rem = divmod(n * (100 - confidence_pct), 100)
    tail_mass = (whole * 100 + rem) / 100.0
    if tail_mass <= 0.0:
        return 0.0
    head = float(sorted_losses_desc[:whole].sum())
    frac = float(sorted_losses_desc[whole]) * (rem / 100.0) if whole < n else 0.0
    return (head + frac) / tail_mass


def _unavailable_tier_summary(unpriced_exit_count: int) -> dict[str, float | int | bool | None]:
    return {
        "complete_net_available": False,
        "unpriced_exit_count": unpriced_exit_count,
        "total_net_usd": None,
        "mean_daily_net_usd": None,
        "net_bps_per_rt": None,
        "days_ge_500": None,
        "pct_days_ge_500": None,
        "days_gt_1000": None,
        "pct_days_gt_1000": None,
        "sharpe": None,
        "sortino": None,
        "max_drawdown_usd": None,
        "max_drawdown_pct": None,
        "cvar_95_usd": None,
        "cvar_99_usd": None,
        "worst_1d_usd": None,
        "worst_5d_usd": None,
        "best_1d_usd": None,
        "top5_day_share": None,
        "leave_top5_out_net_usd": None,
    }


def _tier_summary(
    net_usd: np.ndarray, turnover_usd: np.ndarray, nav_usd: float, *, unpriced_exit_count: int = 0
) -> dict[str, float | int | bool | None]:
    if unpriced_exit_count > 0 or not bool(np.isfinite(net_usd).all()):
        return _unavailable_tier_summary(unpriced_exit_count)
    n = net_usd.size
    eq = np.concatenate(([0.0], np.cumsum(net_usd)))
    peaks = np.maximum.accumulate(eq)
    dd = peaks - eq
    max_dd = float(dd.max()) if dd.size else 0.0

    sd = float(net_usd.std(ddof=1)) if n > 1 else 0.0
    mean_usd = float(net_usd.mean()) if n > 0 else 0.0
    sharpe = (mean_usd / sd * math.sqrt(ANNUAL_SESSIONS)) if sd > 0.0 else 0.0
    downside = float(np.sqrt(np.mean(np.minimum(0.0, net_usd) ** 2))) if n > 0 else 0.0
    sortino = (mean_usd * math.sqrt(ANNUAL_SESSIONS) / downside) if downside > 0.0 else None

    losses_desc = np.sort(-net_usd)[::-1]
    cvar95 = _compute_cvar(losses_desc, 95)
    cvar99 = _compute_cvar(losses_desc, 99)

    worst_5d = float(np.convolve(net_usd, np.ones(5), mode="valid").min()) if n >= 5 else None
    total = float(net_usd.sum())
    top5 = float(np.sort(net_usd)[-5:].sum()) if n >= 5 else total
    leave_top5 = total - top5
    top5_share = (top5 / total) if total > 0.0 else None

    ge_500 = int((net_usd >= 500.0).sum())
    gt_1000 = int((net_usd > 1000.0).sum())

    return {
        "complete_net_available": True,
        "unpriced_exit_count": 0,
        "total_net_usd": round(total, 2),
        "mean_daily_net_usd": round(mean_usd, 4),
        "net_bps_per_rt": _safe_bps(total, float(turnover_usd.sum())),
        "days_ge_500": ge_500,
        "pct_days_ge_500": round(100.0 * ge_500 / max(n, 1), 3),
        "days_gt_1000": gt_1000,
        "pct_days_gt_1000": round(100.0 * gt_1000 / max(n, 1), 3),
        "sharpe": round(sharpe, 4),
        "sortino": None if sortino is None else round(sortino, 4),
        "max_drawdown_usd": round(max_dd, 2),
        "max_drawdown_pct": round(100.0 * max_dd / nav_usd, 4),
        "cvar_95_usd": round(cvar95, 2),
        "cvar_99_usd": round(cvar99, 2),
        "worst_1d_usd": round(float(net_usd.min()), 2),
        "worst_5d_usd": None if worst_5d is None else round(worst_5d, 2),
        "best_1d_usd": round(float(net_usd.max()), 2),
        "top5_day_share": None if top5_share is None else round(top5_share, 4),
        "leave_top5_out_net_usd": round(leave_top5, 2),
    }


_OHLC_TOLERANCE_REL = 1e-5


def _is_valid_bar(open_p: float, high_p: float, low_p: float, close_p: float, vol: float) -> bool:
    if not (
        math.isfinite(open_p)
        and math.isfinite(high_p)
        and math.isfinite(low_p)
        and math.isfinite(close_p)
        and math.isfinite(vol)
        and open_p > 0.0
        and high_p > 0.0
        and low_p > 0.0
        and close_p > 0.0
        and vol > 0.0
    ):
        return False
    tol = _OHLC_TOLERANCE_REL * max(abs(high_p), 1.0)
    return not (
        low_p > open_p + tol
        or low_p > close_p + tol
        or high_p < open_p - tol
        or high_p < close_p - tol
        or low_p > high_p + tol
    )


def _is_valid_open_for_scheduled_exit(open_p: float, high_p: float, low_p: float, close_p: float, vol: float) -> bool:
    """Validate an open-price scheduled exit bar without requiring subsequent H/L/C."""
    if not (math.isfinite(open_p) and open_p > 0.0 and math.isfinite(vol) and vol > 0.0):
        return False
    for px in (high_p, low_p, close_p):
        if math.isinf(px) or (math.isfinite(px) and px <= 0.0):
            return False
    high_fin = math.isfinite(high_p)
    low_fin = math.isfinite(low_p)
    close_fin = math.isfinite(close_p)
    tol = _OHLC_TOLERANCE_REL * max(abs(high_p) if high_fin else abs(open_p), 1.0)
    if high_fin and high_p < open_p - tol:
        return False
    if low_fin and low_p > open_p + tol:
        return False
    if high_fin and low_fin and low_p > high_p + tol:
        return False
    if high_fin and close_fin and high_p < close_p - tol:
        return False
    return not (low_fin and close_fin and low_p > close_p + tol)


def _classify_invalid_bar_cause(
    bar_hidden: bool,
    open_p: float,
    high_p: float,
    low_p: float,
    close_p: float,
    vol: float,
    *,
    scheduled_exit: bool,
) -> str:
    """Classify the root cause of an unusable hold or scheduled-exit bar."""
    if bar_hidden:
        return "masked_missing_bar"
    all_ohlc_nonfinite = not any(math.isfinite(px) for px in (open_p, high_p, low_p, close_p))
    if all_ohlc_nonfinite:
        return "missing_all_ohlc_bar"
    if scheduled_exit:
        if not math.isfinite(open_p):
            return "missing_open_on_scheduled_exit"
        if not math.isfinite(vol):
            return "missing_volume_on_scheduled_exit"
        if vol <= 0.0:
            return "zero_volume_on_scheduled_exit"
        if open_p <= 0.0 or any(math.isinf(px) or (math.isfinite(px) and px <= 0.0) for px in (high_p, low_p, close_p)):
            return "non_positive_or_infinite_price"
        return "inconsistent_ohlc_bar"
    if not all(math.isfinite(px) for px in (open_p, high_p, low_p, close_p)):
        return "missing_partial_ohlc_during_hold"
    if not math.isfinite(vol):
        return "missing_volume_during_hold"
    if vol <= 0.0:
        return "zero_volume_during_hold"
    if any(math.isinf(px) or px <= 0.0 for px in (open_p, high_p, low_p, close_p)):
        return "non_positive_or_infinite_price"
    return "inconsistent_ohlc_bar"


def _side_summary(
    trades: list[TradeRecord],
    side: int,
    *,
    unpriced_records: Sequence[UnpricedExitRecord] = (),
) -> dict[str, float | int | bool | None]:
    sub = [t for t in trades if t.side == side]
    unp_count = sum(1 for rec in unpriced_records if rec.side == side)
    if unp_count > 0:
        return {
            "trades": len(sub),
            "unpriced_exits": unp_count,
            "complete_net_available": False,
            "gross_usd": None,
            "turnover_usd": None,
            "win_rate_pct": None,
            "gross_bps_per_rt": None,
        }
    if not sub:
        return {
            "trades": 0,
            "unpriced_exits": 0,
            "complete_net_available": True,
            "gross_usd": 0.0,
            "turnover_usd": 0.0,
            "win_rate_pct": 0.0,
            "gross_bps_per_rt": 0.0,
        }
    gross = sum(t.gross_usd for t in sub)
    turn = sum(t.turnover_usd for t in sub)
    wins = sum(1 for t in sub if t.gross_usd > 0.0)
    return {
        "trades": len(sub),
        "unpriced_exits": 0,
        "complete_net_available": True,
        "gross_usd": round(gross, 2),
        "turnover_usd": round(turn, 2),
        "win_rate_pct": round(100.0 * wins / len(sub), 2),
        "gross_bps_per_rt": round((gross / (turn / 2.0)) * 1e4, 4) if turn > 0.0 else 0.0,
    }


def _replay_session_bars(
    *,
    session_day: str,
    bar_minutes: int,
    max_bars: int,
    symbols: tuple[str, ...],
    elig_indices: list[int],
    bench_idx: int | None,
    ohlcvw_day: np.ndarray,  # (N, B, 5)
    vol_day: np.ndarray,  # (N, B)
    arm: ArmSpec,
    nav_usd: float,
    extra_delay_bars: int,
    missing_day: np.ndarray | None,  # (N, B) bool where True means observation hidden
    short_denied_day: np.ndarray | None,  # (N,) bool where True means short borrow denied
    stop_scale: float,
    thr_scale: float,
) -> tuple[
    list[TradeRecord],
    list[tuple[str, str, int, int, int, float, float]],
    list[tuple[str, str, int, int, int, int, float, float]],
    list[tuple[int, int, int]],
    dict[str, int],
    list[UnpricedExitRecord],
    np.ndarray,
    dict[str, float],
]:
    """Run strictly chronological single-slot execution for one session."""
    n_syms = len(symbols)
    slot_cap_usd = nav_usd * MAX_SLOT_WEIGHT
    cd_bars = max(0, arm.cooldown_min // bar_minutes)
    last_exit_bar = max_bars - 1
    bar_ns = bar_minutes * 60_000_000_000

    # Last bar where a decision is permitted (so entry fits before close and respects no_new_entry_last_min)
    if arm.max_dec_bar is not None:
        last_dec_bar = min(arm.max_dec_bar, last_exit_bar - 1 - extra_delay_bars)
    else:
        last_dec_bar = last_exit_bar - (arm.no_new_entry_last_min // bar_minutes) - extra_delay_bars

    opens = ohlcvw_day[:, :, 0]
    highs = ohlcvw_day[:, :, 1]
    lows = ohlcvw_day[:, :, 2]
    closes = ohlcvw_day[:, :, 3]
    vwaps = ohlcvw_day[:, :, 4]

    # Track causal cumulative VWAP state incrementally (bar 0..b only, zero lookahead)
    cum_pv = np.zeros(n_syms, dtype=np.float64)
    cum_v = np.zeros(n_syms, dtype=np.float64)

    gaps: dict[str, int] = {
        "missed_entry_bars": 0,
        "invalid_or_zero_vol_entry_bars": 0,
        "adverse_entry_gap_abort": 0,
        "effective_stop_floor_abort": 0,
        "zero_share_skip": 0,
        "short_borrow_denied": 0,
        "missing_obs_skip": 0,
        "invalid_obs_skip": 0,
        "hold_missing_bar_gap": 0,
        "gap_stop_exits": 0,
        "same_bar_stop_target_collision": 0,
        "unpriced_missing_exit": 0,
        "unpriced_missing_hold_bar": 0,
        "unknown_slot_occupancy_after_hold_gap": 0,
    }
    trades: list[TradeRecord] = []
    decision_events: list[tuple[str, str, int, int, int, float, float]] = []
    entry_events: list[tuple[str, str, int, int, int, int, float, float]] = []
    timestamps: list[tuple[int, int, int]] = []
    unpriced_records: list[UnpricedExitRecord] = []
    exposures = np.zeros(n_syms, dtype=np.float64)
    sell_notional = 0.0
    total_shares_both_legs = 0.0
    taf2023_fee = 0.0

    pending: dict[str, Any] | None = None
    pos: dict[str, Any] | None = None
    slot_state_unknown = False
    cooldown_until = {si: -1 for si in elig_indices}
    n_day = 0

    def _close_trade(closed_pos: dict[str, Any], exit_bar: int, ex_px: float, reason: str) -> None:
        nonlocal sell_notional, total_shares_both_legs, taf2023_fee
        if exit_bar < closed_pos["entry_bar"]:
            raise RuntimeError(f"exit before entry: entry_bar={closed_pos['entry_bar']} exit_bar={exit_bar}")
        sh = closed_pos["shares"]
        en_px = closed_pos["entry_px"]
        side_p = closed_pos["side"]
        si_p = closed_pos["si"]
        gross = side_p * sh * (ex_px - en_px)
        turn = sh * (en_px + ex_px)
        sell_not = sh * (ex_px if side_p == 1 else en_px)
        sell_notional += sell_not
        total_shares_both_legs += 2.0 * sh
        taf2023_fee += min(
            _ceil_cent(float(sh) * TAF_2023_SELL_PER_SHARE_USD),
            TAF_2023_MAX_PER_ORDER_USD,
        )
        trades.append(
            TradeRecord(
                session_date=session_day,
                symbol=symbols[si_p],
                side=side_p,
                shares=sh,
                decision_bar=closed_pos["decision_bar"],
                entry_bar=closed_pos["entry_bar"],
                exit_bar=exit_bar,
                entry_px=en_px,
                exit_px=ex_px,
                stop_px=closed_pos["stop_px"],
                gross_usd=gross,
                turnover_usd=turn,
                exit_reason=reason,
                entry_trigger=closed_pos["trigger"],
            )
        )
        cooldown_until[si_p] = exit_bar + cd_bars

    for b in range(max_bars):
        # 1. Update causal cumulative VWAP with bar b observation (respecting missing_day and validity)
        for si in range(n_syms):
            if missing_day is not None and bool(missing_day[si, b]):
                continue
            o_s, h_s, l_s, c_s, w_s = opens[si, b], highs[si, b], lows[si, b], closes[si, b], vwaps[si, b]
            v_s = vol_day[si, b]
            if _is_valid_bar(o_s, h_s, l_s, c_s, v_s) and math.isfinite(w_s) and w_s > 0.0:
                cum_pv[si] += w_s * v_s
                cum_v[si] += v_s

        was_occupied = pos is not None

        # 2. Resolve pending order ONLY when loop reaches b == pending["entry_bar"]
        if pending is not None and b == pending["entry_bar"]:
            order = pending
            pending = None
            si = order["si"]
            side = order["side"]
            stop_px = order["stop_px"]
            planned_stop_dist = order["planned_stop_dist"]
            bar_hidden = missing_day is not None and bool(missing_day[si, b])
            o_b, h_b, l_b, c_b = opens[si, b], highs[si, b], lows[si, b], closes[si, b]
            v_b = vol_day[si, b]
            if bar_hidden or not _is_valid_bar(o_b, h_b, l_b, c_b, v_b):
                gaps["missed_entry_bars"] += 1
                if (
                    (not bar_hidden)
                    and math.isfinite(o_b)
                    and math.isfinite(h_b)
                    and math.isfinite(l_b)
                    and math.isfinite(c_b)
                ):
                    gaps["invalid_or_zero_vol_entry_bars"] += 1
            elif (side == 1 and o_b <= stop_px) or (side == -1 and o_b >= stop_px):
                gaps["adverse_entry_gap_abort"] += 1
            else:
                eff_stop_dist = abs(o_b - stop_px)
                if eff_stop_dist / o_b < MIN_EFFECTIVE_STOP_BPS / 1e4:
                    gaps["effective_stop_floor_abort"] += 1
                else:
                    slot_shares = int(slot_cap_usd // o_b)
                    if arm.risk_budget_bps is not None:
                        budget_usd = nav_usd * (arm.risk_budget_bps / 1e4)
                        risk_shares = int(budget_usd // max(planned_stop_dist, eff_stop_dist))
                        shares = min(slot_shares, risk_shares)
                    else:
                        shares = slot_shares

                    if shares <= 0:
                        gaps["zero_share_skip"] += 1
                    else:
                        was_occupied = True
                        n_day += 1
                        exposures[si] = max(exposures[si], (shares * o_b) / nav_usd)
                        dec_bar = order["decision_bar"]
                        dec_ns = _bar_open_utc_ns(session_day, dec_bar, bar_minutes) + bar_ns - 1_000
                        obs_ns = dec_ns
                        fill_ns = _bar_open_utc_ns(session_day, b, bar_minutes)
                        timestamps.append((obs_ns, dec_ns, fill_ns))
                        entry_events.append((session_day, symbols[si], side, shares, dec_bar, b, o_b, stop_px))

                        targ_px: float | None = None
                        if arm.target_price_offset_bps is not None:
                            targ_px = o_b * (1.0 + side * arm.target_price_offset_bps / 1e4)

                        hold_bars = max(1, order["hold_min"] // bar_minutes)
                        filled_pos: dict[str, Any] = {
                            "si": si,
                            "side": side,
                            "shares": shares,
                            "decision_bar": dec_bar,
                            "entry_bar": b,
                            "entry_px": o_b,
                            "stop_px": stop_px,
                            "target_px": targ_px,
                            "deadline_bar": min(b + hold_bars, last_exit_bar),
                            "trigger": order["trigger"],
                            "missing_bars_during_hold": 0,
                            "first_missing_hold_bar": None,
                            "first_missing_cause": None,
                            "resumed_after_missing_hold_bar": False,
                        }

                        # Conservative entry bar (matching #17391): stop can trigger; favorable target cannot.
                        entry_stop_hit = l_b <= stop_px if side == 1 else h_b >= stop_px
                        entry_target_hit = targ_px is not None and (h_b >= targ_px if side == 1 else l_b <= targ_px)
                        if entry_stop_hit:
                            if entry_target_hit:
                                gaps["same_bar_stop_target_collision"] += 1
                            _close_trade(filled_pos, b, stop_px, "STOP")
                        else:
                            pos = filled_pos
        elif pos is not None:
            # 3. Manage open position on post-entry bar (b > entry_bar)
            si = pos["si"]
            side = pos["side"]
            bar_hidden = missing_day is not None and bool(missing_day[si, b])
            o_b, h_b, l_b, c_b = opens[si, b], highs[si, b], lows[si, b], closes[si, b]
            v_b = vol_day[si, b]
            is_scheduled_exit_bar = b >= pos["deadline_bar"] or b >= last_exit_bar
            open_ok = (not bar_hidden) and _is_valid_open_for_scheduled_exit(o_b, h_b, l_b, c_b, v_b)
            bar_ok = (not bar_hidden) and _is_valid_bar(o_b, h_b, l_b, c_b, v_b)
            if slot_state_unknown:
                # An earlier hold gap already rendered stop/target/trailing execution and slot
                # occupancy unknown; never fabricate a fill or release the slot on a later bar
                # (including a deadline bar with a valid open).
                if bar_ok or (is_scheduled_exit_bar and open_ok):
                    pos["resumed_after_missing_hold_bar"] = True
                else:
                    pos["missing_bars_during_hold"] += 1
                    gaps["hold_missing_bar_gap"] += 1
            elif is_scheduled_exit_bar:
                if not open_ok:
                    pos["missing_bars_during_hold"] += 1
                    if pos["first_missing_hold_bar"] is None:
                        pos["first_missing_hold_bar"] = b
                        pos["first_missing_cause"] = _classify_invalid_bar_cause(
                            bar_hidden, o_b, h_b, l_b, c_b, v_b, scheduled_exit=True
                        )
                    gaps["hold_missing_bar_gap"] += 1
                    slot_state_unknown = True
                else:
                    # Scheduled TIME/EOD exit executes at bar open: rely only on valid open + positive
                    # volume (never subsequent intrabar H/L/C).
                    stop = pos["stop_px"]
                    targ = pos["target_px"]
                    open_stop_gap = o_b < stop if side == 1 else o_b > stop
                    open_target_hit = targ is not None and (o_b >= targ if side == 1 else o_b <= targ)
                    if open_stop_gap:
                        ex_px, reason = o_b, "GAP_STOP"
                        gaps["gap_stop_exits"] += 1
                    elif o_b == stop:
                        ex_px, reason = o_b, "STOP"
                    elif open_target_hit and targ is not None:
                        ex_px, reason = targ, "TARGET"
                    else:
                        ex_px = o_b
                        reason = "TIME" if pos["deadline_bar"] < last_exit_bar else "EOD_FLAT"
                    _close_trade(pos, b, ex_px, reason)
                    pos = None
            elif not bar_ok:
                pos["missing_bars_during_hold"] += 1
                if pos["first_missing_hold_bar"] is None:
                    pos["first_missing_hold_bar"] = b
                    pos["first_missing_cause"] = _classify_invalid_bar_cause(
                        bar_hidden, o_b, h_b, l_b, c_b, v_b, scheduled_exit=False
                    )
                gaps["hold_missing_bar_gap"] += 1
                slot_state_unknown = True
            else:
                ex_px: float | None = None
                reason: str | None = None
                stop = pos["stop_px"]
                targ = pos["target_px"]

                # 3a) Observable open-of-bar chronology (checked before intrabar collisions).
                #     Check stop before target so any degenerate stop>=target configuration stays conservative.
                open_stop_gap = o_b < stop if side == 1 else o_b > stop
                open_target_hit = targ is not None and (o_b >= targ if side == 1 else o_b <= targ)
                if open_stop_gap:
                    ex_px, reason = o_b, "GAP_STOP"
                    gaps["gap_stop_exits"] += 1
                elif o_b == stop:
                    ex_px, reason = o_b, "STOP"
                elif open_target_hit and targ is not None:
                    ex_px, reason = targ, "TARGET"
                # 3b) Intrabar checks (o_b strictly inside bracket; simultaneous touches are adverse-first).
                else:
                    stop_hit = l_b <= stop if side == 1 else h_b >= stop
                    target_hit = targ is not None and (h_b >= targ if side == 1 else l_b <= targ)
                    if stop_hit:
                        ex_px, reason = stop, "STOP"
                        if target_hit:
                            gaps["same_bar_stop_target_collision"] += 1
                    elif target_hit and targ is not None:
                        ex_px, reason = targ, "TARGET"

                if ex_px is not None and reason is not None:
                    _close_trade(pos, b, ex_px, reason)
                    pos = None

        # 4. Evaluate new entry at close of bar b (strictly causal: zero reads of future entry_b)
        can_decide = (
            ((pending is None and (not was_occupied) and pos is None) or slot_state_unknown)
            and n_day < arm.max_trades_day
            and b <= last_dec_bar
        )
        if can_decide:
            entry_b = b + 1 + extra_delay_bars
            if entry_b >= last_exit_bar:
                continue

            # Precompute benchmark VWAP distance at bar b if needed
            bench_vdist: float | None = None
            if (
                arm.mode in ("idio_vwap", "hybrid")
                and b >= arm.min_dec_bar
                and bench_idx is not None
                and (missing_day is None or not bool(missing_day[bench_idx, b]))
            ):
                bo, bh, bl, bc = opens[bench_idx, b], highs[bench_idx, b], lows[bench_idx, b], closes[bench_idx, b]
                bv = vol_day[bench_idx, b]
                if cum_v[bench_idx] > 0.0 and _is_valid_bar(bo, bh, bl, bc, bv):
                    bvw = cum_pv[bench_idx] / cum_v[bench_idx]
                    if bvw > 0.0:
                        bench_vdist = bc / bvw - 1.0

            cands: list[tuple[float, str, int, int, float, int, str]] = []
            for si in elig_indices:
                if b < cooldown_until[si]:
                    continue
                if missing_day is not None and bool(missing_day[si, b]):
                    gaps["missing_obs_skip"] += 1
                    continue
                o_b, h_b, l_b, c_b = opens[si, b], highs[si, b], lows[si, b], closes[si, b]
                v_b = vol_day[si, b]
                if not _is_valid_bar(o_b, h_b, l_b, c_b, v_b):
                    if math.isfinite(o_b) and math.isfinite(h_b) and math.isfinite(l_b) and math.isfinite(c_b):
                        gaps["invalid_obs_skip"] += 1
                    continue
                if c_b * v_b < arm.min_dollar_volume_usd:
                    continue

                sig_side = 0
                score = 0.0
                hold_min = arm.max_hold_min
                trigger = ""

                if arm.mode in ("bar0", "hybrid") and b == 0 and arm.bar0_thr_bps is not None:
                    r0 = (c_b - o_b) / o_b
                    thr = (arm.bar0_thr_bps * thr_scale) / 1e4
                    if abs(r0) >= thr:
                        sig_side = -1 if r0 > 0.0 else 1
                        score = abs(r0)
                        hold_min = arm.bar0_hold_min
                        trigger = "BAR0_FADE"

                if (
                    sig_side == 0
                    and arm.mode in ("idio_vwap", "hybrid")
                    and b >= arm.min_dec_bar
                    and arm.vwap_thr_bps is not None
                    and bench_vdist is not None
                    and cum_v[si] > 0.0
                ):
                    svw = cum_pv[si] / cum_v[si]
                    if svw > 0.0:
                        idio_vdist = (c_b / svw - 1.0) - bench_vdist
                        thr = (arm.vwap_thr_bps * thr_scale) / 1e4
                        if abs(idio_vdist) >= thr:
                            sig_side = -1 if idio_vdist > 0.0 else 1
                            score = abs(idio_vdist)
                            hold_min = arm.max_hold_min
                            trigger = "IDIO_VWAP_FADE"

                if sig_side == 0:
                    continue
                if sig_side == 1 and not arm.allow_longs:
                    continue
                if sig_side == -1 and not arm.allow_shorts:
                    continue
                cands.append((score, symbols[si], si, sig_side, c_b, hold_min, trigger))

            if not cands:
                continue

            # Highest dislocation score first, deterministic symbol tie-break
            cands.sort(key=lambda item: (-item[0], item[1]))
            _, _, si, side, ref_px, hold_min, trigger = cands[0]

            if slot_state_unknown:
                gaps["unknown_slot_occupancy_after_hold_gap"] += 1
                continue

            if side == -1 and short_denied_day is not None and bool(short_denied_day[si]):
                gaps["short_borrow_denied"] += 1
                continue

            stop_bps = arm.stop_bps * stop_scale
            planned_stop_dist = ref_px * (stop_bps / 1e4)
            stop_px = ref_px - side * planned_stop_dist
            decision_events.append((session_day, symbols[si], side, b, entry_b, ref_px, stop_px))
            pending = {
                "si": si,
                "side": side,
                "decision_bar": b,
                "entry_bar": entry_b,
                "ref_px": ref_px,
                "stop_px": stop_px,
                "planned_stop_dist": planned_stop_dist,
                "hold_min": hold_min,
                "trigger": trigger,
            }

    if pos is not None:
        # Retain entry-leg turnover and fees so the unpriced trade is never treated as zero-cost.
        sh = pos["shares"]
        en_px = pos["entry_px"]
        side_p = pos["side"]
        si_p = pos["si"]
        total_shares_both_legs += float(sh)
        if side_p == -1:
            sell_notional += sh * en_px
            taf2023_fee += min(
                _ceil_cent(float(sh) * TAF_2023_SELL_PER_SHARE_USD),
                TAF_2023_MAX_PER_ORDER_USD,
            )
        if pos["resumed_after_missing_hold_bar"]:
            unpriced_reason = "UNPRICED_MISSING_HOLD_BAR"
            gaps["unpriced_missing_hold_bar"] += 1
        else:
            unpriced_reason = "UNPRICED_MISSING_EXIT"
            gaps["unpriced_missing_exit"] += 1
        unpriced_records.append(
            UnpricedExitRecord(
                session_date=session_day,
                symbol=symbols[si_p],
                side=side_p,
                shares=sh,
                decision_bar=pos["decision_bar"],
                entry_bar=pos["entry_bar"],
                entry_px=en_px,
                stop_px=pos["stop_px"],
                deadline_bar=pos["deadline_bar"],
                reason=unpriced_reason,
                first_missing_hold_bar=pos["first_missing_hold_bar"],
                first_missing_cause=str(pos["first_missing_cause"] or "unknown_invalid_bar"),
                missing_bars_during_hold=pos["missing_bars_during_hold"],
            )
        )
        pos = None

    fee_2026 = _ceil_cent(sell_notional * (SEC_SELL_BPS / 1e4)) + _ceil_cent(total_shares_both_legs * CAT_PER_SHARE_USD)
    if TAF_2026_SELL_PER_SHARE_USD > 0.0:
        fee_2026 += _ceil_cent((total_shares_both_legs / 2.0) * TAF_2026_SELL_PER_SHARE_USD)
    fee_taf2023_total = fee_2026 + taf2023_fee
    return (
        trades,
        decision_events,
        entry_events,
        timestamps,
        gaps,
        unpriced_records,
        exposures,
        {"fee_2026": fee_2026, "fee_taf2023": fee_taf2023_total},
    )


def replay_arm(
    panel: DevPanel,
    arm: ArmSpec,
    *,
    nav_usd: float = NAV_USD,
    extra_delay_bars: int = 0,
    missing_mask: np.ndarray | None = None,
    short_denied_mask: np.ndarray | None = None,
    stop_scale: float = 1.0,
    thr_scale: float = 1.0,
) -> ArmResult:
    """Replay one pre-frozen arm strictly causally across all sessions in `panel`."""
    if extra_delay_bars < 0:
        raise ValueError("extra_delay_bars must be >= 0")
    if stop_scale <= 0.0 or thr_scale <= 0.0:
        raise ValueError("scale factors must be > 0")

    t_count = panel.num_sessions
    full_bars = 78 if panel.bar_minutes == 5 else 120
    bench_idx = panel.symbols.index(arm.benchmark_symbol) if arm.benchmark_symbol in panel.symbols else None
    jev_panel_indices = [panel.symbols.index(s) for s in JEV_PRIMARY_SYMBOLS if s in panel.symbols]
    jev_out_symbols = tuple(panel.symbols[i] for i in jev_panel_indices)
    jev_col_map = {panel.symbols[i]: idx for idx, i in enumerate(jev_panel_indices)}

    daily_gross = np.zeros(t_count, dtype=np.float64)
    daily_fees = np.zeros(t_count, dtype=np.float64)
    daily_fees_taf2023 = np.zeros(t_count, dtype=np.float64)
    daily_turn = np.zeros(t_count, dtype=np.float64)
    daily_trades = np.zeros(t_count, dtype=np.int64)
    daily_exposures = np.zeros((t_count, len(jev_out_symbols)), dtype=np.float64)

    all_trades: list[TradeRecord] = []
    all_decision_events: list[tuple[str, str, int, int, int, float, float]] = []
    all_entry_events: list[tuple[str, str, int, int, int, int, float, float]] = []
    all_unpriced: list[UnpricedExitRecord] = []
    obs_list: list[int] = []
    dec_list: list[int] = []
    fill_list: list[int] = []
    agg_gaps: dict[str, int] = {}
    exit_counts: dict[str, int] = {}
    unpriced_session_mask = np.zeros(t_count, dtype=bool)
    unpriced_per_session = np.zeros(t_count, dtype=np.int64)
    skipped_early = 0
    unpriced_total = 0

    for t in range(t_count):
        b_t = int(panel.max_bars[t])
        if arm.skip_early_closes and b_t < full_bars:
            skipped_early += 1
            continue
        dstr = panel.dates[t]
        elig = [
            si
            for si in jev_panel_indices
            if bool(panel.eligible_mask[t, si]) and not (panel.symbols[si] == "META" and dstr < META_CUTOVER_DATE)
        ]
        if not elig:
            continue

        day_trades, day_decisions, day_entries, day_ts, day_gaps, day_unpriced_recs, day_exp, day_fees = (
            _replay_session_bars(
                session_day=dstr,
                bar_minutes=panel.bar_minutes,
                max_bars=b_t,
                symbols=panel.symbols,
                elig_indices=elig,
                bench_idx=bench_idx,
                ohlcvw_day=panel.ohlcvw[t],
                vol_day=panel.volume[t],
                arm=arm,
                nav_usd=nav_usd,
                extra_delay_bars=extra_delay_bars,
                missing_day=None if missing_mask is None else missing_mask[t],
                short_denied_day=None if short_denied_mask is None else short_denied_mask[t],
                stop_scale=stop_scale,
                thr_scale=thr_scale,
            )
        )

        day_unpriced = len(day_unpriced_recs)
        unpriced_total += day_unpriced
        unpriced_per_session[t] = day_unpriced
        if day_unpriced > 0:
            unpriced_session_mask[t] = True
            for rec in day_unpriced_recs:
                # Account for entry-leg notional on unpriced trade
                daily_turn[t] += rec.shares * rec.entry_px
            all_unpriced.extend(day_unpriced_recs)
        for k, v in day_gaps.items():
            agg_gaps[k] = agg_gaps.get(k, 0) + v
        for tr in day_trades:
            daily_gross[t] += tr.gross_usd
            daily_turn[t] += tr.turnover_usd
            daily_trades[t] += 1
            exit_counts[tr.exit_reason] = exit_counts.get(tr.exit_reason, 0) + 1
            all_trades.append(tr)
        daily_fees[t] = day_fees["fee_2026"]
        daily_fees_taf2023[t] = day_fees["fee_taf2023"]
        for si in elig:
            daily_exposures[t, jev_col_map[panel.symbols[si]]] = day_exp[si]
        all_decision_events.extend(day_decisions)
        all_entry_events.extend(day_entries)
        for o_ns, d_ns, f_ns in day_ts:
            obs_list.append(o_ns)
            dec_list.append(d_ns)
            fill_list.append(f_ns)

    if unpriced_total > 0:
        daily_gross[unpriced_session_mask] = np.nan

    daily_net_by_side = {bp: daily_gross - daily_fees - daily_turn * (bp / 1e4) for bp in PER_SIDE_STRESS_BPS}
    daily_decimal_net_rt = {
        rt_bp: (daily_gross - daily_fees - daily_turn * (rt_bp / 20_000.0)) / nav_usd for rt_bp in HARNESS_RT_BPS
    }
    tier_metrics = {
        f"{bp:g}": _tier_summary(daily_net_by_side[bp], daily_turn, nav_usd, unpriced_exit_count=unpriced_total)
        for bp in PER_SIDE_STRESS_BPS
    }

    by_symbol: dict[str, dict[str, float | int | bool | None]] = {}
    all_symbols = sorted({tr.symbol for tr in all_trades} | {rec.symbol for rec in all_unpriced})
    for sym in all_symbols:
        sub = [tr for tr in all_trades if tr.symbol == sym]
        sym_unp = sum(1 for rec in all_unpriced if rec.symbol == sym)
        if sym_unp > 0:
            by_symbol[sym] = {
                "trades": len(sub),
                "unpriced_exits": sym_unp,
                "complete_net_available": False,
                "gross_usd": None,
                "turnover_usd": None,
                "win_rate_pct": None,
                "gross_bps_per_rt": None,
            }
            continue
        g = sum(tr.gross_usd for tr in sub)
        tu = sum(tr.turnover_usd for tr in sub)
        wins = sum(1 for tr in sub if tr.gross_usd > 0.0)
        by_symbol[sym] = {
            "trades": len(sub),
            "unpriced_exits": 0,
            "complete_net_available": True,
            "gross_usd": round(g, 2),
            "turnover_usd": round(tu, 2),
            "win_rate_pct": round(100.0 * wins / len(sub), 2),
            "gross_bps_per_rt": round((g / (tu / 2.0)) * 1e4, 4) if tu > 0.0 else 0.0,
        }

    years = sorted({d[:4] for d in panel.dates})
    by_year: dict[str, dict[str, float | int | bool | None]] = {}
    for yr in years:
        ymask = np.asarray([d.startswith(yr) for d in panel.dates], dtype=bool)
        yr_unp = int(unpriced_per_session[ymask].sum())
        yr_incomplete = bool(unpriced_session_mask[ymask].any())
        yr_net1 = daily_net_by_side[1.0][ymask]
        yr_net2 = daily_net_by_side[2.0][ymask]
        yr_net5 = daily_net_by_side[5.0][ymask]
        by_year[yr] = {
            "sessions": int(ymask.sum()),
            "trades": int(daily_trades[ymask].sum()),
            "unpriced_exits": yr_unp,
            "complete_net_available": not yr_incomplete,
            "gross_usd": None if yr_incomplete else round(float(daily_gross[ymask].sum()), 2),
            "mean_daily_net_1bp_usd": None if yr_incomplete else round(float(yr_net1.mean()), 4),
            "mean_daily_net_2bp_usd": None if yr_incomplete else round(float(yr_net2.mean()), 4),
            "mean_daily_net_5bp_usd": None if yr_incomplete else round(float(yr_net5.mean()), 4),
            "days_ge_500_1bp": None if yr_incomplete else int((yr_net1 >= 500.0).sum()),
            "days_gt_1000_1bp": None if yr_incomplete else int((yr_net1 > 1000.0).sum()),
        }

    return ArmResult(
        arm=arm,
        dates=panel.dates,
        nav_usd=nav_usd,
        daily_gross_usd=daily_gross,
        daily_fees_usd=daily_fees,
        daily_fees_taf2023_usd=daily_fees_taf2023,
        daily_turnover_usd=daily_turn,
        daily_trades=daily_trades,
        daily_exposures=daily_exposures,
        daily_net_by_side_bp=daily_net_by_side,
        daily_decimal_net_rt=daily_decimal_net_rt,
        observed_at_ns=np.asarray(obs_list, dtype=np.int64),
        decided_at_ns=np.asarray(dec_list, dtype=np.int64),
        filled_at_ns=np.asarray(fill_list, dtype=np.int64),
        peak_active_symbols=1 if len(all_trades) > 0 or unpriced_total > 0 else 0,
        trades=tuple(all_trades),
        unpriced_exits=tuple(all_unpriced),
        decision_events=tuple(all_decision_events),
        entry_events=tuple(all_entry_events),
        skipped_early_closes=skipped_early,
        unpriced_exit_count=unpriced_total,
        unpriced_session_mask=unpriced_session_mask,
        complete_net_available=unpriced_total == 0,
        execution_gaps=agg_gaps,
        by_exit_reason=exit_counts,
        by_symbol=by_symbol,
        by_year=by_year,
        long_summary=_side_summary(all_trades, 1, unpriced_records=all_unpriced),
        short_summary=_side_summary(all_trades, -1, unpriced_records=all_unpriced),
        tier_metrics=tier_metrics,
    )


def verify_strict_causality(
    panel: DevPanel,
    arm: ArmSpec,
    *,
    sample_cuts: Sequence[tuple[int, int]] | None = None,
    extra_delay_bars: int = 0,
) -> dict[str, Any]:
    """Verify zero lookahead via future-bar shock, NaN dropout, zero-volume mutations and ExecutionAudit."""
    baseline = replay_arm(panel, arm, extra_delay_bars=extra_delay_bars)
    audit = ExecutionAudit(
        overnight_positions=0,
        crypto_exposure=0.0,
        peak_active_iex_symbols=baseline.peak_active_symbols,
        observed_at=baseline.observed_at_ns,
        decided_at=baseline.decided_at_ns,
        filled_at=baseline.filled_at_ns,
    )
    audit.check(limit=10)

    if sample_cuts is None:
        t_indices = sorted({0, panel.num_sessions // 3, (2 * panel.num_sessions) // 3, panel.num_sessions - 1})
        b_indices = [b for b in (1, 6, 15, 35) if b < panel.num_bars - 2]
        cuts = [(t, b) for t in t_indices for b in b_indices if b < int(panel.max_bars[t]) - 2]
    else:
        cuts = list(sample_cuts)

    checked = 0
    for t_cut, b_cut in cuts:
        # Extreme multiplicative shock, NaN dropout, and zero-volume mutations on strictly future bars
        for mutation in ("shock", "nan", "zero_vol"):
            ohlcvw = panel.ohlcvw.copy()
            vol = panel.volume.copy()
            if mutation == "shock":
                ohlcvw[t_cut, :, b_cut + 1 :, :] *= 1.37
                vol[t_cut, :, b_cut + 1 :] *= 5.0
                if t_cut + 1 < panel.num_sessions:
                    ohlcvw[t_cut + 1 :, :, :, :] *= 0.63
                    vol[t_cut + 1 :, :, :] *= 3.0
            elif mutation == "nan":
                ohlcvw[t_cut, :, b_cut + 1 :, :] = np.nan
                vol[t_cut, :, b_cut + 1 :] = np.nan
                if t_cut + 1 < panel.num_sessions:
                    ohlcvw[t_cut + 1 :, :, :, :] = np.nan
                    vol[t_cut + 1 :, :, :] = np.nan
            else:
                vol[t_cut, :, b_cut + 1 :] = 0.0
                if t_cut + 1 < panel.num_sessions:
                    vol[t_cut + 1 :, :, :] = 0.0

            mutated = DevPanel(
                dates=panel.dates,
                symbols=panel.symbols,
                max_bars=panel.max_bars,
                open_px=panel.open_px,
                prev_close=panel.prev_close,
                ohlcvw=ohlcvw,
                volume=vol,
                eligible_mask=panel.eligible_mask,
                bar_minutes=panel.bar_minutes,
                sha256=panel.sha256,
                meta_masked_sessions=panel.meta_masked_sessions,
            )
            alt = replay_arm(mutated, arm, extra_delay_bars=extra_delay_bars)

            # Prior sessions < t_cut must be bit-identical (NaN-safe for incomplete sessions)
            if t_cut > 0:
                if not np.array_equal(alt.daily_gross_usd[:t_cut], baseline.daily_gross_usd[:t_cut], equal_nan=True):
                    raise AssertionError(
                        f"Prior session gross mismatch in {arm.name} at cut=({t_cut}, {b_cut}) mutation={mutation}"
                    )
                np.testing.assert_array_equal(alt.daily_turnover_usd[:t_cut], baseline.daily_turnover_usd[:t_cut])
                np.testing.assert_array_equal(alt.daily_trades[:t_cut], baseline.daily_trades[:t_cut])
                np.testing.assert_array_equal(alt.unpriced_session_mask[:t_cut], baseline.unpriced_session_mask[:t_cut])

            dstr = panel.dates[t_cut]
            # Decision events made at decision_bar <= b_cut must be bit-identical even when
            # their delayed entry_bar > b_cut (proves zero future-entry open leakage into decisions).
            base_dec = [ev for ev in baseline.decision_events if ev[0] == dstr and ev[3] <= b_cut]
            alt_dec = [ev for ev in alt.decision_events if ev[0] == dstr and ev[3] <= b_cut]
            if base_dec != alt_dec:
                raise AssertionError(
                    f"Decision causality violation in {arm.name} at cut=({t_cut}, {b_cut}) mutation={mutation}: "
                    f"{base_dec!r} != {alt_dec!r}"
                )

            # Entry events whose fill bar (entry_bar <= b_cut) lies strictly inside the unmutated
            # prefix must be bit-identical even if future bars vanish or lose volume before exit.
            base_pre = [ev for ev in baseline.entry_events if ev[0] == dstr and ev[5] <= b_cut]
            alt_pre = [ev for ev in alt.entry_events if ev[0] == dstr and ev[5] <= b_cut]
            if base_pre != alt_pre:
                raise AssertionError(
                    f"Causality violation in {arm.name} at cut=({t_cut}, {b_cut}) mutation={mutation}: "
                    f"{base_pre!r} != {alt_pre!r}"
                )
            checked += 1

    return {
        "arm": arm.name,
        "cuts_checked": checked,
        "execution_audit_passed": True,
        "passed": True,
    }


def _oracle_stats(vals: np.ndarray) -> dict[str, float | int]:
    return {
        "mean_usd": round(float(vals.mean()), 2),
        "median_usd": round(float(np.median(vals)), 2),
        "p90_usd": round(float(np.percentile(vals, 90)), 2),
        "max_usd": round(float(vals.max()), 2),
        "days_ge_500": int((vals >= 500.0).sum()),
        "pct_days_ge_500": round(100.0 * float((vals >= 500.0).mean()), 2),
        "days_gt_1000": int((vals > 1000.0).sum()),
        "pct_days_gt_1000": round(100.0 * float((vals > 1000.0).mean()), 2),
    }


def compute_opportunity_ceiling(
    panel: DevPanel,
    *,
    nav_usd: float = NAV_USD,
    max_weight: float = MAX_SLOT_WEIGHT,
    max_hold_minutes: int = MAX_HOLD_MINUTES,
    rt_bps: float = 2.0,
) -> dict[str, Any]:
    """Exact DP hindsight upper bound on 1-slot 45m profit across primary Jev names."""
    slot_cap = nav_usd * max_weight
    max_h = max(1, max_hold_minutes // panel.bar_minutes)
    rt_dec = rt_bps / 1e4
    t_count = panel.num_sessions

    jev_indices = [panel.symbols.index(s) for s in JEV_PRIMARY_SYMBOLS if s in panel.symbols]
    all_eq_indices = [i for i, s in enumerate(panel.symbols) if s not in _ETF_EXCLUSIONS]

    one_gross = np.zeros(t_count, dtype=np.float64)
    one_net = np.zeros(t_count, dtype=np.float64)
    two_net = np.zeros(t_count, dtype=np.float64)
    unlim_net = np.zeros(t_count, dtype=np.float64)
    all_eq_one_gross = np.zeros(t_count, dtype=np.float64)

    for t in range(t_count):
        dstr = panel.dates[t]
        b_t = int(panel.max_bars[t])
        elig_jev = [
            i
            for i in jev_indices
            if bool(panel.eligible_mask[t, i]) and not (panel.symbols[i] == "META" and dstr < META_CUTOVER_DATE)
        ]
        if elig_jev:
            o_jev = panel.ohlcvw[t, elig_jev, :b_t, 0]
            dp = np.zeros(b_t, dtype=np.float64)
            dp1 = np.zeros(b_t, dtype=np.float64)
            dp2 = np.zeros(b_t, dtype=np.float64)
            best_g = 0.0
            for b in range(1, b_t):
                dp[b] = dp[b - 1]
                dp1[b] = dp1[b - 1]
                dp2[b] = dp2[b - 1]
                lo = max(0, b - max_h)
                en = o_jev[:, lo:b]
                ex = o_jev[:, b : b + 1]
                valid = np.isfinite(en) & np.isfinite(ex) & (en > 0.0) & (ex > 0.0)
                if not valid.any():
                    continue
                abs_ret = np.where(valid, np.abs(ex - en) / en, 0.0)
                g_max = float(abs_ret.max())
                if g_max > best_g:
                    best_g = g_max
                best_a = abs_ret.max(axis=0) - rt_dec
                c_unlim = float((dp[lo:b] + best_a).max())
                if c_unlim > dp[b]:
                    dp[b] = c_unlim
                c1 = float(best_a.max())
                if c1 > dp1[b]:
                    dp1[b] = c1
                c2 = float((dp1[lo:b] + best_a).max())
                if c2 > dp2[b]:
                    dp2[b] = c2
            one_gross[t] = best_g * slot_cap
            one_net[t] = dp1[b_t - 1] * slot_cap
            two_net[t] = dp2[b_t - 1] * slot_cap
            unlim_net[t] = dp[b_t - 1] * slot_cap

        elig_eq = [
            i
            for i in all_eq_indices
            if bool(panel.eligible_mask[t, i]) and not (panel.symbols[i] == "META" and dstr < META_CUTOVER_DATE)
        ]
        if elig_eq:
            o_eq = panel.ohlcvw[t, elig_eq, :b_t, 0]
            best_eq = 0.0
            for h in range(1, min(max_h + 1, b_t)):
                en = o_eq[:, : b_t - h]
                ex = o_eq[:, h:b_t]
                valid = np.isfinite(en) & np.isfinite(ex) & (en > 0.0) & (ex > 0.0)
                if valid.any():
                    m = float(np.where(valid, np.abs(ex - en) / en, 0.0).max())
                    if m > best_eq:
                        best_eq = m
            all_eq_one_gross[t] = best_eq * slot_cap

    # Exact v50 18bp risk-parity scaling factor: notional = min(0.20, 0.0018 / stop_dec) * NAV
    scale_150 = min(1.0, (V50_RISK_BUDGET_BPS / 150.0) / max_weight)
    scale_250 = min(1.0, (V50_RISK_BUDGET_BPS / 250.0) / max_weight)

    return {
        "panel_bar_minutes": panel.bar_minutes,
        "sessions": t_count,
        "start_date": panel.dates[0],
        "end_date": panel.dates[-1],
        "slot_cap_usd": round(slot_cap, 2),
        "max_hold_minutes": max_hold_minutes,
        "rt_bps": rt_bps,
        "jev_symbols_in_panel": [panel.symbols[i] for i in jev_indices],
        "single_trade_0bp_gross": _oracle_stats(one_gross),
        "single_trade_net": _oracle_stats(one_net),
        "single_trade_v50_18bp_risk_150bp_stop_net": _oracle_stats(one_net * scale_150),
        "single_trade_v50_18bp_risk_250bp_stop_net": _oracle_stats(one_net * scale_250),
        "two_trade_nonoverlap_net": _oracle_stats(two_net),
        "unlimited_nonoverlap_net": _oracle_stats(unlim_net),
        "all_panel_equities_single_trade_0bp_gross": _oracle_stats(all_eq_one_gross),
        "v50_scale_factor_150bp_stop": round(scale_150, 4),
        "v50_scale_factor_250bp_stop": round(scale_250, 4),
        "diagnostic_only": True,
        "tradable_evidence": False,
    }


def _intraday_benchmark_returns(panel: DevPanel, symbol: str) -> tuple[np.ndarray, np.ndarray]:
    """Return (gross_decimal, turnover) for buying open[0] and liquidating at open[max_bars-1]."""
    t_count = panel.num_sessions
    gross = np.zeros(t_count, dtype=np.float64)
    turn = np.zeros(t_count, dtype=np.float64)
    if symbol not in panel.symbols:
        return gross, turn
    si = panel.symbols.index(symbol)
    for t in range(t_count):
        b_last = int(panel.max_bars[t]) - 1
        en = panel.ohlcvw[t, si, 0, 0]
        ex = panel.ohlcvw[t, si, b_last, 0]
        if math.isfinite(en) and math.isfinite(ex) and en > 0.0 and ex > 0.0:
            gross[t] = ex / en - 1.0
            turn[t] = 2.0
    return gross, turn


def evaluate_family_with_harness(
    dates: tuple[str, ...],
    arm_results: Sequence[ArmResult],
    benchmark_panel: DevPanel,
    *,
    n_eff: int,
    trial_daily_sharpe_std: dict[float, float] | None = None,
    seed: int = 49,
    groups: int = 10,
    purge: int = 5,
    embargo: int = 5,
) -> dict[str, Any]:
    """Score the full candidate family through `bayn_research.harness.evaluator.evaluate`."""
    if not arm_results:
        raise ValueError("require at least one arm result")
    if benchmark_panel.dates != dates:
        raise ValueError("benchmark_panel dates must match candidate dates identically")
    for res in arm_results:
        if not res.complete_net_available or res.unpriced_exit_count > 0:
            raise ValueError(
                f"cannot run complete-return inference on arm {res.arm.name!r} "
                f"with {res.unpriced_exit_count} unpriced exit(s)"
            )
        if any(not bool(np.isfinite(res.daily_decimal_net_rt[bp]).all()) for bp in HARNESS_RT_BPS):
            raise ValueError(f"cannot run complete-return inference on arm {res.arm.name!r} with non-finite returns")

    names = tuple(r.arm.name for r in arm_results)
    cand_net = {
        bp: np.column_stack([r.daily_decimal_net_rt[bp] for r in arm_results]).astype(np.float64)
        for bp in HARNESS_RT_BPS
    }
    candidates = DailyGrid(dates, names, cand_net)

    spy_g, spy_t = _intraday_benchmark_returns(benchmark_panel, "SPY")
    qqq_g, qqq_t = _intraday_benchmark_returns(benchmark_panel, "QQQ")
    zeros = np.zeros(len(dates), dtype=np.float64)
    ctrl_net = {
        bp: np.column_stack(
            [
                zeros,  # v47 placeholder (real v47 series unavailable in pod; reference='cash')
                spy_g - spy_t * (bp / 20_000.0),
                qqq_g - qqq_t * (bp / 20_000.0),
                zeros,
            ]
        )
        for bp in HARNESS_RT_BPS
    }
    controls = DailyGrid(dates, ("v47", "SPY", "QQQ", "cash"), ctrl_net)

    # Concatenate causal timestamps across all arms for ExecutionAudit
    obs = (
        np.concatenate([r.observed_at_ns for r in arm_results])
        if any(len(r.observed_at_ns) for r in arm_results)
        else np.array([], dtype=np.int64)
    )
    dec = (
        np.concatenate([r.decided_at_ns for r in arm_results])
        if any(len(r.decided_at_ns) for r in arm_results)
        else np.array([], dtype=np.int64)
    )
    fil = (
        np.concatenate([r.filled_at_ns for r in arm_results])
        if any(len(r.filled_at_ns) for r in arm_results)
        else np.array([], dtype=np.int64)
    )
    peak_iex = max(r.peak_active_symbols for r in arm_results)
    audit = ExecutionAudit(
        overnight_positions=0,
        crypto_exposure=0.0,
        peak_active_iex_symbols=peak_iex,
        observed_at=obs,
        decided_at=dec,
        filled_at=fil,
    )

    # Build aligned (T, K, N_jev) gross exposure matrix
    t_count = len(dates)
    k_count = len(arm_results)
    date_to_idx = {d: i for i, d in enumerate(dates)}
    sym_to_idx = {s: idx for idx, s in enumerate(JEV_PRIMARY_SYMBOLS)}
    exposures = np.zeros((t_count, k_count, len(JEV_PRIMARY_SYMBOLS)), dtype=np.float64)
    for k, res in enumerate(arm_results):
        for tr in res.trades:
            day_i = date_to_idx.get(tr.session_date, -1)
            col_j = sym_to_idx.get(tr.symbol, -1)
            if day_i >= 0 and col_j >= 0:
                exposures[day_i, k, col_j] = max(exposures[day_i, k, col_j], (tr.shares * tr.entry_px) / res.nav_usd)
    sectors = [JEV_SECTORS[s] for s in JEV_PRIMARY_SYMBOLS]

    ev = harness_evaluate(
        candidates,
        controls,
        audit=audit,
        exposures=exposures,
        sectors=sectors,
        n_eff=n_eff,
        trial_daily_sharpe_std=trial_daily_sharpe_std,
        reference="cash",
        groups=groups,
        purge=purge,
        embargo=embargo,
        seed=seed,
        iex_limit=10,
        device="cpu",
    )

    tiers_out: dict[str, Any] = {}
    daily_stds: dict[float, float] = {}
    for bp in HARNESS_RT_BPS:
        tier = ev.tiers[bp]
        inf = tier.inference
        daily_stds[bp] = float(inf.trial_daily_sharpe_std)
        arms_diag: dict[str, Any] = {}
        for k, name in enumerate(names):
            dsr_k = inf.dsr[k]
            arms_diag[name] = {
                "sharpe": _finite_or_none(tier.metrics["sharpe"][k]),
                "maxdd": _finite_or_none(tier.metrics["maxdd"][k]),
                "cvar_95": _finite_or_none(tier.metrics["cvar_95"][k]),
                "cvar_99": _finite_or_none(tier.metrics["cvar_99"][k]),
                "active_sessions": int(tier.metrics["active_sessions"][k]),
                "dsr": None if dsr_k is None else _finite_or_none(dsr_k),
                "bootstrap_prob_positive": _finite_or_none(inf.bootstrap_prob_positive[k]),
                "bootstrap_sharpe_ci95": [
                    _finite_or_none(inf.bootstrap_sharpe_ci[0, k]),
                    _finite_or_none(inf.bootstrap_sharpe_ci[2, k]),
                ],
                "family_max_p_vs_cash": _finite_or_none(inf.family_max_p[k]),
                "romano_wolf_p_vs_cash": _finite_or_none(inf.romano_wolf_p[k]),
                "corr_vs_spy": _finite_or_none(tier.correlation[k, k_count + 1]),
                "corr_vs_qqq": _finite_or_none(tier.correlation[k, k_count + 2]),
            }
        tiers_out[f"{bp:g}bp_rt"] = {
            "trial_daily_sharpe_std": _finite_or_none(inf.trial_daily_sharpe_std),
            "pbo": None if inf.pbo is None else _finite_or_none(inf.pbo),
            "white_p_vs_cash": _finite_or_none(inf.white_p),
            "arms": arms_diag,
            "spy_sharpe": _finite_or_none(tier.metrics["sharpe"][k_count + 1]),
            "qqq_sharpe": _finite_or_none(tier.metrics["sharpe"][k_count + 2]),
        }

    conc_out = {
        name: {
            "name_hhi": _finite_or_none(ev.concentration["name_hhi"][k]),
            "max_name_share": _finite_or_none(ev.concentration["max_name_share"][k]),
            "sector_hhi": _finite_or_none(ev.concentration["sector_hhi"][k]),
            "max_sector_share": _finite_or_none(ev.concentration["max_sector_share"][k]),
        }
        for k, name in enumerate(names)
    }

    return {
        "sessions": len(dates),
        "start_date": dates[0],
        "end_date": dates[-1],
        "n_eff": n_eff,
        "reference": "cash",
        "v47_placeholder_unavailable_in_pod": True,
        "elapsed_seconds": round(ev.elapsed_seconds, 4),
        "trial_daily_sharpe_std_by_tier": daily_stds,
        "concentration": conc_out,
        "tiers": tiers_out,
    }


def _finite_or_none(val: Any) -> float | None:
    f = float(val)
    return round(f, 6) if math.isfinite(f) else None


def run_arm_adversarial_stresses(
    panel: DevPanel,
    arm: ArmSpec,
    *,
    nav_usd: float = NAV_USD,
    seed: int = 49,
) -> dict[str, dict[str, float | int | None]]:
    """Challenge a frozen arm under cost, latency, dropout, borrow-denial, +/-10%, and side ablations."""
    rng = np.random.default_rng(seed)
    base = replay_arm(panel, arm, nav_usd=nav_usd)

    def pack(res: ArmResult, bp_side: float = 1.0) -> dict[str, float | int | None]:
        t = res.tier_metrics[f"{bp_side:g}"]
        return {
            "trades": int(res.daily_trades.sum()),
            "mean_daily_net_usd": t["mean_daily_net_usd"],
            "total_net_usd": t["total_net_usd"],
            "sharpe": t["sharpe"],
            "max_drawdown_usd": t["max_drawdown_usd"],
            "days_ge_500": t["days_ge_500"],
            "days_gt_1000": t["days_gt_1000"],
        }

    out: dict[str, dict[str, float | int | None]] = {
        "baseline_1bp_side": pack(base, 1.0),
        "cost_2x_2bp_side": pack(base, 2.0),
        "cost_3x_3bp_side": pack(base, 3.0),
        "cost_5x_5bp_side": pack(base, 5.0),
    }

    delay_res = replay_arm(panel, arm, nav_usd=nav_usd, extra_delay_bars=1)
    out["latency_plus_1bar"] = pack(delay_res, 1.0)

    miss_mask = rng.random((panel.num_sessions, panel.num_symbols, panel.num_bars)) < 0.05
    miss_res = replay_arm(panel, arm, nav_usd=nav_usd, missing_mask=miss_mask)
    out["missing_5pct_bars"] = pack(miss_res, 1.0)

    short_denied = rng.random((panel.num_sessions, panel.num_symbols)) < 0.20
    borrow_res = replay_arm(panel, arm, nav_usd=nav_usd, short_denied_mask=short_denied)
    out["short_borrow_denied_20pct"] = pack(borrow_res, 1.0)

    out["thr_0.9x"] = pack(replay_arm(panel, arm, nav_usd=nav_usd, thr_scale=0.9), 1.0)
    out["thr_1.1x"] = pack(replay_arm(panel, arm, nav_usd=nav_usd, thr_scale=1.1), 1.0)
    out["stop_0.9x"] = pack(replay_arm(panel, arm, nav_usd=nav_usd, stop_scale=0.9), 1.0)
    out["stop_1.1x"] = pack(replay_arm(panel, arm, nav_usd=nav_usd, stop_scale=1.1), 1.0)

    long_arm = ArmSpec(**{**asdict(arm), "allow_longs": True, "allow_shorts": False})
    short_arm = ArmSpec(**{**asdict(arm), "allow_longs": False, "allow_shorts": True})
    out["long_only_ablation"] = pack(replay_arm(panel, long_arm, nav_usd=nav_usd), 1.0)
    out["short_only_ablation"] = pack(replay_arm(panel, short_arm, nav_usd=nav_usd), 1.0)
    return out
