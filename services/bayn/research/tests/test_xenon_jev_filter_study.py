"""Pure-synthetic unit tests for Wave 3 Xenon -> Jev System One filter study.

Zero reads of NVMe vaults or real market data.
"""

from __future__ import annotations

import copy
import itertools
import json
from typing import Any, Literal

import pytest

from bayn_research.jev.jev_metalabel_calibration import JevProposalRecord
from bayn_research.jev.xenon_execution_parity import (
    V52_CANDIDATE_SYMBOLS,
    Bar1m,
    ExecConfig,
    QuoteBucket5s,
    SessionData,
    TradeBucket5s,
    XenonPlannedOrder,
    plan_xenon_protective_bracket,
    run_xenon_replay,
    usd_to_micros,
)
from bayn_research.jev.xenon_jev_filter_study import (
    CHOICE_COMPANION_NOULS,
    EXPECTED_METRICS_KEYS,
    V59_JEV_MODEL,
    V59_QUESTION_NAMES,
    V59CandidateDecision,
    V59ContractError,
    XenonCandidateEvent,
    XenonFeatureInputs,
    _evaluate_basket_policy_panel,
    _to_micros,
    apply_basket_hedge_policy,
    build_v59_xenon_jev_request,
    decode_v59_jev_response,
    evaluate_all_choice_order_invariance,
    evaluate_v59_xenon_candidate,
    generate_xenon_candidate_events,
    lint_v59_xenon_jev_request,
    reverse_v59_choice_options,
    run_full_study,
)

DUMMY_PNG_B64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=="
ALL_XENON_TAGS: tuple[str, ...] = (
    "F1_DIR_SEMI",
    "F1_DIR_ETF",
    "F1_MEGA_HEDGE",
    "F3_W1A_L",
    "F3_W1A_S",
    "F3_W1B_ETF",
    "P2_MID_SEMI",
    "P2_MID_ETF",
)


def _sample_feature_input(
    tag: str = "F1_DIR_SEMI",
    side: Literal["LONG", "SHORT"] = "LONG",
    symbol: str = "NVDA",
) -> XenonFeatureInputs:
    return XenonFeatureInputs(
        symbol=symbol,
        tag=tag,
        side=side,
        raw_signal_value=28.0 if "F1" in tag or "P2" in tag else 0.62,
        atr10_bps=240.0,
        vol_scale=1.0,
        dvol10_usd=2_000_000_000.0,
        tob_usd=45_000.0,
        spread_bps=1.1,
        wide_recovered=False,
        stop_bps=300 if "F3_W1A" in tag else 150,
    )


def _make_valid_score(
    probs: dict[str, float],
    confidence: float = 0.85,
) -> dict[str, Any]:
    score = sum(int(k) * v for k, v in probs.items())
    return {
        "type": "score",
        "score": round(score, 4),
        "confidence": confidence,
        "probabilities": probs,
    }


def _make_valid_response(
    *,
    catalyst: float = 0.82,
    excursion: float = 0.80,
    exhaustion_chase: float = 0.12,
    adverse_reversal: float = 0.10,
    broken_tape: float = 0.08,
    chart_identifiable: float = 0.90,
    vwap_identifiable: float = 0.88,
    regime_probs: dict[str, float] | None = None,
    vwap_probs: dict[str, float] | None = None,
    score_probs: dict[str, float] | None = None,
    conviction_probs: dict[str, float] | None = None,
    corridor_probs: dict[str, float] | None = None,
    tape_probs: dict[str, float] | None = None,
    score_conf: float = 0.85,
    model: str = V59_JEV_MODEL,
) -> dict[str, Any]:
    rp = regime_probs or {
        "orderly_directional": 0.72,
        "tight_compression": 0.16,
        "erratic_whipsaw": 0.08,
        "climactic_exhaustion": 0.04,
    }
    vp = vwap_probs or {
        "aligned_favorable": 0.70,
        "aligned_adverse": 0.06,
        "pinned_neutral": 0.18,
        "slicing_whipsaw": 0.06,
    }
    default_sp = score_probs or {"0": 0.02, "1": 0.05, "2": 0.18, "3": 0.50, "4": 0.25}
    return {
        "model": model,
        "answers": {
            V59_QUESTION_NAMES["chart_identifiable"]: {"type": "noul", "noul": chart_identifiable},
            V59_QUESTION_NAMES["tape_regime"]: {
                "type": "choice",
                "choice": max(rp, key=lambda k: rp[k]),
                "confidence": 0.88,
                "probabilities": rp,
            },
            V59_QUESTION_NAMES["vwap_identifiable"]: {"type": "noul", "noul": vwap_identifiable},
            V59_QUESTION_NAMES["vwap_posture"]: {
                "type": "choice",
                "choice": max(vp, key=lambda k: vp[k]),
                "confidence": 0.85,
                "probabilities": vp,
            },
            V59_QUESTION_NAMES["catalyst_confirmed"]: {"type": "noul", "noul": catalyst},
            V59_QUESTION_NAMES["favorable_excursion"]: {"type": "noul", "noul": excursion},
            V59_QUESTION_NAMES["exhaustion_chase"]: {"type": "noul", "noul": exhaustion_chase},
            V59_QUESTION_NAMES["adverse_reversal"]: {"type": "noul", "noul": adverse_reversal},
            V59_QUESTION_NAMES["broken_tape"]: {"type": "noul", "noul": broken_tape},
            V59_QUESTION_NAMES["directional_conviction"]: _make_valid_score(conviction_probs or default_sp, score_conf),
            V59_QUESTION_NAMES["corridor_clarity"]: _make_valid_score(corridor_probs or default_sp, score_conf),
            V59_QUESTION_NAMES["tape_quality"]: _make_valid_score(tape_probs or default_sp, score_conf),
        },
        "usage": {"input_tokens": 1150, "output_tokens": 84},
    }


def _make_order(symbol: str, tag: str, side: Literal["LONG", "SHORT"], notional: float = 20_000.0) -> XenonPlannedOrder:
    stop_bps = 300 if "F3_W1A" in tag else 150
    br = plan_xenon_protective_bracket(
        side=side,
        ref_price_micros=usd_to_micros(100.0),
        stop_bps=stop_bps,
        stop_limit_slippage_bps=20,
        entry_limit_slippage_bps=10,
    )
    assert br is not None
    return XenonPlannedOrder(
        action="ENTER",
        symbol=symbol,
        tag=tag,
        side=side,
        notional_usd=notional,
        stop_price=98.5 if side == "LONG" else 101.5,
        max_hold_minutes=119,
        ref_price=100.0,
        stop_bps=stop_bps,
        bracket=br,
    )


def _make_dec(
    symbol: str,
    tag: str,
    side: Literal["LONG", "SHORT"],
    admitted: bool,
    composite: int = 750_000,
) -> V59CandidateDecision:
    return V59CandidateDecision(
        symbol=symbol,
        tag=tag,
        side=side,
        admitted=admitted,
        rejection_reason=None if admitted else "POLICY_VETO",
        tier="HIGH_CONVICTION" if admitted else None,
        catalyst_band="YES" if admitted else "NO",
        excursion_band="YES" if admitted else "NO",
        red_flag_band="NO",
        max_red_flag_micros=100_000,
        max_score_lower_tail_micros=70_000,
        composite_quality_micros=composite,
    )


def test_zero_jaggedness_violations_across_all_tags_and_sides() -> None:
    for tag in ALL_XENON_TAGS:
        for side in ("LONG", "SHORT"):
            built = build_v59_xenon_jev_request(
                _sample_feature_input(tag=tag, side=side),  # type: ignore[arg-type]
                png_base64=DUMMY_PNG_B64,
            )
            issues = lint_v59_xenon_jev_request(built.request)
            assert issues == [], f"{tag}:{side} had lint issues: {issues}"
            assert built.request["model"] == V59_JEV_MODEL
            assert built.question_count == 12
            primitives = sorted({q["type"] for q in built.request["questions"].values()})
            assert primitives == ["choice", "noul", "score"]
            # Verify every Choice has its companion Noul in the same request
            for cname, companion in CHOICE_COMPANION_NOULS.items():
                assert cname in built.request["questions"]
                assert companion in built.request["questions"]
                assert built.request["questions"][companion]["type"] == "noul"
            # Verify every Score has 5 standalone levels with examples
            for qdef in built.request["questions"].values():
                if qdef["type"] == "score":
                    assert len(qdef["criteria"]) == 5
                    for lvl in qdef["criteria"]:
                        assert lvl["what"].strip()
                        assert len(lvl["examples"]) >= 1


