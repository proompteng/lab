"""ALPHA-31 admission, RTH, causal fitting, neutrality and CPU/CUDA contracts."""

from __future__ import annotations

import asyncio
import math
from io import BytesIO

import numpy as np
import pyarrow as pa
import pyarrow.parquet as pq
import pytest

from bayn_research.data.alpha31 import load_alpha31
from bayn_research.data.etf_regime import DEV_END, DEV_START, ETFS, INTRADAY, SESSIONS

torch = pytest.importorskip("torch")

from bayn_research.experiments import run_alpha31  # noqa: E402
from bayn_research.experiments.alpha31_gpu import bootstrap_robustness, replay, stationary_indices  # noqa: E402
from bayn_research.experiments.run_alpha27 import pack_intraday  # noqa: E402
from bayn_research.kernels.etf_vol_dispersion_ops import (  # noqa: E402
    dollar_beta_neutral,
    fold_sharpes,
    rolling_macrobeta,
    rth_variation,
    solve_ridge_cuda,
)
from bayn_research.models.alpha31_etf_vol_dispersion import FEES, SECTOR_COLS, TRIALS, build_paths, regime  # noqa: E402
from bayn_research.playground.colab_runner import ColabFailure, Payload  # noqa: E402
from bayn_research.validation.portfolio import OpeningReplay  # noqa: E402


def _rejected(days, symbols, match):
    buf = BytesIO()
    # Object arrays cannot be decoded with allow_pickle=False. Admission must fail before reading them.
    np.savez(
        buf,
        dates=days,
        symbols=symbols,
        intraday_symbols=INTRADAY,
        **{name: np.array([None]) for name in ("bars", "baseline", "intraday", "shadow")},
    )
    buf.seek(0)
    with pytest.raises(ValueError, match=match):
        load_alpha31(buf)


def test_dev_cutoff_and_us_etf_roster_precede_market_array_decode():
    days = np.arange(np.datetime64(DEV_START), np.datetime64(DEV_END))
    days = np.append(days[: SESSIONS - 1].astype(str), DEV_END)
    tail = days.copy()
    tail[-1] = "2024-01-02"
    _rejected(tail, ETFS, "strictly dev-only calendar")
    symbols = np.asarray(ETFS, dtype="U16")
    symbols[-1] = "BTC/USD"
    _rejected(days, symbols, "registered US ETF rosters")


def test_adjacent_rth_returns_do_not_bridge_overnight_or_a_missing_slot(tmp_path):
    path = tmp_path / "rth.parquet"
    pq.write_table(
        pa.table(
            {
                "symbol": ["SPY"] * 5 + ["SNOW"],
                "timestamp": [
                    "2023-03-10T14:30:00Z",
                    "2023-03-10T14:35:00Z",
                    "2023-03-13T13:30:00Z",
                    "2023-03-13T13:40:00Z",
                    "2023-03-13T13:45:00Z",
                    "2019-03-12T13:45:00Z",
                ],
                "open": [100.0, 101, 1_000, 1_025, 1_026, 100],
                "close": [101.0, 99, 1_020, 1_026, 1_030, 10_000],
            }
        ),
        path,
    )
    rows = pack_intraday(path, np.array(["2023-03-10", "2023-03-13"]))[:, INTRADAY.index("SPY")]
    a, b, c, d = np.log([101 / 100, 99 / 101, 1_020 / 1_000, 1_030 / 1_026])
    np.testing.assert_allclose(rows[:, :4], [[a, b, np.nan, np.nan], [c, np.nan, np.nan, d]])
    var = rth_variation(torch.from_numpy(rows))
    np.testing.assert_allclose(var.rv, [a**2 + b**2, c**2 + d**2])
    np.testing.assert_allclose(var.bpv, [math.pi * abs(a * b), np.nan])
    np.testing.assert_allclose(var.signed_semivariance, [a**2 - b**2, c**2 + d**2])
    assert var.observations.tolist() == [2, 2]
    assert var.jump_z.isnan().all()


