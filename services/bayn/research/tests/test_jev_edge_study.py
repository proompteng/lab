"""Synthetic unit tests for bayn_research.jev.jev_edge_study (zero vault reads)."""

from __future__ import annotations

import json

from bayn_research.jev import jev_edge_study as jes


def test_rolling_opportunity_gate_parity() -> None:
    # Low ATR: 30bp floor binds
    assert jes.evaluate_rolling_opportunity_gate(
        completed_p2_baskets=0, rq_bps=29.99, benchmark_atr10_bps=100.0, signal_minute=180
    ) == jes.GateResult(False, "WEAK_VOL_NORMALIZED_SIGNAL", 30.0)
    assert jes.evaluate_rolling_opportunity_gate(
        completed_p2_baskets=0, rq_bps=-30.0, benchmark_atr10_bps=100.0, signal_minute=240
    ) == jes.GateResult(True, None, 30.0)

    # High ATR: 0.25 * ATR10 binds
    assert jes.evaluate_rolling_opportunity_gate(
        completed_p2_baskets=0, rq_bps=49.9, benchmark_atr10_bps=200.0, signal_minute=180
    ) == jes.GateResult(False, "WEAK_VOL_NORMALIZED_SIGNAL", 50.0)
    assert jes.evaluate_rolling_opportunity_gate(
        completed_p2_baskets=0, rq_bps=50.0, benchmark_atr10_bps=200.0, signal_minute=180
    ) == jes.GateResult(True, None, 50.0)

    # Session cap, late window, missing signal minute
    assert jes.evaluate_rolling_opportunity_gate(
        completed_p2_baskets=1, rq_bps=80.0, benchmark_atr10_bps=100.0, signal_minute=120
    ) == jes.GateResult(False, "P2_SESSION_CAP_REACHED")
    assert jes.evaluate_rolling_opportunity_gate(
        completed_p2_baskets=0, rq_bps=80.0, benchmark_atr10_bps=100.0, signal_minute=241
    ) == jes.GateResult(False, "LATE_ROLLING_WINDOW")
    assert jes.evaluate_rolling_opportunity_gate(
        completed_p2_baskets=0, rq_bps=80.0, benchmark_atr10_bps=100.0, signal_minute=None
    ) == jes.GateResult(False, "MISSING_SIGNAL_MINUTE")
    assert jes.evaluate_rolling_opportunity_gate(
        completed_p2_baskets=0, rq_bps=150.0, benchmark_atr10_bps=100.0, signal_minute=120, max_p2_baskets=0
    ) == jes.GateResult(False, "P2_SESSION_CAP_REACHED")


def test_mature_giveback_exit_parity() -> None:
    assert jes.evaluate_mature_giveback_exit(
        tag="P2_MID_SEMI",
        side="LONG",
        entry_price=100.0,
        peak_completed_close=100.50,
        completed_close=100.25,
        hold_minutes=75,
        current_minute=120,
        flatten_minute=385,
    ) == (True, "MATURE_GIVEBACK_TRIGGERED")
    assert jes.evaluate_mature_giveback_exit(
        tag="P2_MID_SEMI",
        side="LONG",
        entry_price=100.0,
        peak_completed_close=100.50,
        completed_close=100.26,
        hold_minutes=75,
        current_minute=120,
        flatten_minute=385,
    ) == (False, "GIVEBACK_BELOW_THRESHOLD")
    assert jes.evaluate_mature_giveback_exit(
        tag="P2_MID_SEMI",
        side="LONG",
        entry_price=100.0,
        peak_completed_close=100.49,
        completed_close=100.10,
        hold_minutes=75,
        current_minute=120,
        flatten_minute=385,
    ) == (False, "PEAK_NOT_ARMED")
    assert jes.evaluate_mature_giveback_exit(
        tag="P2_MID_SEMI",
        side="LONG",
        entry_price=100.0,
        peak_completed_close=101.00,
        completed_close=100.40,
        hold_minutes=74,
        current_minute=120,
        flatten_minute=385,
    ) == (False, "HOLD_TOO_SHORT")
    assert jes.evaluate_mature_giveback_exit(
        tag="F1_DIR_ETF",
        side="SHORT",
        entry_price=100.0,
        peak_completed_close=99.50,
        completed_close=99.75,
        hold_minutes=75,
        current_minute=120,
        flatten_minute=385,
    ) == (True, "MATURE_GIVEBACK_TRIGGERED")
    for ineligible in ("F1_MEGA_HEDGE", "F3_W1A_L", "F3_W1A_S", "F3_W1B_ETF"):
        assert jes.evaluate_mature_giveback_exit(
            tag=ineligible,
            side="LONG",
            entry_price=100.0,
            peak_completed_close=102.0,
            completed_close=100.5,
            hold_minutes=90,
            current_minute=120,
            flatten_minute=385,
        ) == (False, "INELIGIBLE_TAG")


def test_holm_bonferroni_and_causality_self_test() -> None:
    adj = jes.holm_bonferroni([0.04, 0.002, 0.02, 0.5])
    assert [round(x, 4) for x in adj] == [0.08, 0.008, 0.06, 0.5]
    assert jes.holm_bonferroni([]) == []

    self_test = jes.verify_causality_invariance()
    assert self_test["passed"] is True
    assert self_test["baseExit"] == [100.85, 122, "MATURE_GIVEBACK"]
    assert self_test["scrambledExit"] == [100.85, 122, "MATURE_GIVEBACK"]
    # JSON serializable determinism check
    assert json.dumps(self_test, sort_keys=True) == json.dumps(self_test, sort_keys=True)
