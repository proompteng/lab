"""Unit, causality, risk-accounting, and contender-interface tests for joint_v59_replay."""

from __future__ import annotations

import csv
import json
from dataclasses import replace
from pathlib import Path

import pytest

from bayn_research.jev import joint_v59_replay as joint
from bayn_research.jev.hft_ofi_microstructure import HftQuoteBucket5s, HftTradeBucket5s
from bayn_research.jev.jev_metalabel_calibration import MinuteBar
from bayn_research.jev.joint_v59_replay import (
    REFERENCE_EQUITY_USD,
    ContenderSpec,
    _alloc_edge_qp_notionals,
    _check_portfolio_and_bracket_risk,
    _confirms_grace_move,
    _hft_execute_order,
    _hft_pre_submission_anchor,
    _size_rolling_by_strength,
    _write_per_date_tsv,
    builtin_contenders,
    compute_interaction_deltas,
    load_contenders,
    render_joint_markdown,
    replay_joint_1m,
    summarize_result,
    verify_causality_invariance,
)
from bayn_research.jev.xenon_unseen_regime import (
    XENON_SYMBOL_META,
    XenonPlannedEnterOrder,
    XenonSessionData,
)


def _make_synthetic_sessions(n_days: int = 30) -> list[XenonSessionData]:
    sessions: list[XenonSessionData] = []
    for d_idx in range(n_days):
        date = f"2026-03-{d_idx + 1:02d}"
        bars_by_sym: dict[str, dict[int, MinuteBar]] = {}
        for s_idx, meta in enumerate(XENON_SYMBOL_META):
            base = 100.0 + s_idx * 10.0 + d_idx * 0.5
            bmap: dict[int, MinuteBar] = {}
            for m in range(390):
                drift = 0.0002 * m if d_idx % 2 == 0 else -0.00015 * m
                px = base * (1.0 + drift + 0.0005 * (1 if m % 3 == 0 else -1))
                bmap[m] = MinuteBar(open=px, high=px * 1.001, low=px * 0.999, close=px, vwap=px, volume=50_000.0)
            bars_by_sym[meta.symbol] = bmap
        sessions.append(XenonSessionData(date=date, total_minutes=390, bars_by_sym=bars_by_sym))
    return sessions


def test_causality_invariance_on_synthetic_sessions() -> None:
    sessions = _make_synthetic_sessions(28)
    out = verify_causality_invariance(sessions)
    assert out["passed"] is True


def test_risk_check_enforces_short_collateral_and_bracket_budgets() -> None:
    # Under strict 1x cash BP, unhedged long exceeding $93k cash is clamped down to 930 shares.
    shares_l, reason_l, *_ = _check_portfolio_and_bracket_risk(
        order_sym="NVDA",
        order_side="LONG",
        shares=1000,
        limit_px=100.0,
        stop_limit_px=98.3,
        open_pos={},
        current_marks={},
        equity_usd=93_000.0,
        realized_pnl_usd=0.0,
        day_start_equity_usd=93_000.0,
        last_equity_usd=93_000.0,
        peak_equity_usd=93_000.0,
        risk_accounting_fix="current_17765",
        bp_multiplier=1.0,
    )
    assert shares_l == 930
    assert reason_l == "cash_bp"

    # Under live 4x DTBP, 1000 shares @ $100 ($100k notional, $1,700 stop risk) fits cleanly.
    shares_4x, reason_4x, *_ = _check_portfolio_and_bracket_risk(
        order_sym="NVDA",
        order_side="LONG",
        shares=1000,
        limit_px=100.0,
        stop_limit_px=98.3,
        open_pos={},
        current_marks={},
        equity_usd=93_000.0,
        realized_pnl_usd=0.0,
        day_start_equity_usd=93_000.0,
        last_equity_usd=93_000.0,
        peak_equity_usd=93_000.0,
        risk_accounting_fix="current_17765",
        bp_multiplier=4.0,
    )
    assert shares_4x == 1000
    assert reason_4x is None

    # Short collateral is 1.5x notional: under 1x cash BP, 650 short @ $100 clamps to 620 shares ($93k / 150).
    shares_s, reason_s, *_ = _check_portfolio_and_bracket_risk(
        order_sym="NVDA",
        order_side="SHORT",
        shares=650,
        limit_px=100.0,
        stop_limit_px=101.5,
        open_pos={},
        current_marks={},
        equity_usd=93_000.0,
        realized_pnl_usd=0.0,
        day_start_equity_usd=93_000.0,
        last_equity_usd=93_000.0,
        peak_equity_usd=93_000.0,
        risk_accounting_fix="current_17765",
        bp_multiplier=1.0,
    )
    assert shares_s == 620
    assert reason_s == "cash_bp"

    # Winning-day #17776 daily-budget formula expands headroom above the floor instead of double-charging.
    open_pos = {"SMH": {"side": "LONG", "shares": 200, "entry_px": 100.0, "stop_limit": 98.0}}
    marks = {"SMH": 115.0}  # +$3,000 unrealized gain; held mark-to-stop risk = 200 * $17 = $3,400
    s_17765, r_17765, *_ = _check_portfolio_and_bracket_risk(
        order_sym="NVDA",
        order_side="LONG",
        shares=400,
        limit_px=100.0,
        stop_limit_px=98.0,
        open_pos=open_pos,
        current_marks=marks,
        equity_usd=93_000.0,
        realized_pnl_usd=0.0,
        day_start_equity_usd=93_000.0,
        last_equity_usd=93_000.0,
        peak_equity_usd=96_000.0,
        risk_accounting_fix="current_17765",
        bp_multiplier=4.0,
    )
    s_17776, r_17776, *_ = _check_portfolio_and_bracket_risk(
        order_sym="NVDA",
        order_side="LONG",
        shares=400,
        limit_px=100.0,
        stop_limit_px=98.0,
        open_pos=open_pos,
        current_marks=marks,
        equity_usd=93_000.0,
        realized_pnl_usd=0.0,
        day_start_equity_usd=93_000.0,
        last_equity_usd=93_000.0,
        peak_equity_usd=96_000.0,
        risk_accounting_fix="fixed_17776",
        bp_multiplier=4.0,
    )
    # Under current_17765, open_budget = 375bp * 96k = $3,600, daily_budget = $4,000 -> clamped to 100 sh.
    # Verify winning-day daily floor with realized loss = -$500 & unrealized = +$3,000 -> net +$2,500.
    s_loss_17765, r_loss_17765, *_ = _check_portfolio_and_bracket_risk(
        order_sym="NVDA",
        order_side="LONG",
        shares=100,
        limit_px=100.0,
        stop_limit_px=98.0,
        open_pos={"SMH": {"side": "LONG", "shares": 200, "entry_px": 100.0, "stop_limit": 98.0}},
        current_marks={"SMH": 115.0},
        equity_usd=150_000.0,
        realized_pnl_usd=-500.0,
        day_start_equity_usd=150_000.0,
        last_equity_usd=150_000.0,
        peak_equity_usd=152_500.0,
        risk_accounting_fix="current_17765",
        bp_multiplier=4.0,
    )
    s_loss_17776, r_loss_17776, *_ = _check_portfolio_and_bracket_risk(
        order_sym="NVDA",
        order_side="LONG",
        shares=100,
        limit_px=100.0,
        stop_limit_px=98.0,
        open_pos={"SMH": {"side": "LONG", "shares": 200, "entry_px": 100.0, "stop_limit": 98.0}},
        current_marks={"SMH": 115.0},
        equity_usd=150_000.0,
        realized_pnl_usd=-500.0,
        day_start_equity_usd=150_000.0,
        last_equity_usd=150_000.0,
        peak_equity_usd=152_500.0,
        risk_accounting_fix="fixed_17776",
        bp_multiplier=4.0,
    )
    assert s_17765 == 100 and r_17765 == "open_risk"
    assert s_17776 == 100 and r_17776 == "open_risk"
    assert s_loss_17765 == 100 and r_loss_17765 is None
    assert s_loss_17776 == 100 and r_loss_17776 is None


