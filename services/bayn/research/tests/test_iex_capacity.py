from datetime import datetime, timedelta

import numpy as np
import pytest

from bayn_research.studies.iex_panel import book, summarize


def bars():
    return np.array([[i, p, p, p, p, 10, 1, p] for i, p in [(0, 100), (1, 101), (6, 103), (88, 104), (89, 105)]])


def test_minute_gaps_not_bridged_and_signal_cannot_see_entry_minute():
    raw = bars()
    signal, stats, aligned = summarize(raw, 390)
    assert signal.tolist() == [100, 104, 102]
    assert stats[3] == pytest.approx(1e8 * (np.log(101 / 100) ** 2 + np.log(105 / 104) ** 2))
    assert stats[4] == 2
    assert stats[5] == pytest.approx(20_000 / 101)
    assert stats[6] == 1
    assert np.flatnonzero(np.isfinite(aligned)).tolist() == [0]
    raw[-1, 1:] *= 100
    np.testing.assert_array_equal(summarize(raw, 390)[0], signal)
    assert np.isnan(summarize(raw[2:], 390)[0]).all()


@pytest.mark.parametrize("invalid", [1, 210])
def test_bars_must_be_unique_and_before_early_close(invalid):
    raw = bars()
    raw[-1, 0] = invalid
    with pytest.raises(ValueError, match="regular-hours"):
        summarize(raw, 210)


def test_quotes_must_be_two_sided_local_and_strictly_before_decision():
    cut = datetime.fromisoformat("2026-10-29T15:00:00Z")
    start = cut - timedelta(seconds=3)
    row = dict(
        symbol="IWM",
        timestamp=start.isoformat(),
        bid_price=100.0,
        ask_price=100.02,
        bid_size=10,
        ask_size=5,
        bid_exchange="V",
        ask_exchange="V",
    )
    assert book(row, "IWM", start, cut) == [100, 100.02, 10, 5]
    assert book(row | {"bid_price": 100.03}, "IWM", start, cut) is None
    assert book(row | {"ask_size": 0}, "IWM", start, cut) is None
    for changed in ({"symbol": "SPY"}, {"timestamp": cut.isoformat()}, {"ask_exchange": "Q"}):
        with pytest.raises(ValueError, match=r"Quote outside|Expected IEX"):
            book(row | changed, "IWM", start, cut)


@pytest.fixture
def study():
    torch = pytest.importorskip("torch")
    from bayn_research.studies import iex_capacity

    return torch, iex_capacity, "cuda" if torch.cuda.is_available() else "cpu"


def test_quota_overlap_abstention_and_no_duplicate_sleeve(study):
    torch, audit, device = study
    score = torch.zeros((4, 3, 50), device=device)
    score[0, 2, 3:13] = 10  # ten non-reference triples plus three bar-only symbols would cost 33
    score[1, 2, :10] = 10
    score[2, :2, 3:13] = 10
    score[2, 2, 3] = 11  # paying for three reference bars to gain one point would lose a slot
    score[3] = -1
    plans = audit.allocate(score)
    assert (plans * score).sum((1, 2)).tolist() == [90, 100, 100, 0]
    assert [audit.subscriptions(p)["units"] for p in plans] == [30, 30, 30, 0]
    assert len(audit.subscriptions(plans[0])["bars"]) == 12
    assert set(audit.subscriptions(plans[2])["sleeves"].values()) == {"noise"}
    forced = audit.allocate(score, full=True)
    assert [audit.subscriptions(p)["units"] for p in forced] == [30] * 4
    assert (forced * score).sum((1, 2)).tolist() == [90, 100, 100, -9]


