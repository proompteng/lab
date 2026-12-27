import datetime as dt
import gzip
import io
from dataclasses import replace

import numpy as np
import pytest

from bayn_research.data.dev_cube import HoldoutLeakageError
from bayn_research.models.b0_intraday_lps_execution import (
    B0,
    BAR_CLOSE,
    BAR_HIGH,
    BAR_LOW,
    BAR_OPEN,
    BAR_VOLUME,
    COSTS,
    HEADER,
    MARKET,
    DepthSnapshot,
    DevPanel,
    Session,
    adaptive_entry_delay_ms,
    allocate_economics,
    allocation_weights,
    b0_economics,
    bar_volume_clock,
    clientele_asymmetry,
    conditioned_size,
    conditioning_scores,
    depth_ofi,
    execution_proxy,
    gate_failures,
    load_dev,
    sha256_file,
    stream_sip,
    subset_sharpes,
    verify_dev_parity,
)
from bayn_research.validation.cpcv import annualized_sharpe


def test_streams_float32_rth_and_preserves_exact_replay_values(tmp_path):
    row = b"QQQ\t2016-01-04T14:30:00Z\t98.123456\t100\t98\t99\t12345\t42\t99\n"
    before_open = row.replace(b"14:30", b"14:25")
    half_day_close = row.replace(b"14:30", b"18:00")
    member = gzip.compress(HEADER + before_open + row + half_day_close)
    archive = tmp_path / "sip.gz"
    archive.write_bytes(member + b"out-of-member suffix")
    exact = io.BytesIO()
    bars = stream_sip(archive, len(member), [Session("2016-01-04", 870, 42)], B0, {"QQQ": 3, "SMH": 0}, exact)
    assert exact.getvalue() == row
    assert bars.dtype == np.float32
    np.testing.assert_array_equal(bars[:, 0, 0, 0], np.float32([98.123456, 100, 98, 99, 12345, 99]))
    assert np.isnan(bars[..., 1:]).all()  # no after-hours fill; no padded early-close bars


@pytest.mark.parametrize(
    ("timestamp", "error"),
    [
        (b"14:30:00Z", "Duplicate"),
        (b"14:31:00Z", "off-grid"),
        (b"14:35:00-05:00", "malformed timestamp"),
    ],
)
def test_stream_rejects_bad_receipt_rows(tmp_path, timestamp, error):
    row = b"QQQ\t2016-01-04T14:30:00Z\t98\t100\t98\t99\t12\t4\t99\n"
    member = gzip.compress(HEADER + row + row.replace(b"14:30:00Z", timestamp))
    archive = tmp_path / "sip.gz"
    archive.write_bytes(member)
    with pytest.raises(ValueError, match=error):
        stream_sip(archive, len(member), [Session("2016-01-04", 870, 78)], B0, {"QQQ": 2, "SMH": 0})


def test_colab_loader_checks_digest_then_rejects_holdout_before_loading_any_bar(tmp_path):
    path = tmp_path / "dev.npz"
    np.savez(path, dates=["2016-01-04", "2024-01-02"])
    with pytest.raises(ValueError, match="Byte receipt mismatch"):
        load_dev(path, "0" * 64)
    with pytest.raises(HoldoutLeakageError, match="2024-01-02"):
        load_dev(path, sha256_file(path))


def test_original_whole_share_b0_pnl_and_per_side_notional():
    # Same long and short price movement; the sell fee falls on opposite legs.
    legs = np.array([[[1, 6, 75, 100, 101, 101], [-1, 12, 75, 100, 99, 99]]], dtype=float)
    base, turnover = b0_economics(legs)
    # TS closedLeg stress prices each side at half the round-trip quote.
    for i, bp in enumerate(COSTS):
        fee = 0.21 / 10_000
        total = 101 * (1 - 101 * fee - bp * (201 - 101 * fee) / 20_000)
        total += 99 * (1 - 100 * fee - bp * (199 - 100 * fee) / 20_000)
        assert base[i, 0] * 100_000 == pytest.approx(total)
    assert turnover[0] == pytest.approx((101 * 201 + 99 * 199) / 100_000)
    _, scaled_turn = b0_economics(legs, np.array([[0.5, 1.0]]))
    assert scaled_turn[0] == pytest.approx((50 * 201 + 99 * 199) / 100_000)
    with pytest.raises(ValueError, match="only reduce"):
        b0_economics(legs, 1.001)