def test_clamped_touch_vs_unclamped_10bp_fill_divergence() -> None:
    open_ms = 1_763_476_200_000  # 2026-11-18T14:30:00Z placeholder; aligned to 5s
    sig_m = 60
    end_ms = open_ms + (sig_m + 1) * 60_000
    anchor_bucket = end_ms - 5_000  # completes at end_ms <= anchor_ms (end_ms + 2s)
    exec_bucket = end_ms  # completes at end_ms + 5s <= exec_ms (end_ms + 5s)
    q_panels = {
        ("NVDA", "2026-11-18"): {
            anchor_bucket: HftQuoteBucket5s(
                symbol="NVDA",
                bucket_start_ms=anchor_bucket,
                last_bid_micros=100_000_000,
                last_ask_micros=100_020_000,
                last_bid_size=500,
                last_ask_size=500,
                med_spread_bps=2.0,
                cks_ofi_shares=0.0,
                bucket_start_iso="2026-11-18T15:31:00Z",
                first_bid_micros=100_000_000,
                first_ask_micros=100_020_000,
            ),
            exec_bucket: HftQuoteBucket5s(
                symbol="NVDA",
                bucket_start_ms=exec_bucket,
                last_bid_micros=100_030_000,
                last_ask_micros=100_050_000,  # +3bp drift from anchor ask
                last_bid_size=500,
                last_ask_size=500,
                med_spread_bps=2.0,
                cks_ofi_shares=0.0,
                bucket_start_iso="2026-11-18T15:31:05Z",
                first_bid_micros=100_030_000,
                first_ask_micros=100_050_000,
            ),
        }
    }
    t_panels: dict[tuple[str, str], dict[int, HftTradeBucket5s]] = {("NVDA", "2026-11-18"): {}}

    anc_clamped = _hft_pre_submission_anchor(
        sym="NVDA",
        side="LONG",
        sig_minute=sig_m,
        notional_usd=10_000.0,
        sess_date="2026-11-18",
        open_ms=open_ms,
        q_panels=q_panels,
        t_panels=t_panels,
        signal_close=100.01,
        prior_1m_vol=10_000.0,
        entry_execution="clamped_touch",
    )
    anc_unclamped = _hft_pre_submission_anchor(
        sym="NVDA",
        side="LONG",
        sig_minute=sig_m,
        notional_usd=10_000.0,
        sess_date="2026-11-18",
        open_ms=open_ms,
        q_panels=q_panels,
        t_panels=t_panels,
        signal_close=100.01,
        prior_1m_vol=10_000.0,
        entry_execution="unclamped_10bp",
    )
    assert isinstance(anc_clamped, tuple)
    assert isinstance(anc_unclamped, tuple)
    assert anc_clamped[3] is False
    assert anc_unclamped[3] is False
    assert anc_unclamped[0] > anc_clamped[0]

    fill_clamped = _hft_execute_order(
        sym="NVDA",
        side="LONG",
        sig_minute=sig_m,
        signal_close=100.01,
        prior_1m_vol=10_000.0,
        limit_px=anc_clamped[0],
        requested=anc_clamped[1],
        sess_date="2026-11-18",
        open_ms=open_ms,
        q_panels=q_panels,
        t_panels=t_panels,
        latency_ms=5_000,
        entry_execution="clamped_touch",
    )
    fill_unclamped = _hft_execute_order(
        sym="NVDA",
        side="LONG",
        sig_minute=sig_m,
        signal_close=100.01,
        prior_1m_vol=10_000.0,
        limit_px=anc_unclamped[0],
        requested=anc_unclamped[1],
        sess_date="2026-11-18",
        open_ms=open_ms,
        q_panels=q_panels,
        t_panels=t_panels,
        latency_ms=5_000,
        entry_execution="unclamped_10bp",
    )
    assert fill_clamped == "touch_clamp_miss"
    assert isinstance(fill_unclamped, tuple)
    assert fill_unclamped[0] > 0


def test_alloc_edge_qp_respects_budget_and_risk() -> None:
    orders = [
        XenonPlannedEnterOrder("NVDA", "LONG", 36_000.0, 98.5, 149, "P2_MID_SEMI"),
        XenonPlannedEnterOrder("SMH", "LONG", 36_000.0, 98.5, 149, "P2_MID_SEMI"),
        XenonPlannedEnterOrder("QQQ", "LONG", 45_000.0, 98.5, 149, "P2_MID_ETF"),
    ]
    allocs = _alloc_edge_qp_notionals(
        orders,
        hist_closes=[],
        hist_ranges=[],
        budget_usd=0.92 * REFERENCE_EQUITY_USD,
        max_risk_usd=0.0375 * REFERENCE_EQUITY_USD,
        cash_hurdle=True,
    )
    assert len(allocs) == 3
    assert sum(allocs) <= 0.92 * REFERENCE_EQUITY_USD + 1e-6


def test_study_records_unavailable_diagnostics_and_skipped_checks(tmp_path: Path, monkeypatch) -> None:
    monkeypatch.setattr(joint.rxe, "verify_vaults", lambda *_args: {})
    panels = ["DIAG_DEC28_CONFIRMED"]
    report, results = joint.run_joint_study(contenders=builtin_contenders(), panels=panels, confirmed_dir=tmp_path)
    assert results == [] and report["diagnostics"] == {}
    assert report["unavailablePanels"] == panels
    assert report["causalityCheck"] == {"skipped": True, "passed": None}
    assert "generatedAt" not in report
    md = render_joint_markdown(report)
    assert panels[0] in md and "SKIPPED" in md and "5-Date" not in md
    report["causalityCheck"] = {"passed": True, "earlyEntriesCount": 0}
    assert "INCONCLUSIVE" in render_joint_markdown(report)


def test_study_rejects_empty_or_ambiguous_run_and_invalid_clocks(tmp_path: Path) -> None:
    specs = builtin_contenders()
    panel = "CHRON_HFT_5S_2026"
    for panels in ([], ["missing"], [panel, panel]):
        with pytest.raises(ValueError, match="panel"):
            joint.run_joint_study(contenders=specs, panels=panels)
    with pytest.raises(ValueError, match="contender"):
        load_contenders(str(tmp_path))
    with pytest.raises(ValueError, match="Duplicate"):
        joint.run_joint_study(contenders=[specs[0], specs[0]], panels=[panel])
    with pytest.raises(ValueError, match="pinned"):
        joint.run_joint_study(contenders=[replace(specs[0], bp_multiplier=10.0)], panels=[panel])
    for latency in (-1, True, 0.5):
        with pytest.raises(ValueError, match="latency"):
            joint.run_joint_study(contenders=specs, panels=[panel], hft_latency_ms=latency)
        with pytest.raises(ValueError, match="latency"):
            replay_joint_1m([], specs[0], panel_name=panel, hft_latency_ms=latency)


