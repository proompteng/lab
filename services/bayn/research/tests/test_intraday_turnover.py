"""Receipt-time and cross-sectional controls for the turnover comparison."""

import numpy as np
import pytest

from bayn_research.intraday.lagged import SECOND, WINDOW, Gap, Tape
from bayn_research.intraday.turnover import turnover_signal

NAMES = tuple("ABCDEFGHIJ")
OPEN = 1_795_442_400 * SECOND
CLOSE = OPEN + 78 * WINDOW
FIRST = OPEN + 10 * WINDOW


def tape(size):
    start = OPEN + np.repeat(np.arange(78, dtype=np.int64) * WINDOW, 2)
    event = start + np.tile([SECOND, WINDOW - SECOND], 78)
    empty = np.empty(0, dtype=np.int64)
    return Tape(
        *(empty for _ in range(6)), event, event + SECOND, np.full_like(event, 100_000_000), np.full_like(event, size)
    )


def panel(names=NAMES):
    return {s: tape(i + 1) for i, s in enumerate((*names, "QQQ", "SPY"))}


def measure(z, at=FIRST, *, names=NAMES, close=CLOSE):
    return turnover_signal(z, universe=names, open_ns=OPEN, close_ns=close, as_of_ns=at)


def test_formation_precedes_returns_and_decision():
    z = panel()
    z["J"].price[17] = 99_700_000
    z["A"].volume[12:] = 10**11
    out = measure(z)
    assert out.through_ns == FIRST - WINDOW and out.available_ns == FIRST
    assert out.high == ("J", "I", "H") and out.low == ("C", "B", "A")
    assert out.spread_bp == -10 and out.adverse(1) and not out.adverse(-1)
    assert out.breadth == 10 and not out.high_risk
    assert measure(z, FIRST + 3 * WINDOW - 1) == out
    for value in z.values():
        value.price[18:] = 0
        value.volume[18:] = -1
    assert measure(z, FIRST) == out
    with pytest.raises(Gap, match="context"):
        measure(z, FIRST + 3 * WINDOW)


def test_last_ingest_missing_and_backfill_do_not_rewrite():
    z = panel()
    z["H"].price[16] = 101_000_000
    z["H"].trade_ingest[17] = FIRST
    assert measure(z).spread_bp == pytest.approx(100 / 3)
    z["H"].trade_ingest[17] = z["H"].trade_ns[17] + 5 * SECOND
    assert measure(z).spread_bp == 0
    z["H"].trade_ingest[17] += 1
    assert measure(z).spread_bp == pytest.approx(100 / 3)
    z["H"].trade_ingest[16] = z["H"].trade_ns[16] - 1
    with pytest.raises(Gap, match="member"):
        measure(z)


def test_ties_use_names_or_fail_on_price_ambiguity():
    z = {k: tape(1) for k in reversed([*NAMES, "SPY", "QQQ"])}
    out = measure(z, names=NAMES[::-1])
    assert out.high == ("A", "B", "C") and out.low == ("H", "I", "J")
    z["J"].trade_ns[17] = z["J"].trade_ns[16]
    z["J"].trade_ingest[17] = z["J"].trade_ingest[16]
    assert measure(z) == out
    z["J"].price[17] += 1
    with pytest.raises(Gap, match="member"):
        measure(z)


@pytest.mark.parametrize("symbol", ["SPY", "QQQ"])
def test_context_must_cover_entire_window(symbol):
    z = panel()
    z[symbol].volume[1] = 0
    with pytest.raises(Gap, match="context"):
        measure(z)


@pytest.mark.parametrize("n", [10, 12])
def test_breadth_and_frozen_membership(n):
    names = tuple("ABCDEFGHIJKL"[:n])
    z = panel(names)
    for k in "DE":
        z[k].volume[13] = 0
    assert measure(z, names=names).breadth == n - 2
    z["F"].volume[14] = 0
    with pytest.raises(Gap, match="breadth"):
        measure(z, names=names)
    z = panel(names)
    z["A"].price[16] = 0
    with pytest.raises(Gap, match="member"):
        measure(z, names=names)


def test_wide_turnover_and_exact_short_threshold():
    z = panel()
    z["A"].volume[:12] = 10**11
    z["A"].price[17] = 100_300_000
    z["SPY"].price[1] = 102_000_000
    out = measure(z)
    assert out.high == ("A", "J", "I") and out.spread_bp == 10
    assert out.high_risk and out.adverse(-1) and not out.adverse(1)
    with pytest.raises(ValueError):
        out.adverse(0)
    with pytest.raises(ValueError):
        out.adverse(True)


def test_half_day_and_out_of_session():
    z = panel()
    half = OPEN + 42 * WINDOW
    assert measure(z, half - 4 * WINDOW, close=half).available_ns == half - 5 * WINDOW
    for at in (FIRST - 1, half - 2 * WINDOW):
        with pytest.raises(Gap, match="window"):
            measure(z, at, close=half)
    with pytest.raises(ValueError):
        measure(z, half, close=half)
    with pytest.raises(ValueError):
        measure(z, OPEN - 1)
    with pytest.raises(ValueError):
        measure(z, close=CLOSE - 1)
    with pytest.raises(ValueError):
        measure(z, float(FIRST))


def test_one_session_one_universe():
    z = panel()
    with pytest.raises(ValueError):
        measure(z, names=(*NAMES, "A"))
    with pytest.raises(ValueError):
        measure(z, names=(*NAMES, "SPY"))
    with pytest.raises(ValueError):
        measure(z, names=NAMES[:5])
    with pytest.raises(ValueError):
        measure(z, names="ABCDEFGHIJ")
    del z["SPY"]
    with pytest.raises(ValueError):
        measure(z)


def test_attribution_stays_on_the_scheduled_cut():
    z = panel()
    before = measure(z)
    z["J"].trade_ingest[17] = FIRST
    z["J"].price[17] = 95_000_000
    assert measure(z, FIRST + 2 * WINDOW) == before
    z["J"].trade_ns[17] = FIRST - WINDOW
    z["J"].trade_ingest[17] = FIRST - WINDOW
    assert measure(z, FIRST) == before


def test_six_distinct_members_required_even_if_breadth_passes():
    names = NAMES[:6]
    z = panel(names)
    result = measure(z, names=names)
    assert result.high == ("F", "E", "D") and result.low == ("C", "B", "A")
    z["B"].volume[0] = 0
    with pytest.raises(Gap, match="breadth"):
        measure(z, names=names)


def test_earlier_missing_bucket_excludes_stock_from_formation():
    z = panel()
    z["J"].volume[0] = 0
    out = measure(z)
    assert out.high == ("I", "H", "G") and out.breadth == 9
    z["I"].volume[17] = 0
    with pytest.raises(Gap, match="member"):
        measure(z)
