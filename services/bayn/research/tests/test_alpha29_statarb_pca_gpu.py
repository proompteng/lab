"""ALPHA-29's data barrier, causal rolling fits, portfolio constraints and CUDA parity."""

from __future__ import annotations

import asyncio
import json
from hashlib import sha256

import numpy as np
import pytest

torch = pytest.importorskip("torch")

from bayn_research.experiments import alpha29_statarb as study  # noqa: E402
from bayn_research.experiments import run_alpha29  # noqa: E402
from bayn_research.kernels.residual_pca_ops import Fit, fit_ou, rolling_fits  # noqa: E402
from bayn_research.playground.colab_runner import MAX_CHUNK_BYTES, ColabFailure, Payload  # noqa: E402
from bayn_research.validation.portfolio import OpeningReplay  # noqa: E402


@pytest.fixture(scope="module", autouse=True)
def two_threads():
    original = torch.get_num_threads()
    torch.set_num_threads(study.CPU_THREADS)
    yield
    torch.set_num_threads(original)


def panel(sessions: int = 210) -> np.ndarray:
    rng = np.random.default_rng(290)
    sectors = np.asarray(study.SECTOR_IDS)
    stock = rng.normal(0, 0.016, (sessions, len(sectors)))
    for i in range(1, sessions):
        stock[i] += 0.75 * stock[i - 1]
    market = rng.normal(0, 0.008, (sessions, 1)) * rng.uniform(0.7, 1.3, len(sectors))
    industry = rng.normal(0, 0.009, (sessions, 11))[:, sectors]
    close = 100 * np.exp((market + industry + np.diff(stock, axis=0, prepend=stock[:1])).cumsum(axis=0))
    open_ = close * np.exp(rng.normal(0, 0.005, close.shape))
    wiggle = rng.uniform(0.005, 0.02, close.shape)
    return np.stack(
        (open_, np.maximum(open_, close) * (1 + wiggle), np.minimum(open_, close) * (1 - wiggle), close), -1
    )


def dev_dates() -> np.ndarray:
    start, end = np.datetime64(study.DEV_FIRST), np.datetime64(study.DEV_END)
    offsets = np.linspace(0, (end - start).astype(int), study.SESSIONS, dtype=int)
    return np.datetime_as_string(start + offsets, unit="D")


def test_dev_cutoff_checked_before_prices(tmp_path):
    dates = dev_dates()
    dates[-1] = "2024-01-02"
    path = tmp_path / "bad.npz"
    # If the object array were read, np.load(allow_pickle=False) would raise instead.
    np.savez(path, dates=dates, symbols=study.SYMBOLS, ohlc=np.array([None], dtype=object))
    with pytest.raises(ValueError, match="dev-only calendar"):
        study.read_panel(path)


def test_crypto_and_etf_symbols_rejected_before_prices(tmp_path):
    for wrong in ("BTC/USD", "SPY"):
        path = tmp_path / "bad.npz"
        symbols = np.asarray(study.SYMBOLS, dtype="U10")
        symbols[0] = wrong
        np.savez(path, dates=dev_dates(), symbols=symbols, ohlc=np.array([None], dtype=object))
        with pytest.raises(ValueError, match="exact US stock roster"):
            study.read_panel(path)


def test_transport_keeps_the_bridge_chunk_limit_and_reassembles_exact_bytes():
    raw = np.random.default_rng(29).bytes(1_900_000)
    payload = Payload(raw, sha256(raw).hexdigest(), study.DEV_END, 1, chunk_bytes=MAX_CHUNK_BYTES)
    fragments = run_alpha29.payload_parts(payload)
    assert len(fragments) == 3
    assert all(fragment.chunk_bytes == MAX_CHUNK_BYTES and fragment.chunk_count == 1 for fragment in fragments)
    assert b"".join(fragment.packed for fragment in fragments) == raw


@pytest.mark.parametrize(
    ("l4_error", "attempted"),
    [
        ("colab_tool_error", ["L4"]),
        ("colab_runtime_creation_unconfirmed", ["L4"]),
        ("colab_accelerator_unavailable", ["L4", "T4"]),
    ],
)
def test_only_definite_l4_rejection_can_trigger_automatic_t4(tmp_path, monkeypatch, l4_error, attempted):
    seen = []
    raw = b"bounded transfer"
    payload = Payload(raw, sha256(raw).hexdigest(), study.DEV_END, 1, chunk_bytes=MAX_CHUNK_BYTES)
    monkeypatch.setattr(run_alpha29, "payload_for", lambda _: (payload, payload.sha256))

    async def bridge(_workload, *, accelerator, pace_opaque_execute_errors):
        seen.append(accelerator)
        assert pace_opaque_execute_errors
        raise ColabFailure(l4_error if accelerator == "L4" else "T4_TEST_FAILURE")

    monkeypatch.setattr(run_alpha29, "run_workload_on_bridge", bridge)
    with pytest.raises(ColabFailure, match=l4_error if attempted == ["L4"] else "T4_TEST_FAILURE"):
        asyncio.run(run_alpha29.colab(tmp_path / "panel.npz", tmp_path / "output"))
    assert seen == attempted
    assert not (tmp_path / "output").exists()


