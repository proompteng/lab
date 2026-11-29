"""Behavior checks for ALPHA-45's trusted inputs, independent aims and live worker packaging."""

import json
import subprocess
import sys
from datetime import date
from itertools import pairwise
from zipfile import ZipFile

import numpy as np
import pytest

from bayn_research.data.alpha45 import shock_facts
from bayn_research.experiments.alpha45_protocol import LABELS, MIXES, PRIMARY, SCHEDULES, registration
from bayn_research.experiments.run_alpha45 import PACKAGE, REGISTRATION, SOURCE_ROOT, gpu_order, worker_source
from bayn_research.models.alpha42_features import WARMUP
from bayn_research.models.sec_nlp_lazy_prices import Fact, Filing
from bayn_research.validation.portfolio import OpeningReplay


def test_registration_keeps_all_arms_and_accelerators():
    assert json.loads(REGISTRATION.read_bytes()) == json.loads(json.dumps(registration()))
    assert len(set(LABELS)) == 12
    assert PRIMARY == "res_tug_xbrl/R21_2tranche_deadband_20bp"
    assert all(sum(mix) == pytest.approx(1) and min(mix) >= 0 for mix in MIXES.values())
    assert [(s.period, s.offsets, s.deadband_bp) for s in SCHEDULES] == [
        (21, (0,), 25),
        (21, (0, 10), 20),
        (42, (0, 21), 15),
    ]
    assert [*dict.fromkeys(a for a, _ in gpu_order())] == ["H100", "G4", "A100", "L4", "T4"]
    assert gpu_order().index(("A100", "SHAPE_HIGHMEM")) < gpu_order().index(("A100", "SHAPE_STANDARD"))
    assert gpu_order()[-1] == ("T4", "SHAPE_STANDARD")


def test_worker_import_does_not_use_editable_tree(tmp_path):
    path = tmp_path / "worker.zip"
    path.write_bytes(worker_source())
    with ZipFile(path) as bundle:
        bundle.extractall(tmp_path)
    subprocess.run(
        [
            sys.executable,
            "-I",
            "-c",
            f"""
import sys
from pathlib import Path
editable = Path({str(PACKAGE.parent)!r}).resolve()
sys.path[:] = [p for p in sys.path if Path(p).resolve() != editable]
sys.path.insert(0, {str(tmp_path / SOURCE_ROOT)!r})
from bayn_research.experiments import alpha45_gpu
assert Path(alpha45_gpu.__file__).is_relative_to(Path({str(tmp_path)!r}))
assert len(alpha45_gpu.LABELS) == 12
""",
        ],
        check=True,
    )


def test_future_original_filing_shock_waits_one_full_session():
    from bayn_research.data.alpha43 import original_quality

    cik = "0000320193"
    a, b = "0000320193-20-000001", "0000320193-20-000002"
    filings = [
        Filing("AAPL", cik, a, "10-Q", "2020-06-01", None, "2020-03-31", "a.htm"),
        Filing("AAPL", cik, b, "10-Q", "2020-08-07", None, "2020-06-30", "b.htm"),
    ]
    facts = []
    for f in filings:
        start = date.fromisoformat(f.period_end).replace(day=1).isoformat()
        facts.extend(
            [
                Fact("assets", None, f.period_end, f.filed, f.accession, 0, 100.0),
                Fact("income", start, f.period_end, f.filed, f.accession, 0, 14.0),
            ]
        )
    # Use genuine quarter-length data. A fabricated comparison from a later original accession must be ignored.
    facts[1] = Fact("income", "2020-01-01", "2020-03-31", filings[0].filed, a, 0, 14.0)
    facts[3] = Fact("income", "2020-04-01", "2020-06-30", filings[1].filed, b, 0, 14.0)
    facts.append(Fact("income", "2020-01-01", "2020-03-31", filings[1].filed, b, 0, 999.0))
    calendar = ["2020-06-02", "2020-06-03", "2020-08-07", "2020-08-10", "2020-08-11"]
    base = original_quality(calendar, filings, facts)
    shock = original_quality(calendar, filings, shock_facts(facts, filings, "2020-08-07"))
    assert base[:4].tobytes() == shock[:4].tobytes()
    assert base[0, 1] != base[0, 1]  # A full following session has not elapsed.
    assert base[1:, 1].tolist() == pytest.approx([0.14, 0.14, 0.14, 0.14])
    assert shock[4, 1] == pytest.approx(-0.28)


