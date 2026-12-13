"""Correctness, guard, unbiasedness, precision, and GPU tests for bayn_research.kernels.matched_placebo."""

from __future__ import annotations

import itertools
import math
import os
import subprocess
import sys
from fractions import Fraction
from pathlib import Path

import pytest

from bayn_research.kernels import matched_placebo
from bayn_research.kernels.matched_placebo import (
    DEFAULT_CHUNK_BYTES,
    MatchedPlaceboResult,
    _fill_uniform_indices,
    _prepare_sampler,
    matched_placebo_contrast,
)

SRC_ROOT = Path(__file__).resolve().parents[1] / "src"


def _exact_enumeration(
    observations: list[float], valid_alternatives: list[list[float]]
) -> tuple[float, float, float, float]:
    """Independent exact rational Cartesian-product oracle for small contrasts."""
    obs_exact = sum((Fraction(x) for x in observations), Fraction(0))
    totals = [sum((Fraction(v) for v in combo), Fraction(0)) for combo in itertools.product(*valid_alternatives)]
    n_total = len(totals)
    mean_exact = sum(totals, Fraction(0)) / n_total
    var_exact = sum(((t - mean_exact) ** 2 for t in totals), Fraction(0)) / n_total
    return (
        float(obs_exact),
        float(mean_exact),
        math.sqrt(float(var_exact)),
        sum(t >= obs_exact for t in totals) / n_total,
    )


def _pad(torch, valid_rows: list[list[float]], width: int, pad_values: list[float], dtype=None):
    alts = torch.empty((len(valid_rows), width), dtype=torch.float64 if dtype is None else dtype)
    counts = torch.tensor([len(r) for r in valid_rows], dtype=torch.int64)
    k = 0
    for i, row in enumerate(valid_rows):
        for j, val in enumerate(row):
            alts[i, j] = val
        for j in range(len(row), width):
            alts[i, j] = pad_values[k % len(pad_values)]
            k += 1
    return alts, counts


def test_public_api_and_no_torch_import_safety(tmp_path):
    assert matched_placebo.__all__ == ["DEFAULT_CHUNK_BYTES", "MatchedPlaceboResult", "matched_placebo_contrast"]
    assert DEFAULT_CHUNK_BYTES == 16 * 1024 * 1024
    probe = (
        "import importlib.abc, sys\n"
        "class _BlockTorch(importlib.abc.MetaPathFinder):\n"
        "    def find_spec(self, fullname, path, target=None):\n"
        "        if fullname == 'torch' or fullname.startswith('torch.'):\n"
        "            raise ModuleNotFoundError('blocked torch')\n"
        "        return None\n"
        "sys.meta_path.insert(0, _BlockTorch())\n"
        "from bayn_research.kernels.matched_placebo import MatchedPlaceboResult, matched_placebo_contrast\n"
        "try:\n"
        "    matched_placebo_contrast(None, None, None, draws=10, seed=0)\n"
        "except ModuleNotFoundError:\n"
        "    print('NO_TORCH_OK')\n"
    )
    env = {**os.environ, "PYTHONPATH": os.pathsep.join(filter(None, [str(SRC_ROOT), os.environ.get("PYTHONPATH", "")]))}
    proc = subprocess.run(
        [sys.executable, "-c", probe], cwd=tmp_path, env=env, capture_output=True, text=True, timeout=15
    )
    assert proc.returncode == 0, proc.stderr
    assert proc.stdout.strip() == "NO_TORCH_OK"


