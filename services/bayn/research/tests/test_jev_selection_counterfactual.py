"""Unit and adversarial tests for bayn_research.jev.selection_counterfactual."""

from __future__ import annotations

import hashlib
import json
from datetime import UTC, datetime, timedelta
from decimal import Decimal
from pathlib import Path

import pytest

from bayn_research.jev.selection_counterfactual import (
    ATOMS_PER_SHARE,
    LONG_PROPOSAL_SCHEMA,
    MICROS_PER_DOLLAR,
    PROTOCOL_V47,
    PROTOCOL_V49,
    SHORT_PROPOSAL_SCHEMA,
    Bar,
    Cut,
    Proposal,
    ProposalScores,
    SimConfig,
    _main,
    calculate_session_fees_micros,
    composite_rank,
    exact_bootstrap_and_loso,
    has_joint_confirmation,
    load_decisions,
    load_observed_tape,
    load_ohlcv,
    minute_epoch,
    replay_policy,
    reproduce_selection,
    run_analysis,
    simulate_proposal,
    spearman_corr,
    stress_cost_micros,
    tie_break_key,
    units_half_ceil_6,
    v47_confirmed,
    weighted_interval_oracle,
)

SYMBOLS = ("AAPL", "AMZN", "GOOGL", "INTC", "META", "MSFT", "MU", "NFLX", "NVDA", "TSLA")


def _min_of(iso_ts: str) -> int:
    return minute_epoch(datetime.fromisoformat(iso_ts.replace("Z", "+00:00")).astimezone(UTC))


def _make_bar(symbol: str, m: int, o: float, h: float, lo: float, c: float, vol: int = 100_000) -> Bar:
    return Bar(
        symbol=symbol,
        minute=m,
        open_micros=round(o * MICROS_PER_DOLLAR),
        high_micros=round(h * MICROS_PER_DOLLAR),
        low_micros=round(lo * MICROS_PER_DOLLAR),
        close_micros=round(c * MICROS_PER_DOLLAR),
        volume=vol,
    )


def _make_proposal(
    *,
    protocol: str = PROTOCOL_V49,
    session: str = "2026-12-16",
    decided: str = "2026-12-16T15:00:05.000Z",
    symbol: str = "AAPL",
    side: str = "LONG",
    setup: str = "SUPPORT_RECOVERY",
    shares: int = 100,
    entry: float = 100.00,
    stop: float = 99.50,
    stop_limit: float = 99.45,
    target: float = 100.60,
    max_hold: int = 45,
    setup_noul: float = 0.80,
    stop_noul: float = 0.65,
    cleanliness: float = 3.0,
    momentum: float = 3.0,
    path: float = 3.0,
    exhaustion: float = 0.10,
    selected_row: bool = False,
    rejection: str | None = None,
    ew_sess: float | None = 25.0,
    proposal_id: str = "",
    judgment_supported: bool = True,
    judgment_rejection: str | None = None,
) -> Proposal:
    dec_m = _min_of(decided)
    closes_m = _min_of(f"{session}T21:00:00Z")
    entry_m = round(entry * MICROS_PER_DOLLAR)
    stop_m = round(stop * MICROS_PER_DOLLAR)
    stop_lim_m = round(stop_limit * MICROS_PER_DOLLAR)
    target_m = round(target * MICROS_PER_DOLLAR)
    if side == "LONG":
        gain = (target_m - entry_m) * shares
        loss = (entry_m - stop_m) * shares
        tgt_bps = (target - entry) / entry * 10_000
        stp_bps = (entry - stop) / entry * 10_000
        schema = LONG_PROPOSAL_SCHEMA
    else:
        gain = (entry_m - target_m) * shares
        loss = (stop_m - entry_m) * shares
        tgt_bps = (entry - target) / entry * 10_000
        stp_bps = (stop - entry) / entry * 10_000
        schema = SHORT_PROPOSAL_SCHEMA
    cr = composite_rank(
        setup=setup_noul,
        stop=stop_noul,
        cleanliness=cleanliness,
        momentum=momentum,
        path=path,
        exhaustion=exhaustion,
    )
    scores = ProposalScores(
        setup_noul=setup_noul,
        stop_noul=stop_noul,
        cleanliness=cleanliness,
        momentum=momentum,
        path=path,
        exhaustion=exhaustion,
        regime="range_breakout",
        composite_rank=cr,
        v49_score_pass=has_joint_confirmation(setup_noul, stop_noul),
        v47_score_pass=v47_confirmed(setup_noul, stop_noul),
    )
    return Proposal(
        protocol=protocol,
        session=session,
        decided=decided,
        decided_min=dec_m,
        entry_min=dec_m + 1,
        closes_min=closes_m,
        flatten_min=closes_m - 5,
        source_end_min=dec_m,
        symbol=symbol,
        side=side,
        setup=setup,
        schema_version=schema,
        shares=shares,
        entry_limit_micros=entry_m,
        stop_micros=stop_m,
        stop_limit_micros=stop_lim_m,
        target_micros=target_m,
        max_hold_minutes=max_hold,
        modeled_gain_micros=gain,
        modeled_loss_micros=loss,
        target_bps=tgt_bps,
        stop_bps=stp_bps,
        reward_risk=gain / loss,
        selected_row=selected_row,
        rejection=rejection,
        scores=scores,
        ew_session_return_bps=ew_sess,
        ew_15m_return_bps=10.0,
        proposal_id=proposal_id,
        judgment_supported=judgment_supported,
        judgment_rejection=judgment_rejection,
    )


def _make_raw_row(
    *,
    protocol: str,
    session: str,
    decided: str,
    symbol: str,
    selected: bool = False,
    rejection: str | None = "NO_FUNDED_CANDIDATES",
    visual_status: str | None = "NO_FUNDED_PROPOSALS",
    proposals: list[dict] | None = None,
    answers: dict | None = None,
) -> dict:
    return {
        "session": session,
        "closes": f"{session}T21:00:00+00:00",
        "decided": decided,
        "observed": decided,
        "protocol": protocol,
        "symbol": symbol,
        "state": "RESOLVED" if visual_status is not None else "EXCLUDED",
        "selected": selected,
        "rejection": rejection,
        "visualStatus": visual_status,
        "badSetups": [],
        "proposals": proposals or [],
        "model": "jev-1.14.0" if answers is not None else None,
        "answers": answers,
        "completedAt": decided if answers is not None else None,
    }


def _long_proposal_dict(
    symbol: str,
    src_end: str,
    entry: float = 100.00,
    stop: float = 99.50,
    stop_limit: float = 99.45,
    target: float = 100.50,
    shares: int = 100,
    judgment_supported: bool = True,
    judgment_rejection: str | None = None,
) -> dict:
    entry_m = round(entry * MICROS_PER_DOLLAR)
    stop_m = round(stop * MICROS_PER_DOLLAR)
    stop_lim_m = round(stop_limit * MICROS_PER_DOLLAR)
    target_m = round(target * MICROS_PER_DOLLAR)
    acq = entry_m * shares
    start_dt = datetime.fromisoformat(src_end.replace("Z", "+00:00")) - timedelta(minutes=10)
    return {
        "schemaVersion": LONG_PROPOSAL_SCHEMA,
        "symbol": symbol,
        "source": {"setup": "SUPPORT_RECOVERY", "targetBasis": "OBSERVED_RESISTANCE"},
        "sourceStartAt": start_dt.strftime("%Y-%m-%dT%H:%M:%S.000Z"),
        "sourceEndAt": src_end,
        "maximumEntryPriceMicros": str(entry_m),
        "stopPriceMicros": str(stop_m),
        "stopLimitPriceMicros": str(stop_lim_m),
        "profitLimitPriceMicros": str(target_m),
        "maximumHoldingMinutes": 45,
        "judgmentSupported": judgment_supported,
        "judgmentRejection": judgment_rejection,
        "funding": {
            "maximumQuantityAtoms": str(shares * ATOMS_PER_SHARE),
            "maximumTargetWeight": 0.19,
            "acquisitionCostMicros": str(acq),
            "receivedQuantityAtoms": str(shares * ATOMS_PER_SHARE),
            "estimatedStopNetMicros": str(stop_m * shares),
            "estimatedTargetNetMicros": str(target_m * shares),
        },
    }


def _answers_dict(setup_noul: float = 0.80, stop_noul: float = 0.65, exh: float = 0.10) -> dict:
    return {
        "intraday_regime": {
            "type": "choice",
            "choice": "clean_trend_continuation",
            "probabilities": {
                "clean_trend_continuation": round(1.0 - exh, 2),
                "range_breakout": 0.0,
                "choppy_range": 0.0,
                "exhaustion_reversal": exh,
            },
        },
        "equity_support_recovery_confirmed": {"type": "noul", "noul": setup_noul},
        "equity_support_recovery_stop_invalidates": {"type": "noul", "noul": stop_noul},
        "equity_support_recovery_setup_cleanliness": {"type": "score", "score": 3.0},
        "equity_support_recovery_momentum_conviction": {"type": "score", "score": 2.5},
        "equity_support_recovery_path_clarity": {"type": "score", "score": 3.5},
    }


# ---------------------------------------------------------------------------
# 1. Exact protocol parity tests
# ---------------------------------------------------------------------------


def test_joint_confirmation_and_v47_boundaries() -> None:
    # Exact boundary: 0.70 + 0.70 = 1.40 passes v49 & v47
    assert has_joint_confirmation(0.70, 0.70) is True
    assert v47_confirmed(0.70, 0.70) is True
    # Asymmetric v49 pass: setup 0.90, stop 0.51 -> sum 1.41 >= 1.40 and stop > 0.50
    assert has_joint_confirmation(0.90, 0.51) is True
    assert v47_confirmed(0.90, 0.51) is False
    # Exact stop == 0.50 MUST fail strict > 0.50 even when setup is 1.00
    assert has_joint_confirmation(1.00, 0.50) is False
    # Sum 1.39 fails even with setup >= 0.70 and stop > 0.50
    assert has_joint_confirmation(0.70, 0.69) is False
    # Decimal precision trap: 0.82 + 0.58 == 1.40 exactly (float 0.82+0.58 can be tricky)
    assert has_joint_confirmation(Decimal("0.82"), Decimal("0.58")) is True
    # Setup below 0.70 fails even with stop 1.00
    assert has_joint_confirmation(0.69, 1.00) is False


def test_composite_rank_exact_half_ceil_parity() -> None:
    # Exact half-ceil rounding at 6th decimal place
    assert units_half_ceil_6("0.1234565") == 123_457
    assert units_half_ceil_6("0.1234564") == 123_456
    assert units_half_ceil_6("-0.1234565") == -123_456  # towards +inf
    # compositeRank = 4*(setup + stop + 1 - exhaustion) + cleanliness + momentum + path
    got = composite_rank(setup=0.80, stop=0.60, cleanliness=2.5, momentum=3.0, path=3.5, exhaustion=0.10)
    expected = 4 * (800_000 + 600_000 + 1_000_000 - 100_000) + 2_500_000 + 3_000_000 + 3_500_000
    assert got == expected == 18_200_000


def test_q4_2026_session_regulatory_fees_exact() -> None:
    # Q4 2026: commission=0, SEC=0.206bp on sell notional (ceil $0.01), TAF=0, CAT=3 micros/sh (ceil $0.01)
    fees = calculate_session_fees_micros(
        session_date="2026-12-16",
        sell_notional_micros=18_000_000_000,  # $18,000
        total_shares_both_sides=200,
    )
    # SEC raw = 18_000 * 0.206 / 10_000 = $0.3708 -> ceil to $0.38 = 380_000 micros
    # CAT raw = 200 * 3 = 600 micros = $0.0006 -> ceil to $0.01 = 10_000 micros
    assert fees == {
        "commission_micros": 0,
        "sec_micros": 380_000,
        "taf_micros": 0,
        "cat_micros": 10_000,
        "total_micros": 390_000,
    }
    # Zero activity -> zero fees
    zero = calculate_session_fees_micros(session_date="2026-12-16", sell_notional_micros=0, total_shares_both_sides=0)
    assert zero["total_micros"] == 0
    # Non-Q4 2026 includes TAF ($0.000195/sh, capped at $9.79/order)
    q3 = calculate_session_fees_micros(
        session_date="2026-09-15",
        sell_notional_micros=18_000_000_000,
        total_shares_both_sides=200,
        sell_order_shares=(100,),
    )
    assert q3["taf_micros"] == 20_000  # 100 * 195 = 19_500 -> ceil to $0.02
    with pytest.raises(ValueError, match="Unsupported equity fee schedule date"):
        calculate_session_fees_micros(session_date="2025-12-16", sell_notional_micros=100, total_shares_both_sides=1)


# ---------------------------------------------------------------------------
# 2. Fill, exit, BE30, ambiguity & missingness tests
# ---------------------------------------------------------------------------


def test_partial_decision_candle_excluded_and_unfillable_states() -> None:
    p = _make_proposal(decided="2026-12-16T15:00:05.000Z", entry=100.00, stop=99.50, target=100.50, shares=100)
    m_dec = p.decided_min
    # Decision candle touches limit & target wildly; simulator MUST ignore m_dec entirely
    bars = {
        ("AAPL", m_dec): _make_bar("AAPL", m_dec, 99.90, 102.00, 99.00, 101.00),
        ("AAPL", m_dec + 1): _make_bar("AAPL", m_dec + 1, 100.10, 100.50, 100.01, 100.40),  # low > 100.00
    }
    res = simulate_proposal(p, bars, SimConfig())
    assert res.status == "UNFILLABLE"

    # Insufficient volume on entry bar
    bars[("AAPL", m_dec + 1)] = _make_bar("AAPL", m_dec + 1, 100.00, 100.10, 99.90, 100.05, vol=50)
    assert simulate_proposal(p, bars, SimConfig()).status == "INSUFFICIENT_VOLUME"

    # Strict trade-through requires low < limit (equal touch fails)
    bars[("AAPL", m_dec + 1)] = _make_bar("AAPL", m_dec + 1, 100.10, 100.20, 100.00, 100.05, vol=500)
    assert simulate_proposal(p, bars, SimConfig(entry_fill_mode="strict_trade_through_at_limit")).status == "UNFILLABLE"

    # Past cutoff (entry_min >= flatten_min)
    p_late = _make_proposal(decided="2026-12-16T20:54:10.000Z")
    assert simulate_proposal(p_late, bars, SimConfig()).status == "PAST_CUTOFF"


