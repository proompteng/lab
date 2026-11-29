"""ALPHA-56 feature, vintage, CUDA allocation, and evidence-boundary regressions."""

import asyncio
import datetime as dt
import json
import zipfile

import numpy as np
import pytest

from bayn_research.data.alpha34_equities import SECTOR_COLUMNS, STOCKS
from bayn_research.data.alpha56 import qmj_snapshots
from bayn_research.experiments.alpha44_protocol import COSTS, FACTORS
from bayn_research.experiments.alpha56_formal import verify_result_zip
from bayn_research.experiments.alpha56_protocol import (
    ARMS,
    ETFS,
    LABELS,
    NEURAL_FEATURES,
    PRIMARY,
    PRIMARY_INDEX,
    RESULT_BYTES,
    REVIEW_START,
    SEEDS,
    WIDTH,
    read_phase_returns,
    registration,
    write_phases,
)
from bayn_research.experiments.run_alpha42 import allocate, eligible_specs
from bayn_research.experiments.run_alpha56 import ALPHA56
from bayn_research.kernels.xbrl_factor_ops import XbrlFact
from bayn_research.models.alpha42_features import CADENCE, RESIDUAL_NAMES, RISK_NAMES, TUG_NAMES, Panel
from bayn_research.models.alpha56_sleeve5 import (
    FACTOR_LEGS,
    QMJ_NAMES,
    WARMUP,
    macro_factor_beta,
    peer_lead,
    price_etf_shock,
    qmj_score,
    raw_signals,
)
from bayn_research.playground.colab_runner import ColabFailure
from bayn_research.playground.dev_pack import sha256_file
from bayn_research.validation.cpcv import generate_cpcv_splits

GPU_ORDER = (
    ("H100", "SHAPE_STANDARD"),
    ("G4", "SHAPE_STANDARD"),
    ("A100", "SHAPE_HIGHMEM"),
    ("A100", "SHAPE_STANDARD"),
    ("L4", "SHAPE_STANDARD"),
    ("T4", "SHAPE_HIGHMEM"),
    ("T4", "SHAPE_STANDARD"),
)
# ALPHA-54's preregistered features pinned at 920b90d362fc686f150263edc3b779d7ec8226cc.
ALPHA54_FEATURES = set(
    [
        "max5_21",
        "min5_21",
        "lottery_asym_21",
        "idio_skew_63",
        "idio_skew_126",
        "downside_semivol_ratio_63",
        "vol_of_vol_63",
        "idio_vol_compression_21_126",
        "beta_compression_63_252",
        "amihud_shock_21_126",
        "dvol_shock_21_126",
        "hl_range_ratio_21_126",
        "high_52w_dist",
        "low_52w_dist",
        "range_pos_252",
        "ret_252_skip21",
        "ret_126_skip21",
        "fip_252_skip21",
        "fip_126_skip21",
        "trend_tstat_126_skip21",
        "trend_tstat_252_skip21",
        "dd_from_63_high",
        "delta_gross_prof",
        "delta_roa",
        "delta_cfo_assets",
        "delta_accrual_quality",
        "sue_roa",
    ]
)


def gpu_specs():
    specs = [
        {"variant": "VARIANT_GPU", "accelerator": accelerator, "shape": shape}
        for accelerator, shape in reversed(GPU_ORDER)
    ]
    return {
        "runtimeSpecs": [
            {"eligible": True, "key": {"variant": "VARIANT_CPU", "accelerator": "NONE", "shape": "SHAPE_HIGHMEM"}},
            *({"eligible": True, "key": spec} for spec in specs),
            {"eligible": False, "key": {"variant": "VARIANT_GPU", "accelerator": "B200", "shape": "SHAPE_STANDARD"}},
            {"eligible": True, "key": specs[0]},
        ]
    }


def test_gpu_tiers_keep_h100_and_g4():
    got = eligible_specs(gpu_specs())
    assert [(spec["accelerator"], spec["shape"]) for spec in got] == list(GPU_ORDER)
    assert ALPHA56.rank_all_gpu_specs and ALPHA56.slot_wait_seconds == 75 and ALPHA56.max_wait_seconds == 3600