def test_cumulative_residual_ou_uses_exact_ar1_transition():
    rng = np.random.default_rng(2)
    x = np.zeros((80, 3))
    for i, noise in enumerate(rng.normal(0, 0.004, (79, 3)), start=1):
        x[i] = [0.01, -0.01, 0.01] + [0.6, 0.72, 1.05] * x[i - 1] + noise
    residual = np.diff(x, axis=0, prepend=np.zeros_like(x[:1]))
    valid = torch.ones((1, 3), dtype=torch.bool)
    dummy = torch.zeros((1, 3), dtype=torch.float64)
    fit = fit_ou(torch.from_numpy(residual)[None], valid, dummy, dummy, tau_max=20)
    assert fit.eligible.tolist() == [[True, True, False]]
    mu, sigma = [], []
    for j in range(2):
        design = np.column_stack((np.ones(len(x) - 1), x[:-1, j]))
        a, b = np.linalg.lstsq(design, x[1:, j], rcond=None)[0]
        error = x[1:, j] - design @ [a, b]
        mu.append(a / (1 - b))
        sigma.append(np.sqrt(np.mean(error**2) / (1 - b**2)))
        assert fit.kappa[0, j] == pytest.approx(-np.log(b))
        assert fit.half_life[0, j] == pytest.approx(np.log(2) / -np.log(b))
    np.testing.assert_allclose(fit.mu[0, :2], mu)
    np.testing.assert_allclose(fit.sigma_eq[0, :2], sigma)
    np.testing.assert_allclose(fit.score[0, :2], (x[-1, :2] - (mu - np.mean(mu))) / sigma)
    too_slow = fit_ou(torch.from_numpy(residual)[None], valid, dummy, dummy, tau_max=0.1)
    assert not too_slow.eligible.any()


def test_strictly_past_pca_ou_and_weights_are_bitwise_prefix_stable():
    bars = panel()
    pivot = 147
    changed = bars.copy()
    changed[pivot:] *= np.random.default_rng(3).uniform(0.8, 1.2, (*bars[pivot:].shape[:2], 1))
    base, shock, truncated = (study.Study(values, device="cpu") for values in (bars, changed, bars[: pivot + 1]))
    for trial in (study.PRIMARY, study.Trial(126, 5, False, 1.75)):
        reference = base.fit(trial)
        for result in (shock.fit(trial), truncated.fit(trial)):
            assert all(
                a[: pivot + 1].tobytes() == b[: pivot + 1].tobytes() for a, b in zip(reference, result, strict=True)
            )
        assert not reference.eligible[: trial.window + 1].any()
        assert not np.array_equal(reference.score[pivot + 1 :], shock.fit(trial).score[pivot + 1 :])
        weights, events = base.build(trial)
        for other_w, other_e in (shock.build(trial), truncated.build(trial)):
            assert weights[: pivot + 1].tobytes() == other_w[: pivot + 1].tobytes()
            assert events[: pivot + 1].tobytes() == other_e[: pivot + 1].tobytes()
    assert np.any(base.build(study.PRIMARY)[0][: pivot + 1])


def test_one_component_diagnostic_and_missing_previous_close():
    bars = panel()
    rtx = study.SYMBOLS.index("RTX")
    gap = 90
    bars[gap, rtx] = np.nan
    model = study.Study(bars, device="cpu")
    fit = rolling_fits(model.bars, model.membership, window=60, factors=(1,), sector_plus=True, tau_max=20)[1]
    assert fit.gk_vol[gap, rtx] > 0  # The same-session missing quote is not a signal input.
    assert torch.all(fit.gk_vol[gap + 1 : gap + 62, rtx] == 0)
    assert fit.gk_vol[gap + 62, rtx] > 0
    assert len(study.GRID) == len({trial.label for trial in study.GRID}) == 12
    assert study.PRIMARY in study.GRID
    assert len(study.SYMBOLS) == 138
    assert len(study.SECTOR_MEMBERS) == 11
    roster = json.dumps(study.SECTOR_BY_SYMBOL, sort_keys=True, separators=(",", ":"))
    assert sha256(roster.encode()).hexdigest() == "3409f8ed59783456ee48a00b2c3cbecbb0f5c76dc286560419080413a0de147c"


