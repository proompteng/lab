"""Pure-synthetic unit, regression, causality, and negative-control tests for simultaneous_jev_consensus."""

from __future__ import annotations

import json
import math
from pathlib import Path

import numpy as np
import pytest

from bayn_research.jev.jev_metalabel_calibration import JevProposalRecord, MinuteBar
from bayn_research.jev.simultaneous_jev_consensus import (
    ExecutionConfig,
    IncompleteExitError,
    PortfolioEnvelopeConfig,
    QuoteBar,
    ReceiptBatchMeta,
    V59BatchLegInput,
    _session_open_epoch_ms,
    apply_consensus_rule,
    build_simultaneous_batches,
    compute_arrival_bucket_ms,
    compute_paired_stats,
    compute_proposal_batch_features,
    evaluate_v59_responses_jsonl,
    evaluate_v59_simultaneous_batch,
    evaluate_verdict,
    ols_date_fe_cr1,
    permute_peer_batch_features,
    replay_consensus_portfolio,
    simulate_1m_exit,
    simulate_ioc_multislice_entry,
    verify_future_mutation_invariance,
    verify_naive_clock_leak_regression,
)


def _make_prop(
    pid: str,
    symbol: str = "NVDA",
    direction: int = 1,
    session_date: str = "2026-11-18",
    entry_minute: int = 31,
    entry_px: float = 100.0,
    stop_px: float = 99.0,
    target_px: float = 102.0,
    setup_noul: float = 0.85,
    stop_noul: float = 0.85,
    prior_bar_volume: float = 50_000.0,
    cluster: str = "SEMICONDUCTORS",
) -> JevProposalRecord:
    stop_bps = abs(entry_px - stop_px) / entry_px * 10_000.0
    tgt_bps = abs(target_px - entry_px) / entry_px * 10_000.0
    return JevProposalRecord(
        proposal_id=pid,
        session_date=session_date,
        decision_minute=float(entry_minute - 1),
        entry_minute=entry_minute,
        symbol=symbol,
        cluster=cluster,
        direction=direction,
        setup="SUPPORT_RECOVERY" if direction == 1 else "RESISTANCE_REJECTION",
        model_version="jev-1.14.0",
        entry_proxy_usd=entry_px,
        stop_price_usd=stop_px,
        target_price_usd=target_px,
        stop_bps=stop_bps,
        target_bps=tgt_bps,
        raw_rr=(tgt_bps / stop_bps) if stop_bps > 0 else 0.0,
        spread_bps=2.0,
        setup_noul=setup_noul,
        stop_noul=stop_noul,
        target_obstructed_noul=0.10,
        p_min2=min(setup_noul, stop_noul),
        prior_bar_volume=prior_bar_volume,
        dir_gap_bps=10.0,
        qqq_align_bps=5.0,
        pm_align_bps=5.0,
        pm_range_bps=50.0,
        pm_volume=100_000.0,
        pm_break=1,
        passes_v53_structural=True,
        joint_confirm_sum=setup_noul + stop_noul,
        stop_above_half=stop_noul >= 0.5,
        composite_rank=1.0,
    )


def _make_bars(
    start_m: int,
    end_m: int,
    open_px: float = 100.0,
    high_px: float = 100.5,
    low_px: float = 99.5,
    close_px: float = 100.2,
    volume: float = 10_000.0,
) -> dict[int, MinuteBar]:
    return {m: MinuteBar(open_px, high_px, low_px, close_px, volume, close_px) for m in range(start_m, end_m + 1)}


def test_naive_clock_leak_regression_and_batch_clock_fix() -> None:
    res = verify_naive_clock_leak_regression()
    assert res["naive_clock_leaks_peer_b"] is True
    assert res["batch_clock_prevents_leak"] is True
    assert res["enforced_batch_completed_ms"] == res["peer_b_completed_ms"]
    assert res["enforced_batch_completed_ms"] > res["naive_decision_ms"]


