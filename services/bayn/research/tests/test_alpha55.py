import asyncio
import json
from pathlib import Path

import numpy as np
import pytest

from bayn_research.experiments import run_alpha55
from bayn_research.experiments.alpha50_protocol import ARMS, DEPTHS, LABELS, MIXES, PRICE_ONLY_INDICES, PRIMARY
from bayn_research.experiments.alpha50_protocol import registration as champion
from bayn_research.experiments.alpha55_protocol import RESULT_LIMIT_BYTES, SLOT_WAIT_SECONDS, registration
from bayn_research.playground.colab_runner import ColabFailure


def test_protocol_matches_champion_without_duplicate_arms():
    registered = registration()
    assert registered == json.loads(run_alpha55.ALPHA55.registration_path.read_bytes())
    assert len(ARMS) == len(set(ARMS)) == len(set(MIXES.values())) * len(DEPTHS) == 12
    assert registered["primary"] == PRIMARY == "res_tug_xbrl:K4"
    assert registered["arms"] == list(LABELS)
    assert registered["gates"] == champion()["gates"]
    assert registered["training"] | {
        "hidden_width": None,
        "unchanged_from": None,
    } == champion()["training"] | {"hidden_width": None, "unchanged_from": None}


def test_gpu_priority_keeps_h100_g4_and_all_other_eligible_tiers():
    live_examples = {
        ("H100", "SHAPE_STANDARD"),
        ("G4", "SHAPE_STANDARD"),
        ("A100", "SHAPE_HIGHMEM"),
        ("A100", "SHAPE_STANDARD"),
        ("L4", "SHAPE_STANDARD"),
        ("T4", "SHAPE_HIGHMEM"),
        ("T4", "SHAPE_STANDARD"),
    }
    assert [spec for spec in run_alpha55.SPEC_ORDER if spec in live_examples] == [
        ("H100", "SHAPE_STANDARD"),
        ("G4", "SHAPE_STANDARD"),
        ("A100", "SHAPE_HIGHMEM"),
        ("A100", "SHAPE_STANDARD"),
        ("L4", "SHAPE_STANDARD"),
        ("T4", "SHAPE_HIGHMEM"),
        ("T4", "SHAPE_STANDARD"),
    ]
    assert all(accelerator not in {"NONE", "CPU", "TPU"} for accelerator, _ in run_alpha55.SPEC_ORDER)


def test_waits_beyond_three_busy_ladders_without_restarting_a_worker(monkeypatch):
    delays, launched = [], []
    rejections = iter(["colab_runtime_limit_reached"] + ["alpha39_no_gpu_allocated"] * 4 + [None])

    async def sleep(seconds):
        delays.append(seconds)

    async def bridge(work, **args):
        assert args["spec_order"] == run_alpha55.SPEC_ORDER
        assert args["capacity_retry_seconds"] == SLOT_WAIT_SECONDS
        if rejection := next(rejections):
            raise ColabFailure(rejection)

        async def execute(_):
            return {"stdout": json.dumps({"name": "NVIDIA H100", "cuda": "13.0", "vram_bytes": 80 * 1024**3})}

        return await work(execute, {"accelerator": "H100", "shape": "SHAPE_STANDARD"})

    async def work(_):
        launched.append(True)
        raise ColabFailure("colab_execution_failed")

    monkeypatch.setattr(run_alpha55, "bridge", bridge)
    with pytest.raises(ColabFailure, match="colab_execution_failed"):
        asyncio.run(run_alpha55.acquire(work, sleep=sleep))
    assert 60 <= SLOT_WAIT_SECONDS <= 90
    assert delays == [SLOT_WAIT_SECONDS] * 5
    assert launched == [True]


def test_exclusive_compressed_size_limit():
    run_alpha55.verify_result_size(RESULT_LIMIT_BYTES - 1)
    for size in (0, RESULT_LIMIT_BYTES, RESULT_LIMIT_BYTES + 1):
        with pytest.raises(ColabFailure, match=r"result\.zip"):
            run_alpha55.verify_result_size(size)


