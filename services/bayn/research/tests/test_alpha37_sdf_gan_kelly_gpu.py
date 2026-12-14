from __future__ import annotations

import asyncio
import json
import os
import subprocess
import sys
import time
from dataclasses import replace
from datetime import date
from io import BytesIO

import numpy as np
import pytest

from bayn_research.data.alpha37 import MACROS, MEMBERS, Panel, load_panel
from bayn_research.experiments.alpha37_colab import SPECS, run_workload
from bayn_research.kernels.xbrl_factor_ops import XbrlFact, align_alpha37_quality
from bayn_research.playground.colab_runner import ColabFailure
from bayn_research.validation.portfolio import OpeningReplay


def _panel(sessions=170, stocks=24):
    rng = np.random.default_rng(37)
    stock = 100 * np.exp(rng.normal(0, 0.02, (sessions, stocks)).cumsum(axis=0))
    opening = stock * np.exp(rng.normal(0, 0.01, stock.shape))
    bars = np.stack(
        (
            opening,
            np.maximum(opening, stock) * 1.01,
            np.minimum(opening, stock) / 1.01,
            stock,
            rng.lognormal(12, 2, stock.shape),
            (stock + opening) / 2,
        ),
        axis=-1,
    )
    macro = 100 * np.exp(rng.normal(0, 0.01, (sessions, len(MACROS), 2)).cumsum(axis=0))
    return Panel(
        np.arange(np.datetime64("2020-01-01"), np.datetime64("2020-01-01", "D") + np.timedelta64(sessions, "D")).astype(
            str
        ),
        tuple(f"S{i}" for i in range(stocks)),
        np.arange(stocks) % 3,
        bars,
        macro,
        rng.normal(size=(*stock.shape, 4)),
        rng.normal(0, 0.01, (sessions, 2)),
    )


@pytest.mark.parametrize("extra", [False, True])
def test_cutoff_and_asset_classes_rejected_before_reading_price_arrays(extra):
    packet = {name: np.array([object()]) for name in MEMBERS}
    packet["dates"] = np.asarray(["2024-01-02"])
    if extra:
        packet["crypto_bars"] = np.asarray([1.0])
    stream = BytesIO()
    np.savez(stream, **packet)
    stream.seek(0)
    with pytest.raises(ValueError, match="only the admitted arrays" if extra else "development dates"):
        load_panel(stream)


def test_restatement_waits_one_complete_session_and_never_rewrites_old_roa():
    def fact(name, start, end, filed, value, serial):
        return XbrlFact(
            name,
            date.fromisoformat(start) if start else None,
            date.fromisoformat(end),
            date.fromisoformat(filed),
            f"0001234567-21-{serial:06d}",
            0,
            value,
        )

    q1, q2 = "2021-03-31", "2021-06-30"
    initial = (
        fact("assets", None, q1, "2021-05-05", 100.0, 1),
        fact("income", "2021-01-01", q1, "2021-05-05", 4.0, 1),
        fact("assets", None, q2, "2021-08-05", 100.0, 2),
        fact("income", "2021-04-01", q2, "2021-08-05", 8.0, 2),
    )
    amended = fact("income", "2021-01-01", q1, "2021-08-11", 6.0, 3)
    sessions = ["2021-08-05", "2021-08-06", "2021-08-09", "2021-08-10", "2021-08-11", "2021-08-12", "2021-08-13"]
    before = align_alpha37_quality(sessions, {"0001234567": initial})
    after = align_alpha37_quality(sessions, {"0001234567": (*initial, amended)})
    assert np.isnan(after[:2, 1]).all()
    assert before[:-1].tobytes() == after[:-1].tobytes()
    assert after[2, 1] == pytest.approx(0.04)
    assert after[-1, 1] == pytest.approx(0.02)