def test_macro_ridge_uses_only_previous_252_marked_sessions():
    rng = np.random.default_rng(31)
    x = rng.normal(size=(480, 5))
    y = x @ rng.normal(size=(5, 4)) / 100
    train = np.ones((1, len(y)), dtype=bool)
    train[:, [40, 130, 280]] = False

    def fit(x, y):
        return rolling_macrobeta(torch.from_numpy(x), torch.from_numpy(y), torch.from_numpy(train))

    ridge, beta = fit(x, y)
    pivot = 320
    keep = train[0, pivot - 252 : pivot]
    design, labels = x[pivot - 252 : pivot][keep], y[pivot - 252 : pivot][keep]
    design -= design.mean(axis=0)
    labels -= labels.mean(axis=0)
    expected = np.linalg.solve(design.T @ design / len(design) + np.eye(5) * 0.1, design.T @ labels / len(design))
    np.testing.assert_allclose(ridge[pivot, 0], expected.T, atol=1e-14)
    np.testing.assert_allclose(beta[pivot, 0], design[:, 0] @ labels / (design[:, 0] @ design[:, 0]) * 100)
    assert beta[:252].isnan().all()
    changed_x, changed_y = x.copy(), y.copy()
    changed_x[pivot:] *= 100
    changed_y[~train[0] | (np.arange(len(y)) >= pivot)] += 100
    observed = fit(changed_x, changed_y)
    for expected_tensor, observed_tensor in zip((ridge, beta), observed, strict=True):
        assert expected_tensor[: pivot + 1].numpy().tobytes() == observed_tensor[: pivot + 1].numpy().tobytes()


def test_dollar_and_beta_neutrality_excludes_unavailable_or_rank_deficient_assets():
    aim = torch.tensor([[0.8, -0.7, 0.2, -0.3], [0.2, 0.5, 0.7, -0.3]], dtype=torch.float64)
    beta = torch.tensor([[0.9, 1.4, 1.6, torch.nan], [1.0, 1.0, 1.0, 1.0]], dtype=torch.float64)
    out = dollar_beta_neutral(aim, beta)
    assert out[0].abs().sum() > 0.1
    assert out[0, -1] == 0
    assert out[1].count_nonzero() == 0
    torch.testing.assert_close(out.sum(dim=1), torch.zeros(2, dtype=out.dtype), atol=1e-14, rtol=0)
    torch.testing.assert_close(
        (out * beta.nan_to_num()).sum(dim=1), torch.zeros(2, dtype=out.dtype), atol=1e-14, rtol=0
    )


def _fixture():
    rng = np.random.default_rng(534)
    n = 401
    daily = rng.normal(scale=0.012, size=(n, len(ETFS))) + rng.normal(scale=0.008, size=(n, 1))
    close = 100 * np.exp(np.cumsum(daily, axis=0))
    opening = close * np.exp(rng.normal(scale=0.005, size=close.shape))
    bars = np.stack((opening, np.maximum(opening, close), np.minimum(opening, close), close), axis=-1)
    rth = rng.normal(scale=0.001, size=(n, len(INTRADAY), 78))
    rth[::5, INTRADAY.index("SPY"), 15] -= 0.04
    shadow = np.column_stack((daily[:, 0] / 2, np.full(n, 0.025), daily[:, 0] / 2))
    return bars, rth, shadow


def _targets(bars, rth, shadow, device):
    x = torch.as_tensor(rth, device=device)
    return build_paths(
        torch.as_tensor(bars[..., 3].copy(), device=device),
        regime(x),
        torch.as_tensor(shadow, device=device),
        torch.ones((1, len(bars)), dtype=torch.bool, device=device),
    )


def test_bitwise_preopen_causality_under_future_daily_rth_and_shadow_shocks():
    torch.set_num_threads(4)
    bars, rth, shadow = _fixture()
    dates = np.arange(len(bars)) + np.datetime64("2019-01-02")
    primary = _targets(bars, rth, shadow, "cpu")
    t = 337  # first open following day 336, an executable sector review
    sector = primary.weights[0, 0][:, SECTOR_COLS]
    assert np.count_nonzero(sector[336])
    assert primary.masks[0, 0, 336]
    altered_bars = bars.copy()
    altered_bars[t:] *= 1.5
    altered_bars[t, :, 0] = bars[t, :, 0]
    altered_rth, altered_shadow = rth.copy(), shadow.copy()
    altered_rth[t:] *= -2
    altered_shadow[t:, 0] *= -3
    changed = _targets(altered_bars, altered_rth, altered_shadow, "cpu")
    assert changed.weights[0, :, :t].tobytes() == primary.weights[0, :, :t].tobytes()
    assert changed.masks[0, :, :t].tobytes() == primary.masks[0, :, :t].tobytes()
    original_tape, changed_tape = OpeningReplay(dates, bars), OpeningReplay(dates, altered_bars)
    for i in range(len(primary.masks[0])):
        first = replay(original_tape, primary.weights[0, i], primary.masks[0, i], units=True)
        second = replay(changed_tape, changed.weights[0, i], changed.masks[0, i], units=True)
        assert first.order_units[:, : t + 1].tobytes() == second.order_units[:, : t + 1].tobytes()
        assert np.count_nonzero(first.order_units[:, t]) or i != 0
        assert not np.array_equal(first.returns[:, t], second.returns[:, t])


