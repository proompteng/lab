"""Synthetic validation suite for the shared one-slot replay engine and Drift-Compression Breakout."""

from __future__ import annotations

import hashlib
import json
from pathlib import Path

import numpy as np
import pytest

from bayn_research.harness._storage import PREFIX
from bayn_research.harness.catalog import CATALOG, Entry
from bayn_research.intraday import one_slot_replay
from bayn_research.intraday.drift_compression_breakout import (
    DriftCompressionBreakoutRules,
    make_drift_compression_signal,
)
from bayn_research.intraday.drift_compression_breakout import (
    main as dcb_main,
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
    panel = load_compact_panel(npz, digest, allow_synthetic=True)
    assert panel.bar_minutes == 5
    assert panel.full_bars == 78
    assert panel.sha256 == digest
    assert not panel.ohlcvw.flags.writeable
    assert not panel.volume.flags.writeable
    assert np.all(np.isnan(panel.ohlcvw[1, :, 42:, :]))
    assert np.all(np.isnan(panel.volume[1, :, 42:]))

    with pytest.raises(ValueError, match="SHA-256 mismatch"):
        load_compact_panel(npz, "0" * 64, allow_synthetic=True)
    with pytest.raises(ValueError, match="dev_end < oos_start"):
        load_compact_panel(npz, digest, dev_end="2022-06-09", allow_synthetic=True)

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
        load_compact_panel(bad_npz, allow_synthetic=True)

    # Inverted OHLC must fail closed.
    inv_prices = prices.copy()
    inv_prices[0, 0, 5] = [100.0, 99.0, 101.0, 100.0, 100.0]
    inv_npz = tmp_path / "inverted.npz"
    _write_npz(
        inv_npz, dates=dates, symbols=symbols, max_bars=max_bars, open_px=open_px, prices=inv_prices, volumes=volumes
    )
    with pytest.raises(ValueError, match="inconsistent reconstructed OHLC"):
        load_compact_panel(inv_npz, allow_synthetic=True)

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
        load_compact_panel(neg_npz, allow_synthetic=True)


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
    panel = load_compact_panel(npz, digest, allow_synthetic=True)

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
    panel = load_compact_panel(npz, digest, allow_synthetic=True)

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
        load_compact_panel(climax_npz, c_digest, allow_synthetic=True),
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


def test_dynamic_1m_panel_and_causality_verifier_and_cli(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
) -> None:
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
    panel = load_compact_panel(npz_1m, digest, allow_synthetic=True)
    assert panel.bar_minutes == 1

    rules = DriftCompressionBreakoutRules()
    signal_fn = make_drift_compression_signal(rules)
    causality = verify_one_slot_causality(panel, signal_fn, cuts=[(0, 35), (0, 100), (1, 35)])
    assert causality["passed"] is True

    # CLI end-to-end invocation via an unsealed synthetic catalog entry (no CLI bypass flag).
    monkeypatch.setitem(
        one_slot_replay._CATALOG_BY_SHA256,
        digest,
        ("synthetic-dev-1m", Entry(PREFIX + "test/synthetic_1m.npz", digest, "synthetic", "2022-01-01", "2022-12-31")),
    )
    dcb_main([str(npz_1m), "--sha256", digest, "--include-trades", "--verify-causality"])
    payload = json.loads(capsys.readouterr().out)
    assert payload["dataset_sha256"] == digest
    assert payload["causality_check"]["passed"] is True
    assert payload["totals"]["priced_trades_count"] == 1
    assert payload["sessions"][0]["trades"][0]["exit_reason"] == "EXIT_TAKE_PROFIT"


def test_attribution_diagnostics_and_per_session_target_counts() -> None:
    dates = ("2021-12-30", "2022-06-13")
    prices = np.full((2, 2, 78, 5), np.nan, dtype=np.float32)
    volumes = np.full((2, 2, 78), np.nan, dtype=np.float32)
    for t in range(2):
        for n in range(2):
            _fill_base_5m(prices, volumes, t, n)
    # Day 0: AAPL enters bar 7 (10:05 ET) at 100, hits target 103.50 at bar 8
    prices[0, 0, 7] = [100.0, 100.5, 99.7, 100.2, 100.1]
    prices[0, 0, 8] = [100.2, 104.0, 100.1, 103.8, 102.0]
    # Day 1: AMZN enters bar 20 (11:10 ET) at 100, stops out at 99.50 at bar 21
    prices[1, 1, 20] = [100.0, 100.3, 99.6, 100.1, 100.0]
    prices[1, 1, 21] = [100.0, 100.1, 99.4, 99.5, 99.7]

    panel = CompactPanel(
        dates=dates,
        symbols=("AAPL", "AMZN"),
        max_bars=np.full(2, 78, dtype=np.int32),
        open_px=np.full((2, 2), 100.0, dtype=np.float32),
        ohlcvw=prices,
        volume=volumes,
        eligible_mask=np.ones((2, 2), dtype=bool),
        bar_minutes=5,
        sha256="b" * 64,
    )

    def sig(view: SessionView) -> list[SignalProposal]:
        if view.day_index == 0 and view.bar_index == 6:
            return [SignalProposal(symbol_index=0, side=1, stop_price=99.6, target_price=103.5, score=2.0)]
        if view.day_index == 1 and view.bar_index == 19:
            return [SignalProposal(symbol_index=1, side=1, stop_price=99.5, target_price=102.0, score=2.0)]
        return []

    rep = run_one_slot_replay(panel, sig, strategy_name="attr_test", rules_hash="h", include_trades=True)
    totals = rep["totals"]
    assert totals["priced_trades_count"] == 2
    assert totals["active_sessions"] == 2
    assert set(totals["by_exit_reason"].keys()) == {"EXIT_STOP_LOSS", "EXIT_TAKE_PROFIT"}
    assert set(totals["by_symbol"].keys()) == {"AAPL", "AMZN"}
    assert set(totals["by_year"].keys()) == {"2021", "2022"}
    assert sum(v["count"] for v in totals["by_entry_hour"].values()) == 2
    assert totals["gross_bps_per_rt"] == pytest.approx(
        10_000.0 * totals["gross_usd"] / (totals["turnover_usd"] / 2.0), abs=1e-3
    )
    assert totals["sessions_ge_500_by_stress_bps"]["1"] == 1
    assert totals["sessions_ge_1000_by_stress_bps"]["1"] == 0
    assert totals["best_session_net_by_stress_bps"]["1"] > 500.0
    assert totals["worst_session_net_by_stress_bps"]["1"] < 0.0
    assert totals["top_5_session_gross_usd"] == pytest.approx(totals["gross_usd"], abs=1e-5)


def test_causal_breakeven_trailing_stop_eod_hold_and_max_session_trades() -> None:
    prices = np.full((1, 2, 78, 5), np.nan, dtype=np.float32)
    volumes = np.full((1, 2, 78), np.nan, dtype=np.float32)
    for n in range(2):
        _fill_base_5m(prices, volumes, 0, n)

    # Setup: entry at bar 7 open=100.0, initial stop=99.0 (1R=1.0), target=106.0
    # Bar 8 closes at 101.2 (>=1.0R) with high=101.8 (>=1.5R) -> arms trailing stop to 101.8 - 1.25 = 100.55 for bar 9+
    prices[0, 0, 7] = [100.0, 100.4, 99.5, 100.2, 100.0]
    prices[0, 0, 8] = [100.2, 101.8, 100.1, 101.2, 101.0]
    # Bar 9 touches low=100.50 <= 100.55 -> exits EXIT_TRAILING_STOP at 100.55!
    prices[0, 0, 9] = [101.2, 101.4, 100.50, 100.8, 100.9]
    # Bar 20 fires a second trigger -> must be blocked by max_trades_per_session=1
    panel = CompactPanel(
        dates=("2022-06-13",),
        symbols=("AAPL", "AMZN"),
        max_bars=np.full(1, 78, dtype=np.int32),
        open_px=np.full((1, 2), 100.0, dtype=np.float32),
        ohlcvw=prices,
        volume=volumes,
        eligible_mask=np.ones((1, 2), dtype=bool),
        bar_minutes=5,
        sha256="c" * 64,
    )

    def sig_two(view: SessionView) -> list[SignalProposal]:
        if view.bar_index == 6:
            return [SignalProposal(symbol_index=0, side=1, stop_price=99.0, target_price=106.0, score=2.0)]
        if view.bar_index == 20:
            return [SignalProposal(symbol_index=1, side=1, stop_price=99.0, target_price=106.0, score=2.0)]
        return []

    cfg = OneSlotReplayConfig(
        max_hold_minutes=None,
        max_trades_per_session=1,
        breakeven_r_multiple=1.0,
        trailing_arm_r_multiple=1.5,
        trailing_offset_r_multiple=1.25,
    )
    rep = run_one_slot_replay(panel, sig_two, cfg, strategy_name="trail", rules_hash="h", include_trades=True)
    trade = rep["sessions"][0]["trades"][0]
    assert trade["exit_reason"] == "EXIT_TRAILING_STOP"
    assert trade["exit_bar"] == 9
    assert trade["exit_price"] == pytest.approx(100.55, abs=1e-4)
    assert rep["totals"]["reason_counts"]["MAX_SESSION_TRADES_REACHED"] == 1

    # Same-bar causality check: bar 8 rallies to 101.8 AND plunges to 98.9 on the same bar ->
    # trailing stop MUST NOT retroactively protect bar 8; initial stop 99.0 triggers!
    p_rev = prices.copy()
    p_rev[0, 0, 8] = [100.2, 101.8, 98.9, 99.2, 100.0]
    panel_rev = CompactPanel(
        dates=("2022-06-13",),
        symbols=("AAPL", "AMZN"),
        max_bars=np.full(1, 78, dtype=np.int32),
        open_px=np.full((1, 2), 100.0, dtype=np.float32),
        ohlcvw=p_rev,
        volume=volumes,
        eligible_mask=np.ones((1, 2), dtype=bool),
        bar_minutes=5,
        sha256="d" * 64,
    )
    rep_rev = run_one_slot_replay(panel_rev, sig_two, cfg, strategy_name="trail", rules_hash="h", include_trades=True)
    assert rep_rev["sessions"][0]["trades"][0]["exit_reason"] == "EXIT_STOP_LOSS"
    assert rep_rev["sessions"][0]["trades"][0]["exit_price"] == 99.0

    # EOD hold check with max_hold_minutes=None: holds far past 45m (9 bars) to bar 77 hard flat
    p_eod = prices.copy()
    for b in range(7, 78):
        p_eod[0, 0, b] = [100.0, 100.4, 99.6, 100.2, 100.1]
    panel_eod = CompactPanel(
        dates=("2022-06-13",),
        symbols=("AAPL", "AMZN"),
        max_bars=np.full(1, 78, dtype=np.int32),
        open_px=np.full((1, 2), 100.0, dtype=np.float32),
        ohlcvw=p_eod,
        volume=volumes,
        eligible_mask=np.ones((1, 2), dtype=bool),
        bar_minutes=5,
        sha256="e" * 64,
    )
    rep_eod = run_one_slot_replay(panel_eod, sig_two, cfg, strategy_name="eod", rules_hash="h", include_trades=True)
    t_eod = rep_eod["sessions"][0]["trades"][0]
    assert t_eod["exit_reason"] == "EXIT_INTRADAY_HARD_FLAT"
    assert t_eod["exit_bar"] == 77
    assert t_eod["hold_bars"] == 70


def test_session_drift_leader_v2_baselines_causality_and_cli(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
) -> None:
    from datetime import date, timedelta

    from bayn_research.intraday.session_drift_leader import (
        SessionDriftLeaderRules,
        default_session_drift_config,
        make_session_drift_leader_signal,
    )
    from bayn_research.intraday.session_drift_leader import (
        main as sdl_main,
    )

    # 18 weekday sessions ending 2022-06-13 (includes pre-cutover META dates < 2022-06-09)
    dates: list[str] = []
    cur = date(2022, 5, 19)
    while len(dates) < 18:
        if cur.weekday() < 5:
            dates.append(cur.isoformat())
        cur += timedelta(days=1)
    assert dates[0] < META_ISSUER_CUTOVER < dates[-1]

    t_len = len(dates)
    symbols = ["META", "SPY"]
    max_bars = [78] * t_len
    open_px = np.full((t_len, 2), 100.0, dtype=np.float32)
    prices = np.full((t_len, 2, 78, 5), np.nan, dtype=np.float32)
    volumes = np.full((t_len, 2, 78), np.nan, dtype=np.float32)

    for t in range(t_len):
        _fill_base_5m(prices, volumes, t, 0, vol=10_000.0)
        _fill_tape_5m(prices, volumes, t, 1, ret_from_open=0.002)

    # On final day (2022-06-13), META has only 2 eligible prior days (<10), so add AAPL too!
    symbols = ["AAPL", "META", "SPY"]
    open_px = np.full((t_len, 3), 100.0, dtype=np.float32)
    prices = np.full((t_len, 3, 78, 5), np.nan, dtype=np.float32)
    volumes = np.full((t_len, 3, 78), np.nan, dtype=np.float32)
    for t in range(t_len):
        _fill_base_5m(prices, volumes, t, 0, vol=10_000.0)
        _fill_base_5m(prices, volumes, t, 1, vol=10_000.0)
        _fill_tape_5m(prices, volumes, t, 2, ret_from_open=0.002)

    # Catalyst day t_len - 1 on AAPL: OR30 vol = 2.5x normal, OR30 return = +100 bps, pullback hold >= mid,
    # fresh session-high breakout at bar 8, then strong drift triggering trailing stop!
    d = t_len - 1
    for b in range(6):
        o = 100.0 + b * 0.15
        h = o + 0.30
        l_p = max(99.8, o - 0.10)
        c = o + 0.25 if b < 5 else 101.0
        prices[d, 0, b] = [o, max(h, c), l_p, c, (max(h, c) + l_p + c) / 3.0]
        volumes[d, 0, b] = 25_000.0
    # Bars 6..7 consolidate above OR30 mid (~100.52)
    prices[d, 0, 6] = [101.0, 101.10, 100.75, 100.90, 100.92]
    volumes[d, 0, 6] = 12_000.0
    prices[d, 0, 7] = [100.90, 101.15, 100.80, 101.05, 101.00]
    volumes[d, 0, 7] = 12_000.0
    # Bar 8 breaks fresh session high (>101.15) cleanly with high close location
    prices[d, 0, 8] = [101.05, 101.55, 101.00, 101.50, 101.35]
    volumes[d, 0, 8] = 20_000.0
    # Entry bar 9 open=101.50, stop=99.80 clamped to max 180bps (~1.70 -> stop=99.80, 1R=1.70, 4R=108.30)
    prices[d, 0, 9] = [101.50, 102.20, 101.30, 102.00, 101.80]
    # Bar 10 rallies to 104.30 (>=1.5R -> arms trail at 104.30 - 1.25*1.70 = 102.175)
    prices[d, 0, 10] = [102.00, 104.30, 101.90, 103.80, 103.30]
    # Bar 11 pulls back to 102.00 -> exits EXIT_TRAILING_STOP at ~102.175
    prices[d, 0, 11] = [103.80, 103.90, 102.00, 102.30, 102.70]
    # Put identical catalyst on META on d (only 2 eligible prior days < 10 -> MUST NOT fire!)
    prices[d, 1] = prices[d, 0]
    volumes[d, 1] = volumes[d, 0]

    npz = tmp_path / "sdl_v2.npz"
    digest = _write_npz(
        npz, dates=dates, symbols=symbols, max_bars=max_bars, open_px=open_px, prices=prices, volumes=volumes
    )
    panel = load_compact_panel(npz, digest, allow_synthetic=True)
    rules = SessionDriftLeaderRules()
    cfg = default_session_drift_config()
    assert cfg.max_hold_minutes == 45

    causality = verify_one_slot_causality(
        panel,
        config=cfg,
        cuts=[(d, 8), (5, 8)],
        signal_factory=lambda p: make_session_drift_leader_signal(p, rules),
    )
    assert causality["passed"] is True

    monkeypatch.setitem(
        one_slot_replay._CATALOG_BY_SHA256,
        digest,
        ("synthetic-dev-5m", Entry(PREFIX + "test/synthetic_5m.npz", digest, "synthetic", "2022-01-01", "2022-12-31")),
    )
    sdl_main([str(npz), "--sha256", digest, "--include-trades", "--verify-causality"])
    payload = json.loads(capsys.readouterr().out)
    assert payload["strategy_name"] == "bayn.intraday.session-drift-leader.v2"
    assert payload["hold_mode"] == "PAPER_COMPARABLE_45M"
    assert payload["config"]["max_hold_minutes"] == 45
    assert payload["causality_check"]["passed"] is True
    assert payload["totals"]["priced_trades_count"] == 1
    assert payload["sessions"][-1]["trades"][0]["symbol"] == "AAPL"
    assert payload["sessions"][-1]["trades"][0]["exit_reason"] == "EXIT_TRAILING_STOP"
    assert payload["totals"]["by_exit_reason"]["EXIT_TRAILING_STOP"]["count"] == 1
    assert payload["totals"]["gross_usd"] > 0.0

    # Opt-in EOD diagnostic mode disables the 45m comparable cap and labels output explicitly.
    sdl_main([str(npz), "--sha256", digest, "--eod-diagnostic"])
    eod_payload = json.loads(capsys.readouterr().out)
    assert eod_payload["hold_mode"] == "EOD_DIAGNOSTIC_ONLY"
    assert eod_payload["config"]["max_hold_minutes"] is None


def test_catalog_authority_rejects_unlisted_sealed_and_renamed_before_deserialize(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from bayn_research.intraday.session_drift_leader import main as sdl_main

    dates = ["2022-06-13"]
    symbols = ["AAPL", "SPY"]
    max_bars = [78]
    open_px = np.full((1, 2), 100.0, dtype=np.float32)
    prices = np.full((1, 2, 78, 5), np.nan, dtype=np.float32)
    volumes = np.full((1, 2, 78), np.nan, dtype=np.float32)
    _fill_base_5m(prices, volumes, 0, 0)
    _fill_tape_5m(prices, volumes, 0, 1)
    valid_npz = tmp_path / "unlisted.npz"
    valid_digest = _write_npz(
        valid_npz, dates=dates, symbols=symbols, max_bars=max_bars, open_px=open_px, prices=prices, volumes=volumes
    )
    renamed_file = tmp_path / "renamed_dev.npz"
    renamed_file.write_bytes(b"not-an-npz-sealed-standin")
    renamed_digest = hashlib.sha256(renamed_file.read_bytes()).hexdigest()
    nonexistent = tmp_path / "does_not_exist.npz"

    sealed_names = (
        "core-5m-2023-2025",
        "core-5m-2026",
        "fresh-5m-2019-2024",
        "core-5m-2017-2018",
        "w13-parity",
    )

    def forbid_load(*args: object, **kwargs: object) -> None:
        raise AssertionError("np.load must not be called before catalog authorization succeeds")

    # Verify positive path first before patching np.load.
    monkeypatch.setitem(
        one_slot_replay._CATALOG_BY_SHA256,
        valid_digest,
        (
            "synthetic-dev",
            Entry(PREFIX + "test/synthetic_dev.npz", valid_digest, "synthetic", "2022-01-01", "2022-12-31"),
        ),
    )
    authorized = load_compact_panel(valid_npz, valid_digest)
    assert authorized.catalog_name == "synthetic-dev"
    monkeypatch.delitem(one_slot_replay._CATALOG_BY_SHA256, valid_digest, raising=False)

    monkeypatch.setattr(np, "load", forbid_load)

    # 1) Missing digest on loader and both CLIs.
    with pytest.raises(PermissionError, match="lowercase 64-hex"):
        load_compact_panel(valid_npz)
    with pytest.raises(PermissionError, match="lowercase 64-hex"):
        load_compact_panel(valid_npz, valid_digest.upper())
    with pytest.raises(SystemExit):
        dcb_main([str(valid_npz)])
    with pytest.raises(SystemExit):
        sdl_main([str(valid_npz)])

    # 2) Removed/disallowed CLI bypass flags must be rejected.
    with pytest.raises(SystemExit):
        dcb_main([str(valid_npz), "--sha256", valid_digest, "--dev-end", "2022-01-01"])
    with pytest.raises(SystemExit):
        dcb_main([str(valid_npz), "--sha256", valid_digest, "--allow-synthetic"])
    with pytest.raises(SystemExit):
        sdl_main([str(valid_npz), "--sha256", valid_digest, "--dev-end", "2022-01-01"])
    with pytest.raises(SystemExit):
        sdl_main([str(valid_npz), "--sha256", valid_digest, "--max-hold-minutes", "120"])
    with pytest.raises(SystemExit):
        sdl_main([str(valid_npz), "--sha256", valid_digest, "--allow-synthetic"])

    # 3) Unknown digest matching real NPZ bytes must fail closed.
    with pytest.raises(PermissionError, match="not registered"):
        load_compact_panel(valid_npz, valid_digest)

    # 4) Sealed/mixed catalog digests rejected before I/O.
    for name in sealed_names:
        entry = CATALOG[name]
        assert entry.sealed is True
        with pytest.raises(PermissionError, match="sealed or mixed"):
            load_compact_panel(nonexistent, entry.sha256)
        with pytest.raises(PermissionError, match="sealed or mixed"):
            load_compact_panel(nonexistent, entry.sha256, allow_synthetic=True)

    # 5) dev_end forbidden on catalog discovery loads before I/O.
    dev_digest = CATALOG["core-5m-2019-2022"].sha256
    with pytest.raises(PermissionError, match="dev_end"):
        load_compact_panel(nonexistent, dev_digest, dev_end="2022-01-01")

    # 6) Renamed input claiming unsealed DEV digest fails SHA-256 verification before np.load.
    with pytest.raises(ValueError, match="SHA-256 mismatch"):
        load_compact_panel(renamed_file, dev_digest)

    # 7) Renamed sealed object opened under allow_synthetic=True with expected_sha256=None fails before np.load.
    monkeypatch.setitem(
        one_slot_replay._CATALOG_BY_SHA256,
        renamed_digest,
        (
            "synthetic-sealed",
            Entry(PREFIX + "test/sealed.npz", renamed_digest, "synthetic", "2023-01-01", "2025-12-31"),
        ),
    )
    with pytest.raises(PermissionError, match="sealed or mixed"):
        load_compact_panel(renamed_file, allow_synthetic=True)


def test_missing_hold_bar_with_resumed_prices_invalidates_trade_and_blocks_subsequent_entries() -> None:
    def make_panel(prices: np.ndarray, volumes: np.ndarray, dates: tuple[str, ...]) -> CompactPanel:
        t_len, n_len = prices.shape[0], prices.shape[1]
        return CompactPanel(
            dates=dates,
            symbols=("AAPL", "AMZN"),
            max_bars=np.full(t_len, 78, dtype=np.int32),
            open_px=np.full((t_len, n_len), 100.0, dtype=np.float32),
            ohlcvw=prices.astype(np.float32),
            volume=volumes.astype(np.float32),
            eligible_mask=np.ones((t_len, n_len), dtype=bool),
            bar_minutes=5,
            sha256="f" * 64,
        )

    def blank(t_len: int) -> tuple[np.ndarray, np.ndarray]:
        p = np.full((t_len, 2, 78, 5), np.nan, dtype=np.float32)
        v = np.full((t_len, 2, 78), np.nan, dtype=np.float32)
        for t in range(t_len):
            for n in range(2):
                _fill_base_5m(p, v, t, n)
        return p, v

    # 1) Mid-hold missing bar (bar 8) followed by resumed target bar (bar 9),
    #    with subsequent AMZN proposals on bars 8 and 12, plus a clean Day 1 trade on AAPL.
    p1, v1 = blank(2)
    p1[0, 0, 7] = [100.0, 100.4, 99.6, 100.2, 100.0]
    p1[0, 0, 8] = np.nan
    v1[0, 0, 8] = np.nan
    p1[0, 0, 9] = [100.2, 104.0, 100.1, 103.8, 102.0]
    p1[1, 0, 7] = [100.0, 100.4, 99.6, 100.2, 100.0]
    p1[1, 0, 8] = [100.2, 104.0, 100.1, 103.8, 102.0]

    def sig_mid_gap(view: SessionView) -> list[SignalProposal]:
        if view.day_index == 0:
            if view.bar_index == 6:
                return [SignalProposal(symbol_index=0, side=1, stop_price=99.0, target_price=103.5, score=2.0)]
            if view.bar_index in (8, 12):
                return [SignalProposal(symbol_index=1, side=1, stop_price=99.0, target_price=103.5, score=2.0)]
        elif view.day_index == 1 and view.bar_index == 6:
            return [SignalProposal(symbol_index=0, side=1, stop_price=99.0, target_price=103.5, score=2.0)]
        return []

    panel_mid = make_panel(p1, v1, ("2022-06-13", "2022-06-14"))
    rep_mid = run_one_slot_replay(panel_mid, sig_mid_gap, strategy_name="gap", rules_hash="h", include_trades=True)
    day0, day1 = rep_mid["sessions"]
    assert day0["complete_net_available"] is False
    assert day0["priced_trades_count"] == 0
    assert day0["unpriced_exits_count"] == 1
    assert day0["gross_usd"] is None
    assert day0["net_by_stress_bps"] is None
    assert len(day0["trades"]) == 1
    gap_trade = day0["trades"][0]
    assert gap_trade["symbol"] == "AAPL"
    assert gap_trade["exit_bar"] is None
    assert gap_trade["exit_price"] is None
    assert gap_trade["gross_usd"] is None
    assert gap_trade["exit_reason"] == "UNPRICED_MISSING_HOLD_BAR"
    assert gap_trade["missing_bars_during_hold"] == 1
    assert day0["reason_counts"]["HOLD_MISSING_BAR_GAP"] == 1
    assert day0["reason_counts"]["UNKNOWN_SLOT_OCCUPANCY_AFTER_HOLD_GAP"] == 2

    # Session isolation: Day 1 remains complete and priced.
    assert day1["complete_net_available"] is True
    assert day1["priced_trades_count"] == 1
    assert day1["gross_usd"] > 0.0

    totals = rep_mid["totals"]
    assert totals["complete_net_available"] is False
    assert totals["unpriced_exits_count"] == 1
    assert totals["priced_trades_count"] == 1
    assert totals["gross_usd"] is None
    assert totals["net_by_stress_bps"] is None
    assert totals["mean_daily_net_by_stress_bps"] is None
    assert totals["by_year"]["2022"]["complete_net_available"] is False
    assert totals["by_year"]["2022"]["gross_usd"] is None

    with pytest.raises(ValueError, match="missing hold bar 8"):
        run_one_slot_replay(
            panel_mid,
            sig_mid_gap,
            OneSlotReplayConfig(strict_unpriced_exit=True),
            strategy_name="gap",
            rules_hash="h",
        )

    # 2) Missing deadline bar (bar 16 under 45m max hold) followed by valid bars 17..77.
    p2, v2 = blank(1)
    for b in range(7, 16):
        p2[0, 0, b] = [100.0, 100.4, 99.6, 100.2, 100.0]
    p2[0, 0, 16] = np.nan
    v2[0, 0, 16] = np.nan

    def sig_deadline_gap(view: SessionView) -> list[SignalProposal]:
        if view.bar_index == 6:
            return [SignalProposal(symbol_index=0, side=1, stop_price=99.0, target_price=103.5, score=2.0)]
        return []

    panel_dl = make_panel(p2, v2, ("2022-06-13",))
    rep_dl = run_one_slot_replay(
        panel_dl, sig_deadline_gap, strategy_name="dl_gap", rules_hash="h", include_trades=True
    )
    assert rep_dl["totals"]["complete_net_available"] is False
    assert rep_dl["sessions"][0]["trades"][0]["exit_reason"] == "UNPRICED_MISSING_HOLD_BAR"
    assert rep_dl["sessions"][0]["trades"][0]["exit_price"] is None
    with pytest.raises(ValueError, match="missing hold bar 16"):
        run_one_slot_replay(
            panel_dl,
            sig_deadline_gap,
            OneSlotReplayConfig(strict_unpriced_exit=True),
            strategy_name="dl_gap",
            rules_hash="h",
        )

    # 3) Clean earlier trade on AAPL (bars 7..8), second trade on AMZN hits gap-and-resume (bar 13 NaN, bar 14 target),
    #    third candidate on AAPL at bar 20 is blocked because slot occupancy is unknown.
    p3, v3 = blank(1)
    p3[0, 0, 7] = [100.0, 100.4, 99.6, 100.2, 100.0]
    p3[0, 0, 8] = [100.2, 104.0, 100.1, 103.8, 102.0]
    p3[0, 1, 12] = [100.0, 100.4, 99.6, 100.2, 100.0]
    p3[0, 1, 13] = np.nan
    v3[0, 1, 13] = np.nan
    p3[0, 1, 14] = [100.2, 104.0, 100.1, 103.8, 102.0]

    def sig_mixed(view: SessionView) -> list[SignalProposal]:
        if view.bar_index == 6:
            return [SignalProposal(symbol_index=0, side=1, stop_price=99.0, target_price=103.5, score=2.0)]
        if view.bar_index == 11:
            return [SignalProposal(symbol_index=1, side=1, stop_price=99.0, target_price=103.5, score=2.0)]
        if view.bar_index == 20:
            return [SignalProposal(symbol_index=0, side=1, stop_price=99.0, target_price=103.5, score=2.0)]
        return []

    panel_mixed = make_panel(p3, v3, ("2022-06-13",))
    rep_mixed = run_one_slot_replay(panel_mixed, sig_mixed, strategy_name="mixed", rules_hash="h", include_trades=True)
    sess = rep_mixed["sessions"][0]
    assert sess["complete_net_available"] is False
    assert sess["priced_trades_count"] == 1
    assert sess["unpriced_exits_count"] == 1
    assert sess["gross_usd"] is None
    assert sess["net_by_stress_bps"] is None
    assert sess["priced_only_gross_usd"] > 0.0
    assert len(sess["trades"]) == 2
    assert sess["trades"][1]["exit_reason"] == "UNPRICED_MISSING_HOLD_BAR"
    assert sess["reason_counts"]["UNKNOWN_SLOT_OCCUPANCY_AFTER_HOLD_GAP"] == 1


def test_exit_chronology_long_short_deadline_exact_touch_trailing_and_gaps() -> None:
    def run_case(
        *,
        side: int,
        stop: float,
        target: float,
        bar_ohlc: list[float],
        entry_bar: int = 7,
        exit_bar: int = 8,
        cfg: OneSlotReplayConfig | None = None,
        arm_bar_ohlc: list[float] | None = None,
    ) -> dict:
        p = np.full((1, 2, 78, 5), np.nan, dtype=np.float32)
        v = np.full((1, 2, 78), np.nan, dtype=np.float32)
        for n in range(2):
            _fill_base_5m(p, v, 0, n)
        p[0, 0, entry_bar] = [100.0, 100.4, 99.6, 100.2 if side == 1 else 99.8, 100.0]
        if arm_bar_ohlc is not None:
            p[0, 0, entry_bar + 1] = [*arm_bar_ohlc, arm_bar_ohlc[3]]
        p[0, 0, exit_bar] = [*bar_ohlc, bar_ohlc[3]]
        panel = CompactPanel(
            dates=("2022-06-13",),
            symbols=("AAPL", "AMZN"),
            max_bars=np.full(1, 78, dtype=np.int32),
            open_px=np.full((1, 2), 100.0, dtype=np.float32),
            ohlcvw=p,
            volume=v,
            eligible_mask=np.ones((1, 2), dtype=bool),
            bar_minutes=5,
            sha256="1" * 64,
        )

        def sig(view: SessionView) -> list[SignalProposal]:
            if view.bar_index == entry_bar - 1:
                return [SignalProposal(symbol_index=0, side=side, stop_price=stop, target_price=target, score=1.0)]
            return []

        rep = run_one_slot_replay(panel, sig, cfg, strategy_name="chron", rules_hash="h", include_trades=True)
        assert rep["totals"]["complete_net_available"] is True
        return rep["sessions"][0]["trades"][0]

    # 1) LONG target-crossing open + stop touch (review #4990617078 exact example)
    t = run_case(side=1, stop=99.0, target=102.0, bar_ohlc=[103.0, 104.0, 98.0, 100.0])
    assert (t["exit_reason"], t["exit_price"], t["adverse_same_bar_collision"], t["gap_through_stop"]) == (
        "EXIT_TAKE_PROFIT",
        102.0,
        False,
        False,
    )

    # 2) SHORT mirrored target-crossing open + stop touch
    t = run_case(side=-1, stop=101.0, target=98.0, bar_ohlc=[97.0, 102.0, 96.0, 100.0])
    assert (t["exit_reason"], t["exit_price"], t["adverse_same_bar_collision"], t["gap_through_stop"]) == (
        "EXIT_TAKE_PROFIT",
        98.0,
        False,
        False,
    )

    # 3) Exact-touch target at open + stop touch (LONG & SHORT)
    t = run_case(side=1, stop=99.0, target=102.0, bar_ohlc=[102.0, 103.0, 98.0, 99.0])
    assert (t["exit_reason"], t["exit_price"], t["adverse_same_bar_collision"], t["gap_through_stop"]) == (
        "EXIT_TAKE_PROFIT",
        102.0,
        False,
        False,
    )
    t = run_case(side=-1, stop=101.0, target=98.0, bar_ohlc=[98.0, 102.0, 97.0, 101.0])
    assert (t["exit_reason"], t["exit_price"], t["adverse_same_bar_collision"], t["gap_through_stop"]) == (
        "EXIT_TAKE_PROFIT",
        98.0,
        False,
        False,
    )

    # 4) Stop gap at open + intrabar target touch (LONG & SHORT)
    t = run_case(side=1, stop=99.0, target=102.0, bar_ohlc=[98.0, 104.0, 97.0, 103.0])
    assert (t["exit_reason"], t["exit_price"], t["adverse_same_bar_collision"], t["gap_through_stop"]) == (
        "EXIT_STOP_GAP_LOSS",
        98.0,
        False,
        True,
    )
    t = run_case(side=-1, stop=101.0, target=98.0, bar_ohlc=[102.0, 103.0, 97.0, 98.0])
    assert (t["exit_reason"], t["exit_price"], t["adverse_same_bar_collision"], t["gap_through_stop"]) == (
        "EXIT_STOP_GAP_LOSS",
        102.0,
        False,
        True,
    )

    # 5) Exact-touch stop at open + intrabar target touch (LONG & SHORT)
    t = run_case(side=1, stop=99.0, target=102.0, bar_ohlc=[99.0, 104.0, 98.0, 103.0])
    assert (t["exit_reason"], t["exit_price"], t["adverse_same_bar_collision"], t["gap_through_stop"]) == (
        "EXIT_STOP_LOSS",
        99.0,
        False,
        False,
    )
    t = run_case(side=-1, stop=101.0, target=98.0, bar_ohlc=[101.0, 102.0, 97.0, 98.0])
    assert (t["exit_reason"], t["exit_price"], t["adverse_same_bar_collision"], t["gap_through_stop"]) == (
        "EXIT_STOP_LOSS",
        101.0,
        False,
        False,
    )

    # 6) Genuinely unobservable intrabar collision (open strictly inside bracket)
    t = run_case(side=1, stop=99.0, target=102.0, bar_ohlc=[100.5, 103.0, 98.5, 101.0])
    assert (t["exit_reason"], t["exit_price"], t["adverse_same_bar_collision"], t["gap_through_stop"]) == (
        "EXIT_ADVERSE_SAME_BAR_COLLISION",
        99.0,
        True,
        False,
    )
    t = run_case(side=-1, stop=101.0, target=98.0, bar_ohlc=[99.5, 102.0, 97.0, 99.0])
    assert (t["exit_reason"], t["exit_price"], t["adverse_same_bar_collision"], t["gap_through_stop"]) == (
        "EXIT_ADVERSE_SAME_BAR_COLLISION",
        101.0,
        True,
        False,
    )

    # 7) Deadline bar (max_hold_minutes=5 -> deadline_bar=8 on 5m panel)
    dl_cfg = OneSlotReplayConfig(max_hold_minutes=5)
    for ohlc in ([103.0, 104.0, 98.0, 100.0], [102.0, 103.0, 98.0, 99.0]):
        t = run_case(side=1, stop=99.0, target=102.0, bar_ohlc=ohlc, cfg=dl_cfg)
        assert (t["exit_reason"], t["exit_price"]) == ("EXIT_TAKE_PROFIT", 102.0)
    for ohlc in ([97.0, 102.0, 96.0, 100.0], [98.0, 102.0, 97.0, 101.0]):
        t = run_case(side=-1, stop=101.0, target=98.0, bar_ohlc=ohlc, cfg=dl_cfg)
        assert (t["exit_reason"], t["exit_price"]) == ("EXIT_TAKE_PROFIT", 98.0)

    t = run_case(side=1, stop=99.0, target=102.0, bar_ohlc=[98.0, 103.0, 97.5, 101.0], cfg=dl_cfg)
    assert (t["exit_reason"], t["exit_price"], t["gap_through_stop"]) == ("EXIT_STOP_GAP_LOSS", 98.0, True)
    t = run_case(side=1, stop=99.0, target=102.0, bar_ohlc=[99.0, 103.0, 98.0, 101.0], cfg=dl_cfg)
    assert (t["exit_reason"], t["exit_price"], t["gap_through_stop"]) == ("EXIT_STOP_LOSS", 99.0, False)
    t = run_case(side=1, stop=99.0, target=102.0, bar_ohlc=[100.5, 103.0, 98.0, 101.0], cfg=dl_cfg)
    assert (t["exit_reason"], t["exit_price"]) == ("EXIT_MAX_HOLD", 100.5)
    t = run_case(side=-1, stop=101.0, target=98.0, bar_ohlc=[102.0, 102.5, 97.0, 99.0], cfg=dl_cfg)
    assert (t["exit_reason"], t["exit_price"], t["gap_through_stop"]) == ("EXIT_STOP_GAP_LOSS", 102.0, True)
    t = run_case(side=-1, stop=101.0, target=98.0, bar_ohlc=[101.0, 102.0, 97.0, 99.0], cfg=dl_cfg)
    assert (t["exit_reason"], t["exit_price"], t["gap_through_stop"]) == ("EXIT_STOP_LOSS", 101.0, False)
    t = run_case(side=-1, stop=101.0, target=98.0, bar_ohlc=[99.5, 102.0, 97.0, 99.0], cfg=dl_cfg)
    assert (t["exit_reason"], t["exit_price"]) == ("EXIT_MAX_HOLD", 99.5)

    # 8) Trailing stop chronology: LONG arm=1.5R (high 101.8 -> trail 100.55); SHORT mirror (low 98.2 -> trail 99.45).
    trail_cfg = OneSlotReplayConfig(
        max_hold_minutes=None,
        breakeven_r_multiple=1.0,
        trailing_arm_r_multiple=1.5,
        trailing_offset_r_multiple=1.25,
    )
    trail_dl_cfg = OneSlotReplayConfig(
        max_hold_minutes=10,
        breakeven_r_multiple=1.0,
        trailing_arm_r_multiple=1.5,
        trailing_offset_r_multiple=1.25,
    )
    long_arm = [100.2, 101.8, 100.1, 101.2]
    short_arm = [99.8, 99.9, 98.2, 98.8]

    # LONG trailing cases
    t = run_case(
        side=1,
        stop=99.0,
        target=106.0,
        bar_ohlc=[100.2, 107.0, 100.0, 106.5],
        exit_bar=9,
        cfg=trail_cfg,
        arm_bar_ohlc=long_arm,
    )
    assert (t["exit_reason"], round(t["exit_price"], 4), t["gap_through_stop"], t["adverse_same_bar_collision"]) == (
        "EXIT_TRAILING_STOP_GAP",
        100.2,
        True,
        False,
    )
    t = run_case(
        side=1,
        stop=99.0,
        target=106.0,
        bar_ohlc=[100.55, 107.0, 100.0, 106.5],
        exit_bar=9,
        cfg=trail_cfg,
        arm_bar_ohlc=long_arm,
    )
    assert (t["exit_reason"], round(t["exit_price"], 4), t["gap_through_stop"], t["adverse_same_bar_collision"]) == (
        "EXIT_TRAILING_STOP",
        100.55,
        False,
        False,
    )
    t = run_case(
        side=1,
        stop=99.0,
        target=106.0,
        bar_ohlc=[107.0, 108.0, 100.0, 101.0],
        exit_bar=9,
        cfg=trail_cfg,
        arm_bar_ohlc=long_arm,
    )
    assert (t["exit_reason"], t["exit_price"], t["adverse_same_bar_collision"]) == ("EXIT_TAKE_PROFIT", 106.0, False)
    t = run_case(
        side=1,
        stop=99.0,
        target=106.0,
        bar_ohlc=[102.0, 107.0, 100.0, 101.0],
        exit_bar=9,
        cfg=trail_cfg,
        arm_bar_ohlc=long_arm,
    )
    assert (t["exit_reason"], round(t["exit_price"], 4), t["adverse_same_bar_collision"]) == (
        "EXIT_ADVERSE_SAME_BAR_COLLISION",
        100.55,
        True,
    )
    # Deadline bar with armed trailing stop
    t = run_case(
        side=1,
        stop=99.0,
        target=106.0,
        bar_ohlc=[100.2, 107.0, 100.0, 106.5],
        exit_bar=9,
        cfg=trail_dl_cfg,
        arm_bar_ohlc=long_arm,
    )
    assert (t["exit_reason"], round(t["exit_price"], 4)) == ("EXIT_TRAILING_STOP_GAP", 100.2)
    t = run_case(
        side=1,
        stop=99.0,
        target=106.0,
        bar_ohlc=[100.55, 107.0, 100.0, 106.5],
        exit_bar=9,
        cfg=trail_dl_cfg,
        arm_bar_ohlc=long_arm,
    )
    assert (t["exit_reason"], round(t["exit_price"], 4)) == ("EXIT_TRAILING_STOP", 100.55)
    t = run_case(
        side=1,
        stop=99.0,
        target=106.0,
        bar_ohlc=[107.0, 108.0, 100.0, 101.0],
        exit_bar=9,
        cfg=trail_dl_cfg,
        arm_bar_ohlc=long_arm,
    )
    assert (t["exit_reason"], t["exit_price"]) == ("EXIT_TAKE_PROFIT", 106.0)

    # SHORT mirrored trailing cases
    t = run_case(
        side=-1,
        stop=101.0,
        target=94.0,
        bar_ohlc=[99.8, 100.0, 93.0, 93.5],
        exit_bar=9,
        cfg=trail_cfg,
        arm_bar_ohlc=short_arm,
    )
    assert (t["exit_reason"], round(t["exit_price"], 4), t["gap_through_stop"], t["adverse_same_bar_collision"]) == (
        "EXIT_TRAILING_STOP_GAP",
        99.8,
        True,
        False,
    )
    t = run_case(
        side=-1,
        stop=101.0,
        target=94.0,
        bar_ohlc=[99.45, 100.0, 93.0, 93.5],
        exit_bar=9,
        cfg=trail_cfg,
        arm_bar_ohlc=short_arm,
    )
    assert (t["exit_reason"], round(t["exit_price"], 4), t["gap_through_stop"], t["adverse_same_bar_collision"]) == (
        "EXIT_TRAILING_STOP",
        99.45,
        False,
        False,
    )
    t = run_case(
        side=-1,
        stop=101.0,
        target=94.0,
        bar_ohlc=[93.0, 100.0, 92.0, 99.0],
        exit_bar=9,
        cfg=trail_cfg,
        arm_bar_ohlc=short_arm,
    )
    assert (t["exit_reason"], t["exit_price"], t["adverse_same_bar_collision"]) == ("EXIT_TAKE_PROFIT", 94.0, False)
    t = run_case(
        side=-1,
        stop=101.0,
        target=94.0,
        bar_ohlc=[98.0, 100.0, 93.0, 99.0],
        exit_bar=9,
        cfg=trail_cfg,
        arm_bar_ohlc=short_arm,
    )
    assert (t["exit_reason"], round(t["exit_price"], 4), t["adverse_same_bar_collision"]) == (
        "EXIT_ADVERSE_SAME_BAR_COLLISION",
        99.45,
        True,
    )