@pytest.mark.parametrize(
    ("observations", "valid_rows", "width"),
    [
        ([-1.25, 2.5, 0.0, 0.75], [[-1.25], [-0.5, 1.0, 2.5], [-2.0, 0.0], [-1.0, 0.25, 0.75, 3.0]], 6),
        ([1.5, -0.5, -1.0, 0.0, 2.0], [[1.5, -1.5], [-0.5, 0.5], [-1.0, 1.0], [0.0, 0.0], [2.0, -2.0]], 2),
        ([0.0, 0.0, 0.0], [[-1.0, 0.0, 1.0], [-0.5, 0.5], [-0.5, 0.0, 0.5]], 5),
        ([-3.5, -0.25, 1.0], [[-4.0, -3.5, -1.0, 0.0, 2.0], [-0.25, 0.25, -0.75], [-2.0, 1.0]], 5),
    ],
)
def test_matches_tiny_exact_enumeration(observations, valid_rows, width):
    torch = pytest.importorskip("torch")
    obs_exact, mean_exact, std_exact, tail_exact = _exact_enumeration(observations, valid_rows)
    obs = torch.tensor(observations, dtype=torch.float64)
    alts, counts = _pad(torch, valid_rows, width, [float("nan"), float("inf"), float("-inf"), 1e300, -1e300])

    draws = 25_000
    res = matched_placebo_contrast(obs, alts, counts, draws=draws, seed=20261213)
    assert res.identifiable is True and res.reason is None
    assert (res.n_rows, res.draws, res.seed) == (len(observations), draws, 20261213)
    assert res.observed_total == pytest.approx(obs_exact, abs=1e-13, rel=1e-13)
    assert res.null_mean == pytest.approx(mean_exact, abs=1e-13, rel=1e-13)
    assert res.null_std == pytest.approx(std_exact, abs=1e-13, rel=1e-13)
    assert res.exceedances is not None and 0 <= res.exceedances <= draws
    assert res.p_value == (res.exceedances + 1) / (draws + 1)
    se = math.sqrt(max(tail_exact * (1.0 - tail_exact), 1e-6) / draws)
    assert abs(res.exceedances / draws - tail_exact) <= 4.5 * se


def test_exact_tie_boundaries_and_tiny_scale():
    torch = pytest.importorskip("torch")
    alts = torch.tensor([[-2.0, 1.0, float("nan")], [-1.0, 3.0, 0.0]], dtype=torch.float64)
    counts = torch.tensor([2, 3], dtype=torch.int64)

    r_min = matched_placebo_contrast(torch.tensor([-2.0, -1.0], dtype=torch.float64), alts, counts, draws=2_000, seed=7)
    assert r_min.exceedances == 2_000 and r_min.p_value == 1.0

    r_above = matched_placebo_contrast(torch.tensor([2.0, 2.5], dtype=torch.float64), alts, counts, draws=2_000, seed=7)
    assert r_above.exceedances == 0 and r_above.p_value == 1.0 / 2_001

    r_max = matched_placebo_contrast(torch.tensor([1.0, 3.0], dtype=torch.float64), alts, counts, draws=20_000, seed=7)
    assert r_max.exceedances is not None
    assert abs(r_max.exceedances / 20_000 - 1.0 / 6.0) <= 4.5 * math.sqrt((1.0 / 6.0) * (5.0 / 6.0) / 20_000)

    r_tiny = matched_placebo_contrast(
        torch.tensor([1e-15], dtype=torch.float64),
        torch.tensor([[0.0, 2e-15]], dtype=torch.float64),
        torch.tensor([2]),
        draws=10_000,
        seed=11,
    )
    assert r_tiny.exceedances is not None and abs(r_tiny.exceedances / 10_000 - 0.5) <= 4.5 * math.sqrt(0.25 / 10_000)


