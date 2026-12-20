"""Unit and adversarial tests for causal SIP quote-based entry calibration."""

from __future__ import annotations

import gzip
import json
from pathlib import Path

import pytest

from bayn_research.jev.quote_entry_calibration import (
    ALLOWED_SIP_QUOTE_CONDITIONS,
    BOOK_AGE_PRIMARY_NS,
    NS_PER_MS,
    NS_PER_SEC,
    BookStatus,
    ObservedTrip,
    QuoteBook,
    SelectedDecision,
    compute_q4_2026_session_fees_micros,
    load_observed_tape,
    load_quote_snippets,
    load_selected_decisions,
    main,
    match_at_arrival,
    match_bounded_search,
    parse_iso_utc_ns,
    run_study,
    sha256_file,
    write_verified_text,
)

# 2026-12-15T15:00:00Z (> 2**53 ns so float64 loses exact nanosecond precision)
BASE_ISO = "2026-12-15T15:00:00Z"
BASE_NS = parse_iso_utc_ns(BASE_ISO)


def _make_decision(
    *,
    session: str = "2026-12-15",
    decided: str = BASE_ISO,
    symbol: str = "AAPL",
    side: str = "LONG",
    shares: int = 50,
    limit_micros: int = 200_000_000,
    stop_micros: int = 199_000_000,
    stop_limit_micros: int = 198_900_000,
    target_micros: int = 200_300_000,
    setup: str = "SUPPORT_RECOVERY",
) -> SelectedDecision:
    return SelectedDecision(
        session=session,
        decided=decided,
        decided_ns=parse_iso_utc_ns(decided),
        symbol=symbol,
        side=side,
        shares=shares,
        limit_micros=limit_micros,
        stop_micros=stop_micros,
        stop_limit_micros=stop_limit_micros,
        target_micros=target_micros,
        setup=setup,
        modeled_gain_micros=15_000_000,
        modeled_loss_micros=50_000_000,
    )


def _write_synthetic_bundle(
    tmp_path: Path,
    *,
    selected_rows: list[dict],
    observed_obj: dict,
    snippet_rows: list[dict],
    gzip_snippets: bool = True,
) -> tuple[Path, Path, Path]:
    sel_path = tmp_path / "selected.json"
    obs_path = tmp_path / "observed.json"
    snip_path = tmp_path / ("snippets.ndjson.gz" if gzip_snippets else "snippets.ndjson")
    sel_path.write_text(json.dumps(selected_rows), encoding="utf-8")
    obs_path.write_text(json.dumps(observed_obj), encoding="utf-8")
    payload = "\n".join(json.dumps(r) for r in snippet_rows) + "\n"
    if gzip_snippets:
        with gzip.open(snip_path, "wt", encoding="utf-8") as handle:
            handle.write(payload)
    else:
        snip_path.write_text(payload, encoding="utf-8")
    return sel_path, obs_path, snip_path


def test_parse_iso_utc_ns_exact_precision_and_offsets():
    t0 = parse_iso_utc_ns("2026-12-15T15:00:00Z")
    t1 = parse_iso_utc_ns("2026-12-15T15:00:00.000000001Z")
    t_plus = parse_iso_utc_ns("2026-12-15T15:00:00+00:00")
    t_off = parse_iso_utc_ns("2026-12-15T10:00:00.123456789-05:00")
    t_ms = parse_iso_utc_ns("2026-12-15T15:00:00.5Z")

    assert t0 > 2**53
    assert t1 - t0 == 1
    assert t_plus == t0
    assert t_off == t0 + 123_456_789
    assert t_ms == t0 + 500_000_000

    for bad in ("2026-12-15", "2026-12-15 15:00:00Z", "2026-12-15T25:00:00Z", "2026-02-30T10:00:00Z", 123):
        with pytest.raises(ValueError):
            parse_iso_utc_ns(bad)  # type: ignore[arg-type]


def test_q4_2026_fee_parity_long_and_short():
    # LONG: sell notional is exit_micros; SHORT: sell notional is entry_micros.
    t_long = ObservedTrip(
        symbol="AAPL",
        side="LONG",
        decided="2026-12-15T15:00:00Z",
        decided_ns=BASE_NS,
        placed="2026-12-15T15:00:00.050Z",
        placed_ns=BASE_NS + 50 * NS_PER_MS,
        first_fill_at="2026-12-15T15:00:02Z",
        first_fill_ns=BASE_NS + 2 * NS_PER_SEC,
        last_entry_at="2026-12-15T15:00:02Z",
        last_entry_ns=BASE_NS + 2 * NS_PER_SEC,
        first_exit_at="2026-12-15T15:10:00Z",
        first_exit_ns=BASE_NS + 600 * NS_PER_SEC,
        last_exit_at="2026-12-15T15:10:00Z",
        last_exit_ns=BASE_NS + 600 * NS_PER_SEC,
        shares=100,
        entry_micros=10_000_000_000,  # $10,000
        exit_micros=10_050_000_000,  # $10,050 (sell)
        plan_reward_micros=None,
        plan_risk_micros=None,
    )
    t_short = ObservedTrip(
        symbol="MSFT",
        side="SHORT",
        decided="2026-12-15T16:00:00Z",
        decided_ns=BASE_NS + 3600 * NS_PER_SEC,
        placed="2026-12-15T16:00:00.050Z",
        placed_ns=BASE_NS + 3600 * NS_PER_SEC + 50 * NS_PER_MS,
        first_fill_at="2026-12-15T16:00:02Z",
        first_fill_ns=BASE_NS + 3602 * NS_PER_SEC,
        last_entry_at="2026-12-15T16:00:02Z",
        last_entry_ns=BASE_NS + 3602 * NS_PER_SEC,
        first_exit_at="2026-12-15T16:10:00Z",
        first_exit_ns=BASE_NS + 4200 * NS_PER_SEC,
        last_exit_at="2026-12-15T16:10:00Z",
        last_exit_ns=BASE_NS + 4200 * NS_PER_SEC,
        shares=50,
        entry_micros=20_000_000_000,  # $20,000 (sell)
        exit_micros=19_900_000_000,  # $19,900
        plan_reward_micros=None,
        plan_risk_micros=None,
    )
    fees = compute_q4_2026_session_fees_micros([t_long, t_short])
    # Sell notional = $30,050 -> SEC = 30,050 * 0.206e-4 = $0.61903 -> ceil $0.62 = 620,000
    # Total shares = 2*(100+50) = 300 -> CAT = 300 * 3e-6 = $0.0009 -> ceil $0.01 = 10,000
    # TAF = 0 -> Total = $0.63 = 630,000
    assert fees == {"2026-12-15": 630_000}