@pytest.fixture
def inputs():
    torch = pytest.importorskip("torch")
    rng = torch.Generator().manual_seed(55)
    days, names = 45, 48
    sectors = torch.eye(6, dtype=torch.float64).repeat_interleave(8, dim=0)
    available = torch.ones(days, names, dtype=torch.bool)
    available[:, 7] = False
    beta = 1 + 0.25 * torch.randn(days, names, generator=rng, dtype=torch.float64)
    history = 0.003 * torch.randn(days, 63, names, generator=rng, dtype=torch.float64)
    diagonal = torch.linspace(0.008, 0.02, names, dtype=torch.float64).expand(days, -1).clone()
    scores = torch.randn(days, 2, 5, names, generator=rng, dtype=torch.float64)
    xbrl = torch.randn(days, names, generator=rng, dtype=torch.float64)
    return (available, beta, history, diagonal, sectors), scores, xbrl


def test_dollar_beta_basis_masks_and_reduces_rank(inputs):
    import torch

    from bayn_research.models.alpha55_beta_neutral import build_dollar_beta_basis

    (available, beta, *_), _, _ = inputs
    beta[0] = 0.75
    beta[~available] = torch.nan
    available[2] = False
    basis = build_dollar_beta_basis(available, beta)
    assert basis.dtype == torch.float64
    assert torch.equal(basis[0, 1], torch.zeros_like(basis[0, 1]))
    assert torch.equal(basis[2], torch.zeros_like(basis[2]))
    assert (basis[~available[:, None].expand_as(basis)] == 0).all()
    torch.testing.assert_close(basis[3:] @ basis[3:].mT, torch.eye(2, dtype=torch.float64).expand(42, -1, -1))


def test_binding_sector_and_cone_repairs_are_not_cash(inputs):
    import torch

    from bayn_research.models.alpha42_cuda import project, risk_share
    from bayn_research.models.alpha55_beta_neutral import SectorCappedBetaNeutral

    (available, beta, history, diagonal, sectors), scores, _ = inputs
    risk = SectorCappedBetaNeutral(available, beta, history, diagonal, sectors)
    raw = scores[:, 0, 0, None].repeat(1, 2, 1)
    raw[:, 0] += sectors @ raw.new_tensor([20, 5, 2, -18, -6, -3])
    raw[:, 1, -1] += 220
    pre = project(raw, risk.basis, available)
    pre = pre / pre.abs().sum(dim=-1, keepdim=True)
    assert (pre[:, 0] @ sectors).abs().max() > 0.25
    assert risk_share(pre, diagonal)[:, 1].max() > 0.5
    book = risk.size(raw)
    assert torch.all(book.abs().sum(dim=-1) <= 1.0)
    assert torch.all(book.abs().sum(dim=-1) > 0.9999)
    assert book.sum(dim=-1).abs().max() <= 1e-10
    assert (book * beta[:, None]).sum(dim=-1).abs().max() <= 1e-10
    assert (book @ sectors).abs().max() <= 0.15
    assert (book @ sectors).abs().max() >= 0.14
    assert risk_share(book, diagonal).max() <= 0.10
    assert (book[:, :, 7] == 0).all()
    assert risk.audit(book)["max_feasible_gross_error"] < 1e-12


def test_vol_cap_and_nan_are_fail_closed(inputs):
    import torch

    from bayn_research.models.alpha55_beta_neutral import SectorCappedBetaNeutral

    (available, beta, history, diagonal, sectors), scores, _ = inputs
    history *= 350
    beta[1, 1] = torch.nan
    history[2, 3, 1] = torch.nan
    diagonal[3, 4] = torch.nan
    raw = scores[:, 0, 0, None]
    raw[0, 0, 0] = torch.nan
    raw[4, 0, 7] = torch.nan  # Outside the active roster.
    risk = SectorCappedBetaNeutral(available, beta, history, diagonal, sectors)
    book = risk.size(raw)
    assert torch.isfinite(book).all() and (book[:4] == 0).all()
    assert book[4].abs().sum() > 0
    assert book[4].abs().sum() < 1
    assert risk.audit(book)["max_forecast_vol"] == pytest.approx(0.10)
    available[:] = False
    assert not SectorCappedBetaNeutral(available, beta, history, diagonal, sectors).size(raw).any()


