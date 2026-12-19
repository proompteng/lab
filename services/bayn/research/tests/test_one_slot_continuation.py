"""Synthetic validation suite for the shared one-slot replay engine and Drift-Compression Breakout."""

from __future__ import annotations

import hashlib
import json
import subprocess
import sys
from pathlib import Path

import numpy as np
import pytest

from bayn_research.intraday.drift_compression_breakout import (
    DriftCompressionBreakoutRules,
    make_drift_compression_signal,
)
from bayn_research.intraday.one_slot_replay import (
    META_ISSUER_CUTOVER,
    CompactPanel,
    OneSlotReplayConfig,
    SessionView,
    SignalProposal,
    load_compact_panel,
    run_one_slot_replay,
    verify_one_slot_causality,
)


def _write_npz(
    path: Path,
    *,
    dates: list[str],
    symbols: list[str],
    max_bars: list[int],
    open_px: np.ndarray,
    prices: np.ndarray,
    volumes: np.ndarray,
) -> str:
    b_len = prices.shape[2]
    closed = np.arange(b_len)[None, :] >= np.asarray(max_bars)[:, None]
    rel = prices.astype(np.float32) / open_px[..., None, None].astype(np.float32) - np.float32(1.0)
    rel = np.where(closed[:, None, :, None], np.nan, rel).astype(np.float16)
    log1p_vol = np.where(closed[:, None, :], np.nan, np.log1p(np.maximum(volumes, 0.0))).astype(np.float16)
    np.savez(
        path,
        dates=np.asarray(dates, dtype="U10"),
        symbols=np.asarray(symbols, dtype="U"),
        max_bars=np.asarray(max_bars, dtype=np.int16),
        open_px=open_px.astype(np.float32),
        rel_ohlcvw=rel,
        log1p_vol=log1p_vol,
    )
    return hashlib.sha256(path.read_bytes()).hexdigest()


def _fill_base_5m(
    prices: np.ndarray,
    volumes: np.ndarray,
    t_idx: int,
    n_idx: int,
    *,
    base: float = 100.0,
    or_half: float = 0.60,
    vol: float = 10_000.0,
    max_b: int = 78,
) -> None:
    """Populate a quiet 5m session with OR15 [base - or_half, base + or_half]."""
    for b in range(max_b):
        if b < 3:
            o = base
            h = base + or_half
            l_p = base - or_half
            c = base + (0.05 if b % 2 == 0 else -0.05)
        else:
            o = base
            h = base + 0.15
            l_p = base - 0.15
            c = base + (0.03 if b % 2 == 0 else -0.03)
        prices[t_idx, n_idx, b] = [o, h, l_p, c, (h + l_p + c) / 3.0]
        volumes[t_idx, n_idx, b] = vol


def _inject_long_dcb_5m(
    prices: np.ndarray,
    volumes: np.ndarray,
    t_idx: int,
    n_idx: int,
    *,
    decision_bar: int = 6,
    base: float = 100.0,
    rvol_mult: float = 2.5,
    exit_target: bool = True,
    max_b: int = 78,
) -> None:
    """Inject a tight constructive base [b-3..b-1] + clean LONG breakout bar at ``decision_bar``."""
    # OR15 is [99.40, 100.60] (width 1.20 = 120 bps, mid = 100.00).
    for b in range(decision_bar - 3, decision_bar):
        # Tight range 0.30 (compression = 0.30 / 1.20 = 0.25 <= 0.70), closes above mid & VWAP.
        o = base + 0.20
        h = base + 0.45
        l_p = base + 0.15
        c = base + 0.40
        prices[t_idx, n_idx, b] = [o, h, l_p, c, (h + l_p + c) / 3.0]
        volumes[t_idx, n_idx, b] = 10_000.0

    # Breakout bar: close=100.80 (>100.60), progress=0.20/1.20=0.167, close_loc=(100.80-100.38)/(100.85-100.38)=0.89
    bo, bh, bl, bc = base + 0.42, base + 0.85, base + 0.38, base + 0.80
    prices[t_idx, n_idx, decision_bar] = [bo, bh, bl, bc, (bh + bl + bc) / 3.0]
    volumes[t_idx, n_idx, decision_bar] = 10_000.0 * rvol_mult

    # Hold bars strictly above structural base_low (100.15).
    entry_bar = decision_bar + 1
    if entry_bar < max_b:
        prices[t_idx, n_idx, entry_bar] = [base + 0.80, base + 0.95, base + 0.70, base + 0.90, base + 0.85]
        volumes[t_idx, n_idx, entry_bar] = 12_000.0
    if entry_bar + 1 < max_b:
        if exit_target:
            # Target is ~100.80 + 2.5 * 0.65 = 102.425
            prices[t_idx, n_idx, entry_bar + 1] = [base + 0.90, base + 2.80, base + 0.88, base + 2.60, base + 2.10]
        else:
            prices[t_idx, n_idx, entry_bar + 1] = [base + 0.90, base + 1.05, base + 0.82, base + 0.95, base + 0.94]
        volumes[t_idx, n_idx, entry_bar + 1] = 15_000.0


