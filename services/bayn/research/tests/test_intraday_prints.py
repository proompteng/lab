from __future__ import annotations

import bisect
import collections
import itertools
import subprocess
import sys

import numpy as np
import pytest

from bayn_research.intraday.prints import PrintClass, classify_prints
from bayn_research.intraday.quotes import TopOfBook

EPOCH_NS = 1_796_826_600_000_000_000  # > 2**53; float64 loses ns precision
MS_NS = 1_000_000
INT64_MIN = int(np.iinfo(np.int64).min)
INT64_MAX = int(np.iinfo(np.int64).max)
ALLOWED_CODES = frozenset({" ", "@", "F", "I"})


def _slow_oracle(quote_rows, trades, end_ns, max_age_ns):
    """Independent pure-Python stdlib oracle directly encoding the mathematical spec."""
    by_ts: dict[int, set[tuple[int, int, int, int]]] = {}
    for ts, bp, ap, bs, a_s, scale in quote_rows:
        by_ts.setdefault(ts, set()).add((bp, ap, bs * scale, a_s * scale))
    uniq_ts = sorted(by_ts)

    out: list[int] = []
    for i, (t, px, sh, conds) in enumerate(trades):
        cut = end_ns if isinstance(end_ns, int) else end_ns[i]
        age_lim = max_age_ns if isinstance(max_age_ns, int) else max_age_ns[i]
        if t >= cut:
            out.append(9)
            continue
        if px <= 0 or sh <= 0:
            out.append(8)
            continue
        cond_list = list(conds)
        if not cond_list or any(c not in ALLOWED_CODES for c in cond_list):
            out.append(7)
            continue
        pos = bisect.bisect_left(uniq_ts, t) - 1
        if pos < 0:
            out.append(6)
            continue
        qts = uniq_ts[pos]
        if t - qts > age_lim:
            out.append(5)
            continue
        states = by_ts[qts]
        if len(states) > 1:
            out.append(4)
            continue
        bp, ap, bsh, ash = next(iter(states))
        if bp <= 0 or ap <= bp or bsh <= 0 or ash <= 0:
            out.append(3)
            continue
        if px < bp or px > ap:
            out.append(2)
        elif px == ap:
            out.append(1)
        elif px == bp:
            out.append(-1)
        else:
            out.append(0)
    return out


