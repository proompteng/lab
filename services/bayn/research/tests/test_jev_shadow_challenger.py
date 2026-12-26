"""Pure-synthetic unit and regression tests for ``bayn_research.jev.shadow_challenger``.

Zero reads of mounted NVMe vaults or external market data.
"""

from __future__ import annotations

import copy
import gzip
import json
import math
from dataclasses import replace
from datetime import UTC, datetime
from pathlib import Path
from typing import Any
from zoneinfo import ZoneInfo

import pytest

from bayn_research.jev.compound_stack_w2 import BreadthSnapshot
from bayn_research.jev.jev_metalabel_calibration import JevProposalRecord, MinuteBar
from bayn_research.jev.shadow_challenger import (
    COLD_START_CONTROL_CONFIG,
    CURRENT_CAPITAL_USD,
    NO_APPROVAL_CONTROL_CONFIG,
    NO_JEV_FAST_CONFIG,
    SHADOW_CHALLENGER_CONFIG,
    SHADOW_ONLY_AUTHORITY,
    V59_MODEL_VERSION,
    CausalSizingModel,
    ProposalReceiptMeta,
    QuoteBucket5sFast,
    ShadowChallengerConfig,
    TradeBucket5sFast,
    V59RecordedPayload,
    _ensure_external_output_dir,
    audit_receipt_versions,
    compute_paired_comparison,
    compute_replay_summary,
    evaluate_v59_approval,
    evaluate_version_bound_approval,
    fit_causal_sizing_models,
    has_opposing_score_peaks,
    load_ready_proposals,
    replay_shadow_challenger,
    score_proposal_sizing,
    verify_portfolio_causality_perturbation,
)
from bayn_research.jev.xenon_jev_filter_study import (
    V59_JEV_MODEL,
    V59_QUESTION_NAMES,
    XenonFeatureInputs,
    build_v59_xenon_jev_request,
)

NY_TZ = ZoneInfo("America/New_York")
EPOCH_UTC = datetime(1970, 1, 1, tzinfo=UTC)
DUMMY_PNG_B64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=="


def _open_utc_ms(session_date: str) -> int:
    y, m, d = (int(x) for x in session_date.split("-"))
    return int((datetime(y, m, d, 9, 30, 0, tzinfo=NY_TZ).astimezone(UTC) - EPOCH_UTC).total_seconds() * 1000)


def _make_bar(op: float, hi: float, lo: float, cl: float, vol: float = 50_000.0) -> MinuteBar:
    return MinuteBar(open=op, high=hi, low=lo, close=cl, volume=vol, vwap=cl)


def _make_proposal(
    *,
    proposal_id: str = "p1",
    session_date: str = "2026-11-24",
    decision_minute: float = 40.25,
    symbol: str = "NVDA",
    direction: int = 1,
    setup: str = "SUPPORT_RECOVERY",
    model_version: str = "jev-1.14.0",
    entry_proxy: float = 100.0,
    stop_price: float = 99.5,
    target_price: float = 100.8,
    spread_bps: float = 2.0,
    setup_noul: float = 0.78,
    stop_noul: float = 0.76,
    prior_bar_volume: float = 50_000.0,
    stop_beyond_structure: bool | None = None,
    stop_touched_since_structure: bool | None = None,
    deterministic_target_obstruction: str | None = None,
    composite_rank: float | None = 0.75,
    target_obstructed_noul: float | None = 0.20,
) -> JevProposalRecord:
    stop_bps = abs(entry_proxy - stop_price) / entry_proxy * 10_000.0
    target_bps = abs(target_price - entry_proxy) / entry_proxy * 10_000.0
    return JevProposalRecord(
        proposal_id=proposal_id,
        session_date=session_date,
        decision_minute=decision_minute,
        entry_minute=math.floor(decision_minute) + 1,
        symbol=symbol,
        cluster="SEMICONDUCTORS" if symbol in ("NVDA", "AMD", "INTC") else "MEGACAP_TECH",
        direction=direction,
        setup=setup,
        model_version=model_version,
        entry_proxy_usd=entry_proxy,
        stop_price_usd=stop_price,
        target_price_usd=target_price,
        stop_bps=stop_bps,
        target_bps=target_bps,
        raw_rr=target_bps / stop_bps,
        spread_bps=spread_bps,
        setup_noul=setup_noul,
        stop_noul=stop_noul,
        target_obstructed_noul=target_obstructed_noul,
        p_min2=min(setup_noul, stop_noul),
        prior_bar_volume=prior_bar_volume,
        dir_gap_bps=25.0,
        qqq_align_bps=10.0,
        pm_align_bps=15.0,
        pm_range_bps=40.0,
        pm_volume=100_000.0,
        pm_break=1,
        passes_v53_structural=True,
        joint_confirm_sum=setup_noul + stop_noul,
        stop_above_half=stop_noul > 0.50,
        composite_rank=composite_rank,
        stop_beyond_structure=stop_beyond_structure,
        stop_touched_since_structure=stop_touched_since_structure,
        deterministic_target_obstruction=deterministic_target_obstruction,
    )


