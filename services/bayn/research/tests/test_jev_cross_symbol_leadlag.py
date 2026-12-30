from __future__ import annotations

import json
from pathlib import Path

import numpy as np
import pytest

from bayn_research.jev.cross_symbol_leadlag import (
    DEFAULT_SYMBOLS,
    CrossSymbolSessionPolicy,
    MarketPanel,
    MultiSymbolOverlayPolicy,
    ReplayConfig,
    alpaca_regulatory_fee_usd,
    causal_ffill_within_day,
    evaluate_overlay_gate,
    load_jev_bundle,
    main,
    replay_cross_symbol_sleeves,
    replay_jev_signals_overlay,
    verify_strict_causality,
)


def _synthetic_panel(
    *,
    dates: tuple[str, ...] = ("2026-11-10",),
    day_lengths: tuple[int, ...] = (390,),
    base_price: float = 100.0,
    base_vol: float = 100_000.0,
) -> MarketPanel:
    n_days = len(dates)
    n_syms = len(DEFAULT_SYMBOLS)
    t = 390
    o = np.full((n_days, n_syms, t), base_price, dtype=np.float64)
    h = np.full((n_days, n_syms, t), base_price + 0.1, dtype=np.float64)
    lo = np.full((n_days, n_syms, t), base_price - 0.1, dtype=np.float64)
    c = np.full((n_days, n_syms, t), base_price, dtype=np.float64)
    v = np.full((n_days, n_syms, t), base_vol, dtype=np.float64)
    for d, dlen in enumerate(day_lengths):
        if dlen < t:
            o[d, :, dlen:] = np.nan
            h[d, :, dlen:] = np.nan
            lo[d, :, dlen:] = np.nan
            c[d, :, dlen:] = np.nan
            v[d, :, dlen:] = 0.0
    return MarketPanel(
        dates=dates,
        symbols=DEFAULT_SYMBOLS,
        day_lengths=np.array(day_lengths, dtype=np.int64),
        o_sip=o,
        h_sip=h,
        l_sip=lo,
        c_sip=c,
        v_sip=v,
        c_iex_ff=c.copy(),
        c_sip_ff=c.copy(),
    )


def test_policy_validation_and_hashes() -> None:
    p1 = CrossSymbolSessionPolicy()
    p2 = CrossSymbolSessionPolicy()
    assert p1.canonical_hash() == p2.canonical_hash()
    assert len(p1.canonical_hash()) == 64

    o1 = MultiSymbolOverlayPolicy()
    assert o1.canonical_hash() == MultiSymbolOverlayPolicy().canonical_hash()

    with pytest.raises(ValueError, match="must not overlap"):
        CrossSymbolSessionPolicy(opening_window_end=240, late_window_start=240)
    with pytest.raises(ValueError, match="unknown fade_basket"):
        CrossSymbolSessionPolicy(fade_basket="invalid")
    with pytest.raises(ValueError, match="must differ"):
        MultiSymbolOverlayPolicy(sector_leader="IWM")


def test_causal_ffill_never_leaks_across_days() -> None:
    arr = np.full((2, 1, 5), np.nan, dtype=np.float64)
    arr[0, 0, 2] = 50.0
    filled = causal_ffill_within_day(arr)
    assert np.isnan(filled[0, 0, 1])
    assert filled[0, 0, 2] == 50.0
    assert filled[0, 0, 4] == 50.0
    assert np.isnan(filled[1, 0, 0])


def test_alpaca_regulatory_fee_and_taf_cap() -> None:
    small_q3 = alpaca_regulatory_fee_usd(100.0, 101.0, 100, 1, session_date="2026-09-25")
    expected_q3 = (101.0 * 100) * 0.206e-4 + 100 * 0.000195 + 2 * 100 * 0.000003
    assert small_q3 == pytest.approx(expected_q3)

    small_q4 = alpaca_regulatory_fee_usd(100.0, 101.0, 100, 1, session_date="2026-10-15")
    expected_q4 = (101.0 * 100) * 0.206e-4 + 2 * 100 * 0.000003
    assert small_q4 == pytest.approx(expected_q4)

    huge = alpaca_regulatory_fee_usd(1.0, 1.0, 1_000_000, 1, session_date="2026-09-25")
    expected_capped = 1_000_000 * 0.206e-4 + 9.79 + 2 * 1_000_000 * 0.000003
    assert huge == pytest.approx(expected_capped)


