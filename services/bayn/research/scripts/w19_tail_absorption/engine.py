"""Pre-registered W19-4 price-absorption signal engine and causal intraday replay.

Pure NumPy implementation adhering strictly to the frozen W19-4 pre-registration:
- No hard-coded data paths, no external I/O beyond verified local paths supplied by caller.
- Zero lookahead: all 20-day levels, same-clock baselines, split/spinoff guards,
  signals, tie-break scores, and controls use only information available at or before
  decision bar close b (and bar 0 open for day-t overnight split guard).
- Locked execution constraints: max 10 simultaneous symbols, max 2 per sector,
  10% weight per trade (<= 15% per name), <= 100% gross, zero overnight, no leverage.
"""

from __future__ import annotations

import hashlib
import io
import json
import zipfile
from dataclasses import dataclass
from pathlib import Path
from typing import Any

import numpy as np

LOOKBACK_SESSIONS = 20
MIN_VALID_BAR_FRAC = 0.90
DEFAULT_GUARD_LOW = 0.82
DEFAULT_GUARD_HIGH = 1.22
CROSS_BUFFER = 0.0005
LATEST_DECISION_OFFSET = 7  # b <= max_bars[t] - 7 (15:25-15:30 full, 12:25-12:30 half)
DEFAULT_UNFILLED_EXIT_PENALTY_BP = 50.0
W10_BPS_GRID = (0.5, 1.0, 2.0, 3.0, 5.0)


@dataclass(frozen=True)
class ArmConfig:
    name: str
    eligible_for_selection: bool
    min_mean_rdv_window: float
    min_confirm_bar_rdv: float
    max_confirm_imp_vs_baseline: float
    max_confirm_imp_vs_cross: float
    hold_bars: int
    shifted_levels: bool = False


@dataclass(frozen=True)
class PortfolioConstraints:
    max_simultaneous_symbols: int = 10
    max_per_sector_simultaneous: int = 2
    position_weight_nav: float = 0.10
    max_single_name_weight: float = 0.15
    max_gross_exposure: float = 1.0
    max_leverage: float = 1.0
    overnight_allowed: bool = False


@dataclass(frozen=True)
class W14Panel:
    dates: tuple[str, ...]
    symbols: tuple[str, ...]  # 36 traded single-name equities in dataset order
    sectors: tuple[str, ...]  # Sector name per traded symbol
    sector_ids: np.ndarray  # (N,) int32
    sector_names: tuple[str, ...]
    max_bars: np.ndarray  # (T,) int32
    ohlcvw: np.ndarray  # (T, N, B, 5) float64: open, high, low, close, vwap
    volume: np.ndarray  # (T, N, B) float64
    valid: np.ndarray  # (T, N, B) bool
    all_symbols: tuple[str, ...]  # All 42 symbols in NPZ (for ETF parity checks)
    all_ohlcvw: np.ndarray  # (T, 42, B, 5) float64
    all_volume: np.ndarray  # (T, 42, B) float64
    sha256: str


@dataclass(frozen=True)
class W16EtfPanel:
    dates: tuple[str, ...]
    symbols: tuple[str, ...]
    max_bars: np.ndarray  # (T,) int32
    open: np.ndarray  # (T, B, M) float64
    high: np.ndarray  # (T, B, M) float64
    low: np.ndarray  # (T, B, M) float64
    close: np.ndarray  # (T, B, M) float64
    vwap: np.ndarray  # (T, B, M) float64
    volume: np.ndarray  # (T, B, M) float64
    sha256: str


@dataclass(frozen=True)
class W10Baseline:
    dates: tuple[str, ...]
    bps_grid: tuple[float, ...]
    net_returns: np.ndarray  # (T, 5) float64
    implied_gross: np.ndarray  # (T,) float64
    implied_turnover: np.ndarray  # (T,) float64
    max_linearity_error: float
    zip_sha256: str
    member_sha256: str


@dataclass(frozen=True)
class CausalFeatures:
    eligible: np.ndarray  # (T, N) bool
    h20: np.ndarray  # (T, N) float64
    l20: np.ndarray  # (T, N) float64
    adv20: np.ndarray  # (T, N) float64
    sigma_bar_20: np.ndarray  # (T, N) float64
    dv20_bar: np.ndarray  # (T, N, B) float64
    imp20_bar: np.ndarray  # (T, N, B) float64
    bar_dv: np.ndarray  # (T, N, B) float64
    bar_range_imp: np.ndarray  # (T, N, B) float64
    guard_rejections: int
    coverage_rejections: int
    bar0_missing_rejections: int


@dataclass(frozen=True)
class SignalIntent:
    day: int
    decision_bar: int
    symbol_idx: int
    sector_idx: int
    side: int  # +1 long (lower recross), -1 short (upper recross)
    score: float
    hold_bars: int
    cross_bar: int
    direction: int  # +1 upper crossing, -1 lower crossing
    mean_rdv: float
    confirm_rdv: float
    imp_vs_baseline: float
    imp_vs_cross: float
    decision_close: float


@dataclass(frozen=True)
class TradeRecord:
    day: int
    decision_bar: int
    entry_bar: int
    scheduled_exit_bar: int
    actual_exit_bar: int
    exit_day: int
    symbol_idx: int
    sector_idx: int
    side: int
    weight: float
    entry_price: float
    exit_price_mark: float
    exit_price_eff: float
    gross_pnl: float
    turnover: float
    rolled_exit: bool
    unfilled_exit_outage: bool
    half_day: bool
    decision_close: float
    score: float


@dataclass(frozen=True)
class ReplayResult:
    arm_name: str
    entry_lag: int
    dates: tuple[str, ...]
    gross: np.ndarray  # (T,) float64
    turnover: np.ndarray  # (T,) float64
    trades: tuple[TradeRecord, ...]
    accepted_slots: tuple[tuple[int, int, int], ...]  # (day, decision_bar, sector_idx)
    cum_entries_by_bar: np.ndarray  # (T, B) int32 cumulative entries accepted up through (t, decision_bar)
    max_simultaneous_symbols: int
    max_per_sector_simultaneous: int
    max_single_name_weight: float
    max_gross_exposure: float
    overnight_open_positions: int
    total_candidates: int
    rejected_capacity: int
    rejected_quota: int
    rejected_already_open: int
    unfilled_entries: int
    rolled_exits: int
    unfilled_exit_outages: int


def sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as fh:
        for chunk in iter(lambda: fh.read(1024 * 1024), b""):
            h.update(chunk)
    return h.hexdigest()


def load_and_verify_prereg(prereg_path: Path, expected_sha256: str | None = None) -> tuple[dict[str, Any], str]:
    raw = prereg_path.read_bytes()
    digest = hashlib.sha256(raw).hexdigest()
    if expected_sha256 is not None and digest != expected_sha256:
        raise ValueError(f"prereg.json SHA-256 mismatch: got {digest}, expected {expected_sha256}")
    return json.loads(raw), digest


def verify_authorized_inputs(data_dir: Path, prereg: dict[str, Any]) -> dict[str, dict[str, str]]:
    """Verify exact SHA-256 digests of all authorized inputs listed in prereg.json."""
    verified: dict[str, dict[str, str]] = {}
    for key, meta in prereg["authorized_inputs"].items():
        fname = f"{key}.zip" if key == "w16-1r-dev-evidence" else f"{key}.npz"
        fpath = data_dir / fname
        if not fpath.is_file():
            raise FileNotFoundError(f"Authorized input missing: {fpath}")
        digest = sha256_file(fpath)
        expected = meta["sha256"]
        if digest != expected:
            raise ValueError(f"SHA-256 mismatch for {fname}: got {digest}, expected {expected}")
        verified[key] = {"filename": fname, "path": str(fpath), "sha256": digest}
    return verified


