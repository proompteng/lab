import asyncio
import base64
import hashlib
import io
import zipfile
from dataclasses import replace
from pathlib import Path

import numpy as np
import pyarrow as pa
import pytest

from bayn_research.data.alpha32_sip import (
    FINAL,
    NINE55,
    TEN,
    Tape,
    _read_sip,
    components,
    encode_dollars,
    encode_moves,
    load_tape,
    sip_epoch_seconds,
    verify_tape,
)
from bayn_research.experiments import alpha32_canonical, alpha32_colab
from bayn_research.experiments import alpha32_protocol as protocol
from bayn_research.experiments.alpha25_colab import upload
from bayn_research.experiments.alpha32_replay import replay
from bayn_research.experiments.alpha32_robustness import stationary_indices
from bayn_research.experiments.alpha32_strategy import (
    Plan,
    build_plan,
    listing_mask,
    native_signals,
    risk_books,
    variance_share,
)
from bayn_research.kernels.alpha32_liquidity import (
    AMIHUD,
    CLOSE,
    IMBALANCE,
    MOVE,
    OPENING,
    SIGNED,
    VPIN,
    features,
    tensor_inputs,
)
from bayn_research.playground.cli import _load_strategy
from bayn_research.playground.colab_runner import CHUNK_BYTES, ColabFailure


def development_days(n):
    dates = np.arange(np.datetime64("2019-01-02"), np.datetime64("2023-12-30"))
    return dates[np.is_busday(dates)][:n].astype(str)


def make_tape(n=100, seed=32):
    rng = np.random.default_rng(seed)
    shape = (n, len(protocol.STOCKS), protocol.SLOTS)
    levels = 100 * np.exp(rng.normal(0, 0.04, shape[:2]).cumsum(axis=0))
    moves = rng.normal(0, 0.003, shape)
    close = levels[..., None] * np.exp(moves.cumsum(axis=-1))
    open_ = close / np.exp(moves)
    high = np.maximum(open_, close) * 1.001
    low = np.minimum(open_, close) * 0.999
    dollars = rng.integers(20_000, 50_000, size=shape)
    vwap = (close + open_) / 2
    prices = np.stack([open_, high, low, close, dollars, vwap], -1)
    slots = np.full(n, protocol.SLOTS, dtype=np.int64)
    return prices, slots


def to_tape(prices, slots):
    move, dollars, tail, exact = components(prices, slots)
    daily = exact.pop("daily")
    tape = Tape(
        development_days(len(slots)), slots, encode_moves(move), encode_dollars(dollars), encode_moves(tail), **exact
    )
    verify_tape(tape, full=False)
    return tape, daily


def test_development_cutoff_is_checked_before_tensor_fields(tmp_path):
    unsafe = tmp_path / "future.npz"
    np.savez(unsafe, dates=["2023-12-29", "2024-01-02"], symbols=protocol.STOCKS, moves=np.array([object()]))
    with pytest.raises(ValueError, match="ordered development dates"):
        load_tape(unsafe)
    assert len(protocol.STOCKS) == 46
    assert not set(protocol.STOCKS) & protocol.ETFS


def test_paced_wire_chunk_is_lossless_and_replay_safe(tmp_path, monkeypatch):
    monkeypatch.chdir(tmp_path)
    assert CHUNK_BYTES == 184320
    raw = np.random.default_rng(99).bytes(CHUNK_BYTES) + b"final bytes"
    calls = []

    async def execute(code):
        assert len(code.encode()) < 256 * 1024
        calls.append(code)
        for _ in range(2):
            exec(code, {"base64": base64, "hashlib": hashlib})
        return {}

    asyncio.run(
        upload(execute, io.BytesIO(raw), "transport.zip", hashlib.sha256(raw).hexdigest(), chunk_bytes=CHUNK_BYTES)
    )
    assert len(calls) == 3  # Two chunks and one digest check.
    assert (tmp_path / "transport.zip").read_bytes() == raw


