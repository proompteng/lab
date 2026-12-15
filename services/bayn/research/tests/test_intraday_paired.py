"""Recorded Jev outcomes can be omitted but never replaced by the research filters."""

from dataclasses import FrozenInstanceError, replace
from fractions import Fraction
from itertools import product

import pytest

from bayn_research.intraday.lagged import WINDOW
from bayn_research.intraday.lagged_replay import Candidate
from bayn_research.intraday.paired import Approval, Fill, RiskRejection, Slot, Vote, compare

T = 1_795_442_400_000_000_000
D = 1_000_000
LONG = Slot(Candidate("a", "AAA", "one", True, 1, 7, 110 * D, 2.0), T, "a" * 64)
SHORT = Slot(Candidate("b", "BBB", "two", True, -1, 6, 80 * D, 2.5), T + WINDOW, "b" * 64)
EMPTY = Slot(Candidate("c", "AAA", "three", True, 1, 6, 101 * D, 2.0), T + 2 * WINDOW, "c" * 64)

# Actual approved limits and sizes can differ from the research proposals.
BOOK = {
    LONG: Approval(
        10, 100 * D, (Fill(T + 1, 4, 100 * D), Fill(T + 2, 5, 99 * D), Fill(T + 3, -6, 98 * D), Fill(T + 4, -3, 98 * D))
    ),
    SHORT: Approval(8, 90 * D, (Fill(T + WINDOW + 1, -5, 91 * D), Fill(T + WINDOW + 2, 5, 88 * D))),
    EMPTY: Approval(6, 101 * D, ()),
}


def vote(slot, omit=False):
    return Vote(slot.as_of_ns - 1, slot.as_of_ns + WINDOW, omit)


def trial(filters, *, book=BOOK, roster=tuple(BOOK), fees=20_000, net=1_980_000):
    return compare(roster, book, filters, fees_micros=fees, net_micros=net)


def test_actual_terms_and_independent_filters():
    # -13 on the long, +15 on the short. Same 2 cents charged to each book.
    left = {k: vote(k, k != SHORT) for k in BOOK}
    right = {k: vote(k, k == SHORT) for k in BOOK}
    variants = {"first": left, "second": right}
    result = trial(variants)
    assert result == trial(dict(reversed(variants.items()))) and result["first"] == trial({"first": left})["first"]
    first, second = result["first"], result["second"]
    assert first.omitted == ("a", "c") and second.omitted == ("b",)
    assert first.kept == ("b",) and second.kept == ("a", "c")
    assert first.gaps == () and first.control.net_micros == 1_980_000
    assert first.control == second.control
    assert first.control.filled == 2 and first.control.turnover_micros == 2672 * D
    assert first.shadow.filled == 1 and first.shadow.net_micros == 14_980_000
    assert second.shadow.net_micros == -13_020_000 and second.shadow.turnover_micros == 1777 * D
    assert first.shadow.stressed(5) == Fraction(14_980_000) - Fraction(895 * D * 5, 10_000)
    left.clear()
    assert first.omitted == ("a", "c") and second == trial({"second": right})["second"]


def test_stale_missing_and_late_votes_do_not_receive_a_complete_score():
    valid = {s: vote(s) for s in BOOK}
    thin = {LONG: Vote(T - WINDOW, T, True), SHORT: Vote(SHORT.as_of_ns + 1, SHORT.as_of_ns + 2, True)}
    result = trial({"control-copy": valid, "partial": thin})
    assert result["control-copy"].control == result["control-copy"].shadow
    partial = result["partial"]
    assert partial.gaps == (("a", "stale"), ("b", "late"), ("c", "missing"))
    assert partial.shadow is None and partial.omitted == partial.kept == ()
    assert partial.paired_delta_micros is None
    sparse = trial({"sparse": {LONG: vote(LONG, True)}})["sparse"]
    assert sparse.shadow is None and sparse.paired_delta_micros == 13 * D


def test_no_fills_require_evidence_and_fees_stay_charged():
    out = trial({"all": {s: vote(s, True) for s in BOOK}})["all"]
    assert out.shadow.net_micros == -20_000 and out.shadow.turnover_micros == out.shadow.filled == 0
    empty = trial({"blank": {}}, book={}, roster=(), net=-20_000)["blank"]
    assert empty.shadow == empty.control and empty.control.filled == 0
    assert empty.paired_delta_micros is None
    with pytest.raises(ValueError):
        trial({"all": {}}, book={LONG: BOOK[LONG], SHORT: BOOK[SHORT]})