def test_missing_exit_bar_fails_loud_instead_of_dropping_fill() -> None:
    panel = _synthetic_panel()
    idx = panel.symbol_index()
    panel.c_iex_ff[0, idx["IWM"], 15] = 100.40
    panel.o_sip[0, idx["AMD"], 46] = np.nan
    with pytest.raises(ValueError, match="missing exit bar"):
        replay_cross_symbol_sleeves(panel, CrossSymbolSessionPolicy(), ReplayConfig())


def test_overlay_baseline_independent_of_candidate_lookback_and_quote_entry_bar_flag() -> None:
    panel = _synthetic_panel()
    idx = panel.symbol_index()
    # Early proposal at minute 20.5: baseline must trade even when candidate requires 30-bar lookback.
    q = [500.0, 99.99, 100.00, 500, 500]
    row = [
        "2026-11-10",
        20.5,
        "NVDA",
        1,
        "BASE_BREAKOUT",
        100.0,
        99.60,
        100.40,
        1.0,
        0.0,
        0.8,
        0.8,
        "UNKNOWN",
        1.0,
        500.0,
        "v44",
        100.0,
        500.0,
        100_000.0,
        100_000.0,
        [q, q, q, q, q],
    ]
    # Add stop hit during decision bar 20 to verify conservative entry-bar stress flag differs.
    panel.l_sip[0, idx["NVDA"], 20] = 99.00
    ov_30 = replay_jev_signals_overlay(panel, [row], MultiSymbolOverlayPolicy(exhaustion_lookback_bars=30))
    ov_10 = replay_jev_signals_overlay(panel, [row], MultiSymbolOverlayPolicy(exhaustion_lookback_bars=10))
    assert ov_30.baseline.trades == 1
    assert ov_10.baseline.trades == 1
    assert ov_30.gated.trades == 0
    assert ov_30.unmonitored_subminute_entries == 1

    ov_cons = replay_jev_signals_overlay(
        panel, [row], MultiSymbolOverlayPolicy(exhaustion_lookback_bars=30), check_quote_entry_bar=True
    )
    assert ov_cons.unmonitored_subminute_entries == 0
    assert ov_cons.baseline.total_net_usd < ov_30.baseline.total_net_usd

    # Verify ambiguous entry bar never credits a favorable pre-fill target hit under check_quote_entry_bar=True.
    p_target = _synthetic_panel()
    p_target.h_sip[0, idx["NVDA"], 20] = 101.00  # target touched possibly pre-fill
    p_target.l_sip[0, idx["NVDA"], 25] = 99.00  # later loses via stop
    ov_no_prefill_tp = replay_jev_signals_overlay(
        p_target, [row], MultiSymbolOverlayPolicy(exhaustion_lookback_bars=30), check_quote_entry_bar=True
    )
    assert ov_no_prefill_tp.baseline.total_net_usd < 0.0


def test_sleeve_a_selects_four_most_lagging_semis_and_sleeve_c_fades_late() -> None:
    panel = _synthetic_panel()
    idx = panel.symbol_index()
    # Trigger Sleeve A LONG at m=15: IWM +30bp
    panel.c_iex_ff[0, idx["IWM"], 15] = 100.30
    # Semis returns at m=15: AMD/AVGO/COHR already rallied, INTC/MRVL/MU/NVDA lagged
    panel.c_iex_ff[0, idx["AMD"], 15] = 100.80
    panel.c_iex_ff[0, idx["AVGO"], 15] = 100.70
    panel.c_iex_ff[0, idx["COHR"], 15] = 100.60
    panel.c_iex_ff[0, idx["INTC"], 15] = 99.90
    panel.c_iex_ff[0, idx["MRVL"], 15] = 100.00
    panel.c_iex_ff[0, idx["MU"], 15] = 100.05
    panel.c_iex_ff[0, idx["NVDA"], 15] = 100.10
    # Lagging semis rally from entry m=16 open to exit m=46 open
    for s in ("INTC", "MRVL", "MU", "NVDA"):
        panel.o_sip[0, idx[s], 46] = 101.00

    # Trigger Sleeve C SHORT fade at m=240: SMH +80bp over 45m (hold level through EOD so only 1 fade fires)
    panel.c_iex_ff[0, idx["SMH"], 240:] = 100.80
    for s in ("NVDA", "AMD", "MU", "INTC"):
        panel.o_sip[0, idx[s], 256] = 99.20

    res = replay_cross_symbol_sleeves(panel, CrossSymbolSessionPolicy(), ReplayConfig(), return_legs=True)
    assert isinstance(res, tuple)
    summary, legs = res
    assert summary.opening_events == 1
    assert summary.late_events >= 1
    assert summary.long_events == 1
    assert summary.short_events == summary.late_events
    open_legs = [leg for leg in legs if leg.sleeve == "OPENING_IWM_LAGGARD_CATCHUP"]
    first_late_legs = [leg for leg in legs if leg.sleeve == "LATE_SMH_OVEREXTENSION_FADE" and leg.signal_minute == 240]
    assert [leg.symbol for leg in open_legs] == ["INTC", "MRVL", "MU", "NVDA"]
    assert [leg.symbol for leg in first_late_legs] == ["NVDA", "AMD", "MU", "INTC"]
    assert summary.total_net_usd > 1_000.0