def build_arm_configs(prereg: dict[str, Any]) -> tuple[ArmConfig, ...]:
    arms = []
    for raw in prereg["signal_definition"]["eligible_signal_arms"]:
        arms.append(
            ArmConfig(
                name=str(raw["name"]),
                eligible_for_selection=bool(raw["eligible_for_selection"]),
                min_mean_rdv_window=float(raw["min_mean_rdv_window"]),
                min_confirm_bar_rdv=float(raw["min_confirm_bar_rdv"]),
                max_confirm_imp_vs_baseline=float(raw["max_confirm_imp_vs_baseline"]),
                max_confirm_imp_vs_cross=float(raw["max_confirm_imp_vs_cross"]),
                hold_bars=int(raw["hold_bars"]),
                shifted_levels=False,
            )
        )
    if len(arms) > 2:
        raise ValueError(f"Prereg allows at most 2 signal arms, got {len(arms)}")
    return tuple(arms)


def build_constraints(prereg: dict[str, Any]) -> PortfolioConstraints:
    lc = prereg["execution_cost_lag_capacity_model"]["locked_constraints"]
    return PortfolioConstraints(
        max_simultaneous_symbols=int(lc["max_simultaneous_symbols"]),
        max_per_sector_simultaneous=int(lc["max_per_sector_simultaneous"]),
        position_weight_nav=float(lc["position_weight_nav"]),
        max_single_name_weight=float(lc["max_single_name_weight"]),
        max_gross_exposure=float(lc["max_gross_exposure"]),
        max_leverage=float(lc["max_leverage"]),
        overnight_allowed=bool(lc["overnight_allowed"]),
    )


def _valid_bar_mask(ohlcvw: np.ndarray, volume: np.ndarray, max_bars: np.ndarray) -> np.ndarray:
    b_len = ohlcvw.shape[2]
    in_session = np.arange(b_len)[None, None, :] < max_bars[:, None, None]
    finite_pos_px = np.isfinite(ohlcvw).all(axis=-1) & (ohlcvw > 0.0).all(axis=-1)
    finite_pos_vol = np.isfinite(volume) & (volume > 0.0)
    return in_session & finite_pos_px & finite_pos_vol


def load_w14_panel(
    path: Path,
    prereg: dict[str, Any],
    *,
    expected_sha256: str | None = None,
    exclude_symbols: set[str] | None = None,
) -> W14Panel:
    digest = sha256_file(path)
    if expected_sha256 is not None and digest != expected_sha256:
        raise ValueError(f"W14 panel SHA-256 mismatch: got {digest}, expected {expected_sha256}")

    sector_map: dict[str, str] = {}
    sector_names_list: list[str] = []
    for sec_name, sec_info in prereg["universe_w14_fixed_ex_ante_sectors"]["sectors"].items():
        sector_names_list.append(sec_name)
        for sym in sec_info["symbols"]:
            if sym in sector_map:
                raise ValueError(f"Duplicate symbol {sym} in sector mapping")
            sector_map[sym] = sec_name
    sector_names = tuple(sector_names_list)
    sector_to_id = {name: idx for idx, name in enumerate(sector_names)}

    with np.load(path, allow_pickle=False) as pack:
        dates = tuple(str(d) for d in pack["dates"].tolist())
        all_symbols = tuple(str(s) for s in pack["symbols"].tolist())
        max_bars = np.asarray(pack["max_bars"], dtype=np.int32)
        all_ohlcvw = np.asarray(pack["ohlcvw"], dtype=np.float64)
        all_volume = np.asarray(pack["volume"], dtype=np.float64)

    cal = prereg["calendar_and_sample"]
    if (
        len(dates) != int(cal["sessions_total"])
        or dates[0] != str(cal["start_date"])
        or dates[-1] != str(cal["end_date"])
        or sorted(set(dates)) != list(dates)
    ):
        raise ValueError("W14 calendar does not match prereg 1510 XNYS dates")

    excluded = set(exclude_symbols or ())
    traded_indices = [i for i, sym in enumerate(all_symbols) if sym in sector_map and sym not in excluded]
    expected_count = int(prereg["universe_w14_fixed_ex_ante_sectors"]["total_traded_symbols"]) - len(
        excluded & set(sector_map)
    )
    if len(traded_indices) != expected_count:
        raise ValueError(f"Expected {expected_count} traded symbols, found {len(traded_indices)}")

    symbols = tuple(all_symbols[i] for i in traded_indices)
    sectors = tuple(sector_map[s] for s in symbols)
    sector_ids = np.array([sector_to_id[sector_map[s]] for s in symbols], dtype=np.int32)
    ohlcvw = np.ascontiguousarray(all_ohlcvw[:, traded_indices, :, :], dtype=np.float64)
    volume = np.ascontiguousarray(all_volume[:, traded_indices, :], dtype=np.float64)
    valid = _valid_bar_mask(ohlcvw, volume, max_bars)

    return W14Panel(
        dates=dates,
        symbols=symbols,
        sectors=sectors,
        sector_ids=sector_ids,
        sector_names=sector_names,
        max_bars=max_bars,
        ohlcvw=ohlcvw,
        volume=volume,
        valid=valid,
        all_symbols=all_symbols,
        all_ohlcvw=all_ohlcvw,
        all_volume=all_volume,
        sha256=digest,
    )


def load_w16_etf_panel(path: Path, expected_sha256: str | None = None) -> W16EtfPanel:
    digest = sha256_file(path)
    if expected_sha256 is not None and digest != expected_sha256:
        raise ValueError(f"W16 ETF panel SHA-256 mismatch: got {digest}, expected {expected_sha256}")
    with np.load(path, allow_pickle=False) as pack:
        dates = tuple(str(d) for d in pack["dates"].tolist())
        symbols = tuple(str(s) for s in pack["symbols"].tolist())
        max_bars = np.asarray(pack["max_bars"], dtype=np.int32)
        return W16EtfPanel(
            dates=dates,
            symbols=symbols,
            max_bars=max_bars,
            open=np.asarray(pack["open"], dtype=np.float64),
            high=np.asarray(pack["high"], dtype=np.float64),
            low=np.asarray(pack["low"], dtype=np.float64),
            close=np.asarray(pack["close"], dtype=np.float64),
            vwap=np.asarray(pack["vwap"], dtype=np.float64),
            volume=np.asarray(pack["volume"], dtype=np.float64),
            sha256=digest,
        )


def load_w10_baseline(
    zip_path: Path,
    expected_dates: tuple[str, ...],
    *,
    expected_sha256: str | None = None,
) -> W10Baseline:
    """Read ONLY tables/identical_sessions.npz dates and W10_01_native columns [0.5, 1, 2, 3, 5] bps RT."""
    digest = sha256_file(zip_path)
    if expected_sha256 is not None and digest != expected_sha256:
        raise ValueError(f"w16-1r-dev-evidence.zip SHA-256 mismatch: got {digest}, expected {expected_sha256}")
    with zipfile.ZipFile(zip_path, "r") as zf:
        raw = zf.read("tables/identical_sessions.npz")
    member_sha = hashlib.sha256(raw).hexdigest()
    with np.load(io.BytesIO(raw), allow_pickle=False) as pack:
        dates = tuple(str(d) for d in pack["dates"].tolist())
        w10 = np.asarray(pack["W10_01_native"], dtype=np.float64)

    if dates != expected_dates:
        raise ValueError("W10_01_native dates do not match W14 1510 identical XNYS dates")
    if w10.shape != (len(expected_dates), len(W10_BPS_GRID)) or not np.isfinite(w10).all():
        raise ValueError(f"Unexpected W10_01_native shape or nonfinite values: {w10.shape}")
    if not (np.diff(w10, axis=1) <= 1e-15).all():
        raise ValueError("W10_01_native is not monotonically non-increasing across [0.5, 1, 2, 3, 5] bps RT")

    bps = np.asarray(W10_BPS_GRID, dtype=np.float64)
    implied_turnover = (w10[:, 0] - w10[:, -1]) / ((bps[-1] - bps[0]) / 20_000.0)
    implied_gross = w10[:, 0] + implied_turnover * (bps[0] / 20_000.0)
    recon = implied_gross[:, None] - implied_turnover[:, None] * (bps[None, :] / 20_000.0)
    max_lin_err = float(np.abs(w10 - recon).max())
    if max_lin_err > 1e-12:
        raise ValueError(f"W10_01_native linearity check failed: max err {max_lin_err}")

    return W10Baseline(
        dates=dates,
        bps_grid=W10_BPS_GRID,
        net_returns=w10,
        implied_gross=implied_gross,
        implied_turnover=implied_turnover,
        max_linearity_error=max_lin_err,
        zip_sha256=digest,
        member_sha256=member_sha,
    )