def test_boundaries_and_clock_substitution_are_local_to_a_filter():
    rules = {s: Vote(s.as_of_ns, s.as_of_ns + 1, False) for s in BOOK}
    stale = replace(EMPTY, as_of_ns=EMPTY.as_of_ns - 1)
    renamed = replace(LONG, candidate=replace(LONG.candidate, proposal="different"))
    result = trial({"a": rules, "b": {**rules, stale: vote(stale)}, "c": {renamed: vote(renamed)}})
    assert result["a"].shadow == result["a"].control
    for k in ("b", "c"):
        assert result[k].shadow is None and result[k].paired_delta_micros is None
        assert all(reason == "mismatch" for _, reason in result[k].gaps)
    with pytest.raises(ValueError):
        trial({"test": rules}, roster=[LONG, LONG, SHORT, EMPTY])
    with pytest.raises(ValueError):
        trial({"test": rules}, roster=[LONG, SHORT, stale])


def test_invalid_vote_cannot_abort_an_independent_comparison():
    rules = {s: vote(s, True) for s in BOOK}
    pair = trial({"good": rules, "broken": {**rules, SHORT: "retain"}})
    assert pair["good"].omitted == ("a", "b", "c")
    assert pair["broken"].shadow is None and pair["broken"].gaps == (("b", "invalid"),)
    assert pair["broken"].paired_delta_micros == 13 * D


def test_another_decision_cannot_reuse_evidence_from_the_same_cycle():
    prior = replace(LONG, decision_hash="d" * 64)
    result = trial({"wrong": {prior: vote(LONG)}})["wrong"]
    assert result.shadow is None and result.paired_delta_micros is None
    duplicate = replace(SHORT, decision_hash=LONG.decision_hash)
    with pytest.raises(ValueError):
        trial(
            {"same": {}},
            roster=(LONG, duplicate, EMPTY),
            book={LONG: BOOK[LONG], duplicate: BOOK[SHORT], EMPTY: BOOK[EMPTY]},
        )


def test_rejected_proposals_and_bad_clocks_never_enter():
    with pytest.raises(ValueError):
        replace(LONG, candidate=replace(LONG.candidate, selected=False))
    for v in (True, float(T), 0):
        with pytest.raises(ValueError):
            replace(LONG, as_of_ns=v)
    with pytest.raises(ValueError):
        replace(LONG, decision_hash="unbound")
    for args in ((T, T, True), (T, T + 1, 1), (0, T, False), (T, True, True), (T, T + 3 * WINDOW + 1, False)):
        with pytest.raises(ValueError):
            Vote(*args)


@pytest.mark.parametrize(
    "fills",
    [
        (Fill(T, 1, 100 * D), Fill(T + 1, -1, 101 * D)),
        (Fill(T + 1, 1, 100 * D),),
        (Fill(T + 1, 1, 100 * D + 1), Fill(T + 2, -1, 99 * D)),
        (Fill(T + 1, -1, 100 * D), Fill(T + 2, 1, 99 * D)),
        (Fill(T + 1, 11, 100 * D), Fill(T + 2, -11, 99 * D)),
        (Fill(T + 1, 1, 100 * D), Fill(T + 1, -1, 99 * D)),
        (Fill(T + 1, 1, 100 * D), Fill(T + 2, -2, 100 * D), Fill(T + 3, 1, 100 * D)),
        (Fill(T + 1, 1, 100 * D), Fill(T + 2, -1, 100 * D), Fill(T + 3, 1, 100 * D), Fill(T + 4, -1, 100 * D)),
        (Fill(T + 1, 2, 100 * D), Fill(T + 2, -1, 100 * D), Fill(T + 3, 1, 100 * D), Fill(T + 4, -2, 100 * D)),
    ],
)
def test_malformed_control_fails_even_if_omitted(fills):
    # Supply a matching cash total to isolate the ledger checks.
    net = -sum(x.shares * x.price_micros for x in fills)
    with pytest.raises(ValueError):
        trial(
            {"veto": {LONG: vote(LONG, True)}},
            book={LONG: Approval(10, 100 * D, fills)},
            roster=(LONG,),
            fees=0,
            net=net,
        )


