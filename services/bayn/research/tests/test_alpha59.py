"""Regressions for the ALPHA-59 input, math, causality, and transport boundaries."""

import asyncio
import io
import json
import zipfile

import numpy as np
import pytest

from bayn_research.experiments.alpha44_protocol import COSTS
from bayn_research.experiments.alpha50_protocol import LABELS, PRIMARY, PRIMARY_INDEX
from bayn_research.experiments.alpha59_formal import verify_transport
from bayn_research.experiments.alpha59_protocol import BETA_WINDOW, MIN_PAIRED, RESULT_LIMIT_BYTES
from bayn_research.experiments.run_alpha42 import allocate, eligible_specs
from bayn_research.experiments.run_alpha59 import ALPHA59
from bayn_research.models.alpha42_features import SEEDS, VOL_TARGET, WIDTH
from bayn_research.playground.colab_runner import CHUNK_BYTES, ColabFailure
from bayn_research.playground.dev_pack import sha256_file

GPU_ORDER = (
    ("H100", "SHAPE_STANDARD"),
    ("G4", "SHAPE_STANDARD"),
    ("A100", "SHAPE_HIGHMEM"),
    ("A100", "SHAPE_STANDARD"),
    ("L4", "SHAPE_STANDARD"),
    ("T4", "SHAPE_HIGHMEM"),
    ("T4", "SHAPE_STANDARD"),
)


def specs():
    return {
        "runtimeSpecs": [
            {
                "key": {"accelerator": accelerator, "shape": shape, "variant": variant},
                "eligible": eligible,
            }
            for accelerator, shape, variant, eligible in (
                *((gpu, shape, "VARIANT_GPU", True) for gpu, shape in reversed(GPU_ORDER)),
                ("H100", "SHAPE_HIGHMEM", "VARIANT_GPU", False),
                ("NONE", "SHAPE_STANDARD", "VARIANT_CPU", True),
                ("V5E1", "SHAPE_STANDARD", "VARIANT_TPU", True),
            )
        ]
    }


def test_protocol_and_live_gpu_ladder():
    prereg = json.loads(ALPHA59.registration_path.read_text())
    assert prereg == ALPHA59.protocol()
    assert len(set(LABELS)) == 12
    assert prereg["primary"] == PRIMARY == "res_tug_xbrl:K4"
    assert prereg["training"]["hidden_width"] == WIDTH == 12
    assert prereg["training"]["seeds"] == list(SEEDS) == [42, 217, 441, 809, 1301]
    assert prereg["compute"]["cpu_fallback"] is False
    assert ALPHA59.rank_all_gpu_specs
    assert ALPHA59.max_wait_seconds == 60 * 60
    assert 60 <= ALPHA59.slot_wait_seconds <= 90
    assert tuple((key["accelerator"], key["shape"]) for key in eligible_specs(specs())) == GPU_ORDER


def test_wait_for_gpu_past_three_ladders_and_teardown():
    attempts, wait, deletes = [], [], []
    last_runtime = None

    async def sleep(delay):
        wait.append(delay)

    async def call(method, args):
        nonlocal last_runtime
        if method == "list_runtimes":
            return {"runtimes": [] if last_runtime is None else [{"name": last_runtime}]}
        if method == "list_runtime_specs":
            return specs()
        if method == "create_runtime":
            spec = args["runtime"]["runtimeSpec"]
            attempts.append((spec["accelerator"], spec["shape"]))
            if len(attempts) <= 3 * len(GPU_ORDER):
                raise ColabFailure("RESOURCE_EXHAUSTED")
            last_runtime = f"runtimes/{args['runtimeId']}"
            return {"name": last_runtime}
        if method == "create_session":
            return {"name": args["parent"] + "/sessions/" + args["sessionId"]}
        if method == "delete_session":
            assert args["name"] == last_runtime + "/sessions/bayn"
            deletes.append(method)
            return {}
        if method == "delete_runtime":
            assert args["name"] == last_runtime
            last_runtime = None
            deletes.append(method)
            return {}
        pytest.fail(f"unexpected {method}")

    async def work(_):
        assert last_runtime is not None
        return {"ran": True}

    receipt = asyncio.run(
        allocate(
            work,
            call,
            sleep=sleep,
            courtesy_seconds=ALPHA59.slot_wait_seconds,
            max_wait_seconds=ALPHA59.max_wait_seconds,
        )
    )
    assert tuple(attempts) == GPU_ORDER * 3 + GPU_ORDER[:1]
    assert wait.count(ALPHA59.slot_wait_seconds) == 3
    assert receipt["ran"] and receipt["runtimes_after_cleanup"] == []
    assert deletes == ["delete_session", "delete_runtime"]