def test_top_of_book_genuine_shares_and_side_limit():
    dec_long = _make_decision(side="LONG", shares=55, limit_micros=200_000_000)
    dec_short = _make_decision(side="SHORT", shares=55, limit_micros=199_980_000)

    # Exact 55 shares on ask and 54 shares on bid (shares_per_unit=1, post-Nov-2025).
    book = QuoteBook.from_raw_quotes(
        [(BASE_NS, 199_980_000, 200_000_000, 54, 55, ("R",))],
        allowed_conditions=ALLOWED_SIP_QUOTE_CONDITIONS,
    )
    r_long = match_at_arrival(book, dec_long, BASE_NS)
    assert r_long.opportunity_matched is True
    assert r_long.executable_matched is True
    assert r_long.executable_price_micros == 200_000_000
    assert r_long.executable_available_shares == 55

    r_short = match_at_arrival(book, dec_short, BASE_NS)
    assert r_short.opportunity_matched is True
    assert r_short.executable_matched is False
    assert r_short.executable_status == BookStatus.DEPTH
    assert r_short.miss_category == "DEPTH_ONLY"
    assert r_short.executable_available_shares == 54


def test_book_rejections_stale_crossed_locked_nonpos_ambiguous_and_condition_invalidation():
    dec = _make_decision(side="LONG", shares=10, limit_micros=200_000_000)

    # Stale quote (> 2s) is rejected and not reused
    stale_book = QuoteBook.from_raw_quotes([(BASE_NS - 2 * NS_PER_SEC - 1, 199_990_000, 200_000_000, 100, 100, ("R",))])
    r_stale = match_at_arrival(stale_book, dec, BASE_NS, max_age_ns=BOOK_AGE_PRIMARY_NS)
    assert r_stale.executable_status == BookStatus.STALE
    assert r_stale.executable_matched is False

    # Crossed, locked, nonpositive sub-reasons
    for row, expected in [
        ((BASE_NS, 200_010_000, 200_000_000, 100, 100, ("R",)), BookStatus.INVALID_CROSSED),
        ((BASE_NS, 200_000_000, 200_000_000, 100, 100, ("R",)), BookStatus.INVALID_LOCKED),
        ((BASE_NS, 199_990_000, 200_000_000, 100, 0, ("R",)), BookStatus.INVALID_NONPOSITIVE),
    ]:
        res = match_at_arrival(QuoteBook.from_raw_quotes([row]), dec, BASE_NS)
        assert res.executable_status == expected
        assert res.opportunity_status == expected

    # Condition-invalid quote supersedes an earlier valid quote (never falls back to stale valid liquidity!)
    for bad_cond in (("N",), ("A",), ("B",), ()):
        book_cond = QuoteBook.from_raw_quotes(
            [
                (BASE_NS - 10 * NS_PER_MS, 199_990_000, 200_000_000, 100, 100, ("R",)),
                (BASE_NS, 199_990_000, 200_000_000, 100, 100, bad_cond),
            ]
        )
        res_cond = match_at_arrival(book_cond, dec, BASE_NS)
        assert res_cond.executable_status == BookStatus.CONDITION_INVALID
        assert res_cond.executable_matched is False
        assert res_cond.opportunity_matched is False

    # Same-timestamp valid vs condition-invalid conflict => AMBIGUOUS
    book_ambig_cond = QuoteBook.from_raw_quotes(
        [
            (BASE_NS, 199_990_000, 200_000_000, 100, 100, ("R",)),
            (BASE_NS, 199_990_000, 200_000_000, 100, 100, ("N",)),
        ]
    )
    res_ambig_cond = match_at_arrival(book_ambig_cond, dec, BASE_NS)
    assert res_ambig_cond.executable_status == BookStatus.AMBIGUOUS

    # Same-timestamp zero-vs-zero valid vs condition-invalid conflict => AMBIGUOUS
    book_ambig_zero = QuoteBook.from_raw_quotes(
        [
            (BASE_NS, 0, 0, 0, 0, ("R",)),
            (BASE_NS, 0, 0, 0, 0, ("N",)),
        ]
    )
    assert match_at_arrival(book_ambig_zero, dec, BASE_NS).executable_status == BookStatus.AMBIGUOUS