def test_enum_values_precedence_and_no_depth_requirement():
    assert {m.name: int(m) for m in PrintClass} == {
        "AT_BID": -1,
        "INSIDE": 0,
        "AT_ASK": 1,
        "OUTSIDE": 2,
        "INVALID": 3,
        "AMBIGUOUS": 4,
        "STALE": 5,
        "MISSING": 6,
        "CONDITION": 7,
        "NONPOSITIVE": 8,
        "CUTOFF": 9,
    }

    # Unsorted book with valid, ambiguous (price/size conflicts), identical dupes, and invalid states.
    book = TopOfBook.from_quotes(
        [
            EPOCH_NS + 50,
            EPOCH_NS + 40,
            EPOCH_NS + 30,
            EPOCH_NS + 30,
            EPOCH_NS + 20,
            EPOCH_NS + 20,
            EPOCH_NS + 10,
            EPOCH_NS + 10,
        ],
        [1000, 1000, 1002, 1002, 1000, 1000, 1000, 1000],
        [1002, 1000, 1004, 1004, 1002, 1002, 1002, 1002],
        [1, 5, 5, 5, 5, 5, 2, 200],  # +50 has 1-share depth; +10 cross-unit identical
        [1, 5, 5, 6, 5, 5, 3, 300],  # +30 conflicts on ask_size; +20 identical
        shares_per_unit=[1, 1, 1, 1, 1, 1, 100, 1],
    )
    end_ns = EPOCH_NS + 100
    max_age_ns = 5

    # Every adjacent precedence pair and every code from 9 down to -1.
    trades = [
        (end_ns, -5, 0, []),  # 9 beats 8, 7, 6
        (end_ns + 1, 1000, 10, ["@"]),  # 9 beyond cutoff
        (end_ns - 1, 0, 10, []),  # 8 (zero price) beats 7, 5
        (end_ns - 1, -1, 10, ["W"]),  # 8 (neg price) beats 7
        (end_ns - 1, 1000, 0, []),  # 8 (zero shares) beats 7
        (end_ns - 1, 1000, -10, ["W"]),  # 8 (neg shares) beats 7
        (EPOCH_NS + 5, 1000, 10, []),  # 7 (empty cond) beats 6
        (EPOCH_NS + 5, 1000, 10, ["W"]),  # 7 (disallowed code) beats 6
        (EPOCH_NS + 5, 1000, 10, ["@", "T"]),  # 7 (mixed disallowed) beats 6
        (EPOCH_NS + 5, 1000, 10, ["\t"]),  # 7 (tab is not literal space)
        (EPOCH_NS + 5, 1000, 10, ["\n"]),  # 7 (newline is not literal space)
        (EPOCH_NS + 5, 1000, 10, ["\u00a0"]),  # 7 (NBSP is not literal space)
        (EPOCH_NS + 5, 1000, 10, ["f"]),  # 7 (case sensitive)
        (EPOCH_NS + 10, 1000, 10, ["@"]),  # 6 (quote at exact trade time is not strictly before)
        (EPOCH_NS + 36, 1002, 10, ["@"]),  # 5 (age=6 > 5) beats 4 (ambiguous at +30)
        (EPOCH_NS + 46, 1000, 10, ["@"]),  # 5 (age=6 > 5) beats 3 (invalid at +40)
        (EPOCH_NS + 35, 1002, 10, ["@"]),  # 4 (age=5 <= 5, ambiguous at +30; no fallback to +20)
        (EPOCH_NS + 45, 1000, 10, ["@"]),  # 3 (age=5 <= 5, locked at +40; no fallback to +20)
        (EPOCH_NS + 55, 999, 10_000, [" "]),  # 2 (below bid; shares >> 1-share depth still allowed)
        (EPOCH_NS + 55, 1003, 10_000, ["F"]),  # 2 (above ask)
        (EPOCH_NS + 55, 1001, 10_000, ["I"]),  # 0 (strictly inside)
        (EPOCH_NS + 55, 1002, 10_000, [" ", "@", "F", "I"]),  # +1 (at ask, all allowed codes)
        (EPOCH_NS + 55, 1000, 10_000, ["@", "@"]),  # -1 (at bid, duplicate allowed code)
        (EPOCH_NS + 15, 1002, 50, ["@"]),  # +1 (cross-unit identical quote at +10 agreed)
    ]
    ts, px, sh, conds = (list(c) for c in zip(*trades, strict=True))
    res = classify_prints(book, ts, px, sh, conds, end_ns=end_ns, max_age_ns=max_age_ns)

    assert isinstance(res, np.ndarray)
    assert res.dtype == np.int8
    assert res.ndim == 1 and res.shape == (len(trades),)
    assert res.flags.c_contiguous and res.flags.aligned
    assert res.tolist() == [
        PrintClass.CUTOFF,
        PrintClass.CUTOFF,
        PrintClass.NONPOSITIVE,
        PrintClass.NONPOSITIVE,
        PrintClass.NONPOSITIVE,
        PrintClass.NONPOSITIVE,
        PrintClass.CONDITION,
        PrintClass.CONDITION,
        PrintClass.CONDITION,
        PrintClass.CONDITION,
        PrintClass.CONDITION,
        PrintClass.CONDITION,
        PrintClass.CONDITION,
        PrintClass.MISSING,
        PrintClass.STALE,
        PrintClass.STALE,
        PrintClass.AMBIGUOUS,
        PrintClass.INVALID,
        PrintClass.OUTSIDE,
        PrintClass.OUTSIDE,
        PrintClass.INSIDE,
        PrintClass.AT_ASK,
        PrintClass.AT_BID,
        PrintClass.AT_ASK,
    ]


