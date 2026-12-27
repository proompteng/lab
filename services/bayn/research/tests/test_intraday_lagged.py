"""Point-in-time, abstention, execution and model isolation checks."""

from dataclasses import replace

import numpy as np
import pytest

from bayn_research.intraday.lagged import (
    SECOND,
    Gap,
    Tape,
    cross_section,
    measure,
)
from bayn_research.intraday.lagged_replay import Candidate, Example, forecast, label, mark, match_rejection, score

CUT = 500 * SECOND


def tape() -> Tape:
    # Never use a simultaneous quote to sign a print.
    t = np.arange(CUT - 60 * SECOND, CUT, SECOND, dtype=np.int64)
    p = np.full_like(t, 100_000_000)
    return Tape(
        t,
        t + 1,
        p,
        p + 20_000,
        p // 1_000_000,
        p // 2_000_000,
        t + 1,
        t + 2,
        p + 20_000 + (np.arange(len(t)) % 2) * 1000,
        np.ones_like(t),
    )


def test_clock_and_midpoint():
    x = tape()
    signal = measure(x, CUT)
    assert signal.cut_ns == CUT
    assert signal.signed == 60 and signal.nonzero == 59
    assert signal.flow == pytest.approx(np.log1p(60))
    assert signal.count == signal.flow
    assert signal.depth == pytest.approx(np.log(2))
    assert signal.spread_bp == pytest.approx(200 / 100.01)
    assert signal.effective_bp > signal.spread_bp
    assert signal.risk_bp > 0
    assert signal.return_bp == pytest.approx(1e4 * np.log(100.021 / 100.02))


@pytest.mark.parametrize("delta", [0, 1, SECOND])
def test_no_future_leakage_even_if_event_precedes_ingest(delta):
    x = tape()
    expected = measure(x, CUT)
    # One late event and one future event, each adverse to the original.
    y = Tape(
        *[
            np.append(col, [late, future])
            for col, late, future in zip(
                vars(x).values(),
                [CUT - 1, CUT + delta, 200, 500, 1, 1, CUT - 1, CUT + delta, 1, 9000],
                [CUT + delta, CUT - 1, 200, 500, 1, 1, CUT + delta, CUT - 1, 1, 9000],
                strict=True,
            )
        ]
    )
    assert measure(y, CUT) == expected


def test_ties_and_timestamps():
    x = tape()
    equal = replace(x, price=np.full_like(x.price, 100_010_000))
    with pytest.raises(Gap, match="unsigned"):
        measure(equal, CUT)
    simultaneous = replace(
        x,
        trade_ns=x.quote_ns,
        price=x.bid + 10_000 + np.arange(60),
        bid=x.bid + np.arange(60) + 1,
        ask=x.ask + np.arange(60) + 1,
    )
    with pytest.raises(Gap, match="unsigned"):
        measure(simultaneous, CUT)


def test_late_republication_cannot_multiply_prints():
    x = tape()

    # The same trade reappears on a second offset before the cut.
    def duplicate(delay_ns):
        return replace(
            x,
            trade_ns=np.insert(x.trade_ns, 1, x.trade_ns[0]),
            trade_ingest=np.insert(x.trade_ingest, 1, x.trade_ns[0] + delay_ns),
            price=np.insert(x.price, 1, x.price[0]),
            volume=np.insert(x.volume, 1, x.volume[0]),
        )

    expected = measure(x, CUT)
    assert measure(duplicate(5 * SECOND + 1), CUT) == expected
    # Simultaneous venue fills can have identical prices and sizes.
    timely = measure(duplicate(5 * SECOND), CUT)
    assert timely.signed == 61
    assert timely.count == timely.flow == pytest.approx(np.log1p(61))


def test_only_late_prints_cannot_satisfy_trade_freshness():
    x = tape()
    with pytest.raises(Gap, match="trade"):
        measure(replace(x, trade_ingest=x.trade_ns + 5 * SECOND + 1), CUT)
    with pytest.raises(Gap, match="trade_clock"):
        measure(replace(x, trade_ingest=x.trade_ns - 1), CUT)


