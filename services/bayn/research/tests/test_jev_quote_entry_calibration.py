"""Unit and adversarial tests for causal SIP quote-based entry calibration."""

from __future__ import annotations

import gzip
import json
from pathlib import Path

import pytest

from bayn_research.jev.quote_entry_calibration import (
    ALLOWED_SIP_QUOTE_CONDITIONS,
    BOOK_AGE_PRIMARY_NS,
    EX_POST_SUBMITTED_MODEL_SPECS,
    NS_PER_MS,
    NS_PER_SEC,
    BookStatus,
    ObservedTrip,
    QuoteBook,
    SelectedDecision,
    SubmittedModelSpec,
    SubmittedOrder,
    _evaluate_submitted_model,
    compute_q4_2026_session_fees_micros,
    load_observed_tape,
    load_quote_snippets,
    load_selected_decisions,
    load_submitted_orders,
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
    submitted_rows: list[dict],
    snippet_rows: list[dict],
    gzip_snippets: bool = True,
) -> tuple[Path, Path, Path, Path]:
    sel_path = tmp_path / "selected.json"
    obs_path = tmp_path / "observed.json"
    sub_path = tmp_path / "submitted.json"
    snip_path = tmp_path / ("snippets.ndjson.gz" if gzip_snippets else "snippets.ndjson")
    sel_path.write_text(json.dumps(selected_rows), encoding="utf-8")
    obs_path.write_text(json.dumps(observed_obj), encoding="utf-8")
    sub_path.write_text(json.dumps(submitted_rows), encoding="utf-8")
    payload = "\n".join(json.dumps(r) for r in snippet_rows) + "\n"
    if gzip_snippets:
        with gzip.open(snip_path, "wt", encoding="utf-8") as handle:
            handle.write(payload)
    else:
        snip_path.write_text(payload, encoding="utf-8")
    return sel_path, obs_path, sub_path, snip_path


def _write_json(path: Path, obj: object) -> Path:
    path.write_text(json.dumps(obj), encoding="utf-8")
    return path