def test_strict_before_millisecond_ties_stale_and_cutoff_edges():
    # Millisecond-aligned quotes where quote B at +1ms sits directly on the trade timestamp.
    t0 = EPOCH_NS
    t1 = EPOCH_NS + MS_NS
    t2 = EPOCH_NS + 2 * MS_NS
    book = TopOfBook.from_quotes(
        [t0, t1, t2],
        [10_000, 10_010, 10_020],
        [10_002, 10_012, 10_022],
        [5, 5, 5],
        [5, 5, 5],
        shares_per_unit=100,
    )

    trades_t = [t0, t0 + 1, t1, t1 + 1, t2, t2 + 1]
    trades_px = [10_002, 10_002, 10_012, 10_012, 10_012, 10_020]
    trades_sh = [100] * len(trades_t)
    conds = [["@"]] * len(trades_t)

    # Exact millisecond ties must select the strictly earlier quote, never the tied quote.
    got = classify_prints(book, trades_t, trades_px, trades_sh, conds, end_ns=t2 + 2, max_age_ns=MS_NS)
    assert got.tolist() == [
        PrintClass.MISSING,  # t == t0: no quote < t0
        PrintClass.AT_ASK,  # t == t0 + 1: uses t0 (age=1 <= 1ms), 10_002 == ask
        PrintClass.OUTSIDE,  # t == t1: uses t0 (age=1ms <= 1ms), 10_012 > t0 ask (10_002)
        PrintClass.AT_ASK,  # t == t1 + 1: uses t1 (age=1), 10_012 == t1 ask
        PrintClass.AT_ASK,  # t == t2: uses t1 (age=1ms <= 1ms), 10_012 == t1 ask
        PrintClass.AT_BID,  # t == t2 + 1: uses t2 (age=1), 10_020 == t2 bid
    ]

    # Tightening max_age_ns by 1ns turns exact-1ms ties stale while keeping +1ns trades fresh.
    stale_edge = classify_prints(book, trades_t, trades_px, trades_sh, conds, end_ns=t2 + 2, max_age_ns=MS_NS - 1)
    assert stale_edge.tolist() == [
        PrintClass.MISSING,
        PrintClass.AT_ASK,
        PrintClass.STALE,
        PrintClass.AT_ASK,
        PrintClass.STALE,
        PrintClass.AT_BID,
    ]

    # max_age_ns == 0 makes every strictly earlier quote stale (age >= 1), while MISSING stays 6.
    zero_age = classify_prints(book, trades_t, trades_px, trades_sh, conds, end_ns=t2 + 2, max_age_ns=0)
    assert zero_age.tolist() == [
        PrintClass.MISSING,
        PrintClass.STALE,
        PrintClass.STALE,
        PrintClass.STALE,
        PrintClass.STALE,
        PrintClass.STALE,
    ]

    # Exclusive cutoff boundary: t == end_ns - 1 eligible, t == end_ns -> CUTOFF; end_ns == 0 -> all CUTOFF.
    cut_edge = classify_prints(
        book, [t1 - 1, t1, t1 + 1], [10_000, 10_000, 10_000], [1, 1, 1], [["@"]] * 3, end_ns=t1, max_age_ns=MS_NS
    )
    assert cut_edge.tolist() == [PrintClass.AT_BID, PrintClass.CUTOFF, PrintClass.CUTOFF]
    assert classify_prints(
        book, [0, t0], [10_000, 10_000], [1, 1], [["@"], ["@"]], end_ns=0, max_age_ns=MS_NS
    ).tolist() == [
        PrintClass.CUTOFF,
        PrintClass.CUTOFF,
    ]

    # Per-trade vector end_ns and max_age_ns.
    vec_res = classify_prints(
        book,
        [t1, t1, t1],
        [10_002, 10_002, 10_002],
        [1, 1, 1],
        [["@"], ["@"], ["@"]],
        end_ns=[t1, t1 + 1, t1 + 1],
        max_age_ns=[MS_NS, MS_NS - 1, MS_NS],
    )
    assert vec_res.tolist() == [PrintClass.CUTOFF, PrintClass.STALE, PrintClass.AT_ASK]


@pytest.mark.parametrize(
    "bad_quote",
    [
        (0, 102, 5, 5),
        (-1, 102, 5, 5),
        (100, 0, 5, 5),
        (100, 100, 5, 5),  # locked
        (103, 102, 5, 5),  # crossed
        (100, 102, 0, 5),  # zero bid size invalidates even ask-side print
        (100, 102, 5, 0),  # zero ask size invalidates even bid-side print
        (100, 102, -1, 5),
        (100, 102, 5, -1),
    ],
)
def test_never_rescues_past_invalid_or_ambiguous_quotes(bad_quote):
    bp, ap, bs, a_s = bad_quote
    book = TopOfBook.from_quotes([100, 200], [100, bp], [102, ap], [10, bs], [10, a_s], shares_per_unit=1)
    res = classify_prints(book, [201, 201], [100, 102], [1, 1], [["@"], ["@"]], end_ns=300, max_age_ns=500)
    assert res.tolist() == [PrintClass.INVALID, PrintClass.INVALID]

    # Conflict on each individual BBO field yields AMBIGUOUS with no fallback to t=100.
    for field in ("bid_price", "ask_price", "bid_size", "ask_size"):
        cols = {
            "bid_price": [100, 100, 100],
            "ask_price": [102, 102, 102],
            "bid_size": [5, 5, 5],
            "ask_size": [6, 6, 6],
        }
        cols[field][2] += 1
        amb_book = TopOfBook.from_quotes([100, 200, 200], **cols, shares_per_unit=1)
        amb_res = classify_prints(amb_book, [201], [100], [1], [["@"]], end_ns=300, max_age_ns=500)
        assert amb_res.tolist() == [PrintClass.AMBIGUOUS]


