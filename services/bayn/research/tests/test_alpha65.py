import math

import numpy as np
import pytest

torch = pytest.importorskip("torch")

from bayn_research.experiments.alpha65_protocol import CORE, IMPACT, TRAIN_WARMUP, K  # noqa: E402
from bayn_research.models.alpha42_features import BORROW, CADENCE  # noqa: E402
from bayn_research.models.alpha58_macro_orthogonal import MacroOrthogonalRisk  # noqa: E402
from bayn_research.models.alpha65_holding import OpeningTape, core_windows, holding_loss  # noqa: E402
from bayn_research.models.alpha65_scaling import Scorer  # noqa: E402


def fixture(decisions):
    rng = np.random.default_rng(65)
    total = 2 + decisions * CADENCE
    dates = np.datetime64("2016-01-04") + np.cumsum(rng.choice([1, 1, 1, 3], size=total)).astype("timedelta64[D]")
    marks = 100 * np.exp(rng.normal(0, 0.012, size=(total * 2, 8)).cumsum(axis=0))
    bars = np.zeros((total, 8, 4))
    bars[..., 0], bars[..., 3] = marks[::2], marks[1::2]
    weights = rng.uniform(-1, 1, size=(decisions, 8))
    weights -= weights.mean(axis=1, keepdims=True)
    weights /= np.abs(weights).sum(axis=1, keepdims=True)
    return dates, bars, weights


def independent_cash_and_share_oracle(dates, bars, tranches, starts):
    """Mark signed shares and subtract borrow in dollars, independently of normalized intervals."""
    cash = nav = 1.0
    shares = np.zeros(bars.shape[1])
    returns = np.empty((len(starts), CADENCE))
    turnovers = np.empty(len(starts))
    for i, start in enumerate(starts):
        target = tranches[max(0, i - K + 1) : i + 1].mean(axis=0)
        for j in range(CADENCE):
            day = start + j
            opening, closing = bars[day, :, 0], bars[day, :, 3]
            days = (dates[day] - dates[day - 1]).astype(int)
            cash -= np.maximum(-shares, 0).dot(bars[day - 1, :, 3]) * BORROW * days / 365
            if j == 0:
                old = shares * opening
                open_nav = cash + old.sum()

                low, high = 0.0, 0.02 * open_nav
                for _ in range(54):
                    mid = (low + high) * 0.5
                    trade = ((open_nav - mid) * target - old) / open_nav
                    if mid < open_nav * (0.0005 * np.abs(trade).sum() + IMPACT * trade.dot(trade)):
                        low = mid
                    else:
                        high = mid
                new = (open_nav - low) * target
                turnovers[i] = np.abs(new - old).sum() / open_nav
                cash -= (new - old).sum() + low
                shares = new / opening
            ending = cash + shares.dot(closing)
            returns[i, j] = ending / nav - 1
            nav = ending
    return returns, turnovers