def test_missing_hold_bar_fails_closed() -> None:
    p = _make_proposal(decided="2026-12-16T15:00:05.000Z", max_hold=5)
    m = p.entry_min
    bars = {
        ("AAPL", m): _make_bar("AAPL", m, 100.00, 100.10, 99.90, 100.05),
        # m + 1 intentionally missing
        ("AAPL", m + 2): _make_bar("AAPL", m + 2, 100.20, 100.60, 100.10, 100.55),
    }
    res = simulate_proposal(p, bars, SimConfig())
    assert res.status == "UNPRICED_MISSING_BAR"

    cut = Cut(PROTOCOL_V49, "2026-12-16", p.decided, p.decided_min, p.entry_min, p.closes_min, (), (p,))
    from bayn_research.jev.selection_counterfactual import PolicySpec

    spec = PolicySpec("all", "all", lambda _x: True, lambda x: (-x.scores.composite_rank,))
    out = replay_policy([cut], ["2026-12-16"], spec, bars, SimConfig())
    assert out["complete_net_available"] is False
    assert out["by_stress_bps"]["1"]["complete_net_available"] is False
    assert out["per_session"][0]["net_usd_by_stress_bps"]["1"] is None


def test_conservative_ambiguous_fills_and_gap_through_stop_limit() -> None:
    p = _make_proposal(entry=100.00, stop=99.50, stop_limit=99.45, target=100.60, shares=100)
    m = p.entry_min
    # Entry bar hits BOTH stop and target -> stop MUST win conservatively (target never credited on entry bar)
    bars_entry_amb = {("AAPL", m): _make_bar("AAPL", m, 100.00, 101.00, 99.40, 100.80)}
    res = simulate_proposal(p, bars_entry_amb, SimConfig())
    assert res.status == "FILLED"
    assert res.exit_reason == "STOP"
    assert res.exit_price_micros == 99_500_000
    assert res.gross_micros == -50_000_000  # -$50

    # stop_limit_conservative mode fills at stop_limit (99.45) when low breaches stop_limit
    res_sl = simulate_proposal(p, bars_entry_amb, SimConfig(stop_fill_mode="stop_limit_conservative"))
    assert res_sl.exit_price_micros == 99_450_000
    assert res_sl.gross_micros == -55_000_000

    # Post-entry bar hits BOTH stop and target -> STOP wins conservatively
    bars_post_amb = {
        ("AAPL", m): _make_bar("AAPL", m, 100.00, 100.10, 99.90, 100.05),
        ("AAPL", m + 1): _make_bar("AAPL", m + 1, 100.05, 101.00, 99.40, 100.90),
    }
    res_post = simulate_proposal(p, bars_post_amb, SimConfig())
    assert res_post.exit_reason == "STOP"
    assert res_post.exit_min == m + 1

    # Gap below stop_limit at open -> STOP_GAP at open and stop_limit_breached_gap=True
    bars_gap = {
        ("AAPL", m): _make_bar("AAPL", m, 100.00, 100.10, 99.90, 100.05),
        ("AAPL", m + 1): _make_bar("AAPL", m + 1, 99.00, 99.20, 98.90, 99.10),
    }
    res_gap = simulate_proposal(p, bars_gap, SimConfig())
    assert res_gap.exit_reason == "STOP_GAP"
    assert res_gap.exit_price_micros == 99_000_000
    assert res_gap.stop_limit_breached_gap is True


def test_causal_be30_arms_only_after_full_post_fill_bar() -> None:
    p = _make_proposal(entry=100.00, stop=99.50, stop_limit=99.45, target=101.00, shares=100, max_hold=10)
    m = p.entry_min
    # Entry bar spikes to 100.50 (+50bp): BE30 MUST NOT arm on entry bar!
    # Next bar drops to 99.80 (above initial stop 99.50, below BE30 stop 100.05): MUST stay alive.
    bars_entry_spike = {
        ("AAPL", m): _make_bar("AAPL", m, 100.00, 100.50, 99.95, 100.10),
        ("AAPL", m + 1): _make_bar("AAPL", m + 1, 100.10, 100.15, 99.80, 100.00),
        ("AAPL", m + 2): _make_bar("AAPL", m + 2, 100.00, 101.10, 99.95, 101.05),
    }
    res = simulate_proposal(p, bars_entry_spike, SimConfig(use_be30=True))
    assert res.exit_reason == "TARGET"
    assert res.be30_armed is False

    # Post-fill bar m+1 reaches 100.35 (+35bp >= +30bp) -> arms BE30 stop at 100.05 for m+2 onward
    bars_be30 = {
        ("AAPL", m): _make_bar("AAPL", m, 100.00, 100.10, 99.95, 100.05),
        ("AAPL", m + 1): _make_bar("AAPL", m + 1, 100.05, 100.35, 100.00, 100.20),
        ("AAPL", m + 2): _make_bar("AAPL", m + 2, 100.20, 100.25, 100.00, 100.02),
    }
    res_be = simulate_proposal(p, bars_be30, SimConfig(use_be30=True))
    assert res_be.be30_armed is True
    assert res_be.exit_reason == "BE30_STOP"
    assert res_be.exit_price_micros == 100_050_000
    assert res_be.gross_micros == 5_000_000  # +$5.00

    # With use_be30=False, m+2 stays open and hits target on m+3
    bars_be30[("AAPL", m + 3)] = _make_bar("AAPL", m + 3, 100.05, 101.05, 100.00, 101.00)
    res_nobe = simulate_proposal(p, bars_be30, SimConfig(use_be30=False))
    assert res_nobe.be30_armed is False
    assert res_nobe.exit_reason == "TARGET"


# ---------------------------------------------------------------------------
# 3. 1-slot overlap & 15m post-stop cooldown tests
# ---------------------------------------------------------------------------


@pytest.mark.parametrize(("low", "volume", "status"), [(100.01, 200, "UNFILLABLE"), (99.99, 90, "INSUFFICIENT_VOLUME")])
def test_unfilled_attempt_reserves_slot_through_entry_bar(low: float, volume: int, status: str) -> None:
    from bayn_research.jev.selection_counterfactual import PolicySpec

    session = "2026-12-16"
    attempts = [
        _make_proposal(decided=f"{session}T15:{clock}.000Z", symbol=symbol)
        for clock, symbol in (("00:05", "AAPL"), ("00:30", "NVDA"), ("01:59", "MSFT"), ("02:00", "MU"))
    ]
    cuts = [Cut(PROTOCOL_V49, session, p.decided, p.decided_min, p.entry_min, p.closes_min, (), (p,)) for p in attempts]
    entry = attempts[0].entry_min
    bars = {
        ("AAPL", entry): _make_bar("AAPL", entry, 100.10, 100.20, low, 100.10, volume),
        ("MU", entry + 2): _make_bar("MU", entry + 2, 100.00, 100.10, 99.95, 100.00),
        ("MU", entry + 3): _make_bar("MU", entry + 3, 100.00, 100.80, 99.95, 100.65),
    }
    policy = PolicySpec("all", "all", lambda _x: True, lambda p: tie_break_key(p, p.scores.composite_rank))
    result = replay_policy(cuts, [session], policy, bars, SimConfig())
    assert result["slot_occupied_skips"] == 2
    assert result["per_session"][0]["unfillable_counts"] == {status: 1}
    assert result["complete_net_available"]
    assert result["trades_filled"] == 1


def test_one_slot_overlap_and_post_stop_cooldown() -> None:
    from bayn_research.jev.selection_counterfactual import PolicySpec

    p1 = _make_proposal(decided="2026-12-16T15:00:05.000Z", symbol="AAPL", side="LONG", target=100.50, stop=99.50)
    # Cut 2 fires while p1 is still open (m_entry == p1.exit_min) -> MUST be skipped as slot_occupied
    p2 = _make_proposal(decided="2026-12-16T15:02:05.000Z", symbol="NVDA", side="LONG")
    # Cut 3 fires 5 min after p1 STOP -> SAME symbol/side blocked by 15m cooldown
    p3 = _make_proposal(decided="2026-12-16T15:07:05.000Z", symbol="AAPL", side="LONG")
    # Cut 4 fires 5 min after p1 STOP -> OPPOSITE side (SHORT) NOT blocked
    p4 = _make_proposal(
        decided="2026-12-16T15:07:05.000Z",
        symbol="AAPL",
        side="SHORT",
        entry=100.00,
        stop=100.50,
        stop_limit=100.55,
        target=99.50,
    )
    # Cut 5 fires 15 full minutes after p1's exit bar (15:03) completes at 15:04 -> cooldown expired
    p5 = _make_proposal(decided="2026-12-16T15:19:05.000Z", symbol="AAPL", side="LONG")

    m1 = p1.entry_min
    bars = {
        ("AAPL", m1): _make_bar("AAPL", m1, 100.00, 100.10, 99.90, 100.05),
        ("AAPL", m1 + 1): _make_bar("AAPL", m1 + 1, 100.05, 100.10, 99.90, 100.00),
        ("AAPL", m1 + 2): _make_bar("AAPL", m1 + 2, 100.00, 100.05, 99.40, 99.45),  # STOP at m1+2 (15:03)
        ("AAPL", p4.entry_min): _make_bar("AAPL", p4.entry_min, 100.00, 100.10, 99.90, 99.95),
        ("AAPL", p4.entry_min + 1): _make_bar("AAPL", p4.entry_min + 1, 99.95, 100.00, 99.40, 99.45),  # TARGET
        ("AAPL", p5.entry_min): _make_bar("AAPL", p5.entry_min, 100.00, 100.10, 99.90, 100.05),
        ("AAPL", p5.entry_min + 1): _make_bar("AAPL", p5.entry_min + 1, 100.05, 100.60, 100.00, 100.55),  # TARGET
    }
    spec = PolicySpec("all", "all", lambda _x: True, lambda x: (-x.scores.composite_rank,))
    cuts = [
        Cut(PROTOCOL_V49, "2026-12-16", p1.decided, p1.decided_min, p1.entry_min, p1.closes_min, (), (p1,)),
        Cut(PROTOCOL_V49, "2026-12-16", p2.decided, p2.decided_min, p2.entry_min, p2.closes_min, (), (p2,)),
        Cut(PROTOCOL_V49, "2026-12-16", p3.decided, p3.decided_min, p3.entry_min, p3.closes_min, (), (p3,)),
        Cut(PROTOCOL_V49, "2026-12-16", p4.decided, p4.decided_min, p4.entry_min, p4.closes_min, (), (p4,)),
        Cut(PROTOCOL_V49, "2026-12-16", p5.decided, p5.decided_min, p5.entry_min, p5.closes_min, (), (p5,)),
    ]
    out_cd = replay_policy(cuts, ["2026-12-16"], spec, bars, SimConfig(post_stop_cooldown_minutes=15))
    assert out_cd["slot_occupied_skips"] == 1
    assert out_cd["cooldown_skips"] == 1
    assert out_cd["trades_filled"] == 3  # p1 (STOP), p4 (SHORT TARGET), p5 (LONG TARGET)

    # Without cooldown, p3 tries to trade (fails bar lookup -> missing_entry_bar, cooldown_skips==0)
    out_nocd = replay_policy(cuts, ["2026-12-16"], spec, bars, SimConfig(post_stop_cooldown_minutes=0))
    assert out_nocd["cooldown_skips"] == 0


# ---------------------------------------------------------------------------
# 4. Strict causality, protocol segregation, SHA-256 fail-closed, oracle, CLI
# ---------------------------------------------------------------------------


def _write_synthetic_dataset(tmp_path: Path, *, mutate_future_ohlcv: bool = False) -> tuple[Path, Path, str, str]:
    tmp_path.mkdir(parents=True, exist_ok=True)
    session_v49 = "2026-12-16"
    session_v47 = "2026-12-14"
    ohlcv_rows = []
    for sess in (session_v47, session_v49):
        open_dt = datetime.fromisoformat(f"{sess}T14:30:00+00:00")
        for sym in SYMBOLS:
            for offset in range(60):
                dt = open_dt + timedelta(minutes=offset)
                base = 100.0 + (0.05 * offset if sess == session_v49 else -0.02 * offset)
                if mutate_future_ohlcv and sess == session_v49 and offset >= 30:
                    base = 250.0
                ohlcv_rows.append(
                    {
                        "symbol": sym,
                        "at": dt.strftime("%Y-%m-%dT%H:%M:%SZ"),
                        "open": round(base, 2),
                        "high": round(base + 0.80, 2),
                        "low": round(base - 0.60, 2),
                        "close": round(base + 0.20, 2),
                        "volume": 50_000,
                    }
                )
    ohlcv_path = tmp_path / "ohlcv.json"
    ohlcv_path.write_text(json.dumps(ohlcv_rows), encoding="utf-8")

    dec_rows = []
    # v49 cut at 15:00:05 UTC (offset 30 -> future mutation at >=30 MUST NOT change ew_session_return_bps)
    dec_v49 = "2026-12-16T15:00:05.000Z"
    src_end_v49 = "2026-12-16T15:00:00.000Z"
    for sym in SYMBOLS:
        if sym == "AAPL":
            dec_rows.append(
                _make_raw_row(
                    protocol=PROTOCOL_V49,
                    session=session_v49,
                    decided=dec_v49,
                    symbol=sym,
                    selected=True,
                    rejection=None,
                    visual_status="READY",
                    proposals=[
                        _long_proposal_dict(
                            sym, src_end_v49, entry=101.60, stop=100.50, stop_limit=100.45, target=102.30
                        )
                    ],
                    answers=_answers_dict(0.85, 0.65, 0.10),
                )
            )
        elif sym == "NVDA":
            # Passes v49 score gate yet rejected by hidden obstruction check
            dec_rows.append(
                _make_raw_row(
                    protocol=PROTOCOL_V49,
                    session=session_v49,
                    decided=dec_v49,
                    symbol=sym,
                    selected=False,
                    rejection="UNSUPPORTED_OR_UNCERTAIN_JUDGMENTS",
                    visual_status="READY",
                    proposals=[
                        _long_proposal_dict(
                            sym,
                            src_end_v49,
                            entry=101.60,
                            stop=100.50,
                            stop_limit=100.45,
                            target=102.30,
                            judgment_supported=False,
                            judgment_rejection="OBJECTIVE_OBSTRUCTED",
                        )
                    ],
                    answers=_answers_dict(0.82, 0.62, 0.10),
                )
            )
        else:
            dec_rows.append(_make_raw_row(protocol=PROTOCOL_V49, session=session_v49, decided=dec_v49, symbol=sym))

    # v47 cut on Dec 14 (segregated from v49)
    dec_v47 = "2026-12-14T15:00:05.000Z"
    src_end_v47 = "2026-12-14T15:00:00.000Z"
    for sym in SYMBOLS:
        if sym == "MSFT":
            dec_rows.append(
                _make_raw_row(
                    protocol=PROTOCOL_V47,
                    session=session_v47,
                    decided=dec_v47,
                    symbol=sym,
                    selected=False,
                    rejection="UNSUPPORTED_OR_UNCERTAIN_JUDGMENTS",
                    visual_status="READY",
                    proposals=[
                        _long_proposal_dict(
                            sym,
                            src_end_v47,
                            entry=99.50,
                            stop=98.50,
                            stop_limit=98.45,
                            target=100.20,
                            judgment_supported=False,
                            judgment_rejection="JUDGMENT_UNCERTAIN",
                        )
                    ],
                    answers=_answers_dict(0.75, 0.68, 0.10),
                )
            )
        else:
            dec_rows.append(_make_raw_row(protocol=PROTOCOL_V47, session=session_v47, decided=dec_v47, symbol=sym))

    dec_path = tmp_path / "decisions.ndjson"
    dec_path.write_text("\n".join(json.dumps(r) for r in dec_rows) + "\n", encoding="utf-8")
    return (
        dec_path,
        ohlcv_path,
        hashlib.sha256(dec_path.read_bytes()).hexdigest(),
        hashlib.sha256(ohlcv_path.read_bytes()).hexdigest(),
    )


