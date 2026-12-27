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


@pytest.mark.parametrize("device", DEVICES)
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


def _make_dates(n: int) -> tuple[str, ...]:
    return tuple((date(2024, 1, 1) + timedelta(days=i)).isoformat() for i in range(n))


def _from_rows(dates, symbols, session_minutes, rows) -> dict:
    arr = np.asarray(rows, dtype=np.float64)
    return dict(
        dates=dates,
        symbols=symbols,
        session_minutes=session_minutes,
        day=arr[:, 0].astype(np.int64),
        symbol=arr[:, 1].astype(np.int64),
        minute=arr[:, 2].astype(np.int64),
        price=arr[:, 3],
        shares=arr[:, 4],
    )


def _dense_reference(
    *, dates, symbols, session_minutes, day, symbol, minute, price, shares, device="cpu"
) -> Evaluation:
    """Independent dense (books x 390) reference matching the original specification."""
    days, names = len(dates), len(symbols)
    d, s, m = (torch.as_tensor(np.asarray(x), dtype=torch.long, device=device) for x in (day, symbol, minute))
    px = torch.as_tensor(np.asarray(price), dtype=torch.float64, device=device)
    qty = torch.as_tensor(np.asarray(shares), dtype=torch.float64, device=device)
    ordered, order = ((d * names + s) * 390 + m).sort(stable=True)
    first = torch.ones_like(ordered, dtype=torch.bool)
    first[1:] = ordered[1:] != ordered[:-1]
    events, group, legs = ordered[first], first.cumsum(0) - 1, qty[order]
    tol = 8 * torch.finfo(torch.float64).eps
    flow = qty.new_zeros(len(events)).scatter_add_(0, group, legs)
    flow.masked_fill_(flow.abs() <= qty.new_zeros(len(events)).scatter_add_(0, group, legs.abs()) * tol, 0)
    cash, event_days = flow * px[order][first], events // (390 * names)
    gross = qty.new_zeros(days).scatter_add_(0, event_days, -cash)
    turnover = qty.new_zeros(days).scatter_add_(0, event_days, cash.abs())
    books, row = torch.unique_consecutive(events // 390, return_inverse=True)
    changes = qty.new_zeros(len(books), 390)
    changes[row, events % 390] = flow
    holdings = changes.cumsum(1)
    direction = holdings.sign().masked_fill_(holdings.abs() <= changes.abs().cumsum(1) * tol, 0)
    if (direction[:, -1] != 0).any():
        raise ValueError("every symbol must be flat before the session cutoff")
    held = direction != 0
    trips = int((held & (torch.nn.functional.pad(direction[:, :-1], (1, 0)) != direction)).sum())
    active = int(
        torch.zeros((days, 390), dtype=torch.long, device=device).index_add_(0, books // names, held.long()).amax()
    )
    if active > MAX_ACTIVE or 3 * active > MAX_CHANNELS:
        raise ValueError(f"Alpaca Basic budget exceeded: {active} active symbols, {3 * active} WS channels")
    net = gross - turnover * qty.new_tensor(COST_BPS)[:, None] / 20_000
    return Evaluation(
        "a" * 64, tuple(dates), dict(zip(COST_BPS, net, strict=True)), _metrics(net), turnover, trips, active, 0
    )


def _assert_exact_match(got: Evaluation, ref: Evaluation) -> None:
    assert (got.dates, got.total_round_trips, got.max_active_symbols, got.nonzero_close_targets) == (
        ref.dates,
        ref.total_round_trips,
        ref.max_active_symbols,
        ref.nonzero_close_targets,
    )
    torch.testing.assert_close(got.daily_turnover.cpu(), ref.daily_turnover.cpu(), atol=0.0, rtol=0.0)
    for bp in COST_BPS:
        torch.testing.assert_close(got.net_returns[bp].cpu(), ref.net_returns[bp].cpu(), atol=0.0, rtol=0.0)
        assert got.metrics[bp] == ref.metrics[bp]


@pytest.mark.parametrize("device", DEVICES)
@pytest.mark.parametrize("ordered", [True, False])
def test_differential_bucket_boundaries_and_sparse_mix(device, ordered):
    """Verify exact dense parity across all width buckets (including 386), sparse pairs, and cutoffs."""
    rng = np.random.default_rng(20261213 + int(ordered))
    bucket_lengths = (2, 3, 4, 5, 8, 9, 16, 17, 32, 33, 64, 65, 128, 129, 256, 257, 386)
    days, syms = 100, tuple(f"K{i:02d}" for i in range(16))
    sess = [210 if d >= 50 else 390 for d in range(days)]
    rows = []
    # 600 sparse 2-fill books across full and shortened sessions force the bucketed path.
    for d in range(20, 95):
        cutoff = sess[d] - 5
        for s in range(8):
            q = 0.0005 * (1 if (d + s) % 2 == 0 else -1)
            rows.extend([(d, s, 0 if s == 0 else 10 + s, 80.0 + s, q), (d, s, cutoff, 80.2 + s, -q)])
    # One book per bucket boundary length on days 0..16, with simultaneous splits and mid-session zero-net offset.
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
            delta, pos, px = target - pos, target, 90.0 + 0.05 * (idx % 19)
            if idx == 0 and length in (4, 17, 65):
                rows.extend([(d, 0, idx, px, delta * 0.4e-4), (d, 0, idx, px, delta * 0.6e-4)])
            else:
                rows.append((d, 0, idx, px, delta * 1e-4))
        if length == 32:
            rows.extend([(d, 0, 200, 95.0, 0.001), (d, 0, 200, 95.0, -0.001)])
    rows.sort(key=lambda r: (r[0], r[1], r[2])) if ordered else rng.shuffle(rows)
    kw = _from_rows(_make_dates(days), syms, sess, rows)
    _assert_exact_match(evaluate_fills("a" * 64, device=device, **kw), _dense_reference(device=device, **kw))


@pytest.mark.parametrize("device", DEVICES)
def test_randomized_differential_flips_reopens_cutoffs_and_simultaneous_legs(device):
    rng = np.random.default_rng(909)
    for trial in range(25):
        days, names = int(rng.integers(2, 9)), int(rng.integers(3, 14))
        sess = [int(rng.choice([210, 390])) for _ in range(days)]
        rows = []
        for d in range(days):
            cutoff = sess[d] - 5
            for sym in rng.choice(names, size=min(names, int(rng.integers(1, 9))), replace=False):
                n_pts = int(rng.integers(2, 9))
                mins = sorted(int(x) for x in rng.choice(cutoff + 1, size=n_pts, replace=False))
                pos = 0
                for j, minute in enumerate(mins):
                    target = 0 if j == n_pts - 1 else int(rng.integers(-5, 6))
                    delta = target - pos
                    if delta == 0:
                        if j < n_pts - 1 and rng.random() < 0.5:
                            px = float(rng.integers(40, 180))
                            rows.extend([(d, int(sym), minute, px, 3e-4), (d, int(sym), minute, px, -3e-4)])
                        continue
                    pos, px = target, float(rng.integers(40, 180)) + 0.25 * int(rng.integers(0, 4))
                    if rng.random() < 0.35:
                        p1 = int(rng.integers(1, 5))
                        p1 += int(p1 == delta)
                        rows.extend(
                            [(d, int(sym), minute, px, p1 * 1e-4), (d, int(sym), minute, px, (delta - p1) * 1e-4)]
                        )
                    else:
                        rows.append((d, int(sym), minute, px, delta * 1e-4))
        if not rows:
            continue
        rows.sort(key=lambda r: (r[0], r[1], r[2])) if trial % 2 == 0 else rng.shuffle(rows)
        kw = _from_rows(_make_dates(days), tuple(f"T{i}" for i in range(names)), sess, rows)
        _assert_exact_match(evaluate_fills("a" * 64, device=device, **kw), _dense_reference(device=device, **kw))


@pytest.mark.parametrize("device", DEVICES)
@pytest.mark.parametrize("skewed", [False, True])
def test_per_book_precision_isolated_from_huge_neighbor_books(device, skewed):
    """Huge 1e12-share neighbor books must not corrupt 8*eps rounding on 1e-20-share books."""
    dates, syms, sess = _make_dates(4), tuple(f"P{i}" for i in range(12)), [390] * 4
    rows = [(0, 0, 1, 1e-16, 1e12), (0, 0, 2, 1e-16, -1e12)]
    if skewed:
        for d in range(1, 4):
            for s in range(10):
                rows.extend([(d, s, 1, 1e-16, 1e12), (d, s, 2, 1e-16, -1e12)])
        pos = 0.0
        for m in range(40):
            q = -pos if m == 39 else (1e-4 if m == 0 else (-2e-4 if m % 2 else 2e-4))
            pos += q
            rows.append((0, 2, 20 + m, 50.0, q))
    rows.extend([(0, 1, 5, 100.0, 1e-20), (0, 1, 6, 100.0, 2e-20), (0, 1, 10, 100.0, -3e-20)])
    kw = _from_rows(dates, syms, sess, rows)
    _assert_exact_match(evaluate_fills("a" * 64, device=device, **kw), _dense_reference(device=device, **kw))
    bad_shares = kw["shares"].copy()
    bad_shares[-1] *= 1.0 + 1e-12
    with pytest.raises(ValueError, match="flat"):
        evaluate_fills("a" * 64, device=device, **{**kw, "shares": bad_shares})


@pytest.mark.parametrize("device", DEVICES)
def test_exact_eight_eps_boundary_and_stable_intra_event_order(device):
    eps = np.finfo(np.float64).eps
    base, tol_unit = 1e-4, 2e-4 * eps
    # Close flatness: 4*tol_unit <= 8*eps*cum_abs (flat), 10*tol_unit > 8*eps*cum_abs (not flat).
    kw_close = dict(
        dates=("2026-11-25",),
        symbols=("A",),
        session_minutes=[390],
        day=[0, 0],
        symbol=[0, 0],
        minute=[10, 20],
        price=[100.0, 100.0],
    )
    assert (
        evaluate_fills("a" * 64, device=device, **kw_close, shares=[base, -(base - 4 * tol_unit)]).total_round_trips
        == 1
    )
    with pytest.raises(ValueError, match="flat"):
        evaluate_fills("a" * 64, device=device, **kw_close, shares=[base, -(base - 10 * tol_unit)])

    # Mid-session 8*eps rounding distinguishes flat+reopen (2 trips) from resize (1 trip).
    for mult, expected_trips in ((4.0, 2), (10.0, 1)):
        r = mult * tol_unit
        kw = dict(
            dates=("2026-11-25",),
            symbols=("A",),
            session_minutes=[390],
            day=[0, 0, 0, 0],
            symbol=[0, 0, 0, 0],
            minute=[10, 20, 30, 40],
            price=[100.0] * 4,
            shares=[base, -(base - r), base, -(base + r)],
        )
        ev = evaluate_fills("a" * 64, device=device, **kw)
        assert ev.total_round_trips == expected_trips
        _assert_exact_match(ev, _dense_reference(device=device, **kw))

    # Stable intra-event order for non-associative simultaneous float64 legs (both unsorted and sorted inputs).
    a, tiny = 1e-3, 1e-17
    s1, s2 = (a + tiny) + (-a), (a + (-a)) + tiny
    assert s1 != s2 and abs(s1) > 8 * eps * (2 * a + tiny)
    for legs, expected_flow in (([a, tiny, -a], s1), ([a, -a, tiny], s2)):
        kw = dict(
            dates=("2026-11-25",),
            symbols=("A", "B"),
            session_minutes=[390],
            day=[0] * 6,
            symbol=[1, 0, 0, 1, 0, 0],
            minute=[50, 10, 10, 60, 10, 20],
            price=[100.0] * 6,
            shares=[1e-4, legs[0], legs[1], -1e-4, legs[2], -expected_flow],
        )
        ref = _dense_reference(**kw)
        _assert_exact_match(evaluate_fills("a" * 64, **kw), ref)
        order = np.argsort(
            (np.asarray(kw["day"]) * 2 + np.asarray(kw["symbol"])) * 390 + np.asarray(kw["minute"]), kind="stable"
        )
        kw_ord = {**kw, **{k: np.asarray(kw[k])[order] for k in ("day", "symbol", "minute", "price", "shares")}}
        _assert_exact_match(evaluate_fills("a" * 64, **kw_ord), ref)


@pytest.mark.parametrize("device", DEVICES)
@pytest.mark.parametrize(("days", "with_reversals"), [(2, False), (1000, False), (2, True), (1000, True)])
def test_simultaneous_channel_capacity_handoff_and_overlap(device, days, with_reversals):
    target_day = days - 1
    rows = []
    for i in range(10):
        rows.append((target_day, i, 10, 100.0, 1e-4))
        if with_reversals:
            rows.extend([(target_day, i, 15, 101.0, -2e-4), (target_day, i, 20, 100.0, 1e-4)])
        else:
            rows.append((target_day, i, 20, 100.0, -1e-4))
    for i in range(10, 20):
        rows.extend([(target_day, i, 20, 100.0, 1e-4), (target_day, i, 30, 100.0, -1e-4)])
    kw = _from_rows(_make_dates(days), tuple(f"C{i:02d}" for i in range(20)), [390] * days, rows)
    ev = evaluate_fills("a" * 64, device=device, **kw)
    assert ev.max_active_symbols == 10 and ev.total_round_trips == (30 if with_reversals else 20)
    bad_min = kw["minute"].copy()
    bad_min[int(np.flatnonzero((kw["symbol"] == 10) & (kw["minute"] == 20))[0])] = 19
    with pytest.raises(ValueError, match="11 active symbols, 33 WS channels"):
        evaluate_fills("a" * 64, device=device, **{**kw, "minute": bad_min})


@pytest.mark.parametrize("device", DEVICES)
def test_inputs_not_mutated_and_strided_tensors_supported(device):
    mins, qty_vals = [5, 10, 15, 5, 10, 15], [0.001, -0.002, 0.001, -0.001, 0.002, -0.001]
    raw = {
        "day": torch.zeros(12, dtype=torch.long, device=device),
        "symbol": torch.zeros(12, dtype=torch.long, device=device),
        "minute": torch.zeros(12, dtype=torch.long, device=device),
        "price": torch.full((12,), 100.0, dtype=torch.float64, device=device),
        "shares": torch.zeros(12, dtype=torch.float64, device=device),
    }
    raw["symbol"][::2] = torch.tensor([0, 0, 0, 1, 1, 1], dtype=torch.long, device=device)
    raw["minute"][::2] = torch.tensor(mins, dtype=torch.long, device=device)
    raw["shares"][::2] = torch.tensor(qty_vals, dtype=torch.float64, device=device)
    snaps = {k: v.clone() for k, v in raw.items()}
    ev = evaluate_fills(
        "a" * 64,
        device=device,
        dates=("2026-11-25",),
        symbols=("A", "B"),
        session_minutes=[390],
        **{k: v[::2] for k, v in raw.items()},
    )
    assert ev.total_round_trips == 4
    for k in raw:
        torch.testing.assert_close(snaps[k], raw[k], atol=0.0, rtol=0.0)


@pytest.mark.parametrize(
    ("overrides", "error"),
    [
        ({"shares": np.array([], dtype=np.float32), "day": [], "symbol": [], "minute": [], "price": []}, "float64"),
        ({"day": [True, False], "symbol": [0, 0], "minute": [1, 2], "price": [10, 10], "shares": [1, -1]}, "numeric"),
        ({"price": [0.0, 10.0], "day": [0, 0], "symbol": [0, 0], "minute": [1, 2], "shares": [1, -1]}, "price"),
        ({"price": [-5.0, 10.0], "day": [0, 0], "symbol": [0, 0], "minute": [1, 2], "shares": [1, -1]}, "price"),
        ({"shares": [0.0, 1.0], "day": [0, 0], "symbol": [0, 0], "minute": [1, 2], "price": [10, 10]}, "shares"),
        ({"minute": [-1, 5], "day": [0, 0], "symbol": [0, 0], "price": [10, 10], "shares": [1, -1]}, "cutoff"),
        (
            {"day": [0, 0], "symbol": [0, 0], "minute": [10, 10], "price": [100.0, 100.5], "shares": [1.0, -1.0]},
            "price",
        ),
        ({"day": [1], "symbol": [0], "minute": [205], "price": [100.0], "shares": [1e-4]}, "flat"),
        (
            {
                "day": [0] * 3,
                "symbol": [0] * 3,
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


def test_mid_session_zero_net_cancellation_preserves_remaining_book():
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
    _assert_exact_match(ev, _dense_reference(**kw))
    assert ev.total_round_trips == 1 and ev.max_active_symbols == 1


@pytest.mark.parametrize("device", DEVICES)
def test_single_fill_and_non_flat_boundaries_across_positions_and_buckets(device):
    dates, syms, sess = _make_dates(4), ("A", "B", "C", "D"), [390, 210, 390, 390]
    # Single-fill unflat book at start [1, 2], middle [2, 1, 2], end [2, 1], and cross-day non-flat boundary.
    bad_cases = [
        [(0, 0, 10, 100.0, 1e-4), (0, 1, 10, 100.0, 1e-4), (0, 1, 20, 101.0, -1e-4)],
        [
            (0, 0, 10, 100.0, 1e-4),
            (0, 0, 20, 101.0, -1e-4),
            (0, 1, 15, 100.0, 1e-4),
            (0, 2, 10, 100.0, -1e-4),
            (0, 2, 20, 99.0, 1e-4),
        ],
        [(0, 0, 10, 100.0, 1e-4), (0, 0, 20, 101.0, -1e-4), (0, 1, 15, 100.0, -1e-4)],
        [(0, 0, 385, 100.0, 1e-4), (1, 0, 0, 100.0, -1e-4)],
    ]
    for rows in bad_cases:
        with pytest.raises(ValueError, match="flat"):
            evaluate_fills("a" * 64, device=device, **_from_rows(dates, syms, sess, rows))

    # Bucketed path with empty len-2 bucket (only len-3 and len-300 books) matches dense ref and rejects unflat.
    days_b, syms_b = 50, tuple(f"B{i:02d}" for i in range(4))
    sess_b = [390] * days_b
    rows_b = []
    for d in range(1, days_b):
        for s in range(4):
            rows_b.extend([(d, s, 10, 100.0, 1e-4), (d, s, 20, 101.0, -2e-4), (d, s, 30, 100.5, 1e-4)])
    for m in range(300):
        q = -1e-4 if m == 299 else (1e-4 if m == 0 else (-2e-4 if m % 2 else 2e-4))
        rows_b.append((0, 0, m, 90.0 + 0.01 * (m % 10), q))
    kw_b = _from_rows(_make_dates(days_b), syms_b, sess_b, rows_b)
    _assert_exact_match(evaluate_fills("a" * 64, device=device, **kw_b), _dense_reference(device=device, **kw_b))
    for bad_idx in (0, -1):
        bad_shares = kw_b["shares"].copy()
        bad_shares[bad_idx] *= 1.5
        with pytest.raises(ValueError, match="flat"):
            evaluate_fills("a" * 64, device=device, **{**kw_b, "shares": bad_shares})


@pytest.mark.parametrize(
    ("overrides", "error"),
    [
        ({"session_minutes": [390, 200], "day": [], "symbol": [], "minute": [], "price": [], "shares": []}, "session"),
        ({"session_minutes": [390, 200], "shares": [1.0]}, "session"),
        ({"price": [np.inf, 10.0], "day": [0, 0], "symbol": [0, 0], "minute": [1, 2], "shares": [1, -1]}, "price"),
        ({"price": [-np.inf, 10.0], "day": [0, 0], "symbol": [0, 0], "minute": [1, 2], "shares": [1, -1]}, "price"),
        ({"price": [-0.0, 10.0], "day": [0, 0], "symbol": [0, 0], "minute": [1, 2], "shares": [1, -1]}, "price"),
        ({"shares": [-0.0, 1.0], "day": [0, 0], "symbol": [0, 0], "minute": [1, 2], "price": [10, 10]}, "shares"),
        ({"shares": [-np.inf, 1.0], "day": [0, 0], "symbol": [0, 0], "minute": [1, 2], "price": [10, 10]}, "shares"),
        ({"shares": [np.nan, 1.0], "day": [0, 0], "symbol": [0, 0], "minute": [1, 2], "price": [10, 10]}, "shares"),
        (
            {"day": [-(10**12), 10**12], "symbol": [0, 0], "minute": [1, 2], "price": [10, 10], "shares": [1, -1]},
            "tape",
        ),
        (
            {
                "day": [0, 0, 0],
                "symbol": [0, 0, 0],
                "minute": [20, 10, 20],
                "price": [100.0, 99.0, 100.25],
                "shares": [1.0, 1.0, -2.0],
            },
            "price",
        ),
    ],
)
def test_batched_validation_preserves_all_invalid_input_rejections(overrides, error):
    with pytest.raises(ValueError, match=error):
        _eval(**overrides)


@pytest.mark.parametrize("device", DEVICES)
def test_opposing_fractional_and_shuffled_invariance_matches_dense(device):
    dates, syms, sess = _make_dates(3), ("A", "B", "C", "D"), [390, 210, 390]
    rows = [
        # Day 0: opposing long/short fractional positions, simultaneous matched-price legs, mid-session flip & offset.
        (0, 0, 10, 100.0, 0.1),
        (0, 0, 10, 100.0, 0.2),
        (0, 0, 25, 101.5, -0.5),
        (0, 0, 40, 99.5, 0.2),
        (0, 1, 10, 50.0, -0.3),
        (0, 1, 25, 49.0, 0.3),
        (0, 2, 15, 75.0, 0.1),
        (0, 2, 15, 75.0, 0.2),
        (0, 2, 15, 75.0, -0.3),
        # Day 1 (short 210m session, cutoff 205): opposing entries and simultaneous handoff at minute 100.
        (1, 0, 0, 80.0, 0.0003),
        (1, 0, 100, 80.5, -0.0003),
        (1, 1, 100, 120.0, -0.0007),
        (1, 1, 205, 119.0, 0.0007),
        # Day 2: reversal through flat and reopen on fractional shares.
        (2, 3, 5, 200.0, -0.00125),
        (2, 3, 50, 198.0, 0.00125),
        (2, 3, 120, 199.0, 0.0025),
        (2, 3, 385, 202.0, -0.0025),
    ]
    kw_sorted = _from_rows(dates, syms, sess, sorted(rows, key=lambda r: (r[0], r[1], r[2])))
    ref = _dense_reference(device=device, **kw_sorted)
    _assert_exact_match(evaluate_fills("a" * 64, device=device, **kw_sorted), ref)

    rng = np.random.default_rng(1213)
    for perm in (np.arange(len(rows) - 1, -1, -1), rng.permutation(len(rows)), rng.permutation(len(rows))):
        kw_perm = _from_rows(dates, syms, sess, [rows[int(i)] for i in perm])
        _assert_exact_match(evaluate_fills("a" * 64, device=device, **kw_perm), ref)


def test_bounded_host_syncs_in_fills_across_compact_skewed_shuffled_and_duplicate_paths():
    import traceback

    from torch.overrides import TorchFunctionMode
    from torch.utils._python_dispatch import TorchDispatchMode

    sync_aten = {
        "aten._local_scalar_dense.default",
        "aten.nonzero.default",
        "aten._unique2.default",
        "aten.unique_consecutive.default",
        "aten.masked_select.default",
    }

    def in_fills() -> bool:
        for frame in reversed(traceback.extract_stack()):
            if frame.filename.endswith("/gates.py"):
                return False
            if frame.filename.endswith("/fills.py"):
                return True
        return False

    def count_fills_syncs(kw: dict) -> tuple[Evaluation, list[str]]:
        syncs: list[str] = []

        class DispatchSpy(TorchDispatchMode):
            def __torch_dispatch__(self, func, types, args=(), kwargs=None):
                name = str(func)
                if in_fills():
                    if name in sync_aten:
                        syncs.append(name)
                    if "index" in name:
                        for arg in args:
                            if isinstance(arg, (list, tuple)) and any(
                                isinstance(x, torch.Tensor) and x.dtype == torch.bool for x in arg
                            ):
                                syncs.append(f"{name}[bool_mask]")
                return func(*args, **(kwargs or {}))

        class FuncSpy(TorchFunctionMode):
            def __torch_function__(self, func, types, args=(), kwargs=None):
                if getattr(func, "__name__", "") == "tolist" and in_fills():
                    syncs.append("tensor.tolist")
                return func(*args, **(kwargs or {}))

        with FuncSpy(), DispatchSpy():
            ev = evaluate_fills("a" * 64, **kw)
        return ev, syncs

    # Compact sorted: exactly 3 host syncs, zero nonzero / bool-mask syncs.
    rows_compact = [(d, 0, 10, 100.0, 1e-4) for d in range(20)] + [(d, 0, 20, 100.5, -1e-4) for d in range(20)]
    rows_compact.sort(key=lambda r: (r[0], r[1], r[2]))
    kw_compact = _from_rows(_make_dates(20), ("A",), [390] * 20, rows_compact)
    ev, syncs = count_fills_syncs(kw_compact)
    _assert_exact_match(ev, _dense_reference(**kw_compact))
    assert syncs == ["tensor.tolist"] * 3

    # Compact shuffled: 4 host syncs (adds post-sort duplicate check only).
    kw_shuf = _from_rows(_make_dates(20), ("A",), [390] * 20, list(reversed(rows_compact)))
    ev, syncs = count_fills_syncs(kw_shuf)
    _assert_exact_match(ev, _dense_reference(**kw_shuf))
    assert len(syncs) == 4

    # Skewed multi-bucket workload (all 9 width buckets): O(1) = 4 host syncs, zero bool-mask scans.
    rows_skew = [(d, 0, 10, 100.0, 1e-4) for d in range(10, 90)] + [(d, 0, 20, 100.5, -1e-4) for d in range(10, 90)]
    for d, length in enumerate((3, 5, 9, 17, 33, 65, 129, 257)):
        pos = 0.0
        for m in range(length):
            q = -pos if m == length - 1 else (1e-4 if m == 0 else (-2e-4 if m % 2 else 2e-4))
            pos += q
            rows_skew.append((d, 0, m, 95.0, q))
    rows_skew.sort(key=lambda r: (r[0], r[1], r[2]))
    kw_skew = _from_rows(_make_dates(90), ("A",), [390] * 90, rows_skew)
    ev, syncs = count_fills_syncs(kw_skew)
    _assert_exact_match(ev, _dense_reference(**kw_skew))
    assert syncs == ["tensor.tolist"] * 4

    # Simultaneous duplicate fills with zero-net cancellation: 6 host syncs, zero bool-mask scans.
    rows_dup = sorted(
        [*rows_compact, (0, 0, 10, 100.0, 2e-4), (0, 0, 10, 100.0, -2e-4)],
        key=lambda r: (r[0], r[1], r[2]),
    )
    kw_dup = _from_rows(_make_dates(20), ("A",), [390] * 20, rows_dup)
    ev, syncs = count_fills_syncs(kw_dup)
    _assert_exact_match(ev, _dense_reference(**kw_dup))
    assert len(syncs) == 6 and not any("bool_mask" in s for s in syncs)