def test_cash_and_identity_are_exact():
    for args in (dict(net=1_980_001), dict(net=True), dict(fees=-1, net=2_000_001), dict(fees=20_000.0)):
        with pytest.raises(ValueError):
            trial({"a": {}}, **args)
    with pytest.raises(ValueError):
        trial({" ": {}})
    with pytest.raises(ValueError):
        trial({"bad": {}}, book={**BOOK, SHORT: replace(BOOK[SHORT], limit_micros=91 * D + 1)})
    for k in (True, 0, 0.1):
        with pytest.raises(ValueError):
            trial({"bad": {}}, book={**BOOK, LONG: replace(BOOK[LONG], shares=k)})
    assert trial({"k": {}})["k"].control.stressed(0) == 1_980_000
    for k in (True, -1, 0.1):
        with pytest.raises(ValueError):
            trial({"k": {}})["k"].control.stressed(k)


def test_missing_evidence_limits_daily_payout_without_awarding_a_score():
    # From -13 and +15 gross with fixed $0.02 in fees, only the two
    # unobserved choices may change. Missing nonfills do not widen the range.
    results = trial(
        {
            "none": {},
            "known": {LONG: vote(LONG), SHORT: vote(SHORT, True)},
            "partial": {LONG: vote(LONG, True), EMPTY: vote(EMPTY)},
            "timed": {LONG: Vote(T - 10, T, False), SHORT: Vote(T + WINDOW + 1, T + WINDOW + 2, True)},
        }
    )
    assert results["none"].net_bounds(0) == (-13_020_000, 14_980_000)
    assert results["timed"].net_bounds(0) == results["none"].net_bounds(0)
    assert results["known"].net_bounds(0) == (-13_020_000, -13_020_000)
    assert results["partial"].net_bounds(0) == (-20_000, 14_980_000)
    for result in results.values():
        assert result.shadow is None
        with pytest.raises(ValueError):
            result.net_bounds(True)


def test_malformed_or_foreign_votes_do_not_get_an_envelope():
    bad_slot = replace(LONG, decision_hash="d" * 64)
    results = trial({"bad": {LONG: False}, "foreign": {bad_slot: vote(LONG)}, "good": {LONG: vote(LONG, True)}})
    assert results["bad"].net_bounds(0) is None
    assert results["foreign"].net_bounds(0) is None
    assert results["good"].net_bounds(0) == (-20_000, 14_980_000)
    empty = trial({"valid": {}, "foreign": {SHORT: vote(SHORT)}}, roster=(), book={}, net=-20_000)
    assert empty["valid"].net_bounds(5) == (-20_000, -20_000)
    assert empty["foreign"].net_bounds(5) is None


def test_bounds_match_every_completion_even_when_stress_flips_a_winner():
    roster = tuple(BOOK)
    # Exhaust all 27 states of a partial vote, including no gaps.
    for states in product((True, False, None), repeat=len(roster)):
        seen = {s: vote(s, omit) for s, omit in zip(roster, states, strict=True) if omit is not None}
        partial = trial({"rule": seen})["rule"]
        full = []
        for bits in product((True, False), repeat=states.count(None)):
            unseen = (s for s in roster if s not in seen)
            completed = {**seen, **{s: vote(s, o) for s, o in zip(unseen, bits, strict=True)}}
            full.append(trial({"rule": completed})["rule"].shadow)
        for bp in (0, 1, 5, 200):
            possible = [b.stressed(bp) for b in full]
            assert partial.net_bounds(bp) == (min(possible), max(possible))
        assert (partial.shadow is None) == (None in states)


DENIED = Slot(Candidate("d", "DDD", "four", True, 1, 5, 95 * D, 2.0), T + 3 * WINDOW, "d" * 64)
DENIED_TWO = Slot(Candidate("e", "EEE", "five", True, -1, 4, 75 * D, 2.0), T + 4 * WINDOW, "e" * 64)


def reject(slot):
    return RiskRejection(slot.candidate.cycle, slot.decision_hash, "BLOCKED_RISK", 0, 0)