def test_jaggedness_linter_catches_all_forbidden_patterns() -> None:
    base = build_v59_xenon_jev_request(_sample_feature_input(), png_base64=DUMMY_PNG_B64).request

    # 1. Box forbidden
    bad_box = copy.deepcopy(base)
    bad_box["questions"]["bad_box"] = {
        "type": "box",
        "instructions": {"question": "Locate pivot?", "inspect": ["`chart`"]},
    }
    assert any(i.code == "box_forbidden" for i in lint_v59_xenon_jev_request(bad_box))

    # 2. Numeric value in state
    bad_num_state = copy.deepcopy(base)
    bad_num_state["state"]["candidate"]["atrValue"] = 240.5
    assert any(i.code == "numeric_state" for i in lint_v59_xenon_jev_request(bad_num_state))

    # 3. Forbidden macro / prose state keys
    for fk in ("macro", "spy_5m", "breadth", "instructions"):
        bad_fk = copy.deepcopy(base)
        bad_fk["state"][fk] = "noisy"
        assert any(i.code == "forbidden_state_key" for i in lint_v59_xenon_jev_request(bad_fk))

    # 4. Compound question ("and")
    bad_cmp = copy.deepcopy(base)
    bad_cmp["questions"][V59_QUESTION_NAMES["broken_tape"]]["instructions"]["question"] = (
        "Does chart show gaps and thin prints?"
    )
    assert any(i.code == "compound" for i in lint_v59_xenon_jev_request(bad_cmp))

    # 5. Arithmetic / numeral in question
    bad_arith = copy.deepcopy(base)
    bad_arith["questions"][V59_QUESTION_NAMES["broken_tape"]]["instructions"]["question"] = (
        "Does the chart show 3 missing bars?"
    )
    assert any(i.code == "arithmetic" for i in lint_v59_xenon_jev_request(bad_arith))

    # 6. Time word ("before")
    bad_time = copy.deepcopy(base)
    bad_time["questions"][V59_QUESTION_NAMES["favorable_excursion"]]["instructions"]["question"] = (
        "Will price touch the emerald line before the crimson line?"
    )
    assert any(i.code == "time" for i in lint_v59_xenon_jev_request(bad_time))

    # 7. Bare negation Noul criteria
    bad_pol = copy.deepcopy(base)
    bad_pol["questions"][V59_QUESTION_NAMES["broken_tape"]]["criteria"]["false"] = "Not broken"
    assert any(i.code == "polarity" for i in lint_v59_xenon_jev_request(bad_pol))

    # 8. Choice missing companion Noul
    bad_comp = copy.deepcopy(base)
    del bad_comp["questions"][V59_QUESTION_NAMES["vwap_identifiable"]]
    assert any(i.code == "missing_companion_noul" for i in lint_v59_xenon_jev_request(bad_comp))

    # 9. 4-level Score rejected
    bad_score = copy.deepcopy(base)
    bad_score["questions"][V59_QUESTION_NAMES["tape_quality"]]["criteria"] = bad_score["questions"][
        V59_QUESTION_NAMES["tape_quality"]
    ]["criteria"][:4]
    assert any(i.code == "score_levels" for i in lint_v59_xenon_jev_request(bad_score))


def test_option_order_neutrality_contract() -> None:
    fwd = build_v59_xenon_jev_request(_sample_feature_input(), png_base64=DUMMY_PNG_B64)
    rev = reverse_v59_choice_options(fwd.request)
    assert lint_v59_xenon_jev_request(rev.request) == []
    # Canonical hash ignores dict key order; wireOrderHash preserves exact option insertion order.
    assert fwd.canonical_hash == rev.canonical_hash
    assert fwd.wire_order_hash != rev.wire_order_hash
    for cname in CHOICE_COMPANION_NOULS:
        fwd_keys = list(fwd.request["questions"][cname]["criteria"].keys())
        rev_keys = list(rev.request["questions"][cname]["criteria"].keys())
        assert rev_keys == list(reversed(fwd_keys))

    fwd_resp = _make_valid_response()
    rev_resp_ok = _make_valid_response(
        regime_probs={
            "orderly_directional": 0.68,
            "tight_compression": 0.19,
            "erratic_whipsaw": 0.09,
            "climactic_exhaustion": 0.04,
        }
    )
    rep_ok = evaluate_all_choice_order_invariance(fwd.request, fwd_resp, rev_resp_ok, max_allowed_drift=0.10)
    assert rep_ok["allPassed"] is True
    assert rep_ok["maxAbsDrift"] <= 0.10

    rev_resp_drift = _make_valid_response(
        regime_probs={
            "orderly_directional": 0.50,
            "tight_compression": 0.35,
            "erratic_whipsaw": 0.10,
            "climactic_exhaustion": 0.05,
        }
    )
    rep_fail = evaluate_all_choice_order_invariance(fwd.request, fwd_resp, rev_resp_drift, max_allowed_drift=0.10)
    assert rep_fail["allPassed"] is False
    assert rep_fail["maxAbsDrift"] > 0.10


def test_exhaustive_27_cell_truth_table_and_guards() -> None:
    built = build_v59_xenon_jev_request(_sample_feature_input(), png_base64=DUMMY_PNG_B64)
    band_vals = {"NO": 0.20, "UNCERTAIN": 0.55, "YES": 0.80}

    for cat_b, exc_b, rf_b in itertools.product(("NO", "UNCERTAIN", "YES"), repeat=3):
        resp = _make_valid_response(
            catalyst=band_vals[cat_b],
            excursion=band_vals[exc_b],
            exhaustion_chase=band_vals[rf_b],
            adverse_reversal=0.10,
            broken_tape=0.10,
            # High scores so passing cells clear composite floors
            score_probs={"0": 0.01, "1": 0.02, "2": 0.07, "3": 0.40, "4": 0.50},
        )
        dec = evaluate_v59_xenon_candidate(built.request, resp, symbol="NVDA", tag="F1_DIR_SEMI", side="LONG")
        if rf_b == "YES":
            assert not dec.admitted and dec.rejection_reason == "RED_FLAG_VETO"
        elif cat_b == "NO" or exc_b == "NO":
            assert not dec.admitted and dec.rejection_reason == "THESIS_UNSUPPORTED"
        elif cat_b == "UNCERTAIN" and exc_b == "UNCERTAIN":
            assert not dec.admitted and dec.rejection_reason == "BOTH_CORE_UNCERTAIN"
        elif cat_b == "YES" and exc_b == "YES" and rf_b == "NO":
            assert dec.admitted and dec.tier == "HIGH_CONVICTION"
        elif cat_b == "YES" and exc_b == "YES" and rf_b == "UNCERTAIN":
            assert dec.admitted and dec.tier == "CAUTIOUS_STANDARD"
        elif (cat_b == "YES" and exc_b == "UNCERTAIN" and rf_b == "NO") or (
            cat_b == "UNCERTAIN" and exc_b == "YES" and rf_b == "NO"
        ):
            assert dec.admitted and dec.tier == "STANDARD_CONVICTION"
        else:
            assert not dec.admitted and dec.rejection_reason == "MIDDLE_BAND_UNCERTAIN"

    # Red-flag max aggregation: 1 severe flag at 0.75 + 2 at 0.00 (avg=0.25) MUST veto!
    rf_resp = _make_valid_response(exhaustion_chase=0.75, adverse_reversal=0.0, broken_tape=0.0)
    rf_dec = evaluate_v59_xenon_candidate(built.request, rf_resp, symbol="NVDA", tag="F1_DIR_SEMI", side="LONG")
    assert not rf_dec.admitted and rf_dec.rejection_reason == "RED_FLAG_VETO"

    # Bimodal lower-tail Score guard: P(0)+P(1) = 0.20 + 0.15 = 0.35 even when mean score >= 2.5!
    bm_resp = _make_valid_response(
        conviction_probs={"0": 0.20, "1": 0.15, "2": 0.0, "3": 0.05, "4": 0.60},
    )
    bm_dec = evaluate_v59_xenon_candidate(built.request, bm_resp, symbol="NVDA", tag="F1_DIR_SEMI", side="LONG")
    assert not bm_dec.admitted and bm_dec.rejection_reason == "BIMODAL_SCORE_RISK"

    # Companion-gated unreadable chart vs exhaustion regime
    unr_resp = _make_valid_response(chart_identifiable=0.25)
    unr_dec = evaluate_v59_xenon_candidate(built.request, unr_resp, symbol="NVDA", tag="F1_DIR_SEMI", side="LONG")
    assert not unr_dec.admitted and unr_dec.rejection_reason == "UNREADABLE_CHART"

    exh_resp = _make_valid_response(
        chart_identifiable=0.80,
        regime_probs={
            "orderly_directional": 0.15,
            "tight_compression": 0.10,
            "erratic_whipsaw": 0.10,
            "climactic_exhaustion": 0.65,
        },
    )
    exh_dec = evaluate_v59_xenon_candidate(built.request, exh_resp, symbol="NVDA", tag="F1_DIR_SEMI", side="LONG")
    assert not exh_dec.admitted and exh_dec.rejection_reason == "REGIME_EXHAUSTION"

    # Exact middle-band boundary (no brittle 0.5 cutoff): 0.30 is NO, 0.70 is YES.
    b30 = _make_valid_response(catalyst=0.30)
    assert (
        evaluate_v59_xenon_candidate(built.request, b30, symbol="NVDA", tag="F1_DIR_SEMI", side="LONG").rejection_reason
        == "THESIS_UNSUPPORTED"
    )