def test_future_mutation_invariance_on_synthetic_batch() -> None:
    d = "2026-11-18"
    open_ms = _session_open_epoch_ms(d)
    early_obs = open_ms + 30 * 60_000
    late_obs = open_ms + 120 * 60_000
    p1 = _make_prop("p1", "NVDA", 1, d, 31)
    p2 = _make_prop("p2", "INTC", 1, d, 31)
    p3 = _make_prop("p3", "MSFT", -1, d, 121, stop_px=101.0, target_px=98.0, cluster="MEGACAP_TECH")
    meta = {
        "p1": ReceiptBatchMeta("c1", "r1", early_obs, early_obs + 10_000, "2026-11-18T15:00:00", "jev-1.14.0"),
        "p2": ReceiptBatchMeta("c1", "r2", early_obs, early_obs + 20_000, "2026-11-18T15:00:00", "jev-1.14.0"),
        "p3": ReceiptBatchMeta("c2", "r3", late_obs, late_obs + 5_000, "2026-11-18T16:30:00", "jev-1.14.0"),
    }
    arr_ms = compute_arrival_bucket_ms(early_obs + 10_000, latency_ms=0, bucket_ms=5_000)
    quotes = {
        ("NVDA", d): {
            arr_ms + k * 5_000: QuoteBar(arr_ms + k * 5_000, 99.99, 100.01, 99.99, 100.01, 200, 200, 2.0, 0)
            for k in range(30)
        }
    }
    bars = {("NVDA", d): _make_bars(0, 390)}
    assert verify_future_mutation_invariance(
        {d: [p1, p2, p3]},
        meta,
        quotes,
        bars,
        {d: 390},
        sample_date=d,
        cutoff_ms=early_obs + 30_000,
    )


def test_paired_bucket_close_quote_and_non_reusable_depth() -> None:
    arr_ms = 1_000_000
    # First ask is 100.01, last ask is 101.01 with size 150 -> MUST use paired last_ask=101.01.
    q = {
        arr_ms: QuoteBar(arr_ms, 99.99, 100.01, 100.99, 101.01, 150, 150, 2.0, 0),
    }
    cfg = ExecutionConfig(n_slices=1, extra_aggressive_slip_bps=0.0)
    consumed: dict[int, int] = {}
    f1 = simulate_ioc_multislice_entry(1, 100, 98.0, arr_ms, q, cfg, consumed_opp_depth=consumed)
    assert f1.filled_shares == 100
    assert f1.avg_fill_price == pytest.approx(101.01)
    assert f1.first_fill_ms == arr_ms + 5_000
    # Second overlapping order can only take remaining 50 shares, NOT 100.
    f2 = simulate_ioc_multislice_entry(1, 100, 98.0, arr_ms, q, cfg, consumed_opp_depth=consumed)
    assert f2.filled_shares == 50
    # Third order sees zero remaining displayed depth.
    f3 = simulate_ioc_multislice_entry(1, 100, 98.0, arr_ms, q, cfg, consumed_opp_depth=consumed)
    assert f3.filled_shares == 0
    assert f3.arrival_rejected_reason == "ZERO_ARRIVAL_DISPLAYED_SIZE"