def test_risk_rejection_requires_explicit_terminal_zero_proof():
    for missing in (("d", "d" * 64), ("d", "d" * 64, "BLOCKED_RISK"), ("d", "d" * 64, "BLOCKED_RISK", 0)):
        with pytest.raises(TypeError):
            RiskRejection(*missing)
    proof = reject(DENIED)
    with pytest.raises(FrozenInstanceError):
        proof.orders = 1
    for cycle in ("", "   ", None, 123):
        with pytest.raises(ValueError):
            RiskRejection(cycle, "d" * 64, "BLOCKED_RISK", 0, 0)
    for digest in ("", "unbound", "D" * 64, "d" * 63, "d" * 65, "g" * 64, "d" * 64 + "\n", None):
        with pytest.raises(ValueError):
            RiskRejection("d", digest, "BLOCKED_RISK", 0, 0)
    for reason in (
        None,
        "",
        "PENDING",
        "ACTIVE",
        "COMPLETED",
        "NO_TRADE",
        "BLOCKED",
        "BLOCKED_RECONCILIATION",
        "BLOCKED_UNRESOLVED_MUTATION",
        "BLOCKED_AUTHORITY",
        "blocked_risk",
        "BLOCKED_RISK ",
        True,
        0,
    ):
        with pytest.raises(ValueError):
            RiskRejection("d", "d" * 64, reason, 0, 0)
    for intents, orders in (
        (False, 0),
        (0, False),
        (True, 0),
        (0, True),
        (1, 0),
        (0, 1),
        (-1, 0),
        (0, -1),
        (0.0, 0),
        (0, 0.0),
        ("0", 0),
        (0, None),
    ):
        with pytest.raises(ValueError):
            RiskRejection("d", "d" * 64, "BLOCKED_RISK", intents, orders)
    with pytest.raises(ValueError):
        Slot(replace(DENIED.candidate, selected=False), DENIED.as_of_ns, DENIED.decision_hash)


def test_risk_rejection_misbinding_overlap_and_tampering_fail_closed():
    mixed_roster = (LONG, SHORT, EMPTY, DENIED)
    mixed_book = {**BOOK, DENIED: reject(DENIED)}

    # Misbound cycle or digest, or swapped across two denied slots.
    with pytest.raises(ValueError):
        trial({"a": {}}, roster=mixed_roster, book={**BOOK, DENIED: reject(DENIED_TWO)})
    with pytest.raises(ValueError):
        trial(
            {"a": {}},
            roster=mixed_roster,
            book={**BOOK, DENIED: RiskRejection("x", DENIED.decision_hash, "BLOCKED_RISK", 0, 0)},
        )
    with pytest.raises(ValueError):
        trial(
            {"a": {}},
            roster=mixed_roster,
            book={**BOOK, DENIED: RiskRejection("d", "f" * 64, "BLOCKED_RISK", 0, 0)},
        )
    with pytest.raises(ValueError):
        trial(
            {"a": {}},
            roster=(DENIED, DENIED_TWO),
            book={DENIED: reject(DENIED_TWO), DENIED_TWO: reject(DENIED)},
            net=-20_000,
        )

    # Missing, extra, or non-typed resolutions fail closed.
    with pytest.raises(ValueError):
        trial({"a": {}}, roster=mixed_roster, book=BOOK)
    with pytest.raises(ValueError):
        trial({"a": {}}, roster=tuple(BOOK), book=mixed_book)
    for bad in (None, "BLOCKED_RISK", {}):
        with pytest.raises(ValueError):
            trial({"a": {}}, roster=mixed_roster, book={**BOOK, DENIED: bad})

    # Reject/approve overlap by duplicate slot, cycle, digest, or hybrid subclass.
    with pytest.raises(ValueError):
        trial({"a": {}}, roster=(LONG, LONG, SHORT, EMPTY), book=BOOK)
    dup_cycle = replace(LONG, decision_hash="e" * 64)
    with pytest.raises(ValueError):
        trial(
            {"a": {}},
            roster=(LONG, dup_cycle, SHORT, EMPTY),
            book={**BOOK, dup_cycle: reject(dup_cycle)},
        )
    dup_hash = replace(DENIED, decision_hash=LONG.decision_hash)
    with pytest.raises(ValueError):
        trial(
            {"a": {}},
            roster=(LONG, dup_hash, SHORT, EMPTY),
            book={**BOOK, dup_hash: reject(dup_hash)},
        )

    class Hybrid(Approval, RiskRejection):
        pass

    class SubRejection(RiskRejection):
        pass

    with pytest.raises(ValueError):
        trial({"a": {}}, roster=mixed_roster, book={**BOOK, DENIED: SubRejection("d", "d" * 64, "BLOCKED_RISK", 0, 0)})
    hybrid = object.__new__(Hybrid)
    for k, v in (
        ("shares", 5),
        ("limit_micros", 95 * D),
        ("fills", ()),
        ("cycle", "d"),
        ("decision_hash", "d" * 64),
        ("terminal_reason", "BLOCKED_RISK"),
        ("intents", 0),
        ("orders", 0),
    ):
        object.__setattr__(hybrid, k, v)
    with pytest.raises(ValueError):
        trial({"a": {}}, roster=mixed_roster, book={**BOOK, DENIED: hybrid})

    # Post-construction tampering fails closed at the compare boundary.
    for attr, bad_val in (("intents", 1), ("orders", False), ("terminal_reason", "ACTIVE")):
        tampered = reject(DENIED)
        object.__setattr__(tampered, attr, bad_val)
        with pytest.raises(ValueError):
            trial({"a": {}}, roster=mixed_roster, book={**BOOK, DENIED: tampered})

    # Container and reconciliation invariants still fail closed.
    with pytest.raises(ValueError):
        trial({"a": {}}, roster=set(mixed_roster), book=mixed_book)
    with pytest.raises(ValueError):
        trial({"a": {}}, roster=mixed_roster, book=list(mixed_book.items()))
    with pytest.raises(ValueError):
        trial({"a": {}}, roster=(*tuple(BOOK), "d"), book=mixed_book)
    with pytest.raises(ValueError):
        trial({"a": {}}, roster=mixed_roster, book=mixed_book, net=1_980_001)