def verify_w14_w16_etf_parity(
    w14: W14Panel, w16: W16EtfPanel, symbols: tuple[str, ...] = ("XLF", "XLE", "TLT")
) -> dict:
    if w14.dates != w16.dates:
        raise ValueError("W14 and W16 ETF dates mismatch")
    if not np.array_equal(w14.max_bars, w16.max_bars):
        raise ValueError("W14 and W16 ETF max_bars mismatch")
    report: dict[str, Any] = {"dates_identical": True, "max_bars_identical": True, "symbols": {}}
    fields = (
        ("open", 0, w16.open),
        ("high", 1, w16.high),
        ("low", 2, w16.low),
        ("close", 3, w16.close),
        ("vwap", 4, w16.vwap),
    )
    for sym in symbols:
        i14 = w14.all_symbols.index(sym)
        i16 = w16.symbols.index(sym)
        sym_rep: dict[str, Any] = {}
        for fname, ch, arr16 in fields:
            a14 = w14.all_ohlcvw[:, i14, :, ch]
            a16 = arr16[:, :, i16]
            both = np.isfinite(a14) & np.isfinite(a16)
            diff = float(np.abs(a14[both] - a16[both]).max()) if both.any() else 0.0
            fdiff = int((np.isfinite(a14) != np.isfinite(a16)).sum())
            sym_rep[fname] = {"max_abs_diff": diff, "finiteness_diff": fdiff}
        v14 = w14.all_volume[:, i14, :]
        v16 = w16.volume[:, :, i16]
        both = np.isfinite(v14) & np.isfinite(v16)
        sym_rep["volume"] = {
            "max_abs_diff": float(np.abs(v14[both] - v16[both]).max()) if both.any() else 0.0,
            "finiteness_diff": int((np.isfinite(v14) != np.isfinite(v16)).sum()),
        }
        report["symbols"][sym] = sym_rep
    return report


def compute_causal_rolling_features(
    panel: W14Panel,
    *,
    lookback: int = LOOKBACK_SESSIONS,
    min_valid_bar_frac: float = MIN_VALID_BAR_FRAC,
    guard_bounds: tuple[float, float] | None = (DEFAULT_GUARD_LOW, DEFAULT_GUARD_HIGH),
) -> CausalFeatures:
    """Compute strictly causal 20-day rolling features and split/spinoff eligibility.

    For day t:
    - Uses ONLY prior sessions [t-lookback, t-1] for H20, L20, ADV20, sigma_bar_20,
      DV20_bar, Imp20_bar, and 90% bar coverage.
    - Uses ONLY bar 0 open on day t (O_{t,j,0} / C_{t-1,j,last}) for the day-t overnight
      scale ratio guard, never looking past bar 0 on day t.
    """
    t_len, n_sym, b_len, _ = panel.ohlcvw.shape
    valid = panel.valid
    op = panel.ohlcvw[..., 0]
    hi = panel.ohlcvw[..., 1]
    lo = panel.ohlcvw[..., 2]
    cl = panel.ohlcvw[..., 3]
    vw = panel.ohlcvw[..., 4]
    vol = panel.volume

    bar_dv = np.where(valid, vw * vol, np.nan)
    bar_range_imp = np.where(valid, ((hi - lo) / op) / (vw * vol), np.nan)

    # Per-session aggregates (strictly using session d's own bars)
    valid_counts = valid.sum(axis=2)
    session_cov_ok = valid_counts >= (min_valid_bar_frac * panel.max_bars[:, None] - 1e-12)

    day_high = np.full((t_len, n_sym), np.nan, dtype=np.float64)
    day_low = np.full((t_len, n_sym), np.nan, dtype=np.float64)
    day_dv = np.full((t_len, n_sym), np.nan, dtype=np.float64)
    first_valid_open = np.full((t_len, n_sym), np.nan, dtype=np.float64)
    last_valid_close = np.full((t_len, n_sym), np.nan, dtype=np.float64)
    bar0_open = np.where(valid[:, :, 0], op[:, :, 0], np.nan)

    # Within-session 5m close-to-close returns for causal 20-day 5m bar volatility sigma_bar_20
    pair_valid = valid[:, :, 1:] & valid[:, :, :-1]
    bar_ret = np.where(pair_valid, cl[:, :, 1:] / cl[:, :, :-1] - 1.0, np.nan)
    day_ret_n = pair_valid.sum(axis=2).astype(np.float64)
    day_ret_sum = np.nansum(bar_ret, axis=2)
    day_ret_sumsq = np.nansum(bar_ret * bar_ret, axis=2)

    for t in range(t_len):
        mb = int(panel.max_bars[t])
        vt = valid[t, :, :mb]
        has_any = vt.any(axis=1)
        if not has_any.any():
            continue
        hi_t = np.where(vt, hi[t, :, :mb], -np.inf)
        lo_t = np.where(vt, lo[t, :, :mb], np.inf)
        dv_t = np.where(vt, bar_dv[t, :, :mb], 0.0)
        day_high[t, has_any] = hi_t[has_any].max(axis=1)
        day_low[t, has_any] = lo_t[has_any].min(axis=1)
        day_dv[t, has_any] = dv_t[has_any].sum(axis=1)

        first_idx = np.argmax(vt, axis=1)
        last_idx = mb - 1 - np.argmax(vt[:, ::-1], axis=1)
        rows = np.where(has_any)[0]
        first_valid_open[t, rows] = op[t, rows, first_idx[rows]]
        last_valid_close[t, rows] = cl[t, rows, last_idx[rows]]

    # Prior completed overnight ratios R_{d,j} = O_{d,j,first} / C_{d-1,j,last} for d >= 1
    prior_overnight_ratio = np.full((t_len, n_sym), np.nan, dtype=np.float64)
    prior_overnight_ratio[1:] = first_valid_open[1:] / last_valid_close[:-1]
    # Causal day-t overnight ratio using STRICTLY bar 0 open on day t
    day_t_overnight_ratio = np.full((t_len, n_sym), np.nan, dtype=np.float64)
    day_t_overnight_ratio[1:] = bar0_open[1:] / last_valid_close[:-1]

    eligible = np.zeros((t_len, n_sym), dtype=bool)
    h20 = np.full((t_len, n_sym), np.nan, dtype=np.float64)
    l20 = np.full((t_len, n_sym), np.nan, dtype=np.float64)
    adv20 = np.full((t_len, n_sym), np.nan, dtype=np.float64)
    sigma_bar_20 = np.full((t_len, n_sym), np.nan, dtype=np.float64)
    dv20_bar = np.full((t_len, n_sym, b_len), np.nan, dtype=np.float64)
    imp20_bar = np.full((t_len, n_sym, b_len), np.nan, dtype=np.float64)

    guard_rejections = 0
    coverage_rejections = 0
    bar0_missing_rejections = 0

    for t in range(lookback, t_len):
        w_start = t - lookback
        cov_ok = session_cov_ok[w_start:t].all(axis=0)
        coverage_rejections += int((~cov_ok).sum())

        b0_ok = valid[t, :, 0]
        bar0_missing_rejections += int((cov_ok & (~b0_ok)).sum())

        if guard_bounds is not None:
            g_lo, g_hi = guard_bounds
            # d in [t-19, t-1] use prior_overnight_ratio; d == t uses strictly causal bar0_open / prev_last_close
            r_prev = prior_overnight_ratio[w_start + 1 : t]
            prev_ok = np.isfinite(r_prev).all(axis=0) & ((r_prev >= g_lo) & (r_prev <= g_hi)).all(axis=0)
            r_today = day_t_overnight_ratio[t]
            today_ok = np.isfinite(r_today) & (r_today >= g_lo) & (r_today <= g_hi)
            guard_ok = prev_ok & today_ok
        else:
            guard_ok = np.ones(n_sym, dtype=bool)

        guard_rejections += int((cov_ok & b0_ok & (~guard_ok)).sum())
        elig_t = cov_ok & b0_ok & guard_ok
        eligible[t] = elig_t

        # Compute 20-day levels and baselines from [t-20, t-1] for all stocks with valid history
        h20[t] = np.nanmax(day_high[w_start:t], axis=0)
        l20[t] = np.nanmin(day_low[w_start:t], axis=0)
        adv20[t] = np.nanmean(day_dv[w_start:t], axis=0)

        n_ret = day_ret_n[w_start:t].sum(axis=0)
        s_ret = day_ret_sum[w_start:t].sum(axis=0)
        ss_ret = day_ret_sumsq[w_start:t].sum(axis=0)
        with np.errstate(invalid="ignore", divide="ignore"):
            var = np.where(n_ret > 1.0, np.maximum(ss_ret - (s_ret * s_ret) / n_ret, 0.0) / (n_ret - 1.0), np.nan)
        sigma_bar_20[t] = np.sqrt(var)

        # Same-clock medians across [t-20, t-1] for bars [0 .. max_bars[t]-1]
        mb = int(panel.max_bars[t])
        dv_win = bar_dv[w_start:t, :, :mb]
        imp_win = bar_range_imp[w_start:t, :, :mb]
        has_dv = np.isfinite(dv_win).any(axis=0)
        has_imp = np.isfinite(imp_win).any(axis=0)
        if has_dv.any():
            # Compute nanmedian only on slices with >=1 finite observation to avoid all-NaN warnings
            out_dv = np.full((n_sym, mb), np.nan, dtype=np.float64)
            out_imp = np.full((n_sym, mb), np.nan, dtype=np.float64)
            dv_flat = dv_win.reshape(lookback, -1)
            imp_flat = imp_win.reshape(lookback, -1)
            mask_dv = has_dv.reshape(-1)
            mask_imp = has_imp.reshape(-1)
            out_dv.reshape(-1)[mask_dv] = np.nanmedian(dv_flat[:, mask_dv], axis=0)
            out_imp.reshape(-1)[mask_imp] = np.nanmedian(imp_flat[:, mask_imp], axis=0)
            dv20_bar[t, :, :mb] = out_dv
            imp20_bar[t, :, :mb] = out_imp

    return CausalFeatures(
        eligible=eligible,
        h20=h20,
        l20=l20,
        adv20=adv20,
        sigma_bar_20=sigma_bar_20,
        dv20_bar=dv20_bar,
        imp20_bar=imp20_bar,
        bar_dv=bar_dv,
        bar_range_imp=bar_range_imp,
        guard_rejections=guard_rejections,
        coverage_rejections=coverage_rejections,
        bar0_missing_rejections=bar0_missing_rejections,
    )