def test_working_order_reservation_blocks_slot_stealing_on_nonfill() -> None:
    d = "2026-11-18"
    open_ms = _session_open_epoch_ms(d)
    ev1 = open_ms + 30 * 60_000
    ev2 = ev1 + 15_000  # Strictly inside candidate 1's 60s working window.
    p1 = _make_prop("p1", "NVDA", 1, d, 31)
    p2 = _make_prop("p2", "INTC", 1, d, 31)
    arr1 = compute_arrival_bucket_ms(ev1)
    arr2 = compute_arrival_bucket_ms(ev2)
    # Candidate 1 arrives with a valid quote (so it commits) and holds the single slot until working_end_ms.
    q_nvda = {arr1: QuoteBar(arr1, 99.99, 100.01, 99.99, 100.01, 50, 50, 2.0, 0)}
    q_intc = {arr2: QuoteBar(arr2, 99.99, 100.01, 99.99, 100.01, 500, 500, 2.0, 0)}
    bars = {
        ("NVDA", d): _make_bars(0, 390),
        ("INTC", d): _make_bars(0, 390),
    }
    env = PortfolioEnvelopeConfig(max_concurrent_positions=1, max_same_dir_per_cluster=2)
    cfg = ExecutionConfig(n_slices=12)
    s_blocked = replay_consensus_portfolio(
        "blocked",
        "syn",
        [d],
        {d: [(ev1, p1, 1.0), (ev2, p2, 1.0)]},
        {("NVDA", d): q_nvda, ("INTC", d): q_intc},
        bars,
        {d: 390},
        None,
        cfg,
        env,
    )
    assert s_blocked.n_trades == 1

    # Pure nonfill case: arrival quote is valid and passes stop-distance check, then bucket 0 breaches stop ->
    # 0 filled shares, yet working-order reservation still holds the slot through working_end_ms (arr1 + 5_000).
    p1_tight = _make_prop("p1", "NVDA", 1, d, 31, entry_px=100.0, stop_px=99.90, target_px=102.0)
    q_nonfill = {arr1: QuoteBar(arr1, 99.89, 100.01, 99.89, 100.01, 50, 50, 12.0, 0)}
    env_nf = PortfolioEnvelopeConfig(max_concurrent_positions=1, max_same_dir_per_cluster=2, min_effective_stop_bps=5.0)
    ev_inside = arr1 + 2_000
    arr_inside = compute_arrival_bucket_ms(ev_inside)
    q_intc_in = {arr_inside: QuoteBar(arr_inside, 99.99, 100.01, 99.99, 100.01, 500, 500, 2.0, 0)}
    s_nf_blocked = replay_consensus_portfolio(
        "nf_blocked",
        "syn",
        [d],
        {d: [(ev1, p1_tight, 1.0), (ev_inside, p2, 1.0)]},
        {("NVDA", d): q_nonfill, ("INTC", d): q_intc_in},
        bars,
        {d: 390},
        None,
        cfg,
        env_nf,
    )
    assert s_nf_blocked.n_trades == 0

    ev_after = arr1 + 10_000
    arr_after = compute_arrival_bucket_ms(ev_after)
    q_intc_after = {arr_after: QuoteBar(arr_after, 99.99, 100.01, 99.99, 100.01, 500, 500, 2.0, 0)}
    s_nf_released = replay_consensus_portfolio(
        "nf_released",
        "syn",
        [d],
        {d: [(ev1, p1_tight, 1.0), (ev_after, p2, 1.0)]},
        {("NVDA", d): q_nonfill, ("INTC", d): q_intc_after},
        bars,
        {d: 390},
        None,
        cfg,
        env_nf,
    )
    assert s_nf_released.n_trades == 1


def test_incomplete_exit_raises_and_target_applies_slip_and_strict_through() -> None:
    d = "2026-11-18"
    open_ms = _session_open_epoch_ms(d)
    p = _make_prop("p1", "NVDA", 1, d, 31, entry_px=100.0, stop_px=99.0, target_px=101.0)
    env_strict = PortfolioEnvelopeConfig(target_extension_multiplier=1.5, target_require_strict_through=True)
    env_touch = PortfolioEnvelopeConfig(target_extension_multiplier=1.5, target_require_strict_through=False)

    # Missing bars must ALWAYS raise IncompleteExitError.
    with pytest.raises(IncompleteExitError):
        simulate_1m_exit(p, 100.0, open_ms + 30 * 60_000, None, d, 390, env_strict, 2.0, None)

    # Exact touch at 101.50 (1.5x target) fails strict-through and exits at TIME.
    bars = {
        31: MinuteBar(100.0, 101.50, 99.8, 100.5, 10_000.0, 100.5),
        385: MinuteBar(100.4, 100.6, 100.2, 100.5, 10_000.0, 100.5),
    }
    _px_s, _m_s, _st_s, reason_s = simulate_1m_exit(
        p, 100.0, open_ms + 30 * 60_000, bars, d, 390, env_strict, 2.0, None, position_shares=10
    )
    assert reason_s == "TIME"

    # Under touch mode, exit_slip_bps MUST be applied to TARGET exits (0 bp vs 10 bp).
    px0, _m0, _st0, r0 = simulate_1m_exit(p, 100.0, open_ms + 30 * 60_000, bars, d, 390, env_touch, 0.0, None)
    px10, _m10, _st10, r10 = simulate_1m_exit(p, 100.0, open_ms + 30 * 60_000, bars, d, 390, env_touch, 10.0, None)
    assert r0 == "TARGET" and r10 == "TARGET"
    assert px0 == pytest.approx(101.50)
    assert px10 == pytest.approx(101.50 * (1.0 - 10.0 / 10_000.0))


