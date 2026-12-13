from __future__ import annotations

import bisect
import io
import itertools
import zipfile

import numpy as np
import pytest

from bayn_research.intraday.colab_intraday import _pack as pack_colab_bundle
from bayn_research.intraday.quotes import MatchStatus, TopOfBook

EPOCH_NS = 1_796_826_600_000_000_000  # > 2**53; float64 loses ns precision
INT64_MIN, INT64_MAX = np.iinfo(np.int64).min, np.iinfo(np.int64).max


def _collapse_rows(rows):
    by_ts: dict[int, set[tuple[int, int, int, int]]] = {}
    for ts, bp, ap, bs, a_s, scale in rows:
        by_ts.setdefault(ts, set()).add((bp, ap, bs * scale, a_s * scale))
    return by_ts, sorted(by_ts)


def _reference_match(rows, queries):
    by_ts, uniq = _collapse_rows(rows)
    out = []
    for target, qty, max_age, limit in queries:
        pos = bisect.bisect_right(uniq, target) - 1
        if pos < 0:
            out.append((MatchStatus.MISSING, -1, -1, -1, 0))
            continue
        qts, age = uniq[pos], target - uniq[pos]
        if age > max_age:
            out.append((MatchStatus.STALE, -1, qts, age, 0))
        elif len(by_ts[qts]) > 1:
            out.append((MatchStatus.AMBIGUOUS, -1, qts, age, 0))
        else:
            bp, ap, bsh, ash = next(iter(by_ts[qts]))
            avail, px = (ash, ap) if qty > 0 else (bsh, bp)
            if bp <= 0 or ap <= bp or bsh <= 0 or ash <= 0:
                out.append((MatchStatus.INVALID, -1, qts, age, 0))
            elif avail < abs(qty):
                out.append((MatchStatus.DEPTH, -1, qts, age, avail))
            elif limit is not None and ((qty > 0 and px > limit) or (qty < 0 and px < limit)):
                out.append((MatchStatus.LIMIT, -1, qts, age, avail))
            else:
                out.append((MatchStatus.MATCHED, px, qts, age, avail))
    return out


def _reference_match_first_after(rows, queries):
    by_ts, uniq = _collapse_rows(rows)
    out = []
    for after, qty, deadline in queries:
        if after >= deadline:
            out.append((MatchStatus.MISSING, -1, -1, -1, 0))
            continue
        req = abs(qty)
        pos = bisect.bisect_right(uniq, after)
        hit = (MatchStatus.MISSING, -1, -1, -1, 0)
        while pos < len(uniq) and uniq[pos] <= deadline:
            qts = uniq[pos]
            pos += 1
            if len(by_ts[qts]) > 1:
                continue
            bp, ap, bsh, ash = next(iter(by_ts[qts]))
            if bp <= 0 or ap <= bp or bsh <= 0 or ash <= 0:
                continue
            avail, px = (ash, ap) if qty > 0 else (bsh, bp)
            if avail >= req:
                hit = (MatchStatus.MATCHED, px, qts, qts - after, avail)
                break
        out.append(hit)
    return out


def _as_tuples(res):
    return [
        (MatchStatus(int(s)), p, qn, ag, av)
        for s, p, qn, ag, av in zip(
            res.status.tolist(),
            res.price.tolist(),
            res.quote_ns.tolist(),
            res.age_ns.tolist(),
            res.available_shares.tolist(),
            strict=True,
        )
    ]


def test_boundaries_signs_depth_limits_and_empty_book():
    book = TopOfBook.from_quotes(
        [EPOCH_NS + 10, EPOCH_NS], [10_005, 10_000], [10_007, 10_002], [3, 5], [4, 2], shares_per_unit=100
    )
    t = [EPOCH_NS - 1, EPOCH_NS, EPOCH_NS + 5, EPOCH_NS + 6, EPOCH_NS + 10, EPOCH_NS + 11, EPOCH_NS + 12, EPOCH_NS + 13]
    res = book.match(
        t,
        [100, 200, -500, 100, 401, -301, 400, -300],
        max_age_ns=5,
        limit_price=[10_010, 10_002, 10_000, 10_010, 10_001, 10_010, 10_006, 10_006],
    )
    assert res.status.tolist() == [
        MatchStatus.MISSING,
        MatchStatus.MATCHED,
        MatchStatus.MATCHED,
        MatchStatus.STALE,
        MatchStatus.DEPTH,
        MatchStatus.DEPTH,
        MatchStatus.LIMIT,
        MatchStatus.LIMIT,
    ]
    assert res.price.tolist() == [-1, 10_002, 10_000, -1, -1, -1, -1, -1]
    assert res.age_ns.tolist() == [-1, 0, 5, 6, 0, 1, 2, 3]
    assert res.available_shares.tolist() == [0, 200, 500, 0, 400, 300, 400, 300]
    assert res.matched.tolist() == [False, True, True, False, False, False, False, False]
    assert book.match([EPOCH_NS, EPOCH_NS + 1], [100, 100], max_age_ns=0).status.tolist() == [
        MatchStatus.MATCHED,
        MatchStatus.STALE,
    ]
    assert book.match(np.array([EPOCH_NS], dtype=">u8"), np.array([200], dtype=">i8"), max_age_ns=0).price.tolist() == [
        10_002
    ]
    empty = TopOfBook.from_quotes([], [], [], [], [], shares_per_unit=1)
    assert empty.match([0], [1], max_age_ns=5).status.tolist() == [MatchStatus.MISSING]

    # Sorted unique contiguous int64 inputs are snapshotted and stored read-only (no caller aliasing).
    for scale in (1, 100):
        ts = np.array([10, 20], dtype=np.int64)
        bp = np.array([100, 101], dtype=np.int64)
        ap = np.array([102, 103], dtype=np.int64)
        bs = np.array([5, 6], dtype=np.int64)
        a_s = np.array([7, 8], dtype=np.int64)
        snap = TopOfBook.from_quotes(ts, bp, ap, bs, a_s, shares_per_unit=scale)
        ts[:] = [30, 5]
        bp[:] = 200
        ap[:] = [99, 98]  # crossing caller buffer must not affect cached book
        bs[:] = 0
        a_s[:] = 0
        got = snap.match([10, 20], [7 * scale, -6 * scale], max_age_ns=0)
        assert (got.status.tolist(), got.price.tolist()) == ([MatchStatus.MATCHED, MatchStatus.MATCHED], [102, 101])
        with pytest.raises(ValueError, match="read-only"):
            snap.ask_price[0] = 99


