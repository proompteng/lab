from dataclasses import replace

import pytest

from bayn_research.intraday.brackets import Bracket, compare_targets
from bayn_research.intraday.quotes import TopOfBook

S = 10**9
T = 100 * S
LONG = Bracket(
    shares=55, limit=10000, target=10020, stop=9900, stop_limit=9880, first_ns=T, last_ns=T, deadline_ns=T + 40 * S
)
SHORT = replace(LONG, shares=-55, target=9980, stop=10100, stop_limit=10120)


def q(at, bid, ask, n=60):
    return (T + at, bid, ask, n, n)


def replay(quotes, prints=(), *, position=LONG, arms=None, initial=True):
    if initial:
        quotes = [q(-2, 9999, 10001), *quotes]
        prints = [(-1, 10000), *prints]
    data = list(zip(*quotes, strict=True)) if quotes else [[]] * 5
    book = TopOfBook.from_quotes(*data, shares_per_unit=1)
    return compare_targets(
        position,
        book,
        [T + r[0] for r in prints],
        [r[1] for r in prints],
        [1] * len(prints),
        [r[2] if len(r) > 2 else ["@"] for r in prints],
        targets=arms if arms is not None else {},
    )


def test_each_variant_has_its_own_exit_same_inputs_and_stop():
    quotes = [q(1, 10030, 10031), q(2, 9890, 9891), q(4, 9890, 9891)]
    prints = [(3, 9890)]
    out = replay(quotes, prints, arms={"far": 10100, "same": 10020})
    assert out["control"] == out["same"] == replay(quotes[:1])["control"]
    assert out["control"].price == 10020 and out["control"].at_ns == T + 1
    assert out["far"].reason == "stop" and out["far"].price == 9880
    assert out["far"].at_ns == T + 4 and out["far"].elected_ns == T + 3
    assert out == replay(quotes, prints, arms={"same": 10020, "far": 10100})


def test_sell_short_and_cover_at_ask():
    quotes = [q(1, 9970, 9990), q(2, 9977, 9979), q(3, 10101, 10102), q(5, 10110, 10111)]
    out = replay(quotes, [(4, 10101, ["F"])], position=SHORT, arms={"far": 9900})
    assert (out["control"].price, out["control"].at_ns) == (9980, T + 2)
    assert (out["far"].price, out["far"].at_ns) == (10120, T + 5)


def test_stop_wins_tie_and_never_uses_election_quote():
    out = replay([q(1, 9899, 9900), q(2, 10050, 10051), q(3, 9890, 9892)], [(2, 9899)])
    assert (out["control"].price, out["control"].at_ns) == (9880, T + 3)


def test_trade_outside_spread_or_bad_condition_does_not_elect():
    quotes = [q(1, 9890, 9892), q(3, 10030, 10035)]
    assert replay(quotes, [(2, 9860), (2, 9891, ["T"])])["control"].reason == "target"


def test_stop_below_limit_cannot_fill_on_gap_or_rearm_profit():
    quotes = [q(1, 9890, 9892), q(3, 9800, 9802), q(4, 10040, 10045)]
    out = replay(quotes, [(2, 9892)])["control"]
    assert (out.reason, out.price, out.at_ns) == ("stop", 9880, T + 4)


def test_unconfirmed_cancel_has_no_second_sale_even_after_recovery():
    q0 = [q(1, 9890, 9892), *[q(i * S, 9700, 9701) for i in range(1, 21)], q(20 * S + 3, 10050, 10051)]
    p0 = [(2, 9891), (6 * S + 1, 9701), (15 * S + 1, 9701)]
    out = replay(q0, p0)["control"]
    assert out.reason == "stop_unresolved" and out.price is None and out.elected_ns == T + 2


@pytest.mark.parametrize("stop", [True, False])
def test_possible_partial_blocks_later_full_touch(stop):
    quotes = [q(1, 9890, 9892), q(3, 10040, 10045, 7), q(4, 10090, 10095)]
    out = replay(quotes, [(2, 9891)] if stop else [])["control"]
    assert out.reason == "insufficient_depth" and out.price is None and out.at_ns == T + 3


@pytest.mark.parametrize("stop", [True, False])
def test_protection_during_partial_entry_has_no_mark(stop):
    qs = [q(1, 9890, 9892), q(3, 10040, 10045), q(4, 10050, 10055)]
    out = replay(qs, [(2, 9890)] if stop else [], position=replace(LONG, last_ns=T + 3))
    assert out["control"].price is None and out["control"].reason == "during_entry"


def test_never_read_through_the_mandate_deadline():
    position = replace(LONG, deadline_ns=T + 3)
    out = replay([q(2, 9900, 9910), q(3, 10050, 10055), q(4, 10035, 10036)], position=position)
    assert out["control"].price is None and out["control"].reason == "deadline"