def test_shared_gpu_quota_retries_without_a_cycle_cap_and_cleans_up():
    active = set()
    waited = []
    requested = []
    sessions = set()

    async def call(name, args):
        if name == "list_runtimes":
            return {"runtimes": [{"name": runtime} for runtime in active]}
        if name == "list_runtime_specs":
            return gpu_specs()
        if name == "create_runtime":
            requested.append(args["runtime"]["runtimeSpec"]["accelerator"])
            if len(requested) <= 4:
                raise ColabFailure("colab_runtime_limit_reached")
            # Retry the first tier, then fall through to a definite G4 allocation.
            if requested[-1] == "H100":
                raise ColabFailure("FAILED_PRECONDITION")
            runtime = f"runtimes/{args['runtimeId']}"
            active.add(runtime)
            return {"name": runtime}
        if name == "create_session":
            session = f"{args['parent']}/sessions/{args['sessionId']}"
            sessions.add(session)
            return {"name": session}
        if name == "delete_session":
            sessions.remove(args["name"])
            return {}
        if name == "delete_runtime":
            active.remove(args["name"])
            return {}
        raise AssertionError(f"unexpected tool: {name}")

    async def sleep(seconds):
        waited.append(seconds)

    async def workload(_):
        assert len(active) == len(sessions) == 1
        return {"workload": "completed"}

    result = asyncio.run(
        allocate(workload, call, sleep=sleep, courtesy_seconds=ALPHA56.slot_wait_seconds, max_wait_seconds=3600)
    )
    assert requested == ["H100"] * 5 + ["G4"]
    assert waited.count(75) == 4
    assert result["workload"] == "completed"
    assert result["runtime_spec"]["accelerator"] == "G4"
    assert result["runtimes_after_cleanup"] == [] and not active and not sessions


def test_cancel_during_allocation_waits_for_and_deletes_the_owned_lease():
    async def exercise():
        started, finish = asyncio.Event(), asyncio.Event()
        active = set()
        deleted = []

        async def call(name, args):
            if name == "list_runtimes":
                return {"runtimes": [{"name": runtime} for runtime in active]}
            if name == "list_runtime_specs":
                return gpu_specs()
            if name == "create_runtime":
                started.set()
                await finish.wait()
                runtime = f"runtimes/{args['runtimeId']}"
                active.add(runtime)
                return {"name": runtime}
            if name == "delete_runtime":
                active.remove(args["name"])
                deleted.append(args["name"])
                return {}
            raise AssertionError(f"unexpected tool: {name}")

        async def workload(_):
            pytest.fail("cancelled allocation must not launch a workload")

        task = asyncio.create_task(allocate(workload, call, courtesy_seconds=75, max_wait_seconds=3600))
        await started.wait()
        task.cancel()
        finish.set()
        with pytest.raises(asyncio.CancelledError):
            await task
        assert len(deleted) == 1 and not active

    asyncio.run(exercise())


def test_preregistered_grid_and_raw_features_are_disjoint():
    protocol = registration()
    assert json.loads(ALPHA56.registration_path.read_bytes()) == protocol
    assert len(ARMS) == len(set(ARMS)) == 12
    assert LABELS[PRIMARY_INDEX] == PRIMARY == "leadlag_macro_qmj:K4"
    assert protocol["book"]["conviction_exponent"] == 2
    assert protocol["book"]["tranche_depths"] == [1, 4]
    assert protocol["training"]["hidden_width"] == WIDTH == 16
    assert protocol["training"]["seeds"] == list(SEEDS) == list(range(5))
    assert not protocol["training"]["include_risk"]
    assert set(x for legs in FACTOR_LEGS for x in legs) <= set(ETFS)
    assert len(ETFS) == len(set(ETFS)) == 23 and len(STOCKS) == 138
    lead, macro = NEURAL_FEATURES.values()
    features = set(lead + macro + QMJ_NAMES)
    assert len(features) == 26
    assert features.isdisjoint((*RESIDUAL_NAMES, *TUG_NAMES, *RISK_NAMES, *FACTORS))
    assert features.isdisjoint(ALPHA54_FEATURES)


def test_peer_leaders_exclude_focal_stock_before_ranking():
    sector = SECTOR_COLUMNS["XLB"]
    assert len(sector) == 7
    dvol = np.zeros((1, len(STOCKS)))
    dvol[0, sector] = [70, 60, 50, 40, 30, 20, 10]
    ret = np.zeros_like(dvol)
    ret[0, sector] = [0.70, 0.60, 0.50, 0.40, 0.30, 0.20, 0.10]
    peer = peer_lead(dvol, ret)
    assert peer[0, sector[0]] == pytest.approx((0.60 + 0.50) / 2 - 0.70)
    assert peer[0, sector[-1]] == pytest.approx((0.70 + 0.60) / 2 - 0.10)
    ret[0, sector[0]] += 1
    assert peer_lead(dvol, ret)[0, sector[0]] == pytest.approx(peer[0, sector[0]] - 1)


