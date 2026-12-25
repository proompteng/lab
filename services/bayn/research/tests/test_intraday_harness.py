from __future__ import annotations

import asyncio
import hashlib
import io
import json
import math
import sys
import tempfile
from collections import deque
from contextlib import asynccontextmanager, redirect_stderr, redirect_stdout
from dataclasses import replace

import numpy as np
import pytest
from mcp.shared.exceptions import McpError
from mcp.types import ErrorData

from bayn_research.intraday.cli import main
from bayn_research.intraday.colab_intraday import (
    EXECUTE_WINDOW_LIMIT,
    EXECUTE_WINDOW_SECONDS,
    MIN_CHUNK_BYTES,
    ColabFailure,
    run_colab,
)
from bayn_research.validation.cpcv import generate_cpcv_splits

torch = pytest.importorskip("torch")

from bayn_research.intraday import gates as intraday_gates  # noqa: E402
from bayn_research.intraday.dataset import load_dataset  # noqa: E402
from bayn_research.intraday.freeze import unlock_oos_after_freeze, write_freeze, write_receipt  # noqa: E402
from bayn_research.intraday.gates import (  # noqa: E402
    circular_bootstrap,
    cscv_pbo,
    evaluate,
    family_max_pvalues,
    verify_signal_causality,
    wave7_gates,
)

DEVICES = ["cpu", "cuda"] if torch.cuda.is_available() else ["cpu"]


