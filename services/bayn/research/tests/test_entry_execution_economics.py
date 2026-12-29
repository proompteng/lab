"""Offline unit tests for entry_execution_economics."""

from __future__ import annotations

import pytest

from bayn_research.jev.entry_execution_economics import (
    EntryOffsetVariant,
    compute_paired_delta,
    effective_entry_offset_bps,
    ex_best_days_mean,
    is_wide_iex_spread,
    render_markdown_summary,
)


def test_spread_classification_and_effective_offset_match_ts_policy() -> None:
    # Tight spread: 139.95 / 139.97 => ~1.43bp <= 5bp
    assert not is_wide_iex_spread(139_950_000, 139_970_000, 5)
    # Wide spread: 184.80 / 185.30 => ~27bp > 5bp
    assert is_wide_iex_spread(184_800_000, 185_300_000, 5)
    # Invalid / crossed quote fails closed as non-wide
    assert not is_wide_iex_spread(100_000_000, 99_990_000, 5)

    clamped = EntryOffsetVariant("CLAMP", tight_offset_bps=0, wide_offset_bps=10, clamp_tight_to_touch=True)
    promoted = EntryOffsetVariant("PROMOTED", tight_offset_bps=10, wide_offset_bps=20, clamp_tight_to_touch=False)

    assert effective_entry_offset_bps(139_950_000, 139_970_000, clamped) == 0
    assert effective_entry_offset_bps(184_800_000, 185_300_000, clamped) == 10
    assert effective_entry_offset_bps(139_950_000, 139_970_000, promoted) == 10
    assert effective_entry_offset_bps(184_800_000, 185_300_000, promoted) == 20


def test_compute_paired_delta_and_ex_best_days() -> None:
    base = [100.0, -50.0, 200.0, 0.0]
    cand = [120.0, -50.0, 190.0, 40.0]
    delta = compute_paired_delta(base, cand)
    assert delta["nSessions"] == 4
    assert delta["totalDeltaUsd"] == 50.0
    assert delta["meanDeltaUsdPerDay"] == 12.5
    assert delta["positiveDays"] == 2
    assert delta["zeroDays"] == 1
    assert delta["negativeDays"] == 1

    with pytest.raises(ValueError, match="length mismatch"):
        compute_paired_delta([1.0], [1.0, 2.0])

    assert ex_best_days_mean([10.0, 100.0, 20.0], k=1) == pytest.approx(15.0)
    assert ex_best_days_mean([10.0], k=1) == 0.0


def test_render_markdown_summary_formats_required_tables() -> None:
    md = render_markdown_summary(
        {
            "hft5s": {
                "nSessions": 2,
                "variants": [
                    {
                        "name": "UNCLAMP_T10_W20",
                        "costStressDailyUsd": {"2": 386.63, "3": 366.95, "5": 327.59, "10": 229.2},
                        "filledOrders": 91,
                        "plannedOrders": 164,
                        "fillRate": 0.5549,
                        "maxDrawdownUsdAt3bp": 722.8,
                        "sharpeAt3bp": 6.95,
                        "minLosoDailyUsd": 243.6,
                        "worstExcludedSymbol": "QQQ",
                        "exBest1dDailyUsdAt3bp": 245.1,
                        "winDaysAt3bp": 15,
                        "lossDaysAt3bp": 8,
                        "v7GatesPassed": 11,
                        "v7GatesTotal": 11,
                    }
                ],
            }
        }
    )
    assert "UNCLAMP_T10_W20" in md
    assert "+366.95" in md
    assert "11/11" in md