def test_mixed_selections_isolate_risk_rejections_and_ignore_optional_denied_votes():
    approved_votes = {LONG: vote(LONG, True), SHORT: vote(SHORT, False), EMPTY: vote(EMPTY, True)}
    base = trial({"rule": approved_votes})["rule"]
    assert base.risk_rejected == ()

    roster = (LONG, DENIED, SHORT, EMPTY)
    settled = {**BOOK, DENIED: reject(DENIED)}
    results = trial(
        {
            "absent": approved_votes,
            "omit": {**approved_votes, DENIED: vote(DENIED, True)},
            "keep": {**approved_votes, DENIED: vote(DENIED, False)},
            "late": {**approved_votes, DENIED: Vote(DENIED.as_of_ns + 1, DENIED.as_of_ns + 2, True)},
            "stale": {**approved_votes, DENIED: Vote(DENIED.as_of_ns - WINDOW, DENIED.as_of_ns, False)},
            "only_denied": {DENIED: vote(DENIED, True)},
        },
        roster=roster,
        book=settled,
    )
    ref = results["absent"]
    for name in ("omit", "keep", "late", "stale"):
        assert results[name] == ref
    assert ref.risk_rejected == ("d",)
    assert ref.kept == base.kept == ("b",)
    assert ref.omitted == base.omitted == ("a", "c")
    assert ref.gaps == base.gaps == ()
    assert ref.control == base.control
    assert ref.control.filled == 2 and ref.control.turnover_micros == 2672 * D and ref.control.net_micros == 1_980_000
    assert ref.shadow == base.shadow
    assert ref.shadow.filled == 1 and ref.shadow.turnover_micros == 895 * D and ref.shadow.net_micros == 14_980_000
    assert ref.paired_delta_micros == base.paired_delta_micros == 13 * D
    assert ref.net_bounds(5) == base.net_bounds(5) == (ref.shadow.stressed(5), ref.shadow.stressed(5))

    only = results["only_denied"]
    assert only.risk_rejected == ("d",)
    assert only.kept == only.omitted == ()
    assert only.gaps == (("a", "missing"), ("b", "missing"), ("c", "missing"))
    assert only.shadow is None and only.paired_delta_micros is None
    assert only.net_bounds(0) == (-13_020_000, 14_980_000)


def test_zero_approved_risk_rejections_preserve_posted_charges_and_fail_foreign_votes():
    roster = (DENIED, DENIED_TWO)
    settled = {DENIED: reject(DENIED), DENIED_TWO: reject(DENIED_TWO)}
    wrong_hash = replace(DENIED, decision_hash="f" * 64)
    results = trial(
        {
            "empty": {},
            "voted": {DENIED: vote(DENIED, True), DENIED_TWO: vote(DENIED_TWO, False)},
            "foreign": {LONG: vote(LONG, True)},
            "wrong_hash": {wrong_hash: vote(DENIED)},
            "bad_value": {DENIED: "retain"},
        },
        roster=roster,
        book=settled,
        fees=20_000,
        net=-20_000,
    )
    clean = results["empty"]
    assert results["voted"] == clean
    assert clean.control == clean.shadow
    assert clean.control.filled == 0 and clean.control.turnover_micros == 0 and clean.control.net_micros == -20_000
    assert clean.kept == clean.omitted == clean.gaps == ()
    assert clean.risk_rejected == ("d", "e")
    assert clean.paired_delta_micros is None
    assert clean.net_bounds(0) == (Fraction(-20_000), Fraction(-20_000))
    assert clean.net_bounds(5) == (Fraction(-20_000), Fraction(-20_000))
    for name in ("foreign", "wrong_hash", "bad_value"):
        bad = results[name]
        assert bad.shadow is None and bad.paired_delta_micros is None and bad.net_bounds(5) is None
        assert bad.kept == bad.omitted == bad.gaps == () and bad.risk_rejected == ("d", "e")
    with pytest.raises(ValueError):
        trial({"empty": {}}, roster=roster, book=settled, fees=20_000, net=0)