@pytest.mark.parametrize(
    "bad", [(0, 102, 5, 5), (100, 0, 5, 5), (100, 100, 5, 5), (103, 102, 5, 5), (100, 102, 0, 5), (100, 102, 5, -1)]
)
@pytest.mark.parametrize("qty", [100, -100])
def test_never_rewinds_past_invalid_quote(bad, qty):
    bp, ap, bs, a_s = bad
    res = TopOfBook.from_quotes([100, 101], [100, bp], [102, ap], [10, bs], [10, a_s], shares_per_unit=100).match(
        [101], [qty], max_age_ns=10
    )
    assert (res.status.tolist(), res.price.tolist(), res.quote_ns.tolist(), res.available_shares.tolist()) == (
        [MatchStatus.INVALID],
        [-1],
        [101],
        [0],
    )


def test_ambiguity_permutations_and_pre_post_invariance():
    rows = [
        (100, 1000, 1002, 5, 5, 100),
        (100, 1000, 1002, 5, 5, 100),
        (200, 1000, 1002, 5, 5, 100),
        (200, 1000, 1002, 5, 6, 100),  # conflict on ask_size
        (200, 1000, 1002, 5, 5, 100),
        (300, 1002, 1002, 5, 5, 100),  # identical locked -> INVALID
        (300, 1002, 1002, 5, 5, 100),
        (400, 1000, 1002, 2, 3, 100),
        (400, 1000, 1002, 200, 300, 1),  # normalized cross-unit agreement
        (500, 1000, 1010, 10, 10, 1),
    ]
    targets, shares, limits = [50, 105, 150, 205, 305, 405, 505], [200, 200, 200, 200, 200, 400, 5], [1005] * 7
    out_fields = ("status", "price", "quote_ns", "age_ns", "available_shares")

    def _run(data):
        ts, bp, ap, bs, a_s, sc = (list(c) for c in zip(*data, strict=True))
        book = TopOfBook.from_quotes(ts, bp, ap, bs, a_s, shares_per_unit=sc)
        return book, book.match(targets, shares, max_age_ns=10, limit_price=limits)

    base_book, base = _run(rows)
    assert base.status.tolist() == [
        MatchStatus.MISSING,
        MatchStatus.MATCHED,
        MatchStatus.STALE,
        MatchStatus.AMBIGUOUS,
        MatchStatus.INVALID,
        MatchStatus.DEPTH,
        MatchStatus.LIMIT,
    ]
    for perm in itertools.permutations(rows[2:5]):
        book_p, res_p = _run(rows[:2] + list(perm) + rows[5:])
        for a in ("timestamp_ns", "bid_price", "ask_price", "bid_shares", "ask_shares", "ambiguous", "valid"):
            np.testing.assert_array_equal(getattr(book_p, a), getattr(base_book, a))
        for f in out_fields:
            np.testing.assert_array_equal(getattr(res_p, f), getattr(base, f))

    for i, target in enumerate(targets):
        _, f_res = _run([*rows, (target + 1, 900, 901, 999, 999, 1), (target + 1, 900, 902, 999, 999, 1)])
        assert [getattr(f_res, f)[i] for f in out_fields] == [getattr(base, f)[i] for f in out_fields]
        if (qts := int(base.quote_ns[i])) > 0:
            _, p_res = _run([(qts - 1, 1000, 1001, 999, 999, 1), *[r for r in rows if r[0] >= qts]])
            assert [getattr(p_res, f)[i] for f in out_fields] == [getattr(base, f)[i] for f in out_fields]

    for field in ("bid_price", "ask_price", "bid_size", "ask_size"):
        cols = {"bid_price": [100, 100], "ask_price": [102, 102], "bid_size": [5, 5], "ask_size": [6, 6]}
        cols[field][1] += 1
        res = TopOfBook.from_quotes([50, 50], **cols, shares_per_unit=1).match([50], [1], max_age_ns=0)
        assert res.status.tolist() == [MatchStatus.AMBIGUOUS]