def test_fail_closed_error_semantics() -> None:
    built = build_v59_xenon_jev_request(_sample_feature_input(), png_base64=DUMMY_PNG_B64)

    bad_payloads: list[Any] = [
        None,
        {"error": "timeout"},
        _make_valid_response(model="jev-1.14.0"),
    ]
    missing_q = _make_valid_response()
    del missing_q["answers"][V59_QUESTION_NAMES["broken_tape"]]
    bad_payloads.append(missing_q)

    bad_mass = _make_valid_response(
        regime_probs={
            "orderly_directional": 0.90,
            "tight_compression": 0.90,
            "erratic_whipsaw": 0.0,
            "climactic_exhaustion": 0.0,
        }
    )
    bad_payloads.append(bad_mass)

    bad_argmax = _make_valid_response()
    bad_argmax["answers"][V59_QUESTION_NAMES["tape_regime"]]["choice"] = "erratic_whipsaw"
    bad_payloads.append(bad_argmax)

    bad_score = _make_valid_response()
    bad_score["answers"][V59_QUESTION_NAMES["tape_quality"]]["score"] = 0.0
    bad_payloads.append(bad_score)

    over_four_score = _make_valid_response(
        tape_probs={"0": 0.0, "1": 0.0, "2": 0.0, "3": 0.0, "4": 1.0},
    )
    over_four_score["answers"][V59_QUESTION_NAMES["tape_quality"]]["score"] = 4.005
    bad_payloads.append(over_four_score)

    below_zero_score = _make_valid_response(
        tape_probs={"0": 1.0, "1": 0.0, "2": 0.0, "3": 0.0, "4": 0.0},
    )
    below_zero_score["answers"][V59_QUESTION_NAMES["tape_quality"]]["score"] = -0.005
    bad_payloads.append(below_zero_score)

    for bad in bad_payloads:
        dec = evaluate_v59_xenon_candidate(built.request, bad, symbol="NVDA", tag="F1_DIR_SEMI", side="LONG")
        assert dec.admitted is False
        assert dec.rejection_reason == "FAIL_CLOSED_API_ERROR"
        with pytest.raises(V59ContractError):
            decode_v59_jev_response(built.request, bad)


def test_hedge_preservation_invariants_f1_f3_and_single_sided() -> None:
    # F1 basket: 1 hedge (SHORT) + 3 directional (LONG)
    f1_orders = [
        _make_order("AAPL", "F1_MEGA_HEDGE", "SHORT", 30_000.0),
        _make_order("NVDA", "F1_DIR_SEMI", "LONG", 30_000.0),
        _make_order("INTC", "F1_DIR_SEMI", "LONG", 30_000.0),
        _make_order("QQQ", "F1_DIR_ETF", "LONG", 30_000.0),
    ]

    # Case 1: All directional legs vetoed -> orphan hedge MUST be dropped
    decs_orphan = {
        "AAPL": _make_dec("AAPL", "F1_MEGA_HEDGE", "SHORT", True),
        "NVDA": _make_dec("NVDA", "F1_DIR_SEMI", "LONG", False),
        "INTC": _make_dec("INTC", "F1_DIR_SEMI", "LONG", False),
        "QQQ": _make_dec("QQQ", "F1_DIR_ETF", "LONG", False),
    }
    res_strict = apply_basket_hedge_policy(f1_orders, decs_orphan, mode="STRICT_HEDGE_PRESERVING")
    assert res_strict.admitted_orders == []
    assert res_strict.orphan_hedge_dropped is True
    assert res_strict.dropped_reasons["AAPL"] == "VETO_ORPHAN_HEDGE"

    # Case 2: Hedge vetoed while directional legs pass
    decs_no_hedge = {
        "AAPL": _make_dec("AAPL", "F1_MEGA_HEDGE", "SHORT", False),
        "NVDA": _make_dec("NVDA", "F1_DIR_SEMI", "LONG", True),
        "INTC": _make_dec("INTC", "F1_DIR_SEMI", "LONG", True),
        "QQQ": _make_dec("QQQ", "F1_DIR_ETF", "LONG", True),
    }
    res_no_hedge_strict = apply_basket_hedge_policy(f1_orders, decs_no_hedge, mode="STRICT_HEDGE_PRESERVING")
    assert res_no_hedge_strict.admitted_orders == []
    assert res_no_hedge_strict.unhedged_emitted is False

    res_no_hedge_cap = apply_basket_hedge_policy(
        f1_orders, decs_no_hedge, mode="NET_CAPPED_HEDGE_PRESERVING", equity_usd=90_000.0
    )
    assert sum(o.notional_usd for o in res_no_hedge_cap.admitted_orders) <= 45_000.0 + 0.05

    # Case 3: Hedge + 1 of 3 directional legs pass -> hedge scales proportionally (1/3 of 30k = 10k)
    decs_partial = {
        "AAPL": _make_dec("AAPL", "F1_MEGA_HEDGE", "SHORT", True),
        "NVDA": _make_dec("NVDA", "F1_DIR_SEMI", "LONG", True),
        "INTC": _make_dec("INTC", "F1_DIR_SEMI", "LONG", False),
        "QQQ": _make_dec("QQQ", "F1_DIR_ETF", "LONG", False),
    }
    res_partial = apply_basket_hedge_policy(f1_orders, decs_partial, mode="STRICT_HEDGE_PRESERVING")
    by_sym = {o.symbol: o for o in res_partial.admitted_orders}
    assert set(by_sym) == {"AAPL", "NVDA"}
    assert abs(by_sym["AAPL"].notional_usd - 10_000.0) < 0.02

    # F3_W1A: exhaust ALL 2^4 = 16 admission subsets -> ZERO unhedged baskets!
    f3_orders = [
        _make_order("NVDA", "F3_W1A_L", "LONG", 21_000.0),
        _make_order("AMD", "F3_W1A_L", "LONG", 21_000.0),
        _make_order("META", "F3_W1A_S", "SHORT", 21_000.0),
        _make_order("TSLA", "F3_W1A_S", "SHORT", 21_000.0),
    ]
    for bits in itertools.product((False, True), repeat=4):
        decs_f3 = {
            o.symbol: _make_dec(o.symbol, o.tag, o.side, b, composite=800_000 if i == 0 else 700_000)  # type: ignore[arg-type]
            for i, (o, b) in enumerate(zip(f3_orders, bits, strict=True))
        }
        r = apply_basket_hedge_policy(f3_orders, decs_f3, mode="STRICT_HEDGE_PRESERVING")
        n_l = sum(1 for o in r.admitted_orders if o.side == "LONG")
        n_s = sum(1 for o in r.admitted_orders if o.side == "SHORT")
        assert n_l == n_s
        assert r.unhedged_emitted is False

    # Verify highest-quality long kept when 2L + 1S pass
    decs_2l1s = {
        "NVDA": _make_dec("NVDA", "F3_W1A_L", "LONG", True, composite=860_000),
        "AMD": _make_dec("AMD", "F3_W1A_L", "LONG", True, composite=710_000),
        "META": _make_dec("META", "F3_W1A_S", "SHORT", True, composite=780_000),
        "TSLA": _make_dec("TSLA", "F3_W1A_S", "SHORT", False, composite=200_000),
    }
    r21 = apply_basket_hedge_policy(f3_orders, decs_2l1s, mode="STRICT_HEDGE_PRESERVING")
    assert {o.symbol for o in r21.admitted_orders} == {"NVDA", "META"}