def test_bad_book_and_missing_print_are_not_flat_returns():
    no_print = replay([q(-2, 10000, 10001), q(2, 10040, 10045)], initial=False)
    assert no_print["control"].reason == "gap" and no_print["control"].price is None
    assert replay([], initial=False)["control"].reason == "gap"
    assert replay([q(6 * S, 10040, 10045)])["control"].reason == "gap"
    assert replay([q(1, 10000, 10001), q(3, 10080, 10081)], [(2 * S, 9900)])["control"].price == 10020
    quotes = [q(i * S, 10000, 10001) for i in range(1, 12)] + [q(12 * S, 10040, 10045)]
    assert replay(quotes)["control"].reason == "gap"


def test_ambiguous_or_stale_reference_at_adverse_print_is_unpriced():
    for qs, t in [([q(1, 9890, 9891), q(1, 9892, 9893)], 2), ([q(1, 9890, 9891)], 2 * S)]:
        out = replay([*qs, q(t + 1, 10050, 10051)], [(t, 9891)])
        assert out["control"].reason == "gap" and out["control"].price is None


@pytest.mark.parametrize(
    "overrides",
    [
        {"shares": False},
        {"shares": 0},
        {"limit": 1.0},
        {"target": 9990},
        {"stop": 10000},
        {"stop_limit": 9910},
        {"first_ns": T + 1},
        {"deadline_ns": T},
        {"target": 2**63},
    ],
)
def test_invalid_terms_fail(overrides):
    with pytest.raises(ValueError):
        replay([], position=replace(LONG, **overrides))


def test_refuse_bad_target_substitution_and_clock():
    for arms in ({"control": 10100}, {"": 10100}, {"new": 10015}, {"b": 10100.0}):
        with pytest.raises(ValueError):
            replay([], arms=arms)
    with pytest.raises(ValueError):
        replay([], [(6, 9888), (4, 9887)])


def test_conflicting_touch_before_a_later_exit_is_unresolved():
    offers = [q(1, 10020, 10022, 3), q(1, 10018, 10019), q(2, 10040, 10041)]
    for ordered in [offers, offers[::-1]]:
        out = replay(ordered)["control"]
        assert out.reason == "gap" and out.price is None and out.at_ns == T + 1


def test_exact_depth_and_post_hit_conflict_do_not_change_control():
    offers = [q(1, 10020, 10021, 55), q(2, 10022, 10023), q(2, 10022, 10023, 5)]
    out = replay(offers, arms={"longer": 10050})
    assert out["control"].price == LONG.target
    assert out["longer"].reason == "gap" and out["longer"].at_ns == T + 2


def test_short_does_not_cross_adverse_limit_or_consume_the_wrong_depth():
    position = replace(SHORT, deadline_ns=T + 10)
    out = replay([q(1, 10102, 10103), q(3, 10125, 10130)], [(2, 10103)], position=position)
    assert out["control"].reason == "stop_unresolved" and out["control"].price is None
    thin = (T + 4, 10100, 10110, 600, 7)
    out = replay([q(1, 10102, 10103), thin, q(5, 10000, 10001)], [(2, 10103)], position=position)
    assert out["control"].reason == "insufficient_depth" and out["control"].price is None


def test_odd_lot_alone_does_not_elect_a_stop():
    out = replay([q(1, 9890, 9892), q(3, 10020, 10022)], [(2, 9891, ["I"])])
    assert out["control"].reason == "target"


def test_no_optimism_when_the_book_first_crosses_at_the_entry_timestamp():
    assert replay([q(0, 10025, 10026), q(1, 10030, 10031)])["control"].reason == "during_entry"


@pytest.mark.parametrize("update", [q(1, 10020, 10020, 7), q(1, 10021, 10020), q(1, 10025, 10026, 0)])
def test_invalid_update_before_a_touch_cannot_be_repaired_by_a_new_quote(update):
    out = replay([update, q(2, 10040, 10041)])["control"]
    assert out.reason == "gap" and out.price is None and out.at_ns == T + 1


def test_gap_after_election_keeps_stop_unresolved():
    out = replay([q(1, 9890, 9891), q(3, 9890, 9890, 7), q(4, 9890, 9893)], [(2, 9891)])["control"]
    assert out.reason == "gap" and out.price is None and out.elected_ns == T + 2


def test_pre_entry_lock_must_clear_before_first_fill():
    quotes = [q(-1, 10000, 10000), q(1, 10034, 10035)]
    out = replay(quotes)["control"]
    assert out.reason == "gap" and out.at_ns == T
    assert replay([q(-3, 10000, 10000), quotes[1]])["control"].price == LONG.target