def _inject_short_dcb_5m(
    prices: np.ndarray,
    volumes: np.ndarray,
    t_idx: int,
    n_idx: int,
    *,
    decision_bar: int = 6,
    base: float = 100.0,
    rvol_mult: float = 2.5,
    max_b: int = 78,
) -> None:
    """Mirror SHORT setup for ablation control testing."""
    for b in range(decision_bar - 3, decision_bar):
        o = base - 0.20
        h = base - 0.15
        l_p = base - 0.45
        c = base - 0.40
        prices[t_idx, n_idx, b] = [o, h, l_p, c, (h + l_p + c) / 3.0]
        volumes[t_idx, n_idx, b] = 10_000.0

    bo, bh, bl, bc = base - 0.42, base - 0.38, base - 0.85, base - 0.80
    prices[t_idx, n_idx, decision_bar] = [bo, bh, bl, bc, (bh + bl + bc) / 3.0]
    volumes[t_idx, n_idx, decision_bar] = 10_000.0 * rvol_mult

    entry_bar = decision_bar + 1
    if entry_bar < max_b:
        prices[t_idx, n_idx, entry_bar] = [base - 0.80, base - 0.70, base - 0.95, base - 0.90, base - 0.85]
        volumes[t_idx, n_idx, entry_bar] = 12_000.0
    if entry_bar + 1 < max_b:
        prices[t_idx, n_idx, entry_bar + 1] = [base - 0.90, base - 0.88, base - 2.80, base - 2.60, base - 2.10]
        volumes[t_idx, n_idx, entry_bar + 1] = 15_000.0


def _fill_tape_5m(
    prices: np.ndarray,
    volumes: np.ndarray,
    t_idx: int,
    n_idx: int,
    *,
    ret_from_open: float = 0.0025,
    max_b: int = 78,
) -> None:
    """Populate a SPY/QQQ benchmark tape trending smoothly from open."""
    for b in range(max_b):
        level = 100.0 * (1.0 + ret_from_open * min(1.0, (b + 1) / 6.0))
        o = level - 0.02
        h = level + 0.05
        l_p = level - 0.05
        c = level
        prices[t_idx, n_idx, b] = [o, h, l_p, c, level]
        volumes[t_idx, n_idx, b] = 50_000.0


