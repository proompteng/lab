from __future__ import annotations

import io

import numpy as np
import pytest

from bayn_research.data.alpha28 import NPZ_KEYS, SIP_STOCKS, admit_sip_identities, load_panel
from bayn_research.data.xbrl_payout import Fact, align_facts, parse_companyfacts
from bayn_research.validation.portfolio import OpeningReplay

ACCESSION = "0000000001-23-000001"
DAYS = ("2023-02-09", "2023-02-10", "2023-02-13", "2023-02-14", "2023-02-15")


def _fact(concept, value, *, start=None, end="2022-12-31", filed="2023-02-10"):
    return Fact(concept, start, end, filed, ACCESSION, 0, value)


def test_dev_cutoff_is_checked_before_loading_other_tensor_members():
    days = np.datetime64("2016-01-04") + np.arange(2012)
    days[-1] = np.datetime64("2024-01-02")
    raw = io.BytesIO()
    np.savez(raw, dates=days.astype(str), **{key: np.array([object()]) for key in NPZ_KEYS if key != "dates"})
    raw.seek(0)
    with pytest.raises(ValueError, match="development calendar"):
        load_panel(raw)
    with pytest.raises(ValueError, match="out-of-period"):
        _fact("assets", 100, filed="2024-01-02")


def test_filing_lags_full_session_and_restatement_never_rewrites_history():
    period = {"start": "2022-10-01"}
    original = [
        _fact("assets", 120),
        _fact("assets", 100, end="2021-12-31", filed="2022-02-15"),
        _fact("liabilities", 45),
        _fact("income", 12, **period),
        _fact("cash", 15, **period),
        _fact("operating", 18, **period),
        _fact("revenue", 60, **period),
        _fact("cost", 40, **period),
    ]
    amended = [*original, _fact("income", 24, filed="2023-02-13", **period)]
    prior, revised = align_facts(DAYS, [original]), align_facts(DAYS, [amended])
    assert np.isnan(revised[:2]).all()  # Friday filing is known for Monday's close, not Friday's.
    assert revised[:3].tobytes() == prior[:3].tobytes()
    np.testing.assert_allclose(revised[2, :6], [0.1, 1 / 3, 3 / 120, -45 / 120, 21 / 120, -0.2])
    np.testing.assert_allclose(revised[3, :6], [0.2, 1 / 3, -9 / 120, -45 / 120, 9 / 120, -0.2])


def test_payout_uses_matched_reported_dollars_and_ignores_share_splits():
    def row(value, *, year=True, unit="USD", filed=DAYS[1]):
        metadata = {"val": value, "filed": filed, "form": "10-K", "accn": ACCESSION, "end": "2022-12-31"}
        return {"units": {unit: [{**metadata, "start": "2022-01-01"} if year else metadata]}}

    def xbrl(split_ratio):
        return {
            "facts": {
                "us-gaap": {
                    "Assets": row(100, year=False),
                    "PaymentsForRepurchaseOfCommonStock": row(12),
                    "PaymentsOfDividendsCommonStock": row(3),
                    "ProceedsFromIssuanceOfCommonStock": row(1),
                    "CommonStockSharesOutstanding": row(100 * split_ratio, year=False, unit="shares"),
                    "PaymentsForRepurchaseOfEquity": row(object(), filed="2024-01-02"),
                }
            }
        }

    a, b = [align_facts(DAYS, [parse_companyfacts(xbrl(ratio))]) for ratio in (1, 8)]
    assert a.tobytes() == b.tobytes()
    assert a[2, -1] == pytest.approx(0.14)
    fixture = xbrl(1)
    del fixture["facts"]["us-gaap"]["ProceedsFromIssuanceOfCommonStock"]
    assert np.isnan(align_facts(DAYS, [parse_companyfacts(fixture)])[:, -1]).all()


def test_payout_and_quality_never_combine_two_legal_issuers():
    year = {"start": "2022-01-01"}
    primary = [_fact("assets", 100), _fact("repurchases", 20, **year)]
    predecessor = [_fact("assets", 200), _fact("dividends", 4, **year), _fact("issuance", 5, **year)]
    assert np.isnan(align_facts(DAYS, [primary, predecessor])[:, -1]).all()


def test_reused_ticker_cannot_connect_old_positions_to_snowflake():
    dates = np.array(["2016-06-23", "2020-09-15", "2020-09-16", "2020-09-17"], dtype="datetime64[D]")
    bars = np.ones((len(dates), len(SIP_STOCKS), 4, 6))
    assert admit_sip_identities(dates, bars) == 8
    snow = SIP_STOCKS.index("SNOW")
    assert np.isnan(bars[:2, snow]).all()
    assert (bars[2:, snow] == 1).all()
    assert (bars[:, SIP_STOCKS.index("SMCI")] == 1).all()


def _tape():
    bars = np.full((5, 4, 6), 10.0)
    bars[2, 0] = np.nan
    bars[3, 0] = 11.0
    aims = np.zeros(bars.shape[:2])
    aims[0] = [0.2, -0.2, 0.2, -0.2]
    aims[1:] = [0.0, 0.0, -0.2, 0.2]
    schedule = np.array([True, True, False, False, False])
    return np.array(DAYS), bars, aims, schedule


def _orders(tape, aims, schedule, *, defer=True):
    return tape.run(
        aims,
        (0,),
        annual_borrow=0,
        long_only=None,
        rebalance_mask=schedule,
        record_order_units=True,
        defer_unquoted=defer,
    )


