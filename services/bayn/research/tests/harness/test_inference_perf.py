from __future__ import annotations

import math
import sys
import time
import tracemalloc
import types

import exchange_calendars as xcals
import numpy as np
import pytest

from bayn_research.harness import _inference
from bayn_research.harness._inference import (
    _CHUNK_BYTES,
    BLOCK,
    DRAWS,
    _chunk_size,
    _counts_dtype,
    _cscv_plan,
    _dsr_tier,
    _dsr_z_factor,
    cscv_pbo,
    selection_statistics,
    selection_statistics_many,
)
from bayn_research.harness.evaluator import (
    COST_BPS,
    DailyGrid,
    ExecutionAudit,
    _zero_risk_metrics,
    cost_grid,
    evaluate,
    risk_metrics,
)
from bayn_research.validation import deflated_sharpe_ratio, generate_cpcv_splits


def _make_grid_fixture(
    t: int,
    k: int,
    *,
    seed: int = 73,
    non_affine: bool = False,
    varying_controls: bool = False,
    zero_col: bool = False,
):
    sessions = tuple(xcals.get_calendar("XNYS").sessions_in_range("2018-01-02", "2024-12-31").strftime("%Y-%m-%d")[-t:])
    assert len(sessions) == t
    rng = np.random.default_rng(seed)
    if non_affine:
        cand_net = {bp: rng.normal(0.0005 - bp * 0.0001, 0.008, (t, k)) for bp in COST_BPS}
    else:
        gross = rng.normal(0.0005, 0.008, (t, k))
        turnover = np.abs(rng.normal(0.4, 0.2, (t, k)))
        cand_net = cost_grid(gross, turnover)
    if zero_col and k >= 2:
        for bp in COST_BPS:
            cand_net[bp] = cand_net[bp].copy()
            cand_net[bp][:, 0] = 0.0

    if varying_controls:
        ctrl_net = {}
        for bp in COST_BPS:
            b = rng.normal(0.0002, 0.01, (t, 5))
            b[:, -1] = 0.0
            ctrl_net[bp] = b
    else:
        b = rng.normal(0.0002, 0.01, (t, 5))
        b[:, -1] = 0.0
        ctrl_net = cost_grid(b, np.zeros_like(b))

    cand_names = tuple(f"C{i:02d}" for i in range(k))
    ctrl_names = ("v47", "W10-01", "SPY", "QQQ", "cash")
    times = np.arange(1, 1 + t, dtype=np.int64)
    audit = ExecutionAudit(0, 0.0, min(10, k), times, times + 1, times + 2)
    exposures = rng.normal(0.0, 0.2, (t, k, 3))
    sectors = ["tech", "tech", "banks"]
    candidates = DailyGrid(sessions, cand_names, cand_net)
    controls = DailyGrid(sessions, ctrl_names, ctrl_net)
    kwargs = {
        "audit": audit,
        "exposures": exposures,
        "sectors": sectors,
        "n_eff": max(k, 200),
        "trial_daily_sharpe_std": {bp: 0.05 for bp in COST_BPS} if k == 1 else None,
        "seed": seed,
    }
    return candidates, controls, kwargs


def _sharpe(x: np.ndarray, axis: int = 0) -> np.ndarray:
    return x.mean(axis=axis) * math.sqrt(252) / x.std(axis=axis, ddof=1)


def _assert_inference_parity(got: _inference.Inference, expected: _inference.Inference) -> None:
    assert got.n_eff == expected.n_eff
    assert got.seed == expected.seed
    assert got.groups == expected.groups and got.purge == expected.purge and got.embargo == expected.embargo
    assert got.draws == expected.draws == DRAWS
    assert got.block == expected.block == BLOCK
    assert got.trial_daily_sharpe_std == pytest.approx(expected.trial_daily_sharpe_std, rel=1e-13, abs=1e-13)
    assert len(got.dsr) == len(expected.dsr)
    for left, right in zip(got.dsr, expected.dsr, strict=True):
        if right is None:
            assert left is None
        else:
            assert left == pytest.approx(right, rel=1e-13, abs=1e-13)
    assert got.pbo == expected.pbo
    np.testing.assert_allclose(got.bootstrap_sharpe_ci, expected.bootstrap_sharpe_ci, rtol=1e-12, atol=1e-12)
    np.testing.assert_array_equal(got.bootstrap_prob_positive, expected.bootstrap_prob_positive)
    assert got.white_p == expected.white_p
    np.testing.assert_array_equal(got.family_max_p, expected.family_max_p)
    np.testing.assert_array_equal(got.romano_wolf_p, expected.romano_wolf_p)