def _positive_model(sizing_mode: str = "causal_rr_stop") -> CausalSizingModel:
    if sizing_mode == "legacy_rr_only":
        return CausalSizingModel(
            sizing_mode="legacy_rr_only",
            means=(0.0,),
            stds=(1.0,),
            weights=(0.0,),
            intercept=0.70,
            max_train_date="2026-11-23",
        )
    return CausalSizingModel(
        sizing_mode="causal_rr_stop",
        means=(0.0, 0.0),
        stds=(1.0, 1.0),
        weights=(0.0, 0.0),
        intercept=0.70,
        max_train_date="2026-11-23",
    )


def _build_v59_fixture(
    *,
    symbol: str = "NVDA",
    tag: str = "F1_DIR_SEMI",
    side: str = "LONG",
    catalyst: float = 0.85,
    excursion: float = 0.82,
    red_flag: float = 0.15,
    chart_id: float = 0.90,
    exhaustion: float = 0.05,
    score_probs: dict[str, float] | None = None,
    score_val: float = 3.6,
) -> tuple[dict[str, Any], dict[str, Any]]:
    inp = XenonFeatureInputs(
        symbol=symbol,
        tag=tag,
        side=side,  # type: ignore[arg-type]
        raw_signal_value=30.0,
        atr10_bps=220.0,
        vol_scale=1.0,
        dvol10_usd=2_000_000_000.0,
        tob_usd=40_000.0,
        spread_bps=1.2,
        wide_recovered=False,
        stop_bps=150,
    )
    req = build_v59_xenon_jev_request(inp, png_base64=DUMMY_PNG_B64).request
    sprobs = score_probs or {"0": 0.0, "1": 0.0, "2": 0.1, "3": 0.2, "4": 0.7}
    regime_probs = {
        "orderly_directional": max(0.0, 1.0 - exhaustion - 0.10),
        "tight_compression": 0.10,
        "erratic_whipsaw": 0.0,
        "climactic_exhaustion": exhaustion,
    }
    regime_choice = max(regime_probs, key=lambda k: regime_probs[k])
    resp: dict[str, Any] = {
        "model": V59_JEV_MODEL,
        "usage": {"input_tokens": 100, "output_tokens": 20},
        "answers": {
            V59_QUESTION_NAMES["chart_identifiable"]: {"type": "noul", "noul": chart_id},
            V59_QUESTION_NAMES["tape_regime"]: {
                "type": "choice",
                "choice": regime_choice,
                "confidence": 0.80,
                "probabilities": regime_probs,
            },
            V59_QUESTION_NAMES["vwap_identifiable"]: {"type": "noul", "noul": 0.90},
            V59_QUESTION_NAMES["vwap_posture"]: {
                "type": "choice",
                "choice": "aligned_favorable",
                "confidence": 0.80,
                "probabilities": {
                    "aligned_favorable": 0.80,
                    "aligned_adverse": 0.05,
                    "pinned_neutral": 0.10,
                    "slicing_whipsaw": 0.05,
                },
            },
            V59_QUESTION_NAMES["catalyst_confirmed"]: {"type": "noul", "noul": catalyst},
            V59_QUESTION_NAMES["favorable_excursion"]: {"type": "noul", "noul": excursion},
            V59_QUESTION_NAMES["exhaustion_chase"]: {"type": "noul", "noul": red_flag},
            V59_QUESTION_NAMES["adverse_reversal"]: {"type": "noul", "noul": 0.10},
            V59_QUESTION_NAMES["broken_tape"]: {"type": "noul", "noul": 0.10},
            V59_QUESTION_NAMES["directional_conviction"]: {
                "type": "score",
                "score": score_val,
                "confidence": 0.90,
                "probabilities": dict(sprobs),
            },
            V59_QUESTION_NAMES["corridor_clarity"]: {
                "type": "score",
                "score": 3.6,
                "confidence": 0.90,
                "probabilities": {"0": 0.0, "1": 0.0, "2": 0.1, "3": 0.2, "4": 0.7},
            },
            V59_QUESTION_NAMES["tape_quality"]: {
                "type": "score",
                "score": 3.6,
                "confidence": 0.90,
                "probabilities": {"0": 0.0, "1": 0.0, "2": 0.1, "3": 0.2, "4": 0.7},
            },
        },
    }
    return req, resp