def test_stale_displayed_quantity_anti_reuse_and_no_summing():
    dec1 = _make_decision(side="LONG", shares=60, limit_micros=200_000_000)
    dec2 = _make_decision(decided="2026-12-15T15:00:00.050Z", side="LONG", shares=60, limit_micros=200_000_000)

    # Repeated bid-side updates with thin ask=40 must NEVER sum to 120!
    book_thin = QuoteBook.from_raw_quotes(
        [
            (BASE_NS, 199_980_000, 200_000_000, 100, 40, ("R",)),
            (BASE_NS + 10 * NS_PER_MS, 199_981_000, 200_000_000, 100, 40, ("R",)),
            (BASE_NS + 20 * NS_PER_MS, 199_982_000, 200_000_000, 100, 40, ("R",)),
        ]
    )
    res_thin = match_bounded_search(book_thin, dec1, BASE_NS, BASE_NS + 5 * NS_PER_SEC)
    assert res_thin.opportunity_matched is True
    assert res_thin.executable_matched is False
    assert res_thin.executable_status == BookStatus.DEPTH

    # Two decisions hitting the exact same (symbol, side, quote_ns) with 100 shares displayed:
    # first takes 60, leaving 40 -> second must be blocked with stale_quantity_reuse_blocked=True.
    book_shared = QuoteBook.from_raw_quotes([(BASE_NS, 199_980_000, 200_000_000, 100, 100, ("R",))])
    consumed: dict[tuple[str, str, int], int] = {}
    r1 = match_bounded_search(book_shared, dec1, BASE_NS, BASE_NS + 5 * NS_PER_SEC, consumed_map=consumed)
    r2 = match_bounded_search(
        book_shared, dec2, BASE_NS + 50 * NS_PER_MS, BASE_NS + 5 * NS_PER_SEC, consumed_map=consumed
    )
    assert r1.executable_matched is True
    assert r2.executable_matched is False
    assert r2.executable_status == BookStatus.DEPTH
    assert r2.stale_quantity_reuse_blocked is True
    assert r2.executable_remaining_shares == 40


def test_opportunity_vs_executable_limit_and_depth_distinction():
    dec = _make_decision(side="LONG", shares=100, limit_micros=200_000_000)
    # Ask above limit AND thin shares -> LIMIT_AND_DEPTH
    book_both = QuoteBook.from_raw_quotes([(BASE_NS, 199_990_000, 200_020_000, 100, 20, ("R",))])
    res_both = match_at_arrival(book_both, dec, BASE_NS)
    assert res_both.opportunity_status == BookStatus.LIMIT
    assert res_both.executable_status == BookStatus.DEPTH
    assert res_both.miss_category == "LIMIT_AND_DEPTH"

    # Ask above limit with plenty of shares -> LIMIT_ONLY
    book_lim = QuoteBook.from_raw_quotes([(BASE_NS, 199_990_000, 200_020_000, 100, 200, ("R",))])
    res_lim = match_at_arrival(book_lim, dec, BASE_NS)
    assert res_lim.opportunity_status == BookStatus.LIMIT
    assert res_lim.executable_status == BookStatus.LIMIT
    assert res_lim.miss_category == "LIMIT_ONLY"


def test_bounded_search_and_resting_limit_cap_sensitivity():
    dec = _make_decision(side="LONG", shares=100, limit_micros=200_000_000)
    arr_ns = BASE_NS + 100 * NS_PER_MS
    book = QuoteBook.from_raw_quotes(
        [
            # Non-marketable at arrival (+100ms)
            (BASE_NS, 199_990_000, 200_020_000, 200, 200, ("R",)),
            # Marketable touch at +500ms, thin depth (opportunity hits here)
            (BASE_NS + 500 * NS_PER_MS, 199_980_000, 199_990_000, 200, 40, ("R",)),
            # Full depth marketable at +2s (executable hits here, strictly before better +3s quote!)
            (BASE_NS + 2 * NS_PER_SEC, 199_970_000, 199_980_000, 200, 150, ("R",)),
            # Even better quote at +3s must NOT be chosen
            (BASE_NS + 3 * NS_PER_SEC, 199_900_000, 199_910_000, 500, 500, ("R",)),
        ]
    )
    res_touch = match_bounded_search(book, dec, arr_ns, BASE_NS + 60 * NS_PER_SEC - 1, resting_limit_cap=False)
    assert res_touch.opportunity_matched is True
    assert res_touch.opportunity_quote_ns == BASE_NS + 500 * NS_PER_MS
    assert res_touch.executable_matched is True
    assert res_touch.executable_quote_ns == BASE_NS + 2 * NS_PER_SEC
    assert res_touch.executable_price_micros == 199_980_000
    assert res_touch.resting_limit_cap_applied is False

    res_cap = match_bounded_search(book, dec, arr_ns, BASE_NS + 60 * NS_PER_SEC - 1, resting_limit_cap=True)
    assert res_cap.executable_matched is True
    assert res_cap.executable_quote_ns == BASE_NS + 2 * NS_PER_SEC
    assert res_cap.executable_raw_quote_price_micros == 199_980_000
    assert res_cap.executable_price_micros == 200_000_000
    assert res_cap.resting_limit_cap_applied is True


