import numpy as np
import pytest

from bayn_research.validation.portfolio import OpeningReplay

torch = pytest.importorskip("torch")

from bayn_research.experiments.alpha36_gpu import COSTS, read_panel, replay, superior_ability  # noqa: E402
from bayn_research.experiments.alpha36_pca import (  # noqa: E402
    ATOL,
    PRIMARY,
    RTOL,
    SYMBOLS,
    Risk,
    fill_pending,
    ou_forecast,
    risk_inputs,
    solve_paths,
)
from bayn_research.experiments.run_alpha36 import eligible_gpu_specs  # noqa: E402
from bayn_research.kernels.cost_aware_mpc import IMPACT, control  # noqa: E402


@pytest.fixture(autouse=True)
def one_thread():
    before = torch.get_num_threads()
    torch.set_num_threads(1)
    yield
    torch.set_num_threads(before)


def test_colab_selects_approved_gpu_order_and_never_uses_cpu():
    def spec(accelerator, highmem=False, eligible=True, variant="VARIANT_GPU"):
        return dict(
            eligible=eligible,
            key=dict(accelerator=accelerator, variant=variant, shape="SHAPE_HIGHMEM" if highmem else "SHAPE_STANDARD"),
        )

    a100, h100, t4 = spec("A100", True), spec("H100"), spec("T4", True)
    rows = [h100, spec("B200", True, False), spec("NONE", True, variant="VARIANT_CPU"), t4, a100]
    assert eligible_gpu_specs(rows) == [h100["key"], a100["key"], t4["key"]]


def test_dev_cutoff_precedes_tensor_load(tmp_path):
    path = tmp_path / "bad.npz"
    np.savez(
        path,
        dates=np.array(["2023-12-29", "2024-01-02"]),
        symbols=np.array(SYMBOLS),
        marks=np.array(object(), dtype=object),
        baseline=np.zeros((2, 2)),
    )
    with pytest.raises(ValueError, match="dev-only"):
        read_panel(path)


def _marks(device="cpu"):
    rng = np.random.default_rng(56)
    count, stocks = 405, 34
    common = np.cumsum(rng.normal(0, 0.011, size=(count, 3)), axis=0) @ rng.normal(0, 0.8, size=(3, stocks))
    idio = np.zeros((count, stocks))
    for t in range(1, count):
        idio[t] = 0.94 * idio[t - 1] + rng.normal(0, 0.009, size=stocks)
    close = np.exp(common + idio)
    marks = np.stack((close, close), axis=-1)
    return torch.as_tensor(marks, dtype=torch.float64, device=device)


def _build(marks):
    risk = risk_inputs(marks)
    fit = ou_forecast(risk, 3, torch.ones((len(marks), 1), dtype=torch.bool, device=marks.device))
    return risk, fit, solve_paths(marks, risk, {3: fit}, (PRIMARY,), (0,))


def test_future_shock_preserves_causal_pca_ou_and_submissions_bitwise():
    marks = _marks()
    pivot = 375
    risk, prediction, plan = _build(marks)
    altered = marks.clone()
    altered[pivot:, ::2] *= 1.8
    shocked_risk, shocked_ou, shocked_plan = _build(altered)
    for left, right in (
        (risk.factors[: pivot + 1], shocked_risk.factors[: pivot + 1]),
        (prediction.gap[:pivot], shocked_ou.gap[:pivot]),
        (plan.weights[:pivot], shocked_plan.weights[:pivot]),
        (plan.events[:pivot], shocked_plan.events[:pivot]),
    ):
        assert left.numpy().tobytes() == right.numpy().tobytes()
    assert plan.weights[:pivot].abs().max() > 0
    assert not torch.equal(plan.weights[pivot:], shocked_plan.weights[pivot:])
    assert plan.diagnostics[:, :5].max(0).values.tolist() == pytest.approx(
        [0.0, 0.0, 0.0, plan.weights.abs().sum(-1).max().item(), plan.diagnostics[0, 4].item()], abs=1e-12
    )
    assert plan.diagnostics[0, 3] <= 1 + 1e-12
    assert plan.diagnostics[0, 4] <= 0.10 + 1e-12


def test_ou_pair_mask_and_equilibrium_match_lagged_ols():
    rng = np.random.default_rng(113)
    state = np.zeros(220)
    for t in range(1, len(state)):
        state[t] = 0.94 * state[t - 1] + rng.normal(0, 0.003) + 0.002
    residual = torch.from_numpy(np.diff(state, prepend=0.0))[:, None]
    valid = torch.ones_like(residual, dtype=torch.bool)
    risk = Risk(residual, valid, torch.ones_like(residual), torch.zeros_like(residual[..., None]), residual, valid)
    train = torch.ones((len(state), 1), dtype=torch.bool)
    train[163:167] = False
    forecast = ou_forecast(risk, 1, train)
    point = 184
    rows = np.arange(point - 60, point)
    rows = rows[train[rows, 0].numpy() & train[rows - 1, 0].numpy()]
    phi, intercept = np.linalg.lstsq(np.column_stack((state[rows - 1], np.ones_like(rows))), state[rows], rcond=None)[0]
    assert 5 <= -np.log(2) / np.log(phi) <= 42
    gap = intercept / (1 - phi) - state[point]
    if (state[point] - state[point - 3]) * gap < 0:
        gap *= 0.5
    assert forecast.persistence[point, 0, 0, 0] == pytest.approx(phi, abs=1e-11)
    assert forecast.gap[point, 0, 0, 0] == pytest.approx(gap, abs=1e-11)
    train_change = train.clone()
    train_change[point:] = False
    assert torch.equal(forecast.gap[: point + 1], ou_forecast(risk, 1, train_change).gap[: point + 1])


