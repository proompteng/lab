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
    load_ohlcv,
    minute_epoch,
    replay_policy,
    reproduce_selection,
    run_analysis,
    simulate_proposal,
    spearman_corr,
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
    # Cut 5 fires 16 min after p1 exit -> AAPL LONG cooldown expired, allowed again
    p5 = _make_proposal(decided="2026-12-16T15:18:05.000Z", symbol="AAPL", side="LONG")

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
                            sym, src_end_v49, entry=101.60, stop=100.50, stop_limit=100.45, target=102.30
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
                        _long_proposal_dict(sym, src_end_v47, entry=99.50, stop=98.50, stop_limit=98.45, target=100.20)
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
    assert len(report["limitations"]) == 6
    assert report["cohorts"][PROTOCOL_V49]["reproduction"]["matched_cuts"] == 1
    assert run_analysis(dec_path, ohlcv_path, decisions_sha256=dec_sha, ohlcv_sha256=ohlcv_sha) == report