def test_missing_and_ambiguous_never_reuse_a_previous_touch():
    x = tape()
    with pytest.raises(Gap, match="quote"):
        measure(replace(x, quote_ingest=x.quote_ingest + 3 * SECOND), CUT)
    with pytest.raises(Gap, match="trade"):
        measure(replace(x, trade_ingest=x.trade_ingest + 11 * SECOND), CUT)
    with pytest.raises(Gap, match="risk"):
        measure(replace(x, price=np.full_like(x.price, 100_020_000)), CUT)
    with pytest.raises(Gap, match="quote"):
        measure(replace(x, quote_ns=np.minimum(x.quote_ns, CUT - 2 * SECOND), ask=x.ask + np.arange(60)), CUT)
    with pytest.raises(Gap, match="quote"):
        measure(replace(x, ask=x.bid), CUT)
    with pytest.raises(ValueError, match="monotone"):
        replace(x, trade_ns=x.trade_ns[::-1])


def test_same_snapshot_and_roster_only():
    x = measure(tape(), CUT)
    rows = {str(i): replace(x, flow=float(i)) for i in range(5)}
    ranks = cross_section(rows)
    assert ranks["0"][-7] == 0 and ranks["4"][-7] == 1
    assert ranks["0"][-6] == 0.5
    with pytest.raises(Gap, match="breadth"):
        cross_section(dict(list(rows.items())[:4]))
    with pytest.raises(ValueError, match="cut"):
        cross_section({**rows, "other": replace(x, cut_ns=CUT + 1)})


def example(day, value=1.0, context=None):
    start = day * 86400 * SECOND
    return Example(start, start + 390 * 60 * SECOND, start + 10 * 60 * SECOND, "A", (value, 2.0), context)


@pytest.mark.parametrize("model", ["ridge", "local", "context"])
def test_expanding_window_has_an_entire_embargo_day(model):
    days = [i * 86400 * SECOND for i in range(1, 10)]
    x = [example(i, value=i, context=(1.0, 1.0, 1.0, 1.0)) for i in range(1, 10)]
    train = [(row, 2.0) for row in x]
    a = forecast(model, days, train, [x[-1]])
    assert a.dates == tuple(days[:7]) and a.predictions[0] == pytest.approx(2)
    b = forecast(model, days, [*train[:-2], (x[-2], -999), (x[-1], 123)], [x[-1]])
    assert a.predictions == b.predictions
    with pytest.raises(Gap, match="history"):
        forecast(model, days, train, [x[6]])
    with pytest.raises(ValueError, match="session"):
        forecast(model, days, train, x[-2:])
    with pytest.raises(ValueError, match="duplicate"):
        forecast(model, days, [*train, train[1]], [x[-1]])


def test_context_gap_does_not_affect_local_fit():
    days = [i * 86400 * SECOND for i in range(1, 10)]
    x = [example(i) for i in range(1, 10)]
    out = forecast("ridge", days, [(r, 1.0) for r in x], [x[-1]])
    assert out.predictions == (1.0,)
    with pytest.raises(Gap, match="context"):
        forecast("context", days, [(r, 1.0) for r in x], [x[-1]])


def test_label_belongs_to_its_own_session_and_not_to_the_signal():
    x = example(1)
    t = tape()
    times = np.array([x.cut_ns, x.cut_ns + 300 * SECOND])
    book = replace(
        t,
        quote_ns=np.repeat(times, 30),
        quote_ingest=np.repeat(times, 30),
        bid=t.bid + np.repeat([0, 1000], 30),
        ask=t.ask + np.repeat([0, 1000], 30),
    ).book()
    assert label(x, book) == pytest.approx(1e4 * np.log(100011 / 100010))
    with pytest.raises(Gap, match="label"):
        label(replace(x, close_ns=times[1]), book)
    with pytest.raises(Gap, match="label"):
        label(replace(x, cut_ns=x.cut_ns + 3 * SECOND), book)


def selected():
    return Candidate("abc", "A", "p0", True, 1, 100, 100020000, 2.0)


def test_spread_threshold_does_not_promote_a_rejection():
    signal = measure(tape(), CUT)
    s = selected()
    other = replace(s, symbol="Z", proposal="p1", selected=False, spread_bp=1.0)
    assert score(s, signal, 1.0, 0.3).verdict == "veto"
    assert score(s, signal, 10.0, 0.3).verdict == "retain"
    assert score(other, signal, 100.0, 0.3).verdict == "rejected"
    assert score(replace(s, side=-1), signal, -10.0, 0.3).verdict == "retain"
    assert score(s, signal, 5.0, 0.3).edge_bp == pytest.approx(5.0 - signal.effective_bp - 2.0 - 0.3)
    assert score(s, replace(signal, spread_bp=10), 12.0, 0).verdict == "veto"
    with pytest.raises(ValueError):
        score(s, signal, np.nan, 0.3)
    with pytest.raises(ValueError):
        score(s, signal, 10.0, -0.1)


