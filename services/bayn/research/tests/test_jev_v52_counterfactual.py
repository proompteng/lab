"""Unit, parity, multi-slot replay, provenance, and CLI tests for v52_counterfactual."""

from __future__ import annotations

import hashlib
import json
from pathlib import Path

import pytest

from bayn_research.jev.v52_counterfactual import (
    ArmConfig,
    Bar1m,
    CandidateProposal,
    DecisionCut,
    ObservedEpisode,
    audit_cohort_compatibility,
    calculate_reg_fees_micros,
    capped_2r_rank_key,
    compare_candidates,
    composite_rank,
    evaluate_alpha_filter,
    extend_target_micros,
    headroom_shares,
    load_cohort_decisions,
    load_iex_bars,
    main,
    paired_day_bootstrap,
    replay_arm,
    simulate_trade,
    units_half_ceil_6,
)


def _make_prop(
    *,
    symbol: str = "AAPL",
    side: str = "LONG",
    setup: str = "SUPPORT_RECOVERY",
    protocol: str = "bayn.jev.protocol.v49",
    cohort: str = "v49",
    entry: int = 100_000_000,
    stop: int = 99_500_000,
    target: int = 100_800_000,
    gain: int = 800_000,
    loss: int = 500_000,
    max_hold: int = 45,
    dec_min: int = 600,
    closes_min: int = 960,
    cr: int | None = 12_000_000,
    supp: float = 0.80,
    v44_score: float = 0.80,
    bid_cov: str | None = "FULL",
    short_bid_size: int | None = None,
    pid: str = "p1",
    cycle_id: str = "c1",
) -> CandidateProposal:
    tgt_dist = (target - entry) if side == "LONG" else (entry - target)
    stp_dist = (entry - stop) if side == "LONG" else (stop - entry)
    return CandidateProposal(
        protocol=protocol,
        cohort=cohort,
        session="2026-12-15",
        cycle_id=cycle_id,
        decision_at="2026-12-15T15:00:00Z",
        decision_minute=dec_min,
        entry_minute=dec_min + 1,
        closes_minute=closes_min,
        equity_micros=100_000_000_000,
        symbol=symbol,
        proposal_id=pid,
        side=side,
        setup=setup,
        entry_micros=entry,
        stop_micros=stop,
        target_micros=target,
        max_hold_minutes=max_hold,
        modeled_gain_micros=gain,
        modeled_loss_micros=loss,
        rr_bps=(gain * 10_000) // loss,
        target_distance_micros=tgt_dist,
        stop_distance_micros=stp_dist,
        planned_shares=100,
        structural_support=supp,
        composite_rank=cr,
        v44_score=v44_score,
        obstruction_noul=0.10 if cohort == "v44" else None,
        bid_depth_coverage=bid_cov,
        short_bid_size=short_bid_size,
        selected_live=False,
    )


def test_extend_target_micros_cent_quantization_parity() -> None:
    # LONG: rounds DOWN to cent
    assert (
        extend_target_micros(
            side="LONG", entry_micros=100_000_000, original_target_micros=100_110_000, multiplier_bps=15_000
        )
        == 100_160_000
    )
    # SHORT: rounds UP to cent
    assert (
        extend_target_micros(
            side="SHORT", entry_micros=100_000_000, original_target_micros=99_890_000, multiplier_bps=15_000
        )
        == 99_840_000
    )
    # Identity multiplier returns original
    assert (
        extend_target_micros(
            side="LONG", entry_micros=100_000_000, original_target_micros=100_115_000, multiplier_bps=10_000
        )
        == 100_115_000
    )
    # Quantization that collapses onto original stays at original
    assert (
        extend_target_micros(
            side="LONG", entry_micros=100_000_000, original_target_micros=100_010_000, multiplier_bps=12_000
        )
        == 100_010_000
    )


