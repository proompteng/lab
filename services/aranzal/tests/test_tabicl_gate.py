"""Offline IEX calibration tests. No model package, broker or financial data needed."""
import json
from dataclasses import replace
from datetime import datetime
from hashlib import sha256
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest import TestCase
from unittest.mock import patch

import numpy as np

from python import tabicl_gate as gate


def fixture(date, close, n):
    i = np.arange(n, dtype=np.int64)
    end = int(datetime.fromisoformat(close).timestamp()) * gate.SECOND
    x = np.zeros((n, 64))
    x[:, 47] = i % 4 + 1
    x[:, 38] = i % 8 - 4
    x[:, 30] = i - 16
    x[:, 22] = i % 3 - 1
    x[:, 3] = np.where(i % 2, 1., -1.)
    x[:, 50] = i % 5 - 2
    y = np.column_stack((i - 25., 20. - i))
    y[:2] = np.nan
    return gate.Day(date, i % 9 + 1, end - (6000 - i) * gate.SECOND, x, y, end)


def sessions():
    return [
        fixture("20240308", "2024-03-08T16:00-05:00", 36),
        fixture("20240311", "2024-03-11T16:00-04:00", 37),
        fixture("20240703", "2024-07-03T13:00-04:00", 38),
    ]


class IexGridTests(TestCase):
    def test_distinct_variable_sessions(self):
        days = sessions()
        x, info = gate._context(iter(days), 10)
        self.assertEqual(x.shape, (105, 8))
        self.assertEqual(info[-1]["close_ns"], 1720026000000000000)
        self.assertEqual([r["observed"] for r in info], [34, 35, 36])
        for bad in (days[:-1], days[::-1], days + days[:1], [days[0], days[0], days[2]]):
            with self.assertRaises(ValueError):
                gate._context(bad, 10)

    def test_clock_and_early_close(self):
        for d in sessions():
            start = d.close_ns - (204 if d.yyyymmdd == "20240703" else 384) * 60 * gate.SECOND
            stop = d.close_ns - 300 * gate.SECOND - 394_000_000
            t = d.decision_ns
            t[0], t[-1] = start, stop - 1
            gate._sample(d, 10)
            for index, bad in ((0, start - 1), (-1, stop), (-1, np.iinfo(np.int64).max)):
                changed = t.copy()
                changed[index] = bad
                with self.assertRaises(ValueError):
                    gate._sample(replace(d, decision_ns=changed), 10)
            for bad in (replace(d, close_ns=d.close_ns + 1), replace(d, close_ns=float(d.close_ns)),
                        replace(d, yyyymmdd="20240309"), replace(d, yyyymmdd="2024-07-03")):
                with self.assertRaises(ValueError):
                    gate._sample(bad, 10)

    def test_symbols_and_duplicates(self):
        days = sessions()
        for count in (9, 65, 10., True):
            with self.assertRaises(ValueError):
                gate._context(days, count)
        d = days[0]
        d.symbol[0] = 63
        gate._sample(d, 64)
        for stock in (0, -1, 10, 64):
            d.symbol[0] = stock
            with self.assertRaises(ValueError):
                gate._sample(d, 10)
        d.symbol[0] = d.symbol[1]
        d.decision_ns[0] = d.decision_ns[1] + 1
        with self.assertRaisesRegex(ValueError, "duplicate"):
            gate._sample(d, 10)

    def test_selection_no_outcome_or_order_dependence(self):
        d = fixture("20240510", "2024-05-10T16:00-04:00", 530)
        d.y[2] = [0, 0]
        d.y[3:] *= 250
        actual, info = gate._sample(d, 10)
        expected = sorted(range(2, 530), key=lambda i: sha256(
            f"2024-05-10/{d.symbol[i]}/{d.decision_ns[i]}".encode()).digest())[:341]
        np.testing.assert_array_equal(actual[:, :6], d.x[expected][:, [47, 38, 30, 22, 3, 50]])
        np.testing.assert_array_equal(actual[:, 6:], np.clip(d.y[expected], -100, 100))
        rev = replace(d, x=d.x[::-1], y=-d.y[::-1], symbol=d.symbol[::-1], decision_ns=d.decision_ns[::-1])
        changed, check = gate._sample(rev, 10)
        self.assertEqual(check, info)
        np.testing.assert_array_equal(actual[:, :6], changed[:, :6])

    def test_invalid_state_and_response(self):
        d = sessions()[0]
        for bad in (replace(d, decision_ns=d.decision_ns.astype(float)), replace(d, symbol=d.symbol.astype("i4")),
                    replace(d, x=d.x[:, :-1]), replace(d, x=d.x.astype("f4")), replace(d, y=d.y.astype("f4"))):
            with self.assertRaises(ValueError):
                gate._sample(bad, 10)
        for name, col, value in (("x", 47, 0.), ("x", 50, 6.), ("x", 22, 1.01),
                                 ("x", 8, np.nan), ("y", 0, np.inf), ("y", 1, np.nan)):
            bad = sessions()[0]
            getattr(bad, name)[3, col] = value
            with self.assertRaises(ValueError):
                gate._sample(bad, 10)

    def test_abstention_on_insufficient_or_constant_context(self):
        days = sessions()
        for d in days:
            d.y[2:, 1] = 0
        with self.assertRaisesRegex(ValueError, "constant"):
            gate._context(days, 10)
        days[0].y[:5] = np.nan
        with self.assertRaisesRegex(ValueError, "insufficient"):
            gate._context(days, 10)

    def test_weight_digest_before_runtime(self):
        with TemporaryDirectory() as tmp:
            f = Path(tmp) / "regressor.safetensors"
            f.write_bytes(b"wrong")
            with self.assertRaisesRegex(ValueError, "digest"):
                gate.fit_grid(sessions(), weights=f, symbol_count=10)

    def test_paired_wire_uses_supplied_final_close_and_distinct_heads(self):
        days = sessions()
        data, _ = gate._context(days, 10)
        # Exercise the full serializer without loading the optional fitting backend.
        net = np.arange(4096, dtype=np.float64) - 2000.
        excess = 2010. - np.arange(4096, dtype=np.float64)
        with patch.object(gate, "_table", side_effect=[net, excess]) as fit:
            wire, info = gate.fit_grid(iter(days), weights=Path("unused"), symbol_count=10)
        grid = json.loads(wire)
        self.assertEqual(set(grid), {"version", "through_ns", "names", "edges", "values"})
        self.assertEqual(grid["version"], "aranzal-iex-grid-1")
        self.assertEqual(grid["through_ns"], days[-1].close_ns)
        self.assertEqual(grid["names"], ["cost_bps", "relative_300s_z", "lag_60s_bps", "peer_ofi", "ofi", "burst"])
        # 105 retained rows. Pick one-based ranks ceil(n/4), ceil(n/2), ceil(3n/4).
        edges = np.sort(data[:, :6], axis=0)[[26, 52, 78]].T
        np.testing.assert_array_equal(grid["edges"], edges)
        self.assertEqual(sha256(wire).hexdigest(), info["sha256"])
        self.assertTrue(wire.endswith(b"\n"))
        np.testing.assert_array_equal(grid["values"], np.column_stack([net, excess]))
        for i, call in enumerate(fit.call_args_list):
            _, bins, y = call.args
            self.assertEqual(bins.shape, (len(data), 6))
            for j, cuts in enumerate(edges):
                np.testing.assert_array_equal(bins[:, j], np.searchsorted(cuts, data[:, j], side="left"))
            np.testing.assert_array_equal(y, data[:, 6 + i])