def test_contender_json_loader_and_interaction_delta(tmp_path: Path) -> None:
    fp = tmp_path / "custom.json"
    fp.write_text(
        json.dumps({"id": "CUSTOM_1", "description": "test", "rollingGate": "strong_1x", "exitPolicy": "epl_50_75_50"}),
        encoding="utf-8",
    )
    loaded = load_contenders(str(fp))
    assert len(loaded) == 1
    assert loaded[0].rolling_gate == "strong_1x"
    assert loaded[0].exit_policy == "epl_50_75_50"
    assert len(builtin_contenders()) >= 15

    from bayn_research.jev.joint_v59_replay import ESTIMATED_JEV_COST_PER_SESSION_USD, JointReplayResult

    dates = ("2026-11-16", "2026-11-17")

    def _mk(cid: str, net_vals: dict[str, float]) -> JointReplayResult:
        return JointReplayResult(
            contender_id=cid,
            panel="S",
            dates=dates,
            incomplete_sessions=(),
            daily_gross={d: v + ESTIMATED_JEV_COST_PER_SESSION_USD for d, v in net_vals.items()},
            daily_fees={d: 0.0 for d in dates},
            daily_turnover={d: 0.0 for d in dates},
            daily_trades={d: 1 for d in dates},
            daily_peak_gross_util={d: 0.0 for d in dates},
            daily_peak_risk_util={d: 0.0 for d in dates},
            daily_peak_bp_util={d: 0.0 for d in dates},
            trades=(),
            binding_counts={},
            entry_attempts=0,
            entry_fills=0,
            unpriced_exits=0,
        )

    results = {
        "B0_V59_LIVE": _mk("B0_V59_LIVE", {"2026-11-16": 10.0, "2026-11-17": 10.0}),
        "L1_STRONG_P2": _mk("L1_STRONG_P2", {"2026-11-16": 30.0, "2026-11-17": 30.0}),
        "L2_UNCLAMP_10BP": _mk("L2_UNCLAMP_10BP", {"2026-11-16": 25.0, "2026-11-17": 25.0}),
        "J1_STRONG_UNCLAMP": _mk("J1_STRONG_UNCLAMP", {"2026-11-16": 40.0, "2026-11-17": 40.0}),
    }
    inter = compute_interaction_deltas(results)
    assert inter["J1_STRONG_UNCLAMP"]["pairedDays"] == 2
    assert inter["J1_STRONG_UNCLAMP"]["interactionDeltaUsd"] == -5.0


def test_replay_joint_1m_runs_cleanly_on_synthetic() -> None:
    sessions = _make_synthetic_sessions(26)
    scored = frozenset(s.date for s in sessions[22:])
    spec = ContenderSpec(id="B0", description="base", rolling_gate="current", exit_policy="wh_mg_50_75_50")
    res = replay_joint_1m(sessions, spec, panel_name="SYNTH", scored_dates=scored)
    assert len(res.dates) == 4
    spec_qp = ContenderSpec(
        id="QP_OVID",
        description="alloc_edge_cash_qp + ovid_a2 + epl",
        rolling_gate="strong_1x",
        exit_policy="epl_50_75_50",
        sizing_policy="alloc_edge_cash_qp",
        extra_sleeves="ovid_a2",
        risk_accounting_fix="fixed_17776",
    )
    res_qp = replay_joint_1m(sessions, spec_qp, panel_name="SYNTH", scored_dates=scored)
    assert len(res_qp.dates) == 4


def test_sequential_p2_basket_counts_as_one_basket() -> None:
    # Build synthetic rising day so rolling P2 fires with multiple legs and fills sequentially across m, m+1, m+2.
    sessions = _make_synthetic_sessions(30)
    last = sessions[-1]
    strong_bars: dict[str, dict[int, MinuteBar]] = {}
    for sym, bmap in last.bars_by_sym.items():
        nb: dict[int, MinuteBar] = {}
        anchor = bmap[115].close
        for m, b in bmap.items():
            if m <= 115:
                nb[m] = b
                continue
            # Smooth +7bp/min uptrend stays inside the 10bp entry limit while clearing max(30bp, 0.25*ATR10).
            px = anchor * (1.0 + 0.0007 * (m - 115))
            nb[m] = MinuteBar(
                open=px,
                high=px * 1.0005,
                low=px * 0.9995,
                close=px,
                vwap=px,
                volume=50_000.0,
            )
        strong_bars[sym] = nb
    s_test = [*sessions[:-1], XenonSessionData(last.date, last.total_minutes, strong_bars)]
    spec = ContenderSpec(
        id="STRONG_SEQ",
        description="strong rolling max 1 basket",
        rolling_gate="strong_1x",
        simultaneous_batch=False,
    )
    res = replay_joint_1m(s_test, spec, panel_name="SYNTH", scored_dates=frozenset([last.date]))
    p2_trades = [t for t in res.trades if t.sleeve == "P2_ROLLING"]
    # Sequential P2 must still be allowed to fill multiple legs of its single allowed basket!
    distinct_origins = {t.entry_minute for t in p2_trades}
    assert len(p2_trades) >= 2
    assert len(distinct_origins) >= 2
    assert res.binding_counts.get("rolling_gate_P2_SESSION_CAP_REACHED", 0) >= 1


def test_summarize_result_handles_short_and_nonpositive_base() -> None:
    sessions = _make_synthetic_sessions(26)
    scored = frozenset(s.date for s in sessions[22:])
    base = replay_joint_1m(sessions, ContenderSpec(id="B0", description="base"), panel_name="S", scored_dates=scored)
    cand = replay_joint_1m(
        sessions,
        ContenderSpec(id="C1", description="cand", rolling_gate="retire_off"),
        panel_name="S",
        scored_dates=scored,
    )
    summary = summarize_result(cand, base)
    assert summary["pairedDeltaAt3bp"] is not None
    assert summary["pairedDeltaAt3bp"]["pairedDays"] == 4
    # Short panel (<= block_len=5) returns None CIs instead of crashing.
    assert summary["pairedDeltaAt3bp"]["ci95LoUsd"] is None
    assert summary["pairedDeltaAt3bp"]["ci95HiUsd"] is None
    assert summary["exBest5PerDayUsdAt3bp"] is None