def test_composite_rank_and_capped_2r_tie_breakers() -> None:
    assert units_half_ceil_6("0.1234565") == 123_457
    assert units_half_ceil_6("0.1234564") == 123_456
    rank = composite_rank(setup=0.8, stop=0.7, cleanliness=2.0, momentum=2.0, path=2.0, exhaustion=0.2)
    assert rank == 4 * (800_000 + 700_000 + 1_000_000 - 200_000) + 6_000_000

    # Above 2R, gain is capped at 2 * loss so 3R and 2R tie on EV factor; higher composite_rank wins.
    p_3r_low_cr = _make_prop(symbol="NVDA", gain=3_000_000, loss=1_000_000, cr=10_000_000, pid="a")
    p_2r_high_cr = _make_prop(symbol="AAPL", gain=2_000_000, loss=1_000_000, cr=11_000_000, pid="b")
    ordered = capped_2r_rank_key([p_3r_low_cr, p_2r_high_cr])
    assert [p.symbol for p in ordered] == ["AAPL", "NVDA"]

    # Deterministic tie-break: same rank & EV -> lower modeled loss wins, then symbol.
    p_hi_loss = _make_prop(symbol="AAPL", gain=1_000_000, loss=1_000_000, cr=10_000_000, supp=0.8, pid="x")
    p_lo_loss = _make_prop(symbol="MSFT", gain=500_000, loss=500_000, cr=10_000_000, supp=0.8, pid="y")
    assert compare_candidates(p_lo_loss, p_hi_loss, rank_mode="capped2r") < 0


def test_reg_fees_q4_2026_arithmetic() -> None:
    fee = calculate_reg_fees_micros(shares=100, sell_notional_micros=10_000_000_000)
    expected_sec = (10_000_000_000 * 206_000) // (10_000 * 1_000_000)
    expected_taf = 100 * 195
    expected_cat = 100 * 3 * 2
    assert fee == expected_sec + expected_taf + expected_cat


def test_alpha_filter_gates_and_short_bid_depth() -> None:
    # Dead zone [0.25, 0.50) rejected
    dz = _make_prop(gain=350_000, loss=1_000_000)
    assert not evaluate_alpha_filter(dz, alpha_mode="v50").admitted
    assert evaluate_alpha_filter(dz, alpha_mode="v50").reason == "MODELED_REWARD_RISK_IN_DEAD_ZONE"

    # Breakdown excluded
    bd = _make_prop(side="SHORT", setup="BASE_BREAKDOWN", entry=100_000_000, stop=100_500_000, target=99_000_000)
    assert evaluate_alpha_filter(bd, alpha_mode="v50").reason == "SETUP_EXCLUDED"

    # v52 min target 10bp rejected
    tiny_tgt = _make_prop(entry=100_000_000, stop=99_900_000, target=100_090_000, gain=90_000, loss=100_000)
    assert evaluate_alpha_filter(tiny_tgt, alpha_mode="v52").reason == "TARGET_DISTANCE_BELOW_MINIMUM"
    assert evaluate_alpha_filter(tiny_tgt, alpha_mode="v50").admitted

    # v52 wide-stop >=75bp with <0.50R rejected
    wide_low_rr = _make_prop(entry=100_000_000, stop=99_200_000, target=100_160_000, gain=160_000, loss=800_000)
    assert evaluate_alpha_filter(wide_low_rr, alpha_mode="v52").reason == "WIDE_STOP_REWARD_RISK_TOO_LOW"
    assert evaluate_alpha_filter(wide_low_rr, alpha_mode="v50").admitted

    # v51 0.05R floor rejected
    sub_05r = _make_prop(gain=40_000, loss=1_000_000)
    assert evaluate_alpha_filter(sub_05r, alpha_mode="v51").reason == "MODELED_REWARD_RISK_BELOW_MINIMUM"

    # Authentic v44 short bid-depth 90% gate
    v44_short = _make_prop(
        protocol="bayn.jev.protocol.v44",
        cohort="v44",
        side="SHORT",
        setup="RESISTANCE_REJECTION",
        entry=100_000_000,
        stop=100_500_000,
        target=99_000_000,
        short_bid_size=89,
        bid_cov=None,
    )
    assert (
        evaluate_alpha_filter(v44_short, alpha_mode="v50", depth_shares=100).reason
        == "SHORT_DISPLAYED_BID_DEPTH_INSUFFICIENT"
    )
    assert evaluate_alpha_filter(v44_short, alpha_mode="v50", depth_shares=90).admitted

    # v49 bidDepthCoverage FULL check when enforced
    v49_short = _make_prop(
        side="SHORT",
        setup="RESISTANCE_REJECTION",
        entry=100_000_000,
        stop=100_500_000,
        target=99_000_000,
        bid_cov="BELOW_G1",
    )
    assert (
        evaluate_alpha_filter(v49_short, alpha_mode="v50", enforce_v49_short_depth_full=True).reason
        == "SHORT_DISPLAYED_BID_DEPTH_INSUFFICIENT"
    )


