import asyncio
from datetime import date
from pathlib import Path

import numpy as np
import pytest

from bayn_research.data.etf_regime import DEV_END, DEV_START, ETFS, INTRADAY, SESSIONS, load_tensor


def test_dev_cutoff_rejects_before_decompressing_market_arrays(tmp_path: Path):
    all_dates = np.arange(np.datetime64(DEV_START), np.datetime64(DEV_END)).astype(str)
    dates = np.concatenate((all_dates[: SESSIONS - 1], ["2024-01-02"]))
    path = tmp_path / "dev.npz"
    payload = dict(
        dates=dates,
        symbols=ETFS,
        intraday_symbols=INTRADAY,
        bars=np.array([object()], dtype=object),
        baseline=np.array([object()], dtype=object),
        intraday=np.array([object()], dtype=object),
    )
    np.savez_compressed(path, **payload)
    with pytest.raises(ValueError, match="strictly dev-only"):
        load_tensor(path)
    dates[-1] = DEV_END
    np.savez_compressed(path, **payload)
    with pytest.raises(ValueError, match="Object arrays cannot be loaded"):
        load_tensor(path)


@pytest.fixture
def torch_lib():
    torch = pytest.importorskip("torch")
    torch.set_num_threads(1)
    return torch


def test_semivariance_bipower_and_absorption(torch_lib):
    from bayn_research.kernels.etf_regime_ops import realized_components, realized_regime

    torch = torch_lib
    tape = torch.tensor([[[0.01, -0.02, torch.nan, -0.03], [-0.01, 0.02, torch.nan, 0.03]]] * 3, dtype=torch.float64)
    summary = realized_components(tape, fused=False)
    assert summary[0, 0].tolist() == pytest.approx([0.0001, 0.0013, np.pi / 2 * 0.0002, 3])
    out = realized_regime(tape, window=2, components=1, min_slots=3, fused=False)
    assert out.signed_jump[0].tolist() == pytest.approx([-0.0012, 0.0012])
    assert out.correlation[1, 0, 1].item() == pytest.approx(-1)
    assert out.absorption[1].item() == pytest.approx(1)
    assert out.vol_of_vol[1].tolist() == pytest.approx([0, 0])
    assert torch.isnan(out.absorption[0])
    truncated = tape.clone()
    truncated[-1, 0, 3] = torch.nan
    missing = realized_regime(truncated, window=2, components=1, min_slots=3, fused=False)
    assert torch.isnan(missing.semivariance_down[-1, 0])
    assert torch.isnan(missing.absorption[-1])


def test_rth_gap_never_creates_an_overnight_or_cross_gap_return(tmp_path, torch_lib):
    import pyarrow as pa
    import pyarrow.parquet as pq

    from bayn_research.experiments.run_alpha27 import pack_intraday

    path = tmp_path / "tape.parquet"
    # Friday and Monday use different UTC opens because of DST.
    pq.write_table(
        pa.table(
            {
                "symbol": ["SPY"] * 5,
                "timestamp": [
                    "2023-03-10T14:30:00Z",
                    "2023-03-10T14:35:00Z",
                    "2023-03-10T14:45:00Z",
                    "2023-03-13T13:30:00Z",
                    "2023-03-13T13:35:00Z",
                ],
                "open": [100.0, 102.0, 110.0, 200.0, 205.0],
                "close": [102.0, 103.0, 111.0, 205.0, 207.0],
            }
        ),
        path,
    )
    out = pack_intraday(path, np.array(["2023-03-10", "2023-03-13"]))[:, INTRADAY.index("SPY")]
    np.testing.assert_allclose(out[:, :2], np.log([[102 / 100, 103 / 102], [205 / 200, 207 / 205]]))
    assert np.isnan(out[:, 2:]).all()


def _bars(n):
    rng = np.random.default_rng(27)
    first = str(date(2020, 1, 1))
    calendar = np.arange(np.datetime64(first), np.datetime64(first) + np.timedelta64(2 * n, "D"))
    dates = calendar[np.is_busday(calendar)][:n].astype(str)
    closes = 100 * np.exp(rng.normal(0, 0.01, (n, len(ETFS))).cumsum(0))
    opens = closes * np.exp(rng.normal(0, 0.004, closes.shape))
    bars = np.stack(
        (
            opens,
            np.maximum(opens, closes),
            np.minimum(opens, closes),
            closes,
            np.full_like(closes, 10_000),
            (opens + closes) / 2,
        ),
        axis=-1,
    )
    return dates, bars