def test_two_sector_direction_that_collapses_under_repair_goes_to_cash(inputs):
    import torch

    from bayn_research.models.alpha55_beta_neutral import SectorCappedBetaNeutral

    (_, beta, history, diagonal, sectors), _, _ = inputs
    beta = torch.ones_like(beta)
    risk = SectorCappedBetaNeutral(torch.ones_like(beta, dtype=torch.bool), beta, history, diagonal, sectors)
    direction = (sectors[:, 0] - sectors[:, 3]).expand(len(beta), 1, -1)
    assert not risk.size(direction).any()


def test_compact_review_retains_exact_paths(inputs, tmp_path: Path):
    import torch

    from bayn_research.experiments.alpha55_formal import compact_paths
    from bayn_research.experiments.alpha55_worker import compact_review_paths

    net = 0.007 * torch.randn(len(ARMS), 10, 5, 1457, dtype=torch.float64, generator=torch.Generator().manual_seed(55))
    pooled = net.mean(dim=1)
    file = tmp_path / "compact.npz"
    np.savez_compressed(file, **compact_review_paths(net, pooled))
    with np.load(file, allow_pickle=False) as paths:
        zero, primary, phase_zero, _, _, distinct = compact_paths(paths, 1457)
    assert np.array_equal(zero, pooled[:, 0].numpy())
    assert np.array_equal(primary, pooled[LABELS.index(PRIMARY)].numpy())
    assert np.array_equal(phase_zero, net[LABELS.index(PRIMARY), 0].numpy())
    assert distinct
    assert file.stat().st_size < 300_000


def test_missing_filing_scores_are_neutral_not_cash(inputs):
    import torch

    from bayn_research.models.alpha50_structure import conviction
    from bayn_research.models.alpha55_beta_neutral import SectorCappedBetaNeutral, targets

    (available, _, _, _, _), price, quality = inputs
    risk = SectorCappedBetaNeutral(*inputs[0])
    assert available[:, 0].all()
    quality[:, 0] = torch.nan
    book = targets(price, quality, risk)
    assert (book.abs().sum(dim=-1).mean(dim=0) > 0.98).all()
    assert torch.equal(book[:, ::2], risk.size(conviction(price, quality, available)))

    # Unlike expected missing filings, corrupt trained scores or infinite XBRL scores fail closed.
    price[1, 0, 0, 0] = torch.nan
    quality[2, 0] = torch.inf
    assert not targets(price, quality, risk)[1:3].any()


def test_tranches_and_suffix_changes_are_bitwise_causal(inputs):
    import torch

    from bayn_research.experiments.alpha50_worker import prefix_evidence
    from bayn_research.models.alpha49_tranches import overlap
    from bayn_research.models.alpha55_beta_neutral import SectorCappedBetaNeutral, targets

    (available, beta, history, diagonal, sectors), price, quality = inputs
    risk = SectorCappedBetaNeutral(available, beta, history, diagonal, sectors)
    w = targets(price, quality, risk)
    assert (w.abs().sum(dim=-1).mean(dim=0) > 0.98).all()
    assert torch.equal(w[:, 1::2], risk.size(overlap(w[:, ::2], 4)))
    assert not torch.equal(w[30:, 1::2], w[30:, ::2])
    pivot = 22
    changed = quality.clone()
    changed[pivot:] *= -1
    filings = prefix_evidence(w, targets(price, changed, risk), pivot)
    assert filings["bitwise_prefix"] and filings["price_only_unchanged"]
    assert filings["native_paths_changed"] == (len(LABELS) - len(PRICE_ONLY_INDICES)) * 10
    changed_price = price.clone()
    changed_price[pivot:] *= -1
    beta[pivot:] *= 1.5
    history[pivot:] *= 2
    altered = targets(changed_price, quality, SectorCappedBetaNeutral(available, beta, history, diagonal, sectors))
    prices = prefix_evidence(w, altered, pivot)
    assert prices["bitwise_prefix"] and prices["native_paths_changed"] > 0
