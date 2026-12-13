from __future__ import annotations

import io
import itertools
import zipfile

import numpy as np
import pytest

from bayn_research.intraday.colab_intraday import _pack as pack_colab_bundle
from bayn_research.intraday.quotes import MatchStatus, TopOfBook

EPOCH_NS = 1_796_826_600_000_000_000  # 2026-12-09 09:30:00 ET (> 2**53; float64 loses ns precision)
INT64_MIN = np.iinfo(np.int64).min
INT64_MAX = np.iinfo(np.int64).max


def _slow_reference(
    rows: list[tuple[int, int, int, int, int, int]],
    queries: list[tuple[int, int, int, int | None]],
) -> list[tuple[MatchStatus, int, int, int, int]]:
    """Independent pure-Python reference oracle over raw (ts, bid, ask, bid_sz, ask_sz, scale)."""
    by_ts: dict[int, set[tuple[int, int, int, int]]] = {}
    for ts, bp, ap, bs, a_s, scale in rows:
        by_ts.setdefault(ts, set()).add((bp, ap, bs * scale, a_s * scale))
    sorted_ts = sorted(by_ts)

    out: list[tuple[MatchStatus, int, int, int, int]] = []
    for target, qty, max_age, limit in queries:
        candidates = [t for t in sorted_ts if t <= target]
        if not candidates:
            out.append((MatchStatus.MISSING, -1, -1, -1, 0))
            continue
        qts = candidates[-1]
        age = target - qts
        if age > max_age:
            out.append((MatchStatus.STALE, -1, qts, age, 0))
            continue
        states = by_ts[qts]
        if len(states) > 1:
            out.append((MatchStatus.AMBIGUOUS, -1, qts, age, 0))
            continue
        bp, ap, bsh, ash = next(iter(states))
        if bp <= 0 or ap <= bp or bsh <= 0 or ash <= 0:
            out.append((MatchStatus.INVALID, -1, qts, age, 0))
            continue
        is_buy = qty > 0
        avail = ash if is_buy else bsh
        side_px = ap if is_buy else bp
        if avail < abs(qty):
            out.append((MatchStatus.DEPTH, -1, qts, age, avail))
            continue
        if limit is not None and ((is_buy and side_px > limit) or (not is_buy and side_px < limit)):
            out.append((MatchStatus.LIMIT, -1, qts, age, avail))
            continue
        out.append((MatchStatus.MATCHED, side_px, qts, age, avail))
    return out