def test_exact_l1_deadband_and_nonzero_kkt_optimum():
    # w is the exact optimum in the symmetric convex case. The first
    # horizon pays the only transaction at the specified subgradient.
    signs = torch.tensor([1.0, -1.0] * 10, dtype=torch.float64)
    target = 0.025 * signs[None, :]
    factor = torch.tensor([1.0, 1.0, -1.0, -1.0] * 5, dtype=torch.float64)
    basis = torch.stack((torch.ones_like(factor), factor), -1)[None] / 20**0.5
    active, scale = torch.ones_like(target, dtype=torch.bool), torch.ones_like(target)
    q, cost = torch.tensor([0.012], dtype=target.dtype), torch.tensor([0.001], dtype=target.dtype)
    alpha = (q[:, None, None] * target[:, None, :]).repeat(1, 3, 1)
    stable = control(alpha + 2e-5, target, basis, active, scale, q, cost)
    assert stable.deadband.item()
    assert stable.weights.numpy().tobytes() == target.numpy().tobytes()

    alpha[:, 0] += cost * signs + IMPACT * target
    moving = control(alpha, torch.zeros_like(target), basis, active, scale, q, cost)
    assert not moving.deadband.item()
    torch.testing.assert_close(moving.weights, target, atol=2e-5, rtol=0)
    assert moving.objective_gap_bp.item() < 0.01
    assert moving.weights.abs().sum().item() < 1
    torch.testing.assert_close(moving.weights[:, None] @ basis, torch.zeros((1, 1, 2), dtype=target.dtype))


def test_rtx_unquoted_defers_the_full_neutral_order_and_realizes_gap():
    dates = np.array(["2020-03-27", "2020-03-30", "2020-03-31", "2020-04-01", "2020-04-02"])
    marks = np.array([[[100, 100], [100, 100]]] * 5, dtype=np.float64)
    marks[2:4, 0] = np.nan
    marks[-1, 0] = [80, 80]
    weights = np.array([[0.3, -0.3], [0, 0], [0, 0], [0, 0], [0, 0]], dtype=np.float64)
    mask = np.array([1, 1, 0, 0, 0], dtype=bool)
    quotes = torch.from_numpy(np.isfinite(marks[2, :, 0]))
    current = torch.from_numpy(weights[:1])
    pending = torch.zeros_like(current)
    holding, waiting = fill_pending(current, pending, torch.tensor([True]), quotes)
    assert torch.equal(holding, current) and waiting.item()
    holding, waiting = fill_pending(current, pending, waiting, torch.ones_like(quotes))
    assert torch.equal(holding, pending) and not waiting.item()

    ohlc = marks[..., (0, 0, 1, 1)]
    standard = OpeningReplay(dates, ohlc)
    with pytest.raises(ValueError, match="no quote"):
        standard.run(weights, COSTS, annual_borrow=0.005, long_only=None, rebalance_mask=mask)
    expected = standard.run(
        weights, COSTS, annual_borrow=0.005, long_only=None, rebalance_mask=mask, defer_unquoted=True
    )
    actual = replay(
        torch.from_numpy(marks),
        torch.tensor([3.0, 1.0, 1.0, 1.0], dtype=torch.float64),
        torch.from_numpy(weights[:, None]),
        torch.from_numpy(mask[:, None]),
    )
    np.testing.assert_allclose(actual.returns[:, :, 0].T.numpy(), expected.returns, atol=2e-15)
    np.testing.assert_allclose(actual.turnover[:, :, 0].T.numpy(), expected.turnover, atol=2e-15)
    assert actual.turnover[2:4].count_nonzero() == 0
    assert actual.stale[2:4].all()
    assert actual.returns[-1, 0, 0] < -0.05


def test_white_and_spa_keep_cash_and_reuse_paired_draws():
    rng = np.random.default_rng(85)
    data = rng.normal(0.01, 0.005, (150, 2))
    group = torch.from_numpy(np.column_stack((data, np.zeros(len(data)))))
    values = torch.stack((group, group, torch.zeros_like(group)))
    white, spa = superior_ability(values, draws=256)
    for p in (white, spa):
        assert p[0] == p[1] and p[0] < 0.02
        assert p[2] == 1.0


@pytest.mark.skipif(not torch.cuda.is_available(), reason="CUDA device required; live Colab also verifies parity")
def test_cpu_cuda_pca_ou_admm_parity():
    cpu, gpu = _build(_marks()), _build(_marks("cuda"))
    torch.testing.assert_close(cpu[1].gap, gpu[1].gap.cpu(), atol=ATOL, rtol=RTOL)
    torch.testing.assert_close(cpu[2].weights, gpu[2].weights.cpu(), atol=ATOL, rtol=RTOL)
    assert torch.equal(cpu[2].events, gpu[2].events.cpu())