def test_registered_dev_parity_fails_on_wrong_sleeve_returns():
    variance = np.array([-0.01, 0.01])

    def series(sr):
        return np.tile(variance + sr * variance.std(ddof=1) / np.sqrt(252), (5, 1))

    b0, macro = series(0.584), series(1.069)
    assert verify_dev_parity(b0, macro)["b0"][1] == pytest.approx(0.584)
    with pytest.raises(ValueError, match="B0 dev parity failed"):
        verify_dev_parity(macro, b0)


def test_clientele_uses_adjacent_rth_anchors_and_excludes_todays_prices():
    innovations = np.array([0.002, 0.011, 0.008, 0.013, 0.02, 0.009, 0.010])[:, None]
    prices = 100 * np.exp(innovations.cumsum(axis=0))
    first = clientele_asymmetry(prices, prices, 4)
    assert np.isfinite(first[5, 0])
    assert first[5, 0] > 0
    adjusted = prices.copy()
    adjusted[5:] *= 1.4
    after = clientele_asymmetry(adjusted, prices, 4)
    np.testing.assert_array_equal(first[:6], after[:6])
    assert after[6, 0] != first[6, 0]
    np.testing.assert_array_equal(conditioned_size(np.array([0.1, -1.5, -0.25, np.nan]), 0.5), [1, 0.5, 0.875, 1])


@pytest.fixture(scope="module")
def panel() -> DevPanel:
    n = 160
    rng = np.random.default_rng(20)
    roster = (*MARKET, *(f"S{i:02}" for i in range(46)))
    shape = (n, len(roster), 78)
    close = (110 * np.exp(np.cumsum(rng.normal(0, 0.002, size=shape), axis=-1))).astype(np.float32)
    open_ = np.concatenate((close[..., :1], close[..., :-1]), axis=-1)
    bars = np.stack(
        (
            open_,
            np.maximum(open_, close) + 0.005,
            np.minimum(open_, close) - 0.005,
            close,
            rng.integers(1000, 20000, size=shape).astype(np.float32),
            (open_ + close) / 2,
        )
    )
    legs = np.broadcast_to(np.array([[1, 6, 75, 110, 112, 10], [-1, 12, 75, 110, 108, 10.0]]), (n, 2, 6)).copy()
    slots = np.full(n, 78)
    b0_returns = np.zeros((len(COSTS), n, 2))
    macro_returns = rng.normal(0, 0.025, size=n)
    for arr in (bars, legs, slots, b0_returns, macro_returns):
        arr.flags.writeable = False
    return DevPanel(
        tuple((dt.date(2020, 1, 1) + dt.timedelta(days=i)).isoformat() for i in range(n)),
        roster,
        np.arange(len(roster)) >= len(MARKET),
        slots,
        bars,
        legs,
        b0_returns,
        macro_returns,
    )


@pytest.fixture(scope="module")
def baseline_conditioning_scores(panel):
    scores = conditioning_scores(panel)
    for values in scores.values():
        values.flags.writeable = False
    return scores


def test_same_day_future_bars_cannot_change_earliest_entry_scores(panel, baseline_conditioning_scores):
    split = 140
    original = baseline_conditioning_scores
    assert all(np.isfinite(value[split:]).all() for value in original.values())
    mutated = panel.bars.copy()
    mutated[:, split, :, 6:] *= 0.75
    mutated[:, split + 1 :] *= 1.3
    updated = conditioning_scores(replace(panel, bars=mutated))
    for name, values in original.items():
        np.testing.assert_array_equal(updated[name][: split + 1], values[: split + 1])
    assert not np.array_equal(original["rough"][split + 1 :], updated["rough"][split + 1 :])


def test_stock_context_is_not_a_new_trade_or_lookahead(panel, baseline_conditioning_scores):
    changed = panel.bars.copy()
    changed[BAR_OPEN, 130:140, 3:, 0] *= 1.04
    original = baseline_conditioning_scores
    update = conditioning_scores(replace(panel, bars=changed))
    # Changes support for the same two ETF legs only.
    assert update["lps126"].shape == panel.legs.shape[:2]
    assert not np.array_equal(update["lps126"][140:], original["lps126"][140:])
    np.testing.assert_array_equal(update["lps126_etf_only"], original["lps126_etf_only"])


def test_multilevel_depth_ofi_detects_deeper_flow_with_no_touch_change():
    before = DepthSnapshot(311_000, 311_100, ((10.0, 100.0), (9.99, 100.0)), ((10.01, 100.0), (10.02, 100.0)))
    after = replace(before, event_ms=311_500, received_ms=311_600, bids=((10.0, 100.0), (9.99, 200.0)))
    assert depth_ofi(before, after, 312_000) == pytest.approx(1 / 15)
    with pytest.raises(ValueError, match="must be observed"):
        depth_ofi(before, after, 311_550)
    with pytest.raises(ValueError, match="2 seconds"):
        depth_ofi(before, after, 313_001)
    with pytest.raises(ValueError, match="uncrossed"):
        depth_ofi(before, replace(after, asks=((10.0, 100.0), (10.02, 100.0))), 312_000)


