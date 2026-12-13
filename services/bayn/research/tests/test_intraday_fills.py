from __future__ import annotations

import hashlib
import json
import sys
from datetime import date, timedelta

import numpy as np
import pytest

from bayn_research.intraday.cli import main

torch = pytest.importorskip("torch")

from bayn_research.intraday.fills import evaluate_fills  # noqa: E402
from bayn_research.intraday.gates import COST_BPS, MAX_ACTIVE, MAX_CHANNELS, Evaluation, _metrics  # noqa: E402

DEVICES = ["cpu", "cuda"] if torch.cuda.is_available() else ["cpu"]


def _orders(**changes):
    return {
        "dates": ("2026-11-25", "2026-11-27"),
        "symbols": ("A", "B"),
        "session_minutes": [390, 210],
        "day": [0, 0, 0, 0, 0, 0],
        "symbol": [0, 0, 0, 0, 0, 0],
        "minute": [55, 10, 20, 30, 20, 40],
        "price": [95.0, 100.0, 102.0, 105.0, 102.0, 98.0],
        "shares": [0.002, 0.005, -0.005, -0.008, 0.005, 0.001],
        **changes,
    }


def _eval(**overrides):
    return evaluate_fills("a" * 64, **_orders(**overrides))


@pytest.mark.parametrize("device", ["cpu", "cuda"] if torch.cuda.is_available() else ["cpu"])
def test_nets_simultaneous_fills_and_charges_both_sides_on_actual_notional(device):
    ev = _eval(device=device)
    assert ev.total_round_trips == 2
    assert ev.max_active_symbols == 1
    assert ev.nonzero_close_targets == 0
    turnover = 0.5 + 0.84 + 0.098 + 0.19
    assert ev.daily_turnover.tolist() == pytest.approx([turnover, 0.0])
    for bp in (1, 2, 3, 5):
        assert ev.net_returns[bp].tolist() == pytest.approx([0.052 - turnover * bp / 20_000, 0.0])


def test_session_and_symbol_boundaries_and_half_day_close():
    ev = _eval(
        day=[0, 0, 1, 1, 1, 1],
        symbol=[0, 0, 1, 0, 0, 1],
        minute=[30, 385, 10, 10, 205, 205],
        shares=[-0.001, 0.001, -0.002, 0.002, -0.002, 0.002],
    )
    assert ev.max_active_symbols == 2
    assert ev.total_round_trips == 3
    assert ev.daily_turnover.tolist() == pytest.approx([0.195, 0.814])
    assert ev.net_returns[2].tolist() == pytest.approx([-0.005 - 0.195e-4, 0.002 - 0.814e-4])


def test_flat_sessions_and_simultaneous_offsets_have_no_trades():
    for kw in (
        dict(day=[], symbol=[], minute=[], price=[], shares=[]),
        dict(day=[1, 1], symbol=[0, 0], minute=[1, 1], price=[101, 101], shares=[-0.01, 0.01]),
    ):
        ev = _eval(**kw)
        assert ev.total_round_trips == ev.max_active_symbols == 0
        assert ev.daily_turnover.tolist() == ev.net_returns[5].tolist() == [0.0, 0.0]


@pytest.mark.parametrize(
    ("changes", "error"),
    [
        ({"day": [0, 0, 0, 0, 0, 1]}, "flat"),
        ({"shares": [0.002, 0.005, -0.005, -0.008, 0.005, 0.001001]}, "flat"),
        ({"minute": [386, 10, 20, 30, 20, 40]}, "cutoff"),
        ({"day": [1] * 6, "minute": [206, 10, 20, 30, 20, 40]}, "cutoff"),
        ({"minute": [3.5] * 6}, "integer"),
        ({"day": [-1] * 6}, "index"),
        ({"symbol": [2] * 6}, "index"),
        ({"session_minutes": [390, 200]}, "session"),
        ({"dates": ["2026-11-25"] * 2}, "date"),
        ({"symbols": ["A", "A"]}, "symbol"),
        ({"price": [95, 100, 103, 105, 102, 98]}, "price"),
        ({"price": [np.nan] * 6}, "price"),
        ({"shares": [np.inf] * 6}, "shares"),
        ({"shares": [1]}, "length"),
    ],
)
def test_rejects_unusable_fill_evidence(changes, error):
    with pytest.raises(ValueError, match=error):
        _eval(**changes)


