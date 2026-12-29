"""Unit, causality, risk-accounting, and contender-interface tests for joint_v59_replay."""

from __future__ import annotations

import json
from pathlib import Path

from bayn_research.jev.hft_ofi_microstructure import HftQuoteBucket5s, HftTradeBucket5s
from bayn_research.jev.jev_metalabel_calibration import MinuteBar
from bayn_research.jev.joint_v59_replay import (
    REFERENCE_EQUITY_USD,
    ContenderSpec,
    _alloc_edge_qp_notionals,
    _check_portfolio_and_bracket_risk,
    _hft_execute_order,
    _hft_pre_submission_anchor,
    builtin_contenders,
    compute_interaction_deltas,
    load_contenders,
    replay_joint_1m,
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
    assert s_loss_17765 == 50 and r_loss_17765 == "daily_loss_budget"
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

    summaries = {
        "B0_V59_LIVE": {"costGrid": {"3": {"meanPerDayUsd": 10.0}}},
        "L1_STRONG_P2": {"pairedDeltaAt3bp": {"deltaMeanPerDayUsd": 20.0}},
        "L2_UNCLAMP_10BP": {"pairedDeltaAt3bp": {"deltaMeanPerDayUsd": 15.0}},
        "J1_STRONG_UNCLAMP": {"pairedDeltaAt3bp": {"deltaMeanPerDayUsd": 30.0, "candMeanPerDayUsd": 40.0}},
    }
    inter = compute_interaction_deltas(summaries)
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
    from bayn_research.jev.joint_v59_replay import summarize_result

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
    from bayn_research.jev.joint_v59_replay import render_joint_markdown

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
