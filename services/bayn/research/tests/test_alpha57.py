import asyncio
import datetime as dt
import json
import sys
import types
import zipfile

import numpy as np
import pytest

from bayn_research.data.alpha34_equities import SECTOR_COLUMNS, STOCKS
from bayn_research.data.alpha44 import snapshots
from bayn_research.experiments import run_alpha44
from bayn_research.experiments.alpha44_protocol import COSTS
from bayn_research.experiments.alpha50_protocol import LABELS, PRICE_ONLY_INDICES, PRIMARY
from bayn_research.experiments.alpha57_protocol import (
    COVARIANCE_SESSIONS,
    HORIZON,
    MAX_RESULT_BYTES,
    RETRY_SECONDS,
    WARMUP,
    registration,
)
from bayn_research.experiments.run_alpha42 import allocate
from bayn_research.experiments.run_alpha57 import ALPHA57
from bayn_research.kernels.xbrl_factor_ops import XbrlFact
from bayn_research.playground.colab_runner import ColabFailure


def test_registered_cuda_ladder_retries_beyond_three_cycles():
    tiers = (
        ("H100", "SHAPE_STANDARD"),
        ("G4", "SHAPE_STANDARD"),
        ("A100", "SHAPE_HIGHMEM"),
        ("A100", "SHAPE_STANDARD"),
        ("L4", "SHAPE_STANDARD"),
        ("T4", "SHAPE_HIGHMEM"),
        ("T4", "SHAPE_STANDARD"),
    )
    attempts, delays, teardown = [], [], []
    available = {}
    specs = {
        "runtimeSpecs": [
            {"eligible": True, "key": {"accelerator": gpu, "shape": shape, "variant": "VARIANT_GPU"}}
            for gpu, shape in reversed(tiers)
        ]
        + [{"eligible": True, "key": {"accelerator": "NONE", "shape": "SHAPE_STANDARD", "variant": "VARIANT_CPU"}}]
    }

    async def call(method, args):
        if method == "list_runtime_specs":
            return specs
        if method == "list_runtimes":
            return {"runtimes": list(available.values())}
        if method == "create_runtime":
            spec = args["runtime"]["runtimeSpec"]
            attempts.append((spec["accelerator"], spec["shape"]))
            if len(attempts) <= 4 * len(tiers):
                raise ColabFailure("FAILED_PRECONDITION")
            name = f"runtimes/{args['runtimeId']}"
            available[name] = {"name": name}
            return available[name]
        if method == "create_session":
            return {"name": f"{args['parent']}/sessions/{args['sessionId']}"}
        if method == "delete_session":
            teardown.append(args["name"])
            return {}
        if method == "delete_runtime":
            teardown.append(args["name"])
            del available[args["name"]]
            return {}
        raise AssertionError(method)

    async def sleep(seconds):
        delays.append(seconds)

    async def workload(_execute):
        return {"tested": True}

    assert ALPHA57.rank_all_gpu_specs
    receipt = asyncio.run(
        allocate(
            workload,
            call,
            sleep=sleep,
            courtesy_seconds=ALPHA57.slot_wait_seconds,
            max_wait_seconds=ALPHA57.max_wait_seconds,
        )
    )
    assert receipt["tested"] and receipt["runtimes_after_cleanup"] == []
    assert attempts == list(tiers) * 4 + [tiers[0]]
    assert delays.count(RETRY_SECONDS) == 4
    session, runtime = teardown
    assert session == f"{runtime}/sessions/bayn"

    plan = json.loads(ALPHA57.registration_path.read_bytes())
    assert plan == registration()
    assert plan["primary"] == PRIMARY == "res_tug_xbrl:K4"
    assert len(set(plan["arms"])) == len(LABELS) == 12
    assert plan["training"]["width"] == 16
    assert plan["training"]["seeds"] == list(range(5))