def test_authority_and_output_dir_guards() -> None:
    assert SHADOW_CHALLENGER_CONFIG.authority == SHADOW_ONLY_AUTHORITY
    assert SHADOW_CHALLENGER_CONFIG.starting_equity_usd == CURRENT_CAPITAL_USD
    with pytest.raises(ValueError, match="SHADOW_ONLY"):
        ShadowChallengerConfig(authority="PAPER")

    repo_root = Path(__file__).resolve().parents[4]
    for bad in (repo_root, repo_root / "docs", repo_root / "services"):
        with pytest.raises(ValueError, match="outside the repository checkout"):
            _ensure_external_output_dir(bad)


def test_pending_reservation_blocks_future_quote_leak_and_exit_missing_preserved() -> None:
    p1 = _make_proposal()
    d = p1.session_date
    p2 = _make_proposal(proposal_id="p2", symbol="AMD", decision_minute=40.25 + 1.0 / 60.0)
    o = _open_utc_ms(d)
    e = o + 40 * 60_000 + 15_000
    q = QuoteBucket5sFast(100_000_000, 100_020_000, 500, 500, 2.0, 100)
    t = TradeBucket5sFast(101_300_000, 101_400_000, 101_200_000, 101_350_000, 1000, 800, 200)
    cfg = ShadowChallengerConfig(max_concurrent_positions=1, fill_mode="one_shot_quote")

    def _run(nvda_q: dict[int, QuoteBucket5sFast], nvda_t: dict[int, TradeBucket5sFast], run_cfg=cfg):
        return replay_shadow_challenger(
            {d: [p1, p2]},
            [d],
            {},
            {d: _positive_model()},
            run_cfg,
            flow_admitted={(d, "p1"): True, (d, "p2"): True},
            breadth_map={(d, 39): BreadthSnapshot(True, 17, 6_000, 4_000)},
            eval_ts_map={(d, "p1"): (e, ""), (d, "p2"): (e + 1_000, "")},
            q_panels={("NVDA", d): nvda_q, ("AMD", d): {e - 5_000: q, e + 5_000: q}},
            t_panels={("NVDA", d): nvda_t, ("AMD", d): {e + 15_000: t}},
        )

    r_good = _run({e - 5_000: q, e + 5_000: q}, {e + 15_000: t})
    r_wide = _run({e - 5_000: q, e + 5_000: replace(q, ask_micros=100_800_000)}, {e + 15_000: t})
    r_miss_exit = _run({e - 5_000: q, e + 5_000: q}, {})

    # Changing +5s quote or deleting +15s exit must NOT change +1s admission (p2 stays blocked).
    assert [c.proposal.symbol for c in r_good.commitments] == ["NVDA"]
    assert [c.proposal.symbol for c in r_wide.commitments] == ["NVDA"]
    assert [c.proposal.symbol for c in r_miss_exit.commitments] == ["NVDA"]
    assert r_wide.trades == ()
    assert r_wide.skip_counts["NO_EXECUTABLE_QUOTE_FILL"] == 1

    # Missing exit preserves funded position as incomplete (never discarded as unexecuted).
    assert r_miss_exit.complete is False
    assert r_miss_exit.summary["complete"] is False
    assert r_miss_exit.summary["incompleteExitCount"] == 1
    assert len(r_miss_exit.incomplete_exits) == 1
    assert r_miss_exit.incomplete_exits[0].filled_shares == 500
    assert r_miss_exit.peak_bp_used_usd == pytest.approx(500 * 100.02 * 1.0002)

    with pytest.raises(RuntimeError, match="Incomplete exits"):
        _run(
            {e - 5_000: q, e + 5_000: q},
            {},
            run_cfg=ShadowChallengerConfig(
                max_concurrent_positions=1, fill_mode="one_shot_quote", incomplete_exit_policy="raise"
            ),
        )