def test_duplicate_events_permutations_future_perturbation_and_empty_inputs():
    rows = [
        (100, 1000, 1002, 5, 5, 100),
        (100, 1000, 1002, 5, 5, 100),  # identical valid dupe
        (200, 1000, 1002, 5, 5, 100),
        (200, 1000, 1002, 5, 6, 100),  # conflict -> AMBIGUOUS
        (200, 1000, 1002, 5, 5, 100),
        (300, 1002, 1002, 5, 5, 100),  # identical locked dupes -> INVALID
        (300, 1002, 1002, 5, 5, 100),
        (400, 1000, 1004, 1, 1, 1),
    ]
    trades_t = [405, 50, 105, 105, 205, 305, 405, 415, 500]  # unsorted + duplicate trades
    trades_px = [1002, 1000, 1000, 1000, 1001, 1002, 1004, 1000, 1000]
    trades_sh = [10, 10, 10, 10, 10, 10, 10, 10, 10]
    conds = [["@"], [" "], ["F"], ["F"], ["I"], ["@"], ["@", "I"], ["@"], ["@"]]

    def _run(q_rows):
        ts, bp, ap, bs, a_s, sc = (list(c) for c in zip(*q_rows, strict=True))
        book = TopOfBook.from_quotes(ts, bp, ap, bs, a_s, shares_per_unit=sc)
        return classify_prints(book, trades_t, trades_px, trades_sh, conds, end_ns=500, max_age_ns=10)

    base = _run(rows)
    assert base.tolist() == [
        PrintClass.INSIDE,
        PrintClass.MISSING,
        PrintClass.AT_BID,
        PrintClass.AT_BID,  # duplicate trade matches identically
        PrintClass.AMBIGUOUS,
        PrintClass.INVALID,
        PrintClass.AT_ASK,
        PrintClass.STALE,
        PrintClass.CUTOFF,
    ]

    # Conflicting quote row permutations are invariant.
    for perm in itertools.permutations(rows[2:5]):
        np.testing.assert_array_equal(_run(rows[:2] + list(perm) + rows[5:]), base)

    # Future perturbations at qts == t and qts > t cannot change trade i's classification.
    for i, t in enumerate(trades_t):
        perturbed = [
            *rows,
            (t, 900, 901, 99, 99, 1),  # exact tie at t
            (t, 900, 902, 99, 99, 1),  # ambiguous tie at t
            (t + 1, 500, 501, 99, 99, 1),  # strictly future
            (t + 100, 100, 100, 0, 0, 1),  # invalid future
        ]
        assert int(_run(perturbed)[i]) == int(base[i])

    # Pre-selected-quote perturbations cannot rescue or alter selected-quote classifications.
    for trade_idx, sel_qts in ((4, 200), (5, 300), (6, 400), (7, 400)):
        perturbed = [(sel_qts - 1, 1000, 1004, 99, 99, 1), *[r for r in rows if r[0] >= sel_qts]]
        assert int(_run(perturbed)[trade_idx]) == int(base[trade_idx])

    # Empty trades and empty book handling.
    empty_book = TopOfBook.from_quotes([], [], [], [], [], shares_per_unit=1)
    empty_out = classify_prints(empty_book, [], [], [], [], end_ns=100, max_age_ns=10)
    assert empty_out.dtype == np.int8 and empty_out.shape == (0,)
    assert classify_prints(empty_book, [], [], [], np.empty(0, dtype=object), end_ns=[], max_age_ns=[]).shape == (0,)
    assert classify_prints(
        empty_book,
        [100, 50, 50, 50],
        [10, 0, 10, 10],
        [1, 1, 1, 1],
        [["@"], ["@"], [], ["@"]],
        end_ns=100,
        max_age_ns=10,
    ).tolist() == [PrintClass.CUTOFF, PrintClass.NONPOSITIVE, PrintClass.CONDITION, PrintClass.MISSING]