@pytest.mark.parametrize("dtype,tolerance", [(torch.float64, 1e-12), (torch.float32, 1e-5)])
def test_holding_loss_is_partition_invariant(dtype, tolerance):
    # Precede the exact 32 scored decisions with four real history decisions.
    dates, bars, tranches = fixture(TRAIN_WARMUP + 2 * CORE)
    starts = 1 + np.arange(len(tranches)) * CADENCE
    tape = OpeningTape(dates, bars, np.ones(bars.shape[:2], dtype=bool))
    marks, _, _ = tape.intervals(starts, starts + CADENCE, CADENCE, "cpu")
    marks = type(marks)(*(x.to(dtype) for x in (marks.close, marks.close_borrow, marks.next_open, marks.next_borrow)))
    weights = torch.tensor(tranches[:, None], dtype=dtype, requires_grad=True)
    active = torch.ones(len(weights), dtype=torch.bool)

    def replay(index, warmup):
        return holding_loss(weights[index], active[index], marks.take(index), warmup=warmup, size=lambda x: x)

    full = replay(slice(None), TRAIN_WARMUP)
    oracle_daily, oracle_turn = independent_cash_and_share_oracle(dates, bars, tranches, starts)
    np.testing.assert_allclose(full.daily.detach().squeeze(1), oracle_daily[TRAIN_WARMUP:], rtol=0, atol=tolerance)
    np.testing.assert_allclose(full.turnover.detach().squeeze(1), oracle_turn[TRAIN_WARMUP:], rtol=0, atol=tolerance)
    windows = [replay(slice(i, i + TRAIN_WARMUP + CORE), TRAIN_WARMUP) for i in (0, CORE)]
    for field in ("daily", "returns", "turnover", "cost", "losses"):
        actual = torch.cat([getattr(window, field) for window in windows])
        torch.testing.assert_close(actual, getattr(full, field), rtol=0, atol=tolerance)
    reset = replay(slice(TRAIN_WARMUP + CORE, None), 0)
    assert abs((reset.turnover[0] - full.turnover[CORE]).item()) > 0.01
    windows[1].losses.mean().backward()
    assert (weights.grad[: CORE + TRAIN_WARMUP] == 0).all()
    assert weights.grad[CORE + TRAIN_WARMUP :].isfinite().all()
    assert weights.grad[CORE + TRAIN_WARMUP :].abs().max() > 0


def test_windows_only_reset_at_real_boundaries():
    days = [*range(0, 330, 10), *range(400, 590, 10)]
    matrix, active = core_windows(days)
    assert matrix.shape == active.shape == (5, TRAIN_WARMUP + CORE)
    np.testing.assert_array_equal(matrix[1, :TRAIN_WARMUP], [120, 130, 140, 150])
    np.testing.assert_array_equal(matrix[2, :TRAIN_WARMUP], [280, 290, 300, 310])
    assert not active[0, :TRAIN_WARMUP].any()
    assert not active[3, :TRAIN_WARMUP].any()
    np.testing.assert_array_equal(matrix[:, TRAIN_WARMUP:][active[:, TRAIN_WARMUP:]], days)


def test_rolling_crop_uses_only_contiguous_admissible_history():
    days = [*range(100, 300, 10)]
    matrix, active = core_windows(days, [20, 30, 70, 90])
    assert active[0, :TRAIN_WARMUP].sum() == 1
    assert matrix[0, TRAIN_WARMUP - 1] == 90
    np.testing.assert_array_equal(matrix[:, TRAIN_WARMUP:][active[:, TRAIN_WARMUP:]], days)


def test_whole_book_defers_both_a_stale_hold_and_pending_target():
    dates, bars, _ = fixture(3)
    bars[11:14, 0] = np.nan
    bars[11:15, 1] = np.nan
    available = np.zeros(bars.shape[:2], dtype=bool)
    available[0, 0] = True
    available[10, 1] = True
    starts, traded = OpeningTape(dates, bars, available).execution_days(np.asarray([0, 10, 20]))
    np.testing.assert_array_equal(starts, [1, 15, 21])
    np.testing.assert_array_equal(traded, [0, 1, 2])


@pytest.mark.parametrize("arm,expected", [(0, 80_000), (1, 650_000), (2, 2_400_000)])
def test_scaling_counts_and_cross_section_isolation(arm, expected):
    torch.manual_seed(42)
    net = Scorer(36, 6, 11, arm).eval()
    assert math.isclose(sum(p.numel() for p in net.parameters()), expected, rel_tol=0.04)
    with torch.no_grad():
        stock = torch.randn(2, 138, 36)
        macro = torch.randn(2, 6)
        sectors = torch.arange(138) % 11
        active = torch.ones(2, 138, dtype=torch.bool)
        active[:, 0] = False
        old = net(stock, macro, sectors, active)
        stock[0, 1] += 30
        stock[:, 0] -= 5
        actual = net(stock, macro, sectors, active)
        assert actual[:, 0].count_nonzero() == 0
        torch.testing.assert_close(actual[1], old[1], rtol=0, atol=0)
        assert torch.equal(actual[0, 2:], old[0, 2:]) == (arm != 2)