def test_limit_collar_and_committed_headroom_prevent_overspend() -> None:
    p1 = _make_proposal()
    d = p1.session_date
    o = _open_utc_ms(d)
    e = o + 40 * 60_000 + 15_000
    q = QuoteBucket5sFast(100_000_000, 100_020_000, 500, 500, 2.0, 100)
    q_jump = replace(q, bid_micros=100_980_000, ask_micros=101_000_000, ask_size=5_000)
    t = TradeBucket5sFast(101_300_000, 101_400_000, 101_200_000, 101_350_000, 1000, 800, 200)

    def _sim(lim: float | None):
        cfg = ShadowChallengerConfig(max_concurrent_positions=1, entry_limit_slippage_bps=lim)
        return replay_shadow_challenger(
            {d: [p1]},
            [d],
            {},
            {d: _positive_model()},
            cfg,
            flow_admitted={(d, "p1"): True},
            breadth_map={(d, 39): BreadthSnapshot(True, 17, 6_000, 4_000)},
            eval_ts_map={(d, "p1"): (e, "")},
            q_panels={("NVDA", d): {e - 5_000: q, e + 5_000: q_jump}},
            t_panels={("NVDA", d): {e + 15_000: t}},
        )

    r_lim = _sim(10.0)
    assert r_lim.trades == ()
    assert r_lim.skip_counts["MISSED_LIMIT"] == 1
    assert r_lim.peak_bp_used_usd == 0.0

    r_nolim = _sim(None)
    assert len(r_nolim.trades) == 1
    tr = r_nolim.trades[0]
    comm = r_nolim.commitments[0]
    assert tr.notional_usd <= CURRENT_CAPITAL_USD
    assert tr.notional_usd <= comm.committed_notional_usd + 1e-6
    assert tr.risk_usd <= comm.committed_risk_usd + 1e-6
    assert r_nolim.peak_bp_used_usd <= CURRENT_CAPITAL_USD
    assert r_nolim.min_free_cash_usd >= 0.0


def test_accum_30s_interleaves_stop_and_cancels_remaining_entry() -> None:
    p1 = _make_proposal()
    d = p1.session_date
    o = _open_utc_ms(d)
    e = o + 40 * 60_000 + 15_000
    q = QuoteBucket5sFast(100_000_000, 100_020_000, 500, 500, 2.0, 100)
    t_win = TradeBucket5sFast(101_300_000, 101_400_000, 101_200_000, 101_350_000, 1000, 800, 200)
    t_stop = replace(
        t_win, open_micros=99_000_000, low_micros=98_000_000, high_micros=99_000_000, close_micros=98_000_000
    )
    t_flat = replace(
        t_win, open_micros=100_000_000, low_micros=100_000_000, high_micros=100_000_000, close_micros=100_000_000
    )

    cfg = ShadowChallengerConfig(max_concurrent_positions=1, fill_mode="accum_30s_vol_capped")
    res = replay_shadow_challenger(
        {d: [p1]},
        [d],
        {},
        {d: _positive_model()},
        cfg,
        flow_admitted={(d, "p1"): True},
        breadth_map={(d, 39): BreadthSnapshot(True, 17, 6_000, 4_000)},
        eval_ts_map={(d, "p1"): (e, "")},
        q_panels={("NVDA", d): {e - 5_000: q, e + 5_000: q, e + 15_000: q}},
        t_panels={("NVDA", d): {e + 10_000: t_stop, e + 15_000: t_flat, e + 20_000: t_win}},
    )
    assert len(res.trades) == 1
    tr = res.trades[0]
    assert tr.filled_shares == 500
    assert tr.is_stop is True
    assert tr.exit_reason == "STOP"
    assert tr.net_pnl_usd < 0.0