def test_near_int64_endianness_condition_containers_and_mutation_safety():
    # Near-INT64_MAX timestamps, prices, shares, and INT64_MIN nonpositive trade inputs.
    edge_book = TopOfBook.from_quotes(
        [0, INT64_MAX - 10, INT64_MAX],
        [1, INT64_MAX - 2, 10],
        [2, INT64_MAX, 20],  # [1, 2] has 1-tick spread (no integer inside); [MAX-2, MAX] has MAX-1 inside
        [INT64_MAX, 1, 1],
        [INT64_MAX, 1, 1],
        shares_per_unit=1,
    )
    t_edge = [
        INT64_MAX - 11,  # uses qts=0, age=INT64_MAX-11
        INT64_MAX - 11,
        INT64_MAX - 11,
        INT64_MAX - 1,  # uses qts=INT64_MAX-10, age=9
        INT64_MAX - 1,
        INT64_MAX - 1,
        INT64_MAX - 1,
        INT64_MAX - 1,
        INT64_MAX - 1,
        INT64_MAX,  # at end_ns=INT64_MAX -> CUTOFF
    ]
    px_edge = [1, 2, 3, INT64_MAX - 3, INT64_MAX - 2, INT64_MAX - 1, INT64_MAX, INT64_MIN, 1, 1]
    sh_edge = [INT64_MAX, 1, 1, 1, 1, 1, 1, 1, INT64_MIN, 1]
    cond_edge = [["@"]] * len(t_edge)

    got = classify_prints(edge_book, t_edge, px_edge, sh_edge, cond_edge, end_ns=INT64_MAX, max_age_ns=INT64_MAX)
    assert got.tolist() == [
        PrintClass.AT_BID,
        PrintClass.AT_ASK,
        PrintClass.OUTSIDE,
        PrintClass.OUTSIDE,
        PrintClass.AT_BID,
        PrintClass.INSIDE,
        PrintClass.AT_ASK,
        PrintClass.NONPOSITIVE,
        PrintClass.NONPOSITIVE,
        PrintClass.CUTOFF,
    ]
    # Exact age boundary near INT64_MAX: age = INT64_MAX - 11 vs max_age_ns = INT64_MAX - 12.
    assert classify_prints(
        edge_book, [INT64_MAX - 11], [1], [1], [["@"]], end_ns=INT64_MAX, max_age_ns=INT64_MAX - 12
    ).tolist() == [PrintClass.STALE]
    assert classify_prints(
        edge_book, [INT64_MAX - 11], [1], [1], [["@"]], end_ns=INT64_MAX, max_age_ns=INT64_MAX - 11
    ).tolist() == [PrintClass.AT_BID]
    # Trade at t=0 against quote at INT64_MAX (verifies 0 - INT64_MAX does not overflow int64).
    late_book = TopOfBook.from_quotes([INT64_MAX], [100], [102], [1], [1], shares_per_unit=1)
    assert classify_prints(late_book, [0], [100], [1], [["@"]], end_ns=1, max_age_ns=0).tolist() == [PrintClass.MISSING]

    # Non-native byte order (>u8 / >i8), narrow integers, and varied valid condition containers.
    book = TopOfBook.from_quotes([EPOCH_NS], [100], [102], [5], [5], shares_per_unit=1)
    obj_conds = np.empty(5, dtype=object)
    obj_conds[0] = np.array(["@"], dtype=object)
    obj_conds[1] = np.array([" ", "F"], dtype="<U1")
    obj_conds[2] = ("I",)
    obj_conds[3] = collections.UserList([np.str_("@")])
    obj_conds[4] = np.array([], dtype="<U1")
    obj_conds.setflags(write=False)

    in_t = np.array([EPOCH_NS + 1] * 5, dtype=">u8")
    in_px = np.array([100, 101, 102, 103, 100], dtype=">i8")
    in_sh = np.array([1, 2, 3, 4, 5], dtype=np.uint16)
    in_t.setflags(write=False)
    in_px.setflags(write=False)
    in_sh.setflags(write=False)

    out = classify_prints(book, in_t, in_px, in_sh, obj_conds, end_ns=np.uint64(EPOCH_NS + 10), max_age_ns=np.int32(5))
    expected = [PrintClass.AT_BID, PrintClass.INSIDE, PrintClass.AT_ASK, PrintClass.OUTSIDE, PrintClass.CONDITION]
    assert out.tolist() == expected
    out[:] = 0
    assert classify_prints(book, in_t, in_px, in_sh, obj_conds, end_ns=EPOCH_NS + 10, max_age_ns=5).tolist() == expected

    # PyArrow list<string> converted via to_numpy(zero_copy_only=False) works and rejects nulls explicitly.
    pa = pytest.importorskip("pyarrow")
    pa_conds = pa.array([["@"], [" ", "F"], []], type=pa.list_(pa.string())).to_numpy(zero_copy_only=False)
    assert classify_prints(
        book, [EPOCH_NS + 1] * 3, [100, 102, 100], [1, 1, 1], pa_conds, end_ns=EPOCH_NS + 10, max_age_ns=5
    ).tolist() == [PrintClass.AT_BID, PrintClass.AT_ASK, PrintClass.CONDITION]
    for bad_pa in (
        pa.array([["@"], None], type=pa.list_(pa.string())).to_numpy(zero_copy_only=False),
        pa.array([["@"], ["@", None]], type=pa.list_(pa.string())).to_numpy(zero_copy_only=False),
    ):
        with pytest.raises(ValueError):
            classify_prints(book, [EPOCH_NS + 1] * 2, [100, 102], [1, 1], bad_pa, end_ns=EPOCH_NS + 10, max_age_ns=5)


