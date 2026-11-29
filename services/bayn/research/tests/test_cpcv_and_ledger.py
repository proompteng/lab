"""Determinism and validation tests for CPCV, PBO, DSR, cost surface, and experiment ledger."""

from __future__ import annotations

import itertools
from pathlib import Path

import numpy as np
import pytest

from bayn_research.experiments import (
    DEFAULT_LEDGER_PATH,
    REQUIRED_LEDGER_FIELDS,
    ExperimentRecord,
    LedgerValidationError,
    load_ledger,
    record_experiment,
    verify_ledger,
)
from bayn_research.validation import (
    DEFAULT_COST_SURFACE_BPS,
    baseline_attribution,
    compute_pbo,
    deflated_sharpe_ratio,
    evaluate_cpcv,
    generate_cpcv_splits,
    simulate_cost_surface,
)


def test_cpcv_k6_splits_prevent_train_test_leakage_within_purge_and_embargo() -> None:
    purge = 20
    embargo = 5
    splits = generate_cpcv_splits(
        n_sessions=300,
        n_groups=6,
        k_test_groups=2,
        purge_sessions=purge,
        embargo_sessions=embargo,
    )
    assert len(splits) == 15  # C(6, 2)

    for sp in splits:
        tr = set(sp.train_indices.tolist())
        te = set(sp.test_indices.tolist())
        assert tr.isdisjoint(te)
        assert tr.isdisjoint(set(sp.purged_indices.tolist()))
        assert tr.isdisjoint(set(sp.embargoed_indices.tolist()))
        for t in te:
            for i in tr:
                if i < t:
                    assert t - i > purge
                else:
                    assert i - t > embargo


def test_pbo_and_dsr_are_deterministic_and_calibrated() -> None:
    # Case 1: train winner is always the OOS winner -> PBO == 0.0
    train_good = np.array([[2.0, 0.5, -0.5], [1.8, 0.3, -0.2], [2.2, 0.1, -0.4]])
    test_good = np.array([[1.7, 0.4, -0.3], [1.9, 0.2, -0.1], [2.0, 0.0, -0.5]])
    pbo_good_1 = compute_pbo(train_good, test_good, candidate_ids=("A", "B", "C"))
    pbo_good_2 = compute_pbo(train_good, test_good, candidate_ids=("A", "B", "C"))
    assert pbo_good_1.pbo == 0.0
    assert pbo_good_1 == pbo_good_2

    # Case 2: train winner is always worst OOS -> PBO == 1.0
    test_overfit = np.array([[-1.0, 0.4, 1.2], [-0.9, 0.2, 1.5], [-1.2, 0.1, 1.1]])
    pbo_bad = compute_pbo(train_good, test_overfit, candidate_ids=("A", "B", "C"))
    assert pbo_bad.pbo == 1.0

    # DSR is deterministic and strictly decays with N trials tested
    rng = np.random.default_rng(42)
    daily = 0.0011 + 0.01 * rng.standard_normal(400)
    dsr_a, sr0_a = deflated_sharpe_ratio(daily, trials_tested=50, trial_daily_sharpe_std=0.03)
    dsr_b, sr0_b = deflated_sharpe_ratio(daily, trials_tested=50, trial_daily_sharpe_std=0.03)
    assert dsr_a == dsr_b and sr0_a == sr0_b
    assert dsr_a is not None
    dsr_more, _ = deflated_sharpe_ratio(daily, trials_tested=5_000, trial_daily_sharpe_std=0.03)
    assert dsr_more is not None and dsr_more < dsr_a