def test_duplicate_dates_rejected_everywhere() -> None:
    p1 = _make_proposal()
    d = p1.session_date
    with pytest.raises(ValueError, match="Duplicate session dates"):
        replay_shadow_challenger(
            {d: [p1]},
            [d, d],
            {},
            {d: _positive_model()},
            SHADOW_CHALLENGER_CONFIG,
            flow_admitted={},
            breadth_map={},
            eval_ts_map={},
            q_panels={},
            t_panels={},
        )
    with pytest.raises(ValueError, match="Duplicate session dates"):
        compute_replay_summary({d: 100.0}, [d, d], (), CURRENT_CAPITAL_USD)
    with pytest.raises(ValueError, match="Duplicate session dates"):
        compute_paired_comparison({d: 100.0}, {d: 50.0}, [d, d])


def test_version_bound_approval_and_v59_request_binding() -> None:
    p_ok = _make_proposal(setup_noul=0.70, stop_noul=0.70, model_version="jev-1.14.0")
    assert evaluate_version_bound_approval(p_ok).admitted is True
    assert evaluate_version_bound_approval(_make_proposal(setup_noul=0.95, stop_noul=0.50)).rejection_reason == (
        "STOP_NOT_ABOVE_HALF"
    )
    assert evaluate_version_bound_approval(_make_proposal(setup_noul=0.70, stop_noul=0.69)).rejection_reason == (
        "JOINT_SUM_BELOW_FLOOR"
    )
    assert evaluate_version_bound_approval(_make_proposal(stop_beyond_structure=False)).rejection_reason == (
        "STOP_NOT_BEYOND_STRUCTURE"
    )

    # Non-RECEIVED or missing legacy answers fail closed for version_bound, admit for no_approval_control.
    meta_nd = ProposalReceiptMeta("NOT_DISPATCHED", False, 1000, None)
    assert evaluate_version_bound_approval(p_ok, receipt_meta=meta_nd).rejection_reason == "JEV_NOT_RECEIVED"
    assert (
        evaluate_version_bound_approval(p_ok, approval_mode="no_approval_control", receipt_meta=meta_nd).admitted
        is True
    )
    meta_miss = ProposalReceiptMeta("RECEIVED", False, 1000, 2000)
    assert evaluate_version_bound_approval(p_ok, receipt_meta=meta_miss).rejection_reason == "MISSING_LEGACY_ANSWERS"

    # Legacy proposal carrying v59 payload rejected.
    req, resp = _build_v59_fixture()
    v59_rec = V59RecordedPayload(request=req, raw_response=resp, tag="F1_DIR_SEMI")
    assert evaluate_version_bound_approval(p_ok, v59_payload=v59_rec).rejection_reason == (
        "VERSION_MISMATCH_LEGACY_WITH_V59_PAYLOAD"
    )

    # v59 missing payload fails closed.
    p_v59 = _make_proposal(model_version=V59_MODEL_VERSION)
    assert evaluate_version_bound_approval(p_v59, v59_payload=None).rejection_reason == "MISSING_V59_RECORDED_PAYLOAD"

    # v59 request binding rejects wrong symbol, direction, and tag.
    assert (
        evaluate_version_bound_approval(
            _make_proposal(symbol="AMD", direction=-1, model_version=V59_MODEL_VERSION),
            v59_payload=v59_rec,
        ).rejection_reason
        == "V59_REQUEST_SYMBOL_MISMATCH"
    )
    assert (
        evaluate_version_bound_approval(
            _make_proposal(symbol="NVDA", direction=-1, model_version=V59_MODEL_VERSION),
            v59_payload=v59_rec,
        ).rejection_reason
        == "V59_REQUEST_DIRECTION_MISMATCH"
    )
    assert (
        evaluate_version_bound_approval(
            _make_proposal(symbol="NVDA", direction=1, model_version=V59_MODEL_VERSION),
            v59_payload=V59RecordedPayload(request=req, raw_response=resp, tag="P2_MID_SEMI"),
        ).rejection_reason
        == "V59_REQUEST_TAG_MISMATCH"
    )

    # Matching v59 CONVICTION admits and VETO_ONLY populates bands + composite.
    ok_v59 = evaluate_version_bound_approval(p_v59, v59_payload=v59_rec, v59_admission_mode="CONVICTION")
    assert ok_v59.admitted is True
    assert ok_v59.v59_tier == "HIGH_CONVICTION"

    vo_ok = evaluate_v59_approval(req, resp, symbol="NVDA", tag="F1_DIR_SEMI", side="LONG", admission_mode="VETO_ONLY")
    assert vo_ok.admitted is True
    assert vo_ok.tier is None
    assert vo_ok.catalyst_band == "YES"
    assert vo_ok.composite_quality_micros > 0

    bimodal = {"0": 0.30, "1": 0.10, "2": 0.05, "3": 0.25, "4": 0.30}
    assert has_opposing_score_peaks(bimodal) is True
    req_bi, resp_bi = _build_v59_fixture(score_probs=bimodal, score_val=2.15)
    assert (
        evaluate_v59_approval(
            req_bi, resp_bi, symbol="NVDA", tag="F1_DIR_SEMI", side="LONG", admission_mode="VETO_ONLY"
        ).rejection_reason
        == "BIMODAL_SCORE_RISK"
    )
    assert evaluate_version_bound_approval(_make_proposal(model_version="")).rejection_reason == (
        "UNSUPPORTED_MODEL_VERSION"
    )