def test_ns_precision_exact_ties_age_equality_signs_depth_and_limits():
    book = TopOfBook(
        timestamp_ns=[EPOCH_NS + 10, EPOCH_NS],
        bid_price=[10_005, 10_000],
        ask_price=[10_007, 10_002],
        bid_size=[3, 5],
        ask_size=[4, 2],
        shares_per_unit=100,
    )
    # Query at 1 ns boundaries around EPOCH_NS (> 2**53) and exact limit/depth/age edges.
    targets = [
        EPOCH_NS - 1,  # missing (1 ns before first quote)
        EPOCH_NS,  # exact tie buy, age 0, exact depth 200, exact limit 10_002
        EPOCH_NS + 5,  # age == max_age (5 ns) sell, exact depth 500, exact limit 10_000
        EPOCH_NS + 6,  # age == max_age + 1 -> stale
        EPOCH_NS + 10,  # buy 401 > 400 -> depth
        EPOCH_NS + 11,  # sell -301 > 300 -> depth
        EPOCH_NS + 12,  # buy limit 10_006 < ask 10_007 -> limit
        EPOCH_NS + 13,  # sell limit 10_006 > bid 10_005 -> limit
        EPOCH_NS + 14,  # buy 400 at ask 10_007 with limit 10_007 -> matched
        EPOCH_NS + 15,  # sell -300 at bid 10_005 with limit 10_005 -> matched
    ]
    shares = [100, 200, -500, 100, 401, -301, 400, -300, 400, -300]
    limits = [10_010, 10_002, 10_000, 10_010, 10_001, 10_010, 10_006, 10_006, 10_007, 10_005]
    res = book.match(targets, shares, max_age_ns=5, limit_price=limits)

    assert res.status.tolist() == [
        MatchStatus.MISSING,
        MatchStatus.MATCHED,
        MatchStatus.MATCHED,
        MatchStatus.STALE,
        MatchStatus.DEPTH,  # beats limit (10_007 > 10_001)
        MatchStatus.DEPTH,  # beats limit (10_005 < 10_010)
        MatchStatus.LIMIT,
        MatchStatus.LIMIT,
        MatchStatus.MATCHED,
        MatchStatus.MATCHED,
    ]
    assert res.price.tolist() == [-1, 10_002, 10_000, -1, -1, -1, -1, -1, 10_007, 10_005]
    assert res.quote_ns.tolist() == [-1, EPOCH_NS, EPOCH_NS, EPOCH_NS] + [EPOCH_NS + 10] * 6
    assert res.age_ns.tolist() == [-1, 0, 5, 6, 0, 1, 2, 3, 4, 5]
    assert res.available_shares.tolist() == [0, 200, 500, 0, 400, 300, 400, 300, 400, 300]
    assert res.matched.tolist() == [False, True, True, False, False, False, False, False, True, True]
    assert res.counts() == {
        "MATCHED": 4,
        "MISSING": 1,
        "STALE": 1,
        "AMBIGUOUS": 0,
        "INVALID": 0,
        "DEPTH": 2,
        "LIMIT": 2,
    }
    assert len(res) == len(targets)

    # Zero max_age_ns accepts only exact timestamp ties.
    zero_age = book.match([EPOCH_NS, EPOCH_NS + 1], [100, 100], max_age_ns=0)
    assert zero_age.status.tolist() == [MatchStatus.MATCHED, MatchStatus.STALE]
    assert zero_age.price.tolist() == [10_002, -1]


@pytest.mark.parametrize(
    ("bad_row", "expected_status"),
    [
        ((0, 10_002, 5, 5), MatchStatus.INVALID),  # nonpositive bid price
        ((10_000, 0, 5, 5), MatchStatus.INVALID),  # nonpositive ask price
        ((10_000, 10_000, 5, 5), MatchStatus.INVALID),  # locked ask == bid
        ((10_003, 10_002, 5, 5), MatchStatus.INVALID),  # crossed ask < bid
        ((10_000, 10_002, 0, 5), MatchStatus.INVALID),  # zero bid size invalid even for buys
        ((10_000, 10_002, 5, 0), MatchStatus.INVALID),  # zero ask size invalid even for sells
        ((10_000, 10_002, -1, 5), MatchStatus.INVALID),  # negative bid size
        ((10_000, 10_002, 5, -1), MatchStatus.INVALID),  # negative ask size
    ],
)
@pytest.mark.parametrize("qty", [100, -100])
def test_never_rewinds_past_invalid_quote_and_checks_both_sides(bad_row, expected_status, qty):
    bp, ap, bs, a_s = bad_row
    book = TopOfBook(
        timestamp_ns=[100, 101],
        bid_price=[10_000, bp],
        ask_price=[10_002, ap],
        bid_size=[10, bs],
        ask_size=[10, a_s],
        shares_per_unit=100,
    )
    res = book.match([101], [qty], max_age_ns=10, limit_price=[10_001])
    assert res.status.tolist() == [expected_status]
    assert res.price.tolist() == [-1]
    assert res.quote_ns.tolist() == [101]
    assert res.age_ns.tolist() == [0]
    assert res.available_shares.tolist() == [0]