def test_candidate_dwell_uses_cross_asset_pressure_but_never_overrides_bounds():
    before = DepthSnapshot(311_000, 311_100, ((10.0, 100.0), (9.99, 100.0)), ((10.01, 100.0), (10.02, 100.0)))
    unchanged = replace(before, event_ms=311_500, received_ms=311_600)
    rush = replace(unchanged, bids=((10.0, 500.0), (9.99, 500.0)))
    flat = dict.fromkeys(MARKET, (before, unchanged))
    with_peers = {**flat, "SPY": (before, rush), "SMH": (before, rush)}
    params = (312_000, 0, 300_000, 360_000, 8000, 30000)
    baseline = adaptive_entry_delay_ms(flat, "QQQ", 1, *params)
    buys = adaptive_entry_delay_ms(with_peers, "QQQ", 1, *params)
    sells = adaptive_entry_delay_ms(with_peers, "QQQ", -1, *params)
    assert 8000 <= buys < baseline < sells < 59_000
    assert adaptive_entry_delay_ms(with_peers, "QQQ", -1, 312_000, 0, 300_000, 318_000, 8000, 30000) == 17_999
    assert adaptive_entry_delay_ms({}, "QQQ", 1, *params) is None
    with pytest.raises(ValueError, match="outside"):
        adaptive_entry_delay_ms(with_peers, "QQQ", 1, 360_000, 0, 300_000, 360_000, 8000, 30_000)


def test_volume_clock_excludes_entry_and_later_bars_from_delay_decision(panel):
    flow, width = bar_volume_clock(panel)
    bars = panel.bars.copy()
    bars[:, 20, :, 6:] *= 1.7
    mutated, width_mutated = bar_volume_clock(replace(panel, bars=bars))
    assert (flow[20, 0], width[20, 0]) == (mutated[20, 0], width_mutated[20, 0])
    assert width[20, 1] != width_mutated[20, 1] or flow[20, 1] != mutated[20, 1]
    assert (np.abs(flow[np.isfinite(flow)]) <= 1).all()


def test_execution_proxy_reports_delayed_leg_and_spread_stress_separately(panel):
    bars = panel.bars[:, :1].copy()
    bars[BAR_HIGH, 0, :3, :6] = 110.25
    bars[BAR_LOW, 0, :3, :6] = 109.75
    bars[BAR_CLOSE, 0, :3, :6] = 109.75  # all sell pressure for the first long
    bars[BAR_VOLUME, 0, :3, :6] = 10_000
    bars[BAR_OPEN, 0, 1, 7] = 109.0
    legs = panel.legs[:1].copy()
    legs[0, 1] = 0
    tiny = replace(panel, dates=panel.dates[:1], slots=panel.slots[:1], bars=bars, legs=legs)
    result = execution_proxy(tiny, 0.20)
    assert result["delay_recommendations"] == result["delayed"]["paired"] == 1
    assert result["all"]["price_only_saved_bp"] == pytest.approx(10_000 / 109.75)
    assert result["all"]["spread_contraction_sensitivity_bp"][-1] == pytest.approx(10_000 / 109.75 + 2)
    bars[BAR_OPEN, 0, 1, 7] = np.nan
    result = execution_proxy(tiny, 0.20)
    assert result["delay_recommendations"] == result["missing_delayed_price"] == 1
    assert result["all"]["price_only_saved_bp"] is None


@pytest.mark.parametrize("method", ["inverse_vol", "inverse_variance", "shrinkage_rp"])
def test_allocator_uses_only_previous_closes_and_smooths_target(method):
    rng = np.random.default_rng(20)
    series = rng.normal(0, (0.01, 0.005), (80, 2))
    original = allocation_weights(series, 20, method, 0.1)
    changed = series.copy()
    changed[40:] *= (0.25, 4)
    weights = allocation_weights(changed, 20, method, 0.1)
    np.testing.assert_array_equal(original[:20], 0.5)
    np.testing.assert_array_equal(weights[:41], original[:41])
    assert not np.array_equal(weights[41:], original[41:])
    assert (weights >= 0.25).all() and (weights <= 0.75).all()
    assert np.abs(np.diff(weights)).max() <= 0.05


