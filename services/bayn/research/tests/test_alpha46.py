from __future__ import annotations

import json
import subprocess
import sys
from pathlib import Path

import numpy as np
import pytest

from bayn_research.data.alpha34_equities import SECTOR_COLUMNS, STOCKS
from bayn_research.experiments.alpha46_protocol import ARMS, LABELS, PHASE_BOOKS, PRIMARY, REGIMES, registration
from bayn_research.experiments.run_alpha44 import PACKAGE, SRC
from bayn_research.experiments.run_alpha46 import ALPHA46
from bayn_research.models.alpha42_features import FEATURE_START, PURGE, SEEDS, WARMUP, training_trajectories


def test_fixed_protocol_and_native_phase_grid():
    assert json.loads(ALPHA46.registration_path.read_bytes()) == registration()
    assert len(ARMS) == len(set(LABELS)) == 12 and len(SEEDS) == 5
    assert PRIMARY == "res_tug_xbrl:R10_tau60_pen3"
    assert WARMUP == 555 and len(SECTOR_COLUMNS) == 11 and len(STOCKS) == 138
    assert len(PHASE_BOOKS) == 135
    assert [(r.cadence, r.tau_bp, r.penalty) for r in REGIMES] == [(10, 35, 2), (10, 60, 3), (10, 90, 4), (15, 50, 3)]