def test_end_to_end_synthetic_study_determinism_and_schema() -> None:
    sessions: list[SessionData] = []
    for d_idx in range(26):
        date_str = f"2026-10-{d_idx + 1:02d}" if d_idx < 20 else f"2026-11-{(d_idx - 19):02d}"
        bars: dict[str, dict[int, Bar1m]] = {}
        q5: dict[str, dict[int, QuoteBucket5s]] = {}
        t5: dict[str, dict[int, TradeBucket5s]] = {}
        for s_idx, sym in enumerate(V52_CANDIDATE_SYMBOLS):
            base = 100.0 + s_idx * 3.0 + d_idx * 0.4
            sb: dict[int, Bar1m] = {}
            for m in range(390):
                px = base * (1.0 + 0.0005 * m) if d_idx % 2 == 0 else base * (1.0 + 0.0002 * (m - 150))
                sb[m] = Bar1m(px * 0.999, px * 1.002, px * 0.998, px, 25_000.0)
            bars[sym] = sb
            if d_idx >= 22:
                q5[sym] = {
                    120: QuoteBucket5s(
                        120, usd_to_micros(base - 0.02), usd_to_micros(base + 0.02), 500, 500, 500.0, 500.0, 2.0, 100
                    )
                }
                t5[sym] = {
                    120: TradeBucket5s(
                        120,
                        5,
                        usd_to_micros(base),
                        usd_to_micros(base + 0.05),
                        usd_to_micros(base - 0.05),
                        usd_to_micros(base),
                        500,
                        usd_to_micros(base),
                        300,
                        200,
                    )
                }
        sessions.append(
            SessionData(
                date=date_str,
                open_epoch_s=1_760_000_000 + d_idx * 86_400,
                total_minutes=390,
                bars=bars,
                quotes_5s=q5,
                trades_5s=t5,
                quotes_1s={},
                trades_1s={},
                has_5s_feed=(d_idx >= 22),
            )
        )

    fake_prop = JevProposalRecord(
        proposal_id="p_synth_1",
        session_date="2026-11-02",
        decision_minute=179.0,
        entry_minute=180,
        symbol="NVDA",
        cluster="SEMICONDUCTORS",
        direction=1,
        setup="SUPPORT_RECOVERY",
        model_version="jev-1.14.0",
        entry_proxy_usd=140.0,
        stop_price_usd=138.0,
        target_price_usd=143.0,
        stop_bps=143.0,
        target_bps=214.0,
        raw_rr=1.5,
        spread_bps=1.5,
        setup_noul=0.85,
        stop_noul=0.80,
        target_obstructed_noul=0.20,
        p_min2=0.80,
        prior_bar_volume=10_000.0,
        dir_gap_bps=10.0,
        qqq_align_bps=15.0,
        pm_align_bps=5.0,
        pm_range_bps=50.0,
        pm_volume=25_000.0,
        pm_break=1,
        passes_v53_structural=True,
        joint_confirm_sum=1.65,
        stop_above_half=True,
    )
    audit = {"totalRows": 1, "jev116ReceiptCount": 0, "equityReceivedByModel": {"jev-1.14.0": 1}}
    digests = {"jev-compound-v1": {"MANIFEST.json": "a" * 64}, "jev-hft-pack-v1": {"MANIFEST.json": "b" * 64}}

    m1, p1 = run_full_study(
        iex_sessions=sessions,
        receipt_audit=audit,
        props_by_date={"2026-11-02": [fake_prop]},
        receipt_extras={"p_synth_1": (0.20, "clean_trend_continuation")},
        cal_diagnostics={"totalProposals": 1},
        cal_models_by_date={},
        manifest_digests=digests,
        commit_sha="c" * 40,
        pr_number=None,
        pr_merged=False,
    )
    m2, p2 = run_full_study(
        iex_sessions=sessions,
        receipt_audit=audit,
        props_by_date={"2026-11-02": [fake_prop]},
        receipt_extras={"p_synth_1": (0.20, "clean_trend_continuation")},
        cal_diagnostics={"totalProposals": 1},
        cal_models_by_date={},
        manifest_digests=digests,
        commit_sha="c" * 40,
        pr_number=None,
        pr_merged=False,
    )
    assert p1 == p2
    assert json.dumps(m1, sort_keys=True) == json.dumps(m2, sort_keys=True)
    assert set(EXPECTED_METRICS_KEYS).issubset(m1.keys())
    assert m1["jaggednessViolations"] == 0
    assert m1["questionCount"] == 12
    assert m1["primitivesUsed"] == ["choice", "noul", "score"]


def test_basket_policy_panel_reports_execution_unhedged_and_orphan_hedges() -> None:
    # F3_W1A: STRICT_HEDGE_PRESERVING admits 1L+1S (admittedUnhedgedRate=0),
    # but the short fails execution (bundle_filled=False) -> executed MUST show unhedged=1 (100%).
    f3_events = [
        XenonCandidateEvent(
            date="2026-11-16",
            decision_minute=1,
            basket_id="2026-11-16:m1",
            order=_make_order("NVDA", "F3_W1A_L", "LONG", 21_000.0),
            is_hft_date=True,
            theo_filled=True,
            theo_ret_bps=50.0,
            theo_pnl_usd=105.0,
            bundle_filled=True,
            bundle_ret_bps=50.0,
            bundle_pnl_usd=105.0,
            proxy_admitted=True,
        ),
        XenonCandidateEvent(
            date="2026-11-16",
            decision_minute=1,
            basket_id="2026-11-16:m1",
            order=_make_order("META", "F3_W1A_S", "SHORT", 21_000.0),
            is_hft_date=True,
            theo_filled=True,
            theo_ret_bps=-20.0,
            theo_pnl_usd=-42.0,
            bundle_filled=False,
            bundle_ret_bps=0.0,
            bundle_pnl_usd=0.0,
            proxy_admitted=True,
        ),
    ]
    r_f3 = _evaluate_basket_policy_panel(
        f3_events,
        ["2026-11-16"],
        lambda _ev: True,
        mode="STRICT_HEDGE_PRESERVING",
        use_bundle_pnl=True,
    )
    assert r_f3["admittedUnhedgedBaskets"] == 0
    assert r_f3["admittedUnhedgedRate"] == 0.0
    assert r_f3["filledUnhedgedBaskets"] == 1
    assert r_f3["filledUnhedgedRate"] == 1.0
    assert r_f3["unhedgedBaskets"] == 1
    assert r_f3["unhedgedRate"] == 1.0

    # F1: STRICT_HEDGE_PRESERVING admits hedge + directional leg (admittedOrphanHedges=0),
    # but the directional leg fails execution -> executed MUST flag filledOrphanHedges=1.
    f1_events = [
        XenonCandidateEvent(
            date="2026-11-17",
            decision_minute=1,
            basket_id="2026-11-17:m1",
            order=_make_order("AAPL", "F1_MEGA_HEDGE", "SHORT", 30_000.0),
            is_hft_date=True,
            theo_filled=True,
            theo_ret_bps=-10.0,
            theo_pnl_usd=-30.0,
            bundle_filled=True,
            bundle_ret_bps=-10.0,
            bundle_pnl_usd=-30.0,
            proxy_admitted=True,
        ),
        XenonCandidateEvent(
            date="2026-11-17",
            decision_minute=1,
            basket_id="2026-11-17:m1",
            order=_make_order("NVDA", "F1_DIR_SEMI", "LONG", 30_000.0),
            is_hft_date=True,
            theo_filled=True,
            theo_ret_bps=40.0,
            theo_pnl_usd=120.0,
            bundle_filled=False,
            bundle_ret_bps=0.0,
            bundle_pnl_usd=0.0,
            proxy_admitted=True,
        ),
    ]
    r_f1 = _evaluate_basket_policy_panel(
        f1_events,
        ["2026-11-17"],
        lambda _ev: True,
        mode="STRICT_HEDGE_PRESERVING",
        use_bundle_pnl=True,
    )
    assert r_f1["admittedOrphanHedges"] == 0
    assert r_f1["filledOrphanHedges"] == 1
    assert r_f1["orphanHedgesEmitted"] == 1


def test_generate_xenon_candidate_events_settles_f3_w1b_drop_after_m29() -> None:
    # Build 21 flat warmup sessions (so mac ~= 0 and F1 never fires -> F3_W1A fires on day 21)
    # The m=29 decision sells at the next open, before a sharp m=31 drop.
    sessions: list[SessionData] = []
    for d_idx in range(22):
        date_str = f"2026-10-{d_idx + 1:02d}" if d_idx < 21 else "2026-11-02"
        bars: dict[str, dict[int, Bar1m]] = {}
        for s_idx, sym in enumerate(V52_CANDIDATE_SYMBOLS):
            base = 100.0 + s_idx * 2.0
            sb: dict[int, Bar1m] = {}
            for m in range(390):
                if d_idx < 21:
                    px = base
                else:
                    # Spread bar-0 returns cleanly across symbols so F3_W1A selects 2L+2S
                    # and market efficiency ratio > 0 so d_am = -1 (drops one F3_W1A_L long).
                    step = (s_idx - 8) * 0.0005
                    if m == 0:
                        px = base * (1.0 + step)
                    elif m <= 30:
                        px = base * (1.0 + step + 0.0002 * m)
                    else:
                        # A retained leg remains exposed to the selloff.
                        px = base * (1.0 + step + 0.0002 * 29 - 0.04)
                sb[m] = Bar1m(px, px * 1.001, px * 0.999, px, 20_000.0)
            bars[sym] = sb
        sessions.append(
            SessionData(
                date=date_str,
                open_epoch_s=1_760_000_000 + d_idx * 86_400,
                total_minutes=390,
                bars=bars,
                quotes_5s={},
                trades_5s={},
                quotes_1s={},
                trades_1s={},
            )
        )

    events, _ = generate_xenon_candidate_events(
        sessions,
        start_date="2026-11-02",
        end_date="2026-11-02",
        hft_dates=frozenset(),
    )
    m1_longs = [e for e in events if e.decision_minute == 1 and e.order.tag == "F3_W1A_L"]
    assert len(m1_longs) == 2
    assert min(e.theo_exit_minute for e in m1_longs) == 30
    assert min(e.bundle_exit_minute for e in m1_longs) == 30
    # Only the retained leg suffers the adverse move.
    rets = sorted(e.theo_ret_bps for e in m1_longs)
    assert rets[0] < -200.0, f"Expected retained leg to hit stop after m=29, got {rets}"
    assert abs(rets[1]) < 120.0, f"Expected F3_W1B_DROP leg to settle at m=30 open, got {rets}"
    # Bundle side must also settle the dropped leg at m=30 open.
    b_rets = sorted(e.bundle_ret_bps for e in m1_longs if e.bundle_filled)
    assert len(b_rets) == 2
    assert b_rets[0] < -200.0 and abs(b_rets[1]) < 120.0