def test_duplicate_timestamp_agreement_and_order_independent_ambiguity():
    # Three distinct rows at t=200 (two identical + one conflicting) + identical valid at t=100
    # + identical invalid at t=300 + cross-unit normalized agreement at t=400.
    base_rows = [
        (100, 100, 102, 5, 5, 100),
        (100, 100, 102, 5, 5, 100),
        (200, 100, 102, 5, 5, 100),
        (200, 100, 102, 5, 6, 100),  # differs only in ask_size
        (200, 100, 102, 5, 5, 100),
        (300, 102, 102, 5, 5, 100),  # identical locked duplicates -> INVALID, not AMBIGUOUS
        (300, 102, 102, 5, 5, 100),
        (400, 100, 102, 2, 3, 100),  # 200, 300 shares
        (400, 100, 102, 200, 300, 1),  # agrees after explicit per-row normalization
    ]
    targets = [100, 200, 250, 300, 400]
    shares = [500, 100, 100, 100, -200]
    expected_status = [
        MatchStatus.MATCHED,
        MatchStatus.AMBIGUOUS,
        MatchStatus.STALE,  # stale beats ambiguous at t=200 when age=50 > max_age=10
        MatchStatus.INVALID,
        MatchStatus.MATCHED,
    ]

    rng = np.random.default_rng(17)
    canonical_book: TopOfBook | None = None
    # Check all permutations of the 3 conflicting rows at t=200 plus shuffled full streams.
    for perm in itertools.permutations(base_rows[2:5]):
        rows = base_rows[:2] + list(perm) + base_rows[5:]
        rng.shuffle(rows)
        ts, bp, ap, bs, a_s, sc = (list(col) for col in zip(*rows, strict=True))
        book = TopOfBook(ts, bp, ap, bs, a_s, shares_per_unit=sc)
        res = book.match(targets, shares, max_age_ns=10)
        assert res.status.tolist() == expected_status
        assert res.price.tolist() == [102, -1, -1, -1, 100]
        assert res.available_shares.tolist() == [500, 0, 0, 0, 200]
        if canonical_book is None:
            canonical_book = book
        else:
            for attr in ("timestamp_ns", "bid_price", "ask_price", "bid_shares", "ask_shares", "ambiguous", "valid"):
                np.testing.assert_array_equal(getattr(book, attr), getattr(canonical_book, attr))


@pytest.mark.parametrize("diff_field", ["bid_price", "ask_price", "bid_size", "ask_size"])
def test_ambiguity_detects_each_quote_field(diff_field):
    row = {"bid_price": [100, 100], "ask_price": [102, 102], "bid_size": [5, 5], "ask_size": [6, 6]}
    row[diff_field][1] += 1
    book = TopOfBook([50, 50], **row, shares_per_unit=1)
    res = book.match([50], [1], max_age_ns=0)
    assert res.status.tolist() == [MatchStatus.AMBIGUOUS]
    assert res.price.tolist() == [-1]


def test_pre_observation_and_future_input_invariance():
    # Cover every causal outcome: MISSING (50), MATCHED (105), STALE (150), AMBIGUOUS (205),
    # INVALID (305), DEPTH (405), LIMIT (505).
    base = [
        (100, 1000, 1002, 10, 10),
        (200, 1000, 1002, 10, 10),
        (200, 1000, 1003, 10, 10),  # ambiguous
        (300, 1005, 1002, 10, 10),  # crossed invalid
        (400, 1000, 1002, 10, 2),  # shallow ask
        (500, 1000, 1010, 10, 10),  # over buy limit
    ]
    targets = [50, 105, 150, 205, 305, 405, 505]
    shares = [5, 5, 5, 5, 5, 5, 5]
    limits = [1005] * len(targets)
    max_age = 10

    def _run(rows):
        ts, bp, ap, bs, a_s = (list(c) for c in zip(*rows, strict=True))
        return TopOfBook(ts, bp, ap, bs, a_s, shares_per_unit=1).match(
            targets, shares, max_age_ns=max_age, limit_price=limits
        )

    baseline = _run(base)
    assert baseline.status.tolist() == [
        MatchStatus.MISSING,
        MatchStatus.MATCHED,
        MatchStatus.STALE,
        MatchStatus.AMBIGUOUS,
        MatchStatus.INVALID,
        MatchStatus.DEPTH,
        MatchStatus.LIMIT,
    ]

    # For each query i, adding/modifying quotes strictly AFTER target[i] OR strictly BEFORE
    # matched quote_ns[i] must leave every output field at query i bit-identical.
    for i, target in enumerate(targets):
        qts = int(baseline.quote_ns[i])
        future_perturbed = [
            *base,
            (target + 1, 900, 901, 999, 999),
            (target + 1, 900, 902, 999, 999),
            (target + 10_000, 0, 0, 0, 0),
        ]
        f_res = _run(future_perturbed)
        for field in ("status", "price", "quote_ns", "age_ns", "available_shares"):
            assert getattr(f_res, field)[i] == getattr(baseline, field)[i]

        if qts > 0:
            pre_perturbed = [
                (0, 1000, 1001, 999, 999),
                (qts - 1, 1000, 1001, 999, 999),  # attractive valid quote 1 ns earlier must not override qts
                *[r for r in base if r[0] >= qts],
            ]
            p_res = _run(pre_perturbed)
            for field in ("status", "price", "quote_ns", "age_ns", "available_shares"):
                assert getattr(p_res, field)[i] == getattr(baseline, field)[i]