def _forward_fill_session_arrays(
    panel: W14Panel,
) -> tuple[np.ndarray, np.ndarray, np.ndarray]:
    """Causal within-session forward-fill for diagnostic M4_ffill_signal_comparison ONLY."""
    t_len, n_sym, _, _ = panel.ohlcvw.shape
    ohlcvw_ff = panel.ohlcvw.copy()
    vol_ff = panel.volume.copy()
    valid_ff = panel.valid.copy()
    for t in range(t_len):
        mb = int(panel.max_bars[t])
        for j in range(n_sym):
            last_b = -1
            for b in range(mb):
                if valid_ff[t, j, b]:
                    last_b = b
                elif last_b >= 0:
                    prev_close = ohlcvw_ff[t, j, last_b, 3]
                    ohlcvw_ff[t, j, b, :] = prev_close
                    vol_ff[t, j, b] = vol_ff[t, j, last_b]
                    valid_ff[t, j, b] = True
    return ohlcvw_ff, vol_ff, valid_ff


def generate_absorption_signals(
    panel: W14Panel,
    features: CausalFeatures,
    arm: ArmConfig,
    *,
    ffill_for_trigger: bool = False,
) -> tuple[SignalIntent, ...]:
    """Generate strictly causal absorption signal intents for a given arm specification."""
    if ffill_for_trigger:
        ohlcvw, volume, valid = _forward_fill_session_arrays(panel)
        op = ohlcvw[..., 0]
        hi = ohlcvw[..., 1]
        lo = ohlcvw[..., 2]
        cl = ohlcvw[..., 3]
        vw = ohlcvw[..., 4]
        bar_dv = np.where(valid, vw * volume, np.nan)
        bar_range_imp = np.where(valid, ((hi - lo) / op) / (vw * volume), np.nan)
    else:
        ohlcvw = panel.ohlcvw
        valid = panel.valid
        op = ohlcvw[..., 0]
        hi = ohlcvw[..., 1]
        lo = ohlcvw[..., 2]
        cl = ohlcvw[..., 3]
        vw = ohlcvw[..., 4]
        bar_dv = features.bar_dv
        bar_range_imp = features.bar_range_imp

    t_len, n_sym, _ = valid.shape
    intents: list[SignalIntent] = []

    for t in range(t_len):
        mb = int(panel.max_bars[t])
        max_decision_bar = mb - LATEST_DECISION_OFFSET
        if max_decision_bar < 3:
            continue

        for j in range(n_sym):
            if not features.eligible[t, j]:
                continue
            h_raw = features.h20[t, j]
            l_raw = features.l20[t, j]
            if not (np.isfinite(h_raw) and np.isfinite(l_raw) and h_raw > l_raw):
                continue

            if arm.shifted_levels:
                span = h_raw - l_raw
                h_lvl = l_raw + 0.85 * span
                l_lvl = l_raw + 0.15 * span
            else:
                h_lvl = h_raw
                l_lvl = l_raw

            # Bar 0 must be valid and open strictly inside (L, H)
            if not valid[t, j, 0]:
                continue
            open0 = op[t, j, 0]
            if not (l_lvl < open0 < h_lvl):
                continue

            up_thresh = h_lvl * (1.0 + CROSS_BUFFER)
            dn_thresh = l_lvl * (1.0 - CROSS_BUFFER)

            # Find first crossing in [1 .. max_decision_bar - 1] per direction independently
            up_cross_b0 = -1
            dn_cross_b0 = -1
            for k in range(1, max_decision_bar):
                if not valid[t, j, k]:
                    continue
                if up_cross_b0 == -1 and hi[t, j, k] > up_thresh:
                    up_cross_b0 = k
                if dn_cross_b0 == -1 and lo[t, j, k] < dn_thresh:
                    dn_cross_b0 = k
                if up_cross_b0 != -1 and dn_cross_b0 != -1:
                    break

            for direction, b0 in ((1, up_cross_b0), (-1, dn_cross_b0)):
                if b0 < 2:
                    continue
                # Strict no-forward-fill: b0-1 must be valid and close strictly inside (L, H)
                if not valid[t, j, b0 - 1]:
                    continue
                prev_close = cl[t, j, b0 - 1]
                if not (l_lvl < prev_close < h_lvl):
                    continue

                # Crossing bar b0 must have valid baselines and positive RangeImp
                dv_base_b0 = features.dv20_bar[t, j, b0]
                imp_b0 = bar_range_imp[t, j, b0]
                if not (np.isfinite(dv_base_b0) and dv_base_b0 > 0.0 and np.isfinite(imp_b0) and imp_b0 > 0.0):
                    continue

                # Check confirmation window b in {b0 + 1, b0 + 2}, at most once per (t, j, direction)
                for b in (b0 + 1, b0 + 2):
                    if b > max_decision_bar:
                        break
                    # All bars in [b0 - 1, b] must be valid (bar 0 already verified)
                    if not valid[t, j, b0 - 1 : b + 1].all():
                        continue

                    # No-extension rule and completed-bar recross
                    if direction == 1:
                        if hi[t, j, b] > hi[t, j, b0]:
                            continue
                        if not (cl[t, j, b] < h_lvl and cl[t, j, b] < vw[t, j, b]):
                            continue
                        side = -1  # SHORT
                    else:
                        if lo[t, j, b] < lo[t, j, b0]:
                            continue
                        if not (cl[t, j, b] > l_lvl and cl[t, j, b] > vw[t, j, b]):
                            continue
                        side = 1  # LONG

                    # Same-clock RDV across [b0 .. b] and confirm bar b
                    dv_bases = features.dv20_bar[t, j, b0 : b + 1]
                    if not (np.isfinite(dv_bases).all() and (dv_bases > 0.0).all()):
                        continue
                    rdvs = bar_dv[t, j, b0 : b + 1] / dv_bases
                    mean_rdv = float(rdvs.mean())
                    confirm_rdv = float(rdvs[-1])
                    if mean_rdv < arm.min_mean_rdv_window or confirm_rdv < arm.min_confirm_bar_rdv:
                        continue

                    # Impact collapse at confirm bar b
                    imp_base_b = features.imp20_bar[t, j, b]
                    imp_b = bar_range_imp[t, j, b]
                    if not (np.isfinite(imp_base_b) and imp_base_b > 0.0 and np.isfinite(imp_b) and imp_b > 0.0):
                        continue
                    imp_vs_base = float(imp_b / imp_base_b)
                    imp_vs_cross = float(imp_b / imp_b0)
                    if imp_vs_base > arm.max_confirm_imp_vs_baseline or imp_vs_cross > arm.max_confirm_imp_vs_cross:
                        continue

                    score = float(mean_rdv / imp_vs_base)
                    intents.append(
                        SignalIntent(
                            day=t,
                            decision_bar=b,
                            symbol_idx=j,
                            sector_idx=int(panel.sector_ids[j]),
                            side=side,
                            score=score,
                            hold_bars=arm.hold_bars,
                            cross_bar=b0,
                            direction=direction,
                            mean_rdv=mean_rdv,
                            confirm_rdv=confirm_rdv,
                            imp_vs_baseline=imp_vs_base,
                            imp_vs_cross=imp_vs_cross,
                            decision_close=float(cl[t, j, b]),
                        )
                    )
                    # Once per symbol-direction-day
                    break

    # Deterministic chronological sort: (day, decision_bar, -score, symbol_idx)
    intents.sort(key=lambda x: (x.day, x.decision_bar, -x.score, x.symbol_idx))
    return tuple(intents)