def test_headroom_shares_cluster_and_exposure_caps() -> None:
    held = [
        {"symbol": "NVDA", "side": "LONG", "notional_micros": 40_000_000_000, "stop_risk_micros": 450_000_000},
        {"symbol": "INTC", "side": "LONG", "notional_micros": 40_000_000_000, "stop_risk_micros": 450_000_000},
    ]
    # Duplicate symbol blocked
    r_dup = headroom_shares(
        side="LONG",
        symbol="NVDA",
        equity_micros=100_000_000_000,
        entry_micros=100_000_000,
        stop_micros=99_500_000,
        risk_budget_bps=45,
        symbol_cap_bps=5_000,
        gross_cap_bps=15_000,
        net_cap_bps=10_000,
        open_risk_cap_bps=180,
        max_same_dir_per_cluster=2,
        held_positions=held,
    )
    assert r_dup.allowed_shares == 0 and r_dup.blocked_reason == "symbol_held"

    # Third same-direction semiconductor blocked by cluster cap=2
    r_cl = headroom_shares(
        side="LONG",
        symbol="MU",
        equity_micros=100_000_000_000,
        entry_micros=100_000_000,
        stop_micros=99_500_000,
        risk_budget_bps=45,
        symbol_cap_bps=5_000,
        gross_cap_bps=15_000,
        net_cap_bps=10_000,
        open_risk_cap_bps=180,
        max_same_dir_per_cluster=2,
        held_positions=held,
    )
    assert r_cl.allowed_shares == 0 and r_cl.blocked_reason == "cluster_capped"

    # Different cluster (MEGACAP_TECH) capped by remaining net headroom ($20k -> 200 shares @ $100)
    r_ok = headroom_shares(
        side="LONG",
        symbol="AAPL",
        equity_micros=100_000_000_000,
        entry_micros=100_000_000,
        stop_micros=99_500_000,
        risk_budget_bps=45,
        symbol_cap_bps=5_000,
        gross_cap_bps=15_000,
        net_cap_bps=10_000,
        open_risk_cap_bps=180,
        max_same_dir_per_cluster=2,
        held_positions=held,
    )
    assert r_ok.allowed_shares == 200 and r_ok.blocked_reason is None


def test_simulate_trade_be_ratchet_open_gap_and_strict_mode() -> None:
    prop = _make_prop(entry=100_000_000, stop=99_000_000, target=101_000_000, dec_min=600)
    # Bar 601 fills at 100.00 and surges +30bp (100.30) arming BE25/BE30 (stop -> 100.05).
    # Bar 602 drops back through 100.05 -> BE_STOP exit at 100.05.
    bars = {
        ("AAPL", 601): Bar1m(100_000_000, 100_320_000, 99_990_000, 100_250_000, 5_000),
        ("AAPL", 602): Bar1m(100_200_000, 100_220_000, 99_950_000, 100_000_000, 5_000),
    }
    res_be30 = simulate_trade(prop, bars, shares=100, be_trigger_bps=30)
    assert res_be30.filled and res_be30.reason == "BE_STOP" and res_be30.exit_fill_micros == 100_050_000

    # Intrabar stop-before-target ordering when bar opens inside (stop, target) and hits both
    bars_both = {
        ("AAPL", 601): Bar1m(100_000_000, 101_200_000, 98_900_000, 100_500_000, 5_000),
    }
    res_both = simulate_trade(prop, bars_both, shares=100, be_trigger_bps=30)
    assert res_both.filled and res_both.reason == "STOP" and res_both.stopped

    # Open-through-target gap exits at bar open
    bars_gap = {
        ("AAPL", 601): Bar1m(100_000_000, 100_100_000, 99_950_000, 100_080_000, 5_000),
        ("AAPL", 602): Bar1m(101_250_000, 101_400_000, 101_200_000, 101_300_000, 5_000),
    }
    res_gap = simulate_trade(prop, bars_gap, shares=100, be_trigger_bps=30)
    assert res_gap.filled and res_gap.reason == "TARGET_GAP" and res_gap.exit_fill_micros == 101_250_000

    # Strict trade-through rejects touching-only bar (low == entry_lim)
    bars_touch = {("AAPL", 601): Bar1m(100_050_000, 100_200_000, 100_000_000, 100_100_000, 5_000)}
    assert not simulate_trade(prop, bars_touch, shares=100, entry_mode="strict_trade_through_at_limit").filled
    assert simulate_trade(prop, bars_touch, shares=100, entry_mode="limit_or_better").filled