def test_precision_is_spd_and_solves_the_active_covariance():
    torch = pytest.importorskip("torch")
    from bayn_research.models.alpha57_precision import precision_scores, shrunk_covariance

    rng = np.random.default_rng(57)
    returns = rng.normal(0, 0.014, size=(COVARIANCE_SESSIONS, 5))
    returns[:, 1] = 0.9 * returns[:, 0] + 0.1 * returns[:, 1]
    returns[:, 2] = 0
    returns[5, 0] = np.nan
    returns[:, 3] = np.inf
    mask = np.array([True, True, True, False, False])
    expected = np.cov(np.nan_to_num(returns[:, mask]), rowvar=False)
    np.fill_diagonal(expected, np.maximum(expected.diagonal(), 0.05**2 / 252))
    expected = 0.65 * expected + 0.35 * np.diag(expected.diagonal()) + 1e-6 * np.eye(mask.sum())
    available = torch.tensor(mask[None])
    sigma = shrunk_covariance(torch.from_numpy(returns[None]), available)
    np.testing.assert_allclose(sigma[0].numpy()[np.ix_(mask, mask)], expected, rtol=1e-14, atol=1e-18)
    assert torch.linalg.eigvalsh(sigma).min() > 0
    raw = rng.normal(size=(3, mask.size))
    solved = precision_scores(torch.from_numpy(raw[None]), torch.linalg.cholesky(sigma), available)[0].numpy()
    np.testing.assert_allclose(solved[:, mask], np.linalg.solve(expected, raw[:, mask].T).T, rtol=1e-13)
    np.testing.assert_array_equal(solved[:, ~mask], 0)


def test_h40_labels_keep_the_inclusive_boundary_and_ignore_every_excluded_session():
    pytest.importorskip("torch")
    from bayn_research.models.alpha57_precision import horizon_outcomes, training_decisions

    n = 310
    days = np.arange(np.datetime64("2019-01-01"), np.datetime64("2019-01-01") + n)
    bars = np.broadcast_to(100 + np.arange(n)[:, None, None] / 10, (n, 3, 6)).copy()
    available = np.ones((n, 3), dtype=bool)
    fit = np.ones(n, dtype=bool)
    fit[172] = False
    fit[262:284] = False
    selected = training_decisions(bars, available, fit, 252)
    np.testing.assert_array_equal(selected, [182, 192, 202, 212])
    assert selected[-1] + HORIZON == 252
    # A decision ending exactly at an excluded session is forbidden, not just one strictly after it.
    assert 132 + HORIZON == 172 and 132 not in selected
    shocked = bars.copy()
    shocked[~fit | (np.arange(n) > 252)] *= 7
    np.testing.assert_array_equal(training_decisions(shocked, available, fit, 252), selected)
    outcomes = horizon_outcomes(bars, days, selected)
    for before, after in zip(outcomes, horizon_outcomes(shocked, days, selected), strict=True):
        assert before.tobytes() == after.tobytes()
    np.testing.assert_allclose(outcomes[0][:, -1], bars[selected + 40, :, 3] / bars[selected + 1, :, 0])
    fit[252] = False
    np.testing.assert_array_equal(training_decisions(bars, available, fit, 252), selected[:-1])


def test_every_cpcv_split_excludes_h40_labels_crossing_unmarked_rows():
    pytest.importorskip("torch")
    from bayn_research.models.alpha57_precision import horizon_outcomes, training_decisions
    from bayn_research.validation.cpcv import generate_cpcv_splits

    review = 720
    dates = np.busday_offset("2019-01-02", np.arange(WARMUP + review)).astype(str)
    rng = np.random.default_rng(5740)
    bars = rng.uniform(90, 110, size=(len(dates), 4, 6))
    available = np.ones(bars.shape[:2], dtype=bool)
    splits = generate_cpcv_splits(review, 6, 3, 20, 5)
    assert len(splits) == 20
    for split in splits:
        fit = np.zeros(len(dates), dtype=bool)
        fit[: WARMUP - 20] = True
        fit[WARMUP + split.train_indices] = True
        selected = training_decisions(bars, available, fit, len(dates) - 1)
        assert len(selected) > 0
        assert fit[selected[:, None] + np.arange(HORIZON + 1)].all()
        changed = bars.copy()
        changed[~fit] = np.nan
        np.testing.assert_array_equal(training_decisions(changed, available, fit, len(dates) - 1), selected)
        for left, right in zip(
            horizon_outcomes(bars, dates, selected), horizon_outcomes(changed, dates, selected), strict=True
        ):
            assert left.tobytes() == right.tobytes()


