"""Pure-synthetic unit, causality, econometric-control, and quote-replay tests."""

from __future__ import annotations

import numpy as np

from bayn_research.jev.cross_sectional_jev_answers import (
    DisentanglementRow,
    QuoteBucket5s,
    TimedJevProposal,
    TradeBucket5s,
    determine_verdict,
    evaluate_disentanglement_rows,
    extract_cross_sectional_jev_features,
    run_quote_level_replay,
    run_shuffled_answer_placebo,
    verify_future_mutation_invariance,
)
from bayn_research.jev.jev_metalabel_calibration import JevProposalRecord


def _make_prop(
    proposal_id: str,
    session_date: str,
    symbol: str,
    cluster: str,
    direction: int,
    setup_noul: float,
    *,
    stop_noul: float = 0.75,
    obs_s: float,
    comp_s: float,
    entry_px: float = 100.0,
    stop_px: float = 99.0,
    tgt_px: float = 102.0,
    model_version: str = "jev-1.14.0",
) -> TimedJevProposal:
    is_long = direction > 0
    rec = JevProposalRecord(
        proposal_id=proposal_id,
        session_date=session_date,
        decision_minute=10.0,
        entry_minute=11,
        symbol=symbol,
        cluster=cluster,
        direction=direction,
        setup="SUPPORT_RECOVERY" if is_long else "RESISTANCE_REJECTION",
        model_version=model_version,
        entry_proxy_usd=entry_px,
        stop_price_usd=stop_px if is_long else entry_px + abs(entry_px - stop_px),
        target_price_usd=tgt_px if is_long else entry_px - abs(tgt_px - entry_px),
        stop_bps=abs(entry_px - stop_px) / entry_px * 1e4,
        target_bps=abs(tgt_px - entry_px) / entry_px * 1e4,
        raw_rr=abs(tgt_px - entry_px) / max(abs(entry_px - stop_px), 1e-6),
        spread_bps=2.0,
        setup_noul=setup_noul,
        stop_noul=stop_noul,
        target_obstructed_noul=None,
        p_min2=min(setup_noul, stop_noul),
        prior_bar_volume=100_000.0,
        dir_gap_bps=0.0,
        qqq_align_bps=0.0,
        pm_align_bps=0.0,
        pm_range_bps=50.0,
        pm_volume=10_000.0,
        pm_break=None,
        passes_v53_structural=True,
        joint_confirm_sum=setup_noul + stop_noul,
        stop_above_half=(stop_noul > 0.50),
    )
    return TimedJevProposal(
        proposal=rec,
        observed_at_s=obs_s,
        completed_at_s=comp_s,
        request_id=f"req-{proposal_id}",
        model_version=model_version,
    )


def test_future_peer_completions_excluded_and_mutation_invariant() -> None:
    d = "2026-12-01"
    # Peer completing strictly before target.observed_at_s -> INCLUDED
    p_early = _make_prop("p_early", d, "NVDA", "SEMIS", 1, 0.90, obs_s=100.0, comp_s=199.999)
    # Peer completing at exact tie target.observed_at_s -> EXCLUDED
    p_tie = _make_prop("p_tie", d, "AMD", "SEMIS", 1, 0.95, obs_s=150.0, comp_s=200.0)
    # Peer completing strictly after target.observed_at_s -> EXCLUDED
    p_future = _make_prop("p_future", d, "INTC", "SEMIS", -1, 0.99, obs_s=180.0, comp_s=205.0)
    target = _make_prop("target", d, "MU", "SEMIS", 1, 0.80, obs_s=200.0, comp_s=201.0)

    by_date = {d: [p_early, p_tie, p_future, target]}
    feats = extract_cross_sectional_jev_features(by_date, window_seconds=600.0)
    tf = feats["target"]

    assert tf.peer_count_cluster == 1
    assert tf.peer_count_universe == 1
    assert np.isclose(tf.cluster_score_sum, 0.90 - 0.50)
    assert tf.cluster_eval_net == 1
    assert not tf.is_cluster_leader
    assert verify_future_mutation_invariance(by_date, {d: 200.0}, window_seconds=600.0)


