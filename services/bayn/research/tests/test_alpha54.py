import asyncio
import datetime as dt
import json
import zipfile
from dataclasses import replace
from io import BytesIO

import numpy as np
import pytest

from bayn_research.data.alpha34_equities import SESSIONS, STOCKS
from bayn_research.data.alpha44 import quarters, snapshots
from bayn_research.experiments.alpha42_formal import _matches_accelerator, shadow_input
from bayn_research.experiments.alpha44_protocol import COSTS, FACTORS
from bayn_research.experiments.alpha54_protocol import (
    COMPACT_COSTS,
    LABELS,
    PRIMARY_INDEX,
    RESULT_BYTES,
    RETURN_MEMBERS,
    compact_arrays,
    read_phase_returns,
    registration,
    write_phases,
)
from bayn_research.experiments.run_alpha42 import allocate, eligible_specs
from bayn_research.experiments.run_alpha54 import ALPHA54
from bayn_research.kernels.xbrl_factor_ops import XbrlFact
from bayn_research.models.alpha42_features import RESIDUAL_NAMES, RISK_NAMES, TUG_NAMES
from bayn_research.models.alpha42_features import WARMUP as REVIEW_START
from bayn_research.models.alpha54_sleeve4 import (
    ANCHOR_NAMES,
    DELTA_NAMES,
    TAIL_NAMES,
    WARMUP,
    anchor_features,
    price_inputs,
    quarterly_deltas,
    tail_features,
)
from bayn_research.playground.colab_runner import ColabFailure


def test_registration_and_no_reused_predictor_columns():
    spec = json.loads(ALPHA54.registration_path.read_bytes())
    assert spec == registration()
    expected = (*TAIL_NAMES, *ANCHOR_NAMES, *DELTA_NAMES)
    assert len(set(expected)) == len(expected) == 27
    assert not set(expected).intersection((*RISK_NAMES, *RESIDUAL_NAMES, *TUG_NAMES, *FACTORS))
    assert spec["primary"] == LABELS[PRIMARY_INDEX] == "tail_anchor_xbrl_delta:K4"
    assert len(set(LABELS)) == 12
    assert spec["training"]["seeds"] == list(range(5))
    assert spec["training"]["hidden_width"] == 16
    assert WARMUP == 252 and spec["cpcv"]["warmup_sessions"] == REVIEW_START
    assert spec["source"]["crypto"] == spec["source"]["sealed_looks"] == 0
    assert len(spec["source"]["us_listed_etfs"]) == 23


def test_price_features_use_exact_extrema_and_skip_month():
    daily = np.sin(np.arange(300) * 0.71)[:, None] * 0.02
    close = (100 + np.arange(300))[:, None].astype(float)
    residual = daily + 0.002
    high, low = close + 2, close - 3
    tail = dict(zip(TAIL_NAMES, tail_features(high, low, close, close, daily, residual, residual), strict=True))
    last = np.sort(daily[-21:, 0])
    assert tail["max5_21"][-1, 0] == pytest.approx(last[-5:].mean() / last.std())
    assert tail["min5_21"][-1, 0] == pytest.approx(last[:5].mean() / last.std())
    ratio = np.linalg.norm(np.minimum(residual[-63:], 0)) / np.linalg.norm(residual[-63:])
    assert tail["downside_semivol_ratio_63"][-1, 0] == pytest.approx(ratio)
    anchor = dict(zip(ANCHOR_NAMES, anchor_features(high, low, close, residual), strict=True))
    assert anchor["high_52w_dist"][-1, 0] == pytest.approx(close[-1, 0] / high[-1, 0] - 1)
    assert anchor["low_52w_dist"][-1, 0] == pytest.approx(close[-1, 0] / low[-252, 0] - 1)
    for horizon in (126, 252):
        skipped = residual[-horizon - 1 : -21, 0]
        assert anchor[f"ret_{horizon}_skip21"][-1, 0] == pytest.approx(skipped.sum())
        assert anchor[f"fip_{horizon}_skip21"][-1, 0] == pytest.approx(
            -np.sign(skipped.sum()) * np.sign(skipped).mean()
        )
        assert anchor[f"trend_tstat_{horizon}_skip21"][-1, 0] == pytest.approx(
            skipped.mean() / (skipped.std() / np.sqrt(horizon - 21) + 1e-12)
        )