def test_training_uses_mature_fully_quoted_intervals_not_purged_sessions():
    pytest.importorskip("torch")
    from bayn_research.models.alpha45_cuda import training_windows

    available = quote = np.ones((700, 8), dtype=bool)
    fit = np.ones(700, dtype=bool)
    fit[WARMUP - 88 : WARMUP - 61] = False
    quote[WARMUP - 143, 2] = False
    for schedule in SCHEDULES:
        groups = training_windows(quote, available, fit, WARMUP, schedule)
        assert groups
        for group in groups:
            assert 1 <= len(group) <= 5
            assert all(prev[1] == nxt[0] for prev, nxt in pairwise(group))
            for begin, end in group:
                assert end + 1 <= WARMUP
                assert (begin - WARMUP) % schedule.period in schedule.offsets
                assert fit[begin : end + 2].all() and quote[begin + 1 : end + 2].all()


def test_expert_cancellation_happens_before_execution():
    torch = pytest.importorskip("torch")
    from bayn_research.models.alpha45_cuda import fuse

    # Nominal price aims oppose each other. Net aim is flat rather than two financed trades.
    base = torch.tensor([[0.5, -0.5], [-0.5, 0.5]])
    pair = torch.stack((base * 0.4, -base * 0.6), dim=0)[None]
    quality = torch.tensor([[0.2, -0.2]])
    fused = fuse(pair, quality)
    torch.testing.assert_close(fused[:, 1], torch.zeros_like(fused[:, 1]), atol=1e-7, rtol=0)
    torch.testing.assert_close(fused[0, 0, -1], pair[0, 0].mean(dim=0))
    # XBRL changes both accounting mixes but never the two price-only mixes.
    different = fuse(pair, -quality)
    assert torch.equal(fused[:, :2], different[:, :2])
    assert not torch.equal(fused[:, 2:], different[:, 2:])


def test_native_next_open_replay_matches_deferral_and_supersession():
    torch = pytest.importorskip("torch")
    from bayn_research.models.alpha45_cuda import next_open_cuda

    # The first pending book cannot fill, and the second supersedes it. A held gap then delays liquidation.
    dates = np.asarray(["2020-04-02", "2020-04-03", "2020-04-06", "2020-04-07", "2020-04-08", "2020-04-09"])
    marks = np.asarray([[10, 20, 30], [np.nan, 21, 31], [11, 19, 30], [12, np.nan, 28], [13, 23, 27], [14, 20, 25]])
    closes = marks * np.asarray([1.003, 0.998, 1.001])
    tape = OpeningReplay(dates, np.stack((marks, marks, marks, closes), axis=-1))
    planned = np.asarray([[0.5, -0.5, 0], [0, -0.5, 0.5], [0, 0, 0]])
    decisions = np.asarray([[0, 0], [1, 2], [2, 3]])
    orders = torch.tensor(np.repeat(planned[:, None, None, None, :], 2, axis=1), dtype=torch.float64)
    masks = torch.ones(orders.shape[:-1], dtype=torch.bool)
    costs = (0, 5, 10)
    returns, traded = next_open_cuda(tape, (decisions, orders, masks), costs, torch.device("cpu"))
    for p, days in enumerate(decisions.T):
        dense = np.zeros(tape.quoted.shape)
        dense[days] = planned
        result = tape.run(
            dense,
            costs,
            annual_borrow=0.005,
            long_only=None,
            rebalance_mask=np.isin(np.arange(len(dates)), days),
            defer_unquoted=True,
        )
        np.testing.assert_allclose(result.returns, returns[:, p, 0, 0, :].T, atol=2e-15, rtol=0)
        np.testing.assert_allclose(result.turnover, traded[:, p, 0, 0, :].T, atol=2e-15, rtol=0)
    assert traded[1, 0, 0, 0, 0] == 0
    assert traded[2, 0, 0, 0, 0] > 0
    assert traded[3, 0, 0, 0, 0] == 0