def test_non_identifiable_no_support_and_zero_variance():
    torch = pytest.importorskip("torch")

    for width in (0, 1, 10):
        res = matched_placebo_contrast(
            torch.empty((0,), dtype=torch.float64),
            torch.empty((0, width), dtype=torch.float64),
            torch.empty((0,), dtype=torch.int64),
            draws=100,
            seed=42,
        )
        assert res == MatchedPlaceboResult(False, "no_support", 0, 100, 42, None, None, None, None, None)

    # Singleton counts == 1 with poisoned padding.
    r1 = matched_placebo_contrast(
        torch.tensor([1.5, -0.5, 2.0], dtype=torch.float64),
        torch.tensor([[1.0, float("nan")], [-0.5, float("inf")], [2.0, float("-inf")]], dtype=torch.float64),
        torch.tensor([1, 1, 1]),
        draws=500,
        seed=1,
    )
    assert r1 == MatchedPlaceboResult(False, "zero_variance", 3, 500, 1, 3.0, 2.5, 0.0, None, None)

    # All-zero valid payoffs.
    r2 = matched_placebo_contrast(
        torch.zeros(2, dtype=torch.float64),
        torch.tensor([[0.0, 0.0, 0.0], [0.0, 0.0, float("nan")]], dtype=torch.float64),
        torch.tensor([3, 2]),
        draws=500,
        seed=2,
    )
    assert r2 == MatchedPlaceboResult(False, "zero_variance", 2, 500, 2, 0.0, 0.0, 0.0, None, None)

    # Repeated 0.1 where naive (0.1 + 0.1 + 0.1) / 3 leaves 1.9e-34 residual variance.
    r3 = matched_placebo_contrast(
        torch.tensor([0.2, -0.3], dtype=torch.float64),
        torch.tensor([[0.1, 0.1, 0.1, float("inf")], [-0.3, -0.3, -0.3, float("nan")]], dtype=torch.float64),
        torch.tensor([3, 3]),
        draws=500,
        seed=3,
    )
    assert r3.identifiable is False and r3.reason == "zero_variance"
    assert r3.null_std == 0.0 and r3.null_mean == pytest.approx(-0.2, abs=1e-15)
    assert r3.exceedances is None and r3.p_value is None