def test_causal_paired_ols_against_centered_regressions():
    pytest.importorskip("torch")
    from bayn_research.models.alpha59_etf_orthogonal import causal_betas

    rng = np.random.default_rng(59)
    closes = np.cumprod(1 + rng.normal(0, 0.01, (200, 7)), axis=0)
    closes[30, 0] = np.nan
    closes[1:90, 1] = np.nan
    closes[95, 3] = np.nan
    stocks, etfs = closes[:, :3], closes[:, 3:]
    output = causal_betas(stocks, etfs)
    returns = np.r_[np.full((1, 7), np.nan), closes[1:] / closes[:-1] - 1]
    factors = np.column_stack((returns[:, 3], returns[:, 4], returns[:, 5] - returns[:, 6]))
    assert not output[:MIN_PAIRED].any()
    assert not output[80, :, 1].any()
    for t in (63, 94, 95, 127, 152, 199):
        window = slice(max(1, t - BETA_WINDOW + 1), t + 1)
        for factor, x in enumerate(factors[window].T):
            for stock, y in enumerate(returns[window, :3].T):
                pairs = np.isfinite(x) & np.isfinite(y)
                expected = (
                    np.linalg.lstsq(np.column_stack((np.ones(pairs.sum()), x[pairs])), y[pairs], rcond=None)[0][1]
                    if pairs.sum() >= MIN_PAIRED
                    else 0.0
                )
                assert output[t, factor, stock] == pytest.approx(expected, abs=1e-12)
    assert not causal_betas(stocks, np.ones_like(etfs)).any()


def risk_fixture(torch, *, sessions=1):
    from bayn_research.models.alpha59_etf_orthogonal import EtfOrthogonalRisk

    x = torch.arange(64, dtype=torch.float64)
    sectors = torch.eye(8, dtype=x.dtype).repeat_interleave(8, dim=0)
    available = (x != 7)[None].repeat(sessions, 1)
    betas = torch.stack((1 + 0.3 * x.cos(), 0.2 * x.sin(), 0.3 * (x / 7).cos()))[None].repeat(sessions, 1, 1)
    history = (0.004 * torch.sin(x + x[:, None] / 5))[None].repeat(sessions, 1, 1)
    diagonal = (0.01 + 0.0002 * x)[None].repeat(sessions, 1)
    return EtfOrthogonalRisk(available, betas, history, diagonal, sectors), x


def test_exact_four_row_neutrality_and_hard_risk_repair():
    torch = pytest.importorskip("torch")
    from bayn_research.models.alpha42_cuda import project
    from bayn_research.models.alpha49_tranches import unit_gross

    risk, x = risk_fixture(torch)
    sector_tilt = risk.sectors @ x.new_tensor([20, 5, 2, -18, -6, -3, 4, 2])
    raw = torch.stack((x.sin() + sector_tilt, x.sin() + 220 * (x == 63)))[None]
    aim = unit_gross(project(raw, risk.basis, risk.available))
    assert (aim @ risk.sectors).abs().max() > 0.1
    shares = (aim * risk.diagonal[:, None]).square()
    assert (shares.amax(dim=-1) / shares.sum(dim=-1)).max() > 0.1

    w = risk.size(raw)
    assert torch.allclose((risk.basis @ risk.basis.mT)[0], torch.eye(4, dtype=x.dtype), atol=1e-12, rtol=0)
    assert torch.allclose(w.abs().sum(dim=-1), x.new_ones((1, 2)), atol=1e-12, rtol=0)
    assert w.abs().sum(dim=-1).max() <= 1
    assert w.sum(dim=-1).abs().max() <= 1e-10
    assert (w @ risk.betas.mT).abs().max() <= 1e-10
    assert (w @ risk.sectors).abs().max() <= 0.10
    variances = (w * risk.diagonal[:, None]).square()
    assert (variances.amax(dim=-1) / variances.sum(dim=-1)).max() <= 0.10
    assert not w[..., 7].any()
    assert risk.audit(w)["min_basis_rank"] == 4
    risk.history = torch.eye(len(x), dtype=x.dtype)[None]
    trimmed = risk.size(raw)
    assert ((trimmed.abs().sum(dim=-1) > 0) & (trimmed.abs().sum(dim=-1) < 0.99)).all()
    assert risk.audit(trimmed)["max_forecast_vol"] == pytest.approx(VOL_TARGET)


def test_dependent_factors_and_bad_data_fail_closed():
    torch = pytest.importorskip("torch")
    from bayn_research.models.alpha55_beta_neutral import targets
    from bayn_research.models.alpha59_etf_orthogonal import EtfOrthogonalRisk, build_etf_basis

    risk, x = risk_fixture(torch, sessions=5)
    betas = risk.betas.clone()
    betas[0, 1] = 2 * betas[0, 0]
    betas[0, 2] = 3 * betas[0, 0] + 1
    assert not build_etf_basis(risk.available[:1], betas[:1])[0, 2:].any()
    betas[1, 1, 0] = torch.nan
    betas[0, 1, 7] = torch.nan  # Unavailable stock, cannot affect any constraint.
    history = risk.history.clone()
    history[2, 0, 0] = torch.nan
    diagonal = risk.diagonal.clone()
    diagonal[3, 0] = torch.nan
    risk = EtfOrthogonalRisk(risk.available, betas, history, diagonal, risk.sectors)
    price = x.sin().repeat(5, 2, len(SEEDS), 1)
    price[4, 0, 0, 0] = torch.nan
    quality = x.cos().repeat(5, 1)
    quality[0, 0] = torch.nan  # Missing filing is admitted under the original ALPHA-50 convention.
    w = targets(price, quality, risk)
    assert torch.isfinite(w).all()
    assert w[0].abs().sum() > 1
    assert not w[1:].any()