def test_cost_surface_2_5_10_15_25_and_short_borrow_drag_are_monotone() -> None:
    rng = np.random.default_rng(11)
    t_len, a_len = 180, 4
    rets = 0.0004 + 0.01 * rng.standard_normal((t_len, a_len))
    # Alternating long/short dollar-neutral target weights rebalanced every 5 days
    targets = np.zeros((2, t_len, a_len), dtype=np.float64)
    reb = np.zeros((2, t_len), dtype=bool)
    for t in range(0, t_len, 5):
        reb[:, t] = True
        sign = 1.0 if (t // 5) % 2 == 0 else -1.0
        targets[0, t] = [0.5 * sign, -0.5 * sign, 0.0, 0.0]
        targets[1, t] = [0.25 * sign, 0.25 * sign, -0.25 * sign, -0.25 * sign]

    res_borrow = simulate_cost_surface(
        targets,
        reb,
        rets,
        cost_bps=DEFAULT_COST_SURFACE_BPS,
        short_borrow_annual_rate=0.02,
    )
    res_zero_borrow = simulate_cost_surface(
        targets,
        reb,
        rets,
        cost_bps=DEFAULT_COST_SURFACE_BPS,
        short_borrow_annual_rate=0.0,
    )

    assert res_borrow.cost_bps == (2, 5, 10, 15, 25)
    cagrs = [res_borrow.metrics_by_cost[0][str(bp)]["cagr"] for bp in DEFAULT_COST_SURFACE_BPS]
    assert all(c is not None for c in cagrs)
    for earlier, later in itertools.pairwise(cagrs):
        assert earlier is not None and later is not None
        assert later < earlier

    # Short borrow drag strictly reduces CAGR on short-holding books
    cagr_with_borrow = res_borrow.metrics_by_cost[0]["5"]["cagr"]
    cagr_no_borrow = res_zero_borrow.metrics_by_cost[0]["5"]["cagr"]
    assert cagr_with_borrow is not None and cagr_no_borrow is not None
    assert cagr_with_borrow < cagr_no_borrow

    # End-to-end CPCV + baseline attribution vs B0 / Macro V3 / F4 / O1
    baselines = {
        "B0": 0.0003 + 0.007 * rng.standard_normal(t_len),
        "Macro V3": 0.00035 + 0.004 * rng.standard_normal(t_len),
        "F4": 0.0003 + 0.005 * rng.standard_normal(t_len),
        "O1": 0.00025 + 0.0055 * rng.standard_normal(t_len),
    }
    report_1 = evaluate_cpcv(
        res_borrow.net_returns,
        res_borrow.daily_turnover,
        cost_bps=DEFAULT_COST_SURFACE_BPS,
        n_groups=6,
        k_test_groups=2,
        purge_sessions=10,
        embargo_sessions=3,
        candidate_ids=("ls-pair", "ls-quad"),
        baselines=baselines,
        daily_short_notional=res_borrow.daily_short_notional,
        short_borrow_annual_rate=res_borrow.short_borrow_annual_rate,
    )
    report_2 = evaluate_cpcv(
        res_borrow.net_returns,
        res_borrow.daily_turnover,
        cost_bps=DEFAULT_COST_SURFACE_BPS,
        n_groups=6,
        k_test_groups=2,
        purge_sessions=10,
        embargo_sessions=3,
        candidate_ids=("ls-pair", "ls-quad"),
        baselines=baselines,
        daily_short_notional=res_borrow.daily_short_notional,
        short_borrow_annual_rate=res_borrow.short_borrow_annual_rate,
    )
    assert report_1 == report_2
    assert report_1["nSplits"] == 15
    assert set(report_1["candidates"][0]["baselines"]["correlations"].keys()) == {"B0", "Macro V3", "F4", "O1"}

    # Short-borrow drag forwarded to CPCV cost summary MUST match simulate_cost_surface()
    for m_idx in range(2):
        for bp in DEFAULT_COST_SURFACE_BPS:
            sim_drag = res_borrow.metrics_by_cost[m_idx][str(bp)]["annualShortBorrowDrag"]
            cpcv_drag = report_1["candidates"][m_idx]["costSurface"][str(bp)]["annualShortBorrowDrag"]
            assert sim_drag is not None and sim_drag > 0.0
            assert cpcv_drag == pytest.approx(sim_drag)

    # Omitting borrow metadata reports unavailable (None) rather than falsely claiming 0.0 drag
    report_no_meta = evaluate_cpcv(
        res_borrow.net_returns,
        res_borrow.daily_turnover,
        cost_bps=DEFAULT_COST_SURFACE_BPS,
        n_groups=6,
        k_test_groups=2,
        purge_sessions=10,
        embargo_sessions=3,
        candidate_ids=("ls-pair", "ls-quad"),
    )
    assert report_no_meta["candidates"][0]["costSurface"]["5"]["annualShortBorrowDrag"] is None

    # Explicit zero borrow rate reports 0.0 drag; incomplete borrow metadata raises ValueError
    report_zero_rate = evaluate_cpcv(
        res_zero_borrow.net_returns,
        res_zero_borrow.daily_turnover,
        cost_bps=DEFAULT_COST_SURFACE_BPS,
        n_groups=6,
        k_test_groups=2,
        purge_sessions=10,
        embargo_sessions=3,
        short_borrow_annual_rate=0.0,
    )
    assert report_zero_rate["candidates"][0]["costSurface"]["5"]["annualShortBorrowDrag"] == 0.0

    with pytest.raises(ValueError, match="short_borrow_annual_rate"):
        evaluate_cpcv(
            res_borrow.net_returns,
            res_borrow.daily_turnover,
            cost_bps=DEFAULT_COST_SURFACE_BPS,
            daily_short_notional=res_borrow.daily_short_notional,
        )
    with pytest.raises(ValueError, match="daily_short_notional"):
        evaluate_cpcv(
            res_borrow.net_returns,
            res_borrow.daily_turnover,
            cost_bps=DEFAULT_COST_SURFACE_BPS,
            short_borrow_annual_rate=0.02,
        )

    # Correlation attribution prefers orthogonal candidate over a Macro V3 clone
    ortho = 0.0005 + 0.006 * rng.standard_normal(t_len)
    attr_clone = baseline_attribution(baselines["Macro V3"], baselines)
    attr_ortho = baseline_attribution(ortho, baselines)
    assert attr_clone["correlationPenalty"] > attr_ortho["correlationPenalty"]
    assert attr_ortho["marginalPortfolioSharpe"] > attr_clone["marginalPortfolioSharpe"]


def test_seeded_experiment_ledger_verifies_institutional_memory() -> None:
    records = verify_ledger(DEFAULT_LEDGER_PATH)
    by_id = {rec.experiment_id: rec for rec in records}
    assert {"ALPHA-5A", "ALPHA-5B", "ALPHA-6", "ALPHA-7", "ALPHA-8"}.issubset(by_id.keys())
    assert by_id["ALPHA-5A"].verdict == "PROMOTED"
    assert by_id["ALPHA-5B"].verdict == "PROMOTED"
    assert by_id["ALPHA-6"].verdict == "NO_PROMOTION"
    assert by_id["ALPHA-7"].verdict == "NO_PROMOTION"
    assert by_id["ALPHA-8"].verdict == "NO_PROMOTION"

    # Provenance invariants: never mislabel Holdout DSR as dev_dsr or F4/sleeve corr as corr_vs_macro_v3
    assert by_id["ALPHA-5A"].dev_cpcv_pbo is None
    assert by_id["ALPHA-5A"].dev_dsr is None
    assert by_id["ALPHA-5A"].corr_vs_b0 is None
    assert by_id["ALPHA-5A"].corr_vs_macro_v3 == pytest.approx(1.0)

    assert by_id["ALPHA-6"].dev_cpcv_pbo is None
    assert by_id["ALPHA-6"].dev_dsr is None
    assert by_id["ALPHA-6"].corr_vs_b0 == pytest.approx(0.0764)
    assert by_id["ALPHA-6"].corr_vs_macro_v3 is None
    assert by_id["ALPHA-6"].holdout_cost_surface["10bp"]["b_long_21_holdout_dsr"] == pytest.approx(0.77207)
    assert by_id["ALPHA-6"].holdout_cost_surface["10bp"]["b_long_21_holdout_corr_vs_f4"] == pytest.approx(0.6465)

    assert by_id["ALPHA-7"].dev_cpcv_pbo is None
    assert by_id["ALPHA-7"].dev_dsr is None
    assert by_id["ALPHA-7"].corr_vs_b0 is None
    assert by_id["ALPHA-7"].corr_vs_macro_v3 is None
    assert by_id["ALPHA-7"].holdout_cost_surface["10bp"]["quality_plus_etf_holdout_dsr"] == pytest.approx(0.078)
    assert by_id["ALPHA-7"].holdout_cost_surface["10bp"]["equity_vs_etf_sleeve_holdout_corr"] == pytest.approx(0.4675)

    assert by_id["ALPHA-8"].dev_cpcv_pbo is None
    assert by_id["ALPHA-8"].dev_dsr is None
    assert by_id["ALPHA-8"].corr_vs_b0 == pytest.approx(-0.013)
    assert by_id["ALPHA-8"].corr_vs_macro_v3 is None
    assert by_id["ALPHA-8"].holdout_cost_surface["5bp"]["h4_holdout_dsr"] == pytest.approx(0.06156)
    assert by_id["ALPHA-8"].holdout_cost_surface["10bp"]["h4_holdout_corr_vs_f4"] == pytest.approx(0.339)

    for rec in records:
        as_dict = rec.to_dict()
        for field in REQUIRED_LEDGER_FIELDS:
            assert field in as_dict


def test_experiment_ledger_round_trip_and_strict_schema_enforcement(tmp_path: Path) -> None:
    ledger_file = tmp_path / "ledger.jsonl"
    valid_payload = {
        "experiment_id": "ALPHA-9-PCA-STATARB",
        "date": "2026-11-28",
        "git_commit": "52c89aed93192d3d7a38c734be955bfd6eff23d2",
        "compute_target": "colab-h100",
        "hypothesis": "Causal 60d rolling PCA residual mean reversion with GP turnover penalty.",
        "universe": ["SPY", "QQQ", "SMH", "XLK", "XLF"],
        "dev_cpcv_pbo": 0.22,
        "dev_dsr": 0.91,
        "holdout_cost_surface": {
            "2bp": {"cagr": 0.095, "sharpe": 1.32},
            "5bp": {"cagr": 0.081, "sharpe": 1.15},
            "10bp": {"cagr": 0.058, "sharpe": 0.84},
        },
        "corr_vs_b0": 0.04,
        "corr_vs_macro_v3": 0.11,
        "verdict": "NO_PROMOTION",
        "artifact_sha256": "f" * 64,
    }

    written = record_experiment(valid_payload, ledger_path=ledger_file)
    assert isinstance(written, ExperimentRecord)
    loaded = verify_ledger(ledger_file)
    assert loaded == [written]
    assert load_ledger(ledger_file) == [written]

    # Append-only uniqueness: duplicate experiment_id MUST raise
    with pytest.raises(LedgerValidationError, match="Duplicate experiment_id"):
        record_experiment(valid_payload, ledger_path=ledger_file)

    # Invalid verdict MUST raise
    bad_verdict = {**valid_payload, "experiment_id": "ALPHA-BAD-1", "verdict": "MAYBE"}
    with pytest.raises(LedgerValidationError, match="verdict"):
        record_experiment(bad_verdict, ledger_path=ledger_file)

    # Missing required field MUST raise
    missing_field = dict(valid_payload)
    missing_field["experiment_id"] = "ALPHA-BAD-2"
    del missing_field["artifact_sha256"]
    with pytest.raises(LedgerValidationError, match="missing required fields"):
        record_experiment(missing_field, ledger_path=ledger_file)

    # Out-of-bounds PBO or bad SHA-256 MUST raise
    with pytest.raises(LedgerValidationError, match="dev_cpcv_pbo"):
        record_experiment(
            {**valid_payload, "experiment_id": "ALPHA-BAD-3", "dev_cpcv_pbo": 1.2},
            ledger_path=ledger_file,
        )
    with pytest.raises(LedgerValidationError, match="artifact_sha256"):
        record_experiment(
            {**valid_payload, "experiment_id": "ALPHA-BAD-4", "artifact_sha256": "not-a-sha"},
            ledger_path=ledger_file,
        )


def test_record_experiment_preserves_boundary_without_trailing_newline(tmp_path: Path) -> None:
    ledger_file = tmp_path / "unterminated.jsonl"
    first = ExperimentRecord(
        experiment_id="ALPHA-BOUNDARY-1",
        date="2026-11-28",
        git_commit="52c89aed93192d3d7a38c734be955bfd6eff23d2",
        compute_target="galactic-cpu",
        hypothesis="First valid record without a trailing newline.",
        universe=("SPY", "QQQ"),
        dev_cpcv_pbo=0.2,
        dev_dsr=0.85,
        holdout_cost_surface={"5bp": {"sharpe": 1.1}},
        corr_vs_b0=0.05,
        corr_vs_macro_v3=0.1,
        verdict="NO_PROMOTION",
        artifact_sha256="a" * 64,
    )
    # Write canonical JSON without a trailing newline
    ledger_file.write_text(first.to_canonical_json(), encoding="utf-8")
    assert verify_ledger(ledger_file) == [first]

    second_payload = {
        **first.to_dict(),
        "experiment_id": "ALPHA-BOUNDARY-2",
        "artifact_sha256": "b" * 64,
    }
    second = record_experiment(second_payload, ledger_path=ledger_file)
    assert verify_ledger(ledger_file) == [first, second]
    raw_text = ledger_file.read_text(encoding="utf-8")
    assert raw_text.endswith("\n")
    assert raw_text.splitlines() == [first.to_canonical_json(), second.to_canonical_json()]


def test_record_experiment_serializes_concurrent_duplicate_writes(tmp_path: Path) -> None:
    from concurrent.futures import ThreadPoolExecutor

    ledger_file = tmp_path / "concurrent.jsonl"
    payload = {
        "experiment_id": "ALPHA-RACE-1",
        "date": "2026-11-28",
        "git_commit": "52c89aed93192d3d7a38c734be955bfd6eff23d2",
        "compute_target": "galactic-cpu",
        "hypothesis": "Concurrent duplicate writes must serialize under one lock.",
        "universe": ["SPY", "QQQ"],
        "dev_cpcv_pbo": 0.2,
        "dev_dsr": 0.85,
        "holdout_cost_surface": {"5bp": {"sharpe": 1.1}},
        "corr_vs_b0": 0.05,
        "corr_vs_macro_v3": 0.1,
        "verdict": "NO_PROMOTION",
        "artifact_sha256": "c" * 64,
    }

    def attempt(_: int) -> str:
        try:
            record_experiment(payload, ledger_path=ledger_file)
            return "ok"
        except LedgerValidationError:
            return "dup"

    with ThreadPoolExecutor(max_workers=8) as pool:
        outcomes = list(pool.map(attempt, range(8)))

    assert outcomes.count("ok") == 1
    assert outcomes.count("dup") == 7
    records = verify_ledger(ledger_file)
    assert len(records) == 1
    assert records[0].experiment_id == "ALPHA-RACE-1"
