from __future__ import annotations

import asyncio
import datetime as dt
import hashlib

import numpy as np
import pytest

from bayn_research.experiments import run_alpha30
from bayn_research.experiments.alpha30_eval import (
    PARITY_ATOL,
    TRIAL_NAMES,
    build,
    cpcv,
    membership,
    opening_inputs,
    stationary_bootstrap,
    stationary_indices,
    tensor,
)
from bayn_research.experiments.alpha30_filings import event_panel
from bayn_research.experiments.alpha30_panel import CUTOFF, SESSIONS, START, Panel, load_panel
from bayn_research.kernels.pead_ops import (
    BORROW,
    FEES,
    PRIMARY,
    decay_events,
    filing_impulses,
    opening_batch,
    risk_weights,
    target_changes,
)
from bayn_research.kernels.xbrl_factor_ops import XbrlFact, iso, parse_company_facts
from bayn_research.models.sec_nlp_lazy_prices import Filing
from bayn_research.playground.colab_runner import CHUNK_BYTES, ColabFailure, Payload
from bayn_research.validation.cpcv import generate_cpcv_splits
from bayn_research.validation.portfolio import OpeningReplay

CIK = "0000000042"


@pytest.fixture
def torch():
    module = pytest.importorskip("torch")
    original = module.get_num_threads()
    module.set_num_threads(2)
    try:
        yield module
    finally:
        module.set_num_threads(original)


def test_cutoff_filters_company_facts_before_accessing_values(tmp_path):
    rows = [
        {
            "start": "2023-07-01",
            "end": "2023-09-30",
            "filed": CUTOFF,
            "form": "10-Q",
            "accn": "0000000042-23-000001",
            "val": 150,
        },
        # No value or period: reading either before applying filed date would fail.
        {"filed": "2024-01-02", "form": "10-Q/A"},
    ]
    raw = {"cik": 42, "facts": {"us-gaap": {"NetIncomeLoss": {"units": {"USD": rows}}}}}
    (fact,) = parse_company_facts(raw, CIK)
    assert (fact.filed.isoformat(), fact.value) == (CUTOFF, 150)
    bogus = np.linspace(iso(START).toordinal(), iso(CUTOFF).toordinal(), SESSIONS, dtype=int)
    dates = np.array([dt.date.fromordinal(int(day)).isoformat() for day in bogus])
    dates[-2:] = [CUTOFF, "2024-01-02"]
    path = tmp_path / "panel.npz"
    with path.open("wb") as stream:
        # Object prices would fail on access; dates must fail first at the real GPU packet boundary.
        np.savez(
            stream,
            dates=dates,
            symbols=np.array(["AAA"]),
            bars=np.array([None], dtype=object),
            events=[],
            codes=[],
            incumbents=[],
            sectors=[],
        )
    with pytest.raises(ValueError, match="development-only calendar"):
        load_panel(path, hashlib.sha256(path.read_bytes()).hexdigest(), ("AAA",))
    with pytest.raises(ValueError, match="development-only calendar"):
        event_panel(dates, {CIK: ()}, ())
    with pytest.raises(ValueError, match="out-of-scope filing"):
        event_panel(
            dates[:-1],
            {CIK: ()},
            (Filing("AAA", CIK, "0000000042-24-000002", "10-Q", "2024-01-02", None, "2023-09-30", "x.htm"),),
        )


def _history():
    history = []
    filings = []
    ends = [iso(f"{year}-{end}") for year in range(2013, 2018) for end in ("03-31", "06-30", "09-30", "12-31")]
    for i, end in enumerate(ends):
        filed = end + dt.timedelta(days=35)
        while filed.weekday() > 4:
            filed += dt.timedelta(days=1)
        accession = f"{CIK}-{filed.year % 100:02d}-{i:06d}"
        filings.append(
            Filing(
                "AAA",
                CIK,
                accession,
                "10-K" if end.month == 12 else "10-Q",
                filed.isoformat(),
                None,
                end.isoformat(),
                "x.htm",
            )
        )
        start = ends[i - 1] + dt.timedelta(days=1) if i else iso("2013-01-01")
        revenue = 1_000 + i**3
        values = {
            "assets": 500 + i,
            "income": 100 + i**2,
            "revenue": revenue,
            "gross": revenue * (0.2 + 0.001 * i),
            "cash": 90 + 2 * i**2,
        }
        history.extend(
            XbrlFact(concept, None if concept == "assets" else start, end, filed, accession, 0, value)
            for concept, value in values.items()
        )
    return history, filings