def test_alpha58_projection_gradients_with_concentrated_and_cash_books():
    rng = torch.Generator().manual_seed(65)
    available = torch.ones(3, 30, dtype=torch.bool)
    available[:, -2:] = False
    available[-1] = False
    spy, macro, diag = [torch.rand(3, 30, dtype=torch.float64, generator=rng) for _ in range(3)]
    history = torch.randn(3, 63, 30, dtype=torch.float64, generator=rng) * 0.01
    sectors = torch.eye(3, dtype=torch.float64)[torch.arange(30) % 3]
    risk = MacroOrthogonalRisk(available, spy, macro, history, diag + 0.05, sectors)
    values = torch.randn(3, 1, 30, dtype=torch.float64, generator=rng)
    values[1, 0, 0] *= 80
    values.requires_grad_()
    w = risk.size(values)
    risk.audit(w.detach())
    (w * spy.square()[:, None]).sum().backward()
    assert values.grad.isfinite().all()
    assert values.grad[0].abs().max() > 0
    assert values.grad[1].abs().max() > 0
    assert (values.grad[2] == 0).all()


def test_colab_respects_slots_and_only_allocates_the_registered_cuda_ladder():
    import asyncio

    from bayn_research.experiments.alpha65_protocol import GPU_SPECS
    from bayn_research.experiments.run_alpha42 import allocate
    from bayn_research.playground.colab_runner import ColabFailure

    allocations, trace, pauses = [], [], []
    leased = None

    async def sleep(seconds):
        pauses.append(seconds)

    async def call(name, args):
        nonlocal leased
        previous = trace[-1] if trace else None
        trace.append(name)
        if name == "list_runtimes":
            names = ["runtimes/occupied-one", "runtimes/occupied-two"] if len(trace) == 1 else []
            return {"runtimes": [{"name": name} for name in names or ([leased] if leased else [])]}
        if name == "list_runtime_specs":
            return {
                "runtimeSpecs": [
                    {"eligible": True, "key": {"accelerator": a, "shape": s, "variant": "VARIANT_GPU"}}
                    for a, s in reversed((*GPU_SPECS, ("T4", "SHAPE_STANDARD")))
                ]
            }
        if name == "create_runtime":
            assert previous == "list_runtimes"
            spec = args["runtime"]["runtimeSpec"]
            pair = (spec["accelerator"], spec["shape"])
            allocations.append(pair)
            if pair != GPU_SPECS[-1]:
                raise ColabFailure("FAILED_PRECONDITION")
            leased = "runtimes/" + args["runtimeId"]
            return {"name": leased}
        if name == "create_session":
            return {"name": leased + "/sessions/bayn"}
        if name == "delete_session":
            return {}
        if name == "delete_runtime":
            assert args["name"] == leased
            leased = None
            return {}
        raise AssertionError(name)

    async def work(_):
        assert leased is not None
        return {"executed": True}

    receipt = asyncio.run(
        allocate(
            work,
            call,
            sleep=sleep,
            courtesy_seconds=90,
            fallback_pause_seconds=15,
            allowed_specs=set(GPU_SPECS),
            max_wait_seconds=600,
        )
    )
    assert allocations == list(GPU_SPECS)
    assert pauses.count(90) == 1 and pauses.count(15) == 4
    assert trace[-1] == "list_runtimes" and leased is None and receipt["runtimes_after_cleanup"] == []


def test_worker_refuses_to_train_without_cuda(monkeypatch):
    from bayn_research.experiments.alpha65_worker import require_cuda

    monkeypatch.setattr(torch.cuda, "is_available", lambda: False)
    with pytest.raises(RuntimeError, match="no CPU or ROCm training fallback"):
        require_cuda()