def test_self_symbol_cross_cluster_stale_and_dedup() -> None:
    d = "2026-12-01"
    # Same symbol -> excluded
    p_self = _make_prop("p_self", d, "NVDA", "SEMIS", 1, 0.95, obs_s=900.0, comp_s=950.0)
    # Stale (> 300s before target.observed_at_s=1000) -> excluded
    p_stale = _make_prop("p_stale", d, "AMD", "SEMIS", 1, 0.95, obs_s=600.0, comp_s=699.0)
    # Duplicate peer symbol: older (comp=800) vs newer (comp=900) -> only newer kept
    p_dup_old = _make_prop("p_dup_old", d, "INTC", "SEMIS", 1, 0.90, obs_s=790.0, comp_s=800.0)
    p_dup_new = _make_prop("p_dup_new", d, "INTC", "SEMIS", -1, 0.80, obs_s=890.0, comp_s=900.0)
    # Cross-cluster peer -> excluded from cluster_score_sum, included in universe_score_sum
    p_mega = _make_prop("p_mega", d, "AAPL", "MEGA", 1, 0.85, obs_s=910.0, comp_s=920.0)
    target = _make_prop("target", d, "NVDA", "SEMIS", 1, 0.78, obs_s=1000.0, comp_s=1002.0)

    feats = extract_cross_sectional_jev_features(
        {d: [p_self, p_stale, p_dup_old, p_dup_new, p_mega, target]},
        window_seconds=300.0,
    )
    tf = feats["target"]

    assert tf.peer_count_cluster == 1
    assert tf.peer_count_universe == 2
    assert np.isclose(tf.cluster_score_sum, -(0.80 - 0.50))
    assert np.isclose(tf.universe_score_sum, -(0.80 - 0.50) + (0.85 - 0.50))
    assert tf.cluster_eval_net == -1
    assert tf.cluster_approved_net == -1
    assert tf.is_cluster_leader
    assert np.isclose(tf.jev_breadth, 0.5)


def test_market_disentanglement_rejects_pure_common_drift() -> None:
    rng = np.random.default_rng(123)
    timed_by_date: dict[str, list[TimedJevProposal]] = {}
    template: list[tuple[str, DisentanglementRow]] = []

    for di in range(20):
        d = f"2026-11-{di + 1:02d}"
        day_drift = rng.normal(0.0, 20.0)
        items: list[TimedJevProposal] = []
        for k in range(12):
            t_obs = float(1000 + k * 60)
            mkt_ret = rng.normal(day_drift, 10.0)
            # Peer setup_noul correlates strongly with market drift, NOT idiosyncratic outcome
            noul = float(np.clip(0.65 + 0.01 * mkt_ret + rng.normal(0.0, 0.08), 0.1, 0.99))
            sym = "NVDA" if k % 2 == 0 else "INTC"
            tp = _make_prop(f"{d}-{k}", d, sym, "SEMIS", 1, noul, obs_s=t_obs, comp_s=t_obs + 1.0)
            items.append(tp)
        timed_by_date[d] = items

    feats = extract_cross_sectional_jev_features(timed_by_date, window_seconds=900.0)
    for d, items in timed_by_date.items():
        for k, tp in enumerate(items):
            f = feats[tp.proposal.proposal_id]
            # Outcome depends PURELY on common market movement + noise, zero on peer Jev answer
            mkt_move = 20.0 * f.cluster_eval_net + rng.normal(0.0, 5.0)
            y_ret = 0.8 * mkt_move + rng.normal(0.0, 15.0)
            template.append(
                (
                    tp.proposal.proposal_id,
                    DisentanglementRow(
                        session_date=d,
                        direction=1,
                        v54_struct=True,
                        passes_bf=True,
                        return_bps=float(y_ret),
                        cluster_score_sum=f.cluster_score_sum,
                        cluster_eval_net=float(f.cluster_eval_net),
                        breadth=0.5,
                        qqq_align_bps=mkt_move,
                        dir_gap_bps=0.0,
                        p_min2=tp.proposal.p_min2,
                        decision_minute=float(10 + k),
                        loo_cluster_ret15_bps=mkt_move,
                        qqq_ret15_bps=mkt_move,
                        own_ret15_bps=mkt_move,
                    ),
                )
            )

    stats = evaluate_disentanglement_rows([r for _, r in template], with_cluster_fe=True)
    assert abs(stats["t"]) < 2.0
    placebo = run_shuffled_answer_placebo(timed_by_date, template, window_seconds=900.0, n_permutations=60, seed=7)
    assert placebo["empiricalP"] > 0.10


