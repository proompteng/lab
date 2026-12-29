"""Unit tests for the Bayn Jev/Xenon v59 common profitability control benchmark."""

from __future__ import annotations

import csv
from pathlib import Path

import pytest

from bayn_research.jev.rolling_xenon_economics import TradeRecord
from bayn_research.jev.v59_control_benchmark import (
    PER_DATE_CSV_COLUMNS,
    PerDateRow,
    compare_candidate_to_control,
    compute_multiple_vs_control,
    compute_triple_target,
    summarize_per_date_rows,
    trade_2027_taf_stress_fee,
    write_per_date_csv,
)


def _sample_trade(
    *,
    session_date: str = "2026-12-28",
    symbol: str = "NVDA",
    side: str = "LONG",
    shares: int = 200,
    entry_price: float = 140.0,
    exit_price: float = 141.0,
    gross_pnl_usd: float = 200.0,
    fees_usd: float = 0.29,
) -> TradeRecord:
    return TradeRecord(
        session_date=session_date,
        symbol=symbol,
        tag="P2_MID_SEMI",
        side=side,
        sleeve="P2_ROLLING",
        signal_minute=180,
        entry_minute=181,
        exit_minute=329,
        shares=shares,
        entry_price=entry_price,
        exit_price=exit_price,
        notional_usd=entry_price * shares,
        turnover_usd=(entry_price + exit_price) * shares,
        gross_pnl_usd=gross_pnl_usd,
        fees_usd=fees_usd,
        exit_reason="P2_EXIT",
        rq_bps=5.0,
        atr_bps=200.0,
        macro_bps=15.0,
        basket_idx=1,
        spread_bps=1.0,
        delay_drift_bps=0.0,
        quote_filled=False,
    )


def _row(date: str, net3bp: float, *, complete: bool = True, trades: int = 1) -> PerDateRow:
    return PerDateRow(
        panel="TEST",
        mode="mleg",
        date=date,
        complete=complete,
        trades=trades,
        gross_usd=net3bp + 10.0,
        fees_effective_usd=1.0,
        fees_2027_taf_stress_usd=1.5,
        turnover_usd=30_000.0,
        net_0bp_usd=net3bp + 9.0,
        net_2bp_usd=net3bp + 3.0,
        net_3bp_usd=net3bp,
        net_5bp_usd=net3bp - 6.0,
        net_10bp_usd=net3bp - 21.0,
        net_3bp_2027_taf_usd=net3bp - 0.5,
    )


def test_never_computes_multiple_on_nonpositive_base() -> None:
    assert compute_triple_target(None) is None
    assert compute_triple_target(0.0) is None
    assert compute_triple_target(-30.12) is None
    assert compute_triple_target(100.0) == 300.0

    assert compute_multiple_vs_control(50.0, 0.0) is None
    assert compute_multiple_vs_control(50.0, -30.12) is None
    assert compute_multiple_vs_control(150.0, 50.0) == 3.0


def test_compare_candidate_to_control_rejects_mismatched_calendars() -> None:
    ctrl = [_row("2026-12-21", 0.0, trades=0).to_dict(), _row("2026-12-22", -10.0).to_dict()]
    cand = [_row("2026-12-21", 5.0).to_dict(), _row("2026-12-23", 10.0).to_dict()]
    with pytest.raises(ValueError, match="Mismatched date calendars"):
        compare_candidate_to_control(ctrl, cand)


def test_compare_candidate_to_control_includes_idle_and_loss_days() -> None:
    ctrl = [
        _row("2026-12-21", 0.0, trades=0).to_dict(),
        _row("2026-12-22", -100.0).to_dict(),
        _row("2026-12-23", 40.0).to_dict(),
        _row("2026-12-24", -20.0).to_dict(),
        _row("2026-12-28", 10.0).to_dict(),
    ]
    cand = [
        _row("2026-12-21", 0.0, trades=0).to_dict(),
        _row("2026-12-22", -50.0).to_dict(),
        _row("2026-12-23", 90.0).to_dict(),
        _row("2026-12-24", 30.0).to_dict(),
        _row("2026-12-28", 60.0).to_dict(),
    ]
    res = compare_candidate_to_control(ctrl, cand, n_draws=500, seed=42)
    assert res["pairedCompleteSessions"] == 5
    assert res["controlMeanUsd"] == pytest.approx(-14.0)
    assert res["candidateMeanUsd"] == pytest.approx(26.0)
    assert res["deltaMeanUsd"] == pytest.approx(40.0)
    assert res["deltaTotalUsd"] == pytest.approx(200.0)
    assert res["multipleVsControl"] is None


def test_2027_resumed_taf_stress_strictly_exceeds_2026_taf_pause_on_sells() -> None:
    tr = _sample_trade(shares=1_000, entry_price=100.0, exit_price=100.0)
    fee_2027 = trade_2027_taf_stress_fee(tr)
    # 2026 Q4 TAF is $0; 2027 TAF resumes at $0.000195/sh sell ($0.195 on 1,000 shares).
    from bayn_research.jev.jev_metalabel_calibration import calculate_effective_regulatory_fees

    fee_2026 = calculate_effective_regulatory_fees(1_000, 100_000.0, 100_000.0, 1, "2026-12-28")
    assert fee_2027 > fee_2026
    assert (fee_2027 - fee_2026) == pytest.approx(0.195, abs=1e-4)


def test_concentration_and_csv_roundtrip(tmp_path: Path) -> None:
    rows = [
        _row("2026-12-23", 100.0),
        _row("2026-12-24", -50.0),
        _row("2026-12-28", 10.0),
    ]
    trades = [
        _sample_trade(session_date="2026-12-23", symbol="NVDA", gross_pnl_usd=500.0),
        _sample_trade(session_date="2026-12-24", symbol="SMH", gross_pnl_usd=-100.0),
        _sample_trade(session_date="2026-12-28", symbol="QQQ", gross_pnl_usd=50.0),
    ]
    summary = summarize_per_date_rows(rows, trades, n_draws=200, seed=7)
    assert summary["completeSessions"] == 3
    assert summary["concentration"]["topSymbol"] == "NVDA"
    assert summary["concentration"]["topSymbolGrossUsd"] == pytest.approx(500.0)
    assert summary["concentration"]["grossExTopSymbolUsd"] == pytest.approx(-50.0)
    assert summary["costGrid"]["3bp"]["netExTopDayMeanUsd"] == pytest.approx(-20.0)
    assert summary["costGrid"]["3bp"]["tripleTargetUsd"] == pytest.approx(60.0)

    csv_path = tmp_path / "per-date.csv"
    write_per_date_csv(rows, csv_path)
    with csv_path.open(encoding="utf-8") as fh:
        reader = csv.DictReader(fh)
        assert tuple(reader.fieldnames or ()) == PER_DATE_CSV_COLUMNS
        loaded = list(reader)
    assert len(loaded) == 3
    assert loaded[0]["date"] == "2026-12-23"