def _find_next_day_first_valid_open(panel: W14Panel, start_day: int, symbol_idx: int) -> tuple[int, int, float] | None:
    t_len = len(panel.dates)
    for nxt_t in range(start_day + 1, t_len):
        mb = int(panel.max_bars[nxt_t])
        vs = np.where(panel.valid[nxt_t, symbol_idx, :mb])[0]
        if len(vs) > 0:
            b_first = int(vs[0])
            return nxt_t, b_first, float(panel.ohlcvw[nxt_t, symbol_idx, b_first, 0])
    return None


def replay_portfolio(
    panel: W14Panel,
    intents: tuple[SignalIntent, ...],
    *,
    arm_name: str,
    constraints: PortfolioConstraints,
    entry_lag: int = 1,
    unfilled_exit_penalty_bp: float = DEFAULT_UNFILLED_EXIT_PENALTY_BP,
    unfilled_exit_mode: str = "penalty",
    excluded_days_mask: np.ndarray | None = None,
    quota_cum_entries: np.ndarray | None = None,
) -> ReplayResult:
    """Chronological intraday replay enforcing locked constraints and honest exit fallback.

    unfilled_exit_mode:
      - "penalty": primary prereg policy (mark at last observed valid bar close prior to outage
                   and apply -unfilled_exit_penalty_bp one-way adverse penalty).
      - "next_day_open": M1 sensitivity (liquidate unfilled intraday exits at next session
                         first valid open; falls back to penalty only on final session).
    """
    if entry_lag not in (1, 2):
        raise ValueError(f"entry_lag must be 1 (default) or 2 (+1 adverse delay), got {entry_lag}")
    if unfilled_exit_mode not in ("penalty", "next_day_open"):
        raise ValueError(f"Unsupported unfilled_exit_mode: {unfilled_exit_mode}")
    if constraints.overnight_allowed:
        raise ValueError("Locked constraint violation: overnight_allowed must be False")
    if constraints.position_weight_nav > constraints.max_single_name_weight + 1e-12:
        raise ValueError("position_weight_nav exceeds max_single_name_weight")

    t_len, _, b_len = panel.valid.shape
    n_sec = len(panel.sector_names)
    gross = np.zeros(t_len, dtype=np.float64)
    turnover = np.zeros(t_len, dtype=np.float64)
    cum_entries_by_bar = np.zeros((t_len, b_len), dtype=np.int32)

    # Index intents by (day, entry_bar)
    by_day_entry: dict[tuple[int, int], list[SignalIntent]] = {}
    for sig in intents:
        if excluded_days_mask is not None and excluded_days_mask[sig.day]:
            continue
        b_entry = sig.decision_bar + entry_lag
        by_day_entry.setdefault((sig.day, b_entry), []).append(sig)
    for lst in by_day_entry.values():
        lst.sort(key=lambda x: (-x.score, x.symbol_idx))

    trades: list[TradeRecord] = []
    accepted_slots: list[tuple[int, int, int]] = []
    max_sim_sym = 0
    max_sim_sec = 0
    max_single_w = 0.0
    max_gross = 0.0
    overnight_open = 0

    total_candidates = 0
    rejected_capacity = 0
    rejected_quota = 0
    rejected_already_open = 0
    unfilled_entries = 0
    rolled_exits = 0
    unfilled_exit_outages = 0
    cum_entries = 0

    w = float(constraints.position_weight_nav)

    for t in range(t_len):
        mb = int(panel.max_bars[t])
        is_half_day = mb < 78
        # Active positions on day t: symbol_idx -> dict
        active: dict[int, dict[str, Any]] = {}
        sec_counts = [0] * n_sec
        # Track accepted count per decision bar on day t for running quota
        accepted_at_dec_bar = np.zeros(b_len, dtype=np.int32)

        for b_exec in range(mb):
            # 1. Process scheduled exits due at <= b_exec
            to_close = [j for j, pos in active.items() if pos["scheduled_exit"] <= b_exec]
            for j in to_close:
                if panel.valid[t, j, b_exec]:
                    pos = active.pop(j)
                    sec_counts[pos["sector_idx"]] -= 1
                    p_entry = pos["entry_price"]
                    p_exit = float(panel.ohlcvw[t, j, b_exec, 0])
                    side = pos["side"]
                    tr_gross = side * w * (p_exit / p_entry - 1.0)
                    tr_to = w * (1.0 + p_exit / p_entry)
                    gross[t] += tr_gross
                    turnover[t] += tr_to
                    was_rolled = b_exec > pos["scheduled_exit"]
                    if was_rolled:
                        rolled_exits += 1
                    trades.append(
                        TradeRecord(
                            day=t,
                            decision_bar=pos["decision_bar"],
                            entry_bar=pos["entry_bar"],
                            scheduled_exit_bar=pos["scheduled_exit"],
                            actual_exit_bar=b_exec,
                            exit_day=t,
                            symbol_idx=j,
                            sector_idx=pos["sector_idx"],
                            side=side,
                            weight=w,
                            entry_price=p_entry,
                            exit_price_mark=p_exit,
                            exit_price_eff=p_exit,
                            gross_pnl=tr_gross,
                            turnover=tr_to,
                            rolled_exit=was_rolled,
                            unfilled_exit_outage=False,
                            half_day=is_half_day,
                            decision_close=pos["decision_close"],
                            score=pos["score"],
                        )
                    )

            # 2. Process entries scheduled for b_exec (only if b_exec < mb - 1 so exit bar > entry bar)
            cands = by_day_entry.get((t, b_exec), ())
            if cands and b_exec < mb - 1:
                for sig in cands:
                    total_candidates += 1
                    j = sig.symbol_idx
                    sec = sig.sector_idx

                    if j in active:
                        rejected_already_open += 1
                        continue
                    if (
                        len(active) >= constraints.max_simultaneous_symbols
                        or sec_counts[sec] >= constraints.max_per_sector_simultaneous
                        or (len(active) + 1) * w > constraints.max_gross_exposure + 1e-12
                    ):
                        rejected_capacity += 1
                        continue

                    if quota_cum_entries is not None:
                        allowed_cum = int(quota_cum_entries[t, sig.decision_bar])
                        if cum_entries >= allowed_cum:
                            rejected_quota += 1
                            continue

                    # Entry requires finite positive open and volume on entry bar b_exec
                    if not panel.valid[t, j, b_exec]:
                        unfilled_entries += 1
                        continue

                    p_entry = float(panel.ohlcvw[t, j, b_exec, 0])
                    sched_exit = min(b_exec + sig.hold_bars, mb - 1)
                    active[j] = {
                        "decision_bar": sig.decision_bar,
                        "entry_bar": b_exec,
                        "scheduled_exit": sched_exit,
                        "sector_idx": sec,
                        "side": sig.side,
                        "entry_price": p_entry,
                        "decision_close": sig.decision_close,
                        "score": sig.score,
                    }
                    sec_counts[sec] += 1
                    cum_entries += 1
                    accepted_at_dec_bar[sig.decision_bar] += 1
                    accepted_slots.append((t, sig.decision_bar, sec))

            if active:
                n_act = len(active)
                if n_act > max_sim_sym:
                    max_sim_sym = n_act
                cur_sec_max = max(sec_counts)
                if cur_sec_max > max_sim_sec:
                    max_sim_sec = cur_sec_max
                if w > max_single_w:
                    max_single_w = w
                if n_act * w > max_gross:
                    max_gross = n_act * w

        # 3. Handle any positions still open after bar mb - 1 (true intraday feed outage)
        for j, pos in list(active.items()):
            active.pop(j)
            sec_counts[pos["sector_idx"]] -= 1
            unfilled_exit_outages += 1
            p_entry = pos["entry_price"]
            side = pos["side"]

            # Last observed valid bar close prior to outage (b_entry was valid, so >= b_entry always exists)
            valid_bars = np.where(panel.valid[t, j, pos["entry_bar"] : mb])[0] + pos["entry_bar"]
            b_last = int(valid_bars[-1])
            p_last_close = float(panel.ohlcvw[t, j, b_last, 3])

            if unfilled_exit_mode == "next_day_open":
                nxt = _find_next_day_first_valid_open(panel, t, j)
                if nxt is not None:
                    exit_day, exit_bar, p_exit = nxt
                    tr_gross = side * w * (p_exit / p_entry - 1.0)
                    tr_to = w * (1.0 + p_exit / p_entry)
                    gross[t] += tr_gross
                    turnover[t] += tr_to
                    trades.append(
                        TradeRecord(
                            day=t,
                            decision_bar=pos["decision_bar"],
                            entry_bar=pos["entry_bar"],
                            scheduled_exit_bar=pos["scheduled_exit"],
                            actual_exit_bar=exit_bar,
                            exit_day=exit_day,
                            symbol_idx=j,
                            sector_idx=pos["sector_idx"],
                            side=side,
                            weight=w,
                            entry_price=p_entry,
                            exit_price_mark=p_exit,
                            exit_price_eff=p_exit,
                            gross_pnl=tr_gross,
                            turnover=tr_to,
                            rolled_exit=True,
                            unfilled_exit_outage=True,
                            half_day=is_half_day,
                            decision_close=pos["decision_close"],
                            score=pos["score"],
                        )
                    )
                    continue

            # Primary policy: mark at last observed valid bar close and apply -penalty_bp one-way adverse penalty
            p_exit_eff = p_last_close * (1.0 - side * (unfilled_exit_penalty_bp / 10_000.0))
            tr_gross = side * w * (p_exit_eff / p_entry - 1.0)
            tr_to = w * (1.0 + p_last_close / p_entry)
            gross[t] += tr_gross
            turnover[t] += tr_to
            trades.append(
                TradeRecord(
                    day=t,
                    decision_bar=pos["decision_bar"],
                    entry_bar=pos["entry_bar"],
                    scheduled_exit_bar=pos["scheduled_exit"],
                    actual_exit_bar=b_last,
                    exit_day=t,
                    symbol_idx=j,
                    sector_idx=pos["sector_idx"],
                    side=side,
                    weight=w,
                    entry_price=p_entry,
                    exit_price_mark=p_last_close,
                    exit_price_eff=p_exit_eff,
                    gross_pnl=tr_gross,
                    turnover=tr_to,
                    rolled_exit=True,
                    unfilled_exit_outage=True,
                    half_day=is_half_day,
                    decision_close=pos["decision_close"],
                    score=pos["score"],
                )
            )

        if active:
            overnight_open += len(active)

        # Running cumulative entries up through each bar b on day t
        day_start_cum = cum_entries - int(accepted_at_dec_bar.sum())
        cum_entries_by_bar[t] = day_start_cum + np.cumsum(accepted_at_dec_bar)

    if overnight_open != 0:
        raise AssertionError(f"Overnight exposure violation: {overnight_open} open positions")
    if max_sim_sym > constraints.max_simultaneous_symbols:
        raise AssertionError(f"Max simultaneous symbols violated: {max_sim_sym}")
    if max_sim_sec > constraints.max_per_sector_simultaneous:
        raise AssertionError(f"Max per sector violated: {max_sim_sec}")
    if max_single_w > constraints.max_single_name_weight + 1e-12:
        raise AssertionError(f"Max single-name weight violated: {max_single_w}")
    if max_gross > constraints.max_gross_exposure + 1e-12:
        raise AssertionError(f"Max gross exposure violated: {max_gross}")

    return ReplayResult(
        arm_name=arm_name,
        entry_lag=entry_lag,
        dates=panel.dates,
        gross=gross,
        turnover=turnover,
        trades=tuple(trades),
        accepted_slots=tuple(accepted_slots),
        cum_entries_by_bar=cum_entries_by_bar,
        max_simultaneous_symbols=max_sim_sym,
        max_per_sector_simultaneous=max_sim_sec,
        max_single_name_weight=max_single_w,
        max_gross_exposure=max_gross,
        overnight_open_positions=overnight_open,
        total_candidates=total_candidates,
        rejected_capacity=rejected_capacity,
        rejected_quota=rejected_quota,
        rejected_already_open=rejected_already_open,
        unfilled_entries=unfilled_entries,
        rolled_exits=rolled_exits,
        unfilled_exit_outages=unfilled_exit_outages,
    )