def test_moment_and_exact_l1_log_wealth_gradients():
    torch = pytest.importorskip("torch")
    from bayn_research.models.alpha37_sdf_gan_kelly import net_returns, sdf_moment_loss

    w = torch.tensor([[0.2, -0.3], [-0.1, 0.4]], dtype=torch.float64, requires_grad=True)
    prev = torch.tensor([[0.1, -0.2], [0.2, -0.3]], dtype=torch.float64, requires_grad=True)
    ret = torch.tensor([[0.02, -0.01], [0.04, 0.03]], dtype=torch.float64)
    days = torch.tensor([1, 3])
    g = torch.tensor([[[0.5, -1.0], [-1.0, 0.1]], [[-0.7, 0.3], [0.8, -0.9]]], dtype=torch.float64)
    m1, m2 = 1 - 0.007, 1 - 0.008
    expected = ((m1 * 0.02 + m2 * -0.004) / 2) ** 2 + ((m1 * -0.021 + m2 * -0.015) / 2) ** 2
    moment = sdf_moment_loss(w, ret, g)
    assert moment.item() == pytest.approx(expected, abs=1e-15)
    assert torch.autograd.grad(moment, w)[0].abs().sum().item() > 0
    net = net_returns(w, prev, ret, days, 0.0015)
    torch.testing.assert_close(
        net, w.new_tensor([0.007 - 0.0015 * 0.2 - 0.005 * 0.3 / 365, 0.008 - 0.0015 * 1.0 - 0.005 * 0.1 * 3 / 365])
    )
    grad_w, grad_prev = torch.autograd.grad(-net.log1p().mean(), (w, prev))
    sign = (w - prev).sign()
    expected_w = -(ret - 0.0015 * sign + (w < 0) * (days[:, None] * (0.005 / 365)).double()) / (2 * (1 + net[:, None]))
    torch.testing.assert_close(grad_w, expected_w, rtol=1e-7, atol=1e-11)
    torch.testing.assert_close(grad_prev, -0.0015 * sign / (2 * (1 + net[:, None])))


def test_stationary_blocks_wrap_and_share_the_same_dates_for_the_whole_family():
    torch = pytest.importorskip("torch")
    from bayn_research.kernels.alpha37_bootstrap import _test_family, stationary_indices

    rng = torch.Generator().manual_seed(91)
    blocks = stationary_indices(13, 12, 0.0, rng)
    torch.testing.assert_close((blocks[:, 1:] - blocks[:, :-1]) % 13, torch.ones_like(blocks[:, 1:]))
    observed = torch.tensor([0.3, -0.5], dtype=torch.float64)
    estimates = torch.tensor([[0.2, -0.3], [0.5, -0.8], [0.8, -0.4], [0.4, -0.5]], dtype=torch.float64)
    tests = _test_family(observed, estimates, 2012)
    assert tests["white_p_value"] == pytest.approx(2 / 5)
    assert 0 < tests["hansen_spa_p_value"] <= 1


def test_projection_keeps_sector_dollar_beta_and_variance_limits():
    torch = pytest.importorskip("torch")
    from bayn_research.models.alpha37_sdf_gan_kelly import risk_for

    rng = torch.Generator().manual_seed(37)
    raw = torch.rand((4, 138), generator=rng, dtype=torch.float64, requires_grad=True)
    variance = 0.01 + raw.detach().square()
    beta = torch.randn(raw.shape, generator=rng, dtype=torch.float64)
    sectors = torch.arange(138) % 11
    active = torch.ones_like(raw, dtype=torch.bool)
    active[:, 17] = False
    w = risk_for(beta, variance, active, sectors, 11).project(raw)
    assert w.abs().sum().item() > 0
    assert (w[:, 17] == 0).all()
    assert w.abs().sum(1).max().item() <= 1 + 1e-14
    assert w.sum(1).abs().max().item() < 1e-12
    assert (w * beta).sum(1).abs().max().item() < 1e-12
    for sector in range(11):
        assert w[:, sectors == sector].sum(1).abs().max().item() < 1e-12
    variance_w = w.square() * variance
    assert (variance_w.amax(1) <= 0.10 * variance_w.sum(1)).all()
    assert torch.autograd.grad(w[:, 0].sum(), raw)[0].abs().sum().item() > 0