def test_covariance_changes_shrunk_weights_but_not_two_sleeve_risk_parity():
    x = np.tile([0.02, -0.02], 10)
    strong, weak = np.stack((x, x / 2), axis=-1), np.stack((x, -x / 2), axis=-1)
    a = allocation_weights(strong, 10, "shrinkage_rp", 1)
    b = allocation_weights(weak, 10, "shrinkage_rp", 1)
    assert a[10] < b[10] < 0.5
    np.testing.assert_array_equal(
        allocation_weights(strong, 10, "inverse_vol", 1), allocation_weights(weak, 10, "inverse_vol", 1)
    )


def test_transfer_cost_uses_drifted_weights_even_without_target_change():
    b0 = np.tile([0.05, 0.001], (len(COSTS), 1))
    macro = np.tile([0.01, -0.005], (len(COSTS), 1))
    b0_turn = np.full(2, 2.0)
    macro_turn = np.full_like(macro, 0.1)
    net, turn = allocate_economics(np.array([0.5, 0.5]), b0, macro, b0_turn, macro_turn)
    extra = 2 * (0.5 * 1.05 / 1.03 - 0.5)
    np.testing.assert_allclose(turn, np.tile([1.05, 1.05 + extra], (len(COSTS), 1)))
    assert net[0, 1] - net[1, 1] == pytest.approx(3 * 1e-4 * extra)


def test_batched_sharpe_matches_scalar_with_noncontiguous_purged_mask():
    returns = np.array([[0.01, 0.99, -0.02, 0.04], [-0.01, 0.03, 0.03, 0.035]])
    masks = np.array([[True, False, True, True], [False, True, True, True]])
    expected = [[annualized_sharpe(row[mask]) for row in returns] for mask in masks]
    np.testing.assert_allclose(subset_sharpes(returns, masks, "cpu"), expected, rtol=1e-12)


def test_dev_gate_keeps_holdout_closed_on_exact_boundaries_and_weak_years():
    baseline = {str(bp): {"annual_turnover": 10, "max_drawdown": 0.2} for bp in (5, 10)}
    row = {
        "track": "20C",
        "paired_lift": [0.15, 0.15],
        "b0_lift": [0, 0],
        "fold_paired_lift": [[0.2, 0.2]] * 16 + [[0.2, 0.0]] * 4,
        "year_paired_lift": [[0.2, 0.2]] * 6 + [[0.2, 0.0]] * 2,
        "ex_crisis_paired_lift": [[0.2, 0.2], [0.2, 0.2]],
        "family_pbo": [0.2, 0.2],
        "pooled_pbo": [0.2, 0.2],
        "paired_difference_dsr": [0.51, 0.51],
        "paired": baseline,
        "b0": baseline,
    }
    control = {"paired": baseline, "b0": baseline}
    assert gate_failures(row, control) == []
    assert "PBO" in gate_failures({**row, "family_pbo": [0.25, 0.2]}, control)
    assert "DSR" in gate_failures({**row, "paired_difference_dsr": [0.5, 0.9]}, control)
    assert "non_2020" in gate_failures({**row, "year_paired_lift": [[0.1, 0.1]] * 5 + [[0, 0]] * 3}, control)
    assert "CPCV" in gate_failures({**row, "track": "20A"}, control)
    assert "lift_drawdown_turnover" in gate_failures({**row, "paired_lift": [0.15, 0.1499]}, control)
    extra_turnover = {**baseline, "10": {**baseline["10"], "annual_turnover": 10.1}}
    assert "paired_risk_or_lift" in gate_failures({**row, "paired": extra_turnover}, control)
    assert gate_failures({**row, "track": "20B"}, control) == ["unsupported_tracking_evidence"]


def test_triton_conditioning_and_torch_sharpes_match_cpu_on_cuda(panel):
    from bayn_research.kernels.gpu_ops import has_cuda, has_triton

    if not (has_cuda() and has_triton()):
        pytest.skip("no CUDA and Triton device")
    cpu = conditioning_scores(panel)
    gpu = conditioning_scores(panel, "cuda")
    for name in cpu:
        np.testing.assert_allclose(cpu[name], gpu[name], atol=5e-5, rtol=5e-5)
    returns = np.random.default_rng(20).normal(0.01, 0.02, (3, len(panel.dates)))
    masks = np.stack((np.arange(len(panel.dates)) % 2 == 0, np.arange(len(panel.dates)) % 3 == 0))
    np.testing.assert_allclose(
        subset_sharpes(returns, masks, "cuda"), subset_sharpes(returns, masks, "cpu"), rtol=1e-12
    )