def test_short_collateral_funding_and_decoupled_sizing_cost() -> None:
    d = "2026-11-24"
    o = _open_utc_ms(d)
    e = o + 40 * 60_000 + 15_000
    p_short = _make_proposal(
        proposal_id="ps",
        session_date=d,
        direction=-1,
        entry_proxy=100.0,
        stop_price=100.5,
        target_price=98.5,
    )
    q = QuoteBucket5sFast(100_000_000, 100_020_000, 500, 500, 2.0, -100)
    t = TradeBucket5sFast(97_800_000, 98_000_000, 97_500_000, 97_600_000, 1000, 200, 800)
    cfg = ShadowChallengerConfig(max_concurrent_positions=1, extra_slippage_bps_per_side=2.0)
    res_2bp = replay_shadow_challenger(
        {d: [p_short]},
        [d],
        {},
        {d: _positive_model()},
        cfg,
        flow_admitted={(d, "ps"): True},
        breadth_map={(d, 39): BreadthSnapshot(True, 17, 4_000, 6_000)},
        eval_ts_map={(d, "ps"): (e, "")},
        q_panels={("NVDA", d): {e - 5_000: q, e + 5_000: q}},
        t_panels={("NVDA", d): {e + 15_000: t}},
    )
    res_5bp = replay_shadow_challenger(
        {d: [p_short]},
        [d],
        {},
        {d: _positive_model()},
        replace(cfg, extra_slippage_bps_per_side=5.0),
        flow_admitted={(d, "ps"): True},
        breadth_map={(d, 39): BreadthSnapshot(True, 17, 4_000, 6_000)},
        eval_ts_map={(d, "ps"): (e, "")},
        q_panels={("NVDA", d): {e - 5_000: q, e + 5_000: q}},
        t_panels={("NVDA", d): {e + 15_000: t}},
    )
    assert len(res_2bp.trades) == 1
    assert res_2bp.min_free_cash_usd >= 0.0
    assert res_2bp.peak_bp_used_usd <= CURRENT_CAPITAL_USD
    assert res_2bp.peak_short_collateral_usd > res_2bp.peak_bp_used_usd
    # Decoupled sizing_cost_slippage_bps_per_side keeps trade selection identical and degrades PnL monotonically.
    assert res_5bp.trades[0].filled_shares == res_2bp.trades[0].filled_shares
    assert res_5bp.trades[0].net_pnl_usd < res_2bp.trades[0].net_pnl_usd
    s_2 = score_proposal_sizing(d, p_short, models_by_date={d: _positive_model()}, cfg=cfg, pre_spread_bps=2.0)
    s_5 = score_proposal_sizing(
        d,
        p_short,
        models_by_date={d: _positive_model()},
        cfg=replace(cfg, extra_slippage_bps_per_side=5.0),
        pre_spread_bps=2.0,
    )
    assert s_2 == s_5


