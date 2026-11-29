from __future__ import annotations

import asyncio
import datetime as dt

import numpy as np
import pytest

from bayn_research.experiments.alpha26_eval import FIELDS, Panel, audit_orders, load_panel, replay
from bayn_research.kernels.xbrl_factor_ops import (
    CAP,
    FACTORS,
    XbrlFact,
    align_factors,
    iso,
    net_log_growth_lift,
    parse_company_facts,
    sector_ranks,
)
from bayn_research.models.xbrl_multifactor_gpu import (
    EMBARGO,
    MODELS,
    PURGE,
    REBALANCE,
    Multifactor,
    calibration_schedule,
)
from bayn_research.playground.colab_runner import ColabFailure, run_workload
from bayn_research.playground.dev_pack import sha256_file
from bayn_research.validation.cpcv import generate_cpcv_splits
from bayn_research.validation.portfolio import OpeningReplay

CIK = "0000320193"
ACC = f"{CIK}-23-000001"


def fact(concept, end, filed, value, *, start=None, accession=ACC, priority=0):
    return XbrlFact(concept, iso(start) if start else None, iso(end), iso(filed), accession, priority, value)


def test_company_facts_gate_before_economic_fields_and_one_full_session():
    payload = {
        "cik": int(CIK),
        "facts": {
            "us-gaap": {
                "Assets": {
                    "units": {
                        "USD": [
                            {"end": "2023-09-30", "filed": "2023-11-03", "val": 100, "accn": ACC, "form": "10-Q"},
                            # A sealed vintage may restate a development period. The filter must not read its value.
                            {"filed": "2024-01-02", "form": "10-Q/A"},
                        ]
                    }
                },
                "Liabilities": {
                    "units": {
                        "USD": [
                            {"end": "2023-09-30", "filed": "2023-11-03", "val": 20, "accn": ACC, "form": "10-Q"},
                            {
                                "end": "2023-09-30",
                                "filed": "2023-11-06",
                                "val": 70,
                                "accn": ACC[:-1] + "2",
                                "form": "10-Q/A",
                            },
                        ]
                    }
                },
            }
        },
    }
    facts = parse_company_facts(payload, CIK)
    assert len(facts) == 3
    dates = ["2023-11-03", "2023-11-06", "2023-11-07", "2023-11-08", "2023-12-29"]
    column = FACTORS.index("low_leverage")
    actual = align_factors(dates, {CIK: facts})[:, column]
    np.testing.assert_equal(actual, [np.nan, np.nan, -0.2, -0.7, -0.7])
    # A later amendment cannot rewrite an earlier decision.
    original = align_factors(dates, {CIK: tuple(f for f in facts if f.filed == iso("2023-11-03"))})
    assert actual[:3].tobytes() == original[:3, column].tobytes()
    with pytest.raises(ValueError, match="CIK mismatch"):
        parse_company_facts(payload, "0000000001")
    with pytest.raises(ValueError, match="development-only"):
        align_factors([*dates, "2024-01-02"], {CIK: facts})


def test_conflicting_same_day_vintages_and_other_entities_do_not_fill_missing():
    dates = ["2023-11-03", "2023-11-06", "2023-11-07"]
    end, filed = "2023-09-30", "2023-11-03"
    rows = [
        fact("assets", end, filed, 100),
        fact("liabilities", end, filed, 20),
        fact("liabilities", end, filed, 30, accession=ACC[:-1] + "2"),
    ]
    backup = [fact("assets", end, filed, 200), fact("liabilities", end, filed, 50)]
    features = align_factors(dates, {CIK: rows, "0000000001": backup})
    assert np.isnan(features[-1, FACTORS.index("low_leverage")])