@pytest.mark.parametrize(
    "overrides",
    [
        {"book": None},
        {"book": {"timestamp_ns": np.array([10], dtype=np.int64)}},
        {
            "book": TopOfBook(
                np.array([10, 20], dtype=np.int64),
                np.array([100], dtype=np.int64),
                np.array([102], dtype=np.int64),
                np.array([5], dtype=np.int64),
                np.array([5], dtype=np.int64),
                np.array([False], dtype=np.bool_),
                np.array([True], dtype=np.bool_),
            )
        },
        {
            "book": TopOfBook(
                np.array([10], dtype=np.float64),
                np.array([100], dtype=np.int64),
                np.array([102], dtype=np.int64),
                np.array([5], dtype=np.int64),
                np.array([5], dtype=np.int64),
                np.array([False], dtype=np.bool_),
                np.array([True], dtype=np.bool_),
            )
        },
        {
            "book": TopOfBook(
                np.array([[10]], dtype=np.int64),
                np.array([[100]], dtype=np.int64),
                np.array([[102]], dtype=np.int64),
                np.array([[5]], dtype=np.int64),
                np.array([[5]], dtype=np.int64),
                np.array([[False]], dtype=np.bool_),
                np.array([[True]], dtype=np.bool_),
            )
        },
        {
            "book": TopOfBook(
                np.ma.array([10], mask=[False]),
                np.array([100], dtype=np.int64),
                np.array([102], dtype=np.int64),
                np.array([5], dtype=np.int64),
                np.array([5], dtype=np.int64),
                np.array([False], dtype=np.bool_),
                np.array([True], dtype=np.bool_),
            )
        },
        {"timestamp_ns": [15.0]},
        {"timestamp_ns": [True]},
        {"timestamp_ns": [np.bool_(False)]},
        {"timestamp_ns": np.array([True])},
        {"timestamp_ns": [-1]},
        {"timestamp_ns": np.array([np.datetime64("NaT")]).astype(np.int64)},
        {"timestamp_ns": np.array([2**63], dtype=np.uint64)},
        {"timestamp_ns": np.array([2**64 - 1], dtype=">u8")},
        {"timestamp_ns": [2**63]},
        {"timestamp_ns": np.array([np.timedelta64(1, "ns")])},
        {"timestamp_ns": np.ma.array([15], mask=[False])},
        {"timestamp_ns": np.array([[15]], dtype=np.int64)},
        {"timestamp_ns": [15, 16]},
        {"price": [100.0]},
        {"price": [True]},
        {"price": np.array([2**63], dtype=np.uint64)},
        {"price": [-(2**63) - 1]},
        {"price": [2**63]},
        {"price": np.array([np.timedelta64(1, "ns")])},
        {"price": [100, 101]},
        {"shares": [1.5]},
        {"shares": [False]},
        {"shares": np.array([2**64 - 1], dtype=">u8")},
        {"shares": [1, 2]},
        {"end_ns": -1},
        {"end_ns": True},
        {"end_ns": False},
        {"end_ns": 20.0},
        {"end_ns": np.uint64(2**63)},
        {"end_ns": np.timedelta64(1, "ns")},
        {"end_ns": [20, 21]},
        {"end_ns": [-1]},
        {"end_ns": None},
        {"max_age_ns": -1},
        {"max_age_ns": True},
        {"max_age_ns": 10.0},
        {"max_age_ns": np.uint64(2**63)},
        {"max_age_ns": np.timedelta64(1, "ns")},
        {"max_age_ns": [10, 11]},
        {"max_age_ns": [-1]},
        {"conditions": None},
        {"conditions": 123},
        {"conditions": "@"},
        {"conditions": b"@"},
        {"conditions": bytearray(b"@")},
        {"conditions": memoryview(b"@")},
        {"conditions": range(1)},
        {"conditions": {"@"}},
        {"conditions": {0: ["@"]}},
        {"conditions": (["@"] for _ in range(1))},
        {"conditions": np.array(["@"], dtype="<U1")},
        {"conditions": np.array([["@"]], dtype="<U1")},
        {"conditions": np.array([["@"]], dtype=object)},
        {"conditions": np.ma.array(np.empty(1, dtype=object), mask=[False])},
        {"conditions": [["@"], ["@"]]},
        {"conditions": ["@"]},
        {"conditions": [""]},
        {"conditions": ["@F"]},
        {"conditions": [b"@"]},
        {"conditions": [None]},
        {"conditions": [1]},
        {"conditions": [True]},
        {"conditions": [{"@"}]},
        {"conditions": [range(0)]},
        {"conditions": [np.array([["@"]], dtype="<U1")]},
        {"conditions": [np.array([1], dtype=np.int64)]},
        {"conditions": [np.array([], dtype=np.int64)]},
        {"conditions": [np.array([b"@"], dtype="S1")]},
        {"conditions": [np.ma.array(["@"], mask=[False])]},
        {"conditions": [[""]]},
        {"conditions": [["@F"]]},
        {"conditions": [["  "]]},
        {"conditions": [[b"@"]]},
        {"conditions": [[None]]},
        {"conditions": [[1]]},
        {"conditions": [[True]]},
        {"conditions": [[["@"]]]},
        {"conditions": [np.array(["@", ""], dtype="<U1")]},
        {"conditions": [np.array(["@I"], dtype="<U2")]},
        {"conditions": [["W", "AB"]]},  # structural error after disallowed code must still fail
        {"conditions": [["W", None]]},
        {"timestamp_ns": [100], "conditions": [["AB"]]},  # structural error past cutoff must still fail
        {"price": [-5], "conditions": [[None]]},  # structural error on nonpositive trade must still fail
        {
            "timestamp_ns": [],
            "price": np.empty(0, dtype=np.float64),
            "shares": [],
            "conditions": [],
        },
        {
            "timestamp_ns": [],
            "price": [],
            "shares": [],
            "conditions": np.empty(0, dtype="<U1"),
        },
        {
            "timestamp_ns": [],
            "price": [],
            "shares": [],
            "conditions": "",
        },
    ],
)
def test_rejects_malformed_inputs(overrides):
    book = TopOfBook.from_quotes([10], [100], [102], [5], [5], shares_per_unit=1)
    base = {
        "book": book,
        "timestamp_ns": [15],
        "price": [100],
        "shares": [1],
        "conditions": [["@"]],
        "end_ns": 20,
        "max_age_ns": 10,
    }
    with pytest.raises(ValueError):
        classify_prints(**(base | overrides))


