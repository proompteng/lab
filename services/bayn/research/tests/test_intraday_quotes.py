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


def _reference_match(rows, queries):
    by_ts: dict[int, set[tuple[int, int, int, int]]] = {}
    for ts, bp, ap, bs, a_s, scale in rows:
        by_ts.setdefault(ts, set()).add((bp, ap, bs * scale, a_s * scale))
    uniq, out = sorted(by_ts), []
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
    ],
)
def test_rejects_malformed_inputs(target, kwargs):
    if target == "book":
        base = {"timestamp_ns": [10], "bid_price": [100], "ask_price": [102], "bid_size": [5], "ask_size": [5]}
        with pytest.raises(ValueError):
            TopOfBook.from_quotes(**(base | {"shares_per_unit": 1} | kwargs))
    else:
        book = TopOfBook.from_quotes([10], [100], [102], [5], [5], shares_per_unit=1)
        with pytest.raises(ValueError):
            book.match(**({"target_ns": [10], "signed_shares": [1], "max_age_ns": 5, "limit_price": None} | kwargs))


def test_randomized_parity_explicit_kwargs_fills_and_colab(tmp_path):
    with pytest.raises(TypeError, match="shares_per_unit"):
        TopOfBook.from_quotes([10], [100], [101], [5], [5])  # type: ignore[call-arg]
    with pytest.raises(TypeError, match="max_age_ns"):
        TopOfBook.from_quotes([10], [100], [101], [5], [5], shares_per_unit=1).match([10], [1])  # type: ignore[call-arg]

    rng = np.random.default_rng(20261213)
    for trial in range(25):
        n, m = int(rng.integers(0, 60)), int(rng.integers(0, 80))
        ts = EPOCH_NS + rng.integers(0, 25, size=n, dtype=np.int64)
        bp, ap = (rng.choice([-1, 0, 999, 1000, 1001, 1002], size=n).astype(np.int64) for _ in range(2))
        bs, a_s = (rng.choice([-1, 0, 1, 2, 5, 10], size=n).astype(np.int64) for _ in range(2))
        scale = int(rng.choice([1, 10, 100])) if trial % 2 == 0 else rng.choice([1, 10, 100], size=n).astype(np.int64)
        targets = EPOCH_NS + rng.integers(-3, 32, size=m, dtype=np.int64)
        qty = rng.choice([-500, -100, -10, -1, 1, 10, 100, 500], size=m).astype(np.int64)
        max_age = int(rng.integers(0, 8)) if trial % 3 == 0 else rng.integers(0, 8, size=m).astype(np.int64)
        limits = rng.choice([999, 1000, 1001, 1002], size=m).astype(np.int64) if trial % 2 else None

        got = TopOfBook.from_quotes(ts, bp, ap, bs, a_s, shares_per_unit=scale).match(
            targets, qty, max_age_ns=max_age, limit_price=limits
        )
        scales = [scale] * n if isinstance(scale, int) else scale.tolist()
        max_ages = [max_age] * m if isinstance(max_age, int) else max_age.tolist()
        lim_list = limits.tolist() if limits is not None else [None] * m
        ref = _reference_match(
            list(zip(ts.tolist(), bp.tolist(), ap.tolist(), bs.tolist(), a_s.tolist(), scales, strict=True)),
            list(zip(targets.tolist(), qty.tolist(), max_ages, lim_list, strict=True)),
        )
        actual = [
            (MatchStatus(int(s)), p, qn, ag, av)
            for s, p, qn, ag, av in zip(
                got.status.tolist(),
                got.price.tolist(),
                got.quote_ns.tolist(),
                got.age_ns.tolist(),
                got.available_shares.tolist(),
                strict=True,
            )
        ]
        assert actual == ref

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