def test_matched_allocator_changes_only_the_two_registered_overlays(tmp_path, monkeypatch):
    from bayn_research.experiments import alpha57_formal

    monkeypatch.setattr(alpha57_formal, "ALPHA50_WARMUP", 1)
    panel = types.SimpleNamespace(
        dates=np.array(["2020-01-01", "2020-01-02", "2020-01-03", "2020-01-06"]),
        baseline=np.array([[0.01, 0.02]] * 4),
        shy=np.array([[1.0, 1.0, 1.0, 100.0], [1.0, 1.0, 1.0, 102.0]] * 2),
    )
    replays = {}

    def run_shadow(_directory, mode, spec):
        replays[mode] = spec
        return [{"closingWealthMicros": str(1000 + 20 * len(replays)), "openingPlan": {"sleeveWeights": []}}]

    monkeypatch.setattr(alpha57_formal, "run_shadow", run_shadow)
    result = alpha57_formal.shadow_comparison(panel, np.array([0.03, 0.04, 0.05]), np.full(3, -0.01), tmp_path)
    control, _, _, joint = replays.values()
    assert [row["sleeveId"] for row in joint["config"]["sleeves"]] == ["B0", "Macro V3", "ALPHA-57", "ALPHA-50"]
    assert (
        joint["config"]["aggregateExperimentCapMicros"] == control["config"]["aggregateExperimentCapMicros"] == "50000"
    )
    for baseline, a50, a57, both in zip(*(x["sessions"] for x in replays.values()), strict=True):
        assert {row["sessionDate"] for row in (baseline, a50, a57, both)} == {baseline["sessionDate"]}
        assert {row["carryReturnMicros"] for row in (baseline, a50, a57, both)} == {baseline["carryReturnMicros"]}
        assert both["observations"] == a57["observations"] + a50["observations"][2:]
        assert both["observations"][:2] == baseline["observations"]
    assert result["alpha57_incremental_over_alpha50_bp_per_year"] > 0


def test_price_and_original_filing_shocks_leave_covariance_and_weights_bitwise_causal():
    torch = pytest.importorskip("torch")
    from bayn_research.models.alpha44_book import pillar
    from bayn_research.models.alpha49_tranches import Risk, constraint_audit
    from bayn_research.models.alpha57_precision import precision_factor, shrunk_covariance, targets

    rng = np.random.default_rng(570)
    n, assets = 44, len(STOCKS)
    dates = np.busday_offset("2019-01-02", np.arange(WARMUP + n)).astype(str)
    pivot = 18  # t+1
    shock_index = WARMUP + pivot
    close = torch.tensor(100 * np.exp(np.cumsum(rng.normal(0, 0.012, size=(len(dates), assets)), axis=0)))
    changed = close.clone()
    changed[shock_index:, 0] *= 1.08
    available = torch.ones((n, assets), dtype=torch.bool)
    factor, shocked_factor = (precision_factor(prices, available) for prices in (close, changed))
    assert factor[:pivot].numpy().tobytes() == shocked_factor[:pivot].numpy().tobytes()
    for prices in (close, changed):
        returns = prices[1:] / prices[:-1] - 1
        trailing = returns[shock_index - 1 - COVARIANCE_SESSIONS : shock_index - 1][None]
        if prices is close:
            sigma = shrunk_covariance(trailing, available[:1])
        else:
            assert sigma.numpy().tobytes() == shrunk_covariance(trailing, available[:1]).numpy().tobytes()
    assert factor[pivot:].numpy().tobytes() != shocked_factor[pivot:].numpy().tobytes()

    basis = torch.zeros((n, len(SECTOR_COLUMNS) + 1, assets), dtype=torch.float64)
    beta = torch.tensor(rng.normal(size=(n, assets)))
    for i, columns in enumerate(SECTOR_COLUMNS.values()):
        basis[:, i, columns] = len(columns) ** -0.5
        beta[:, columns] -= beta[:, columns].mean(dim=-1, keepdim=True)
    basis[:, -1] = beta / beta.norm(dim=-1, keepdim=True)
    risk = Risk(available, basis, basis.new_zeros(n, 8, assets), basis.new_full((n, assets), 0.02))
    price = torch.tensor(rng.normal(size=(n, 2, 5, assets)))
    accounting = rng.normal(0, 0.12, size=(n, assets, 5))
    filed = dt.date.fromisoformat(dates[shock_index])
    end = filed - dt.timedelta(days=49)
    start = end - dt.timedelta(days=89)
    accession = "0000000001-20-000001"
    records = {
        "1": tuple(
            XbrlFact(name, None if name == "assets" else start, end, filed, accession, 0, value)
            for name, value in (("assets", 100), ("income", 7), ("cash", 1), ("gross", 20))
        )
    }
    quality = []
    for shock in (1, 3.0):
        data = accounting.copy()
        data[:, 0] = snapshots(dates, records, filed, shock)[WARMUP:]
        quality.append(pillar(torch.tensor(data).transpose(1, 2), available, 2))

    baseline = targets(price, quality[0], risk, factor)
    price_probe = targets(price, quality[0], risk, shocked_factor)
    filing_probe = targets(price, quality[1], risk, factor)
    assert baseline[:pivot].numpy().tobytes() == price_probe[:pivot].numpy().tobytes()
    assert baseline[pivot:].numpy().tobytes() != price_probe[pivot:].numpy().tobytes()
    assert baseline[: pivot + 2].numpy().tobytes() == filing_probe[: pivot + 2].numpy().tobytes()
    assert baseline[:, PRICE_ONLY_INDICES].numpy().tobytes() == filing_probe[:, PRICE_ONLY_INDICES].numpy().tobytes()
    assert baseline[pivot + 2 :].numpy().tobytes() != filing_probe[pivot + 2 :].numpy().tobytes()
    assert constraint_audit(baseline, risk)["max_gross"] == pytest.approx(1)