def _sha(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


def _pack(lengths=(4, 2), n=1, start="2024-01-02"):
    t, b = len(lengths), max(lengths)
    base = np.full((t, n), 128, np.float32)
    relative = np.zeros((t, n, b, 5), np.float16)
    vol = np.full((t, n, b), np.log1p(100), np.float16)
    for d, length in enumerate(lengths):
        relative[d, :, length:] = np.nan
        vol[d, :, length:] = np.nan
    return {
        "dates": np.busday_offset(start, np.arange(t)).astype(str),
        "symbols": np.array([f"S{i}" for i in range(n)]),
        "max_bars": np.array(lengths, np.int16),
        "open_px": base,
        "rel_ohlcvw": relative,
        "log1p_vol": vol,
    }


def _load(path, pack, device="cpu"):
    np.savez_compressed(path, **pack)
    return load_dataset(path, _sha(path), device=device)


@pytest.mark.parametrize(("regular", "half"), [(78, 42), (390, 210), (13, 7)])
def test_compact_reconstruction_and_every_late_price_field(tmp_path, regular, half):
    data = _pack([regular, half], n=2)
    path = tmp_path / "bars.npz"
    data["rel_ohlcvw"][0, 1, 1] = [0.125, 0.25, -0.25, -0.125, 0]
    panel = _load(path, data)
    assert panel.ohlcvw.dtype == panel.volume.dtype == torch.float32
    assert panel.ohlcvw[0, 1, 1].tolist() == [144, 160, 96, 112, 128]
    assert panel.volume[0, 0, 1].item() == pytest.approx(100, rel=0.002)
    assert panel.ohlcvw[1, :, half:].isnan().all()
    assert panel.sha256 == _sha(path)
    with pytest.raises(ValueError, match="SHA-256"):
        load_dataset(path, "0" * 64)
    for channel in range(5):
        data["rel_ohlcvw"][1, 0, half, channel] = 0
        with pytest.raises(ValueError, match="beyond max_bars"):
            _load(path, data)
        data["rel_ohlcvw"][1, 0, half, channel] = np.nan


@pytest.mark.parametrize(
    ("key", "bad"),
    [
        ("dates", ["2024-01-03", "2024-01-02"]),
        ("dates", ["2024-01-01", "2024-01-01"]),
        ("dates", ["2024-02-30", "2024-03-01"]),
        ("symbols", ["X", "X"]),
        ("open_px", np.ones((2, 1), np.float64)),
        ("max_bars", np.array([0, 1], np.int16)),
        ("max_bars", np.array([4, 5], np.int16)),
        ("rel_ohlcvw", np.ones((2, 1, 4, 4), np.float16)),
        ("log1p_vol", np.ones((2, 1, 3), np.float16)),
    ],
)
def test_schema_rejected(tmp_path, key, bad):
    with pytest.raises(ValueError):
        _load(tmp_path / "invalid.npz", _pack() | {key: bad})


def test_s3_requires_a_pin_and_verifies_staged_bytes(monkeypatch):
    from pyarrow import fs

    payload = io.BytesIO()
    np.savez(payload, **_pack())
    raw = payload.getvalue()

    class Store:
        def open_input_stream(self, path, *, compression):
            assert path == "test-bucket/research/dev.npz" and compression is None
            return io.BytesIO(raw)

    monkeypatch.setattr(fs, "S3FileSystem", Store)
    uri = "s3://test-bucket/research/dev.npz"
    with pytest.raises(ValueError, match="pinned"):
        load_dataset(uri)
    with pytest.raises(ValueError, match="mismatch"):
        load_dataset(uri, "0" * 64)
    assert load_dataset(uri, hashlib.sha256(raw).hexdigest()).max_bars.tolist() == [4, 2]


@pytest.mark.parametrize("device", DEVICES)
def test_next_open_to_next_open_or_scheduled_close_and_costs(tmp_path, device):
    data = _pack()
    data["open_px"][1, 0] = 512
    data["rel_ohlcvw"][0, 0, 2, 0] = 0.125
    data["rel_ohlcvw"][0, 0, 3, 3] = -0.25
    data["rel_ohlcvw"][1, 0, 1, 3] = -0.125
    panel = _load(tmp_path / "bars.npz", data, device)
    assert panel.open.device.type == device
    w = torch.tensor([[[1.0, 0, -0.5, 0]], [[0.5, 0, 0, 0]]])
    result = evaluate(panel, w)
    # Exit the long at 144, sell short at 128, cover at 96. Ignore the overnight jump to 512.
    assert result.daily_turnover.tolist() == [3, 1]
    assert result.total_round_trips == 3 and result.rt_per_year == 378
    assert result.summary()["flat_overnight"] is True
    assert result.nonzero_close_targets == 0
    assert set(result.net_returns) == {1, 2, 3, 5}
    for bp in (1, 2, 3, 5):
        expected = np.array([1.125**2 - 1, -0.0625]) - bp * np.array([1.5, 0.5]) / 10_000
        np.testing.assert_allclose(result.net_returns[bp].cpu(), expected, atol=1e-14, rtol=0)
        growth = np.prod(1 + expected)
        assert result.metrics[bp] == pytest.approx(
            {
                "net": growth - 1,
                "sharpe": expected.mean() * math.sqrt(252) / expected.std(ddof=1),
                "calmar": (growth**126 - 1) / -expected[1],
                "maxdd": -expected[1],
                "sortino": expected.mean() * math.sqrt(504) / -expected[1],
                "win_rate": 0.5,
            }
        )
    panel.ohlcvw[1, 0, 1, 3] = torch.nan
    with pytest.raises(ValueError, match="execution mark"):
        evaluate(panel, w)
    assert evaluate(panel, w.zero_()).metrics[1]["sharpe"] is None


def test_flatness_turnover_and_channel_budget(tmp_path):
    panel = _load(tmp_path / "bars.npz", _pack(n=11))
    w = torch.zeros_like(panel.open)
    w[0, :10, :3] = torch.tensor([0.1, 0.05, -0.05])
    result = evaluate(panel, w)
    assert result.max_active_symbols == 10 and result.summary()["max_ws_channels"] == 30
    assert result.total_round_trips == 20
    assert result.daily_turnover.tolist() == pytest.approx([3.0, 0.0])
    w[0, 10, 0] = 0.01
    with pytest.raises(ValueError, match="33 WS channels"):
        evaluate(panel, w)
    for day, bar in ((0, 3), (1, 1), (1, 2), (1, 3)):
        w.zero_()[day, 0, bar] = 1e-15
        with pytest.raises(ValueError, match="flat overnight"):
            evaluate(panel, w)
    single = _load(tmp_path / "one.npz", _pack([1]))
    assert evaluate(single, torch.zeros_like(single.open)).net_returns[1].item() == 0


def test_canary_rejects_future_price_volume_and_session_leakage(tmp_path):
    panel = _load(tmp_path / "bars.npz", _pack(n=2))
    verify_signal_causality(lambda p: p.close.nan_to_num().cumsum(-1), panel)
    for leaky in (
        lambda p: p.close.nan_to_num().roll(-1, -1),
        lambda p: p.volume.nan_to_num().roll(-1, -1),
        lambda p: p.open_px.roll(-1, 0)[..., None].expand_as(p.open),
    ):
        with pytest.raises(AssertionError, match="lookahead"):
            verify_signal_causality(leaky, panel)


@pytest.mark.parametrize("device", DEVICES)
def test_exact_full_family_statistics_against_independent_reference(device):
    rng = np.random.default_rng(53)
    x = rng.normal(size=(7, 103)) * 0.01
    r = torch.from_numpy(x).to(device)

    def sharpe(y):
        return math.sqrt(252) * y.mean(-1) / y.std(-1, ddof=1)

    failed = []
    for split in generate_cpcv_splits(103, 6, 3, purge_sessions=4, embargo_sessions=2):
        winner = sharpe(x[:, split.train_indices]).argmax()
        ranks = sharpe(x[:, split.test_indices])
        failed.append(ranks[winner] <= np.median(ranks))
    assert cscv_pbo(r, groups=6, purge=4, embargo=2) == pytest.approx(np.mean(failed), abs=1e-8)

    # Use the same seeded draws but expand every session rather than reducing sufficient statistics.
    starts = torch.randint(103, (10_000, 21), generator=torch.Generator().manual_seed(0)).numpy()
    indices = (starts[..., None] + np.arange(5)).reshape(10_000, -1)[:, :103] % 103
    sr = sharpe(x[0, indices])
    boot = circular_bootstrap(r[0])
    assert boot["boot_p"] == pytest.approx(np.mean(sr > 0), abs=1e-8)
    np.testing.assert_allclose(boot["sharpe_ci"], np.quantile(sr, [0.05, 0.5, 0.95]), atol=1e-8, rtol=0)

    flips = torch.randint(2, (500, 21), generator=torch.Generator().manual_seed(0)).numpy()
    signs = np.repeat(2 * flips - 1, 5, axis=1)[:, :103]
    null = sharpe(x[None] * signs[:, None]).max(1)
    expected = (1 + (null[:, None] >= sharpe(x)).sum(axis=0)) / 501
    for device in DEVICES:
        np.testing.assert_array_equal(family_max_pvalues(r.to(device), draws=500).numpy(), expected)


def test_selection_adjustment_rejects_noise_and_accepts_persistent_edge():
    family = torch.randn(9, 303, dtype=torch.float64, generator=torch.Generator().manual_seed(0)) * 0.01
    best = (family.mean(1) / family.std(1)).argmax()
    assert cscv_pbo(family) >= 0.15
    assert circular_bootstrap(family[best])["boot_p"] < 0.95
    assert family_max_pvalues(family)[best] > 0.10
    family[best] += 0.005
    assert cscv_pbo(family) < 0.15
    assert circular_bootstrap(family[best])["boot_p"] >= 0.95
    assert family_max_pvalues(family)[best] < 0.05
    assert (family_max_pvalues(torch.zeros_like(family)) == 1).all()
    with pytest.raises(ValueError, match="two arms"):
        cscv_pbo(family[:1])
    with pytest.raises(ValueError, match="after purging"):
        cscv_pbo(family, purge=303, embargo=303)


def _reference_circular_bootstrap(returns: torch.Tensor, *, draws: int, block: int, seed: int) -> dict:
    r = returns.detach().cpu().double()
    t = len(r)
    rng = torch.Generator(device="cpu").manual_seed(seed)
    full, tail = divmod(t, block)
    starts = torch.randint(t, (draws, full + bool(tail)), generator=rng, device="cpu")
    offsets = torch.arange(block)
    indices = (starts[:, :, None] + offsets).reshape(draws, -1)[:, :t] % t
    sampled = r[indices]
    total = sampled.sum(1)
    squares = sampled.square().sum(1)
    centered = squares - total.square() / t
    std = (centered.clamp_min(0) / (t - 1)).sqrt()
    sharpe = torch.where(centered > squares * 1e-14, total / t / std * math.sqrt(252), 0.0)
    ci = torch.quantile(sharpe, torch.tensor([0.05, 0.50, 0.95], dtype=torch.float64))
    return {"boot_p": (sharpe > 0).double().mean().item(), "sharpe_ci": ci.tolist()}


def _reference_family_max_pvalues(family: torch.Tensor, *, draws: int, block: int, seed: int) -> torch.Tensor:
    r = family.detach().cpu().double()
    t = r.size(1)
    rng = torch.Generator(device="cpu").manual_seed(seed)
    n_blocks = (t + block - 1) // block
    flips = torch.randint(2, (draws, n_blocks), generator=rng, device="cpu").double() * 2 - 1
    sums = torch.nn.functional.pad(r, (0, -t % block)).reshape(len(r), -1, block).sum(2)
    squares = r.square().sum(1)

    def ref_sharpe(total: torch.Tensor) -> torch.Tensor:
        centered = squares - total.square() / t
        std = (centered.clamp_min(0) / (t - 1)).sqrt()
        return torch.where(centered > squares * 1e-14, total / t / std * math.sqrt(252), 0.0)

    observed = ref_sharpe(r.sum(1))
    null = ref_sharpe(flips @ sums.T).amax(1, keepdim=True)
    exceed = (null >= observed) | torch.isclose(null, observed, rtol=1e-12, atol=1e-12)
    return (1 + exceed.sum(dim=0)).double() / (draws + 1)


def test_bounded_gates_preserve_exact_cpu_rng_stream_across_chunks_and_dtypes():
    for high, dtypes in ((2, (torch.int8, torch.float64)), (753, (torch.int32,)), (1510, (torch.int32,))):
        for cols in (1, 7, 151, 302):
            ref = torch.randint(high, (137, cols), generator=torch.Generator(device="cpu").manual_seed(19))
            for dt in dtypes:
                for chunk in (1, 13, 64, 137):
                    gen = torch.Generator(device="cpu").manual_seed(19)
                    buf = torch.empty((chunk, cols), dtype=dt)
                    parts = []
                    for start in range(0, 137, chunk):
                        size = min(chunk, 137 - start)
                        torch.randint(high, (size, cols), generator=gen, out=buf[:size])
                        parts.append(buf[:size].to(torch.int64).clone())
                    assert torch.equal(ref, torch.cat(parts, dim=0))


@pytest.mark.parametrize(
    ("t", "block", "draws", "seed"),
    [
        (2, 1, 64, 0),
        (2, 2, 64, 1),
        (5, 5, 50, 2),
        (7, 5, 128, 3),
        (11, 4, 1, 4),
        (13, 13, 73, 5),
        (37, 1, 97, 6),
        (103, 5, 250, 7),
        (105, 5, 250, 8),
    ],
)
def test_bounded_gates_match_reference_on_tails_boundary_blocks_and_batch_counts(monkeypatch, t, block, draws, seed):
    rng = np.random.default_rng(1000 + t * 31 + block * 7 + seed)
    x = rng.normal(loc=0.0004, scale=0.01, size=(5, t))
    x[0] += 0.001
    fam = torch.from_numpy(x)

    ref_boot = _reference_circular_bootstrap(fam[0], draws=draws, block=block, seed=seed)
    ref_perm = _reference_family_max_pvalues(fam, draws=draws, block=block, seed=seed)

    # Check both default single-batch and forced small-chunk multi-batch (including chunk=1 and uneven remainder).
    for chunk_bytes in (intraday_gates._CHUNK_BYTES, 1024, 1):
        monkeypatch.setattr(intraday_gates, "_CHUNK_BYTES", chunk_bytes)
        got_boot = circular_bootstrap(fam[0], draws=draws, block=block, seed=seed)
        assert got_boot["boot_p"] == ref_boot["boot_p"]
        np.testing.assert_allclose(got_boot["sharpe_ci"], ref_boot["sharpe_ci"], atol=1e-13, rtol=0)

        got_perm = family_max_pvalues(fam, draws=draws, block=block, seed=seed)
        np.testing.assert_array_equal(got_perm.numpy(), ref_perm.numpy())


def test_bounded_gates_handle_ties_degenerate_arms_extreme_scales_and_ribbon_fallback(monkeypatch):
    rng = np.random.default_rng(909)
    base = rng.normal(0.0, 0.01, size=67)

    # 1. Zero, constant, near-constant (around 1e-14 variance cutoff), identical, and negated arms.
    const_pos = np.full(67, 0.01)
    const_neg = np.full(67, -0.01)
    near_const_below = np.full(67, 1.0)
    near_const_below[0] += 1e-9  # centered / squares ~ 1.5e-20 <= 1e-14
    near_const_above = np.full(67, 1.0)
    near_const_above[0] += 1e-5  # centered / squares ~ 1.5e-12 > 1e-14
    mixed = torch.from_numpy(
        np.stack([np.zeros(67), const_pos, const_neg, near_const_below, near_const_above, base, base, -base])
    )

    # Constant / zero bootstrap inputs always yield zero Sharpe.
    for deg in (mixed[0], mixed[1], mixed[2], mixed[3]):
        boot = circular_bootstrap(deg, draws=100, block=5, seed=3)
        assert boot == {"boot_p": 0.0, "sharpe_ci": [0.0, 0.0, 0.0]}

    # Mixed degenerate + tie family across default and forced multi-batch.
    for block in (1, 5, 67):
        ref = _reference_family_max_pvalues(mixed, draws=120, block=block, seed=11)
        for chunk_bytes in (intraday_gates._CHUNK_BYTES, 512):
            monkeypatch.setattr(intraday_gates, "_CHUNK_BYTES", chunk_bytes)
            got = family_max_pvalues(mixed, draws=120, block=block, seed=11)
            np.testing.assert_array_equal(got.numpy(), ref.numpy())

    # 2. All-negative family with one constant-negative arm (null clamps to 0.0 on all-same-sign draws).
    neg_fam = torch.from_numpy(np.stack([-np.abs(base) - 0.005, const_neg, -np.abs(base) - 0.002]))
    ref_neg = _reference_family_max_pvalues(neg_fam, draws=80, block=67, seed=4)
    np.testing.assert_array_equal(family_max_pvalues(neg_fam, draws=80, block=67, seed=4).numpy(), ref_neg.numpy())

    # 3. Razor-edge isclose ribbon fallback: null draw lands inside the +/-3e-14 u-ribbon around observed - tol.
    arm1 = torch.tensor([0.02, -0.01, 0.015, -0.005, 0.01, -0.002], dtype=torch.float64)
    flipped = torch.tensor([0.02, -0.01, 0.015, 0.005, -0.01, 0.002], dtype=torch.float64)
    s_flip = intraday_gates._sharpe(flipped.sum(), flipped.square().sum(), 6).item()
    base0 = torch.tensor([0.01, 0.01, -0.005, 0.01, 0.01, -0.005], dtype=torch.float64)
    lo, hi = 0.0, 0.05
    for _ in range(80):
        mid = 0.5 * (lo + hi)
        cand = base0.clone()
        cand[0] = cand[3] = mid
        s = intraday_gates._sharpe(cand.sum(), cand.square().sum(), 6).item()
        if s - (1e-12 + 1e-12 * abs(s)) < s_flip:
            lo = mid
        else:
            hi = mid
    arm0 = base0.clone()
    arm0[0] = arm0[3] = lo
    ribbon_fam = torch.stack([arm0, arm1])
    fallback_calls = 0
    orig_exact = intraday_gates._exact_exceed_counts

    def spy_exact(*args, **kwargs):
        nonlocal fallback_calls
        fallback_calls += 1
        return orig_exact(*args, **kwargs)

    monkeypatch.setattr(intraday_gates, "_exact_exceed_counts", spy_exact)
    got_rib = family_max_pvalues(ribbon_fam, draws=64, block=3, seed=0)
    monkeypatch.setattr(intraday_gates, "_exact_exceed_counts", orig_exact)
    assert fallback_calls >= 1
    np.testing.assert_array_equal(
        got_rib.numpy(), _reference_family_max_pvalues(ribbon_fam, draws=64, block=3, seed=0).numpy()
    )

    # 4. Extreme magnitudes: subnormal-adjacent squares, finite squares with overflowing total.square(),
    #    boundary around sys.float_info.max / (4 * t), overflowing squares, and forced non-u exact chunked path.
    for scale_factor in (1e-150, 1e155):
        extreme = torch.from_numpy(np.stack([base, -base, base * 0.5])) * scale_factor
        ref_ext = _reference_family_max_pvalues(extreme, draws=60, block=5, seed=2)
        got_ext = family_max_pvalues(extreme, draws=60, block=5, seed=2)
        np.testing.assert_array_equal(got_ext.numpy(), ref_ext.numpy())

    # Finite squares (~1e308) whose total.square() overflows float64 even when |u| < 0.95.
    overflow_const = torch.full((2, 100), 1e153, dtype=torch.float64)
    assert torch.isfinite(overflow_const.square().sum(1)).all()
    ref_ovf = _reference_family_max_pvalues(overflow_const, draws=200, block=1, seed=0)
    orig_chunk_bytes = intraday_gates._CHUNK_BYTES
    for chunk_bytes in (orig_chunk_bytes, 1024):
        monkeypatch.setattr(intraday_gates, "_CHUNK_BYTES", chunk_bytes)
        np.testing.assert_array_equal(
            family_max_pvalues(overflow_const, draws=200, block=1, seed=0).numpy(), ref_ovf.numpy()
        )
    monkeypatch.setattr(intraday_gates, "_CHUNK_BYTES", orig_chunk_bytes)
    ovf_boot = circular_bootstrap(overflow_const[0], draws=120, block=1, seed=0)
    assert ovf_boot == _reference_circular_bootstrap(overflow_const[0], draws=120, block=1, seed=0)

    # Mixed-sign family with finite squares (~1e308) and straddling the upper safe-square guard.
    raw_100 = rng.normal(0.0, 1.0, size=(4, 100))
    unit_100 = torch.from_numpy(raw_100 / np.sqrt((raw_100**2).sum(axis=1, keepdims=True)))
    max_sq = sys.float_info.max / (4 * 100)
    for target_sq in (1e308, max_sq * 1.01, max_sq * 0.99):
        scaled = unit_100 * math.sqrt(target_sq)
        assert torch.isfinite(scaled.square().sum(1)).all()
        ref_sc = _reference_family_max_pvalues(scaled, draws=150, block=1, seed=6)
        got_sc = family_max_pvalues(scaled, draws=150, block=1, seed=6)
        np.testing.assert_array_equal(got_sc.numpy(), ref_sc.numpy())

    monkeypatch.setattr(intraday_gates, "_U_FAST_MAX_BLOCKS", 2)
    monkeypatch.setattr(intraday_gates, "_CHUNK_BYTES", 512)
    normal_fam = torch.from_numpy(rng.normal(0.0, 0.01, size=(6, 43)))
    ref_non_u = _reference_family_max_pvalues(normal_fam, draws=90, block=5, seed=5)
    np.testing.assert_array_equal(family_max_pvalues(normal_fam, draws=90, block=5, seed=5).numpy(), ref_non_u.numpy())


def test_bounded_gates_randomized_oracle_and_input_contracts(monkeypatch):
    rng = np.random.default_rng(20261213)
    # 30 randomized differential trials across 2..64 arms, varying T, blocks, tails, seeds, and multi-batching.
    for trial in range(30):
        k = int(rng.choice([2, 3, 4, 8, 16, 64]))
        t = int(rng.integers(2, 220))
        block = int(rng.choice([1, 2, 3, 5, min(7, t), max(1, t // 2), t]))
        draws = int(rng.choice([1, 17, 64, 150]))
        seed = int(rng.integers(0, 10_000))
        arr = rng.normal(loc=0.0, scale=0.01, size=(k, t))
        if trial % 4 == 0:
            arr[0] += 0.002
        if trial % 5 == 0:
            arr[-1] = 0.0
        if trial % 6 == 0:
            arr[1] = arr[0]
        if trial % 7 == 0:
            arr[0] = 0.01
        fam = torch.from_numpy(arr)

        ref_boot = _reference_circular_bootstrap(fam[0], draws=draws, block=block, seed=seed)
        ref_perm = _reference_family_max_pvalues(fam, draws=draws, block=block, seed=seed)

        monkeypatch.setattr(intraday_gates, "_CHUNK_BYTES", 2048 if trial % 2 == 0 else intraday_gates._CHUNK_BYTES)
        got_boot = circular_bootstrap(fam[0], draws=draws, block=block, seed=seed)
        assert got_boot["boot_p"] == ref_boot["boot_p"], f"boot_p mismatch on trial {trial}"
        np.testing.assert_allclose(
            got_boot["sharpe_ci"], ref_boot["sharpe_ci"], atol=1e-12, rtol=0, err_msg=f"ci mismatch on trial {trial}"
        )

        got_perm = family_max_pvalues(fam, draws=draws, block=block, seed=seed)
        np.testing.assert_array_equal(got_perm.numpy(), ref_perm.numpy(), err_msg=f"perm mismatch on trial {trial}")

    # Natural multi-batch (without monkeypatching _CHUNK_BYTES) exceeding 64 MiB working set.
    monkeypatch.undo()
    nat_cb = torch.from_numpy(rng.normal(0.0003, 0.01, size=753))
    assert intraday_gates._chunk_draws(5000, 20 * 753) < 5000
    got_nat_cb = circular_bootstrap(nat_cb, draws=5000, block=1, seed=7)
    ref_nat_cb = _reference_circular_bootstrap(nat_cb, draws=5000, block=1, seed=7)
    assert got_nat_cb["boot_p"] == ref_nat_cb["boot_p"]
    np.testing.assert_allclose(got_nat_cb["sharpe_ci"], ref_nat_cb["sharpe_ci"], atol=1e-12, rtol=0)

    nat_fmp = torch.from_numpy(rng.normal(0.0, 0.01, size=(4, 1510)))
    nat_fmp[0] += 0.001
    assert intraday_gates._chunk_draws(6000, 8 * (1510 + 4)) < 6000
    got_nat_fmp = family_max_pvalues(nat_fmp, draws=6000, block=1, seed=9)
    ref_nat_fmp = _reference_family_max_pvalues(nat_fmp, draws=6000, block=1, seed=9)
    np.testing.assert_array_equal(got_nat_fmp.numpy(), ref_nat_fmp.numpy())

    # Public API contracts: float32, requires_grad, non-contiguous slices, and invalid-input ValueErrors.
    f32_grad = torch.randn(4, 41, dtype=torch.float32, requires_grad=True)
    out_p = family_max_pvalues(f32_grad[:, ::2], draws=32, block=3, seed=0)
    assert out_p.dtype == torch.float64 and not out_p.requires_grad
    np.testing.assert_array_equal(
        out_p.numpy(), _reference_family_max_pvalues(f32_grad[:, ::2], draws=32, block=3, seed=0).numpy()
    )
    out_b = circular_bootstrap(f32_grad[0, ::2], draws=32, block=3, seed=0)
    ref_b = _reference_circular_bootstrap(f32_grad[0, ::2], draws=32, block=3, seed=0)
    assert out_b["boot_p"] == ref_b["boot_p"]
    np.testing.assert_allclose(out_b["sharpe_ci"], ref_b["sharpe_ci"], atol=1e-13, rtol=0)

    for bad_draws, bad_block in ((0, 1), (-1, 1), (10, 0), (10, 11)):
        with pytest.raises(ValueError, match="positive draws"):
            circular_bootstrap(torch.zeros(10), draws=bad_draws, block=bad_block)
        with pytest.raises(ValueError, match="positive draws"):
            family_max_pvalues(torch.zeros(2, 10), draws=bad_draws, block=bad_block)
    with pytest.raises(ValueError, match="nonfinite"):
        circular_bootstrap(torch.tensor([0.01, float("nan")]))
    with pytest.raises(ValueError, match="nonfinite"):
        family_max_pvalues(torch.tensor([[0.01, 0.02], [0.01, float("inf")]]))
    with pytest.raises(ValueError, match="two arms"):
        family_max_pvalues(torch.zeros(1, 10))
    with pytest.raises(ValueError, match="two sessions"):
        circular_bootstrap(torch.zeros(1))


def _study(path, start):
    pack = _pack([2] * 120, start=start)
    pack["rel_ohlcvw"][:, 0, 1, 3] = np.tile([0.01, -0.002], 60)
    panel = _load(path, pack)
    w = torch.zeros_like(panel.open)
    w[..., 0] = 1
    return w, [evaluate(panel, w), evaluate(panel, -w)]


def test_freeze_unlock_and_canonical_receipts(tmp_path):
    _, dev = _study(tmp_path / "dev.npz", "2024-01-02")
    oos = tmp_path / "oos.npz"
    path = tmp_path / "freeze.json"
    specs = [{"direction": 1}, {"direction": -1}]
    with pytest.raises(FileNotFoundError, match=r"freeze\.json"):
        unlock_oos_after_freeze(path, "0" * 64, oos, "1" * 64)
    digest = write_freeze(path, specs, dev, selected=0)
    assert digest == _sha(path)
    raw = path.read_bytes()
    frozen = json.loads(raw)
    assert frozen["schema"] == "bayn.intraday.freeze.v2"
    path.write_bytes(raw.replace(b"bayn.intraday.freeze.v2", b"bayn.intraday.freeze.v1"))
    with pytest.raises(ValueError, match="invalid freeze"):
        unlock_oos_after_freeze(path, _sha(path), oos, "1" * 64)
    path.write_bytes(raw)
    assert frozen["dev"]["sha256"] == _sha(tmp_path / "dev.npz")
    assert set(frozen["dev"]["metrics"]) == {"1", "2", "3", "5"}
    assert frozen["candidate"] == specs[0]
    assert frozen["statistics"]["2"]["dev_pbo"] == 0
    with pytest.raises(FileExistsError):
        write_freeze(path, specs, dev, selected=1)
    path.write_bytes(raw.replace(b'"direction":1', b'"direction":2'))
    # OOS doesn't exist yet. Reject both a changed digest and a stale parameter binding before any access.
    for expected in (digest, _sha(path)):
        with pytest.raises(ValueError, match="freeze"):
            unlock_oos_after_freeze(path, expected, oos, "1" * 64)
    path.write_bytes(b"not json")
    with pytest.raises(ValueError):
        unlock_oos_after_freeze(path, _sha(path), oos, "1" * 64)
    path.write_bytes(raw)
    np.savez(oos, dates=[dev[0].dates[-1]])  # No price arrays: disjointness must be checked first.
    with pytest.raises(ValueError, match="dev_end < oos_start"):
        unlock_oos_after_freeze(path, digest, oos, _sha(oos))
    w, _ = _study(oos, "2025-01-02")
    with pytest.raises(ValueError, match="SHA-256"):
        unlock_oos_after_freeze(path, digest, oos, "0" * 64)
    unlocked = unlock_oos_after_freeze(path, digest, oos, _sha(oos))
    result = evaluate(unlocked.panel, w)
    with pytest.raises(ValueError, match="frozen parameters"):
        write_receipt(tmp_path, unlocked, specs[1], result)
    with pytest.raises(ValueError, match="unlocked OOS"):
        write_receipt(tmp_path, unlocked, specs[0], dev[0])
    hashes = write_receipt(tmp_path, unlocked, unlocked.candidate, result)
    for name in ("intraday_receipt.json", "oos_returns.json"):
        assert hashes[name] == _sha(tmp_path / name)
    receipt = json.loads((tmp_path / "intraday_receipt.json").read_bytes())
    assert receipt["schema"] == "bayn.intraday.receipt.v2"
    assert receipt["wave7"]["passed"] is True
    assert receipt["freeze_sha256"] == digest and receipt["freeze"] == frozen
    assert receipt["oos_returns_sha256"] == hashes["oos_returns.json"]
    series = json.loads((tmp_path / "oos_returns.json").read_bytes())
    assert series["dates"] == list(result.dates)
    assert series["returns"] == {str(bp): values.tolist() for bp, values in result.net_returns.items()}


def test_wave7_checks_strict_and_inclusive_cutoffs(tmp_path):
    _, (oos, _) = _study(tmp_path / "oos.npz", "2025-01-02")
    dev = {2: dict(dev_pbo=0.15, boot_p=0.95, perm_p=0.05), 3: dict(boot_p=0.949, perm_p=0.10)}
    oos.metrics[2].update(sharpe=1.5, net=0, maxdd=0.12)
    oos.metrics[3].update(sharpe=0.99)
    checks = wave7_gates(dev, replace(oos, max_active_symbols=11, total_round_trips=1))
    assert {name for name, ok in checks.items() if not ok} == {
        "dev_pbo_2bp",
        "perm_p_2bp",
        "perm_p_3bp",
        "boot_p_3bp",
        "oos_net_2bp",
        "oos_maxdd_2bp",
        "oos_sharpe_3bp",
        "max_active_symbols",
        "rt_per_year",
    }


def test_local_cli(tmp_path, monkeypatch, capsys):
    path = tmp_path / "bars.npz"
    _load(path, _pack())
    monkeypatch.setattr(sys, "argv", ["cli", "validate-dataset", str(path), "--sha256", _sha(path)])
    main()
    summary = json.loads(capsys.readouterr().out)
    assert summary["shape"] == [2, 1, 4, 5] and summary["short_sessions"] == 1
    weights = tmp_path / "weights.npz"
    np.savez(weights, weights=[[[1, 0, 0, 0]], [[0, 0, 0, 0]]])
    monkeypatch.setattr(sys, "argv", ["cli", "eval-local", str(path), str(weights)])
    main()
    result = json.loads(capsys.readouterr().out)
    assert result["returns"]["2"] == [-0.0002, 0.0]
    assert result["daily_turnover"] == [2, 0]


class _Colab:
    """Execute the actual runner cells in a local kernel. Only GPU discovery and MCP are simulated."""

    def __init__(self):
        self.calls = []
        self.attempts = []
        self.delays = []
        self.runtime = None
        self.kernel = {}
        self.now = 0.0

    def clock(self):
        return self.now

    async def sleep(self, seconds):
        self.now += max(0.0, seconds)
        self.delays.append(seconds)

    async def call(self, name, args):
        self.calls.append(name)
        if name == "list_runtimes":
            return {"runtimes": [{"name": self.runtime}] if self.runtime else []}
        if name == "list_runtime_specs":
            return {
                "runtimeSpecs": [
                    {"eligible": True, "key": {"variant": "VARIANT_GPU", "shape": f"SHAPE_{shape}", "accelerator": gpu}}
                    for gpu, shape in (("T4", "STANDARD"), ("A100", "HIGHMEM"), ("T4", "HIGHMEM"), ("L4", "STANDARD"))
                ]
            }
        if name == "create_runtime":
            spec = args["runtime"]["runtimeSpec"]
            self.attempts.append((spec["accelerator"], spec["shape"]))
            if self.attempts[-1] in (("L4", "SHAPE_STANDARD"), ("T4", "SHAPE_HIGHMEM")):
                raise ColabFailure("FAILED_PRECONDITION")
            self.runtime = "runtimes/run-test-" + args["runtimeId"]
            return {"name": self.runtime}
        if name == "create_session":
            assert args["parent"] == self.runtime
            self.session = self.runtime + "/sessions/" + args["sessionId"]
            return {"name": self.session}
        if name == "delete_session":
            assert args["name"] == self.session
            return {}
        if name == "delete_runtime":
            assert args["name"] == self.runtime
            self.runtime = None
            return {}
        assert name == "execute_code" and args["session"] == self.session
        stdout, stderr = io.StringIO(), io.StringIO()
        with redirect_stdout(stdout), redirect_stderr(stderr):
            try:
                exec(args["code"], self.kernel)
            except Exception as exc:
                return {"executionError": {"name": type(exc).__name__, "value": str(exc)}}
        return {"stdout": stdout.getvalue(), "stderr": stderr.getvalue()}

    def assert_clean(self):
        assert self.runtime is None
        assert self.calls[-3:] == ["delete_session", "delete_runtime", "list_runtimes"]


@pytest.fixture
def colab(tmp_path, monkeypatch):
    monkeypatch.setattr(torch.cuda, "is_available", lambda: True)
    monkeypatch.setattr(torch.cuda, "get_device_name", lambda i: "Tesla T4" if i == 0 else "")
    monkeypatch.setattr(tempfile, "tempdir", str(tmp_path))
    script = tmp_path / "study.py"
    script.write_text("""
import sys
from pathlib import Path
import numpy as np
from bayn_research.intraday import gates
assert Path(gates.__file__).is_relative_to(Path.cwd())
with np.load(sys.argv[1], allow_pickle=False) as data:
    Path("out.bin").write_bytes(data["x"][:50000].tobytes())
print(" ".join(sys.argv[1:]))
""")
    a, b = tmp_path / "a.npz", tmp_path / "b.npz"
    np.savez(a, x=np.random.default_rng(5).integers(0, 256, size=1_120_000, dtype=np.uint8))
    np.savez(b, anything=[1, 2, 3])
    return _Colab(), script, [(a, _sha(a)), (b, _sha(b))]


def test_colab_replays_seeked_upload_and_halves_only_rejected_chunks(colab, tmp_path):
    fake, script, inputs = colab
    uploads = []

    async def transport(name, args):
        if name == "execute_code" and "b64decode" in args["code"]:
            uploads.append(args)
            if len(uploads) == 1:
                await fake.call(name, args)  # A lost acknowledgement after the write.
                raise McpError(
                    ErrorData(
                        code=-32000, message="HTTP 429", data={"errorCode": "RATE_LIMITED", "retryAfterSeconds": 73}
                    )
                )
            if len(uploads) == 2:
                raise ColabFailure("RATE_LIMITED", "Retry-After: 19")
            if len(uploads) == 3:
                raise ColabFailure("RATE_LIMITED")
            if len(uploads) in (5, 6):
                raise ColabFailure("colab_upstream_error", "HTTP 413 Payload Too Large")
        return await fake.call(name, args)

    output = tmp_path / "received.bin"
    result = asyncio.run(run_colab(script, inputs, call=transport, fetch=[("out.bin", output)], sleep=fake.sleep))
    assert fake.attempts == [("L4", "SHAPE_STANDARD"), ("T4", "SHAPE_HIGHMEM"), ("T4", "SHAPE_STANDARD")]
    assert fake.delays == [2, 2, 73, 19, 60]
    assert uploads[:4] == [uploads[0]] * 4  # Same seek, bytes and executionId.
    assert uploads[4]["executionId"] != uploads[5]["executionId"]
    assert result["chunk_bytes"] == 128 * 1024
    assert result["stdout"] == "a.npz b.npz\n"
    assert result["device"] == "Tesla T4" and result["runtimes_after_cleanup"] == []
    assert result["files"] == {path.name: _sha(path) for path in (script, inputs[0][0], inputs[1][0])}
    assert result["bundle_sha256"] == _sha(fake.kernel["bundle"])
    assert result["outputs"] == {"out.bin": _sha(output)}
    with np.load(inputs[0][0]) as data:
        assert output.read_bytes() == data["x"][:50000].tobytes()
    fake.assert_clean()


@pytest.mark.parametrize("failure", ["script", "exception", "digest", "floor", "no_cuda", "throttle"])
def test_colab_cleanup_on_failure(colab, monkeypatch, failure):
    fake, script, inputs = colab
    script.write_text("raise RuntimeError('deliberate failure')")
    if failure == "no_cuda":
        monkeypatch.setattr(torch.cuda, "is_available", lambda: False)

    async def transport(name, args):
        code = args.get("code", "")
        if failure == "exception" and "subprocess.run" in code:
            raise RuntimeError("execution transport broke")
        if "b64decode" in code:
            if failure == "floor":
                raise ColabFailure("PAYLOAD_TOO_LARGE")
            if failure == "throttle":
                raise ColabFailure("RATE_LIMITED")
        reply = await fake.call(name, args)
        if failure == "digest" and "b64decode" in code:
            with fake.kernel["bundle"].open("r+b") as bundle:
                bundle.write(b"!")
        return reply

    errors = {
        "script": "CalledProcessError",
        "exception": "execution transport broke",
        "digest": "ValueError",
        "floor": "payload_too_large",
        "no_cuda": "RuntimeError",
        "throttle": "rate_limit_exhausted",
    }
    with pytest.raises(RuntimeError, match=errors[failure]):
        asyncio.run(run_colab(script, inputs, call=transport, accelerator="auto", sleep=fake.sleep))
    assert fake.attempts == [("A100", "SHAPE_HIGHMEM")]
    if failure == "throttle":
        assert fake.delays == [15, 30, 60]
    if failure != "script":
        assert "process" not in fake.kernel
    fake.assert_clean()


def test_colab_local_pins_and_cleanup_readback_are_mandatory(colab):
    fake, script, inputs = colab
    with pytest.raises(ValueError, match="SHA-256"):
        asyncio.run(run_colab(script, [(inputs[0][0], "0" * 64)], call=fake.call))
    assert not fake.calls

    async def leftover(name, args):
        if name == "delete_runtime":
            return {}  # Accepted but still listed.
        return await fake.call(name, args)

    script.write_text("print('done')")
    with pytest.raises(ColabFailure, match="cleanup_unconfirmed"):
        asyncio.run(run_colab(script, inputs, call=leftover, sleep=fake.sleep))
    assert "delete_session" in fake.calls and fake.calls[-1] == "list_runtimes"


@pytest.mark.parametrize(
    ("size", "download_cells"),
    [(0, 0), (495_013, 0), (1024 * 1024 - 1024, 1), (1024 * 1024 + 1, 2)],
)
def test_verified_result_uses_bounded_inline_and_tail_pages(tmp_path, monkeypatch, size, download_cells):
    body = f"""
import numpy as np
from pathlib import Path
Path("returns.npz").write_bytes(np.random.default_rng(11).bytes({size}))
"""
    fake, script, inputs = _compact_colab_fixture(tmp_path, monkeypatch, script_body=body)
    target = tmp_path / "downloaded.npz"
    result = asyncio.run(run_colab(script, inputs, call=fake.call, fetch=[("returns.npz", target)], sleep=fake.sleep))
    expected_bytes = np.random.default_rng(11).bytes(size)
    assert target.read_bytes() == expected_bytes
    assert result["outputs"]["returns.npz"] == hashlib.sha256(expected_bytes).hexdigest()
    assert sum(1 for c in fake.calls if c == "execute_code") == 2 + download_cells
    fake.assert_clean()


@pytest.mark.parametrize("damage", ["changed", "truncated"])
def test_failed_result_readback_never_publishes_partial_file(tmp_path, monkeypatch, damage):
    body = 'from pathlib import Path\nPath("series.npz").write_bytes(b"x" * 700_000)\n'
    fake, script, inputs = _compact_colab_fixture(tmp_path, monkeypatch, script_body=body)
    output = tmp_path / "result.npz"

    async def transport(name, args):
        if name == "execute_code" and "_chunks = []" in args["code"]:
            (fake.kernel["root"] / "series.npz").write_bytes(b"y" * (700_000 if damage == "changed" else 500_000))
        return await fake.call(name, args)

    with pytest.raises(ColabFailure, match="colab_download_digest"):
        asyncio.run(run_colab(script, inputs, call=transport, fetch=[("series.npz", output)], sleep=fake.sleep))
    assert not output.exists()
    fake.assert_clean()


def _compact_colab_fixture(tmp_path, monkeypatch, *, npz_bytes=120_000, script_body=None):
    monkeypatch.setattr(torch.cuda, "is_available", lambda: True)
    monkeypatch.setattr(torch.cuda, "get_device_name", lambda i: "NVIDIA L4" if i == 0 else "")
    monkeypatch.setattr(tempfile, "tempdir", str(tmp_path))
    script = tmp_path / "compact_study.py"
    script.write_text(
        script_body
        or """
import json, sys
from pathlib import Path
import numpy as np
with np.load(sys.argv[1], allow_pickle=False) as data:
    total = int(data["x"][:16].sum())
Path("freeze.json").write_text(json.dumps({"total": total}), encoding="utf-8")
Path("intraday_receipt.json").write_text(json.dumps({"ok": True, "n": 3}), encoding="utf-8")
Path("oos_returns.json").write_text(json.dumps({"returns": [0.001, -0.0005]}), encoding="utf-8")
Path("empty.txt").write_bytes(b"")
print('{"done": true}', end="")
print("warn-line", file=sys.stderr, end="")
""",
        encoding="utf-8",
    )
    panel = tmp_path / "compact.npz"
    np.savez_compressed(panel, x=np.random.default_rng(19).integers(0, 256, size=npz_bytes, dtype=np.uint8))
    return _Colab(), script, [(panel, _sha(panel))]


def test_colab_compact_job_and_multiple_small_outputs_use_two_exec_calls(tmp_path, monkeypatch):
    from bayn_research.intraday.colab_intraday import _pack as pack_bundle

    fake, script, inputs = _compact_colab_fixture(tmp_path, monkeypatch)
    # Fixed ZIP timestamps make the bundle digest deterministic across pack invocations.
    with tempfile.TemporaryFile() as b1, tempfile.TemporaryFile() as b2:
        pack_bundle(b1, script, inputs)
        pack_bundle(b2, script, inputs)
        b1.seek(0)
        b2.seek(0)
        assert hashlib.file_digest(b1, "sha256").hexdigest() == hashlib.file_digest(b2, "sha256").hexdigest()

    exec_cells = []

    async def transport(name, args):
        if name == "execute_code":
            exec_cells.append(args["code"])
        return await fake.call(name, args)

    fetch = [
        ("freeze.json", tmp_path / "out_freeze.json"),
        ("intraday_receipt.json", tmp_path / "out_receipt.json"),
        ("oos_returns.json", tmp_path / "out_returns.json"),
        ("empty.txt", tmp_path / "out_empty.txt"),
    ]
    result = asyncio.run(run_colab(script, inputs, call=transport, fetch=fetch, sleep=fake.sleep))
    assert len(exec_cells) == 2
    assert "b64decode" in exec_cells[0] and "subprocess.run" not in exec_cells[0]
    assert "subprocess.run" in exec_cells[1]
    assert result["device"] == "NVIDIA L4"
    assert result["stdout"] == '{"done": true}'
    assert result["stderr"] == "warn-line"
    assert result["files"] == {script.name: _sha(script), inputs[0][0].name: _sha(inputs[0][0])}
    for remote_name, local_path in fetch:
        assert local_path.is_file()
        assert result["outputs"][remote_name] == _sha(local_path)
    assert (tmp_path / "out_empty.txt").read_bytes() == b""
    fake.assert_clean()


def test_colab_mixed_outputs_inline_small_and_batch_remaining_pages(tmp_path, monkeypatch):
    from bayn_research.intraday.colab_intraday import INLINE_STDOUT_BYTES

    body = """
import numpy as np
from pathlib import Path
rng = np.random.default_rng(23)
Path("big.bin").write_bytes(rng.bytes(1_100_000))
Path("a.json").write_bytes(b'{"a":1}' * 500)
Path("b.json").write_bytes(b'{"b":2}' * 700)
Path("c.json").write_bytes(b'{"c":3}' * 900)
print("mixed-ok")
"""
    fake, script, inputs = _compact_colab_fixture(tmp_path, monkeypatch, script_body=body)
    compute_wire = []

    async def transport(name, args):
        reply = await fake.call(name, args)
        if name == "execute_code" and "subprocess.run" in args["code"]:
            compute_wire.append(len(reply["stdout"].encode("utf-8")) + len(reply["stderr"].encode("utf-8")))
        return reply

    fetch = [
        ("big.bin", tmp_path / "got_big.bin"),
        ("a.json", tmp_path / "got_a.json"),
        ("b.json", tmp_path / "got_b.json"),
        ("c.json", tmp_path / "got_c.json"),
    ]
    result = asyncio.run(run_colab(script, inputs, call=transport, fetch=fetch, sleep=fake.sleep))
    exec_count = sum(1 for c in fake.calls if c == "execute_code")
    assert exec_count == 4  # 1 upload+probe+verify, 1 compute+inline, 2 tail pages for big.bin
    assert len(compute_wire) == 1 and compute_wire[0] <= INLINE_STDOUT_BYTES
    assert result["stdout"] == "mixed-ok\n"
    assert (tmp_path / "got_big.bin").stat().st_size == 1_100_000
    assert (tmp_path / "got_a.json").read_bytes() == b'{"a":1}' * 500
    for remote_name, local_path in fetch:
        assert result["outputs"][remote_name] == _sha(local_path)
    fake.assert_clean()


def test_colab_chatty_stdout_respects_inline_budget_and_batches_remaining_outputs(tmp_path, monkeypatch):
    from bayn_research.intraday.colab_intraday import INLINE_STDOUT_BYTES

    body = """
from pathlib import Path
for i in range(3):
    Path(f"o{i}.bin").write_bytes(bytes([65 + i]) * 25_000)
print("L" * (650 * 1024), end="")
"""
    fake, script, inputs = _compact_colab_fixture(tmp_path, monkeypatch, script_body=body)
    compute_wire = []

    async def transport(name, args):
        reply = await fake.call(name, args)
        if name == "execute_code" and "subprocess.run" in args["code"]:
            compute_wire.append(len(reply["stdout"].encode("utf-8")) + len(reply["stderr"].encode("utf-8")))
        return reply

    fetch = [(f"o{i}.bin", tmp_path / f"got_o{i}.bin") for i in range(3)]
    result = asyncio.run(run_colab(script, inputs, call=transport, fetch=fetch, sleep=fake.sleep))
    exec_count = sum(1 for c in fake.calls if c == "execute_code")
    assert exec_count == 3  # 1 upload+probe+verify, 1 compute+partial inline, 1 batched remainder
    assert compute_wire[0] <= INLINE_STDOUT_BYTES
    assert result["stdout"] == "L" * (650 * 1024)
    for i, (remote_name, local_path) in enumerate(fetch):
        assert local_path.read_bytes() == bytes([65 + i]) * 25_000
        assert result["outputs"][remote_name] == _sha(local_path)
    fake.assert_clean()


@pytest.mark.parametrize("mode", ["corrupt_chunk", "tampered_remote_hash", "missing_device"])
def test_colab_rejects_single_chunk_corrupt_or_mismatched_remote_hash_before_compute(tmp_path, monkeypatch, mode):
    fake, script, inputs = _compact_colab_fixture(tmp_path, monkeypatch)
    if mode == "missing_device":
        monkeypatch.setattr(torch.cuda, "get_device_name", lambda _i: "   ")

    async def transport(name, args):
        if name == "execute_code" and "b64decode" in args["code"]:
            if mode == "corrupt_chunk":
                # Flip a character inside the Base64 literal while keeping valid Base64 length.
                marker = "base64.b64decode('"
                start = args["code"].index(marker) + len(marker)
                flipped = "A" if args["code"][start] != "A" else "B"
                args = {**args, "code": args["code"][:start] + flipped + args["code"][start + 1 :]}
                return await fake.call(name, args)
            reply = await fake.call(name, args)
            if mode == "tampered_remote_hash":
                data = json.loads(reply["stdout"])
                data["files"][inputs[0][0].name] = "0" * 64
                return {**reply, "stdout": json.dumps(data)}
            return reply
        return await fake.call(name, args)

    expected = {
        "corrupt_chunk": "ValueError",
        "tampered_remote_hash": "colab_remote_digest_mismatch",
        "missing_device": "colab_missing_device_proof",
    }
    dest = tmp_path / "never_written.json"
    with pytest.raises(ColabFailure, match=expected[mode]):
        asyncio.run(run_colab(script, inputs, call=transport, fetch=[("freeze.json", dest)], sleep=fake.sleep))
    assert "process" not in fake.kernel
    assert not dest.exists()
    fake.assert_clean()


def test_colab_single_chunk_payload_too_large_halves_and_splits_probe_and_verify(tmp_path, monkeypatch):
    fake, script, inputs = _compact_colab_fixture(tmp_path, monkeypatch, npz_bytes=200_000)

    async def transport(name, args):
        if name == "execute_code" and len(args["code"]) > 250_000:
            raise ColabFailure("colab_upstream_error", "HTTP 413 Payload Too Large")
        return await fake.call(name, args)

    dest = tmp_path / "split_freeze.json"
    result = asyncio.run(run_colab(script, inputs, call=transport, fetch=[("freeze.json", dest)], sleep=fake.sleep))
    assert result["chunk_bytes"] == 128 * 1024
    assert result["device"] == "NVIDIA L4"
    assert dest.is_file() and result["outputs"]["freeze.json"] == _sha(dest)
    fake.assert_clean()


def test_colab_exactly_once_compute_blocks_replay_and_interrupted_compute_publishes_nothing(tmp_path, monkeypatch):
    # Subtest A: a broken transport that re-executes the compute cell after running must never run script twice.
    counter_path = tmp_path / "run_counter.txt"
    body = f"""
from pathlib import Path
p = Path({str(counter_path)!r})
count = int(p.read_text()) if p.exists() else 0
p.write_text(str(count + 1))
Path("freeze.json").write_text('{{"ok": true}}', encoding="utf-8")
print("once")
"""
    fake, script, inputs = _compact_colab_fixture(tmp_path, monkeypatch, script_body=body)
    compute_calls = 0

    async def replaying_transport(name, args):
        nonlocal compute_calls
        if name == "execute_code" and "subprocess.run" in args["code"]:
            compute_calls += 1
            reply = await fake.call(name, args)
            if compute_calls == 1:
                raise ColabFailure("colab_upstream_error")
            return reply
        return await fake.call(name, args)

    dest = tmp_path / "replay_freeze.json"
    with pytest.raises(ColabFailure, match="RuntimeError"):
        asyncio.run(
            run_colab(script, inputs, call=replaying_transport, fetch=[("freeze.json", dest)], sleep=fake.sleep)
        )
    assert compute_calls == 2
    assert counter_path.read_text() == "1"
    assert not dest.exists()
    fake.assert_clean()

    # Subtest B: interrupted compute (CancelledError) publishes no local outputs and still completes cleanup.
    sub_dir = tmp_path / "sub"
    sub_dir.mkdir()
    fake2, script2, inputs2 = _compact_colab_fixture(sub_dir, monkeypatch)

    async def cancelling_transport(name, args):
        if name == "execute_code" and "subprocess.run" in args["code"]:
            raise asyncio.CancelledError("interrupted mid-compute")
        return await fake2.call(name, args)

    dest2 = sub_dir / "cancelled_freeze.json"
    with pytest.raises(asyncio.CancelledError):
        asyncio.run(
            run_colab(script2, inputs2, call=cancelling_transport, fetch=[("freeze.json", dest2)], sleep=fake2.sleep)
        )
    assert not dest2.exists()
    fake2.assert_clean()


@pytest.mark.parametrize("mode", ["missing", "symlink", "fifo", "corrupt_inline_digest", "corrupt_batched_tail"])
def test_colab_missing_symlink_or_corrupt_outputs_publish_no_local_files(tmp_path, monkeypatch, mode):
    if mode == "missing":
        body = 'from pathlib import Path\nPath("a.json").write_text("{}", encoding="utf-8")\n'
        fetch_names = ("a.json", "missing.json")
        match = "FileNotFoundError"
    elif mode == "symlink":
        body = (
            'from pathlib import Path\nPath("a.json").write_text("{}", encoding="utf-8")\n'
            'Path("link.json").symlink_to(Path("a.json"))\n'
        )
        fetch_names = ("a.json", "link.json")
        match = "ValueError"
    elif mode == "fifo":
        body = (
            'import os\nfrom pathlib import Path\nPath("a.json").write_text("{}", encoding="utf-8")\n'
            'os.mkfifo("pipe.json")\n'
        )
        fetch_names = ("a.json", "pipe.json")
        match = "ValueError"
    elif mode == "corrupt_inline_digest":
        body = (
            'from pathlib import Path\nPath("a.json").write_text("{}", encoding="utf-8")\n'
            'Path("b.json").write_text("[1]", encoding="utf-8")\n'
        )
        fetch_names = ("a.json", "b.json")
        match = "colab_download_digest"
    else:
        body = (
            'from pathlib import Path\nPath("a.json").write_text("{}", encoding="utf-8")\n'
            'Path("big.bin").write_bytes(b"z" * 800_000)\n'
        )
        fetch_names = ("a.json", "big.bin")
        match = "colab_download_digest"

    fake, script, inputs = _compact_colab_fixture(tmp_path, monkeypatch, script_body=body)

    async def transport(name, args):
        if mode == "corrupt_batched_tail" and name == "execute_code" and "_chunks = []" in args["code"]:
            (fake.kernel["root"] / "big.bin").write_bytes(b"q" * 800_000)
        reply = await fake.call(name, args)
        if mode == "corrupt_inline_digest" and name == "execute_code" and "subprocess.run" in args["code"]:
            data = json.loads(reply["stdout"])
            data["outputs"]["b.json"][1] = "f" * 64
            return {**reply, "stdout": json.dumps(data)}
        return reply

    fetch = [(fname, tmp_path / f"pub_{fname}") for fname in fetch_names]
    with pytest.raises(ColabFailure, match=match):
        asyncio.run(run_colab(script, inputs, call=transport, fetch=fetch, sleep=fake.sleep))
    for _, local_path in fetch:
        assert not local_path.exists()
    fake.assert_clean()


def test_colab_download_halves_page_on_output_truncated_and_batches_multiple_files(tmp_path, monkeypatch):
    # 1. End-to-end run_colab recovers from outputTruncated during follow-up download by halving page_bytes
    #    while batching multiple remaining outputs together.
    sub = tmp_path / "trunc"
    sub.mkdir()
    body = (
        'from pathlib import Path\nPath("big.bin").write_bytes(bytes(range(256)) * 3200)\n'
        'Path("extra.bin").write_bytes(b"e" * 30_000)\nprint("ok")\n'
    )
    fake, script, inputs = _compact_colab_fixture(sub, monkeypatch, script_body=body)
    truncations = 0

    async def truncating_transport(name, args):
        nonlocal truncations
        reply = await fake.call(name, args)
        if name == "execute_code" and "_chunks = []" in args["code"] and len(reply.get("stdout", "")) > 200_000:
            truncations += 1
            return {"stdout": reply["stdout"][:1024], "stderr": "", "outputTruncated": True}
        return reply

    dest_big = sub / "got_big.bin"
    dest_extra = sub / "got_extra.bin"
    result = asyncio.run(
        run_colab(
            script,
            inputs,
            call=truncating_transport,
            fetch=[("big.bin", dest_big), ("extra.bin", dest_extra)],
            sleep=fake.sleep,
            clock=fake.clock,
        )
    )
    assert truncations >= 1
    assert dest_big.read_bytes() == bytes(range(256)) * 3200
    assert dest_extra.read_bytes() == b"e" * 30_000
    assert result["outputs"]["big.bin"] == _sha(dest_big)
    assert result["outputs"]["extra.bin"] == _sha(dest_extra)
    fake.assert_clean()

    # 2. Persistent outputTruncated at MIN_DOWNLOAD_BYTES fails closed with cleanup and no partial output.
    sub2 = tmp_path / "trunc_floor"
    sub2.mkdir()
    fake2, script2, inputs2 = _compact_colab_fixture(sub2, monkeypatch, script_body=body)

    async def always_trunc_transport(name, args):
        reply = await fake2.call(name, args)
        if name == "execute_code" and "_chunks = []" in args["code"]:
            return {"stdout": "", "stderr": "", "outputTruncated": True}
        return reply

    dest_fail = sub2 / "never_big.bin"
    dest_fail2 = sub2 / "never_extra.bin"
    with pytest.raises(ColabFailure, match="colab_output_truncated"):
        asyncio.run(
            run_colab(
                script2,
                inputs2,
                call=always_trunc_transport,
                fetch=[("big.bin", dest_fail), ("extra.bin", dest_fail2)],
                sleep=fake2.sleep,
                clock=fake2.clock,
            )
        )
    assert not dest_fail.exists() and not dest_fail2.exists()
    fake2.assert_clean()


@pytest.mark.parametrize(
    ("char", "count", "expected_execs"),
    [
        ("\u00e9", 120_000, 2),  # 240 KB UTF-8; stays inline without \uXXXX expansion.
        ("\x00", 120_000, 2),  # 720 KB if JSON-escaped; spills to Base64 stdout_stream in 160 KB.
        ("\u00e9", 400_000, 3),  # 800 KB UTF-8; spills and pages remaining stdout in 1 follow-up call.
    ],
    ids=["120k_non_ascii", "120k_escaped_nul", "400k_non_ascii_paged"],
)
def test_colab_multibyte_escaped_and_oversized_stdout_stay_within_wire_budget(
    tmp_path, monkeypatch, char, count, expected_execs
):
    from bayn_research.intraday.colab_intraday import INLINE_STDOUT_BYTES

    text = char * count
    body = f'from pathlib import Path\nPath("o.bin").write_bytes(b"ok")\nprint({char!r} * {count}, end="")\n'
    fake, script, inputs = _compact_colab_fixture(tmp_path, monkeypatch, script_body=body)
    compute_wire = []

    async def strict_transport(name, args):
        reply = await fake.call(name, args)
        if name == "execute_code":
            wire = len(reply.get("stdout", "").encode("utf-8")) + len(reply.get("stderr", "").encode("utf-8"))
            if "subprocess.run" in args["code"]:
                compute_wire.append(wire)
            if wire > INLINE_STDOUT_BYTES:
                return {"stdout": reply["stdout"][:1024], "stderr": "", "outputTruncated": True}
        return reply

    dest = tmp_path / "got_o.bin"
    result = asyncio.run(run_colab(script, inputs, call=strict_transport, fetch=[("o.bin", dest)], sleep=fake.sleep))
    assert compute_wire == [compute_wire[0]] and compute_wire[0] <= INLINE_STDOUT_BYTES
    assert sum(1 for c in fake.calls if c == "execute_code") == expected_execs
    assert result["stdout"] == text
    assert dest.read_bytes() == b"ok"
    assert result["outputs"]["o.bin"] == _sha(dest)
    fake.assert_clean()


def test_colab_corrupt_spilled_stdout_fails_closed_without_publishing_outputs(tmp_path, monkeypatch):
    body = 'from pathlib import Path\nPath("o.bin").write_bytes(b"ok")\nprint("\\u00e9" * 400_000, end="")\n'
    fake, script, inputs = _compact_colab_fixture(tmp_path, monkeypatch, script_body=body)

    async def corrupt_stdout_tail(name, args):
        if name == "execute_code" and "_chunks = []" in args["code"]:
            fake.kernel["_stdout_bytes"] = b"!" * len(fake.kernel["_stdout_bytes"])
        return await fake.call(name, args)

    dest = tmp_path / "never_o.bin"
    with pytest.raises(ColabFailure, match="colab_download_digest"):
        asyncio.run(run_colab(script, inputs, call=corrupt_stdout_tail, fetch=[("o.bin", dest)], sleep=fake.sleep))
    assert not dest.exists()
    fake.assert_clean()


def test_colab_compute_truncation_never_replays_and_publish_rolls_back_on_race(tmp_path, monkeypatch):
    # 1. outputTruncated on compute raises colab_output_truncated without replaying compute or publishing files.
    sub1 = tmp_path / "c_trunc"
    sub1.mkdir()
    counter = sub1 / "count.txt"
    body = f"""
from pathlib import Path
p = Path({str(counter)!r})
p.write_text(str((int(p.read_text()) if p.exists() else 0) + 1))
Path("a.json").write_text("{{}}", encoding="utf-8")
print("ok")
"""
    fake, script, inputs = _compact_colab_fixture(sub1, monkeypatch, script_body=body)

    async def trunc_compute(name, args):
        reply = await fake.call(name, args)
        if name == "execute_code" and "subprocess.run" in args["code"]:
            return {"stdout": "", "stderr": "", "outputTruncated": True}
        return reply

    dest = sub1 / "never_a.json"
    with pytest.raises(ColabFailure, match="colab_output_truncated"):
        asyncio.run(run_colab(script, inputs, call=trunc_compute, fetch=[("a.json", dest)], sleep=fake.sleep))
    assert counter.read_text() == "1"
    assert not dest.exists()
    fake.assert_clean()

    # 2. If a second destination appears mid-run, exclusive "xb" fails and rolls back the first created file.
    sub2 = tmp_path / "race"
    sub2.mkdir()
    fake2, script2, inputs2 = _compact_colab_fixture(sub2, monkeypatch)
    dest_a = sub2 / "race_freeze.json"
    dest_b = sub2 / "race_receipt.json"

    async def racing_transport(name, args):
        reply = await fake2.call(name, args)
        if name == "execute_code" and "subprocess.run" in args["code"]:
            dest_b.write_text("preexisting", encoding="utf-8")
        return reply

    with pytest.raises(FileExistsError):
        asyncio.run(
            run_colab(
                script2,
                inputs2,
                call=racing_transport,
                fetch=[("freeze.json", dest_a), ("intraday_receipt.json", dest_b)],
                sleep=fake2.sleep,
            )
        )
    assert not dest_a.exists()
    assert dest_b.read_text(encoding="utf-8") == "preexisting"
    fake2.assert_clean()

    # 3. Zero fetch outputs on a compact 1-upload job uses 2 execute_code calls and preserves raw stdout/stderr.
    sub3 = tmp_path / "no_fetch"
    sub3.mkdir()
    fake3, script3, inputs3 = _compact_colab_fixture(sub3, monkeypatch)
    result = asyncio.run(run_colab(script3, inputs3, call=fake3.call, fetch=(), sleep=fake3.sleep))
    assert sum(1 for c in fake3.calls if c == "execute_code") == 2
    assert result["stdout"] == '{"done": true}'
    assert result["stderr"] == "warn-line"
    assert result["outputs"] == {}
    fake3.assert_clean()


def test_colab_explicit_t4_cli_to_transport_filtering_and_cleanup(tmp_path, monkeypatch, capsys):
    def _spec(accelerator, shape="STANDARD", *, eligible=True):
        return {
            "eligible": eligible,
            "key": {"variant": "VARIANT_GPU", "shape": f"SHAPE_{shape}", "accelerator": accelerator},
        }

    fake, script, inputs = _compact_colab_fixture(tmp_path, monkeypatch)
    monkeypatch.setattr(torch.cuda, "get_device_name", lambda i: "Tesla T4" if i == 0 else "")
    panel, panel_sha = inputs[0]

    @asynccontextmanager
    async def fake_bridge():
        yield fake.call

    monkeypatch.setattr("bayn_research.intraday.colab_intraday._bridge", fake_bridge)
    monkeypatch.setitem(run_colab.__kwdefaults__, "sleep", fake.sleep)

    # 1. CLI --accelerator T4 routes through run_colab -> run_workload with zero L4/A100 attempts and full cleanup.
    out_cli = tmp_path / "cli_freeze.json"
    cli_argv = [
        "cli",
        "run-colab",
        str(script),
        "--npz",
        str(panel),
        panel_sha,
        "--accelerator",
        "T4",
        "--fetch",
        "freeze.json",
        str(out_cli),
    ]
    monkeypatch.setattr(sys, "argv", cli_argv)
    main()
    result = json.loads(capsys.readouterr().out)
    assert fake.attempts == [("T4", "SHAPE_HIGHMEM"), ("T4", "SHAPE_STANDARD")]
    assert fake.delays == [2.0]
    assert sum(1 for c in fake.calls if c == "execute_code") == 2
    assert result["accelerator"] == "T4" and result["device"] == "Tesla T4"
    assert result["outputs"] == {"freeze.json": _sha(out_cli)}
    assert result["runtimes_after_cleanup"] == []
    fake.assert_clean()

    # 2. Empty T4 offer (eligible A100/L4 and ineligible T4) fails closed with zero create_runtime calls.
    empty = _Colab()

    async def no_t4_transport(name, args):
        if name == "list_runtime_specs":
            empty.calls.append(name)
            return {"runtimeSpecs": [_spec("A100", "HIGHMEM"), _spec("L4"), _spec("T4", eligible=False)]}
        return await empty.call(name, args)

    with pytest.raises(ColabFailure, match=r"colab_accelerator_unavailable: T4$"):
        asyncio.run(run_colab(script, inputs, call=no_t4_transport, accelerator="T4", sleep=empty.sleep))
    assert empty.attempts == []
    assert empty.calls == ["list_runtimes", "list_runtime_specs"]

    # 3. Rejected T4 create with eligible L4 never falls back to L4 and still reconciles/deletes an orphan runtime.
    orphan = _Colab()

    async def orphan_t4_transport(name, args):
        if name == "list_runtime_specs":
            orphan.calls.append(name)
            return {"runtimeSpecs": [_spec("L4"), _spec("T4")]}
        if name == "create_runtime":
            orphan.calls.append(name)
            spec = args["runtime"]["runtimeSpec"]
            orphan.attempts.append((spec["accelerator"], spec["shape"]))
            orphan.runtime = "runtimes/run-test-" + args["runtimeId"]
            raise ColabFailure("FAILED_PRECONDITION")
        return await orphan.call(name, args)

    with pytest.raises(ColabFailure, match="FAILED_PRECONDITION"):
        asyncio.run(run_colab(script, inputs, call=orphan_t4_transport, accelerator="T4", sleep=orphan.sleep))
    assert orphan.attempts == [("T4", "SHAPE_STANDARD")]
    assert orphan.runtime is None
    assert orphan.calls == [
        "list_runtimes",
        "list_runtime_specs",
        "create_runtime",
        "list_runtimes",
        "delete_runtime",
        "list_runtimes",
    ]

    # 4. Unsupported accelerators fail locally before touching transport.
    with pytest.raises(ValueError, match="L4, T4 or auto"):
        asyncio.run(run_colab(script, inputs, call=empty.call, accelerator="A100", sleep=empty.sleep))


def test_freeze_does_not_credit_selected_loser_with_another_arms_sharpe(tmp_path):
    _, family = _study(tmp_path / "dev.npz", "2024-01-02")
    specs = [{"direction": 1}, {"direction": -1}]
    for i in [0, 1]:
        path = tmp_path / f"choice-{i}.json"
        write_freeze(path, specs, family, selected=i)
        stats = json.loads(path.read_bytes())["statistics"]
        for bp in ["2", "3"]:
            if i == 0:
                assert stats[bp]["perm_p"] < 0.05
            else:
                assert stats[bp]["perm_p"] == 1


def test_freeze_refuses_displaced_family_calendar(tmp_path):
    _, family = _study(tmp_path / "dev.npz", "2024-01-02")
    family[1] = replace(family[1], dates=tuple(reversed(family[1].dates)))
    path = tmp_path / "freeze.json"
    with pytest.raises(ValueError, match="calendar"):
        write_freeze(path, [{"side": 1}, {"side": -1}], family, selected=0)
    assert not path.exists()


class _ClockedColab(_Colab):
    """Fake-clock Colab simulator with real call costs and a rolling execute_code window."""

    def __init__(
        self,
        *,
        limit: int = 7,
        window: float = 60.0,
        mode: str = "reject_no_hint",
        chunk0_s: float = 5.94,
        compute_s: float = 2.0,
        jitter_s: float = 0.0,
        peer_bursts: tuple[tuple[float, int], ...] = (),
    ):
        super().__init__()
        self.limit, self.window, self.mode = limit, window, mode
        self.chunk0_s, self.compute_s, self.jitter_s = chunk0_s, compute_s, jitter_s
        self.peer_bursts, self._peer_idx, self.window_ts = peer_bursts, 0, deque()
        self.throttled_calls = self.exec_attempts = self.upload_calls = 0
        self.gateway_wait_s = 0.0

    def _prune(self) -> None:
        while self._peer_idx < len(self.peer_bursts) and self.peer_bursts[self._peer_idx][0] <= self.now:
            t_peer, count = self.peer_bursts[self._peer_idx]
            self.window_ts.extend([t_peer] * count)
            self._peer_idx += 1
        while self.window_ts and self.now - self.window_ts[0] >= self.window:
            self.window_ts.popleft()

    async def call(self, name, args):
        if name in ("create_session", "delete_runtime"):
            self.now += 42.96 if name == "create_session" else 1.5
            return await super().call(name, args)
        if name != "execute_code":
            return await super().call(name, args)
        self.exec_attempts += 1
        jitter = self.jitter_s if self.exec_attempts % 7 == 1 else self.jitter_s * 0.2
        self.now += jitter
        self._prune()
        if len(self.window_ts) >= self.limit:
            rem = self.window_ts[0] + self.window - self.now
            if self.mode == "queue":
                self.gateway_wait_s += rem
                self.now += rem
                self._prune()
            else:
                self.throttled_calls += 1
                self.now += max(0.0, 0.66 - jitter)
                if self.mode == "reject_fixed62":
                    raise McpError(
                        ErrorData(
                            code=-32000,
                            message="HTTP 429",
                            data={"code": "colab_upstream_error", "errorCode": "RATE_LIMITED", "retryAfterSeconds": 62},
                        )
                    )
                raise ColabFailure("RATE_LIMITED")
        self.window_ts.append(self.now)
        code = args["code"]
        if "b64decode" in code:
            dur = self.chunk0_s if self.upload_calls == 0 else 1.18
            self.upload_calls += 1
        else:
            dur = self.compute_s if "subprocess.run" in code else 1.18
        self.now += max(0.0, dur - jitter)
        return await super().call(name, args)


def _run_clocked(script, inputs, sim, *, call=None, sleep=None, fetch=()):
    return asyncio.run(
        run_colab(
            script,
            inputs,
            call=sim.call if call is None else call,
            accelerator="auto",
            chunk_bytes=MIN_CHUNK_BYTES,
            fetch=fetch,
            sleep=sim.sleep if sleep is None else sleep,
            clock=sim.clock,
        )
    )


def test_default_upload_and_compute_fit_a_four_mib_study_in_one_window(tmp_path, monkeypatch):
    _, script, inputs = _compact_colab_fixture(tmp_path, monkeypatch, npz_bytes=4 * 1024**2)
    sim = _ClockedColab(limit=7, window=62.0, mode="reject_fixed62", jitter_s=0.2)
    dest = tmp_path / "score.json"

    async def transport(name, args):
        if name == "execute_code":
            # Leave room for the bridge envelope after Base64 encoding and the integrity checks.
            assert len(json.dumps(args).encode()) < 1024**2
        return await sim.call(name, args)

    result = asyncio.run(
        run_colab(
            script,
            inputs,
            call=transport,
            accelerator="auto",
            sleep=sim.sleep,
            clock=sim.clock,
            fetch=[("freeze.json", dest)],
        )
    )
    assert sim.exec_attempts <= EXECUTE_WINDOW_LIMIT
    assert sim.delays == [] and sim.throttled_calls == 0
    assert result["outputs"] == {"freeze.json": _sha(dest)}
    assert result["bundle_sha256"] == _sha(sim.kernel["bundle"])
    sim.assert_clean()


@pytest.mark.parametrize("chunks", [1, 7, 8, 23, 60])
def test_colab_pacer_avoids_throttles_without_slowing_small_scripts(tmp_path, monkeypatch, chunks):
    _, script, inputs = _compact_colab_fixture(tmp_path, monkeypatch, npz_bytes=(chunks - 1) * MIN_CHUNK_BYTES + 40_000)
    for tag, window, mode, jitter in (
        ("up7_60", 60.0, "reject_no_hint", 0.0),
        ("gw7_62", 62.0, "reject_fixed62", 0.2),
        ("gw7_q", 62.0, "queue", 0.2),
    ):
        sim = _ClockedColab(limit=7, window=window, mode=mode, jitter_s=jitter)
        dest = tmp_path / f"{tag}.json"
        res = _run_clocked(script, inputs, sim, fetch=[("freeze.json", dest)])
        assert (sim.upload_calls, sim.throttled_calls, sim.gateway_wait_s) == (chunks, 0, 0.0)
        assert res["outputs"] == {"freeze.json": _sha(dest)} and res["bundle_sha256"] == _sha(sim.kernel["bundle"])
        sim.assert_clean()
        if chunks == 1:
            assert sim.delays == [] and sim.now == pytest.approx(42.96 + 5.94 + 2.0 + 1.5, abs=1e-6)
        elif chunks == 23:
            assert sim.now < 245.0
        elif chunks == 60:
            assert sim.now < 560.0


def test_colab_pacer_retry_after_no_early_retry_and_bounded_contention(tmp_path, monkeypatch):
    # 1. Explicit Retry-After mid-burst honors exact server hint (no double-sleep) with identical executionId.
    _, script, inputs = _compact_colab_fixture(tmp_path, monkeypatch, npz_bytes=6 * MIN_CHUNK_BYTES + 40_000)
    sim1 = _ClockedColab(limit=100, window=62.0)
    seen_ids: list[str] = []

    async def hint_transport(name, args):
        if name == "execute_code" and sim1.upload_calls == 5:
            seen_ids.append(args["executionId"])
            if len(seen_ids) == 1:
                sim1.now += 0.66
                raise ColabFailure("RATE_LIMITED", "Retry-After: 19")
        return await sim1.call(name, args)

    dest1 = tmp_path / "hint.json"
    res1 = _run_clocked(script, inputs, sim1, call=hint_transport, fetch=[("freeze.json", dest1)])
    assert seen_ids == [seen_ids[0]] * 2 and sim1.delays[0] == 19.0 and res1["outputs"] == {"freeze.json": _sha(dest1)}
    sim1.assert_clean()

    # 2. Bare RATE_LIMITED never retries earlier than 15s even when oldest slot is <15s from expiry,
    #    and persistent contention stops after 3 retries without running compute or throttling cleanup.
    sim2 = _ClockedColab(limit=100, window=62.0, chunk0_s=50.0)
    blocked = 0

    async def late_throttle(name, args):
        nonlocal blocked
        if name == "execute_code" and sim2.upload_calls >= 6:
            blocked += 1
            sim2.now += 0.66
            raise ColabFailure("RATE_LIMITED")
        return await sim2.call(name, args)

    dest2 = tmp_path / "never.json"
    with pytest.raises(ColabFailure, match="colab_rate_limit_exhausted"):
        _run_clocked(script, inputs, sim2, call=late_throttle, fetch=[("freeze.json", dest2)])
    assert blocked == 4 and sim2.delays == [15, 30, 60] and "process" not in sim2.kernel and not dest2.exists()
    sim2.assert_clean()

    # 3. Stricter 6/62s server adapts 7->6 and recovers cleanly; transient peer contention (<4 in window) does not
    #    collapse cap; create_runtime RATE_LIMITED stays isolated from execute_code pacing.
    _, script24, inputs24 = _compact_colab_fixture(tmp_path, monkeypatch, npz_bytes=23 * MIN_CHUNK_BYTES + 40_000)
    for mode in ("reject_no_hint", "reject_fixed62"):
        sim3 = _ClockedColab(limit=6, window=62.0, mode=mode, jitter_s=0.2)
        dest3 = tmp_path / f"strict_{mode}.json"
        res3 = _run_clocked(script24, inputs24, sim3, fetch=[("freeze.json", dest3)])
        assert sim3.throttled_calls == 2 and res3["outputs"] == {"freeze.json": _sha(dest3)}
        assert sim3.delays[0] == (62.0 if mode == "reject_fixed62" else pytest.approx(50.0, abs=2.0))
        sim3.assert_clean()

    _, script14, inputs14 = _compact_colab_fixture(tmp_path, monkeypatch, npz_bytes=13 * MIN_CHUNK_BYTES + 40_000)
    sim4 = _ClockedColab(limit=7, window=62.0, peer_bursts=((30.0, 5),))
    create_rl = True

    async def peer_and_create_rl(name, args):
        nonlocal create_rl
        if name == "create_runtime" and create_rl:
            create_rl = False
            raise ColabFailure("RATE_LIMITED", "Retry-After: 17")
        return await sim4.call(name, args)

    res4 = _run_clocked(script14, inputs14, sim4, call=peer_and_create_rl)
    assert sim4.delays[:3] == [17.0, 15, 30] and sim4.throttled_calls == 2 and sim4.now < 205.0
    assert res4["stdout"] == '{"done": true}'
    sim4.assert_clean()


def test_colab_pacer_elapsed_long_rpc_cancellation_and_readback(tmp_path, monkeypatch):
    # 1. Cancellation mid-pacing sleep runs cleanup immediately with 0 pacing wait and publishes nothing.
    _, script, inputs = _compact_colab_fixture(tmp_path, monkeypatch, npz_bytes=7 * MIN_CHUNK_BYTES + 40_000)
    sim1 = _ClockedColab(limit=7, window=62.0)
    cancel_at = None

    async def cancel_on_pace(seconds: float) -> None:
        nonlocal cancel_at
        if sim1.upload_calls == EXECUTE_WINDOW_LIMIT:
            cancel_at = sim1.now
            raise asyncio.CancelledError("cancelled while pacing")
        await sim1.sleep(seconds)

    dest1 = tmp_path / "cancelled.json"
    with pytest.raises(asyncio.CancelledError):
        _run_clocked(script, inputs, sim1, sleep=cancel_on_pace, fetch=[("freeze.json", dest1)])
    assert cancel_at is not None and sim1.exec_attempts == EXECUTE_WINDOW_LIMIT
    assert sim1.now == pytest.approx(cancel_at + 1.5, abs=1e-6) and "process" not in sim1.kernel and not dest1.exists()
    sim1.assert_clean()

    # 2. Elapsed long RPCs credit the rolling window: 50s chunk 0 trims wait before call 8, and 70s compute expires
    #    prior slots so paged download (with outputTruncated halving) runs with 0 throttles and verified SHA readback.
    counter = tmp_path / "count.txt"
    body = f"""
from pathlib import Path
p = Path({str(counter)!r})
p.write_text(str((int(p.read_text()) if p.exists() else 0) + 1))
Path("big.bin").write_bytes(bytes(range(256)) * 3200)
print("ok", end="")
"""
    _, script2, inputs2 = _compact_colab_fixture(
        tmp_path, monkeypatch, npz_bytes=6 * MIN_CHUNK_BYTES + 40_000, script_body=body
    )
    sim2 = _ClockedColab(limit=7, window=62.0, chunk0_s=50.0, compute_s=70.0, jitter_s=0.2)
    truncated_once = False

    async def trunc_once(name, args):
        nonlocal truncated_once
        reply = await sim2.call(name, args)
        if name == "execute_code" and "_chunks = []" in args["code"] and not truncated_once:
            truncated_once = True
            return {"stdout": "", "stderr": "", "outputTruncated": True}
        return reply

    dest2 = tmp_path / "big.bin"
    res2 = _run_clocked(script2, inputs2, sim2, call=trunc_once, fetch=[("big.bin", dest2)])
    expected_wait = EXECUTE_WINDOW_SECONDS - (50.0 + 6 * 1.18)
    assert counter.read_text() == "1" and truncated_once and sim2.throttled_calls == 0
    assert len(sim2.delays) == 1 and sim2.delays[0] == pytest.approx(expected_wait, abs=0.5)
    assert dest2.read_bytes() == bytes(range(256)) * 3200 and res2["outputs"] == {"big.bin": _sha(dest2)}
    sim2.assert_clean()
