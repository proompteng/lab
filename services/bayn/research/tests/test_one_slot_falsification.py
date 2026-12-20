"""Synthetic validation suite for v50 protective mechanics, causal friction, and 1m falsification."""

from __future__ import annotations

import hashlib
import json
from pathlib import Path

import numpy as np
import pytest

from bayn_research.harness._storage import PREFIX
from bayn_research.harness.catalog import Entry
from bayn_research.intraday import one_slot_falsification as falsif
from bayn_research.intraday import one_slot_replay
from bayn_research.intraday.one_slot_replay import (
    CompactPanel,
    OneSlotReplayConfig,
    SessionView,
    SignalProposal,
    load_compact_panel,
    run_one_slot_replay,
    v50_protective_replay_config,
    verify_one_slot_causality,
)


def _make_panel(
    prices: np.ndarray,
    volumes: np.ndarray,
    *,
    symbols: tuple[str, ...] = ("TSLA", "AAPL"),
    dates: tuple[str, ...] = ("2022-06-13",),
    bar_minutes: int = 5,
    max_bars: list[int] | None = None,
    catalog_name: str | None = "synthetic",
) -> CompactPanel:
    t_len, n_len, b_len, _ = prices.shape
    mb = np.full(t_len, b_len, dtype=np.int32) if max_bars is None else np.asarray(max_bars, dtype=np.int32)
    open_px = prices[:, :, 0, 0].astype(np.float32)
    eligible = np.ones((t_len, n_len), dtype=bool)
    p = prices.astype(np.float32).copy()
    v = volumes.astype(np.float32).copy()
    open_px.setflags(write=False)
    p.setflags(write=False)
    v.setflags(write=False)
    mb.setflags(write=False)
    eligible.setflags(write=False)
    return CompactPanel(
        dates=dates,
        symbols=symbols,
        max_bars=mb,
        open_px=open_px,
        ohlcvw=p,
        volume=v,
        eligible_mask=eligible,
        bar_minutes=bar_minutes,
        sha256="a" * 64,
        catalog_name=catalog_name,
    )


def _write_npz(
    path: Path,
    *,
    dates: list[str],
    symbols: list[str],
    max_bars: list[int],
    prices: np.ndarray,
    volumes: np.ndarray,
) -> str:
    b_len = prices.shape[2]
    open_px = np.nan_to_num(prices[:, :, 0, 0], nan=100.0).astype(np.float32)
    closed = np.arange(b_len)[None, :] >= np.asarray(max_bars)[:, None]
    rel = prices.astype(np.float32) / open_px[..., None, None] - np.float32(1.0)
    rel = np.where(closed[:, None, :, None], np.nan, rel).astype(np.float16)
    log1p_vol = np.where(closed[:, None, :], np.nan, np.log1p(np.maximum(volumes, 0.0))).astype(np.float16)
    np.savez(
        path,
        dates=np.asarray(dates, dtype="U10"),
        symbols=np.asarray(symbols, dtype="U"),
        max_bars=np.asarray(max_bars, dtype=np.int16),
        open_px=open_px,
        rel_ohlcvw=rel,
        log1p_vol=log1p_vol,
    )
    return hashlib.sha256(path.read_bytes()).hexdigest()


def _flat_bars(
    t_len: int, n_len: int, b_len: int, price: float = 100.0, vol: float = 10_000.0
) -> tuple[np.ndarray, np.ndarray]:
    prices = np.zeros((t_len, n_len, b_len, 5), dtype=np.float32)
    prices[..., :] = price
    volumes = np.full((t_len, n_len, b_len), vol, dtype=np.float32)
    return prices, volumes


def _single_shot_signal(
    decision_bar: int,
    *,
    symbol_index: int = 0,
    side: int = 1,
    stop_price: float = 99.0,
    target_price: float = 103.0,
    max_hold_bars: int | None = 9,
):
    def sig(view: SessionView) -> list[SignalProposal]:
        if view.bar_index != decision_bar:
            return []
        return [
            SignalProposal(
                symbol_index=symbol_index,
                side=side,  # type: ignore[arg-type]
                stop_price=stop_price,
                target_price=target_price,
                score=100.0,
                max_hold_bars=max_hold_bars,
                tag="test_shot",
            )
        ]

    return sig


def test_default_config_backwards_compatible_and_v50_preset_matches_policy() -> None:
    cfg = OneSlotReplayConfig()
    assert cfg.entry_delay_bars == 0
    assert cfg.sizing_basis == "entry_open"
    assert cfg.entry_limit_slippage_bps is None
    assert cfg.breakeven_trigger_bps is None
    assert cfg.protective_stop_limit_collar_bps is None
    assert cfg.truncated_window_panel is False
    assert cfg.exclude_sessions == ()

    v50 = v50_protective_replay_config()
    assert v50.max_notional_usd == 18_554.68
    assert v50.max_stop_risk_usd == 166.99
    assert v50.max_hold_minutes == 45
    assert v50.sizing_basis == "causal_decision_conservative"
    assert v50.entry_limit_slippage_bps == 5.0
    assert v50.min_effective_stop_bps == 15.0
    assert v50.breakeven_trigger_bps == 30.0
    assert v50.breakeven_offset_bps == 5.0
    assert v50.breakeven_min_market_separation_usd == 0.01
    assert v50.price_tick_size_usd == 0.01
    assert v50.protective_stop_limit_collar_bps == 5.0
    assert v50.protective_stop_limit_mode == "resting_limit"
    assert v50.post_stop_cooldown_minutes == 15