def test_to_micros_matches_typescript_half_up_rounding() -> None:
    assert _to_micros(0.3000005) == 300_001
    assert _to_micros(0.7000005) == 700_001
    assert _to_micros(0.0) == 0
    assert _to_micros(1.0) == 1_000_000

    built = build_v59_xenon_jev_request(_sample_feature_input(), png_base64=DUMMY_PNG_B64)
    resp = _make_valid_response(
        catalyst=0.3000005,
        excursion=1.0,
        exhaustion_chase=0.10,
        adverse_reversal=0.10,
        broken_tape=0.10,
        score_probs={"0": 0.0, "1": 0.0, "2": 0.0, "3": 0.10, "4": 0.90},
    )
    dec = evaluate_v59_xenon_candidate(built.request, resp, symbol="NVDA", tag="F1_DIR_SEMI", side="LONG")
    assert dec.catalyst_band == "UNCERTAIN"
    assert dec.admitted is True
    assert dec.tier == "STANDARD_CONVICTION"


def test_generate_xenon_candidate_events_prunes_stopped_f3_legs_before_m29_planning() -> None:
    # Build 21 flat warmup sessions plus 1 active session where F3_W1A selects 2L+2S.
    # Crash the FIRST (highest-ranked) F3_W1A_L symbol at m=5 so it stops out strictly before m=29.
    # With pre-planning pruning, planner.on_bar(29) sees only 1 surviving opposite leg (<2),
    # so the surviving F3_W1A_L leg must NOT be dropped at m=29 and instead hits the post-m=29 stop.
    def _build_sessions(crash_sym: str | None) -> list[SessionData]:
        sessions: list[SessionData] = []
        for d_idx in range(22):
            date_str = f"2026-10-{d_idx + 1:02d}" if d_idx < 21 else "2026-11-02"
            bars: dict[str, dict[int, Bar1m]] = {}
            for s_idx, sym in enumerate(V52_CANDIDATE_SYMBOLS):
                base = 100.0 + s_idx * 2.0
                sb: dict[int, Bar1m] = {}
                for m in range(390):
                    if d_idx < 21:
                        px = base
                    else:
                        step = (s_idx - 8) * 0.0005
                        if m == 0:
                            px = base * (1.0 + step)
                        elif crash_sym == sym and m == 5:
                            # Trade through the -3.0%/-3.2% stop-limit band so the protective limit fills at m=5.
                            px = base * (1.0 + step - 0.031)
                        elif crash_sym == sym and m >= 6:
                            px = base * (1.0 + step - 0.05)
                        elif m <= 29:
                            px = base * (1.0 + step + 0.0002 * m)
                        else:
                            px = base * (1.0 + step + 0.0002 * 29 - 0.04)
                    sb[m] = Bar1m(px, px * 1.001, px * 0.999, px, 20_000.0)
                bars[sym] = sb
            sessions.append(
                SessionData(
                    date=date_str,
                    open_epoch_s=1_760_000_000 + d_idx * 86_400,
                    total_minutes=390,
                    bars=bars,
                    quotes_5s={},
                    trades_5s={},
                    quotes_1s={},
                    trades_1s={},
                )
            )
        return sessions

    baseline_events, _ = generate_xenon_candidate_events(
        _build_sessions(None),
        start_date="2026-11-02",
        end_date="2026-11-02",
        hft_dates=frozenset(),
    )
    baseline_longs = [e for e in baseline_events if e.decision_minute == 1 and e.order.tag == "F3_W1A_L"]
    assert len(baseline_longs) == 2
    # Highest-ranked long is the one that was NOT dropped at m=29 in baseline (worse return, hit post-m=29 stop).
    retained_sym = min(baseline_longs, key=lambda e: e.theo_ret_bps).order.symbol
    survivor_sym = max(baseline_longs, key=lambda e: e.theo_ret_bps).order.symbol

    pruned_events, _ = generate_xenon_candidate_events(
        _build_sessions(retained_sym),
        start_date="2026-11-02",
        end_date="2026-11-02",
        hft_dates=frozenset(),
    )
    pruned_longs = {e.order.symbol: e for e in pruned_events if e.decision_minute == 1 and e.order.tag == "F3_W1A_L"}
    assert pruned_longs[retained_sym].theo_exit_minute < 29
    assert pruned_longs[retained_sym].bundle_exit_minute < 29
    # Surviving leg must NOT be dropped at m=29 (no second open opposite leg); it takes the post-m=29 stop.
    assert pruned_longs[survivor_sym].theo_ret_bps < -200.0
    assert pruned_longs[survivor_sym].bundle_ret_bps < -200.0


def test_basket_policy_panel_recomputes_w1b_drop_after_filtering() -> None:
    sessions: list[SessionData] = []
    for d_idx in range(22):
        date_str = f"2026-10-{d_idx + 1:02d}" if d_idx < 21 else "2026-11-02"
        bars: dict[str, dict[int, Bar1m]] = {}
        for s_idx, sym in enumerate(V52_CANDIDATE_SYMBOLS):
            base = 100.0 + s_idx * 2.0
            sb: dict[int, Bar1m] = {}
            for m in range(390):
                if d_idx < 21:
                    px = base
                else:
                    step = (s_idx - 8) * 0.0005
                    if m == 0:
                        px = base * (1.0 + step)
                    elif m <= 30:
                        px = base * (1.0 + step + 0.0002 * m)
                    else:
                        px = base * (1.0 + step + 0.0002 * 29 - 0.04)
                sb[m] = Bar1m(px, px * 1.001, px * 0.999, px, 20_000.0)
            bars[sym] = sb
        sessions.append(
            SessionData(
                date=date_str,
                open_epoch_s=1_760_000_000 + d_idx * 86_400,
                total_minutes=390,
                bars=bars,
                quotes_5s={},
                trades_5s={},
                quotes_1s={},
                trades_1s={},
            )
        )

    events, dates = generate_xenon_candidate_events(
        sessions,
        start_date="2026-11-02",
        end_date="2026-11-02",
        hft_dates=frozenset(),
    )
    m1_longs = [e for e in events if e.decision_minute == 1 and e.order.tag == "F3_W1A_L"]
    assert len(m1_longs) == 2
    dropped_long = max(m1_longs, key=lambda e: e.theo_ret_bps)
    assert dropped_long.theo_full_hold_pnl_usd is not None
    assert dropped_long.theo_m29_pnl_usd is not None
    assert dropped_long.bundle_full_hold_pnl_usd is not None
    assert dropped_long.bundle_m29_pnl_usd is not None
    assert dropped_long.theo_full_hold_pnl_usd < dropped_long.theo_m29_pnl_usd - 100.0

    # Retain only the dropped long (1L) + shorts (so <2 opposite legs remain open at m=29).
    kept_syms = {dropped_long.order.symbol} | {
        e.order.symbol for e in events if e.decision_minute == 1 and e.order.tag == "F3_W1A_S"
    }
    res_theo = _evaluate_basket_policy_panel(
        [e for e in events if e.decision_minute == 1],
        dates,
        lambda ev: ev.order.symbol in kept_syms,
        mode="STRICT_HEDGE_PRESERVING",
        use_bundle_pnl=False,
    )
    res_bundle = _evaluate_basket_policy_panel(
        [e for e in events if e.decision_minute == 1],
        dates,
        lambda ev: ev.order.symbol in kept_syms,
        mode="STRICT_HEDGE_PRESERVING",
        use_bundle_pnl=True,
    )

    # STRICT_HEDGE_PRESERVING pairs 1L + 1S -> dropped_long receives full-hold stop-loss PnL, not m=29 PnL.
    shorts = sorted(
        (e for e in events if e.decision_minute == 1 and e.order.tag == "F3_W1A_S"),
        key=lambda e: e.order.symbol,
    )
    # With equal composite quality, apply_basket_hedge_policy keeps the first admitted short in order.
    expected_theo = dropped_long.theo_full_hold_pnl_usd + shorts[0].theo_full_hold_pnl_usd  # type: ignore[operator]
    expected_bundle = dropped_long.bundle_full_hold_pnl_usd + shorts[0].bundle_full_hold_pnl_usd  # type: ignore[operator]
    wrong_theo = dropped_long.theo_m29_pnl_usd + shorts[0].theo_full_hold_pnl_usd  # type: ignore[operator]
    assert abs(res_theo["totalUsd"] - expected_theo) < 0.05
    assert abs(res_theo["totalUsd"] - wrong_theo) > 100.0
    assert abs(res_bundle["totalUsd"] - expected_bundle) < 0.05