def test_evaluate_shares_cscv_and_resampling_once_across_cost_tiers(monkeypatch):
    candidates, controls, kw = _make_grid_fixture(125, 4, seed=19)
    calls = {"cscv_plan": 0, "resample": 0}
    orig_plan = _inference._cscv_plan
    orig_resample = _inference._resample_many

    def tracked_plan(*args, **kwargs):
        calls["cscv_plan"] += 1
        return orig_plan(*args, **kwargs)

    def tracked_resample(*args, **kwargs):
        calls["resample"] += 1
        return orig_resample(*args, **kwargs)

    monkeypatch.setattr(_inference, "_cscv_plan", tracked_plan)
    monkeypatch.setattr(_inference, "_resample_many", tracked_resample)

    result = evaluate(candidates, controls, reference="W10-01", **kw)
    assert calls == {"cscv_plan": 1, "resample": 1}

    for bp in COST_BPS:
        r = candidates.net[bp]
        y = controls.net[bp][:, 1]
        excess = r - y[:, None] * result.tiers[bp].matched["W10-01"].multiplier
        standalone = selection_statistics(r, excess, n_eff=kw["n_eff"], seed=kw["seed"])
        _assert_inference_parity(result.tiers[bp].inference, standalone)


@pytest.mark.parametrize("t", [21, 22, 23, 24, 25])
@pytest.mark.parametrize("reference", ["cash", "W10-01"])
@pytest.mark.parametrize("non_affine", [False, True])
def test_shared_inference_exact_seed_and_tail_block_parity(t, reference, non_affine):
    candidates, controls, kw = _make_grid_fixture(
        t,
        4,
        seed=400 + t,
        non_affine=non_affine,
        varying_controls=non_affine,
        zero_col=(t == 23),
    )
    result = evaluate(candidates, controls, reference=reference, groups=4, purge=1, embargo=1, **kw)

    # Check literal circular-block-bootstrap & sign-block tapes on the non-zero columns.
    boot_rng, sign_rng = (np.random.default_rng(s) for s in np.random.SeedSequence(kw["seed"]).spawn(2))
    full, tail = divmod(t, BLOCK)
    starts = boot_rng.integers(t, size=(DRAWS, full + bool(tail)))
    tapes = ((starts[:, :, None] + np.arange(BLOCK)) % t).reshape(DRAWS, -1)[:, :t]
    n_blk = (t + BLOCK - 1) // BLOCK
    signs = np.repeat(sign_rng.integers(2, size=(DRAWS, n_blk)) * 2 - 1, BLOCK, axis=1)[:, :t]

    ref_idx = controls.names.index(reference)
    for bp in COST_BPS:
        r = candidates.net[bp]
        ref_col = controls.net[bp][:, ref_idx]
        excess = r - ref_col[:, None] * result.tiers[bp].matched[reference].multiplier
        standalone = selection_statistics(r, excess, n_eff=kw["n_eff"], groups=4, purge=1, embargo=1, seed=kw["seed"])
        inf = result.tiers[bp].inference
        _assert_inference_parity(inf, standalone)

        if t == 23 and not non_affine:
            # Verify against literal tape construction on non-zero columns too.
            active = slice(1, None)
            boot_lit = _sharpe(r[:, active][tapes], axis=1)
            np.testing.assert_allclose(
                inf.bootstrap_sharpe_ci[:, active], np.quantile(boot_lit, [0.025, 0.5, 0.975], axis=0), atol=1e-12
            )
            np.testing.assert_allclose(inf.bootstrap_prob_positive[active], (boot_lit > 0).mean(0))
            centered = (excess[tapes].mean(1) - excess.mean(0)).max(1)
            assert inf.white_p == pytest.approx((1 + (centered >= excess.mean(0).max() - 1e-12).sum()) / (1 + DRAWS))
            null_lit = _sharpe(signs[:, :, None] * excess[:, active], axis=1)
            obs_lit = _sharpe(excess[:, active])
            np.testing.assert_allclose(
                inf.family_max_p[active],
                (1 + (null_lit.max(1, keepdims=True) >= obs_lit - 1e-12).sum(0)) / (1 + DRAWS),
            )


