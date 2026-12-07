from types import SimpleNamespace

import numpy as np
import pytest

from bayn_research.experiments import run_alpha48
from bayn_research.experiments.alpha48_protocol import LABELS, MIXES, PHASES, PRIMARY, REGIMES, registration
from bayn_research.models.alpha42_features import CADENCE, SEEDS, WARMUP
from bayn_research.playground.colab_runner import ColabFailure


def test_committed_registration_matches_executable_protocol():
    import json

    data = json.loads(run_alpha48.REGISTRATION.read_bytes())
    assert data == json.loads(json.dumps(registration()))
    assert len(data["stocks"]) == 138
    assert len(LABELS) == 12 and PRIMARY in LABELS
    assert len(SEEDS) == 5 and tuple(range(10)) == PHASES
    assert data["training"]["policies"] == 30
    assert data["training"]["include_risk"] and not data["training"]["macro_mask"]


def test_gpu_ladder_preserves_priority_and_standard_t4():
    eligible = {
        ("H100", "SHAPE_STANDARD"),
        ("G4", "SHAPE_STANDARD"),
        ("A100", "SHAPE_HIGHMEM"),
        ("A100", "SHAPE_STANDARD"),
        ("L4", "SHAPE_STANDARD"),
        ("T4", "SHAPE_HIGHMEM"),
        ("T4", "SHAPE_STANDARD"),
    }
    assert [spec for spec in run_alpha48.gpu_order() if spec in eligible] == [
        ("H100", "SHAPE_STANDARD"),
        ("G4", "SHAPE_STANDARD"),
        ("A100", "SHAPE_HIGHMEM"),
        ("A100", "SHAPE_STANDARD"),
        ("L4", "SHAPE_STANDARD"),
        ("T4", "SHAPE_HIGHMEM"),
        ("T4", "SHAPE_STANDARD"),
    ]


def test_capacity_wait_has_no_three_cycle_abort(monkeypatch):
    import asyncio

    waits = []

    async def sleep(seconds):
        waits.append(seconds)

    async def bridge(*args, **opts):
        assert opts["session_id"] == "alpha48"
        assert opts["capacity_retry_seconds"] == 150
        if len(waits) < 4:
            raise ColabFailure("alpha39_no_gpu_allocated")
        return {"lease_minutes": 60, "runtimes_after_cleanup": []}

    monkeypatch.setattr(run_alpha48, "bridge", bridge)
    receipt = asyncio.run(run_alpha48.allocate(None, sleep=sleep))
    assert waits == [150] * 4 and receipt["lease_minutes"] == 60


@pytest.mark.parametrize("speed", (0.20, 0.40, 0.90))
def test_local_trade_jacobian_at_anchor_and_projection_nullspace(speed):
    torch = pytest.importorskip("torch")
    from bayn_research.models.alpha48_cuda import smooth_trade

    basis = torch.tensor([[[0.5, 0.5, 0.5, 0.5]]], dtype=torch.float64)
    available = torch.ones(1, 4, dtype=torch.bool)
    anchor = torch.zeros(1, 1, 4, dtype=basis.dtype)
    direction = torch.tensor([[[1, -1, -1, 1]]], dtype=basis.dtype)
    raw = anchor.clone().requires_grad_()
    trade = smooth_trade(raw, anchor, speed, basis, available)
    (trade * direction).sum().backward()
    torch.testing.assert_close(raw.grad, speed * direction)
    torch.testing.assert_close(trade, anchor)
    torch.testing.assert_close(smooth_trade(raw + 1, anchor, speed, basis, available), anchor)


def test_objective_uses_squared_l2_not_l1_and_no_cross_policy_mixing():
    torch = pytest.importorskip("torch")
    from bayn_research.models.alpha48_cuda import objective

    daily = torch.zeros((1, 2, 2, 10))
    fees = torch.tensor([[[0.01, 0.03], [0.0, 0.02]]])
    changes = torch.tensor([[0.2, 0.4]])
    loss = objective(daily, fees, changes, 10, 1, torch.tensor((1.0, 1.5)), torch.tensor((0.2, 0.5)))
    torch.testing.assert_close(loss, torch.tensor([0.002 + 0.2 * 0.2, 0.0015 + 0.5 * 0.4]))