def test_model_prefix_is_bitwise_equal_on_fresh_fits():
    torch = pytest.importorskip("torch")
    from bayn_research.experiments.alpha37_fit import Study, refit_schedule
    from bayn_research.models.alpha37_sdf_gan_kelly import PRIMARY, SEEDS

    panel = _panel()
    # Canonical column selection preserves different strides from a C-order
    # perturbation copy. The values, not the array layout, bind the prefix.
    panel = replace(panel, bars=np.asfortranarray(panel.bars)[:, np.arange(len(panel.symbols))])
    at = 153
    stock, macro, quality, baseline = (x.copy() for x in (panel.bars, panel.macro, panel.quality, panel.baseline))
    stock[at:, ..., :5] *= 1.4
    macro[at:] *= 1.7
    quality[at:] *= -2.0
    baseline[at:] += 0.3
    changed = replace(panel, bars=stock, macro=macro, quality=quality, baseline=baseline)
    rows = np.arange(127, 141)
    target_rows = torch.arange(143, 165)
    old_threads = torch.get_num_threads()
    torch.set_num_threads(1)
    try:
        outputs, betas = [], []
        for tape in (panel, changed):
            study = Study(tape, torch.device("cpu"))
            betas.append(study.state.beta[:at].contiguous().numpy().tobytes())
            outputs.append(study.targets((study.fit(rows, PRIMARY, SEEDS[0], 2),), target_rows))
        assert betas[0] == betas[1]
        assert torch.equal(outputs[0][: at - 143], outputs[1][: at - 143])
        assert not torch.equal(outputs[0][at - 143 :], outputs[1][at - 143 :])
    finally:
        torch.set_num_threads(old_threads)

    train = np.ones(2012, dtype=bool)
    train[700:1036] = False
    for cut, admitted in refit_schedule(train):
        assert len(admitted) >= 504
        assert (admitted + 2 < cut - 20).all()
        assert (train[admitted] & train[admitted + 1] & train[admitted + 2]).all()


def _rtx_replay():
    dates = np.asarray(["2023-12-22", "2023-12-26", "2023-12-27", "2023-12-28"])
    symbols = ("RTX", "BA")
    bars = np.full((4, len(symbols), 4), 100.0)
    bars[1, symbols.index("RTX")] = np.nan
    bars[2, :, 3] = [102, 99]
    targets = np.asarray([[0.25, -0.25]] * len(dates))
    events = np.array([True, False, False, False])
    return OpeningReplay(dates, bars), targets, events


def test_rtx_unquoted_defers_the_entire_pending_book():
    tape, weights, events = _rtx_replay()
    opts = {"annual_borrow": 0.005, "long_only": None, "rebalance_mask": events, "record_order_units": True}
    with pytest.raises(ValueError, match="no quote at execution row 1"):
        tape.run(weights, (5,), **opts)
    path = tape.run(weights, (5,), defer_unquoted=True, **opts)
    assert (path.order_units[0, 1] == 0).all()
    np.testing.assert_array_equal(path.order_units[0, 2], [0.0025, -0.0025])
    assert path.returns[0, 1] == 0
    assert path.turnover[0, 2] == 0.5