def replay_sameslot_controls(
    panel: W14Panel,
    features: CausalFeatures,
    s1_slots: tuple[tuple[int, int, int], ...],
    *,
    constraints: PortfolioConstraints,
    hold_bars: int = 12,
    entry_lag: int = 1,
    unfilled_exit_penalty_bp: float = DEFAULT_UNFILLED_EXIT_PENALTY_BP,
    unfilled_exit_mode: str = "penalty",
) -> tuple[ReplayResult, ReplayResult]:
    """Run CTRL_SAMESLOT_REV and CTRL_SAMESLOT_MOM on identical (t, j, b) slots.

    Whenever ABS_S1_60M enters at (t, b) in sector S, select the eligible stock in sector S
    with largest |close_b / close_{b-3} - 1| (not already open in CTRL) and trade:
      - CTRL_SAMESLOT_REV: -sign(r_3bar)
      - CTRL_SAMESLOT_MOM: +sign(r_3bar)
    under identical locked constraints.
    """
    t_len, n_sym, _ = panel.valid.shape
    n_sec = len(panel.sector_names)
    cl = panel.ohlcvw[..., 3]
    valid = panel.valid

    sec_to_syms: list[tuple[int, ...]] = [
        tuple(j for j in range(n_sym) if int(panel.sector_ids[j]) == sec) for sec in range(n_sec)
    ]

    # Group S1 slots by (day, decision_bar) -> list of sector_ids
    slots_by_day_bar: dict[tuple[int, int], list[int]] = {}
    for day, dec_bar, sec_id in s1_slots:
        slots_by_day_bar.setdefault((day, dec_bar), []).append(sec_id)

    # First, simulate REV chronologically to pick exact (t, j, b, side_rev) slots strictly causally
    rev_intents: list[SignalIntent] = []
    mom_intents: list[SignalIntent] = []

    for t in range(t_len):
        mb = int(panel.max_bars[t])
        # Track active CTRL positions so we pick an eligible non-open stock in sector S at each slot
        active_exit: dict[int, int] = {}  # j -> scheduled_exit (tracked on same schedule)
        sec_counts = [0] * n_sec

        # Pre-collect decision bars on day t that have S1 slots
        day_dec_bars = sorted({b for (d, b) in slots_by_day_bar if d == t})
        if not day_dec_bars:
            continue

        # Step bar-by-bar at execution time to mirror exact slot availability
        slots_by_exec: dict[int, tuple[int, list[int]]] = {}
        for dec_b in day_dec_bars:
            slots_by_exec[dec_b + entry_lag] = (dec_b, slots_by_day_bar[(t, dec_b)])

        for b_exec in range(mb):
            # Free positions exiting at <= b_exec
            for j in [k for k, ex_b in active_exit.items() if ex_b <= b_exec]:
                if valid[t, j, b_exec]:
                    active_exit.pop(j)
                    sec_counts[int(panel.sector_ids[j])] -= 1

            if b_exec not in slots_by_exec or b_exec >= mb - 1:
                continue
            dec_b, sec_list = slots_by_exec[b_exec]
            if dec_b < 3:
                continue

            picked_this_bar: set[int] = set()
            for sec_id in sec_list:
                if (
                    len(active_exit) >= constraints.max_simultaneous_symbols
                    or sec_counts[sec_id] >= constraints.max_per_sector_simultaneous
                ):
                    continue
                # Pick eligible stock in sector sec_id with largest |close_b / close_{b-3} - 1|
                best_j = -1
                best_abs_r = -1.0
                best_r = 0.0
                for j in sec_to_syms[sec_id]:
                    if j in active_exit or j in picked_this_bar:
                        continue
                    if not features.eligible[t, j]:
                        continue
                    if not (valid[t, j, dec_b] and valid[t, j, dec_b - 3]):
                        continue
                    r3 = float(cl[t, j, dec_b] / cl[t, j, dec_b - 3] - 1.0)
                    abs_r = abs(r3)
                    if abs_r <= 0.0:
                        continue
                    if abs_r > best_abs_r:
                        best_abs_r = abs_r
                        best_r = r3
                        best_j = j

                if best_j < 0:
                    continue
                picked_this_bar.add(best_j)

                side_rev = -1 if best_r > 0.0 else 1
                side_mom = -side_rev
                rev_intents.append(
                    SignalIntent(
                        day=t,
                        decision_bar=dec_b,
                        symbol_idx=best_j,
                        sector_idx=sec_id,
                        side=side_rev,
                        score=best_abs_r,
                        hold_bars=hold_bars,
                        cross_bar=dec_b,
                        direction=1 if best_r > 0.0 else -1,
                        mean_rdv=0.0,
                        confirm_rdv=0.0,
                        imp_vs_baseline=0.0,
                        imp_vs_cross=0.0,
                        decision_close=float(cl[t, best_j, dec_b]),
                    )
                )
                mom_intents.append(
                    SignalIntent(
                        day=t,
                        decision_bar=dec_b,
                        symbol_idx=best_j,
                        sector_idx=sec_id,
                        side=side_mom,
                        score=best_abs_r,
                        hold_bars=hold_bars,
                        cross_bar=dec_b,
                        direction=1 if best_r > 0.0 else -1,
                        mean_rdv=0.0,
                        confirm_rdv=0.0,
                        imp_vs_baseline=0.0,
                        imp_vs_cross=0.0,
                        decision_close=float(cl[t, best_j, dec_b]),
                    )
                )
                # Mirror entry fill state for subsequent slot selection on same day
                if valid[t, best_j, b_exec]:
                    active_exit[best_j] = min(b_exec + hold_bars, mb - 1)
                    sec_counts[sec_id] += 1

    rev_res = replay_portfolio(
        panel,
        tuple(rev_intents),
        arm_name="CTRL_SAMESLOT_REV",
        constraints=constraints,
        entry_lag=entry_lag,
        unfilled_exit_penalty_bp=unfilled_exit_penalty_bp,
        unfilled_exit_mode=unfilled_exit_mode,
    )
    mom_res = replay_portfolio(
        panel,
        tuple(mom_intents),
        arm_name="CTRL_SAMESLOT_MOM",
        constraints=constraints,
        entry_lag=entry_lag,
        unfilled_exit_penalty_bp=unfilled_exit_penalty_bp,
        unfilled_exit_mode=unfilled_exit_mode,
    )
    return rev_res, mom_res