def test_future_price_and_spy_bars_do_not_change_any_prefix_bytes():
    g = np.random.default_rng(54)
    n = 450
    stock = 100 * np.exp(np.cumsum(g.normal(0, 0.013, size=(n, len(STOCKS))), axis=0))
    spy = 100 * np.exp(np.cumsum(g.normal(0, 0.008, size=n)))

    def bars(close):
        return np.stack((close, close * 1.03, close * 0.97, close, np.full_like(close, 1e6), close), axis=-1)

    cut = 390
    prices, market = bars(stock), bars(spy)
    altered = prices.copy()
    altered[cut:, :5, :4] *= 2
    changed_market = market.copy()
    changed_market[cut:, :4] *= 0.9
    before = price_inputs(prices, market)
    after = price_inputs(altered, changed_market)
    assert before.stocks.shape == (n, len(STOCKS), len(TAIL_NAMES) + len(ANCHOR_NAMES))
    assert not before.available[:WARMUP].any() and before.available[WARMUP:].any()
    assert before.macro.shape == (n, 0)
    for attr in ("stocks", "basis", "available", "risk_history", "diagonal_vol"):
        assert getattr(before, attr)[:cut].tobytes() == getattr(after, attr)[:cut].tobytes()
    assert not np.array_equal(before.stocks[cut:], after.stocks[cut:])


def test_original_vintage_filing_shock_waits_one_full_session():
    end = dt.date(2018, 1, 1)
    records, book = [], {key: {} for key in ("assets", "income", "cash", "gross", "revenue", "cost")}
    for i in range(20):
        day = end + dt.timedelta(days=91 * i)
        period_start = day - dt.timedelta(days=90)
        filed = day + dt.timedelta(days=20)
        for concept, value in zip(("assets", "income", "cash", "gross"), (100, i**2, i**2 + i, 3 * i), strict=True):
            start = None if concept == "assets" else period_start
            records.append(XbrlFact(concept, start, day, filed, f"0000000000-21-{i:06d}", 0, float(value)))
            book[concept][day] = {start: (0, float(value))}
    delta = quarterly_deltas(book, day)
    assert delta[:4] == pytest.approx((0.12, 1.36, 1.4, 0.04))
    history = [((t**2 - (t - 4) ** 2) / 100) for t in range(4, 19)]
    assert delta[4] == pytest.approx(1.36 / np.std(history, ddof=1))
    assert delta[4] != pytest.approx(quarters(book, day)[4])

    dates = [(filed + dt.timedelta(days=i)).isoformat() for i in range(-2, 8)]
    entities = {"0000000000": records}
    base = snapshots(dates, entities, filed, 1, evaluate=quarterly_deltas)
    shocked = snapshots(dates, entities, filed, 2, evaluate=quarterly_deltas)
    assert base[:4].tobytes() == shocked[:4].tobytes()
    assert not np.array_equal(base[4:], shocked[4:], equal_nan=True)
    revised = replace(records[-3], value=999.0, filed=filed + dt.timedelta(days=4))
    original = snapshots(dates, {"0000000000": [*records, revised]}, filed, 1, evaluate=quarterly_deltas)
    assert np.array_equal(original, base, equal_nan=True)


def test_rank_and_wait_keep_h100_g4_and_cleanup_owned_runtime():
    order = (
        ("H100", "STANDARD"),
        ("G4", "STANDARD"),
        ("A100", "HIGHMEM"),
        ("A100", "STANDARD"),
        ("L4", "STANDARD"),
        ("T4", "HIGHMEM"),
        ("T4", "STANDARD"),
    )
    specs = [{"accelerator": gpu, "shape": f"SHAPE_{shape}", "variant": "VARIANT_GPU"} for gpu, shape in order]
    cpu = {"accelerator": "NONE", "shape": "SHAPE_HIGHMEM", "variant": "VARIANT_CPU"}
    inventory = {"runtimeSpecs": [{"eligible": True, "key": v} for v in (cpu, *reversed(specs))]}
    assert eligible_specs(inventory) == specs
    assert _matches_accelerator("G4", "NVIDIA RTX PRO 6000 Blackwell Server Edition")
    assert ALPHA54.rank_all_gpu_specs
    attempts, deadlines, cleanup = [], [], []
    active = []

    async def call(name, args):
        if name == "list_runtimes":
            return {"runtimes": [{"name": v} for v in active]}
        if name == "list_runtime_specs":
            return inventory
        if name == "create_runtime":
            attempts.append(args["runtime"]["runtimeSpec"])
            if len(attempts) <= 4:
                raise ColabFailure("colab_runtime_limit_reached")
            if len(attempts) == 5:
                raise ColabFailure("FAILED_PRECONDITION")
            active.append("runtimes/" + args["runtimeId"])
            return {"name": active[0]}
        if name == "create_session":
            return {"name": active[0] + "/sessions/bayn"}
        if name in {"delete_session", "delete_runtime"}:
            assert args["name"].startswith(active[0])
            cleanup.append(name)
            if name == "delete_runtime":
                active.clear()
            return {}
        raise AssertionError(name)

    async def sleep(seconds):
        deadlines.append(seconds)

    async def workload(_):
        return {"trained": True}

    receipt = asyncio.run(
        allocate(workload, call, sleep=sleep, courtesy_seconds=ALPHA54.slot_wait_seconds, max_wait_seconds=3600)
    )
    assert deadlines.count(75) == 4
    assert attempts == [specs[0]] * 5 + [specs[1]]
    assert receipt["runtime_spec"] == specs[1]
    assert receipt["runtimes_after_cleanup"] == active == []
    assert cleanup == ["delete_session", "delete_runtime"]


