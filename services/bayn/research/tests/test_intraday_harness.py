from __future__ import annotations

import asyncio
import base64
import hashlib
import io
import json
import math
import sys
import tempfile
from contextlib import redirect_stderr, redirect_stdout
from dataclasses import replace

import numpy as np
import pytest
from mcp.shared.exceptions import McpError
from mcp.types import ErrorData

from bayn_research.intraday.cli import main
from bayn_research.intraday.colab_intraday import ColabFailure, run_colab
from bayn_research.validation.cpcv import generate_cpcv_splits

torch = pytest.importorskip("torch")

from bayn_research.intraday.dataset import load_dataset  # noqa: E402
from bayn_research.intraday.freeze import unlock_oos_after_freeze, write_freeze, write_receipt  # noqa: E402
from bayn_research.intraday.gates import (  # noqa: E402
    circular_bootstrap,
    cscv_pbo,
    evaluate,
    family_max_pvalues,
    verify_signal_causality,
    wave7_gates,
)

DEVICES = ["cpu", "cuda"] if torch.cuda.is_available() else ["cpu"]


def _sha(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


def _pack(lengths=(4, 2), n=1, start="2024-01-02"):
    t, b = len(lengths), max(lengths)
    base = np.full((t, n), 128, np.float32)
    relative = np.zeros((t, n, b, 5), np.float16)
    vol = np.full((t, n, b), np.log1p(100), np.float16)
    for d, length in enumerate(lengths):
        relative[d, :, length:] = np.nan
        vol[d, :, length:] = np.nan
    return {
        "dates": np.busday_offset(start, np.arange(t)).astype(str),
        "symbols": np.array([f"S{i}" for i in range(n)]),
        "max_bars": np.array(lengths, np.int16),
        "open_px": base,
        "rel_ohlcvw": relative,
        "log1p_vol": vol,
    }


def _load(path, pack, device="cpu"):
    np.savez_compressed(path, **pack)
    return load_dataset(path, _sha(path), device=device)


@pytest.mark.parametrize(("regular", "half"), [(78, 42), (390, 210), (13, 7)])
def test_compact_reconstruction_and_every_late_price_field(tmp_path, regular, half):
    data = _pack([regular, half], n=2)
    path = tmp_path / "bars.npz"
    data["rel_ohlcvw"][0, 1, 1] = [0.125, 0.25, -0.25, -0.125, 0]
    panel = _load(path, data)
    assert panel.ohlcvw.dtype == panel.volume.dtype == torch.float32
    assert panel.ohlcvw[0, 1, 1].tolist() == [144, 160, 96, 112, 128]
    assert panel.volume[0, 0, 1].item() == pytest.approx(100, rel=0.002)
    assert panel.ohlcvw[1, :, half:].isnan().all()
    assert panel.sha256 == _sha(path)
    with pytest.raises(ValueError, match="SHA-256"):
        load_dataset(path, "0" * 64)
    for channel in range(5):
        data["rel_ohlcvw"][1, 0, half, channel] = 0
        with pytest.raises(ValueError, match="beyond max_bars"):
            _load(path, data)
        data["rel_ohlcvw"][1, 0, half, channel] = np.nan


@pytest.mark.parametrize(
    ("key", "bad"),
    [
        ("dates", ["2024-01-03", "2024-01-02"]),
        ("dates", ["2024-01-01", "2024-01-01"]),
        ("dates", ["2024-02-30", "2024-03-01"]),
        ("symbols", ["X", "X"]),
        ("open_px", np.ones((2, 1), np.float64)),
        ("max_bars", np.array([0, 1], np.int16)),
        ("max_bars", np.array([4, 5], np.int16)),
        ("rel_ohlcvw", np.ones((2, 1, 4, 4), np.float16)),
        ("log1p_vol", np.ones((2, 1, 3), np.float16)),
    ],
)
def test_schema_rejected(tmp_path, key, bad):
    with pytest.raises(ValueError):
        _load(tmp_path / "invalid.npz", _pack() | {key: bad})


def test_s3_requires_a_pin_and_verifies_staged_bytes(monkeypatch):
    from pyarrow import fs

    payload = io.BytesIO()
    np.savez(payload, **_pack())
    raw = payload.getvalue()

    class Store:
        def open_input_stream(self, path, *, compression):
            assert path == "test-bucket/research/dev.npz" and compression is None
            return io.BytesIO(raw)

    monkeypatch.setattr(fs, "S3FileSystem", Store)
    uri = "s3://test-bucket/research/dev.npz"
    with pytest.raises(ValueError, match="pinned"):
        load_dataset(uri)
    with pytest.raises(ValueError, match="mismatch"):
        load_dataset(uri, "0" * 64)
    assert load_dataset(uri, hashlib.sha256(raw).hexdigest()).max_bars.tolist() == [4, 2]


@pytest.mark.parametrize("device", DEVICES)
def test_next_open_to_next_open_or_scheduled_close_and_costs(tmp_path, device):
    data = _pack()
    data["open_px"][1, 0] = 512
    data["rel_ohlcvw"][0, 0, 2, 0] = 0.125
    data["rel_ohlcvw"][0, 0, 3, 3] = -0.25
    data["rel_ohlcvw"][1, 0, 1, 3] = -0.125
    panel = _load(tmp_path / "bars.npz", data, device)
    assert panel.open.device.type == device
    w = torch.tensor([[[1.0, 0, -0.5, 0]], [[0.5, 0, 0, 0]]])
    result = evaluate(panel, w)
    # Exit the long at 144, sell short at 128, cover at 96. Ignore the overnight jump to 512.
    assert result.daily_turnover.tolist() == [3, 1]
    assert result.total_round_trips == 3 and result.rt_per_year == 378
    assert result.summary()["flat_overnight"] is True
    assert result.nonzero_close_targets == 0
    assert set(result.net_returns) == {1, 2, 3, 5}
    for bp in (1, 2, 3, 5):
        expected = np.array([1.125**2 - 1, -0.0625]) - bp * np.array([1.5, 0.5]) / 10_000
        np.testing.assert_allclose(result.net_returns[bp].cpu(), expected, atol=1e-14, rtol=0)
        growth = np.prod(1 + expected)
        assert result.metrics[bp] == pytest.approx(
            {
                "net": growth - 1,
                "sharpe": expected.mean() * math.sqrt(252) / expected.std(ddof=1),
                "calmar": (growth**126 - 1) / -expected[1],
                "maxdd": -expected[1],
                "sortino": expected.mean() * math.sqrt(504) / -expected[1],
                "win_rate": 0.5,
            }
        )
    panel.ohlcvw[1, 0, 1, 3] = torch.nan
    with pytest.raises(ValueError, match="execution mark"):
        evaluate(panel, w)
    assert evaluate(panel, w.zero_()).metrics[1]["sharpe"] is None


def test_flatness_turnover_and_channel_budget(tmp_path):
    panel = _load(tmp_path / "bars.npz", _pack(n=11))
    w = torch.zeros_like(panel.open)
    w[0, :10, :3] = torch.tensor([0.1, 0.05, -0.05])
    result = evaluate(panel, w)
    assert result.max_active_symbols == 10 and result.summary()["max_ws_channels"] == 30
    assert result.total_round_trips == 20
    assert result.daily_turnover.tolist() == pytest.approx([3.0, 0.0])
    w[0, 10, 0] = 0.01
    with pytest.raises(ValueError, match="33 WS channels"):
        evaluate(panel, w)
    for day, bar in ((0, 3), (1, 1), (1, 2), (1, 3)):
        w.zero_()[day, 0, bar] = 1e-15
        with pytest.raises(ValueError, match="flat overnight"):
            evaluate(panel, w)
    single = _load(tmp_path / "one.npz", _pack([1]))
    assert evaluate(single, torch.zeros_like(single.open)).net_returns[1].item() == 0


def test_canary_rejects_future_price_volume_and_session_leakage(tmp_path):
    panel = _load(tmp_path / "bars.npz", _pack(n=2))
    verify_signal_causality(lambda p: p.close.nan_to_num().cumsum(-1), panel)
    for leaky in (
        lambda p: p.close.nan_to_num().roll(-1, -1),
        lambda p: p.volume.nan_to_num().roll(-1, -1),
        lambda p: p.open_px.roll(-1, 0)[..., None].expand_as(p.open),
    ):
        with pytest.raises(AssertionError, match="lookahead"):
            verify_signal_causality(leaky, panel)


@pytest.mark.parametrize("device", DEVICES)
def test_exact_full_family_statistics_against_independent_reference(device):
    rng = np.random.default_rng(53)
    x = rng.normal(size=(7, 103)) * 0.01
    r = torch.from_numpy(x).to(device)

    def sharpe(y):
        return math.sqrt(252) * y.mean(-1) / y.std(-1, ddof=1)

    failed = []
    for split in generate_cpcv_splits(103, 6, 3, purge_sessions=4, embargo_sessions=2):
        winner = sharpe(x[:, split.train_indices]).argmax()
        ranks = sharpe(x[:, split.test_indices])
        failed.append(ranks[winner] <= np.median(ranks))
    assert cscv_pbo(r, groups=6, purge=4, embargo=2) == pytest.approx(np.mean(failed), abs=1e-8)

    # Use the same seeded draws but expand every session rather than reducing sufficient statistics.
    starts = torch.randint(103, (10_000, 21), generator=torch.Generator().manual_seed(0)).numpy()
    indices = (starts[..., None] + np.arange(5)).reshape(10_000, -1)[:, :103] % 103
    sr = sharpe(x[0, indices])
    boot = circular_bootstrap(r[0])
    assert boot["boot_p"] == pytest.approx(np.mean(sr > 0), abs=1e-8)
    np.testing.assert_allclose(boot["sharpe_ci"], np.quantile(sr, [0.05, 0.5, 0.95]), atol=1e-8, rtol=0)

    flips = torch.randint(2, (500, 21), generator=torch.Generator().manual_seed(0)).numpy()
    signs = np.repeat(2 * flips - 1, 5, axis=1)[:, :103]
    null = sharpe(x[None] * signs[:, None]).max(1)
    expected = (1 + (null[:, None] >= sharpe(x)).sum(axis=0)) / 501
    for device in DEVICES:
        np.testing.assert_array_equal(family_max_pvalues(r.to(device), draws=500).numpy(), expected)


def test_selection_adjustment_rejects_noise_and_accepts_persistent_edge():
    family = torch.randn(9, 303, dtype=torch.float64, generator=torch.Generator().manual_seed(0)) * 0.01
    best = (family.mean(1) / family.std(1)).argmax()
    assert cscv_pbo(family) >= 0.15
    assert circular_bootstrap(family[best])["boot_p"] < 0.95
    assert family_max_pvalues(family)[best] > 0.10
    family[best] += 0.005
    assert cscv_pbo(family) < 0.15
    assert circular_bootstrap(family[best])["boot_p"] >= 0.95
    assert family_max_pvalues(family)[best] < 0.05
    assert (family_max_pvalues(torch.zeros_like(family)) == 1).all()
    with pytest.raises(ValueError, match="two arms"):
        cscv_pbo(family[:1])
    with pytest.raises(ValueError, match="after purging"):
        cscv_pbo(family, purge=303, embargo=303)


def _study(path, start):
    pack = _pack([2] * 120, start=start)
    pack["rel_ohlcvw"][:, 0, 1, 3] = np.tile([0.01, -0.002], 60)
    panel = _load(path, pack)
    w = torch.zeros_like(panel.open)
    w[..., 0] = 1
    return w, [evaluate(panel, w), evaluate(panel, -w)]


def test_freeze_unlock_and_canonical_receipts(tmp_path):
    _, dev = _study(tmp_path / "dev.npz", "2024-01-02")
    oos = tmp_path / "oos.npz"
    path = tmp_path / "freeze.json"
    specs = [{"direction": 1}, {"direction": -1}]
    with pytest.raises(FileNotFoundError, match=r"freeze\.json"):
        unlock_oos_after_freeze(path, "0" * 64, oos, "1" * 64)
    digest = write_freeze(path, specs, dev, selected=0)
    assert digest == _sha(path)
    raw = path.read_bytes()
    frozen = json.loads(raw)
    assert frozen["schema"] == "bayn.intraday.freeze.v2"
    path.write_bytes(raw.replace(b"bayn.intraday.freeze.v2", b"bayn.intraday.freeze.v1"))
    with pytest.raises(ValueError, match="invalid freeze"):
        unlock_oos_after_freeze(path, _sha(path), oos, "1" * 64)
    path.write_bytes(raw)
    assert frozen["dev"]["sha256"] == _sha(tmp_path / "dev.npz")
    assert set(frozen["dev"]["metrics"]) == {"1", "2", "3", "5"}
    assert frozen["candidate"] == specs[0]
    assert frozen["statistics"]["2"]["dev_pbo"] == 0
    with pytest.raises(FileExistsError):
        write_freeze(path, specs, dev, selected=1)
    path.write_bytes(raw.replace(b'"direction":1', b'"direction":2'))
    # OOS doesn't exist yet. Reject both a changed digest and a stale parameter binding before any access.
    for expected in (digest, _sha(path)):
        with pytest.raises(ValueError, match="freeze"):
            unlock_oos_after_freeze(path, expected, oos, "1" * 64)
    path.write_bytes(b"not json")
    with pytest.raises(ValueError):
        unlock_oos_after_freeze(path, _sha(path), oos, "1" * 64)
    path.write_bytes(raw)
    np.savez(oos, dates=[dev[0].dates[-1]])  # No price arrays: disjointness must be checked first.
    with pytest.raises(ValueError, match="dev_end < oos_start"):
        unlock_oos_after_freeze(path, digest, oos, _sha(oos))
    w, _ = _study(oos, "2025-01-02")
    with pytest.raises(ValueError, match="SHA-256"):
        unlock_oos_after_freeze(path, digest, oos, "0" * 64)
    unlocked = unlock_oos_after_freeze(path, digest, oos, _sha(oos))
    result = evaluate(unlocked.panel, w)
    with pytest.raises(ValueError, match="frozen parameters"):
        write_receipt(tmp_path, unlocked, specs[1], result)
    with pytest.raises(ValueError, match="unlocked OOS"):
        write_receipt(tmp_path, unlocked, specs[0], dev[0])
    hashes = write_receipt(tmp_path, unlocked, unlocked.candidate, result)
    for name in ("intraday_receipt.json", "oos_returns.json"):
        assert hashes[name] == _sha(tmp_path / name)
    receipt = json.loads((tmp_path / "intraday_receipt.json").read_bytes())
    assert receipt["schema"] == "bayn.intraday.receipt.v2"
    assert receipt["wave7"]["passed"] is True
    assert receipt["freeze_sha256"] == digest and receipt["freeze"] == frozen
    assert receipt["oos_returns_sha256"] == hashes["oos_returns.json"]
    series = json.loads((tmp_path / "oos_returns.json").read_bytes())
    assert series["dates"] == list(result.dates)
    assert series["returns"] == {str(bp): values.tolist() for bp, values in result.net_returns.items()}


def test_wave7_checks_strict_and_inclusive_cutoffs(tmp_path):
    _, (oos, _) = _study(tmp_path / "oos.npz", "2025-01-02")
    dev = {2: dict(dev_pbo=0.15, boot_p=0.95, perm_p=0.05), 3: dict(boot_p=0.949, perm_p=0.10)}
    oos.metrics[2].update(sharpe=1.5, net=0, maxdd=0.12)
    oos.metrics[3].update(sharpe=0.99)
    checks = wave7_gates(dev, replace(oos, max_active_symbols=11, total_round_trips=1))
    assert {name for name, ok in checks.items() if not ok} == {
        "dev_pbo_2bp",
        "perm_p_2bp",
        "perm_p_3bp",
        "boot_p_3bp",
        "oos_net_2bp",
        "oos_maxdd_2bp",
        "oos_sharpe_3bp",
        "max_active_symbols",
        "rt_per_year",
    }


def test_local_cli(tmp_path, monkeypatch, capsys):
    path = tmp_path / "bars.npz"
    _load(path, _pack())
    monkeypatch.setattr(sys, "argv", ["cli", "validate-dataset", str(path), "--sha256", _sha(path)])
    main()
    summary = json.loads(capsys.readouterr().out)
    assert summary["shape"] == [2, 1, 4, 5] and summary["short_sessions"] == 1
    weights = tmp_path / "weights.npz"
    np.savez(weights, weights=[[[1, 0, 0, 0]], [[0, 0, 0, 0]]])
    monkeypatch.setattr(sys, "argv", ["cli", "eval-local", str(path), str(weights)])
    main()
    result = json.loads(capsys.readouterr().out)
    assert result["returns"]["2"] == [-0.0002, 0.0]
    assert result["daily_turnover"] == [2, 0]


class _Colab:
    """Execute the actual runner cells in a local kernel. Only GPU discovery and MCP are simulated."""

    def __init__(self):
        self.calls = []
        self.attempts = []
        self.delays = []
        self.runtime = None
        self.kernel = {}

    async def sleep(self, seconds):
        self.delays.append(seconds)

    async def call(self, name, args):
        self.calls.append(name)
        if name == "list_runtimes":
            return {"runtimes": [{"name": self.runtime}] if self.runtime else []}
        if name == "list_runtime_specs":
            return {
                "runtimeSpecs": [
                    {"eligible": True, "key": {"variant": "VARIANT_GPU", "shape": f"SHAPE_{shape}", "accelerator": gpu}}
                    for gpu, shape in (("T4", "STANDARD"), ("A100", "HIGHMEM"), ("T4", "HIGHMEM"), ("L4", "STANDARD"))
                ]
            }
        if name == "create_runtime":
            spec = args["runtime"]["runtimeSpec"]
            self.attempts.append((spec["accelerator"], spec["shape"]))
            if self.attempts[-1] in (("L4", "SHAPE_STANDARD"), ("T4", "SHAPE_HIGHMEM")):
                raise ColabFailure("FAILED_PRECONDITION")
            self.runtime = "runtimes/run-test-" + args["runtimeId"]
            return {"name": self.runtime}
        if name == "create_session":
            assert args["parent"] == self.runtime
            self.session = self.runtime + "/sessions/" + args["sessionId"]
            return {"name": self.session}
        if name == "delete_session":
            assert args["name"] == self.session
            return {}
        if name == "delete_runtime":
            assert args["name"] == self.runtime
            self.runtime = None
            return {}
        assert name == "execute_code" and args["session"] == self.session
        stdout, stderr = io.StringIO(), io.StringIO()
        with redirect_stdout(stdout), redirect_stderr(stderr):
            try:
                exec(args["code"], self.kernel)
            except Exception as exc:
                return {"executionError": {"name": type(exc).__name__, "value": str(exc)}}
        return {"stdout": stdout.getvalue(), "stderr": stderr.getvalue()}

    def assert_clean(self):
        assert self.runtime is None
        assert self.calls[-3:] == ["delete_session", "delete_runtime", "list_runtimes"]


@pytest.fixture
def colab(tmp_path, monkeypatch):
    monkeypatch.setattr(torch.cuda, "is_available", lambda: True)
    monkeypatch.setattr(torch.cuda, "get_device_name", lambda i: "Tesla T4" if i == 0 else "")
    monkeypatch.setattr(tempfile, "tempdir", str(tmp_path))
    script = tmp_path / "study.py"
    script.write_text("""
import sys
from pathlib import Path
import numpy as np
from bayn_research.intraday import gates
assert Path(gates.__file__).is_relative_to(Path.cwd())
with np.load(sys.argv[1], allow_pickle=False) as data:
    Path("out.bin").write_bytes(data["x"][:50000].tobytes())
print(" ".join(sys.argv[1:]))
""")
    a, b = tmp_path / "a.npz", tmp_path / "b.npz"
    np.savez(a, x=np.random.default_rng(5).integers(0, 256, size=700000, dtype=np.uint8))
    np.savez(b, anything=[1, 2, 3])
    return _Colab(), script, [(a, _sha(a)), (b, _sha(b))]


def test_colab_replays_seeked_upload_and_halves_only_rejected_chunks(colab, tmp_path):
    fake, script, inputs = colab
    uploads = []

    async def transport(name, args):
        if name == "execute_code" and "b64decode" in args["code"]:
            uploads.append(args)
            if len(uploads) == 1:
                await fake.call(name, args)  # A lost acknowledgement after the write.
                raise McpError(
                    ErrorData(
                        code=-32000, message="HTTP 429", data={"errorCode": "RATE_LIMITED", "retryAfterSeconds": 73}
                    )
                )
            if len(uploads) == 2:
                raise ColabFailure("RATE_LIMITED", "Retry-After: 19")
            if len(uploads) == 3:
                raise ColabFailure("RATE_LIMITED")
            if len(uploads) == 5:
                raise ColabFailure("colab_upstream_error", "HTTP 413 Payload Too Large")
        return await fake.call(name, args)

    output = tmp_path / "received.bin"
    result = asyncio.run(run_colab(script, inputs, call=transport, fetch=[("out.bin", output)], sleep=fake.sleep))
    assert fake.attempts == [("L4", "SHAPE_STANDARD"), ("T4", "SHAPE_HIGHMEM"), ("T4", "SHAPE_STANDARD")]
    assert fake.delays == [2, 2, 73, 19, 60]
    assert uploads[:4] == [uploads[0]] * 4  # Same seek, bytes and executionId.
    assert uploads[4]["executionId"] != uploads[5]["executionId"]
    assert result["chunk_bytes"] == 128 * 1024
    assert result["stdout"] == "a.npz b.npz\n"
    assert result["device"] == "Tesla T4" and result["runtimes_after_cleanup"] == []
    assert result["files"] == {path.name: _sha(path) for path in (script, inputs[0][0], inputs[1][0])}
    assert result["bundle_sha256"] == _sha(fake.kernel["bundle"])
    assert result["outputs"] == {"out.bin": _sha(output)}
    with np.load(inputs[0][0]) as data:
        assert output.read_bytes() == data["x"][:50000].tobytes()
    fake.assert_clean()


@pytest.mark.parametrize("failure", ["script", "exception", "digest", "floor", "no_cuda", "throttle"])
def test_colab_cleanup_on_failure(colab, monkeypatch, failure):
    fake, script, inputs = colab
    script.write_text("raise RuntimeError('deliberate failure')")
    if failure == "no_cuda":
        monkeypatch.setattr(torch.cuda, "is_available", lambda: False)

    async def transport(name, args):
        code = args.get("code", "")
        if failure == "exception" and "subprocess.run" in code:
            raise RuntimeError("execution transport broke")
        if "b64decode" in code:
            if failure == "floor":
                raise ColabFailure("PAYLOAD_TOO_LARGE")
            if failure == "throttle":
                raise ColabFailure("RATE_LIMITED")
        reply = await fake.call(name, args)
        if failure == "digest" and "b64decode" in code:
            with fake.kernel["bundle"].open("r+b") as bundle:
                bundle.write(b"!")
        return reply

    errors = {
        "script": "CalledProcessError",
        "exception": "execution transport broke",
        "digest": "ValueError",
        "floor": "payload_too_large",
        "no_cuda": "RuntimeError",
        "throttle": "rate_limit_exhausted",
    }
    with pytest.raises(RuntimeError, match=errors[failure]):
        asyncio.run(run_colab(script, inputs, call=transport, accelerator="auto", sleep=fake.sleep))
    assert fake.attempts == [("A100", "SHAPE_HIGHMEM")]
    if failure == "throttle":
        assert fake.delays == [15, 30, 60]
    if failure != "script":
        assert "process" not in fake.kernel
    fake.assert_clean()


def test_colab_local_pins_and_cleanup_readback_are_mandatory(colab):
    fake, script, inputs = colab
    with pytest.raises(ValueError, match="SHA-256"):
        asyncio.run(run_colab(script, [(inputs[0][0], "0" * 64)], call=fake.call))
    assert not fake.calls

    async def leftover(name, args):
        if name == "delete_runtime":
            return {}  # Accepted but still listed.
        return await fake.call(name, args)

    script.write_text("print('done')")
    with pytest.raises(ColabFailure, match="cleanup_unconfirmed"):
        asyncio.run(run_colab(script, inputs, call=leftover, sleep=fake.sleep))
    assert "delete_session" in fake.calls and fake.calls[-1] == "list_runtimes"


@pytest.mark.parametrize("size,pages", [(0, 1), (495013, 1), (1024 * 1024, 2), (1024 * 1024 + 1, 3)])
def test_verified_result_uses_one_cell_per_page(tmp_path, size, pages):
    from bayn_research.intraday.colab_intraday import _download

    source = tmp_path / "returns.npz"
    source.write_bytes(np.random.default_rng(11).bytes(size))
    target = tmp_path / "downloaded.npz"
    kernel = dict(root=tmp_path, sha=_sha, base64=base64, json=json)
    cells = []

    async def execute(code):
        cells.append(code)
        with redirect_stdout(stdout := io.StringIO()):
            exec(code, kernel)
        return {"stdout": stdout.getvalue()}

    assert asyncio.run(_download(execute, source.name, target)) == _sha(source)
    assert target.read_bytes() == source.read_bytes()
    assert len(cells) == pages


@pytest.mark.parametrize("damage", ["changed", "truncated"])
def test_failed_result_readback_never_publishes_partial_file(tmp_path, damage):
    from bayn_research.intraday.colab_intraday import _download

    source = tmp_path / "series.npz"
    source.write_bytes(b"x" * 700000)
    output = tmp_path / "result.npz"
    kernel = dict(root=tmp_path, sha=_sha, base64=base64, json=json)
    cells = 0

    async def execute(code):
        nonlocal cells
        cells += 1
        if cells == 2:
            source.write_bytes(b"y" * (700000 if damage == "changed" else 500000))
        with redirect_stdout(stdout := io.StringIO()):
            exec(code, kernel)
        return {"stdout": stdout.getvalue()}

    with pytest.raises(ColabFailure, match="colab_download_digest"):
        asyncio.run(_download(execute, source.name, output))
    assert not output.exists()


def test_freeze_does_not_credit_selected_loser_with_another_arms_sharpe(tmp_path):
    _, family = _study(tmp_path / "dev.npz", "2024-01-02")
    specs = [{"direction": 1}, {"direction": -1}]
    for i in [0, 1]:
        path = tmp_path / f"choice-{i}.json"
        write_freeze(path, specs, family, selected=i)
        stats = json.loads(path.read_bytes())["statistics"]
        for bp in ["2", "3"]:
            if i == 0:
                assert stats[bp]["perm_p"] < 0.05
            else:
                assert stats[bp]["perm_p"] == 1


def test_freeze_refuses_displaced_family_calendar(tmp_path):
    _, family = _study(tmp_path / "dev.npz", "2024-01-02")
    family[1] = replace(family[1], dates=tuple(reversed(family[1].dates)))
    path = tmp_path / "freeze.json"
    with pytest.raises(ValueError, match="calendar"):
        write_freeze(path, [{"side": 1}, {"side": -1}], family, selected=0)
    assert not path.exists()