def test_wide_iex_active_tape_bypass_and_sparse_exclusion() -> None:
    open_ms = 1_763_476_200_000
    sig_m = 60
    end_ms = open_ms + (sig_m + 1) * 60_000
    anchor_bucket = end_ms - 5_000  # completes at end_ms <= anchor_ms (end_ms + 2s)
    exec_bucket = end_ms + 5_000  # fully inside [exec_ms=end_ms+5s, exec_ms+15s]

    wide_quote = HftQuoteBucket5s(
        symbol="NVDA",
        bucket_start_ms=anchor_bucket,
        last_bid_micros=99_800_000,
        last_ask_micros=100_200_000,  # 40bp spread (>5bp, <=250bp)
        last_bid_size=100,
        last_ask_size=100,
        med_spread_bps=40.0,
        cks_ofi_shares=0.0,
        bucket_start_iso="2026-11-18T15:31:00Z",
        first_bid_micros=99_800_000,
        first_ask_micros=100_200_000,
    )
    anchor_trade = HftTradeBucket5s(
        symbol="NVDA",
        bucket_start_ms=anchor_bucket,
        open_micros=100_000_000,
        high_micros=100_050_000,
        low_micros=99_950_000,  # 10bp range <= 35bp
        close_micros=100_020_000,  # 2bp drift vs 100.00 signal_close <= 25bp
        volume_shares=250,
        uptick_shares=150,
        downtick_shares=100,
        bucket_start_iso="2026-11-18T15:31:00Z",
    )
    fill_trade = HftTradeBucket5s(
        symbol="NVDA",
        bucket_start_ms=exec_bucket,
        open_micros=100_050_000,
        high_micros=100_080_000,
        low_micros=100_010_000,  # crosses LONG limit (100.12)
        close_micros=100_040_000,
        volume_shares=300,
        uptick_shares=150,
        downtick_shares=150,
        bucket_start_iso="2026-11-18T15:31:10Z",
    )
    q_panels = {
        ("NVDA", "2026-11-18"): {anchor_bucket: wide_quote},
        ("COHR", "2026-11-18"): {
            anchor_bucket: HftQuoteBucket5s(
                symbol="COHR",
                bucket_start_ms=anchor_bucket,
                last_bid_micros=99_800_000,
                last_ask_micros=100_200_000,
                last_bid_size=100,
                last_ask_size=100,
                med_spread_bps=40.0,
                cks_ofi_shares=0.0,
                bucket_start_iso="2026-11-18T15:31:00Z",
                first_bid_micros=99_800_000,
                first_ask_micros=100_200_000,
            )
        },
    }
    t_panels = {
        ("NVDA", "2026-11-18"): {anchor_bucket: anchor_trade, exec_bucket: fill_trade},
        ("COHR", "2026-11-18"): {anchor_bucket: anchor_trade},
    }

    anc_nvda = _hft_pre_submission_anchor(
        sym="NVDA",
        side="LONG",
        sig_minute=sig_m,
        notional_usd=10_000.0,
        sess_date="2026-11-18",
        open_ms=open_ms,
        q_panels=q_panels,
        t_panels=t_panels,
        signal_close=100.00,
        prior_1m_vol=500.0,
        entry_execution="clamped_touch",
    )
    assert isinstance(anc_nvda, tuple)
    assert anc_nvda[3] is True

    fill_nvda = _hft_execute_order(
        sym="NVDA",
        side="LONG",
        sig_minute=sig_m,
        signal_close=100.00,
        prior_1m_vol=500.0,
        limit_px=anc_nvda[0],
        requested=anc_nvda[1],
        sess_date="2026-11-18",
        open_ms=open_ms,
        q_panels=q_panels,
        t_panels=t_panels,
        latency_ms=5_000,
        entry_execution="clamped_touch",
        wide_recovered=True,
    )
    assert isinstance(fill_nvda, tuple)
    assert fill_nvda[0] == anc_nvda[1]
    assert fill_nvda[1] <= anc_nvda[0]

    # PR #17789 wide 20bp offset must exceed 10bp offset while staying clamped inside [bid, ask].
    anc_nvda_w20 = _hft_pre_submission_anchor(
        sym="NVDA",
        side="LONG",
        sig_minute=sig_m,
        notional_usd=10_000.0,
        sess_date="2026-11-18",
        open_ms=open_ms,
        q_panels=q_panels,
        t_panels=t_panels,
        signal_close=100.00,
        prior_1m_vol=500.0,
        entry_execution="unclamped_10bp_wide_20bp",
    )
    assert isinstance(anc_nvda_w20, tuple)
    assert anc_nvda_w20[3] is True
    assert anc_nvda[0] < anc_nvda_w20[0] <= 100.20

    # Sparse excluded symbol must still fail closed on >5bp spread.
    anc_cohr = _hft_pre_submission_anchor(
        sym="COHR",
        side="LONG",
        sig_minute=sig_m,
        notional_usd=10_000.0,
        sess_date="2026-11-18",
        open_ms=open_ms,
        q_panels=q_panels,
        t_panels=t_panels,
        signal_close=100.00,
        prior_1m_vol=500.0,
        entry_execution="clamped_touch",
    )
    assert anc_cohr == "spread_cap"


def test_sharpe_float_noise_guard_on_zero_trade_days() -> None:
    from bayn_research.jev.joint_v59_replay import JointReplayResult, summarize_result

    dates = tuple(f"2026-11-{d:02d}" for d in range(1, 14))
    res = JointReplayResult(
        panel="SYNTH_HFT",
        contender_id="ZERO_TR",
        dates=dates,
        incomplete_sessions=(),
        daily_gross={d: 0.0 for d in dates},
        daily_fees={d: 0.0 for d in dates},
        daily_turnover={d: 0.0 for d in dates},
        daily_trades={d: 0 for d in dates},
        daily_peak_gross_util={d: 0.0 for d in dates},
        daily_peak_risk_util={d: 0.0 for d in dates},
        daily_peak_bp_util={d: 0.0 for d in dates},
        trades=(),
        binding_counts={},
        entry_attempts=0,
        entry_fills=0,
        unpriced_exits=0,
    )
    summary = summarize_result(res)
    assert summary["costGrid"]["3"]["sharpe"] == 0.0


def test_1m_replay_rejects_next_open_beyond_order_limit() -> None:
    sessions = _make_synthetic_sessions(30)
    last = sessions[-1]
    # Force a large +50bp jump from m=1 close to m=2 open (exceeding 10bp LONG limit) across all symbols.
    gapped_bars: dict[str, dict[int, MinuteBar]] = {}
    for sym, bmap in last.bars_by_sym.items():
        nb: dict[int, MinuteBar] = {}
        for m, b in bmap.items():
            if m in (2, 3, 4):
                mult = 1.005
                nb[m] = MinuteBar(
                    open=b.open * mult,
                    high=b.high * mult,
                    low=b.low * mult,
                    close=b.close * mult,
                    vwap=b.vwap * mult,
                    volume=b.volume,
                )
            else:
                nb[m] = b
        gapped_bars[sym] = nb
    s_test = [*sessions[:-1], XenonSessionData(last.date, last.total_minutes, gapped_bars)]
    res = replay_joint_1m(
        s_test,
        ContenderSpec(id="LIMIT_TEST", description="test 1m limit", rolling_gate="retire_off"),
        panel_name="SYNTH",
        scored_dates=frozenset([last.date]),
    )
    assert res.binding_counts.get("missed_limit_1m_open", 0) >= 1
    assert res.entry_fills < res.entry_attempts
    for tr in res.trades:
        sb = gapped_bars[tr.symbol][tr.signal_minute]
        if tr.side == "LONG":
            assert tr.entry_price <= sb.close * 1.0010 + 0.01
        else:
            assert tr.entry_price >= sb.close * 0.9990 - 0.01