def test_compact_archive_keeps_return_vectors_and_fold_matrices_not_positions():
    t, a, phases = SESSIONS - REVIEW_START, len(LABELS), 10
    rng = np.random.default_rng(54)
    sample = rng.normal(0, 0.01, size=(a, len(COSTS), t))
    matrices = {
        "family": sample,
        "phase_pooled_family": rng.normal(0, 0.01, size=sample.shape),
        "phase_full_sharpe": rng.normal(size=(a, phases, len(COSTS))),
        "phase_full_turnover": rng.uniform(size=(a, phases, len(COSTS))),
        "phase_full_fills": np.full((a, phases, len(COSTS)), 145),
    }
    for side in ("train", "test"):
        matrices[f"phase_pooled_{side}_sharpe"] = rng.normal(size=(20, 2, a))
    for i in range(20):
        for side in ("train", "test"):
            matrices[f"fold_{i}_{side}"] = rng.normal(size=(a, phases, 2))
            matrices[f"fold_{i}_{side}_fills"] = np.full((a, phases, 2), 68)
    compact = compact_arrays(matrices)
    np.testing.assert_array_equal(compact["primary_phase_zero"], sample[PRIMARY_INDEX])
    np.testing.assert_array_equal(
        compact["phase_pooled_family"], matrices["phase_pooled_family"][:, [COSTS.index(bp) for bp in COMPACT_COSTS]]
    )
    assert "family" not in compact and len(compact) == len(matrices) + 1
    arrays, result = BytesIO(), BytesIO()
    write_phases(arrays, np.arange(t).astype(str), matrices)
    arrays.seek(0)
    with np.load(arrays, allow_pickle=False) as readback:
        decoded = dict(zip(RETURN_MEMBERS, read_phase_returns(readback), strict=True))
        for key, values in compact.items():
            actual = decoded[key] if key in decoded else readback[key]
            assert actual.tobytes() == values.tobytes()
    with zipfile.ZipFile(result, "w", compression=zipfile.ZIP_DEFLATED) as archive:
        archive.writestr("phases.npz", arrays.getvalue())
        archive.writestr("gpu.json", rng.bytes(20_000))
        archive.writestr("canonical.json", rng.bytes(8_000))
        archive.writestr("checkpoint.npz", rng.bytes(40_000))
    assert 0 < len(result.getvalue()) < RESULT_BYTES == ALPHA54.max_result_bytes


def test_four_shadow_sleeves_observe_same_calendar_and_limit_both_research_allocations():
    days = ["2023-12-28", "2023-12-29"]
    basis, carry = np.array([[0.01, -0.02], [0.01, -0.02]]), np.array([0.0, 1e-4])
    peer, candidate = np.array([0.0, 0.003]), np.array([0.0, 0.002])
    joint = shadow_input(days, basis, carry, candidate, experiment="ALPHA-54", additional=(("ALPHA-50", peer),))
    assert [s["sleeveId"] for s in joint["config"]["sleeves"]] == ["B0", "Macro V3", "ALPHA-54", "ALPHA-50"]
    assert [s["maxWeightMicros"] for s in joint["config"]["sleeves"][-2:]] == ["25000", "25000"]
    assert joint["config"]["aggregateExperimentCapMicros"] == "50000"
    assert [s["sessionDate"] for s in joint["sessions"]] == days
    assert joint["sessions"][1]["actions"] == [
        {"_tag": "AuthorizeMicroExperiment", "sleeveId": name, "killEpoch": 0} for name in ("ALPHA-54", "ALPHA-50")
    ]
    assert [o["returnMicros"] for o in joint["sessions"][1]["observations"]] == ["10000", "-20000", "2000", "3000"]


def test_worker_refuses_cpu_before_reading_inputs(tmp_path, monkeypatch):
    torch = pytest.importorskip("torch")
    from bayn_research.experiments.alpha54_worker import run

    monkeypatch.setattr(torch.cuda, "is_available", lambda: False)
    with pytest.raises(RuntimeError, match="no CPU or ROCm fallback"):
        run(tmp_path, {})