def test_end_to_end_synthetic_study_no_imputation_causality_and_cli_determinism(tmp_path: Path):
    d1_iso = "2026-12-15T15:00:00Z"
    d1_ns = parse_iso_utc_ns(d1_iso)
    d2_iso = "2026-12-16T15:00:00Z"
    d2_ns = parse_iso_utc_ns(d2_iso)
    d3_iso = "2026-12-17T15:00:00Z"
    d3_ns = parse_iso_utc_ns(d3_iso)

    selected_rows = [
        # Filled LONG (partial fill: 49 of 50 shares)
        {
            "session": "2026-12-15",
            "decided": d1_iso,
            "symbol": "AAPL",
            "side": "LONG",
            "shares": 50,
            "limitMicros": 200_000_000,
            "stopMicros": 199_000_000,
            "stopLimitMicros": 198_900_000,
            "targetMicros": 200_300_000,
            "setup": "SUPPORT_RECOVERY",
        },
        # Filled SHORT
        {
            "session": "2026-12-16",
            "decided": d2_iso,
            "symbol": "MSFT",
            "side": "SHORT",
            "shares": 25,
            "limitMicros": 400_000_000,
            "stopMicros": 402_000_000,
            "stopLimitMicros": 402_200_000,
            "targetMicros": 399_000_000,
            "setup": "RESISTANCE_REJECTION",
        },
        # Unfilled LONG that PASSES arrival quotes -> MUST NOT impute PnL!
        {
            "session": "2026-12-17",
            "decided": d3_iso,
            "symbol": "NVDA",
            "side": "LONG",
            "shares": 100,
            "limitMicros": 130_000_000,
            "stopMicros": 129_000_000,
            "stopLimitMicros": 128_900_000,
            "targetMicros": 130_500_000,
            "setup": "BASE_BREAKOUT",
        },
    ]

    # Exact Q4 2026 fees for d1 and d2
    t1 = ObservedTrip(
        "AAPL",
        "LONG",
        d1_iso,
        d1_ns,
        "2026-12-15T15:00:00.050Z",
        d1_ns + 50 * NS_PER_MS,
        "2026-12-15T15:00:02Z",
        d1_ns + 2 * NS_PER_SEC,
        "2026-12-15T15:00:03Z",
        d1_ns + 3 * NS_PER_SEC,
        "2026-12-15T15:10:00Z",
        d1_ns + 600 * NS_PER_SEC,
        "2026-12-15T15:10:00Z",
        d1_ns + 600 * NS_PER_SEC,
        49,
        49 * 199_990_000,
        49 * 200_250_000,
        None,
        None,
    )
    t2 = ObservedTrip(
        "MSFT",
        "SHORT",
        d2_iso,
        d2_ns,
        "2026-12-16T15:00:00.080Z",
        d2_ns + 80 * NS_PER_MS,
        "2026-12-16T15:00:02Z",
        d2_ns + 2 * NS_PER_SEC,
        "2026-12-16T15:00:02Z",
        d2_ns + 2 * NS_PER_SEC,
        "2026-12-16T15:05:00Z",
        d2_ns + 300 * NS_PER_SEC,
        "2026-12-16T15:05:00Z",
        d2_ns + 300 * NS_PER_SEC,
        25,
        25 * 400_010_000,
        25 * 399_500_000,
        None,
        None,
    )
    fees_by_day = compute_q4_2026_session_fees_micros([t1, t2])
    observed_obj = {
        "protocol": "bayn.jev.protocol.v49",
        "trips": [
            {
                "symbol": t.symbol,
                "side": t.side,
                "decided": t.decided,
                "placed": t.placed,
                "firstFillAt": t.first_fill_at,
                "lastEntryAt": t.last_entry_at,
                "firstExitAt": t.first_exit_at,
                "lastExitAt": t.last_exit_at,
                "shares": t.shares,
                "entryMicros": t.entry_micros,
                "exitMicros": t.exit_micros,
                "planRewardMicros": None,
                "planRiskMicros": None,
            }
            for t in (t1, t2)
        ],
        "feesMicrosByDay": fees_by_day,
    }
    snippet_rows = [
        {
            "symbol": "AAPL",
            "decided": d1_iso,
            "startNs": d1_ns - 2 * NS_PER_SEC,
            "endNs": d1_ns + 60 * NS_PER_SEC,
            "quotes": [
                [d1_ns - 10 * NS_PER_MS, 199_960_000, 199_970_000, 100, 100, ["R"]],
                [d1_ns + 50 * NS_PER_MS, 199_970_000, 199_980_000, 100, 100, ["R"]],
            ],
        },
        {
            "symbol": "MSFT",
            "decided": d2_iso,
            "startNs": d2_ns - 2 * NS_PER_SEC,
            "endNs": d2_ns + 60 * NS_PER_SEC,
            "quotes": [
                [d2_ns - 10 * NS_PER_MS, 400_020_000, 400_040_000, 100, 100, ["R"]],
                [d2_ns + 80 * NS_PER_MS, 400_020_000, 400_040_000, 100, 100, ["R"]],
            ],
        },
        {
            "symbol": "NVDA",
            "decided": d3_iso,
            "startNs": d3_ns - 2 * NS_PER_SEC,
            "endNs": d3_ns + 60 * NS_PER_SEC,
            "quotes": [
                [d3_ns - 10 * NS_PER_MS, 129_980_000, 129_990_000, 500, 500, ["R"]],
                [d3_ns + 50 * NS_PER_MS, 129_980_000, 129_990_000, 500, 500, ["R"]],
            ],
        },
    ]

    sel_path, obs_path, snip_path = _write_synthetic_bundle(
        tmp_path, selected_rows=selected_rows, observed_obj=observed_obj, snippet_rows=snippet_rows
    )
    out1 = tmp_path / "r1.json"
    md1 = tmp_path / "r1.md"
    out2 = tmp_path / "r2.json"
    md2 = tmp_path / "r2.md"

    rc1 = main(
        [
            "--selected",
            str(sel_path),
            "--observed",
            str(obs_path),
            "--snippets",
            str(snip_path),
            "--selected-sha256",
            sha256_file(sel_path),
            "--observed-sha256",
            sha256_file(obs_path),
            "--snippets-sha256",
            sha256_file(snip_path),
            "--output",
            str(out1),
            "--summary-md",
            str(md1),
            "--verify-causality",
        ]
    )
    rc2 = main(
        [
            "--selected",
            str(sel_path),
            "--observed",
            str(obs_path),
            "--snippets",
            str(snip_path),
            "--output",
            str(out2),
            "--summary-md",
            str(md2),
            "--verify-causality",
        ]
    )
    assert rc1 == 0
    assert rc2 == 0
    assert out1.read_bytes() == out2.read_bytes()
    assert md1.read_bytes() == md2.read_bytes()

    report = json.loads(out1.read_text(encoding="utf-8"))
    assert report["causality_verification"]["passed"] is True
    assert report["fee_reconciliation"]["all_days_exact_match"] is True

    # Check exact entry advantage signs:
    # LONG AAPL: actual 199.99 * 49, model@100ms 199.98 * 49 -> +$0.49 (model cheaper than actual)
    # SHORT MSFT: model@100ms 400.02 * 25, actual 400.01 * 25 -> +$0.25 (model sold higher than actual)
    # Total model entry advantage = +$0.74
    m100 = report["models"]["arrival_100ms"]
    assert m100["executable_entry_calibration"]["total_model_entry_advantage_micros"] == 740_000
    assert m100["imputed_pnl_count"] == 0
    assert m100["executable_confusion"]["tp"] == 2
    assert m100["executable_confusion"]["fp"] == 1

    # No-imputation check: NVDA unfilled passes executable_full_depth_100ms but contributes 0 PnL!
    scr = report["screens"]["screens"]["executable_full_depth_100ms"]
    assert scr["selected_passed"] == 3
    assert scr["observed_filled_passed"] == 2
    assert scr["unfilled_no_pnl_passed"] == 1
    assert scr["imputed_pnl_count"] == 0
    assert scr["daily"]["2026-12-17"]["trades"] == 0
    assert scr["daily"]["2026-12-17"]["gross_usd"] == 0.0
    assert scr["bootstrap_vs_baseline_daily_1bp"]["resamples"] == 27  # 3^3 exact bootstrap

    # Decomposition check on AAPL + MSFT:
    # AAPL drift (0ms 199.97 -> 100ms 199.98) * 49 = +$0.49; slip (199.98 -> 199.99) * 49 = +$0.49
    # MSFT drift (0ms 400.02 -> 100ms 400.02) * 25 = $0.00; slip (400.02 -> 400.01) * 25 = +$0.25
    decomp = report["entry_cost_decomposition"]
    assert decomp["observed_filled_count"] == 2
    assert decomp["paired_valid_0ms_and_100ms_filled_count"] == 2
    assert decomp["decision_0ms_to_100ms_drift_micros"] == 490_000
    assert decomp["arrival_100ms_to_actual_fill_slippage_micros"] == 740_000
    assert decomp["total_0ms_to_actual_fill_cost_micros"] == 1_230_000
    assert decomp["all_filled_actual_vs_limit_improvement_micros"] == 740_000
    assert decomp["partial_fill_count"] == 1
    assert decomp["partial_fill_unfilled_shares_total"] == 1

    # No hardcoded PR #17394 benchmark or fixed-cohort strings in synthetic report/summary
    assert "pr17394_ohlc_benchmark" not in report
    md_text = md1.read_text(encoding="utf-8")
    for forbidden in ("276.60", "261.53", "17394", "Dec 14", "164.886"):
        assert forbidden not in md_text
        assert forbidden not in out1.read_text(encoding="utf-8")
    assert "3 session(s) in input (2026-12-15..2026-12-17)" in report["limitations"][0]