def test_confirmed_5date_control_ledger_metrics(tmp_path: Path) -> None:
    import hashlib

    from bayn_research.jev.joint_v59_replay import eval_bayn_confirmed_diagnostic

    (tmp_path / "READY").write_text("ok\n", encoding="utf-8")
    (tmp_path / "scratch").mkdir()
    (tmp_path / "current").mkdir()
    control_csv = (
        "date,protocol,cycles,fills,gross_usd,charges_usd,requests,inference_estimate_usd,net_usd,turnover_usd\n"
        "2026-12-21,3a89ed161395,2,0,0,0,3,0.000215439,-0.000215439,0\n"
        "2026-12-22,fb57f34a40ef,383,0,0,0,148,0.010623543,-0.010623543,0\n"
        "2026-12-23,73eb82de000d,322,19,671.52,2.39,17,0.001220604,669.128779396,229771.5\n"
        "2026-12-24,f6b0f64f3302,35,9,-567.89,1.73,13,0.00093303,-569.62093303,167549.97\n"
        "2026-12-28,f6b0f64f3302,59,33,513.06,3.68,28,0.002009301,509.377990699,355341.08\n"
    )
    (tmp_path / "control.csv").write_text(control_csv, encoding="utf-8")
    (tmp_path / "scratch/bound-answers.json").write_text(
        json.dumps([{"binding": "bound", "intent": True}, {"binding": "no-decision", "intent": False}]),
        encoding="utf-8",
    )
    (tmp_path / "decision.jsonl").write_text(
        json.dumps({"bar": 1000, "sample": 2500, "dec": 3700}) + "\n", encoding="utf-8"
    )
    (tmp_path / "current/market.json").write_text(json.dumps([]), encoding="utf-8")
    sums = []
    for rel in ("control.csv", "scratch/bound-answers.json", "decision.jsonl", "current/market.json"):
        digest = hashlib.sha256((tmp_path / rel).read_bytes()).hexdigest()
        sums.append(f"{digest}  {rel}")
    (tmp_path / "SHA256SUMS").write_text("\n".join(sums) + "\n", encoding="utf-8")

    out = eval_bayn_confirmed_diagnostic(tmp_path)
    assert out["eligibleSessions"] == 5
    assert abs(out["total5dNetUsd"] - 608.874998083) < 1e-8
    assert abs(out["reference3xMixedPerDayUsd"] - 365.3249988498) < 1e-8
    assert out["currentProtocolSessions"] == 2
    assert abs(out["currentProtocolAvgNetPerDayUsd"] - (-30.1214711655)) < 1e-6
    assert out["currentProtocolMultipleValid"] is False
    assert out["dec28JevBoundCount"] == 1
    assert out["dec28JevUnboundCount"] == 1

    for broken in (control_csv.replace("2026-12-22", "2026-12-21"), control_csv.replace("509.377990699", "nan")):
        (tmp_path / "control.csv").write_text(broken, encoding="utf-8")
        sums[0] = hashlib.sha256(broken.encode()).hexdigest() + "  control.csv"
        (tmp_path / "SHA256SUMS").write_text("\n".join(sums) + "\n", encoding="utf-8")
        with pytest.raises(ValueError, match="Confirmed ledger"):
            eval_bayn_confirmed_diagnostic(tmp_path)


def test_1m_wide_20bp_keeps_10bp_tight_quote_limit() -> None:
    sessions = _make_synthetic_sessions(30)
    last = sessions[-1]
    # Force a +15bp jump from m=1 close to m=2 open: above 10bp tight-quote limit, below 20bp wide limit.
    gapped_bars: dict[str, dict[int, MinuteBar]] = {}
    for sym, bmap in last.bars_by_sym.items():
        nb: dict[int, MinuteBar] = {}
        for m, b in bmap.items():
            if m in (2, 3, 4):
                mult = 1.0015
                nb[m] = MinuteBar(
                    open=b.open * mult,
                    high=b.high * mult,
                    low=b.low * mult,
                    close=b.close * mult,
                    vwap=b.vwap * mult,
                    volume=b.volume,
                )
            else:
                nb[m] = b
        gapped_bars[sym] = nb
    s_test = [*sessions[:-1], XenonSessionData(last.date, last.total_minutes, gapped_bars)]
    res = replay_joint_1m(
        s_test,
        ContenderSpec(
            id="WIDE_20BP_1M",
            description="wide 20bp stays 10bp in 1m without spread classification",
            rolling_gate="retire_off",
            entry_execution="unclamped_10bp_wide_20bp",
        ),
        panel_name="SYNTH",
        scored_dates=frozenset([last.date]),
    )
    assert res.binding_counts.get("missed_limit_1m_open", 0) >= 1
    for tr in res.trades:
        sb = gapped_bars[tr.symbol][tr.signal_minute]
        if tr.side == "LONG":
            assert tr.entry_price <= sb.close * 1.0010 + 0.01
        else:
            assert tr.entry_price >= sb.close * 0.9990 - 0.01


def test_render_joint_markdown_handles_none_confirmed_multiples() -> None:
    report = {
        "schemaVersion": "bayn.joint-replay.v1",
        "generatedAt": "2026-12-29T00:00:00Z",
        "referenceEquityUsd": 93005.28,
        "headlineCostBps": 3.0,
        "hftLatencyMs": 2000,
        "vaultDigests": {},
        "causalityCheck": {"passed": True, "panel": "SYNTH", "sessionDate": "2026-03-28"},
        "diagnostics": {
            "DIAG_DEC28_CONFIRMED": {
                "eligibleSessions": 2,
                "total5dNetUsd": -10.5,
                "avg5dNetPerDayUsd": -5.25,
                "reference3xMixedPerDayUsd": None,
                "currentProtocol": "f6b0f64f3302",
                "currentProtocolSessions": 0,
                "currentProtocolAvgNetPerDayUsd": None,
                "currentProtocolMultipleValid": False,
                "dec28JevAnswersTotal": 0,
                "dec28JevBoundCount": 0,
                "dec28JevUnboundCount": 0,
                "dec28IntentCount": 0,
                "dec28BarToSampleMsP50": None,
                "dec28BarToSampleMsP95": None,
                "dec28SampleToDecisionMsP50": None,
                "dec28SampleToDecisionMsP95": None,
            }
        },
        "panels": {},
    }
    md = render_joint_markdown(report)
    assert "unavailable" in md
    assert "$608.87" not in md
    assert "$-10.500000000" in md