def test_colab_pauses_after_six_chunks_and_does_not_downgrade_after_execution(tmp_path, monkeypatch):
    source = tmp_path / "worker.zip"
    source.write_bytes(b"A" * (12 * CHUNK_BYTES + 1))
    (tmp_path / "equity.npz").write_bytes(b"verified test data")
    monkeypatch.setattr(alpha32_colab, "bundle", lambda _: source)
    pause, accelerators = [], []
    fail = False

    async def sleep(seconds):
        pause.append(seconds)

    async def download(_execute, _name, output):
        with zipfile.ZipFile(output, "w") as data:
            data.writestr("checkpoint.npz", b"checkpoint")
            data.writestr("native.json", b"{}")
        return hashlib.sha256(output.read_bytes()).hexdigest()

    async def bridge(workload, *, accelerator, pace_opaque_execute_errors):
        accelerators.append(accelerator)
        assert pace_opaque_execute_errors
        if accelerator == "L4" and not fail:
            raise ColabFailure("FAILED_PRECONDITION")

        async def execute(code):
            if fail:
                raise ColabFailure("RESOURCE_EXHAUSTED")
            assert len(code.encode()) < 256 * 1024
            return {"stdout": "ALPHA32_READY" if code.startswith("import base64") else "ALPHA32_COMPLETE"}

        return {**await workload(execute), "accelerator": accelerator, "runtimes_after_cleanup": []}

    monkeypatch.setattr(alpha32_colab, "run_workload_on_bridge", bridge)
    monkeypatch.setattr(alpha32_colab, "download", download)
    monkeypatch.setattr(alpha32_colab.asyncio, "sleep", sleep)
    args = {"chunk_bytes": CHUNK_BYTES, "chunk_pause_every": 6, "chunk_pause_seconds": 5}
    receipt = asyncio.run(alpha32_colab.run_colab(tmp_path, **args))
    assert (accelerators, pause) == (["L4", "T4"], [5, 5])
    assert receipt["upload_chunks"] == 13
    assert receipt["l4_allocation_rejection"] == "FAILED_PRECONDITION"
    for filename in ("native.json", "checkpoint.npz", "result.zip"):
        (tmp_path / filename).unlink()
    fail = True
    with pytest.raises(ColabFailure, match="RESOURCE_EXHAUSTED"):
        asyncio.run(alpha32_colab.run_colab(tmp_path, **args))
    assert accelerators == ["L4", "T4", "L4"]


def test_stationary_block_sampling_uses_circular_successors_and_fixed_seeds():
    torch = pytest.importorskip("torch")
    idx = stationary_indices(256, 64, 20, 32, "cpu")
    same = stationary_indices(256, 64, 20, 32, "cpu")
    other = stationary_indices(256, 64, 20, 132, "cpu")
    assert torch.equal(idx, same)
    assert not torch.equal(idx, other)
    continuation = ((idx[:, 1:] - idx[:, :-1]) % 256 == 1).double().mean().item()
    assert 0.94 < continuation < 0.96


def test_active_listing_uses_only_sixty_consecutive_completed_sessions():
    observed = np.ones((160, 3), dtype=bool)
    observed[:17, 1] = False
    observed[:, 2] = False
    observed[80, 0] = False
    eligible = listing_mask(observed)
    assert np.flatnonzero(eligible[:, 0])[0] == 60
    assert np.flatnonzero(eligible[:, 1])[0] == 77
    assert not eligible[:, 2].any()
    assert eligible[80, 0] and not eligible[81:141, 0].any() and eligible[141, 0]
    observed[77:, 1] = False
    assert listing_mask(observed)[:78].tobytes() == eligible[:78].tobytes()


def test_sip_timestamp_normalizes_utc_and_numeric_offsets():
    times = pa.array(["2020-09-16T13:30:00Z", "2020-09-16T09:30:00-0400", "2020-09-16T15:30:00+02:00"])
    expected = np.datetime64("2020-09-16T13:30:00", "s").astype(np.int64)
    assert sip_epoch_seconds(times).tolist() == [expected] * 3


@pytest.mark.parametrize(
    "stamp", [None, "2020-09-16T13:30:00", "2020-09-16T13:30:00.1Z", "2020-09-16T09:30:00-0460", "2020-13-16T13:30:00Z"]
)
def test_sip_timestamp_refuses_ambiguous_or_invalid_bars(stamp):
    with pytest.raises(ValueError):
        sip_epoch_seconds(pa.array([stamp], type=pa.string()))