def test_sibling_comparisons_stay_isolated_with_rejected_selections():
    roster = [LONG, DENIED, SHORT, EMPTY]
    settled = {**BOOK, DENIED: reject(DENIED)}
    left = {k: vote(k, k != SHORT) for k in BOOK}
    right = {**{k: vote(k, k == SHORT) for k in BOOK}, DENIED: vote(DENIED, True)}
    wrong_hash = replace(DENIED, decision_hash="f" * 64)
    wrong_clock = replace(DENIED, as_of_ns=DENIED.as_of_ns - 1)

    pair = trial({"first": left, "second": right}, roster=roster, book=settled)
    assert pair == trial({"second": right, "first": left}, roster=roster, book=settled)
    assert pair["first"] == trial({"first": left}, roster=roster, book=settled)["first"]
    assert pair["second"] == trial({"second": right}, roster=roster, book=settled)["second"]

    mixed = trial(
        {
            "good": left,
            "wrong_hash": {**left, wrong_hash: vote(DENIED)},
            "wrong_clock": {**left, wrong_clock: vote(wrong_clock)},
            "bad_denied": {**left, DENIED: False},
            "bad_approved": {**left, SHORT: "retain"},
        },
        roster=roster,
        book=settled,
    )
    assert mixed["good"] == pair["first"]
    for name in ("wrong_hash", "wrong_clock", "bad_denied"):
        bad = mixed[name]
        assert bad.shadow is None and bad.paired_delta_micros is None and bad.net_bounds(0) is None
        assert bad.kept == bad.omitted == () and bad.risk_rejected == ("d",)
        assert bad.gaps == (("a", "mismatch"), ("b", "mismatch"), ("c", "mismatch"))
    broken = mixed["bad_approved"]
    assert broken.shadow is None and broken.net_bounds(0) is None
    assert broken.omitted == ("a", "c") and broken.gaps == (("b", "invalid"),) and broken.risk_rejected == ("d",)
    assert broken.paired_delta_micros == 13 * D

    left.clear()
    roster.clear()
    settled.clear()
    assert pair["first"].omitted == ("a", "c") and pair["first"].risk_rejected == ("d",)
    replayed = trial({"second": right}, roster=(LONG, DENIED, SHORT, EMPTY), book={**BOOK, DENIED: reject(DENIED)})
    assert pair["second"] == replayed["second"]


def test_mixed_roster_preserves_vote_and_bounds_behavior_for_accepted_slots():
    approved = tuple(BOOK)
    mixed_roster = (LONG, DENIED, SHORT, EMPTY)
    mixed_book = {**BOOK, DENIED: reject(DENIED)}
    denied_options = (
        {},
        {DENIED: vote(DENIED, True)},
        {DENIED: vote(DENIED, False)},
        {DENIED: Vote(DENIED.as_of_ns + 1, DENIED.as_of_ns + 2, True)},
        {DENIED: Vote(DENIED.as_of_ns - WINDOW, DENIED.as_of_ns, False)},
    )
    for states in product((True, False, None), repeat=len(approved)):
        seen = {s: vote(s, omit) for s, omit in zip(approved, states, strict=True) if omit is not None}
        base = trial({"rule": seen})["rule"]
        variants = {f"d{i}": {**seen, **extra} for i, extra in enumerate(denied_options)}
        mixed = trial(variants, roster=mixed_roster, book=mixed_book)
        for result in mixed.values():
            assert result.risk_rejected == ("d",)
            assert result.control == base.control
            assert result.shadow == base.shadow
            assert result.kept == base.kept
            assert result.omitted == base.omitted
            assert result.gaps == base.gaps
            assert result.paired_delta_micros == base.paired_delta_micros
            for bp in (0, 1, 5, 200):
                assert result.net_bounds(bp) == base.net_bounds(bp)