def test_sleeve_c_disabled_on_half_day() -> None:
    panel = _synthetic_panel(day_lengths=(210,))
    idx = panel.symbol_index()
    panel.c_iex_ff[0, idx["SMH"], 200] = 101.00
    summary = replay_cross_symbol_sleeves(panel, CrossSymbolSessionPolicy(), ReplayConfig(use_opening_sleeve=False))
    assert summary.events == 0
    assert summary.total_net_usd == 0.0


def test_gap_through_stop_and_participation_cap_and_daily_halt() -> None:
    panel = _synthetic_panel(base_vol=100.0)
    idx = panel.symbol_index()
    panel.c_iex_ff[0, idx["IWM"], 15] = 100.40
    # Prior bar volume at entry_m - 1 (m=15) is 100 -> 25% cap = 25 shares per leg
    # Gap down through 200bp stop at bar m=17 open (95.0 < 98.0)
    for s in ("AMD", "AVGO", "COHR", "INTC"):
        panel.o_sip[0, idx[s], 17] = 95.0

    res = replay_cross_symbol_sleeves(panel, CrossSymbolSessionPolicy(), ReplayConfig(), return_legs=True)
    assert isinstance(res, tuple)
    summary, legs = res
    assert len(legs) == 4
    assert all(leg.shares == 25 for leg in legs)
    assert all(leg.stopped for leg in legs)
    assert all(leg.exit_price == pytest.approx(95.0 * (1.0 - 2e-4)) for leg in legs)
    assert summary.total_net_usd < 0.0

    # Daily halt: force large loss on first trade so Sleeve C never opens
    panel_halt = _synthetic_panel(base_vol=1_000_000.0)
    panel_halt.c_iex_ff[0, idx["IWM"], 15] = 100.40
    for s in ("AMD", "AVGO", "COHR", "INTC"):
        panel_halt.o_sip[0, idx[s], 17] = 90.0
    panel_halt.c_iex_ff[0, idx["SMH"], 240] = 101.00
    s_halt = replay_cross_symbol_sleeves(
        panel_halt, CrossSymbolSessionPolicy(daily_loss_halt_usd=1_000.0), ReplayConfig()
    )
    assert s_halt.opening_events == 1
    assert s_halt.late_events == 0


def test_strict_causality_check_reports_zero_leaks() -> None:
    panel = _synthetic_panel()
    idx = panel.symbol_index()
    panel.c_iex_ff[0, idx["IWM"], 20] = 100.35
    panel.c_iex_ff[0, idx["SMH"], 260] = 100.85
    assert verify_strict_causality(panel, CrossSymbolSessionPolicy(), ReplayConfig(), cut_minute=40) == 0