def test_pre_ipo_snow_history_is_not_admitted_as_snowflake(tmp_path):
    dates = np.asarray(["2020-09-15", "2020-09-16"])
    starts = np.asarray(["2020-09-15T13:30:00", "2020-09-16T13:30:00"], dtype="datetime64[s]").astype(np.int64)
    tape = tmp_path / "sip.tsv"
    tape.write_text(
        "symbol\tt\to\th\tl\tc\tv\tn\tvw\n"
        "SNOW\t2020-09-15T13:30:00Z\t10\t11\t9\t10\t1000\t1\t10\n"
        "SNOW\t2020-09-16T13:30:00Z\t100\t110\t90\t101\t1000\t1\t100\n"
    )
    bars, excluded = _read_sip(tape, tmp_path / "admitted.parquet", dates, starts, np.full(2, 78), {"SNOW": 2})
    column = protocol.STOCKS.index("SNOW")
    assert excluded["SNOW"] == 1
    assert not np.isfinite(bars[0, column]).any()
    assert bars[1, column, 0, 3] == 101


def test_feature_math_for_real_bucket_split_and_closing_vwap():
    torch = pytest.importorskip("torch")
    r = torch.zeros((1, 1, 78), dtype=torch.float32)
    dollars = torch.full_like(r, 10.0)
    # With 16 dollars per bucket, the first +10 and -6 make a +0.25 signed first bucket.
    dollars[..., 0], dollars[..., 1] = 10, 6
    r[..., 0], r[..., 1] = 0.001, -0.001
    dollars[..., 2:6] = 0
    tail_vwap = torch.full((1, 1, 7), -0.002)
    opening = torch.full((1, 1), 0.01)
    values = features(r, dollars, tail_vwap, opening, torch.full((1, 1), 128.0), torch.tensor([78]))
    first = values[0, 0, OPENING]
    assert first[SIGNED].item() == pytest.approx(0.25)
    assert first[VPIN].item() == pytest.approx(0.25)
    impact = (np.expm1(0.001) / 10 - np.expm1(-0.001) / 6) * 1e6 / 2
    assert first[AMIHUD].item() == pytest.approx(impact, rel=1e-6)
    assert np.isnan(first[MOVE].item())
    assert values[0, 0, CLOSE, IMBALANCE].item() == pytest.approx(0.002, abs=1e-7)
    assert values[0, 0, CLOSE, MOVE].item() == 0


def test_fused_gpu_matches_torch_cpu_on_missing_quotes_and_early_close():
    torch = pytest.importorskip("torch")
    if not torch.cuda.is_available():
        pytest.skip("requires CUDA; the live Colab worker runs the same parity on the complete tape")
    pytest.importorskip("triton")
    cube, slots = make_tape(24)
    slots[3] = 42
    cube[3, :, 42:] = np.nan
    cube[23, 5, 1:7] = np.nan
    tape, _ = to_tape(cube, slots)
    cpu = features(*tensor_inputs(tape, "cpu")).numpy()
    gpu = features(*tensor_inputs(tape, "cuda"), fused=True).cpu().numpy()
    np.testing.assert_allclose(cpu, gpu, atol=protocol.ATOL, rtol=protocol.RTOL)


def test_equal_side_inverse_gk20_cannot_breach_variance_share_cap():
    score = np.arange(46.0)[None, :]
    sigma = np.geomspace(1e-5, 0.7, 46)[None, :]
    weights = risk_books(score, sigma)
    np.testing.assert_allclose(weights.sum(), 0, atol=1e-14)
    assert np.abs(weights).sum() == pytest.approx(protocol.GROSS)
    assert variance_share(weights, sigma).max() <= 0.12
    for mask in (weights > 0, weights < 0):
        risk = np.abs(weights[mask] * sigma[mask])
        np.testing.assert_allclose(risk, risk[0], rtol=1e-12)
    assert not risk_books(score[:, :17], sigma[:, :17]).any()