def test_frozen_history_and_adverse_touch_costs(study):
    torch, audit, device = study
    morning = torch.full((30, 4, 3), 100.0, dtype=torch.float64, device=device)
    morning[14, 3, 1] = 101
    books = torch.tensor([[99.99, 100.01, 5, 11], [101, 101.04, 7, 13]], dtype=torch.float64, device=device)
    panel = {"morning": morning, "books": books.repeat(30, 4, 1, 1)}
    gross, net, depth, _ = audit.replay(panel)
    assert not gross[:14, 0].any()
    assert gross[14, 0, 3].item() == pytest.approx(102)
    assert net[1][14, 0, 3].item() == pytest.approx(99 - 2.0102)
    assert net[5][14, 1, 3].item() == pytest.approx(-105 - 5 * 2.0102)
    assert depth[14, :, 3].tolist() == [700, 500, 500]
    _, history = audit.signals(morning[:14])
    torch.testing.assert_close(audit.signals(morning[14:], history)[0], audit.signals(morning)[0][14:])
    panel["books"][14, 3, 0, 1] += 1
    assert not audit.replay(panel)[1][1][14, :, 3].any()
    panel["books"][14, 3, 1] = torch.nan
    with pytest.raises(ValueError, match="Unpriced"):
        audit.replay(panel)


def test_pairwise_correlation_uses_common_observations(study):
    torch, audit, device = study
    changes = torch.tensor([[[9, 3, 2, 1], [torch.nan, -8, -2, 4]]], dtype=torch.float64, device=device)
    corr, n = audit.correlation(changes)
    assert n.tolist() == [[4, 3], [3, 3]]
    assert corr[0, 1].item() == pytest.approx(-1)


def test_gates_reject_equal_sharpe_and_exact_p_cutoffs(study):
    _, audit, _ = study
    dev = {"cscv": {"pbo": 0.14}, "resampling": {}}
    frozen = {"surface": {}}
    for cost in (1, 5):
        dev["resampling"][cost] = {}
        frozen["surface"][cost] = {"legacy": {"sharpe": 1, "pnl_bps": 1}}
        for name in ("expanded", "optimal"):
            dev["resampling"][cost][name] = {"bootstrap_positive": 0.95, "bootstrap_lift": 0.95, "permutation_p": 0.04}
            frozen["surface"][cost][name] = {"sharpe": 2, "pnl_bps": 2}
    assert all(audit.gates(dev, frozen).values())
    dev["cscv"]["pbo"] = 0.15
    frozen["surface"][1]["expanded"]["sharpe"] = 1
    dev["resampling"][5]["optimal"]["permutation_p"] = 0.05
    assert {k for k, v in audit.gates(dev, frozen).items() if not v} == {
        "pbo",
        "expanded_1bp_sharpe",
        "optimal_5bp_permutation",
    }


def test_two_quota_modes_match_integer_program(study):
    from scipy.optimize import Bounds, LinearConstraint, milp

    torch, audit, device = study
    # Independent oracle: 150 binary sleeve choices, three bar-only flags and a dispersion flag.
    x = np.eye(154)
    name = x[:150].reshape(3, 50, -1).sum(0)
    index = name[:3] + x[150:153]
    any_dispersion = x[-1]
    units = 3 * name.sum(0) + x[150:153].sum(0)
    constraints = [
        LinearConstraint(name, 0, 1),
        LinearConstraint(index, 0, 1),
        LinearConstraint(index - any_dispersion, 0, 1),
        LinearConstraint(x[150:153] - any_dispersion, -1, 0),
        LinearConstraint(x[100:150] - any_dispersion, -1, 0),
        LinearConstraint(x[100:150].sum(0) - any_dispersion, 0, 50),
    ]
    scores = np.random.default_rng(22).normal(size=(4, 3, 50))
    scores[1] -= 2
    scores[2, 2] += 2
    scores[3] -= 5
    for full in (False, True):
        plans = audit.allocate(torch.tensor(scores, device=device), full=full)
        for plan, score in zip(plans, scores, strict=True):
            goal = np.pad(-score.flatten(), (0, 4))
            optimum = milp(
                goal,
                integrality=1,
                bounds=Bounds(0, 1),
                constraints=[*constraints, LinearConstraint(units, 30 if full else 0, 30)],
                options={"mip_rel_gap": 0},
            )
            assert optimum.success
            assert (plan.cpu().numpy() * score).sum() == pytest.approx(-optimum.fun)