def _make_submitted_row(
    *,
    session: str = "2026-12-15",
    decided: str = BASE_ISO,
    symbol: str = "AAPL",
    side: str = "LONG",
    intent_at: str | None = None,
    submitted_at: str | None = None,
    accepted_at: str | None = None,
    cancel_started_at: str | None = None,
    shares: int = 50,
    limit_micros: int = 200_000_000,
    stop_micros: int = 199_000_000,
    stop_limit_micros: int = 198_900_000,
    target_micros: int = 200_300_000,
    filled_shares: int = 50,
    fill_count: int = 1,
    outcome: str = "FILLED",
    proposal_id: str | None = None,
    decision_id: str | None = None,
) -> dict:
    row: dict = {
        "session": session,
        "decided": decided,
        "symbol": symbol,
        "side": side,
        "intentAt": intent_at or decided,
        "submittedAt": submitted_at or decided,
        "acceptedAt": accepted_at or submitted_at or decided,
        "cancelStartedAt": cancel_started_at,
        "shares": shares,
        "limitMicros": limit_micros,
        "stopMicros": stop_micros,
        "stopLimitMicros": stop_limit_micros,
        "targetMicros": target_micros,
        "filledShares": filled_shares,
        "fillCount": fill_count,
        "outcome": outcome,
    }
    if proposal_id is not None:
        row["proposalId"] = proposal_id
    if decision_id is not None:
        row["decisionId"] = decision_id
    return row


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

    submitted_rows = [
        # Pre-submit 1-share reduction (50 -> 49), filled IN FULL across 3 split fills -> NOT a partial fill!
        _make_submitted_row(
            session="2026-12-15",
            decided=d1_iso,
            symbol="AAPL",
            side="LONG",
            intent_at="2026-12-15T15:00:00.050Z",
            submitted_at="2026-12-15T15:00:00.060Z",
            accepted_at="2026-12-15T15:00:00.070Z",
            shares=49,
            limit_micros=200_000_000,
            filled_shares=49,
            fill_count=3,
            outcome="FILLED",
        ),
        _make_submitted_row(
            session="2026-12-16",
            decided=d2_iso,
            symbol="MSFT",
            side="SHORT",
            intent_at="2026-12-16T15:00:00.080Z",
            submitted_at="2026-12-16T15:00:00.090Z",
            accepted_at="2026-12-16T15:00:00.095Z",
            shares=25,
            limit_micros=400_000_000,
            stop_micros=402_000_000,
            stop_limit_micros=402_200_000,
            target_micros=399_000_000,
            filled_shares=25,
            fill_count=1,
            outcome="FILLED",
        ),
        # NVDA intentionally omitted from submitted_rows => NEVER_SUBMITTED!
    ]

    sel_path, obs_path, sub_path, snip_path = _write_synthetic_bundle(
        tmp_path,
        selected_rows=selected_rows,
        observed_obj=observed_obj,
        submitted_rows=submitted_rows,
        snippet_rows=snippet_rows,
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
            "--submitted",
            str(sub_path),
            "--snippets",
            str(snip_path),
            "--selected-sha256",
            sha256_file(sel_path),
            "--observed-sha256",
            sha256_file(obs_path),
            "--submitted-sha256",
            sha256_file(sub_path),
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
            "--submitted",
            str(sub_path),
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
    assert report["schema_version"] == "bayn.jev.quote-entry-calibration.v2"
    assert report["causality_verification"]["passed"] is True
    assert report["causality_verification"]["proposal_submitted_separation_verified"] is True
    assert report["causality_verification"]["submitted_outcome_invariance_failures"] == 0
    assert report["causality_verification"]["submitted_cancel_model_outcome_invariance_failures"] == 0
    assert report["fee_reconciliation"]["all_days_exact_match"] is True
    assert "arrival_placed_diag" not in report["models"]
    assert report["ex_post_submitted_calibration"]["submitted_count"] == 2
    assert report["ex_post_submitted_calibration"]["excluded_never_submitted_count"] == 1
    assert report["actionability_assessment"]["verdict"] == "NO_PROMOTION"

    # Check exact entry advantage signs:
    # LONG AAPL: actual 199.99 * 49, model@100ms 199.98 * 49 -> +$0.49 (model cheaper than actual)
    # SHORT MSFT: model@100ms 400.02 * 25, actual 400.01 * 25 -> +$0.25 (model sold higher than actual)
    # Total model entry advantage = +$0.74
    m100 = report["models"]["arrival_100ms"]
    assert m100["executable_entry_calibration"]["total_model_entry_advantage_micros"] == 740_000
    assert m100["imputed_pnl_count"] == 0
    assert m100["population"] == "selected"
    assert m100["executable_confusion"]["tp"] == 2
    assert m100["executable_confusion"]["fp"] == 1
    assert m100["status_counts"]["unfilled_breakdown"] == {"canceled_unfilled": 0, "never_submitted": 1}

    # No-imputation check: NVDA never-submitted passes executable_full_depth_100ms but contributes 0 PnL!
    scr = report["screens"]["screens"]["executable_full_depth_100ms"]
    assert scr["selected_passed"] == 3
    assert scr["observed_filled_passed"] == 2
    assert scr["unfilled_no_pnl_passed"] == 1
    assert scr["canceled_no_pnl_passed"] == 0
    assert scr["never_submitted_no_pnl_passed"] == 1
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
    assert decomp["all_filled_actual_vs_submitted_limit_improvement_micros"] == 740_000
    assert decomp["all_filled_actual_vs_selected_limit_improvement_micros"] == 740_000
    assert decomp["genuinely_partially_unfilled_count"] == 0
    assert decomp["genuinely_partially_unfilled_shares_total"] == 0
    assert decomp["filled_in_full_single_fill_count"] == 1
    assert decomp["filled_in_full_multi_fill_count"] == 1
    assert decomp["order_split_multi_fill_count"] == 1
    assert decomp["pre_submit_size_reduced_filled_count"] == 1
    assert decomp["pre_submit_size_reduced_filled_shares_total"] == 1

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
    sub_ok = [
        _make_submitted_row(
            decided=d1_iso,
            shares=10,
            filled_shares=0,
            fill_count=0,
            outcome="CANCELED",
            cancel_started_at="2026-12-15T15:00:09Z",
        )
    ]
    snip_ok = [{"symbol": "AAPL", "decided": d1_iso, "startNs": d1_ns - 1, "endNs": d1_ns + 10, "quotes": []}]
    sel_p, obs_p, sub_p, snip_p = _write_synthetic_bundle(
        tmp_path,
        selected_rows=sel_rows,
        observed_obj=obs_ok,
        submitted_rows=sub_ok,
        snippet_rows=snip_ok,
        gzip_snippets=False,
    )

    # SHA-256 mismatch (selected & submitted)
    with pytest.raises(ValueError, match="SHA-256 mismatch"):
        run_study(
            selected_path=sel_p,
            observed_path=obs_p,
            submitted_path=sub_p,
            snippets_path=snip_p,
            selected_sha256="0" * 64,
        )
    with pytest.raises(ValueError, match="SHA-256 mismatch"):
        run_study(
            selected_path=sel_p,
            observed_path=obs_p,
            submitted_path=sub_p,
            snippets_path=snip_p,
            submitted_sha256="0" * 64,
        )

    # CLI requires --submitted (no fallback to selected.json)
    with pytest.raises(SystemExit):
        main(
            [
                "--selected",
                str(sel_p),
                "--observed",
                str(obs_p),
                "--snippets",
                str(snip_p),
                "--output",
                str(tmp_path / "x.json"),
            ]
        )

    sel, _ = load_selected_decisions(sel_p)
    _, sub_filled_map, _ = load_submitted_orders(
        _write_json(
            tmp_path / "sub_filled.json",
            [_make_submitted_row(decided=d1_iso, shares=10, filled_shares=10, fill_count=1, outcome="FILLED")],
        ),
        sel,
    )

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
        load_observed_tape(obs_bad, sel, sub_filled_map)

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
        load_observed_tape(obs_side, sel, sub_filled_map)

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

    # Observed shares mismatch vs submitted filledShares (never falls back to selected shares!)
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
    with pytest.raises(ValueError, match="do not match submitted filledShares"):
        load_observed_tape(obs_over, sel, sub_filled_map)

    # Observed trip for never-submitted decision fails closed
    with pytest.raises(ValueError, match=r"unmatched in submitted\.json"):
        load_observed_tape(obs_over, sel, {})

    # Observed missing a submitted order with filledShares > 0 fails closed
    with pytest.raises(ValueError, match="missing 1 submitted order"):
        load_observed_tape(obs_p, sel, sub_filled_map)

    # Inverted observed timestamps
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
        load_observed_tape(obs_time, sel, sub_filled_map)

    # submitted.json fail-closed invariant suite
    bad_submitted_cases = [
        (
            "unmatched",
            [
                _make_submitted_row(
                    symbol="NVDA", decided=d1_iso, shares=10, filled_shares=0, fill_count=0, outcome="CANCELED"
                )
            ],
            "unmatched in selected",
        ),
        (
            "duplicate",
            [
                _make_submitted_row(decided=d1_iso, shares=10, filled_shares=10, fill_count=1, outcome="FILLED"),
                _make_submitted_row(decided=d1_iso, shares=10, filled_shares=10, fill_count=1, outcome="FILLED"),
            ],
            "duplicate submitted order",
        ),
        (
            "session mismatch",
            [
                _make_submitted_row(
                    session="2026-12-16", decided=d1_iso, shares=10, filled_shares=10, fill_count=1, outcome="FILLED"
                )
            ],
            "session mismatch",
        ),
        (
            "side mismatch",
            [
                _make_submitted_row(
                    side="SHORT", decided=d1_iso, shares=10, filled_shares=10, fill_count=1, outcome="FILLED"
                )
            ],
            "side mismatch",
        ),
        (
            "intent before decided",
            [
                _make_submitted_row(
                    decided=d1_iso,
                    intent_at="2026-12-15T14:59:59Z",
                    shares=10,
                    filled_shares=10,
                    fill_count=1,
                    outcome="FILLED",
                )
            ],
            "intentAt precedes decided",
        ),
        (
            "submitted before intent",
            [
                _make_submitted_row(
                    decided=d1_iso,
                    intent_at="2026-12-15T15:00:01Z",
                    submitted_at="2026-12-15T15:00:00.500Z",
                    accepted_at="2026-12-15T15:00:02Z",
                    shares=10,
                    filled_shares=10,
                    fill_count=1,
                    outcome="FILLED",
                )
            ],
            "submittedAt precedes intentAt",
        ),
        (
            "accepted before submitted",
            [
                _make_submitted_row(
                    decided=d1_iso,
                    submitted_at="2026-12-15T15:00:02Z",
                    accepted_at="2026-12-15T15:00:01Z",
                    shares=10,
                    filled_shares=10,
                    fill_count=1,
                    outcome="FILLED",
                )
            ],
            "acceptedAt precedes submittedAt",
        ),
        (
            "cancel before submitted",
            [
                _make_submitted_row(
                    decided=d1_iso,
                    submitted_at="2026-12-15T15:00:02Z",
                    accepted_at="2026-12-15T15:00:03Z",
                    cancel_started_at="2026-12-15T15:00:01Z",
                    shares=10,
                    filled_shares=0,
                    fill_count=0,
                    outcome="CANCELED",
                )
            ],
            "cancelStartedAt precedes submittedAt",
        ),
        (
            "bad outcome",
            [_make_submitted_row(decided=d1_iso, shares=10, filled_shares=10, fill_count=1, outcome="REJECTED")],
            "outcome invalid",
        ),
        (
            "filled zero shares",
            [_make_submitted_row(decided=d1_iso, shares=10, filled_shares=0, fill_count=0, outcome="FILLED")],
            "outcome FILLED requires filledShares >= 1",
        ),
        (
            "canceled full fill",
            [_make_submitted_row(decided=d1_iso, shares=10, filled_shares=10, fill_count=1, outcome="CANCELED")],
            "outcome CANCELED cannot have filledShares",
        ),
        (
            "filled exceeds shares",
            [_make_submitted_row(decided=d1_iso, shares=10, filled_shares=11, fill_count=1, outcome="FILLED")],
            "exceed shares",
        ),
        (
            "fillCount zero with fills",
            [_make_submitted_row(decided=d1_iso, shares=10, filled_shares=5, fill_count=0, outcome="FILLED")],
            "inconsistent with filledShares",
        ),
        (
            "fillCount exceeds filledShares",
            [_make_submitted_row(decided=d1_iso, shares=10, filled_shares=2, fill_count=3, outcome="FILLED")],
            "exceeds filledShares",
        ),
        (
            "bool shares",
            [_make_submitted_row(decided=d1_iso, shares=True, filled_shares=1, fill_count=1, outcome="FILLED")],
            "exact integer",
        ),
    ]
    for label, payload, pat in bad_submitted_cases:
        bp = _write_json(tmp_path / f"sub_bad_{label.replace(' ', '_')}.json", payload)
        with pytest.raises(ValueError, match=pat):
            load_submitted_orders(bp, sel)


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
    submitted_rows = [
        _make_submitted_row(
            decided=d_iso,
            shares=50,
            filled_shares=0,
            fill_count=0,
            outcome="CANCELED",
            cancel_started_at="2026-12-15T15:00:00.010Z",
        )
    ]
    snippet_rows = [
        {
            "symbol": "AAPL",
            "decided": d_iso,
            "startNs": d_ns - NS_PER_SEC,
            "endNs": d_ns + 50 * NS_PER_MS,
            "quotes": [[d_ns, 199_980_000, 199_990_000, 100, 100, ["R"]]],
        }
    ]
    sel_p, obs_p, sub_p, snip_p = _write_synthetic_bundle(
        tmp_path,
        selected_rows=selected_rows,
        observed_obj=observed_obj,
        submitted_rows=submitted_rows,
        snippet_rows=snippet_rows,
        gzip_snippets=False,
    )
    result = run_study(
        selected_path=sel_p,
        observed_path=obs_p,
        submitted_path=sub_p,
        snippets_path=snip_p,
        run_causality_check=True,
    )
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
        subs = [
            _make_submitted_row(
                session=t.session,
                decided=t.decided,
                symbol=t.symbol,
                side=t.side,
                shares=t.shares,
                limit_micros=200_000_000 if t.symbol == "AAPL" else 400_000_000,
                stop_micros=199_000_000 if t.symbol == "AAPL" else 398_000_000,
                stop_limit_micros=198_900_000 if t.symbol == "AAPL" else 397_900_000,
                target_micros=201_000_000 if t.symbol == "AAPL" else 401_000_000,
                filled_shares=t.shares,
                fill_count=1,
                outcome="FILLED",
            )
            for t in trips
        ]
        sp, op, subp, qp = _write_synthetic_bundle(
            d,
            selected_rows=selected_rows,
            observed_obj=obs,
            submitted_rows=subs,
            snippet_rows=snippet_rows,
            gzip_snippets=False,
        )
        return run_study(
            selected_path=sp,
            observed_path=op,
            submitted_path=subp,
            snippets_path=qp,
            run_causality_check=False,
        ).report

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
    sub_ok = [
        _make_submitted_row(
            decided=d1_iso,
            shares=10,
            filled_shares=10,
            fill_count=1,
            outcome="FILLED",
            proposal_id="prop-1",
            decision_id="dec-1",
        )
    ]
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
    sel_p, obs_p, sub_p, snip_p = _write_synthetic_bundle(
        tmp_path,
        selected_rows=sel_rows,
        observed_obj=obs_ok,
        submitted_rows=sub_ok,
        snippet_rows=snip_ok,
        gzip_snippets=False,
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
            "--submitted",
            str(sub_p),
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
    _, sub_map, _ = load_submitted_orders(sub_p, sel)

    # Mismatched submitted proposalId fails closed
    sub_bad_id = tmp_path / "sub_bad_id.json"
    sub_bad_obj = json.loads(json.dumps(sub_ok))
    sub_bad_obj[0]["proposalId"] = "prop-wrong"
    sub_bad_id.write_text(json.dumps(sub_bad_obj), encoding="utf-8")
    with pytest.raises(ValueError, match="proposalId mismatch"):
        load_submitted_orders(sub_bad_id, sel)

    # Mismatched observed proposalId fails closed
    obs_bad_id = tmp_path / "obs_bad_id.json"
    obs_bad_obj = json.loads(json.dumps(obs_ok))
    obs_bad_obj["trips"][0]["proposalId"] = "prop-wrong"
    obs_bad_id.write_text(json.dumps(obs_bad_obj), encoding="utf-8")
    with pytest.raises(ValueError, match="proposalId mismatch"):
        load_observed_tape(obs_bad_id, sel, sub_map)

    # Mismatched snippet decisionId fails closed
    snip_bad_id = tmp_path / "snip_bad_id.ndjson"
    snip_bad_obj = dict(snip_ok[0], decisionId="dec-wrong")
    snip_bad_id.write_text(json.dumps(snip_bad_obj) + "\n", encoding="utf-8")
    with pytest.raises(ValueError, match="decisionId mismatch"):
        load_quote_snippets(snip_bad_id, sel)

    # Simulated readback corruption raises OSError via study_io.write_verified
    target = tmp_path / "verify_fail.txt"
    orig_read_bytes = Path.read_bytes

    def _corrupt_read_bytes(self: Path) -> bytes:
        if self.resolve() == target.resolve():
            return b"corrupted"
        return orig_read_bytes(self)

    monkeypatch.setattr(Path, "read_bytes", _corrupt_read_bytes)
    with pytest.raises(OSError, match="SHA-256 readback mismatch"):
        write_verified_text(target, "hello\n")


def test_order_lifecycle_split_fills_vs_genuine_partial_fills_vs_pre_submit_reduction(tmp_path: Path):
    # 1) AAPL: proposal=50, submitted=49, filled=49, fillCount=4 -> filled IN FULL (multi-fill split), NOT partial!
    # 2) MSFT: proposal=30, submitted=35 (increased), filled=20, fillCount=2, FILLED -> genuine partial (15 unfilled)
    # 3) NVDA: proposal=40, submitted=40, filled=12, fillCount=1, CANCELED -> genuine partial (28 unfilled)!
    # 4) META: proposal=25, NOT in submitted.json -> NEVER_SUBMITTED, excluded from ex_post_submitted_calibration!
    times = [
        ("2026-12-15", "2026-12-15T15:00:00Z", "AAPL", "LONG", 50, 200_000_000),
        ("2026-12-15", "2026-12-15T16:00:00Z", "MSFT", "LONG", 30, 300_000_000),
        ("2026-12-16", "2026-12-16T15:00:00Z", "NVDA", "LONG", 40, 150_000_000),
        ("2026-12-16", "2026-12-16T16:00:00Z", "META", "LONG", 25, 500_000_000),
    ]
    sel_rows = [
        {
            "session": sess,
            "decided": iso,
            "symbol": sym,
            "side": side,
            "shares": sh,
            "limitMicros": lim,
            "stopMicros": lim - 1_000_000,
            "stopLimitMicros": lim - 1_100_000,
            "targetMicros": lim + 500_000,
            "setup": "SUPPORT_RECOVERY",
        }
        for sess, iso, sym, side, sh, lim in times
    ]
    sub_rows = [
        _make_submitted_row(
            session="2026-12-15",
            decided=times[0][1],
            symbol="AAPL",
            shares=49,
            limit_micros=199_950_000,
            filled_shares=49,
            fill_count=4,
            outcome="FILLED",
        ),
        _make_submitted_row(
            session="2026-12-15",
            decided=times[1][1],
            symbol="MSFT",
            shares=35,
            limit_micros=300_000_000,
            stop_micros=299_000_000,
            stop_limit_micros=298_900_000,
            target_micros=300_500_000,
            filled_shares=20,
            fill_count=2,
            outcome="FILLED",
        ),
        _make_submitted_row(
            session="2026-12-16",
            decided=times[2][1],
            symbol="NVDA",
            shares=40,
            limit_micros=150_000_000,
            stop_micros=149_000_000,
            stop_limit_micros=148_900_000,
            target_micros=150_500_000,
            cancel_started_at="2026-12-16T15:00:09Z",
            filled_shares=12,
            fill_count=1,
            outcome="CANCELED",
        ),
    ]
    trips = [
        ObservedTrip(
            "AAPL",
            "LONG",
            times[0][1],
            parse_iso_utc_ns(times[0][1]),
            times[0][1],
            parse_iso_utc_ns(times[0][1]),
            times[0][1],
            parse_iso_utc_ns(times[0][1]),
            times[0][1],
            parse_iso_utc_ns(times[0][1]),
            times[0][1],
            parse_iso_utc_ns(times[0][1]),
            times[0][1],
            parse_iso_utc_ns(times[0][1]),
            49,
            49 * 199_940_000,
            49 * 200_100_000,
            None,
            None,
        ),
        ObservedTrip(
            "MSFT",
            "LONG",
            times[1][1],
            parse_iso_utc_ns(times[1][1]),
            times[1][1],
            parse_iso_utc_ns(times[1][1]),
            times[1][1],
            parse_iso_utc_ns(times[1][1]),
            times[1][1],
            parse_iso_utc_ns(times[1][1]),
            times[1][1],
            parse_iso_utc_ns(times[1][1]),
            times[1][1],
            parse_iso_utc_ns(times[1][1]),
            20,
            20 * 299_990_000,
            20 * 300_200_000,
            None,
            None,
        ),
        ObservedTrip(
            "NVDA",
            "LONG",
            times[2][1],
            parse_iso_utc_ns(times[2][1]),
            times[2][1],
            parse_iso_utc_ns(times[2][1]),
            times[2][1],
            parse_iso_utc_ns(times[2][1]),
            times[2][1],
            parse_iso_utc_ns(times[2][1]),
            times[2][1],
            parse_iso_utc_ns(times[2][1]),
            times[2][1],
            parse_iso_utc_ns(times[2][1]),
            12,
            12 * 149_990_000,
            12 * 150_100_000,
            None,
            None,
        ),
    ]
    obs_obj = {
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
        "feesMicrosByDay": compute_q4_2026_session_fees_micros(trips),
    }
    snip_rows = [
        {
            "symbol": sym,
            "decided": iso,
            "startNs": parse_iso_utc_ns(iso) - NS_PER_SEC,
            "endNs": parse_iso_utc_ns(iso) + 60 * NS_PER_SEC,
            "quotes": [[parse_iso_utc_ns(iso), lim - 60_000, lim - 50_000, 500, 500, ["R"]]],
        }
        for _sess, iso, sym, _side, _sh, lim in times
    ]
    sp, op, subp, qp = _write_synthetic_bundle(
        tmp_path,
        selected_rows=sel_rows,
        observed_obj=obs_obj,
        submitted_rows=sub_rows,
        snippet_rows=snip_rows,
        gzip_snippets=False,
    )
    rep = run_study(
        selected_path=sp,
        observed_path=op,
        submitted_path=subp,
        snippets_path=qp,
        run_causality_check=True,
    ).report

    assert rep["causality_verification"]["passed"] is True
    lc = rep["census"]["order_lifecycle"]
    assert lc["selected_count"] == 4
    assert lc["submitted_count"] == 3
    assert lc["never_submitted_count"] == 1
    assert lc["filled_in_full_count"] == 1
    assert lc["filled_in_full_multi_fill_count"] == 1
    assert lc["filled_in_full_single_fill_count"] == 0
    assert lc["genuinely_partially_unfilled_count"] == 2
    assert lc["genuinely_partially_unfilled_shares_total"] == 43  # (35-20) + (40-12)
    assert lc["genuinely_partially_unfilled_by_outcome"] == {"CANCELED": 1, "FILLED": 1}
    assert lc["multi_fill_order_count"] == 2
    assert lc["total_broker_fill_events"] == 7

    mods = rep["census"]["pre_submit_modifications"]
    assert mods["limit_changed_count"] == 1
    assert mods["limit_less_aggressive_count"] == 1
    assert mods["shares_changed_count"] == 2
    assert mods["shares_reduced_count"] == 1
    assert mods["shares_increased_count"] == 1

    # Population separation: causal proposal models see all 4; ex-post submitted models see 3.
    assert rep["models"]["arrival_100ms"]["evaluated_count"] == 4
    assert rep["ex_post_submitted_calibration"]["submitted_count"] == 3
    assert rep["ex_post_submitted_calibration"]["excluded_never_submitted_count"] == 1
    assert rep["ex_post_submitted_calibration"]["models"]["submitted_arrival_0ms"]["evaluated_count"] == 3

    # Actual vs submitted vs selected limit improvement on filled orders:
    # AAPL: vs selected (200.00 - 199.94)*49 = +$2.94; vs submitted (199.95 - 199.94)*49 = +$0.49; tightening = +$2.45
    # MSFT: vs both 0.01*20 = +$0.20; NVDA: vs both 0.01*12 = +$0.12
    decomp = rep["entry_cost_decomposition"]
    assert decomp["all_filled_actual_vs_submitted_limit_improvement_micros"] == 810_000
    assert decomp["all_filled_actual_vs_selected_limit_improvement_micros"] == 3_260_000
    assert decomp["all_filled_pre_submit_limit_tightening_micros"] == 2_450_000


def test_submitted_latency_reprice_false_positive_attribution_and_deadlines(tmp_path: Path):
    base = parse_iso_utc_ns("2026-12-15T15:00:00Z")
    cases = [
        # 0) PRE_SUBMIT_LATENCY_DRIFT: marketable at dec+100ms, moved above limit by submittedAt (+2s), never returns
        (
            "AAA",
            "2026-12-15T15:00:00Z",
            50,
            100_000_000,
            100_000_000,
            "2026-12-15T15:00:02Z",
            "2026-12-15T15:00:09Z",
            [
                [base, 99_980_000, 99_990_000, 100, 100, ["R"]],
                [base + 1_500 * NS_PER_MS, 100_050_000, 100_060_000, 100, 100, ["R"]],
            ],
        ),
        # 1) PRE_SUBMIT_REPRICE_AND_UNFILLED_AT_LIMIT_TOUCH: proposal ok at sub, repriced lower, exact limit touch only
        (
            "BBB",
            "2026-12-15T15:05:00Z",
            50,
            100_000_000,
            99_950_000,
            "2026-12-15T15:05:02Z",
            "2026-12-15T15:05:09Z",
            [
                [parse_iso_utc_ns("2026-12-15T15:05:00Z"), 100_050_000, 100_060_000, 100, 200, ["R"]],
                [parse_iso_utc_ns("2026-12-15T15:05:00Z") + 1_000 * NS_PER_MS, 99_940_000, 99_960_000, 100, 200, ["R"]],
                [parse_iso_utc_ns("2026-12-15T15:05:00Z") + 2_500 * NS_PER_MS, 99_940_000, 99_960_000, 100, 200, ["R"]],
                [parse_iso_utc_ns("2026-12-15T15:05:00Z") + 4_000 * NS_PER_MS, 99_940_000, 99_950_000, 100, 200, ["R"]],
            ],
        ),
        # 2) EXPIRED_WINDOW_60S_VS_CANCEL: above limit until +20s (after cancel at +9s, inside 60s)
        (
            "CCC",
            "2026-12-15T15:10:00Z",
            50,
            100_000_000,
            100_000_000,
            "2026-12-15T15:10:02Z",
            "2026-12-15T15:10:09Z",
            [
                [parse_iso_utc_ns("2026-12-15T15:10:00Z"), 100_050_000, 100_060_000, 100, 100, ["R"]],
                [
                    parse_iso_utc_ns("2026-12-15T15:10:00Z") + 20_000 * NS_PER_MS,
                    99_980_000,
                    99_990_000,
                    100,
                    100,
                    ["R"],
                ],
            ],
        ),
        # 3) CANCEL_RACE_LATE_TOUCH: above limit until 200ms before cancelStartedAt
        (
            "DDD",
            "2026-12-15T15:15:00Z",
            50,
            100_000_000,
            100_000_000,
            "2026-12-15T15:15:02Z",
            "2026-12-15T15:15:09Z",
            [
                [parse_iso_utc_ns("2026-12-15T15:15:00Z"), 100_050_000, 100_060_000, 100, 100, ["R"]],
                [parse_iso_utc_ns("2026-12-15T15:15:00Z") + 8_800 * NS_PER_MS, 99_980_000, 99_990_000, 100, 100, ["R"]],
            ],
        ),
        # 4) CANCELED_BEFORE_ARRIVAL edge on submitted_search_500ms_to_cancel_or_60s (cancel at sub+200ms)
        (
            "EEE",
            "2026-12-15T15:20:00Z",
            50,
            100_000_000,
            100_000_000,
            "2026-12-15T15:20:02Z",
            "2026-12-15T15:20:02.200Z",
            [
                [parse_iso_utc_ns("2026-12-15T15:20:00Z"), 100_050_000, 100_060_000, 100, 100, ["R"]],
                [
                    parse_iso_utc_ns("2026-12-15T15:20:00Z") + 2_000 * NS_PER_MS,
                    100_050_000,
                    100_060_000,
                    100,
                    100,
                    ["R"],
                ],
            ],
        ),
    ]
    sel_rows = []
    sub_rows = []
    snip_rows = []
    for sym, iso, sh, sel_lim, sub_lim, sub_at, canc_at, quotes in cases:
        ns = parse_iso_utc_ns(iso)
        sel_rows.append(
            {
                "session": "2026-12-15",
                "decided": iso,
                "symbol": sym,
                "side": "LONG",
                "shares": sh,
                "limitMicros": sel_lim,
                "stopMicros": sel_lim - 1_000_000,
                "stopLimitMicros": sel_lim - 1_100_000,
                "targetMicros": sel_lim + 500_000,
                "setup": "SUPPORT_RECOVERY",
            }
        )
        sub_rows.append(
            _make_submitted_row(
                session="2026-12-15",
                decided=iso,
                symbol=sym,
                shares=sh,
                limit_micros=sub_lim,
                stop_micros=sel_lim - 1_000_000,
                stop_limit_micros=sel_lim - 1_100_000,
                target_micros=sel_lim + 500_000,
                submitted_at=sub_at,
                accepted_at=sub_at,
                cancel_started_at=canc_at,
                filled_shares=0,
                fill_count=0,
                outcome="CANCELED",
            )
        )
        snip_rows.append(
            {
                "symbol": sym,
                "decided": iso,
                "startNs": ns - NS_PER_SEC,
                "endNs": ns + 60 * NS_PER_SEC,
                "quotes": quotes,
            }
        )

    sp, op, subp, qp = _write_synthetic_bundle(
        tmp_path,
        selected_rows=sel_rows,
        observed_obj={"protocol": "bayn.jev.protocol.v49", "trips": [], "feesMicrosByDay": {}},
        submitted_rows=sub_rows,
        snippet_rows=snip_rows,
        gzip_snippets=False,
    )
    rep = run_study(
        selected_path=sp,
        observed_path=op,
        submitted_path=subp,
        snippets_path=qp,
        run_causality_check=True,
    ).report

    assert rep["causality_verification"]["passed"] is True
    by_sym = {row["symbol"]: row for row in rep["unfilled_diagnostics"]}
    assert by_sym["AAA"]["primary_fp_driver"] == "PRE_SUBMIT_LATENCY_DRIFT"
    assert by_sym["BBB"]["primary_fp_driver"] == "PRE_SUBMIT_REPRICE_AND_UNFILLED_AT_LIMIT_TOUCH"
    assert by_sym["BBB"]["strict_trade_through_tick_count_before_cancel"] == 0
    assert by_sym["CCC"]["primary_fp_driver"] == "EXPIRED_WINDOW_60S_VS_CANCEL"
    assert by_sym["DDD"]["primary_fp_driver"] == "CANCEL_RACE_LATE_TOUCH"

    # EEE canceled at sub+200ms -> submitted_search_500ms_to_cancel_or_60s must classify CANCELED_BEFORE_ARRIVAL.
    s500 = rep["ex_post_submitted_calibration"]["models"]["submitted_search_500ms_to_cancel_or_60s"]
    assert s500["status_counts"]["canceled_unfilled_miss_categories"].get("CANCELED_BEFORE_ARRIVAL", 0) == 1

    # Attribution table checks pure latency/reprice FP deltas on the same submitted population.
    # AAA: prop@dec+100ms=MATCHED -> prop@sub=LIMIT (fp_delta=-1)
    # BBB: prop@dec+100ms=LIMIT -> prop@sub=MATCHED (fp_delta=+1) -> reprice cancels it (fp_delta=-1)
    attr = {a["effect"]: a for a in rep["ex_post_submitted_calibration"]["latency_vs_reprice_attribution"]}
    assert attr["pure_pre_submit_latency"]["fp_delta"] == 0
    assert attr["pure_limit_reprice_at_submitted"]["fp_delta"] == -1
    assert attr["combined_reprice_and_resize_at_submitted"]["fp_delta"] == -1


def test_submitted_arrival_order_consumption_uses_submitted_shares_not_filled_shares():
    # Two orders for the same symbol/quote:
    # - D1 decided FIRST (15:00:00Z) but submitted LATER (15:00:02Z), shares=60, outcome=FILLED
    # - D2 decided SECOND (15:00:01Z) but submitted FIRST (15:00:01.100Z), shares=60, filledShares=0 (CANCELED)
    # Single quote at 15:00:00Z with 100 ask shares.
    # D2 arrives FIRST and consumes submitted.shares=60 (NOT filledShares=0!), so D1 gets rem=40 (<60) -> DEPTH.
    d1_iso = "2026-12-15T15:00:00Z"
    d2_iso = "2026-12-15T15:00:01Z"
    d1_ns = parse_iso_utc_ns(d1_iso)
    d2_ns = parse_iso_utc_ns(d2_iso)

    s1 = SelectedDecision(
        "2026-12-15",
        d1_iso,
        d1_ns,
        "AAPL",
        "LONG",
        60,
        200_000_000,
        199_000_000,
        198_900_000,
        200_500_000,
        "S",
        None,
        None,
    )
    s2 = SelectedDecision(
        "2026-12-15",
        d2_iso,
        d2_ns,
        "AAPL",
        "LONG",
        60,
        200_000_000,
        199_000_000,
        198_900_000,
        200_500_000,
        "S",
        None,
        None,
    )

    sub1 = SubmittedOrder(
        "2026-12-15",
        d1_iso,
        d1_ns,
        "AAPL",
        "LONG",
        d1_iso,
        d1_ns,
        "2026-12-15T15:00:02Z",
        d1_ns + 2 * NS_PER_SEC,
        "2026-12-15T15:00:02.100Z",
        d1_ns + 2_100 * NS_PER_MS,
        None,
        None,
        60,
        200_000_000,
        199_000_000,
        198_900_000,
        200_500_000,
        60,
        1,
        "FILLED",
    )
    sub2 = SubmittedOrder(
        "2026-12-15",
        d2_iso,
        d2_ns,
        "AAPL",
        "LONG",
        d2_iso,
        d2_ns,
        "2026-12-15T15:00:01.100Z",
        d2_ns + 100 * NS_PER_MS,
        "2026-12-15T15:00:01.200Z",
        d2_ns + 200 * NS_PER_MS,
        "2026-12-15T15:00:09Z",
        d2_ns + 9 * NS_PER_SEC,
        60,
        200_000_000,
        199_000_000,
        198_900_000,
        200_500_000,
        0,
        0,
        "CANCELED",
    )

    from bayn_research.jev.quote_entry_calibration import QuoteSnippet

    shared_q = ((d1_ns + 1_050 * NS_PER_MS, 199_980_000, 200_000_000, 100, 100, ("R",)),)
    shared_book = QuoteBook.from_raw_quotes(shared_q)
    snip1 = QuoteSnippet("AAPL", d1_iso, d1_ns, d1_ns - NS_PER_SEC, d1_ns + 60 * NS_PER_SEC, shared_q)
    snip2 = QuoteSnippet("AAPL", d2_iso, d2_ns, d2_ns - NS_PER_SEC, d2_ns + 60 * NS_PER_SEC, shared_q)

    spec = next(s for s in EX_POST_SUBMITTED_MODEL_SPECS if s.name == "submitted_arrival_0ms")
    assert isinstance(spec, SubmittedModelSpec)
    results = _evaluate_submitted_model(
        spec,
        [s1, s2],
        [sub1, sub2],
        {s1.key: shared_book, s2.key: shared_book},
        {s1.key: snip1, s2.key: snip2},
    )
    by_key = {(r.symbol, r.decided_ns): r for r in results}
    # D2 arrived first (15:00:01.100Z) and matched, consuming 60 submitted shares even though filledShares=0.
    assert by_key[s2.key].executable_matched is True
    # D1 arrived second (15:00:02.000Z) and was blocked by anti-reuse with 40 remaining shares.
    assert by_key[s1.key].executable_matched is False
    assert by_key[s1.key].executable_status == BookStatus.DEPTH
    assert by_key[s1.key].stale_quantity_reuse_blocked is True
    assert by_key[s1.key].executable_remaining_shares == 40


def test_four_stage_drift_skips_orders_outside_snippet_coverage(tmp_path: Path):
    d_iso = "2026-12-15T15:00:00Z"
    d_ns = parse_iso_utc_ns(d_iso)
    sel_rows = [
        {
            "session": "2026-12-15",
            "decided": d_iso,
            "symbol": "AAPL",
            "side": "LONG",
            "shares": 10,
            "limitMicros": 200_000_000,
            "stopMicros": 199_000_000,
            "stopLimitMicros": 198_900_000,
            "targetMicros": 200_500_000,
            "setup": "SUPPORT_RECOVERY",
        }
    ]
    # Snippet ends at +50ms, while acceptedAt is +100ms (>= snippet.endNs).
    sub_rows = [
        _make_submitted_row(
            decided=d_iso,
            intent_at="2026-12-15T15:00:00.010Z",
            submitted_at="2026-12-15T15:00:00.020Z",
            accepted_at="2026-12-15T15:00:00.100Z",
            shares=10,
            filled_shares=10,
            fill_count=1,
            outcome="FILLED",
        )
    ]
    trip = ObservedTrip(
        "AAPL",
        "LONG",
        d_iso,
        d_ns,
        "2026-12-15T15:00:00.010Z",
        d_ns + 10 * NS_PER_MS,
        "2026-12-15T15:00:00.200Z",
        d_ns + 200 * NS_PER_MS,
        "2026-12-15T15:00:00.200Z",
        d_ns + 200 * NS_PER_MS,
        "2026-12-15T15:01:00Z",
        d_ns + 60 * NS_PER_SEC,
        "2026-12-15T15:01:00Z",
        d_ns + 60 * NS_PER_SEC,
        10,
        10 * 200_000_000,
        10 * 200_100_000,
        None,
        None,
    )
    obs_obj = {
        "protocol": "bayn.jev.protocol.v49",
        "trips": [
            {
                "symbol": trip.symbol,
                "side": trip.side,
                "decided": trip.decided,
                "placed": trip.placed,
                "firstFillAt": trip.first_fill_at,
                "lastEntryAt": trip.last_entry_at,
                "firstExitAt": trip.first_exit_at,
                "lastExitAt": trip.last_exit_at,
                "shares": trip.shares,
                "entryMicros": trip.entry_micros,
                "exitMicros": trip.exit_micros,
            }
        ],
        "feesMicrosByDay": compute_q4_2026_session_fees_micros([trip]),
    }
    snip_rows = [
        {
            "symbol": "AAPL",
            "decided": d_iso,
            "startNs": d_ns - NS_PER_SEC,
            "endNs": d_ns + 50 * NS_PER_MS,
            "quotes": [[d_ns, 199_980_000, 199_990_000, 100, 100, ["R"]]],
        }
    ]
    sp, op, subp, qp = _write_synthetic_bundle(
        tmp_path,
        selected_rows=sel_rows,
        observed_obj=obs_obj,
        submitted_rows=sub_rows,
        snippet_rows=snip_rows,
        gzip_snippets=False,
    )
    rep = run_study(
        selected_path=sp,
        observed_path=op,
        submitted_path=subp,
        snippets_path=qp,
        run_causality_check=True,
    ).report
    assert rep["causality_verification"]["passed"] is True
    assert rep["entry_cost_decomposition"]["paired_valid_all_stages_filled_count"] == 0


def test_single_byte_source_and_changed_path_toctou_protection(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    d_iso = "2026-12-15T15:00:00Z"
    d_ns = parse_iso_utc_ns(d_iso)
    sel_rows = [
        {
            "session": "2026-12-15",
            "decided": d_iso,
            "symbol": "AAPL",
            "side": "LONG",
            "shares": 10,
            "limitMicros": 200_000_000,
            "stopMicros": 199_000_000,
            "stopLimitMicros": 198_900_000,
            "targetMicros": 200_500_000,
            "setup": "SUPPORT_RECOVERY",
        }
    ]
    sub_rows = [
        _make_submitted_row(decided=d_iso, shares=10, filled_shares=10, fill_count=1, outcome="FILLED"),
    ]
    obs_obj = {
        "protocol": "bayn.jev.protocol.v49",
        "trips": [
            {
                "symbol": "AAPL",
                "side": "LONG",
                "decided": d_iso,
                "placed": d_iso,
                "firstFillAt": d_iso,
                "lastEntryAt": d_iso,
                "firstExitAt": d_iso,
                "lastExitAt": d_iso,
                "shares": 10,
                "entryMicros": 2_000_000_000,
                "exitMicros": 2_001_000_000,
            }
        ],
        "feesMicrosByDay": {"2026-12-15": 60_000},
    }
    snip_line = json.dumps(
        {
            "symbol": "AAPL",
            "decided": d_iso,
            "startNs": d_ns - NS_PER_SEC,
            "endNs": d_ns + 60 * NS_PER_SEC,
            "quotes": [[d_ns, 199_990_000, 200_000_000, 100, 100, ["R"]]],
        }
    )
    sel_p, obs_p, sub_p, snip_plain_p = _write_synthetic_bundle(
        tmp_path,
        selected_rows=sel_rows,
        observed_obj=obs_obj,
        submitted_rows=sub_rows,
        snippet_rows=[json.loads(snip_line)],
        gzip_snippets=False,
    )
    # Multi-member gzip file to exercise streaming EOF draining across members.
    snip_gz_p = tmp_path / "snippets_multi.ndjson.gz"
    snip_gz_p.write_bytes(gzip.compress((snip_line + "\n").encode("utf-8")) + gzip.compress(b"\n"))

    expected_shas = {p: sha256_file(p) for p in (sel_p, obs_p, sub_p, snip_plain_p, snip_gz_p)}

    # 1) Mutate JSON files immediately after the single Path.read_bytes call:
    #    parsed data and returned digest MUST still reflect original bytes (zero re-open!).
    orig_read_bytes = Path.read_bytes
    read_counts: dict[Path, int] = {}

    def _mutating_read_bytes(self: Path) -> bytes:
        data = orig_read_bytes(self)
        resolved = self.resolve()
        read_counts[resolved] = read_counts.get(resolved, 0) + 1
        if resolved in (sel_p.resolve(), sub_p.resolve(), obs_p.resolve()):
            self.write_bytes(b"TAMPERED_AFTER_FIRST_READ")
        return data

    # 2) Mutate snippet files (plain + multi-member gz) immediately after the single Path.open:
    #    open stream MUST parse and hash the original inode bytes exactly once!
    orig_open = Path.open
    open_counts: dict[Path, int] = {}

    def _mutating_open(self: Path, *args, **kwargs):
        resolved = self.resolve()
        mode = args[0] if args else kwargs.get("mode", "r")
        if resolved in (snip_plain_p.resolve(), snip_gz_p.resolve()) and "r" in mode:
            open_counts[resolved] = open_counts.get(resolved, 0) + 1
            fh = orig_open(self, *args, **kwargs)
            # Replace path via unlink + raw write so the open fd holds original bytes while path changes.
            self.unlink()
            with orig_open(self, "wb") as replacement:
                replacement.write(b"TAMPERED_REPLACED_PATH")
            return fh
        return orig_open(self, *args, **kwargs)

    monkeypatch.setattr(Path, "read_bytes", _mutating_read_bytes)
    monkeypatch.setattr(Path, "open", _mutating_open)

    sel, sel_sha = load_selected_decisions(sel_p, expected_shas[sel_p])
    assert sel_sha == expected_shas[sel_p]
    assert len(sel) == 1
    assert read_counts[sel_p.resolve()] == 1

    subs, sub_map, sub_sha = load_submitted_orders(sub_p, sel, expected_shas[sub_p])
    assert sub_sha == expected_shas[sub_p]
    assert len(subs) == 1
    assert read_counts[sub_p.resolve()] == 1

    obs, obs_sha = load_observed_tape(obs_p, sel, sub_map, expected_shas[obs_p])
    assert obs_sha == expected_shas[obs_p]
    assert len(obs.trips) == 1
    assert read_counts[obs_p.resolve()] == 1

    snips_plain, plain_sha = load_quote_snippets(snip_plain_p, sel, expected_shas[snip_plain_p])
    assert plain_sha == expected_shas[snip_plain_p]
    assert len(snips_plain) == 1
    assert open_counts[snip_plain_p.resolve()] == 1

    snips_gz, gz_sha = load_quote_snippets(snip_gz_p, sel, expected_shas[snip_gz_p])
    assert gz_sha == expected_shas[snip_gz_p]
    assert len(snips_gz) == 1
    assert open_counts[snip_gz_p.resolve()] == 1

    # Restore original methods and confirm stale expected SHA-256 now fails closed with ValueError.
    monkeypatch.undo()
    with pytest.raises(ValueError, match="SHA-256 mismatch"):
        load_selected_decisions(sel_p, expected_shas[sel_p])
    with pytest.raises(ValueError, match="SHA-256 mismatch"):
        load_submitted_orders(sub_p, sel, expected_shas[sub_p])
    with pytest.raises(ValueError, match="SHA-256 mismatch"):
        load_observed_tape(obs_p, sel, sub_map, expected_shas[obs_p])
    with pytest.raises(ValueError, match="SHA-256 mismatch"):
        load_quote_snippets(snip_plain_p, sel, expected_shas[snip_plain_p])
    # Corrupted gzip bytes with stale expected SHA-256 must report SHA-256 mismatch (not raw BadGzipFile).
    with pytest.raises(ValueError, match="SHA-256 mismatch"):
        load_quote_snippets(snip_gz_p, sel, expected_shas[snip_gz_p])


def test_output_input_alias_and_output_collision_protection(tmp_path: Path):
    d_iso = "2026-12-15T15:00:00Z"
    d_ns = parse_iso_utc_ns(d_iso)
    sel_rows = [
        {
            "session": "2026-12-15",
            "decided": d_iso,
            "symbol": "AAPL",
            "side": "LONG",
            "shares": 10,
            "limitMicros": 200_000_000,
            "stopMicros": 199_000_000,
            "stopLimitMicros": 198_900_000,
            "targetMicros": 200_500_000,
            "setup": "SUPPORT_RECOVERY",
        }
    ]
    sub_rows = [
        _make_submitted_row(
            decided=d_iso,
            shares=10,
            filled_shares=0,
            fill_count=0,
            outcome="CANCELED",
            cancel_started_at="2026-12-15T15:00:09Z",
        )
    ]
    obs_obj = {"protocol": "bayn.jev.protocol.v49", "trips": [], "feesMicrosByDay": {}}
    snip_rows = [
        {
            "symbol": "AAPL",
            "decided": d_iso,
            "startNs": d_ns - NS_PER_SEC,
            "endNs": d_ns + 60 * NS_PER_SEC,
            "quotes": [[d_ns, 199_990_000, 200_000_000, 100, 100, ["R"]]],
        }
    ]
    sel_p, obs_p, sub_p, snip_p = _write_synthetic_bundle(
        tmp_path,
        selected_rows=sel_rows,
        observed_obj=obs_obj,
        submitted_rows=sub_rows,
        snippet_rows=snip_rows,
        gzip_snippets=False,
    )
    orig_bytes = {p: p.read_bytes() for p in (sel_p, obs_p, sub_p, snip_p)}

    base_args = [
        "--selected",
        str(sel_p),
        "--observed",
        str(obs_p),
        "--submitted",
        str(sub_p),
        "--snippets",
        str(snip_p),
    ]
    out_p = tmp_path / "out.json"
    md_p = tmp_path / "out.md"
    sums_p = tmp_path / "SHA256SUMS.txt"

    # Direct and symlink input-alias collisions for every output flag
    for inp in (sel_p, obs_p, sub_p, snip_p):
        alias = tmp_path / f"alias_{inp.name}"
        alias.symlink_to(inp)
        for target_path in (inp, alias):
            with pytest.raises(ValueError, match="report output must be distinct from every input"):
                main([*base_args, "--output", str(target_path), "--summary-md", str(md_p), "--sha256sums", str(sums_p)])
            with pytest.raises(ValueError, match="report output must be distinct from every input"):
                main(
                    [*base_args, "--output", str(out_p), "--summary-md", str(target_path), "--sha256sums", str(sums_p)]
                )
            with pytest.raises(ValueError, match="report output must be distinct from every input"):
                main([*base_args, "--output", str(out_p), "--summary-md", str(md_p), "--sha256sums", str(target_path)])

    # Direct write_verified_text symlink alias rejection
    sel_alias = tmp_path / "direct_alias.json"
    sel_alias.symlink_to(sel_p)
    with pytest.raises(ValueError, match="report output must be distinct from every input"):
        write_verified_text(sel_alias, "overwrite", inputs=[sel_p])

    # Output-to-output collisions (direct and via symlink)
    out_alias = tmp_path / "out_alias.json"
    out_alias.symlink_to(out_p)
    for bad_md, bad_sums in (
        (out_p, sums_p),
        (out_alias, sums_p),
        (md_p, out_p),
        (md_p, out_alias),
        (md_p, md_p),
    ):
        with pytest.raises(ValueError, match="output paths must be distinct from each other"):
            main([*base_args, "--output", str(out_p), "--summary-md", str(bad_md), "--sha256sums", str(bad_sums)])

    # Verify zero inputs were modified and zero outputs were written on rejected calls
    for p, content in orig_bytes.items():
        assert p.read_bytes() == content
    assert not out_p.exists()
    assert not md_p.exists()
    assert not sums_p.exists()