def test_market_disentanglement_recovers_true_peer_answer_signal() -> None:
    rng = np.random.default_rng(456)
    timed_by_date: dict[str, list[TimedJevProposal]] = {}
    template: list[tuple[str, DisentanglementRow]] = []

    for di in range(20):
        d = f"2026-10-{di + 1:02d}"
        items: list[TimedJevProposal] = []
        for k in range(12):
            t_obs = float(1000 + k * 60)
            noul = float(np.clip(rng.uniform(0.25, 0.98), 0.1, 0.99))
            sym = "NVDA" if k % 2 == 0 else "INTC"
            items.append(_make_prop(f"{d}-{k}", d, sym, "SEMIS", 1, noul, obs_s=t_obs, comp_s=t_obs + 1.0))
        timed_by_date[d] = items

    feats = extract_cross_sectional_jev_features(timed_by_date, window_seconds=900.0)
    for d, items in timed_by_date.items():
        for k, tp in enumerate(items):
            f = feats[tp.proposal.proposal_id]
            # True positive causal effect from peer Jev answer value
            y_ret = 60.0 * f.cluster_score_sum + rng.normal(0.0, 5.0)
            template.append(
                (
                    tp.proposal.proposal_id,
                    DisentanglementRow(
                        session_date=d,
                        direction=1,
                        v54_struct=True,
                        passes_bf=True,
                        return_bps=float(y_ret),
                        cluster_score_sum=f.cluster_score_sum,
                        cluster_eval_net=float(f.cluster_eval_net),
                        breadth=0.5,
                        qqq_align_bps=0.0,
                        dir_gap_bps=0.0,
                        p_min2=tp.proposal.p_min2,
                        decision_minute=float(10 + k),
                        loo_cluster_ret15_bps=0.0,
                        qqq_ret15_bps=0.0,
                        own_ret15_bps=0.0,
                    ),
                )
            )

    stats = evaluate_disentanglement_rows([r for _, r in template], with_cluster_fe=True)
    assert stats["beta"] > 30.0
    assert stats["t"] > 3.0
    placebo = run_shuffled_answer_placebo(timed_by_date, template, window_seconds=900.0, n_permutations=60, seed=7)
    assert placebo["empiricalP"] < 0.05