def test_exact_eight_quarters_and_amendments_are_not_retroactive():
    first, stop = np.datetime64("2016-01-01"), np.datetime64("2017-12-31")
    days = np.arange(first, stop)
    dates = days[np.is_busday(days)].astype(str)
    facts, filings = _history()
    original, codes = event_panel(dates, {CIK: facts}, filings)
    early = int(dates.searchsorted(filings[11].filed))
    event = int(dates.searchsorted(filings[12].filed))
    assert codes[event] == 2
    assert np.isnan(original[early, 0])  # only seven earlier seasonal differences
    # For income = 100 + i**2, the seasonal difference is 8*i - 16.
    assert original[event, 0] == pytest.approx((8 * 12 - 16) / np.std(np.arange(4, 12) * 8 - 16, ddof=1))
    amendment_day = iso("2016-06-10")
    fact = next(f for f in facts if f.end == iso("2015-03-31") and f.concept == "income")
    amendment = XbrlFact(fact.concept, fact.start, fact.end, amendment_day, "0000000042-16-900000", 0, fact.value + 123)
    revised, revision_codes = event_panel(dates, {CIK: [*facts, amendment]}, filings)
    pivot = dates.searchsorted(amendment_day.isoformat())
    assert revised[:pivot].tobytes() == original[:pivot].tobytes()
    assert revision_codes[pivot] == 0
    np.testing.assert_array_equal(revision_codes, codes)
    later = int(dates.searchsorted(filings[13].filed))
    assert revised[later, 0] != original[later, 0]  # history changes only for subsequent originals


def test_only_original_accession_can_supply_a_filing_event():
    facts, filings = _history()
    original = filings[12]
    # The amendment is not an original filing. It can update subsequent vintages but cannot
    # substitute for missing values in the original accession, even on the same filed date.
    changed = [
        XbrlFact(f.concept, f.start, f.end, f.filed, "0000000042-16-900001", f.priority, f.value)
        if f.accession == original.accession and f.concept == "income"
        else f
        for f in facts
    ]
    dates = np.array([original.filed, "2016-06-10", filings[13].filed])
    signal, counts = event_panel(dates, {CIK: changed}, filings)
    assert counts.tolist() == [2, 0, 2]
    assert np.isnan(signal[0, 0])
    assert np.isfinite(signal[0, 1])


def test_filing_day_car_is_known_only_before_the_next_open(torch):
    bars = torch.ones((5, 1, 4), dtype=torch.float64) * 100
    bars[1, 0, 3] = 110
    events = torch.full((5, 1, 4), torch.nan, dtype=bars.dtype)
    events[1, 0] = torch.tensor([2.0, 2.0, 0.01, 2.0])
    code = torch.zeros((5, 1), dtype=torch.uint8)
    code[1, 0] = 2
    impulses = filing_impulses(bars, events, code)
    assert torch.nonzero(impulses[2, :, 0]).ravel().tolist() == [1]
    bars[2, 0, 3] = 1_000
    torch.testing.assert_close(impulses, filing_impulses(bars, events, code), rtol=0, atol=0)
    bars[1, 0, 3] = 90
    assert filing_impulses(bars, events, code)[2, 1, 0] == 0
    bars[1, 0, 3] = 110
    code[1, 0] = 1
    assert filing_impulses(bars, events, code)[2, 1, 0] == 0
    assert filing_impulses(bars, events, code)[0, 1, 0] > 0