def test_loader_roundtrips_and_validates_compact_npz(tmp_path: Path) -> None:
    dates = ["2022-06-09", "2022-06-10"]
    symbols = ["AAPL", "SPY"]
    max_bars = [78, 42]
    open_px = np.full((2, 2), 100.0, dtype=np.float32)
    prices = np.full((2, 2, 78, 5), np.nan, dtype=np.float32)
    volumes = np.full((2, 2, 78), np.nan, dtype=np.float32)
    _fill_base_5m(prices, volumes, 0, 0, max_b=78)
    _fill_tape_5m(prices, volumes, 0, 1, max_b=78)
    _fill_base_5m(prices, volumes, 1, 0, max_b=42)
    _fill_tape_5m(prices, volumes, 1, 1, max_b=42)

    npz = tmp_path / "dev.npz"
    digest = _write_npz(
        npz, dates=dates, symbols=symbols, max_bars=max_bars, open_px=open_px, prices=prices, volumes=volumes
    )
    panel = load_compact_panel(npz, digest)
    assert panel.bar_minutes == 5
    assert panel.full_bars == 78
    assert panel.sha256 == digest
    assert not panel.ohlcvw.flags.writeable
    assert not panel.volume.flags.writeable
    assert np.all(np.isnan(panel.ohlcvw[1, :, 42:, :]))
    assert np.all(np.isnan(panel.volume[1, :, 42:]))

    with pytest.raises(ValueError, match="SHA-256 mismatch"):
        load_compact_panel(npz, "0" * 64)
    with pytest.raises(ValueError, match="dev_end < oos_start"):
        load_compact_panel(npz, digest, dev_end="2022-06-09")

    # Finite price past max_bars must fail closed.
    bad_rel = np.zeros((2, 2, 78, 5), dtype=np.float16)
    bad_npz = tmp_path / "bad_after_close.npz"
    np.savez(
        bad_npz,
        dates=np.asarray(dates, dtype="U10"),
        symbols=np.asarray(symbols, dtype="U"),
        max_bars=np.asarray(max_bars, dtype=np.int16),
        open_px=open_px,
        rel_ohlcvw=bad_rel,
        log1p_vol=np.zeros((2, 2, 78), dtype=np.float16),
    )
    with pytest.raises(ValueError, match="finite price at or beyond max_bars"):
        load_compact_panel(bad_npz)

    # Inverted OHLC must fail closed.
    inv_prices = prices.copy()
    inv_prices[0, 0, 5] = [100.0, 99.0, 101.0, 100.0, 100.0]
    inv_npz = tmp_path / "inverted.npz"
    _write_npz(
        inv_npz, dates=dates, symbols=symbols, max_bars=max_bars, open_px=open_px, prices=inv_prices, volumes=volumes
    )
    with pytest.raises(ValueError, match="inconsistent reconstructed OHLC"):
        load_compact_panel(inv_npz)

    # Negative volume must fail closed.
    neg_npz = tmp_path / "neg_vol.npz"
    np.savez(
        neg_npz,
        dates=np.asarray(dates, dtype="U10"),
        symbols=np.asarray(symbols, dtype="U"),
        max_bars=np.asarray([78, 78], dtype=np.int16),
        open_px=open_px,
        rel_ohlcvw=np.zeros((2, 2, 78, 5), dtype=np.float16),
        log1p_vol=np.full((2, 2, 78), -1.0, dtype=np.float16),
    )
    with pytest.raises(ValueError, match="invalid volume"):
        load_compact_panel(neg_npz)


def test_meta_excluded_strictly_before_2022_06_09(tmp_path: Path) -> None:
    dates = ["2022-06-08", META_ISSUER_CUTOVER]
    symbols = ["META", "SPY"]
    max_bars = [78, 78]
    open_px = np.full((2, 2), 100.0, dtype=np.float32)
    prices = np.full((2, 2, 78, 5), np.nan, dtype=np.float32)
    volumes = np.full((2, 2, 78), np.nan, dtype=np.float32)
    for t in range(2):
        _fill_base_5m(prices, volumes, t, 0)
        _inject_long_dcb_5m(prices, volumes, t, 0, decision_bar=6, exit_target=True)
        _fill_tape_5m(prices, volumes, t, 1, ret_from_open=0.002)

    npz = tmp_path / "meta.npz"
    digest = _write_npz(
        npz, dates=dates, symbols=symbols, max_bars=max_bars, open_px=open_px, prices=prices, volumes=volumes
    )
    panel = load_compact_panel(npz, digest)

    assert not bool(panel.eligible_mask[0, 0])
    assert bool(panel.eligible_mask[1, 0])
    assert np.all(np.isnan(panel.ohlcvw[0, 0]))
    assert np.all(np.isnan(panel.volume[0, 0]))
    assert np.isnan(panel.open_px[0, 0])

    rules = DriftCompressionBreakoutRules()
    report = run_one_slot_replay(
        panel,
        make_drift_compression_signal(rules),
        strategy_name=rules.schema_version,
        rules_hash=rules.canonical_hash(),
        include_trades=True,
    )
    assert report["sessions"][0]["priced_trades_count"] == 0
    assert report["sessions"][1]["priced_trades_count"] == 1
    assert report["sessions"][1]["trades"][0]["symbol"] == "META"