def test_bar_1m_spread_honors_breadth_flip_exit_and_incomplete_exit() -> None:
    d = "2026-11-24"
    p = _make_proposal(session_date=d, decision_minute=40.25, entry_proxy=100.0, stop_price=99.0, target_price=105.0)
    bars = {
        41: _make_bar(100.0, 100.5, 99.8, 100.2),
        42: _make_bar(100.2, 100.4, 99.9, 100.1),
        43: _make_bar(100.1, 100.3, 99.9, 100.0),
    }
    breadth = {
        (d, 39): BreadthSnapshot(True, 17, 6_000, 4_000),
        (d, 41): BreadthSnapshot(True, 17, 2_000, 8_000),  # flips at min 41 -> exit at open of min 42!
    }
    cfg = replace(SHADOW_CHALLENGER_CONFIG, fill_mode="bar_1m_spread", enable_breadth_flip_exit=True)
    res = replay_shadow_challenger(
        {d: [p]},
        [d],
        {("NVDA", d): bars},
        {d: _positive_model()},
        cfg,
        flow_admitted={(d, "p1"): True},
        breadth_map=breadth,
        eval_ts_map={},
        q_panels={},
        t_panels={},
    )
    assert len(res.trades) == 1
    assert res.trades[0].exit_reason == "FLIP"

    # Incomplete exit when only entry bar exists
    res_inc = replay_shadow_challenger(
        {d: [p]},
        [d],
        {("NVDA", d): {41: _make_bar(100.0, 100.5, 99.8, 100.2)}},
        {d: _positive_model()},
        replace(cfg, enable_breadth_flip_exit=False),
        flow_admitted={(d, "p1"): True},
        breadth_map={(d, 39): BreadthSnapshot(True, 17, 6_000, 4_000)},
        eval_ts_map={},
        q_panels={},
        t_panels={},
    )
    assert res_inc.complete is False
    assert len(res_inc.incomplete_exits) == 1


def test_load_ready_proposals_includes_not_dispatched_and_audit(tmp_path: Path) -> None:
    p = tmp_path / "receipts.tsv.gz"
    prop_ok = json.dumps(
        [
            {
                "proposalId": "pr1",
                "positionSide": "LONG",
                "stopPriceMicros": "99500000",
                "profitLimitPriceMicros": "101000000",
                "source": {"setup": "SUPPORT_RECOVERY"},
            }
        ]
    )
    prop_nd = json.dumps(
        [
            {
                "proposalId": "pr2",
                "positionSide": "LONG",
                "stopPriceMicros": "99500000",
                "profitLimitPriceMicros": "101000000",
                "source": {"setup": "SUPPORT_RECOVERY"},
            }
        ]
    )
    ans_ok = json.dumps(
        {
            "support_recovery_confirmed": {"noul": 0.80},
            "support_recovery_stop_invalidates": {"noul": 0.78},
        }
    )
    rows = [
        "request_id\tcycle_id\tsymbol\tobserved_at\tbid_micros\task_micros\tcapital_micros\tdisposition_status\tjev_status\tjev_model\tjev_started_at\tjev_completed_at\tjev_answers_json\tproposals_json",
        f"r1\tc1\tNVDA\t2026-11-24T15:10:15Z\t99980000\t100000000\t93005280000\tREADY\tRECEIVED\tjev-1.14.0\t2026-11-24T15:10:15Z\t2026-11-24T15:10:18Z\t{ans_ok}\t{prop_ok}",
        f"r2\tc2\tAMD\t2026-11-24T15:10:16Z\t99980000\t100000000\t93005280000\tREADY\tNOT_DISPATCHED\t\t\t\t{{}}\t{prop_nd}",
    ]
    with gzip.open(p, "wt", encoding="utf-8") as fh:
        fh.write("\n".join(rows) + "\n")

    audit = audit_receipt_versions(p)
    assert audit["totalRows"] == 2
    assert audit["v59Count"] == 0
    assert audit["equityByStatus"] == {"NOT_DISPATCHED": 1, "RECEIVED": 1}

    bars = {
        ("NVDA", "2026-11-24"): {0: _make_bar(100.0, 100.1, 99.9, 100.0), 39: _make_bar(100.0, 100.1, 99.9, 100.0)},
        ("AMD", "2026-11-24"): {0: _make_bar(100.0, 100.1, 99.9, 100.0), 39: _make_bar(100.0, 100.1, 99.9, 100.0)},
    }
    obs_props, obs_ts, obs_meta = load_ready_proposals(p, bars, {}, {}, {}, decision_clock="observed_at")
    assert [x.proposal_id for x in obs_props["2026-11-24"]] == ["pr1", "pr2"]
    assert obs_meta[("2026-11-24", "pr2")].jev_status == "NOT_DISPATCHED"
    assert obs_meta[("2026-11-24", "pr2")].has_legacy_answers is False
    assert ("2026-11-24", "pr2") in obs_ts
    assert NO_JEV_FAST_CONFIG.decision_clock == "observed_at"
    assert NO_APPROVAL_CONTROL_CONFIG.approval_mode == "no_approval_control"
    assert COLD_START_CONTROL_CONFIG.sizing_mode == "cold_start_unit"