def test_fail_closed_validation(tmp_path: Path):
    d1_iso = "2026-12-15T15:00:00Z"
    d1_ns = parse_iso_utc_ns(d1_iso)
    sel_rows = [
        {
            "session": "2026-12-15",
            "decided": d1_iso,
            "symbol": "AAPL",
            "side": "LONG",
            "shares": 10,
            "limitMicros": 200_000_000,
            "stopMicros": 199_000_000,
            "stopLimitMicros": 198_900_000,
            "targetMicros": 200_300_000,
            "setup": "SUPPORT_RECOVERY",
        }
    ]
    obs_ok = {"protocol": "bayn.jev.protocol.v49", "trips": [], "feesMicrosByDay": {}}
    snip_ok = [{"symbol": "AAPL", "decided": d1_iso, "startNs": d1_ns - 1, "endNs": d1_ns + 10, "quotes": []}]
    sel_p, obs_p, snip_p = _write_synthetic_bundle(
        tmp_path, selected_rows=sel_rows, observed_obj=obs_ok, snippet_rows=snip_ok, gzip_snippets=False
    )

    # SHA-256 mismatch
    with pytest.raises(ValueError, match="sha256 mismatch"):
        run_study(
            selected_path=sel_p,
            observed_path=obs_p,
            snippets_path=snip_p,
            selected_sha256="0" * 64,
        )

    sel, _ = load_selected_decisions(sel_p)

    # Unmatched observed trip
    obs_bad = tmp_path / "obs_bad.json"
    obs_bad.write_text(
        json.dumps(
            {
                "protocol": "bayn.jev.protocol.v49",
                "trips": [
                    {
                        "symbol": "TSLA",
                        "side": "LONG",
                        "decided": d1_iso,
                        "placed": d1_iso,
                        "firstFillAt": d1_iso,
                        "lastEntryAt": d1_iso,
                        "firstExitAt": d1_iso,
                        "lastExitAt": d1_iso,
                        "shares": 10,
                        "entryMicros": 1_000_000,
                        "exitMicros": 1_000_000,
                    }
                ],
                "feesMicrosByDay": {},
            }
        ),
        encoding="utf-8",
    )
    with pytest.raises(ValueError, match="unmatched"):
        load_observed_tape(obs_bad, sel)

    # Side mismatch
    obs_side = tmp_path / "obs_side.json"
    obs_side.write_text(
        json.dumps(
            {
                "protocol": "bayn.jev.protocol.v49",
                "trips": [
                    {
                        "symbol": "AAPL",
                        "side": "SHORT",
                        "decided": d1_iso,
                        "placed": d1_iso,
                        "firstFillAt": d1_iso,
                        "lastEntryAt": d1_iso,
                        "firstExitAt": d1_iso,
                        "lastExitAt": d1_iso,
                        "shares": 10,
                        "entryMicros": 1_000_000,
                        "exitMicros": 1_000_000,
                    }
                ],
                "feesMicrosByDay": {},
            }
        ),
        encoding="utf-8",
    )
    with pytest.raises(ValueError, match="side mismatch"):
        load_observed_tape(obs_side, sel)

    # Missing snippet
    snip_empty = tmp_path / "snip_empty.ndjson"
    snip_empty.write_text("", encoding="utf-8")
    with pytest.raises(ValueError, match="missing"):
        load_quote_snippets(snip_empty, sel)

    # Invalid snippet bounds (decided_ns >= endNs)
    snip_bounds = tmp_path / "snip_bounds.ndjson"
    snip_bounds.write_text(
        json.dumps({"symbol": "AAPL", "decided": d1_iso, "startNs": d1_ns - 10, "endNs": d1_ns, "quotes": []}) + "\n",
        encoding="utf-8",
    )
    with pytest.raises(ValueError, match="bounds invalid"):
        load_quote_snippets(snip_bounds, sel)

    # Duplicate snippet
    snip_dup = tmp_path / "snip_dup.ndjson"
    line = json.dumps({"symbol": "AAPL", "decided": d1_iso, "startNs": d1_ns - 1, "endNs": d1_ns + 10, "quotes": []})
    snip_dup.write_text(f"{line}\n{line}\n", encoding="utf-8")
    with pytest.raises(ValueError, match="duplicate snippet"):
        load_quote_snippets(snip_dup, sel)

    # Quote timestamp outside [startNs, endNs)
    snip_oob = tmp_path / "snip_oob.ndjson"
    snip_oob.write_text(
        json.dumps(
            {
                "symbol": "AAPL",
                "decided": d1_iso,
                "startNs": d1_ns - 10,
                "endNs": d1_ns + 10,
                "quotes": [[d1_ns + 10, 199_990_000, 200_000_000, 10, 10, ["R"]]],
            }
        )
        + "\n",
        encoding="utf-8",
    )
    with pytest.raises(ValueError, match="out of bounds"):
        load_quote_snippets(snip_oob, sel)

    # Observed shares > selected shares & inverted timestamps
    obs_over = tmp_path / "obs_over.json"
    obs_over.write_text(
        json.dumps(
            {
                "protocol": "bayn.jev.protocol.v49",
                "trips": [
                    {
                        "symbol": "AAPL",
                        "side": "LONG",
                        "decided": d1_iso,
                        "placed": d1_iso,
                        "firstFillAt": d1_iso,
                        "lastEntryAt": d1_iso,
                        "firstExitAt": d1_iso,
                        "lastExitAt": d1_iso,
                        "shares": 11,
                        "entryMicros": 1_000_000,
                        "exitMicros": 1_000_000,
                    }
                ],
                "feesMicrosByDay": {},
            }
        ),
        encoding="utf-8",
    )
    with pytest.raises(ValueError, match="exceed selected shares"):
        load_observed_tape(obs_over, sel)

    obs_time = tmp_path / "obs_time.json"
    obs_time.write_text(
        json.dumps(
            {
                "protocol": "bayn.jev.protocol.v49",
                "trips": [
                    {
                        "symbol": "AAPL",
                        "side": "LONG",
                        "decided": d1_iso,
                        "placed": "2026-12-15T14:59:59Z",
                        "firstFillAt": d1_iso,
                        "lastEntryAt": d1_iso,
                        "firstExitAt": d1_iso,
                        "lastExitAt": d1_iso,
                        "shares": 10,
                        "entryMicros": 1_000_000,
                        "exitMicros": 1_000_000,
                    }
                ],
                "feesMicrosByDay": {},
            }
        ),
        encoding="utf-8",
    )
    with pytest.raises(ValueError, match="placed precedes decided"):
        load_observed_tape(obs_time, sel)


