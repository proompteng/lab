import asyncio
import hashlib
import json
from contextlib import asynccontextmanager, redirect_stdout
from io import StringIO
from types import SimpleNamespace
from zipfile import ZipFile

import numpy as np
import pytest

from bayn_research.validation.portfolio import OpeningReplay

torch = pytest.importorskip("torch")

from bayn_research.experiments import run_alpha36  # noqa: E402
from bayn_research.experiments.alpha36_gpu import COSTS, read_panel, replay, superior_ability  # noqa: E402
from bayn_research.experiments.alpha36_pca import (  # noqa: E402
    ATOL,
    GRID,
    PRIMARY,
    RTOL,
    SECTORS,
    SYMBOLS,
    Risk,
    fill_pending,
    ou_forecast,
    risk_inputs,
    solve_paths,
)
from bayn_research.experiments.run_alpha36 import (  # noqa: E402
    _compute_study,
    _read,
    _readback_chunk,
    _retry_tool,
    _wait_for_gpu,
    eligible_gpu_specs,
)
from bayn_research.kernels.cost_aware_mpc import IMPACT, control  # noqa: E402
from bayn_research.playground.colab_runner import ColabFailure, _run_attempt  # noqa: E402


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

    h100, g4, high_a100, a100, l4, high_t4, t4 = (
        spec("H100"),
        spec("G4"),
        spec("A100", True),
        spec("A100"),
        spec("L4"),
        spec("T4", True),
        spec("T4"),
    )
    rows = [
        l4,
        t4,
        a100,
        g4,
        high_a100,
        h100,
        high_t4,
        spec("H100", eligible=False),
        spec("NONE", True, variant="VARIANT_CPU"),
    ]
    assert eligible_gpu_specs(rows) == [item["key"] for item in (h100, g4, high_a100, a100, l4, high_t4, t4)]


def test_colab_retries_ranked_shapes_after_180_seconds_and_restarts_after_shared_limit():
    trace = []

    async def attempt(spec):
        trace.append(spec["accelerator"])
        if trace == ["A100", 180, "L4"]:
            raise ColabFailure("colab_alpha36_slot_busy")
        return {"device_name": "A100"} if trace == ["A100", 180, "L4", 180, "A100"] else None

    async def sleep(seconds):
        trace.append(seconds)

    a100, l4 = {"accelerator": "A100"}, {"accelerator": "L4"}
    assert asyncio.run(_wait_for_gpu([a100, l4], attempt, sleep=sleep)) == ({"device_name": "A100"}, a100)
    assert trace == ["A100", 180, "L4", 180, "A100"]


@pytest.mark.parametrize(
    ("error", "recovers", "delays"),
    [
        ("colab_tool_error", True, [5]),
        ("colab_tool_error", False, [5, 10, 20]),
        ("PERMISSION_DENIED", False, []),
    ],
)
def test_kernel_startup_retries_keep_same_runtime_and_session(error, recovers, delays):
    calls = []
    waits = []
    runtime = ""
    opened = []

    async def call(tool, args):
        nonlocal runtime
        calls.append(tool)
        if tool == "create_runtime":
            runtime = f"runtimes/{args['runtimeId']}"
            return {"name": runtime}
        if tool == "create_session":
            opened.append(dict(args))
            if len(opened) == 1 or not recovers:
                raise ColabFailure(error)
            return {"name": f"{runtime}/sessions/bayn"}
        if tool == "execute_code":
            assert args["session"] == f"{runtime}/sessions/bayn"
            return {"stdout": "ok"}
        if tool == "delete_session":
            assert args == {"name": f"{runtime}/sessions/bayn"}
            return {}
        if tool == "delete_runtime":
            assert args == {"name": runtime, "allowMissing": True}
            return {}
        assert tool == "list_runtimes"
        return {"runtimes": []}

    async def sleep(seconds):
        waits.append(seconds)

    async def retry(tool, args):
        return await _retry_tool(call, tool, args, sleep=sleep)

    async def workload(execute):
        return await execute("study()")

    attempt = _run_attempt(
        workload, retry, {"accelerator": "L4"}, create=retry, lease_minutes=60, auto=True, sleep=sleep
    )
    if recovers:
        assert asyncio.run(attempt) == {"stdout": "ok"}
    else:
        with pytest.raises(ColabFailure, match=error):
            asyncio.run(attempt)
    assert waits == delays
    assert opened == [{"parent": runtime, "sessionId": "bayn"}] * (len(delays) + 1)
    assert calls == [
        "create_runtime",
        *(["create_session"] * len(opened)),
        *(["execute_code"] if recovers else []),
        "delete_session",
        "delete_runtime",
        "list_runtimes",
    ]


