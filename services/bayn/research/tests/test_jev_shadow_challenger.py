"""Pure-synthetic unit and regression tests for ``bayn_research.jev.shadow_challenger``.

Zero reads of mounted NVMe vaults or external market data.
"""

from __future__ import annotations

import copy
import gzip
import json
import math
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
    SHADOW_CHALLENGER_CONFIG,
    SHADOW_ONLY_AUTHORITY,
    CausalSizingModel,
    QuoteBucket5sFast,
    ShadowChallengerConfig,
    ShadowTradeRecord,
    TradeBucket5sFast,
    V59RecordedPayload,
    audit_receipt_versions,
    compute_paired_comparison,
    compute_replay_summary,
    evaluate_admission_clock,
    evaluate_v59_approval,
    evaluate_version_bound_approval,
    execute_committed_entry,
    fit_causal_sizing_models,
    has_opposing_score_peaks,
    replay_shadow_challenger,
    score_proposal_sizing,
    simulate_5s_exit,
    verify_admission_causality_perturbation,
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
    catalyst: float = 0.85,
    excursion: float = 0.82,
    red_flag: float = 0.15,
    chart_id: float = 0.90,
    exhaustion: float = 0.05,
    score_probs: dict[str, float] | None = None,
    score_val: float = 3.6,
) -> tuple[dict[str, Any], dict[str, Any]]:
    inp = XenonFeatureInputs(
        symbol="NVDA",
        tag="F1_DIR_SEMI",
        side="LONG",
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


def test_authority_must_be_shadow_only() -> None:
    assert SHADOW_CHALLENGER_CONFIG.authority == SHADOW_ONLY_AUTHORITY
    assert SHADOW_CHALLENGER_CONFIG.starting_equity_usd == CURRENT_CAPITAL_USD
    with pytest.raises(ValueError, match="SHADOW_ONLY"):
        ShadowChallengerConfig(authority="PAPER")


def test_future_perturbation_cannot_flip_admission_regression() -> None:
    d = "2026-11-24"
    o_ms = _open_utc_ms(d)
    p = _make_proposal(session_date=d, decision_minute=40.25)
    eval_ms = o_ms + int(40.25 * 60_000)
    pre_b = o_ms + 40 * 60_000 + 5_000  # ends at 40:10 <= 40:15
    post_b = o_ms + 40 * 60_000 + 15_000  # starts at 40:15, ends at 40:20 > 40:15

    q_panels = {
        ("NVDA", d): {
            pre_b: QuoteBucket5sFast(100_000_000, 100_020_000, 500, 300, 2.0, 200),
            post_b: QuoteBucket5sFast(100_000_000, 100_020_000, 500, 300, 2.0, 100),
        }
    }
    t_panels = {
        ("NVDA", d): {
            pre_b: TradeBucket5sFast(100_000_000, 100_050_000, 99_990_000, 100_030_000, 1000, 700, 300),
            post_b: TradeBucket5sFast(100_000_000, 100_050_000, 99_990_000, 100_030_000, 1000, 700, 300),
        }
    }
    breadth = {
        (d, 39): BreadthSnapshot(sufficient=True, observed_symbols=17, long_breadth_bps=6_000, short_breadth_bps=4_000)
    }
    res = verify_admission_causality_perturbation(
        {d: [p]},
        [d],
        {d: _positive_model()},
        SHADOW_CHALLENGER_CONFIG,
        flow_admitted={(d, p.proposal_id): True},
        breadth_map=breadth,
        eval_ts_map={(d, p.proposal_id): (eval_ms, "2026-11-24T15:10:15Z")},
        q_panels=q_panels,
        t_panels=t_panels,
    )
    assert res == {"checkedProposals": 1, "flippedAdmissions": 0, "passed": True}


def test_intra_minute_5s_stop_beats_phantom_1m_target_regression() -> None:
    d = "2026-11-24"
    o_ms = _open_utc_ms(d)
    p = _make_proposal(
        session_date=d,
        decision_minute=40.25,
        entry_proxy=100.0,
        stop_price=99.5,
        target_price=100.6,
    )
    fill_b = o_ms + 40 * 60_000 + 20_000
    b_stop = fill_b + 5_000
    b_tgt = fill_b + 10_000
    # 1m bar hits target first in naive bar replay, but 5s sequence hits stop BEFORE target.
    bars = {41: _make_bar(100.0, 101.5, 99.4, 101.2)}
    t_map = {
        b_stop: TradeBucket5sFast(100_000_000, 100_050_000, 99_450_000, 99_500_000, 500, 100, 400),
        b_tgt: TradeBucket5sFast(99_600_000, 101_500_000, 99_600_000, 101_400_000, 900, 800, 100),
    }
    q_map = {
        b_stop: QuoteBucket5sFast(99_480_000, 99_500_000, 300, 300, 2.0, -200),
        b_tgt: QuoteBucket5sFast(101_380_000, 101_400_000, 300, 300, 2.0, 200),
    }
    ex = simulate_5s_exit(
        p,
        last_fill_bucket_ms=fill_b,
        open_utc_ms=o_ms,
        close_minute=390,
        sorted_bucket_ms=[b_stop, b_tgt],
        q_map=q_map,
        t_map=t_map,
        bars=bars,
        breadth_map={},
        cfg=SHADOW_CHALLENGER_CONFIG,
    )
    assert ex is not None
    assert ex.is_stop is True
    assert ex.exit_reason == "STOP"
    assert ex.exit_price_usd < 99.5


def test_version_bound_approval_legacy_and_v59_isolation() -> None:
    p_ok = _make_proposal(setup_noul=0.70, stop_noul=0.70, model_version="jev-1.14.0")
    assert evaluate_version_bound_approval(p_ok).admitted is True

    # Legacy boundary checks
    assert evaluate_version_bound_approval(_make_proposal(setup_noul=0.95, stop_noul=0.50)).rejection_reason == (
        "STOP_NOT_ABOVE_HALF"
    )
    assert evaluate_version_bound_approval(_make_proposal(setup_noul=0.70, stop_noul=0.69)).rejection_reason == (
        "JOINT_SUM_BELOW_FLOOR"
    )
    assert evaluate_version_bound_approval(_make_proposal(stop_beyond_structure=False)).rejection_reason == (
        "STOP_NOT_BEYOND_STRUCTURE"
    )

    # Reject legacy proposal carrying a v59 payload
    req, resp = _build_v59_fixture()
    v59_rec = V59RecordedPayload(request=req, raw_response=resp, tag="F1_DIR_SEMI")
    mismatch = evaluate_version_bound_approval(p_ok, v59_payload=v59_rec)
    assert mismatch.admitted is False
    assert mismatch.rejection_reason == "VERSION_MISMATCH_LEGACY_WITH_V59_PAYLOAD"

    # v59 missing payload MUST fail closed (never fabricate)
    p_v59 = _make_proposal(model_version=V59_JEV_MODEL)
    missing = evaluate_version_bound_approval(p_v59, v59_payload=None)
    assert missing.admitted is False
    assert missing.rejection_reason == "MISSING_V59_RECORDED_PAYLOAD"

    # v59 valid CONVICTION admits
    ok_v59 = evaluate_version_bound_approval(p_v59, v59_payload=v59_rec, v59_admission_mode="CONVICTION")
    assert ok_v59.admitted is True
    assert ok_v59.protocol_family == "V59"
    assert ok_v59.v59_tier == "HIGH_CONVICTION"

    # v59 red-flag veto rejects both CONVICTION and VETO_ONLY
    req_rf, resp_rf = _build_v59_fixture(red_flag=0.75)
    assert (
        evaluate_v59_approval(
            req_rf, resp_rf, symbol="NVDA", tag="F1_DIR_SEMI", side="LONG", admission_mode="VETO_ONLY"
        ).rejection_reason
        == "RED_FLAG_VETO"
    )

    # Bimodal opposing score peaks fail VETO_ONLY
    bimodal = {"0": 0.30, "1": 0.10, "2": 0.05, "3": 0.25, "4": 0.30}
    assert has_opposing_score_peaks(bimodal) is True
    assert has_opposing_score_peaks({"0": 0.0, "1": 0.0, "2": 0.2, "3": 0.3, "4": 0.5}) is False
    req_bi, resp_bi = _build_v59_fixture(score_probs=bimodal, score_val=2.15)
    assert (
        evaluate_v59_approval(
            req_bi, resp_bi, symbol="NVDA", tag="F1_DIR_SEMI", side="LONG", admission_mode="VETO_ONLY"
        ).rejection_reason
        == "BIMODAL_SCORE_RISK"
    )

    # Unknown/empty model version fails closed
    assert evaluate_version_bound_approval(_make_proposal(model_version="")).rejection_reason == (
        "UNSUPPORTED_MODEL_VERSION"
    )


def test_audit_receipt_versions_detects_missing_v59(tmp_path: Path) -> None:
    p = tmp_path / "receipts.tsv.gz"
    rows = [
        "jev_model\tsymbol\tjev_completed_at",
        "jev-1.14.0\tNVDA\t2026-11-24T15:00:00Z",
        "jev-1.13.0\tBTC/USD\t2026-10-26T15:00:00Z",
        "\tAAPL\t2026-10-27T15:00:00Z",
    ]
    with gzip.open(p, "wt", encoding="utf-8") as fh:
        fh.write("\n".join(rows) + "\n")
    audit = audit_receipt_versions(p)
    assert audit["totalRows"] == 3
    assert audit["v59Count"] == 0
    assert audit["v59Present"] is False
    assert audit["equityDateCount"] == 2


def test_causal_sizing_independence_and_zero_future_leakage() -> None:
    model = _positive_model("causal_rr_stop")
    p1 = _make_proposal(setup_noul=0.95, stop_noul=0.95, composite_rank=0.99, target_obstructed_noul=0.01)
    p2 = _make_proposal(setup_noul=0.51, stop_noul=0.51, composite_rank=0.10, target_obstructed_noul=0.99)
    assert model.predict_probability(p1) == model.predict_probability(p2)
    d1 = model.score_multiplier(p1, pre_spread_bps=2.0)
    d2 = model.score_multiplier(p2, pre_spread_bps=2.0)
    assert d1 == d2

    # Wide spread / tight stop rejected by spread-aware cost_r while legacy 4bp accepts
    p_tight = _make_proposal(entry_proxy=100.0, stop_price=99.8, target_price=100.2)
    # p_tight has stop_bps=20bp, raw_rr=1.0 -> eff_rr=1.5; prob=sigmoid(0.70)=0.6682
    # ev_gross = 0.6682*1.5 - 0.3318 = 0.6705; legacy cost_r=4/20=0.20 (pass); spread=16bp -> cost_r=20/20=1.0 (veto)
    assert model.score_multiplier(p_tight, pre_spread_bps=16.0, spread_aware_cost_r=False).multiplier > 0.0
    assert model.score_multiplier(p_tight, pre_spread_bps=16.0, spread_aware_cost_r=True).multiplier == 0.0

    # Mutating test_date / future bars cannot alter model trained strictly on earlier dates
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
    assert dates[5] in ma
    assert ma[dates[5]].canonical_hash() == mb[dates[5]].canonical_hash()
    assert ma[dates[5]].max_train_date == dates[4]


def test_displayed_size_30s_no_double_count_delay_and_no_fallback() -> None:
    d = "2026-11-24"
    o_ms = _open_utc_ms(d)
    p = _make_proposal(session_date=d, decision_minute=40.25, entry_proxy=100.0, stop_price=99.5, target_price=101.0)
    eval_ms = o_ms + int(40.25 * 60_000)
    first_b = ((eval_ms // 5_000) + 1) * 5_000

    q_map = {first_b + k * 5_000: QuoteBucket5sFast(100_000_000, 100_020_000, 200, 100, 2.0, 50) for k in range(8)}
    # Zero trade volume on buckets 1..5 -> accum_30s_vol_capped MUST NOT double-count static resting 100sh!
    t_zero = {
        first_b + k * 5_000: TradeBucket5sFast(100_010_000, 100_020_000, 100_000_000, 100_010_000, 0, 0, 0)
        for k in range(8)
    }
    comm = evaluate_admission_clock(
        d,
        p.decision_minute,
        (p,),
        open_positions=(),
        equity_usd=CURRENT_CAPITAL_USD,
        cash_usd=CURRENT_CAPITAL_USD,
        day_peak_usd=CURRENT_CAPITAL_USD,
        halted=False,
        sym_daily_risk_usd={},
        session_risk_used_usd=0.0,
        sym_daily_trades={},
        last_stop_complete_min={},
        models_by_date={d: _positive_model()},
        flow_admitted={(d, p.proposal_id): True},
        breadth_map={(d, 39): BreadthSnapshot(True, 17, 6_000, 4_000)},
        eval_ts_map={(d, p.proposal_id): (eval_ms, "2026-11-24T15:10:15Z")},
        q_panels={("NVDA", d): q_map},
        t_panels={("NVDA", d): t_zero},
        v59_payloads=None,
        cfg=SHADOW_CHALLENGER_CONFIG,
    )[0][0]
    assert comm.planned_shares > 100

    res_1shot = execute_committed_entry(
        comm, eval_ms=eval_ms, q_map=q_map, t_map=t_zero, bars={}, cfg=SHADOW_CHALLENGER_CONFIG
    )
    assert res_1shot.filled_shares == 100

    cfg_30s = ShadowChallengerConfig(fill_mode="accum_30s_vol_capped")
    res_30s_zero = execute_committed_entry(comm, eval_ms=eval_ms, q_map=q_map, t_map=t_zero, bars={}, cfg=cfg_30s)
    assert res_30s_zero.filled_shares == 100  # zero double-count

    t_active = {
        first_b + k * 5_000: TradeBucket5sFast(100_010_000, 100_020_000, 100_000_000, 100_010_000, 200, 100, 100)
        for k in range(8)
    }
    res_30s_vol = execute_committed_entry(comm, eval_ms=eval_ms, q_map=q_map, t_map=t_active, bars={}, cfg=cfg_30s)
    # k=0 gives 100, k=1..5 each cap at min(100, int(200*0.25)=50) -> 100 + 5*50 = 350 (or planned_shares if smaller)
    assert res_30s_vol.filled_shares == min(comm.planned_shares, 350)

    # 5s delay shifts execution bucket forward
    cfg_del = ShadowChallengerConfig(fill_mode="one_shot_quote", entry_delay_ms=5_000)
    res_del = execute_committed_entry(comm, eval_ms=eval_ms, q_map=q_map, t_map=t_zero, bars={}, cfg=cfg_del)
    assert res_del.last_fill_bucket_ms == first_b + 5_000


def test_concentration_caps_and_controls() -> None:
    d = "2026-11-24"
    o_ms = _open_utc_ms(d)
    p = _make_proposal(session_date=d, decision_minute=40.25, entry_proxy=100.0, stop_price=99.5, target_price=101.0)
    eval_ms = o_ms + int(40.25 * 60_000)
    pre_b = o_ms + 40 * 60_000 + 5_000
    q_panels = {("NVDA", d): {pre_b: QuoteBucket5sFast(100_000_000, 100_020_000, 500, 500, 2.0, 100)}}
    breadth = {(d, 39): BreadthSnapshot(True, 17, 6_000, 4_000)}

    # Already hit 125bp symbol daily risk cap -> rejected
    sym_risk_cap = CURRENT_CAPITAL_USD * (125.0 / 10_000.0)
    committed, skips = evaluate_admission_clock(
        d,
        p.decision_minute,
        (p,),
        open_positions=(),
        equity_usd=CURRENT_CAPITAL_USD,
        cash_usd=CURRENT_CAPITAL_USD,
        day_peak_usd=CURRENT_CAPITAL_USD,
        halted=False,
        sym_daily_risk_usd={"NVDA": sym_risk_cap},
        session_risk_used_usd=sym_risk_cap,
        sym_daily_trades={"NVDA": 1},
        last_stop_complete_min={},
        models_by_date={d: _positive_model()},
        flow_admitted={(d, p.proposal_id): True},
        breadth_map=breadth,
        eval_ts_map={(d, p.proposal_id): (eval_ms, "2026-11-24T15:10:15Z")},
        q_panels=q_panels,
        t_panels={},
        v59_payloads=None,
        cfg=SHADOW_CHALLENGER_CONFIG,
    )
    assert committed == []
    assert skips["NO_HEADROOM"] == 1

    # No-approval control admits unapproved structural proposal; cold-start sizes at 1.0 with empty models
    p_unappr = _make_proposal(session_date=d, decision_minute=40.25, setup_noul=0.40, stop_noul=0.40)
    na_comm, _ = evaluate_admission_clock(
        d,
        p_unappr.decision_minute,
        (p_unappr,),
        open_positions=(),
        equity_usd=CURRENT_CAPITAL_USD,
        cash_usd=CURRENT_CAPITAL_USD,
        day_peak_usd=CURRENT_CAPITAL_USD,
        halted=False,
        sym_daily_risk_usd={},
        session_risk_used_usd=0.0,
        sym_daily_trades={},
        last_stop_complete_min={},
        models_by_date={d: _positive_model()},
        flow_admitted={(d, p_unappr.proposal_id): True},
        breadth_map=breadth,
        eval_ts_map={(d, p_unappr.proposal_id): (eval_ms, "2026-11-24T15:10:15Z")},
        q_panels=q_panels,
        t_panels={},
        v59_payloads=None,
        cfg=NO_APPROVAL_CONTROL_CONFIG,
    )
    assert len(na_comm) == 1
    cs_dec = score_proposal_sizing(d, p, models_by_date={}, cfg=COLD_START_CONTROL_CONFIG, pre_spread_bps=2.0)
    assert cs_dec.multiplier == 1.0
    assert cs_dec.probability is None


def test_paired_comparison_and_concentration_metrics() -> None:
    dates = ["2026-11-23", "2026-11-24", "2026-11-25", "2026-12-02", "2026-12-03"]
    daily_ch = {"2026-11-23": 50.0, "2026-11-24": 300.0, "2026-11-25": 200.0, "2026-12-02": 100.0, "2026-12-03": 150.0}
    daily_ctrl = {
        "2026-11-23": -50.0,
        "2026-11-24": 400.0,
        "2026-11-25": 100.0,
        "2026-12-02": -20.0,
        "2026-12-03": 20.0,
    }
    trades = [
        ShadowTradeRecord(
            session_date=dt,
            decision_minute=40.0,
            symbol="NVDA",
            direction=1,
            setup="SUPPORT_RECOVERY",
            model_version="jev-1.14.0",
            planned_shares=100,
            filled_shares=100,
            fill_price_usd=100.0,
            exit_price_usd=101.0,
            exit_reason="TARGET",
            is_stop=False,
            notional_usd=10_000.0,
            risk_usd=50.0,
            fees_usd=0.05,
            net_pnl_usd=val,
            multiplier=0.8,
            pre_spread_bps=2.0,
            effective_stop_bps=50.0,
        )
        for dt, val in daily_ch.items()
    ]
    summary = compute_replay_summary(daily_ch, dates, trades, CURRENT_CAPITAL_USD)
    assert summary["totalPnlUsd"] == 800.0
    assert summary["nov24To25SharePct"] == 62.5
    assert summary["minusTop3DailyUsd"] == 75.0
    # Verify JSON round-trip cleanly
    json.loads(json.dumps(summary))

    paired = compute_paired_comparison(daily_ch, daily_ctrl, dates)
    assert paired["nDates"] == 5
    assert paired["meanDeltaUsd"] == 70.0


def test_replay_shadow_challenger_end_to_end_no_fallback_on_wide_spread() -> None:
    d = "2026-11-24"
    o_ms = _open_utc_ms(d)
    p1 = _make_proposal(proposal_id="p1", session_date=d, decision_minute=40.25, symbol="NVDA", target_price=101.5)
    p2 = _make_proposal(proposal_id="p2", session_date=d, decision_minute=40.25, symbol="AMD", target_price=100.8)
    eval_ms = o_ms + int(40.25 * 60_000)
    pre_b = o_ms + 40 * 60_000 + 5_000
    first_b = ((eval_ms // 5_000) + 1) * 5_000
    exit_b = first_b + 10_000

    # p1 has tight pre-decision spread (admitted) but WIDE post-decision spread (fails execution!).
    # With max_concurrent_positions=1, replay must NOT fall back to p2.
    q_panels = {
        ("NVDA", d): {
            pre_b: QuoteBucket5sFast(100_000_000, 100_020_000, 500, 500, 2.0, 100),
            first_b: QuoteBucket5sFast(100_000_000, 100_800_000, 500, 500, 80.0, 100),
        },
        ("AMD", d): {
            pre_b: QuoteBucket5sFast(100_000_000, 100_020_000, 500, 500, 2.0, 100),
            first_b: QuoteBucket5sFast(100_000_000, 100_020_000, 500, 500, 2.0, 100),
            exit_b: QuoteBucket5sFast(101_300_000, 101_320_000, 500, 500, 2.0, 100),
        },
    }
    t_panels = {
        ("AMD", d): {
            exit_b: TradeBucket5sFast(101_300_000, 101_400_000, 101_200_000, 101_350_000, 1000, 800, 200),
        }
    }
    cfg = ShadowChallengerConfig(max_concurrent_positions=1)
    res = replay_shadow_challenger(
        {d: [p1, p2]},
        [d],
        {
            ("NVDA", d): {41: _make_bar(100.0, 101.0, 99.8, 100.5)},
            ("AMD", d): {41: _make_bar(100.0, 101.5, 99.8, 101.2)},
        },
        {d: _positive_model()},
        cfg,
        flow_admitted={(d, "p1"): True, (d, "p2"): True},
        breadth_map={(d, 39): BreadthSnapshot(True, 17, 6_000, 4_000)},
        eval_ts_map={(d, "p1"): (eval_ms, "2026-11-24T15:10:15Z"), (d, "p2"): (eval_ms, "2026-11-24T15:10:15Z")},
        q_panels=q_panels,
        t_panels=t_panels,
    )
    assert len(res.commitments) == 1
    assert res.commitments[0].proposal.proposal_id == "p1"
    assert len(res.trades) == 0
    assert res.skip_counts["NO_EXECUTABLE_QUOTE_FILL"] == 1