def test_triton_borrow_replay_matches_canonical_on_a_nearly_flat_book():
    pytest.importorskip("torch")
    pytest.importorskip("triton")
    subprocess.run(
        [
            sys.executable,
            "-c",
            """
import numpy as np
import torch
from bayn_research.kernels.alpha37_opening_replay import _borrow_fractions, _replay
from bayn_research.validation.portfolio import OpeningReplay

days = np.arange("2023-01-01", "2023-12-29", dtype="datetime64[D]")
dates = days[np.is_busday(days)].astype(str)
n = len(dates)
tape = OpeningReplay(dates, np.full((n, 2, 4), 100.0))
targets = np.tile([0.5, -0.5], (n, 1))
events = np.arange(n) % 21 == 0
host = tape.run(targets, (0,), annual_borrow=0.005, long_only=None,
                rebalance_mask=events, defer_unquoted=True)
out = torch.empty((1, n), dtype=torch.float64)
arrays = (targets, events, tape.overnight, tape.intraday, tape.quoted)
_replay[(1,)](*(torch.as_tensor(x) for x in arrays), _borrow_fractions(torch.as_tensor(tape.days), 0.005),
              torch.zeros(1, dtype=torch.float64), out, n, 2, 4)
np.testing.assert_allclose(out.numpy(), host.returns, rtol=0, atol=2e-14)
""",
        ],
        env={**os.environ, "TRITON_INTERPRET": "1"},
        check=True,
    )


def test_cuda_checkpoint_and_rtx_replay_parity():
    torch = pytest.importorskip("torch")
    if not torch.cuda.is_available():
        pytest.skip("requires real CUDA hardware")
    from bayn_research.experiments.alpha37_fit import Study
    from bayn_research.kernels.alpha37_opening_replay import opening_replay
    from bayn_research.models.alpha37_sdf_gan_kelly import PRIMARY, SEEDS

    device = torch.device("cuda:0")
    study = Study(_panel(), device)
    study.tail = 150, tuple(study.fit(np.arange(127, 143), PRIMARY, seed, 2) for seed in SEEDS)
    raw, receipt = study.checkpoint()
    assert raw and receipt["bitwise_target_parity"] and receipt["parity_rows"] == 20
    tape, weights, events = _rtx_replay()
    cuda = opening_replay(torch.tensor(weights, device=device), torch.tensor(events, device=device), tape, (5,), 0.005)
    host = tape.run(weights, (5,), annual_borrow=0.005, rebalance_mask=events, long_only=None, defer_unquoted=True)
    np.testing.assert_allclose(cuda.cpu().numpy(), host.returns, rtol=0, atol=5e-12)


def test_gpu_bridge_429_idempotence_fallback_and_verified_cleanup():
    attempts, delays, deletions = [], [], []
    allocated = []

    async def call(name, args):
        if name == "list_runtimes":
            return {"runtimes": [{"name": value} for value in allocated]}
        if name == "list_runtime_specs":
            return {
                "runtimeSpecs": [
                    {
                        "eligible": True,
                        "key": {
                            "accelerator": gpu,
                            "shape": shape,
                            "variant": "VARIANT_GPU",
                        },
                    }
                    for gpu, shape in SPECS
                ]
            }
        if name == "create_runtime":
            attempts.append(args)
            if len(attempts) <= 3:
                raise ColabFailure("RATE_LIMITED")
            if len(attempts) <= 5:
                raise ColabFailure("FAILED_PRECONDITION")
            allocated.append("runtimes/" + args["runtimeId"])
            return {"name": allocated[0]}
        if name == "create_session":
            return {"name": allocated[0] + "/sessions/" + args["sessionId"]}
        if name == "execute_code":
            return {"value": args["code"]}
        if name in {"delete_session", "delete_runtime"}:
            deletions.append(name)
            if name == "delete_runtime":
                allocated.clear()
            return {}
        raise AssertionError(name)

    async def workload(execute):
        return await execute("training payload")

    async def sleep(delay):
        delays.append(delay)

    result = asyncio.run(run_workload(workload, call, sleep=sleep))
    assert attempts[:4] == [attempts[0]] * 4
    assert [row["runtime"]["runtimeSpec"]["accelerator"] for row in attempts[3:]] == ["H100", "G4", "A100"]
    assert result["runtime_spec"]["shape"] == "SHAPE_HIGHMEM"
    assert delays == [15, 30, 60, 3, 3]
    assert deletions == ["delete_session", "delete_runtime"]
    assert result["runtimes_after_cleanup"] == [] and result["lease_minutes"] == 60