def test_inverted_direction_and_permuted_peers_negative_controls() -> None:
    d = "2026-11-18"
    open_ms = _session_open_epoch_ms(d)
    ev1 = open_ms + 30 * 60_000
    arr1 = compute_arrival_bucket_ms(ev1)
    p = _make_prop("p1", "NVDA", 1, d, 31, entry_px=100.0, stop_px=99.0, target_px=102.0)
    q = {("NVDA", d): {arr1: QuoteBar(arr1, 99.99, 100.01, 99.99, 100.01, 1000, 1000, 2.0, 0)}}
    # Strong upward bar hits target for LONG, hits stop for inverted SHORT!
    bars = {
        ("NVDA", d): {
            **{m: MinuteBar(100.0, 100.2, 99.8, 100.1, 10_000.0, 100.1) for m in range(31, 35)},
            35: MinuteBar(100.5, 104.0, 100.2, 103.5, 10_000.0, 103.5),
            385: MinuteBar(103.0, 103.1, 102.9, 103.0, 10_000.0, 103.0),
        }
    }
    cfg = ExecutionConfig(n_slices=1, exit_slip_bps=2.0, inference_cost_usd=0.0)
    env = PortfolioEnvelopeConfig()
    s_pos = replay_consensus_portfolio("pos", "syn", [d], {d: [(ev1, p, 1.0)]}, q, bars, {d: 390}, None, cfg, env)
    s_inv = replay_consensus_portfolio(
        "inv", "syn", [d], {d: [(ev1, p, 1.0)]}, q, bars, {d: 390}, None, cfg, env, invert_direction=True
    )
    assert s_pos.mean_daily_usd > 0.0
    assert s_inv.mean_daily_usd < 0.0

    # Permuted peers break exact proposal->loo_score mapping while preserving same_sym_opp_prop (pre-Jev).
    feats = {}
    for i in range(20):
        pid = f"p_{i}"
        m = ReceiptBatchMeta("c", f"r_{i}", ev1, ev1 + 1000, "2026-11-18T15:00:00", "jev-1.14.0")
        pr = _make_prop(pid, "NVDA", 1, d, 31)
        b = build_simultaneous_batches({d: [pr]}, {pid: m})
        base_f = compute_proposal_batch_features(b)[(d, pid)]
        feats[(d, pid)] = base_f.__class__(
            **{**base_f.__dict__, "loo_score": float(i) / 20.0 - 0.5, "same_sym_opp_prop": (i % 2 == 0)}
        )
    perm = permute_peer_batch_features(feats, seed=7)
    orig_scores = [feats[(d, f"p_{i}")].loo_score for i in range(20)]
    perm_scores = [perm[(d, f"p_{i}")].loo_score for i in range(20)]
    assert orig_scores != perm_scores
    assert sorted(orig_scores) == sorted(perm_scores)
    # Pre-Jev feature stays pinned to destination proposal.
    assert all(perm[(d, f"p_{i}")].same_sym_opp_prop == (i % 2 == 0) for i in range(20))


