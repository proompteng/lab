import asyncio
import hashlib
import io
from pathlib import Path

import numpy as np
import pytest

from bayn_research.data.alpha34_equities import SECTORS, SYMBOLS, load_panel
from bayn_research.experiments import run_alpha34
from bayn_research.playground.colab_runner import MAX_CHUNK_BYTES, ColabFailure, Payload
from bayn_research.validation.portfolio import OpeningReplay


@pytest.fixture
def torch():
    lib = pytest.importorskip("torch")
    lib.set_num_threads(2)
    return lib


def _close(days=420, names=40):
    rng = np.random.default_rng(734)
    market = rng.normal(0.0001, 0.013, size=(days, 1))
    equity = (market < 0) * market * np.linspace(0.2, 1.2, names)
    equity += (market > 0) * market * np.linspace(0.4, 1.4, names)
    equity += rng.normal(0, 0.006, size=(days, names))
    cash = rng.normal(0.00001, 0.0002, size=(days, 1))
    return 100 * np.exp(np.cumsum(np.column_stack((equity, market, cash)) + cash, axis=0))


def test_dev_payload_checks_calendar_and_roster_before_reading_prices():
    dates = np.array(["2016-01-04", "2024-01-02"])
    payload = io.BytesIO()
    # Object arrays would fail independently if the loader opened prices before checking dates.
    np.savez(payload, dates=dates, symbols=SYMBOLS, marks=np.array([object()]), baseline=np.empty(0))
    payload.seek(0)
    with pytest.raises(ValueError, match="only admits development sessions"):
        load_panel(payload)
    assert len(SYMBOLS) == len(set(SYMBOLS)) == 140
    assert len(SECTORS) == 11 and all("/" not in symbol for symbol in SYMBOLS)


def test_lagged_vasicek_and_conditional_beta_match_independent_math(torch):
    from bayn_research.kernels.bab_semibeta_ops import FIRST_SIGNAL, rolling_features

    close = _close(names=3)
    out = rolling_features(torch.from_numpy(close)).values.numpy()
    assert np.isnan(out[:FIRST_SIGNAL]).all()
    t = FIRST_SIGNAL + 15
    scaled = close[:t, :-1] / close[:t, -1:]
    d = scaled[1:] / scaled[:-1] - 1
    f = scaled[5:] / scaled[:-5] - 1
    x, m = d[-252:, 1], d[-252:, -1]
    corr = np.corrcoef(f[-252:, 1], f[-252:, -1])[0, 1]
    vol = x[-126:].std(ddof=1)
    beta = 0.6 * corr * vol / m[-126:].std(ddof=1) + 0.4
    down, up = m < 0, m > 0
    residual = x - beta * m
    centered = residual - residual.mean()
    expected = [
        beta,
        x[down] @ m[down] / (m[down] @ m[down]),
        x[up] @ m[up] / (m[up] @ m[up]),
        np.mean(centered**3) / np.mean(centered**2) ** 1.5,
        vol,
    ]
    np.testing.assert_allclose(out[t, 1], expected, rtol=0, atol=1e-13)
    assert expected[1] != pytest.approx(expected[2])


def test_targets_are_beta_neutral_sector_neutral_risk_capped_and_strictly_causal(torch):
    from bayn_research.kernels.bab_semibeta_ops import portfolio_aims, risk_shares, rolling_features

    close = _close()
    pivot = 350
    altered = close.copy()
    altered[pivot:] *= np.linspace(0.7, 1.4, close.shape[-1])
    full, shocked = (rolling_features(torch.from_numpy(prices)) for prices in (close, altered))
    for groups in ((), (tuple(range(20)), tuple(range(20, 40)))):
        weights = portfolio_aims(full, sector_columns=groups)
        fresh = portfolio_aims(shocked, sector_columns=groups)
        assert weights[: pivot + 1].numpy().tobytes() == fresh[: pivot + 1].numpy().tobytes()
        assert not torch.equal(weights[pivot + 1 :], fresh[pivot + 1 :])
        assert weights[pivot, :-2].count_nonzero() > 40
        assert weights[:, -2].count_nonzero() == 0
        beta = full.values[..., 0].nan_to_num()
        assert ((weights[:, :-2] * beta[..., None]).sum(1).abs() < 1e-12).all()
        assert (weights.abs().sum(1) <= 1 + 1e-12).all()
        assert (risk_shares(weights, full) <= 0.10).all()
        for cols in groups:
            assert (weights[:, list(cols)].sum(1).abs() < 1e-12).all()

    too_few = rolling_features(torch.from_numpy(_close(names=3)))
    assert portfolio_aims(too_few).count_nonzero() == 0