def test_detached_worker_observes_its_pid_at_60_second_intervals_and_returns_terminal_receipt():
    from bayn_research.experiments.alpha37_colab import WORKER_STATUS, wait_worker

    states = iter(
        [
            {"pid": 71, "exit_code": None, "lines": ["optimizer running"]},
            {"pid": 71, "exit_code": None, "lines": ["same process still running"]},
            {"pid": 71, "exit_code": 0, "bytes": 24_000, "sha256": "b" * 64},
        ]
    )
    delays = []
    calls = []

    async def execute(code):
        calls.append(code)
        return {"stdout": json.dumps(next(states))}

    async def sleep(delay):
        delays.append(delay)

    result = asyncio.run(wait_worker(execute, sleep=sleep))
    assert calls == [WORKER_STATUS] * 3
    assert delays == [60, 60]
    assert result["pid"] == 71 and result["exit_code"] == 0
    assert result["sha256"] == "b" * 64


def test_bundled_worker_imports_the_unchanged_cli_from_the_colab_layout(tmp_path):
    pytest.importorskip("torch")
    pytest.importorskip("triton")
    from bayn_research.experiments.alpha37_colab import COLAB_SOURCE_ROOT
    from bayn_research.experiments.run_alpha37 import REMOTE_MODULES, SOURCE

    bundle = tmp_path / COLAB_SOURCE_ROOT
    for member in REMOTE_MODULES:
        path = bundle / "bayn_research" / member
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes((SOURCE / member).read_bytes())
    subprocess.run(
        [
            sys.executable,
            "-c",
            "from pathlib import Path; "
            "from bayn_research.experiments import alpha37_cuda; "
            "from bayn_research.experiments.ontology_bridge import ONTOLOGY_DIR; "
            "assert Path(alpha37_cuda.__file__).is_relative_to(Path.cwd()); "
            "assert ONTOLOGY_DIR == Path.cwd() / 'docs/bayn/ontology'",
        ],
        cwd=tmp_path,
        env={**os.environ, "PYTHONPATH": os.pathsep.join((str(bundle), os.environ.get("PYTHONPATH", "")))},
        check=True,
    )


def test_resume_only_reattaches_to_the_exact_owned_runtime_and_never_allocates():
    name = f"runtimes/run-test-bayn-exp-{int(time.time()) + 3000}-0123456789abcdef"
    owned = [name]
    actions = []
    spec = {"accelerator": "L4", "shape": "SHAPE_STANDARD", "variant": "VARIANT_GPU"}

    async def call(tool, args):
        actions.append(tool)
        match tool:
            case "list_runtimes":
                return {"runtimes": [{"name": value} for value in owned]}
            case "get_runtime":
                assert args["name"] == name
                return {"name": name, "runtimeSpec": spec}
            case "list_sessions":
                assert args["parent"] == name
                return {"sessions": [{"name": name + "/sessions/alpha37"}]}
            case "execute_code":
                return {"value": args["code"]}
            case "delete_session":
                return {}
            case "delete_runtime":
                owned.clear()
                return {}
        raise AssertionError(tool)

    async def workload(execute):
        return await execute("verify uploaded prefix, then train")

    result = asyncio.run(run_workload(workload, call, resume_runtime=name))
    assert result["resumed_transfer"] is True
    assert result["value"] == "verify uploaded prefix, then train"
    assert actions == [
        "list_runtimes",
        "get_runtime",
        "list_sessions",
        "execute_code",
        "delete_session",
        "delete_runtime",
        "list_runtimes",
    ]
    assert result["runtimes_after_cleanup"] == []