@pytest.mark.parametrize("field", ["sourceEndAt", "completedAt"])
def test_reject_evidence_after_decision_within_same_minute(tmp_path: Path, field: str) -> None:
    decisions, ohlcv, _, digest = _write_synthetic_dataset(tmp_path / "future", mutate_future_ohlcv=False)
    _, bars, universe = load_ohlcv(ohlcv, expected_sha256=digest)
    rows = [json.loads(line) for line in decisions.read_text().splitlines()]
    row = next(row for row in rows if row["selected"] and row["proposals"])
    assert row["decided"] == "2026-12-16T15:00:05.000Z"
    evidence = row if field == "completedAt" else row["proposals"][0]
    evidence[field] = "2026-12-16T15:00:05.001Z"
    decisions.write_text("".join(json.dumps(row) + "\n" for row in rows))
    with pytest.raises(ValueError, match=field):
        load_decisions(decisions, bars, universe, expected_sha256=hashlib.sha256(decisions.read_bytes()).hexdigest())


def test_strict_causality_and_protocol_segregation(tmp_path: Path) -> None:
    d1, o1, d1_sha, o1_sha = _write_synthetic_dataset(tmp_path / "clean", mutate_future_ohlcv=False)
    d2, o2, d2_sha, o2_sha = _write_synthetic_dataset(tmp_path / "mutated", mutate_future_ohlcv=True)

    _, bars1, univ1 = load_ohlcv(o1, expected_sha256=o1_sha)
    _, cuts1 = load_decisions(d1, bars1, univ1, expected_sha256=d1_sha)
    _, bars2, univ2 = load_ohlcv(o2, expected_sha256=o2_sha)
    _, cuts2 = load_decisions(d2, bars2, univ2, expected_sha256=d2_sha)

    assert set(cuts1.keys()) == {PROTOCOL_V49, PROTOCOL_V47}
    p1 = cuts1[PROTOCOL_V49][0].proposals[0]
    p2 = cuts2[PROTOCOL_V49][0].proposals[0]
    assert p1.ew_session_return_bps == p2.ew_session_return_bps
    assert p1.ew_15m_return_bps == p2.ew_15m_return_bps

    repro = reproduce_selection(cuts1[PROTOCOL_V49], PROTOCOL_V49)
    assert repro["matched_cuts"] == 1
    assert repro["hidden_gate_rejected_count"] == 1
    assert repro["hidden_gate_rejected_rows"][0]["symbol"] == "NVDA"

    # SHA-256 mismatch fails closed
    with pytest.raises(ValueError, match="SHA-256 mismatch"):
        load_ohlcv(o1, expected_sha256="0" * 64)
    with pytest.raises(ValueError, match="SHA-256 mismatch"):
        load_decisions(d1, bars1, univ1, expected_sha256="0" * 64)


def test_exact_bootstrap_loso_oracle_and_cli(tmp_path: Path) -> None:
    # Exact 3^3 = 27 day-block bootstrap & 3-fold LOSO
    res = exact_bootstrap_and_loso(
        [100_000_000, -50_000_000, 200_000_000],
        [0, 0, 50_000_000],
        ["2026-12-16", "2026-12-17", "2026-12-18"],
    )
    assert res["bootstrap"]["method"] == "exact_exhaustive_day_block"
    assert res["bootstrap"]["resamples"] == 27
    assert res["bootstrap"]["delta_mean_daily_usd"] == round((100 - 50 + 150) / 3, 2)
    assert len(res["loso"]) == 3
    assert res["min_loso_daily_net_usd"] == 25.0

    # Weighted-interval-scheduling oracle picks non-overlapping higher sum
    p_a = _make_proposal(decided="2026-12-16T15:00:05.000Z", target=100.50, max_hold=5)
    p_b = _make_proposal(decided="2026-12-16T15:01:05.000Z", symbol="NVDA", target=100.90, max_hold=5)
    p_c = _make_proposal(decided="2026-12-16T15:06:05.000Z", symbol="MSFT", target=100.50, max_hold=5)
    bars: dict[tuple[str, int], Bar] = {}
    for sym, tpx in (("AAPL", 100.55), ("NVDA", 100.95), ("MSFT", 100.55)):
        base = p_a.entry_min
        for off in range(15):
            bars[(sym, base + off)] = _make_bar(
                sym, base + off, 100.00, tpx if off in (1, 7) else 100.10, 99.90, 100.05
            )
    oracle = weighted_interval_oracle([p_a, p_b, p_c], ["2026-12-16"], bars, SimConfig())
    assert oracle["per_session"][0]["net_0bp_trades"] == 2

    # Spearman sanity
    assert spearman_corr([1.0, 2.0, 3.0, 4.0], [10.0, 20.0, 30.0, 40.0]) == 1.0
    assert spearman_corr([1.0, 2.0, 3.0, 4.0], [40.0, 30.0, 20.0, 10.0]) == -1.0

    # End-to-end CLI JSON output
    dec_path, ohlcv_path, dec_sha, ohlcv_sha = _write_synthetic_dataset(tmp_path / "cli")
    out_path = tmp_path / "report.json"
    rc = _main(
        [
            "--decisions",
            str(dec_path),
            "--decisions-sha256",
            dec_sha,
            "--ohlcv",
            str(ohlcv_path),
            "--ohlcv-sha256",
            ohlcv_sha,
            "--output",
            str(out_path),
        ]
    )
    assert rc == 0
    report = json.loads(out_path.read_text(encoding="utf-8"))
    assert report["schema_version"] == "bayn.jev-selection-counterfactual-report.v1"
    assert PROTOCOL_V49 in report["cohorts"]
    assert PROTOCOL_V47 in report["cohorts"]
    assert len(report["limitations"]) == 7
    assert any("strictly required" in msg and "judgmentSupported" in msg for msg in report["limitations"])
    assert any("TARGET_GAP" in msg and "bar.open_micros" in msg for msg in report["limitations"])
    assert report["cohorts"][PROTOCOL_V49]["reproduction"]["matched_cuts"] == 1
    assert report["evidence_classification"]["is_simulated_proxy"] is True
    assert report["evidence_classification"]["is_executable_or_realized_earnings"] is False
    assert report["evidence_classification"]["observed_tape_reconciled"] is False
    assert report["cohorts"][PROTOCOL_V49]["observed_calibration"] is None
    assert run_analysis(dec_path, ohlcv_path, decisions_sha256=dec_sha, ohlcv_sha256=ohlcv_sha) == report