@pytest.mark.parametrize("cadence", [10, 15])
def test_training_labels_require_maturity_a_full_mask_and_full_quotes(cadence):
    bars = np.ones((WARMUP + 1, len(STOCKS), 6))
    available = np.ones(bars.shape[:2], dtype=bool)
    fit = np.arange(len(bars)) < WARMUP - PURGE
    selected = training_trajectories(bars, available, fit, WARMUP, cadence=cadence)
    decisions = [d for group in selected for d in group]
    assert decisions and all(d >= FEATURE_START and (WARMUP - d) % cadence == 0 for d in decisions)
    assert max(decisions) + cadence + 1 < WARMUP - PURGE
    broken = decisions[len(decisions) // 2]
    day = broken + 2
    for quote_gap in (True, False):
        bars[day, 0, 0] = np.nan if quote_gap else 1
        fit[day] = quote_gap
        after = training_trajectories(bars, available, fit, WARMUP, cadence=cadence)
        assert all(not (d <= day <= d + cadence + 1) for group in after for d in group)
        assert any(d > broken + cadence for group in after for d in group)


def test_isolated_worker_import_excludes_editable_checkout(tmp_path):
    pytest.importorskip("torch")
    for name in ALPHA46.sources:
        destination = tmp_path / SRC / "bayn_research" / name
        destination.parent.mkdir(parents=True, exist_ok=True)
        destination.write_bytes((PACKAGE / name).read_bytes())
    source_root = str(PACKAGE.parent)
    code = f"""
import sys
from pathlib import Path
repo = Path({source_root!r}).resolve()
sys.path = [entry for entry in sys.path if Path(entry).resolve() != repo]
sys.path.insert(0, {str(tmp_path / SRC)!r})
from bayn_research.experiments import alpha46_worker
from bayn_research.models import alpha42_cuda
for module in (alpha46_worker, alpha42_cuda):
    assert Path(module.__file__).is_relative_to({str(tmp_path)!r})
assert alpha46_worker.PHASE_RANGES[-1][1] == 135
"""
    result = subprocess.run([sys.executable, "-I", "-c", code], capture_output=True, text=True, check=False)
    assert result.returncode == 0, result.stderr


def test_cancel_opposing_experts_before_one_shared_deadband():
    torch = pytest.importorskip("torch")
    from bayn_research.models.alpha42_cuda import soft_threshold
    from bayn_research.models.alpha46_kelly import blend_aims, price_arms

    bank = price_arms(REGIMES)
    assert len(bank) == 8 and all(not arm.macro and arm.tug != arm.residual for arm in bank)
    price = torch.tensor([[[[[0.01]], [[-0.01]]]]], dtype=torch.float64)
    bands = torch.full((1, 1, 2, 1, 1), 0.006, dtype=price.dtype)
    mix = torch.tensor([[0.60, 0.40, 0.0], [0.45, 0.25, 0.30]], dtype=price.dtype)
    raw, tau = blend_aims(price, torch.zeros((1, 1), dtype=price.dtype), bands, [0, 0], mix)
    assert (soft_threshold(price, bands) != 0).all()
    assert torch.equal(tau, torch.full_like(tau, 0.006))
    assert not soft_threshold(raw, tau).any()


def test_native_requests_preserve_constraints_and_match_canonical_phase_zero():
    torch = pytest.importorskip("torch")
    from bayn_research.models.alpha42_cuda import project
    from bayn_research.models.alpha46_kelly import ENSEMBLE, VARIANTS, Risk, plan

    n, a = 32, len(STOCKS)
    rng = torch.Generator().manual_seed(46)
    basis = torch.zeros((n, 12, a), dtype=torch.float64)
    beta = torch.randn((n, a), dtype=basis.dtype, generator=rng)
    for i, sector in enumerate(SECTOR_COLUMNS.values()):
        basis[:, i, sector] = len(sector) ** -0.5
        beta[:, sector] -= beta[:, sector].mean(dim=-1, keepdim=True)
    basis[:, -1] = beta / beta.norm(dim=-1, keepdim=True)
    available = torch.ones((n, a), dtype=torch.bool)
    risk = Risk(available, basis, basis.new_zeros((n, 63, a)), basis.new_ones((n, a)) * 0.02)
    raw = torch.randn((n, len(ARMS) * ENSEMBLE, a), dtype=basis.dtype, generator=rng)
    aims = project(raw, basis, available).reshape(n, len(ARMS), ENSEMBLE, a) / a
    bands = aims.new_full((*aims.shape[:-1], 1), 0.002)
    state, audit = plan(aims, bands, risk, audit=True)
    weights, mask = state.canonical(aims, bands, risk)
    native, native_mask = state.replay_targets()
    assert audit["dollar_error"] < 1e-12 and audit["sector_or_beta_basis_error"] < 1e-12
    assert audit["max_gross"] <= 1 and audit["risk_share"] <= 0.1
    for i, (arm, offset) in enumerate(PHASE_BOOKS):
        k = i * VARIANTS + ENSEMBLE
        days = native_mask[k].nonzero().flatten()
        assert days[0] == offset and ((days - offset) % ARMS[arm].regime.cadence == 0).all()
        if offset == 0:
            np.testing.assert_array_equal(mask[:, arm], native_mask[k])
            np.testing.assert_array_equal(weights[days, arm], native[k, days])

    altered = aims.clone()
    altered[21:] *= -3
    changed, _ = plan(altered, bands, risk)
    from bayn_research.experiments.alpha46_worker import prefix_evidence

    report = prefix_evidence(state, changed, 21)
    assert report["bitwise_prefix"] and report["ensemble_phases_changed"] > 0


def test_no_cpu_training_or_worker_fallback(tmp_path):
    torch = pytest.importorskip("torch")
    from bayn_research.experiments.alpha46_worker import run
    from bayn_research.models.alpha46_kelly import Experts

    with pytest.raises(ValueError, match="CUDA"):
        Experts(None, torch.device("cpu"))
    if not torch.cuda.is_available():
        with pytest.raises(RuntimeError, match="no CPU"):
            run(Path(tmp_path), {})


def test_two_occupied_slots_do_not_exhaust_courtesy_retries():
    import asyncio

    from bayn_research.experiments.alpha42_formal import _matches_accelerator
    from bayn_research.experiments.run_alpha42 import LEASE_MINUTES, allocate

    spec = {"accelerator": "G4", "shape": "SHAPE_STANDARD", "variant": "VARIANT_GPU"}
    calls, sleeps = [], []
    runtime = None

    async def call(name, args):
        nonlocal runtime
        calls.append(name)
        if name == "list_runtimes":
            if calls.count(name) <= 5:
                return {"runtimes": [{"name": "runtimes/a"}, {"name": "runtimes/b"}]}
            return {"runtimes": []}
        if name == "list_runtime_specs":
            return {"runtimeSpecs": [{"eligible": True, "key": spec}]}
        if name == "create_runtime":
            assert calls[-2] == "list_runtimes"
            runtime = f"runtimes/{args['runtimeId']}"
            return {"name": runtime}
        if name == "create_session":
            return {"name": f"{runtime}/sessions/bayn"}
        assert name in {"delete_session", "delete_runtime"}
        return {}

    async def sleep(seconds):
        sleeps.append(seconds)

    async def workload(_):
        return {"verified": True}

    receipt = asyncio.run(
        allocate(workload, call, sleep=sleep, courtesy_seconds=150, allowed_specs={("G4", "SHAPE_STANDARD")})
    )
    assert sleeps.count(150) == 5 and calls.count("create_runtime") == 1
    assert receipt["verified"] and receipt["runtime_spec"] == spec
    assert receipt["lease_minutes"] == LEASE_MINUTES == 60 and receipt["runtimes_after_cleanup"] == []
    assert calls[-3:] == ["delete_session", "delete_runtime", "list_runtimes"]
    assert _matches_accelerator("G4", "NVIDIA RTX PRO 6000 Blackwell Server Edition")


def test_filing_shock_keeps_price_only_arms_and_unobservable_prefix():
    torch = pytest.importorskip("torch")
    from bayn_research.experiments.alpha46_protocol import XBRL_BOOKS
    from bayn_research.experiments.alpha46_worker import prefix_evidence
    from bayn_research.models.alpha46_kelly import Risk, blend_aims, plan

    sessions, assets = 35, len(STOCKS)
    price = torch.zeros((sessions, len(REGIMES), 2, len(SEEDS), assets), dtype=torch.float64)
    base = torch.zeros((sessions, assets), dtype=price.dtype)
    changed = base.clone()
    changed[12:, ::2] = 1 / assets
    changed[12:, 1::2] = -1 / assets
    risk = Risk(
        torch.ones_like(base, dtype=torch.bool),
        base.new_full((sessions, 1, assets), assets**-0.5),
        base.new_zeros((sessions, 2, assets)),
        base.new_ones((sessions, assets)),
    )
    tau = price.new_full((*price.shape[:-1], 1), 0.0005)
    regimes = [REGIMES.index(arm.regime) for arm in ARMS]
    mix = price.new_tensor([arm.mix for arm in ARMS])

    def build(quality):
        raw, band = blend_aims(price, quality, tau, regimes, mix)
        return plan(raw, band, risk)[0]

    receipt = prefix_evidence(build(base), build(changed), 12)
    assert receipt["bitwise_prefix"] and receipt["price_only_unchanged"]
    assert receipt["ensemble_phases_changed"] == len(XBRL_BOOKS)
    assert receipt["seed_phases_changed"] == len(XBRL_BOOKS) * len(SEEDS)


def test_formal_dsr_rejection_remains_a_failure_and_keeps_the_evidence():
    from bayn_research.experiments.alpha44_formal import classify_discovery_failure

    reason = "DSR undefined for zero-variance return series"
    failed = subprocess.CompletedProcess(["bun"], 1, reason.encode(), b"")
    assert classify_discovery_failure(failed, cash=True) == {
        "status": "cli_rejected",
        "reason": reason,
        "exit_code": 1,
        "diagnostic": reason,
    }
    with pytest.raises(RuntimeError, match=reason):
        classify_discovery_failure(failed, cash=False)
    unrelated = subprocess.CompletedProcess(["bun"], 1, b"", b"cohort digest mismatch")
    with pytest.raises(RuntimeError, match="cohort digest mismatch"):
        classify_discovery_failure(unrelated, cash=True)