def test_empty_book_empty_queries_per_query_max_age_and_immutability():
    empty = TopOfBook([], [], [], [], [], shares_per_unit=1)
    assert len(empty) == 0
    assert "timestamps=0" in repr(empty)
    miss = empty.match([0, 10], [1, -1], max_age_ns=5)
    assert miss.status.tolist() == [MatchStatus.MISSING, MatchStatus.MISSING]
    assert miss.quote_ns.tolist() == [-1, -1]
    assert miss.age_ns.tolist() == [-1, -1]

    ts = np.array([10, 20], dtype=np.int64)
    bp = np.array([100, 101], dtype=np.int64)
    ap = np.array([102, 103], dtype=np.int64)
    bs = np.array([5, 6], dtype=np.int64)
    a_s = np.array([7, 8], dtype=np.int64)
    book = TopOfBook(ts, bp, ap, bs, a_s, shares_per_unit=1)

    # Mutating caller arrays does not mutate the indexed book.
    ts[:] = 999
    ap[:] = 1
    a_s[:] = 0
    res = book.match([15, 25], [7, -6], max_age_ns=[5, 4])
    assert res.status.tolist() == [MatchStatus.MATCHED, MatchStatus.STALE]
    assert res.price.tolist() == [102, -1]

    empty_q = book.match([], [], max_age_ns=0, limit_price=[])
    assert len(empty_q) == 0
    assert empty_q.counts() == {m.name: 0 for m in MatchStatus}

    with pytest.raises(AttributeError):
        book.timestamp_ns = ts  # type: ignore[misc]
    with pytest.raises(ValueError, match="read-only"):
        book.ask_price[0] = 0
    with pytest.raises(ValueError, match="read-only"):
        res.price[0] = 0


def test_requires_explicit_shares_per_unit_and_max_age_ns_with_no_defaults():
    with pytest.raises(TypeError, match="shares_per_unit"):
        TopOfBook([10], [100], [101], [5], [5])  # type: ignore[call-arg]
    book = TopOfBook([10], [100], [101], [5], [5], shares_per_unit=1)
    with pytest.raises(TypeError, match="max_age_ns"):
        book.match([10], [1])  # type: ignore[call-arg]