def test_differentiable_replay_matches_cash_and_drifted_fee_accounting(torch_lib):
    from bayn_research.models import etf_regime_loggrowth_gpu as m
    from bayn_research.validation.portfolio import OpeningReplay

    dates, bars = _bars(18)
    torch = torch_lib
    settings = m.review_mask(len(dates))
    weights = np.zeros(bars.shape[:2])
    weights[:, :2] = [0.35, -0.25]
    weights[10:, :2] = [-0.05, 0.47]
    w = torch.tensor(weights[: -1 : m.REVIEW][None], requires_grad=True)
    tape = m.weekly_tape(dates, bars, "cpu")
    mask = torch.ones(w.shape[:2], dtype=torch.bool)
    net = m.net_replay(tape, w, mask, fee=0.001)
    expected = OpeningReplay(dates, bars).run(
        weights,
        (10,),
        annual_borrow=m.BORROW,
        long_only=None,
        rebalance_mask=settings,
    )
    np.testing.assert_allclose(net.daily_returns[0, tape.valid].detach(), expected.returns[0, 1:], rtol=0, atol=1e-12)
    np.testing.assert_allclose(net.turnover[0].detach(), expected.turnover[0, 1 :: m.REVIEW], rtol=0, atol=1e-12)
    assert net.valid.all() and net.fee_residual.max() < 1e-13 and expected.borrow.sum() > 0

    def fn(value):
        return m.net_replay(tape, value, mask, fee=0.001).daily_returns[:, tape.valid].log1p().sum()

    grad = torch.autograd.grad(fn(w), w)[0]
    bump = torch.zeros_like(w)
    bump[0, 1, 0] = 1e-5
    assert grad[0, 1, 0].item() == pytest.approx(((fn(w + bump) - fn(w - bump)) / 2e-5).item(), abs=1e-9)
    bars[6, 0] = np.nan
    invalid = m.net_replay(m.weekly_tape(dates, bars, "cpu"), w, mask)
    assert not invalid.valid.all()


def test_sector_neutrality_exclusion_and_bitwise_sized_order_prefix(torch_lib):
    from bayn_research.models import etf_regime_loggrowth_gpu as m
    from bayn_research.validation.portfolio import OpeningReplay

    torch = torch_lib
    dates, bars = _bars(132)
    rng = np.random.default_rng(17)
    intra = rng.normal(0, 0.002, (len(dates), len(INTRADAY), 78))
    pivot = 101
    w = m.signal_arms(torch.tensor(bars[..., 3]), m.intraday_controls(torch.tensor(intra), fused=False))
    sector = w[:, m.ARMS.index("sector-protected")].numpy()
    ret = np.diff(np.log(bars[..., 3]), axis=0)
    market = ret[pivot - m.LOOKBACK : pivot, ETFS.index("SPY")]
    beta = ((market - market.mean())[:, None] * ret[pivot - m.LOOKBACK : pivot]).sum(0) / (
        (market - market.mean()) ** 2
    ).sum()
    assert sector[pivot].sum() == pytest.approx(0, abs=1e-14)
    assert sector[pivot] @ beta == pytest.approx(0, abs=1e-14)
    assert np.abs(sector[pivot]).sum() > 0
    without = m.signal_arms(
        torch.tensor(bars[..., 3]),
        m.intraday_controls(torch.tensor(intra), fused=False, exclude="XLK"),
        exclude="XLK",
    )
    assert without[..., ETFS.index("XLK")].count_nonzero() == 0

    def replay(tape, weights):
        return OpeningReplay(dates[: pivot + 1], tape[: pivot + 1]).run(
            weights[: pivot + 1],
            (5, 10),
            annual_borrow=m.BORROW,
            long_only=None,
            rebalance_mask=m.review_mask(pivot + 1),
            record_order_units=True,
        )

    base = replay(bars, sector)
    assert base.order_units[:, pivot].any()
    for start in (pivot, pivot + 1):
        shocked, perturbed = bars.copy(), intra.copy()
        shocked[start:, :, 3] *= np.linspace(0.70, 1.30, len(ETFS))
        perturbed[start:] *= -2
        changed = m.signal_arms(
            torch.tensor(shocked[..., 3]), m.intraday_controls(torch.tensor(perturbed), fused=False)
        )
        assert changed[:start].numpy().tobytes() == w[:start].numpy().tobytes()
        alt = replay(shocked, changed[:, m.ARMS.index("sector-protected")].numpy())
        assert alt.order_units.tobytes() == base.order_units.tobytes()
        if start == pivot:
            assert not np.array_equal(alt.returns[:, pivot], base.returns[:, pivot])