def test_replay_arm_multislot_cooldown_and_hard_halt() -> None:
    p_aapl = _make_prop(
        symbol="AAPL", dec_min=600, entry=100_000_000, stop=99_000_000, target=102_000_000, pid="p1", cycle_id="c1"
    )
    p_nvda = _make_prop(
        symbol="NVDA", dec_min=601, entry=100_000_000, stop=99_000_000, target=102_000_000, pid="p2", cycle_id="c2"
    )
    p_aapl_cd = _make_prop(
        symbol="AAPL", dec_min=605, entry=100_000_000, stop=99_000_000, target=102_000_000, pid="p3", cycle_id="c3"
    )
    cuts = [
        DecisionCut(
            "2026-12-15",
            600,
            960,
            100_000_000_000,
            "2026-12-15T15:00:00Z",
            "bayn.jev.protocol.v49",
            "v49",
            "c1",
            (p_aapl,),
        ),
        DecisionCut(
            "2026-12-15",
            601,
            960,
            100_000_000_000,
            "2026-12-15T15:01:00Z",
            "bayn.jev.protocol.v49",
            "v49",
            "c2",
            (p_nvda,),
        ),
        DecisionCut(
            "2026-12-15",
            605,
            960,
            100_000_000_000,
            "2026-12-15T15:05:00Z",
            "bayn.jev.protocol.v49",
            "v49",
            "c3",
            (p_aapl_cd,),
        ),
    ]
    bars = {
        ("AAPL", 601): Bar1m(100_000_000, 100_050_000, 98_900_000, 99_000_000, 10_000),  # stopped -> free 602
        ("NVDA", 602): Bar1m(100_000_000, 102_100_000, 99_900_000, 102_000_000, 10_000),  # target -> free 603
        ("AAPL", 606): Bar1m(100_000_000, 102_100_000, 99_900_000, 102_000_000, 10_000),
    }
    res = replay_arm(
        cuts, bars, ["2026-12-15"], ArmConfig(name="test", max_positions=2, risk_budget_bps=45, symbol_cap_bps=5_000)
    )
    assert res["by_stress_bps_per_side"]["2"]["trades"] == 2
    assert res["displacements"]["cooldown_blocked"] == 1

    # Hard-halt DD blocks subsequent entries after a stop exceeding dd limit
    p_msft_hh = _make_prop(
        symbol="MSFT", dec_min=605, entry=100_000_000, stop=99_000_000, target=102_000_000, pid="p4", cycle_id="c4"
    )
    cuts_hh = [
        cuts[0],
        DecisionCut(
            "2026-12-15",
            605,
            960,
            100_000_000_000,
            "2026-12-15T15:05:00Z",
            "bayn.jev.protocol.v49",
            "v49",
            "c4",
            (p_msft_hh,),
        ),
    ]
    res_hh = replay_arm(
        cuts_hh,
        bars,
        ["2026-12-15"],
        ArmConfig(name="hh", max_positions=2, risk_budget_bps=45, symbol_cap_bps=5_000, hard_halt_dd_bps=10),
    )
    assert res_hh["displacements"]["hard_halt_blocked"] == 1
    assert res_hh["by_stress_bps_per_side"]["2"]["trades"] == 1


def test_provenance_validation_and_cohort_audit(tmp_path: Path) -> None:
    bad_bars = tmp_path / "bad_bars.json"
    bad_bars.write_text(json.dumps({"2026-12-15": {"AAPL": [[1000, 10.0, 9.0, 10.0, 10.0, 100]]}}))
    with pytest.raises(ValueError, match="OHLC"):
        load_iex_bars(bad_bars)

    good_bars = tmp_path / "bars.json"
    payload = json.dumps({"2026-12-15": {"AAPL": [[1_797_346_860, 100.0, 101.0, 99.5, 100.5, 1000]]}})
    good_bars.write_text(payload)
    with pytest.raises(ValueError, match="SHA-256"):
        load_iex_bars(good_bars, expected_sha256="0" * 64)

    audit = audit_cohort_compatibility(
        [
            {
                "cycle_id": "c1",
                "session": "2026-12-15",
                "protocol": "bayn.jev.protocol.v49",
                "m": "jev-1.14.0",
                "sym": "AAPL",
                "props": [{"maximumHoldingMinutes": 45, "source": {"setup": "SUPPORT_RECOVERY"}}],
                "gate": {},
            },
        ],
        [
            ObservedEpisode(
                "2026-12-15",
                "c1",
                "AAPL",
                "LONG",
                10,
                0,
                2_000_000_000,
                1_000_000_000,
                1_000_000_000,
                "2026-12-15T15:00:00Z",
                "2026-12-15T15:10:00Z",
            ),
        ],
    )
    assert audit["live_v50_jev116_session_count"] == 0
    assert len(audit["missing_v52_symbols"]) == 16
    assert "AMD" in audit["missing_v52_symbols"]
    assert audit["live_hold_censorship"]["total_censored_minutes_14d"] == 10