def test_bitwise_prefix_under_stock_etf_and_filing_shocks():
    torch = pytest.importorskip("torch")
    from bayn_research.experiments.alpha59_worker import price_shock
    from bayn_research.models.alpha55_beta_neutral import targets
    from bayn_research.models.alpha59_etf_orthogonal import EtfOrthogonalRisk, MacroPanel, causal_betas

    rng = np.random.default_rng(59)
    sessions, names, pivot = 165, 64, 130
    stock = np.cumprod(1 + rng.normal(0, 0.01, (sessions, names)), axis=0)
    etfs = np.cumprod(1 + rng.normal(0, 0.01, (sessions, 4)), axis=0)
    alpha = rng.normal(size=(sessions, 2, len(SEEDS), names))
    quality = rng.normal(size=(sessions, names))
    panel = MacroPanel(
        np.arange(sessions),
        stock[..., None].repeat(6, axis=-1),
        etfs[:, :1].repeat(6, axis=1),
        etfs[:, :1].repeat(6, axis=1),
        np.zeros((sessions, 2)),
        quality,
        quality.copy(),
        etfs,
    )
    changed = price_shock(panel, pivot)
    assert (changed.etf_closes[pivot:] != etfs[pivot:]).all()
    fixture, _ = risk_fixture(torch, sessions=sessions)

    def build(data, scores, filings):
        betas = causal_betas(data.stocks[..., 3], data.etf_closes)
        risk = EtfOrthogonalRisk(
            fixture.available,
            torch.from_numpy(betas),
            fixture.history,
            fixture.diagonal,
            fixture.sectors,
        )
        return targets(torch.from_numpy(scores), torch.from_numpy(filings), risk).numpy()

    orig = build(panel, alpha, quality)
    price = build(changed, alpha, quality)
    shocked_filings = quality.copy()
    shocked_filings[pivot + 2 :] *= rng.choice((-2, 2), size=(sessions - pivot - 2, names))
    filings = build(panel, alpha, shocked_filings)
    assert orig[:pivot].tobytes() == price[:pivot].tobytes()
    assert orig[: pivot + 2].tobytes() == filings[: pivot + 2].tobytes()
    assert np.any(orig[pivot:, PRIMARY_INDEX] != price[pivot:, PRIMARY_INDEX])
    assert np.any(orig[pivot + 2 :, PRIMARY_INDEX] != filings[pivot + 2 :, PRIMARY_INDEX])


def test_compact_archive_preserves_exact_required_returns_and_rejects_oversize(tmp_path):
    torch = pytest.importorskip("torch")
    from bayn_research.experiments.alpha55_formal import compact_paths
    from bayn_research.experiments.alpha55_worker import compact_review_paths

    n = 1457
    net = torch.from_numpy(np.random.default_rng(59).normal(0, 0.005, (len(LABELS), 10, len(COSTS), n)))
    pooled = net.mean(dim=1)
    fields = compact_review_paths(net, pooled)
    phases = io.BytesIO()
    np.savez_compressed(phases, **fields)
    archive = tmp_path / "result.zip"
    outputs = {"phases.npz": phases.getvalue()}
    for name in ALPHA59.outputs:
        (tmp_path / name).write_bytes(outputs.get(name, b"fixture\n"))
    with zipfile.ZipFile(archive, "w", compression=ALPHA59.result_compression) as result:
        for name in ALPHA59.outputs:
            result.write(tmp_path / name, name)
    transport = {
        "result_bytes": archive.stat().st_size,
        "result_sha256": sha256_file(archive),
        "lease_minutes": 60,
        "chunk_bytes": CHUNK_BYTES,
        "runtimes_after_cleanup": [],
        "files": {name: sha256_file(tmp_path / name) for name in ALPHA59.outputs},
    }
    verify_transport(tmp_path, transport)
    with zipfile.ZipFile(archive) as result, np.load(io.BytesIO(result.read("phases.npz"))) as observed:
        _, primary, zero, _, _, distinct = compact_paths(observed, n)
    assert distinct
    assert primary.tobytes() == pooled[PRIMARY_INDEX].numpy().tobytes()
    assert zero.tobytes() == net[PRIMARY_INDEX, 0].numpy().tobytes()
    archive.write_bytes(b"x" * (RESULT_LIMIT_BYTES + 1))
    with pytest.raises(ValueError, match="CUDA archive"):
        verify_transport(tmp_path, transport)


def test_worker_refuses_to_train_without_cuda(tmp_path, monkeypatch):
    torch = pytest.importorskip("torch")
    from bayn_research.experiments.alpha59_worker import run

    monkeypatch.setattr(torch.cuda, "is_available", lambda: False)
    with pytest.raises(RuntimeError, match="live NVIDIA CUDA"):
        run(tmp_path, {})