@pytest.mark.parametrize(
    "kwargs",
    [
        {"timestamp_ns": [10.0]},
        {"timestamp_ns": np.array([10.0], dtype=np.float64)},
        {
            "timestamp_ns": np.array([], dtype=np.float64),
            "bid_price": [],
            "ask_price": [],
            "bid_size": [],
            "ask_size": [],
        },
        {"timestamp_ns": np.ma.array([10], mask=[True])},
        {"timestamp_ns": [True]},
        {"timestamp_ns": [10, True], "bid_price": [1, 1], "ask_price": [2, 2], "bid_size": [1, 1], "ask_size": [1, 1]},
        {"timestamp_ns": np.array([True])},
        {"timestamp_ns": np.array([10], dtype=object)},
        {"timestamp_ns": np.array(["2026-12-09"], dtype="datetime64[ns]")},
        {"timestamp_ns": np.array([np.datetime64("NaT")]).astype(np.int64)},
        {"timestamp_ns": [-1]},
        {"timestamp_ns": [INT64_MAX + 1]},
        {"timestamp_ns": np.array([2**63], dtype=np.uint64)},
        {"timestamp_ns": [[10]]},
        {"timestamp_ns": "10"},
        {"bid_price": [100, 101]},
        {"bid_price": [100.0]},
        {"shares_per_unit": 0},
        {"shares_per_unit": -100},
        {"shares_per_unit": 100.0},
        {"shares_per_unit": True},
        {"shares_per_unit": [100, 100]},
        {"shares_per_unit": [0]},
        {"bid_size": [INT64_MAX // 2 + 1], "shares_per_unit": 2},
        {"ask_size": [INT64_MIN // 2 - 1], "shares_per_unit": 2},
        {"bid_size": [INT64_MAX // 100 + 1], "shares_per_unit": [100]},
    ],
)
def test_rejects_malformed_book_inputs(kwargs):
    base = {
        "timestamp_ns": [10],
        "bid_price": [100],
        "ask_price": [102],
        "bid_size": [5],
        "ask_size": [5],
        "shares_per_unit": 1,
    }
    base.update(kwargs)
    with pytest.raises(ValueError):
        TopOfBook(**base)


@pytest.mark.parametrize(
    "kwargs",
    [
        {"target_ns": [10.0]},
        {"target_ns": np.array([10.0], dtype=np.float64)},
        {"target_ns": [-1]},
        {"target_ns": [True]},
        {"target_ns": [10, 11]},
        {"signed_shares": [0]},
        {"signed_shares": [INT64_MIN]},
        {"signed_shares": [1.0]},
        {"signed_shares": [True]},
        {"max_age_ns": -1},
        {"max_age_ns": 1.0},
        {"max_age_ns": False},
        {"max_age_ns": [1, 2]},
        {"max_age_ns": [-1]},
        {"limit_price": [0]},
        {"limit_price": [-100]},
        {"limit_price": [100.0]},
        {"limit_price": [100, 101]},
        {"limit_price": [None]},
        {"target_ns": [], "signed_shares": [], "max_age_ns": -1},
        {"target_ns": [], "signed_shares": [], "limit_price": np.array([], dtype=np.float64)},
    ],
)
def test_rejects_malformed_query_inputs(kwargs):
    book = TopOfBook([10], [100], [102], [5], [5], shares_per_unit=1)
    base = {"target_ns": [10], "signed_shares": [1], "max_age_ns": 5, "limit_price": None}
    base.update(kwargs)
    with pytest.raises(ValueError):
        book.match(**base)


def test_randomized_parity_against_independent_reference():
    rng = np.random.default_rng(20261213)
    for trial in range(25):
        n = int(rng.integers(0, 60))
        m = int(rng.integers(0, 80))
        # Dense timestamp cluster with duplicates, conflicts, and invalid books.
        ts = EPOCH_NS + rng.integers(0, 25, size=n, dtype=np.int64)
        bp = rng.choice([-1, 0, 999, 1000, 1001, 1002], size=n).astype(np.int64)
        ap = rng.choice([-1, 0, 1000, 1001, 1002, 1003], size=n).astype(np.int64)
        bs = rng.choice([-1, 0, 1, 2, 5, 10], size=n).astype(np.int64)
        a_s = rng.choice([-1, 0, 1, 2, 5, 10], size=n).astype(np.int64)
        if trial % 2 == 0:
            scale_arg: int | np.ndarray = int(rng.choice([1, 10, 100]))
            scales = [scale_arg] * n
        else:
            scale_arg = rng.choice([1, 10, 100], size=n).astype(np.int64)
            scales = scale_arg.tolist()

        targets = EPOCH_NS + rng.integers(-3, 32, size=m, dtype=np.int64)
        raw_qty = rng.choice([-500, -100, -10, -1, 1, 10, 100, 500], size=m).astype(np.int64)
        if trial % 3 == 0:
            max_age_arg: int | np.ndarray = int(rng.integers(0, 8))
            max_ages = [max_age_arg] * m
        else:
            max_age_arg = rng.integers(0, 8, size=m, dtype=np.int64)
            max_ages = max_age_arg.tolist()

        use_limit = trial % 2 == 1
        limits_arr = rng.choice([999, 1000, 1001, 1002, 1003], size=m).astype(np.int64) if use_limit else None
        limits_list: list[int | None] = limits_arr.tolist() if limits_arr is not None else [None] * m

        book = TopOfBook(ts, bp, ap, bs, a_s, shares_per_unit=scale_arg)
        got = book.match(targets, raw_qty, max_age_ns=max_age_arg, limit_price=limits_arr)
        ref = _slow_reference(
            list(zip(ts.tolist(), bp.tolist(), ap.tolist(), bs.tolist(), a_s.tolist(), scales, strict=True)),
            list(zip(targets.tolist(), raw_qty.tolist(), max_ages, limits_list, strict=True)),
        )
        got_rows = list(
            zip(
                [MatchStatus(int(x)) for x in got.status.tolist()],
                got.price.tolist(),
                got.quote_ns.tolist(),
                got.age_ns.tolist(),
                got.available_shares.tolist(),
                strict=True,
            )
        )
        assert got_rows == ref


def test_colab_bundle_includes_quotes_module(tmp_path):
    script = tmp_path / "study.py"
    script.write_text("from bayn_research.intraday.quotes import TopOfBook\n", encoding="utf-8")
    buf = io.BytesIO()
    pack_colab_bundle(buf, script, [])
    buf.seek(0)
    with zipfile.ZipFile(buf) as archive:
        assert "bayn_research/intraday/quotes.py" in archive.namelist()


def test_fills_harness_consumption_and_unfiltered_fail_closed():
    torch = pytest.importorskip("torch")
    from bayn_research.intraday.fills import evaluate_fills

    book = TopOfBook(
        timestamp_ns=[EPOCH_NS, EPOCH_NS + 60_000_000_000, EPOCH_NS + 120_000_000_000],
        bid_price=[9_998, 10_050, 10_050],
        ask_price=[10_000, 10_052, 10_040],  # crossed at t+120s
        bid_size=[5, 5, 5],
        ask_size=[5, 5, 5],
        shares_per_unit=100,
    )
    signed = np.array([200, -200, 100], dtype=np.int64)
    res = book.match(
        [EPOCH_NS + 500_000, EPOCH_NS + 60_000_500_000, EPOCH_NS + 120_000_500_000],
        signed,
        max_age_ns=1_000_000_000,
    )
    assert res.status.tolist() == [MatchStatus.MATCHED, MatchStatus.MATCHED, MatchStatus.INVALID]

    # Passing unfiltered prices fails closed inside evaluate_fills (price == -1 <= 0).
    with pytest.raises(ValueError, match="positive fill prices"):
        evaluate_fills(
            "a" * 64,
            dates=("2026-12-09",),
            symbols=("AAPL",),
            session_minutes=[390],
            day=[0, 0, 0],
            symbol=[0, 0, 0],
            minute=[1, 2, 3],
            price=res.price.astype(np.float64) / 100.0,
            shares=signed.astype(np.float64) / 100_000.0,
        )

    ok = res.matched
    ev = evaluate_fills(
        "a" * 64,
        dates=("2026-12-09",),
        symbols=("AAPL",),
        session_minutes=[390],
        day=np.zeros(int(ok.sum()), dtype=np.int64),
        symbol=np.zeros(int(ok.sum()), dtype=np.int64),
        minute=np.array([1, 2], dtype=np.int64),
        price=res.price[ok].astype(np.float64) / 100.0,
        shares=signed[ok].astype(np.float64) / 100_000.0,
    )
    assert ev.total_round_trips == 1
    assert isinstance(ev.net_returns[1], torch.Tensor)
    # Buy 200 @ $100.00 ($20k), sell 200 @ $100.50 ($20.1k) on $100k NAV -> gross +0.001, turnover 0.401.
    assert ev.daily_turnover.tolist() == pytest.approx([0.401])
    assert ev.net_returns[2].tolist() == pytest.approx([0.001 - 0.401 * 2 / 20_000])