def test_walk_forward_fit_does_not_read_excluded_or_unfinished_labels(torch_lib):
    from bayn_research.models import etf_regime_loggrowth_gpu as m
    from bayn_research.validation.cpcv import generate_cpcv_splits

    torch = torch_lib
    n = 320
    dates, bars = _bars(n)
    worlds, starts = m.training_worlds(n)
    folds = generate_cpcv_splits(n, purge_sessions=m.PURGE, embargo_sessions=m.EMBARGO)
    for mask, fold in zip(worlds[1:], folds, strict=True):
        assert not mask[np.r_[fold.test_indices, fold.purged_indices, fold.embargoed_indices]].any()
    arms = torch.zeros((n, len(m.ARMS), len(ETFS)), dtype=torch.float64)
    arms[:, :4, :2] = torch.as_tensor([[0.3, 0], [0, 0.3], [0.2, -0.1], [-0.2, 0.1]])
    labels = torch.tensor(np.random.default_rng(32).normal(0.0, 0.003, (n, 3)), dtype=torch.float64)
    train = worlds[:1].copy()
    train[:, 121:145] = False
    mask = m.training_blocks(train, starts)
    last = starts[-1]
    used = (1 + np.flatnonzero(mask[0, -1])[:, None] * m.REVIEW + np.arange(m.REVIEW)).ravel()
    assert used.max() < last - m.EMBARGO and train[0, used].all()
    corrupted = labels.clone()
    corrupted[~np.isin(np.arange(n), used)] *= -20
    tape = m.weekly_tape(dates, bars, "cpu")
    before = m.fit_mixtures(tape, arms, labels, train, starts, steps=4)
    after = m.fit_mixtures(tape, arms, corrupted, train, starts, steps=4)
    assert torch.equal(before, after)
    assert not torch.equal(before[0, 0], before[0, -1])
    assert torch.allclose(before.sum(-1), torch.ones_like(before[..., 0]))


def test_colab_retries_l4_without_probing_a100(tmp_path, monkeypatch, torch_lib):
    from bayn_research.experiments import run_alpha27
    from bayn_research.playground.colab_runner import ColabFailure, Payload

    calls, delays = [], []

    async def run(_workload, *, accelerator):
        calls.append(accelerator)
        if len(calls) == 1:
            raise ColabFailure("colab_runtime_limit_reached")
        return {
            "device": "NVIDIA L4",
            "max_date": DEV_END,
            "fit_seconds_including_features": 1,
            "sweep_seconds": 2,
            "runtimes_after_cleanup": [],
        }

    async def sleep(seconds):
        delays.append(seconds)

    monkeypatch.setattr(run_alpha27, "run_workload_on_bridge", run)
    monkeypatch.setattr(run_alpha27.asyncio, "sleep", sleep)
    monkeypatch.setattr(run_alpha27, "_payload", lambda _: (Payload(b"", "a" * 64, DEV_END, 1), "b" * 64))
    result = asyncio.run(run_alpha27.colab(tmp_path / "dev.npz", tmp_path / "sweep.json.gz"))
    assert result["fallback_attempts"] == {"L4": ["colab_runtime_limit_reached"]}
    assert calls == ["L4", "L4"] and delays == [65]