def test_macro_beta_and_drift_use_lagged_sensitivities_and_a_joint_r2():
    rng = np.random.default_rng(12)
    daily = rng.normal(0, 0.01, (200, len(ETFS)))
    etfs = 100 * np.cumprod(1 + daily, axis=0)
    actual = etfs[1:] / etfs[:-1] - 1
    values = {symbol: actual[:, i] for i, symbol in enumerate(ETFS)}
    factors = np.column_stack([values[leg[0]] - (0 if len(leg) == 1 else values[leg[1]]) for leg in FACTOR_LEGS])
    residual = np.r_[np.nan, factors[:, 0] * 0.8 - 0.3 * factors[:, 1] + 0.2 * factors[:, 4]][:, None]
    close = np.linspace(100, 250, len(etfs))[:, None]
    observed = macro_factor_beta(close, etfs, ETFS, residual)
    t = 159

    def slope(factor, asof, window):
        x = factors[asof - window : asof, factor]
        y = residual[asof - window + 1 : asof + 1, 0]
        return np.linalg.lstsq(np.column_stack((np.ones_like(x), x)), y, rcond=None)[0][1]

    expected = np.array(
        [
            slope(0, t, 63),
            slope(0, t, 126),
            *(slope(i, t, 63) for i in range(1, len(FACTOR_LEGS))),
            sum(slope(i, t - 21, 63) * factors[t - 21 : t, i].sum() for i in range(len(FACTOR_LEGS)))
            - (close[t, 0] / close[t - 21, 0] - 1),
            1.0,
        ]
    )
    np.testing.assert_allclose(observed[t, 0], expected, atol=1e-11, rtol=0)


def market_bars(rng, sessions, assets):
    close = 50 * np.exp(rng.normal(0, 0.02, (sessions, assets)).cumsum(axis=0))
    return np.stack(
        (0.99 * close, 1.02 * close, 0.98 * close, close, rng.uniform(1e5, 1e7, close.shape), 1.001 * close), axis=-1
    )


def test_future_stock_and_etf_shocks_leave_feature_prefix_bitwise_equal():
    rng = np.random.default_rng(56)
    panel = Panel(
        np.array([]), market_bars(rng, 340, len(STOCKS)), ETFS, market_bars(rng, 340, len(ETFS)), np.array([])
    )
    pivot = WARMUP + 30
    base = raw_signals(panel.stocks, panel.etfs, ETFS)
    shocked = price_etf_shock(panel, pivot)
    probes = (
        (shocked.stocks, shocked.etfs),
        (shocked.stocks, panel.etfs),
        (panel.stocks, shocked.etfs),
    )
    for stocks, etfs in probes:
        changed = raw_signals(stocks, etfs, ETFS)
        for x, y in zip(base, changed, strict=True):
            assert x[:pivot].tobytes() == y[:pivot].tobytes()
        assert not np.array_equal(base[1][pivot:], changed[1][pivot:], equal_nan=True)
    assert np.isnan(base[0][:WARMUP]).all() and np.isnan(base[1][:WARMUP]).all()
    assert all(np.isfinite(x[pivot:]).any(axis=(0, 1)).all() for x in base[:2])