def test_hft_exit_defers_realized_pnl_until_release_ms(monkeypatch, tmp_path: Path) -> None:
    from bayn_research.jev.hft_ofi_microstructure import _session_open_utc_ms
    from bayn_research.jev.xenon_unseen_regime import XenonIntradayCorePlanner

    date = "2026-11-18"
    open_ms = _session_open_utc_ms(date)
    meta_list = tuple(m for m in XENON_SYMBOL_META if m.symbol in ("NVDA", "SMH"))

    def _bar(px: float) -> MinuteBar:
        return MinuteBar(open=px, high=px * 1.0005, low=px * 0.9995, close=px, vwap=px, volume=50_000.0)

    bars_by_sym: dict[str, dict[int, MinuteBar]] = {"NVDA": {}, "SMH": {}}
    for m in range(40):
        nvda_px = 100.0 if m < 29 else 100.50
        smh_px = 50.0
        bars_by_sym["NVDA"][m] = _bar(nvda_px)
        bars_by_sym["SMH"][m] = _bar(smh_px)
    session = XenonSessionData(date=date, total_minutes=40, bars_by_sym=bars_by_sym)

    def _fake_on_bar(self, m: int, _inp):
        if m == 0:
            return [XenonPlannedEnterOrder("NVDA", "LONG", 10_000.0, 98.0, 28, "F1_DIR_SEMI")]
        if m == 29:
            return [XenonPlannedEnterOrder("SMH", "LONG", 5_000.0, 48.0, 4, "F3_W1B_ETF")]
        return []

    monkeypatch.setattr(XenonIntradayCorePlanner, "on_bar", _fake_on_bar)

    def _q(sym: str, b_ms: int, bid: float, ask: float, bsz: int = 1000, asz: int = 1000) -> HftQuoteBucket5s:
        return HftQuoteBucket5s(
            symbol=sym,
            bucket_start_ms=b_ms,
            last_bid_micros=round(bid * 1_000_000),
            last_ask_micros=round(ask * 1_000_000),
            last_bid_size=bsz,
            last_ask_size=asz,
            med_spread_bps=1.0,
            cks_ofi_shares=0.0,
            bucket_start_iso="",
            first_bid_micros=round(bid * 1_000_000),
            first_ask_micros=round(ask * 1_000_000),
        )

    def _t(sym: str, b_ms: int, px: float) -> HftTradeBucket5s:
        micro = round(px * 1_000_000)
        return HftTradeBucket5s(
            symbol=sym,
            bucket_start_ms=b_ms,
            open_micros=micro,
            high_micros=micro,
            low_micros=micro,
            close_micros=micro,
            volume_shares=1_000,
            uptick_shares=500,
            downtick_shares=500,
            bucket_start_iso="",
        )

    def _run_case(exit_bid: float, exit_bid_size: int):
        end_m0 = open_ms + 60_000
        end_m29 = open_ms + 30 * 60_000
        end_m34 = open_ms + 35 * 60_000
        q_panels = {
            ("NVDA", date): {
                end_m0 - 5_000: _q("NVDA", end_m0 - 5_000, 99.99, 100.00),
                end_m0: _q("NVDA", end_m0, 99.99, 100.00),
                end_m29: _q("NVDA", end_m29, exit_bid, exit_bid + 0.01, bsz=exit_bid_size),
            },
            ("SMH", date): {
                end_m29 - 5_000: _q("SMH", end_m29 - 5_000, 49.99, 50.00),
                end_m29: _q("SMH", end_m29, 49.99, 50.00),
                end_m34: _q("SMH", end_m34, 49.99, 50.00),
            },
        }
        t_panels = {
            ("NVDA", date): {end_m0: _t("NVDA", end_m0, 100.00)},
            ("SMH", date): {end_m29: _t("SMH", end_m29, 50.00)},
        }
        spec = ContenderSpec(id="HFT_DEFER", description="hft exit deferral", rolling_gate="retire_off")
        return replay_joint_1m(
            [session],
            spec,
            panel_name="SYNTH_HFT",
            scored_dates=frozenset([date]),
            equity_usd=10_000.0,
            meta_list=meta_list,
            q_panels=q_panels,
            t_panels=t_panels,
            hft_latency_ms=5_000,
        )

    res_a = _run_case(exit_bid=101.00, exit_bid_size=1000)
    res_b = _run_case(exit_bid=250.00, exit_bid_size=1000)
    res_c = _run_case(exit_bid=101.00, exit_bid_size=0)

    # At m=29: equity=10_000, unrealized=+50 (NVDA 100 sh @ 100.50), held risk=100*(100.50-97.80)=270.
    # Open budget=375bp*10_050=376.875, headroom=106.875, SMH per-share risk=50.00-47.90=2.10 -> 50 shares.
    # If future NVDA exit PnL (+100 or +15_000) leaks into m=29, SMH jumps to 52 (or far higher).
    smh_a = next(t for t in res_a.trades if t.symbol == "SMH")
    smh_b = next(t for t in res_b.trades if t.symbol == "SMH")
    nvda_a = next(t for t in res_a.trades if t.symbol == "NVDA")
    nvda_b = next(t for t in res_b.trades if t.symbol == "NVDA")

    assert smh_a.shares == 50
    assert smh_b.shares == 50
    assert nvda_a.exit_price == 101.00
    assert nvda_b.exit_price == 250.00
    assert date not in res_a.incomplete_sessions
    assert len(res_a.trades) == 2
    assert abs(res_a.daily_gross[date] - (nvda_a.gross_pnl_usd + smh_a.gross_pnl_usd)) < 1e-9

    assert res_c.unpriced_exits == 1
    assert date in res_c.incomplete_sessions
    assert res_c.binding_counts.get("hft_unpriced_exit", 0) == 1
    incomplete = summarize_result(res_c, res_a)
    assert incomplete["completeSessions"] == 0 and incomplete["unpricedExits"] == 1
    for key in ("costGrid", "maxDrawdownUsdAt3bp", "meanGrossPerDayUsd", "worstDayUsdAt3bp", "pairedDeltaAt3bp"):
        assert incomplete[key] is None
    report = {
        "schemaVersion": "bayn.joint-v59-replay.v1",
        "causalityCheck": {"passed": None, "skipped": True},
        "panels": {"SYNTH_HFT": {"summaries": {"B0_V59_LIVE": incomplete}}},
    }
    md = render_joint_markdown(report)
    assert "0/1" in md and "No complete sessions" in md
    assert "SKIPPED" in md and "PASS" not in md
    assert "5-Date" not in md and "Generated" not in md
    out = tmp_path / "unpriced.tsv"
    _write_per_date_tsv([res_c], out)
    with out.open() as fh:
        (row,) = csv.DictReader(fh, delimiter="\t")
    assert row["complete"] == "0"
    assert all(row[k] == "" for k in ("trades", "gross_usd", "fees_usd", "turnover_usd", "net_3bp", "peak_risk_bps"))


def test_incurred_loss_matches_live_execution_rule_without_double_counting() -> None:
    open_pos = {"SMH": {"side": "LONG", "shares": 200, "entry_px": 100.0, "stop_limit": 98.0}}
    marks_gain = {"SMH": 115.0}  # +$3,000 unrealized, $3,400 held mark-to-stop risk

    # Realized loss (-$500) offset by unrealized gain (+$3,000): cur_equity=$152,500 >= day_start & last_equity.
    s_cur_100, r_cur_100, *_ = _check_portfolio_and_bracket_risk(
        order_sym="NVDA",
        order_side="LONG",
        shares=100,
        limit_px=100.0,
        stop_limit_px=98.0,
        open_pos=open_pos,
        current_marks=marks_gain,
        equity_usd=150_000.0,
        realized_pnl_usd=-500.0,
        day_start_equity_usd=150_000.0,
        last_equity_usd=150_000.0,
        peak_equity_usd=152_500.0,
        risk_accounting_fix="current_17765",
        bp_multiplier=4.0,
    )
    assert s_cur_100 == 100
    assert r_cur_100 is None

    # Larger order exposes exact $4,000 baseline daily budget (300 sh headroom) vs #17776 expanded $6,500 (400 sh).
    s_cur_400, r_cur_400, *_ = _check_portfolio_and_bracket_risk(
        order_sym="NVDA",
        order_side="LONG",
        shares=400,
        limit_px=100.0,
        stop_limit_px=98.0,
        open_pos=open_pos,
        current_marks=marks_gain,
        equity_usd=150_000.0,
        realized_pnl_usd=-500.0,
        day_start_equity_usd=150_000.0,
        last_equity_usd=150_000.0,
        peak_equity_usd=152_500.0,
        risk_accounting_fix="current_17765",
        bp_multiplier=4.0,
    )
    s_fix_400, r_fix_400, *_ = _check_portfolio_and_bracket_risk(
        order_sym="NVDA",
        order_side="LONG",
        shares=400,
        limit_px=100.0,
        stop_limit_px=98.0,
        open_pos=open_pos,
        current_marks=marks_gain,
        equity_usd=150_000.0,
        realized_pnl_usd=-500.0,
        day_start_equity_usd=150_000.0,
        last_equity_usd=150_000.0,
        peak_equity_usd=152_500.0,
        risk_accounting_fix="fixed_17776",
        bp_multiplier=4.0,
    )
    assert s_cur_400 == 300 and r_cur_400 == "daily_loss_budget"
    assert s_fix_400 == 400 and r_fix_400 is None

    # Negative case: last_equity_usd (153k) > cur_equity (152.5k) even though day_start (150k) <= cur_equity.
    for mode in ("current_17765", "fixed_17776"):
        s_last, r_last, *_ = _check_portfolio_and_bracket_risk(
            order_sym="NVDA",
            order_side="LONG",
            shares=100,
            limit_px=100.0,
            stop_limit_px=98.0,
            open_pos=open_pos,
            current_marks=marks_gain,
            equity_usd=150_000.0,
            realized_pnl_usd=-500.0,
            day_start_equity_usd=150_000.0,
            last_equity_usd=153_000.0,
            peak_equity_usd=153_000.0,
            risk_accounting_fix=mode,
            bp_multiplier=4.0,
        )
        assert s_last == 50 and r_last == "daily_loss_budget"

    # Negative case: net losing day (cur_equity = 149.5k < day_start = 150k) reduces budget to $3,500 -> 50 sh.
    s_lose, r_lose, *_ = _check_portfolio_and_bracket_risk(
        order_sym="NVDA",
        order_side="LONG",
        shares=100,
        limit_px=100.0,
        stop_limit_px=98.0,
        open_pos={"SMH": {"side": "LONG", "shares": 200, "entry_px": 100.0, "stop_limit": 83.0}},
        current_marks={"SMH": 100.0},  # unrealized=0, held risk=200*(100-83)=$3,400
        equity_usd=150_000.0,
        realized_pnl_usd=-500.0,
        day_start_equity_usd=150_000.0,
        last_equity_usd=150_000.0,
        peak_equity_usd=150_000.0,
        risk_accounting_fix="current_17765",
        bp_multiplier=4.0,
    )
    assert s_lose == 50 and r_lose == "daily_loss_budget"