def test_drift_compression_long_short_stress_and_early_close(tmp_path: Path) -> None:
    dates = ["2022-06-13", "2022-06-14", "2022-06-15", "2022-06-16"]
    symbols = ["AAPL", "NVDA", "SPY"]
    max_bars = [78, 78, 78, 42]  # 2022-06-16 is scheduled early close
    open_px = np.full((4, 3), 100.0, dtype=np.float32)
    prices = np.full((4, 3, 78, 5), np.nan, dtype=np.float32)
    volumes = np.full((4, 3, 78), np.nan, dtype=np.float32)

    # Day 0: Clean LONG breakout on AAPL
    _fill_base_5m(prices, volumes, 0, 0)
    _inject_long_dcb_5m(prices, volumes, 0, 0, decision_bar=6, exit_target=True)
    _fill_base_5m(prices, volumes, 0, 1)
    _fill_tape_5m(prices, volumes, 0, 2, ret_from_open=0.002)

    # Day 1: Zero-trade flat full session (must be retained!)
    _fill_base_5m(prices, volumes, 1, 0)
    _fill_base_5m(prices, volumes, 1, 1)
    _fill_tape_5m(prices, volumes, 1, 2, ret_from_open=0.001)

    # Day 2: Clean SHORT breakout on NVDA (ignored in LONG-only primary, taken with allow_shorts=True)
    _fill_base_5m(prices, volumes, 2, 0)
    _fill_base_5m(prices, volumes, 2, 1)
    _inject_short_dcb_5m(prices, volumes, 2, 1, decision_bar=6)
    _fill_tape_5m(prices, volumes, 2, 2, ret_from_open=-0.002)

    # Day 3: Early close (42 bars) — must be skipped explicitly
    _fill_base_5m(prices, volumes, 3, 0, max_b=42)
    _fill_base_5m(prices, volumes, 3, 1, max_b=42)
    _fill_tape_5m(prices, volumes, 3, 2, ret_from_open=0.002, max_b=42)

    npz = tmp_path / "dcb.npz"
    digest = _write_npz(
        npz, dates=dates, symbols=symbols, max_bars=max_bars, open_px=open_px, prices=prices, volumes=volumes
    )
    panel = load_compact_panel(npz, digest)

    # Primary LONG-only
    long_rules = DriftCompressionBreakoutRules(allow_shorts=False)
    long_rep = run_one_slot_replay(
        panel,
        make_drift_compression_signal(long_rules),
        strategy_name=long_rules.schema_version,
        rules_hash=long_rules.canonical_hash(),
        include_trades=True,
    )
    assert long_rep["research_only"] is True
    assert long_rep["development_proxy"] is True
    assert long_rep["execution_authority"] == "none"
    assert long_rep["totals"]["evaluated_sessions"] == 3
    assert long_rep["totals"]["zero_trade_sessions"] == 2
    assert long_rep["totals"]["skipped_early_close_sessions"] == 1
    assert long_rep["skipped_sessions"][0]["reason"] == "SCHEDULED_EARLY_CLOSE_MAX_BARS"
    assert long_rep["totals"]["complete_net_available"] is True
    assert long_rep["totals"]["priced_trades_count"] == 1
    assert long_rep["totals"]["max_entry_notional_usd"] <= 18_000.0
    assert long_rep["totals"]["max_planned_stop_risk_usd"] <= 65.0
    assert set(long_rep["totals"]["net_by_stress_bps"].keys()) == {"1", "2", "5"}
    net1 = long_rep["totals"]["net_by_stress_bps"]["1"]
    net2 = long_rep["totals"]["net_by_stress_bps"]["2"]
    net5 = long_rep["totals"]["net_by_stress_bps"]["5"]
    assert net1 > net2 > net5
    turnover = long_rep["totals"]["turnover_usd"]
    assert (net1 - net5) == pytest.approx(turnover * 4.0 / 10_000.0, abs=1e-4)
    assert long_rep["totals"]["mean_daily_net_by_stress_bps"]["1"] == pytest.approx(net1 / 3.0, abs=1e-4)
    assert long_rep["totals"]["annualized_sharpe_by_stress_bps"]["1"] is not None

    # Climax RVOL (> 6.0x) and low close-location must be rejected
    climax_prices = prices.copy()
    climax_vols = volumes.copy()
    climax_vols[0, 0, 6] = 10_000.0 * 7.0
    climax_npz = tmp_path / "climax.npz"
    c_digest = _write_npz(
        climax_npz,
        dates=dates,
        symbols=symbols,
        max_bars=max_bars,
        open_px=open_px,
        prices=climax_prices,
        volumes=climax_vols,
    )
    climax_rep = run_one_slot_replay(
        load_compact_panel(climax_npz, c_digest),
        make_drift_compression_signal(long_rules),
        strategy_name=long_rules.schema_version,
        rules_hash=long_rules.canonical_hash(),
    )
    assert climax_rep["totals"]["priced_trades_count"] == 0

    # Symmetric SHORT ablation
    short_rules = DriftCompressionBreakoutRules(allow_shorts=True)
    short_rep = run_one_slot_replay(
        panel,
        make_drift_compression_signal(short_rules),
        strategy_name=short_rules.schema_version,
        rules_hash=short_rules.canonical_hash(),
        include_trades=True,
    )
    assert short_rep["totals"]["priced_trades_count"] == 2
    assert short_rep["totals"]["long_summary"]["priced_trades_count"] == 1
    assert short_rep["totals"]["short_summary"]["priced_trades_count"] == 1