@pytest.mark.parametrize(
    ("t", "groups", "purge", "embargo"),
    [
        (51, 2, 0, 0),
        (51, 6, 3, 3),
        (125, 4, 20, 20),
        (127, 10, 5, 5),
        (1511, 10, 5, 5),
    ],
)
def test_compressed_cscv_matches_cpcv_splits_across_edge_cases(t, groups, purge, embargo):
    seg_starts, masks, counts = _cscv_plan(t, groups, purge, embargo)
    splits = generate_cpcv_splits(t, groups, groups // 2, purge, embargo)
    dense = np.zeros((2, len(splits), t), dtype=np.float64)
    for i, split in enumerate(splits):
        dense[0, i, split.train_indices] = 1.0
        dense[1, i, split.test_indices] = 1.0

    # Expanding compressed segment masks back to session resolution must be bit-identical.
    seg_lens = np.diff(np.append(seg_starts, t))
    expanded = np.repeat(masks, seg_lens, axis=2)
    np.testing.assert_array_equal(expanded, dense)
    np.testing.assert_array_equal(counts, dense.sum(-1, keepdims=True))

    rng = np.random.default_rng(t + groups + purge + embargo)
    r = rng.normal(0.0005, 0.01, (t, 5))
    r[:, 0] = 0.0
    r[:, -1] = r[:, -2]
    totals_dense = dense @ np.column_stack((r, r**2))
    train_d, test_d = _inference._sharpe(totals_dense[..., :5], totals_dense[..., 5:], dense.sum(-1, keepdims=True))
    chosen_d = np.take_along_axis(test_d, train_d.argmax(axis=1, keepdims=True), axis=1)
    expected_pbo = float(np.mean((test_d > chosen_d).sum(1) >= (test_d < chosen_d).sum(1)))
    assert cscv_pbo(r, groups=groups, purge=purge, embargo=embargo) == expected_pbo


def test_compressed_cscv_preserves_validation_errors():
    r = np.random.default_rng(1).normal(0, 0.01, (20, 3))
    with pytest.raises(ValueError, match="CSCV requires"):
        cscv_pbo(r[:, :1], groups=4, purge=0, embargo=0)
    with pytest.raises(ValueError, match="CSCV requires"):
        cscv_pbo(r, groups=5, purge=0, embargo=0)
    with pytest.raises(ValueError, match="non-negative"):
        cscv_pbo(r, groups=4, purge=-1, embargo=0)
    with pytest.raises(ValueError, match="fewer than two sessions"):
        cscv_pbo(r, groups=10, purge=5, embargo=5)


def test_vectorized_dsr_matches_deflated_sharpe_ratio():
    rng = np.random.default_rng(91)
    r = rng.standard_t(df=4, size=(250, 8)) * 0.01 + 0.0005
    r[:, 0] = 0.0
    r[:, 1] = 0.002
    for n_eff in (1, 2, 200, 10_000):
        z_factor = _dsr_z_factor(n_eff)
        for std in (0.0, 0.04, 0.12):
            got = _dsr_tier(r, n_eff, std, z_factor)
            expected = tuple(deflated_sharpe_ratio(col, n_eff, std)[0] if np.ptp(col) else None for col in r.T)
            assert len(got) == len(expected)
            for left, right in zip(got, expected, strict=True):
                if right is None:
                    assert left is None
                else:
                    assert left == pytest.approx(right, rel=1e-14, abs=1e-14)

    # Low-precision float16 inputs must promote to float64 so fourth moments do not underflow to NaN.
    low_prec = np.tile(np.array([-0.01, 0.0, 0.01], dtype=np.float16), 20)[:, None]
    stats = selection_statistics(low_prec, low_prec, n_eff=1, seed=7)
    assert stats.dsr == (pytest.approx(0.5, abs=1e-12),)
    assert _dsr_tier(low_prec, 1, 0.0, 0.0) == (pytest.approx(deflated_sharpe_ratio(low_prec[:, 0], 1, 0.0)[0]),)


def test_locked_single_candidate_five_tier_evaluation(monkeypatch):
    candidates, controls, kw = _make_grid_fixture(125, 1, seed=55)
    calls = {"cscv_plan": 0, "resample": 0}
    orig_plan = _inference._cscv_plan
    orig_resample = _inference._resample_many

    monkeypatch.setattr(
        _inference,
        "_cscv_plan",
        lambda *a, **k: (calls.__setitem__("cscv_plan", calls["cscv_plan"] + 1), orig_plan(*a, **k))[1],
    )
    monkeypatch.setattr(
        _inference,
        "_resample_many",
        lambda *a, **k: (calls.__setitem__("resample", calls["resample"] + 1), orig_resample(*a, **k))[1],
    )

    result = evaluate(candidates, controls, reference="W10-01", **kw)
    assert calls == {"cscv_plan": 0, "resample": 1}
    for bp in COST_BPS:
        inf = result.tiers[bp].inference
        assert inf.pbo is None
        r = candidates.net[bp]
        y = controls.net[bp][:, 1]
        excess = r - y[:, None] * result.tiers[bp].matched["W10-01"].multiplier
        standalone = selection_statistics(
            r, excess, n_eff=kw["n_eff"], trial_daily_sharpe_std=kw["trial_daily_sharpe_std"][bp], seed=kw["seed"]
        )
        _assert_inference_parity(inf, standalone)
        np.testing.assert_array_equal(inf.family_max_p, inf.romano_wolf_p)


@pytest.mark.parametrize("t", [2, 3, 5, 19, 20, 25, 120])
def test_zero_risk_metrics_and_sliding_drawdown_match_reference(t):
    zero_ref = risk_metrics(np.zeros((t, 3), dtype=np.float64))
    zero_fast = _zero_risk_metrics(t, 3)
    assert set(zero_fast) == set(zero_ref)
    for key in zero_ref:
        assert zero_fast[key].dtype == zero_ref[key].dtype
        np.testing.assert_allclose(zero_fast[key], zero_ref[key], equal_nan=True)

    rng = np.random.default_rng(1000 + t)
    r = rng.normal(0.0005, 0.015, (t, 5))
    r[:, 0] = 0.0
    r[:, 1] = 0.001
    got = risk_metrics(r)
    nav = np.vstack((np.ones(5), np.cumprod(1 + r, axis=0)))
    worst = np.zeros(5)
    for lag in range(1, 21):
        if lag <= t:
            change = nav[lag:] / nav[:-lag] - 1
            worst = np.maximum(worst, -change.min(0))
        if lag in (1, 5, 20):
            np.testing.assert_allclose(got[f"worst_{lag}d_drawdown"], worst, rtol=1e-13, atol=1e-13)
            expected_ret = change.min(0) if t >= lag else np.full(5, np.nan)
            np.testing.assert_allclose(
                got[f"worst_{lag}d_return"], expected_ret, rtol=1e-13, atol=1e-13, equal_nan=True
            )


def test_device_backend_dispatch_preserves_cuda_tensor_path(monkeypatch):
    matmul_devices: list[str] = []
    synced: list[str] = []
    h2d_transfers: list[tuple[str, np.dtype, int]] = []

    class FakeDevice:
        def __init__(self, spec: str):
            self.spec = str(spec)
            self.type = self.spec.split(":", 1)[0]

        def __str__(self) -> str:
            return self.spec

    class FakeTensor:
        def __init__(self, data: np.ndarray, device: str):
            self._data = np.asarray(data)
            self.device = FakeDevice(device)
            self.is_cuda = self.device.type == "cuda"

        @property
        def T(self) -> FakeTensor:
            return FakeTensor(self._data.T, str(self.device))

        def reshape(self, *shape: int) -> FakeTensor:
            return FakeTensor(self._data.reshape(*shape), str(self.device))

        def to(self, dtype) -> FakeTensor:
            return FakeTensor(self._data.astype(dtype, copy=False), str(self.device))

        def detach(self) -> FakeTensor:
            return self

        def cpu(self) -> FakeTensor:
            return FakeTensor(self._data.copy(), "cpu")

        def numpy(self) -> np.ndarray:
            return self._data

        def item(self) -> float:
            return float(self._data.item())

        def __matmul__(self, other: FakeTensor) -> FakeTensor:
            assert isinstance(other, FakeTensor) and str(other.device) == str(self.device)
            assert self._data.dtype == np.float64 and other._data.dtype == np.float64
            matmul_devices.append(str(self.device))
            return FakeTensor(self._data @ other._data, str(self.device))

        def __add__(self, other: FakeTensor) -> FakeTensor:
            assert isinstance(other, FakeTensor) and str(other.device) == str(self.device)
            return FakeTensor(self._data + other._data, str(self.device))

        def __getitem__(self, idx):
            raw_idx = idx._data if isinstance(idx, FakeTensor) else idx
            return FakeTensor(self._data[raw_idx], str(self.device))

    def fake_as_tensor(x, device=None):
        arr = np.asarray(x)
        dev = str(device)
        if dev.startswith("cuda"):
            h2d_transfers.append((dev, arr.dtype, arr.nbytes))
        return FakeTensor(arr, dev)

    fake_torch = types.ModuleType("torch")
    fake_torch.__version__ = "2.6.0+fake"
    fake_torch.float64 = np.float64
    fake_torch.device = FakeDevice
    fake_torch.version = types.SimpleNamespace(cuda="13.0")
    fake_torch.cuda = types.SimpleNamespace(
        is_available=lambda: True,
        synchronize=lambda dev: synced.append(str(dev)),
        get_device_name=lambda _dev: "FakeGPU",
    )
    fake_torch.arange = lambda n, dtype=np.float64, device="cpu": FakeTensor(np.arange(n, dtype=dtype), str(device))
    fake_torch.as_tensor = fake_as_tensor
    monkeypatch.setitem(sys.modules, "torch", fake_torch)

    # Use T=127 (tail=2) to exercise both main bootstrap matmuls and tail indexing on the device backend.
    candidates, controls, kw = _make_grid_fixture(127, 4, seed=88)
    cpu_res = evaluate(candidates, controls, reference="W10-01", **kw)

    cuda_cands = DailyGrid(
        candidates.sessions,
        candidates.names,
        {bp: FakeTensor(candidates.net[bp], "cuda:0") for bp in COST_BPS},
    )
    with pytest.raises(ValueError, match="CUDA device explicitly"):
        evaluate(cuda_cands, controls, reference="W10-01", device="cpu", **kw)

    cpu_tensor_cands = DailyGrid(
        candidates.sessions,
        candidates.names,
        {bp: FakeTensor(candidates.net[bp], "cpu") for bp in COST_BPS},
    )
    matmul_devices.clear()
    cpu_tensor_res = evaluate(cpu_tensor_cands, controls, reference="W10-01", device="cpu", **kw)
    assert matmul_devices and all(dev == "cpu" for dev in matmul_devices)
    for bp in COST_BPS:
        _assert_inference_parity(cpu_tensor_res.tiers[bp].inference, cpu_res.tiers[bp].inference)

    matmul_devices.clear()
    synced.clear()
    h2d_transfers.clear()
    gpu_res = evaluate(cuda_cands, controls, reference="W10-01", device="cuda:0", **kw)
    assert gpu_res.device.startswith("cuda:0 FakeGPU")
    assert synced == ["cuda:0", "cuda:0"]
    assert matmul_devices and all(dev == "cuda:0" for dev in matmul_devices)
    # Compact uint8 counts and flips must cut CUDA H2D transfer volume well below dense float64 transfer.
    assert any(dtype == np.uint8 for _, dtype, _ in h2d_transfers)
    dense_f64_bytes = DRAWS * (127 + (127 + BLOCK - 1) // BLOCK) * 8
    total_h2d_bytes = sum(nbytes for _, _, nbytes in h2d_transfers)
    assert total_h2d_bytes < dense_f64_bytes // 4
    for bp in COST_BPS:
        _assert_inference_parity(gpu_res.tiers[bp].inference, cpu_res.tiers[bp].inference)

    # Also verify int16 counts transfer on T=1510 (full=302 > 255).
    assert _counts_dtype(150, None) == np.dtype(np.float64)
    assert _counts_dtype(150, "cuda:0") == np.dtype(np.uint8)
    assert _counts_dtype(255, "cuda:0") == np.dtype(np.uint8)
    assert _counts_dtype(256, "cuda:0") == np.dtype(np.int16)
    assert _counts_dtype(302, "cuda:0") == np.dtype(np.int16)
    assert _counts_dtype(32_767, "cuda:0") == np.dtype(np.int16)
    assert _counts_dtype(32_768, "cuda:0") == np.dtype(np.int32)

    h2d_transfers.clear()
    rng_wide = np.random.default_rng(1510)
    r_1510 = [rng_wide.normal(0.0005, 0.01, (1510, 2))]
    gpu_1510 = selection_statistics_many(r_1510, r_1510, n_eff=2, seed=17, device="cuda:0")
    cpu_1510 = selection_statistics_many(r_1510, r_1510, n_eff=2, seed=17, device=None)
    _assert_inference_parity(gpu_1510[0], cpu_1510[0])
    assert any(dtype == np.int16 for _, dtype, _ in h2d_transfers)
    assert any(dtype == np.uint8 for _, dtype, _ in h2d_transfers)
    assert sum(nbytes for _, _, nbytes in h2d_transfers) < (DRAWS * (1510 + 302) * 8) // 3


def test_five_tier_1510x64_bounded_memory_and_tier_parity():
    candidates, controls, kw = _make_grid_fixture(1510, 64, seed=113)
    _ = xcals.get_calendar("XNYS")
    tracemalloc.start()
    result = evaluate(candidates, controls, reference="W10-01", **kw)
    _, peak_bytes = tracemalloc.get_traced_memory()
    tracemalloc.stop()
    assert peak_bytes < 160 * 1024 * 1024

    for bp in (0.5, 5):
        r = candidates.net[bp]
        y = controls.net[bp][:, 1]
        excess = r - y[:, None] * result.tiers[bp].matched["W10-01"].multiplier
        standalone = selection_statistics(r, excess, n_eff=kw["n_eff"], seed=kw["seed"])
        _assert_inference_parity(result.tiers[bp].inference, standalone)


def test_five_tier_1510x10_bounded_memory_and_shared_speedup():
    # Chunk sizing stays strictly bounded even for very long histories or wide families.
    for t_large, cols in ((1510, 645), (10_000, 645), (50_000, 1000)):
        bytes_per_row = 8 * (t_large + 2 * (t_large // BLOCK) + cols)
        c = _chunk_size(DRAWS, bytes_per_row)
        assert 1 <= c <= DRAWS
        if bytes_per_row <= _CHUNK_BYTES:
            assert c * bytes_per_row <= _CHUNK_BYTES

    candidates, controls, kw = _make_grid_fixture(1510, 10, seed=105)
    # Warm calendar cache once, then measure bounded tracemalloc peak on full 5-tier 1,510x10 evaluation.
    _ = xcals.get_calendar("XNYS")
    tracemalloc.start()
    result = evaluate(candidates, controls, reference="W10-01", **kw)
    _, peak_bytes = tracemalloc.get_traced_memory()
    tracemalloc.stop()
    assert peak_bytes < 128 * 1024 * 1024

    # Shared 5-tier inference must be faster than 5 separate single-tier selection_statistics calls.
    rs = [candidates.net[bp] for bp in COST_BPS]
    ref_col = controls.net[COST_BPS[0]][:, 1]
    scales = [result.tiers[bp].matched["W10-01"].multiplier for bp in COST_BPS]
    exs = [r - ref_col[:, None] * s for r, s in zip(rs, scales, strict=True)]
    ref_specs = [(ref_col, s) for s in scales]

    seq_times = []
    bat_times = []
    for _ in range(2):
        t0 = time.perf_counter()
        seq = [selection_statistics(r, e, n_eff=kw["n_eff"], seed=kw["seed"]) for r, e in zip(rs, exs, strict=True)]
        seq_times.append(time.perf_counter() - t0)

        t0 = time.perf_counter()
        bat = selection_statistics_many(rs, exs, n_eff=kw["n_eff"], seed=kw["seed"], ref_specs=ref_specs)
        bat_times.append(time.perf_counter() - t0)

    for left, right in zip(bat, seq, strict=True):
        _assert_inference_parity(left, right)
    assert min(seq_times) / min(bat_times) > 1.3


def _literal_resample_oracle(
    returns: np.ndarray,
    excess: np.ndarray,
    *,
    seed: int,
) -> tuple[np.ndarray, np.ndarray, float, np.ndarray, np.ndarray]:
    """Independent literal-tape reference oracle for bootstrap CI, prob_pos, White, family-max and Romano-Wolf."""
    r = np.asarray(returns, dtype=np.float64)
    e = np.asarray(excess, dtype=np.float64)
    t, _k = r.shape
    full, tail = divmod(t, BLOCK)
    boot_rng, sign_rng = (np.random.default_rng(s) for s in np.random.SeedSequence(seed).spawn(2))

    starts = boot_rng.integers(t, size=(DRAWS, full + bool(tail)))
    tapes = ((starts[:, :, None] + np.arange(BLOCK)) % t).reshape(DRAWS, -1)[:, :t]
    r_draws = r[tapes]
    boot_sr = _inference._sharpe(r_draws.sum(axis=1), (r_draws**2).sum(axis=1), t)
    boot_ci = np.quantile(boot_sr, [0.025, 0.5, 0.975], axis=0)
    prob_pos = (boot_sr > 0.0).mean(axis=0)

    orig_sum = e.sum(axis=0)
    obs_white = float(orig_sum.max())
    tol_white = 1e-12 + 1e-12 * abs(obs_white)
    centered_max = (e[tapes].sum(axis=1) - orig_sum).max(axis=1)
    white_p = float((1 + np.count_nonzero((obs_white - centered_max) <= tol_white)) / (1 + DRAWS))

    n_blk = (t + BLOCK - 1) // BLOCK
    flips = np.repeat(sign_rng.integers(2, size=(DRAWS, n_blk)) * 2 - 1, BLOCK, axis=1)[:, :t]
    e_sq = (e**2).sum(axis=0)
    null_sr = _inference._sharpe((flips[:, :, None] * e[None, :, :]).sum(axis=1), e_sq, t)
    observed = _inference._sharpe(orig_sum, e_sq, t)
    order = np.argsort(-observed, kind="stable")
    tol = 1e-12 + 1e-12 * np.abs(observed)
    running = np.full(DRAWS, -np.inf)
    step_p = np.empty(len(observed), dtype=np.float64)
    for pos in range(len(order) - 1, -1, -1):
        idx = order[pos]
        running = np.maximum(running, null_sr[:, idx])
        step_p[pos] = (1 + np.count_nonzero((observed[idx] - running) <= tol[idx])) / (1 + DRAWS)
    family_max_p = (1 + np.count_nonzero((observed[:, None] - running[None, :]) <= tol[:, None], axis=1)) / (1 + DRAWS)
    romano_wolf_p = np.empty_like(observed)
    romano_wolf_p[order] = np.maximum.accumulate(step_p)
    return boot_ci, prob_pos, white_p, family_max_p, romano_wolf_p


@pytest.mark.parametrize("t", [5, 6, 7, 8, 9, 15, 23])
def test_degenerate_zero_variance_ties_and_short_remainders_match_literal_oracle(t):
    rng = np.random.default_rng(700 + t)
    r = np.zeros((t, 7), dtype=np.float64)
    # col 0: all zero; col 1: constant positive; col 2: constant negative
    r[:, 1] = 0.004
    r[:, 2] = -0.003
    # col 3: block-aligned alternating +-c (hits max_abs_u == 1.0 degenerate sign-flip branch)
    block_signs = np.where((np.arange(t) // BLOCK) % 2 == 0, 1.0, -1.0)
    r[:, 3] = 0.005 * block_signs
    # col 4 & 5: exact tied stochastic columns; col 6: tiny nonzero mean (1e-160) with unit variance
    r[:, 4] = rng.normal(0.001, 0.012, t)
    r[:, 5] = r[:, 4]
    alt = np.where(np.arange(t) % 2 == 0, 1.0, -1.0)
    r[:, 6] = alt + 1e-160

    e = r.copy()
    e[:, 4] -= 0.0007
    e[:, 5] = e[:, 4]

    got = selection_statistics(r, e, n_eff=7, groups=2, purge=0, embargo=0, seed=31)
    ci, prob_pos, white_p, fmax_p, rw_p = _literal_resample_oracle(r, e, seed=31)
    np.testing.assert_allclose(got.bootstrap_sharpe_ci, ci, rtol=1e-12, atol=1e-12)
    np.testing.assert_array_equal(got.bootstrap_prob_positive, prob_pos)
    assert got.white_p == white_p
    np.testing.assert_array_equal(got.family_max_p, fmax_p)
    np.testing.assert_array_equal(got.romano_wolf_p, rw_p)
    # Zero and constant columns must have zero bootstrap CI and prob_pos == 0.
    np.testing.assert_array_equal(got.bootstrap_sharpe_ci[:, :3], 0.0)
    np.testing.assert_array_equal(got.bootstrap_prob_positive[:3], 0.0)
    # Tied columns keep identical p-values.
    assert got.family_max_p[4] == got.family_max_p[5]
    assert got.romano_wolf_p[4] == got.romano_wolf_p[5]


def test_family_permutations_and_mixed_multiple_references_match_oracle():
    t, k = 33, 6
    rng = np.random.default_rng(909)
    rs = [rng.normal(0.0005, 0.01, (t, k)) for _ in range(4)]
    for r in rs:
        r[:, 2] = r[:, 1]  # tied columns
        r[:, 5] = 0.0  # zero column
    ref_a = rng.normal(0.0002, 0.01, t)
    ref_b = rng.normal(-0.0001, 0.012, t)
    scales = [rng.uniform(0.4, 1.4, k) for _ in range(4)]
    ref_specs = [
        (None, np.zeros(k)),
        (ref_a, scales[1]),
        (ref_b, scales[2]),
        (ref_a, scales[3]),
    ]
    exs = [
        rs[0],
        rs[1] - ref_a[:, None] * scales[1],
        rs[2] - ref_b[:, None] * scales[2],
        rs[3] - ref_a[:, None] * scales[3],
    ]

    # Mixed None + multiple distinct references via ref_specs must match non-factored excess_list and oracle.
    res_specs = selection_statistics_many(rs, exs, n_eff=10, groups=4, purge=1, embargo=1, seed=29, ref_specs=ref_specs)
    res_direct = selection_statistics_many(rs, exs, n_eff=10, groups=4, purge=1, embargo=1, seed=29, ref_specs=None)
    for m in range(4):
        _assert_inference_parity(res_specs[m], res_direct[m])
        ci, prob_pos, white_p, fmax_p, rw_p = _literal_resample_oracle(rs[m], exs[m], seed=29)
        np.testing.assert_allclose(res_specs[m].bootstrap_sharpe_ci, ci, rtol=1e-12, atol=1e-12)
        np.testing.assert_array_equal(res_specs[m].bootstrap_prob_positive, prob_pos)
        assert res_specs[m].white_p == white_p
        np.testing.assert_array_equal(res_specs[m].family_max_p, fmax_p)
        np.testing.assert_array_equal(res_specs[m].romano_wolf_p, rw_p)

    # Permuting columns in the family must permute every column-indexed statistic identically.
    perm = np.array([3, 5, 0, 2, 4, 1])
    rs_perm = [r[:, perm] for r in rs]
    exs_perm = [e[:, perm] for e in exs]
    specs_perm = [(ref, sc[perm]) for ref, sc in ref_specs]
    res_perm = selection_statistics_many(
        rs_perm, exs_perm, n_eff=10, groups=4, purge=1, embargo=1, seed=29, ref_specs=specs_perm
    )
    for m in range(4):
        orig, moved = res_specs[m], res_perm[m]
        assert moved.pbo == orig.pbo
        assert moved.white_p == orig.white_p
        assert moved.trial_daily_sharpe_std == pytest.approx(orig.trial_daily_sharpe_std, rel=1e-14, abs=1e-14)
        for new_idx, old_idx in enumerate(perm):
            if orig.dsr[old_idx] is None:
                assert moved.dsr[new_idx] is None
            else:
                assert moved.dsr[new_idx] == pytest.approx(orig.dsr[old_idx], rel=1e-14, abs=1e-14)
        np.testing.assert_allclose(moved.bootstrap_sharpe_ci, orig.bootstrap_sharpe_ci[:, perm], rtol=1e-12, atol=1e-12)
        np.testing.assert_array_equal(moved.bootstrap_prob_positive, orig.bootstrap_prob_positive[perm])
        np.testing.assert_array_equal(moved.family_max_p, orig.family_max_p[perm])
        np.testing.assert_array_equal(moved.romano_wolf_p, orig.romano_wolf_p[perm])


def test_selection_statistics_many_validation_errors():
    rng = np.random.default_rng(13)
    good = rng.normal(0.0, 0.01, (20, 3))
    with pytest.raises(ValueError, match="aligned finite returns"):
        selection_statistics_many([], [], n_eff=3)
    with pytest.raises(ValueError, match="aligned finite returns"):
        selection_statistics_many([good], [good, good], n_eff=3)
    with pytest.raises(ValueError, match="aligned finite returns"):
        selection_statistics_many([good[: BLOCK - 1]], [good[: BLOCK - 1]], n_eff=3)
    with pytest.raises(ValueError, match="aligned finite returns"):
        selection_statistics_many([good[:, :0]], [good[:, :0]], n_eff=1)
    with pytest.raises(ValueError, match="aligned finite returns"):
        selection_statistics_many([good], [good], n_eff=2)
    with pytest.raises(ValueError, match="aligned finite returns"):
        selection_statistics_many([good], [good[:, :2]], n_eff=3)
    bad_nan = good.copy()
    bad_nan[0, 0] = np.nan
    with pytest.raises(ValueError, match="aligned finite returns"):
        selection_statistics_many([bad_nan], [good], n_eff=3)
    with pytest.raises(ValueError, match="dispersion"):
        selection_statistics_many([good], [good], n_eff=3, trial_daily_sharpe_stds=(0.1, 0.2))
    with pytest.raises(ValueError, match="dispersion"):
        selection_statistics_many([good], [good], n_eff=3, trial_daily_sharpe_stds=(-0.1,))
    with pytest.raises(ValueError, match="dispersion"):
        selection_statistics_many([good[:, :1]], [good[:, :1]], n_eff=5)


@pytest.mark.parametrize(
    ("t", "k", "max_mib"),
    [
        (753, 4, 24),
        (1510, 10, 28),
        (1510, 64, 56),
    ],
)
def test_resample_many_tight_peak_memory_bounds(t, k, max_mib):
    rng = np.random.default_rng(2000 + t + k)
    gross = rng.normal(0.0005, 0.008, (t, k))
    turnover = np.abs(rng.normal(0.4, 0.2, (t, k)))
    rs = [gross - turnover * (bp / 20_000) for bp in COST_BPS]
    ref = rng.normal(0.0002, 0.01, t)
    scales = [r.std(axis=0, ddof=1) / float(ref.std(ddof=1)) for r in rs]
    exs = [r - ref[:, None] * s for r, s in zip(rs, scales, strict=True)]
    ref_specs = [(ref, s) for s in scales]

    tracemalloc.start()
    _inference._resample_many(rs, exs, 73, None, ref_specs=ref_specs)
    _, peak_bytes = tracemalloc.get_traced_memory()
    tracemalloc.stop()
    assert peak_bytes < max_mib * 1024 * 1024