def test_compact_result_archive_round_trips_without_position_cubes(tmp_path, monkeypatch):
    pytest.importorskip("torch")
    from bayn_research.experiments.alpha57_worker import compact_full_evidence
    from bayn_research.playground.dev_pack import sha256_file

    rng = np.random.default_rng(5757)
    pooled = rng.normal(0, 0.005, size=(12, len(COSTS), 1760))
    native = rng.normal(0, 0.005, size=pooled.shape)
    phase_shape = (12, 10, len(COSTS))
    fields = compact_full_evidence(
        {
            "family": native,
            "phase_pooled_family": pooled,
            "phase_full_sharpe": rng.normal(size=phase_shape),
            "phase_full_fills": rng.integers(30, 170, size=phase_shape),
            "phase_full_turnover": rng.random(size=phase_shape),
            "matched_primary_turnover": rng.random(size=phase_shape[1:]),
            "rebuilt_alpha50_5bp": rng.normal(0, 0.005, size=1457),
        }
    )
    np.testing.assert_array_equal(fields["pooled_primary"], pooled[-1])
    np.testing.assert_array_equal(fields["pooled_zero_fee"], pooled[:, 0])
    assert fields["phase_zero_primary"].dtype == np.float64
    assert all(values.ndim <= 3 for values in fields.values())
    for fold in range(20):
        for mode in ("train", "test"):
            key = f"fold_{fold}_{mode}"
            fields[key] = rng.normal(size=(12, 10, 2))
            fields[f"{key}_fills"] = rng.integers(30, 170, size=(12, 10, 2), dtype=np.int16)

    def write_results(root, binding):
        np.savez(root / "phases.npz", **fields)
        np.savez(root / "checkpoint.npz", bank=rng.normal(size=7100).astype(np.float32))
        receipt = {
            "binding": binding,
            "primary": PRIMARY,
            "arms": LABELS,
            "authority_state": "OBSERVE",
            "sealed_looks": 0,
            "crypto_observations": 0,
            "cuda": "13.0",
            "device": "H100",
            "workload_seconds": 10,
        }
        (root / "gpu.json").write_text(json.dumps(receipt))
        (root / "canonical.json").write_text("{}")
        (root / "progress.log").write_text("CUDA worker done")

    fake = types.ModuleType(ALPHA57.worker_module)
    fake.run = write_results
    monkeypatch.setitem(sys.modules, ALPHA57.worker_module, fake)
    monkeypatch.setattr(run_alpha44, "WORK", str(tmp_path))
    monkeypatch.setattr(sys, "path", sys.path.copy())
    exec(run_alpha44.worker_entry({}, ALPHA57), {})
    archive = tmp_path / "result.zip"
    assert 0 < archive.stat().st_size <= MAX_RESULT_BYTES
    with zipfile.ZipFile(archive) as opened:
        assert set(opened.namelist()) == set(ALPHA57.outputs)
        assert all(info.compress_type == zipfile.ZIP_LZMA for info in opened.infolist())
    receipt = {
        "chunk_bytes": 180 * 1024,
        "lease_minutes": 60,
        "payload_sha256": "p",
        "result_sha256": sha256_file(archive),
        "runtimes_after_cleanup": [],
    }
    manifest = {"payload_sha256": "p", "binding": {}}
    out = tmp_path / "accepted"
    run_alpha44.accept_readback(archive.read_bytes(), manifest, receipt, out, study=ALPHA57)
    assert (out / "phases.npz").read_bytes() == (tmp_path / "phases.npz").read_bytes()
    with pytest.raises(ValueError, match="readback checksum, lease or cleanup mismatch"):
        run_alpha44.accept_readback(bytes(MAX_RESULT_BYTES + 1), manifest, receipt, out, study=ALPHA57)


def test_worker_refuses_cpu_before_touching_inputs(tmp_path, monkeypatch):
    torch = pytest.importorskip("torch")
    from bayn_research.experiments.alpha57_worker import run

    monkeypatch.setattr(torch.cuda, "is_available", lambda: False)
    with pytest.raises(RuntimeError, match="no CPU or ROCm fallback"):
        run(tmp_path, {})