def test_qmj_uses_original_filings_and_preserves_prefix_bits():
    days = np.arange("2019-01-01", "2022-02-01", dtype="datetime64[D]")
    sessions = days[np.is_busday(days)].astype(str)
    ends = [
        dt.date.fromisoformat(str(d))
        for d in np.arange("2019-04", "2022-01", 3, dtype="datetime64[M]").astype("datetime64[D]")
        - np.timedelta64(1, "D")
    ]
    cik = "0000000056"
    facts = []
    for i, end in enumerate(ends):
        filed = end + dt.timedelta(days=25)
        accession = f"{cik}-{filed.year % 100:02d}-{i:06d}"
        for kind, value in (("assets", 100 + i), ("income", 2 + i / 5), ("revenue", 20), ("gross", 10), ("cash", 3)):
            start = None if kind == "assets" else end - dt.timedelta(days=89)
            facts.append(XbrlFact(kind, start, end, filed, accession, 0, value))
    anchor = ends[8]
    first_filed = anchor + dt.timedelta(days=25)
    mid = int(np.searchsorted(sessions, first_filed.isoformat(), side="right"))
    base = qmj_snapshots(sessions, {cik: facts}, first_filed)
    shocked = qmj_snapshots(sessions, {cik: facts}, first_filed, shock=2.0)
    assert base[: mid + 1].tobytes() == shocked[: mid + 1].tobytes()
    assert np.isfinite(base[mid + 1]).all()
    assert base[mid + 1, 0] == pytest.approx(-np.log(108 / 104))
    assert base[mid + 1, 3] == pytest.approx(0.5)
    assert shocked[mid + 1, 3] == pytest.approx(0.25)
    revised = XbrlFact(
        "gross",
        anchor - dt.timedelta(days=89),
        anchor,
        first_filed + dt.timedelta(days=10),
        f"{cik}-21-100010",
        0,
        999.0,
    )
    again = qmj_snapshots(sessions, {cik: (*facts, revised)}, first_filed)
    assert base.tobytes() == again.tobytes()


def test_qmj_equal_weights_only_observed_components():
    snaps = np.array([[[1.0, np.nan], [2.0, 3.0], [3.0, 9.0], [10.0, 20.0]]])
    score = qmj_score(snaps, np.array([[True, True, True, False]]))
    np.testing.assert_allclose(score, [[-np.sqrt(1.5), -0.5, (np.sqrt(1.5) + 1) / 2, 0.0]])


def test_lossless_compact_archive_covers_registered_grid(tmp_path):
    rng = np.random.default_rng(56)
    dates = np.arange("2016-01-01", "2030-01-01", dtype="datetime64[D]")[: 2012 - REVIEW_START].astype(str)
    review = (len(LABELS), len(COSTS), len(dates))
    daily = rng.normal(0, 0.002, size=(review[0], 1, review[2]))
    family = daily - rng.uniform(0, 5e-6, size=review) * np.asarray(COSTS)[None, :, None]
    arrays = {"family": family * 1.1, "phase_pooled_family": family}
    shape = (len(LABELS), CADENCE, len(COSTS))
    arrays.update(
        phase_full_fills=rng.integers(120, 135, shape),
        phase_full_turnover=rng.normal(7, 0.5, shape),
        phase_full_sharpe=rng.normal(0, 1, shape),
    )
    for split in generate_cpcv_splits(len(dates), 6, 3, 20, 5):
        for mode in ("train", "test"):
            key = f"fold_{split.split_id}_{mode}"
            arrays[key] = rng.normal(0.3, 1.1, (len(LABELS), CADENCE, 2))
            arrays[f"{key}_fills"] = rng.integers(60, 75, (len(LABELS), CADENCE, 2))
    write_phases(tmp_path / "phases.npz", dates, arrays)
    with np.load(tmp_path / "phases.npz", allow_pickle=False) as paths:
        got = tuple(read_phase_returns(paths))
        expected = (
            family[:, COSTS.index(0)],
            arrays["family"][PRIMARY_INDEX],
            family[PRIMARY_INDEX],
        )
        assert all(a.tobytes() == b.tobytes() for a, b in zip(got, expected, strict=True))
        assert all(np.array_equal(paths[k], v) for k, v in arrays.items() if k not in {"family", "phase_pooled_family"})
    for name in ALPHA56.outputs:
        if name != "phases.npz":
            (tmp_path / name).write_bytes(rng.bytes(30_000 if name == "checkpoint.npz" else 5000))
    path = tmp_path / "result.zip"
    with zipfile.ZipFile(path, "w", compression=ALPHA56.result_compression) as bundle:
        for name in ALPHA56.outputs:
            bundle.write(tmp_path / name, name)
    verify_result_zip(tmp_path, {"result_bytes": path.stat().st_size, "result_sha256": sha256_file(path)})
    assert path.stat().st_size <= RESULT_BYTES
    path.write_bytes(b"\0" * (RESULT_BYTES + 1))
    with pytest.raises(ValueError, match="compressed"):
        verify_result_zip(tmp_path, {"result_bytes": path.stat().st_size, "result_sha256": sha256_file(path)})