@pytest.mark.parametrize("tool", ["create_runtime", "execute_code"])
def test_unclassified_error_is_not_retried_outside_session_startup(tool):
    async def call(name, args):
        raise ColabFailure("colab_tool_error")

    async def sleep(seconds):
        pytest.fail("an opaque error outside owned session startup must not replay")

    with pytest.raises(ColabFailure, match="colab_tool_error"):
        asyncio.run(_retry_tool(call, tool, {}, sleep=sleep))


def test_readback_probe_uses_largest_exact_response():
    lengths = []

    async def execute(code):
        with redirect_stdout(StringIO()) as stdout:
            exec(code, {})
        data = stdout.getvalue().strip()
        lengths.append(len(data))
        if len(data) > 48_000:
            raise ColabFailure("colab_execution_failed")
        if len(data) == 48_000:
            return {"stdout": ("B" if data.startswith("A") else "A") + data[1:]}
        return {"stdout": data}

    assert asyncio.run(_readback_chunk(execute)) == 18_000
    assert lengths == [192_000, 96_000, 48_000, 24_000]


def test_checkpoint_read_retries_one_range_instead_of_restarting(tmp_path, monkeypatch):
    file = tmp_path / "checkpoint.npz"
    original = hashlib.shake_256(b"checkpoint-fixture").digest(35_811)
    file.write_bytes(original)
    calls = []
    delays = []

    async def fake_sleep(seconds):
        delays.append(seconds)

    monkeypatch.setattr(run_alpha36.asyncio, "sleep", fake_sleep)

    async def execute(code):
        calls.append(code)
        if len(calls) == 2:
            raise ColabFailure("colab_tool_error")
        with redirect_stdout(StringIO()) as stdout:
            exec(code, {})
        return {"stdout": stdout.getvalue()}

    params = (execute, file, len(original), hashlib.sha256(original).hexdigest())
    assert asyncio.run(_read(*params, chunk_bytes=18_000)) == original
    assert len(calls) == 3 and calls[0] != calls[1] == calls[2]
    assert delays == [1]