def test_seasonal_surprises_and_four_quarters_of_ytd_cash_flows():
    income = 100 + np.arange(16) ** 2
    revenue = 300 + np.arange(16) ** 3
    cash = income + 5
    filings = []
    for j in range(16):
        year, quarter = 2019 + j // 4, j % 4
        start, end = (("01-01", "03-31"), ("04-01", "06-30"), ("07-01", "09-30"), ("10-01", "12-31"))[quarter]
        period = f"{year}-{end}"
        filed = (iso(period) + dt.timedelta(days=25)).isoformat()
        filings.extend(
            [
                fact("assets", period, filed, 1000),
                fact("income", period, filed, float(income[j]), start=f"{year}-{start}"),
                fact("revenue", period, filed, float(revenue[j]), start=f"{year}-{start}"),
                fact("cash", period, filed, float(cash[j - quarter : j + 1].sum()), start=f"{year}-01-01"),
            ]
        )
    days = np.arange("2023-01-02", "2023-02-02", dtype="datetime64[D]")
    row = align_factors(days[np.is_busday(days)].astype(str), {CIK: filings})[-1]
    for col, values in (("sue", income), ("surge", revenue), ("cash_flow_surprise", cash)):
        seasonal = values[4:] - values[:-4]
        assert row[FACTORS.index(col)] == pytest.approx(seasonal[-1] / seasonal[-9:-1].std(ddof=1))
    # NI - CFO = -20 over the four quarters, not minus a sum of cumulative YTD values.
    assert row[FACTORS.index("low_operating_accruals")] == pytest.approx(0.02)


def test_sector_ranks_ties_and_insufficient_coverage():
    raw = np.array([1, 1, 4, np.nan, 7, 8, np.nan], dtype=float).reshape(1, -1, 1)
    sector = np.array(["A"] * 4 + ["B"] * 3)
    ranked = sector_ranks(raw, sector)
    np.testing.assert_equal(ranked.ravel(), [-0.5, -0.5, 1, np.nan, np.nan, np.nan, np.nan])


def test_packet_rejects_holdout_calendar_even_with_matching_digest(tmp_path):
    path = tmp_path / "packet.npz"
    dates = np.arange("2016-01-04", "2024-01-03", dtype="datetime64[D]")
    dates = np.r_[dates[:2011], dates[-1]].astype(str)
    np.savez(path, **{name: dates if name == "dates" else None for name in FIELDS})
    with pytest.raises(ValueError, match="ordered development calendar"):
        load_panel(path, sha256_file(path), "2023-12-29")
    with pytest.raises(ValueError, match="SHA-256 mismatch"):
        load_panel(path, "0" * 64, "2023-12-29")


def test_all_20_purged_folds_only_admit_mature_uninterrupted_labels():
    splits = generate_cpcv_splits(2012, k_test_groups=3, purge_sessions=PURGE, embargo_sessions=EMBARGO)
    assert len(splits) == 20
    for split in splits:
        train = np.zeros(2012, dtype=bool)
        train[split.train_indices] = True
        schedule = calibration_schedule(train)
        assert schedule.valid.any()
        for toward, rows, valid in zip(schedule.refit, schedule.rows, schedule.valid, strict=True):
            for signal in schedule.signal[rows[valid]]:
                exit_at = signal + REBALANCE + 1
                assert exit_at <= toward
                assert train[signal : exit_at + 1].all()


def test_defer_unquoted_preserves_old_book_and_executes_whole_pending_target():
    dates = np.array(["2023-01-03", "2023-01-04", "2023-01-05", "2023-01-06", "2023-01-09"])
    bars = np.ones((5, 2, 4)) * 100
    bars[2, 1] = np.nan
    weights = np.array([[0.4, -0.4], [-0.4, 0.4], [0, 0], [0, 0], [0, 0]])
    mask = np.array([True, True, False, False, False])
    instance = OpeningReplay(dates, bars)
    kwargs = dict(long_only=None, annual_borrow=0.005, rebalance_mask=mask, record_order_units=True)
    with pytest.raises(ValueError, match="no quote at execution row 2"):
        instance.run(weights, (5,), **kwargs)
    result = instance.run(weights, (5,), defer_unquoted=True, **kwargs)
    assert result.stale_holding_days.tolist() == [[False, False, True, False, False]]
    assert list(result.order_units[0, 2]) == [0.0, 0.0]
    assert result.order_units[0, 3, 0] < 0 < result.order_units[0, 3, 1]
    assert result.borrow[0, 2] > 0 and result.borrow[0, 3] > 0