def test_causal_sizing_and_portfolio_causality_perturbation() -> None:
    dates = [f"2026-11-{day:02d}" for day in range(10, 17)]
    proposals: dict[str, list[JevProposalRecord]] = {}
    bars_a: dict[tuple[str, str], dict[int, MinuteBar]] = {}
    for i, dt in enumerate(dates):
        ps = []
        day_bars = {m: _make_bar(100.0, 100.2, 99.8, 100.0) for m in range(390)}
        for j in range(6):
            win = (i + j) % 2 == 0
            ps.append(
                _make_proposal(
                    proposal_id=f"p_{i}_{j}",
                    session_date=dt,
                    decision_minute=35.0 + j,
                    stop_price=99.5,
                    target_price=100.8 if win else 100.4,
                )
            )
            em = math.floor(35.0 + j) + 1
            day_bars[em] = _make_bar(100.0, 102.0 if win else 100.1, 99.9 if win else 98.0, 101.0 if win else 99.0)
        proposals[dt] = ps
        bars_a[("NVDA", dt)] = day_bars

    bars_b = copy.deepcopy(bars_a)
    for m in range(390):
        bars_b[("NVDA", dates[5])][m] = _make_bar(100.0, 150.0, 50.0, 100.0)
    ma = fit_causal_sizing_models(proposals, bars_a, dates, warmup_sessions=5)
    mb = fit_causal_sizing_models(proposals, bars_b, dates, warmup_sessions=5)
    assert ma[dates[5]].canonical_hash() == mb[dates[5]].canonical_hash()
    assert ma[dates[5]].max_train_date == dates[4]

    # Portfolio-level multi-cutoff causality check with colliding proposals.
    d = "2026-11-24"
    o = _open_utc_ms(d)
    e = o + 40 * 60_000 + 15_000
    p1 = _make_proposal(proposal_id="p1", session_date=d, decision_minute=40.25, symbol="NVDA")
    p2 = _make_proposal(proposal_id="p2", session_date=d, decision_minute=40.25 + 1.0 / 60.0, symbol="AMD")
    q = QuoteBucket5sFast(100_000_000, 100_020_000, 500, 500, 2.0, 100)
    t = TradeBucket5sFast(101_300_000, 101_400_000, 101_200_000, 101_350_000, 1000, 800, 200)
    report = verify_portfolio_causality_perturbation(
        {d: [p1, p2]},
        [d],
        {},
        {d: _positive_model()},
        ShadowChallengerConfig(max_concurrent_positions=1),
        flow_admitted={(d, "p1"): True, (d, "p2"): True},
        breadth_map={(d, 39): BreadthSnapshot(True, 17, 6_000, 4_000)},
        eval_ts_map={(d, "p1"): (e, ""), (d, "p2"): (e + 1_000, "")},
        q_panels={("NVDA", d): {e - 5_000: q, e + 5_000: q}, ("AMD", d): {e - 5_000: q, e + 5_000: q}},
        t_panels={("NVDA", d): {e + 15_000: t}, ("AMD", d): {e + 15_000: t}},
    )
    assert report["passed"] is True
    assert report["cutoffsChecked"] == 2
    assert report["flippedCutoffs"] == 0