def test_study_vetoes_boundary_correlation_and_requires_every_leave_out(torch_lib):
    from bayn_research.experiments.run_alpha27 import research_gates
    from bayn_research.models.etf_regime_loggrowth_gpu import SELECTED, TRIAL_IDS

    row = {"sharpe": 1.2, "rho_B0": 0.01, "rho_MacroV3": -0.03, "mean_log_growth_over_shy": 0.001, "test_sharpe": [1.0]}
    metrics = {"5": row, "10": row}
    canonical = {
        "cpcv": {"5": {"selected_test_sharpe": [1.0]}, "10": {"selected_test_sharpe": [1.0]}},
        "cost_surface": metrics,
        "dev_gates": {"representative_gate": True},
    }
    sweep = {
        "trials": {SELECTED: metrics},
        "leave_one_etf_out": {symbol: metrics for symbol in ETFS},
        "causality": [{"max_order_delta": 0}] * 6,
    }
    recursive = {
        name: {"verdict": "QUALIFIED_FOR_AUTHORITY_REVIEW", "grantsLiveCapitalAuthority": False} for name in TRIAL_IDS
    }
    assert all(research_gates(sweep, canonical, recursive)["gates"].values())
    sweep["leave_one_etf_out"]["XLK"] = {"5": row, "10": {**row, "rho_B0": -0.20}}
    decision = research_gates(sweep, canonical, recursive)
    assert decision["leave_out_failures"] == ["XLK"] and not decision["gates"]["leave_one_etf_out"]
    del sweep["leave_one_etf_out"]["GLD"]
    with pytest.raises(ValueError, match="missing leave-one-out"):
        research_gates(sweep, canonical, recursive)


def test_checkpoint_trials_refits_learned_mixtures_on_perturbed_bars(tmp_path, monkeypatch, torch_lib):
    import gzip
    import json

    from bayn_research.data.etf_regime import INTRADAY, DevTensor
    from bayn_research.experiments import run_alpha27
    from bayn_research.models import etf_regime_loggrowth_gpu as m
    from bayn_research.playground.dev_pack import sha256_file

    torch = torch_lib
    n = 320
    dates, bars = _bars(n)
    baseline = np.zeros((n, 2), dtype=np.float64)
    intraday = np.zeros((n, len(INTRADAY), 78), dtype=np.float64)
    tensor_path = tmp_path / "dev.npz"
    np.savez_compressed(
        tensor_path,
        dates=dates,
        bars=bars,
        symbols=np.asarray(ETFS),
        baseline=baseline,
        intraday=intraday,
        intraday_symbols=np.asarray(INTRADAY),
    )
    fits, starts = m.training_worlds(n)
    arms = m.signal_arms(
        torch.from_numpy(bars[..., 3].copy()), m.intraday_controls(torch.from_numpy(intraday), fused=False)
    )
    tape = m.weekly_tape(dates, bars, "cpu")
    shy = bars[:, ETFS.index("SHY"), 3]
    labels = torch.from_numpy(np.column_stack((np.r_[0.0, shy[1:] / shy[:-1] - 1], baseline)))
    checkpoints = {mode: m.fit_mixtures(tape, arms, labels, fits, starts, mode, steps=2).tolist() for mode in m.LEARNED}
    ckpt_path = tmp_path / "sweep.json.gz"
    with gzip.open(ckpt_path, "wt", encoding="utf-8") as stream:
        json.dump({"tensor_sha256": sha256_file(tensor_path), "checkpoints": checkpoints}, stream)

    fit_calls = []
    real_fit = m.fit_mixtures

    def spy_fit(t, a, lbl, f, s, mode=m.SELECTED, *, steps=m.ALLOC_STEPS):
        fit_calls.append(mode)
        return real_fit(t, a, lbl, f, s, mode, steps=2)

    monkeypatch.setattr(run_alpha27, "load_tensor", lambda _path: DevTensor(dates, bars, baseline, intraday))
    monkeypatch.setattr(m, "fit_mixtures", spy_fit)
    trials = run_alpha27.checkpoint_trials(tensor_path, ckpt_path)
    full_mask = fits[0]
    base_weights, _ = trials[m.SELECTED](dates, ETFS, bars, full_mask)
    shocked = bars.copy()
    shocked[100:, :, 3] *= 1.15
    shocked_weights, _ = trials[m.SELECTED](dates, ETFS, shocked, full_mask)
    assert len(fit_calls) == 2
    assert np.array_equal(base_weights[:100], shocked_weights[:100])
    assert not np.array_equal(base_weights[100:], shocked_weights[100:])