def test_quote_replay_preserves_zero_receipt_dates_and_displayed_depth() -> None:
    dates = ["2026-11-16", "2026-11-17", "2026-11-18", "2026-11-19"]
    # Day 1: valid LONG with thin displayed ask size (15 shares) -> hits 1.5x target
    p1 = _make_prop(
        "d1", dates[0], "NVDA", "SEMIS", 1, 0.85, obs_s=100.0, comp_s=102.0, entry_px=100.0, stop_px=99.0, tgt_px=101.0
    )
    # Day 2: ZERO receipts -> MUST remain in denominator as $0.00 session
    # Day 3: stale quote (> 30s after completed_at_s=102.0) -> MUST be skipped
    p3 = _make_prop("d3", dates[2], "NVDA", "SEMIS", 1, 0.85, obs_s=100.0, comp_s=102.0)
    # Day 4: valid SHORT with post-entry opposite peer flip -> exits at PEER_FLIP
    p4 = _make_prop(
        "d4", dates[3], "NVDA", "SEMIS", -1, 0.85, obs_s=100.0, comp_s=102.0, entry_px=100.0, stop_px=101.0, tgt_px=99.0
    )
    p4_flip = _make_prop("d4_flip", dates[3], "AMD", "SEMIS", 1, 0.95, obs_s=108.0, comp_s=110.0)

    def _qb(ts: float, bid: float, ask: float, bsz: float = 500.0, asz: float = 500.0) -> QuoteBucket5s:
        return QuoteBucket5s(ts, bid, ask, bid, ask, bsz, asz, 1.0, 0.0)

    quotes: dict[tuple[str, str], dict[float, QuoteBucket5s]] = {
        (dates[0], "NVDA"): {
            95.0: _qb(95.0, 99.90, 100.00, 100.0, 100.0),
            105.0: _qb(105.0, 99.95, 100.00, 100.0, 15.0),  # displayed ask size = 15!
            110.0: _qb(110.0, 102.00, 102.05, 100.0, 100.0),  # hits 1.5x tgt (101.52)
            500.0: _qb(500.0, 102.00, 102.05, 100.0, 100.0),
        },
        (dates[2], "NVDA"): {
            90.0: _qb(90.0, 99.95, 100.00),  # before comp_s=102.0 -> ignored
            140.0: _qb(140.0, 99.95, 100.00),  # 38s late > 30s -> skipped
        },
        (dates[3], "NVDA"): {
            105.0: _qb(105.0, 100.00, 100.05, 50.0, 50.0),
            115.0: _qb(115.0, 99.80, 99.85, 50.0, 50.0),  # after flip comp_s=110.0
            500.0: _qb(500.0, 99.50, 99.55, 50.0, 50.0),
        },
    }
    trades: dict[tuple[str, str], dict[float, TradeBucket5s]] = {}

    res = run_quote_level_replay(
        dates,
        {dates[0]: [p1], dates[1]: [], dates[2]: [p3], dates[3]: [p4]},
        {dates[0]: [p1], dates[1]: [], dates[2]: [p3], dates[3]: [p4, p4_flip]},
        quotes,
        trades,
        lambda _d, _t: 1.0,
        enable_breadth_gate=False,
        enable_breadth_flip_exit=False,
        enable_flow_gate=False,
        peer_flip_score_threshold=-0.30,
        slippage_bps_per_side=0.0,
    )

    assert res.dates == tuple(dates)
    assert res.zero_receipt_dates == (dates[1],)
    assert res.daily_pnl[dates[1]] == 0.0
    assert res.daily_pnl[dates[2]] == 0.0
    assert len(res.trades) == 2
    assert res.trades[0].shares == 15
    assert res.trades[0].exit_reason == "TGT"
    assert res.trades[1].exit_reason == "PEER_FLIP"
    assert res.trades[1].borrow_cost_usd > 0.0
    assert np.isclose(res.mean_daily_usd, sum(res.daily_pnl.values()) / 4.0)


def test_verdict_fail_closed_when_ci_includes_zero_or_brier_degrades() -> None:
    # Passes every single gate -> PROMOTE_READY
    assert (
        determine_verdict(
            panel_a_best_ci95_low_usd=10.0,
            panel_b_best_ci95_low_usd=5.0,
            panel_a_5bp_mean_usd=50.0,
            panel_b_5bp_mean_usd=20.0,
            brier_improved=True,
            loso_min_usd=5.0,
            cscv_pbo=0.20,
        )
        == "PROMOTE_READY"
    )
    # CI spans zero on Panel A -> NO_PROMOTION
    assert (
        determine_verdict(
            panel_a_best_ci95_low_usd=-1.0,
            panel_b_best_ci95_low_usd=5.0,
            panel_a_5bp_mean_usd=50.0,
            panel_b_5bp_mean_usd=20.0,
            brier_improved=True,
            loso_min_usd=5.0,
            cscv_pbo=0.20,
        )
        == "NO_PROMOTION"
    )
    # OOS Brier did not improve -> NO_PROMOTION
    assert (
        determine_verdict(
            panel_a_best_ci95_low_usd=10.0,
            panel_b_best_ci95_low_usd=5.0,
            panel_a_5bp_mean_usd=50.0,
            panel_b_5bp_mean_usd=20.0,
            brier_improved=False,
            loso_min_usd=5.0,
            cscv_pbo=0.20,
        )
        == "NO_PROMOTION"
    )