def test_prejev_confounder_causes_no_promotion_verdict() -> None:
    # When JEV_ONLY_CONFLICTED equals CTRL_PREJEV_ANY_OPP_PROP (delta=0), verdict MUST be NO_PROMOTION.
    cands = {
        "v56_pre_ev_V7:JEV_ONLY_CONFLICTED": {
            "vs_base": {"delta_mean_daily_usd": 170.0, "ci_95_low": 20.0, "ci_95_high": 300.0, "sign_flip_p": 0.01},
            "vs_prejev": {"delta_mean_daily_usd": 0.0, "ci_95_low": -50.0, "ci_95_high": 50.0, "sign_flip_p": 0.50},
            "stress_3bp_daily_usd": 500.0,
            "stress_5bp_daily_usd": 400.0,
            "late_bull_daily_usd": 200.0,
            "drop_nvda_daily_usd": 150.0,
        }
    }
    res = evaluate_verdict(cands, causality_ok=True, incomplete_exits_total=0, inverted_control_negative=True)
    assert res["verdict"] == "NO_PROMOTION"
    assert res["passing_arms"] == []

    # Also fail closed if causality_ok is False even with strong deltas.
    strong = {
        "arm": {
            "vs_base": {"delta_mean_daily_usd": 100.0, "ci_95_low": 10.0, "ci_95_high": 200.0, "sign_flip_p": 0.01},
            "vs_prejev": {"delta_mean_daily_usd": 80.0, "ci_95_low": 10.0, "ci_95_high": 150.0, "sign_flip_p": 0.01},
            "stress_3bp_daily_usd": 200.0,
            "stress_5bp_daily_usd": 100.0,
            "late_bull_daily_usd": 50.0,
            "drop_nvda_daily_usd": 40.0,
        }
    }
    assert (
        evaluate_verdict(strong, causality_ok=False, incomplete_exits_total=0, inverted_control_negative=True)[
            "verdict"
        ]
        == "NO_PROMOTION"
    )
    assert (
        evaluate_verdict(strong, causality_ok=True, incomplete_exits_total=0, inverted_control_negative=True)["verdict"]
        == "SHADOW_CANDIDATE"
    )


def test_ols_date_fe_cr1_recovers_slope_and_null_noise() -> None:
    rng = np.random.default_rng(123)
    dates = [f"2026-11-{1 + (i // 25):02d}" for i in range(250)]
    x = rng.normal(size=250)
    date_fe = np.array([float(hash(d) % 7) * 5.0 for d in dates])
    y_sig = 12.5 * x + date_fe + rng.normal(scale=1.0, size=250)
    fit_sig = ols_date_fe_cr1(y_sig.tolist(), [[float(v)] for v in x], dates, ["x"])
    assert fit_sig is not None
    assert abs(fit_sig["x"]["beta_bps"] - 12.5) < 0.5
    assert fit_sig["x"]["t_stat"] > 10.0

    y_null = date_fe + rng.normal(scale=10.0, size=250)
    fit_null = ols_date_fe_cr1(y_null.tolist(), [[float(v)] for v in x], dates, ["x"])
    assert fit_null is not None
    assert abs(fit_null["x"]["t_stat"]) < 2.5


def test_unknown_date_retained_in_24_day_denominator() -> None:
    dates = ["2026-12-03", "2026-12-04", "2026-12-07"]
    open_ms = _session_open_epoch_ms("2026-12-03")
    ev = open_ms + 30 * 60_000
    arr = compute_arrival_bucket_ms(ev)
    p = _make_prop("p1", "NVDA", 1, "2026-12-03", 31, entry_px=100.0, stop_px=99.0, target_px=102.0)
    q = {("NVDA", "2026-12-03"): {arr: QuoteBar(arr, 99.99, 100.01, 99.99, 100.01, 500, 500, 2.0, 0)}}
    bars = {
        ("NVDA", "2026-12-03"): {
            **{m: MinuteBar(100.0, 100.2, 99.8, 100.1, 10_000.0, 100.1) for m in range(31, 35)},
            35: MinuteBar(100.5, 104.0, 100.2, 103.5, 10_000.0, 103.5),
            385: MinuteBar(103.0, 103.1, 102.9, 103.0, 10_000.0, 103.0),
        }
    }
    cfg = ExecutionConfig(n_slices=1, inference_cost_usd=0.0)
    env = PortfolioEnvelopeConfig()
    s = replay_consensus_portfolio(
        "unk",
        "syn",
        dates,
        {"2026-12-03": [(ev, p, 1.0)]},
        q,
        bars,
        {"2026-12-03": 390},
        None,
        cfg,
        env,
        unknown_dates=frozenset({"2026-12-04"}),
    )
    assert s.n_dates == 3
    assert s.n_parity_23d == 2
    assert s.n_unknown_dates == 1
    assert s.n_idle_dates == 1
    assert s.unknown_dates == ("2026-12-04",)
    assert math.isclose(s.mean_daily_usd * 3.0, s.parity_23d_pre_borrow_inf_daily_usd * 2.0, rel_tol=1e-4)
    # Smoke-test compute_paired_stats end-to-end against the real run_block_bootstrap contract.
    ps = compute_paired_stats(s, s)
    assert ps["delta_mean_daily_usd"] == 0.0
    assert ps["ci_95_low"] == 0.0 and ps["ci_95_high"] == 0.0