def test_unquoted_entry_and_held_deferral_do_not_create_a_quote():
    days, bars, aims, schedule = _tape()
    tape = OpeningReplay(days, bars)
    with pytest.raises(ValueError, match="no quote at execution row 2"):
        _orders(tape, aims, schedule, defer=False)
    received = _orders(tape, aims, schedule)
    assert received.stale_holding_days.sum(axis=1).tolist() == [1]
    np.testing.assert_array_equal(received.order_units[0, 2], [0, 0, 0, 0])
    assert received.returns[0, 3] == pytest.approx(0.02)
    assert received.order_units[0, 3, 0] == pytest.approx(-0.02)

    # The gap before first entry also defers the full request, not an unpaired position.
    new_schedule = np.array([False, True, False, False, False])
    pending = _orders(tape, np.broadcast_to(aims[0], aims.shape), new_schedule)
    np.testing.assert_array_equal(pending.order_units[0, 2], [0, 0, 0, 0])
    np.testing.assert_allclose(pending.order_units[0, 3], [0.2 / 11, -0.02, 0.02, -0.02])


def test_actual_open_order_prefix_is_bitwise_stable_under_later_mark_shock():
    days, bars, aims, schedule = _tape()
    first = _orders(OpeningReplay(days, bars), aims, schedule)
    shocked = bars.copy()
    shocked[1, :, 3] *= 2
    shocked[2:] *= 3
    latter = _orders(OpeningReplay(days, shocked), aims, schedule)
    assert np.any(first.order_units[0, 1])
    assert first.order_units[:, :2].tobytes() == latter.order_units[:, :2].tobytes()
    assert first.order_units[:, 3:].tobytes() != latter.order_units[:, 3:].tobytes()


def test_inverse_vol_is_sector_neutral_and_capped():
    torch = pytest.importorskip("torch")
    from bayn_research.models.alpha28_xbrl_payout_gpu import NAME_CAP, sector_book

    sectors = np.repeat(["industrial", "tech"], 25)
    scores = torch.tensor(np.tile(np.arange(25), (1, 2)), dtype=torch.float64)
    vol = torch.full_like(scores, 0.02)
    vol[0, 0] = 0.001
    vol[0, 1] = 0.09
    vol[0, 2] = torch.nan
    w = sector_book(scores, vol, sectors, inverse=True).numpy()
    assert w[0, 2] == 0
    assert abs(w[0, 0]) > abs(w[0, 1]) > 0
    assert np.abs(w).max() <= NAME_CAP + 1e-15
    assert np.abs(w).sum() <= 1.0
    np.testing.assert_allclose(w.reshape(2, 25).sum(-1), 0, atol=1e-15)


def test_torch_signal_prefix_under_future_shocks():
    torch = pytest.importorskip("torch")
    from bayn_research.models.alpha28_xbrl_payout_gpu import gk20, sip_factors

    rng = np.random.default_rng(28)
    bars = torch.tensor(rng.uniform(9, 11, (135, 6, 6)), dtype=torch.float64)
    sip = torch.tensor(rng.uniform(0.005, 0.02, (135, 6, 4)), dtype=torch.float64)
    altered_bars, altered_sip = bars.clone(), sip.clone()
    altered_bars[100:, :, 3] *= 2.0
    altered_sip[100:] *= 2.0
    for original, edited in ((gk20(bars), gk20(altered_bars)), (sip_factors(sip), sip_factors(altered_sip))):
        assert original[:100].numpy().tobytes() == edited[:100].numpy().tobytes()
        assert original[100:].numpy().tobytes() != edited[100:].numpy().tobytes()


def test_shrunk_covariance_uses_shared_batched_spd_solver():
    torch = pytest.importorskip("torch")
    from bayn_research.kernels.batched_spd import solve_batched_spd, solve_batched_spd_elimination
    from bayn_research.models import alpha28_xbrl_payout_gpu as alpha28

    assert not hasattr(alpha28, "solve_shrunk_covariance")
    rng = np.random.default_rng(28)
    raw = torch.from_numpy(rng.normal(size=(5, 12, 4)))
    cross = torch.from_numpy(rng.normal(size=(5, 12, 12)))
    covariance = raw @ raw.mT + 0.25 * torch.eye(12, dtype=torch.float64)
    expected = torch.linalg.solve(covariance, cross)
    assert torch.equal(solve_batched_spd(covariance, cross), expected)
    torch.testing.assert_close(
        solve_batched_spd_elimination(covariance, cross),
        expected,
        atol=1e-12,
        rtol=1e-12,
    )


def test_cuda_replay_matches_independent_cpu_at_all_costs():
    torch = pytest.importorskip("torch")
    if not torch.cuda.is_available():
        pytest.skip("requires a CUDA device")
    pytest.importorskip("triton")
    from bayn_research.models.alpha28_xbrl_payout_gpu import COSTS, Aims, cpu_replay, cuda_replayer, sip_factors

    days, bars, aims, schedule = _tape()
    tape = OpeningReplay(days, bars)
    cpu = Aims(torch.tensor(aims[None]), torch.tensor(schedule[None]))
    device = torch.device("cuda")
    obtained = cuda_replayer(tape, device)(Aims(cpu.weights.to(device), cpu.reviews.to(device)), COSTS)
    for result, reference in zip(obtained, cpu_replay(tape, cpu, COSTS), strict=True):
        np.testing.assert_allclose(result.cpu().numpy(), reference.numpy(), atol=1e-12)
    sip = torch.tensor(np.random.default_rng(28).uniform(0.01, 0.2, (105, 6, 4)), dtype=torch.float64)
    torch.testing.assert_close(sip_factors(sip.cuda()).cpu(), sip_factors(sip), atol=1e-10, rtol=1e-9, equal_nan=True)