def test_filing_impulses_start_at_the_next_open_and_decay_exactly_over_horizon(torch):
    bars = np.full((6, 2, 4), 100.0)
    bars[1, 0, 3] = 105
    bars[:, 0, 1] = 106
    dates = np.array(["2023-12-20", "2023-12-21", "2023-12-22", "2023-12-26", "2023-12-27", "2023-12-28"])
    values = torch.full((6, 2, 4), torch.nan, dtype=torch.float64)
    values[1, 0] = torch.tensor([2.0, 1.0, 0.1, 2.0])
    codes = torch.zeros((6, 2), dtype=torch.uint8)
    codes[1, 0] = 2
    impulse = filing_impulses(tensor(bars, "cpu"), values, codes)[2]
    decayed = decay_events(impulse, 3)[:, 0]
    assert decayed.tolist() == pytest.approx([0, impulse[1, 0], impulse[1, 0] * 2 / 3, impulse[1, 0] / 3, 0, 0])
    targets = torch.stack([decayed, -decayed], dim=-1)[None] / 2
    panel = Panel(
        dates, np.array(["AAA", "BBB"]), np.array(["a", "a"]), bars, values.numpy(), codes.numpy(), np.zeros((6, 2))
    )
    replay = opening_batch(
        targets, target_changes(targets), *opening_inputs(panel, "cpu"), costs=(5,), opens=tensor(bars[..., 0], "cpu")
    )
    assert not replay.order_units[0, 0, :2].any()
    assert replay.order_units[0, 0, 2, 0] > 0


@pytest.mark.parametrize("already_held", [False, True])
def test_rtx_whole_book_waits_through_unquoted_open(torch, already_held):
    dates = np.array(
        ["2020-03-27", "2020-03-30", "2020-03-31", "2020-04-01", "2020-04-02", "2020-04-03", "2020-04-06", "2020-04-07"]
    )
    bars = np.full((len(dates), 2, 4), 100.0)
    bars[2:6, 0] = np.nan
    bars[6:, 0] = 115.0
    weights = np.zeros((len(dates), 2))
    weights[1:] = [0.30, -0.30] if not already_held else [-0.24, 0.24]
    weights[0] = [0.30, -0.30] if already_held else 0
    mask = np.array([already_held, True, False, False, False, False, False, False])
    cpu = OpeningReplay(dates, bars)
    with pytest.raises(ValueError, match="no quote at execution row 2"):
        cpu.run(weights, (5,), annual_borrow=BORROW, long_only=None, rebalance_mask=mask)
    path = cpu.run(
        weights,
        (5,),
        annual_borrow=BORROW,
        long_only=None,
        rebalance_mask=mask,
        defer_unquoted=True,
        record_order_units=True,
    )
    args = [tensor(x, "cpu") for x in (cpu.quoted, cpu.overnight, cpu.intraday, cpu.days)]
    replay = opening_batch(
        tensor(weights[None], "cpu"), tensor(mask[None], "cpu"), *args, costs=(5,), opens=tensor(cpu.opens, "cpu")
    )
    assert replay.deferred[0].tolist() == [False, False, True, True, True, True, False, False]
    assert not replay.order_units[0, 0, 2:6].any()
    assert replay.order_units[0, 0, 6, 0] != 0
    np.testing.assert_allclose(replay.order_units[0].numpy(), path.order_units, rtol=0, atol=PARITY_ATOL)
    np.testing.assert_allclose(replay.returns[0].numpy(), path.returns, rtol=0, atol=PARITY_ATOL)