def test_cli_end_to_end_and_collision_guard(tmp_path: Path) -> None:
    bars_p = tmp_path / "bars.json"
    obs_p = tmp_path / "obs.json"
    dec_p = tmp_path / "dec.json"
    out_json = tmp_path / "report.json"
    out_md = tmp_path / "report.md"

    # 2026-12-15T15:01:00Z
    t0 = 1_797_346_860
    bars_p.write_text(
        json.dumps(
            {
                "2026-12-15": {
                    "AAPL": [[t0, 100.0, 101.0, 99.9, 100.8, 1000], [t0 + 60, 100.8, 101.5, 100.5, 101.2, 1000]]
                }
            }
        )
    )
    obs_p.write_text(json.dumps({"episodes": [], "posted_fees_micros_by_day": {"2026-12-15": 0}}))
    dec_p.write_text(
        json.dumps(
            [
                {
                    "cycle_id": "c1",
                    "session": "2026-12-15",
                    "dt": "2026-12-15T15:00:00Z",
                    "protocol": "bayn.jev.protocol.v49",
                    "m": "jev-1.14.0",
                    "eq": "100000000000",
                    "sym": "AAPL",
                    "sel": ["AAPL"],
                    "ans": {
                        "equity_support_recovery_confirmed": 0.85,
                        "equity_support_recovery_stop_invalidates": 0.80,
                        "equity_support_recovery_setup_cleanliness": 2.5,
                        "equity_support_recovery_momentum_conviction": 2.5,
                        "equity_support_recovery_path_clarity": 2.5,
                        "intraday_regime": 0.15,
                    },
                    "gate": {
                        "SUPPORT_RECOVERY": {
                            "stopBeyondStructure": True,
                            "stopTouchedSinceStructure": False,
                            "deterministicTargetObstruction": "ABSENT",
                            "microstructureBuckets": {"bidDepthCoverage": "FULL"},
                        }
                    },
                    "props": [
                        {
                            "proposalId": "p1",
                            "schemaVersion": "bayn.entry-proposal.v1",
                            "source": {"setup": "SUPPORT_RECOVERY"},
                            "maximumEntryPriceMicros": "100000000",
                            "stopPriceMicros": "99500000",
                            "profitLimitPriceMicros": "101000000",
                            "maximumHoldingMinutes": 45,
                            "funding": {
                                "maximumQuantityAtoms": "100000000000",
                                "acquisitionCostMicros": "10000000000",
                                "estimatedTargetNetMicros": "10100000000",
                                "estimatedStopNetMicros": "9950000000",
                            },
                        }
                    ],
                }
            ]
        )
    )

    with pytest.raises(ValueError, match="distinct from every input"):
        main(["--bars", str(bars_p), "--observed", str(obs_p), "--decisions", str(dec_p), "--out-json", str(bars_p)])

    rc = main(
        [
            "--bars",
            str(bars_p),
            "--observed",
            str(obs_p),
            "--decisions",
            str(dec_p),
            "--out-json",
            str(out_json),
            "--out-md",
            str(out_md),
            "--bootstrap-draws",
            "500",
        ]
    )
    assert rc == 0
    saved = out_json.read_bytes()
    assert len(hashlib.sha256(saved).hexdigest()) == 64
    parsed = json.loads(saved.decode("utf-8"))
    assert parsed["schema_version"] == "bayn.jev.v52_counterfactual_report.v1"
    assert parsed["arms"]["primary_am240_v50a_be30_1s_18bp"]["by_stress_bps_per_side"]["2"]["trades"] == 1
    assert out_md.exists() and "Jev v50 / v52 Counterfactual Replay Summary" in out_md.read_text()

    # Check load_cohort_decisions accepts unified wrapper format too
    rows, _, _ = load_cohort_decisions([dec_p])
    assert len(rows) == 1

    bs = paired_day_bootstrap({"d1": 100.0, "d2": 50.0}, {"d1": 10.0, "d2": 10.0}, ["d1", "d2"], draws=500, seed=7)
    assert bs["p_positive"] == 1.0 and bs["delta_usd"] == 130.0