def test_multi_symbol_overlay_gates_and_signal_replay() -> None:
    panel = _synthetic_panel()
    idx = panel.symbol_index()
    pol = MultiSymbolOverlayPolicy()
    # Clean aligned case at completed minute 35
    panel.c_iex_ff[0, idx["IWM"], 35] = 100.10
    panel.c_iex_ff[0, idx["SMH"], 35] = 100.10
    admitted, reasons = evaluate_overlay_gate(panel, 0, "NVDA", 1, 35, pol)
    assert admitted is True
    assert reasons == []

    # Dual 5m headwind
    panel.c_iex_ff[0, idx["IWM"], 35] = 99.90
    panel.c_iex_ff[0, idx["SMH"], 35] = 99.90
    admitted, reasons = evaluate_overlay_gate(panel, 0, "NVDA", 1, 35, pol)
    assert admitted is False
    assert "DUAL_FAST_HEADWIND" in reasons

    # Overextended chase + exhaustion
    panel.c_iex_ff[0, idx["IWM"], 35] = 100.10
    panel.c_iex_ff[0, idx["SMH"], 35] = 100.10
    panel.c_iex_ff[0, idx["NVDA"], 35] = 100.40
    panel.c_iex_ff[0, idx["QQQ"], 5] = 99.50
    admitted, reasons = evaluate_overlay_gate(panel, 0, "NVDA", 1, 35, pol)
    assert admitted is False
    assert "OVEREXTENDED_CHASE" in reasons
    assert "EXHAUSTION_RUNUP" in reasons

    # Reset and replay synthetic signals.json rows (one aligned winner, one dual-headwind loser)
    p2 = _synthetic_panel()
    p2.c_iex_ff[0, idx["IWM"], 40] = 100.10
    p2.c_iex_ff[0, idx["SMH"], 40] = 100.10
    p2.h_sip[0, idx["NVDA"], 43] = 101.00  # hits extended target

    p2.c_iex_ff[0, idx["IWM"], 60] = 99.80
    p2.c_iex_ff[0, idx["SMH"], 60] = 99.80
    p2.l_sip[0, idx["AMD"], 63] = 99.00  # hits stop

    def make_row(tmin: float, sym: str) -> list:
        q = [500.0, 99.99, 100.00, 500, 500]
        return [
            "2026-11-10",
            tmin,
            sym,
            1,
            "BASE_BREAKOUT",
            100.0,
            99.60,
            100.40,
            1.0,
            0.0,
            0.8,
            0.8,
            "UNKNOWN",
            1.0,
            500.0,
            "v44",
            100.0,
            500.0,
            100_000.0,
            100_000.0,
            [q, q, q, q, q],
        ]

    sigs = [make_row(41.5, "NVDA"), make_row(61.5, "AMD")]
    ov_q = replay_jev_signals_overlay(p2, sigs, pol, use_quotes=True)
    assert ov_q.baseline.trades == 2
    assert ov_q.gated.trades == 1
    assert ov_q.delta_total_usd > 0.0

    ov_o = replay_jev_signals_overlay(p2, sigs, pol, use_quotes=False)
    assert ov_o.baseline.trades == 2
    assert ov_o.gated.trades == 1
    assert ov_o.delta_total_usd > 0.0


def test_bundle_loader_and_cli_smoke(tmp_path: Path, capsys: pytest.CaptureFixture[str]) -> None:
    (tmp_path / "iex").mkdir()
    (tmp_path / "sip").mkdir()
    day_data = {sym: {str(m): [100.0, 100.1, 99.9, 100.0, 50_000] for m in range(210)} for sym in DEFAULT_SYMBOLS}
    day_data["IWM"]["15"] = [100.0, 100.4, 100.0, 100.3, 50_000]
    (tmp_path / "iex" / "2026-11-27.json").write_text(json.dumps(day_data), encoding="utf-8")
    (tmp_path / "sip" / "2026-11-27.json").write_text(json.dumps(day_data), encoding="utf-8")
    (tmp_path / "sessions.json").write_text(json.dumps({"2026-11-27": [92_905.77, 0.0]}), encoding="utf-8")

    panel, sigs, sess = load_jev_bundle(tmp_path)
    assert panel.dates == ("2026-11-27",)
    assert int(panel.day_lengths[0]) == 210
    assert sigs == []
    assert sess["2026-11-27"] == [92_905.77, 0.0]

    rc = main(["--data-dir", str(tmp_path), "--json"])
    assert rc == 0
    out = json.loads(capsys.readouterr().out)
    assert out["causality_leaks"] == 0
    assert "A+C $100k strict (2bp d=1)" in out["derived_runs"]