def test_post_arrival_thin_quote_updates_executable_depth_diagnostics():
    dec = _make_decision(side="LONG", shares=100, limit_micros=200_000_000)
    arr_ns = BASE_NS + 100 * NS_PER_MS
    dead_ns = BASE_NS + 5 * NS_PER_SEC

    # Arrival MISSING -> post-arrival marketable quote with 25 then 40 shares (never summed to 65)
    book_missing = QuoteBook.from_raw_quotes(
        [
            (BASE_NS + 200 * NS_PER_MS, 199_980_000, 199_990_000, 200, 25, ("R",)),
            (BASE_NS + 400 * NS_PER_MS, 199_980_000, 199_995_000, 200, 40, ("R",)),
        ]
    )
    res_miss = match_bounded_search(book_missing, dec, arr_ns, dead_ns)
    assert res_miss.opportunity_matched is True
    assert res_miss.executable_matched is False
    assert res_miss.executable_status == BookStatus.DEPTH
    assert res_miss.miss_category == "POST_ARRIVAL_OPP_NO_DEPTH"
    assert res_miss.executable_available_shares == 40
    assert res_miss.executable_remaining_shares == 40

    # Arrival LIMIT (200 shares above limit) -> post-arrival marketable quote with 30 shares
    book_limit = QuoteBook.from_raw_quotes(
        [
            (BASE_NS, 199_990_000, 200_050_000, 200, 200, ("R",)),
            (BASE_NS + 300 * NS_PER_MS, 199_980_000, 200_000_000, 200, 30, ("R",)),
        ]
    )
    res_lim = match_bounded_search(book_limit, dec, arr_ns, dead_ns)
    assert res_lim.opportunity_matched is True
    assert res_lim.executable_matched is False
    assert res_lim.executable_status == BookStatus.DEPTH
    assert res_lim.miss_category == "POST_ARRIVAL_OPP_NO_DEPTH"
    assert res_lim.executable_available_shares == 30
    assert res_lim.executable_remaining_shares == 30

    # Arrival STALE -> post-arrival marketable quote with 120 shares reduced by consumed=90 => rem=30
    q_ts = BASE_NS + 250 * NS_PER_MS
    book_stale = QuoteBook.from_raw_quotes(
        [
            (BASE_NS - 5 * NS_PER_SEC, 199_980_000, 199_990_000, 500, 500, ("R",)),
            (q_ts, 199_980_000, 199_990_000, 200, 120, ("R",)),
        ]
    )
    res_stale = match_bounded_search(book_stale, dec, arr_ns, dead_ns, consumed_map={(dec.symbol, dec.side, q_ts): 90})
    assert res_stale.opportunity_matched is True
    assert res_stale.executable_matched is False
    assert res_stale.executable_status == BookStatus.DEPTH
    assert res_stale.miss_category == "POST_ARRIVAL_OPP_NO_DEPTH"
    assert res_stale.executable_available_shares == 120
    assert res_stale.executable_remaining_shares == 30
    assert res_stale.stale_quantity_reuse_blocked is True