def test_adverse_collision_gaps_unpriced_exit_and_entry_guards() -> None:
    def make_panel(
        prices: np.ndarray, volumes: np.ndarray, *, full_bars: int = 78, dates: tuple[str, ...] = ("2022-06-13",)
    ) -> CompactPanel:
        t_len, n_len = prices.shape[0], prices.shape[1]
        return CompactPanel(
            dates=dates,
            symbols=("AAPL", "AMZN"),
            max_bars=np.full(t_len, full_bars, dtype=np.int32),
            open_px=np.full((t_len, n_len), 100.0, dtype=np.float32),
            ohlcvw=prices.astype(np.float32),
            volume=volumes.astype(np.float32),
            eligible_mask=np.ones((t_len, n_len), dtype=bool),
            bar_minutes=5,
            sha256="a" * 64,
        )

    def one_shot_signal(
        fire_bar: int = 6, sym_indices: tuple[int, ...] = (0,), stop: float = 99.0, target: float = 102.0
    ):
        def fn(view: SessionView) -> list[SignalProposal]:
            if view.bar_index != fire_bar:
                return []
            return [
                SignalProposal(
                    symbol_index=idx, side=1, stop_price=stop, target_price=target, score=1.0, dollar_volume=1e6
                )
                for idx in sym_indices
            ]

        return fn

    def blank(full_bars: int = 78) -> tuple[np.ndarray, np.ndarray]:
        p = np.full((1, 2, full_bars, 5), np.nan, dtype=np.float32)
        v = np.full((1, 2, full_bars), np.nan, dtype=np.float32)
        for n in range(2):
            _fill_base_5m(p, v, 0, n, max_b=full_bars)
        return p, v

    # 1) Same-bar collision during hold -> STOP WINS
    p, v = blank()
    p[0, 0, 7] = [100.0, 100.4, 99.6, 100.2, 100.0]
    p[0, 0, 8] = [100.2, 103.0, 98.5, 101.0, 100.5]
    rep = run_one_slot_replay(
        make_panel(p, v), one_shot_signal(), strategy_name="t", rules_hash="h", include_trades=True
    )
    assert rep["sessions"][0]["trades"][0]["exit_reason"] == "EXIT_ADVERSE_SAME_BAR_COLLISION"
    assert rep["sessions"][0]["trades"][0]["exit_price"] == 99.0

    # 2) Gap through stop -> worse open fill & REALIZED_LOSS_EXCEEDED_PLANNED_STOP
    p, v = blank()
    p[0, 0, 7] = [100.0, 100.4, 99.6, 100.2, 100.0]
    p[0, 0, 8] = [98.0, 98.5, 97.8, 98.2, 98.1]
    rep = run_one_slot_replay(
        make_panel(p, v), one_shot_signal(), strategy_name="t", rules_hash="h", include_trades=True
    )
    t = rep["sessions"][0]["trades"][0]
    assert t["exit_reason"] == "EXIT_STOP_GAP_LOSS"
    assert t["exit_price"] == 98.0
    assert t["realized_loss_exceeded_planned_stop"] is True

    # 3) Missing exit through end of session -> NEVER scored as 0!
    p, v = blank()
    p[0, 0, 7] = [100.0, 100.4, 99.6, 100.2, 100.0]
    p[0, 0, 8:] = np.nan
    v[0, 0, 8:] = np.nan
    rep = run_one_slot_replay(
        make_panel(p, v), one_shot_signal(), strategy_name="t", rules_hash="h", include_trades=True
    )
    assert rep["totals"]["complete_net_available"] is False
    assert rep["totals"]["unpriced_exits_count"] == 1
    assert rep["totals"]["gross_usd"] is None
    assert rep["totals"]["net_by_stress_bps"] is None
    assert rep["sessions"][0]["trades"][0]["gross_usd"] is None
    assert rep["sessions"][0]["trades"][0]["exit_reason"] == "UNPRICED_MISSING_EXIT"
    with pytest.raises(ValueError, match="no valid bar to flatten"):
        run_one_slot_replay(
            make_panel(p, v),
            one_shot_signal(),
            OneSlotReplayConfig(strict_unpriced_exit=True),
            strategy_name="t",
            rules_hash="h",
        )

    # 4) Exact tie-break (AAPL before AMZN), max hold 45m (9 bars on 5m), last-hour cutoff
    p, v = blank()
    for b in range(7, 17):
        p[0, 0, b] = [100.0, 100.4, 99.6, 100.2, 100.0]
    rep = run_one_slot_replay(
        make_panel(p, v),
        one_shot_signal(fire_bar=6, sym_indices=(1, 0)),
        strategy_name="t",
        rules_hash="h",
        include_trades=True,
    )
    trade = rep["sessions"][0]["trades"][0]
    assert trade["symbol"] == "AAPL"
    assert trade["exit_bar"] == 16
    assert trade["hold_bars"] == 9
    assert trade["exit_reason"] == "EXIT_MAX_HOLD"
    assert rep["totals"]["reason_counts"]["OUTRANKED_SIMULTANEOUS_CANDIDATE"] == 1

    # Last-hour cutoff: max_bars=78, cutoff=12 bars -> entry bar 66 blocked
    rep_late = run_one_slot_replay(
        make_panel(p, v),
        one_shot_signal(fire_bar=65),
        strategy_name="t",
        rules_hash="h",
    )
    assert rep_late["totals"]["priced_trades_count"] == 0
    assert rep_late["totals"]["reason_counts"]["LAST_HOUR_NO_NEW_ENTRY"] == 1

    # 5) Read-only causal slice enforcement (intraday + strictly prior sessions)
    def mutating_signal(view: SessionView) -> list[SignalProposal]:
        assert not view.close.flags.writeable
        assert view.close.shape[1] == view.bar_index + 1
        assert view.prior_ohlcvw is not None
        assert not view.prior_ohlcvw.flags.writeable
        assert view.prior_ohlcvw.shape[0] == view.day_index
        assert len(view.prior_dates) == view.day_index
        return []

    rep_cfg = run_one_slot_replay(make_panel(p, v), mutating_signal, strategy_name="t", rules_hash="h")
    assert rep_cfg["config"]["fee_schedule_label"] == "alpaca-effective-dated-2026-10-12-proxy"