def test_keyword_only_and_torch_free_import():
    book = TopOfBook.from_quotes([10], [100], [102], [5], [5], shares_per_unit=1)
    with pytest.raises(TypeError, match="end_ns"):
        classify_prints(book, [15], [100], [1], [["@"]], max_age_ns=10)  # type: ignore[call-arg]
    with pytest.raises(TypeError, match="max_age_ns"):
        classify_prints(book, [15], [100], [1], [["@"]], end_ns=20)  # type: ignore[call-arg]
    with pytest.raises(TypeError):
        classify_prints(book, [15], [100], [1], [["@"]], 20, 10)  # type: ignore[misc]

    proc = subprocess.run(
        [
            sys.executable,
            "-c",
            "import sys; import bayn_research.intraday.prints; assert 'torch' not in sys.modules",
        ],
        check=False,
        capture_output=True,
        text=True,
    )
    assert proc.returncode == 0, proc.stderr


def test_randomized_slow_oracle_parity_and_order_invariance():
    rng = np.random.default_rng(20261213)
    code_pool = (" ", "@", "F", "I", "W", "T", "Z", "\t", "f")

    for trial in range(100):
        n = trial if trial < 8 else int(rng.integers(0, 60))
        m = int(rng.integers(0, 120))
        span = max(2, n // 2 + 12)
        q_ts = EPOCH_NS + rng.integers(0, span, size=n, dtype=np.int64)
        q_bp = rng.choice([-1, 0, 999, 1000, 1001, 1002], size=n).astype(np.int64)
        q_ap = rng.choice([-1, 0, 999, 1000, 1001, 1002, 1003], size=n).astype(np.int64)
        q_bs = rng.choice([-1, 0, 1, 2, 5], size=n).astype(np.int64)
        q_as = rng.choice([-1, 0, 1, 2, 5], size=n).astype(np.int64)
        scale = int(rng.choice([1, 10, 100])) if trial % 2 == 0 else rng.choice([1, 10, 100], size=n).astype(np.int64)

        t_ts = EPOCH_NS + rng.integers(-3, span + 6, size=m, dtype=np.int64)
        t_px = rng.choice([INT64_MIN, -1, 0, 998, 999, 1000, 1001, 1002, 1003, 1004], size=m).astype(np.int64)
        t_sh = rng.choice([INT64_MIN, -5, 0, 1, 10, 10_000], size=m).astype(np.int64)
        t_conds: list[list[str] | tuple[str, ...] | np.ndarray] = []
        for j in range(m):
            k = int(rng.choice([0, 1, 1, 1, 2, 3]))
            chosen = [code_pool[int(x)] for x in rng.integers(0, len(code_pool), size=k)]
            if j % 5 == 0:
                t_conds.append(tuple(chosen))
            elif j % 7 == 0:
                t_conds.append(np.array(chosen, dtype="<U1") if k else np.empty(0, dtype="<U1"))
            else:
                t_conds.append(chosen)

        end_ns: int | np.ndarray = (
            int(EPOCH_NS + rng.integers(0, span + 5))
            if trial % 3 != 0
            else (EPOCH_NS + rng.integers(0, span + 6, size=m, dtype=np.int64))
        )
        max_age_ns: int | np.ndarray = (
            int(rng.integers(0, 8)) if trial % 3 != 1 else rng.integers(0, 8, size=m, dtype=np.int64)
        )

        book = TopOfBook.from_quotes(q_ts, q_bp, q_ap, q_bs, q_as, shares_per_unit=scale)
        cond_arg: object = t_conds
        if trial % 4 == 0:
            arr_conds = np.empty(m, dtype=object)
            for j, c in enumerate(t_conds):
                arr_conds[j] = c
            cond_arg = arr_conds

        got = classify_prints(book, t_ts, t_px, t_sh, cond_arg, end_ns=end_ns, max_age_ns=max_age_ns)

        scales = [scale] * n if isinstance(scale, int) else scale.tolist()
        q_rows = list(
            zip(q_ts.tolist(), q_bp.tolist(), q_ap.tolist(), q_bs.tolist(), q_as.tolist(), scales, strict=True)
        )
        t_rows = list(zip(t_ts.tolist(), t_px.tolist(), t_sh.tolist(), t_conds, strict=True))
        end_ref = end_ns if isinstance(end_ns, int) else end_ns.tolist()
        age_ref = max_age_ns if isinstance(max_age_ns, int) else max_age_ns.tolist()
        ref = _slow_oracle(q_rows, t_rows, end_ref, age_ref)

        assert got.dtype == np.int8
        assert got.tolist() == ref

        # Unsorted trade-order permutation invariance.
        if m > 1:
            perm = rng.permutation(m)
            p_end = end_ns if isinstance(end_ns, int) else end_ns[perm]
            p_age = max_age_ns if isinstance(max_age_ns, int) else max_age_ns[perm]
            p_conds = [t_conds[int(i)] for i in perm]
            p_got = classify_prints(book, t_ts[perm], t_px[perm], t_sh[perm], p_conds, end_ns=p_end, max_age_ns=p_age)
            assert p_got.tolist() == [ref[int(i)] for i in perm]