def test_basket_policy_panel_reexecutes_resized_hedge_leg() -> None:
    # Build a synthetic session where AAPL has prior-minute volume = 1,000 shares (25% cap = 250 shares).
    # Baseline F1_MEGA_HEDGE wants $36,000 @ $100 = 360 shares -> rejected by participation gate.
    # When STRICT_HEDGE_PRESERVING keeps 1 of 3 directional legs, hedge resizes to $12,000 = 120 shares
    # (<= 250 shares) -> re-execution MUST accept it and report 0 filled unhedged baskets.
    date_str = "2026-11-16"
    bars: dict[str, dict[int, Bar1m]] = {}
    for sym, vol in (("AAPL", 1_000.0), ("NVDA", 10_000.0), ("INTC", 10_000.0), ("QQQ", 10_000.0)):
        sb: dict[int, Bar1m] = {}
        for m in range(390):
            px = 100.0 if m <= 3 else (101.0 if sym == "NVDA" else 100.0)
            sb[m] = Bar1m(px, px * 1.001, px * 0.999, px, vol)
        bars[sym] = sb
    sess = SessionData(
        date=date_str,
        open_epoch_s=1_763_299_200,
        total_minutes=390,
        bars=bars,
        quotes_5s={},
        trades_5s={},
        quotes_1s={},
        trades_1s={},
    )
    events = [
        XenonCandidateEvent(
            date=date_str,
            decision_minute=1,
            basket_id=f"{date_str}:m1",
            order=_make_order("AAPL", "F1_MEGA_HEDGE", "SHORT", 36_000.0),
            is_hft_date=False,
            theo_filled=True,
            theo_ret_bps=0.0,
            theo_pnl_usd=0.0,
            bundle_filled=False,  # Rejected at full 360-share size in unfiltered baseline
            bundle_ret_bps=0.0,
            bundle_pnl_usd=0.0,
            proxy_admitted=True,
        ),
        XenonCandidateEvent(
            date=date_str,
            decision_minute=1,
            basket_id=f"{date_str}:m1",
            order=_make_order("NVDA", "F1_DIR_SEMI", "LONG", 30_000.0),
            is_hft_date=False,
            theo_filled=True,
            theo_ret_bps=100.0,
            theo_pnl_usd=300.0,
            bundle_filled=True,
            bundle_ret_bps=100.0,
            bundle_pnl_usd=300.0,
            proxy_admitted=True,
        ),
        XenonCandidateEvent(
            date=date_str,
            decision_minute=1,
            basket_id=f"{date_str}:m1",
            order=_make_order("INTC", "F1_DIR_SEMI", "LONG", 30_000.0),
            is_hft_date=False,
            theo_filled=True,
            theo_ret_bps=0.0,
            theo_pnl_usd=0.0,
            bundle_filled=True,
            bundle_ret_bps=0.0,
            bundle_pnl_usd=0.0,
            proxy_admitted=False,
        ),
        XenonCandidateEvent(
            date=date_str,
            decision_minute=1,
            basket_id=f"{date_str}:m1",
            order=_make_order("QQQ", "F1_DIR_ETF", "LONG", 30_000.0),
            is_hft_date=False,
            theo_filled=True,
            theo_ret_bps=0.0,
            theo_pnl_usd=0.0,
            bundle_filled=True,
            bundle_ret_bps=0.0,
            bundle_pnl_usd=0.0,
            proxy_admitted=False,
        ),
    ]
    res = _evaluate_basket_policy_panel(
        events,
        [date_str],
        lambda ev: ev.order.symbol in {"AAPL", "NVDA"},
        mode="STRICT_HEDGE_PRESERVING",
        use_bundle_pnl=True,
        sessions_by_date={date_str: sess},
    )
    assert res["admittedOrders"] == 2
    assert res["filledOrders"] == 2
    assert res["filledUnhedgedBaskets"] == 0
    assert res["filledOrphanHedges"] == 0


def test_xenon_jev_filter_callers_invariant_to_future_buckets_and_fill_price() -> None:
    """Both generate_xenon_candidate_events and _evaluate_basket_policy_panel stay strictly causal."""
    sessions_base: list[SessionData] = []
    sessions_pert: list[SessionData] = []
    hft_date = "2026-11-16"
    for d_idx in range(22):
        date_str = f"2026-10-{d_idx + 1:02d}" if d_idx < 21 else hft_date
        bars: dict[str, dict[int, Bar1m]] = {}
        q5_b: dict[str, dict[int, QuoteBucket5s]] = {}
        t5_b: dict[str, dict[int, TradeBucket5s]] = {}
        q5_p: dict[str, dict[int, QuoteBucket5s]] = {}
        t5_p: dict[str, dict[int, TradeBucket5s]] = {}
        for s_idx, sym in enumerate(V52_CANDIDATE_SYMBOLS):
            base = 100.0 + s_idx * 2.0
            sb: dict[int, Bar1m] = {}
            for m in range(390):
                px = base * (1.0 + 0.005 * (d_idx if d_idx < 21 else 21) + 0.0002 * m)
                sb[m] = Bar1m(px, px * 1.001, px * 0.999, px, 25_000.0)
            bars[sym] = sb
            if date_str == hft_date:
                sqm_b: dict[int, QuoteBucket5s] = {}
                stm_b: dict[int, TradeBucket5s] = {}
                sqm_p: dict[int, QuoteBucket5s] = {}
                stm_p: dict[int, TradeBucket5s] = {}
                ref_m = usd_to_micros(sb[1].close)
                for sec in range(110, 220, 5):
                    sqm_b[sec] = QuoteBucket5s(sec, ref_m - 10_000, ref_m + 10_000, 1000, 1000, 1000.0, 1000.0, 2.0, 0)
                    stm_b[sec] = TradeBucket5s(sec, 5, ref_m, ref_m + 5_000, ref_m - 5_000, ref_m, 500, ref_m, 250, 250)
                    # Perturb strictly future buckets for ALL arrival times at m=1 (leg 0..3 -> min cutoff 121)
                    if sec >= 195:
                        sqm_p[sec] = QuoteBucket5s(
                            sec, int(ref_m * 0.90), int(ref_m * 1.10), 1, 1, 1.0, 1.0, 2000.0, -999_999
                        )
                        stm_p[sec] = TradeBucket5s(
                            sec,
                            5,
                            ref_m,
                            int(ref_m * 1.10),
                            int(ref_m * 0.90),
                            int(ref_m * 1.10),
                            500,
                            int(ref_m * 1.10),
                            0,
                            500,
                        )
                    else:
                        sqm_p[sec] = sqm_b[sec]
                        stm_p[sec] = stm_b[sec]
                q5_b[sym] = sqm_b
                t5_b[sym] = stm_b
                q5_p[sym] = sqm_p
                t5_p[sym] = stm_p
        sessions_base.append(SessionData(date_str, 1_760_000_000 + d_idx * 86_400, 390, bars, q5_b, t5_b, {}, {}))
        sessions_pert.append(SessionData(date_str, 1_760_000_000 + d_idx * 86_400, 390, bars, q5_p, t5_p, {}, {}))

    ev_b, _ = generate_xenon_candidate_events(
        sessions_base, start_date=hft_date, end_date=hft_date, hft_dates=frozenset({hft_date})
    )
    ev_p, _ = generate_xenon_candidate_events(
        sessions_pert, start_date=hft_date, end_date=hft_date, hft_dates=frozenset({hft_date})
    )
    assert len(ev_b) == len(ev_p) and len(ev_b) > 0
    for eb, ep in zip(ev_b, ev_p, strict=True):
        assert eb.bundle_filled == ep.bundle_filled
        assert eb.bundle_pnl_usd == ep.bundle_pnl_usd

    panel_b = _evaluate_basket_policy_panel(
        ev_b,
        [hft_date],
        lambda _ev: True,
        mode="STRICT_HEDGE_PRESERVING",
        use_bundle_pnl=True,
        sessions_by_date={hft_date: sessions_base[-1]},
        hft_dates=frozenset({hft_date}),
    )
    panel_p = _evaluate_basket_policy_panel(
        ev_p,
        [hft_date],
        lambda _ev: True,
        mode="STRICT_HEDGE_PRESERVING",
        use_bundle_pnl=True,
        sessions_by_date={hft_date: sessions_pert[-1]},
        hft_dates=frozenset({hft_date}),
    )
    assert panel_b["filledOrders"] == panel_p["filledOrders"]
    assert panel_b["totalUsd"] == panel_p["totalUsd"]