def test_intraday_exact_share_replay_does_not_charge_an_unfilled_leg():
    cube, slots = make_tape(2)
    tape, _ = to_tape(cube, slots)
    marks = tape.marks.copy()
    marks[0, :2, NINE55] = 100
    marks[0, 0, TEN] = 110
    marks[0, 0, FINAL] = marks[0, 0, 6] = 120
    marks[0, 1, TEN] = np.nan
    target = np.zeros(tape.gk.shape)
    target[0, :2] = [0.4, -0.4]
    plan = Plan(target, np.array([True, False]))
    path = replay(replace(tape, marks=marks), protocol.TRIALS["ALPHA-32B-OPENING"], plan, np.ones_like(target), probe=0)
    units = 0.4 / 100
    assert path.orders_at_probe[0, :2].tolist() == [units, -units]
    assert path.unfilled == 1
    for i, bp in enumerate(protocol.FEES):
        assert path.returns[i, 0] == pytest.approx(units * (120 - 110) - bp / 10_000 * units * (120 + 110))
    assert not path.returns[:, 1].any()
    assert path.unintended_overnight_name_sessions == 0
    assert path.terminal_open_names == 0


def test_missing_close_does_not_fabricate_intraday_liquidation():
    cube, slots = make_tape(2)
    cube[0, 0, 66:] = np.nan  # Actual entry, no closing quote in the allowed window.
    tape, _ = to_tape(cube, slots)
    target = np.zeros(tape.gk.shape)
    target[0, 0] = 0.4
    path = replay(
        tape,
        protocol.TRIALS["ALPHA-32B-OPENING"],
        Plan(target, np.array([True, False])),
        np.ones_like(target),
    )
    assert path.unfilled == 1
    assert path.unintended_overnight_name_sessions == 1
    assert path.nonfinal_close_fills == 0
    assert path.turnover[0, 0] == pytest.approx(0.4 * tape.marks[0, 0, TEN] / tape.marks[0, 0, NINE55])


def test_entry_orders_are_bitwise_invariant_to_same_day_close_and_future_shocks():
    torch = pytest.importorskip("torch")
    torch.set_num_threads(2)
    cube, slots = make_tape()
    probe = 81
    tape, _ = to_tape(cube, slots)
    t = np.ones(len(slots), dtype=bool)
    signal = native_signals(tape, features(*tensor_inputs(tape, "cpu")).numpy())
    for name, clock_cut in (("ALPHA-32A-NEXT-OPEN", 0), ("ALPHA-32A-OVERNIGHT", 77), ("ALPHA-32B-OPENING", 6)):
        trial = protocol.TRIALS[name]
        plan = build_plan(trial, signal, t)
        before = replay(tape, trial, plan, signal.sigma, probe=probe).orders_at_probe
        assert np.any(before)
        shock = cube.copy()
        shock[probe, :, clock_cut:, :4] *= 1.07
        shock[probe, :, clock_cut:, 5] *= 1.07
        shock[probe + 1 :, :, :, 4] *= 2.1
        changed, _ = to_tape(shock, slots)
        sig = native_signals(changed, features(*tensor_inputs(changed, "cpu")).numpy())
        rebuilt = build_plan(trial, sig, t)
        after = replay(changed, trial, rebuilt, sig.sigma, probe=probe).orders_at_probe
        assert np.any(rebuilt.weights[probe + 1 :] != plan.weights[probe + 1 :])
        assert rebuilt.weights[: probe + 1].tobytes() == plan.weights[: probe + 1].tobytes()
        assert before.tobytes() == after.tobytes()


def test_canonical_projection_rebuilds_signals_and_fit_from_its_own_bars():
    torch = pytest.importorskip("torch")
    torch.set_num_threads(2)
    _, daily = to_tape(*make_tape(252))
    dates = development_days(len(daily))
    loaded, _ = _load_strategy(Path(alpha32_canonical.__file__))
    build = loaded["ALPHA-32C-SHRINK"]
    train = np.ones(len(daily), dtype=bool)
    original, mask = build(dates, protocol.STOCKS, np.asfortranarray(daily), train)
    shifted = daily.copy()
    shifted[150:, :17, [0, 3]] = shifted[150:, :17, [3, 0]]
    shifted[150:, :17, 4] *= 20
    rebuilt, new_mask = build(dates, protocol.STOCKS, shifted, train)
    assert original[:150].tobytes() == rebuilt[:150].tobytes()
    assert not np.array_equal(original[150:], rebuilt[150:])
    assert mask[:150].tobytes() == new_mask[:150].tobytes()
    clipped_train = train.copy()
    clipped_train[100:] = False
    refit, _ = build(dates, protocol.STOCKS, daily, clipped_train)
    assert original[:100].tobytes() == refit[:100].tobytes()
    assert (np.abs(original[160:] - refit[160:]).sum(axis=1) > 0).any()