@pytest.mark.parametrize("checkpoint_error", [False, True])
def test_colab_stages_exact_statistics_first_and_only_publishes_complete_transfer(
    tmp_path, monkeypatch, checkpoint_error
):
    panel = tmp_path / "panel.npz"
    panel.write_bytes(b"panel")
    output = tmp_path / "result"
    partial = tmp_path / "result.partial"
    payload = SimpleNamespace(
        sha256="f" * 64, chunks=lambda: iter(()), chunk_pause_every=6, chunk_pause_seconds=5, chunk_count=0
    )
    gpu = json.dumps(
        {
            "parity": {"parity_pass": True},
            "sessions": 2012,
            "trials": len(GRID),
            "cpcv_folds": 20,
            "bootstrap": {"draws": 20_000},
            "prereg_sha256": run_alpha36.sha256_file(run_alpha36.PREREGISTRATION),
            "max_date": run_alpha36.DEV_END,
            "sealed_looks": 0,
            "device_name": "Tesla T4",
        }
    ).encode()
    files = {"gpu.json": gpu, "checkpoint.npz": b"checkpoint"}
    manifest = {name: [len(data), hashlib.sha256(data).hexdigest()] for name, data in files.items()}
    spec = {"accelerator": "T4", "shape": "SHAPE_STANDARD", "variant": "VARIANT_GPU"}
    trace = []

    async def none():
        return None

    async def call_tool(tool, args, **kwargs):
        result = (
            {"runtimeSpecs": [{"eligible": True, "key": spec}]} if tool == "list_runtime_specs" else {"runtimes": []}
        )
        return SimpleNamespace(isError=False, structuredContent=result)

    @asynccontextmanager
    async def fake_stdio(params):
        yield None, None

    @asynccontextmanager
    async def fake_session(read, write):
        yield SimpleNamespace(initialize=none, call_tool=call_tool)

    async def fake_attempt(workload, retry, selected, **kwargs):
        assert selected == spec
        try:
            return await workload(None)
        finally:
            assert not output.exists()
            trace.append("cleanup")

    async def probe(execute):
        return 36_000

    async def study(*args):
        return tmp_path / "remote", manifest

    async def read(execute, path, size, checksum, *, chunk_bytes):
        assert chunk_bytes == 36_000 and [size, checksum] == manifest[path.name]
        trace.append(path.name)
        if path.name == "checkpoint.npz":
            assert (partial / "gpu.json").read_bytes() == gpu
            if checkpoint_error:
                raise ColabFailure("colab_tool_error")
        return files[path.name]

    for name, value in {
        "_payload": lambda path: payload,
        "stdio_client": fake_stdio,
        "ClientSession": fake_session,
        "_run_attempt": fake_attempt,
        "_readback_chunk": probe,
        "_compute_study": study,
        "_read": read,
    }.items():
        monkeypatch.setattr(run_alpha36, name, value)

    if checkpoint_error:
        with pytest.raises(ColabFailure, match="colab_tool_error"):
            asyncio.run(run_alpha36.colab(panel, output))
        assert not output.exists()
        assert {p.name for p in partial.iterdir()} == {"gpu.json", "worker-files.json"}
    else:
        receipt = asyncio.run(run_alpha36.colab(panel, output))
        assert receipt["readback_chunk_bytes"] == 36_000 and receipt["runtimes_after_cleanup"] == []
        assert {p.name for p in output.iterdir()} == {*files, "transport.json"}
        assert (output / "checkpoint.npz").read_bytes() == files["checkpoint.npz"] and not partial.exists()
    assert trace == ["gpu.json", "checkpoint.npz", "cleanup"]