def test_counts_the_union_of_simultaneous_positions():
    book = _orders(
        symbols=tuple(f"SYM{i}" for i in range(11)),
        day=[0] * 22,
        symbol=list(range(11)) * 2,
        minute=[1] * 11 + [5] * 11,
        shares=[0.0001] * 11 + [-0.0001] * 11,
        price=[100] * 22,
    )
    with pytest.raises(ValueError, match="11 active"):
        _eval(**book)
    book["minute"][-12] = 5
    book["minute"][-1] = 9
    assert _eval(**book).max_active_symbols == 10


def test_pinned_fill_cli(tmp_path, monkeypatch, capsys):
    path = tmp_path / "fills.npz"
    np.savez_compressed(path, **_orders())
    digest = hashlib.sha256(path.read_bytes()).hexdigest()
    monkeypatch.setattr(sys, "argv", ["cli", "eval-fills", str(path), "--sha256", digest])
    main()
    result = json.loads(capsys.readouterr().out)
    assert result["sha256"] == digest
    assert result["total_round_trips"] == 2
    assert result["returns"]["3"] == pytest.approx(_eval().net_returns[3].tolist())
    monkeypatch.setattr(sys, "argv", ["cli", "eval-fills", str(path), "--sha256", "0" * 64])
    with pytest.raises(SystemExit):
        main()
    assert "SHA-256" in capsys.readouterr().err


def test_cash_and_trips_match_independent_integer_ledger():
    rng = np.random.default_rng(711)
    days = np.arange(10)
    rows = []
    expected_turnover = np.zeros(10)
    expected_gross = np.zeros(10)
    expected_trips = 0
    for d in days:
        for symbol in range(4):
            position = 0
            for minute in [1, 20, 57, 180, 205]:
                price = int(rng.integers(55, 150))
                target = 0 if minute == 205 else int(rng.integers(-7, 8))
                delta = target - position
                expected_turnover[d] += abs(delta) * price
                expected_gross[d] -= delta * price
                expected_trips += int(target != 0 and np.sign(target) != np.sign(position))
                position = target
                for part in (11, delta - 11):
                    if part:
                        rows.append([d, symbol, minute, price, part])
    rng.shuffle(rows)
    day, symbol, minute, price, shares = np.array(rows).T
    ev = _eval(
        dates=tuple(f"2026-12-{d + 1:02d}" for d in days),
        session_minutes=[210] * len(days),
        symbols=list("ABCD"),
        day=day,
        symbol=symbol,
        minute=minute,
        price=price,
        shares=shares / 100_000,
    )
    assert ev.total_round_trips == expected_trips
    np.testing.assert_allclose(ev.daily_turnover.numpy(), expected_turnover / 100_000, atol=1e-14, rtol=0)
    for bp, returns in ev.net_returns.items():
        expected = (expected_gross - expected_turnover * bp / 20_000) / 100_000
        np.testing.assert_allclose(returns.numpy(), expected, atol=1e-14, rtol=0)


def test_malformed_archive_is_a_cli_error(tmp_path, monkeypatch, capsys):
    path = tmp_path / "fills.npy"
    np.save(path, [1])
    digest = hashlib.sha256(path.read_bytes()).hexdigest()
    monkeypatch.setattr(sys, "argv", ["cli", "eval-fills", str(path), "--sha256", digest])
    with pytest.raises(SystemExit):
        main()
    assert "NPZ" in capsys.readouterr().err


def test_crossed_fractional_legs_do_not_leave_a_phantom_position():
    ev = _eval(day=[0] * 3, symbol=[0] * 3, minute=[1] * 3, price=[10] * 3, shares=[0.1, 0.2, -0.3])
    assert ev.daily_turnover.tolist() == [0.0, 0.0]
    assert ev.total_round_trips == 0
    with pytest.raises(ValueError, match="flat"):
        _eval(day=[0], symbol=[0], minute=[1], price=[10], shares=[1e-20])