def test_theoretical_sizing_aligned_between_study_and_replay() -> None:
    """Codex #3: generate_xenon_candidate_events sizes theoretical legs from decision-time ref_price."""

    def _build(next_open_mult: float) -> list[SessionData]:
        sessions: list[SessionData] = []
        for d_idx in range(22):
            date_str = f"2026-10-{d_idx + 1:02d}" if d_idx < 21 else "2026-11-16"
            bars: dict[str, dict[int, Bar1m]] = {}
            for s_idx, sym in enumerate(V52_CANDIDATE_SYMBOLS):
                base = 100.0 + s_idx * 2.0
                sb: dict[int, Bar1m] = {}
                for m in range(390):
                    px = base * (1.0 + 0.005 * (d_idx if d_idx < 21 else 21) + 0.0002 * m)
                    op = px * next_open_mult if (date_str == "2026-11-16" and m in (2, 30, 181)) else px
                    sb[m] = Bar1m(op, max(op, px) * 1.001, min(op, px) * 0.999, px, 25_000.0)
                bars[sym] = sb
            sessions.append(SessionData(date_str, 1_760_000_000 + d_idx * 86_400, 390, bars, {}, {}, {}, {}))
        return sessions

    s_gap = _build(1.01)
    evs, dates = generate_xenon_candidate_events(
        s_gap, start_date="2026-11-16", end_date="2026-11-16", hft_dates=frozenset()
    )
    assert len(evs) > 0
    theo_cfg = ExecConfig(name="THEO", collar_mode="theoretical", grace_minutes=3)
    rep = run_xenon_replay(s_gap[21:], theo_cfg, panel_name="SYNTH", warmup_sessions=s_gap[:21], use_5s_quotes=False)
    ev_filled = sum(1 for e in evs if e.theo_filled)
    ev_total = sum(e.theo_pnl_usd for e in evs if e.theo_filled and e.theo_pnl_usd is not None)
    assert ev_filled == rep.filled_orders
    assert abs(ev_total - rep.headline_total_usd) < 0.05
    # Verify decision-time sizing uses order.ref_price, not bars[m+1].open.
    s_flat = _build(1.00)
    rep_flat = run_xenon_replay(
        s_flat[21:], theo_cfg, panel_name="SYNTH", warmup_sessions=s_flat[:21], use_5s_quotes=False
    )
    assert rep.filled_orders == rep_flat.filled_orders
    assert len(dates) == 1


def test_regression_study_future_quote_10900_and_missing_exit_valuation() -> None:
    """Future quote 10900 must not switch morning feed in study callers; missing exit bars stay missing."""
    sessions_base: list[SessionData] = []
    sessions_fut: list[SessionData] = []
    hft_date = "2026-11-16"
    for d_idx in range(21):
        date_str = f"2026-10-{d_idx + 1:02d}" if d_idx < 20 else hft_date
        bars: dict[str, dict[int, Bar1m]] = {}
        for s_idx, sym in enumerate(V52_CANDIDATE_SYMBOLS):
            px = 100.0 + s_idx * 5.0
            if d_idx == 20:
                px *= 1.005
            drift = 0.0012 if d_idx == 20 else 0.0002 * (1 if s_idx % 2 == 0 else -1)
            sb: dict[int, Bar1m] = {}
            for m in range(390):
                if 150 <= m <= 180:
                    p_m = px * (1.0 + drift * 20.0 + 0.0004 * (m - 150))
                elif m > 180:
                    p_m = px * (1.0 + drift * 20.0 + 0.012 + 0.0002 * (m - 180))
                else:
                    p_m = px * (1.0 + drift * (m + 1))
                sb[m] = Bar1m(
                    open=round(p_m * 0.9998, 4),
                    high=round(p_m * 1.0020, 4),
                    low=round(p_m * 0.9980, 4),
                    close=round(p_m, 4),
                    volume=50_000.0,
                )
            bars[sym] = sb
        q_fut: dict[str, dict[int, QuoteBucket5s]] = {}
        if d_idx == 20:
            nvda_px = bars["NVDA"][180].close
            q_fut["NVDA"] = {
                10900: QuoteBucket5s(
                    10900, usd_to_micros(nvda_px - 0.02), usd_to_micros(nvda_px + 0.02), 500, 500, 500.0, 500.0, 2.0, 0
                )
            }
        sessions_base.append(SessionData(date_str, 1_760_000_000 + d_idx * 86_400, 390, bars, {}, {}, {}, {}))
        sessions_fut.append(SessionData(date_str, 1_760_000_000 + d_idx * 86_400, 390, bars, q_fut, {}, {}, {}))

    ev_base, _ = generate_xenon_candidate_events(
        sessions_base, start_date=hft_date, end_date=hft_date, hft_dates=frozenset({hft_date})
    )
    ev_fut, _ = generate_xenon_candidate_events(
        sessions_fut, start_date=hft_date, end_date=hft_date, hft_dates=frozenset({hft_date})
    )
    assert len(ev_base) == len(ev_fut) and len(ev_base) > 0
    assert sum(e.bundle_filled for e in ev_base) == 0
    assert sum(e.bundle_filled for e in ev_fut) == 0

    p_base = _evaluate_basket_policy_panel(
        ev_base,
        [hft_date],
        lambda _e: True,
        mode="INDEPENDENT_PER_LEG",
        use_bundle_pnl=True,
        sessions_by_date={hft_date: sessions_base[-1]},
        hft_dates=frozenset({hft_date}),
    )
    p_fut = _evaluate_basket_policy_panel(
        ev_fut,
        [hft_date],
        lambda _e: True,
        mode="INDEPENDENT_PER_LEG",
        use_bundle_pnl=True,
        sessions_by_date={hft_date: sessions_fut[-1]},
        hft_dates=frozenset({hft_date}),
    )
    assert p_base["filledOrders"] == p_fut["filledOrders"] == 0
    assert p_base["totalUsd"] == p_fut["totalUsd"] == 0.0

    # Missing post-entry bars after a filled entry must preserve missing valuation (never $0 fabricated PnL).
    last_bars = {sym: {m: b for m, b in sb.items() if m <= 2} for sym, sb in sessions_base[-1].bars.items()}
    sess_trunc = [
        *sessions_base[:-1],
        SessionData(hft_date, sessions_base[-1].open_epoch_s, 390, last_bars, {}, {}, {}, {}),
    ]
    ev_trunc, _ = generate_xenon_candidate_events(
        sess_trunc, start_date=hft_date, end_date=hft_date, hft_dates=frozenset()
    )
    filled_trunc = [e for e in ev_trunc if e.theo_filled]
    assert len(filled_trunc) > 0
    assert all(e.theo_valuation_missing and e.theo_pnl_usd is None and e.theo_ret_bps is None for e in filled_trunc)
    p_trunc = _evaluate_basket_policy_panel(
        ev_trunc,
        [hft_date],
        lambda _e: True,
        mode="INDEPENDENT_PER_LEG",
        use_bundle_pnl=False,
    )
    assert p_trunc["missingValuationOrders"] == len(filled_trunc)
    assert p_trunc["equityReferenceUsd"] == 93_005.28


def _make_study_test_sessions(*, hft_date: str = "2026-11-16", n_days: int = 21) -> list[SessionData]:
    sessions: list[SessionData] = []
    for d_idx in range(n_days):
        date_str = f"2026-10-{d_idx + 1:02d}" if d_idx < n_days - 1 else hft_date
        bars: dict[str, dict[int, Bar1m]] = {}
        for s_idx, sym in enumerate(V52_CANDIDATE_SYMBOLS):
            px = 100.0 + s_idx * 5.0
            if d_idx == n_days - 1:
                px *= 1.005
            drift = 0.0012 if d_idx == n_days - 1 else 0.0002 * (1 if s_idx % 2 == 0 else -1)
            sb: dict[int, Bar1m] = {}
            for m in range(390):
                if 150 <= m <= 180:
                    p_m = px * (1.0 + drift * 20.0 + 0.0004 * (m - 150))
                elif m > 180:
                    p_m = px * (1.0 + drift * 20.0 + 0.012 + 0.0002 * (m - 180))
                else:
                    p_m = px * (1.0 + drift * (m + 1))
                sb[m] = Bar1m(
                    open=round(p_m * 0.9998, 4),
                    high=round(p_m * 1.0020, 4),
                    low=round(p_m * 0.9980, 4),
                    close=round(p_m, 4),
                    volume=50_000.0,
                )
            bars[sym] = sb
        sessions.append(
            SessionData(
                date_str,
                1_760_000_000 + d_idx * 86_400,
                390,
                bars,
                {},
                {},
                {},
                {},
                has_5s_feed=False,
            )
        )
    return sessions