def test_dynamic_1m_panel_and_causality_verifier_and_cli(tmp_path: Path) -> None:
    # 1m panel with 390 bars (dynamic bar_minutes=1)
    dates = ["2022-06-13", "2022-06-14"]
    symbols = ["AAPL", "SPY"]
    max_bars = [390, 390]
    open_px = np.full((2, 2), 100.0, dtype=np.float32)
    prices = np.full((2, 2, 390, 5), np.nan, dtype=np.float32)
    volumes = np.full((2, 2, 390), np.nan, dtype=np.float32)
    for t in range(2):
        for b in range(390):
            h, l_p, c = (100.6, 99.4, 100.05) if b < 15 else (100.15, 99.85, 100.02)
            prices[t, 0, b] = [100.0, h, l_p, c, (h + l_p + c) / 3.0]
            volumes[t, 0, b] = 2_000.0
            level = 100.0 * (1.0 + 0.002 * min(1.0, (b + 1) / 30.0))
            prices[t, 1, b] = [level - 0.02, level + 0.05, level - 0.05, level, level]
            volumes[t, 1, b] = 20_000.0
    # Inject 15-bar tight base [20..34] + breakout bar 35 on day 0
    for b in range(20, 35):
        prices[0, 0, b] = [100.2, 100.45, 100.15, 100.40, 100.33]
        volumes[0, 0, b] = 2_000.0
    prices[0, 0, 35] = [100.42, 100.85, 100.38, 100.80, 100.68]
    volumes[0, 0, 35] = 6_000.0
    prices[0, 0, 36] = [100.80, 100.95, 100.70, 100.90, 100.85]
    volumes[0, 0, 36] = 3_000.0
    prices[0, 0, 37] = [100.90, 102.80, 100.88, 102.60, 102.10]
    volumes[0, 0, 37] = 5_000.0

    npz_1m = tmp_path / "dev_1m.npz"
    digest = _write_npz(
        npz_1m, dates=dates, symbols=symbols, max_bars=max_bars, open_px=open_px, prices=prices, volumes=volumes
    )
    panel = load_compact_panel(npz_1m, digest)
    assert panel.bar_minutes == 1

    rules = DriftCompressionBreakoutRules()
    signal_fn = make_drift_compression_signal(rules)
    causality = verify_one_slot_causality(panel, signal_fn, cuts=[(0, 35), (0, 100), (1, 35)])
    assert causality["passed"] is True

    # CLI end-to-end invocation
    research_root = Path(__file__).resolve().parents[1]
    proc = subprocess.run(
        [
            sys.executable,
            "-m",
            "bayn_research.intraday.drift_compression_breakout",
            str(npz_1m),
            "--sha256",
            digest,
            "--include-trades",
            "--verify-causality",
        ],
        cwd=research_root,
        check=True,
        capture_output=True,
        text=True,
    )
    payload = json.loads(proc.stdout)
    assert payload["dataset_sha256"] == digest
    assert payload["causality_check"]["passed"] is True
    assert payload["totals"]["priced_trades_count"] == 1
    assert payload["sessions"][0]["trades"][0]["exit_reason"] == "EXIT_TAKE_PROFIT"