@pytest.mark.parametrize(
    ("target", "kwargs"),
    [
        ("book", {"timestamp_ns": [10.0]}),
        ("book", {"timestamp_ns": [True]}),
        ("book", {"timestamp_ns": np.ma.array([10], mask=[True])}),
        ("book", {"timestamp_ns": np.array([np.datetime64("NaT")]).astype(np.int64)}),
        ("book", {"timestamp_ns": [-1]}),
        ("book", {"timestamp_ns": np.array([2**63], dtype=np.uint64)}),
        ("book", {"timestamp_ns": np.array([2**64 - 1], dtype=">u8")}),
        ("book", {"timestamp_ns": np.array([np.timedelta64(1, "ns")])}),
        ("book", {"bid_price": [100, 101]}),
        ("book", {"shares_per_unit": 0}),
        ("book", {"shares_per_unit": True}),
        ("book", {"shares_per_unit": np.timedelta64(1, "ns")}),
        ("book", {"shares_per_unit": np.uint64(2**63)}),
        ("book", {"bid_size": [INT64_MAX // 2 + 1], "shares_per_unit": 2}),
        ("book", {"ask_size": [INT64_MIN // 2 - 1], "shares_per_unit": 2}),
        ("match", {"target_ns": [10.0]}),
        ("match", {"target_ns": [-1]}),
        ("match", {"signed_shares": [0]}),
        ("match", {"signed_shares": [INT64_MIN]}),
        ("match", {"signed_shares": np.array([2**64 - 1], dtype=">u8")}),
        ("match", {"signed_shares": np.array([np.timedelta64(1, "ns")])}),
        ("match", {"signed_shares": [np.timedelta64(1, "ns")]}),
        ("match", {"max_age_ns": -1}),
        ("match", {"max_age_ns": False}),
        ("match", {"max_age_ns": np.timedelta64(1, "ns")}),
        ("match", {"max_age_ns": np.array([2**64 - 1], dtype=">u8")}),
        ("match", {"limit_price": [0]}),
        ("match", {"limit_price": [100, 101]}),
        ("first_after", {"after_ns": [10.0]}),
        ("first_after", {"after_ns": [True]}),
        ("first_after", {"after_ns": [-1]}),
        ("first_after", {"after_ns": np.ma.array([10], mask=[True])}),
        ("first_after", {"after_ns": np.array([np.datetime64("NaT")]).astype(np.int64)}),
        ("first_after", {"after_ns": np.array([2**64 - 1], dtype=">u8")}),
        ("first_after", {"after_ns": np.array([np.timedelta64(1, "ns")])}),
        ("first_after", {"signed_shares": [0]}),
        ("first_after", {"signed_shares": [INT64_MIN]}),
        ("first_after", {"signed_shares": [1, 2]}),
        ("first_after", {"signed_shares": np.array([2**64 - 1], dtype=">u8")}),
        ("first_after", {"signed_shares": np.array([np.timedelta64(1, "ns")])}),
        ("first_after", {"deadline_ns": -1}),
        ("first_after", {"deadline_ns": False}),
        ("first_after", {"deadline_ns": np.uint64(2**63)}),
        ("first_after", {"deadline_ns": np.timedelta64(1, "ns")}),
        ("first_after", {"deadline_ns": np.array([2**64 - 1], dtype=">u8")}),
        ("first_after", {"deadline_ns": [10, 20]}),
        ("first_after", {"deadline_ns": [-1]}),
    ],
)
def test_rejects_malformed_inputs(target, kwargs):
    if target == "book":
        base = {"timestamp_ns": [10], "bid_price": [100], "ask_price": [102], "bid_size": [5], "ask_size": [5]}
        with pytest.raises(ValueError):
            TopOfBook.from_quotes(**(base | {"shares_per_unit": 1} | kwargs))
    elif target == "match":
        book = TopOfBook.from_quotes([10], [100], [102], [5], [5], shares_per_unit=1)
        with pytest.raises(ValueError):
            book.match(**({"target_ns": [10], "signed_shares": [1], "max_age_ns": 5, "limit_price": None} | kwargs))
    else:
        book = TopOfBook.from_quotes([10], [100], [102], [5], [5], shares_per_unit=1)
        with pytest.raises(ValueError):
            book.match_first_after(**({"after_ns": [10], "signed_shares": [1], "deadline_ns": 20} | kwargs))


def test_match_first_after_skips_boundaries_mutation_and_int64_edges():
    # Book containing exact-ts match, conflict, locked, crossed, zero-size, insufficient-size, valid, and post-cutoff.
    rows = [
        (EPOCH_NS, 10_000, 10_002, 5, 5, 100),  # == after_ns -> must skip
        (EPOCH_NS + 1, 10_000, 10_002, 5, 5, 100),
        (EPOCH_NS + 1, 10_000, 10_003, 5, 5, 100),  # conflict -> AMBIGUOUS, skip
        (EPOCH_NS + 2, 10_002, 10_002, 5, 5, 100),  # locked -> skip
        (EPOCH_NS + 3, 10_005, 10_004, 5, 5, 100),  # crossed -> skip
        (EPOCH_NS + 4, 10_000, 10_002, 0, 5, 100),  # zero bid size -> skip
        (EPOCH_NS + 5, 10_000, 10_002, 5, 0, 100),  # zero ask size -> skip
        (EPOCH_NS + 6, 10_000, 10_002, 1, 4, 100),  # valid: bid=100, ask=400
        (EPOCH_NS + 7, 10_001, 10_004, 3, 2, 100),  # valid: bid=300, ask=200
        (EPOCH_NS + 8, 10_003, 10_006, 6, 6, 100),  # valid: bid=600, ask=600
        (EPOCH_NS + 15, 10_010, 10_012, 9, 9, 100),  # after cutoff for deadline EPOCH_NS + 8
    ]
    ts, bp, ap, bs, a_s, sc = (list(c) for c in zip(*rows, strict=True))
    book = TopOfBook.from_quotes(ts, bp, ap, bs, a_s, shares_per_unit=sc)

    # Strict as-of match remains unchanged (does not recover or skip past ambiguous/invalid).
    assert book.match([EPOCH_NS + 1, EPOCH_NS + 2], [100, -100], max_age_ns=5).status.tolist() == [
        MatchStatus.AMBIGUOUS,
        MatchStatus.INVALID,
    ]

    # Exact boundaries, both directions, ties, skips, after-cutoff requests, and scalar/vector deadlines.
    after = [
        EPOCH_NS,  # buy 400 -> exact depth tie at +6
        EPOCH_NS,  # sell -300 -> skips +6 (bid 100), exact depth tie at +7
        EPOCH_NS,  # buy 600 -> exact deadline tie at +8
        EPOCH_NS,  # buy 601 -> skips all up to +8; +15 is past cutoff -> MISSING
        EPOCH_NS + 8,  # after_ns == deadline_ns -> empty window -> MISSING
        EPOCH_NS + 9,  # after_ns > deadline_ns -> empty window -> MISSING
        EPOCH_NS + 7,  # sell -600 -> exact deadline tie at +8
        EPOCH_NS + 8,  # buy 900 with deadline +14 -> +15 is after cutoff -> MISSING
        EPOCH_NS + 8,  # buy 900 with deadline +15 -> exact boundary at +15
    ]
    qty = [400, -300, 600, 601, 100, -100, -600, 900, 900]
    deadlines = [EPOCH_NS + 8] * 7 + [EPOCH_NS + 14, EPOCH_NS + 15]
    res = book.match_first_after(after, qty, deadline_ns=deadlines)
    assert _as_tuples(res) == [
        (MatchStatus.MATCHED, 10_002, EPOCH_NS + 6, 6, 400),
        (MatchStatus.MATCHED, 10_001, EPOCH_NS + 7, 7, 300),
        (MatchStatus.MATCHED, 10_006, EPOCH_NS + 8, 8, 600),
        (MatchStatus.MISSING, -1, -1, -1, 0),
        (MatchStatus.MISSING, -1, -1, -1, 0),
        (MatchStatus.MISSING, -1, -1, -1, 0),
        (MatchStatus.MATCHED, 10_003, EPOCH_NS + 8, 1, 600),
        (MatchStatus.MISSING, -1, -1, -1, 0),
        (MatchStatus.MATCHED, 10_012, EPOCH_NS + 15, 7, 900),
    ]
    assert res.matched.tolist() == [True, True, True, False, False, False, True, False, True]

    # Scalar deadline_ns + cutoff/pre-window invariance + permutation invariance of conflicting rows.
    scalar_res = book.match_first_after(after[:7], qty[:7], deadline_ns=EPOCH_NS + 8)
    assert _as_tuples(scalar_res) == _as_tuples(res)[:7]
    for perm in itertools.permutations(rows[1:3]):
        p_rows = [rows[0], *perm, *rows[3:], (EPOCH_NS + 9, 9_000, 9_001, 999, 999, 100)]
        p_ts, p_bp, p_ap, p_bs, p_as, p_sc = (list(c) for c in zip(*p_rows, strict=True))
        p_book = TopOfBook.from_quotes(p_ts, p_bp, p_ap, p_bs, p_as, shares_per_unit=p_sc)
        assert _as_tuples(p_book.match_first_after(after[:7], qty[:7], deadline_ns=EPOCH_NS + 8)) == _as_tuples(res)[:7]

    # Empty book, all-invalid book, empty queries, non-native byte order, INT64_MAX edges.
    empty = TopOfBook.from_quotes([], [], [], [], [], shares_per_unit=1)
    assert _as_tuples(empty.match_first_after([0], [1], deadline_ns=10)) == [(MatchStatus.MISSING, -1, -1, -1, 0)]
    all_bad = TopOfBook.from_quotes(
        [5, 5, 6], [100, 100, 105], [102, 103, 104], [5, 5, 5], [5, 5, 5], shares_per_unit=1
    )
    assert _as_tuples(all_bad.match_first_after([0], [1], deadline_ns=10)) == [(MatchStatus.MISSING, -1, -1, -1, 0)]
    assert _as_tuples(book.match_first_after([], [], deadline_ns=10)) == []
    assert _as_tuples(book.match_first_after([], [], deadline_ns=[])) == []

    be = book.match_first_after(
        np.array([EPOCH_NS, EPOCH_NS], dtype=">u8"),
        np.array([400, -300], dtype=">i8"),
        deadline_ns=np.array([EPOCH_NS + 8, EPOCH_NS + 8], dtype=">u8"),
    )
    assert _as_tuples(be) == _as_tuples(res)[:2]

    edge_book = TopOfBook.from_quotes(
        [0, INT64_MAX], [100, 200], [101, 201], [INT64_MAX, INT64_MAX], [INT64_MAX, INT64_MAX], shares_per_unit=1
    )
    edge_res = edge_book.match_first_after(
        [0, 0, INT64_MAX], [INT64_MAX, -INT64_MAX, 1], deadline_ns=[INT64_MAX, 0, INT64_MAX]
    )
    assert _as_tuples(edge_res) == [
        (MatchStatus.MATCHED, 201, INT64_MAX, INT64_MAX, INT64_MAX),
        (MatchStatus.MISSING, -1, -1, -1, 0),
        (MatchStatus.MISSING, -1, -1, -1, 0),
    ]

    # Caller mutation safety: quote buffers, query buffers (including read-only), and returned arrays.
    q_ts = np.array([10, 20, 30], dtype=np.int64)
    q_bp = np.array([100, 101, 102], dtype=np.int64)
    q_ap = np.array([102, 103, 104], dtype=np.int64)
    q_bs = np.array([1, 2, 5], dtype=np.int64)
    q_as = np.array([1, 5, 2], dtype=np.int64)
    snap = TopOfBook.from_quotes(q_ts, q_bp, q_ap, q_bs, q_as, shares_per_unit=1)
    q_ts[:], q_bp[:], q_ap[:], q_bs[:], q_as[:] = 0, 200, 99, 0, 0

    in_after = np.array([10, 10], dtype=np.int64)
    in_qty = np.array([5, -5], dtype=np.int64)
    in_dead = np.array([30, 30], dtype=np.int64)
    in_after.setflags(write=False)
    in_qty.setflags(write=False)
    in_dead.setflags(write=False)
    first = snap.match_first_after(in_after, in_qty, deadline_ns=in_dead)
    expected = [
        (MatchStatus.MATCHED, 103, 20, 10, 5),
        (MatchStatus.MATCHED, 102, 30, 20, 5),
    ]
    assert _as_tuples(first) == expected
    first.price[:] = 0
    first.quote_ns[:] = 0
    assert _as_tuples(snap.match_first_after(in_after, in_qty, deadline_ns=in_dead)) == expected


def test_randomized_parity_explicit_kwargs_fills_and_colab(tmp_path):
    with pytest.raises(TypeError, match="shares_per_unit"):
        TopOfBook.from_quotes([10], [100], [101], [5], [5])  # type: ignore[call-arg]
    with pytest.raises(TypeError, match="max_age_ns"):
        TopOfBook.from_quotes([10], [100], [101], [5], [5], shares_per_unit=1).match([10], [1])  # type: ignore[call-arg]
    with pytest.raises(TypeError, match="deadline_ns"):
        TopOfBook.from_quotes([10], [100], [101], [5], [5], shares_per_unit=1).match_first_after([10], [1])  # type: ignore[call-arg]

    rng = np.random.default_rng(20261213)
    for trial in range(30):
        n = trial + 1 if trial < 10 else int(rng.integers(0, 70))
        m = int(rng.integers(0, 140))
        ts = EPOCH_NS + rng.integers(0, max(1, n // 2 + 10), size=n, dtype=np.int64)
        bp, ap = (rng.choice([-1, 0, 999, 1000, 1001, 1002], size=n).astype(np.int64) for _ in range(2))
        bs, a_s = (rng.choice([-1, 0, 1, 2, 5, 10, 25, 50], size=n).astype(np.int64) for _ in range(2))
        scale = int(rng.choice([1, 10, 100])) if trial % 2 == 0 else rng.choice([1, 10, 100], size=n).astype(np.int64)
        targets = EPOCH_NS + rng.integers(-3, max(8, n // 2 + 16), size=m, dtype=np.int64)
        if trial % 3 == 0:
            # Repeated sizes (exercises grouped path)
            qty = rng.choice([-500, -100, 100, 500], size=m).astype(np.int64)
        else:
            # Varying sizes (exercises binary max-tree + mixed path)
            signs = rng.choice([-1, 1], size=m).astype(np.int64)
            qty = signs * rng.integers(1, 6000, size=m, dtype=np.int64)
        max_age = int(rng.integers(0, 8)) if trial % 3 == 0 else rng.integers(0, 8, size=m).astype(np.int64)
        limits = rng.choice([999, 1000, 1001, 1002], size=m).astype(np.int64) if trial % 2 else None
        deadlines = (
            int(EPOCH_NS + rng.integers(0, max(5, n // 2 + 12)))
            if trial % 3 == 0
            else (targets + rng.integers(-2, 12, size=m, dtype=np.int64))
        )

        book = TopOfBook.from_quotes(ts, bp, ap, bs, a_s, shares_per_unit=scale)
        got = book.match(targets, qty, max_age_ns=max_age, limit_price=limits)
        got_after = book.match_first_after(targets, qty, deadline_ns=deadlines)

        scales = [scale] * n if isinstance(scale, int) else scale.tolist()
        max_ages = [max_age] * m if isinstance(max_age, int) else max_age.tolist()
        lim_list = limits.tolist() if limits is not None else [None] * m
        dead_list = [deadlines] * m if isinstance(deadlines, int) else deadlines.tolist()
        rows = list(zip(ts.tolist(), bp.tolist(), ap.tolist(), bs.tolist(), a_s.tolist(), scales, strict=True))
        ref = _reference_match(rows, list(zip(targets.tolist(), qty.tolist(), max_ages, lim_list, strict=True)))
        ref_after = _reference_match_first_after(
            rows, list(zip(targets.tolist(), qty.tolist(), dead_list, strict=True))
        )
        assert _as_tuples(got) == ref
        assert _as_tuples(got_after) == ref_after

        # Query-order invariance for match_first_after
        if m > 1:
            perm = rng.permutation(m)
            p_dead = deadlines if isinstance(deadlines, int) else deadlines[perm]
            p_after = book.match_first_after(targets[perm], qty[perm], deadline_ns=p_dead)
            assert _as_tuples(p_after) == [ref_after[int(i)] for i in perm]

    # Exercise the general max-tree path (>8 distinct sizes/side) on an odd-length book with skipped crossed quotes.
    n_mix = 131
    mix_ts = EPOCH_NS + np.arange(n_mix, dtype=np.int64) * 10
    mix_bp = np.where(np.arange(n_mix) % 11 == 0, 1005, 1000).astype(np.int64)
    mix_ap = np.full(n_mix, 1002, dtype=np.int64)  # crossed every 11th row
    mix_bs = rng.integers(1, 500, size=n_mix, dtype=np.int64)
    mix_as = rng.integers(1, 500, size=n_mix, dtype=np.int64)
    mix_book = TopOfBook.from_quotes(mix_ts, mix_bp, mix_ap, mix_bs, mix_as, shares_per_unit=1)
    mix_after = EPOCH_NS + rng.integers(-20, n_mix * 10, size=240, dtype=np.int64)
    mix_dead = mix_after + rng.integers(0, 400, size=240, dtype=np.int64)
    mix_qty = np.concatenate(
        [
            np.full(90, 450, dtype=np.int64),
            np.full(90, -450, dtype=np.int64),
            np.arange(350, 380, dtype=np.int64),
            -np.arange(350, 380, dtype=np.int64),
        ]
    )
    mix_rows = list(
        zip(
            mix_ts.tolist(),
            mix_bp.tolist(),
            mix_ap.tolist(),
            mix_bs.tolist(),
            mix_as.tolist(),
            [1] * n_mix,
            strict=True,
        )
    )
    mix_ref = _reference_match_first_after(
        mix_rows, list(zip(mix_after.tolist(), mix_qty.tolist(), mix_dead.tolist(), strict=True))
    )
    assert _as_tuples(mix_book.match_first_after(mix_after, mix_qty, deadline_ns=mix_dead)) == mix_ref

    script = tmp_path / "study.py"
    script.write_text("from bayn_research.intraday.quotes import TopOfBook\n", encoding="utf-8")
    buf = io.BytesIO()
    pack_colab_bundle(buf, script, [])
    with zipfile.ZipFile(buf) as archive:
        assert "bayn_research/intraday/quotes.py" in archive.namelist()

    torch = pytest.importorskip("torch")
    from bayn_research.intraday.fills import evaluate_fills

    book = TopOfBook.from_quotes(
        [EPOCH_NS, EPOCH_NS + 60_000_000_000, EPOCH_NS + 120_000_000_000],
        [9_998, 10_050, 10_050],
        [10_000, 10_052, 10_040],
        [5, 5, 5],
        [5, 5, 5],
        shares_per_unit=100,
    )
    signed = np.array([200, -200, 100], dtype=np.int64)
    res = book.match(
        [EPOCH_NS + 500_000, EPOCH_NS + 60_000_500_000, EPOCH_NS + 120_000_500_000], signed, max_age_ns=1_000_000_000
    )

    def _score(px, qty_arr, mins):
        n_rows = len(mins)
        return evaluate_fills(
            "a" * 64,
            dates=("2026-12-09",),
            symbols=("AAPL",),
            session_minutes=[390],
            day=np.zeros(n_rows, dtype=np.int64),
            symbol=np.zeros(n_rows, dtype=np.int64),
            minute=mins,
            price=px.astype(np.float64) / 100.0,
            shares=qty_arr.astype(np.float64) / 100_000.0,
        )

    with pytest.raises(ValueError, match="positive fill prices"):
        _score(res.price, signed, [1, 2, 3])
    ok = res.matched
    ev = _score(res.price[ok], signed[ok], [1, 2])
    assert ev.total_round_trips == 1 and isinstance(ev.net_returns[2], torch.Tensor)
    assert ev.net_returns[2].tolist() == pytest.approx([0.001 - 0.401 * 2 / 20_000])

    # Unfilled match_first_after rows also fail closed in evaluate_fills; matched rows score cleanly.
    after_res = book.match_first_after(
        [EPOCH_NS - 1, EPOCH_NS + 59_000_000_000, EPOCH_NS + 119_000_000_000],
        signed,
        deadline_ns=EPOCH_NS + 125_000_000_000,
    )
    with pytest.raises(ValueError, match="positive fill prices"):
        _score(after_res.price, signed, [1, 2, 3])
    ok_after = after_res.matched
    assert ok_after.tolist() == [True, True, False]
    ev_after = _score(after_res.price[ok_after], signed[ok_after], [1, 2])
    assert ev_after.total_round_trips == 1 and ev_after.net_returns[2].tolist() == pytest.approx(
        ev.net_returns[2].tolist()
    )


def _assert_matches_contract(res, expected, m: int) -> None:
    assert res.status.shape == (m,) and res.status.dtype == np.uint8
    for arr in (res.price, res.quote_ns, res.age_ns, res.available_shares):
        assert arr.shape == (m,) and arr.dtype == np.int64
    assert _as_tuples(res) == expected
    assert res.matched.tolist() == [row[0] == MatchStatus.MATCHED for row in expected]


def test_match_first_after_small_batch_oracle_and_adversarial_scans():
    rng = np.random.default_rng(2026121302)

    # Randomized slow-oracle parity across small-batch sizes, threshold boundary (63/64/65),
    # timestamp collisions (identical + conflicting ambiguous), invalid quotes, duplicate after_ns,
    # mixed directions, repeated/distinct depths, and scalar/vector varied deadlines.
    for trial in range(60):
        n = int(rng.integers(1, 140))
        m = (1, 2, 3, 5, 12, 32, 63, 64, 65)[trial % 9]
        ts = EPOCH_NS + rng.integers(0, max(1, n // 2 + 8), size=n, dtype=np.int64)
        bp = rng.choice([-1, 0, 999, 1000, 1001, 1002], size=n).astype(np.int64)
        ap = rng.choice([-1, 0, 999, 1000, 1001, 1002], size=n).astype(np.int64)
        bs = rng.choice([-1, 0, 1, 2, 5, 10, 25], size=n).astype(np.int64)
        a_s = rng.choice([-1, 0, 1, 2, 5, 10, 25], size=n).astype(np.int64)
        scale = int(rng.choice([1, 10, 100])) if trial % 2 == 0 else rng.choice([1, 10, 100], size=n).astype(np.int64)
        book = TopOfBook.from_quotes(ts, bp, ap, bs, a_s, shares_per_unit=scale)

        # Include duplicate after_ns, exact quote timestamps, pre-book and post-book times.
        base_pool = np.concatenate([ts, np.array([EPOCH_NS - 5, int(ts.max()) + 5], dtype=np.int64)])
        after = rng.choice(base_pool, size=m).astype(np.int64)
        if m >= 4 and trial % 2 == 0:
            after[1] = after[0]
            after[2] = after[0]

        if trial % 3 == 0:
            qty = rng.choice([-500, -100, 100, 500], size=m).astype(np.int64)
        elif trial % 3 == 1:
            qty = np.full(m, 100 if trial % 2 == 0 else -100, dtype=np.int64)
        else:
            signs = rng.choice([-1, 1], size=m).astype(np.int64)
            qty = signs * rng.integers(1, 3000, size=m, dtype=np.int64)

        dead_mode = trial % 4
        if dead_mode == 0:
            dead: int | np.int64 | np.uint64 | np.ndarray = int(EPOCH_NS + rng.integers(0, max(5, n // 2 + 12)))
        elif dead_mode == 1:
            dead = np.int64(int(ts.max()) + int(rng.integers(-4, 5)))
        elif dead_mode == 2:
            dead = np.uint64(int(ts.max()))
        else:
            dead = after + rng.integers(-3, max(8, n // 2 + 10), size=m, dtype=np.int64)
            dead = np.maximum(dead, 0)

        after_in: np.ndarray = after.copy()
        qty_in: np.ndarray = qty.copy()
        after_in.setflags(write=False)
        qty_in.setflags(write=False)
        if isinstance(dead, np.ndarray):
            dead.setflags(write=False)

        got = book.match_first_after(after_in, qty_in, deadline_ns=dead)
        scales = [scale] * n if isinstance(scale, int) else scale.tolist()
        dead_list = [int(dead)] * m if not isinstance(dead, np.ndarray) else dead.tolist()
        rows = list(zip(ts.tolist(), bp.tolist(), ap.tolist(), bs.tolist(), a_s.tolist(), scales, strict=True))
        ref = _reference_match_first_after(rows, list(zip(after.tolist(), qty.tolist(), dead_list, strict=True)))
        _assert_matches_contract(got, ref, m)

        # Direct parity between small path and vectorized path.
        dead_bound = int(dead) if not isinstance(dead, np.ndarray) else dead
        vec = book._match_first_after_vectorized(after, qty, dead_bound)
        _assert_matches_contract(vec, ref, m)

    # Adversarial near-full scans across probe boundary (12), chunk boundary (1024), and fallback span (>8192).
    n_adv = 9500
    adv_ts = EPOCH_NS + np.arange(n_adv, dtype=np.int64) * 10
    adv_bp = np.full(n_adv, 10_000, dtype=np.int64)
    adv_ap = np.full(n_adv, 10_002, dtype=np.int64)
    adv_bs = np.full(n_adv, 5, dtype=np.int64)
    adv_as = np.full(n_adv, 5, dtype=np.int64)
    # Place sparse invalid/ambiguous spikes and deep liquidity at exact boundary offsets.
    adv_ap[10:20] = 10_000  # locked stretch across probe boundary
    adv_as[5], adv_bs[5] = 50, 50  # hits inside probe
    adv_as[11], adv_bs[11] = 100, 100  # locked -> must skip
    adv_as[25], adv_bs[25] = 100, 100  # hits in chunk 1 (offset > 12, < 1024)
    adv_as[1040], adv_bs[1040] = 200, 200  # hits just past 1024-tick capped chunk
    adv_as[9499], adv_bs[9499] = 500, 500  # near-full scan hit at final tick
    # Inject an ambiguous collision at tick 25's timestamp + 5 (between ticks)
    adv_ts_all = np.concatenate([adv_ts, np.array([EPOCH_NS + 250, EPOCH_NS + 250], dtype=np.int64)])
    adv_bp_all = np.concatenate([adv_bp, np.array([10_000, 10_000], dtype=np.int64)])
    adv_ap_all = np.concatenate([adv_ap, np.array([10_002, 10_003], dtype=np.int64)])  # makes tick 25 ambiguous!
    adv_bs_all = np.concatenate([adv_bs, np.array([100, 100], dtype=np.int64)])
    adv_as_all = np.concatenate([adv_as, np.array([100, 100], dtype=np.int64)])
    adv_as_all[30] = 100
    adv_bs_all[30] = 100  # actual first valid 100-share tick after ambiguous tick 25
    adv_book = TopOfBook.from_quotes(adv_ts_all, adv_bp_all, adv_ap_all, adv_bs_all, adv_as_all, shares_per_unit=1)
    adv_rows = list(
        zip(
            adv_ts_all.tolist(),
            adv_bp_all.tolist(),
            adv_ap_all.tolist(),
            adv_bs_all.tolist(),
            adv_as_all.tolist(),
            [1] * adv_ts_all.size,
            strict=True,
        )
    )

    # 1) Repeated quantities (<=8 unique) with unsorted after_ns and non-monotonic varied deadlines.
    rep_after = np.array(
        [
            EPOCH_NS + 200,
            EPOCH_NS - 1,
            EPOCH_NS + 50,
            EPOCH_NS + 10_390,
            EPOCH_NS + 100,
            EPOCH_NS - 1,
            EPOCH_NS + 240,
            EPOCH_NS + 94_980,
            EPOCH_NS + 94_990,
            EPOCH_NS + 10_000,
            EPOCH_NS + 10_000,
            EPOCH_NS + 200,
        ],
        dtype=np.int64,
    )
    rep_qty = np.array([500, 500, 500, 500, 100, 100, 100, -500, -500, -200, -501, -500], dtype=np.int64)
    rep_dead = np.array(
        [
            EPOCH_NS + 94_990,
            EPOCH_NS + 50_000,  # tighter deadline than later query!
            EPOCH_NS + 94_980,  # misses 9499 by 1 tick
            EPOCH_NS + 94_990,
            EPOCH_NS + 300,  # exact tie at tick 30
            EPOCH_NS + 290,  # misses tick 30 (tick 25 is ambiguous!)
            EPOCH_NS + 300,
            EPOCH_NS + 94_990,
            EPOCH_NS + 94_990,  # after == deadline -> empty
            EPOCH_NS + 10_400,  # exact tie at tick 1040
            EPOCH_NS + 94_990,  # unfilled depth
            EPOCH_NS + 94_990,
        ],
        dtype=np.int64,
    )
    rep_ref = _reference_match_first_after(
        adv_rows, list(zip(rep_after.tolist(), rep_qty.tolist(), rep_dead.tolist(), strict=True))
    )
    _assert_matches_contract(adv_book.match_first_after(rep_after, rep_qty, deadline_ns=rep_dead), rep_ref, 12)
    # Scalar session-close deadline on same adversarial repeated queries
    rep_scalar_dead = int(adv_ts[-1])
    rep_scalar_ref = _reference_match_first_after(
        adv_rows, list(zip(rep_after.tolist(), rep_qty.tolist(), [rep_scalar_dead] * 12, strict=True))
    )
    _assert_matches_contract(
        adv_book.match_first_after(rep_after, rep_qty, deadline_ns=rep_scalar_dead), rep_scalar_ref, 12
    )

    # 2) Many distinct signed quantities (>8, total m=48 <= 64) on >8192-tick span exercising cap_scan + fallback_idx
    #    with mixed early hits, chunk hits, fallback near-full hits, unfilled rows, duplicates, and varied deadlines.
    dist_qty = np.array(
        [
            *[50, 100, 150, 200, 250, 300, 350, 400, 450, 500, 501, 600],
            *[-50, -100, -150, -200, -250, -300, -350, -400, -450, -500, -501, -600],
            *[50, 100, 200, 500, 500, 200, 100, 50, -50, -100, -200, -500],
            *[201, 202, 203, 204, 205, 206, -201, -202, -203, -204, -205, -206],
        ],
        dtype=np.int64,
    )
    dist_after = np.concatenate(
        [
            np.full(24, EPOCH_NS - 1, dtype=np.int64),
            np.array(
                [
                    EPOCH_NS + 40,
                    EPOCH_NS + 240,
                    EPOCH_NS + 10_300,
                    EPOCH_NS + 10_500,
                    EPOCH_NS + 20_000,
                    EPOCH_NS + 10_400,
                    EPOCH_NS + 300,
                    EPOCH_NS + 50,
                    EPOCH_NS + 40,
                    EPOCH_NS + 240,
                    EPOCH_NS + 10_300,
                    EPOCH_NS + 50_000,
                ],
                dtype=np.int64,
            ),
            EPOCH_NS + np.arange(12, dtype=np.int64) * 500,
        ]
    )
    dist_dead = np.full(48, EPOCH_NS + 94_990, dtype=np.int64)
    dist_dead[2::7] = EPOCH_NS + 10_390  # tighter deadlines mixed in
    dist_dead[5::9] = EPOCH_NS + 290
    dist_ref = _reference_match_first_after(
        adv_rows, list(zip(dist_after.tolist(), dist_qty.tolist(), dist_dead.tolist(), strict=True))
    )
    _assert_matches_contract(adv_book.match_first_after(dist_after, dist_qty, deadline_ns=dist_dead), dist_ref, 48)
    perm = rng.permutation(48)
    _assert_matches_contract(
        adv_book.match_first_after(dist_after[perm], dist_qty[perm], deadline_ns=dist_dead[perm]),
        [dist_ref[int(i)] for i in perm],
        48,
    )


def test_match_first_after_large_validation_strided_and_nonnative_book():
    book = TopOfBook.from_quotes(
        [EPOCH_NS, EPOCH_NS + 10, EPOCH_NS + 20, EPOCH_NS + 30],
        [100, 101, 102, 103],
        [102, 103, 104, 105],
        [5, 10, 15, 20],
        [5, 10, 15, 20],
        shares_per_unit=1,
    )

    # Large batch (>64) validation parity: reject negative after_ns, zero/INT64_MIN shares, negative/overflow dead.
    m_big = 70
    good_after = np.full(m_big, EPOCH_NS, dtype=np.int64)
    good_qty = np.full(m_big, 10, dtype=np.int64)
    good_dead = np.full(m_big, EPOCH_NS + 30, dtype=np.int64)

    bad_after = good_after.copy()
    bad_after[-1] = -1
    with pytest.raises(ValueError, match="nonnegative"):
        book.match_first_after(bad_after, good_qty, deadline_ns=EPOCH_NS + 30)

    bad_zero = good_qty.copy()
    bad_zero[-1] = 0
    with pytest.raises(ValueError, match="nonzero"):
        book.match_first_after(good_after, bad_zero, deadline_ns=EPOCH_NS + 30)

    bad_min = good_qty.copy()
    bad_min[35] = INT64_MIN
    with pytest.raises(ValueError, match="int64"):
        book.match_first_after(good_after, bad_min, deadline_ns=EPOCH_NS + 30)

    bad_dead = good_dead.copy()
    bad_dead[40] = -1
    with pytest.raises(ValueError, match="entries >= 0"):
        book.match_first_after(good_after, good_qty, deadline_ns=bad_dead)

    for bad_scalar_dead in (np.int64(-1), 2**63, np.uint64(2**63), True):
        with pytest.raises(ValueError):
            book.match_first_after([EPOCH_NS], [5], deadline_ns=bad_scalar_dead)

    # Valid np.int64/np.uint64 scalar deadlines, non-contiguous strided read-only slices, and -INT64_MAX qty.
    raw_after = np.array([EPOCH_NS, 999, EPOCH_NS + 10, 999], dtype=np.int64)
    raw_qty = np.array([10, 999, -15, 999], dtype=np.int64)
    raw_dead = np.array([EPOCH_NS + 30, 999, EPOCH_NS + 20, 999], dtype=np.int64)
    strided_after, strided_qty, strided_dead = raw_after[::2], raw_qty[::2], raw_dead[::2]
    for arr in (raw_after, raw_qty, raw_dead):
        arr.setflags(write=False)
    expected = [
        (MatchStatus.MATCHED, 103, EPOCH_NS + 10, 10, 10),
        (MatchStatus.MATCHED, 102, EPOCH_NS + 20, 10, 15),
    ]
    _assert_matches_contract(book.match_first_after(strided_after, strided_qty, deadline_ns=strided_dead), expected, 2)
    _assert_matches_contract(
        book.match_first_after(strided_after, strided_qty, deadline_ns=np.int64(EPOCH_NS + 30)), expected, 2
    )
    _assert_matches_contract(
        book.match_first_after(strided_after, strided_qty, deadline_ns=np.uint64(INT64_MAX)), expected, 2
    )

    # Manually constructed non-native big-endian book falls back safely to vectorized matcher.
    be_book = TopOfBook(
        timestamp_ns=book.timestamp_ns.astype(">i8"),
        bid_price=book.bid_price.astype(">i8"),
        ask_price=book.ask_price.astype(">i8"),
        bid_shares=book.bid_shares.astype(">i8"),
        ask_shares=book.ask_shares.astype(">i8"),
        ambiguous=book.ambiguous.copy(),
        valid=book.valid.copy(),
    )
    _assert_matches_contract(
        be_book.match_first_after(strided_after, strided_qty, deadline_ns=EPOCH_NS + 30), expected, 2
    )
