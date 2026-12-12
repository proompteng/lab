from __future__ import annotations

import hashlib
import json
import sys

import numpy as np
import pytest

from bayn_research.intraday.cli import main

torch = pytest.importorskip("torch")

from bayn_research.intraday.fills import evaluate_fills  # noqa: E402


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