def _short_proposal_dict(
    symbol: str,
    src_end: str,
    entry: float = 100.00,
    stop: float = 100.50,
    stop_limit: float = 100.55,
    target: float = 99.50,
    shares: int = 100,
    judgment_supported: bool = True,
    judgment_rejection: str | None = None,
) -> dict:
    entry_m = round(entry * MICROS_PER_DOLLAR)
    stop_m = round(stop * MICROS_PER_DOLLAR)
    stop_lim_m = round(stop_limit * MICROS_PER_DOLLAR)
    target_m = round(target * MICROS_PER_DOLLAR)
    start_dt = datetime.fromisoformat(src_end.replace("Z", "+00:00")) - timedelta(minutes=10)
    return {
        "schemaVersion": SHORT_PROPOSAL_SCHEMA,
        "positionSide": "SHORT",
        "symbol": symbol,
        "source": {"setup": "RESISTANCE_REJECTION", "targetBasis": "OBSERVED_SUPPORT"},
        "sourceStartAt": start_dt.strftime("%Y-%m-%dT%H:%M:%S.000Z"),
        "sourceEndAt": src_end,
        "minimumEntryPriceMicros": str(entry_m),
        "stopPriceMicros": str(stop_m),
        "stopLimitPriceMicros": str(stop_lim_m),
        "profitLimitPriceMicros": str(target_m),
        "maximumHoldingMinutes": 45,
        "judgmentSupported": judgment_supported,
        "judgmentRejection": judgment_rejection,
        "funding": {
            "maximumQuantityAtoms": str(shares * ATOMS_PER_SHARE),
            "maximumTargetWeight": 0.19,
            "collateralMicros": str(entry_m * shares * 3 // 2),
            "saleNetProceedsMicros": str(entry_m * shares),
            "estimatedStopPnlMicros": str((entry_m - stop_m) * shares),
            "estimatedTargetPnlMicros": str((entry_m - target_m) * shares),
        },
    }


def _short_answers_dict(setup_noul: float = 0.80, stop_noul: float = 0.65, exh: float = 0.10) -> dict:
    return {
        "intraday_regime": {
            "type": "choice",
            "choice": "clean_trend_continuation",
            "probabilities": {
                "clean_trend_continuation": round(1.0 - exh, 2),
                "range_breakout": 0.0,
                "choppy_range": 0.0,
                "exhaustion_reversal": exh,
            },
        },
        "equity_resistance_rejection_confirmed": {"type": "noul", "noul": setup_noul},
        "equity_resistance_rejection_stop_invalidates": {"type": "noul", "noul": stop_noul},
        "equity_resistance_rejection_setup_cleanliness": {"type": "score", "score": 3.0},
        "equity_resistance_rejection_momentum_conviction": {"type": "score", "score": 2.5},
        "equity_resistance_rejection_path_clarity": {"type": "score", "score": 3.5},
    }


def test_observed_tape_validation_fail_closed(tmp_path: Path) -> None:
    dec_path, ohlcv_path, dec_sha, ohlcv_sha = _write_synthetic_dataset(tmp_path / "obsval")
    _, bars, univ = load_ohlcv(ohlcv_path, expected_sha256=ohlcv_sha)
    _, by_proto = load_decisions(dec_path, bars, univ, expected_sha256=dec_sha)

    # --observed-sha256 without --observed fails closed
    with pytest.raises(ValueError, match="requires --observed"):
        run_analysis(dec_path, ohlcv_path, observed_sha256="0" * 64)

    valid_trip = {
        "symbol": "AAPL",
        "side": "LONG",
        "decided": "2026-12-16T15:00:05.000Z",
        "placed": "2026-12-16T15:00:06.000Z",
        "firstFillAt": "2026-12-16T15:00:10.000Z",
        "lastEntryAt": "2026-12-16T15:00:12.000Z",
        "firstExitAt": "2026-12-16T15:02:00.000Z",
        "lastExitAt": "2026-12-16T15:02:05.000Z",
        "shares": 100,
        "entryMicros": 10_160_000_000,
        "exitMicros": 10_230_000_000,
        "planRewardMicros": 70_000_000,
        "planRiskMicros": 110_000_000,
    }
    valid_payload = {"protocol": PROTOCOL_V49, "feesMicrosByDay": {"2026-12-16": 220_000}, "trips": [valid_trip]}
    obs_path = tmp_path / "observed.json"
    obs_path.write_text(json.dumps(valid_payload), encoding="utf-8")
    valid_sha = hashlib.sha256(obs_path.read_bytes()).hexdigest()

    # Valid load passes
    loaded = load_observed_tape(obs_path, by_proto, expected_sha256=valid_sha)
    assert len(loaded.trips) == 1

    # SHA-256 mismatch fails closed
    with pytest.raises(ValueError, match="SHA-256 mismatch"):
        load_observed_tape(obs_path, by_proto, expected_sha256="a" * 64)

    # Missing session in feesMicrosByDay fails closed
    bad = tmp_path / "bad.json"
    bad.write_text(json.dumps({**valid_payload, "feesMicrosByDay": {}}), encoding="utf-8")
    with pytest.raises(ValueError, match="missing cohort sessions"):
        load_observed_tape(bad, by_proto)

    # Out-of-order timestamps fail closed
    bad_ts = {**valid_trip, "firstExitAt": "2026-12-16T14:59:00.000Z"}
    bad.write_text(json.dumps({**valid_payload, "trips": [bad_ts]}), encoding="utf-8")
    with pytest.raises(ValueError, match="out of chronological order"):
        load_observed_tape(bad, by_proto)

    # Unknown (decided, symbol) fails closed
    bad_sym = {**valid_trip, "symbol": "MSFT"}
    bad.write_text(json.dumps({**valid_payload, "trips": [bad_sym]}), encoding="utf-8")
    with pytest.raises(ValueError, match="does not match any recorded selected accepted cut"):
        load_observed_tape(bad, by_proto)

    # Mismatched planRewardMicros / planRiskMicros fails closed
    bad_rew = {**valid_trip, "planRewardMicros": 70_000_001}
    bad.write_text(json.dumps({**valid_payload, "trips": [bad_rew]}), encoding="utf-8")
    with pytest.raises(ValueError, match="planRewardMicros"):
        load_observed_tape(bad, by_proto)

    bad_risk = {**valid_trip, "planRiskMicros": 110_000_001}
    bad.write_text(json.dumps({**valid_payload, "trips": [bad_risk]}), encoding="utf-8")
    with pytest.raises(ValueError, match="planRiskMicros"):
        load_observed_tape(bad, by_proto)

    # Duplicate (decided, symbol) fails closed
    bad.write_text(json.dumps({**valid_payload, "trips": [valid_trip, valid_trip]}), encoding="utf-8")
    with pytest.raises(ValueError, match="Duplicate observed trip key"):
        load_observed_tape(bad, by_proto)


def test_observed_calibration_exact_identities_and_screen_survival(tmp_path: Path) -> None:
    session = "2026-12-16"
    open_dt = datetime.fromisoformat(f"{session}T14:30:00+00:00")
    ohlcv_rows = []
    # 40 minutes of regular-hours bars starting 14:30 UTC (offsets 0..39)
    for sym in SYMBOLS:
        for off in range(40):
            dt = open_dt + timedelta(minutes=off)
            o, h, lo, c = 100.00, 100.20, 99.80, 100.00
            if sym == "AAPL" and off == 11:
                # Matched LONG cut 1 (decided 14:40:05 -> entry_min 11): open 99.90 fills better than limit 100.00
                o, h, lo, c = 99.90, 100.10, 99.85, 100.05
            elif sym == "AAPL" and off == 12:
                # Target 100.60 hit cleanly
                o, h, lo, c = 100.05, 100.70, 100.00, 100.65
            elif sym == "NVDA" and off == 16:
                # Observed-only LONG cut 2 (decided 14:45:05 -> entry_min 16): low 100.05 > limit -> UNFILLABLE
                o, h, lo, c = 100.10, 100.30, 100.05, 100.20
            elif sym == "MSFT" and off == 21:
                # Sim-only LONG cut 3 (decided 14:50:05 -> entry_min offset 21): fills in sim, unfilled live
                o, h, lo, c = 100.00, 100.10, 99.95, 100.05
            elif sym == "MSFT" and off == 22:
                o, h, lo, c = 100.05, 100.60, 100.00, 100.55
            elif sym == "META" and off == 26:
                # Matched SHORT cut 4 (decided 14:55:05 -> entry_min offset 26): fills at 100.00, stops at 100.50
                o, h, lo, c = 100.00, 100.10, 99.90, 100.05
            elif sym == "META" and off == 27:
                o, h, lo, c = 100.05, 100.60, 100.00, 100.55
            ohlcv_rows.append(
                {
                    "symbol": sym,
                    "at": dt.strftime("%Y-%m-%dT%H:%M:%SZ"),
                    "open": o,
                    "high": h,
                    "low": lo,
                    "close": c,
                    "volume": 50_000,
                }
            )
    ohlcv_path = tmp_path / "ohlcv.json"
    ohlcv_path.write_text(json.dumps(ohlcv_rows), encoding="utf-8")

    cut_specs = [
        ("2026-12-16T14:40:05.000Z", "2026-12-16T14:40:00.000Z", "AAPL", "LONG", 100.00, 99.50, 99.45, 100.60),
        ("2026-12-16T14:45:05.000Z", "2026-12-16T14:45:00.000Z", "NVDA", "LONG", 100.00, 99.50, 99.45, 100.60),
        ("2026-12-16T14:50:05.000Z", "2026-12-16T14:50:00.000Z", "MSFT", "LONG", 100.00, 99.50, 99.45, 100.50),
        ("2026-12-16T14:55:05.000Z", "2026-12-16T14:55:00.000Z", "META", "SHORT", 100.00, 100.50, 100.55, 99.40),
    ]
    dec_rows = []
    for decided, src_end, win_sym, side, entry, stop, stop_lim, target in cut_specs:
        for sym in SYMBOLS:
            if sym == win_sym:
                if side == "LONG":
                    prop = _long_proposal_dict(sym, src_end, entry=entry, stop=stop, stop_limit=stop_lim, target=target)
                    ans = _answers_dict(0.85, 0.65, 0.10)
                else:
                    prop = _short_proposal_dict(
                        sym, src_end, entry=entry, stop=stop, stop_limit=stop_lim, target=target
                    )
                    ans = _short_answers_dict(0.85, 0.65, 0.10)
                dec_rows.append(
                    _make_raw_row(
                        protocol=PROTOCOL_V49,
                        session=session,
                        decided=decided,
                        symbol=sym,
                        selected=True,
                        rejection=None,
                        visual_status="READY",
                        proposals=[prop],
                        answers=ans,
                    )
                )
            else:
                dec_rows.append(_make_raw_row(protocol=PROTOCOL_V49, session=session, decided=decided, symbol=sym))

    dec_path = tmp_path / "decisions.ndjson"
    dec_path.write_text("\n".join(json.dumps(r) for r in dec_rows) + "\n", encoding="utf-8")

    # Observed trips:
    # 1) AAPL matched LONG with share mismatch (99 vs 100) and worse live entry (100.00 vs sim 99.90)
    # 2) NVDA observed-only LONG (sim UNFILLABLE)
    # 3) META matched SHORT losing trade (so observed_long_only beats observed_all)
    # (MSFT is sim-only: unfilled live)
    obs_trips = [
        {
            "symbol": "AAPL",
            "side": "LONG",
            "decided": "2026-12-16T14:40:05.000Z",
            "placed": "2026-12-16T14:40:06.000Z",
            "firstFillAt": "2026-12-16T14:40:10.000Z",
            "lastEntryAt": "2026-12-16T14:40:11.000Z",
            "firstExitAt": "2026-12-16T14:42:10.000Z",
            "lastExitAt": "2026-12-16T14:42:12.000Z",
            "shares": 99,
            "entryMicros": 9_900_000_000,  # $100.00/sh
            "exitMicros": 9_959_400_000,  # $100.60/sh -> gross +$59.40
            "planRewardMicros": 60_000_000,
            "planRiskMicros": 50_000_000,
        },
        {
            "symbol": "NVDA",
            "side": "LONG",
            "decided": "2026-12-16T14:45:05.000Z",
            "placed": "2026-12-16T14:45:06.000Z",
            "firstFillAt": "2026-12-16T14:45:08.000Z",
            "lastEntryAt": "2026-12-16T14:45:09.000Z",
            "firstExitAt": "2026-12-16T14:46:10.000Z",
            "lastExitAt": "2026-12-16T14:46:12.000Z",
            "shares": 100,
            "entryMicros": 10_000_000_000,
            "exitMicros": 10_015_000_000,  # gross +$15.00
            "planRewardMicros": 60_000_000,
            "planRiskMicros": 50_000_000,
        },
        {
            "symbol": "META",
            "side": "SHORT",
            "decided": "2026-12-16T14:55:05.000Z",
            "placed": "2026-12-16T14:55:06.000Z",
            "firstFillAt": "2026-12-16T14:55:09.000Z",
            "lastEntryAt": "2026-12-16T14:55:10.000Z",
            "firstExitAt": "2026-12-16T14:57:05.000Z",
            "lastExitAt": "2026-12-16T14:57:06.000Z",
            "shares": 100,
            "entryMicros": 10_000_000_000,
            "exitMicros": 10_055_000_000,  # gross -$55.00
            "planRewardMicros": 60_000_000,
            "planRiskMicros": 50_000_000,
        },
    ]
    posted_fee = 630_000  # $0.63
    obs_path = tmp_path / "observed.json"
    obs_path.write_text(
        json.dumps({"protocol": PROTOCOL_V49, "feesMicrosByDay": {session: posted_fee}, "trips": obs_trips}),
        encoding="utf-8",
    )
    obs_sha = hashlib.sha256(obs_path.read_bytes()).hexdigest()
    dec_sha = hashlib.sha256(dec_path.read_bytes()).hexdigest()
    ohlcv_sha = hashlib.sha256(ohlcv_path.read_bytes()).hexdigest()

    out_path = tmp_path / "calibrated.json"
    rc = _main(
        [
            "--decisions",
            str(dec_path),
            "--decisions-sha256",
            dec_sha,
            "--ohlcv",
            str(ohlcv_path),
            "--ohlcv-sha256",
            ohlcv_sha,
            "--observed",
            str(obs_path),
            "--observed-sha256",
            obs_sha,
            "--output",
            str(out_path),
        ]
    )
    assert rc == 0
    report = json.loads(out_path.read_text(encoding="utf-8"))
    assert report["evidence_classification"]["is_simulated_proxy"] is True
    assert report["evidence_classification"]["is_executable_or_realized_earnings"] is False
    assert report["evidence_classification"]["outcome_calibration_applied"] is False
    assert report["evidence_classification"]["observed_tape_reconciled"] is True
    assert report["inputs"]["observed_sha256"] == obs_sha

    v49 = report["cohorts"][PROTOCOL_V49]
    for pol in v49["policies"]:
        assert pol["is_simulated_proxy"] is True
        assert pol["executable_earnings"] is False

    cal = v49["observed_calibration"]
    assert cal["proxy_vs_observed_headline"]["exact_identity_verified"] is True
    assert cal["proxy_vs_observed_headline"]["sim_trades"] == 3  # AAPL, MSFT, META
    assert cal["proxy_vs_observed_headline"]["obs_trades"] == 3  # AAPL, NVDA, META

    # Matched: AAPL (sim +$70 vs obs +$59.40 -> +$10.60: entry +$9.90, exit $0.00, share +$0.70)
    #        + META (sim -$50 vs obs -$55.00 -> +$5.00: entry $0.00, exit +$5.00, share $0.00)
    ma = cal["matched_attribution"]
    assert ma["matched_count"] == 2
    assert ma["share_mismatch_count"] == 1
    assert ma["filled_inside_decision_minute_count"] == 2
    assert ma["entry_price_advantage_usd"] == 9.9
    assert ma["exit_price_advantage_usd"] == 5.0
    assert ma["share_qty_diff_usd"] == 0.7
    assert ma["gross_diff_usd"] == 15.6

    # Unmatched: obs_only NVDA (+$15.00, UNFILLABLE), sim_only MSFT (+$50.00, TARGET)
    um = cal["unmatched_breakdown"]
    assert um["observed_only_count"] == 1
    assert um["observed_only_by_sim_status"] == {"UNFILLABLE": 1}
    assert um["observed_only_gross_usd"] == 15.0
    assert um["sim_only_count"] == 1
    assert um["sim_only_gross_usd"] == 50.0
    # Headline gross gap: 15.6 + 50.0 - 15.0 = 50.6
    assert cal["proxy_vs_observed_headline"]["gross_gap_usd"] == 50.6

    # Screen survival: observed_long_only keeps AAPL (+59.40) + NVDA (+15.00) = +74.40 gross
    screens = {s["name"]: s for s in cal["observed_screen_survival"]}
    long_sc = screens["observed_long_only"]
    assert long_sc["trades"] == 2
    assert long_sc["gross_usd"] == 74.4
    expected_turn = 9_900_000_000 + 9_959_400_000 + 10_000_000_000 + 10_015_000_000
    expected_full_n1 = round((74_400_000 - posted_fee - stress_cost_micros(expected_turn, 1)) / MICROS_PER_DOLLAR, 2)
    assert long_sc["full_posted_fees_basis"]["by_stress_bps"]["1"]["total_net_usd"] == expected_full_n1
    assert long_sc["proxy_comparison"]["survives_1bp_both_fee_bases"] is True
    assert long_sc["full_posted_fees_basis"]["fees_micros"] == posted_fee
    assert long_sc["kept_trade_reg_fees_basis"]["fees_micros"] < posted_fee


def test_five_codex_review_regressions() -> None:
    from dataclasses import replace

    from bayn_research.jev.selection_counterfactual import PolicySpec, proposal_census

    # 1. #4990614119: entry bar opens past protective stop -> STOP_GAP at open (never profitable stop fill!)
    p_long = _make_proposal(entry=100.00, stop=99.50, stop_limit=99.45, target=100.60, shares=100)
    bars_gap_long = {("AAPL", p_long.entry_min): _make_bar("AAPL", p_long.entry_min, 99.00, 99.20, 98.90, 99.10)}
    res_gl = simulate_proposal(p_long, bars_gap_long, SimConfig())
    assert res_gl.exit_reason == "STOP_GAP"
    assert res_gl.exit_price_micros == 99_000_000
    assert res_gl.gross_micros == 0
    assert res_gl.stop_limit_breached_gap is True

    # Under strict_trade_through_at_limit (fills at limit $100.00, exits at open $99.00 -> -$100 loss, never +$0!)
    res_gl_strict = simulate_proposal(
        p_long,
        bars_gap_long,
        SimConfig(entry_fill_mode="strict_trade_through_at_limit", stop_fill_mode="stop_limit_conservative"),
    )
    assert res_gl_strict.exit_reason == "STOP_GAP"
    assert res_gl_strict.exit_price_micros == 99_000_000
    assert res_gl_strict.gross_micros == -100_000_000

    # Symmetric SHORT entry gap above stop
    p_short = _make_proposal(side="SHORT", entry=100.00, stop=100.50, stop_limit=100.55, target=99.40, shares=100)
    bars_gap_short = {("AAPL", p_short.entry_min): _make_bar("AAPL", p_short.entry_min, 101.00, 101.20, 100.80, 101.10)}
    res_gs = simulate_proposal(p_short, bars_gap_short, SimConfig())
    assert res_gs.exit_reason == "STOP_GAP"
    assert res_gs.exit_price_micros == 101_000_000
    assert res_gs.gross_micros == 0
    assert res_gs.stop_limit_breached_gap is True

    # 2. #4990614124: missing entry bar marks replay complete_net_available=False (never zero return!)
    spec_all = PolicySpec("all", "all", lambda _x: True, lambda x: tie_break_key(x, x.scores.composite_rank))
    cut_missing = Cut(
        PROTOCOL_V49,
        "2026-12-16",
        p_long.decided,
        p_long.decided_min,
        p_long.entry_min,
        p_long.closes_min,
        (),
        (p_long,),
    )
    out_missing = replay_policy([cut_missing], ["2026-12-16"], spec_all, {}, SimConfig())
    assert out_missing["complete_net_available"] is False
    assert out_missing["by_stress_bps"]["1"]["complete_net_available"] is False
    assert out_missing["per_session"][0]["unfillable_counts"] == {}
    assert out_missing["per_session"][0]["incomplete_pricing_counts"] == {"MISSING_ENTRY_BAR": 1}

    # 3. #4990614127: v47 census uses v47 dual-0.70 gate (setup=0.75, stop=0.68 is score_rejected, NOT hidden_gate!)
    p_v47 = _make_proposal(
        protocol=PROTOCOL_V47,
        session="2026-12-14",
        decided="2026-12-14T15:00:05.000Z",
        setup_noul=0.75,
        stop_noul=0.68,
        rejection="UNSUPPORTED_OR_UNCERTAIN_JUDGMENTS",
        judgment_supported=False,
        judgment_rejection="JUDGMENT_UNCERTAIN",
    )
    bars_v47 = {
        ("AAPL", p_v47.entry_min): _make_bar("AAPL", p_v47.entry_min, 100.00, 100.10, 99.90, 100.05),
        ("AAPL", p_v47.entry_min + 1): _make_bar("AAPL", p_v47.entry_min + 1, 100.05, 100.70, 100.00, 100.65),
    }
    cut_v47 = Cut(
        PROTOCOL_V47, "2026-12-14", p_v47.decided, p_v47.decided_min, p_v47.entry_min, p_v47.closes_min, (), (p_v47,)
    )
    cen_v47 = proposal_census([cut_v47], bars_v47, SimConfig(), protocol=PROTOCOL_V47)
    assert cen_v47["by_gate"]["hidden_gate_rejected"]["n"] == 0
    assert cen_v47["by_gate"]["score_rejected"]["n"] == 1

    # 4. #4990614130: intrabar exit in minute m does NOT free slot for a decision made at m:05
    p_first = _make_proposal(decided="2026-12-16T15:00:05.000Z", symbol="AAPL", target=100.50, stop=99.50)
    # p_first enters at 15:01, exits intrabar at TARGET during 15:02
    p_same_min = _make_proposal(decided="2026-12-16T15:02:05.000Z", symbol="NVDA", target=100.50, stop=99.50)
    p_next_min = _make_proposal(decided="2026-12-16T15:03:05.000Z", symbol="MSFT", target=100.50, stop=99.50)
    m1 = p_first.entry_min  # 15:01
    bars_slot = {
        ("AAPL", m1): _make_bar("AAPL", m1, 100.00, 100.10, 99.90, 100.05),
        ("AAPL", m1 + 1): _make_bar("AAPL", m1 + 1, 100.05, 100.60, 100.00, 100.55),  # TARGET intrabar in 15:02
        ("NVDA", p_same_min.entry_min): _make_bar("NVDA", p_same_min.entry_min, 100.00, 100.10, 99.90, 100.05),
        ("NVDA", p_same_min.entry_min + 1): _make_bar("NVDA", p_same_min.entry_min + 1, 100.05, 100.60, 100.00, 100.55),
        ("MSFT", p_next_min.entry_min): _make_bar("MSFT", p_next_min.entry_min, 100.00, 100.10, 99.90, 100.05),
        ("MSFT", p_next_min.entry_min + 1): _make_bar("MSFT", p_next_min.entry_min + 1, 100.05, 100.60, 100.00, 100.55),
    }
    cuts_slot = [
        Cut(
            PROTOCOL_V49,
            "2026-12-16",
            p_first.decided,
            p_first.decided_min,
            p_first.entry_min,
            p_first.closes_min,
            (),
            (p_first,),
        ),
        Cut(
            PROTOCOL_V49,
            "2026-12-16",
            p_same_min.decided,
            p_same_min.decided_min,
            p_same_min.entry_min,
            p_same_min.closes_min,
            (),
            (p_same_min,),
        ),
        Cut(
            PROTOCOL_V49,
            "2026-12-16",
            p_next_min.decided,
            p_next_min.decided_min,
            p_next_min.entry_min,
            p_next_min.closes_min,
            (),
            (p_next_min,),
        ),
    ]
    out_slot = replay_policy(cuts_slot, ["2026-12-16"], spec_all, bars_slot, SimConfig())
    assert out_slot["slot_occupied_skips"] == 1
    assert out_slot["trades_filled"] == 2  # p_first and p_next_min (p_same_min blocked!)

    # 5. #4990614131: proposalId wins final tie-break over setup name
    p_base = _make_proposal(symbol="AAPL", setup="BASE_BREAKOUT", proposal_id="f" * 64)
    p_supp = replace(p_base, setup="SUPPORT_RECOVERY", proposal_id="0" * 64)
    # Alphabetically BASE_BREAKOUT < SUPPORT_RECOVERY, but proposalId 000.. < fff.. MUST win!
    assert min([p_base, p_supp], key=lambda x: tie_break_key(x, x.scores.composite_rank)).proposal_id == "0" * 64


# ---------------------------------------------------------------------------
# 6. Cross-review #83 regressions: TARGET_GAP, OHLC/zero-vol, incomplete-slot lock
# ---------------------------------------------------------------------------


def test_post_entry_open_through_target_precedes_stop_and_frees_slot_both_sides() -> None:
    from bayn_research.jev.selection_counterfactual import PolicySpec

    spec_all = PolicySpec("all", "all", lambda _x: True, lambda x: tie_break_key(x, x.scores.composite_rank))

    # LONG: entry=100, target=102, stop=99, stop_limit=98.95
    # Post-entry bar O=103, H=104, L=98, C=100 -> already opened above target 102 -> TARGET_GAP at 103
    p_long = _make_proposal(
        decided="2026-12-16T15:00:05.000Z",
        symbol="AAPL",
        side="LONG",
        entry=100.00,
        stop=99.00,
        stop_limit=98.95,
        target=102.00,
        shares=100,
    )
    p_long_next = _make_proposal(
        decided="2026-12-16T15:02:05.000Z",
        symbol="NVDA",
        side="LONG",
        entry=100.00,
        stop=99.00,
        stop_limit=98.95,
        target=102.00,
        shares=100,
    )
    m = p_long.entry_min  # 15:01
    bars_long = {
        ("AAPL", m): _make_bar("AAPL", m, 100.00, 100.50, 99.80, 100.20),
        ("AAPL", m + 1): _make_bar("AAPL", m + 1, 103.00, 104.00, 98.00, 100.00),  # 15:02 open >= target
        ("NVDA", p_long_next.entry_min): _make_bar("NVDA", p_long_next.entry_min, 100.00, 100.20, 99.90, 100.10),
        ("NVDA", p_long_next.entry_min + 1): _make_bar(
            "NVDA", p_long_next.entry_min + 1, 100.10, 102.10, 100.00, 102.05
        ),
    }
    res_l = simulate_proposal(p_long, bars_long, SimConfig())
    assert res_l.status == "FILLED"
    assert res_l.exit_reason == "TARGET_GAP"
    assert res_l.exit_price_micros == 103_000_000
    assert res_l.gross_micros == 300_000_000  # +$300.00
    assert res_l.exit_min == m + 1

    cuts_long = [
        Cut(
            PROTOCOL_V49,
            "2026-12-16",
            p_long.decided,
            p_long.decided_min,
            p_long.entry_min,
            p_long.closes_min,
            (),
            (p_long,),
        ),
        Cut(
            PROTOCOL_V49,
            "2026-12-16",
            p_long_next.decided,
            p_long_next.decided_min,
            p_long_next.entry_min,
            p_long_next.closes_min,
            (),
            (p_long_next,),
        ),
    ]
    out_l = replay_policy(cuts_long, ["2026-12-16"], spec_all, bars_long, SimConfig())
    assert out_l["slot_occupied_skips"] == 0
    assert out_l["trades_filled"] == 2
    assert out_l["exit_reasons"]["TARGET_GAP"] == 1

    # Symmetric SHORT: entry=100, target=98, stop=101, stop_limit=101.05
    # Post-entry bar O=97, H=102, L=96, C=100 -> already opened below target 98 -> TARGET_GAP at 97
    p_short = _make_proposal(
        decided="2026-12-16T15:00:05.000Z",
        symbol="AAPL",
        side="SHORT",
        entry=100.00,
        stop=101.00,
        stop_limit=101.05,
        target=98.00,
        shares=100,
    )
    p_short_next = _make_proposal(
        decided="2026-12-16T15:02:05.000Z",
        symbol="NVDA",
        side="SHORT",
        entry=100.00,
        stop=101.00,
        stop_limit=101.05,
        target=98.00,
        shares=100,
    )
    bars_short = {
        ("AAPL", m): _make_bar("AAPL", m, 100.00, 100.20, 99.50, 99.80),
        ("AAPL", m + 1): _make_bar("AAPL", m + 1, 97.00, 102.00, 96.00, 100.00),  # 15:02 open <= target
        ("NVDA", p_short_next.entry_min): _make_bar("NVDA", p_short_next.entry_min, 100.00, 100.10, 99.80, 99.90),
        ("NVDA", p_short_next.entry_min + 1): _make_bar(
            "NVDA", p_short_next.entry_min + 1, 99.90, 100.00, 97.90, 97.95
        ),
    }
    res_s = simulate_proposal(p_short, bars_short, SimConfig())
    assert res_s.status == "FILLED"
    assert res_s.exit_reason == "TARGET_GAP"
    assert res_s.exit_price_micros == 97_000_000
    assert res_s.gross_micros == 300_000_000  # +$300.00
    assert res_s.exit_min == m + 1

    cuts_short = [
        Cut(
            PROTOCOL_V49,
            "2026-12-16",
            p_short.decided,
            p_short.decided_min,
            p_short.entry_min,
            p_short.closes_min,
            (),
            (p_short,),
        ),
        Cut(
            PROTOCOL_V49,
            "2026-12-16",
            p_short_next.decided,
            p_short_next.decided_min,
            p_short_next.entry_min,
            p_short_next.closes_min,
            (),
            (p_short_next,),
        ),
    ]
    out_s = replay_policy(cuts_short, ["2026-12-16"], spec_all, bars_short, SimConfig())
    assert out_s["slot_occupied_skips"] == 0
    assert out_s["trades_filled"] == 2
    assert out_s["exit_reasons"]["TARGET_GAP"] == 1

    # Contrast: open strictly inside (stop, target) touching both -> conservative STOP, slot NOT free at exit_min:05
    bars_amb_long = {
        ("AAPL", m): _make_bar("AAPL", m, 100.00, 100.50, 99.80, 100.20),
        ("AAPL", m + 1): _make_bar("AAPL", m + 1, 100.00, 104.00, 98.00, 100.00),
        ("NVDA", p_long_next.entry_min): _make_bar("NVDA", p_long_next.entry_min, 100.00, 100.20, 99.90, 100.10),
        ("NVDA", p_long_next.entry_min + 1): _make_bar(
            "NVDA", p_long_next.entry_min + 1, 100.10, 102.10, 100.00, 102.05
        ),
    }
    res_al = simulate_proposal(p_long, bars_amb_long, SimConfig())
    assert res_al.exit_reason == "STOP"
    out_al = replay_policy(cuts_long, ["2026-12-16"], spec_all, bars_amb_long, SimConfig())
    assert out_al["slot_occupied_skips"] == 1
    assert out_al["trades_filled"] == 1

    bars_amb_short = {
        ("AAPL", m): _make_bar("AAPL", m, 100.00, 100.20, 99.50, 99.80),
        ("AAPL", m + 1): _make_bar("AAPL", m + 1, 100.00, 102.00, 96.00, 100.00),
        ("NVDA", p_short_next.entry_min): _make_bar("NVDA", p_short_next.entry_min, 100.00, 100.10, 99.80, 99.90),
        ("NVDA", p_short_next.entry_min + 1): _make_bar(
            "NVDA", p_short_next.entry_min + 1, 99.90, 100.00, 97.90, 97.95
        ),
    }
    res_as = simulate_proposal(p_short, bars_amb_short, SimConfig())
    assert res_as.exit_reason == "STOP"
    out_as = replay_policy(cuts_short, ["2026-12-16"], spec_all, bars_amb_short, SimConfig())
    assert out_as["slot_occupied_skips"] == 1
    assert out_as["trades_filled"] == 1


def test_malformed_ohlc_and_zero_volume_hold_exit_rejected(tmp_path: Path) -> None:
    from bayn_research.jev.selection_counterfactual import PolicySpec

    m = _min_of("2026-12-16T15:01:00Z")
    # Bar.__post_init__ rejects malformed OHLC bounds, non-positive prices, negative & bool volume
    for bad_kwargs in (
        {"open_micros": 105_000_000, "high_micros": 104_000_000, "low_micros": 99_000_000, "close_micros": 100_000_000},
        {"open_micros": 98_000_000, "high_micros": 104_000_000, "low_micros": 99_000_000, "close_micros": 100_000_000},
        {"open_micros": 100_000_000, "high_micros": 104_000_000, "low_micros": 99_000_000, "close_micros": 105_000_000},
        {"open_micros": 100_000_000, "high_micros": 104_000_000, "low_micros": 99_000_000, "close_micros": 98_000_000},
        {"open_micros": 100_000_000, "high_micros": 98_000_000, "low_micros": 102_000_000, "close_micros": 100_000_000},
        {"open_micros": 0, "high_micros": 104_000_000, "low_micros": 99_000_000, "close_micros": 100_000_000},
        {
            "open_micros": 100_000_000,
            "high_micros": 104_000_000,
            "low_micros": 99_000_000,
            "close_micros": 100_000_000,
            "volume": -1,
        },
        {
            "open_micros": 100_000_000,
            "high_micros": 104_000_000,
            "low_micros": 99_000_000,
            "close_micros": 100_000_000,
            "volume": True,
        },
    ):
        with pytest.raises(ValueError, match="Malformed OHLCV"):
            Bar(
                symbol="AAPL",
                minute=m,
                volume=bad_kwargs.get("volume", 100),
                open_micros=bad_kwargs["open_micros"],
                high_micros=bad_kwargs["high_micros"],
                low_micros=bad_kwargs["low_micros"],
                close_micros=bad_kwargs["close_micros"],
            )

    # load_ohlcv rejects malformed OHLC and boolean/negative volume
    for idx, row in enumerate(
        (
            {
                "symbol": "AAPL",
                "at": "2026-12-16T15:01:00Z",
                "open": 105,
                "high": 104,
                "low": 99,
                "close": 100,
                "volume": 10,
            },
            {
                "symbol": "AAPL",
                "at": "2026-12-16T15:01:00Z",
                "open": 100,
                "high": 104,
                "low": 99,
                "close": 98,
                "volume": 10,
            },
            {
                "symbol": "AAPL",
                "at": "2026-12-16T15:01:00Z",
                "open": 100,
                "high": 104,
                "low": 99,
                "close": 100,
                "volume": True,
            },
            {
                "symbol": "AAPL",
                "at": "2026-12-16T15:01:00Z",
                "open": 100,
                "high": 104,
                "low": 99,
                "close": 100,
                "volume": -5,
            },
        )
    ):
        p = tmp_path / f"bad_ohlcv_{idx}.json"
        p.write_text(json.dumps([row]), encoding="utf-8")
        with pytest.raises(ValueError):
            load_ohlcv(p)

    spec_all = PolicySpec("all", "all", lambda _x: True, lambda x: tie_break_key(x, x.scores.composite_rank))
    p1 = _make_proposal(decided="2026-12-16T15:00:05.000Z", symbol="AAPL", max_hold=2, target=102.00, stop=99.00)
    p2 = _make_proposal(decided="2026-12-16T15:05:05.000Z", symbol="NVDA", max_hold=2, target=100.50, stop=99.00)
    cuts = [
        Cut(PROTOCOL_V49, "2026-12-16", p1.decided, p1.decided_min, p1.entry_min, p1.closes_min, (), (p1,)),
        Cut(PROTOCOL_V49, "2026-12-16", p2.decided, p2.decided_min, p2.entry_min, p2.closes_min, (), (p2,)),
    ]

    # Zero-volume entry bar -> distinct unfillable INSUFFICIENT_VOLUME, session stays complete, p2 fills
    bars_zentry = {
        ("AAPL", p1.entry_min): _make_bar("AAPL", p1.entry_min, 100.00, 100.10, 99.90, 100.05, vol=0),
        ("NVDA", p2.entry_min): _make_bar("NVDA", p2.entry_min, 100.00, 100.10, 99.90, 100.05),
        ("NVDA", p2.entry_min + 1): _make_bar("NVDA", p2.entry_min + 1, 100.05, 100.60, 100.00, 100.55),
    }
    assert simulate_proposal(p1, bars_zentry, SimConfig()).status == "INSUFFICIENT_VOLUME"
    out_ze = replay_policy(cuts, ["2026-12-16"], spec_all, bars_zentry, SimConfig())
    assert out_ze["complete_net_available"] is True
    assert out_ze["unfillable_counts"] == {"INSUFFICIENT_VOLUME": 1}
    assert out_ze["incomplete_pricing_counts"] == {}
    assert out_ze["unknown_slot_skips"] == 0
    assert out_ze["trades_filled"] == 1

    # Zero-volume hold bar (even crossing target/stop) -> UNPRICED_ZERO_VOLUME_BAR, locks slot
    bars_zhold = {
        ("AAPL", p1.entry_min): _make_bar("AAPL", p1.entry_min, 100.00, 100.10, 99.90, 100.05),
        ("AAPL", p1.entry_min + 1): _make_bar("AAPL", p1.entry_min + 1, 103.00, 104.00, 98.00, 100.00, vol=0),
        ("NVDA", p2.entry_min): _make_bar("NVDA", p2.entry_min, 100.00, 100.10, 99.90, 100.05),
        ("NVDA", p2.entry_min + 1): _make_bar("NVDA", p2.entry_min + 1, 100.05, 100.60, 100.00, 100.55),
    }
    assert simulate_proposal(p1, bars_zhold, SimConfig()).status == "UNPRICED_ZERO_VOLUME_BAR"
    out_zh = replay_policy(cuts, ["2026-12-16"], spec_all, bars_zhold, SimConfig())
    assert out_zh["complete_net_available"] is False
    assert out_zh["unfillable_counts"] == {}
    assert out_zh["incomplete_pricing_counts"] == {"UNPRICED_ZERO_VOLUME_BAR": 1}
    assert out_zh["unknown_slot_skips"] == 1
    assert out_zh["trades_filled"] == 0

    # Zero-volume MAX_HOLD exit bar -> UNPRICED_ZERO_VOLUME_BAR, locks slot
    bars_zexit = {
        ("AAPL", p1.entry_min): _make_bar("AAPL", p1.entry_min, 100.00, 100.10, 99.90, 100.05),
        ("AAPL", p1.entry_min + 1): _make_bar("AAPL", p1.entry_min + 1, 100.05, 100.20, 99.95, 100.10),
        ("AAPL", p1.entry_min + 2): _make_bar("AAPL", p1.entry_min + 2, 100.10, 100.20, 100.00, 100.15, vol=0),
        ("NVDA", p2.entry_min): _make_bar("NVDA", p2.entry_min, 100.00, 100.10, 99.90, 100.05),
        ("NVDA", p2.entry_min + 1): _make_bar("NVDA", p2.entry_min + 1, 100.05, 100.60, 100.00, 100.55),
    }
    assert simulate_proposal(p1, bars_zexit, SimConfig()).status == "UNPRICED_ZERO_VOLUME_BAR"
    out_zx = replay_policy(cuts, ["2026-12-16"], spec_all, bars_zexit, SimConfig())
    assert out_zx["complete_net_available"] is False
    assert out_zx["incomplete_pricing_counts"] == {"UNPRICED_ZERO_VOLUME_BAR": 1}
    assert out_zx["unknown_slot_skips"] == 1
    assert out_zx["trades_filled"] == 0


def test_incomplete_pricing_locks_slot_across_policy_and_calibration_keeping_unfillable_distinct() -> None:
    from bayn_research.jev.selection_counterfactual import (
        UNKNOWN_SLOT_STATUS,
        ObservedTape,
        ObservedTrip,
        PolicySpec,
        reconcile_observed_tape,
    )

    spec_all = PolicySpec("all", "all", lambda _x: True, lambda x: tie_break_key(x, x.scores.composite_rank))
    sessions = ["2026-12-16", "2026-12-17"]

    s1_p1 = _make_proposal(
        session="2026-12-16",
        decided="2026-12-16T15:00:05.000Z",
        symbol="AAPL",
        selected_row=True,
        max_hold=2,
        target=102.00,
        stop=99.00,
    )
    s1_p2 = _make_proposal(
        session="2026-12-16",
        decided="2026-12-16T15:10:05.000Z",
        symbol="NVDA",
        selected_row=True,
        max_hold=2,
        target=100.50,
        stop=99.00,
    )
    s2_p1 = _make_proposal(
        session="2026-12-17",
        decided="2026-12-17T15:00:05.000Z",
        symbol="MSFT",
        selected_row=True,
        max_hold=2,
        target=100.50,
        stop=99.00,
    )
    cuts = [
        Cut(
            PROTOCOL_V49,
            "2026-12-16",
            s1_p1.decided,
            s1_p1.decided_min,
            s1_p1.entry_min,
            s1_p1.closes_min,
            (),
            (s1_p1,),
        ),
        Cut(
            PROTOCOL_V49,
            "2026-12-16",
            s1_p2.decided,
            s1_p2.decided_min,
            s1_p2.entry_min,
            s1_p2.closes_min,
            (),
            (s1_p2,),
        ),
        Cut(
            PROTOCOL_V49,
            "2026-12-17",
            s2_p1.decided,
            s2_p1.decided_min,
            s2_p1.entry_min,
            s2_p1.closes_min,
            (),
            (s2_p1,),
        ),
    ]

    valid_tail = {
        ("NVDA", s1_p2.entry_min): _make_bar("NVDA", s1_p2.entry_min, 100.00, 100.10, 99.90, 100.05),
        ("NVDA", s1_p2.entry_min + 1): _make_bar("NVDA", s1_p2.entry_min + 1, 100.05, 100.60, 100.00, 100.55),
        ("MSFT", s2_p1.entry_min): _make_bar("MSFT", s2_p1.entry_min, 100.00, 100.10, 99.90, 100.05),
        ("MSFT", s2_p1.entry_min + 1): _make_bar("MSFT", s2_p1.entry_min + 1, 100.05, 100.60, 100.00, 100.55),
    }

    for mode, bars, expected_status in (
        ("missing_entry", dict(valid_tail), "MISSING_ENTRY_BAR"),
        (
            "missing_hold",
            {
                **valid_tail,
                ("AAPL", s1_p1.entry_min): _make_bar("AAPL", s1_p1.entry_min, 100.00, 100.10, 99.90, 100.05),
                # s1_p1.entry_min + 1 intentionally missing
            },
            "UNPRICED_MISSING_BAR",
        ),
    ):
        out = replay_policy(cuts, sessions, spec_all, bars, SimConfig())
        s1_out, s2_out = out["per_session"]
        assert s1_out["complete_net_available"] is False, mode
        assert s1_out["gross_usd"] is None
        assert s1_out["reg_fees_usd"] is None
        assert s1_out["turnover_usd"] is None
        assert s1_out["net_usd_by_stress_bps"]["1"] is None
        assert s1_out["trades_filled"] == 0
        assert s1_out["unknown_slot_skips"] == 1
        assert s1_out["slot_occupied_skips"] == 0
        assert s1_out["unfillable_counts"] == {}
        assert s1_out["incomplete_pricing_counts"] == {expected_status: 1}

        # Session 2 remains isolated and complete
        assert s2_out["complete_net_available"] is True
        assert s2_out["trades_filled"] == 1
        assert s2_out["net_usd_by_stress_bps"]["1"] is not None

        assert out["complete_net_available"] is False
        assert out["gross_usd"] is None
        assert out["reg_fees_usd"] is None
        assert out["turnover_usd"] is None
        assert out["unknown_slot_skips"] == 1

        # Oracle also fails closed on incomplete session while isolating complete session
        ora = weighted_interval_oracle([s1_p1, s1_p2, s2_p1], sessions, bars, SimConfig())
        assert ora["complete_net_available"] is False
        assert ora["total_net_1bp_usd"] is None
        assert ora["per_session"][0]["complete_net_available"] is False
        assert ora["per_session"][0]["net_1bp_usd"] is None
        assert ora["per_session"][1]["complete_net_available"] is True
        assert ora["per_session"][1]["net_1bp_usd"] is not None

        # Same slot lock and incomplete session totals inside reconcile_observed_tape
        obs = ObservedTape(
            sha256="a" * 64,
            protocol=PROTOCOL_V49,
            fees_micros_by_day={"2026-12-16": 200_000, "2026-12-17": 100_000},
            trips=(
                ObservedTrip(
                    symbol="AAPL",
                    side="LONG",
                    session="2026-12-16",
                    decided=s1_p1.decided,
                    placed="2026-12-16T15:00:06.000Z",
                    first_fill_at="2026-12-16T15:01:02.000Z",
                    last_entry_at="2026-12-16T15:01:02.000Z",
                    first_exit_at="2026-12-16T15:02:02.000Z",
                    last_exit_at="2026-12-16T15:02:02.000Z",
                    shares=100,
                    entry_micros=10_000_000_000,
                    exit_micros=10_020_000_000,
                    plan_reward_micros=200_000_000,
                    plan_risk_micros=100_000_000,
                ),
                ObservedTrip(
                    symbol="NVDA",
                    side="LONG",
                    session="2026-12-16",
                    decided=s1_p2.decided,
                    placed="2026-12-16T15:10:06.000Z",
                    first_fill_at="2026-12-16T15:11:02.000Z",
                    last_entry_at="2026-12-16T15:11:02.000Z",
                    first_exit_at="2026-12-16T15:12:02.000Z",
                    last_exit_at="2026-12-16T15:12:02.000Z",
                    shares=100,
                    entry_micros=10_000_000_000,
                    exit_micros=10_050_000_000,
                    plan_reward_micros=50_000_000,
                    plan_risk_micros=100_000_000,
                ),
                ObservedTrip(
                    symbol="MSFT",
                    side="LONG",
                    session="2026-12-17",
                    decided=s2_p1.decided,
                    placed="2026-12-17T15:00:06.000Z",
                    first_fill_at="2026-12-17T15:01:02.000Z",
                    last_entry_at="2026-12-17T15:01:02.000Z",
                    first_exit_at="2026-12-17T15:02:02.000Z",
                    last_exit_at="2026-12-17T15:02:02.000Z",
                    shares=100,
                    entry_micros=10_000_000_000,
                    exit_micros=10_050_000_000,
                    plan_reward_micros=50_000_000,
                    plan_risk_micros=100_000_000,
                ),
            ),
        )
        cal = reconcile_observed_tape(obs, cuts, sessions, bars, SimConfig(), {"actual_recorded": out})
        dd1, dd2 = cal["daily_divergence"]
        assert dd1["sim_complete_net_available"] is False
        assert dd1["sim_gross_usd"] is None
        assert dd1["gross_gap_usd"] is None
        assert dd1["sim_net1bp_usd"] is None
        assert dd1["net1bp_gap_usd"] is None
        assert dd1["observed_gross_usd"] == 70.0
        assert dd2["sim_complete_net_available"] is True
        assert dd2["sim_gross_usd"] == 50.0
        assert dd2["gross_gap_usd"] == 0.0

        hl = cal["proxy_vs_observed_headline"]
        assert hl["sim_complete_net_available"] is False
        assert hl["exact_identity_verified"] is False
        assert hl["unknown_slot_skips"] == 1
        assert hl["incomplete_pricing_counts"] == {expected_status: 1}
        assert hl["sim_gross_usd"] is None
        assert hl["sim_net1bp_usd"] is None
        assert hl["obs_gross_usd"] == 120.0
        assert cal["unmatched_breakdown"]["observed_only_by_sim_status"] == {
            expected_status: 1,
            UNKNOWN_SLOT_STATUS: 1,
        }

    # Contrast: known UNFILLABLE entry does NOT lock the slot or mark the session incomplete
    bars_unfillable = {
        **valid_tail,
        ("AAPL", s1_p1.entry_min): _make_bar("AAPL", s1_p1.entry_min, 101.00, 101.50, 100.50, 101.20),
    }
    out_unf = replay_policy(cuts, sessions, spec_all, bars_unfillable, SimConfig())
    assert out_unf["complete_net_available"] is True
    assert out_unf["per_session"][0]["unfillable_counts"] == {"UNFILLABLE": 1}
    assert out_unf["per_session"][0]["incomplete_pricing_counts"] == {}
    assert out_unf["per_session"][0]["unknown_slot_skips"] == 0
    assert out_unf["per_session"][0]["trades_filled"] == 1
    assert out_unf["trades_filled"] == 2


# ---------------------------------------------------------------------------
# 7. Proposal-level qualification (#90 / Codex #4990653000) & sibling tests
# ---------------------------------------------------------------------------


def _two_setup_answers(
    *,
    sr_setup: float,
    sr_stop: float,
    bb_setup: float,
    bb_stop: float,
    exh: float = 0.10,
) -> dict:
    ans = _answers_dict(sr_setup, sr_stop, exh)
    ans["equity_base_breakout_confirmed"] = {"type": "noul", "noul": bb_setup}
    ans["equity_base_breakout_stop_invalidates"] = {"type": "noul", "noul": bb_stop}
    ans["equity_base_breakout_setup_cleanliness"] = {"type": "score", "score": 3.0}
    ans["equity_base_breakout_momentum_conviction"] = {"type": "score", "score": 2.5}
    ans["equity_base_breakout_path_clarity"] = {"type": "score", "score": 3.5}
    return ans


def _make_ohlcv_window(path: Path) -> Path:
    rows = []
    for sess in ("2026-12-14", "2026-12-16"):
        open_dt = datetime.fromisoformat(f"{sess}T14:30:00+00:00")
        for sym in SYMBOLS:
            for offset in range(60):
                dt = open_dt + timedelta(minutes=offset)
                # Entry bars (offset 31 and 41) touch 100.00; next bar hits 101.10 cleanly
                if offset in (32, 42):
                    o, h, lo, c = 100.05, 101.20, 99.95, 101.10
                else:
                    o, h, lo, c = 100.00, 100.20, 99.90, 100.05
                rows.append(
                    {
                        "symbol": sym,
                        "at": dt.strftime("%Y-%m-%dT%H:%M:%SZ"),
                        "open": o,
                        "high": h,
                        "low": lo,
                        "close": c,
                        "volume": 50_000,
                    }
                )
    path.write_text(json.dumps(rows), encoding="utf-8")
    return path


def test_proposal_level_qualification_siblings_and_tiebreaks(tmp_path: Path) -> None:
    ohlcv_path = _make_ohlcv_window(tmp_path / "ohlcv.json")
    dec_rows: list[dict] = []

    # Cut 1 (v49, 15:00:05): AAPL has TWO score-passing siblings on the same selected row:
    # - Sibling A (SUPPORT_RECOVERY): HIGHER composite_rank (0.90, 0.70), smaller proposalId 000..0,
    #   higher target 101.00, but OBSTRUCTED (judgmentSupported=False, OBJECTIVE_OBSTRUCTED).
    # - Sibling B (BASE_BREAKOUT): LOWER composite_rank (0.80, 0.65), larger proposalId fff..f,
    #   target 100.60, SUPPORTED (judgmentSupported=True, None).
    dec1 = "2026-12-16T15:00:05.000Z"
    src1 = "2026-12-16T15:00:00.000Z"
    sib_a = {
        **_long_proposal_dict("AAPL", src1, entry=100.00, stop=99.50, stop_limit=99.45, target=101.00, shares=100),
        "proposalId": "0" * 64,
        "judgmentSupported": False,
        "judgmentRejection": "OBJECTIVE_OBSTRUCTED",
    }
    sib_b = {
        **_long_proposal_dict("AAPL", src1, entry=100.00, stop=99.50, stop_limit=99.45, target=100.60, shares=100),
        "source": {"setup": "BASE_BREAKOUT", "targetBasis": "OBSERVED_RESISTANCE"},
        "proposalId": "f" * 64,
        "judgmentSupported": True,
        "judgmentRejection": None,
    }
    for sym in SYMBOLS:
        if sym == "AAPL":
            dec_rows.append(
                _make_raw_row(
                    protocol=PROTOCOL_V49,
                    session="2026-12-16",
                    decided=dec1,
                    symbol=sym,
                    selected=True,
                    rejection=None,
                    visual_status="READY",
                    proposals=[sib_a, sib_b],
                    answers=_two_setup_answers(sr_setup=0.90, sr_stop=0.70, bb_setup=0.80, bb_stop=0.65),
                )
            )
        else:
            dec_rows.append(_make_raw_row(protocol=PROTOCOL_V49, session="2026-12-16", decided=dec1, symbol=sym))

    # Cut 2 (v49, 15:10:05): NVDA has TWO supported siblings with identical scores & loss -> proposalId tie-break!
    dec2 = "2026-12-16T15:10:05.000Z"
    src2 = "2026-12-16T15:10:00.000Z"
    tie_hi = {
        **_long_proposal_dict("NVDA", src2, entry=100.00, stop=99.50, stop_limit=99.45, target=100.80, shares=100),
        "source": {"setup": "BASE_BREAKOUT", "targetBasis": "OBSERVED_RESISTANCE"},
        "proposalId": "2" * 64,
        "judgmentSupported": True,
        "judgmentRejection": None,
    }
    tie_lo = {
        **_long_proposal_dict("NVDA", src2, entry=100.00, stop=99.50, stop_limit=99.45, target=100.40, shares=100),
        "proposalId": "1" * 64,
        "judgmentSupported": True,
        "judgmentRejection": None,
    }
    for sym in SYMBOLS:
        if sym == "NVDA":
            dec_rows.append(
                _make_raw_row(
                    protocol=PROTOCOL_V49,
                    session="2026-12-16",
                    decided=dec2,
                    symbol=sym,
                    selected=True,
                    rejection=None,
                    visual_status="READY",
                    proposals=[tie_hi, tie_lo],
                    answers=_two_setup_answers(sr_setup=0.80, sr_stop=0.65, bb_setup=0.80, bb_stop=0.65),
                )
            )
        else:
            dec_rows.append(_make_raw_row(protocol=PROTOCOL_V49, session="2026-12-16", decided=dec2, symbol=sym))

    # Cut 3 (v47, 15:00:05): MSFT has two score-passing siblings (one OBJECTIVE_OBSTRUCTED, one supported)
    dec_v47 = "2026-12-14T15:00:05.000Z"
    src_v47 = "2026-12-14T15:00:00.000Z"
    v47_obs = {
        **_long_proposal_dict("MSFT", src_v47, entry=100.00, stop=99.50, stop_limit=99.45, target=101.00, shares=100),
        "proposalId": "a" * 64,
        "judgmentSupported": False,
        "judgmentRejection": "OBJECTIVE_OBSTRUCTED",
    }
    v47_ok = {
        **_long_proposal_dict("MSFT", src_v47, entry=100.00, stop=99.50, stop_limit=99.45, target=100.55, shares=100),
        "source": {"setup": "BASE_BREAKOUT", "targetBasis": "OBSERVED_RESISTANCE"},
        "proposalId": "b" * 64,
        "judgmentSupported": True,
        "judgmentRejection": None,
    }
    for sym in SYMBOLS:
        if sym == "MSFT":
            dec_rows.append(
                _make_raw_row(
                    protocol=PROTOCOL_V47,
                    session="2026-12-14",
                    decided=dec_v47,
                    symbol=sym,
                    selected=True,
                    rejection=None,
                    visual_status="READY",
                    proposals=[v47_obs, v47_ok],
                    answers=_two_setup_answers(sr_setup=0.90, sr_stop=0.80, bb_setup=0.75, bb_stop=0.75),
                )
            )
        else:
            dec_rows.append(_make_raw_row(protocol=PROTOCOL_V47, session="2026-12-14", decided=dec_v47, symbol=sym))

    dec_path = tmp_path / "decisions-qualified.ndjson"
    dec_path.write_text("\n".join(json.dumps(r) for r in dec_rows) + "\n", encoding="utf-8")

    # Observed tape matches Sibling B (gain $60, loss $50) and NVDA tie_lo (gain $40, loss $50)
    obs_path = tmp_path / "observed.json"
    obs_path.write_text(
        json.dumps(
            {
                "protocol": PROTOCOL_V49,
                "feesMicrosByDay": {"2026-12-16": 440_000},
                "trips": [
                    {
                        "symbol": "AAPL",
                        "side": "LONG",
                        "decided": dec1,
                        "placed": "2026-12-16T15:00:06.000Z",
                        "firstFillAt": "2026-12-16T15:01:02.000Z",
                        "lastEntryAt": "2026-12-16T15:01:02.000Z",
                        "firstExitAt": "2026-12-16T15:02:02.000Z",
                        "lastExitAt": "2026-12-16T15:02:02.000Z",
                        "shares": 100,
                        "entryMicros": 10_000_000_000,
                        "exitMicros": 10_060_000_000,
                        "planRewardMicros": 60_000_000,
                        "planRiskMicros": 50_000_000,
                    },
                    {
                        "symbol": "NVDA",
                        "side": "LONG",
                        "decided": dec2,
                        "placed": "2026-12-16T15:10:06.000Z",
                        "firstFillAt": "2026-12-16T15:11:02.000Z",
                        "lastEntryAt": "2026-12-16T15:11:02.000Z",
                        "firstExitAt": "2026-12-16T15:12:02.000Z",
                        "lastExitAt": "2026-12-16T15:12:02.000Z",
                        "shares": 100,
                        "entryMicros": 10_000_000_000,
                        "exitMicros": 10_040_000_000,
                        "planRewardMicros": 40_000_000,
                        "planRiskMicros": 50_000_000,
                    },
                ],
            }
        ),
        encoding="utf-8",
    )

    report = run_analysis(dec_path, ohlcv_path, observed_path=obs_path)
    assert report["inputs"]["proposal_ids_present"] is True
    assert "proposal_qualification_present" not in report["inputs"]

    v49 = report["cohorts"][PROTOCOL_V49]
    repro = v49["reproduction"]
    assert repro["matched_cuts"] == 2
    assert repro["hidden_gate_rejected_count"] == 1
    hg = repro["hidden_gate_rejected_rows"][0]
    assert hg["symbol"] == "AAPL"
    assert hg["proposal_id"] == "0" * 64
    assert hg["rejection"] is None
    assert hg["judgment_rejection"] == "OBJECTIVE_OBSTRUCTED"

    pols = {p["name"]: p for p in v49["policies"]}
    # Supported siblings only: AAPL Sibling B (+$60) + NVDA tie_lo (+$40) = +$100.00
    assert pols["actual_recorded"]["gross_usd"] == 100.0
    assert pols["accepted_reproduced"]["gross_usd"] == 100.0
    # accepted_rank_gain_usd still excludes obstructed Sibling A (+$100) and picks tie_hi (+$80) on NVDA -> $140
    assert pols["accepted_rank_gain_usd"]["gross_usd"] == 140.0
    # Unqualified score_gate_only / all_funded pick obstructed Sibling A (+$100) + tie_lo (+$40) = $140
    assert pols["score_gate_only"]["gross_usd"] == 140.0
    assert pols["all_funded_composite_rank"]["gross_usd"] == 140.0

    # Census segregates Sibling A into hidden_gate_rejected and Sibling B + NVDA siblings into protocol_accepted
    cen = v49["census"]
    assert cen["by_gate"]["protocol_accepted"]["n"] == 3
    assert cen["by_gate"]["hidden_gate_rejected"]["n"] == 1

    # Observed calibration matched Sibling B and NVDA tie_lo with zero gross gap
    cal = v49["observed_calibration"]
    assert cal["proxy_vs_observed_headline"]["exact_identity_verified"] is True
    assert cal["proxy_vs_observed_headline"]["gross_gap_usd"] == 0.0

    # v47 sibling qualification also keeps only v47_ok (+$55) and logs v47_obs
    v47 = report["cohorts"][PROTOCOL_V47]
    assert v47["reproduction"]["matched_cuts"] == 1
    assert v47["reproduction"]["hidden_gate_rejected_count"] == 1
    assert v47["reproduction"]["hidden_gate_rejected_rows"][0]["proposal_id"] == "a" * 64
    v47_pols = {p["name"]: p for p in v47["policies"]}
    assert v47_pols["actual_recorded"]["gross_usd"] == 55.0
    assert v47_pols["score_gate_only"]["gross_usd"] == 100.0


def test_proposal_qualification_validation_and_ambiguity_fail_closed(tmp_path: Path) -> None:
    ohlcv_path = _make_ohlcv_window(tmp_path / "ohlcv.json")
    _, bars, universe = load_ohlcv(ohlcv_path)
    dec = "2026-12-16T15:00:05.000Z"
    src = "2026-12-16T15:00:00.000Z"

    def _write_cut(
        name: str,
        *,
        protocol: str = PROTOCOL_V49,
        session: str = "2026-12-16",
        decided: str = dec,
        proposals: list[dict],
        answers: dict,
        rejection: str | None = None,
        selected: bool = True,
        extra_ready_row: dict | None = None,
    ) -> Path:
        rows = []
        for sym in SYMBOLS:
            if sym == "AAPL":
                rows.append(
                    _make_raw_row(
                        protocol=protocol,
                        session=session,
                        decided=decided,
                        symbol=sym,
                        selected=selected,
                        rejection=rejection,
                        visual_status="READY",
                        proposals=proposals,
                        answers=answers,
                    )
                )
            elif extra_ready_row is not None and sym == extra_ready_row["symbol"]:
                rows.append(extra_ready_row)
            else:
                rows.append(_make_raw_row(protocol=protocol, session=session, decided=decided, symbol=sym))
        p = tmp_path / f"{name}.ndjson"
        p.write_text("\n".join(json.dumps(r) for r in rows) + "\n", encoding="utf-8")
        return p

    def _strip_qual(prop: dict) -> dict:
        return {k: v for k, v in prop.items() if k not in ("judgmentSupported", "judgmentRejection")}

    base_a = _strip_qual(
        {
            **_long_proposal_dict("AAPL", src, entry=100.00, stop=99.50, stop_limit=99.45, target=101.00, shares=100),
            "proposalId": "0" * 64,
        }
    )
    base_b = _strip_qual(
        {
            **_long_proposal_dict("AAPL", src, entry=100.00, stop=99.50, stop_limit=99.45, target=100.60, shares=100),
            "source": {"setup": "BASE_BREAKOUT", "targetBasis": "OBSERVED_RESISTANCE"},
            "proposalId": "f" * 64,
        }
    )
    pass_ans = _two_setup_answers(sr_setup=0.90, sr_stop=0.70, bb_setup=0.80, bb_stop=0.65)
    sr_fail_ans = _two_setup_answers(sr_setup=0.20, sr_stop=0.70, bb_setup=0.80, bb_stop=0.65)

    # 0. Direct Proposal(...) constructor invariants enforce required qualification contract
    with pytest.raises(ValueError, match="boolean judgment_supported"):
        _make_proposal(judgment_supported=1, judgment_rejection=None)  # type: ignore[arg-type]
    with pytest.raises(ValueError, match="non-null judgment_rejection"):
        _make_proposal(judgment_supported=True, judgment_rejection="OBJECTIVE_OBSTRUCTED")
    with pytest.raises(ValueError, match="invalid judgment_rejection"):
        _make_proposal(judgment_supported=False, judgment_rejection=None)
    with pytest.raises(ValueError, match="invalid judgment_rejection"):
        _make_proposal(judgment_supported=False, judgment_rejection="BAD_REASON")

    # 1. Missing BOTH qualification fields on a single proposal (selected & unselected rows)
    with pytest.raises(
        ValueError, match=r"Missing required proposal qualification field\(s\) judgmentSupported, judgmentRejection"
    ):
        load_decisions(_write_cut("missing_both_selected", proposals=[base_a], answers=pass_ans), bars, universe)
    with pytest.raises(
        ValueError, match=r"Missing required proposal qualification field\(s\) judgmentSupported, judgmentRejection"
    ):
        load_decisions(
            _write_cut(
                "missing_both_unselected",
                proposals=[base_a],
                answers=pass_ans,
                rejection="UNSUPPORTED_OR_UNCERTAIN_JUDGMENTS",
                selected=False,
            ),
            bars,
            universe,
        )

    # 2. Missing fields in unselected rows (even when selected AAPL is fully qualified)
    for case_name, nvda_prop, nvda_rej in (
        (
            "unselected_missing_both_null_rej",
            _strip_qual(
                {
                    **_long_proposal_dict("NVDA", src, entry=100.00, stop=99.50, stop_limit=99.45, target=100.60),
                    "proposalId": "d" * 64,
                }
            ),
            None,
        ),
        (
            "unselected_missing_both_unsupp_rej",
            _strip_qual(
                {
                    **_long_proposal_dict("NVDA", src, entry=100.00, stop=99.50, stop_limit=99.45, target=100.60),
                    "proposalId": "d" * 64,
                }
            ),
            "UNSUPPORTED_OR_UNCERTAIN_JUDGMENTS",
        ),
        (
            "unselected_missing_js",
            {
                k: v
                for k, v in {
                    **_long_proposal_dict("NVDA", src, entry=100.00, stop=99.50, stop_limit=99.45, target=100.60),
                    "proposalId": "d" * 64,
                }.items()
                if k != "judgmentSupported"
            },
            None,
        ),
        (
            "unselected_missing_jr",
            {
                k: v
                for k, v in {
                    **_long_proposal_dict("NVDA", src, entry=100.00, stop=99.50, stop_limit=99.45, target=100.60),
                    "proposalId": "d" * 64,
                }.items()
                if k != "judgmentRejection"
            },
            None,
        ),
    ):
        nvda_row = _make_raw_row(
            protocol=PROTOCOL_V49,
            session="2026-12-16",
            decided=dec,
            symbol="NVDA",
            selected=False,
            rejection=nvda_rej,
            visual_status="READY",
            proposals=[nvda_prop],
            answers=_answers_dict(0.85, 0.70),
        )
        with pytest.raises(ValueError, match="Missing required proposal qualification"):
            load_decisions(
                _write_cut(
                    case_name,
                    proposals=[{**base_a, "judgmentSupported": True, "judgmentRejection": None}],
                    answers=pass_ans,
                    extra_ready_row=nvda_row,
                ),
                bars,
                universe,
            )

    # 3. Sibling ambiguity (all legacy multi-sibling patterns MUST fail closed — no legacy fallback)
    with pytest.raises(ValueError, match="Missing required proposal qualification"):
        load_decisions(
            _write_cut("ambig_legacy_two_pass", proposals=[base_a, base_b], answers=pass_ans), bars, universe
        )
    with pytest.raises(ValueError, match="Missing required proposal qualification"):
        load_decisions(
            _write_cut(
                "ambig_legacy_all_rej",
                proposals=[base_a, base_b],
                answers=pass_ans,
                rejection="UNSUPPORTED_OR_UNCERTAIN_JUDGMENTS",
                selected=False,
            ),
            bars,
            universe,
        )
    with pytest.raises(ValueError, match="Missing required proposal qualification"):
        load_decisions(
            _write_cut("ambig_legacy_one_pass", proposals=[base_a, base_b], answers=sr_fail_ans), bars, universe
        )

    # 4. Partial fields on a single proposal
    with pytest.raises(ValueError, match="Missing required proposal qualification field\\(s\\) judgmentRejection"):
        load_decisions(
            _write_cut("partial_js", proposals=[{**base_a, "judgmentSupported": True}], answers=pass_ans),
            bars,
            universe,
        )
    with pytest.raises(ValueError, match="Missing required proposal qualification field\\(s\\) judgmentSupported"):
        load_decisions(
            _write_cut("partial_jr", proposals=[{**base_a, "judgmentRejection": None}], answers=pass_ans),
            bars,
            universe,
        )

    # 5. Mixed coverage within the same row (one sibling qualified, one missing both fields)
    with pytest.raises(ValueError, match="Missing required proposal qualification"):
        load_decisions(
            _write_cut(
                "mixed_within_row",
                proposals=[{**base_a, "judgmentSupported": True, "judgmentRejection": None}, base_b],
                answers=pass_ans,
            ),
            bars,
            universe,
        )

    # 6. Type & enum mismatches
    with pytest.raises(ValueError, match="boolean judgmentSupported"):
        load_decisions(
            _write_cut(
                "non_bool",
                proposals=[{**base_a, "judgmentSupported": 1, "judgmentRejection": None}],
                answers=pass_ans,
            ),
            bars,
            universe,
        )
    with pytest.raises(ValueError, match="non-null judgmentRejection"):
        load_decisions(
            _write_cut(
                "supp_with_rej",
                proposals=[{**base_a, "judgmentSupported": True, "judgmentRejection": "OBJECTIVE_OBSTRUCTED"}],
                answers=pass_ans,
            ),
            bars,
            universe,
        )
    with pytest.raises(ValueError, match="invalid judgmentRejection"):
        load_decisions(
            _write_cut(
                "unsupp_null",
                proposals=[{**base_a, "judgmentSupported": False, "judgmentRejection": None}],
                answers=pass_ans,
                rejection="UNSUPPORTED_OR_UNCERTAIN_JUDGMENTS",
                selected=False,
            ),
            bars,
            universe,
        )
    with pytest.raises(ValueError, match="invalid judgmentRejection"):
        load_decisions(
            _write_cut(
                "unsupp_bad_enum",
                proposals=[{**base_a, "judgmentSupported": False, "judgmentRejection": "BAD_REASON"}],
                answers=pass_ans,
                rejection="UNSUPPORTED_OR_UNCERTAIN_JUDGMENTS",
                selected=False,
            ),
            bars,
            universe,
        )

    # 7. Score-gate disagreements
    with pytest.raises(ValueError, match="disagrees with failing"):
        load_decisions(
            _write_cut(
                "supp_fail_gate",
                proposals=[{**base_a, "judgmentSupported": True, "judgmentRejection": None}],
                answers=sr_fail_ans,
            ),
            bars,
            universe,
        )
    with pytest.raises(ValueError, match="disagrees with score gate reason"):
        load_decisions(
            _write_cut(
                "wrong_score_reason",
                proposals=[{**base_a, "judgmentSupported": False, "judgmentRejection": "OBJECTIVE_OBSTRUCTED"}],
                answers=sr_fail_ans,
                rejection="UNSUPPORTED_OR_UNCERTAIN_JUDGMENTS",
                selected=False,
            ),
            bars,
            universe,
        )
    with pytest.raises(ValueError, match="invalid hidden-gate reason"):
        load_decisions(
            _write_cut(
                "setup_unsupp_on_pass",
                proposals=[{**base_a, "judgmentSupported": False, "judgmentRejection": "SETUP_UNSUPPORTED"}],
                answers=pass_ans,
                rejection="UNSUPPORTED_OR_UNCERTAIN_JUDGMENTS",
                selected=False,
            ),
            bars,
            universe,
        )
    v47_dec = "2026-12-14T15:00:05.000Z"
    v47_src = "2026-12-14T15:00:00.000Z"
    v47_prop = {
        **_long_proposal_dict("AAPL", v47_src, entry=100.00, stop=99.50, stop_limit=99.45, target=101.00, shares=100),
        "proposalId": "c" * 64,
        "judgmentSupported": False,
        "judgmentRejection": "INVALIDATION_UNSUPPORTED",
    }
    with pytest.raises(ValueError, match="invalid hidden-gate reason"):
        load_decisions(
            _write_cut(
                "v47_invalidation_on_pass",
                protocol=PROTOCOL_V47,
                session="2026-12-14",
                decided=v47_dec,
                proposals=[v47_prop],
                answers=_answers_dict(0.80, 0.80),
                rejection="UNSUPPORTED_OR_UNCERTAIN_JUDGMENTS",
                selected=False,
            ),
            bars,
            universe,
        )

    # 8. Row-level disagreements
    with pytest.raises(ValueError, match="disagrees with supported proposal"):
        load_decisions(
            _write_cut(
                "row_rej_with_supp",
                proposals=[{**base_a, "judgmentSupported": True, "judgmentRejection": None}],
                answers=pass_ans,
                rejection="UNSUPPORTED_OR_UNCERTAIN_JUDGMENTS",
                selected=False,
            ),
            bars,
            universe,
        )
    with pytest.raises(ValueError, match="expected row rejection"):
        load_decisions(
            _write_cut(
                "row_null_no_supp",
                proposals=[{**base_a, "judgmentSupported": False, "judgmentRejection": "OBJECTIVE_OBSTRUCTED"}],
                answers=pass_ans,
                rejection=None,
                selected=False,
            ),
            bars,
            universe,
        )
    with pytest.raises(ValueError, match="zero supported proposals"):
        load_decisions(
            _write_cut(
                "selected_no_supp",
                proposals=[{**base_a, "judgmentSupported": False, "judgmentRejection": "OBJECTIVE_OBSTRUCTED"}],
                answers=pass_ans,
                rejection="UNSUPPORTED_OR_UNCERTAIN_JUDGMENTS",
                selected=True,
            ),
            bars,
            universe,
        )

    # 9. Duplicate proposalId within a cut
    with pytest.raises(ValueError, match="Duplicate proposalId"):
        load_decisions(
            _write_cut(
                "dup_pid",
                proposals=[
                    {**base_a, "judgmentSupported": True, "judgmentRejection": None},
                    {**base_b, "proposalId": "0" * 64, "judgmentSupported": True, "judgmentRejection": None},
                ],
                answers=pass_ans,
            ),
            bars,
            universe,
        )


def test_cli_rejects_corrupt_saved_evidence_and_input_collisions(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    decisions, prices, dec_hash, price_hash = _write_synthetic_dataset(tmp_path / "private")
    report = tmp_path / "result.json"
    args = [
        "--decisions",
        str(decisions),
        "--decisions-sha256",
        dec_hash,
        "--ohlcv",
        str(prices),
        "--ohlcv-sha256",
        price_hash,
        "--output",
    ]
    read = Path.read_bytes

    def damaged(path: Path) -> bytes:
        data = read(path)
        return data[:-1] if path == report else data

    with monkeypatch.context() as m:
        m.setattr(Path, "read_bytes", damaged)
        with pytest.raises(OSError, match="readback"):
            _main([*args, str(report)])
    alias = tmp_path / "alias"
    alias.symlink_to(decisions)
    for dest in (prices, alias):
        with pytest.raises(ValueError, match="input"):
            _main([*args, str(dest)])
    assert hashlib.sha256(decisions.read_bytes()).hexdigest() == dec_hash
    assert hashlib.sha256(prices.read_bytes()).hexdigest() == price_hash


def test_reconciliation_ranks_after_cooldown_and_never_pairs_opposite_sides() -> None:
    from bayn_research.jev.selection_counterfactual import (
        ObservedTape,
        ObservedTrip,
        build_policies,
        reconcile_observed_tape,
    )

    first = _make_proposal(selected_row=True)
    long = _make_proposal(selected_row=True, decided="2026-12-16T15:05:05.000Z", proposal_id="1" * 64)
    short = _make_proposal(
        selected_row=True,
        decided=long.decided,
        side="SHORT",
        setup="RESISTANCE_REJECTION",
        stop=100.50,
        stop_limit=100.55,
        target=99.40,
        proposal_id="2" * 64,
    )
    policy = next(p for p in build_policies(PROTOCOL_V49) if p.name == "actual_recorded")
    assert policy.rank_key(long) < policy.rank_key(short)
    cuts = [
        Cut(PROTOCOL_V49, p.session, p.decided, p.decided_min, p.entry_min, p.closes_min, (), siblings)
        for p, siblings in ((first, (first,)), (long, (long, short)))
    ]
    bars = {("AAPL", p.entry_min): _make_bar("AAPL", p.entry_min, 100.00, 100.10, 99.30, 99.60) for p in (first, short)}
    bars[("AAPL", short.entry_min + 1)] = _make_bar("AAPL", short.entry_min + 1, 99.60, 99.80, 99.20, 99.30)
    days = [first.session]
    cfg = SimConfig()
    replay = replay_policy(cuts, days, policy, bars, cfg)
    assert replay["trades_filled"] == 2
    trip = ObservedTrip(
        symbol=long.symbol,
        side=long.side,
        session=long.session,
        decided=long.decided,
        placed=long.decided,
        first_fill_at=long.decided,
        last_entry_at=long.decided,
        first_exit_at="2026-12-16T15:06:09.000Z",
        last_exit_at="2026-12-16T15:06:09.000Z",
        shares=long.shares,
        entry_micros=10_000_000_000,
        exit_micros=9_950_000_000,
        plan_reward_micros=long.modeled_gain_micros,
        plan_risk_micros=long.modeled_loss_micros,
    )
    fee = calculate_session_fees_micros(
        session_date=first.session,
        sell_notional_micros=trip.exit_micros,
        total_shares_both_sides=2 * trip.shares,
        sell_order_shares=[trip.shares],
    )["total_micros"]
    observed = ObservedTape("0" * 64, PROTOCOL_V49, (trip,), {first.session: fee})
    result = reconcile_observed_tape(observed, cuts, days, bars, cfg, {"actual_recorded": replay})
    assert result["proxy_vs_observed_headline"]["sim_trades"] == 2
    assert result["proxy_vs_observed_headline"]["exact_identity_verified"] is True
    assert result["matched_attribution"]["matched_count"] == 0
    assert result["unmatched_breakdown"]["observed_only_count"] == 1
    assert result["unmatched_breakdown"]["sim_only_count"] == 2
    assert result["daily_divergence"][0]["matched_trades"] == 0