def test_netting_uses_five_seed_mean_before_one_shared_partial_trade():
    torch = pytest.importorskip("torch")
    from bayn_research.models.alpha48_cuda import net_aims

    p = torch.zeros(1, len(REGIMES), 2, len(SEEDS), 1, dtype=torch.float64)
    p[:, :, 0, :, 0] = torch.arange(1, 6, dtype=p.dtype)
    p[:, :, 1, :, 0] = -4.5  # Cancels the 60/40 arm's seed-averaged aims.
    speeds = torch.full_like(p[..., 0], 0.4)
    scores, control = net_aims(p.flatten(1, 3), speeds.flatten(1, 3), p.new_tensor([[1]]), p.new_tensor([[2]]))
    torch.testing.assert_close(scores[0, 1 :: len(MIXES), 0], torch.zeros(len(REGIMES), dtype=p.dtype))
    torch.testing.assert_close(scores[0, 3, 0], p.new_tensor(0.35 * 3 - 0.20 * 4.5 + 0.25 + 0.2 * 2))
    torch.testing.assert_close(control, torch.full_like(control, 0.4))


def test_phase_paths_start_at_cash_and_do_not_share_anchors():
    torch = pytest.importorskip("torch")
    from bayn_research.models.alpha48_cuda import order_path

    sessions, assets = 2 * CADENCE + 1, 16
    signs = torch.tensor([1, -1] * (assets // 2)) / assets / 2
    book = signs.expand(sessions, 1, -1).clone()
    book[1::CADENCE] *= -1
    n = WARMUP + sessions
    signal = SimpleNamespace(
        basis=torch.zeros(n, 1, assets),
        available=torch.ones(n, assets, dtype=torch.bool),
        diag=torch.ones(n, assets),
        history=torch.zeros(n, 2, assets),
    )
    planned = order_path(signal, book, torch.full((sessions, 1), 0.4))
    torch.testing.assert_close(planned.orders[0], book[:CADENCE].double() * 0.4)
    torch.testing.assert_close(planned.orders[1], book[CADENCE : 2 * CADENCE].double() * 0.64)
    torch.testing.assert_close(planned.shadow[::CADENCE], planned.orders[:, 0])
    assert np.flatnonzero(planned.review[:, 0]).tolist() == [0, CADENCE]
    assert planned.active.sum().item() == 2 * CADENCE


def test_worker_rejects_no_cuda_before_touching_inputs(monkeypatch, tmp_path):
    torch = pytest.importorskip("torch")
    from bayn_research.experiments.alpha48_gpu import run

    monkeypatch.setattr(torch.cuda, "is_available", lambda: False)
    with pytest.raises(RuntimeError, match="no CPU fallback"):
        run(tmp_path, {}, "float32")


def test_sec_uses_both_form_states_and_waits_for_acceptance_plus_full_session(monkeypatch):
    torch = pytest.importorskip("torch")
    from bayn_research.data.alpha39 import SECTIONS, Document
    from bayn_research.models import alpha48_pillars
    from bayn_research.models.alpha39_sec_gat import Encoding
    from bayn_research.models.sec_nlp_lazy_prices import Filing

    monkeypatch.setattr(alpha48_pillars, "WARMUP", 1)
    monkeypatch.setattr(alpha48_pillars, "SEC_REFRESH", 1)
    dates = np.array(
        [
            "2019-01-02",
            "2019-01-04",
            "2019-04-04",
            "2020-01-03",
            "2020-01-06",
            "2020-01-07",
            "2020-01-08",
            "2020-01-09",
            "2020-01-10",
            "2020-01-13",
        ]
    )
    symbols = np.array(["AAPL", "MSFT"])
    docs = []
    vectors = torch.full((8, len(SECTIONS), 2), torch.nan)
    for j, symbol in enumerate(symbols):
        for k, (form, filed, end) in enumerate(
            (
                ("10-K", "2019-01-03", "2018-12-31"),
                ("10-Q", "2019-04-03", "2019-03-31"),
                ("10-K", "2020-01-03", "2019-12-31"),
                ("10-Q", "2020-01-08", "2019-12-31"),
            )
        ):
            pos = 4 * j + k
            cik = f"{j + 1:010d}"
            accepted = "2020-01-06T15:00:00Z" if k == 2 else None
            doc = Filing(symbol, cik, f"{cik}-{filed[2:4]}-{pos:06d}", form, filed, accepted, end, "filing.htm")
            docs.append(Document(doc, {"risk": "text", "mda": "text"}, ()))
            vectors[pos, :2] = torch.tensor([-1.0 if j == 1 and k == 2 else 1.0, 0.0])
    encoded = Encoding(vectors, torch.zeros_like(vectors), None, {})
    scores = alpha48_pillars.sec_score(dates, symbols, tuple(docs), encoded)
    # Earliest use is Wednesday, not the filed day or Tuesday after Monday acceptance.
    assert scores[:5].isnan().all()
    torch.testing.assert_close(scores[5:], torch.tensor([[0.5, -0.5]]).expand(4, -1))