def test_catalog_cadence_auto_infers_1m_and_rejects_mismatch(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    p1, v1 = _flat_bars(1, 1, 120, 100.0)
    npz_1m = tmp_path / "open1m.npz"
    d1 = _write_npz(npz_1m, dates=["2022-06-13"], symbols=["TSLA"], max_bars=[120], prices=p1, volumes=v1)
    monkeypatch.setitem(
        one_slot_replay._CATALOG_BY_SHA256,
        d1,
        ("syn-open-1m", Entry(PREFIX + "syn/open1m.npz", d1, "open-1m", "2022-01-01", "2022-12-31")),
    )
    loaded = load_compact_panel(npz_1m, d1)
    assert loaded.bar_minutes == 1
    with pytest.raises(ValueError, match="mismatches catalog family 'open-1m'"):
        load_compact_panel(npz_1m, d1, bar_minutes=5)

    p5, v5 = _flat_bars(1, 1, 78, 100.0)
    npz_5m = tmp_path / "core5m.npz"
    d5 = _write_npz(npz_5m, dates=["2022-06-13"], symbols=["TSLA"], max_bars=[78], prices=p5, volumes=v5)
    monkeypatch.setitem(
        one_slot_replay._CATALOG_BY_SHA256,
        d5,
        ("syn-core-5m", Entry(PREFIX + "syn/core5m.npz", d5, "core-5m", "2022-01-01", "2022-12-31")),
    )
    assert load_compact_panel(npz_5m, d5).bar_minutes == 5
    with pytest.raises(ValueError, match="mismatches catalog family 'core-5m'"):
        load_compact_panel(npz_5m, d5, bar_minutes=1)


def test_exact_v50_be30_long_short_min_separation_retrace_and_sealed_target() -> None:
    # LONG: entry=100.00 (bar 4), triggers +30bp MFE (high=100.35), target_stop=100.05 (penny UP).
    # Entry bar closes at 100.055 (< 100.06 = target_stop + $0.01) -> BE30_RETRACE_DEFERRED!
    # Under hold_existing_stop, bar 5 closes at 100.20 (>= 100.06) -> arms BE30 for bar 6!
    # Bar 6 drops to 100.04 -> exits EXIT_TRAILING_STOP at 100.05!
    prices, vols = _flat_bars(1, 1, 78, 100.0)
    prices[0, 0, 4] = [100.0, 100.35, 99.95, 100.055, 100.1]
    prices[0, 0, 5] = [100.05, 100.25, 99.90, 100.20, 100.1]  # survives because BE30 was deferred on bar 4!
    prices[0, 0, 6] = [100.18, 100.20, 100.04, 100.04, 100.1]
    panel = _make_panel(prices, vols, symbols=("TSLA",))
    sig = _single_shot_signal(3, stop_price=99.0, target_price=103.0)

    cfg_hold = v50_protective_replay_config(
        entry_limit_slippage_bps=None,
        min_effective_stop_bps=None,
        protective_stop_limit_collar_bps=None,
    )
    rep_hold = run_one_slot_replay(panel, sig, cfg_hold, strategy_name="be30", rules_hash="r", include_trades=True)
    tr = rep_hold["sessions"][0]["trades"][0]
    assert tr["exit_bar"] == 6
    assert tr["exit_price"] == pytest.approx(100.05)
    assert tr["exit_reason"] == "EXIT_TRAILING_STOP"
    assert rep_hold["totals"]["reason_counts"]["BE30_RETRACE_DEFERRED"] == 1
    assert rep_hold["totals"]["reason_counts"]["BE30_ARMED"] == 1

    # Under immediate_exit_next_open, bar 4 retrace queues EXIT_BE30_RETRACE_CLOSE at bar 5 open (100.05).
    cfg_retrace = v50_protective_replay_config(
        breakeven_on_retrace="immediate_exit_next_open",
        entry_limit_slippage_bps=None,
        min_effective_stop_bps=None,
        protective_stop_limit_collar_bps=None,
    )
    rep_ret = run_one_slot_replay(
        panel, sig, cfg_retrace, strategy_name="be30_ret", rules_hash="r", include_trades=True
    )
    tr_ret = rep_ret["sessions"][0]["trades"][0]
    assert tr_ret["exit_bar"] == 5
    assert tr_ret["exit_price"] == pytest.approx(100.05)
    assert tr_ret["exit_reason"] == "EXIT_BE30_RETRACE_CLOSE"

    # SHORT symmetric BE30: entry=100.00, low=99.65 (35bp favorable), close=99.80 -> stop=99.95.
    sp, sv = _flat_bars(1, 1, 78, 100.0)
    sp[0, 0, 4] = [100.0, 100.05, 99.65, 99.80, 99.8]
    sp[0, 0, 5] = [99.82, 99.96, 99.80, 99.96, 99.9]
    s_rep = run_one_slot_replay(
        _make_panel(sp, sv, symbols=("TSLA",)),
        _single_shot_signal(3, side=-1, stop_price=101.0, target_price=97.0),
        cfg_hold,
        strategy_name="be30_short",
        rules_hash="r",
        include_trades=True,
    )
    s_tr = s_rep["sessions"][0]["trades"][0]
    assert s_tr["exit_bar"] == 5
    assert s_tr["exit_price"] == pytest.approx(99.95)
    assert s_tr["exit_reason"] == "EXIT_TRAILING_STOP"

    # SEALED_TARGET guard: stop=99.96 (RR=1.375), target=100.055 (< 100.05 + 0.01) blocks arming BE30.
    tp_p, tp_v = _flat_bars(1, 1, 78, 100.0)
    tp_p[0, 0, 4] = [100.0, 100.35, 99.98, 100.04, 100.1]
    tp_rep = run_one_slot_replay(
        _make_panel(tp_p, tp_v, symbols=("TSLA",)),
        _single_shot_signal(3, stop_price=99.96, target_price=100.055),
        cfg_hold,
        strategy_name="sealed",
        rules_hash="r",
    )
    assert tp_rep["totals"]["reason_counts"]["BE30_SEALED_TARGET"] == 9
    assert tp_rep["totals"]["reason_counts"].get("BE30_ARMED", 0) == 0


def test_causal_fixed_bps_trailing_stop_long_and_short() -> None:
    # LONG: entry=100, bar 4 peaks 101.00 (+100bp >= 50bp arm), closes 100.90 -> trail=100.50 (-50bp offset).
    # Bar 5 dips to 100.45 -> EXIT_TRAILING_STOP at 100.50.
    p, v = _flat_bars(1, 1, 78, 100.0)
    p[0, 0, 4] = [100.0, 101.0, 99.9, 100.9, 100.5]
    p[0, 0, 5] = [100.8, 100.85, 100.45, 100.5, 100.6]
    cfg = OneSlotReplayConfig(trailing_arm_bps=50.0, trailing_offset_bps=50.0, price_tick_size_usd=0.01)
    rep = run_one_slot_replay(
        _make_panel(p, v, symbols=("TSLA",)),
        _single_shot_signal(3, stop_price=99.0, target_price=105.0),
        cfg,
        strategy_name="trail_l",
        rules_hash="r",
        include_trades=True,
    )
    tr = rep["sessions"][0]["trades"][0]
    assert tr["exit_reason"] == "EXIT_TRAILING_STOP"
    assert tr["exit_price"] == pytest.approx(100.50)

    # SHORT symmetric: entry=100, low=99.00, close=99.10 -> trail=99.50.
    sp, sv = _flat_bars(1, 1, 78, 100.0)
    sp[0, 0, 4] = [100.0, 100.1, 99.0, 99.1, 99.5]
    sp[0, 0, 5] = [99.2, 99.55, 99.15, 99.5, 99.3]
    s_rep = run_one_slot_replay(
        _make_panel(sp, sv, symbols=("TSLA",)),
        _single_shot_signal(3, side=-1, stop_price=101.0, target_price=95.0),
        cfg,
        strategy_name="trail_s",
        rules_hash="r",
        include_trades=True,
    )
    s_tr = s_rep["sessions"][0]["trades"][0]
    assert s_tr["exit_reason"] == "EXIT_TRAILING_STOP"
    assert s_tr["exit_price"] == pytest.approx(99.50)


def test_causal_decision_sizing_prevents_dip_share_inflation_and_risk_breach() -> None:
    # Decision bar 3 close=100.0, stop=99.0 (planned stop=$1.00).
    # Delayed entry bar 5 dips to open=99.50 (eff_stop=$0.50).
    # Legacy entry_open inflates shares from 166 to 333 (double!); causal_decision_conservative caps at 166.
    p, v = _flat_bars(1, 1, 78, 100.0)
    p[0, 0, 5] = [99.50, 100.20, 99.40, 100.00, 99.80]
    panel = _make_panel(p, v, symbols=("TSLA",))
    sig = _single_shot_signal(3, stop_price=99.0, target_price=103.0)

    legacy = run_one_slot_replay(
        panel,
        sig,
        OneSlotReplayConfig(
            max_notional_usd=50_000.0, max_stop_risk_usd=166.99, entry_delay_bars=1, sizing_basis="entry_open"
        ),
        strategy_name="legacy",
        rules_hash="r",
        include_trades=True,
    )
    causal = run_one_slot_replay(
        panel,
        sig,
        OneSlotReplayConfig(
            max_notional_usd=50_000.0,
            max_stop_risk_usd=166.99,
            entry_delay_bars=1,
            sizing_basis="causal_decision_conservative",
        ),
        strategy_name="causal",
        rules_hash="r",
        include_trades=True,
    )
    assert legacy["sessions"][0]["trades"][0]["shares"] == 333
    assert causal["sessions"][0]["trades"][0]["shares"] == 166
    assert causal["sessions"][0]["trades"][0]["planned_stop_risk_usd"] <= 166.99


def test_entry_delay_blocks_inflight_overlap_respects_cutoff_and_is_causal() -> None:
    p, v = _flat_bars(2, 2, 78, 100.0)

    # Emit proposal at bar 3 (symbol 0 -> target entry 5) and bar 4 (symbol 1 -> blocked while in flight).
    # Also emit at bar 64 (entry 66 >= 66 cutoff with delay=1 -> rejected LAST_HOUR_NO_NEW_ENTRY).
    def sig(view: SessionView) -> list[SignalProposal]:
        if view.bar_index == 3:
            c = float(view.close[0, 3])
            return [SignalProposal(0, 1, c * 0.99, c * 1.03, 10.0, max_hold_bars=9)]
        if view.bar_index == 4:
            c = float(view.close[1, 4])
            return [SignalProposal(1, 1, c * 0.99, c * 1.03, 20.0, max_hold_bars=9)]
        if view.bar_index == 64:
            c = float(view.close[1, 64])
            return [SignalProposal(1, 1, c * 0.99, c * 1.03, 5.0, max_hold_bars=9)]
        return []

    panel = _make_panel(p, v, symbols=("TSLA", "AAPL"), dates=("2022-06-13", "2022-06-14"))
    cfg = v50_protective_replay_config(entry_delay_bars=1, allowed_symbols=("TSLA", "AAPL"))
    rep = run_one_slot_replay(panel, sig, cfg, strategy_name="delay", rules_hash="r", include_trades=True)
    assert rep["sessions"][0]["trades"][0]["entry_bar"] == 5
    assert rep["sessions"][0]["trades"][0]["symbol"] == "TSLA"
    assert rep["sessions"][0]["reason_counts"]["MAX_OPEN_POSITIONS_REACHED"] == 1
    assert rep["sessions"][0]["reason_counts"]["LAST_HOUR_NO_NEW_ENTRY"] == 1
    assert verify_one_slot_causality(panel, sig, cfg)["passed"] is True


def test_entry_limit_quote_drift_min_stop_and_adverse_fill_modes() -> None:
    p, v = _flat_bars(1, 1, 78, 100.0)
    # Bar 4 opens at 100.08 (+8bp vs bar 3 close 100.00) -> exceeds 5bp entry limit!
    p[0, 0, 4] = [100.08, 100.20, 99.95, 100.10, 100.08]
    panel = _make_panel(p, v, symbols=("TSLA",))
    sig = _single_shot_signal(3, stop_price=99.0, target_price=103.0)

    r_lim = run_one_slot_replay(
        panel,
        sig,
        OneSlotReplayConfig(entry_limit_slippage_bps=5.0, price_tick_size_usd=0.01),
        strategy_name="lim",
        rules_hash="r",
    )
    assert r_lim["totals"]["priced_trades_count"] == 0
    assert r_lim["totals"]["reason_counts"]["ENTRY_LIMIT_EXCEEDED_AT_OPEN"] == 1

    r_drift = run_one_slot_replay(
        panel,
        sig,
        OneSlotReplayConfig(entry_quote_drift_cap_bps=5.0),
        strategy_name="drift",
        rules_hash="r",
    )
    assert r_drift["totals"]["reason_counts"]["ENTRY_QUOTE_DRIFT_EXCEEDED"] == 1

    # Min effective stop 15bp rejects stop at 99.90 (10bp away).
    p2, v2 = _flat_bars(1, 1, 78, 100.0)
    r_tight = run_one_slot_replay(
        _make_panel(p2, v2, symbols=("TSLA",)),
        _single_shot_signal(3, stop_price=99.90, target_price=103.0),
        OneSlotReplayConfig(min_effective_stop_bps=15.0),
        strategy_name="tight",
        rules_hash="r",
    )
    assert r_tight["totals"]["reason_counts"]["ENTRY_EFFECTIVE_STOP_TOO_TIGHT"] == 1

    # Adverse fill modes: bar 4 [100.0, 100.4, 99.9, 100.1] -> mid=100.2, extreme=100.4.
    p3, v3 = _flat_bars(1, 1, 78, 100.0)
    p3[0, 0, 4] = [100.0, 100.4, 99.9, 100.1, 100.1]
    panel3 = _make_panel(p3, v3, symbols=("TSLA",))
    r_mid = run_one_slot_replay(
        panel3,
        sig,
        OneSlotReplayConfig(entry_fill_mode="adverse_bar_mid"),
        strategy_name="mid",
        rules_hash="r",
        include_trades=True,
    )
    r_ext = run_one_slot_replay(
        panel3,
        sig,
        OneSlotReplayConfig(entry_fill_mode="adverse_bar_extreme"),
        strategy_name="ext",
        rules_hash="r",
        include_trades=True,
    )
    assert r_mid["sessions"][0]["trades"][0]["entry_price"] == pytest.approx(100.2)
    assert r_ext["sessions"][0]["trades"][0]["entry_price"] == pytest.approx(100.4)


def test_protective_stop_limit_collar_audit_and_resting_limit_exposure() -> None:
    # Stop=99.00, collar=5bp -> stop_limit=98.96 (UP quantized).
    # Bar 5 gaps down to open=98.50, high=98.80 (does NOT recover to 98.96).
    # Bar 6 opens at 98.00, high=98.20 (worse loss exposed!).
    # Bar 7 recovers to open=99.10 -> fills resting limit at 98.96 (capped, no windfall).
    p, v = _flat_bars(1, 1, 78, 100.0)
    p[0, 0, 5] = [98.50, 98.80, 98.20, 98.40, 98.50]
    p[0, 0, 6] = [98.00, 98.20, 97.80, 98.00, 98.00]
    p[0, 0, 7] = [99.10, 99.20, 98.90, 99.00, 99.00]
    panel = _make_panel(p, v, symbols=("TSLA",))
    sig = _single_shot_signal(3, stop_price=99.0, target_price=103.0)

    r_audit = run_one_slot_replay(
        panel,
        sig,
        OneSlotReplayConfig(
            protective_stop_limit_collar_bps=5.0, protective_stop_limit_mode="audit_only", price_tick_size_usd=0.01
        ),
        strategy_name="audit",
        rules_hash="r",
        include_trades=True,
    )
    assert r_audit["totals"]["reason_counts"]["STOP_LIMIT_GAP_COLLAR_BREACH"] == 1
    assert r_audit["sessions"][0]["trades"][0]["exit_bar"] == 5
    assert r_audit["sessions"][0]["trades"][0]["exit_price"] == pytest.approx(98.50)

    r_rest = run_one_slot_replay(
        panel,
        sig,
        OneSlotReplayConfig(
            protective_stop_limit_collar_bps=5.0, protective_stop_limit_mode="resting_limit", price_tick_size_usd=0.01
        ),
        strategy_name="rest",
        rules_hash="r",
        include_trades=True,
    )
    tr = r_rest["sessions"][0]["trades"][0]
    assert r_rest["totals"]["reason_counts"]["STOP_LIMIT_GAP_COLLAR_BREACH"] == 1
    assert r_rest["totals"]["reason_counts"]["STOP_LIMIT_GAP_UNFILLED_EXPOSED"] == 2
    assert tr["exit_bar"] == 7
    assert tr["exit_reason"] == "EXIT_STOP_LIMIT_FILL"
    assert tr["exit_price"] == pytest.approx(98.96)


def test_post_stop_cooldown_blocks_after_stop_but_not_after_target() -> None:
    # Stop exit on bar 5 -> blocks bar 6 (1 bar = 5m < 15m post_stop_cooldown_minutes).
    p, v = _flat_bars(1, 1, 78, 100.0)
    p[0, 0, 5] = [100.0, 100.0, 98.5, 98.8, 99.0]

    def sig(view: SessionView) -> list[SignalProposal]:
        if view.bar_index in (3, 6):
            return [SignalProposal(0, 1, 99.0, 103.0, 10.0, max_hold_bars=9)]
        return []

    cfg = OneSlotReplayConfig(trigger_cooldown_minutes=0, post_exit_cooldown_minutes=0, post_stop_cooldown_minutes=15)
    r_stop = run_one_slot_replay(_make_panel(p, v, symbols=("TSLA",)), sig, cfg, strategy_name="cd_s", rules_hash="r")
    assert r_stop["totals"]["priced_trades_count"] == 1
    assert r_stop["totals"]["reason_counts"]["POST_STOP_SYMBOL_COOLDOWN"] == 1

    # Target exit on bar 5 -> bar 6 IS allowed!
    p2, v2 = _flat_bars(1, 1, 78, 100.0)
    p2[0, 0, 5] = [100.0, 103.5, 99.8, 103.0, 102.0]
    r_tgt = run_one_slot_replay(_make_panel(p2, v2, symbols=("TSLA",)), sig, cfg, strategy_name="cd_t", rules_hash="r")
    assert r_tgt["totals"]["priced_trades_count"] == 2
    assert r_tgt["totals"]["reason_counts"].get("POST_STOP_SYMBOL_COOLDOWN", 0) == 0


def test_truncated_window_panel_and_exclude_sessions_fail_closed() -> None:
    p, v = _flat_bars(2, 1, 120, 100.0)
    panel = _make_panel(p, v, symbols=("TSLA",), dates=("2022-06-13", "2022-06-14"), bar_minutes=1)
    # Entry at minute 100 -> 45m deadline = 145 > 119 -> MUST record UNPRICED_TRUNCATED_PANEL_COVERAGE!
    cfg = OneSlotReplayConfig(
        max_hold_minutes=45,
        no_new_entry_last_minutes=5,
        truncated_window_panel=True,
        exclude_sessions=("2022-06-14",),
        allowed_symbols=("TSLA",),
    )
    rep = run_one_slot_replay(
        panel,
        _single_shot_signal(99, max_hold_bars=45),
        cfg,
        strategy_name="trunc",
        rules_hash="r",
        include_trades=True,
    )
    assert rep["totals"]["skipped_early_close_sessions"] == 1
    assert rep["skipped_sessions"][0]["reason"] == "EXCLUDED_SESSION"
    assert rep["totals"]["complete_net_available"] is False
    assert rep["totals"]["unpriced_exits_count"] == 1
    assert rep["totals"]["net_by_stress_bps"] is None
    assert rep["sessions"][0]["trades"][0]["exit_reason"] == "UNPRICED_TRUNCATED_PANEL_COVERAGE"


def test_end_to_end_falsification_1m_cross_resolution_overlay_cli_and_readback(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    # Build synthetic 5m (2 days, 3 symbols: TSLA, NVDA, AAPL) and 1m (2 days, TSLA & NVDA only -> AAPL unsupported!)
    dates = ["2020-03-17", "2022-06-14"]
    p5, v5 = _flat_bars(2, 3, 78, 100.0)
    # Day 0 TSLA entry bar 4 (m=20): 5m bar hides BE30 whipsaw (closes high at 101.00, target at 103 on bar 6)
    p5[0, 0, 4] = [100.0, 100.50, 99.90, 100.40, 100.20]
    p5[0, 0, 5] = [100.40, 101.20, 100.30, 101.00, 100.80]
    p5[0, 0, 6] = [101.00, 103.50, 100.80, 103.00, 102.00]
    # Day 1 AAPL entry bar 4 (unsupported in 1m)
    p5[1, 2, 4] = [100.0, 100.20, 99.90, 100.10, 100.05]

    p1, v1 = _flat_bars(2, 2, 120, 100.0)
    # On 1m day 0 TSLA: m=20 rallies to 100.40 (arms BE30 @ 100.05), m=21 whipsaws down to 100.00 -> BE30 STOP!
    p1[0, 0, 20] = [100.0, 100.40, 99.95, 100.35, 100.20]
    p1[0, 0, 21] = [100.30, 100.32, 99.98, 100.00, 100.10]

    npz5 = tmp_path / "syn5m.npz"
    npz1 = tmp_path / "syn1m.npz"
    d5 = _write_npz(npz5, dates=dates, symbols=["TSLA", "NVDA", "AAPL"], max_bars=[78, 78], prices=p5, volumes=v5)
    d1 = _write_npz(npz1, dates=dates, symbols=["TSLA", "NVDA"], max_bars=[120, 120], prices=p1, volumes=v1)
    monkeypatch.setitem(
        one_slot_replay._CATALOG_BY_SHA256,
        d5,
        ("syn-5m", Entry(PREFIX + "syn/5m.npz", d5, "core-5m", "2020-01-01", "2022-12-31")),
    )
    monkeypatch.setitem(
        one_slot_replay._CATALOG_BY_SHA256,
        d1,
        ("syn-1m", Entry(PREFIX + "syn/1m.npz", d1, "open-1m", "2020-01-01", "2022-12-31")),
    )

    sig_file = tmp_path / "syn_sig.py"
    sig_file.write_text(
        "from dataclasses import dataclass\n"
        "from bayn_research.intraday.one_slot_replay import SignalProposal\n"
        "@dataclass(frozen=True)\n"
        "class Cfg:\n"
        "    schema_version: str = 'syn.test.v1'\n"
        "DEFAULT_CONFIG = Cfg()\n"
        "RULES_HASH = 'deadbeef'\n"
        "def make_sig(config=None):\n"
        "    def fn(view):\n"
        "        if view.session_date == '2020-03-17' and view.bar_index == 3 and 0 in view.tradable_indices:\n"
        "            c = float(view.close[0, 3])\n"
        "            return [SignalProposal(0, 1, c * 0.99, c * 1.03, 10.0, max_hold_bars=9)]\n"
        "        if view.session_date == '2022-06-14' and view.bar_index == 3 and 2 in view.tradable_indices:\n"
        "            c = float(view.close[2, 3])\n"
        "            return [SignalProposal(2, 1, c * 0.99, c * 1.03, 10.0, max_hold_bars=9)]\n"
        "        return []\n"
        "    return fn\n",
        encoding="utf-8",
    )

    out_dir = tmp_path / "out_private"
    falsif.main(
        [
            str(npz5),
            "--sha256",
            d5,
            "--open-1m",
            str(npz1),
            "--open-1m-sha256",
            d1,
            "--signal-file",
            str(sig_file),
            "--signal-factory",
            "make_sig",
            "--output-dir",
            str(out_dir),
        ]
    )
    report = json.loads((out_dir / "shockproof-falsification-report.json").read_text(encoding="utf-8"))
    assert report["execution_authority"] == "none"
    assert report["signal_source"]["source_kind"] == "external_file_overlay"
    assert report["causality_checks"]["baseline_5m_v50_sizing"]["passed"] is True
    assert report["causality_checks"]["v50_full_latency_plus_1bar_5m"]["passed"] is True

    v1_rep = report["open_1m_validation"]
    assert v1_rep["baseline_trade_coverage_buckets"]["COVERED_FULL_45M"]["count"] == 1
    assert v1_rep["baseline_trade_coverage_buckets"]["UNSUPPORTED_SYMBOL"]["count"] == 1
    assert v1_rep["paired_trade_audit"]["1m_be30_hold_0m"]["be30_armed_count"] == 1
    assert v1_rep["paired_trade_audit"]["1m_be30_hold_0m"]["target_killed_vs_5m_count"] == 1
    assert (out_dir / "SHA256SUMS.txt").is_file()

    # Writing inside Git checkout must be refused.
    in_repo_dir = Path(__file__).resolve().parent / "_forbidden_out"
    with pytest.raises(PermissionError, match="inside Git checkout"):
        falsif._write_verified_outputs(in_repo_dir, {"x.txt": b"nope"})

    # Corrupt readback detection must raise RuntimeError.
    orig_write = Path.write_bytes

    def corrupt_write(self: Path, data: bytes) -> int:
        return orig_write(self, data + b"X") if self.name == "bad.txt" else orig_write(self, data)

    monkeypatch.setattr(Path, "write_bytes", corrupt_write)
    with pytest.raises(RuntimeError, match="SHA-256 readback mismatch"):
        falsif._write_verified_outputs(tmp_path / "corrupt_out", {"bad.txt": b"ok"})


def test_first_collar_breach_on_deadline_bar_flattens_immediately() -> None:
    # LONG: entry=bar 4, max_hold_bars=6 -> deadline=bar 10, stop=99.00, collar=5bp -> stop_limit=98.96.
    cfg = OneSlotReplayConfig(
        protective_stop_limit_collar_bps=5.0,
        protective_stop_limit_mode="resting_limit",
        price_tick_size_usd=0.01,
    )
    sig_l = _single_shot_signal(3, stop_price=99.0, target_price=103.0, max_hold_bars=6)
    for bar10 in ([98.0, 98.5, 97.0, 98.0, 98.0], [98.0, 99.5, 97.0, 99.2, 98.5]):
        p, v = _flat_bars(1, 1, 78, 100.0)
        p[0, 0, 10] = bar10
        rep = run_one_slot_replay(
            _make_panel(p, v, symbols=("TSLA",)),
            sig_l,
            cfg,
            strategy_name="collar_dl_l",
            rules_hash="r",
            include_trades=True,
        )
        tr = rep["sessions"][0]["trades"][0]
        assert tr["exit_bar"] == 10
        assert tr["exit_price"] == pytest.approx(98.0)
        assert tr["exit_reason"] == "EXIT_MAX_HOLD_AFTER_UNFILLED_STOP_LIMIT"
        assert rep["totals"]["reason_counts"]["STOP_LIMIT_GAP_COLLAR_BREACH"] == 1
        assert rep["totals"]["reason_counts"].get("STOP_LIMIT_GAP_UNFILLED_EXPOSED", 0) == 0

    # Symmetric SHORT: stop=101.00, collar=5bp -> stop_limit=101.05; bar 10 opens at 102.00 (no/with recovery).
    sig_s = _single_shot_signal(3, side=-1, stop_price=101.0, target_price=97.0, max_hold_bars=6)
    for bar10 in ([102.0, 103.0, 101.5, 102.0, 102.0], [102.0, 103.0, 100.5, 100.8, 101.5]):
        p, v = _flat_bars(1, 1, 78, 100.0)
        p[0, 0, 10] = bar10
        rep = run_one_slot_replay(
            _make_panel(p, v, symbols=("TSLA",)),
            sig_s,
            cfg,
            strategy_name="collar_dl_s",
            rules_hash="r",
            include_trades=True,
        )
        tr = rep["sessions"][0]["trades"][0]
        assert tr["exit_bar"] == 10
        assert tr["exit_price"] == pytest.approx(102.0)
        assert tr["exit_reason"] == "EXIT_MAX_HOLD_AFTER_UNFILLED_STOP_LIMIT"
        assert rep["totals"]["reason_counts"]["STOP_LIMIT_GAP_COLLAR_BREACH"] == 1
        assert rep["totals"]["reason_counts"].get("STOP_LIMIT_GAP_UNFILLED_EXPOSED", 0) == 0


def test_entry_limit_rounding_matches_intent_pricing_boundaries() -> None:
    # Matches deriveExecutionIntentPricing (intent-pricing.ts:85-90): buy DOWN, sell UP.
    cfg = OneSlotReplayConfig(entry_limit_slippage_bps=5.0, price_tick_size_usd=0.01)

    # LONG: 100.01 * 1.0005 = 100.060005 -> DOWN to 100.06 (accepts 100.06, rejects 100.07).
    for open_p, expected_trades in ((100.06, 1), (100.07, 0)):
        p, v = _flat_bars(1, 1, 78, 100.01)
        p[0, 0, 4] = [open_p, open_p + 0.10, open_p - 0.10, open_p, open_p]
        rep = run_one_slot_replay(
            _make_panel(p, v, symbols=("TSLA",)),
            _single_shot_signal(3, side=1, stop_price=99.0, target_price=103.0),
            cfg,
            strategy_name="lim_rnd_l",
            rules_hash="r",
        )
        assert rep["totals"]["priced_trades_count"] == expected_trades
        if expected_trades == 0:
            assert rep["totals"]["reason_counts"]["ENTRY_LIMIT_EXCEEDED_AT_OPEN"] == 1

    # SHORT: 100.01 * 0.9995 = 99.959995 -> UP to 99.96 (accepts 99.96, rejects 99.95).
    for open_p, expected_trades in ((99.96, 1), (99.95, 0)):
        p, v = _flat_bars(1, 1, 78, 100.01)
        p[0, 0, 4] = [open_p, open_p + 0.10, open_p - 0.10, open_p, open_p]
        rep = run_one_slot_replay(
            _make_panel(p, v, symbols=("TSLA",)),
            _single_shot_signal(3, side=-1, stop_price=101.0, target_price=97.0),
            cfg,
            strategy_name="lim_rnd_s",
            rules_hash="r",
        )
        assert rep["totals"]["priced_trades_count"] == expected_trades
        if expected_trades == 0:
            assert rep["totals"]["reason_counts"]["ENTRY_LIMIT_EXCEEDED_AT_OPEN"] == 1


def test_post_stop_cooldown_is_scoped_by_symbol_and_side() -> None:
    cfg = OneSlotReplayConfig(
        trigger_cooldown_minutes=0,
        post_exit_cooldown_minutes=0,
        post_stop_cooldown_minutes=15,
        max_trades_per_symbol_per_session=4,
    )

    # LONG stop on bar 5 -> blocks LONG at bar 6 (5m < 15m), allows SHORT reversal at bar 6.
    p_l, v_l = _flat_bars(1, 1, 78, 100.0)
    p_l[0, 0, 5] = [100.0, 100.0, 98.5, 99.9, 99.0]

    def sig_long_then_short(view: SessionView) -> list[SignalProposal]:
        if view.bar_index == 3:
            return [SignalProposal(0, 1, 99.0, 103.0, 10.0, max_hold_bars=9)]
        if view.bar_index == 6:
            return [SignalProposal(0, -1, 101.0, 97.0, 10.0, max_hold_bars=9)]
        return []

    rep_opp = run_one_slot_replay(
        _make_panel(p_l, v_l, symbols=("TSLA",)),
        sig_long_then_short,
        cfg,
        strategy_name="cd_opp_l",
        rules_hash="r",
        include_trades=True,
    )
    assert rep_opp["totals"]["priced_trades_count"] == 2
    assert rep_opp["sessions"][0]["trades"][0]["side"] == "LONG"
    assert rep_opp["sessions"][0]["trades"][1]["side"] == "SHORT"
    assert rep_opp["totals"]["reason_counts"].get("POST_STOP_SYMBOL_COOLDOWN", 0) == 0

    def sig_long_then_long(view: SessionView) -> list[SignalProposal]:
        if view.bar_index in (3, 6):
            return [SignalProposal(0, 1, 99.0, 103.0, 10.0, max_hold_bars=9)]
        return []

    rep_same = run_one_slot_replay(
        _make_panel(p_l, v_l, symbols=("TSLA",)),
        sig_long_then_long,
        cfg,
        strategy_name="cd_same_l",
        rules_hash="r",
    )
    assert rep_same["totals"]["priced_trades_count"] == 1
    assert rep_same["totals"]["reason_counts"]["POST_STOP_SYMBOL_COOLDOWN"] == 1

    # Symmetric SHORT stop on bar 5 -> blocks SHORT at bar 6, allows LONG reversal at bar 6.
    p_s, v_s = _flat_bars(1, 1, 78, 100.0)
    p_s[0, 0, 5] = [100.0, 101.5, 100.0, 100.1, 100.8]

    def sig_short_then_long(view: SessionView) -> list[SignalProposal]:
        if view.bar_index == 3:
            return [SignalProposal(0, -1, 101.0, 97.0, 10.0, max_hold_bars=9)]
        if view.bar_index == 6:
            return [SignalProposal(0, 1, 99.0, 103.0, 10.0, max_hold_bars=9)]
        return []

    rep_s_opp = run_one_slot_replay(
        _make_panel(p_s, v_s, symbols=("TSLA",)),
        sig_short_then_long,
        cfg,
        strategy_name="cd_opp_s",
        rules_hash="r",
        include_trades=True,
    )
    assert rep_s_opp["totals"]["priced_trades_count"] == 2
    assert rep_s_opp["sessions"][0]["trades"][1]["side"] == "LONG"
    assert rep_s_opp["totals"]["reason_counts"].get("POST_STOP_SYMBOL_COOLDOWN", 0) == 0


def test_truncated_window_eod_only_position_remains_unpriced() -> None:
    p, v = _flat_bars(1, 1, 120, 100.0)
    panel = _make_panel(p, v, symbols=("TSLA",), bar_minutes=1)
    sig_eod = _single_shot_signal(10, stop_price=99.0, target_price=103.0, max_hold_bars=None)

    trunc_cfg = OneSlotReplayConfig(
        max_hold_minutes=None,
        no_new_entry_last_minutes=5,
        truncated_window_panel=True,
        allowed_symbols=("TSLA",),
    )
    rep_trunc = run_one_slot_replay(
        panel, sig_eod, trunc_cfg, strategy_name="eod_tr", rules_hash="r", include_trades=True
    )
    assert rep_trunc["totals"]["complete_net_available"] is False
    assert rep_trunc["totals"]["unpriced_exits_count"] == 1
    assert rep_trunc["totals"]["net_by_stress_bps"] is None
    assert rep_trunc["sessions"][0]["trades"][0]["exit_reason"] == "UNPRICED_TRUNCATED_PANEL_COVERAGE"

    # Full-session panel (truncated_window_panel=False) still flattens cleanly at EOD.
    full_cfg = OneSlotReplayConfig(
        max_hold_minutes=None,
        no_new_entry_last_minutes=5,
        truncated_window_panel=False,
        allowed_symbols=("TSLA",),
    )
    rep_full = run_one_slot_replay(
        panel, sig_eod, full_cfg, strategy_name="eod_full", rules_hash="r", include_trades=True
    )
    assert rep_full["totals"]["complete_net_available"] is True
    assert rep_full["sessions"][0]["trades"][0]["exit_reason"] == "EXIT_INTRADAY_HARD_FLAT"


def test_1m_mapping_preserves_shorter_proposal_max_hold_and_none() -> None:
    # 5m signal emits max_hold_bars=3 (15m) at bar 3 (entry bar 4 = min 20 -> exit min 35, NOT min 65).
    dates = ("2022-06-13",)
    p5, v5 = _flat_bars(1, 1, 78, 100.0)
    p5[0, 0, 7] = [100.80, 100.90, 100.70, 100.80, 100.80]  # 5m bar 7 = min 35
    p1, v1 = _flat_bars(1, 1, 120, 100.0)
    p1[0, 0, 35] = [100.80, 100.90, 100.70, 100.80, 100.80]  # exact 15m exit
    p1[0, 0, 65] = [99.50, 99.60, 99.40, 99.50, 99.50]  # would differ drastically if extended to 45m

    panel5 = _make_panel(p5, v5, symbols=("TSLA",), dates=dates, bar_minutes=5)
    panel1 = _make_panel(p1, v1, symbols=("TSLA",), dates=dates, bar_minutes=1)
    sig_short_hold = _single_shot_signal(3, stop_price=99.0, target_price=103.0, max_hold_bars=3)

    report = falsif.run_falsification_study(
        panel5,
        lambda: sig_short_hold,
        signal_source={"source_kind": "test", "strategy_name": "short_hold", "rules_hash": "r"},
        open_1m_panel=panel1,
        verify_causality=False,
    )
    v1_rep = report["open_1m_validation"]
    assert v1_rep["paired_trade_audit"]["1m_base_0m"]["gross_1m_usd"] > 0.0
    assert v1_rep["paired_trade_audit"]["1m_base_0m"]["delta_1m_minus_5m_usd"] == pytest.approx(0.0, abs=1e-4)
    assert v1_rep["overlap_head_to_head"]["overlap_base_0m"]["open_1m"]["gross_usd"] == pytest.approx(
        v1_rep["overlap_head_to_head"]["overlap_base_0m"]["core_5m"]["gross_usd"], abs=1e-4
    )

    # max_hold_bars=None must stay None on late 1m mapping (not silently clamped to 45m).
    assert falsif._map_hold_bars_to_1m(None, 5) is None
    assert falsif._map_hold_bars_to_1m(3, 5) == 15


def test_unpriced_baseline_session_does_not_crash_falsification_report() -> None:
    dates = ("2022-06-13", "2022-06-14")
    p5, v5 = _flat_bars(2, 1, 78, 100.0)
    # Day 0: missing hold bar at bar 5 -> UNPRICED_MISSING_HOLD_BAR (complete_net_available=False)
    v5[0, 0, 5] = 0.0
    # Day 1: clean profitable trade
    p5[1, 0, 5] = [100.50, 103.50, 100.20, 103.00, 102.00]
    p1, v1 = _flat_bars(2, 1, 120, 100.0)

    panel5 = _make_panel(p5, v5, symbols=("TSLA",), dates=dates, bar_minutes=5)
    panel1 = _make_panel(p1, v1, symbols=("TSLA",), dates=dates, bar_minutes=1)
    sig = _single_shot_signal(3, stop_price=99.0, target_price=103.0, max_hold_bars=9)

    report = falsif.run_falsification_study(
        panel5,
        lambda: sig,
        signal_source={"source_kind": "test", "strategy_name": "unpriced_base", "rules_hash": "r"},
        open_1m_panel=panel1,
        verify_causality=False,
    )
    assert report["scenarios"]["baseline_5m_v50_sizing"]["complete_net_available"] is False
    inc = report["incomplete_baseline_sessions"]
    assert len(inc) == 1
    assert inc[0]["session"] == "2022-06-13"
    assert inc[0]["unpriced_exits_count"] == 1
    assert list(report["rare_session_forensics"].keys()) == ["2022-06-14"]
    assert (
        report["open_1m_validation"]["baseline_trade_coverage_buckets"]["COVERED_FULL_45M"]["unpriced_baseline_count"]
        == 1
    )
    assert (
        report["open_1m_validation"]["baseline_trade_coverage_buckets"]["COVERED_FULL_45M"]["baseline_5m_gross_usd"]
        is None
    )
    assert report["open_1m_validation"]["paired_trade_audit"]["1m_base_0m"]["paired_5m_complete"] is False
    assert report["open_1m_validation"]["paired_trade_audit"]["1m_base_0m"]["delta_1m_minus_5m_usd"] is None
    md = falsif._render_markdown_summary(report)
    assert "Incomplete Baseline Sessions" in md
    assert "2022-06-13" in md
    assert "n/a" in md


@pytest.mark.parametrize("missing_decision", [False, True])
def test_comparison_uses_shared_dates_and_valid_decision_closes(missing_decision: bool) -> None:
    five = _make_panel(*_flat_bars(2, 1, 78, 100.0), symbols=("TSLA",), dates=("2022-06-13", "2022-06-14"))
    candles, volume = _flat_bars(2, 1, 120, 100.0)
    if missing_decision:
        candles[0, 0, 19, :] = np.nan
    one = _make_panel(candles, volume, symbols=("TSLA",), dates=("2022-06-14", "2022-06-15"), bar_minutes=1)
    report = falsif.run_falsification_study(
        five,
        lambda: _single_shot_signal(3, max_hold_bars=None),
        signal_source={"source_kind": "test", "strategy_name": "paired", "rules_hash": "s"},
        open_1m_panel=one,
        verify_causality=False,
        n_boot=2,
    )["open_1m_validation"]
    pair = report["overlap_head_to_head"]["overlap_base_0m"]
    assert pair["core_5m"]["evaluated_sessions"] == pair["open_1m"]["evaluated_sessions"] == 1
    assert pair["open_1m"]["priced_trades_count"] == (0 if missing_decision else 1)
    assert report["baseline_trade_coverage_buckets"]["UNSUPPORTED_DATE"]["count"] == 1
    key = "UNPRICED_1M_DATA_GAP" if missing_decision else "COVERED_FULL_45M"
    assert report["baseline_trade_coverage_buckets"][key]["count"] == 1
    assert report["invalid_mapped_decision_count"] == int(missing_decision)


def test_stress_columns_required_before_signal_initialization() -> None:
    five = _make_panel(*_flat_bars(1, 1, 78, 100.0), symbols=("TSLA",))
    with pytest.raises(ValueError, match="stress_bps"):
        falsif.run_falsification_study(
            five,
            lambda: pytest.fail("ran before validation"),
            signal_source={"strategy_name": "test", "rules_hash": "s"},
            stress_bps=(0.0, 5.0),
        )