def test_sector_beta_dollar_and_diagonal_variance_caps():
    sector = np.repeat(np.arange(3), 12)
    direction = np.tile(np.repeat([1.0, -1.0], 6), 3)
    vol = np.linspace(0.011, 0.022, len(sector))
    beta = np.tile([0.80, 0.90, 1.00, 1.02, 1.11, 1.22, 0.77, 0.84, 0.98, 1.03, 1.08, 1.18], 3)
    w = study.neutral_book(direction, vol, beta, sector)
    diagonal = (w * vol) ** 2
    assert np.abs(w).sum() == pytest.approx(1)
    assert np.max(np.abs(w)) <= study.NAME_CAP
    assert np.max(diagonal) / diagonal.sum() <= study.VARIANCE_CAP
    np.testing.assert_allclose(w.sum(), 0, atol=1e-12)
    np.testing.assert_allclose(w @ beta, 0, atol=1e-12)
    np.testing.assert_allclose(np.bincount(sector, weights=w), 0, atol=1e-12)
    assert np.all(w * direction >= 0)
    concentrated = np.zeros_like(direction)
    concentrated[:9] = direction[:9]
    assert not np.any(study.neutral_book(concentrated, vol, beta, sector))


def test_hysteresis_does_not_enter_in_band_and_forces_exit():
    t = study.PRIMARY.window + 1
    direction = np.repeat([1.0, -1.0], 10)
    shape = (t + 7, len(direction))
    const = np.ones(shape)
    scores = np.zeros(shape)
    scores[t] = -1.5 * direction
    scores[t + 1 : t + 4] = -1.0 * direction
    scores[t + 4 :] = -0.4 * direction
    fit = Fit(scores, const, const, const, const, const, const * 0.02, const.astype(bool))
    weights, events = study.targets(fit, np.zeros(len(direction), dtype=int), study.PRIMARY)
    assert np.flatnonzero(events).tolist() == [0, t, t + 4]
    np.testing.assert_array_equal(weights[t], weights[t + 3])
    assert not np.any(weights[t + 4 :])


def test_rtx_quote_gap_defers_whole_book_without_retroactive_fills():
    dates = np.asarray(["2020-03-27", "2020-03-30", "2020-03-31", "2020-04-01", "2020-04-06"])
    bars = np.full((len(dates), 2, 4), 100.0)
    bars[2:4, 0] = np.nan  # RTX, unquoted on the day after the exit decision.
    bars[-1, 0] = 120
    targets = np.zeros((len(dates), 2))
    targets[0] = [0.5, -0.5]
    kwargs = dict(
        annual_borrow=0.0,
        long_only=None,
        rebalance_mask=np.asarray([True, True, False, False, False]),
        record_order_units=True,
    )
    tape = OpeningReplay(dates, bars)
    with pytest.raises(ValueError, match="no quote at execution row 2"):
        tape.run(targets, (5,), **kwargs)
    first = tape.run(targets, (5,), **kwargs, defer_unquoted=True)
    assert np.any(first.order_units[0, 1])
    assert not np.any(first.order_units[0, 2:4])
    assert first.stale_holding_days.sum() == 2
    assert np.all(first.order_units[0, 4] != 0)
    assert first.returns[0, 4] > 0.09  # Realize the gap only when the mark returns.
    bars[-1, 0] = 90  # Change the first fresh quote, not the decision or previous fills.
    second = OpeningReplay(dates, bars).run(targets, (5,), **kwargs, defer_unquoted=True)
    assert first.order_units[:, :4].tobytes() == second.order_units[:, :4].tobytes()
    assert first.returns[:, :4].tobytes() == second.returns[:, :4].tobytes()


@pytest.mark.skipif(not torch.cuda.is_available(), reason="requires CUDA")
def test_gpu_and_cpu_ou_fits_and_allocations_match():
    bars = panel()
    cpu, gpu = (study.Study(bars, device=device) for device in ("cpu", "cuda"))
    for trial in study.GRID:
        for a, b in zip(cpu.fit(trial), gpu.fit(trial), strict=True):
            if a.dtype == bool:
                np.testing.assert_array_equal(a, b)
            else:
                np.testing.assert_allclose(a, b, atol=study.ATOL, rtol=study.RTOL)
        cw, ce = cpu.build(trial)
        gw, ge = gpu.build(trial)
        np.testing.assert_allclose(cw, gw, atol=study.ATOL, rtol=study.RTOL)
        np.testing.assert_array_equal(ce, ge)