def test_lemire_sampler_unbiased_and_guards_impossible_support():
    torch = pytest.importorskip("torch")

    # Exact exhaustive enumeration of Lemire's acceptance rule for bits=4 across c in 1..10.
    mod, mask = 1 << 4, (1 << 4) - 1
    for c in range(1, 11):
        hist = [0] * c
        for u in range(mod):
            m = u * c
            if (m & mask) >= (mod % c):
                hist[m >> 4] += 1
        assert hist == [mod // c] * c

    # Heavy rejection paths (3-bit for c <= 8, 4-bit for c <= 10) and actual 31-bit path.
    n_draws = 30_000
    for test_bits, count_vals in (
        (3, [1, 2, 3, 5, 6, 7, 8]),
        (4, [1, 2, 3, 5, 6, 7, 9, 10]),
        (31, [1, 2, 3, 5, 6, 7, 9, 10]),
    ):
        counts = torch.tensor(count_vals, dtype=torch.int64)
        thresh, has_reject = _prepare_sampler(counts, bits=test_bits)
        m_buf = torch.empty((n_draws, len(count_vals)), dtype=torch.int64)
        low_buf = torch.empty_like(m_buf)
        rej_buf = torch.empty((n_draws, len(count_vals)), dtype=torch.bool)
        gen = torch.Generator(device="cpu").manual_seed(900 + test_bits)
        _fill_uniform_indices(m_buf, low_buf, rej_buf, counts, thresh, gen, has_reject=has_reject, bits=test_bits)

        for col, c in enumerate(count_vals):
            samples = m_buf[:, col]
            assert int(samples.min().item()) >= 0 and int(samples.max().item()) < c
            if c > 1:
                freq = torch.bincount(samples, minlength=c).to(torch.float64)
                expected = n_draws / c
                chi2 = float(((freq - expected).square() / expected).sum().item())
                assert chi2 < 35.0, f"positional bias for bits={test_bits}, c={c}: chi2={chi2}"

    # Impossible support must fail closed deterministically instead of looping forever.
    with pytest.raises(ValueError, match="1 <= count <= 8"):
        _prepare_sampler(torch.tensor([3, 9], dtype=torch.int64), bits=3)
    with pytest.raises(ValueError, match="1 <= count <= 8"):
        bad_c = torch.tensor([9], dtype=torch.int64)
        _fill_uniform_indices(
            torch.empty((4, 1), dtype=torch.int64),
            torch.empty((4, 1), dtype=torch.int64),
            torch.empty((4, 1), dtype=torch.bool),
            bad_c,
            torch.tensor([8], dtype=torch.int64),
            torch.Generator().manual_seed(0),
            has_reject=True,
            bits=3,
        )
    for bad_bits in (0, 32, -1):
        with pytest.raises(ValueError, match="bits must be"):
            _prepare_sampler(torch.tensor([2], dtype=torch.int64), bits=bad_bits)
    with pytest.raises(ValueError, match="rejection thresholds"):
        _fill_uniform_indices(
            torch.empty((4, 1), dtype=torch.int64),
            torch.empty((4, 1), dtype=torch.int64),
            torch.empty((4, 1), dtype=torch.bool),
            torch.tensor([3], dtype=torch.int64),
            torch.tensor([0], dtype=torch.int64),
            torch.Generator().manual_seed(0),
            has_reject=False,
            bits=3,
        )


def test_padding_and_column_order_invariance():
    torch = pytest.importorskip("torch")
    valid_rows = [[-1.5, 0.25, 2.0], [0.5], [-0.75, 1.25, -0.25, 3.0, 0.0]]
    obs = torch.tensor([0.25, 0.5, 1.25], dtype=torch.float64)

    a_zero, counts = _pad(torch, valid_rows, 7, [0.0])
    a_huge, _ = _pad(torch, valid_rows, 7, [1e300, -1e300])
    a_nan, _ = _pad(torch, valid_rows, 7, [float("nan"), float("inf"), float("-inf")])
    assert (
        matched_placebo_contrast(obs, a_zero, counts, draws=5_000, seed=12345)
        == matched_placebo_contrast(obs, a_huge, counts, draws=5_000, seed=12345)
        == matched_placebo_contrast(obs, a_nan, counts, draws=5_000, seed=12345)
    )

    a_rev, c_rev = _pad(torch, [list(reversed(r)) for r in valid_rows], 7, [float("nan")])
    r_rev = matched_placebo_contrast(obs, a_rev, c_rev, draws=20_000, seed=12345)
    _, mean_ex, std_ex, tail_ex = _exact_enumeration(obs.tolist(), valid_rows)
    assert r_rev.null_mean == pytest.approx(mean_ex, abs=1e-14, rel=1e-14)
    assert r_rev.null_std == pytest.approx(std_ex, abs=1e-14, rel=1e-14)
    assert r_rev.exceedances is not None and abs(r_rev.exceedances / 20_000 - tail_ex) <= 4.5 * math.sqrt(
        tail_ex * (1.0 - tail_ex) / 20_000
    )


def test_no_silent_precision_loss_and_overflow_guards():
    torch = pytest.importorskip("torch")

    # Large-offset cancellation guard including adjacent float64s where mean rounds to offset.
    off = 1e12
    rows = [[off, off + 1.0, off + 2.0], [off - 1.0, off + 1.0]]
    obs = torch.tensor([off + 1.0, off], dtype=torch.float64)
    alts, counts = _pad(torch, rows, 4, [float("nan")])
    _, mean_ex, std_ex, _ = _exact_enumeration(obs.tolist(), rows)
    r_off = matched_placebo_contrast(obs, alts, counts, draws=1_000, seed=5)
    assert r_off.null_mean == pytest.approx(mean_ex, abs=1e-4, rel=1e-15)
    assert r_off.null_std == pytest.approx(std_ex, abs=1e-12, rel=1e-12)

    adj_obs = torch.tensor([1e16], dtype=torch.float64)
    adj_alts = torch.tensor([[1e16, 1e16 + 2.0, float("nan")]], dtype=torch.float64)
    r_adj = matched_placebo_contrast(adj_obs, adj_alts, torch.tensor([2]), draws=1_000, seed=5)
    assert r_adj.identifiable is True and r_adj.null_std == pytest.approx(1.0, abs=1e-15, rel=1e-15)

    # Sub-underflow (1e-200) and extreme +/-1e308 single-row moments.
    r_sub = matched_placebo_contrast(
        torch.tensor([0.0], dtype=torch.float64),
        torch.tensor([[0.0, 1e-200]], dtype=torch.float64),
        torch.tensor([2]),
        draws=100,
        seed=6,
    )
    assert r_sub.identifiable is True and r_sub.null_std == pytest.approx(5e-201, rel=1e-14)

    r_ext = matched_placebo_contrast(
        torch.tensor([0.0], dtype=torch.float64),
        torch.tensor([[-1e308, 1e308]], dtype=torch.float64),
        torch.tensor([2]),
        draws=100,
        seed=7,
    )
    assert r_ext.identifiable is True and r_ext.null_mean == 0.0 and r_ext.null_std == pytest.approx(1e308, rel=1e-14)

    # Float32 promotes losslessly to float64 and matches float64 bit-for-bit.
    g = torch.Generator().manual_seed(77)
    obs32 = torch.randn(500, dtype=torch.float32, generator=g) + 1e5
    alts32 = torch.randn((500, 6), dtype=torch.float32, generator=g) + 1e5
    cnt = torch.randint(1, 7, (500,), dtype=torch.int32, generator=g)
    assert matched_placebo_contrast(obs32, alts32, cnt, draws=2_000, seed=88) == matched_placebo_contrast(
        obs32.to(torch.float64), alts32.to(torch.float64), cnt, draws=2_000, seed=88
    )

    # Overflow in moments or draw sums fails closed.
    big = torch.full((4,), 1e308, dtype=torch.float64)
    with pytest.raises(ValueError, match="overflowed float64"):
        matched_placebo_contrast(big, torch.stack((big, big * 0.5), dim=1), torch.full((4,), 2), draws=16, seed=0)
    with pytest.raises(ValueError, match="overflowed float64"):
        matched_placebo_contrast(
            torch.zeros(3, dtype=torch.float64),
            torch.tensor([[-1e308, 1e308]] * 3, dtype=torch.float64),
            torch.tensor([2, 2, 2]),
            draws=256,
            seed=0,
        )


def test_rng_isolation_non_modifying_views_chunk_invariance_and_dense_parity():
    torch = pytest.importorskip("torch")
    g = torch.Generator().manual_seed(314)
    n_rows, width = 37, 8
    obs_base = torch.randn(n_rows * 2, dtype=torch.float64, generator=g)
    alts_base = torch.randn((width, n_rows), dtype=torch.float64, generator=g)
    counts_base = torch.randint(1, width + 1, (n_rows,), dtype=torch.int64, generator=g)
    obs_view, alts_view = obs_base[::2], alts_base.T
    assert not obs_view.is_contiguous() and not alts_view.is_contiguous()
    snaps = (obs_base.numpy().tobytes(), alts_base.numpy().tobytes(), counts_base.numpy().tobytes())

    saved_rng = torch.get_rng_state().clone()
    r1 = matched_placebo_contrast(obs_view, alts_view, counts_base, draws=1_000, seed=99)
    r2 = matched_placebo_contrast(obs_view, alts_view, counts_base, draws=1_000, seed=99)
    r3 = matched_placebo_contrast(obs_view, alts_view, counts_base, draws=1_000, seed=100)
    assert torch.equal(torch.get_rng_state(), saved_rng)
    assert (obs_base.numpy().tobytes(), alts_base.numpy().tobytes(), counts_base.numpy().tobytes()) == snaps
    assert r1 == r2 and r1.exceedances != r3.exceedances

    # Zero-stride expanded views and compact integer count dtypes match materialized float64/int64.
    exp_obs = torch.tensor([0.5], dtype=torch.float64).expand(12)
    exp_alts = torch.tensor([[1.0, -2.0, 3.0, float("nan")]], dtype=torch.float64).expand(12, 4)
    exp_cnt = torch.tensor([3], dtype=torch.int64).expand(12)
    base_exp = matched_placebo_contrast(exp_obs.clone(), exp_alts.clone(), exp_cnt.clone(), draws=500, seed=42)
    assert matched_placebo_contrast(exp_obs, exp_alts, exp_cnt, draws=500, seed=42) == base_exp
    for c_dtype in (torch.uint8, torch.int8, torch.int16, torch.int32):
        assert matched_placebo_contrast(exp_obs, exp_alts, exp_cnt.to(c_dtype), draws=500, seed=42) == base_exp

    # Even chunk_bytes give bit-identical results; chunk_bytes=1 (chunk_draws=1) preserves exact moments.
    bpr = 17 * n_rows
    assert matched_placebo_contrast(obs_view, alts_view, counts_base, draws=1_000, seed=99, chunk_bytes=2 * bpr) == r1
    assert matched_placebo_contrast(obs_view, alts_view, counts_base, draws=1_000, seed=99, chunk_bytes=16 * bpr) == r1
    r_c1 = matched_placebo_contrast(obs_view, alts_view, counts_base, draws=1_000, seed=99, chunk_bytes=1)
    assert r_c1.identifiable and r_c1.null_mean == r1.null_mean and r_c1.null_std == r1.null_std

    # Obvious dense reference parity on moments and empirical tail.
    n_ref, w_ref, d_ref = 128, 10, 4_096
    alts_r = torch.randn((n_ref, w_ref), dtype=torch.float64, generator=torch.Generator().manual_seed(1213))
    counts_r = torch.randint(1, w_ref + 1, (n_ref,), dtype=torch.int64, generator=torch.Generator().manual_seed(1214))
    valid = torch.arange(w_ref).unsqueeze(0) < counts_r.unsqueeze(1)
    alts_r[~valid] = float("nan")
    obs_r = alts_r[:, 0].clone()
    clean = torch.where(valid, alts_r, 0.0)
    ref_means = clean.sum(dim=1) / counts_r.to(torch.float64)
    ref_vars = torch.where(valid, clean - ref_means.unsqueeze(1), 0.0).square().sum(dim=1) / counts_r.to(torch.float64)
    res_r = matched_placebo_contrast(obs_r, alts_r, counts_r, draws=d_ref, seed=2026)
    assert res_r.observed_total == pytest.approx(float(obs_r.sum().item()), abs=1e-12, rel=1e-12)
    assert res_r.null_mean == pytest.approx(float(ref_means.sum().item()), abs=1e-12, rel=1e-12)
    assert res_r.null_std == pytest.approx(math.sqrt(float(ref_vars.sum().item())), abs=1e-12, rel=1e-12)

    mod = 1 << 31
    lim = mod - (mod % counts_r)
    u = torch.randint(0, mod, (d_ref, n_ref), dtype=torch.int64, generator=torch.Generator().manual_seed(9999))
    while bool((rej := u >= lim).any().item()):
        rr, rc = rej.nonzero(as_tuple=True)
        u[rr, rc] = torch.randint(0, mod, (rr.numel(),), dtype=torch.int64, generator=torch.Generator().manual_seed(1))
    dense_exc = int((torch.gather(clean.T.contiguous(), 0, u % counts_r).sum(dim=1) >= obs_r.sum()).sum().item())
    assert res_r.exceedances is not None
    p_hat = (res_r.exceedances + dense_exc) / (2 * d_ref)
    assert abs(res_r.exceedances / d_ref - dense_exc / d_ref) <= 4.5 * math.sqrt(
        2.0 * max(p_hat * (1 - p_hat), 1e-4) / d_ref
    )


@pytest.mark.parametrize(
    ("case", "exc_type", "pattern"),
    [
        ("bool_draws", TypeError, "draws must be an int"),
        ("zero_draws", ValueError, "draws must be"),
        ("bool_seed", TypeError, "seed must be an int"),
        ("neg_seed", ValueError, "seed must be"),
        ("huge_seed", ValueError, "seed must be"),
        ("bool_chunk", TypeError, "chunk_bytes must be an int"),
        ("zero_chunk", ValueError, "chunk_bytes must be"),
        ("non_tensor", TypeError, r"torch\.Tensor"),
        ("autograd_obs", ValueError, "autograd"),
        ("autograd_alts", ValueError, "autograd"),
        ("fp16_obs", ValueError, "float32 or float64"),
        ("bf16_alts", ValueError, "float32 or float64"),
        ("int64_obs", ValueError, "float32 or float64"),
        ("bool_counts", ValueError, "counts must be an integer"),
        ("float_counts", ValueError, "counts must be an integer"),
        ("device_mismatch", ValueError, "share the same device"),
        ("meta_device", ValueError, "cpu and cuda"),
        ("bad_ndim", ValueError, "1D observations"),
        ("row_mismatch", ValueError, "row count mismatch"),
        ("zero_width_nonempty", ValueError, "1 <= count <="),
        ("width_too_large", ValueError, "exceeds maximum supported"),
        ("count_zero", ValueError, "1 <= count <="),
        ("count_neg", ValueError, "1 <= count <="),
        ("count_gt_width", ValueError, "1 <= count <="),
        ("nan_obs", ValueError, "observations must be finite"),
        ("inf_obs", ValueError, "observations must be finite"),
        ("nan_valid_alt", ValueError, "valid alternatives must be finite"),
        ("inf_valid_alt", ValueError, "valid alternatives must be finite"),
        ("empty_bad_draws", ValueError, "draws must be"),
    ],
)
def test_rejects_invalid_inputs(case, exc_type, pattern):
    torch = pytest.importorskip("torch")
    obs = torch.tensor([1.0, -1.0], dtype=torch.float64)
    alts = torch.tensor([[1.0, 2.0, 3.0], [-1.0, 0.0, float("nan")]], dtype=torch.float64)
    counts = torch.tensor([3, 2], dtype=torch.int64)
    kwargs = {"draws": 16, "seed": 0}
    mutations = {
        "bool_draws": lambda: kwargs.update(draws=True),
        "zero_draws": lambda: kwargs.update(draws=0),
        "bool_seed": lambda: kwargs.update(seed=False),
        "neg_seed": lambda: kwargs.update(seed=-1),
        "huge_seed": lambda: kwargs.update(seed=1 << 64),
        "bool_chunk": lambda: kwargs.update(chunk_bytes=True),
        "zero_chunk": lambda: kwargs.update(chunk_bytes=0),
    }
    if case in mutations:
        mutations[case]()
    elif case == "non_tensor":
        obs = obs.numpy()
    elif case == "autograd_obs":
        obs = obs.clone().requires_grad_(True)
    elif case == "autograd_alts":
        alts = alts.clone().requires_grad_(True)
    elif case == "fp16_obs":
        obs = obs.to(torch.float16)
    elif case == "bf16_alts":
        alts = alts.to(torch.bfloat16)
    elif case == "int64_obs":
        obs = torch.tensor([1, 2], dtype=torch.int64)
    elif case == "bool_counts":
        counts = torch.tensor([True, True], dtype=torch.bool)
    elif case == "float_counts":
        counts = counts.to(torch.float64)
    elif case == "device_mismatch":
        counts = torch.empty_like(counts, device="meta")
    elif case == "meta_device":
        obs, alts, counts = (torch.empty_like(t, device="meta") for t in (obs, alts, counts))
    elif case == "bad_ndim":
        obs = obs.unsqueeze(0)
    elif case == "row_mismatch":
        counts = counts[:1]
    elif case == "zero_width_nonempty":
        alts = torch.empty((2, 0), dtype=torch.float64)
    elif case == "width_too_large":
        obs, alts, counts = (
            torch.tensor([1.0], dtype=torch.float64),
            torch.tensor([[1.0]], dtype=torch.float64).expand(1, (1 << 31) + 1),
            torch.tensor([1], dtype=torch.int64),
        )
    elif case == "count_zero":
        counts = torch.tensor([3, 0], dtype=torch.int64)
    elif case == "count_neg":
        counts = torch.tensor([3, -1], dtype=torch.int64)
    elif case == "count_gt_width":
        counts = torch.tensor([4, 2], dtype=torch.int64)
    elif case == "nan_obs":
        obs = torch.tensor([float("nan"), -1.0], dtype=torch.float64)
    elif case == "inf_obs":
        obs = torch.tensor([1.0, float("inf")], dtype=torch.float64)
    elif case == "nan_valid_alt":
        alts = torch.tensor([[1.0, float("nan"), 3.0], [-1.0, 0.0, float("nan")]], dtype=torch.float64)
    elif case == "inf_valid_alt":
        alts = torch.tensor([[1.0, 2.0, float("-inf")], [-1.0, 0.0, float("nan")]], dtype=torch.float64)
    elif case == "empty_bad_draws":
        obs, alts, counts = (
            torch.empty((0,), dtype=torch.float64),
            torch.empty((0, 4), dtype=torch.float64),
            torch.empty((0,), dtype=torch.int64),
        )
        kwargs["draws"] = 0

    with pytest.raises(exc_type, match=pattern):
        matched_placebo_contrast(obs, alts, counts, **kwargs)


def test_cuda_full_size_524288x1198x10_bounded_peak_memory():
    """Standalone physical-GPU verification at full 524,288 x 1,198 x 10 scale."""
    torch = pytest.importorskip("torch")
    if not torch.cuda.is_available():
        pytest.skip("requires a CUDA device")

    n_rows, width, draws, seed = 1_198, 10, 524_288, 20261213
    cpu_gen = torch.Generator(device="cpu").manual_seed(seed)
    alts_cpu = torch.randn((n_rows, width), dtype=torch.float64, generator=cpu_gen)
    counts_cpu = torch.randint(1, width + 1, (n_rows,), dtype=torch.int64, generator=cpu_gen)
    alts_cpu[torch.arange(width).unsqueeze(0) >= counts_cpu.unsqueeze(1)] = float("nan")
    obs_cpu = alts_cpu[:, 0].clone()
    cpu_moments = matched_placebo_contrast(obs_cpu, alts_cpu, counts_cpu, draws=1, seed=seed)

    obs_gpu, alts_gpu, counts_gpu = obs_cpu.cuda(), alts_cpu.cuda(), counts_cpu.cuda()
    obs_snap, alts_snap, counts_snap = obs_gpu.clone(), alts_gpu.clone(), counts_gpu.clone()

    torch.cuda.synchronize()
    saved_cuda_rng = torch.cuda.get_rng_state(obs_gpu.device).clone()
    baseline = torch.cuda.memory_allocated(obs_gpu.device)
    torch.cuda.reset_peak_memory_stats(obs_gpu.device)

    t0, t1 = torch.cuda.Event(enable_timing=True), torch.cuda.Event(enable_timing=True)
    t0.record()
    r1 = matched_placebo_contrast(obs_gpu, alts_gpu, counts_gpu, draws=draws, seed=seed)
    t1.record()
    torch.cuda.synchronize()

    peak_delta = torch.cuda.max_memory_allocated(obs_gpu.device) - baseline
    r2 = matched_placebo_contrast(obs_gpu, alts_gpu, counts_gpu, draws=draws, seed=seed)

    assert torch.equal(torch.cuda.get_rng_state(obs_gpu.device), saved_cuda_rng)
    assert torch.equal(obs_gpu.view(torch.int64), obs_snap.view(torch.int64))
    assert torch.equal(alts_gpu.view(torch.int64), alts_snap.view(torch.int64))
    assert torch.equal(counts_gpu, counts_snap)
    assert r1 == r2 and r1.identifiable is True and r1.reason is None
    assert r1.observed_total == pytest.approx(cpu_moments.observed_total, abs=1e-12, rel=1e-12)
    assert r1.null_mean == pytest.approx(cpu_moments.null_mean, abs=1e-12, rel=1e-12)
    assert r1.null_std == pytest.approx(cpu_moments.null_std, abs=1e-12, rel=1e-12)
    assert r1.exceedances is not None and 0 <= r1.exceedances <= draws
    assert r1.p_value == (r1.exceedances + 1) / (draws + 1)
    assert peak_delta <= 64 * 1024 * 1024, f"peak CUDA delta {peak_delta / 1024**2:.2f} MiB > 64 MiB"
    print(
        f"CUDA {torch.cuda.get_device_name(obs_gpu.device)} 524288x1198x10: "
        f"{t0.elapsed_time(t1):.2f} ms, peak_delta={peak_delta / 1024**2:.2f} MiB, "
        f"exceedances={r1.exceedances}/{draws}, p={r1.p_value:.6g}"
    )