def test_match_is_frozen_before_reading_marks():
    s = selected()
    y = replace(s, symbol="Y", proposal="p2", selected=False, spread_bp=1.0)
    z = replace(y, symbol="Z", proposal="p1")
    assert match_rejection(s, [z, y]) == y
    assert match_rejection(s, [replace(y, side=-1), replace(z, cycle="b")]) is None


def touches():
    t = tape()
    times = np.repeat([CUT, CUT + 300 * SECOND], 30)
    return replace(
        t,
        quote_ns=times,
        quote_ingest=times,
        bid=t.bid + np.repeat([0, 100_000], 30),
        ask=t.ask + np.repeat([0, 100_000], 30),
    ).book()


def test_marks_both_sides_fees_depth_latency_and_close_buffer():
    s = selected()
    args = (s, touches(), CUT, SECOND, 2 * SECOND, CUT + 610 * SECOND)
    hit = mark(*args, fee_bp=0.3)
    assert hit.shares == 50 and hit.net == pytest.approx(
        0.08 * 50 - (100.02 + 100.10) * 0.0001 * 50 - 100.1 * 0.00003 * 50
    )
    assert mark(*args, fee_bp=0.3, depth=0.25).shares == 12
    assert mark(*args, fee_bp=0.3, one_share=True).shares == 1
    assert mark(*args, fee_bp=0.3, slippage_bp=5).net < hit.net
    short = mark(replace(s, side=-1, shares=50, limit=100_000_000), *args[1:], fee_bp=0.3)
    assert short.shares == 50 and short.net == pytest.approx(
        -0.12 * 50 - (100.0 + 100.12) * 0.0001 * 50 - 100.0 * 0.00003 * 50
    )
    with pytest.raises(Gap, match="request_limit"):
        mark(replace(s, limit=100_000_000), *args[1:], fee_bp=0.3)
    with pytest.raises(Gap, match="entry_stale"):
        mark(s, touches(), CUT, SECOND, 3 * SECOND, args[-1], fee_bp=0.3)
    with pytest.raises(Gap, match="close"):
        mark(*args[:-1], CUT + 602 * SECOND, fee_bp=0.3)
    with pytest.raises(ValueError, match="clock"):
        mark(s, touches(), CUT, 2 * SECOND, SECOND, args[-1], fee_bp=0.3)


def test_exit_liquidity_cannot_resize_an_entry():
    s = replace(selected(), side=-1, limit=100_000_000)
    args = (s, touches(), CUT, SECOND, 2 * SECOND, CUT + 610 * SECOND)
    with pytest.raises(Gap, match="exit_depth") as error:
        mark(*args, fee_bp=0)
    assert error.value.open_shares == 100
    with pytest.raises(Gap, match="exit_depth") as error:
        mark(*args, fee_bp=0, depth=0.25)
    assert error.value.open_shares == 25
    assert mark(*args, fee_bp=0, one_share=True).shares == 1
    with pytest.raises(Gap, match="exit_stale") as error:
        mark(*args, fee_bp=0, horizon_ns=301 * SECOND)
    assert error.value.open_shares == 100


def test_request_is_measured_separately_from_fill():
    s = selected()
    book = touches()
    args = (CUT, SECOND, 2 * SECOND, CUT + 610 * SECOND)
    # The limit would not cross until after the request.
    book = type(book).from_quotes(
        [CUT, CUT + 2 * SECOND, CUT + 300 * SECOND],
        [100_000_000] * 3,
        [100_030_000, 100_020_000, 100_010_000],
        [100] * 3,
        [70] * 3,
        shares_per_unit=1,
    )
    with pytest.raises(Gap, match="request_limit"):
        mark(s, book, *args, fee_bp=0)
    with pytest.raises(Gap, match="request_missing"):
        mark(s, book, CUT - 2 * SECOND, SECOND, 4 * SECOND, args[-1], fee_bp=0)
    hit = mark(replace(s, limit=100_030_000), book, *args, fee_bp=0)
    assert hit.request == 100_030_000 and hit.request_quote_ns == CUT
    assert hit.entry == 100_020_000 and hit.entry_quote_ns == CUT + 2 * SECOND


@pytest.mark.parametrize(
    "field,value",
    [
        ("side", True),
        ("side", 1.0),
        ("limit", float("nan")),
        ("limit", True),
        ("shares", 1.0),
        ("cycle", 1),
        ("proposal", " "),
    ],
)
def test_corrupt_decision_is_not_tradable(field, value):
    with pytest.raises(ValueError):
        replace(selected(), **{field: value})