def test_p2_single_leg_cap_applies_after_candidate_eligibility(monkeypatch) -> None:
    from bayn_research.jev.xenon_unseen_regime import XenonIntradayCorePlanner

    base_sessions = _make_synthetic_sessions(26)
    last = base_sessions[-1]

    def _build_session(stop_nvda_at_m2: bool, gap_nvda_at_m181: bool) -> XenonSessionData:
        bars_by_sym: dict[str, dict[int, MinuteBar]] = {}
        for sym, bmap in last.bars_by_sym.items():
            nb: dict[int, MinuteBar] = {}
            for m in bmap:
                px = 100.0
                low = 99.95
                high = 100.05
                if sym == "NVDA" and stop_nvda_at_m2 and m == 2:
                    px = 97.5
                    low = 97.0
                    high = 98.0
                elif sym == "NVDA" and gap_nvda_at_m181 and m == 181:
                    px = 100.50  # +50bp > 10bp limit
                    low = 100.45
                    high = 100.55
                nb[m] = MinuteBar(open=px, high=high, low=low, close=px, vwap=px, volume=50_000.0)
            bars_by_sym[sym] = nb
        return XenonSessionData(date=last.date, total_minutes=last.total_minutes, bars_by_sym=bars_by_sym)

    def _make_on_bar(emit_opening_nvda: bool):
        def _fake(self, m: int, _inp):
            if m == 0 and emit_opening_nvda:
                return [XenonPlannedEnterOrder("NVDA", "LONG", 10_000.0, 98.5, 60, "F1_DIR_SEMI")]
            if m == 180:
                return [
                    XenonPlannedEnterOrder("NVDA", "LONG", 10_000.0, 98.5, 149, "P2_MID_SEMI"),
                    XenonPlannedEnterOrder("QQQ", "LONG", 10_000.0, 98.5, 149, "P2_MID_ETF"),
                    XenonPlannedEnterOrder("SMH", "LONG", 10_000.0, 98.5, 149, "P2_MID_SEMI"),
                ]
            return []

        return _fake

    single_spec = ContenderSpec(
        id="P2_SINGLE",
        description="single leg p2",
        rolling_gate="p2_single_leg",
        p2_single_leg=True,
    )
    multi_spec = ContenderSpec(
        id="P2_MULTI",
        description="multi leg p2",
        rolling_gate="current",
        p2_single_leg=False,
    )

    # Case 1: NVDA stopped out earlier -> P2 single-leg falls back to QQQ and drops SMH.
    monkeypatch.setattr(XenonIntradayCorePlanner, "on_bar", _make_on_bar(True))
    res_cd = replay_joint_1m(
        [*base_sessions[:-1], _build_session(stop_nvda_at_m2=True, gap_nvda_at_m181=False)],
        single_spec,
        panel_name="SYNTH",
        scored_dates=frozenset([last.date]),
    )
    p2_cd = [t for t in res_cd.trades if t.sleeve == "P2_ROLLING"]
    assert [t.symbol for t in p2_cd] == ["QQQ"]
    assert res_cd.binding_counts.get("stop_cooldown", 0) >= 1
    assert res_cd.binding_counts.get("p2_single_leg_cap", 0) >= 1

    # Case 2: All eligible -> single-leg admits only NVDA; ordinary policy admits >= 2 legs.
    monkeypatch.setattr(XenonIntradayCorePlanner, "on_bar", _make_on_bar(False))
    sess_clean = [*base_sessions[:-1], _build_session(stop_nvda_at_m2=False, gap_nvda_at_m181=False)]
    res_one = replay_joint_1m(sess_clean, single_spec, panel_name="SYNTH", scored_dates=frozenset([last.date]))
    res_many = replay_joint_1m(sess_clean, multi_spec, panel_name="SYNTH", scored_dates=frozenset([last.date]))
    assert [t.symbol for t in res_one.trades if t.sleeve == "P2_ROLLING"] == ["NVDA"]
    assert res_one.binding_counts.get("p2_single_leg_cap", 0) >= 1
    assert len([t for t in res_many.trades if t.sleeve == "P2_ROLLING"]) >= 2

    # Case 3: NVDA misses 10bp next-open limit -> P2 single-leg falls back to QQQ within grace and drops SMH.
    res_gap = replay_joint_1m(
        [*base_sessions[:-1], _build_session(stop_nvda_at_m2=False, gap_nvda_at_m181=True)],
        single_spec,
        panel_name="SYNTH",
        scored_dates=frozenset([last.date]),
    )
    p2_gap = [t for t in res_gap.trades if t.sleeve == "P2_ROLLING"]
    assert [t.symbol for t in p2_gap] == ["QQQ"]
    assert res_gap.binding_counts.get("missed_limit_1m_open", 0) >= 1
    assert res_gap.binding_counts.get("p2_single_leg_cap", 0) >= 1