def test_v59_simultaneous_batch_adapter_and_fail_closed(tmp_path: Path) -> None:
    legs = [
        V59BatchLegInput("2026-12-21", "b1", "NVDA", "LONG", 10_000, True, 0.80),
        V59BatchLegInput("2026-12-21", "b1", "INTC", "SHORT", 20_000, True, 0.70),
    ]
    diag = evaluate_v59_simultaneous_batch(legs)
    assert diag.shadow_only is True
    assert diag.grants_live_capital_authority is False
    assert diag.batch_completed_ms == 20_000
    assert diag.unanimous_direction == "CONFLICTED"
    assert diag.cross_symbol_conflict is True
    assert diag.per_symbol_loo_consensus["NVDA"] == pytest.approx(-0.20)
    assert diag.per_symbol_loo_consensus["INTC"] == pytest.approx(0.30)

    # Unverified status fails closed.
    with pytest.raises(ValueError, match="Unverified v59 leg status"):
        evaluate_v59_simultaneous_batch(
            [V59BatchLegInput("2026-12-21", "b1", "NVDA", "LONG", 10_000, True, 0.8, "ERROR")]
        )

    # Invalid composite_quality fails closed.
    with pytest.raises(ValueError, match="Invalid v59 composite_quality"):
        evaluate_v59_simultaneous_batch([V59BatchLegInput("2026-12-21", "b1", "NVDA", "LONG", 10_000, True, 1.5)])

    # JSONL loader round-trip.
    jsonl_path = tmp_path / "v59.jsonl"
    jsonl_path.write_text(
        "\n".join(
            json.dumps(
                {
                    "session_date": x.session_date,
                    "batch_id": x.batch_id,
                    "symbol": x.symbol,
                    "side": x.side,
                    "completed_at_ms": x.completed_at_ms,
                    "admitted": x.admitted,
                    "composite_quality": x.composite_quality,
                }
            )
            for x in legs
        )
        + "\n",
        encoding="utf-8",
    )
    loaded = evaluate_v59_responses_jsonl(jsonl_path)
    assert len(loaded) == 1
    assert loaded[0]["batch_completed_ms"] == 20_000
    assert loaded[0]["unanimous_direction"] == "CONFLICTED"


def test_apply_consensus_rule_enforces_batch_clock() -> None:
    d = "2026-11-18"
    p = _make_prop("p1", "NVDA", 1, d, 31)
    m1 = ReceiptBatchMeta("c1", "r1", 1000, 5000, "2026-11-18T14:30:00", "jev-1.14.0")
    m2 = ReceiptBatchMeta("c1", "r2", 1000, 9000, "2026-11-18T14:30:00", "jev-1.14.0")
    p2 = _make_prop("p2", "INTC", 1, d, 31)
    feats = compute_proposal_batch_features(build_simultaneous_batches({d: [p, p2]}, {"p1": m1, "p2": m2}))
    orig = apply_consensus_rule({d: [(5000, p, 1.0)]}, feats, lambda _p, m, _bf: m, use_batch_clock=False)
    batched = apply_consensus_rule({d: [(5000, p, 1.0)]}, feats, lambda _p, m, _bf: m, use_batch_clock=True)
    assert orig[d][0][0] == 5000
    assert batched[d][0][0] == 9000
