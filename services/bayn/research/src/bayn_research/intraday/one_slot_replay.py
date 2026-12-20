"""Shared pure-NumPy compact-NPZ loader and one-slot chronological intraday replay engine.

Designed for physically split flat-overnight US equity panels (such as DEV core-5m-2019-2022).
All signals receive a read-only strictly causal ``SessionView`` sliced to ``[:, :bar_index + 1]``.
Outputs are offline development diagnostics only and carry no execution authority.
"""

from __future__ import annotations

import math
import re
from collections import Counter
from collections.abc import Callable, Sequence
from dataclasses import asdict, dataclass, replace
from pathlib import Path
from typing import Literal, Protocol

import numpy as np

from bayn_research.harness.catalog import CATALOG, Entry

from .dataset import session_date, verified_file

JEV_EQUITY_SYMBOLS: tuple[str, ...] = (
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
META_ISSUER_CUTOVER = "2022-06-09"
FULL_SESSION_MINUTES = 390
_OHLC_TOLERANCE_REL = 1e-5
_ROUND_EPS = 1e-12
_SHA256_RE = re.compile(r"^[a-f0-9]{64}$")
_CATALOG_BY_SHA256: dict[str, tuple[str, Entry]] = {entry.sha256: (name, entry) for name, entry in CATALOG.items()}
_CATALOG_FAMILY_BAR_MINUTES: dict[str, int] = {
    "core-5m": 5,
    "fresh-5m": 5,
    "open-1m": 1,
}
_STOP_EXIT_REASONS: frozenset[str] = frozenset(
    {
        "EXIT_STOP_LOSS",
        "EXIT_STOP_GAP_LOSS",
        "EXIT_TRAILING_STOP",
        "EXIT_TRAILING_STOP_GAP",
        "EXIT_ADVERSE_SAME_BAR_COLLISION",
        "EXIT_BE30_RETRACE_CLOSE",
        "EXIT_STOP_LIMIT_FILL",
        "EXIT_MAX_HOLD_AFTER_UNFILLED_STOP_LIMIT",
        "EXIT_INTRADAY_HARD_FLAT_AFTER_UNFILLED_STOP_LIMIT",
    }
)


@dataclass(frozen=True)
class CompactPanel:
    """Decoded, read-only compact RTH panel with issuer-eligibility masking applied."""

    dates: tuple[str, ...]
    symbols: tuple[str, ...]
    max_bars: np.ndarray  # (T,) int32
    open_px: np.ndarray  # (T, N) float32
    ohlcvw: np.ndarray  # (T, N, B, 5) float32 -> open, high, low, close, vwap
    volume: np.ndarray  # (T, N, B) float32
    eligible_mask: np.ndarray  # (T, N) bool
    bar_minutes: int
    sha256: str
    catalog_name: str | None = None

    @property
    def full_bars(self) -> int:
        return int(self.ohlcvw.shape[2])


@dataclass(frozen=True)
class SessionView:
    """Strictly causal read-only slice for one decision bar ``bar_index``."""

    day_index: int
    session_date: str
    bar_index: int
    max_bars: int
    bar_minutes: int
    symbols: tuple[str, ...]
    eligible_mask: np.ndarray  # (N,) bool
    tradable_indices: tuple[int, ...]
    open_px: np.ndarray  # (N,) float32
    open: np.ndarray  # (N, bar_index + 1) float32
    high: np.ndarray  # (N, bar_index + 1) float32
    low: np.ndarray  # (N, bar_index + 1) float32
    close: np.ndarray  # (N, bar_index + 1) float32
    vwap: np.ndarray  # (N, bar_index + 1) float32
    volume: np.ndarray  # (N, bar_index + 1) float32
    # Strictly prior-session read-only slices [0:day_index] (never include day_index or future sessions).
    prior_dates: tuple[str, ...] = ()
    prior_max_bars: np.ndarray | None = None  # (day_index,) int32
    prior_open_px: np.ndarray | None = None  # (day_index, N) float32
    prior_ohlcvw: np.ndarray | None = None  # (day_index, N, B, 5) float32
    prior_volume: np.ndarray | None = None  # (day_index, N, B) float32
    prior_eligible_mask: np.ndarray | None = None  # (day_index, N) bool


@dataclass(frozen=True)
class SignalProposal:
    """Single directional candidate produced at the close of ``view.bar_index`` for entry at ``bar_index + 1``."""

    symbol_index: int
    side: Literal[1, -1]
    stop_price: float
    target_price: float
    score: float
    tie_breaker: float = 0.0
    dollar_volume: float = 0.0
    max_hold_bars: int | None = None
    tag: str = ""


class SignalGenerator(Protocol):
    def __call__(self, view: SessionView) -> Sequence[SignalProposal]: ...


@dataclass(frozen=True)
class OneSlotReplayConfig:
    """Risk, timing, cost, and universe controls for one-slot flat-overnight replay."""

    max_notional_usd: float = 18_000.0
    max_stop_risk_usd: float = 65.0
    max_hold_minutes: int | None = 45
    no_new_entry_last_minutes: int = 60
    trigger_cooldown_minutes: int = 20
    post_exit_cooldown_minutes: int = 20
    max_trades_per_symbol_per_session: int = 2
    max_trades_per_session: int | None = None
    entry_delay_bars: int = 0
    sizing_basis: Literal["entry_open", "causal_decision_conservative"] = "entry_open"
    entry_limit_slippage_bps: float | None = None
    entry_quote_drift_cap_bps: float | None = None
    entry_fill_mode: Literal["open", "adverse_bar_mid", "adverse_bar_extreme"] = "open"
    min_effective_stop_bps: float | None = None
    override_proposal_max_hold: bool = False
    post_stop_cooldown_minutes: int | None = None
    breakeven_r_multiple: float | None = None
    trailing_arm_r_multiple: float | None = None
    trailing_offset_r_multiple: float | None = None
    breakeven_trigger_bps: float | None = None
    breakeven_offset_bps: float = 0.0
    breakeven_trigger_basis: Literal["mfe_high_low", "close"] = "mfe_high_low"
    breakeven_min_market_separation_usd: float = 0.0
    breakeven_on_retrace: Literal["hold_existing_stop", "immediate_exit_next_open"] = "hold_existing_stop"
    price_tick_size_usd: float = 0.0
    trailing_arm_bps: float | None = None
    trailing_offset_bps: float | None = None
    protective_stop_limit_collar_bps: float | None = None
    protective_stop_limit_mode: Literal["audit_only", "resting_limit"] = "audit_only"
    truncated_window_panel: bool = False
    exclude_sessions: tuple[str, ...] = ()
    min_effective_rr_after_entry_gap: float = 1.2
    skip_early_closes: bool = True
    stress_bps_per_side: tuple[float, ...] = (1.0, 2.0, 5.0)
    # 2026 effective-dated proxy fees applied uniformly across DEV 2019-2022 panels for forward
    # apples-to-apples comparison (NOT historical 2019-2022 SEC/TAF tables; stress 1/2/5bp dominates).
    fee_schedule_label: str = "alpaca-effective-dated-2026-10-12-proxy"
    sec_sell_bps: float = 0.206
    taf_sell_per_share_usd: float = 0.0
    cat_per_share_usd: float = 0.000003
    fee_rounding_usd: float = 0.01
    allowed_symbols: tuple[str, ...] = JEV_EQUITY_SYMBOLS
    strict_unpriced_exit: bool = False

    def __post_init__(self) -> None:
        if not (math.isfinite(self.max_notional_usd) and self.max_notional_usd > 0):
            raise ValueError("max_notional_usd must be finite and positive")
        if not (math.isfinite(self.max_stop_risk_usd) and self.max_stop_risk_usd > 0):
            raise ValueError("max_stop_risk_usd must be finite and positive")
        if self.max_hold_minutes is not None and (type(self.max_hold_minutes) is not int or self.max_hold_minutes <= 0):
            raise ValueError("max_hold_minutes must be a positive integer or None")
        if self.no_new_entry_last_minutes < 0:
            raise ValueError("no_new_entry_last_minutes must be non-negative")
        if self.trigger_cooldown_minutes < 0 or self.post_exit_cooldown_minutes < 0:
            raise ValueError("cooldown minutes must be non-negative")
        if self.post_stop_cooldown_minutes is not None and (
            type(self.post_stop_cooldown_minutes) is not int or self.post_stop_cooldown_minutes < 0
        ):
            raise ValueError("post_stop_cooldown_minutes must be a non-negative integer or None")
        if self.max_trades_per_symbol_per_session <= 0:
            raise ValueError("max_trades_per_symbol_per_session must be positive")
        if self.max_trades_per_session is not None and (
            type(self.max_trades_per_session) is not int or self.max_trades_per_session <= 0
        ):
            raise ValueError("max_trades_per_session must be a positive integer or None")
        if type(self.entry_delay_bars) is not int or self.entry_delay_bars < 0:
            raise ValueError("entry_delay_bars must be a non-negative integer")
        if self.sizing_basis not in ("entry_open", "causal_decision_conservative"):
            raise ValueError("sizing_basis must be 'entry_open' or 'causal_decision_conservative'")
        if self.entry_limit_slippage_bps is not None and not (
            math.isfinite(self.entry_limit_slippage_bps) and self.entry_limit_slippage_bps >= 0
        ):
            raise ValueError("entry_limit_slippage_bps must be finite and non-negative or None")
        if self.entry_quote_drift_cap_bps is not None and not (
            math.isfinite(self.entry_quote_drift_cap_bps) and self.entry_quote_drift_cap_bps >= 0
        ):
            raise ValueError("entry_quote_drift_cap_bps must be finite and non-negative or None")
        if self.entry_fill_mode not in ("open", "adverse_bar_mid", "adverse_bar_extreme"):
            raise ValueError("entry_fill_mode must be 'open', 'adverse_bar_mid', or 'adverse_bar_extreme'")
        if self.min_effective_stop_bps is not None and not (
            math.isfinite(self.min_effective_stop_bps) and self.min_effective_stop_bps > 0
        ):
            raise ValueError("min_effective_stop_bps must be finite and positive or None")
        if self.breakeven_r_multiple is not None and not (
            math.isfinite(self.breakeven_r_multiple) and self.breakeven_r_multiple > 0
        ):
            raise ValueError("breakeven_r_multiple must be finite and positive or None")
        has_arm = self.trailing_arm_r_multiple is not None
        has_off = self.trailing_offset_r_multiple is not None
        if has_arm != has_off:
            raise ValueError("trailing_arm_r_multiple and trailing_offset_r_multiple must be set together")
        if has_arm and not (
            math.isfinite(float(self.trailing_arm_r_multiple))  # type: ignore[arg-type]
            and float(self.trailing_arm_r_multiple) > 0  # type: ignore[arg-type]
            and math.isfinite(float(self.trailing_offset_r_multiple))  # type: ignore[arg-type]
            and float(self.trailing_offset_r_multiple) > 0  # type: ignore[arg-type]
        ):
            raise ValueError("trailing stop R multiples must be finite and positive")
        if not (math.isfinite(self.breakeven_offset_bps) and self.breakeven_offset_bps >= 0):
            raise ValueError("breakeven_offset_bps must be finite and non-negative")
        if self.breakeven_trigger_bps is not None:
            if not (math.isfinite(self.breakeven_trigger_bps) and self.breakeven_trigger_bps > 0):
                raise ValueError("breakeven_trigger_bps must be finite and positive or None")
            if self.breakeven_offset_bps > self.breakeven_trigger_bps:
                raise ValueError("breakeven_offset_bps must not exceed breakeven_trigger_bps")
        if self.breakeven_trigger_basis not in ("mfe_high_low", "close"):
            raise ValueError("breakeven_trigger_basis must be 'mfe_high_low' or 'close'")
        if not (
            math.isfinite(self.breakeven_min_market_separation_usd) and self.breakeven_min_market_separation_usd >= 0
        ):
            raise ValueError("breakeven_min_market_separation_usd must be finite and non-negative")
        if self.breakeven_on_retrace not in ("hold_existing_stop", "immediate_exit_next_open"):
            raise ValueError("breakeven_on_retrace must be 'hold_existing_stop' or 'immediate_exit_next_open'")
        if not (math.isfinite(self.price_tick_size_usd) and self.price_tick_size_usd >= 0):
            raise ValueError("price_tick_size_usd must be finite and non-negative")
        has_t_arm_bps = self.trailing_arm_bps is not None
        has_t_off_bps = self.trailing_offset_bps is not None
        if has_t_arm_bps != has_t_off_bps:
            raise ValueError("trailing_arm_bps and trailing_offset_bps must be set together")
        if has_t_arm_bps:
            t_arm = float(self.trailing_arm_bps)  # type: ignore[arg-type]
            t_off = float(self.trailing_offset_bps)  # type: ignore[arg-type]
            if not (math.isfinite(t_arm) and t_arm > 0 and math.isfinite(t_off) and t_off > 0 and t_off <= t_arm):
                raise ValueError("trailing_arm_bps and trailing_offset_bps must be positive with offset <= arm")
        if self.protective_stop_limit_collar_bps is not None and not (
            math.isfinite(self.protective_stop_limit_collar_bps) and self.protective_stop_limit_collar_bps >= 0
        ):
            raise ValueError("protective_stop_limit_collar_bps must be finite and non-negative or None")
        if self.protective_stop_limit_mode not in ("audit_only", "resting_limit"):
            raise ValueError("protective_stop_limit_mode must be 'audit_only' or 'resting_limit'")
        for dt in self.exclude_sessions:
            session_date(dt)
        if not (math.isfinite(self.min_effective_rr_after_entry_gap) and self.min_effective_rr_after_entry_gap > 0):
            raise ValueError("min_effective_rr_after_entry_gap must be finite and positive")
        if not self.stress_bps_per_side or any(not math.isfinite(bp) or bp < 0 for bp in self.stress_bps_per_side):
            raise ValueError("stress_bps_per_side must be non-empty non-negative finite values")
        if len(set(self.allowed_symbols)) != len(self.allowed_symbols) or not self.allowed_symbols:
            raise ValueError("allowed_symbols must be unique and non-empty")


def v50_protective_replay_config(
    *,
    max_notional_usd: float = 18_554.68,
    max_stop_risk_usd: float = 166.99,
    max_hold_minutes: int | None = 45,
    breakeven_on_retrace: Literal["hold_existing_stop", "immediate_exit_next_open"] = "hold_existing_stop",
    protective_stop_limit_mode: Literal["audit_only", "resting_limit"] = "resting_limit",
    **overrides: object,
) -> OneSlotReplayConfig:
    """Return ``OneSlotReplayConfig`` matching sealed Bayn Jev 1.16 v50 protective mechanics."""
    kwargs: dict[str, object] = {
        "max_notional_usd": max_notional_usd,
        "max_stop_risk_usd": max_stop_risk_usd,
        "max_hold_minutes": max_hold_minutes,
        "sizing_basis": "causal_decision_conservative",
        "entry_limit_slippage_bps": 5.0,
        "min_effective_stop_bps": 15.0,
        "breakeven_trigger_bps": 30.0,
        "breakeven_offset_bps": 5.0,
        "breakeven_trigger_basis": "mfe_high_low",
        "breakeven_min_market_separation_usd": 0.01,
        "breakeven_on_retrace": breakeven_on_retrace,
        "price_tick_size_usd": 0.01,
        "protective_stop_limit_collar_bps": 5.0,
        "protective_stop_limit_mode": protective_stop_limit_mode,
        "trigger_cooldown_minutes": 20,
        "post_exit_cooldown_minutes": 0,
        "post_stop_cooldown_minutes": 15,
    }
    kwargs.update(overrides)
    return OneSlotReplayConfig(**kwargs)  # type: ignore[arg-type]


def _labels(values: np.ndarray, name: str) -> tuple[str, ...]:
    if values.ndim != 1 or not values.size or values.dtype.kind != "U":
        raise ValueError(f"{name} must be a nonempty string vector")
    labels = tuple(values.tolist())
    if len(set(labels)) != len(labels) or not all(label.strip() for label in labels):
        raise ValueError(f"{name} must be unique and nonempty")
    return labels


def _infer_bar_minutes(full_bars: int, explicit: int | None) -> int:
    if explicit is not None:
        if type(explicit) is not int or explicit <= 0 or explicit > FULL_SESSION_MINUTES:
            raise ValueError("bar_minutes must be a positive integer <= 390")
        return explicit
    if full_bars <= 0 or FULL_SESSION_MINUTES % full_bars != 0:
        raise ValueError(f"cannot infer integer bar_minutes from full_bars={full_bars}; pass bar_minutes explicitly")
    return FULL_SESSION_MINUTES // full_bars


def _build_eligible_mask(dates: tuple[str, ...], symbols: tuple[str, ...]) -> np.ndarray:
    mask = np.ones((len(dates), len(symbols)), dtype=bool)
    for n_idx, symbol in enumerate(symbols):
        if symbol == "META":
            for t_idx, dt in enumerate(dates):
                if dt < META_ISSUER_CUTOVER:
                    mask[t_idx, n_idx] = False
    return mask


def _freeze(array: np.ndarray) -> np.ndarray:
    array.setflags(write=False)
    return array


def _authorize_discovery_digest(digest: str | None, *, allow_synthetic: bool) -> str | None:
    """Authorize a physical object SHA-256 against ``bayn_research.harness.catalog`` before deserialization."""
    if not allow_synthetic:
        if digest is None or _SHA256_RE.fullmatch(digest) is None:
            raise PermissionError("discovery loads require a lowercase 64-hex pinned --sha256 digest")
        match = _CATALOG_BY_SHA256.get(digest)
        if match is None:
            raise PermissionError(f"dataset SHA-256 {digest} is not registered in bayn_research.harness.catalog")
        name, entry = match
        if entry.sealed:
            raise PermissionError(f"catalog entry {name!r} ({digest}) is sealed or mixed and barred from discovery")
        if not entry.uri.endswith(".npz"):
            raise PermissionError(f"catalog entry {name!r} ({digest}) is not a compact .npz panel")
        return name

    if digest is not None:
        match = _CATALOG_BY_SHA256.get(digest)
        if match is not None and match[1].sealed:
            name, _ = match
            raise PermissionError(
                f"catalog entry {name!r} ({digest}) is sealed or mixed and cannot be loaded with allow_synthetic=True"
            )
    return None


def load_compact_panel(
    path: str | Path,
    expected_sha256: str | None = None,
    *,
    dev_end: str | None = None,
    bar_minutes: int | None = None,
    allow_synthetic: bool = False,
) -> CompactPanel:
    """Load and validate a compact NPZ panel using exact ``dataset.py`` float32 reconstruction.

    Enforces ``bayn_research.harness.catalog`` discovery authority strictly before deserialization.
    Missing, unknown, or sealed/mixed digests are rejected with ``PermissionError``.
    Excludes ``META`` prior to ``2022-06-09`` from ``eligible_mask`` and masks its prices and
    volumes to ``NaN`` on those sessions so no signal or cross-sectional baseline can read them.
    """
    if not allow_synthetic and dev_end is not None:
        raise PermissionError(
            "dev_end slicing is forbidden on catalog discovery loads; supply an unsealed DEV catalog entry"
        )
    _authorize_discovery_digest(expected_sha256, allow_synthetic=allow_synthetic)

    with verified_file(path, expected_sha256) as (stream, digest):
        catalog_name = _authorize_discovery_digest(digest, allow_synthetic=allow_synthetic)
        with np.load(stream, allow_pickle=False) as pack:
            if not isinstance(pack, np.lib.npyio.NpzFile):
                raise ValueError("expected an NPZ compact panel")
            if len(set(pack.files)) != len(pack.files):
                raise ValueError("duplicate NPZ member")
            dates = tuple(map(session_date, _labels(pack["dates"], "dates")))
            if dates != tuple(sorted(dates)):
                raise ValueError("dates must be strictly increasing")
            if dev_end is not None and session_date(dev_end) >= dates[0]:
                raise ValueError("physical split requires dev_end < oos_start")
            symbols = _labels(pack["symbols"], "symbols")
            t_len, n_len = len(dates), len(symbols)

            def array(key: str, dtype: type, shape: tuple[int, ...]) -> np.ndarray:
                data = pack[key]
                if data.dtype != dtype or data.shape != shape:
                    raise ValueError(f"expected {key} {shape} {dtype.__name__}")
                return np.asarray(data)

            max_bars = array("max_bars", np.int16, (t_len,)).astype(np.int32)
            open_px = array("open_px", np.float32, (t_len, n_len)).copy()
            rel = pack["rel_ohlcvw"]
            if rel.dtype != np.float16 or rel.ndim != 4 or rel.shape[:2] != (t_len, n_len) or rel.shape[-1] != 5:
                raise ValueError("expected rel_ohlcvw (T, N, B, 5) float16")
            b_len = int(rel.shape[2])
            catalog_match = _CATALOG_BY_SHA256.get(digest) if catalog_name else None
            catalog_family = catalog_match[1].family if catalog_match is not None else None
            expected_bar_min = _CATALOG_FAMILY_BAR_MINUTES.get(catalog_family) if catalog_family else None
            if expected_bar_min is not None:
                if bar_minutes is not None and bar_minutes != expected_bar_min:
                    raise ValueError(
                        f"bar_minutes={bar_minutes} mismatches catalog family {catalog_family!r} "
                        f"(expected {expected_bar_min})"
                    )
                inferred_minutes = _infer_bar_minutes(b_len, expected_bar_min)
            else:
                inferred_minutes = _infer_bar_minutes(b_len, bar_minutes)
            if not np.all((max_bars >= 1) & (max_bars <= b_len)):
                raise ValueError("max_bars outside [1, B]")

            closed = np.arange(b_len)[None, :] >= max_bars[:, None]
            prices = rel.astype(np.float32)
            if np.any(np.any(np.isfinite(prices), axis=(1, 3)) & closed):
                raise ValueError("finite price at or beyond max_bars")
            if np.any(np.isinf(open_px)) or np.any(open_px <= 0) or np.any(np.isinf(prices)):
                raise ValueError("invalid open_px or relative price")
            if np.any(np.any(np.isfinite(prices), axis=(2, 3)) & np.isnan(open_px)):
                raise ValueError("missing open_px for observed prices")

            prices = (prices + np.float32(1.0)) * open_px[..., None, None]
            if np.any(np.isinf(prices)) or np.any(prices <= 0):
                raise ValueError("invalid reconstructed price")

            o_arr, h_arr, l_arr, c_arr = prices[..., 0], prices[..., 1], prices[..., 2], prices[..., 3]
            finite_ohlc = np.isfinite(o_arr) & np.isfinite(h_arr) & np.isfinite(l_arr) & np.isfinite(c_arr)
            tol = np.float32(_OHLC_TOLERANCE_REL) * np.maximum(np.abs(h_arr), np.float32(1.0))
            invalid_ohlc = finite_ohlc & (
                (l_arr > o_arr + tol)
                | (l_arr > c_arr + tol)
                | (h_arr < o_arr - tol)
                | (h_arr < c_arr - tol)
                | (l_arr > h_arr + tol)
            )
            if np.any(invalid_ohlc):
                raise ValueError("inconsistent reconstructed OHLC prices")

            log1p_vol = array("log1p_vol", np.float16, (t_len, n_len, b_len))
            volume = np.expm1(log1p_vol.astype(np.float32))
            if np.any(np.isinf(volume)) or np.any(volume < 0):
                raise ValueError("invalid volume")
            volume = np.where(closed[:, None, :], np.nan, volume).astype(np.float32)

            eligible_mask = _build_eligible_mask(dates, symbols)
            if not np.all(eligible_mask):
                ineligible = ~eligible_mask
                open_px = np.where(ineligible, np.nan, open_px).astype(np.float32)
                prices = np.where(ineligible[..., None, None], np.nan, prices).astype(np.float32)
                volume = np.where(ineligible[..., None], np.nan, volume).astype(np.float32)

    return CompactPanel(
        dates=dates,
        symbols=symbols,
        max_bars=_freeze(max_bars),
        open_px=_freeze(open_px),
        ohlcvw=_freeze(prices),
        volume=_freeze(volume),
        eligible_mask=_freeze(eligible_mask),
        bar_minutes=inferred_minutes,
        sha256=digest,
        catalog_name=catalog_name,
    )


def _ceil_increment(value: float, increment: float) -> float:
    if value <= 0.0:
        return 0.0
    if increment <= 0.0:
        return value
    return math.ceil(value / increment - _ROUND_EPS) * increment


def _is_valid_bar(open_p: float, high_p: float, low_p: float, close_p: float, vol: float) -> bool:
    return (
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
    )


def _max_drawdown(series: Sequence[float]) -> float:
    equity = 0.0
    peak = 0.0
    max_dd = 0.0
    for pnl in series:
        equity += pnl
        if equity > peak:
            peak = equity
        dd = peak - equity
        if dd > max_dd:
            max_dd = dd
    return max_dd


def _annualized_sharpe(daily_pnls: Sequence[float]) -> float | None:
    n = len(daily_pnls)
    if n < 2:
        return None
    arr = np.asarray(daily_pnls, dtype=np.float64)
    std = float(arr.std(ddof=1))
    if not (math.isfinite(std) and std > 0.0):
        return None
    return float(math.sqrt(252.0) * float(arr.mean()) / std)


def _bp_key(bp: float) -> str:
    return str(int(bp)) if float(bp).is_integer() else f"{bp:g}"


def _read_only_view(array: np.ndarray) -> np.ndarray:
    view = array.view()
    view.setflags(write=False)
    return view


def _make_session_view(
    panel: CompactPanel,
    day_index: int,
    bar_index: int,
    tradable_indices: tuple[int, ...],
) -> SessionView:
    end = bar_index + 1
    day_ohlcvw = panel.ohlcvw[day_index]
    day_vol = panel.volume[day_index]
    return SessionView(
        day_index=day_index,
        session_date=panel.dates[day_index],
        bar_index=bar_index,
        max_bars=int(panel.max_bars[day_index]),
        bar_minutes=panel.bar_minutes,
        symbols=panel.symbols,
        eligible_mask=_read_only_view(panel.eligible_mask[day_index]),
        tradable_indices=tradable_indices,
        open_px=_read_only_view(panel.open_px[day_index]),
        open=_read_only_view(day_ohlcvw[:, :end, 0]),
        high=_read_only_view(day_ohlcvw[:, :end, 1]),
        low=_read_only_view(day_ohlcvw[:, :end, 2]),
        close=_read_only_view(day_ohlcvw[:, :end, 3]),
        vwap=_read_only_view(day_ohlcvw[:, :end, 4]),
        volume=_read_only_view(day_vol[:, :end]),
        prior_dates=panel.dates[:day_index],
        prior_max_bars=_read_only_view(panel.max_bars[:day_index]),
        prior_open_px=_read_only_view(panel.open_px[:day_index]),
        prior_ohlcvw=_read_only_view(panel.ohlcvw[:day_index]),
        prior_volume=_read_only_view(panel.volume[:day_index]),
        prior_eligible_mask=_read_only_view(panel.eligible_mask[:day_index]),
    )


def _quantize_price(value: float, tick: float, direction: Literal["UP", "DOWN"]) -> float:
    if tick <= 0.0:
        return value
    scaled = value / tick
    if direction == "UP":
        return math.ceil(scaled - _ROUND_EPS) * tick
    return math.floor(scaled + _ROUND_EPS) * tick


def _compute_stop_limit_price(stop_price: float, side: Literal[1, -1], collar_bps: float, tick: float) -> float:
    """Compute protective stop-limit price matching ``replace-order.ts:281-294`` conservative rounding."""
    if side == 1:
        raw_limit = stop_price * (1.0 - collar_bps / 10_000.0)
        return _quantize_price(raw_limit, tick, "UP")
    raw_limit = stop_price * (1.0 + collar_bps / 10_000.0)
    return _quantize_price(raw_limit, tick, "DOWN")


@dataclass
class _OpenPosition:
    proposal: SignalProposal
    symbol: str
    entry_bar: int
    entry_price: float
    shares: int
    effective_stop_dist: float
    planned_stop_risk_usd: float
    deadline_bar: int
    active_stop_price: float
    peak_favorable_price: float
    decision_bar: int = 0
    decision_close: float = 0.0
    unclamped_deadline_bar: int | None = None
    be30_armed: bool = False
    pending_retrace_close: bool = False
    working_stop_limit: float | None = None
    missing_bars_during_hold: int = 0
    first_missing_hold_bar: int | None = None
    resumed_after_missing_hold_bar: bool = False


def _tighten_stop_causally(
    pos: _OpenPosition,
    high_p: float,
    low_p: float,
    close_p: float,
    cfg: OneSlotReplayConfig,
    reasons: Counter[str] | None = None,
) -> None:
    """Update active stop strictly from completed bar data for subsequent bars only."""
    side = pos.proposal.side
    r_dist = pos.effective_stop_dist
    entry = pos.entry_price
    target = pos.proposal.target_price
    tick = cfg.price_tick_size_usd
    min_sep = cfg.breakeven_min_market_separation_usd

    if side == 1:
        if high_p > pos.peak_favorable_price:
            pos.peak_favorable_price = high_p
        if (
            cfg.breakeven_r_multiple is not None
            and (close_p - entry) >= cfg.breakeven_r_multiple * r_dist
            and entry > pos.active_stop_price
        ):
            pos.active_stop_price = entry
        if (
            cfg.trailing_arm_r_multiple is not None
            and cfg.trailing_offset_r_multiple is not None
            and (pos.peak_favorable_price - entry) >= cfg.trailing_arm_r_multiple * r_dist
        ):
            candidate_stop = pos.peak_favorable_price - cfg.trailing_offset_r_multiple * r_dist
            if candidate_stop > pos.active_stop_price:
                pos.active_stop_price = candidate_stop
    else:
        if low_p < pos.peak_favorable_price:
            pos.peak_favorable_price = low_p
        if (
            cfg.breakeven_r_multiple is not None
            and (entry - close_p) >= cfg.breakeven_r_multiple * r_dist
            and entry < pos.active_stop_price
        ):
            pos.active_stop_price = entry
        if (
            cfg.trailing_arm_r_multiple is not None
            and cfg.trailing_offset_r_multiple is not None
            and (entry - pos.peak_favorable_price) >= cfg.trailing_arm_r_multiple * r_dist
        ):
            candidate_stop = pos.peak_favorable_price + cfg.trailing_offset_r_multiple * r_dist
            if candidate_stop < pos.active_stop_price:
                pos.active_stop_price = candidate_stop

    # Exact fixed-bps BE30 ratchet matching dynamic-exit-policy.ts & observe-composition/be30.ts.
    if cfg.breakeven_trigger_bps is not None and not pos.be30_armed:
        mfe_val = pos.peak_favorable_price if cfg.breakeven_trigger_basis == "mfe_high_low" else close_p
        favorable = side * (mfe_val - entry)
        if favorable + _ROUND_EPS >= entry * (cfg.breakeven_trigger_bps / 10_000.0):
            raw_target = entry + side * (entry * (cfg.breakeven_offset_bps / 10_000.0))
            quant_dir: Literal["UP", "DOWN"] = "UP" if side == 1 else "DOWN"
            target_stop = _quantize_price(raw_target, tick, quant_dir)
            if side * (target_stop - pos.active_stop_price) > _ROUND_EPS:
                if side * (target - target_stop) < min_sep - _ROUND_EPS:
                    if reasons is not None:
                        reasons["BE30_SEALED_TARGET"] += 1
                elif side * (close_p - target_stop) < min_sep - _ROUND_EPS:
                    if reasons is not None:
                        reasons["BE30_RETRACE_DEFERRED"] += 1
                    if cfg.breakeven_on_retrace == "immediate_exit_next_open":
                        pos.pending_retrace_close = True
                else:
                    pos.active_stop_price = target_stop
                    pos.be30_armed = True
                    if reasons is not None:
                        reasons["BE30_ARMED"] += 1

    # Causal fixed-bps trailing stop (disabled in production v50; enabled for trailing sensitivity).
    if cfg.trailing_arm_bps is not None and cfg.trailing_offset_bps is not None:
        favorable = side * (pos.peak_favorable_price - entry)
        if favorable + _ROUND_EPS >= entry * (cfg.trailing_arm_bps / 10_000.0):
            raw_cand = pos.peak_favorable_price - side * (entry * (cfg.trailing_offset_bps / 10_000.0))
            # Quantize toward less protection, matching profitability-policy.ts:127.
            trail_dir: Literal["UP", "DOWN"] = "DOWN" if side == 1 else "UP"
            cand_stop = _quantize_price(raw_cand, tick, trail_dir)
            if (
                side * (cand_stop - pos.active_stop_price) > _ROUND_EPS
                and side * (target - cand_stop) >= min_sep - _ROUND_EPS
                and side * (close_p - cand_stop) >= min_sep - _ROUND_EPS
            ):
                pos.active_stop_price = cand_stop


def _build_closed_trade(
    session_date_str: str,
    pos: _OpenPosition,
    exit_bar: int | None,
    exit_price: float | None,
    exit_reason: str,
    adverse_same_bar_collision: bool,
    gap_through_stop: bool,
) -> dict:
    entry_notional = pos.shares * pos.entry_price
    if exit_bar is None or exit_price is None:
        return {
            "session": session_date_str,
            "symbol": pos.symbol,
            "side": "LONG" if pos.proposal.side == 1 else "SHORT",
            "entry_bar": pos.entry_bar,
            "exit_bar": None,
            "hold_bars": None,
            "shares": pos.shares,
            "entry_price": round(pos.entry_price, 6),
            "exit_price": None,
            "stop_price": round(pos.proposal.stop_price, 6),
            "target_price": round(pos.proposal.target_price, 6),
            "entry_notional_usd": round(entry_notional, 6),
            "exit_notional_usd": None,
            "turnover_usd": None,
            "planned_stop_risk_usd": round(pos.planned_stop_risk_usd, 6),
            "gross_usd": None,
            "realized_loss_exceeded_planned_stop": None,
            "exit_reason": exit_reason,
            "adverse_same_bar_collision": adverse_same_bar_collision,
            "gap_through_stop": gap_through_stop,
            "missing_bars_during_hold": pos.missing_bars_during_hold,
            "score": round(pos.proposal.score, 6),
            "tag": pos.proposal.tag,
        }

    exit_notional = pos.shares * exit_price
    turnover = entry_notional + exit_notional
    gross = pos.proposal.side * (exit_notional - entry_notional)
    return {
        "session": session_date_str,
        "symbol": pos.symbol,
        "side": "LONG" if pos.proposal.side == 1 else "SHORT",
        "entry_bar": pos.entry_bar,
        "exit_bar": exit_bar,
        "hold_bars": exit_bar - pos.entry_bar,
        "shares": pos.shares,
        "entry_price": round(pos.entry_price, 6),
        "exit_price": round(exit_price, 6),
        "stop_price": round(pos.proposal.stop_price, 6),
        "target_price": round(pos.proposal.target_price, 6),
        "entry_notional_usd": round(entry_notional, 6),
        "exit_notional_usd": round(exit_notional, 6),
        "turnover_usd": round(turnover, 6),
        "planned_stop_risk_usd": round(pos.planned_stop_risk_usd, 6),
        "gross_usd": round(gross, 6),
        "realized_loss_exceeded_planned_stop": bool(-gross > pos.planned_stop_risk_usd + _ROUND_EPS),
        "exit_reason": exit_reason,
        "adverse_same_bar_collision": adverse_same_bar_collision,
        "gap_through_stop": gap_through_stop,
        "missing_bars_during_hold": pos.missing_bars_during_hold,
        "score": round(pos.proposal.score, 6),
        "tag": pos.proposal.tag,
    }


def _deadline_exceeds_truncated_panel(
    pos: _OpenPosition,
    max_bar_count: int,
    cfg: OneSlotReplayConfig | None,
) -> bool:
    return (
        cfg is not None
        and cfg.truncated_window_panel
        and (pos.unclamped_deadline_bar is None or pos.unclamped_deadline_bar > max_bar_count - 1)
    )


def _evaluate_exit_on_bar(
    session_date_str: str,
    pos: _OpenPosition,
    bar_idx: int,
    max_bar_count: int,
    open_p: float,
    high_p: float,
    low_p: float,
    close_p: float | None = None,
    cfg: OneSlotReplayConfig | None = None,
    reasons: Counter[str] | None = None,
) -> dict | None:
    side = pos.proposal.side
    stop = pos.active_stop_price
    trailed = stop != pos.proposal.stop_price
    target = pos.proposal.target_price
    stop_reason = "EXIT_TRAILING_STOP" if trailed else "EXIT_STOP_LOSS"
    stop_gap_reason = "EXIT_TRAILING_STOP_GAP" if trailed else "EXIT_STOP_GAP_LOSS"
    truncated_last = bar_idx == max_bar_count - 1 and _deadline_exceeds_truncated_panel(pos, max_bar_count, cfg)

    # 0a) Immediate exit at next open requested by BE30 retrace guard (v48-management.ts:224).
    if pos.pending_retrace_close:
        return _build_closed_trade(session_date_str, pos, bar_idx, open_p, "EXIT_BE30_RETRACE_CLOSE", False, False)

    # 0b) Working resting stop-limit order left unfilled from a prior collar breach.
    if pos.working_stop_limit is not None:
        w_lim = pos.working_stop_limit
        open_recovers = open_p >= w_lim - _ROUND_EPS if side == 1 else open_p <= w_lim + _ROUND_EPS
        if open_recovers:
            return _build_closed_trade(session_date_str, pos, bar_idx, w_lim, "EXIT_STOP_LIMIT_FILL", False, True)
        if bar_idx >= pos.deadline_bar and not truncated_last:
            reason = (
                "EXIT_MAX_HOLD_AFTER_UNFILLED_STOP_LIMIT"
                if pos.deadline_bar < max_bar_count - 1
                else "EXIT_INTRADAY_HARD_FLAT_AFTER_UNFILLED_STOP_LIMIT"
            )
            return _build_closed_trade(session_date_str, pos, bar_idx, open_p, reason, False, True)
        bar_recovers = high_p >= w_lim - _ROUND_EPS if side == 1 else low_p <= w_lim + _ROUND_EPS
        if bar_recovers:
            return _build_closed_trade(session_date_str, pos, bar_idx, w_lim, "EXIT_STOP_LIMIT_FILL", False, True)
        if reasons is not None:
            reasons["STOP_LIMIT_GAP_UNFILLED_EXPOSED"] += 1
        return None

    collar_bps = cfg.protective_stop_limit_collar_bps if cfg is not None else None
    collar_mode = cfg.protective_stop_limit_mode if cfg is not None else "audit_only"
    tick = cfg.price_tick_size_usd if cfg is not None else 0.0

    # 1) Observable open-of-bar chronology (checked before deadline and intrabar collisions).
    #    Check stop before target so any degenerate stop>=target configuration stays conservative.
    open_stop_gap = open_p < stop if side == 1 else open_p > stop
    if open_stop_gap:
        if collar_bps is not None:
            stop_limit = _compute_stop_limit_price(stop, side, collar_bps, tick)
            breached_collar = open_p < stop_limit - _ROUND_EPS if side == 1 else open_p > stop_limit + _ROUND_EPS
            if breached_collar:
                if reasons is not None:
                    reasons["STOP_LIMIT_GAP_COLLAR_BREACH"] += 1
                if collar_mode == "resting_limit":
                    if bar_idx >= pos.deadline_bar and not truncated_last:
                        reason = (
                            "EXIT_MAX_HOLD_AFTER_UNFILLED_STOP_LIMIT"
                            if pos.deadline_bar < max_bar_count - 1
                            else "EXIT_INTRADAY_HARD_FLAT_AFTER_UNFILLED_STOP_LIMIT"
                        )
                        return _build_closed_trade(session_date_str, pos, bar_idx, open_p, reason, False, True)
                    bar_recovers = high_p >= stop_limit - _ROUND_EPS if side == 1 else low_p <= stop_limit + _ROUND_EPS
                    if bar_recovers:
                        return _build_closed_trade(
                            session_date_str, pos, bar_idx, stop_limit, "EXIT_STOP_LIMIT_FILL", False, True
                        )
                    pos.working_stop_limit = stop_limit
                    if reasons is not None:
                        reasons["STOP_LIMIT_GAP_UNFILLED_EXPOSED"] += 1
                    return None
        return _build_closed_trade(session_date_str, pos, bar_idx, open_p, stop_gap_reason, False, True)
    if open_p == stop:
        return _build_closed_trade(session_date_str, pos, bar_idx, open_p, stop_reason, False, False)
    open_target_hit = open_p >= target if side == 1 else open_p <= target
    if open_target_hit:
        return _build_closed_trade(session_date_str, pos, bar_idx, target, "EXIT_TAKE_PROFIT", False, False)

    # 2) Deadline flatten at bar open (open_p is strictly between stop and target).
    #    On a truncated-window panel, do NOT fabricate an EOD flatten before the real deadline.
    if bar_idx >= pos.deadline_bar and not truncated_last:
        reason = "EXIT_MAX_HOLD" if pos.deadline_bar < max_bar_count - 1 else "EXIT_INTRADAY_HARD_FLAT"
        return _build_closed_trade(session_date_str, pos, bar_idx, open_p, reason, False, False)

    # 3) Intrabar checks (open_p strictly inside bracket; simultaneous touches are unobservable).
    stop_hit = low_p <= stop if side == 1 else high_p >= stop
    target_hit = high_p >= target if side == 1 else low_p <= target

    if stop_hit and collar_bps is not None and close_p is not None and reasons is not None:
        stop_limit = _compute_stop_limit_price(stop, side, collar_bps, tick)
        if (side == 1 and close_p < stop_limit - _ROUND_EPS) or (side == -1 and close_p > stop_limit + _ROUND_EPS):
            reasons["STOP_LIMIT_INTRABAR_CLOSE_BELOW_COLLAR"] += 1

    if stop_hit and target_hit:
        return _build_closed_trade(
            session_date_str,
            pos,
            bar_idx,
            stop,
            "EXIT_ADVERSE_SAME_BAR_COLLISION",
            True,
            False,
        )
    if stop_hit:
        return _build_closed_trade(session_date_str, pos, bar_idx, stop, stop_reason, False, False)
    if target_hit:
        return _build_closed_trade(session_date_str, pos, bar_idx, target, "EXIT_TAKE_PROFIT", False, False)
    return None


def _resolve_entry_fill(
    prop: SignalProposal,
    decision_close: float,
    open_p: float,
    high_p: float,
    low_p: float,
    cfg: OneSlotReplayConfig,
) -> tuple[float, int, float, float] | str:
    """Validate entry friction/sizing guards and return ``(fill_p, shares, eff_stop, planned_risk)`` or reason."""
    side = prop.side
    tick = cfg.price_tick_size_usd

    if cfg.entry_quote_drift_cap_bps is not None and decision_close > 0.0:
        drift_frac = abs(open_p - decision_close) / decision_close
        if drift_frac > cfg.entry_quote_drift_cap_bps / 10_000.0 + _ROUND_EPS:
            return "ENTRY_QUOTE_DRIFT_EXCEEDED"

    limit_price: float | None = None
    if cfg.entry_limit_slippage_bps is not None and decision_close > 0.0:
        # Round toward the permitted slippage boundary (buy DOWN, sell UP),
        # matching deriveExecutionIntentPricing in services/bayn/src/execution/intent-pricing.ts:85-90.
        # Compare using float32-safe tolerance (~1.3 ULP when tick-quantized) so exact-penny
        # opens stored in float32 CompactPanel arrays (e.g. float32(99.96) == 99.959999...)
        # are not spuriously rejected against a penny limit.
        raw_lim = decision_close * (1.0 + side * cfg.entry_limit_slippage_bps / 10_000.0)
        limit_tol = _ROUND_EPS if tick <= 0.0 else max(_ROUND_EPS, min(tick * 1e-2, 1e-7 * abs(raw_lim)))
        if side == 1:
            limit_price = _quantize_price(raw_lim, tick, "DOWN")
            if open_p > limit_price + limit_tol:
                return "ENTRY_LIMIT_EXCEEDED_AT_OPEN"
        else:
            limit_price = _quantize_price(raw_lim, tick, "UP")
            if open_p < limit_price - limit_tol:
                return "ENTRY_LIMIT_EXCEEDED_AT_OPEN"

    if cfg.entry_fill_mode == "open":
        fill_p = open_p
    elif cfg.entry_fill_mode == "adverse_bar_mid":
        fill_p = 0.5 * (open_p + high_p) if side == 1 else 0.5 * (open_p + low_p)
    else:
        fill_p = high_p if side == 1 else low_p

    if limit_price is not None:
        fill_p = min(fill_p, limit_price) if side == 1 else max(fill_p, limit_price)

    gapped_past_stop = fill_p <= prop.stop_price if side == 1 else fill_p >= prop.stop_price
    gapped_past_target = fill_p >= prop.target_price if side == 1 else fill_p <= prop.target_price
    if gapped_past_stop:
        return "ENTRY_GAP_PAST_STOP"
    if gapped_past_target:
        return "ENTRY_GAP_PAST_TARGET"

    eff_stop = (fill_p - prop.stop_price) if side == 1 else (prop.stop_price - fill_p)
    eff_target = (prop.target_price - fill_p) if side == 1 else (fill_p - prop.target_price)
    if (
        cfg.min_effective_stop_bps is not None
        and eff_stop / fill_p < cfg.min_effective_stop_bps / 10_000.0 - _ROUND_EPS
    ):
        return "ENTRY_EFFECTIVE_STOP_TOO_TIGHT"
    if eff_target + _ROUND_EPS < cfg.min_effective_rr_after_entry_gap * eff_stop:
        return "ENTRY_GAP_ERODED_REWARD_RISK"

    if cfg.sizing_basis == "causal_decision_conservative" and decision_close > 0.0:
        planned_stop = (decision_close - prop.stop_price) if side == 1 else (prop.stop_price - decision_close)
        sizing_price = max(decision_close, fill_p)
        sizing_stop_dist = max(planned_stop, eff_stop)
        if sizing_stop_dist <= 0.0:
            return "INSUFFICIENT_SIZE_FOR_LIMITS"
        max_by_notional = math.floor(cfg.max_notional_usd / sizing_price)
        max_by_risk = math.floor(cfg.max_stop_risk_usd / sizing_stop_dist)
    else:
        max_by_notional = math.floor(cfg.max_notional_usd / fill_p)
        max_by_risk = math.floor(cfg.max_stop_risk_usd / eff_stop)

    shares = min(max_by_notional, max_by_risk)
    if shares <= 0:
        return "INSUFFICIENT_SIZE_FOR_LIMITS"
    return (fill_p, shares, eff_stop, shares * eff_stop)


def _validate_proposal(
    proposal: SignalProposal,
    view: SessionView,
    tradable_set: set[int],
) -> None:
    if proposal.symbol_index not in tradable_set:
        raise ValueError(f"proposal targets non-tradable or ineligible symbol_index={proposal.symbol_index}")
    if proposal.side not in (1, -1):
        raise ValueError(f"proposal side must be 1 or -1, got {proposal.side}")
    if not (math.isfinite(proposal.stop_price) and proposal.stop_price > 0):
        raise ValueError("proposal stop_price must be finite and positive")
    if not (math.isfinite(proposal.target_price) and proposal.target_price > 0):
        raise ValueError("proposal target_price must be finite and positive")
    if not math.isfinite(proposal.score):
        raise ValueError("proposal score must be finite")
    if proposal.max_hold_bars is not None and (type(proposal.max_hold_bars) is not int or proposal.max_hold_bars <= 0):
        raise ValueError("proposal max_hold_bars must be a positive integer or None")
    ref_close = float(view.close[proposal.symbol_index, view.bar_index])
    if not (math.isfinite(ref_close) and ref_close > 0):
        raise ValueError("proposal references missing/invalid close at decision bar")
    if proposal.side == 1 and not (proposal.stop_price < ref_close < proposal.target_price):
        raise ValueError("LONG proposal must satisfy stop_price < close < target_price")
    if proposal.side == -1 and not (proposal.target_price < ref_close < proposal.stop_price):
        raise ValueError("SHORT proposal must satisfy target_price < close < stop_price")


def _session_explicit_fees(trades: Sequence[dict], config: OneSlotReplayConfig) -> dict[str, float]:
    sell_notional = 0.0
    sell_shares = 0
    total_shares = 0
    for trade in trades:
        if trade["exit_price"] is None:
            continue
        shares = int(trade["shares"])
        entry_n = float(trade["entry_notional_usd"])
        exit_n = float(trade["exit_notional_usd"])
        total_shares += 2 * shares
        sell_shares += shares
        sell_notional += exit_n if trade["side"] == "LONG" else entry_n

    sec_raw = sell_notional * (config.sec_sell_bps / 10_000.0)
    taf_raw = sell_shares * config.taf_sell_per_share_usd
    cat_raw = total_shares * config.cat_per_share_usd
    sec_fee = _ceil_increment(sec_raw, config.fee_rounding_usd)
    taf_fee = _ceil_increment(taf_raw, config.fee_rounding_usd)
    cat_fee = _ceil_increment(cat_raw, config.fee_rounding_usd)
    return {
        "commission_usd": 0.0,
        "sec_usd": round(sec_fee, 6),
        "taf_usd": round(taf_fee, 6),
        "cat_usd": round(cat_fee, 6),
        "total_usd": round(sec_fee + taf_fee + cat_fee, 6),
    }


def _gross_bps_per_rt(gross: float, turnover: float) -> float | None:
    if turnover <= 0.0:
        return None
    return round(10_000.0 * gross / (turnover / 2.0), 4)


def _entry_hour_bucket(entry_bar: int, bar_minutes: int) -> str:
    # Session starts at 09:30 NY (570m after midnight).
    total_min = 9 * 60 + 30 + entry_bar * bar_minutes
    start_h = (total_min - 30) // 60
    return f"{start_h:02d}:30-{start_h + 1:02d}:30"


def _build_attributions(
    all_trades: Sequence[dict],
    sessions_out: Sequence[dict],
    bar_minutes: int,
    stress_keys: Sequence[str],
) -> dict:
    priced = [t for t in all_trades if t["gross_usd"] is not None]

    reason_groups: dict[str, list[dict]] = {}
    hour_groups: dict[str, list[dict]] = {}
    symbol_groups: dict[str, list[dict]] = {}
    for trade in priced:
        reason_groups.setdefault(str(trade["exit_reason"]), []).append(trade)
        hour_groups.setdefault(_entry_hour_bucket(int(trade["entry_bar"]), bar_minutes), []).append(trade)
        symbol_groups.setdefault(str(trade["symbol"]), []).append(trade)

    by_exit_reason = {}
    for key in sorted(reason_groups):
        grp = reason_groups[key]
        g = sum(float(t["gross_usd"]) for t in grp)
        tv = sum(float(t["turnover_usd"]) for t in grp)
        by_exit_reason[key] = {
            "count": len(grp),
            "gross_usd": round(g, 6),
            "avg_gross_usd": round(g / len(grp), 6),
            "turnover_usd": round(tv, 6),
            "gross_bps_per_rt": _gross_bps_per_rt(g, tv),
            "avg_hold_bars": round(sum(int(t["hold_bars"]) for t in grp) / len(grp), 3),
        }

    by_entry_hour = {}
    for key in sorted(hour_groups):
        grp = hour_groups[key]
        g = sum(float(t["gross_usd"]) for t in grp)
        tv = sum(float(t["turnover_usd"]) for t in grp)
        by_entry_hour[key] = {
            "count": len(grp),
            "gross_usd": round(g, 6),
            "turnover_usd": round(tv, 6),
            "gross_bps_per_rt": _gross_bps_per_rt(g, tv),
        }

    by_symbol = {}
    for key in sorted(symbol_groups):
        grp = symbol_groups[key]
        g = sum(float(t["gross_usd"]) for t in grp)
        tv = sum(float(t["turnover_usd"]) for t in grp)
        by_symbol[key] = {
            "count": len(grp),
            "wins": sum(1 for t in grp if float(t["gross_usd"]) > 0.0),
            "losses": sum(1 for t in grp if float(t["gross_usd"]) < 0.0),
            "gross_usd": round(g, 6),
            "turnover_usd": round(tv, 6),
            "gross_bps_per_rt": _gross_bps_per_rt(g, tv),
        }

    year_groups: dict[str, list[dict]] = {}
    for sess in sessions_out:
        year_groups.setdefault(str(sess["session"])[:4], []).append(sess)

    by_year = {}
    for yr in sorted(year_groups):
        rows = year_groups[yr]
        unpriced = sum(int(r["unpriced_exits_count"]) for r in rows)
        complete = unpriced == 0
        by_year[yr] = {
            "evaluated_sessions": len(rows),
            "priced_trades_count": sum(int(r["priced_trades_count"]) for r in rows),
            "unpriced_exits_count": unpriced,
            "complete_net_available": complete,
            "gross_usd": round(sum(float(r["gross_usd"]) for r in rows), 6) if complete else None,
            "turnover_usd": round(sum(float(r["turnover_usd"]) for r in rows), 6) if complete else None,
            "net_by_stress_bps": (
                {k: round(sum(float(r["net_by_stress_bps"][k]) for r in rows), 6) for k in stress_keys}
                if complete
                else None
            ),
        }

    return {
        "by_exit_reason": by_exit_reason,
        "by_entry_hour": by_entry_hour,
        "by_symbol": by_symbol,
        "by_year": by_year,
    }


def _side_summary(trades: Sequence[dict]) -> dict:
    priced = [t for t in trades if t["gross_usd"] is not None]
    unpriced = [t for t in trades if t["gross_usd"] is None]
    return {
        "priced_trades_count": len(priced),
        "unpriced_exits_count": len(unpriced),
        "wins": sum(1 for t in priced if float(t["gross_usd"]) > 0.0),
        "losses": sum(1 for t in priced if float(t["gross_usd"]) < 0.0),
        "flat_trades": sum(1 for t in priced if float(t["gross_usd"]) == 0.0),
        "priced_gross_usd": round(sum(float(t["gross_usd"]) for t in priced), 6),
        "priced_turnover_usd": round(sum(float(t["turnover_usd"]) for t in priced), 6),
    }


def run_one_slot_replay(
    panel: CompactPanel,
    signal_fn: SignalGenerator,
    config: OneSlotReplayConfig | None = None,
    *,
    strategy_name: str,
    rules_hash: str,
    include_trades: bool = False,
) -> dict:
    """Run a strictly causal, one-open-trade-max chronological replay over ``panel``."""
    cfg = config if config is not None else OneSlotReplayConfig()
    full_bars = panel.full_bars
    bar_min = panel.bar_minutes

    default_hold_bars = None if cfg.max_hold_minutes is None else max(1, cfg.max_hold_minutes // bar_min)
    cutoff_bars = max(1, cfg.no_new_entry_last_minutes // bar_min)
    trigger_cd_bars = max(1, cfg.trigger_cooldown_minutes // bar_min)
    post_exit_cd_bars = 0 if cfg.post_exit_cooldown_minutes == 0 else max(1, cfg.post_exit_cooldown_minutes // bar_min)
    post_stop_cd_bars = (
        None
        if cfg.post_stop_cooldown_minutes is None
        else (0 if cfg.post_stop_cooldown_minutes == 0 else max(1, cfg.post_stop_cooldown_minutes // bar_min))
    )
    excluded_sessions_set = set(cfg.exclude_sessions)
    allowed_set = set(cfg.allowed_symbols)
    stress_keys = [_bp_key(bp) for bp in cfg.stress_bps_per_side]

    skipped_sessions: list[dict] = []
    sessions_out: list[dict] = []
    all_trades: list[dict] = []
    total_reasons: Counter[str] = Counter()

    zero_trade_sessions = 0
    unpriced_exits_total = 0
    unpriced_entry_notional_total = 0.0
    unpriced_planned_stop_risk_total = 0.0
    priced_gross_total = 0.0
    priced_turnover_total = 0.0
    priced_fees_total = 0.0
    max_entry_notional = 0.0
    max_planned_stop_risk = 0.0
    max_observed_hold_bars = 0

    daily_gross_series: list[float] = []
    daily_net_after_fees_series: list[float] = []
    daily_net_stress_series: dict[str, list[float]] = {k: [] for k in stress_keys}

    for t_idx, session_str in enumerate(panel.dates):
        max_bar_count = int(panel.max_bars[t_idx])
        if session_str in excluded_sessions_set:
            skipped_sessions.append(
                {
                    "session": session_str,
                    "reason": "EXCLUDED_SESSION",
                    "max_bars": max_bar_count,
                    "full_bars": full_bars,
                }
            )
            continue
        if cfg.skip_early_closes and max_bar_count < full_bars:
            skipped_sessions.append(
                {
                    "session": session_str,
                    "reason": "SCHEDULED_EARLY_CLOSE_MAX_BARS",
                    "max_bars": max_bar_count,
                    "full_bars": full_bars,
                }
            )
            continue

        tradable_indices = tuple(
            n_idx
            for n_idx, sym in enumerate(panel.symbols)
            if sym in allowed_set and bool(panel.eligible_mask[t_idx, n_idx])
        )
        tradable_set = set(tradable_indices)
        reasons: Counter[str] = Counter()
        closed_trades: list[dict] = []
        last_trigger: dict[int, int] = {}
        last_exit: dict[int, int] = {}
        # Scope post-stop cooldown by (symbol_index, side), matching isSideInPostStopCooldown
        # in services/bayn/src/jev/session-stop-cooldown.ts.
        last_stop_exit: dict[tuple[int, int], int] = {}
        filled_count: dict[int, int] = {}
        pending_entry: tuple[SignalProposal, int, int, float] | None = None
        open_pos: _OpenPosition | None = None
        slot_state_unknown = False

        day_ohlcvw = panel.ohlcvw[t_idx]
        day_vol = panel.volume[t_idx]
        no_new_entry_from_bar = max_bar_count - cutoff_bars

        def record_closed(
            trade: dict,
            exit_bar_idx: int | None,
            sym_idx: int,
            *,
            _closed: list[dict] = closed_trades,
            _reasons: Counter[str] = reasons,
            _last_exit: dict[int, int] = last_exit,
            _last_stop_exit: dict[tuple[int, int], int] = last_stop_exit,
        ) -> None:
            _closed.append(trade)
            _reasons[trade["exit_reason"]] += 1
            if trade.get("realized_loss_exceeded_planned_stop") is True:
                _reasons["REALIZED_LOSS_EXCEEDED_PLANNED_STOP"] += 1
            if exit_bar_idx is not None:
                _last_exit[sym_idx] = exit_bar_idx
                if trade["exit_reason"] in _STOP_EXIT_REASONS:
                    side_key = 1 if trade["side"] == "LONG" else -1
                    _last_stop_exit[(sym_idx, side_key)] = exit_bar_idx

        for b_idx in range(max_bar_count):
            was_occupied = open_pos is not None or pending_entry is not None

            if pending_entry is not None and pending_entry[1] == b_idx:
                prop, _, dec_bar, dec_close = pending_entry
                pending_entry = None
                was_occupied = False
                sym_idx = prop.symbol_index
                open_p = float(day_ohlcvw[sym_idx, b_idx, 0])
                high_p = float(day_ohlcvw[sym_idx, b_idx, 1])
                low_p = float(day_ohlcvw[sym_idx, b_idx, 2])
                close_p = float(day_ohlcvw[sym_idx, b_idx, 3])
                vol = float(day_vol[sym_idx, b_idx])
                if not _is_valid_bar(open_p, high_p, low_p, close_p, vol):
                    reasons["MISSING_ENTRY_BAR"] += 1
                else:
                    resolved = _resolve_entry_fill(prop, dec_close, open_p, high_p, low_p, cfg)
                    if isinstance(resolved, str):
                        reasons[resolved] += 1
                    else:
                        fill_p, shares, eff_stop, planned_risk = resolved
                        was_occupied = True
                        filled_count[sym_idx] = filled_count.get(sym_idx, 0) + 1
                        if cfg.override_proposal_max_hold:
                            hold_bars = default_hold_bars
                        elif default_hold_bars is None:
                            hold_bars = prop.max_hold_bars
                        else:
                            hold_bars = (
                                default_hold_bars
                                if prop.max_hold_bars is None
                                else min(default_hold_bars, prop.max_hold_bars)
                            )
                        unclamped_deadline: int | None = None if hold_bars is None else b_idx + hold_bars
                        deadline_bar = (
                            max_bar_count - 1
                            if unclamped_deadline is None
                            else min(unclamped_deadline, max_bar_count - 1)
                        )
                        pos = _OpenPosition(
                            proposal=prop,
                            symbol=panel.symbols[sym_idx],
                            entry_bar=b_idx,
                            entry_price=fill_p,
                            shares=shares,
                            effective_stop_dist=eff_stop,
                            planned_stop_risk_usd=planned_risk,
                            deadline_bar=deadline_bar,
                            active_stop_price=prop.stop_price,
                            peak_favorable_price=fill_p,
                            decision_bar=dec_bar,
                            decision_close=dec_close,
                            unclamped_deadline_bar=unclamped_deadline,
                        )
                        # Conservative entry bar: stop can trigger; favorable target cannot.
                        entry_stop_hit = low_p <= prop.stop_price if prop.side == 1 else high_p >= prop.stop_price
                        entry_target_hit = high_p >= prop.target_price if prop.side == 1 else low_p <= prop.target_price
                        if entry_stop_hit:
                            if cfg.protective_stop_limit_collar_bps is not None:
                                sl_p = _compute_stop_limit_price(
                                    prop.stop_price,
                                    prop.side,
                                    cfg.protective_stop_limit_collar_bps,
                                    cfg.price_tick_size_usd,
                                )
                                if (prop.side == 1 and close_p < sl_p - _ROUND_EPS) or (
                                    prop.side == -1 and close_p > sl_p + _ROUND_EPS
                                ):
                                    reasons["STOP_LIMIT_INTRABAR_CLOSE_BELOW_COLLAR"] += 1
                            trade = _build_closed_trade(
                                session_str,
                                pos,
                                b_idx,
                                prop.stop_price,
                                "EXIT_ADVERSE_SAME_BAR_COLLISION" if entry_target_hit else "EXIT_STOP_LOSS",
                                entry_target_hit,
                                False,
                            )
                            record_closed(trade, b_idx, sym_idx)
                        else:
                            _tighten_stop_causally(pos, high_p, low_p, close_p, cfg, reasons)
                            open_pos = pos
            elif open_pos is not None:
                sym_idx = open_pos.proposal.symbol_index
                open_p = float(day_ohlcvw[sym_idx, b_idx, 0])
                high_p = float(day_ohlcvw[sym_idx, b_idx, 1])
                low_p = float(day_ohlcvw[sym_idx, b_idx, 2])
                close_p = float(day_ohlcvw[sym_idx, b_idx, 3])
                vol = float(day_vol[sym_idx, b_idx])
                if not _is_valid_bar(open_p, high_p, low_p, close_p, vol):
                    open_pos.missing_bars_during_hold += 1
                    if open_pos.first_missing_hold_bar is None:
                        open_pos.first_missing_hold_bar = b_idx
                    reasons["HOLD_MISSING_BAR_GAP"] += 1
                    slot_state_unknown = True
                elif slot_state_unknown:
                    # Valid prices resumed after an unobserved hold bar: stop/target/trailing
                    # execution during the gap and slot occupancy are unknown; never fabricate
                    # an exit fill or release the slot.
                    open_pos.resumed_after_missing_hold_bar = True
                else:
                    closed = _evaluate_exit_on_bar(
                        session_str,
                        open_pos,
                        b_idx,
                        max_bar_count,
                        open_p,
                        high_p,
                        low_p,
                        close_p=close_p,
                        cfg=cfg,
                        reasons=reasons,
                    )
                    if closed is not None:
                        record_closed(closed, b_idx, sym_idx)
                        open_pos = None
                    else:
                        _tighten_stop_causally(open_pos, high_p, low_p, close_p, cfg, reasons)

            if b_idx >= max_bar_count - 1:
                continue

            view = _make_session_view(panel, t_idx, b_idx, tradable_indices)
            proposals = list(signal_fn(view))
            for prop in proposals:
                _validate_proposal(prop, view, tradable_set)
            proposals.sort(key=lambda p: (-p.score, -p.tie_breaker, -p.dollar_volume, panel.symbols[p.symbol_index]))

            selected: SignalProposal | None = None
            target_entry_bar = b_idx + 1 + cfg.entry_delay_bars
            for prop in proposals:
                sym_idx = prop.symbol_index
                if slot_state_unknown:
                    reasons["UNKNOWN_SLOT_OCCUPANCY_AFTER_HOLD_GAP"] += 1
                    continue
                if target_entry_bar >= no_new_entry_from_bar or target_entry_bar >= max_bar_count:
                    reasons["LAST_HOUR_NO_NEW_ENTRY"] += 1
                    continue
                if sym_idx in last_trigger and b_idx - last_trigger[sym_idx] < trigger_cd_bars:
                    reasons["RECENT_TRIGGER_COOLDOWN"] += 1
                    continue
                if post_exit_cd_bars > 0 and sym_idx in last_exit and b_idx - last_exit[sym_idx] < post_exit_cd_bars:
                    reasons["POST_EXIT_SYMBOL_COOLDOWN"] += 1
                    continue
                if (
                    post_stop_cd_bars is not None
                    and post_stop_cd_bars > 0
                    and (sym_idx, prop.side) in last_stop_exit
                    and b_idx - last_stop_exit[(sym_idx, prop.side)] < post_stop_cd_bars
                ):
                    reasons["POST_STOP_SYMBOL_COOLDOWN"] += 1
                    continue
                if filled_count.get(sym_idx, 0) >= cfg.max_trades_per_symbol_per_session:
                    reasons["MAX_SYMBOL_TRADES_PER_SESSION"] += 1
                    continue
                if cfg.max_trades_per_session is not None and sum(filled_count.values()) >= cfg.max_trades_per_session:
                    reasons["MAX_SESSION_TRADES_REACHED"] += 1
                    continue
                last_trigger[sym_idx] = b_idx
                if was_occupied:
                    reasons["MAX_OPEN_POSITIONS_REACHED"] += 1
                    continue
                if selected is not None:
                    reasons["OUTRANKED_SIMULTANEOUS_CANDIDATE"] += 1
                    continue
                selected = prop

            if selected is not None:
                dec_close = float(day_ohlcvw[selected.symbol_index, b_idx, 3])
                pending_entry = (selected, target_entry_bar, b_idx, dec_close)

        if open_pos is not None:
            if open_pos.resumed_after_missing_hold_bar:
                if cfg.strict_unpriced_exit:
                    raise ValueError(
                        f"Incomplete session {session_str}: missing hold bar {open_pos.first_missing_hold_bar} "
                        f"for open {open_pos.symbol} position (exit and slot occupancy unobservable after gap)"
                    )
                unpriced_reason = "UNPRICED_MISSING_HOLD_BAR"
            elif _deadline_exceeds_truncated_panel(open_pos, max_bar_count, cfg) and not slot_state_unknown:
                if cfg.strict_unpriced_exit:
                    raise ValueError(
                        f"Truncated session {session_str}: {open_pos.symbol} hold exceeds "
                        f"panel max_bars={max_bar_count}"
                    )
                unpriced_reason = "UNPRICED_TRUNCATED_PANEL_COVERAGE"
            else:
                if cfg.strict_unpriced_exit:
                    raise ValueError(
                        f"Incomplete session {session_str}: no valid bar to flatten open {open_pos.symbol} position"
                    )
                unpriced_reason = "UNPRICED_MISSING_EXIT"
            unpriced = _build_closed_trade(
                session_str,
                open_pos,
                None,
                None,
                unpriced_reason,
                False,
                False,
            )
            record_closed(unpriced, None, open_pos.proposal.symbol_index)
            unpriced_exits_total += 1
            unpriced_entry_notional_total += float(unpriced["entry_notional_usd"])
            unpriced_planned_stop_risk_total += float(unpriced["planned_stop_risk_usd"])

        priced = [t for t in closed_trades if t["gross_usd"] is not None]
        unpriced_count = len(closed_trades) - len(priced)
        if not closed_trades:
            zero_trade_sessions += 1

        session_gross_priced = sum(float(t["gross_usd"]) for t in priced)
        session_turnover_priced = sum(float(t["turnover_usd"]) for t in priced)
        explicit_fees = _session_explicit_fees(priced, cfg)
        session_fees_total = explicit_fees["total_usd"]
        session_net_after_fees = session_gross_priced - session_fees_total
        session_net_stress = {
            k: round(session_net_after_fees - session_turnover_priced * (bp / 10_000.0), 6)
            for k, bp in zip(stress_keys, cfg.stress_bps_per_side, strict=True)
        }

        for t in closed_trades:
            entry_notional = float(t["entry_notional_usd"])
            stop_risk = float(t["planned_stop_risk_usd"])
            if entry_notional > max_entry_notional:
                max_entry_notional = entry_notional
            if stop_risk > max_planned_stop_risk:
                max_planned_stop_risk = stop_risk
            if t["hold_bars"] is not None and int(t["hold_bars"]) > max_observed_hold_bars:
                max_observed_hold_bars = int(t["hold_bars"])

        priced_gross_total += session_gross_priced
        priced_turnover_total += session_turnover_priced
        priced_fees_total += session_fees_total
        if unpriced_count == 0:
            daily_gross_series.append(session_gross_priced)
            daily_net_after_fees_series.append(session_net_after_fees)
            for k in stress_keys:
                daily_net_stress_series[k].append(session_net_stress[k])

        total_reasons.update(reasons)
        all_trades.extend(closed_trades)

        complete_session = unpriced_count == 0
        sessions_out.append(
            {
                "session": session_str,
                "max_bars": max_bar_count,
                "complete_net_available": complete_session,
                "priced_trades_count": len(priced),
                "unpriced_exits_count": unpriced_count,
                "wins": sum(1 for t in priced if float(t["gross_usd"]) > 0.0),
                "losses": sum(1 for t in priced if float(t["gross_usd"]) < 0.0),
                "gross_usd": round(session_gross_priced, 6) if complete_session else None,
                "turnover_usd": round(session_turnover_priced, 6) if complete_session else None,
                "explicit_fees_usd": explicit_fees["total_usd"] if complete_session else None,
                "explicit_fees": explicit_fees if complete_session else None,
                "net_after_fees_usd": round(session_net_after_fees, 6) if complete_session else None,
                "net_by_stress_bps": session_net_stress if complete_session else None,
                "priced_only_gross_usd": round(session_gross_priced, 6),
                "priced_only_turnover_usd": round(session_turnover_priced, 6),
                "intraday_gross_drawdown_usd": (
                    round(_max_drawdown([float(t["gross_usd"]) for t in priced]), 6) if complete_session else None
                ),
                "reason_counts": dict(sorted(reasons.items())),
                **({"trades": closed_trades} if include_trades else {}),
            }
        )

    complete_net_available = unpriced_exits_total == 0
    evaluated_count = len(sessions_out)
    net_after_fees_total = priced_gross_total - priced_fees_total
    net_by_stress = {
        k: round(net_after_fees_total - priced_turnover_total * (bp / 10_000.0), 6)
        for k, bp in zip(stress_keys, cfg.stress_bps_per_side, strict=True)
    }

    return {
        "research_only": True,
        "development_proxy": True,
        "execution_authority": "none",
        "strategy_name": strategy_name,
        "rules_hash": rules_hash,
        "dataset_sha256": panel.sha256,
        "bar_minutes": panel.bar_minutes,
        "meta_issuer_cutover": META_ISSUER_CUTOVER,
        "config": asdict(cfg),
        "skipped_sessions": skipped_sessions,
        "sessions": sessions_out,
        "totals": {
            "evaluated_sessions": evaluated_count,
            "zero_trade_sessions": zero_trade_sessions,
            "skipped_early_close_sessions": len(skipped_sessions),
            "complete_net_available": complete_net_available,
            "priced_trades_count": sum(1 for t in all_trades if t["gross_usd"] is not None),
            "unpriced_exits_count": unpriced_exits_total,
            "unpriced_entry_notional_usd": round(unpriced_entry_notional_total, 6),
            "unpriced_planned_stop_risk_usd": round(unpriced_planned_stop_risk_total, 6),
            "gross_usd": round(priced_gross_total, 6) if complete_net_available else None,
            "turnover_usd": round(priced_turnover_total, 6) if complete_net_available else None,
            "gross_bps_per_rt": (
                _gross_bps_per_rt(priced_gross_total, priced_turnover_total) if complete_net_available else None
            ),
            "explicit_fees_usd": round(priced_fees_total, 6) if complete_net_available else None,
            "net_after_fees_usd": round(net_after_fees_total, 6) if complete_net_available else None,
            "net_by_stress_bps": net_by_stress if complete_net_available else None,
            "mean_daily_net_by_stress_bps": (
                {k: round(net_by_stress[k] / evaluated_count, 6) for k in stress_keys}
                if complete_net_available and evaluated_count > 0
                else None
            ),
            "annualized_sharpe_by_stress_bps": (
                {k: _annualized_sharpe(daily_net_stress_series[k]) for k in stress_keys}
                if complete_net_available
                else None
            ),
            "max_drawdown_by_stress_bps": (
                {k: round(_max_drawdown(daily_net_stress_series[k]), 6) for k in stress_keys}
                if complete_net_available
                else None
            ),
            "active_sessions": evaluated_count - zero_trade_sessions,
            "sessions_ge_500_by_stress_bps": (
                {k: sum(1 for v in daily_net_stress_series[k] if v >= 500.0) for k in stress_keys}
                if complete_net_available
                else None
            ),
            "sessions_ge_1000_by_stress_bps": (
                {k: sum(1 for v in daily_net_stress_series[k] if v > 1000.0) for k in stress_keys}
                if complete_net_available
                else None
            ),
            "best_session_net_by_stress_bps": (
                {k: round(max(daily_net_stress_series[k]), 6) for k in stress_keys}
                if complete_net_available and evaluated_count > 0
                else None
            ),
            "worst_session_net_by_stress_bps": (
                {k: round(min(daily_net_stress_series[k]), 6) for k in stress_keys}
                if complete_net_available and evaluated_count > 0
                else None
            ),
            "top_5_session_gross_usd": (
                round(sum(sorted(daily_gross_series, reverse=True)[:5]), 6) if complete_net_available else None
            ),
            "priced_only_gross_usd": round(priced_gross_total, 6),
            "priced_only_turnover_usd": round(priced_turnover_total, 6),
            "max_entry_notional_usd": round(max_entry_notional, 6),
            "max_planned_stop_risk_usd": round(max_planned_stop_risk, 6),
            "max_observed_hold_bars": max_observed_hold_bars,
            "long_summary": _side_summary([t for t in all_trades if t["side"] == "LONG"]),
            "short_summary": _side_summary([t for t in all_trades if t["side"] == "SHORT"]),
            **_build_attributions(all_trades, sessions_out, bar_min, stress_keys),
            "reason_counts": dict(sorted(total_reasons.items())),
        },
    }


def _mutate_panel_after(panel: CompactPanel, day_index: int, bar_index: int) -> CompactPanel:
    ohlcvw = panel.ohlcvw.copy()
    volume = panel.volume.copy()
    open_px = panel.open_px.copy()
    if bar_index + 1 < ohlcvw.shape[2]:
        ohlcvw[day_index, :, bar_index + 1 :, :] = ohlcvw[day_index, :, bar_index + 1 :, :] * np.float32(1.5)
        volume[day_index, :, bar_index + 1 :] = volume[day_index, :, bar_index + 1 :] * np.float32(100.0)
    if day_index + 1 < ohlcvw.shape[0]:
        ohlcvw[day_index + 1 :, :, :, :] = ohlcvw[day_index + 1 :, :, :, :] * np.float32(0.5)
        volume[day_index + 1 :, :, :] = volume[day_index + 1 :, :, :] * np.float32(50.0)
        open_px[day_index + 1 :, :] = open_px[day_index + 1 :, :] * np.float32(0.5)
    return replace(
        panel,
        open_px=_freeze(open_px),
        ohlcvw=_freeze(ohlcvw),
        volume=_freeze(volume),
    )


def verify_one_slot_causality(
    panel: CompactPanel,
    signal_fn: SignalGenerator | None = None,
    config: OneSlotReplayConfig | None = None,
    cuts: Sequence[tuple[int, int]] | None = None,
    *,
    signal_factory: Callable[[CompactPanel], SignalGenerator] | None = None,
) -> dict:
    """Perturb bars strictly after each ``(day_index, bar_index)`` cut and verify bit-identical outputs.

    Pass either a stateless ``signal_fn`` or a panel-bound ``signal_factory`` (which is rebuilt on
    every mutated panel to catch any cross-day baseline leakage).
    """
    if (signal_fn is None) == (signal_factory is None):
        raise ValueError("pass exactly one of signal_fn or signal_factory")
    cfg = config if config is not None else OneSlotReplayConfig()
    allowed_set = set(cfg.allowed_symbols)
    if cuts is None:
        selected_cuts: list[tuple[int, int]] = []
        full_days = [i for i in range(len(panel.dates)) if int(panel.max_bars[i]) >= panel.full_bars]
        if not full_days:
            full_days = list(range(len(panel.dates)))
        sample_days = sorted({full_days[0], full_days[len(full_days) // 2], full_days[-1]})
        for d in sample_days:
            mb = int(panel.max_bars[d])
            for b in sorted({max(0, mb // 4), max(0, mb // 2), max(0, mb - 2)}):
                if b < mb - 1:
                    selected_cuts.append((d, b))
    else:
        selected_cuts = list(cuts)

    base_fn = signal_fn if signal_fn is not None else signal_factory(panel)  # type: ignore[misc]
    for d, b in selected_cuts:
        mb = int(panel.max_bars[d])
        if not (0 <= d < len(panel.dates)) or not (0 <= b < mb - 1):
            raise ValueError(f"invalid causality cut ({d}, {b})")
        tradable = tuple(
            n_idx
            for n_idx, sym in enumerate(panel.symbols)
            if sym in allowed_set and bool(panel.eligible_mask[d, n_idx])
        )
        base_props = list(base_fn(_make_session_view(panel, d, b, tradable)))
        mutated = _mutate_panel_after(panel, d, b)
        mut_fn = signal_fn if signal_fn is not None else signal_factory(mutated)  # type: ignore[misc]
        mut_props = list(mut_fn(_make_session_view(mutated, d, b, tradable)))
        if base_props != mut_props:
            raise ValueError(f"causality violation at cut ({d}, {b}): future perturbation changed proposals")

    # Also verify full replay of sessions strictly prior to a mid-panel mutation is unchanged.
    if len(panel.dates) >= 2:
        split_day = len(panel.dates) // 2 - 1
        base_replay = run_one_slot_replay(
            panel,
            base_fn,
            cfg,
            strategy_name="causality_check",
            rules_hash="causality_check",
        )
        mutated_future = _mutate_panel_after(panel, split_day, int(panel.max_bars[split_day]) - 1)
        mut_fn = signal_fn if signal_fn is not None else signal_factory(mutated_future)  # type: ignore[misc]
        mut_replay = run_one_slot_replay(
            mutated_future,
            mut_fn,
            cfg,
            strategy_name="causality_check",
            rules_hash="causality_check",
        )
        split_date = panel.dates[split_day]
        base_prefix = [s for s in base_replay["sessions"] if s["session"] <= split_date]
        mut_prefix = [s for s in mut_replay["sessions"] if s["session"] <= split_date]
        if base_prefix != mut_prefix:
            raise ValueError(f"causality violation: future session mutation changed sessions <= {split_date}")

    return {"passed": True, "cuts_checked": len(selected_cuts), "cuts": [list(c) for c in selected_cuts]}