def test_fold_sharpe_padding_does_not_drop_the_last_session():
    series = torch.tensor([[[[0.010, -0.02, 0.04, 0.0]]]], dtype=torch.float64)
    indices = torch.tensor([[0, 2, 3]])
    assert fold_sharpes(series, indices).item() == pytest.approx(
        math.sqrt(252) * np.mean([0.010, 0.04]) / np.std([0.010, 0.04], ddof=1)
    )


@pytest.mark.skipif(not torch.cuda.is_available(), reason="requires live CUDA")
def test_cpu_cuda_rth_macrobeta_and_target_parity():
    bars, rth, shadow = _fixture()
    rth[300, :, 24] = np.nan
    cpu, cuda = rth_variation(torch.from_numpy(rth)), rth_variation(torch.from_numpy(rth).cuda())
    for a, b in zip(cpu, cuda, strict=True):
        torch.testing.assert_close(a, b.cpu(), atol=2e-11, rtol=1e-9, equal_nan=True)
    cpu_paths, gpu_paths = _targets(bars, rth, shadow, "cpu"), _targets(bars, rth, shadow, "cuda")
    np.testing.assert_array_equal(cpu_paths.masks, gpu_paths.masks)
    np.testing.assert_allclose(cpu_paths.weights, gpu_paths.weights, rtol=1e-9, atol=1e-10)
    np.testing.assert_allclose(cpu_paths.ridge, gpu_paths.ridge, rtol=1e-9, atol=1e-11)


def test_resource_exhaustion_after_session_open_never_switches_accelerators(tmp_path, monkeypatch):
    payload = Payload(b"synthetic transport bytes", "test", DEV_END, 1, chunk_bytes=run_alpha31.UPLOAD_CHUNK_BYTES)
    attempted = []
    monkeypatch.setattr(run_alpha31, "make_payload", lambda _: (payload, "test"))

    async def scoped(workload, *, accelerator, **_kwargs):
        attempted.append(accelerator)

        async def execute(_code):
            raise ColabFailure("RESOURCE_EXHAUSTED")

        return await workload(execute)

    monkeypatch.setattr(run_alpha31, "run_workload_on_bridge", scoped)
    with pytest.raises(ColabFailure, match="RESOURCE_EXHAUSTED"):
        asyncio.run(run_alpha31.colab(tmp_path / "input.npz", tmp_path / "output.json.gz"))
    assert attempted == ["L4"]
    assert not (tmp_path / "output.json.gz").exists()


def test_stationary_bootstrap_is_seeded_and_wraps_blocks():
    a = stationary_indices(32, 10, 10**9, 31)
    np.testing.assert_array_equal(a, stationary_indices(32, 10, 10**9, 31))
    assert not np.array_equal(a, stationary_indices(32, 10, 10**9, 731))
    np.testing.assert_array_equal((a[:, :-1] + 1) % 32, a[:, 1:])
    independent = stationary_indices(32, 10, 1, 31)
    assert np.any(independent[:, 1:] != (independent[:, :-1] + 1) % 32)


def test_bootstrap_paired_growth_is_zero_for_identical_cash_and_incumbents():
    returns = np.random.default_rng(31).normal(0, 0.01, size=32)
    net = np.broadcast_to(returns, (len(TRIALS), len(FEES), len(returns))).copy()
    result = bootstrap_robustness(net, np.column_stack((returns, returns)), returns, torch.device("cpu"))
    assert result["trial_order"] == list(TRIALS)
    assert result["fee_bps"] == list(FEES)
    assert result["draws_per_config"] == 512
    assert len({(config["seed"], config["mean_block_sessions"]) for config in result["configs"]}) == 6
    for config in result["configs"]:
        for label in ("annualized_log_growth_over_shy", "annualized_log_lift_vs_static_50_50"):
            np.testing.assert_allclose(config[label]["q025_median_q975"], 0, rtol=0, atol=1e-14)


def test_batched_elimination_matches_lapack_for_turing_ridge_systems():
    g = torch.Generator().manual_seed(31)
    features = torch.randn((7, 4, 5, 5), dtype=torch.float64, generator=g)
    systems = features @ features.mT + 0.1 * torch.eye(5)
    rhs = torch.randn((7, 4, 5), dtype=torch.float64, generator=g)
    torch.testing.assert_close(solve_ridge_cuda(systems, rhs), torch.linalg.solve(systems, rhs), atol=1e-12, rtol=1e-12)