def test_regression_run_full_study_future_quote_10900_preserves_earlier_fills() -> None:
    """run_full_study must select HFT dates ex-ante so adding NVDA@10900 never wipes earlier fills."""
    target_date = "2026-12-04"
    sessions_base = _make_study_test_sessions(hft_date=target_date)
    last = sessions_base[-1]
    nvda_px = last.bars["NVDA"][180].close
    q_fut = {
        "NVDA": {
            10900: QuoteBucket5s(
                10900, usd_to_micros(nvda_px - 0.02), usd_to_micros(nvda_px + 0.02), 500, 500, 500.0, 500.0, 2.0, 0
            )
        }
    }
    sessions_fut_false = [
        *sessions_base[:-1],
        SessionData(target_date, last.open_epoch_s, 390, last.bars, q_fut, {}, {}, {}, has_5s_feed=False),
    ]
    sessions_fut_none = [
        *sessions_base[:-1],
        SessionData(target_date, last.open_epoch_s, 390, last.bars, q_fut, {}, {}, {}, has_5s_feed=None),
    ]
    kwargs: dict[str, Any] = dict(
        receipt_audit={"totalRows": 0, "jev116ReceiptCount": 0, "equityReceivedByModel": {}},
        props_by_date={},
        receipt_extras={},
        cal_diagnostics=None,
        cal_models_by_date={},
        manifest_digests={"synth": {"MANIFEST.json": "0" * 64}},
        commit_sha="c" * 40,
        pr_number=17629,
        pr_merged=False,
    )
    m_base, p_base = run_full_study(iex_sessions=sessions_base, **kwargs)
    m_false, p_false = run_full_study(iex_sessions=sessions_fut_false, **kwargs)
    m_none, p_none = run_full_study(iex_sessions=sessions_fut_none, **kwargs)

    assert m_base["hftFeedSelection"] == "EX_ANTE"
    assert m_base["hftDatesCount"] == 0
    assert m_base == m_false == m_none
    assert p_base == p_false == p_none
    # Earlier fills on target_date must remain intact across all three runs.
    ev_none, _ = generate_xenon_candidate_events(
        sessions_fut_none, start_date=target_date, end_date=target_date, hft_dates=frozenset()
    )
    assert sum(1 for e in ev_none if e.bundle_filled) > 0


def test_regression_study_truncated_and_1share_exit_propagate_missing_valuation() -> None:
    """Truncation after m=182 and 1-share exit bars must propagate missing valuation end to end."""
    target_date = "2026-11-17"
    sessions_base = _make_study_test_sessions(hft_date=target_date)
    last = sessions_base[-1]

    # Case 1: truncate all post-entry bars after m=182.
    bars_t182 = {sym: {m: b for m, b in sb.items() if m <= 182} for sym, sb in last.bars.items()}
    sess_t182 = [
        *sessions_base[:-1],
        SessionData(target_date, last.open_epoch_s, 390, bars_t182, {}, {}, {}, {}, has_5s_feed=False),
    ]
    ev_t182, _ = generate_xenon_candidate_events(
        sess_t182, start_date=target_date, end_date=target_date, hft_dates=frozenset()
    )
    m180_filled = [e for e in ev_t182 if e.decision_minute == 180 and e.bundle_filled]
    assert len(m180_filled) > 0
    assert all(
        e.bundle_valuation_missing and e.bundle_pnl_usd is None and e.bundle_exit_minute is None for e in m180_filled
    )

    # Propagate through _evaluate_basket_policy_panel and run_full_study.
    p_t182 = _evaluate_basket_policy_panel(
        ev_t182,
        [target_date],
        lambda _e: True,
        mode="INDEPENDENT_PER_LEG",
        use_bundle_pnl=True,
        sessions_by_date={target_date: sess_t182[-1]},
        hft_dates=frozenset(),
    )
    assert p_t182["missingValuationOrders"] >= len(m180_filled)

    # Include a matching receipt so _split_metrics reports missingValuation > 0.
    sample = m180_filled[0]
    dsign: Literal[-1, 1] = 1 if sample.order.side == "LONG" else -1
    fake_prop = JevProposalRecord(
        proposal_id="p_miss_1",
        session_date=target_date,
        decision_minute=179.0,
        entry_minute=180,
        symbol=sample.order.symbol,
        cluster="SEMICONDUCTORS",
        direction=dsign,
        setup="SUPPORT_RECOVERY",
        model_version="jev-1.14.0",
        entry_proxy_usd=sample.order.ref_price,
        stop_price_usd=sample.order.ref_price * 0.985,
        target_price_usd=sample.order.ref_price * 1.0225,
        stop_bps=150.0,
        target_bps=225.0,
        raw_rr=1.5,
        spread_bps=1.5,
        setup_noul=0.80,
        stop_noul=0.80,
        target_obstructed_noul=0.10,
        p_min2=0.80,
        prior_bar_volume=10_000.0,
        dir_gap_bps=10.0,
        qqq_align_bps=15.0,
        pm_align_bps=5.0,
        pm_range_bps=50.0,
        pm_volume=25_000.0,
        pm_break=1,
        passes_v53_structural=True,
        joint_confirm_sum=1.60,
        stop_above_half=True,
    )
    m_study, p_study = run_full_study(
        iex_sessions=sess_t182,
        receipt_audit={"totalRows": 1, "jev116ReceiptCount": 0, "equityReceivedByModel": {}},
        props_by_date={target_date: [fake_prop]},
        receipt_extras={"p_miss_1": (0.1, "TREND")},
        cal_diagnostics=None,
        cal_models_by_date={},
        manifest_digests={"synth": {"MANIFEST.json": "0" * 64}},
        commit_sha="c" * 40,
        pr_number=17629,
        pr_merged=False,
    )
    assert m_study["missingValuationCounts"]["34dBundleMissing"] >= len(m180_filled)
    assert '"missingValuation": 1' in p_study

    # Case 2: 1-share m=329 with no later bars cannot liquidate multi-share P2_MID positions.
    bars_1sh = {
        sym: {m: (Bar1m(b.open, b.high, b.low, b.close, 1.0) if m == 329 else b) for m, b in sb.items() if m <= 329}
        for sym, sb in last.bars.items()
    }
    sess_1sh = [
        *sessions_base[:-1],
        SessionData(target_date, last.open_epoch_s, 390, bars_1sh, {}, {}, {}, {}, has_5s_feed=False),
    ]
    ev_1sh, _ = generate_xenon_candidate_events(
        sess_1sh, start_date=target_date, end_date=target_date, hft_dates=frozenset()
    )
    m180_1sh = [e for e in ev_1sh if e.decision_minute == 180 and e.bundle_filled]
    assert len(m180_1sh) > 0
    assert all(
        e.bundle_valuation_missing and e.bundle_pnl_usd is None and e.bundle_exit_minute is None for e in m180_1sh
    )


@pytest.mark.parametrize("resume", [180, 181, 390])
def test_midday_replay_requires_morning_book_flat_at_decision(resume: int) -> None:
    day = "2026-11-16"
    bar = Bar1m(100.0, 100.1, 99.9, 100.0, 20_000.0)
    bars = {
        "NVDA": {m: bar for m in range(390) if m < 120 or m >= resume},
        "QQQ": dict.fromkeys(range(390), bar),
    }
    session = SessionData(day, 1_763_299_200, 390, bars, {}, {}, {}, {})
    events = [
        XenonCandidateEvent(
            date=day,
            decision_minute=m,
            basket_id=f"{day}:m{m}",
            order=_make_order(sym, tag, "LONG"),
            is_hft_date=False,
            theo_filled=False,
            theo_ret_bps=None,
            theo_pnl_usd=None,
            bundle_filled=False,
            bundle_ret_bps=None,
            bundle_pnl_usd=None,
            proxy_admitted=True,
        )
        for m, sym, tag in [(1, "NVDA", "F1_DIR_SEMI"), (180, "QQQ", "P2_MID_ETF")]
    ]

    for allow_morning in (True, False):
        result = _evaluate_basket_policy_panel(
            events,
            [day],
            lambda ev, allow=allow_morning: allow or ev.decision_minute == 180,
            mode="INDEPENDENT_PER_LEG",
            use_bundle_pnl=True,
            sessions_by_date={day: session},
        )
        # Rejecting the morning trade frees midday entry even with missing NVDA data.
        assert result["filledOrders"] == (2 if allow_morning and resume == 180 else 1)
        assert result["missingValuationOrders"] == int(allow_morning and resume == 390)