@pytest.mark.parametrize("as_vector", [np.array, torch.tensor])
@pytest.mark.parametrize("minute", [[1, 2, 3], [1, 1, 1]])
def test_refuses_rounded_shares_before_netting(as_vector, minute):
    values = as_vector(np.array([0.0001, 0.0002, -0.0003], dtype=np.float32))
    with pytest.raises(ValueError, match="float64"):
        _eval(day=[0] * 3, symbol=[0] * 3, minute=minute, price=[100] * 3, shares=values)
    exact = as_vector(np.array([0.0001, 0.0002, -0.0003], dtype=np.float64))
    ev = _eval(day=[0] * 3, symbol=[0] * 3, minute=minute, price=[100] * 3, shares=exact)
    assert ev.total_round_trips == int(minute[0] != minute[-1])


def _dense_reference(
    *,
    dates,
    symbols,
    session_minutes,
    day,
    symbol,
    minute,
    price,
    shares,
    device="cpu",
) -> Evaluation:
    """Independent dense (books x 390) reference matching the original specification."""
    days, names = len(dates), len(symbols)
    d = torch.as_tensor(np.asarray(day), dtype=torch.long, device=device)
    s = torch.as_tensor(np.asarray(symbol), dtype=torch.long, device=device)
    m = torch.as_tensor(np.asarray(minute), dtype=torch.long, device=device)
    px = torch.as_tensor(np.asarray(price), dtype=torch.float64, device=device)
    qty = torch.as_tensor(np.asarray(shares), dtype=torch.float64, device=device)
    key = (d * names + s) * 390 + m
    ordered, order = key.sort(stable=True)
    px = px[order]
    first = torch.ones_like(ordered, dtype=torch.bool)
    first[1:] = ordered[1:] != ordered[:-1]
    events = ordered[first]
    group = first.cumsum(0) - 1
    legs = qty[order]
    flow = qty.new_zeros(len(events)).scatter_add_(0, group, legs)
    absolute = qty.new_zeros(len(events)).scatter_add_(0, group, legs.abs())
    tol = 8 * torch.finfo(torch.float64).eps
    flow.masked_fill_(flow.abs() <= absolute * tol, 0)
    cash = flow * px[first]
    event_days = events // (390 * names)
    gross = qty.new_zeros(days).scatter_add_(0, event_days, -cash)
    turnover = qty.new_zeros(days).scatter_add_(0, event_days, cash.abs())
    books, row = torch.unique_consecutive(events // 390, return_inverse=True)
    changes = qty.new_zeros(len(books), 390)
    changes[row, events % 390] = flow
    holdings = changes.cumsum(1)
    rounding = changes.abs().cumsum(1) * tol
    direction = holdings.sign().masked_fill_(holdings.abs() <= rounding, 0)
    if (direction[:, -1] != 0).any():
        raise ValueError("every symbol must be flat before the session cutoff")
    previous = torch.nn.functional.pad(direction[:, :-1], (1, 0))
    held = direction != 0
    trips = int((held & (previous != direction)).sum())
    active = int(
        torch.zeros((days, 390), dtype=torch.long, device=device).index_add_(0, books // names, held.long()).amax()
    )
    if active > MAX_ACTIVE or 3 * active > MAX_CHANNELS:
        raise ValueError(f"Alpaca Basic budget exceeded: {active} active symbols, {3 * active} WS channels")
    net = gross - turnover * qty.new_tensor(COST_BPS)[:, None] / 20_000
    return Evaluation(
        "a" * 64, tuple(dates), dict(zip(COST_BPS, net, strict=True)), _metrics(net), turnover, trips, active, 0
    )


def _assert_same_eval(got: Evaluation, ref: Evaluation) -> None:
    assert got.dates == ref.dates
    assert got.total_round_trips == ref.total_round_trips
    assert got.max_active_symbols == ref.max_active_symbols
    assert got.nonzero_close_targets == ref.nonzero_close_targets
    torch.testing.assert_close(got.daily_turnover.cpu(), ref.daily_turnover.cpu(), atol=0.0, rtol=0.0)
    for bp in COST_BPS:
        torch.testing.assert_close(got.net_returns[bp].cpu(), ref.net_returns[bp].cpu(), atol=0.0, rtol=0.0)
        assert got.metrics[bp] == ref.metrics[bp]


def _make_dates(n: int) -> tuple[str, ...]:
    start = date(2024, 1, 1)
    return tuple((start + timedelta(days=i)).isoformat() for i in range(n))


@pytest.mark.parametrize("device", DEVICES)
@pytest.mark.parametrize("ordered", [True, False])
def test_differential_against_dense_reference_across_all_paths(device, ordered):
    rng = np.random.default_rng(20261213 + int(ordered))
    # Exercises: all-pairs fast path, uniform >2, compact ragged, and skewed multi-bucket (all 9 buckets incl. 386).
    # 1. All-pairs fast path (with and without simultaneous offsetting/combining legs).
    dates = _make_dates(6)
    symbols = tuple(f"SYM{i}" for i in range(16))
    sess = [390, 210, 390, 210, 390, 390]
    rows = []
    for d in range(6):
        cutoff = sess[d] - 5
        for s in range(6):
            q = (1 if (d + s) % 2 == 0 else -1) * (0.001 + 0.0003 * s)
            rows.append((d, s, 0 if s == 0 else 5 + s, 100.0 + s, q))
            rows.append((d, s, cutoff, 100.5 + s, -q))
    if not ordered:
        rng.shuffle(rows)
    arr = np.asarray(rows, dtype=np.float64)
    kw = dict(
        dates=dates,
        symbols=symbols,
        session_minutes=sess,
        day=arr[:, 0].astype(np.int64),
        symbol=arr[:, 1].astype(np.int64),
        minute=arr[:, 2].astype(np.int64),
        price=arr[:, 3],
        shares=arr[:, 4],
    )
    _assert_same_eval(evaluate_fills("a" * 64, device=device, **kw), _dense_reference(device=device, **kw))

    # 2. Skewed multi-bucket workload hitting every power-of-2 bucket boundary including exact length 386.
    bucket_lengths = [2, 3, 4, 5, 8, 9, 16, 17, 32, 33, 64, 65, 128, 129, 256, 257, 386]
    # Add 600 sparse 2-fill books so max_len * num_books >> 2 * n_events forces the bucketed branch.
    skew_days = 100
    skew_dates = _make_dates(skew_days)
    skew_syms = tuple(f"K{i:03d}" for i in range(24))
    skew_sess = [390] * skew_days
    s_rows = []
    # 600 sparse 2-fill books across days 20..99 (max 8 active at any minute).
    for d in range(20, 95):
        for s in range(8):
            q = 0.0005 * (1 if (d + s) % 2 == 0 else -1)
            s_rows.append((d, s, 10 + s, 80.0 + s, q))
            s_rows.append((d, s, 50 + s, 80.2 + s, -q))
    # One book per bucket length on separate days 0..16 so active <= 1 on those days.
    for d, length in enumerate(bucket_lengths):
        pos = 0
        for idx in range(length):
            if idx == length - 1:
                target = 0
            else:
                target = int(rng.integers(-4, 5))
                if target == pos:
                    target = pos + (1 if pos <= 0 else -1)
                if idx == length - 2 and target == 0:
                    target = 1 if pos != 1 else -1
            delta = target - pos
            assert delta != 0
            pos = target
            px = 90.0 + 0.05 * (idx % 19)
            if idx == 0 and length in (4, 17, 65):
                # Split into two simultaneous legs plus a zero-net pair at an adjacent minute.
                s_rows.append((d, 0, idx, px, delta * 0.4e-4))
                s_rows.append((d, 0, idx, px, delta * 0.6e-4))
            else:
                s_rows.append((d, 0, idx, px, delta * 1e-4))
        # Mid-session zero-net simultaneous offset on length==32 book.
        if length == 32:
            s_rows.append((d, 0, 200, 95.0, 0.001))
            s_rows.append((d, 0, 200, 95.0, -0.001))
    if not ordered:
        rng.shuffle(s_rows)
    else:
        s_rows.sort(key=lambda r: (r[0], r[1], r[2]))
    s_arr = np.asarray(s_rows, dtype=np.float64)
    s_kw = dict(
        dates=skew_dates,
        symbols=skew_syms,
        session_minutes=skew_sess,
        day=s_arr[:, 0].astype(np.int64),
        symbol=s_arr[:, 1].astype(np.int64),
        minute=s_arr[:, 2].astype(np.int64),
        price=s_arr[:, 3],
        shares=s_arr[:, 4],
    )
    _assert_same_eval(evaluate_fills("a" * 64, device=device, **s_kw), _dense_reference(device=device, **s_kw))


@pytest.mark.parametrize("device", DEVICES)
def test_randomized_differential_flips_reopens_cutoffs_and_simultaneous_legs(device):
    rng = np.random.default_rng(909)
    for trial in range(25):
        days = int(rng.integers(2, 9))
        names = int(rng.integers(3, 14))
        dates = _make_dates(days)
        symbols = tuple(f"T{i}" for i in range(names))
        sess = [int(rng.choice([210, 390])) for _ in range(days)]
        rows = []
        for d in range(days):
            cutoff = sess[d] - 5
            active_syms = rng.choice(names, size=min(names, int(rng.integers(1, 9))), replace=False)
            for sym in active_syms:
                n_pts = int(rng.integers(2, 9))
                mins = sorted(int(x) for x in rng.choice(cutoff + 1, size=n_pts, replace=False))
                pos = 0
                for j, minute in enumerate(mins):
                    target = 0 if j == n_pts - 1 else int(rng.integers(-5, 6))
                    delta = target - pos
                    if delta == 0 and j < n_pts - 1:
                        # Inject simultaneous zero-netting legs occasionally.
                        if rng.random() < 0.5:
                            px = float(rng.integers(40, 180))
                            rows.append((d, int(sym), minute, px, 0.0003))
                            rows.append((d, int(sym), minute, px, -0.0003))
                        continue
                    if delta == 0:
                        continue
                    pos = target
                    px = float(rng.integers(40, 180)) + 0.25 * int(rng.integers(0, 4))
                    if rng.random() < 0.35:
                        p1 = int(rng.integers(1, 5))
                        if p1 == delta:
                            p1 += 1
                        rows.append((d, int(sym), minute, px, p1 * 1e-4))
                        rows.append((d, int(sym), minute, px, (delta - p1) * 1e-4))
                    else:
                        rows.append((d, int(sym), minute, px, delta * 1e-4))
        if not rows:
            continue
        if trial % 2 == 0:
            rows.sort(key=lambda r: (r[0], r[1], r[2]))
        else:
            rng.shuffle(rows)
        arr = np.asarray(rows, dtype=np.float64)
        kw = dict(
            dates=dates,
            symbols=symbols,
            session_minutes=sess,
            day=arr[:, 0].astype(np.int64),
            symbol=arr[:, 1].astype(np.int64),
            minute=arr[:, 2].astype(np.int64),
            price=arr[:, 3],
            shares=arr[:, 4],
        )
        _assert_same_eval(evaluate_fills("a" * 64, device=device, **kw), _dense_reference(device=device, **kw))


@pytest.mark.parametrize("device", DEVICES)
@pytest.mark.parametrize("mode", ["pairs", "ragged", "bucketed"])
def test_per_book_precision_isolated_from_huge_neighbor_books(device, mode):
    """Huge 1e12-share neighbor books must not corrupt 8*eps flatness/rounding on 1e-20-share books."""
    dates = _make_dates(4)
    symbols = tuple(f"P{i}" for i in range(12))
    sess = [390] * 4
    rows = [
        # Huge book on day 0, sym 0 (tiny price keeps cash/returns finite and small).
        (0, 0, 1, 1e-16, 1e12),
        (0, 0, 2, 1e-16, -1e12),
    ]
    if mode == "pairs":
        # Tiny flat 2-fill book right after huge book.
        rows.extend([(0, 1, 5, 100.0, 1e-20), (0, 1, 10, 100.0, -1e-20)])
    elif mode == "ragged":
        # Tiny flat 3-fill book (0.1 + 0.2 - 0.3 scaled to 1e-20) alongside 2-fill huge book.
        rows.extend([(0, 1, 5, 100.0, 1e-20), (0, 1, 6, 100.0, 2e-20), (0, 1, 10, 100.0, -3e-20)])
    else:
        # Skewed bucketed path: 30 two-fill huge/small books + one 40-event book + tiny 3-fill book.
        for d in range(1, 4):
            for s in range(10):
                rows.extend([(d, s, 1, 1e-16, 1e12), (d, s, 2, 1e-16, -1e12)])
        # One 40-event dense book on day 0, sym 2 (max_len=40, num_books=33 -> 40*33 > 2*events -> bucketed!).
        pos_dense = 0.0
        for m in range(40):
            if m == 39:
                q = -pos_dense
            elif m == 0:
                q = 1e-4
            else:
                q = -2e-4 if m % 2 == 1 else 2e-4
            pos_dense += q
            rows.append((0, 2, 20 + m, 50.0, q))
        rows.extend([(0, 1, 5, 100.0, 1e-20), (0, 1, 6, 100.0, 2e-20), (0, 1, 10, 100.0, -3e-20)])

    arr = np.asarray(rows, dtype=np.float64)
    kw = dict(
        dates=dates,
        symbols=symbols,
        session_minutes=sess,
        day=arr[:, 0].astype(np.int64),
        symbol=arr[:, 1].astype(np.int64),
        minute=arr[:, 2].astype(np.int64),
        price=arr[:, 3],
        shares=arr[:, 4],
    )
    ev = evaluate_fills("a" * 64, device=device, **kw)
    ref = _dense_reference(device=device, **kw)
    _assert_same_eval(ev, ref)

    # Now perturb ONLY the tiny 1e-20 book's closing fill by 1e-12 relative (well above 8*eps, well below 1e12*eps).
    bad = arr.copy()
    bad[-1, 4] *= 1.0 + 1e-12
    with pytest.raises(ValueError, match="flat"):
        evaluate_fills(
            "a" * 64,
            device=device,
            dates=dates,
            symbols=symbols,
            session_minutes=sess,
            day=bad[:, 0].astype(np.int64),
            symbol=bad[:, 1].astype(np.int64),
            minute=bad[:, 2].astype(np.int64),
            price=bad[:, 3],
            shares=bad[:, 4],
        )


@pytest.mark.parametrize("device", DEVICES)
def test_exact_eight_eps_rounding_boundary_mid_session_and_close(device):
    eps = np.finfo(np.float64).eps
    # Book of 2 fills: residual = 4 * eps * 2.0 <= 8 * eps * 2.0 (flat) vs 10 * eps * 2.0 > 8 * eps * 2.0 (not flat).
    base = 1e-4
    tol_unit = base * 2.0 * eps
    ev_flat = evaluate_fills(
        "a" * 64,
        device=device,
        dates=("2026-11-25",),
        symbols=("A",),
        session_minutes=[390],
        day=[0, 0],
        symbol=[0, 0],
        minute=[10, 20],
        price=[100.0, 100.0],
        shares=[base, -(base - 4.0 * tol_unit)],
    )
    assert ev_flat.total_round_trips == 1
    with pytest.raises(ValueError, match="flat"):
        evaluate_fills(
            "a" * 64,
            device=device,
            dates=("2026-11-25",),
            symbols=("A",),
            session_minutes=[390],
            day=[0, 0],
            symbol=[0, 0],
            minute=[10, 20],
            price=[100.0, 100.0],
            shares=[base, -(base - 10.0 * tol_unit)],
        )

    # Mid-session 8*eps flat vs non-flat affects whether a later same-side fill is a reopen (2) or resize (1).
    # At minute 20: cum_abs = 2*base, threshold = 8*eps*2*base = 8*tol_unit.
    # Residual 4*tol_unit -> flat -> reopen at minute 30 gives 2 trips.
    # Residual 10*tol_unit -> still long -> add at minute 30 is a resize -> 1 trip.
    for residual_mult, expected_trips in ((4.0, 2), (10.0, 1)):
        r = residual_mult * tol_unit
        kw = dict(
            dates=("2026-11-25",),
            symbols=("A",),
            session_minutes=[390],
            day=[0, 0, 0, 0],
            symbol=[0, 0, 0, 0],
            minute=[10, 20, 30, 40],
            price=[100.0, 100.0, 100.0, 100.0],
            shares=[base, -(base - r), base, -(base + r)],
        )
        ev = evaluate_fills("a" * 64, device=device, **kw)
        ref = _dense_reference(device=device, **kw)
        assert ev.total_round_trips == expected_trips
        _assert_same_eval(ev, ref)


def test_preserves_stable_intra_event_order_for_nonassociative_legs():
    # (1e-3 + 1e-17) - 1e-3 differs in float64 from (1e-3 - 1e-3) + 1e-17; both exceed 8*eps*(2e-3) ~= 3.55e-18.
    a = 1e-3
    tiny = 1e-17
    sum_order_1 = (a + tiny) + (-a)
    sum_order_2 = (a + (-a)) + tiny
    assert sum_order_1 != sum_order_2
    assert abs(sum_order_1) > 8 * np.finfo(np.float64).eps * (2 * a + tiny)

    # Interleave another symbol at a later minute so the array is UNSORTED globally,
    # forcing key.sort(stable=True) while keeping intra-event leg order fixed.
    for legs, expected_flow in (([a, tiny, -a], sum_order_1), ([a, -a, tiny], sum_order_2)):
        kw = dict(
            dates=("2026-11-25",),
            symbols=("A", "B"),
            session_minutes=[390],
            day=[0, 0, 0, 0, 0, 0],
            symbol=[1, 0, 0, 1, 0, 0],
            minute=[50, 10, 10, 60, 10, 20],
            price=[100.0, 100.0, 100.0, 100.0, 100.0, 100.0],
            shares=[1e-4, legs[0], legs[1], -1e-4, legs[2], -expected_flow],
        )
        ev = evaluate_fills("a" * 64, **kw)
        ref = _dense_reference(**kw)
        _assert_same_eval(ev, ref)
        # Also verify ordered input (no sort needed) produces identical result.
        order = np.argsort(
            (np.asarray(kw["day"]) * 2 + np.asarray(kw["symbol"])) * 390 + np.asarray(kw["minute"]),
            kind="stable",
        )
        kw_ord = {**kw, **{k: np.asarray(kw[k])[order] for k in ("day", "symbol", "minute", "price", "shares")}}
        _assert_same_eval(evaluate_fills("a" * 64, **kw_ord), ref)


@pytest.mark.parametrize("device", DEVICES)
@pytest.mark.parametrize("sparse_days", [2, 1000])
@pytest.mark.parametrize("with_reversals", [False, True])
def test_simultaneous_channel_capacity_dense_and_sparse_active_paths(device, sparse_days, with_reversals):
    """Test exact handoff (10 active) vs 1-minute overlap (11 active) on both dense and sparse active trackers."""
    dates = _make_dates(sparse_days)
    symbols = tuple(f"C{i:02d}" for i in range(20))
    sess = [390] * sparse_days
    target_day = sparse_days - 1
    rows = []
    # First 10 symbols held on [10, 20); next 10 symbols held on [20, 30) -> exact handoff at minute 20 => 10 active.
    for i in range(10):
        rows.append((target_day, i, 10, 100.0, 1e-4))
        if with_reversals:
            rows.append((target_day, i, 15, 101.0, -2e-4))
            rows.append((target_day, i, 20, 100.0, 1e-4))
        else:
            rows.append((target_day, i, 20, 100.0, -1e-4))
    for i in range(10, 20):
        rows.append((target_day, i, 20, 100.0, 1e-4))
        rows.append((target_day, i, 30, 100.0, -1e-4))
    arr = np.asarray(rows, dtype=np.float64)
    kw = dict(
        dates=dates,
        symbols=symbols,
        session_minutes=sess,
        day=arr[:, 0].astype(np.int64),
        symbol=arr[:, 1].astype(np.int64),
        minute=arr[:, 2].astype(np.int64),
        price=arr[:, 3],
        shares=arr[:, 4],
    )
    ev = evaluate_fills("a" * 64, device=device, **kw)
    assert ev.max_active_symbols == 10
    assert ev.total_round_trips == (30 if with_reversals else 20)

    # Shift symbol 10 open from minute 20 to minute 19 -> 11 simultaneously active at minute 19!
    bad_min = kw["minute"].copy()
    idx_sym10_open = int(np.flatnonzero((kw["symbol"] == 10) & (kw["minute"] == 20))[0])
    bad_min[idx_sym10_open] = 19
    with pytest.raises(ValueError, match="11 active symbols, 33 WS channels"):
        evaluate_fills("a" * 64, device=device, **{**kw, "minute": bad_min})


@pytest.mark.parametrize("device", DEVICES)
def test_inputs_not_mutated_and_strided_tensors_supported(device):
    # Strided non-contiguous tensors (step=2) across all-pairs, uniform >2, and sorted/shuffled paths.
    for mins, qty_vals in (
        ([5, 15, 5, 15], [0.001, -0.001, -0.002, 0.002]),
        ([5, 10, 15, 5, 10, 15], [0.001, -0.002, 0.001, -0.001, 0.002, -0.001]),
    ):
        n = len(mins)
        sym_vals = [0] * (n // 2) + [1] * (n // 2)
        d_raw = torch.zeros(n * 2, dtype=torch.long, device=device)
        s_raw = torch.zeros(n * 2, dtype=torch.long, device=device)
        m_raw = torch.zeros(n * 2, dtype=torch.long, device=device)
        p_raw = torch.full((n * 2,), 100.0, dtype=torch.float64, device=device)
        q_raw = torch.zeros(n * 2, dtype=torch.float64, device=device)
        s_raw[::2] = torch.tensor(sym_vals, dtype=torch.long, device=device)
        m_raw[::2] = torch.tensor(mins, dtype=torch.long, device=device)
        q_raw[::2] = torch.tensor(qty_vals, dtype=torch.float64, device=device)

        d_snap, s_snap, m_snap, p_snap, q_snap = (t.clone() for t in (d_raw, s_raw, m_raw, p_raw, q_raw))
        ev = evaluate_fills(
            "a" * 64,
            device=device,
            dates=("2026-11-25",),
            symbols=("A", "B"),
            session_minutes=[390],
            day=d_raw[::2],
            symbol=s_raw[::2],
            minute=m_raw[::2],
            price=p_raw[::2],
            shares=q_raw[::2],
        )
        assert ev.total_round_trips == (2 if n == 4 else 4)
        for before, after in ((d_snap, d_raw), (s_snap, s_raw), (m_snap, m_raw), (p_snap, p_raw), (q_snap, q_raw)):
            torch.testing.assert_close(before, after, atol=0.0, rtol=0.0)


@pytest.mark.parametrize(
    ("overrides", "error"),
    [
        ({"shares": np.array([], dtype=np.float32), "day": [], "symbol": [], "minute": [], "price": []}, "float64"),
        ({"day": [True, False], "symbol": [0, 0], "minute": [1, 2], "price": [10, 10], "shares": [1, -1]}, "numeric"),
        ({"price": [0.0, 10.0], "day": [0, 0], "symbol": [0, 0], "minute": [1, 2], "shares": [1, -1]}, "price"),
        ({"price": [-5.0, 10.0], "day": [0, 0], "symbol": [0, 0], "minute": [1, 2], "shares": [1, -1]}, "price"),
        ({"shares": [0.0, 1.0], "day": [0, 0], "symbol": [0, 0], "minute": [1, 2], "price": [10, 10]}, "shares"),
        ({"minute": [-1, 5], "day": [0, 0], "symbol": [0, 0], "price": [10, 10], "shares": [1, -1]}, "cutoff"),
        # Ordered simultaneous fills with mismatching prices (hits non-decreasing duplicate branch).
        (
            {"day": [0, 0], "symbol": [0, 0], "minute": [10, 10], "price": [100.0, 100.5], "shares": [1.0, -1.0]},
            "price",
        ),
        # Single-fill book on a shortened session at exact cutoff minute 205 must still fail flat check.
        ({"day": [1], "symbol": [0], "minute": [205], "price": [100.0], "shares": [1e-4]}, "flat"),
        # Mid-session simultaneous zero-net cancellation leaves 1 nonzero event -> fails flat check.
        (
            {
                "day": [0, 0, 0],
                "symbol": [0, 0, 0],
                "minute": [10, 20, 20],
                "price": [100.0] * 3,
                "shares": [1e-4, 2e-4, -2e-4],
            },
            "flat",
        ),
    ],
)
def test_additional_validation_edges(overrides, error):
    with pytest.raises(ValueError, match=error):
        _eval(**overrides)


def test_mid_session_zero_net_cancellation_with_two_remaining_fills():
    kw = dict(
        dates=("2026-11-25",),
        symbols=("A",),
        session_minutes=[390],
        day=[0, 0, 0, 0],
        symbol=[0, 0, 0, 0],
        minute=[10, 20, 20, 30],
        price=[100.0, 102.0, 102.0, 105.0],
        shares=[0.002, 0.005, -0.005, -0.002],
    )
    ev = evaluate_fills("a" * 64, **kw)
    _assert_same_eval(ev, _dense_reference(**kw))
    assert ev.total_round_trips == 1
    assert ev.max_active_symbols == 1