def test_compute_interaction_deltas_uses_shared_complete_date_intersection() -> None:
    from bayn_research.jev.joint_v59_replay import ESTIMATED_JEV_COST_PER_SESSION_USD, JointReplayResult

    dates = ("2026-11-16", "2026-11-17", "2026-11-18")

    def _mk(cid: str, net_vals: dict[str, float], incomplete: tuple[str, ...] = ()) -> JointReplayResult:
        inc = set(incomplete)
        return JointReplayResult(
            contender_id=cid,
            panel="SYNTH_HFT",
            dates=dates,
            incomplete_sessions=incomplete,
            daily_gross={d: (0.0 if d in inc else net_vals[d] + ESTIMATED_JEV_COST_PER_SESSION_USD) for d in dates},
            daily_fees={d: 0.0 for d in dates},
            daily_turnover={d: 0.0 for d in dates},
            daily_trades={d: (0 if d in inc else 1) for d in dates},
            daily_peak_gross_util={d: 0.0 for d in dates},
            daily_peak_risk_util={d: 0.0 for d in dates},
            daily_peak_bp_util={d: 0.0 for d in dates},
            trades=(),
            binding_counts={},
            entry_attempts=0,
            entry_fills=0,
            unpriced_exits=0,
        )

    results = {
        "B0_V59_LIVE": _mk("B0_V59_LIVE", {"2026-11-16": 10.0, "2026-11-17": 10.0, "2026-11-18": 200.0}),
        "L1_STRONG_P2": _mk("L1_STRONG_P2", {"2026-11-16": 30.0, "2026-11-17": 30.0, "2026-11-18": 290.0}),
        "L2_UNCLAMP_10BP": _mk(
            "L2_UNCLAMP_10BP",
            {"2026-11-16": 25.0, "2026-11-17": 25.0, "2026-11-18": 0.0},
            incomplete=("2026-11-18",),
        ),
        "J1_STRONG_UNCLAMP": _mk("J1_STRONG_UNCLAMP", {"2026-11-16": 40.0, "2026-11-17": 40.0, "2026-11-18": 230.0}),
    }
    inter = compute_interaction_deltas(results)
    j1 = inter["J1_STRONG_UNCLAMP"]
    assert j1["pairedDays"] == 2
    assert j1["baseMeanPerDayUsd"] == 10.0
    assert j1["sumIsolatedDeltasUsd"] == 35.0
    assert j1["additiveExpectationUsd"] == 45.0
    assert j1["jointDeltaUsd"] == 30.0
    assert j1["jointActualUsd"] == 40.0
    assert j1["interactionDeltaUsd"] == -5.0

    # Negative case: disjoint incomplete dates leave zero shared dates (no imputation, omit recipe).
    empty_results = {
        "B0_V59_LIVE": _mk("B0_V59_LIVE", {"2026-11-16": 10.0, "2026-11-17": 10.0, "2026-11-18": 10.0}),
        "L1_STRONG_P2": _mk(
            "L1_STRONG_P2",
            {"2026-11-16": 0.0, "2026-11-17": 30.0, "2026-11-18": 30.0},
            incomplete=("2026-11-16",),
        ),
        "L2_UNCLAMP_10BP": _mk(
            "L2_UNCLAMP_10BP",
            {"2026-11-16": 25.0, "2026-11-17": 0.0, "2026-11-18": 25.0},
            incomplete=("2026-11-17",),
        ),
        "J1_STRONG_UNCLAMP": _mk(
            "J1_STRONG_UNCLAMP",
            {"2026-11-16": 40.0, "2026-11-17": 40.0, "2026-11-18": 0.0},
            incomplete=("2026-11-18",),
        ),
    }
    assert "J1_STRONG_UNCLAMP" not in compute_interaction_deltas(empty_results)


def test_grace_move_uses_original_anchor_and_inclusive_directional_threshold() -> None:
    assert _confirms_grace_move(100, 100.03, "LONG", 3)
    assert not _confirms_grace_move(100, 100.029999, "LONG", 3)
    assert _confirms_grace_move(100, 99.97, "SHORT", 3)
    assert not _confirms_grace_move(100, 99.970001, "SHORT", 3)
    sessions = _make_synthetic_sessions(14)
    last = sessions[-1]
    spec = ContenderSpec(id="delayed", description="early rolling", opening_fill_policy="no_opening_fills")
    opts = {"panel_name": "SYNTH", "scored_dates": frozenset([last.date])}
    base = replay_joint_1m(sessions, spec, **opts)
    delayed = next(t for t in base.trades if t.signal_minute == 46)
    assert delayed.side == "SHORT"
    bars = last.bars_by_sym[delayed.symbol]
    # A flat move relative to minute 15 invalidates a queued leg at minute 46.
    # Keep the future open at the same price to make the unguarded limit fill.
    price = bars[15].close
    for minute in (46, 47):
        bars[minute] = MinuteBar(open=price, high=price, low=price, close=price, vwap=price, volume=50_000)
    before = replay_joint_1m(sessions, spec, **opts)
    after = replay_joint_1m(sessions, replace(spec, confirm_grace_move=True), **opts)
    assert any(t.symbol == delayed.symbol and t.signal_minute == 46 for t in before.trades)
    assert not any(t.symbol == delayed.symbol and t.signal_minute == 46 for t in after.trades)
    assert after.binding_counts["grace_move_unconfirmed"] > 0
    assert not before.incomplete_sessions and not after.incomplete_sessions
    assert after.confirm_grace_move and not before.confirm_grace_move


def test_grace_confirm_rejects_nonrepresentable_prices() -> None:
    for px in [float("inf"), float("nan"), 100.0300000001, 10_000_000.0]:
        assert not _confirms_grace_move(100, px, "LONG", 3.0)
    assert not _confirms_grace_move(0.0, 100, "LONG", 3.0)
    assert not _confirms_grace_move(100, 100.03, "LONG", 3.5)


def test_signal_budget_only_reduces_aligned_rolling_orders() -> None:
    semi = XenonPlannedEnterOrder("NVDA", "LONG", 32_000, 98, 149, "P2_MID_SEMI")
    etf = XenonPlannedEnterOrder("IWM", "LONG", 16_000, 98, 149, "P2_MID_ETF")

    def size(orders, price=128.25, atr=156.25):
        return _size_rolling_by_strength(orders, {"QQQ": 0, "IWM": 1}, [128.0, 128.0], [140.0, price], [120.0, atr])

    # IWM rose 19.53125 bp. Half the existing strong threshold means half the size on both legs.
    assert size([semi, etf]) == [replace(semi, notional_usd=16_000), replace(etf, notional_usd=8_000)]
    short = [replace(o, side="SHORT") for o in (semi, etf)]
    assert size(short, 127.75) == [replace(short[0], notional_usd=16_000), replace(short[1], notional_usd=8_000)]
    assert size([semi, etf], 130) == [semi, etf]
    assert size([semi, etf], 127) == []
    assert size([semi, etf], None) == []
    assert size([semi, etf], atr=float("nan")) == []
    assert size([semi]) == []
    assert size([semi, etf, etf]) == []
    assert size([semi, short[1]]) == []
    assert size([replace(semi, notional_usd=5_999), etf]) == [replace(etf, notional_usd=8_000)]


def test_signal_budget_never_resizes_opening_trades() -> None:
    sessions = _make_synthetic_sessions(18)
    options = {"scored_dates": frozenset(s.date for s in sessions[12:]), "panel_name": "SYNTH"}
    control = ContenderSpec(id="base", description="control", confirm_grace_move=True)
    scaled = replace(control, id="scale", sizing_policy="rolling_signal_strength")
    before = replay_joint_1m(sessions, control, **options)
    after = replay_joint_1m(sessions, scaled, **options)
    assert after.sizing_policy == "rolling_signal_strength"
    assert [t for t in before.trades if t.sleeve == "OPENING"]
    assert [t for t in before.trades if t.sleeve == "OPENING"] == [t for t in after.trades if t.sleeve == "OPENING"]
    assert any(t.sleeve == "P2_ROLLING" for t in after.trades)
    assert sum(after.daily_turnover.values()) < sum(before.daily_turnover.values())