def verify_causality_perturbation(
    panel: W14Panel,
    arm_configs: tuple[ArmConfig, ...],
    constraints: PortfolioConstraints,
    *,
    cuts: tuple[tuple[int, int], ...],
    seed: int = 20261213,
    atol: float = 1e-12,
) -> dict[str, Any]:
    """Perturb ONLY future bars strictly after (t_cut, b_cut) and assert zero lookahead.

    Checks:
      1. Causal rolling features on days <= t_cut are bitwise identical.
      2. Signal intents (symbol, bar, side, score) at <= (t_cut, b_cut) are identical for
         ABS_S1_60M, ABS_S2_120M, and CTRL_PLACEBO_SHIFTED_LEVEL.
      3. Realized daily gross and turnover on all days < t_cut are identical for ALL 5 arms
         (both signal arms + all 3 controls).
      4. Decision-time accepted slots on days < t_cut and (t_cut, decision_bar < b_cut) are identical.
    """
    base_feat = compute_causal_rolling_features(panel)
    s1_cfg = arm_configs[0]
    placebo_cfg = ArmConfig(
        name="CTRL_PLACEBO_SHIFTED_LEVEL",
        eligible_for_selection=False,
        min_mean_rdv_window=s1_cfg.min_mean_rdv_window,
        min_confirm_bar_rdv=s1_cfg.min_confirm_bar_rdv,
        max_confirm_imp_vs_baseline=s1_cfg.max_confirm_imp_vs_baseline,
        max_confirm_imp_vs_cross=s1_cfg.max_confirm_imp_vs_cross,
        hold_bars=s1_cfg.hold_bars,
        shifted_levels=True,
    )
    all_sig_cfgs = (*arm_configs, placebo_cfg)

    base_intents = {cfg.name: generate_absorption_signals(panel, base_feat, cfg) for cfg in all_sig_cfgs}
    base_replays: dict[str, ReplayResult] = {}
    for cfg in arm_configs:
        base_replays[cfg.name] = replay_portfolio(
            panel, base_intents[cfg.name], arm_name=cfg.name, constraints=constraints
        )
    base_rev, base_mom = replay_sameslot_controls(
        panel, base_feat, base_replays[s1_cfg.name].accepted_slots, constraints=constraints
    )
    base_replays["CTRL_SAMESLOT_REV"] = base_rev
    base_replays["CTRL_SAMESLOT_MOM"] = base_mom
    base_replays["CTRL_PLACEBO_SHIFTED_LEVEL"] = replay_portfolio(
        panel,
        base_intents["CTRL_PLACEBO_SHIFTED_LEVEL"],
        arm_name="CTRL_PLACEBO_SHIFTED_LEVEL",
        constraints=constraints,
        quota_cum_entries=base_replays[s1_cfg.name].cum_entries_by_bar,
    )

    rng = np.random.default_rng(seed)
    t_len, n_sym, b_len, _ = panel.ohlcvw.shape
    px_scales = rng.uniform(0.70, 1.35, size=(t_len, n_sym, b_len))
    vol_scales = rng.uniform(0.40, 2.20, size=(t_len, n_sym, b_len))

    cut_results: list[dict[str, Any]] = []
    days_arr = np.arange(t_len)[:, None, None]
    bars_arr = np.arange(b_len)[None, None, :]

    for t_cut, b_cut in cuts:
        if not (0 <= t_cut < t_len and 0 <= b_cut < int(panel.max_bars[t_cut])):
            raise ValueError(f"Invalid causality cut ({t_cut}, {b_cut})")

        future_mask = (days_arr > t_cut) | ((days_arr == t_cut) & (bars_arr > b_cut))
        pert_ohlcvw = panel.ohlcvw.copy()
        pert_vol = panel.volume.copy()

        # Perturb future prices (preserving H>=max(O,C), L<=min(O,C) via positive bar scale + spread tweak)
        # Also vary O/H/L/C/VWAP ratios slightly so range-impact changes too.
        pert_px = panel.ohlcvw * px_scales[..., None]
        # Stretch high/low symmetrically around midpoint so bar range & RangeImp change independently of price level
        mid = 0.5 * (pert_px[..., 1] + pert_px[..., 2])
        half_rng = 0.5 * (pert_px[..., 1] - pert_px[..., 2])
        pert_px[..., 1] = mid + 1.35 * half_rng
        pert_px[..., 2] = np.maximum(mid - 1.35 * half_rng, 1e-6)
        pert_px[..., 1] = np.maximum(
            pert_px[..., 1], np.maximum(pert_px[..., 0], np.maximum(pert_px[..., 3], pert_px[..., 4]))
        )
        pert_px[..., 2] = np.minimum(
            pert_px[..., 2], np.minimum(pert_px[..., 0], np.minimum(pert_px[..., 3], pert_px[..., 4]))
        )

        pert_ohlcvw = np.where(future_mask[..., None], pert_px, pert_ohlcvw)
        pert_vol = np.where(future_mask, panel.volume * vol_scales, pert_vol)

        pert_panel = W14Panel(
            dates=panel.dates,
            symbols=panel.symbols,
            sectors=panel.sectors,
            sector_ids=panel.sector_ids,
            sector_names=panel.sector_names,
            max_bars=panel.max_bars,
            ohlcvw=pert_ohlcvw,
            volume=pert_vol,
            valid=_valid_bar_mask(pert_ohlcvw, pert_vol, panel.max_bars),
            all_symbols=panel.all_symbols,
            all_ohlcvw=panel.all_ohlcvw,
            all_volume=panel.all_volume,
            sha256=panel.sha256,
        )
        pert_feat = compute_causal_rolling_features(pert_panel)

        # 1. Verify rolling features on days <= t_cut
        if not np.array_equal(pert_feat.eligible[: t_cut + 1], base_feat.eligible[: t_cut + 1]):
            raise AssertionError(f"Causality violation in eligible at cut ({t_cut}, {b_cut})")
        for fname in ("h20", "l20", "adv20", "sigma_bar_20", "dv20_bar", "imp20_bar"):
            a = getattr(base_feat, fname)[: t_cut + 1]
            b = getattr(pert_feat, fname)[: t_cut + 1]
            if not np.array_equal(a, b, equal_nan=True):
                raise AssertionError(f"Causality violation in {fname} at cut ({t_cut}, {b_cut})")

        # 2. Verify signals at <= (t_cut, b_cut)
        pert_intents = {cfg.name: generate_absorption_signals(pert_panel, pert_feat, cfg) for cfg in all_sig_cfgs}
        for cfg in all_sig_cfgs:
            b_prefix = [
                s for s in base_intents[cfg.name] if (s.day < t_cut) or (s.day == t_cut and s.decision_bar <= b_cut)
            ]
            p_prefix = [
                s for s in pert_intents[cfg.name] if (s.day < t_cut) or (s.day == t_cut and s.decision_bar <= b_cut)
            ]
            if len(b_prefix) != len(p_prefix):
                raise AssertionError(
                    f"Causality violation in {cfg.name} intent count at ({t_cut}, {b_cut}): "
                    f"{len(b_prefix)} vs {len(p_prefix)}"
                )
            for s0, s1 in zip(b_prefix, p_prefix, strict=True):
                if (s0.day, s0.decision_bar, s0.symbol_idx, s0.side) != (
                    s1.day,
                    s1.decision_bar,
                    s1.symbol_idx,
                    s1.side,
                ):
                    raise AssertionError(f"Causality violation in {cfg.name} intent identity at ({t_cut}, {b_cut})")
                if abs(s0.score - s1.score) > atol:
                    raise AssertionError(f"Causality violation in {cfg.name} score at ({t_cut}, {b_cut})")

        # 3. Verify realized daily gross/turnover on days < t_cut for ALL 5 arms
        pert_replays: dict[str, ReplayResult] = {}
        for cfg in arm_configs:
            pert_replays[cfg.name] = replay_portfolio(
                pert_panel, pert_intents[cfg.name], arm_name=cfg.name, constraints=constraints
            )
        p_rev, p_mom = replay_sameslot_controls(
            pert_panel, pert_feat, pert_replays[s1_cfg.name].accepted_slots, constraints=constraints
        )
        pert_replays["CTRL_SAMESLOT_REV"] = p_rev
        pert_replays["CTRL_SAMESLOT_MOM"] = p_mom
        pert_replays["CTRL_PLACEBO_SHIFTED_LEVEL"] = replay_portfolio(
            pert_panel,
            pert_intents["CTRL_PLACEBO_SHIFTED_LEVEL"],
            arm_name="CTRL_PLACEBO_SHIFTED_LEVEL",
            constraints=constraints,
            quota_cum_entries=pert_replays[s1_cfg.name].cum_entries_by_bar,
        )

        max_gross_diff = 0.0
        max_to_diff = 0.0
        for name, base_rep in base_replays.items():
            pert_rep = pert_replays[name]
            if t_cut > 0:
                gd = float(np.abs(base_rep.gross[:t_cut] - pert_rep.gross[:t_cut]).max())
                td = float(np.abs(base_rep.turnover[:t_cut] - pert_rep.turnover[:t_cut]).max())
                max_gross_diff = max(max_gross_diff, gd)
                max_to_diff = max(max_to_diff, td)
                if gd > atol or td > atol:
                    raise AssertionError(f"Causality violation in {name} prior-day PnL at cut ({t_cut}, {b_cut})")
            # Check accepted slots whose entry_bar <= b_cut (decided at <= b_cut - 1)
            b_slots = [x for x in base_rep.accepted_slots if x[0] < t_cut or (x[0] == t_cut and x[1] < b_cut)]
            p_slots = [x for x in pert_rep.accepted_slots if x[0] < t_cut or (x[0] == t_cut and x[1] < b_cut)]
            if b_slots != p_slots:
                raise AssertionError(f"Causality violation in {name} accepted slots at cut ({t_cut}, {b_cut})")

        cut_results.append(
            {
                "cut_day": int(t_cut),
                "cut_date": panel.dates[t_cut],
                "cut_bar": int(b_cut),
                "passed": True,
                "max_prior_day_gross_diff": max_gross_diff,
                "max_prior_day_turnover_diff": max_to_diff,
            }
        )

    return {"passed": True, "cuts_tested": len(cut_results), "details": cut_results}