@pytest.mark.parametrize("failure", [None, "bad_panel", "worker_exit"])
def test_colab_runs_one_detached_worker_and_polls_short_cells(tmp_path, failure):
    packet = tmp_path / "payload.zip"
    panel = b"DEVELOPMENT-TEST-PANEL"
    fake_cuda = """
import json
import os
from types import SimpleNamespace

class LiveStudy:
    def __init__(self, panel):
        assert panel.read_bytes() == b"DEVELOPMENT-TEST-PANEL"
        assert os.getsid(0) == os.getpid()
        assert os.environ["CUBLAS_WORKSPACE_CONFIG"] == ":4096:8"
        self.marks = SimpleNamespace(device=SimpleNamespace(type="cuda"))
        self.dates = range(2012)
        print(json.dumps("prepare"))

    def benchmark(self):
        print(json.dumps("benchmark"))
        return {"parity_pass": True}

    def walk(self, start, end):
        for i in range(start, end):
            print(json.dumps(i))
        return list(range(start, end))

    def omit(self, sectors):
        for name in sectors:
            print(json.dumps(name))
        return sectors

    def finish(self, output, prereg, parity):
        assert prereg == "registered" and parity == {"parity_pass": True}
        print(json.dumps("finish"))
        (output / "checkpoint.npz").write_bytes(b"checkpoint")
        (output / "gpu.json").write_bytes(b"{}")
"""
    if failure == "worker_exit":
        fake_cuda = "import os; os._exit(27)"
    with ZipFile(packet, "w") as archive:
        archive.writestr("panel.npz", panel)
        archive.writestr("bayn_research/__init__.py", "")
        archive.writestr("bayn_research/experiments/alpha36_gpu.py", fake_cuda)
    payload = SimpleNamespace(remote_path=str(packet), sha256=hashlib.sha256(packet.read_bytes()).hexdigest())
    kernel = {}
    waits = []

    def cell(code, namespace):
        with redirect_stdout(StringIO()) as stdout:
            exec(code, namespace)
        return stdout.getvalue()

    async def execute(code):
        if "subprocess.Popen" in code:
            started = cell(code, kernel)
            # A lost launch response cannot start a second process.
            assert cell(code, {}) == started
            return {"stdout": started}
        return {"stdout": cell(code, {})}

    async def wait(seconds):
        waits.append(seconds)
        await asyncio.sleep(0.005)

    panel_sha = ("0" * 64) if failure == "bad_panel" else hashlib.sha256(panel).hexdigest()
    compute = _compute_study(execute, payload, panel_sha, "registered", sleep=wait)
    try:
        if failure == "worker_exit":
            with pytest.raises(ColabFailure, match="worker exited before recording"):
                asyncio.run(compute)
            return
        if failure == "bad_panel":
            with pytest.raises(ColabFailure, match="equity panel digest mismatch"):
                asyncio.run(compute)
            return
        output_root, files = asyncio.run(compute)
    finally:
        if "worker" in kernel:
            kernel["worker"].wait(timeout=5)
    assert waits and set(waits) == {50}
    root = packet.with_suffix(".study")
    received = [json.loads(line) for line in (root / "worker.log").read_text().splitlines()]
    assert received == ["prepare", "benchmark", *range(21), *SECTORS, "finish"]
    assert files == {
        "checkpoint.npz": [10, hashlib.sha256(b"checkpoint").hexdigest()],
        "gpu.json": [2, hashlib.sha256(b"{}").hexdigest()],
    }
    assert output_root == root / "result"
    assert (
        asyncio.run(_read(execute, output_root / "checkpoint.npz", *files["checkpoint.npz"], chunk_bytes=9_000))
        == b"checkpoint"
    )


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


def _build(marks, trials=(PRIMARY,)):
    risk = risk_inputs(marks)
    train = torch.ones((len(marks), 1), dtype=torch.bool, device=marks.device)
    fits = {k: ou_forecast(risk, k, train) for k in {trial.factors for trial in trials}}
    return risk, fits[PRIMARY.factors], solve_paths(marks, risk, fits, trials, (0,) * len(trials))


def test_future_shock_preserves_causal_pca_ou_and_submissions_bitwise():
    marks = _marks()
    pivot = 375
    # The evaluator builds the intact tape as a family but each shock as a single arm.
    risk, prediction, plan = _build(marks, GRID)
    primary = GRID.index(PRIMARY)
    altered = marks.clone()
    altered[pivot:, ::2] *= 1.8
    shocked_risk, shocked_ou, shocked_plan = _build(altered)
    for left, right in (
        (risk.factors[: pivot + 1], shocked_risk.factors[: pivot + 1]),
        (prediction.gap[:pivot], shocked_ou.gap[:pivot]),
        (plan.weights[:pivot, primary], shocked_plan.weights[:pivot, 0]),
        (plan.events[:pivot, primary], shocked_plan.events[:pivot, 0]),
    ):
        assert left.numpy().tobytes() == right.numpy().tobytes()
    assert plan.weights[:pivot, primary].abs().max() > 0
    assert not torch.equal(plan.weights[pivot:, primary], shocked_plan.weights[pivot:, 0])
    primary_bounds = plan.diagnostics[primary]
    assert primary_bounds[:4].tolist() == pytest.approx(
        [0.0, 0.0, 0.0, plan.weights[:, primary].abs().sum(-1).max().item()], abs=1e-12
    )
    assert primary_bounds[3] <= 1 + 1e-12
    assert primary_bounds[4] <= 0.10 + 1e-12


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