def test_snippet_deadline_not_expanded_when_arrival_exceeds_coverage(tmp_path: Path):
    d_iso = "2026-12-15T15:00:00Z"
    d_ns = parse_iso_utc_ns(d_iso)
    # Snippet covers [decided - 1s, decided + 50ms) with a marketable quote at decided
    selected_rows = [
        {
            "session": "2026-12-15",
            "decided": d_iso,
            "symbol": "AAPL",
            "side": "LONG",
            "shares": 50,
            "limitMicros": 200_000_000,
            "stopMicros": 199_000_000,
            "stopLimitMicros": 198_900_000,
            "targetMicros": 200_300_000,
            "setup": "SUPPORT_RECOVERY",
        }
    ]
    observed_obj = {"protocol": "bayn.jev.protocol.v49", "trips": [], "feesMicrosByDay": {}}
    snippet_rows = [
        {
            "symbol": "AAPL",
            "decided": d_iso,
            "startNs": d_ns - NS_PER_SEC,
            "endNs": d_ns + 50 * NS_PER_MS,
            "quotes": [[d_ns, 199_980_000, 199_990_000, 100, 100, ["R"]]],
        }
    ]
    sel_p, obs_p, snip_p = _write_synthetic_bundle(
        tmp_path, selected_rows=selected_rows, observed_obj=observed_obj, snippet_rows=snippet_rows, gzip_snippets=False
    )
    result = run_study(selected_path=sel_p, observed_path=obs_p, snippets_path=snip_p, run_causality_check=True)
    rep = result.report
    assert rep["causality_verification"]["passed"] is True
    assert rep["causality_verification"]["post_deadline_failures"] == 0
    # 0ms is inside snippet -> matched
    assert rep["models"]["arrival_0ms"]["executable_confusion"]["fp"] == 1
    # 100ms and search_100ms_to_60s fall outside [startNs, endNs) -> must be unmatched OUTSIDE_SNIPPET_WINDOW
    for model_name in ("arrival_100ms", "arrival_1s", "arrival_5s", "search_100ms_to_60s"):
        m = rep["models"][model_name]
        assert m["executable_confusion"]["fp"] == 0
        assert m["opportunity_confusion"]["fp"] == 0
        assert m["status_counts"]["unfilled_miss_categories"] == {"OUTSIDE_SNIPPET_WINDOW": 1}