def test_colab_retries_a_throttled_execute_with_the_same_id_then_cleans_up():
    calls, delays, executions = [], [], []
    names = []
    spec = {"accelerator": "L4", "shape": "SHAPE_STANDARD", "variant": "VARIANT_GPU"}

    async def call(method, args):
        calls.append(method)
        if method == "list_runtimes":
            return {"runtimes": [{"name": name} for name in names]}
        if method == "list_runtime_specs":
            return {"runtimeSpecs": [{"eligible": True, "key": spec}]}
        if method == "create_runtime":
            names.append(f"runtimes/{args['runtimeId']}")
            return {"name": names[0]}
        if method == "create_session":
            return {"name": f"{names[0]}/sessions/bayn"}
        if method == "execute_code":
            executions.append(args)
            if len(executions) <= 3:
                raise ColabFailure("RATE_LIMITED")
            return {"stdout": "complete"}
        if method == "delete_runtime":
            names.clear()
        return {}

    async def sleep(seconds):
        delays.append(seconds)

    async def work(execute):
        return await execute("print('complete')")

    assert asyncio.run(run_workload(work, call, sleep=sleep)) == {
        "stdout": "complete",
        "accelerator": "L4",
        "lease_minutes": 30,
        "runtimes_after_cleanup": [],
    }
    assert delays == [15.0, 30.0, 60.0]
    assert len({execution["executionId"] for execution in executions}) == 1
    assert calls[-3:] == ["delete_session", "delete_runtime", "list_runtimes"]


def test_differentiable_objective_charges_opening_drift_and_borrow():
    torch = pytest.importorskip("torch")
    w = torch.tensor([[[0.4, -0.4], [0.3, -0.3]]], dtype=torch.float64, requires_grad=True)
    r = torch.tensor([[[0.10, -0.05], [-0.02, 0.04]]], dtype=w.dtype)
    b = torch.tensor([[0.02, -0.01]], dtype=w.dtype)
    days = torch.tensor([[29, 31]], dtype=w.dtype)
    fee, borrow = 0.0005, 0.005
    result = net_log_growth_lift(w, r, b, torch.ones((1, 1), dtype=w.dtype), days, fee=fee, borrow_rate=borrow)
    entry = 0.06 - fee * 0.8 - 0.4 * borrow * 29 / 365
    traded = abs(0.3 - 0.4 * 1.1 / 1.06) + abs(-0.3 + 0.4 * 0.95 / 1.06)
    next_period = -0.018 - fee * traded - 0.3 * borrow * 31 / 365
    expected = np.log1p(0.75 * b.numpy() + 0.25 * np.array([[entry, next_period]])) - np.log1p(b.numpy())
    np.testing.assert_allclose(result.detach().numpy(), expected, atol=1e-15)
    result.sum().backward()
    assert torch.isfinite(w.grad).all() and torch.count_nonzero(w.grad) == w.numel()


def test_torch_fit_is_active_capped_sector_neutral_and_pre_open_causal():
    torch = pytest.importorskip("torch")
    old_threads = torch.get_num_threads()
    torch.set_num_threads(2)
    try:
        rng = np.random.default_rng(26)
        n, a = 520, 16
        all_dates = np.arange("2021-01-01", "2023-12-29", dtype="datetime64[D]")
        dates = all_dates[np.is_busday(all_dates)][:n].astype(str)
        price = 100 * np.exp(rng.normal(0, 0.01, (n, a)).cumsum(0))
        bars = np.stack((price, price * 1.02, price * 0.98, price * 1.005), axis=-1)
        factors = rng.normal(size=(n, a, len(FACTORS)))
        sectors = np.repeat(np.array(["A", "B"]), a // 2)
        base = rng.normal(0, 0.005, (n, 2))
        panel = Panel(dates, np.asarray([f"S{i}" for i in range(a)]), sectors, bars, base, factors)
        model = Multifactor(dates, bars, factors, sectors, base, device="cpu")
        train = np.ones(n, dtype=bool)
        prior, _ = model.build("equal-families", train)
        references = {}
        for name in MODELS:
            w, events, state = model.build(name, train, keep_parameters=True)
            assert max(state["training_counts"]) >= 8
            assert not np.allclose(w[300:], prior[300:])
            assert np.max(np.abs(w)) <= CAP + 1e-12
            assert (np.abs(w).sum(axis=1) <= 1 + 1e-12).all()
            for sector in ("A", "B"):
                np.testing.assert_allclose(w[:, sectors == sector].sum(axis=1), 0, atol=1e-12)
            references[name] = (w, events, replay(panel, w, events, details=True))
        checks = audit_orders(panel, references, "cpu")
        assert len(checks) == 2 * len(MODELS)
        assert all(row["bitwise_equal"] and row["max_order_error"] == 0 for row in checks)
    finally:
        torch.set_num_threads(old_threads)