def _portfolio():
    rng = np.random.default_rng(710)
    sessions, names = 100, 32
    dates = (np.datetime64("2023-06-01") + np.arange(sessions)).astype(str)
    close = 100 * np.exp(rng.normal(0, 0.016, size=(sessions, names)).cumsum(axis=0))
    op = close * np.exp(rng.normal(0, 0.01, size=close.shape))
    bars = np.stack([op, np.maximum(op, close) * 1.01, np.minimum(op, close) * 0.99, close], axis=-1)
    events = np.full((sessions, names, 4), np.nan)
    codes = np.zeros((sessions, names), dtype=np.uint8)
    for t in (25, 36, 48, 60, 72, 84, 96):
        direction = np.sign(close[t] / close[t - 1] - 1)
        events[t] = direction[:, None] * rng.uniform(0.7, 1.3, (names, 4))
        codes[t] = 2
    return Panel(
        dates,
        np.array([f"X{i}" for i in range(names)]),
        np.repeat(["a", "b"], names // 2),
        bars,
        events,
        codes,
        np.zeros((sessions, 2)),
    )


def test_future_prices_and_new_facts_do_not_change_any_pre_open_order_bits(torch):
    from dataclasses import replace

    panel = _portfolio()
    pivot = 50
    changed = panel.bars.copy()
    changed[pivot, :, 3] = changed[pivot, :, 1]
    changed[pivot + 1 :] *= 1.1
    events = panel.events.copy()
    events[pivot:] *= -1
    shocked = replace(panel, bars=changed, events=events)

    def replay(view):
        targets, *_ = build(view, "cpu", (PRIMARY,))
        mask = target_changes(targets)
        result = opening_batch(
            targets, mask, *opening_inputs(view, "cpu"), costs=(5,), opens=tensor(view.bars[..., 0], "cpu")
        )
        return targets.numpy(), mask.numpy(), result.order_units.numpy(), result.returns.numpy()

    aims, mask, orders, returns = replay(panel)
    alt_aims, alt_mask, alt_orders, alt_returns = replay(shocked)
    assert (orders[:, :, pivot] != 0).any()
    assert aims[:, :pivot].tobytes() == alt_aims[:, :pivot].tobytes()
    assert mask[:, :pivot].tobytes() == alt_mask[:, :pivot].tobytes()
    assert orders[:, :, : pivot + 1].tobytes() == alt_orders[:, :, : pivot + 1].tobytes()
    assert returns[:, :, pivot:].tobytes() != alt_returns[:, :, pivot:].tobytes()


def test_batched_risk_weights_and_cpu_replay(torch):
    panel = _portfolio()
    targets, _, sigma, *_ = build(panel, "cpu")
    _, sectors = membership(panel.sectors, "cpu")
    assert (targets != 0).any()
    torch.testing.assert_close(targets @ sectors, torch.zeros_like(targets @ sectors), rtol=0, atol=1e-12)
    assert (targets.abs().sum(-1) <= 1 + 1e-12).all()
    var = (targets * sigma.nan_to_num()).square()
    assert (var.amax(-1) <= 0.10 * var.sum(-1) + 1e-15).all()
    masks = target_changes(targets)
    batch = opening_batch(targets, masks, *opening_inputs(panel, "cpu"))
    opening = OpeningReplay(panel.dates, panel.bars)
    for t, m, r in zip(targets.numpy(), masks.numpy(), batch.returns.numpy(), strict=True):
        expected = opening.run(t, FEES, annual_borrow=BORROW, long_only=None, rebalance_mask=m, defer_unquoted=True)
        np.testing.assert_allclose(r, expected.returns, rtol=0, atol=PARITY_ATOL)


def test_hard_risk_cap_takes_priority_over_equal_sector_budgets(torch):
    # Sector A has only a volatile pair. Shrinking every sector alongside A
    # would leave the variance shares unchanged and incorrectly force cash.
    sectors = np.array(["a"] * 2 + ["b"] * 12)
    _, members = membership(sectors, "cpu")
    sigma = tensor(np.array([[0.50] * 2 + [0.20] * 12]), "cpu")
    decayed = tensor(np.array([[[1.0, -1.0] * 7]]), "cpu")
    weights = risk_weights(decayed, sigma, members, torch.tensor(True))
    assert weights[0, 0, 2:].abs().sum() > weights[0, 0, :2].abs().sum() > 0
    risk = (weights * sigma).square()
    assert risk.max() <= 0.10 * risk.sum()


def test_cash_only_folds_have_no_sharpe_or_complete_family_pbo(torch):
    returns = np.random.default_rng(14).normal(0, 0.01, (len(FEES), len(TRIAL_NAMES), 126))
    returns[:, 0, :63] = 0
    splits = generate_cpcv_splits(126, k_test_groups=3, purge_sessions=4, embargo_sessions=2)
    result = cpcv(tensor(returns, "cpu"), splits)
    assert result["splits"] == 20
    cost = result["by_cost"]["5"]
    assert cost["pbo"] is None
    assert 0 < cost["complete_split_count"] < 20
    assert cost["trials"][TRIAL_NAMES[0]]["test_sharpe"][0] is None
    assert cost["trials"][TRIAL_NAMES[0]]["dsr"] is not None


def test_stationary_bootstrap_preserves_blocks_and_compares_paired_dates(torch):
    resampled = stationary_indices(300, 30, repetitions=30)
    assert np.array_equal(resampled, stationary_indices(300, 30, repetitions=30))
    assert not np.array_equal(resampled, stationary_indices(300, 31, repetitions=30))
    assert ((resampled >= 0) & (resampled < 300)).all()
    assert 0.90 < (np.diff(resampled, axis=1) % 300 == 1).mean() < 0.99

    baseline = torch.linspace(-0.01, 0.02, 300, dtype=torch.float64)
    losing = stationary_bootstrap(baseline - 0.001, baseline, repetitions=30)
    assert set(losing["by_seed"]) == {"30", "31", "32"}
    for seed, result in losing["by_seed"].items():
        sample = stationary_indices(300, int(seed), repetitions=30)
        b = baseline.numpy()[sample]
        expected = (np.log1p(b - 0.00025) - np.log1p(b)).mean(axis=1) * 252 * 10_000
        assert result["annual_log_lift_bp_95pct"] == pytest.approx(np.quantile(expected, [0.025, 0.975]))
        assert result["fraction_nonpositive_lift"] == 1


def test_gpu_cpu_parity_and_fill_schedule(torch, monkeypatch):
    if not torch.cuda.is_available():
        pytest.skip("requires CUDA; the full parity test runs on the owned Colab runtime")
    monkeypatch.setenv("CUBLAS_WORKSPACE_CONFIG", ":4096:8")
    panel = _portfolio()
    panel.bars[51, 0] = np.nan

    def score(device):
        targets, *_ = build(panel, device)
        mask = target_changes(targets)
        result = opening_batch(targets, mask, *opening_inputs(panel, device))
        return targets.cpu(), mask.cpu(), result.returns.cpu(), result.filled.cpu(), result.deferred.cpu()

    for gpu, cpu in zip(score("cuda"), score("cpu"), strict=True):
        torch.testing.assert_close(gpu, cpu, rtol=0, atol=0 if gpu.dtype == torch.bool else PARITY_ATOL)


@pytest.mark.parametrize("create_rejected", [False, True])
def test_colab_fallback_requires_rejection_before_any_upload(create_rejected, monkeypatch, tmp_path):
    attempts, calls, pauses = [], [], []

    async def bridge(workload, *, accelerator, pace_opaque_execute_errors):
        assert pace_opaque_execute_errors
        attempts.append(accelerator)
        if create_rejected and accelerator == "L4":
            raise ColabFailure("FAILED_PRECONDITION")

        async def upload(code):
            # 180 KiB raw, approximately 240 KiB base64, not the gateway's 4 MiB ceiling.
            assert 240 * 1024 < len(code.encode()) < 256 * 1024
            calls.append(code)
            if len(calls) == 7:
                raise ColabFailure("RESOURCE_EXHAUSTED")

        return await workload(upload)

    async def sleep(seconds):
        pauses.append((len(calls), seconds))

    monkeypatch.setattr(
        run_alpha30,
        "_bundle",
        lambda *_: Payload(
            b"x" * (CHUNK_BYTES * 7),
            "b" * 64,
            CUTOFF,
            3,
            chunk_bytes=CHUNK_BYTES,
            chunk_pause_every=6,
            chunk_pause_seconds=5,
        ),
    )
    monkeypatch.setattr(run_alpha30, "run_workload_on_bridge", bridge)
    monkeypatch.setattr(run_alpha30.asyncio, "sleep", sleep)
    output = tmp_path / "gpu-study.zip"
    with pytest.raises(ColabFailure, match="RESOURCE_EXHAUSTED"):
        asyncio.run(run_alpha30.run_colab(tmp_path / "panel", "a" * 64, output))
    assert attempts == (["L4", "T4"] if create_rejected else ["L4"])
    assert pauses == [(6, 5)]
    assert not output.exists()