def test_delete_best_trade_recomputes_session_fees_and_rounding(tmp_path: Path):
    d1_iso = "2026-12-15T15:00:00Z"
    d1_ns = parse_iso_utc_ns(d1_iso)
    d2_iso = "2026-12-15T16:00:00Z"
    d2_ns = parse_iso_utc_ns(d2_iso)

    def _run_for(trips: list[ObservedTrip], selected_rows: list[dict], snippet_rows: list[dict], sub: str) -> dict:
        d = tmp_path / sub
        d.mkdir()
        fees = compute_q4_2026_session_fees_micros(trips)
        obs = {
            "protocol": "bayn.jev.protocol.v49",
            "trips": [
                {
                    "symbol": t.symbol,
                    "side": t.side,
                    "decided": t.decided,
                    "placed": t.placed,
                    "firstFillAt": t.first_fill_at,
                    "lastEntryAt": t.last_entry_at,
                    "firstExitAt": t.first_exit_at,
                    "lastExitAt": t.last_exit_at,
                    "shares": t.shares,
                    "entryMicros": t.entry_micros,
                    "exitMicros": t.exit_micros,
                }
                for t in trips
            ],
            "feesMicrosByDay": fees,
        }
        sp, op, qp = _write_synthetic_bundle(
            d, selected_rows=selected_rows, observed_obj=obs, snippet_rows=snippet_rows, gzip_snippets=False
        )
        return run_study(selected_path=sp, observed_path=op, snippets_path=qp, run_causality_check=False).report

    t1 = ObservedTrip(
        "AAPL",
        "LONG",
        d1_iso,
        d1_ns,
        d1_iso,
        d1_ns,
        d1_iso,
        d1_ns,
        d1_iso,
        d1_ns,
        d1_iso,
        d1_ns,
        d1_iso,
        d1_ns,
        50,
        10_000_000_000,  # $10,000
        10_050_000_000,  # $10,050 -> sell SEC $0.20703 -> $0.21 + CAT $0.01 = $0.22
        None,
        None,
    )
    sel1 = [
        {
            "session": "2026-12-15",
            "decided": d1_iso,
            "symbol": "AAPL",
            "side": "LONG",
            "shares": 50,
            "limitMicros": 200_000_000,
            "stopMicros": 199_000_000,
            "stopLimitMicros": 198_900_000,
            "targetMicros": 201_000_000,
            "setup": "SUPPORT_RECOVERY",
        }
    ]
    snip1 = [
        {
            "symbol": "AAPL",
            "decided": d1_iso,
            "startNs": d1_ns - NS_PER_SEC,
            "endNs": d1_ns + 60 * NS_PER_SEC,
            "quotes": [[d1_ns, 199_990_000, 200_000_000, 100, 100, ["R"]]],
        }
    ]
    r_one = _run_for([t1], sel1, snip1, "one_trade")
    base_one = r_one["screens"]["screens"]["baseline_all_observed"]
    assert base_one["kept_q4_2026_fees_usd"] == 0.22
    assert base_one["delete_best_trade_1bp_usd"] == 0.0

    # Two trades same day: deleting t1 leaves only t2 with standalone recomputed session fees.
    t2 = ObservedTrip(
        "MSFT",
        "LONG",
        d2_iso,
        d2_ns,
        d2_iso,
        d2_ns,
        d2_iso,
        d2_ns,
        d2_iso,
        d2_ns,
        d2_iso,
        d2_ns,
        d2_iso,
        d2_ns,
        25,
        10_000_000_000,  # $10,000
        10_010_000_000,  # $10,010 -> gross $10, turnover $20,010, stress@1bp $2.001, fee $0.21+$0.01=$0.22
        None,
        None,
    )
    sel2 = [
        *sel1,
        {
            "session": "2026-12-15",
            "decided": d2_iso,
            "symbol": "MSFT",
            "side": "LONG",
            "shares": 25,
            "limitMicros": 400_000_000,
            "stopMicros": 398_000_000,
            "stopLimitMicros": 397_900_000,
            "targetMicros": 401_000_000,
            "setup": "SUPPORT_RECOVERY",
        },
    ]
    snip2 = [
        *snip1,
        {
            "symbol": "MSFT",
            "decided": d2_iso,
            "startNs": d2_ns - NS_PER_SEC,
            "endNs": d2_ns + 60 * NS_PER_SEC,
            "quotes": [[d2_ns, 399_990_000, 400_000_000, 100, 100, ["R"]]],
        },
    ]
    r_two = _run_for([t1, t2], sel2, snip2, "two_trades")
    base_two = r_two["screens"]["screens"]["baseline_all_observed"]
    t2_fees = compute_q4_2026_session_fees_micros([t2])["2026-12-15"]
    expected_t2_net_micros = t2.gross_micros - t2_fees - ((t2.turnover_micros + 5_000) // 10_000)
    assert base_two["delete_best_trade_1bp_usd"] == pytest.approx(expected_t2_net_micros / 1_000_000)


def test_matching_ids_and_readback_digest_verification(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    d1_iso = "2026-12-15T15:00:00Z"
    d1_ns = parse_iso_utc_ns(d1_iso)
    sel_rows = [
        {
            "session": "2026-12-15",
            "decided": d1_iso,
            "symbol": "AAPL",
            "side": "LONG",
            "shares": 10,
            "limitMicros": 200_000_000,
            "stopMicros": 199_000_000,
            "stopLimitMicros": 198_900_000,
            "targetMicros": 200_300_000,
            "setup": "SUPPORT_RECOVERY",
            "proposalId": "prop-1",
            "decisionId": "dec-1",
        }
    ]
    obs_ok = {
        "protocol": "bayn.jev.protocol.v49",
        "trips": [
            {
                "symbol": "AAPL",
                "side": "LONG",
                "decided": d1_iso,
                "placed": d1_iso,
                "firstFillAt": d1_iso,
                "lastEntryAt": d1_iso,
                "firstExitAt": d1_iso,
                "lastExitAt": d1_iso,
                "shares": 10,
                "entryMicros": 2_000_000_000,
                "exitMicros": 2_001_000_000,
                "proposalId": "prop-1",
                "decisionId": "dec-1",
            }
        ],
        "feesMicrosByDay": {"2026-12-15": 60_000},
    }
    snip_ok = [
        {
            "symbol": "AAPL",
            "decided": d1_iso,
            "startNs": d1_ns - NS_PER_SEC,
            "endNs": d1_ns + 60 * NS_PER_SEC,
            "quotes": [[d1_ns, 199_990_000, 200_000_000, 100, 100, ["R"]]],
            "proposalId": "prop-1",
            "decisionId": "dec-1",
        }
    ]
    sel_p, obs_p, snip_p = _write_synthetic_bundle(
        tmp_path, selected_rows=sel_rows, observed_obj=obs_ok, snippet_rows=snip_ok, gzip_snippets=False
    )
    out_p = tmp_path / "out.json"
    md_p = tmp_path / "out.md"
    sums_p = tmp_path / "SHA256SUMS.txt"
    rc = main(
        [
            "--selected",
            str(sel_p),
            "--observed",
            str(obs_p),
            "--snippets",
            str(snip_p),
            "--output",
            str(out_p),
            "--summary-md",
            str(md_p),
            "--sha256sums",
            str(sums_p),
        ]
    )
    assert rc == 0
    sums_lines = sums_p.read_text(encoding="utf-8").strip().splitlines()
    assert sums_lines == [
        f"{sha256_file(out_p)}  out.json",
        f"{sha256_file(md_p)}  out.md",
    ]

    sel, _ = load_selected_decisions(sel_p)
    # Mismatched observed proposalId fails closed
    obs_bad_id = tmp_path / "obs_bad_id.json"
    obs_bad_obj = json.loads(json.dumps(obs_ok))
    obs_bad_obj["trips"][0]["proposalId"] = "prop-wrong"
    obs_bad_id.write_text(json.dumps(obs_bad_obj), encoding="utf-8")
    with pytest.raises(ValueError, match="proposalId mismatch"):
        load_observed_tape(obs_bad_id, sel)

    # Mismatched snippet decisionId fails closed
    snip_bad_id = tmp_path / "snip_bad_id.ndjson"
    snip_bad_obj = dict(snip_ok[0], decisionId="dec-wrong")
    snip_bad_id.write_text(json.dumps(snip_bad_obj) + "\n", encoding="utf-8")
    with pytest.raises(ValueError, match="decisionId mismatch"):
        load_quote_snippets(snip_bad_id, sel)

    # Simulated readback corruption raises OSError
    target = tmp_path / "verify_fail.txt"
    monkeypatch.setattr(
        "bayn_research.jev.quote_entry_calibration.sha256_file",
        lambda _p: "0" * 64,
    )
    with pytest.raises(OSError, match="readback sha256 mismatch"):
        write_verified_text(target, "hello\n")