def test_rtx_pending_open_blocks_every_leg_and_close_cannot_change_order():
    dates = np.array(["2020-03-27", "2020-03-30", "2020-03-31", "2020-04-01", "2020-04-06", "2020-04-07"])
    bars = np.full((len(dates), 3, 4), 100.0)  # RTX, other equity, SHY
    bars[2:4, 0] = np.nan
    weights = np.zeros((len(dates), 3))
    weights[0] = [0.35, -0.4, 0.25]
    weights[1] = [-0.35, 0.4, 0.25]
    mask = np.array([True, True, False, False, False, False])

    def play(b):
        return OpeningReplay(dates, b).run(
            weights,
            (5,),
            annual_borrow=0.005,
            long_only=None,
            rebalance_mask=mask,
            record_order_units=True,
            defer_unquoted=True,
        )

    before = play(bars)
    assert np.count_nonzero(before.order_units[:, 1]) == 3
    assert not np.count_nonzero(before.order_units[:, 2:4])
    assert before.stale_holding_days[0, 2:4].all()
    assert before.order_units[0, 4, 0] < 0
    shock = bars.copy()
    shock[4, :, 3] = [105, 95, 100]
    after = play(shock)
    assert before.order_units[:, :5].tobytes() == after.order_units[:, :5].tobytes()
    assert before.returns[0, 4] != after.returns[0, 4]


def test_cuda_cpu_parity(torch):
    if not torch.cuda.is_available():
        pytest.skip("requires a CUDA device")
    from bayn_research.experiments.alpha34_bab_semibeta import fold_sharpes
    from bayn_research.kernels.bab_semibeta_ops import portfolio_aims, rolling_features

    close = torch.from_numpy(_close())
    cpu, cuda = (rolling_features(value) for value in (close, close.cuda()))
    torch.testing.assert_close(cpu.values, cuda.values.cpu(), atol=1e-10, rtol=0, equal_nan=True)
    aims = (portfolio_aims(features) for features in (cpu, cuda))
    cpu_aims, cuda_aims = aims
    torch.testing.assert_close(cpu_aims, cuda_aims.cpu(), atol=1e-11, rtol=0)
    returns = torch.from_numpy(np.random.default_rng(3).normal(0, 0.008, (2, 12, len(close))))
    for h, d in zip(fold_sharpes(returns), fold_sharpes(returns.cuda()), strict=True):
        assert h.shape == (2, 20, 12)
        torch.testing.assert_close(h, d.cpu(), atol=1e-10, rtol=0)


@pytest.mark.parametrize(
    ("failure", "entered", "fallback"),
    [("FAILED_PRECONDITION", False, True), ("RATE_LIMITED", False, False), ("FAILED_PRECONDITION", True, False)],
)
def test_fallback_only_after_definite_l4_rejection(monkeypatch, tmp_path, failure, entered, fallback):
    panel = tmp_path / "panel"
    panel.write_bytes(b"fixture")
    output = tmp_path / "output"
    calls = []
    payload = Payload(b"fixture", "digest", "2023-12-29", 1, chunk_bytes=MAX_CHUNK_BYTES)
    monkeypatch.setattr(run_alpha34, "_payload", lambda _: payload)

    async def remote(_execute, seen_payload, accelerator):
        assert seen_payload.chunk_bytes == MAX_CHUNK_BYTES
        if accelerator == "L4":
            raise ColabFailure(failure)
        return {
            "report": {"device": "Tesla T4", "upload_chunks": 1, "timing": {}, "parity": {}},
            "checkpoint": b"checkpoint",
        }

    async def bridge(workload, *, accelerator, **_):
        calls.append(accelerator)
        if accelerator == "L4" and not entered:
            raise ColabFailure(failure)
        return {**await workload(None), "runtimes_after_cleanup": [], "accelerator": accelerator}

    monkeypatch.setattr(run_alpha34, "_run_remote", remote)
    monkeypatch.setattr(run_alpha34, "run_workload_on_bridge", bridge)
    if fallback:
        assert asyncio.run(run_alpha34.colab(panel, output))["runtimes_after_cleanup"] == []
        assert (output / "checkpoint.npz").read_bytes() == b"checkpoint"
        assert calls == ["L4", "T4"]
    else:
        with pytest.raises(ColabFailure, match=failure):
            asyncio.run(run_alpha34.colab(panel, output))
        assert calls == ["L4"] and not output.exists()


def test_max_chunk_error_shards_once_in_the_same_execution_session(monkeypatch, tmp_path):
    monkeypatch.setattr(Payload, "remote_path", property(lambda p: str(tmp_path / p.sha256)))
    raw = np.random.default_rng(27).bytes(900_000)
    payload = Payload(raw, hashlib.sha256(raw).hexdigest(), "2023-12-29", 1, chunk_bytes=MAX_CHUNK_BYTES)
    codes = []

    async def execute(code):
        codes.append(len(code))
        if len(codes) == 1:
            raise ColabFailure("colab_tool_error")
        exec(code, {})  # The scope's Python cells write the exact decoded bytes.
        return {}

    files, calls, error = asyncio.run(run_alpha34._upload(execute, payload))
    assert len(files) == 3 and calls == len(codes) == 4
    assert error == "colab_tool_error"
    assert b"".join(Path(file).read_bytes() for file in files) == raw
